import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../index.js'
import { createOperator } from '../host/operator.js'

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function makeEngine(sessionId) {
  const jobs = new Map()
  const delivered = []
  const actions = []
  const drafts = []
  const closedLoops = []
  const loops = []
  const engine = {
    sessionId,
    state: { counters: { job: 0, obs: 0 }, jobs },
    async addLoop(loop) {
      loops.push(loop)
      return { id: `L-${loops.length}`, ...loop }
    },
    async addJob(job) {
      engine.state.counters.job += 1
      jobs.set(job.id, { ...job })
    },
    async updateJob(id, patch) {
      const cur = jobs.get(id)
      if (cur !== undefined) jobs.set(id, { ...cur, ...patch })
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
    async supersedeLoopInbox() {
      return 0
    },
    async closeLoop(id, opts = {}) {
      closedLoops.push({ id, ...opts })
    },
  }
  return { engine, jobs, delivered, actions, drafts, closedLoops, loops }
}

function makeHarness() {
  const listeners = new Map()
  const activations = []
  const pending = new Map()
  const disposed = []
  const sendMessages = []
  const interrupts = []
  const nativeStarts = []
  let msgSeq = 0
  let childSeq = 0

  const subagents = {
    list: () => ['subagent'],
    async startActivation(req) {
      childSeq += 1
      const childId = `child-${childSeq}`
      let resolveResult
      const result = new Promise((resolve) => {
        resolveResult = resolve
      })
      activations.push({ req, childId })
      pending.set(childId, resolveResult)
      return {
        childId,
        result,
        async dispose() {
          disposed.push(childId)
          resolveResult({ stopReason: 'canceled', output: [] })
        },
      }
    },
    async sendMessage(agent, childId, content) {
      sendMessages.push({ agent, childId, content })
      msgSeq += 1
      return `msg-${msgSeq}`
    },
    async interrupt(childId, opts) {
      interrupts.push({ childId, opts })
      return true
    },
  }

  const native = {
    start(spec) {
      const id = `native-${nativeStarts.length + 1}`
      const handle = {
        id,
        output: [],
        append(text) {
          this.output.push(text)
        },
      }
      const hooks = spec.run(handle)
      nativeStarts.push({ id, spec, handle, hooks })
      return id
    },
    wait() {
      return new Promise(() => {})
    },
  }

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
      if (name === 'subagents') return subagents
      if (name === 'jobs') return native
      return undefined
    },
  }

  return { ctx, activations, pending, disposed, sendMessages, interrupts, nativeStarts }
}

test('createOperator 并发两个 engine 都有 J-1：进度、原生作业、纠偏与收尾互不串', async () => {
  const h = makeHarness()
  const a = makeEngine('session-a')
  const b = makeEngine('session-b')
  const agentA = { id: 'agent-a', session: { id: 'session-a' } }
  const agentB = { id: 'agent-b', session: { id: 'session-b' } }
  const operator = createOperator({
    ctx: h.ctx,
    engines: new Map([['session-a', a.engine], ['session-b', b.engine]]),
    config: { operatorStallMs: 60_000, operatorTimeoutMs: 60_000, operatorHardTimeoutMs: 60_000 },
    warn: () => {},
  })
  const runtimeA = operator.jobRuntimeFor(a.engine)
  const runtimeB = operator.jobRuntimeFor(b.engine)
  assert.equal(operator.jobRuntimeFor(a.engine), runtimeA, '同一 Engine 复用同一份能力句柄')

  const [startedA, startedB] = await Promise.all([
    operator.start({ agent: agentA, engine: a.engine, input: { goal: '会话 A 的工作', draft: true } }),
    operator.start({ agent: agentB, engine: b.engine, input: { goal: '会话 B 的工作', draft: true } }),
  ])
  assert.equal(startedA.jobId, 'J-1')
  assert.equal(startedB.jobId, 'J-1')
  const childA = startedA.childId
  const childB = startedB.childId
  assert.notEqual(childA, childB)
  assert.equal(a.jobs.get('J-1')?.childId, childA)
  assert.equal(b.jobs.get('J-1')?.childId, childB)
  assert.equal(operator.engineForChild(childA), a.engine)
  assert.throws(() => operator.engineForChild(childA, { reporting: true }), /草稿/)
  assert.equal(operator.engineForChild(childB), b.engine)
  const listed = operator.list()
  assert.equal(listed.length, 2)
  assert.deepEqual(new Set(listed), new Set(['session-a:J-1', 'session-b:J-1']))

  // 多会话下无作用域入口拒绝猜测，不扫描账本挑第一个。
  assert.throws(() => operator.runtime('J-1'), /拒绝猜测/)
  assert.throws(() => operator.tail('J-1'), /拒绝猜测/)
  await assert.rejects(() => operator.cancel('J-1'), /拒绝猜测/)
  await assert.rejects(() => operator.steer('J-1', '改一下'), /拒绝猜测/)

  h.ctx.emit('session/event', { id: childA }, {
    type: 'tool/call',
    data: { name: 'write', arguments: JSON.stringify({ file_path: 'a.js' }) },
  })
  h.ctx.emit('session/event', { id: childA }, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: 'A 产出' }] } },
  })
  assert.deepEqual(runtimeA.tail('J-1', 10), ['write a.js', 'A 产出'])
  assert.deepEqual(runtimeB.tail('J-1', 10), [])
  assert.equal(runtimeA.inspect('J-1')?.lastFile, 'a.js')
  assert.equal(runtimeB.inspect('J-1')?.lastFile, null)

  const nativeA = h.nativeStarts.find((entry) => entry.spec.owner === 'agent-a')
  const nativeB = h.nativeStarts.find((entry) => entry.spec.owner === 'agent-b')
  assert.ok(nativeA !== undefined && nativeB !== undefined)
  assert.match(nativeA.handle.output.join(''), /write a\.js/u)
  assert.equal(nativeB.handle.output.join(''), '')

  const steerA = await runtimeA.steer('J-1', '只改 A')
  const steerB = await runtimeB.steer('J-1', '只改 B')
  assert.equal(steerA.messageId, 'msg-1')
  assert.equal(steerB.messageId, 'msg-2')
  assert.deepEqual(
    h.sendMessages.map((entry) => [entry.agent, entry.childId]),
    [[agentA, childA], [agentB, childB]],
  )
  assert.equal(a.jobs.get('J-1')?.lastSteer?.message, '只改 A')
  assert.equal(b.jobs.get('J-1')?.lastSteer?.message, '只改 B')

  // 原生作业的取消钩子只停止自己的子会话；B 仍在跑。
  nativeA.hooks.cancel('停 A')
  await wait(30)
  assert.deepEqual(h.disposed, [childA])
  assert.equal(a.jobs.get('J-1')?.state, 'canceled')
  assert.equal(a.jobs.get('J-1')?.cancelReason, '停 A')
  assert.equal(b.jobs.get('J-1')?.state, 'running')
  assert.equal(b.jobs.get('J-1')?.cancelRequested, undefined)
  assert.equal(a.delivered.length, 1)
  assert.equal(b.delivered.length, 0)
  assert.equal(a.drafts.length, 0)
  assert.equal(b.drafts.length, 0)
  assert.equal(a.actions.some((entry) => entry.action === '完成'), false)
  assert.equal((await nativeA.hooks.done).status, 'killed')
  assert.equal(runtimeA.inspect('J-1'), null)
  assert.ok(runtimeB.inspect('J-1') !== null)
  assert.deepEqual(operator.list(), ['session-b:J-1'])

  h.pending.get(childB)({ stopReason: 'completed', output: [{ type: 'text', text: 'B 完成' }] })
  assert.equal((await nativeB.hooks.done).status, 'completed')
  await wait(30)
  assert.equal(a.jobs.get('J-1')?.state, 'canceled')
  assert.equal(b.jobs.get('J-1')?.state, 'done')
  assert.equal(a.drafts.length, 0)
  assert.equal(b.drafts.length, 1)
  assert.ok(b.actions.some((entry) => entry.action === '完成' && entry.target === 'O-J-1'))
  assert.equal(runtimeB.inspect('J-1'), null)
  assert.deepEqual(operator.list(), [])
})

test('真实 index.apply 接线：两个会话各有 J-1，ink_jobs 的 tail/steer/cancel 只作用于本会话', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'miopiik-operator-isolation-'))
  try {
    const handlers = new Map()
    const registered = []
    const agents = []
    const pending = new Map()
    const disposed = []
    const sendMessages = []
    let childSeq = 0

    const subagents = {
      list: () => ['subagent'],
      async startActivation(req) {
        childSeq += 1
        const childId = `child-${childSeq}`
        let resolveResult
        const result = new Promise((resolve) => {
          resolveResult = resolve
        })
        const parentSessionId = String(req.request?.parent?.session?.id ?? '')
        pending.set(parentSessionId, resolveResult)
        return {
          childId,
          result,
          async dispose() {
            disposed.push(childId)
            resolveResult({ stopReason: 'canceled', output: [] })
          },
        }
      },
      async sendMessage(agent, childId, content) {
        sendMessages.push({ agent, childId, content })
        return `msg-${sendMessages.length}`
      },
      async interrupt() {
        return true
      },
    }

    const ctx = {
      inject(_names, callback) {
        callback({ systemPrompt: { section() {}, context() {} }, compaction: null, subagentModelSelection: null })
      },
      on(name, handler) {
        if (!handlers.has(name)) handlers.set(name, [])
        handlers.get(name).push(handler)
      },
      emit(name, ...args) {
        for (const fn of handlers.get(name) ?? []) fn(...args)
      },
      get(name) {
        if (name === 'agents') {
          return {
            list: () => agents,
            roots: () => agents,
            get: (id) => agents.find((entry) => String(entry.session.id) === String(id)),
          }
        }
        if (name === 'workingDirectory') return { get: () => dir }
        if (name === 'subagents') return subagents
        if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) }
        return undefined
      },
      effect(fn) {
        fn()
      },
      logger() {
        return { warn() {} }
      },
      tools: { register(definition) { registered.push(definition) } },
    }

    apply(ctx, {
      stateRoot: '.dsh/miopiik',
      operatorStallMs: 60_000,
      operatorTimeoutMs: 60_000,
      operatorHardTimeoutMs: 60_000,
    })

    const agentA = {
      id: 'agent-a',
      session: { id: 'session-a', header: { cwd: dir } },
      ctx: { tools: { restrict() {} } },
      model: { current: () => ({ provider: 'p', model: 'm' }) },
    }
    const agentB = {
      id: 'agent-b',
      session: { id: 'session-b', header: { cwd: dir } },
      ctx: { tools: { restrict() {} } },
      model: { current: () => ({ provider: 'p', model: 'm' }) },
    }
    agents.push(agentA, agentB)
    ctx.emit('agent/created', { agent: agentA })
    ctx.emit('agent/created', { agent: agentB })

    const dispatch = registered.find((entry) => entry.name === 'ink_dispatch')
    const jobsTool = registered.find((entry) => entry.name === 'ink_jobs')
    const status = registered.find((entry) => entry.name === 'ink_status')
    assert.ok(dispatch !== undefined && jobsTool !== undefined && status !== undefined)

    let ready = false
    for (let i = 0; i < 200 && !ready; i += 1) {
      try {
        await status.execute({}, { agent: agentA })
        await status.execute({}, { agent: agentB })
        ready = true
      } catch {
        await wait(10)
      }
    }
    assert.equal(ready, true, '两个会话的 Ink 运行时都应在等待窗口内就绪')

    const [dispatchA, dispatchB] = await Promise.all([
      dispatch.execute({ goal: '会话 A 的任务', draft: true }, { agent: agentA }),
      dispatch.execute({ goal: '会话 B 的任务', draft: true }, { agent: agentB }),
    ])
    assert.equal(dispatchA.jobId, 'J-1')
    assert.equal(dispatchB.jobId, 'J-1')
    const childA = dispatchA.childId
    const childB = dispatchB.childId
    assert.notEqual(childA, childB)

    ctx.emit('session/event', { id: childA }, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'A 自己的产出' }] } },
    })
    const tailA = await jobsTool.execute({ action: 'tail', id: 'J-1' }, { agent: agentA })
    const tailB = await jobsTool.execute({ action: 'tail', id: 'J-1' }, { agent: agentB })
    assert.deepEqual(tailA.lines, ['A 自己的产出'])
    assert.deepEqual(tailB.lines, [])

    await jobsTool.execute({ action: 'steer', id: 'J-1', message: '只改 A' }, { agent: agentA })
    assert.equal(sendMessages.length, 1)
    assert.equal(sendMessages[0].childId, childA)
    assert.equal(sendMessages[0].agent, agentA)

    const beforeCancelA = await jobsTool.execute({ action: 'list' }, { agent: agentA })
    const beforeCancelB = await jobsTool.execute({ action: 'list' }, { agent: agentB })
    assert.equal(beforeCancelA.live, 1)
    assert.equal(beforeCancelB.live, 1)
    assert.equal(beforeCancelA.items[0].id, 'J-1')
    assert.equal(beforeCancelB.items[0].id, 'J-1')

    const receipt = await jobsTool.execute({ action: 'cancel', id: 'J-1', reason: '停 A' }, { agent: agentA })
    assert.equal(receipt.canceled, true)
    assert.deepEqual(disposed, [childA])
    await wait(30)
    const afterCancelA = await jobsTool.execute({ action: 'list' }, { agent: agentA })
    const afterCancelB = await jobsTool.execute({ action: 'list' }, { agent: agentB })
    assert.equal(afterCancelA.live, 0)
    assert.equal(afterCancelB.live, 1)
    assert.equal(afterCancelB.items[0].id, 'J-1')

    pending.get('session-b')({
      stopReason: 'completed',
      output: [{ type: 'text', text: 'B 完成' }],
    })
    await wait(40)
    const settledB = await jobsTool.execute({ action: 'list' }, { agent: agentB })
    assert.equal(settledB.live, 0)

    ctx.emit('agent/disposed', { agent: agentA })
    ctx.emit('agent/disposed', { agent: agentB })
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
  }
})

test('只限制 Ink 派出的 Operator 直接传话，不干预同一宿主的 DSH 队友', async () => {
  const h = makeHarness()
  const { engine } = makeEngine('parent')
  const service = h.ctx.get('subagents')
  const created = []
  const original = service.startActivation
  service.startActivation = async req => {
    for (const id of ['ordinary-teammate', req.childId]) {
      h.ctx.emit('agent/created', { agent: { session: { id }, ctx: { tools: {
        restrict: policy => created.push([id, policy]),
      } } } })
    }
    return original(req)
  }
  const op = createOperator({ ctx: h.ctx, engines: new Map([['parent', engine]]), config: {}, warn: () => {} })
  const job = await op.start({ agent: { session: { id: 'parent' } }, engine, input: { goal: '看一下', draft: true } })
  h.pending.get(job.childId)({ stopReason: 'completed', output: [] })
  assert.deepEqual(created, [[h.activations[0].req.childId, { deny: ['send_message'] }]])
})
