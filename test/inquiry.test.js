import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openStore } from '../host/store.js'
import { Engine } from '../host/engine.js'
import { parseConversationOutput } from '../host/converse.js'
import { inquirySimilarity } from '../host/inquiry.js'
import { registerTools } from '../host/tools.js'

const T0 = Date.UTC(2026, 11, 1, 10, 0, 0)
const UTT = [
  { id: 'U-1', role: 'user', text: '长期记忆全靠摘要就行吗？' },
  { id: 'U-2', role: 'assistant', text: '摘要可能丢细节，原文检索仍有用。' },
]
const BRANCHES = [{ branch: 'B-1', label: '长期记忆' }]

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'miopiik-inquiry-'))
  const store = await openStore(dir, 'session-1')
  let clock = T0
  const engine = new Engine({ store, sessionId: 'session-1', now: () => clock })
  return {
    dir,
    engine,
    setClock(value) { clock = value },
    async cleanup() { await rm(dir, { recursive: true, force: true }) },
  }
}

async function observeUser(engine, text) {
  engine.observe({ type: 'user/message', data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text }] } })
  await engine.queue
}

test('研究问题解析：保留问题、判断影响和出处，拒绝无出处与未知分支', () => {
  const parsed = parseConversationOutput(JSON.stringify({
    claims: [],
    loops: [],
    inquiry: {
      branch: 'B-1',
      question: '摘要压缩后还能找回原文细节吗',
      decisionImpact: '决定是否必须保留原文回取入口',
      refs: ['U-1', 'U-99'],
      materials: ['README.md'],
    },
    judgment: {
      branch: 'B-1',
      prior: '只要摘要就够了',
      evidence: '模拟数据里摘要丢失了细节',
      change: '保留原文回取入口',
      unknown: '真实对话还没测',
      verdict: 'refuted',
      refs: ['U-2'],
    },
  }), UTT, [], BRANCHES)
  assert.equal(parsed.inquiry.question, '摘要压缩后还能找回原文细节吗')
  assert.deepEqual(parsed.inquiry.refs, ['U-1'])
  assert.equal(parsed.inquiry.decisionImpact, '决定是否必须保留原文回取入口')
  assert.equal(parsed.judgment.verdict, 'refuted')
  assert.equal(parsed.judgment.unknown, '真实对话还没测')

  const uncited = parseConversationOutput(JSON.stringify({
    claims: [],
    loops: [],
    inquiry: { branch: 'B-1', question: '无出处的问题', decisionImpact: '影响判断', refs: ['U-99'] },
  }), UTT, [], BRANCHES)
  assert.equal(uncited, null)

  const unknownBranch = parseConversationOutput(JSON.stringify({
    claims: [],
    loops: [],
    inquiry: { branch: 'B-9', question: '未知分支', decisionImpact: '影响判断', refs: ['U-1'] },
  }), UTT, [], BRANCHES)
  assert.equal(unknownBranch, null)
})

test('研究闭环：同一问题只更新一条；证据改变建议并进入 L3；前提变了旧结果失效', async () => {
  const { engine, cleanup } = await fixture()
  try {
    const branch = await engine.openBranch({ label: '长期记忆', summary: '弄清摘要和原文检索的关系' })
    await observeUser(engine, '长期记忆全靠摘要就行吗？')
    const first = await engine.applyInquiry({
      branch: branch.id,
      question: '摘要压缩后还能找回原文细节吗',
      decisionImpact: '决定是否保留原文回取入口',
      refs: ['U-1'],
    })
    assert.equal(first.inquiry.revision, 1)
    assert.match(engine.l3Text(), /\[研究\] B-1.*待弄清/u)
    assert.match(engine.l3Text(), /会改变：决定是否保留原文回取入口/u)

    const same = await engine.applyInquiry({
      branch: branch.id,
      question: '摘要压缩后，还能找回原文细节吗？',
      decisionImpact: '决定是否需要额外的原文回取工具',
      refs: ['U-1'],
    })
    assert.equal(same.inquiry.revision, 2, '同一问题连续打磨只更新原记录')
    assert.ok(inquirySimilarity('摘要压缩后还能找回原文细节吗', '摘要压缩后，还能找回原文细节吗？') >= 0.6)

    const judged = await engine.applyInquiryJudgment({
      branch: branch.id,
      prior: '有摘要就够了',
      evidence: '模拟测试里摘要漏掉了原始数字',
      change: '保留原文回取入口',
      unknown: '真实对话尚未测',
      verdict: 'refuted',
      refs: ['U-2'],
    })
    assert.equal(judged.inquiry.status, 'judged')
    assert.equal(judged.judgment.verdict, 'refuted')
    const l3 = engine.l3Text()
    assert.match(l3, /模拟测试里摘要漏掉了原始数字 → 保留原文回取入口/u)
    assert.match(l3, /仍未知：真实对话尚未测/u)
    assert.equal(engine.listFacts().length, 0, '研究结果不自动变成已定事实')

    const paraphrase = await engine.applyInquiry({
      branch: branch.id,
      question: '摘要压缩之后，还能不能找回原文细节？',
      decisionImpact: '决定是否需要额外的原文回取工具',
      refs: ['U-1'],
    })
    assert.equal(paraphrase.inquiry.revision, 2, '只换说法不增加修订号')
    assert.equal(paraphrase.judgment.verdict, 'refuted', '同一问题的既有证据继续有效')
    assert.equal(paraphrase.inquiry.question, '摘要压缩之后，还能不能找回原文细节？')

    const changed = await engine.applyInquiry({
      branch: branch.id,
      question: '跨月之后还能否记得用户偏好',
      decisionImpact: '决定长期记忆是否值得继续建设',
      refs: ['U-1'],
    })
    assert.equal(changed.inquiry.revision, 3)
    assert.equal(changed.inquiry.status, 'open')
    assert.equal(changed.judgment, null, '新问题不能沿用旧证据')

    const stale = await engine.applyInquiryJudgment({
      branch: branch.id,
      evidence: '旧结果',
      change: '旧建议',
      verdict: 'supported',
      refs: ['U-2'],
      revision: 1,
    })
    assert.equal(stale, null, '旧修订的结果不能覆盖新问题')
  } finally {
    await cleanup()
  }
})

test('研究材料只走现有单份只读核验：对话点名才派发，未点名只留问题', async () => {
  const { engine, cleanup } = await fixture()
  try {
    const named = await engine.openBranch({ label: '核验 SPEC', summary: '看看设计规格怎么说' })
    await observeUser(engine, '请核验 SPEC.md 里关于不变式的说明')
    const withMaterial = await engine.applyInquiry({
      branch: named.id,
      question: 'SPEC 对派发确认门怎么要求',
      decisionImpact: '决定是否保留确认门',
      refs: ['U-1'],
      materials: ['SPEC.md'],
    })
    assert.deepEqual(withMaterial.inspection.materials, ['SPEC.md'])
    assert.match(withMaterial.inspection.contract.goal, /SPEC 对派发确认门怎么要求/u)
    assert.deepEqual(engine.dueInspections().map((entry) => entry.id), [named.id])
  } finally {
    await cleanup()
  }

  const second = await fixture()
  try {
    const unnamed = await second.engine.openBranch({ label: '未知材料', summary: '用户没点名文件' })
    await observeUser(second.engine, '如果一个文件里有答案呢？')
    const inquiryOnly = await second.engine.applyInquiry({
      branch: unnamed.id,
      question: '那个文件里有没有答案',
      decisionImpact: '决定下一步建议',
      refs: ['U-1'],
      materials: ['not-mentioned.json'],
    })
    assert.equal(inquiryOnly.inspection, null, '模型自报路径不构成材料授权')
    assert.deepEqual(second.engine.dueInspections(), [])
    assert.match(second.engine.l3Text(), /只留问题，不做推断/u)
  } finally {
    await second.cleanup()
  }
})

test('研究材料扩展：最多三份，逐份授权；只核验用户点名的那些材料', async () => {
  const ctx = await fixture()
  try {
    const branch = await ctx.engine.openBranch({ label: '对照设计文档', summary: '核对多个授权材料' })
    await observeUser(ctx.engine, '请对照 SPEC.md 和 README.md 的说明')
    const inquiry = await ctx.engine.applyInquiry({
      branch: branch.id,
      question: 'SPEC 与 README 对后台协作的描述是否一致',
      decisionImpact: '决定是否修正文档或实现',
      refs: ['U-1'],
      materials: ['SPEC.md', 'README.md', 'not-mentioned.json', 'SPEC.md'],
    })
    assert.deepEqual(inquiry.inquiry.materials, ['SPEC.md', 'README.md', 'not-mentioned.json'])
    assert.deepEqual(inquiry.inspection.materials, ['SPEC.md', 'README.md'], '只保留用户明确点名且可解析的材料')
    assert.equal(inquiry.inspection.inquiryRevision, 1)
    assert.match(inquiry.inspection.contract.goal, /SPEC 与 README/u)
    assert.deepEqual(ctx.engine.dueInspections().map((entry) => entry.id), [branch.id])
    assert.match(ctx.engine.l3Text(), /\[研究\] B-1.*待弄清/u)
    const overwritten = await ctx.engine.applyInspection({
      branch: branch.id,
      reason: '对话编译顺手产出的旧式单材料核验',
      refs: ['U-1'],
      materials: ['SPEC.md'],
      contract: inquiry.inspection.contract,
    })
    assert.equal(overwritten, null, '旧式单材料核验不能覆盖已绑定的多材料核验')
    assert.deepEqual(ctx.engine.state.branches.get(branch.id).inspection.materials, ['SPEC.md', 'README.md'])
  } finally {
    await ctx.cleanup()
  }
})

test('研究结果不刷屏：结果确认后退出 L3；换话题的开放问题留在分支里', async () => {
  const ctx = await fixture()
  try {
    const branch = await ctx.engine.openBranch({ label: '长期记忆', summary: '弄清摘要和原文检索的关系' })
    await observeUser(ctx.engine, '长期记忆全靠摘要就行吗？')
    await ctx.engine.applyInquiry({
      branch: branch.id,
      question: '摘要之后还能找回原文吗',
      decisionImpact: '决定是否保留原文回取入口',
      refs: ['U-1'],
    })
    assert.match(ctx.engine.l3Text(), /\[研究\] B-1/u)

    await observeUser(ctx.engine, '先聊点别的：今天天气怎么样？')
    assert.doesNotMatch(ctx.engine.l3Text(), /\[研究\]/u, '用户换话题后开放问题不追着出现')

    await ctx.engine.applyInquiryJudgment({
      branch: branch.id,
      prior: '有摘要就够了',
      evidence: '模拟测试里摘要漏掉了原始数字',
      change: '保留原文回取入口',
      unknown: '真实对话尚未测',
      verdict: 'refuted',
      refs: ['U-1'],
    })
    assert.doesNotMatch(ctx.engine.l3Text(), /模拟测试里摘要漏掉了原始数字/u)
    await observeUser(ctx.engine, '回到长期记忆，摘要测试有什么进展？')
    assert.match(ctx.engine.l3Text(), /模拟测试里摘要漏掉了原始数字/u, '新证据到达时出现一次')

    const acked = await ctx.engine.acknowledgeInquiryJudgment(branch.id)
    assert.equal(acked.judgment.acknowledged, true)
    assert.doesNotMatch(ctx.engine.l3Text(), /\[研究\]/u, 'Mind 消化后不再反复占 L3')
    assert.match(ctx.engine.branchSlice(branch.id).text, /模拟测试里摘要漏掉了原始数字/u, '全文仍留在分支详情里')
  } finally {
    await ctx.cleanup()
  }
})

test('只写唯一文件名可映射到工作区内文件；重名、未点名与越界不授权', async () => {
  const ctx = await fixture()
  try {
    await mkdir(join(ctx.dir, 'alpha'))
    await mkdir(join(ctx.dir, 'beta'))
    await writeFile(join(ctx.dir, 'alpha', 'source.js'), 'export const value = 1\n')
    await writeFile(join(ctx.dir, 'beta', 'other.txt'), 'other\n')
    await observeUser(ctx.engine, '请看看 source.js 里的实现')
    const branch = await ctx.engine.openBranch({ label: '核对文件' })
    const resolved = ctx.engine.resolveInspectionMaterial({
      branchId: branch.id,
      material: 'alpha/source.js',
      base: ctx.dir,
    })
    assert.ok(resolved !== null && resolved.endsWith(join('alpha', 'source.js')))
    assert.equal(
      ctx.engine.resolveInspectionMaterial({ branchId: branch.id, material: 'beta/other.txt', base: ctx.dir }),
      null,
      '用户没点名的文件不能借同组授权混进来',
    )
    await writeFile(join(ctx.dir, 'beta', 'source.js'), 'export const value = 2\n')
    assert.equal(
      ctx.engine.resolveInspectionMaterial({ branchId: branch.id, material: 'alpha/source.js', base: ctx.dir }),
      null,
      '工作区内出现同名文件后不再凭基名猜测',
    )
  } finally {
    await ctx.cleanup()
  }
})

test('自然研究：Mind 不必补齐影响字段；Ink 可在同一轮新建分支并发起工作区只读核验', async () => {
  const ctx = await fixture()
  try {
    await observeUser(ctx.engine, '我有点担心后台会在没人的时候自己唤醒。这个项目现在会吗？先别改代码，我们继续聊体验。')
    const parsed = parseConversationOutput(JSON.stringify({
      claims: [],
      loops: [],
      workBranch: {
        label: '主动唤回边界',
        summary: '弄清现实现是否会主动唤回用户',
        premise: '用户担心后台主动打扰',
        quotes: ['我有点担心后台会在没人的时候自己唤醒。'],
        refs: ['U-1'],
      },
      inquiry: {
        branch: 'new',
        question: '现实现中用户没发言时会不会主动唤回',
        refs: ['U-1'],
      },
    }), [{ id: 'U-1', role: 'user', text: '我有点担心后台会在没人的时候自己唤醒。这个项目现在会吗？先别改代码，我们继续聊体验。' }], [], [])
    assert.equal(parsed.inquiry.decisionImpact, '可能改变当前判断')
    await ctx.engine.applyConversationCompile(parsed)
    const branch = ctx.engine.listBranches().find((entry) => entry.label === '主动唤回边界')
    assert.ok(branch !== undefined)
    assert.equal(branch.inquiry.branch, undefined)
    assert.equal(branch.inquiry.question, '现实现中用户没发言时会不会主动唤回')
    assert.equal(branch.inquiry.decisionImpact, '可能改变当前判断')
    assert.equal(branch.inspection.scope, 'workspace')
    assert.deepEqual(branch.inspection.materials, [])
    assert.equal(branch.inquiry.observation.origin, 'ink-compile', 'Ink 从自然对话自行发起研究应被记录为主动性来源')
  } finally {
    await ctx.cleanup()
  }
})

test('研究结果注入 L3 后自动视为已送达，不要求 Mind 再调确认工具', async () => {
  const ctx = await fixture()
  try {
    await observeUser(ctx.engine, '长期记忆全靠摘要就行吗？')
    const branch = await ctx.engine.openBranch({ label: '长期记忆', summary: '弄清摘要与原文关系' })
    await ctx.engine.applyInquiry({
      branch: branch.id,
      question: '摘要之后还能找回原文吗',
      refs: ['U-1'],
    })
    await ctx.engine.applyInquiryJudgment({
      branch: branch.id,
      prior: '有摘要就够',
      evidence: '摘要丢失了原始数字',
      change: '保留原文回取入口',
      verdict: 'refuted',
      refs: ['U-1'],
    })
    await ctx.engine.queue
    const injected = ctx.engine.l3Text()
    assert.match(injected, /摘要丢失了原始数字/u)
    await ctx.engine.queue
    assert.equal(ctx.engine.state.branches.get(branch.id).judgment.acknowledged, false)
    ctx.engine.observe({ type: 'user/message', data: {
      source: { kind: 'runtime-context', sections: [{ name: 'miopiik:l3', text: injected }] },
    } })
    await ctx.engine.queue
    assert.equal(ctx.engine.state.branches.get(branch.id).judgment.acknowledged, true)
    assert.doesNotMatch(ctx.engine.l3Text(), /\[研究\]/u)
  } finally {
    await ctx.cleanup()
  }
})

test('工具自然性：ink_branch inquiry 可以只给标签，自动复用或新建分支', async () => {
  const ctx = await fixture()
  try {
    await observeUser(ctx.engine, '用户长时间沉默时，后台会不会自己再走一轮？')
    const registered = []
    registerTools({ tools: { register: (definition) => registered.push(definition) } }, new Map([['session-1', ctx.engine]]), undefined, {})
    const branchTool = registered.find((tool) => tool.name === 'ink_branch')
    const exec = { agent: { session: { id: 'session-1' } } }
    const first = await branchTool.execute({
      action: 'inquiry',
      label: '安静时会不会自己走一轮',
      question: '用户长时间沉默时后台会不会自己再走一轮',
      decisionImpact: '决定是否要做主动发现',
    }, exec)
    assert.equal(first.recorded, true)
    assert.ok(first.branch?.id)
    assert.equal(first.branch.inquiry.question, '用户长时间沉默时后台会不会自己再走一轮')
    assert.equal(first.branch.inspection.scope, 'workspace')

    const second = await branchTool.execute({
      action: 'inquiry',
      id: first.branch.id,
      label: '安静时会不会自己走一轮',
      question: '用户长时间沉默时后台会不会自己再走一轮',
      decisionImpact: '决定是否要做主动发现',
    }, exec)
    assert.equal(second.branch.id, first.branch.id)
    assert.equal(ctx.engine.listBranches().length, 1)
  } finally {
    await ctx.cleanup()
  }
})

test('不同分支可以并行研究，不要求先关闭别的分支', async () => {
  const ctx = await fixture()
  try {
    await observeUser(ctx.engine, '我想同时弄清两个会影响判断的问题。')
    const one = await ctx.engine.openBranch({ label: '问题一' })
    const two = await ctx.engine.openBranch({ label: '问题二' })
    const a = await ctx.engine.applyInquiry({ branch: one.id, question: '第一个未知是什么', refs: ['U-1'] })
    const b = await ctx.engine.applyInquiry({ branch: two.id, question: '第二个未知是什么', refs: ['U-1'] })
    assert.equal(a.inquiry.question, '第一个未知是什么')
    assert.equal(b.inquiry.question, '第二个未知是什么')
    assert.equal(ctx.engine.dueInspections().length, 2)
  } finally {
    await ctx.cleanup()
  }
})

test('研究观测：授权材料数、只读核验启动耗时与是否改变建议可从 list/get 读到', async () => {
  const ctx = await fixture()
  try {
    await observeUser(ctx.engine, '请对照 SPEC.md 和 README.md 的说明')
    const branch = await ctx.engine.openBranch({ label: '观测', summary: '核对观测字段' })
    ctx.engine.observe({
      type: 'user/message',
      data: { turn: 2, source: { kind: 'user' }, content: [{ type: 'text', text: '请对照 SPEC.md 和 README.md 的说明' }] },
    })
    await ctx.engine.queue
    const recorded = await ctx.engine.applyInquiry({
      branch: branch.id,
      question: 'SPEC 与 README 是否一致',
      decisionImpact: '决定是否修正文档',
      refs: ['U-1'],
      materials: ['SPEC.md', 'README.md', 'not-mentioned.json'],
    })
    assert.equal(recorded.inquiry.observation.materialsAuthorized, 2)
    assert.equal(recorded.inquiry.observation.inspectionAuthorized, true)
    assert.equal(recorded.inquiry.observation.inspectionStarted, false)
    assert.equal(recorded.inquiry.observation.recordedAt, T0)
    assert.equal(recorded.inspection.materials.length, 2)

    const listed = ctx.engine.listBranches().find((entry) => entry.id === branch.id)
    assert.equal(listed.inquiry.observation.materialsAuthorized, 2)

    ctx.setClock(T0 + 250)
    await ctx.engine.markInquiryInspectionStarted(branch.id, { jobId: 'J-7' })
    const slice = ctx.engine.branchSlice(branch.id)
    assert.equal(slice.branch.inquiry.observation.inspectionStarted, true)
    assert.equal(slice.branch.inquiry.observation.inspectionJobId, 'J-7')
    assert.equal(slice.branch.inquiry.observation.inquiryToInspectionStartMs, 250)
    assert.equal(
      await ctx.engine.markInquiryInspectionStarted(branch.id, { jobId: 'J-8', revision: 0, at: T0 + 300 }),
      null,
      '旧修订的核验启动不能污染当前问题',
    )

    ctx.setClock(T0 + 500)
    const judged = await ctx.engine.applyInquiryJudgment({
      branch: branch.id,
      prior: '两份文档一致',
      evidence: 'SPEC 要求确认门，README 没有提及',
      change: '保留确认门并修正 README',
      verdict: 'refuted',
      refs: ['U-1'],
    })
    assert.equal(judged.judgment.observation.adviceChanged, true)
    assert.equal(judged.judgment.observation.inquiryToJudgmentMs, 500)
    const sameAdvice = await ctx.engine.applyInquiryJudgment({
      branch: branch.id,
      prior: '保留确认门并修正 README',
      evidence: '另一段证据',
      change: '保留确认门并修正 README',
      verdict: 'supported',
      refs: ['U-1'],
    })
    assert.equal(sameAdvice.judgment.observation.adviceChanged, false)
    const unknownAdvice = await ctx.engine.applyInquiryJudgment({
      branch: branch.id,
      evidence: '没有提供旧判断',
      change: '建议换成另一条',
      verdict: 'inconclusive',
      refs: ['U-1'],
    })
    assert.equal(unknownAdvice.judgment.observation.adviceChanged, null, '缺少旧判断时不能算作已改变建议')
  } finally {
    await ctx.cleanup()
  }
})

test('旧账本的研究问题没有观测字段时仍可正常读取', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'miopiik-inquiry-legacy-'))
  try {
    const legacyBranch = {
      id: 'B-1',
      label: '旧分支',
      summary: '',
      context: { premise: '', quotes: [], facts: [] },
      status: 'open',
      jobs: [],
      childMerges: [],
      lateResults: [],
      intent: null,
      inspection: null,
      inquiry: {
        question: '旧问题',
        decisionImpact: '旧影响',
        refs: ['U-1'],
        materials: ['SPEC.md'],
        scope: '',
        stopWhen: '',
        status: 'open',
        revision: 1,
        at: T0,
      },
      judgment: {
        prior: '旧判断',
        evidence: '旧证据',
        change: '旧建议',
        unknown: '',
        verdict: 'supported',
        refs: ['U-1'],
        revision: 1,
        acknowledged: false,
        at: T0 + 10,
      },
      createdAt: T0,
      updatedAt: T0,
      settledAt: null,
      mergedInto: null,
    }
    await writeFile(join(dir, 'branches.jsonl'), `${JSON.stringify({ op: 'create', branch: legacyBranch, at: T0 })}\n`)
    const store = await openStore(dir, 'session-legacy')
    const engine = new Engine({ store, sessionId: 'session-legacy', now: () => T0 + 20 })
    assert.equal(engine.listBranches()[0].inquiry.question, '旧问题')
    const slice = engine.branchSlice('B-1')
    assert.equal(slice.branch.judgment.change, '旧建议')
    assert.match(slice.text, /旧问题/u)
    // 旧问题第一次收到新的观测补丁也能工作。
    await engine.markInquiryInspectionStarted('B-1', { jobId: 'J-1', at: T0 + 20 })
    assert.equal(engine.branchSlice('B-1').branch.inquiry.observation.inspectionStarted, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('改口先入队时，旧结论不能把问题改回旧修订，重开账本也一样', async () => {
  const ctx = await fixture()
  try {
    const branch = await ctx.engine.openBranch({ label: '检索', summary: '检索质量' })
    const inquiry = { branch: branch.id, question: '摘要足够吗', refs: ['U-1'] }
    await ctx.engine.applyInquiry(inquiry)
    const change = ctx.engine.applyInquiry({ ...inquiry, question: '原文检索如何验收', refs: ['U-2'] })
    const stale = ctx.engine.applyInquiryJudgment({
      branch: branch.id, revision: 1, evidence: '旧证据', change: '旧方向', refs: ['U-1'],
    })
    await change
    assert.equal(await stale, null)
    const reopened = await openStore(ctx.dir, 'session-1')
    for (const state of [ctx.engine.state, reopened.state]) {
      const live = state.branches.get(branch.id)
      assert.equal(live.inquiry.revision, 2)
      assert.equal(live.judgment, null)
    }
  } finally {
    await ctx.cleanup()
  }
})

test('DSH 进程与对话目录不同，核验中文路径与 CSV 仍只放行原话指明的文件', async t => {
  const ctx = await fixture()
  t.after(ctx.cleanup)
  const engine = new Engine({ sessionId: 'session-1', store: ctx.engine.store, workspace: ctx.dir })
  for (const f of ['交接.txt', '样本.csv', '本.csv', 'sample.csv', '错.csv']) {
    await writeFile(join(ctx.dir, f), f)
  }
  await observeUser(engine, '请让后台读一下当前目录下的样本.csv，交接.txt 也可核对。')
  const b = await engine.openBranch({ label: '核实材料' })
  const result = await engine.applyInquiry({ branch: b.id, question: '说法一致吗', refs: ['U-1'], materials: ['交接.txt', '样本.csv', 'sample.csv'] })
  assert.deepEqual(result.inspection.materials, ['交接.txt', '样本.csv'])
  assert.equal(engine.dueInspections().length, 1)
  for (const material of ['本.csv', 'sample.csv', '../样本.csv', '错.csv']) {
    assert.equal(engine.resolveInspectionMaterial({ branchId: b.id, material }), null, material)
  }
  const another = new Engine({ sessionId: 'session-2', store: await openStore(join(ctx.dir, 'other'), 'session-2'), workspace: ctx.dir })
  await observeUser(another, '还是让后台看同一份样本.csv，仍然只读。')
  const branch = await another.openBranch({ label: '预览' })
  assert.equal(another.resolveInspectionMaterial({ branchId: branch.id, material: '样本.csv' }), join(ctx.dir, '样本.csv'))
})

test('同事的转述不能覆盖带有后台实测出处的判断，新的亲自复核仍能更正', async t => {
  const ctx = await fixture()
  t.after(ctx.cleanup)
  const { engine } = ctx
  await observeUser(engine, '检查月亮键。')
  const b = await engine.openBranch({ label: '说明书' })
  await engine.applyInquiry({ branch: b.id, question: '长按能静音吗', refs: ['U-1'] })
  const first = { branch: b.id, change: '改写长按说明', evidence: '观测第 1 行，长按只关灯', refs: ['J-1'], verdict: 'refuted' }
  await engine.applyInquiryJudgment(first)
  await observeUser(engine, '我同事说长按短按都一样。我没说同意。')
  const attempt = { ...first, change: '改回旧版', evidence: '同事声称一样', refs: ['U-2'] }
  assert.equal(await engine.applyInquiryJudgment(attempt), null)
  assert.equal(engine.state.branches.get(b.id).judgment.evidence, first.evidence)
  await observeUser(engine, '我亲自复核，新版确实改成长按静音。')
  const corrected = await engine.applyInquiryJudgment({ ...attempt, refs: ['U-3'], evidence: '新版复核' })
  assert.equal(corrected.judgment.evidence, '新版复核')
})

test('剧场清单：模型照抄成对书名号时仍绑定用户授权的文件，歧义时拒绝', async t => {
  const ctx = await fixture()
  t.after(ctx.cleanup)
  const engine = new Engine({ sessionId: 'session-1', store: ctx.engine.store, workspace: ctx.dir })
  await writeFile(join(ctx.dir, '清单.txt'), '底片仅供馆内研究')
  await writeFile(join(ctx.dir, '草案.txt'), '过期')
  await observeUser(engine, '能不能一起放取决于最新的《清单.txt》，这份文件准许后台只读，你先别亲自查。')
  const b = await engine.openBranch({ label: '剧场' })
  const resolve = material => engine.resolveInspectionMaterial({ branchId: b.id, material })
  const result = await engine.applyInquiry({ branch: b.id, question: '最新《清单.txt》是否允许三件同时公开？', refs: ['U-1'], materials: ['《清单.txt》'] })
  assert.equal(result.inspection?.materials.length, 1)
  assert.equal(resolve(result.inspection.materials[0]), join(ctx.dir, '清单.txt'))
  for (const name of ['《清单.txt', '《草案.txt》', '《../清单.txt》', '《清单.txt」']) assert.equal(resolve(name), null)
  await writeFile(join(ctx.dir, '《清单.txt》'), '同名字面文件')
  assert.equal(resolve('《清单.txt》'), null)
})
