/**
 * 作业可见面（P0）：status.jobs / L3 [作业] 行 / tail / cancel 桥 / 跨天简报。
 * 这些断言对应 2026-12 改善计划 §5 的 P0 验收：有 running 时 L3 有作业行，
 * 且作业行不被简报预算挤掉；取消只经宿主句柄；跨天素材不再是死记录。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openStore } from '../host/store.js'
import { Engine, dayLabel } from '../host/engine.js'
import { registerTools } from '../host/tools.js'

const DAY = 24 * 60 * 60 * 1000
const T0 = Date.UTC(2026, 10, 1, 10, 0, 0)

async function fixture({ jobRuntime = null } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'miopiik-jobs-'))
  const store = await openStore(dir, 'session-1')
  let clock = T0
  const engine = new Engine({ store, sessionId: 'session-1', now: () => clock, jobRuntime })
  return {
    dir,
    store,
    engine,
    advance(ms) { clock += ms },
    setClock(value) { clock = value },
    async cleanup() { await rm(dir, { recursive: true, force: true }) },
  }
}

async function addRunning(engine, id = 'J-1', extra = {}) {
  await engine.addJob({
    id,
    label: '标点停顿做进运行时',
    loopId: 'L-1',
    branchId: null,
    state: 'running',
    startedAt: T0,
    endedAt: null,
    stopReason: null,
    ...extra,
  })
}

test('status.jobs：列出在途作业、已跑时长、能否停止；不带契约等大字段', async () => {
  const ctx = await fixture()
  try {
    await ctx.engine.addJob({
      id: 'J-1',
      label: '改 L3',
      state: 'running',
      startedAt: T0,
      contract: { goal: '大字段不该出现在视图里', deliverables: 'x' },
      childId: 'child-1',
    })
    ctx.advance(90 * 1000)
    const jobs = ctx.engine.status().jobs
    assert.equal(jobs.live, 1)
    assert.equal(jobs.running, 1)
    assert.equal(jobs.items[0].id, 'J-1')
    assert.equal(jobs.items[0].elapsedSec, 90)
    assert.equal(jobs.items[0].stopAvailable, false, '没有宿主句柄时应显示不可停')
    assert.equal('contract' in jobs.items[0], false)
    assert.equal('childId' in jobs.items[0], false)
  } finally {
    await ctx.cleanup()
  }
})

test('L3 [作业] 行：running ≥60s 才出现，带已跑分钟与停止能力', async () => {
  const ctx = await fixture()
  try {
    await addRunning(ctx.engine)
    assert.doesNotMatch(ctx.engine.l3Text(), /\[作业\]/, '刚派的不回声')
    ctx.advance(3 * 60 * 1000)
    const l3 = ctx.engine.l3Text()
    assert.match(l3, /\[作业\] J-1/)
    assert.match(l3, /已跑 3 分钟/)
    assert.match(l3, /无停止入口/)
  } finally {
    await ctx.cleanup()
  }
})

test('L3 作业行有独立预算：简报预算被撑满时作业行仍在', async () => {
  const ctx = await fixture()
  try {
    const loop = await ctx.engine.addLoop({ text: '预算测试', type: 'pending-option' })
    for (let index = 1; index <= 4; index += 1) {
      await ctx.engine.deliverNote({
        kind: 'preview',
        claim: `第 ${index} 个决定：这是一条很长很长的待决事项，用来把四百字预算撑满，避免作业行被挤掉`,
        why: 'test:budget',
        refs: [loop.id],
        loops: [loop.id],
        question: '要不要现在处理？',
        conf: 'mid',
      }, { blocking: true })
    }
    await addRunning(ctx.engine, 'J-9')
    ctx.advance(5 * 60 * 1000)
    const l3 = ctx.engine.l3Text()
    assert.match(l3, /\[作业\] J-9/, `作业行被预算挤掉了：\n${l3}`)
    assert.ok(l3.split('\n').length <= 12, '不超过 12 行上限')
  } finally {
    await ctx.cleanup()
  }
})

test('L3 缓存键包含作业分钟桶：回合结束后分钟数继续走', async () => {
  const ctx = await fixture()
  try {
    await addRunning(ctx.engine)
    ctx.advance(60 * 1000)
    ctx.engine.prepareL3()
    assert.match(ctx.engine.l3Text(), /已跑 1 分钟/)
    ctx.advance(6 * 60 * 1000)
    assert.match(ctx.engine.l3Text(), /已跑 7 分钟/, '分钟数不能冻结在预装配时刻')
  } finally {
    await ctx.cleanup()
  }
})

test('stalled / timeout 在 L3 里有不同文案，且都标出是否可停', async () => {
  const ctx = await fixture()
  try {
    await addRunning(ctx.engine, 'J-1')
    ctx.advance(2 * 60 * 1000)
    await ctx.engine.updateJob('J-1', { state: 'stalled', stalledAt: T0 + 60 * 1000 })
    assert.match(ctx.engine.l3Text(), /没新动静，仍在跑/)
    await ctx.engine.updateJob('J-1', { state: 'timeout', endedAt: T0 + 2 * 60 * 1000 })
    const l3 = ctx.engine.l3Text()
    assert.match(l3, /已超硬预算/)
    assert.match(l3, /结果可能晚到/)
  } finally {
    await ctx.cleanup()
  }
})

test('取消只走宿主句柄，并在账本留一笔；没有句柄时明确报不支持', async () => {
  const calls = []
  const runtime = {
    inspect: () => ({ lastActivityAt: T0, lastFile: 'daemon.py', lastLogLine: 'writing', tail: ['a', 'b'] }),
    tail: (jobId, lines) => ['a', 'b'].slice(-lines),
    cancel: async (jobId, options) => {
      calls.push({ jobId, options })
      return { jobId, canceled: true, stoppedAt: T0 }
    },
  }
  const ctx = await fixture({ jobRuntime: runtime })
  try {
    await addRunning(ctx.engine, 'J-14')
    const report = ctx.engine.status().jobs
    assert.equal(report.items[0].stopAvailable, true)
    assert.equal(report.items[0].lastFile, 'daemon.py')
    const receipt = await ctx.engine.cancelJob('J-14', '用户在出声')
    assert.equal(receipt.canceled, true)
    assert.deepEqual(calls, [{ jobId: 'J-14', options: { reason: '用户在出声' } }])
    assert.equal(ctx.engine.jobTail('J-14', 1)[0], 'b')
  } finally {
    await ctx.cleanup()
  }
  const bare = await fixture()
  try {
    await addRunning(bare.engine, 'J-2')
    await assert.rejects(() => bare.engine.cancelJob('J-2'), /宿主不支持取消/)
  } finally {
    await bare.cleanup()
  }
})

test('简报 progress 跳过招呼语，取第一个有信息量的段落', async () => {
  const ctx = await fixture()
  try {
    ctx.engine.observe({
      type: 'assistant/message',
      data: {
        turn: 1,
        message: {
          content: [{
            type: 'text',
            text: 'Ciallo~~\n\n## 联调结果\n\nMOSS 声线接进主程序了，三次真机出声都记在日志里。',
          }],
        },
      },
    })
    await ctx.engine.queue
    await ctx.engine.foldDay(Math.floor(T0 / DAY))
    const materials = ctx.engine.state.briefings.find((record) => record.kind === 'auto-materials')
    assert.ok(materials !== undefined)
    assert.doesNotMatch(materials.progress, /Ciallo/)
    assert.match(materials.progress, /联调结果|MOSS 声线/)
  } finally {
    await ctx.cleanup()
  }
})

test('跨天：finishTurn 同时补 hard-break，L3 带盘外素材与可读日期', async () => {
  const ctx = await fixture()
  try {
    ctx.engine.observe({
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '今天先到这里' }] },
    })
    ctx.engine.observe({
      type: 'assistant/message',
      data: { turn: 1, message: { content: [{ type: 'text', text: 'Ciallo~~\n\n分支上下文切片做完了，明天接草稿态派发。' }] } },
    })
    await ctx.engine.queue
    ctx.advance(DAY)
    ctx.engine.observe({
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第二天继续' }] },
    })
    await ctx.engine.queue
    await ctx.engine.finishTurn(2)
    const kinds = ctx.engine.state.briefings.map((record) => record.kind)
    assert.ok(kinds.includes('auto-materials'), '盘外素材要写')
    assert.ok(kinds.includes('hard-break'), '跨夜常驻也要补断点记录')
    const l3 = ctx.engine.l3Text()
    assert.match(l3, /盘外素材/)
    assert.match(l3, /上次停在 \d{2}-\d{2}/)
    assert.doesNotMatch(l3, /第 20800 天/)
    assert.match(dayLabel(Math.floor(T0 / DAY)), /^\d{2}-\d{2}$/)
  } finally {
    await ctx.cleanup()
  }
})

test('晚到结果收尾：同开环的超时问句标 supersededBy=late-result 且重放存活', async () => {
  const ctx = await fixture()
  try {
    const loop = await ctx.engine.addLoop({ text: 'O-J-14：标点停顿', type: 'pending-dispatch' })
    await ctx.engine.deliverNote({
      kind: 'preview',
      claim: 'O-J-14 超时未回（预算 20 分钟）',
      why: 'test:timeout',
      refs: ['J-14'],
      loops: [loop.id],
      question: '要不要换一种做法重试？',
      conf: 'low',
    }, { blocking: true })
    const count = await ctx.engine.supersedeLoopInbox(loop.id)
    assert.equal(count, 1)
    const item = [...ctx.engine.state.inbox.values()][0]
    assert.equal(item.status, 'superseded')
    assert.equal(item.supersededBy, 'late-result')
    const reopened = await openStore(ctx.dir, 'session-1')
    const replayed = [...reopened.state.inbox.values()][0]
    assert.equal(replayed.status, 'superseded')
    assert.equal(replayed.supersededBy, 'late-result')
  } finally {
    await ctx.cleanup()
  }
})

test('briefingMaterials 的 running 带时长与停止能力，不再漏 stalled', async () => {
  const runtime = { inspect: () => ({ lastActivityAt: T0, lastFile: null, lastLogLine: null, tail: [] }), tail: () => [], cancel: async () => ({}) }
  const ctx = await fixture({ jobRuntime: runtime })
  try {
    await addRunning(ctx.engine, 'J-1')
    await addRunning(ctx.engine, 'J-2')
    await ctx.engine.updateJob('J-2', { state: 'stalled' })
    ctx.advance(4 * 60 * 1000)
    const materials = ctx.engine.briefingMaterials()
    const states = materials.running.map((job) => job.state).sort()
    assert.deepEqual(states, ['running', 'stalled'])
    for (const job of materials.running) {
      assert.equal(job.elapsedSec, 240)
      assert.equal(job.stopAvailable, true)
    }
  } finally {
    await ctx.cleanup()
  }
})

test('ink_jobs 工具面：list / tail / cancel 接到 Engine 与宿主句柄', async () => {
  const calls = []
  const runtime = {
    inspect: () => ({ lastActivityAt: T0, lastFile: 'speak.py', lastLogLine: '合成中', tail: ['line-1', 'line-2'] }),
    tail: (jobId, lines) => ['line-1', 'line-2'].slice(-lines),
    cancel: async (jobId, options) => {
      calls.push({ jobId, options })
      return { jobId, canceled: true, disposed: true, stoppedAt: T0 }
    },
  }
  const ctx = await fixture({ jobRuntime: runtime })
  try {
    await addRunning(ctx.engine, 'J-14')
    ctx.advance(2 * 60 * 1000)
    const defs = new Map()
    const toolCtx = { tools: { register: (definition) => defs.set(definition.name, definition) } }
    registerTools(toolCtx, new Map([['session-1', ctx.engine]]), {}, {})
    const jobs = defs.get('ink_jobs')
    const exec = { agent: { session: { id: 'session-1' } } }
    const list = await jobs.execute({ action: 'list' }, exec)
    assert.equal(list.running, 1)
    assert.equal(list.items[0].lastFile, 'speak.py')
    const tail = await jobs.execute({ action: 'tail', id: 'J-14', lines: 1 }, exec)
    assert.deepEqual(tail.lines, ['line-2'])
    const receipt = await jobs.execute({ action: 'cancel', id: 'J-14', reason: '用户要求停' }, exec)
    assert.equal(receipt.canceled, true)
    assert.deepEqual(calls, [{ jobId: 'J-14', options: { reason: '用户要求停' } }])
    await assert.rejects(() => jobs.execute({ action: 'tail' }, exec), /需要 id/)
  } finally {
    await ctx.cleanup()
  }
})
