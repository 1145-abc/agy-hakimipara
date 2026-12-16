/**
 * 猫的记忆 — 群友立体画像与多维好感度关系引擎子模块 (src/memory/affection-and-profiles.js)
 *
 * 从 `src/memory-sqlite.js` 无环拆出，负责：
 * - L2 `member_profiles` 画像增删改查、跨平台身份簇合并与发言人目标消歧；
 * - 好感度变更流水 (`affection_logs`)、阻尼/防刷/情绪印记计算、阶段跃迁与总览聚合。
 */
import {
  AFFECTION_STAGES,
  computeAntiSpamMultiplier,
  computeDampedAffectionDelta,
  computeMoodMultiplier,
  getAffectionBeijingDate,
  resolveActiveEmotionImprint,
  resolveAffectionStage,
  resolveCompositeRelationshipProfile,
  roundAffectionScore,
  roundDimensionScore,
} from '../affection-system.js';
import {
  normalizeProfileGroupId,
  sanitizeDisplayName,
} from './text-and-member-heuristics.js';

export function createAffectionAndProfileMethods({
  db,
  isClosed,
  getMoodState,
  getAffectionConfig,
  safeParseJsonArray,
  isPrivateProfileGroupId,
  isWechatGroupId,
  formatProfileScope,
  isMergedOwner,
  isMergedUser,
  findIdentityLink,
  getIdentityCluster,
  buildClusterWhereSql,
  syncUserAffectionRows,
  writeAudit,
}) {
  function upsertProfile({
    groupId = '',
    userId = '',
    nickname = '',
    summary = undefined,
    tags = null,
    aliases = null,
    relation = undefined,
    dmNickname = undefined,
    dmRelation = undefined,
    dmSummary = undefined,
    jokes = null,
    archivedJokes = null,
    affinity = undefined,
    affinityLocked = undefined,
    affinityNote = undefined,
    nowMs = Date.now(),
  } = {}) {
    if (isClosed()) return false;
    const gid = normalizeProfileGroupId(groupId);
    const cleanName = sanitizeDisplayName(nickname, 40);
    const rawUid = String(userId || '').trim();
    let uid = rawUid.startsWith('name:')
      ? rawUid
      : (/^\d+$/.test(rawUid) ? rawUid : '');
    if (!gid) return false;
    if (!uid && cleanName) {
      const byName = db.prepareCached(`SELECT user_id FROM member_profiles WHERE group_id = ? AND nickname = ? LIMIT 1`).get(gid, cleanName);
      uid = byName?.user_id || `name:${cleanName}`;
    }
    if (!uid && rawUid) {
      const fallbackNick = sanitizeDisplayName(rawUid, 40);
      if (fallbackNick) {
        const byRaw = db.prepareCached(`SELECT user_id FROM member_profiles WHERE group_id = ? AND nickname = ? LIMIT 1`).get(gid, fallbackNick);
        uid = byRaw?.user_id || `name:${fallbackNick}`;
      }
    }
    if (!uid) return false;
    const cleanSum = String(summary ?? '').trim().slice(0, 240);
    const tagsJson = JSON.stringify(
      Array.isArray(tags) ? tags.map((t) => String(t || '').trim()).filter(Boolean).slice(0, 8) : [],
    );
    const aliasesJson = JSON.stringify(
      Array.isArray(aliases) ? aliases.map((t) => sanitizeDisplayName(t, 30)).filter(Boolean).slice(0, 8) : [],
    );
    const jokesJson = JSON.stringify(
      Array.isArray(jokes) ? jokes.map((t) => String(t || '').trim()).filter(Boolean).slice(0, 12) : [],
    );
    const archivedJokesJson = JSON.stringify(
      Array.isArray(archivedJokes) ? archivedJokes.map((t) => String(t || '').trim()).filter(Boolean).slice(0, 30) : [],
    );
    const cleanRel = relation !== undefined ? String(relation || '').trim().slice(0, 60) : null;
    const cleanDmNick = dmNickname !== undefined ? sanitizeDisplayName(dmNickname, 40) : null;
    const cleanDmRel = dmRelation !== undefined ? String(dmRelation || '').trim().slice(0, 60) : null;
    const cleanDmSum = dmSummary !== undefined ? String(dmSummary || '').trim().slice(0, 240) : null;
    const AUTO_RULE_SUM_RE = /^(?:私聊好友|私聊常联系好友|私聊认识的好友|高频互动活跃群友|熟识群友|群里冒泡群友|群聊成员)(?:（群内常称[^）]*）)?（累计 \d+ 条发言/;
    const resolveEditedSource = (provided, nextVal, prevVal, prevSrc, autoRe = null) => {
      if (!provided) return String(prevSrc || '');
      if (!nextVal) return '';
      if (nextVal === String(prevVal || '').trim()) return String(prevSrc || '');
      if (autoRe && autoRe.test(nextVal)) return 'rule';
      return 'manual';
    };

    const cur = db.prepareCached(`SELECT * FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(gid, uid);
    if (!cur) {
      const initAff = affinity !== undefined ? roundAffectionScore(affinity) : 0;
      const initLock = affinityLocked ? 1 : 0;
      const initNote = affinityNote !== undefined ? String(affinityNote || '').trim().slice(0, 120) : '';
      const initSumSrc = resolveEditedSource(summary !== undefined, cleanSum, '', '', AUTO_RULE_SUM_RE);
      const initRelSrc = resolveEditedSource(cleanRel !== null, cleanRel || '', '', '');
      const initDmSumSrc = resolveEditedSource(cleanDmSum !== null, cleanDmSum || '', '', '', AUTO_RULE_SUM_RE);
      const initDmRelSrc = resolveEditedSource(cleanDmRel !== null, cleanDmRel || '', '', '');
      db.prepareCached(`
        INSERT INTO member_profiles(
          group_id, user_id, nickname, summary, summary_source, tags_json,
          aliases_json, relation, relation_source, dm_nickname, dm_relation, dm_relation_source, dm_summary, dm_summary_source, jokes_json, archived_jokes_json,
          msg_count, interaction_count, affinity, affinity_locked, affinity_note, affinity_updated_at,
          last_seen_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?)
      `).run(
        gid, uid, cleanName, cleanSum, initSumSrc, tagsJson,
        aliasesJson, cleanRel || '', initRelSrc, cleanDmNick || '', cleanDmRel || '', initDmRelSrc, cleanDmSum || '', initDmSumSrc, jokesJson, archivedJokesJson,
        initAff, initLock, initNote, affinity !== undefined ? nowMs : 0,
        nowMs, nowMs,
      );
    } else {
      const nextSum = summary !== undefined ? cleanSum : cur.summary;
      const nextSumSrc = resolveEditedSource(summary !== undefined, nextSum, cur.summary, cur.summary_source, AUTO_RULE_SUM_RE);
      const nextTags = tags !== null ? tagsJson : cur.tags_json;
      const nextAliases = aliases !== null ? aliasesJson : (cur.aliases_json || '[]');
      const nextJokes = jokes !== null ? jokesJson : (cur.jokes_json || '[]');
      const nextArchivedJokes = archivedJokes !== null ? archivedJokesJson : (cur.archived_jokes_json || '[]');
      const nextRel = cleanRel !== null ? cleanRel : (cur.relation || '');
      const nextRelSrc = resolveEditedSource(cleanRel !== null, nextRel, cur.relation, cur.relation_source);
      const nextDmNick = cleanDmNick !== null ? cleanDmNick : (cur.dm_nickname || '');
      const nextDmRel = cleanDmRel !== null ? cleanDmRel : (cur.dm_relation || '');
      const nextDmRelSrc = resolveEditedSource(cleanDmRel !== null, nextDmRel, cur.dm_relation, cur.dm_relation_source);
      const nextDmSum = cleanDmSum !== null ? cleanDmSum : (cur.dm_summary || '');
      const nextDmSumSrc = resolveEditedSource(cleanDmSum !== null, nextDmSum, cur.dm_summary, cur.dm_summary_source, AUTO_RULE_SUM_RE);
      const nextAff = affinity !== undefined ? roundAffectionScore(affinity) : roundAffectionScore(cur.affinity);
      const nextLock = affinityLocked !== undefined ? (affinityLocked ? 1 : 0) : Number(cur.affinity_locked || 0);
      const nextNote = affinityNote !== undefined ? String(affinityNote || '').trim().slice(0, 120) : (cur.affinity_note || '');
      const nextAffTs = (affinity !== undefined || affinityLocked !== undefined) ? nowMs : (Number(cur.affinity_updated_at) || 0);
      db.prepareCached(`
        UPDATE member_profiles SET
          nickname = CASE WHEN ? <> '' THEN ? ELSE nickname END,
          summary = ?,
          summary_source = ?,
          tags_json = ?,
          aliases_json = ?,
          relation = ?,
          relation_source = ?,
          dm_nickname = ?,
          dm_relation = ?,
          dm_relation_source = ?,
          dm_summary = ?,
          dm_summary_source = ?,
          jokes_json = ?,
          archived_jokes_json = ?,
          affinity = ?,
          affinity_locked = ?,
          affinity_note = ?,
          affinity_updated_at = ?,
          updated_at = ?
        WHERE group_id = ? AND user_id = ?
      `).run(
        cleanName, cleanName, nextSum, nextSumSrc, nextTags,
        nextAliases, nextRel, nextRelSrc, nextDmNick, nextDmRel, nextDmRelSrc, nextDmSum, nextDmSumSrc, nextJokes, nextArchivedJokes,
        nextAff, nextLock, nextNote, nextAffTs,
        nowMs, gid, uid,
      );
    }
    // 私聊专属字段（dm_*）同步维护到对应平台的 private 权威行（QQ -> private，微信 -> wechat:private），防止跨平台串线
    const privGid = isWechatGroupId(gid) ? 'wechat:private' : 'private';
    if (gid !== privGid && (cleanDmNick !== null || cleanDmRel !== null || cleanDmSum !== null)) {
      const privCur = db.prepareCached(`SELECT * FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(privGid, uid);
      if (!privCur) {
        if (cleanDmNick || cleanDmRel || cleanDmSum) {
          const pDmRelSrc = resolveEditedSource(cleanDmRel !== null, cleanDmRel || '', '', '');
          const pDmSumSrc = resolveEditedSource(cleanDmSum !== null, cleanDmSum || '', '', '', AUTO_RULE_SUM_RE);
          db.prepareCached(`
            INSERT INTO member_profiles(
              group_id, user_id, nickname, summary, tags_json,
              aliases_json, relation, dm_nickname, dm_relation, dm_relation_source, dm_summary, dm_summary_source, jokes_json,
              msg_count, interaction_count, affinity, affinity_locked, affinity_note, affinity_updated_at,
              last_seen_at, updated_at
            )
            VALUES (?, ?, ?, '', '[]', '[]', '', ?, ?, ?, ?, ?, '[]', 0, 0, 0, 0, '', 0, ?, ?)
          `).run(privGid, uid, cleanName, cleanDmNick || '', cleanDmRel || '', pDmRelSrc, cleanDmSum || '', pDmSumSrc, nowMs, nowMs);
        }
      } else {
        const nextPrivDmRel = cleanDmRel !== null ? cleanDmRel : (privCur.dm_relation || '');
        const nextPrivDmRelSrc = resolveEditedSource(cleanDmRel !== null, nextPrivDmRel, privCur.dm_relation, privCur.dm_relation_source);
        const nextPrivDmSum = cleanDmSum !== null ? cleanDmSum : (privCur.dm_summary || '');
        const nextPrivDmSumSrc = resolveEditedSource(cleanDmSum !== null, nextPrivDmSum, privCur.dm_summary, privCur.dm_summary_source, AUTO_RULE_SUM_RE);
        db.prepareCached(`
          UPDATE member_profiles SET
            dm_nickname = ?,
            dm_relation = ?,
            dm_relation_source = ?,
            dm_summary = ?,
            dm_summary_source = ?,
            updated_at = ?
          WHERE group_id = ? AND user_id = ?
        `).run(
          cleanDmNick !== null ? cleanDmNick : (privCur.dm_nickname || ''),
          nextPrivDmRel,
          nextPrivDmRelSrc,
          nextPrivDmSum,
          nextPrivDmSumSrc,
          nowMs,
          privGid,
          uid,
        );
      }
    }
    writeAudit('update', 'profile', formatProfileScope(gid, uid), uid, `更新画像 ${cleanName || uid}`, nowMs);
    return true;
  }

  function deleteProfile({ groupId = '', userId = '' } = {}) {
    if (isClosed()) return false;
    const gid = normalizeProfileGroupId(groupId);
    const rawUid = String(userId || '').trim();
    const digitUid = rawUid.replace(/\D/g, '');
    const uid = rawUid.startsWith('name:') ? rawUid : (digitUid || rawUid);
    if (!gid || !uid) return false;
    const res = db.prepareCached(`DELETE FROM member_profiles WHERE group_id = ? AND user_id = ?`).run(gid, uid);
    return Number(res.changes) > 0;
  }

  function listMemberEvents({ groupId = '', userId = '', limit = 30 } = {}) {
    if (isClosed()) return [];
    const lim = Math.min(100, Math.max(1, Number(limit) || 30));
    const gid = normalizeProfileGroupId(groupId);
    const rawUid = String(userId || '').trim();
    const uid = rawUid.startsWith('name:') ? rawUid : (rawUid.replace(/\D/g, '') || rawUid);
    const clauses = [];
    const params = [];
    if (gid === 'wechat:private') {
      clauses.push("(group_id = 'wechat:private' OR LOWER(scope) LIKE 'wechat:private:%')");
    } else if (gid === 'private') {
      clauses.push("(group_id = 'private' OR LOWER(scope) LIKE 'private:%' OR LOWER(scope) LIKE 'qq:private:%')");
    } else if (gid) {
      clauses.push('group_id = ?');
      params.push(gid);
    }
    if (uid) {
      clauses.push('user_id = ?');
      params.push(uid);
    }
    const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = db.prepareCached(`
      SELECT id, scope, group_id, user_id, nickname, text, is_self, created_at
      FROM raw_events
      ${whereSql}
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `).all(...params, lim);
    return rows.map((r) => ({
      id: r.id,
      scope: r.scope,
      groupId: r.group_id,
      userId: r.user_id,
      nickname: sanitizeDisplayName(r.nickname, 40),
      text: r.text,
      isSelf: Boolean(r.is_self),
      createdAt: r.created_at,
    }));
  }

  function listProfiles({ groupId = '', limit = 40 } = {}) {
    if (isClosed()) return [];
    const lim = Math.min(300, Math.max(1, Number(limit) || 40));
    const gid = normalizeProfileGroupId(groupId);
    const rows = gid
      ? db.prepareCached(`SELECT * FROM member_profiles WHERE group_id = ? ORDER BY affinity DESC, msg_count DESC, last_seen_at DESC LIMIT ?`).all(gid, lim)
      : db.prepareCached(`SELECT * FROM member_profiles ORDER BY affinity DESC, msg_count DESC, last_seen_at DESC LIMIT ?`).all(lim);
    return rows.map((r) => {
      const wcFlag = isWechatGroupId(r.group_id) ? 1 : 0;
      const dmScope = wcFlag ? `wechat:private:${r.user_id}` : `private:${r.user_id}`;
      const dmFactsRow = db.prepareCached(`
        SELECT COUNT(*) AS c FROM memory_facts
        WHERE archived = 0 AND visibility = 'dm' AND (owner_uid = ? OR scope = ?)
          AND ((? = 1 AND LOWER(scope) LIKE 'wechat:%') OR (? = 0 AND LOWER(scope) NOT LIKE 'wechat:%'))
      `).get(r.user_id, dmScope, wcFlag, wcFlag);
      const factCntRow = db.prepareCached(`
        SELECT COUNT(*) AS c FROM memory_facts
        WHERE archived = 0 AND (owner_uid = ? OR scope = ?)
          AND ((? = 1 AND LOWER(scope) LIKE 'wechat:%') OR (? = 0 AND LOWER(scope) NOT LIKE 'wechat:%'))
      `).get(r.user_id, dmScope, wcFlag, wcFlag);
      return {
        groupId: r.group_id,
        userId: r.user_id,
        nickname: sanitizeDisplayName(r.nickname, 40),
        summary: r.summary,
        summarySource: r.summary_source || '',
        tags: safeParseJsonArray(r.tags_json, 8),
        aliases: safeParseJsonArray(r.aliases_json, 8),
        relation: r.relation || '',
        relationSource: r.relation_source || '',
        dmNickname: sanitizeDisplayName(r.dm_nickname, 40),
        dmRelation: r.dm_relation || '',
        dmRelationSource: r.dm_relation_source || '',
        dmSummary: r.dm_summary || '',
        dmSummarySource: r.dm_summary_source || '',
        jokes: safeParseJsonArray(r.jokes_json, 12),
        archivedJokes: safeParseJsonArray(r.archived_jokes_json, 30),
        hasDm: Boolean(r.dm_summary || r.dm_nickname || r.dm_relation || (Number(dmFactsRow?.c) || 0) > 0),
        factCount: Number(factCntRow?.c) || 0,
        msgCount: r.msg_count,
        interactionCount: r.interaction_count,
        affinity: roundAffectionScore(r.affinity),
        trust: roundDimensionScore(r.trust),
        intimacy: roundDimensionScore(r.intimacy),
        affinityLocked: Boolean(r.affinity_locked),
        affinityNote: r.affinity_note || '',
        affinityUpdatedAt: Number(r.affinity_updated_at) || 0,
        affinityStage: resolveAffectionStage(r.affinity),
        compositeProfile: resolveCompositeRelationshipProfile({
          affinity: r.affinity,
          trust: r.trust,
          intimacy: r.intimacy,
        }),
        streakDays: Number(r.streak_days) || 0,
        activeImprint: resolveActiveEmotionImprint(r.emotion_imprint_json),
        milestones: safeParseJsonArray(r.milestones_json, 12),
        isOwnerMerged: isMergedOwner(r.user_id, Boolean(wcFlag)),
        isAffectionMerged: isMergedUser(r.user_id, Boolean(wcFlag)),
        linkedIdentity: (() => {
          const lnk = findIdentityLink(r.user_id, Boolean(wcFlag));
          return lnk ? { qq: lnk.qq, wechat: lnk.wechat, label: lnk.label || '', isOwner: Boolean(lnk.isOwner) } : null;
        })(),
        lastSeenAt: r.last_seen_at,
        updatedAt: r.updated_at,
      };
    });
  }

  function resolveTargetMember({ groupId = '', userId = '', nickname = '' } = {}) {
    let gid = normalizeProfileGroupId(groupId);
    const rawUid = String(userId || '').trim();
    const cleanNick = sanitizeDisplayName(nickname, 40);
    let uid = rawUid.startsWith('name:')
      ? rawUid
      : (/^\d+$/.test(rawUid) ? rawUid : '');

    if (!gid && uid) {
      const foundProf = db.prepareCached(`
        SELECT group_id FROM member_profiles WHERE user_id = ? ORDER BY updated_at DESC, rowid ASC LIMIT 1
      `).get(uid);
      gid = foundProf?.group_id || 'private';
    }
    if (!gid) return null;

    if (!uid && cleanNick) {
      // 1. 先按群内画像昵称（仅私聊允许匹配 dm_nickname）及 JS 精确解析 aliases_json 匹配，禁用未转义 SQL LIKE 通配符
      const profCandidates = db.prepareCached(`
        SELECT user_id, nickname, dm_nickname, aliases_json FROM member_profiles
        WHERE group_id = ?
        ORDER BY updated_at DESC
      `).all(gid);
      const exactMatches = profCandidates.filter((row) => {
        if (row.nickname === cleanNick) return true;
        if (isPrivateProfileGroupId(gid) && row.dm_nickname === cleanNick) return true;
        const aliasesArr = safeParseJsonArray(row.aliases_json, 12);
        return aliasesArr.includes(cleanNick);
      });
      const distinctUids = [...new Set(exactMatches.map((r) => r.user_id).filter(Boolean))];
      if (distinctUids.length === 1) {
        uid = distinctUids[0];
      } else if (distinctUids.length === 0) {
        // 2. 再从 L0 最近发言记录反查真实数字 QQ 号，兼容隐藏 QQ 号隐私模式下的昵称定位
        const byEvent = db.prepareCached(`
          SELECT user_id FROM raw_events
          WHERE group_id = ? AND nickname = ? AND is_self = 0 AND user_id <> ''
          ORDER BY id DESC LIMIT 1
        `).get(gid, cleanNick);
        uid = byEvent?.user_id || `name:${cleanNick}`;
      } else {
        // 同群存在多个同名/同别名不同 QQ 号成员：精确优先匹配 nickname 本名唯一者，否则拒绝盲改他人
        const nickOnly = [...new Set(exactMatches.filter((r) => r.nickname === cleanNick).map((r) => r.user_id))];
        if (nickOnly.length === 1) uid = nickOnly[0];
        else return null;
      }
    }
    if (!uid) return null;
    const cur = db.prepareCached(`SELECT * FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(gid, uid);
    return {
      gid,
      uid,
      nickname: cleanNick || sanitizeDisplayName(cur?.nickname || '', 40) || uid,
      cur,
    };
  }

  function insertAffectionLog({
    scope = '',
    groupId = '',
    userId = '',
    nickname = '',
    source = 'llm',
    rawDelta = 0,
    appliedDelta = 0,
    beforeScore = 0,
    afterScore = 0,
    stageKey = '',
    stageLabel = '',
    damped = false,
    damperNote = '',
    reason = '',
    nowMs = Date.now(),
  } = {}) {
    if (isClosed()) return;
    try {
      const dateStr = getAffectionBeijingDate(nowMs);
      db.prepareCached(`
        INSERT INTO member_affection_logs(
          scope, group_id, user_id, nickname, source,
          raw_delta, applied_delta, before_score, after_score,
          stage_key, stage_label, damped, damper_note, reason, date_str, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        String(scope || '').slice(0, 64),
        String(groupId || '').slice(0, 32),
        String(userId || '').slice(0, 48),
        sanitizeDisplayName(nickname, 40),
        String(source || 'llm').slice(0, 24),
        Number(rawDelta) || 0,
        Number(appliedDelta) || 0,
        Number(beforeScore) || 0,
        Number(afterScore) || 0,
        String(stageKey || '').slice(0, 24),
        String(stageLabel || '').slice(0, 24),
        damped ? 1 : 0,
        String(damperNote || '').slice(0, 120),
        String(reason || '').trim().slice(0, 140),
        dateStr,
        Number(nowMs) || Date.now(),
      );
      const cnt = Number(db.prepareCached(`SELECT COUNT(*) AS c FROM member_affection_logs`).get()?.c) || 0;
      if (cnt > 1000) {
        const cut = db.prepareCached(`SELECT id FROM member_affection_logs ORDER BY id DESC LIMIT 1 OFFSET 999`).get();
        if (cut?.id) db.prepareCached(`DELETE FROM member_affection_logs WHERE id < ?`).run(cut.id);
      }
    } catch {}
  }

  function listAffectionLogs({ groupId = '', userId = '', limit = 40 } = {}) {
    if (isClosed()) return [];
    const lim = Math.min(200, Math.max(1, Number(limit) || 40));
    const gid = normalizeProfileGroupId(groupId);
    const rawUid = String(userId || '').trim();
    const uid = rawUid.startsWith('name:') ? rawUid : rawUid.replace(/\D/g, '');
    const clauses = [];
    const params = [];
    const isWcGid = gid ? isWechatGroupId(gid) : false;
    const mergedLogs = Boolean(gid && uid && isMergedUser(uid, isWcGid));
    if (gid && !mergedLogs) {
      clauses.push('group_id = ?');
      params.push(gid);
    }
    if (mergedLogs) {
      const cw = buildClusterWhereSql(getIdentityCluster(uid, isWcGid).members, 'user_id', 'group_id');
      clauses.push(cw.sql);
      params.push(...cw.args);
    } else if (uid) {
      clauses.push('user_id = ?');
      params.push(uid);
    }
    const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return db.prepareCached(`
      SELECT * FROM member_affection_logs ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ?
    `).all(...params, lim).map((r) => ({
      id: r.id,
      scope: r.scope,
      groupId: r.group_id,
      userId: r.user_id,
      nickname: sanitizeDisplayName(r.nickname, 40),
      source: r.source,
      rawDelta: Number(r.raw_delta) || 0,
      appliedDelta: Number(r.applied_delta) || 0,
      beforeScore: roundAffectionScore(r.before_score),
      afterScore: roundAffectionScore(r.after_score),
      stageKey: r.stage_key,
      stageLabel: r.stage_label,
      damped: Boolean(r.damped),
      damperNote: r.damper_note || '',
      reason: r.reason || '',
      dateStr: r.date_str || '',
      createdAt: Number(r.created_at) || 0,
    }));
  }

  /**
   * 管理员手动设置好感度分值与锁定状态（WebUI 专用，绕过自动阻尼，立即生效并记入审计账本）。
   */
  function setMemberAffection({
    groupId = '',
    userId = '',
    nickname = '',
    affinity = undefined,
    trust = undefined,
    intimacy = undefined,
    locked = undefined,
    note = undefined,
    clearImprint = false,
    reason = '控制台手动修改',
    nowMs = Date.now(),
  } = {}) {
    if (isClosed()) return { ok: false, error: 'closed' };
    const target = resolveTargetMember({ groupId, userId, nickname });
    if (!target) return { ok: false, error: 'missing_target' };
    const { gid, uid, cur } = target;
    const wcFlag = isWechatGroupId(gid) ? 1 : 0;
    const mergedUser = isMergedUser(uid, Boolean(wcFlag));
    const cwSet = mergedUser ? buildClusterWhereSql(getIdentityCluster(uid, Boolean(wcFlag)).members, 'user_id', 'group_id') : null;
    const authCur = cur || (cwSet
      ? db.prepareCached(`
          SELECT * FROM member_profiles
          WHERE ${cwSet.sql}
          ORDER BY affinity_locked DESC, affinity DESC, updated_at DESC, rowid ASC LIMIT 1
        `).get(...cwSet.args)
      : null);
    const beforeScore = roundAffectionScore(authCur?.affinity ?? 0);
    const afterScore = affinity !== undefined && affinity !== null && affinity !== ''
      ? roundAffectionScore(affinity)
      : beforeScore;
    const afterTrust = trust !== undefined && trust !== null && trust !== ''
      ? roundDimensionScore(trust)
      : roundDimensionScore(authCur?.trust ?? 0);
    const afterIntimacy = intimacy !== undefined && intimacy !== null && intimacy !== ''
      ? roundDimensionScore(intimacy)
      : roundDimensionScore(authCur?.intimacy ?? 0);
    const nextLocked = locked !== undefined ? Boolean(locked) : Boolean(authCur?.affinity_locked);
    const nextNote = note !== undefined ? String(note || '').trim().slice(0, 120) : String(authCur?.affinity_note || '');

    upsertProfile({
      groupId: gid,
      userId: uid,
      nickname: target.nickname,
      affinity: afterScore,
      affinityLocked: nextLocked,
      affinityNote: nextNote,
      nowMs,
    });
    const nextImpJson = clearImprint ? '{}' : String(authCur?.emotion_imprint_json || '{}');
    const nextMsJson = String(authCur?.milestones_json || '[]');
    const nextStreak = Math.max(0, Number(authCur?.streak_days) || 0);
    const nextLastDate = String(authCur?.last_interaction_date || '');
    db.prepareCached(`
      UPDATE member_profiles
      SET trust = ?, intimacy = ?, emotion_imprint_json = ?, milestones_json = ?, streak_days = ?, last_interaction_date = ?
      WHERE group_id = ? AND user_id = ?
    `).run(afterTrust, afterIntimacy, nextImpJson, nextMsJson, nextStreak, nextLastDate, gid, uid);
    if (mergedUser) {
      const syncedRow = db.prepareCached(`SELECT * FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(gid, uid);
      if (syncedRow) syncUserAffectionRows(uid, syncedRow, gid);
    }

    const stage = resolveAffectionStage(afterScore);
    const scope = formatProfileScope(gid, uid);
    const delta = Math.round((afterScore - beforeScore) * 10) / 10;
    const logSource = (affinity !== undefined || trust !== undefined || intimacy !== undefined)
      ? 'manual'
      : (clearImprint ? 'manual' : (nextLocked ? 'lock' : 'unlock'));
    insertAffectionLog({
      scope,
      groupId: gid,
      userId: uid,
      nickname: target.nickname,
      source: logSource,
      rawDelta: delta,
      appliedDelta: delta,
      beforeScore,
      afterScore,
      stageKey: stage.key,
      stageLabel: stage.label,
      damped: false,
      damperNote: nextLocked ? '🔒条目已锁定' : (locked === false ? '🔓已解除锁定' : (clearImprint ? '✨已清除情绪印记' : '')),
      reason: String(reason || (nextLocked ? '管理员锁定好感度' : '管理员手动设置')).slice(0, 120),
      nowMs,
    });
    writeAudit(
      'affection_manual',
      'profile',
      scope,
      uid,
      `手动设置 ${target.nickname}: 好感 ${beforeScore} -> ${afterScore}, 信任 ${afterTrust}, 亲密 ${afterIntimacy} [${stage.label}]${nextLocked ? ' 🔒锁定' : ''}`,
      nowMs,
    );
    return {
      ok: true,
      groupId: gid,
      userId: uid,
      nickname: target.nickname,
      beforeScore,
      afterScore,
      trust: afterTrust,
      intimacy: afterIntimacy,
      appliedDelta: delta,
      locked: nextLocked,
      note: nextNote,
      stage,
      compositeProfile: resolveCompositeRelationshipProfile({ affinity: afterScore, trust: afterTrust, intimacy: afterIntimacy }),
      isOwnerMerged: isMergedOwner(uid, Boolean(wcFlag)),
      isAffectionMerged: mergedUser,
    };
  }

  /**
   * 动态应用多维好感度加减（心情效价联动 + 同日防刷边际递减 + 高好感阻尼防崩 + 熟人斗嘴免伤 + 里程碑与情绪印记沉淀 + ownerQQ 同步）。
   */
  function applyAffectionDelta({
    groupId = '',
    userId = '',
    nickname = '',
    delta = 0,
    trustDelta = undefined,
    intimacyDelta = undefined,
    emotionTag = '',
    emotionLabel = '',
    emotionHalfLifeHours = 24,
    milestone = '',
    reason = '',
    source = 'llm',
    isFriendlyBanter = false,
    nowMs = Date.now(),
  } = {}) {
    if (isClosed()) return { ok: false, error: 'closed' };
    const affCfg = getAffectionConfig();
    if (!affCfg.enabled) return { ok: false, skipped: true, reason: 'affection_disabled' };
    if (source !== 'manual' && !affCfg.llmEvalEnabled) {
      return { ok: false, skipped: true, reason: 'llm_eval_disabled' };
    }
    const target = resolveTargetMember({ groupId, userId, nickname });
    if (!target) return { ok: false, error: 'target_not_found' };
    const { gid, uid, cur } = target;
    const wcFlag = isWechatGroupId(gid) ? 1 : 0;
    const mergedUser = isMergedUser(uid, Boolean(wcFlag));
    const cwApply = buildClusterWhereSql(
      mergedUser ? getIdentityCluster(uid, Boolean(wcFlag)).members : [{ uid, wcFlag }],
      'user_id',
      'group_id',
    );
    const authCur = cur || (mergedUser
      ? db.prepareCached(`
          SELECT * FROM member_profiles
          WHERE ${cwApply.sql}
          ORDER BY affinity_locked DESC, affinity DESC, updated_at DESC, rowid ASC LIMIT 1
        `).get(...cwApply.args)
      : null);
    const curScore = roundAffectionScore(authCur?.affinity ?? 0);
    const curTrust = roundDimensionScore(authCur?.trust ?? 0);
    const curIntimacy = roundDimensionScore(authCur?.intimacy ?? 0);
    const curStage = resolveAffectionStage(curScore);

    if (authCur?.affinity_locked) {
      return {
        ok: false,
        skipped: true,
        locked: true,
        reason: '该成员好感度条目已被锁定，跳过自动变更',
        groupId: gid,
        userId: uid,
        nickname: target.nickname,
        beforeScore: curScore,
        afterScore: curScore,
        trust: curTrust,
        intimacy: curIntimacy,
        appliedDelta: 0,
        stage: curStage,
      };
    }

    const dateStr = getAffectionBeijingDate(nowMs);
    const negRow = db.prepareCached(`
      SELECT COUNT(*) AS cnt, COALESCE(SUM(ABS(applied_delta)), 0) AS dropSum
      FROM member_affection_logs
      WHERE ${cwApply.sql} AND date_str = ? AND applied_delta < 0 AND source NOT IN ('manual', 'lock', 'unlock', 'decay')
    `).get(...cwApply.args, dateStr);
    const posRow = db.prepareCached(`
      SELECT COUNT(*) AS cnt
      FROM member_affection_logs
      WHERE ${cwApply.sql} AND date_str = ? AND applied_delta > 0 AND source NOT IN ('manual', 'lock', 'unlock', 'decay')
    `).get(...cwApply.args, dateStr);

    const moodValence = (() => {
      try { return Number(getMoodState?.()?.valence) || 0; } catch { return 0; }
    })();
    const moodAdj = computeMoodMultiplier({ rawDelta: delta, moodValence, enabled: affCfg.moodLinkEnabled });
    const spamAdj = computeAntiSpamMultiplier({ rawDelta: delta, dailyPositiveCount: Number(posRow?.cnt) || 0, enabled: affCfg.antiSpamDiminish });
    const effectiveRaw = Number(delta) * moodAdj.multiplier * spamAdj.multiplier;

    const calc = computeDampedAffectionDelta({
      currentScore: curScore,
      rawDelta: effectiveRaw,
      config: affCfg,
      dailyNegativeCount: Number(negRow?.cnt) || 0,
      dailyNegativeDropUsed: Number(negRow?.dropSum) || 0,
      isFriendlyBanter: Boolean(isFriendlyBanter),
    });
    const rawDisplay = Math.round((Number(delta) || 0) * 10) / 10;
    if (moodAdj.note) calc.damperNotes.unshift(moodAdj.note);
    if (spamAdj.note) calc.damperNotes.unshift(spamAdj.note);

    const cleanReason = String(reason || '').replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, 120);

    // 同步计算信任度与亲密度变动（未显式传值时按实际生效好感增量平滑联动，避免重复叠加防刷阻尼）
    const hasExplicitTrust = trustDelta !== undefined && trustDelta !== null && trustDelta !== '' && Number.isFinite(Number(trustDelta));
    const trustKeywordBoost = /守信|靠谱|护短|撑腰|秘密|倾诉|交心|帮忙|兑现|说到做到|保护|救场|安慰|坦诚|偏心|记挂|信任|依赖/.test(cleanReason);
    let effTrustD = 0;
    if (hasExplicitTrust) {
      const clampedTrust = Math.max(-6, Math.min(5, Number(trustDelta)));
      effTrustD = clampedTrust > 0 ? clampedTrust * spamAdj.multiplier : clampedTrust;
    } else if (calc.appliedDelta >= 0.25) {
      const trustRatio = trustKeywordBoost ? 0.55 : 0.35;
      effTrustD = Math.min(trustKeywordBoost ? 2.0 : 1.6, Math.max(0.1, calc.appliedDelta * trustRatio));
    } else if (calc.appliedDelta <= -1.5 && !isFriendlyBanter) {
      effTrustD = Math.max(-2.5, calc.appliedDelta * 0.35);
    }
    const afterTrust = roundDimensionScore(curTrust + effTrustD);

    const hasExplicitIntimacy = intimacyDelta !== undefined && intimacyDelta !== null && intimacyDelta !== '' && Number.isFinite(Number(intimacyDelta));
    let effIntD = 0;
    if (hasExplicitIntimacy) {
      const clampedInt = Math.max(-5, Math.min(5, Number(intimacyDelta)));
      effIntD = clampedInt > 0 ? clampedInt * spamAdj.multiplier : clampedInt;
    } else if (calc.appliedDelta >= 0.2) {
      effIntD = Math.min(1.8, Math.max(0.1, calc.appliedDelta * 0.45));
    } else if (calc.appliedDelta <= -2 && !isFriendlyBanter) {
      effIntD = Math.max(-1.5, calc.appliedDelta * 0.25);
    }
    const afterIntimacy = roundDimensionScore(curIntimacy + effIntD);

    // 短期情绪印记 & 关系里程碑
    const cleanImpLabel = String(emotionLabel || '').replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, 24);
    let nextImpJson = String(authCur?.emotion_imprint_json || '{}');
    if (cleanImpLabel || Math.abs(calc.appliedDelta) >= 2) {
      const impTag = String(emotionTag || (calc.appliedDelta >= 0 ? 'happy' : 'annoyed')).slice(0, 16);
      const fallbackLabel = calc.appliedDelta >= 2
        ? (cleanReason.slice(0, 18) || '近期互动很暖心')
        : (cleanReason.slice(0, 18) || '对近期态度有点在意');
      nextImpJson = JSON.stringify({
        tag: impTag,
        label: cleanImpLabel || fallbackLabel,
        strength: Math.min(1, Math.max(0.5, Math.abs(calc.appliedDelta) / 4)),
        halfLifeHours: Math.max(1, Math.min(168, Number(emotionHalfLifeHours) || 24)),
        createdAt: nowMs,
      });
    }

    const prevMilestones = safeParseJsonArray(authCur?.milestones_json, 12);
    const cleanMsText = String(milestone || '').replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, 32);
    const autoMsText = cleanMsText
      || ((calc.stageChanged && calc.appliedDelta > 0) ? `关系升至「${calc.afterStage.label}」${cleanReason ? `：${cleanReason.slice(0, 18)}` : ''}` : '')
      || (Math.abs(calc.appliedDelta) >= 3 && cleanReason ? cleanReason.slice(0, 28) : '');
    let nextMsJson = JSON.stringify(prevMilestones);
    if (autoMsText && !prevMilestones.some((m) => m?.text === autoMsText)) {
      const updatedMs = [...prevMilestones, {
        text: autoMsText,
        delta: calc.appliedDelta,
        stage: calc.afterStage.label,
        createdAt: nowMs,
      }].slice(-12);
      nextMsJson = JSON.stringify(updatedMs);
    }

    if (!cur) {
      upsertProfile({
        groupId: gid,
        userId: uid,
        nickname: target.nickname,
        affinity: calc.afterScore,
        nowMs,
      });
    }
    if (!cur || Math.abs(calc.appliedDelta) >= 0.05 || afterTrust !== curTrust || afterIntimacy !== curIntimacy || cleanImpLabel || autoMsText) {
      db.prepareCached(`
        UPDATE member_profiles
        SET affinity = ?, trust = ?, intimacy = ?, emotion_imprint_json = ?, milestones_json = ?,
            affinity_updated_at = ?, nickname = CASE WHEN ? <> '' THEN ? ELSE nickname END, updated_at = ?
        WHERE group_id = ? AND user_id = ?
      `).run(
        calc.afterScore,
        afterTrust,
        afterIntimacy,
        nextImpJson,
        nextMsJson,
        nowMs,
        target.nickname,
        target.nickname,
        nowMs,
        gid,
        uid,
      );
      if (mergedUser) {
        const latestRow = db.prepareCached(`SELECT * FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(gid, uid);
        if (latestRow) syncUserAffectionRows(uid, latestRow, gid);
      }
    }

    const scope = formatProfileScope(gid, uid);
    const damperNote = calc.damperNotes.join(' + ');
    const dampedAny = calc.damped || Math.abs(calc.appliedDelta - rawDisplay) >= 0.1;

    if (Math.abs(rawDisplay) >= 0.05) {
      insertAffectionLog({
        scope,
        groupId: gid,
        userId: uid,
        nickname: target.nickname,
        source,
        rawDelta: rawDisplay,
        appliedDelta: calc.appliedDelta,
        beforeScore: calc.beforeScore,
        afterScore: calc.afterScore,
        stageKey: calc.afterStage.key,
        stageLabel: calc.afterStage.label,
        damped: dampedAny,
        damperNote,
        reason: cleanReason,
        nowMs,
      });
      if (Math.abs(calc.appliedDelta) >= 0.05 || dampedAny) {
        const sign = calc.appliedDelta > 0 ? '+' : '';
        writeAudit(
          'affection',
          'profile',
          scope,
          uid,
          `${target.nickname}: ${calc.beforeScore} -> ${calc.afterScore} (${sign}${calc.appliedDelta}${damperNote ? `, ${damperNote}` : ''}) [${calc.afterStage.label}] ${cleanReason}`.slice(0, 220),
          nowMs,
        );
      }
    }

    return {
      ok: true,
      groupId: gid,
      userId: uid,
      nickname: target.nickname,
      rawDelta: rawDisplay,
      appliedDelta: calc.appliedDelta,
      beforeScore: calc.beforeScore,
      afterScore: calc.afterScore,
      trust: afterTrust,
      intimacy: afterIntimacy,
      stage: calc.afterStage,
      beforeStage: calc.beforeStage,
      afterStage: calc.afterStage,
      stageChanged: calc.stageChanged,
      compositeProfile: resolveCompositeRelationshipProfile({ affinity: calc.afterScore, trust: afterTrust, intimacy: afterIntimacy }),
      damped: dampedAny,
      damperNote,
      reason: cleanReason,
      isOwnerMerged: isMergedOwner(uid, Boolean(wcFlag)),
      isAffectionMerged: mergedUser,
    };
  }

  function getAffectionOverview({ groupId = '', stage = '', lockedOnly = false, query = '', limit = 120 } = {}) {
    if (isClosed()) return { ok: false };
    const cleanGid = String(groupId || '').trim();
    const rawProfiles = listProfiles({
      groupId: cleanGid,
      limit: cleanGid ? Math.min(300, Math.max(20, Number(limit) || 120)) : 300,
    });
    // 全部范围视图下，已开启跨群/私聊或跨平台身份绑定的同人条目仅展示一行，避免重复臃肿
    let allProfiles = rawProfiles;
    if (!cleanGid) {
      const deduped = [];
      const mergedByUid = new Map();
      for (const p of rawProfiles) {
        const uid = String(p.userId || '').trim();
        const isMerged = Boolean(p.isOwnerMerged || p.isAffectionMerged);
        if (!isMerged || !uid) {
          deduped.push(p);
          continue;
        }
        const gid = String(p.groupId || '').trim();
        const lnk = p.linkedIdentity;
        const mergeKey = lnk
          ? `link:${lnk.qq}:${lnk.wechat}`
          : `${isWechatGroupId(gid) ? 'wechat' : 'qq'}:${uid}`;
        const existing = mergedByUid.get(mergeKey);
        if (!existing) {
          const entry = {
            ...p,
            mergedGroupIds: gid ? [gid] : [],
          };
          mergedByUid.set(mergeKey, entry);
          deduped.push(entry);
        } else {
          if (gid && !existing.mergedGroupIds.includes(gid)) {
            existing.mergedGroupIds.push(gid);
          }
          // 若存在 private 行，优先将代表作用域设为 private，同时补全最优昵称与连续天数
          if (isPrivateProfileGroupId(gid) && !isPrivateProfileGroupId(existing.groupId)) {
            const keepGroups = existing.mergedGroupIds;
            const prevNick = existing.nickname;
            const prevStreak = Number(existing.streakDays) || 0;
            const prevImprint = existing.activeImprint;
            Object.assign(existing, p);
            existing.mergedGroupIds = keepGroups;
            if ((!existing.nickname || existing.nickname === '私聊') && prevNick && prevNick !== '私聊') {
              existing.nickname = prevNick;
            }
            if (prevStreak > (Number(existing.streakDays) || 0)) {
              existing.streakDays = prevStreak;
            }
            if (!existing.activeImprint && prevImprint) {
              existing.activeImprint = prevImprint;
            }
          } else {
            if ((!existing.nickname || existing.nickname === '私聊') && p.nickname && p.nickname !== '私聊') {
              existing.nickname = p.nickname;
            }
            if ((Number(p.streakDays) || 0) > (Number(existing.streakDays) || 0)) {
              existing.streakDays = Number(p.streakDays) || 0;
            }
            if (!existing.activeImprint && p.activeImprint) {
              existing.activeImprint = p.activeImprint;
            }
          }
        }
      }
      allProfiles = deduped;
    }
    const stageCounts = {
      dislike: 0,
      normal: 0,
      familiar: 0,
      close: 0,
      intimate: 0,
      yearning: 0,
      locked: 0,
      total: allProfiles.length,
    };
    for (const p of allProfiles) {
      const k = p.affinityStage?.key || resolveAffectionStage(p.affinity).key;
      if (stageCounts[k] !== undefined) stageCounts[k] += 1;
      if (p.affinityLocked) stageCounts.locked += 1;
    }
    const q = String(query || '').trim().toLowerCase();
    const filtered = allProfiles.filter((p) => {
      if (lockedOnly && !p.affinityLocked) return false;
      if (stage && (p.affinityStage?.key || '') !== stage) return false;
      if (q) {
        const mergedIdsStr = Array.isArray(p.mergedGroupIds) ? p.mergedGroupIds.join(' ') : '';
        const hay = `${p.nickname || ''} ${p.dmNickname || ''} ${p.userId || ''} ${p.groupId || ''} ${mergedIdsStr} ${p.relation || ''} ${p.affinityNote || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    return {
      ok: true,
      config: getAffectionConfig(),
      stages: AFFECTION_STAGES,
      stageCounts,
      profiles: filtered,
      recentLogs: listAffectionLogs({ groupId: cleanGid, limit: 40 }),
    };
  }


  return {
    upsertProfile,
    deleteProfile,
    listMemberEvents,
    listProfiles,
    resolveTargetMember,
    insertAffectionLog,
    listAffectionLogs,
    setMemberAffection,
    applyAffectionDelta,
    getAffectionOverview,
  };
}
