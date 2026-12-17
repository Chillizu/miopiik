/**
 * 研究问题观测的性能脚本（可重复）。
 *
 * 用法：node tools/inquiry-observation-bench.mjs
 * 可选：ITERS=1000 ROUNDS=5 PATCH_ITERS=1000 FLOW_ITERS=300 node tools/inquiry-observation-bench.mjs
 *
 * 测量：
 * 1) 观测对象构造的纯函数开销；
 * 2) 同一条研究问题落账记录，带观测 vs 不带观测的序列化 + 内存回放差与落盘追加写差；
 * 3) 核验启动回填补丁的追加写开销；
 * 4) 完整“问题落账 → 授权/核验启动 → 结果判断”流程单次耗时。
 */
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'

import { openStore, appendRecord, applyRecord } from '../host/store.js'
import { Engine } from '../host/engine.js'
import { judgmentChangesAdvice, makeInquiryObservation } from '../host/inquiry.js'

const ITERS = Number(process.env.ITERS ?? 1000)
const ROUNDS = Number(process.env.ROUNDS ?? 5)
const INMEM_ITERS = Number(process.env.INMEM_ITERS ?? 50000)
const PATCH_ITERS = Number(process.env.PATCH_ITERS ?? 1000)
const FLOW_ITERS = Number(process.env.FLOW_ITERS ?? 300)
const BUILD_ITERS = Number(process.env.BUILD_ITERS ?? 200000)
const T0 = Date.UTC(2026, 11, 1, 10, 0, 0)

const fmtUs = (ms, count) => `${((ms * 1000) / count).toFixed(3)} µs/次`
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
}

async function fixture(name) {
  const dir = await mkdtemp(join(tmpdir(), `miopiik-bench-${name}-`))
  const store = await openStore(dir, 'bench')
  const engine = new Engine({ store, sessionId: 'bench', now: () => T0 })
  return { dir, store, engine }
}

async function buildCost() {
  for (let i = 0; i < 1000; i += 1) {
    makeInquiryObservation({ recordedAt: i, materialsAuthorized: 2, inspectionAuthorized: true })
    judgmentChangesAdvice({ prior: '旧建议', change: '新建议' })
  }
  const start = performance.now()
  for (let i = 0; i < BUILD_ITERS; i += 1) {
    makeInquiryObservation({ recordedAt: i, materialsAuthorized: 2, inspectionAuthorized: true })
  }
  const observationMs = performance.now() - start
  const adviceStart = performance.now()
  for (let i = 0; i < BUILD_ITERS; i += 1) {
    judgmentChangesAdvice({ prior: '旧建议', change: i % 2 === 0 ? '新建议' : '旧建议' })
  }
  const adviceMs = performance.now() - adviceStart
  return {
    observation: fmtUs(observationMs, BUILD_ITERS),
    advice: fmtUs(adviceMs, BUILD_ITERS),
  }
}

function inquiryRecord({ revision, observed }) {
  const record = {
    question: 'SPEC 观测基准问题',
    decisionImpact: '决定是否保留确认门',
    refs: ['U-1'],
    materials: ['SPEC.md'],
    scope: '',
    stopWhen: '',
    status: 'open',
    revision,
    at: T0,
  }
  if (observed) {
    record.observation = makeInquiryObservation({
      recordedAt: T0,
      materialsAuthorized: 1,
      inspectionAuthorized: true,
    })
  }
  return record
}

function branchRecord({ branchId, revision, observed }) {
  return { op: 'inquiry', branchId, inquiry: inquiryRecord({ revision, observed }), at: T0 }
}

async function inMemoryCost() {
  const base = await fixture('mem-base')
  const obs = await fixture('mem-obs')
  try {
    await base.engine.openBranch({ label: '基准', summary: '' })
    await obs.engine.openBranch({ label: '观测', summary: '' })
    const baseId = base.engine.listBranches()[0].id
    const obsId = obs.engine.listBranches()[0].id
    const run = (store, branchId, observed, startRevision) => {
      const start = performance.now()
      for (let i = 0; i < INMEM_ITERS; i += 1) {
        const line = JSON.stringify(branchRecord({ branchId, revision: startRevision + i, observed }))
        applyRecord(store.state, 'branches', JSON.parse(line))
      }
      return performance.now() - start
    }
    // 预热
    run(base.store, baseId, false, 1)
    run(obs.store, obsId, true, 1)
    const baseRuns = []
    const obsRuns = []
    for (let round = 0; round < ROUNDS; round += 1) {
      const baseStart = 10000 + round * INMEM_ITERS * 2
      const obsStart = 10000 + round * INMEM_ITERS * 2
      if (round % 2 === 0) {
        baseRuns.push(run(base.store, baseId, false, baseStart))
        obsRuns.push(run(obs.store, obsId, true, obsStart))
      } else {
        obsRuns.push(run(obs.store, obsId, true, obsStart))
        baseRuns.push(run(base.store, baseId, false, baseStart))
      }
    }
    const baseUs = (median(baseRuns) * 1000) / INMEM_ITERS
    const obsUs = (median(obsRuns) * 1000) / INMEM_ITERS
    const baseBytes = Buffer.byteLength(`${JSON.stringify(branchRecord({ branchId: baseId, revision: 1, observed: false }))}\n`, 'utf8')
    const obsBytes = Buffer.byteLength(`${JSON.stringify(branchRecord({ branchId: obsId, revision: 1, observed: true }))}\n`, 'utf8')
    return {
      baseline: { serializePlusApply: `${baseUs.toFixed(3)} µs/次`, recordBytes: baseBytes },
      observed: { serializePlusApply: `${obsUs.toFixed(3)} µs/次`, recordBytes: obsBytes },
      delta: {
        serializePlusApply: `${(obsUs - baseUs).toFixed(3)} µs/次`,
        recordBytes: obsBytes - baseBytes,
        recordBytesPct: Number((((obsBytes - baseBytes) / baseBytes) * 100).toFixed(2)),
      },
    }
  } finally {
    await rm(base.dir, { recursive: true, force: true })
    await rm(obs.dir, { recursive: true, force: true })
  }
}

async function appendCost() {
  const base = await fixture('disk-base')
  const obs = await fixture('disk-obs')
  try {
    await base.engine.openBranch({ label: '基准', summary: '' })
    await obs.engine.openBranch({ label: '观测', summary: '' })
    const baseId = base.engine.listBranches()[0].id
    const obsId = obs.engine.listBranches()[0].id
    const run = async (ctx, branchId, observed, startRevision) => {
      const start = performance.now()
      for (let i = 0; i < ITERS; i += 1) {
        await appendRecord(ctx.store, 'branches', branchRecord({ branchId, revision: startRevision + i, observed }))
      }
      return performance.now() - start
    }
    await run(base, baseId, false, 1)
    await run(obs, obsId, true, 1)
    const baseRuns = []
    const obsRuns = []
    for (let round = 0; round < ROUNDS; round += 1) {
      const baseStart = 10000 + round * ITERS * 2
      const obsStart = 10000 + round * ITERS * 2
      if (round % 2 === 0) {
        baseRuns.push(await run(base, baseId, false, baseStart))
        obsRuns.push(await run(obs, obsId, true, obsStart))
      } else {
        obsRuns.push(await run(obs, obsId, true, obsStart))
        baseRuns.push(await run(base, baseId, false, baseStart))
      }
    }
    const baseUs = (median(baseRuns) * 1000) / ITERS
    const obsUs = (median(obsRuns) * 1000) / ITERS
    const baseSize = (await stat(join(base.dir, 'branches.jsonl'))).size
    const obsSize = (await stat(join(obs.dir, 'branches.jsonl'))).size
    return {
      baseline: { append: `${baseUs.toFixed(3)} µs/次`, fileBytes: baseSize },
      observed: { append: `${obsUs.toFixed(3)} µs/次`, fileBytes: obsSize },
      delta: { append: `${(obsUs - baseUs).toFixed(3)} µs/次` },
    }
  } finally {
    await rm(base.dir, { recursive: true, force: true })
    await rm(obs.dir, { recursive: true, force: true })
  }
}

async function patchCost() {
  const ctx = await fixture('patch')
  try {
    await ctx.engine.openBranch({ label: '补丁基准', summary: '' })
    const branchId = ctx.engine.listBranches()[0].id
    await ctx.engine.applyInquiry({
      branch: branchId,
      question: '补丁观测问题',
      decisionImpact: '决定是否观测',
      refs: ['U-1'],
    })
    await ctx.engine.markInquiryInspectionStarted(branchId, { jobId: 'J-check', at: T0 + 100 })
    const firstObservation = ctx.engine.branchSlice(branchId).branch.inquiry.observation
    const sampleBytes = Buffer.byteLength(
      `${JSON.stringify({
        op: 'inquiry-observation',
        branchId,
        patch: { inspectionStarted: true, inquiryToInspectionStartMs: 100 },
        at: T0 + 100,
      })}\n`,
      'utf8',
    )
    const runs = []
    for (let round = 0; round < ROUNDS; round += 1) {
      const start = performance.now()
      for (let i = 0; i < PATCH_ITERS; i += 1) {
        await ctx.engine.markInquiryInspectionStarted(branchId, { jobId: `J-${i + 1}`, at: T0 + 101 + i })
      }
      runs.push(performance.now() - start)
    }
    return {
      perCall: fmtUs(median(runs), PATCH_ITERS),
      bytesPerRecord: sampleBytes,
      queryable: firstObservation?.inspectionStarted === true && firstObservation?.inquiryToInspectionStartMs === 100,
    }
  } finally {
    await rm(ctx.dir, { recursive: true, force: true })
  }
}

async function flowCost() {
  const ctx = await fixture('flow')
  try {
    const branch = await ctx.engine.openBranch({ label: '流程基准', summary: '' })
    ctx.engine.observe({
      type: 'user/message',
      data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: '请核验 SPEC.md' }] },
    })
    await ctx.engine.queue
    let clock = T0
    ctx.engine.now = () => clock
    const start = performance.now()
    for (let i = 0; i < FLOW_ITERS; i += 1) {
      clock = T0 + i * 100
      await ctx.engine.applyInquiry({
        branch: branch.id,
        question: 'SPEC 观测基准问题',
        decisionImpact: `决定-${i}`,
        refs: ['U-1'],
        materials: ['SPEC.md'],
      })
      clock += 30
      await ctx.engine.markInquiryInspectionStarted(branch.id, { jobId: `J-${i + 1}` })
      clock += 20
      await ctx.engine.applyInquiryJudgment({
        branch: branch.id,
        prior: '旧建议',
        evidence: `证据-${i}`,
        change: `新建议-${i}`,
        verdict: 'refuted',
        refs: ['U-1'],
      })
    }
    const ms = performance.now() - start
    const slice = ctx.engine.branchSlice(branch.id)
    return {
      perCycle: fmtUs(ms, FLOW_ITERS),
      observation: slice.branch.inquiry.observation,
      adviceChanged: slice.branch.judgment?.observation?.adviceChanged === true,
    }
  } finally {
    await rm(ctx.dir, { recursive: true, force: true })
  }
}

const build = await buildCost()
const inMemory = await inMemoryCost()
const disk = await appendCost()
const patch = await patchCost()
const flow = await flowCost()

console.log(JSON.stringify({
  params: { ITERS, ROUNDS, INMEM_ITERS, PATCH_ITERS, FLOW_ITERS, BUILD_ITERS },
  construction: build,
  inMemoryRecord: inMemory,
  diskAppend: disk,
  startPatch: patch,
  endToEndFlow: flow,
}, null, 2))
