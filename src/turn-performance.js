// Internal only: the live turn reference must never be serialized in session frames.
export const TURN_CLOCK = Symbol('turnClock');

export function performanceOptions(raw) {
  return {
    metrics: raw?.metrics !== false,
    trialSessions: Array.isArray(raw?.trialSessions)
      ? raw.trialSessions.filter(v => typeof v === 'string' && /^(?:qq:)?(?:group|private):\d+$/.test(v))
      : raw?.trialSessions == null ? null : [],
    archiveMerge: raw?.archiveMerge !== false,
    backgroundArchive: raw?.backgroundArchive === true,
    observeSubmission: raw?.observeSubmission === true,
  };
}

const intervals = {
  intakeToQueueMs: ['receivedAt', 'enqueuedAt'],
  sessionQueueMs: ['enqueuedAt', 'slotRequestedAt'],
  slotWaitMs: ['slotRequestedAt', 'slotAt'],
  backendSelectMs: ['selectAt', 'selectedAt'],
  dispatchPrepMs: ['selectedAt', 'sentAt'],
  submitAckMs: ['sentAt', 'confirmedAt'],
  requestToTextMs: ['sentAt', 'textAt'],
  confirmedToTextMs: ['confirmedAt', 'textAt'],
  textToReadyMs: ['textAt', 'readyAt'],
  requestToReadyMs: ['sentAt', 'readyAt'],
  readyToAckMs: ['readyAt', 'ackAt'],
  transportMs: ['sendAt', 'ackAt'],
  endToEndMs: ['receivedAt', 'ackAt'],
  modelMs: ['sentAt', 'completedAt'],
  releaseLagMs: ['completedAt', 'releasedAt'],
  slotHeldMs: ['slotAt', 'releasedAt'],
};
const counters = ['retryCount', 'mergedWrites', 'archiveWrites', 'archiveFailures',
  'observed', 'timedOut', 'rateLimited', 'sendFailed'];
const dimensions = ['backend', 'model', 'conversation', 'content', 'chat', 'tools', 'active'];

function categories(t) {
  // Reject arbitrary labels (paths, credentials, account numbers, free-form messages).
  const model = /^(?:gemini|claude|gpt|flash|pro|opus|sonnet|model)(?:[_.-][a-z0-9]+)*$/i.test(t.model)
    && t.model.length <= 64 && !/\d{6}/.test(t.model) ? t.model : 'other';
  return {
    backend: ['client-ls', 'agy-cli'].includes(t.backend) ? t.backend : 'unknown',
    model,
    conversation: t.fresh == null ? 'unknown' : t.fresh ? 'first' : 'continued',
    content: ['image', 'text', 'other'].includes(t.content) ? t.content : 'unknown',
    chat: ['private', 'group'].includes(t.chat) ? t.chat : 'unknown',
    tools: t.tools ? 'withTools' : 'withoutTools',
    active: Number.isInteger(t.active) ? String(Math.min(17, t.active)) : 'unknown',
  };
}

export function createPerformanceWindow(limit, percentile) {
  const rows = [];
  let cached;
  const numericKeys = new Set([...Object.values(intervals).flat(), ...counters,
    'retryWaitMs', 'observedLeadMs', 'archiveMs']);
  function record(t, status) {
    if (!t || t.recorded) return;
    t.recorded = true;
    // Some annotations and the slot release finish after the mux sees turn/end.
    // Keep a numeric projection only, with no reference from the window back to the live job.
    const values = {};
    t.refreshStats = () => {
      for (const key of numericKeys) {
        const value = t[key];
        if (Number.isFinite(value) || typeof value === 'boolean') values[key] = Number(value);
      }
      cached = null;
    };
    t.refreshStats();
    rows.push({ t: values, status, labels: categories(t) });
    if (rows.length > limit) rows.shift();
  }

  function summarize(samples) {
    const counts = { acknowledged: 0, cancelled: 0, silent: 0, failed: 0, missingReceipt: 0 };
    for (const name of counters) counts[name] = 0;
    const series = {};
    const add = (name, value) => {
      if (Number.isFinite(value) && value >= 0) (series[name] ??= []).push(value);
    };
    for (const { t, status } of samples) {
      counts[status]++;
      for (const name of counters) counts[name] += Number(t[name]) || 0;
      for (const [name, [start, end]] of Object.entries(intervals)) {
        if (t[start] > 0 && t[end] >= t[start]) add(name, t[end] - t[start]);
      }
      add('retryWaitMs', t.retryWaitMs);
      add('observedLeadMs', t.observedLeadMs);
      add('archiveMs', t.archiveMs);
    }
    const stages = {};
    for (const [name, values] of Object.entries(series)) {
      stages[name] = { n: values.length, p50: percentile(values, 50), p95: percentile(values, 95) };
    }
    return { n: samples.length, counts, stages };
  }

  function snapshot() {
    if (cached) return cached;
    const groups = {};
    for (const name of dimensions) {
      const split = new Map();
      for (const row of rows) {
        const key = row.labels[name];
        if (!split.has(key)) split.set(key, []);
        split.get(key).push(row);
      }
      groups[name] = Object.fromEntries([...split].map(([key, group]) => [key, summarize(group)]));
    }
    cached = { limit, ...summarize(rows), groups };
    return cached;
  }
  return { record, snapshot };
}
