# 可见层表述失真与章程缺口（miopiik-dsh 0.3.2 只读分析）

> 范围：可见层（L3 / ink_status / ink_brief / 收件箱 / 右栏投影）与 Mind 章程（host/prompt.js）。
> 方法：只读仓库源码 + 重放 Diya 真实会话账本（`.dsh/miopiik/sessions/session-60f11c7e-.../`）。
> 边界：本次未改源码、未改账本、未跑 `npm test`、未联网。所有结论均指到 file:line，账本数字由本次重放实测。
> 注意：Diya 那个会话在本分析期间仍在写账（15:10 → 15:23 之间 facts 125→133 行、loops 4781→5232 行），所以 §2 的绝对值以「重放时刻（约 12-14 15:23）」为准；比例与缺口不受影响，反而被这十分钟的新增印证。

## 0. 结论

1. **运行中作业在 L3 里没有位置，这是设计上写死的**：`host/engine.js:2711-2716` 的注释明确「不写事实、开环、**运行中**、草稿、负载、节奏」，所以 job 只能从动作行（「派发｜O-J-n」「完成｜O-J-n」）和 `describeBranches` 的分支行「N 个任务（x 完成 / y 在跑）」里间接漏出（`host/engine.js:2837-2843`、`host/branches.js:78-88`）。
2. **真实事故里 job 信息不是「少」，而是被 400 字预算挤掉**：15:00:53 用户问「现在有两个东西在说话了」时，L3 只有 5 行（1 参考 + 3 条陈旧收件箱 + 1 未展开），12 行配额还剩 7 行，但 `L3_BRIEF_CHARS=400`（`host/engine.js:43`）已被 3 条预览吃掉，分支行整段被 `pushBrief` 丢弃（`host/engine.js:2807-2815`）。
3. **Mind 唯一的作业查询面不存在**：`status()`（`host/engine.js:2624-2675`）没有 jobs 字段；`ink_status`（`host/tools.js:49-55`）只回 `status()`；`backstageSnapshot().jobs`（`host/engine.js:1109,1193`）只经 projection 进浏览器（`index.js:225-250`），Mind 读不到。所以「查一下后台」在工具面上没有入口。
4. **超时与晚到结果没有收尾口径**：Diya 收件箱里 11 条「O-J-x 超时未回」阻塞问询（重放时仍在增长），0 条被回答；绝大多数已被晚到结果静默 supersede（`host/engine.js:1013-1020`），无一条记下「是超时后被结果取代」。L3 里甚至同屏出现「超时未回」+「完成」（22:21 快照），而 J-14 在 15:04:57 超时、15:22:54 晚到后账本只留下 done。
5. **三处「章程承诺 / 渲染实现」不一致**：`host/prompt.js:23` 承诺 Ink 在 L3 提示「看似已解」，但 L3 文本从不渲染 `suggestedClose`（`host/engine.js:2870` 只进 sections）；跨天只给原始天号「第 20800 天」；自动素材 `foldDayNow` 用「当前」running 列表去写「昨天」的素材（`host/engine.js:1820-1836`）。

## 1. 现状与缺口（逐条 file:line）

| # | 缺口 | 证据位置 | 后果 |
|---|---|---|---|
| G1 | `status()` 无 jobs 字段 | `host/engine.js:2624-2675`（返回对象只有 session/turn/epoch/day/observations/loops/facts/inbox/notes/context） | `ink_status` 查不到任何作业，Mind 只能猜或反推 |
| G2 | L3 文本不写运行中 | `host/engine.js:2713`（注释）、`2717-2847`（渲染） | 运行中/卡住/超时中的 job 不进索引 |
| G3 | job 只经分支行间接出现，且只数 done/running | `host/branches.js:82-87`；`host/engine.js:2840-2843` | `x 完成 / y 在跑` 的 x+y 可以小于任务总数（timeout/stalled/failed 蒸发），Diya B-2 上就有一个超时 job 不在任何计数里；merged/abandoned 分支的 job 永不出现 |
| G4 | 分支行被 400 字预算先挤掉 | `host/engine.js:43,2807-2815,2837-2843` | 14:52-15:16 事故段 L3 无任何 job 行（见 §2） |
| G5 | 无 state/elapsed/lastActivity/stopAvailable | 全仓库无 `job.lastActivityAt`/`lastFile`；`host/operator.js:242-274` 建 job 只写 `state/startedAt/endedAt/stopReason` | 无法回答「跑了多久、最后动静、改哪个文件、能不能停」 |
| G6 | `briefingMaterials().running` 缺 stalled、缺时间与停止状态 | `host/engine.js:1051-1063`（`1053` 只筛 running/timeout） | 卡住的任务在交接素材里直接消失 |
| G7 | `backstageSnapshot().jobs` 只筛 running，且只喂 UI | `host/engine.js:1109,1193`；`index.js:225-250` | 右栏「运行中」计数把 stalled 藏掉；Mind 拿不到同一份数据 |
| G8 | `ink_inbox` 没有 answer 动作 | `host/tools.js:188`（枚举 list/open/read/star/unstar/defer）；`host/engine.js:949-952`；`host/store.js:157-171` | 「要不要重试」只能靠再派一个 job 间接回答（Diya I-22 → J-17） |
| G9 | 超时问询与晚到结果无收尾规则 | `host/operator.js:398-417`（超时投阻塞预览）、`433-505`（晚到结果覆盖 job.state）、`host/engine.js:1013-1020`（同 loop 直接 supersede） | 同一 job 同时存在「超时」和「完成」两条记录，无「谁取代谁」的记账 |
| G10 | 跨天检测只在插件启动时跑一次 | `host/engine.js:1845-1867`（detectGap）；`index.js:134` 仅 init 时调用 | 进程跨午夜不重开 → 不写 hard-break，L3 永远拿不到 `auto-materials` |
| G11 | 跨天自动素材用「现在」的 running 写「昨天」 | `host/engine.js:1820-1836` | Diya 账本 day=20800 的素材里出现次日 11:26 才派的 J-11（`briefings.jsonl` 唯一一条） |
| G12 | L3 缓存键不含时间/作业桶 | `host/engine.js:2883-2890,2895-2909`（只有 version/day/idleBucket） | 一旦加入「已跑 N 分钟」，回合结束后会冻结在旧分钟数 |
| G13 | `…还有 N 行未展开；ink_status` 是死指针 | `host/engine.js:2846,2852` | 指向的 ink_status 没有 jobs 字段 |
| G14 | 章程「看似已解」提示未落地 | `host/prompt.js:23` vs `host/engine.js:2870` | Diya 账本 75 条 `suggest-close`，L3 文本 0 次出现该提示 |
| G15 | L3 给原始天号 | `host/engine.js:2726,2731,2747`（`第 ${day} 天`，day = `Math.floor(ts/86400000)`，`host/loops.js:32-33`） | Mind 读到「第 20800 天」，无法自然地承认断点 |

## 2. Diya 真实会话证据（session-60f11c7e，18 小时跨天）

| 现象 | 实测数字（重放时刻约 12-14 15:23） | 来源 |
|---|---|---|
| 前台对话跨两天 | 12-13 21:24 → 12-14 15:16，45 轮（账本此后仍在增长） | `observations.jsonl` 350+ 行 |
| 作业 | 18 个 job（81 条 records）：J-14 15:04:57 超时、15:22:54 晚到改 done；J-15 15:08:58 超时、15:18:49 晚到改 done；J-17 15:20:53 超时；J-18 仍在跑 | `jobs.jsonl` 重放 |
| 超时问询 | 收件箱 27 条：11 条阻塞「超时未回」（I-1/3/7/10/12/14/17/18/22/23/26）；0 条被 read/answered；已晚到完成的 10 条被结果静默 supersede（I-22 在 15:22:47、I-23 在 15:18:55 才被顶掉），没有一条记录 supersededBy | `inbox.jsonl` 42 行重放（数字仍在增长） |
| 交接简报 | 仅 1 条 briefings，且是 Ink 的 `auto-materials`（day=20800，写于 12-14 11:27，含 11:26 才开始的 J-11）；Mind 手写简报 0 条 | `briefings.jsonl` |
| 事实/开环膨胀 | 重放时刻 facts 133 行 / 129 次 add（4 条失效，125 活跃），10 分钟内 +8 张；开环 125 条（12 活跃 = cap、113 休眠），`loops.jsonl` 5232 行、5031 条 status、76 条 suggest-close | 账本重放（两次采样） |
| L3 里作业可见率 | 到重放时为止 78 份真实注入快照：16 份有「派发｜」动作行、39 份有「完成｜」、23 份有「超时」问询，只有 11 份出现「在跑」（其中 5 份是分支计数行），0 份出现停止入口 | `session.v4.jsonl.zstd` 的 `miopiik:l3` 快照 |

关键现场（全部是 Mind 当时真实看到的 L3 文本）：

- **15:00:53**（用户：「现在有两个东西在说话了，你查查 subagent」；J-14/J-15/J-16 都在跑）：L3 = `[参考] Ink 上下文接近上限…` + I-21/I-20/I-19 三条陈旧预览 + `…还有 14 条未展开`。没有 J-14。
- **15:02:52**（用户：「你给我静音了是啥意思啊（（」）：此前 Mind 用 `pactl set-sink-mute @DEFAULT_SINK@ 1` 全局静音，同轮承认「动你整个系统的声音是我越界了」。这是「没有停止入口 + 没有作业视图」倒逼出的系统级越界，章程只能约束口径，根因在 G1/G2。
- **15:04:06**（用户：「OJ14 现在还在不停输出音频」）：L3 同上，仍无 J-14。
- **15:05:17**：L3 第一次出现 J-14，此时它已在 15:04:57 超时——`[需你决定] I-22「O-J-14 超时未回（预算：约 35 分钟。）」→ 要不要换一种做法重试？`
- **15:22:54**：J-14 超时 18 分钟后晚到，job.state 被改成 done；I-22 在 15:22:47 已被结果 D-72 静默 supersede。账本里现在只看见「完成」，收件箱里只看见一条被顶掉的问询，没有任何一行说「它超时过」。
- **12-13 22:21**：L3 同屏出现 `[需你决定] I-1「O-J-1 超时未回…」` 和 `[简报] 完成｜O-J-1｜completed`。
- **12-14 11:25:53**（跨天首轮）：`[历史] 上次对话停在第 20800 天，没有收工简报`，没有盘外素材、没有运行中 job。
- 00:06:31 用户问「J7 还没结束，他俩不会冲突吗」，L3 只有 I-10 超时问询、I-9/I-8 预览和「派发｜O-J-8」；随后 Mind 回「现在没有别的任务在修改同一批文件」，而 J-7/J-8/J-9 分别跑到 00:22/00:24/00:28。
- 00:33:29 Mind 报「52 项全过」时，J-9 在 00:28:26 刚进过超时、00:28:59 晚到完成，I-14 在 00:29:02 被结果预览静默顶掉；这份汇报里没有超时痕迹。
- 00:40:31 Mind 说「后台没有任务在运行了」；事后账本核对当时确实没有 running（J-10 于 00:38:00 结束），但 L3 里没有任何 job 信息——是碰巧说对，不是查过。

## 3. 最小改动设计

### 3.1 先抽一个共享视图，避免三处漂移

新增 engine 私有方法 `liveJobs(now)`（放 `host/engine.js` `listJobs()` `971-973` 旁），status / briefingMaterials / backstageSnapshot / L3 全部消费同一份。理由：现在 `1053`、`1109`、`1193` 三处各自筛 running，已经出现 stalled 被漏掉的漂移。

`liveJobs()` 返回（不含 contract、childId、prompt 等大字段）：

```js
[{
  id: 'J-14', label: '标点停顿…',          // job.label，最多 40 字
  branchId: 'B-2',                        // 可空
  state: 'running',                       // running | stalled | timeout
  startedAt: 1797230697104,
  elapsedSec: 1200,                       // now - startedAt，整秒
  lastActivityAt: null,                   // 无测量就 null，不猜
  lastActivitySecondsAgo: null,           // now - lastActivityAt，无测量就 null
  lastFile: null,                         // 无测量就 null；Phase B 由子会话 tool/call 派生
  stopAvailable: false,                   // 现在恒 false（见 3.3）
  lateAfterTimeout: false                 // 超时后晚到结果已记账
}]
```

排序：state 优先级 stalled > timeout > running，同级按 `startedAt` 倒序；最多 5 条。

### 3.2 `status.jobs` 形状（`host/engine.js:2627` 返回对象内新增）

```js
jobs: {
  live: 3, running: 2, stalled: 0, timeoutPending: 1,
  items: [ /* liveJobs(now) 的 5 条以内切片 */ ],
}
```

- 只放「活着的」作业（running/stalled/timeout 且未晚到）；已完成的不进 jobs，去流水/审计查（`host/engine.js:1417-1430` 的 snapshot.audit.jobs 已有 startedAt/endedAt/stopReason）。
- 硬约束：items 总字符 ≤ 600、单 label ≤ 40、不含 `contract`/`childId`；`elapsedSec` 由 `now` 实时算，不落账。
- 副作用：`ink_status` 返回体变大（Diya 峰值 3 条活 job 时约 +250 字），可接受；不需要 provider/上下文注入，只走工具调用。

### 3.3 L3 增加 `[作业]` 行（`host/engine.js:2717-2880`）

| 项 | 设计 |
|---|---|
| 位置 | `[需你决定]` 之后、`let briefChars = 0` 之前（`host/engine.js:2804-2805` 之间），排在 `[参考]`/`[简报]` 前，保证不被后段截断 |
| 触发 | `state==='running'` 且 `now-startedAt >= 60_000`（刚派的不回声）；`state==='stalled'` 恒显示；`state==='timeout'` 且 `lateAfterTimeout===false` 显示 |
| 上限 | 最多 2 行、每行 ≤ 90 字；独立预算 `L3_JOB_CHARS=180`，**不占** `L3_BRIEF_CHARS=400` |
| 文案（running） | `[作业] J-14「标点停顿」已跑 19 分钟；最后动静 2 分钟前；无停止入口` |
| 文案（stalled） | `[作业] J-14「标点停顿」6 分钟没新动静，仍在跑；无停止入口` |
| 文案（timeout） | `[作业] J-14「标点停顿」已超时（预算 20 分钟），无停止入口；结果可能晚到` |
| null 字段 | `lastActivitySecondsAgo` 为 null 时省略该分句；`lastFile` 不进 L3（留给 status，省字符） |
| 缓存 | `prepareL3()`（`2883-2891`）与 `l3Snapshot()`（`2895-2909`）的命中条件追加 `jobsBucket`（`items.map(id+':'+state+':'+floor(elapsedSec/300)).join('|')`），否则分钟数会冻结在回合结束时刻 |
| sections | 同时给 `sections.jobs`（≤5 条，键同 3.1），供「所见」页与 UI 复用，避免再走 UI-only 的 backstageSnapshot |
| 连带 | `host/engine.js:2713` 注释、`docs/IMPLEMENTATION.md:24`「L3 由三个区块组成」要同步改为四个区块 |

预算核算：事故现场 L3 是 5 行、约 350 字；加 2 行作业后 7 行、约 520 字，`MAX_L3_LINES=12`（`engine.js:42`）仍有余量；即使 2 行作业 + 3 条决策 + 2 条参考 + 3 条预览 = 10 行，也不会触发 12 行截断。

### 3.4 `ink_brief materials.running` 形状（`host/engine.js:1051-1063`）

```js
running: [{
  id, label, branchId, state,                 // 补 stalled（当前 1053 漏掉）
  elapsedSec, lastActivitySecondsAgo, lastFile, stopAvailable, lateAfterTimeout,
}]
```

`materials.running` 是 Mind 写交接简报的原料；它必须能支撑「还在跑什么、卡了多久、能不能停」三句话。同时把 `lateAfterTimeout` 暴露出来，避免明早把「超时后晚到」写成「还在跑」。

### 3.5 `inbox.answer` 状态机

| 项 | 设计 |
|---|---|
| 工具面 | `host/tools.js:188` 枚举加 `answer`；新参数 `decision`（`retry` / `skip` / `wait`）、`note?`、`jobId?`；仅当 `item.question !== null` 时允许，否则报错「这条没有问询，不需要回答」 |
| 落账 | `host/store.js:157-171` 加 `op:'answer'`：首次写入 `status='answered'`、`answer={decision,note,jobId,at,by:'mind'}`；状态机 `unread|deferred|starred → answered` 为终态之一，append-only 回放幂等 |
| 幂等 | 第二次 answer 不追加记录，返回 `{ok:true, already:true, decision:<第一次>}`；已有 `read/star` 不阻止 answer（星标可回答） |
| 可见性 | `host/inbox.js:17` 的 `PENDING_STATUSES` 不含 answered → 自动退出 L3 的 `[需你决定]`；`host/engine.js:931-934` 的 history 区加入 answered，可回查 |
| 与执行分离 | answer 只记决定，不派发；`ink_dispatch` 增可选 `inbox: 'I-22'`，落到 `job.inboxId`，让「这条 job 是在回答哪条问询」可追溯（对应 `operator-control-gap.md` §5 P2） |
| 与晚到结果 | 晚到结果到达时：若问询仍未回答 → 标 `superseded` 且 `supersededBy:'late-result'`；若已回答 retry → 保留 answered，不追溯改写 |

这是把「再派一个 job 当回答」变回「先回答、再决定派不派」的最小闭环。

### 3.6 右栏「作业」区（只描述数据形状，不动 client 实现）

现状：右栏 InkPane 只显示计数（`client.js:1591-1610`，`1596` 取 `snapshot.jobs.running`）；真正的列表在功能页清单卡（`client.js:1844-1874`，`1869` 计数）和 `RunningPane`（`client.js:2736-2771`，只渲染 `job.label` 和 `job.id`）。

- 数据形状沿用 3.2 的 `snapshot.jobs`（`host/engine.js:1193` 扩字段，保留 `jobs.running` 为数字，避免破坏 `client.js:1596,1869`）。
- 右栏如需作业区：直接读 `snapshot.jobs.items`，每行 `label · state · elapsed`，最多 3 行 + `还有 N 条`；不新增通道、不做推送、不做弹窗。
- `RunningPane` 需显示 stalled（当前 `1109` 只给 running，卡住的任务在 UI 里凭空消失）；只改数据面即可让 `state` 字段出现，是否需要 UI 改动另行评审。

## 4. 章程增补草案（`host/prompt.js` CHARTER，可直接粘）

每条一句，接在现有 11 条之后；保持「只写结构约定、不写礼貌建议」的既有风格：

```text
- 派发前先查重：同一文件或同一子域已有运行中的 job 时，先说明与它的关系（等它、替换它、还是分工），再决定派不派；拿不出 job 证据就当作没查过。
- 派发时声明写范围：契约的边界里写清会改哪些文件/目录；两个 job 必须同时动同一批文件时，先指定谁写、谁只读。
- 没有 jobs 证据就不要断言「后台没有任务在运行」「后台空了」「两边不会撞」；L3 没写运行中就先 ink_status 查，查不到就说你看不到，不要用「应该」「大概」补空。
- 长跑、压测、合成、播放类任务默认不出声也不打扰：音频、通知、系统设置这类外部副作用默认关，只有用户明确要求时才开。
- 同时有两个以上 job 在跑时，先列一行分工（谁写哪个面），再向用户报任何「完成/全过」；报之前先确认没有超时或卡住的 job 被漏掉。
- 取消、暂停、超时之后要收尾：说清它停在哪、已产出的算不算、还会不会晚到；晚到的结果按晚到记账，不改写已经说出口的话。
- 收件箱里「要不要重试/要不要换做法」这类问询，先回答再动手：用 ink_inbox answer 记下决定，再派新 job；不要用「多派一个 job」代替回答。
- 跨天恢复先补一份交接简报（断在哪儿、还在跑什么、下一步），自动素材不能替代；前一天没有收工就明说断了，不要装作没断。
- 事实卡只记会改变判断的结论，开环只留真正未结的；同一件事已有一张卡就改它，不要叠新卡；开环不是工作日志，别把做过的事都挂上去。
- [作业] 行是你的索引，不是播报稿：用户没问、话题没接上就不提；报进度只回答被问的那一件，不念 job 号、分钟数和文件清单。
- 「没说不行就是同意」只授权方向，不授权撞车和副作用：默认推进时仍要查重、声明写范围、测试静默，这些不用问用户，但一条都不能省。
```

成本：CHARTER 现 1646 字 / 12 行；以上 +约 700 字（+42%），静态 system prompt 每轮都在。若在意，可把第 1、2 条并成一条（「派发前查重并声明写范围」），省约 60 字，其余不建议合并。

## 5. 边界检查：明确不做

| 不做 | 理由 |
|---|---|
| Ink 新增任何面向用户的发言/通知/弹窗 | 违反 `host/prompt.js:19`「用户只跟你说话；Ink 与 Operator 不面向用户」；L3 永远只进 Mind 上下文，不进聊天记录（`host/prompt.js:7-15` 已写死） |
| 让右栏作业区承担提醒职责（红点/推送/声音） | 会绕过章程把 Mind 之外的通道推到用户面前；右栏只做同一份快照的呈现 |
| 在插件内做全局副作用开关（pactl/系统通知） | 不是本插件权限面该做的事；章程只承诺「默认不出声」，系统级动作留给运行环境 |
| 没有停止入口却显示「可暂停/已取消」 | Diya 已证明只有「等超时」；`stopAvailable` 在实现停止 API 前恒为 false，L3 只写「无停止入口」（`host/operator.js:411-412` 的既有口径） |
| L3 增加进度百分比 / ETA / 实时日志尾行 | 没有测量就只能是编造；日志尾部会撑爆 400 字预算并把 L3 变成状态播报 |
| 每轮自动 `ink_status` 巡检 | 与现有章程「不要每轮例行巡检」冲突；作业行进 L3 的目的正是替代巡检 |
| 把完整契约、`childId`、prompt 文本放进 status/L3 | token 与泄露风险；只放指针，详情用 `ink_recall` / `ink_inbox open` / 审计流水 |
| 用 answered 自动关闭开环 | 开环只由 Mind 闭合（`host/prompt.js:23`）；answer 只是决定，不是结案 |

## 6. 「没说不行 = 同意」模式下应成立的规则

Diya 的 F-13（`source=user, conf=high`）：「用户对动工/方案变更的默认同意语义：没说『不行』即视为同意（『行』），不需要反复索要明确的『行』；正确做法是说明要做什么、给一个否决窗口，然后直接推进。」
因此 §4 的规则必须分成两类：

- **无需用户参与即可执行**（默认推进的一部分）：第 1 条查重、第 2 条声明写范围、第 4 条测试静默、第 5 条先列分工、第 6 条取消/超时收尾、第 9 条 facts/loops 纪律、第 11 条边界。这些是派发前的自检，不应变成新的问句。
- **不得把「默认同意」扩展到的地方**：跨文件撞车、外部副作用（出声、通知）、对已说出口结论的改写。尤其第 3、4、6 条：宁可承认「我看不到」，也不要拿默认同意去替用户承担撞车与噪声。

一句话：**「没说不行」授权的是方向和方案，不是文件锁、音频口和事实修正权。**

## 7. 验收：现有 `test/*.test.js` 风格可断言的 8 个点

现有风格：`node:test` + `assert/strict`，真 `Engine` fixture（`now: () => clock`、`advance`）或 `operator.test.js` 的 mock harness；源码级守卫直接 `readFileSync`（`test/operator.test.js:37-75`、`test/toolsurface.test.js`）。以下 8 点都能在现有风格内写，不需要新框架。

| # | 测试点 | 放置文件 | 断言要点 |
|---|---|---|---|
| T1 | `status.jobs` 字段存在且形状正确 | `test/engine.test.js` | `addJob({state:'running',startedAt:T0})` → `advance(90s)` → `status().jobs.running===1`、`items[0].elapsedSec===90`、`stopAvailable===false`、`lastActivitySecondsAgo===null`，且 `!('contract' in items[0])` |
| T2 | L3 运行中 job 行不被 400 字预算挤掉 | `test/l3-collab.test.js` | 先按 Diya I-21/I-20/I-19 长度造 3 条 blocking 预览，再 `addJob` running + `advance(3min)`；`l3Text()` 含 `[作业] J-1`、`3 分钟`、`无停止入口`，且行数 ≤12 |
| T3 | stalled 在 L3 与 snapshot 都可见 | `test/l3-collab.test.js` / `test/miopiik-views-ui.test.js` | `updateJob('J-1',{state:'stalled',stalledAt})` + `advance(7min)` → L3 含 `没新动静`；`backstageSnapshot().jobs.items` 含该 job（当前 `1109` 会漏） |
| T4 | 超时 job 在 L3 显示「不可停」且 status 一致 | `test/engine.test.js` | `updateJob('J-1',{state:'timeout',endedAt})` → `l3Text()` 匹配 `/J-1.*超时.*无停止入口/`；`status().jobs.timeoutPending===1`、`items[0].stopAvailable===false`；文案不得出现「可停止/已取消」 |
| T5 | `inbox.answer` 幂等且离开默认视图 | `test/inbox.test.js` + engine | deliver blocking 问询 → 第一次 answer 返回 `{already:false,decision:'retry'}`；第二次返回 `already:true` 且仍是 retry；`inbox.jsonl` 只有一条 answer；`inboxView().previews` 不含它；`inboxZone('history')` 含它 |
| T6 | 超时问询被晚到结果「显式收尾」 | `test/engine.test.js` | job 先 timeout、同 loop 晚到 preview → 旧问询 `status==='superseded'` 且 `supersededBy==='late-result'`；同 loop 只剩一条待读；`status().jobs.timeoutPending===0`；`job.lateAfterTimeout===true` |
| T7 | 跨天无手写简报时 L3 带盘外素材 | `test/crossday.test.js` | 账本只写昨日 observations + 一条 `auto-materials`（无 kind=null 简报）→ 新 Engine：L3 匹配 `/上次对话停在第 \d+ 天/` 且含 `/盘外素材/`；并断言 day=昨天（不写今天）；旧的三条 crossday 用例保持绿 |
| T8 | 章程新增规则有结构守卫 | `test/operator.test.js` 风格 | `readFileSync('host/prompt.js')` 断言含：`派发前先查重`、`声明写范围`、`没有 jobs 证据`、`默认不出声`、`先列一行分工`、`取消、暂停、超时之后要收尾`、`先回答再动手`、`跨天恢复先补一份交接简报`、`开环不是工作日志`、`只授权方向`；并断言 `order: 650` 仍在 |

补充（可选，不阻塞）：`test/l3-collab.test.js` 加一条缓存测试——`prepareL3()` 后 `advance(6min)`，`l3Text()` 的分钟数必须变化（覆盖 G12）；`test/miopiik-views-ui.test.js` 在 `snapshot.jobs.items` 上断言 `elapsedSec/state` 字段可渲染（不动 client 行为）。

## 8. 落地顺序（按收益/风险）

1. **P0（半天内）**：3.1 共享视图 + 3.2 `status.jobs` + 3.3 L3 `[作业]` 行（含 jobsBucket 缓存键）+ G15（跨天改成语义日期）。这四件事直接消掉「15:00 那次谁也说不清谁在响」的可复现性。
2. **P1**：3.5 `inbox.answer` + G9 晚到收尾字段 + G10 跨天素材补显示（L3 在 `today-lastDay>=1` 时直接带 latest `auto-materials`，不依赖 hard-break 记录）+ G11 按日筛 running。
3. **P2**：3.4 brief materials 字段 + 3.6 右栏作业区数据面 + G14「看似已解」提示真正进 L3 + `ink_dispatch.inbox` 追溯 + Phase B（operator 心跳写 `lastActivityAt/lastFile`）。
