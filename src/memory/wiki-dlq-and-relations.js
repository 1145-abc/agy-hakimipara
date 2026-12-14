/**
 * 猫的记忆：结构化 Wiki 知识页、DLQ 死信队列、增量水位线、关系图谱边与冲突裁决 (src/memory/wiki-dlq-and-relations.js)
 *
 * 从 src/memory-sqlite.js 抽离的高内聚子域模块：
 * - Wiki 合成与检索：upsertWikiPageRow / synthesizeWikiPagesInTx / getWikiPage / listWikiPages / rebuildWikiPages
 * - Sleep 死信队列 (DLQ)：enqueueDlq / listDlq / getDlqStats / discardDlqItem / replayDlqItem / replayAllPendingDlq
 * - 增量水位线：getWatermark / setWatermark / listWatermarks
 * - 人物关系与群画像摘要：upsertRelation / deleteRelation / getGroupMemory / saveGroupMemory / getGroupDetail
 * - 记忆冲突列表与事务裁决：listConflicts / resolveConflict
 */
import { rankByBm25 } from '../bm25-search.js';
import { getAffectionBeijingDate } from '../affection-system.js';
import { groundSleepFact } from '../cat-memory-v20.js';
import {
  extractInterestTagsFromTexts,
  filterEventsWithAntiFeedbackFirewall,
  sanitizeDisplayName,
} from './text-and-member-heuristics.js';

export function createWikiDlqAndRelationMethods({
  db,
  isClosed = () => false,
  log = () => {},
  writeAudit = () => {},
  expandQqCompatibleScopes,
  formatProfileScope,
  isPrivateProfileGroupId,
  safeParseJsonArray,
  addFact,
  archiveFact,
  consolidateMemberAsync,
  markHasSupersededFacts = () => {},
}) {
  function upsertWikiPageRow({ wikiKey, kind, scope, title, markdown, factCount = 0, nowMs = Date.now() }) {
    if (isClosed() || !wikiKey || !markdown) return false;
    db.prepareCached(`
      INSERT INTO memory_wiki(wiki_key, kind, scope, title, markdown, fact_count, version, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?)
      ON CONFLICT(wiki_key) DO UPDATE SET
        title = excluded.title,
        markdown = excluded.markdown,
        fact_count = excluded.fact_count,
        version = CASE WHEN memory_wiki.markdown <> excluded.markdown THEN memory_wiki.version + 1 ELSE memory_wiki.version END,
        updated_at = excluded.updated_at
    `).run(String(wikiKey), String(kind || 'group'), String(scope || 'global'), String(title || wikiKey), String(markdown), Number(factCount) || 0, nowMs);
    return true;
  }

  function synthesizeWikiPagesInTx(nowMs = Date.now(), maxPages = 40) {
    let updated = 0;
    // 1) 群组结构化 Wiki 页
    const groupScopes = db.prepareCached(`
      SELECT DISTINCT scope FROM memory_facts
      WHERE archived = 0 AND (scope LIKE 'group:%' OR scope LIKE 'qq:group:%' OR scope LIKE 'wechat:group:%')
      LIMIT ?
    `).all(Math.max(5, Math.floor(maxPages / 2))).map((r) => r.scope);
    for (const sc of groupScopes) {
      const facts = db.prepareCached(`
        SELECT category, content, importance, hits FROM memory_facts
        WHERE scope = ? AND archived = 0 AND COALESCE(visibility, 'public') <> 'dm'
        ORDER BY importance DESC, hits DESC, updated_at DESC LIMIT 18
      `).all(sc);
      const gm = db.prepareCached(`SELECT summary FROM group_memories WHERE scope = ?`).get(sc);
      if (!facts.length && !gm?.summary) continue;
      const mdLines = [`# 群组知识页 (${sc})`, ''];
      if (gm?.summary) {
        mdLines.push('## 群聊氛围与近期摘要', String(gm.summary).trim(), '');
      }
      if (facts.length) {
        mdLines.push('## 核心沉淀事实');
        for (const f of facts) {
          mdLines.push(`- [${f.category || '其他'} · ★${f.importance}] ${f.content}`);
        }
        mdLines.push('');
      }
      if (upsertWikiPageRow({
        wikiKey: `group:${sc}`,
        kind: 'group',
        scope: sc,
        title: `群组 Wiki · ${sc}`,
        markdown: mdLines.join('\n'),
        factCount: facts.length,
        nowMs,
      })) {
        updated += 1;
      }
    }
    // 2) 活跃成员结构化 Wiki 页
    const topProfiles = db.prepareCached(`
      SELECT group_id, user_id, nickname, summary, dm_summary, tags_json, aliases_json, relation, affinity
      FROM member_profiles
      WHERE user_id <> '' AND (msg_count >= 2 OR summary <> '' OR dm_summary <> '')
      ORDER BY updated_at DESC LIMIT ?
    `).all(Math.max(8, Math.ceil(maxPages / 2)));
    for (const p of topProfiles) {
      const scopeKey = formatProfileScope(p.group_id, p.user_id);
      const isPriv = isPrivateProfileGroupId(p.group_id);
      const facts = isPriv
        ? db.prepareCached(`
            SELECT category, content, importance FROM memory_facts
            WHERE archived = 0 AND (owner_uid = ? OR scope = ?) AND COALESCE(visibility, 'public') = 'dm'
            ORDER BY importance DESC, updated_at DESC LIMIT 14
          `).all(p.user_id, scopeKey)
        : db.prepareCached(`
            SELECT category, content, importance FROM memory_facts
            WHERE archived = 0 AND owner_uid = ? AND COALESCE(visibility, 'public') <> 'dm'
            ORDER BY importance DESC, updated_at DESC LIMIT 14
          `).all(p.user_id);
      const tags = safeParseJsonArray(p.tags_json, 8);
      const aliases = safeParseJsonArray(p.aliases_json, 8);
      const summaryTxt = String((isPriv ? p.dm_summary : p.summary) || p.summary || '').trim();
      if (!facts.length && !summaryTxt && !tags.length) continue;
      const display = p.nickname || p.user_id;
      const md = [
        `# 人物档案 Wiki · ${display} (${p.user_id})`,
        '',
        `- **作用域**: ${scopeKey}`,
        p.relation ? `- **关系定位**: ${p.relation}` : '',
        aliases.length ? `- **常用称呼**: ${aliases.join('、')}` : '',
        tags.length ? `- **兴趣标签**: ${tags.join(' / ')}` : '',
        `- **当前好感度**: ${Number(p.affinity) || 0}`,
        '',
      ].filter(Boolean);
      if (summaryTxt) md.push('## 画像综述', summaryTxt, '');
      if (facts.length) {
        md.push('## 已核验长期事实');
        for (const f of facts) md.push(`- [${f.category || '其他'} · ★${f.importance}] ${f.content}`);
        md.push('');
      }
      if (upsertWikiPageRow({
        wikiKey: `member:${p.group_id}:${p.user_id}`,
        kind: 'member',
        scope: scopeKey,
        title: `成员 Wiki · ${display}`,
        markdown: md.join('\n'),
        factCount: facts.length,
        nowMs,
      })) {
        updated += 1;
      }
    }
    // 3) 猫的记忆 0-Token 每日轻量日记页
    const dayWindowStart = nowMs - 24 * 3600_000;
    const todayStr = getAffectionBeijingDate(nowMs);
    const activeDayScopes = db.prepareCached(`
      SELECT scope, COUNT(*) AS cnt FROM raw_events
      WHERE created_at >= ? AND is_self = 0 AND (
        scope LIKE 'group:%' OR scope LIKE 'private:%'
        OR scope LIKE 'qq:group:%' OR scope LIKE 'qq:private:%'
        OR scope LIKE 'wechat:group:%' OR scope LIKE 'wechat:private:%'
      )
      GROUP BY scope
      HAVING cnt >= 6
      ORDER BY cnt DESC LIMIT 6
    `).all(dayWindowStart);
    for (const row of activeDayScopes) {
      const sc = String(row.scope || '').trim();
      if (!sc) continue;
      const diaryKey = `diary:${sc}:${todayStr}`;
      const existingDiary = db.prepareCached(`SELECT wiki_key, markdown FROM memory_wiki WHERE wiki_key = ?`).get(diaryKey);
      if (existingDiary && String(existingDiary.markdown || '').includes('<!-- llm-diary -->')) {
        continue;
      }
      const evs = db.prepareCached(`
        SELECT nickname, user_id, text FROM raw_events
        WHERE scope = ? AND created_at >= ? AND is_self = 0
        ORDER BY created_at DESC LIMIT 80
      `).all(sc, dayWindowStart);
      const speakers = [...new Set(evs.map((e) => sanitizeDisplayName(e.nickname, 24) || e.user_id).filter(Boolean))].slice(0, 8);
      const hotTags = extractInterestTagsFromTexts(evs.map((e) => e.text), 6);
      const isPriv = /^(?:(?:qq|wechat):)?private:/i.test(sc);
      const dayFacts = db.prepareCached(`
        SELECT category, content FROM memory_facts
        WHERE scope = ? AND archived = 0 AND updated_at >= ?
          AND (${isPriv ? '1 = 1' : "COALESCE(visibility, 'public') <> 'dm'"})
        ORDER BY importance DESC, updated_at DESC LIMIT 8
      `).all(sc, dayWindowStart);
      const md = [
        `# ${todayStr} · ${isPriv ? '私聊日记' : '群聊日常纪要'} (${sc})`,
        '',
        `- **活跃发言**: ${evs.length} 条（${speakers.length ? `主要参与：${speakers.join('、')}` : '日常互动'}）`,
        hotTags.length ? `- **高频话题词**: ${hotTags.join(' / ')}` : '',
        '',
      ].filter(Boolean);
      if (dayFacts.length > 0) {
        md.push('## 当日沉淀事实');
        for (const df of dayFacts) md.push(`- [${df.category || '记录'}] ${df.content}`);
        md.push('');
      }
      if (upsertWikiPageRow({
        wikiKey: diaryKey,
        kind: 'diary',
        scope: sc,
        title: `${todayStr} · ${isPriv ? '私聊日记' : '群聊纪要'} (${sc})`,
        markdown: md.join('\n'),
        factCount: dayFacts.length,
        nowMs,
      })) {
        updated += 1;
      }
    }
    return updated;
  }

  function enqueueDlq({
    taskType = 'sleep_scope_llm',
    scope = '',
    groupId = '',
    userId = '',
    payload = {},
    errorMessage = '',
    nowMs = Date.now(),
  } = {}) {
    if (isClosed()) return { ok: false };
    try {
      const res = db.prepareCached(`
        INSERT INTO memory_dlq(task_type, scope, group_id, user_id, payload_json, error_message, retry_count, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 0, 'pending', ?, ?)
      `).run(
        String(taskType || 'sleep_scope_llm').slice(0, 48),
        String(scope || '').slice(0, 96),
        String(groupId || '').slice(0, 64),
        String(userId || '').slice(0, 64),
        JSON.stringify(payload ?? {}),
        String(errorMessage || 'unknown error').slice(0, 500),
        nowMs,
        nowMs,
      );
      return { ok: true, id: Number(res.lastInsertRowid) };
    } catch (err) {
      log(`[memory-sqlite] 写入 DLQ 死信队列失败: ${err?.message ?? err}`);
      return { ok: false };
    }
  }

  function listDlq({ status = 'pending', limit = 50 } = {}) {
    if (isClosed()) return [];
    const cap = Math.min(200, Math.max(1, Math.round(Number(limit) || 50)));
    const cleanSt = String(status || '').trim();
    const rows = (!cleanSt || cleanSt === 'all')
      ? db.prepareCached(`SELECT * FROM memory_dlq ORDER BY id DESC LIMIT ?`).all(cap)
      : db.prepareCached(`SELECT * FROM memory_dlq WHERE status = ? ORDER BY id DESC LIMIT ?`).all(cleanSt, cap);
    return rows.map((r) => {
      let payload = {};
      try { payload = JSON.parse(r.payload_json || '{}'); } catch {}
      return {
        id: Number(r.id),
        taskType: r.task_type,
        scope: r.scope,
        groupId: r.group_id,
        userId: r.user_id,
        errorMessage: r.error_message,
        retryCount: Number(r.retry_count) || 0,
        status: r.status,
        createdAt: Number(r.created_at) || 0,
        updatedAt: Number(r.updated_at) || 0,
        payload,
      };
    });
  }

  function getDlqStats() {
    if (isClosed()) return { pending: 0, replayed: 0, discarded: 0, wikiPages: 0 };
    const rows = db.prepareCached(`SELECT status, COUNT(*) AS cnt FROM memory_dlq GROUP BY status`).all();
    const out = { pending: 0, replayed: 0, discarded: 0, wikiPages: 0 };
    for (const r of rows) out[r.status] = Number(r.cnt) || 0;
    const wk = db.prepareCached(`SELECT COUNT(*) AS cnt FROM memory_wiki`).get();
    out.wikiPages = Number(wk?.cnt) || 0;
    return out;
  }

  function discardDlqItem(id, nowMs = Date.now()) {
    if (isClosed()) return false;
    const res = db.prepareCached(`UPDATE memory_dlq SET status = 'discarded', updated_at = ? WHERE id = ?`).run(nowMs, Number(id));
    return (Number(res.changes) || 0) > 0;
  }

  function getWatermark(scope = '') {
    if (isClosed()) return null;
    const sc = String(scope || '').trim();
    if (!sc) return null;
    const compat = expandQqCompatibleScopes(sc);
    const holders = compat.map(() => '?').join(', ');
    const row = db.prepareCached(`
      SELECT * FROM memory_watermarks WHERE scope IN (${holders})
      ORDER BY last_event_id DESC LIMIT 1
    `).get(...compat);
    if (!row) return null;
    return {
      scope: row.scope,
      lastEventId: Number(row.last_event_id) || 0,
      lastEventTs: Number(row.last_event_ts) || 0,
      processedBatches: Number(row.processed_batches) || 0,
      updatedAt: Number(row.updated_at) || 0,
    };
  }

  function setWatermark(scope = '', { lastEventId = 0, lastEventTs = 0, incrementBatch = true, nowMs = Date.now() } = {}) {
    if (isClosed()) return false;
    const sc = String(scope || '').trim();
    const evId = Math.max(0, Math.round(Number(lastEventId) || 0));
    if (!sc || evId <= 0) return false;
    const evTs = Math.max(0, Math.round(Number(lastEventTs) || 0));
    const inc = incrementBatch ? 1 : 0;
    db.prepareCached(`
      INSERT INTO memory_watermarks(scope, last_event_id, last_event_ts, processed_batches, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(scope) DO UPDATE SET
        last_event_id = MAX(memory_watermarks.last_event_id, excluded.last_event_id),
        last_event_ts = MAX(memory_watermarks.last_event_ts, excluded.last_event_ts),
        processed_batches = memory_watermarks.processed_batches + ?,
        updated_at = excluded.updated_at
    `).run(sc, evId, evTs, inc, nowMs, inc);
    return true;
  }

  function listWatermarks({ limit = 50 } = {}) {
    if (isClosed()) return [];
    const cap = Math.min(200, Math.max(1, Math.round(Number(limit) || 50)));
    const rows = db.prepareCached(`SELECT * FROM memory_watermarks ORDER BY updated_at DESC LIMIT ?`).all(cap);
    return rows.map((r) => {
      const compat = expandQqCompatibleScopes(r.scope);
      const pendingEvents = Number(db.prepareCached(`
        SELECT COUNT(*) AS c FROM raw_events
        WHERE scope IN (${compat.map(() => '?').join(', ')}) AND id > ? AND is_self = 0
      `).get(...compat, r.last_event_id)?.c) || 0;
      return {
        scope: r.scope,
        lastEventId: Number(r.last_event_id) || 0,
        lastEventTs: Number(r.last_event_ts) || 0,
        processedBatches: Number(r.processed_batches) || 0,
        pendingEvents,
        updatedAt: Number(r.updated_at) || 0,
      };
    });
  }

  function getGroupMemory(scope = 'global') {
    if (isClosed()) return { scope, summary: '', updatedAt: 0 };
    const sc = String(scope || 'global').trim() || 'global';
    const compatScopes = expandQqCompatibleScopes(sc);
    const scopePlaceholders = compatScopes.map(() => '?').join(', ');
    const row = db.prepareCached(`
      SELECT scope, summary, updated_at FROM group_memories
      WHERE scope IN (${scopePlaceholders})
      ORDER BY (CASE WHEN summary <> '' THEN 0 ELSE 1 END), updated_at DESC
      LIMIT 1
    `).get(...compatScopes);
    return row ? { scope: sc, summary: row.summary || '', updatedAt: row.updated_at || 0 } : { scope: sc, summary: '', updatedAt: 0 };
  }

  function saveGroupMemory({ scope = 'global', summary = '', nowMs = Date.now() } = {}) {
    if (isClosed()) return false;
    const sc = String(scope || 'global').trim() || 'global';
    const clean = String(summary || '').trim().slice(0, 400);
    db.prepareCached(`
      INSERT INTO group_memories(scope, summary, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(scope) DO UPDATE SET summary = excluded.summary, updated_at = excluded.updated_at
    `).run(sc, clean, nowMs);
    writeAudit('update', 'group', sc, sc, `更新群画像摘要（${clean.length} 字）`, nowMs);
    return true;
  }

  function getGroupDetail(scope = 'global') {
    if (isClosed()) return { ok: false };
    const sc = String(scope || 'global').trim() || 'global';
    const compatScopes = expandQqCompatibleScopes(sc);
    const scopePlaceholders = compatScopes.map(() => '?').join(', ');
    const meta = getGroupMemory(sc);
    const facts = db.prepareCached(`
      SELECT * FROM memory_facts WHERE scope IN (${scopePlaceholders}) AND archived = 0 AND COALESCE(visibility, 'public') <> 'dm'
      ORDER BY importance DESC, updated_at DESC LIMIT 120
    `).all(...compatScopes);
    const archivedFacts = db.prepareCached(`
      SELECT * FROM memory_facts WHERE scope IN (${scopePlaceholders}) AND archived = 1
      ORDER BY updated_at DESC LIMIT 80
    `).all(...compatScopes);
    return {
      ok: true,
      scope: sc,
      summary: meta.summary,
      updatedAt: meta.updatedAt,
      facts,
      archivedFacts,
    };
  }

  async function replayDlqItem(id, { llmConsolidate = null, llmMemberConsolidate = null, nowMs = Date.now() } = {}) {
    if (isClosed()) return { ok: false, error: 'closed' };
    const row = db.prepareCached(`SELECT * FROM memory_dlq WHERE id = ?`).get(Number(id));
    if (!row) return { ok: false, error: 'dlq_item_not_found' };
    let payload = {};
    try { payload = JSON.parse(row.payload_json || '{}'); } catch {}

    try {
      let factsAdded = 0;
      if (row.task_type === 'sleep_scope_llm') {
        if (typeof llmConsolidate !== 'function') throw new Error('llmConsolidate 未配置');
        const sc = row.scope || payload.scope || '';
        const fw = filterEventsWithAntiFeedbackFirewall(payload.events || []);
        const out = await llmConsolidate({ scope: sc, events: fw.events });
        const privM = /^(?:(?:qq|wechat):)?private:(\d+)/i.exec(sc);
        const isPriv = Boolean(privM);
        const ownerUid = privM ? privM[1] : '';
        for (const f of (Array.isArray(out?.facts) ? out.facts : [])) {
          const gCheck = groundSleepFact(f?.content, fw.events);
          if (!gCheck.ok) {
            writeAudit('ground_reject', 'fact', sc, '', `${gCheck.reason}: ${String(f?.content || '').slice(0, 72)}`, nowMs);
            continue;
          }
          const added = addFact({
            scope: sc,
            kind: 'llm_sleep',
            source: 'sleep_llm',
            category: f.category || '其他',
            factKey: f.factKey || '',
            ownerUid: f.ownerUid || ownerUid,
            visibility: isPriv ? 'dm' : 'public',
            content: f.content,
            hooks: f.hooks,
            quote: gCheck.quote,
            importance: f.importance || 3,
            nowMs,
          });
          if (added.ok && !added.merged) factsAdded += 1;
        }
        if (!isPriv && out?.summary) saveGroupMemory({ scope: sc, summary: out.summary, nowMs });
        if (payload.maxEventId > 0) {
          setWatermark(sc, { lastEventId: payload.maxEventId, lastEventTs: payload.maxEventTs || nowMs, nowMs });
        }
      } else if (row.task_type === 'member_consolidate_llm') {
        const fn = llmMemberConsolidate || llmConsolidate;
        if (typeof fn !== 'function') throw new Error('llmMemberConsolidate 未配置');
        const cr = await consolidateMemberAsync({
          groupId: row.group_id || payload.groupId,
          userId: row.user_id || payload.userId,
          nowMs,
          llmConsolidate: fn,
          recordDlqOnError: false,
        });
        if (cr?.llmFallbackReason) throw new Error(cr.llmFallbackReason);
        factsAdded = Number(cr?.factsAdded) || 0;
      } else {
        throw new Error(`未知 DLQ 任务类型: ${row.task_type}`);
      }

      db.prepareCached(`
        UPDATE memory_dlq SET status = 'replayed', retry_count = retry_count + 1, error_message = '', updated_at = ?
        WHERE id = ?
      `).run(nowMs, Number(id));
      return { ok: true, id: Number(id), factsAdded };
    } catch (err) {
      const msg = String(err?.message ?? err).slice(0, 500);
      db.prepareCached(`
        UPDATE memory_dlq SET retry_count = retry_count + 1, error_message = ?, updated_at = ?
        WHERE id = ?
      `).run(msg, nowMs, Number(id));
      return { ok: false, id: Number(id), error: msg };
    }
  }

  async function replayAllPendingDlq({ llmConsolidate = null, llmMemberConsolidate = null, limit = 20, nowMs = Date.now() } = {}) {
    const items = listDlq({ status: 'pending', limit });
    let replayed = 0;
    let failed = 0;
    const results = [];
    for (const item of items) {
      const r = await replayDlqItem(item.id, { llmConsolidate, llmMemberConsolidate, nowMs });
      results.push(r);
      if (r.ok) replayed += 1;
      else failed += 1;
    }
    return { ok: true, total: items.length, replayed, failed, results };
  }

  function getWikiPage(wikiKey) {
    if (isClosed()) return null;
    const row = db.prepareCached(`SELECT * FROM memory_wiki WHERE wiki_key = ?`).get(String(wikiKey || '').trim());
    if (!row) return null;
    return {
      wikiKey: row.wiki_key,
      kind: row.kind,
      scope: row.scope,
      title: row.title,
      markdown: row.markdown,
      factCount: Number(row.fact_count) || 0,
      version: Number(row.version) || 1,
      updatedAt: Number(row.updated_at) || 0,
    };
  }

  function listWikiPages({ scope = '', kind = '', query = '', includeGroupMembers = true, includeDm = undefined, limit = 50 } = {}) {
    if (isClosed()) return [];
    const cap = Math.min(200, Math.max(1, Math.round(Number(limit) || 50)));
    const cleanScope = String(scope || '').trim();
    const cleanKind = String(kind || '').trim();
    const cleanQuery = String(query || '').trim();
    const isPrivScope = /^(?:(?:qq|wechat):)?private:/i.test(cleanScope);
    const allowDm = includeDm !== undefined ? Boolean(includeDm || isPrivScope) : (!cleanScope || isPrivScope);

    const clauses = [];
    const params = [];
    if (cleanScope) {
      const compatScopes = expandQqCompatibleScopes(cleanScope);
      const scopeHolders = compatScopes.map(() => '?').join(', ');
      const gm = /^(?:(qq|wechat):)?group:(\d+)$/i.exec(cleanScope);
      if (gm && includeGroupMembers !== false) {
        const isWc = (gm[1] || '').toLowerCase() === 'wechat';
        const memberPrefix = isWc ? `member:wechat:${gm[2]}:%` : `member:${gm[2]}:%`;
        clauses.push(`(scope IN (${scopeHolders}) OR wiki_key LIKE ?)`);
        params.push(...compatScopes, memberPrefix);
      } else {
        clauses.push(`scope IN (${scopeHolders})`);
        params.push(...compatScopes);
      }
    }
    if (cleanKind) {
      clauses.push('kind = ?');
      params.push(cleanKind);
    }
    if (!allowDm) {
      clauses.push("scope NOT LIKE 'private:%' AND scope NOT LIKE '%:private:%' AND wiki_key NOT LIKE 'member:private:%' AND wiki_key NOT LIKE 'member:wechat:private:%'");
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const fetchCap = cleanQuery ? Math.max(cap * 3, 120) : cap;
    const rows = db.prepareCached(`SELECT * FROM memory_wiki ${whereSql} ORDER BY updated_at DESC LIMIT ?`).all(...params, fetchCap);

    const mapped = rows.map((row) => ({
      wikiKey: row.wiki_key,
      kind: row.kind,
      scope: row.scope,
      title: row.title,
      markdown: row.markdown,
      factCount: Number(row.fact_count) || 0,
      version: Number(row.version) || 1,
      updatedAt: Number(row.updated_at) || 0,
    }));

    if (!cleanQuery || !mapped.length) {
      return mapped.slice(0, cap);
    }

    const qLow = cleanQuery.toLowerCase();
    const substrHits = [];
    const substrSet = new Set();
    for (const item of mapped) {
      if (`${item.title} ${item.wikiKey} ${item.markdown}`.toLowerCase().includes(qLow)) {
        substrHits.push(item);
        substrSet.add(item.wikiKey);
      }
    }
    const bm25Pool = mapped.filter((item) => !substrSet.has(item.wikiKey));
    const bm25Hits = rankByBm25(bm25Pool, cleanQuery, {
      getText: (it) => `${it.title} ${it.markdown}`,
      minScore: 0.08,
    }).map((r) => r.item);

    return [...substrHits, ...bm25Hits].slice(0, cap);
  }

  function rebuildWikiPages({ nowMs = Date.now(), maxPages = 60 } = {}) {
    if (isClosed()) return 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      const n = synthesizeWikiPagesInTx(nowMs, maxPages);
      db.exec('COMMIT');
      return n;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  function upsertRelation({
    scope = '',
    ownerUid = '',
    targetUid = '',
    targetName = '',
    relation = '',
    note = '',
    nowMs = Date.now(),
  } = {}) {
    if (isClosed()) return { ok: false };
    const cleanOwner = String(ownerUid || '').trim().slice(0, 48);
    const cleanRel = String(relation || '').trim().slice(0, 40);
    const cleanTargetName = String(targetName || '').trim().slice(0, 40);
    const cleanTargetUid = String(targetUid || '').trim().slice(0, 48);
    if (!cleanOwner || !cleanRel || (!cleanTargetName && !cleanTargetUid)) return { ok: false };
    const sc = String(scope || '').trim().slice(0, 64);
    const cleanNote = String(note || '').trim().slice(0, 160);
    const existing = cleanTargetUid
      ? db.prepareCached(`SELECT id FROM member_relations WHERE scope = ? AND owner_uid = ? AND target_uid = ? LIMIT 1`).get(sc, cleanOwner, cleanTargetUid)
      : db.prepareCached(`SELECT id FROM member_relations WHERE scope = ? AND owner_uid = ? AND target_uid = '' AND target_name = ? LIMIT 1`).get(sc, cleanOwner, cleanTargetName);
    if (existing?.id) {
      db.prepareCached(`
        UPDATE member_relations
        SET target_name = CASE WHEN ? <> '' THEN ? ELSE target_name END,
            relation = ?,
            note = CASE WHEN ? <> '' THEN ? ELSE note END,
            updated_at = ?
        WHERE id = ?
      `).run(cleanTargetName, cleanTargetName, cleanRel, cleanNote, cleanNote, nowMs, existing.id);
      writeAudit('update', 'relation', sc, cleanOwner, `${cleanRel} -> ${cleanTargetName || cleanTargetUid}`, nowMs);
      return { ok: true, id: Number(existing.id), updated: true };
    }
    const res = db.prepareCached(`
      INSERT INTO member_relations(scope, owner_uid, target_uid, target_name, relation, note, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(sc, cleanOwner, cleanTargetUid, cleanTargetName, cleanRel, cleanNote, nowMs, nowMs);
    writeAudit('add', 'relation', sc, cleanOwner, `${cleanRel} -> ${cleanTargetName || cleanTargetUid}`, nowMs);
    return { ok: true, id: Number(res.lastInsertRowid) };
  }

  function deleteRelation(id) {
    if (isClosed()) return false;
    const numId = Number(id);
    if (!Number.isSafeInteger(numId) || numId <= 0) return false;
    const res = db.prepareCached(`DELETE FROM member_relations WHERE id = ?`).run(numId);
    if (res.changes > 0) writeAudit('delete', 'relation', '', String(numId), '移除人物关系边');
    return res.changes > 0;
  }

  function listConflicts({ status = 'pending', limit = 40 } = {}) {
    if (isClosed()) return [];
    const lim = Math.min(100, Math.max(1, Number(limit) || 40));
    const st = String(status || 'pending').trim();
    const rows = st === 'all'
      ? db.prepareCached(`SELECT * FROM memory_conflicts ORDER BY created_at DESC, id DESC LIMIT ?`).all(lim)
      : db.prepareCached(`SELECT * FROM memory_conflicts WHERE status = ? ORDER BY created_at DESC, id DESC LIMIT ?`).all(st, lim);
    const getFact = db.prepareCached(`SELECT * FROM memory_facts WHERE id = ?`);
    return rows.map((c) => ({
      id: c.id,
      scope: c.scope,
      ownerUid: c.owner_uid,
      factKey: c.fact_key,
      reason: c.reason,
      status: c.status,
      resolution: c.resolution,
      createdAt: c.created_at,
      resolvedAt: c.resolved_at,
      leftFact: getFact.get(c.left_fact_id) || null,
      rightFact: getFact.get(c.right_fact_id) || null,
    }));
  }

  function resolveConflict({ id, resolution = 'keep_left', nowMs = Date.now() } = {}) {
    if (isClosed()) return { ok: false };
    const numId = Number(id);
    if (!Number.isSafeInteger(numId) || numId <= 0) return { ok: false };
    const c = db.prepareCached(`SELECT * FROM memory_conflicts WHERE id = ?`).get(numId);
    if (!c || c.status !== 'pending') return { ok: false };
    const resMode = String(resolution || '').trim();
    if (!['keep_left', 'keep_right', 'archive_both', 'keep_both'].includes(resMode)) return { ok: false };
    db.exec('SAVEPOINT resolve_memory_conflict');
    try {
      const left = c.left_fact_id;
      const right = c.right_fact_id;
      if (db.prepareCached('SELECT count(*) AS n FROM memory_facts WHERE id IN (?,?) AND archived=0').get(left, right).n !== 2) {
        throw new Error('冲突事实已变更');
      }
      for (const [drop, keep, mode] of [[right, left, 'keep_left'], [left, right, 'keep_right']]) {
        if (resMode !== mode && resMode !== 'archive_both') continue;
        if (!archiveFact(drop, nowMs)) throw new Error('归档失败');
        if (resMode === mode) db.prepareCached('UPDATE memory_facts SET superseded_by=? WHERE id=?').run(keep, drop);
      }
      db.prepareCached(`UPDATE memory_conflicts SET status='resolved', resolution=?, resolved_at=? WHERE id=?`).run(resMode, nowMs, numId);
      writeAudit('resolve', 'conflict', c.scope, String(numId), `冲突裁决 ${resMode} · 左 #${left} · 右 #${right}`, nowMs);
      db.exec('RELEASE resolve_memory_conflict');
      if (resMode.startsWith('keep_') && resMode !== 'keep_both') markHasSupersededFacts();
    } catch (err) {
      db.exec('ROLLBACK TO resolve_memory_conflict; RELEASE resolve_memory_conflict');
      return { ok: false, error: err.message };
    }
    return { ok: true, id: numId, resolution: resMode };
  }

  return {
    upsertWikiPageRow,
    synthesizeWikiPagesInTx,
    enqueueDlq,
    listDlq,
    getDlqStats,
    discardDlqItem,
    replayDlqItem,
    replayAllPendingDlq,
    getWikiPage,
    listWikiPages,
    rebuildWikiPages,
    getWatermark,
    setWatermark,
    listWatermarks,
    upsertRelation,
    deleteRelation,
    getGroupMemory,
    saveGroupMemory,
    getGroupDetail,
    listConflicts,
    resolveConflict,
  };
}
