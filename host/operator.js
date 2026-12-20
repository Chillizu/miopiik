/**
 * Operator 派发与守夜 —— SPEC §3.4 / §4.1 / §4.4。
 *
 * 派发走 ctx.subagents（delivery: 'caller'）：结果回到 Ink，不直接回到 Mind 的对话。
 * Ink 负责把结果编译成预览（host/compile.js），再进收件箱。
 * 守夜只在超时/无产出时投递一条 [阻塞] 预览，不替用户做回滚决定。
 */

import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { resolve as resolvePath, sep } from 'node:path'

import { renderContractPrompt, renderDraftPrompt, validateContract, validateDraft } from './contract.js'
import { DEFAULTS, readConfig } from './config-defaults.js'
import { compileResult, fallbackPreview } from './compile.js'
import { openCard, settleCard } from './taskboard.js'
import { activationSpec, readSubagentModelSelection, subagentProviderName } from './compat.js'
import { buildHandoff, handoffConflict, renderHandoffSlice } from './handoff.js'
import { createOperatorRegistry } from './operator-registry.js'

/**
 * 同一 Engine 的 job/loop 建账锁：只覆盖「算编号 + addLoop + addJob」，
 * 建完就放，不等 Operator 的整段执行。直接 ink_dispatch 与 Ink 后台试做共用。
 */
const READ_ONLY_ALLOW = Object.freeze(['read'])
const WORKSPACE_READ_ONLY_ALLOW = Object.freeze(['read', 'glob', 'grep'])

// 子会话输出的环形缓冲：只留最近 40 行 / 20 个文件，单行最多 200 字。
const TAIL_LINE_LIMIT = 40
const TAIL_FILE_LIMIT = 20
const TAIL_LINE_CHARS = 200

/** 还占着工作区的作业状态：只有这些作业的写范围会拦新的派发。 */
const LIVE_JOB_STATES = Object.freeze(['running', 'stalled', 'timeout', 'paused'])
/** 可以纠偏的作业状态：已结束的不再自动恢复。 */
const STEERABLE_JOB_STATES = Object.freeze(['running', 'stalled', 'timeout'])
/** 原生作业保持“被等待”的时长：避免原生完成通知绕过 Ink 直接注入 Mind。 */
const NATIVE_WAIT_MS = 2_147_000_000

/** 写范围归一化：trim 并去掉尾斜杠，空串丢弃（宿主规则要求先做这一步再比）。 */
function scopeKey(value) {
  return String(value ?? '').trim().replace(/\/+$/u, '')
}

/** 把 writeScopes 参数折成可比较的纯路径列表；非数组/非字符串一律丢弃。 */
function normalizeWriteScopes(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const scope = scopeKey(entry)
    if (scope !== '' && !out.includes(scope)) out.push(scope)
  }
  return out
}

/** 共享资源名（例如 audio-output、printer:x1）：不写在文件范围里，但同样必须独占。 */
function normalizeResources(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const resource = entry.trim()
    if (resource !== '' && !out.includes(resource)) out.push(resource)
  }
  return out
}

/** 只要取消/超时请求还没得到执行者结束确认，范围就继续占着，不能被新任务抢走。 */
function jobHoldsScopes(job) {
  if (LIVE_JOB_STATES.includes(String(job?.state))) return true
  return job?.cancelRequested === true && job?.stopConfirmed !== true
}

/** 宿主写范围重叠规则：相等，或一方是另一方的目录前缀。 */
function writeScopesOverlap(a, b) {
  if (a === '' || b === '') return false
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
}

/** 单行裁剪：按码点截断，避免把代理对切半；空白折叠成空格。 */
function clipTailLine(value) {
  const text = String(value ?? '').replace(/\s+/gu, ' ').trim()
  if (text === '') return ''
  const points = Array.from(text)
  return points.length > TAIL_LINE_CHARS ? `${points.slice(0, TAIL_LINE_CHARS - 1).join('')}…` : text
}

/** tool/call 的 arguments 可能是 JSON 字符串，也可能已经是对象。 */
function toolArguments(value) {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value)
      return parsed !== null && typeof parsed === 'object' ? parsed : {}
    } catch {
      return {}
    }
  }
  return value !== null && typeof value === 'object' ? value : {}
}

/** 从工具参数里找被操作的文件路径；找不到就返回 null。 */
function toolFile(args) {
  for (const key of ['file_path', 'filePath', 'path', 'file', 'notebook_path']) {
    const value = args?.[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return null
}

/** 内容块里取纯文本（tool/result 与 assistant/message 同形）。 */
function contentText(content) {
  if (Array.isArray(content)) {
    return content
      .filter((block) => block?.type === 'text')
      .map((block) => block.text ?? '')
      .join('\n')
  }
  return typeof content === 'string' ? content : ''
}

/** 首行：进度行只记第一行，剩下的细节留在会话里。 */
function firstLine(text) {
  return clipTailLine(String(text ?? '').split('\n')[0] ?? '')
}

/** 按码点 + 兜底：把毫秒配置读成正数。 */
function readMillis(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : fallback
}

/** 分钟文案：不足一分钟也按 1 分钟说，避免「预算 0 分钟」。 */
function budgetMinutes(ms) {
  return Math.max(1, Math.round(ms / 60000))
}

const startLocks = new WeakMap()
function withStartLock(engine, task) {
  const previous = startLocks.get(engine) ?? Promise.resolve()
  let release
  const held = new Promise((resolve) => { release = resolve })
  const tail = previous.then(() => held)
  startLocks.set(engine, tail)
  return previous.then(task).finally(() => {
    release()
    if (startLocks.get(engine) === tail) startLocks.delete(engine)
  })
}

/**
 * 无进展判定（纯函数，便于测试）：任务仍在跑、观测序号没变、且已超过静默阈值。
 * @returns 该不该报「卡住」
 */
export function shouldStall({ job, observedSeq, lastSeen, lastProgressAt, stallMs, now }) {
  if (job === undefined || job?.state !== 'running') return false
  if (observedSeq !== lastSeen) return false
  return now - lastProgressAt >= stallMs
}

/**
 * 解析 Operator 子会话的模型路由（可用于 request.agentOptions）。
 * 支持：
 * - input.model = "opencode-go/glm-5.3"（自动拆 provider/model）
 * - input.provider + input.model
 * - config.operatorModel 为 volatile 引用或普通值：
 *   - 字符串 "provider/model" 或裸模型名（默认 provider: opencode-go）
 *   - 对象 { provider, model }
 */
export function resolveOperatorModel(input, config) {
  if (typeof input?.model === 'string' && input.model.trim() !== '') {
    const raw = input.model.trim()
    const explicitProvider =
      typeof input?.provider === 'string' && input.provider.trim() !== '' ? input.provider.trim() : null
    if (raw.includes('/') && explicitProvider === null) {
      const slash = raw.indexOf('/')
      const provider = raw.slice(0, slash).trim()
      const model = raw.slice(slash + 1).trim()
      if (provider !== '' && model !== '') return { provider, model }
    }
    const provider = explicitProvider ?? config?.operatorModel?.provider ?? 'opencode-go'
    return { provider: String(provider), model: raw }
  }
  // config.operatorModel 走 readConfig：volatile 引用解包成当前值（设置页热生效）。
  const configured = readConfig(config, 'operatorModel')
  if (typeof configured === 'string' && configured.trim() !== '') {
    const raw = configured.trim()
    if (raw.includes('/')) {
      const slash = raw.indexOf('/')
      const provider = raw.slice(0, slash).trim()
      const model = raw.slice(slash + 1).trim()
      if (provider !== '' && model !== '') return { provider, model }
    }
    return { provider: 'opencode-go', model: raw }
  }
  if (configured?.provider && configured?.model) {
    return {
      provider: String(configured.provider),
      model: String(configured.model),
    }
  }
  return null
}

export function assertAllowedOperatorModel({ agentOptions, agent, ctx, services } = {}) {
  if (agentOptions === null || agentOptions === undefined) return

  const parentProvider = agent?.options?.provider
  const parentModel = agent?.options?.model
  if (
    parentProvider !== undefined &&
    parentModel !== undefined &&
    parentProvider === agentOptions.provider &&
    parentModel === agentOptions.model
  ) {
    return
  }

  const selectionService =
    services?.subagentModelSelection ??
    (() => {
      try {
        return ctx?.get?.('subagentModelSelection')
      } catch {
        return undefined
      }
    })()

  if (selectionService === undefined) {
    return
  }

  // 0.2.x 的 current() 与 0.3.x 的 allowedRoutes() 都收进兼容层；两者的「关闭」含义一致。
  const selection = readSubagentModelSelection(selectionService)
  if (selection === null) return

  const enabled = selection.enabled === true
  const allowedModels = Array.isArray(selection.allowedModels) ? selection.allowedModels : []

  if (!enabled) {
    throw new Error(
      `Operator 模型选择未启用（subagent-model-selection-settings.enabled=false），不允许指定 "${agentOptions.provider}/${agentOptions.model}"；省略 model 以跟随当前会话模型。`,
    )
  }

  if (!allowedModels.some((r) => r.provider === agentOptions.provider && r.model === agentOptions.model)) {
    const allowedList = allowedModels.map((r) => `${r.provider}/${r.model}`).join(', ') || '（无）'
    throw new Error(
      `Operator 模型 "${agentOptions.provider}/${agentOptions.model}" 不在 DSH 子智能体模型白名单（allowedModels）中；当前允许：${allowedList}`,
    )
  }
}

export function createOperator({ ctx, engines, config, warn, services = {} }) {
  // 每个 Engine（父会话）一份独立作用域；运行态不再按 J-1 这种会话内编号全局共用。
  const registry = createOperatorRegistry({ engines })
  const hasSessionEventBus = typeof ctx?.on === 'function'

  const progressFor = (scope, childId) => {
    let entry = scope.progress.get(childId)
    if (entry === undefined) {
      entry = { lines: [], files: [], lastAt: null }
      scope.progress.set(childId, entry)
    }
    return entry
  }

  const rememberLine = (entry, line, nativeHandle = null) => {
    const text = clipTailLine(line)
    if (text === '') return
    entry.lines.push(text)
    if (entry.lines.length > TAIL_LINE_LIMIT) entry.lines.splice(0, entry.lines.length - TAIL_LINE_LIMIT)
    if (nativeHandle !== null && nativeHandle !== undefined) {
      try {
        nativeHandle.append(`${text}\n`)
      } catch {
        // 原生作业可见面失败不影响 Operator 自己的 tail 与账本。
      }
    }
  }

  const rememberFile = (entry, file) => {
    const value = clipTailLine(file)
    if (value === '') return
    entry.files.push(value)
    if (entry.files.length > TAIL_FILE_LIMIT) entry.files.splice(0, entry.files.length - TAIL_FILE_LIMIT)
  }

  /** 把一条 session/event 折成进度行：只认工具调用/结果、助手消息与回合边界。 */
  const trackChildEvent = (scope, childId, event) => {
    const entry = progressFor(scope, childId)
    const nativeHandle = scope.nativeHandles.get(childId) ?? null
    entry.lastAt = Date.now()
    const type = event?.type
    if (type === 'tool/call') {
      const data = event.data ?? {}
      const name = String(data.name ?? data.toolName ?? 'tool')
      const args = toolArguments(data.arguments)
      const file = toolFile(args)
      rememberLine(entry, file === null ? name : `${name} ${file}`, nativeHandle)
      if (file !== null && /write|edit/iu.test(name)) rememberFile(entry, file)
      return
    }
    if (type === 'tool/result') {
      const name = String(event.data?.message?.source?.toolName ?? event.data?.meta?.name ?? 'tool')
      const line = firstLine(contentText(event.data?.message?.content))
      rememberLine(entry, line === '' ? `${name} 已返回` : line, nativeHandle)
      return
    }
    if (type === 'assistant/message') {
      rememberLine(entry, firstLine(contentText(event.data?.message?.content)), nativeHandle)
      return
    }
    if (type === 'turn/end') {
      rememberLine(entry, '回合结束', nativeHandle)
    }
  }

  if (hasSessionEventBus) {
    ctx.on('session/event', (session, event) => {
      const id = String(session?.id ?? '')
      const matches = registry.childScopes(id)
      // 子会话 id 重复登记时不猜归属；真实宿主里子会话 id 全局唯一。
      if (matches.length !== 1) return
      const scope = matches[0]
      scope.childProgress.set(id, (scope.childProgress.get(id) ?? 0) + 1)
      trackChildEvent(scope, id, event)
    })
  }

  const subagents = () => {
    try {
      return ctx.get('subagents')
    } catch {
      return undefined
    }
  }

  const providerName = () => {
    const service = subagents()
    if (service === undefined) return undefined
    // 0.2.x 走 list() 枚举，0.3.x 走 getProvider() 探测；兼容层内部处理。
    return subagentProviderName(service, config?.subagentProvider)
  }

  /** 依据失效时保留真实终态与原结果，只把短原因和详情指针挂到 reviewRequired。 */
  const parkHandoffReview = async ({ engine, jobId, branchId, loopId, text, reason }) => {
    const at = typeof engine.now === 'function' ? engine.now() : Date.now()
    const raw = String(text ?? '').trim()
    let detailRef = null
    if (typeof engine.storeDetail === 'function') {
      try {
        const entry = await engine.storeDetail({
          text: raw === '' ? `（O-${jobId} 没有文本产出；待复核原因：${reason}）` : ['## 待复核原始报告', raw].join('\n'),
          kind: 'operator-review',
          refs: branchId === null ? [jobId] : [jobId, branchId],
          loops: loopId === null || loopId === undefined ? [] : [loopId],
          branch: null,
          jobId,
        })
        if (typeof entry?.hash === 'string' && entry.hash !== '') detailRef = entry.hash
      } catch (error) {
        warn(`待复核结果留存失败：${error?.message ?? error}`)
      }
    }
    const shortReason = String(reason ?? '').trim().slice(0, 120) || '工作依据已失效'
    await engine.updateJob(jobId, { reviewRequired: { reason: shortReason, at, detailRef } })
    await engine
      .recordAction({
        action: '待复核',
        target: `O-${jobId}`,
        result: shortReason,
        refs: [jobId, ...(detailRef === null ? [] : [detailRef]), ...(branchId === null ? [] : [branchId])],
      })
      .catch(() => undefined)
    const summary = raw.replace(/\s+/gu, ' ').trim().slice(0, 160)
    const note = {
      kind: 'preview',
      why: 'operator:handoff-conflict',
      claim: `O-${jobId} 结果待复核：${shortReason}`,
      question: '要不要先确认当前方向，再决定怎么处理这份结果？',
      conf: 'low',
      refs: [jobId, ...(branchId === null ? [] : [branchId])],
      loops: loopId === null || loopId === undefined ? [] : [loopId],
      branch: loopId === null || loopId === undefined ? branchId : null,
      jobId,
      ...(detailRef === null ? {} : { detailRef }),
      detail: detailRef !== null
        ? `待复核原因：${shortReason}；原始结果已留存（详情 ${detailRef}）。`
        : raw === ''
          ? `待复核原因：${shortReason}；没有文本产出。`
          : `待复核原因：${shortReason}；受限摘要：${summary}`,
    }
    try {
      await engine.deliverNote(note)
    } catch (error) {
      warn(`待复核预览投递失败：${error?.message ?? error}`)
    }
  }

  // facts：派发合约依赖的事实卡 id（ink_dispatch.facts，已由调用方校验存在）。
  // 只随 job 记录落账（job.facts，鱼骨线间往来层的推导源 b）；不传就不写这个字段。
  // writeScopes / inbox 同样从 input 原样取（ink_dispatch 把 args 整体交给 start）。
  const start = async ({ agent, engine, input, branchId = null, facts = null, mode = null, readOnly = false, readOnlyMaterials = [], readOnlyScope = 'materials', stillCurrent = null }) => {
    // 显式按 Engine 绑定作用域：所有运行态、子会话映射与收尾都只落在这一份里。
    const scope = registry.scopeFor(engine, agent?.session?.id)
    // 写范围（P1a）：只有非空时才参与预检，也才落进 job 记录。
    const writeScopes = normalizeWriteScopes(input?.writeScopes)
    const resources = normalizeResources(input?.resources)
    const inboxId = typeof input?.inbox === 'string' ? input.inbox.trim() : ''
    const draft = input?.draft === true
    const check = draft ? validateDraft(input) : validateContract(input)
    if (!check.ok) {
      throw new Error(
        draft
          ? `草稿态至少要有${check.missing.join('、')}`
          : `契约缺要素，只能算草稿：${check.missing.join('、')}。补齐后再派发，或用 draft: true 先跑一版。`,
      )
    }
    const service = subagents()
    if (service === undefined) throw new Error('这个 profile 没有 subagents 服务，无法派发 Operator')

    // 只读核验：启动前预留 childId，并在 agent/created 的同步钩子里装 restrict + guard。
    // 不能等 startActivation 返回后再装：首条 prompt 已经提交，准备窗口会暴露工具。
    const reservedChildId = readOnly || typeof ctx?.on === 'function' ? `session-${randomUUID()}` : null
    let removeAgentHook = null
    let readOnlyInstalled = false
    let materialPaths = null
    const workspaceReadOnly = readOnly && readOnlyScope === 'workspace'
    const readOnlyTools = workspaceReadOnly ? [...WORKSPACE_READ_ONLY_ALLOW] : [...READ_ONLY_ALLOW]
    let workspaceRoot = null
    let insideWorkspace = null
    if (readOnly) {
      if (!workspaceReadOnly && (!Array.isArray(readOnlyMaterials) || readOnlyMaterials.length < 1 || readOnlyMaterials.length > 3)) {
        throw new Error('只读核验必须授权一至三份材料')
      }
      if (typeof ctx?.on !== 'function' || typeof ctx?.get !== 'function') {
        throw new Error('只读核验需要宿主 agent/created 与工具限制能力')
      }
      const base = agent?.cwd ?? agent?.session?.header?.cwd ?? engine.workspace ?? process.cwd()
      if (workspaceReadOnly) {
        try {
          workspaceRoot = realpathSync(resolvePath(String(base)))
        } catch {
          throw new Error('只读工作区不可用')
        }
        insideWorkspace = (value) => {
          let resolved = resolvePath(workspaceRoot, String(value ?? ''))
          try { resolved = realpathSync(resolved) } catch { /* 不存在的路径按字面判断，越界仍拒绝 */ }
          return resolved === workspaceRoot || resolved.startsWith(`${workspaceRoot}${sep}`)
        }
      } else {
        if (typeof engine?.resolveInspectionMaterial !== 'function') {
          throw new Error('只读核验需要宿主材料授权校验')
        }
        materialPaths = []
        for (const material of readOnlyMaterials) {
          const resolved = engine.resolveInspectionMaterial({
            branchId,
            material: String(material),
            base,
          })
          if (resolved === null) {
            throw new Error('只读材料不来自对话明确指定的路径或当前分支交付物，拒绝授权')
          }
          if (!materialPaths.includes(resolved)) materialPaths.push(resolved)
        }
      }
      removeAgentHook = ctx.on('agent/created', ({ agent: child }) => {
        if (child === undefined || String(child.session?.id) !== reservedChildId) return
        const tools = child.ctx?.tools
        if (typeof tools?.restrict !== 'function' || typeof tools?.guard !== 'function') return
        tools.restrict({ allow: [...readOnlyTools] })
        tools.guard((execution) => {
          const name = String(execution?.name ?? '')
          if (!readOnlyTools.includes(name)) {
            return workspaceReadOnly
              ? 'read-only workspace research: only read, glob and grep are available'
              : 'read-only inspection: only the authorized read tool is available'
          }
          const args = execution?.arguments ?? {}
          if (workspaceReadOnly) {
            if (name === 'read') {
              const target = args?.file_path ?? args?.path
              if (typeof target !== 'string' || target.trim() === '') return 'read-only workspace research: no file path'
              if (!insideWorkspace(target)) return 'read-only workspace research: path outside workspace'
            } else {
              const target = args?.path ?? args?.cwd ?? args?.dir
              if (target !== undefined && (typeof target !== 'string' || !insideWorkspace(target))) {
                return 'read-only workspace research: path outside workspace'
              }
            }
            return undefined
          }
          const target = args?.file_path ?? args?.path
          if (typeof target !== 'string' || target.trim() === '') return 'read-only inspection: no material path'
          if (!materialPaths.includes(resolvePath(String(base), target))) return 'read-only inspection: material outside authorization'
          return undefined
        })
        readOnlyInstalled = true
      })
    }
    const provider = providerName()
    if (provider === undefined) throw new Error('没有可用的 subagent provider')

    const agentOptions = resolveOperatorModel(input, config)
    assertAllowedOperatorModel({ agentOptions, agent, ctx, services })
    const effectiveInput = readOnly
      ? {
          ...input,
          boundary: workspaceReadOnly
            ? '宿主只读研究：仅可读取工作区内项目文件（read/glob/grep）；禁止写入、修改、提交、浏览器、网络或任何对外动作。'
            : '宿主只读核验：仅允许读取下列授权材料；禁止写入、修改、提交、浏览器、网络或任何对外动作。',
          acceptance: workspaceReadOnly
            ? '只返回从工作区项目文件读到的观察，并标明文件与行号/原文出处；证据不足写未知；不要把对话里已有的答案当作验收样例。'
            : '只返回从授权材料读到的观察，并标出行号/位置/原文出处；不要把对话里已有的答案当作验收样例。',
          acceptanceSample: '观察：……；出处：授权材料第 N 行。',
        }
      : input
    const readOnlyScopeText = !readOnly
      ? ''
      : workspaceReadOnly
        ? '只读研究范围：当前工作区内的项目文件；可使用 read / glob / grep 查找与问题相关的文件与证据，禁止写入、命令、浏览器、网络或对外动作。'
        : materialPaths.length === 1
          ? `唯一授权材料：${materialPaths[0]}`
          : `授权材料（${materialPaths.length} 份，仅可读取以下文件）：\n${materialPaths.map((path) => `- ${path}`).join('\n')}`
    // 两级超时按派发时刻读数：软预算只记 overdueAt，过了硬预算才升级成阻塞预览。
    const softTimeoutMs = readMillis(readConfig(config, 'operatorTimeoutMs'), DEFAULTS.operatorTimeoutMs)
    const hardTimeoutMs = readMillis(readConfig(config, 'operatorHardTimeoutMs'), softTimeoutMs * 2)
    let jobId
    let loop
    // 在任何排队与写入前冻结，不能把旧目标配给等待期间出现的新前提。
    const handoff = branchId !== null || facts?.length || mode === 'inspection' || readOnly
      ? buildHandoff({ state: engine.state, branchId, facts, input: effectiveInput, mode, now: engine.now?.() ?? Date.now() })
      : null
    await withStartLock(engine, async () => {
      // 写范围预检（P1a）：先于 addLoop/addJob，冲突就一个字节都不落账。
      if (writeScopes.length > 0) {
        for (const other of engine.state.jobs.values()) {
          if (!jobHoldsScopes(other)) continue
          const theirs = normalizeWriteScopes(other?.writeScopes)
          if (theirs.length === 0) continue
          for (const mine of writeScopes) {
            for (const path of theirs) {
              if (writeScopesOverlap(mine, path)) {
                throw new Error(`写范围冲突：${other.id} 正在写 ${path}；先等它或换路径`)
              }
            }
          }
        }
      }
      if (resources.length > 0) {
        for (const other of engine.state.jobs.values()) {
          if (!jobHoldsScopes(other)) continue
          const theirs = normalizeResources(other?.resources)
          for (const mine of resources) {
            if (theirs.includes(mine)) {
              throw new Error(`资源冲突：${other.id} 正在占用 ${mine}；先等它释放或换一种方式`)
            }
          }
        }
      }
      jobId = `J-${engine.state.counters.job + 1}`
      loop = await engine.addLoop({
        text: `O-${jobId}：${input.goal}`,
        type: 'pending-dispatch',
        pointer: jobId,
        closureCondition: '结果被接受，或判废',
      })
      await engine.addJob({
        id: jobId,
        label: input.goal.slice(0, 40),
        contract: {
          goal: effectiveInput.goal,
          deliverables: effectiveInput.deliverables,
          acceptance: effectiveInput.acceptance,
          acceptanceSample: effectiveInput.acceptanceSample,
          boundary: effectiveInput.boundary,
          budget: effectiveInput.budget,
        },
        model: agentOptions ? `${agentOptions.provider}/${agentOptions.model}` : null,
        loopId: loop.id,
        branchId,
        ...(handoff === null ? {} : { handoff }),
        // 依赖事实随任务落账：不传 facts 时记录形状与现状逐字节一致。
        ...(Array.isArray(facts) ? { facts: facts.map(String) } : {}),
        ...(mode === null ? {} : { mode }),
        // 写范围与问询来源同样只在非空时落账（缺省时账本形状与 0.3.2 逐字节一致）。
        ...(writeScopes.length === 0 ? {} : { writeScopes: [...writeScopes] }),
        ...(resources.length === 0 ? {} : { resources: [...resources] }),
        ...(inboxId === '' ? {} : { inboxId }),
        childId: null,
        state: 'running',
        startedAt: Date.now(),
        endedAt: null,
        stopReason: null,
      })
    })

    try {
      await engine.recordAction({
        action: '派发',
        target: `O-${jobId}`,
        result: input.goal,
        refs: branchId === null ? [jobId] : [jobId, branchId],
      })
    } catch {
      /* 动作笔记是增量，失败不影响派发 */
    }

    // startActivation 前复核：建账/记账期间分支、事实或纠偏若已改变，绝不按旧依据启动。
    const currentJob = engine.state?.jobs?.get?.(jobId) ?? {
      id: jobId,
      loopId: loop.id,
      branchId,
      ...(handoff === null ? {} : { handoff }),
    }
    const preStartConflict = handoffConflict(engine.state, currentJob) ??
      (stillCurrent && !stillCurrent() ? '排队期间用户原话或工作范围已更新' : null)
    if (preStartConflict !== null) {
      if (typeof removeAgentHook === 'function') removeAgentHook()
      await engine.updateJob(jobId, { state: 'failed', endedAt: Date.now(), stopReason: 'handoff-conflict' })
      await engine.closeLoop(loop.id, { reason: 'dispatch:handoff-conflict', by: 'ink' }).catch(() => undefined)
      await engine
        .recordAction({
          action: '依据失效',
          target: `O-${jobId}`,
          result: preStartConflict,
          refs: branchId === null ? [jobId] : [jobId, branchId],
        })
        .catch(() => undefined)
      throw new Error(`派发依据已失效：${preStartConflict}`)
    }

    // 分支上下文切片：启动 prompt 使用派发时冻结的那份上下文，不从会变的账本现拼。
    let branchSlice = null
    if (handoff !== null) {
      branchSlice = renderHandoffSlice(engine.state, handoff)
    } else if (branchId !== null && typeof engine.branchSlice === 'function') {
      try {
        branchSlice = engine.branchSlice(branchId).text
      } catch {
        branchSlice = null
      }
    }

    const controller = new AbortController()
    let activation
    try {
      // delivery:caller 只接管最终回复。DSH 的 send_message 另走 relay，
      // 会在用户转题后唤起下一步。只收窄本次 Operator，保留原生队友的通信。
      if (!readOnly && reservedChildId !== null) {
        removeAgentHook = ctx.on('agent/created', ({ agent: child }) => {
          if (String(child?.session?.id) !== reservedChildId) return
          child.ctx?.tools?.restrict?.({ deny: ['send_message'] })
        })
      }
      activation = await service.startActivation(
        activationSpec(service, {
          provider,
          label: `O-${jobId} ${input.goal.slice(0, 24)}`,
          childId: reservedChildId === null ? undefined : reservedChildId,
          parent: agent,
          ...(agentOptions !== null ? { agentOptions } : {}),
          prompt: [{
            type: 'text',
            text: (draft ? renderDraftPrompt(effectiveInput) : renderContractPrompt(effectiveInput, branchSlice)) +
              (readOnly
                ? `\n\n## 宿主只读核验（以此为准）\n${readOnlyScopeText}\n${workspaceReadOnly ? '只读查找工作区内项目材料' : '只能使用 read 工具读取这些授权文件'}；其它工具、浏览器、网络、写入和提交全部不可用。按材料里的完整名称逐项回答。先给结论并标出位置，再逐字摘录含对象、限定词和动作的最短必要原句。每条摘录单独一行，固定写作「摘录：原句」，最多四条，不加列表符号。问题里的简称不能代替材料里的具体类别。材料未覆盖的类别、没有明说的对象与动作对应关系写未知，不能从提问补齐。不要写过程。`
                : ''),
          }],
          signal: controller.signal,
          delivery: 'caller',
        }),
      )
    } catch (error) {
      await engine.updateJob(jobId, { state: 'failed', endedAt: Date.now(), stopReason: 'start-failed' })
      // 派发记账开环必须一起收尾：否则界面看起来还在等派发。
      await engine.closeLoop(loop.id, { reason: 'dispatch:start-failed', by: 'ink' }).catch(() => undefined)
      await engine
        .recordAction({
          action: '启动失败',
          target: `O-${jobId}`,
          result: String(error?.message ?? error),
          refs: [jobId],
        })
        .catch(() => undefined)
      throw error
    } finally {
      if (typeof removeAgentHook === 'function') removeAgentHook()
    }

    if (readOnly) {
      if (!readOnlyInstalled) {
        try { await activation.dispose?.() } catch { /* best effort */ }
        await engine.updateJob(jobId, { state: 'failed', endedAt: Date.now(), stopReason: 'read-only-unavailable' })
        await engine.closeLoop(loop.id, { reason: 'dispatch:read-only-unavailable', by: 'ink' }).catch(() => undefined)
        throw new Error('只读核验未能赶在首条 prompt 前装好子会话工具限制')
      }
    }
    await engine.updateJob(jobId, { childId: String(activation.childId) })
    if (branchId !== null) await engine.attachJobToBranch(branchId, jobId)
    registry.track(scope)
    scope.childEngines.set(String(activation.childId), { engine, draft })
    scope.childProgress.set(String(activation.childId), 0)
    scope.progress.set(String(activation.childId), { lines: [], files: [], lastAt: null })

    // 无进展守夜（SPEC §3.4）：不是「跑太久」，而是「跑着但没动静」。
    // 判据是子会话观测计数有没有新事件（工具结果、回合边界、ink_ask/ink_report 都算），不受父会话闲聊干扰。
    const readObservedSeq = () =>
      hasSessionEventBus ? (scope.childProgress.get(String(activation.childId)) ?? 0) : engine.state.counters.obs
    const stallMs = Number(readConfig(config, 'operatorStallMs') ?? DEFAULTS.operatorStallMs)
    const stallPollMs =
      stallMs < 30_000 ? Math.max(10, Math.floor(stallMs / 3)) : Math.max(30_000, Math.floor(stallMs / 3))
    let lastSeen = readObservedSeq()
    let lastProgressAt = Date.now()
    let stalled = false
    const stallTimer = setInterval(async () => {
      try {
        const now = readObservedSeq()
        const job = engine.state.jobs.get(jobId)
        if (job === undefined || job.state !== 'running') return
        if (now !== lastSeen) {
          lastSeen = now
          lastProgressAt = Date.now()
          return
        }
        const decision = shouldStall({
          job,
          observedSeq: now,
          lastSeen,
          lastProgressAt,
          stallMs,
          now: Date.now(),
        })
        if (!decision || stalled) return
        stalled = true
        await engine.updateJob(jobId, { state: 'stalled', stalledAt: Date.now() })
        const synthetic = engine.state.jobs.get(jobId) ?? { id: jobId, loopId: loop.id, branchId, label: input.goal.slice(0, 40) }
        await engine.deliverNote(
          fallbackPreview(
            synthetic,
            `O-${jobId} 看起来卡住了：${Math.round(stallMs / 60000)} 分钟没有新动静`,
            '要不要继续等，或者换一种做法重开？',
            `最后一次观测在 job ${jobId}；预算：${input.budget}。可用 ink_jobs cancel ${jobId} 停住，它也可能稍后自己返回。`,
          ),
          { blocking: true },
        )
      } catch (error) {
        warn(`无进展守夜失败：${error?.message ?? error}`)
      }
    }, stallPollMs)
    if (typeof stallTimer.unref === 'function') stallTimer.unref()

    // 软预算：只记 overdueAt + 动作笔记，不投递、不改 state。超预算不等于卡住。
    const softTimer = setTimeout(() => {
      const job = engine.state.jobs.get(jobId)
      if (job === undefined || job.state !== 'running') return
      if (scope.running.get(jobId)?.cancelRequested === true) return
      engine
        .updateJob(jobId, { overdueAt: Date.now() })
        .catch((error) => warn(`超预算记账失败：${error?.message ?? error}`))
      engine
        .recordAction({
          action: '超预算',
          target: `O-${jobId}`,
          result: `已过软预算 ${budgetMinutes(softTimeoutMs)} 分钟，仍在跑`,
          refs: [jobId],
        })
        .catch(() => undefined)
    }, softTimeoutMs)
    if (typeof softTimer.unref === 'function') softTimer.unref()

    // 硬预算：过了才升级成终态 + [阻塞] 预览，并明确告诉 Mind 可用 ink_jobs cancel 停住。
    const timer = setTimeout(() => {
      clearInterval(stallTimer)
      // 超时守夜：只投递 [阻塞] 预览，不替 Mind/用户做回滚决定（SPEC §3.4）。
      engine.updateJob(jobId, { state: 'timeout', timeoutAt: Date.now(), endedAt: Date.now(), stopConfirmed: false }).catch(() => undefined)
      const synthetic = engine.state.jobs.get(jobId) ?? { id: jobId, loopId: loop.id, branchId, label: input.goal.slice(0, 40) }
      // 超时是 Ink 视角的终态：任务卡一起收口；若之后仍有产出，走晚到结果审计，不再冒充活跃任务。
      void settleCard(ctx, agent, teamTask, '未完成（超时）')
      engine
        .deliverNote(
          fallbackPreview(
            synthetic,
            `O-${jobId} 超时仍在跑（预算 ${budgetMinutes(hardTimeoutMs)} 分钟）`,
            '要现在停掉它，还是继续等？',
            `可用 ink_jobs cancel ${jobId} 停住；若它之后仍返回，产出会按晚到结果记账（job ${jobId}）。`,
          ),
          { blocking: true },
        )
        .catch((error) => warn(`守夜投递失败：${error?.message ?? error}`))
    }, hardTimeoutMs)
    if (typeof timer.unref === 'function') timer.unref()

    scope.running.set(jobId, { activation, timer, stallTimer, softTimer, engine, agent, cancelRequested: false, cancelReason: null })

    // 把 Operator 作业镜像进宿主原生 ctx.jobs：原生 job_list / job_output / job_kill
    // 与会话面板都能看见并控制它。原生作业只做可见/控制面，结果仍由 Ink 编译后投递。
    let nativeJobId = null
    const nativeJobs = (() => {
      try {
        return ctx.get('jobs')
      } catch {
        return undefined
      }
    })()
    if (typeof nativeJobs?.start === 'function' && typeof nativeJobs?.wait === 'function') {
      let resolveNativeDone
      const nativeDone = new Promise((resolve) => {
        resolveNativeDone = resolve
      })
      let nativeSettled = false
      let nativeCanceled = false
      const settleNative = (status, detail) => {
        if (nativeSettled) return
        nativeSettled = true
        resolveNativeDone({
          status,
          ...(detail === undefined || detail === null ? {} : { detail: String(detail).slice(0, 200) }),
        })
      }
      const ownerId = String(agent.id ?? agent.session?.id ?? engine.sessionId)
      try {
        nativeJobId = nativeJobs.start({
          kind: 'operator',
          label: `O-${jobId} ${String(input.goal ?? '').slice(0, 60)}`,
          owner: ownerId,
          run(handle) {
            scope.nativeHandles.set(String(activation.childId), handle)
            return {
              cancel: (reason) => {
                nativeCanceled = true
                void cancelInScope(scope, jobId, { reason: typeof reason === 'string' ? reason : null })
              },
              done: nativeDone,
            }
          },
        })
      } catch (error) {
        warn(`宿主后台任务注册失败（不影响 Operator 派发）：${String(error?.message ?? error).slice(0, 120)}`)
      }
      if (nativeJobId !== null && nativeJobId !== undefined) {
        // 让原生作业始终保持“被等待”，tool-jobs 就不会再投一条完成通知绕过 Ink。
        // wait 的超时只是保护上限；Operator 通常远小于这个时间。
        try {
          void Promise.resolve(nativeJobs.wait(String(nativeJobId), NATIVE_WAIT_MS, ownerId)).catch(() => undefined)
        } catch {
          // wait 不可用时只失去通知抑制，不影响 Operator 的 Ink 收尾。
        }
        void activation.result.then(
          (result) => {
            const stop = result?.stopReason
            const canceled = nativeCanceled || scope.running.get(jobId)?.cancelRequested === true || stop === 'canceled' || stop === 'aborted'
            settleNative(canceled ? 'killed' : stop === 'completed' ? 'completed' : 'failed', stop)
            scope.nativeHandles.delete(String(activation.childId))
          },
          (error) => {
            settleNative(nativeCanceled ? 'killed' : 'failed', error?.message ?? error)
            scope.nativeHandles.delete(String(activation.childId))
          },
        )
        await engine.updateJob(jobId, { nativeJobId: String(nativeJobId) }).catch(() => undefined)
      }
    }

    // 任务板归中间层（Ink）——这里只是把契约交给它开卡。
    const teamTask = await (async () => {
      try {
        return await openCard(ctx, agent, { jobId, contract: effectiveInput, writeScopes })
      } catch (error) {
        warn(`任务板开卡失败（不影响派发）：${String(error?.message ?? error).slice(0, 120)}`)
        return null
      }
    })()
    if (teamTask !== null) await engine.updateJob(jobId, { teamTaskId: teamTask.id })

    activation.result
      .then(async (result) => {
        clearTimeout(timer)
        clearTimeout(softTimer)
        clearInterval(stallTimer)
        // settle 前先读最新 patch：cancelRequested / timeoutAt 可能来自 updateJob，不在闭包里。
        const entry = scope.running.get(jobId)
        const settledJob = engine.state.jobs.get(jobId)
        const canceled = entry?.cancelRequested === true || settledJob?.cancelRequested === true
        const cancelReason = entry?.cancelReason ?? null
        registry.release(scope, jobId, String(activation.childId))
        if (canceled) {
          // 取消优先于一切终态：不编译、不进草稿，只投一条非阻塞预览说明它真的停住了。
          await engine.updateJob(jobId, { state: 'canceled', endedAt: Date.now(), stopReason: 'canceled', stopConfirmed: true })
          await engine
            .recordAction({
              action: '取消',
              target: `O-${jobId}`,
              result: cancelReason === null ? '按请求停住' : cancelReason,
              refs: [jobId],
            })
            .catch(() => undefined)
          await settleCard(ctx, agent, teamTask, '已取消')
          const note = fallbackPreview(
            { id: jobId, loopId: loop.id, branchId, label: input.goal.slice(0, 40) },
            `O-${jobId} 已停住`,
            '要不要换个方式重开？',
          )
          note.why = 'operator:canceled'
          note.detail = cancelReason === null ? '按请求停止；没有编译结果，也不进草稿。' : `停止原因：${cancelReason}；没有编译结果，也不进草稿。`
          await engine.deliverNote(note)
          return
        }
        const timedOutBefore = settledJob?.state === 'timeout'
        const text = (result?.output ?? [])
          .filter((block) => block?.type === 'text')
          .map((block) => block.text ?? '')
          .join('\n')
          .trim()
        await engine.updateJob(jobId, {
          state: result?.stopReason === 'completed' ? 'done' : 'failed',
          endedAt: Date.now(),
          stopReason: result?.stopReason ?? null,
          stopConfirmed: true,
          // alpha.4 起 diagnostic 专门承载非 completed 的原因；rc.1 同形，落账不影响旧宿主。
          diagnostic: typeof result?.diagnostic === 'string' ? result.diagnostic.slice(0, 4096) : null,
          // 超时之后才回来的产出：留痕，读运行时视图时不再冒充活跃作业。
          ...(timedOutBefore ? { lateAfterTimeout: true } : {}),
        })
        if (timedOutBefore) {
          // 超时问句已进收件箱：结果晚到时显式标 superseded，不静默消失。
          try {
            if (typeof engine.supersedeLoopInbox === 'function') await engine.supersedeLoopInbox(loop.id, 'late-result')
          } catch (error) {
            warn(`晚到结果收尾失败：${error?.message ?? error}`)
          }
          await engine
            .recordAction({
              action: '晚到',
              target: `O-${jobId}`,
              result: String(result?.stopReason ?? 'unknown'),
              refs: [jobId],
            })
            .catch(() => undefined)
        }
        await engine
          .recordAction({
            action: result?.stopReason === 'completed' ? '完成' : '失败',
            target: `O-${jobId}`,
            result: String(result?.stopReason ?? 'unknown'),
            refs: [jobId],
          })
          .catch(() => undefined)
        await settleCard(ctx, agent, teamTask, result?.stopReason === 'completed' ? '完成' : `未完成（${result?.stopReason ?? 'unknown'}）`)
        if (draft) {
          // 草稿态：结果留在草稿区，不打扰用户、不进收件箱（SPEC §4.4）。
          await engine.addDraft({
            title: input.goal.slice(0, 60),
            summary: text.slice(0, 400),
            artifact: `job:${jobId}`,
            conf: 'low',
            source: 'operator',
          })
          await engine.closeLoop(loop.id, { reason: 'draft:settled', by: 'ink' })
          return
        }
        // 分支在任务跑完前已合并/放弃：产出只能进审计，不冒充活跃分支的新结论。
        const liveJob = engine.state.jobs.get(jobId)
        const jobBranch = liveJob?.branchId === undefined || liveJob?.branchId === null
          ? undefined
          : engine.state.branches?.get(liveJob.branchId)
        if (jobBranch !== undefined && jobBranch.status !== 'open' && typeof engine.recordLateBranchResult === 'function') {
          await engine.recordLateBranchResult({
            branchId: jobBranch.id,
            jobId,
            text,
            stopReason: result?.stopReason ?? null,
          })
          return
        }
        const job = engine.state.jobs.get(jobId) ?? {
          id: jobId,
          loopId: loop.id,
          branchId,
          label: input.goal.slice(0, 40),
          contract: {
            goal: effectiveInput.goal,
            deliverables: effectiveInput.deliverables,
            acceptance: effectiveInput.acceptance,
            acceptanceSample: effectiveInput.acceptanceSample,
            boundary: effectiveInput.boundary,
            budget: effectiveInput.budget,
          },
          state: result?.stopReason === 'completed' ? 'done' : 'failed',
          stopReason: result?.stopReason ?? null,
        }
        // 编译只负责解释结果。派发依据的有效性由主机在编译前、写入队列内核对。
        const park = (reason) => parkHandoffReview({ engine, jobId, branchId, loopId: loop.id, text, reason })
        const conflict = handoffConflict(engine.state, job)
        if (conflict) return park(conflict)
        const note = await compileResult({ ctx, engine, job, resultText: text, config, warn })
        const delivered = await engine.deliverNote(note, { fromJob: job })
        if (delivered?.reviewRequired) await park(delivered.reviewRequired)
      })
      .catch(async (error) => {
        clearTimeout(timer)
        clearTimeout(softTimer)
        clearInterval(stallTimer)
        registry.release(scope, jobId, String(activation.childId))
        try {
          await engine.updateJob(jobId, { state: 'failed', endedAt: Date.now(), stopReason: 'settle-threw', stopConfirmed: true })
          await engine
            .recordAction({
              action: '失败',
              target: `O-${jobId}`,
              result: String(error?.message ?? error),
              refs: [jobId],
            })
            .catch(() => undefined)
          const job = engine.state.jobs.get(jobId) ?? {
            id: jobId,
            loopId: loop.id,
            branchId,
            label: input.goal.slice(0, 40),
            contract: {
              goal: effectiveInput.goal,
              deliverables: effectiveInput.deliverables,
              acceptance: effectiveInput.acceptance,
              acceptanceSample: effectiveInput.acceptanceSample,
              boundary: effectiveInput.boundary,
              budget: effectiveInput.budget,
            },
            state: 'failed',
            stopReason: 'settle-threw',
            diagnostic: String(error?.message ?? error).slice(0, 4096),
          }
          await engine.deliverNote(
            fallbackPreview(job, `O-${jobId} 失败：${String(error?.message ?? error).slice(0, 80)}`, '要不要重试？'),
            { blocking: true },
          )
        } catch (inner) {
          warn(`派发失败收尾异常：${inner?.message ?? inner}`)
        }
      })
      .finally(() => {
        // 旧工作占用分支期间，新修订的启动信号可能已经被消费。释放后按现状再检查一次。
        if (branchId === null || typeof engine.onInspection !== 'function') return
        try {
          const waiting = engine.dueInspections().find((entry) => entry.id === branchId)
          if (waiting) engine.onInspection(waiting)
        } catch (error) {
          warn(`复查待核验问题失败：${error?.message ?? error}`)
        }
      })

    return { jobId, loopId: loop.id, childId: String(activation.childId), provider, nativeJobId }
  }

  const list = () => {
    const known = registry.allScopes()
    if (known.length <= 1) return [...(known[0]?.running.keys() ?? [])]
    return known.flatMap((scope) => {
      const label = scope.sessionId !== '' ? scope.sessionId : String(scope.engine?.sessionId ?? 'session')
      return [...scope.running.keys()].map((jobId) => `${label}:${jobId}`)
    })
  }

  const engineForChild = (sessionId, { reporting = false } = {}) => {
    const id = String(sessionId)
    const matches = registry.childScopes(id)
    if (matches.length > 1) {
      throw new Error(`子会话 ${id} 同时登记在多个 Ink 运行时，拒绝猜测所属会话`)
    }
    const scope = matches[0]
    if (scope === undefined) return undefined
    if (scope.childProgress.has(id)) {
      scope.childProgress.set(id, (scope.childProgress.get(id) ?? 0) + 1)
    }
    const child = scope.childEngines.get(id)
    if (reporting && child?.draft) throw new Error('草稿结果只交回草稿区')
    return child?.engine
  }

  /** 作业运行时视图（限定在某个 Engine 的作用域内）：不在跑就是 null。 */
  const inspectInScope = (scope, jobId) => {
    const id = String(jobId ?? '')
    const entry = scope.running.get(id)
    if (entry === undefined) return null
    const childId = String(entry.activation?.childId ?? '')
    const tracked = scope.progress.get(childId)
    const lines = Array.isArray(tracked?.lines) ? tracked.lines : []
    const files = Array.isArray(tracked?.files) ? tracked.files : []
    return {
      jobId: id,
      childId,
      lastActivityAt: tracked?.lastAt ?? null,
      lastLogLine: lines.length === 0 ? null : lines[lines.length - 1],
      lastFile: files.length === 0 ? null : files[files.length - 1],
      tail: [...lines],
    }
  }

  /** 尾部输出（限定在某个 Engine 的作用域内）：默认最近 20 行，环形缓冲最多 40 行。 */
  const tailInScope = (scope, jobId, n = 20) => {
    const entry = scope.running.get(String(jobId ?? ''))
    if (entry === undefined) return []
    const tracked = scope.progress.get(String(entry.activation?.childId ?? ''))
    const lines = Array.isArray(tracked?.lines) ? tracked.lines : []
    const count = Math.max(0, Math.floor(Number(n) || 20))
    if (count === 0) return []
    return lines.slice(-count)
  }

  /**
   * 停住一个在跑的作业（限定在某个 Engine 的作用域内）：
   * 清定时器 → 标 cancelRequested → 释放子会话。
   * 终态由 activation.result 的 settle 统一收尾（canceled 分支优先，不编译）。
   */
  const cancelInScope = async (scope, jobId, { reason = null } = {}) => {
    const id = String(jobId ?? '')
    const entry = scope.running.get(id)
    if (entry === undefined) return { jobId: id, canceled: false, reason: 'not-running' }
    if (entry.cancelRequested === true) return { jobId: id, canceled: false, reason: 'already-canceled' }
    // 宿主没有 dispose 契约时不要假装停住：告诉调用方不支持，任务继续按自己的路径收尾。
    if (typeof entry.activation?.dispose !== 'function') {
      return { jobId: id, canceled: false, reason: 'host-unsupported' }
    }
    entry.cancelRequested = true
    entry.cancelReason = reason === null || reason === undefined ? null : String(reason).slice(0, 120)
    clearTimeout(entry.softTimer)
    clearTimeout(entry.timer)
    clearInterval(entry.stallTimer)
    await entry.engine.updateJob(id, { cancelRequested: true, cancelReason: entry.cancelReason })
    let disposed = false
    try {
      await entry.activation.dispose()
      disposed = true
    } catch (error) {
      warn(`取消作业时停止子会话失败：${error?.message ?? error}`)
    }
    return { jobId: id, canceled: true, disposed, stoppedAt: Date.now(), reason: entry.cancelReason }
  }

  /**
   * 纠偏（限定在某个 Engine 的作用域内）：把一句新要求送回仍然活着的 Operator 子会话
   * （复用宿主 sendMessage）。apply='next_step'（默认）只排队，等子会话下一个步骤边界
   * 自己读；apply='immediate' 再把消息放进 parked 收件箱后打断当前轮。
   * 已结束的作业不会被唤醒。
   */
  const steerInScope = async (scope, jobId, message, { apply = 'next_step' } = {}) => {
    const id = String(jobId ?? '').trim()
    const text = String(message ?? '').trim()
    if (id === '') throw new Error('纠偏需要 jobId')
    if (text === '') throw new Error('纠偏需要一句话说明要改什么')
    const mode = apply === 'immediate' ? 'immediate' : 'next_step'
    const engine = scope.engine
    const job = engine?.state?.jobs?.get?.(id)
    if (job === undefined) throw new Error(`没有这个作业：${id}`)
    if (!STEERABLE_JOB_STATES.includes(String(job.state))) {
      throw new Error(`作业 ${id} 已经结束（${job.state}），不能再纠偏`)
    }
    if (job.childId === null || job.childId === undefined || String(job.childId).trim() === '') {
      throw new Error(`作业 ${id} 还没有子会话，无法纠偏`)
    }
    const service = subagents()
    if (service === undefined || typeof service.sendMessage !== 'function') {
      throw new Error('宿主不支持纠偏：没有可用的 subagents.sendMessage')
    }
    // immediate 需要 interrupt 才能让消息立刻生效；缺了就先别发半截，保持可解释。
    if (mode === 'immediate' && typeof service.interrupt !== 'function') {
      throw new Error('宿主不支持纠偏：没有可用的 subagents.interrupt')
    }
    const sender = scope.running.get(id)?.agent ?? (() => {
      try {
        return ctx.get('agents')?.get?.(scope.sessionId !== '' ? scope.sessionId : engine.sessionId)
      } catch {
        return undefined
      }
    })()
    if (sender === undefined) throw new Error('宿主不支持纠偏：找不到发起作业的父会话')
    const childId = String(job.childId)
    const messageId = await service.sendMessage(
      sender,
      childId,
      [{ type: 'text', text }],
      { signal: AbortSignal.timeout(10_000) },
    )
    if (mode === 'immediate') {
      // 消息已进 parked 收件箱；打断让取消收敛，下一轮会读到它。
      await service.interrupt(childId, { kind: 'ancestor', agent: sender })
    }
    const at = typeof engine.now === 'function' ? engine.now() : Date.now()
    const recordedId = messageId === null || messageId === undefined ? null : String(messageId)
    await engine.updateJob(id, { lastSteer: { message: text, at, apply: mode, messageId: recordedId } })
    await engine
      .recordAction({
        action: '纠偏',
        target: `O-${id}`,
        result: mode === 'immediate' ? `立即纠偏：${text.slice(0, 100)}` : `下一步纠偏：${text.slice(0, 100)}`,
        refs: [id],
      })
      .catch(() => undefined)
    return { jobId: id, messageId, apply: mode }
  }

  /** 给每个 Engine 绑定专属能力句柄（index 传给 Engine.jobRuntime）；同一 Engine 复用同一份。 */
  const jobRuntimeFor = (engine) => {
    const scope = registry.scopeFor(engine)
    if (scope.runtime !== null) return scope.runtime
    scope.runtime = Object.freeze({
      inspect: (jobId) => inspectInScope(scope, jobId),
      tail: (jobId, lines) => tailInScope(scope, jobId, lines),
      cancel: (jobId, options) => cancelInScope(scope, jobId, options),
      steer: (jobId, message, options) => steerInScope(scope, jobId, message, options),
    })
    return scope.runtime
  }

  // 无作用域旧入口：只在单会话时兼容；多会话时明确拒绝，不扫描账本猜归属。
  const runtime = (jobId) => {
    const scope = registry.unscopedScope(jobId, 'runtime')
    return scope === null ? null : inspectInScope(scope, jobId)
  }

  const tail = (jobId, n = 20) => {
    const scope = registry.unscopedScope(jobId, 'tail')
    return scope === null ? [] : tailInScope(scope, jobId, n)
  }

  const cancel = async (jobId, options = {}) => {
    const scope = registry.unscopedScope(jobId, 'cancel')
    if (scope === null) return { jobId: String(jobId ?? ''), canceled: false, reason: 'not-running' }
    return cancelInScope(scope, jobId, options)
  }

  const steer = async (jobId, message, options = {}) => {
    const id = String(jobId ?? '').trim()
    const text = String(message ?? '').trim()
    if (id === '') throw new Error('纠偏需要 jobId')
    if (text === '') throw new Error('纠偏需要一句话说明要改什么')
    const scope = registry.unscopedScope(id, 'steer')
    if (scope === null) throw new Error(`没有这个作业：${id}`)
    return steerInScope(scope, id, text, options)
  }

  return { start, list, runtime, tail, cancel, steer, engineForChild, jobRuntimeFor }
}
