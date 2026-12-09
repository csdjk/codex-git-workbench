# Contributing / 参与贡献

感谢帮助改进 Git Workbench。欢迎提交可复现的问题、小范围修复和界面改进。

## 开发环境

- Node.js 22 或更高版本（推荐 Node.js 24）。
- Git 2.45 或更高版本。
- 验证完整插件体验时，需要支持插件和 MCP Apps UI 的 Codex 桌面宿主。

```bash
git clone https://github.com/csdjk/git-workbench-marketplace.git
cd git-workbench-marketplace
npm ci
npm run build
npm run check
npm test
```

普通安装用户不需要安装 npm 依赖。源码开发、重建打包文件和运行测试时才使用上述流程。

## 提交变更

1. 从 `main` 建立功能分支，保持每个 PR 的目的明确。
2. 修改可读源码，不直接手改 `panel/server.cjs` 或 `panel/widget.js`。
3. 修复 Git 行为时，在临时仓库中添加能够复现原问题的回归测试。不要用私人或业务仓库做测试。
4. 运行构建、检查和相关测试；提交更新后的打包文件、锁文件及必要的许可声明。
5. 如果安装流程、功能或兼容要求变化，同步更新中英文 README。
6. 在 PR 中说明原问题、改动后的行为和验证结果。

请勿提交令牌、私人绝对路径、用户 Codex 配置、个人仓库内容或生成的测试目录。保留现有确认交互与参数校验，不添加跳过 Git 钩子或静默执行破坏性操作的逻辑。

## 源码结构 / Source layout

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

## 属性测试与性能复现

`npm run validate` 一次运行语法检查、有限模型检查、构建一致性和全部测试。属性测试可单独运行：

```bash
npm run test:properties
npm run check:invariants
npm run bench
```

基准和部分行为等价测试会读取固定基线 `f6cf856`，请使用保留历史的 Git clone。浅克隆可先运行 `git fetch --unshallow`；下载 ZIP 适用于安装插件，不包含这些基线比较需要的提交历史。

性能测试使用一次性生成的仓库，分别报告冷查询、已预读的热查询、Git 进程数、UI DOM 操作和分发字节。不同机器的绝对耗时不能直接比较。具体方法见[性能报告](docs/performance.md)，反例重放、已知缺陷对应关系和证明边界见[不变量说明](docs/invariants.md)。

## 版本与发布

插件清单、`package.json`、MCP 服务和 UI bridge 的版本应一致。发布前更新 `CHANGELOG.md` 并重建产物。构建脚本负责收集实际打包依赖的许可证，请同时提交相应声明文件。

## English

Use Node.js 22+ and Git 2.45+. Run `npm ci`, `npm run build`, `npm run check`, and `npm test`. Edit the readable source files and regenerate the checked-in bundles. Add regression coverage in disposable repositories, keep both READMEs up to date, and describe the problem, behavior change, and validation in your pull request.

Contributions are provided under the repository's [MIT license](LICENSE). Bundled third-party components retain their respective licenses.
