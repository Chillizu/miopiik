/**
 * 对话决定的来源校验、去重与取代结算。
 *
 * 自动编译只是模型给的提案：模型自报 status=decided 不是用户授权。
 * 这里只认 state.observations 里真实存在的 user/assistant 原话：
 *  - 用户决定/约束必须有真实的 user 观察作依据；
 *  - 助手观察可以作为证据留痕，但不能冒充用户确认或取代已有约束；
 *  - 取代必须由比旧依据更新的真实用户原话发起，且不能跨会话/改共享事实；
 *  - 先验证与去重，再由 addFact 在同一个写队列里写出一条可重放记录。
 *
 * Engine 只在写队列内调 settleConversationClaims；这里的校验读的是队列内的最新事实，
 * 并发编译晚到时会看到已经落账的后继并据此拒绝或沿后继继续。
 */

export const FACT_ID_RE = /^F-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/u
const REF_RE = /^U-(\d+)$/u
export const DUPLICATE_THRESHOLD = 0.6

// 保守否决文本：只用来拒绝明显不是用户明确决定的话，绝不反过来用关键词授予授权。
// 疑问句、未决定/含糊、转述他人、疲惫放手都不足以成为用户决定或取代依据。
const QUESTION_RE = /[?？]|(?:要不要|是不是|能不能|可不可以|会不会|该不该|行不行|好不好|有没有可能|是否)|(?:吗|呢)(?=[。.!！~～\s，,；;]|$)/u
const UNDECIDED_RE = /(?:还没|尚未|没有|没)(?:决定|定下来|定|想好|确定|拿定|想清楚)|(?:没想好|未想好|拿不准|不确定|说不准|不好说|不知道|不清楚|没主意)|(?:再说吧|再想想|再考虑|考虑一下|看看再说|回头再说|以后再说|暂缓|待定|先不决定|先别定|先别决定|先放一放)|(?:也许|或许|兴许|说不定|不一定|大概吧|可能吧)|(?:倾向|偏向)(?:于)?/u
const REPORTED_RE = /(?:他|她|他们|她们|有人|别人|对方|同事|老板|客户|助手|模型|AI|ink|Ink|你)(?:说(?!错|得)|讲|提到|表示|建议|认为|觉得|希望|要求)|(?:据说|听说|转述|转告|传达|原话是|引述)/u
const FATIGUE_RE = /(?:太|有点|好|真|挺|有些)累|累(?:了|死|坏)|转不动了|不想(?:一项项|一个个|再)?选|(?:你|您)自己(?:决定|定|看着办|做主)|疲惫|没力气|没精力|撑不住|熬不住|不想(?:管|想|讨论|决定|操心|聊)|懒得(?:管|想|决定)|别问我|不管了|(?:你|您)(?:看着办|看着处理|拿主意|来做主|做主|来决定|决定吧|定吧)|交给(?:你|您)|(?:随你|随便你|随便吧)|看着办|(?:先这样吧|不聊了|先睡了|我要睡了)|(?:你|您)?放手(?:吧|了|去)|(?:都行|都可以|无所谓|随便)(?=[。.!！~～\s]|$)/u

/** 判断一段用户原话是否像明确决定；只做保守拒绝，返回 ok=false 时不能当作用户决定。 */
export function assessDecisionBasisText(text) {
  const raw = typeof text === 'string' ? text.trim() : ''
  if (raw === '') return { ok: false, reason: 'empty' }
  if (QUESTION_RE.test(raw)) return { ok: false, reason: 'question' }
  if (REPORTED_RE.test(raw)) return { ok: false, reason: 'reported' }
  if (FATIGUE_RE.test(raw)) return { ok: false, reason: 'fatigue-handoff' }
  if (UNDECIDED_RE.test(raw)) return { ok: false, reason: 'undecided' }
  return { ok: true, reason: '' }
}

// 只有整条消息都是疲惫或交托的短句才抑制额外派活。只要夹有具体任务，仍照常处理。
export function isPlainHandoff(text) {
  const parts = String(text ?? '').split(/[，,。！!；;\n]/u).map(s => s.trim()).filter(Boolean)
  return parts.length > 0 && FATIGUE_RE.test(text) && parts.every(part =>
    /^(?:唉|哎|嗯|好|好的|算了|(?:我|今天|现在|已经)*(?:有点|有些|好|太|真|挺)?累了?|我?不想(?:一项项选|管这些细节|再选)了?|(?:接下来|后面|其他的|剩下的?)?(?:都|就)*(?:交给你|你(?:自己)?(?:看着办|决定|来定|做主))(?:吧|了)?)$/u.test(part))
}

// 问句或放手不能抹掉同一条消息中独立的明确规则。拒绝截掉否定、范围或条件。
function explicitRule(text, claim) {
  if (REPORTED_RE.test(text) || UNDECIDED_RE.test(text)) return false
  const sentences = text.split(/[。！!；;\n]|(?<=[？?])/u)
  if (sentences.some(part => FATIGUE_RE.test(part) && !isPlainHandoff(part))) return false
  if (/[“”‘’「」『』"`]|如果|假如|假设|比如|举例|撤回|作废|先别定|算了/u.test(text)) return false
  // 只归一口头引子和改口动词，不能删掉「临时」「只」「不」等范围词。
  const normalize = value => value.trim().replace(/[。！!]$/u, '')
    .replace(/^(?:补一句|补充一下|(?:这件事)?我又想了一下)[，,：:]\s*/u, '')
    .replace(/我?改(?:成|为)/gu, '改为')
  const rule = normalize(String(claim ?? ''))
  return sentences.some(part => {
    const sentence = normalize(part)
    if (!assessDecisionBasisText(sentence).ok) return false
    const prefix = /^(?:我(?:定一条|决定|确定|确认)|定下|明确要求|更正|改成|改为)[：:，,\s]*/u
    const content = sentence.replace(prefix, '')
    if (content === sentence && !/(?:一律|必须|仅限|禁止|不许|不得|只读|只聊|不写|不改|不要|不联网|保留|改为)/u.test(sentence)) return false
    return rule !== '' && (sentence === rule || content === rule)
  })
}

/**
 * 宿主复核用户同意证据：只认「整句就是确认」或「明确的试做用语」。
 * 不从长句里抠单字「好/行/对」——「行业好复杂，只是随便聊聊」不是同意。
 * 同条消息可以先讨论再明确同意。问句不提供授权，拒绝或撤回整条优先。
 */
export function isTrialConsent(text) {
  const value = String(text ?? '').trim()
  if (value === '') return false
  // 「现有项目先别动」是范围限制，不是撤回这次试做；单独一句「先别动。」才是撤回。
  // 只剥「旧资源 / 既有项目」这类明确对象；不剥「这个小样 / 当前试做」。
  const scopedTarget = '(?:(?:现有|旧|原|其它|其他|别的)(?:项目|文件|目录|仓库|代码|小样|资源|版本|应用|工具))'
  const scopedBefore = new RegExp(`${scopedTarget}[^，,。！？!?；;\\n]{0,24}(?:先别|别动|不要|别改)[^，,。！？!?；;\\n]{0,8}`, 'gu')
  const scopedAfter = new RegExp(`(?:先别|别动|不要|别改)[^，,。！？!?；;\\n]{0,16}${scopedTarget}`, 'gu')
  // 引用占位，避免“好，‘试试’”删掉引文后只剩短确认。
  const unquoted = value.replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"|‘[^’]*’|`[^`]*`/gu, '…')
  const effective = unquoted.replace(scopedBefore, ' ').replace(scopedAfter, ' ')
  const cancel = /先别急|缓一缓|没(?:有)?让你|不是(?:现在|要|让)|先只(?:聊|讨论)|不行|(?<!可)不可以|等等|算了|不要了|不做了/u
  // 撤回试做与限制具体做法分开识别。例如「你不要读资料」仍允许授权 Operator 读。
  const stopTrial = /(?:别|(?<!要)不要|先不|暂时?不|不再|不能|不必|不用|不想|不)(?:试|跑|动手|动(?=[。！!，,\s]|$|这|当前|本|临时|现在)|开工|开始|启动|执行|派发|继续|做(?:这|个|一版|试做|[。！!，,]|$))/u
  if (cancel.test(effective) || stopTrial.test(effective)) return false
  // 整句短确认（必须整句，不能是长句里的一个字）。
  if (/^(行|可以|好|对|嗯|ok|okay)(呀|啊|吧)?[。！!，,\s]*$/iu.test(effective)) return true
  const sentences = effective.match(/[^。！？!?；;\n]+[。！？!?；;]?/gu) ?? []
  const tentative = /假如|假设|如果|讨论的是|举个例子|比如|我(?:想|要|先|来){0,3}自己(?:先|来)?(?:试|动手|做|跑)|我来(?:试|动手|做|跑)/u
  const directive = /(试试|试一试|试一下|试一版|可以试|做吧|开始做|动手|跑一版|开做|做个小样|(?:跑|做)一(?:个|次|版)[^，,。！？!?；;]{0,24}试做)/u
  return sentences.some((sentence) => assessDecisionBasisText(sentence).ok && !tentative.test(sentence) && directive.test(sentence))
}

/** 只有真人消息与助手最终消息能作为对话依据；tool/system/epoch 不行。 */
export function conversationObservations(observations) {
  return (Array.isArray(observations) ? observations : []).filter(
    (entry) =>
      entry !== null &&
      typeof entry === 'object' &&
      (entry.kind === 'user' || entry.kind === 'assistant') &&
      typeof entry.text === 'string' &&
      entry.text.trim() !== '',
  )
}

/**
 * 兼容旧测试/旧账本里完全没有对话观察的合成输入：此时没有可核验的 role/seq，
 * 不伪造用户确认，只让调用方按旧路径处理（不记录 decision/basis 元数据）。
 */
export function isLegacyObservationSet(observations) {
  return conversationObservations(observations).length === 0
}

/** 把 observations 索引成 U-n -> 可核验原话。 */
export function indexObservations(observations) {
  const byRef = new Map()
  for (const entry of conversationObservations(observations)) {
    const seq = Number(entry.seq)
    if (!Number.isInteger(seq) || seq <= 0) continue
    byRef.set(`U-${seq}`, {
      ref: `U-${seq}`,
      seq,
      role: entry.kind,
      text: entry.text,
      at: Number.isFinite(entry.at) ? entry.at : null,
      turn: Number.isFinite(entry.turn) ? entry.turn : null,
    })
  }
  return byRef
}

/** 解析 claim.refs；区分真实用户依据、助手转述与指认不到/非对话引用。 */
export function resolveClaimBasis(refs, observations) {
  const index = indexObservations(observations)
  const wanted = []
  for (const raw of Array.isArray(refs) ? refs : []) {
    const ref = String(raw ?? '').trim()
    if (ref !== '' && !wanted.includes(ref)) wanted.push(ref)
  }
  const resolved = []
  const unresolved = []
  for (const ref of wanted) {
    const found = index.get(ref)
    if (found === undefined) unresolved.push(ref)
    else resolved.push(found)
  }
  return {
    refs: wanted,
    resolved,
    unresolved,
    user: resolved.filter((entry) => entry.role === 'user'),
    assistant: resolved.filter((entry) => entry.role === 'assistant'),
  }
}

/**
 * 给一条已通过状态闸门（decided/constraint/evidence）的 claim 定性。
 *
 * classification.kind:
 *  - legacy：观测集为空，旧兼容路径，不写 decision/basis；
 *  - evidence：只能作为证据落账，没有用户决定、不能 supersede；
 *  - user-decision：确有真实 user 原话依据的决定/约束。
 */
export function classifyConversationClaim({ entry, observations, sessionId = null }) {
  const status = entry?.status
  if (!['decided', 'constraint', 'evidence'].includes(status)) {
    return { ok: false, reason: 'status-not-settled', kind: null, basis: [], decision: null }
  }
  if (isLegacyObservationSet(observations)) {
    return { ok: true, reason: '', kind: 'legacy', basis: [], decision: null }
  }
  const basis = resolveClaimBasis(entry?.refs, observations)
  if (basis.refs.length === 0) return { ok: false, reason: 'no-ref', kind: null, basis: [], decision: null }
  if (basis.unresolved.length > 0) {
    return { ok: false, reason: 'unresolved-ref', kind: null, basis: basis.resolved, decision: null }
  }
  if (status === 'evidence') {
    if (basis.resolved.length === 0) return { ok: false, reason: 'no-basis', kind: null, basis: [], decision: null }
    return { ok: true, reason: '', kind: 'evidence', basis: basis.resolved, decision: null }
  }
  if (basis.user.length === 0) {
    // 纯助手建议/转述不能因为模型写了 decided/constraint 就变成用户决定。
    return { ok: false, reason: 'no-user-basis', kind: 'assistant-only', basis: basis.resolved, decision: null }
  }
  const latestUser = basis.user.reduce((latest, current) => (current.seq > latest.seq ? current : latest))
  const assessment = assessDecisionBasisText(latestUser.text)
  if (!assessment.ok && !(['question', 'fatigue-handoff'].includes(assessment.reason) && explicitRule(latestUser.text, entry.claim))) {
    return {
      ok: false,
      reason: `ambiguous-basis:${assessment.reason}`,
      kind: 'ambiguous',
      basis: basis.resolved,
      decision: null,
    }
  }
  return {
    ok: true,
    reason: '',
    kind: 'user-decision',
    basis: basis.resolved,
    decision: {
      by: 'user',
      ref: latestUser.ref,
      seq: latestUser.seq,
      at: latestUser.at,
      turn: latestUser.turn,
      text: latestUser.text,
      scope: 'session',
      sessionId: typeof sessionId === 'string' && sessionId !== '' ? sessionId : null,
      supersedes: null,
    },
  }
}

/** 一张事实卡的原始依据序号：优先 decision.seq，其次 provenance 里的 U-n。 */
export function factBasisSeq(fact, observations = []) {
  let max = null
  const bump = (seq) => {
    if (Number.isInteger(seq) && seq > 0) max = max === null ? seq : Math.max(max, seq)
  }
  if (Number.isInteger(fact?.decision?.seq)) bump(fact.decision.seq)
  for (const ref of Array.isArray(fact?.provenance) ? fact.provenance : []) {
    const match = REF_RE.exec(String(ref ?? '').trim())
    if (match !== null) bump(Number(match[1]))
  }
  if (max !== null) return max
  const createdAt = Number(fact?.createdAt)
  if (!Number.isFinite(createdAt)) return null
  for (const entry of Array.isArray(observations) ? observations : []) {
    if (entry?.kind !== 'user') continue
    const seq = Number(entry.seq)
    if (!Number.isInteger(seq) || seq <= 0) continue
    const at = Number(entry.at)
    if (Number.isFinite(at) && at <= createdAt) bump(seq)
  }
  return max
}

function factList(facts) {
  return facts instanceof Map ? [...facts.values()] : Array.isArray(facts) ? facts : []
}

/** 从一张旧卡沿 decision.supersedes 走到末端后继；用于把真正更新的更正接到现有链上。 */
function successorLeaves(facts, targetId) {
  const children = new Map()
  for (const fact of factList(facts)) {
    if (fact === null || typeof fact !== 'object' || typeof fact.id !== 'string') continue
    const parent = fact.decision?.supersedes
    if (typeof parent !== 'string' || parent === '') continue
    const bucket = children.get(parent)
    if (bucket === undefined) children.set(parent, [fact])
    else bucket.push(fact)
  }
  const seen = new Set([targetId])
  const leaves = []
  const stack = [targetId]
  while (stack.length > 0) {
    const id = stack.pop()
    for (const child of children.get(id) ?? []) {
      if (seen.has(child.id)) continue
      seen.add(child.id)
      if ((children.get(child.id) ?? []).length === 0) leaves.push(child)
      else stack.push(child.id)
    }
  }
  return leaves
}

/** 多个后继（旧账本竞争留下的）里优先仍在生效且依据最新的一张。 */
function pickSuccessorLeaf(leaves, observations) {
  if (leaves.length === 0) return null
  const score = (fact) => ({
    active: fact.stale === true ? 0 : 1,
    seq: factBasisSeq(fact, observations) ?? -1,
    at: Number.isFinite(Number(fact.createdAt)) ? Number(fact.createdAt) : 0,
  })
  return [...leaves].sort((a, b) => {
    const left = score(a)
    const right = score(b)
    return right.active - left.active || right.seq - left.seq || right.at - left.at || String(b.id).localeCompare(String(a.id))
  })[0]
}

function isSharedFact(fact, sharedFacts) {
  if (fact === null || typeof fact !== 'object') return false
  if (fact.scope === 'workspace') return true
  return sharedFacts !== null && typeof sharedFacts.has === 'function' && sharedFacts.has(fact.id)
}

/** 仅检查作用域与会话归属：共享工作区事实不能被单个会话的对话编译改写。 */
export function validateSupersessionScope({ target, sessionId = null, shared = false }) {
  if (target === null || typeof target !== 'object') return { ok: false, reason: 'missing-target' }
  if (shared === true || target.scope === 'workspace') return { ok: false, reason: 'workspace-scope' }
  if (target.scope !== undefined && target.scope !== 'session') return { ok: false, reason: 'not-session-scope' }
  if (target.decision?.scope !== undefined && target.decision.scope !== 'session') {
    return { ok: false, reason: 'not-session-scope' }
  }
  const targetSession = target.decision?.sessionId ?? target.sessionId ?? null
  if (targetSession !== null && targetSession !== '' && targetSession !== sessionId) {
    return { ok: false, reason: 'cross-session' }
  }
  return { ok: true, reason: '' }
}

function validateBasisNewer(target, decision, observations) {
  if (decision === null || decision === undefined || decision.by !== 'user') {
    return { ok: false, reason: 'not-user-decision' }
  }
  const oldSeq = factBasisSeq(target, observations)
  if (oldSeq !== null && decision.seq <= oldSeq) {
    return { ok: false, reason: 'not-newer', oldSeq, newSeq: decision.seq }
  }
  if (oldSeq === null) {
    const createdAt = Number(target?.createdAt)
    if (Number.isFinite(createdAt) && Number.isFinite(decision.at) && decision.at <= createdAt) {
      return { ok: false, reason: 'not-newer', oldSeq: null, newSeq: decision.seq }
    }
  }
  return { ok: true, reason: '', oldSeq, newSeq: decision.seq }
}

/**
 * 用户明确更正能否取代旧事实：
 *  - 必须是真实用户决定；
 *  - 旧事实仍在生效、属于本会话的 session 范围；
 *  - 新依据必须严格晚于旧依据（seq 或时间），挡住晚到的旧编译与旧引文。
 */
export function validateSupersession({ target, decision, observations = [], sessionId = null, shared = false }) {
  if (decision === null || decision === undefined || decision.by !== 'user') {
    return { ok: false, reason: 'not-user-decision' }
  }
  if (target?.stale === true) return { ok: false, reason: 'target-stale' }
  const scope = validateSupersessionScope({ target, sessionId, shared })
  if (!scope.ok) return scope
  return validateBasisNewer(target, decision, observations)
}

/**
 * 去重：只和仍在生效的事实卡比；排除本次明确要取代的旧卡，
 * 否则措辞高度相似的真正改口会被当成重复吞掉。
 */
export function findDuplicateFact(facts, claim, similarity, excludeId = null) {
  for (const fact of Array.isArray(facts) ? facts : []) {
    if (fact === null || typeof fact !== 'object') continue
    if (excludeId !== null && fact.id === excludeId) continue
    if (typeof similarity === 'function' ? similarity(claim, fact.claim) >= DUPLICATE_THRESHOLD : claim === fact.claim) {
      return fact
    }
  }
  return null
}

function isProtectedUserDecision(target) {
  return (
    target.source === 'user' ||
    (target.decision !== null && typeof target.decision === 'object') ||
    (Array.isArray(target.basis) && target.basis.some((entry) => entry.role === 'user'))
  )
}

/** 单条 claim 的取代判定：统一处理证据、旧兼容、已过期目标与现有后继。 */
function checkSupersede({ classification, target, allFacts, observations, sessionId, sharedFacts = null }) {
  if (classification.kind === 'evidence' || target === undefined) {
    return { ok: true, supersedeId: null, reason: '' }
  }
  // 任何指向既有事实的改写都先过作用域闸门：过期事实也不能绕过共享/跨会话边界。
  const scope = validateSupersessionScope({
    target,
    sessionId,
    shared: isSharedFact(target, sharedFacts),
  })
  if (!scope.ok) return { ok: false, supersedeId: null, reason: scope.reason }

  if (target.stale === true) {
    const leaves = successorLeaves(allFacts, target.id)
    if (classification.kind === 'legacy') {
      return { ok: false, supersedeId: null, reason: leaves.length > 0 ? 'superseded-successor' : 'target-stale' }
    }
    if (leaves.length === 0) {
      // 被手动标废且没有后继：只有严格更新的真实用户原话能另立新卡，不伪造取代链接。
      const newer = validateBasisNewer(target, classification.decision, observations)
      if (!newer.ok) return { ok: false, supersedeId: null, reason: newer.reason }
      return { ok: true, supersedeId: null, reason: '' }
    }
    const leaf = pickSuccessorLeaf(leaves, observations)
    const leafScope = validateSupersessionScope({
      target: leaf,
      sessionId,
      shared: isSharedFact(leaf, sharedFacts),
    })
    if (!leafScope.ok) return { ok: false, supersedeId: null, reason: leafScope.reason }
    const check = validateSupersession({
      target: leaf,
      decision: classification.decision,
      observations,
      sessionId,
      shared: isSharedFact(leaf, sharedFacts),
    })
    if (!check.ok) return { ok: false, supersedeId: null, reason: check.reason }
    // 真正更新的更正接在现有后继末端，旧链保持可追溯，不针对过期根另立旁支。
    return { ok: true, supersedeId: leaf.id, reason: '' }
  }

  if (classification.kind === 'legacy') {
    // 空 observations 的兼容路径无权废除真实用户决定（source=user 或带用户依据元数据）。
    if (isProtectedUserDecision(target)) return { ok: false, supersedeId: null, reason: 'legacy-user-decision' }
    return { ok: true, supersedeId: target.id, reason: '' }
  }

  const check = validateSupersession({
    target,
    decision: classification.decision,
    observations,
    sessionId,
    shared: isSharedFact(target, sharedFacts),
  })
  if (!check.ok) return { ok: false, supersedeId: null, reason: check.reason }
  return { ok: true, supersedeId: target.id, reason: '' }
}

function normalizeClaimStatus(entry) {
  return ['decided', 'evidence', 'suggestion', 'pending', 'constraint'].includes(entry?.status)
    ? entry.status
    : 'suggestion'
}

/**
 * 对话 claims 的唯一结算入口：状态过滤、低置信分流、来源校验、去重与取代。
 *
 * 必须在 Engine 写队列内调用；addFact 也必须在队列内直接落一条记录（含取代目标），
 * 这样复核与写入之间没有其他编译插入。返回 { settled, gated, rejected }。
 */
export async function settleConversationClaims({
  claims = [],
  observations = [],
  sessionId = null,
  facts = new Map(),
  listActiveFacts = () => [],
  sharedFacts = null,
  addFact,
  similarity = null,
  debug = null,
} = {}) {
  const allFacts = facts instanceof Map ? facts : new Map()
  const shared = sharedFacts !== null && sharedFacts !== undefined && typeof sharedFacts.has === 'function' ? sharedFacts : null
  const settled = []
  const gated = []
  const rejected = []
  const note = (reason) => {
    if (typeof debug === 'function') debug(reason)
  }
  const reject = (entry, reason) => {
    rejected.push({ entry, reason })
    note(reason)
  }

  for (const entry of Array.isArray(claims) ? claims : []) {
    const status = normalizeClaimStatus(entry)
    // 缺省/未知状态 = 待确认，不静默落成已定结论；待确认/建议只留在对话里。
    if (status === 'suggestion' || status === 'pending') continue
    if (entry?.conf === 'low') {
      gated.push(entry)
      continue
    }
    const classification = classifyConversationClaim({ entry, observations, sessionId })
    if (!classification.ok) {
      reject(entry, `claim-rejected:${classification.reason}`)
      continue
    }
    const sup = typeof entry.supersedes === 'string' ? entry.supersedes.trim() : ''
    const target = FACT_ID_RE.test(sup) ? allFacts.get(sup) : undefined
    const check = checkSupersede({
      classification,
      target,
      allFacts,
      observations,
      sessionId,
      sharedFacts: shared,
    })
    if (!check.ok) {
      reject(entry, `supersede-rejected:${check.reason}`)
      continue
    }
    const supersedeId = check.supersedeId
    // 先复核、去重，再原子落新卡并让旧卡失效；取代目标不参与去重，相似的真正改口不被吞掉。
    const activeFacts = typeof listActiveFacts === 'function' ? listActiveFacts() : []
    const duplicate = findDuplicateFact(activeFacts, entry.claim, similarity, supersedeId)
    if (duplicate !== null) {
      reject(entry, `claim-duplicate:${duplicate.id}`)
      continue
    }
    const provenance = Array.isArray(entry.refs) && entry.refs.length > 0 ? entry.refs : ['compile:conversation']
    const factInput = {
      claim: entry.claim,
      provenance,
      conf: entry.conf ?? 'low',
      source: 'ink',
      scope: 'session',
    }
    if (classification.kind !== 'legacy') {
      factInput.sessionId = sessionId
      factInput.basis = classification.basis
      if (classification.decision !== null) {
        factInput.decision = { ...classification.decision, supersedes: supersedeId }
      }
    }
    await addFact(factInput, supersedeId === null ? null : { supersedes: supersedeId })
    settled.push(entry)
  }
  return { settled, gated, rejected }
}
