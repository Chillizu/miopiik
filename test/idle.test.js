import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openStore } from '../host/store.js'
import { Engine } from '../host/engine.js'

const T0 = Date.UTC(2026, 10, 1, 10, 0, 0)

async function fixture(config) {
  const dir = await mkdtemp(join(tmpdir(), 'miopiik-idle-'))
  const store = await openStore(dir, 'session-1')
  let clock = T0
  const engine = new Engine({ store, sessionId: 'session-1', now: () => clock, config })
  return {
    engine,
    advance(ms) {
      clock += ms
    },
    async cleanup() {
      await rm(dir, { recursive: true, force: true })
    },
  }
}

async function seedUserAndLoop(ctx) {
  ctx.engine.observe({
    type: 'user/message',
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: '我想想这个方向' }] },
  })
  await ctx.engine.addLoop({ text: 'Ink 的自主边界还没定', type: 'forming-intent' })
  await ctx.engine.queue
}

test('空闲提议：开启且过阈值时，投一条草稿提议，不自动派发', async () => {
  const ctx = await fixture({ proactiveIdle: true, proactiveIdleMs: 1000 })
  try {
    await seedUserAndLoop(ctx)
    ctx.advance(2000)
    const note = await ctx.engine.checkIdle()
    assert.equal(note.kind, 'preview')
    assert.match(note.claim, /你离开了一会儿/)
    assert.match(note.claim, /Ink 的自主边界/)
    const inbox = [...ctx.engine.state.inbox.values()]
    assert.equal(inbox.length, 1, '只投一条提议')
    assert.equal(inbox[0].loopId, 'L-1')
    assert.equal(ctx.engine.state.jobs.size, 0, '只提议，不自动开 Operator')
  } finally {
    await ctx.cleanup()
  }
})

test('空闲提议：关掉时不投', async () => {
  const ctx = await fixture({ proactiveIdle: false, proactiveIdleMs: 1000 })
  try {
    await seedUserAndLoop(ctx)
    ctx.advance(2000)
    assert.equal(await ctx.engine.checkIdle(), null)
    assert.equal(ctx.engine.state.inbox.size, 0)
  } finally {
    await ctx.cleanup()
  }
})

test('空闲提议：没过阈值时不投', async () => {
  const ctx = await fixture({ proactiveIdle: true, proactiveIdleMs: 10_000 })
  try {
    await seedUserAndLoop(ctx)
    ctx.advance(2000)
    assert.equal(await ctx.engine.checkIdle(), null)
    assert.equal(ctx.engine.state.inbox.size, 0)
  } finally {
    await ctx.cleanup()
  }
})

test('空闲提议：同一开环在阈值内不重复投', async () => {
  const ctx = await fixture({ proactiveIdle: true, proactiveIdleMs: 1000 })
  try {
    await seedUserAndLoop(ctx)
    ctx.advance(2000)
    assert.notEqual(await ctx.engine.checkIdle(), null)
    assert.equal(await ctx.engine.checkIdle(), null, '阈值内不重复')
    assert.equal(ctx.engine.state.inbox.size, 1)
  } finally {
    await ctx.cleanup()
  }
})
