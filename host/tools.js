/**
 * Mind 的窄工具面 —— SPEC §1.8 / §3.3 / §4.3。
 *
 * 全部是「对话级 + 查询/召回」，长程执行能力不在这里：
 *  ink_status / ink_loops / ink_facts / ink_inbox / ink_epoch / ink_brief / ink_dispatch / ink_commit
 * 长程执行能力不在这里；Operator 的派发是后续批次的事。
 * 工具只读写本会话的 Ink 账本，不写对话、不直接回复用户。
 * 子 agent（Operator）在 index.js 里被 restrict 掉这组工具。
 */

import { LOOP_TYPES } from './loops.js'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const RESULT_SCHEMA = { type: 'object', additionalProperties: true }

function render(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

function lossless(value) {
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    return null
  }
}

function tool(definition) {
  return {
    ...definition,
    output: { schema: RESULT_SCHEMA, render },
    async execute(args, exec) {
      return lossless(await definition.execute(args, exec))
    },
  }
}

export function registerTools(ctx, engines, operator, services = {}) {
  const engineFor = (exec) => {
    const sessionId = exec?.agent?.session?.id
    const engine = sessionId === undefined ? undefined : engines.get(String(sessionId))
    if (engine === undefined) throw new Error('MiOpIIk: 这个会话还没有 Ink 运行时')
    return engine
  }

  ctx.tools.register(
    tool({
      name: 'ink_status',
      description:
        'Read the Ink backstage state of this conversation: open loops, fact cards, inbox counts, epoch and day. Ink never talks to the user; this is the only window into it.',
      parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
      async execute(_args, exec) {
        return engineFor(exec).status()
      },
    }),
  )

  ctx.tools.register(
    tool({
      name: 'ink_jobs',
      description:
        'Background jobs: list what is actually running (state, elapsed, last activity, last file, whether it can be stopped), read the tail of one job\'s recent output, stop one, or steer one. Operator jobs are also mirrored as native host jobs, so job_list / job_output / job_kill can see them under their native ids; this tool accepts either id. Use list before claiming "nothing is running"; stop only when the direction is clearly wrong or the user asked to stop. Steer (纠偏) is different from stop: it sends one new instruction into the same live child session instead of killing it.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'tail', 'cancel', 'steer'] },
          id: { type: 'string', description: 'Job id such as J-14.' },
          lines: { type: 'number', description: 'For tail: how many recent lines (default 20, max 200).' },
          reason: { type: 'string', description: 'For stop: why it is being stopped (kept in the ledger).' },
          message: { type: 'string', description: 'For steer: one sentence saying what to change. Required for steer.' },
          apply: {
            type: 'string',
            enum: ['next_step', 'immediate'],
            description: 'For steer: next_step (default) lets the child pick it up at its next step boundary; immediate parks the message and interrupts the current turn.',
          },
        },
        required: ['action'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const engine = engineFor(exec)
        if (args.action === 'list') return engine.jobReport()
        if (typeof args.id !== 'string' || args.id === '') throw new Error(`${args.action} 需要 id`)
        if (args.action === 'steer') {
          if (typeof args.message !== 'string' || args.message.trim() === '') throw new Error('steer 需要 message：一句话说明要改什么')
          return engine.steerJob(args.id, args.message, { apply: args.apply })
        }
        if (args.action === 'tail') return { id: args.id, lines: engine.jobTail(args.id, args.lines ?? 20) }
        if (args.action === 'cancel') return engine.cancelJob(args.id, args.reason ?? null)
        throw new Error(`未知动作：${args.action}`)
      },
    }),
  )

  ctx.tools.register(
    tool({
      name: 'ink_loops',
      description:
        'The open threads of this conversation: things still hanging between you and the user. Not a todo list — no dates, no owners. You register them as you reply, and only you close them; Ink can only hint that one looks answered. This tool never registers a trial intent: use ink_branch open/intent for that.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'get', 'add', 'touch', 'close', 'drop'] },
          id: { type: 'string', description: 'Loop id such as L-3.' },
          text: { type: 'string', description: 'One sentence, readable without context.' },
          type: {
            type: 'string',
            enum: LOOP_TYPES,
            description:
              'unanswered-question | awaiting-user | pending-option | promise | pending-dispatch | forming-intent',
          },
          pointer: { type: 'string', description: 'Where this came from: turn, branch, or fact id.' },
          closureCondition: { type: 'string', description: 'What would close it.' },
          reason: { type: 'string' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const engine = engineFor(exec)
        switch (args.action) {
          case 'list':
            return { loops: engine.listLoops() }
          case 'get': {
            if (typeof args.id !== 'string') throw new Error('get 需要 id')
            const loop = engine.listLoops().find((entry) => entry.id === args.id)
            if (loop === undefined) throw new Error(`没有这条开环: ${args.id}`)
            const notes = engine.state.notes.filter((note) => (note.loops ?? []).includes(loop.id))
            return { loop, notes: notes.slice(-5) }
          }
          case 'add': {
            const loop = await engine.addLoop({
              text: args.text,
              type: args.type,
              pointer: args.pointer,
              closureCondition: args.closureCondition,
            })
            return { loop }
          }
          case 'touch':
            if (typeof args.id !== 'string') throw new Error('touch 需要 id')
            return { loop: await engine.touchLoop(args.id) }
          case 'close':
            if (typeof args.id !== 'string') throw new Error('close 需要 id')
            return { loop: await engine.closeLoop(args.id, { reason: args.reason ?? null, by: 'mind' }) }
          case 'drop':
            if (typeof args.id !== 'string') throw new Error('drop 需要 id')
            return { loop: await engine.dropLoop(args.id, { reason: args.reason ?? null, by: 'mind' }) }
          default:
            throw new Error(`未知 action: ${args.action}`)
        }
      },
    }),
  )

  ctx.tools.register(
    tool({
      name: 'ink_facts',
      description:
        'Fact cards: conclusions we settled together, each with provenance and an invalidation condition. Edit one beats explaining again. source=user outranks anything inferred by Operator. Default scope is this conversation; workspace scope is for things other conversations must also honour. Do not use this as a scratchpad. This tool never registers a trial intent: use ink_branch open/intent for that.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'add', 'revise', 'invalidate'] },
          id: { type: 'string', description: 'Fact id such as F-2.' },
          claim: { type: 'string' },
          provenance: { type: 'array', items: { type: 'string' }, description: 'Where it came from.' },
          conf: { type: 'string', enum: ['low', 'mid', 'high'] },
          source: { type: 'string', enum: ['user', 'ink', 'operator'] },
          scope: {
            type: 'string',
            enum: ['session', 'workspace'],
            description:
              'Default session: only this conversation sees it. Use workspace only for something that should change how other conversations act too. Facts are not a notepad — if it is raw material, put it in a draft instead.',
          },
          validUntil: { type: 'string', description: 'When this stops being true, if it can expire.' },
          reason: { type: 'string' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const engine = engineFor(exec)
        switch (args.action) {
          case 'list':
            return { facts: engine.listFacts() }
          case 'add': {
            const fact = await engine.addFact({
              claim: args.claim,
              provenance: args.provenance,
              conf: args.conf,
              source: args.source,
              validUntil: args.validUntil,
              scope: args.scope,
            })
            return { fact }
          }
          case 'revise': {
            if (typeof args.id !== 'string') throw new Error('revise 需要 id')
            const patch = {}
            for (const key of ['claim', 'conf', 'validUntil', 'provenance', 'source']) {
              if (args[key] !== undefined) patch[key] = args[key]
            }
            return { fact: await engine.reviseFact(args.id, patch) }
          }
          case 'invalidate':
            if (typeof args.id !== 'string') throw new Error('invalidate 需要 id')
            return { fact: await engine.invalidateFact(args.id, args.reason ?? null) }
          default:
            throw new Error(`未知 action: ${args.action}`)
        }
      },
    }),
  )

  ctx.tools.register(
    tool({
      name: 'ink_inbox',
      description:
        "Ink's inbox: one-line previews you can open, mark read, defer, or answer when a pending question needs a decision. An answer (retry/skip/wait) is recorded once, is idempotent, and takes the item out of the pending view and the L3 budget. Deferred items stay in history and stop appearing in automatic context.",
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'open', 'read', 'star', 'unstar', 'defer', 'answer'] },
          id: { type: 'string', description: 'Inbox item id such as I-1.' },
          all: { type: 'boolean', description: 'List all unread and deferred items without the preview budget.' },
          zone: { type: 'string', enum: ['unread', 'history', 'starred'], description: 'Which inbox area to list.' },
          decision: { type: 'string', enum: ['retry', 'skip', 'wait'], description: 'For answer: retry the work, skip it, or wait — the decision is recorded on the item.' },
          note: { type: 'string', description: 'For answer: one short reason kept with the decision.' },
          jobId: { type: 'string', description: 'For answer: the job this question came from, if known.' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const engine = engineFor(exec)
        if (args.action === 'open') {
          if (typeof args.id !== 'string') throw new Error('open 需要 id')
          return engine.openInboxItem(args.id)
        }
        if (args.action === 'list') {
          const zone = args.zone ?? 'unread'
          if (zone !== 'unread') return { zone, items: engine.inboxZone(zone) }
          const view = engine.inboxView({ all: args.all === true })
          return {
            previews: view.previews.map((entry) => ({
              id: entry.item.id,
              tier: ['T0', 'T1', 'T2', 'T3'][entry.tier],
              loop: entry.item.loopId,
              branch: entry.item.branchId ?? null,
              blocking: entry.item.blocking,
              status: entry.item.status,
              claim: entry.item.claim,
              question: entry.item.question,
            })),
            hidden: view.hiddenCount,
            byTier: view.byTier,
          }
        }
        if (typeof args.id !== 'string') throw new Error(`${args.action} 需要 id`)
        if (args.action === 'answer') {
          return {
            ...(await engine.answerInbox(args.id, {
              decision: args.decision,
              note: args.note ?? null,
              jobId: args.jobId ?? null,
            })),
            id: args.id,
          }
        }
        await engine.markInbox(args.id, args.action)
        return { ok: true, id: args.id, action: args.action }
      },
    }),
  )
  ctx.tools.register(
    tool({
      name: 'ink_dispatch',
      description:
        'Directly hand an already defined task the user assigned to you to a background Operator. For a trial that grew out of the conversation, or when the user says they will keep talking while it runs ("你先做着，我继续想"), use ink_branch even if the task is concrete: open with intent for a new branch, intent for an existing branch, and let Ink judge. Do not take that work into the foreground with ink_dispatch. The direct dispatch contract requires goal, deliverables, acceptance criteria, acceptance sample, boundary, and budget.',
      parameters: {
        type: 'object',
        properties: {
          goal: { type: 'string', description: 'One-sentence restatement of the goal, as the user would recognize it.' },
          deliverables: { type: 'string', description: 'What exactly is handed back.' },
          acceptance: { type: 'string', description: 'How it will be judged done.' },
          acceptanceSample: { type: 'string', description: 'What "good" roughly looks like — a sample beats a standard.' },
          boundary: { type: 'string', description: 'What must not change.' },
          budget: { type: 'string', description: 'Time/cost budget, stated in the contract.' },
          draft: {
            type: 'boolean',
            description: 'Private exploratory pass for a directly assigned task: only goal is required and the result stays in drafts. A trial the user wants to discuss belongs in ink_branch.',
          },
          branch: {
            type: 'string',
            description: 'Fishbone branch label: which conversation thread this work grew out of. Reuses an open branch with the same label, otherwise forks a new one at the current turn.',
          },
          model: {
            type: 'string',
            description: 'Optional model route for the Operator (e.g. "opencode-go/glm-5.3" or model id).',
          },
          provider: {
            type: 'string',
            description: 'Optional LLM provider id when model is not in provider/model form.',
          },
          facts: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Fact ids (F-…) this contract leans on. They are recorded with the job and read back as inter-branch dependencies on the fishbone; unknown ids are refused. Same rule as ink_branch context facts.',
          },
          writeScopes: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Workspace-relative files or directory prefixes this job will write. A dispatch whose scope overlaps a live job is refused before anything is recorded, so two Operators never edit the same file at once.',
          },
          resources: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Optional exclusive shared resources (e.g. "audio-output", "printer:x1") this job will use. A dispatch is refused while a live job or an unconfirmed stop still holds the same resource.',
          },
          inbox: {
            type: 'string',
            description: 'Inbox item id (I-…) this dispatch answers, when the work grew out of a pending question. Recorded on the job as inboxId.',
          },
        },
        required: ['goal'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        if (operator === undefined) throw new Error('MiOpIIk: 没有可用的 Operator 派发器')
        const engine = engineFor(exec)
        // 未知事实卡先于一切落账动作报错（与 updateBranchContext 同口径）。
        if (args.facts !== undefined) {
          const unknown = args.facts.filter((factId) => !engine.state.facts.has(factId))
          if (unknown.length > 0) throw new Error(`引用了不存在的事实卡：${unknown.join('、')}`)
        }
        let branch = null
        const label = typeof args.branch === 'string' ? args.branch.trim() : ''
        if (label !== '') {
          const existing = engine.listBranches().find((entry) => entry.label === label)
          branch = existing ?? (await engine.openBranch({ label, summary: args.goal }))
        }
        const started = await operator.start({ agent: exec.agent, engine, input: args, branchId: branch?.id ?? null, facts: args.facts })
        return { ...started, branch: branch?.id ?? null }
      },
    }),
  )

  ctx.tools.register(
    tool({
      name: 'ink_commit',
      description:
        'The one outward gate, bound to a commit. Ask the user to accept or reject a whole change — the user only needs to answer "行" or "不行". Never batch several questions here, and never ask the user to repair the work: rejection must be complete by itself.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'One line naming the change.' },
          summary: { type: 'string', description: 'What the user is accepting, in their terms.' },
          confidence: {
            type: 'string',
            enum: ['low', 'mid', 'high'],
            description: 'How sure you are it will be accepted. low refuses the gate: keep it in the draft area instead.',
          },
          draftId: { type: 'string', description: 'The draft this commit promotes, if any. Approval settles it as committed; rejection settles it as rejected — no repair is asked of the user.' },
        },
        required: ['title', 'summary'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        // 提交门只承载「要不要」，不承载解释：标题一句话、说明一句。
        if (String(args.title ?? '').trim().length > 24) {
          throw new Error('提交门的标题最多 24 字：只写用户要判断的那件事，不要写自我描述。')
        }
        if (String(args.summary ?? '').trim().length > 60) {
          throw new Error('提交门的说明最多 60 字：一句话说清影响即可，不要解释机制。')
        }
        if (args.confidence === 'low') {
          throw new Error('低置信不提交：留在草稿区，继续做或丢掉（SPEC §4.1）')
        }
        // 无人值守不 commit（SPEC §1.10）：本轮没有真人的话，就只允许留在草稿。
        const engine = engineFor(exec)
        if (engine.hadUserInputThisTurn() !== true) {
          throw new Error('无人值守不 commit：本轮没有用户输入。夜里或自动续跑只产草稿，等你回来再提交（SPEC §1.10）')
        }
        const questions = (() => {
          try {
            return ctx.get('userQuestions')
          } catch {
            return undefined
          }
        })()
        if (questions === undefined) throw new Error('这个 profile 没有 userQuestions 服务，无法立闸门')
        const questionId = `miopiik-commit-${Date.now()}`
        const answer = await questions.ask({
          agent: exec.agent,
          questions: [
            {
              id: questionId,
              header: 'commit',
              question: `要提交「${args.title}」吗？`,
              detail: args.summary,
              options: [{ label: '行' }, { label: '不行' }],
            },
          ],
        })
        const item = answer?.answers?.find((entry) => entry.id === questionId)
        const selected = item?.selected ?? []
        const approved = selected.includes('行') || selected.includes('approve') || selected.includes('Approve')
        let draft = null
        if (typeof args.draftId === 'string' && args.draftId !== '') {
          draft = await engineFor(exec).settleDraft(args.draftId, {
            status: approved ? 'committed' : 'rejected',
            reason: approved ? 'gate:approved' : 'gate:rejected-by-user',
          })
        }
        return { approved, selected, custom: item?.custom ?? null, draft }
      },
    }),
  )
  ctx.tools.register(
    tool({
      name: 'ink_brief',
      description:
        'The handoff briefing between days. actions: "materials" returns what Ink knows (open loops, running jobs, drafts, inbox); "save" writes the briefing YOU compose (progress/loops/running/drafts/next); "latest" reads the last one. The briefing is written by you, not by Ink — a machine-written one makes tomorrow\'s you unrecognizable.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['materials', 'save', 'latest'] },
          progress: { type: 'string', description: 'What got done today.' },
          loops: { type: 'string', description: 'Which threads are still alive.' },
          running: { type: 'string', description: 'What is still running in the background.' },
          drafts: { type: 'string', description: 'What is sitting unfinished in the draft area.' },
          next: { type: 'string', description: 'What you want to talk about next — your own opinion, not a summary.' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const engine = engineFor(exec)
        if (args.action === 'materials') return engine.briefingMaterials()
        if (args.action === 'latest') return { briefing: engine.latestBriefing() }
        const briefing = await engine.saveBriefing({
          progress: args.progress,
          loops: args.loops,
          running: args.running,
          drafts: args.drafts,
          next: args.next,
        })
        return { briefing }
      },
    }),
  )
  ctx.tools.register(
    tool({
      name: 'ink_epoch',
      description:
        'Mark that the conversation moved to a new topic epoch. Only Mind judges a topic switch; Ink uses it to mark older inbox previews as stale (they drop one tier, never get deleted).',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['advance'] },
          note: { type: 'string', description: 'What changed the topic, one line.' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        if (args.action !== 'advance') throw new Error(`未知 action: ${args.action}`)
        return engineFor(exec).advanceEpoch({ note: args.note ?? null })
      },
    }),
  )
  ctx.tools.register(
    tool({
      name: 'ink_draft',
      description:
        'The draft area: work that is not ready for the commit gate. Drafts are discardable by construction, age out after a week, and never reach the user. Promote one through ink_commit when you are sure it will be accepted.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'add', 'drop'] },
          id: { type: 'string', description: 'Draft id such as P-1.' },
          title: { type: 'string' },
          summary: { type: 'string' },
          artifact: { type: 'string', description: 'Where the work lives (file path, task id, or note).' },
          conf: { type: 'string', enum: ['low', 'mid', 'high'] },
        },
        required: ['action'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const engine = engineFor(exec)
        if (args.action === 'list') return { drafts: engine.listDrafts() }
        if (args.action === 'add') {
          const draft = await engine.addDraft({
            title: args.title,
            summary: args.summary,
            artifact: args.artifact,
            conf: args.conf,
          })
          return { draft }
        }
        if (typeof args.id !== 'string') throw new Error('drop 需要 id')
        const draft = await engine.settleDraft(args.id, { status: 'dropped', reason: 'mind:dropped' })
        return { draft }
      },
    }),
  )
  ctx.tools.register(
    tool({
      name: 'ink_ask',
      description:
        'Operator-side channel: ask Ink about shared state (facts, open threads, precedents). Ink answers only by citation; if it would have to invent, it escalates to Mind and tells you to proceed on your best reading. Mind does not see this tool.',
      parameters: {
        type: 'object',
        properties: { question: { type: 'string', description: 'One concrete question.' } },
        required: ['question'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        if (operator === undefined || typeof operator.engineForChild !== 'function') {
          throw new Error('MiOpIIk: 没有可用的 Ink 运行时映射')
        }
        const sessionId = String(exec.agent?.session?.id ?? '')
        // Operator 子会话走子会话映射；Mind 自己问也能问（查询/召回属窄工具面）。
        const engine = operator.engineForChild(sessionId) ?? engines.get(sessionId)
        if (engine === undefined) throw new Error('MiOpIIk: 这个会话没有对应的 Ink 运行时')
        return engine.answerOperatorQuestion({ question: args.question, childId: sessionId })
      },
    }),
  )
  // O 层交出事实：谁处理过上下文，谁就能给结论（用户裁决：事实由处理上下文的层撰写/给出）。
  ctx.tools.register(
    tool({
      name: 'ink_report',
      description:
        'Operator-side channel: hand back conclusions from the work you just did, so they become fact cards. Only the layer that processed the context can report; Mind revises or voids them later. Use one claim per call, with the evidence that supports it.',
      parameters: {
        type: 'object',
        properties: {
          claim: { type: 'string', description: 'One conclusion that changes what someone does next.' },
          conf: { type: 'string', enum: ['low', 'mid', 'high'] },
          evidence: { type: 'string', description: 'What proves it (paths, outputs, measurements).' },
        },
        required: ['claim'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        if (operator === undefined || typeof operator.engineForChild !== 'function') {
          throw new Error('MiOpIIk: 没有可用的 Ink 运行时映射')
        }
        const sessionId = String(exec.agent?.session?.id ?? '')
        const engine = operator.engineForChild(sessionId) ?? engines.get(sessionId)
        if (engine === undefined) throw new Error('MiOpIIk: 这个会话没有对应的 Ink 运行时')
        const job = [...engine.state.jobs.values()].find((entry) => String(entry.childId ?? '') === sessionId)
        const fact = await engine.addFact({
          claim: args.claim,
          conf: args.conf ?? 'mid',
          source: 'operator',
          scope: 'session',
          provenance: [job === undefined ? 'operator' : `job:${job.id}`, args.evidence ?? '无证据说明'].filter(Boolean),
        })
        await engine.appendInkContext({ kind: 'fact', text: fact.claim, refs: [fact.id] })
        return { fact }
      },
    }),
  )
  ctx.tools.register(
    tool({
      name: 'ink_branch',
      description:
        'The fishbone: branches anchored to the conversation. Use open or intent to hand Ink an idea worth trying; Ink judges it after the turn. This is the default when the user wants to keep discussing while a trial runs: pass intent.agreed=true and the details, then answer the user\'s next question immediately. For inquiry you may pass an existing id, or just a label: Ink reuses or opens that branch for you. Use inquiry to record a question whose answer would change current advice (not an authorization to execute), judgment when evidence changes the advice, and acknowledge once that judgment informed your reply so L3 stops repeating it. Keep the one-line branch summary current and merge its conclusion back into the conversation.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'open', 'get', 'summary', 'context', 'intent', 'merge', 'abandon', 'inquiry', 'judgment', 'acknowledge'] },
          id: { type: 'string', description: 'Branch id such as B-1.' },
          label: { type: 'string', description: 'Short name of the thread, as the user would say it.' },
          summary: { type: 'string', description: 'One line: what this branch is after.' },
          claim: { type: 'string', description: 'For merge: the conclusion, one line.' },
          detail: { type: 'string', description: 'For merge: the evidence that matters.' },
          forkedAtTurn: { type: 'number', description: 'Which conversation turn this branch grew out of.' },
          premise: {
            type: 'string',
            description: 'The premise at the fork: why this branch exists and what the context was, in your own words.',
          },
          quotes: {
            type: 'array',
            items: { type: 'string' },
            description: 'Verbatim lines from the trunk that this branch depends on. Quote, never paraphrase.',
          },
          facts: {
            type: 'array',
            items: { type: 'string' },
            description: 'Fact ids this branch relies on (F-1, …).',
          },
          reason: { type: 'string' },
          intent: {
            type: 'object',
            additionalProperties: true,
            description: 'Propose the trial in the branch summary. Set intent.agreed=true only when the user explicitly agreed to that trial in their latest message. Ink decides whether to defer, or try and complete the optional contract with goal, deliverables, acceptance, acceptanceSample, boundary, and budget.',
          },
          question: { type: 'string', description: 'For inquiry: the concrete unknown that would change current advice.' },
          decisionImpact: { type: 'string', description: 'For inquiry: how the current advice would change under each answer.' },
          material: { type: 'string', description: 'For inquiry: optional single relative path explicitly named by the user (legacy alias for materials).' },
          materials: {
            type: 'array',
            items: { type: 'string' },
            description: 'For inquiry: optional paths explicitly named by the user. Omit to let Ink perform a bounded read-only search of project files with read/glob/grep; this never authorizes writes, commands, network or devices.',
          },
          prior: { type: 'string', description: 'For judgment: the previous advice or belief.' },
          evidence: { type: 'string', description: 'For judgment: what was observed, with its source.' },
          change: { type: 'string', description: 'For judgment: how the advice changes now.' },
          unknown: { type: 'string', description: 'For judgment: what remains unknown.' },
          verdict: { type: 'string', enum: ['supported', 'refuted', 'inconclusive'], description: 'For judgment: does the evidence support, refute, or fail to decide the prior belief.' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const engine = engineFor(exec)
        switch (args.action) {
          case 'list':
            return { branches: engine.listBranches({ includeSettled: true }) }
          case 'open': {
            const branch = await engine.openBranch({
              label: args.label,
              summary: args.summary,
              premise: args.premise,
              quotes: args.quotes,
              facts: args.facts,
              forkedAtTurn: args.forkedAtTurn,
              intent: args.intent ?? null,
            })
            return { branch }
          }
          case 'get': {
            if (typeof args.id !== 'string') throw new Error('get 需要 id')
            return engine.branchSlice(args.id)
          }
          case 'intent': {
            if (typeof args.id !== 'string') throw new Error('intent 需要 id')
            return { branch: await engine.updateBranchIntent(args.id, args.intent ?? null) }
          }
          case 'context': {
            if (typeof args.id !== 'string') throw new Error('context 需要 id')
            const branch = await engine.updateBranchContext(args.id, {
              premise: args.premise,
              quotes: args.quotes,
              facts: args.facts,
            })
            return { branch }
          }
          case 'summary': {
            if (typeof args.id !== 'string') throw new Error('summary 需要 id')
            return { branch: await engine.updateBranchSummary(args.id, args.summary) }
          }
          case 'merge': {
            if (typeof args.id !== 'string') throw new Error('merge 需要 id')
            return engine.mergeBranch(args.id, { claim: args.claim, detail: args.detail })
          }
          case 'abandon': {
            if (typeof args.id !== 'string') throw new Error('abandon 需要 id')
            return { branch: await engine.abandonBranch(args.id, { reason: args.reason }) }
          }
          case 'inquiry': {
            let branchId = typeof args.id === 'string' ? args.id.trim() : ''
            const label = typeof args.label === 'string' ? args.label.trim() : ''
            if (branchId === '' && label !== '') {
              const existing = engine.listBranches().find((entry) => entry.status === 'open' && entry.label === label)
              if (existing !== undefined) {
                branchId = existing.id
              } else {
                const created = await engine.openBranch({
                  label,
                  summary: typeof args.summary === 'string' && args.summary.trim() !== '' ? args.summary : (typeof args.question === 'string' ? args.question.slice(0, 200) : label),
                  premise: typeof args.premise === 'string' ? args.premise : '',
                  quotes: Array.isArray(args.quotes) ? args.quotes : [],
                  facts: Array.isArray(args.facts) ? args.facts : [],
                  forkedAtTurn: typeof args.forkedAtTurn === 'number' ? args.forkedAtTurn : undefined,
                })
                branchId = created.id
              }
            }
            if (branchId === '') throw new Error('inquiry 需要 id 或 label')
            const seq = typeof engine.latestUserSeq === 'function' ? engine.latestUserSeq() : 0
            const materials = [
              ...(Array.isArray(args.materials) ? args.materials : []),
              ...(typeof args.material === 'string' && args.material.trim() !== '' ? [args.material.trim()] : []),
            ]
              .filter((entry) => typeof entry === 'string' && entry.trim() !== '')
              .map((entry) => entry.trim())
              .slice(0, 3)
            const branch = await engine.applyInquiry({
              branch: branchId,
              question: args.question,
              decisionImpact: args.decisionImpact,
              refs: seq > 0 ? [`U-${seq}`] : [],
              materials,
            })
            return { branch, recorded: branch !== null && branch !== undefined }
          }
          case 'judgment': {
            if (typeof args.id !== 'string') throw new Error('judgment 需要 id')
            const branch = await engine.applyInquiryJudgment({
              branch: args.id,
              prior: args.prior,
              evidence: args.evidence,
              change: args.change,
              unknown: args.unknown,
              verdict: args.verdict,
              refs: [`U-${engine.latestUserSeq()}`],
            })
            return { branch, recorded: branch !== null && branch !== undefined }
          }
          case 'acknowledge': {
            if (typeof args.id !== 'string') throw new Error('acknowledge 需要 id')
            const branch = await engine.acknowledgeInquiryJudgment(args.id)
            return { branch, acknowledged: branch?.judgment?.acknowledged === true }
          }
          default:
            throw new Error(`未知 action: ${args.action}`)
        }
      },
    }),
  )
  ctx.tools.register(
    tool({
      name: 'ink_fold',
      description:
        'Two-phase narrative fold. "propose" has Ink build a shadow fold (archive + loop settlements) without replacing anything. You then verify it while you still hold the old context — the only criterion is that every still-active open thread can be picked up again after folding. "approve" may carry your own rewritten archive. Nothing is replaced until you approve.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['propose', 'review', 'approve', 'reject', 'list'] },
          id: { type: 'string', description: 'Proposal id such as A-1.' },
          archive: { type: 'string', description: 'For approve: your own rewrite of the archive, in your words.' },
          reason: { type: 'string', description: 'For reject: what could not be picked up again.' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const engine = engineFor(exec)
        switch (args.action) {
          case 'propose': {
            // 提案时的会话边界：之后进入的回合不能被这次折叠误收。
            const nodes = exec.agent?.session?.surface?.nodes ?? []
            const boundary = nodes.length >= 2
              ? { startSeq: nodes[0], endSeq: nodes[nodes.length - 1] }
              : null
            return { proposal: await engine.proposeFold({ archive: args.archive ?? null, boundary }) }
          }
          case 'list':
            return { proposals: engine.listFolds() }
          case 'review': {
            const id = args.id ?? engine.pendingFold()?.id
            if (typeof id !== 'string') throw new Error('没有待验收的提案')
            return engine.reviewFold(id)
          }
          case 'approve': {
            const id = args.id ?? engine.pendingFold()?.id
            if (typeof id !== 'string') throw new Error('没有待验收的提案')
            // 只记「批准」；宿主没有「应用已审档案」的契约时，上下文保持原样。
            const approved = await engine.settleFold(id, {
              approve: true,
              archive: args.archive ?? null,
            })
            try {
              await engine.recordAction({
                action: '折叠批准',
                target: id,
                result: '宿主未应用：当前 compaction 契约不接受已审档案',
                refs: [id],
              })
            } catch {
              /* 动作笔记是增量，失败不影响批准 */
            }
            return {
              ...approved,
              contextReplaced: false,
              reason: 'host-no-approved-archive-contract',
              pending: '上下文未替换：已审档案保留在提案里，原上下文继续有效。',
              boundary: approved.proposal?.boundary ?? null,
              requires: '宿主需提供「应用已审档案」的契约；当前 dsh-compaction-basic.compactRegion(start, end, agent, signal) 在 open turn 内自行 summarize，不能接收 Mind 审过的 archive。',
            }
          }
          case 'reject': {
            const id = args.id ?? engine.pendingFold()?.id
            if (typeof id !== 'string') throw new Error('没有待验收的提案')
            return engine.settleFold(id, { approve: false, reason: args.reason ?? null })
          }
          default:
            throw new Error(`未知 action: ${args.action}`)
        }
      },
    }),
  )
  ctx.tools.register(
    tool({
      name: 'ink_recall',
      description:
        'Look back: search the detail index by keyword, entity, open thread, branch, or day. A keyword-only query also adds native session full-text hits for tool calls/results and other non-chat events. The ledger keeps full detail on disk; this finds which entries exist, then reads one back by its hash. Use it when you need something specific from long ago rather than the recent window.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Keyword to look for in the stored preview and entities.' },
          entity: { type: 'string', description: 'Exact entity token (identifier, path, acronym).' },
          loop: { type: 'string', description: 'Only details attached to this loop id.' },
          branch: { type: 'string', description: 'Only details attached to this branch id.' },
          sinceDay: { type: 'number', description: 'Only details on or after this day number (see ink_status.day).' },
          limit: { type: 'number', description: 'Max results, default 10.' },
          read: { type: 'string', description: 'Hash to read back in full (returns the stored text).' },
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const engine = engineFor(exec)
        if (typeof args.read === 'string') {
          const text = await engine.readDetailText(args.read)
          if (text === null) throw new Error(`没有这份详情: ${args.read}`)
          return { hash: args.read, text }
        }
        const limit = args.limit ?? 20
        const hits = engine.recall({
          query: args.query ?? null,
          entity: args.entity ?? null,
          loop: args.loop ?? null,
          branch: args.branch ?? null,
          sinceDay: args.sinceDay ?? null,
          limit,
        })
        // 对话原文与工具事件的全文检索交给宿主原生 sessionQuery（FTS5）。
        // 只在纯关键词查询时补充，避免跨过 loop/branch/entity/sinceDay 的过滤语义。
        const onlyQuery = typeof args.query === 'string'
          && args.query.trim() !== ''
          && args.entity === undefined
          && args.loop === undefined
          && args.branch === undefined
          && args.sinceDay === undefined
        if (!onlyQuery) return { count: hits.length, hits }
        const queryEngine = (() => {
          try {
            return ctx.get('sessionQuery')
          } catch {
            return undefined
          }
        })()
        if (typeof queryEngine?.searchEvents !== 'function') return { count: hits.length, hits }
        try {
          const page = await queryEngine.searchEvents({
            sessionId: engine.sessionId,
            query: args.query.trim(),
            limit: Math.max(1, Math.min(50, Number(limit) || 20)),
          })
          const native = (Array.isArray(page?.items) ? page.items : [])
            // 用户/助手文本已经由 Ink 账本的观测命中；这里补原生覆盖的工具调用、结果、todo 等。
            .filter((item) => item?.type !== 'user/message' && item?.type !== 'assistant/message')
            .map((item) => {
              const at = Number.isFinite(item?.time) ? item.time : 0
              return {
                kind: 'transcript',
                id: `seq:${String(item?.seq ?? '')}`,
                at,
                day: engine.dayAt(at),
                type: String(item?.type ?? ''),
                text: String(item?.snippet ?? '').slice(0, 240),
              }
            })
          if (native.length === 0) return { count: hits.length, hits }
          const merged = [...hits, ...native].sort((a, b) => (b.at ?? 0) - (a.at ?? 0)).slice(0, limit)
          return { count: merged.length, hits: merged }
        } catch {
          // 宿主搜索未开启或失败时保持账本检索结果，不把本来可用的召回弄挂。
          return { count: hits.length, hits }
        }
      },
    }),
  )


}
