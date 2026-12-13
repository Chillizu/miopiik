/**
 * DSH 版本兼容层（host/compat.js）的回归测试。
 *
 * 这里用「最小能力形状」模拟两代宿主服务，不依赖真实 DSH 版本号：
 *  - 0.2.x：AgentRegistry.roots()、SubagentRuntime.list()、startActivation 的 request 包装、
 *            subagentModelSelection.current()、TeamService.tryMembership()；
 *  - 0.3.x：roots()/list()/current()/tryMembership() 移除，改用 delegationDepth /
 *            getProvider() / 扁平 activation 字段 / allowedRoutes() / isEnabled()。
 *
 * 目标：同一份插件代码在两代宿主上都走对路径，缺能力时安全降级。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  activationSpec,
  isRootAgent,
  isTopLevelSession,
  readSubagentModelSelection,
  subagentProviderName,
  teamBoardEnabled,
} from '../host/compat.js'
import { createOperator } from '../host/operator.js'

// ── 顶层会话判断 ─────────────────────────────────────────────

test('isRootAgent：0.2.x 用 roots() 判定', () => {
  const root = { session: { id: 's-root' } }
  const child = { session: { id: 's-child' } }
  const agents = { roots: () => [root] }
  assert.equal(isRootAgent({ agents, agent: root }), true)
  assert.equal(isRootAgent({ agents, agent: child }), false)
  assert.equal(isRootAgent({ agents, agent: child }), false)
})

test('isRootAgent：roots() 为空时按旧行为视为顶层', () => {
  assert.equal(isRootAgent({ agents: { roots: () => [] }, agent: { session: { id: 's' } } }), true)
})

test('isRootAgent：0.3.x 无 roots() 时看 Session 的 delegationDepth', () => {
  const agents = {}
  assert.equal(isRootAgent({ agents, agent: { session: { header: {} } } }), true, '深度缺失 = 顶层')
  assert.equal(isRootAgent({ agents, agent: { session: { header: { delegationDepth: 0 } } } }), true)
  assert.equal(isRootAgent({ agents, agent: { session: { header: { delegationDepth: 1 } } } }), false, 'Operator 子会话')
  assert.equal(isRootAgent({ agents, agent: { session: { header: { delegationDepth: 3 } } } }), false, '多层子会话')
})

test('isRootAgent：agents 服务取不到时按顶层处理（与旧降级一致）', () => {
  assert.equal(isRootAgent({ agents: undefined, agent: { session: { id: 's' } } }), true)
  assert.equal(isTopLevelSession(undefined), true)
})

// ── 子智能体 provider 选择 ───────────────────────────────────

test('subagentProviderName：配置值优先', () => {
  assert.equal(subagentProviderName({ list: () => ['spawn'] }, 'codex'), 'codex')
  assert.equal(subagentProviderName(undefined, 'codex'), 'codex')
})

test('subagentProviderName：0.2.x 沿用 list() 的顺序语义', () => {
  assert.equal(subagentProviderName({ list: () => ['spawn', 'subagent'] }, undefined), 'subagent')
  assert.equal(subagentProviderName({ list: () => ['spawn', 'fork'] }, undefined), 'spawn')
  assert.equal(subagentProviderName({ list: () => [] }, undefined), undefined)
})

test('subagentProviderName：0.3.x 逐个 getProvider() 探测', () => {
  const service = {
    getProvider: (name) => (name === 'spawn' ? { name } : undefined),
  }
  assert.equal(subagentProviderName(service, undefined), 'spawn')
  assert.equal(subagentProviderName({ getProvider: () => undefined }, undefined), undefined)
})

test('subagentProviderName：list() 抛错时退回 getProvider()', () => {
  const service = {
    list() {
      throw new Error('removed')
    },
    getProvider: (name) => (name === 'spawn' ? { name } : undefined),
  }
  assert.equal(subagentProviderName(service, undefined), 'spawn')
})

// ── startActivation 入参形状 ─────────────────────────────────

test('activationSpec：0.2.x 保持 request 包装', () => {
  const service = { list: () => ['spawn'] }
  const spec = activationSpec(service, {
    provider: 'spawn',
    label: 'O-J-1',
    childId: 'child-1',
    parent: { session: { id: 'p' } },
    prompt: [{ type: 'text', text: 'hi' }],
    agentOptions: { provider: 'p', model: 'm' },
    signal: new AbortController().signal,
  })
  assert.deepEqual(Object.keys(spec).sort(), ['childId', 'delivery', 'label', 'provider', 'request', 'signal'])
  assert.equal(spec.request.parent.session.id, 'p')
  assert.deepEqual(spec.request.agentOptions, { provider: 'p', model: 'm' })
})

test('activationSpec：0.3.x 扁平字段、不带 request', () => {
  const service = { getProvider: () => ({}) }
  const spec = activationSpec(service, {
    provider: 'spawn',
    label: 'O-J-1',
    parent: { session: { id: 'p' } },
    prompt: [{ type: 'text', text: 'hi' }],
    agentOptions: { provider: 'p', model: 'm' },
    signal: new AbortController().signal,
  })
  assert.equal('request' in spec, false, '0.3.x 不接受 request 包装')
  assert.equal(spec.parent.session.id, 'p')
  assert.deepEqual(spec.agentOptions, { provider: 'p', model: 'm' })
  assert.equal('childId' in spec, false, '未预留 childId 时不应出现空字段')
  assert.equal(spec.delivery, 'caller')
})

// ── 子智能体模型白名单 ───────────────────────────────────────

test('readSubagentModelSelection：0.2.x 的 current()', () => {
  const service = { current: () => ({ enabled: true, allowedModels: [{ provider: 'p', model: 'm' }] }) }
  assert.deepEqual(readSubagentModelSelection(service), {
    enabled: true,
    allowedModels: [{ provider: 'p', model: 'm' }],
  })
  assert.deepEqual(readSubagentModelSelection({ current: () => ({ enabled: false, allowedModels: [] }) }), {
    enabled: false,
    allowedModels: [],
  })
  assert.equal(readSubagentModelSelection(undefined), null)
})

test('readSubagentModelSelection：0.3.x 的 allowedRoutes()（关闭时 undefined）', () => {
  assert.deepEqual(readSubagentModelSelection({ allowedRoutes: () => [{ provider: 'p', model: 'm' }] }), {
    enabled: true,
    allowedModels: [{ provider: 'p', model: 'm' }],
  })
  assert.deepEqual(readSubagentModelSelection({ allowedRoutes: () => undefined }), {
    enabled: false,
    allowedModels: [],
  })
  assert.equal(readSubagentModelSelection({}), null, '既无 allowedRoutes 也无 current 时视为服务缺席')
})

test('readSubagentModelSelection：0.3.x 配置非法时抛错而不是放行', () => {
  const service = {
    allowedRoutes() {
      throw new Error('INVALID_MODEL_SELECTION_SETTINGS')
    },
  }
  assert.throws(() => readSubagentModelSelection(service), /INVALID_MODEL_SELECTION_SETTINGS/u)
})

// ── 任务板会籍 ───────────────────────────────────────────────

test('teamBoardEnabled：0.2.x 的 tryMembership()', () => {
  const agent = { session: { id: 's' } }
  assert.equal(teamBoardEnabled({ tryMembership: () => ({ id: 'team-1' }) }, agent), true)
  assert.equal(teamBoardEnabled({ tryMembership: () => undefined }, agent), false)
  assert.equal(teamBoardEnabled(undefined, agent), false)
})

test('teamBoardEnabled：0.3.x 的 isEnabled()', () => {
  const agent = { session: { id: 's' } }
  assert.equal(teamBoardEnabled({ isEnabled: () => true }, agent), true)
  assert.equal(teamBoardEnabled({ isEnabled: () => false }, agent), false)
  assert.equal(teamBoardEnabled({ isEnabled: () => { throw new Error('x') } }, agent), false, '判会籍失败不能阻断派发')
})

// ── 派发整体：0.3.x 形状的宿主也能起来 ───────────────────────

function makeNewHostHarness() {
  const activations = []
  let resolveActivation
  const result = new Promise((resolve) => {
    resolveActivation = resolve
  })
  const listeners = new Map()
  const ctx = {
    on(event, fn) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
      return () => {}
    },
    emit(event, ...args) {
      for (const fn of listeners.get(event) ?? []) fn(...args)
    },
    get(name) {
      if (name === 'subagents') {
        return {
          // 0.3.x：没有 list()，只有 getProvider()
          getProvider: (provider) => (provider === 'spawn' ? { name: provider } : undefined),
          async startActivation(spec) {
            activations.push(spec)
            return { childId: 'child-session-1', result }
          },
        }
      }
      return undefined
    },
  }
  const engine = {
    state: { counters: { job: 0, obs: 0 }, jobs: new Map() },
    async addLoop(loop) {
      return { id: 'L-1', ...loop }
    },
    async addJob(job) {
      this.state.counters.job += 1
      this.state.jobs.set(job.id, { ...job })
    },
    async updateJob(id, patch) {
      const current = this.state.jobs.get(id)
      if (current) this.state.jobs.set(id, { ...current, ...patch })
    },
    async attachJobToBranch() {},
    async deliverNote() {},
    async addDraft() {},
    async recordAction() {},
    async closeLoop() {},
  }
  const operator = createOperator({
    ctx,
    engines: new Map([['parent-session-1', engine]]),
    config: { operatorStallMs: 60_000, operatorTimeoutMs: 60_000, subagentProvider: '' },
    warn: () => {},
    services: {},
  })
  return { ctx, engine, operator, activations, resolveActivation }
}

test('createOperator：0.3.x 宿主上派发走 getProvider + 扁平 activation', async () => {
  const { engine, operator, activations, resolveActivation } = makeNewHostHarness()
  await operator.start({
    agent: { session: { id: 'parent-session-1' } },
    engine,
    input: { goal: '验证 0.3.x 派发', draft: true, model: 'opencode-go/glm-5.3' },
  })
  assert.equal(activations.length, 1)
  const spec = activations[0]
  assert.equal(spec.provider, 'spawn')
  assert.equal('request' in spec, false, '0.3.x 不接受 request 包装')
  assert.equal(spec.parent.session.id, 'parent-session-1')
  assert.deepEqual(spec.agentOptions, { provider: 'opencode-go', model: 'glm-5.3' })
  resolveActivation({ stopReason: 'aborted', output: [] })
})
