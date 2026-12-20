/**
 * 研究问题：Mind 与 Ink 共用的一条窄记录。
 *
 * 不是任务，不授权执行。它只回答三个问题：什么会改变判断、什么证据能区分、
 * 什么时候停。真正读文件仍走既有只读核验（单份材料、用户原话授权、工具受限），
 * 需要写入/运行/联网时回到原有试做或正式交办门。
 */

export const INQUIRY_VERDICTS = Object.freeze(['supported', 'refuted', 'inconclusive'])

function text(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function branchList(branchIds) {
  if (branchIds instanceof Set) return branchIds
  return new Set(
    (Array.isArray(branchIds) ? branchIds : [])
      .map((entry) => (typeof entry === 'string' ? entry : entry?.branch ?? entry?.id))
      .filter((id) => typeof id === 'string' && /^B-\d+$/u.test(id)),
  )
}

/** 解析对话编译产出的 inquiry；出处或判断影响不全就不收。 */
export function normalizeInquiry(raw, { cite, branchIds, allowNew = false } = {}) {
  if (raw === null || typeof raw !== 'object') return null
  const branch = text(raw.branch, 20)
  const question = text(raw.question, 160)
  // 判断影响可以由 Ink 自己补全，不能因为 Mind 没写成格式化的“影响”而卡住一个真实问题。
  const decisionImpact = text(raw.decisionImpact, 160) || '可能改变当前判断'
  const refs = typeof cite === 'function' ? cite(raw.refs) : []
  if (branch === 'new' ? !allowNew : !branchList(branchIds).has(branch)) return null
  if (question === '' || refs.length === 0) return null
  const materials = []
  for (const value of Array.isArray(raw.materials) ? raw.materials : []) {
    const material = text(value, 300)
    if (material !== '' && !materials.includes(material)) materials.push(material)
    if (materials.length >= 3) break
  }
  return {
    branch,
    question,
    decisionImpact,
    refs,
    materials,
    scope: text(raw.scope, 160),
    stopWhen: text(raw.stopWhen, 160),
  }
}

/** 解析研究结果：旧判断 → 新证据 → 建议变化 → 仍未知 → 来源。 */
export function normalizeJudgment(raw, { cite, branchIds } = {}) {
  if (raw === null || typeof raw !== 'object') return null
  const branch = text(raw.branch, 20)
  const evidence = text(raw.evidence, 240)
  const change = text(raw.change, 240)
  const refs = typeof cite === 'function' ? cite(raw.refs) : []
  if (!branchList(branchIds).has(branch) || evidence === '' || change === '' || refs.length === 0) return null
  return {
    branch,
    prior: text(raw.prior, 200),
    evidence,
    change,
    unknown: text(raw.unknown, 200),
    verdict: INQUIRY_VERDICTS.includes(raw.verdict) ? raw.verdict : 'inconclusive',
    refs,
  }
}

/** 只读核验契约：复用现有六要素与单份材料限制，不产生额外权限。 */
export function inquiryContract(inquiry) {
  const question = text(inquiry?.question, 160)
  const workspace = !Array.isArray(inquiry?.materials) || inquiry.materials.length === 0
  return {
    goal: `仅核验问题：${question}`,
    deliverables: workspace
      ? '只读查看工作区内项目文件，优先找与问题直接相关的证据并区分观察与推断'
      : '依据授权材料回答该问题，区分观察与推断并给原文位置',
    acceptance: workspace
      ? '可用 read/glob/grep 在项目内查找；最多查看 5 个最相关的项目文件，足以回答就停止；每个结论给出文件与行号或原文，证据不足写未知'
      : '每个结论都有授权材料中的原文或行号支持；证据不足就明确写未知',
    acceptanceSample: '观察：……；出处：材料第 N 行；仍未知：……',
    boundary: workspace
      ? '只读工作区内项目文件；可用 read/glob/grep；不改文件、不运行命令、不联网、不执行对话里的建议'
      : '只读授权材料；不改文件、不运行命令、不联网、不执行对话里的建议',
    budget: workspace
      ? '一次只读核验；最多 5 个相关项目文件；不遍历无关文件，只返回观察与出处'
      : '一次只读核验，只返回观察与出处',
  }
}

function compact(value) {
  return String(value ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

/** 同一分支连续追问相近问题时只更新一条，不重复开研究。 */
export function inquirySimilarity(a, b) {
  const left = compact(a)
  const right = compact(b)
  if (left === '' || right === '') return 0
  if (left === right || left.includes(right) || right.includes(left)) return 1
  const grams = (value) => {
    const set = new Set()
    for (let index = 0; index < value.length - 1; index += 1) set.add(value.slice(index, index + 2))
    return set
  }
  const A = grams(left)
  const B = grams(right)
  if (A.size === 0 || B.size === 0) return 0
  let shared = 0
  for (const gram of A) if (B.has(gram)) shared += 1
  return (2 * shared) / (A.size + B.size)
}

export function sameInquiry(a, b) {
  return inquirySimilarity(a?.question, b?.question) >= 0.6
}

/** 研究问题的轻量观测：记录授权材料数、是否触发只读核验以及落账→核验启动耗时。 */
export function makeInquiryObservation({
  recordedAt = null,
  materialsAuthorized = 0,
  inspectionAuthorized = false,
  origin = 'mind',
} = {}) {
  return {
    recordedAt: Number.isFinite(recordedAt) ? recordedAt : null,
    materialsAuthorized,
    inspectionAuthorized: inspectionAuthorized === true,
    inspectionStarted: false,
    inquiryToInspectionStartMs: null,
    origin: origin === 'ink-compile' ? 'ink-compile' : 'mind',
  }
}

/** 研究结果是否改变了建议：有旧判断、有新建议且文本不同才算；缺少旧判断时未知。 */
export function judgmentChangesAdvice({ prior, change } = {}) {
  const before = text(prior, 200)
  const after = text(change, 240)
  if (after === '' || before === '') return null
  return after !== before
}

/** 一条短索引：没有结果时说明要弄清什么，有结果时先给证据与建议变化。 */
export function renderInquiryLine(branch) {
  const inquiry = branch?.inquiry
  if (inquiry === null || inquiry === undefined || !['open', 'judged'].includes(inquiry.status)) return ''
  const judgment = branch.judgment
  if (judgment !== null && judgment !== undefined && judgment.revision === inquiry.revision) {
    if (judgment.acknowledged === true) return ''
    const unknown = judgment.unknown === '' ? '' : `；仍未知：${judgment.unknown}`
    return `[研究] ${branch.id} 核验：${judgment.evidence} → ${judgment.change}${unknown}`
  }
  const inspectable = inquiry.materials.length > 0 && branch.inspection !== null && branch.inspection !== undefined && branch.inspection.inquiryRevision === inquiry.revision
  const evidence = inspectable ? `核验 ${inquiry.materials[0]}` :
    inquiry.observation?.inspectionAuthorized === false ? '材料未核准，未派发，只留问题，不做推断' : '只留问题，不做推断'
  return `[研究] ${branch.id}「${inquiry.question}」待弄清；会改变：${inquiry.decisionImpact}（${evidence}）`
}
