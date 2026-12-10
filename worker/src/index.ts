/**
 * GitHub-Dispatcher
 *
 * 私有仓库 webhook → 公开执行仓库 repository_dispatch。
 *
 * 设计要点：
 * - 路由表按仓库「数字 ID」索引，Worker 里不存任何私有仓库名；
 * - 派发负载只含不透明的 key / task / sha，公开仓库的运行页看不到私有仓库身份；
 * - 所有入口都要签名或 bearer 校验，拒绝未登记仓库；
 * - 执行逻辑全部在私有仓库的 .ci/tasks/<task>.sh 里，公开侧只做搬运。
 */

export interface Env {
  /** 公开执行仓库，如 owner/GitHub-Dispatcher（普通变量，不是机密） */
  TARGET_REPO: string;
  /** 对 TARGET_REPO 有 contents:write 的 PAT（wrangler secret） */
  GITHUB_TOKEN: string;
  /** GitHub webhook 的 HMAC 密钥（wrangler secret） */
  WEBHOOK_SECRET: string;
  /** /api/* 的 bearer token（wrangler secret） */
  API_TOKEN: string;
  /** 路由表 JSON（wrangler secret），形如 {"<repoId>":{"key":"demo","events":{...}}} */
  ROUTES: string;
  /** 定时任务 JSON 数组（wrangler secret）：[{"cron":"0 22 * * *","key":"demo","task":"cleanup"}] */
  CRON_ROUTES?: string;
}

interface RouteEvents {
  push?: string[];
  pull_request?: string[];
  pull_request_actions?: string[];
  manual?: string[];
}

interface Route {
  key: string;
  /** 白名单，缺省时用 events 里声明的全部任务 */
  allow?: string[];
  events?: RouteEvents;
}

type Routes = Record<string, Route>;

interface ClientPayload {
  key: string;
  task: string;
  sha: string;
  before?: string;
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

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      return json({ ok: true, service: "github-dispatcher" });
    }

    if (request.method === "POST" && url.pathname === "/webhook") {
      return handleWebhook(request, env);
    }

    if (url.pathname.startsWith("/api/")) {
      if (!bearerOk(request, env.API_TOKEN)) return json({ error: "unauthorized" }, 401);
      if (request.method === "GET" && url.pathname === "/api/routes") return listRoutes(env);
      if (request.method === "POST" && url.pathname === "/api/dispatch") return handleManual(request, env);
    }

    return json({ error: "not found" }, 404);
  },

  /** Cloudflare Cron Trigger：按 CRON_ROUTES 把定时任务派发出去 */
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

    // waitUntil 保证派发在响应结束前完成
    ctx.waitUntil(dispatchAll(env, payloads));
  },
};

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
    event,
    action: null,
    pr: null,
  };

  let tasks: string[] = [];
  let sha = "";
  let before: string | undefined;

  if (event === "push") {
    if (data.deleted || data.created_branch_only) return json({ ignored: "no code change" });
    sha = String(data.after ?? "");
    before = typeof data.before === "string" ? data.before : undefined;
    tasks = events.push ?? [];
  } else if (event === "pull_request") {
    const actions = events.pull_request_actions ?? ["opened", "synchronize", "reopened"];
    if (!actions.includes(String(data.action))) return json({ ignored: `action ${data.action}` });
    sha = String(data?.pull_request?.head?.sha ?? "");
    before = undefined;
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

/* ------------------------------ manual API ------------------------------ */

async function listRoutes(env: Env): Promise<Response> {
  const routes = loadRoutes(env);
  if ("error" in routes) return json({ error: routes.error }, 500);
  // 只暴露 key 和任务名，不含任何仓库标识
  const view = Object.values(routes.map).map((r) => ({
    key: r.key,
    manual: allowTasks(r, r.events?.manual ?? []),
  }));
  return json({ routes: view });
}

async function handleManual(request: Request, env: Env): Promise<Response> {
  let body: any;
  try {
    body = await request.json();
  } catch {
    return json({ error: "bad json" }, 400);
  }

  const key = String(body?.key ?? "");
  const task = String(body?.task ?? "");
  const sha = String(body?.sha ?? "");
  if (!KEY_RE.test(key)) return json({ error: "bad key" }, 400);
  if (!TASK_RE.test(task)) return json({ error: "bad task" }, 400);
  if (!SHA_RE.test(sha)) return json({ error: "bad sha" }, 400);

  const routes = loadRoutes(env);
  if ("error" in routes) return json({ error: routes.error }, 500);
  const route = Object.values(routes.map).find((r) => r.key === key);
  if (!route) return json({ error: "unknown key" }, 404);
  if (!allowTasks(route, route.events?.manual ?? []).includes(task)) {
    return json({ error: "task not allowed" }, 403);
  }

  const payload: ClientPayload = {
    key,
    task,
    sha,
    event: "manual",
    action: null,
    pr: Number(body?.pr ?? 0) || null,
  };
  const result = await dispatchAll(env, [payload]);
  return json({ dispatched: result }, result[0].status === 204 ? 202 : 502);
}

/* -------------------------------- core ---------------------------------- */

async function dispatchAll(env: Env, payloads: ClientPayload[]) {
  const out: { task: string; status: number; error?: string }[] = [];
  for (const payload of payloads) {
    try {
      const res = await fetch(
        `https://api.github.com/repos/${env.TARGET_REPO}/dispatches`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${env.GITHUB_TOKEN}`,
            accept: "application/vnd.github+json",
            "content-type": "application/json",
            "user-agent": "github-dispatcher",
            "x-github-api-version": "2022-11-28",
          },
          body: JSON.stringify({ event_type: "dispatch", client_payload: payload }),
        },
      );
      const entry: { task: string; status: number; error?: string } = {
        task: payload.task,
        status: res.status,
      };
      if (res.status !== 204) entry.error = (await res.text()).slice(0, 300);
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
  try {
    const parsed = JSON.parse(env.ROUTES ?? "{}");
    if (!parsed || typeof parsed !== "object") return { error: "ROUTES must be an object" };
    return { map: parsed as Routes };
  } catch (err) {
    return { error: `ROUTES is not valid json: ${String(err)}` };
  }
}

/* ------------------------------ utilities ------------------------------- */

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

async function verifySignature(body: string, header: string, secret: string): Promise<boolean> {
  if (!header.startsWith("sha256=")) return false;
  const expected = "sha256=" + (await hmacHex(secret, body));
  return timingSafeEqual(expected, header);
}

function bearerOk(request: Request, token: string): boolean {
  const auth = request.headers.get("authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return false;
  return timingSafeEqual(auth.slice(7), token);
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
