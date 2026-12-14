# MiOpIIk 插件是否让模型「变傻」——量化取证与判定

> 取证口径：只读插件源码 + 只读解析 DSH 会话日志（`~/.dsh/sessions/<ws>/<sid>/session.v4.jsonl.zstd`，`zstd -dc`）+ 只读重放 Diya 账本（`<ws>/.dsh/miopiik/sessions/<sid>/*.jsonl`）。
> 快照时刻：**2026-12-14T17:44 CST**（Diya 会话仍在写，所有计数为该时刻值；文件只追加）。本次不调用模型、不联网、不改代码/配置/账本、不跑 `npm test`。
> 标注：**[实测]** 可直接指认到字段/行；**[推断]** 由代码路径或时序推得，未做对照重放。
> 版本注意：取证期间仓库被并行推进（`72af3ba` 0.3.3 → `574b514` 0.4.0，17:32 提交）。**Diya 会话实际运行的是 0.3.2 章程（1646 字）**，不是当前工作树的 0.4.0 章程（2317 字）。本文两套口径分开标注。

## 0. 一页结论

**判定：现有证据不能证明插件降低了模型的「内在能力」；能证明的是静态开销很小、行为被章程系统性重定向、以及派发链制造了大部分可感知的慢/吵/等。** 用户「变傻」的体感，在数据上更接近「被要求转交 + 等后台 + 汇报口径变长」，而不是推理能力下降 [实测+推断]。

1. **静态开销占比很小**：插件向每次请求贡献的常住文本 = 章程 1646 字（≈830 tokens，系统提示的 13.1%）+ 12 个 ink 工具定义 12,184 字（工具面的 16.1%）+ L3 每轮 449 字（p50）。按 Diya 每条主请求 p50 319,142 tokens 计，插件三项合计约 4.4k tokens ≈ **1.4%**；按会话首条请求 28,589 tokens 计 ≈ **15.8%** [实测字符 + 推断 token]。
2. **L3 不是上下文炸弹**：114 份注入快照，p50 **449** / p90 **520** / max **578** 字，中位 6 行；runtime-context 整份 p50 1,372 字，L3 只占约 1/3；宿主只保留最新快照（`RuntimeContextProjection.retained`），旧快照不累积 [实测 `dsh-agent-loop` 源码 + 日志 `source.sections[name=miopiik:l3]`]。
3. **工具面没有挤掉原生工具**：Diya 321 次 tool/call 里 ink_* 占 **30 次 = 9.3%**，其中 `ink_dispatch` 23 次（占 ink 调用 76.7%）；bash 231 次（72.0%）、read_image 28 次，原生手脚正常在动 [实测 tool/call]。
4. **真正的成本与体感差在派发链**：root 会话 66 回合里派了 23 个 job，对应 **23 个 Operator 子会话**；子会话合计 2,044 次模型调用、**254.9M tokens，是 root 会话 115.0M 的 2.2 倍**；job 完成耗时 p50 **23.2 分钟**，62%（13/21 已结算）超过 20 分钟墙钟，账本里 13 条 timeout 记录但结算的 21 个最终全 done（晚到覆盖），取证时 2 个仍在跑 [实测 jobs.jsonl + 子会话 usage]。
5. **章程本身已经在被反向修正**：0.3.2 章程（Diya 跑的）缺「旋钮自己改/派发前查重/没有 jobs 证据不要断言后台没任务」这 5 条；0.3.3 恰好把这些补上（+481 字），0.4.0 再补 steer/writeScopes（+190 字）。也就是说「过度派发」是被承认并已止血的行为问题，不是能力问题 [实测 git diff]。

**不能证明什么**（本报告最硬的部分）：
- 不能做能力对照：没有同模型、同题、同起点的 +/- 插件配对；控制会话是不同任务、不同 provider/模型、不同 DSH 版本。
- 不能把「问得多/派得多」归因于章程而非任务：Diya 是「设计讨论 + 本地语音硬件」任务，控制会话是写代码。
- 不能测「内在能力」：日志里没有任何可评分的任务正确率；只能测行为与开销。
- 不能排除 provider 侧波动：Diya 有 8 次 TRANSPORT/TIMEOUT 重试（`assistant/attempt` finish=error），与插件无关但与「感觉卡」相关 [实测，无法归因]。
- token 数一律是**估算**：没有 DeepSeek tokenizer 可用，按同一首条请求反解出的比例换算（见 §5），误差量级 ±10%。

## 1. 量化表

### 1.1 静态注入（写死在 system prompt / tools 里的部分）

| 项 | 实测值 | 证据 |
|---|---|---|
| 章程 `CHARTER`（0.4.0 工作树） | **2,317 字** / 18 行 / 1,444 CJK ≈ **1,170 tokens** | `host/prompt.js:18-35` |
| 章程（0.3.3，`72af3ba`） | 2,127 字 / 17 行 | `git show 72af3ba:host/prompt.js` |
| 章程（0.3.2，Diya 实跑，逐字相等已核） | **1,646 字** / 12 行 / 1,019 CJK | 会话 `system/message` seq=8；`git show fd8c50c:host/prompt.js` |
| 章程（0.2.x，SFScript 实跑） | 825 字 / 16 行 | SFScript 会话 system prompt，idx 1972-2797 |
| Diya 系统提示总长 | 12,592 字（其中章程 13.1%） | `system/message` seq=8 |
| 其构成 | base 1,969 + 章程 1,646 + iui 插件块 6,171 + MCP 块 2,804 | 同上，按 idx 切分 |
| 工具数 | 96 个（原生 84 + ink_* 12） | `request/header` seq=14 `data.header.tools` |
| 工具定义总字符 | 75,571 字；其中 ink_* **12,184 字 = 16.1%** | 同上（`JSON.stringify(tool)` 逐条） |
| ink 工具占工具数 | 12/96 = 12.5% | 同上 |
| ink 工具注册全量 | 15 个（含 Operator 侧 `ink_ask`/`ink_report`、0.3.3 新增 `ink_jobs`） | `host/tools.js` 注册 15 次；`host/engine.js:39` |
| 每轮 L3 注入 | p50 **447** / p90 **520** / max 578 / min 139 字（n=109） | runtime-context `miopiik:l3` |
| runtime-context 整份 | p50 1,372 / max 1,504 字（n=110） | 同上 `content[0].text` |
| L3 行数 | p50 6 / p90 7 / max 8 行（上限 12 行、简报预算 400 字） | `host/engine.js:42-43,3004-3050` |
| 编译调用提示词 | `CONVERSATION_SYSTEM` 5,644 字 / `COMPILE_SYSTEM` 1,689 字 | `host/converse.js:22` / `host/compile.js:12` |

### 1.2 Diya root 会话（插件的真实主场）

| 指标 | 值 | 证据 |
|---|---|---|
| 回合 / 步 / 主模型调用 | 66 / 381 / **372**（最后 1 回合未落 `turn/end`，会话仍在跑） | `turn/start`、`step/start`、`assistant/message.usage` |
| tool/call 总数 | 321（ink 30、bash 231、read_image 28） | `tool/call` |
| 上下文 tokens p50 / p90 / max | **319,142 / 467,072 / 523,474** | `assistant/message.usage.totalTokens` |
| 未缓存输入 p50 | 1,034 tokens | `usage.inputTokens` |
| 缓存读 p50 | 317,184 tokens | `usage.cacheReadTokens` |
| 输出 p50 / mean | 554 / 807 tokens | `usage.outputTokens` |
| 全会话累计 | 输入 2.17M + 缓存读 112.52M + 输出 0.30M = **115.0M tokens** | 372 条 usage 求和 |
| 缓存命中率 | **98.11%**（cacheRead/(cacheRead+input)） | 同上 |
| tool 错误 | 1 次（`web_fetch` 404，端点配置问题，非插件） | `tool/result` seq=1586 `isError:true` |
| 上下文截断/压缩事件 | **0** | 无 compaction/truncate 事件类型 |
| 回合终态 | 已结束 65：completed 57 / aborted 8（全部 reason=user） | `turn/end` |
| 模型重试 | 8 次，全为 TRANSPORT/TIMEOUT | `assistant/attempt` finish=error |

### 1.3 对照会话（未装插件，或装了但任务不同）

| 会话 | 插件 | 工具数/定义字符 | 系统提示 | p50 请求 tokens | p50 未缓存输入 | 缓存命中 | 每回合原生调用 |
|---|---|---|---|---|---|---|---|
| **Diya** `session-60f11c7e`（12-13→14） | 0.3.2，12 ink | 96 / 75,571 | 12,592（章程 1,646） | **319,142** | 1,034 | 98.1% | 4.4（66 回合） |
| **Arena42** `session-d850f76d`（10-31，openrouter deepseek-v4.1-flash/high） | 无 | 93 / 70,100 | 8,726（无章程） | 57,627 | 23,101 | 61.2% | 63.0（9 回合，续跑会话） |
| **Y2Kmeter** `session-f0bc8d28`（10-24，deepseek-account deepseek-flash/high） | 无 | 93 / 70,100 | 8,712（无章程） | **381,190** | 284 | 99.5% | 39.8（13 回合） |
| **SFScript** `session-294b7478`（11-18，opencode-go deepseek-v4.1-flash/low） | 0.2.x，12 ink | 96 / 74,142（ink 10,755=14.5%） | 11,884（章程 825） | 293,413 | 1,477 | 95.7% | 13.1（45 回合） |

口径：`p50 请求 tokens` 取 `usage.totalTokens`（已核对 = 未缓存输入 + 缓存读 + 输出，四会话同义）。两条直接读数：①**没装插件的 Y2Kmeter 的请求上下文比装了插件的 Diya 还大 20%**（381k vs 318k），上下文大小由会话内容而非插件决定；②Arena42 走 openrouter 时缓存命中只有 61%（该通道缓存策略不同），所以「省不省」主要取决于 provider 缓存，不取决于插件。**[勿把本表的 tokens 当成本比较：四会话任务不同]**

### 1.4 派发链（插件真正的成本大头）

| 指标 | 值 | 证据 |
|---|---|---|
| root 派发 job | **23**（J-1..J-23；21 done / 2 running） | `jobs.jsonl` 103 行 = create 23 + update 80 |
| Operator 子会话 | **23**（origin=subagent；会话仍在跑，数字仍在增长） | 各 `session.v4.jsonl.zstd` 首行 `origin`/`parentSession` |
| 子会话模型调用 / tokens | 2,044 次 / 输入 3.63M + 缓存 249.7M + 输出 1.66M = **254.9M** | 23 个子会话 usage 求和 |
| 子会话 / root token 比 | **2.22x** | 254.9M / 115.0M（同一快照时刻口径，17:44） |
| job 完成耗时 | p50 **23.2min** / p90 41.3 / max 46.1（n=21） | `jobs.jsonl` create.startedAt→update.endedAt |
| >20min 墙钟占比 | **62%**（13/21 已结算） | 阈值 `operatorTimeoutMs=20min`，`host/config-defaults.js` |
| timeout 记录 | 13 条（J-1,2,5,7,8,9,11,12,14,15,17,18,21） | `jobs.jsonl` 含 `"state":"timeout"` 的记录 |
| 终态 | 21 done / 2 running；已结算的 21 个全 **done**（晚到结果覆盖 timeout） | 同上 |
| 子会话工具面 | 80 个，ink 仅 `ink_ask`/`ink_report`（Mind 的 12 个被 restrict） | `index.js:96-107`；子会话 `request/header` |
| 子会话系统提示 | 10,739 字，含 **同一份 1,646 字 Mind 章程（15.3%）**，但 **0 份 L3**；工具面 23/23 均为 80 个（ink 只剩 `ink_ask`/`ink_report`） | 23/23 子会话逐项核对 |
| 额外编译调用 | 对话编译 **65 次** + 结果编译 ~21 次 ≈ **86 次 = 主调用 372 的 23%** | `ink-debug.jsonl` 65 行 `conversation-compile`；每个结算 job 一次 `compileResult`（`host/compile.js`）|

## 2. 行为机制：章程里哪些句子会系统性改行为（逐句 + 对应表现）

Diya 运行的是 0.3.2 章程。以下行号指**当前 0.4.0 工作树 `host/prompt.js`**，括号内注明该句在 0.3.2 是否存在。

| # | 章程句子（file:line） | 机制 | Diya 里的对应表现 |
|---|---|---|---|
| M1 | 「用户只跟你说话；Ink 与 Operator 不面向用户。你看到的"后台（Ink）"一节是你的索引」`prompt.js:19`（0.3.2 有，措辞同） | 把「后台」常态化成第二工作层，模型倾向把执行外化 | 321 次调用中 23 次直接 `ink_dispatch`；23 个 job 全生命周期由 Mind 驱动 |
| M2 | 「动手只在拍板或纠偏——派发（ink_dispatch）、对外提交（ink_commit）…」`prompt.js:20`（0.3.2 有） | 「动手」被窄定义为 4 个动作，其余时间应等拍板 | 推理文本里 `consent/同意/拍板/点头` 出现 **77 次**；SFScript 只有 8 次（后者 0.2.x 章程无此句）[实测 reasoning] |
| M3 | 「已有任务完成后，新问题只是征询意见或讨论取舍时，先用相关简报回答并提出选项…不要把上一轮的授权续用到新方案」`prompt.js:21`（0.3.2 有） | 每轮授权必须重新获得 → 收敛为「问一句再动」 | turn 6/7/8 推理原文：「per charter I need explicit consent before dispatching… I'll ask once more but briefly」 |
| M4 | 「开环只由你闭合…Ink 只在 L3 提示"看似已解"」`prompt.js:23`（0.3.2 有） | 记账/闭合成为额外职责，但工具面只给列表动作 | Diya 账本快照 17:30：164 条 loop create、9,308 条 status、**0 条 close**（`closedAt` 全为 null，status 只在 dormant/active 之间抖动；17:40 已涨到 172/9,932，只有 create/status/suggest-close 三种 op）[实测 loops.jsonl；与 `diya-ledger-findings.md` 一致] |
| M5 | 「只有简报能帮助回答用户眼下的问题…才把 [简报] 带入对话」`prompt.js:27`（0.3.2 有） | 汇报被规范化成模板，回答变长 | Diya 最终回复 p50 **660 字**，SFScript 865 字；但 Diya 推理里引章程 48 次（SFScript 20 次，且后者文本量 3.1 倍）[实测] |
| M6 | 0.2.x 曾有的两句（SFScript 实跑章程，已被 0.3.2 删除）：「**你的能力就在你的工具面里（ink_*）：…不要靠自己在对话里硬记**」「**动手扫环境之前先查：ink_facts 与 ink_recall 里有的，就不再重复扫描**」 | 这是最直接的「少自己动手」指令：把自验动作外包给账本 | 删除后 Diya 的原生动作密度回升（bash 72.3%、read_image 28 次、write/edit 各 1 次）——0.3.2 起已不做此要求 [实测 SFScript system prompt idx 1972-2797；`git show d02faa1:host/prompt.js`] |
| M7 | 0.3.3 新增：「**改动分级：…旋钮由你自己改…不要为它派 Operator。派发不是默认动作，是重活**」`prompt.js:30` | 直接对冲 M1/M3 的过度派发 | 该句在 Diya 实跑版本中**不存在**——与 Diya 23 次派发、66 回合 23 job 的时间线一致 [实测 git diff 0.3.2→0.3.3] |
| M8 | 0.3.3 新增：「派发前先查重…用 ink_jobs list 拿证据」「没有 jobs 证据不要断言"后台没有任务在运行"」`prompt.js:31,33` | 约束「看不见后台却断言」的失真 | Diya 实跑版本无 `ink_jobs` 工具（header 12 个 ink 工具里没有它），也没有这些句子；账本 13 次 timeout 与「后台在跑什么」在 L3 里几乎不可见 [实测] |

**结论（机制层）**：章程不是让模型「变笨」，而是把「做」的默认动作替换成「确认→派发→等→汇报」。其中 M6 那类明确禁止自验的句子在 0.3.2 已被删除，M7/M8 这类反过度派发的句子反而在 0.3.3 被加上；因此**当前版本的方向与用户体感相反**——章程在 0.3.3/0.4.0 是往「少派、多自己改」收的 [实测+推断]。

## 3. 混杂因素（哪些差异不能归因于插件）

| 混杂 | 事实 | 影响 |
|---|---|---|
| 模型/路由不同 | Diya=opencode-go/deepseek-v4.1-flash/high；Arena42=openrouter/deepseek-v4.1-flash/high（同基座不同通道）；Y2Kmeter=deepseek-account/deepseek-flash；SFScript=opencode-go/low | 控制组无法与 Diya 同口径对比；本报告只用「同会话内部开销占比」下结论，不做跨会话能力比较 |
| 任务难度/类型 | Diya=设计讨论+本地语音硬件+长跑后台；Arena42/Y2Kmeter=纯编码；SFScript=编码 | 「每回合动作数」4.5 vs 13.1 不能读成能力差异 |
| 会话长度 | Diya 66 回合跨 18h、上下文到 523k tokens；控制组 9-45 回合 | 上下文越长，任何静态开销的相对占比越小；Diya 的 1.4% 已是「被稀释后」的值 |
| 额外模型调用 | 对话编译 65 次/66 回合（≈1 次/回合）+ 结果编译 ~21 次；均 `maxTokens:4000`、`reasoningEffort:'low'`、独立 60-90s 超时 | 与主回合**异步**，不阻塞主回合，但同 provider 同模型：请求数 +23%，可能与 8 次 TRANSPORT 重试/限流有关 [推断，未证实] |
| 版本漂移 | 仓库在取证期间 0.3.3→0.4.0；Diya 会话跑 0.3.2，SFScript 跑 0.2.x | 任何「章程导致」的结论必须绑定版本；跨版本比较不可直接复用 |
| 别的插件 | 系统提示里 iui 块 6,171 字（章程的 3.75 倍）、MCP 块 2,804 字；Diya 还开了 Team 工具（63 条 team/task） | 若「装插件后变傻」，iui/Team 的静态占比远大于 MiOpIIk 章程 |

## 4. 三条低风险缓解（带目标值）+ 可执行 A/B 协议（本次不执行）

### 4.1 缓解（按性价比排序）

1. **章程瘦身：2317 → ≤1,200 字（-48%）**
   现行章程把「结构约定」和「行为细则/话术」混在一起。目标：`host/prompt.js` CHARTER ≤1,200 字 / ≤14 行，只保留 M1/M2/M7/M8 四条硬约定 + 提交门；`[简报]` 带入规则、恢复旧话题、当日开场等话术移到按需注入（或 skill）。
   预期：系统提示静态占比 18.4%→9.5%（按 12,592 字系统提示口径），每次首请求省 ≈500 tokens；不影响 L3 与工具面。
   ⚠ 注意 0.3.3 新增的 M7/M8 是止血句，**不要一起删**：先删话术、后删结构。
2. **L3 预算：不加大，改为稳定 1 次/回合**
   现在 L3 本身很小（p50 449 字），问题在重算：114 份快照 / 66 回合 = **1.73 份/回合**，每份重发 1,372 字 runtime-context（尾部未缓存）。目标：把快照 key 收敛为「回合末一次」（`l3Prepared` 已有机制，向量在 `l3Version/day/idleBucket/jobsBucket`，jobsBucket 每 60s 变化会触发重算），目标 ≤1.05 份/回合，省 ≈0.7×1.4k 字 ≈ 250 tokens/回合，并把 L3 硬上限从 `12 行/400 字简报` 收到 `8 行/300 字简报`（现状 p90 520 字已接近）。
3. **工具面与编译开关：ink 定义 12,184 → ≤6,000 字（-51%），对话编译 62 → ≤20 次/会话**
   把 12 个 `ink_*` 合成为 1 个多动作工具（`ink(action, ...)`，按 action 给最小 schema），或把 `ink_epoch/ink_fold/ink_recall/ink_brief/ink_commit` 五个低频工具折叠进 `ink_status` 的子动作；单条 tool 描述压到 ≤80 字。另加配置项 `inkConverseCompile: 'off'|'turn'|'idle'`，默认 `idle`（空闲才编译），把 65 次/会话降到 ≤20 次。
   预期：工具面 ≈-1.7k tokens/请求（工具定义字符 -51%）；额外请求 -17%。

### 4.2 A/B 协议（同模型同题、两 profile、盲评；预计 ~4.5M tokens，本次不执行）

- **两臂**：A = 现 web profile（插件启用）；B = 新建 profile `web-clean`（仅 `disabled: true` 掉 miopiik-dsh，其余插件/设置逐字相同）。同 provider（opencode-go）、同模型 `deepseek-v4.1-flash`、同 `reasoningEffort`、同 AGENTS.md。
- **题目**：12 题 × 2 臂 = 24 个全新会话。6 题编码（含 2 题需要自验：改一个 bug 并跑测试）、3 题调研（只读、不写）、3 题运维（看日志定位原因）。每题固定「首条 prompt + 最多 5 轮追问」脚本，禁止人工插话。
- **顺序**：A/B 交错跑，同题两臂之间隔 ≥10 分钟，降低 provider 时段波动。
- **采集**：每臂记录 ①任务是否完成（二值）②是否需要用户再催才能动（计数）③自验证据条数（跑测试/grep 输出/复算）④墙钟时长 ⑤主调用 tokens + 额外编译 tokens ⑥工具调用分布（原生/ink）。
- **盲评**：把 24 份最终产物去标识（去掉 workspace 路径与会话号），由另一模型按 5 维 rubric 打分（正确性 40 / 自主完成 25 / 自验 15 / 效率 10 / 表达 10），人工抽检 6 份；判据：两臂总分差 <5 分（100 分制，即 0.5/10）= 无效应；≥10 分（1.0/10）才可下「影响能力」结论。
- **成本估算**：24 会话 × 6 请求/会话（含工具回环）× ≈25k 未缓存输入 ≈ **3.6M 输入 tokens** + 0.3M 输出；A 臂另加编译 ~0.5M；合计 **≈4.5M tokens**（按 token 计价即可，不折算货币）。
- **不执行理由**：本任务边界为只读取证、不调用模型；协议留待拍板后由 Operator 执行。

## 5. 复现口径（字段路径 + 脚本片段）

**(a) 会话日志位置**：`~/.dsh/sessions/<workspace 转义>/<sessionId>/session.v4.jsonl.zstd`；Diya root = `--home-data-Projects-Mio-Diya--/session-60f11c7e-42b0-4683-9e6b-9ac95c1c3b2a`。

**(b) 关键字段**：
- 系统提示：`type=system/message` → `data.message.content[].text`（该事件每会话只记一次，含真实注入的章程全文）。
- 工具面：`type=request/header` → `data.header.tools[]`（仅在 initial/resume/change/series 时记录，Diya 只有 3 条）；`data.header.config` = `{provider,model,reasoningEffort}`。
- L3：`type=user/message` 且 `data.source.kind='runtime-context'` → `data.source.sections[]` 中 `name='miopiik:l3'` 的 `text` 长度；整份快照 = `data.content[0].text`。
- usage：`type=assistant/message` → `data.usage{inputTokens,cacheReadTokens,outputTokens,totalTokens}`；`inputTokens` 是**未缓存**输入，`cacheReadTokens` 是缓存读，二者相加才是 prompt 总量。
- 工具：`type=tool/call` → `data.name`；错误看 `tool/result` → `data.message.isError`。
- 回合：`type=turn/end` → `data.reason.kind`（completed/aborted/error）。
- 子会话判定：会话首行 `{"type":"session",...,"origin":"subagent","parentSession":"<rootId>","delegationDepth":1}`。

**(c) 一次性只读脚本（本报告所有数字的来源，Node ≥23，不落盘）**：
```bash
S=~/.dsh/sessions/--home-data-Projects-Mio-Diya--/session-60f11c7e-42b0-4683-9e6b-9ac95c1c3b2a/session.v4.jsonl.zstd
zstd -dc "$S" | node -e '
let b="";process.stdin.on("data",d=>b+=d);process.stdin.on("end",()=>{
const ev=b.split("\n").filter(Boolean).map(l=>{try{return JSON.parse(l)}catch{return null}}).filter(Boolean);
const hdr=ev.find(o=>o.type==="request/header").data.header;
const tools=hdr.tools, ink=tools.filter(t=>t.name.startsWith("ink_"));
const tc=tools.reduce((s,t)=>s+JSON.stringify(t).length,0), ic=ink.reduce((s,t)=>s+JSON.stringify(t).length,0);
const rc=ev.filter(o=>o.type==="user/message"&&o.data?.source?.kind==="runtime-context");
const l3=rc.map(o=>(o.data.source.sections??[]).find(s=>s.name==="miopiik:l3")?.text.length).filter(x=>x!==undefined).sort((a,b)=>a-b);
const us=ev.filter(o=>o.type==="assistant/message"&&o.data.usage).map(o=>o.data.usage);
const q=(a,p)=>a[Math.min(a.length-1,Math.floor(p*(a.length-1)))];
const sum=k=>us.reduce((s,u)=>s+(u[k]||0),0);
console.log({tools:tools.length,toolChars:tc,ink:ink.length,inkChars:ic,inkPct:+(100*ic/tc).toFixed(1)});
console.log({l3n:l3.length,l3p50:q(l3,.5),l3p90:q(l3,.9),l3max:l3[l3.length-1]});
console.log({calls:us.length,cacheHit:+(100*sum("cacheReadTokens")/(sum("cacheReadTokens")+sum("inputTokens"))).toFixed(1),total:sum("totalTokens")});
})'
```

**(d) 账本重放（Diya）**：`/home/data/Projects/Mio/Diya/.dsh/miopiik/sessions/session-60f11c7e-42b0-4683-9e6b-9ac95c1c3b2a/`，job 生命周期 = `jobs.jsonl` 的 `op=create`（`startedAt`）与 `op=update`（`patch.state/endedAt`）；超时记录 = 任一 record 含 `"state":"timeout"`；编译调用 = `ink-debug.jsonl` 的 `kind=conversation-compile`。

**(e) 章程版本对照**：`git show <rev>:host/prompt.js | sed -n '/const CHARTER/,/^`$/p'`，rev 依次 `d02faa1`(825)/`4d1b5be`(906)/`f085f5e`(1646)/`72af3ba`(2127)/`574b514`(2317)。

## 6. 证据索引（最小可复核集）

| 结论 | 路径/seq |
|---|---|
| Diya 章程 1646 字且与 `fd8c50c` 逐字相等 | `session.v4.jsonl.zstd` `system/message` seq=8；`git show fd8c50c:host/prompt.js` |
| 96 工具 / ink 12 个 / 12,184 字 | `request/header` seq=14 |
| L3 p50 449 字、114 份、1.73 份/回合 | `runtime-context` ×115（快照点 17:44） |
| ink 调用 30/321、dispatch 23 | `tool/call` 全量 |
| 8 次 TRANSPORT 重试 / 1 次工具错误 | `assistant/attempt`；`tool/result` seq=1586 |
| 23 job（21 结算）/ 13 timeout / p50 23.2min | 账本 `jobs.jsonl`（103 行） |
| 23 子会话 / 254.9M tokens | 23 个 `<sid>/session.v4.jsonl.zstd` 首行 origin + usage |
| 65 次对话编译 | 账本 `ink-debug.jsonl` |
| 章程新增止血句 | `git diff fd8c50c..72af3ba -- host/prompt.js`（M7/M8） |

**一句话给拍板用**：插件对“能力”的影响无法由现有数据证明；它对“体感”的影响可测——每请求约 1.4% 的静态开销 + 派发链 2.2 倍 token 与 23 分钟的中位等待 + 章程把「动手」改写成「确认后派发」。要判断是否真变傻，只有 §4.2 那个 4.5M tokens 的 A/B 能给答案。
