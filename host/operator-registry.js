/**
 * Operator 运行注册表：按 Engine（父会话）隔离在跑作业、子会话映射、进度与原生句柄。
 *
 * 所有运行态都挂在每个 Engine 自己的 scope 上；这里只保留 Engine → scope 与 scope 列表。
 * 不再按 J-1 这类会话内编号做跨会话索引，也不扫描各会话账本猜测作业归属。
 */

export function createOperatorRegistry({ engines = null } = {}) {
  const active = new Set()
  const byEngine = new WeakMap()

  const sessionIdOf = (engine, hint) => {
    if (typeof engine?.sessionId === 'string' && engine.sessionId !== '') return engine.sessionId
    if (engines instanceof Map) {
      for (const [sessionId, candidate] of engines) {
        if (candidate === engine) return String(sessionId)
      }
    }
    return hint === undefined || hint === null ? '' : String(hint)
  }

  const scopeFor = (engine, hint) => {
    if (engine === null || (typeof engine !== 'object' && typeof engine !== 'function')) {
      throw new Error('Operator 运行需要具体的 Ink Engine')
    }
    let scope = byEngine.get(engine)
    if (scope !== undefined) {
      if (scope.sessionId === '' && hint !== undefined && hint !== null && String(hint) !== '') {
        scope.sessionId = String(hint)
      }
      return scope
    }
    scope = {
      engine,
      sessionId: sessionIdOf(engine, hint),
      running: new Map(),
      childEngines: new Map(),
      childProgress: new Map(),
      nativeHandles: new Map(),
      // 子会话最近动静（tail/runtime 的数据源）：lines + files 各一个环形缓冲。
      progress: new Map(),
      runtime: null,
    }
    byEngine.set(engine, scope)
    return scope
  }

  /** 全部已知作用域：显式绑定/派发过的，加上 engines Map 里的现存 Engine。 */
  const allScopes = () => {
    const known = new Set(active)
    if (engines instanceof Map) {
      for (const [sessionId, engine] of engines) {
        if (engine === null || (typeof engine !== 'object' && typeof engine !== 'function')) continue
        known.add(scopeFor(engine, sessionId))
      }
    }
    return [...known]
  }

  /**
   * 无作用域旧入口：只在明确只有一个作用域时放行（保留单会话兼容）。
   * 多个会话时拒绝猜测，不按作业编号扫描别人账本。
   */
  const unscopedScope = (jobId, action) => {
    const known = allScopes()
    if (known.length === 1) return known[0]
    if (known.length === 0) return null
    throw new Error(
      `作业 ${String(jobId ?? '')} 没有指定会话作用域（${action}）：当前有 ${known.length} 个会话，拒绝猜测所属会话；请通过所属 Engine 的运行时句柄操作`,
    )
  }

  /** 子会话 → 唯一所属作用域；重复登记视为不明确，不猜。 */
  const childScopes = (childId) => {
    const id = String(childId ?? '')
    if (id === '') return []
    return [...active].filter((scope) => scope.childEngines.has(id) || scope.childProgress.has(id))
  }

  // 只为尚未收尾的子会话保留父引用。空闲会话由宿主的 engines 决定生命周期。
  const track = (scope) => active.add(scope)
  const release = (scope, jobId, childId) => {
    scope.running.delete(jobId)
    scope.childEngines.delete(childId)
    scope.childProgress.delete(childId)
    scope.progress.delete(childId)
    scope.nativeHandles.delete(childId)
    if (!scope.childEngines.size) active.delete(scope)
  }

  return { scopeFor, allScopes, unscopedScope, childScopes, track, release }
}
