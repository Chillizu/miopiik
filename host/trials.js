import { branchFactIds } from './handoff.js'
import { withEngineDispatchLock } from './dispatch.js'

/** Operator 必须真的返回 jobId 才算启动；未启动不能记成功，也不能写去重标记。 */
function startedJobId(out) {
  if (out === null || typeof out !== 'object') return null
  const jobId = out.jobId
  if (jobId === null || jobId === undefined || String(jobId).trim() === '') return null
  return jobId
}

/** 用派发当时这条批准自己的 U-n，而不是 operator.start 等待期间的新用户消息。 */
function trialEvidence(branch, engine) {
  const approved = Number(branch?.intent?.approvedSeq)
  if (Number.isInteger(approved) && approved > 0) return `U-${approved}`
  if (typeof engine?.latestUserSeq === 'function') {
    const seq = Number(engine.latestUserSeq())
    if (Number.isInteger(seq) && seq > 0) return `U-${seq}`
  }
  return null
}

async function dispatchDue({ agent, engine, operator }, readOnly) {
  if (operator === undefined) throw new Error('没有可用的 Operator 派发器')
  return withEngineDispatchLock(engine, async () => {
    const due = readOnly ? engine.dueInspections() : engine.dueTrialIntents()
    const candidates = []
    for (const branch of Array.isArray(due) ? due : []) {
      if (branch?.id === undefined || candidates.includes(branch.id)) continue
      candidates.push(branch.id)
    }
    const started = []
    for (const branchId of candidates) {
      // 排队或等待前一个分支启动期间，回合可能已变化、分支可能关闭、批准可能过期或核验修订已更新；
      // 在实际 operator.start 之前按当前账本重新复核，不再沿用旧快照。
      const currentDue = readOnly ? engine.dueInspections() : engine.dueTrialIntents()
      const branch = (Array.isArray(currentDue) ? currentDue : []).find((entry) => entry?.id === branchId)
      if (branch === undefined) continue
      const input = readOnly ? branch.inspection.contract : (branch.verdict?.contract ?? branch.intent.contract)
      const options = readOnly
        ? {
            mode: 'inspection',
            readOnly: true,
            readOnlyMaterials: branch.inspection.materials,
            readOnlyScope: branch.inspection.scope === 'workspace' ? 'workspace' : 'materials',
          }
        : {}
      const evidence = readOnly ? null : trialEvidence(branch, engine)
      const revision = readOnly && Number.isInteger(branch.inspection?.inquiryRevision) ? branch.inspection.inquiryRevision : null
      // 锁内建账需要等待。到实际启动的最后一刻仍须是同一次请求。
      const seq = engine.latestUserSeq?.()
      const { inspection, verdict, intent } = branch
      const stillCurrent = () => {
        const live = engine.state.branches.get(branchId)
        if (live?.status !== 'open' || engine.latestUserSeq() !== seq) return false
        return readOnly ? live.inspection === inspection : live.intent === intent && live.verdict === verdict
      }
      try {
        const out = await operator.start({
          stillCurrent,
          agent,
          engine,
          input,
          branchId: branch.id,
          facts: branchFactIds(engine.state, branch),
          ...options,
        })
        const jobId = startedJobId(out)
        if (jobId === null) {
          await engine
            .recordAction({
              action: readOnly ? '核验未启动' : '试做未启动',
              target: branch.id,
              result: 'Operator 未返回 jobId',
              refs: [branch.id],
            })
            .catch(() => undefined)
          continue
        }
        if (!readOnly) {
          if (typeof engine.markTrialDispatched === 'function') {
            await engine.markTrialDispatched(branch.id, { evidence, jobId })
          }
        } else if (typeof engine.markInquiryInspectionStarted === 'function') {
          await engine.markInquiryInspectionStarted(branch.id, { jobId, revision })
        }
        started.push({ branchId: branch.id, ...out })
      } catch (error) {
        await engine
          .recordAction({
            action: readOnly ? '核验未启动' : '试做未启动',
            target: branch.id,
            result: String(error?.message ?? error).slice(0, 160),
            refs: [branch.id],
          })
          .catch(() => undefined)
      }
    }
    return started
  })
}

export function dispatchDueTrials(context) {
  return dispatchDue(context, false)
}

export function dispatchDueInspections(context) {
  return dispatchDue(context, true)
}
