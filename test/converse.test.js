import test from 'node:test'
import assert from 'node:assert/strict'

import { LOOP_TYPES, buildCandidateNote, compileConversation, parseConversationOutput } from '../host/converse.js'
import { validateNote } from '../host/notes.js'
import { TIER, tierOf } from '../host/inbox.js'

const UTT = [
  { id: 'U-1', role: 'user', text: '就用收件箱吧，给 M 处理更确定。' },
  { id: 'U-2', role: 'assistant', text: '那模型默认继承会话。' },
  { id: 'U-3', role: 'user', text: '对，默认继承，也可以单独设。' },
  { id: 'U-4', role: 'assistant', text: '要我把这个记下来吗？' },
]

test('对话编译：解析候选并保留可指认的出处', () => {
  const parsed = parseConversationOutput(
    '```json\n{"claims":[{"claim":"模型默认继承会话","refs":["U-2","U-9"],"conf":"mid"}],"loops":[],"question":"要记吗？"}\n```',
    UTT,
  )
  assert.equal(parsed.claims.length, 1)
  assert.deepEqual(parsed.claims[0].refs, ['U-2'], '指认不到的 U-n 必须被过滤')
  assert.equal(parsed.question, '要记吗？')
})

test('对话编译：conf 只认 low/mid/high，缺省视为未标注（不猜成 low）', () => {
  const parsed = parseConversationOutput(
    JSON.stringify({
      claims: [
        { claim: '用户拍板走收件箱', refs: ['U-1'], conf: 'low' },
        { claim: '模型默认继承会话', refs: ['U-2'] },
      ],
    }),
    UTT,
  )
  assert.equal(parsed.claims[0].conf, 'low', '明说 low 才算低置信，闸门只对它开')
  assert.equal(parsed.claims[1].conf, null, '缺省 = 未标注，静默落账行为不变')
  const upper = parseConversationOutput(
    JSON.stringify({ claims: [{ claim: '单独配置也行', refs: ['U-3'], conf: 'HIGH' }] }),
    UTT,
  )
  assert.equal(upper.claims[0].conf, null, '不认识的值同未标注，不让拼写误差误开闸门')
})

test('对话编译：未标注置信的结论进候选 note 时仍记 置信 low（与闸门前同形）', () => {
  const parsed = parseConversationOutput('{"claims":[{"claim":"模型默认继承会话","refs":["U-2"]}]}', UTT)
  const note = buildCandidateNote(parsed)
  assert.ok(note.detail.includes('，置信 low）'), 'absorb 明细字节与闸门前一致')
})

test('对话编译：没有出处的候选一律丢弃', () => {
  const parsed = parseConversationOutput(
    '{"claims":[{"claim":"没有任何根据的结论","refs":["U-99"]}],"loops":[{"type":"promise","text":"没有出处","refs":[]}]}',
    UTT,
  )
  assert.equal(parsed, null)
})

test('对话编译：自动开环只接受助手直接提问产生的 awaiting-user，其余类型一律丢弃', () => {
  const parsed = parseConversationOutput(
    JSON.stringify({
      claims: [],
      loops: [
        { type: 'todo', text: '假类型', refs: ['U-1'] },
        { type: 'promise', text: '之后给结论', refs: ['U-3'], closureCondition: '给出结论' },
        { type: 'forming-intent', text: '助手自己的设计提议', refs: ['U-2'] },
        { type: 'pending-option', text: '助手给的选项', refs: ['U-3'] },
        { type: 'awaiting-user', text: '用户没有问句', refs: ['U-1'] },
        { type: 'awaiting-user', text: '等用户回答这个直接问题', refs: ['U-4'], closureCondition: '用户回答' },
      ],
    }),
    UTT,
  )
  assert.equal(parsed.loops.length, 1)
  assert.equal(parsed.loops[0].type, 'awaiting-user')
  assert.equal(parsed.loops[0].pointer, 'U-4')
})

test('对话编译：空产出返回 null，不造降级预览', () => {
  assert.equal(parseConversationOutput('{"claims":[],"loops":[]}', UTT), null)
  assert.equal(parseConversationOutput('不是 JSON', UTT), null)
})

test('对话编译：收紧单轮写入，最多 2 条结论和 1 条新开环', () => {
  const parsed = parseConversationOutput(JSON.stringify({
    claims: [
      { claim: '结论一', refs: ['U-1'] }, { claim: '结论二', refs: ['U-1'] }, { claim: '结论三', refs: ['U-1'] },
    ],
    loops: [
      { type: 'awaiting-user', text: '等用户回答一', refs: ['U-4'] },
      { type: 'awaiting-user', text: '等用户回答二', refs: ['U-4'] },
      { type: 'awaiting-user', text: '等用户回答三', refs: ['U-4'] },
    ],
  }), UTT)
  assert.equal(parsed.claims.length, 2)
  assert.equal(parsed.loops.length, 1)
})

test('候选组装成 note：带 U-n 指针，能过 note 校验', () => {
  const parsed = parseConversationOutput(
    '{"claims":[{"claim":"模型默认继承会话","refs":["U-2"],"conf":"mid"}],"loops":[{"type":"awaiting-user","text":"是否单独设模型","refs":["U-4"],"closureCondition":"用户拍板"}],"question":"要不要记为已定结论？"}',
    UTT,
  )
  const note = buildCandidateNote(parsed)
  assert.deepEqual(validateNote(note), [])
  assert.equal(note.why, 'compile:conversation')
  assert.equal(note.newConclusion, true)
  assert.ok(note.refs.includes('U-2'))
  assert.ok(note.detail.includes('候选开环'))
})

test('候选预览进收件箱是 T2（新结论），不是 T3', () => {
  const item = {
    id: 'I-1',
    noteId: 'D-1',
    loopId: null,
    branchId: null,
    blocking: false,
    newConclusion: true,
    epoch: 0,
    status: 'unread',
    claim: '候选',
    question: '要记吗？',
    createdAt: 0,
  }
  assert.equal(tierOf(item, { currentEpoch: 0, activeLoopIds: new Set() }), TIER.T2)
})

test('对话编译：解析 closedLoops 并按活跃开环清单过滤', () => {
  const parsed = parseConversationOutput(
    '{"claims":[],"loops":[],"closedLoops":["L-1","L-99","BAD"],"question":""}',
    UTT,
    [{ id: 'L-1' }, { id: 'L-2' }],
  )
  assert.ok(parsed !== null)
  assert.deepEqual(parsed.closedLoops, ['L-1'])
  const note = buildCandidateNote(parsed)
  assert.deepEqual(validateNote(note), [])
  assert.ok(note.refs.includes('L-1'))
})


test('对话编译：有活跃意图时最多一条带引用的 trial 判断', () => {
  const intents = [{ branch: 'B-1', label: 'L3 进度条', summary: '值得试一版', agreed: true }]
  const parsed = parseConversationOutput(
    '{"claims":[],"loops":[],"trial":{"branch":"B-1","verdict":"try","reason":"用户明确同意，范围小","refs":["U-3"],"contract":{"goal":"小样","deliverables":"原型","acceptance":"能点开","acceptanceSample":"点开有内容","boundary":"不改结构","budget":"10 分钟"}}}',
    UTT,
    [],
    intents,
  )
  assert.equal(parsed.trial.branch, 'B-1')
  assert.equal(parsed.trial.verdict, 'try')
  assert.deepEqual(parsed.trial.refs, ['U-3'])
  assert.equal(parsed.trial.contract.goal, '小样')
})

test('对话编译：trial 指向未知分支、没有引用或没有意图时丢弃', () => {
  const intents = [{ branch: 'B-1', label: 'L3 进度条', agreed: true }]
  assert.equal(
    parseConversationOutput('{"trial":{"branch":"B-9","verdict":"try","refs":["U-1"]}}', UTT, [], intents),
    null,
  )
  assert.equal(
    parseConversationOutput('{"trial":{"branch":"B-1","verdict":"try","refs":["U-99"]}}', UTT, [], intents),
    null,
  )
  assert.equal(
    parseConversationOutput('{"trial":{"branch":"B-1","verdict":"try","refs":["U-1"]}}', UTT, [], []),
    null,
  )
})


test('compileConversation：同一次推理返回 trial，并限定在活跃意图上', async () => {
  const output = JSON.stringify({
    claims: [],
    loops: [],
    trial: {
      branch: 'B-1',
      verdict: 'try',
      reason: '用户明确同意试一版',
      refs: ['U-1'],
      contract: { goal: '小样', deliverables: '原型', acceptance: '能点开', acceptanceSample: '点开有内容', boundary: '不改结构', budget: '10 分钟' },
    },
  })
  const llm = {
    async *stream() {
      yield { type: 'text-delta', text: output }
    },
  }
  const ctx = {
    get(name) {
      if (name === 'llm') return llm
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) }
      return undefined
    },
  }
  const parsed = await compileConversation({
    ctx,
    engine: null,
    config: {},
    warn: () => {},
    utterances: [{ id: 'U-1', role: 'user', text: '那就试试。' }],
    contextText: '',
    facts: [],
    loops: [],
    intents: [{ branch: 'B-1', label: '小样', summary: '值得试', agreed: true }],
  })
  assert.equal(parsed.trial.branch, 'B-1')
  assert.equal(parsed.trial.verdict, 'try')
  assert.deepEqual(parsed.trial.refs, ['U-1'])
})


test('对话编译：Ink 只读核验必须有活跃分支、引用和一份材料', () => {
  const branches = [{ branch: 'B-1', label: '样张' }]
  const parsed = parseConversationOutput(
    JSON.stringify({
      claims: [],
      loops: [],
      inspection: {
        branch: 'B-1',
        reason: '现有样张能直接回答分界问题',
        refs: ['U-1'],
        materials: ['.dsh/tmp/relisten-replay-probe/index.html'],
        contract: {
          goal: '核对分界',
          deliverables: '一句结论',
          acceptance: '能引用样张',
          acceptanceSample: '8.4 秒后回 3.2',
          boundary: '只读',
          budget: '一分钟',
        },
      },
    }),
    UTT,
    [],
    branches,
  )
  assert.equal(parsed.inspection.branch, 'B-1')
  assert.deepEqual(parsed.inspection.materials, ['.dsh/tmp/relisten-replay-probe/index.html'])

  const noMaterial = parseConversationOutput(
    JSON.stringify({ claims: [], loops: [], inspection: { branch: 'B-1', refs: ['U-1'], contract: { goal: 'x' } } }),
    UTT,
    [],
    branches,
  )
  assert.equal(noMaterial, null)
})


test('对话编译：workBranch 需要明确来源与目标，普通候选不冒充分支', () => {
  const parsed = parseConversationOutput(
    JSON.stringify({
      claims: [],
      loops: [],
      workBranch: {
        label: '多稿切换是否混淆',
        summary: '多篇草稿来回切换时恢复点会不会串',
        premise: '用户在讨论多稿切换',
        quotes: ['多篇草稿切换也许值得以后单独看看'],
        refs: ['U-1'],
      },
    }),
    UTT,
  )
  assert.equal(parsed.workBranch.label, '多稿切换是否混淆')
  assert.deepEqual(parsed.workBranch.refs, ['U-1'])
  const missingRefs = parseConversationOutput(
    JSON.stringify({ claims: [], loops: [], workBranch: { label: '空想法', quotes: [] } }),
    UTT,
  )
  assert.equal(missingRefs, null)
})

test('MIO-54：缺省状态按待确认，不因中英文语气差异被升格为已定', () => {
  const parsed = parseConversationOutput(
    JSON.stringify({
      claims: [
        { claim: 'We might go with the inbox approach', refs: ['U-1'] },
        { claim: '用户明确拍板走收件箱', refs: ['U-1'], status: 'decided' },
      ],
    }),
    UTT,
  )
  assert.deepEqual(parsed.claims.map((entry) => entry.status), ['suggestion', 'decided'])
  const chinese = parseConversationOutput(
    JSON.stringify({ claims: [{ claim: '也许走收件箱方案', refs: ['U-1'] }] }),
    UTT,
  )
  assert.equal(chinese.claims[0].status, 'suggestion')
  const misspelled = parseConversationOutput(
    JSON.stringify({ claims: [{ claim: '状态拼错了也保持待确认', refs: ['U-1'], status: 'DECIDED' }] }),
    UTT,
  )
  assert.equal(misspelled.claims[0].status, 'suggestion')
})

test('MIO-54：待确认结论进 pending 开环，不落事实卡；明确决定才落账', async () => {
  const parsed = parseConversationOutput(
    JSON.stringify({
      claims: [
        { claim: 'We might go with the inbox approach', refs: ['U-1'] },
        { claim: '用户拍板走收件箱方案', refs: ['U-1'], status: 'decided' },
      ],
    }),
    UTT,
  )
  assert.equal(parsed.claims[0].status, 'suggestion')
  assert.equal(parsed.claims[1].status, 'decided')
})

test('正常的空整理只调用一次，语法错误才重试', async () => {
  for (const first of ['{"claims":[],"loops":[],"closedLoops":[]}', 'invalid']) {
    let count = 0
    const skipped = []
    const llm = { async *stream() {
      count++
      yield { type: 'text-delta', text: count === 1 ? first : '{"claims":[],"loops":[]}' }
    } }
    const ctx = { get: key => key === 'llm' ? llm : { currentSelection: () => ({ provider: 'p', model: 'm' }) } }
    const result = await compileConversation({
      ctx, config: {}, engine: null, utterances: UTT, contextText: '', facts: [], loops: [],
      intents: [], onSkip: reason => skipped.push(reason),
    })
    assert.equal(result, null)
    assert.deepEqual(skipped, [])
    assert.equal(count, first === 'invalid' ? 2 : 1)
  }
})
