# Git Workbench for Codex

[English](README.en.md)

在 Codex 里查看 Git 历史、审阅代码改动、管理分支和提交。

![Git 工作台](docs/assets/workspace-dark.png)

*演示仓库的真实面板预览，未包含 Codex 宿主外框。*

## 功能

- 提交历史、文件差异与 Blame
- 工作区改动、暂存与提交
- 分支、标签与 Stash 管理
- 拉取、推送与提交统计

## 安装

需要支持 `codex plugin` 和插件面板的 **Codex 桌面客户端**，以及已加入 PATH 的 **Node.js 22+、Git 2.45+**。

```bash
codex plugin marketplace add csdjk/git-workbench-marketplace --ref main
codex plugin add git-workbench@git-workbench-marketplace
```

无需运行 `npm install`。安装遇到问题可查看[使用说明](docs/usage.md)。

## 使用

在目标 Git 项目中新建 Codex 会话，输入：

> 打开 Git 工作台

如果插件列表未刷新，重启 Codex。提交、推送等操作会在面板中确认后执行。

---

[更新与卸载](docs/usage.md#更新与卸载) · [常见问题](docs/usage.md#常见问题) · [参与贡献](CONTRIBUTING.md) · [版本记录](CHANGELOG.md)

[MIT License](LICENSE) · [第三方许可](THIRD_PARTY_NOTICES.md)
