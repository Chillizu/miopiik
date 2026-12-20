import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createSessionScheduler,
  hasBlockingJob,
  inspectionAlreadyHandled,
  inspectionMatchesInquiry,
  jobBlocksDispatch,
} from '../host/dispatch.js'

test('会话调度：同会话串行，忙碌时来的新信号在结束后补跑而不是被吞掉', async () => {
  const scheduler = createSessionScheduler()
  const events = []
  let release
  const gate = new Promise((resolve) => { release = resolve })

  const first = scheduler.schedule('s1', async () => {
    events.push('first:start')
    await gate
    events.push('first:end')
    return 'first'
  })
  const second = scheduler.schedule('s1', async () => {
    events.push('pending')
    return 'pending'
  })
  const other = scheduler.schedule('s2', async () => {
    events.push('other')
    return 'other'
  })

  assert.equal(await other, 'other', '不同会话不能互相阻塞')
  assert.deepEqual(events, ['first:start', 'other'], '同一会话的后续信号要等前一个结束')
  release()
  assert.equal(await first, 'first')
  assert.equal(await second, 'pending')
  await scheduler.flush('s1')
  assert.deepEqual(events, ['first:start', 'other', 'first:end', 'pending'])
})

test('会话调度：并发同会话派发只保留一个待跑信号，失败不自动重试', async () => {
  const warnings = []
  const scheduler = createSessionScheduler({ warn: (message) => warnings.push(message) })
  let calls = 0
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const first = scheduler.schedule('s1', async () => {
    calls += 1
    await gate
    throw new Error('start failed')
  })
  const second = scheduler.schedule('s1', async () => {
    calls += 1
    return 'rerun'
  })
  release()
  await assert.rejects(first, /start failed/)
  assert.equal(await second, 'rerun')
  assert.equal(calls, 2, '只跑当前一次加一次补跑，不循环重试')
  assert.equal(warnings.length, 1)
})

test('作业阻塞规则：在跑或超时未确认的旧任务挡重叠，已完成/已确认不挡', () => {
  for (const state of ['starting', 'running', 'stalled', 'paused']) {
    assert.equal(jobBlocksDispatch({ state }), true, `${state} 应阻塞`)
  }
  assert.equal(jobBlocksDispatch({ state: 'timeout', stopConfirmed: false }), true)
  assert.equal(jobBlocksDispatch({ state: 'timeout' }), true, '旧 job 缺 stopConfirmed 时按未确认处理')
  assert.equal(jobBlocksDispatch({ state: 'timeout', stopConfirmed: true }), false)
  assert.equal(jobBlocksDispatch({ state: 'done', stopConfirmed: true }), false)
  assert.equal(jobBlocksDispatch({ state: 'failed', stopConfirmed: true }), false)
  assert.equal(jobBlocksDispatch({ state: 'canceled', stopConfirmed: true }), false)
})

test('核验修订判定：同题同 revision 去重，旧 completed job 不封死新 premise', () => {
  const branch = {
    id: 'B-1',
    inspection: { inquiryRevision: 2 },
    inquiry: { revision: 2, observation: { inspectionStarted: false } },
  }
  const oldCompleted = { id: 'J-1', branchId: 'B-1', mode: 'inspection', state: 'done', handoff: { inquiryRevision: 1 } }
  const sameCompleted = { id: 'J-2', branchId: 'B-1', mode: 'inspection', state: 'done', handoff: { inquiryRevision: 2 } }
  const legacyCompleted = { id: 'J-3', branchId: 'B-1', mode: 'inspection', state: 'done' }
  assert.equal(inspectionAlreadyHandled(branch, [oldCompleted]), false)
  assert.equal(inspectionAlreadyHandled(branch, [sameCompleted]), true)
  assert.equal(inspectionAlreadyHandled(branch, [legacyCompleted]), false, '无 handoff 字段的旧任务不能永久封死新修订')
  assert.equal(
    inspectionAlreadyHandled({ ...branch, inquiry: { ...branch.inquiry, observation: { inspectionStarted: false, inspectionJobId: 'J-3' } } }, [legacyCompleted]),
    true,
    '旧任务通过 inspection.observation.inspectionJobId 关联到当前修订',
  )
  assert.equal(
    inspectionAlreadyHandled({ ...branch, inquiry: { ...branch.inquiry, observation: { inspectionStarted: true } } }, []),
    true,
  )
  assert.equal(inspectionMatchesInquiry(branch), true)
  assert.equal(inspectionMatchesInquiry({ ...branch, inquiry: { revision: 3 } }), false)
  assert.equal(inspectionMatchesInquiry({ id: 'B-2', inspection: { inquiryRevision: 2 } }), true)

  const jobs = [
    oldCompleted,
    { id: 'J-4', branchId: 'B-1', mode: 'trial', state: 'running' },
    { id: 'J-5', branchId: 'B-1', mode: 'inspection', state: 'timeout', stopConfirmed: false },
  ]
  assert.equal(hasBlockingJob(jobs, 'B-1'), true)
  assert.equal(hasBlockingJob(jobs, 'B-1', { mode: 'inspection' }), true)
  assert.equal(hasBlockingJob([oldCompleted, jobs[1]], 'B-1', { mode: 'inspection' }), false)
  assert.equal(hasBlockingJob([{ id: 'J-6', branchId: 'B-1', state: 'timeout', stopConfirmed: true }], 'B-1'), false)
})
