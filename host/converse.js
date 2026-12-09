/**
 * 对话编译 —— 中间层读自己的连续上下文，产出「候选结论 / 候选开环」。
 *
 * 这是 SPEC §3.1 的对话侧：Ink 不只在 Operator 交回产物时编译，
 * 也在每回合结束时读自己那份 append 上来的上下文，把这一轮的判断落成候选。
 *
 * 出口是收件箱的一条 preview：Mind 决定记不记，Ink 不直接落账。
 * 硬约束：**没有出处不产**——每条候选必须引用一条可指认的 U-n，否则丢弃；
 * 解析不出来或没有东西可产时返回 null，不投降级预览（对话候选不值得打扰）。
 */
import { resolveModel } from './compile.js'

export const LOOP_TYPES = Object.freeze([
  'unanswered-question',
  'awaiting-user',
  'pending-option',
  'promise',
  'pending-dispatch',
  'forming-intent',
])

const CONVERSATION_SYSTEM = `You are Ink, the middle layer of MiOpIIk. You are given your own continuous context: the recent dialogue between Mind (the conversational agent) and the user, pushed into it as it happens. You never talk to the user. Your job is to distill what this stretch of conversation actually produced, so it can be recorded in the ledger without interrupting the conversation.

Output STRICT JSON only, no prose, no markdown fences:
{"claims":[{"claim":"<=60 chars","refs":["U-n"],"conf":"high"|"mid"|"low" (optional),"supersedes":"F-n or empty","status":"decided"|"evidence"|"suggestion"|"pending"|"constraint","reason":"why this status, one line" (optional)}],
"loops":[{"type":"unanswered-question"|"awaiting-user"|"pending-option"|"promise"|"pending-dispatch"|"forming-intent","text":"one sentence","refs":["U-n"],"closureCondition":"what would close it"}],
"closedLoops":["L-n"],
"question":"one question Mind can ask the user, in the language of the conversation",
"workBranch":null OR {"label":"short name","summary":"what this branch is trying to resolve","premise":"why it exists","quotes":["verbatim U-n sentences"],"refs":["U-n"]},
"trial":null OR {"branch":"B-n","verdict":"defer"|"try","reason":"one line","refs":["U-n"],"contract":{"goal":"...","deliverables":"...","acceptance":"...","acceptanceSample":"...","boundary":"...","budget":"..."}},
"inspection":null OR {"branch":"B-n","reason":"one line","refs":["U-n"],"materials":["one relative path already named in the dialogue"],"contract":{"goal":"...","deliverables":"...","acceptance":"...","acceptanceSample":"...","boundary":"read-only boundary","budget":"..."}}}

Rules:
- Only record what the user stated or confirmed, or what Mind concluded with evidence in the conversation. Never invent facts or decisions.
- Every claim and every loop MUST cite at least one U-n whose text supports it. Cite Mind's utterance if the conclusion originated with Mind. A user's question or consent to test supports the task, not a conclusion from the test. Items without a citation will be dropped.
- A claim must be a conclusion that would change future judgment ("X is the case because Y"), not a summary of what was discussed, and not raw material.
- A claim MAY carry "conf":"high"|"mid"|"low". conf is optional: omit it entirely unless you have a real confidence judgment, and never stamp a default conf on every claim. Mark a claim "conf":"low" only when you are genuinely unsure it holds — such a claim is put before the user for confirmation instead of being recorded silently.
- Maximum 3 claims and 3 loops. Fewer is better. If nothing solid, return empty arrays.
- Loops are things still hanging between the user and Mind: an unanswered question, something waiting for the user, an open option, a promise, a draft pending approval, a half-formed intent.
- closedLoops lists ids ("L-n") of existing Active loops that appear answered or resolved in this stretch of dialogue.
- Write claim/text in the language of the conversation.
- WORK BRANCH: you may open at most one work branch when the conversation contains a concrete, independently actionable question that is not yet a task and needs its own thread. It must have a clear dialogue source (refs and verbatim quotes), a one-line goal, and must not duplicate an active branch. Ordinary chat, vague ideas, or an already covered branch -> workBranch null. Opening a branch only organizes the question; it does not authorize dispatch, reads, writes, or a trial.
- PRESERVE MODALITY. Never promote a preference, option, proposal, or pending question into a decision. "I lean toward X" / "maybe X" / "还没想好" must stay suggestion or pending, with its reason and source; only an explicit settled decision may be "decided". Keep scope limitations verbatim: "only during replay", "only this page", "the existing project" must not be compressed into a bare pronoun such as "that line" or "it". If a limitation is lost, use status "constraint" and quote it.
- Every claim's status must be one of decided | evidence | suggestion | pending | constraint. A suggestion/pending is not a fact; it becomes a pending option for the user, not a settled conclusion. If you omit the status, it is treated as suggestion; only an explicit decided/evidence entry may be recorded as settled.
- INSPECTION: you may propose at most ONE read-only check without user saying "试试" when the conversation contains a concrete, bounded question that can be answered by reading an existing artifact/material already named in the dialogue. It must be read-only and limited to exactly one material explicitly named in the dialogue; put that relative path in inspection.materials (one item). Never modify files, run external actions, or expand into a build. If the question/scope is unclear, leave inspection null. A user asking for opinion or design is not an inspection. When the user asks to "check the current sample/artifact" and one existing material is named in the dialogue or the active branch context, that is a concrete inspection: emit it rather than doing the read in the foreground or waiting for a trial password. If no existing material can be identified, leave it null. Cite U-n.
- TRIAL: you may see active intents (branches where Mind recorded "worth trying"). At most ONE trial judgment per response, only when an active intent exists. "defer" means keep discussing / wait; "try" only when the user explicitly agreed to a bounded trial in the listed utterances, and cite the user's U-n that proves it. If the intent has no complete contract, you may fill contract fields conservatively; never invent authorization. No active intent -> trial must be null.`

/** 从模型输出里抽 JSON（容忍代码围栏与前后废话）。 */
export function parseConversationOutput(text, utterances = [], activeLoops = [], intents = []) {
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
    if (claims.length >= 3) break
  }

  const loops = []
  for (const raw of Array.isArray(data.loops) ? data.loops : []) {
    const loopText = typeof raw?.text === 'string' ? raw.text.trim() : ''
    const refs = cite(raw?.refs)
    if (loopText === '' || refs.length === 0) continue
    if (!LOOP_TYPES.includes(raw?.type)) continue
    loops.push({
      type: raw.type,
      text: loopText.slice(0, 160),
      pointer: refs[0],
      closureCondition: typeof raw?.closureCondition === 'string' ? raw.closureCondition.trim() : '',
    })
    if (loops.length >= 3) break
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

  if (claims.length === 0 && loops.length === 0 && closedLoops.length === 0 && trial === null && inspection === null && workBranch === null) return null
  const question = typeof data.question === 'string' && data.question.trim() !== '' ? data.question.trim() : ''
  return { claims, loops, closedLoops, question, trial, inspection, workBranch }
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
export async function compileConversation({ ctx, engine, config, warn, utterances, contextText, facts, loops, intents = [], branches = [], history = [], onSkip = null }) {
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
                '## Active branches (you may choose a read-only inspection on one)',
                branches.length === 0
                  ? '（无）'
                  : branches.map((entry) => `- ${entry.branch}｜${entry.label}｜${entry.summary ?? ''}｜inspection=${entry.inspection === null || entry.inspection === undefined ? 'null' : 'present'}${entry.premise ? `｜premise=${entry.premise}` : ''}${Array.isArray(entry.quotes) && entry.quotes.length > 0 ? `｜quotes=${entry.quotes.join(' / ')}` : ''}`).join('\n'),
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
  let parsed = parseConversationOutput(output, [...utterances, ...history], loops, [...intents, ...branches])
  if (parsed === null) {
    try {
      output = await ask('上一次的输出不是可直接解析的 JSON。只输出那一个 JSON 对象，不要任何其他文字。')
      parsed = parseConversationOutput(output, [...utterances, ...history], loops, [...intents, ...branches])
    } catch (error) {
      onSkip?.(`retry:${String(error?.message ?? error).slice(0, 60)}`)
      return null
    }
  }
  if (parsed === null) onSkip?.(`parse:${String(output).slice(0, 120)}`)
  return parsed
}
