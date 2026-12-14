import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openStore } from '../host/store.js'
import { Engine } from '../host/engine.js'
import { registerTools } from '../host/tools.js'

test('ink_recall 关键词查询补充宿主 sessionQuery 的对话/工具全文命中', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'miopiik-native-recall-'))
  try {
    const engine = new Engine({ store: await openStore(dir, 's1'), sessionId: 's1' })
    const definitions = new Map()
    const requests = []
    const ctx = {
      tools: { register: (definition) => definitions.set(definition.name, definition) },
      get(name) {
        if (name !== 'sessionQuery') return undefined
        return {
          async searchEvents(request) {
            requests.push(request)
            return {
              items: [
                { sessionId: 's1', seq: 3, type: 'user/message', time: 1000, snippet: '用户也提到了' },
                { sessionId: 's1', seq: 5, type: 'tool/result', time: 2000, snippet: 'ninja: build failed' },
              ],
            }
          },
        }
      },
    }
    registerTools(ctx, new Map([['s1', engine]]), {}, {})
    const recall = definitions.get('ink_recall')
    assert.ok(recall !== undefined)
    const result = await recall.execute(
      { query: 'ninja', limit: 10 },
      { agent: { session: { id: 's1' } } },
    )
    assert.equal(requests.length, 1)
    assert.deepEqual(requests[0], { sessionId: 's1', query: 'ninja', limit: 10 })
    const transcript = result.hits.filter((hit) => hit.kind === 'transcript')
    assert.equal(transcript.length, 1, '用户消息不重复，工具结果补进来')
    assert.equal(transcript[0].type, 'tool/result')
    assert.match(transcript[0].text, /build failed/u)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('ink_recall 带 loop/branch 过滤时不调用跨范围的 sessionQuery', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'miopiik-native-recall-filter-'))
  try {
    const engine = new Engine({ store: await openStore(dir, 's1'), sessionId: 's1' })
    const definitions = new Map()
    let called = 0
    const ctx = {
      tools: { register: (definition) => definitions.set(definition.name, definition) },
      get(name) {
        if (name !== 'sessionQuery') return undefined
        return {
          async searchEvents() {
            called += 1
            return { items: [] }
          },
        }
      },
    }
    registerTools(ctx, new Map([['s1', engine]]), {}, {})
    const recall = definitions.get('ink_recall')
    await recall.execute(
      { query: 'x', loop: 'L-1', limit: 5 },
      { agent: { session: { id: 's1' } } },
    )
    assert.equal(called, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
