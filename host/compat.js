/**
 * DSH 版本差异的兼容层（0.2.x ⇄ 0.3.x）。
 *
 * DSH 0.3.0-rc 系列调整了几处本插件依赖的宿主服务面：
 *  - AgentRegistry 去掉 roots()：顶层 agent 改由 Session 的 delegationDepth 判断；
 *  - SubagentRuntime 去掉 list()：provider 改为 getProvider(name) 逐个探测；
 *  - SubagentActivationSpec 去掉 request 包装：parent/prompt/agentOptions 平铺到顶层；
 *  - 子智能体模型白名单服务去掉 current()：改为 allowedRoutes()（关闭时返回 undefined）；
 *  - TeamService 去掉 tryMembership()：改为 isEnabled(caller)。
 *
 * 这里一律做能力探测，不读宿主版本号：同一份代码在 0.2.x 与 0.3.x 上都能装，
 * 缺能力时退回旧用法或安全降级，而不是让插件装不上。
 */

/** 内置子智能体 provider 的候选名，按常见程度排列（0.2.x 用 list() 枚举，0.3.x 只好逐个探测）。 */
export const SUBAGENT_PROVIDER_CANDIDATES = Object.freeze(['subagent', 'spawn', 'fork'])

/**
 * 判断一个 live agent 是否是顶层会话（不是 Operator 子 agent）。
 *
 * 0.2.x 用 AgentRegistry.roots()；0.3.x 移除后看 Session header 的 delegationDepth：
 * 子 agent 创建时深度为父 +1，顶层会话（含用户自己派生/分支出来的会话）为 0 或缺失。
 * @param {{ agents?: unknown, agent?: unknown }} input - 宿主 agents 服务与待判断的 agent。
 * @returns {boolean} true 表示按顶层会话处理（Ink 可用）。
 */
export function isRootAgent({ agents, agent } = {}) {
  try {
    if (agents !== undefined && agents !== null && typeof agents.roots === 'function') {
      const roots = agents.roots() ?? []
      if (roots.length === 0) return true
      return roots.some((root) => String(root?.session?.id) === String(agent?.session?.id))
    }
  } catch {
    // roots() 抛错时走深度判断。
  }
  return isTopLevelSession(agent)
}

/**
 * 只按 Session header 判断顶层会话（0.3.x 的判据）。
 * @param {unknown} agent - 待判断的 live agent。
 * @returns {boolean} 深度缺失或 ≤ 0 视为顶层。
 */
export function isTopLevelSession(agent) {
  const depth = agent?.session?.header?.delegationDepth
  return typeof depth !== 'number' || depth <= 0
}

/**
 * 解析可用的子智能体 provider 名。
 * @param {unknown} service - ctx.get('subagents') 的返回值。
 * @param {unknown} configured - 配置里显式指定的 provider 名。
 * @returns {string|undefined} provider 名；没有可用服务时 undefined。
 */
export function subagentProviderName(service, configured) {
  if (typeof configured === 'string' && configured !== '') return configured
  if (service === undefined || service === null) return undefined
  // 0.2.x：list() 直接给出注册顺序，保持原来的选择语义（subagent 优先，否则第一个）。
  try {
    if (typeof service.list === 'function') {
      const names = service.list()
      if (Array.isArray(names) && names.length > 0) return names.includes('subagent') ? 'subagent' : names[0]
    }
  } catch {
    // list() 不可用时退回探测。
  }
  // 0.3.x：没有枚举入口，按候选名逐个 getProvider()。
  if (typeof service.getProvider === 'function') {
    for (const name of SUBAGENT_PROVIDER_CANDIDATES) {
      try {
        if (service.getProvider(name) !== undefined) return name
      } catch {
        // 单个候选探测失败不影响其它候选。
      }
    }
  }
  return undefined
}

/**
 * 组装 startActivation 的入参，兼容 0.3.x 的扁平契约。
 *
 * - 0.2.x：`{ provider, label, childId?, request: { parent, prompt, agentOptions? }, signal, delivery }`
 * - 0.3.x：`{ provider, label, childId?, parent, prompt, agentOptions?, signal, delivery }`
 * @param {unknown} service - ctx.get('subagents') 的返回值。
 * @param {object} spec - 与版本无关的字段。
 * @returns {object} 交给 startActivation 的对象。
 */
export function activationSpec(service, { provider, label, childId, parent, prompt, agentOptions, signal, delivery = 'caller' } = {}) {
  const base = { provider, label, signal, delivery }
  if (childId !== undefined) base.childId = childId
  const request = { parent, prompt }
  if (agentOptions !== undefined && agentOptions !== null) request.agentOptions = agentOptions
  const legacy = typeof service?.list === 'function' || typeof service?.getProvider !== 'function'
  return legacy ? { ...base, request } : { ...base, ...request }
}

/**
 * 读子智能体模型白名单的当前值。
 * @param {unknown} service - subagentModelSelection 服务（0.2.x 或 0.3.x）。
 * @returns {{ enabled: boolean, allowedModels: Array<{provider: string, model: string}> }|null}
 *   服务缺席时 null；服务存在但读取失败时抛错（与宿主自己的委派检查一致，宁可拒绝也不放行）。
 */
export function readSubagentModelSelection(service) {
  if (service === undefined || service === null) return null
  // 0.3.x：allowedRoutes() 关闭时返回 undefined，开启时返回路由；配置非法会抛错。
  if (typeof service.allowedRoutes === 'function') {
    const routes = service.allowedRoutes()
    return {
      enabled: Array.isArray(routes),
      allowedModels: Array.isArray(routes) ? routes : [],
    }
  }
  // 0.2.x：current() 给出 { enabled, allowedModels }。
  if (typeof service.current === 'function') {
    const current = service.current()
    if (current === undefined || current === null) return null
    return {
      enabled: current.enabled === true,
      allowedModels: Array.isArray(current.allowedModels) ? current.allowedModels : [],
    }
  }
  return null
}

/**
 * 判断当前会话是否在任务板里（有会籍才开卡，没会籍静默跳过）。
 * @param {unknown} teams - ctx.get('agentTeams') 的返回值。
 * @param {unknown} agent - 发起会话的 agent。
 * @returns {boolean} true 表示可以读写共享任务板。
 */
export function teamBoardEnabled(teams, agent) {
  if (teams === undefined || teams === null) return false
  try {
    // 0.3.x：isEnabled(caller)。
    if (typeof teams.isEnabled === 'function') return teams.isEnabled(agent) === true
    // 0.2.x：tryMembership(agent) 返回会籍或 undefined。
    if (typeof teams.tryMembership === 'function') return teams.tryMembership(agent) !== undefined
  } catch {
    return false
  }
  return false
}
