# Git Workbench for Codex

**在 Codex 内查看 Git 历史、审阅改动，并完成常用仓库操作。**

[![Validate](https://github.com/csdjk/git-workbench-marketplace/actions/workflows/validate.yml/badge.svg)](https://github.com/csdjk/git-workbench-marketplace/actions/workflows/validate.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A5%2022-43853d.svg)](https://nodejs.org/)
[![Git](https://img.shields.io/badge/Git-%E2%89%A5%202.45-f05032.svg)](https://git-scm.com/)

简体中文 · [English](README.en.md)

Git 工作台是一个通过本地 MCP 服务运行的 Codex 插件。它把提交图、逐文件差异、工作区、分支、Stash 和提交统计放进同一个面板，适合在 AI 修改代码后核对变更，也适合日常提交与分支管理。

## 界面预览

![Git 工作台：工作区与已暂存、未暂存、未跟踪文件](docs/assets/workspace-dark.png)

以上为真实 MCP 服务与临时演示 Git 仓库的浏览器预览；未包含桌面宿主外框。

<details>
<summary>查看文件差异与浅色主题</summary>

![深色文件差异](docs/assets/diff-dark.png)

![浅色窄面板文件差异](docs/assets/diff-light.png)

</details>

## 快速安装

### 环境要求

| 项目 | 要求 |
| --- | --- |
| Codex | 支持 `codex plugin` 命令；图形面板需要支持插件 UI / MCP Apps 的桌面宿主 |
| Node.js | 22 或以上，推荐 24；Codex 进程需要能从 PATH 找到 `node` |
| Git | 2.45 或以上；Codex 进程需要能从 PATH 找到 `git` |
| Git 仓库 | 本机已有仓库；推送等网络操作沿用已配置的 Git 凭据 |

先在终端检查：

```bash
codex plugin --help
node --version
git --version
```

然后添加来源并安装：

```bash
codex plugin marketplace add csdjk/git-workbench-marketplace --ref main
codex plugin add git-workbench@git-workbench-marketplace
codex plugin list --marketplace git-workbench-marketplace --json
```

安装后，在 Codex 中开启一个新会话；如果当前窗口没有刷新插件列表，重启桌面应用。在目标 Git 项目中输入：

> 打开 Git 工作台

也可以说“查看当前项目的提交历史”或“打开 Git 工作台看看本地改动”。

**普通用户无需运行 `npm install`，也无需额外申请 API Key。** 仓库已包含运行所需的打包文件。Codex 自身的登录要求与 Git 远程仓库的认证仍按各自配置处理。

如果终端找不到 `codex`，请使用已安装 Codex 中的 CLI 可执行文件，或参照 [Codex CLI 安装文档](https://developers.openai.com/codex/cli)配置命令。桌面客户端与终端若使用不同的 `CODEX_HOME`，请在同一配置目录下安装插件。

### 从本地源码安装

适合已下载 ZIP 或需要本地开发的用户：

```bash
git clone https://github.com/csdjk/git-workbench-marketplace.git
cd git-workbench-marketplace
codex plugin marketplace add .
codex plugin add git-workbench@git-workbench-marketplace
```

来源目录必须是包含 `.agents/plugins/marketplace.json` 的仓库根目录。请在 GitHub 来源与本地来源中选择一种；两者的 marketplace 名称相同。

## 功能

| 视图 | 可以做什么 |
| --- | --- |
| **提交** | 查看全分支提交图、提交详情和逐文件差异；按说明、作者、路径、日期筛选；查看文件历史与 Blame |
| **工作区** | 查看已暂存、未暂存、未跟踪文件及冲突；暂存、取消暂存、提交与丢弃更改 |
| **分支** | 浏览本地分支、远程引用及标签；新建、切换、删除、合并及对比 |
| **暂存（Stash）** | 保存当前更改、查看内容、应用、恢复并移除、删除 Stash |
| **统计** | 查看贡献者及最近 90 天的提交活动 |

面板同时提供 Fetch、Pull、Push 等操作。界面中的“暂存”页签表示 **Stash**；工作区内的“暂存文件”表示加入 Git index，两者不同。

### 一个常见工作流

1. 让 Codex 完成代码修改后，打开 Git 工作台。
2. 切换到“工作区”，检查逐文件差异。
3. 选择需要提交的文件，点击暂存。
4. 填写提交说明，确认提交。
5. 核对目标分支和远程配置后，再确认推送。

所有面板写操作都需要点击并确认。丢弃、重置、删除等操作还会要求输入确认文本。Git 钩子仍会执行；取消或超时不会自动回滚已经发生的更改，请刷新并检查仓库状态。

## 更新与卸载

更新 GitHub 来源：

```bash
codex plugin marketplace upgrade git-workbench-marketplace
codex plugin add git-workbench@git-workbench-marketplace
```

更新后开启新会话。Codex 从缓存副本加载插件；修改源码目录不会自动修改已经加载的服务。本地来源在修改后也需要重新安装。

卸载插件：

```bash
codex plugin remove git-workbench@git-workbench-marketplace
```

不再使用这个来源时，可继续移除 marketplace：

```bash
codex plugin marketplace remove git-workbench-marketplace
```

这些命令管理插件安装，不删除你的 Git 项目。

## 常见问题

### 提示不支持 `plugin` 命令

当前 Codex 版本没有相应命令。更新到支持插件管理的版本，并检查 `codex plugin --help`。不同宿主、版本的插件入口可能不同；纯终端支持插件管理，并不意味着它能显示图形面板。

### Windows 桌面版已安装，但终端找不到 codex

Microsoft Store 版可在 PowerShell 中定位随应用安装的 CLI：

```powershell
$codexExe = Join-Path (Get-AppxPackage -Name OpenAI.Codex).InstallLocation 'app\resources\codex.exe'
& $codexExe plugin --help
```

确认命令可用后，将安装示例开头的 `codex` 替换为 `& $codexExe`。如果查询不到应用，请使用实际安装目录或独立 CLI；不必把其他人的电脑路径复制到配置中。

### 已安装，但没有显示面板

开启新会话，必要时重启桌面应用；确认插件在当前配置目录中已安装，并在支持 MCP Apps UI 的宿主中使用。直接打开 `ui/index.html` 缺少宿主桥接，不能作为独立网页使用。

### 找不到 Node.js、Git，或报 `--no-lazy-fetch` 不支持

检查 `node --version` 与 `git --version`。Git 需要 2.45+。安装或更新程序后，重启 Codex，使其继承新的 PATH。终端里命令可用而 Codex 不可用时，检查两者启动环境是否一致。

### 打开了错误项目，或项目列表为空

在目标 Git 项目中新建会话，并明确说“打开当前项目的 Git 工作台”。工具优先使用对话传入的绝对路径，其次使用宿主工作目录；可选项目列表来自 Codex 已保存的本地项目。非 Git 目录需要先初始化或选择已有仓库。

### 推送失败、凭据弹窗没有出现

插件使用系统 Git 的认证方式，并禁用终端交互式凭据输入。请先在普通终端完成相同远程仓库的登录或 SSH 配置，再重试。不要把令牌写进插件文件或提交到 Issue。

### 大文件、部分克隆或复杂冲突

未跟踪文件预览有 256 KB 上限；历史分页读取；命令有超时和输出限制。只读操作禁用 Git 懒加载抓取，部分克隆缺少对象时可能需要先在终端获取对象。面板会显示冲突，但没有提供完整的冲突编辑器；复杂冲突请在编辑器或终端解决后刷新。

## 本地运行与数据范围

插件通过 stdio 启动本机 Node.js 服务，不需要部署后端。它读取所选 Git 仓库和可用的本地项目列表，通过本机 Git 执行操作。Fetch、Pull、Push 会连接你配置的 Git 远程地址。

项目没有自建账号服务或分析上报接口；Codex 宿主自身的数据处理方式仍然适用。更多信息见 [安全说明](SECURITY.md)。

## 开发

```bash
npm ci
npm run build
npm run check
npm test
```

源码与构建文件的职责：

| 路径 | 用途 |
| --- | --- |
| `.agents/plugins/marketplace.json` | 插件市场目录 |
| `plugins/git-workbench/.codex-plugin/plugin.json` | 插件身份、界面信息和组件入口 |
| `plugins/git-workbench/.mcp.json` | 本地 MCP 服务启动配置 |
| `plugins/git-workbench/git.mjs` | Git 查询、写操作和参数校验 |
| `plugins/git-workbench/panel/service.mjs` | MCP 工具和 UI 资源服务源码 |
| `plugins/git-workbench/panel/widget.mjs` | MCP Apps 宿主桥接源码 |
| `plugins/git-workbench/ui/` | 原生 HTML、CSS、JavaScript 面板 |
| `plugins/git-workbench/skills/` | 打开工作台的技能入口 |
| `scripts/`、`tests/` | 构建、检查和临时仓库回归测试 |

`panel/server.cjs` 和 `panel/widget.js` 是已提交的构建产物，请修改相应源码后重新生成。测试使用临时 Git 仓库，CI 覆盖 Windows / Linux 与 Node.js 22 / 24。

## 反馈与贡献

- [提交问题或建议](https://github.com/csdjk/git-workbench-marketplace/issues/new/choose)
- [贡献指南](CONTRIBUTING.md)
- [版本记录](CHANGELOG.md)
- [第三方许可](THIRD_PARTY_NOTICES.md)

安装布局参考 [OpenAI 插件打包文档](https://developers.openai.com/plugins/build/plugins)，本地 MCP 运行方式参考 [桌面插件文档](https://developers.openai.com/plugins/deploy/desktop-only)。这是独立社区项目，通过 GitHub marketplace 分发，不代表已上架官方插件目录。

## 许可证

项目采用 [MIT License](LICENSE)。打包的第三方组件保留其各自许可证，详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
