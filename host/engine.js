/**
 * 一个会话的 Ink 运行时（确定性部分）—— SPEC §3 / §4.3 / §5.6。
 *
 * Batch 2 只做机械可判定的部分：
 *  - 观测：把用户真人与助手最终消息记进 append-only 观测日志（不推思维链/草稿/重试）；
 *  - 老化：按天轴把开环推进到 dormant / folded（不删）；
 *  - 投递：开环进入休眠时生成一条带指针的预览（结尾是开环改写的疑问句），
 *    同一开环最多一条待读；
 *  - L3：把活跃开环 + 收件箱摘要拼成一段后台上下文，供 Mind 每轮看见。
 * 不做叙事、不编写答案、不向对话写内容。
 */

import { realpathSync, readdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { resolve as resolvePath, sep } from 'node:path'

import { DORMANT_AFTER_DAYS, FOLDED_AFTER_DAYS, LOOP_TYPES, activeLoops, ageLoops, asQuestion, dayOf, makeLoop, normalizeTimeZone, overflowToDormant } from './loops.js'
import { makeItem, selectView } from './inbox.js'
import { makeNote, validateNote } from './notes.js'
import { activeFacts, makeFact, validateFact } from './facts.js'
import { makeCase, matchCase, matchFacts, similarity } from './cases.js'
import { buildArchive, makeProposal, settlementDraft, verifyProposal } from './fold.js'
import { DEFAULTS, readConfig } from './config-defaults.js'
import { gcDetails, putDetail, readDetail, searchIndex, extractEntities } from './details.js'
import { describeBranches, makeBranch, renderBranchSlice } from './branches.js'
import { validateContract } from './contract.js'
import { appendRecord, appendSharedFact, applyRecord, readSharedFactsSince } from './store.js'
import { buildCandidateNote, compileConversation } from './converse.js'
import { auditPage as pageAuditRows, collectAuditRows, collectMindRows } from './audit.js'
import { inquiryContract, judgmentChangesAdvice, makeInquiryObservation, renderInquiryLine, sameInquiry } from './inquiry.js'

/** 工具返回值必须是无损 JSON：去掉 undefined 之类的不可序列化字段。 */
export function lossless(value) {
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    return null
  }
}

export const INK_TOOL_NAMES = Object.freeze(['ink_status', 'ink_jobs', 'ink_loops', 'ink_facts', 'ink_inbox', 'ink_dispatch', 'ink_commit', 'ink_brief', 'ink_epoch', 'ink_draft', 'ink_branch', 'ink_fold', 'ink_recall'])

const MAX_L3_LINES = 12
const L3_BRIEF_CHARS = 400
const L3_JOB_CHARS = 180
/** 收件箱问句的三种原子决定：重新试 / 跳过 / 等（只记账，不替 Mind 动手）。 */
const INBOX_ANSWERS = Object.freeze(['retry', 'skip', 'wait'])

/** 从内容块里取纯文本（观测只收真人提示与助手最终消息，不碰思维链）。 */
export function textOf(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block !== null && typeof block === 'object' && block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n')
    .trim()
}

/** 日历日序号 → 可读日期（MM-DD）。dayOf 返回的本来就是日历日序号，按 UTC 换算不会偏移。 */
export function dayLabel(day) {
  if (!Number.isFinite(day)) return '未知日期'
  return new Date(day * 24 * 60 * 60 * 1000).toISOString().slice(5, 10)
}

export class Engine {
  constructor({ store, sessionId, now = () => Date.now(), config = null, ctx = null, warn = null, modelHint = null, jobRuntime = null }) {
    this.store = store
    this.shared = store.shared ?? null
    this.config = config ?? {}
    this.ctx = ctx
    this.warn = warn
    this.modelHint = modelHint
    // 子会话控制句柄（host 注入）：inspect/tail/cancel。缺省时只读视图退化为无运行时细节。
    this.jobRuntime = jobRuntime
    this._queueDepth = 0
    this._conversationPassBusy = false
    // 忙时后来的回合不能丢：记下最后一条，当前 pass 结束后补跑。
    this._conversationPassPending = null
    this.stateDir = store.dir
    this.sessionId = sessionId
    this.now = now
    this.queue = Promise.resolve()
    this.turn = 0
    // 浏览器时区由 user/message 的 source.clientTimeZone 带来；旧账本没有就退回 UTC 口径。
    const lastZoned = [...store.state.observations]
      .reverse()
      .find((entry) => normalizeTimeZone(entry?.timeZone) !== null)
    this.timeZone = normalizeTimeZone(lastZoned?.timeZone)
    const last = store.state.observations[store.state.observations.length - 1]
    this.lastTurnDay = last !== undefined && Number.isFinite(last.day) ? last.day : null
    // 跨午夜：lastTurnDay 只记录「上一次收尾检查」；观察先到新的一天时单独记一笔待折日。
    this.lastObservationDay = this.lastTurnDay
    this.pendingDayFold = null
    this._branchOps = new Set()
    // 宿主 session/event 里实际报告的用量（assistant/message.usage）；没有就保持 null。
    this.lastUsage = null
    const lastUser = [...store.state.observations].reverse().find((entry) => entry.kind === 'user')
    this.lastUserAt = lastUser?.at ?? null
    this.lastWorkload = null
    // L3 预装配快照：上一轮结束时装好；下一轮用户消息优先用它，半轮~一轮延迟可接受。
    this.l3Prepared = null
    // provider 最近求值的一版（l3Text 被调用，不代表模型已收到）。
    this.l3Injected = null
    // Ink 判定落账后的回调（host 注入；用来在 compile 完成后触发试做派发）。
    this.onTrialVerdict = null
    // Ink 主动只读核验落账后的回调（host 注入；可复用同一派发调度）。
    this.onInspection = null
    // 宿主真正落地的 runtime-context 快照（source.kind=runtime-context + source.sections）。
    this.l3Landed = null
    // 最新宿主快照若没有 miopiik:l3 区块，说明 L3 被清空；不能再回退到旧的 provider 版本。
    this.l3LandedCleared = false
    // 空闲提议的去重：同一开环在阈值内只提一次，避免用户离开时刷屏。
    this.idleProposals = new Map()
  }

  get state() {
    return this.store.state
  }

  /** 按会话用户的本地时区取日序号；没有时区来源时保持旧的 UTC epoch-day。 */
  dayAt(timestamp) {
    return dayOf(timestamp, this.timeZone ?? undefined)
  }

  /** 串行化写操作：日志顺序就是事实顺序。 */
  enqueue(task) {
    const run = this.queue.then(async () => {
      this._queueDepth += 1
      try {
        return await task()
      } finally {
        this._queueDepth -= 1
      }
    })
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /** 会话事件入口（来自 session/event）。只处理 SPEC §2.1 允许的四类。 */
  observe(event) {
    try {
      const type = event?.type
      if (type === 'user/message') {
        // 宿主实际落地的 runtime-context：只有这里能证明模型收到了哪一版 L3。
        if (event.data?.source?.kind === 'runtime-context') {
          const sections = Array.isArray(event.data.source.sections) ? event.data.source.sections : []
          const l3 = sections.find((section) => section?.name === 'miopiik:l3')
          if (l3 !== undefined && typeof l3.text === 'string') {
            this.l3Landed = {
              text: l3.text,
              at: this.now(),
              seq: event.seq ?? event.data?.seq ?? null,
            }
            this.l3LandedCleared = false
          } else {
            // 最新完整快照没有 L3 区块：L3 已被清空，不能继续显示前一次文字。
            this.l3Landed = null
            this.l3LandedCleared = true
          }
          return
        }
        // 只收真人提示：goal 轮次、时间上下文、审批等系统注入不是用户说的话。
        if (event.data?.source?.kind !== 'user') return
        this.lastUserAt = this.now()
        const observedZone = normalizeTimeZone(event.data?.source?.clientTimeZone)
        if (observedZone !== null) this.timeZone = observedZone
        const text = textOf(event.data?.content)
        // 轮次必须在「到达时」取，不能等到写入时再读 this.turn——否则同一批入队的消息会共用最后的轮次。
        const turn = this.turn
        if (text !== '') {
          this.enqueue(() => this.recordObservation('user', text, turn, observedZone ?? this.timeZone))
          void this.resolvePendingOperatorQuestion(text)
        }
      } else if (type === 'assistant/message') {
        const text = textOf(event.data?.message?.content)
        const turn = event.data?.turn ?? this.turn
        this.captureUsage(event.data?.usage, turn)
        if (text !== '') this.enqueue(() => this.recordObservation('assistant', text, turn))
      } else if (type === 'turn/start') {
        this.turn = event.data?.turn ?? this.turn + 1
      } else if (type === 'turn/end') {
        const turn = event.data?.turn ?? this.turn
        this.turn = turn
        this.enqueue(() => this.finishTurn(turn))
      } else if (type === 'tool/result') {
        const name = String(event.data?.message?.source?.toolName ?? event.data?.meta?.name ?? 'tool')
        const text = textOf(event.data?.message?.content).slice(0, 240)
        const isError = event.data?.message?.isError === true
        // 归到事件发生的那一轮：入队后再读 this.turn 会被下一轮抢走。
        const turn = event.data?.turn ?? this.turn
        this.enqueue(() => this.recordObservation('tool', `${name}${isError ? ' [error]' : ''}: ${text}`, turn))
      } else if (type === 'compaction/summary') {
        const turn = event.data?.turn ?? this.turn
        this.enqueue(() => this.recordObservation('fold', '叙事被折叠（compaction）', turn))
      }
    } catch {
      // 观测层不允许把会话弄挂：单条事件解析失败就放弃这一条。
    }
  }

  /** 用量是路由实际报告的事实，不是按字节估算；缺字段就保持 null，不猜。 */
  captureUsage(usage, turn) {
    if (usage === null || typeof usage !== 'object') return
    const number = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null)
    const inputTokens = number(usage.inputTokens)
    const outputTokens = number(usage.outputTokens)
    const totalTokens = number(usage.totalTokens)
    const cacheReadTokens = number(usage.cacheReadTokens)
    if (inputTokens === null && outputTokens === null && totalTokens === null && cacheReadTokens === null) return
    this.lastUsage = {
      inputTokens,
      outputTokens,
      totalTokens,
      cacheReadTokens,
      turn: Number.isFinite(turn) ? turn : null,
      at: this.now(),
    }
  }

  async recordObservation(kind, text, turn, timeZone = this.timeZone) {
    const seq = this.state.counters.obs + 1
    const day = this.dayAt(this.now())
    if (this.lastObservationDay !== null && day > this.lastObservationDay) {
      // 会话一直开着跨过午夜：先记下要折的那一天，finishTurn 再看有没有简报覆盖。
      this.pendingDayFold = this.lastObservationDay
    }
    this.lastObservationDay = day
    this.lastTurnDay = this.lastTurnDay === null ? day : Math.max(this.lastTurnDay, day)
    await appendRecord(this.store, 'observations', {
      seq,
      at: this.now(),
      day,
      turn,
      kind,
      epoch: this.state.epoch,
      ...(normalizeTimeZone(timeZone) === null ? {} : { timeZone: normalizeTimeZone(timeZone) }),
      text: text.length > 200_000 ? `${text.slice(0, 200_000)}…[truncated]` : text,
    })
    this.state.counters.obs = seq
  }

  /** 回合结束的确定性 Ink pass：老化 → 溢出折叠 → 休眠投递 → 记录回合边界。 */
  /** 收工信号（SPEC §5.2）：只认明显在道别的话，不去猜「他是不是要走」。 */
  static FAREWELL = /(先这样|先到这里|今天就到这儿?|明天再(说|聊|继续)|下次再聊|我去忙|我去睡|晚安|回头聊|拜拜|bye[- ]?bye|good ?night)/iu

  async finishTurn(turn) {
    try {
      const last = [...this.state.observations].reverse()
      const mine = last.find((entry) => entry.kind === 'user' && entry.turn === turn)
      const theirs = last.find((entry) => entry.kind === 'assistant' && entry.turn === turn)
      const nowAt = this.now()
      if (mine !== undefined) {
        await this.appendInkContextNow({ at: nowAt, kind: 'user', text: mine.text, refs: [`U-${mine.seq}`] })
      }
      if (theirs !== undefined) {
        await this.appendInkContextNow({ at: nowAt, kind: 'assistant', text: theirs.text, refs: [`U-${theirs.seq}`] })
      }
    } catch {
      // 中间层上下文是增量，失败不影响回合结束
    }
    // 上下文 append 之后读它一次：产出候选，出口是收件箱（不阻塞回合）。
    this.scheduleConversationPass(turn)
    const now = this.now()
    const today = this.dayAt(now)
    const epoch = this.state.epoch
    const loops = [...this.state.loops.values()]

    for (const [id, status] of ageLoops(loops, { today, epoch })) {
      const loop = this.state.loops.get(id)
      await appendRecord(this.store, 'loops', { op: 'status', loopId: id, status, at: now })
      if (status === 'dormant') await this.deliverAgingPreview(loop, { epoch, today })
    }

    await this.expireDrafts({ today })

    const foldDay = this.pendingDayFold ?? (this.lastTurnDay !== null && today > this.lastTurnDay ? this.lastTurnDay : null)
    if (foldDay !== null) {
      const covered = this.state.briefings.some(
        (record) => record.day === foldDay && (record.kind === undefined || record.kind === 'auto-materials'),
      )
      if (!covered) await this.foldDayNow(foldDay)
      // 进程跨夜常驻时 detectGap 不会再跑，断点记录必须在这里补：否则盘外素材是死记录。
      const hasBreak = this.state.briefings.some((record) => record.kind === 'hard-break' && record.day === foldDay)
      if (!hasBreak) {
        await appendRecord(this.store, 'briefings', { kind: 'hard-break', day: foldDay, detectedDay: today, at: now })
      }
      await this.foldInkContextNow('day')
    }
    this.pendingDayFold = null
    this.lastTurnDay = this.lastTurnDay === null ? today : Math.max(this.lastTurnDay, today)

    // 「做了一堆事却没有分支承载」要让 M 看得见——不是规定它必须开分支，而是把这个事实摆出来。
    try {
      const toolCount = this.state.observations.filter((entry) => entry.kind === 'tool' && entry.turn === turn).length
      const coveredByBranch = [...this.state.branches.values()].some((branch) => branch.forkedAtTurn === turn && branch.status === 'open')
      this.lastWorkload = { turn, toolCount, coveredByBranch }
    } catch {
      this.lastWorkload = null
    }

    for (const id of overflowToDormant([...this.state.loops.values()], this.loopCap())) {
      await appendRecord(this.store, 'loops', { op: 'status', loopId: id, status: 'dormant', at: now })
    }

    // 收工信号：Ink 不替 Mind 写简报，只让它在下一轮看得见「用户刚才像在道别」。
    const lastUser = [...this.state.observations].reverse().find((entry) => entry.kind === 'user')
    if (lastUser !== undefined && Engine.FAREWELL.test(String(lastUser.text ?? ''))) {
      // finishTurn 本身在队列里：直接写，不再入队——再入队会等自己（收工自锁，实机踩到过）。
      await appendRecord(this.store, 'briefings', {
        kind: 'closing-signal',
        day: today,
        at: now,
        turn,
        quote: String(lastUser.text ?? '').slice(0, 120),
      })
      const hasMaterials = this.state.briefings.some(
        (record) => record.day === today && (record.kind === undefined || record.kind === null || record.kind === 'auto-materials'),
      )
      if (!hasMaterials) await this.foldDayNow(today)
      await this.foldInkContextNow('closing')
    }

    await this.recordObservation('turn-end', '', turn)
    // 回合结束后预装配下一轮 L3；用户下一句如果很快到，先用这份完成的版本。
    this.prepareL3()
  }

  /** 同一条开环只投递一次预览；投递内容以问题结尾（SPEC §3.3）。 */
  async deliverAgingPreview(loop, { epoch }) {
    for (const item of this.state.inbox.values()) {
      if (item.loopId === loop.id) return
    }
    const noteId = `D-${this.state.counters.note + 1}`
    const note = makeNote({
      id: noteId,
      kind: 'preview',
      claim: `「${loop.text}」已经悬了两天，还没合上`,
      why: 'aging:dormant-2d',
      refs: [loop.id],
      loops: [loop.id],
      conf: 'mid',
      question: asQuestion(loop),
      epoch,
      at: this.now(),
    })
    const errors = validateNote(note)
    if (errors.length > 0) return
    await appendRecord(this.store, 'notes', note)
    await appendRecord(this.store, 'inbox', {
      op: 'deliver',
      item: makeItem({
        id: `I-${this.state.counters.inbox + 1}`,
        noteId,
        loopId: loop.id,
        epoch,
        claim: note.claim,
        question: note.question,
        at: this.now(),
      }),
    })
  }

  // ── Mind 的窄工具面（由 tools.js 转接） ────────────────────────────────

  async addLoop(input) {
    const text = String(input.text ?? '').trim()
    if (text === '') throw new Error('开环必须有一句话')
    if (!LOOP_TYPES.includes(input.type)) throw new Error(`未知开环类型: ${input.type}`)
    let loop
    // 编号、记账、溢出折叠共用同一串行边界：并发登记不会拿到同一个 L-n。
    await this.enqueue(async () => {
      const at = this.now()
      loop = makeLoop({
        id: `L-${this.state.counters.loop + 1}`,
        text,
        type: input.type,
        pointer: input.pointer ?? null,
        closureCondition: input.closureCondition ?? null,
        turn: this.turn,
        epoch: this.state.epoch,
        at,
        ...(this.timeZone === null ? {} : { timeZone: this.timeZone }),
      })
      await appendRecord(this.store, 'loops', { op: 'create', loop })
      // 超限时按固定顺序折叠，不让模型裁量。
      for (const id of overflowToDormant([...this.state.loops.values()], this.loopCap())) {
        await appendRecord(this.store, 'loops', { op: 'status', loopId: id, status: 'dormant', at })
      }
    })
    return loop
  }

  async touchLoop(id) {
    const loop = this.state.loops.get(id)
    if (loop === undefined) throw new Error(`没有这条开环: ${id}`)
    const at = this.now()
    await this.enqueue(() =>
      appendRecord(this.store, 'loops', { op: 'touch', loopId: id, at, day: this.dayAt(at), turn: this.turn, epoch: this.state.epoch }),
    )
    return this.state.loops.get(id)
  }

  async closeLoop(id, { reason = null, by = 'mind' } = {}) {
    if (!this.state.loops.has(id)) throw new Error(`没有这条开环: ${id}`)
    await this.enqueue(() => appendRecord(this.store, 'loops', { op: 'close', loopId: id, at: this.now(), by, reason }))
    return this.state.loops.get(id)
  }

  async dropLoop(id, { reason = null, by = 'mind' } = {}) {
    if (!this.state.loops.has(id)) throw new Error(`没有这条开环: ${id}`)
    await this.enqueue(() => appendRecord(this.store, 'loops', { op: 'drop', loopId: id, at: this.now(), by, reason }))
    return this.state.loops.get(id)
  }

  listLoops() {
    return [...this.state.loops.values()].sort((a, b) => b.lastTouchedAt - a.lastTouchedAt)
  }

  /** 工作区事实的身份标签：会话级 F-n 只在本会话唯一，共享文件里会互相覆盖。 */
  workspaceFactTag() {
    const base = String(this.sessionId ?? 'session')
    return createHash('sha1').update(base).digest('hex').slice(0, 6)
  }

  /** 同一会话的共享事实序号：从本会话已见到的 F-<tag>-n 继续，重开后也不重复。 */
  nextWorkspaceFactId() {
    const tag = this.workspaceFactTag()
    const pattern = new RegExp(`^F-${tag}-(\\d+)$`, 'u')
    let max = 0
    for (const id of this.state.facts.keys()) {
      const match = pattern.exec(String(id))
      if (match !== null) max = Math.max(max, Number(match[1]))
    }
    return `F-${tag}-${max + 1}`
  }

  async addFact(input) {
    const scope = input.scope === 'workspace' ? 'workspace' : 'session'
    const fact = makeFact({
      // 先给占位；真正的编号在串行边界内分配，避免并发拿同一个。
      id: 'F-0',
      claim: input.claim,
      provenance: input.provenance,
      conf: input.conf,
      source: input.source ?? 'ink',
      validUntil: input.validUntil,
      epoch: this.state.epoch,
      at: this.now(),
    })
    const errors = validateFact(fact)
    if (errors.length > 0) throw new Error(errors.join('；'))
    fact.scope = scope

    // 不设条数上限，但重复的结论要立刻指出来（这是记事板行为的真正症状）。
    const similar = activeFacts(this.state.facts)
      .map((existing) => ({ id: existing.id, claim: existing.claim, score: similarity(fact.claim, existing.claim) }))
      .filter((entry) => entry.score >= 0.6)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3)

    await this.enqueue(async () => {
      fact.id = scope === 'workspace' ? this.nextWorkspaceFactId() : `F-${this.state.counters.fact + 1}`
      const record = { op: 'add', fact: { ...fact, scope } }
      if (scope === 'workspace' && this.shared !== null) {
        await appendSharedFact(this.shared, record)
        applyRecord(this.state, 'facts', record)
      } else {
        // 会话级：写本会话账本，别的会话看不见。
        await appendRecord(this.store, 'facts', record)
      }
    })
    return { ...fact, similar }
  }

  async reviseFact(id, patch) {
    if (!this.state.facts.has(id)) throw new Error(`没有这张事实卡: ${id}`)
    await this.enqueue(async () => {
      const record = { op: 'revise', factId: id, patch, at: this.now() }
      const scope = this.state.facts.get(id)?.scope ?? 'session'
      if (scope === 'workspace' && this.shared !== null) {
        await appendSharedFact(this.shared, record)
        applyRecord(this.state, 'facts', record) // 本会话视图同步，别让刚改的结论看不见
      } else {
        await appendRecord(this.store, 'facts', record)
      }
    })
    return this.state.facts.get(id)
  }

  async invalidateFact(id, reason) {
    if (!this.state.facts.has(id)) throw new Error(`没有这张事实卡: ${id}`)
    await this.enqueue(async () => {
      const record = { op: 'invalidate', factId: id, at: this.now(), reason }
      const scope = this.state.facts.get(id)?.scope ?? 'session'
      if (scope === 'workspace' && this.shared !== null) {
        await appendSharedFact(this.shared, record)
        applyRecord(this.state, 'facts', record)
      } else {
        await appendRecord(this.store, 'facts', record)
      }
    })
    return this.state.facts.get(id)
  }

  /**
   * 中间层自己的连续上下文（SPEC §3「常驻的是它的上下文，不是它的注意力」）。
   * 不重算：每次只是往尾部追加，尾部过长时折叠成头部（一次动作，两件产物）。
   */
  async appendInkContext(entry) {
    const clean = {
      at: entry.at ?? this.now(),
      kind: entry.kind,
      text: String(entry.text ?? '').replace(/\s+/gu, ' ').trim().slice(0, 200),
      refs: entry.refs ?? [],
    }
    if (clean.text === '') return
    // 已在队列里跑（finishTurn 等）就直接写，不再入队——再入队会等自己（自锁，踩过）。
    if (this._queueDepth > 0) return this.appendInkContextNow(clean)
    await this.enqueue(() => this.appendInkContextNow(clean))
  }

  /**
   * 动作笔记：Ink 做了什么（派发 / 自执行 / 合并 / 投递 / 监控 / 折叠）。
   * 与 note 不同：note 是决定/结论，action 是手笔。进它自己的上下文，不进 Mind 的 L3。
   */
  async recordAction({ action, target = null, result = null, refs = [] }) {
    const parts = [String(action ?? '').trim()]
    if (target !== null && String(target).trim() !== '') parts.push(String(target).trim())
    if (result !== null && String(result).trim() !== '') parts.push(String(result).trim())
    const text = parts.filter((part) => part !== '').join('｜')
    if (text === '') return null
    await this.appendInkContext({ kind: 'action', text, refs: Array.isArray(refs) ? refs : [] })
    return text
  }

  /** 事件驱动的折叠：话题结束 / 收工 / 跨天时把尾巴压进头部。容量只是护栏，不是触发器。 */
  async foldInkContext(reason) {
    if (this.state.inkTail.length === 0) return
    if (this._queueDepth > 0) return this.foldInkContextNow(reason)
    await this.enqueue(() => this.foldInkContextNow(reason))
  }

  /** 折叠本体：最老的一段压成头部摘要（确定性，不编造）。 */
  async foldInkContextNow(reason) {
    if (this.state.inkTail.length === 0) return
    // 折叠前去掉连续重复行（历史双写留下的），避免头部出现同一句话两次。
    const merged = []
    for (const item of this.state.inkTail) {
      const line = `- [${item.kind}] ${item.text}`
      if (merged.length > 0 && merged[merged.length - 1] === line) continue
      merged.push(line)
    }
    const combined = `${this.state.inkHead === '' ? '' : `${this.state.inkHead}\n`}${merged.join('\n')}`
    // 超长按整行截断：从行首开始，别让头部停在半句话中间。
    let head = combined
    if (head.length > DEFAULTS.inkHeadMaxChars) {
      head = head.slice(-DEFAULTS.inkHeadMaxChars)
      const boundary = head.indexOf('\n')
      head = boundary >= 0 ? head.slice(boundary + 1) : head
    }
    // applyRecord 会落 head 并清空 tail；这里不手动改状态，避免两份真相。
    await appendRecord(this.store, 'ink-context', { op: 'fold', head, at: this.now(), reason })
  }

  /**
   * 真正的写入。**不再入队**：finishTurn 本身就在队列里跑，再入队会与自己互相等待（自锁，踩过一次）。
   */
  async appendInkContextNow(clean) {
    // appendRecord 会经 applyRecord 把 entry 推进 inkTail —— 不要再手动 push，否则每条都存两遍。
    await appendRecord(this.store, 'ink-context', { op: 'entry', entry: clean, at: this.now() })
    // 容量只作护栏：超了就折，避免无限长；正常折叠由事件触发（SPEC §3：话题/事件驱动）。
    if (this.state.inkTail.length > DEFAULTS.inkTailLimit * 2) await this.foldInkContextNow('capacity-guard')
  }

  /** 给编译用的连续上下文：头部 + 尾部，就是 Ink 的「会话」。 */
  inkContext() {
    const tail = this.state.inkTail.map((item) => `- [${item.kind}] ${item.text}`).join('\n')
    return [this.state.inkHead, tail].filter((part) => part !== '').join('\n')
  }

  /**
   * 对话编译产出的结论与开环静默落账，不投收件箱待读预览（避免收件箱堵塞与 Mind 手工记账负担）。
   * 开环闭合权限仍在 Mind：疑似已解的开环只挂 suggestedClose 提示，由 L3 呈现给 Mind 决定。
   * 低置信闸门：模型自标 conf:"low" 的结论不静默落账，逐条投收件箱给用户过目（note 留痕
   * why: compile:low-confidence）；未标注与 mid/high 的结论照旧静默落账，行为零变化。
   */
  /** Ink 主动只读核验：挂到分支，不占用用户的试做授权。 */
  async applyInspection(inspection) {
    const branch = this.state.branches.get(inspection?.branch)
    if (branch === undefined || branch.status !== 'open') return null
    // 研究问题已为当前修订建立核验时，对话编译顺手产出的旧式 inspection 不能覆盖它，
    // 否则多材料范围会被单材料替换，界面也会显示错范围。
    const currentInquiry = branch.inquiry ?? null
    const existingInspection = branch.inspection ?? null
    if (
      currentInquiry !== null &&
      existingInspection !== null &&
      existingInspection.inquiryRevision !== undefined &&
      existingInspection.inquiryRevision === currentInquiry.revision &&
      inspection.inquiryRevision !== existingInspection.inquiryRevision
    ) {
      return null
    }
    await this.enqueue(() =>
      appendRecord(this.store, 'branches', {
        op: 'inspection',
        branchId: branch.id,
        inspection: {
          reason: inspection.reason ?? '',
          refs: Array.isArray(inspection.refs) ? inspection.refs : [],
          materials: Array.isArray(inspection.materials) ? inspection.materials.slice(0, 3) : [],
          contract: inspection.contract ?? null,
          ...(typeof inspection.question === 'string' ? { question: inspection.question.slice(0, 160) } : {}),
          ...(Number.isInteger(inspection.inquiryRevision) ? { inquiryRevision: inspection.inquiryRevision } : {}),
          ...(inspection.scope === 'workspace' ? { scope: 'workspace' } : {}),
          at: this.now(),
        },
        at: this.now(),
      }),
    )
    const updated = this.state.branches.get(branch.id)
    if (typeof this.onInspection === 'function') {
      try {
        this.onInspection(updated)
      } catch {
        /* 回调失败不改变判定 */
      }
    }
    return updated
  }

  /**
   * 记下一条研究问题。真正读材料仍复用现有只读核验：单份、用户原话授权、
   * 工具受限；有材料也不自动升级成写入/命令/联网/真实设备动作。
   */
  async applyInquiry(inquiry) {
    if (inquiry === null || typeof inquiry !== 'object') return null
    const branch = this.state.branches.get(inquiry?.branch)
    if (branch === undefined || branch.status !== 'open') return null
    const question = typeof inquiry.question === 'string' ? inquiry.question.trim().slice(0, 160) : ''
    const decisionImpact = typeof inquiry.decisionImpact === 'string' ? inquiry.decisionImpact.trim().slice(0, 160) : ''
    const refs = Array.isArray(inquiry.refs) ? inquiry.refs.filter((ref) => typeof ref === 'string' && ref.trim() !== '').slice(0, 4) : []
    if (question === '' || refs.length === 0) return null
    const effectiveImpact = decisionImpact || '可能改变当前判断'
    const materials = []
    for (const value of Array.isArray(inquiry.materials) ? inquiry.materials : []) {
      const material = typeof value === 'string' ? value.trim().slice(0, 300) : ''
      if (material !== '' && !materials.includes(material)) materials.push(material)
      if (materials.length >= 3) break
    }
    const existing = branch.inquiry ?? null
    const same = existing !== null && sameInquiry(existing, { question })
    // 不同分支各自保留一个研究题即可并行推进，不要求先合并或关闭别的分支。
    const at = this.now()
    const scope = typeof inquiry.scope === 'string' ? inquiry.scope.trim().slice(0, 160) : ''
    const stopWhen = typeof inquiry.stopWhen === 'string' ? inquiry.stopWhen.trim().slice(0, 160) : ''
    // 只有判断影响、出处、材料或停止条件真的变了，才算新前提；换一种说法不该让证据失效。
    const premiseChanged =
      !same ||
      existing.decisionImpact !== effectiveImpact ||
      JSON.stringify(existing.refs ?? []) !== JSON.stringify(refs) ||
      JSON.stringify(existing.materials ?? []) !== JSON.stringify(materials) ||
      (existing.scope ?? '') !== scope ||
      (existing.stopWhen ?? '') !== stopWhen
    if (same && !premiseChanged) {
      if (existing.question === question) return branch
      // 仅更新问题表述：保留修订号、结果与已有核验，不重新派发。
      await this.enqueue(() =>
        appendRecord(this.store, 'branches', {
          op: 'inquiry',
          branchId: branch.id,
          inquiry: { ...existing, question, at },
          at,
        }),
      )
      return this.state.branches.get(branch.id)
    }
    const revision = existing === null ? 1 : (existing.revision ?? 1) + 1
    // 逐份校验：只有用户在对话里点名（且落在工作区内）的材料才进入核验；
    // 没点名的材料保持未知，不会因为同组里有一份合法材料就顺带获得授权。
    const authorized = materials.filter((material) => this.resolveInspectionMaterial({ branchId: branch.id, material }) !== null)
    const hasInspectionJob = [...this.state.jobs.values()].some((job) => job.branchId === branch.id && job.mode === 'inspection')
    const workspaceResearch = materials.length === 0
    const willInspect = (workspaceResearch || authorized.length > 0) && !hasInspectionJob
    const record = {
      question,
      decisionImpact: effectiveImpact,
      refs,
      materials,
      scope,
      stopWhen,
      status: 'open',
      revision,
      observation: makeInquiryObservation({
        recordedAt: at,
        materialsAuthorized: authorized.length,
        inspectionAuthorized: willInspect,
        origin: inquiry.origin === 'ink-compile' ? 'ink-compile' : 'mind',
      }),
      at,
    }
    await this.enqueue(() => appendRecord(this.store, 'branches', { op: 'inquiry', branchId: branch.id, inquiry: record, at }))
    try {
      this.debugRecord('inquiry-plan', JSON.stringify({ branch: branch.id, revision, question, materials, authorized }))
    } catch {
      // 旁路记录失败不影响问题落账。
    }
    const updated = this.state.branches.get(branch.id)
    if (updated !== undefined && updated !== null && willInspect) {
      const applied = await this.applyInspection({
        branch: branch.id,
        reason: `研究：${effectiveImpact}`,
        refs,
        materials: authorized,
        contract: inquiryContract(record),
        question,
        inquiryRevision: revision,
        ...(workspaceResearch ? { scope: 'workspace' } : {}),
      })
      if (applied === null) {
        // 极端竞态下核验没能建立：把观测里的“已授权”改为事实上的 false。
        await this.recordInquiryObservation(branch.id, { inspectionAuthorized: false })
      }
    }
    return this.state.branches.get(branch.id)
  }

  /** 收到研究结果：只记「旧判断 → 证据 → 建议变化 → 仍未知」，不自动改事实。 */
  async applyInquiryJudgment(judgment) {
    if (judgment === null || typeof judgment !== 'object') return null
    const branch = this.state.branches.get(judgment?.branch)
    if (branch === undefined || branch.status !== 'open') return null
    const inquiry = branch.inquiry
    if (inquiry === null || inquiry === undefined || inquiry.status === 'closed') return null
    if (Number.isInteger(judgment.revision) && judgment.revision !== inquiry.revision) return null
    const refs = Array.isArray(judgment.refs) ? judgment.refs.filter((ref) => typeof ref === 'string' && ref.trim() !== '').slice(0, 4) : []
    const evidence = typeof judgment.evidence === 'string' ? judgment.evidence.trim().slice(0, 240) : ''
    const change = typeof judgment.change === 'string' ? judgment.change.trim().slice(0, 240) : ''
    if (refs.length === 0 || evidence === '' || change === '') return null
    const at = this.now()
    const prior = typeof judgment.prior === 'string' ? judgment.prior.trim().slice(0, 200) : ''
    const record = {
      prior,
      evidence,
      change,
      unknown: typeof judgment.unknown === 'string' ? judgment.unknown.trim().slice(0, 200) : '',
      verdict: ['supported', 'refuted', 'inconclusive'].includes(judgment.verdict) ? judgment.verdict : 'inconclusive',
      refs,
      revision: inquiry.revision,
      acknowledged: false,
      observation: {
        adviceChanged: judgmentChangesAdvice({ prior, change }),
        inquiryToJudgmentMs: Number.isFinite(inquiry?.observation?.recordedAt ?? inquiry?.at)
          ? Math.max(0, at - (inquiry?.observation?.recordedAt ?? inquiry.at))
          : null,
      },
      at,
    }
    const previous = branch.judgment
    if (
      previous !== null && previous !== undefined &&
      previous.revision === record.revision &&
      previous.evidence === record.evidence &&
      previous.change === record.change &&
      previous.verdict === record.verdict
    ) {
      return branch
    }
    await this.enqueue(() => appendRecord(this.store, 'branches', { op: 'inquiry-judgment', branchId: branch.id, judgment: record, at: record.at }))
    await this.enqueue(() =>
      appendRecord(this.store, 'branches', {
        op: 'inquiry',
        branchId: branch.id,
        inquiry: { ...inquiry, status: 'judged', at: record.at },
        at: record.at,
      }),
    )
    return this.state.branches.get(branch.id)
  }

  /** 把核验观测回填到研究问题记录（旧账本没有 observation 时按空对象合并）。 */
  async recordInquiryObservation(branchId, patch) {
    const branch = this.state.branches.get(branchId)
    if (branch === undefined || branch.inquiry === null || branch.inquiry === undefined) return null
    const at = this.now()
    await this.enqueue(() =>
      appendRecord(this.store, 'branches', {
        op: 'inquiry-observation',
        branchId,
        patch: patch ?? {},
        at,
      }),
    )
    return this.state.branches.get(branchId)
  }

  /** 只读核验任务真正启动后回填：是否启动与从问题落账起的耗时。 */
  async markInquiryInspectionStarted(branchId, { at = this.now(), jobId = null, revision = null } = {}) {
    const branch = this.state.branches.get(branchId)
    const inquiry = branch?.inquiry
    if (inquiry === null || inquiry === undefined || typeof inquiry !== 'object') return null
    // 迟到的旧修订核验启动不能记到当前问题头上。
    if (Number.isInteger(revision) && revision !== inquiry.revision) return null
    const observation = inquiry.observation ?? {}
    const recordedAt = Number.isFinite(observation.recordedAt)
      ? observation.recordedAt
      : Number.isFinite(inquiry.at) ? inquiry.at : null
    return this.recordInquiryObservation(branchId, {
      inspectionStarted: true,
      ...(jobId === null || jobId === undefined ? {} : { inspectionJobId: String(jobId) }),
      inquiryToInspectionStartMs: recordedAt === null ? null : Math.max(0, at - recordedAt),
    })
  }

  /** Mind 已在回复或判断里消化过这份研究结果；之后只在分支详情里看全文，不反复占 L3。 */
  async acknowledgeInquiryJudgment(branchId) {
    const branch = this.state.branches.get(branchId)
    if (branch === undefined || branch.status !== 'open') return null
    const judgment = branch.judgment
    if (judgment === null || judgment === undefined || judgment.acknowledged === true) return branch
    const at = this.now()
    await this.enqueue(() =>
      appendRecord(this.store, 'branches', {
        op: 'inquiry-judgment',
        branchId,
        judgment: { ...judgment, acknowledged: true, acknowledgedAt: at },
        at,
      }),
    )
    return this.state.branches.get(branchId)
  }

  /** Ink 对活跃意图的明确判断；最多一条，挂到分支上，不发新的通知。 */
  async applyTrialVerdict(trial) {
    const branch = this.state.branches.get(trial?.branch)
    if (branch === undefined || branch.status !== 'open') return null
    await this.enqueue(() =>
      appendRecord(this.store, 'branches', {
        op: 'verdict',
        branchId: branch.id,
        verdict: {
          verdict: trial.verdict,
          reason: trial.reason ?? '',
          refs: Array.isArray(trial.refs) ? trial.refs : [],
          contract: trial.contract ?? null,
          at: this.now(),
        },
        at: this.now(),
      }),
    )
    const updated = this.state.branches.get(branch.id)
    if (trial.verdict === 'try' && typeof this.onTrialVerdict === 'function') {
      try {
        this.onTrialVerdict(updated)
      } catch {
        /* 回调失败不改变判定 */
      }
    }
    return updated
  }

  async applyConversationCompile(parsed) {
    if (parsed === null || typeof parsed !== 'object') return null
    if (parsed.trial !== null && typeof parsed.trial === 'object') {
      await this.applyTrialVerdict(parsed.trial)
    }
    let createdBranch = null
    if (parsed.workBranch !== null && typeof parsed.workBranch === 'object') {
      createdBranch = await this.createBranchFromCompile(parsed.workBranch)
    }
    if (parsed.inquiry !== null && typeof parsed.inquiry === 'object') {
      const inquiry = parsed.inquiry.branch === 'new'
        ? { ...parsed.inquiry, branch: createdBranch?.id ?? '', origin: 'ink-compile' }
        : { ...parsed.inquiry, origin: 'ink-compile' }
      if (inquiry.branch !== '') await this.applyInquiry(inquiry)
    }
    if (parsed.judgment !== null && typeof parsed.judgment === 'object') {
      await this.applyInquiryJudgment(parsed.judgment)
    }
    if (parsed.inspection !== null && typeof parsed.inspection === 'object') {
      await this.applyInspection(parsed.inspection)
    }
    // 低置信闸门只作用于 claims：拿不准的结论改投收件箱，一条都不静默结算；loops / closedLoops 路径不变。
    const gated = []
    const settled = []
    for (const entry of parsed.claims ?? []) {
      const status = ['decided', 'evidence', 'suggestion', 'pending', 'constraint'].includes(entry?.status)
        ? entry.status
        : 'suggestion'
      // 缺省/未知状态 = 待确认，不静默落成已定结论。
      // 待确认/建议只留在对话里，不自动长成开环或事实；用户明确要求时再由 Mind 显式登记。
      if (status === 'suggestion' || status === 'pending') continue
      else if (entry?.conf === 'low') gated.push(entry)
      else settled.push(entry)
    }
    let lastPreview = null
    for (const entry of gated) {
      lastPreview = await this.deliverNote({
        kind: 'preview',
        why: 'compile:low-confidence',
        claim: `后台整理出一条没把握的结论：${entry.claim}`,
        question: '要不要立为已定结论？',
        conf: 'low',
        refs: Array.isArray(entry.refs) && entry.refs.length > 0 ? entry.refs : ['compile:conversation'],
        loops: [],
        branch: null,
        newConclusion: true,
      })
    }
    for (const entry of settled) {
      const sup = typeof entry.supersedes === 'string' ? entry.supersedes.trim() : ''
      if (/^F-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/u.test(sup) && this.state.facts.has(sup) && this.state.facts.get(sup)?.stale !== true) {
        await this.invalidateFact(sup, `被对话新结论取代：${entry.claim}`)
      }
      const duplicate = this.listFacts().some((existing) => similarity(entry.claim, existing.claim) >= 0.6)
      if (duplicate) continue
      await this.addFact({
        claim: entry.claim,
        provenance: Array.isArray(entry.refs) && entry.refs.length > 0 ? entry.refs : ['compile:conversation'],
        conf: entry.conf ?? 'low',
        source: 'ink',
        scope: 'session',
      })
    }
    for (const entry of parsed.loops ?? []) {
      if (entry.type !== 'awaiting-user') continue
      const active = this.listLoops().filter((loop) => loop.status === 'active')
      const duplicate = active.some((existing) => similarity(entry.text, existing.text) >= 0.5)
      if (duplicate) continue
      await this.addLoop({
        text: entry.text,
        type: entry.type,
        pointer: entry.pointer ?? null,
        closureCondition: entry.closureCondition || null,
      })
    }
    for (const loopId of parsed.closedLoops ?? []) {
      const loop = this.state.loops.get(loopId)
      if (loop !== undefined && loop.status === 'active') {
        const record = { op: 'suggest-close', loopId, at: this.now() }
        // 这里可能已在队列里（测试直调）：直接写，避免自锁。
        if (this._queueDepth > 0) await appendRecord(this.store, 'loops', record)
        else await this.enqueue(() => appendRecord(this.store, 'loops', record))
      }
    }
    // 本批没有可静默结算的内容时不再补一条空 absorb：低置信预览本身就是这次编译的留痕。
    const hasSettled =
      settled.length > 0 || (Array.isArray(parsed.loops) ? parsed.loops.length : 0) > 0 || (Array.isArray(parsed.closedLoops) ? parsed.closedLoops.length : 0) > 0
    if (!hasSettled && gated.length > 0) return lastPreview
    if (!hasSettled && parsed.trial !== null && typeof parsed.trial === 'object') return null
    if (!hasSettled && parsed.inspection !== null && typeof parsed.inspection === 'object') return null
    if (!hasSettled && parsed.workBranch !== null && typeof parsed.workBranch === 'object') return null
    if (!hasSettled && parsed.inquiry !== null && typeof parsed.inquiry === 'object') return null
    if (!hasSettled && parsed.judgment !== null && typeof parsed.judgment === 'object') return null
    if (settled.length === 0 && gated.length === 0 && (parsed.loops ?? []).length === 0 && (parsed.closedLoops ?? []).length === 0) return null
    const candidate = buildCandidateNote({ ...parsed, claims: settled })
    return this.deliverNote({
      ...candidate,
      kind: 'absorb',
      why: 'compile:conversation',
    })
  }

  /**
   * 当前生效的活跃开环上限：走 readConfig 解包 volatile 引用，
   * 设置页改完后无需重启即对后续判断生效。
   */
  loopCap() {
    const cap = Number(readConfig(this.config, 'activeLoopCap') ?? DEFAULTS.activeLoopCap)
    return Number.isFinite(cap) && cap > 0 ? cap : DEFAULTS.activeLoopCap
  }

  /**
   * 回合结束后的一次对话编译（SPEC §3.1 对话侧）：读自己的上下文，有把握的静默落账并记一条 absorb note；
   * 模型自标 conf:"low" 的结论走低置信闸门，投收件箱给用户过目。
   * 硬约束：没有可引用的原话不跑；失败静默（候选是增量，不打扰）。
   */
  /** 构造一次编译输入：优先 inkTail；tail 已被折叠清空时从 observations 按账本补读。 */
  buildConversationPassInput(turn) {
    if (this.ctx === null || readConfig(this.config, 'conversationCompile') === false) return null
    let utterances = this.state.inkTail
      .filter((entry) => /^U-\d+$/u.test(String(entry.refs?.[0] ?? '')))
      .map((entry) => ({ id: entry.refs[0], role: entry.kind, text: entry.text }))
    if (!utterances.some((entry) => entry.role === 'user')) {
      // 收工/容量折叠后可能只剩新追加的助手话语；补回用户原话。
      utterances = this.state.observations
        .filter((entry) => entry.kind === 'user' || entry.kind === 'assistant')
        .slice(-8)
        .map((entry) => ({ id: `U-${entry.seq}`, role: entry.kind, text: String(entry.text ?? '') }))
    }
    if (utterances.length === 0) return null
    const facts = this.listFacts()
      .filter((fact) => fact.stale !== true)
      .slice(-12)
      .map((fact) => ({ id: fact.id, claim: fact.claim }))
    const loops = this.listLoops()
      .filter((loop) => loop.status === 'active')
      .slice(0, 12)
      .map((loop) => ({ id: loop.id, text: loop.text }))
    const activeBranches = this.listBranches()
      .filter((branch) => branch.status === 'open')
      .map((branch) => ({
        branch: branch.id,
        label: branch.label,
        summary: branch.summary,
        intent: branch.intent ?? null,
        inspection: branch.inspection ?? null,
        inquiry: branch.inquiry ?? null,
        judgment: branch.judgment ?? null,
        agreed: branch.intent?.agreed === true,
        premise: branch.context?.premise ?? '',
        quotes: Array.isArray(branch.context?.quotes) ? branch.context.quotes.slice(-4) : [],
      }))
    const intents = activeBranches.filter((branch) => branch.intent !== null && branch.intent !== undefined)
    const latestUser = [...this.state.observations].reverse().find((entry) => entry.kind === 'user')
    const history = this.relevantHistory(latestUser?.text ?? '', { limit: 8 })
    return {
      turn,
      utterances,
      history,
      contextText: this.inkContext(),
      facts,
      loops,
      intents,
      branches: activeBranches,
      onSkip: (reason) => this.debugRecord('conversation-compile', reason),
    }
  }

  mergeConversationPassInputs(existing, incoming) {
    const byId = new Map()
    for (const entry of [...(existing.utterances ?? []), ...(incoming.utterances ?? [])]) {
      byId.set(entry.id, entry)
    }
    const utterances = [...byId.values()].sort((a, b) => Number(String(a.id).slice(2)) - Number(String(b.id).slice(2)))
    const historyById = new Map([...(existing.history ?? []), ...(incoming.history ?? [])].map((entry) => [entry.id, entry]))
    const history = [...historyById.values()].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
    return {
      ...existing,
      ...incoming,
      utterances,
      history,
      // 上下文用最新一次；原话集合保留两轮并集。
      contextText: incoming.contextText || existing.contextText,
    }
  }

  scheduleConversationPass(turn) {
    const payload = this.buildConversationPassInput(turn)
    if (payload === null) return
    if (this._conversationPassBusy === true) {
      // 快发下一句时不能把后到的一轮直接丢掉：把输入本身留住，fold 清空 tail 也不影响。
      // 不是覆盖：第 3 轮紧接着来时，和第 2 轮的 pending 按原话 ID 合并。
      this._conversationPassPending = this._conversationPassPending === null
        ? payload
        : this.mergeConversationPassInputs(this._conversationPassPending, payload)
      this.debugRecord('conversation-compile', `deferred:${turn}`)
      return
    }
    this.startConversationPass(payload)
  }

  startConversationPass(payload) {
    this._conversationPassBusy = true
    void this.runConversationPass(payload)
      .catch(() => undefined)
      .finally(() => {
        this._conversationPassBusy = false
        const pending = this._conversationPassPending
        this._conversationPassPending = null
        if (pending !== null) this.startConversationPass(pending)
      })
  }

  /** 单独抽出，方便测试「忙时排队」；生产路径仍走 compileConversation。 */
  async runConversationPass(payload) {
    const { utterances, contextText, facts, loops, intents = [], branches = [], history = [], onSkip } = payload
    const parsed = await compileConversation({
      ctx: this.ctx,
      engine: this,
      config: this.config,
      warn: this.warn,
      utterances,
      contextText,
      facts,
      loops,
      intents,
      branches,
      history,
      onSkip,
    })
    if (parsed === null) return
    this.debugRecord('conversation-compile', `ok:${parsed.claims.length}:${parsed.loops.length}:${(parsed.closedLoops ?? []).length}:history${history.length}`)
    await this.applyConversationCompile(parsed)
  }

  /** Extra 展示层：Mind 提交一份 view spec（渲染在「视图」页，不占对话与 L3）。 */
  async pushWidget(spec) {
    await this.enqueue(() => appendRecord(this.store, 'widgets', { op: 'show', spec, at: this.now() }))
    return { ok: true, widgets: this.state.widgets.length }
  }

  async clearWidgets() {
    await this.enqueue(() => appendRecord(this.store, 'widgets', { op: 'clear', at: this.now() }))
    return { ok: true }
  }

  listWidgets() {
    return [...this.state.widgets]
  }

  /** 只为排障留痕：不进上下文、不进决定账，落 ink-debug 日志。 */
  debugRecord(kind, reason) {
    try {
      void appendRecord(this.store, 'ink-debug', {
        at: this.now(),
        kind,
        reason: String(reason ?? '').slice(0, 300),
      }).catch(() => undefined)
    } catch {
      // 排障通道本身不能制造故障。
    }
  }

  /** 本轮有没有真人的话（SPEC §1.10：无人值守不 commit）。 */
  hadUserInputThisTurn() {
    const turn = this.turn
    return this.state.observations.some((entry) => entry.kind === 'user' && entry.turn === turn)
  }

  /** 事实卡的「重量」：条数、字节、近期增量、疑似重复。不设上限，只让它看得见。 */
  factStats() {
    const facts = this.listFacts()
    const bytes = facts.reduce((sum, fact) => {
      const provenance = Array.isArray(fact.provenance) ? fact.provenance.join('') : ''
      return sum + Buffer.byteLength(`${fact.claim}${provenance}`, 'utf8')
    }, 0)
    const day = 24 * 60 * 60 * 1000
    const recent = facts.filter((fact) => this.now() - (fact.revisedAt ?? fact.createdAt ?? 0) <= 7 * day).length
    const duplicates = []
    for (let i = 0; i < facts.length; i += 1) {
      for (let j = i + 1; j < facts.length; j += 1) {
        const score = similarity(facts[i].claim, facts[j].claim)
        if (score >= 0.7) duplicates.push({ a: facts[i].id, b: facts[j].id, score: Number(score.toFixed(2)) })
      }
    }
    return { active: facts.length, bytes, recent, duplicates: duplicates.slice(0, 5) }
  }

  listFacts() {
    // 别的窗口刚写的事实，这里补读一次就能看见（不需要重开会话）。
    for (const record of readSharedFactsSince(this.shared)) applyRecord(this.state, 'facts', record)
    return activeFacts(this.state.facts)
  }

  inboxItemWithBranch(item) {
    if (item.branchId) return item
    const jobId = this.state.loops.get(item.loopId)?.pointer
    const branchId = this.state.jobs.get(jobId)?.branchId
    return branchId ? { ...item, branchId } : item
  }

  inboxView({ all = false, includeDeferred = all } = {}) {
    const activeLoopIds = new Set(activeLoops(this.listLoops()).map((loop) => loop.id))
    return selectView([...this.state.inbox.values()].map((item) => this.inboxItemWithBranch(item)), {
      currentEpoch: this.state.epoch,
      activeLoopIds,
      all,
      includeDeferred,
    })
  }

  /** 三区视图：unread（默认待读）/ history（已读、压后台、被合并）/ starred（星标）。 */
  inboxZone(zone) {
    const items = [...this.state.inbox.values()].map((item) => this.inboxItemWithBranch(item))
    if (zone === 'starred') {
      return items.filter((item) => item.status === 'starred').sort((a, b) => b.createdAt - a.createdAt)
    }
    if (zone === 'history') {
      return items
        .filter((item) => item.status === 'read' || item.status === 'deferred' || item.status === 'superseded' || item.status === 'answered')
        .sort((a, b) => b.createdAt - a.createdAt)
    }
    return this.inboxView({ all: true, includeDeferred: false }).previews.map((entry) => entry.item)
  }

  /** 展开一条收件箱条目：从账本取回它的 note（brief + detail）。 */
  async openInboxItem(id) {
    const item = this.state.inbox.get(id)
    if (item === undefined) throw new Error(`没有这条收件箱条目: ${id}`)
    const note = item.noteId === null ? undefined : this.state.notes.find((entry) => entry.id === item.noteId)
    const detailRef = note?.detailRef ?? null
    // 指针指向详情仓时按需读回；短详情仍内联在 note 里，原样返回。
    const detail = detailRef === null ? (note?.detail ?? null) : await this.readDetailText(detailRef)
    return { item: this.inboxItemWithBranch(item), note: note ?? null, detailRef, detail }
  }

  markInbox(id, action) {
    if (!this.state.inbox.has(id)) throw new Error(`没有这条收件箱条目: ${id}`)
    return this.enqueue(() => appendRecord(this.store, 'inbox', { op: action, itemId: id, at: this.now() }))
  }

  /**
   * 原子回答一条带问询的收件箱条目：一次落账写清 retry|skip|wait，
   * 同时把关联作业的 pendingQuestion 记成已答（不改 superseded 等非问询状态）。
   * 幂等：已答过的条目再答只回 already:true，不再追加账本。
   */
  async answerInbox(itemId, { decision, note = null, jobId = null } = {}) {
    return this.enqueue(async () => {
      const item = this.state.inbox.get(itemId)
      if (item === undefined) throw new Error(`没有这条收件箱条目: ${itemId}`)
      if (item.question === null || item.question === undefined) throw new Error('这条没有问询，不需要回答')
      if (!INBOX_ANSWERS.includes(decision)) throw new Error(`未知回答决定: ${decision}（只接受 retry|skip|wait）`)
      if (item.answer !== null && item.answer !== undefined) {
        return { item, already: true, decision: item.answer.decision }
      }
      if (item.status === 'superseded') throw new Error('这条已被结果收尾，不需要回答')
      const at = this.now()
      const answer = { decision, note, jobId, at, by: 'mind' }
      await appendRecord(this.store, 'inbox', { op: 'answer', itemId, answer })
      // 关联挂起问句：同一条 note 上的 pendingQuestion 记下已答。队列内直接落账，不再入队（避免自锁）。
      for (const job of [...this.state.jobs.values()]) {
        const pending = job.pendingQuestion
        if (pending === null || pending === undefined) continue
        if (pending.noteId === null || pending.noteId === undefined) continue
        if (item.noteId === null || pending.noteId !== item.noteId) continue
        await appendRecord(this.store, 'jobs', {
          op: 'update',
          jobId: job.id,
          patch: { pendingQuestion: { ...pending, answeredAt: at, answer } },
          at,
        })
      }
      if (typeof jobId === 'string' && jobId !== '' && this.state.jobs.has(jobId)) {
        await appendRecord(this.store, 'jobs', { op: 'update', jobId, patch: { answerRef: { itemId, decision } }, at })
      }
      return { item: this.state.inbox.get(itemId), already: false, decision }
    })
  }

  // ── 派发与投递 ────────────────────────────────────────────────────────

  async addJob(job) {
    const at = this.now()
    await this.enqueue(() => appendRecord(this.store, 'jobs', { op: 'create', job: { ...job, createdAt: at } }))
    // 任务属于哪条分支，在创建时就定下来：鱼骨的肋骨不是后挂的。
    if (typeof job?.branchId === 'string' && this.state.branches.has(job.branchId)) {
      await this.attachJobToBranch(job.branchId, job.id)
    }
    return job
  }

  async updateJob(jobId, patch) {
    await this.enqueue(() => appendRecord(this.store, 'jobs', { op: 'update', jobId, patch, at: this.now() }))
    return this.state.jobs.get(jobId)
  }

  listJobs() {
    return [...this.state.jobs.values()]
  }

  /** 接受账本 id（J-1）或宿主原生作业 id；返回账本 id，找不到时原样返回。 */
  resolveJobId(jobId) {
    const id = String(jobId ?? '')
    if (this.state.jobs.has(id)) return id
    for (const job of this.state.jobs.values()) {
      if (job?.nativeJobId === id) return String(job.id)
    }
    return id
  }

  /**
   * 在途作业的统一视图（status / L3 / 简报 / 右栏快照共用同一份）。
   * 只收「还活着」的作业：running / stalled / timeout 且结果尚未晚到。
   * 运行时细节（最后动静、最近文件）从 host 注入的 jobRuntime 取；没有就是 null，不猜。
   */
  liveJobs(now = this.now()) {
    const items = []
    for (const job of this.state.jobs.values()) {
      if (job.lateAfterTimeout === true) continue
      if (job.state !== 'running' && job.state !== 'stalled' && job.state !== 'timeout') continue
      const startedAt = Number(job.startedAt ?? job.createdAt ?? now)
      const runtime = this.jobRuntime?.inspect?.(job.id) ?? null
      const lastActivityAt = runtime?.lastActivityAt ?? null
      items.push({
        id: job.id,
        nativeJobId: job.nativeJobId ?? null,
        label: job.label ?? job.id,
        branchId: job.branchId ?? null,
        state: job.state,
        startedAt,
        elapsedSec: Math.max(0, Math.floor((now - startedAt) / 1000)),
        overdueAt: job.overdueAt ?? null,
        overdueSec: job.overdueAt === null || job.overdueAt === undefined
          ? 0
          : Math.max(0, Math.floor((now - job.overdueAt) / 1000)),
        lastActivityAt,
        lastActivitySecondsAgo: lastActivityAt === null
          ? null
          : Math.max(0, Math.floor((now - lastActivityAt) / 1000)),
        lastFile: runtime?.lastFile ?? null,
        lastLogLine: runtime?.lastLogLine ?? null,
        stopAvailable: typeof this.jobRuntime?.cancel === 'function',
        lateAfterTimeout: false,
      })
    }
    const rank = { stalled: 0, timeout: 1, running: 2 }
    items.sort((a, b) => (rank[a.state] - rank[b.state]) || (b.startedAt - a.startedAt))
    return items
  }

  /** 一次工具调用就能回答「谁在跑、跑了多久、能不能停」。 */
  jobReport(now = this.now()) {
    const items = this.liveJobs(now)
    return {
      live: items.length,
      running: items.filter((job) => job.state === 'running').length,
      stalled: items.filter((job) => job.state === 'stalled').length,
      overdue: items.filter((job) => job.overdueAt !== null && job.overdueAt !== undefined).length,
      timeoutPending: items.filter((job) => job.state === 'timeout').length,
      stopAvailable: typeof this.jobRuntime?.cancel === 'function',
      items: items.slice(0, 5),
    }
  }

  jobTail(jobId, lines = 20) {
    if (typeof jobId !== 'string' || jobId === '') throw new Error('tail 需要 jobId')
    if (typeof this.jobRuntime?.tail !== 'function') throw new Error('当前宿主不支持读取作业输出')
    const count = Math.max(1, Math.min(200, Number(lines) || 20))
    return this.jobRuntime.tail(this.resolveJobId(jobId), count)
  }

  async cancelJob(jobId, reason = null) {
    if (typeof jobId !== 'string' || jobId === '') throw new Error('cancel 需要 jobId')
    const id = this.resolveJobId(jobId)
    const job = this.state.jobs.get(id)
    if (job === undefined) throw new Error(`没有这个作业：${jobId}`)
    if (job.state !== 'running' && job.state !== 'stalled' && job.state !== 'timeout') {
      throw new Error(`作业 ${id} 已经结束（${job.state}），不需要取消`)
    }
    if (typeof this.jobRuntime?.cancel !== 'function') {
      throw new Error('当前宿主不支持取消：缺少子会话控制句柄')
    }
    const receipt = await this.jobRuntime.cancel(id, { reason })
    await this.recordAction({
      action: '取消作业',
      target: `O-${id}`,
      result: reason === null || reason === undefined ? '按请求停住' : String(reason).slice(0, 120),
      refs: [id],
    }).catch(() => undefined)
    return receipt
  }

  /**
   * 纠偏桥：把一句话送到仍在运行的子会话（宿主句柄 jobRuntime.steer）。
   * 只转交，不替 Mind 判断方向；apply=next_step 在下一个 step 边界生效，
   * apply=immediate 由宿主先插话再中断当前步。没有句柄时明确报不支持，不假装成功。
   */
  async steerJob(jobId, message, { apply = 'next_step' } = {}) {
    const id = this.resolveJobId(jobId)
    const job = this.state.jobs.get(id)
    if (job === undefined) throw new Error(`没有这个作业：${jobId}`)
    if (job.state !== 'running' && job.state !== 'stalled' && job.state !== 'timeout') {
      throw new Error(`作业 ${id} 已经结束（${job.state}），不需要纠偏`)
    }
    if (job.childId === null || job.childId === undefined) {
      throw new Error(`作业 ${id} 没有子会话，不能纠偏`)
    }
    const text = typeof message === 'string' ? message.trim() : ''
    if (text === '') throw new Error('纠偏消息不能为空')
    if (apply !== 'next_step' && apply !== 'immediate') {
      throw new Error(`未知纠偏方式: ${apply}（只接受 next_step|immediate）`)
    }
    if (typeof this.jobRuntime?.steer !== 'function') {
      throw new Error('当前宿主不支持纠偏：缺少子会话纠偏句柄')
    }
    // 账本由 operator 侧记（带 messageId）；这里只做桥，避免同一动作写两笔。
    return this.jobRuntime.steer(id, text, { apply })
  }

  /** 晚到结果收尾：同开环上还没回答的超时问句显式标 superseded（不静默消失）。 */
  async supersedeLoopInbox(loopId, by = 'late-result') {
    if (typeof loopId !== 'string' || loopId === '') return 0
    let count = 0
    for (const item of this.state.inbox.values()) {
      if (item.loopId !== loopId || item.status !== 'unread') continue
      await this.enqueue(() => appendRecord(this.store, 'inbox', { op: 'supersede', itemId: item.id, by, at: this.now() }))
      count += 1
    }
    return count
  }

  /** L3 的在途作业行：独立预算、最多两行，排在简报预算之前。 */
  l3JobLines(now = this.now()) {
    const out = []
    let used = 0
    for (const job of this.liveJobs(now)) {
      if (job.state === 'running' && job.elapsedSec < 60) continue
      const minutes = Math.max(1, Math.round(job.elapsedSec / 60))
      const label = this.shortLabel(job.label, 18)
      const stop = job.stopAvailable ? '；可取消' : '；无停止入口'
      const activity = job.lastActivitySecondsAgo === null
        ? ''
        : `；最后动静 ${Math.max(0, Math.round(job.lastActivitySecondsAgo / 60))} 分钟前`
      let line
      if (job.state === 'stalled') {
        const idle = Math.max(1, Math.round((job.lastActivitySecondsAgo ?? 0) / 60))
        line = `[作业] ${job.id}「${label}」${idle} 分钟没新动静，仍在跑${stop}`
      } else if (job.state === 'timeout') {
        line = `[作业] ${job.id}「${label}」已超硬预算（${minutes} 分钟），结果可能晚到${stop}`
      } else if (job.overdueSec > 0) {
        line = `[作业] ${job.id}「${label}」已跑 ${minutes} 分钟（超预算 ${Math.max(1, Math.round(job.overdueSec / 60))} 分钟）${activity}${stop}`
      } else {
        line = `[作业] ${job.id}「${label}」已跑 ${minutes} 分钟${activity}${stop}`
      }
      if (line.length > 120) line = `${line.slice(0, 119)}…`
      if (out.length >= 2) break
      if (used > 0 && used + line.length > L3_JOB_CHARS) break
      out.push(line)
      used += line.length
    }
    return out
  }

  /** 缓存键：作业状态/分钟桶变化时，已跑时长才会从回合结束的旧值更新。 */
  l3JobsBucket(now = this.now()) {
    return this.liveJobs(now)
      .map((job) => `${job.id}:${job.state}:${Math.floor(job.elapsedSec / 60)}:${Math.floor(job.overdueSec / 60)}`)
      .join('|')
  }

  /** 简报 progress 取样：跳过招呼语与纯标记行，取一个有信息量的段落首行。 */
  briefSampleLine(text) {
    for (const paragraph of String(text ?? '').split(/\n{2,}/u)) {
      for (const rawLine of paragraph.split('\n')) {
        const line = rawLine.trim()
        if (line === '') continue
        if (/^[^\p{L}\p{N}]*Ciallo[^\p{L}\p{N}]*$/iu.test(line)) continue
        if (/^[-*#>`\s]+$/u.test(line)) continue
        const cleaned = line.replace(/^[-*#>`\s]+/u, '').trim()
        if (cleaned !== '') return cleaned.slice(0, 80)
      }
    }
    return ''
  }

  /**
   * 投递一条 note。kind=preview 时同时进收件箱；同一开环只保留一条待读，
   * 后来的把前一条标 superseded（SPEC §3.3）。
   */
  async deliverNote(input, { blocking = false } = {}) {
    // 长详情不进账本正文：先落详情仓，note 只留指针（SPEC §2.2「账本是数据，上下文只是索引」）。
    let payload = input
    if (typeof input?.detail === 'string' && input.detail.length > DEFAULTS.detailInlineMaxChars) {
      const entry = await this.storeDetail({
        text: input.detail,
        kind: 'note-detail',
        refs: input.refs ?? [],
        loops: input.loops ?? [],
        branch: input.branch ?? null,
        jobId: input.jobId ?? null,
      })
      payload = { ...input, detail: entry.preview, detailRef: entry.hash }
    }
    return this.enqueue(async () => {
      const note = makeNote({
        id: `D-${this.state.counters.note + 1}`,
        epoch: this.state.epoch,
        at: this.now(),
        ...payload,
      })
      const errors = validateNote(note)
      if (errors.length > 0) throw new Error(`note 不成立：${errors.join('；')}`)
      await appendRecord(this.store, 'notes', note)
      try {
        await this.appendInkContext({ kind: 'note', text: `${note.kind}｜${note.claim}`, refs: [note.id] })
      } catch {
        // 上下文是增量：失败不影响决定落账。
      }
      const deliverable = note.kind === 'preview' || (blocking && note.kind === 'hold')
      if (!deliverable) return note

      const loopId = note.kind === 'preview' ? note.loops[0] ?? null : null
      const branchId = typeof note.branch === 'string' ? note.branch : null
      for (const item of this.state.inbox.values()) {
        const sameAnchor =
          (loopId !== null && item.loopId === loopId) ||
          (note.kind === 'preview' && loopId === null && branchId !== null && item.branchId === branchId && !item.blocking)
        if (sameAnchor && (item.status === 'unread' || item.status === 'deferred')) {
          await appendRecord(this.store, 'inbox', { op: 'supersede', itemId: item.id, at: this.now() })
        }
      }
      await appendRecord(this.store, 'inbox', {
        op: 'deliver',
        item: makeItem({
          id: `I-${this.state.counters.inbox + 1}`,
          noteId: note.id,
          loopId,
          branchId,
          epoch: note.epoch,
          claim: note.claim,
          question: note.question,
          blocking,
          newConclusion: note.newConclusion === true,
          at: this.now(),
        }),
      })
      return note
    })
  }

  // ── 交接简报与跨天恢复（SPEC §5.3 / §5.5） ──────────────────────────

  /** 最近一份「主体」简报；隔夜更新与盘外素材都不算主体（SPEC §5.3）。 */
  latestBriefing() {
    for (let index = this.state.briefings.length - 1; index >= 0; index -= 1) {
      const record = this.state.briefings[index]
      if (record.kind === undefined || record.kind === null) return record
    }
    return null
  }

  briefingMaterials() {
    const loops = this.listLoops()
    const running = this.liveJobs()
    return {
      activeLoops: loops
        .filter((loop) => loop.status === 'active')
        .map((loop) => ({ id: loop.id, text: loop.text, closureCondition: loop.closureCondition })),
      dormant: loops.filter((loop) => loop.status === 'dormant').length,
      running: running.map((job) => ({
        id: job.id,
        label: job.label,
        state: job.state,
        elapsedSec: job.elapsedSec,
        lastActivitySecondsAgo: job.lastActivitySecondsAgo,
        stopAvailable: job.stopAvailable,
      })),
      drafts: this.listDrafts().map((draft) => ({ id: draft.id, title: draft.title, conf: draft.conf })),
      inboxPending: this.inboxView({ all: true }).previews.length,
    }
  }

  /** Mind 自己写简报；Ink 只存。五段：推进/开环/在跑/草稿/下步（SPEC §5.3）。 */
  async saveBriefing(input) {
    const fields = {}
    for (const key of ['progress', 'loops', 'running', 'drafts', 'next']) {
      fields[key] = String(input?.[key] ?? '').trim()
    }
    if (fields.progress === '' && fields.next === '') {
      throw new Error('简报至少要有"推进"或"下步"，否则明天的你会认不出自己')
    }
    const total = fields.progress.length + fields.loops.length + fields.running.length + fields.drafts.length + fields.next.length
    if (total > DEFAULTS.briefingMaxChars) {
      throw new Error(`简报超过一屏（${total} 字 > ${DEFAULTS.briefingMaxChars}），重新折一次再写`)
    }
    const record = { day: this.dayAt(this.now()), at: this.now(), ...fields }
    await this.enqueue(() => appendRecord(this.store, 'briefings', record))
    return record
  }

  /** 话题 epoch 由 Mind 判定（SPEC §4.6）；Ink 只负责记账与过期标记。 */
  async advanceEpoch({ note = null } = {}) {
    const next = this.state.epoch + 1
    const seq = this.state.counters.obs + 1
    await this.enqueue(() =>
      appendRecord(this.store, 'observations', {
        seq,
        at: this.now(),
        day: this.dayAt(this.now()),
        turn: this.turn,
        kind: 'epoch',
        epoch: next,
        text: note === null ? `话题 epoch → ${next}` : `话题 epoch → ${next}：${String(note).slice(0, 200)}`,
      }),
    )
    this.state.counters.obs = seq
    // 话题 epoch 前进 = 这一段可以收了：折叠由事件驱动，不看条数。
    await this.foldInkContext('epoch')
    return { epoch: next }
  }

  /** 给客户端的后台快照（session projection 的 wire view 用）。只放指针与短文本。 */
  backstageSnapshot() {
    const loops = this.listLoops()
    const facts = this.listFacts()
    const view = this.inboxView({ all: false })
    const running = [...this.state.jobs.values()].filter((job) => job.state === 'running')
    const tail = (this.state.inkTail ?? []).slice(-12).map((entry) => ({
      kind: entry.kind,
      text: String(entry.text ?? '').slice(0, 160),
      refs: entry.refs ?? [],
      at: entry.at ?? null,
    }))
    const candidates = this.state.notes
      .filter((note) => note.why === 'compile:conversation')
      .slice(-5)
      .map((note) => ({ id: note.id, claim: note.claim, question: note.question ?? null, at: note.at ?? null }))
    return {
      inkContext: {
        head: String(this.state.inkHead ?? '').slice(-2000),
        headChars: String(this.state.inkHead ?? '').length,
        headMax: DEFAULTS.inkHeadMaxChars,
        tail,
        tailCount: (this.state.inkTail ?? []).length,
      },
      candidates,
      // 所见视图的 L3 数据面：与注入 Mind 的 miopiik:l3 同一次装配、同一段原文。
      l3: (() => {
        const current = this.l3Snapshot()
        const landed = this.l3Landed
        const evaluated = this.l3Injected
        if (landed === null && this.l3LandedCleared) {
          return {
            ...current,
            text: '',
            sections: { facts: [], loops: [], inbox: [] },
            sectionsSource: 'host-cleared',
            injectedAt: null,
            landedAt: null,
            evaluatedAt: evaluated?.generatedAt ?? null,
            source: 'host-cleared',
            version: null,
            currentVersion: this.state.l3Version ?? 0,
            lagging: current.text !== '',
          }
        }
        const shown = landed ?? evaluated ?? current
        const text = shown.text ?? ''
        return {
          ...(landed !== null && evaluated !== null && evaluated.text === landed.text ? evaluated : current),
          ...shown,
          text,
          injectedAt: landed?.at ?? null,
          landedAt: landed?.at ?? null,
          evaluatedAt: evaluated?.generatedAt ?? null,
          source: landed !== null ? 'host-landed' : evaluated !== null ? 'provider-evaluated' : 'current',
          sectionsSource: landed !== null
            ? (evaluated !== null && evaluated.text === landed.text ? 'evaluated' : 'current')
            : evaluated !== null ? 'evaluated' : 'current',
          version: shown.version ?? null,
          currentVersion: this.state.l3Version ?? 0,
          lagging: text !== current.text,
        }
      })(),
      view: { widgets: this.listWidgets().slice(-3) },
      epoch: this.state.epoch,
      day: this.dayAt(this.now()),
      loops: {
        active: loops
          .filter((loop) => loop.status === 'active')
          .slice(0, 8)
          .map((loop) => ({ id: loop.id, text: loop.text, type: loop.type })),
        activeCount: loops.filter((loop) => loop.status === 'active').length,
        dormant: loops.filter((loop) => loop.status === 'dormant').length,
        closed: loops.filter((loop) => loop.status === 'closed' || loop.status === 'dropped').length,
      },
      facts: {
        active: facts.length,
        bytes: facts.reduce((sum, fact) => sum + Buffer.byteLength(`${fact.claim}${(fact.provenance ?? []).join('')}`, 'utf8'), 0),
        items: facts.slice(0, 12).map((fact) => ({ id: fact.id, claim: fact.claim, conf: fact.conf, source: fact.source, scope: fact.scope ?? 'session' })),
      },
      inbox: {
        pending: view.previews.length + view.hiddenCount,
        previews: view.previews.map((entry) => ({
          id: entry.item.id,
          tier: ['T0', 'T1', 'T2', 'T3'][entry.tier],
          claim: entry.item.claim,
          question: entry.item.question,
        })),
      },
      jobs: (() => {
        const live = this.liveJobs()
        return {
          running: live.filter((job) => job.state === 'running').length,
          live: live.length,
          items: live.slice(0, 5).map((job) => ({
            id: job.id,
            label: job.label,
            state: job.state,
            elapsedSec: job.elapsedSec,
          })),
        }
      })(),
      letter: (() => {
        const briefing = this.latestBriefing()
        if (briefing === null) return null
        const updates = this.state.briefings.filter(
          (record) => record.kind === 'overnight' && record.afterBriefingAt === briefing.at,
        )
        return {
          day: briefing.day,
          progress: briefing.progress ?? '',
          loops: briefing.loops ?? '',
          running: briefing.running ?? '',
          drafts: briefing.drafts ?? '',
          next: briefing.next ?? '',
          updates: updates.map((update) => ({ at: update.at, text: update.text })),
        }
      })(),
      drafts: {
        open: this.listDrafts().length,
        items: this.listDrafts().slice(0, 5).map((draft) => ({ id: draft.id, title: draft.title, conf: draft.conf })),
      },
      /**
       * 鱼骨图的原始数据（客户端只做布局，不做语义判断）：
       * 主干 = 有用户发言的轮次；分支 = 分叉点、任务、汇回点。
       */
      graph: (() => {
        // 按事件建模：只有分叉、汇回、任务落点产生节点（不按轮次铺格子）。
        const branches = [...this.state.branches.values()].sort((a, b) => a.createdAt - b.createdAt)
        const noteById = new Map(this.state.notes.map((note) => [note.id, note]))
        const events = []
        const nodes = branches.map((branch) => {
          const jobs = branch.jobs.map((jobId) => this.state.jobs.get(jobId)).filter((job) => job !== undefined)
          events.push({ id: `fork:${branch.id}`, kind: 'fork', at: branch.createdAt, branchId: branch.id, turn: branch.forkedAtTurn ?? null })
          if (branch.status === 'merged' || branch.status === 'abandoned') {
            events.push({
              id: `merge:${branch.id}`,
              kind: branch.status === 'merged' ? 'merge' : 'abandon',
              at: branch.settledAt ?? branch.updatedAt,
              branchId: branch.id,
              turn: branch.mergedAtTurn ?? null,
            })
          }
          for (const job of jobs) {
            events.push({
              id: `job:${job.id}`,
              kind: 'job',
              at: job.startedAt ?? branch.createdAt,
              branchId: branch.id,
              turn: null,
              jobId: job.id,
              // 执行层（Operator）的状态：画方形节点、按状态染色
              state: job.state,
              label: job.label ?? job.id,
              stopReason: job.stopReason ?? null,
            })
          }
          const mergeNote = branch.mergedInto === null ? null : noteById.get(branch.mergedInto)
          return {
            id: branch.id,
            label: branch.label,
            summary: branch.summary,
            status: branch.status,
            forkAt: branch.createdAt,
            mergeAt: branch.status === 'merged' || branch.status === 'abandoned' ? branch.settledAt ?? branch.updatedAt : null,
            forkTurn: branch.forkedAtTurn ?? null,
            mergeTurn: branch.mergedAtTurn ?? null,
            mergedInto: branch.mergedInto ?? null,
            mergeClaim: mergeNote?.claim ?? null,
            premise: branch.context?.premise ?? '',
            quotes: branch.context?.quotes ?? [],
            facts: branch.context?.facts ?? [],
            inquiry: branch.inquiry ?? null,
            judgment: branch.judgment ?? null,
            inspection: branch.inspection ?? null,
            jobs: jobs.map((job) => ({
              id: job.id,
              label: job.label,
              state: job.state,
              stopReason: job.stopReason ?? null,
              startedAt: job.startedAt ?? null,
              endedAt: job.endedAt ?? null,
            })),
          }
        })
        // 线间关系：两条分支依赖同一张事实卡 = 鱼骨的肋骨之间有真实的交接。
        // 每条分支先算自己的依赖集合，再取两两交集；只有结构 id 匹配，不做语义推断。
        // 依赖集合是三源并集（SPEC §13.9）：
        //   a. branch.context.facts —— 开分支 / 补上下文时的手动声明（仍然有效）；
        //   b. 该分支名下 job 记录的 facts 字段 —— ink_dispatch 派发时随合约声明；
        //   c. 挂在该分支（note.branch）的笔记 refs 里引用的事实卡 id。
        const FACT_ID_RE = /^F-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/u
        const noteFactsByBranch = new Map()
        for (const note of this.state.notes) {
          if (typeof note.branch !== 'string' || note.branch === '') continue
          for (const ref of Array.isArray(note.refs) ? note.refs : []) {
            const id = String(ref)
            // 只认 F-* 形状且账本里真实存在的事实卡：悬空指针不算依赖。
            if (!FACT_ID_RE.test(id) || !this.state.facts.has(id)) continue
            let set = noteFactsByBranch.get(note.branch)
            if (set === undefined) {
              set = new Set()
              noteFactsByBranch.set(note.branch, set)
            }
            set.add(id)
          }
        }
        const depsByBranch = new Map()
        for (const branch of branches) {
          const deps = new Set(branch.context?.facts ?? [])
          for (const jobId of branch.jobs) {
            const job = this.state.jobs.get(jobId)
            if (job === undefined || !Array.isArray(job.facts)) continue
            for (const factId of job.facts) deps.add(String(factId))
          }
          const fromNotes = noteFactsByBranch.get(branch.id)
          if (fromNotes !== undefined) for (const factId of fromNotes) deps.add(factId)
          depsByBranch.set(branch.id, deps)
        }
        const links = []
        for (let i = 0; i < branches.length; i += 1) {
          for (let j = i + 1; j < branches.length; j += 1) {
            const left = depsByBranch.get(branches[i].id)
            const right = depsByBranch.get(branches[j].id)
            for (const factId of left) {
              if (right.has(factId)) {
                links.push({ kind: 'shared-fact', factId, between: [branches[i].id, branches[j].id] })
              }
            }
          }
        }
        events.sort((a, b) => a.at - b.at)
        // Mind 事件流（SPEC §13.10）：从账本实据推导 Mind 手笔（与 audit 同源账本、
        // 同「只认可判定字段」纪律），升序、截窗最近 40 条；客户端只做布局与署名呈现。
        const mindEvents = collectMindRows(this.stateDir, this.shared?.path ?? null)
        // 左侧脊：真实对话轮次（用户/助手都算），给时间轴一个可读的锚。
        const turnMap = new Map()
        for (const entry of this.state.observations) {
          const turn = entry.turn
          if (typeof turn !== 'number') continue
          if (entry.kind !== 'user' && entry.kind !== 'assistant') continue
          const line = String(entry.text ?? '')
            .split('\n')
            .map((part) => part.trim())
            .find((part) => part !== '')
          if (line === undefined) continue
          const existing = turnMap.get(turn)
          if (existing === undefined) {
            turnMap.set(turn, { turn, at: entry.at ?? 0, label: line.slice(0, 30), fromUser: entry.kind === 'user' })
          } else if (!existing.fromUser && entry.kind === 'user') {
            existing.label = line.slice(0, 30)
            existing.fromUser = true
          }
        }
        const turnList = [...turnMap.values()].sort((a, b) => a.turn - b.turn)
        const turns = turnList
          .slice(-16)
          .map(({ turn, at, label }) => ({ turn, at, label }))
        return {
          turns,
          // 主干轮次的总数与截断标记：客户端只拿最近 16 轮，但要能知道「还有多少没显示」。
          turnsTotal: turnList.length,
          turnsTruncated: turnList.length > 16,
          events,
          branches: nodes,
          links,
          // Mind 署名动作行（{ id, at, kind, label, refs }，最近 40 条）：鱼骨 Mind 泳道与
          // 「Mind 最近动作」折叠段共用这一份推导，口径见 SPEC §13.10。
          mindEvents,
          counts: {
            activeLoops: this.listLoops().filter((loop) => loop.status === 'active').length,
            facts: this.listFacts().length,
            running: [...this.state.jobs.values()].filter((job) => job.state === 'running').length,
            drafts: this.listDrafts().length,
          },
        }
      })(),
      branches: {
        open: this.listBranches().length,
        items: this.listBranches()
          .slice(0, 5)
          .map((branch) => ({
            id: branch.id,
            label: branch.label,
            summary: branch.summary,
            jobs: branch.jobs.length,
            forkedAtTurn: branch.forkedAtTurn,
          })),
      },
      audit: {
        // 后台流水：完整模式要看得到中间层真正写了什么，不只是结论。
        notes: this.state.notes
          .slice(-40)
          .reverse()
          .map((note) => ({
            id: note.id,
            kind: note.kind,
            claim: note.claim,
            at: note.at,
            why: note.why ?? null,
            branch: note.branch ?? null,
            loops: note.loops ?? [],
            refs: note.refs ?? [],
            question: note.question ?? null,
            conf: note.conf ?? null,
            visibleToUser: note.visibleToUser === true,
            detail: this.fullDetail(note),
          })),
        briefings: this.state.briefings.slice(-6).reverse().map((record) => ({ kind: record.kind ?? 'briefing', day: record.day, at: record.at })),
        observations: {
          user: this.state.observations.filter((entry) => entry.kind === 'user').length,
          assistant: this.state.observations.filter((entry) => entry.kind === 'assistant').length,
          tool: this.state.observations.filter((entry) => entry.kind === 'tool').length,
          // 完整模式：中间层看到的对话原文（截断到 600 字，够读，不至于把投影撑爆）。
          recent: this.state.observations
            .filter((entry) => entry.kind === 'user' || entry.kind === 'assistant')
            .slice(-24)
            .reverse()
            .map((entry) => ({ kind: entry.kind, at: entry.at ?? 0, turn: entry.turn ?? null, text: String(entry.text ?? '').slice(0, 600) })),
        },
        // 事实与分支的变动也进流水：不然「后台做过什么」会漏掉一半。
        factEvents: [...this.state.facts.values()]
          .slice(-12)
          .map((fact) => ({ id: fact.id, claim: fact.claim, at: fact.revisedAt ?? fact.createdAt ?? 0, scope: fact.scope ?? 'session', stale: fact.stale === true })),
        branchEvents: [...this.state.branches.values()]
          .slice(-12)
          .map((branch) => ({ id: branch.id, label: branch.label, status: branch.status, at: branch.settledAt ?? branch.createdAt ?? 0 })),
        // 执行层（Operator）：契约、派出去的完整提示、以及回来的结果。
        jobs: [...this.state.jobs.values()]
          .slice(-10)
          .reverse()
          .map((job) => ({
            id: job.id,
            label: job.label ?? job.id,
            state: job.state,
            branchId: job.branchId ?? null,
            startedAt: job.startedAt ?? null,
            endedAt: job.endedAt ?? null,
            stopReason: job.stopReason ?? null,
            childId: job.childId ?? null,
            contract: job.contract ?? null,
          })),
      },
    }
  }

  /**
   * 全量流水取数通道（client 经 /miopiik audit 命令翻页；SPEC §2.2 账本即数据）。
   * 与 snapshot.audit 的尾部采样不同：这里读磁盘上的原始 JSONL，从最新可以无缺口翻到最早。
   */
  auditPage(input = {}) {
    const rows = collectAuditRows(this.stateDir, this.shared?.path ?? null, { timeZone: this.timeZone ?? undefined })
    return pageAuditRows(rows, input)
  }

  // ── 草稿区（SPEC §2.5 / §4.1） ──────────────────────────────────────

  async addDraft(input) {
    const title = String(input?.title ?? '').trim()
    if (title === '') throw new Error('草稿至少要有标题')
    let draft
    await this.enqueue(async () => {
      const at = this.now()
      draft = {
        id: `P-${this.state.counters.draft + 1}`,
        title,
        summary: String(input?.summary ?? '').trim(),
        artifact: input?.artifact ?? null,
        conf: ['low', 'mid', 'high'].includes(input?.conf) ? input.conf : 'mid',
        source: input?.source ?? 'mind',
        status: 'open',
        createdAt: at,
        createdDay: this.dayAt(at),
        settledAt: null,
      }
      await appendRecord(this.store, 'drafts', { op: 'create', draft })
    })
    return draft
  }

  listDrafts({ includeSettled = false } = {}) {
    const all = [...this.state.drafts.values()].sort((a, b) => b.createdAt - a.createdAt)
    return includeSettled ? all : all.filter((draft) => draft.status === 'open')
  }

  async settleDraft(id, { status, reason = null } = {}) {
    if (!this.state.drafts.has(id)) throw new Error(`没有这张草稿: ${id}`)
    if (!['committed', 'rejected', 'expired', 'dropped'].includes(status)) throw new Error(`未知草稿状态: ${status}`)
    await this.enqueue(() =>
      appendRecord(this.store, 'drafts', {
        op: 'update',
        draftId: id,
        patch: { status, settledAt: this.now(), settleReason: reason },
        at: this.now(),
      }),
    )
    return this.state.drafts.get(id)
  }

  /** 草稿天轴老化：一周没碰自动丢（SPEC §5.6）。返回被丢的 id。 */
  async expireDrafts({ today } = {}) {
    const day = today ?? this.dayAt(this.now())
    const expired = []
    for (const draft of this.state.drafts.values()) {
      if (draft.status !== 'open') continue
      if (day - draft.createdDay >= DEFAULTS.draftExpireDays) {
        await this.settleDraft(draft.id, { status: 'expired', reason: 'aging:7d' })
        expired.push(draft.id)
      }
    }
    return expired
  }

  // ── 交接简报：单屏校验与隔夜追加（SPEC §5.3） ────────────────────────

  /** 隔夜更新：追加一条，不覆盖原句（SPEC §5.3）。 */
  async appendBriefingUpdate(text) {
    const value = String(text ?? '').trim()
    if (value === '') throw new Error('隔夜更新不能为空')
    const briefing = this.latestBriefing()
    if (briefing === null) throw new Error('还没有任何交接简报，先写一份主体再追加更新')
    const record = { kind: 'overnight', day: this.dayAt(this.now()), at: this.now(), text: value, afterBriefingAt: briefing.at }
    await this.enqueue(() => appendRecord(this.store, 'briefings', record))
    return record
  }

  // ── Operator 问答与判例（SPEC §2.4 / §3.2 / §3.3） ─────────────────

  async recordCase({ question, answer, citations, at }) {
    const entry = makeCase({
      id: `C-${this.state.counters.case + 1}`,
      question,
      answer,
      citations,
      at: at ?? this.now(),
    })
    await this.enqueue(() => appendRecord(this.store, 'cases', entry))
    return entry
  }

  listCases() {
    return [...this.state.cases].reverse()
  }

  /**
   * Operator 提问的唯一通道：能引用就自答（判例优先，其次事实卡），
   * 要发明就上报（blocking 预览进 Mind 收件箱）并让 Operator 按契约继续。
   */
  /** 先从同一 J 的契约、分支引用和对话原话里找可精确引用的答复。 */
  findCitedAnswer(query, job) {
    if (job === undefined) return null
    const branch = job?.branchId == null ? null : this.state.branches.get(job.branchId)
    if (branch === null || branch === undefined) return null
    // 词面相似只是候选，不是可回答判据：问句、待定、建议和旧说法都不许被复制成答案。
    const notAnswer = /[？?]\s*$|(吗|呢|怎么|什么|哪一行|哪一种|哪个|是否|要不要|能不能|可不可以|多少|何时|谁)/u
    const notSettled = /(还没想好|待定|未定|倾向|也许|或许|可能|建议|先不|暂时|等你定)/u
    const answerable = (text) => {
      const value = String(text ?? '').trim()
      if (value === '') return false
      if (notAnswer.test(value) || notSettled.test(value)) return false
      return true
    }
    const candidates = []
    const add = (text, citation, source, order = 0) => {
      if (citation == null || !answerable(text)) return
      candidates.push({ value: String(text).trim(), citation: String(citation), source, order })
    }
    for (const [key, value] of Object.entries(job?.contract ?? {})) add(value, job.id, `contract:${key}`)
    if (branch.context?.premise) add(branch.context.premise, branch.id, 'branch:premise')
    // 只取当前分支的原文引用；更晚的澄清优先，不把更早的旧说法翻出来。
    const quotes = branch.context?.quotes ?? []
    for (const [index, quote] of quotes.entries()) {
      const observed = this.state.observations.find((entry) => entry.text === quote)
      add(quote, observed === undefined ? branch.id : `U-${observed.seq}`, 'branch:quote', index)
    }
    for (const factId of branch.context?.facts ?? []) {
      const fact = this.state.facts.get(factId)
      if (fact !== undefined && fact.stale !== true) add(fact.claim, fact.id, 'branch:fact')
    }
    let best = null
    for (const candidate of candidates) {
      const score = similarity(query, candidate.value)
      if (score < 0.3) continue
      if (best === null || score > best.score || (score === best.score && candidate.order > best.order)) {
        best = { ...candidate, score }
      }
    }
    return best
  }

  /**
   * 用户对 Operator 挂起问题的补充：只在原 J 仍 running 时用宿主 sendMessage
   * 回到同一子会话；已经收口的任务不自动恢复，也不把收件箱已读当作已答。
   */
  async resolvePendingOperatorQuestion(text) {
    const value = String(text ?? '').trim()
    if (value === '') return null
    // 只有明确的陈述才可能是答案；反问、继续讨论、没想好、撤回都不能拿去回流。
    if (/[？?]\s*$|(吗|呢|还是|怎么|什么|是否|要不要|能不能|可不可以|没想好|不确定|待定|先别|暂不|先不|继续聊|再说|以后再)/u.test(value)) {
      return null
    }
    const pendingJobs = [...this.state.jobs.values()].filter((entry) => {
      const pending = entry.pendingQuestion
      return entry.state === 'running' && entry.childId != null && pending != null &&
        pending.answeredAt == null && pending.deliveredAt == null
    })
    if (pendingJobs.length === 0) return null
    // 多个挂起任务时，只有唯一明显更相关的问题才回流，避免把答案配错任务。
    const scored = pendingJobs
      .map((entry) => ({ entry, score: similarity(value, String(entry.pendingQuestion?.question ?? '')) }))
      .filter((item) => item.score >= 0.2)
      .sort((a, b) => b.score - a.score)
    if (scored.length === 0) return null
    if (scored.length > 1 && scored[0].score - scored[1].score < 0.1) return null
    const job = scored[0].entry
    const question = String(job.pendingQuestion?.question ?? '')
    const service = (() => { try { return this.ctx?.get?.('subagents') } catch { return undefined } })()
    const sender = (() => { try { return this.ctx?.get?.('agents')?.get?.(this.sessionId) } catch { return undefined } })()
    if (service === undefined || typeof service.sendMessage !== 'function' || sender === undefined) {
      await this.recordAction({
        action: '问答未回流',
        target: job.id,
        result: '宿主没有可用的 sendMessage 或父 agent',
        refs: [job.id],
      }).catch(() => undefined)
      return null
    }
    try {
      const messageId = await service.sendMessage(
        sender,
        job.childId,
        [{ type: 'text', text: `用户补充回答：${value}` }],
        { signal: AbortSignal.timeout(10_000) },
      )
      const deliveredAt = this.now()
      await this.updateJob(job.id, {
        pendingQuestion: {
          ...(job.pendingQuestion ?? {}),
          deliveredAt,
          messageId: messageId == null ? null : String(messageId),
          answer: value,
          answeredAt: null,
        },
      })
      // 这里只记宿主送达回执；Operator 真正收口仍由 job 完成/最终 note 单独记录。
      await this.recordAction({
        action: '问答送达',
        target: job.id,
        result: `messageId ${String(messageId ?? 'unknown')}：${value.slice(0, 100)}`,
        refs: [job.id],
      }).catch(() => undefined)
      return { jobId: job.id, answer: value, messageId }
    } catch (error) {
      await this.recordAction({
        action: '问答未回流',
        target: job.id,
        result: String(error?.message ?? error).slice(0, 160),
        refs: [job.id],
      }).catch(() => undefined)
      return null
    }
  }

  async answerOperatorQuestion({ question, childId = null }) {
    const query = String(question ?? '').trim()
    if (query === '') throw new Error('问题不能为空')
    const job =
      childId === null
        ? undefined
        : [...this.state.jobs.values()].find((entry) => String(entry.childId) === String(childId))
    const jobRefs = job === undefined ? [] : [job.id]

    const caseHit = matchCase(query, this.state.cases)
    if (caseHit !== null) {
      const citations = [...caseHit.case.citations]
      await this.deliverNote({
        kind: 'answer',
        claim: `答复 Operator（引判例 ${caseHit.case.id}）：${caseHit.case.answer.slice(0, 60)}`,
        why: 'cite:case',
        refs: [...citations, caseHit.case.id, ...jobRefs],
        conf: 'mid',
        detail: `问题：${query}\n回答：${caseHit.case.answer}\n判例：${caseHit.case.id}`,
      })
      return {
        kind: 'answer',
        answer: caseHit.case.answer,
        citations,
        source: 'precedent',
        caseId: caseHit.case.id,
        score: Number(caseHit.score.toFixed(2)),
      }
    }

    const factHit = matchFacts(query, activeFacts(this.state.facts))
    if (factHit !== null) {
      const citations = [factHit.fact.id]
      const record = await this.recordCase({ question: query, answer: factHit.fact.claim, citations })
      await this.deliverNote({
        kind: 'answer',
        claim: `答复 Operator（引 ${citations.join('、')}）：${factHit.fact.claim.slice(0, 50)}`,
        why: 'cite:fact',
        refs: [...citations, record.id, ...jobRefs],
        conf: factHit.fact.conf,
        detail: `问题：${query}\n回答：${factHit.fact.claim}\n判例：${record.id}`,
      })
      return {
        kind: 'answer',
        answer: factHit.fact.claim,
        citations,
        source: 'fact',
        caseId: record.id,
        score: Number(factHit.score.toFixed(2)),
      }
    }

    // 任务契约 / 分支原文 / 对话原话优先于「再问一次」；只答能逐字引用到的内容。
    const quoteHit = this.findCitedAnswer(query, job)
    if (quoteHit !== null) {
      const citations = [quoteHit.citation, ...(job === undefined ? [] : [job.id])]
      const record = await this.recordCase({ question: query, answer: quoteHit.value, citations })
      await this.deliverNote({
        kind: 'answer',
        claim: `答复 Operator（引 ${quoteHit.citation}）：${quoteHit.value.slice(0, 50)}`,
        why: 'cite:quote',
        refs: [...new Set([...citations, record.id])],
        conf: 'mid',
        detail: `问题：${query}\n回答（原文）：${quoteHit.value}\n来源：${quoteHit.source}\n判例：${record.id}`,
      })
      return {
        kind: 'answer',
        answer: quoteHit.value,
        citations,
        source: 'quote',
        caseId: record.id,
        score: Number(quoteHit.score.toFixed(2)),
      }
    }

    // 不能自答的挂起，不猜（SPEC §5.4）：blocking 预览进收件箱，Operator 继续。
    const hold = await this.deliverNote(
      {
        kind: 'hold',
        claim: `后台问了一件事，我手上没有可引用的答案`,
        why: 'no-citation',
        refs: jobRefs,
        branch: job?.branchId ?? null,
        conf: 'low',
        question: `要不要现在定一下：${query.slice(0, 60)}`,
        detail: `Operator 原问题（不直接进对话）：${query}`,
      },
      { blocking: true },
    )
    if (job !== undefined) {
      await this.updateJob(job.id, {
        pendingQuestion: { question: query, noteId: hold?.id ?? null, at: this.now(), answeredAt: null },
      })
    }
    return {
      kind: 'escalated',
      answer: null,
      reason: 'no-citation',
      message: 'Ink 无法凭引用回答，已上报 Mind；按契约里最接近的读法继续，并在最终报告里注明这一处假设。',
    }
  }

  /** Mind 最近对用户说过的话（首行，供编译时检测矛盾）。 */
  /** 说过的每一句都带 id（U-<seq>），这样「我之前说过什么」可以被指认，而不是只被回忆。 */
  utteranceIndex() {
    return this.state.observations
      .filter((entry) => entry.kind === 'assistant' && String(entry.text ?? '').trim() !== '')
      .map((entry) => {
        const firstLine = String(entry.text ?? '')
          .split('\n')
          .map((line) => line.trim())
          .find((line) => line !== '')
        return {
          id: `U-${entry.seq}`,
          seq: entry.seq,
          turn: entry.turn ?? null,
          day: entry.day ?? null,
          text: (firstLine ?? '').slice(0, 200),
        }
      })
      .filter((entry) => entry.text !== '')
  }

  recentUtterances(limit = 8) {
    return this.utteranceIndex()
      .slice(-limit)
      .map((entry) => `${entry.id}｜${entry.text}`)
  }

  /**
   * 纠错的持久链接（SPEC §4.2）：不光看最近几句，还按词面相关性把**很久以前**
   * 说过的、可能和这次结果相关的话捞出来。确定性检索，不调模型。
   */
  relevantUtterances(query, { recent = 4, similar = 4 } = {}) {
    const index = this.utteranceIndex()
    if (index.length === 0) return []
    const recentPart = index.slice(-recent)
    const recentIds = new Set(recentPart.map((entry) => entry.id))
    const scored = index
      .filter((entry) => !recentIds.has(entry.id))
      .map((entry) => ({ entry, score: similarity(query, entry.text) }))
      .filter((item) => item.score >= 0.2)
      .sort((a, b) => b.score - a.score)
      .slice(0, similar)
    return [...recentPart, ...scored.map((item) => item.entry)]
  }

  /**
   * 硬断事后折叠（SPEC §5.2）：把「停在哪天」整理成盘外素材，
   * 不代写简报、不写对话——Mind 下次开工先承认断点，再用这些素材重建。
   */
  async foldDay(day) {
    if (this._queueDepth > 0) return this.foldDayNow(day)
    return this.enqueue(() => this.foldDayNow(day))
  }

  async foldDayNow(day) {
    const assistants = this.state.observations.filter((entry) => entry.kind === 'assistant' && entry.day === day)
    const progress = assistants
      .slice(-3)
      .map((entry) => this.briefSampleLine(entry.text))
      .filter((line) => line !== '')
      .join(' / ')
    const loopLines = this.listLoops()
      .filter((loop) => loop.status === 'active')
      .slice(0, 5)
      .map((loop) => `${loop.id} ${loop.text}`)
      .join('；')
    const running = [...this.state.jobs.values()]
      .filter((job) => {
        if (job.state !== 'running' && job.state !== 'stalled' && job.state !== 'timeout') return false
        const startedDay = Number.isFinite(job.startedAt) ? this.dayAt(job.startedAt) : null
        return startedDay === null || startedDay <= day
      })
      .map((job) => `${job.id} ${job.label}`)
      .join('；')
    const drafts = this.listDrafts()
      .map((draft) => `${draft.id} ${draft.title}`)
      .join('；')
    const record = {
      kind: 'auto-materials',
      day,
      at: this.now(),
      progress,
      loops: loopLines,
      running,
      drafts,
      next: null,
    }
    await appendRecord(this.store, 'briefings', record)
    return record
  }

  /**
   * 跨天断点检测（SPEC §5.2）：上次真人对话停在旧的一天、且那天没有收工简报时，
   * 整理盘外素材并记一条 hard-break；L3 在当天持续提醒，直到 Mind 写了新简报。
   */
  async detectGap() {
    const today = this.dayAt(this.now())
    const human = this.state.observations.filter(
      (entry) => entry.kind === 'user' || entry.kind === 'assistant',
    )
    const last = human[human.length - 1]
    if (last === undefined || !Number.isFinite(last.day) || today <= last.day) return null
    const covered = this.state.briefings.some(
      (record) => record.day === last.day && (record.kind === undefined || record.kind === null),
    )
    if (covered) return null
    const already = this.state.briefings.some(
      (record) => record.kind === 'hard-break' && record.day === last.day,
    )
    if (already) return null
    const materials = this.state.briefings.some(
      (record) => record.kind === 'auto-materials' && record.day === last.day,
    )
    if (!materials) await this.foldDay(last.day)
    const record = { kind: 'hard-break', day: last.day, detectedDay: today, at: this.now() }
    await this.enqueue(() => appendRecord(this.store, 'briefings', record))
    return record
  }

  /**
   * 对话节奏（SPEC §4.5）：只给可见信号，不给阈值、不给建议。
   * Mind 自己判断现在是不是话题间隙；Ink 不替它决定要不要说。
   */
  conversationRhythm() {
    const humans = this.state.observations.filter(
      (entry) => entry.kind === 'user' || entry.kind === 'assistant',
    )
    if (humans.length < 2) return null
    const recentUsers = this.state.observations.filter((entry) => entry.kind === 'user').slice(-3)
    if (recentUsers.length === 0) return null

    const lengths = recentUsers.map((entry) => String(entry.text ?? '').trim().length)
    const confirming = /^(嗯+|对|是的|可以|好|行|确实|没错|ok|okay)[。！!\s]*$/iu
    const confirmCount = recentUsers.filter((entry) => confirming.test(String(entry.text ?? '').trim())).length
    const last = humans[humans.length - 1]
    const minutes = last === undefined ? null : Math.max(0, Math.round((this.now() - last.at) / 60000))

    const parts = [`最近三条你说的话：${lengths.map((n) => `${n} 字`).join(' / ')}`]
    if (confirmCount > 0) parts.push(`其中 ${confirmCount} 条是确认型回复`)
    if (minutes !== null && minutes >= 3) parts.push(`距上一句 ${minutes} 分钟`)
    const active = this.listLoops().filter((loop) => loop.status === 'active')
    if (active.length === 0) parts.push('没有活跃开环在推进')
    return parts.join('；')
  }

  /** 距上一次真人发言多久；没有真人发言时返回 null。 */
  idleForMs() {
    if (this.lastUserAt === null) return null
    return Math.max(0, this.now() - this.lastUserAt)
  }

  /**
   * 空闲时可提议的开环：活跃、没有在跑的任务、不是待派发记账。
   * 优先半成形意图 / 悬置选项 / 未答之问 / 承诺；同类型按最久没碰的优先。
   */
  idleCandidate() {
    const runningLoops = new Set(
      [...this.state.jobs.values()]
        .filter((job) => job.state === 'running' && job.loopId)
        .map((job) => String(job.loopId)),
    )
    const active = this.listLoops().filter((loop) => {
      if (loop.status !== 'active') return false
      if (loop.type === 'pending-dispatch') return false
      if (runningLoops.has(String(loop.id))) return false
      if (typeof loop.pointer === 'string' && loop.pointer.startsWith('J-')) return false
      return true
    })
    const preferred = active.filter((loop) =>
      ['forming-intent', 'pending-option', 'unanswered-question', 'promise'].includes(loop.type),
    )
    const pool = preferred.length > 0 ? preferred : active
    return pool.sort((a, b) => (a.lastTouchedAt ?? 0) - (b.lastTouchedAt ?? 0))[0] ?? null
  }

  /**
   * 空闲信号：只给 Mind 看「安静了多久 + 哪条还悬着」，由它决定要不要在话题间隙提起。
   * 不投收件箱；自动提议只在旧开关 proactiveIdle 被显式打开时保留。
   */
  idleSignal() {
    const idle = this.idleForMs()
    if (idle === null) return null
    const threshold = Number(readConfig(this.config, 'proactiveIdleMs') ?? DEFAULTS.proactiveIdleMs)
    if (!Number.isFinite(threshold) || threshold <= 0 || idle < threshold) return null
    const minutes = Math.max(1, Math.round(idle / 60_000))
    const candidate = this.idleCandidate()
    return {
      minutes,
      bucket: Math.floor(minutes / 5),
      loop: candidate === null ? null : { id: candidate.id, text: this.shortLabel(candidate.text, 24) },
    }
  }

  /**
   * 旧版空闲提议（host 定时调用）：只有显式打开 proactiveIdle 才投一条预览。
   * 默认关；空闲时长本身作为 L3 的参考信号，不自动说话、不自动派发。
   */
  async checkIdle() {
    if (readConfig(this.config, 'proactiveIdle') !== true) return null
    const idleMs = Number(readConfig(this.config, 'proactiveIdleMs') ?? DEFAULTS.proactiveIdleMs)
    const idle = this.idleForMs()
    if (idle === null || !Number.isFinite(idleMs) || idleMs <= 0 || idle < idleMs) return null
    const candidate = this.idleCandidate()
    if (candidate === null) return null
    const last = this.idleProposals.get(candidate.id) ?? 0
    if (this.now() - last < idleMs) return null
    this.idleProposals.set(candidate.id, this.now())
    return this.deliverNote({
      kind: 'preview',
      claim: `你离开了一会儿，我看到「${String(candidate.text ?? '').slice(0, 40)}」还悬着`,
      question: '要不要我先跑一版草稿？',
      why: 'idle:proposal',
      refs: [candidate.id],
      loops: [candidate.id],
      conf: 'low',
    })
  }

  // ── 鱼骨：分支（SPEC §1.3 / §4.6） ───────────────────────────────────

  /**
   * 从对话的当前节点开一条分支。forkedAtTurn 是「对话的哪一轮」，
   * 这就是鱼骨的分叉点：分支不是凭空出现的，它总连着一句话。
   */
  latestUserSeq() {
    const user = [...this.state.observations].reverse().find((entry) => entry.kind === 'user')
    return user?.seq ?? 0
  }

  /**
   * 宿主复核用户同意证据：只认「整句就是确认」或「明确的试做用语」。
   * 不从长句里抠单字「好/行/对」——「行业好复杂，只是随便聊聊」不是同意。
   * 同条消息可以先讨论再明确同意。问句不提供授权，拒绝或撤回整条优先。
   */
  isTrialConsent(text) {
    const value = String(text ?? '').trim()
    if (value === '') return false
    // 「现有项目先别动」是范围限制，不是撤回这次试做；单独一句「先别动。」才是撤回。
    // 只剥「旧资源 / 既有项目」这类明确对象；不剥「这个小样 / 当前试做」。
    const scopedTarget = '(?:(?:现有|旧|原|其它|其他|别的)(?:项目|文件|目录|仓库|代码|小样|资源|版本|应用|工具))'
    const scopedBefore = new RegExp(`${scopedTarget}[^，,。！？!?；;\\n]{0,24}(?:先别|别动|不要|别改)[^，,。！？!?；;\\n]{0,8}`, 'gu')
    const scopedAfter = new RegExp(`(?:先别|别动|不要|别改)[^，,。！？!?；;\\n]{0,16}${scopedTarget}`, 'gu')
    const effective = value.replace(scopedBefore, ' ').replace(scopedAfter, ' ')
    const cancel = /先别急|缓一缓|不行|(?<!可)不可以|等等|算了|不要了|不做了/u
    // 撤回试做与限制具体做法分开识别。例如「你不要读资料」仍允许授权 Operator 读。
    const stopTrial = /(?:别|(?<!要)不要|先不|暂不|不再)(?:试|跑|动手|动(?=[。！!，,\s]|$|这|当前|本|临时|现在)|开工|开始|启动|执行|派发|继续|做(?:这|一版|试做|[。！!，,]|$))/u
    if (cancel.test(effective) || stopTrial.test(effective)) return false
    // 整句短确认（必须整句，不能是长句里的一个字）。
    if (/^(行|可以|好|对|嗯|ok|okay)(呀|啊|吧)?[。！!，,\s]*$/iu.test(effective)) return true
    const sentences = effective.match(/[^。！？!?；;\n]+[。！？!?；;]?/gu) ?? []
    const tentative = /([？?]\s*$|(吗|呢)[。！!\s]*$|要不要|能不能|可不可以|也许|或许|假如|假设|如果)/u
    const directive = /(试试|试一试|试一下|试一版|可以试|能做|做吧|开始做|动手|跑一版|开做|做个小样|(?:跑|做)一(?:个|次|版)[^，,。！？!?；;]{0,24}试做)/u
    return sentences.some((sentence) => !tentative.test(sentence) && directive.test(sentence))
  }

  /** intent 只由 Mind 写：agreed=true 时盖上「最近一条用户原话」的序号，旧批准不能跨新用户消息生效。 */
  normalizeTrialIntent(intent) {
    if (intent === null || typeof intent !== 'object') return null
    const agreed = intent.agreed === true
    const contract = intent.contract !== null && typeof intent.contract === 'object' ? { ...intent.contract } : null
    return {
      ...intent,
      agreed,
      contract,
      approvedSeq: agreed ? this.latestUserSeq() : null,
    }
  }

  /** Ink 对话编译自己开的工作分支：来源、目标、引用必须齐；重复标签/摘要不重复开。 */
  async createBranchFromCompile({ label, summary = '', premise = '', refs = [], forkedAtTurn = null }) {
    const text = String(label ?? '').trim()
    const summaryText = String(summary ?? '').trim()
    if (text === '' || summaryText === '') return null
    // 引文不采信模型自报：从 U-n 对应的真实 observation 逐字派生。
    const observations = [...this.state.observations]
    const sourceQuotes = []
    for (const ref of Array.isArray(refs) ? refs : []) {
      const seq = Number(String(ref).replace(/^U-/u, ''))
      const observed = observations.find((entry) => entry.seq === seq)
      if (observed !== undefined && String(observed.text ?? '').trim() !== '') sourceQuotes.push(String(observed.text))
    }
    if (sourceQuotes.length === 0) return null
    const existing = this.listBranches().find((branch) =>
      similarity(text, branch.label) >= 0.7 ||
      (summaryText !== '' && branch.summary !== '' && similarity(summaryText, branch.summary) >= 0.65),
    )
    if (existing !== undefined) {
      // 重复只复用，不覆盖 Mind/Ink 原有摘要；新信息应走独立来源，不靠相似度裸写。
      return existing
    }
    const branch = await this.openBranch({
      label: text,
      summary: summaryText,
      premise: String(premise ?? '').trim(),
      quotes: [...new Set(sourceQuotes)].slice(0, 3),
      forkedAtTurn: forkedAtTurn ?? this.turn,
      createdBy: 'ink',
    })
    await this.recordAction({
      action: '开分支',
      target: branch.id,
      result: text,
      refs: [...new Set([branch.id, ...(Array.isArray(refs) ? refs : [])])],
    }).catch(() => undefined)
    return branch
  }

  /** 同会话折叠前的原文按题/引用检索：只回有限条，不把全量重新塞回每轮。 */
  relevantHistory(query, { limit = 8 } = {}) {
    const q = String(query ?? '').trim()
    const candidates = this.state.observations
      .filter((entry) => entry.kind === 'user' || entry.kind === 'assistant')
      .map((entry) => ({ id: `U-${entry.seq}`, seq: entry.seq, role: entry.kind, text: String(entry.text ?? '') }))
      .filter((entry) => entry.text !== '')
    if (candidates.length === 0) return []
    const bySeq = new Map(candidates.map((entry) => [entry.seq, entry]))
    const referenced = new Set()
    for (const fact of this.state.facts.values()) {
      for (const ref of fact.provenance ?? []) {
        if (/^U-\d+$/u.test(String(ref))) referenced.add(Number(String(ref).slice(2)))
      }
    }
    for (const loop of this.state.loops.values()) {
      if (/^U-\d+$/u.test(String(loop.pointer ?? ''))) referenced.add(Number(String(loop.pointer).slice(2)))
    }
    for (const branch of this.state.branches.values()) {
      if (Number.isFinite(Number(branch.forkedAtSeq))) referenced.add(Number(branch.forkedAtSeq))
      for (const quote of branch.context?.quotes ?? []) {
        const observed = candidates.find((entry) => entry.text === quote)
        if (observed !== undefined) referenced.add(observed.seq)
      }
    }
    const refEntries = [...referenced]
      .sort((a, b) => b - a)
      .map((seq) => bySeq.get(seq))
      .filter((entry) => entry !== undefined)
    const recent = candidates.slice(-2)
    const excluded = new Set([...refEntries, ...recent].map((entry) => entry.id))
    const scored = candidates
      .filter((entry) => !excluded.has(entry.id))
      .map((entry) => ({ ...entry, score: similarity(q, entry.text) }))
      .filter((entry) => entry.score >= 0.18)
      .sort((a, b) => b.score - a.score)
    const picked = []
    for (const entry of [...refEntries, ...scored, ...recent]) {
      if (picked.some((item) => item.id === entry.id)) continue
      picked.push(entry)
      if (picked.length >= limit) break
    }
    return picked.sort((a, b) => a.seq - b.seq)
  }

  async openBranch({ label, summary = '', forkedAtTurn = null, premise = '', quotes = [], facts = [], intent = null, createdBy = 'mind', forkedFrom = null }) {
    const text = String(label ?? '').trim()
    if (text === '') throw new Error('分支要有个名字')
    const parentId = forkedFrom === null ? null : String(forkedFrom)
    if (parentId !== null) {
      const parent = this.state.branches.get(parentId)
      if (parent === undefined) throw new Error(`没有父分支: ${parentId}`)
      if (parent.status !== 'open') throw new Error(`父分支不是 open: ${parentId}`)
      // 只做一层：父分支必须直连主干，避免无限递归与环形引用。
      if (parent.forkedFrom !== 'trunk' && parent.forkedFrom !== null && parent.forkedFrom !== undefined) {
        throw new Error('只支持一层子分支：父分支本身已是子分支')
      }
    }
    let branch
    await this.enqueue(async () => {
      const at = this.now()
      branch = makeBranch({
        id: `B-${this.state.counters.branch + 1}`,
        label: text,
        summary,
        premise,
        forkedAtTurn: forkedAtTurn ?? this.turn,
        forkedAtSeq: this.state.counters.obs,
        forkedFrom: parentId ?? 'trunk',
        intent: this.normalizeTrialIntent(intent),
        createdBy,
        at,
      })
      await appendRecord(this.store, 'branches', { op: 'create', branch })
    })
    // 开分支时随句话带的前提与引用，当场落库（此前只有 context 动作才写，容易漏）。
    const cleanQuotes = (Array.isArray(quotes) ? quotes : []).map((quote) => String(quote).trim()).filter((quote) => quote !== '')
    const cleanFacts = Array.isArray(facts) ? facts.filter((id) => this.state.facts.has(String(id))) : []
    if (premise !== '' || cleanQuotes.length > 0 || cleanFacts.length > 0) {
      await this.updateBranchContext(branch.id, { premise, quotes: cleanQuotes, facts: cleanFacts })
    }
    return this.state.branches.get(branch.id)
  }

  listBranches({ includeSettled = false } = {}) {
    const all = [...this.state.branches.values()].sort((a, b) => b.createdAt - a.createdAt)
    return includeSettled ? all : all.filter((branch) => branch.status === 'open')
  }

  async updateBranchSummary(id, summary) {
    if (!this.state.branches.has(id)) throw new Error(`没有这条分支: ${id}`)
    await this.enqueue(() =>
      appendRecord(this.store, 'branches', { op: 'summary', branchId: id, summary: String(summary ?? '').trim(), at: this.now() }),
    )
    return this.state.branches.get(id)
  }

  /**
   * 给分支补上下文切片（SPEC §2.4b）：前提 / 主干原文引用 / 依赖的事实卡。
   * 引用与事实只增不删；前提可改写，历史留在日志里。
   */
  async updateBranchContext(id, { premise, quotes = [], facts = [] } = {}) {
    const branch = this.state.branches.get(id)
    if (branch === undefined) throw new Error(`没有这条分支: ${id}`)
    const unknown = facts.filter((factId) => !this.state.facts.has(factId))
    if (unknown.length > 0) throw new Error(`引用了不存在的事实卡：${unknown.join('、')}`)
    await this.enqueue(() =>
      appendRecord(this.store, 'branches', {
        op: 'context',
        branchId: id,
        premise: typeof premise === 'string' ? premise.trim() : undefined,
        quotes: quotes.map((quote) => String(quote).trim()).filter((quote) => quote !== ''),
        facts,
        at: this.now(),
      }),
    )
    return this.state.branches.get(id)
  }


  /** 更新「值得试什么」意图；agreed 只由 Mind 在用户明确说试做后置 true。 */
  async updateBranchIntent(id, intent) {
    if (!this.state.branches.has(id)) throw new Error(`没有这条分支: ${id}`)
    await this.enqueue(() =>
      appendRecord(this.store, 'branches', { op: 'intent', branchId: id, intent: this.normalizeTrialIntent(intent), at: this.now() }),
    )
    return this.state.branches.get(id)
  }

  /**
   * Ink 可以接手的试做意图：
   * - 分支仍 open；
   * - intent.agreed === true（用户明确同意试做）；
   * - 六要素契约齐全；
   * - 该分支还没有任何 job（避免每轮重复派发）。
   * 模糊灵感不满足任何一条就继续留在分支里，不自动派发。
   */
  /**
   * Ink 主动核验的材质授权：模型自报路径不算授权；必须能回溯到当前分支
   * 的原文引用/前提或已交付任务契约，并在真实路径上确认未越出工作区（含软链接）。
   */
  resolveInspectionMaterial({ branchId, material, base = process.cwd() }) {
    const branch = this.state.branches.get(branchId)
    if (branch === undefined) return null
    let root
    try { root = realpathSync(resolvePath(String(base))) } catch { return null }
    // 只认用户原话授权；Mind 回复可供理解/引用，但不能单独授予读文件。
    // Ink/Mind 生成的 premise、job contract 也不是材料授权来源。
    const userObservationTexts = new Set(
      this.state.observations
        .filter((entry) => entry.kind === 'user')
        .map((entry) => String(entry.text ?? '').trim())
        .filter((text) => text !== ''),
    )
    const texts = []
    for (const quote of branch.context?.quotes ?? []) {
      const value = String(quote ?? '').trim()
      if (value !== '' && userObservationTexts.has(value)) texts.push(value)
    }
    // 用户在当前对话里明确点名过的材料也算来源；仍然要 realpath 落在工作区内。
    for (const entry of this.state.observations.filter((item) => item.kind === 'user').slice(-8)) {
      texts.push(String(entry.text ?? ''))
    }
    const extract = (text) => {
      const matches = String(text).match(/(?:[A-Za-z0-9_.@~-]+\/)*[A-Za-z0-9_.@~-]+\.(?:html?|md|json|js|ts|tsx|css|txt)/gu) ?? []
      return matches.map((value) => value.replace(/[),.;:]+$/u, ''))
    }
    const allowed = new Set()
    const namedBasenames = new Set()
    for (const text of texts) {
      for (const candidate of extract(text)) {
        namedBasenames.add(candidate.split('/').pop())
        try {
          const actual = realpathSync(resolvePath(root, candidate))
          if (actual === root || actual.startsWith(`${root}${sep}`)) allowed.add(actual)
        } catch {
          // 不存在或不可解析的引用不构成授权。
        }
      }
    }
    // 用户只说了文件名时，仅当工作区内该文件名唯一且路径仍在工作区，才按这个名字授权；
    // 重名、越界或用户没说过的基名一律不授权，避免把“提到了一个名字”放大成任意文件读取。
    const uniqueBasename = (basename) => {
      const stack = [{ dir: root, depth: 0 }]
      const skip = new Set(['.git', 'node_modules', '.dsh', '.playwright-mcp', 'dist', 'coverage'])
      const found = []
      while (stack.length > 0 && found.length <= 1) {
        const { dir, depth } = stack.pop()
        if (depth > 4) continue
        let entries
        try { entries = readdirSync(dir, { withFileTypes: true }) } catch { continue }
        for (const entry of entries) {
          if (entry.isDirectory()) {
            if (!skip.has(entry.name)) stack.push({ dir: resolvePath(dir, entry.name), depth: depth + 1 })
          } else if (entry.name === basename) {
            try {
              const actual = realpathSync(resolvePath(dir, entry.name))
              if (actual === root || actual.startsWith(`${root}${sep}`)) found.push(actual)
            } catch {
              // 不存在或不可解析的文件不算授权。
            }
          }
        }
      }
      return found.length === 1 ? found[0] : null
    }
    let actual
    try { actual = realpathSync(resolvePath(root, String(material))) } catch { actual = null }
    if (actual !== null) {
      if (actual === root || !actual.startsWith(`${root}${sep}`)) return null
      if (allowed.has(actual)) return actual
    }
    const basename = String(material).split('/').pop()
    if (namedBasenames.has(basename)) {
      const named = uniqueBasename(basename)
      if (named !== null && (actual === null || named === actual)) return named
    }
    return null
  }

  dueInspections() {
    const jobs = [...this.state.jobs.values()]
    const latestUserSeq = this.latestUserSeq()
    return this.listBranches().filter((branch) => {
      if (branch.status !== 'open') return false
      const inspection = branch.inspection
      if (inspection === null || typeof inspection !== 'object') return false
      const contract = inspection.contract
      if (validateContract(contract).ok !== true) return false
      if (!Array.isArray(inspection.refs) || inspection.refs.length === 0) return false
      // 只认本次检查所依赖的最新用户原话；用户下一句改口/转题后，旧 inspection 失效。
      if (!inspection.refs.includes(`U-${latestUserSeq}`) || latestUserSeq === 0) return false
      const workspaceScope = inspection.scope === 'workspace'
      if (!Array.isArray(inspection.materials) || inspection.materials.length > 3 || (!workspaceScope && inspection.materials.length < 1)) return false
      // 一个分支只跑一次同类的主动核验，避免每轮重复开任务。
      return !jobs.some((job) => job.branchId === branch.id && job.mode === 'inspection')
    })
  }

  dueTrialIntents() {
    const jobs = [...this.state.jobs.values()]
    const latestUserSeq = this.latestUserSeq()
    const latestUser = [...this.state.observations].reverse().find((entry) => entry.kind === 'user')
    // 宿主复核：最新用户原话本身必须像明确的试做同意；旧批准/否定表达都无效。
    if (!this.isTrialConsent(latestUser?.text)) return []
    const activeStates = new Set(['running', 'stalled', 'timeout', 'paused'])
    return this.listBranches().filter((branch) => {
      const intent = branch.intent
      if (intent === null || typeof intent !== 'object' || intent.agreed !== true) return false
      // 批准必须来自最新一条用户原话；用户之后又说「先别动 / 继续聊」都会让旧批准失效。
      if (Number(intent.approvedSeq) !== latestUserSeq) return false
      const verdict = branch.verdict
      if (verdict === null || typeof verdict !== 'object' || verdict.verdict !== 'try') return false
      // Ink 的判断必须引用这条用户原话；没有证据不派发。
      const evidence = `U-${latestUserSeq}`
      if (!Array.isArray(verdict.refs) || !verdict.refs.includes(evidence)) return false
      const contract = verdict.contract ?? intent.contract
      if (validateContract(contract).ok !== true) return false
      // 同一份批准只派一次；轮次用证据（U-n）去重，重放后可保持幂等。
      const dispatched = branch.trialDispatched
      if (dispatched !== null && dispatched !== undefined && dispatched.evidence === evidence) return false
      // 只挡在跑的作业，不挡已完成的历史 job：Mind 先派过一轮后，Ink 的试做仍能在下一轮被批准。
      return !jobs.some((job) => job.branchId === branch.id && activeStates.has(job.state))
    })
  }

  /** 记一笔「这份批准已经派过试做」，让 dueTrialIntents 不会每轮重复派发。 */
  async markTrialDispatched(branchId, { evidence = null, jobId = null } = {}) {
    if (!this.state.branches.has(branchId)) return null
    await this.enqueue(() =>
      appendRecord(this.store, 'branches', {
        op: 'trial-dispatched',
        branchId,
        evidence: evidence ?? null,
        jobId: jobId ?? null,
        at: this.now(),
      }),
    )
    return this.state.branches.get(branchId)
  }

  /** 读一条分支的切片（Mind 需要「进分支里看」时用）。 */
  branchSlice(id) {
    const branch = this.state.branches.get(id)
    if (branch === undefined) throw new Error(`没有这条分支: ${id}`)
    const notes = this.state.notes.filter(
      (note) => note.branch === id || (note.branch == null && branch.jobs.includes(note.refs?.[0])),
    )
    return lossless({
      branch,
      text: renderBranchSlice(branch, this.state.facts),
      notes: notes.slice(-5),
      jobs: [...this.state.jobs.values()].filter((job) => job.branchId === id),
    })
  }

  async attachJobToBranch(branchId, jobId) {
    if (!this.state.branches.has(branchId)) throw new Error(`没有这条分支: ${branchId}`)
    await this.enqueue(() => appendRecord(this.store, 'branches', { op: 'attach-job', branchId, jobId, at: this.now() }))
    return this.state.branches.get(branchId)
  }

  /** 汇回主干：分支的结论变成一条带指针的 note，进收件箱（不是塞进对话）。 */
  async mergeBranch(id, { claim, detail = null, loops = [] } = {}) {
    const branch = this.state.branches.get(id)
    if (branch === undefined) throw new Error(`没有这条分支: ${id}`)
    if (branch.status === 'merged') return { branch, note: null, alreadyMerged: true }
    if (branch.status === 'abandoned') throw new Error(`分支已放弃，不能再合并: ${id}`)
    if (this._branchOps.has(id)) throw new Error(`分支正在合并或放弃，请稍后: ${id}`)
    this._branchOps.add(id)
    try {
      const parentId = typeof branch.forkedFrom === 'string' && branch.forkedFrom !== 'trunk' ? branch.forkedFrom : null
      const parent = parentId === null ? undefined : this.state.branches.get(parentId)
      const linkParent = parent !== undefined && parent.status === 'open'
      const note = await this.deliverNote({
        kind: 'preview',
        claim: String(claim ?? '').trim() || `${branch.label} 有结论了`,
        why: 'branch:merge',
        refs: [id, ...(linkParent ? [parentId] : []), ...branch.jobs],
        loops,
        question: linkParent
          ? `要不要把「${branch.label}」的结论接进「${parent.label}」？`
          : `要不要把「${branch.label}」的结论接回刚才那条线？`,
        conf: 'mid',
        detail,
        branch: id,
        newConclusion: true,
      })
      await this.enqueue(() =>
        appendRecord(this.store, 'branches', {
          op: 'merge',
          branchId: id,
          mergedInto: note.id,
          parentId: linkParent ? parentId : null,
          turn: this.turn,
          at: this.now(),
        }),
      )
      return { branch: this.state.branches.get(id), note }
    } finally {
      this._branchOps.delete(id)
    }
  }

  async abandonBranch(id, { reason = null } = {}) {
    const branch = this.state.branches.get(id)
    if (branch === undefined) throw new Error(`没有这条分支: ${id}`)
    if (branch.status === 'abandoned') return branch
    if (branch.status === 'merged') throw new Error(`分支已合并，不能再放弃: ${id}`)
    if (this._branchOps.has(id)) throw new Error(`分支正在合并或放弃，请稍后: ${id}`)
    this._branchOps.add(id)
    try {
      await this.enqueue(() =>
        appendRecord(this.store, 'branches', { op: 'abandon', branchId: id, at: this.now(), reason }),
      )
      return this.state.branches.get(id)
    } finally {
      this._branchOps.delete(id)
    }
  }

  /**
   * 分支关闭后才到的任务产出：只作审计记录，不更新原结论、不冒充活跃分支的新结论。
   * 返回投递的预览；分支仍是 open 或不存在时返回 null（走正常编译）。
   */
  async recordLateBranchResult({ branchId, jobId, text = '', stopReason = null } = {}) {
    const branch = this.state.branches.get(branchId)
    if (branch === undefined || branch.status === 'open') return null
    const summary = String(text ?? '').replace(/\s+/gu, ' ').trim().slice(0, 200)
    await this.enqueue(() =>
      appendRecord(this.store, 'branches', {
        op: 'late-result',
        branchId,
        jobId,
        stopReason,
        summary,
        at: this.now(),
      }),
    )
    return this.deliverNote({
      kind: 'preview',
      why: 'branch:late-result',
      claim: `已关闭分支 ${branchId} 收到晚到结果（${jobId}）`,
      question: '要不要看这条晚到结果？',
      conf: 'low',
      refs: [branchId, jobId],
      loops: [],
      branch: branchId,
      detail: text === '' ? null : `## 晚到结果（分支 ${branchId} 已 ${branch.status}）\n${text}`,
    })
  }

  // ── 叙事折叠：影子 → 验收 → 原子替换（SPEC §5.1） ──────────────────

  /** 第一步：Ink 做影子折叠，先不替换任何东西。 */
  async proposeFold({ archive = null, day = null, boundary = null } = {}) {
    const built = buildArchive(this.state.observations)
    const at = this.now()
    const proposal = makeProposal({
      id: `A-${this.state.counters.fold + 1}`,
      day: day ?? this.dayAt(at),
      epoch: this.state.epoch,
      archive: archive ?? built.archive,
      covered: built.covered,
      total: built.total,
      settlements: settlementDraft(this.listLoops()),
      at,
    })
    // 提案时的会话边界：批准时只用这一段，之后进入的回合不得被误折叠。
    proposal.boundary = boundary
    await this.enqueue(() => appendRecord(this.store, 'folds', { op: 'propose', proposal }))
    return proposal
  }

  listFolds({ includeSettled = true } = {}) {
    const all = [...this.state.folds.values()].sort((a, b) => b.createdAt - a.createdAt)
    return includeSettled ? all : all.filter((fold) => fold.status === 'pending')
  }

  pendingFold() {
    return this.listFolds({ includeSettled: false })[0] ?? null
  }

  /** 验收前先自查一遍（Mind 也可直接看理由）。 */
  reviewFold(id) {
    const proposal = this.state.folds.get(id)
    if (proposal === undefined) throw new Error(`没有这份折叠提案: ${id}`)
    return {
      proposal,
      problems: verifyProposal(proposal, { loops: this.listLoops() }),
      settlements: proposal.settlements,
      note: '判据只有一条：折叠之后，每条仍然活跃的开环都还得接得上。',
    }
  }

  /**
   * 第二步：Mind 验收。
   *  - 通过：可带自己改写的 archive（验收者用自己的话重写，比接受机器摘要更可靠）；
   *    有 compaction 服务就原子替换，没有就只记账（绝不偷偷改上下文）。
   *  - 退回：留下理由，重折一次。
   */
  async settleFold(id, { approve, archive = null, reason = null, agent = null, replace = null }) {
    const proposal = this.state.folds.get(id)
    if (proposal === undefined) throw new Error(`没有这份折叠提案: ${id}`)
    if (proposal.status !== 'pending') throw new Error(`这份提案已经处理过：${proposal.status}`)
    const at = this.now()

    if (!approve) {
      await this.enqueue(() =>
        appendRecord(this.store, 'folds', { op: 'reject', foldId: id, at, by: 'mind', reason }),
      )
      return { proposal: this.state.folds.get(id), settled: 'rejected', contextReplaced: false, reason: 'rejected-by-mind' }
    }

    // 验收对象是「实际要用的那份档案」：Mind 改写过就验改写后的。
    const effective =
      typeof archive === 'string' && archive.trim() !== ''
        ? { ...proposal, archive: archive.trim() }
        : proposal
    const problems = verifyProposal(effective, { loops: this.listLoops() })
    if (problems.length > 0) {
      throw new Error(`还没接得上，不能替换：${problems.join('；')}`)
    }

    let appliedSeq = null
    let replacement = 'not-attempted'
    let applied = false
    if (typeof replace === 'function') {
      // 替换动作由调用方注入（生产实现是 DSH 的 /compact；测试里可以给假实现）。
      try {
        const outcome = await replace(agent)
        if (outcome?.applied === true) {
          appliedSeq = outcome.seq ?? this.state.counters.obs
          replacement = 'applied'
          applied = true
        } else {
          replacement = outcome?.reason ?? 'replacement-refused'
        }
      } catch (error) {
        replacement = `threw:${String(error?.message ?? error).slice(0, 80)}`
      }
    } else {
      replacement = 'no-replacer'
    }

    // 先记「批准」，只有真的替换成功才记「已应用」；不能先写 applied 再试替换。
    await this.enqueue(() =>
      appendRecord(this.store, 'folds', {
        op: applied ? 'apply' : 'approve',
        foldId: id,
        at,
        by: 'mind',
        archive: effective.archive !== proposal.archive ? effective.archive : null,
        appliedSeq,
      }),
    )
    return {
      proposal: this.state.folds.get(id),
      settled: applied ? 'applied' : 'approved',
      // 提案已验收 = 已记账；contextReplaced 表示上下文是否真的被替换。
      contextReplaced: applied,
      reason: replacement,
    }
  }

  // ── 念旧内容：详情仓（SPEC §2.2） ──────────────────────────────────

    /** 完整模式用：详情仓有指针就读回全文，否则用内联。 */
  fullDetail(note) {
    if (note === undefined || note === null) return null
    if (typeof note.detailRef === 'string' && note.detailRef !== '') {
      // state.details 是追加的数组（不是 Map），按 hash 找最近一条。
      const entry = [...this.state.details].reverse().find((item) => item?.hash === note.detailRef)
      if (entry !== undefined && typeof entry.text === 'string') return entry.text.slice(0, 4000)
    }
    return typeof note.detail === 'string' ? note.detail.slice(0, 4000) : null
  }

/** 把一份长内容存进详情仓，返回 hash 与索引记录。 */
  async storeDetail(input) {
    const entry = await putDetail(this.stateDir, {
      ...input,
      at: input?.at ?? this.now(),
      turn: input?.turn ?? this.turn,
    })
    await this.enqueue(() => appendRecord(this.store, 'details', entry))
    return entry
  }

  readDetailText(hash) {
    return readDetail(this.stateDir, hash)
  }

  /** 按时间/开环/分支/实体/关键词检索。hash 只取回，检索靠索引。 */
  /**
   * 念旧：一个入口查所有历史（详情仓、决定账、观测原文、分支、事实）。
   * 之前只查详情仓——而详情仓只有长文本才会写，于是「查什么都不出来」。
   */
  recall({ query = null, entity = null, loop = null, branch = null, sinceDay = null, limit = 20 } = {}) {
    const needle = query === null ? null : String(query).toLowerCase()
    const match = (text) => (needle === null ? true : String(text ?? '').toLowerCase().includes(needle))
    const dayOk = (at) => (sinceDay === null ? true : this.dayAt(at) >= sinceDay)
    const hits = []

    for (const entry of searchIndex(this.state.details, { query, entity, loop, branch, sinceDay, limit: 50 })) {
      hits.push({ kind: 'detail', id: entry.hash, hash: entry.hash, at: entry.createdAt, day: entry.day, text: entry.preview })
    }
    for (const note of this.state.notes) {
      if (!dayOk(note.at)) continue
      if (loop !== null && !(note.loops ?? []).includes(loop)) continue
      if (branch !== null && note.branch !== branch) continue
      if (!match(`${note.claim} ${note.why} ${note.detail ?? ''}`)) continue
      hits.push({ kind: 'note', id: note.id, at: note.at, day: this.dayAt(note.at), text: note.claim })
    }
    for (const entry of this.state.observations) {
      if (entry.kind !== 'user' && entry.kind !== 'assistant') continue
      if (!dayOk(entry.at ?? 0)) continue
      if (!match(entry.text)) continue
      hits.push({ kind: 'utterance', id: `U-${entry.seq}`, at: entry.at ?? 0, day: entry.day ?? 0, text: String(entry.text ?? '').slice(0, 160) })
    }
    for (const entry of this.state.branches.values()) {
      if (branch !== null && entry.id !== branch) continue
      if (!dayOk(entry.createdAt)) continue
      const blob = `${entry.label} ${entry.summary} ${entry.context?.premise ?? ''} ${(entry.context?.quotes ?? []).join(' ')}`
      if (!match(blob)) continue
      hits.push({ kind: 'branch', id: entry.id, at: entry.createdAt, day: this.dayAt(entry.createdAt), text: `${entry.label}｜${entry.summary}` })
    }
    for (const fact of this.state.facts.values()) {
      if (!match(fact.claim)) continue
      const at = fact.revisedAt ?? fact.createdAt ?? 0
      if (!dayOk(at)) continue
      if (entity !== null && !String(fact.claim).includes(entity)) continue
      hits.push({ kind: 'fact', id: fact.id, at, day: this.dayAt(at), text: fact.claim })
    }

    return hits.sort((a, b) => b.at - a.at).slice(0, limit)
  }

  /** 回收：只删没被任何 note 引用、且超过保留期的详情。 */
  async gcDetails({ retentionDays = 30 } = {}) {
    const referenced = new Set()
    for (const note of this.state.notes) {
      if (typeof note.detailRef === 'string' && note.detailRef !== '') referenced.add(note.detailRef)
    }
    for (const entry of this.state.details) {
      if (entry.refs.some((ref) => this.state.notes.some((note) => note.id === ref))) referenced.add(entry.hash)
    }
    return gcDetails(this.stateDir, {
      entries: this.state.details,
      referencedHashes: referenced,
      now: this.now(),
      retentionDays,
    })
  }

  /** 回合结束后真正完成替换时补记（提案状态不变，只补 appliedSeq）。 */
  async markFoldReplaced(id, appliedSeq, reason = null) {
    await this.enqueue(() =>
      appendRecord(this.store, 'folds', { op: 'apply-late', foldId: id, appliedSeq, reason, at: this.now() }),
    )
    await this.recordAction({
      action: '折叠替换',
      target: id,
      result: appliedSeq === null ? `失败：${reason ?? 'unknown'}` : '成功',
      refs: [id],
    }).catch(() => undefined)
    // 失败要看得到：投一条 note，它会出现在「流水」里。
    if (appliedSeq === null && reason !== null) {
      try {
        await this.deliverNote({
          kind: 'fold',
          claim: `折叠替换没成功：${String(reason).slice(0, 60)}`,
          why: 'fold:replace-failed',
          refs: [id],
          conf: 'low',
          detail: String(reason).slice(0, 800),
        })
      } catch {
        /* 记账失败时不再抛二次错误 */
      }
    }
    return this.state.folds.get(id)
  }

  status() {
    const loops = this.listLoops()
    const view = this.inboxView({ all: true })
    return {
      session: this.sessionId,
      turn: this.turn,
      epoch: this.state.epoch,
      day: this.dayAt(this.now()),
      observations: this.state.counters.obs,
      loops: {
        active: loops.filter((loop) => loop.status === 'active').length,
        dormant: loops.filter((loop) => loop.status === 'dormant').length,
        folded: loops.filter((loop) => loop.status === 'folded').length,
        closed: loops.filter((loop) => loop.status === 'closed').length,
        cap: this.loopCap(),
        aging: { dormantAfterDays: DORMANT_AFTER_DAYS, foldedAfterDays: FOLDED_AFTER_DAYS },
      },
      facts: {
        active: this.listFacts().length,
        stale: [...this.state.facts.values()].filter((fact) => fact.stale).length,
      },
      inbox: { pending: view.previews.length + view.hiddenCount, byTier: view.byTier },
      notes: this.state.notes.length,
      jobs: this.jobReport(),
      // 余量信号：只报可观测的字数/条数；缓存命中未由宿主暴露，明确标 null，不拿字节数冒充。
      context: (() => {
        const headChars = String(this.state.inkHead ?? '').length
        const tailCount = (this.state.inkTail ?? []).length
        const facts = this.listFacts()
        const usage = this.lastUsage
        const cacheBase = usage === null ? null : (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0)
        return {
          l3Chars: this.l3Snapshot().text.length,
          head: { chars: headChars, max: DEFAULTS.inkHeadMaxChars },
          tail: { count: tailCount, limit: DEFAULTS.inkTailLimit },
          facts: {
            count: facts.length,
            chars: facts.reduce((sum, fact) => sum + String(fact.claim ?? '').length, 0),
          },
          loops: { active: loops.filter((loop) => loop.status === 'active').length, cap: this.loopCap() },
          usage,
          cacheRead: usage?.cacheReadTokens ?? null,
          // inputTokens 是非缓存输入；命中率按 cacheRead /（输入 + 缓存读）算，和宿主 UI 同口径。
          cacheHitRatio: usage === null || cacheBase === null || cacheBase <= 0 || usage.cacheReadTokens === null
            ? null
            : Math.round((usage.cacheReadTokens / cacheBase) * 1000) / 1000,
          cacheReadNote: usage === null
            ? '宿主尚未报告 usage；不要用字符数代替缓存命中'
            : '来自 assistant/message.usage；inputTokens 是非缓存输入',
        }
      })(),
    }
  }

  /**
   * L3：Mind 每轮看见的后台摘要。text（原文）与 sections（分节现值）出自同一次装配，
   * 快照的 l3 块与 prompt.js 注入的 miopiik:l3 因此永远同文（防漂移靠结构，不靠约定）。
   */
  /** 截短一行，给 ID 短标签用。 */
  shortLabel(text, max = 24) {
    const value = String(text ?? '').replace(/\s+/gu, ' ').trim()
    if (value === '') return ''
    return value.length > max ? `${value.slice(0, max)}…` : value
  }

  /** ID 的短标签：第一次回给 Mind 时必须带「这是什么」。 */
  labelOf(id) {
    if (typeof id !== 'string' || id === '') return ''
    const prefix = id.slice(0, 1)
    if (prefix === 'J') return this.state.jobs.get(id)?.label ?? ''
    if (prefix === 'B') return this.state.branches.get(id)?.label ?? ''
    if (prefix === 'F') return this.state.facts.get(id)?.claim ?? ''
    if (prefix === 'L') return this.state.loops.get(id)?.text ?? ''
    if (prefix === 'I') return this.state.inbox.get(id)?.claim ?? ''
    if (prefix === 'P') return this.listDrafts().find((draft) => draft.id === id)?.title ?? ''
    if (prefix === 'D') {
      const note = [...this.state.notes].reverse().find((entry) => entry.id === id)
      return note?.claim ?? ''
    }
    return ''
  }

  formatRef(id) {
    if (typeof id !== 'string' || id === '') return ''
    const label = this.shortLabel(this.labelOf(id), 18)
    return label === '' ? id : `${id}「${label}」`
  }

  /**
   * L3 渲染：扁平事件日志，类型前缀 历史 / 需你决定 / 简报。
   * - 不写事实、开环、运行中、草稿、负载、节奏；这些留在账本，Mind 按需拉。
   * - 分支更新归 [简报]；ID 第一次出现带短标签。
   * - 空就是空串，不制造噪音。
   */
  renderL3() {
    const lines = []
    const today = this.dayAt(this.now())
    const hardBreak = [...this.state.briefings]
      .reverse()
      .find((record) => record.kind === 'hard-break' && record.detectedDay === today)
    const briefing = this.latestBriefing()

    if (hardBreak !== undefined) {
      lines.push(`[历史] 上次停在 ${dayLabel(hardBreak.day)}，没有收工简报`)
      const materials = [...this.state.briefings]
        .reverse()
        .find((record) => record.kind === 'auto-materials' && record.day === hardBreak.day)
      if (materials !== undefined && materials.progress) {
        lines.push(`[历史] 盘外素材：${this.shortLabel(materials.progress, 40)}`)
      }
    } else if (briefing !== null && briefing.day < today) {
      const handoff = [briefing.progress, briefing.next ? `下步：${briefing.next}` : '']
        .filter((part) => part !== '')
        .join('；')
      lines.push(`[历史] 交接简报（${dayLabel(briefing.day)}）：${this.shortLabel(handoff || '（简报没有留下下一句）', 90)}`)
      const updates = this.state.briefings.filter(
        (record) => record.kind === 'overnight' && record.afterBriefingAt === briefing.at,
      )
      if (updates.length > 0) {
        lines.push(`[历史] 隔夜更新：${updates.map((update) => this.shortLabel(update.text, 40)).join('；')}`)
      }
    } else {
      const lastObserved = this.state.observations[this.state.observations.length - 1]
      const lastDay = lastObserved !== undefined && Number.isFinite(lastObserved.day) ? lastObserved.day : today
      if (today - lastDay >= 1) {
        lines.push(`[历史] 上次对话停在 ${dayLabel(lastDay)}，没有收工简报`)
        // 没有 hard-break 记录时也要把盘外素材带出来，不能让它变成死记录。
        const materials = [...this.state.briefings]
          .reverse()
          .find((record) => record.kind === 'auto-materials' && record.day === lastDay)
        if (materials !== undefined && materials.progress) {
          lines.push(`[历史] 盘外素材：${this.shortLabel(materials.progress, 40)}`)
        }
      }
    }

    const opening = hardBreak !== undefined || (briefing !== null && briefing.day < today)
    if (opening) {
      // 跨天交接只带短索引：Mind 听到「继续昨天那个」时能对上号，再按需查明细。
      const open = this.listLoops().filter((loop) => loop.status === 'active').slice(0, 4)
      if (open.length > 0) {
        const all = this.listLoops().filter((loop) => loop.status === 'active').length
        const suffix = all > open.length ? ` 等 ${all} 条；ink_loops list` : ''
        lines.push(`[历史] 未结：${open.map((loop) => `${loop.id}（${loop.type}）`).join('、')}${suffix}`)
      }
    }
    const starred = [...this.state.inbox.values()].filter((item) => item.status === 'starred')
    if (opening && starred.length > 0) {
      lines.push(`[历史] 星标 ${starred.length} 条：${starred.slice(0, 3).map((item) => this.formatRef(item.id)).join('、')}`)
    }

    // 需你决定：阻塞、收工与折叠。低置信结论随简报留待核对。
    const today2 = this.dayAt(this.now())
    const wroteToday = this.state.briefings.some(
      (record) => record.day === today2 && (record.kind === undefined || record.kind === null),
    )
    const closing = [...this.state.briefings]
      .reverse()
      .find((record) => record.kind === 'closing-signal' && record.day === today2)
    if (closing !== undefined && !wroteToday) {
      lines.push(`[需你决定] 这次对话像是在收工：要写交接吗？（「${this.shortLabel(closing.quote, 20)}」）`)
    }
    const pendingFold = this.pendingFold()
    if (pendingFold !== null) {
      lines.push(`[需你决定] 折叠提案 ${pendingFold.id}：档案 ${pendingFold.archive.trim().length} 字，牵动开环 ${pendingFold.settlements.length} 条；要审吗？`)
    }
    const allUnread = [...this.state.inbox.values()].filter((item) => item.status === 'unread')
    const activeLoopIds = new Set(activeLoops(this.listLoops()).map((loop) => loop.id))
    const notesById = new Map(this.state.notes.map((note) => [note.id, note]))
    const decisions = []
    const updates = []
    for (const raw of allUnread) {
      const item = this.inboxItemWithBranch(raw)
      if (item.blocking) decisions.push(item)
      else updates.push(item)
    }
    const viewOptions = { currentEpoch: this.state.epoch, activeLoopIds }
    const inboxLine = (item) => {
      const branch = item.branchId ? ` · ${this.formatRef(item.branchId)}` : ''
      const prior = notesById.get(item.noteId)?.contradiction?.utteranceId
      const correction = prior ? ` · 待核对先前说法 ${prior}` : ''
      const question = item.question === null ? '' : ` → ${this.shortLabel(item.question, 40)}`
      return `${item.id}「${this.shortLabel(item.claim, 60)}」${branch}${correction}${question}`
    }
    const decisionView = selectView(decisions, viewOptions)
    for (const { item } of decisionView.previews) lines.push(`[需你决定] ${inboxLine(item)}`)
    if (decisionView.hiddenCount > 0) {
      lines.push(`[需你决定] …还有 ${decisionView.hiddenCount} 条未展开；ink_inbox list`)
    }

    // 在途作业：独立 180 字预算，不被后面的简报预算挤掉；最多两行。
    for (const line of this.l3JobLines()) lines.push(line)

    // Ink 的「看似已解」提示：必须真的进 L3 文本，否则 Ink 的判断永远送不到 Mind。
    const suggested = activeLoops(this.listLoops()).filter((loop) => loop.suggestedClose === true)
    if (suggested.length > 0) {
      const shown = suggested.slice(0, 2)
      const suffix = suggested.length > shown.length ? ` 等 ${suggested.length} 条` : ''
      lines.push(`[简报] 看似已解：${shown.map((loop) => `${loop.id}「${this.shortLabel(loop.text, 16)}」`).join('、')}${suffix}；确认后 ink_loops close 或 drop`)
    }
    const latestUserSeq = this.latestUserSeq()
    const research = [...this.state.branches.values()].find((branch) => {
      if (branch.status !== 'open' || branch.inquiry === null || branch.inquiry === undefined) return false
      if (!['open', 'judged'].includes(branch.inquiry.status)) return false
      const judgment = branch.judgment
      if (judgment !== null && judgment !== undefined && judgment.revision === branch.inquiry.revision) {
        return judgment.acknowledged !== true
      }
      // 无结果的开放问题只在仍与当前原话相关时出现；用户换话题后留在分支里，不追着刷屏。
      return Array.isArray(branch.inquiry.refs) && branch.inquiry.refs.includes(`U-${latestUserSeq}`)
    })
    if (research !== undefined) {
      const line = renderInquiryLine(research)
      if (line !== '') lines.push(this.shortLabel(line, 132))
    }

    // 先看可接回对话的结果，再看动作与分支状态。Mind 可以决定何时打开或缓读。
    let briefChars = 0
    let hiddenBrief = 0
    const pushBrief = (line) => {
      if (briefChars > 0 && briefChars + line.length > L3_BRIEF_CHARS) {
        hiddenBrief += 1
        return false
      }
      lines.push(line)
      briefChars += line.length
      return true
    }
    const updateView = selectView(updates, viewOptions)
    // 参考信号：安静时长由 Mind 判断要不要在话题间隙提起；不生成收件箱提醒。
    const idle = this.idleSignal()
    if (idle !== null) {
      pushBrief(`[参考] 已安静约 ${idle.minutes} 分钟${idle.loop === null ? '' : `；还悬着 ${idle.loop.id}「${idle.loop.text}」`}；要不要提起由你判断`)
    }
    // 上下文余量：只在接近容量边界时提示，避免变成常驻噪音。
    const headChars = String(this.state.inkHead ?? '').length
    const tailCount = (this.state.inkTail ?? []).length
    if (headChars >= DEFAULTS.inkHeadMaxChars * 0.75 || tailCount >= DEFAULTS.inkTailLimit * 0.75) {
      pushBrief(`[参考] Ink 上下文接近上限：head ${headChars}/${DEFAULTS.inkHeadMaxChars} 字，tail ${tailCount}/${DEFAULTS.inkTailLimit} 条；必要时先折叠`)
    }
    for (const { item } of updateView.previews) pushBrief(`[简报] ${inboxLine(item)}`)
    const actions = (this.state.inkTail ?? []).filter((entry) => entry.kind === 'action').reverse()
    for (const entry of actions) {
      const refs = (entry.refs ?? [])
        .map((id) => this.formatRef(id))
        .filter((text) => text !== '')
        .slice(0, 2)
      pushBrief(`[简报] ${this.shortLabel(entry.text, 80)}${refs.length > 0 ? ` · ${refs.join('、')}` : ''}`)
    }
    const branches = [...this.state.branches.values()]
    const branchLines = describeBranches(
      branches,
      [...this.state.jobs.values()],
      { max: branches.length },
    )
    for (const line of branchLines) pushBrief(`[简报] ${line}`)
    const hiddenInbox = updateView.hiddenCount
    if (hiddenBrief + hiddenInbox > 0) {
      lines.push(`[简报] …还有 ${hiddenBrief + hiddenInbox} 条未展开；ink_status / ink_inbox list`)
    }

    let visible = lines.slice(0, MAX_L3_LINES)
    if (lines.length > MAX_L3_LINES) {
      visible = lines.slice(0, MAX_L3_LINES - 1)
      visible.push(`[简报] …还有 ${lines.length - (MAX_L3_LINES - 1)} 行未展开；ink_status`)
    }
    return {
      text: visible.length === 0 ? '' : visible.join('\n'),
      generatedAt: this.now(),
      sections: {
        facts: this.listFacts().map((fact) => ({
          id: fact.id,
          claim: fact.claim,
          conf: fact.conf,
          source: fact.source,
          scope: fact.scope ?? 'session',
        })),
        loops: activeLoops(this.listLoops()).map((loop) => ({
          id: loop.id,
          text: loop.text,
          type: loop.type,
          closureCondition: loop.closureCondition,
          suggestedClose: loop.suggestedClose === true,
        })),
        inbox: this.inboxView({ all: false }).previews.map((entry) => ({
          id: entry.item.id,
          tier: ['T0', 'T1', 'T2', 'T3'][entry.tier],
          claim: entry.item.claim,
          question: entry.item.question,
        })),
        jobs: this.liveJobs().slice(0, 5),
        inquiries: [...this.state.branches.values()]
          .filter((branch) => branch.status === 'open' && branch.inquiry !== null && branch.inquiry !== undefined)
          .map((branch) => ({ branch: branch.id, ...branch.inquiry, judgment: branch.judgment ?? null })),
      },
    }
  }

  /** 预装配：回合结束后调用；下一轮优先用这份，不在请求装配时现算。 */
  prepareL3() {
    const fresh = this.renderL3()
    this.l3Prepared = {
      ...fresh,
      version: this.state.l3Version ?? 0,
      day: this.dayAt(this.now()),
      idleBucket: this.idleSignal()?.bucket ?? null,
      jobsBucket: this.l3JobsBucket(),
      userSeq: this.latestUserSeq(),
    }
    return this.l3Prepared
  }

  /** 取当前可用的 L3：预装配快照版本匹配就用它；否则现算一次（首轮无快照 / 有变更）。 */
  l3Snapshot() {
    const version = this.state.l3Version ?? 0
    const day = this.dayAt(this.now())
    const idleBucket = this.idleSignal()?.bucket ?? null
    const jobsBucket = this.l3JobsBucket()
    const userSeq = this.latestUserSeq()
    if (
      this.l3Prepared !== null &&
      this.l3Prepared.version === version &&
      this.l3Prepared.day === day &&
      (this.l3Prepared.idleBucket ?? null) === idleBucket &&
      (this.l3Prepared.jobsBucket ?? null) === jobsBucket &&
      (this.l3Prepared.userSeq ?? 0) === userSeq
    ) {
      return this.l3Prepared
    }
    const fresh = this.renderL3()
    this.l3Prepared = { ...fresh, version, day, idleBucket: this.idleSignal()?.bucket ?? null, jobsBucket, userSeq }
    return this.l3Prepared
  }

  assembleL3() {
    return this.l3Snapshot()
  }

  /** L3 原文（prompt.js 注入 miopiik:l3 用的就是它）：空着就是空串，不制造噪音。 */
  l3Text() {
    const snapshot = this.l3Snapshot()
    // prompt.js 每轮注入的就是这一版；「所见」页面读注入版本，不读当前后台。
    this.l3Injected = snapshot
    // 结果一旦真正注入 L3，就视为已送达 Mind；不再要求 Mind 额外调工具确认。
    const surfaced = [...this.state.branches.values()].find(
      (branch) => branch.status === 'open' && branch.judgment !== null && branch.judgment !== undefined && branch.judgment.revision === branch.inquiry?.revision && branch.judgment.acknowledged !== true && renderInquiryLine(branch) !== '',
    )
    if (surfaced !== undefined && this._autoAckingJudgment !== surfaced.id) {
      this._autoAckingJudgment = surfaced.id
      void this.acknowledgeInquiryJudgment(surfaced.id)
        .catch(() => undefined)
        .finally(() => {
          if (this._autoAckingJudgment === surfaced.id) this._autoAckingJudgment = null
        })
    }
    return snapshot.text
  }

  /** 可选简洁回答风格（由插件设置 conciseReplies 显式开启）。 */
  styleContext() {
    if (readConfig(this.config, 'conciseReplies') !== true) return ''
    return '## 回答风格（可选）\n先接住眼前的话，像聊天不像写报告；够说清就停，不默认铺标题、分节、总结或长清单。Markdown 与紧凑 IUI 按内容自然用，组件细节不在正文复述，只有用户要细节时才展开。'
  }
}
