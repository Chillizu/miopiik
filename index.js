/**
 * miopiik-dsh — MiOpIIk（Mind · Ink · Operator）的 DSH host 半边。
 *
 * Batch 2：Ink 的确定性核心。
 *  - 观测日志：把会话事件机械筛成 append-only 记录（用户真人提示 + 助手最终消息 + 回合边界 + 折叠）；
 *  - 账本：note / 事实卡 / 开环 / 收件箱 / 草稿 / 简报的落盘与回放（JSONL，见 host/store.js 顶部说明）；
 *  - 老化与投递：按天轴把开环推进到休眠，休眠时投递一条带指针的预览；
 *  - L3：每轮装配时把活跃开环 + 收件箱待读放进 Mind 的上下文（prompt context，不进聊天记录）；
 *  - 窄工具面：ink_status / ink_loops / ink_facts / ink_inbox。
 *
 * 不变式：本文件没有任何向对话写内容的路径；Ink 不叙事、不回复用户。
 * 子 agent（将来的 Operator）会在 agent/created 时被 restrict 掉这组工具。
 */

import { join } from 'node:path'

import { Engine, INK_TOOL_NAMES } from './host/engine.js'
import { openStore } from './host/store.js'
import { registerPrompt } from './host/prompt.js'
import { createOperator } from './host/operator.js'
import { registerBackstageCommand } from './host/commands.js'
import { DEFAULTS } from './host/config-defaults.js'
import { registerTools } from './host/tools.js'
import { dispatchDueInspections, dispatchDueTrials } from './host/trials.js'
import { createSessionScheduler } from './host/dispatch.js'
import { isRootAgent } from './host/compat.js'

// cordis 读模块的 Config 导出做配置校验（runtime.Config）；DSH settings 服务
// 由此自动识别 4 个 volatile 字段，改 cordis.patch.yml 后免重启热生效。
export { Config } from './host/config-defaults.js'

/** Host 依赖：工具注册是必须的；其余通过 ctx.get 取，缺了也不让插件装不上。 */
export const inject = ['tools']

export function apply(ctx, config) {
  const stateRoot = String(config?.stateRoot ?? DEFAULTS.stateRoot)
  const engines = new Map()
  const idleTimers = new Map()
  const warn = (message) => {
    try {
      ctx.logger?.('miopiik-dsh')?.warn?.(message)
    } catch {
      // 日志不可用时不制造二次故障。
    }
  }
  const dispatchScheduler = createSessionScheduler({ warn: (message) => warn(message) })

  // 意图判定可能由 compileConversation 异步产出；turn/end 之后统一经这里调度，
  // 不等整个 Operator 任务。派发中再来的新方向进入同一会话的待跑位，不会因忙碌被吞掉。
  const scheduleTrialDispatch = (agent, engine, sessionId) => {
    if (agent === undefined || engine === undefined) return
    void dispatchScheduler
      .schedule(sessionId, async () => {
        if (engines.get(sessionId) !== engine || !isRootSession(agent)) return
        await engine.queue
        // 等待账本队列期间可能已释放/重载会话，再次确认仍是同一个引擎。
        if (engines.get(sessionId) !== engine || !isRootSession(agent)) return
        await dispatchDueTrials({ agent, engine, operator })
        await dispatchDueInspections({ agent, engine, operator })
      })
      .catch(() => undefined)
  }

  const cwdOf = (session) => {
    try {
      const dir = ctx.get('workingDirectory')?.get?.(session)
      if (typeof dir === 'string' && dir !== '') return dir
    } catch {
      // 落到 header.cwd。
    }
    return session?.header?.cwd ?? process.cwd()
  }

  const isRootSession = (agent) => {
    let agents
    try {
      agents = ctx.get('agents')
    } catch {
      // 服务未就绪时按顶层会话处理（与旧行为一致）。
    }
    return isRootAgent({ agents, agent })
  }

  const initializing = new Map()

  const observeSessionEvent = (engine, event, agent, sessionId) => {
    engine.observe(event)
    if (event?.type === 'turn/end') scheduleTrialDispatch(agent, engine, sessionId)
  }

  const initAgent = async (agent) => {
    const sessionId = String(agent.session.id)
    try {
      if (!isRootSession(agent)) {
        // Operator 子 agent 拿不到 Ink 的工具面：不是靠提示词，是靠结构。
        try {
          agent.ctx?.tools?.restrict?.({ deny: [...INK_TOOL_NAMES] })
        } catch {
          // 子 agent 没有独立工具的旧版本可以忽略。
        }
        return
      }
      // ink_ask 是 Operator 的通道，Mind 不该看到它。
      try {
        agent.ctx?.tools?.restrict?.({ deny: ['ink_ask', 'ink_report'] })
      } catch {
        // 老版本没有 per-agent 工具面时忽略。
      }
      if (engines.has(sessionId) || initializing.has(sessionId)) return
      const pending = { session: agent.session, events: [] }
      initializing.set(sessionId, pending)
      try {
        // 账本按会话隔离：<工作区>/.dsh/miopiik/sessions/<sessionId>/
        // 只有事实卡在工作区级共享（<工作区>/.dsh/miopiik/shared/）。
        const workspaceRoot = join(cwdOf(agent.session), stateRoot)
        const store = await openStore(join(workspaceRoot, 'sessions', sessionId), sessionId, { workspaceRoot })
        if (initializing.get(sessionId) !== pending) return
        const engine = new Engine({
          store, sessionId, config, ctx, warn, workspace: cwdOf(agent.session),
          modelHint: () => agent.model?.current?.(),
          jobRuntime: null,
        })
        // 每个 Engine 独占一份作业运行时句柄：inspect/tail/cancel/steer 都只认本会话的作业。
        engine.jobRuntime = operator.jobRuntimeFor(engine)
        engines.set(sessionId, engine)
        // Ink 明确判 try 后（compile 异步完成）再触发一次；宿主会复核证据与防过期。
        engine.onTrialVerdict = () => scheduleTrialDispatch(agent, engine, sessionId)
        engine.onInspection = () => scheduleTrialDispatch(agent, engine, sessionId)
        // 账本打开期间宿主可能已开始第一轮。按原顺序接回回合边界和用户消息。
        for (const event of pending.events) observeSessionEvent(engine, event, agent, sessionId)
        // 空闲检查：只有显式打开旧开关 proactiveIdle 才自动提议；默认只把空闲作为 L3 参考信号。
        const idleTimer = setInterval(() => {
          void engine.checkIdle().catch(() => undefined)
        }, 60_000)
        if (typeof idleTimer.unref === 'function') idleTimer.unref()
        idleTimers.set(sessionId, idleTimer)
        // 跨天断点检测（SPEC §5.2）：启动时补一次，L3 当天会提醒承认断点。
        void engine.detectGap().catch(() => undefined)
      } finally {
        if (initializing.get(sessionId) === pending) initializing.delete(sessionId)
      }
    } catch (error) {
      warn(`无法为会话 ${sessionId} 打开 Ink 账本：${error?.message ?? error}`)
    }
  }

  ctx.on('agent/created', ({ agent }) => {
    void initAgent(agent)
  })

  // 插件热重载（profile bundle 开关）后，已存在的 agent 不会重新触发 agent/created。
  // 启动时扫一次存量，再延迟兜底一次，避免运行中的会话没有 Ink 运行时。
  const sweep = () => {
    try {
      for (const agent of ctx.get('agents')?.list?.() ?? []) void initAgent(agent)
    } catch {
      // 服务未就绪时交给 agent/created。
    }
  }
  sweep()
  const sweepTimer = setTimeout(sweep, 2000)
  if (typeof sweepTimer.unref === 'function') sweepTimer.unref()

  ctx.on('agent/disposed', ({ agent }) => {
    try {
      const sessionId = String(agent.session.id)
      if (initializing.get(sessionId)?.session === agent.session) initializing.delete(sessionId)
      const idleTimer = idleTimers.get(sessionId)
      if (idleTimer !== undefined) clearInterval(idleTimer)
      idleTimers.delete(sessionId)
      engines.delete(sessionId)
    } catch {
      // 忽略。
    }
  })

  const agentForSession = (sessionId) => {
    try {
      return (ctx.get('agents')?.list?.() ?? []).find((agent) => String(agent?.session?.id) === sessionId)
    } catch {
      return undefined
    }
  }

  // DSH 在持久化 user/message 之前刷新本步的 runtime-context。
  ctx.on('agent/pre-step', ({ agent, messages }, next) => {
    engines.get(String(agent?.session?.id))?.previewTopic(messages)
    return next()
  })

  ctx.on('session/event', (session, event) => {
    const sessionId = String(session.id)
    const engine = engines.get(sessionId)
    if (engine !== undefined) {
      const agent = event?.type === 'turn/end' ? agentForSession(sessionId) : undefined
      observeSessionEvent(engine, event, agent, sessionId)
      return
    }
    const pending = initializing.get(sessionId)
    if (pending?.session === session) pending.events.push(event)
  })

  // 跨插件服务要走 ctx.inject（直接 ctx.get 在没声明依赖时拿不到）。
  const services = { compaction: null, subagentModelSelection: null }
  ctx.inject(['compaction'], (scope) => {
    services.compaction = scope.compaction ?? null
  })
  ctx.inject(['subagentModelSelection'], (scope) => {
    services.subagentModelSelection = scope.subagentModelSelection ?? null
  })

  const operator = createOperator({ ctx, engines, config, warn, services })

  // 客户端数据面：session projection（Host 计算，wire 到浏览器；不经过模型）
  const registerProjection = () => {
    const projections = (() => {
      try {
        return ctx.get('sessionProjections')
      } catch {
        return undefined
      }
    })()
    if (projections === undefined) return
    ctx.effect(() =>
      projections.register({
        key: 'miopiikBackstage',
        stateVersion: 1,
        stateSchema: { parse: (value) => value },
        init: (header) => ({ sessionId: String(header?.id ?? header?.sessionId ?? ''), rev: 0 }),
        apply: (state, event) => {
          const type = event?.type
          if (
            type === 'turn/end' ||
            type === 'tool/result' ||
            type === 'command/done' ||
            type === 'agent/inbox/spliced'
          ) {
            return { ...state, rev: state.rev + 1 }
          }
          return state
        },
        wire: {
          viewSchema: { parse: (value) => value },
          view: (state) => {
            const engine = engines.get(String(state.sessionId))
            const snapshot = engine?.backstageSnapshot?.()
            return snapshot === undefined ? { empty: true } : snapshot
          },
        },
      }),
    )
  }
  registerProjection()
  registerBackstageCommand(ctx, engines)

  registerTools(ctx, engines, operator, services)
  registerPrompt(ctx, engines)
}
