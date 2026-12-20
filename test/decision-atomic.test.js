import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openStore } from '../host/store.js'
import { Engine } from '../host/engine.js'

const T0 = Date.UTC(2026, 10, 1, 10, 0, 0)

async function fixture({ sessionId = 'session-1', workspaceRoot = null, dir = null } = {}) {
  const root = dir ?? (await mkdtemp(join(tmpdir(), 'miopiik-decision-atomic-')))
  const store = await openStore(root, sessionId, workspaceRoot === null ? {} : { workspaceRoot })
  let clock = T0
  const engine = new Engine({ store, sessionId, now: () => clock })
  return {
    dir: root,
    store,
    engine,
    advance(ms) {
      clock += ms
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true })
    },
  }
}

async function say(ctx, role, text) {
  if (role === 'user') {
    ctx.engine.observe({
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
    })
  } else {
    ctx.engine.observe({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text }] } },
    })
  }
  await ctx.engine.queue
}

function compileClaims(claims) {
  return { claims, loops: [], closedLoops: [], question: '' }
}

function factLines(dir) {
  return readFile(join(dir, 'facts.jsonl'), 'utf8').then((text) =>
    text.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line)),
  )
}

test('同一会话并发编译：同一目标只有一个后继，独立约束不丢，重复编译不重复落账', async () => {
  const ctx = await fixture()
  try {
    await say(ctx, 'user', '旧约束：导出用明文。')
    await ctx.engine.applyConversationCompile(compileClaims([
      { claim: '导出用明文', refs: ['U-1'], conf: 'high', status: 'constraint', supersedes: '' },
    ]))
    const oldFact = ctx.engine.listFacts()[0]

    ctx.advance(1000)
    await say(ctx, 'user', '更正：导出必须加密，审计日志要保留原话。')
    const first = ctx.engine.applyConversationCompile(compileClaims([
      { claim: '导出必须加密', refs: ['U-2'], conf: 'high', status: 'constraint', supersedes: oldFact.id },
    ]))
    const rival = ctx.engine.applyConversationCompile(compileClaims([
      { claim: '导出禁止明文', refs: ['U-2'], conf: 'high', status: 'constraint', supersedes: oldFact.id },
    ]))
    const independent = ctx.engine.applyConversationCompile(compileClaims([
      { claim: '审计日志要保留原话', refs: ['U-2'], conf: 'high', status: 'constraint', supersedes: '' },
    ]))
    const duplicate = ctx.engine.applyConversationCompile(compileClaims([
      { claim: '导出必须加密', refs: ['U-2'], conf: 'high', status: 'constraint', supersedes: '' },
    ]))
    await Promise.all([first, rival, independent, duplicate])

    assert.equal(ctx.engine.state.facts.get(oldFact.id).stale, true, '旧卡已失效')
    const active = ctx.engine.listFacts().map((fact) => fact.claim).sort()
    assert.deepEqual(active, ['导出必须加密', '审计日志要保留原话'].sort(), '只留下一个后继和独立约束')
    const successors = [...ctx.engine.state.facts.values()].filter((fact) => fact.decision?.supersedes === oldFact.id)
    assert.equal(successors.length, 1, '不会出现双后继')
    assert.equal(successors[0].decision.ref, 'U-2')
    assert.equal(ctx.engine.state.facts.size, 3, '不新增重复卡')
  } finally {
    await ctx.cleanup()
  }
})

test('并发中较新的更正先落账，晚到的旧引文被拒；真正更新的更正沿现有后继接续', async () => {
  const ctx = await fixture()
  try {
    await say(ctx, 'user', '旧口径：导出用明文。')
    await ctx.engine.applyConversationCompile(compileClaims([
      { claim: '导出用明文', refs: ['U-1'], conf: 'high', status: 'decided', supersedes: '' },
    ]))
    const first = ctx.engine.listFacts()[0]

    ctx.advance(1000)
    await say(ctx, 'user', '更正：导出改走人工复核。')
    const intermediateText = '更正：导出改走人工复核。'
    ctx.advance(1000)
    await say(ctx, 'user', '再更正：全部文件统一归档到只读卷。')

    // 较新的 U-3 编译先入队，旧引文 U-2 的编译后入队。
    const newer = ctx.engine.applyConversationCompile(compileClaims([
      { claim: '全部文件统一归档到只读卷', refs: ['U-3'], conf: 'high', status: 'decided', supersedes: first.id },
    ]))
    const stale = ctx.engine.applyConversationCompile(compileClaims([
      { claim: '导出改走人工复核', refs: ['U-2'], conf: 'high', status: 'decided', supersedes: first.id },
    ]))
    await Promise.all([newer, stale])

    const latest = ctx.engine.listFacts()[0]
    assert.equal(latest.claim, '全部文件统一归档到只读卷')
    assert.equal(latest.decision.supersedes, first.id)
    assert.equal(ctx.engine.state.facts.get(first.id).stale, true)
    assert.equal(ctx.engine.state.facts.size, 2, '晚到的旧引文不新增中间版本')
    assert.equal(ctx.engine.state.facts.has('F-2'), true)
    assert.equal(ctx.engine.state.facts.get('F-2').decision.supersedes, first.id)

    // 老引文指向已过期根：拒绝，不另立新事实。
    const staleRoot = await ctx.engine.applyConversationCompile(compileClaims([
      { claim: intermediateText, refs: ['U-2'], conf: 'high', status: 'decided', supersedes: first.id },
    ]))
    assert.equal(staleRoot, null)

    // 真正更新的用户更正仍指向过期根：沿现有后继 F-2 接续，链保持可追溯。
    ctx.advance(1000)
    await say(ctx, 'user', '最终更正：归档目录只读不可写。')
    const traced = await ctx.engine.applyConversationCompile(compileClaims([
      { claim: '归档目录只读不可写', refs: ['U-4'], conf: 'high', status: 'decided', supersedes: first.id },
    ]))
    assert.ok(traced !== null)
    const active = ctx.engine.listFacts()
    assert.equal(active.length, 1)
    assert.equal(active[0].decision.supersedes, latest.id, '新更正接在现有后继末端')
    assert.equal(active[0].decision.ref, 'U-4')
    assert.equal(ctx.engine.state.facts.get(latest.id).stale, true)
    assert.equal(ctx.engine.state.facts.get(first.id).stale, true)
    assert.equal(ctx.engine.state.facts.size, 3)
  } finally {
    await ctx.cleanup()
  }
})

test('取代写一条可重放记录，重开账本后状态与依据一致', async () => {
  const ctx = await fixture()
  try {
    await say(ctx, 'user', '旧口径：简报默认推送到收件箱。')
    await ctx.engine.applyConversationCompile(compileClaims([
      { claim: '简报默认推送到收件箱', refs: ['U-1'], conf: 'mid', status: 'decided', supersedes: '' },
    ]))
    const oldFact = ctx.engine.listFacts()[0]

    ctx.advance(1000)
    await say(ctx, 'user', '更正：简报只在 L3 显示。')
    await ctx.engine.applyConversationCompile(compileClaims([
      { claim: '简报只在 L3 显示', refs: ['U-2'], conf: 'high', status: 'decided', supersedes: oldFact.id },
    ]))
    const corrected = ctx.engine.listFacts()[0]

    const lines = await factLines(ctx.dir)
    assert.equal(lines.length, 2, '一条新增 + 一条原子取代记录')
    assert.equal(lines[1].op, 'add')
    assert.equal(lines[1].supersedes, oldFact.id)
    assert.equal(lines[1].fact.id, corrected.id)
    assert.match(lines[1].reason, new RegExp(corrected.id, 'u'))

    const reopenedStore = await openStore(ctx.dir, 'session-1')
    const reopened = new Engine({ store: reopenedStore, sessionId: 'session-1', now: () => T0 + 5000 })
    const old = reopenedStore.state.facts.get(oldFact.id)
    assert.equal(old.stale, true)
    assert.equal(old.invalidatedAt, lines[1].at)
    assert.match(old.invalidatedReason, new RegExp(corrected.id, 'u'))
    assert.deepEqual(reopened.listFacts().map((fact) => fact.id), [corrected.id])
    assert.equal(reopened.listFacts()[0].decision.text, '更正：简报只在 L3 显示。')
    assert.equal(reopened.listFacts()[0].decision.supersedes, oldFact.id)
    const next = await reopened.addFact({ claim: '重开后手动追加的结论', provenance: ['manual'], conf: 'mid' })
    assert.equal(next.id, 'F-3', '重放后计数器不回退')
  } finally {
    await ctx.cleanup()
  }
})

test('共享事实保护：单会话编译不能失效或重复落账工作区事实，过期共享事实也不能绕过作用域', async () => {
  const root = await mkdtemp(join(tmpdir(), 'miopiik-decision-atomic-ws-'))
  let one = null
  let two = null
  try {
    one = await fixture({ sessionId: 'session-1', workspaceRoot: root, dir: join(root, 's1') })
    await say(one, 'user', '工作区约定：所有导出都必须加密。')
    const shared = await one.engine.addFact({
      claim: '工作区约定：所有导出都必须加密',
      provenance: ['U-1'],
      conf: 'high',
      source: 'user',
      scope: 'workspace',
    })

    two = await fixture({ sessionId: 'session-2', workspaceRoot: root, dir: join(root, 's2') })
    assert.ok(two.engine.listFacts().some((fact) => fact.id === shared.id), '共享事实可见')
    await say(two, 'user', '本会话想把导出改明文。')

    const attempt = await two.engine.applyConversationCompile(compileClaims([
      { claim: '本会话导出改明文', refs: ['U-1'], conf: 'high', status: 'decided', supersedes: shared.id },
    ]))
    assert.equal(attempt, null)
    assert.equal(one.engine.listFacts().find((fact) => fact.id === shared.id)?.stale, false)
    assert.equal(two.engine.listFacts().some((fact) => fact.claim === '本会话导出改明文'), false)

    // 与共享事实重复的新结论也不在会话里再落一份。
    await two.engine.applyConversationCompile(compileClaims([
      { claim: '工作区约定：所有导出都必须加密', refs: ['U-1'], conf: 'high', status: 'constraint', supersedes: '' },
    ]))
    assert.equal(two.engine.listFacts().map((fact) => fact.id).join(','), shared.id)

    // 手动标废后仍是工作区范围，单会话更正不能绕过作用域。
    await one.engine.invalidateFact(shared.id, '手动标废')
    assert.equal(two.engine.listFacts().some((fact) => fact.id === shared.id), false)
    two.advance(1000)
    await say(two, 'user', '再更正：工作区导出改走加密卷。')
    const staleShared = await two.engine.applyConversationCompile(compileClaims([
      { claim: '工作区导出改走加密卷', refs: ['U-2'], conf: 'high', status: 'decided', supersedes: shared.id },
    ]))
    assert.equal(staleShared, null)
    assert.equal(two.engine.listFacts().some((fact) => fact.claim === '工作区导出改走加密卷'), false)
    assert.equal(two.engine.state.facts.get(shared.id).stale, true)
    const sharedLines = await readFile(join(root, 'shared', 'facts.jsonl'), 'utf8')
    assert.equal(sharedLines.includes('工作区导出改走加密卷'), false, '共享账本未被单会话改动')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('大量后台报告不能把用户亲自确定的约束挤出整理讨论的上下文', async t => {
  const ctx = await fixture()
  t.after(ctx.cleanup)
  await say(ctx, 'user', '只做本地预览。')
  await ctx.engine.applyConversationCompile(compileClaims([
    { claim: '只做本地预览', refs: ['U-1'], status: 'constraint', conf: 'high' },
  ]))
  for (let i = 0; i < 14; i++) {
    ctx.advance(1000)
    await ctx.engine.addFact({ claim: '样本 ' + i, source: 'operator', provenance: ['job:J-1'] })
  }
  ctx.engine.ctx = {}
  const { facts } = ctx.engine.buildConversationPassInput(1)
  assert.equal(facts.length, 12)
  assert.equal(facts[0].claim, '只做本地预览')
})
