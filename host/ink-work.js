const TERMINAL = new Set(['done', 'failed', 'canceled', 'late']);
const ATTENTION = new Set(['stalled', 'timeout', 'stopping', 'failed', 'unknown']);
const STATES = new Set(['starting', 'running', 'stalled', 'timeout', 'stopping', 'canceled', 'done', 'failed', 'late', 'unknown']);
const clip = (v, n = 200) => {
  if (typeof v !== 'string' && typeof v !== 'number') return '';
  const s = String(v).replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};
const validChildId = (v) => {
  if (typeof v === 'number') return Number.isFinite(v);
  if (typeof v !== 'string') return false;
  const s = v.trim();
  return s !== '' && !/^(?:undefined|null|nan)$/i.test(s);
};
export const deriveStatus = (job) => {
  const state = typeof job.state === 'string' ? job.state.trim().toLowerCase() : '';
  const stopConfirmed = job.stopConfirmed === true;
  const cancelRequested = job.cancelRequested === true;
  if (state === 'done') return job.lateAfterTimeout ? 'late' : 'done';
  if (state === 'failed') return 'failed';
  if (state === 'late') return 'late';
  if (state === 'canceled') return stopConfirmed ? 'canceled' : 'stopping';
  if (cancelRequested && !stopConfirmed) return 'stopping';
  if (state === 'running') return validChildId(job.childId) ? 'running' : 'starting';
  if (state === 'starting') return 'starting';
  return STATES.has(state) ? state : 'unknown';
};
export function projectWork(job) {
  const j = job && typeof job === 'object' ? job : {};
  const contract = j.contract && typeof j.contract === 'object' ? j.contract : {};
  const status = deriveStatus(j);
  const terminal = TERMINAL.has(status);
  const pq = j.pendingQuestion && typeof j.pendingQuestion === 'object' ? j.pendingQuestion : null;
  const answered = !!pq && (pq.answeredAt != null || (pq.answer != null && pq.answer !== ''));
  const delivered = !!pq && Boolean(pq.deliveredAt);
  const question = terminal || answered || delivered || !pq ? '' : clip(pq.question);
  const ls = j.lastSteer && typeof j.lastSteer === 'object' ? j.lastSteer : null;
  const steer = ls ? clip(ls.message) : '';
  const reason = clip(j.cancelReason);
  const overdue = Boolean(j.overdueAt) && !terminal;
  const review = clip(j.reviewRequired?.reason, 120);
  const attention = review !== '' || ATTENTION.has(status) || question !== '' || overdue;
  return {
    id: clip(j.id, 100), label: clip(j.label, 120),
    goal: clip(contract.goal), boundary: clip(contract.boundary),
    status, attention, question, steer, reason, overdue,
    ...(review ? { review } : {}),
  };
}
