/** Ink 的试做与只读核验都走 Operator 的派发链路。 */
async function dispatchDue({ agent, engine, operator }, readOnly) {
  if (operator === undefined) throw new Error('没有可用的 Operator 派发器')
  const due = readOnly ? engine.dueInspections() : engine.dueTrialIntents()
  const started = []
  for (const branch of due) {
    try {
      const input = readOnly ? branch.inspection.contract : (branch.verdict?.contract ?? branch.intent.contract)
      const options = readOnly
        ? {
            mode: 'inspection',
            readOnly: true,
            readOnlyMaterials: branch.inspection.materials,
            readOnlyScope: branch.inspection.scope === 'workspace' ? 'workspace' : 'materials',
          }
        : {}
      const out = await operator.start({
        agent,
        engine,
        input,
        branchId: branch.id,
        facts: Array.isArray(branch.context?.facts) ? branch.context.facts : [],
        ...options,
      })
      if (!readOnly && typeof engine.markTrialDispatched === 'function') {
        const evidence = typeof engine.latestUserSeq === 'function' ? `U-${engine.latestUserSeq()}` : null
        await engine.markTrialDispatched(branch.id, { evidence, jobId: out.jobId })
      }
      if (readOnly && out?.jobId !== undefined && typeof engine.markInquiryInspectionStarted === 'function') {
        await engine.markInquiryInspectionStarted(branch.id, {
          jobId: out.jobId,
          revision: Number.isInteger(branch.inspection?.inquiryRevision) ? branch.inspection.inquiryRevision : null,
        })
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
}

export function dispatchDueTrials(context) {
  return dispatchDue(context, false)
}

export function dispatchDueInspections(context) {
  return dispatchDue(context, true)
}
