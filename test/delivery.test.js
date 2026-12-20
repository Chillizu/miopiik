import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { appendRecord, openStore } from '../host/store.js'
import { Engine } from '../host/engine.js'

const T0 = Date.UTC(2026, 11, 1, 10, 0, 0)

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'miopiik-delivery-'))
  const store = await openStore(dir, 'session-1')
  let clock = T0
  const engine = new Engine({ store, sessionId: 'session-1', now: () => clock })
  return {
    dir,
    engine,
    advance(ms) { clock += ms },
    async cleanup() { await rm(dir, { recursive: true, force: true }) },
  }
}

async function observeUser(engine, text) {
  engine.observe({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
  await engine.queue
}

function landL3(engine, text) {
  engine.observe({
    type: 'user/message',
    data: { source: { kind: 'runtime-context', sections: [{ name: 'miopiik:l3', text }] } },
  })
}

async function researchJudgment(engine, { label = '缓存原文检索', summary = '确认压缩后原文是否可回取', evidence = '压缩测试丢了原始数字', change = '保留原文回取入口' } = {}) {
  const branch = await engine.openBranch({ label, summary })
  await engine.applyInquiry({
    branch: branch.id,
    question: '压缩后还能找回原文细节吗',
    decisionImpact: '决定是否保留原文回取入口',
    refs: ['U-1'],
  })
  await engine.applyInquiryJudgment({
    branch: branch.id,
    prior: '保留全文就够了',
    evidence,
    change,
    unknown: '真实对话尚未测',
    verdict: 'refuted',
    refs: ['U-1'],
  })
  await engine.queue
  return branch
}

test('求值不是交付：真实 runtime-context 落地且包含未截断判断才自动确认', async () => {
  const ctx = await fixture()
  try {
    const { engine } = ctx
    await observeUser(engine, '我想弄清楚缓存压缩后还能不能找回原文细节')
    const branch = await researchJudgment(engine)

    const evaluated = engine.l3Text()
    assert.match(evaluated, /压缩测试丢了原始数字/)
    await engine.queue
    assert.notEqual(engine.state.branches.get(branch.id).judgment.acknowledged, true, 'provider 仅求值不能自动确认')

    landL3(engine, evaluated)
    await engine.queue
    assert.equal(engine.state.branches.get(branch.id).judgment.acknowledged, true)
    assert.doesNotMatch(engine.l3Text(), /压缩测试丢了原始数字/)
  } finally {
    await ctx.cleanup()
  }
})

test('明确手动确认仍可用，不依赖 runtime-context 落地', async () => {
  const ctx = await fixture()
  try {
    const { engine } = ctx
    await observeUser(engine, '我想弄清楚缓存压缩后还能不能找回原文细节')
    const branch = await researchJudgment(engine)
    assert.match(engine.l3Text(), /压缩测试丢了原始数字/)
    assert.equal(engine.state.branches.get(branch.id).judgment.acknowledged, false)
    const acked = await engine.acknowledgeInquiryJudgment(branch.id)
    assert.equal(acked.judgment.acknowledged, true)
    assert.match(engine.branchSlice(branch.id).text, /压缩测试丢了原始数字/)
    assert.doesNotMatch(engine.l3Text(), /\[研究\]/u)
  } finally {
    await ctx.cleanup()
  }
})

test('空块、无关块、被替换后的旧回执、版本更新都不误确认', async () => {
  const ctx = await fixture()
  try {
    const { engine } = ctx
    await observeUser(engine, '我想弄清楚缓存压缩后还能不能找回原文细节')
    const branch = await researchJudgment(engine)
    const evaluated = engine.l3Text()

    landL3(engine, '')
    await engine.queue
    assert.notEqual(engine.state.branches.get(branch.id).judgment.acknowledged, true, '空区块不确认')

    landL3(engine, '[历史] 完全无关的 L3 文本')
    await engine.queue
    assert.notEqual(engine.state.branches.get(branch.id).judgment.acknowledged, true, '不含判断的区块不确认')

    // 版本更新：旧求值快照之后账本又变了，同样的原文落地也不能确认旧判断。
    await engine.addLoop({ text: '另一个待决事项', type: 'pending-option' })
    await engine.queue
    landL3(engine, evaluated)
    await engine.queue
    assert.notEqual(engine.state.branches.get(branch.id).judgment.acknowledged, true, '版本更新后的旧快照不确认')

    // 被替换：旧回执只含旧判断，不能确认新判断。
    const second = await engine.applyInquiry({
      branch: branch.id,
      question: '跨月之后还能否记得用户偏好',
      decisionImpact: '决定长期记忆是否值得继续建设',
      refs: ['U-1'],
    })
    assert.equal(second.inquiry.revision, 2)
    await engine.applyInquiryJudgment({
      branch: branch.id,
      prior: '旧建议',
      evidence: '替换后的新证据',
      change: '替换后的新建议',
      verdict: 'supported',
      refs: ['U-1'],
    })
    await engine.queue
    const currentText = engine.l3Text()
    assert.match(currentText, /替换后的新证据/)
    landL3(engine, evaluated)
    await engine.queue
    assert.notEqual(engine.state.branches.get(branch.id).judgment.acknowledged, true, '旧回执不能确认新判断')
    assert.equal(engine.state.branches.get(branch.id).judgment.evidence, '替换后的新证据')

    landL3(engine, currentText)
    await engine.queue
    assert.equal(engine.state.branches.get(branch.id).judgment.acknowledged, true)
  } finally {
    await ctx.cleanup()
  }
})

test('被长度或行数裁掉的判断不自动确认', async () => {
  const longCtx = await fixture()
  try {
    const { engine } = longCtx
    await observeUser(engine, '我想弄清楚缓存压缩后还能不能找回原文细节')
    const branch = await researchJudgment(engine, {
      evidence: '逐字原始数字'.repeat(20),
      change: '保留原文回取入口并标注每一处证据'.repeat(8),
    })
    const text = engine.l3Text()
    assert.match(text, /…/u)
    assert.ok(!engine.state.branches.get(branch.id).judgment.acknowledged)
    landL3(engine, text)
    await engine.queue
    assert.notEqual(engine.state.branches.get(branch.id).judgment.acknowledged, true, '被长度截断的判断不确认')
  } finally {
    await longCtx.cleanup()
  }

  const cappedCtx = await fixture()
  try {
    const { engine } = cappedCtx
    await observeUser(engine, '我想弄清楚缓存压缩后还能不能找回原文细节')
    const branch = await researchJudgment(engine)
    for (let index = 1; index <= 13; index += 1) {
      await engine.deliverNote({
        kind: 'preview',
        claim: `待决${index}`,
        why: 'test:cap',
        refs: [branch.id],
        branch: branch.id,
        question: '要吗',
        conf: 'mid',
      }, { blocking: true })
    }
    const text = engine.l3Text()
    assert.doesNotMatch(text, /压缩测试丢了原始数字/u, '判断行被行数上限裁掉')
    landL3(engine, text)
    await engine.queue
    assert.notEqual(engine.state.branches.get(branch.id).judgment.acknowledged, true, '被行数裁掉的判断不确认')
  } finally {
    await cappedCtx.cleanup()
  }
})

test('ack 竞态：写队列里判断已被新判断替换时不覆盖新判断', async () => {
  const ctx = await fixture()
  try {
    const { engine } = ctx
    await observeUser(engine, '我想弄清楚缓存压缩后还能不能找回原文细节')
    const branch = await researchJudgment(engine)
    const evaluated = engine.l3Text()

    let release
    const gate = new Promise((resolve) => { release = resolve })
    const hold = engine.enqueue(async () => {
      await gate
      const current = engine.state.branches.get(branch.id)
      await appendRecord(engine.store, 'branches', {
        op: 'inquiry-judgment',
        branchId: branch.id,
        judgment: {
          ...current.judgment,
          evidence: '并发到达的新证据',
          change: '并发到达的新建议',
          acknowledged: false,
          at: T0 + 1000,
        },
        at: T0 + 1000,
      })
    })

    landL3(engine, evaluated)
    release()
    await hold
    await engine.queue

    const after = engine.state.branches.get(branch.id).judgment
    assert.equal(after.evidence, '并发到达的新证据')
    assert.equal(after.acknowledged, false, '旧确认不能覆盖/确认并发到达的新判断')
  } finally {
    await ctx.cleanup()
  }
})

test('话题切换：无关话题不主动注入普通结果，回到相关话题/明确问进度再带回，阻塞与风险保留', async () => {
  const ctx = await fixture()
  try {
    const { engine } = ctx
    const userA = '我想弄清楚缓存压缩后还能不能找回原文细节'
    await observeUser(engine, userA)
    const branch = await engine.openBranch({
      label: '缓存原文检索',
      summary: '确认压缩后原文是否可回取',
      premise: '用户关心压缩是否丢原文',
      quotes: [userA],
    })
    await engine.applyInquiry({
      branch: branch.id,
      question: '压缩后还能找回原文细节吗',
      decisionImpact: '决定是否保留原文回取入口',
      refs: ['U-1'],
    })
    await engine.applyInquiryJudgment({
      branch: branch.id,
      prior: '保留全文就够了',
      evidence: '压缩测试丢了原始数字',
      change: '保留原文回取入口',
      verdict: 'refuted',
      refs: ['U-1'],
    })
    await engine.addJob({ id: 'J-1', label: '压缩回归', branchId: branch.id, state: 'done' })
    await engine.deliverNote({
      kind: 'preview',
      claim: '缓存压缩后仍可回取原文',
      why: 'compile:operator-result',
      refs: ['J-1'],
      branch: branch.id,
      question: '要看完整结果吗？',
      conf: 'mid',
    })
    await engine.queue

    const l3A = engine.l3Text()
    assert.match(l3A, /压缩测试丢了原始数字/)
    assert.match(l3A, /缓存压缩后仍可回取原文/)
    assert.equal(engine.assembleL3().sections.inquiries.length, 1)

    // A -> 明确无关的 B
    await observeUser(engine, '先聊点别的：周末去哪里爬山？')
    const l3B = engine.l3Text()
    assert.doesNotMatch(l3B, /压缩测试丢了原始数字/, '无关话题不注入研究结果')
    assert.doesNotMatch(l3B, /缓存压缩后仍可回取原文/, '无关话题不注入 operator-result 预览')
    assert.doesNotMatch(l3B, /缓存原文检索/, '无关话题不注入同一分支的线索')
    assert.equal(engine.inboxView({ all: true }).previews.length, 1, '显式收件箱读取不变，结果仍在账本')
    assert.match(engine.branchSlice(branch.id).text, /压缩测试丢了原始数字/, '分支详情仍可查')
    assert.equal(engine.assembleL3().sections.inquiries.length, 0)
    assert.equal(engine.assembleL3().sections.inbox.length, 0)

    // 无关话题上仍保留真正阻塞和风险。
    await engine.deliverNote({
      kind: 'preview',
      claim: '必须现在决定发布窗口',
      why: 'test:blocking',
      refs: ['U-2'],
      question: '选哪个窗口？',
      conf: 'high',
    }, { blocking: true })
    await engine.deliverNote({
      kind: 'preview',
      claim: 'O-J-2 未完成（timeout）',
      why: 'compile:operator-failed',
      refs: ['J-2', 'U-2'],
      question: '要不要重试？',
      conf: 'low',
    })
    await engine.queue
    const l3Risk = engine.l3Text()
    assert.match(l3Risk, /\[需你决定\].*必须现在决定发布窗口/u)
    assert.match(l3Risk, /O-J-2 未完成（timeout）/)

    // 明确询问进度：普通结果重新带回。
    await observeUser(engine, '之前那个查得怎么样了？')
    const l3Progress = engine.l3Text()
    assert.match(l3Progress, /压缩测试丢了原始数字/)
    assert.match(l3Progress, /缓存压缩后仍可回取原文/)

    // 再切到无关话题：普通结果再次收起，阻塞/风险仍在。
    await observeUser(engine, '我们聊聊晚饭做什么菜吧')
    const l3Other = engine.l3Text()
    assert.doesNotMatch(l3Other, /压缩测试丢了原始数字/)
    assert.doesNotMatch(l3Other, /缓存压缩后仍可回取原文/)
    assert.match(l3Other, /\[需你决定\].*必须现在决定发布窗口/u)

    // 回到 A 的话题关键词：普通结果重新带回。
    await observeUser(engine, '回到缓存原文检索，压缩后到底能不能找回原文？')
    const l3Back = engine.l3Text()
    assert.match(l3Back, /压缩测试丢了原始数字/)
    assert.match(l3Back, /缓存压缩后仍可回取原文/)
  } finally {
    await ctx.cleanup()
  }
})

test('历史失败或取消的作业不会让整条分支永久绕过话题过滤', async () => {
  const ctx = await fixture()
  try {
    const { engine } = ctx
    await observeUser(engine, '我想弄清楚缓存压缩后还能不能找回原文细节')
    const branch = await researchJudgment(engine)
    await engine.addJob({ id: 'J-1', label: '历史失败任务', branchId: branch.id, state: 'failed' })
    await engine.addJob({ id: 'J-2', label: '历史取消任务', branchId: branch.id, state: 'canceled' })
    await engine.deliverNote({
      kind: 'preview',
      claim: '缓存压缩后仍可回取原文',
      why: 'compile:operator-result',
      refs: ['J-1'],
      branch: branch.id,
      question: '要看完整结果吗？',
      conf: 'mid',
    })
    await engine.queue
    assert.match(engine.l3Text(), /压缩测试丢了原始数字/)
    assert.match(engine.l3Text(), /缓存压缩后仍可回取原文/)

    await observeUser(engine, '先聊点别的：周末去哪里爬山？')
    const away = engine.l3Text()
    assert.doesNotMatch(away, /压缩测试丢了原始数字/, '历史失败/取消不能让研究结果绕过过滤')
    assert.doesNotMatch(away, /缓存压缩后仍可回取原文/, '历史失败/取消不能让普通预览绕过过滤')
    assert.doesNotMatch(away, /缓存原文检索/, '历史失败/取消不能让分支行绕过过滤')
  } finally {
    await ctx.cleanup()
  }
})

test('“好、继续”沿用最近明确话题，而不是无条件带回所有无关分支结果', async () => {
  const ctx = await fixture()
  try {
    const { engine } = ctx
    await observeUser(engine, '我想弄清楚缓存压缩后还能不能找回原文细节')
    const branchA = await researchJudgment(engine)
    await engine.deliverNote({
      kind: 'preview',
      claim: '缓存压缩后仍可回取原文',
      why: 'compile:operator-result',
      refs: ['J-1'],
      branch: branchA.id,
      question: '要看完整结果吗？',
      conf: 'mid',
    })

    await observeUser(engine, '周末去爬山要带什么装备？')
    const branchB = await engine.openBranch({ label: '爬山装备清单', summary: '整理周末爬山需要带的装备' })
    await engine.applyInquiry({
      branch: branchB.id,
      question: '爬山需要哪些基础装备',
      decisionImpact: '决定装备清单怎么准备',
      refs: ['U-2'],
    })
    await engine.applyInquiryJudgment({
      branch: branchB.id,
      prior: '轻装随便走',
      evidence: '装备清单先备水和防滑鞋',
      change: '按清单准备基础装备',
      verdict: 'supported',
      refs: ['U-2'],
    })
    await engine.deliverNote({
      kind: 'preview',
      claim: '爬山装备清单已整理',
      why: 'compile:operator-result',
      refs: ['J-2'],
      branch: branchB.id,
      question: '要按清单准备吗？',
      conf: 'mid',
    })
    await engine.queue

    const onB = engine.l3Text()
    assert.match(onB, /装备清单先备水和防滑鞋/)
    assert.match(onB, /爬山装备清单已整理/)
    assert.doesNotMatch(onB, /压缩测试丢了原始数字/)
    assert.doesNotMatch(onB, /缓存压缩后仍可回取原文/)

    await observeUser(engine, '好、继续')
    const continued = engine.l3Text()
    assert.match(continued, /装备清单先备水和防滑鞋/, '继续沿用最近明确话题 B')
    assert.match(continued, /爬山装备清单已整理/)
    assert.doesNotMatch(continued, /压缩测试丢了原始数字/, '不能把无关分支 A 的结果一起带回')
    assert.doesNotMatch(continued, /缓存压缩后仍可回取原文/)

    await observeUser(engine, '回到缓存原文检索，压缩后到底能不能找回原文？')
    const backA = engine.l3Text()
    assert.match(backA, /压缩测试丢了原始数字/)
    assert.match(backA, /缓存压缩后仍可回取原文/)
    assert.doesNotMatch(backA, /装备清单先备水和防滑鞋/)
    assert.doesNotMatch(backA, /爬山装备清单已整理/)

    await observeUser(engine, '好、继续')
    const continuedA = engine.l3Text()
    assert.match(continuedA, /压缩测试丢了原始数字/, '继续沿用最近明确话题 A')
    assert.doesNotMatch(continuedA, /装备清单先备水和防滑鞋/)
  } finally {
    await ctx.cleanup()
  }
})

test('DSH 在 user/message 之前刷新上下文，必须按待入场原话选题，且不能提前授权或确认', async t => {
  const ctx = await fixture()
  t.after(ctx.cleanup)
  const { engine } = ctx
  await observeUser(engine, '这个画廊项目需要核实缓存压缩后的原文检索')
  const b = await researchJudgment(engine)
  assert.match(engine.l3Text(), /压缩测试丢了原始数字/)
  const preview = text => engine.previewTopic([{ source: { kind: 'user' }, content: [{ type: 'text', text }] }])
  preview('先不说缓存。选个猫名。')
  const hidden = engine.l3Text()
  assert.doesNotMatch(hidden, /缓存|原始数字/)
  assert.equal(engine.latestUserSeq(), 1)
  await observeUser(engine, '先不说缓存。选个猫名。')
  landL3(engine, hidden)
  await engine.queue
  assert.notEqual(engine.state.branches.get(b.id).judgment.acknowledged, true)
  preview('说回画廊，有影响判断的新证据吗？')
  assert.match(engine.l3Text(), /压缩测试丢了原始数字/)
  assert.equal(engine.latestUserSeq(), 2)
  engine.previewTopic([{ source: { kind: 'agent-message' }, content: [{ type: 'text', text: '说回画廊' }] }])
  assert.doesNotMatch(engine.l3Text(), /压缩测试丢了原始数字/)
})

test('疲惫放手只在当轮减负，明确给成品、追问和转述仍按原话处理', async t => {
  const ctx = await fixture()
  t.after(ctx.cleanup)
  const { engine } = ctx
  const preview = text => engine.previewTopic([{ source: { kind: 'user' }, content: [{ type: 'text', text }] }])
  await observeUser(engine, '核实缓存压缩后的原文检索')
  const branch = await researchJudgment(engine)
  preview('我有点累了，后面就你看着办吧，我不想管这些细节了。')
  const hint = engine.l3Text()
  assert.match(hint, /勿调用工具盘点后台/)
  assert.doesNotMatch(hint, /压缩测试丢了原始数字/)
  assert.notEqual(engine.state.branches.get(branch.id).judgment.acknowledged, true)
  preview('好累，剩下你决定吧，只给我一句能放回去的成品。')
  assert.match(engine.l3Text(), /要成品就只给成品/)
  preview('同事说你看着办吧。')
  assert.doesNotMatch(engine.l3Text(), /少操心/)
  preview('说回缓存压缩，查到结果了吗？')
  assert.doesNotMatch(engine.l3Text(), /少操心/)
  assert.match(engine.l3Text(), /压缩测试丢了原始数字/)
  assert.equal(engine.latestUserSeq(), 1)
})

test('字数限制只提醒当前回复，不进入账本，不把提到的字数当作用户指令', async t => {
  const ctx = await fixture()
  t.after(ctx.cleanup)
  const { engine } = ctx
  const preview = text => engine.previewTopic([{ source: { kind: 'user' }, content: [{ type: 'text', text }] }])
  for (const text of ['先聊标题，直接给我四个字，不写文件。', '先聊语气，给我一句问候。', '只说一句。']) {
    preview(text)
    assert.match(engine.l3Text(), /只交付所求文字/)
  }
  for (const text of ['同事说要四个字，你怎么看？', '我没说只给我一句。', '现在说明依据。']) {
    preview(text)
    assert.doesNotMatch(engine.l3Text(), /只交付所求文字/)
  }
  assert.equal(engine.state.observations.length, 0)
})

test('核验摘要长时保留未知项，不复述被推翻的假设，也不提前确认', async t => {
  const ctx = await fixture()
  t.after(ctx.cleanup)
  const { engine } = ctx
  await observeUser(engine, '缓存压缩后还能找回原文细节吗？')
  const b = await researchJudgment(engine, { change: '先保留原文回取入口并核实权限'.repeat(10) })
  const line = engine.l3Text().split('\n').find(line => line.startsWith('[研究]'))
  assert.match(line, /压缩测试丢了原始数字.*仍未知：真实对话尚未测.*ink_branch get/)
  assert.ok(line.length <= 132)
  assert.doesNotMatch(line, /压缩后还能找回原文细节吗/)
  landL3(engine, line)
  await engine.queue
  assert.notEqual(engine.state.branches.get(b.id).judgment.acknowledged, true)
})
