import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../index.js'

const tick = async (n = 12) => { for (let i = 0; i < n; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)) }

test('真实 index.apply 入口：一次 turn/end + 延迟 Ink 判定 -> 触发同一个试做派发入口', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'miopiik-index-trial-'))
  try {
    const handlers = new Map()
    const registered = []
    const activations = []
    const modelRoutes = []
    const modelInputs = []
    let selection = { provider: 'session-provider', model: 'initial-model' }
    let agent
    let releaseModel
    let streamStarted = false
    const modelGate = new Promise((resolve) => { releaseModel = resolve })
    const trialContract = {
      goal: '做一个 L3 进度条小样',
      deliverables: '一个可点开的静态小样',
      acceptance: '三个区块都能展开',
      acceptanceSample: '点历史 / 需你决定 / Ink 简报都能看到内容',
      boundary: '不改现有 L3 文本结构',
      budget: '10 分钟',
    }
    const subagents = {
      list: () => ['subagent'],
      async startActivation(request) {
        activations.push(request)
        return { childId: 'child-1', result: new Promise(() => {}) }
      },
    }
    const llm = {
      async *stream({ provider, model, messages }) {
        modelRoutes.push({ provider, model })
        modelInputs.push(messages[0].content[0].text)
        streamStarted = true
        await modelGate
        yield {
          type: 'text-delta',
          text: JSON.stringify({ claims: [], loops: [], trial: { branch: 'B-1', verdict: 'try', reason: '用户明确同意，范围小', refs: ['U-1'], contract: trialContract } }),
        }
      },
    }
    const ctx = {
      inject(_names, callback) {
        callback({ systemPrompt: { section() {}, context() {} }, compaction: null, subagentModelSelection: null })
      },
      on(name, handler) {
        if (!handlers.has(name)) handlers.set(name, [])
        handlers.get(name).push(handler)
      },
      get(name) {
        if (name === 'agents') return { list: () => (agent === undefined ? [] : [agent]), roots: () => (agent === undefined ? [] : [agent]) }
        if (name === 'workingDirectory') return { get: () => dir }
        if (name === 'subagents') return subagents
        if (name === 'llm') return llm
        if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) }
        return undefined
      },
      effect(fn) { fn() },
      logger() { return { warn() {} } },
      tools: { register(definition) { registered.push(definition) } },
    }

    apply(ctx, { stateRoot: '.dsh/miopiik' })
    agent = {
      session: { id: 'session-1', header: { cwd: dir } },
      ctx: { tools: { restrict() {} } },
      model: { current: () => selection },
    }
    const lead = ctx.agent
    void lead
    handlers.get('agent/created')?.[0]?.({ agent })

    // 宿主不等 Ink 打开账本：第一轮和用户原话可先到。
    handlers.get('session/event')?.[0]?.(agent.session, { type: 'turn/start', data: { turn: 1 } })
    handlers.get('session/event')?.[0]?.(agent.session, {
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '那就试试，先做个小样。' }] },
    })
    const branchTool = registered.find((entry) => entry.name === 'ink_branch')
    assert.ok(branchTool !== undefined)
    // 全量测试并行时，异步账本初始化可能慢于固定等待；轮询到工具真正可用。
    let ready = false
    for (let i = 0; i < 200 && !ready; i += 1) {
      try {
        await branchTool.execute({ action: 'list' }, { agent })
        ready = true
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }
    assert.equal(ready, true, 'Ink 运行时应在等待窗口内就绪')
    const opened = await branchTool.execute({
      action: 'open',
      label: 'L3 进度条试做',
      summary: '用户同意先做一版可点开的小样',
      intent: { agreed: true },
    }, { agent })
    assert.equal(opened.branch.id, 'B-1')
    assert.equal(opened.branch.intent.approvedSeq, 1)

    // 真实的一次 turn/end；Ink 模型延迟返回。
    selection = { provider: 'session-provider', model: 'switched-model' }
    handlers.get('session/event')?.[0]?.(agent.session, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '先尝试三个区块各有一个展开入口。' }] } },
    })
    handlers.get('session/event')?.[0]?.(agent.session, { type: 'turn/end', data: { turn: 1 } })
    for (let i = 0; i < 100 && !streamStarted; i += 1) await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(streamStarted, true, 'Ink 对话编译应已启动')
    assert.deepEqual(modelRoutes, [selection], 'Ink 跟随当前会话的模型，而不是进程默认或创建时的模型')
    assert.match(modelInputs[0], /U-2｜assistant｜先尝试三个区块各有一个展开入口。/u)
    assert.equal(activations.length, 0, '判定未返回前不得派发')

    // 放开延迟的 Ink 判定：分支 verdict=try；同一个派发入口应被触发。
    releaseModel()
    await new Promise((resolve) => setTimeout(resolve, 80))
    assert.equal(activations.length, 1, 'Ink 判定落账后应启动一个 Operator')
    const ledger = join(dir, '.dsh/miopiik/sessions/session-1')
    const observation = JSON.parse((await readFile(join(ledger, 'observations.jsonl'), 'utf8')).split('\n')[0])
    assert.equal(observation.kind, 'user')
    assert.equal(observation.turn, 1)
    assert.match(await readFile(join(ledger, 'ink-context.jsonl'), 'utf8'), /那就试试，先做个小样。/)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
  }
})
