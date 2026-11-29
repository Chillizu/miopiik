import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openStore } from '../host/store.js'
import { Engine } from '../host/engine.js'
import { registerTools } from '../host/tools.js'

const T0 = Date.UTC(2026, 10, 1, 10, 0, 0)

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'miopiik-l3-collab-'))
  const store = await openStore(dir, 'session-1')
  let clock = T0
  const engine = new Engine({ store, sessionId: 'session-1', now: () => clock, config: { conversationCompile: true } })
  return {
    dir,
    store,
    engine,
    advance(ms) { clock += ms },
    async cleanup() { await rm(dir, { recursive: true, force: true }) },
  }
}

const tick = async (n = 6) => { for (let i = 0; i < n; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)) }

test('L3：按预算装，不固定 2/3 条；未内联的留计数与按需入口', async () => {
  const ctx = await fixture()
  try {
    for (let index = 1; index <= 8; index += 1) {
      const loop = await ctx.engine.addLoop({ text: `决定 ${index}`, type: 'pending-option' })
      await ctx.engine.deliverNote({
        kind: 'preview',
        claim: `第 ${index} 个决定：这是一条很长很长的待决事项，用来把预算撑满，避免固定条数截断`,
        why: 'test:budget',
        refs: [loop.id],
        loops: [loop.id],
        question: '要不要现在处理？',
        conf: 'mid',
      }, { blocking: true })
    }
    const snapshot = ctx.engine.assembleL3()
    assert.equal(ctx.engine.inboxView({ all: true }).previews.length, 8)
    assert.ok(snapshot.sections.inbox.length < 8, 'sections 是预算内的分节，不是全量')
    assert.ok(snapshot.text.includes('未展开'), `应有按需入口：${snapshot.text}`)
    const decisionLines = snapshot.text.split('\n').filter((line) => line.startsWith('[需你决定]') && !line.includes('未展开'))
    assert.ok(decisionLines.length < 8, '预算装不下全部')
    assert.ok(decisionLines.length >= 1, '至少给一条')
  } finally {
    await ctx.cleanup()
  }
})

test('L3：动作/分支 ID 第一次出现带短标签', async () => {
  const ctx = await fixture()
  try {
    const branch = await ctx.engine.openBranch({ label: 'L3 进度条', summary: '把简报做成可点开的进度条' })
    await ctx.engine.addJob({ id: 'J-1', label: '改 L3', branchId: branch.id, state: 'running' })
    await ctx.engine.recordAction({ action: '派发', target: 'O-J-1', result: '改 L3', refs: ['J-1', branch.id] })
    await ctx.engine.finishTurn(1)
    const text = ctx.engine.l3Text()
    assert.match(text, /\[简报\]/)
    assert.match(text, /J-1「改 L3」/)
    assert.match(text, /B-1「L3 进度条」/)
  } finally {
    await ctx.cleanup()
  }
})

test('Mind 可以选择接回结果、打开阻塞或缓读，并沿原分支找回来', async () => {
  const ctx = await fixture()
  try {
    const { engine } = ctx
    const branch = await engine.openBranch({ label: '试做对话入口' })
    await engine.addJob({ id: 'J-1', label: '试做', branchId: branch.id, childId: 'child-1', state: 'running' })
    await Promise.all([
      engine.deliverNote({
        kind: 'preview', claim: '入口小样有结果了', question: '要现在看吗？', why: 'compile:operator-result',
        refs: ['J-1'], branch: branch.id, detail: '小样详情',
      }),
      engine.answerOperatorQuestion({ question: '下一步应该采用哪种权限？', childId: 'child-1' }),
    ])
    const registered = []
    registerTools({ tools: { register: (definition) => registered.push(definition) } }, new Map([['session-1', engine]]))
    const inbox = registered.find((tool) => tool.name === 'ink_inbox')
    const exec = { agent: { session: { id: 'session-1' } } }
    const snapshot = engine.l3Text()
    const { previews } = await inbox.execute({ action: 'list' }, exec)
    const result = previews.find((item) => !item.blocking)
    const blocker = previews.find((item) => item.blocking)
    assert.equal(previews.length, 2)
    assert.equal(result.branch, branch.id)
    assert.equal(blocker.branch, branch.id)
    assert.ok(snapshot.split('\n').some((line) => line.startsWith(`[简报] ${result.id}`) && line.includes(branch.label)))
    assert.ok(snapshot.split('\n').some((line) => line.startsWith(`[需你决定] ${blocker.id}`) && line.includes(branch.label)))

    const opened = await inbox.execute({ action: 'open', id: result.id }, exec)
    const openedBlocker = await inbox.execute({ action: 'open', id: blocker.id }, exec)
    assert.notEqual(opened.note.id, openedBlocker.note.id)
    assert.equal(opened.detail, '小样详情')
    assert.match(openedBlocker.detail, /下一步应该采用哪种权限/)
    await inbox.execute({ action: 'defer', id: result.id }, exec)
    assert.ok(engine.l3Text().includes(blocker.id))
    assert.ok(!engine.l3Text().includes(result.id))
    assert.deepEqual((await inbox.execute({ action: 'list' }, exec)).previews.map((item) => item.id), [blocker.id])
    assert.ok((await inbox.execute({ action: 'list', all: true }, exec)).previews.some((item) => item.id === result.id))
    assert.equal((await inbox.execute({ action: 'list', zone: 'history' }, exec)).items[0].id, result.id)

    const replayed = new Engine({ store: await openStore(ctx.dir, 'session-1'), sessionId: 'session-1' })
    assert.equal(replayed.inboxZone('history')[0].id, result.id)
    assert.equal((await replayed.openInboxItem(result.id)).detail, '小样详情')
    assert.ok(!replayed.l3Text().includes(result.id))
  } finally {
    await ctx.cleanup()
  }
})

test('L3：预装配 -> 注入版本 -> 新变更滞后；宿主落地后「所见」用落地版', async () => {
  const ctx = await fixture()
  try {
    const firstLoop = await ctx.engine.addLoop({ text: '先做一个原型', type: 'pending-option' })
    await ctx.engine.deliverNote({
      kind: 'preview',
      claim: '先做一个原型',
      why: 'test:injected',
      refs: [firstLoop.id],
      loops: [firstLoop.id],
      question: '要不要先做原型？',
      conf: 'mid',
    })
    await ctx.engine.finishTurn(1)
    const injected = ctx.engine.l3Text()
    assert.ok(injected.length > 0)
    assert.equal(ctx.engine.l3Prepared.text, injected)

    const secondLoop = await ctx.engine.addLoop({ text: '第二个决定', type: 'pending-option' })
    await ctx.engine.deliverNote({
      kind: 'preview',
      claim: '第二个决定',
      why: 'test:injected',
      refs: [secondLoop.id],
      loops: [secondLoop.id],
      question: '要不要一起做？',
      conf: 'mid',
    })
    const lagging = ctx.engine.backstageSnapshot().l3
    assert.equal(lagging.text, injected, '所见先显示已求值/注入的那版')
    assert.equal(lagging.source, 'provider-evaluated')
    assert.equal(lagging.lagging, true)

    const fresh = ctx.engine.l3Text()
    const after = ctx.engine.backstageSnapshot().l3
    assert.equal(after.text, fresh)
    assert.equal(after.lagging, false)

    ctx.engine.observe({
      type: 'user/message',
      data: {
        source: {
          kind: 'runtime-context',
          sections: [{ name: 'miopiik:l3', text: '[历史] 宿主落地的版本' }],
        },
      },
    })
    const landed = ctx.engine.backstageSnapshot().l3
    assert.equal(landed.source, 'host-landed')
    assert.equal(landed.text, '[历史] 宿主落地的版本')
    assert.ok(landed.injectedAt !== null)

    // 下一次完整快照只有其他 provider：L3 应清空，不能回退到旧文字。
    ctx.engine.observe({
      type: 'user/message',
      data: { source: { kind: 'runtime-context', sections: [{ name: 'other:provider', text: '只有别的区块' }] } },
    })
    const cleared = ctx.engine.backstageSnapshot().l3
    assert.equal(cleared.source, 'host-cleared')
    assert.equal(cleared.text, '')
  } finally {
    await ctx.cleanup()
  }
})

test('快发：第 1 轮编译忙时第 2 轮进入 fold，待编译输入不丢', async () => {
  const ctx = await fixture()
  try {
    ctx.engine.ctx = {}
    const calls = []
    let releaseFirst
    const gate = new Promise((resolve) => { releaseFirst = resolve })
    ctx.engine.runConversationPass = async (payload) => {
      calls.push(payload)
      if (calls.length === 1) await gate
    }

    ctx.engine.observe({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第一步先聊原型' }] } })
    ctx.engine.observe({ type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '好，先记下' }] } } })
    await ctx.engine.queue
    await ctx.engine.finishTurn(1)
    await tick()
    assert.equal(calls.length, 1, '第 1 轮编译已开始')

    ctx.engine.observe({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '留一个新问题给明天。先这样' }] } })
    ctx.engine.observe({ type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: '好，先收着' }] } } })
    await ctx.engine.queue
    await ctx.engine.finishTurn(2)
    await tick()
    assert.equal(ctx.engine._conversationPassBusy, true, '第 1 轮仍忙')
    assert.ok(ctx.engine._conversationPassPending !== null, '第 2 轮输入被留住')
    assert.ok(ctx.engine._conversationPassPending.utterances.some((entry) => entry.text.includes('留一个新问题')))

    ctx.engine.observe({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '刚想起来，再加一句详情。' }] } })
    ctx.engine.observe({ type: 'assistant/message', data: { turn: 3, message: { content: [{ type: 'text', text: '好，补上' }] } } })
    await ctx.engine.queue
    await ctx.engine.finishTurn(3)
    await tick()
    assert.ok(ctx.engine._conversationPassPending.utterances.some((entry) => entry.text.includes('留一个新问题')))
    assert.ok(ctx.engine._conversationPassPending.utterances.some((entry) => entry.text.includes('加一句详情')))

    releaseFirst()
    await tick(12)
    assert.equal(calls.length, 2, '第 2/3 轮最终被编译')
    assert.ok(calls[1].utterances.some((entry) => entry.text.includes('留一个新问题')))
    assert.ok(calls[1].utterances.some((entry) => entry.text.includes('加一句详情')))
  } finally {
    await ctx.cleanup()
  }
})

test('折叠批准在宿主契约缺失时保留原上下文，不调用 compaction', async () => {
  const ctx = await fixture()
  try {
    await ctx.engine.observe({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '这一段聊完了，可以折一下' }] } })
    await ctx.engine.queue
    const registered = []
    let compactCalls = 0
    const fakeCtx = {
      tools: { register: (definition) => registered.push(definition) },
      get: () => ({ serviceFor: () => ({ compactRegion: async () => { compactCalls += 1; return { seq: 99 } } }) }),
    }
    registerTools(fakeCtx, new Map([['session-1', ctx.engine]]), undefined, {})
    const foldTool = registered.find((entry) => entry.name === 'ink_fold')
    assert.ok(foldTool !== undefined)
    const exec = { agent: { session: { id: 'session-1', surface: { nodes: [10, 11, 12] } } } }
    await foldTool.execute({ action: 'propose' }, exec)
    const proposal = ctx.engine.pendingFold()
    assert.deepEqual(proposal.boundary, { startSeq: 10, endSeq: 12 })
    const out = await foldTool.execute({ action: 'approve' }, exec)
    assert.equal(out.contextReplaced, false)
    assert.equal(out.reason, 'host-no-approved-archive-contract')
    assert.equal(out.proposal.status, 'approved')
    assert.equal(compactCalls, 0, '无安全契约时不得调用 compactRegion')
  } finally {
    await ctx.cleanup()
  }
})
