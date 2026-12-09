/**
 * Ink 的试做入口（最小闭环）：
 * - 只在分支 intent.agreed === true 且六要素契约齐全时派发；
 * - 复用现有 operator.start（ink_dispatch 走的同一条路径）；
 * - 结果仍走 Operator → Ink 收件箱；不新增通知优先级、不写对话、不 commit。
 *
 * 这里没有「Ink 自己决定立项」的模型判断：判断由 Ink 在回合中写 intent 表达，
 * 本模块只执行已经明确的意图；模糊灵感不派发。
 */

export async function dispatchDueTrials({ agent, engine, operator }) {
  if (operator === undefined) throw new Error('没有可用的 Operator 派发器')
  const due = engine.dueTrialIntents()
  const started = []
  for (const branch of due) {
    const intent = branch.intent
    const contract = branch.verdict?.contract ?? intent.contract
    try {
      const out = await operator.start({
        agent,
        engine,
        input: contract,
        branchId: branch.id,
        facts: Array.isArray(branch.context?.facts) ? branch.context.facts : [],
      })
      started.push({ branchId: branch.id, ...out })
    } catch (error) {
      await engine
        .recordAction({
          action: '试做未启动',
          target: branch.id,
          result: String(error?.message ?? error).slice(0, 160),
          refs: [branch.id],
        })
        .catch(() => undefined)
    }
  }
  return started
}


/**
 * Ink 主动只读核验：不需要用户说「我想试试」；宿主先验证分支、引用和契约，
 * 再走同一个 operator.start，并强制 readOnly 工具面。
 */
export async function dispatchDueInspections({ agent, engine, operator }) {
  if (operator === undefined) throw new Error('没有可用的 Operator 派发器')
  const due = engine.dueInspections()
  const started = []
  for (const branch of due) {
    const inspection = branch.inspection
    try {
      const out = await operator.start({
        agent,
        engine,
        input: inspection.contract,
        branchId: branch.id,
        facts: Array.isArray(branch.context?.facts) ? branch.context.facts : [],
        mode: 'inspection',
        readOnly: true,
        readOnlyMaterials: inspection.materials,
      })
      started.push({ branchId: branch.id, ...out })
    } catch (error) {
      await engine
        .recordAction({
          action: '核验未启动',
          target: branch.id,
          result: String(error?.message ?? error).slice(0, 160),
          refs: [branch.id],
        })
        .catch(() => undefined)
    }
  }
  return started
}
