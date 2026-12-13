# MiOpIIk Agent 实现

[设计规格](../SPEC.md)描述角色与边界。这里给出配置、数据和查找实现时用的入口。

## 配置

在 `cordis.patch.yml` 中用插件 ID `miopiik-dsh` 配置。

```yaml
- id: miopiik-dsh
  config:
    stateRoot: .dsh/miopiik
    conversationCompile: true
    activeLoopCap: 12
    operatorTimeoutMs: 1200000
```

`conversationCompile`、`operatorModel`、`activeLoopCap`、`operatorTimeoutMs` 可在插件页调整。模型字段用 `provider/model`，省略时沿用会话模型。完整默认值以 [host/config-defaults.js](../host/config-defaults.js) 为准。

## 数据与上下文

`<workspace>/.dsh/miopiik/sessions/<sessionId>/` 以 JSONL 记录观测、事实、开环、决定、收件箱、任务、分支、折叠与简报。长详情在 `details/<hash>.txt`，工作区共享事实在 `shared/facts.jsonl`，其中 `shared/` 位于账本根目录。文件名和重放逻辑在 [host/store.js](../host/store.js)。

L3 由历史、需你决定、简报三个区块组成。回合结束后可预装配，下一轮优先使用预装配结果。所见用宿主实际落地的上下文作为依据。若只有 provider 求值，界面会注明来源。宿主清空上下文快照时显示空。

## 代码入口

| 功能 | 入口 |
|---|---|
| 注入章程与上下文、订阅回合、注册 Web 投影 | [index.js](../index.js)、[host/prompt.js](../host/prompt.js) |
| 对话与结果编译、收件箱分级、分支与状态 | [host/converse.js](../host/converse.js)、[host/compile.js](../host/compile.js)、[host/inbox.js](../host/inbox.js)、[host/engine.js](../host/engine.js) |
| 工具权限、六要素契约、派发和看护 | [host/tools.js](../host/tools.js)、[host/contract.js](../host/contract.js)、[host/trials.js](../host/trials.js)、[host/operator.js](../host/operator.js) |
| 流水、所见、鱼骨与后台面板 | [host/audit.js](../host/audit.js)、[client.js](../client.js) |

`ink_ask` 和 `ink_report` 专供 Operator。Mind 使用其余 `ink_*` 工具处理记忆、派发和确认。宿主原生工具仍受 profile 配置管理。

## 本地验证

运行 `npm test` 和 `npm run check`。验证自然对话与后台派发时，使用独立 profile 和工作目录，通过真实分支、作业和回报记录检查前台回复。
