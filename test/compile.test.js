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

test('Ink 自己把核验结果写成研究判断，无需 Mind 回来补写', async () => {
  let prompt = ''
  const llm = {
    stream(options) {
      prompt = options.messages[0].content[0].text
      return (async function* stream() {
        yield {
          type: 'text-delta',
          text: JSON.stringify({
            kind: 'preview',
            claim: '现实现没有主动唤回路径',
            question: '还要继续核对宿主调度吗？',
            conf: 'high',
            judgment: {
              prior: '后台可能自动醒来',
              evidence: 'engine 只定义了 idleSignal，没有启动它的调用',
              change: '先不收紧主动触达',
              unknown: '宿主侧的定时调用尚未查',
              verdict: 'refuted',
              refs: ['U-1'],
            },
          }),
        }
      })()
    },
  }
  const branch = {
    inquiry: { question: '会不会在用户沉默时主动唤回', decisionImpact: '决定是否收紧体验', revision: 2 },
    inspection: { inquiryRevision: 2 },
  }
  const engine = {
    sessionId: 'session-1',
    state: { branches: new Map([['B-1', branch]]) },
    recentUtterances: () => [{ id: 'U-1', text: '后台会不会主动找我？' }],
  }
  const note = await compileResult({
    ctx: { get: (name) => (name === 'llm' ? llm : undefined) },
    engine,
    job: {
      id: 'J-1',
      loopId: 'L-1',
      branchId: 'B-1',
      mode: 'inspection',
      state: 'done',
      stopReason: 'completed',
      contract: { goal: '只读核验主动唤回', deliverables: '证据', acceptance: '有出处', acceptanceSample: '位置', boundary: '只读', budget: '一次' },
    },
    resultText: 'engine 中只有 idleSignal 定义，没有调用。',
    config: { inkModel: { provider: 'p', model: 'm' } },
    warn: () => {},
  })
  assert.match(prompt, /Active research question/u)
  assert.equal(note.inquiryJudgment.revision, 2)
  assert.equal(note.inquiryJudgment.branch, 'B-1')
  assert.equal(note.inquiryJudgment.verdict, 'refuted')
  assert.equal(note.inquiryJudgment.evidence, 'engine 只定义了 idleSignal，没有启动它的调用')
  assert.equal(note.inquiryJudgment.unknown, '宿主侧的定时调用尚未查')
})

test('MIO-63：失败任务带完整契约进入编译，绝不被当作完成或无事可说', async () => {
  let prompt = ''
  const llm = {
    stream(options) {
      prompt = options.messages[0].content[0].text
      return (async function* stream() {
        yield {
          type: 'text-delta',
          text: JSON.stringify({ kind: 'absorb', claim: '看起来做完了', conf: 'high' }),
        }
      })()
    },
  }
  const job = {
    id: 'J-7',
    loopId: 'L-3',
    branchId: 'B-1',
    state: 'failed',
    stopReason: 'max-turns',
    diagnostic: '模型在第二十轮停了',
    contract: {
      goal: '完整目标不能只看四十字标签',
      deliverables: '交付 A 与 B',
      acceptance: 'A 能跑通且 B 有样例',
      acceptanceSample: '样例：A 返回 200',
      boundary: '不要改旧接口',
      budget: '10 分钟',
    },
  }
  const note = await compileResult({
    ctx: { get: (name) => (name === 'llm' ? llm : undefined) },
    engine: {},
    job,
    resultText: '做到一半：A 已通，B 还没接。',
    config: { inkModel: { provider: 'p', model: 'm' } },
  })
  assert.equal(note.kind, 'preview', '失败任务不能静默 absorb')
  assert.equal(note.why, 'compile:operator-failed')
  assert.match(note.claim, /未完成/)
  assert.match(note.detail, /max-turns/)
  assert.match(note.detail, /模型在第二十轮停了/)
  assert.match(prompt, /验收样例.*A 返回 200/s)
  assert.match(prompt, /state: failed/)
  assert.match(prompt, /max-turns/)
  assert.match(prompt, /这个任务没有正常完成/)
})

test('MIO-63：absorb 也保留完整原始报告，摘要不是唯一记录', async () => {
  const raw = `第一段\n${'长'.repeat(20_000)}`
  const llm = {
    stream() {
      return (async function* stream() {
        yield { type: 'text-delta', text: JSON.stringify({ kind: 'absorb', claim: '与当前判断无关', conf: 'mid' }) }
      })()
    },
  }
  const note = await compileResult({
    ctx: { get: (name) => (name === 'llm' ? llm : undefined) },
    engine: {},
    job: { id: 'J-8', loopId: 'L-8', state: 'done', stopReason: 'completed', contract: { goal: '查一下' } },
    resultText: raw,
    config: { inkModel: { provider: 'p', model: 'm' } },
  })
  assert.equal(note.kind, 'absorb')
  assert.equal(note.jobId, 'J-8')
  assert.ok(note.detail.includes(raw), '完整报告必须可回查（不按 20k 截断）')
  assert.match(note.detail, /state: done（完成）/)
})

test('只读核验保留独立报告摘录，不用编译摘要把彼此独立的观察拼成一个键位', () => {
  const output = JSON.stringify({ kind: 'preview', claim: '需调整', judgment: {
    evidence: '短按月亮键静音', change: '改说明', unknown: '键位未指明',
  } })
  const compile = report => parseCompileOutput(output, {
    job: { id: 'J-1', branchId: 'B-1' }, inquiry: { revision: 1 }, report,
  }).judgment
  const judgment = compile('出处第1行\n摘录：短按静音十分钟。\n- 摘录：月亮键只改变灯光。')
  assert.equal(judgment.evidence, '报告摘录 ["短按静音十分钟。","月亮键只改变灯光。"]')
  assert.equal(judgment.unknown, '键位未指明')
  assert.deepEqual(judgment.refs, ['J-1'])
  assert.equal(compile('报告内提到摘录：此处无独立摘录').evidence, '短按月亮键静音')
  assert.doesNotMatch(compile('摘录：' + '待确认'.repeat(90)).evidence, /待确认/)
})
