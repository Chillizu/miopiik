import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openStore } from '../host/store.js'
import { Engine } from '../host/engine.js'
import { createOperator } from '../host/operator.js'
import { handoffConflict, renderHandoffSlice } from '../host/handoff.js'

const CONTRACT = {
  goal: '验证派发依据冻结与复核',
  deliverables: '一份有依据的结论',
  acceptance: '依据失效时不冒充结论',
  acceptanceSample: '正常交回或标待复核',
  boundary: '不改已有测试与引擎',
  budget: '10 分钟',
}

const waitFor = async (predicate, { attempts = 200, delay = 5 } = {}) => {
  for (let index = 0; index < attempts; index += 1) {
    if (await predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, delay))
  }
  return false
}

const promptTextOf = (activation) => {
  const prompt = activation?.request?.prompt ?? activation?.prompt
  return Array.isArray(prompt) ? prompt.map((block) => block?.text ?? '').join('\n') : String(prompt ?? '')
}

async function fixture({ llm = null } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'miopiik-handoff-'))
  const store = await openStore(dir, 'session-1')
  const engine = new Engine({ store, sessionId: 'session-1', config: {} })
  const activations = []
  const pending = []
  const sent = []
  const childAgents = new Map()
  const created = []
  const subagents = {
    list: () => ['subagent'],
    async sendMessage(sender, targetId, content, options) {
      sent.push({ sender, targetId, content, options })
      return `message-${sent.length}`
    },
    async interrupt() {
      return true
    },
    async startActivation(request) {
      activations.push(request)
      const childId = request?.childId ?? `child-${activations.length}`
      let resolveResult
      const result = new Promise((resolve) => { resolveResult = resolve })
      pending.push({ childId, resolve: resolveResult })
      const child = { session: { id: childId }, ctx: { tools: { restrict() {}, guard() {} } } }
      childAgents.set(childId, child)
      for (const handler of created) handler({ agent: child })
      return {
        childId,
        result,
        async dispose() { resolveResult({ stopReason: 'canceled', output: [] }) },
      }
    },
  }
  const hostCtx = {
    on(name, handler) {
      if (name === 'agent/created') created.push(handler)
      return () => {}
    },
    get(name) {
      if (name === 'subagents') return subagents
      if (name === 'llm') return llm ?? undefined
      if (name === 'agents') {
        return { get: (id) => (String(id) === 'session-1' ? { session: { id: 'session-1' } } : childAgents.get(String(id))) }
      }
      return undefined
    },
  }
  engine.ctx = hostCtx
  const operator = createOperator({
    ctx: hostCtx,
    engines: new Map([['session-1', engine]]),
    config: { operatorStallMs: 60_000, operatorTimeoutMs: 60_000, inkModel: llm === null ? undefined : { provider: 'p', model: 'm' } },
    warn: () => {},
  })
  const exec = { agent: { session: { id: 'session-1', header: { cwd: dir } } } }
  return {
    dir,
    store,
    engine,
    operator,
    exec,
    activations,
    sent,
    resolve(index, value) {
      pending[index]?.resolve(value)
    },
    async cleanup() {
      await engine.queue.catch(() => undefined)
      await new Promise((resolve) => setTimeout(resolve, 20))
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    },
  }
}

test('handoffConflict：关闭分支、研究修订变化、事实失效、派发后纠偏都会失效；无关聊天不影响；兼容旧记录', () => {
  const state = {
    branches: new Map([['B-1', { id: 'B-1', status: 'open', inquiry: { revision: 2 }, inspection: { inquiryRevision: 2 } }]]),
    facts: new Map([['F-1', { id: 'F-1', claim: '有效事实', stale: false }]]),
    observations: [],
  }
  const job = {
    id: 'J-1',
    branchId: 'B-1',
    handoff: { branchId: 'B-1', inquiryRevision: 2, factIds: ['F-1'], at: 1_000 },
    startedAt: 1_000,
    facts: ['F-1'],
  }
  assert.equal(handoffConflict(state, job), null, '依据完整时没有冲突')
  assert.equal(handoffConflict(state, { ...job, lastSteer: { message: '旧纠偏', at: 900 } }), null, '派发前的纠偏不算')

  const withChat = { ...state, observations: [{ seq: 1, kind: 'user', text: '无关聊天' }] }
  assert.equal(handoffConflict(withChat, job), null, '无关聊天不能让工作失效')

  assert.match(handoffConflict(state, { ...job, lastSteer: { message: '改方向', at: 1_000 } }), /纠偏/u)
  assert.match(
    handoffConflict({ ...state, facts: new Map([['F-1', { id: 'F-1', claim: '有效事实', stale: true }]]) }, job),
    /F-1.*失效/u,
  )
  assert.match(
    handoffConflict({ ...state, branches: new Map([['B-1', { ...state.branches.get('B-1'), status: 'merged' }]]) }, job),
    /B-1.*关闭/u,
  )
  assert.match(
    handoffConflict(
      { ...state, branches: new Map([['B-1', { ...state.branches.get('B-1'), inquiry: { revision: 3 } }]]) },
      job,
    ),
    /研究修订/u,
  )

  const legacy = { id: 'J-9', branchId: 'B-1', facts: ['F-1'], startedAt: 1_000 }
  assert.equal(handoffConflict(state, legacy), null, '旧记录没有 handoff 时仍可判断')
  assert.match(handoffConflict(state, { ...legacy, lastSteer: { message: '改方向', at: 1_050 } }), /纠偏/u)
  assert.match(
    handoffConflict({ ...state, branches: new Map([['B-1', { ...state.branches.get('B-1'), status: 'abandoned' }]]) }, legacy),
    /B-1.*关闭/u,
  )
})

test('派发冻结 job.handoff 并同笔持久化；prompt 使用派发上下文，引用只是背景、提及材料不冒充授权', async () => {
  const ctx = await fixture()
  try {
    ctx.engine.observe({
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '先按 F-1 做，只参考 mentioned.md。' }] },
    })
    await ctx.engine.queue
    const fact = await ctx.engine.addFact({
      claim: '中间层叫 Ink',
      provenance: ['U-1'],
      source: 'user',
      conf: 'high',
    })
    const branch = await ctx.engine.openBranch({
      label: '交接冻结',
      summary: '验证派发时上下文',
      premise: '用户要按 F-1 验证',
      quotes: ['先按 F-1 做，只参考 mentioned.md。'],
      facts: [fact.id],
    })
    await ctx.engine.applyInquiry({
      branch: branch.id,
      question: 'F-1 是否仍是当前前提',
      decisionImpact: '决定是否继续验证',
      refs: ['U-1'],
      materials: ['mentioned.md'],
    })

    const started = await ctx.operator.start({
      agent: ctx.exec.agent,
      engine: ctx.engine,
      input: CONTRACT,
      branchId: branch.id,
      facts: [fact.id],
      mode: 'inspection',
    })
    const job = ctx.engine.state.jobs.get(started.jobId)
    assert.equal(job.handoff.branchId, branch.id)
    assert.equal(job.handoff.inquiryRevision, 1)
    assert.deepEqual(job.handoff.userRefs, ['U-1'])
    assert.deepEqual(job.handoff.factIds, [fact.id])
    assert.equal(job.handoff.premise, '用户要按 F-1 验证')
    assert.equal(job.handoff.goal, CONTRACT.goal)
    assert.equal(job.handoff.boundary, CONTRACT.boundary)

    const jsonl = await readFile(join(ctx.dir, 'jobs.jsonl'), 'utf8')
    assert.match(jsonl, /"handoff":/u, 'handoff 与合同同笔写入 job 记录')
    const reopened = await openStore(ctx.dir, 'session-1')
    assert.deepEqual(reopened.state.jobs.get(started.jobId).handoff, job.handoff, '跨回放保留冻结依据')

    const prompt = promptTextOf(ctx.activations[0])
    assert.match(prompt, /分支 B-1/u)
    assert.match(prompt, /用户要按 F-1 验证/u)
    assert.match(prompt, /\[U-1\][^\n]*先按 F-1 做/u)
    assert.match(prompt, /仅作背景，不是授权/u)
    assert.match(prompt, /中间层叫 Ink/u)
    assert.match(prompt, /mentioned\.md/u)
    assert.match(prompt, /不表示已授权/u)
    assert.doesNotMatch(prompt, /已授权材料：mentioned\.md/u)

    // 派发后即使分支记录继续变化，冻结的 handoff 与旧切片也不变。
    await ctx.engine.updateBranchContext(branch.id, { premise: '后来改写的新前提' })
    assert.equal(ctx.engine.state.jobs.get(started.jobId).handoff.premise, '用户要按 F-1 验证')
    const oldSlice = renderHandoffSlice(ctx.engine.state, job.handoff)
    assert.match(oldSlice, /用户要按 F-1 验证/u)
    assert.doesNotMatch(oldSlice, /后来改写的新前提/u)

    // 失效事实不会被渲染成「已定/有效」。
    await ctx.engine.invalidateFact(fact.id, '后来失效')
    const afterStale = renderHandoffSlice(ctx.engine.state, job.handoff)
    assert.doesNotMatch(afterStale, /中间层叫 Ink/u)
    assert.match(afterStale, /已失效或不可用的事实/u)

    ctx.resolve(0, { stopReason: 'completed', output: [{ type: 'text', text: '核验产出' }] })
    await waitFor(() => ctx.engine.state.jobs.get(started.jobId)?.reviewRequired !== undefined)
  } finally {
    await ctx.cleanup()
  }
})

test('同一 job 派发后被 steer 改口：保留终态与原结果，标 reviewRequired，不写研究判断也不冒充结论', async () => {
  const ctx = await fixture()
  try {
    ctx.engine.observe({
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '先按原方向做。' }] },
    })
    await ctx.engine.queue
    const fact = await ctx.engine.addFact({ claim: '原方向前提', provenance: ['U-1'], source: 'user' })
    const branch = await ctx.engine.openBranch({ label: '纠偏复核', summary: '看是否遵循纠偏', facts: [fact.id] })
    const started = await ctx.operator.start({
      agent: ctx.exec.agent,
      engine: ctx.engine,
      input: CONTRACT,
      branchId: branch.id,
      facts: [fact.id],
    })
    await ctx.operator.steer(started.jobId, '改成只看第二部分，不要碰第一部分')
    ctx.resolve(0, {
      stopReason: 'completed',
      output: [{ type: 'text', text: '按旧方向完成：第一部分也改了。' }],
    })
    const settled = await waitFor(() =>
      ctx.engine.state.jobs.get(started.jobId)?.reviewRequired !== undefined &&
      ctx.engine.state.notes.some((entry) => entry.why === 'operator:handoff-conflict' && entry.refs.includes(started.jobId)))
    assert.equal(settled, true)
    const job = ctx.engine.state.jobs.get(started.jobId)
    assert.equal(job.state, 'done', '真实终态保留')
    assert.ok(Number.isFinite(job.endedAt))
    assert.match(job.reviewRequired.reason, /纠偏/u)
    assert.ok(Number.isFinite(job.reviewRequired.at))
    assert.equal(typeof job.reviewRequired.detailRef, 'string')
    assert.match(await ctx.engine.readDetailText(job.reviewRequired.detailRef), /按旧方向完成/u)

    assert.equal(ctx.engine.state.branches.get(branch.id).judgment, null)
    assert.equal(ctx.engine.state.facts.size, 1, '不污染事实')
    assert.ok(ctx.engine.state.inkTail.some((entry) => entry.kind === 'action' && entry.text.includes('待复核')), '留可追溯动作')
    const reviewNote = ctx.engine.state.notes.find((note) => note.why === 'operator:handoff-conflict')
    assert.ok(reviewNote !== undefined, '不静默丢结果')
    assert.equal(reviewNote.kind, 'preview')
    assert.match(reviewNote.claim, /待复核/u)
    assert.equal(reviewNote.newConclusion, false)
    assert.equal(reviewNote.branch, null, '不挂到当前分支当结论')
  } finally {
    await ctx.cleanup()
  }
})

test('依据仍有效时结果照常交回：无 reviewRequired，走正常预览路径', async () => {
  const ctx = await fixture()
  try {
    ctx.engine.observe({
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '正常做完它。' }] },
    })
    await ctx.engine.queue
    const fact = await ctx.engine.addFact({ claim: '仍然成立的事实', provenance: ['U-1'], source: 'user' })
    const branch = await ctx.engine.openBranch({ label: '正常路径', summary: '有效依据', facts: [fact.id] })
    const started = await ctx.operator.start({
      agent: ctx.exec.agent,
      engine: ctx.engine,
      input: CONTRACT,
      branchId: branch.id,
      facts: [fact.id],
    })
    ctx.resolve(0, { stopReason: 'completed', output: [{ type: 'text', text: '完成：依据仍有效。' }] })
    const done = await waitFor(() => ctx.engine.state.jobs.get(started.jobId)?.state === 'done' &&
      ctx.engine.state.notes.some((note) => (note.refs ?? []).includes(started.jobId)))
    assert.equal(done, true)
    const job = ctx.engine.state.jobs.get(started.jobId)
    assert.equal('reviewRequired' in job, false)
    const note = ctx.engine.state.notes.find((entry) => (entry.refs ?? []).includes(started.jobId))
    assert.notEqual(note.why, 'operator:handoff-conflict')
    assert.match(note.question ?? '', /要不要/u)
    assert.ok(ctx.engine.state.inkTail.some((entry) => entry.kind === 'action' && entry.text.includes('完成')))
  } finally {
    await ctx.cleanup()
  }
})

test('异步 compileResult 返回后复核：编译期间研究修订变化，旧结果进 reviewRequired 且不写回判断', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let streamStartedResolve
  const streamStarted = new Promise((resolve) => { streamStartedResolve = resolve })
  const llm = {
    stream() {
      return (async function* stream() {
        streamStartedResolve()
        await gate
        yield {
          type: 'text-delta',
          text: JSON.stringify({
            kind: 'preview',
            claim: '旧修订结论',
            question: '要不要采用？',
            conf: 'high',
            judgment: {
              prior: '旧判断',
              evidence: '旧证据',
              change: '旧建议变化',
              unknown: '',
              verdict: 'supported',
              refs: ['U-1'],
            },
          }),
        }
      })()
    },
  }
  const ctx = await fixture({ llm })
  try {
    ctx.engine.observe({
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '请核对这个问题。' }] },
    })
    await ctx.engine.queue
    const branch = await ctx.engine.openBranch({ label: '编译中改题', summary: '验证编译后复核' })
    await ctx.engine.applyInquiry({
      branch: branch.id,
      question: '旧问题是什么',
      decisionImpact: '决定旧建议',
      refs: ['U-1'],
    })
    const before = ctx.engine.state.branches.get(branch.id).inquiry.revision
    assert.equal(before, 1)
    const started = await ctx.operator.start({
      agent: ctx.exec.agent,
      engine: ctx.engine,
      input: CONTRACT,
      branchId: branch.id,
      facts: [],
      mode: 'inspection',
    })
    ctx.resolve(0, { stopReason: 'completed', output: [{ type: 'text', text: '旧修订的核验报告' }] })
    await streamStarted
    await ctx.engine.applyInquiry({
      branch: branch.id,
      question: '新问题改了什么',
      decisionImpact: '决定新建议',
      refs: ['U-1'],
    })
    assert.equal(ctx.engine.state.branches.get(branch.id).inquiry.revision, 2)
    release()
    const settled = await waitFor(() =>
      ctx.engine.state.jobs.get(started.jobId)?.reviewRequired !== undefined &&
      ctx.engine.state.notes.some((entry) => entry.why === 'operator:handoff-conflict' && entry.refs.includes(started.jobId)))
    assert.equal(settled, true)
    const job = ctx.engine.state.jobs.get(started.jobId)
    assert.equal(job.state, 'done')
    assert.match(job.reviewRequired.reason, /研究修订/u)
    assert.equal(typeof job.reviewRequired.detailRef, 'string')
    assert.match(await ctx.engine.readDetailText(job.reviewRequired.detailRef), /旧修订的核验报告/u)
    assert.equal(ctx.engine.state.branches.get(branch.id).judgment, null, '旧修订结果不写进新 inquiry')
    const note = ctx.engine.state.notes.find((entry) => entry.why === 'operator:handoff-conflict')
    assert.ok(note !== undefined)
    assert.equal('inquiryJudgment' in note, false)
  } finally {
    await ctx.cleanup()
  }
})

test('既有 closed branch 路径保留：分支关闭后产出仍走 recordLateBranchResult，不混入 reviewRequired', async () => {
  const ctx = await fixture()
  try {
    ctx.engine.observe({
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '开个分支跑一下。' }] },
    })
    await ctx.engine.queue
    const branch = await ctx.engine.openBranch({ label: '关闭分支晚到', summary: '保留晚到路径' })
    const started = await ctx.operator.start({
      agent: ctx.exec.agent,
      engine: ctx.engine,
      input: CONTRACT,
      branchId: branch.id,
    })
    await ctx.engine.abandonBranch(branch.id, { reason: '不需要了' })
    ctx.resolve(0, { stopReason: 'completed', output: [{ type: 'text', text: '分支关闭后的产出' }] })
    const late = await waitFor(() => ctx.engine.state.branches.get(branch.id)?.lateResults?.length > 0)
    assert.equal(late, true)
    const job = ctx.engine.state.jobs.get(started.jobId)
    assert.equal(job.state, 'done')
    assert.equal('reviewRequired' in job, false)
    const note = ctx.engine.state.notes.find((entry) => entry.why === 'branch:late-result')
    assert.ok(note !== undefined)
    assert.match(note.claim, /晚到结果/u)
  } finally {
    await ctx.cleanup()
  }
})

test('startActivation 前复核：建账期间分支关闭就不启动子会话', async () => {
  const ctx = await fixture()
  try {
    ctx.engine.observe({
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '开始前改变分支状态。' }] },
    })
    await ctx.engine.queue
    const branch = await ctx.engine.openBranch({ label: '启动前关闭', summary: '不启动旧依据' })
    const originalAddJob = ctx.engine.addJob.bind(ctx.engine)
    ctx.engine.addJob = async (job) => {
      const out = await originalAddJob(job)
      if (job?.branchId === branch.id) await ctx.engine.abandonBranch(branch.id, { reason: '启动前关闭' })
      return out
    }
    await assert.rejects(
      () => ctx.operator.start({
        agent: ctx.exec.agent,
        engine: ctx.engine,
        input: CONTRACT,
        branchId: branch.id,
      }),
      /派发依据已失效/u,
    )
    assert.equal(ctx.activations.length, 0, '依据已失效时绝不启动 Operator')
    const job = ctx.engine.state.jobs.get('J-1')
    assert.equal(job.state, 'failed')
    assert.equal(job.stopReason, 'handoff-conflict')
    assert.ok(ctx.engine.state.inkTail.some((entry) => entry.kind === 'action' && entry.text.includes('依据失效')))
  } finally {
    await ctx.cleanup()
  }
})
