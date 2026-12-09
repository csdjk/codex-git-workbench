# Git Workbench for Codex

[简体中文](README.md)

Browse Git history, review changes, and manage branches and commits inside Codex.

![Git Workbench](docs/assets/workspace-dark.png)

*Real panel preview with a demo repository; desktop host chrome is not included. Current UI: Simplified Chinese.*

## Features

- Commit history, file diffs, and blame
- Working-tree changes, staging, and commits
- Branches, tags, and stashes
- Fetch, pull, push, and activity statistics

## Install

Requires a **Codex desktop client** with `codex plugin` and plugin panel support, plus **Node.js 22+** and **Git 2.45+** on PATH.

```bash
codex plugin marketplace add csdjk/git-workbench-marketplace --ref main
codex plugin add git-workbench@git-workbench-marketplace
```

No `npm install` required. For setup help, see the [usage guide](docs/usage.en.md).

## Use

Start a new Codex conversation in your Git project and ask:

> Open Git Workbench for the current project.

Restart Codex if the plugin list has not refreshed. Commits, pushes, and other writes require confirmation in the panel.

---

[Update & uninstall](docs/usage.en.md#update-and-uninstall) · [Troubleshooting](docs/usage.en.md#troubleshooting) · [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md)

[MIT License](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
