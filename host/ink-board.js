/** Ink's working set. Links are observations about two specific questions, never authority. */
import { inkEventTimeline, inkPublicEvent, jobTopicId } from './ink-events.js'
import { projectWork } from './ink-work.js'

const TERMINAL = new Set(['done', 'failed', 'canceled', 'late'])
const MAX_TOPICS = 12
const MAX_WORK = 12
const MAX_EVENTS = 24

export function currentConnection(branch, branches) {
  const link = branch?.connection
  const target = branches.get(link?.target)
  if (!link || !target || branch.id === target.id || branch.status !== 'open' || target.status !== 'open') return null
  if (!branch.inquiry || !target.inquiry || branch.inquiry.revision !== link.revision || target.inquiry.revision !== link.targetRevision) return null
  return link
}

function isPriorityWork(work) {
  return work.attention === true || !TERMINAL.has(work.status)
}

function projectWorks(entries) {
  const list = entries.map((entry, index) => {
    const work = projectWork(entry.job)
    const created = Number(entry.job?.createdAt)
    return { work, index, created: Number.isFinite(created) ? created : 0 }
  })
  list.sort((a, b) =>
    (Number(isPriorityWork(b.work)) - Number(isPriorityWork(a.work))) ||
    (b.created - a.created) ||
    (a.index - b.index),
  )
  return { work: list.slice(0, MAX_WORK).map((x) => x.work), workTotal: entries.length }
}

function shortEvents(list) {
  const rows = list.length > MAX_EVENTS ? list.slice(-MAX_EVENTS) : list
  return rows.map(inkPublicEvent)
}

export function inkBoard(state) {
  const branches = state && typeof state.branches?.get === 'function' ? state.branches : new Map()
  const jobs = state && typeof state.jobs?.get === 'function' ? state.jobs : new Map()
  const observations = Array.isArray(state?.observations) ? state.observations : []
  const timeline = inkEventTimeline(state)

  const eventsByTopic = new Map()
  for (const e of timeline) {
    if (e.topicId === '') continue
    let list = eventsByTopic.get(e.topicId)
    if (!list) { list = []; eventsByTopic.set(e.topicId, list) }
    list.push(e)
  }

  const jobsByTopic = new Map()
  for (const job of jobs.values()) {
    const tid = jobTopicId(state, job?.id)
    if (tid === '') continue
    let list = jobsByTopic.get(tid)
    if (!list) { list = []; jobsByTopic.set(tid, list) }
    list.push({ job })
  }

  const candidates = []
  let order = 0
  for (const branch of branches.values()) {
    if (!branch || branch.id === null || branch.id === undefined || branch.id === '') continue
    const id = branch.id
    const jobEntries = jobsByTopic.get(id) ?? []
    const works = jobEntries.map((entry) => projectWork(entry.job))
    const hasActive = works.some((work) => !TERMINAL.has(work.status))
    const lateResults = Array.isArray(branch.lateResults) ? branch.lateResults : []
    const topicEvents = eventsByTopic.get(id) ?? []
    const hasArchived = topicEvents.some((e) => e.kind === 'archived')
    const open = branch.status === 'open'
    const inkClue = branch.createdBy === 'ink' && (branch.context?.premise || (Array.isArray(branch.sourceRefs) && branch.sourceRefs.length > 0))
    const qualifies = open
      ? Boolean(branch.inquiry?.question || inkClue || jobEntries.length > 0)
      : (hasActive || lateResults.length > 0 || hasArchived)
    if (!qualifies) continue
    const updated = Number(branch.updatedAt ?? branch.createdAt)
    let lastAt = Number.isFinite(updated) ? updated : 0
    for (const e of topicEvents) if (e.at > lastAt) lastAt = e.at
    for (const entry of jobEntries) {
      for (const key of ['createdAt', 'startedAt', 'endedAt', 'overdueAt']) {
        const v = Number(entry.job?.[key])
        if (Number.isFinite(v) && v > lastAt) lastAt = v
      }
    }
    candidates.push({ kind: 'branch', id, branch, jobEntries, topicEvents, active: hasActive, lastAt, order: order++ })
  }
  for (const [tid, jobEntries] of jobsByTopic) {
    if (branches.has(tid)) continue
    const first = jobEntries[0]?.job
    if (!first) continue
    const works = jobEntries.map((entry) => projectWork(entry.job))
    const hasActive = works.some((work) => !TERMINAL.has(work.status))
    const topicEvents = eventsByTopic.get(tid) ?? []
    let lastAt = 0
    for (const key of ['createdAt', 'startedAt', 'endedAt', 'overdueAt']) {
      const v = Number(first[key])
      if (Number.isFinite(v) && v > lastAt) lastAt = v
    }
    for (const e of topicEvents) if (e.at > lastAt) lastAt = e.at
    candidates.push({ kind: 'job', id: tid, job: first, jobEntries, topicEvents, active: hasActive, lastAt, order: order++ })
  }

  candidates.sort((a, b) =>
    (Number(b.active) - Number(a.active)) ||
    (b.lastAt - a.lastAt) ||
    (a.order - b.order),
  )
  const total = candidates.length
  const visible = candidates.slice(0, MAX_TOPICS)

  const needed = new Set()
  const topics = visible.map((candidate) => {
    const { work, workTotal } = projectWorks(candidate.jobEntries)
    const events = shortEvents(candidate.topicEvents)
    const eventTotal = candidate.topicEvents.length
    if (candidate.kind === 'job') {
      const job = candidate.job
      return {
        id: candidate.id,
        label: job.label || job.id,
        summary: job.contract?.goal ?? '',
        premise: '',
        origin: 'operator',
        revision: 0,
        question: undefined,
        impact: undefined,
        stopWhen: undefined,
        observation: undefined,
        refs: [],
        judgment: null,
        link: null,
        linkedQuestion: undefined,
        work,
        workTotal,
        events,
        eventTotal,
        closed: false,
      }
    }
    const b = candidate.branch
    const inquiry = b.inquiry
    const judgment = inquiry && b.judgment?.revision === inquiry.revision ? b.judgment : null
    const link = currentConnection(b, branches)
    const topicRefs = inquiry?.refs ?? b.sourceRefs ?? []
    const refs = [...topicRefs, ...(judgment?.refs ?? []), ...(link?.refs ?? [])]
    for (const ref of refs) needed.add(ref)
    return {
      id: b.id,
      label: b.label,
      summary: b.summary,
      premise: b.context?.premise ?? '',
      origin: inquiry?.observation?.origin ?? (inquiry ? 'unknown' : b.createdBy),
      revision: inquiry?.revision ?? 0,
      question: inquiry?.question,
      impact: inquiry?.decisionImpact,
      stopWhen: inquiry?.stopWhen,
      observation: inquiry?.observation,
      refs: topicRefs,
      judgment,
      link,
      linkedQuestion: link ? branches.get(link.target).inquiry.question : undefined,
      work,
      workTotal,
      events,
      eventTotal,
      closed: b.status !== 'open',
    }
  })

  // Do not expose tool payloads, internal instructions or unverified model-supplied quotes.
  const sources = {}
  for (let i = observations.length - 1; i >= 0 && needed.size; i--) {
    const entry = observations[i]
    const ref = 'U-' + entry.seq
    if (!needed.delete(ref) || !['user', 'assistant'].includes(entry.kind)) continue
    const text = String(entry.text ?? '')
    sources[ref] = { role: entry.kind, text: text.slice(0, 480), truncated: text.length > 480 }
  }

  const boardEvents = shortEvents(timeline)
  return {
    topics,
    sources,
    total,
    events: boardEvents,
    eventTotal: timeline.length,
  }
}
