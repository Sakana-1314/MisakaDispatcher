#!/usr/bin/env python3
"""轮询补发任务。

Worker 不可用（或尚未部署）时的兜底：按 ROUTES_VAR 里带 poll=true 的项目，
检查 open PR 与指定分支 HEAD 的 dispatcher 状态，缺失时用 repository_dispatch 补发。
状态一旦写入（pending/success/failure）就不再补发，避免重复执行。
"""
import json
import os
import subprocess
import sys
import tomllib

ROUTES_FILE = "worker/wrangler.toml"
TARGET = os.environ["TARGET_REPO"]
TOKEN = os.environ["GH_TOKEN"]


def api(path: str, method: str = "GET", body: dict | None = None) -> str:
    cmd = ["gh", "api", "-X", method, path]
    data = None
    if body is not None:
        cmd += ["--input", "-"]
        data = json.dumps(body)
    proc = subprocess.run(
        cmd,
        input=data,
        capture_output=True,
        text=True,
        env={**os.environ, "GH_TOKEN": TOKEN},
    )
    if proc.returncode != 0:
        raise RuntimeError(f"{method} {path} 失败：{proc.stderr.strip()[:300]}")
    return proc.stdout


def load_routes() -> dict:
    with open(ROUTES_FILE, "rb") as f:
        cfg = tomllib.load(f)
    return json.loads(cfg.get("vars", {}).get("ROUTES_VAR", "{}"))


def repo_map() -> dict[str, str]:
    data = json.loads(api("installation/repositories?per_page=100"))
    return {str(r["id"]): r["full_name"] for r in data.get("repositories", [])}


def status_contexts(repo: str, sha: str) -> set[str]:
    data = json.loads(api(f"repos/{repo}/commits/{sha}/statuses?per_page=100"))
    return {s.get("context", "") for s in data}


def dispatch(key: str, task: str, sha: str, repo: str) -> None:
    print(f"补发：{key} / {task} / {sha[:7]}")
    api(
        f"repos/{TARGET}/dispatches",
        "POST",
        {
            "event_type": "dispatch",
            "client_payload": {
                "key": key,
                "task": task,
                "sha": sha,
                "repo": repo,
                "event": "poll",
            },
        },
    )


def open_prs(repo: str) -> list[dict]:
    return json.loads(api(f"repos/{repo}/pulls?state=open&per_page=100"))


def latest_commit(repo: str, branch: str) -> str:
    return json.loads(api(f"repos/{repo}/commits/{branch}"))["sha"]


def default_branch(repo: str) -> str:
    return json.loads(api(f"repos/{repo}"))["default_branch"]


def main() -> int:
    routes = load_routes()
    repos = repo_map()
    dispatched = 0

    for repo_id, route in routes.items():
        if not isinstance(route, dict) or not route.get("poll"):
            continue
        key = str(route.get("key", ""))
        repo = repos.get(str(repo_id))
        if not key or not repo:
            print(f"::warning::路由 {repo_id} 解析不到仓库或 key，跳过")
            continue
        print(f"::add-mask::{repo}")
        events = route.get("events") or {}

        pr_tasks = events.get("pull_request") or []
        if pr_tasks:
            for pr in open_prs(repo):
                sha = (pr.get("head") or {}).get("sha", "")
                if not sha:
                    continue
                contexts = status_contexts(repo, sha)
                for task in pr_tasks:
                    if f"dispatcher/{task}" not in contexts:
                        dispatch(key, task, sha, repo)
                        dispatched += 1

        push_tasks = events.get("push") or []
        if push_tasks:
            branches = events.get("push_branches") or [default_branch(repo)]
            for branch in branches:
                sha = latest_commit(repo, branch)
                contexts = status_contexts(repo, sha)
                for task in push_tasks:
                    if f"dispatcher/{task}" not in contexts:
                        dispatch(key, task, sha, repo)
                        dispatched += 1

    print(f"本轮补发 {dispatched} 个任务")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # noqa: BLE001
        print(f"::error::{exc}")
        sys.exit(1)
