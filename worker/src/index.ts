/**
 * MisakaDispatcher Worker
 *
 * 私有仓库 webhook → 公开执行仓库 repository_dispatch。
 *
 * 无状态设计：
 * - 不依赖 KV / D1 / Durable Objects，所有状态都在内存里（安装令牌按过期时间缓存，isolate 回收即重建）；
 * - App 私钥、webhook 密钥、API token 全部来自 wrangler secret；
 * - 路由表按仓库数字 ID 索引，Worker 不存私有仓库名。
 *
 * /setup 提供 GitHub App 的 manifest 一键创建页，回调里把生成的凭据一次性展示，
 * 由人手动写入 Cloudflare secret —— 因此 Worker 自身不需要持久化任何密钥。
 */

export interface Env {
  /** 公开执行仓库，如 owner/MisakaDispatcher */
  TARGET_REPO: string;
  /** 对外可访问的基地址，如 https://dispatcher.example.com */
  PUBLIC_BASE_URL: string;
  /** GitHub App ID（普通变量） */
  GITHUB_APP_ID: string;
  /** GitHub App slug，用于安装链接（普通变量） */
  GITHUB_APP_SLUG: string;
  /** App 私钥 PEM（secret） */
  APP_PRIVATE_KEY: string;
  /** 旧 PAT，仅在 App 未配置时兜底（secret，可删） */
  GITHUB_TOKEN?: string;
  /** webhook HMAC 密钥（secret） */
  WEBHOOK_SECRET: string;
  /** /api/* 的 bearer token（secret） */
  API_TOKEN: string;
  /** 路由表 JSON（secret） */
  ROUTES: string;
  /** 定时任务 JSON（secret） */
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

const HTML_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
};

const MAX_BODY = 256 * 1024;
const SHA_RE = /^[0-9a-f]{40}$/;
const KEY_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const TASK_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;

/** 安装令牌内存缓存：repo → token */
const TOKEN_CACHE = new Map<string, { token: string; expiresAt: number }>();
/** 仓库 → installation id 缓存 */
const INSTALL_CACHE = new Map<string, number>();

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "GET" && (path === "/health" || path === "/api/health")) {
      return json({
        ok: true,
        service: "misaka-dispatcher",
        app: {
          configured: appConfigured(env),
          id: env.GITHUB_APP_ID || null,
          slug: env.GITHUB_APP_SLUG || null,
          key_len: (env.APP_PRIVATE_KEY || "").length,
        },
      });
    }

    if (request.method === "GET" && path === "/") return html(dashboardPage(env));
    if (request.method === "GET" && path === "/setup") return html(setupPage(env));
    if (request.method === "GET" && path === "/setup/callback") return handleManifestCallback(request, env);

    if (request.method === "POST" && path === "/webhook") return handleWebhook(request, env);

    if (path.startsWith("/api/")) {
      if (!bearerOk(request, env.API_TOKEN)) return json({ error: "unauthorized" }, 401);
      if (request.method === "GET" && path === "/api/meta") return apiMeta(env);
      if (request.method === "GET" && path === "/api/routes") return listRoutes(env);
      if (request.method === "POST" && path === "/api/dispatch") return handleManual(request, env);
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
    ctx.waitUntil(dispatchAll(env, payloads));
  },
};

/* ------------------------------ GitHub App ------------------------------ */

function appConfigured(env: Env): boolean {
  return Boolean(env.GITHUB_APP_ID && env.APP_PRIVATE_KEY);
}

/** 用 App 私钥签 RS256 JWT（有效期 9 分钟） */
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

/** 取仓库对应的安装 ID（带内存缓存） */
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

/** 取安装令牌（无状态缓存，过期前 5 分钟重建） */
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
  TOKEN_CACHE.set(repo, {
    token: data.token,
    expiresAt: new Date(data.expires_at).getTime(),
  });
  return data.token;
}

async function repoToken(env: Env, repo: string): Promise<string> {
  if (appConfigured(env)) return installationToken(env, repo);
  if (env.GITHUB_TOKEN) return env.GITHUB_TOKEN;
  throw new Error("未配置 GitHub App，也没有 GITHUB_TOKEN 兜底");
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
  const base: Omit<ClientPayload, "task" | "sha"> = { key: route.key, event, action: null, pr: null };
  let tasks: string[] = [];
  let sha = "";
  let before: string | undefined;

  if (event === "push") {
    if (data.deleted) return json({ ignored: "branch deleted" });
    sha = String(data.after ?? "");
    before = typeof data.before === "string" ? data.before : undefined;
    tasks = events.push ?? [];
  } else if (event === "pull_request") {
    const actions = events.pull_request_actions ?? ["opened", "synchronize", "reopened"];
    if (!actions.includes(String(data.action))) return json({ ignored: `action ${data.action}` });
    sha = String(data?.pull_request?.head?.sha ?? "");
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

/* -------------------------------- manual -------------------------------- */

async function apiMeta(env: Env): Promise<Response> {
  const routes = loadRoutes(env);
  const meta: any = {
    app: { configured: appConfigured(env), id: env.GITHUB_APP_ID || null, slug: env.GITHUB_APP_SLUG || null },
    target_repo: env.TARGET_REPO,
    public_base_url: env.PUBLIC_BASE_URL,
    routes: "error" in routes ? [] : Object.values(routes.map).map((r) => ({
      key: r.key,
      manual: allowTasks(r, r.events?.manual ?? []),
    })),
    installations: [],
  };
  if (appConfigured(env)) {
    try {
      const jwt = await appJwt(env);
      const res = await fetch("https://api.github.com/app/installations", {
        headers: ghHeaders(`Bearer ${jwt}`),
      });
      if (res.ok) {
        const list: any[] = await res.json();
        meta.installations = list.map((i) => ({
          id: i.id,
          account: i.account?.login,
          repos: i.repository_selection,
        }));
      }
    } catch {
      /* 查询失败不影响页面 */
    }
  }
  return json(meta);
}

async function listRoutes(env: Env): Promise<Response> {
  const routes = loadRoutes(env);
  if ("error" in routes) return json({ error: routes.error }, 500);
  return json({
    routes: Object.values(routes.map).map((r) => ({ key: r.key, manual: allowTasks(r, r.events?.manual ?? []) })),
  });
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
  let token: string;
  try {
    token = await repoToken(env, env.TARGET_REPO);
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
        // 令牌可能被吊销，清缓存下次重建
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
  try {
    const parsed = JSON.parse(env.ROUTES ?? "{}");
    if (!parsed || typeof parsed !== "object") return { error: "ROUTES 必须是对象" };
    return { map: parsed as Routes };
  } catch (err) {
    return { error: `ROUTES 不是合法 JSON: ${String(err)}` };
  }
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

/* ------------------------------ App manifest ---------------------------- */

function setupPage(env: Env): string {
  const base = (env.PUBLIC_BASE_URL || "").replace(/\/$/, "");
  const manifest = {
    name: "MisakaDispatcher",
    url: base || "https://github.com",
    hook_attributes: { url: `${base}/webhook`, active: true },
    redirect_url: `${base}/setup/callback`,
    public: false,
    default_permissions: {
      metadata: "read",
      contents: "write",
      statuses: "write",
      issues: "write",
      pull_requests: "read",
    },
    default_events: ["push", "pull_request"],
    request_oauth_on_install: false,
    setup_on_update: true,
  };
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>创建 GitHub App · MisakaDispatcher</title>
<style>${baseCss()}</style></head><body>
<main>
  <h1>创建 GitHub App</h1>
  <p class="muted">这一步在 GitHub 上创建 App，并把 App ID、私钥、webhook secret 显示给你。凭据只用于写入 Cloudflare secret，Worker 不保存任何密钥。</p>
  <div class="card">
    <ul class="list">
      <li>权限：Contents 读写、Statuses 写、Issues 写、Metadata 读</li>
      <li>事件：push、pull_request</li>
      <li>Webhook：<code>${escapeHtml(base)}/webhook</code></li>
      <li>回调：<code>${escapeHtml(base)}/setup/callback</code></li>
    </ul>
  </div>
  <form id="f" method="post" action="https://github.com/settings/apps/new">
    <input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(manifest))}">
    <button class="primary" type="submit">去 GitHub 创建</button>
  </form>
  <p class="muted small">创建后会跳回本页并展示一次凭据，务必当场保存。</p>
  <p><a href="/">← 返回面板</a></p>
</main></body></html>`;
}

async function handleManifestCallback(request: Request, env: Env): Promise<Response> {
  const code = new URL(request.url).searchParams.get("code");
  if (!code) return html(`<main><h1>缺少 code</h1><p><a href="/setup">重试</a></p></main>`);

  const res = await fetch(`https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`, {
    method: "POST",
    headers: ghHeaders(""),
  });
  if (!res.ok) {
    const text = (await res.text()).slice(0, 300);
    return html(`<main><h1>兑换失败</h1><pre>${escapeHtml(text)}</pre><p><a href="/setup">重试</a></p></main>`, 502);
  }
  const data: any = await res.json();
  const pem = String(data.pem ?? "");
  const base = (env.PUBLIC_BASE_URL || "").replace(/\/$/, "");

  const block = (id: string, label: string, value: string, rows = 6) => `
  <div class="card">
    <div class="row"><strong>${escapeHtml(label)}</strong><button class="ghost" data-copy="${id}">复制</button></div>
    <textarea id="${id}" rows="${rows}" spellcheck="false">${escapeHtml(value)}</textarea>
  </div>`;

  return html(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>App 创建完成 · MisakaDispatcher</title><style>${baseCss()}</style></head><body>
<main>
  <h1>App 创建完成</h1>
  <p class="warn">凭据只显示这一次，请立刻按下面命令写入 Cloudflare secret。</p>

  <div class="card">
    <div class="row"><strong>App ID</strong><span class="mono">${escapeHtml(String(data.id ?? ""))}</span></div>
    <div class="row"><strong>Slug</strong><span class="mono">${escapeHtml(String(data.slug ?? ""))}</span></div>
  </div>

  ${block("pem", "Private key（单行 base64，直接当 APP_PRIVATE_KEY 用）", btoa(pem), 8)}
  ${block("secret", "Webhook secret", String(data.webhook_secret ?? ""), 2)}

  <div class="card">
    <strong>1. 把 App ID / Slug 填进 <code>worker/wrangler.toml</code> 的 [vars]</strong>
    <pre id="vars">GITHUB_APP_ID = "${escapeHtml(String(data.id ?? ""))}"
GITHUB_APP_SLUG = "${escapeHtml(String(data.slug ?? ""))}"</pre>
    <button class="ghost" data-copy="vars">复制</button>
  </div>

  <div class="card">
    <strong>2. 写入 Cloudflare secret（在 worker/ 目录执行）</strong>
    <pre id="cmds">cd worker
echo 'APP_PRIVATE_KEY_B64_ABOVE' | npx wrangler secret put APP_PRIVATE_KEY
echo 'WEBHOOK_SECRET_ABOVE' | npx wrangler secret put WEBHOOK_SECRET
echo '&lt;你的 API token&gt;' | npx wrangler secret put API_TOKEN
echo '&lt;ROUTES JSON&gt;' | npx wrangler secret put ROUTES</pre>
    <button class="ghost" data-copy="cmds">复制</button>
  </div>

  <div class="card">
    <strong>然后把 App 安装到仓库</strong>
    <p><a class="primary link" href="https://github.com/apps/${escapeHtml(String(data.slug ?? ""))}/installations/new">安装 ${escapeHtml(String(data.slug ?? ""))}</a></p>
    <p class="muted small">安装范围只勾选需要的仓库：执行仓库（派发）+ 私有仓库（读取/状态回写）。</p>
  </div>

  <p><a href="/">← 返回面板</a> ｜ <a href="${escapeHtml(base)}/setup">重新创建</a></p>
</main>
<script>
document.querySelectorAll("[data-copy]").forEach(function (b) {
  b.addEventListener("click", function () {
    var el = document.getElementById(b.getAttribute("data-copy"));
    var text = el.value !== undefined ? el.value : el.textContent;
    navigator.clipboard.writeText(text).then(function () {
      b.textContent = "已复制"; setTimeout(function () { b.textContent = "复制"; }, 1200);
    });
  });
});
</script></body></html>`);
}

/* -------------------------------- pages --------------------------------- */

function dashboardPage(env: Env): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>MisakaDispatcher</title><style>${baseCss()}</style></head><body>
<main>
  <h1>MisakaDispatcher</h1>
  <p class="muted">私有仓库 → 公开执行仓库的通用派发器</p>

  <div class="card">
    <div class="row"><strong>API Token</strong><button class="ghost" id="save">保存到本机</button></div>
    <input id="token" type="password" placeholder="粘贴 API_TOKEN，仅存 localStorage" autocomplete="off">
    <p class="muted small" id="authstate">未验证</p>
  </div>

  <div class="card" id="meta"><p class="muted">加载中…</p></div>

  <div class="card">
    <strong>手动派发</strong>
    <div class="grid">
      <select id="key"></select>
      <select id="task"></select>
    </div>
    <input id="sha" placeholder="40 位 commit SHA" spellcheck="false">
    <button class="primary" id="run">派发</button>
    <pre id="out" class="muted small"></pre>
  </div>

  <p class="muted small">
    <a href="/setup">创建 / 重新生成 GitHub App</a> ·
    <a href="https://github.com/apps/${escapeHtml(env.GITHUB_APP_SLUG || "")}/installations/new">安装 App</a> ·
    <a href="/health">健康检查</a>
  </p>
</main>
<script>
var $ = function (id) { return document.getElementById(id); };
var token = localStorage.getItem("dispatcher_token") || "";
$("token").value = token;

function headers() { return { "authorization": "Bearer " + (localStorage.getItem("dispatcher_token") || "") }; }

async function api(path, opts) {
  opts = opts || {};
  var res = await fetch(path, Object.assign({}, opts, { headers: Object.assign(headers(), opts.headers || {}) }));
  var body = await res.json().catch(function () { return {}; });
  return { ok: res.ok, status: res.status, body: body };
}

async function loadMeta() {
  var r = await api("/api/meta");
  if (!r.ok) {
    $("meta").innerHTML = '<p class="warn">' + (r.status === 401 ? "Token 无效或未保存" : "加载失败 " + r.status) + "</p>";
    $("authstate").textContent = r.status === 401 ? "Token 无效" : "请求失败";
    return;
  }
  $("authstate").textContent = "已连接";
  var m = r.body;
  var inst = (m.installations || []).map(function (i) {
    return "<li>安装 #" + i.id + " → " + i.account + "（" + (i.repos === "all" ? "全部仓库" : "部分仓库") + "）</li>";
  }).join("") || "<li class='warn'>尚未安装 App</li>";
  $("meta").innerHTML =
    "<div class='row'><strong>运行状态</strong><span class='" + (m.app.configured ? "ok" : "warn") + "'>" +
    (m.app.configured ? "App 已配置" : "App 未配置，仍用 PAT 兜底") + "</span></div>" +
    "<ul class='list'><li>执行仓库：<code>" + m.target_repo + "</code></li>" +
    "<li>对外地址：<code>" + m.public_base_url + "</code></li>" +
    "<li>已配置 key：" + (m.routes.length ? m.routes.map(function (x) { return "<code>" + x.key + "</code>"; }).join(" ") : "<span class='warn'>无</span>") + "</li></ul>" +
    "<ul class='list'>" + inst + "</ul>";

  var key = $("key"), task = $("task");
  key.innerHTML = m.routes.map(function (x) { return "<option>" + x.key + "</option>"; }).join("");
  fillTasks();
  key.onchange = fillTasks;

  function fillTasks() {
    var r = m.routes.filter(function (x) { return x.key === key.value; })[0];
    task.innerHTML = (r ? r.manual : []).map(function (t) { return "<option>" + t + "</option>"; }).join("");
  }
}

$("save").onclick = function () {
  localStorage.setItem("dispatcher_token", $("token").value.trim());
  loadMeta();
};

$("run").onclick = async function () {
  var payload = { key: $("key").value, task: $("task").value, sha: $("sha").value.trim() };
  if (!/^[0-9a-f]{40}$/.test(payload.sha)) { $("out").textContent = "SHA 格式不对"; return; }
  $("out").textContent = "派发中…";
  var r = await api("/api/dispatch", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  });
  $("out").textContent = "HTTP " + r.status + "\\n" + JSON.stringify(r.body, null, 2);
};

if (token) loadMeta();
</script></body></html>`;
}

function baseCss(): string {
  return `:root{color-scheme:light dark;--bg:#0f1115;--fg:#e6e6e6;--muted:#9aa4b2;--card:#161a21;--line:#252b36;--pri:#4f8cff}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Noto Sans SC",sans-serif}
main{max-width:760px;margin:0 auto;padding:48px 20px 80px}
h1{font-size:26px;margin:0 0 6px}
.muted{color:var(--muted)}
.small{font-size:13px}
.warn{color:#ffb454}
.ok{color:#5ac878}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;margin:16px 0}
.row{display:flex;justify-content:space-between;align-items:center;gap:12px}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:10px 0}
input,select,textarea{width:100%;background:#0b0e13;border:1px solid var(--line);border-radius:8px;padding:10px;color:var(--fg);font:inherit}
input{margin:8px 0}
textarea{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;margin-top:8px}
button{cursor:pointer;border-radius:8px;padding:8px 14px;font:inherit;border:1px solid var(--line);background:#1d2430;color:var(--fg)}
button.primary{background:var(--pri);border-color:var(--pri);color:#fff;margin-top:8px}
button.ghost{padding:4px 10px;font-size:13px}
a{color:var(--pri);text-decoration:none}
a.link{display:inline-block;background:var(--pri);color:#fff;padding:8px 14px;border-radius:8px}
code{background:#0b0e13;border:1px solid var(--line);border-radius:6px;padding:1px 6px;font-size:13px}
pre{background:#0b0e13;border:1px solid var(--line);border-radius:8px;padding:12px;overflow:auto;white-space:pre-wrap}
ul.list{margin:8px 0;padding-left:18px}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}`;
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

/**
 * 兼容两种私钥格式：
 * - 标准 PEM（-----BEGIN ...-----，多行）
 * - PEM 的 base64 单行编码（推荐：secret / .dev.vars 都不会被换行和引号搞坏）
 */
function pemToBuffer(secret: string): ArrayBuffer {
  let pem = secret.trim();
  if (!pem.includes("BEGIN")) {
    // 单行 base64 的 PEM
    pem = atob(pem.replace(/\s+/g, ""));
  }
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

function escapeHtml(s: string): string {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function html(body: string, status = 200): Response {
  return new Response(body, { status, headers: HTML_HEADERS });
}
