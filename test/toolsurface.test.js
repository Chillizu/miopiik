import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import { INK_TOOL_NAMES } from '../host/engine.js'

const here = dirname(fileURLToPath(import.meta.url))
const toolsSource = readFileSync(join(here, '..', 'host', 'tools.js'), 'utf8')

/** 工具面里真实注册的所有 ink_* 名字。 */
function registeredTools() {
  const names = new Set()
  for (const match of toolsSource.matchAll(/name:\s*'(ink_[a-z_]+)'/gu)) names.add(match[1])
  return [...names].sort()
}

/** 只给 Operator 的通道：Mind 被单独 restrict 掉，所以它不在 INK_TOOL_NAMES 里。 */
const OPERATOR_ONLY = ['ink_ask', 'ink_report']

test('除 Operator 专用通道外，注册的每个 ink_* 都在拒绝列表里（子 agent 拿不到）', () => {
  const registered = registeredTools()
  assert.ok(registered.length > 5, '应该能读到工具名')
  const missing = registered
    .filter((name) => !INK_TOOL_NAMES.includes(name))
    .filter((name) => !OPERATOR_ONLY.includes(name))
  assert.deepEqual(missing, [], `这些工具没进 INK_TOOL_NAMES：${missing.join(', ')}`)
})

test('Operator 专用通道绝不进拒绝列表（否则它就没法提问了）', () => {
  for (const name of OPERATOR_ONLY) {
    assert.ok(registeredTools().includes(name), `${name} 应已注册`)
    assert.ok(!INK_TOOL_NAMES.includes(name), `${name} 不该在 INK_TOOL_NAMES 里`)
  }
})

test('拒绝列表里没有未注册的名字（防止拼错后静默无效）', () => {
  const registered = new Set(registeredTools())
  const stale = INK_TOOL_NAMES.filter((name) => !registered.has(name))
  assert.deepEqual(stale, [], `这些名字在列表里但没注册：${stale.join(', ')}`)
})


test('真实注册一次：源码里出现的每个 ink_* 都真的注册上了（防止漏包装 register）', async () => {
  const { registerTools } = await import('../host/tools.js')
  const names = []
  const ctx = { tools: { register: (definition) => { names.push(definition.name) } } }
  registerTools(ctx, new Map(), {}, {})
  const expected = [...new Set([...toolsSource.matchAll(/name:\s*'(ink_[a-z_]+)'/gu)].map((match) => match[1]))]
  const missing = expected.filter((name) => !names.includes(name))
  assert.deepEqual(missing, [], `这些工具只在源码里，没有真的注册：${missing.join(', ')}`)
})

test('MIO-45：开环与事实工具不再声明会被静默忽略的 intent；试做入口只在 ink_branch', () => {
  const blockOf = (name) => {
    const at = toolsSource.indexOf(`name: '${name}'`)
    assert.ok(at >= 0, `找不到工具 ${name}`)
    const end = toolsSource.indexOf('ctx.tools.register(', at)
    return toolsSource.slice(at, end < 0 ? undefined : end)
  }
  for (const name of ['ink_loops', 'ink_facts']) {
    const block = blockOf(name)
    assert.doesNotMatch(block, /\bintent:\s*\{/u, `${name} 不应再声明 intent`)
    assert.doesNotMatch(block, /args\.intent/u, `${name} 不应再消费 intent`)
  }
  assert.match(blockOf('ink_branch'), /\bintent:\s*\{/u, 'ink_branch 才是试做意图入口')
  assert.match(blockOf('ink_branch'), /case 'intent'/u)
})
