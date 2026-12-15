// Internal only: the live turn reference must never be serialized in session frames.
export const TURN_CLOCK = Symbol('turnClock');

export function performanceOptions(raw) {
  return {
    metrics: raw?.metrics !== false,
    adaptiveConcurrency: raw?.adaptiveConcurrency !== false,
    costAwareScheduling: raw?.costAwareScheduling !== false,
    reuseTrajectory: raw?.reuseTrajectory !== false,
    trialSessions: Array.isArray(raw?.trialSessions)
      ? raw.trialSessions.filter(v => typeof v === 'string' && /^(?:qq:)?(?:group|private):\d+$/.test(v))
      : raw?.trialSessions == null ? null : [],
    archiveMerge: raw?.archiveMerge !== false,
    backgroundArchive: raw?.backgroundArchive === undefined || raw.backgroundArchive === 'auto'
      ? 'auto' : raw.backgroundArchive === true,
    observeSubmission: raw?.observeSubmission === true,
  };
}

const intervals = {
  intakeMs: ['receivedAt', 'scheduledAt'],
  wakeWaitMs: ['scheduledAt', 'wakeAt'],
  prepareMs: ['wakeAt', 'enqueuedAt'],
  sessionInitMs: ['sessionStartAt', 'sessionReadyAt'],
  inputWaitMs: ['inputsStartedAt', 'inputsReadyAt'],
  promptBuildMs: ['inputsReadyAt', 'promptReadyAt'],
  enqueueMs: ['promptReadyAt', 'enqueuedAt'],
  intakeToQueueMs: ['receivedAt', 'enqueuedAt'],
  lookupMs: ['lookupAt', 'lookupDoneAt'],
  continuationQueueMs: ['continuationAt', 'dequeuedAt'],
  sessionQueueMs: ['enqueuedAt', 'dequeuedAt'],
  standbyWaitMs: ['standbyWaitAt', 'slotRequestedAt'],
  slotWaitMs: ['slotRequestedAt', 'slotAt'],
  backendSelectMs: ['selectAt', 'selectedAt'],
  dispatchPrepMs: ['selectedAt', 'sentAt'],
  submitAckMs: ['sentAt', 'confirmedAt'],
  requestToTextMs: ['sentAt', 'textAt'],
  confirmedToTextMs: ['confirmedAt', 'textAt'],
  textToReadyMs: ['textAt', 'readyAt'],
  textToAckMs: ['textAt', 'ackAt'],
  sendQueueMs: ['readyAt', 'sendAt'],
  requestToReadyMs: ['sentAt', 'readyAt'],
  readyToAckMs: ['readyAt', 'ackAt'],
  transportMs: ['sendAt', 'ackAt'],
  endToEndMs: ['receivedAt', 'ackAt'],
  modelMs: ['sentAt', 'completedAt'],
  releaseLagMs: ['completedAt', 'releasedAt'],
  slotHeldMs: ['slotAt', 'releasedAt'],
};
const counters = ['vectorHits', 'vectorReads', 'recallDeadline', 'imageDeadline', 'embedCacheHit', 'embedJoined', 'embedSkipped', 'prewarmReused',
  'retryCount', 'mergedWrites', 'archiveWrites', 'archiveFailures',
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

const intervalEntries = Object.entries(intervals);
const directDurations = ['recallMs', 'imageMs', 'retryWaitMs', 'observedLeadMs', 'archiveMs'];

// Only compare disjoint parts of the path to the first receipt. Neither
// prewarmed input work nor post-receipt model/archive work is additive here.
const slowThresholdMs = 3000;
function slowSample(t, status) {
  const total = t.ackAt - t.receivedAt;
  if (status !== 'acknowledged' || !Number.isFinite(t.receivedAt) || t.receivedAt <= 0
    || !Number.isFinite(t.ackAt) || total < slowThresholdMs) return null;
  let cursor = t.receivedAt;
  let stage = 'untracked', longest = 0, missing = 0;
  function part(name, start, end) {
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < cursor || end < start || end > t.ackAt) return;
    missing += start - cursor;
    cursor = end;
    if (end - start > longest) {
      stage = name;
      longest = end - start;
    }
  }
  part('intakeMs', t.receivedAt, t.scheduledAt);
  part('wakeWaitMs', t.scheduledAt, t.wakeAt);
  part('prepareMs', t.wakeAt, t.enqueuedAt);
  if (t.continuationAt) {
    part('beforeLookupMs', t.enqueuedAt, t.lookupAt);
    part('lookupMs', t.lookupAt, t.lookupDoneAt);
    part('continuationQueueMs', t.continuationAt, t.dequeuedAt);
  } else part('sessionQueueMs', t.enqueuedAt, t.dequeuedAt);
  part('standbyWaitMs', t.standbyWaitAt, t.slotRequestedAt);
  part('slotWaitMs', t.slotRequestedAt, t.slotAt);
  part('backendSelectMs', t.selectAt, t.selectedAt);
  part('dispatchPrepMs', t.selectedAt, t.sentAt);
  part('requestToTextMs', t.sentAt, t.textAt);
  part('textToReadyMs', t.textAt, t.readyAt);
  part('sendQueueMs', t.readyAt, t.sendAt);
  part('transportMs', t.sendAt, t.ackAt);
  missing += t.ackAt - cursor;
  if (missing > longest) return { total, stage: 'untracked', ms: missing };
  return { total, stage, ms: longest };
}

function rankSlow(rows) {
  const samples = rows.map(r => r.slow).filter(Boolean);
  const groups = new Map();
  for (const { stage, ms } of samples) {
    const group = groups.get(stage) ?? { stage, n: 0, ms: 0 };
    group.n++;
    group.ms += ms;
    groups.set(stage, group);
  }
  return {
    thresholdMs: slowThresholdMs, n: samples.length,
    causes: [...groups.values()].sort((a, b) => b.n - a.n || b.ms - a.ms),
    worst: samples.sort((a, b) => b.total - a.total).slice(0, 5).map(s => ({ ...s })),
  };
}

function cacheBucket(t, status) {
  if (status !== 'acknowledged' || t.fresh !== false || t.continuationAt || t.retryCount
    || ![t.idle, t.receivedAt, t.sentAt, t.textAt, t.ackAt].every(Number.isFinite)
    || t.idle < 0 || !(t.receivedAt > 0 && t.receivedAt <= t.sentAt
      && t.sentAt <= t.textAt && t.textAt <= t.ackAt)) return null;
  const idle = t.idle < 300000 ? 'short' : 'long';
  const hit = !Number.isFinite(t.hitRatio) ? 'unknown' : t.hitRatio === 0 ? 'miss' : 'hit';
  return idle + '_' + hit;
}

// Keep the matched QQ cohort separate from the more inclusive diagnostic history.
const qqFirstReplyStages = {
  inboundMs: ['receivedAt', 'scheduledAt'],
  mergeMs: ['scheduledAt', 'wakeAt'],
  wakeToRequestMs: ['wakeAt', 'sentAt'],
  firstTextMs: ['sentAt', 'textAt'],
  textToReadyMs: ['textAt', 'qqTextReadyAt'],
  sendQueueMs: ['qqTextReadyAt', 'sendAt'],
  oneBotMs: ['sendAt', 'ackAt'],
  totalMs: ['receivedAt', 'ackAt'],
};

function qqFirstReplySample(t, status) {
  if (status !== 'acknowledged' || t.continuationAt || t.retryCount
    || !['agy-cli', 'client-ls'].includes(t.backend)) return null;
  const chain = [t.receivedAt, t.scheduledAt, t.wakeAt, t.sentAt, t.qqTextReadyAt, t.sendAt, t.ackAt];
  if (!chain.every((v, i) => Number.isFinite(v) && v > 0 && (!i || v >= chain[i - 1]))) return null;
  const hasText = Number.isFinite(t.textAt) && t.textAt >= t.sentAt && t.textAt <= t.qqTextReadyAt;
  return Object.fromEntries(Object.entries(qqFirstReplyStages)
    .filter(([, endpoints]) => hasText || !endpoints.includes('textAt'))
    .map(([key, [a, b]]) => [key, t[b] - t[a]]));
}

function summarizeQqFirstReply(rows, percentile) {
  const cohorts = new Map();
  for (const row of rows) {
    if (!row.qqFirstReply) continue;
    const { backend, conversation } = row.labels;
    const key = backend + ':' + conversation;
    if (!cohorts.has(key)) cohorts.set(key, { backend, conversation, n: 0, samples: {} });
    const group = cohorts.get(key);
    group.n++;
    for (const [name, value] of Object.entries(row.qqFirstReply)) (group.samples[name] ??= []).push(value);
  }
  return [...cohorts.values()].map(({ samples, ...group }) => ({
    ...group,
    stages: Object.fromEntries(Object.entries(samples).map(([name, values]) => {
      values.sort((a, b) => a - b);
      return [name, { n: values.length, p50: percentile(values, 50), p95: percentile(values, 95) }];
    })),
  }));
}

export function createPerformanceWindow(limit, percentileOfSorted) {
  const rows = [];
  let cached;
  function record(t, status) {
    if (!t || t.recorded) return;
    t.recorded = true;
    // Derive durations once per turn, including late archive/slot annotations.
    // The retained row contains neither the clock nor any message data.
    const row = { status, labels: categories(t), durations: [], counts: [] };
    t.refreshStats = () => {
      row.slow = slowSample(t, status);
      row.cacheBucket = cacheBucket(t, status);
      row.qqFirstReply = qqFirstReplySample(t, status);
      row.durations.length = 0;
      row.counts.length = 0;
      for (const [name, [start, end]] of intervalEntries) {
        if (name === 'sessionQueueMs' && t.continuationAt) continue;
        if (Number.isFinite(t[start]) && Number.isFinite(t[end]) && t[start] > 0 && t[end] >= t[start]) {
          row.durations.push([name, t[end] - t[start]]);
        }
      }
      for (const key of directDurations) {
        if (Number.isFinite(t[key]) && t[key] >= 0) row.durations.push([key, t[key]]);
      }
      for (const key of counters) {
        if (t[key] === true || (Number.isFinite(t[key]) && t[key])) row.counts.push([key, Number(t[key])]);
      }
      cached = null;
    };
    t.refreshStats();
    rows.push(row);
    if (rows.length > limit) rows.shift();
  }

  function summarize(samples) {
    const counts = { acknowledged: 0, cancelled: 0, silent: 0, failed: 0, missingReceipt: 0 };
    for (const name of counters) counts[name] = 0;
    const series = {};
    for (const row of samples) {
      counts[row.status]++;
      for (const [name, value] of row.counts) counts[name] += value;
      for (const [name, value] of row.durations) (series[name] ??= []).push(value);
    }
    const stages = {};
    for (const [name, values] of Object.entries(series)) {
      values.sort((a, b) => a - b);
      stages[name] = { n: values.length, p50: percentileOfSorted(values, 50), p95: percentileOfSorted(values, 95) };
    }
    return { n: samples.length, counts, stages };
  }

  function snapshot() {
    if (cached) return cached;
    const overall = summarize(rows);
    const groups = {};
    for (const name of dimensions) {
      const split = new Map();
      for (const row of rows) {
        const key = row.labels[name];
        if (!split.has(key)) split.set(key, []);
        split.get(key).push(row);
      }
      groups[name] = Object.fromEntries([...split].map(([key, group]) => [key, group.length === rows.length ? overall : summarize(group)]));
    }
    const buckets = new Map();
    for (const row of rows) {
      if (!row.cacheBucket) continue;
      if (!buckets.has(row.cacheBucket)) buckets.set(row.cacheBucket, []);
      buckets.get(row.cacheBucket).push(row);
    }
    const cacheLatency = {};
    for (const [label, samples] of buckets) {
      const { requestToTextMs, endToEndMs } = summarize(samples).stages;
      cacheLatency[label] = { n: samples.length, requestToTextMs, endToEndMs };
    }
    const ttfbBreakdown = {
      mergeWaitMs: overall.stages.wakeWaitMs || null,
      memoryRecallMs: overall.stages.recallMs || overall.stages.inputWaitMs || null,
      queueWaitMs: overall.stages.slotWaitMs || overall.stages.sessionQueueMs || null,
      modelFirstTokenMs: overall.stages.requestToTextMs || null,
      sendTransportMs: overall.stages.transportMs || null,
      totalTtfbMs: overall.stages.endToEndMs || null,
    };
    cached = {
      limit, ...overall, groups, slow: rankSlow(rows), cacheLatency,
      qqFirstReply: summarizeQqFirstReply(rows, percentileOfSorted),
      ttfbBreakdown,
    };
    return cached;
  }
  return { record, snapshot };
}
