# Ink 利用率取证：Diya 会话里 Ink 究竟做了什么

> 取证对象：`/home/data/Projects/Mio/Diya` 的 MiOpIIk 会话 `session-60f11c7e-42b0-4683-9e6b-9ac95c1c3b2a`（用户问的那场"现在还在动"的真实项目会话）。
> 口径：只读解析 `.dsh/miopiik/sessions/<sid>/*.jsonl` + 原始会话日志 `~/.dsh/sessions/--home-data-Projects-Mio-Diya--/session-60f11c7e.../session.v4.jsonl.zstd`（2,456 KB / 3,144 事件）+ 插件 0.3.2 源码。**快照 2026-12-14 18:14 CST**，会话仍在写，计数为该时刻值。
> 标注：**[实测]** = 账本/日志/代码可直接指认；**[推断]** = 由代码路径或时序推得。引用：`jobs.jsonl @ 12-13 21:55`、`observations.jsonl seq=35`、`raw tool/call turn 9`、`host/engine.js:2508`。
> 与任务书数字的偏差：任务写的"23 job / compile 62+21 / inbox 27+"是更早的快照；本快照是 **27 job / 71 次对话编译 + 23 次结果编译 / 37 条收件箱**。
> 快照时刻 **2026-12-14 18:13–18:15 CST**（各账本读取时刻略有先后，文件只追加，计数只增不减）。

## 0. 一句话回答

Ink 在本会话是**自动记账器 + 分支卡陈列架**，不是决策者也不是协调者：**27/27 次派发由 Mind 直接发起，Ink 独立派发 0 次**；它写出 152 条事实、167 条开环，但 Mind 的上下文里只引用了其中 **1 条 compile 事实（F-8）和 0 条 compile 开环**（另有 2 个被引用的事实、1 个被引用的开环，是 Mind 自己写的/派发时自动建的）；代价是 **71 + 23 次模型调用（约占会话未缓存输入的 1/4）**。唯一真正被采纳的 Ink 产出是 **3 张分支卡**——27 次派发全部按 Ink 的分支标签挂靠。

## 1. 样本与用量

| 账本 / 日志 | 条数 | 说明 |
|---|---|---|
| observations.jsonl | 576 | 98 user / 69 assistant / 338 tool / 71 turn-end；turn 1-72 |
| loops.jsonl | 12,672（946 KB） | 194 create + 126 suggest-close + **12,352 status** |
| facts.jsonl | 205 | 201 add（ink 152 / operator 46 / user 3）+ 4 invalidate |
| jobs.jsonl | 119 | 27 create + 92 update |
| inbox.jsonl | 50 | 37 deliver + 13 supersede |
| branches.jsonl | 81 | 3 create、19 verdict、2 intent、54 attach-job |
| notes.jsonl | 109 | 71 absorb + 23 operator-result + 14 fallback + 1 no-signal |
| ink-debug.jsonl | 71 | 71 次 conversation-compile，全部 ok |
| ink-context.jsonl | 351 | 344 entry + 7 fold |
| briefings.jsonl | **1** | 唯一一条 auto-materials |

会话自身用量（raw `usage` 事件聚合）[实测]：**未缓存输入 4,387,706 / 输出 632,064 / cacheRead 246,498,304 tokens**，72 回合、98 条用户消息。

### 1.1 版本差异（重要前提）

本会话加载的工具面是**旧构建**：raw 日志 3 次 `request/header`（21:24:32、00:28:59、00:38:00）里 `ink_*` 工具都是 12 个——`ink_branch / ink_brief / ink_commit / ink_dispatch / ink_draft / ink_epoch / ink_facts / ink_fold / ink_inbox / ink_loops / ink_recall / ink_status`，**没有 `ink_jobs`（list/tail/cancel/steer）**；注入的章程是旧版 11 条（`system/message seq=8`，含"开环只由你闭合 / Ink 只在 L3 提示（看似已解）/ 每回合静默提炼"）。当前仓库 0.3.2 已新增 `ink_jobs`、`ink_dispatch` 的 `inbox`/`writeScopes` 参数与新章程（`host/tools.js:61`、`host/prompt.js:22`）。因此：本会话里"Mind 不查/不停/不纠偏 operator"有一部分是**工具缺位**，不能全算 Mind 或 Ink 的账；而 compile 每回合跑、suggest-close 不可见、trial 门锁死这些问题需在新版复测。


## 2. 派发来源：Mind 27 / Ink 0

| 派发路径 | 次数 | 证据 |
|---|---|---|
| Mind 直接 `ink_dispatch` | **27/27** | raw tool/call：27 次 `ink_dispatch`，27 个 tool/result 各带一个 `jobId`，1:1 对应 J-1..J-27 |
| Ink 意图路径（`ink_branch intent` → verdict → `dueTrialIntents` → `operator.start`） | **0** | 2 次 intent、19 次 verdict、0 次试做派发、0 条"试做未启动"动作 |
| Ink 只读核验（inspection） | **0** | branches.jsonl 无 inspection 记录；compile 从未产出 inspection |

Ink 的独立派发通道**被时序锁死** [实测时序 + `host/engine.js:2508-2530` 代码门槛]：

1. 21:51:43 Ink 提交 intent #1（B-2，`agreed=false`）；21:54:37 intent #2（B-2，`agreed=true, approvedSeq=31`）。
2. **21:55:50 Mind 用 `ink_dispatch` 把 J-1 直接派到 B-2**，21:55:52 attach 到分支（`branches.jsonl attach-job`）。
3. 21:58:40 Ink 第一个 `try` verdict 才出现（refs U-35）。`dueTrialIntents()` 要求：`intent.approvedSeq === 最新用户 seq` **且** `verdict.refs` 含该 U **且** **该分支上没有任何 job**。此时 approvedSeq=31≠35，分支已有 J-1 → 双重失效；此后 B-2 上 23 个 job 让该分支的 trial 门永久关闭。
4. 结果：19 个 verdict（14 defer / 5 try）全部只是账本记录；5 个 try 没有一个变成 job。Ink 的"判断"从未到达执行面。

**这不是"没有意图"**：Intent 和 try verdict 都真实存在，是 Mind 的直接派发在 73 秒内抢先占用了同一分支，把 Ink 的门槛条件变成永久 false [推断：门的具体失效原因由代码推得，账本侧只证明 0 派发]。

### 2.1 编译产出 → 落账转化（71 次编译的实际去处）

| 编译产物 | 模型给出 | 实际落账 | 备注 |
|---|---|---|---|
| claims | 203 | facts **152**（75%） | 其余为 suggestion/pending → 转开环、或与既有事实相似度≥0.6 被去重；低置信闸门 0 条 |
| loops（显式） | 150 | 开环 **167**（U 指针，含 claims 转来的） | 与活跃开环相似度≥0.6 的去重；另 27 条开环是每次派发自动建 |
| closedLoops | 152 | suggest-close **126** | 只发给"当前 active"的开环；`suggestedClose` 只在 store 里记，L3 不渲染 |
| workBranch | 未计数（≤71） | 分支 **3**（B-1/B-2/B-3） | 按标签/活跃去重；**是唯一被下游采纳的产物** |
| trial | 19（5 try/14 defer） | 派发 **0** | 见 §2 |
| inspection | 0 | 0 | compile 从未提议只读核验 |
| absorb note | 71 | 71 条（`visibleToUser=false`） | 无读者 |

另：19 个 verdict 产生的契约字段**没有任何下游读者**——Mind 从未读分支（`ink_branch` 仅 2 次写 intent，0 次读），27 次 `ink_dispatch` 的契约 27/27 是 Mind 自己写的（`deliverables/acceptance/acceptanceSample/boundary/budget` 全有，`facts` 0 次）。Ink 的判断即使写对了也没人读。


## 3. 采纳率：谁在用 Ink 的产出

| Ink 产出 | 数量 | 被引用 / 采纳 | 证据 |
|---|---|---|---|
| 分支卡（compile `workBranch` 创建） | 3（B-1/B-2/B-3，全部 `createdBy=ink`） | **27/27 次派发按其标签挂靠**（B-2×23、B-1×1、B-3×3） | `branches.jsonl create`；raw `ink_dispatch` 参数 `branch` 27/27 命中 Ink 标签 |
| 事实卡（compile 结算） | 152 | 推理里出现 3 个 id（F-8/F-13/F-15，共 8 次），**其中只有 F-8 是 compile 产出**；F-13/F-15 `source=user` 是 Mind 自己写的；对用户的最终回复里 0 次 | raw assistant reasoning 抽取；`facts.jsonl` source 字段 |
| 开环（compile 产出） | 167（U 指针） | 推理里 1 个 id（L-28，2 次）——但它是 **J-1 的 pending-dispatch 自动开环**（pointer J-1），不是 compile 产出；**compile 开环被引用 0 次** | `loops.jsonl`；raw reasoning |
| suggest-close 提示 | 126（覆盖 76 条开环） | **L3 里 0 次"看似已解"**；Mind close/drop **0 次** | 126 次注入全文 grep 为 0；loops.jsonl 0 close/drop |
| 收件箱条目 | 37（14 blocking + 23 结果预览） | read/defer/star **0**；`ink_inbox open` **1**（I-8）；推理里提及 27 个 I-id，但 **0 个产生动作** | raw tool/call 统计；`inbox.jsonl` 24 unread / 13 superseded |
| absorb 简报（compile 留痕） | 71 | `visibleToUser=false`，Mind 未读任何一条 | `notes.jsonl` |
| 低置信闸门 | **0 条产出** | 0 消化 | `notes.jsonl` 无 `compile:low-confidence`（闸门只拦"显式 conf=low 且 status=decided"，本会话一次没触发） |
| briefing | 1 | 未进 L3（缺 hard-break 记录，见上一份取证） | `briefings.jsonl` |
| dispatch 可选参数 `facts` / `inbox` / `writeScopes` | `facts` 会话时已存在但 **0/27** 使用；`inbox`、`writeScopes` 是**当时工具面没有的参数**（不可归因 Mind） | 事实卡从未挂进任务契约；写作用域/问题回答式派发在会话中不可用 | raw `ink_dispatch` 参数与 session header schema |

补充：Mind 对 Ink 工具面的全部使用 = 35 次 / 72 回合（0.49 次/回合）：`ink_dispatch` 27、`ink_branch` 2（均 intent）、`ink_facts` add 4、`ink_status` 1、`ink_inbox` open 1；**`ink_loops`（任何 action）、`ink_recall`、`ink_epoch`、`ink_commit`、`ink_draft`、`ink_brief`、`ink_fold`、`ink_facts list/revise/invalidate`、`ink_inbox list/read/defer/star` 全部 0 次**。工具参数里的引用：F- 0 次、L- 0 次、I- 2 次（`ink_inbox open I-8`）、B- 2 次（`ink_branch intent B-2`）——**Ink 的账本条目从未作为参数进入任何工具调用**。同期 Mind 自己跑了 238 次 `bash`、12 次 `job_kill`。

## 4. 可见层：Ink 在 L3 里占多少（实测）

对 raw log 里 126 次 runtime-context 注入逐行分类（125 次含 Ink 段）[实测]：

| 行类型 | 行数 | 来源 |
|---|---|---|
| `[简报]` 收件箱条目（I-xx「…」） | 314 | operator 结果 / 超时通知 |
| `[简报]` Ink 动作（开分支/派发/完成） | 137 | engine.recordAction |
| `[简报]` 预算占位（"…还有 N 条未展开"） | 121 | L3 可见预算被挤满的自述 |
| `[需你决定]` | 82 | 全是超时模板问句（blocking unread） |
| `[参考]`（上下文余量/安静时长） | 131 | 125 条是"上下文接近上限" |
| `[简报]` 分支行 | 19 | 3 条分支的挂载状态 |
| `[历史]` | 1 | 跨天/交接，几乎不存在 |
| **合计** | **805** | 平均 6.4 行 / 459 字 = 运行时上下文字符的 **33.1%** |

关键：**其中属于 Ink 自己判断的行是 0**。compile 产出的 facts/loops 只进 `l3Snapshot().sections`（UI 用），**不进 L3 文本**；`suggestedClose` 在渲染代码里根本没有出现（`看似已解` 只在 `host/store.js:119` 一句注释里），所以 126 次"看似已解"提示对 Mind 完全不可见。这也给上一份取证一个修正：**L3 实际 5–8 行，从未触 12 行上限**；真正卡住可见量的是 220/400 字符预算——"…还有 N 条未展开"出现 **120 次**。

## 5. 成本：71 + 23 次调用换 1 条被引用的原创事实

- **对话编译**（`host/converse.js:285-320`）：system 5,644 字符 + 连续上下文平均 7,804 字符 + 待引用原话平均 6,284 字符（与上下文**重复**）+ 历史/事实/开环/分支约 6k ≈ **22–26k 字符/次**。按中文 1.4–1.8 字符/token ≈ **13–17k tokens/次**，71 次 ≈ **0.95–1.2M 输入 tokens**。
- **结果编译**（`host/compile.js` `compileResult`，每次 job 结果一次，23 次走模型 + 14 次无产出走降级、不调模型）：system 1,689 + 契约 + Operator 报告（真实报告平均 4.2 KB，上限 12k）+ 原话 ≈ 8–10k 字符 ≈ **5–6k tokens/次**，23 次 ≈ **0.12M**。
- **合计 ≈ 1.1–1.35M 输入 tokens / ≈ 50k 输出 tokens**；占会话未缓存输入 4.39M 的 **25–31%**、输出的 ~8%，且全部**无缓存命中**（每轮全新 payload）。[推断：token 由字符数与 1.4–1.8 字符/token 折算；compile 的实际 usage 不落账本，`ink-debug` 只记结果行]
- 单位产出：约 1.1–1.35M 输入 tokens 换来 152 条事实、167 条开环、**1 条被推理引用的 compile 事实**（F-8，且是 low conf）；94 次模型调用产生 **0 次独立派发**。
- **砍掉 compile 会缺什么**：152 条事实（占总事实 76%）、167 条开环（86%）、3 张分支卡（100%，但 Mind 也可用 `ink_branch open` 自建——本会话 0 次）、71 条 absorb、126 次 close 提示（不可见）。保留价值最高的是分支卡；facts/loops 的可测去向≈0；L3 的 805 行里没有一行来自 compile 的判断。

## 6. Ink 的作用分级

| 层级 | 实际发生 | 判定 |
|---|---|---|
| 决策 | 27/27 派发由 Mind；5 个 try verdict 0 生效；2 个 intent 被抢锁 | **空转**（结构被锁死，不是懒） |
| 协调 | 3 张分支卡被 100% 采纳为工作骨架；但 23/27 job 挤在 B-2，会话工具面没有 writeScopes 参数，实际无写范围互斥 | **真价值，但极粗** |
| 包装 | L3 33% 的可见字符由 Ink 段构成，但内容是 operator 结果的再渲染；Ink 判断 0 行 | **低价值**（用户视角只是进度条） |
| 记账 | 201 facts / 194 loops / 109 notes；loops 状态写 12,352 次（96% 是抖动）、占账本 51.6% 体积 | **高体量低采用**（compile 产出引用率 1/152 事实、0/167 开环） |
| 噪声 | 126 条不可见 close 提示；14 条同款超时阻塞问句（13 条被系统自撤）；24 条 unread | **明确的空转** |

**分工对照**（raw tool/call 333 次）[实测]：Mind 用 238 次 `bash` + 28 次 `read_image` + 12 次 `job_kill` + 27 次 `ink_dispatch` 做观测、编排与止血，自己只 `write` 1 次、`edit` 1 次；真正的代码由 27 个 Operator job 的 child session 写；**Ink 不写文件、不开进程、不做判断**，只在账本上记账并生成 L3 行。这就是"派发看起来都是 Mind 的、最浅层在做"的账面依据。

## 7. 反证检查：这是"摸鱼"还是"没得做"？

1. **任务太简单？不成立**：27 个 job、每轮约 3.3 次 bash（238/72）、98 条用户消息、单个 job 契约预算从 35 分钟到 24 小时；compile 自己也提炼出 203 条 claims / 150 条 loops。Ink **有活可干且干了**，问题在产出没有被用上。
2. **工具面限制？一半成立**：本会话的旧构建里 Ink 不是 agent、没有工具，Mind 也没有 `ink_jobs`/steer/cancel（§1.1），"不查在跑任务"有工具缺位因素；剩余部分是结构：Ink 的"独立派发"必须借用 Mind 的 intent + operator 链路，且门由 Mind 的派发状态决定（`dueTrialIntents` 要求分支上无 job）。这不是 Ink 懒，是**架构把 Ink 放在 Mind 派发之后**。
3. **Ink 产出本身没价值？只能证到一部分**：分支卡确实有用（27/27 挂靠）；compile 事实/开环的引用率是 1/152 与 0/167，这是**下限代理**——模型可能隐性使用而不再写 id。**不能证明** 152 条事实对决策毫无影响。
4. **模型质量/生效性问题？未验证**：compile 用 `reasoningEffort: low`、maxTokens 4000、strict JSON；本取证只统计"产出与去向"，没有 ground truth 可评 Ink 判断的对错。

## 8. 三条可执行改法

1. **给 Ink 独立派发通道与配额**：把 `dueTrialIntents()` 的 `!jobs.some(branchId===branch.id)` 改为"该 `verdict` 尚未派发过且分支无 **running** job"；并允许 `try` verdict 直接排期（不必等 Mind 再 `ink_dispatch`），或给 Ink 每 N 回合 1 次试做额度。验收：本类会话里出现 **≥1 个由 Ink 发起、且不被 Mind 重复派发**的 job。
2. **让 Ink 的产出有必达通道**：L3 增加一行"新增事实 N 条 / 疑似已解 L-n 等 M 条（ink_facts list / ink_loops list）"并把 `suggestedClose` 渲染成"（看似已解）"；同时把 compile 从"每回合"改为**事件触发**（用户拍板、job 完成、跨天）。验收：compile 事实/开环被引用率从 1/152、0/167 上移，且单轮 compile 数下降 >50%。
3. **收件箱强制闭环**：T0 只放真正需要人决策的条目（14 条同款超时模板改为状态行，不投 blocking）；未读 N 条时 `ink_dispatch` 前要求先 read/defer 或显式忽略；章程已要求派发前查 `ink_jobs`（0.3.2 新工具），需用一场新会话验证它是否真被用到。验收：T0 中自动问句占比 <20%，24 条 unread 归零。

附（低成本）：`ink_dispatch` 0.3.2 已新增 `writeScopes` 与 `inbox` 参数（本会话旧构建没有）；章程加一句"派发前必须声明写作用域、回答式派发填 inbox"即可根治 J-7/J-8 那类同文件并发，并让"问题→决定→任务"在账本里可连。

## 9. 不能证明什么

- "推理引用 3 个事实 id / 1 个开环 id"只是**下限**（其中只有 F-8 是 compile 产出、L-28 还是派发自动开环）；模型可以受影响而不写 id，本取证不能证明 facts/loops 完全无用。
- compile 与结果编译的真实 token 数**未落账**（`ink-debug` 只记 ok 行），成本为字符估算，误差主要来自 token/字符比与 Operator 报告长度。
- 客户端面板是否展示 briefings/facts/sections 未验证；"L3 是唯一可见通道"仅对模型上下文成立，不代表 UI 不可见。
- Ink 判断的准确率（verdict 该不该 try、close 提示对不对）缺少 ground truth，未评估；本取证只评"产出是否被使用"。
- 27 个 job 的产出里有多少是 Ink 记账/包装后被 Mind 复述给用户的，只按 id 出现统计，未做语义级溯源。
