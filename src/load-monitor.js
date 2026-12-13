import { monitorEventLoopDelay } from 'node:perf_hooks';
import { randomBytes, createHmac } from 'node:crypto';

// Process-local sampling. Never retain message bodies, account IDs or session keys.
export function createLoadMonitor(cap = 600) {
  const salt = randomBytes(16);
  const live = { slots: 0, heavy: 0, intake: 0, mux: 0, lanes: 0 };
  const peak = { ...live };
  const samples = new Map();
  const turns = [];
  let merged = 0, pauses = 0, promotions = 0, histogram, resetAt;
  let trajectoryReads = 0, trajectoryHits = 0;
  let enabled = true;
  function enable(on = true) {
    enabled = on;
    if (!enabled) return;
    if (histogram) return;
    histogram = monitorEventLoopDelay({ resolution: 20 });
    histogram.enable();
    resetAt = Date.now();
  }
  function change(name, diff) {
    if (!enabled) return;
    live[name] += diff;
    peak[name] = Math.max(peak[name], live[name]);
  }
  function sample(name, value) {
    if (!enabled) return;
    if (!Number.isFinite(value) || value < 0) return;
    if (!samples.has(name)) samples.set(name, []);
    const list = samples.get(name);
    list.push(value);
    if (list.length > cap) list.shift();
  }
  function summary(values) {
    if (!values.length) return null;
    const sorted = values.slice().sort((a, b) => a - b);
    const pct = p => Math.round(sorted[Math.ceil(sorted.length * p) - 1] * 100) / 100;
    return { n: sorted.length, p50: pct(.5), p95: pct(.95) };
  }
  function record(key, clock) {
    if (!enabled) return;
    const total = clock.ackAt - clock.receivedAt;
    if (!key || !Number.isFinite(total) || total < 0 || !(clock.receivedAt > 0)) return;
    const label = (/^(?:[^:]+:)?group:/.test(key) ? '群 ' : '会话 ')
      + createHmac('sha256', salt).update(String(key)).digest('hex').slice(0, 6);
    const wait = clock.slotAt - clock.slotRequestedAt;
    const model = clock.textAt - clock.sentAt;
    turns.push({ label, total, wait, model });
    if (turns.length > cap) turns.shift();
  }
  function snapshot() {
    if (!enabled) return null;
    const groups = new Map();
    for (const row of turns) {
      if (!groups.has(row.label)) groups.set(row.label, []);
      groups.get(row.label).push(row);
    }
    const top = Array.from(groups, ([label, rows]) => {
      const stats = name => summary(rows.map(row => row[name]).filter(x => Number.isFinite(x) && x >= 0));
      return { label, total: stats('total'), wait: stats('wait'), model: stats('model') };
    }).sort((a, b) => b.total.p95 - a.total.p95).slice(0, 6);
    const loop = histogram?.count ? Math.max(0, Math.round((histogram.percentile(95) / 1e6 - 20) * 10) / 10) : null;
    if (histogram && Date.now() - resetAt >= 60000) {
      histogram.reset();
      resetAt = Date.now();
    }
    return { live: { ...live }, peak: { ...peak }, merged, pauses, promotions, loop, cap, top,
      trajectoryReads, trajectoryHits,
      stages: Object.fromEntries(Array.from(samples, ([k, values]) => [k, summary(values)])) };
  }
  function trajectory(reused) {
    if (!enabled) return;
    trajectoryReads++;
    if (reused) trajectoryHits++;
  }
  return { enable, change, sample, record, snapshot, trajectory, promote: () => promotions++, merge: () => merged++, pause: () => pauses++ };
}

export const loadMonitor = createLoadMonitor();
