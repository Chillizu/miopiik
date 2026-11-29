import test from 'node:test'
import assert from 'node:assert/strict'

import { compileResult, fallbackPreview, parseCompileOutput } from '../host/compile.js'
import { tierOf } from '../host/inbox.js'

test('编译输出：容忍代码围栏与前后废话', () => {
  const parsed = parseCompileOutput('好的，结果如下：\n```json\n{"kind":"preview","claim":"竞品定位与假设相反","question":"要不要改定位？","conf":"high","detail":"3 家中 2 家提了 X"}\n```\n以上。')
  assert.deepEqual(parsed, {
    kind: 'preview',
    claim: '竞品定位与假设相反',
    question: '要不要改定位？',
    conf: 'high',
    detail: '3 家中 2 家提了 X',
    contradicts: false,
    contradictStatement: '',
    contradictsUtterance: '',
  })
})

test('编译输出：absorb 可以没有问题', () => {
  const parsed = parseCompileOutput('{"kind":"absorb","claim":"结果与当前方向无关","conf":"low"}')
  assert.equal(parsed.kind, 'absorb')
  assert.equal(parsed.question, null)
})

test('编译输出：能标出与 Mind 旧话矛盾的报告，并指认是哪一句（U-n）', () => {
  const parsed = parseCompileOutput(
    '{"kind":"preview","claim":"竞品其实是防御定价","question":"要不要纠正？","conf":"mid","contradicts":true,"contradictStatement":"竞品都在打价格战","contradictsUtterance":"U-12"}',
  )
  assert.equal(parsed.contradicts, true)
  assert.equal(parsed.contradictStatement, '竞品都在打价格战')
  assert.equal(parsed.contradictsUtterance, 'U-12')
})

test('编译输出不合法时返回 null，绝不猜', () => {
  assert.equal(parseCompileOutput('没有 JSON'), null)
  assert.equal(parseCompileOutput('{"kind":"unknown","claim":"x"}'), null)
  assert.equal(parseCompileOutput('{"kind":"preview","claim":""}'), null)
  assert.equal(parseCompileOutput('{"kind":"absorb"}'), null)
})

test('降级预览：带原文指针与开环指针，让 Mind 自己判断', () => {
  const note = fallbackPreview({ id: 'J-3', loopId: 'L-7' }, 'O-J-3 结束了但编译失败', '要不要看原始结果？')
  assert.equal(note.kind, 'preview')
  assert.deepEqual(note.refs, ['J-3'])
  assert.deepEqual(note.loops, ['L-7'])
  assert.equal(note.conf, 'low')
})

test('分支上的任务：降级预览带分支指针（落在 T1，而不是掉进 T3）', () => {
  const note = fallbackPreview(
    { id: 'J-6', loopId: 'L-10', branchId: 'B-2', contract: { goal: '复述分支前提' } },
    '「复述分支前提」有结果了',
    '要不要看原始结果？',
    '报告正文',
  )
  assert.equal(note.branch, 'B-2')
  const item = { blocking: false, loopId: null, branchId: 'B-2', newConclusion: false, epoch: 0, createdAt: 1 }
  assert.equal(tierOf(item, { currentEpoch: 0, activeLoopIds: new Set() }), 1)
})

test('成功编译保留任务分支，只有能核对的旧话才进纠错预览', async () => {
  const statementFromLedger = '加一个统一叫书签的入口。'
  let statement = statementFromLedger
  const llm = {
    async *stream() {
      yield { type: 'text-delta', text: JSON.stringify({
        kind: 'absorb', claim: '两种书签用途不同', contradicts: true,
        contradictStatement: statement, contradictsUtterance: 'U-12',
      }) }
    },
  }
  const input = {
    ctx: { get: (name) => (name === 'llm' ? llm : undefined) },
    engine: { relevantUtterances: () => [{ id: 'U-12', text: statementFromLedger }] },
    job: { id: 'J-9', loopId: 'L-9', branchId: 'B-2', label: '检查书签的两种用途' },
    resultText: '稍后再读是列表状态，书签是正文位置。',
    config: { inkModel: { provider: 'p', model: 'm' } },
  }
  const correction = await compileResult(input)
  assert.equal(correction.kind, 'preview')
  assert.equal(correction.branch, 'B-2')
  assert.deepEqual(correction.refs, ['J-9', 'U-12'])
  assert.deepEqual(correction.contradiction, { utteranceId: 'U-12', statement })

  statement = '账本没有这句话。'
  const unverified = await compileResult(input)
  assert.equal(unverified.kind, 'absorb')
  assert.equal(unverified.branch, 'B-2')
  assert.deepEqual(unverified.refs, ['J-9'])
})

test('编译失败可审计：降级时 why 里写明失败原因，不静默', async () => {
  const llm = {
    async *stream() {
      yield { type: 'text-delta', text: '这不是 JSON，只是一段解说' }
    },
  }
  const ctx = { get: (name) => (name === 'llm' ? llm : undefined) }
  const engine = { recentUtterances: () => [] }
  const job = { id: 'J-9', loopId: 'L-9', branchId: null, contract: { goal: '复述前提' } }
  const note = await compileResult({
    ctx,
    engine,
    job,
    resultText: '报告正文……',
    config: { inkModel: { provider: 'p', model: 'm' } },
    warn: () => {},
  })
  assert.equal(note.kind, 'preview')
  assert.match(note.why, /compile:fallback \(parse\(len=\d+\):/)
  assert.match(note.claim, /复述前提/)
})
