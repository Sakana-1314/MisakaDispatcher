# Misaka-Dispatcher

私有仓库的 CI 事件，派发到公开仓库的免费 runner 上执行；任务逻辑留在私有仓库。

## 原理

```
私有仓库 webhook ──► Worker (dispatcher.797966.xyz) ──► 公开仓库 Misaka-Dispatcher
                       验签 + 路由 + 派发                    │
                                                            ├─ 解析 key → 私有仓库
                                                            ├─ checkout 私有仓库 @sha
                                                            ├─ 执行 .github/tasks/<task>.sh
                                                            └─ 状态/日志回写私有仓库
```

- GitHub 不允许公开仓库调用私有仓库的 reusable workflow，所以公开侧只能 checkout 私有仓库再跑脚本
- Worker 用 GitHub App 私钥签 9 分钟 JWT，换 1 小时安装令牌（内存缓存，无状态、不用 KV/D1）
- 路由表按**仓库数字 ID** 索引，Worker 不存私有仓库名；派发负载带 `key / task / sha / repo / event / action / pr`，`repo` 取自 webhook 事件，执行器收到后立即 mask，不落任何配置
- 执行器把任务 stdout 重定向到文件，公开日志只留「开始/成功」；失败时把日志作为评论写回私有仓库
- 私有仓库任务约定：`.github/tasks/<task>.sh`，退出码 0 为成功；注入 `CI_KEY / CI_TASK / CI_SHA / CI_EVENT / CI_ACTION / CI_PR / CI_BEFORE / CI_REPO / CI_RUN_URL / GH_TOKEN / PACKAGES_TOKEN`

## 代码包 Release

私有仓库的代码包任务（如 `upload-miniprogram`）会把加密 ZIP 发到**本仓库的 Release**：
执行器用同一个 App 的执行仓库安装令牌（`PACKAGES_TOKEN`，contents: write）创建/清理 `mp-*` Release；
上传节点按公开网页地址匿名下载。业务代码仍留在私有仓库，本仓库只承载加密产物。

## 部署

### 1. GitHub App

在 GitHub → Settings → Developer settings → GitHub Apps → New GitHub App 创建：

| 项 | 值 |
| --- | --- |
| Webhook URL | `https://dispatcher.797966.xyz/webhook` |
| Webhook secret | 自己生成一串随机值 |
| 权限 | Contents: Read & write；Statuses: Read & write；Issues: Read & write；Metadata: Read；Pull requests: Read |
| 事件 | push、pull_request |

创建后生成私钥，转成单行 base64：`base64 -w0 private-key.pem`；再把 App 安装到执行仓库和所有需要派发的私有仓库。

### 2. Worker

`worker/wrangler.toml` 的 `[vars]` 填 `TARGET_REPO`、`GITHUB_APP_ID`；secret 只有两项：

```bash
cd worker
npx wrangler secret put APP_PRIVATE_KEY   # 单行 base64 的私钥
npx wrangler secret put WEBHOOK_SECRET    # 与 App 的 webhook secret 一致
```

路由表放 `[vars]` 的 `ROUTES_VAR`（公开变量，按仓库数字 ID，`gh api repos/owner/repo --jq .id`）；旧的 `ROUTES` secret 仍会合并，secret 优先，便于逐项目迁移：

```json
{
  "123456789": {
    "key": "demo",
    "events": {
      "push": ["test"],
      "push_branches": ["main"],
      "pull_request": ["pr-test"],
      "pull_request_actions": ["opened", "synchronize", "reopened"]
    }
  }
}
```

部署由 **Cloudflare Workers Builds** 负责：Dashboard → Workers & Pages → 该 Worker → 设置 → 构建 → 连接 Git 存储库，仓库 `Sakana-1314/Misaka-Dispatcher`、分支 `main`、部署命令 `cd worker && npx wrangler deploy`。push 即自动部署，GitHub 侧不存任何 Cloudflare 凭据。

公开仓库需要的 Secrets / Variables：

公开仓库的 Secrets / Variables（**共享配置**，所有项目复用）：

| 名称 | 类型 | 内容 |
| --- | --- | --- |
| `APP_ID` | Variable | GitHub App ID |
| `APP_PRIVATE_KEY` | Secret | App 私钥（原始 PEM） |
| `REPO_MAP` | Secret | `{"<key>":"owner/private-repo"}`，仅手动派发兜底；webhook 事件由负载自带仓库名 |
| `TENCENT_REGISTRY_USERNAME` / `TENCENT_REGISTRY_PASSWORD` | Secret | 腾讯云镜像仓库共享凭据，所有项目复用；环境级同名 secret 可覆盖 |

判断标准：密码、私钥、令牌放 Secret；App ID、站点地址、镜像地址等非凭证配置放 Variable；仓库名不落盘，随 webhook 事件传递。

项目级配置放在**同名 environment** 里（Settings → Environments，如 `misaka` / `cicada` / `equipment`），只放本项目的东西：

| 变量名 | 类型 | 用途 |
| --- | --- | --- |
| `MINIPROGRAM_PRIVATE_KEY` | Secret | 小程序上传密钥 |
| `ZIP_PASSWORD` | Secret | 代码包加密口令 |
| `APIFOX_TOKEN` | Secret | Apifox 同步令牌 |
| `CX_TEACHER` / `CX_STUDENT` | Secret | 学习通测试账号 |
| `PUBLISH` | Secret | 发布脚本内容 |
| `BASE_URL` | Variable | 站点基地址 |
| `SSH_HOST` / `SSH_PORT` / `SSH_USER` | Variable | 部署目标机 |
| `SSH_PRIVATE_KEY` | Secret | 部署私钥 |

镜像地址这类项目配置直接写在私有仓库的 `.github/tasks/<task>.sh` 里，由私有仓库自己维护，执行仓库不存。

新增项目 = 建一个同名 environment（只放项目密钥；没有可留空）+ 在 `ROUTES_VAR` 里加一条；私有仓库名由 webhook 负载带入，不需要写进 `REPO_MAP`。新增变量 = 在对应 environment 里加，再到工作流的 `env:` 列表里加一行。

定时任务用 `[triggers] crons` 加 `CRON_ROUTES`（`[{"cron":"0 22 * * *","key":"demo","task":"cleanup"}]`），定时任务 checkout 默认分支。

### 3. 私有仓库

设置 webhook：URL 同上、Content type `application/json`、Secret 与 `WEBHOOK_SECRET` 一致、事件 `push` + `pull_request`；并在 `.github/tasks/` 下写好任务脚本。

## 轮询兜底

`poll.yml` 每 5 分钟检查 `ROUTES_VAR` 里带 `poll: true` 的项目：列出 open PR 与 `push_branches` 的 HEAD，若某个任务还没有 `dispatcher/<task>` 状态，就用 `repository_dispatch` 补发（仓库名取自 App 安装仓库列表并 mask）。Worker 不可用或尚未部署时也能让 CI 自动跑起来；已经写入状态（pending/success/failure）的任务不会重复补发。Worker 正常后可用仓库变量 `POLL_ENABLED=false` 关闭。

GitHub 自带的 schedule 可能延迟或丢触发，实际用外部定时器兜底：服务器 cron 每 5 分钟用 App installation token 发 `repository_dispatch`（`event_type: poll`）触发同一个工作流。
