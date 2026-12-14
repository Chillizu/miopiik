# MiOpIIk 改善计划（2026-12）

> 依据：第一个真正把 MiOpIIk 当长期后台用的项目会话（Diya，`session-60f11c7e…`，18h08m / 47 回合）的账本取证，加上插件 0.3.2 源码与 DSH 宿主契约核对。
> 证据文件：`docs/analysis/diya-ledger-findings.md`、`docs/analysis/control-surface-feasibility.md`、`docs/analysis/visible-layer-and-charter.md`（均为只读分析，快照时刻 2026-12-14 15:28 CST）。
> 结论先行：**这不是要换架构，而是补一条腿——MiOpIIk 现在只做了「结果回到对话」，没做「在途可观测、可止血、可收敛」。**
>
> **落地状态（2026-12-14）**：P0 已实现在 `0.3.3`——`ink_jobs`（list/tail/cancel）、`status.jobs`、L3 `[作业]` 行、超时软/硬两级、晚到结果收尾、跨天简报修复、章程规则。P1a 已实现在 `0.4.0`——`ink_jobs steer`、`ink_inbox answer`（幂等/重放）、`writeScopes` 派发前冲突拒绝、`ink_dispatch.inbox` 追溯。`0.4.1` 把章程从 2,317 字瘦到 831 字、改成方法论三问并加预算守卫。`0.4.2` 让 `suggestedClose` 进 L3、试做门不再被已完成 job 永久锁死（按批准去重）。`npm test` 349 项 348 通过 1 跳过。剩余 P1b：pause/resume、loops 抖动、事实卡 workspace/validUntil、收件箱读回执、编译按事件触发。

---

## 0. 一页结论

### 0.1 这是不是一个 MiOpIIk 的「可见问题」？

**是，但要把三件事分开，否则会修错地方。**

| 层 | 判断 | 证据 |
|---|---|---|
| 症状在可见层 | **成立**。L3 / `ink_status` / 简报 / 收件箱是 MiOpIIk 唯一的后台可见面，而这场会话里用户四次问「谁在响 / 能不能停」，Mind 三次只能靠日志和猜 | 78 份真实注入的 L3 快照里只有 11 份出现「在跑」，**0 份能说明「能不能停」**（`visible-layer` §2） |
| 根因在控制面 | **成立**。插件持有 `activation` 句柄和完整的 job 账本，却没把它们接成 Mind 的工具面 | `host/operator.js:420` 的 `running` 已存 `activation`；`host/engine.js:956-973` 已有 job 账本；`ink_status` 却没有任何 job 字段（`host/engine.js:2624-2675`） |
| 根因在宿主 | **不成立**。DSH 子智能体已有取消/中断/steer 的公开契约，只是插件没接 | `activation.dispose()`（`dsh-subagent/lib/types/types.d.ts:51`）、`runtime.interrupt()`、`runtime.sendMessage()`（同包 `lib/index.js:1544-1558`）；插件自己已经在只读失败路径用过 `dispose`（`host/operator.js:339`）、在挂起问答里用过 `sendMessage`（`host/engine.js:1617`） |
| 还有第三类问题 | **成立且与宿主无关**。跨天简报是死记录、简报 progress 退化成招呼语、loops 记账 96% 是抖动、129 张事实卡 0 张 workspace | `ledger-miner` §3/§4；`visible-layer` §1 |

一句话：**「后台在跑什么」这件事，用户能从右栏看到一半，Ink 能从账本看到全部，唯独正在跟用户说话的 Mind 既没有工具也拿不到 L3。** 这就是「可见问题」的准确说法——不是看得见的东西写错了，而是**在途的东西根本没进可见层**。

### 0.2 三个数字定调

| 数字 | 含义 |
|---|---|
| **11 / 18** | 18 次派发里 11 次（61%）被判超时；其中 10 次在之后 0.5–24.4 分钟内翻回 `done`（平均 +10.8 分钟），因为超时只改状态、不终止子会话 |
| **10 / 11** | 11 条阻塞问句「要不要换一种做法重试？」里 10 条被晚到结果静默顶掉，用户一次没回答，Mind 一次没读回执 |
| **0 / 78** | 78 份 L3 快照里，能回答「能不能停」的是 0 份 |

### 0.3 目标

让 Mind 在用户问「现在谁在跑 / 能不能停」时，**一次工具调用就能回答**，并在 **5 秒内停住**；让 L3 在事故现场**自动带一行在途作业**，而不是等超时后弹一句自问自答的「要不要重试」。

---

## 1. 取证基础

| 项 | 值 |
|---|---|
| 会话 | Diya `session-60f11c7e…`，12-13 21:20 → 12-14 15:28，18h08m，47 回合，真实活动约 4.4h |
| 账本 | observations 357 / loops 5232 / facts 133 / jobs 81（18 job）/ notes 73 / inbox 37 / branches 59 / **briefings 1** |
| 代码基线 | `miopiik-dsh` 0.3.2，`npm test`：306 项，305 通过、1 跳过（本次只读分析期间实测） |
| 宿主 | 本机实装 DSH 0.2.2-rc.1；0.3.0-rc.1 的扁平 `activationSpec` 未实机验证 |

---

## 2. 问题定型：六类，不是一个

| # | 类别 | 具体表现 | 证据 | 归因 |
|---|---|---|---|---|
| 1 | **在途不可见** | L3 设计上不写运行中（`host/engine.js:2713` 注释写明），job 只从分支行「N 个任务（x 完成 / y 在跑）」间接漏出；`status()` 无 jobs；右栏有 `snapshot.jobs` 但 Mind 拿不到 | 78 份 L3 仅 11 份有「在跑」；15:00:53 用户问「两个东西在说话」时 L3 只有 5 行、无 J-14 | 插件未暴露 |
| 2 | **控制面无出口** | 能派不能停；`ink_dispatch` 返回 jobId 后失联；`job_kill` 只作用于自己的 bash job（Operator 是子智能体 activation，不是 bash job） | 15:04 用户「OJ14 还在不停输出音频」，Mind 只能预言它 15:16 自停（实际 15:22:54）；`docs/operator-control-gap.md` | 插件未暴露（宿主有能力） |
| 3 | **超时语义错配** | 全局墙钟 20 分钟，与契约 budget（35/60/75 分钟）无关；超时≠停止；完成任务耗时中位 24.8 分钟，结构性至少一半误报 | 11 次超时全部卡在 start+20:00±3s；J-14 15:04:57 超时、15:22:54 才结束 | 插件实现 + 契约未参与守夜 |
| 4 | **并发无约束** | 无写范围、无排队、无互斥；20 对 job 生命周期重叠，18 对在同一分支 B-2 | J-7×J-8 同分支并发 18.9 分钟（00:03–00:22），用户在 00:04 问「他俩不会冲突吗」 | 插件未暴露（宿主任务板 write_scopes 只告警） |
| 5 | **可见层表述失真** | 唯一简报 progress =「Ciallo~~ / Ciallo~~ / Ciallo~~」，且因缺 `hard-break` 记录不进 L3；超时问句被自撤后没有痕迹；L3 给「第 20800 天」 | `briefings.jsonl` 唯一记录；`host/engine.js:1806-1817`（取助手首行）、`renderL3` 只在 hard-break 下渲染 auto-materials（`2723-2737`）、`detectGap` 只在插件初始化调用（`index.js:134`） | 可见层实现缺陷 |
| 6 | **记账卫生** | 125 条开环 0 闭合、93.5% 活跃时间顶满 cap 12；loops 每轮 ping-pong 写 224 条 status（96% 账本行、40% 体积）；129 张事实卡 0 张 workspace、52% low conf、0 过期机制；27 条收件箱 0 次已读 | `ledger-miner` §4；`host/loops.js:65-93`（`statusOf` 不认 cap 折叠） | 插件实现 + 章程缺规则 |

---

## 3. 对 `operator-control-gap.md` 的三处校正

这份文档把问题描述得很准，但如果照它直接去「等宿主加接口」会走错方向。三处必须校正：

1. **宿主不是没有能力，是插件没接。** `activation.dispose()`、`interrupt()`、`sendMessage()` 都是本机实装宿主的公开契约；插件在别处已经用过其中两个。所以 P0 的 cancel/list/tail 是**插件工作量（约 160 行）**，不是上游需求。
2. **「超时只能等」这个止血结论要改。** 真正的问题不是没有 kill，而是**超时语义**：20 分钟硬墙钟把「慢」判成「死」，然后投一条阻塞问句；结果 10/11 自己打脸。先修语义（软/硬两级），再谈 kill。
3. **三处时序与账本不符**（不影响结论，但别引用）：所谓「21:5x 文件撞车」实际是 00:03–00:22 的 J-7×J-8；「I-22 问 J-14 要不要重试，我用派 J-17 回答」时序反了（J-17 15:00:53 先派，I-22 15:04:57 才投递）；「mtime 22:03」与该 job 时段矛盾。

保留成立的结论：**没有原子回答接口**（27 条收件箱 0 次 read/defer/star，11 条阻塞问句全靠系统自撤）；**Mind 无法在运行时看到 job**（工具面确实没有）。

---

## 4. 六个改善面

### A. 可观测：把「在途」变成一次工具调用（P0）

**现状**：`status()` 只有计数没有作业（`host/engine.js:2624-2675`）；`ink_status` 直接回 `status()`（`host/tools.js:49-57`）；`backstageSnapshot().jobs` 只经 projection 进浏览器（`host/engine.js:1109,1193`）。

**改法**：

| 项 | 设计 | 落点 |
|---|---|---|
| 共享视图 | 抽 `liveJobs(now)`，status / brief materials / snapshot / L3 全部消费同一份，避免现在三处各自筛 `running` 的漂移 | `host/engine.js` `listJobs()` 旁（`:971`） |
| `ink_jobs` 工具 | 新工具，action `list` / `tail`：list 返回 `id/label/branchId/state/elapsedSec/lastActivitySecondsAgo/lastFile/stopAvailable/lateAfterTimeout`；tail 返回最近 N 行（环形缓冲，默认 40 行） | 新工具 + `INK_TOOL_NAMES`（`host/engine.js:40`，不加会导致 `test/toolsurface.test.js` 失败） |
| `status.jobs` | `{live, running, stalled, timeoutPending, items[]}`，只放活着的作业，items ≤5 条、总字符 ≤600，不含 contract/childId | `host/engine.js:2627` 返回对象内 |
| tail 数据源 | 宿主 `session/event` 是 `(session, event)` 双参，event 粒度到 `tool/call`（name + arguments）与 `tool/result`；插件现在的监听器只写了 `(session)`，把 event 丢掉了（`host/operator.js:146-153`） | 同处扩成环形缓冲；`tool/call` 且 name ∈ write/edit 时解 `arguments.file_path` 记最近文件 |
| L3 `[作业]` 行 | 最多 2 行、每行 ≤90 字、独立预算 180 字（**不占** `L3_BRIEF_CHARS=400`），排在「需你决定」之后、「简报」之前 | `renderL3()`（`host/engine.js:2717-2880`） |
| 缓存键 | `prepareL3()/l3Snapshot()` 的命中条件追加 `jobsBucket`（id+state+elapsed 分钟），否则「已跑 N 分钟」会冻结在回合结束时刻 | `host/engine.js:2883-2909` |

**验收**：造一个 running job，`ink_status().jobs.items[0].elapsedSec` 正确；`l3Text()` 含 `[作业] J-x`；400 字简报预算被吃满时作业行仍在；`advance(6min)` 后 L3 分钟数变化。

### B. 可止血：取消 / 暂停 / 恢复（P0 取消，P1 暂停恢复）

**现状**：超时定时器只 `updateJob({state:'timeout'})` 并投阻塞条目（`host/operator.js:398-417`），从不调 `dispose`；`.then` 把一切非 completed 记成 `failed`（`:445-451`）。

**改法**：

| 动作 | 做法 | 量级 |
|---|---|---|
| cancel | `running.get(jobId).activation.dispose()` + 清两个定时器；`result.stopReason==='aborted'` 且 `cancelRequested` → `state:'canceled'`，跳过 `compileResult`（省一次模型调用），投一条非阻塞「已停住」；任务卡收「已取消」；**开环不自动关**（不替用户做回滚决定） | ~40 行 |
| cancel(graceful) | 宿主无优雅取消原语（上游）；插件可先 `sendMessage`「写完当前文件就停，别开新写入」，等 15s 再 dispose。尽力而为，文档写明不是保证 | ~30 行，P1 |
| pause | `service.interrupt(childId,{kind:'ancestor',agent})` + 记 `pausedAt/remainingMs`。**坑**：interrupt 后若子会话空闲且收件箱空，activation 会自然收口、`result` 立刻 aborted，`paused` 判定必须在 `.then` 里先于终态处理 | ~55 行，P1 |
| resume | `service.sendMessage(agent, childId, [{text:'继续…'}], {signal})`：常驻则起一轮，已收口则冷恢复；重启剩余定时器 | 复用 `host/engine.js:1617` 的调用形状 |
| 超时语义 | 分两级：**软阈值**（契约 budget 或默认 20 分钟）只记「已超预算仍在跑」，非阻塞、不再问「要不要重试」；**硬阈值**（软阈值 ×2 或配置上限）才投阻塞条目并给出 cancel 选项；`timeout` 不再是终态，晚到结果标 `lateAfterTimeout` 并在账本留痕 | ~50 行，P0 |
| 诊断 | 超时/失败路径写 `diagnostic`（现在 18 条全空），事后可审计「为什么超时」 | 顺手 |

**验收**：mock activation 调 cancel 后 5 秒内 `result` 落定、job 状态 `canceled`、任务卡收口、无二次通知；超时场景不再出现「超时未回」却被结果打脸：10 次里有 0 次自动阻塞问句。

### C. 可纠偏：steer 与原子回答（P1）

**现状**：`ink_inbox` 只有 list/open/read/star/unstar/defer（`host/tools.js:182-229`），没有 answer；「要不要重试」只能靠再派一个 job 间接回答。

**改法**：

| 项 | 设计 | 落点 |
|---|---|---|
| steer | `ink_jobs` 加 action `steer`：`service.sendMessage(agent, childId, [{text: message}], …)`，默认 `apply:'next_step'`；`immediate` = 先 sendMessage 再 interrupt（消息进 parked 收件箱，取消收敛后起新轮） | 复用 `host/engine.js:1617` |
| inbox.answer | 枚举加 `answer`：`decision: retry|skip|wait`、`note?`；状态机 `unread/deferred/starred → answered`，幂等（第二次返回 `already:true`）；answered 自动退出待读与 L3 预算；history 区可回查 | `host/tools.js:188`、`host/engine.js:949-952`、`host/store.js:157-172` |
| 追溯 | `ink_dispatch` 加可选 `inbox: 'I-22'` 落到 `job.inboxId`，让「这个 job 是在回答哪条问询」可追溯 | `host/operator.js:252-274` |
| 晚到收尾 | 晚到结果顶掉问询时写 `supersededBy:'late-result'`；已在 L3 或账本留一句「该问句已由 O-J-n 结果回答」 | `host/engine.js:1013-1023` |

**注意**：`store.js` 对未知 `op` 是静默忽略（`:157-172`），漏加 answer 会表现为「调用成功但什么都没发生」——测试必须覆盖。

### D. 防撞：写范围预检（P1）

**现状**：`openCard` 连 `writeScopes` 都没传给任务板（`host/taskboard.js:31-34`）；dispatch 无 scope 概念；宿主任务板的 write_scopes **只告警不拦截**（`dsh-experimental-agent-team/lib/index.js:371-377`）。

**改法**：

1. `ink_dispatch` 加可选 `writeScopes: string[]`，归一化后写进 job；
2. 冲突检查放在 `withStartLock` 内、`addLoop` 之前（`host/operator.js:244-252`）——编号与建账本来就串行，同进程内天然无竞态；
3. 重叠规则照抄宿主：`a===b || a.startsWith(b+'/') || b.startsWith(a+'/')`；对手取 `state.jobs` 里 `running|paused`；
4. **默认拒绝**并返回可读错误（「J-7 正在写 X，先等它或换路径」）；排队 v1 不做；
5. `openCard` 顺手把 writeScopes 传给 `createTask`，让任务板也有宿主原生告警，双保险。

**边界**（必须写进 SUPPORT-MATRIX）：只覆盖同一 profile、同一父会话里的 Operator；跨会话/跨 profile/用户手改同一文件不覆盖。J-7/J-8 撞车的那一半场景正是「同会话」——P1 能挡住一半，剩下要上游。

### E. 可见层真实性：让简报与 L3 说真话（P0 两条，P1 三条）

| # | 改动 | 落点 | 验收 |
|---|---|---|---|
| E1 | 简报 progress 取样：取最后一条助手消息的**首个非招呼段落或首个二级标题**，而不是首行 80 字（现在被全局规则「每次以 Ciallo~~ 开头」压成三句问候） | `host/engine.js:1806-1817` | 跨天素材不再出现连续招呼语 |
| E2 | 跨天断点：`finishTurn` 写 auto-materials 时同时写 `hard-break`；或 `renderL3` 在没有 hard-break 时也渲染当天 auto-materials | `host/engine.js:246-262`、`2723-2737`、`index.js:134` | 进程跨夜常驻后，隔天首轮 L3 出现「上次停在哪天 + 盘外素材」 |
| E3 | 天号改语义日期（「第 20800 天」→「12-13」） | `host/engine.js:2726,2731,2747` | 断点可读 |
| E4 | 超时/晚到收尾痕迹（见 C） | 同 C | L3 不出现同屏「超时未回」+「完成」而无解释 |
| E5 | 章程承诺的「（Ink 提示：看似已解）」真正进 L3 文本（现在只进 sections，76 次提示全部落空） | `host/engine.js:2870`、`host/prompt.js:23` | L3 出现该提示且不刷屏 |
| E6 | 右栏作业区数据面：`snapshot.jobs.items` 扩 `state/elapsedSec`，保留 `jobs.running` 数字字段以兼容 `client.js:1596,1869`；stalled 不再从 UI 消失 | `host/engine.js:1109,1193` | UI 面板字段可渲染 |

### F. 章程与记账卫生（P0 章程，P1 记账）

**章程增补（`host/prompt.js`，风格保持「只写结构约定」）**——按「不说不行＝同意」的既有语义（Diya F-13），以下规则属于**默认推进的一部分，不需要再问用户**：

```text
- 派发前先查重：同一文件或同一子域已有运行中的 job 时，先说明与它的关系（等它、替换它、还是分工），再决定派不派；拿不出 job 证据就当作没查过。
- 派发时声明写范围：契约边界里写清会改哪些文件/目录；两个 job 必须同时动同一批文件时，先指定谁写、谁只读。
- 没有 jobs 证据不要断言「后台没有任务在运行/后台空了/两边不会撞」；L3 没写运行中就先 ink_status / ink_jobs 查，查不到就说看不到，不要用「应该」「大概」补空。
- 长跑、压测、合成、播放类任务默认不出声也不打扰；音频、通知、系统设置这类外部副作用默认关，只有用户明确要求时才开。默认同意只授权方向，不授权撞车、音频口和事实修正权。
- 同时有两个以上 job 在跑时，先列一行分工，再向用户报任何「完成/全过」；报之前先确认没有超时或卡住的 job 被漏掉。
- 取消、暂停、超时之后要收尾：说清它停在哪、已产出的算不算、还会不会晚到；晚到结果按晚到记账，不改写已经说出口的话。
- 收件箱里「要不要重试/换做法」这类问询，先回答再动手：用 ink_inbox answer 记下决定，再派新 job；不要用「多派一个 job」代替回答。
- 跨天恢复先补一份交接简报（断在哪儿、还在跑什么、下一步），自动素材不能替代；前一天没有收工就明说断了。
- 开环只留真正未结的；同一件事已有一张卡就改它，不要叠新卡；开环不是工作日志。
- [作业] 行是索引不是播报稿：用户没问、话题没接上就不提；报进度只回答被问的那一件，不念 job 号、分钟数和文件清单。
```

成本：CHARTER 现约 1646 字，以上 +约 700 字（+42% 静态 prompt）。若在意，可把前两条并成「派发前查重并声明写范围」，省约 60 字。

**记账卫生**：

| 项 | 问题 | 改法 |
|---|---|---|
| loops 抖动 | `finishTurn` 先 `ageLoops`（按最后触碰重算，不认 cap 折叠）把 113 条休眠全部复活，再 `overflowToDormant` 折回；单轮 224 条 status，占账本 40% | `statusOf()` 对 `dormantByCap:true` 不自动复活（只有 touch/新证据才复活）；状态未变不落盘。目标：单轮 status 写入 ≤ 新开环数 |
| 开环清理 | 125 条 0 闭合、93.5% 时间顶满 12 | 章程给清账时机；被「看似已解」连续 2 轮仍活跃的必须 close/drop；L3 直显提示 |
| 事实卡 | 129 张、0 workspace、52% low conf、0 过期 | 章程给 workspace 判据（用户亲自校准的规范/硬件边界/长期偏好 → workspace，如 Diya F-13/F-15/F-17）；low-conf 给默认 `validUntil`，过期自动 stale |
| 收件箱 | 27 条 0 次 read/defer | 章程补「看完即 read，读不完 defer」；answer 落地后阻塞问句自然减少 |
| 分支记账 | 18 job → 36 条 attach-job（`addJob` 与 operator 各 attach 一次） | `attachJobToBranch` 幂等去重 |
| 观测归因 | 199 条 tool 观测里 198 条名字是字面量 `tool`（`host/engine.js:166` 两个候选字段本宿主都没给） | 取样真实 event 确定字段后补 fallback；P2 |
| verdict 契约 | 17 次 verdict 中 3 次退化为空串/「（未授权）暂不适用」，旧批准契约不保留 | P2：契约版本化，退化值不落账 |

---

## 5. 路线图

### P0 — 0.3.3（目标 1–2 天，先止血与看得见）

| # | 项 | 依赖 | 验收 |
|---|---|---|---|
| P0-1 | 超时语义两级（软/硬）+ 晚到结果收尾 + `diagnostic` | 无 | 软阈值只记「仍在跑，已 X 分钟」且不阻塞；「超时未回」被晚到结果打脸的情况 = 0 |
| P0-2 | `ink_jobs` list/tail + `cancel`（dispose） | 宿主 `dispose` 探测 | 用户说「停掉 J-14」→ 5 秒内停住、任务卡收口、无二次通知 |
| P0-3 | `liveJobs()` 共享视图 + `status.jobs` + L3 `[作业]` 行 + `jobsBucket` 缓存键 | P0-2 的字段 | 有 running 时 L3 100% 有作业行；不超 12 行/400 字预算 |
| P0-4 | 章程 10 条（上述草案） | 无 | `test/operator.test.js` 源码守卫断言关键词 |
| P0-5 | 简报 progress 取样 + 跨天 hard-break/素材进 L3 + 语义日期 | 无 | 跨天首轮 L3 有断点与素材；progress 无招呼语 |
| P0-6 | 测试：`status.jobs`、L3 作业行、cancel 终态、timeout 两级、简报取样、章程守卫 | — | `npm test` 全绿（现有 306 项 + 新增） |

### P1 — 0.4.0（P0 落地后一周内）

- `steer`（复用 `sendMessage`）+ `pause/resume`（注意 pause 的活性收口坑）
- `inbox.answer` 原子化 + `ink_dispatch.inbox` 追溯 + 晚到 `supersededBy`
- `writeScopes` 预检拒绝 + 任务板同步；SUPPORT-MATRIX 写明覆盖边界
- loops 抖动修复、事实卡 workspace 判据/validUntil、收件箱读回执、attach-job 去重、L3「看似已解」提示
- 右栏作业区数据面（`snapshot.jobs.items` 扩字段，不动 client 行为）

### P2 — 观察项

- 副作用闸门：`tools.guard` 拦 bash 命令里的 `pw-play|paplay|aplay|pactl|notify-send`，`restrict` 到工具名粒度；**只能挡字符串级**，脚本内/子进程/OS 级/已在跑的 daemon 拦不到——P0 cancel 才是主要止血手段
- 工具名观测补全、verdict 契约版本化、loops status 批量写（`op:'status-batch'`）
- 插件业务指标面板（把本计划 §6 的指标变成可查的账本视图）

### 需上游（不假装能做）

| 项 | 为什么 |
|---|---|
| OS 级副作用闸门（音频/网络/通知真实落地） | 插件拿不到 bwrap/设备层；只能命令级启发式 |
| 跨会话/跨 profile 写锁 | 宿主没有跨会话租约；插件只能覆盖同 Engine |
| 优雅取消原语（写完当前文件再停） | 宿主只有 cancel/dispose；插件只能「先 steer 再等 15s」尽力而为 |
| durable 的作业控制面（跨进程恢复后可继续 cancel/steer） | 当前 activation 句柄在内存，插件重载后丢 |

---

## 6. 度量与回归

**基线（Diya 会话，快照 15:28）→ 目标**：

| 指标 | 基线 | 目标 |
|---|---|---|
| 超时误报率（超时后又完成） | 10/11 = 91%（占全部派发 56%） | ≤10%（软阈值不再阻塞；硬阈值才报） |
| 取消延迟 | 不存在（只能等预算） | 取消调用到 `result` 落定 <5 秒（dispose 是同步触发 abort，时延待实测） |
| L3 在途可见率（有 running 的快照中带作业行） | 11/78 = 14% | 100% |
| L3 里能回答「能不能停」 | 0/78 | 有 running 时必有 `无停止入口` 或 `可取消` |
| 阻塞问句自撤率 | 10/11 | 0（自动模板不再阻塞；答案原子化） |
| 收件箱 read/defer/answer | 0/27 | 有 question 的条目 100% 有终态 |
| 跨天简报覆盖率 | 1 条自动 / 0 条手写，且不进 L3 | 跨天首轮 100% 有断点行 |
| loops 单轮 status 写入 | 峰值 224 / 轮 | ≤ 新开环数 |
| 账本体积里 loops 占比 | 40.3% | <20% |
| 事实卡 workspace 使用 | 0/129 | 用户级规范 100% 进 workspace |

**回归方式**：用现有 `node:test` + Engine fixture（`now:()=>clock`、`advance`）覆写上述断言；账本口径可直接用 `docs/analysis/diya-ledger-findings.md` §8 的重放方法在任意真实账本上跑一遍对比。

**发布前**：`npm test`、`npm run check`、`npm run build:check`、`npm run icon:check`；`docs/RELEASE-NOTES.md`、`docs/SUPPORT-MATRIX.md`、`docs/IMPLEMENTATION.md` 同步（L3「三个区块」要改成四个；新增控制面的宿主能力探测与降级口径；写范围覆盖边界）。

---

## 7. 不做清单（防越界）

| 不做 | 理由 |
|---|---|
| 让 Ink 新增面向用户的发言/通知/弹窗 | 违反「用户只跟 Mind 说话」；L3 永远只进 Mind 上下文 |
| 右栏作业区承担提醒职责（红点/推送/声音） | 绕过章程把 Mind 之外的通道推到用户面前 |
| 插件内做全局静音/系统通知开关 | 不是插件权限面该做的事；Diya 已发生一次 `pactl` 全局静音越界 |
| 没有停止入口却显示「可暂停/已取消」 | 先有 cancel 再显示 `stopAvailable`；否则只写「无停止入口」 |
| L3 塞进度百分比 / ETA / 实时日志尾行 | 没有测量就是编造；会撑爆预算并把 L3 变成播报 |
| 每轮自动 `ink_status` 巡检 | 与「不要每轮例行巡检」冲突；作业行进 L3 正是为了替代巡检 |
| 把完整契约/childId/prompt 放进 status/L3 | token 与泄露风险；只放指针 |
| 超时自动重试 / 自动 cancel | 替用户做决定；取消与重试都必须是一次显式动作 |

---

## 8. 待拍板的四个取舍

1. **超时两级的具体数字**：软阈值 = 契约 budget（缺省 20 分钟），硬阈值 = 软阈值 ×2（默认 40 分钟）还是固定 60 分钟？（建议：×2，可配置）
2. **cancel 默认语义**：P0 直接 `dispose`（立刻停，可能留下半文件），还是先「steer 到文件边界 + 等 15 秒」再 dispose（P1 再做）？（建议：P0 直接 dispose + 事后审计半文件）
3. **写范围冲突**：默认拒绝，还是默认排队？（建议：拒绝；排队需要 settle 后重扫，收益低）
4. **L3 预算**：作业行用独立 180 字预算（会挤掉最多半条简报），还是共享 400 字预算（作业行可能被挤掉）？（建议：独立预算，作业行保命优先）

---

## 9. 证据索引

| 文件 | 内容 |
|---|---|
| `docs/analysis/diya-ledger-findings.md` | 18h 会话账本取证：18 job 生命周期、11 次超时时间表、27 条收件箱、125 条开环、简报死记录、用户事件对齐、归因分类（A1–F3） |
| `docs/analysis/control-surface-feasibility.md` | 宿主契约逐条核对（dispose/interrupt/sendMessage/tail/writeScopes）、插件插入点与行号、工作量与双宿主风险、P0/P1/P2 排序 |
| `docs/analysis/visible-layer-and-charter.md` | L3/status/简报/收件箱 15 项缺口（G1–G15）、最小改动设计、章程 11 条草案、8 个测试点、边界检查 |
| `/home/data/Projects/Mio/Diya/docs/operator-control-gap.md` | 原始需求文档（§3 已校正三处时序） |
| `docs/analysis/plugin-intelligence-impact.md` | 插件对模型行为/开销的量化取证：静态开销约 1.4%（首请求 15.8%）、派发链 2.2× tokens、章程行为重定向；含 A/B 协议 |
| `docs/analysis/ink-utilization.md` | Diya 会话里 Ink 的实际作用：独立派发 0/27、compile 事实引用 1/152、开环 0/167、94 次额外模型调用占未缓存输入 25–31%；分支卡 3 张被 27/27 采纳 |

> 后续验证（未在本次做）：0.3.0-rc.1 实机回归；真实 `session/event` payload 取样确认 `tool/call` 字段与工具名；宿主客户端右栏作业区的渲染验证。
