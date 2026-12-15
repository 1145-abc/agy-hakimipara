// Deterministic retrieval replay. No model calls or persistent user data.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-history-replay-'));
const engine = createSqliteMemoryEngine({ stateDir });
const db = new DatabaseSync(engine.dbPath);
try {
  const scope = 'group:761';
  const now = Date.now();
  const dim = 384;
  const vector = k => Array.from({length:dim}, (_,i) => Number(i===k));
  const insert = db.prepare('INSERT INTO memory_facts(id,scope,content,importance,created_at,updated_at) VALUES(?,?,?,?,?,?)');
  const embed = db.prepare('INSERT INTO memory_embeddings(fact_id,dim,vector_json,updated_at) VALUES (?,?,?,?)');
  db.exec('BEGIN');
  for (let id=1; id<=1000; id++) {
    insert.run(id, id<=20 ? 'group:762' : scope, '历史记录编号'+id, 3, now-id, now-id);
    embed.run(id,dim,JSON.stringify(vector(id<=20 ? id : id>980 ? id-980 : 0)),now);
  }
  db.exec('COMMIT');
  const embedFn = async query => vector(Number(query.match(/[0-9]+/)[0]));
  async function replay(historyBudgetMs) {
    let hits=0;
    const times=[];
    for (let i=1; i<=20; i++) {
      const start=performance.now();
      const facts=await engine.recallAsync({scope,query:'旅行目的地 '+i,limit:5,historyBudgetMs,embedFn});
      times.push(performance.now()-start);
      assert.ok(facts.every(row => row.scope===scope));
      if (facts.some(row=>row.id===980+i)) hits++;
    }
    times.sort((a,b)=>a-b);
    console.log({historyBudgetMs,hits,total:20,p50:times[9].toFixed(2),p95:times[18].toFixed(2)});
    return hits;
  }
  // Warm the query cache for each arm. Report Worker startup separately.
  for (let i=1;i<=20;i++) await engine.recallAsync({scope,query:'旅行目的地 '+i,limit:5,historyBudgetMs:0,embedFn});
  await replay(0);
  const start = performance.now();
  const cold = await engine.recallAsync({scope,query:'旅行目的地 1',limit:5,historyBudgetMs:30,embedFn});
  console.log({coldWorkerMs:(performance.now()-start).toFixed(2),coldHit:cold.some(r=>r.id===981)});
  // Wait for a timed-out initial scan to finish so the reference run starts idle.
  if (!cold.length) await new Promise(resolve=>setTimeout(resolve,150));
  assert.equal(await replay(1000),20);
  await replay(30);
} finally {
  db.close();
  engine.close();
  fs.rmSync(stateDir,{recursive:true,force:true,maxRetries:5});
}
