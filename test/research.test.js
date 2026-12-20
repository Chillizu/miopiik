import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openStore } from '../host/store.js'
import { Engine } from '../host/engine.js'
import {
  normalizeInquiryInput,
  planInquiryUpdate,
  planInspectionStartedPatch,
  planInspectionUpdate,
} from '../host/research.js'

const T0 = 1_800_000_000_000

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'miopiik-research-'))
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

async function branchRecords(dir) {
  const text = await readFile(join(dir, 'branches.jsonl'), 'utf8')
  return text.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line))
}

test('研究计划：规范化、同一问题只换表述保留修订，前提变化递增修订并逐份授权', () => {
  assert.equal(normalizeInquiryInput({ question: '', refs: ['U-1'] }), null)
  assert.equal(normalizeInquiryInput({ question: '问题', refs: [] }), null)
  const normalized = normalizeInquiryInput({
    question: '  摘要够吗  ',
    refs: ['U-1', '', 'U-2'],
    materials: ['a.md', 'a.md', 'b.md', 'c.md', 'd.md'],
    origin: 'ink-compile',
  })
  assert.equal(normalized.question, '摘要够吗')
  assert.deepEqual(normalized.refs, ['U-1', 'U-2'])
  assert.deepEqual(normalized.materials, ['a.md', 'b.md', 'c.md'])
  assert.equal(normalized.effectiveImpact, '可能改变当前判断')

  const branch = { id: 'B-1', status: 'open', inquiry: null, inspection: null }
  const first = planInquiryUpdate({
    branch,
    inquiry: { question: '摘要够吗', decisionImpact: '决定是否保留原文', refs: ['U-1'], materials: ['a.md', 'b.md'] },
    at: T0,
    authorizeMaterial: (material) => material === 'a.md',
  })
  assert.equal(first.action, 'replace')
  assert.equal(first.revision, 1)
  assert.equal(first.inquiry.observation.materialsAuthorized, 1)
  assert.equal(first.inquiry.observation.inspectionAuthorized, true)
  assert.deepEqual(first.inspection.materials, ['a.md'], '逐份授权，未点名材料不能混入')
  assert.equal(first.inspection.inquiryRevision, 1)
  assert.equal(first.clearInspection, false)

  const afterFirst = { ...branch, inquiry: first.inquiry, inspection: first.inspection }
  const paraphrase = planInquiryUpdate({
    branch: afterFirst,
    inquiry: { question: '摘要够吗？', decisionImpact: '决定是否保留原文', refs: ['U-1'], materials: ['a.md', 'b.md'] },
    at: T0 + 1,
    authorizeMaterial: () => true,
  })
  assert.equal(paraphrase.action, 'rephrase')
  assert.equal(paraphrase.inquiry.revision, 1)
  assert.equal(paraphrase.inquiry.question, '摘要够吗？')

  const unchanged = planInquiryUpdate({
    branch: afterFirst,
    inquiry: { question: '摘要够吗', decisionImpact: '决定是否保留原文', refs: ['U-1'], materials: ['a.md', 'b.md'] },
    at: T0 + 2,
    authorizeMaterial: () => true,
  })
  assert.equal(unchanged.action, 'none')

  const denied = planInquiryUpdate({
    branch: afterFirst,
    inquiry: {
      question: '完全不同的问题：原文检索怎么验收',
      refs: ['U-2'],
      materials: ['research-never-mentioned.json'],
    },
    at: T0 + 3,
    authorizeMaterial: () => false,
  })
  assert.equal(denied.action, 'replace')
  assert.equal(denied.revision, 2)
  assert.equal(denied.inquiry.observation.inspectionAuthorized, false, '材料未授权时不能退化成 workspace 研究')
  assert.equal(denied.inspection, null)
  assert.equal(denied.clearInspection, true, '新 premise 无核验授权时清除过期核验')

  const workspace = planInquiryUpdate({
    branch: afterFirst,
    inquiry: { question: '后台会主动唤醒吗', refs: ['U-1'] },
    at: T0 + 4,
    authorizeMaterial: () => false,
  })
  assert.equal(workspace.revision, 2)
  assert.equal(workspace.inspection.scope, 'workspace')
  assert.deepEqual(workspace.inspection.materials, [])
})

test('核验计划：拒绝过期修订和旧式覆盖，保留无研究问题的旧式 inspection 兼容', () => {
  const branch = {
    id: 'B-1',
    status: 'open',
    inquiry: { revision: 2, observation: { inspectionAuthorized: true } },
    inspection: { inquiryRevision: 2 },
  }
  assert.equal(
    planInspectionUpdate({ branch, inspection: { reason: '旧修订', inquiryRevision: 1 }, at: T0 }).reason,
    'stale-inquiry-revision',
  )
  assert.equal(
    planInspectionUpdate({ branch, inspection: { reason: '旧式覆盖' }, at: T0 }).reason,
    'current-inquiry-inspection',
  )
  assert.equal(planInspectionUpdate({ branch, inspection: { reason: '当前修订', inquiryRevision: 2 }, at: T0 }).action, 'write')

  const legacyBranch = { id: 'B-2', status: 'open', inquiry: null, inspection: null }
  const legacy = planInspectionUpdate({
    branch: legacyBranch,
    inspection: { reason: '旧式', refs: ['U-1'], materials: [], contract: { goal: 'x' } },
    at: T0,
  })
  assert.equal(legacy.action, 'write')
  assert.equal(legacy.inspection.inquiryRevision, undefined)

  const unauthorized = {
    id: 'B-3',
    status: 'open',
    inquiry: { revision: 1, observation: { inspectionAuthorized: false } },
    inspection: null,
  }
  assert.equal(
    planInspectionUpdate({ branch: unauthorized, inspection: { reason: '借机恢复' }, at: T0 }).reason,
    'inspection-unauthorized',
  )

  const inquiryWithNoInspection = { id: 'B-4', status: 'open', inquiry: { revision: 1 }, inspection: null }
  assert.equal(
    planInspectionUpdate({ branch: inquiryWithNoInspection, inspection: { reason: '兼容旧账本' }, at: T0 }).action,
    'write',
  )

  const inquiry = { revision: 2, at: T0, observation: { recordedAt: T0, inspectionStarted: false } }
  assert.equal(planInspectionStartedPatch({ inquiry, revision: 1, at: T0 + 50 }), null)
  const started = planInspectionStartedPatch({ inquiry, revision: 2, jobId: 'J-1', at: T0 + 50 })
  assert.equal(started.action, 'write')
  assert.equal(started.patch.inspectionStarted, true)
  assert.equal(started.patch.inspectionJobId, 'J-1')
  assert.equal(started.patch.inquiryToInspectionStartMs, 50)
  assert.equal(
    planInspectionStartedPatch({
      inquiry: { ...inquiry, observation: { ...inquiry.observation, inspectionStarted: true } },
      revision: 2,
      at: T0 + 80,
    }).action,
    'none',
  )
})

test('并发实测：排队中的两次不同改口拿到不同修订，核验与问题同批次落账且重载一致', async () => {
  const ctx = await fixture()
  try {
    const branch = await ctx.engine.openBranch({ label: '并发研究' })
    await observeUser(ctx.engine, '先弄清摘要够不够。', 1)
    await ctx.engine.applyInquiry({ branch: branch.id, question: '摘要足够吗', refs: ['U-1'] })

    const firstChange = ctx.engine.applyInquiry({
      branch: branch.id,
      question: '原文检索如何验收',
      refs: ['U-1'],
    })
    const secondChange = ctx.engine.applyInquiry({
      branch: branch.id,
      question: '跨月之后还记得用户偏好吗',
      refs: ['U-1'],
    })
    const [firstResult, secondResult] = await Promise.all([firstChange, secondChange])
    assert.equal(firstResult.inquiry.revision, 2)
    assert.equal(secondResult.inquiry.revision, 3)

    const live = ctx.engine.state.branches.get(branch.id)
    assert.equal(live.inquiry.revision, 3)
    assert.equal(live.inspection.inquiryRevision, 3)
    assert.equal(live.inspection.question, '跨月之后还记得用户偏好吗')

    const records = await branchRecords(ctx.dir)
    const inquiries = records.filter((record) => record.op === 'inquiry')
    assert.deepEqual(inquiries.map((record) => record.inquiry.revision), [1, 2, 3], '排队改口不能共用修订号')
    const inspections = records.filter((record) => record.op === 'inspection')
    assert.deepEqual(
      inspections.map((record) => record.inspection.inquiryRevision),
      [1, 2, 3],
      '每次修订的核验与问题在同一批次内按序落账',
    )
    assert.deepEqual(
      inspections.map((record) => record.inspection.question),
      ['摘要足够吗', '原文检索如何验收', '跨月之后还记得用户偏好吗'],
    )

    const reopened = await openStore(ctx.dir, 'session-1')
    const engine = new Engine({ store: reopened, sessionId: 'session-1' })
    assert.equal(engine.state.branches.get(branch.id).inquiry.revision, 3)
    assert.equal(engine.state.branches.get(branch.id).inspection.inquiryRevision, 3)
  } finally {
    await ctx.cleanup()
  }
})

test('并发实测：老修订核验启动 observation 不写入新修订，也不覆盖新批次观察', async () => {
  const ctx = await fixture()
  try {
    const branch = await ctx.engine.openBranch({ label: '旧修订启动' })
    await observeUser(ctx.engine, '先看旧问题。', 1)
    await ctx.engine.applyInquiry({ branch: branch.id, question: '旧问题一', refs: ['U-1'] })

    // 新改口先入队；紧接着老修订的核验启动（显式 revision 与缺省 revision 各一次）。
    const newInquiry = ctx.engine.applyInquiry({
      branch: branch.id,
      question: '新前提完全不同：检索验收怎么办',
      refs: ['U-1'],
    })
    const oldExplicit = ctx.engine.markInquiryInspectionStarted(branch.id, { jobId: 'J-old', revision: 1, at: T0 + 10 })
    const oldImplicit = ctx.engine.markInquiryInspectionStarted(branch.id, { jobId: 'J-old-2', at: T0 + 20 })
    await Promise.all([newInquiry, oldExplicit, oldImplicit])
    let live = ctx.engine.state.branches.get(branch.id)
    assert.equal(live.inquiry.revision, 2)
    assert.equal(live.inquiry.observation.inspectionStarted, false, '旧修订启动不能写进新修订')
    assert.equal(live.inquiry.observation.inspectionJobId, undefined)

    const marks = ctx.engine.markInquiryInspectionStarted(branch.id, { jobId: 'J-current', revision: 2, at: T0 + 30 })
    const newer = ctx.engine.applyInquiry({
      branch: branch.id,
      question: '又一版新前提：跨月偏好还在吗',
      refs: ['U-1'],
    })
    await Promise.all([marks, newer])
    live = ctx.engine.state.branches.get(branch.id)
    assert.equal(live.inquiry.revision, 3)
    assert.equal(live.inquiry.observation.inspectionStarted, false, '前一个修订的 observation 不能落进后续修订')
    assert.equal(live.inquiry.observation.inspectionJobId, undefined)

    const records = await branchRecords(ctx.dir)
    const latestInquiryIndex = records.findIndex(
      (record) => record.op === 'inquiry' && record.inquiry.revision === 3,
    )
    assert.ok(latestInquiryIndex >= 0)
    const afterLatest = records.slice(latestInquiryIndex + 1)
    assert.equal(
      afterLatest.some((record) => record.op === 'inquiry-observation' && String(record.patch?.inspectionJobId ?? '').startsWith('J-')),
      false,
      '新修订落账后不能再有旧修订核验 observation 写入',
    )

    const current = await ctx.engine.markInquiryInspectionStarted(branch.id, { jobId: 'J-new', revision: 3, at: T0 + 50 })
    assert.equal(current.inquiry.observation.inspectionStarted, true)
    assert.equal(current.inquiry.observation.inspectionJobId, 'J-new')
    const duplicate = await ctx.engine.markInquiryInspectionStarted(branch.id, { jobId: 'J-new-2', revision: 3, at: T0 + 60 })
    assert.equal(duplicate.inquiry.observation.inspectionJobId, 'J-new', '同一修订幂等复用已启动观测')
  } finally {
    await ctx.cleanup()
  }
})

test('核验生命周期：清除过期核验、拒绝旧式越权恢复、回调只在落账后触发', async () => {
  const ctx = await fixture()
  try {
    const branch = await ctx.engine.openBranch({ label: '核验清理' })
    await observeUser(ctx.engine, '请看看这个项目的研究问题。', 1)
    const callbacks = []
    ctx.engine.onInspection = (updated) => callbacks.push(updated)

    const first = await ctx.engine.applyInquiry({
      branch: branch.id,
      question: '后台会主动唤醒吗',
      refs: ['U-1'],
    })
    assert.equal(first.inspection.inquiryRevision, 1)
    assert.equal(callbacks.length, 1)
    assert.equal(callbacks[0].inspection.inquiryRevision, 1, '回调看到已落账的核验')
    assert.equal(callbacks[0].inquiry.revision, 1)
    const recordsAfterFirst = await branchRecords(ctx.dir)
    assert.ok(recordsAfterFirst.some((record) => record.op === 'inspection' && record.inspection.inquiryRevision === 1))

    const stale = await ctx.engine.applyInspection({
      branch: branch.id,
      reason: '旧修订核验',
      refs: ['U-1'],
      materials: [],
      scope: 'workspace',
      contract: first.inspection.contract,
      inquiryRevision: 0,
    })
    assert.equal(stale, null)
    assert.equal(callbacks.length, 1, '拒绝过期核验不触发回调')
    assert.equal(ctx.engine.state.branches.get(branch.id).inspection.inquiryRevision, 1)

    const legacyOverwrite = await ctx.engine.applyInspection({
      branch: branch.id,
      reason: '旧式覆盖',
      refs: ['U-1'],
      materials: [],
      scope: 'workspace',
      contract: first.inspection.contract,
    })
    assert.equal(legacyOverwrite, null)
    assert.equal(callbacks.length, 1)
    assert.equal(ctx.engine.state.branches.get(branch.id).inspection.inquiryRevision, 1)

    const plain = await ctx.engine.openBranch({ label: '旧式分支' })
    const legacy = await ctx.engine.applyInspection({
      branch: plain.id,
      reason: '旧式',
      refs: ['U-1'],
      materials: [],
      scope: 'workspace',
      contract: first.inspection.contract,
    })
    assert.equal(legacy.inspection.reason, '旧式')
    assert.equal(legacy.inspection.inquiryRevision, undefined)
    assert.equal(callbacks.length, 2)

    const denied = await ctx.engine.applyInquiry({
      branch: branch.id,
      question: '换一个完全没有授权材料的新问题',
      decisionImpact: '决定下一步',
      refs: ['U-1'],
      materials: ['research-never-mentioned.json'],
    })
    assert.equal(denied.inquiry.revision, 2)
    assert.equal(denied.inquiry.observation.inspectionAuthorized, false)
    assert.equal(denied.inspection, null, '新 premise 无核验授权时清除过期核验')
    assert.equal(callbacks.length, 2, '清除过期核验不触发新核验回调')

    const resurrect = await ctx.engine.applyInspection({
      branch: branch.id,
      reason: '越权恢复',
      refs: ['U-1'],
      materials: [],
      scope: 'workspace',
      contract: first.inspection.contract,
    })
    assert.equal(resurrect, null, '未授权的新问题不能被旧式 inspection 借机恢复核验')

    const staleObs = await ctx.engine.recordInquiryObservation(
      branch.id,
      { inspectionStarted: true, inspectionJobId: 'J-stale' },
      { revision: 1 },
    )
    assert.equal(staleObs, null)
    assert.equal(ctx.engine.state.branches.get(branch.id).inquiry.observation.inspectionStarted, false)
    const currentObs = await ctx.engine.recordInquiryObservation(branch.id, { customFlag: true }, { revision: 2 })
    assert.equal(currentObs.inquiry.observation.customFlag, true)
  } finally {
    await ctx.cleanup()
  }
})

test('排队期间分支关闭：核验写入在新状态上被复核放弃且不触发回调', async () => {
  const ctx = await fixture()
  try {
    const branch = await ctx.engine.openBranch({ label: '关闭复核' })
    await observeUser(ctx.engine, '看看这份材料。', 1)
    let callbacks = 0
    ctx.engine.onInspection = () => { callbacks += 1 }
    const closing = ctx.engine.abandonBranch(branch.id, { reason: '不做了' })
    const inspection = ctx.engine.applyInspection({
      branch: branch.id,
      reason: '排队时已关闭',
      refs: ['U-1'],
      materials: [],
      scope: 'workspace',
      contract: {
        goal: '只读核验',
        deliverables: '观察',
        acceptance: '有出处',
        acceptanceSample: '观察：……；出处：……',
        boundary: '只读',
        budget: '一次',
      },
    })
    const [, applied] = await Promise.all([closing, inspection])
    assert.equal(ctx.engine.state.branches.get(branch.id).status, 'abandoned')
    assert.equal(applied, null)
    assert.equal(callbacks, 0)
    assert.equal(ctx.engine.state.branches.get(branch.id).inspection, null)
  } finally {
    await ctx.cleanup()
  }
})
