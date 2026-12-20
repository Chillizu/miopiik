import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openStore } from '../host/store.js'
import { Engine } from '../host/engine.js'
import {
  projectAudit,
  projectBranches,
  projectCandidates,
  projectDrafts,
  projectFacts,
  projectGraph,
  projectInbox,
  projectInkContext,
  projectJobs,
  projectL3,
  projectLetter,
  projectLoops,
  readObservations,
} from '../host/projection.js'

const T0 = Date.UTC(2026, 10, 1, 10, 0, 0)

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'miopiik-projection-'))
  const store = await openStore(dir, 'session-1')
  let clock = T0
  const engine = new Engine({ store, sessionId: 'session-1', now: () => clock })
  return {
    dir,
    store,
    engine,
    async cleanup() {
      await rm(dir, { recursive: true, force: true })
    },
  }
}

async function seed(ctx) {
  const { engine } = ctx
  await engine.observe({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '帮我看一下后台账本' }] } })
  await engine.observe({
    type: 'assistant/message',
    data: { turn: 1, message: { content: [{ type: 'text', text: '好，我先整理' }] } },
  })
  await engine.addLoop({ text: '流水通道还没定', type: 'forming-intent', closureCondition: '按天翻页走通' })
  await engine.addLoop({ text: '稍后再看', type: 'pending-option' })
  await engine.addFact({ claim: '账本是 append-only JSONL', provenance: ['SPEC §2.2'], conf: 'high' })
  await engine.openBranch({ label: '甲线', summary: '验证取数', facts: ['F-1'] })
  await engine.openBranch({ label: '乙线', summary: '对照', facts: ['F-1'] })
  await engine.addJob({ id: 'J-1', label: '探测命令通道', branchId: 'B-1', state: 'running', startedAt: engine.now() })
  await engine.deliverNote({ kind: 'answer', claim: '答复：账本可审计', why: 'compile:conversation', refs: ['F-1'], branch: 'B-1', conf: 'high' })
  await engine.addDraft({ title: '取数通道设计', summary: 'audit 命令装 JSON' })
  await engine.saveBriefing({ progress: '账本铺完了', loops: 'L-1 在追', running: 'J-1 在跑', drafts: '', next: '翻页测试' })
  await engine.appendBriefingUpdate('夜里补了一条')
  await engine.advanceEpoch({ note: '换到通道验证' })
  await engine.queue
}

test('投影纯函数：聚合只扫一遍，截断与字段保持既有口径', () => {
  const loops = [
    ...Array.from({ length: 10 }, (_, i) => ({ id: `L-${i + 1}`, status: 'active', text: `t${i}`, type: 'promise' })),
    { id: 'L-11', status: 'dormant', text: 'd', type: 'promise' },
    { id: 'L-12', status: 'closed', text: 'c', type: 'promise' },
    { id: 'L-13', status: 'dropped', text: 'x', type: 'promise' },
  ]
  assert.deepEqual(projectLoops(loops), {
    active: Array.from({ length: 8 }, (_, i) => ({ id: `L-${i + 1}`, text: `t${i}`, type: 'promise' })),
    activeCount: 10,
    dormant: 1,
    closed: 2,
  })

  const facts = Array.from({ length: 15 }, (_, i) => ({
    id: `F-${i + 1}`,
    claim: `结论 ${i + 1}`,
    provenance: ['p'],
    conf: 'mid',
    source: 'ink',
  }))
  const projectedFacts = projectFacts(facts)
  assert.equal(projectedFacts.active, 15)
  assert.equal(projectedFacts.items.length, 12)
  assert.equal(projectedFacts.items[0].scope, 'session')
  assert.equal(
    projectedFacts.bytes,
    facts.reduce((sum, fact) => sum + Buffer.byteLength(`${fact.claim}${fact.provenance.join('')}`, 'utf8'), 0),
  )

  const head = 'h'.repeat(2500)
  const tail = Array.from({ length: 15 }, (_, i) => ({ kind: 'note', text: `${i}:${'t'.repeat(200)}`, refs: [`F-${i}`], at: i }))
  const inkContext = projectInkContext(head, tail, { inkHeadMaxChars: 2000 })
  assert.equal(inkContext.head.length, 2000)
  assert.equal(inkContext.headChars, 2500)
  assert.equal(inkContext.headMax, 2000)
  assert.equal(inkContext.tailCount, 15)
  assert.equal(inkContext.tail.length, 12)
  assert.equal(inkContext.tail[0].kind, 'note')
  assert.equal(inkContext.tail[0].text.length, 160)
  assert.equal(inkContext.tail[0].at, 3)

  const candidates = projectCandidates(Array.from({ length: 8 }, (_, i) => ({
    id: `N-${i}`,
    claim: `c${i}`,
    question: i === 7 ? '问？' : undefined,
    at: i,
    why: i < 6 ? 'compile:conversation' : 'other',
  })))
  assert.deepEqual(candidates.map((item) => item.id), ['N-1', 'N-2', 'N-3', 'N-4', 'N-5'])
  assert.equal(candidates.at(-1).question, null)

  const live = Array.from({ length: 7 }, (_, i) => ({
    id: `J-${i + 1}`,
    label: `任务 ${i + 1}`,
    state: 'running',
    elapsedSec: i,
  }))
  assert.deepEqual(projectJobs(live, 3), {
    running: 3,
    live: 7,
    items: live.slice(0, 5).map((job) => ({ id: job.id, label: job.label, state: job.state, elapsedSec: job.elapsedSec })),
  })

  const drafts = Array.from({ length: 7 }, (_, i) => ({ id: `P-${i + 1}`, title: `草稿 ${i + 1}`, conf: 'mid' }))
  assert.deepEqual(projectDrafts(drafts).open, 7)
  assert.equal(projectDrafts(drafts).items.length, 5)

  const branches = Array.from({ length: 7 }, (_, i) => ({
    id: `B-${i + 1}`,
    label: `线 ${i + 1}`,
    summary: 's',
    jobs: ['J-1'],
    forkedAtTurn: i,
  }))
  assert.equal(projectBranches(branches).open, 7)
  assert.equal(projectBranches(branches).items.length, 5)

  const letter = projectLetter(
    { day: 1, at: 100, progress: 'p', loops: 'l', running: 'r' },
    [
      { kind: 'overnight', afterBriefingAt: 100, at: 101, text: '更新' },
      { kind: 'overnight', afterBriefingAt: 99, at: 102, text: '不算' },
      { afterBriefingAt: 100, at: 103, text: '主体不算' },
    ],
  )
  assert.deepEqual(letter, {
    day: 1,
    progress: 'p',
    loops: 'l',
    running: 'r',
    drafts: '',
    next: '',
    updates: [{ at: 101, text: '更新' }],
  })
  assert.equal(projectLetter(null, []), null)

  assert.deepEqual(projectInbox({
    previews: [{ item: { id: 'I-1', claim: 'c', question: 'q' }, tier: 0 }],
    hiddenCount: 2,
  }), {
    pending: 3,
    previews: [{ id: 'I-1', tier: 'T0', claim: 'c', question: 'q' }],
  })
})

test('L3 投影：宿主清空、落地同文、provider 求值与当前态', () => {
  const current = { text: 'current', version: 3, generatedAt: 1 }
  assert.deepEqual(projectL3({
    current,
    landed: null,
    evaluated: { text: 'old', generatedAt: 5 },
    cleared: true,
    l3Version: 7,
  }), {
    ...current,
    text: '',
    sections: { facts: [], loops: [], inbox: [] },
    sectionsSource: 'host-cleared',
    injectedAt: null,
    landedAt: null,
    evaluatedAt: 5,
    source: 'host-cleared',
    version: null,
    currentVersion: 7,
    lagging: true,
  })

  const same = projectL3({
    current,
    landed: { text: 'same', at: 10, version: 4 },
    evaluated: { text: 'same', generatedAt: 9, version: 4, mark: 'eval' },
    cleared: false,
    l3Version: 7,
  })
  assert.equal(same.text, 'same')
  assert.equal(same.mark, 'eval')
  assert.equal(same.injectedAt, 10)
  assert.equal(same.landedAt, 10)
  assert.equal(same.evaluatedAt, 9)
  assert.equal(same.source, 'host-landed')
  assert.equal(same.sectionsSource, 'evaluated')
  assert.equal(same.version, 4)
  assert.equal(same.lagging, true)

  const provider = projectL3({
    current,
    landed: null,
    evaluated: { text: 'evaluated', generatedAt: 8, version: 2 },
    cleared: false,
    l3Version: 7,
  })
  assert.equal(provider.source, 'provider-evaluated')
  assert.equal(provider.sectionsSource, 'evaluated')
  assert.equal(provider.lagging, true)

  const plain = projectL3({ current, landed: null, evaluated: null, cleared: false, l3Version: 3 })
  assert.equal(plain.source, 'current')
  assert.equal(plain.sectionsSource, 'current')
  assert.equal(plain.lagging, false)
})

test('观测扫描：计数、最近 24 条倒序、600 字截断与轮次标签一次算完', () => {
  const observations = [
    { kind: 'assistant', at: 1, turn: 1, text: 'a-first' },
    { kind: 'user', at: 2, turn: 1, text: 'u-first-line\n  second' },
    ...Array.from({ length: 5 }, (_, i) => ({ kind: 'tool', at: 10 + i, turn: 1, text: `tool ${i}` })),
    ...Array.from({ length: 12 }, (_, i) => ({ kind: 'user', at: 20 + i, turn: i + 2, text: `u${i + 2}` })),
    ...Array.from({ length: 30 }, (_, i) => ({
      kind: 'assistant',
      at: 100 + i,
      turn: 100 + i,
      text: i === 29 ? 'z'.repeat(700) : `a${100 + i}`,
    })),
  ]
  const scanned = readObservations(observations)
  assert.deepEqual(scanned.counts, { user: 13, assistant: 31, tool: 5 })
  assert.equal(scanned.turnList.length, 43)
  assert.deepEqual(scanned.turnList[0], { turn: 1, at: 1, label: 'u-first-line', fromUser: true })
  assert.equal(scanned.recent.length, 24)
  assert.equal(scanned.recent[0].turn, 129)
  assert.equal(scanned.recent[0].text.length, 600)
  assert.equal(scanned.recent.at(-1).turn, 106)

  const graph = projectGraph({
    state: {
      branches: new Map(),
      jobs: new Map(),
      facts: new Map(),
      notes: [],
    },
    observations: scanned,
    mindEvents: [],
    counts: { activeLoops: 0, facts: 0, running: 0, drafts: 0 },
  })
  assert.equal(graph.turnsTotal, 43)
  assert.equal(graph.turnsTruncated, true)
  assert.equal(graph.turns.length, 16)
  assert.equal(graph.turns[0].turn, 114)
  assert.equal(graph.turns.at(-1).turn, 129)
})

test('审计投影：尾窗倒序、详情回调与最后 N 项保持插入顺序', () => {
  const notes = Array.from({ length: 45 }, (_, i) => ({
    id: `N-${i + 1}`,
    kind: 'answer',
    claim: `c${i + 1}`,
    at: i,
    detail: `D-${i + 1}`,
  }))
  const briefings = [
    ...Array.from({ length: 7 }, (_, i) => ({ kind: i === 1 ? undefined : 'briefing', day: i, at: i })),
    { kind: 'overnight', day: 7, at: 7 },
  ]
  const facts = new Map(Array.from({ length: 15 }, (_, i) => [`F-${i + 1}`, {
    id: `F-${i + 1}`,
    claim: `f${i + 1}`,
    createdAt: i,
    revisedAt: i + 1,
    scope: i === 0 ? 'workspace' : undefined,
    stale: i === 14,
  }]))
  const branches = new Map(Array.from({ length: 15 }, (_, i) => [`B-${i + 1}`, {
    id: `B-${i + 1}`,
    label: `b${i + 1}`,
    status: i === 14 ? 'merged' : 'open',
    createdAt: i,
    settledAt: i === 14 ? 99 : null,
  }]))
  const jobs = new Map(Array.from({ length: 15 }, (_, i) => [`J-${i + 1}`, {
    id: `J-${i + 1}`,
    label: i === 0 ? undefined : `j${i + 1}`,
    state: 'done',
    branchId: `B-${i + 1}`,
  }]))
  const observations = readObservations([
    { kind: 'user', at: 1, turn: 1, text: 'u' },
    { kind: 'assistant', at: 2, turn: 1, text: 'a' },
    { kind: 'tool', at: 3, turn: 1, text: 't' },
  ])
  const details = []
  const audit = projectAudit({ notes, briefings, facts, branches, jobs }, {
    observations,
    fullDetail: (note) => {
      details.push(note.id)
      return note.detail
    },
  })
  assert.deepEqual(Object.keys(audit), ['notes', 'briefings', 'observations', 'factEvents', 'branchEvents', 'jobs'])
  assert.equal(audit.notes.length, 40)
  assert.equal(audit.notes[0].id, 'N-45')
  assert.equal(audit.notes[0].detail, 'D-45')
  assert.equal(audit.notes.at(-1).id, 'N-6')
  assert.equal(details.length, 40)
  assert.deepEqual(audit.briefings.map((row) => row.day), [7, 6, 5, 4, 3, 2])
  assert.equal(audit.briefings[1].kind, 'briefing')
  assert.deepEqual(audit.observations, {
    user: 1,
    assistant: 1,
    tool: 1,
    recent: [
      { kind: 'assistant', at: 2, turn: 1, text: 'a' },
      { kind: 'user', at: 1, turn: 1, text: 'u' },
    ],
  })
  assert.equal(audit.factEvents.length, 12)
  assert.equal(audit.factEvents[0].id, 'F-4')
  assert.equal(audit.factEvents.at(-1).id, 'F-15')
  assert.equal(audit.factEvents.at(-1).stale, true)
  assert.equal(audit.factEvents[0].scope, 'session')
  assert.equal(audit.branchEvents.length, 12)
  assert.equal(audit.branchEvents[0].id, 'B-4')
  assert.equal(audit.branchEvents.at(-1).id, 'B-15')
  assert.equal(audit.branchEvents.at(-1).at, 99)
  assert.equal(audit.jobs.length, 10)
  assert.deepEqual(audit.jobs.map((row) => row.id), ['J-15', 'J-14', 'J-13', 'J-12', 'J-11', 'J-10', 'J-9', 'J-8', 'J-7', 'J-6'])
  assert.equal(audit.jobs.at(-1).label, 'j6')
})

test('鱼骨投影：三源依赖并集与双分支交集保持分支对顺序', () => {
  const state = {
    branches: new Map([
      ['B-1', { id: 'B-1', label: '甲', summary: 's1', status: 'open', createdAt: 10, jobs: ['J-1'], context: { facts: ['F-1'] } }],
      ['B-2', { id: 'B-2', label: '乙', summary: 's2', status: 'merged', createdAt: 20, settledAt: 25, jobs: [], mergedInto: 'N-1', context: { facts: [] } }],
      ['B-3', { id: 'B-3', label: '丙', summary: 's3', status: 'open', createdAt: 30, jobs: ['J-2'], context: { facts: [] } }],
    ]),
    jobs: new Map([
      ['J-1', { id: 'J-1', label: '任务一', state: 'done', startedAt: 11, facts: ['F-2'] }],
      ['J-2', { id: 'J-2', label: '任务二', state: 'running', startedAt: 31, facts: ['F-1'] }],
    ]),
    facts: new Map([['F-1', {}], ['F-2', {}]]),
    notes: [
      { id: 'N-1', claim: '甲线结论', branch: 'B-1', refs: ['F-1'] },
      { id: 'N-2', claim: '悬空', branch: 'B-1', refs: ['F-404'] },
      { id: 'N-3', claim: '乙线引用', branch: 'B-2', refs: ['F-2'] },
    ],
  }
  const observations = readObservations([])
  const graph = projectGraph({
    state,
    observations,
    mindEvents: [{ id: 'M-1' }],
    counts: { activeLoops: 2, facts: 2, running: 1, drafts: 3 },
  })
  assert.deepEqual(Object.keys(graph), ['turns', 'turnsTotal', 'turnsTruncated', 'events', 'branches', 'links', 'mindEvents', 'counts'])
  assert.deepEqual(graph.events.map((event) => event.id), ['fork:B-1', 'job:J-1', 'fork:B-2', 'merge:B-2', 'fork:B-3', 'job:J-2'])
  assert.deepEqual(graph.links, [
    { kind: 'shared-fact', factId: 'F-2', between: ['B-1', 'B-2'] },
    { kind: 'shared-fact', factId: 'F-1', between: ['B-1', 'B-3'] },
  ])
  const merged = graph.branches.find((node) => node.id === 'B-2')
  assert.equal(merged.mergeClaim, '甲线结论')
  assert.equal(merged.mergeAt, 25)
  assert.deepEqual(graph.counts, { activeLoops: 2, facts: 2, running: 1, drafts: 3 })
  assert.deepEqual(graph.mindEvents, [{ id: 'M-1' }])
})

test('Engine 快照：字段顺序不变、view.widgets 移除、重复调用稳定且不改账本状态', async () => {
  const ctx = await fixture()
  try {
    await seed(ctx)
    const before = structuredClone(ctx.engine.state)
    const snapshot = ctx.engine.backstageSnapshot()
    assert.deepEqual(Object.keys(snapshot), [
      'board', 'inkContext', 'candidates', 'l3', 'epoch', 'day', 'loops', 'facts',
      'inbox', 'jobs', 'letter', 'drafts', 'graph', 'branches', 'audit',
    ])
    assert.equal('view' in snapshot, false)
    assert.deepEqual(Object.keys(snapshot.inkContext), ['head', 'headChars', 'headMax', 'tail', 'tailCount'])
    assert.deepEqual(Object.keys(snapshot.loops), ['active', 'activeCount', 'dormant', 'closed'])
    assert.deepEqual(Object.keys(snapshot.facts), ['active', 'bytes', 'items'])
    assert.deepEqual(Object.keys(snapshot.inbox), ['pending', 'previews'])
    assert.deepEqual(Object.keys(snapshot.jobs), ['running', 'live', 'items'])
    assert.deepEqual(Object.keys(snapshot.letter), ['day', 'progress', 'loops', 'running', 'drafts', 'next', 'updates'])
    assert.deepEqual(Object.keys(snapshot.drafts), ['open', 'items'])
    assert.deepEqual(Object.keys(snapshot.graph), ['turns', 'turnsTotal', 'turnsTruncated', 'events', 'branches', 'links', 'mindEvents', 'counts'])
    assert.deepEqual(Object.keys(snapshot.graph.counts), ['activeLoops', 'facts', 'running', 'drafts'])
    assert.deepEqual(Object.keys(snapshot.branches), ['open', 'items'])
    assert.deepEqual(Object.keys(snapshot.audit), ['notes', 'briefings', 'observations', 'factEvents', 'branchEvents', 'jobs'])
    assert.deepEqual(Object.keys(snapshot.audit.observations), ['user', 'assistant', 'tool', 'recent'])

    assert.equal(snapshot.loops.activeCount, 2)
    assert.equal(snapshot.facts.active, 1)
    assert.equal(snapshot.jobs.running, 1)
    assert.equal(snapshot.jobs.live, 1)
    assert.equal(snapshot.drafts.open, 1)
    assert.equal(snapshot.letter.updates.length, 1)
    assert.equal(snapshot.candidates.length, 1)
    assert.equal(snapshot.candidates[0].claim, '答复：账本可审计')
    assert.equal(snapshot.graph.counts.activeLoops, 2)
    assert.equal(snapshot.graph.counts.facts, 1)
    assert.equal(snapshot.graph.counts.running, 1)
    assert.equal(snapshot.graph.counts.drafts, 1)

    const again = ctx.engine.backstageSnapshot()
    assert.deepEqual(again, snapshot)
    assert.deepEqual(ctx.engine.state, before, '读取投影不能改账本状态')
  } finally {
    await ctx.cleanup()
  }
})

test('Engine 快照：审计、鱼骨、画板与重开回放一致', async () => {
  const ctx = await fixture()
  try {
    await seed(ctx)
    const snapshot = ctx.engine.backstageSnapshot()
    assert.ok(snapshot.board.topics.some((topic) => topic.id === 'B-1'), '画板要包含活跃分支')
    assert.deepEqual(snapshot.graph.links, [
      { kind: 'shared-fact', factId: 'F-1', between: ['B-1', 'B-2'] },
    ])
    assert.ok(snapshot.graph.branches.some((branch) => branch.id === 'B-1' && branch.jobs.length === 1))
    assert.ok(snapshot.audit.notes.some((note) => note.claim === '答复：账本可审计'))
    assert.deepEqual(snapshot.audit.observations.recent.map((entry) => entry.kind), ['assistant', 'user'])
    assert.equal(snapshot.audit.jobs.length, 1)
    assert.equal(snapshot.audit.jobs[0].id, 'J-1')
    assert.ok(snapshot.audit.branchEvents.some((branch) => branch.id === 'B-1'))

    await ctx.engine.queue
    const reopenedStore = await openStore(ctx.dir, 'session-1')
    const reopened = new Engine({ store: reopenedStore, sessionId: 'session-1', now: () => T0 })
    const restored = reopened.backstageSnapshot()
    assert.deepEqual(restored.board, snapshot.board, '画板回放不改写')
    assert.deepEqual(restored.graph.links, snapshot.graph.links)
    assert.deepEqual(restored.graph.branches, snapshot.graph.branches)
    assert.deepEqual(
      restored.audit.notes.map((note) => [note.id, note.claim]),
      snapshot.audit.notes.map((note) => [note.id, note.claim]),
    )
    assert.equal(restored.facts.active, snapshot.facts.active)
    assert.equal(restored.loops.activeCount, snapshot.loops.activeCount)
  } finally {
    await ctx.cleanup()
  }
})
