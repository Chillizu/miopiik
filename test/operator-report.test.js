import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine } from '../host/engine.js'
import { openStore } from '../host/store.js'
import { registerTools } from '../host/tools.js'

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'ink-reports-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const engine = new Engine({ sessionId: 'main', store: await openStore(dir, 'main') })
  const branch = await engine.openBranch({ label: '字幕测试' })
  await engine.applyInquiry({ branch: branch.id, question: '导出是否偏移', refs: ['U-1'] })
  await engine.addJob({
    id: 'J-1', childId: 'worker', branchId: branch.id, state: 'running',
    handoff: { inquiryRevision: 1, branchId: branch.id },
  })
  const tools = new Map()
  registerTools({ tools: { register: tool => tools.set(tool.name, tool) } },
    new Map([['main', engine]]), { engineForChild: id => id === 'worker' ? engine : undefined })
  const report = (id = 'worker', evidence = 'sample.srt 第三行') =>
    tools.get('ink_report').execute({ claim: '导出有偏移', evidence }, { agent: { session: { id } } })
  return { engine, report, branch }
}

test('报告只能由当前执行者提交，缺证据、已请求停止或没有运行任务时不能落成事实', async t => {
  const { engine, report } = await setup(t)
  await assert.rejects(report('main'), /Operator/)
  await assert.rejects(report('worker', '  '), /证据/)
  await engine.updateJob('J-1', { cancelRequested: true })
  await assert.rejects(report(), /停止/)
  await engine.updateJob('J-1', { cancelRequested: false, state: 'done' })
  await assert.rejects(report(), /运行/)
  assert.equal(engine.state.facts.size, 0)
})

test('排队中的改口优先于 ink_report，不能从旁路把旧方向写入事实或上下文', async t => {
  const { engine, branch, report } = await setup(t)
  const change = engine.applyInquiry({ branch: branch.id, question: '只检查预览', refs: ['U-2'] })
  await assert.rejects(report(), /修订/)
  await change
  assert.equal(engine.state.facts.size, 0)
  assert.doesNotMatch(engine.inkContext(), /导出有偏移/)
})

test('有证据的报告保留出处且不冒充用户确认', async t => {
  const { engine, report } = await setup(t)
  const { fact } = await report()
  assert.equal(fact.source, 'operator')
  assert.deepEqual(fact.provenance, ['job:J-1', 'sample.srt 第三行'])
  assert.equal(fact.decision, undefined)
  assert.match(engine.inkContext(), /导出有偏移/)
})

test('先收到报告再停止，已撤回结论不能在折叠和重开后回来', async t => {
  const { engine, report } = await setup(t)
  const { fact } = await report()
  await engine.foldInkContext('test')
  await engine.updateJob('J-1', { cancelRequested: true })
  const replay = new Engine({ sessionId: 'main', store: await openStore(engine.stateDir, 'main') })
  for (const e of [engine, replay]) {
    assert.equal(e.state.facts.get(fact.id).stale, true)
    assert.equal(e.listFacts().length, 0)
    assert.doesNotMatch(e.inkContext(), /导出有偏移/)
  }
})

test('显式事实操作也要查真人依据，不能让回合结束事件冒充更正或就地改掉原话', async t => {
  const { engine } = await setup(t)
  const tools = new Map()
  registerTools({ tools: { register: tool => tools.set(tool.name, tool) } }, new Map([['main', engine]]))
  const write = args => tools.get('ink_facts').execute(args, { agent: { session: { id: 'main' } } })
  const say = async text => {
    engine.observe({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
    await engine.queue
  }
  await say('只改文案，不加入口。')
  await write({ action: 'add', source: 'user', claim: '不加入口' })
  engine.observe({ type: 'turn/end', data: { turn: 1 } })
  await engine.queue
  await say('我有点累，接下来你自己决定吧。')
  const revision = { action: 'revise', id: 'F-1', claim: '添加真实入口', source: 'user' }
  await assert.rejects(write(revision), /没有可核实/)
  await assert.rejects(write({ action: 'invalidate', id: 'F-1' }), /没有可核实/)
  await say('我改主意了，添加真实入口。')
  await assert.rejects(write({ ...revision, provenance: ['U-2'] }), /最新用户/)
  const { fact } = await write(revision)
  assert.equal(fact.decision.supersedes, 'F-1')
  assert.equal(fact.decision.ref, 'U-' + engine.latestUserSeq())
  assert.equal(engine.state.facts.get('F-1').claim, '不加入口')
  assert.equal(engine.state.facts.get('F-1').stale, true)
})
