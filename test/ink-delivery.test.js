/**
 * Ink 判断的必达通道与试做门。
 * 背景：Diya 会话里 Ink 126 次「看似已解」从未进 L3；5 个 try verdict 也因为
 * 「分支上曾有 job」的永久条件一次都没派出去。这里钉住两个修复。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openStore } from '../host/store.js'
import { Engine } from '../host/engine.js'
import { dispatchDueTrials } from '../host/trials.js'

const T0 = Date.UTC(2026, 10, 1, 10, 0, 0)

const CONTRACT = {
  goal: '把标点停顿做进运行时',
  deliverables: '一个能跑的补丁',
  acceptance: '真机出声三次',
  acceptanceSample: '日志里三次答话',
  boundary: '不改主循环',
  budget: '30 分钟',
}

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'miopiik-ink-delivery-'))
  const store = await openStore(dir, 'session-1')
  let clock = T0
  const engine = new Engine({ store, sessionId: 'session-1', now: () => clock })
  return {
    dir,
    store,
    engine,
    advance(ms) { clock += ms },
    async cleanup() { await rm(dir, { recursive: true, force: true }) },
  }
}

async function observeUser(engine, text, turn = 1) {
  engine.observe({ type: 'user/message', data: { turn, source: { kind: 'user' }, content: [{ type: 'text', text }] } })
  await engine.queue
}

async function agreedTrial(engine) {
  const branch = await engine.openBranch({ label: '试做门验证', summary: '验证 Ink 的 try 能派出去' })
  await engine.updateBranchIntent(branch.id, { agreed: true, contract: CONTRACT })
  await engine.applyTrialVerdict({ branch: branch.id, verdict: 'try', refs: ['U-1'], contract: CONTRACT })
  return branch
}

test('L3 必达：suggestedClose 真的渲染成「看似已解」，并给闭合入口', async () => {
  const ctx = await fixture()
  try {
    const loop = await ctx.engine.addLoop({ text: '音节停顿时长还没定', type: 'pending-option' })
    await ctx.engine.applyConversationCompile({ closedLoops: [loop.id] })
    const l3 = ctx.engine.l3Text()
    assert.match(l3, /看似已解：L-1/)
    assert.match(l3, /ink_loops close 或 drop/)
    const snapshot = ctx.engine.assembleL3()
    assert.equal(snapshot.sections.loops[0].suggestedClose, true, 'sections 与文本同源')
  } finally {
    await ctx.cleanup()
  }
})

test('简洁回答是可选项：默认不注入风格上下文，开启 conciseReplies 才生效', async () => {
  const ctx = await fixture()
  try {
    assert.equal(ctx.engine.styleContext(), '')
    ctx.engine.config = { conciseReplies: true }
    assert.match(ctx.engine.styleContext(), /像聊天不像写报告/u)
    ctx.engine.config = { conciseReplies: false }
    assert.equal(ctx.engine.styleContext(), '')
  } finally {
    await ctx.cleanup()
  }
})

test('试做门：已完成的 job 不再永久锁死分支；在跑的 job 仍会挡', async () => {
  const ctx = await fixture()
  try {
    await observeUser(ctx.engine, '行')
    const branch = await agreedTrial(ctx.engine)
    assert.deepEqual(ctx.engine.dueTrialIntents().map((entry) => entry.id), [branch.id], '没有 job 时应可派')

    await ctx.engine.addJob({ id: 'J-1', label: '先派的一轮', branchId: branch.id, state: 'running', startedAt: T0 })
    assert.deepEqual(ctx.engine.dueTrialIntents().map((entry) => entry.id), [], '在跑时不能并发派试做')

    await ctx.engine.updateJob('J-1', { state: 'done', endedAt: T0 + 1000 })
    assert.deepEqual(ctx.engine.dueTrialIntents().map((entry) => entry.id), [branch.id], '历史 job 不应永久锁死')
  } finally {
    await ctx.cleanup()
  }
})

test('试做门：同一份批准只派一次，重放后仍然幂等', async () => {
  const ctx = await fixture()
  try {
    await observeUser(ctx.engine, '行')
    const branch = await agreedTrial(ctx.engine)
    await ctx.engine.markTrialDispatched(branch.id, { evidence: 'U-1', jobId: 'J-9' })
    assert.deepEqual(ctx.engine.dueTrialIntents(), [])
    const reopened = await openStore(ctx.dir, 'session-1')
    assert.equal(reopened.state.branches.get(branch.id).trialDispatched.evidence, 'U-1')
    assert.equal(reopened.state.branches.get(branch.id).trialDispatched.jobId, 'J-9')
  } finally {
    await ctx.cleanup()
  }
})

test('试做门：没有最新用户同意时仍然不派（授权不跨消息）', async () => {
  const ctx = await fixture()
  try {
    await observeUser(ctx.engine, '行')
    await agreedTrial(ctx.engine)
    await observeUser(ctx.engine, '先继续聊，别动手', 2)
    assert.deepEqual(ctx.engine.dueTrialIntents(), [], '旧批准不能跨新用户消息生效')
  } finally {
    await ctx.cleanup()
  }
})

test('dispatchDueTrials：派发成功后写去重标记，下一轮不再重复派', async () => {
  const ctx = await fixture()
  try {
    await observeUser(ctx.engine, '行')
    const branch = await agreedTrial(ctx.engine)
    const started = []
    const operator = {
      async start(args) {
        started.push(args.branchId)
        return { jobId: 'J-9' }
      },
    }
    const out = await dispatchDueTrials({ agent: { session: { id: 'session-1' } }, engine: ctx.engine, operator })
    assert.equal(out.length, 1)
    assert.deepEqual(started, [branch.id])
    assert.equal(ctx.engine.state.branches.get(branch.id).trialDispatched.jobId, 'J-9')
    assert.deepEqual(ctx.engine.dueTrialIntents(), [], '同一批准不重复派')
  } finally {
    await ctx.cleanup()
  }
})
