/**
 * 研究问题生命周期：把一条问题的修订计划、材料授权、核验记录与观察更新
 * 收进一个小模块。Engine 只保留薄入口并负责排队；这里不反向依赖 Engine。
 */

import { inquiryContract, makeInquiryObservation, sameInquiry } from './inquiry.js'
import { appendRecord } from './store.js'

function cleanText(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function snapshotBranch(branch) {
  if (branch === null || branch === undefined) return null
  try {
    return JSON.parse(JSON.stringify(branch))
  } catch {
    return branch
  }
}

/** 规范化一条研究问题输入；无问题或无出处时不成立。 */
export function normalizeInquiryInput(raw) {
  if (raw === null || typeof raw !== 'object') return null
  const question = cleanText(raw.question, 160)
  const decisionImpact = cleanText(raw.decisionImpact, 160)
  const refs = Array.isArray(raw.refs)
    ? raw.refs.filter((ref) => typeof ref === 'string' && ref.trim() !== '').slice(0, 4)
    : []
  if (question === '' || refs.length === 0) return null
  const materials = []
  for (const value of Array.isArray(raw.materials) ? raw.materials : []) {
    const material = cleanText(value, 300)
    if (material !== '' && !materials.includes(material)) materials.push(material)
    if (materials.length >= 3) break
  }
  return {
    question,
    decisionImpact,
    effectiveImpact: decisionImpact || '可能改变当前判断',
    refs,
    materials,
    scope: cleanText(raw.scope, 160),
    stopWhen: cleanText(raw.stopWhen, 160),
    origin: raw.origin === 'ink-compile' ? 'ink-compile' : 'mind',
  }
}

/** 规范化一条只读核验记录（保持旧式无 inquiryRevision 的形态）。 */
export function normalizeInspectionInput(raw, at = Date.now()) {
  if (raw === null || typeof raw !== 'object') return null
  return {
    reason: raw.reason ?? '',
    refs: Array.isArray(raw.refs) ? [...raw.refs] : [],
    materials: Array.isArray(raw.materials) ? raw.materials.slice(0, 3) : [],
    contract: raw.contract ?? null,
    ...(typeof raw.question === 'string' ? { question: raw.question.slice(0, 160) } : {}),
    ...(Number.isInteger(raw.inquiryRevision) ? { inquiryRevision: raw.inquiryRevision } : {}),
    ...(raw.scope === 'workspace' ? { scope: 'workspace' } : {}),
    at,
  }
}

/**
 * 以当前分支状态为唯一基准，为一条问题算出下一步：
 * none（原样）/ rephrase（只换表述，不动修订与核验）/ replace（新修订，必要时建/清新核验）。
 * 授权逐份判定；未授权材料不会被当成 workspace 研究。
 */
export function planInquiryUpdate({ branch, inquiry, at, authorizeMaterial }) {
  if (branch === null || typeof branch !== 'object' || branch.status !== 'open') {
    return { action: 'reject', reason: 'branch' }
  }
  const input = normalizeInquiryInput(inquiry)
  if (input === null) return { action: 'reject', reason: 'input' }
  const existing = branch.inquiry ?? null
  const same = existing !== null && typeof existing === 'object' && sameInquiry(existing, { question: input.question })
  let premiseChanged = !same
  if (!premiseChanged) {
    premiseChanged =
      existing.decisionImpact !== input.effectiveImpact ||
      JSON.stringify(existing.refs ?? []) !== JSON.stringify(input.refs) ||
      JSON.stringify(existing.materials ?? []) !== JSON.stringify(input.materials) ||
      (existing.scope ?? '') !== input.scope ||
      (existing.stopWhen ?? '') !== input.stopWhen
  }
  if (same && !premiseChanged) {
    if (existing.question === input.question) return { action: 'none', inquiry: existing }
    // 仅更新问题表述：保留修订号、结果与已有核验，不重新派发。
    return { action: 'rephrase', inquiry: { ...existing, question: input.question, at } }
  }
  const revision = existing === null ? 1 : (existing.revision ?? 1) + 1
  const authorize = typeof authorizeMaterial === 'function' ? authorizeMaterial : () => false
  const authorized = input.materials.filter((material) => authorize(material) === true)
  const workspaceResearch = input.materials.length === 0
  const willInspect = workspaceResearch || authorized.length > 0
  const record = {
    question: input.question,
    decisionImpact: input.effectiveImpact,
    refs: input.refs,
    materials: input.materials,
    scope: input.scope,
    stopWhen: input.stopWhen,
    status: 'open',
    revision,
    observation: makeInquiryObservation({
      recordedAt: at,
      materialsAuthorized: authorized.length,
      inspectionAuthorized: willInspect,
      origin: input.origin,
    }),
    at,
  }
  const inspection = willInspect
    ? normalizeInspectionInput({
        reason: `研究：${input.effectiveImpact}`,
        refs: input.refs,
        materials: authorized,
        contract: inquiryContract(record),
        question: input.question,
        inquiryRevision: revision,
        ...(workspaceResearch ? { scope: 'workspace' } : {}),
      }, at)
    : null
  // 新 premise 未获核验授权时清掉旧核验，避免过期记录继续显示或污染新问题。
  const clearInspection = !willInspect && branch.inspection !== null && branch.inspection !== undefined
  return {
    action: 'replace',
    inquiry: record,
    revision,
    authorized,
    workspaceResearch,
    willInspect,
    inspection,
    clearInspection,
    debug: {
      branch: branch.id,
      revision,
      question: input.question,
      materials: input.materials,
      authorized,
    },
  }
}

/**
 * 判断一条新的 inspection 是否能写入当前分支：
 * - 老修订的核验不能覆盖当前研究问题；
 * - 当前问题已有绑定核验时，旧式无修订 inspection 不能覆盖它；
 * - 当前问题明确未授权核验时，旧式 inspection 也不能借机恢复；
 * - 无研究问题的旧式 inspection 继续兼容。
 */
export function planInspectionUpdate({ branch, inspection, at }) {
  if (branch === null || typeof branch !== 'object' || branch.status !== 'open') {
    return { action: 'reject', reason: 'branch' }
  }
  const record = normalizeInspectionInput(inspection, at)
  if (record === null) return { action: 'reject', reason: 'input' }
  const currentInquiry = branch.inquiry ?? null
  const existing = branch.inspection ?? null
  const incomingRevision = Number.isInteger(record.inquiryRevision) ? record.inquiryRevision : null
  if (currentInquiry !== null && currentInquiry !== undefined && typeof currentInquiry === 'object') {
    const currentRevision = Number.isInteger(currentInquiry.revision) ? currentInquiry.revision : null
    if (incomingRevision !== null && currentRevision !== null && incomingRevision !== currentRevision) {
      return { action: 'reject', reason: 'stale-inquiry-revision' }
    }
    if (
      incomingRevision === null &&
      existing !== null &&
      existing !== undefined &&
      existing.inquiryRevision !== undefined &&
      existing.inquiryRevision === currentInquiry.revision
    ) {
      return { action: 'reject', reason: 'current-inquiry-inspection' }
    }
    if (currentInquiry.observation?.inspectionAuthorized === false) {
      return { action: 'reject', reason: 'inspection-unauthorized' }
    }
  }
  return { action: 'write', inspection: record }
}

/** 核验启动 observation 补丁；修订不符或已启动时返回 null/none。 */
export function planInspectionStartedPatch({ inquiry, revision = null, jobId = null, at }) {
  if (inquiry === null || inquiry === undefined || typeof inquiry !== 'object') return null
  if (Number.isInteger(revision) && revision !== inquiry.revision) return null
  const observation = inquiry.observation ?? {}
  if (observation.inspectionStarted === true) return { action: 'none' }
  const recordedAt = Number.isFinite(observation.recordedAt)
    ? observation.recordedAt
    : Number.isFinite(inquiry.at) ? inquiry.at : null
  return {
    action: 'write',
    patch: {
      inspectionStarted: true,
      ...(jobId === null || jobId === undefined ? {} : { inspectionJobId: String(jobId) }),
      inquiryToInspectionStartMs: recordedAt === null ? null : Math.max(0, at - recordedAt),
    },
  }
}

/** 一条研究问题的事务性更新：修订、材料授权、核验、清旧核验在同一写入位串行完成。 */
export async function updateInquiry(engine, raw) {
  if (raw === null || typeof raw !== 'object') return null
  const request = {
    ...raw,
    ...(Array.isArray(raw.refs) ? { refs: [...raw.refs] } : {}),
    ...(Array.isArray(raw.materials) ? { materials: [...raw.materials] } : {}),
  }
  return engine.enqueue(async () => {
    const branch = engine.state.branches.get(request.branch)
    if (branch === undefined || branch.status !== 'open') return null
    if (request.expectedRevision !== undefined && request.expectedRevision !== (branch.inquiry?.revision ?? null)) return null
    if (Number.isInteger(request.expectedUserSeq) && request.expectedUserSeq !== engine.latestUserSeq()) return null
    const at = engine.now()
    const plan = planInquiryUpdate({
      branch,
      inquiry: request,
      at,
      authorizeMaterial: (material) => engine.resolveInspectionMaterial({ branchId: branch.id, material }) !== null,
    })
    if (plan.action === 'reject') return null
    if (plan.action === 'none') {
      return { branch: snapshotBranch(branch), inspectionWritten: false, debug: null }
    }
    if (plan.action === 'rephrase') {
      await appendRecord(engine.store, 'branches', {
        op: 'inquiry',
        branchId: branch.id,
        inquiry: plan.inquiry,
        at,
      })
      return {
        branch: snapshotBranch(engine.state.branches.get(branch.id)),
        inspectionWritten: false,
        debug: null,
      }
    }
    await appendRecord(engine.store, 'branches', {
      op: 'inquiry',
      branchId: branch.id,
      inquiry: plan.inquiry,
      at,
    })
    if (plan.inspection !== null) {
      if (request.origin === 'ink-compile' && Number.isInteger(request.reviewedAtSeq) &&
          request.reviewedAtSeq === request.expectedUserSeq && !plan.workspaceResearch &&
          plan.authorized.length === 1 && plan.revision === 1) {
        plan.inspection.reviewedAtSeq = request.reviewedAtSeq
      }
      await appendRecord(engine.store, 'branches', {
        op: 'inspection',
        branchId: branch.id,
        inspection: plan.inspection,
        at,
      })
    } else if (plan.clearInspection) {
      await appendRecord(engine.store, 'branches', {
        op: 'inspection',
        branchId: branch.id,
        inspection: null,
        at,
      })
    }
    return {
      branch: snapshotBranch(engine.state.branches.get(branch.id)),
      inspectionWritten: plan.inspection !== null,
      debug: plan.debug,
    }
  })
}

/** 单条 inspection 的串行写入；排队期间分支关闭或修订过期时放弃。 */
export async function updateInspection(engine, raw) {
  if (raw === null || typeof raw !== 'object') return null
  const request = {
    ...raw,
    ...(Array.isArray(raw.refs) ? { refs: [...raw.refs] } : {}),
    ...(Array.isArray(raw.materials) ? { materials: [...raw.materials] } : {}),
  }
  return engine.enqueue(async () => {
    const branch = engine.state.branches.get(request.branch)
    const at = engine.now()
    const plan = planInspectionUpdate({ branch, inspection: request, at })
    if (plan.action !== 'write') return null
    await appendRecord(engine.store, 'branches', {
      op: 'inspection',
      branchId: branch.id,
      inspection: plan.inspection,
      at,
    })
    return {
      branch: snapshotBranch(engine.state.branches.get(branch.id)),
      written: true,
    }
  })
}

/**
 * observation 更新：在写入位复核当前 inquiry 修订。
 * 调用方未显式给 revision 时，按调用时看到的修订锁定，避免旧批次补丁落到新修订。
 */
export async function recordObservation(engine, branchId, patch, { revision = null } = {}) {
  const before = engine.state.branches.get(branchId)?.inquiry
  if (before === null || before === undefined || typeof before !== 'object') return null
  const expectedRevision = Number.isInteger(revision)
    ? revision
    : Number.isInteger(before.revision) ? before.revision : null
  const cleanPatch = patch !== null && typeof patch === 'object' ? { ...patch } : {}
  return engine.enqueue(async () => {
    const branch = engine.state.branches.get(branchId)
    const inquiry = branch?.inquiry
    if (inquiry === null || inquiry === undefined || typeof inquiry !== 'object') return null
    if (expectedRevision !== null && inquiry.revision !== expectedRevision) return null
    await appendRecord(engine.store, 'branches', {
      op: 'inquiry-observation',
      branchId,
      patch: cleanPatch,
      at: engine.now(),
    })
    return snapshotBranch(engine.state.branches.get(branchId))
  })
}

/** 核验启动：读取与写入都在串行位复核修订，老修订启动不会污染新修订的 observation。 */
export async function markInspectionStarted(engine, branchId, { at = engine.now(), jobId = null, revision = null } = {}) {
  const before = engine.state.branches.get(branchId)?.inquiry
  if (before === null || before === undefined || typeof before !== 'object') return null
  const expectedRevision = Number.isInteger(revision)
    ? revision
    : Number.isInteger(before.revision) ? before.revision : null
  return engine.enqueue(async () => {
    const branch = engine.state.branches.get(branchId)
    const inquiry = branch?.inquiry
    if (inquiry === null || inquiry === undefined || typeof inquiry !== 'object') return null
    if (expectedRevision !== null && inquiry.revision !== expectedRevision) return null
    const planned = planInspectionStartedPatch({ inquiry, revision: expectedRevision, jobId, at })
    if (planned === null) return null
    if (planned.action === 'none') return snapshotBranch(branch)
    await appendRecord(engine.store, 'branches', {
      op: 'inquiry-observation',
      branchId,
      patch: planned.patch,
      at,
    })
    return snapshotBranch(engine.state.branches.get(branchId))
  })
}
