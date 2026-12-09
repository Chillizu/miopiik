import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openStore } from '../host/store.js'
import { Engine } from '../host/engine.js'
import { createOperator } from '../host/operator.js'
import { registerTools } from '../host/tools.js'

const tick = async (n = 12) => { for (let i = 0; i < n; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)) }

test('协作链路验证：真实工具 + Engine 流转，Operator 用桩；不证明 Ink 自主决定立项', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'miopiik-collab-'))
  try {
    const store = await openStore(dir, 'session-1')
    const engine = new Engine({ store, sessionId: 'session-1' })
    let resolveResult
    const result = new Promise((resolve) => { resolveResult = resolve })
    const subagents = {
      list: () => ['subagent'],
      async startActivation() {
        return { childId: 'child-1', result }
      },
    }
    const operator = createOperator({
      ctx: {
        on() { return () => {} },
        get(name) { return name === 'subagents' ? subagents : undefined },
      },
      engines: new Map(),
      config: { operatorStallMs: 60_000, operatorTimeoutMs: 60_000 },
      warn: () => {},
    })
    const registered = []
    registerTools({ tools: { register: (definition) => registered.push(definition) } }, new Map([['session-1', engine]]), operator, {})
    const byName = (name) => {
      const tool = registered.find((entry) => entry.name === name)
      assert.ok(tool !== undefined, `${name} 应已注册`)
      return tool
    }
    const exec = { agent: { session: { id: 'session-1' } } }

    // 1. 用户和 Mind 聊出灵感。
    engine.observe({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '我有个想法：把 L3 简报做成可点开的进度条' }] } })
    engine.observe({ type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '可以，先让 Ink 在后台试一版，我们继续聊' }] } } })
    await engine.queue
    await engine.finishTurn(1)

    // 2. 同一个 exec 的 Mind 发起意图：开分支；走现有 ink_branch 入口。
    //    这证明链路可走通，不证明 Ink 会自行决定立项或选择打断时机。
    const opened = await byName('ink_branch').execute({
      action: 'open',
      label: 'L3 进度条',
      summary: '把 L3 简报做成可点开的进度条',
      premise: '聊到这里觉得值得试一版',
      forkedAtTurn: 1,
    }, exec)
    const branchId = opened.branch.id
    assert.equal(branchId, 'B-1')

    // 3. 同一个 exec 主动调用现有 ink_dispatch；任务组织仍走原链路，不新增任务系统。
    const dispatched = await byName('ink_dispatch').execute({
      goal: '做一版可点开的 L3 进度条原型',
      deliverables: '一个可点开看步骤的静态原型',
      acceptance: '能点开看到 L3 三步',
      acceptanceSample: '点历史 / 需你决定 / Ink 简报都能展开',
      boundary: '不改现有 L3 文本结构',
      budget: '10 分钟',
      branch: 'L3 进度条',
    }, exec)
    assert.match(dispatched.jobId, /^J-/)
    assert.equal(engine.state.jobs.get(dispatched.jobId).state, 'running')

    // 4. 对话继续：Operator 在后台跑，Mind 不被卡。
    engine.observe({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '先别切走，我们继续聊交互。' }] } })
    engine.observe({ type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: '好，后台跑着，我们继续。' }] } } })
    await engine.queue
    await engine.finishTurn(2)
    assert.ok(engine.state.observations.some((entry) => entry.kind === 'user' && entry.text.includes('继续聊交互')), '对话没被派发卡住')

    // 5. Operator 结果回 Ink；不直接塞给用户。
    resolveResult({ stopReason: 'completed', output: [{ type: 'text', text: '原型跑通：三个区块都能点开。' }] })
    await tick(20)
    assert.equal(engine.state.jobs.get(dispatched.jobId).state, 'done')
    assert.ok(engine.inboxView({ all: true }).previews.length > 0, '结果进了 Ink 收件箱')

    // 6. 下一轮 L3 把结果压成一行，并带回原分支；不是整段倾倒。
    await engine.finishTurn(3)
    const l3 = engine.l3Text()
    assert.match(l3, /\[简报\] I-1[^\n]*有结果了/)
    assert.doesNotMatch(l3, /\[需你决定\]/)
    assert.match(l3, new RegExp(branchId))
    assert.doesNotMatch(l3, /原型跑通：三个区块都能点开。/, '结果正文留在 detail，不整段进 L3')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
