import test from 'node:test'
import assert from 'node:assert/strict'
import { sample } from '../docs/next/canvas/sample.mjs'
import { parseConversationOutput } from '../host/converse.js'
import { Engine } from '../host/engine.js'
import { inkBoard } from '../host/ink-board.js'
import { openStore } from '../host/store.js'

test('Ink 工作台 · 有出处的关联持久化，下一轮读回，不结算事实或启动任务', () =>
  sample(async ({ engine, dir, empty, first, second, third }) => {
    assert.equal(empty.board.total, 0)
    const board = engine.backstageSnapshot().board
    const [a, b] = board.topics
    assert.equal(a.origin, 'ink-compile')
    assert.equal(a.link.target, b.id)
    assert.deepEqual(a.link.refs, [second, third])
    assert.equal(a.linkedQuestion, b.question)
    assert.deepEqual(a.judgment.refs, [third])
    assert.equal(board.sources[first].role, 'user')
    assert.equal(b.observation.inspectionAuthorized, false)
    const updated = engine.state.branches.get(a.id).updatedAt
    await engine.recordInkConnection({ from: a.id, ...a.link })
    assert.equal(engine.state.branches.get(a.id).updatedAt, updated)
    const restored = new Engine({ ctx: {}, store: await openStore(dir, 'example'), sessionId: 'example' })
    assert.deepEqual(restored.backstageSnapshot().board, board)
    const output = restored.buildConversationPassInput(4)
    assert.deepEqual(output.branches.find(x => x.branch === a.id).connection, a.link)
    assert.equal(restored.state.jobs.size, 0)
    assert.equal(restored.listFacts().length, 0)
  }))

test('Ink 工作台 · 换前提后旧关联与晚到的写入均失效，撤回分支不再显示', () =>
  sample(async ({ engine, second }) => {
    const [a, b] = engine.backstageSnapshot().board.topics
    const before = engine.backstageSnapshot().board
    await engine.recordInkConnection({ ...a.link, from: a.id, reason: '伪造来源', refs: ['U-999'] })
    assert.deepEqual(engine.backstageSnapshot().board, before)
    await engine.applyInquiry({ branch: b.id, question: '跳过之后是否可以补邀？', refs: [second],
      decisionImpact: '是否需要补充邀请提示', materials: ['unavailable.md'] })
    await engine.recordInkConnection({ ...a.link, from: a.id, reason: '迟到的旧建议' })
    assert.equal(engine.state.branches.get(a.id).connection.reason, a.link.reason)
    assert.equal(engine.backstageSnapshot().board.topics.find(t => t.id === a.id).link, null)
    engine.ctx = {}
    assert.equal(engine.buildConversationPassInput(5).branches.find(t => t.branch === a.id).connection, null)
    await engine.abandonBranch(b.id)
    assert.equal(engine.backstageSnapshot().board.total, 1)
  }))

test('Ink 工作台 · 拒绝自连、虚构问题和无出处关联，修订号由主机决定', () => {
  const questions = ['B-1','B-2'].map(branch => ({ branch, inquiry: { revision: 4 } }))
  const parse = overrides => parseConversationOutput(JSON.stringify({
    connection: { from: 'B-1', target: 'B-2', refs: ['U-1'], reason: '待确认', ...overrides },
  }), ['U-1'], [], questions)
  assert.equal(parse({ target: 'B-1' }), null)
  assert.equal(parse({ from: 'B-3' }), null)
  assert.equal(parse({ refs: ['U-2'] }), null)
  assert.equal(parse({ reason: '  ' }), null)
  assert.equal(parse({ targetRevision: 8 }).connection.targetRevision, 4)
})

test('Ink 工作台 · 限制显示数量和原文长度，工具输出不作引文', () => {
  const branches = new Map(Array.from({ length: 14 }, (_, id) => [id, {
    id, status: 'open', inquiry: { question: 'q', refs: ['U-1', 'U-2'] }, updatedAt: id,
  }]))
  const board = inkBoard({ branches, observations: [
    { seq: 1, kind: 'tool', text: 'secret' }, { seq: 2, kind: 'assistant', text: '问'.repeat(600) },
  ] })
  assert.equal(board.total, 14)
  assert.equal(board.topics.length, 12)
  assert.equal(board.topics[0].id, 13)
  assert.equal(board.sources['U-1'], undefined)
  assert.equal(board.sources['U-2'].text.length, 480)
  assert.equal(board.sources['U-2'].truncated, true)
})

test('Ink 工作台 · 只留线索也能按来源回读，模型填的引语不冒充原话', () =>
  sample(async ({ engine, first, dir }) => {
    await engine.applyConversationCompile({
      workBranch: { label: '语言理解', summary: '按钮文案是否易懂？', quotes: ['虚构的原话'], refs: [first] },
    })
    const restored = new Engine({ store: await openStore(dir, 'example'), sessionId: 'example' })
    const board = restored.backstageSnapshot().board
    const clue = board.topics[0]
    assert.equal(clue.label, '语言理解')
    assert.equal(clue.question, undefined)
    assert.deepEqual(clue.refs, [first])
    assert.match(board.sources[first].text, /不知道该点哪儿/)
    assert.doesNotMatch(JSON.stringify(board), /虚构的原话/)
    assert.equal(restored.state.jobs.size, 0)
  }))
