/**
 * 猫猫自述事实 (SelfFacts)、约定提醒 (Promises)、纪念日 (SpecialDays)、词图共现 (WordGraph)、
 * 休眠旧事唤醒 (DormantFact) 与 L0 历史检索分页子系统 (src/memory/self-promises-and-history.js)
 */
import {
  computeJaccardSimilarity,
  isShortTermStateFact,
  rankByBm25,
  selectHybridMemories,
  tokenizeMultilingual,
} from '../bm25-search.js';
import {
  extractPromisesFromText,
  extractSelfFactsFromReply,
  getOppositeSelfCategory,
  scoreDormantCandidate,
} from '../cat-memory-v20.js';
import {
  computeNextSpecialDayOccurrence,
  describeSpecialDayCountdown,
} from '../lunar-days.js';
import { SENSITIVE_RE } from '../sensitive.js';
import { WordGraph } from '../word-graph.js';
import {
  buildCjkFtsTerms,
  jaccardBigram,
  sanitizeDisplayName,
} from './text-and-member-heuristics.js';

export function createSelfPromisesAndHistoryMethods({
  db,
  isClosed = () => false,
  getRoleText = null,
  wordGraphCache = new Map(),
  isPrivateMemoryScope,
  buildOwnerInteropPlan,
}) {
  function recordSelfFactsFromReply(replyText = '', { scope = 'global', roleText = '', nowMs = Date.now() } = {}) {
    if (isClosed()) return { ok: false, added: 0, updated: 0, items: [] };
    const sc = String(scope || 'global').trim() || 'global';
    const effRole = roleText || (typeof getRoleText === 'function' ? String(getRoleText(sc) || '') : '');
    const extracted = extractSelfFactsFromReply(replyText, { roleText: effRole });
    if (!extracted.length) return { ok: true, added: 0, updated: 0, items: [] };
    const ts = Number(nowMs) || Date.now();
    let added = 0;
    let updated = 0;
    const savedItems = [];
    for (const item of extracted) {
      let wasValue = '';
      const oppCat = getOppositeSelfCategory(item.category);
      if (oppCat) {
        const oppRow = db.prepareCached(`
          SELECT id, category, value, statement FROM cat_self_facts
          WHERE scope = ? AND category = ? AND subject_key = ?
        `).get(sc, oppCat, item.subjectKey);
        if (oppRow) {
          wasValue = oppRow.statement || `${oppCat === 'like' ? '喜欢' : '讨厌'}${oppRow.value}`;
          db.prepareCached('DELETE FROM cat_self_facts WHERE id = ?').run(oppRow.id);
        }
      }
      const curRow = db.prepareCached(`
        SELECT id, value, statement, was_value FROM cat_self_facts
        WHERE scope = ? AND category = ? AND subject_key = ?
      `).get(sc, item.category, item.subjectKey);
      if (curRow) {
        const nextWas = (item.singleValued && curRow.value !== item.value)
          ? (curRow.statement || curRow.value)
          : (wasValue || curRow.was_value || '');
        db.prepareCached(`
          UPDATE cat_self_facts
          SET value = ?, statement = ?, was_value = ?, hits = hits + 1, updated_at = ?
          WHERE id = ?
        `).run(item.value, item.statement, nextWas, ts, curRow.id);
        updated += 1;
        savedItems.push({ id: curRow.id, ...item, wasValue: nextWas });
      } else {
        const ins = db.prepareCached(`
          INSERT INTO cat_self_facts(scope, category, subject_key, value, statement, was_value, hits, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
        `).run(sc, item.category, item.subjectKey, item.value, item.statement, wasValue, ts, ts);
        added += 1;
        savedItems.push({ id: Number(ins.lastInsertRowid), ...item, wasValue });
      }
    }
    try {
      const cnt = Number(db.prepareCached('SELECT COUNT(*) AS c FROM cat_self_facts WHERE scope = ?').get(sc)?.c) || 0;
      if (cnt > 60) {
        db.prepareCached('DELETE FROM cat_self_facts WHERE scope = ? AND id NOT IN (SELECT id FROM cat_self_facts WHERE scope = ? ORDER BY hits DESC, updated_at DESC LIMIT 60)').run(sc, sc);
      }
    } catch {}
    return { ok: true, added, updated, items: savedItems };
  }

  function listSelfFacts({ scope = 'global', category = '', limit = 30 } = {}) {
    if (isClosed()) return [];
    const sc = String(scope || 'global').trim() || 'global';
    const scopes = sc === 'global' ? ['global'] : [...new Set([...expandQqCompatibleScopes(sc), 'global'])];
    const holders = scopes.map(() => '?').join(', ');
    const lim = Math.min(80, Math.max(1, Math.round(Number(limit) || 30)));
    const cat = String(category || '').trim();
    if (cat) {
      return db.prepareCached(`
        SELECT * FROM cat_self_facts
        WHERE scope IN (${holders}) AND category = ?
        ORDER BY hits DESC, updated_at DESC LIMIT ?
      `).all(...scopes, cat, lim);
    }
    return db.prepareCached(`
      SELECT * FROM cat_self_facts
      WHERE scope IN (${holders})
      ORDER BY hits DESC, updated_at DESC LIMIT ?
    `).all(...scopes, lim);
  }

  function deleteSelfFact(id) {
    if (isClosed()) return false;
    const numId = Number(id);
    if (!Number.isSafeInteger(numId) || numId <= 0) return false;
    return db.prepareCached('DELETE FROM cat_self_facts WHERE id = ?').run(numId).changes > 0;
  }

  function addPromise({
    scope = 'global',
    ownerUid = '',
    actor = 'owner',
    content = '',
    sourceQuote = '',
    dueAt = 0,
    nowMs = Date.now(),
  } = {}) {
    if (isClosed()) return { ok: false, reason: 'isClosed()' };
    const cleanContent = String(content ?? '').trim().slice(0, 140);
    if (cleanContent.length < 3 || SENSITIVE_RE.test(cleanContent)) {
      return { ok: false, reason: 'rejected_by_quality_gate' };
    }
    const sc = String(scope || 'global').trim() || 'global';
    const privM = /^(?:(?:qq|wechat):)?private:(\d+)$/i.exec(sc);
    const cleanOwner = (String(ownerUid || '').trim() || (privM ? privM[1] : '')).slice(0, 48);
    const cleanActor = actor === 'bot' ? 'bot' : 'owner';
    const cleanQuote = String(sourceQuote || '').trim().slice(0, 120);
    const cleanDue = Math.max(0, Math.round(Number(dueAt) || 0));
    const ts = Number(nowMs) || Date.now();
    const compatScopes = expandQqCompatibleScopes(sc);
    const holders = compatScopes.map(() => '?').join(', ');
    const openRows = db.prepareCached(`
      SELECT * FROM cat_promises
      WHERE status = 'open' AND scope IN (${holders})
      ORDER BY updated_at DESC LIMIT 30
    `).all(...compatScopes);
    for (const row of openRows) {
      if ((row.owner_uid || '') === cleanOwner && row.actor === cleanActor && (row.content === cleanContent || jaccardBigram(row.content, cleanContent) >= 0.72)) {
        const nextDue = cleanDue > 0 ? cleanDue : (Number(row.due_at) || 0);
        db.prepareCached('UPDATE cat_promises SET due_at = ?, updated_at = ? WHERE id = ?').run(nextDue, ts, row.id);
        return { ok: true, id: Number(row.id), merged: true, dueAt: nextDue };
      }
    }
    const res = db.prepareCached(`
      INSERT INTO cat_promises(scope, owner_uid, actor, content, source_quote, due_at, status, notified_at, completed_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'open', 0, 0, ?, ?)
    `).run(sc, cleanOwner, cleanActor, cleanContent, cleanQuote, cleanDue, ts, ts);
    return { ok: true, id: Number(res.lastInsertRowid), merged: false, dueAt: cleanDue };
  }

  function completePromise(id, { nowMs = Date.now() } = {}) {
    if (isClosed()) return false;
    const numId = Number(id);
    if (!Number.isSafeInteger(numId) || numId <= 0) return false;
    const ts = Number(nowMs) || Date.now();
    return db.prepareCached(`UPDATE cat_promises SET status = 'done', completed_at = ?, updated_at = ? WHERE id = ? AND status = 'open'`).run(ts, ts, numId).changes > 0;
  }

  function cancelPromise(id, { nowMs = Date.now() } = {}) {
    if (isClosed()) return false;
    const numId = Number(id);
    if (!Number.isSafeInteger(numId) || numId <= 0) return false;
    const ts = Number(nowMs) || Date.now();
    return db.prepareCached(`UPDATE cat_promises SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'open'`).run(ts, numId).changes > 0;
  }

  function markPromiseNotified(id, { nowMs = Date.now() } = {}) {
    if (isClosed()) return false;
    const numId = Number(id);
    if (!Number.isSafeInteger(numId) || numId <= 0) return false;
    const ts = Number(nowMs) || Date.now();
    return db.prepareCached(`UPDATE cat_promises SET notified_at = ?, updated_at = ? WHERE id = ?`).run(ts, ts, numId).changes > 0;
  }

  function listPromises({ scope = '', ownerUid = '', status = 'open', limit = 20 } = {}) {
    if (isClosed()) return [];
    const clauses = [];
    const args = [];
    if (status && status !== 'all') {
      clauses.push('status = ?');
      args.push(String(status));
    }
    const sc = String(scope || '').trim();
    if (sc) {
      const compat = expandQqCompatibleScopes(sc);
      clauses.push(`scope IN (${compat.map(() => '?').join(', ')})`);
      args.push(...compat);
    }
    const cleanOwner = String(ownerUid || '').trim();
    if (cleanOwner) {
      clauses.push("(owner_uid = ? OR owner_uid = '')");
      args.push(cleanOwner);
    }
    const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const lim = Math.min(100, Math.max(1, Math.round(Number(limit) || 20)));
    return db.prepareCached(`
      SELECT * FROM cat_promises ${whereSql}
      ORDER BY CASE WHEN due_at > 0 THEN 0 ELSE 1 END ASC, due_at ASC, updated_at DESC
      LIMIT ?
    `).all(...args, lim);
  }

  function listDuePromises({
    scope = '',
    ownerUid = '',
    nowMs = Date.now(),
    includeUnscheduledAfterMs = 0,
    onlyUnnotified = true,
    limit = 10,
  } = {}) {
    if (isClosed()) return [];
    const ts = Number(nowMs) || Date.now();
    const clauses = ["status = 'open'"];
    const args = [];
    if (onlyUnnotified) {
      clauses.push('COALESCE(notified_at, 0) = 0');
    }
    if (Number(includeUnscheduledAfterMs) > 0) {
      clauses.push('((due_at > 0 AND due_at <= ?) OR (due_at = 0 AND created_at <= ?))');
      args.push(ts, ts - Number(includeUnscheduledAfterMs));
    } else {
      clauses.push('(due_at > 0 AND due_at <= ?)');
      args.push(ts);
    }
    const sc = String(scope || '').trim();
    if (sc) {
      const compat = expandQqCompatibleScopes(sc);
      clauses.push(`scope IN (${compat.map(() => '?').join(', ')})`);
      args.push(...compat);
    }
    const cleanOwner = String(ownerUid || '').trim();
    if (cleanOwner) {
      clauses.push("(owner_uid = ? OR owner_uid = '')");
      args.push(cleanOwner);
    }
    const lim = Math.min(30, Math.max(1, Math.round(Number(limit) || 10)));
    return db.prepareCached(`
      SELECT * FROM cat_promises
      WHERE ${clauses.join(' AND ')}
      ORDER BY CASE WHEN due_at > 0 THEN due_at ELSE created_at END ASC
      LIMIT ?
    `).all(...args, lim);
  }

  // ─────────────────────────────── v20 重要日子（公历/农历生日与纪念日）+ 跨天 NPMI 关联词图
  function addSpecialDay({
    scope = 'global',
    ownerUid = '',
    title = '',
    kind = '生日',
    calendar = 'solar',
    year = 0,
    month = 0,
    day = 0,
    isLeap = false,
    nowMs = Date.now(),
  } = {}) {
    if (isClosed()) return null;
    const cleanTitle = String(title || '').trim().slice(0, 60);
    const mNum = Math.round(Number(month) || 0);
    const dNum = Math.round(Number(day) || 0);
    const yNum = Math.max(0, Math.round(Number(year) || 0));
    if (!cleanTitle || mNum < 1 || mNum > 12 || dNum < 1 || dNum > 31) return null;
    const cal = calendar === 'lunar' ? 'lunar' : 'solar';
    const leapFlag = cal === 'lunar' && isLeap ? 1 : 0;
    const ts = Number(nowMs) || Date.now();
    const compatScopes = expandQqCompatibleScopes(String(scope || '').trim() || 'global');
    const canonScope = compatScopes[0] || 'global';
    const cleanOwner = String(ownerUid || '').trim();
    const holders = compatScopes.map(() => '?').join(', ');
    const existing = db.prepareCached(`
      SELECT * FROM cat_special_days
      WHERE scope IN (${holders}) AND owner_uid = ? AND title = ? AND calendar = ? AND month = ? AND day = ?
      LIMIT 1
    `).get(...compatScopes, cleanOwner, cleanTitle, cal, mNum, dNum);
    if (existing) {
      if (yNum > 0 && !existing.year) {
        db.prepareCached('UPDATE cat_special_days SET year = ?, is_leap = ?, updated_at = ? WHERE id = ?')
          .run(yNum, leapFlag, ts, existing.id);
      }
      return { ...existing, year: yNum || existing.year, is_leap: leapFlag };
    }
    const cleanKind = ['生日', '纪念日', '其他'].includes(kind) ? kind : '其他';
    const res = db.prepareCached(`
      INSERT INTO cat_special_days(scope, owner_uid, title, kind, calendar, year, month, day, is_leap, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(canonScope, cleanOwner, cleanTitle, cleanKind, cal, yNum, mNum, dNum, leapFlag, ts, ts);
    return {
      id: Number(res.lastInsertRowid),
      scope: canonScope,
      owner_uid: cleanOwner,
      title: cleanTitle,
      kind: cleanKind,
      calendar: cal,
      year: yNum,
      month: mNum,
      day: dNum,
      is_leap: leapFlag,
    };
  }

  function removeSpecialDay(id) {
    if (isClosed()) return false;
    const numId = Number(id);
    if (!Number.isInteger(numId) || numId <= 0) return false;
    return db.prepareCached('DELETE FROM cat_special_days WHERE id = ?').run(numId).changes > 0;
  }

  function listSpecialDays({ scope = '', ownerUid = '', limit = 30 } = {}) {
    if (isClosed()) return [];
    const sc = String(scope || '').trim();
    const cleanOwner = String(ownerUid || '').trim();
    const clauses = [];
    const args = [];
    if (sc) {
      const compat = expandQqCompatibleScopes(sc);
      clauses.push(`(scope IN (${compat.map(() => '?').join(', ')}) OR scope = 'global')`);
      args.push(...compat);
    }
    if (cleanOwner) {
      clauses.push("(owner_uid = ? OR owner_uid = '')");
      args.push(cleanOwner);
    }
    const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const lim = Math.min(50, Math.max(1, Number(limit) || 30));
    return db.prepareCached(`SELECT * FROM cat_special_days ${whereSql} ORDER BY id ASC LIMIT ?`).all(...args, lim);
  }

  function listUpcomingSpecialDays({ scope = '', ownerUid = '', withinDays = 3, nowMs = Date.now() } = {}) {
    const all = listSpecialDays({ scope, ownerUid, limit: 50 });
    if (!all.length) return [];
    const maxDays = Math.max(0, Number(withinDays) ?? 3);
    const out = [];
    for (const row of all) {
      const entry = {
        id: row.id,
        title: row.title,
        kind: row.kind,
        calendar: row.calendar,
        year: Number(row.year) || 0,
        month: Number(row.month) || 0,
        day: Number(row.day) || 0,
        isLeap: Boolean(row.is_leap),
      };
      const occ = computeNextSpecialDayOccurrence(entry, nowMs);
      if (occ && occ.daysUntil <= maxDays) {
        out.push({
          ...entry,
          daysUntil: occ.daysUntil,
          solarDate: occ.solarDate,
          nth: occ.nth,
          description: describeSpecialDayCountdown(entry, occ),
        });
      }
    }
    out.sort((a, b) => a.daysUntil - b.daysUntil || a.id - b.id);
    return out;
  }


  function getWordGraph(scope = '') {
    if (isClosed() || !scope) return null;
    const canonScope = expandQqCompatibleScopes(String(scope).trim())[0] || String(scope).trim();
    if (wordGraphCache.has(canonScope)) return wordGraphCache.get(canonScope);
    try {
      const compat = expandQqCompatibleScopes(canonScope);
      const row = db.prepareCached(
        `SELECT snapshot_json FROM cat_word_graphs WHERE scope IN (${compat.map(() => '?').join(', ')}) ORDER BY updated_at DESC LIMIT 1`,
      ).get(...compat);
      if (!row?.snapshot_json) {
        wordGraphCache.set(canonScope, null);
        return null;
      }
      const g = WordGraph.fromSnapshot(JSON.parse(row.snapshot_json));
      wordGraphCache.set(canonScope, g);
      return g;
    } catch {
      wordGraphCache.set(canonScope, null);
      return null;
    }
  }

  function rebuildWordGraphForScope(scope = '', { nowMs = Date.now(), maxEvents = 360 } = {}) {
    if (isClosed() || !scope) return null;
    const compat = expandQqCompatibleScopes(String(scope).trim());
    const canonScope = compat[0] || String(scope).trim();
    const holders = compat.map(() => '?').join(', ');
    const evRows = db.prepareCached(`
      SELECT id, text, created_at AS ts FROM raw_events
      WHERE scope IN (${holders}) AND is_self = 0
      ORDER BY id DESC LIMIT ?
    `).all(...compat, Math.max(20, Number(maxEvents) || 360));
    const factRows = db.prepareCached(`
      SELECT ('f_' || id) AS id, content AS text, updated_at AS ts FROM memory_facts
      WHERE scope IN (${holders}) AND archived = 0
      ORDER BY updated_at DESC LIMIT 160
    `).all(...compat);
    const corpus = [...evRows.reverse(), ...factRows];
    const g = new WordGraph();
    g.build(corpus);
    g.decay({ factor: 1.0, nowMs });
    const snapJson = JSON.stringify(g.toSnapshot());
    db.prepareCached(`
      INSERT INTO cat_word_graphs(scope, snapshot_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(scope) DO UPDATE SET snapshot_json = excluded.snapshot_json, updated_at = excluded.updated_at
    `).run(canonScope, snapJson, Number(nowMs) || Date.now());
    wordGraphCache.set(canonScope, g);
    return g;
  }

  function pickDormantFact({
    scope = '',
    ownerUid = '',
    minIdleDays = 7,
    includeDm = false,
    ownerInterop = null,
    nowMs = Date.now(),
  } = {}) {
    if (isClosed()) return null;
    const ts = Number(nowMs) || Date.now();
    const cutoff = ts - Math.max(1, Number(minIdleDays) || 7) * 86_400_000;
    const sc = String(scope || '').trim() || 'global';
    const isPrivate = isPrivateMemoryScope(sc);
    const allowDm = Boolean(includeDm || isPrivate);
    const cleanOwner = String(ownerUid || '').trim();
    const isWc = /^wechat:/i.test(sc);
    const plan = buildOwnerInteropPlan(sc, isPrivate, cleanOwner, isWc, ownerInterop);
    const holders = plan.scopes.map(() => '?').join(', ');
    const visSql = allowDm
      ? '1 = 1'
      : "(COALESCE(visibility, 'public') <> 'dm' AND scope NOT LIKE 'private:%' AND scope NOT LIKE '%:private:%' AND LOWER(scope) <> 'desktop:pet')";
    const rows = db.prepareCached(`
      SELECT * FROM memory_facts
      WHERE archived = 0 AND COALESCE(no_inject, 0) = 0 AND updated_at <= ?
        AND (importance >= 3 OR COALESCE(intrinsic_weight, 0) >= 3 OR COALESCE(first_era, 0) = 1)
        AND ${visSql}
        AND (scope IN (${holders})${plan.crossScopeOwnerPlain})
      ORDER BY importance DESC, updated_at ASC
      LIMIT 40
    `).all(cutoff, ...plan.scopes, ...plan.crossOwnerArgs);
    if (!rows.length) return null;
    const alive = rows.filter((r) => !isShortTermStateFact(r.content));
    if (!alive.length) return null;
    let best = alive[0];
    let bestScore = -Infinity;
    for (const r of alive) {
      const s = scoreDormantCandidate(r, ts, `${sc}|${cleanOwner}`);
      if (s > bestScore) {
        bestScore = s;
        best = r;
      }
    }
    return best;
  }

  function formatHistoryRow(row) {
    const ms = Number(row?.created_at) || 0;
    let timeText = '';
    if (ms > 0) {
      try {
        const d = new Date(ms);
        const pad = (n) => String(n).padStart(2, '0');
        timeText = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
      } catch {}
    }
    return {
      id: Number(row?.id) || 0,
      userId: String(row?.user_id || ''),
      nickname: sanitizeDisplayName(row?.nickname || '', 40) || String(row?.user_id || ''),
      text: String(row?.text || '').slice(0, 280),
      isSelf: Boolean(row?.is_self),
      createdAt: ms,
      timeText,
    };
  }

  function expandQqCompatibleScopes(scope = '') {
    const sc = String(scope || '').trim();
    if (!sc) return [];
    if (/^wechat:/i.test(sc)) return [sc];
    const qqPrefixed = /^qq:(group|private):(\d{1,24})$/i.exec(sc);
    if (qqPrefixed) {
      const kind = qqPrefixed[1].toLowerCase();
      const id = qqPrefixed[2];
      return [`qq:${kind}:${id}`, `${kind}:${id}`];
    }
    const bare = /^(group|private):(\d{1,24})$/i.exec(sc);
    if (bare) {
      const kind = bare[1].toLowerCase();
      const id = bare[2];
      return [`${kind}:${id}`, `qq:${kind}:${id}`];
    }
    return [sc];
  }

  function validateHistoryScope(scope = '') {
    const sc = String(scope || '').trim();
    if (/^desktop:pet$/i.test(sc)) return 'desktop:pet';
    return /^(?:(?:qq|wechat):)?(group|private):\d{1,24}$/i.test(sc) ? sc : '';
  }

  function searchHistory({
    scope = '',
    query = '',
    sender = '',
    userId = '',
    afterTs = 0,
    beforeTs = 0,
    limit = 15,
    offset = 0,
  } = {}) {
    if (isClosed()) return { ok: false, error: 'isClosed()', items: [] };
    const sc = validateHistoryScope(scope);
    if (!sc) return { ok: false, error: 'invalid_scope', items: [] };
    const compatScopes = expandQqCompatibleScopes(sc);
    const scopePlaceholders = compatScopes.map(() => '?').join(', ');

    const q = String(query ?? '').trim();
    const cleanSender = String(sender ?? '').trim().slice(0, 40);
    const cleanUid = String(userId ?? '').trim().replace(/\D/g, '');
    const after = Math.max(0, Number(afterTs) || 0);
    const before = Math.max(0, Number(beforeTs) || 0);
    const lim = Math.min(50, Math.max(1, Math.round(Number(limit) || 15)));
    const off = Math.max(0, Math.round(Number(offset) || 0));

    const baseClauses = [`e.scope IN (${scopePlaceholders})`];
    const baseParams = [...compatScopes];
    if (cleanUid) {
      baseClauses.push('e.user_id = ?');
      baseParams.push(cleanUid);
    }
    if (cleanSender) {
      baseClauses.push("e.nickname LIKE ? ESCAPE '\\'");
      baseParams.push(`%${cleanSender.replace(/[\\%_]/g, '\\$&')}%`);
    }
    if (after > 0) {
      baseClauses.push('e.created_at >= ?');
      baseParams.push(after);
    }
    if (before > 0) {
      baseClauses.push('e.created_at <= ?');
      baseParams.push(before);
    }
    const baseWhere = baseClauses.join(' AND ');

    if (!q) {
      const total = Number(db.prepareCached(`SELECT COUNT(*) AS c FROM raw_events e WHERE ${baseWhere}`).get(...baseParams)?.c) || 0;
      const rows = db.prepareCached(`
        SELECT e.* FROM raw_events e
        WHERE ${baseWhere}
        ORDER BY e.created_at DESC, e.id DESC
        LIMIT ? OFFSET ?
      `).all(...baseParams, lim, off);
      return {
        ok: true,
        scope: sc,
        query: '',
        total,
        hasMore: off + rows.length < total,
        nextOffset: off + rows.length,
        items: rows.map(formatHistoryRow),
      };
    }

    const pool = new Map();
    const ftsTokens = [...new Set(tokenizeMultilingual(q).filter((t) => t.length >= 2))].slice(0, 8);
    if (ftsTokens.length > 0) {
      const quotedTokens = ftsTokens.slice(0, 6).map((t) => `"${t.replace(/"/g, '')}"`);
      const orExpr = quotedTokens.join(' OR ');
      if (quotedTokens.length >= 2) {
        const andExpr = quotedTokens.join(' AND ');
        try {
          const segAndRows = db.prepareCached(`
            SELECT e.* FROM raw_events e
            JOIN raw_events_seg_fts seg ON e.id = seg.rowid
            WHERE raw_events_seg_fts MATCH ? AND ${baseWhere}
            ORDER BY e.created_at DESC, e.id DESC
            LIMIT 160
          `).all(andExpr, ...baseParams);
          for (const r of segAndRows) pool.set(r.id, r);
        } catch {}
      }
      try {
        const segOrRows = db.prepareCached(`
          SELECT e.* FROM raw_events e
          JOIN raw_events_seg_fts seg ON e.id = seg.rowid
          WHERE raw_events_seg_fts MATCH ? AND ${baseWhere}
          ORDER BY e.created_at DESC, e.id DESC
          LIMIT 160
        `).all(orExpr, ...baseParams);
        for (const r of segOrRows) {
          if (!pool.has(r.id)) pool.set(r.id, r);
        }
      } catch {}
      try {
        const ftsRows = db.prepareCached(`
          SELECT e.* FROM raw_events e
          JOIN raw_events_fts fts ON e.id = fts.rowid
          WHERE raw_events_fts MATCH ? AND ${baseWhere}
          ORDER BY e.created_at DESC, e.id DESC
          LIMIT 160
        `).all(orExpr, ...baseParams);
        for (const r of ftsRows) {
          if (!pool.has(r.id)) pool.set(r.id, r);
        }
      } catch {}
    }

    // 针对无空格连续中文长词（unicode61 切整串可能不中），补充子串 LIKE 召回兜底
    const likeFragments = [q, ...ftsTokens.filter((t) => /[\u4e00-\u9fff]/.test(t) || t.length >= 3)].slice(0, 4);
    if (likeFragments.length > 0) {
      const likeOr = likeFragments.map(() => "e.text LIKE ? ESCAPE '\\'").join(' OR ');
      const likeArgs = likeFragments.map((f) => `%${f.replace(/[\\%_]/g, '\\$&')}%`);
      try {
        const likeRows = db.prepareCached(`
          SELECT e.* FROM raw_events e
          WHERE (${likeOr}) AND ${baseWhere}
          ORDER BY e.created_at DESC, e.id DESC
          LIMIT 160
        `).all(...likeArgs, ...baseParams);
        for (const r of likeRows) {
          if (!pool.has(r.id)) pool.set(r.id, r);
        }
      } catch {}
    }

    const allMatched = [...pool.values()];
    if (!allMatched.length) {
      return { ok: true, scope: sc, query: q, total: 0, hasMore: false, nextOffset: off, items: [] };
    }

    const ranked = selectHybridMemories(allMatched, {
      queryText: q,
      limit: allMatched.length,
      getText: (r) => `${r.nickname ? r.nickname + ' ' : ''}${r.text || ''}`,
      getTime: (r) => Number(r.created_at) || 0,
    });
    const sliced = ranked.slice(off, off + lim);
    return {
      ok: true,
      scope: sc,
      query: q,
      total: ranked.length,
      hasMore: off + sliced.length < ranked.length,
      nextOffset: off + sliced.length,
      items: sliced.map(formatHistoryRow),
    };
  }

  function getHistoryContext({ scope = '', eventId, before = 6, after = 6 } = {}) {
    if (isClosed()) return { ok: false, error: 'isClosed()', items: [] };
    const sc = validateHistoryScope(scope);
    if (!sc) return { ok: false, error: 'invalid_scope', items: [] };
    const anchorId = Number(eventId);
    if (!Number.isSafeInteger(anchorId) || anchorId <= 0) {
      return { ok: false, error: 'invalid_event_id', items: [] };
    }
    const compatScopes = expandQqCompatibleScopes(sc);
    const scopePlaceholders = compatScopes.map(() => '?').join(', ');

    const anchor = db.prepareCached(`SELECT * FROM raw_events WHERE id = ? AND scope IN (${scopePlaceholders})`).get(anchorId, ...compatScopes);
    if (!anchor) {
      return { ok: false, error: 'event_not_found_in_scope', items: [] };
    }

    const rawBef = before === undefined || before === null || before === '' ? 6 : Number(before);
    const rawAft = after === undefined || after === null || after === '' ? 6 : Number(after);
    const befLim = Math.min(20, Math.max(0, Number.isFinite(rawBef) ? Math.round(rawBef) : 6));
    const aftLim = Math.min(20, Math.max(0, Number.isFinite(rawAft) ? Math.round(rawAft) : 6));
    const prevRows = befLim > 0
      ? db.prepareCached(`SELECT * FROM raw_events WHERE scope IN (${scopePlaceholders}) AND id < ? ORDER BY id DESC LIMIT ?`).all(...compatScopes, anchorId, befLim).reverse()
      : [];
    const nextRows = aftLim > 0
      ? db.prepareCached(`SELECT * FROM raw_events WHERE scope IN (${scopePlaceholders}) AND id > ? ORDER BY id ASC LIMIT ?`).all(...compatScopes, anchorId, aftLim)
      : [];

    return {
      ok: true,
      scope: sc,
      anchorId,
      items: [...prevRows, anchor, ...nextRows].map(formatHistoryRow),
    };
  }

  function listHistoryPage({ scope = '', beforeId = 0, beforeTs = 0, limit = 20 } = {}) {
    if (isClosed()) return { ok: false, error: 'isClosed()', items: [] };
    const sc = validateHistoryScope(scope);
    if (!sc) return { ok: false, error: 'invalid_scope', items: [] };
    const compatScopes = expandQqCompatibleScopes(sc);
    const scopePlaceholders = compatScopes.map(() => '?').join(', ');

    const lim = Math.min(50, Math.max(1, Math.round(Number(limit) || 20)));
    const bId = Math.max(0, Math.round(Number(beforeId) || 0));
    const bTs = Math.max(0, Number(beforeTs) || 0);

    const clauses = [`scope IN (${scopePlaceholders})`];
    const params = [...compatScopes];
    if (bId > 0) {
      clauses.push('id < ?');
      params.push(bId);
    } else if (bTs > 0) {
      clauses.push('created_at < ?');
      params.push(bTs);
    }

    const rowsDesc = db.prepareCached(`
      SELECT * FROM raw_events
      WHERE ${clauses.join(' AND ')}
      ORDER BY id DESC
      LIMIT ?
    `).all(...params, lim + 1);

    const hasMore = rowsDesc.length > lim;
    const picked = hasMore ? rowsDesc.slice(0, lim) : rowsDesc;
    const asc = picked.reverse();
    return {
      ok: true,
      scope: sc,
      hasMore,
      oldestId: asc.length > 0 ? Number(asc[0].id) : 0,
      items: asc.map(formatHistoryRow),
    };
  }

  return {
    recordSelfFactsFromReply,
    listSelfFacts,
    deleteSelfFact,
    addPromise,
    completePromise,
    cancelPromise,
    markPromiseNotified,
    listPromises,
    listDuePromises,
    addSpecialDay,
    removeSpecialDay,
    listSpecialDays,
    listUpcomingSpecialDays,
    getWordGraph,
    rebuildWordGraphForScope,
    pickDormantFact,
    formatHistoryRow,
    expandQqCompatibleScopes,
    validateHistoryScope,
    searchHistory,
    getHistoryContext,
    listHistoryPage,
  };
}
