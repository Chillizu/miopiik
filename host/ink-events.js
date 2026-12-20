/**
 * Ink 工作台事件索引：从现有账本记录派生只读、有界、可翻页的工作事件。
 * 不写日志、不调度、不改变业务状态；applyRecord 与 appendRecord 走同一派生路径。
 */
const ID = /^[A-Za-z][A-Za-z0-9]*-\d+$/u;
const str = (v) => (typeof v === 'string' ? v.trim() : '');
const num = (v, d = 0) => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : d;
};
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const cut = (s, n = 160) => {
  s = str(s).replace(/\s+/g, ' ');
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};
const present = (v) => v !== null && v !== undefined && v !== '' && v !== 0;
const refsOf = (v) => {
  if (!Array.isArray(v)) return [];
  return v.filter((x) => typeof x === 'string' && ID.test(x.trim())).map((x) => x.trim());
};
const findRef = (refs, p = '') => {
  const a = refsOf(refs);
  return p ? (a.find((x) => x.startsWith(p)) || '') : (a[0] || '');
};
const asRef = (v) => {
  const s = str(v);
  return ID.test(s) ? s : '';
};
const okChild = (v) => {
  if (typeof v !== 'string') return false;
  const s = v.trim();
  return s !== '' && !/^(?:undefined|null|nan)$/i.test(s);
};
const ev = (at, kind, ref, text, jobId = '', branchId = '') => ({
  at: num(at), kind, ref: str(ref), text: cut(text), jobId: str(jobId), branchId: str(branchId),
});

const TRACKED = new Set(['notes', 'branches', 'jobs', 'ink-context']);
const LOG_RANK = { notes: 0, branches: 1, jobs: 2, 'ink-context': 3 };
const MAX_EVENTS = 24;
const LOG_SPAN = 1_000_000_000_000;
const LINE_SPAN = 1000;
const INDEX = new WeakMap();
const stableSeq = (logRank, line, within) => (logRank + 1) * LOG_SPAN + line * LINE_SPAN + within;

function deriveRaw(log, record, prevState = null) {
  if (!record || typeof record !== 'object') return [];
  const at = num(record.at);

  if (record.op === 'late-result' && (log === 'jobs' || log === 'branches')) {
    const branchId = str(record.branchId) || str(record.branch);
    const jobId = str(record.jobId);
    const refs = refsOf(record.refs);
    const ref = findRef(refs) || branchId || jobId;
    // 产出是 Operator 原始报告：只留归档事实，不搬运正文。
    return [ev(at, 'archived', ref, '', jobId, branchId)];
  }

  if (log === 'jobs') {
    if (record.op === 'create' && record.job && typeof record.job === 'object') {
      const j = record.job;
      const id = str(j.id);
      if (id === '') return [];
      const b = str(j.branchId);
      const t = num(j.createdAt, at);
      const c = obj(j.contract);
      const desc = str(c.goal) || str(j.label);
      const out = [ev(t, 'dispatch', id, desc, id, b)];
      if (okChild(j.childId)) out.push(ev(t, 'started', id, desc, id, b));
      return out;
    }
    if (record.op === 'update') {
      const id = str(record.jobId);
      if (id === '') return [];
      const p = obj(record.patch);
      const prev = prevState && typeof prevState.jobs?.get === 'function' ? prevState.jobs.get(id) : undefined;
      const b = str(record.branchId) || str(p.branchId) || str(prev?.branchId);
      const out = [];
      if (p.childId !== undefined && okChild(p.childId) && !okChild(prev?.childId)) {
        out.push(ev(at, 'started', id, '', id, b));
      }
      if (p.cancelRequested === true && prev?.cancelRequested !== true) {
        out.push(ev(at, 'stopRequest', id, str(p.cancelReason), id, b));
      }
      const s = p.state;
      if (s !== undefined && s !== prev?.state) {
        if (s === 'stalled') out.push(ev(at, 'stalled', id, '', id, b));
        else if (s === 'timeout') out.push(ev(at, 'timeout', id, '', id, b));
        else if (s === 'canceled') {
          if (p.stopConfirmed === true) out.push(ev(at, 'canceled', id, '', id, b));
        } else if (s === 'failed') out.push(ev(at, 'failed', id, '', id, b));
        else if (s === 'done') {
          const late = p.lateAfterTimeout === true;
          out.push(ev(at, late ? 'late' : 'done', id, '', id, b));
        } else if (s === 'late') out.push(ev(at, 'late', id, '', id, b));
      } else if (
        p.stopConfirmed === true &&
        prev?.stopConfirmed !== true &&
        (p.state === 'canceled' || (p.state === undefined && prev?.state === 'canceled'))
      ) {
        out.push(ev(at, 'canceled', id, '', id, b));
      }
      const ls = obj(p.lastSteer);
      const msg = str(ls.message);
      if (msg !== '') {
        const key = `${msg}|${num(ls.at)}|${str(ls.messageId)}`;
        const pls = obj(prev?.lastSteer);
        const prevKey = str(pls.message) === '' ? '' : `${str(pls.message)}|${num(pls.at)}|${str(pls.messageId)}`;
        if (key !== prevKey) out.push(ev(at, 'steer', id, msg, id, b));
      }
      const q = obj(p.pendingQuestion);
      if (present(q.deliveredAt) && prev?.pendingQuestion?.deliveredAt !== q.deliveredAt) {
        out.push(ev(at, 'delivered', id, str(q.answer), id, b));
      }
      if (present(p.overdueAt) && prev?.overdueAt !== p.overdueAt) {
        out.push(ev(at, 'overdue', id, '', id, b));
      }
      return out;
    }
    return [];
  }

  if (log === 'branches') {
    if (record.op === 'create' && record.branch && typeof record.branch === 'object') {
      const br = record.branch;
      const id = str(br.id);
      if (id === '') return [];
      const l = str(br.label);
      const s = str(br.summary);
      const text = l && s && l !== s ? `${l}：${s}` : (l || s);
      return [ev(num(br.createdAt, at), 'clue', id, text, '', id)];
    }
    const bid = str(record.branchId);
    const op = record.op;
    if (op === 'inquiry') {
      // 真实记录把研究问题嵌在 record.inquiry 里。
      const q = record.inquiry && typeof record.inquiry === 'object' ? record.inquiry : null;
      if (!q) return [];
      const status = str(q.status);
      if (status !== '' && status !== 'open') return [];
      const refs = refsOf(q.refs);
      const r = findRef(refs) || bid;
      const text = str(q.question);
      if (text === '' && refs.length === 0) return [];
      return [ev(at, 'inquiry', r, text, '', bid)];
    }
    if (op === 'inquiry-judgment') {
      const j = record.judgment && typeof record.judgment === 'object' ? record.judgment : null;
      if (!j) return [];
      const refs = refsOf(j.refs != null ? j.refs : record.refs);
      const r = findRef(refs) || bid;
      if (record.acknowledged === true || j.acknowledged === true) {
        return [ev(at, 'ack', r, '', '', bid)];
      }
      const text = str(j.change) || str(j.evidence);
      return [ev(at, 'judgment', r, text, '', bid)];
    }
    if (op === 'connection') {
      const c = record.connection && typeof record.connection === 'object' ? record.connection : null;
      if (!c) return [];
      const target = str(c.target);
      const reason = str(c.reason);
      const targetRef = asRef(target);
      const r = findRef(c.refs != null ? c.refs : record.refs) || targetRef || bid;
      const text = target && reason ? `${target}：${reason}` : (reason || target);
      return [ev(at, 'link', r, text, '', bid)];
    }
    if (op === 'verdict') {
      const v = record.verdict && typeof record.verdict === 'object' ? record.verdict : null;
      if (!v) return [];
      const refs = refsOf(v.refs != null ? v.refs : record.refs);
      const r = findRef(refs) || bid;
      return [ev(at, 'verdict', r, str(v.reason), '', bid)];
    }
    if (op === 'inspection') {
      const i = record.inspection && typeof record.inspection === 'object' ? record.inspection : null;
      if (!i) return [];
      const refs = refsOf(i.refs != null ? i.refs : record.refs);
      const r = findRef(refs) || bid;
      const text = str(i.reason) || str(i.question);
      return [ev(at, 'action', r, text, '', bid)];
    }
    if (op === 'merge') {
      const refs = refsOf(record.refs);
      const r = findRef(refs) || asRef(record.target) || bid;
      return [ev(at, 'merged', r, '', '', bid)];
    }
    if (op === 'abandon') {
      return [ev(at, 'abandoned', bid, str(record.reason), '', bid)];
    }
    return [];
  }

  if (log === 'notes') {
    if (!record || typeof record !== 'object') return [];
    const why = str(record.why);
    const refs = refsOf(record.refs);
    const jobId = findRef(refs, 'J-') || str(record.jobId);
    const bid = str(record.branch) || str(record.branchId) || findRef(refs, 'B-');
    const idRef = asRef(record.id);
    const ref = findRef(refs, 'U-') || findRef(refs, 'N-') || idRef || jobId || bid || findRef(refs);
    const q = str(record.question);
    const claim = str(record.claim);
    const out = [];
    if (record.kind === 'answer') {
      if (q !== '') out.push(ev(at, 'asked', ref, q, jobId, bid));
      out.push(ev(at, 'answered', ref, claim || q, jobId, bid));
    } else if (record.kind === 'hold' || record.kind === 'ask') {
      out.push(ev(at, 'asked', ref, q || claim, jobId, bid));
    }
    const isReport =
      why === 'compile:operator-result' ||
      why === 'compile:operator-failed' ||
      why === 'compile:no-signal' ||
      why.startsWith('compile:fallback');
    if (isReport) out.push(ev(at, 'report', ref, claim, jobId, bid));
    return out;
  }

  if (log === 'ink-context') {
    if (record.op !== 'entry') return [];
    const e = record.entry;
    if (!e || typeof e !== 'object' || e.kind !== 'action' || typeof e.text !== 'string') return [];
    const segments = e.text.split('｜').map((x) => x.trim());
    const action = segments[0] || '';
    if (action === '') return [];
    const refs = refsOf(e.refs);
    const targetRef = asRef(segments[1]);
    const jobId = findRef(refs, 'J-') || (targetRef.startsWith('J-') ? targetRef : '');
    const bid = findRef(refs, 'B-') || str(e.branchId) || str(e.branch);
    const t = num(record.at, num(e.at));
    const ref = jobId || bid || findRef(refs) || targetRef || '';
    if (action === '问答未回流') return [ev(t, 'undelivered', ref, '', jobId, bid)];
    // 其余动作已由 job/branch/note 的具体事件覆盖；只保留没有专门映射的建设性动作。
    const covered = new Set([
      '问答送达', '派发', '启动失败', '取消', '取消作业', '晚到', '完成', '失败',
      '纠偏', '超预算', '开分支',
    ]);
    if (covered.has(action)) return [];
    return [ev(t, 'action', ref, action, jobId, bid)];
  }

  return [];
}

/** 纯函数：把一条账本记录转成事件描述（不含 seq；不读状态）。 */
export function boardEvents(log, record) {
  return deriveRaw(log, record, null);
}

/** 在 applyRecord 里调用（应用前）：增量派生事件，序号与回放顺序无关地稳定排序。 */
export function indexInkEventRecord(state, log, record) {
  if (!TRACKED.has(log)) return;
  if (!state || typeof state !== 'object') return;
  if (!record || typeof record !== 'object') return;
  let idx = INDEX.get(state);
  if (!idx) {
    idx = { events: [], ord: {}, version: 0, cache: null };
    INDEX.set(state, idx);
  }
  const ord = (idx.ord[log] = (idx.ord[log] || 0) + 1);
  const raw = deriveRaw(log, record, state);
  idx.version += 1;
  const rank = LOG_RANK[log] ?? 9;
  for (let i = 0; i < raw.length; i += 1) {
    idx.events.push({ ...raw[i], seq: stableSeq(rank, ord, i) });
  }
}

function sortedEvents(state) {
  const idx = INDEX.get(state);
  if (!idx) return [];
  if (idx.cache && idx.cache.version === idx.version) return idx.cache.rows;
  const rows = idx.events
    .map((e) => ({
      seq: e.seq, at: e.at, kind: e.kind, ref: e.ref, text: e.text,
      jobId: e.jobId, branchId: e.branchId,
    }))
    .sort((a, b) => (a.at - b.at) || (a.seq - b.seq));
  idx.cache = { version: idx.version, rows };
  return rows;
}

/** 已分配稳定 seq 的事件（内部字段 topicId 供分组/翻页）。 */
export function inkEventTimeline(state) {
  const rows = sortedEvents(state);
  if (rows.length === 0) return [];
  const branches = state && typeof state.branches?.get === 'function' ? state.branches : new Map();
  const jobs = state && typeof state.jobs?.get === 'function' ? state.jobs : new Map();
  const jobTopic = new Map();
  for (const [id, job] of jobs) {
    let topic = '';
    const bid = str(job?.branchId);
    if (bid !== '' && branches.has(bid)) topic = bid;
    if (topic === '') {
      for (const [bid2, branch] of branches) {
        if (Array.isArray(branch?.jobs) && branch.jobs.includes(id)) { topic = bid2; break; }
      }
    }
    if (topic === '') topic = id;
    jobTopic.set(id, topic);
  }
  const out = [];
  for (const e of rows) {
    let topicId = '';
    if (e.jobId !== '') {
      if (jobTopic.has(e.jobId)) topicId = jobTopic.get(e.jobId);
      else if (e.branchId !== '') topicId = e.branchId;
      else topicId = e.jobId;
    } else {
      topicId = e.branchId;
    }
    out.push({ ...e, topicId });
  }
  return out;
}

export function inkPublicEvent(e) {
  return { seq: e.seq, at: e.at, kind: e.kind, ref: e.ref, text: e.text, jobId: e.jobId };
}

/** 作业归属的 topic id：真实分支优先，否则独立 job id。 */
export function jobTopicId(state, jobId) {
  const id = str(jobId);
  if (id === '') return '';
  const branches = state && typeof state.branches?.get === 'function' ? state.branches : new Map();
  const jobs = state && typeof state.jobs?.get === 'function' ? state.jobs : new Map();
  const job = jobs.get(id);
  if (job) {
    const bid = str(job.branchId);
    if (bid !== '' && branches.has(bid)) return bid;
    for (const [bid2, branch] of branches) {
      if (Array.isArray(branch?.jobs) && branch.jobs.includes(id)) return bid2;
    }
    return id;
  }
  for (const [bid, branch] of branches) {
    if (Array.isArray(branch?.jobs) && branch.jobs.includes(id)) return bid;
  }
  return id;
}

/** 翻页：scope=session / 分支 ID / 独立作业 ID；返回更早 24 条（升序）与下一游标。 */
export function inkHistory(state, scope, before = null) {
  const timeline = inkEventTimeline(state);
  const group = scope === 'session' ? timeline : timeline.filter((e) => e.topicId === scope);
  if (before === null || before === undefined) {
    const page = group.length > MAX_EVENTS ? group.slice(-MAX_EVENTS) : group.slice();
    const nextCursor = group.length > page.length && page.length > 0 ? page[0].seq : null;
    return { rows: page.map(inkPublicEvent), nextCursor };
  }
  const cursor = Number(before);
  if (!Number.isSafeInteger(cursor) || cursor <= 0) return { rows: [], nextCursor: null };
  const end = group.findIndex((e) => e.seq === cursor);
  if (end < 0) return { rows: [], nextCursor: null };
  const start = Math.max(0, end - MAX_EVENTS);
  const page = group.slice(start, end);
  const nextCursor = start > 0 && page.length > 0 ? page[0].seq : null;
  return { rows: page.map(inkPublicEvent), nextCursor };
}
