# MisakaDispatcher

私有仓库 → 公开仓库的通用任务派发器。**执行逻辑留在私有仓库，公开侧只放执行器。**

## 为什么需要它

GitHub 的免费 Actions 分钟只对公开仓库不限量，私有仓库按分钟计费；而公开仓库又不允许调用私有仓库的 reusable workflow（实测会报 `error parsing called workflow`）。于是把两者拼起来：

```
私有仓库 webhook              Cloudflare Worker                公开仓库（本仓库）
   push / pull_request  ──►  dispatcher.github.797966.xyz  ──►  dispatch.yml
                              验签 + 路由 + 派发                    │
                                                                   ├─ 解析 key → 私有仓库（secret）
                                                                   ├─ checkout 私有仓库 @sha
                                                                   ├─ 跑 .github/tasks/<task>.sh
                                                                   └─ 状态/日志回写私有仓库
```

- 计算发生在公开仓库的 GitHub-hosted runner 上，不消耗私有仓库的计费额度
- 任务脚本、业务逻辑、密钥全在私有仓库里，本仓库不含任何项目相关内容
- 公开侧运行日志里不会出现私有仓库名、分支名或任务输出

## 组成

| 路径 | 作用 |
| --- | --- |
| `worker/` | Cloudflare Worker：webhook 接收、HMAC 验签、路由、派发、手动 API、GitHub App 令牌 |
| `worker/src/index.ts` 里的 `/` 与 `/setup` | 授权前端：控制台面板、App 一键创建与凭据展示 |
| `.github/workflows/dispatch.yml` | 通用执行器：checkout 私有仓库并运行任务脚本 |

## 部署 Worker

Worker 是**无状态**的：不依赖 KV / D1 / Durable Objects，安装令牌只放在内存里（过期自动重建，isolate 回收后自然消失）。所有密钥都来自 `wrangler secret`。

```bash
cd worker
npx wrangler login                        # 首次
# 部署（之后由 GitHub Actions 自动完成，见下）
```

### 1. 创建 GitHub App（推荐，替代 PAT）

部署完成后打开 `https://<你的域名>/setup`，点「去 GitHub 创建」：

- 页面会带着 manifest 提交到 GitHub，一次性创建 App（Contents 读写、Statuses 写、Issues 写、Metadata 读；订阅 push / pull_request）
- 创建成功会跳回 `/setup/callback`，页面上**只显示一次**凭据：App ID、Slug、私钥（单行 base64）、Webhook Secret
- 按页面给的命令写入：

```bash
# App ID / Slug 写进 wrangler.toml 的 [vars]（公开信息）
npx wrangler secret put APP_PRIVATE_KEY   # 粘贴页面上的单行 base64
echo '<webhook secret>' | npx wrangler secret put WEBHOOK_SECRET
echo '<api token>'      | npx wrangler secret put API_TOKEN
echo '<routes json>'    | npx wrangler secret put ROUTES
```

然后到 `https://github.com/apps/<slug>/installations/new` 把 App 安装到需要的仓库（执行仓库 + 各私有仓库），否则 Worker 换取不到安装令牌。

> 私钥支持两种格式：标准多行 PEM，或 PEM 的 base64 单行编码（推荐，`.dev.vars` / secret 都不会被换行破坏）。

### 2. 自动部署（Cloudflare 侧绑定仓库）

Worker 的部署由 **Cloudflare Workers Builds** 负责，不在 GitHub 里存任何 token：

1. Cloudflare Dashboard → Workers & Pages → `github-dispatcher` → Settings → Builds → Connect
2. 选择 `Sakana-1314/MisakaDispatcher`，分支 `main`
3. Root directory 填 `worker`，Deploy command 用 `npx wrangler deploy`
4. 之后每次 push 到 `main` 都会自动构建部署，部署记录在 Worker 的 Deployments 里

连接步骤会安装 Cloudflare 的 GitHub App 到你选的仓库。

### 3. 域名

`wrangler.toml` 绑定了 `dispatcher.github.797966.xyz` 与 `dispatcher.797966.xyz` 两个自定义域。

`TARGET_REPO` / `PUBLIC_BASE_URL` / `GITHUB_APP_ID` / `GITHUB_APP_SLUG` 都在 `wrangler.toml` 的 `[vars]` 里改。


## 路由表

`ROUTES` 是 **secret**，按**仓库数字 ID** 索引，不写仓库名：

```json
{
  "123456789": {
    "key": "demo",
    "events": {
      "push": ["test"],
      "pull_request": ["pr-check", "preview"],
      "pull_request_actions": ["opened", "synchronize", "reopened"],
      "manual": ["deploy"]
    }
  }
}
```

- key 只是不透明标识，`REPO_MAP`（本仓库 secret）负责把 key 映射到真实仓库：
  `{"demo": "owner/private-repo"}`
- 仓库 ID 可以从 webhook 的 `ping` 投递里看到，或 `gh api repos/owner/repo --jq .id`
- `allow` 可选的收窄白名单；`events` 缺省表示该事件不触发

## 定时任务（可选）

Worker 支持 Cloudflare Cron Trigger，用来接替原来 `schedule:` 触发的 CI：

1. `wrangler.toml` 的 `[triggers] crons` 里声明表达式
2. `CRON_ROUTES`（secret）里把表达式映射到 key + task：

```json
[
  { "cron": "0 22 * * *", "key": "demo", "task": "cleanup" }
]
```

定时任务不带提交 SHA，执行器会 checkout 私有仓库的默认分支，并把状态写到该分支 HEAD 上。

## 公开仓库需要的 Secrets

| Secret | 用途 |
| --- | --- |
| `REPO_MAP` | `{"<key>":"owner/private-repo"}` |
| `SOURCE_PAT` | 对私有仓库 `contents:read` + `commit statuses:write` + `issues:write` 的 PAT |

## 在私有仓库里写任务

约定：`<私有仓库>/.github/tasks/<task>.sh`，退出码 0 即成功。

运行环境（环境变量）由执行器注入：

| 变量 | 说明 |
| --- | --- |
| `CI_KEY` / `CI_TASK` | 路由 key、任务名 |
| `CI_SHA` | 本次提交 SHA（checkout 的就是它） |
| `CI_EVENT` / `CI_ACTION` / `CI_PR` / `CI_BEFORE` | 事件上下文 |
| `CI_REPO` | 私有仓库 `owner/name` |
| `CI_RUN_URL` | 公开侧运行地址 |
| `GH_TOKEN` | `SOURCE_PAT`，脚本里可以直接 `gh api` 回写 PR、状态、产物 |

示例 `.github/tasks/test.sh`：

```bash
#!/usr/bin/env bash
set -euo pipefail
go test ./...
gh api "repos/$CI_REPO/statuses/$CI_SHA" \
  -f state=success -f context="test/unit" -f description="单测通过"
```

### 日志与隐私

- 任务的标准输出**不会**进入公开日志，而是写到执行器容器内的 `/tmp/task.log`
- 任务失败时，最多 60KB 日志会作为评论写到私有仓库（有 `CI_PR` 写 PR，否则写提交评论）
- 私有仓库名在日志中被 `::add-mask::` 遮蔽
- 派发负载里只有 `key`、`task`、`sha`，公开运行页看不到仓库身份

## 接入一个新项目

1. 私有仓库加 `.github/tasks/*.sh`
2. 在 `ROUTES` 里按仓库数字 ID 加一条，起一个 key，声明各事件要跑的任务
3. 在 `REPO_MAP` 里把 key 映射到 `owner/repo`
4. 私有仓库设置 webhook：
   - Payload URL：`https://dispatcher.797966.xyz/webhook`
   - Content type：`application/json`
   - Secret：与 `WEBHOOK_SECRET` 一致
   - 事件：`push`、`pull_request`
5. 先跑一次 `ping`（在 webhook 页面点 Redeliver）确认 Worker 返回 200

## 手动派发

```bash
curl -X POST https://dispatcher.github.797966.xyz/api/dispatch \
  -H "authorization: Bearer $API_TOKEN" \
  -H "content-type: application/json" \
  -d '{"key":"demo","task":"deploy","sha":"<40位sha>"}'
```

`GET /api/routes` 可以列出已配置的 key 与可手动触发的任务（需要 bearer）。

## 控制台（授权前端）

打开 `/` 会看到一个单页面板：

- 输入 `API_TOKEN` 后保存在浏览器 localStorage（不落服务端，Worker 无状态）
- 展示运行状态：App 是否配置、安装在哪些账号、已配置的 key、执行仓库与对外地址
- 手动派发表单：选 key / task、填 40 位 SHA，直接调 `/api/dispatch`
- 顶部入口：`/setup` 创建或重建 GitHub App、App 安装链接、健康检查

页面与 `/setup` 都是 Worker 内联渲染，无外部静态资源、无第三方脚本。

## 安全边界

- **凭据全部走 `wrangler secret`**，不进代码和 `wrangler.toml`；App 私钥建议用单行 base64 存入
- App 安装令牌 1 小时自动过期，只存在内存里；`APP_PRIVATE_KEY` 泄露前只能签 9 分钟有效期的 JWT
- 未配置 App 时才回落到 `GITHUB_TOKEN`（PAT），迁移完成后应删除该 secret
- Worker 只把已登记仓库（按数字 ID 且在 `ROUTES` 内）的事件派发出去，未知仓库直接忽略
- 所有 webhook 都做 `X-Hub-Signature-256` 常量时间比对；`/api/*` 走 bearer
- 执行器里 `permissions: {}`，不用 `GITHUB_TOKEN`，任务只能用显式传入的 `SOURCE_PAT`（后续可换成 App 令牌）
- `persist-credentials: false`，私有仓库凭据不会留在 `.git/config` 里
- 任务脚本来自私有仓库，属于受信代码；**不要**让执行器 checkout 未审核的 fork PR 分支
- 私有仓库的 PR 触发跑的是该 PR 的 head SHA，若仓库接受外部贡献者，需自行限制

## 已知限制

- 一个任务一个 job，任务之间不共享文件系统；需要产物传递就用私有仓库的 Release/Artifact 或对象存储
- 单任务超时 60 分钟，可在 `dispatch.yml` 调整
- 公开仓库的 runner 是标准 GitHub-hosted（`ubuntu-24.04`），需要 docker/GPU 之类特殊环境的任务应继续用自托管 runner
