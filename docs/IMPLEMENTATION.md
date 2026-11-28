# MiOpIIk 实现映射（SPEC → 代码）

> 对照 [SPEC.md](../SPEC.md) 的条款，列出当前实现位置与状态。
> 状态：`[OK]` 已实现并验证 ｜ `[PARTIAL]` 部分实现 ｜ `[TODO]` 未实现（见 SPEC §11 / §13.8 / §13.14）。
> 最近复核：2026-11-28（`node --test` 233 项：232 通过 / 1 跳过 / 0 失败）。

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
| §4.6 上下文布局 / 缓存 | L3 在 prompt context；DSH 负责前缀缓存 | `[PARTIAL]` Mind 侧上下文余量信号未实现 |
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
| §13.2 装配式 L3 | `engine.assembleL3`（text/sections 同源）；`host/prompt.js` `miopiik:l3` 注入 | `[OK]` 同文单测 |
| §13.3 全量流水 | `host/audit.js`（`collectAuditRows` / `auditPage`）+ `host/commands.js` `/miopiik audit` | `[OK]` 单页上限 200，单测覆盖 |
| §13.4 鱼骨 `graph.links` / `turnsTotal` / `turnsTruncated` | `engine` 快照 `graph` 载荷 | `[OK]` |
| §13.5 双协议零依赖 Config | `host/config-defaults.js`（`Config` / `VOLATILE_KEYS` / `readConfig`）+ `client.js` 4 控件 | `[OK]` 热生效单测覆盖 |
| §13.6 章程九条 | `host/prompt.js` `CHARTER`（`miopiik:charter`） | `[OK]` |
| §13.7 插件页单页形态 | `client.js` `plugins.bundle.config`（一句话介绍 + 4 真控件，`configForms.get('miopiik-dsh')`） | `[OK]` |
| §13.8 已知限制 | `suggestedClose` 不落日志；非 Lead 任务板；章程软约束；静默事实；分支递归/上下文余量/回滚/周折叠未落地 | `[PARTIAL]` 见 SPEC §13.8 / §13.14 |
| §13.9 线间往来层 | `graph.links` 三源推导；图例/空态/缩宽 | `[OK]` 单测覆盖 |
| §13.10 Mind 署名 | `collectMindRows`；鱼骨 Mind 细轨、流水 actor 小签、所见 Mind 折叠段 | `[OK]` 单测覆盖 |
| §13.11 对话手笔包装 | 14 个 `ink_*` 工具行 + `miopiik` 命令行席位；折叠态人话、展开态结构化正文 | `[OK]` 单测覆盖 |
| §13.12 工具行配色与可见性 | `client.js` tertiary 灰 + 语义图标；鱼骨滚动/行距修复 | `[OK]` 浏览器复核 |
| §13.13 鱼骨聚簇 | `client.js` FishboneView：一行 = 一轮；Mind 细轨 | `[OK]` 单测 + 实测收益 |
| §13.14 规格同步 | `SPEC.md` 本文；原始对话取证 + 现状表 | `[OK]` 文档同步，不改设计意图 |
| §13.15 Ink 定位/上下文（讨论稿） | `docs/INK-ARCHITECTURE.md`；`engine.recordAction` + `kind: 'action'`；`engine.checkIdle`；流水 action 行 + 所见「Ink 动作」段 | `[PARTIAL]` 动作笔记 + 空闲提议 + 动作视角已落；propose/confirm、自执行、自动派发、消息信封未实现 |

## 已知限制（2026-11-28）

1. **分支递归未实现**：`host/branches.js` 只有 `forkedAtTurn`，`forkedFrom` 永远 `'trunk'`；原话 seq 15 要求「分支可以进一步递归」。
2. **M 的上下文长度自觉未实现**：`engine.conversationRhythm()` 只给对话节奏，没有 token / 占用信号；原话 seq 199 #5。
3. **Operator 回滚未实现**：`operator.js` 守夜只投 `[阻塞]` 预览，不撤销动作；原话 seq 199 #4 / SPEC §3.5。
4. **长缺席周折叠未实现**：只有跨天 `detectGap`/`foldDay`；SPEC §5.1 / §8.3。
5. **非 Lead 会话任务板静默跳过**：DSH 共享任务板要 Lead 会籍；普通会话开卡 `return null`，O 只剩子会话 + 流水 job 行。
6. **`suggestedClose` 不落日志**：只改内存 loop，重启回放后提示消失。
7. **M 侧工具面只硬了一半**：子 agent 被 deny 12 个 `ink_*`；M 仍持有 bash 等宿主默认工具。
8. **自然打断仍靠手动 epoch**：`ink_epoch advance` 由 Mind 调，没有自动话题切分。
9. **折叠替换受 DSH compaction 隔离**：排到 `turn/end`；失败时 `contextReplaced:false` 并留 `reason`，不是静默。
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
