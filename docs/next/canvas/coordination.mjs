// Synthetic records only. No operator is started.
export async function addCoordination(engine) {
  await engine.addJob({
    id: 'J-1', branchId: 'B-1', label: '核对三份访谈原话', state: 'running', childId: null,
    contract: { goal: '核对三份访谈里关于邀请页的说法', boundary: '只读访谈材料，不修改任何数据' },
  })
  await engine.updateJob('J-1', { childId: 'example-1' })
  await engine.addJob({
    id: 'J-2', branchId: 'B-1', label: '核查邀请页代码入口条件', state: 'running', childId: null,
    contract: { goal: '确认哪些用户能看见跳过入口', boundary: '只读代码与配置，不修改任何文件' },
  })
  await engine.updateJob('J-2', { childId: 'example-2' })
  await engine.deliverNote({
    kind: 'answer', why: 'cite:quote', refs: ['J-1', 'U-2'], branch: 'B-1', conf: 'mid',
    question: '能确定他们都没看到跳过入口吗？',
    claim: '有人想先自己用，但不能确定他们都没找到跳过入口。',
  })
  await engine.updateJob('J-1', { state: 'done', stopReason: 'completed', stopConfirmed: true, endedAt: engine.now() })
  await engine.deliverNote({
    kind: 'absorb', why: 'compile:no-signal', branch: 'B-1', refs: ['J-1'], conf: 'mid',
    claim: '三份访谈都提到停在邀请页，原因仍待核实。',
  })
  await engine.observe({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '先别看代码了，只看访谈。' }] } })
  await engine.queue
  await engine.updateJob('J-2', { cancelRequested: true, cancelReason: '先别看代码了，只看访谈。' })
}
