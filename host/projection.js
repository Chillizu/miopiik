/**
 * 后台快照的只读投影（session projection 的 wire view 用）。
 *
 * 输入只有账本状态与宿主提供的只读依赖；这里不写状态、不调用 Engine。
 * 每个依赖在一次投影里只取一次，聚合扫描合并为单遍，输出仍是纯 JSON 形状。
 */
import { inkBoard } from './ink-board.js'
import { collectMindRows } from './audit.js'

const MAX_LOOP_ITEMS = 8
const MAX_FACT_ITEMS = 12
const MAX_JOB_ITEMS = 5
const MAX_DRAFT_ITEMS = 5
const MAX_BRANCH_ITEMS = 5
const MAX_TURNS = 16
const MAX_TAIL = 12
const MAX_TAIL_CHARS = 160
const MAX_CANDIDATES = 5
const MAX_NOTES = 40
const MAX_BRIEFINGS = 6
const MAX_RECENT_OBSERVATIONS = 24
const MAX_OBSERVATION_CHARS = 600
const MAX_FACT_EVENTS = 12
const MAX_BRANCH_EVENTS = 12
const MAX_AUDIT_JOBS = 10
const TIER_NAMES = ['T0', 'T1', 'T2', 'T3']
const FACT_ID_RE = /^F-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/u

/** 取可迭代对象的最后 n 项，保持原顺序；不复制整张表。 */
function lastN(items, n) {
  const out = []
  for (const item of items) {
    out.push(item)
    if (out.length > n) out.shift()
  }
  return out
}

function countRunning(jobs) {
  let running = 0
  for (const job of jobs.values()) if (job.state === 'running') running += 1
  return running
}

export function projectInkTail(entries) {
  return entries.slice(-MAX_TAIL).map((entry) => ({
    kind: entry.kind,
    text: String(entry.text ?? '').slice(0, MAX_TAIL_CHARS),
    refs: entry.refs ?? [],
    at: entry.at ?? null,
  }))
}

export function projectInkContext(headValue, tailValue, defaults) {
  const head = String(headValue ?? '')
  const rawTail = tailValue ?? []
  return {
    head: head.slice(-2000),
    headChars: head.length,
    headMax: defaults.inkHeadMaxChars,
    tail: projectInkTail(rawTail),
    tailCount: rawTail.length,
  }
}

export function projectCandidates(notes) {
  return (notes ?? [])
    .filter((note) => note.why === 'compile:conversation')
    .slice(-MAX_CANDIDATES)
    .map((note) => ({ id: note.id, claim: note.claim, question: note.question ?? null, at: note.at ?? null }))
}

export function projectL3({ current, landed, evaluated, cleared, l3Version }) {
  if (landed === null && cleared) {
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
      currentVersion: l3Version ?? 0,
      lagging: current.text !== '',
    }
  }
  const shown = landed ?? evaluated ?? current
  const text = shown.text ?? ''
  const evaluatedMatchesLanded = landed !== null && evaluated !== null && evaluated.text === landed.text
  return {
    ...(evaluatedMatchesLanded ? evaluated : current),
    ...shown,
    text,
    injectedAt: landed?.at ?? null,
    landedAt: landed?.at ?? null,
    evaluatedAt: evaluated?.generatedAt ?? null,
    source: landed !== null ? 'host-landed' : evaluated !== null ? 'provider-evaluated' : 'current',
    sectionsSource: landed !== null
      ? (evaluatedMatchesLanded ? 'evaluated' : 'current')
      : evaluated !== null ? 'evaluated' : 'current',
    version: shown.version ?? null,
    currentVersion: l3Version ?? 0,
    lagging: text !== current.text,
  }
}

export function projectLoops(loops) {
  const active = []
  let activeCount = 0
  let dormant = 0
  let closed = 0
  for (const loop of loops) {
    if (loop.status === 'active') {
      activeCount += 1
      if (active.length < MAX_LOOP_ITEMS) active.push({ id: loop.id, text: loop.text, type: loop.type })
    } else if (loop.status === 'dormant') dormant += 1
    else if (loop.status === 'closed' || loop.status === 'dropped') closed += 1
  }
  return { active, activeCount, dormant, closed }
}

export function projectFacts(facts) {
  const items = []
  let bytes = 0
  for (let index = 0; index < facts.length; index += 1) {
    const fact = facts[index]
    bytes += Buffer.byteLength(`${fact.claim}${(fact.provenance ?? []).join('')}`, 'utf8')
    if (index < MAX_FACT_ITEMS) {
      items.push({ id: fact.id, claim: fact.claim, conf: fact.conf, source: fact.source, scope: fact.scope ?? 'session' })
    }
  }
  return { active: facts.length, bytes, items }
}

export function projectInbox(view) {
  return {
    pending: view.previews.length + view.hiddenCount,
    previews: view.previews.map((entry) => ({
      id: entry.item.id,
      tier: TIER_NAMES[entry.tier],
      claim: entry.item.claim,
      question: entry.item.question,
    })),
  }
}

export function projectJobs(live, runningCount) {
  return {
    running: runningCount,
    live: live.length,
    items: live.slice(0, MAX_JOB_ITEMS).map((job) => ({
      id: job.id,
      label: job.label,
      state: job.state,
      elapsedSec: job.elapsedSec,
    })),
  }
}

export function projectLetter(briefing, briefings) {
  if (briefing === null) return null
  const updates = (briefings ?? []).filter(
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
}

export function projectDrafts(drafts) {
  return {
    open: drafts.length,
    items: drafts.slice(0, MAX_DRAFT_ITEMS).map((draft) => ({ id: draft.id, title: draft.title, conf: draft.conf })),
  }
}

/** 观测流一次扫描：计数、最近 24 条对话、以及主干轮次标签。 */
export function readObservations(observations) {
  const counts = { user: 0, assistant: 0, tool: 0 }
  const recent = []
  const turnMap = new Map()
  for (const entry of observations) {
    const kind = entry.kind
    if (kind !== 'user' && kind !== 'assistant') {
      if (kind === 'tool') counts.tool += 1
      continue
    }
    if (kind === 'user') counts.user += 1
    else counts.assistant += 1
    recent.push(entry)
    if (recent.length > MAX_RECENT_OBSERVATIONS) recent.shift()
    const turn = entry.turn
    if (typeof turn !== 'number') continue
    const line = String(entry.text ?? '')
      .split('\n')
      .map((part) => part.trim())
      .find((part) => part !== '')
    if (line === undefined) continue
    const existing = turnMap.get(turn)
    if (existing === undefined) {
      turnMap.set(turn, { turn, at: entry.at ?? 0, label: line.slice(0, 30), fromUser: kind === 'user' })
    } else if (!existing.fromUser && kind === 'user') {
      existing.label = line.slice(0, 30)
      existing.fromUser = true
    }
  }
  const recentRows = recent.reverse().map((entry) => ({
    kind: entry.kind,
    at: entry.at ?? 0,
    turn: entry.turn ?? null,
    text: String(entry.text ?? '').slice(0, MAX_OBSERVATION_CHARS),
  }))
  return {
    counts,
    turnList: [...turnMap.values()].sort((a, b) => a.turn - b.turn),
    recent: recentRows,
  }
}

export function projectGraph({ state, observations, mindEvents, counts }) {
  const branches = [...state.branches.values()].sort((a, b) => a.createdAt - b.createdAt)
  const notes = state.notes ?? []
  const noteById = new Map(notes.map((note) => [note.id, note]))
  const events = []
  const nodes = []
  const depsByBranch = []
  const depsById = new Map()

  for (const branch of branches) {
    const jobs = (branch.jobs ?? [])
      .map((jobId) => state.jobs.get(jobId))
      .filter((job) => job !== undefined)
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
    const deps = new Set(branch.context?.facts ?? [])
    for (const job of jobs) {
      events.push({
        id: `job:${job.id}`,
        kind: 'job',
        at: job.startedAt ?? branch.createdAt,
        branchId: branch.id,
        turn: null,
        jobId: job.id,
        state: job.state,
        label: job.label ?? job.id,
        stopReason: job.stopReason ?? null,
      })
      if (!Array.isArray(job.facts)) continue
      for (const factId of job.facts) deps.add(String(factId))
    }
    const mergeNote = branch.mergedInto === null ? null : noteById.get(branch.mergedInto)
    nodes.push({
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
    })
    depsByBranch.push(deps)
    depsById.set(branch.id, deps)
  }

  // 笔记 refs 认领的事实卡：只认 F-* 形状且账本里真实存在的事实卡，悬空指针不算依赖。
  for (const note of notes) {
    if (typeof note.branch !== 'string' || note.branch === '') continue
    const deps = depsById.get(note.branch)
    if (deps === undefined) continue
    for (const ref of Array.isArray(note.refs) ? note.refs : []) {
      const id = String(ref)
      if (!FACT_ID_RE.test(id) || !state.facts.has(id)) continue
      deps.add(id)
    }
  }

  const links = []
  for (let i = 0; i < branches.length; i += 1) {
    for (let j = i + 1; j < branches.length; j += 1) {
      const left = depsByBranch[i]
      const right = depsByBranch[j]
      for (const factId of left) {
        if (right.has(factId)) {
          links.push({ kind: 'shared-fact', factId, between: [branches[i].id, branches[j].id] })
        }
      }
    }
  }
  events.sort((a, b) => a.at - b.at)

  const turnList = observations.turnList
  const turns = turnList
    .slice(-MAX_TURNS)
    .map(({ turn, at, label }) => ({ turn, at, label }))
  return {
    turns,
    turnsTotal: turnList.length,
    turnsTruncated: turnList.length > MAX_TURNS,
    events,
    branches: nodes,
    links,
    mindEvents,
    counts: {
      activeLoops: counts.activeLoops,
      facts: counts.facts,
      running: counts.running,
      drafts: counts.drafts,
    },
  }
}

export function projectBranches(branches) {
  return {
    open: branches.length,
    items: branches.slice(0, MAX_BRANCH_ITEMS).map((branch) => ({
      id: branch.id,
      label: branch.label,
      summary: branch.summary,
      jobs: branch.jobs.length,
      forkedAtTurn: branch.forkedAtTurn,
    })),
  }
}

export function projectAudit(state, { fullDetail, observations }) {
  const notes = state.notes ?? []
  const briefings = state.briefings ?? []
  return {
    notes: lastN(notes, MAX_NOTES)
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
        detail: fullDetail(note),
      })),
    briefings: lastN(briefings, MAX_BRIEFINGS)
      .reverse()
      .map((record) => ({ kind: record.kind ?? 'briefing', day: record.day, at: record.at })),
    observations: {
      user: observations.counts.user,
      assistant: observations.counts.assistant,
      tool: observations.counts.tool,
      recent: observations.recent,
    },
    factEvents: lastN(state.facts.values(), MAX_FACT_EVENTS)
      .map((fact) => ({
        id: fact.id,
        claim: fact.claim,
        at: fact.revisedAt ?? fact.createdAt ?? 0,
        scope: fact.scope ?? 'session',
        stale: fact.stale === true,
      })),
    branchEvents: lastN(state.branches.values(), MAX_BRANCH_EVENTS)
      .map((branch) => ({
        id: branch.id,
        label: branch.label,
        status: branch.status,
        at: branch.settledAt ?? branch.createdAt ?? 0,
      })),
    jobs: lastN(state.jobs.values(), MAX_AUDIT_JOBS)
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
  }
}

export function projectBackstage({
  state,
  now,
  day,
  defaults,
  stateDir,
  sharedPath,
  l3State,
  listLoops,
  listFacts,
  inboxView,
  l3Snapshot,
  liveJobs,
  latestBriefing,
  listDrafts,
  listBranches,
  fullDetail,
}) {
  const loops = listLoops()
  const facts = listFacts()
  const view = inboxView({ all: false })
  const runningCount = countRunning(state.jobs)
  const loopsProjection = projectLoops(loops)
  const factsProjection = projectFacts(facts)
  const inboxProjection = projectInbox(view)

  const board = inkBoard(state)
  const inkContext = projectInkContext(state.inkHead, state.inkTail, defaults)
  const candidates = projectCandidates(state.notes)
  const l3 = projectL3({
    current: l3Snapshot(),
    landed: l3State.landed,
    evaluated: l3State.evaluated,
    cleared: l3State.cleared,
    l3Version: state.l3Version,
  })
  const live = liveJobs(now)
  const jobs = projectJobs(live, runningCount)
  const letter = projectLetter(latestBriefing(), state.briefings)
  const drafts = listDrafts()
  const observations = readObservations(state.observations ?? [])
  const graph = projectGraph({
    state,
    observations,
    mindEvents: collectMindRows(stateDir, sharedPath),
    counts: {
      activeLoops: loopsProjection.activeCount,
      facts: facts.length,
      running: runningCount,
      drafts: drafts.length,
    },
  })
  const branches = projectBranches(listBranches())

  return {
    board,
    inkContext,
    candidates,
    l3,
    epoch: state.epoch,
    day,
    loops: loopsProjection,
    facts: factsProjection,
    inbox: inboxProjection,
    jobs,
    letter,
    drafts: projectDrafts(drafts),
    graph,
    branches,
    audit: projectAudit(state, { fullDetail, observations }),
  }
}
