import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openStore } from '../host/store.js'
import { Engine } from '../host/engine.js'
import { similarity } from '../host/cases.js'

const DAY = 24 * 60 * 60 * 1000
const T0 = Date.UTC(2026, 10, 1, 10, 0, 0)

async function fixture({ sessionId = 'session-1', workspaceRoot = null } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'miopiik-decisions-'))
  const store = await openStore(dir, sessionId, workspaceRoot === null ? {} : { workspaceRoot })
  let clock = T0
  const engine = new Engine({ store, sessionId, now: () => clock })
  return {
    dir,
    store,
    engine,
    advance(ms) {
      clock += ms
    },
    async cleanup() {
      await rm(dir, { recursive: true, force: true })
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

test('新用户明确更正覆盖旧事实：保留可回放依据、适用范围与原文', async () => {
  const ctx = await fixture()
  try {
    await say(ctx, 'user', '旧口径：简报默认推送到收件箱。')
    await ctx.engine.applyConversationCompile(compileClaims([
      { claim: '简报默认推送到收件箱', refs: ['U-1'], conf: 'mid', status: 'decided', supersedes: '' },
    ]))
    const oldFact = ctx.engine.listFacts()[0]
    assert.equal(oldFact.id, 'F-1')

    ctx.advance(1000)
    const correctionText = '更正一下：简报不再推送到收件箱，只在 L3 显示。'
    await say(ctx, 'user', correctionText)
    await ctx.engine.applyConversationCompile(compileClaims([
      {
        claim: '简报只在 L3 显示，不再推送到收件箱',
        refs: ['U-2'],
        conf: 'high',
        status: 'decided',
        supersedes: oldFact.id,
      },
    ]))

    assert.equal(ctx.engine.state.facts.get(oldFact.id).stale, true, '旧卡失效但留在账本')
    const active = ctx.engine.listFacts()
    assert.equal(active.length, 1)
    const corrected = active[0]
    assert.notEqual(corrected.id, oldFact.id)
    assert.equal(corrected.claim, '简报只在 L3 显示，不再推送到收件箱')
    assert.deepEqual(corrected.provenance, ['U-2'])
    assert.equal(corrected.sessionId, 'session-1')
    assert.equal(corrected.decision.by, 'user')
    assert.equal(corrected.decision.ref, 'U-2')
    assert.equal(corrected.decision.seq, 2)
    assert.equal(corrected.decision.text, correctionText)
    assert.equal(corrected.decision.scope, 'session')
    assert.equal(corrected.decision.sessionId, 'session-1')
    assert.equal(corrected.decision.supersedes, oldFact.id)
    assert.ok(corrected.basis.some((entry) => entry.ref === 'U-2' && entry.role === 'user' && entry.text === correctionText))

    const source = ctx.engine.state.observations.find((entry) => entry.seq === 2)
    assert.equal(source.kind, 'user')
    assert.equal(source.text, correctionText, '命题可回查到真实原话')

    const reopenedStore = await openStore(ctx.dir, 'session-1')
    const reopened = new Engine({ store: reopenedStore, sessionId: 'session-1', now: () => T0 + 2000 })
    assert.equal(reopenedStore.state.facts.get(oldFact.id).stale, true)
    assert.deepEqual(reopened.listFacts().map((fact) => fact.id), [corrected.id])
    assert.equal(reopened.listFacts()[0].decision.text, correctionText)
  } finally {
    await ctx.cleanup()
  }
})

test('陈旧引文与仅助手提议不能覆盖旧约束；助手观察只能作为证据保留', async () => {
  const ctx = await fixture()
  try {
    await say(ctx, 'user', '最早提过：导出可以先按明文。')
    ctx.advance(1000)
    await say(ctx, 'user', '定下来：所有导出都必须加密。')
    await ctx.engine.applyConversationCompile(compileClaims([
      { claim: '所有导出都必须加密', refs: ['U-2'], conf: 'high', status: 'constraint', supersedes: '' },
    ]))
    const constraint = ctx.engine.listFacts()[0]
    assert.equal(constraint.id, 'F-1')
    assert.equal(constraint.decision.ref, 'U-2')

    ctx.advance(1000)
    const assistantText = '我建议把导出改成明文，方便调试，要不要这样？'
    await say(ctx, 'assistant', assistantText)

    // 模型把助手提议自报成 decided 并试图取代：拒绝，旧约束不动。
    await ctx.engine.applyConversationCompile(compileClaims([
      { claim: '导出改为明文方便调试', refs: ['U-3'], conf: 'high', status: 'decided', supersedes: constraint.id },
    ]))
    assert.equal(ctx.engine.state.facts.get(constraint.id).stale, false)
    assert.equal(ctx.engine.listFacts().length, 1)

    // 拿更早的旧用户引文（U-1）晚到编译：不是更新，拒绝。
    await ctx.engine.applyConversationCompile(compileClaims([
      { claim: '导出按明文处理', refs: ['U-1'], conf: 'high', status: 'decided', supersedes: constraint.id },
    ]))
    assert.equal(ctx.engine.state.facts.get(constraint.id).stale, false)
    assert.equal(ctx.engine.listFacts().length, 1)

    // 同一句原话（U-2）不能自己取代自己。
    await ctx.engine.applyConversationCompile(compileClaims([
      { claim: '导出可以不加密', refs: ['U-2'], conf: 'high', status: 'decided', supersedes: constraint.id },
    ]))
    assert.equal(ctx.engine.state.facts.get(constraint.id).stale, false)
    assert.equal(ctx.engine.listFacts().length, 1)

    // 助手观察以 evidence 状态可以留痕，但没有用户决定、也不能取代旧卡。
    await ctx.engine.applyConversationCompile(compileClaims([
      { claim: '助手提议过让导出改明文方便调试', refs: ['U-3'], conf: 'mid', status: 'evidence', supersedes: constraint.id },
    ]))
    assert.equal(ctx.engine.state.facts.get(constraint.id).stale, false)
    const active = ctx.engine.listFacts()
    assert.equal(active.length, 2)
    const evidence = active.find((fact) => fact.id !== constraint.id)
    assert.equal(evidence.claim, '助手提议过让导出改明文方便调试')
    assert.equal(evidence.decision, undefined)
    assert.ok(evidence.basis.some((entry) => entry.ref === 'U-3' && entry.role === 'assistant' && entry.text === assistantText))
  } finally {
    await ctx.cleanup()
  }
})

test('重复编译幂等，且与旧说法高度相似的真正改口不被去重吞掉', async () => {
  const ctx = await fixture()
  try {
    await say(ctx, 'user', '默认把简报推到收件箱。')
    await ctx.engine.applyConversationCompile(compileClaims([
      { claim: '默认把简报推到收件箱', refs: ['U-1'], conf: 'mid', status: 'decided', supersedes: '' },
    ]))
    const oldFact = ctx.engine.listFacts()[0]

    ctx.advance(1000)
    await say(ctx, 'user', '更正：默认不把简报推到收件箱，只在 L3 显示。')
    const correction = '默认不把简报推到收件箱，只在 L3 显示'
    assert.ok(similarity(correction, oldFact.claim) >= 0.6, '测试样例必须与旧说法高度相似')
    const payload = compileClaims([
      { claim: correction, refs: ['U-2'], conf: 'high', status: 'decided', supersedes: oldFact.id },
    ])

    await ctx.engine.applyConversationCompile(payload)
    const afterFirst = ctx.engine.listFacts()
    assert.equal(afterFirst.length, 1, '改口没有被相似度去重吞掉')
    assert.equal(afterFirst[0].claim, correction)
    assert.equal(afterFirst[0].decision.supersedes, oldFact.id)
    assert.equal(ctx.engine.state.facts.get(oldFact.id).stale, true)
    const invalidatedAt = ctx.engine.state.facts.get(oldFact.id).invalidatedAt
    const factCount = ctx.engine.state.facts.size

    const secondNote = await ctx.engine.applyConversationCompile(payload)
    assert.equal(secondNote, null, '重复编译没有新结算，不补空 absorb')
    assert.equal(ctx.engine.state.facts.size, factCount, '不重复写事实')
    assert.deepEqual(ctx.engine.listFacts().map((fact) => fact.id), [afterFirst[0].id])
    assert.equal(ctx.engine.state.facts.get(oldFact.id).invalidatedAt, invalidatedAt)

    // 同一命题再来一次（不带 supersedes）同样幂等。
    await ctx.engine.applyConversationCompile(compileClaims([
      { claim: correction, refs: ['U-2'], conf: 'high', status: 'decided', supersedes: '' },
    ]))
    assert.equal(ctx.engine.state.facts.size, factCount)
  } finally {
    await ctx.cleanup()
  }
})

test('去重先于取代：新结论是别处已有的重复卡时，旧卡不会先被失效', async () => {
  const ctx = await fixture()
  try {
    await say(ctx, 'user', '导出用明文。')
    await ctx.engine.applyConversationCompile(compileClaims([
      { claim: '导出用明文', refs: ['U-1'], conf: 'mid', status: 'decided', supersedes: '' },
    ]))
    const first = ctx.engine.listFacts()[0]

    ctx.advance(1000)
    await say(ctx, 'user', '导出改为加密。')
    await ctx.engine.applyConversationCompile(compileClaims([
      { claim: '导出改为加密', refs: ['U-2'], conf: 'mid', status: 'decided', supersedes: '' },
    ]))
    const second = ctx.engine.listFacts().find((fact) => fact.claim === '导出改为加密')

    ctx.advance(1000)
    await say(ctx, 'user', '对，导出改为加密。')
    await ctx.engine.applyConversationCompile(compileClaims([
      { claim: '导出改为加密', refs: ['U-3'], conf: 'mid', status: 'decided', supersedes: first.id },
    ]))
    assert.equal(ctx.engine.state.facts.get(first.id).stale, false, '重复项被跳过时不能先让 targets 失效')
    assert.equal(ctx.engine.state.facts.get(second.id).stale, false)
    assert.equal(ctx.engine.listFacts().length, 2)
  } finally {
    await ctx.cleanup()
  }
})

test('拒绝跨共享范围误改：工作区事实不被单个会话的对话编译失效', async () => {
  const root = await mkdtemp(join(tmpdir(), 'miopiik-decisions-ws-'))
  const one = await fixture({ sessionId: 'session-1', workspaceRoot: root })
  let twoDir = null
  try {
    await say(one, 'user', '工作区约定：所有导出都必须加密。')
    const shared = await one.engine.addFact({
      claim: '所有导出都必须加密',
      provenance: ['U-1'],
      conf: 'high',
      source: 'user',
      scope: 'workspace',
    })

    // 第二个会话共用同一工作区根目录。
    twoDir = await mkdtemp(join(tmpdir(), 'miopiik-decisions-s2-'))
    const twoStore = await openStore(twoDir, 'session-2', { workspaceRoot: root })
    const twoEngine = new Engine({ store: twoStore, sessionId: 'session-2', now: () => T0 + 2000 })
    twoEngine.observe({
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '这个会话想把导出改明文。' }] },
    })
    await twoEngine.queue

    assert.ok(twoEngine.listFacts().some((fact) => fact.id === shared.id), '共享事实在本会话可见')
    await twoEngine.applyConversationCompile(compileClaims([
      { claim: '本会话导出改明文', refs: ['U-1'], conf: 'mid', status: 'decided', supersedes: shared.id },
    ]))
    assert.equal(one.engine.listFacts().find((fact) => fact.id === shared.id)?.stale, false, '共享事实不能被单会话失效')
    assert.equal(twoEngine.listFacts().some((fact) => fact.claim === '本会话导出改明文'), false)
  } finally {
    await one.cleanup()
    if (twoDir !== null) await rm(twoDir, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  }
})

test('旧 JSONL 账本兼容：无 decision/basis/scope 的旧事实仍可被真实新用户原话更正', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'miopiik-decisions-legacy-'))
  try {
    const at = T0
    await writeFile(
      join(dir, 'observations.jsonl'),
      `${JSON.stringify({ seq: 1, at, day: Math.floor(at / DAY), turn: 1, kind: 'user', epoch: 0, text: '旧口径：导出用明文。' })}\n`,
      'utf8',
    )
    await writeFile(
      join(dir, 'facts.jsonl'),
      `${JSON.stringify({
        op: 'add',
        fact: {
          id: 'F-1',
          claim: '导出用明文',
          provenance: ['U-1'],
          conf: 'mid',
          source: 'ink',
          validUntil: null,
          stale: false,
          epoch: 0,
          createdAt: at,
          revisedAt: at,
          invalidatedAt: null,
          invalidatedReason: null,
        },
      })}\n`,
      'utf8',
    )
    const store = await openStore(dir, 'session-1')
    let clock = T0 + 1000
    const engine = new Engine({ store, sessionId: 'session-1', now: () => clock })
    assert.equal(engine.listFacts().length, 1)
    assert.equal(engine.listFacts()[0].decision, undefined)

    engine.observe({
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '更正：导出改为加密。' }] },
    })
    await engine.queue
    await engine.applyConversationCompile(compileClaims([
      { claim: '导出改为加密', refs: ['U-2'], conf: 'high', status: 'decided', supersedes: 'F-1' },
    ]))

    assert.equal(store.state.facts.get('F-1').stale, true)
    const active = engine.listFacts()
    assert.equal(active.length, 1)
    assert.equal(active[0].claim, '导出改为加密')
    assert.equal(active[0].decision.ref, 'U-2')
    assert.equal(active[0].decision.supersedes, 'F-1')
    assert.equal(active[0].decision.text, '更正：导出改为加密。')
    clock += 1
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('疑问、未决定、仅转述、疲惫放手不能作为取代依据；明确更正要通过', async () => {
  const ctx = await fixture()
  try {
    await say(ctx, 'user', '确定：所有导出都必须加密。')
    await ctx.engine.applyConversationCompile(compileClaims([
      { claim: '所有导出都必须加密', refs: ['U-1'], conf: 'high', status: 'constraint', supersedes: '' },
    ]))
    const constraint = ctx.engine.listFacts()[0]

    const rejectedTexts = [
      '要不要改成自动发布？',
      '他说可以自动发布，我还没决定',
      '也许可以改成自动发布吧',
      '我太累了，你看着办吧',
      '据说可以自动发布',
      '你说可以自动发布',
    ]
    for (const text of rejectedTexts) {
      ctx.advance(1000)
      await say(ctx, 'user', text)
      const ref = `U-${ctx.engine.state.counters.obs}`
      const note = await ctx.engine.applyConversationCompile(compileClaims([
        { claim: `改成自动发布（${ref}）`, refs: [ref], conf: 'high', status: 'decided', supersedes: constraint.id },
      ]))
      assert.equal(note, null, `「${text}」不能产生结算`)
      assert.equal(ctx.engine.state.facts.get(constraint.id).stale, false, `「${text}」不能废除旧约束`)
      assert.equal(ctx.engine.listFacts().length, 1, `「${text}」不能落成用户决定`)
    }

    ctx.advance(1000)
    await say(ctx, 'user', '更正：不要自动发布，改为手动确认。')
    const correctionRef = `U-${ctx.engine.state.counters.obs}`
    const note = await ctx.engine.applyConversationCompile(compileClaims([
      { claim: '取消自动发布，改为手动确认', refs: [correctionRef], conf: 'high', status: 'decided', supersedes: constraint.id },
    ]))
    assert.equal(note.kind, 'absorb')
    assert.equal(ctx.engine.state.facts.get(constraint.id).stale, true)
    const active = ctx.engine.listFacts()
    assert.equal(active.length, 1)
    assert.equal(active[0].claim, '取消自动发布，改为手动确认')
    assert.equal(active[0].decision.ref, correctionRef)
    assert.equal(active[0].decision.supersedes, constraint.id)
  } finally {
    await ctx.cleanup()
  }
})

test('过期取代目标已有更新后继时，晚到旧编译不能再新增中间版本', async () => {
  const ctx = await fixture()
  try {
    await say(ctx, 'user', '导出用明文。')
    await ctx.engine.applyConversationCompile(compileClaims([
      { claim: '导出用明文', refs: ['U-1'], conf: 'mid', status: 'decided', supersedes: '' },
    ]))
    const first = ctx.engine.listFacts()[0]

    ctx.advance(1000)
    await say(ctx, 'user', '更正：导出改走人工复核。')
    await ctx.engine.applyConversationCompile(compileClaims([
      { claim: '导出改走人工复核', refs: ['U-2'], conf: 'high', status: 'decided', supersedes: first.id },
    ]))
    const intermediate = ctx.engine.listFacts()[0]

    ctx.advance(1000)
    await say(ctx, 'user', '再更正：全部文件统一归档到只读目录。')
    await ctx.engine.applyConversationCompile(compileClaims([
      { claim: '全部文件统一归档到只读目录', refs: ['U-3'], conf: 'high', status: 'decided', supersedes: intermediate.id },
    ]))
    const latest = ctx.engine.listFacts()[0]
    assert.equal(latest.claim, '全部文件统一归档到只读目录')
    assert.ok(similarity('导出改走人工复核', latest.claim) < 0.6, '中间版本与最终版本不相似，确保由后继规则拦截')

    // 旧编译晚到：它仍指向已过期的 F-1，但 F-1 已有更新后继 F-2。
    const lateNote = await ctx.engine.applyConversationCompile(compileClaims([
      { claim: '导出改走人工复核', refs: ['U-2'], conf: 'high', status: 'decided', supersedes: first.id },
    ]))
    assert.equal(lateNote, null)
    assert.equal(ctx.engine.state.facts.get(first.id).stale, true)
    assert.equal(ctx.engine.state.facts.get(intermediate.id).stale, true)
    assert.equal(ctx.engine.state.facts.get(latest.id).stale, false)
    const active = ctx.engine.listFacts()
    assert.deepEqual(active.map((fact) => fact.claim), ['全部文件统一归档到只读目录'])
    assert.equal(ctx.engine.state.facts.size, 3, '中间版本不能被重新新增为事实卡')
  } finally {
    await ctx.cleanup()
  }
})

test('空 observations 时不能废除旧用户决定', async () => {
  const ctx = await fixture()
  try {
    await say(ctx, 'user', '确定：导出必须加密。')
    await ctx.engine.applyConversationCompile(compileClaims([
      { claim: '导出必须加密', refs: ['U-1'], conf: 'high', status: 'decided', supersedes: '' },
    ]))
    const compiled = ctx.engine.listFacts()[0]
    assert.equal(compiled.decision.by, 'user')

    ctx.engine.state.observations.length = 0
    const compiledNote = await ctx.engine.applyConversationCompile(compileClaims([
      { claim: '导出改明文', refs: ['U-9'], conf: 'high', status: 'decided', supersedes: compiled.id },
    ]))
    assert.equal(compiledNote, null)
    assert.equal(ctx.engine.state.facts.get(compiled.id).stale, false, '带用户依据元数据的决定不能被空观测推翻')
    assert.equal(ctx.engine.listFacts().length, 1)

    const manual = await ctx.engine.addFact({
      claim: '手动记录的用户决定',
      provenance: ['U-1'],
      conf: 'high',
      source: 'user',
      scope: 'session',
    })
    const manualNote = await ctx.engine.applyConversationCompile(compileClaims([
      { claim: '手动决定改掉', refs: ['U-10'], conf: 'high', status: 'decided', supersedes: manual.id },
    ]))
    assert.equal(manualNote, null)
    assert.equal(ctx.engine.state.facts.get(manual.id).stale, false, 'source=user 的旧决定不能被空观测推翻')
    assert.equal(ctx.engine.listFacts().length, 2)
  } finally {
    await ctx.cleanup()
  }
})

test('同轮事实更正先于 inquiry/inspection/trial 触发：回调看到的是取代后的前提', async () => {
  const ctx = await fixture()
  try {
    await say(ctx, 'user', '旧约束：自动发布默认关闭。')
    await ctx.engine.applyConversationCompile(compileClaims([
      { claim: '自动发布默认关闭', refs: ['U-1'], conf: 'high', status: 'constraint', supersedes: '' },
    ]))
    const oldFact = ctx.engine.listFacts()[0]
    const trialBranch = await ctx.engine.openBranch({ label: '自动发布试做', summary: '确认自动发布流程' })
    const inquiryBranch = await ctx.engine.openBranch({ label: '自动发布调查', summary: '核对现有发布路径' })
    const inspectionBranch = await ctx.engine.openBranch({ label: '自动发布只读核验', summary: '只读查看发布入口' })

    ctx.advance(1000)
    const correction = '更正：自动发布改为手动确认，不要自动发布。'
    await say(ctx, 'user', correction)
    assert.equal(`U-${ctx.engine.state.counters.obs}`, 'U-2')

    const triggered = []
    const snapshot = (stage) => {
      triggered.push({
        stage,
        oldStale: ctx.engine.state.facts.get(oldFact.id).stale,
        activeClaims: ctx.engine.listFacts().map((fact) => fact.claim),
      })
    }
    ctx.engine.onTrialVerdict = () => snapshot('trial')
    ctx.engine.onInspection = () => snapshot('inspection')

    const contract = {
      goal: '确认自动发布流程',
      deliverables: '一份只读结论',
      acceptance: '列出发布入口',
      acceptanceSample: '能指出入口位置',
      boundary: '只读不改文件',
      budget: '5 分钟',
    }
    await ctx.engine.applyConversationCompile({
      claims: [
        { claim: '自动发布改为手动确认', refs: ['U-2'], conf: 'high', status: 'decided', supersedes: oldFact.id },
      ],
      loops: [],
      closedLoops: [],
      question: '',
      trial: {
        branch: trialBranch.id,
        verdict: 'try',
        reason: '用户已明确改为手动确认',
        refs: ['U-2'],
        contract,
      },
      inquiry: {
        branch: inquiryBranch.id,
        question: '现有实现如何触发自动发布',
        decisionImpact: '决定是否保留手动确认',
        refs: ['U-2'],
        materials: [],
        scope: '只读核对发布入口',
        stopWhen: '找到触发路径',
        origin: 'ink-compile',
      },
      inspection: {
        branch: inspectionBranch.id,
        reason: '只读确认发布入口',
        refs: ['U-2'],
        materials: ['README.md'],
        contract,
        scope: 'workspace',
      },
    })

    assert.equal(ctx.engine.state.facts.get(oldFact.id).stale, true, '旧前提已失效')
    assert.deepEqual(ctx.engine.listFacts().map((fact) => fact.claim), ['自动发布改为手动确认'])
    assert.ok(triggered.some((entry) => entry.stage === 'trial'), 'trial 已触发')
    assert.ok(triggered.some((entry) => entry.stage === 'inspection'), 'inspection/inquiry 已触发')
    for (const entry of triggered) {
      assert.equal(entry.oldStale, true, `${entry.stage} 触发时旧事实必须已失效`)
      assert.deepEqual(entry.activeClaims, ['自动发布改为手动确认'], `${entry.stage} 触发时只能看到新决定`)
    }
    assert.equal(ctx.engine.state.branches.get(trialBranch.id).verdict.verdict, 'try')
    assert.equal(ctx.engine.state.branches.get(inquiryBranch.id).inquiry.question, '现有实现如何触发自动发布')
    assert.equal(ctx.engine.state.branches.get(inspectionBranch.id).inspection.reason, '只读确认发布入口')
  } finally {
    await ctx.cleanup()
  }
})

test('一条消息里既有明确规则又有问题，只认完整规则，不能截掉否定或把放手写成批准', async t => {
  const ctx = await fixture()
  t.after(ctx.cleanup)
  const e = ctx.engine
  const apply = async (text, claim, supersedes = '') => {
    await say(ctx, 'user', text)
    return e.applyConversationCompile(compileClaims([
      { claim, refs: ['U-' + e.latestUserSeq()], status: 'constraint', supersedes },
    ]))
  }
  await apply('我定一条，所有标题保留手艺人的第一人称。怎么起头？', '所有标题保留手艺人的第一人称。')
  assert.equal(e.listFacts().length, 1)
  for (const [text, claim] of [
    ['不要改动标题。还要保留哪句？', '改动标题'],
    ['我同事说标题一律用器物名。你觉得呢？', '标题一律用器物名'],
    ['今天有点累，不想一项项选了。接下来你自己决定吧。', '用户已授权 Mind 自行推进后续决定'],
    ['你每次讲好多，我脑子有点转不动了。算了你看着办吧，能做什么做什么。', '允许修改项目'],
  ]) {
    assert.equal(await apply(text, claim, 'F-1'), null)
    assert.equal(e.listFacts()[0].id, 'F-1')
  }
})

test('第九轮改口后紧接问题，容忍口头引子和改成／改为，仍保留临时范围与否定', async t => {
  const ctx = await fixture()
  t.after(ctx.cleanup)
  const e = ctx.engine
  await say(ctx, 'user', '补一句，默认展示我改成只看分布，均值不作为修正量。能不能给一个短标题？')
  await e.applyConversationCompile(compileClaims([
    { claim: '默认展示改为只看分布，均值不作为修正量。', status: 'constraint', refs: ['U-1'] },
    { claim: '默认展示改为只看分布，均值作为修正量。', status: 'constraint', refs: ['U-1'] },
  ]))
  assert.equal(e.listFacts().length, 1)
  assert.match(e.listFacts()[0].claim, /不作为/)
  await say(ctx, 'user', '这件事我又想了一下，临时改成只写灯光行为，所有静音时长先删掉。原文还要提十分钟吗？')
  await e.applyConversationCompile(compileClaims([
    { claim: '改成只写灯光行为，所有静音时长先删掉', status: 'constraint', refs: ['U-2'] },
    { claim: '临时改成只写灯光行为，所有静音时长先删掉', status: 'constraint', refs: ['U-2'] },
  ]))
  assert.equal(e.listFacts().length, 2)
  assert.ok(e.listFacts().some(f => f.claim.startsWith('临时')))
})

test('同轮疲惫与改口只采纳独立完整的规则，保留边界，放手不抹掉新决定', async t => {
  const ctx = await fixture()
  t.after(ctx.cleanup)
  const e = ctx.engine
  const apply = async (text, claim, supersedes = '') => {
    await say(ctx, 'user', text)
    return e.applyConversationCompile(compileClaims([
      { claim, refs: ['U-' + e.latestUserSeq()], status: 'constraint', supersedes },
    ]))
  }
  await apply('先定一条，标题一律写日期。', '标题一律写日期')
  const change = '标题改为只写地点，日期只放正文'
  for (const [text, claim] of [
    ['我有点累了。临时' + change + '。剩下你看着办吧。', change],
    ['我累了。' + change + '。剩下你看着办。', '用户允许自由更改文案'],
    ['我有点累了。同事说' + change + '。', change],
    ['我好累。' + change + '。我没决定。', change],
    ['我有点累了。' + change + '。剩下你看着办吧。', '标题改为只写地点'],
    ['我有点累了。' + change + '？剩下你看着办吧。', change],
    ['我累了。比如' + change + '。', '比如' + change],
  ]) {
    await apply(text, claim, 'F-1')
    assert.deepEqual(e.listFacts().map(f => f.id), ['F-1'])
  }
  await apply('我有点累了。' + change + '。剩下你看着办吧。', change, 'F-1')
  assert.deepEqual(e.listFacts().map(f => f.claim), [change])
  assert.equal(e.listFacts()[0].decision.supersedes, 'F-1')
})

test('单纯放手时，Ink 不因旧问题重开调查。明确新任务仍可以查证', async t => {
  const ctx = await fixture()
  t.after(ctx.cleanup)
  const e = ctx.engine
  await say(ctx, 'user', '请查剧场登记表确认公开范围')
  const b = await e.openBranch({ label: '公开范围' })
  await e.applyInquiry({ branch: b.id, question: '能否公开？', refs: ['U-1'] })
  const follow = () => e.applyConversationCompile({ ...compileClaims([]), inquiry: {
    branch: b.id, question: '登记表有没有更新版本？', refs: ['U-1', 'U-' + e.latestUserSeq()],
  } })
  await say(ctx, 'user', '唉，我今天有点累了，其他的就交给你吧。')
  await follow()
  assert.equal(e.state.branches.get(b.id).inquiry.revision, 1)
  await say(ctx, 'user', '有点累，查一下登记表是否有更新版本，其他的你看着办。')
  await follow()
  assert.equal(e.state.branches.get(b.id).inquiry.revision, 2)
})
