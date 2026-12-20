import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sample } from '../docs/next/canvas/sample.mjs'
import { addCoordination } from '../docs/next/canvas/coordination.mjs'
import { registerBackstageCommand } from '../host/commands.js'
import { Engine } from '../host/engine.js'
import { openStore } from '../host/store.js'

const KINDS = new Set(['clue', 'inquiry', 'link', 'judgment', 'ack', 'dispatch', 'started', 'stalled', 'timeout',
  'stopRequest', 'canceled', 'done', 'failed', 'late', 'steer', 'asked', 'answered', 'delivered', 'undelivered',
  'report', 'merged', 'abandoned', 'action', 'overdue', 'verdict', 'archived'])
const STATUSES = new Set(['starting', 'running', 'stalled', 'timeout', 'stopping', 'canceled', 'done', 'failed', 'late', 'unknown'])

function checkWork(work) {
  for (const w of work) {
    for (const key of ['id', 'label', 'goal', 'boundary', 'status', 'question', 'steer', 'reason']) assert.equal(typeof w[key], 'string', `work.${key}`)
    assert.ok(STATUSES.has(w.status), `未知状态 ${w.status}`)
    assert.equal(typeof w.attention, 'boolean')
    assert.equal(typeof w.overdue, 'boolean')
  }
}
function checkEvent(e) {
  assert.equal(typeof e.at, 'number')
  assert.ok(KINDS.has(e.kind), `未知事件 ${e.kind}`)
  for (const key of ['ref', 'text', 'jobId']) assert.equal(typeof e[key], 'string', `event.${key}`)
  assert.ok(Number.isInteger(e.seq) && e.seq > 0, '事件 seq 是正整数')
}
function checkEvents(events, total) {
  assert.ok(Array.isArray(events))
  assert.equal(events.length, Math.min(24, total))
  events.forEach((e, i) => {
    checkEvent(e)
    if (i > 0) assert.ok(e.at >= events[i - 1].at, '事件按时间升序')
  })
}
function backstage(engine, sessionId = 'example') {
  const registered = []
  registerBackstageCommand({
    get: (name) => (name === 'commands' ? { register: (def) => registered.push(def) } : undefined),
    effect: (fn) => fn(),
  }, new Map([[sessionId, engine]]))
  assert.equal(registered.length, 1)
  return (rawInput, sid = sessionId) => registered[0].handler({ agent: { session: { id: sid } }, rawInput })
}
async function walk(exec, scope, recent, total, { sameAt = null } = {}) {
  const rows = new Map(recent.map((e) => [e.seq, e]))
  let cursor = recent.length > 0 ? { seq: recent[0].seq, at: recent[0].at } : null
  const cursors = new Set()
  let crossedSameAt = false
  let pages = 0
  while (cursor !== null) {
    assert.equal(cursors.has(cursor.seq), false, '游标不能循环')
    cursors.add(cursor.seq)
    const out = await exec(`history ${scope} ${cursor.seq}`)
    assert.equal(out.kind, 'success', `${scope} history ${cursor.seq} 应成功`)
    const page = JSON.parse(out.text)
    assert.ok(Array.isArray(page.rows) && page.rows.length <= 24)
    if (pages === 0) {
      const again = await exec(`history ${scope} ${cursor.seq}`)
      assert.equal(again.kind, 'success')
      assert.deepEqual(JSON.parse(again.text), page, '同时间戳先后顺序稳定')
    }
    page.rows.forEach((row, i) => {
      checkEvent(row)
      assert.ok(row.at <= cursor.at, '只返回更早或同时间戳事件')
      assert.equal(rows.has(row.seq), false, '跨页不能重复')
      if (i > 0) assert.ok(row.at >= page.rows[i - 1].at, '页内按时间升序')
      if (sameAt !== null && row.at === sameAt) crossedSameAt = true
      rows.set(row.seq, row)
    })
    if (page.nextCursor === null) break
    assert.ok(Number.isInteger(page.nextCursor) && page.nextCursor > 0 && page.rows.length > 0)
    const next = rows.get(page.nextCursor)
    assert.ok(next !== undefined, 'nextCursor 指向本页最早显示的稳定 seq')
    cursor = { seq: next.seq, at: next.at }
    assert.ok((pages += 1) < 100)
  }
  assert.equal(rows.size, total, `${scope} 应能翻完整组事件`)
  return { rows: [...rows.values()], crossedSameAt }
}
async function snapshot(dir) {
  const out = {}
  const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue
    out[entry.name] = await readFile(join(dir, entry.name), 'utf8')
  }
  return out
}
const coordinated = (run) => sample(async ({ engine, dir }) => {
  await addCoordination(engine)
  return run({ engine, dir })
})

test('Ink 历史整合 · B-1 两条委派，question/claim 分开，stopping 未停，done 不等于采纳', () => coordinated(async ({ engine }) => {
  const board = engine.backstageSnapshot().board
  assert.ok(Array.isArray(board.events) && Number.isInteger(board.eventTotal))
  checkEvents(board.events, board.eventTotal)
  const topic = board.topics.find((t) => t.id === 'B-1')
  assert.ok(topic !== undefined, 'B-1 是真实分支主题')
  assert.equal(topic.closed, false)
  assert.equal(topic.workTotal, 2)
  assert.equal(topic.work.length, 2)
  checkWork(topic.work)
  checkEvents(topic.events, topic.eventTotal)
  const [j1, j2] = ['J-1', 'J-2'].map((id) => topic.work.find((w) => w.id === id))
  const job1 = engine.state.jobs.get('J-1')
  const job2 = engine.state.jobs.get('J-2')
  assert.equal(j1.status, 'done')
  assert.equal(j1.label, job1.label)
  assert.equal(j1.goal, job1.contract.goal)
  assert.equal(j1.boundary, job1.contract.boundary)
  assert.equal(j2.status, 'stopping')
  assert.equal(j2.reason, job2.cancelReason)
  assert.equal(j2.overdue, false)
  const answer = engine.state.notes.find((n) => n.kind === 'answer' && n.branch === 'B-1')
  const Q = answer.question
  const C = answer.claim
  const slots = [...topic.work.map((w) => ({ id: `work.${w.id}`, text: w.question })),
    ...topic.events.map((e) => ({ id: `event.${e.seq}`, text: e.text }))].filter((s) => s.text !== '')
  const qSlots = slots.filter((s) => s.text.includes(Q))
  const cSlots = slots.filter((s) => s.text.includes(C))
  assert.ok(qSlots.some((s) => !s.text.includes(C)) && cSlots.some((s) => !s.text.includes(Q)), 'answer 的 question 与 claim 分开')
  assert.equal(topic.events.some((e) => e.jobId === 'J-2' && e.kind === 'canceled'), false, 'stopping 不能报已停')
  assert.equal(topic.events.some((e) => e.kind === 'merged' || e.kind === 'archived'), false, 'done 不推断结果被采纳或关闭')
}))

test('Ink 历史整合 · 同时间戳跨页翻全、命令通道只读、隔离与非法参数', () => coordinated(async ({ engine, dir }) => {
  const T = Date.UTC(2100, 0, 1)
  engine.now = () => T
  for (let i = 3; i <= 32; i += 1) {
    await engine.addJob({
      id: `J-${i}`, branchId: 'B-1', label: `批量委派 ${i}`, state: 'running', childId: `child-${i}`,
      contract: { goal: `目标 ${i}`, boundary: '只读源码' },
    })
    await engine.updateJob(`J-${i}`, { state: 'done', stopReason: 'completed', stopConfirmed: true, endedAt: T })
  }
  await engine.addJob({
    id: 'J-99', branchId: null, label: '独立核查', state: 'running', childId: 'child-99',
    contract: { goal: '独立目标', boundary: '只读' },
  })
  engine.now = () => T + 1000
  await engine.addJob({ id: 'J-88', branchId: 'B-2', label: '另一分支专有', state: 'done', childId: 'child-88', contract: { goal: '分支隔离', boundary: '只读' } })
  const otherDir = await mkdtemp(join(tmpdir(), 'ink-history-other-'))
  try {
    const other = new Engine({ store: await openStore(otherDir, 'other'), sessionId: 'other', now: () => T })
    await other.addJob({ id: 'J-77', branchId: null, label: '其他会话绝密标记', state: 'done', contract: { goal: '隔离', boundary: '无' } })
    await other.queue
    await engine.queue
    const board = engine.backstageSnapshot().board
    checkEvents(board.events, board.eventTotal)
    const topic = board.topics.find((t) => t.id === 'B-1')
    assert.ok(topic !== undefined && topic.events.length === 24 && topic.eventTotal > 24)
    assert.ok(topic.work.length <= 12 && topic.work.length > 0)
    assert.equal(topic.work[0].id, 'J-2', '有待处理/在执行委派优先列出')
    assert.equal(topic.workTotal, 32)
    const solo = board.topics.find((t) => t.id === 'J-99')
    assert.ok(solo !== undefined, '无分支作业单独成主题')
    assert.equal(solo.work[0].id, 'J-99')
    const b2 = board.topics.find((t) => t.id === 'B-2')
    assert.ok(b2 !== undefined)
    const before = await snapshot(dir)
    const exec = backstage(engine)
    const b1 = await walk(exec, 'B-1', topic.events, topic.eventTotal, { sameAt: T })
    assert.equal(b1.crossedSameAt, true, '同时间戳的较早动作跨页可达')
    assert.ok(b1.rows.some((e) => e.jobId === 'J-1'), '较旧委派动作仍可翻到')
    assert.equal(b1.rows.some((e) => e.jobId === 'J-88' || e.text.includes('另一分支专有')), false, 'B-1 不混入 B-2 作业')
    assert.equal(b1.rows.some((e) => e.text.includes('其他会话绝密标记')), false, '不混入其他会话')
    const b2rows = await walk(exec, 'B-2', b2.events, b2.eventTotal)
    assert.ok(b2rows.rows.some((e) => e.jobId === 'J-88'))
    assert.equal(b2rows.rows.some((e) => ['J-1', 'J-2', 'J-3', 'J-99'].includes(e.jobId) || e.text.includes('批量委派')), false, 'B-2 不含 B-1/独立作业')
    const soloRows = await walk(exec, 'J-99', solo.events, solo.eventTotal)
    assert.ok(soloRows.rows.some((e) => e.jobId === 'J-99'))
    assert.equal(soloRows.rows.some((e) => e.text.includes('批量委派') || e.jobId === 'J-1'), false, '独立作业范围隔离')
    const session = await walk(exec, 'session', board.events, board.eventTotal)
    assert.ok(session.rows.some((e) => e.jobId === 'J-88') && session.rows.some((e) => e.jobId === 'J-3'))
    assert.equal(session.rows.some((e) => e.text.includes('其他会话绝密标记')), false, '会话历史不混入其他会话')
    for (const raw of ['history', 'history NOPE-404', 'history B-1 abc', 'history B-1 0', 'history B-1 -5', 'history B-1 1 junk']) {
      assert.equal((await exec(raw)).kind, 'error', `非法参数应报错：${raw}`)
    }
    assert.equal((await exec(`history B-1 ${topic.events[0].seq}`, 'ghost')).kind, 'error')
    assert.deepEqual(await snapshot(dir), before, '多次读取与非法参数不得写账本')
  } finally {
    await rm(otherDir, { recursive: true, force: true })
  }
}))

test('Ink 历史整合 · 超时后晚到，分支关闭后的 session 历史仍保留记录', () => coordinated(async ({ engine }) => {
  const exec = backstage(engine)
  const T2 = Date.UTC(2100, 1, 1)
  engine.now = () => T2
  await engine.addJob({
    id: 'J-40', branchId: 'B-1', label: '超时核查', state: 'running', childId: 'child-40',
    contract: { goal: '核查超时与晚到', boundary: '只读' },
  })
  await engine.updateJob('J-40', { state: 'timeout', timeoutAt: T2, endedAt: T2, stopConfirmed: false })
  const timed = engine.backstageSnapshot().board.topics.find((t) => t.id === 'B-1')
  assert.equal(timed.work.find((w) => w.id === 'J-40').status, 'timeout')
  assert.ok(timed.events.some((e) => e.kind === 'timeout' && e.jobId === 'J-40'))
  engine.now = () => T2 + 5000
  await engine.updateJob('J-40', { state: 'done', stopReason: 'completed', stopConfirmed: true, lateAfterTimeout: true, endedAt: T2 + 5000 })
  await engine.recordAction({ action: '晚到', target: 'O-J-40', result: 'completed', refs: ['J-40', 'B-1'] })
  const late = engine.backstageSnapshot().board.topics.find((t) => t.id === 'B-1')
  assert.ok(['late', 'done'].includes(late.work.find((w) => w.id === 'J-40').status))
  assert.ok(late.events.some((e) => e.kind === 'late' && e.jobId === 'J-40'))
  await engine.abandonBranch('B-1', { reason: '验收关闭分支' })
  await engine.recordLateBranchResult({ branchId: 'B-1', jobId: 'J-40', text: '分支关闭后才到的产出摘要', stopReason: 'completed' })
  await engine.queue
  assert.equal(engine.state.branches.get('B-1').status, 'abandoned')
  assert.equal(engine.state.branches.get('B-1').lateResults.length, 1)
  const board = engine.backstageSnapshot().board
  checkEvents(board.events, board.eventTotal)
  const closed = board.topics.find((t) => t.id === 'B-1')
  if (closed !== undefined) assert.equal(closed.closed, true)
  const session = await walk(exec, 'session', board.events, board.eventTotal)
  assert.ok(session.rows.some((e) => e.kind === 'timeout' && e.jobId === 'J-40'), '关闭后仍能翻到超时记录')
  assert.ok(session.rows.some((e) => e.kind === 'late' && e.jobId === 'J-40'), '关闭后仍能翻到晚到记录')
  assert.ok(session.rows.some((e) => e.kind === 'abandoned'), '关闭分支留在会话历史')
}))

test('Ink 历史整合 · 同分支取消后关闭，仍在等待停止的作业依旧可见', () => coordinated(async ({ engine }) => {
  const job = engine.state.jobs.get('J-2')
  assert.equal(job.cancelRequested, true)
  assert.equal(job.stopConfirmed !== true, true)
  await engine.abandonBranch('B-1', { reason: '取消等待期间关闭分支' })
  await engine.queue
  const topic = engine.backstageSnapshot().board.topics.find((t) => t.id === 'B-1')
  assert.ok(topic !== undefined, '关闭分支上等待停止的作业仍可见')
  assert.equal(topic.closed, true)
  const work = topic.work.find((w) => w.id === 'J-2')
  assert.ok(work !== undefined)
  assert.equal(work.status, 'stopping')
  assert.equal(work.reason, job.cancelReason)
  assert.equal(topic.events.some((e) => e.jobId === 'J-2' && e.kind === 'canceled'), false, '等待停止不冒报已取消')
}))
