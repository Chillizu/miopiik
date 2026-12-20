import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openStore } from '../host/store.js'
import { projectWork } from '../host/ink-work.js'
import { Engine } from '../host/engine.js'
import { createOperator } from '../host/operator.js'
import { dispatchDueInspections } from '../host/trials.js'

const T0 = Date.UTC(2026, 11, 18, 9, 0, 0)
const delay = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(check, { timeout = 1500, label = '条件' } = {}) {
  const deadline = Date.now() + timeout
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() >= deadline) break
    await delay(2)
  }
  assert.fail(`等待超时：${label}`)
}

async function flushQueue(engine) {
  await engine.queue
  for (let index = 0; index < 20; index += 1) await delay(0)
  await engine.queue
}

async function operatorFixture({ compile, secondResult } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'miopiik-continuity-op-'))
  const store = await openStore(dir, 'session-1')
  const engine = new Engine({ store, sessionId: 'session-1' })
  const activations = []
  const restrictions = []
  const guards = []
  const agentCreated = []
  const children = new Map()
  let resolveResult
  let resolved = false
  const result = new Promise((resolve) => {
    resolveResult = (value) => {
      if (resolved) return
      resolved = true
      resolve(value)
    }
  })
  const subagents = {
    list: () => ['subagent'],
    async sendMessage() { return 'message-1' },
    async startActivation(request) {
      activations.push(request)
      const childId = request?.childId ?? `child-${activations.length}`
      const child = {
        session: { id: childId },
        ctx: { tools: { restrict: (filter) => restrictions.push(filter), guard: (guard) => guards.push(guard) } },
      }
      children.set(childId, child)
      for (const handler of agentCreated) handler({ agent: child })
      return { childId, result: activations.length > 1 && secondResult ? secondResult : result }
    },
  }
  const llm = {
    stream() {
      const text = JSON.stringify(compile ?? {
        kind: 'preview',
        claim: '旧修订核验结果',
        question: '要不要采用？',
        conf: 'mid',
        judgment: {
          prior: '旧判断', evidence: '旧修订证据', change: '旧修订建议',
          unknown: '', verdict: 'supported', refs: ['U-1'],
        },
      })
      return (async function* () { yield { type: 'text-delta', text } })()
    },
  }
  const hostCtx = {
    on(name, handler) {
      if (name === 'agent/created') agentCreated.push(handler)
      return () => {}
    },
    get(name) {
      if (name === 'subagents') return subagents
      if (name === 'llm') return llm
      if (name === 'agents') {
        return { get: (id) => (String(id) === 'session-1' ? { session: { id: 'session-1' } } : children.get(String(id))) }
      }
      return undefined
    },
  }
  engine.ctx = hostCtx
  const operator = createOperator({
    ctx: hostCtx,
    engines: new Map([['session-1', engine]]),
    config: {
      operatorStallMs: 60_000,
      operatorTimeoutMs: 60_000,
      inkModel: { provider: 'synthetic', model: 'compile' },
    },
    warn: () => {},
  })
  const exec = { agent: { session: { id: 'session-1', header: { cwd: dir } } } }
  return {
    dir, engine, operator, exec, restrictions, guards, resolveResult,
    async cleanup() {
      resolveResult({ stopReason: 'canceled', output: [] })
      await waitFor(() => operator.list().length === 0, { timeout: 500, label: 'Operator 收尾' }).catch(() => {})
      await flushQueue(engine).catch(() => {})
      await rm(dir, { recursive: true, force: true })
    },
  }
}

async function engineFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'miopiik-continuity-l3-'))
  const store = await openStore(dir, 'session-1')
  let clock = T0
  const engine = new Engine({ store, sessionId: 'session-1', now: () => clock })
  return {
    dir, engine,
    advance: (ms) => { clock += ms },
    now: () => clock,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  }
}

test('旧修订的只读核验晚到：冻结交接并标需复核，不污染新前提也不按普通结果投递', async () => {
  const ctx = await operatorFixture()
  try {
    await writeFile(join(ctx.dir, 'timeline.md'), '字幕导出每段额外 +80ms。\n')
    ctx.engine.observe({
      type: 'user/message',
      data: {
        source: { kind: 'user' },
        content: [{ type: 'text', text: '请只读核对 timeline.md 里字幕导出时间轴的偏移规则。' }],
      },
    })
    await ctx.engine.queue
    const branch = await ctx.engine.openBranch({ label: '字幕导出时间轴偏移', summary: '核对每段是否额外加 80ms' })
    const first = await ctx.engine.applyInquiry({
      branch: branch.id,
      question: '字幕导出时每段是否额外加了 80ms 偏移',
      decisionImpact: '决定是否调整导出时间轴',
      refs: ['U-1'],
    })
    assert.equal(first.inquiry.revision, 1)
    assert.equal(first.inspection.inquiryRevision, 1)
    assert.equal(first.inspection.scope, 'workspace')
    const started = await dispatchDueInspections({ agent: ctx.exec.agent, engine: ctx.engine, operator: ctx.operator })
    assert.equal(started.length, 1)
    const { jobId } = started[0]
    const job = ctx.engine.state.jobs.get(jobId)
    assert.equal(job.mode, 'inspection')
    assert.equal(job.handoff?.inquiryRevision, 1, '派发时冻结本次核验对应的 inquiry revision')
    assert.deepEqual(ctx.restrictions[0]?.allow, ['read', 'glob', 'grep'])
    assert.equal(ctx.guards[0]({ name: 'read', arguments: { file_path: join(ctx.dir, 'timeline.md') } }), undefined)
    assert.ok(ctx.guards[0]({ name: 'read', arguments: { file_path: '/etc/passwd' } }))
    assert.ok(ctx.guards[0]({ name: 'write', arguments: {} }))

    const second = await ctx.engine.applyInquiry({
      branch: branch.id,
      question: '字幕导出时每段是否额外加了 80ms 偏移',
      decisionImpact: '决定是否同时修正导出与预览时间轴',
      refs: ['U-1'],
    })
    assert.equal(second.inquiry.revision, 2)
    ctx.resolveResult({
      stopReason: 'completed',
      output: [{ type: 'text', text: 'timeline.md 第 1 行：每段额外 +80ms。' }],
    })
    await waitFor(() => {
      const current = ctx.engine.state.jobs.get(jobId)
      if (!current?.reviewRequired) return null
      return current.state !== 'running' && current.state !== 'stalled' ? current : null
    }, { label: '旧修订结果落账并标记复核' })
    await flushQueue(ctx.engine)
    assert.ok(ctx.engine.state.jobs.get(jobId).reviewRequired, '旧修订结果必须能回查 reviewRequired')
    const slice = ctx.engine.branchSlice(branch.id)
    assert.equal(slice.branch.inquiry.revision, 2)
    assert.equal(slice.branch.judgment, null, '旧修订的核验不能给新前提产生判断')
    const notes = ctx.engine.state.notes.filter((note) => note.jobId === jobId ||
      (Array.isArray(note.refs) && note.refs.includes(jobId)))
    assert.equal(notes.filter((note) => note.why === 'compile:operator-result').length, 0, '不能按普通结果投递')
  } finally {
    await ctx.cleanup()
  }
})

test('研究结果只在回到原话题时出现；仅落地 L3 才确认一次，重载不重复', async () => {
  const ctx = await engineFixture()
  try {
    const { engine } = ctx
    const say = async (text) => {
      engine.observe({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
      await engine.queue
    }
    await say('字幕导出时间轴好像有偏移，我们核一下每段是不是多加了 80ms。')
    const branch = await engine.openBranch({ label: '字幕导出时间轴', summary: '核对导出偏移' })
    const inquiry = await engine.applyInquiry({
      branch: branch.id,
      question: '字幕导出时每段是否额外加了 80ms 偏移',
      decisionImpact: '决定是否修正导出时间轴',
      refs: ['U-1'],
    })
    assert.equal(inquiry.inquiry.revision, 1)
    const EVIDENCE = '合成证据锚点-ALPHA-7319'
    const CHANGE = '合成建议锚点-BETA-8420'
    const judged = await engine.applyInquiryJudgment({
      branch: branch.id,
      prior: '以为时间轴与转写完全一致',
      evidence: EVIDENCE,
      change: CHANGE,
      unknown: '真实项目尚未验证',
      verdict: 'supported',
      refs: ['U-1'],
    })
    assert.equal(judged.judgment.acknowledged, false)
    assert.ok(engine.branchSlice(branch.id).text.includes(EVIDENCE))

    await say('先放一放字幕，我们聊聊明天午饭吃什么，比如番茄牛腩饭。')
    const away = engine.l3Text()
    assert.equal(away.includes(EVIDENCE) || away.includes(CHANGE), false, '用户聊无关话题 B 时普通结果不出现')
    await say('回到字幕导出时间轴那个问题，偏移的核查结果出来了吗？')
    const back = engine.l3Text()
    assert.ok(back.includes(EVIDENCE) && back.includes(CHANGE), '明确回到原问题询问结果时结果出现')

    for (let index = 0; index < 3; index += 1) {
      engine.l3Text()
      await engine.queue
    }
    await delay(10)
    assert.equal(engine.state.branches.get(branch.id).judgment.acknowledged, false, '仅求值、多次求值不得确认')

    const exact = engine.l3Text()
    assert.ok(exact.includes(EVIDENCE))
    ctx.advance(1000)
    engine.observe({
      type: 'user/message',
      data: { turn: 3, source: { kind: 'runtime-context', sections: [{ name: 'miopiik:l3', text: exact }] } },
    })
    await waitFor(() => engine.state.branches.get(branch.id).judgment?.acknowledged === true, {
      label: 'L3 真正落地后确认',
    })
    await engine.queue
    const ackedAt = engine.state.branches.get(branch.id).judgment.acknowledgedAt
    assert.ok(Number.isFinite(ackedAt))

    ctx.advance(1000)
    engine.l3Text()
    engine.observe({
      type: 'user/message',
      data: { source: { kind: 'runtime-context', sections: [{ name: 'miopiik:l3', text: exact }] } },
    })
    await flushQueue(engine)
    assert.equal(engine.state.branches.get(branch.id).judgment.acknowledgedAt, ackedAt, '同一落地不会重复确认')

    const branchesFile = join(ctx.dir, 'branches.jsonl')
    const lineCount = async () => (await readFile(branchesFile, 'utf8')).trim().split('\n').filter(Boolean).length
    const beforeLines = await lineCount()
    ctx.advance(1000)
    const reloaded = new Engine({
      store: await openStore(ctx.dir, 'session-1'),
      sessionId: 'session-1',
      now: () => ctx.now(),
    })
    assert.equal(reloaded.state.branches.get(branch.id).judgment.acknowledged, true)
    assert.equal(reloaded.state.branches.get(branch.id).judgment.acknowledgedAt, ackedAt)
    reloaded.l3Text()
    reloaded.observe({
      type: 'user/message',
      data: { source: { kind: 'runtime-context', sections: [{ name: 'miopiik:l3', text: exact }] } },
    })
    await flushQueue(reloaded)
    assert.equal(reloaded.state.branches.get(branch.id).judgment.acknowledgedAt, ackedAt, '重载后不重复确认')
    assert.equal(await lineCount(), beforeLines, '重载后重复观察不追加确认记录')
  } finally {
    await ctx.cleanup()
  }
})

test('同一场讨论改口后自动接续，迟到结果留档，换话题不打断，回到原题才送达', async () => {
  const next = Promise.withResolvers()
  const evidence = '预览管线重复加了 80ms'
  const ctx = await operatorFixture({
    secondResult: next.promise,
    compile: {
      kind: 'absorb', claim: '预览偏移已复现', conf: 'high',
      judgment: { evidence, change: '只修预览', verdict: 'supported', refs: ['U-2'] },
    },
  })
  const { engine, operator } = ctx
  const say = async (text) => {
    engine.observe({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
    await engine.queue
  }
  const report = (text) => ({ stopReason: 'completed', output: [{ type: 'text', text }] })
  const dispatch = () => dispatchDueInspections({ agent: ctx.exec.agent, engine, operator })
  const scheduled = []
  engine.onInspection = () => scheduled.push(dispatch())
  try {
    await say('查一下字幕导出为什么偏移。')
    const branch = await engine.openBranch({ label: '字幕时间轴', summary: '偏移原因' })
    await engine.applyConversationCompile({ inquiry: { branch: branch.id, question: '导出是否偏移', refs: ['U-1'] } })
    const [old] = await scheduled[0]
    await say('更正，只查字幕预览，先别动导出。')
    await engine.applyConversationCompile({ inquiry: { branch: branch.id, question: '字幕预览是否偏移', refs: ['U-2'] } })
    assert.deepEqual(await scheduled[1], [], '旧任务仍在运行')
    ctx.resolveResult(report('过期的导出结果'))
    await waitFor(() => scheduled.length > 2, { label: '让出分支后主动检查新修订' })
    const [current] = await scheduled[2]
    const oldJob = engine.state.jobs.get(old.jobId)
    const visible = projectWork(oldJob)
    assert.equal(visible.status, 'done')
    assert.equal(visible.attention, true)
    assert.match(visible.review, /修订/)
    assert.ok(!JSON.stringify(visible).includes(oldJob.reviewRequired.detailRef))
    assert.match(await engine.readDetailText(oldJob.reviewRequired.detailRef), /过期的导出结果/u)
    const handoff = engine.state.jobs.get(current.jobId).handoff
    assert.equal(handoff.inquiryRevision, 2)
    assert.ok(handoff.userRefs.includes('U-2'))
    await say('换个话题，给猫起个名字。')
    next.resolve(report(evidence))
    await waitFor(() => branch.judgment?.revision === 2, { label: '第二次结果写回' })
    await flushQueue(engine)
    assert.doesNotMatch(engine.l3Text(), /重复加了|过期的导出结果|预览偏移已复现/u)
    await say('回到字幕时间轴，预览偏移核查结果如何？')
    const text = engine.l3Text()
    assert.ok(text.includes(evidence), text)
    assert.equal(branch.judgment.acknowledged, false)
    engine.observe({ type: 'user/message', data: { source: { kind: 'runtime-context', sections: [{ name: 'miopiik:l3', text }] } } })
    await engine.queue
    const replay = await openStore(ctx.dir, 'session-1')
    assert.equal(replay.state.branches.get(branch.id).judgment.acknowledged, true)
    assert.equal(replay.state.jobs.size, 2)
  } finally {
    engine.onInspection = null
    next.resolve(report('结束'))
    await Promise.allSettled(scheduled)
    await ctx.cleanup()
  }
})

test('整理对话的模型晚到，旧提案不能重设问题，也不能把旧判断绑到最新修订', async () => {
  const ctx = await engineFixture()
  const { engine } = ctx
  try {
    let calls = 0
    engine.config = { inkModel: { provider: 'synthetic', model: 'compile' } }
    engine.ctx = { get: (key) => key === 'llm' ? {
      async *stream() {
        calls++
        yield { type: 'text-delta', text: JSON.stringify({
          inquiry: { branch: 'B-1', question: '旧目标还有偏差吗', refs: ['U-1'] },
          judgment: { branch: 'B-1', evidence: '旧项目证据', change: '恢复旧方案', refs: ['U-1'] },
        }) }
      },
    } : undefined }
    const say = async (text) => {
      engine.observe({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
      await engine.queue
    }
    await say('核对字幕导出。')
    const branch = await engine.openBranch({ label: '字幕时间轴' })
    await engine.applyInquiry({ branch: branch.id, question: '导出是否延迟', refs: ['U-1'] })
    const initial = engine.buildConversationPassInput(1)
    assert.equal(initial.userSeq, 1)
    await engine.applyInquiry({ branch: branch.id, question: '只核查预览', refs: ['U-1'] })
    await engine.runConversationPass(initial)
    assert.equal(calls, 1)
    assert.equal(branch.inquiry.revision, 2)
    assert.equal(branch.judgment, null)
    const again = engine.buildConversationPassInput(1)
    await say('先别查了。')
    await engine.runConversationPass(again)
    assert.equal(calls, 2)
    assert.equal(branch.inquiry.question, '只核查预览')
    assert.equal(branch.judgment, null)
    assert.deepEqual(engine.dueInspections(), [])
  } finally {
    await ctx.cleanup()
  }
})

test('快发插话后只重新评估落后的原话，不能自动执行旧提案或复活已停的调查', async t => {
  for (const [reply, stopped] of [['给盆栽起个名字。', false], ['先别查了。', true]]) {
    const ctx = await engineFixture()
    t.after(ctx.cleanup)
    const { engine } = ctx
    const prompts = []
    engine.config = { inkModel: { provider: 'synthetic', model: 'compile' } }
    engine.ctx = { get: key => key === 'llm' ? {
      async *stream(input) {
        prompts.push(input.messages[0].content[0].text)
        yield { type: 'text-delta', text: JSON.stringify({
          inquiry: { branch: 'B-1', question: '可否上墙', refs: ['U-1'], materials: ['清单.txt'] },
        }) }
      },
    } : undefined }
    const say = async text => {
      engine.observe({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
      await engine.queue
    }
    await say('清单.txt 允许后台只读，查能否上墙。')
    const b = await engine.openBranch({ label: '剧场' })
    const initial = engine.buildConversationPassInput(1)
    await say(reply)
    await engine.runConversationPass(initial)
    assert.ok(!b.inquiry)
    await engine.runConversationPass(engine.buildConversationPassInput(2))
    assert.equal(prompts[1].includes('Earlier review overtaken'), !stopped)
    assert.equal(Boolean(engine.state.branches.get(b.id).inquiry), !stopped)
    assert.deepEqual(engine.deferredUsers, [])
  }
})

test('复核插话不能伪造授权，只有单份明确授权的只读材料能保留派发机会', async t => {
  for (const [aside, due] of [['换个话题，给我一个花名。', 1], ['插一句，暂停核查。', 0], ['我有点累了。', 0]]) {
    const ctx = await engineFixture()
    t.after(ctx.cleanup)
    const { engine } = ctx
    engine.workspace = ctx.dir
    await writeFile(join(ctx.dir, '清单.txt'), '纸本可用')
    engine.config = { inkModel: { provider: 'synthetic', model: 'compile' } }
    engine.ctx = { get: key => key === 'llm' ? {
      async *stream() {
        yield { type: 'text-delta', text: JSON.stringify({
          workBranch: { label: '剧场', summary: '上墙条件', refs: ['U-1'] },
          inquiry: { branch: 'new', question: '可以公开吗', refs: ['U-1'], materials: ['清单.txt'] },
        }) }
      },
    } : undefined }
    const say = async text => {
      engine.observe({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
      await engine.queue
    }
    await say('《清单.txt》准许后台只读，核实公开条件。')
    const first = engine.buildConversationPassInput(1)
    await say(aside)
    await engine.runConversationPass(first)
    await engine.runConversationPass(engine.buildConversationPassInput(2))
    assert.equal(engine.dueInspections().length, due, aside)
    if (due) assert.deepEqual(engine.dueInspections()[0].inspection.refs, ['U-1'])
    await say('暂停。')
    assert.equal(engine.dueInspections().length, 0)
  }
})
