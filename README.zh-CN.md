# MiOpIIk Agent · DSH 后台任务与对话记忆

<img src="icon.svg" width="96" alt="MiOpIIk Agent 图标">

**Version 0.5.0**（正式版） · 简体中文 · [English](README.md)

MiOpIIk Agent（`miopiik-dsh`）为 DeepSeek Harness（DSH）Web 提供后台任务和对话记忆。你可以继续讨论界面设计，同时让 Operator 在后台核查项目文件。结果会在谈到相关问题时带回同一段对话。

- **Mind** 与用户对话，在相关话题中带回后台结果。
- **Ink** 维护上下文、决定和未结事项，协调后台试做与只读核验。
- **Operator** 按限定范围的契约执行，将结果或问题交回 Ink。

打开会话的 **MiOpIIk** 页面即可查看 Ink 工作台，了解哪些问题正在核查、依据来自哪里、哪些结论仍待确认。想改方向，直接在聊天里说。鱼骨、所见和流水保留在诊断入口。[MiOpIIk IUI](https://github.com/Chillizu/miopiik-iui) 是单独安装的聊天表现层插件。

## 试一次中途改口

> 请让后台只读核对清单.txt 里哪些展品允许公开。我们先想一个四字标题。

> 改一下，这次只考虑电子票根。别改文件。

Ink 可以在讨论期间协调核查。回来问“哪些有原文依据？”即可接着讨论。模型可能漏掉改口或延迟启动核查，重要决定请对照原文和任务回执。

## 安装

需要 Node.js 23.6 或更高版本和 DSH Web。本版在 DSH 0.3.0-rc.2 上实测。

```sh
dsh plugin --profile <profile> add miopiik-dsh@0.5.0
```

也可以从 [GitHub 发布](https://github.com/Chillizu/miopiik/releases/tag/miopiik-agent-v0.5.0)下载 `miopiik-dsh-0.5.0.tgz` 和 `SHA256SUMS.txt`，运行 `sha256sum -c SHA256SUMS.txt`，再把包路径交给 `dsh plugin --profile <profile> add`。通过 DSH Discover 安装时，先启用自定义插件索引，再添加 [MiOpIIk 索引](https://raw.githubusercontent.com/Chillizu/miopiik-iui/main/dsh-index.json)。

安装、升级或运行 `dsh plugin --profile <profile> remove miopiik-dsh` 卸载后，重启目标 DSH 进程。回滚时在同一 profile 安装历史版本。

## 配置

在 **插件 → 已安装 → MiOpIIk** 调整对话编译、Operator 模型、活跃开环上限和 Operator 超时。配置文件与账本说明见[实现文档](docs/IMPLEMENTATION.md#配置)。

工作区账本默认在 `<workspace>/.dsh/miopiik/`，对话明文存储，升级和卸载后仍可读取。经 Agent 闸门对外提交需要用户确认。宿主原生工具仍遵循 profile 的权限配置。详见[兼容性与限制](docs/SUPPORT-MATRIX.md)。

## 开发

运行 `npm test`、`npm run check`、`npm run build:check` 和 `npm run icon:check`。要在隔离 profile 试本地代码，可将 checkout 的绝对路径传给 `dsh plugin --profile <profile> add`。

参阅[设计规格](SPEC.md)、[实现文档](docs/IMPLEMENTATION.md)、[迁移](docs/MIGRATION.md)和[发布说明](docs/RELEASE-NOTES.md)。

[MIT 许可证](LICENSE)
