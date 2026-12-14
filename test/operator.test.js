import test from 'node:test'
import assert from 'node:assert/strict'

import { assertAllowedOperatorModel, createOperator, resolveOperatorModel, shouldStall } from '../host/operator.js'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))

const MIN = 60 * 1000
const base = { observedSeq: 10, lastSeen: 10, lastProgressAt: 1000, stallMs: 6 * MIN, now: 1000 + 7 * MIN }

test('卡住判定：还在跑、观测没变、超过静默阈值', () => {
  assert.equal(shouldStall({ ...base, job: { state: 'running' } }), true)
})

test('有产出就不算卡住（观测序号变了）', () => {
  assert.equal(shouldStall({ ...base, job: { state: 'running' }, observedSeq: 11 }), false)
})

test('没到阈值不报（避免把慢当成死）', () => {
  assert.equal(shouldStall({ ...base, job: { state: 'running' }, now: 1000 + 2 * MIN }), false)
})

test('任务已结束/超时/不存在都不报', () => {
  for (const state of ['done', 'failed', 'timeout', 'stalled']) {
    assert.equal(shouldStall({ ...base, job: { state } }), false, state)
  }
  assert.equal(shouldStall({ ...base, job: undefined }), false)
})

// ── 结构守卫：派发路径的核心部件曾被一次粗糙替换整块删掉，静默坏了很久 ──
const source = readFileSync(join(here, '..', 'host', 'operator.js'), 'utf8')

test('派发路径的守夜与子会话映射不能被误删', () => {
  assert.match(source, /childEngines\.set\(/, '必须登记子会话 → Ink 运行时的映射，否则 ink_report 找不到')
  assert.match(source, /const stallTimer = setInterval\(/, '无进展守夜必须有定时器')
  assert.match(source, /const timer = setTimeout\(/, '超时看门狗必须有定时器')
  assert.match(source, /attachJobToBranch\(/, '任务要挂到分支上')
})

test('收尾里用到的定时器名字必须在本文件内声明（catch 首行就抛过的坑）', () => {
  assert.match(source, /let stallTimer|const stallTimer =/, 'stallTimer 必须声明')
  assert.match(source, /const timer = setTimeout|let timer/, 'timer 必须声明')
})

test('任务板开卡失败不能阻断派发，且归属在中间层模块', () => {
  assert.match(source, /任务板开卡失败（不影响派发）/, '开卡要包在 try/catch 里')
  assert.match(source, /from '\.\/taskboard\.js'/, 'operator 应使用中间层的任务板模块')
})

test('「做了很多事却没有分支承载」归 Ink 管理，不塞进 L3', () => {
  const engineSource = readFileSync(join(here, '..', 'host', 'engine.js'), 'utf8')
  assert.match(engineSource, /this\.lastWorkload = \{ turn, toolCount, coveredByBranch \}/, '要记录上一轮的工具强度')
  assert.doesNotMatch(engineSource, /没有分支承载它——如果这已经是一条要推进的线/, '这条事实留在后台，不再写进 L3')
  assert.match(engineSource, /renderL3/, 'L3 由三段渲染入口负责')
})

test('resolveOperatorModel：支持 provider/model 简写、显式 provider+model、config 默认值与空回退', () => {
  assert.deepEqual(resolveOperatorModel({ model: 'opencode-go/glm-5.3' }), {
    provider: 'opencode-go',
    model: 'glm-5.3',
  })
  assert.deepEqual(resolveOperatorModel({ provider: 'opencode-go', model: 'glm-5.3' }), {
    provider: 'opencode-go',
    model: 'glm-5.3',
  })
  assert.deepEqual(resolveOperatorModel({ model: 'glm-5.3' }), {
    provider: 'opencode-go',
    model: 'glm-5.3',
  })
  assert.deepEqual(
    resolveOperatorModel({}, { operatorModel: { provider: 'opencode-go', model: 'glm-5.3' } }),
    { provider: 'opencode-go', model: 'glm-5.3' },
  )
  assert.equal(resolveOperatorModel({}), null)
})

function makeMockHarness({ stallMs = 60, timeoutMs = 5000, hardTimeoutMs, config = {}, services = {}, failStart = null } = {}) {
  const listeners = new Map()
  const activations = []
  const actions = []
  const drafts = []
  const disposed = []
  const superseded = []
  let resolveActivation
  const resultPromise = new Promise((resolve) => {
    resolveActivation = resolve
  })

  const ctx = {
    on(event, fn) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
      return () => {}
    },
    emit(event, ...args) {
      for (const fn of listeners.get(event) ?? []) fn(...args)
    },
    get(name) {
      if (name === 'subagents') {
        return {
          list: () => ['subagent'],
          async startActivation(req) {
            activations.push(req)
            if (failStart !== null) throw new Error(failStart)
            return {
              childId: 'child-session-1',
              result: resultPromise,
              // 真实宿主里 dispose 会打断子会话并让 result 落定；这里同形模拟。
              async dispose() {
                disposed.push('child-session-1')
                resolveActivation({ stopReason: 'canceled', output: [] })
              },
            }
          },
        }
      }
      return undefined
    },
  }

  const jobs = new Map()
  const delivered = []
  const closedLoops = []
  const engine = {
    state: {
      counters: { job: 0, obs: 0 },
      jobs,
    },
    async addLoop(loop) {
      return { id: 'L-1', ...loop }
    },
    async addJob(job) {
      this.state.counters.job += 1
      jobs.set(job.id, { ...job })
    },
    async updateJob(id, patch) {
      const cur = jobs.get(id)
      if (cur) jobs.set(id, { ...cur, ...patch })
    },
    async attachJobToBranch() {},
    async deliverNote(note, opts) {
      delivered.push({ note, opts })
    },
    async addDraft(entry) {
      drafts.push(entry)
    },
    async recordAction(entry) {
      actions.push(entry)
    },
    async supersedeLoopInbox(loopId, by) {
      superseded.push([loopId, by])
      return 0
    },
    async closeLoop(id, opts = {}) {
      closedLoops.push({ id, ...opts })
    },
  }

  const operator = createOperator({
    ctx,
    engines: new Map([['parent-session-1', engine]]),
    config: {
      operatorStallMs: stallMs,
      operatorTimeoutMs: timeoutMs,
      ...(hardTimeoutMs === undefined ? {} : { operatorHardTimeoutMs: hardTimeoutMs }),
      ...config,
    },
    warn: () => {},
    services,
  })

  return {
    ctx,
    engine,
    operator,
    activations,
    jobs,
    delivered,
    closedLoops,
    actions,
    drafts,
    disposed,
    superseded,
    resolveActivation,
  }
}

test('createOperator：传入 model 时向 startActivation 注入 request.agentOptions 并记录 job.model', async () => {
  const { engine, operator, activations, jobs, resolveActivation } = makeMockHarness({
    stallMs: 60_000,
  })
  await operator.start({
    agent: { session: { id: 'parent-session-1' } },
    engine,
    input: {
      goal: '验证模型路由透传',
      draft: true,
      model: 'opencode-go/glm-5.3',
    },
  })
  assert.equal(activations.length, 1)
  assert.deepEqual(activations[0].request.agentOptions, {
    provider: 'opencode-go',
    model: 'glm-5.3',
  })
  assert.equal(jobs.get('J-1')?.model, 'opencode-go/glm-5.3')
  resolveActivation({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] })
})

test('createOperator 无进展守夜：父会话活跃不会掩盖卡住的子会话，子会话事件会推进观测计数', async () => {
  // 1) 父会话持续活跃，但子会话完全无事件 -> 应当判定 stalled
  const h1 = makeMockHarness({ stallMs: 60, timeoutMs: 2000 })
  await h1.operator.start({
    agent: { session: { id: 'parent-session-1' } },
    engine: h1.engine,
    input: { goal: '测试子会话卡死', draft: true },
  })
  // 模拟父会话不断聊天/推进 obs
  const parentTicker = setInterval(() => {
    h1.engine.state.counters.obs += 1
    h1.ctx.emit('session/event', { id: 'parent-session-1' }, { type: 'turn/end' })
  }, 15)

  await new Promise((r) => setTimeout(r, 140))
  clearInterval(parentTicker)
  assert.equal(h1.jobs.get('J-1')?.state, 'stalled', '父会话活跃不应阻止卡死的子会话被判定为 stalled')
  assert.equal(h1.delivered.length, 1)
  h1.resolveActivation({ stopReason: 'completed', output: [] })

  // 2) 子会话持续发出 session/event -> 不应被判定为 stalled
  const h2 = makeMockHarness({ stallMs: 80, timeoutMs: 2000 })
  await h2.operator.start({
    agent: { session: { id: 'parent-session-1' } },
    engine: h2.engine,
    input: { goal: '测试子会话正常推进', draft: true },
  })
  const childTicker = setInterval(() => {
    h2.ctx.emit('session/event', { id: 'child-session-1' }, { type: 'tool/result' })
  }, 20)

  await new Promise((r) => setTimeout(r, 140))
  clearInterval(childTicker)
  assert.equal(h2.jobs.get('J-1')?.state, 'running', '子会话有事件推进时应保持 running')
  assert.equal(h2.delivered.length, 0)
  h2.resolveActivation({ stopReason: 'completed', output: [] })
})

test('assertAllowedOperatorModel 与 createOperator：遵循 DSH subagentModelSelection 白名单', async () => {
  const servicesEnabled = {
    subagentModelSelection: {
      current: () => ({
        enabled: true,
        allowedModels: [{ provider: 'opencode-go', model: 'glm-5.3' }],
      }),
    },
  }

  // 1) 在白名单内 -> 放行
  const hAllowed = makeMockHarness({ stallMs: 60_000, services: servicesEnabled })
  await hAllowed.operator.start({
    agent: { session: { id: 'parent-session-1' } },
    engine: hAllowed.engine,
    input: { goal: '白名单模型允许派发', draft: true, model: 'opencode-go/glm-5.3' },
  })
  assert.equal(hAllowed.jobs.size, 1)
  hAllowed.resolveActivation({ stopReason: 'completed', output: [] })

  // 2) 不在白名单内 -> 抛错且不落脏 job
  const hBlocked = makeMockHarness({ stallMs: 60_000, services: servicesEnabled })
  await assert.rejects(
    () =>
      hBlocked.operator.start({
        agent: { session: { id: 'parent-session-1' } },
        engine: hBlocked.engine,
        input: { goal: '非白名单模型应拒绝', draft: true, model: 'opencode-go/not-in-whitelist' },
      }),
    /不在 DSH 子智能体模型白名单/,
  )
  assert.equal(hBlocked.jobs.size, 0, '被白名单拦截时不应该在账本中留下脏 job')

  // 3) enabled: false 时禁止显式指定异构模型，但允许与父会话同路由或省略 model
  const servicesDisabled = {
    subagentModelSelection: {
      current: () => ({
        enabled: false,
        allowedModels: [{ provider: 'opencode-go', model: 'glm-5.3' }],
      }),
    },
  }
  const hDisabled = makeMockHarness({ stallMs: 60_000, services: servicesDisabled })
  await assert.rejects(
    () =>
      hDisabled.operator.start({
        agent: { session: { id: 'parent-session-1' }, options: { provider: 'anthropic', model: 'claude' } },
        engine: hDisabled.engine,
        input: { goal: '未启用子模型选择时拒绝异构模型', draft: true, model: 'opencode-go/glm-5.3' },
      }),
    /模型选择未启用/,
  )
  assert.equal(hDisabled.jobs.size, 0)

  // 父会话本身就是 opencode-go/glm-5.3 时放行
  assert.doesNotThrow(() =>
    assertAllowedOperatorModel({
      agentOptions: { provider: 'opencode-go', model: 'glm-5.3' },
      agent: { options: { provider: 'opencode-go', model: 'glm-5.3' } },
      services: servicesDisabled,
    }),
  )
})


test('Ink 试做生产入口：turn/end 后经 engine.queue 走 dispatchDueTrials', () => {
  const source = readFileSync(join(here, '..', 'index.js'), 'utf8')
  assert.match(source, /dispatchDueTrials/)
  assert.match(source, /event\?\.type === 'turn\/end'/)
  assert.match(source, /engine\.queue/)
  assert.match(source, /isRootSession\(agent\)/)
})

test('MIO-35：startActivation 失败时 job 记失败且 pending-dispatch 开环一起收尾', async () => {
  const h = makeMockHarness({ stallMs: 60_000, failStart: 'subagents 不可用' })
  await assert.rejects(
    () =>
      h.operator.start({
        agent: { session: { id: 'parent-session-1' } },
        engine: h.engine,
        input: {
          goal: '启动失败也要收尾',
          deliverables: '无',
          acceptance: '无',
          acceptanceSample: '无',
          boundary: '无',
          budget: '1 分钟',
        },
      }),
    /subagents 不可用/,
  )
  const job = h.jobs.get('J-1')
  assert.equal(job?.state, 'failed')
  assert.equal(job?.stopReason, 'start-failed')
  assert.deepEqual(h.closedLoops, [{ id: 'L-1', reason: 'dispatch:start-failed', by: 'ink' }])
})

test('MIO-35：硬超时后状态、备注与提示一致；文案要告诉 Mind 可以 cancel 停住', async () => {
  const h = makeMockHarness({ stallMs: 60_000, timeoutMs: 60_000, hardTimeoutMs: 40 })
  await startWith(h, { goal: '超时任务', ...CONTRACT })
  await new Promise((resolve) => setTimeout(resolve, 80))
  const job = h.jobs.get('J-1')
  assert.equal(job?.state, 'timeout')
  assert.ok(Number.isFinite(job?.endedAt))
  assert.ok(Number.isFinite(job?.timeoutAt))
  assert.equal(h.delivered.length, 1)
  const note = h.delivered[0].note
  assert.match(note.claim, /超时仍在跑/)
  assert.match(note.claim, /预算 1 分钟/)
  assert.match(note.question, /停掉它/)
  assert.match(note.detail, /ink_jobs cancel J-1/)
  assert.equal(h.delivered[0].opts?.blocking, true)
  h.resolveActivation({ stopReason: 'completed', output: [] })
})

test('MIO-67：alpha.4 的非 completed diagnostic 随任务终态落账', async () => {
  const h = makeMockHarness({ stallMs: 60_000 })
  await h.operator.start({
    agent: { session: { id: 'parent-session-1' } },
    engine: h.engine,
    input: { goal: '失败原因要可查', draft: true },
  })
  h.resolveActivation({
    stopReason: 'error',
    output: [{ type: 'text', text: '部分产出' }],
    diagnostic: 'provider 请求失败：502',
  })
  await new Promise((resolve) => setTimeout(resolve, 60))
  const job = h.jobs.get('J-1')
  assert.equal(job?.state, 'failed')
  assert.equal(job?.stopReason, 'error')
  assert.equal(job?.diagnostic, 'provider 请求失败：502')
})

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

const CONTRACT = Object.freeze({
  deliverables: '无',
  acceptance: '无',
  acceptanceSample: '无',
  boundary: '无',
  budget: '1 分钟',
})

function startWith(h, input) {
  return h.operator.start({ agent: { session: { id: 'parent-session-1' } }, engine: h.engine, input })
}

test('两级超时：软预算只记 overdueAt 与「超预算」动作，不投递、不改状态', async () => {
  const h = makeMockHarness({ stallMs: 60_000, timeoutMs: 20, hardTimeoutMs: 60_000 })
  await startWith(h, { goal: '软预算任务', draft: true })
  await wait(60)
  const job = h.jobs.get('J-1')
  assert.equal(job?.state, 'running', '软预算不应该改任务状态')
  assert.ok(Number.isFinite(job?.overdueAt), '软预算要记 overdueAt')
  assert.equal(h.delivered.length, 0, '软预算不打扰用户：一条 note 都不投')
  assert.ok(h.actions.some((entry) => entry.action === '超预算'), '软预算要在动作账本留痕')
  h.resolveActivation({ stopReason: 'completed', output: [] })
  // 注：软/硬预算值不写进 job 记录——账本形状保持与 0.3.2 逐字节一致（dispatch-facts 有守卫）。
})

test('硬超时才投阻塞预览，文案写明可用 ink_jobs cancel 停住', async () => {
  const h = makeMockHarness({ stallMs: 60_000, timeoutMs: 60_000, hardTimeoutMs: 20 })
  await startWith(h, { goal: '硬超时任务', draft: true })
  await wait(60)
  const job = h.jobs.get('J-1')
  assert.equal(job?.state, 'timeout')
  assert.ok(Number.isFinite(job?.timeoutAt), '硬超时要记 timeoutAt，settle 时据此判晚到')
  assert.equal(h.delivered.length, 1)
  const note = h.delivered[0].note
  assert.equal(note.kind, 'preview')
  assert.match(note.claim, /超时仍在跑/)
  assert.match(note.question, /停掉它/)
  assert.match(note.detail, /ink_jobs cancel/)
  assert.equal(h.delivered[0].opts?.blocking, true, '硬超时必须阻塞上报')
  h.resolveActivation({ stopReason: 'completed', output: [] })
})

test('cancel：停住子会话、落 canceled、只投非阻塞预览，跳过编译与草稿', async () => {
  const h = makeMockHarness({ stallMs: 60_000, timeoutMs: 60_000, hardTimeoutMs: 60_000 })
  await startWith(h, { goal: '要取消的任务', draft: true })
  const receipt = await h.operator.cancel('J-1', { reason: '用户要求停' })
  assert.equal(receipt.canceled, true)
  assert.equal(receipt.disposed, true)
  assert.deepEqual(h.disposed, ['child-session-1'], 'cancel 必须释放子会话')
  await wait(20)
  const job = h.jobs.get('J-1')
  assert.equal(job?.state, 'canceled')
  assert.equal(job?.cancelRequested, true)
  assert.equal(h.delivered.length, 1)
  assert.equal(h.delivered[0].note.kind, 'preview')
  assert.match(h.delivered[0].note.claim, /已停住/)
  assert.notEqual(h.delivered[0].opts?.blocking, true, '取消是知会，不是新的待决问题')
  assert.equal(h.drafts.length, 0, '取消不写草稿')
  assert.ok(h.actions.some((entry) => entry.action === '取消'))
  assert.equal(
    h.actions.some((entry) => entry.action === '完成' || entry.action === '失败'),
    false,
    '取消分支不能走编译/完成路径',
  )
})

test('tail/runtime：抓 tool/call 与 tool/result、助手消息首行，环形缓冲 40 行/最近文件', async () => {
  const h = makeMockHarness({ stallMs: 60_000, timeoutMs: 60_000, hardTimeoutMs: 60_000 })
  await startWith(h, { goal: '看输出', draft: true })
  const child = { id: 'child-session-1' }
  h.ctx.emit('session/event', child, {
    type: 'tool/call',
    data: { name: 'write', arguments: JSON.stringify({ file_path: 'src/a.js' }) },
  })
  h.ctx.emit('session/event', child, {
    type: 'tool/result',
    data: { message: { content: [{ type: 'text', text: '写入成功\n第二行' }], source: { toolName: 'write' } } },
  })
  h.ctx.emit('session/event', child, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '结果：改了 a.js\n补充说明' }] } },
  })
  const runtime = h.operator.runtime('J-1')
  assert.equal(runtime.jobId, 'J-1')
  assert.equal(runtime.childId, 'child-session-1')
  assert.ok(Number.isFinite(runtime.lastActivityAt))
  assert.equal(runtime.lastLogLine, '结果：改了 a.js', '进度行只取首行')
  assert.equal(runtime.lastFile, 'src/a.js')
  assert.deepEqual(runtime.tail.slice(0, 3), ['write src/a.js', '写入成功', '结果：改了 a.js'])
  assert.deepEqual(h.operator.tail('J-1', 2), ['写入成功', '结果：改了 a.js'])
  assert.deepEqual(h.operator.tail('J-404'), [])
  for (let index = 0; index < 45; index += 1) {
    h.ctx.emit('session/event', child, {
      type: 'tool/call',
      data: { name: 'read', arguments: { path: `f${index}.js` } },
    })
  }
  assert.equal(h.operator.runtime('J-1').tail.length, 40, '环形缓冲最多 40 行')
  h.ctx.emit('session/event', child, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: 'x'.repeat(500) }] } },
  })
  assert.equal(h.operator.runtime('J-1').lastLogLine.length, 200, '单行最多 200 字')
  h.resolveActivation({ stopReason: 'completed', output: [] })
})

test('晚到结果：超时后返回的结果补 lateAfterTimeout、收口旧问句并记「晚到」', async () => {
  const h = makeMockHarness({ stallMs: 60_000, timeoutMs: 60_000, hardTimeoutMs: 20 })
  await startWith(h, { goal: '晚到任务', ...CONTRACT })
  await wait(60)
  assert.equal(h.jobs.get('J-1')?.state, 'timeout')
  h.resolveActivation({ stopReason: 'completed', output: [{ type: 'text', text: '晚到的产出' }] })
  await wait(30)
  const job = h.jobs.get('J-1')
  assert.equal(job?.state, 'done')
  assert.equal(job?.lateAfterTimeout, true)
  assert.ok(h.actions.some((entry) => entry.action === '晚到'), '晚到要单独留痕')
  assert.deepEqual(h.superseded, [['L-1', 'late-result']], '超时问句要显式标 superseded')
  assert.equal(h.delivered.length, 2, '阻塞超时预览 + 晚到结果预览')
  assert.notEqual(h.delivered[1].opts?.blocking, true, '晚到结果是预览，不再阻塞')
})
