# MiOpIIk Agent 发布说明

## miopiik-dsh 0.5.0

- Ink 工作台展示分支、核查依据和任务进展。用户在原对话中改口即可。
- 重新评估快速插话期间未完成的整理，限定单份授权材料的只读复核，保留授权和修订来源。
- 普通报告等相关话题再交付。明确的规则与疲惫交托分开处理，超长摘要保留未知项和详情入口。
- 已在 DSH Web 0.3.0-rc.2 实测，不依赖 miopiik-iui。自然语言判断和调查时机仍有不确定性。

## miopiik-dsh 0.4.2

让 Ink 的判断真正到达 Mind，同时修掉「试做门被永久锁死」的结构问题。仍然遵守同一条边界：**Ink 只提示与整理，不替 Mind 做决定；执行仍要有用户明确同意。**

- **「看似已解」进 L3**：`suggestedClose` 不再只躺在 sections 里。L3 增加一行 `[简报] 看似已解：L-x「…」…；确认后 ink_loops close 或 drop`（最多两条），章程承诺过的提示终于可达；闭合权仍在 Mind。
- **试做门不再被 Mind 的派发时序锁死**：`dueTrialIntents` 从「该分支上没有任何 job」改为「没有在跑的 job」，并给每份批准记 `trialDispatched`（按用户原话 `U-n` 去重）；已完成的 job 不再永久关闭 Ink 的试做通道，同一份批准也不会每轮重复派。
- **仍是窄门**：必须 `intent.agreed=true`、批准来自最新一条用户原话、`verdict=try` 且引用该原话、六要素契约齐全；没有新增「Ink 自主额度」。
- **原生后台任务镜像**：Operator 派发同时登记为宿主 `ctx.jobs` 作业（owner 为父会话）；原生 `job_list` / `job_output` / `job_kill` 可查看并停止，进度行同步进原生输出环。通过原生 `wait` 保持作业被等待，避免原生完成通知绕过 Ink；`ink_jobs` 与引擎作业接口同时接受 `J-n` 和原生 id。
- **本地时区日轴**：从 `user/message` 的 `source.clientTimeZone` 读取浏览器时区并随观测账本持久化；开环老化、简报、草稿和审计按本地自然日计算，缺少时区来源时回退旧的 UTC 口径。
- **原生全文检索补充**：`ink_recall` 的纯关键词查询会补充 `ctx.sessionQuery` 对工具调用、工具结果等非对话事件的全文命中；宿主搜索不可用时退回账本检索。
- **文档清理**：内部取证与计划类 md 移出发布仓库；仓库保留实现、迁移、兼容性和发布说明。
- **测试**：`npm test` 357 项，356 通过、1 项既有跳过；覆盖 `test/ink-delivery.test.js`、时区、原生作业镜像与原生全文检索。

## miopiik-dsh 0.4.1

把 Mind 章程从「逐条规则」改成「方法论」，并按取证结果瘦身。

- **章程 2,317 → 831 字（-64%，18 → 10 行）**：改成「三问决策流程（证据够不够 / 该谁做 / 用户现在需要什么）+ 交付纪律 + 收尾边界 + 记忆」；工具用法细节交给 `ink_*` 工具描述，章程不再重复。
- **保留并收紧硬不变量**：L3 是索引不是全集（缺席不等于后台为空）、交出去不等于已开始、报完成前确认没有超时/卡住的 job、闲聊零记账、事实卡只记会改变判断的结论、有外部副作用默认关、授权不续用、对外提交需用户明说「行」。
- **预算守卫**：新增 `test/charter-budget.test.js`——章程 ≤1,200 字 / ≤12 行，三问结构与硬不变量必须在场，并禁止把具体工具用法搬回章程。
- 说明：`ink_loops` 等工具描述里的「register them as you reply」仍偏「每轮记账」，与「闲聊零记账」有张力；下一版会按同方向统一工具描述文案。

## miopiik-dsh 0.4.0

把后台从「可止血」补到「可纠偏、可回答、可防撞」。仍是账本与契约驱动，没有新增常驻进程。

- **纠偏 `ink_jobs steer`**：复用宿主 `subagents.sendMessage` 把一句修正送回同一个子会话；默认在下一个 step 边界生效，`apply: "immediate"` 会先入 parked 收件箱再打断当前轮。账本由 operator 侧记一笔 `lastSteer` 与「纠偏」，桥不重复写。
- **收件箱原子回答 `ink_inbox answer`**：带问询的条目可记 `retry` / `skip` / `wait`，幂等、可重放，`answered` 自动退出待读与 L3 预算；回答会关联到对应 job 的 `pendingQuestion.answeredAt`。
- **写范围预检 `writeScopes`**：`ink_dispatch` 可声明会改的路径/目录；与在跑作业重叠时在派发前直接拒绝（不落 loop/job），并同步给共享任务板。不声明时账本形状不变。
- **追溯**：`ink_dispatch.inbox` 可写清这次派发是在回答哪条问询（`job.inboxId`）。
- **测试**：`npm test` 340 项，339 通过、1 跳过；含新增 `test/inbox-answer.test.js` 与 operator 控制面用例。

## miopiik-dsh 0.3.3

把后台从「只能派发」补到「可观测、可止血」。基于首个真实项目会话（18 小时、18 次派发、11 次超时误报）的账本取证：

- **作业可见面**：新增 `ink_jobs`（`list` / `tail` / `cancel`）；`ink_status` 增加 `jobs` 字段；L3 增加最多两行 `[作业]`（已跑时长、最后动静、能否停止），独立 180 字预算，不被简报预算挤掉。
- **取消**：`ink_jobs cancel` 走宿主 `activation.dispose()`，终态记 `canceled`，任务卡收口；不自动关开环，也不替用户决定回滚。
- **超时两级**：`operatorTimeoutMs`（默认 20 分钟）变成软预算，只记 `overdueAt` 与流水，不再投「超时未回」；新增 `operatorHardTimeoutMs`（默认 40 分钟，YAML 可配）才投阻塞问句并给出取消建议。超时后晚到的结果标 `lateAfterTimeout`，同开环的超时问句显式标 `supersededBy: late-result`。
- **可见层说真话**：跨夜常驻时补写 `hard-break`，L3 能带出盘外素材；简报 `progress` 跳过招呼语取有信息量的段落；L3 天号改为 `MM-DD`。
- **章程**：新增改动分级（旋钮级改动自己改，不派 Operator）、派发前查重与写范围声明、禁止无 jobs 证据断言后台空闲、长跑默认静默、多 job 并行先列分工等规则。

验证：`npm test` 全绿；`npm run check`、`npm run build:check`、`npm run icon:check`。

## miopiik-dsh 0.3.2

适配 DSH 0.3.0-rc.1 的宿主服务面调整，并在 0.2.2-rc.1 与 0.3.0-rc.1 上实机验证。DSH 0.3.0-rc.1 为验证基线。Agent 不依赖 `miopiik-iui`。

- `host/compat.js` 用能力探测兼容两代宿主：`agents.roots()` 与 Session `delegationDepth`、`SubagentRuntime.list()` 与 `getProvider()`、`startActivation` 的包装与扁平入参、`subagentModelSelection.current()` 与 `allowedRoutes()`、`TeamService.tryMembership()` 与 `isEnabled()`。
- 客户端半边无需改动：0.3.x 的 React 与 UI primitives 改由插件包提供，本插件的 module 依赖照常解析；会话视图页签、鱼骨/所见/流水、右栏 Ink 页签、插件页配置实测正常，控制台零报错。

## miopiik-dsh 0.3.1

试做与只读核验共用 Operator 派发流程，分别保留各自的契约和权限。简化契约校验与活跃开环排序。

中英文 README 和实现文档集中说明安装、配置和协作边界。DSH 0.2.1-rc.5 为验证基线。Agent 不依赖 `miopiik-iui`。

## miopiik-dsh 0.3.0

Ink 从对话中整理分支与试做，在满足引用和范围校验时可派发只读核验。Mind 继续对话，Operator 的结果通过 Ink 回流。鱼骨、所见和流水显示分支、上下文和任务动作。

DSH 0.2.1-rc.5 为验证基线。Agent 不依赖 `miopiik-iui`。

## miopiik-dsh 0.2.1 — stable

**状态**：stable（可独立打包与安装）。本版为 DSH 新版兼容更新，功能与界面不变。

- **兼容 DSH 0.3.0-rc.1**：宿主在 0.3.x 调整了子智能体与团队服务面，插件补上能力探测兼容层（`host/compat.js`），同一份产物在 0.2.x / 0.3.x 都能装：
  - 顶层会话判断：0.2.x 用 `agents.roots()`，0.3.x 改用 Session 的 `delegationDepth`（子 agent 仍拿不到 Ink 工具面）；
  - 派发：0.3.x 的 `SubagentRuntime` 没有 `list()` 且 `startActivation` 改为扁平字段，兼容层改用 `getProvider()` 探测并组装两代入参；
  - 子智能体模型白名单：0.3.x 的 `subagentModelSelection` 用 `allowedRoutes()` 取代 `current()`，关闭语义与报错保持一致；
  - 任务板会籍：0.3.x 的 `agentTeams` 用 `isEnabled()` 取代 `tryMembership()`，无会籍时仍静默跳过。
- **客户端无需改动**：Web 客户端半边在 DSH 0.3.0-rc.1 上实测装载（会话视图页签、鱼骨/所见/流水、右栏 Ink 页签、插件页配置都正常，控制台零报错）；0.3.x 的 React、UI primitives 改为插件包提供，本插件的 module 依赖照常解析。
- **验证**：`npm test` 全部通过（306 项，305 通过、1 项既有跳过）；`npm run check`；`npm run build:check`；`npm run icon:check`；另在 DSH 0.3.0-rc.1 的 headless 与 web profile 上实机装载（工具面、章程、账本、视图均正常）。
- **兼容性**：DSH 0.2.2-rc.1（运行验证）与 0.3.0-rc.1（适配基线，实测）；Node >= 23.6（DSH 0.3.x 随宿主要求 Node >= 24.22.3）；仅 DSH Web（web profile）；不依赖 `miopiik-iui`。

## miopiik-dsh 0.2.0

增加鱼骨、所见与流水的联动视图，改进对话编译、账本、上下文折叠与插件设置。宿主不支持应用已审折叠时，原上下文继续有效。

[历次 GitHub 发布](https://github.com/Chillizu/miopiik/releases)
