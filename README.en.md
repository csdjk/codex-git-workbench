# Git Workbench for Codex

**Inspect Git history, review changes, and perform everyday repository operations inside Codex.**

[![Validate](https://github.com/csdjk/git-workbench-marketplace/actions/workflows/validate.yml/badge.svg)](https://github.com/csdjk/git-workbench-marketplace/actions/workflows/validate.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A5%2022-43853d.svg)](https://nodejs.org/)
[![Git](https://img.shields.io/badge/Git-%E2%89%A5%202.45-f05032.svg)](https://git-scm.com/)

[简体中文](README.md) · English

Git Workbench is a Codex plugin backed by a local MCP server. It brings a commit graph, file diffs, working-tree changes, branches, stashes, and activity statistics into one panel. The current panel interface is in Simplified Chinese.

## Preview

![Git Workbench working-tree view with staged, unstaged, and untracked files](docs/assets/workspace-dark.png)

Captured in a browser using the real MCP server and a disposable demo repository. The desktop host chrome is not included.

<details>
<summary>File diffs and light theme</summary>

![Dark file-diff view](docs/assets/diff-dark.png)

![Light narrow-panel file-diff view](docs/assets/diff-light.png)

</details>

## Install

### Requirements

| Component | Requirement |
| --- | --- |
| Codex | A version with `codex plugin`; displaying the panel requires a desktop host with plugin UI / MCP Apps support |
| Node.js | 22 or later; 24 recommended; `node` must be available to the Codex process |
| Git | 2.45 or later; `git` must be available to the Codex process |
| Repository | A local Git repository; network operations reuse your existing Git authentication |

Check your environment:

```bash
codex plugin --help
node --version
git --version
```

Add the marketplace and install the plugin:

```bash
codex plugin marketplace add csdjk/git-workbench-marketplace --ref main
codex plugin add git-workbench@git-workbench-marketplace
codex plugin list --marketplace git-workbench-marketplace --json
```

Start a new Codex conversation in your Git project. Restart the desktop app if its plugin list has not refreshed, then ask:

> Open Git Workbench for the current project.

The bundled skill also recognizes “打开 Git 工作台”.

**End users do not need to run `npm install` or obtain an additional API key.** Runtime bundles are included. Codex login and remote Git authentication retain their usual requirements.

If `codex` is not on PATH, use the CLI executable provided by your installation or follow the [Codex CLI setup guide](https://developers.openai.com/codex/cli). Make sure the CLI and desktop host use the same `CODEX_HOME`.

### Install from a local checkout

```bash
git clone https://github.com/csdjk/git-workbench-marketplace.git
cd git-workbench-marketplace
codex plugin marketplace add .
codex plugin add git-workbench@git-workbench-marketplace
```

Use the repository root containing `.agents/plugins/marketplace.json`. Choose either the GitHub source or the local source; both use the same marketplace name.

## Features

| Panel | Capabilities |
| --- | --- |
| Commits / 提交 | All-branch graph, commit details, per-file diffs, message/author/path/date filters, file history, and blame |
| Working tree / 工作区 | Staged, unstaged, untracked, and conflicted files; staging, unstaging, committing, and discarding changes |
| Branches / 分支 | Local branches, remote references, tags, creation, checkout, deletion, merge, and comparison |
| Stashes / 暂存 | Save changes, inspect contents, apply, pop, and drop |
| Statistics / 统计 | Contributors and commit activity over the last 90 days |

Fetch, pull, and push are also available. The “暂存” tab means Git **stash**; staging files in the working-tree view means adding them to the Git index.

### Typical workflow

1. After Codex edits your project, open Git Workbench.
2. Review the working-tree diffs.
3. Stage the files you intend to include.
4. Enter a commit message and confirm.
5. Check the branch and remote before confirming a push.

Panel writes require interaction and confirmation. Destructive operations additionally ask for confirmation text. Existing Git hooks still run. Cancellation and timeouts do not roll back changes already made; refresh and inspect the repository.

## Update and uninstall

Refresh a GitHub-backed marketplace and reinstall:

```bash
codex plugin marketplace upgrade git-workbench-marketplace
codex plugin add git-workbench@git-workbench-marketplace
```

Start a new conversation afterward. Codex runs cached plugin copies, so editing a checkout does not update an already loaded service. Reinstall after editing a local source as well.

Remove the plugin:

```bash
codex plugin remove git-workbench@git-workbench-marketplace
```

Optionally remove the marketplace source:

```bash
codex plugin marketplace remove git-workbench-marketplace
```

These commands manage the plugin; they do not delete your Git projects.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| `plugin` is not a recognized command | Update to a Codex version supporting plugin management; verify with `codex plugin --help` |
| Installed but no panel appears | Use a host supporting MCP Apps UI, confirm the active `CODEX_HOME`, and start a new conversation or restart |
| Node or Git is not found | Verify PATH as seen by the desktop process; restart Codex after installing tools |
| `--no-lazy-fetch` is rejected | Upgrade Git to 2.45 or later |
| Wrong repository or empty project list | Open a conversation in the intended repository; explicitly request the current project |
| Authentication or push fails | Authenticate to the remote with your regular terminal or SSH setup first; terminal credential prompts are disabled in the plugin |
| The HTML file shows an error | The UI requires its MCP Apps host bridge; `ui/index.html` is not a standalone web app |

For the Microsoft Store desktop installation on Windows, PowerShell can locate the bundled CLI:

```powershell
$codexExe = Join-Path (Get-AppxPackage -Name OpenAI.Codex).InstallLocation 'app\resources\codex.exe'
& $codexExe plugin --help
```

Use `& $codexExe` in place of `codex` in the install commands. If the package is not found, use your actual installation directory or a standalone CLI.

Untracked-file previews are limited to 256 KB. History is paginated, and commands have time and output limits. Read operations disable lazy fetching, so partial clones with missing objects may need an explicit fetch in a terminal. The panel reports conflicts; resolve complex conflicts in an editor or terminal and refresh.

## Local execution and data

The plugin starts a local Node.js MCP server over stdio. It reads the selected repository and, when available, Codex's saved local project list. Git operations use the installed Git executable, configuration, hooks, and credential helpers. Fetch, pull, and push contact the configured Git remotes.

There is no project-operated account service or analytics endpoint. Your host application's data handling still applies. See [SECURITY.md](SECURITY.md).

## Development

```bash
npm ci
npm run build
npm run check
npm test
```

| Path | Role |
| --- | --- |
| `.agents/plugins/marketplace.json` | Marketplace catalog |
| `plugins/git-workbench/.codex-plugin/plugin.json` | Plugin manifest |
| `plugins/git-workbench/.mcp.json` | Local MCP launch configuration |
| `plugins/git-workbench/git.mjs` | Git operations and validation |
| `plugins/git-workbench/panel/service.mjs` | MCP server source |
| `plugins/git-workbench/panel/widget.mjs` | MCP Apps host bridge source |
| `plugins/git-workbench/ui/` | HTML, CSS, and JavaScript panel |
| `plugins/git-workbench/skills/` | Skill entry point |
| `scripts/`, `tests/` | Build checks and disposable-repository tests |

The checked-in `panel/server.cjs` and `panel/widget.js` bundles let end users install without an npm setup step. Edit their source files and rebuild. CI covers Windows/Linux with Node.js 22/24.

## Project information

- [Issues and feature requests](https://github.com/csdjk/git-workbench-marketplace/issues/new/choose)
- [Contributing](CONTRIBUTING.md)
- [Changelog](CHANGELOG.md)
- [Third-party notices](THIRD_PARTY_NOTICES.md)

Packaging follows the [OpenAI plugin documentation](https://developers.openai.com/plugins/build/plugins); local MCP configuration is documented in the [desktop plugin guide](https://developers.openai.com/plugins/deploy/desktop-only). This is an independent community project distributed through a GitHub-backed marketplace. It is not a claim of listing in the official plugin directory.

## License

[MIT](LICENSE). Bundled third-party components retain their respective licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
