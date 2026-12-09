# Usage guide

[Back to README](../README.en.md) · [简体中文](usage.md)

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

There is no project-operated account service or analytics endpoint. Your host application's data handling still applies. See [SECURITY.md](../SECURITY.md).

## More previews

Captured with the real MCP server and a demo repository in a browser.

![Dark file diff](assets/diff-dark.png)

![Light narrow-panel file diff](assets/diff-light.png)
