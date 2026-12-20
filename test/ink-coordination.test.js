import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectWork } from '../host/ink-work.js'
import { inkHistory } from '../host/ink-events.js'
import { parseBackstageCommand, registerBackstageCommand } from '../host/commands.js'
import { sample } from '../docs/next/canvas/sample.mjs'
import { Engine } from '../host/engine.js'
import { openStore, appendRecord } from '../host/store.js'

const STATUS = new Set('starting running stalled timeout stopping canceled done failed late unknown'.split(' '))
const KINDS = new Set('clue inquiry link judgment ack dispatch started stalled timeout stopRequest canceled done failed late steer asked answered delivered undelivered report merged abandoned action overdue verdict archived'.split(' '))
const statusOf = (job) => projectWork({ id: 'J-1', branchId: 'B-1', label: 'job', contract: { goal: '', boundary: '' }, ...job }).status

const checkEvent = (e, prev = null) => {
  assert.equal(typeof e.seq, 'number')
  assert.ok(Number.isSafeInteger(e.seq) && e.seq > 0)
  assert.equal(typeof e.at, 'number')
  for (const k of ['kind', 'ref', 'text', 'jobId']) assert.equal(typeof e[k], 'string')
  assert.ok(KINDS.has(e.kind))
  if (e.jobId) assert.ok(e.ref)
  assert.ok(!/messageId|next_step|SECRET_DIAGNOSTIC|raw-report-body|\[(?:tool|system)/i.test(e.text))
  if (prev) { assert.notEqual(e.seq, prev.seq); assert.ok(e.at >= prev.at) }
}

const checkTopic = (t) => {
  assert.ok(t && typeof t.id === 'string' && Array.isArray(t.work) && Array.isArray(t.events))
  assert.equal(typeof t.closed, 'boolean')
  assert.equal(typeof t.workTotal, 'number'); assert.ok(t.workTotal >= t.work.length)
  assert.equal(typeof t.eventTotal, 'number'); assert.ok(t.eventTotal >= t.events.length)
  assert.ok(t.work.length <= 12); assert.ok(t.events.length <= 24)
  if (t.eventTotal <= 24) assert.equal(t.eventTotal, t.events.length)
  for (const w of t.work) {
    for (const k of ['id', 'label', 'goal', 'boundary', 'status', 'question', 'steer', 'reason']) assert.equal(typeof w[k], 'string')
    assert.equal(typeof w.attention, 'boolean'); assert.equal(typeof w.overdue, 'boolean'); assert.ok(STATUS.has(w.status))
  }
  let prev = null
  const seen = new Set()
  for (const e of t.events) {
    checkEvent(e, prev)
    assert.ok(!seen.has(e.seq), 'event seq must be unique within a topic')
    seen.add(e.seq)
    prev = e
  }
}

test('projectWork derives status, pending question, reason, overdue from facts', () => {
  assert.equal(statusOf({ state: 'running', childId: null }), 'starting')
  assert.equal(statusOf({ state: 'running', childId: 'c' }), 'running')
  for (const bad of ['undefined', 'null', '', '   ', 'NaN']) {
    assert.equal(statusOf({ state: 'running', childId: bad }), 'starting', `invalid childId ${JSON.stringify(bad)} must not start`)
  }
  assert.equal(statusOf({ state: 'running', cancelRequested: true, childId: 'c' }), 'stopping')
  assert.equal(statusOf({ state: 'running', cancelRequested: 'true', childId: 'c' }), 'running')
  assert.equal(statusOf({ state: 'canceled', stopConfirmed: false, cancelRequested: true }), 'stopping')
  assert.equal(statusOf({ state: 'canceled', stopConfirmed: 'true' }), 'stopping')
  assert.equal(statusOf({ state: 'canceled', stopConfirmed: true }), 'canceled')
  assert.equal(statusOf({ state: 'timeout' }), 'timeout')
  assert.equal(statusOf({ state: 'done', lateAfterTimeout: true }), 'late')
  assert.equal(statusOf({ state: 'done', lateAfterTimeout: false }), 'done')
  assert.equal(statusOf({ state: 'failed', lateAfterTimeout: true }), 'failed')
  assert.equal(statusOf({ state: 'weird' }), 'unknown')

  const running = projectWork({
    id: 'J-1', branchId: 'B-1', label: 'L', state: 'running', childId: 'c',
    contract: { goal: 'G', boundary: 'B' }, cancelReason: '用户叫停',
    overdueAt: 5, lastSteer: { message: '改一下' }, pendingQuestion: { question: '还等什么？' },
  })
  assert.equal(running.question, '还等什么？'); assert.equal(running.reason, '用户叫停')
  assert.equal(running.overdue, true); assert.equal(running.attention, true); assert.equal(running.steer, '改一下')
  const delivered = projectWork({
    id: 'J-1', label: 'L', state: 'running', childId: 'c',
    pendingQuestion: { question: '还等什么？', deliveredAt: 10, answer: '已补充', answeredAt: null },
  })
  assert.equal(delivered.question, '')
  const done = projectWork({ id: 'J-1', label: 'L', state: 'done', overdueAt: 5 })
  assert.equal(done.overdue, false); assert.equal(done.attention, false)
})

test('ink work projection: B-1 owns its jobs, B-2 keeps independent clue history, reload stable', () => sample(async ({ engine, dir }) => {
  const board = () => engine.backstageSnapshot().board
  const snap = () => board().topics
  const work = (t, id) => t.work.find((w) => w.id === id)
  const has = (t, kind, id) => t.events.some((e) => e.kind === kind && (!id || e.jobId === id))
  const verify = () => {
    const top = snap(); const t = top.find((x) => x.id === 'B-1'); const b2 = top.find((x) => x.id === 'B-2')
    assert.ok(t && b2)
    checkTopic(t); checkTopic(b2)
    assert.equal(b2.work.length, 0); assert.equal(b2.workTotal, 0)
    assert.ok(b2.events.length > 0, 'B-2 has its own clue/inquiry events')
    assert.ok(b2.events.some((e) => e.kind === 'clue'))
    assert.ok(b2.events.every((e) => e.jobId !== 'J-1' && e.jobId !== 'J-3'))
    return { top, t }
  }
  verify()
  const b = board()
  assert.equal(b.eventTotal, b.events.length)

  await engine.addJob({ id: 'J-1', branchId: 'B-1', label: 'Inspect logs', state: 'running', childId: null, contract: { goal: 'Find cause', boundary: 'Read only' } })
  let { t } = verify(), w = work(t, 'J-1')
  assert.equal(w.status, 'starting'); assert.equal(w.label, 'Inspect logs'); assert.equal(w.goal, 'Find cause')
  assert.equal(w.boundary, 'Read only'); assert.equal(w.question, ''); assert.equal(w.steer, ''); assert.equal(w.reason, '')
  assert.ok(has(t, 'dispatch', 'J-1')); assert.ok(!has(t, 'started', 'J-1'))

  await engine.updateJob('J-1', { childId: 'undefined' })
  ;({ t } = verify()); w = work(t, 'J-1')
  assert.equal(w.status, 'starting'); assert.ok(!has(t, 'started', 'J-1'), 'invalid childId cannot mark started')

  await engine.updateJob('J-1', { childId: 'c' })
  ;({ t } = verify()); w = work(t, 'J-1')
  assert.equal(w.status, 'running'); assert.ok(has(t, 'started', 'J-1'))

  await engine.updateJob('J-1', { lastSteer: { message: 'Stay read-only', at: 1, apply: 'next_step', messageId: 'm1' } })
  ;({ t } = verify()); w = work(t, 'J-1')
  assert.equal(w.steer, 'Stay read-only')
  const steer = t.events.find((e) => e.kind === 'steer' && e.jobId === 'J-1')
  assert.ok(steer && steer.ref === 'J-1' && steer.text.includes('Stay read-only'))
  assert.ok(!t.events.some((e) => /messageId|next_step/.test(JSON.stringify(e))))

  await engine.updateJob('J-1', { cancelRequested: true, cancelReason: '用户要求停下' })
  ;({ t } = verify()); w = work(t, 'J-1')
  assert.notEqual(w.status, 'canceled'); assert.equal(w.status, 'stopping')
  assert.equal(w.reason, '用户要求停下'); assert.ok(has(t, 'stopRequest', 'J-1'))
  assert.ok(!has(t, 'canceled', 'J-1'), 'stop request is not a confirmed cancellation')

  await engine.updateJob('J-1', { state: 'canceled', stopConfirmed: true })
  ;({ t } = verify()); w = work(t, 'J-1')
  assert.equal(w.status, 'canceled'); assert.ok(has(t, 'canceled', 'J-1'))

  await engine.addJob({ id: 'J-3', branchId: 'B-1', label: 'Check metrics', state: 'running', childId: 'c3', contract: { goal: 'Verify', boundary: 'Read only' } })
  ;({ t } = verify())
  assert.deepEqual(t.work.map((x) => x.id).sort(), ['J-1', 'J-3']); assert.equal(work(t, 'J-3').status, 'running')
  await engine.updateJob('J-3', { overdueAt: 99 })
  ;({ t } = verify())
  assert.equal(work(t, 'J-3').overdue, true); assert.ok(has(t, 'overdue', 'J-3'))

  await engine.addJob({ id: 'J-2', label: 'Solo task', state: 'running', childId: null, contract: { goal: 'Solo', boundary: 'Read only' } })
  let { top } = verify(); let solo = top.find((x) => x.work.some((y) => y.id === 'J-2'))
  assert.ok(solo && solo.id === 'J-2' && solo.id !== 'B-1' && solo.id !== 'B-2' && solo.work.length === 1)
  checkTopic(solo); assert.equal(solo.closed, false)

  await engine.updateJob('J-2', { state: 'failed', diagnostic: 'SECRET_DIAGNOSTIC' })
  ;({ top } = verify()); solo = top.find((x) => x.work.some((y) => y.id === 'J-2'))
  checkTopic(solo); assert.equal(work(solo, 'J-2').status, 'failed'); assert.ok(has(solo, 'failed', 'J-2'))
  assert.ok(solo.events.every((e) => e.jobId !== 'J-1'))
  assert.ok(!JSON.stringify(top).includes('SECRET_DIAGNOSTIC'))

  const beforeT = snap().find((x) => x.id === 'B-1').events
  const beforeSolo = snap().find((x) => x.id === 'J-2').events
  const fresh = new Engine({ store: await openStore(dir, 'example'), sessionId: 'example' })
  const afterBoard = fresh.backstageSnapshot().board
  afterBoard.topics.forEach(checkTopic)
  assert.deepEqual(afterBoard.topics.find((x) => x.id === 'B-1').events, beforeT)
  assert.deepEqual(afterBoard.topics.find((x) => x.id === 'J-2').events, beforeSolo)
  assert.ok(!JSON.stringify(afterBoard.topics).includes('SECRET_DIAGNOSTIC'))
  const soloAfter = afterBoard.topics.find((x) => x.work.some((y) => y.id === 'J-2'))
  assert.ok(soloAfter && work(soloAfter, 'J-2').status === 'failed')
}))

test('question/report/link/judgment/verdict/ack events follow real ledger shapes without leaks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ink-coord-events-'))
  try {
    let now = 1000
    const engine = new Engine({ sessionId: 's1', store: await openStore(dir, 's1'), now: () => ++now })
    await engine.openBranch({ label: '研究线', summary: '查清原因', premise: '先看证据', createdBy: 'ink' })
    const branch = 'B-1'
    await engine.applyInquiry({ branch, question: '设置后为何停住？', refs: ['U-1'], decisionImpact: '决定改哪里', materials: [] })
    assert.equal(engine.state.branches.get(branch).inquiry.revision, 1)
    await engine.applyInquiryJudgment({ branch, prior: '旧判断', evidence: '三份访谈', change: '先改入口', unknown: '样本少', verdict: 'refuted', refs: ['U-1'] })
    await engine.acknowledgeInquiryJudgment(branch)
    await engine.applyTrialVerdict({ branch, verdict: 'try', reason: '值得小试', refs: ['U-1'] })

    await engine.addJob({ id: 'J-1', branchId: branch, label: '核对入口', state: 'running', childId: null, contract: { goal: '核对入口', boundary: '只读' } })
    await engine.updateJob('J-1', { childId: 'c1' })
    await engine.deliverNote({ kind: 'answer', claim: '答复 Operator（引 F-1）：先用入口文案验证', why: 'cite:fact', refs: ['J-1', 'F-1'], question: '入口文案怎么看？', conf: 'mid' })
    await engine.deliverNote({ kind: 'hold', claim: '后台问了一件事，我手上没有可引用的答案', why: 'no-citation', refs: ['J-1'], question: '要不要现在定一下：显示什么？', conf: 'low' })
    await engine.deliverNote({ kind: 'absorb', claim: '「核对入口」有结果了', why: 'compile:operator-result', refs: ['J-1'], conf: 'mid' })
    await engine.deliverNote({ kind: 'preview', claim: '「核对入口」未完成（failed）', why: 'compile:operator-failed', refs: ['J-1'], branch, conf: 'low', question: '要不要重试？' })

    const deliveredAt = now + 1
    await engine.updateJob('J-1', { pendingQuestion: { question: '到底显示什么？', deliveredAt, answer: '显示原句', answeredAt: null } })
    await engine.updateJob('J-1', { pendingQuestion: { question: '到底显示什么？', deliveredAt, answer: { decision: 'retry' }, answeredAt: now + 2 } })
    await engine.recordAction({ action: '问答未回流', target: 'J-1', result: 'SECRET_DIAGNOSTIC raw detail', refs: ['J-1'] })
    await engine.recordAction({ action: '核验未启动', target: branch, result: 'SECRET_DIAGNOSTIC', refs: [branch] })

    await engine.addJob({ id: 'J-2', branchId: branch, label: '超时任务', state: 'running', childId: 'c2', contract: { goal: '等结果', boundary: '只读' } })
    await engine.updateJob('J-2', { state: 'timeout' })
    await engine.updateJob('J-2', { state: 'done', lateAfterTimeout: true })

    await engine.addJob({ id: 'J-3', branchId: branch, label: '失败任务', state: 'running', childId: 'c3', contract: { goal: '失败', boundary: '只读' } })
    await engine.updateJob('J-3', { state: 'failed', diagnostic: 'SECRET_DIAGNOSTIC' })

    const board = engine.backstageSnapshot().board
    const topic = board.topics.find((x) => x.id === branch)
    checkTopic(topic)
    const kinds = topic.events.map((e) => e.kind)
    for (const kind of ['clue', 'inquiry', 'judgment', 'ack', 'verdict', 'action', 'dispatch', 'started', 'asked', 'answered', 'report', 'delivered', 'undelivered', 'timeout', 'late', 'failed']) {
      assert.ok(kinds.includes(kind), `missing event kind ${kind}; got ${kinds.join(',')}`)
    }
    assert.equal(topic.events.filter((e) => e.kind === 'judgment').length, 1, 'judged inquiry update must not duplicate judgment')
    assert.equal(topic.events.filter((e) => e.kind === 'ack').length, 1)
    assert.equal(topic.events.filter((e) => e.kind === 'inquiry').length, 1)
    assert.equal(topic.events.filter((e) => e.kind === 'delivered').length, 1, 'retained deliveredAt must not emit duplicate delivery')
    const answered = topic.events.find((e) => e.kind === 'answered')
    assert.match(answered.text, /先用入口文案验证/)
    assert.ok(topic.events.some((e) => e.kind === 'asked' && e.text.includes('入口文案怎么看')))
    assert.ok(topic.events.some((e) => e.kind === 'asked' && e.text.includes('显示什么')))
    assert.ok(topic.events.some((e) => e.kind === 'verdict' && e.text.includes('值得小试')))
    assert.ok(topic.events.some((e) => e.kind === 'judgment' && e.text.includes('先改入口')))
    const action = topic.events.find((e) => e.kind === 'action' && e.text === '核验未启动')
    assert.ok(action)
    const json = JSON.stringify(board)
    assert.ok(!json.includes('SECRET_DIAGNOSTIC'))
    assert.ok(!json.includes('raw detail'))
    assert.ok(!/messageId|next_step|questionId/.test(JSON.stringify(topic.events)))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('closed branch with running work stays visible; late results are archived in history', () => sample(async ({ engine }) => {
  const b2 = engine.state.branches.get('B-2')
  await engine.addJob({ id: 'J-9', branchId: b2.id, label: '未停任务', state: 'running', childId: 'c9', contract: { goal: '继续跑', boundary: '只读' } })
  await engine.abandonBranch(b2.id)
  let board = engine.backstageSnapshot().board
  let topic = board.topics.find((x) => x.id === b2.id)
  assert.ok(topic, 'closed branch with unstopped work must remain visible')
  checkTopic(topic)
  assert.equal(topic.closed, true)
  assert.equal(topic.work.find((w) => w.id === 'J-9').status, 'running')
  assert.ok(topic.events.some((e) => e.kind === 'abandoned'))

  await engine.recordLateBranchResult({ branchId: b2.id, jobId: 'J-9', text: 'raw-report-body SECRET', stopReason: 'completed' })
  board = engine.backstageSnapshot().board
  topic = board.topics.find((x) => x.id === b2.id)
  checkTopic(topic)
  assert.equal(topic.closed, true)
  const archived = topic.events.find((e) => e.kind === 'archived' && e.jobId === 'J-9')
  assert.ok(archived, 'branch late result is recorded as archived')
  assert.ok(!JSON.stringify(board).includes('raw-report-body'))
  assert.ok(board.events.some((e) => e.kind === 'archived' && e.jobId === 'J-9'))
  const page = inkHistory(engine.state, b2.id, null)
  assert.ok(page.rows.some((e) => e.kind === 'archived' && e.jobId === 'J-9'))
  const sessionPage = inkHistory(engine.state, 'session', null)
  assert.ok(sessionPage.rows.some((e) => e.kind === 'archived' && e.jobId === 'J-9'))
}))

test('history pages: notes-before-jobs replay resolves branch, same-time order stable, no gaps or duplicates', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ink-coord-history-'))
  try {
    const T0 = 1_800_000_000_000
    const T1 = T0 + 5
    const lines = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n'
    await writeFile(join(dir, 'branches.jsonl'), lines([
      { op: 'create', branch: { id: 'B-1', label: '线索', summary: '摘要', createdAt: T0, status: 'open', jobs: [], createdBy: 'mind', forkedFrom: 'trunk', context: { premise: '', quotes: [], facts: [] } }, at: T0 },
    ]))
    await writeFile(join(dir, 'notes.jsonl'), lines([
      { id: 'D-1', kind: 'hold', claim: '后台问了一件事', why: 'no-citation', refs: ['J-1'], conf: 'low', question: '跨日志问题？', at: T1 },
    ]))
    const jobRows = [
      { op: 'create', job: { id: 'J-1', branchId: 'B-1', label: 'job', contract: { goal: 'g', boundary: 'b' }, state: 'running', childId: 'c', createdAt: T0 }, at: T0 },
    ]
    for (let i = 1; i <= 30; i += 1) {
      jobRows.push({
        op: 'update', jobId: 'J-1',
        patch: { lastSteer: { message: `steer-${String(i).padStart(2, '0')}`, at: T1, apply: 'next_step', messageId: `m${i}` } },
        at: T1,
      })
    }
    jobRows.push({ op: 'create', job: { id: 'J-2', label: '独立作业', contract: { goal: 'solo', boundary: 'b' }, state: 'running', childId: null, createdAt: T0 }, at: T0 })
    await writeFile(join(dir, 'jobs.jsonl'), lines(jobRows))

    const store = await openStore(dir, 's1')
    const engine = new Engine({ store, sessionId: 's1' })
    const topic = engine.backstageSnapshot().board.topics.find((x) => x.id === 'B-1')
    checkTopic(topic)
    assert.ok(topic.events.length <= 24)
    assert.ok(topic.eventTotal > 24)

    const registered = []
    const fakeCtx = {
      get: (name) => (name === 'commands' ? { register: (definition) => registered.push(definition) } : undefined),
      effect: (fn) => fn(),
    }
    registerBackstageCommand(fakeCtx, new Map([['s1', engine]]))
    const command = registered[0]
    const run = async (line) => command.handler({ agent: { session: { id: 's1' } }, rawInput: line })

    const first = await run('history B-1')
    assert.equal(first.kind, 'success')
    const page1 = JSON.parse(first.text)
    assert.equal(page1.rows.length, 24)
    assert.ok(Number.isInteger(page1.nextCursor))
    assert.equal(page1.nextCursor, page1.rows[0].seq)
    let prev = null
    for (const e of page1.rows) { checkEvent(e, prev); prev = e }

    const collected = [...page1.rows]
    let cursor = page1.nextCursor
    while (cursor !== null) {
      const res = await run(`history B-1 ${cursor}`)
      assert.equal(res.kind, 'success')
      const page = JSON.parse(res.text)
      assert.ok(page.rows.length > 0)
      collected.unshift(...page.rows)
      cursor = page.nextCursor
    }
    assert.equal(collected.length, topic.eventTotal, 'paging recovers every event exactly once')
    assert.equal(new Set(collected.map((e) => e.seq)).size, collected.length)
    assert.deepEqual(collected.slice(-24), topic.events, 'short projection is the newest 24 of the same sequence')
    const asked = collected.find((e) => e.kind === 'asked')
    assert.ok(asked, 'notes replayed before jobs still resolve to J-1 branch topic')
    assert.equal(asked.jobId, 'J-1')
    const all = inkHistory(engine.state, 'B-1', null)
    assert.equal(all.rows.length, 24)
    assert.deepEqual(
      collected.filter((e) => e.kind === 'steer').map((e) => e.text),
      Array.from({ length: 30 }, (_, i) => `steer-${String(i + 1).padStart(2, '0')}`),
      'same-timestamp events keep deterministic order across pages',
    )

    const store2 = await openStore(dir, 's1')
    const engine2 = new Engine({ store: store2, sessionId: 's1' })
    assert.deepEqual(
      inkHistory(engine2.state, 'B-1', null).rows.map((e) => [e.seq, e.at, e.kind, e.ref, e.text, e.jobId]),
      inkHistory(engine.state, 'B-1', null).rows.map((e) => [e.seq, e.at, e.kind, e.ref, e.text, e.jobId]),
      'same-timestamp order and seq are stable across reload/replay',
    )
    assert.deepEqual(
      engine2.backstageSnapshot().board.topics.find((x) => x.id === 'B-1').events,
      topic.events,
    )

    const solo = await run('history J-2')
    assert.equal(solo.kind, 'success')
    const soloPage = JSON.parse(solo.text)
    assert.equal(soloPage.rows.length, 1)
    assert.equal(soloPage.rows[0].jobId, 'J-2')
    assert.ok(soloPage.rows[0].kind === 'dispatch')

    assert.match((await run('history B-99')).text, /没有这个分支/)
    assert.match((await run('history J-1')).text, /属于分支 B-1/)
    assert.match((await run('history J-99')).text, /没有这个作业/)
    assert.deepEqual(inkHistory(engine.state, 'B-1', 987654321), { rows: [], nextCursor: null })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('history cursor is positional: late earlier-timestamp insert keeps existing seq and pages complete', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ink-coord-late-insert-'))
  try {
    const store = await openStore(dir, 's1')
    await appendRecord(store, 'branches', {
      op: 'create', at: 200,
      branch: { id: 'B-1', label: 'L', summary: '', createdAt: 200, status: 'open', jobs: [], context: { premise: '', quotes: [], facts: [] } },
    })
    await appendRecord(store, 'jobs', {
      op: 'create', at: 200,
      job: { id: 'J-1', branchId: 'B-1', label: 'job', contract: { goal: 'g', boundary: 'b' }, state: 'running', childId: 'c', createdAt: 200 },
    })
    for (let i = 1; i <= 30; i += 1) {
      await appendRecord(store, 'jobs', {
        op: 'update', jobId: 'J-1', at: 300,
        patch: { lastSteer: { message: `m-${i}`, at: 300, apply: 'next_step', messageId: `id-${i}` } },
      })
    }
    const collect = (state) => {
      const rows = []
      let cursor = null
      do {
        const page = inkHistory(state, 'B-1', cursor)
        rows.unshift(...page.rows)
        cursor = page.nextCursor
      } while (cursor !== null)
      return rows
    }
    const first = inkHistory(store.state, 'B-1', null)
    assert.equal(first.rows.length, 24)
    const oldCursor = first.nextCursor
    assert.ok(Number.isSafeInteger(oldCursor))
    const before = collect(store.state)
    assert.equal(before.length, 33)
    const seqByIdentity = new Map(before.map((e) => [e.seq, `${e.at}/${e.kind}/${e.jobId}/${e.ref}/${e.text}`]))

    // 迟到记录：时间早于现有事件，但日志行号更大 -> 新 seq 不能重排或覆盖旧 seq。
    await appendRecord(store, 'notes', {
      id: 'D-1', kind: 'hold', claim: 'late', why: 'no-citation', refs: ['J-1'], conf: 'low', question: '更早的问题', at: 100,
    })
    // 同毫秒、另一份日志的迟到插入。
    await appendRecord(store, 'notes', {
      id: 'D-2', kind: 'hold', claim: 'same-ms', why: 'no-citation', refs: ['J-1'], conf: 'low', question: '同毫秒问题', at: 300,
    })
    const after = collect(store.state)
    assert.equal(after.length, 35)
    assert.equal(new Set(after.map((e) => e.seq)).size, after.length)
    for (const [seq, identity] of seqByIdentity) {
      const hit = after.find((e) => e.seq === seq)
      assert.ok(hit, `existing event seq ${seq} must survive late insert`)
      assert.equal(`${hit.at}/${hit.kind}/${hit.jobId}/${hit.ref}/${hit.text}`, identity)
    }
    assert.equal(after[0].at, 100)
    assert.equal(after[0].text, '更早的问题')
    assert.ok(after.some((e) => e.text === '同毫秒问题'))

    // 旧游标仍定位到同一事件，其更早一页包含新插入的早事件且不重复。
    const earlier = inkHistory(store.state, 'B-1', oldCursor)
    assert.ok(earlier.rows.some((e) => e.text === '更早的问题'))
    assert.ok(earlier.rows.length <= 24)
    assert.ok(earlier.rows.every((e) => !first.rows.some((x) => x.seq === e.seq)))
    assert.deepEqual(after.slice(-24), first.rows.map((e) => after.find((x) => x.seq === e.seq)))
    assert.deepEqual(inkHistory(store.state, 'B-1', 123456789), { rows: [], nextCursor: null })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('history command is strict and parsing stays pure', () => {
  assert.deepEqual(parseBackstageCommand('history B-1'), { kind: 'history', scope: 'B-1', before: null })
  assert.deepEqual(parseBackstageCommand('  history session 42 '), { kind: 'history', scope: 'session', before: 42 })
  assert.deepEqual(parseBackstageCommand('history J-12 7'), { kind: 'history', scope: 'J-12', before: 7 })
  assert.match(parseBackstageCommand('history').error, /用法/)
  assert.match(parseBackstageCommand('history B-1 2 3').error, /用法/)
  assert.match(parseBackstageCommand('history B-x').error, /scope/)
  assert.match(parseBackstageCommand('history B-0').error, /scope/)
  assert.match(parseBackstageCommand('history session abc').error, /正整数/)
  assert.match(parseBackstageCommand('history session 0').error, /正整数/)
})

test('work list prioritizes pending/executing and caps at 12; board caps topics with active delegation first', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ink-coord-limits-'))
  try {
    let now = 2000
    const engine = new Engine({ sessionId: 's1', store: await openStore(dir, 's1'), now: () => ++now })
    await engine.openBranch({ label: '主线', summary: '摘要', premise: '前提', createdBy: 'ink' })
    await engine.addJob({ id: 'J-1', branchId: 'B-1', label: 'active-old', state: 'running', childId: 'c1', contract: { goal: 'g', boundary: 'b' } })
    for (let i = 2; i <= 13; i += 1) {
      await engine.addJob({ id: `J-${i}`, branchId: 'B-1', label: `done-${i}`, state: 'done', childId: `c${i}`, contract: { goal: 'g', boundary: 'b' } })
    }
    let topic = engine.backstageSnapshot().board.topics.find((x) => x.id === 'B-1')
    checkTopic(topic)
    assert.equal(topic.workTotal, 13)
    assert.equal(topic.work.length, 12)
    assert.ok(topic.work.some((w) => w.id === 'J-1'), 'active old delegation is kept ahead of older done work')
    assert.ok(!topic.work.some((w) => w.id === 'J-2'), 'oldest completed delegation falls out of short list')

    // 13 standalone jobs/topics: the oldest active delegation still takes a visible slot.
    const standalone = []
    for (let i = 20; i < 33; i += 1) {
      const id = `J-${i}`
      await engine.addJob({ id, label: `solo-${i}`, state: i === 20 ? 'running' : 'done', childId: `c${i}`, contract: { goal: 'solo', boundary: 'b' } })
      standalone.push(id)
    }
    const board = engine.backstageSnapshot().board
    assert.ok(board.total >= 13)
    assert.equal(board.topics.length, 12)
    assert.ok(board.topics.some((x) => x.id === 'J-20'), 'active standalone job is prioritized')
    for (const t of board.topics) checkTopic(t)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
