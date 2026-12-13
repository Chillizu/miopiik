# MiOpIIk Agent 发布说明

本仓库发布单包 `miopiik-dsh`（DSH Web 的 host 侧插件，含 Mind / Ink / Operator 三层）。界面渲染由独立的 `miopiik-iui` 包提供；本包不依赖 `miopiik-iui`，也不内置 IUI 渲染器。

## miopiik-dsh 0.2.1 — stable

**状态**：stable（可独立打包与安装）。本版为 DSH 新版兼容更新，功能与界面不变。

- **兼容 DSH 0.3.0-rc.1**：宿主在 0.3.x 调整了子智能体与团队服务面，插件补上能力探测兼容层（`host/compat.js`），同一份产物在 0.2.x / 0.3.x 都能装：
  - 顶层会话判断：0.2.x 用 `agents.roots()`，0.3.x 改用 Session 的 `delegationDepth`（子 agent 仍拿不到 Ink 工具面）；
  - 派发：0.3.x 的 `SubagentRuntime` 没有 `list()` 且 `startActivation` 改为扁平字段，兼容层改用 `getProvider()` 探测并组装两代入参；
  - 子智能体模型白名单：0.3.x 的 `subagentModelSelection` 用 `allowedRoutes()` 取代 `current()`，关闭语义与报错保持一致；
  - 任务板会籍：0.3.x 的 `agentTeams` 用 `isEnabled()` 取代 `tryMembership()`，无会籍时仍静默跳过。
- **客户端无需改动**：Web 客户端半边在 DSH 0.3.0-rc.1 上实测装载（会话视图页签、鱼骨/所见/流水、右栏 Ink 页签、插件页配置都正常，控制台零报错）；0.3.x 的 React、UI primitives 改为插件包提供，本插件的 module 依赖照常解析。
- **验证**：`npm test` 全部通过（306 项，305 通过、1 项既有跳过）；`npm run check`；`npm run build:check`；`npm run icon:check`；另在 DSH 0.3.0-rc.1 的 headless 与 web profile 上实机装载（工具面、章程、账本、视图均正常）。
- **兼容性**：DSH 0.2.2-rc.1（运行验证）与 0.3.0-rc.1（适配基线，实测）；Node >= 23.6（DSH 0.3.x 随宿主要求 Node >= 24.22.3）；仅 DSH Web（web profile）；不依赖 `miopiik-iui`。

## miopiik-dsh 0.2.0

- 鱼骨按对话轮次聚合，呈现 Mind 事件、分支走向和合流。
- 所见展示实际送给 Mind 的 L3 原文，并支持顺着条目查看来源。
- 流水可分页浏览会话账本，三视图标出可追溯的 Mind 操作。
- 对话编译将低置信结论候选转入收件箱待确认，Host 参数可在 DSH 插件页编辑。
- 首次发布到 [npm](https://www.npmjs.com/package/miopiik-dsh/v/0.2.0)，并提供 [GitHub 校验包](https://github.com/Chillizu/miopiik/releases/tag/miopiik-agent-v0.2.0)。

## miopiik-dsh 0.1.2 — stable

**状态**：stable（可独立打包与安装），兼容性不变（DSH 0.2.1-rc.5、Node >= 23.6、仅 DSH Web）。

- **设置页职责调整**：插件页只保留介绍与预览；Host 参数默认值与真实设置移入 DSH「设置 → 内置插件」。
- **文档细化**：中英文 README 与当前文档改为直接陈述，移除防御性话术与装饰性比喻；新增当前架构矢量图 `docs/images/architecture.svg`（明暗自适应）。
- **仓库维护**：发布工具链、CI 与打包检查保持原状；包仍不发布到 npm registry。
- **安装**（安装后需重启对应 profile 的 DSH 进程）：

```
dsh plugin --profile <name> add ./miopiik-dsh-0.1.2.tgz
```

- **验证**：`npm test`（148 项）、`npm run check`、`npm run build:check`、`npm run icon:check`。

## miopiik-dsh 0.1.1 — stable

**状态**：stable（可独立打包与安装）。

- **修复打包配置**：在 `package.json.files` 中补齐 `host/`，解决此前从 tarball 安装时 `import './host/engine.js'` 缺失文件的问题（0.1.1 发布资产为 29 个文件；当前 main 的打包检查为 30 个，新增了中文 README）。
- **补齐包元数据**：完善 `repository`、`homepage`、`bugs`、`keywords`，移除 `private` 标记。
- **补齐仓库文档**：新增 `README.md`、`README.zh-CN.md` 与 `LICENSE`。
- **新增发布与安装工具**：
  - `tools/check-release.mjs`：执行真实 `npm pack`，比对解包清单与运行时 import 图，校验语法、图标规范、包体积与版本策略。
  - `tools/install-plugin.mjs`：支持 `link` 与 `tarball` 两种安装模式，默认 dry-run。
  - `tools/icon-check.mjs`：校验 `icon.svg` 规范（可选与设计原稿逐字节比对）。
- **图标导出**：按 DSH icon 规范通过 `package.json` 的 `./icon` 导出 `icon.svg`。
- **拆分至独立仓库**：原 monorepo 中 `miopiik-dsh/` 的内容上移至仓库根（`package.json` 与 `index.js` 同级），保留连续 git 历史与全部旧 tag；包名、版本号与安装命令不变。迁移说明见 [MIGRATION.md](MIGRATION.md)。

**兼容性**：DSH 0.2.1-rc.5（测试基线）、Node >= 23.6、仅 DSH Web（web profile）；不依赖 `miopiik-iui`，可单独安装。

**安装**（安装后需重启对应 profile 的 DSH 进程）：

```
dsh plugin --profile <name> add ./miopiik-dsh-0.1.1.tgz
```

或使用仓库内的安装脚本：

```
node tools/install-plugin.mjs --profile <name>            # dry-run，打印将执行的命令
node tools/install-plugin.mjs --profile <name> --execute  # 执行安装
```

**验证**：

```
npm test           # 单元、结构与发布回归测试
npm run check      # 发布就绪检查（输出 JSON 报告）
npm run build:check
npm run icon:check
```
