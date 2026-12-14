/**
 * 收件箱原子回答（P1a）：answerInbox 的幂等、视图口径、重放、错误面、
 * pendingQuestion 关联，以及 steerJob 纠偏桥。风格照 test/jobs-status.test.js：
 * node:test + 真实 openStore + Engine fixture（临时目录，CLI 时钟）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openStore } from '../host/store.js'
import { Engine } from '../host/engine.js'
import { registerTools } from '../host/tools.js'

const T0 = Date.UTC(2026, 10, 1, 10, 0, 0)

async function fixture({ jobRuntime = null } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'miopiik-inbox-answer-'))
  const store = await openStore(dir, 'session-1')
  let clock = T0
  const engine = new Engine({ store, sessionId: 'session-1', now: () => clock, jobRuntime })
  return {
    dir,
    store,
    engine,
    advance(ms) { clock += ms },
    async cleanup() { await rm(dir, { recursive: true, force: true }) },
  }
}

/** 投递一条带问询的 blocking 预览，返回它对应的收件箱条目。 */
async function deliverQuestion(engine, { loopText = '测试开环', question = '要不要重试？' } = {}) {
  const loop = await engine.addLoop({ text: loopText, type: 'pending-dispatch' })
  const note = await engine.deliverNote({
    kind: 'preview',
    claim: 'J-9 超时未回（预算 20 分钟）',
    why: 'test:inbox-answer',
    refs: [loop.id],
    loops: [loop.id],
    question,
    conf: 'mid',
  }, { blocking: true })
  const item = [...engine.state.inbox.values()].find((entry) => entry.noteId === note.id)
  assert.ok(item !== undefined)
  return { loop, note, item }
}

/** 投递一条没有问询的 blocking hold（question === null）。 */
async function deliverHold(engine) {
  const note = await engine.deliverNote({
    kind: 'hold',
    claim: '后台问了一件事，我手上没有可引用的答案',
    why: 'test:inbox-answer',
    refs: [],
    conf: 'low',
  }, { blocking: true })
  const item = [...engine.state.inbox.values()].find((entry) => entry.noteId === note.id)
  assert.ok(item !== undefined)
  return { note, item }
}

async function answerRecords(ctx) {
  const text = await readFile(join(ctx.dir, 'inbox.jsonl'), 'utf8')
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line))
    .filter((record) => record.op === 'answer')
}

test('首次回答：退出待读、history 可见、status 口径与重放一致', async () => {
  const ctx = await fixture()
  try {
    const { item } = await deliverQuestion(ctx.engine)
    assert.equal(ctx.engine.status().inbox.pending, 1, '回答前算待读')
    assert.ok(ctx.engine.inboxView().previews.some((entry) => entry.item.id === item.id))
    assert.ok(ctx.engine.inboxZone('unread').some((entry) => entry.id === item.id))

    const result = await ctx.engine.answerInbox(item.id, { decision: 'retry', note: '再试一次' })
    assert.equal(result.already, false)
    assert.equal(result.decision, 'retry')
    assert.equal(result.item.status, 'answered')
    assert.deepEqual(result.item.answer, { decision: 'retry', note: '再试一次', jobId: null, at: T0, by: 'mind' })

    assert.equal(ctx.engine.status().inbox.pending, 0, 'answered 退出待读')
    assert.deepEqual(ctx.engine.inboxView().previews, [])
    assert.equal(ctx.engine.inboxZone('unread').length, 0)
    assert.ok(ctx.engine.inboxZone('history').some((entry) => entry.id === item.id), 'answered 进 history')

    const reopened = await openStore(ctx.dir, 'session-1')
    const replayed = new Engine({ store: reopened, sessionId: 'session-1', now: () => T0 })
    assert.equal(replayed.status().inbox.pending, 0, '重放后仍不算待读')
    const replayedItem = replayed.state.inbox.get(item.id)
    assert.equal(replayedItem.status, 'answered')
    assert.deepEqual(replayedItem.answer, { decision: 'retry', note: '再试一次', jobId: null, at: T0, by: 'mind' })
    assert.ok(replayed.inboxZone('history').some((entry) => entry.id === item.id))
    assert.equal((await answerRecords(ctx)).length, 1)
  } finally {
    await ctx.cleanup()
  }
})

test('幂等：第二次回答只回 already:true，账本只有一条 answer', async () => {
  const ctx = await fixture()
  try {
    const { item } = await deliverQuestion(ctx.engine)
    await ctx.engine.answerInbox(item.id, { decision: 'skip', note: '跳过这次' })
    const second = await ctx.engine.answerInbox(item.id, { decision: 'retry', note: '改主意了' })
    assert.equal(second.already, true, '已答过的条目不再落账')
    assert.equal(second.decision, 'skip', '返回第一次的决定')
    const kept = ctx.engine.state.inbox.get(item.id)
    assert.equal(kept.answer.decision, 'skip')
    assert.equal(kept.answer.note, '跳过这次')
    assert.equal(kept.status, 'answered')
    assert.equal((await answerRecords(ctx)).length, 1, '账本只追加一条 answer')
  } finally {
    await ctx.cleanup()
  }
})

test('错误面：未知条目、没有问询、未知决定都拒绝落账', async () => {
  const ctx = await fixture()
  try {
    await assert.rejects(() => ctx.engine.answerInbox('I-999', { decision: 'retry' }), /没有这条收件箱条目/)

    const hold = await deliverHold(ctx.engine)
    await assert.rejects(() => ctx.engine.answerInbox(hold.item.id, { decision: 'retry' }), /这条没有问询，不需要回答/)

    const { item } = await deliverQuestion(ctx.engine)
    await assert.rejects(() => ctx.engine.answerInbox(item.id, { decision: 'later' }), /只接受 retry\|skip\|wait/)
    await assert.rejects(() => ctx.engine.answerInbox(item.id, {}), /只接受 retry\|skip\|wait/)
    assert.equal(ctx.engine.state.inbox.get(item.id).status, 'unread', '被拒绝时不改状态')
    assert.equal((await answerRecords(ctx)).length, 0, '被拒绝时不落账')
  } finally {
    await ctx.cleanup()
  }
})

test('关联作业：pendingQuestion 记 answeredAt/answer，jobId 写 job.answerRef', async () => {
  const ctx = await fixture()
  try {
    const { item, note } = await deliverQuestion(ctx.engine)
    await ctx.engine.addJob({ id: 'J-1', label: '标点停顿', state: 'running', startedAt: T0, childId: 'child-1' })
    await ctx.engine.updateJob('J-1', {
      pendingQuestion: { question: '要不要重试？', noteId: note.id, at: T0, answeredAt: null },
    })

    const result = await ctx.engine.answerInbox(item.id, { decision: 'retry', note: '再跑一次', jobId: 'J-1' })
    assert.equal(result.already, false)
    const job = ctx.engine.state.jobs.get('J-1')
    assert.equal(job.pendingQuestion.answeredAt, T0, '命中同一条 note 的挂起问句记已答')
    assert.equal(job.pendingQuestion.answer.decision, 'retry')
    assert.deepEqual(job.answerRef, { itemId: item.id, decision: 'retry' })

    // 重放后关联仍在
    const reopened = await openStore(ctx.dir, 'session-1')
    const replayedJob = reopened.state.jobs.get('J-1')
    assert.equal(replayedJob.pendingQuestion.answeredAt, T0)
    assert.deepEqual(replayedJob.answerRef, { itemId: item.id, decision: 'retry' })
  } finally {
    await ctx.cleanup()
  }
})

test('关联作业：不传 jobId 也按 noteId 写 pendingQuestion.answeredAt，且不凭空造 answerRef', async () => {
  const ctx = await fixture()
  try {
    const { item, note } = await deliverQuestion(ctx.engine)
    await ctx.engine.addJob({ id: 'J-2', label: '另一件事', state: 'timeout', startedAt: T0, childId: 'child-2' })
    await ctx.engine.updateJob('J-2', {
      pendingQuestion: { question: '要不要重试？', noteId: note.id, at: T0, answeredAt: null },
    })
    await ctx.engine.answerInbox(item.id, { decision: 'wait' })
    const job = ctx.engine.state.jobs.get('J-2')
    assert.equal(job.pendingQuestion.answeredAt, T0)
    assert.equal(job.pendingQuestion.answer.decision, 'wait')
    assert.equal('answerRef' in job, false, '没传 jobId 不写 answerRef')
  } finally {
    await ctx.cleanup()
  }
})

test('superseded 条目：已被结果收尾，回答被拒绝且不改状态', async () => {
  const ctx = await fixture()
  try {
    const { item, loop } = await deliverQuestion(ctx.engine)
    const count = await ctx.engine.supersedeLoopInbox(loop.id)
    assert.equal(count, 1)
    assert.equal(ctx.engine.state.inbox.get(item.id).status, 'superseded')

    await assert.rejects(() => ctx.engine.answerInbox(item.id, { decision: 'retry' }), /这条已被结果收尾，不需要回答/)
    assert.equal(ctx.engine.state.inbox.get(item.id).status, 'superseded', 'superseded 不被回答改写')
    assert.equal(ctx.engine.state.inbox.get(item.id).answer, undefined)
    assert.equal((await answerRecords(ctx)).length, 0)
  } finally {
    await ctx.cleanup()
  }
})

test('steerJob：把纠偏送到宿主句柄（账本由 operator 侧记，桥不重复写）', async () => {
  const calls = []
  const runtime = {
    steer: async (jobId, message, options) => {
      calls.push({ jobId, message, options })
      return { jobId, messageId: 'msg-1', apply: options.apply }
    },
  }
  const ctx = await fixture({ jobRuntime: runtime })
  try {
    await ctx.engine.addJob({ id: 'J-1', label: '标点停顿', state: 'running', startedAt: T0, childId: 'child-1' })
    const receipt = await ctx.engine.steerJob('J-1', '把停顿放回标点处', { apply: 'immediate' })
    assert.deepEqual(calls, [{ jobId: 'J-1', message: '把停顿放回标点处', options: { apply: 'immediate' } }])
    assert.deepEqual(receipt, { jobId: 'J-1', messageId: 'msg-1', apply: 'immediate' })
    assert.equal(
      ctx.engine.state.inkTail.some((entry) => entry.kind === 'action' && String(entry.text).includes('纠偏')),
      false,
      '桥不记账：纠偏动作由 operator 侧写，避免重复',
    )

    await ctx.engine.steerJob('J-1', '再来一句')
    assert.deepEqual(calls[1].options, { apply: 'next_step' }, '默认 apply=next_step')
  } finally {
    await ctx.cleanup()
  }
})

test('steerJob 错误面：无句柄、未知作业/apply、空消息、无子会话、已结束', async () => {
  const bare = await fixture()
  try {
    await bare.engine.addJob({ id: 'J-1', label: 'x', state: 'running', startedAt: T0, childId: 'child-1' })
    await assert.rejects(() => bare.engine.steerJob('J-1', '一句话'), /当前宿主不支持纠偏/)
    await assert.rejects(() => bare.engine.steerJob('J-404', '一句话'), /没有这个作业/)
    await assert.rejects(() => bare.engine.steerJob('J-1', ''), /纠偏消息不能为空/)
    await assert.rejects(() => bare.engine.steerJob('J-1', '   '), /纠偏消息不能为空/)
    await assert.rejects(() => bare.engine.steerJob('J-1', '一句话', { apply: 'later' }), /next_step\|immediate/)

    await bare.engine.addJob({ id: 'J-2', label: 'y', state: 'running', startedAt: T0, childId: null })
    await assert.rejects(() => bare.engine.steerJob('J-2', '一句话'), /没有子会话/)

    await bare.engine.updateJob('J-1', { state: 'done' })
    await assert.rejects(() => bare.engine.steerJob('J-1', '一句话'), /已经结束/)
  } finally {
    await bare.cleanup()
  }
})

test('ink_inbox answer 工具面：decision 落到 answerInbox，重复调用返回 already', async () => {
  const ctx = await fixture()
  try {
    const loop = await ctx.engine.addLoop({ text: 'O-J-14：标点停顿', type: 'pending-dispatch' })
    await ctx.engine.deliverNote({
      kind: 'preview',
      claim: 'O-J-14 超时未回（预算 20 分钟）',
      why: 'test:tool-answer',
      refs: ['J-14'],
      loops: [loop.id],
      question: '要不要换一种做法重试？',
      conf: 'low',
    }, { blocking: true })
    const id = [...ctx.engine.state.inbox.values()][0].id
    const defs = new Map()
    registerTools({ tools: { register: (definition) => defs.set(definition.name, definition) } }, new Map([['session-1', ctx.engine]]), {}, {})
    const inbox = defs.get('ink_inbox')
    const exec = { agent: { session: { id: 'session-1' } } }
    const first = await inbox.execute({ action: 'answer', id, decision: 'skip', note: '过时了' }, exec)
    assert.equal(first.already, false)
    assert.equal(first.id, id)
    assert.equal(ctx.engine.state.inbox.get(id).status, 'answered')
    assert.equal(ctx.engine.state.inbox.get(id).answer.decision, 'skip')
    const second = await inbox.execute({ action: 'answer', id, decision: 'retry' }, exec)
    assert.equal(second.already, true)
    assert.equal(second.decision, 'skip')
    await assert.rejects(() => inbox.execute({ action: 'answer', id }, exec), /未知回答决定|retry\|skip\|wait/)
  } finally {
    await ctx.cleanup()
  }
})
