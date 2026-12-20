/**
 * Ink 向 Mind 的实际交付策略（确定性、无模型调用）。
 *
 *  - 「求值」不等于「送达」：只有宿主真实落地的 L3 区块里包含的完整判断行才可确认；
 *  - 普通后台结果只在当前/最近明确话题相关、明确问进度或明确点名时注入 L3；
 *    历史失败/取消不再让整条分支永久绕过话题过滤；真正阻塞项始终保留。
 */

import { tokens } from './cases.js'

const STOP_TOKENS = new Set([
  '我们', '你们', '他们', '这个', '那个', '这些', '那些', '这样', '那样',
  '一个', '一下', '一些', '一点', '还是', '然后', '因为', '所以', '但是', '不过',
  '如果', '已经', '可以', '没有', '不是', '就是', '其实', '可能', '应该', '需要',
  '知道', '觉得', '看看', '说说', '聊聊', '继续', '接着', '刚才', '之前', '上次',
  '现在', '今天', '明天', '时间', '东西', '事情', '问题', '情况', '关于', '有关',
  '怎么', '什么', '如何', '为何', '哪里', '哪个', '是不是', '能不能', '要不要',
  '先聊', '聊点', '别的', '另外', '对了', '好吧', '好的', '嗯嗯', '怎么样',
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'have', 'what', 'about',
])

const PROGRESS_QUERY = /(?:进度|进展|\bstatus\b|\bprogress\b|有结果|结果出来|结果呢|结论呢|研究结果|查到|查得(?:怎么样|如何|怎样)?|查出|核验(?:得|的)?(?:怎么样|如何|怎样|结果|有结果)|完成了吗|做完了吗|好了没|搞定了吗|还在(?:查|跑|做|研究)吗|(?:那个|之前|上次|刚才|后台|任务|研究|核验).{0,16}(?:怎么样|如何|怎样|进度|进展|结果|完成|好了|还在))/iu

const EXPLICIT_SWITCH = /(?:先聊点别的|聊点别的|换个话题|换话题|说点别的|不谈这个|别聊这个|先不(?:说|谈|聊)|插一句|换个事|先放一放|说回别的)/u

const CONTINUATION = /(?:别切走|别切|别走|先别走|先别切|继续(?:聊|说|做|看|吧|来)?|接着(?:聊|说|做|看|来|吧)?|说下去|聊下去|刚才(?:说|聊|提)的|前面(?:说|聊|提)的|回到(?:刚才|之前|原来|原话题)|按(?:这个|刚才|之前)|就(?:按|照)(?:这个|这样)|还是(?:聊|说)(?:这个|刚才)|保持(?:这个|原话题))/u

const KEEP_THREAD = /(?:别切走|别切|别走|先别走|先别切|别动手?|保持(?:这个|原话题)|还是(?:聊|说)(?:这个|刚才)|回到(?:刚才|之前|原来|原话题)|说下去|聊下去)/u

const ACK_WORD = '(?:嗯|哦|噢|对|是的?|好的?|可以|行吧?|确实|没错|ok|okay|了解|明白|收到|继续|接着|然后|还有|开始|来吧|吧|呢)'
const SHORT_ACK = new RegExp(`^(?:${ACK_WORD}[\\s，,。！!、；;]*)+$`, 'iu')

const RISK_REASON = /(?:failed|timeout|stalled|late-result|replace-failed|undelivered|no-citation|operator:canceled|compile:operator-failed|失败|超时|未回流|未启动|取消|停住|卡住|停滞|超预算|晚到|未完成|没成功)/iu

const RISK_TEXT = /(?:失败|超时|未回流|未启动|取消|停住|卡住|停滞|超预算|晚到|未完成|没成功|异常|error|failed|timeout|stalled|canceled)/iu

function asMap(value, key = 'id') {
  if (value instanceof Map) return value
  const map = new Map()
  for (const entry of Array.isArray(value) ? value : []) {
    const id = entry?.[key] ?? entry?.id
    if (id !== undefined && id !== null) map.set(id, entry)
  }
  return map
}

function asArray(value) {
  if (value instanceof Map) return [...value.values()]
  return Array.isArray(value) ? value : []
}

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function refSeq(ref) {
  if (typeof ref !== 'string') return null
  const match = /^U-(\d+)$/u.exec(ref.trim())
  return match === null ? null : Number(match[1])
}

function contentTokens(text) {
  const out = new Set()
  for (const token of tokens(text)) {
    if (token.length >= 2 && !STOP_TOKENS.has(token)) out.add(token)
  }
  return out
}

function matchesTopic(text, parts) {
  const query = contentTokens(text)
  if (query.size === 0) return false
  const topic = contentTokens((Array.isArray(parts) ? parts : [parts]).map(cleanText).filter(Boolean).join(' '))
  if (topic.size === 0) return false
  let shared = 0
  for (const token of query) if (topic.has(token)) shared += 1
  return shared > 0 && shared / query.size >= 0.3
}

function mentionsIdentifier(text, identifiers) {
  const value = String(text ?? '').toLowerCase()
  for (const identifier of identifiers) {
    if (typeof identifier !== 'string' || identifier.length < 2) continue
    const needle = identifier.toLowerCase()
    const index = value.indexOf(needle)
    if (index < 0) continue
    const before = index === 0 ? '' : value[index - 1]
    const after = value[index + needle.length] ?? ''
    if (!/[a-z0-9]/i.test(before) && !/[a-z0-9]/i.test(after)) return true
  }
  return false
}

function isProgressQuery(text) {
  return PROGRESS_QUERY.test(String(text ?? ''))
}

function isExplicitSwitch(text) {
  return EXPLICIT_SWITCH.test(String(text ?? ''))
}

function isPureContinuation(text) {
  const value = cleanText(text)
  if (value === '') return true
  if (value.length <= 64 && SHORT_ACK.test(value)) return true
  if (!CONTINUATION.test(value)) return false
  const stripped = value.replace(new RegExp(CONTINUATION.source, 'gu'), '')
  return contentTokens(stripped).size === 0
}

/** 一条判断的身份：branch+revision 之外还要钉住具体这一份结果，防止旧回执/并发改口误配。 */
export function judgmentKey(judgment) {
  if (judgment === null || judgment === undefined || typeof judgment !== 'object') return ''
  return JSON.stringify([
    judgment.revision ?? null,
    judgment.at ?? null,
    judgment.prior ?? '',
    judgment.evidence ?? '',
    judgment.change ?? '',
    judgment.unknown ?? '',
    judgment.verdict ?? '',
    Array.isArray(judgment.refs) ? judgment.refs : [],
  ])
}

/** 解析宿主 runtime-context user/message 是否携带 miopiik:l3 区块。 */
export function readRuntimeContextL3(event) {
  if (event?.type !== 'user/message') return null
  const source = event.data?.source
  if (source?.kind !== 'runtime-context') return null
  const sections = Array.isArray(source.sections) ? source.sections : []
  const section = sections.find((entry) => entry?.name === 'miopiik:l3')
  const seq = event.seq ?? event.data?.seq ?? null
  if (section === undefined || typeof section?.text !== 'string') return { present: false, text: null, seq }
  return { present: true, text: section.text, seq }
}

/**
 * 在真正落地的 L3 原文里找可自动确认的那一项。
 * 传入 evaluated/version 时要求求值文本与版本仍一致；receipts 也可直接传入（便于单测）。
 */
export function matchLandedJudgment({ text, receipts, evaluated = null, version = null, branches } = {}) {
  if (typeof text !== 'string' || text === '') return null
  if (evaluated !== null && evaluated !== undefined) {
    if (evaluated.text !== text) return null
    if (version !== null && (evaluated.version ?? 0) !== (version ?? 0)) return null
  }
  const list = Array.isArray(receipts) ? receipts : Array.isArray(evaluated?.judgmentReceipts) ? evaluated.judgmentReceipts : []
  const branchMap = asMap(branches)
  const lines = new Set(text.split('\n'))
  for (const receipt of list) {
    if (receipt === null || receipt === undefined) continue
    const line = cleanText(receipt.line)
    if (line === '' || receipt.truncated === true || !lines.has(line)) continue
    const branch = branchMap.get(receipt.branchId)
    if (branch === undefined || branch.status !== 'open') continue
    const inquiry = branch.inquiry
    const judgment = branch.judgment
    if (inquiry === null || inquiry === undefined || judgment === null || judgment === undefined) continue
    if (judgment.acknowledged === true || judgment.revision !== inquiry.revision) continue
    if (judgment.revision !== receipt.revision || judgmentKey(judgment) !== receipt.judgmentKey) continue
    return { branchId: branch.id, revision: receipt.revision, judgmentKey: receipt.judgmentKey }
  }
  return null
}

/** 自动确认前在写队列里复核：分支仍开、仍是同一修订与同一份未确认判断。 */
export function judgmentMatchesExpected(branch, expected) {
  if (branch === undefined || branch === null || branch.status !== 'open') return false
  const inquiry = branch.inquiry
  const judgment = branch.judgment
  if (inquiry === null || inquiry === undefined || judgment === null || judgment === undefined) return false
  if (judgment.acknowledged === true || judgment.revision !== inquiry.revision) return false
  return Number.isInteger(expected?.revision) &&
    judgment.revision === expected.revision &&
    typeof expected?.judgmentKey === 'string' &&
    judgmentKey(judgment) === expected.judgmentKey
}

function branchContext(branch, jobMap) {
  if (branch === null || branch === undefined) return null
  const inquiry = branch.inquiry ?? null
  const judgment = branch.judgment ?? null
  const jobs = (Array.isArray(branch.jobs) ? branch.jobs : []).map((id) => jobMap.get(id)).filter(Boolean)
  const refs = [
    ...(Array.isArray(branch.sourceRefs) ? branch.sourceRefs : []),
    ...(Array.isArray(inquiry?.refs) ? inquiry.refs : []),
    ...(Array.isArray(judgment?.refs) ? judgment.refs : []),
  ]
  const parts = [
    branch.label,
    branch.summary,
    branch.context?.premise,
    ...(Array.isArray(branch.context?.quotes) ? branch.context.quotes : []),
    inquiry?.question,
    inquiry?.decisionImpact,
    inquiry?.scope,
    inquiry?.stopWhen,
    judgment?.prior,
    judgment?.evidence,
    judgment?.change,
    judgment?.unknown,
  ]
  const jobIds = Array.isArray(branch.jobs) ? branch.jobs : []
  for (const job of jobs) {
    parts.push(job.label, job.contract?.goal, job.contract?.deliverables, job.contract?.acceptance)
  }
  return {
    parts,
    anchors: {
      refs,
      quotes: Array.isArray(branch.context?.quotes) ? branch.context.quotes : [],
      forkedAtSeq: branch.forkedAtSeq ?? null,
    },
    identifiers: [branch.id, ...jobIds, ...refs],
  }
}

function branchForLoop(loop, jobMap, branchMap) {
  if (loop === null || loop === undefined) return null
  const pointer = typeof loop.pointer === 'string' ? loop.pointer : ''
  if (pointer.startsWith('B-')) return branchMap.get(pointer) ?? null
  if (pointer.startsWith('J-')) {
    const job = jobMap.get(pointer)
    if (job?.branchId) return branchMap.get(job.branchId) ?? null
  }
  return null
}

export function createDeliveryPolicy({
  observations = [],
  branches = new Map(),
  loops = new Map(),
  jobs = new Map(),
  notes = [],
} = {}) {
  const branchMap = asMap(branches)
  const loopMap = asMap(loops)
  const jobMap = asMap(jobs)
  const noteById = new Map(asArray(notes).map((note) => [note.id, note]))
  const allObservations = Array.isArray(observations) ? observations : []
  const users = allObservations.filter((entry) => entry?.kind === 'user')
  const latest = users[users.length - 1] ?? null
  const latestText = cleanText(latest?.text)
  const userSeqSet = new Set(
    users
      .map((entry) => Number(entry?.seq))
      .filter((seq) => Number.isFinite(seq)),
  )
  const latestPure = latest === null ? true : isPureContinuation(latestText)
  let fallbackTopic = null
  if (latest !== null && (latestPure || KEEP_THREAD.test(latestText))) {
    for (let index = users.length - 2; index >= 0; index -= 1) {
      if (!isPureContinuation(cleanText(users[index]?.text))) {
        fallbackTopic = users[index]
        break
      }
    }
  }
  const topicUsers = []
  if (latest !== null && !latestPure) topicUsers.push(latest)
  if (fallbackTopic !== null && !topicUsers.includes(fallbackTopic)) topicUsers.push(fallbackTopic)
  if (topicUsers.length === 0 && latest !== null) topicUsers.push(latest)
  const topicTexts = topicUsers.map((entry) => cleanText(entry?.text)).filter(Boolean)
  const anchorSeqs = new Set(
    topicUsers
      .map((entry) => Number(entry?.seq))
      .filter((seq) => Number.isFinite(seq) && userSeqSet.has(seq)),
  )

  function anchored({ refs = [], quotes = [], forkedAtSeq = null } = {}) {
    for (const ref of refs) {
      const seq = refSeq(ref)
      if (seq !== null && anchorSeqs.has(seq)) return true
    }
    if (quotes.length > 0) {
      for (const quote of quotes) {
        const value = cleanText(quote)
        if (value !== '' && topicTexts.includes(value)) return true
      }
    }
    return Number.isFinite(forkedAtSeq) && anchorSeqs.has(forkedAtSeq)
  }

  function visible({ textParts, anchors, identifiers, risk = false }) {
    if (risk) return true
    if (latest === null) return true
    if (anchors !== undefined && anchored(anchors)) return true
    if (identifiers !== undefined && mentionsIdentifier(latestText, identifiers)) return true
    if (isExplicitSwitch(latestText)) return false
    // 明说转回某个话题时，比较点名的对象，避免后面的泛问稀释匹配。
    const resumed = latestText.match(/^(?:说回|再谈|回到)([^，,。！？!?\n]{2,32})/u)?.[1]
    if (resumed) {
      if (matchesTopic(resumed, textParts)) return true
      // 用户常用项目名称接回话题，分支标签可能只剩局部问题。
      const sourceSeqs = new Set((anchors?.refs ?? []).map(refSeq))
      if (Number.isInteger(anchors?.forkedAtSeq)) sourceSeqs.add(anchors.forkedAtSeq)
      if (users.some(user => sourceSeqs.has(user.seq) && matchesTopic(resumed, [user.text]))) return true
    }
    if (isProgressQuery(latestText)) return true
    for (const text of topicTexts) {
      if (matchesTopic(text, textParts)) return true
    }
    return false
  }

  function visibleInboxItem(item) {
    if (item === null || item === undefined) return false
    if (item.blocking === true) return true
    const note = item.noteId === null || item.noteId === undefined ? null : noteById.get(item.noteId) ?? null
    const why = cleanText(note?.why)
    const risk = RISK_REASON.test(why) || RISK_TEXT.test(cleanText(item.claim)) || note?.kind === 'fold'
    const loop = item.loopId === null || item.loopId === undefined ? null : loopMap.get(item.loopId) ?? null
    let branch = item.branchId === null || item.branchId === undefined ? null : branchMap.get(item.branchId) ?? null
    if (branch === null && loop !== null) branch = branchForLoop(loop, jobMap, branchMap)
    const ctx = branchContext(branch, jobMap)
    const refs = Array.isArray(note?.refs) ? note.refs : []
    let job = null
    for (const ref of refs) {
      if (typeof ref === 'string' && ref.startsWith('J-')) job = jobMap.get(ref) ?? job
    }
    if (job === null && typeof loop?.pointer === 'string' && loop.pointer.startsWith('J-')) {
      job = jobMap.get(loop.pointer) ?? null
    }
    return visible({
      textParts: [
        item.claim,
        item.question,
        note?.claim,
        note?.question,
        loop?.text,
        loop?.closureCondition,
        job?.label,
        job?.contract?.goal,
        job?.contract?.deliverables,
        ...(ctx?.parts ?? []),
      ],
      anchors: {
        refs: [
          ...refs,
          ...(ctx?.anchors.refs ?? []),
          ...(typeof loop?.pointer === 'string' ? [loop.pointer] : []),
        ],
        quotes: ctx?.anchors.quotes ?? [],
        forkedAtSeq: ctx?.anchors.forkedAtSeq ?? null,
      },
      identifiers: [item.id, note?.id, item.branchId, item.loopId, ...refs, ...(ctx?.identifiers ?? [])],
      risk,
    })
  }

  function visibleBranch(branch) {
    const ctx = branchContext(branch, jobMap)
    if (ctx === null) return false
    return visible({ textParts: ctx.parts, anchors: ctx.anchors, identifiers: ctx.identifiers })
  }

  function visibleLoop(loop) {
    if (loop === null || loop === undefined) return false
    const branch = branchForLoop(loop, jobMap, branchMap)
    const ctx = branchContext(branch, jobMap)
    const job = typeof loop.pointer === 'string' && loop.pointer.startsWith('J-')
      ? jobMap.get(loop.pointer) ?? null
      : null
    return visible({
      textParts: [loop.text, loop.closureCondition, job?.label, job?.contract?.goal, ...(ctx?.parts ?? [])],
      anchors: {
        refs: [...(typeof loop.pointer === 'string' ? [loop.pointer] : []), ...(ctx?.anchors.refs ?? [])],
        quotes: ctx?.anchors.quotes ?? [],
        forkedAtSeq: ctx?.anchors.forkedAtSeq ?? null,
      },
      identifiers: [loop.id, loop.pointer, ...(ctx?.identifiers ?? [])],
    })
  }

  function visibleAction(entry) {
    if (entry === null || entry === undefined) return false
    const refs = Array.isArray(entry.refs) ? entry.refs : []
    const branchRef = refs.find((ref) => typeof ref === 'string' && ref.startsWith('B-'))
    const loopRef = refs.find((ref) => typeof ref === 'string' && ref.startsWith('L-'))
    const jobRef = refs.find((ref) => typeof ref === 'string' && ref.startsWith('J-'))
    const branch = branchRef === undefined ? null : branchMap.get(branchRef) ?? null
    const loop = loopRef === undefined ? null : loopMap.get(loopRef) ?? null
    const job = jobRef === undefined ? null : jobMap.get(jobRef) ?? null
    const ctx = branchContext(branch, jobMap)
    return visible({
      textParts: [
        entry.text,
        loop?.text,
        job?.label,
        job?.contract?.goal,
        ...(ctx?.parts ?? []),
      ],
      anchors: {
        refs: [...refs, ...(ctx?.anchors.refs ?? [])],
        quotes: ctx?.anchors.quotes ?? [],
        forkedAtSeq: ctx?.anchors.forkedAtSeq ?? null,
      },
      identifiers: [entry.target, ...refs, ...(ctx?.identifiers ?? [])],
    })
  }

  return {
    visibleInboxItem,
    visibleInquiry: visibleBranch,
    visibleBranch,
    visibleLoop,
    visibleAction,
  }
}
