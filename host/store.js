/**
 * 观测日志 / 决定账的落盘与回放 —— SPEC §2.1 / §2.2。
 *
 * 采用 append-only JSONL（无损存储，有损上下文）：重启即回放，不依赖第三方存储服务。
 * 这是对 SPEC「实现偏差」事项之一：DSH 的 storageDomain 需要一个 zod schema 与
 * 运行时导入，而 workspace link 安装拿不到 @deepseek-ai 运行时依赖；因此改为
 * 可肉眼审计的 JSONL 文件。语义不变：同样 append-only、同样可回放。
 */

import { mkdir, readFile, appendFile, rename, stat, unlink } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { indexInkEventRecord } from './ink-events.js'

export const LOG_NAMES = Object.freeze(['observations', 'notes', 'loops', 'facts', 'inbox', 'briefings', 'jobs', 'drafts', 'cases', 'branches', 'folds', 'details', 'ink-context', 'ink-debug'])

export function emptyState(sessionId) {
  return {
    sessionId,
    observations: [],
    notes: [],
    loops: new Map(),
    facts: new Map(),
    inbox: new Map(),
    briefings: [],
    jobs: new Map(),
    drafts: new Map(),
    cases: [],
    branches: new Map(),
    // 中间层自己的连续上下文：折叠过的头部 + 未折叠的尾部（SPEC §3「常驻的是上下文」）。
    inkHead: '',
    inkTail: [],
    folds: new Map(),
    details: [],
    // Extra 展示层：Mind 提交的 view spec（只增，保留最近若干条）。
    counters: { obs: 0, note: 0, loop: 0, fact: 0, inbox: 0, job: 0, draft: 0, case: 0, branch: 0, fold: 0 },
    epoch: 0,
    // L3 视图版本：只关心会改变 L3 文本的账本。预装配快照带着这个版本比对。
    l3Version: 0,
  }
}

function bump(counter, id) {
  const match = /-(\d+)$/u.exec(id ?? '')
  if (match === null) return counter
  return Math.max(counter, Number(match[1]))
}

/** 读时迁移：分支上下文切片字段是在分支上线之后才加的，旧记录按空切片补齐。 */
function normalizeBranch(branch) {
  const context = branch?.context ?? {}
  return {
    ...branch,
    createdBy: branch?.createdBy ?? 'mind',
    forkedFrom: branch?.forkedFrom ?? 'trunk',
    intent: branch?.intent ?? null,
    inspection: branch?.inspection ?? null,
    inquiry: branch?.inquiry ?? null,
    judgment: branch?.judgment ?? null,
    childMerges: Array.isArray(branch?.childMerges) ? [...branch.childMerges] : [],
    lateResults: Array.isArray(branch?.lateResults) ? [...branch.lateResults] : [],
    context: {
      premise: typeof context.premise === 'string' ? context.premise : '',
      quotes: Array.isArray(context.quotes) ? [...context.quotes] : [],
      facts: Array.isArray(context.facts) ? [...context.facts] : [],
    },
  }
}

/** 系统注入的消息前缀（历史遗留判定，见 §11 数据卫生）。 */
const SYSTEM_PREFIXES = ['<goal_round>', 'Time sampled while preparing', '<goal_round ', '<runtime_context'] 

/** 读时迁移：把历史上被误记为 user 的系统注入消息改判为 system。 */
export function reclassifyLegacyUser(record) {
  if (record?.kind !== 'user' || typeof record.text !== 'string') return record
  const head = record.text.trimStart()
  if (!SYSTEM_PREFIXES.some((prefix) => head.startsWith(prefix))) return record
  return { ...record, kind: 'system', reclassified: 'legacy-user-injection' }
}

/** 把一条记录折叠进内存状态。纯函数式（只改传入的 state）。 */
export function applyRecord(state, log, record) {
  // 工作台事件索引：与业务状态同路径增量派生，不改状态、不写日志。
  try { indexInkEventRecord(state, log, record) } catch { /* 只读投影索引失败不影响账本回放 */ }
  const affectsL3 =
    log === 'notes' ||
    log === 'inbox' ||
    log === 'loops' ||
    log === 'facts' ||
    log === 'jobs' ||
    log === 'branches' ||
    log === 'briefings' ||
    log === 'folds' ||
    (log === 'ink-context' && (record.op === 'fold' || record.entry?.kind === 'action' || record.entry?.kind === 'digest'))
  if (affectsL3) state.l3Version = (state.l3Version ?? 0) + 1
  switch (log) {
    case 'observations': {
      // 读时迁移（不改磁盘、保持 append-only）：过滤规则上线前写入的系统注入消息
      // （goal 轮次、时间上下文）曾被记为 user，会让「对话节奏」把系统提示当成用户说的话。
      const migrated = reclassifyLegacyUser(record)
      state.observations.push(migrated)
      state.counters.obs = Math.max(state.counters.obs, migrated.seq ?? 0)
      if (migrated.kind === 'epoch' && Number.isInteger(migrated.epoch)) state.epoch = migrated.epoch
      return
    }
    case 'notes':
      state.notes.push(record)
      state.counters.note = bump(state.counters.note, record.id)
      return
    case 'loops': {
      const loop = state.loops.get(record.loopId)
      if (record.op === 'create') {
        state.loops.set(record.loop.id, { ...record.loop })
        state.counters.loop = bump(state.counters.loop, record.loop.id)
        return
      }
      if (loop === undefined) return
      if (record.op === 'touch') {
        loop.lastTouchedAt = record.at
        loop.lastTouchedDay = record.day
        loop.turn = record.turn ?? loop.turn
        loop.epoch = record.epoch ?? loop.epoch
        // 用户/对话重新碰过这条开环：旧的「看似已解」提示过期。
        loop.suggestedClose = false
        if (loop.status === 'dormant' || loop.status === 'folded') loop.status = 'active'
      } else if (record.op === 'suggest-close') {
        loop.suggestedClose = true
        loop.suggestedCloseAt = record.at
      } else if (record.op === 'status') {
        loop.status = record.status
        if (record.status === 'active') loop.suggestedClose = false
      } else if (record.op === 'close') {
        loop.status = 'closed'
        loop.closedAt = record.at
        loop.closedBy = record.by ?? 'mind'
      } else if (record.op === 'drop') {
        loop.status = 'dropped'
        loop.closedAt = record.at
        loop.closedBy = record.by ?? 'mind'
      }
      return
    }
    case 'facts': {
      if (record.op === 'add') {
        const fact = { ...record.fact }
        state.facts.set(fact.id, fact)
        state.counters.fact = bump(state.counters.fact, fact.id)
        // 一条 add 记录可同时明确取代旧卡：重放顺序与落盘顺序一致，不依赖两条记录之间没有崩溃。
        const supersededId = typeof record.supersedes === 'string' && record.supersedes !== '' ? record.supersedes : null
        if (supersededId !== null && supersededId !== fact.id) {
          const target = state.facts.get(supersededId)
          if (target !== undefined) {
            target.stale = true
            target.invalidatedAt = record.at ?? fact.createdAt ?? null
            target.invalidatedReason = record.reason ?? null
          }
        }
        return
      }
      const fact = state.facts.get(record.factId)
      if (fact === undefined) return
      if (record.op === 'revise') {
        Object.assign(fact, record.patch ?? {})
        fact.revisedAt = record.at
      } else if (record.op === 'invalidate') {
        fact.stale = true
        fact.invalidatedAt = record.at
        fact.invalidatedReason = record.reason ?? null
      }
      return
    }
    case 'inbox': {
      if (record.op === 'deliver') {
        state.inbox.set(record.item.id, { ...record.item })
        state.counters.inbox = bump(state.counters.inbox, record.item.id)
        return
      }
      const item = state.inbox.get(record.itemId)
      if (item === undefined) return
      if (record.op === 'read') item.status = 'read'
      else if (record.op === 'star') item.status = 'starred'
      else if (record.op === 'unstar') item.status = 'unread'
      else if (record.op === 'defer') item.status = 'deferred'
      else if (record.op === 'answer') {
        // 原子回答：状态一旦 answered 就退出待读（PENDING_STATUSES 不含它），
        // answer 连同 decision/note/jobId/at/by 原样留在条目上，重放后一致。
        item.status = 'answered'
        item.answer = record.answer
      } else if (record.op === 'supersede') {
        item.status = 'superseded'
        item.supersededBy = record.by ?? null
      }
      return
    }
    case 'jobs': {
      if (record.op === 'create') {
        state.jobs.set(record.job.id, { ...record.job })
        state.counters.job = bump(state.counters.job, record.job.id)
        return
      }
      const job = state.jobs.get(record.jobId)
      if (job === undefined) return
      if (record.op === 'update') {
        Object.assign(job, record.patch ?? {})
        // 子任务可能先 ink_report 再被撤回。回放时 facts 已装入，沿同一条停止记录撤下其报告。
        if (record.patch?.cancelRequested || record.patch?.state === 'canceled') {
          for (const fact of state.facts.values()) {
            if (fact.stale || fact.source !== 'operator' || fact.scope !== 'session') continue
            if (fact.provenance?.[0] !== `job:${job.id}`) continue
            fact.stale = true
            fact.invalidatedAt = record.at
            fact.invalidatedReason = `${job.id} 已请求停止，报告待复核`
          }
        }
      }
      return
    }
    case 'drafts': {
      if (record.op === 'create') {
        state.drafts.set(record.draft.id, { ...record.draft })
        state.counters.draft = bump(state.counters.draft, record.draft.id)
        return
      }
      const draft = state.drafts.get(record.draftId)
      if (draft === undefined) return
      if (record.op === 'update') Object.assign(draft, record.patch ?? {})
      return
    }
    case 'branches': {
      if (record.op === 'create') {
        state.branches.set(record.branch.id, normalizeBranch(record.branch))
        state.counters.branch = bump(state.counters.branch, record.branch.id)
        return
      }
      const branch = state.branches.get(record.branchId)
      if (branch === undefined) return
      if (record.op === 'summary') {
        branch.summary = record.summary
        branch.updatedAt = record.at
      } else if (record.op === 'context') {
        // 切片是追加语义：引用与事实只增不删，前提可被改写（改写本身留痕在日志里）。
        if (typeof record.premise === 'string') branch.context.premise = record.premise
        for (const quote of record.quotes ?? []) {
          if (!branch.context.quotes.includes(quote)) branch.context.quotes.push(quote)
        }
        for (const id of record.facts ?? []) {
          if (!branch.context.facts.includes(id)) branch.context.facts.push(id)
        }
        branch.updatedAt = record.at
      } else if (record.op === 'intent') {
        branch.intent = record.intent ?? null
        branch.updatedAt = record.at
      } else if (record.op === 'verdict') {
        branch.verdict = record.verdict ?? null
        branch.updatedAt = record.at
      } else if (record.op === 'inspection') {
        branch.inspection = record.inspection ?? null
        branch.updatedAt = record.at
      } else if (record.op === 'inquiry') {
        branch.inquiry = record.inquiry ?? null
        // 研究前提变了，旧结果不再适用；保留历史只在账本，不污染新的判断。
        if (branch.judgment !== null && branch.judgment !== undefined && branch.judgment.revision !== branch.inquiry?.revision) {
          branch.judgment = null
        }
        branch.updatedAt = record.at
      } else if (record.op === 'connection') {
        branch.connection = record.connection
        branch.updatedAt = record.at
      } else if (record.op === 'inquiry-judgment') {
        branch.judgment = record.judgment ?? null
        // 一条记录同时提交结论与问题状态。旧账本另有 inquiry 记录，仍按原顺序回放。
        if (record.markJudged === true && branch.inquiry && branch.judgment?.revision === branch.inquiry.revision) {
          branch.inquiry = { ...branch.inquiry, status: 'judged', at: record.at }
        }
        branch.updatedAt = record.at
      } else if (record.op === 'inquiry-observation') {
        // 观测补丁只合并到当前研究问题上；旧账本没有 observation 时按空对象补齐。
        if (branch.inquiry !== null && branch.inquiry !== undefined && typeof branch.inquiry === 'object') {
          branch.inquiry = {
            ...branch.inquiry,
            observation: {
              ...(branch.inquiry.observation ?? {}),
              ...(record.patch ?? {}),
            },
          }
        }
        branch.updatedAt = record.at
      } else if (record.op === 'attach-job') {
        if (!branch.jobs.includes(record.jobId)) branch.jobs.push(record.jobId)
        branch.updatedAt = record.at
      } else if (record.op === 'trial-dispatched') {
        branch.trialDispatched = {
          evidence: record.evidence ?? null,
          jobId: record.jobId ?? null,
          at: record.at ?? null,
        }
        branch.updatedAt = record.at
      } else if (record.op === 'merge' || record.op === 'abandon') {
        branch.status = record.op === 'merge' ? 'merged' : 'abandoned'
        branch.settledAt = record.at
        branch.mergedInto = record.mergedInto ?? null
        branch.mergedAtTurn = record.turn ?? branch.mergedAtTurn ?? null
        branch.updatedAt = record.at
        // 子分支汇回父分支：父分支保留一条可查的结论指针，但不替 Mind 决定接回主干。
        if (record.op === 'merge' && typeof record.parentId === 'string') {
          const parent = state.branches.get(record.parentId)
          if (parent !== undefined) {
            parent.childMerges = Array.isArray(parent.childMerges) ? parent.childMerges : []
            const exists = parent.childMerges.some((entry) => entry?.branchId === branch.id && entry?.noteId === record.mergedInto)
            if (!exists) parent.childMerges.push({ branchId: branch.id, noteId: record.mergedInto ?? null, at: record.at })
          }
        }
      } else if (record.op === 'late-result') {
        branch.lateResults = Array.isArray(branch.lateResults) ? branch.lateResults : []
        branch.lateResults.push({
          jobId: record.jobId ?? null,
          stopReason: record.stopReason ?? null,
          summary: record.summary ?? '',
          at: record.at,
        })
        if (branch.lateResults.length > 20) branch.lateResults = branch.lateResults.slice(-20)
      }
      return
    }
    case 'ink-context':
      // entry 追加到尾部；fold 把尾部并进头部（一次动作，两件产物）。
      if (record.op === 'entry' && record.entry) state.inkTail.push(record.entry)
      else if (record.op === 'fold') {
        state.inkHead = record.head ?? state.inkHead
        state.inkTail = []
      }
      break
    case 'details':
      state.details.push(record)
      return
    case 'folds': {
      if (record.op === 'propose') {
        state.folds.set(record.proposal.id, { ...record.proposal })
        state.counters.fold = bump(state.counters.fold, record.proposal.id)
        return
      }
      const proposal = state.folds.get(record.foldId)
      if (proposal === undefined) return
      if (record.op === 'apply-late') {
        // 边界安全的替换在回合结束后才发生：只有成功才转 applied；失败保留 approved 并留原因。
        proposal.appliedSeq = record.appliedSeq ?? null
        proposal.replaceReason = record.reason ?? null
        if (record.appliedSeq !== null && record.appliedSeq !== undefined) {
          proposal.status = 'applied'
          proposal.settledAt = record.at
          proposal.settledBy = 'mind'
        }
        return
      }
      if (record.op === 'apply' || record.op === 'approve' || record.op === 'reject') {
        proposal.status = record.op === 'apply' ? 'applied' : record.op === 'approve' ? 'approved' : 'rejected'
        proposal.settledAt = record.at
        proposal.settledBy = record.by ?? 'mind'
        proposal.appliedSeq = record.appliedSeq ?? null
        proposal.replaceReason = record.reason ?? null
        if (typeof record.archive === 'string' && record.archive !== '') proposal.archive = record.archive
      }
      return
    }
    case 'cases':
      state.cases.push(record)
      state.counters.case = Math.max(state.counters.case, Number(String(record.id).replace(/\D/gu, '')) || 0)
      return
    case 'briefings':
      state.briefings.push(record)
      return
    default:
  }
}

/** 打开一个会话的存储目录并回放全部日志。 */
/** 工作区级共享事实：同一目录下的所有会话共用一份知识（SPEC §2.3）。 */
export function sharedFactsPath(workspaceRoot) {
  return join(workspaceRoot, 'shared', 'facts.jsonl')
}

/** 旧布局迁移：以前所有会话写在根目录（少了 sessionId）。把属于本会话的那批搬进来。 */
const LEGACY_LOGS = ['observations', 'loops', 'notes', 'inbox', 'drafts', 'cases', 'branches', 'jobs', 'briefings', 'folds', 'details']

async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

async function migrateLegacyLayout(sessionDir, workspaceRoot) {
  const alreadyHasLedger = await exists(join(sessionDir, 'observations.jsonl'))
  if (alreadyHasLedger) return false
  const legacyObservations = join(workspaceRoot, 'observations.jsonl')
  if (!(await exists(legacyObservations))) return false
  // 根目录的文件归第一个打开它的会话（此前本来就已经混在一起，无法再拆）。
  await mkdir(sessionDir, { recursive: true })
  for (const log of LEGACY_LOGS) {
    const from = join(workspaceRoot, `${log}.jsonl`)
    if (await exists(from)) await rename(from, join(sessionDir, `${log}.jsonl`))
  }
  const legacyDetails = join(workspaceRoot, 'details')
  if ((await exists(legacyDetails)) && !(await exists(join(sessionDir, 'details')))) {
    await rename(legacyDetails, join(sessionDir, 'details'))
  }
  // 旧的事实文件并进共享区
  const legacyFacts = join(workspaceRoot, 'facts.jsonl')
  if (await exists(legacyFacts)) {
    const sharedPath = sharedFactsPath(workspaceRoot)
    await mkdir(join(workspaceRoot, 'shared'), { recursive: true })
    if (await exists(sharedPath)) {
      const extra = await readFile(legacyFacts, 'utf8')
      await appendFile(sharedPath, extra, 'utf8')
      await unlink(legacyFacts).catch(() => undefined)
    } else {
      await rename(legacyFacts, sharedPath)
    }
  }
  return true
}

/**
 * 同步补读共享事实的新增行：两个窗口同时开着时，别人写的结论本会话也能马上看到。
 * 只补读新增部分（按已读字节数），不做全文重放。
 */
export function readSharedFactsSince(shared) {
  if (shared === undefined || shared === null) return []
  let buffer
  try {
    buffer = readFileSync(shared.path, 'utf8')
  } catch {
    return []
  }
  const offset = shared.readOffset ?? 0
  if (buffer.length <= offset) return []
  const fresh = buffer.slice(offset)
  shared.readOffset = buffer.length
  const records = []
  for (const line of fresh.split('\n')) {
    if (line.trim() === '') continue
    try {
      records.push(JSON.parse(line))
    } catch {
      // 坏行跳过
    }
  }
  return records
}

/** 打开共享事实文件（不存在就等第一次写入时创建）。 */
export async function openSharedFacts(dir) {
  const path = sharedFactsPath(dir)
  await mkdir(join(dir, 'shared'), { recursive: true })
  const state = emptyState('shared')
  let text = ''
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      applyRecord(state, 'facts', JSON.parse(line))
    } catch {
      // 坏行跳过：共享文件同样是可肉眼审计的明文。
    }
  }
  return { dir, path, state, readOffset: 0 }
}

export async function appendSharedFact(shared, record) {
  await appendFile(shared.path, `${JSON.stringify(record)}\n`, 'utf8')
  applyRecord(shared.state, 'facts', record)
  return record
}

export async function openStore(dir, sessionId, options = {}) {
  const workspaceRoot = options.workspaceRoot ?? dir
  await mkdir(dir, { recursive: true })
  // 注意：绝不自动把旧布局（根目录）的账本塞进「第一个打开的会话」——
  // 旧文件是多个会话混写的，那样会把别人的分支搬错家（已经踩过一次）。
  // 需要认领时用 tools/adopt-legacy.mjs，按记录时间戳与会话时间轴匹配。
  const state = emptyState(sessionId)
  for (const log of LOG_NAMES) {
    let text = ''
    try {
      text = await readFile(join(dir, `${log}.jsonl`), 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      try {
        applyRecord(state, log, JSON.parse(line))
      } catch {
        // 坏行跳过：文件仍可肉眼审计，不让一行坏数据毁掉整个回放。
      }
    }
  }
  // 共享事实并入本会话视图：谁在同一个工作区里发现过什么，别人打开就能用。
  const shared = await openSharedFacts(workspaceRoot)
  for (const [id, fact] of shared.state.facts) {
    if (!state.facts.has(id)) state.facts.set(id, fact)
  }
  return { dir, state, shared }
}

/** 追加一条记录：先落盘，再进内存（失败即抛，不吞）。 */
export async function appendRecord(store, log, record) {
  await appendFile(join(store.dir, `${log}.jsonl`), `${JSON.stringify(record)}\n`, 'utf8')
  applyRecord(store.state, log, record)
  return record
}
