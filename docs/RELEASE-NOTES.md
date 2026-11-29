# MiOpIIk Agent 发布说明

本仓库发布单包 `miopiik-dsh`（DSH Web 的 host 侧插件，含 Mind / Ink / Operator 三层）。界面渲染由独立的 `miopiik-iui` 包提供；本包不依赖 `miopiik-iui`，也不内置 IUI 渲染器。

## miopiik-dsh 0.3.0

- Mind 可以继续对话，已派发的工作由独立 Operator 子会话执行，结果经 Ink 收件箱带回。
- Ink 可以根据对话原话建立工作分支，并派发限定在一份明确授权材料上的只读核验。
- Ink 区分已定、建议和待定内容，并按分支与账本的引用回查旧原话。
- Operator 的挂起问题可由 Ink 接住。可确认的回答回到原运行任务，宿主送达和任务最终交付分别记录。
- 所见和流水展示 Ink 动作与执行记录，流水的整理摘要改用「要点」和「待跟进」。
- 现场确认了明确派发后前后台并行和隔离目录中的实际交付。仅靠自然提议启动试做仍可能需要明确派发。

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
