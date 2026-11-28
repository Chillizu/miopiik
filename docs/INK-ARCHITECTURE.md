# Ink 的定位、上下文与行动（2026-11-28 讨论稿）

> 依据：2026-11-28 对话里用户的原话与裁决。未实现的部分明确标注，不写成已完成。
> **非提示约束**：本文是设计记录，不写入 Mind / Ink 的 system prompt；「验证性 / 实际性」这类区分不进入上下文。

## 1. 定位

Ink 不只是调度器，也不只是总结层。它是 Mind 的：

- **书记**：记用户与 Mind 的话、开环、事实、分支、任务。
- **评估者**：Mind 发起派发时，先由 Ink 评估/确认。
- **管理者**：任务板开卡、认领、收口；守夜；老化；折叠。
- **小任务执行者**：探索 + 简单写，自己动手；大任务才派 Operator。
- **监控者**：看 Mind 的 bash 有没有越界或滥用。

用户仍然只跟 Mind 说话；Ink / Operator 不面向用户。

## 2. 派发

| 发起方 | 流程 | 需要谁确认 |
|---|---|---|
| Mind | Mind `propose` → Ink 评估 → Ink `dispatch` | Ink 点头 |
| Ink | Ink 自判 → 直接 `dispatch` | 不需要 Mind |

- **异步**：`propose` 结束本轮；Ink 评估后把 `verdict` 作为消息发回；Mind `confirm` 后才开 Operator。
- **工具形态待定**：一个工具两段（`propose` / `confirm`），还是两个工具。
- Ink 自发派发不打扰 Mind；token 是预期成本。

## 3. 上下文

Ink 的上下文是一条按时间排的流：

```
user → Mind 最终话 → Ink 动作笔记 → 下一轮 user → ...
```

- **head**：折叠后的旧轮次，稳定前缀。
- **tail**：近期流，逐条追加。
- **动作笔记**：Ink 做了什么（派发 / 自执行 / 合并 / 投递 / 监控 / 折叠），带 `refs` 和详情指针。
- **事实卡留在账本**，不占据这条流的主位。
- 「流水」「所见」应从「账本审计 / L3 分节」改为「动作视角」：看到它做了什么，点开能追溯。

## 4. 消息

| 级别 | 投递点 | 例子 |
|---|---|---|
| `interrupt` | step / 工具结束，下一个 step 边界（需 DSH seam） | O 卡死、要用户决定 |
| `normal` | turn 边界 | O 完成、Ink 有问题 |
| `low` | inbox / 回复前翻 | 日常进展 |

信封：`id / from / to / kind / importance / summary / detailRef / refs / deliverAfter / status`。
已读不重投；`defer` 到期再投；`share` 才进对话。

## 5. 空闲自主

- **触发**：用户离开、一段时间没有新消息、或用户说告别。
- **动作**：从活跃开环 / 分支里挑一件；小任务自己执行，大任务派 Operator（草稿态优先）。
- **护栏**：只做可逆 / 草稿；不对外 commit；预算和时间上限；一次一件；用户可取消。
- **结果**：给 Mind 发消息：「我做了 X，结果 Y，要不要看？」
- **状态**：待实现。

## 6. 缓存

- 稳定前缀：head / facts / loops / branches。
- 易变尾部：inbox / rhythm / 本轮消息。
- L3 建议重排：简报 → 事实 → 开环 → 分支/任务 → 收件箱 → 节奏/本轮消息。
- 不把 Operator 全文塞进 L3；用指针。

## 7. 本轮已实现（2026-11-28）

- `ink-context` 新增 `kind: 'action'`。
- `engine.recordAction({ action, target, result, refs })`。
- 派发、完成/失败、折叠替换会写动作笔记。
- 单测覆盖动作笔记的形状与可追溯 `refs`。
- 验证：`node --test` 229 项（228 通过 / 1 跳过 / 0 失败）。

## 8. 仍待实现

- `propose` / `confirm` 与异步 verdict。
- Ink 自执行的小工具面（读 / 探索 / 简单写）。
- 空闲自主派发。
- 消息信封的 `importance` / `deliverAfter` / 已读不重投 / `share`。
- step 边界注入 seam。
- 任务板会籍给 Ink。
- 流水 / 所见改成动作视角。
- L3 缓存重排。
- 体验线 7 条分类。
- `suggestedClose` 落盘 / 周折叠 / 分支递归 / 回滚 / Mind 上下文自觉。
