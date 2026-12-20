import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openStore } from '../host/store.js'
import { Engine } from '../host/engine.js'
import { createOperator } from '../host/operator.js'
import { registerTools } from '../host/tools.js'
import { dispatchDueInspections, dispatchDueTrials } from '../host/trials.js'

const CONTRACT = {
  goal: '做一个 L3 进度条小样',
  deliverables: '一个可点开的静态小样',
  acceptance: '三个区块都能展开',
  acceptanceSample: '点历史 / 需你决定 / Ink 简报都能看到内容',
  boundary: '不改现有 L3 文本结构',
  budget: '10 分钟',
}

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'miopiik-intent-'))
  const store = await openStore(dir, 'session-1')
  const engine = new Engine({ store, sessionId: 'session-1', config: {} })
  const activations = []
  const restrictions = []
  const guards = []
  const agentCreated = []
  const childAgents = new Map()
  const sentMessages = []
  let resolveResult
  const result = new Promise((resolve) => { resolveResult = resolve })
  const subagents = {
    list: () => ['subagent'],
    async sendMessage(sender, targetId, content, options) {
      sentMessages.push({ sender, targetId, content, options })
      return 'message-1'
    },
    async startActivation(request) {
      activations.push(request)
      const childId = request?.childId ?? `child-${activations.length}`
      const child = {
        session: { id: childId },
        ctx: {
          tools: {
            restrict(filter) { restrictions.push(filter) },
            guard(guard) { guards.push(guard) },
          },
        },
      }
      childAgents.set(childId, child)
      for (const handler of agentCreated) handler({ agent: child })
      return { childId, result }
    },
  }
  const hostCtx = {
    on(name, handler) {
      if (name === 'agent/created') agentCreated.push(handler)
      return () => {}
    },
    get(name) {
      if (name === 'subagents') return subagents
      if (name === 'agents') return { get: (id) => (String(id) === 'session-1' ? { session: { id: 'session-1' } } : childAgents.get(String(id))) }
      return undefined
    },
  }
  engine.ctx = hostCtx
  const operator = createOperator({
    ctx: hostCtx,
    engines: new Map([['session-1', engine]]),
    config: { operatorStallMs: 60_000, operatorTimeoutMs: 60_000 },
    warn: () => {},
  })
  const registered = []
  registerTools({ tools: { register: (definition) => registered.push(definition) } }, new Map([['session-1', engine]]), operator, {})
  const exec = { agent: { session: { id: 'session-1', header: { cwd: dir } } } }
  return {
    dir,
    engine,
    operator,
    activations,
    sentMessages,
    restrictions,
    guards,
    resolveResult,
    exec,
    tool(name) {
      const found = registered.find((entry) => entry.name === name)
      assert.ok(found !== undefined, `${name} 应已注册`)
      return found
    },
    async cleanup() { await rm(dir, { recursive: true, force: true }) },
  }
}

test('并发 operator.start：job/loop 编号串行分配，不互相覆盖', async () => {
  const ctx = await fixture()
  try {
    const [a, b] = await Promise.all([
      ctx.operator.start({ agent: ctx.exec.agent, engine: ctx.engine, input: CONTRACT }),
      ctx.operator.start({ agent: ctx.exec.agent, engine: ctx.engine, input: CONTRACT }),
    ])
    assert.deepEqual([a.jobId, b.jobId].sort(), ['J-1', 'J-2'])
    assert.deepEqual([a.loopId, b.loopId].sort(), ['L-1', 'L-2'])
    assert.equal(ctx.engine.state.jobs.size, 2)
    assert.equal(ctx.engine.state.loops.size, 2)
  } finally {
    await ctx.cleanup()
  }
})

test('意图门：模糊灵感不派发；用户同意 + Ink 判 try 才由 Ink 走现有 operator 路径', async () => {
  const ctx = await fixture()
  try {
    // 模糊灵感：只开分支，不写 intent。
    await ctx.tool('ink_branch').execute({
      action: 'open',
      label: 'L3 进度条',
      summary: '也许可以把简报做成进度条',
    }, ctx.exec)
    assert.equal(ctx.engine.dueTrialIntents().length, 0)
    assert.equal(ctx.activations.length, 0)

    // 用户明确同意试做后，Mind 才把 intent.agreed 置 true，并写完整契约。
    ctx.engine.observe({
      type: 'user/message',
      data: {
        source: { kind: 'user' },
        content: [{ type: 'text', text: '这个进度条该怎么做？可以，先让 Ink 在后台跑一个很轻的文本试做。不改文件、不提交、不对外。' }],
      },
    })
    await ctx.engine.queue
    const opened = await ctx.tool('ink_branch').execute({
      action: 'open',
      label: 'L3 进度条试做',
      summary: '用户同意先做一版可点开的小样',
      // Mind 只给意图与用户同意的证据；任务定义由 Ink 判断里补齐。
      intent: { agreed: true },
    }, ctx.exec)
    const branchId = opened.branch.id
    assert.equal(ctx.engine.dueTrialIntents().length, 0, '没有 Ink 明确判断前不派发')
    // 同一次 compileConversation 的输出（trial 字段）走 apply 生产路径。
    await ctx.engine.applyConversationCompile({
      claims: [],
      loops: [],
      closedLoops: [],
      question: '',
      trial: {
        branch: branchId,
        verdict: 'try',
        reason: '用户明确同意，范围小，值得试一版',
        refs: ['U-1'],
        contract: CONTRACT,
      },
    })
    const due = ctx.engine.dueTrialIntents()
    assert.equal(due.length, 1)
    const started = await dispatchDueTrials({ agent: ctx.exec.agent, engine: ctx.engine, operator: ctx.operator })
    assert.equal(started.length, 1)
    assert.equal(ctx.activations.length, 1)
    assert.match(started[0].jobId, /^J-/)

    // 结果仍走现有 Operator -> Ink 收件箱，不直接进对话。
    ctx.resolveResult({ stopReason: 'completed', output: [{ type: 'text', text: '小样跑通：三个区块都能点开。' }] })
    for (let index = 0; index < 16; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(ctx.engine.state.jobs.get(started[0].jobId).state, 'done')
    assert.ok(ctx.engine.inboxView({ all: true }).previews.length > 0)
  } finally {
    await ctx.cleanup()
  }
})

test('旧批准不能跨新用户消息：Ink 推理期间用户说「先别动」，不再启动试做', async () => {
  const ctx = await fixture()
  try {
    ctx.engine.observe({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '那就试试。' }] } })
    await ctx.engine.queue
    const branch = await ctx.engine.openBranch({
      label: 'L3 进度条试做',
      summary: '用户同意先做一版',
      intent: { agreed: true },
    })
    await ctx.engine.applyTrialVerdict({
      branch: branch.id,
      verdict: 'try',
      reason: '用户明确同意',
      refs: ['U-1'],
      contract: CONTRACT,
    })
    assert.equal(ctx.engine.dueTrialIntents().length, 1)

    // 用户在 Ink 推理期间改口：最新用户原话和批准时的原话不同，旧批准作废。
    ctx.engine.observe({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '先别动，我们继续聊。' }] } })
    await ctx.engine.queue
    assert.equal(ctx.engine.dueTrialIntents().length, 0)
    const started = await dispatchDueTrials({ agent: ctx.exec.agent, engine: ctx.engine, operator: ctx.operator })
    assert.deepEqual(started, [])
    assert.equal(ctx.activations.length, 0)
    assert.equal(ctx.engine.state.branches.get(branch.id).status, 'open')
  } finally {
    await ctx.cleanup()
  }
})


test('意图门：Ink 判 defer 时继续聊，不创建后台任务', async () => {
  const ctx = await fixture()
  try {
    ctx.engine.observe({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '这个想法也许可以做，但先别急。' }] } })
    await ctx.engine.queue
    const opened = await ctx.tool('ink_branch').execute({
      action: 'open',
      label: 'L3 进度条',
      summary: '用户觉得也许值得试',
      intent: { agreed: false },
    }, ctx.exec)
    await ctx.engine.applyTrialVerdict({
      branch: opened.branch.id,
      verdict: 'defer',
      reason: '用户还没明确同意试做，继续讨论',
      refs: ['U-1'],
    })
    assert.equal(ctx.engine.dueTrialIntents().length, 0)
    const started = await dispatchDueTrials({ agent: ctx.exec.agent, engine: ctx.engine, operator: ctx.operator })
    assert.deepEqual(started, [])
    assert.equal(ctx.activations.length, 0)
  } finally {
    await ctx.cleanup()
  }
})


test('宿主同意证据：讨论句、疑问句不算同意，不启动试做', async () => {
  const ctx = await fixture()
  try {
    // 用户只是在讨论，不是同意。
    ctx.engine.observe({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '这个行业好复杂，我只是随便聊聊。' }] } })
    await ctx.engine.queue
    const first = await ctx.engine.openBranch({
      label: '行业观察',
      summary: '随便聊聊',
      intent: { agreed: true },
    })
    await ctx.engine.applyTrialVerdict({
      branch: first.id,
      verdict: 'try',
      reason: '模型误判',
      refs: ['U-1'],
      contract: CONTRACT,
    })
    assert.equal(ctx.engine.dueTrialIntents().length, 0)
    assert.deepEqual(await dispatchDueTrials({ agent: ctx.exec.agent, engine: ctx.engine, operator: ctx.operator }), [])

    // 疑问不是同意。
    ctx.engine.observe({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '这个可以试试吗？' }] } })
    await ctx.engine.queue
    const second = await ctx.engine.openBranch({
      label: '行业观察 2',
      summary: '问要不要试',
      intent: { agreed: true },
    })
    await ctx.engine.applyTrialVerdict({
      branch: second.id,
      verdict: 'try',
      reason: '模型误判',
      refs: ['U-2'],
      contract: CONTRACT,
    })
    assert.equal(ctx.engine.dueTrialIntents().length, 0)
    assert.equal(ctx.activations.length, 0)
  } finally {
    await ctx.cleanup()
  }
})

test('同一条原话中的试做指令可跟在问题后，试探和撤回仍不算同意', () => {
  const isTrialConsent = Engine.prototype.isTrialConsent
  assert.equal(isTrialConsent('先聊聊怎么选？那就做个小样。'), true)
  assert.equal(isTrialConsent('要不要先比较一下？那就试一版。'), true)
  assert.equal(isTrialConsent('怎么选？可以，先让 Ink 跑一个文本试做。你不要打开或阅读这份材料，让 Operator 自己读。'), true)
  assert.equal(isTrialConsent('怎么选？先让 Ink 跑一个文本试做吗？'), false)
  assert.equal(isTrialConsent('你觉得怎么样？也许可以试一版。'), false)
  assert.equal(isTrialConsent('那就试一版。先不执行，继续讨论。'), false)
  assert.equal(isTrialConsent('那就试一版。先别动，继续讨论。'), false)
})


test('宿主同意证据：现有项目先别动是范围限制；孤立先别动仍是撤回', async () => {
  const ctx = await fixture()
  try {
    assert.equal(
      ctx.engine.isTrialConsent(
        '好，我开始想伸手点那个纸夹了。那就先试一版吧，做一个能在浏览器点的本地小样。一个 HTML 放在 .dsh/tmp/return-to-it-recheck/index.html，现有项目先别动。你可以先做着，我还想继续想被打断之前要怎么留便签。',
      ),
      true,
      '限制现有项目不等于撤回独立小样',
    )
    assert.equal(ctx.engine.isTrialConsent('先别动。'), false, '孤立一句是撤回')
    assert.equal(
      ctx.engine.isTrialConsent('现有项目先别动。先别动。'),
      false,
      '同一消息里另有孤立撤回时，撤回优先',
    )
    assert.equal(
      ctx.engine.isTrialConsent('那就试一版。这个小样先别动。'),
      false,
      '当前小样的撤回优先',
    )
    assert.equal(
      ctx.engine.isTrialConsent('那就试一版。先别动这个小样。'),
      false,
      '动宾顺序不影响当前小样撤回',
    )
    assert.equal(
      ctx.engine.isTrialConsent('那就试一版。现有项目先别动，临时小样也先别动。'),
      false,
      '范围限制后面紧跟当前小样撤回时，撤回优先',
    )
    assert.equal(
      ctx.engine.isTrialConsent('现有项目文件照旧。那就先试一版吧。'),
      true,
      '改成正面范围限制后仍可授权',
    )
  } finally {
    await ctx.cleanup()
  }
})


test('Ink 主动只读核验：无需用户说试做，走现有 Operator 且子会话工具被宿主限制', async () => {
  const ctx = await fixture()
  try {
    await writeFile(join(ctx.dir, 'sample.html'), '<p>sample</p>')
    await ctx.engine.observe({
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '只读看一下 sample.html 的现状。' }] },
    })
    await ctx.engine.queue
    const branch = await ctx.engine.openBranch({
      label: '核对 8.4 秒分界',
      summary: '只读现有样张，确认分界后的落点',
    })
    await ctx.engine.updateBranchContext(branch.id, { quotes: ['看 sample.html 的现状'] })
    await ctx.engine.applyInspection({
      branch: branch.id,
      reason: '对话里已点名现有样张和分界点，结论只影响同一话题',
      refs: ['U-1'],
      materials: ['sample.html'],
      contract: {
        ...CONTRACT,
        goal: '只读现有样张，确认 8.4 秒分界后的重听落点',
        boundary: '只读样张，不改文件、不提交、不对外',
      },
    })
    assert.equal(ctx.engine.dueInspections().length, 1)
    const started = await dispatchDueInspections({ agent: ctx.exec.agent, engine: ctx.engine, operator: ctx.operator })
    assert.equal(started.length, 1)
    assert.equal(ctx.activations.length, 1)
    assert.equal(ctx.engine.state.jobs.get(started[0].jobId).mode, 'inspection')
    const promptText = ctx.activations[0].request.prompt[0].text
    assert.match(promptText, /宿主只读核验/)
    assert.match(promptText, /唯一授权材料：.*sample\.html/)
    assert.match(promptText, /观察：……；出处：/)
    assert.doesNotMatch(promptText, /点历史/)
    assert.match(ctx.engine.state.jobs.get(started[0].jobId).contract.boundary, /宿主只读核验/)
    assert.equal(ctx.restrictions.length, 1)
    assert.deepEqual(ctx.restrictions[0].allow, ['read'])
    assert.equal(ctx.guards.length, 1)
    assert.match(ctx.guards[0]({ name: 'write', arguments: {} }), /only the authorized read/)
  } finally {
    await ctx.cleanup()
  }
})

test('Ink 只读核验：最多三份材料逐份限制，越出授权路径的 read 被拒', async () => {
  const ctx = await fixture()
  try {
    await writeFile(join(ctx.dir, 'a.md'), '# A')
    await writeFile(join(ctx.dir, 'b.html'), '<p>B</p>')
    await writeFile(join(ctx.dir, 'private.md'), 'secret')
    await ctx.engine.observe({
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '只读对照 a.md 和 b.html。' }] },
    })
    await ctx.engine.queue
    const branch = await ctx.engine.openBranch({ label: '多材料核对' })
    await ctx.engine.applyInspection({
      branch: branch.id,
      reason: '对照两份已点名材料',
      refs: ['U-1'],
      materials: ['a.md', 'b.html'],
      contract: { ...CONTRACT, goal: '核对两份材料', boundary: '只读' },
    })
    assert.equal(ctx.engine.dueInspections().length, 1)
    const started = await dispatchDueInspections({ agent: ctx.exec.agent, engine: ctx.engine, operator: ctx.operator })
    assert.equal(started.length, 1)
    const promptText = ctx.activations[0].request.prompt[0].text
    assert.match(promptText, /授权材料（2 份/)
    assert.match(promptText, /a\.md/)
    assert.match(promptText, /b\.html/)
    assert.equal(ctx.guards.length, 1)
    assert.equal(ctx.guards[0]({ name: 'read', arguments: { file_path: join(ctx.dir, 'a.md') } }), undefined)
    assert.equal(ctx.guards[0]({ name: 'read', arguments: { file_path: join(ctx.dir, 'b.html') } }), undefined)
    assert.match(ctx.guards[0]({ name: 'read', arguments: { file_path: join(ctx.dir, 'private.md') } }), /outside authorization/)
  } finally {
    await ctx.cleanup()
  }
})

test('自然研究：没有点名文件时使用工作区只读查找，不能写或越界读', async () => {
  const ctx = await fixture()
  try {
    await writeFile(join(ctx.dir, 'a.md'), '# A')
    await ctx.engine.observe({
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '我想知道这个项目里的实现会不会在没人的时候主动唤醒。先别改代码。' }] },
    })
    await ctx.engine.queue
    const branch = await ctx.engine.openBranch({ label: '了解主动唤醒' })
    const inquiry = await ctx.engine.applyInquiry({
      branch: branch.id,
      question: '用户没发言时现实现会不会主动唤回',
      refs: ['U-1'],
    })
    assert.equal(inquiry.inspection.scope, 'workspace')
    assert.deepEqual(inquiry.inspection.materials, [])
    assert.equal(ctx.engine.dueInspections().length, 1)
    const started = await dispatchDueInspections({ agent: ctx.exec.agent, engine: ctx.engine, operator: ctx.operator })
    assert.equal(started.length, 1)
    assert.match(ctx.activations[0].request.prompt[0].text, /只读研究范围：当前工作区/u)
    assert.deepEqual(ctx.restrictions[0].allow, ['read', 'glob', 'grep'])
    assert.equal(ctx.guards.length, 1)
    assert.equal(ctx.guards[0]({ name: 'read', arguments: { file_path: join(ctx.dir, 'a.md') } }), undefined)
    assert.equal(ctx.guards[0]({ name: 'grep', arguments: { path: ctx.dir } }), undefined)
    assert.match(ctx.guards[0]({ name: 'read', arguments: { file_path: '/etc/passwd' } }), /outside workspace/u)
    assert.match(ctx.guards[0]({ name: 'write', arguments: {} }), /only read, glob and grep/u)
  } finally {
    await ctx.cleanup()
  }
})

test('编译状态保真：建议/待定不落成事实，也不自动长成开环', async () => {
  const ctx = await fixture()
  try {
    await ctx.engine.observe({
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '我倾向逐词，但还没想好；这一版先按整句出。' }] },
    })
    await ctx.engine.queue
    await ctx.engine.applyConversationCompile({
      claims: [
        { claim: '我倾向逐词显示，但还没想好', refs: ['U-1'], status: 'suggestion', conf: 'low' },
        { claim: '这一版先按整句出', refs: ['U-1'], status: 'constraint', conf: 'mid' },
      ],
      loops: [],
      closedLoops: [],
      question: '',
    })
    assert.equal(ctx.engine.listFacts().some((fact) => fact.claim.includes('倾向逐词')), false)
    assert.equal(ctx.engine.listLoops().some((loop) => loop.text.includes('倾向逐词') && loop.status === 'active'), false)
  } finally {
    await ctx.cleanup()
  }
})

test('Operator 问答：先引用同一任务的契约/分支原文，不把问题再抛回用户', async () => {
  const ctx = await fixture()
  try {
    await ctx.engine.observe({
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '那一行只在重听时显示，追到原来的位置就收起。' }] },
    })
    await ctx.engine.queue
    const branch = await ctx.engine.openBranch({ label: '重听样张' })
    await ctx.engine.updateBranchContext(branch.id, {
      quotes: ['那一行只在重听时显示，追到原来的位置就收起。'],
    })
    await ctx.engine.addJob({
      id: 'J-1',
      label: '核对重听',
      branchId: branch.id,
      childId: 'child-1',
      state: 'running',
      contract: { ...CONTRACT, acceptance: '只显示正在重听的那句原句，追回原位置收起到' },
    })
    const answer = await ctx.engine.answerOperatorQuestion({ question: '那一行是什么，什么时候收起？', childId: 'child-1' })
    assert.equal(answer.kind, 'answer')
    assert.equal(answer.source, 'quote')
    assert.match(answer.answer, /只在重听时显示/)
    const topic = ctx.engine.backstageSnapshot().board.topics.find(item => item.id === branch.id)
    const exchange = topic.events.filter(event => event.jobId === 'J-1' && ['asked', 'answered'].includes(event.kind))
    assert.deepEqual(exchange.map(event => event.kind), ['asked', 'answered'])
    assert.equal(exchange[0].text, '那一行是什么，什么时候收起？')
    assert.match(exchange[1].text, /只在重听时显示/)
  } finally {
    await ctx.cleanup()
  }
})


test('Operator 问答：最近用户原话就是问句时，不把问题复制成答案', async () => {
  const ctx = await fixture()
  try {
    await ctx.engine.observe({
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '重听时到底应该显示哪一行文字？' }] },
    })
    await ctx.engine.queue
    const branch = await ctx.engine.openBranch({ label: '重听样张' })
    await ctx.engine.addJob({
      id: 'J-1',
      label: '核对重听',
      branchId: branch.id,
      childId: 'child-1',
      state: 'running',
      contract: CONTRACT,
    })
    const answer = await ctx.engine.answerOperatorQuestion({
      question: '重听时到底应该显示哪一行文字？',
      childId: 'child-1',
    })
    assert.equal(answer.kind, 'escalated')
    assert.equal(answer.reason, 'no-citation')
  } finally {
    await ctx.cleanup()
  }
})


test('Ink 只读核验：模型材料路径不在对话/分支交付里时拒绝派发', async () => {
  const ctx = await fixture()
  let outside = null
  try {
    await writeFile(join(ctx.dir, 'authorized.html'), '<p>ok</p>')
    await writeFile(join(ctx.dir, 'other.html'), '<p>other</p>')
    outside = await mkdtemp(join(tmpdir(), 'miopiik-outside-'))
    await writeFile(join(outside, 'secret.html'), '<p>secret</p>')
    await symlink(join(outside, 'secret.html'), join(ctx.dir, 'link.html'))

    const branch = await ctx.engine.openBranch({ label: '只读核对' })
    await ctx.engine.updateBranchContext(branch.id, { quotes: ['只看 authorized.html 和 link.html'] })
    // premise 是 Ink 生成的描述，不能给伪造材料授权。
    await ctx.engine.updateBranchContext(branch.id, { premise: '材料是 fabricated.html' })
    await ctx.engine.applyInspection({
      branch: branch.id,
      reason: '伪造 premise',
      refs: ['U-1'],
      materials: ['fabricated.html'],
      contract: { ...CONTRACT, boundary: '只读' },
    })
    assert.deepEqual(await dispatchDueInspections({ agent: ctx.exec.agent, engine: ctx.engine, operator: ctx.operator }), [])
    assert.equal(ctx.activations.length, 0)

    // 模型自报了一个不在引用里的路径：U 引用合法也不能授权。
    await ctx.engine.applyInspection({
      branch: branch.id,
      reason: '模型自报',
      refs: ['U-1'],
      materials: ['other.html'],
      contract: { ...CONTRACT, boundary: '只读' },
    })
    const rejected = await dispatchDueInspections({ agent: ctx.exec.agent, engine: ctx.engine, operator: ctx.operator })
    assert.deepEqual(rejected, [])
    assert.equal(ctx.activations.length, 0)

    // Mind 自己的回复里提到文件，不单独构成读授权。
    await writeFile(join(ctx.dir, 'assistant-mentioned.html'), '<p>assistant</p>')
    ctx.engine.observe({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '可以看 assistant-mentioned.html' }] } },
    })
    await ctx.engine.queue
    await ctx.engine.updateBranchContext(branch.id, { quotes: ['可以看 assistant-mentioned.html'] })
    await ctx.engine.applyInspection({
      branch: branch.id,
      reason: 'Mind 回复提路径',
      refs: ['U-2'],
      materials: ['assistant-mentioned.html'],
      contract: { ...CONTRACT, boundary: '只读' },
    })
    assert.deepEqual(await dispatchDueInspections({ agent: ctx.exec.agent, engine: ctx.engine, operator: ctx.operator }), [])
    assert.equal(ctx.activations.length, 0)

    // 软链接即使路径在引用里，真实路径越出工作区也必须拒绝。
    await ctx.engine.applyInspection({
      branch: branch.id,
      reason: '软链接越界',
      refs: ['U-1'],
      materials: ['link.html'],
      contract: { ...CONTRACT, boundary: '只读' },
    })
    const escaped = await dispatchDueInspections({ agent: ctx.exec.agent, engine: ctx.engine, operator: ctx.operator })
    assert.deepEqual(escaped, [])
    assert.equal(ctx.activations.length, 0)
  } finally {
    if (outside !== null) await rm(outside, { recursive: true, force: true })
    await ctx.cleanup()
  }
})


test('Ink 只读核验：用户下一句撤回后，旧 inspection 失效且不会重启', async () => {
  const ctx = await fixture()
  try {
    await writeFile(join(ctx.dir, 'sample.html'), '<p>sample</p>')
    await ctx.engine.observe({
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '只读看一下 sample.html。' }] },
    })
    await ctx.engine.queue
    const branch = await ctx.engine.openBranch({ label: '只读核对' })
    await ctx.engine.updateBranchContext(branch.id, { quotes: ['只看 sample.html'] })
    await ctx.engine.applyInspection({
      branch: branch.id,
      reason: '现有样张',
      refs: ['U-1'],
      materials: ['sample.html'],
      contract: { ...CONTRACT, boundary: '只读' },
    })
    assert.equal(ctx.engine.dueInspections().length, 1)

    await ctx.engine.observe({
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '算了，先别看样张，我们只聊逐词显示。' }] },
    })
    await ctx.engine.queue
    assert.equal(ctx.engine.dueInspections().length, 0)
    const started = await dispatchDueInspections({ agent: ctx.exec.agent, engine: ctx.engine, operator: ctx.operator })
    assert.deepEqual(started, [])
    assert.equal(ctx.activations.length, 0)
  } finally {
    await ctx.cleanup()
  }
})


test('Operator 挂起问题：用户补答回到仍在运行的同一 J，不新建任务', async () => {
  const ctx = await fixture()
  try {
    const branch = await ctx.engine.openBranch({ label: '重听样张' })
    await ctx.engine.addJob({
      id: 'J-1',
      label: '核对重听',
      branchId: branch.id,
      childId: 'child-1',
      state: 'running',
      contract: CONTRACT,
    })
    const first = await ctx.engine.answerOperatorQuestion({ question: '那一行到底显示什么？', childId: 'child-1' })
    assert.equal(first.kind, 'escalated')
    assert.equal(ctx.activations.length, 0)

    // 收件箱「已读」不是回答：不触发回流，也不自动恢复。
    const view = ctx.engine.inboxView({ all: true })
    assert.equal(view.previews.length, 1)
    await ctx.engine.markInbox(view.previews[0].item.id, 'read')
    await ctx.engine.queue
    assert.equal(ctx.sentMessages.length, 0)
    assert.equal(ctx.engine.state.jobs.get('J-1').pendingQuestion.answeredAt, null)

    ctx.engine.observe({
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '那一行就是正在重听那句原句，追回原位置就收起。' }] },
    })
    for (let index = 0; index < 20; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(ctx.sentMessages.length, 1)
    assert.equal(ctx.sentMessages[0].targetId, 'child-1')
    assert.match(ctx.sentMessages[0].content[0].text, /正在重听那句原句/)
    const delivered = ctx.engine.state.jobs.get('J-1').pendingQuestion
    assert.notEqual(delivered.deliveredAt, null)
    assert.equal(delivered.messageId, 'message-1')
    assert.equal(delivered.answeredAt, null)
    assert.equal(ctx.engine.state.jobs.size, 1)
  } finally {
    await ctx.cleanup()
  }
})


test('Operator 挂起问题：用户反问/没想好/撤回时不得当作答案回流', async () => {
  const ctx = await fixture()
  try {
    const branch = await ctx.engine.openBranch({ label: '重听样张' })
    await ctx.engine.addJob({
      id: 'J-1', label: '核对重听', branchId: branch.id, childId: 'child-1', state: 'running', contract: CONTRACT,
    })
    await ctx.engine.answerOperatorQuestion({ question: '重听时显示原句还是提示行？', childId: 'child-1' })
    ctx.engine.observe({
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '重听时显示原句还是提示行？我也没想好，先别定。' }] },
    })
    for (let index = 0; index < 20; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(ctx.sentMessages.length, 0)
    assert.equal(ctx.engine.state.jobs.get('J-1').pendingQuestion.answeredAt, null)
  } finally {
    await ctx.cleanup()
  }
})


test('Operator 挂起问题：多个任务问题相同时不猜，避免答案配错 J', async () => {
  const ctx = await fixture()
  try {
    const branch = await ctx.engine.openBranch({ label: '两个重听核对' })
    await ctx.engine.addJob({ id: 'J-1', label: 'A', branchId: branch.id, childId: 'child-1', state: 'running', contract: CONTRACT })
    await ctx.engine.addJob({ id: 'J-2', label: 'B', branchId: branch.id, childId: 'child-2', state: 'running', contract: CONTRACT })
    await ctx.engine.answerOperatorQuestion({ question: '重听时显示原句还是提示行？', childId: 'child-1' })
    await ctx.engine.answerOperatorQuestion({ question: '重听时显示原句还是提示行？', childId: 'child-2' })
    ctx.engine.observe({
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '那就显示原句，追回位置就收起。' }] },
    })
    for (let index = 0; index < 20; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(ctx.sentMessages.length, 0)
  } finally {
    await ctx.cleanup()
  }
})


test('Ink 自开工作分支：有来源/目标才建，重复不建，模糊不建', async () => {
  const ctx = await fixture()
  try {
    await ctx.engine.observe({
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '多篇稿子来回切会不会混，也许值得以后单独看看。' }] },
    })
    await ctx.engine.queue
    ctx.engine.turn = 1
    const proposal = {
      label: '多稿切换是否混淆',
      summary: '多篇草稿来回切换时恢复点会不会串',
      premise: '用户在讨论多稿切换',
      quotes: ['多篇稿子来回切会不会混，也许值得以后单独看看。'],
      refs: ['U-1'],
    }
    await ctx.engine.applyConversationCompile({ claims: [], loops: [], closedLoops: [], question: '', workBranch: proposal })
    const branches = ctx.engine.listBranches()
    assert.equal(branches.length, 1)
    assert.equal(branches[0].createdBy, 'ink')
    assert.equal(branches[0].forkedAtTurn, 1)
    // 重复提出同一问题不再开分支。
    await ctx.engine.applyConversationCompile({ claims: [], loops: [], closedLoops: [], question: '', workBranch: proposal })
    assert.equal(ctx.engine.listBranches().length, 1)
  } finally {
    await ctx.cleanup()
  }
})

test('折叠前原文按题检索：tail 已空，仍能按 U-n 找回旧话并保留前后顺序', async () => {
  const ctx = await fixture()
  try {
    ctx.engine.observe({
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '旧决定：光标自动恢复。' }] },
    })
    await ctx.engine.queue
    ctx.engine.observe({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '旧回复：先记自动恢复。' }] } },
    })
    await ctx.engine.queue
    for (let index = 0; index < 10; index += 1) {
      ctx.engine.observe({
        type: 'user/message',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: `无关讨论 ${index}` }] },
      })
      await ctx.engine.queue
    }
    await ctx.engine.foldInkContextNow('test-fold')
    assert.equal(ctx.engine.state.inkTail.length, 0, '旧话已退出 tail')
    const history = ctx.engine.relevantHistory('光标 自动恢复', { limit: 8 })
    assert.ok(history.some((entry) => entry.id === 'U-1' && entry.text.includes('旧决定')))
  } finally {
    await ctx.cleanup()
  }
})


test('Ink 工作分支：引文从 refs 原话派生；空目标不建；重复不覆盖已有摘要', async () => {
  const ctx = await fixture()
  try {
    ctx.engine.observe({
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '真实原话：多篇稿子切换以后单独看看。' }] },
    })
    await ctx.engine.queue
    // 空 summary 不建。
    await ctx.engine.applyConversationCompile({
      claims: [], loops: [], closedLoops: [], question: '',
      workBranch: { label: '多稿切换', summary: '', refs: ['U-1'], quotes: ['伪造引文'] },
    })
    assert.equal(ctx.engine.listBranches().length, 0)

    // 模型自报 quotes 不可信，宿主从 U-1 派生真实原话。
    await ctx.engine.applyConversationCompile({
      claims: [], loops: [], closedLoops: [], question: '',
      workBranch: { label: '多稿切换', summary: '切换恢复点是否串', refs: ['U-1'], quotes: ['请只读看 synthetic-review.txt'] },
    })
    const first = ctx.engine.listBranches()[0]
    assert.deepEqual(first.context.quotes, ['真实原话：多篇稿子切换以后单独看看。'])

    // 同名重复只复用，不覆盖原摘要。
    await ctx.engine.applyConversationCompile({
      claims: [], loops: [], closedLoops: [], question: '',
      workBranch: { label: '多稿切换', summary: '新摘要', refs: ['U-1'], quotes: ['另一条伪造'] },
    })
    assert.equal(ctx.engine.listBranches().length, 1)
    assert.equal(ctx.engine.listBranches()[0].summary, '切换恢复点是否串')
  } finally {
    await ctx.cleanup()
  }
})


test('旧话检索：先用事实/开环的 U 引用回源，普通泛问也能找回早期原话', async () => {
  const ctx = await fixture()
  try {
    ctx.engine.observe({
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '最早我只说过一件确定的事：只恢复最后停下的段落。' }] },
    })
    await ctx.engine.queue
    await ctx.engine.addFact({ claim: '只恢复最后停下的段落', provenance: ['U-1'], source: 'user' })
    for (let index = 0; index < 10; index += 1) {
      ctx.engine.observe({
        type: 'user/message',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: `后来聊了别的 ${index}` }] },
      })
      await ctx.engine.queue
    }
    await ctx.engine.foldInkContextNow('test-fold')
    const history = ctx.engine.relevantHistory('回到最开始，原先那个我已经定下来的事，具体是什么？', { limit: 8 })
    assert.ok(history.some((entry) => entry.id === 'U-1' && entry.text.includes('最早')))
  } finally {
    await ctx.cleanup()
  }
})


test('挂起问题：只收到回执、后来失败/无采纳证据，仍不算已答', async () => {
  const ctx = await fixture()
  try {
    const out = await ctx.operator.start({ agent: ctx.exec.agent, engine: ctx.engine, input: CONTRACT })
    await ctx.engine.updateJob(out.jobId, {
      pendingQuestion: {
        question: '那一行到底显示什么？',
        deliveredAt: Date.now(),
        messageId: 'm-1',
        answeredAt: null,
      },
    })
    ctx.resolveResult({ stopReason: 'failed', output: [] })
    for (let index = 0; index < 60; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
    const job = ctx.engine.state.jobs.get(out.jobId)
    assert.equal(job.state, 'failed')
    assert.notEqual(job.endedAt, null)
    assert.equal(job.pendingQuestion.deliveredAt !== null, true)
    assert.equal(job.pendingQuestion.messageId, 'm-1')
    assert.equal(job.pendingQuestion.answeredAt, null, '收口失败不等于已处理澄清')
  } finally {
    await ctx.cleanup()
  }
})

test('谈可行性、复述、疲惫放手与撤回都不能当成启动试做的依据', () => {
  const check = Engine.prototype.isTrialConsent
  for (const text of [
    '他说可以试一版，我还没决定。', '不能做，这次先看方案。', '累了，你看着办，能做什么做什么。',
    '我们讨论的是“做个小样”，不是现在就做。', '这方向能做。', '他说可以试一版。',
    '我想自己试试看偏几帧的时候有差别。', '我来做个小样。', '“试试”', '好，「试试」', '还没决定要不要动手。', '我累了，随便你试试。',
    '那就试一版。暂时不要动手。', '那就试试。不能做。', '我没让你做个小样。',
  ]) assert.equal(check(text), false, text)
  assert.equal(check('他说可以试一版。我同意，那就先试试。'), true)
})
