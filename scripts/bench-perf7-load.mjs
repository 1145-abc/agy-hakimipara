// Fixed synthetic workload. Real per-session queues and slot admission, no network or user data.
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { createSlots } from './fixtures/perf7-turn.mjs';
import { computePercentile } from '../src/runtime-metrics.js';

const count = 204;
async function exercise(limit, width, mixed) {
  const slots = createSlots(limit);
  const sessions = Array.from({ length: width }, (_, sessionId) => ({
    sessionId, queue: [], expected: 0, submitted: 0,
  }));
  const rows = [];
  const done = Promise.withResolvers();
  const model = 'flash';
  let peak = 0, peakBackground = 0;
  Object.assign(slots, {
    perf: { metrics: true },
    _sessions: new Map(sessions.map(s => [s.sessionId, s])),
    getCircuitStatus: () => ({ open: false }),
    checkAndRotateIfNeeded: () => ({ rotated: false }),
    log: message => done.reject(new Error(message)),
    async _selectTurnBackend() { await sleep(1); return 'client-ls'; },
    async _runTurnViaClientLs(session, job) {
      assert.equal(session.expected++, job.index);
      peak = Math.max(peak, this._globalRunningSlots);
      peakBackground = Math.max(peakBackground, this._backgroundRunningSlots);
      const t = job.clock;
      const { priority, type } = job;
      t.model = model;
      t.sentAt = Date.now();
      await sleep(type === 'tool' ? 12 : type === 'image' ? 8 : 4);
      t.textAt = Date.now();
      await sleep(2);
      t.ackAt = Date.now();
      rows.push({ priority, type, queue: t.slotAt - t.slotRequestedAt, select: t.selectedAt - t.selectAt,
        first: t.textAt - t.receivedAt, ack: t.ackAt - t.receivedAt });
      if (rows.length === count) done.resolve();
    },
  });

  // A second message from group 0 is interleaved with the other groups in every wave.
  for (let i = 0; i < count; i++) {
    const session = sessions[i % width];
    const priority = ['direct', 'interactive', 'proactive', 'owner', 'background'][i % 5];
    const type = mixed ? ['text', 'image', 'tool'][Math.floor(i / width) % 3] : 'text';
    const now = Date.now();
    session.queue.push({ index: session.submitted++, priority, type, enqueuedAt: now,
      wakeTiming: { receivedAt: now } });
    slots._drainSessionQueue(session.sessionId);
    if ((i + 1) % (width * 2) === 0) {
      while (slots._globalRunningSlots || sessions.some(s => s.running || s.queue.length)) await sleep(1);
    }
  }
  await done.promise;
  await sleep(1);
  assert.equal(slots._globalRunningSlots, 0);
  assert.equal(slots._globalSlotWaiters.length, 0);
  assert.ok(peak <= limit + 1 && peakBackground <= limit - 1);
  const stats = {};
  for (const key of ['queue', 'select', 'first', 'ack']) {
    const values = rows.map(r => r[key]);
    stats[key] = [50, 95].map(p => computePercentile(values, p));
  }
  const low = rows.filter(r => ['background', 'proactive'].includes(r.priority));
  return { model, limit, width, mixed, n: rows.length, ...stats, peak, peakBackground,
    lowMax: Math.max(...low.map(r => r.queue)), timeouts: rows.filter(r => r.ack > 1000).length,
    rateLimited: null }; // No real provider in this replay.
}

for (const width of [1, 3, 6]) {
  for (const mixed of [false, true]) {
    for (const limit of [2, 3]) console.log(JSON.stringify(await exercise(limit, width, mixed)));
  }
}
