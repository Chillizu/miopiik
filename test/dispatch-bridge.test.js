import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openStore } from '../host/store.js'
import { Engine } from '../host/engine.js'
import { dispatchDueInspections, dispatchDueTrials } from '../host/trials.js'

const CONTRACT = {
  goal: '做一个静态小样',
  deliverables: '一个能点开的页面',
  acceptance: '三个区块都能展开',
  acceptanceSample: '点开后能看到内容',
  boundary: '不改现有结构',
  budget: '10 分钟',
}

const AGENT = { session: { id: 'session-1' } }

async function fixture(prefix = 'miopiik-dispatch-') {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  const store = await openStore(dir, 'session-1')
  const engine = new Engine({ store, sessionId: 'session-1' })
  return {
    dir,
    store,
    engine,
    async cleanup() { await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) },
  }
}

async function observeUser(engine, text, turn = 1) {
  engine.observe({ type: 'user/message', data: { turn, source: { kind: 'user' }, content: [{ type: 'text', text }] } })
  await engine.queue
}

async function waitFor(check, message) {
  for (let index = 0; index < 200; index += 1) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  assert.fail(message)
}

async function agreedTrialBranch(engine, label) {
  const branch = await engine.openBranch({ label, intent: { agreed: true, contract: CONTRACT } })
  await engine.applyTrialVerdict({
    branch: branch.id,
    verdict: 'try',
    reason: '用户明确同意',
    refs: [`U-${engine.latestUserSeq()}`],
    contract: CONTRACT,
  })
  return branch
}

test('试做调度：排队时用户改口/关闭分支，operator.start 前复核且授权指针仍是原 U', async () => {
  const ctx = await fixture()
  try {
    await observeUser(ctx.engine, '那就试试，做个小样。', 1)
    const one = await agreedTrialBranch(ctx.engine, '试做一')
    const two = await agreedTrialBranch(ctx.engine, '试做二')
    const dueBefore = ctx.engine.dueTrialIntents().map((entry) => entry.id)
    assert.deepEqual([...dueBefore].sort(), [one.id, two.id].sort())
    const first = ctx.engine.state.branches.get(dueBefore[0])
    const second = ctx.engine.state.branches.get(dueBefore[1])

    let release
    const gate = new Promise((resolve) => { release = resolve })
    const calls = []
    const operator = {
      async start(args) {
        calls.push(args.branchId)
        if (calls.length === 1) {
          await gate
          return { jobId: 'J-1' }
        }
        return { jobId: 'J-2' }
      },
    }
    const pending = dispatchDueTrials({ agent: AGENT, engine: ctx.engine, operator })
    await waitFor(() => calls.length === 1, '第一个分支应已进入 operator.start')

    // 排队/启动等待期间：关闭另一条分支，用户下一轮改口。
    await ctx.engine.abandonBranch(second.id, { reason: '先不做' })
    await observeUser(ctx.engine, '先别动，继续聊。', 2)
    release()
    const started = await pending
    assert.deepEqual(calls, [first.id], '只启动已经复核通过的当次分支')
    assert.equal(started.length, 1)
    assert.equal(started[0].jobId, 'J-1')
    const updated = ctx.engine.state.branches.get(first.id)
    assert.equal(updated.trialDispatched.evidence, 'U-1', '授权指针不能用等待期间的新消息 U-2')
    assert.equal(updated.trialDispatched.jobId, 'J-1')
    assert.equal(ctx.engine.state.branches.get(second.id).status, 'abandoned')
  } finally {
    await ctx.cleanup()
  }
})

test('试做调度：并发重复调用不重复启动；未返回 jobId 或失败不算成功、不写去重标记', async () => {
  const ctx = await fixture()
  try {
    await observeUser(ctx.engine, '行', 1)
    const branch = await agreedTrialBranch(ctx.engine, '并发去重')
    let calls = 0
    const operator = {
      async start() {
        calls += 1
        return { jobId: 'J-1' }
      },
    }
    const [a, b] = await Promise.all([
      dispatchDueTrials({ agent: AGENT, engine: ctx.engine, operator }),
      dispatchDueTrials({ agent: AGENT, engine: ctx.engine, operator }),
    ])
    assert.equal(calls, 1, '同一会话的并发派发串行且第二次复核后不再启动')
    assert.equal(a.length + b.length, 1)
    assert.equal(ctx.engine.state.branches.get(branch.id).trialDispatched.evidence, 'U-1')

    const reopenedStore = await openStore(ctx.dir, 'session-1')
    const reopened = new Engine({ store: reopenedStore, sessionId: 'session-1' })
    assert.deepEqual(reopened.dueTrialIntents(), [], '重载后已派过的同一批准不重复')
  } finally {
    await ctx.cleanup()
  }

  const noJob = await fixture()
  try {
    await observeUser(noJob.engine, '行', 1)
    const branch = await agreedTrialBranch(noJob.engine, '未启动')
    let calls = 0
    const operator = {
      async start() {
        calls += 1
        return {}
      },
    }
    const out = await dispatchDueTrials({ agent: AGENT, engine: noJob.engine, operator })
    assert.deepEqual(out, [], '没有 jobId 不算启动成功')
    assert.equal(calls, 1, '失败不自动重试')
    assert.equal(noJob.engine.state.branches.get(branch.id).trialDispatched, undefined)
  } finally {
    await noJob.cleanup()
  }

  const failed = await fixture()
  try {
    await observeUser(failed.engine, '行', 1)
    const branch = await agreedTrialBranch(failed.engine, '抛错')
    let calls = 0
    const operator = {
      async start() {
        calls += 1
        throw new Error('service down')
      },
    }
    const out = await dispatchDueTrials({ agent: AGENT, engine: failed.engine, operator })
    assert.deepEqual(out, [])
    assert.equal(calls, 1)
    assert.equal(failed.engine.state.branches.get(branch.id).trialDispatched, undefined)
  } finally {
    await failed.cleanup()
  }
})

test('核验修订：同修订不重复、新 premise 不被旧 completed job 封死、活任务阻塞、重载保持', async () => {
  const ctx = await fixture()
  try {
    await observeUser(ctx.engine, '我想知道后台会不会在没人的时候自己唤醒。先别改代码。', 1)
    const branch = await ctx.engine.openBranch({ label: '主动唤醒' })
    await ctx.engine.applyInquiry({
      branch: branch.id,
      question: '用户沉默时会不会主动唤醒',
      refs: ['U-1'],
    })
    assert.equal(ctx.engine.dueInspections().length, 1)
    const started = await dispatchDueInspections({
      agent: AGENT,
      engine: ctx.engine,
      operator: { async start() { return { jobId: 'J-1' } } },
    })
    assert.equal(started.length, 1)
    const first = ctx.engine.state.branches.get(branch.id)
    assert.equal(first.inquiry.observation.inspectionStarted, true)
    assert.equal(first.inquiry.observation.inspectionJobId, 'J-1')
    assert.deepEqual(ctx.engine.dueInspections(), [], '同题同一 revision 不重复派')

    await ctx.engine.addJob({
      id: 'J-1',
      label: '核验 rev1',
      branchId: branch.id,
      mode: 'inspection',
      state: 'done',
      handoff: { inquiryRevision: 1 },
      startedAt: 1,
      endedAt: 2,
    })

    // 新 premise -> 新 revision，旧 completed job 不能永久封死它。
    await ctx.engine.applyInquiry({
      branch: branch.id,
      question: '跨月之后还能否记得用户偏好',
      decisionImpact: '决定是否继续做长期记忆',
      refs: ['U-1'],
    })
    const second = ctx.engine.state.branches.get(branch.id)
    assert.equal(second.inquiry.revision, 2)
    assert.equal(second.inspection.inquiryRevision, 2)
    assert.equal(second.inquiry.observation.inspectionStarted, false)
    assert.deepEqual(ctx.engine.dueInspections().map((entry) => entry.id), [branch.id])

    // 旧任务仍在超时未确认状态时不得重叠。
    await ctx.engine.addJob({
      id: 'J-2',
      label: '旧任务未确认',
      branchId: branch.id,
      mode: 'inspection',
      state: 'timeout',
      stopConfirmed: false,
      handoff: { inquiryRevision: 1 },
      startedAt: 3,
    })
    assert.deepEqual(ctx.engine.dueInspections(), [], '超时未确认不能与新核验重叠')
    await ctx.engine.updateJob('J-2', { stopConfirmed: true })
    assert.deepEqual(ctx.engine.dueInspections().map((entry) => entry.id), [branch.id])

    const startedSecond = await dispatchDueInspections({
      agent: AGENT,
      engine: ctx.engine,
      operator: { async start() { return { jobId: 'J-3' } } },
    })
    assert.equal(startedSecond.length, 1)
    await ctx.engine.addJob({
      id: 'J-3',
      label: '核验 rev2',
      branchId: branch.id,
      mode: 'inspection',
      state: 'done',
      handoff: { inquiryRevision: 2 },
      startedAt: 4,
      endedAt: 5,
    })

    const reopenedStore = await openStore(ctx.dir, 'session-1')
    const reopened = new Engine({ store: reopenedStore, sessionId: 'session-1' })
    assert.deepEqual(reopened.dueInspections(), [], '重载后同修订不重复派')
    await reopened.applyInquiry({
      branch: branch.id,
      question: '新的前提：摘要后能否找回原文细节',
      refs: ['U-1'],
    })
    assert.equal(reopened.state.branches.get(branch.id).inquiry.revision, 3)
    assert.deepEqual(reopened.dueInspections().map((entry) => entry.id), [branch.id], '重载后新 premise 仍可核验')
  } finally {
    await ctx.cleanup()
  }
})

test('核验调度：排队时用户改口，第二个分支在 operator.start 前复核跳过；失败不记已启动', async () => {
  const ctx = await fixture()
  try {
    await observeUser(ctx.engine, '我想弄清后台会不会自己唤醒。先别改代码。', 1)
    const one = await ctx.engine.openBranch({ label: '问题一' })
    const two = await ctx.engine.openBranch({ label: '问题二' })
    await ctx.engine.applyInquiry({ branch: one.id, question: '后台会不会主动唤醒', refs: ['U-1'] })
    await ctx.engine.applyInquiry({ branch: two.id, question: '提醒会不会打断当前工作', refs: ['U-1'] })
    const dueBefore = ctx.engine.dueInspections().map((entry) => entry.id)
    assert.deepEqual([...dueBefore].sort(), [one.id, two.id].sort())
    const first = ctx.engine.state.branches.get(dueBefore[0])
    const second = ctx.engine.state.branches.get(dueBefore[1])

    let release
    const gate = new Promise((resolve) => { release = resolve })
    const calls = []
    const operator = {
      async start(args) {
        calls.push(args.branchId)
        if (calls.length === 1) {
          await gate
          return { jobId: 'J-1' }
        }
        return { jobId: 'J-2' }
      },
    }
    const pending = dispatchDueInspections({ agent: AGENT, engine: ctx.engine, operator })
    await waitFor(() => calls.length === 1, '第一个核验应已进入 operator.start')
    await observeUser(ctx.engine, '算了，今天先聊点别的。', 2)
    release()
    const started = await pending
    assert.deepEqual(calls, [first.id], '旧 inspection 的 refs 不再是最新用户原话，排队中的第二个不得启动')
    assert.equal(started.length, 1)
    assert.equal(ctx.engine.state.branches.get(second.id).inquiry.observation.inspectionStarted, false)
  } finally {
    await ctx.cleanup()
  }

  const failed = await fixture()
  try {
    await observeUser(failed.engine, '我想弄清后台会不会自己唤醒。先别改代码。', 1)
    const branch = await failed.engine.openBranch({ label: '失败核验' })
    await failed.engine.applyInquiry({ branch: branch.id, question: '后台会不会主动唤醒', refs: ['U-1'] })
    let calls = 0
    const throwing = {
      async start() {
        calls += 1
        throw new Error('unavailable')
      },
    }
    assert.deepEqual(await dispatchDueInspections({ agent: AGENT, engine: failed.engine, operator: throwing }), [])
    assert.equal(calls, 1)
    assert.equal(failed.engine.state.branches.get(branch.id).inquiry.observation.inspectionStarted, false)

    const empty = {
      async start() {
        calls += 1
        return {}
      },
    }
    assert.deepEqual(await dispatchDueInspections({ agent: AGENT, engine: failed.engine, operator: empty }), [])
    assert.equal(failed.engine.state.branches.get(branch.id).inquiry.observation.inspectionStarted, false, '未返回 jobId 不得记已启动')
  } finally {
    await failed.cleanup()
  }
})

test('*.rs 材料：用户点名按真实路径只读，助手材料/同名路径猜测/越界/权限不明不授权也不扩大为 workspace', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'miopiik-dispatch-rs-'))
  const outside = await mkdtemp(join(tmpdir(), 'miopiik-dispatch-outside-'))
  try {
    await mkdir(join(dir, 'src'))
    await writeFile(join(dir, 'src', 'lib.rs'), 'pub fn main() {}\n')
    await writeFile(join(dir, 'src', 'hidden.rs'), 'fn hidden() {}\n')
    await writeFile(join(outside, 'secret.rs'), 'fn secret() {}\n')
    await symlink(join(outside, 'secret.rs'), join(dir, 'escape.rs'))

    const store = await openStore(dir, 'session-1')
    const engine = new Engine({ store, sessionId: 'session-1' })
    await observeUser(engine, '只读看一下 src/lib.rs 和 escape.rs。', 1)
    const branch = await engine.openBranch({ label: '核对 Rust' })
    const resolved = engine.resolveInspectionMaterial({ branchId: branch.id, material: 'src/lib.rs', base: dir })
    assert.ok(resolved !== null && resolved.endsWith(join('src', 'lib.rs')), '用户点名的 .rs 按真实路径授权')
    assert.ok(
      engine.resolveInspectionMaterial({ branchId: branch.id, material: 'lib.rs', base: dir })?.endsWith(join('src', 'lib.rs')),
      '用户只写唯一文件名时可映射到工作区内真实路径',
    )
    assert.equal(
      engine.resolveInspectionMaterial({ branchId: branch.id, material: 'src/other/lib.rs', base: dir }),
      null,
      '带目录的不存在路径不能按同名基名猜别处文件',
    )
    assert.equal(
      engine.resolveInspectionMaterial({ branchId: branch.id, material: 'escape.rs', base: dir }),
      null,
      '软链接真实路径越出工作区必须拒绝',
    )

    engine.observe({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '可以看 src/hidden.rs' }] } },
    })
    await engine.queue
    await engine.updateBranchContext(branch.id, { quotes: ['可以看 src/hidden.rs'] })
    assert.equal(
      engine.resolveInspectionMaterial({ branchId: branch.id, material: 'src/hidden.rs', base: dir }),
      null,
      '助手提到的材料不构成用户授权',
    )

    const inquiry = await engine.applyInquiry({
      branch: branch.id,
      question: '缺失的唯一路径里有没有答案',
      decisionImpact: '决定下一步建议',
      refs: ['U-1'],
      materials: ['src/other/lib.rs'],
    })
    assert.equal(inquiry.inspection, null, '材料授权不成立时不扩大到工作区研究')
    assert.equal(inquiry.inquiry.observation.inspectionAuthorized, false)
    assert.deepEqual(engine.dueInspections(), [])
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    await rm(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
})
