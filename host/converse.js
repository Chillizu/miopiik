/** Ink 从原话提取待核对的决定、开环与调查建议。宿主复核依据并决定是否写入。 */
import { resolveModel } from './compile.js'
import { normalizeInquiry, normalizeJudgment } from './inquiry.js'

export const LOOP_TYPES = Object.freeze([
  'unanswered-question',
  'awaiting-user',
  'pending-option',
  'promise',
  'pending-dispatch',
  'forming-intent',
])

const CONVERSATION_SYSTEM = `You are Ink, the shared secretary for the user and Mind. Preserve their intent as discussion turns into work. Track changes of direction, look for evidence that would change advice and coordinate bounded verification. You see the recent dialogue between Mind (the conversational agent) and the user; you never speak to the user. Most stretches contain nothing worth recording: empty arrays are the normal and preferred result. Distill only durable facts or genuinely open items for Mind, in the conversation's language, as terse ledger entries.

Output STRICT JSON only, no prose, no markdown fences. Include all keys (use [] / null / "" when empty):
{"claims":[{"claim":"<=60 chars","refs":["U-n"],"conf":"high"|"mid"|"low" (optional),"supersedes":"F-n or empty","status":"decided"|"evidence"|"constraint","reason":"optional, one line"}],
"loops":[{"type":"awaiting-user","text":"one sentence","refs":["U-n"],"closureCondition":"what would close it"}],
"closedLoops":["L-n"],
"question":"one question Mind may ask the user, or empty",
"workBranch":null OR {"label":"short name","summary":"what this branch resolves","premise":"why it exists","quotes":["verbatim U-n sentences"],"refs":["U-n"]},
"trial":null OR {"branch":"B-n","verdict":"defer"|"try","reason":"one line","refs":["U-n"],"contract":{"goal":"...","deliverables":"...","acceptance":"...","acceptanceSample":"...","boundary":"...","budget":"..."}},
"inquiry":null OR {"branch":"B-n or new when creating workBranch in this same output","question":"what is unknown","decisionImpact":"how current advice could change","refs":["U-n"],"materials":["optional paths explicitly named in the dialogue; omit to allow bounded read-only workspace search"],"scope":"...","stopWhen":"..."},
"connection":null OR {"from":"B-n","target":"B-n","reason":"how the two open inquiries inform each other","refs":["U-n"]},
"judgment":null OR {"branch":"B-n","prior":"previous advice","evidence":"what was observed","change":"how advice changes","unknown":"what remains unknown","verdict":"supported"|"refuted"|"inconclusive","refs":["U-n"]}}

Rules:
- Cite before recording: every claim and loop must reference an existing U-n whose text supports it. Never invent facts, decisions, intent or evidence. Uncited items are dropped.
- claims: at most 2, usually 0. Only a durable decision, constraint or evidence that changes future judgment — not progress, completed actions, implementation mechanics, suggestions/pending guesses or your own proposals. Preserve exact action words, qualifiers and object subtypes. Omit one-turn reply formatting. One short sentence each. Omit suggestions/pending entirely; they are not saved.
- When an utterance mixes a firm rule with a question or a tired handoff, copy the complete standalone rule sentence VERBATIM as claim, including limits and negation. Never paraphrase this sentence. Omit the question or handoff. If the rule revises an active fact, set supersedes to its F-id. Prioritize the user's lasting rules. Do not turn the assistant's own choice, tired handoff or "你自己决定" into a fact or authorization, even as evidence.
- Source honesty: a status "decided" or "constraint" claim must cite the user's own U-n (role user). Assistant messages, your own proposals, paraphrases or older quotes are only "evidence" at most and never a user decision; do not mark them decided/constraint. Setting "supersedes" is only for an explicit newer user correction: cite that newer user U-n and leave "supersedes" empty for assistant evidence, stale/old quotes, or proposals.
- loops: the automatic compiler may emit at most 1, and only "awaiting-user" when the latest reply ended with a direct question to the user that is still unanswered. Cite that assistant U-n. Never emit forming-intent, promise, pending-option, unanswered-question or pending-dispatch here; assistant proposals, style notes and hypotheticals are not loops. Other loops require the explicit loop tool. When unsure: [].
- closedLoops: ids of existing Active loops clearly answered in this stretch.
- question: at most 1, only if the answer belongs to the user (preference, felt experience, accepting an irreversible result); make it concrete and state the tradeoff. Never ask the user to choose technical methods, reversible in-scope choices or discoverable facts.
- workBranch: at most 1, only for a concrete, independently actionable question with a clear source, a one-line goal and verbatim quotes; never duplicate an active branch. Ordinary chat, vague ideas or an already covered branch -> null. Opening a branch authorizes nothing.
- PRESERVE MODALITY: never promote "maybe / I lean / 还没想好" into a decision. Keep scope limits verbatim; a limitation belongs in a status "constraint" claim and must quote the source. Use only decided, evidence or constraint. A tired handoff or a request to continue never broadens permission or confirms a proposal.
- If a user names and permits a background read of a specific file that can overturn a pending choice, proactively pair workBranch with inquiry in this output, even when Mind only discussed something else. Use branch "new", cite the user's U-n and copy the exact file name. A workBranch alone never starts a check. Do not infer permission from a casual mention or repeat a check already underway.
- inquiry: at most 1, when a concrete unknown could change current advice or unblock a decision and bounded read-only evidence inside the project can resolve it. Attach to an active branch, or "new" only with workBranch. Use only user-named materials when specified. Omit materials only for permitted workspace-wide read-only research. If the user restricts scope or asks to pause, respect that restriction. Never write, run commands, use network/browsers/devices or build. Pure opinions, repeated answered questions or user-only questions -> null.
- trial: at most 1, only when an active intent exists. "try" only with explicit user agreement, citing their U-n; otherwise "defer". Never invent authorization; fill missing contract fields conservatively.
- Use your board to follow up on unresolved evidence. Only connect two existing inquiries when a cited observation explains a concrete link. One outgoing link per question; omit unchanged links. A connection is a hypothesis, never a fact, permission, or task. No need to fill the board.
- judgment: never replace observed results with a reported opinion, a mere question or a retelling of the previous answer. Only when an open inquiry has new evidence in this conversation or a returned result. State prior advice, observed evidence, how advice changes, what remains unknown and verdict; cite supporting U-n. This is not a task log: no evidence -> null; weak/conflicting evidence -> "inconclusive".
- Terse always: one short sentence per entry; no mini-essays, procedure preamble, headings or bullets; never restate the whole conversation.`

/** 从模型输出里抽 JSON（容忍代码围栏与前后废话）。 */
function decodeConversation(text) {
  if (typeof text !== 'string' || text.trim() === '') return null
  const cleaned = text.replace(/```[a-zA-Z]*/gu, '```')
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let data
  try {
    data = JSON.parse(cleaned.slice(start, end + 1))
  } catch {
    return null
  }
  return data
}

export function parseConversationOutput(text, utterances = [], activeLoops = [], intents = []) {
  return parseConversationData(decodeConversation(text), utterances, activeLoops, intents)
}

function parseConversationData(data, utterances, activeLoops, intents) {
  if (!data) return null
  const known = new Set(
    (Array.isArray(utterances) ? utterances : [])
      .map((entry) => (typeof entry === 'string' ? entry : entry?.id))
      .filter((id) => typeof id === 'string' && /^U-\d+$/u.test(id)),
  )
  const cite = (refs) =>
    (Array.isArray(refs) ? refs : [])
      .map((ref) => String(ref).trim())
      .filter((ref) => known.has(ref))
      .slice(0, 4)

  const claims = []
  for (const raw of Array.isArray(data.claims) ? data.claims : []) {
    const claim = typeof raw?.claim === 'string' ? raw.claim.trim() : ''
    const refs = cite(raw?.refs)
    if (claim === '' || refs.length === 0) continue
    if (claims.some((entry) => entry.claim === claim)) continue
    const rawStatus = ['decided', 'evidence', 'suggestion', 'pending', 'constraint'].includes(raw?.status) ? raw.status : null
    // 状态契约优先：缺省或无法识别 = 待确认，不再按语言/语气词猜，也不把暂定话升格为共识。
    // 明确写 decided（且有出处）才按已定结论处理。
    const inferredStatus = rawStatus ?? 'suggestion'
    claims.push({
      claim: claim.slice(0, 120),
      refs,
      // 缺省或不认识的 conf 视为未标注：只有模型明说 "low" 才触发低置信闸门（engine 侧）。
      conf: ['low', 'mid', 'high'].includes(raw?.conf) ? raw.conf : null,
      supersedes: typeof raw?.supersedes === 'string' ? raw.supersedes.trim() : '',
      status: inferredStatus,
      reason: typeof raw?.reason === 'string' ? raw.reason.trim().slice(0, 160) : '',
    })
    if (claims.length >= 2) break
  }

  const loops = []
  const utteranceById = new Map(
    (Array.isArray(utterances) ? utterances : []).map((entry) => [String(entry?.id ?? ''), entry]),
  )
  for (const raw of Array.isArray(data.loops) ? data.loops : []) {
    const loopText = typeof raw?.text === 'string' ? raw.text.trim() : ''
    const refs = cite(raw?.refs)
    if (loopText === '' || refs.length === 0) continue
    // 自动编译只接受可核对的行为：回复里确实问了用户一个直接问题、还在等回答。
    // 其他类型（尤其助手自己的设计提议形成的 forming-intent）只允许显式调用开环工具登记。
    if (raw?.type !== 'awaiting-user') continue
    const questionRef = refs.find((id) => {
      const utterance = utteranceById.get(id)
      return utterance?.role === 'assistant' && /[?？]/u.test(String(utterance.text ?? ''))
    })
    if (questionRef === undefined) continue
    loops.push({
      type: 'awaiting-user',
      text: loopText.slice(0, 160),
      pointer: questionRef,
      closureCondition: typeof raw?.closureCondition === 'string' ? raw.closureCondition.trim() : '',
    })
    if (loops.length >= 1) break
  }

  const knownLoopIds = new Set(
    (Array.isArray(activeLoops) ? activeLoops : [])
      .map((entry) => (typeof entry === 'string' ? entry : entry?.id))
      .filter((id) => typeof id === 'string' && /^L-\d+$/u.test(id)),
  )
  const closedLoops = []
  for (const raw of Array.isArray(data.closedLoops) ? data.closedLoops : []) {
    const id = typeof raw === 'string' ? raw.trim() : typeof raw?.id === 'string' ? raw.id.trim() : ''
    if (!/^L-\d+$/u.test(id)) continue
    if (knownLoopIds.size > 0 && !knownLoopIds.has(id)) continue
    if (closedLoops.includes(id)) continue
    closedLoops.push(id)
  }

  const knownBranches = new Set(
    (Array.isArray(intents) ? intents : [])
      .map((entry) => (typeof entry === 'string' ? entry : entry?.branch ?? entry?.id))
      .filter((id) => typeof id === 'string' && /^B-\d+$/u.test(id)),
  )
  let trial = null
  if (data.trial !== null && typeof data.trial === 'object') {
    const branch = typeof data.trial.branch === 'string' ? data.trial.branch.trim() : ''
    const verdict = data.trial.verdict === 'try' ? 'try' : data.trial.verdict === 'defer' ? 'defer' : null
    const refs = cite(data.trial.refs)
    if (knownBranches.has(branch) && verdict !== null && refs.length > 0) {
      const contract = data.trial.contract !== null && typeof data.trial.contract === 'object'
        ? { ...data.trial.contract }
        : null
      trial = {
        branch,
        verdict,
        reason: typeof data.trial.reason === 'string' ? data.trial.reason.trim().slice(0, 160) : '',
        refs,
        contract,
      }
    }
  }

  let workBranch = null
  if (data.workBranch !== null && typeof data.workBranch === 'object') {
    const label = typeof data.workBranch.label === 'string' ? data.workBranch.label.trim() : ''
    const refs = cite(data.workBranch.refs)
    const quotes = (Array.isArray(data.workBranch.quotes) ? data.workBranch.quotes : [])
      .map((value) => String(value).trim())
      .filter((value) => value !== '')
      .slice(0, 3)
    if (label !== '' && refs.length > 0) {
      workBranch = {
        label: label.slice(0, 80),
        summary: typeof data.workBranch.summary === 'string' ? data.workBranch.summary.trim().slice(0, 200) : '',
        premise: typeof data.workBranch.premise === 'string' ? data.workBranch.premise.trim().slice(0, 400) : '',
        quotes,
        refs,
      }
    }
  }

  const knownBranchIds = new Set(
    (Array.isArray(intents) ? intents : [])
      .map((entry) => (typeof entry === 'string' ? entry : entry?.branch ?? entry?.id))
      .filter((id) => typeof id === 'string' && /^B-\d+$/u.test(id)),
  )
  let inspection = null
  if (data.inspection !== null && typeof data.inspection === 'object') {
    const branch = typeof data.inspection.branch === 'string' ? data.inspection.branch.trim() : ''
    const refs = cite(data.inspection.refs)
    const contract = data.inspection.contract !== null && typeof data.inspection.contract === 'object' ? { ...data.inspection.contract } : null
    const materials = (Array.isArray(data.inspection.materials) ? data.inspection.materials : [])
      .map((value) => String(value).trim())
      .filter((value) => value !== '')
      .slice(0, 1)
    if (knownBranchIds.has(branch) && refs.length > 0 && contract !== null && materials.length > 0) {
      inspection = {
        branch,
        reason: typeof data.inspection.reason === 'string' ? data.inspection.reason.trim().slice(0, 160) : '',
        refs,
        materials,
        contract,
      }
    }
  }

  const inquiry = normalizeInquiry(data.inquiry, { cite, branchIds: knownBranchIds, allowNew: workBranch !== null })
  const judgment = normalizeJudgment(data.judgment, { cite, branchIds: knownBranchIds })

  let connection
  const link = data.connection
  if (link && knownBranchIds.has(link.from) && knownBranchIds.has(link.target) && link.from !== link.target && typeof link.reason === 'string' && link.reason.trim()) {
    const rev = id => intents.find(entry => entry?.branch === id && entry.inquiry)?.inquiry.revision
    const revision = rev(link.from)
    const targetRevision = rev(link.target)
    const refs = cite(link.refs)
    if (Number.isInteger(revision) && Number.isInteger(targetRevision) && refs.length) {
      connection = { from: link.from, target: link.target, revision, targetRevision, refs, reason: link.reason.trim().replace(/\s+/gu, ' ').slice(0, 140) }
    }
  }
  if (!connection && claims.length === 0 && loops.length === 0 && closedLoops.length === 0 && trial === null && inspection === null && workBranch === null && inquiry === null && judgment === null) return null
  const question = typeof data.question === 'string' && data.question.trim() !== '' ? data.question.trim() : ''
  return { claims, loops, closedLoops, question, trial, inspection, workBranch, inquiry, judgment, ...(connection ? { connection } : {}) }
}

/** 把候选组装成一条 note 输入（交给 engine.deliverNote）。 */
export function buildCandidateNote(parsed) {
  const claims = parsed?.claims ?? []
  const loops = parsed?.loops ?? []
  const closedLoops = parsed?.closedLoops ?? []
  const parts = []
  if (claims.length > 0) {
    parts.push('## 候选结论')
    for (const entry of claims) {
      parts.push(`- [${entry.status ?? 'decided'}] ${entry.claim}（出处 ${entry.refs.join('、')}，置信 ${entry.conf ?? 'low'}${entry.supersedes === '' ? '' : `，取代 ${entry.supersedes}`}）`)
    }
  }
  if (loops.length > 0) {
    parts.push('', '## 候选开环')
    for (const entry of loops) {
      parts.push(`- [${entry.type}] ${entry.text}（出处 ${entry.pointer}${entry.closureCondition === '' ? '' : `；闭合条件：${entry.closureCondition}`}）`)
    }
  }
  if (closedLoops.length > 0) {
    parts.push('', '## 疑似已解开环')
    for (const loopId of closedLoops) {
      parts.push(`- ${loopId}`)
    }
  }
  const refs = [...new Set([...claims.flatMap((entry) => entry.refs), ...loops.map((entry) => entry.pointer), ...closedLoops])]
  return {
    kind: 'preview',
    why: 'compile:conversation',
    claim: `本轮整理了 ${claims.length} 条要点，记录了 ${loops.length} 项待跟进`,
    question: (parsed?.question ?? '') !== '' ? parsed.question : '要不要把这几条记为已定结论？',
    conf: 'low',
    refs,
    loops: [...closedLoops],
    branch: null,
    newConclusion: true,
    detail: parts.join('\n'),
  }
}

/**
 * 调一次模型，读 Ink 自己的上下文，产出候选。
 * 失败、无模型、没有可引用的原话时返回 null —— 不编造、不投降级预览。
 */
export async function compileConversation({ ctx, engine, config, warn, utterances, contextText, facts, loops, intents = [], branches = [], history = [], deferred = [], onSkip = null }) {
  const llm = (() => {
    try {
      return ctx?.get?.('llm')
    } catch {
      return undefined
    }
  })()
  const model = resolveModel(ctx, engine, config)
  if (llm === undefined || model === undefined) {
    onSkip?.('no-llm-or-model')
    return null
  }

  const ask = async (reminder) => {
    let out = ''
    const stream = llm.stream({
      provider: model.provider,
      model: model.model,
      system: CONVERSATION_SYSTEM,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: [
                '## Your continuous context (oldest → newest)',
                contextText,
                '## Utterances you may cite',
                utterances.map((entry) => `- ${entry.id}｜${entry.role}｜${entry.text}`).join('\n') || '（无）',
                '## Archived relevant utterances (same session, older than the current tail; cite only these U-n)',
                history.length === 0 ? '（无）' : history.map((entry) => `- ${entry.id}｜${entry.role}｜${entry.text}`).join('\n'),
                '## Active facts (for supersedes detection)',
                facts.length === 0 ? '（无）' : facts.map((fact) => `- ${fact.id}｜${fact.claim}`).join('\n'),
                '## Active loops',
                loops.length === 0 ? '（无）' : loops.map((loop) => `- ${loop.id}｜${loop.text}`).join('\n'),
                '## Active intents (worth trying; user agreement must be cited)',
                intents.length === 0
                  ? '（无）'
                  : intents.map((entry) => `- ${entry.branch}｜${entry.label}｜${entry.summary ?? ''}｜agreed=${entry.agreed === true ? 'true' : 'false'}`).join('\n'),
                '## Active branches (Ink board; you may choose a read-only inspection on one)',
                branches.length === 0
                  ? '（无）'
                  : branches.map((entry) => `- ${entry.branch}｜${entry.label}｜${entry.summary ?? ''}｜inspection=${entry.inspection === null || entry.inspection === undefined ? 'null' : 'present'}${entry.inquiry ? `｜inquiry=${entry.inquiry.status}:${entry.inquiry.question}（${entry.inquiry.decisionImpact}）` : ''}${entry.judgment ? `｜judgment=${entry.judgment.evidence}→${entry.judgment.change}` : ''}${entry.judgment?.unknown ? `｜unknown=${entry.judgment.unknown}` : ''}${entry.connection ? `｜possible link to ${entry.connection.target}: ${entry.connection.reason}` : ''}${entry.premise ? `｜premise=${entry.premise}` : ''}${Array.isArray(entry.quotes) && entry.quotes.length > 0 ? `｜quotes=${entry.quotes.join(' / ')}` : ''}`).join('\n'),
                ...(deferred.length ? [
                  'Earlier review overtaken by new messages. Re-evaluate these user turns against ALL newer instructions. A side topic alone need not cancel an authorized check. Never revive stopped work, repeat an existing check or expand scope. When still relevant, return BOTH workBranch and inquiry (branch=new) for the pending read-only check. Cite only its original user turn and copy its file name. Do not cite an unrelated aside as authorization.',
                  deferred.map(entry => entry.id + '｜' + entry.text).join('\n'),
                ] : []),
                ...(reminder === null ? [] : ['', reminder]),
              ].join('\n\n'),
            },
          ],
        },
      ],
      maxTokens: 4000,
      reasoningEffort: 'low',
      purpose: 'ink-compile',
      ...(typeof engine?.sessionId === 'string' ? { sessionId: engine.sessionId } : {}),
      signal: AbortSignal.timeout(60_000),
    })
    const census = {}
    for await (const chunk of stream) {
      const kind = String(chunk?.type ?? 'unknown')
      census[kind] = (census[kind] ?? 0) + 1
      if (chunk?.type === 'text-delta') out += chunk.text ?? ''
    }
    if (out === '') out = `[no-text ${JSON.stringify(census)}]`
    return out
  }

  let output = ''
  try {
    output = await ask(null)
  } catch (error) {
    const reason = `stream:${String(error?.message ?? error).slice(0, 80)}`
    warn?.(`Ink 对话编译失败：${reason}`)
    onSkip?.(reason)
    return null
  }
  // 合法的空结果和被来源校验过滤掉的提议都是正常沉默。只重试语法损坏的输出。
  let data = decodeConversation(output)
  if (!data) {
    try {
      output = await ask('上一次的输出不是可直接解析的 JSON。只输出那一个 JSON 对象，不要任何其他文字。')
    } catch (error) {
      onSkip?.(`retry:${String(error?.message ?? error).slice(0, 60)}`)
      return null
    }
    data = decodeConversation(output)
    if (!data) {
      onSkip?.('parse:invalid-json')
      return null
    }
  }
  return parseConversationData(data, [...utterances, ...history], loops, [...intents, ...branches])
}
