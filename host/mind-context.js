/**
 * Mind 的 L3 装配流水线：选择 → 排序 → 裁剪 → 回执关联。
 *
 * 纯输入/输出（不读写账本、不改 Engine 状态），便于直接测试；
 * Engine 只负责提供当前状态、格式化助手与把结果写入快照。
 */

import { assessDecisionBasisText, isPlainHandoff } from './decisions.js'
import { selectView } from './inbox.js'
import { activeLoops } from './loops.js'
import { describeBranches } from './branches.js'
import { renderInquiryLine } from './inquiry.js'
import { DEFAULTS } from './config-defaults.js'
import { createDeliveryPolicy, judgmentKey } from './delivery.js'

const TIER_NAMES = ['T0', 'T1', 'T2', 'T3']

function asMap(value) {
  if (value instanceof Map) return value
  const map = new Map()
  for (const entry of Array.isArray(value) ? value : []) {
    if (entry?.id !== undefined && entry?.id !== null) map.set(entry.id, entry)
  }
  return map
}

function asArray(value) {
  if (value instanceof Map) return [...value.values()]
  return Array.isArray(value) ? value : []
}

/** 在途作业行：独立预算、最多两行，排在简报预算之前。 */
export function formatJobLines(jobs, { shortLabel, maxChars = 180 } = {}) {
  const out = []
  let used = 0
  for (const job of asArray(jobs)) {
    if (job.state === 'running' && job.elapsedSec < 60) continue
    const minutes = Math.max(1, Math.round(job.elapsedSec / 60))
    const label = shortLabel(job.label, 18)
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
    if (used > 0 && used + line.length > maxChars) break
    out.push(line)
    used += line.length
  }
  return out
}

/**
 * 单一装配流程：所有 L3 文本行、预算/行数裁剪、判断回执与分节选择都在这里完成。
 */
export function assembleMindContext({
  today,
  observations = [],
  briefings = [],
  loops = [],
  branches = new Map(),
  jobs = new Map(),
  notes = [],
  inbox = [],
  inkHead = '',
  inkTail = [],
  epoch = 0,
  pendingFold = null,
  idle = null,
  jobLines = [],
  shortLabel,
  formatRef,
  dayLabel,
  maxLines = 12,
  briefChars = 400,
} = {}) {
  const branchList = asArray(branches)
  const jobList = asArray(jobs)
  const branchMap = asMap(branches)
  const jobMap = asMap(jobs)
  const loopList = asArray(loops)
  const noteList = asArray(notes)
  const inboxList = asArray(inbox)
  const policy = createDeliveryPolicy({
    observations,
    branches: branchMap,
    loops: loopList,
    jobs: jobMap,
    notes: noteList,
  })
  const lines = []

  // 只提醒当轮减负。不能替用户决定、挡住明确的任务，也不变更任何后台状态。
  const current = observations.findLast(entry => entry.kind === 'user')
  if (isPlainHandoff(current?.text)) {
    lines.push('[本轮] 一句接住即可，沿用已有决定，别把自己的建议说成定论，也不承诺通知，勿调用工具盘点后台、汇报、定稿或追问。已有工作按原授权继续，真正阻塞或现实风险除外。')
  } else if (assessDecisionBasisText(current?.text).reason === 'fatigue-handoff') {
    lines.push('[本轮] 用户可能想少操心。保留明确改口，只讨论时在对话内给出文字，要成品就只给成品。勿调用工具盘点后台、预告调查、定稿或追问。仅真正阻塞或现实风险例外。')
  }

  if (/(?:^|[，。！？、；,!\n])\s*(?:直接|请|先)?(?:只(?:给我|要|回|答|说|用)|给我)(?:一|两|二|三|四|五|六|七|八|九|十|\d+)(?:个字|句|行|字)/u.test(current?.text ?? '')) {
    lines.push('[本轮] 遵守用户明确的篇幅要求，只交付所求文字，省去前言、理由和进度说明，除非用户要求。')
  }

  // 历史：跨天断点 / 交接简报 / 盘外素材。
  const hardBreak = [...briefings]
    .reverse()
    .find((record) => record.kind === 'hard-break' && record.detectedDay === today)
  let briefing = null
  for (let index = briefings.length - 1; index >= 0; index -= 1) {
    if (briefings[index].kind === undefined || briefings[index].kind === null) {
      briefing = briefings[index]
      break
    }
  }
  const materialsFor = (day) => [...briefings]
    .reverse()
    .find((record) => record.kind === 'auto-materials' && record.day === day)
  if (hardBreak !== undefined) {
    lines.push(`[历史] 上次停在 ${dayLabel(hardBreak.day)}，没有收工简报`)
    const materials = materialsFor(hardBreak.day)
    if (materials !== undefined && materials.progress) {
      lines.push(`[历史] 盘外素材：${shortLabel(materials.progress, 40)}`)
    }
  } else if (briefing !== null && briefing.day < today) {
    const handoff = [briefing.progress, briefing.next ? `下步：${briefing.next}` : '']
      .filter((part) => part !== '')
      .join('；')
    lines.push(`[历史] 交接简报（${dayLabel(briefing.day)}）：${shortLabel(handoff || '（简报没有留下下一句）', 90)}`)
    const updates = briefings.filter(
      (record) => record.kind === 'overnight' && record.afterBriefingAt === briefing.at,
    )
    if (updates.length > 0) {
      lines.push(`[历史] 隔夜更新：${updates.map((update) => shortLabel(update.text, 40)).join('；')}`)
    }
  } else {
    const lastObserved = observations[observations.length - 1]
    const lastDay = lastObserved !== undefined && Number.isFinite(lastObserved.day) ? lastObserved.day : today
    if (today - lastDay >= 1) {
      lines.push(`[历史] 上次对话停在 ${dayLabel(lastDay)}，没有收工简报`)
      const materials = materialsFor(lastDay)
      if (materials !== undefined && materials.progress) {
        lines.push(`[历史] 盘外素材：${shortLabel(materials.progress, 40)}`)
      }
    }
  }

  const opening = hardBreak !== undefined || (briefing !== null && briefing.day < today)
  const active = activeLoops(loopList)
  if (opening) {
    const open = active.slice(0, 4)
    if (open.length > 0) {
      const suffix = active.length > open.length ? ` 等 ${active.length} 条；ink_loops list` : ''
      lines.push(`[历史] 未结：${open.map((loop) => `${loop.id}（${loop.type}）`).join('、')}${suffix}`)
    }
  }
  const starred = inboxList.filter((item) => item.status === 'starred')
  if (opening && starred.length > 0) {
    lines.push(`[历史] 星标 ${starred.length} 条：${starred.slice(0, 3).map((item) => formatRef(item.id)).join('、')}`)
  }

  // 需你决定：真正阻塞、收工与折叠。
  const wroteToday = briefings.some(
    (record) => record.day === today && (record.kind === undefined || record.kind === null),
  )
  const closing = [...briefings]
    .reverse()
    .find((record) => record.kind === 'closing-signal' && record.day === today)
  if (closing !== undefined && !wroteToday) {
    lines.push(`[需你决定] 这次对话像是在收工：要写交接吗？（「${shortLabel(closing.quote, 20)}」）`)
  }
  if (pendingFold !== null) {
    lines.push(`[需你决定] 折叠提案 ${pendingFold.id}：档案 ${pendingFold.archive.trim().length} 字，牵动开环 ${pendingFold.settlements.length} 条；要审吗？`)
  }

  const notesById = new Map(noteList.map((note) => [note.id, note]))
  const decisions = []
  const updates = []
  for (const item of inboxList) {
    if (item.status !== 'unread') continue
    if (item.blocking) decisions.push(item)
    else if (policy.visibleInboxItem(item)) updates.push(item)
  }
  const viewOptions = { currentEpoch: epoch, activeLoopIds: new Set(active.map((loop) => loop.id)) }
  const inboxLine = (item) => {
    const branch = item.branchId ? ` · ${formatRef(item.branchId)}` : ''
    const prior = notesById.get(item.noteId)?.contradiction?.utteranceId
    const correction = prior ? ` · 待核对先前说法 ${prior}` : ''
    const question = item.question === null ? '' : ` → ${shortLabel(item.question, 40)}`
    return `${item.id}「${shortLabel(item.claim, 60)}」${branch}${correction}${question}`
  }
  const decisionView = selectView(decisions, viewOptions)
  for (const { item } of decisionView.previews) lines.push(`[需你决定] ${inboxLine(item)}`)
  if (decisionView.hiddenCount > 0) {
    lines.push(`[需你决定] …还有 ${decisionView.hiddenCount} 条未展开；ink_inbox list`)
  }

  for (const line of jobLines) lines.push(line)

  const suggested = active.filter((loop) => loop.suggestedClose === true && policy.visibleLoop(loop))
  if (suggested.length > 0) {
    const shown = suggested.slice(0, 2)
    const suffix = suggested.length > shown.length ? ` 等 ${suggested.length} 条` : ''
    lines.push(`[简报] 看似已解：${shown.map((loop) => `${loop.id}「${shortLabel(loop.text, 16)}」`).join('、')}${suffix}；确认后 ink_loops close 或 drop`)
  }

  // 研究问题/结果行；只在最终未被裁掉时关联可确认回执。
  const research = branchList.find((branch) => {
    if (branch.status !== 'open' || branch.inquiry === null || branch.inquiry === undefined) return false
    if (!['open', 'judged'].includes(branch.inquiry.status)) return false
    if (!policy.visibleInquiry(branch)) return false
    const judgment = branch.judgment
    if (judgment !== null && judgment !== undefined && judgment.revision === branch.inquiry.revision) {
      return judgment.acknowledged !== true
    }
    return true
  })
  const receipts = []
  if (research !== undefined) {
    const line = renderInquiryLine(research)
    // 不能让长问题或建议挤掉证据的适用范围。超预算时只交付完整证据和未知项，
    // 不把半句结论交给 Mind，也不给删节后的结果签收。
    const compact = value => String(value).replace(/\s+/gu, ' ').trim()
    const result = research.judgment
    let display = shortLabel(line, 132)
    if (result && result.revision === research.inquiry.revision && display !== compact(line)) {
      const link = '…详见 ink_branch get ' + research.id
      const evidence = compact(result.evidence)
      const remaining = result.unknown ? '；仍未知：' + compact(result.unknown) : ''
      const limited = '[研究] ' + research.id + '：' + evidence + remaining + link
      display = limited.length <= 132 ? limited : '[研究] 完整证据和限制条件' + link
    }
    if (line !== '' && display !== '') {
      lines.push(display)
      const judgment = research.judgment
      const normalized = compact(line)
      if (
        display === normalized &&
        judgment !== null && judgment !== undefined &&
        judgment.revision === research.inquiry.revision &&
        judgment.acknowledged !== true
      ) {
        receipts.push({
          branchId: research.id,
          revision: research.inquiry.revision,
          judgmentKey: judgmentKey(judgment),
          line: normalized,
        })
      }
    }
  }

  // 简报预算：参考信号、普通结果、动作与分支状态。
  let usedBrief = 0
  let hiddenBrief = 0
  const pushBrief = (line) => {
    if (usedBrief > 0 && usedBrief + line.length > briefChars) {
      hiddenBrief += 1
      return false
    }
    lines.push(line)
    usedBrief += line.length
    return true
  }
  const updateView = selectView(updates, viewOptions)
  if (idle !== null) {
    const loop = idle.loop === null || idle.loop === undefined
      ? ''
      : `；还悬着 ${idle.loop.id}「${idle.loop.text}」`
    pushBrief(`[参考] 已安静约 ${idle.minutes} 分钟${loop}；要不要提起由你判断`)
  }
  const headChars = String(inkHead ?? '').length
  const tailCount = asArray(inkTail).length
  if (headChars >= DEFAULTS.inkHeadMaxChars * 0.75 || tailCount >= DEFAULTS.inkTailLimit * 0.75) {
    pushBrief(`[参考] Ink 上下文接近上限：head ${headChars}/${DEFAULTS.inkHeadMaxChars} 字，tail ${tailCount}/${DEFAULTS.inkTailLimit} 条；必要时先折叠`)
  }
  for (const { item } of updateView.previews) pushBrief(`[简报] ${inboxLine(item)}`)
  const actions = asArray(inkTail).filter((entry) => entry.kind === 'action').reverse()
  for (const entry of actions) {
    if (!policy.visibleAction(entry)) continue
    const refs = (entry.refs ?? [])
      .map((id) => formatRef(id))
      .filter((text) => text !== '')
      .slice(0, 2)
    pushBrief(`[简报] ${shortLabel(entry.text, 80)}${refs.length > 0 ? ` · ${refs.join('、')}` : ''}`)
  }
  const visibleBranches = branchList.filter((branch) => policy.visibleBranch(branch))
  const branchLines = describeBranches(visibleBranches, jobList, { max: branchList.length })
  for (const line of branchLines) pushBrief(`[简报] ${line}`)
  if (hiddenBrief + updateView.hiddenCount > 0) {
    lines.push(`[简报] …还有 ${hiddenBrief + updateView.hiddenCount} 条未展开；ink_status / ink_inbox list`)
  }

  let visible = lines.slice(0, maxLines)
  if (lines.length > maxLines) {
    visible = lines.slice(0, Math.max(0, maxLines - 1))
    visible.push(`[简报] …还有 ${lines.length - (maxLines - 1)} 行未展开；ink_status`)
  }
  const visibleSet = new Set(visible)
  const sectionInbox = selectView([...decisions, ...updates], viewOptions)
  return {
    text: visible.length === 0 ? '' : visible.join('\n'),
    judgmentReceipts: receipts.filter((receipt) => visibleSet.has(receipt.line)),
    inboxSection: sectionInbox.previews.map(({ item, tier }) => ({
      id: item.id,
      tier: TIER_NAMES[tier] ?? 'T3',
      claim: item.claim,
      question: item.question,
    })),
    inquirySection: branchList
      .filter((branch) => branch.status === 'open' && branch.inquiry !== null && branch.inquiry !== undefined && policy.visibleInquiry(branch))
      .map((branch) => ({ branch: branch.id, ...branch.inquiry, judgment: branch.judgment ?? null })),
  }
}
