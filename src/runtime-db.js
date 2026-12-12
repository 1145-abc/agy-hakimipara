/**
 * 统一 SQLite WAL 运行时数据库 (src/runtime-db.js)
 *
 * 解决单进程热路径散装大 JSON 频繁同步覆写与缺少结构化账单/持久化双通道任务队列的问题：
 * 1. `kv_session_states`：按会话 Key 增量持久化 `socialV2` 状态，单群消息更新只需 O(1) 行级 UPSERT；
 * 2. `token_daily_rollups`：按日 (`YYYY-MM-DD`) + 按群/私聊 (`session_key`) + 按模型自动聚合 Token 消耗与预估账单；
 * 3. `task_queue`：持久化 `fast` / `slow` 双通道后台任务队列（崩溃可恢复、指数退避重试、优先级出队）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function toBeijingDateStr(ts = Date.now()) {
  const ms = (Number(ts) || Date.now()) + 8 * 3600_000;
  return new Date(ms).toISOString().slice(0, 10);
}

export function createRuntimeDb({
  stateDir = '',
  dbPath = '',
  log = () => {},
} = {}) {
  const resolvedPath = dbPath
    ? path.resolve(String(dbPath))
    : (stateDir ? path.join(path.resolve(String(stateDir)), 'runtime.db') : ':memory:');

  if (resolvedPath !== ':memory:') {
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  }

  const db = new DatabaseSync(resolvedPath);
  let closed = false;

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 3000;
    PRAGMA temp_store = MEMORY;

    CREATE TABLE IF NOT EXISTS kv_session_states (
      session_key TEXT PRIMARY KEY,
      state_json TEXT NOT NULL,
      unread_count INTEGER NOT NULL DEFAULT 0,
      last_incoming_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS runtime_meta (
      meta_key TEXT PRIMARY KEY,
      meta_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS token_daily_rollups (
      day TEXT NOT NULL,
      session_key TEXT NOT NULL,
      model TEXT NOT NULL,
      turns INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      reasoning_tokens INTEGER NOT NULL DEFAULT 0,
      estimated_cost REAL NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (day, session_key, model)
    );
    CREATE INDEX IF NOT EXISTS idx_token_rollups_day ON token_daily_rollups(day DESC);
    CREATE INDEX IF NOT EXISTS idx_token_rollups_session ON token_daily_rollups(session_key, day DESC);

    CREATE TABLE IF NOT EXISTS task_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lane TEXT NOT NULL DEFAULT 'slow', -- 'fast' | 'slow'
      task_type TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT '',
      dedupe_key TEXT NOT NULL DEFAULT '',
      payload_json TEXT NOT NULL DEFAULT '{}',
      priority INTEGER NOT NULL DEFAULT 50,
      status TEXT NOT NULL DEFAULT 'pending', -- 'pending' | 'running' | 'completed' | 'failed'
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      next_run_at INTEGER NOT NULL DEFAULT 0,
      last_error TEXT NOT NULL DEFAULT '',
      result_json TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_task_queue_poll ON task_queue(lane, status, next_run_at ASC, priority DESC, id ASC);
    CREATE INDEX IF NOT EXISTS idx_task_queue_dedupe ON task_queue(dedupe_key, status);
  `);

  const stmtUpsertSession = db.prepare(`
    INSERT INTO kv_session_states(session_key, state_json, unread_count, last_incoming_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(session_key) DO UPDATE SET
      state_json = excluded.state_json,
      unread_count = excluded.unread_count,
      last_incoming_at = excluded.last_incoming_at,
      updated_at = excluded.updated_at
  `);

  const stmtUpsertTokenRollup = db.prepare(`
    INSERT INTO token_daily_rollups(
      day, session_key, model, turns, input_tokens, cache_read_tokens, cache_write_tokens,
      output_tokens, reasoning_tokens, estimated_cost, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(day, session_key, model) DO UPDATE SET
      turns = token_daily_rollups.turns + excluded.turns,
      input_tokens = token_daily_rollups.input_tokens + excluded.input_tokens,
      cache_read_tokens = token_daily_rollups.cache_read_tokens + excluded.cache_read_tokens,
      cache_write_tokens = token_daily_rollups.cache_write_tokens + excluded.cache_write_tokens,
      output_tokens = token_daily_rollups.output_tokens + excluded.output_tokens,
      reasoning_tokens = token_daily_rollups.reasoning_tokens + excluded.reasoning_tokens,
      estimated_cost = ROUND(token_daily_rollups.estimated_cost + excluded.estimated_cost, 6),
      updated_at = excluded.updated_at
  `);

  function upsertSessionState(sessionKey, stateObj, nowMs = Date.now()) {
    if (closed) return false;
    const key = String(sessionKey || '').trim();
    if (!key || !stateObj || typeof stateObj !== 'object') return false;
    const unreadCount = Array.isArray(stateObj.unread) ? stateObj.unread.length : 0;
    const lastIn = Number(stateObj.lastIncomingAt) || 0;
    stmtUpsertSession.run(key, JSON.stringify(stateObj), unreadCount, lastIn, nowMs);
    return true;
  }

  function upsertSessionStatesBatch(conversationsObj = {}, meta = null, nowMs = Date.now(), { pruneMissing = true } = {}) {
    if (closed) return 0;
    let count = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      const entries = Object.entries(conversationsObj || {});
      for (const [key, st] of entries) {
        if (upsertSessionState(key, st, nowMs)) count += 1;
      }
      if (pruneMissing) {
        if (entries.length === 0) {
          db.exec('DELETE FROM kv_session_states;');
        } else {
          const keepSet = new Set(entries.map(([k]) => String(k || '').trim()).filter(Boolean));
          const existingRows = db.prepare(`SELECT session_key FROM kv_session_states`).all();
          const stmtDel = db.prepare(`DELETE FROM kv_session_states WHERE session_key = ?`);
          for (const row of existingRows) {
            if (!keepSet.has(row.session_key)) {
              stmtDel.run(row.session_key);
            }
          }
        }
      }
      if (meta && typeof meta === 'object') {
        db.prepare(`
          INSERT INTO runtime_meta(meta_key, meta_json, updated_at)
          VALUES ('social_v2_meta', ?, ?)
          ON CONFLICT(meta_key) DO UPDATE SET meta_json = excluded.meta_json, updated_at = excluded.updated_at
        `).run(JSON.stringify(meta), nowMs);
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      log(`[runtime-db] 批量同步会话状态失败: ${err?.message ?? err}`);
      return 0;
    }
    return count;
  }

  function getSessionState(sessionKey) {
    if (closed) return null;
    const row = db.prepare(`SELECT state_json FROM kv_session_states WHERE session_key = ?`).get(String(sessionKey || '').trim());
    if (!row?.state_json) return null;
    try { return JSON.parse(row.state_json); } catch { return null; }
  }

  function loadAllSessionStates() {
    if (closed) return { meta: null, conversations: {}, count: 0, updatedAt: 0 };
    const conversations = {};
    let maxUpdatedAt = 0;
    let validCount = 0;
    const rows = db.prepare(`SELECT session_key, state_json, updated_at FROM kv_session_states`).all();
    for (const r of rows) {
      try {
        conversations[r.session_key] = JSON.parse(r.state_json);
        validCount += 1;
        const ts = Number(r.updated_at) || 0;
        if (ts > maxUpdatedAt) maxUpdatedAt = ts;
      } catch {}
    }
    let meta = null;
    const metaRow = db.prepare(`SELECT meta_json, updated_at FROM runtime_meta WHERE meta_key = 'social_v2_meta'`).get();
    if (metaRow?.meta_json) {
      try {
        meta = JSON.parse(metaRow.meta_json);
        const ts = Number(metaRow.updated_at) || 0;
        if (ts > maxUpdatedAt) maxUpdatedAt = ts;
      } catch {}
    }
    return { meta, conversations, count: validCount, updatedAt: maxUpdatedAt };
  }

  function deleteSessionState(sessionKey) {
    if (closed) return false;
    const res = db.prepare(`DELETE FROM kv_session_states WHERE session_key = ?`).run(String(sessionKey || '').trim());
    return (Number(res.changes) || 0) > 0;
  }

  function clearAllSessionStates() {
    if (closed) return;
    db.exec(`DELETE FROM kv_session_states; DELETE FROM runtime_meta WHERE meta_key = 'social_v2_meta';`);
  }

  function recordTokenTurn({
    sessionKey = 'unknown',
    model = 'unknown',
    turns = 1,
    inputTokens = 0,
    cacheReadTokens = 0,
    cacheWriteTokens = 0,
    outputTokens = 0,
    reasoningTokens = 0,
    estimatedCost = 0,
    at = Date.now(),
  } = {}) {
    if (closed) return false;
    const day = toBeijingDateStr(at);
    const key = String(sessionKey || 'unknown').trim() || 'unknown';
    const mod = String(model || 'unknown').trim() || 'unknown';
    stmtUpsertTokenRollup.run(
      day,
      key,
      mod,
      Math.max(0, Math.round(Number(turns) || 0)),
      Math.max(0, Math.round(Number(inputTokens) || 0)),
      Math.max(0, Math.round(Number(cacheReadTokens) || 0)),
      Math.max(0, Math.round(Number(cacheWriteTokens) || 0)),
      Math.max(0, Math.round(Number(outputTokens) || 0)),
      Math.max(0, Math.round(Number(reasoningTokens) || 0)),
      Math.max(0, Number(estimatedCost) || 0),
      Number(at) || Date.now(),
    );
    return true;
  }

  function queryDailyBill({ days = 14, sessionKey = '' } = {}) {
    if (closed) return { days: [], bySession: [], totals: {} };
    const safeDays = Math.min(365, Math.max(1, Math.round(Number(days) || 14)));
    const cutoffMs = Date.now() - (safeDays - 1) * 86_400_000;
    const minDay = toBeijingDateStr(cutoffMs);
    const filterKey = String(sessionKey || '').trim();

    const byDay = filterKey
      ? db.prepare(`
          SELECT day,
                 SUM(turns) AS turns,
                 SUM(input_tokens) AS inputTokens,
                 SUM(cache_read_tokens) AS cacheReadTokens,
                 SUM(cache_write_tokens) AS cacheWriteTokens,
                 SUM(output_tokens) AS outputTokens,
                 SUM(reasoning_tokens) AS reasoningTokens,
                 ROUND(SUM(estimated_cost), 6) AS estimatedCost
          FROM token_daily_rollups
          WHERE day >= ? AND session_key = ?
          GROUP BY day
          ORDER BY day DESC
        `).all(minDay, filterKey)
      : db.prepare(`
          SELECT day,
                 SUM(turns) AS turns,
                 SUM(input_tokens) AS inputTokens,
                 SUM(cache_read_tokens) AS cacheReadTokens,
                 SUM(cache_write_tokens) AS cacheWriteTokens,
                 SUM(output_tokens) AS outputTokens,
                 SUM(reasoning_tokens) AS reasoningTokens,
                 ROUND(SUM(estimated_cost), 6) AS estimatedCost
          FROM token_daily_rollups
          WHERE day >= ?
          GROUP BY day
          ORDER BY day DESC
        `).all(minDay);

    const bySession = db.prepare(`
      SELECT session_key AS sessionKey,
             SUM(turns) AS turns,
             SUM(input_tokens) AS inputTokens,
             SUM(cache_read_tokens) AS cacheReadTokens,
             SUM(output_tokens) AS outputTokens,
             SUM(reasoning_tokens) AS reasoningTokens,
             ROUND(SUM(estimated_cost), 6) AS estimatedCost
      FROM token_daily_rollups
      WHERE day >= ?
      GROUP BY session_key
      ORDER BY (SUM(input_tokens) + SUM(cache_read_tokens) + SUM(output_tokens)) DESC
      LIMIT 100
    `).all(minDay);

    let totalTurns = 0;
    let totalInput = 0;
    let totalCacheRead = 0;
    let totalOutput = 0;
    let totalCost = 0;
    for (const r of byDay) {
      totalTurns += Number(r.turns) || 0;
      totalInput += Number(r.inputTokens) || 0;
      totalCacheRead += Number(r.cacheReadTokens) || 0;
      totalOutput += Number(r.outputTokens) || 0;
      totalCost += Number(r.estimatedCost) || 0;
    }
    const cacheHitRate = (totalInput + totalCacheRead) > 0
      ? Math.round((totalCacheRead / (totalInput + totalCacheRead)) * 1000) / 10
      : 0;

    return {
      minDay,
      days: byDay,
      bySession,
      totals: {
        turns: totalTurns,
        inputTokens: totalInput,
        cacheReadTokens: totalCacheRead,
        outputTokens: totalOutput,
        cacheHitRatePct: cacheHitRate,
        estimatedCost: Math.round(totalCost * 1e6) / 1e6,
      },
    };
  }

  function resetTokenRollups() {
    if (closed) return;
    db.exec(`DELETE FROM token_daily_rollups;`);
  }

  function enqueueTask({
    lane = 'slow',
    taskType,
    scope = '',
    dedupeKey = '',
    payload = {},
    priority = 50,
    maxAttempts = 3,
    delayMs = 0,
    nowMs = Date.now(),
  } = {}) {
    if (closed) return { ok: false, error: 'closed' };
    const cleanLane = lane === 'fast' ? 'fast' : 'slow';
    const cleanType = String(taskType || '').trim();
    if (!cleanType) return { ok: false, error: 'taskType is required' };
    const cleanDedupe = String(dedupeKey || '').trim();

    if (cleanDedupe) {
      const existing = db.prepare(`
        SELECT id, status FROM task_queue
        WHERE dedupe_key = ? AND status IN ('pending', 'running')
        LIMIT 1
      `).get(cleanDedupe);
      if (existing?.id) {
        return { ok: true, id: Number(existing.id), deduplicated: true };
      }
    }

    const nextRunAt = nowMs + Math.max(0, Math.round(Number(delayMs) || 0));
    const res = db.prepare(`
      INSERT INTO task_queue(
        lane, task_type, scope, dedupe_key, payload_json, priority, status,
        attempts, max_attempts, next_run_at, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?)
    `).run(
      cleanLane,
      cleanType,
      String(scope || '').trim(),
      cleanDedupe,
      JSON.stringify(payload ?? {}),
      Math.round(Number(priority) || 50),
      Math.max(1, Math.min(10, Math.round(Number(maxAttempts) || 3))),
      nextRunAt,
      nowMs,
      nowMs,
    );
    return { ok: true, id: Number(res.lastInsertRowid), deduplicated: false };
  }

  function claimNextTask({ lane = 'slow', nowMs = Date.now() } = {}) {
    if (closed) return null;
    const cleanLane = lane === 'fast' ? 'fast' : 'slow';
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare(`
        SELECT * FROM task_queue
        WHERE lane = ? AND status = 'pending' AND next_run_at <= ?
        ORDER BY priority DESC, next_run_at ASC, id ASC
        LIMIT 1
      `).get(cleanLane, nowMs);
      if (!row) {
        db.exec('COMMIT');
        return null;
      }
      const attempts = (Number(row.attempts) || 0) + 1;
      db.prepare(`
        UPDATE task_queue SET status = 'running', attempts = ?, updated_at = ?
        WHERE id = ?
      `).run(attempts, nowMs, row.id);
      db.exec('COMMIT');
      let payload = {};
      try { payload = JSON.parse(row.payload_json || '{}'); } catch {}
      return {
        id: Number(row.id),
        lane: row.lane,
        taskType: row.task_type,
        scope: row.scope,
        dedupeKey: row.dedupe_key,
        payload,
        priority: Number(row.priority) || 50,
        attempts,
        maxAttempts: Number(row.max_attempts) || 3,
      };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  function completeTask(id, result = null, nowMs = Date.now()) {
    if (closed) return false;
    const res = db.prepare(`
      UPDATE task_queue
      SET status = 'completed', result_json = ?, last_error = '', updated_at = ?
      WHERE id = ?
    `).run(result !== null && result !== undefined ? JSON.stringify(result) : '', nowMs, Number(id));
    return (Number(res.changes) || 0) > 0;
  }

  function failTask(id, errorMsg = '', { backoffBaseMs = 2000, nowMs = Date.now() } = {}) {
    if (closed) return { requeued: false, dead: false };
    const row = db.prepare(`SELECT attempts, max_attempts FROM task_queue WHERE id = ?`).get(Number(id));
    if (!row) return { requeued: false, dead: false };
    const attempts = Number(row.attempts) || 1;
    const maxAttempts = Number(row.max_attempts) || 3;
    const cleanErr = String(errorMsg || 'task failed').slice(0, 500);
    if (attempts < maxAttempts) {
      const nextRun = nowMs + Math.min(300_000, backoffBaseMs * (2 ** Math.max(0, attempts - 1)));
      db.prepare(`
        UPDATE task_queue
        SET status = 'pending', next_run_at = ?, last_error = ?, updated_at = ?
        WHERE id = ?
      `).run(nextRun, cleanErr, nowMs, Number(id));
      return { requeued: true, dead: false, nextRunAt: nextRun };
    }
    db.prepare(`
      UPDATE task_queue
      SET status = 'failed', last_error = ?, updated_at = ?
      WHERE id = ?
    `).run(cleanErr, nowMs, Number(id));
    return { requeued: false, dead: true };
  }

  function recoverStaleRunningTasks({ staleAfterMs = 120_000, nowMs = Date.now() } = {}) {
    if (closed) return 0;
    const cutoff = nowMs - Math.max(1000, Number(staleAfterMs) || 120_000);
    const res = db.prepare(`
      UPDATE task_queue
      SET status = 'pending', next_run_at = ?, updated_at = ?
      WHERE status = 'running' AND updated_at < ?
    `).run(nowMs, nowMs, cutoff);
    return Number(res.changes) || 0;
  }

  function getQueueStats() {
    if (closed) return { fast: {}, slow: {}, journalMode: 'closed' };
    const rows = db.prepare(`
      SELECT lane, status, COUNT(*) AS cnt
      FROM task_queue
      GROUP BY lane, status
    `).all();
    const out = {
      fast: { pending: 0, running: 0, completed: 0, failed: 0 },
      slow: { pending: 0, running: 0, completed: 0, failed: 0 },
    };
    for (const r of rows) {
      const bucket = out[r.lane] || (out[r.lane] = {});
      bucket[r.status] = Number(r.cnt) || 0;
    }
    const jm = db.prepare(`PRAGMA journal_mode`).get();
    const sessCnt = db.prepare(`SELECT COUNT(*) AS cnt FROM kv_session_states`).get();
    return {
      ...out,
      sessionRows: Number(sessCnt?.cnt) || 0,
      journalMode: String(jm?.journal_mode || '').toLowerCase(),
      dbPath: resolvedPath,
    };
  }

  function close() {
    if (closed) return;
    closed = true;
    try { db.close(); } catch {}
  }

  return {
    dbPath: resolvedPath,
    upsertSessionState,
    upsertSessionStatesBatch,
    getSessionState,
    loadAllSessionStates,
    deleteSessionState,
    clearAllSessionStates,
    recordTokenTurn,
    queryDailyBill,
    resetTokenRollups,
    enqueueTask,
    claimNextTask,
    completeTask,
    failTask,
    recoverStaleRunningTasks,
    getQueueStats,
    getRawDb: () => (closed ? null : db),
    close,
  };
}
