# 控制面可行性：Operator 派发后的观测 / 止血 / 纠偏

> 只读分析，未改任何源码、未跑测试。分析对象：`miopiik-dsh` 0.3.2 +
> 本机实装 DSH `0.2.2-rc.1`（`/home/chillizu/.npm-global/lib/node_modules/@deepseek-ai/dsh`）。
> 需求来源：`/home/data/Projects/Mio/Diya/docs/operator-control-gap.md`（下称「缺口文档」）。

## 0. 结论先说

1. **缺口的主因不是宿主缺能力，而是插件只接了「派发」没接「控制」。**
   `activation.dispose()`、`sendMessage(steer)`、`interrupt(ancestor)` 在**本机实装宿主**
   都已是公开契约，`host/operator.js` 里甚至已经用到了 `activation.dispose?.()`
   （operator.js:339）和 `service.sendMessage(...)`（engine.js:1617），只是没做成工具面。
2. **真正需要新建的只有三样**：`engine.state.jobs` 的控制字段（writeScopes / 暂停账 /
   lastActivity）、子会话事件的 tail 缓冲（宿主 `session/event` 已给到 `tool/call` 粒度，
   插件现在只拿它数了个数）、以及 write-scope 冲突判定（宿主任务板的 write_scopes 是
   **只告警不拦截**，见 TEAM index.js:371-377）。
3. **宿主明确不支持的**：OS 级副作用闸门（音频/网络/通知的真实落地）、跨进程/跨会话写锁、
   「写完当前文件再停」的优雅取消原语。前两项插件只能做启发式或干脆不做。

分类标签：**HOST** = 宿主已支持、插件直接接；**PLUGIN** = 需插件自建；**UPSTREAM** = 宿主不支持/要上游改。

### 证据路径缩写

| 缩写 | 路径 |
|---|---|
| SUB | `…/dsh/node_modules/@deepseek-ai/dsh-subagent/lib` |
| AGENT | `…/dsh-agent/lib/types` |
| SESSION | `…/dsh-session/lib/types` |
| TOOLS | `…/dsh-tools/lib/types` |
| TEAM | `…/dsh-experimental-agent-team/lib` |

## 1. 总表

| 需求 | 宿主现状 | 插件现状 | 结论 | 插入点(file:line) | 工作量 | 风险 | 级别 |
|---|---|---|---|---|---|---|---|
| `jobs.list` | 无「列 activation」API；有 durable `listChildren/listDescendants`（SUB index.js:3162/3181） | `engine.listJobs()` 已有；`ink_status` 不返回；`operator.list()` 只回 running 的 jobId（operator.js:551） | **PLUGIN**（账本已是真源，宿主列表只用于对账） | tools.js:47-57（status 摘要）/ 新增 `ink_jobs`；operator.js:551-558 | 源码 ~70 行 | 低：只读，不动状态机 | P0 |
| `jobs.tail` | `session/event` 带 `event` 第二参（SESSION index.d.ts:63），粒度到 `tool/call`（SESSION types.d.ts:362） | 现有监听器**丢掉了 event**，只做计数（operator.js:146-153） | **PLUGIN**（宿主已给数据，插件没接） | operator.js:146-153 扩成环形缓冲；operator.js:551 暴露 | 源码 ~50 行 | 中：事件量大时请控制缓冲上限 | P0 |
| `jobs.cancel` | `activation.dispose()`（SUB types types.d.ts:51；实现 index.js:2085-2091 → 1991-2060，终态 `aborted` 见 index.js:225-241） | 只 clearTimeout，**从不 dispose**；`.then` 把所有非 completed 记成 failed（operator.js:445-451） | **HOST 直接接** | operator.js:420（running 已存 activation）/ 445-451 加 canceled 分支 | 源码 ~40 行 | 低：dispose 幂等、caller delivery 不重复通知（index.js:2061-2062） | P0 |
| `jobs.pause/resume` | `interrupt(child,{kind:'ancestor',agent})`（SUB index.js:3120→manager 1264-1283，`cancel({kind:'parent'},{keepInbox:true})`）；`sendMessage` 对空闲/缺席子会话会唤醒或冷恢复（index.js:2093-2175） | 无 | **HOST 接 + PLUGIN 账**（注意 pause 后 activation 可能自然收口，resume 走冷恢复） | operator.js:360-418 定时器账；新 `paused` 状态 | 源码 ~55 行 | 中：无「驻留暂停」原语，语义要写清 | P1 |
| `jobs.steer` | `sendMessage(sender=父 agent, childId, blocks, {signal})` → `delivery:'steer'`（SUB index.js:1544-1558；agent.steer 语义 AGENT runtime-types.d.ts:227） | engine.js:1617 已用于「回答挂起问题」，但只在用户下一句话时触发 | **HOST 直接接**（把 1617 那段平移成工具动作） | tools.js 新 action + operator.js 新方法 | 源码 ~50 行 | 低：与 `resolvePendingOperatorQuestion` 复用同一通道 | P1 |
| `inbox.answer` | 无关宿主能力 | 条目只有 status/claim/question（inbox.js:20-35）；`markInbox` 未知 op 会被 store 静默丢弃（store.js:162-171） | **PLUGIN** | store.js:157-172 加 answer op；engine.js:949-952 扩展；tools.js:188 加 action | 源码 ~75 行 | 中：状态机 + L3/三区视图口径 | P2 |
| write-scope 租约 | 任务板有 `writeScopes` 字段（TEAM types types.d.ts:64-65/164-165/176-177），但只产出 `writeScopeWarnings`（TEAM index.js:371-377），**不拒绝不排队** | `taskboard.js:31-34` 连 writeScopes 都没传；dispatch 无 scope 概念 | **PLUGIN**（宿主只做到「可见」） | operator.js:244-275 锁内前置检查；taskboard.js:31-34 | 源码 ~45 行 | 中：跨会话/跨进程不覆盖，需要写进文档 | P1 |
| 副作用闸门 | `tools.restrict`（TOOLS index.d.ts:58）按**工具名**；`tools.guard`（TOOLS index.d.ts:136，pipeline.js:402）能看 `execution.arguments` | 已用于只读核验（operator.js:211-227），只装 read 白名单 | **半 HOST 半 UPSTREAM**：命令级可拦，OS 级不可拦 | operator.js:211-227 扩策略 | 源码 ~45 行 | 高：会拦不到脚本内/进程内的副作用 | P2 |

## 2. 宿主能力逐条核对（问题 1）

| 能力 | 结论 | 证据 |
|---|---|---|
| `SubagentActivation.dispose()` | 在，插件可以直接持有并调用；幂等；本插件已在只读失败路径用过 | `SUB/types/types.d.ts:40-52`（`dispose(): Promise<void>` 在 51）；实现 `SUB/lib/index.js:2085-2091`（`receipt()` 返回 `dispose: () => this.dispose(activation)`）→ `1709-1711`（memoized close）→ `1991-2060`（`finishDisposal`） |
| `dispose` 会不会让 `result` 落定 | 会：`finishDisposal` 先 `cancel({kind:'parent'})`（2012-2013），再 `activation.result.resolve(result)`（2056）；`epochStopReason` 把 aborted/interrupted → `'aborted'`（225-241） | 所以 operator.js:433 的 `.then` 一定会跑到，取消要在这里分支 |
| `dispose` 会不会再给父会话发一条通知 | 不会：`delivery:'caller'` 时 `notifySettlement` 直接 return（2061-2062） | 插件用 `delivery:'caller'`（operator.js:316），无重复消息风险 |
| 启动时 `signal` 发布后是否仍是取消通道 | **不是**。`SubagentActivationSpec.signal` 明确「只在发布前」：`SUB/types/types.d.ts:34-35`；实现上 external 在发布后移除监听（index.js:1797），local 只在 create/resume 期间使用（1817/1826） | 结论：**现在 operator.js:298 的 AbortController 对已发布任务无效**，取消必须走 dispose/interrupt |
| `sendMessage(sender,targetId,content,{signal})` | 是 steer：`delivery:'steer'`（index.js:1556-1557）→ 常驻子会话 `agent.steer`；空闲 target 起一轮；缺席 target 冷恢复；`signal` 只管「入收件箱之前」 | `SUB/lib/index.js:1544-1558`、`2093-2125`（resident 投递）、`2155`（coldResume）；`agent.steer` 语义 `AGENT/runtime-types.d.ts:227-231`（「An idle driver starts a turn; a running driver consumes it at its next step boundary」）；服务面 `index.js:3087`；**插件已有先例** `host/engine.js:1617` |
| `interrupt(childSessionId,{kind:'ancestor',agent})` 的 authority | 要求：`authority.agent` 是**活着的精确父 agent**（`ctx.agents.get(caller.id)===caller`）且在该 activation 的 ancestry 里；否则 `UNAUTHORIZED`；本地子会话走 `cancel({kind:'parent'},{keepInbox:true})` | `SUB/lib/index.js:3120-3122` → `1264-1283`（校验 1265-1276，取消 1278）；父 agent 就是 operator.js:420 里已保存的 `agent` |
| `interruptByParent` | 在，但走 **durable 父会话地址**（`parentSessionId` + `mode:'continuable'`），给远程/浏览器面用；对本插件属冗余 | `SUB/lib/index.js:3246-3262`、`index.d.ts:280` |
| `drainDescendants` / `drainChildren` | 都在：前者按 live 父 agent 批量停整棵树，后者按 childId 释放指定常驻子会话 | `SUB/lib/index.js:3133` / `3148`（服务面）、`1340` / `1378`（manager） |
| `waitForChildren` / `listChildren` / `listDescendants` | 都在；`listDescendants` 只读 durable catalog、不需要活 agent，行里带 `activity:'running'\|'inactive'` | `SUB/lib/index.js:3070`/`3162`/`3181`、`SUB/types/control-types.d.ts:20-56`（`activity` 在 27）、`SUB/types/list-children.d.ts:12`（`parentId`/`depth`） |
| 0.2.x/0.3.x 探测 | `host/compat.js` 现有做法全是「capability 探测，不读版本号」（compat.js:11-13）；新增控制能力照抄即可，**不要**依赖 `list()` 有无来判断（0.2.2-rc.1 同时有 `list()` 与 `getProvider()`，compat.js:94 的 legacy 判定因此走 request 包装，这是对的） | 建议在 compat.js 加 `subagentControl(service)`：`canSteer = typeof service.sendMessage === 'function'`、`canInterrupt = typeof service.interrupt === 'function'`、`canDispose = typeof activation.dispose === 'function'`；缺哪项就在工具返回值里明说「宿主不支持」，**不要假装停住了** |

## 3. 插件插入点（问题 2）

### 3.1 `jobs.list`

- 现有数据够不够：`state.jobs` 每条的字段是 `id/label/contract/model/loopId/branchId/facts/mode/childId/state/startedAt/endedAt/stopReason/createdAt`（写入见 operator.js:252-274，`createdAt` 由 engine.js:956-965 补），外加 `diagnostic/teamTaskId/stalledAt/pendingQuestion` 后续补丁。
- `store.js:172-183` 的 job update 是 `Object.assign`，**加字段不需要改 store**；但 `state` 枚举一变，所有 `state === 'running'` 的消费者都要复核：engine.js:1053、1109、1361、1592、1820、1908；branches.js:83-85；compile.js:34-42（非 failed 一律标「完成」——canceled 会被误标）。
- 缺的字段与补法：

| 需求字段 | 现状 | 补法 |
|---|---|---|
| `elapsedSec` | 可从 `startedAt` 算 | 纯派生，不落账 |
| `budgetSec` | `contract.budget` 是**自然语言**；真实阈值读 config（operator.js:398） | 派发时把 `timeoutMs` 写进 job（新增字段） |
| `lastActivity` | 只有 stall 判定的局部 `lastProgressAt`（operator.js:358） | 提到 job 字段，或与 tail 缓冲共用 |
| `lastLogLine` / `lastUpdatedFiles` | 无 | 见 3.2（内存缓冲，**不要进账本**，否则 JSONL 膨胀） |
| `writeScopes` | 无 | dispatch 入参加入并落 job（见第 5 节） |
| `pausedAt/pausedMs`、`cancelRequested`、`state: queued/paused/canceled` | 无 | 新增；`queued` 仅在第 5 节「排队」方案落地时才需要 |

- 工具面建议：新增一个 `ink_jobs`（action: `list/tail/cancel/pause/resume/steer`），风格与 `ink_loops`/`ink_inbox` 一致（tools.js:182-235）。**必须**把它加进 `INK_TOOL_NAMES`（engine.js:40），否则 toolsurface.test.js 会失败（该测试要求所有注册的 `ink_*` 都在拒绝列表里）。

### 3.2 `jobs.tail`

- **数据源是现成的**：宿主 `session/event` 的签名是 `(session, event)`（SESSION index.d.ts:63），`event` 里就有 `tool/call`（`name` + 原始 `arguments` JSON 字符串，types.d.ts:362）、`tool/result`（types.d.ts:382）、`assistant/message`、`turn/end`。`host/engine.js:120-160` 的 `observe()` 已经在用同一份 payload 取 `event.data.message.source.toolName`，是最强证据。
- **插件现在只用了计数**：operator.js:146-153 的回调签名是 `(session)`，第二参 `event` 被丢掉；`childProgress` 只存整数。所以「最后一行输出」和「最近写过的文件」拿不到，不是宿主不给，是没接。
- 最小实现：在 createOperator 里把该监听器扩成 `Map<childId, {lines: string[], files: string[], lastAt: number}>`，环形缓冲（如 40 行 / 20 文件）：
  - `lastLogLine` ← `tool/result` 的文本首行，或 `assistant/message` 首行；
  - `lastUpdatedFiles` ← `tool/call` 且 `name` ∈ `write|edit` 时解 `arguments.file_path`（宿主 fs 工具名证据：`dsh-tool-fs/lib/index.js:254/549/1459`）。
- 插件热重载后内存缓冲会丢：可选兜底用宿主的 `sessionQuery.observeSession(childId)`（`SUB/lib/index.js:2265-2269`；服务面 `dsh-session-query/lib/types/index.d.ts:47`），读回最后 N 个事件。**默认不做**：整段读日志对长任务代价高，先给「本次进程内的 tail」。

### 3.3 `cancel / pause / resume / steer` 的最小改动

| 动作 | 做法 | 插入点 | 注意事项 |
|---|---|---|---|
| cancel | `running.get(jobId).activation.dispose()`；`cancelRequested=true`；clearTimeout/clearInterval | operator.js:420（数据已存）/ 400-418（清定时器）/ 445-451（终态分支） | `.then` 里 `result.stopReason==='aborted'` 且 `cancelRequested` → `state:'canceled'`，**跳过 compileResult**（省一次模型调用），改投一条 blocking hold「已停住：判废还是另派？」；`settleCard(...,'已取消')`；loop **不要**自动关（SPEC §3.4：不替用户做回滚决定） |
| cancel(graceful) | 宿主无此原语（UPSTREAM）。插件自建：先 `sendMessage` 投「写完当前文件就停，不要开新的写入」，等 `graceMs`（默认 ~15s）再 dispose | 同上 + 复用 1617 的 sendMessage 通道 | 只能尽力而为，文档里必须写明不是保证 |
| pause | `service.interrupt(childId,{kind:'ancestor',agent})`；记 `pausedAt`，清超时定时器并记剩余 `remainingMs` | operator.js:398-418（定时器）/ 新方法 | **坑**：interrupt 只是 `cancel(keepInbox)`，若子会话当时空闲且收件箱为空，`watchLocalSettlement` 会把它当自然收口并 dispose（SUB index.js:1934-1972），`activation.result` 立刻以 `aborted` 落定。所以 paused 判定必须在 `.then` 里先于终态处理 |
| resume | `service.sendMessage(agent, childId, [{type:'text',text:'继续…'}], {signal:AbortSignal.timeout(10_000)})`：restart 定时器（`remainingMs`），`state:'running'` | 复用 engine.js:1617 的调用形状 | 常驻则 steer 起一轮；已收口则**冷恢复**（SUB index.js:2155 + `prepareContinuable`：spawn `lib/index.js:31`、fork `lib/index.js:45`），所以 pause 之后仍 resume 得回来 |
| steer | 同 resume 的调用，`apply:'next_step'`；`apply:'immediate'` = 先 sendMessage 再 interrupt（消息进 parked 收件箱，取消收敛后起新轮） | 新方法 + tools.js action | 语义直接继承宿主文档（index.js:3075-3086），不要自己发明 |

## 4. `inbox.answer`（问题 3）

- 条目结构：`makeItem` 只产 `id/noteId/loopId/branchId/blocking/newConclusion/epoch/status/claim/question/createdAt`（inbox.js:20-35）。
- `blocking` 语义：`deliverNote` 只把 `kind=preview` 或 `blocking && kind=hold` 变成收件箱条目（engine.js:1008）；`tierOf` 让 blocking 直接进 T0（inbox.js:39-40）；L3 的「需你决定」只取 `status==='unread'`（engine.js:2780 起）。
- `supersede` 机制：同一 loop（或同分支且非 blocking）的待读条目会被后来的顶掉（engine.js:1013-1023），只对 `unread/deferred` 生效。
- **最小设计**（状态机 `unread → answered → resolved`，resolved 复用 `read`）：

| 改动 | 位置 | 说明 |
|---|---|---|
| 新 store op `answer` | store.js:157-172 | `item.status='answered'`；`item.answer={decision,at,refs,messageId}`；**注意当前未知 op 是静默忽略**，漏加就会「调用成功但什么都没发生」 |
| engine 原子动作 `answerInbox({id,decision,refs})` | engine.js:949-952 旁 | 一个 `enqueue` 里完成：标 answered → 匹配 `job.pendingQuestion` 时 `answeredAt` → 若 job 仍 running 走 sendMessage 回流（复用 1617）→ `recordAction`；失败整条不落 |
| 工具动作 | tools.js:188 enum 加 `answer`，参数 `decision`/`refs` | 不新增工具名，避开 toolsurface 白名单负担 |
| 三区/history | engine.js:930-936 加 `'answered'` | 否则答过的条目在任何区都看不见 |
| L3 预算 | **不用改** | `selectView` 只收 `unread/deferred`（inbox.js:86-105，`PENDING_STATUSES` 见 17 行），answered 自动退出，不占 12 行预算（engine.js:42） |
| 既有测试 | 预计零破坏 | test/inbox.test.js 只测 pending 过滤与分级；test/engine.test.js 新增一条「answer 后条目消失、job.pendingQuestion.answeredAt 落账、重放存活」即可 |

## 5. write-scope 租约（问题 4）

- 宿主现状：`TeamTaskSnapshot/View.writeScopes`、`CreateTeamTaskRequest.writeScopes`、`UpdateTeamTaskRequest.writeScopes`（TEAM types types.d.ts:64-65、164-165、176-177）；重叠判定只看**其它 in_progress 任务**，结果塞进 `writeScopeWarnings`（TEAM index.js:348-350 + 371-377）。**没有拒绝、没有排队、没有租约。**
- 插件现状：`openCard` 只传 subject/description（taskboard.js:31-34），连展示层都没用上；dispatch 侧完全没有 scope 概念。
- 最小方案（无进程级锁）：
  1. `ink_dispatch` 加 `writeScopes: string[]`（tools.js:239 附近），`operator.start` 归一化后写进 job；
  2. 冲突检查放在 **`withStartLock` 内、`addLoop` 之前**（operator.js:244-252）——编号与建账本来就串行（operator.js:25-35），所以同进程内天然无竞态；比较规则照抄宿主 `scopesOverlap`（`a===b || a.startsWith(b+'/') || b.startsWith(a+'/')`，TEAM index.js:348-350），对手取 `state.jobs` 里 `running|paused` 的；
  3. 冲突默认**拒绝**（抛错，`ink_dispatch` 直接返回可读错误「J-7 正在写 X，先等它或换路径」）；`queue:true` 的排队需要「settle 后重扫」，属 P2，v1 不做；
  4. `openCard` 顺手把 `writeScopes` 传给 `createTask`（taskboard.js:31-34），让任务板上也有宿主原生的重叠告警，双保险。
- 边界：只覆盖**同一 profile、同一父会话**下的 Operator（都在一个 Engine 里）。跨会话/跨 profile/用户自己手改同一文件**不覆盖**，而这正是缺口文档里 J-7/J-8 撞车的一半场景；不引入文件锁是对的选择，但必须写进 SUPPORT-MATRIX。

## 6. 副作用闸门（问题 5）

- 可行部分（PLUGIN，复用现有钩子）：在 `agent/created` 里（operator.js:211-227 同款）按 job 策略追加——
  - 硬静音：`tools.restrict({ deny: ['bash'] })`（restrict 只到工具名粒度，TOOLS index.d.ts:50-58）；
  - 命令级：`tools.guard(execution => /(^|[^-\w])(pw-play|paplay|aplay|pactl|notify-send|canberra-gtk-play)\b/.test(String(execution?.arguments?.command ?? '')) ? 'side-effects off: audio/notify suppressed' : undefined)`。
  - 宿主 bash 工具确实把整条命令放在 `arguments.command`（`dsh-tool-bash/lib/index.js:493-506`），guard 在 pre-execute 之后、dispatch 之前执行并返回拒绝理由（TOOLS pipeline.js:402-418）。
- 拦不到的边界（必须明说）：
  1. 命令写在**已有脚本/二进制**里（`node tools/x.mjs`、`bash scripts/test.sh`）——字符串里看不到 `pw-play`；
  2. 子进程内部自己 spawn（Python `subprocess.run(['pw-play',…])`、node child_process）；
  3. 直接调 ALSA / PipeWire 库、或走 dbus 的程序；
  4. **已经在跑的 daemon**（缺口文档 §4.2 的提示音自激主源）；
  5. 网关之外的进程：插件拿不到 bwrap 参数，无法在沙箱层砍 PipeWire socket——这要宿主/deployment 改；
  6. `restrict` 不能「只禁某些命令」，要么放行 bash 靠 guard 猜，要么整锅禁掉。
- 性价比判断：**先上 cancel（P0）**。`agent.cancel` 会 abort 进行中的工具调用，bash-local 对 abort 是 SIGTERM→SIGKILL 升级（`dsh-bash-local/lib/index.js:161-190, 255-262`），所以「发现外放 → 取消 job」比「事前拦不干净的命令匹配」有效得多；闸门留作 P2 的默认静音。

## 7. 工作量、测试与双宿主回归（问题 6）

| 项 | 改动文件 | 约行数 | 测试 | 双宿主风险 |
|---|---|---|---|---|
| J1 `ink_jobs` + list | tools.js、engine.js（INK_TOOL_NAMES）、operator.js:551 | 70 | operator.test.js +40 | 低 |
| J2 tail 缓冲 | operator.js:146-153、operator.js:551 | 50 | operator.test.js +35（emit `tool/call`/`tool/result`） | 低：`session/event` 两代签名一致（`(session,event)`） |
| J3 cancel | operator.js:420/445-451 | 40 | operator.test.js +30（mock activation 补 `dispose`） | 低：`dispose?` 可选链，缺能力时返回「宿主不支持」 |
| J4 pause/resume | operator.js:398-418 + 新方法 | 55 | operator.test.js +40（假 interrupt/sendMessage） | 中：`interrupt` 在更老 0.2.x 可能没有 → compat 探测 |
| J5 steer | tools.js、operator.js | 50 | operator.test.js +25 | 低：与 engine.js:1617 同一条路 |
| J6 inbox.answer | store.js:157-172、engine.js:949-952/930-936、tools.js:188 | 75 | engine.test.js +45、inbox.test.js +10 | 无（纯插件内） |
| J7 writeScopes | operator.js:244-275、taskboard.js:31-34、tools.js:239 | 45 | operator.test.js +35、dispatch-facts.test.js 可能需同步 +5 | 中：Teams 服务缺席时应静默降级（compat.js:132-143 已有） |
| J8 副作用闸门 | operator.js:211-227 扩、config-defaults.js:21-40/199-213 | 45 | operator.test.js +30 | 中：`guard` 在旧宿主可能缺 → `typeof` 探测 |

合计约 **430 行源码 + 约 300 行测试**。新增/修改测试文件：`test/operator.test.js`（主战场，mock harness 在 80-160 行，补 `dispose/interrupt/sendMessage` 即可）、`test/engine.test.js`（answer 原子性与重放）、`test/inbox.test.js`（answered 不进待读）、`test/dsh-compat.test.js`（新探测函数的两代形状）、`test/toolsurface.test.js`（自动覆盖，只要名字进 `INK_TOOL_NAMES`）。`test/dispatch-facts.test.js` 若 dispatch 入参改动需回归一次。

双宿主回归要点：本机只装 0.2.2-rc.1，0.3.0-rc.1 的扁平 `activationSpec` 与新方法**未实机验证**；所有新调用都必须 `typeof` 探测 + try/catch，缺能力时返回明确的「宿主不支持」而不是静默成功。文档（README/SUPPORT-MATRIX）要同步这一句。

## 8. 排序建议

- **P0（先做，缺口文档的核心痛感）**：J3 cancel（止血，同时压住大部分外放噪声）→ J1 list → J2 tail。理由是三者都只读/只收尾，不改派发语义，风险最低。
- **P1（纠偏与防撞）**：J5 steer（复用已有 sendMessage，最便宜）→ J7 writeScopes 拒绝（不做排队）→ J4 pause/resume（语义最绕，最后做）。
- **P2（边际收益递减）**：J6 inbox.answer（体验问题，可先用「回答=再派一个 job」撑住）→ J8 副作用闸门（拦不干净，且 P0 cancel 已覆盖主要场景）。
- **不做（需上游）**：跨进程写锁、OS 级音频/网络闸门、优雅取消原语。这三项写进文档当作已知上限，不要用近似实现假装满足。
