/**
 * Ink 派发调度：按会话串行、排队信号不吞、派发前可复核的纯逻辑小模块。
 * 不依赖 Engine/Operator，便于单独测试；既供 index.js 的宿主调度使用，
 * 也提供 due* 复核共享的作业/修订判定。
 */

const BLOCKING_JOB_STATES = new Set(['starting', 'running', 'stalled', 'paused'])

/** 旧任务仍在运行，或超时后尚未确认停止时，不能与新的派发重叠。 */
export function jobBlocksDispatch(job) {
  if (job === null || typeof job !== 'object') return false
  if (BLOCKING_JOB_STATES.has(job.state)) return true
  if (job.state === 'timeout') return job.stopConfirmed !== true
  return false
}

/** 新 Operator 在 job.handoff.inquiryRevision 记录核验对应的研究修订；旧 job/mock 可能没有。 */
export function inspectionJobRevision(job) {
  const value = job?.handoff?.inquiryRevision
  return Number.isInteger(value) ? value : null
}

/** inspection 是否仍对应当前研究修订（旧式无 inquiryRevision 的核验保持兼容）。 */
export function inspectionMatchesInquiry(branch) {
  const inspection = branch?.inspection
  if (inspection === null || typeof inspection !== 'object') return false
  const inquiry = branch?.inquiry
  if (inquiry === null || inquiry === undefined || typeof inquiry !== 'object') return true
  if (
    Number.isInteger(inspection.inquiryRevision) &&
    Number.isInteger(inquiry.revision) &&
    inspection.inquiryRevision !== inquiry.revision
  ) {
    return false
  }
  return true
}

/** 同题同一 revision 已有核验启动/作业时不重复；旧 completed job 不永久封死新 premise。 */
export function inspectionAlreadyHandled(branch, jobs) {
  const inspection = branch?.inspection
  if (inspection === null || typeof inspection !== 'object') return false
  const inquiry = branch?.inquiry
  const observation = inquiry?.observation ?? null
  const inspectionRevision = Number.isInteger(inspection.inquiryRevision) ? inspection.inquiryRevision : null
  const inquiryRevision = Number.isInteger(inquiry?.revision) ? inquiry.revision : null
  if (observation?.inspectionStarted === true) {
    if (inspectionRevision === null || inquiryRevision === null || inspectionRevision === inquiryRevision) return true
  }
  for (const job of jobs) {
    if (job?.branchId !== branch.id || job?.mode !== 'inspection') continue
    const jobRevision = inspectionJobRevision(job)
    if (inspectionRevision !== null) {
      if (jobRevision === inspectionRevision) return true
      if (
        jobRevision === null &&
        observation?.inspectionJobId !== null &&
        observation?.inspectionJobId !== undefined &&
        String(observation.inspectionJobId) === String(job.id)
      ) {
        return true
      }
      continue
    }
    if (jobRevision === null) {
      // 旧式无修订核验没有修订号；只有在同一研究问题或没有研究问题时才视作同一份。
      if (inquiryRevision === null) return true
      if (
        observation?.inspectionJobId !== null &&
        observation?.inspectionJobId !== undefined &&
        String(observation.inspectionJobId) === String(job.id)
      ) {
        return true
      }
      continue
    }
    if (inquiryRevision !== null && jobRevision === inquiryRevision) return true
  }
  return false
}

/** 分支上是否还有活着的同类/任意作业，防止重叠派发。 */
export function hasBlockingJob(jobs, branchId, { mode = null } = {}) {
  for (const job of jobs) {
    if (job?.branchId !== branchId) continue
    if (mode !== null && job?.mode !== mode) continue
    if (jobBlocksDispatch(job)) return true
  }
  return false
}

/**
 * 同一 Engine 的派发互斥锁：即使有人直接并发调用 dispatchDue*（绕过会话调度器），
 * 也不能同时看到同一份 due 并重复启动。
 */
const engineLocks = new WeakMap()

export function withEngineDispatchLock(engine, task) {
  if (engine === null || typeof engine !== 'object') return Promise.resolve().then(task)
  const previous = engineLocks.get(engine) ?? Promise.resolve()
  const run = previous.then(task, task)
  engineLocks.set(
    engine,
    run.then(
      () => undefined,
      () => undefined,
    ),
  )
  return run
}

/**
 * 按会话串行的派发调度器。
 * - 正在跑任务时又来的信号不会丢：合并成一个待跑信号，当前任务结束后再按最新状态跑一遍。
 * - 同一会话的任务严格串行；不同会话互不阻塞。
 * - 失败只告警一次，不自动循环重试。
 */
export function createSessionScheduler({ warn = null } = {}) {
  const sessions = new Map()

  const report = (error) => {
    if (typeof warn !== 'function') return
    try {
      warn(`试做派发失败：${error?.message ?? error}`)
    } catch {
      // 告警失败不影响后续派发。
    }
  }

  const drain = async (key, state) => {
    while (state.active !== null) {
      const active = state.active
      state.active = null
      let value
      let error
      let failed = false
      try {
        value = await active.task()
      } catch (caught) {
        failed = true
        error = caught
        report(caught)
      }
      for (const waiter of active.waiters) {
        if (failed) waiter.reject(error)
        else waiter.resolve(value)
      }
      if (state.pending !== null) {
        state.active = state.pending
        state.pending = null
      }
    }
    state.running = false
    sessions.delete(key)
    if (typeof state.resolveDone === 'function') state.resolveDone()
  }

  const schedule = (key, task) => {
    let state = sessions.get(key)
    if (state === undefined) {
      state = { running: false, active: null, pending: null, done: null, resolveDone: null }
      sessions.set(key, state)
    }
    return new Promise((resolve, reject) => {
      if (state.running) {
        if (state.pending === null) state.pending = { task, waiters: [] }
        else state.pending.task = task
        state.pending.waiters.push({ resolve, reject })
        return
      }
      state.running = true
      state.active = { task, waiters: [{ resolve, reject }] }
      state.done = new Promise((resolveDone) => {
        state.resolveDone = resolveDone
      })
      void drain(key, state)
    })
  }

  const flush = (key) => {
    const state = sessions.get(key)
    if (state === undefined) return Promise.resolve()
    return state.done ?? Promise.resolve()
  }

  return { schedule, flush }
}
