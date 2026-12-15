import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync(workerData, { readOnly: true });
db.exec('PRAGMA busy_timeout=10');
parentPort.on('message', ({ sql, args, vector, deadline, limit }) => {
  const best = [];
  try {
    for (const row of db.prepare(sql).iterate(...args)) {
      if (Date.now() >= deadline) break;
      let v;
      try { v = JSON.parse(row.vector_json); } catch { continue; }
      if (!Array.isArray(v) || v.length !== vector.length) continue;
      let dot = 0, norm = 0;
      for (let i = 0; i < v.length; i++) {
        dot += v[i] * vector[i];
        norm += v[i] * v[i];
      }
      const score = dot / Math.sqrt(norm);
      if (!Number.isFinite(score) || score <= .05 || (best.length === limit && score <= best.at(-1).score)) continue;
      best.push({ id: row.id, score, stamp: row.stamp });
      best.sort((a,b) => b.score-a.score);
      if (best.length > limit) best.pop();
    }
    parentPort.postMessage(Date.now() >= deadline ? null : best);
  } catch { parentPort.postMessage(null); }
});
