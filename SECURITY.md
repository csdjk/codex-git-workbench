# Security policy

## Supported version

Security fixes are maintained on the latest release and `main`.

## Reporting a vulnerability

Use GitHub's **Security → Report a vulnerability** for this repository:

https://github.com/csdjk/codex-git-workbench/security/advisories/new

Include the affected version, a minimal reproduction in a disposable repository, and the impact. Do not post access tokens, private source code, personal paths, or exploit details in a public issue.

## Local access and Git operations

Git Workbench for Codex runs a local Node.js MCP server over stdio. It invokes the installed Git executable and uses the user's existing Git configuration, hooks, credential helpers, and remotes. Fetch, pull, and push can access the network.

The panel exposes write operations after user interaction and confirmation. Destructive actions can remove local changes or alter history. Cancelling or timing out a Git process is not a rollback; refresh the worktree and inspect its state.

The plugin does not implement a separate account service or analytics endpoint. It reads the selected repository and, when available, Codex's locally saved project list. The host application's own data handling still applies. Only open repositories you trust, including their configured hooks and external programs.

## 中文

请通过上面的 GitHub 私密漏洞报告入口提交安全问题，附版本、最小复现步骤和影响。请勿在公开 Issue 中粘贴密钥或私人仓库内容。

插件通过本机 Git 执行操作，沿用 Git 的身份、凭据助手和钩子。网络操作会连接仓库的远程地址。中止执行不能保证撤销已经发生的更改，需要刷新并检查仓库状态。
