/**
 * 后台慢任务 `worker_threads` 剥离池 (src/slow-worker-pool.js)
 *
 * 将重型 JSON 序列化、记忆防反馈防火墙批量清洗、Bigram 相似度聚簇去重与预洗白摘要提炼
 * 从主进程 WebSocket/HTTP 事件循环剥离到独立 Worker 线程执行，确保高频消息零卡顿。
 */
import { Worker } from 'node:worker_threads';

const WORKER_SCRIPT = `
import { parentPort } from 'node:worker_threads';

const BOT_SPECULATION_RE = /(?:我猜你|本喵猜|本猫猜|瞎猜|八成是|肯定是因|多半在|口胡|傲娇|喵呜~|哼，才不是)/i;

function bigramsOf(str) {
  const s = String(str || '').toLowerCase().replace(/\\s+/g, '');
  const set = new Set();
  if (s.length < 2) {
    if (s) set.add(s);
    return set;
  }
  for (let i = 0; i < s.length - 1; i += 1) {
    set.add(s.slice(i, i + 2));
  }
  return set;
}

function jaccard(a, b) {
  const sa = bigramsOf(a);
  const sb = bigramsOf(b);
  if (!sa.size || !sb.size) return 0;
  let inter = 0;
  for (const x of sa) if (sb.has(x)) inter += 1;
  return inter / (sa.size + sb.size - inter);
}

function filterFirewallEvents(events = []) {
  const out = [];
  let strippedSelfSpeculation = 0;
  let taggedSelfQuestions = 0;
  for (const ev of (Array.isArray(events) ? events : [])) {
    if (!ev || typeof ev !== 'object') continue;
    const isSelf = Boolean(ev.isSelf || ev.is_self === 1);
    const text = String(ev.text || ev.plain || '').trim();
    if (!text) continue;
    if (!isSelf) {
      out.push({ ...ev, isSelf: false, text });
      continue;
    }
    // 防反馈防火墙：剔除 Bot 自身的臆测/傲娇吐槽，仅保留简短提问作上下文对齐且打上只读禁止提炼标签
    if (BOT_SPECULATION_RE.test(text) || (!/[?？]/.test(text) && text.length > 40)) {
      strippedSelfSpeculation += 1;
      continue;
    }
    if (/[?？]/.test(text)) {
      taggedSelfQuestions += 1;
      out.push({
        ...ev,
        isSelf: true,
        firewallReadOnlyContext: true,
        text: '[Bot提问上下文-禁止作为群友既定事实提炼] ' + text.slice(0, 60),
      });
    } else {
      strippedSelfSpeculation += 1;
    }
  }
  return { events: out, strippedSelfSpeculation, taggedSelfQuestions };
}

function clusterDuplicateFacts(facts = [], threshold = 0.78) {
  const sorted = [...(Array.isArray(facts) ? facts : [])];
  const kept = [];
  const mergedPairs = [];
  for (const item of sorted) {
    if (!item || Number(item.no_inject) === 1) {
      kept.push(item);
      continue;
    }
    const dup = kept.find((k) =>
      (k.visibility || 'public') === (item.visibility || 'public')
      && String(k.owner_uid || '').trim() === String(item.owner_uid || '').trim()
      && jaccard(k.content, item.content) >= threshold
    );
    if (dup) {
      mergedPairs.push({ keepId: dup.id, dropId: item.id, hits: Number(item.hits) || 1 });
    } else {
      kept.push(item);
    }
  }
  return { keptCount: kept.length, mergedPairs };
}

parentPort.on('message', (msg) => {
  const { id, op, payload } = msg || {};
  try {
    if (op === 'json_stringify') {
      const text = JSON.stringify(payload.data, null, payload.pretty === false ? 0 : 2) + '\\n';
      parentPort.postMessage({ id, ok: true, result: text });
    } else if (op === 'anti_feedback_sanitize') {
      parentPort.postMessage({ id, ok: true, result: filterFirewallEvents(payload?.events) });
    } else if (op === 'cluster_duplicate_facts') {
      parentPort.postMessage({ id, ok: true, result: clusterDuplicateFacts(payload?.facts, payload?.threshold ?? 0.78) });
    } else {
      parentPort.postMessage({ id, ok: false, error: 'Unknown worker op: ' + String(op) });
    }
  } catch (err) {
    parentPort.postMessage({ id, ok: false, error: err?.message || String(err) });
  }
});
`;

export function createSlowWorkerPool({
  enabled = true,
  taskTimeoutMs = 15_000,
  idleShutdownMs = 120_000,
  log = () => {},
} = {}) {
  let worker = null;
  let closed = false;
  let seq = 0;
  let idleTimer = null;
  const pending = new Map(); // id -> { resolve, reject, timer }

  function touchIdle() {
    if (idleTimer) clearTimeout(idleTimer);
    if (idleShutdownMs > 0) {
      idleTimer = setTimeout(() => {
        if (pending.size === 0 && worker) {
          terminateWorker();
        }
      }, idleShutdownMs);
      idleTimer.unref?.();
    }
  }

  function terminateWorker(reasonErr = null) {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    const w = worker;
    worker = null;
    if (w) {
      try { void w.terminate(); } catch {}
    }
    if (reasonErr) {
      for (const [, entry] of pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(reasonErr);
      }
      pending.clear();
    }
  }

  function syncWorkerRef(w = worker) {
    if (!w) return;
    if (pending.size > 0) {
      w.ref?.();
    } else {
      w.unref?.();
    }
  }

  function ensureWorker() {
    if (worker) return worker;
    const w = new Worker(WORKER_SCRIPT, { eval: true, type: 'module' });
    w.unref?.();
    w.on('message', (msg) => {
      const entry = pending.get(msg?.id);
      if (!entry) return;
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      syncWorkerRef(w);
      touchIdle();
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(new Error(msg.error || 'slow worker error'));
    });
    w.on('error', (err) => {
      log(`[slow-worker] Worker 线程异常: ${err?.message ?? err}`);
      terminateWorker(err);
    });
    w.on('exit', (code) => {
      if (worker === w) {
        terminateWorker(code !== 0 ? new Error(`slow worker exited with code ${code}`) : null);
      }
    });
    worker = w;
    touchIdle();
    return w;
  }

  function runTask(op, payload = {}, timeoutOverrideMs = 0) {
    if (closed || !enabled) {
      return Promise.reject(new Error('slow worker pool disabled or closed'));
    }
    const id = ++seq;
    const w = ensureWorker();
    const budget = Math.max(500, Number(timeoutOverrideMs) || taskTimeoutMs);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        terminateWorker(new Error(`slow worker task "${op}" timed out (${budget}ms)`));
        reject(new Error(`slow worker task "${op}" timed out (${budget}ms)`));
      }, budget);
      pending.set(id, { resolve, reject, timer });
      syncWorkerRef(w);
      w.postMessage({ id, op, payload });
    });
  }

  async function stringifyJsonOffThread(data, { pretty = true } = {}) {
    if (closed || !enabled) {
      return `${JSON.stringify(data, null, pretty ? 2 : 0)}\n`;
    }
    try {
      return await runTask('json_stringify', { data, pretty });
    } catch {
      return `${JSON.stringify(data, null, pretty ? 2 : 0)}\n`;
    }
  }

  async function sanitizeEventsOffThread(events = []) {
    return runTask('anti_feedback_sanitize', { events });
  }

  async function clusterDuplicateFactsOffThread(facts = [], threshold = 0.78) {
    return runTask('cluster_duplicate_facts', { facts, threshold });
  }

  function close() {
    closed = true;
    terminateWorker(new Error('slow worker pool closed'));
  }

  return {
    runTask,
    stringifyJsonOffThread,
    sanitizeEventsOffThread,
    clusterDuplicateFactsOffThread,
    isWorkerAlive: () => Boolean(worker),
    close,
  };
}
