import { loadMonitor } from './load-monitor.js';

// Only a cumulative update can supersede its immediate predecessor.
function supersedes(prev, next) {
  if (prev?.type !== 'session/event' || next?.type !== 'session/event'
    || prev.event?.type !== 'assistant/text_delta' || next.event?.type !== 'assistant/text_delta') return false;
  const a = prev.event.data, b = next.event.data;
  return Number.isSafeInteger(a?.turn) && Number.isSafeInteger(a.step)
    && a.turn === b?.turn && a.step === b.step
    && typeof a.fullText === 'string' && a.fullText.length > 0
    && typeof b.fullText === 'string' && b.fullText.startsWith(a.fullText);
}

export function createMuxQueue(consume, { maxBacklog, onError, monitor = loadMonitor }) {
  const cap = Math.max(16, Math.round(Number(maxBacklog) || 512));
  const lanes = new Map();
  let pending = 0;
  let resume;
  // Keep bounded backpressure for non-replaceable events. Resume below the
  // high watermark without waiting for the slow session to drain completely.
  function waitForCapacity() {
    if (pending < cap * 3) return null;
    monitor.pause();
    return new Promise(resolve => { resume = resolve; });
  }
  async function drain(key, lane) {
    try {
      while (lane.queue.length) {
        const item = lane.queue.shift();
        pending--;
        monitor.change('mux', -1);
        monitor.sample('muxQueueMs', performance.now() - item.at);
        if (resume && pending <= cap * 2) {
          resume();
          resume = null;
        }
        try { await consume(item.envelope); }
        catch (error) { onError(key, error); }
      }
    } finally {
      lanes.delete(key);
      monitor.change('lanes', -1);
    }
  }
  function enqueue(envelope) {
    const frame = envelope?.payload;
    const key = frame?.sessionId ? String(frame.sessionId) : '__global__';
    let lane = lanes.get(key);
    if (!lane) {
      lane = { queue: [], drainPromise: null };
      lanes.set(key, lane);
      monitor.change('lanes', 1);
    }
    if (frame?.sessionId && lane.queue.length >= Math.min(8, cap)
      && supersedes(lane.queue.at(-1).envelope.payload, frame)) {
      lane.queue.at(-1).envelope = envelope;
      monitor.merge();
      return lane;
    }
    lane.queue.push({ envelope, at: performance.now() });
    pending++;
    monitor.change('mux', 1);
    lane.drainPromise ??= drain(key, lane);
    return lane;
  }
  async function flushAll() {
    while (lanes.size) await Promise.allSettled(Array.from(lanes.values(), lane => lane.drainPromise));
  }
  return { enqueue, flushAll, waitForCapacity, getActiveLaneCount: () => lanes.size };
}
