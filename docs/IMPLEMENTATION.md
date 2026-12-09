# MiOpIIk 实现映射（SPEC → 代码）

> 对照 [SPEC.md](../SPEC.md) 的条款，列出当前实现位置与状态。
> 状态：`[OK]` 已实现并验证 ｜ `[PARTIAL]` 部分实现 ｜ `[TODO]` 未实现（见 SPEC §11 / §13.8 / §13.14）。
> 最近复核：2026-11-28（`node --test` 249 项：248 通过 / 1 跳过 / 0 失败）。

| SPEC | 实现位置 | 状态 |
|---|---|---|
| §1.1 用户只与 Mind 说话 | `host/prompt.js` 章程；`host/tools.js` 无向对话写内容的路径 | `[OK]` |
| §1.2 观测/决定不互写 | `host/store.js`（观测、note、jobs、briefings 分文件） | `[OK]` |
| §1.3 双鱼骨 = 同一日志两个分辨率 | 观测日志 + L3；分支 = 鱼骨分支（`branches.js`、`ink_branch`、切片渲染） | `[OK]` 分支/切片/汇回均已实测 |
| §1.4 Ink 不阻塞前台 | `engine.enqueue` 串行化、`operator` 异步回调 | `[OK]` |
| §1.5 主动终点是收件箱 | `engine.deliverNote` → `inbox.jsonl`；`tools.ink_inbox` | `[OK]` |
| §1.6 自答带引用 | `engine.answerOperatorQuestion`：判例 → 事实卡 → 无引用 `hold` 上报；没有自由生成的出口 | `[OK]` 三态实测 |
| §1.7 闸门按 commit | `tools.ink_commit` → `ctx.userQuestions.ask` | `[OK]` |
| §1.8 Mind 窄工具面 | `INK_TOOL_NAMES`；子 agent `tools.restrict({deny})`；M 根会话只 deny `ink_ask`/`ink_report` | `[PARTIAL]` Operator 侧结构强制；M 仍持有宿主默认执行工具（bash 等），只靠章程 + 派发门槛（SPEC §13.14） |
| §1.9 派发门槛 | `host/contract.js` 六要素校验 | `[OK]` |
| §1.10 无人值守不 commit | `ink_commit` 检查本轮真人输入 | `[OK]` |
| §1.11 结构硬、判断软 | 无行为阈值；仅设容量与 schema 约束 | `[OK]` |
| §1.12 无损存储、有损上下文 | JSONL 落盘 + L3 只放摘要 | `[OK]` |
| §2.1 观测日志 | `engine.observe` + `store.observations`（只收 `source.kind=user`） | `[OK]` |
| §2.2 note 字段与 kind | `host/notes.js`；`engine.deliverNote`；`host/details.js` hash 索引 | `[OK]` |
| §2.2 判决缓存 | `notes.findVerdict` | `[PARTIAL]` 无调用方 |
| §2.3 三份记忆 | 叙事=DSH 会话；开环=`loops`；事实=`facts`（Ink 编译/自答、Operator 交回、Mind 修订/失效） | `[OK]` |
| §2.4 判例 | `host/cases.js` + `engine.recordCase/listCases` | `[OK]` 确定性匹配，可引用 |
| §2.5 草稿区 | `engine.addDraft/settleDraft/expireDrafts`；`tools.ink_draft`；功能页「草稿」 | `[OK]` |
| §3.1 编译 | `host/compile.js`（`ctx.llm` 单次调用 + JSON 解析 + 降级） | `[OK]` |
| §3.1 两级翻译 | 第一级在 `compile.js`；第二级由 Mind（章程） | `[OK]` |
| §3.1 对话编译 | `host/converse.js` + `engine.applyConversationCompile`：静默吸收 + `conf:"low"` 收件箱闸门 | `[OK]` 单测覆盖 |
| §3.2 自答/上报 | `engine.answerOperatorQuestion`（判例→事实卡→上报）；`tools.ink_ask` | `[OK]` 三态实测 |
| §3.3 收件箱分层 | `host/inbox.js`（T0–T3、stale、merge、字符预算 220 字） | `[OK]` |
| §3.3 预览 = 状态+连接点+问题 | `compile.js` JSON 契约；`loops.asQuestion` | `[OK]` |
| §3.4 守夜 | `operator.js` 超时与无进展检测 → `[阻塞]` 预览 | `[OK]` |
| §3.5 回滚 > 打补丁 | — | `[TODO]` 未实现；守夜只投 `[阻塞]` 预览（SPEC §13.14） |
| §3.6 任务板归 Ink | `host/taskboard.js`：开卡 / 认领 / 收口；Operator 只执行回报 | `[OK]` 非 Lead 会话静默跳过（见已知限制） |
| §4.1 闸门只要求判断 | `ink_commit` 行/不行 + 自定义文本回传 | `[OK]` |
| §4.1 契约与验收样例 | `contract.js` | `[OK]` |
| §4.1 早期形状检查 | 写入 Operator 提示词 | `[PARTIAL]` 没有 Ink 验粗样的独立通道 |
| §4.1 验产物不验过程 | Ink 只读取 `activation.result.output` | `[OK]` |
| §4.2 纠错 | `engine.utteranceIndex`（U-id）+ `relevantUtterances`（最近 + 词面相关旧话）+ `compile` 的 `contradicts` → 「更正候选」note | `[OK]` 词面匹配，非语义索引 |
| §4.3 开环六型/生命周期/老化/上限 | `host/loops.js` + `engine` | `[OK]` |
| §4.4 派发自检 | `contract.js` + `ink_dispatch` 拒绝 | `[OK]` |
| §4.5 展示 | 无硬阈值；由章程与节奏信号引导 | `[PARTIAL]` 软约束，按设计 |
| §4.6 上下文布局 / 缓存 | L3 在 prompt context；`ink_status.context` + L3 容量提示给字数/条数余量；`assistant/message.usage` 报告时带 input/cache-read 与命中率 | `[PARTIAL]` 未报告 usage 时为 null；不能预估下一轮占用 |
| §5.1 三种折叠 | 话题/收工折叠有提案、验收、`turn/end` 替换；长缺席周折叠未实现 | `[PARTIAL]` 替换受 DSH compaction 隔离 |
| §5.2 收工/硬断 | `detectGap`/`foldDay` 事后折叠 + L3 断点横幅；收工手动触发 | `[PARTIAL]` 自动收工未做 |
| §5.3 交接简报 | `saveBriefing`（单屏上限）/ `appendBriefingUpdate` / L3 隔夜置顶与更新 | `[OK]` |
| §5.4 隔夜三不变式 | 无自动 commit（结构闸）；Ink 不写对话；挂起不猜（章程） | `[PARTIAL]` 第三条仍是软约束 |
| §5.5 开工 | L3：简报 → 开环 → 收件箱 | `[OK]` |
| §5.6 天轴老化 | `loops.ageLoops`（2/7 天） | `[OK]` |
| §5.6 草稿老化 | `engine.expireDrafts`（7 天） | `[OK]` |
| §6 产品面 | `client.js`：MiOpIIk 功能页（鱼骨/清单/流水/所见）+ 右侧栏 Ink 页签；`index.js` projection + `host/commands.js` 干预命令 | `[OK]` 三视图与右栏实测 |
| §9 术语表 | `client.js` 文案 | `[OK]` |
| §10 验收 1–8 | 见 SPEC §11.3 | `[PARTIAL]` 1–4 实测；5 改为静默编译 + 低置信收件箱；8 功能页 + 右栏 |
| §13.1 对话编译与静默吸收 | `host/converse.js` + `engine.applyConversationCompile`（`kind: absorb`、`suggestedClose`、低置信闸门） | `[OK]` 单测覆盖 |
| §13.2 装配式 L3 | `engine.renderL3` / `prepareL3` / `l3Snapshot`：历史 / 需你决定 / Ink 简报；ID 短标签；预算选择；`host/prompt.js` `miopiik:l3` 注入 | `[PARTIAL]` 文本与预装配已落；真 delta / 宿主契约待定 |
| §13.3 全量流水 | `host/audit.js`（`collectAuditRows` / `auditPage`）+ `host/commands.js` `/miopiik audit` | `[OK]` 单页上限 200，单测覆盖 |
| §13.4 鱼骨 `graph.links` / `turnsTotal` / `turnsTruncated` | `engine` 快照 `graph` 载荷 | `[OK]` |
| §13.5 双协议零依赖 Config | `host/config-defaults.js`（`Config` / `VOLATILE_KEYS` / `readConfig`）+ `client.js` 4 控件 | `[OK]` 热生效单测覆盖 |
| §13.6 章程九条 | `host/prompt.js` `CHARTER`（`miopiik:charter`） | `[OK]` |
| §13.7 插件页单页形态 | `client.js` `plugins.bundle.config`（一句话介绍 + 4 真控件，`configForms.get('miopiik-dsh')`） | `[OK]` |
| §13.8 已知限制 | 非 Lead 任务板；章程软约束；静默事实；完整分支递归/真实上下文余量/回滚/周折叠未落地 | `[PARTIAL]` 见 SPEC §13.8 / §13.14 |
| §13.9 线间往来层 | `graph.links` 三源推导；图例/空态/缩宽 | `[OK]` 单测覆盖 |
| §13.10 Mind 署名 | `collectMindRows`；鱼骨 Mind 细轨、流水 actor 小签、所见 Mind 折叠段 | `[OK]` 单测覆盖 |
| §13.11 对话手笔包装 | 14 个 `ink_*` 工具行 + `miopiik` 命令行席位；折叠态人话、展开态结构化正文 | `[OK]` 单测覆盖 |
| §13.12 工具行配色与可见性 | `client.js` tertiary 灰 + 语义图标；鱼骨滚动/行距修复 | `[OK]` 浏览器复核 |
| §13.13 鱼骨聚簇 | `client.js` FishboneView：一行 = 一轮；Mind 细轨 | `[OK]` 单测 + 实测收益 |
| §13.14 规格同步 | `SPEC.md` 本文；原始对话取证 + 现状表 | `[OK]` 文档同步，不改设计意图 |
| §13.15 Ink 定位/上下文（讨论稿） | `docs/INK-ARCHITECTURE.md`；`engine.recordAction` + `kind: 'action'`；`engine.idleSignal`（默认只作 L3 参考；`proactiveIdle:true` 兼容旧提议）；流水 action 行 + 所见「Ink 动作」段 | `[PARTIAL]` 动作笔记 + 空闲信号 + 动作视角已落；propose/confirm、自执行、自动派发、消息信封未实现 |

## L3 三段、预装配与协作边界（2026-11-28）

- **L3 文本**：扁平事件日志，前缀 `[历史]` / `[需你决定]` / `[简报]`；分支更新归简报；事实、开环、运行中、草稿、节奏、负载不再塞进文本，保留在 `sections` / 账本，Mind 按需拉。
- **预算而非固定条数**：`需你决定` 用 `inboxPreviewChars` 预算，`简报` 用 400 字预算；装不下时写「还有 N 条未展开；ink_inbox list / ink_status」，不硬编码 2/3 条。
- **预装配**：`finishTurn` 结束后 `prepareL3()`；下一轮用户消息优先用上一轮完成的版本，允许半轮～一轮延迟。首轮无快照时按当前状态现算（假设）；`l3Version` / 日期变化时重算。
- **对话时机**：Mind 先回答用户眼下的问题。普通结果和低置信待核对项都随简报留待相关话题，确实等用户拍板的事项可以简短确认。压后台的条目仍可从收件箱历史或原分支找回。
- **所见**：优先宿主实际落地的 `user/message`（`source.kind=runtime-context`，`source.sections` 里有 `miopiik:l3`）；没有落地记录时标为 `provider-evaluated`（最近求值，不等于模型已收到）；宿主最新快照没有 L3 区块时标 `host-cleared` 并显示空，不回退旧文字。
- **宿主快照语义**：DSH `joinContextSections` + `RuntimeContextProjection` 比较的是所有动态区块组成的完整快照；整份相同去重，其他 provider 变化时整份重发，未变的 L3 也可能被带上。**这是覆盖式快照，不是 per-provider delta**；真 delta 需要改宿主契约，A/B 未定。不能用空串省掉仍生效的 L3。
- **折叠**：`settleFold` 只记 `approved`；宿主 `dsh-compaction-basic.compactRegion(start,end,agent,signal)` 在 open turn 内自行 summarize，不接收已审 archive，turn/end 调用还可能 no open turn。当前生产 `ink_fold approve` 保留原上下文，返回 `host-no-approved-archive-contract`；提案边界在 propose 时记录（`boundary`），供未来安全契约接入，不把 mock 成功当宿主已同步替换。
- **对话编译忙时**：pending 保留**完整输入**并按原话 ID 合并（不是单 turn 覆盖）；fold 清空 `inkTail` 后仍可编译后到轮；快发场景已测 1→2→3 轮。
- **协作场景**：`test/collab-scenario.test.js` 用真实 `ink_branch` / `ink_dispatch` / `finishTurn` / Operator 回传跑通「聊出灵感 → Mind 意图 → Ink 派发 → 继续聊 → 结果回 Ink → L3 接回」。

## 意图与 Ink 试做（2026-11-28）

- **Mind 交接意图**：讨论里提出的试做和用户指名交给 Ink 的试做走 `ink_branch`，记录目标、依据和 `agreed`。交接后 Mind 继续讨论，具体核查由后台接手。用户直接委托已定型的任务仍可用 `ink_dispatch`。
- **Ink 判定**：`compileConversation` 同一次推理里最多产出一条 `trial`（`defer` / `try`），必须引用用户原话 U-n；`try` 时可补齐六要素契约。`engine.applyTrialVerdict` 把它挂到分支，不发新通知。
- **宿主复核后才派发**：`dueTrialIntents()` 要求 `intent.agreed`、批准 seq 等于最新用户原话、trial 为 `try` 且引用该 U-n、六要素契约有效。宿主复核单独的确认或明确的试做指令，支持在同一条消息里先问再同意。拒绝和撤回优先。`index.js` 在 `turn/end` 后经 `engine.queue` 调 `dispatchDueTrials`，复用现有 `operator.start`。
- **并发安全**：`operator.start` 的 job/loop 编号分配与 addLoop/addJob 用同一 Engine 的短锁串行化，放锁后才启动 Operator，不等整段任务。
- **结果与边界**：结果仍走 Operator → Ink 收件箱 → L3，保留原分支和证据。Mind 组织面向用户的表达，并选择接回时机。模糊、未同意、契约不足或批准失效的意图留在分支里。

## 已知限制（2026-11-28）

1. **分支递归只做一层**：`openBranch` 接 `forkedFrom`，子分支可汇回父分支（`childMerges`）；原话 seq 15 的无限递归仍未做，孙分支显式拒绝。
2. **M 的上下文长度自觉未实现**：`engine.conversationRhythm()` 只给对话节奏，没有 token / 占用信号；原话 seq 199 #5。
3. **Operator 回滚未实现**：`operator.js` 守夜只投 `[阻塞]` 预览，不撤销动作；原话 seq 199 #4 / SPEC §3.5。
4. **长缺席周折叠未实现**：只有跨天 `detectGap`/`foldDay`；SPEC §5.1 / §8.3。
5. **非 Lead 会话任务板静默跳过**：DSH 共享任务板要 Lead 会籍；普通会话开卡 `return null`，O 只剩子会话 + 流水 job 行。
7. **M 侧工具面只硬了一半**：子 agent 被 deny 12 个 `ink_*`；M 仍持有 bash 等宿主默认工具。
8. **自然打断仍靠手动 epoch**：`ink_epoch advance` 由 Mind 调，没有自动话题切分。
9. **折叠替换缺宿主契约**：已审 archive 无法通过 `dsh-compaction-basic.compactRegion` 安全应用（它自行 summarize、需要 open turn）；当前 `approved` 后保留原上下文并留 `host-no-approved-archive-contract`，需宿主提供应用已审档案的契约。
10. **Ink 静默事实的余量**：`conf:"low"` 已进收件箱；mid/high/未标注仍静默进 L3，靠 provenance / revise / invalidate / user 权威兜底。
11. **章程软约束余量**：展示时机、开场只说一件事、不播报进度等仍无技术强制。
12. **跨分支可见性验收未记**：`graph.links` + 客户端连线/图例/空态已落地并有测试；用户验收状态未单独记账。

## 数据文件

```
<workspace>/.dsh/miopiik/
  sessions/<sessionId>/
    observations.jsonl   # 观测：user / assistant / turn-end / fold
    loops.jsonl          # 开环 op：create / touch / status / close / drop
    facts.jsonl          # 事实 op：add / revise / invalidate
    notes.jsonl          # 决定账
    inbox.jsonl          # 投递与状态：deliver / read / star / unstar / defer / supersede
    jobs.jsonl           # 派发：create / update
    drafts.jsonl         # 草稿
    cases.jsonl          # 判例
    branches.jsonl       # 鱼骨分支
    folds.jsonl          # 两阶段折叠记录
    briefings.jsonl      # 交接简报
    details.jsonl        # 详情索引
    ink-context.jsonl    # 中间层连续上下文
    ink-debug.jsonl      # 调试记录
    widgets.jsonl        # 历史展示记录（只读兼容；本包不再写新记录）
    details/<hash>.txt   # 详情正文
  shared/
    facts.jsonl          # 工作区级共享事实
```
