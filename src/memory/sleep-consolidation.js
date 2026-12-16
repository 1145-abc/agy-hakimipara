/**
 * 猫的记忆 — 夜间 4 阶段记忆巩固、立体画像异步归纳与积压消化子模块 (src/memory/sleep-consolidation.js)
 *
 * 从 src/memory-sqlite.js 无环拆出，承载：
 * - runSleepConsolidation / runSleepConsolidationAsync（去重、衰减裁剪、冲突新替旧、Wiki 沉淀）；
 * - getMemberAffinity / getMemberDetail / collectMemberContextBundle；
 * - consolidateMember / consolidateMemberAsync / flushBacklog。
 */
import {
  tokenizeMultilingual,
} from '../bm25-search.js';
import {
  getAffectionBeijingDate,
  resolveActiveEmotionImprint,
  resolveAffectionStage,
  resolveCompositeRelationshipProfile,
  roundAffectionScore,
  roundDimensionScore,
} from '../affection-system.js';
import {
  buildFactHooks,
  groundSleepFact,
  inferFactValence,
} from '../cat-memory-v20.js';
import {
  AUTO_RULE_RELATIONS,
  STOP_TAGS,
  computeMemberBehaviorStats,
  extractInterestTagsFromTexts,
  extractMemberAliasesFromContext,
  extractMemberFactsFromTexts,
  extractNicknameRoots,
  filterEventsWithAntiFeedbackFirewall,
  isCleanTagToken,
  jaccardBigram,
  normalizeProfileGroupId,
  sanitizeDisplayName,
  summarizeActiveTimeSlot,
} from './text-and-member-heuristics.js';

export function createSleepConsolidationMethods({
  db,
  isClosed,
  markHasSupersededFacts,
  prepareCached,
  isWechatGroupId,
  isPrivateProfileGroupId,
  formatProfileScope,
  getIdentityCluster,
  buildClusterWhereSql,
  isMergedOwner,
  isMergedUser,
  safeParseJsonArray,
  writeAudit,
  stmtInsertFact,
  upsertMemoryFactSegFts,
  syncOwnerFirstEraFactsInTx,
  rebuildWordGraphForScope,
  expandQqCompatibleScopes,
  maybeRecordConflict,
  addFact,
  syncMissingEmbeddings,
  listMemberEvents,
  listAffectionLogs,
  prepareRecallStmt,
  flushTraces,
  upsertWikiPageRow,
  synthesizeWikiPagesInTx,
  enqueueDlq,
  getWikiPage,
  rebuildWikiPages,
  getWatermark,
  setWatermark,
  upsertRelation,
  saveGroupMemory,
  log,
  getEpisodes,
}) {
  /**
   * 夜间 4 阶段记忆巩固引擎（4-Phase Sleep Consolidation）：
   * - 阶段 1 (Deduplicate)：高相似度与同键重复碎片合并累加命中；
   * - 阶段 2 (Decay & Prune)：长周期未触达碎片权重温和衰减 + 30天低权重噪音清理 + L0 裁剪；
   * - 阶段 3 (Conflict Resolve)：对新旧跨度明显、置信权重占优的挂起冲突自动新替旧消解；
   * - 阶段 4 (Wiki Synthesis)：自动汇总沉淀结构化群组/人物/每日纪要 Markdown Wiki 知识页。
   */
  function runSleepConsolidation({ nowMs = Date.now(), maxRawEvents = 8000 } = {}) {
    if (isClosed()) {
      return {
        mergedFacts: 0, prunedFacts: 0, decayedFacts: 0, habitsRolledUp: 0, resolvedConflicts: 0,
        updatedProfiles: 0, wikiPagesUpdated: 0, trimmedEvents: 0,
      };
    }
    getEpisodes().consolidate(nowMs);
    let mergedFacts = 0;
    let prunedFacts = 0;
    let decayedFacts = 0;
    let habitsRolledUp = 0;
    let resolvedConflicts = 0;
    let updatedProfiles = 0;
    let wikiPagesUpdated = 0;
    let trimmedEvents = 0;

    db.exec('BEGIN IMMEDIATE');
    try {
      // 阶段 1：合并同一 scope + visibility 下高相似度重复事实
      const scopes = db.prepareCached(`SELECT DISTINCT scope FROM memory_facts WHERE archived = 0`).all().map((r) => r.scope);
      for (const sc of scopes) {
        const rows = db.prepareCached(`
          SELECT * FROM memory_facts WHERE scope = ? AND archived = 0
          ORDER BY importance DESC, hits DESC, updated_at DESC
        `).all(sc);
        const kept = [];
        for (const r of rows) {
          if (Number(r.no_inject) === 1) {
            kept.push(r);
            continue;
          }
          const dup = kept.find(
            (k) => (k.visibility || 'public') === (r.visibility || 'public')
              && String(k.owner_uid || '').trim() === String(r.owner_uid || '').trim()
              && jaccardBigram(k.content, r.content) >= 0.78,
          );
          if (dup) {
            db.prepareCached(`
              UPDATE memory_facts
              SET hits = hits + ?,
                  intrinsic_weight = MAX(COALESCE(intrinsic_weight, 0), importance, COALESCE(?, 0)),
                  first_era = MAX(COALESCE(first_era, 0), ?),
                  created_at = CASE WHEN created_at > 0 AND ? > 0 THEN MIN(created_at, ?) ELSE MAX(created_at, ?) END,
                  updated_at = MAX(updated_at, ?)
              WHERE id = ?
            `).run(r.hits, Number(r.intrinsic_weight) || Number(r.importance) || 0, Number(r.first_era) || 0, r.created_at, r.created_at, r.created_at, r.updated_at, dup.id);
            db.prepareCached(`DELETE FROM memory_facts WHERE id = ?`).run(r.id);
            try { db.prepareCached(`DELETE FROM memory_embeddings WHERE fact_id = ?`).run(r.id); } catch {}
            mergedFacts += 1;
          } else {
            kept.push(r);
          }
        }
      }

      // 阶段 1.5（v20 episodic -> habit 归纳）：超过 7 天且 >=3 条同主题零散近期经历自动压缩为 1 条长期习惯，源经历软归档并标记 rolled_into
      const episodicCutoff = nowMs - 7 * 24 * 60 * 60 * 1000;
      const oldEpisodics = db.prepareCached(`
        SELECT * FROM memory_facts
        WHERE archived = 0 AND kind = 'episodic' AND COALESCE(rolled_into, 0) = 0
          AND importance <= 3 AND COALESCE(no_inject, 0) = 0 AND created_at <= ?
        ORDER BY created_at ASC
        LIMIT 200
      `).all(episodicCutoff);
      if (oldEpisodics.length >= 3) {
        const buckets = new Map();
        for (const ep of oldEpisodics) {
          const bKey = `${ep.scope}|${ep.visibility || 'public'}|${ep.owner_uid || ''}`;
          if (!buckets.has(bKey)) buckets.set(bKey, []);
          buckets.get(bKey).push(ep);
        }
        for (const [, epRows] of buckets.entries()) {
          if (epRows.length < 3) continue;
          const tokenToRows = new Map();
          for (const ep of epRows) {
            const toks = [...new Set(tokenizeMultilingual(ep.content).filter((t) => isCleanTagToken(t) && t.length >= 2))];
            for (const tk of toks) {
              if (!tokenToRows.has(tk)) tokenToRows.set(tk, []);
              tokenToRows.get(tk).push(ep);
            }
          }
          const sortedThemes = [...tokenToRows.entries()]
            .filter(([, list]) => list.length >= 3)
            .sort((a, b) => b[1].length - a[1].length || b[0].length - a[0].length);
          const consumedIds = new Set();
          for (const [themeTok, list] of sortedThemes) {
            const avail = list.filter((x) => !consumedIds.has(x.id));
            if (avail.length < 3) continue;
            const sampleSnips = avail.slice(-2).map((x) => x.content.slice(0, 26)).join('；');
            const base = avail[avail.length - 1];
            const habitContent = `长期习惯：多次出现与「${themeTok}」相关的日常（例如：${sampleSnips}）`.slice(0, 180);
            const habitHooks = buildFactHooks(habitContent);
            const habitValence = inferFactValence(habitContent);
            const insHabit = stmtInsertFact.run(
              base.scope, 'habit', '生活', '', '', base.owner_uid || '', base.visibility || 'public', 0,
              avail.some((x) => Number(x.first_era) === 1) ? 1 : 0,
              habitContent, habitHooks, '', 3, 4, habitValence, nowMs, nowMs,
            );
            const habitId = Number(insHabit.lastInsertRowid);
            upsertMemoryFactSegFts(habitId, habitContent, '', habitHooks);
            const stmtRoll = db.prepareCached('UPDATE memory_facts SET archived = 1, rolled_into = ?, updated_at = ? WHERE id = ?');
            for (const srcRow of avail) {
              stmtRoll.run(habitId, nowMs, srcRow.id);
              consumedIds.add(srcRow.id);
            }
            habitsRolledUp += 1;
          }
        }
      }

      // 阶段 2：初遇 30 天主人记忆保护对齐 + 双权重解耦时间衰减（保留 intrinsic_weight 供回想解冻）+ 30 天低价值噪音清理
      syncOwnerFirstEraFactsInTx();
      const decayCutoff = nowMs - 21 * 24 * 60 * 60 * 1000;
      const decRes = db.prepareCached(`
        UPDATE memory_facts
        SET intrinsic_weight = CASE WHEN COALESCE(intrinsic_weight, 0) > 0 THEN intrinsic_weight ELSE importance END,
            importance = importance - 1
        WHERE importance BETWEEN 3 AND 4 AND hits <= 1 AND updated_at < ?
          AND archived = 0 AND COALESCE(no_inject, 0) = 0 AND COALESCE(first_era, 0) = 0
      `).run(decayCutoff);
      decayedFacts += Number(decRes.changes) || 0;

      const staleCutoff = nowMs - 30 * 24 * 60 * 60 * 1000;
      const delRes = db.prepareCached(`
        DELETE FROM memory_facts
        WHERE importance <= 2 AND COALESCE(intrinsic_weight, 0) < 4 AND hits <= 1 AND updated_at < ?
          AND archived = 0 AND COALESCE(no_inject, 0) = 0 AND COALESCE(first_era, 0) = 0
      `).run(staleCutoff);
      prunedFacts += Number(delRes.changes) || 0;

      try {
        db.prepareCached(`DELETE FROM memory_conflicts WHERE left_fact_id NOT IN (SELECT id FROM memory_facts) OR right_fact_id NOT IN (SELECT id FROM memory_facts)`).run();
      } catch {}

      // 阶段 3：陈旧挂起冲突自动消解（新事实比旧事实晚 >=7 天且重要性不低于旧事实，自动采纳新事实并记录 superseded_by）
      const pendingConflicts = db.prepareCached(`
        SELECT c.id, c.scope, c.left_fact_id, c.right_fact_id,
               l.importance AS l_imp, l.hits AS l_hits, l.updated_at AS l_ts,
               r.importance AS r_imp, r.hits AS r_hits, r.updated_at AS r_ts
        FROM memory_conflicts c
        JOIN memory_facts l ON l.id = c.left_fact_id
        JOIN memory_facts r ON r.id = c.right_fact_id
        WHERE c.status = 'pending' AND l.archived = 0 AND r.archived = 0
        LIMIT 50
      `).all();
      const MIN_SUPERSEDE_GAP_MS = 7 * 24 * 60 * 60 * 1000;
      for (const cf of pendingConflicts) {
        const rNewer = (Number(cf.r_ts) - Number(cf.l_ts)) >= MIN_SUPERSEDE_GAP_MS && Number(cf.r_imp) >= Number(cf.l_imp);
        const lNewer = (Number(cf.l_ts) - Number(cf.r_ts)) >= MIN_SUPERSEDE_GAP_MS && Number(cf.l_imp) >= Number(cf.r_imp);
        if (rNewer || lNewer) {
          const dropId = rNewer ? cf.left_fact_id : cf.right_fact_id;
          const keepId = rNewer ? cf.right_fact_id : cf.left_fact_id;
          const resLabel = rNewer ? 'auto_keep_right' : 'auto_keep_left';
          db.prepareCached(`UPDATE memory_facts SET archived = 1, superseded_by = ?, updated_at = ? WHERE id = ?`).run(keepId, nowMs, dropId);
          db.prepareCached(`UPDATE memory_conflicts SET status = ?, resolved_at = ? WHERE id = ?`).run(resLabel, nowMs, cf.id);
          markHasSupersededFacts();
          resolvedConflicts += 1;
        }
      }

      // 根据 L0 最近非自身对话提炼群友高频兴趣标签补充到 L2 画像
      const activeMembers = db.prepareCached(`
        SELECT DISTINCT group_id, user_id FROM raw_events
        WHERE is_self = 0 AND group_id <> '' AND user_id <> ''
        ORDER BY created_at DESC LIMIT 80
      `).all();
      for (const pair of activeMembers) {
        const msgs = db.prepareCached(`
          SELECT text FROM raw_events WHERE group_id = ? AND user_id = ? AND is_self = 0
          ORDER BY created_at DESC LIMIT 60
        `).all(pair.group_id, pair.user_id).map((m) => m.text);
        const tags = extractInterestTagsFromTexts(msgs, 5);
        const cur = db.prepareCached(`SELECT nickname, tags_json, aliases_json FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(pair.group_id, pair.user_id);
        if (cur) {
          const cleanOld = safeParseJsonArray(cur.tags_json, 8).filter((t) => isCleanTagToken(t));
          const mergedTags = [...new Set([...cleanOld, ...tags])].slice(0, 6);
          if (JSON.stringify(mergedTags) !== (cur.tags_json || '[]')) {
            db.prepareCached(`UPDATE member_profiles SET tags_json = ?, updated_at = ? WHERE group_id = ? AND user_id = ?`)
              .run(JSON.stringify(mergedTags), nowMs, pair.group_id, pair.user_id);
            updatedProfiles += 1;
          }
        }
      }

      // 阶段 4：自动汇总生成人物 / 群组 / 日记结构化 Markdown Wiki 知识页
      wikiPagesUpdated = synthesizeWikiPagesInTx(nowMs, 40);

      // 裁剪过旧的 L0 原始流，保留最近 maxRawEvents 条
      const cntRow = db.prepareCached(`SELECT COUNT(*) AS cnt FROM raw_events`).get();
      const total = Number(cntRow?.cnt) || 0;
      const keepLimit = Math.max(200, Number(maxRawEvents) || 3000);
      if (total > keepLimit) {
        const cutoffRow = db.prepareCached(`
          SELECT id FROM raw_events ORDER BY id DESC LIMIT 1 OFFSET ?
        `).get(keepLimit - 1);
        if (cutoffRow?.id) {
          const trimRes = db.prepareCached(`DELETE FROM raw_events WHERE id < ?`).run(cutoffRow.id);
          trimmedEvents += Number(trimRes.changes) || 0;
        }
      }

      db.prepareCached(`
        INSERT INTO sleep_runs(ran_at, merged_facts, pruned_facts, updated_profiles, trimmed_events)
        VALUES (?, ?, ?, ?, ?)
      `).run(nowMs, mergedFacts, prunedFacts, updatedProfiles, trimmedEvents);

      try {
        db.prepareCached(`DELETE FROM memory_embeddings WHERE fact_id NOT IN (SELECT id FROM memory_facts)`).run();
      } catch {}

      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }

    let wordGraphsUpdated = 0;
    try {
      const wgScopes = db.prepareCached(`
        SELECT scope, COUNT(*) AS cnt FROM raw_events
        WHERE is_self = 0 AND scope <> ''
        GROUP BY scope HAVING cnt >= 6
        ORDER BY MAX(created_at) DESC LIMIT 8
      `).all();
      for (const row of wgScopes) {
        rebuildWordGraphForScope(row.scope, { nowMs });
        wordGraphsUpdated += 1;
      }
    } catch {}

    log(`[memory-sqlite] 夜间 4 阶段 Sleep 整理完成: 合并=${mergedFacts}, 归纳习惯=${habitsRolledUp}, 衰减=${decayedFacts}, 清理=${prunedFacts}, 消解冲突=${resolvedConflicts}, 画像=${updatedProfiles}, Wiki=${wikiPagesUpdated}, 词图=${wordGraphsUpdated}, 裁剪L0=${trimmedEvents}`);
    return {
      ranAt: nowMs,
      mergedFacts,
      prunedFacts,
      decayedFacts,
      habitsRolledUp,
      resolvedConflicts,
      updatedProfiles,
      wikiPagesUpdated,
      wordGraphsUpdated,
      trimmedEvents,
    };
  }

  async function runSleepConsolidationAsync({
    nowMs = Date.now(),
    maxRawEvents = 8000,
    llmConsolidate = null,
    embedFn = null,
    embedModel = '',
    maxScopes = 4,
    batchSize = 45,
    maxBatchesPerScope = 2,
    offThreadSanitizeFn = null,
  } = {}) {
    const base = runSleepConsolidation({ nowMs, maxRawEvents });
    if (isClosed()) {
      return {
        ...base,
        llmFactsAdded: 0,
        llmScopesProcessed: 0,
        watermarkBatchesAdvanced: 0,
        diariesUpdated: 0,
        embeddingsSynced: 0,
        dlqEnqueued: 0,
        firewallDropped: 0,
        groundingDropped: 0,
      };
    }

    let llmFactsAdded = 0;
    let llmScopesProcessed = 0;
    let watermarkBatchesAdvanced = 0;
    let diariesUpdated = 0;
    let dlqEnqueued = 0;
    let firewallDropped = 0;
    let groundingDropped = 0;

    if (typeof llmConsolidate === 'function') {
      const firstRunWindowMs = nowMs - 7 * 24 * 60 * 60 * 1000;
      const scopeCap = Math.min(10, Math.max(1, Math.round(Number(maxScopes) || 4)));
      const sliceLimit = Math.min(120, Math.max(15, Math.round(Number(batchSize) || 60)));
      const batchCap = Math.min(5, Math.max(1, Math.round(Number(maxBatchesPerScope) || 2)));

      const candidateScopes = db.prepareCached(`
        SELECT r.scope,
               COALESCE(w.last_event_id, 0) AS wm_id,
               COUNT(*) AS pending_cnt
        FROM raw_events r
        LEFT JOIN memory_watermarks w ON w.scope = r.scope
        WHERE r.is_self = 0
          AND r.id > COALESCE(w.last_event_id, 0)
          AND (COALESCE(w.last_event_id, 0) > 0 OR r.created_at >= ?)
          AND (
            r.scope LIKE 'group:%' OR r.scope LIKE 'private:%'
            OR r.scope LIKE 'qq:group:%' OR r.scope LIKE 'qq:private:%'
            OR r.scope LIKE 'wechat:group:%' OR r.scope LIKE 'wechat:private:%'
          )
        GROUP BY r.scope
        HAVING pending_cnt >= 4
        ORDER BY pending_cnt DESC
        LIMIT ?
      `).all(firstRunWindowMs, scopeCap);

      for (const row of candidateScopes) {
        const sc = String(row.scope || '').trim();
        if (!sc) continue;
        let cursorId = Math.max(Number(row.wm_id) || 0, getWatermark(sc)?.lastEventId || 0);
        if (cursorId <= 0) {
          const anchor = db.prepareCached(`
            SELECT id FROM raw_events
            WHERE scope = ? AND created_at >= ?
            ORDER BY id DESC LIMIT 1 OFFSET 239
          `).get(sc, firstRunWindowMs);
          if (anchor?.id) cursorId = Math.max(0, Number(anchor.id) - 1);
        }

        let scopeProcessed = false;
        for (let bIdx = 0; bIdx < batchCap; bIdx += 1) {
          const rawEvents = db.prepareCached(`
            SELECT id, user_id AS userId, nickname, text, is_self AS isSelf, created_at AS createdAt
            FROM raw_events
            WHERE scope = ? AND id > ? AND (? > 0 OR created_at >= ?)
            ORDER BY id ASC
            LIMIT ?
          `).all(sc, cursorId, cursorId, firstRunWindowMs, sliceLimit);

          if (!rawEvents.length) break;
          const nonSelfInSlice = rawEvents.filter((e) => !e.isSelf).length;
          // A long run of self messages must not permanently block later human messages.
          if (nonSelfInSlice < (bIdx === 0 ? 4 : 3) && rawEvents.length < sliceLimit) break;

          const maxEventId = Number(rawEvents[rawEvents.length - 1].id) || 0;
          const maxEventTs = Number(rawEvents[rawEvents.length - 1].createdAt) || nowMs;

          let events = [];
          if (typeof offThreadSanitizeFn === 'function') {
            try {
              const off = await offThreadSanitizeFn(rawEvents);
              events = Array.isArray(off?.events) ? off.events : [];
              firewallDropped += Number(off?.strippedSelfSpeculation) || 0;
            } catch {
              const fw = filterEventsWithAntiFeedbackFirewall(rawEvents);
              events = fw.events;
              firewallDropped += fw.droppedBotMessages;
            }
          } else {
            const fw = filterEventsWithAntiFeedbackFirewall(rawEvents);
            events = fw.events;
            firewallDropped += fw.droppedBotMessages;
          }
          if (!events.some((e) => !e.isSelf)) {
            setWatermark(sc, { lastEventId: maxEventId, lastEventTs: maxEventTs, nowMs });
            cursorId = maxEventId;
            continue;
          }

          try {
            const out = await llmConsolidate({ scope: sc, events });
            if (!scopeProcessed) {
              llmScopesProcessed += 1;
              scopeProcessed = true;
            }
            const privM = /^(?:(?:qq|wechat):)?private:(\d+)/i.exec(sc);
            const isPriv = Boolean(privM);
            const ownerUid = privM ? privM[1] : '';
            const batchFacts = [];
            for (const f of (Array.isArray(out?.facts) ? out.facts : [])) {
              const gCheck = groundSleepFact(f?.content, events);
              if (!gCheck.ok) {
                groundingDropped += 1;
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
              if (added.ok && !added.merged) llmFactsAdded += 1;
              if (added.ok && f.content) batchFacts.push(f);
            }
            if (!isPriv && out?.summary) {
              saveGroupMemory({ scope: sc, summary: out.summary, nowMs });
            }

            if (out?.summary || batchFacts.length > 0) {
              const diaryDate = getAffectionBeijingDate(maxEventTs || nowMs);
              const diaryKey = `diary:${sc}:${diaryDate}`;
              const prevDiary = getWikiPage(diaryKey);
              const sectionLines = [
                `<!-- llm-diary -->`,
                `# ${diaryDate} · ${isPriv ? '私聊日记' : '群聊纪要'} (${sc})`,
                '',
                out?.summary ? `## 阶段对话纪要\n${String(out.summary).trim()}\n` : '',
                batchFacts.length
                  ? `## 新提炼事实\n${batchFacts.map((bf) => `- [${bf.category || '记录'}${bf.factKey ? ` · ${bf.factKey}` : ''}] ${bf.content}`).join('\n')}\n`
                  : '',
              ].filter(Boolean);
              const mergedMd = (prevDiary && prevDiary.markdown && prevDiary.markdown.includes('<!-- llm-diary -->'))
                ? `${prevDiary.markdown.trim()}\n\n### 增量批次 (#${maxEventId})\n${out?.summary ? `${String(out.summary).trim()}\n` : ''}${batchFacts.map((bf) => `- ${bf.content}`).join('\n')}`.slice(0, 4000)
                : sectionLines.join('\n');
              if (upsertWikiPageRow({
                wikiKey: diaryKey,
                kind: 'diary',
                scope: sc,
                title: `${diaryDate} · ${isPriv ? '私聊日记' : '群聊纪要'} (${sc})`,
                markdown: mergedMd,
                factCount: (prevDiary?.factCount || 0) + batchFacts.length,
                nowMs,
              })) {
                diariesUpdated += 1;
              }
            }

            setWatermark(sc, { lastEventId: maxEventId, lastEventTs: maxEventTs, nowMs });
            watermarkBatchesAdvanced += 1;
            cursorId = maxEventId;
          } catch (err) {
            const errMsg = err?.message ?? String(err);
            const dlqRes = enqueueDlq({
              taskType: 'sleep_scope_llm',
              scope: sc,
              payload: { scope: sc, events, maxEventId, maxEventTs },
              errorMessage: errMsg,
              nowMs,
            });
            if (dlqRes.ok) dlqEnqueued += 1;
            log(`[memory-sqlite] Sleep LLM 归纳会话 ${sc} 失败，水位保持在 #${cursorId}，已转入 DLQ (#${dlqRes.id ?? '?'}): ${errMsg}`);
            break;
          }
        }
      }
      if (llmFactsAdded > 0 || diariesUpdated > 0) {
        try { rebuildWikiPages({ nowMs, maxPages: 30 }); } catch {}
      }
    }

    let embeddingsSynced = 0;
    if (typeof embedFn === 'function') {
      const syncRes = await syncMissingEmbeddings({ embedFn, modelName: embedModel, limit: 60 });
      embeddingsSynced = syncRes.embedded || 0;
    }

    return {
      ...base,
      llmFactsAdded,
      llmScopesProcessed,
      watermarkBatchesAdvanced,
      diariesUpdated,
      embeddingsSynced,
      dlqEnqueued,
      firewallDropped,
      groundingDropped,
    };
  }

  function getMemberAffinity(groupId, userId) {
    if (isClosed()) return 20;
    const row = prepareRecallStmt('SELECT affinity FROM member_profiles WHERE group_id=? AND user_id=?')
      .get(normalizeProfileGroupId(groupId), String(userId));
    return row ? roundAffectionScore(row.affinity) : 20;
  }

  function getMemberDetail({ groupId = '', userId = '' } = {}) {
    if (isClosed()) return { ok: false };
    const gid = normalizeProfileGroupId(groupId);
    const rawUid = String(userId || '').trim();
    const uid = rawUid.startsWith('name:') ? rawUid : (rawUid.replace(/\D/g, '') || rawUid);
    if (!gid || !uid) return { ok: false };
    const isWc = isWechatGroupId(gid);
    const wcFlag = isWc ? 1 : 0;
    const isPriv = isPrivateProfileGroupId(gid);
    const privGid = isWc ? 'wechat:private' : 'private';
    const scopeKey = formatProfileScope(gid, uid);
    const { members: clusterMembers, link: idLink } = getIdentityCluster(uid, isWc);
    const linkedIdentity = idLink
      ? {
          id: idLink.id,
          label: idLink.label || '',
          isOwner: Boolean(idLink.isOwner),
          qq: idLink.qq,
          wechat: idLink.wechat,
          peerUid: isWc ? idLink.qq : idLink.wechat,
          peerPlatform: isWc ? 'qq' : 'wechat',
        }
      : null;
    const profRow = db.prepareCached(`SELECT * FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(gid, uid);
    const privRow = !isPriv
      ? db.prepareCached(`SELECT dm_nickname, dm_relation, dm_summary FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(privGid, uid)
      : null;
    const profile = profRow
      ? {
          groupId: profRow.group_id,
          userId: profRow.user_id,
          nickname: sanitizeDisplayName(profRow.nickname, 40),
          summary: profRow.summary,
          tags: safeParseJsonArray(profRow.tags_json, 8),
          aliases: safeParseJsonArray(profRow.aliases_json, 8),
          relation: profRow.relation || '',
          dmNickname: sanitizeDisplayName(privRow?.dm_nickname || profRow.dm_nickname, 40),
          dmRelation: privRow?.dm_relation || profRow.dm_relation || '',
          dmSummary: privRow?.dm_summary || profRow.dm_summary || '',
          jokes: safeParseJsonArray(profRow.jokes_json, 12),
          archivedJokes: safeParseJsonArray(profRow.archived_jokes_json, 30),
          msgCount: profRow.msg_count,
          interactionCount: profRow.interaction_count,
          affinity: roundAffectionScore(profRow.affinity),
          trust: roundDimensionScore(profRow.trust),
          intimacy: roundDimensionScore(profRow.intimacy),
          affinityLocked: Boolean(profRow.affinity_locked),
          affinityNote: profRow.affinity_note || '',
          affinityUpdatedAt: Number(profRow.affinity_updated_at) || 0,
          affinityStage: resolveAffectionStage(profRow.affinity),
          compositeProfile: resolveCompositeRelationshipProfile({
            affinity: profRow.affinity,
            trust: profRow.trust,
            intimacy: profRow.intimacy,
          }),
          streakDays: Number(profRow.streak_days) || 0,
          activeImprint: resolveActiveEmotionImprint(profRow.emotion_imprint_json),
          milestones: safeParseJsonArray(profRow.milestones_json, 12),
          isOwnerMerged: isMergedOwner(profRow.user_id, isWc),
          isAffectionMerged: isMergedUser(profRow.user_id, isWc),
          linkedIdentity,
          lastSeenAt: profRow.last_seen_at,
          updatedAt: profRow.updated_at,
        }
      : null;

    const dmScope = isWc ? `wechat:private:${uid}` : `private:${uid}`;
    const dmScopes = [...new Set([
      ...(isWc ? [dmScope] : [dmScope, `qq:private:${uid}`]),
      ...(linkedIdentity
        ? (isWc ? [`private:${linkedIdentity.peerUid}`, `qq:private:${linkedIdentity.peerUid}`] : [`wechat:private:${linkedIdentity.peerUid}`])
        : []),
      ...(linkedIdentity?.isOwner ? ['desktop:pet'] : []),
    ])];
    const dmPlaceholders = dmScopes.map(() => '?').join(', ');
    const factOwnerWhere = buildClusterWhereSql(clusterMembers, 'owner_uid', 'scope');

    const publicFacts = db.prepareCached(`
      SELECT * FROM memory_facts
      WHERE archived = 0 AND COALESCE(visibility, 'public') <> 'dm' AND scope NOT LIKE 'private:%' AND scope NOT LIKE '%:private:%' AND LOWER(scope) <> 'desktop:pet'
        AND ${factOwnerWhere.sql}
      ORDER BY CASE WHEN scope = ? THEN 0 ELSE 1 END, importance DESC, updated_at DESC
      LIMIT 80
    `).all(...factOwnerWhere.args, scopeKey);

    const dmFacts = db.prepareCached(`
      SELECT * FROM memory_facts
      WHERE archived = 0
        AND (
          scope IN (${dmPlaceholders})
          OR (visibility = 'dm' AND ${factOwnerWhere.sql})
        )
      ORDER BY importance DESC, updated_at DESC
      LIMIT 80
    `).all(...dmScopes, ...factOwnerWhere.args);

    const archivedFacts = db.prepareCached(`
      SELECT * FROM memory_facts
      WHERE archived = 1
        AND (${factOwnerWhere.sql} OR (scope IN (${dmPlaceholders}) AND COALESCE(owner_uid, '') = ''))
      ORDER BY updated_at DESC LIMIT 60
    `).all(...factOwnerWhere.args, ...dmScopes);

    const relOwnerWhere = buildClusterWhereSql(clusterMembers, 'owner_uid', 'scope');
    const relations = isPriv
      ? db.prepareCached(`
          SELECT * FROM member_relations
          WHERE ${relOwnerWhere.sql}
          ORDER BY updated_at DESC, id DESC LIMIT 40
        `).all(...relOwnerWhere.args)
      : db.prepareCached(`
          SELECT * FROM member_relations
          WHERE owner_uid = ? AND (scope = ? OR scope = 'global' OR scope = '')
          ORDER BY updated_at DESC, id DESC LIMIT 40
        `).all(uid, scopeKey);

    flushTraces();
    const recalls = db.prepareCached(`
      SELECT * FROM memory_recalls WHERE speaker_id = ? OR scope IN (${dmPlaceholders})
      ORDER BY created_at DESC, id DESC LIMIT 30
    `).all(uid, ...dmScopes);

    const audits = db.prepareCached(`
      SELECT * FROM memory_audits
      WHERE target_id = ?
         OR target_id = ?
         OR scope = ?
         OR (target_type = 'fact' AND target_id IN (
               SELECT CAST(id AS TEXT) FROM memory_facts WHERE owner_uid = ? OR scope = ?
             ))
         OR (target_type = 'relation' AND target_id IN (
               SELECT CAST(id AS TEXT) FROM member_relations WHERE owner_uid = ?
             ))
      ORDER BY created_at DESC, id DESC LIMIT 40
    `).all(uid, `${gid}:${uid}`, dmScope, uid, dmScope, uid);

    const events = listMemberEvents({ groupId: gid, userId: uid, limit: 30 });
    const ctxBundle = collectMemberContextBundle({
      groupId: gid,
      userId: uid,
      nickname: profile?.nickname || '',
      ownLimit: 80,
      contextLimit: 80,
    });
    const behaviorStats = computeMemberBehaviorStats({
      ownEvents: ctxBundle.ownEvents,
      contextEvents: ctxBundle.mentionEvents,
      uid,
    });
    const affectionLogs = listAffectionLogs({ groupId: gid, userId: uid, limit: 30 });
    return {
      ok: true,
      linkedIdentity,
      profile,
      publicFacts,
      dmFacts,
      archivedFacts,
      relations,
      recalls,
      audits,
      affectionLogs,
      events,
      behaviorStats,
    };
  }

  function collectMemberContextBundle({
    groupId = '',
    userId = '',
    nickname = '',
    ownLimit = 60,
    contextLimit = 85,
  } = {}) {
    if (isClosed()) return { ownEvents: [], mentionEvents: [], dialogueEvents: [], peerDirectory: [] };
    const gid = normalizeProfileGroupId(groupId);
    const rawUid = String(userId || '').trim();
    const uid = rawUid.startsWith('name:') ? rawUid : (rawUid.replace(/\D/g, '') || rawUid);
    if (!gid || !uid) return { ownEvents: [], mentionEvents: [], dialogueEvents: [], peerDirectory: [] };

    const ownEvents = listMemberEvents({ groupId: gid, userId: uid, limit: ownLimit }).filter((m) => !m.isSelf);
    const mapRow = (r) => ({
      id: Number(r.id) || 0,
      scope: String(r.scope || ''),
      groupId: String(r.group_id || ''),
      userId: String(r.user_id || ''),
      nickname: sanitizeDisplayName(r.nickname, 40),
      text: String(r.text || ''),
      isSelf: Boolean(r.is_self),
      createdAt: Number(r.created_at) || 0,
    });

    if (isPrivateProfileGroupId(gid)) {
      const dmScope = isWechatGroupId(gid) ? `wechat:private:${uid}` : `private:${uid}`;
      const dmRows = db.prepareCached(`
        SELECT id, scope, group_id, user_id, nickname, text, is_self, created_at
        FROM raw_events
        WHERE scope = ? OR (group_id = ? AND user_id = ?)
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      `).all(dmScope, gid, uid, contextLimit).map(mapRow).reverse();
      return {
        ownEvents,
        mentionEvents: dmRows.filter((e) => e.userId !== uid),
        dialogueEvents: dmRows,
        peerDirectory: [],
      };
    }

    const byId = new Map();
    for (const ev of ownEvents) {
      if (ev.id) byId.set(ev.id, ev);
    }

    // 1. 拉取本人最近 24 条发言前后的紧邻群聊上下文，还原真实问答与吐槽链路
    const stmtAround = db.prepareCached(`
      SELECT id, scope, group_id, user_id, nickname, text, is_self, created_at
      FROM raw_events
      WHERE group_id = ? AND id BETWEEN ? AND ?
      ORDER BY id ASC
    `);
    for (const ev of ownEvents.slice(0, 24)) {
      if (!ev.id) continue;
      const nearby = stmtAround.all(gid, Math.max(1, ev.id - 2), ev.id + 3).map(mapRow);
      for (const n of nearby) {
        if (Math.abs((n.createdAt || 0) - (ev.createdAt || 0)) <= 20 * 60 * 1000) {
          byId.set(n.id, n);
        }
      }
    }

    // 2. 拉取群里 @TA、提及 TA 昵称词根或呼唤明确称呼外号的消息（严禁裸单字 LIKE '%字%' 误捞无关群友对话挤掉本人发言）
    const cleanNick = sanitizeDisplayName(nickname, 40);
    const { phrases, chars } = extractNicknameRoots(cleanNick);
    const likePatterns = new Set();
    const escLike = (s) => String(s || '').replace(/[\\%_]/g, '\\$&');
    if (uid && /^\d+$/.test(uid)) likePatterns.add(`%${uid}%`);
    if (cleanNick && cleanNick.length >= 2) likePatterns.add(`%${escLike(cleanNick.slice(0, 10))}%`);
    for (const p of phrases) {
      if (p.length >= 2) likePatterns.add(`%${escLike(p)}%`);
    }
    const GENERIC_PREFIX_SUFFIX_CHARS = new Set([...'的了是一人大小老阿哥姐子儿我你他她它']);
    for (const ch of chars) {
      if (GENERIC_PREFIX_SUFFIX_CHARS.has(ch)) continue;
      for (const suf of ['哥', '姐', '神', '总', '佬', '皇', '帝', '宝', '酱']) {
        likePatterns.add(`%${escLike(ch + suf)}%`);
      }
      for (const pre of ['老', '阿', '小', '大']) {
        likePatterns.add(`%${escLike(pre + ch)}%`);
      }
      if (likePatterns.size >= 14) break;
    }

    const coreIds = new Set(byId.keys());
    const mentionMap = new Map();
    const patArr = [...likePatterns].slice(0, 14);
    if (patArr.length > 0) {
      const orSql = patArr.map(() => "text LIKE ? ESCAPE '\\'").join(' OR ');
      const mentionRows = db.prepareCached(`
        SELECT id, scope, group_id, user_id, nickname, text, is_self, created_at
        FROM raw_events
        WHERE group_id = ? AND user_id <> ? AND (${orSql})
        ORDER BY id DESC
        LIMIT 30
      `).all(gid, uid, ...patArr).map(mapRow);
      for (const m of mentionRows) {
        mentionMap.set(m.id, m);
      }
    }

    // 保底锁定目标成员本人的发言及紧邻上下文窗口，剩余配额再填入提及消息，严防他人消息把本人发言挤出窗口
    const coreEvents = [...coreIds].map((id) => byId.get(id)).filter(Boolean)
      .sort((a, b) => (a.id - b.id) || (a.createdAt - b.createdAt))
      .slice(-contextLimit);
    const mergedMap = new Map(coreEvents.map((e) => [e.id, e]));
    if (mergedMap.size < contextLimit) {
      for (const m of mentionMap.values()) {
        if (mergedMap.size >= contextLimit) break;
        if (!mergedMap.has(m.id)) mergedMap.set(m.id, m);
      }
    }
    const dialogueEvents = [...mergedMap.values()]
      .sort((a, b) => (a.id - b.id) || (a.createdAt - b.createdAt))
      .slice(-contextLimit);

    const peerMap = new Map();
    for (const ev of dialogueEvents) {
      if (ev.isSelf || !ev.userId || ev.userId === uid || !/^\d{5,20}$/.test(ev.userId)) continue;
      if (!peerMap.has(ev.userId) && ev.nickname) {
        peerMap.set(ev.userId, ev.nickname);
      }
    }
    const peerDirectory = [...peerMap.entries()].slice(0, 16).map(([peerUid, peerNick]) => ({
      userId: peerUid,
      nickname: peerNick,
    }));

    return {
      ownEvents,
      mentionEvents: [...mentionMap.values()],
      dialogueEvents,
      peerDirectory,
    };
  }

  function consolidateMember({
    groupId = '',
    userId = '',
    nowMs = Date.now(),
    llmResult = null,
    forceOverwrite = false,
  } = {}) {
    if (isClosed()) return { ok: false, tagsAdded: 0 };
    const gid = normalizeProfileGroupId(groupId);
    const rawUid = String(userId || '').trim();
    const uid = rawUid.startsWith('name:') ? rawUid : (rawUid.replace(/\D/g, '') || rawUid);
    if (!gid || !uid) return { ok: false, tagsAdded: 0 };
    const cur = db.prepareCached(`
      SELECT nickname, relation, relation_source, aliases_json, tags_json, summary, summary_source, jokes_json, archived_jokes_json,
             dm_relation, dm_relation_source, dm_summary, dm_summary_source, msg_count, interaction_count, affinity
      FROM member_profiles WHERE group_id = ? AND user_id = ?
    `).get(gid, uid);
    if (!cur) return { ok: false, tagsAdded: 0 };

    const isPrivate = isPrivateProfileGroupId(gid);
    const ctxBundle = collectMemberContextBundle({
      groupId: gid,
      userId: uid,
      nickname: cur.nickname || '',
      ownLimit: 80,
      contextLimit: 85,
    });
    const events = ctxBundle.ownEvents;
    const msgs = events.map((m) => m.text);
    const timestamps = events.map((m) => m.createdAt || m.ts);

    // 1. 清洗旧标签 + 合并 LLM / 规则提取出的兴趣标签（LLM 有结果时优先采用 LLM 标签，避免机械分词喧宾夺主）
    const oldTags = safeParseJsonArray(cur.tags_json, 8);
    const cleanOldTags = oldTags.filter((t) => isCleanTagToken(t));
    const dirtyTagsRemoved = oldTags.length - cleanOldTags.length;
    const llmTags = Array.isArray(llmResult?.tags)
      ? llmResult.tags.map((t) => String(t || '').trim()).filter((t) => isCleanTagToken(t))
      : [];
    const ruleTags = extractInterestTagsFromTexts(msgs, 5);
    const tagPool = llmTags.length >= 2
      ? [...llmTags, ...cleanOldTags, ...ruleTags.slice(0, 2)]
      : [...cleanOldTags, ...llmTags, ...ruleTags];
    const dedupedTags = [];
    for (const t of tagPool) {
      const low = t.toLowerCase();
      if (dedupedTags.some((x) => x.toLowerCase() === low)) continue;
      // 若已有更具体完整标签包含该短词（如已有「IMAX观影」则跳过孤立旧词「imax」），避免同义冗余
      if (dedupedTags.some((x) => x.length > t.length && x.toLowerCase().includes(low))) continue;
      // 若新词本身比已入列短词更完整，替换掉短词
      const subIdx = dedupedTags.findIndex((x) => t.length > x.length && low.includes(x.toLowerCase()));
      if (subIdx >= 0) {
        dedupedTags[subIdx] = t;
      } else {
        dedupedTags.push(t);
      }
    }
    const mergedTags = dedupedTags.slice(0, 8);
    const oldTagSet = new Set(cleanOldTags);
    const tagsAdded = mergedTags.filter((t) => !oldTagSet.has(t)).length;

    // 2. 合并别名/称呼（结合 LLM 识别 + 群聊上下文高频称呼如「圣哥」「大圣」）与共同梗
    const cleanNick = sanitizeDisplayName(cur.nickname, 40);
    const oldAliases = safeParseJsonArray(cur.aliases_json, 8)
      .map((a) => String(a || '').trim())
      .filter((a) => a && a !== cleanNick && !STOP_TAGS.has(a.toLowerCase()));
    const llmAliases = Array.isArray(llmResult?.aliases)
      ? llmResult.aliases
        .map((a) => String(a || '').trim().slice(0, 24))
        .filter((a) => a && a !== cleanNick && !/^(?:哈基米|猫猫|猫娘|机器人)$/.test(a))
      : [];
    const ruleAliases = extractMemberAliasesFromContext({
      nickname: cleanNick,
      ownTexts: msgs,
      contextEvents: ctxBundle.dialogueEvents.filter((e) => e.userId !== uid),
      limit: 5,
    });
    const mergedAliases = [...new Set([...oldAliases, ...llmAliases, ...ruleAliases])].slice(0, 8);
    const oldAliasSet = new Set(oldAliases);
    const aliasesAdded = mergedAliases.filter((a) => !oldAliasSet.has(a)).length;

    const oldJokes = safeParseJsonArray(cur.jokes_json, 12);
    const archivedJokeSet = new Set(safeParseJsonArray(cur.archived_jokes_json, 30));
    const llmJokes = Array.isArray(llmResult?.jokes)
      ? llmResult.jokes.map((j) => String(j || '').trim().slice(0, 80)).filter((j) => j.length >= 2 && !archivedJokeSet.has(j))
      : [];
    const mergedJokes = [...new Set([...oldJokes, ...llmJokes])].slice(0, 12);
    const jokesAdded = Math.max(0, mergedJokes.length - oldJokes.length);

    // 3. 客观事实与偏好（支持长期特征 fact 与短期事件 episodic）：LLM 提炼优先 + 0 Token 自述兜底
    const scope = formatProfileScope(gid, uid);
    const visibility = isPrivate ? 'dm' : 'public';
    const llmFactList = Array.isArray(llmResult?.facts) ? llmResult.facts : [];
    const llmFactSet = new Set(llmFactList);
    const candidateFacts = [
      ...llmFactList,
      ...extractMemberFactsFromTexts(msgs, 4),
    ];
    let factsAdded = 0;
    let groundingDropped = 0;
    const groundingCorpus = ctxBundle.dialogueEvents.length ? ctxBundle.dialogueEvents : events;
    const seenFactContent = new Set();
    for (const f of candidateFacts) {
      if (factsAdded >= 8) break;
      const content = String(f?.content || '').trim().slice(0, 180);
      if (!content || seenFactContent.has(content)) continue;
      seenFactContent.add(content);
      const isLlmFact = llmFactSet.has(f);
      let factQuote = '';
      if (isLlmFact) {
        const gCheck = groundSleepFact(content, groundingCorpus);
        if (!gCheck.ok) {
          groundingDropped += 1;
          writeAudit('ground_reject', 'fact', scope, uid, `${gCheck.reason}: ${content.slice(0, 72)}`, nowMs);
          continue;
        }
        factQuote = gCheck.quote;
      }
      const rawKind = String(f?.kind || 'fact').trim().toLowerCase();
      const factKind = rawKind === 'episodic' ? 'episodic' : 'fact';
      const added = addFact({
        scope,
        kind: factKind,
        category: String(f?.category || '喜好').trim().slice(0, 16) || '喜好',
        factKey: String(f?.factKey || '').trim().slice(0, 40),
        eventDate: String(f?.eventDate || f?.occurredAt || '').trim().slice(0, 24),
        ownerUid: uid,
        visibility,
        content,
        hooks: f?.hooks,
        quote: factQuote,
        importance: Math.min(5, Math.max(1, Math.round(Number(f?.importance) || 3))),
        nowMs,
        source: isLlmFact ? 'member_llm' : 'member_rule',
      });
      if (added?.ok && added?.id && !added?.merged) {
        factsAdded += 1;
      }
    }

    // 4. 关系与立体画像摘要：AI 生成与规则模板在后续整理时自动随最新偏好/标签/事实/梗刷新，严格保留主人手工填写内容
    const existingRelation = String(isPrivate ? (cur.dm_relation || '') : (cur.relation || '')).trim();
    const existingSummary = String(isPrivate ? (cur.dm_summary || '') : (cur.summary || '')).trim();
    const existingRelationSource = String(isPrivate ? (cur.dm_relation_source || '') : (cur.relation_source || '')).trim();
    const existingSummarySource = String(isPrivate ? (cur.dm_summary_source || '') : (cur.summary_source || '')).trim();

    const isAutoRuleRelation = AUTO_RULE_RELATIONS.has(existingRelation) || existingRelationSource === 'rule';
    const llmRelationText = String(llmResult?.relation || '').trim().slice(0, 40);
    const canOverwriteRelation = forceOverwrite
      || !existingRelation
      || (Boolean(llmRelationText) && (isAutoRuleRelation || existingRelationSource !== 'manual'));
    let inferredRelation = canOverwriteRelation ? llmRelationText : '';
    let nextRelationSource = existingRelationSource;
    if (inferredRelation) {
      nextRelationSource = 'llm';
    } else if (!existingRelation) {
      const msgCnt = Math.max(Number(cur.msg_count) || 0, msgs.length);
      const interCnt = Number(cur.interaction_count) || 0;
      if (isPrivate) {
        inferredRelation = interCnt >= 5 || msgCnt >= 20 ? '私聊常联系好友' : '私聊认识的好友';
      } else if (interCnt >= 5 || msgCnt >= 40) {
        inferredRelation = '高频互动活跃群友';
      } else if (msgCnt >= 10) {
        inferredRelation = '熟识群友';
      } else if (msgCnt > 0) {
        inferredRelation = '群里冒泡群友';
      }
      if (inferredRelation) nextRelationSource = 'rule';
    }
    const finalRelation = canOverwriteRelation ? (inferredRelation || existingRelation) : existingRelation;
    const relationUpdated = Boolean(finalRelation) && finalRelation !== existingRelation;

    const AUTO_RULE_SUMMARY_RE = /^(?:私聊好友|私聊常联系好友|私聊认识的好友|高频互动活跃群友|熟识群友|群里冒泡群友|群聊成员)(?:（群内常称[^）]*）)?（累计 \d+ 条发言/;
    const isAutoRuleSummary = AUTO_RULE_SUMMARY_RE.test(existingSummary) || existingSummarySource === 'rule';
    const llmSummaryText = String(llmResult?.summary || '').trim().slice(0, 240);
    const ruleSummaryNeedsRefresh = isAutoRuleSummary
      && (tagsAdded > 0 || aliasesAdded > 0 || dirtyTagsRemoved > 0 || factsAdded > 0 || jokesAdded > 0);
    const canOverwriteSummary = forceOverwrite
      || !existingSummary
      || (Boolean(llmSummaryText) && (isAutoRuleSummary || existingSummarySource !== 'manual'))
      || ruleSummaryNeedsRefresh;
    let inferredSummary = canOverwriteSummary ? llmSummaryText : '';
    let nextSummarySource = existingSummarySource;
    if (inferredSummary) {
      nextSummarySource = 'llm';
    } else if (canOverwriteSummary && (msgs.length > 0 || mergedTags.length > 0 || Number(cur.msg_count) > 0)) {
      const msgCnt = Math.max(Number(cur.msg_count) || 0, msgs.length);
      const slot = summarizeActiveTimeSlot(timestamps);
      const slotPart = slot ? `，多在${slot}活跃` : '';
      const aliasPart = mergedAliases.length ? `（群内常称「${mergedAliases.slice(0, 2).join(' / ')}」）` : '';
      const topicPart = mergedTags.length ? `，近期常聊 ${mergedTags.slice(0, 4).join('、')}` : '';
      const prefix = isPrivate ? '私聊好友' : (finalRelation || '群聊成员');
      inferredSummary = `${prefix}${aliasPart}（累计 ${msgCnt} 条发言${slotPart}）${topicPart}。`.slice(0, 240);
      if (inferredSummary) nextSummarySource = 'rule';
    }
    const finalSummary = canOverwriteSummary ? (inferredSummary || existingSummary) : existingSummary;
    const summaryUpdated = Boolean(inferredSummary) && finalSummary !== existingSummary;

    // 5. 人物关系图谱（群友之间的高频互动关系，去重更新）
    let relationsAdded = 0;
    if (!isPrivate && Array.isArray(llmResult?.relations) && llmResult.relations.length > 0) {
      const validPeerMap = new Map(ctxBundle.peerDirectory.map((p) => [p.userId, p.nickname]));
      const existingRels = db.prepareCached(`SELECT id, target_uid, target_name, relation FROM member_relations WHERE owner_uid = ? AND scope = ?`).all(uid, scope);
      for (const rel of llmResult.relations.slice(0, 4)) {
        const tUid = String(rel?.targetUid || '').replace(/\D/g, '');
        const tName = sanitizeDisplayName(rel?.targetName || validPeerMap.get(tUid) || '', 40);
        const relLabel = String(rel?.relation || '').trim().slice(0, 32);
        const relNote = String(rel?.note || '').trim().slice(0, 120);
        if (!relLabel || (!tUid && !tName)) continue;
        if (tUid === uid) continue;
        // 若提供了数字 QQ，必须在真实群友目录中存在，严防模型编造 QQ 号
        if (tUid && validPeerMap.size > 0 && !validPeerMap.has(tUid)) continue;
        if (/^(?:哈基米|猫猫|猫娘|bot)$/i.test(tName)) continue;
        const dup = existingRels.find((er) => (tUid && er.target_uid === tUid) || (tName && er.target_name === tName));
        if (dup) {
          db.prepareCached(`UPDATE member_relations SET relation = ?, note = CASE WHEN ? <> '' THEN ? ELSE note END, updated_at = ? WHERE id = ?`)
            .run(relLabel, relNote, relNote, nowMs, dup.id);
        } else {
          const rAdd = upsertRelation({
            scope,
            ownerUid: uid,
            targetUid: tUid,
            targetName: tName,
            relation: relLabel,
            note: relNote,
            nowMs,
          });
          if (rAdd?.ok) {
            relationsAdded += 1;
            existingRels.push({ id: rAdd.id, target_uid: tUid, target_name: tName, relation: relLabel });
          }
        }
      }
    }

    if (isPrivate) {
      db.prepareCached(`
        UPDATE member_profiles
        SET tags_json = ?, aliases_json = ?, jokes_json = ?, dm_relation = ?, dm_relation_source = ?, dm_summary = ?, dm_summary_source = ?, updated_at = ?
        WHERE group_id = ? AND user_id = ?
      `).run(
        JSON.stringify(mergedTags),
        JSON.stringify(mergedAliases),
        JSON.stringify(mergedJokes),
        finalRelation,
        nextRelationSource,
        finalSummary,
        nextSummarySource,
        nowMs,
        gid,
        uid,
      );
    } else {
      db.prepareCached(`
        UPDATE member_profiles
        SET tags_json = ?, aliases_json = ?, jokes_json = ?, relation = ?, relation_source = ?, summary = ?, summary_source = ?, updated_at = ?
        WHERE group_id = ? AND user_id = ?
      `).run(
        JSON.stringify(mergedTags),
        JSON.stringify(mergedAliases),
        JSON.stringify(mergedJokes),
        finalRelation,
        nextRelationSource,
        finalSummary,
        nextSummarySource,
        nowMs,
        gid,
        uid,
      );
    }

    const mode = llmResult ? 'llm' : 'rule';
    writeAudit(
      'consolidate',
      'profile',
      scope,
      uid,
      `单人画像整理(${mode})：标签+${tagsAdded}(清脏${dirtyTagsRemoved})，称呼+${aliasesAdded}，事实+${factsAdded}，梗+${jokesAdded}，关系+${relationsAdded}`,
      nowMs,
    );
    return {
      ok: true,
      mode,
      tagsAdded,
      dirtyTagsRemoved,
      aliasesAdded,
      jokesAdded,
      factsAdded,
      groundingDropped,
      relationsAdded,
      relationUpdated,
      summaryUpdated,
      tags: mergedTags,
      aliases: mergedAliases,
      jokes: mergedJokes,
      relation: finalRelation,
      summary: finalSummary,
    };
  }

  /**
   * 异步单人画像整理：自动采集本人发言 + 群聊互动上下文送入 LLM 深度归纳；失败时回退增强版 0 Token 规则。
   */
  async function consolidateMemberAsync({
    groupId = '',
    userId = '',
    nowMs = Date.now(),
    llmConsolidate = null,
    forceOverwrite = false,
    recordDlqOnError = true,
    offThreadSanitizeFn = null,
  } = {}) {
    if (isClosed()) return { ok: false, tagsAdded: 0 };
    const gid = normalizeProfileGroupId(groupId);
    const rawUid = String(userId || '').trim();
    const uid = rawUid.startsWith('name:') ? rawUid : (rawUid.replace(/\D/g, '') || rawUid);
    if (!gid || !uid) return { ok: false, tagsAdded: 0 };

    let llmResult = null;
    let llmFallbackReason = '';
    let dlqId = 0;
    if (typeof llmConsolidate === 'function') {
      const cur = db.prepareCached(`
        SELECT nickname, relation, aliases_json, tags_json, summary, jokes_json, dm_relation, dm_summary, msg_count, interaction_count, affinity
        FROM member_profiles WHERE group_id = ? AND user_id = ?
      `).get(gid, uid);
      if (cur) {
        const ctxBundle = collectMemberContextBundle({
          groupId: gid,
          userId: uid,
          nickname: cur.nickname || '',
          ownLimit: 60,
          contextLimit: 85,
        });
        if (ctxBundle.ownEvents.length >= 1 || ctxBundle.dialogueEvents.length >= 2) {
          const scopeKey = formatProfileScope(gid, uid);
          let fwDialogue = null;
          if (typeof offThreadSanitizeFn === 'function') {
            try {
              const off = await offThreadSanitizeFn(ctxBundle.dialogueEvents);
              if (Array.isArray(off?.events)) fwDialogue = { events: off.events };
            } catch {}
          }
          if (!fwDialogue) fwDialogue = filterEventsWithAntiFeedbackFirewall(ctxBundle.dialogueEvents);
          try {
            const isPrivate = isPrivateProfileGroupId(gid);
            const existingFacts = isPrivate
              ? db.prepareCached(`
                  SELECT category, fact_key AS factKey, content FROM memory_facts
                  WHERE archived = 0 AND (owner_uid = ? OR scope = ?) AND COALESCE(visibility, 'public') = 'dm'
                  ORDER BY importance DESC, updated_at DESC LIMIT 20
                `).all(uid, scopeKey)
              : db.prepareCached(`
                  SELECT category, fact_key AS factKey, content FROM memory_facts
                  WHERE archived = 0 AND owner_uid = ? AND scope IN (?, 'global')
                    AND COALESCE(visibility, 'public') <> 'dm' AND scope NOT LIKE 'private:%' AND scope NOT LIKE '%:private:%'
                  ORDER BY importance DESC, updated_at DESC LIMIT 20
                `).all(uid, scopeKey);
            llmResult = await llmConsolidate({
              groupId: gid,
              userId: uid,
              nickname: sanitizeDisplayName(cur.nickname, 40) || uid,
              messages: ctxBundle.ownEvents.map((e) => ({ text: e.text, ts: e.createdAt })),
              dialogueEvents: fwDialogue.events,
              peerDirectory: ctxBundle.peerDirectory,
              existingFacts,
              stats: {
                msgCount: Math.max(Number(cur.msg_count) || 0, ctxBundle.ownEvents.length),
                interactionCount: Number(cur.interaction_count) || 0,
                affinity: Number(cur.affinity) || 0,
              },
              currentProfile: {
                scope: scopeKey,
                relation: isPrivate ? cur.dm_relation : cur.relation,
                summary: isPrivate ? cur.dm_summary : cur.summary,
                aliases: safeParseJsonArray(cur.aliases_json, 8).filter((a) => !STOP_TAGS.has(String(a || '').toLowerCase())),
                tags: safeParseJsonArray(cur.tags_json, 8).filter((t) => isCleanTagToken(t)),
                jokes: safeParseJsonArray(cur.jokes_json, 12),
              },
            });
          } catch (err) {
            llmFallbackReason = String(err?.message ?? err).slice(0, 160);
            if (recordDlqOnError) {
              const dlqRes = enqueueDlq({
                taskType: 'member_consolidate_llm',
                scope: scopeKey,
                groupId: gid,
                userId: uid,
                payload: { groupId: gid, userId: uid },
                errorMessage: llmFallbackReason,
                nowMs,
              });
              if (dlqRes.ok) dlqId = dlqRes.id;
            }
            log(`[memory-sqlite] 单人画像语义归纳降级为本地规则${dlqId ? ` (已入 DLQ #${dlqId})` : ''}: ${llmFallbackReason}`);
          }
        }
      }
    }
    const res = consolidateMember({ groupId: gid, userId: uid, nowMs, llmResult, forceOverwrite });
    if (llmFallbackReason) {
      res.llmFallbackReason = llmFallbackReason;
      if (dlqId) res.dlqId = dlqId;
    }
    try { rebuildWikiPages({ nowMs, maxPages: 16 }); } catch {}
    return res;
  }

  function flushBacklog({ nowMs = Date.now() } = {}) {
    if (isClosed()) return { ok: false };
    const sleep = runSleepConsolidation({ nowMs });
    let newConflicts = 0;
    const rawScopes = db.prepareCached(`SELECT DISTINCT scope FROM memory_facts WHERE archived = 0`).all()
      .map((r) => String(r.scope || '').trim())
      .filter(Boolean);
    const canonScopes = [...new Set(rawScopes.map((sc) => sc.replace(/^qq:(?=(?:group|private):)/i, '')))];
    for (const canonSc of canonScopes) {
      const compat = expandQqCompatibleScopes(canonSc);
      const rows = db.prepareCached(`
        SELECT * FROM memory_facts
        WHERE scope IN (${compat.map(() => '?').join(', ')}) AND archived = 0
        ORDER BY updated_at DESC LIMIT 120
      `).all(...compat);
      for (let i = 0; i < rows.length; i += 1) {
        newConflicts += maybeRecordConflict(rows[i], rows.slice(i + 1), nowMs);
      }
    }
    writeAudit('flush', 'system', 'global', 'all', `消化积压：更新画像 ${sleep.updatedProfiles}，新发现冲突 ${newConflicts}`, nowMs);
    return { ok: true, sleep, newConflicts };
  }


  return {
    runSleepConsolidation,
    runSleepConsolidationAsync,
    getMemberAffinity,
    getMemberDetail,
    collectMemberContextBundle,
    consolidateMember,
    consolidateMemberAsync,
    flushBacklog,
  };
}
