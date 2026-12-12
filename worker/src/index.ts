/**
 * Misaka-Dispatcher Worker
 *
 * 私有仓库 webhook → 公开执行仓库 repository_dispatch。
 *
 * 只暴露三个入口：
 *   GET  /health   存活探针
 *   POST /webhook  GitHub webhook（HMAC 验签）
 *   定时触发        Cloudflare Cron → 派发 CRON_ROUTES 里的任务
 *
 * 无状态：不依赖 KV / D1 / Durable Objects；安装令牌只放内存，过期前重建。
 */

export interface Env {
  /** 公开执行仓库，如 owner/Misaka-Dispatcher */
  TARGET_REPO: string;
  /** GitHub App ID */
  GITHUB_APP_ID: string;
  /** App 私钥：PEM 或 PEM 的单行 base64 */
  APP_PRIVATE_KEY: string;
  /** webhook HMAC 密钥 */
  WEBHOOK_SECRET: string;
  /** 路由表 JSON：{"<仓库数字ID>":{"key":"demo","events":{...}}} */
  ROUTES: string;
  /** 仓库内路由（公开变量）：与 ROUTES 合并，新增项目不必改 secret */
  ROUTES_VAR?: string;
  /** 定时任务 JSON：[{"cron":"0 22 * * *","key":"demo","task":"cleanup"}] */
  CRON_ROUTES?: string;
}

interface RouteEvents {
  push?: string[];
  pull_request?: string[];
  pull_request_actions?: string[];
}

interface Route {
  key: string;
  allow?: string[];
  events?: RouteEvents;
}

type Routes = Record<string, Route>;

interface ClientPayload {
  key: string;
  task: string;
  sha: string;
  before?: string;
  /** 私有仓库全名，来自 webhook 的 repository.full_name；执行器日志里会 mask */
  repo?: string;
  event: string;
  action?: string | null;
  pr?: number | null;
}

interface CronRoute {
  cron: string;
  key: string;
  task: string;
}

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
};

const MAX_BODY = 256 * 1024;
const SHA_RE = /^[0-9a-f]{40}$/;
const KEY_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const TASK_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;

/** 仓库 → 安装令牌（内存，过期前 5 分钟重建） */
const TOKEN_CACHE = new Map<string, { token: string; expiresAt: number }>();
/** 仓库 → installation id */
const INSTALL_CACHE = new Map<string, number>();

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return json({ ok: true });
    }

    if (request.method === "POST" && url.pathname === "/webhook") {
      return handleWebhook(request, env);
    }

    return json({ error: "not found" }, 404);
  },

  /** Cloudflare Cron Trigger */
  async scheduled(controller: any, env: Env, ctx: any): Promise<void> {
    const cron = String(controller?.cron ?? "");
    const tasks = loadCron(env).filter((r) => r.cron === cron);
    if (tasks.length === 0) return;
    const routes = loadRoutes(env);
    if ("error" in routes) return;

    const payloads: ClientPayload[] = [];
    for (const t of tasks) {
      const route = Object.values(routes.map).find((r) => r.key === t.key);
      if (!route) continue;
      if (!allowTasks(route, [t.task]).includes(t.task)) continue;
      payloads.push({ key: t.key, task: t.task, sha: "", event: "schedule", action: null, pr: null });
    }
    if (payloads.length === 0) return;
    ctx.waitUntil(dispatchAll(env, payloads));
  },
};

/* ------------------------------ GitHub App ------------------------------ */

async function appJwt(env: Env): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT" };
  const payload = { iat: now - 60, exp: now + 540, iss: Number(env.GITHUB_APP_ID) };
  const unsigned = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;

  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToBuffer(env.APP_PRIVATE_KEY),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
  return `${unsigned}.${b64url(sig)}`;
}

async function installationId(env: Env, repo: string): Promise<number> {
  const hit = INSTALL_CACHE.get(repo);
  if (hit) return hit;
  const jwt = await appJwt(env);
  const res = await fetch(`https://api.github.com/repos/${repo}/installation`, {
    headers: ghHeaders(`Bearer ${jwt}`),
  });
  if (!res.ok) throw new Error(`查找安装失败 ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data: any = await res.json();
  const id = Number(data.id);
  if (!id) throw new Error("安装 ID 为空");
  INSTALL_CACHE.set(repo, id);
  return id;
}

async function installationToken(env: Env, repo: string): Promise<string> {
  const cached = TOKEN_CACHE.get(repo);
  if (cached && cached.expiresAt - Date.now() > 5 * 60 * 1000) return cached.token;

  const id = await installationId(env, repo);
  const jwt = await appJwt(env);
  const res = await fetch(`https://api.github.com/app/installations/${id}/access_tokens`, {
    method: "POST",
    headers: ghHeaders(`Bearer ${jwt}`),
  });
  if (!res.ok) throw new Error(`换取安装令牌失败 ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data: any = await res.json();
  TOKEN_CACHE.set(repo, { token: data.token, expiresAt: new Date(data.expires_at).getTime() });
  return data.token;
}

/* ------------------------------- webhook -------------------------------- */

async function handleWebhook(request: Request, env: Env): Promise<Response> {
  const signature = request.headers.get("x-hub-signature-256") ?? "";
  const raw = await request.text();
  if (raw.length > MAX_BODY) return json({ error: "payload too large" }, 413);
  if (!(await verifySignature(raw, signature, env.WEBHOOK_SECRET))) {
    return json({ error: "bad signature" }, 401);
  }

  const event = request.headers.get("x-github-event") ?? "";
  let data: any;
  try {
    data = JSON.parse(raw);
  } catch {
    return json({ error: "bad json" }, 400);
  }

  if (event === "ping") return json({ ok: true, pong: true });

  const routes = loadRoutes(env);
  if ("error" in routes) return json({ error: routes.error }, 500);

  const repoId = String(data?.repository?.id ?? "");
  const route = routes.map[repoId];
  if (!route) return json({ ignored: "unregistered repository" });

  const events = route.events ?? {};
  const base: Omit<ClientPayload, "task" | "sha"> = {
    key: route.key,
    repo: String(data?.repository?.full_name ?? "") || undefined,
    event,
    action: null,
    pr: null,
  };
  let tasks: string[] = [];
  let sha = "";
  let before: string | undefined;

  if (event === "push") {
    if (data.deleted) return json({ ignored: "branch deleted" });
    // 只处理默认分支（或路由里指定的分支），避免功能分支的 push 触发部署类任务
    const branch = String(data.ref ?? "").replace(/^refs\/heads\//, "");
    const defaultBranch = String(data?.repository?.default_branch ?? "");
    const allowed = (events as any).push_branches ?? (defaultBranch ? [defaultBranch] : []);
    if (allowed.length > 0 && !allowed.includes(branch)) {
      return json({ ignored: `branch ${branch}` });
    }
    sha = String(data.after ?? "");
    before = typeof data.before === "string" ? data.before : undefined;
    tasks = events.push ?? [];
  } else if (event === "pull_request") {
    const actions = events.pull_request_actions ?? ["opened", "synchronize", "reopened"];
    if (!actions.includes(String(data.action))) return json({ ignored: `action ${data.action}` });
    sha = String(data?.pull_request?.head?.sha ?? "");
    before = String(data?.pull_request?.base?.sha ?? "") || undefined;
    base.action = String(data.action);
    base.pr = Number(data?.pull_request?.number ?? 0) || null;
    tasks = events.pull_request ?? [];
  } else {
    return json({ ignored: `event ${event}` });
  }

  if (!SHA_RE.test(sha)) return json({ ignored: "invalid sha" }, 400);
  tasks = allowTasks(route, tasks);
  if (tasks.length === 0) return json({ ignored: "no task configured" });

  const results = await dispatchAll(env, tasks.map((task) => ({ ...base, task, sha, before })));
  const failed = results.filter((r) => r.status !== 204);
  return json({ dispatched: results }, failed.length ? 502 : 202);
}

/* -------------------------------- core ---------------------------------- */

async function dispatchAll(env: Env, payloads: ClientPayload[]) {
  const out: { task: string; status: number; error?: string }[] = [];
  let token: string;
  try {
    token = await installationToken(env, env.TARGET_REPO);
  } catch (err) {
    return payloads.map((p) => ({ task: p.task, status: 0, error: String(err).slice(0, 300) }));
  }

  for (const payload of payloads) {
    try {
      const res = await fetch(`https://api.github.com/repos/${env.TARGET_REPO}/dispatches`, {
        method: "POST",
        headers: ghHeaders(`Bearer ${token}`),
        body: JSON.stringify({ event_type: "dispatch", client_payload: payload }),
      });
      const entry: { task: string; status: number; error?: string } = { task: payload.task, status: res.status };
      if (res.status !== 204) {
        entry.error = (await res.text()).slice(0, 300);
        if (res.status === 401) TOKEN_CACHE.delete(env.TARGET_REPO);
      }
      out.push(entry);
    } catch (err) {
      out.push({ task: payload.task, status: 0, error: String(err).slice(0, 300) });
    }
  }
  return out;
}

function allowTasks(route: Route, tasks: string[]): string[] {
  const valid = tasks.filter((t) => TASK_RE.test(t));
  if (!route.allow || route.allow.length === 0) return valid;
  return valid.filter((t) => route.allow!.includes(t));
}

function loadRoutes(env: Env): { map: Routes } | { error: string } {
  const map: Routes = {};

  if (env.ROUTES) {
    let parsed: any;
    try {
      parsed = JSON.parse(env.ROUTES);
    } catch (err) {
      return { error: `ROUTES 不是合法 JSON: ${String(err)}` };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { error: "ROUTES 必须是对象" };
    }
    Object.assign(map, parsed);
  }

  // 仓库内变量只补充 ROUTES 里没有的仓库 ID，secret 优先，便于逐项目迁移。
  if (env.ROUTES_VAR) {
    try {
      const extra = JSON.parse(env.ROUTES_VAR);
      if (extra && typeof extra === "object" && !Array.isArray(extra)) {
        for (const [repoId, route] of Object.entries(extra)) {
          if (!(repoId in map)) map[repoId] = route as Route;
        }
      } else {
        console.error("ROUTES_VAR 必须是对象");
      }
    } catch (err) {
      console.error(`ROUTES_VAR 不是合法 JSON: ${String(err)}`);
    }
  }

  return { map };
}

function loadCron(env: Env): CronRoute[] {
  try {
    const parsed = JSON.parse(env.CRON_ROUTES ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (r: any) => typeof r?.cron === "string" && KEY_RE.test(String(r?.key)) && TASK_RE.test(String(r?.task)),
    );
  } catch {
    return [];
  }
}

/* ------------------------------ utilities ------------------------------- */

function ghHeaders(auth: string): Record<string, string> {
  const h: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": "misaka-dispatcher",
    "x-github-api-version": "2022-11-28",
  };
  if (auth) h.authorization = auth;
  return h;
}

/** 兼容多行 PEM 与单行 base64 的 PEM */
function pemToBuffer(secret: string): ArrayBuffer {
  let pem = secret.trim();
  if (!pem.includes("BEGIN")) pem = atob(pem.replace(/\s+/g, ""));
  const body = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const bin = atob(body);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return buf.buffer;
}

function b64url(input: string | ArrayBuffer): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : new Uint8Array(input);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function verifySignature(body: string, header: string, secret: string): Promise<boolean> {
  if (!header.startsWith("sha256=")) return false;
  const expected = "sha256=" + (await hmacHex(secret, body));
  return timingSafeEqual(expected, header);
}

async function hmacHex(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return Array.from(new Uint8Array(mac))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}
