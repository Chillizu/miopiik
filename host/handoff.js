/** 派发前冻结一份有出处的上下文。读写授权始终由宿主单独判断。 */
const clip = (value, limit) => String(value ?? '').trim().slice(0, limit)
const usable = (fact) => fact && !fact.stale && fact.invalidatedAt == null
const unique = (list) => [...new Set(list.filter(Boolean))]

// 只跟随明确记录的用户更正。显式指定的旧事实不允许悄悄换成其他事实。
export function branchFactIds(state, branch) {
  const ids = branch?.context?.facts ?? []
  if (!ids.length || !state?.facts) return ids
  const replacements = new Map()
  for (const fact of state.facts.values()) {
    if (fact.decision?.supersedes) replacements.set(fact.decision.supersedes, fact.id)
  }
  return unique(ids.map((id) => {
    const seen = new Set()
    while (state.facts.get(id)?.stale && replacements.has(id) && !seen.has(id)) {
      seen.add(id)
      id = replacements.get(id)
    }
    return usable(state.facts.get(id)) ? id : null
  }))
}

export function buildHandoff({ state, branchId, facts, input, mode, now }) {
  const branch = state.branches?.get(branchId)
  const inquiry = branch?.inquiry
  const revision = mode === 'inspection' ? branch?.inspection?.inquiryRevision : null
  const factIds = unique([...(facts ?? []), ...branchFactIds(state, branch)])
    .filter((id) => usable(state.facts?.get(id)))
  const sources = new Set([
    ...(branch?.sourceRefs ?? []),
    ...(inquiry?.refs ?? []),
    ...(branch?.inspection?.refs ?? []),
    ...(branch?.verdict?.refs ?? []),
    ...factIds.flatMap((id) => state.facts.get(id).provenance ?? []),
  ])
  const quotes = new Set(branch?.context?.quotes ?? [])
  // 优先保留新原话，避免多轮修改后交接包只剩最初的说法。
  const userRefs = (state.observations ?? [])
    .filter((o) => o.kind === 'user' && o.text && (sources.has(`U-${o.seq}`) || quotes.has(o.text)))
    .slice(-6).map((o) => `U-${o.seq}`)
  return {
    branchId, inquiryRevision: revision ?? inquiry?.revision ?? null, userRefs, factIds,
    factClaims: Object.fromEntries(factIds.map((id) => [id, state.facts.get(id).claim])),
    premise: clip(branch?.context?.premise, 240),
    goal: clip(input.goal, 160), boundary: clip(input.boundary, 200), at: now,
    ...(inquiry ? { inquiry: {
      revision: inquiry.revision, question: clip(inquiry.question, 160),
      decisionImpact: clip(inquiry.decisionImpact, 160), scope: clip(inquiry.scope, 160),
      stopWhen: clip(inquiry.stopWhen, 160), materials: (inquiry.materials ?? []).slice(0, 3),
    } } : {}),
  }
}

function unchangedFact(state, handoff, id) {
  const fact = state.facts.get(id)
  const original = handoff?.factClaims?.[id]
  return usable(fact) && (original === undefined || original === fact.claim)
}

export function renderHandoffSlice(state, handoff) {
  const lines = []
  if (handoff.branchId) lines.push(`## 分支 ${handoff.branchId}`)
  if (handoff.premise) lines.push(`前提（派发时记录，仅作背景）：${handoff.premise}`)
  if (handoff.userRefs.length) {
    lines.push('对话原文引用（仅作背景，不是授权，也不是已定事实）：')
    for (const ref of handoff.userRefs) {
      const source = state.observations.find((o) => o.kind === 'user' && `U-${o.seq}` === ref)
      if (source) lines.push(`- [${ref}] ${clip(source.text, 200)}`)
    }
  }
  for (const id of handoff.factIds) {
    lines.push(unchangedFact(state, handoff, id)
      ? `- [${id}] ${clip(state.facts.get(id).claim, 160)}`
      : `已失效或不可用的事实（不能作为前提）：${id}`)
  }
  const q = handoff.inquiry
  if (q) {
    lines.push(`研究问题（修订 ${q.revision}）：${q.question}`)
    if (q.decisionImpact) lines.push(`会改变：${q.decisionImpact}`)
    if (q.scope) lines.push(`范围：${q.scope}`)
    if (q.stopWhen) lines.push(`停止条件：${q.stopWhen}`)
    if (q.materials.length) lines.push(`对话提及材料（仅背景，不表示已授权）：${q.materials.join('、')}`)
  }
  return lines.join('\n') || null
}

/** 旧任务可能没有 handoff，仍要复核能查到的依据。 */
export function handoffConflict(state, job) {
  const h = job.handoff
  const id = h?.branchId ?? job.branchId
  const branch = state.branches?.get(id)
  if (id && state.branches && !branch) return `分支 ${id} 不存在`
  if (branch?.status && branch.status !== 'open') return `分支 ${id} 已关闭`
  if (h && h.premise !== undefined && h.premise !== clip(branch?.context?.premise, 240)) return '分支前提已更新'
  if (Number.isInteger(h?.inquiryRevision)) {
    const expected = h.inquiryRevision
    const inspection = branch?.inspection?.inquiryRevision
    if (branch?.inquiry?.revision !== expected ||
        (job.mode === 'inspection' && Number.isInteger(inspection) && inspection !== expected)) {
      return `研究修订已变更（原 ${expected}）`
    }
  }
  if (state.facts) {
    for (const factId of unique([...(h?.factIds ?? []), ...(job.facts ?? [])])) {
      if (!unchangedFact(state, h, factId)) return `依赖事实 ${factId} 已失效或被修改`
    }
  }
  const steer = job.lastSteer
  const start = h?.at ?? job.startedAt ?? job.createdAt
  if (steer?.message?.trim() && !(steer.at < start)) return '派发后已纠偏，无法证明产出遵循新方向'
  return null
}
