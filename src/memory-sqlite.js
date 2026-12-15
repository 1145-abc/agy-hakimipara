import { createRecallExplainerMethod } from './memory/recall-explainer.js';
import { createSleepConsolidationMethods } from './memory/sleep-consolidation.js';
import { createAffectionAndProfileMethods } from './memory/affection-and-profiles.js';
import { createSelfPromisesAndHistoryMethods } from './memory/self-promises-and-history.js';
import { initSqliteMemorySchema } from './memory/schema-and-migrations.js';
import { createWikiDlqAndRelationMethods } from './memory/wiki-dlq-and-relations.js';
import { createRoleBondDiaryMethods } from './memory/role-bond-diary.js';
/**
 * SQLite 分层长期记忆 + 群友立体画像 + 夜间 Sleep 离线整理 (src/memory-sqlite.js)
 *
 * 基于 Node 22+ 原生内置 `node:sqlite`（零外部 C++ 编译依赖）：
 * - L0 `raw_events`：实时写入群聊与私聊消息流，自动保留最近窗口并在 Sleep 时裁剪；
 * - L1 `memory_facts` + `memory_facts_fts` (FTS5)：经质量门控过滤的客观事实与偏好，支持自动去重合并；
 * - L2 `member_profiles`：结合活跃度/互动亲密度/兴趣标签与印象文本的群友立体画像；
 * - 混合召回：SQLite FTS5 初筛 + `bm25-search.js` 中文二元分词 + 时间衰减重排；
 * - 夜间 Sleep 整理 (`runSleepConsolidation`)：凌晨离线合并重复事实、清除陈旧低权重噪音并从 L0 提取高频标签充实画像。
 */
import fs from 'node:fs';
import { Worker } from 'node:worker_threads';
import { createGroupEpisodes } from './group-episodes.js';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  computeJaccardSimilarity,
  computeMemoryClarity,
  computeMemoryDecayFactor,
  evaluateFirstEraProtection,
  formatFactByClarity,
  fuseRrfAndMmr,
  isShortTermStateFact,
  passesMemoryQueryGate,
  rankByBm25,
  selectHybridMemories,
  tokenizeMultilingual,
} from './bm25-search.js';
import { SENSITIVE_RE } from './sensitive.js';
import {
  AFFECTION_STAGES,
  DEFAULT_AFFECTION_CONFIG,
  computeAntiSpamMultiplier,
  computeDampedAffectionDelta,
  computeInactivityDecay,
  computeMoodMultiplier,
  computeStreakBonus,
  formatAffectionAttitudeLine,
  formatMultiDimAffectionPrompt,
  getAffectionBeijingDate,
  normalizeAffectionConfig,
  resolveActiveEmotionImprint,
  resolveCompositeRelationshipProfile,
  resolveAffectionStage,
  roundAffectionScore,
  roundDimensionScore,
} from './affection-system.js';
import {
  buildFactHooks,
  computeMoodCongruentBoost,
  createRecentInjectionTracker,
  expandQueryWithRecentContext,
  extractPromisesFromText,
  extractSelfFactsFromReply,
  formatSelfFactLine,
  getOppositeSelfCategory,
  groundSleepFact,
  hasPromiseCompletionCue,
  inferFactValence,
  isAskingAboutCatSelf,
  matchCompletedPromises,
  needsContextCorefExpansion,
  scoreDormantCandidate,
} from './cat-memory-v20.js';
import {
  computeMetMilestoneLine,
  computeNextSpecialDayOccurrence,
  describeSpecialDayCountdown,
  extractSpecialDaysFromText,
  getUpcomingMajorFestival,
} from './lunar-days.js';
import { WordGraph } from './word-graph.js';

export const MEMORY_SCHEMA_VERSION = 3;

import {
  AUTO_RULE_RELATIONS,
  BOT_SELF_SPECULATION_RE,
  STOP_TAGS,
  TRIVIAL_NOISE_RE,
  buildCjkFtsTerms,
  computeMemberBehaviorStats,
  cosineSimilarity,
  extractInterestTagsFromTexts,
  extractMemberAliasesFromContext,
  extractMemberFactsFromTexts,
  extractNicknameRoots,
  filterEventsWithAntiFeedbackFirewall,
  isCleanTagToken,
  jaccardBigram,
  normalizeProfileGroupId,
  passesMemoryQualityGate,
  sanitizeDisplayName,
  summarizeActiveTimeSlot,
} from './memory/text-and-member-heuristics.js';
import { buildMemoryStarMapGraph, runBackfillFromSocialV2 } from './memory/star-map-and-backfill.js';

export {
  buildCjkFtsTerms,
  cosineSimilarity,
  extractMemberFactsFromTexts,
  filterEventsWithAntiFeedbackFirewall,
  passesMemoryQualityGate,
  sanitizeDisplayName,
};

export function createSqliteMemoryEngine({
  stateDir = '',
  affectionConfig = DEFAULT_AFFECTION_CONFIG,
  getOwnerQq = null,
  getOwnerWechatId = null,
  getIdentityLinks = null,
  getMoodState = null,
  getRoleText = null,
  getRoleName = null,
  log = () => {},
} = {}) {
  fs.mkdirSync(stateDir, { recursive: true });
  const dbPath = path.join(stateDir, 'memory-v2.sqlite');
  const db = new DatabaseSync(dbPath);
  let closed = false;
  let affCfg = normalizeAffectionConfig(affectionConfig);
  const recentInjectionTracker = createRecentInjectionTracker();
  let hasSupersededFactsCache = null;
  const preparedStmtPool = new Map();
  const MAX_PREPARED_STMT_POOL = 320;
  function prepareCached(sql) {
    let stmt = preparedStmtPool.get(sql);
    if (stmt) {
      preparedStmtPool.delete(sql);
      preparedStmtPool.set(sql, stmt);
      return stmt;
    }
    stmt = db.prepare(sql);
    if (preparedStmtPool.size >= MAX_PREPARED_STMT_POOL) {
      const oldestKey = preparedStmtPool.keys().next().value;
      if (oldestKey !== undefined) preparedStmtPool.delete(oldestKey);
    }
    preparedStmtPool.set(sql, stmt);
    return stmt;
  }
  db.prepareCached = prepareCached;

  function resolveOwnerQq() {
    try {
      const raw = typeof getOwnerQq === 'function' ? getOwnerQq() : getOwnerQq;
      const clean = String(raw ?? '').trim().replace(/^qq:(?:private:)?/i, '').replace(/\D/g, '');
      return /^\d{5,15}$/.test(clean) ? clean : '';
    } catch {
      return '';
    }
  }

  function resolveOwnerWechatId() {
    try {
      const raw = typeof getOwnerWechatId === 'function' ? getOwnerWechatId() : getOwnerWechatId;
      const clean = String(raw ?? '').trim().replace(/^wechat:(?:private:)?/i, '').replace(/\D/g, '');
      return /^\d{5,24}$/.test(clean) ? clean : '';
    } catch {
      return '';
    }
  }

  function isNumericUserUid(uid) {
    const s = String(uid || '').trim();
    return /^\d+$/.test(s) && s !== '0';
  }

  function isWechatGroupId(gid) {
    return String(gid || '').trim().toLowerCase().startsWith('wechat:');
  }

  function isPrivateProfileGroupId(gid) {
    return gid === 'private' || gid === 'wechat:private';
  }

  function formatProfileScope(gid, uid) {
    if (gid === 'wechat:private') return `wechat:private:${uid}`;
    if (gid === 'private') return `private:${uid}`;
    if (isWechatGroupId(gid)) return `wechat:group:${String(gid).slice('wechat:'.length)}`;
    return `group:${gid}`;
  }

  function resolveActiveIdentityLinks() {
    const ownerQq = resolveOwnerQq();
    const ownerWx = resolveOwnerWechatId();
    const out = [];
    const usedQq = new Set();
    const usedWx = new Set();
    if (ownerQq && ownerWx) {
      out.push({ id: '__owner__', label: '主人', qq: ownerQq, wechat: ownerWx, isOwner: true });
      usedQq.add(ownerQq);
      usedWx.add(ownerWx);
    }
    let rawList = [];
    try {
      const v = typeof getIdentityLinks === 'function' ? getIdentityLinks() : getIdentityLinks;
      if (Array.isArray(v)) rawList = v;
    } catch {}
    for (const item of rawList) {
      if (!item || typeof item !== 'object' || item.enabled === false) continue;
      const qq = String(item.qq ?? '').trim().replace(/^qq:(?:private:)?/i, '').replace(/\D/g, '');
      const wx = String(item.wechatResolved ?? item.wechat ?? '').trim().replace(/^wechat:(?:private:)?/i, '').replace(/\D/g, '');
      if (!isNumericUserUid(qq) || !isNumericUserUid(wx)) continue;
      if (!item.isOwner && ((ownerQq && qq === ownerQq) || (ownerWx && wx === ownerWx))) continue;
      if (usedQq.has(qq) || usedWx.has(wx)) continue;
      usedQq.add(qq);
      usedWx.add(wx);
      out.push({
        id: String(item.id || `link_${qq}_${wx}`).slice(0, 64),
        label: sanitizeDisplayName(String(item.label || ''), 32),
        qq,
        wechat: wx,
        isOwner: Boolean(item.isOwner),
      });
    }
    return out;
  }

  function findIdentityLink(uid, isWechat = false) {
    const clean = String(uid || '').trim();
    if (!isNumericUserUid(clean)) return null;
    const links = resolveActiveIdentityLinks();
    return links.find((l) => (isWechat ? l.wechat === clean : l.qq === clean)) || null;
  }

  function getIdentityCluster(uid, isWechat = false) {
    const clean = String(uid || '').trim();
    const wcFlag = isWechat ? 1 : 0;
    if (!clean) return { members: [], link: null };
    const link = findIdentityLink(clean, isWechat);
    const members = [{ uid: clean, wcFlag }];
    if (link) {
      const peerUid = isWechat ? link.qq : link.wechat;
      const peerWcFlag = isWechat ? 0 : 1;
      if (peerUid && !(peerUid === clean && peerWcFlag === wcFlag)) {
        members.push({ uid: peerUid, wcFlag: peerWcFlag });
      }
    }
    return { members, link };
  }

  function buildClusterWhereSql(members, uidCol = 'user_id', gidCol = 'group_id') {
    if (!Array.isArray(members) || !members.length) return { sql: '1 = 0', args: [] };
    const clauses = [];
    const args = [];
    for (const m of members) {
      clauses.push(
        m.wcFlag === 1
          ? `(${uidCol} = ? AND LOWER(${gidCol}) LIKE 'wechat:%')`
          : `(${uidCol} = ? AND LOWER(${gidCol}) NOT LIKE 'wechat:%')`,
      );
      args.push(m.uid);
    }
    return { sql: clauses.length === 1 ? clauses[0] : `(${clauses.join(' OR ')})`, args };
  }

  function isMergedOwner(uid, isWechat = false) {
    if (affCfg.mergeOwnerAffection === false) return false;
    const clean = String(uid || '').trim();
    if (!clean) return false;
    if (isWechat) {
      const ownerWx = resolveOwnerWechatId();
      return Boolean(ownerWx && clean === ownerWx);
    }
    const ownerQq = resolveOwnerQq();
    return Boolean(ownerQq && clean === ownerQq);
  }

  function isMergedUser(uid, isWechat = false) {
    const clean = String(uid || '').trim();
    if (!isNumericUserUid(clean)) return false;
    if (affCfg.mergeAllUserAffection !== false) return true;
    if (isMergedOwner(clean, isWechat)) return true;
    return Boolean(findIdentityLink(clean, isWechat));
  }

  function getAffectionConfig() {
    return { ...affCfg };
  }

  function setAffectionConfig(nextCfg = {}) {
    affCfg = normalizeAffectionConfig(nextCfg, affCfg);
    return getAffectionConfig();
  }

  initSqliteMemorySchema(db, log);

  function getSchemaVersion() {
    if (closed) return 0;
    try {
      return Number(db.prepareCached('PRAGMA user_version').get()?.user_version) || 0;
    } catch {
      return 0;
    }
  }

  function createHotBackup({ reason = 'manual', maxBackups = 3 } = {}) {
    if (closed) return { ok: false, error: 'closed' };
    try {
      const backupsDir = path.join(stateDir, 'backups');
      fs.mkdirSync(backupsDir, { recursive: true });
      const curVer = getSchemaVersion();
      const safeReason = String(reason || 'manual').replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 32) || 'manual';
      const fileName = `memory-v2.v${curVer}-${Date.now()}-${safeReason}.bak.sqlite`;
      const backupPath = path.join(backupsDir, fileName);
      const escapedPath = backupPath.replace(/'/g, "''");
      db.exec(`VACUUM INTO '${escapedPath}';`);
      const cap = Math.max(1, Math.min(20, Math.round(Number(maxBackups) || 3)));
      const files = fs.readdirSync(backupsDir)
        .filter((f) => /^memory-v2\..*\.bak\.sqlite$/i.test(f))
        .map((f) => {
          const full = path.join(backupsDir, f);
          let mtimeMs = 0;
          try { mtimeMs = fs.statSync(full).mtimeMs || 0; } catch {}
          return { name: f, full, mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
      for (const stale of files.slice(cap)) {
        try { fs.rmSync(stale.full, { force: true }); } catch {}
      }
      return { ok: true, backupPath, schemaVersion: curVer };
    } catch (err) {
      log(`[memory-sqlite] 热备份失败: ${err?.message ?? err}`);
      return { ok: false, error: err?.message ?? String(err) };
    }
  }

  try {
    const prevSchemaVer = getSchemaVersion();
    if (prevSchemaVer < MEMORY_SCHEMA_VERSION) {
      const existingDataCount = (
        (Number(db.prepareCached('SELECT COUNT(*) AS c FROM raw_events').get()?.c) || 0)
        + (Number(db.prepareCached('SELECT COUNT(*) AS c FROM memory_facts').get()?.c) || 0)
        + (Number(db.prepareCached('SELECT COUNT(*) AS c FROM member_profiles').get()?.c) || 0)
      );
      if (existingDataCount > 0) {
        createHotBackup({ reason: `migrate_v${prevSchemaVer}_to_v${MEMORY_SCHEMA_VERSION}` });
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec('DELETE FROM raw_events_seg_fts; DELETE FROM memory_facts_seg_fts;');
        const insRawSeg = db.prepareCached('INSERT INTO raw_events_seg_fts(rowid, terms) VALUES (?, ?)');
        const allEvents = db.prepareCached('SELECT id, nickname, text FROM raw_events').all();
        for (const ev of allEvents) {
          const terms = buildCjkFtsTerms(`${ev.nickname || ''} ${ev.text || ''}`);
          if (terms) insRawSeg.run(ev.id, terms);
        }
        const insFactSeg = db.prepareCached('INSERT INTO memory_facts_seg_fts(rowid, terms) VALUES (?, ?)');
        const allFacts = db.prepareCached('SELECT id, fact_key, hooks, content FROM memory_facts').all();
        for (const fc of allFacts) {
          const terms = buildCjkFtsTerms(`${fc.fact_key || ''} ${fc.hooks || ''} ${fc.content || ''}`);
          if (terms) insFactSeg.run(fc.id, terms);
        }
        db.exec(`PRAGMA user_version = ${MEMORY_SCHEMA_VERSION};`);
        db.exec('COMMIT');
      } catch (migErr) {
        try { db.exec('ROLLBACK'); } catch {}
        throw migErr;
      }
    }
  } catch (err) {
    log(`[memory-sqlite] Schema v${MEMORY_SCHEMA_VERSION} 迁移/CJK FTS 回填失败: ${err?.message ?? err}`);
  }

  // 清洗早期从协议端带入的 NTQQ 群名片 Protobuf 扩展字节与控制字符（如 □□□、$²、$®）
  try {
    const dirtyEvents = db.prepareCached(`SELECT id, group_id, user_id, nickname FROM raw_events WHERE nickname <> ''`).all();
    const stmtFixEventNick = db.prepareCached(`UPDATE raw_events SET nickname = ? WHERE id = ?`);
    const fixedByMember = new Map();
    for (const r of dirtyEvents) {
      if (/[\u0000-\u001F\u007F-\u009F\uFFFD]/.test(String(r.nickname || ''))) {
        const cn = sanitizeDisplayName(r.nickname, 40);
        if (cn !== r.nickname) {
          stmtFixEventNick.run(cn, r.id);
          if (cn && r.group_id && r.user_id) {
            fixedByMember.set(`${r.group_id}:${r.user_id}`, { gid: r.group_id, uid: r.user_id, nick: cn });
          }
        }
      }
    }
    const stmtSetCleanNick = db.prepareCached(`UPDATE member_profiles SET nickname = ? WHERE group_id = ? AND user_id = ?`);
    for (const item of fixedByMember.values()) {
      stmtSetCleanNick.run(item.nick, item.gid, item.uid);
    }
    const dirtyProfs = db.prepareCached(`SELECT group_id, user_id, nickname, dm_nickname FROM member_profiles`).all();
    const stmtFixNick = db.prepareCached(`UPDATE member_profiles SET nickname = ?, dm_nickname = ? WHERE group_id = ? AND user_id = ?`);
    for (const r of dirtyProfs) {
      const stripLegacyTail = (s) => sanitizeDisplayName(String(s || '').replace(/\$[\u00A0-\u00FF]+$/g, ''), 40);
      const cn = stripLegacyTail(r.nickname);
      const cdn = stripLegacyTail(r.dm_nickname);
      if (cn !== (r.nickname || '') || cdn !== (r.dm_nickname || '')) {
        stmtFixNick.run(cn, cdn, r.group_id, r.user_id);
      }
    }
  } catch {}

  function safeParseJsonArray(raw, maxLen = 12) {
    try {
      const parsed = JSON.parse(raw || '[]');
      return Array.isArray(parsed) ? parsed.slice(0, maxLen) : [];
    } catch {
      return [];
    }
  }

  function safeParseJsonObj(raw) {
    try {
      const parsed = JSON.parse(raw || '{}');
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  function syncUserAffectionRows(uid, snapshot = {}, sourceGroupId = '') {
    const isWc = isWechatGroupId(sourceGroupId);
    if (closed || !isMergedUser(uid, isWc)) return 0;
    const cleanUid = String(uid).trim();
    const { members } = getIdentityCluster(cleanUid, isWc);
    const where = buildClusterWhereSql(members, 'user_id', 'group_id');
    const rows = db.prepareCached(`SELECT group_id, user_id FROM member_profiles WHERE ${where.sql}`).all(...where.args);
    if (!rows.length) return 0;
    const aff = roundAffectionScore(snapshot.affinity ?? 0);
    const tru = roundDimensionScore(snapshot.trust ?? 0);
    const intm = roundDimensionScore(snapshot.intimacy ?? 0);
    const locked = snapshot.affinity_locked ? 1 : 0;
    const note = String(snapshot.affinity_note || '').slice(0, 120);
    const updatedAt = Number(snapshot.affinity_updated_at) || 0;
    const streakDays = Math.max(0, Math.round(Number(snapshot.streak_days) || 0));
    const lastDate = String(snapshot.last_interaction_date || '').slice(0, 16);
    const impJson = typeof snapshot.emotion_imprint_json === 'string'
      ? snapshot.emotion_imprint_json
      : JSON.stringify(snapshot.emotion_imprint_json || {});
    const msJson = typeof snapshot.milestones_json === 'string'
      ? snapshot.milestones_json
      : JSON.stringify(Array.isArray(snapshot.milestones_json) ? snapshot.milestones_json : []);
    const res = db.prepareCached(`
      UPDATE member_profiles SET
        affinity = ?,
        trust = ?,
        intimacy = ?,
        affinity_locked = ?,
        affinity_note = ?,
        affinity_updated_at = ?,
        streak_days = ?,
        last_interaction_date = ?,
        emotion_imprint_json = ?,
        milestones_json = ?
      WHERE ${where.sql}
    `).run(aff, tru, intm, locked, note, updatedAt, streakDays, lastDate, impJson, msJson, ...where.args);
    return Number(res.changes) || 0;
  }

  function syncOwnerAffectionRows(uid, snapshot = {}, sourceGroupId = '') {
    return syncUserAffectionRows(uid, snapshot, sourceGroupId);
  }

  function mergeUserAffectionGroup(uid, isWechat = false) {
    const cleanUid = String(uid || '').trim();
    if (closed || !isNumericUserUid(cleanUid)) return { ok: true, mergedCount: 0 };
    const { members } = getIdentityCluster(cleanUid, isWechat);
    const where = buildClusterWhereSql(members, 'user_id', 'group_id');
    // 新索引按群号排列。同等条件下仍按原表 rowid 顺序选取锁定值、备注等，
    // 下方各跨群 LIMIT 1 查询也用相同的末位排序，不改变平台或身份条件。
    const rows = db.prepareCached(`SELECT * FROM member_profiles WHERE ${where.sql} ORDER BY rowid ASC`).all(...where.args);
    if (rows.length <= 1) return { ok: true, mergedCount: 0 };

    const lockedRows = rows.filter((r) => Boolean(r.affinity_locked));
    const authRow = lockedRows.length > 0
      ? lockedRows.sort((a, b) => (Number(b.affinity_updated_at) || 0) - (Number(a.affinity_updated_at) || 0))[0]
      : null;

    const bestAff = authRow
      ? roundAffectionScore(authRow.affinity)
      : Math.max(...rows.map((r) => roundAffectionScore(r.affinity)));
    const bestTrust = Math.max(...rows.map((r) => roundDimensionScore(r.trust)));
    const bestIntimacy = Math.max(...rows.map((r) => roundDimensionScore(r.intimacy)));
    const bestStreak = Math.max(...rows.map((r) => Number(r.streak_days) || 0));
    const dates = rows.map((r) => String(r.last_interaction_date || '')).filter(Boolean).sort();
    const bestDate = dates.length > 0 ? dates[dates.length - 1] : '';
    const latestAffTs = Math.max(...rows.map((r) => Number(r.affinity_updated_at) || 0));
    const bestNote = authRow
      ? String(authRow.affinity_note || '')
      : (rows.find((r) => String(r.affinity_note || '').trim())?.affinity_note || '');

    let latestImp = {};
    let latestImpAt = 0;
    for (const r of rows) {
      const imp = safeParseJsonObj(r.emotion_imprint_json);
      if (imp?.label && (Number(imp.createdAt) || 0) >= latestImpAt) {
        latestImp = imp;
        latestImpAt = Number(imp.createdAt) || 0;
      }
    }

    const msMap = new Map();
    for (const r of rows) {
      for (const m of safeParseJsonArray(r.milestones_json, 24)) {
        if (!m || !m.text) continue;
        const k = `${String(m.text).slice(0, 24)}:${Math.floor((Number(m.createdAt) || 0) / 60000)}`;
        if (!msMap.has(k)) msMap.set(k, m);
      }
    }
    const mergedMilestones = [...msMap.values()]
      .sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0))
      .slice(-12);

    const changed = syncUserAffectionRows(cleanUid, {
      affinity: bestAff,
      trust: bestTrust,
      intimacy: bestIntimacy,
      affinity_locked: Boolean(authRow),
      affinity_note: bestNote,
      affinity_updated_at: latestAffTs,
      streak_days: bestStreak,
      last_interaction_date: bestDate,
      emotion_imprint_json: JSON.stringify(latestImp),
      milestones_json: JSON.stringify(mergedMilestones),
    }, isWechat ? 'wechat:merged' : '');
    return { ok: true, mergedCount: changed, affinity: bestAff, trust: bestTrust, intimacy: bestIntimacy };
  }

  function mergeOwnerAffectionNow() {
    if (closed || (affCfg.mergeOwnerAffection === false && affCfg.mergeAllUserAffection === false)) {
      return { ok: true, mergedCount: 0 };
    }
    const ownerQq = resolveOwnerQq();
    const ownerWx = resolveOwnerWechatId();
    if (ownerQq) return mergeUserAffectionGroup(ownerQq, false);
    if (ownerWx) return mergeUserAffectionGroup(ownerWx, true);
    return { ok: true, mergedCount: 0 };
  }

  function mergeAllUsersAffectionNow() {
    if (closed) return { ok: true, mergedUsers: 0, mergedCount: 0 };
    let mergedUsers = 0;
    let mergedCount = 0;
    const visitedClusters = new Set();
    for (const link of resolveActiveIdentityLinks()) {
      if (link.isOwner && affCfg.mergeOwnerAffection === false && affCfg.mergeAllUserAffection === false) continue;
      const cKey = `link:${link.qq}:${link.wechat}`;
      if (visitedClusters.has(cKey)) continue;
      visitedClusters.add(cKey);
      visitedClusters.add(`qq:${link.qq}`);
      visitedClusters.add(`wechat:${link.wechat}`);
      const r = mergeUserAffectionGroup(link.qq, false);
      if ((r.mergedCount || 0) > 0) {
        mergedUsers += 1;
        mergedCount += r.mergedCount || 0;
      }
    }
    if (affCfg.mergeAllUserAffection === false) {
      const owRes = mergeOwnerAffectionNow();
      if (mergedUsers === 0 && (owRes.mergedCount || 0) > 0) {
        mergedUsers = 1;
        mergedCount = owRes.mergedCount || 0;
      }
      return { ok: true, mergedUsers, mergedCount };
    }
    const dupUsers = db.prepareCached(`
      SELECT DISTINCT user_id
      FROM member_profiles
      GROUP BY user_id
      HAVING COUNT(*) > 1
    `).all();
    for (const row of dupUsers) {
      const uid = String(row?.user_id || '').trim();
      if (!isNumericUserUid(uid)) continue;
      let userSynced = 0;
      if (!visitedClusters.has(`qq:${uid}`)) {
        visitedClusters.add(`qq:${uid}`);
        userSynced += mergeUserAffectionGroup(uid, false).mergedCount || 0;
      }
      if (!visitedClusters.has(`wechat:${uid}`)) {
        visitedClusters.add(`wechat:${uid}`);
        userSynced += mergeUserAffectionGroup(uid, true).mergedCount || 0;
      }
      if (userSynced > 0) {
        mergedUsers += 1;
        mergedCount += userSynced;
      }
    }
    return { ok: true, mergedUsers, mergedCount };
  }

  function writeAudit(action, targetType, scope = '', targetId = '', detail = '', nowMs = Date.now()) {
    if (closed) return;
    try {
      db.prepareCached(`
        INSERT INTO memory_audits(action, target_type, scope, target_id, detail, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        String(action || '').slice(0, 32),
        String(targetType || '').slice(0, 24),
        String(scope || '').slice(0, 64),
        String(targetId || '').slice(0, 64),
        String(detail || '').slice(0, 240),
        Number(nowMs) || Date.now(),
      );
      const cnt = Number(db.prepareCached(`SELECT COUNT(*) AS c FROM memory_audits`).get()?.c) || 0;
      if (cnt > 500) {
        const cut = db.prepareCached(`SELECT id FROM memory_audits ORDER BY id DESC LIMIT 1 OFFSET 499`).get();
        if (cut?.id) db.prepareCached(`DELETE FROM memory_audits WHERE id < ?`).run(cut.id);
      }
    } catch {}
  }

  const stmtInsertEvent = db.prepareCached(`
    INSERT INTO raw_events(scope, group_id, user_id, nickname, text, is_self, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtUpsertActivity = db.prepareCached(`
    INSERT INTO member_profiles(group_id, user_id, nickname, summary, tags_json, msg_count, interaction_count, affinity, last_seen_at, updated_at)
    VALUES (?, ?, ?, '', '[]', 1, ?, MIN(?, ?), ?, ?)
    ON CONFLICT(group_id, user_id) DO UPDATE SET
      nickname = CASE WHEN excluded.nickname <> '' THEN excluded.nickname ELSE member_profiles.nickname END,
      msg_count = member_profiles.msg_count + 1,
      interaction_count = member_profiles.interaction_count + excluded.interaction_count,
      affinity = CASE
        WHEN COALESCE(member_profiles.affinity_locked, 0) = 1 THEN member_profiles.affinity
        WHEN member_profiles.affinity < 0 THEN member_profiles.affinity
        WHEN ? <= 0 OR member_profiles.affinity >= ? THEN member_profiles.affinity
        ELSE MIN(?, member_profiles.affinity + excluded.affinity)
      END,
      last_seen_at = MAX(member_profiles.last_seen_at, excluded.last_seen_at),
      updated_at = excluded.updated_at
  `);
  const stmtSelectScopeFacts = db.prepareCached(`
    SELECT id, scope, kind, category, fact_key, event_date, owner_uid, visibility, no_inject, COALESCE(first_era, 0) AS first_era, superseded_by, content, hooks, quote, importance, COALESCE(intrinsic_weight, 0) AS intrinsic_weight, COALESCE(valence, 0) AS valence, COALESCE(rolled_into, 0) AS rolled_into, hits, created_at, updated_at
    FROM memory_facts WHERE scope = ? AND archived = 0 ORDER BY updated_at DESC LIMIT 150
  `);
  const stmtInsertFact = db.prepareCached(`
    INSERT INTO memory_facts(scope, kind, category, fact_key, event_date, owner_uid, visibility, no_inject, first_era, archived, content, hooks, quote, importance, intrinsic_weight, valence, hits, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, 1, ?, ?)
  `);
  const stmtBumpFact = db.prepareCached(`
    UPDATE memory_facts
    SET hits = hits + 1,
        importance = MAX(importance, ?),
        intrinsic_weight = MAX(COALESCE(intrinsic_weight, 0), importance, ?),
        no_inject = MAX(COALESCE(no_inject, 0), ?),
        first_era = MAX(COALESCE(first_era, 0), ?),
        hooks = CASE WHEN COALESCE(hooks, '') = '' AND ? <> '' THEN ? ELSE hooks END,
        quote = CASE WHEN COALESCE(quote, '') = '' AND ? <> '' THEN ? ELSE quote END,
        updated_at = ?
    WHERE id = ?
  `);
  const stmtDeleteFact = db.prepareCached(`DELETE FROM memory_facts WHERE id = ?`);
  const stmtDelRawSegFts = db.prepareCached(`DELETE FROM raw_events_seg_fts WHERE rowid = ?`);
  const stmtInsRawSegFts = db.prepareCached(`INSERT INTO raw_events_seg_fts(rowid, terms) VALUES (?, ?)`);
  const stmtDelFactSegFts = db.prepareCached(`DELETE FROM memory_facts_seg_fts WHERE rowid = ?`);
  const stmtInsFactSegFts = db.prepareCached(`INSERT INTO memory_facts_seg_fts(rowid, terms) VALUES (?, ?)`);

  function checkHasSupersededFacts() {
    if (closed) return false;
    if (hasSupersededFactsCache !== null) return hasSupersededFactsCache;
    try {
      const row = db.prepareCached('SELECT 1 AS ok FROM memory_facts WHERE superseded_by > 0 LIMIT 1').get();
      hasSupersededFactsCache = Boolean(row?.ok);
    } catch {
      hasSupersededFactsCache = false;
    }
    return hasSupersededFactsCache;
  }

  function upsertRawEventSegFts(rowId, nickname, text) {
    const id = Number(rowId);
    if (!Number.isSafeInteger(id) || id <= 0) return;
    try {
      stmtDelRawSegFts.run(id);
      const terms = buildCjkFtsTerms(`${nickname || ''} ${text || ''}`);
      if (terms) stmtInsRawSegFts.run(id, terms);
    } catch {}
  }

  function upsertMemoryFactSegFts(rowId, content, factKey = '', hooks = '') {
    const id = Number(rowId);
    if (!Number.isSafeInteger(id) || id <= 0) return;
    try {
      stmtDelFactSegFts.run(id);
      const terms = buildCjkFtsTerms(`${factKey || ''} ${hooks || ''} ${content || ''}`);
      if (terms) stmtInsFactSegFts.run(id, terms);
    } catch {}
  }

  function isOwnerMemoryFact(scope, ownerUid, ownerQq, ownerWx = '') {
    const sc = String(scope || '').trim().toLowerCase();
    const cleanOwnerUid = String(ownerUid || '').trim();
    const isWcSc = sc.startsWith('wechat:');
    if (sc === 'desktop:pet' && (ownerQq || ownerWx)) return true;
    if (ownerQq) {
      if (!isWcSc && cleanOwnerUid === ownerQq) return true;
      if (sc === `private:${ownerQq}` || sc === `qq:private:${ownerQq}`) return true;
    }
    if (ownerWx) {
      if (isWcSc && cleanOwnerUid === ownerWx) return true;
      if (sc === `wechat:private:${ownerWx}`) return true;
    }
    return false;
  }

  /**
   * 单调锚定与主人（ownerQQ / ownerWechatId）的初遇时间戳（取历史已持久化锚点、raw_events 与 memory_facts 最早正整数时间），
   * 防止后期 L0 裁剪导致初遇基准向后漂移。
   */
  function resolveFirstOwnerAt(ownerQq = resolveOwnerQq(), candidateTs = 0) {
    if (closed) return 0;
    const cleanOwner = String(ownerQq || '').trim();
    const ownerWx = resolveOwnerWechatId();
    const anchorId = cleanOwner || (ownerWx ? `wx_${ownerWx}` : '');
    if (!anchorId) return 0;
    const metaKey = `first_owner_at:${anchorId}`;
    let best = 0;
    const consider = (ts) => {
      const n = Number(ts) || 0;
      if (n > 0 && (best === 0 || n < best)) best = n;
    };
    consider(candidateTs);
    let storedTs = 0;
    try {
      const metaRow = db.prepareCached(`SELECT meta_value FROM memory_kv_meta WHERE meta_key = ?`).get(metaKey);
      storedTs = Number(metaRow?.meta_value) || 0;
      consider(storedTs);
    } catch {}
    if (cleanOwner) {
      const privBare = `private:${cleanOwner}`;
      const privQq = `qq:private:${cleanOwner}`;
      try {
        const rawMin = db.prepareCached(`
          SELECT MIN(created_at) AS min_ts FROM raw_events
          WHERE created_at > 0 AND ((user_id = ? AND LOWER(scope) NOT LIKE 'wechat:%') OR scope = ? OR scope = ? OR LOWER(scope) = 'desktop:pet')
        `).get(cleanOwner, privBare, privQq);
        consider(rawMin?.min_ts);
      } catch {}
      try {
        const factMin = db.prepareCached(`
          SELECT MIN(created_at) AS min_ts FROM memory_facts
          WHERE created_at > 0 AND ((owner_uid = ? AND LOWER(scope) NOT LIKE 'wechat:%') OR scope = ? OR scope = ? OR LOWER(scope) = 'desktop:pet')
        `).get(cleanOwner, privBare, privQq);
        consider(factMin?.min_ts);
      } catch {}
    }
    if (ownerWx) {
      const privWx = `wechat:private:${ownerWx}`;
      try {
        const rawMinWx = db.prepareCached(`
          SELECT MIN(created_at) AS min_ts FROM raw_events
          WHERE created_at > 0 AND ((user_id = ? AND LOWER(scope) LIKE 'wechat:%') OR scope = ?)
        `).get(ownerWx, privWx);
        consider(rawMinWx?.min_ts);
      } catch {}
      try {
        const factMinWx = db.prepareCached(`
          SELECT MIN(created_at) AS min_ts FROM memory_facts
          WHERE created_at > 0 AND ((owner_uid = ? AND LOWER(scope) LIKE 'wechat:%') OR scope = ?)
        `).get(ownerWx, privWx);
        consider(factMinWx?.min_ts);
      } catch {}
    }
    if (best > 0 && (storedTs <= 0 || best < storedTs)) {
      try {
        db.prepareCached(`
          INSERT INTO memory_kv_meta(meta_key, meta_value, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(meta_key) DO UPDATE SET
            meta_value = excluded.meta_value,
            updated_at = excluded.updated_at
        `).run(metaKey, String(best), Date.now());
      } catch {}
    }
    return best;
  }

  /**
   * 在 Sleep 阶段 2 衰减/清理前同步回填主人初遇 30 天内的历史事实（兼容升级前的存量库与乱序补写记录）。
   */
  function syncOwnerFirstEraFactsInTx() {
    const ownerQq = resolveOwnerQq();
    const ownerWx = resolveOwnerWechatId();
    const seedOwner = ownerQq || ownerWx;
    if (!seedOwner) return 0;
    const firstMeetAt = resolveFirstOwnerAt(ownerQq);
    if (firstMeetAt <= 0) return 0;
    const windowEnd = firstMeetAt + 30 * 24 * 60 * 60 * 1000;
    const windowStart = Math.max(1, firstMeetAt - 3600_000);
    const conds = ["LOWER(scope) = 'desktop:pet'"];
    const condArgs = [];
    if (ownerQq) {
      conds.push("(owner_uid = ? AND LOWER(scope) NOT LIKE 'wechat:%')", 'scope = ?', 'scope = ?');
      condArgs.push(ownerQq, `private:${ownerQq}`, `qq:private:${ownerQq}`);
    }
    if (ownerWx) {
      conds.push("(owner_uid = ? AND LOWER(scope) LIKE 'wechat:%')", 'scope = ?');
      condArgs.push(ownerWx, `wechat:private:${ownerWx}`);
    }
    const rows = db.prepareCached(`
      SELECT id, fact_key, content, created_at
      FROM memory_facts
      WHERE COALESCE(first_era, 0) = 0
        AND created_at >= ? AND created_at < ?
        AND (${conds.join(' OR ')})
    `).all(windowStart, windowEnd, ...condArgs);
    if (!rows.length) return 0;
    const stmtSetFirstEra = db.prepareCached(`UPDATE memory_facts SET first_era = 1 WHERE id = ?`);
    let marked = 0;
    for (const r of rows) {
      const check = evaluateFirstEraProtection({
        ownerQq: seedOwner,
        firstMeetAt,
        createdAt: r.created_at,
        seed: `${r.fact_key || ''}|${r.content || ''}`,
      });
      if (check.protected) {
        stmtSetFirstEra.run(r.id);
        marked += 1;
      }
    }
    return marked;
  }

  let lastFirstEraSyncedOwner = '';
  function ensureOwnerFirstEraSynced() {
    if (closed) return;
    const ownerQq = resolveOwnerQq();
    const ownerWx = resolveOwnerWechatId();
    const syncKey = `${ownerQq}|${ownerWx}`;
    if ((!ownerQq && !ownerWx) || syncKey === lastFirstEraSyncedOwner) return;
    try {
      syncOwnerFirstEraFactsInTx();
      lastFirstEraSyncedOwner = syncKey;
    } catch {}
  }

  /**
   * 猫的记忆主动 `<lookup/>` 回想命中升温：
   * 仅在宿主执行主动回想检索命中时累加 hits 并刷新 updated_at，使模糊/残影记忆重新恢复鲜明，
   * 同时严格避免只读 WebUI 预览/诊断误改记忆热度。
   */
  function touchRecalledFacts(factIds = [], { nowMs = Date.now() } = {}) {
    if (closed) return { ok: false, touched: 0, ids: [] };
    const ids = [...new Set(
      (Array.isArray(factIds) ? factIds : [factIds])
        .map((x) => Number(x))
        .filter((n) => Number.isSafeInteger(n) && n > 0),
    )].slice(0, 20);
    if (ids.length === 0) return { ok: true, touched: 0, ids: [] };
    const ts = Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Math.round(Number(nowMs)) : Date.now();
    const holders = ids.map(() => '?').join(', ');
    const res = db.prepareCached(`
      UPDATE memory_facts
      SET hits = COALESCE(hits, 1) + 1,
          importance = MAX(importance, MIN(COALESCE(NULLIF(intrinsic_weight, 0), importance), 4)),
          updated_at = MAX(COALESCE(updated_at, 0), ?)
      WHERE id IN (${holders}) AND archived = 0
    `).run(ts, ...ids);
    return { ok: true, touched: Number(res.changes) || 0, ids };
  }

  function trackingScope(scope) {
    return String(scope || 'global').replace(/^qq:(?=(group|private):)/i, '');
  }

  function clearRecentInjections(scope) {
    recentInjectionTracker.clear(scope ? trackingScope(scope) : undefined);
  }

  const wordGraphCache = new Map();
  const {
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
  } = createSelfPromisesAndHistoryMethods({
    db,
    isClosed: () => closed,
    getRoleText,
    wordGraphCache,
    isPrivateMemoryScope: (...a) => isPrivateMemoryScope(...a),
    buildOwnerInteropPlan: (...a) => buildOwnerInteropPlan(...a),
  });

  const {
    resolveRoleBondPeerKey, getRoleBond, listRoleBonds, upsertRoleBond,
    noteRoleBondTurn, addRoleDiaryEntry, listRoleDiaries, deleteRoleDiaryEntry,
    applyRoleBondTagsForSession, buildRoleBondPromptLines,
  } = createRoleBondDiaryMethods({
    db, isClosed: () => closed, getRoleName,
    resolveOwnerQq: () => resolveOwnerQq(),
    resolveOwnerWechatId: () => resolveOwnerWechatId() || String((typeof getOwnerWechatId === 'function' ? getOwnerWechatId() : getOwnerWechatId) || '').trim().replace(/^wechat:(?:private:)?/i, ''),
    sanitizeDisplayName,
  });

  function recordEvent({
    scope = '',
    groupId = '',
    userId = '',
    nickname = '',
    text = '',
    isSelf = false,
    isDirectToBot = false,
    ts = Date.now(),
  } = {}) {
    if (closed) return;
    const cleanText = String(text ?? '').trim().slice(0, 600);
    if (!cleanText) return;
    const scRaw = String(scope || '').trim();
    const isDesktopPet = /^desktop:pet$/i.test(scRaw);
    const gm = /^(?:(?:qq|wechat):)?group:(\d+)/i.exec(scRaw);
    const pm = /^(?:(?:qq|wechat):)?private:(\d+)/i.exec(scRaw);
    const isWc = !isDesktopPet && (/^wechat:/i.test(scRaw) || isWechatGroupId(groupId));
    const rawGid = isDesktopPet ? '' : (String(groupId || '').replace(/\D/g, '') || (gm ? gm[1] : ''));
    let uid = String(userId || '').replace(/\D/g, '');
    const cleanName = sanitizeDisplayName(nickname, 40);
    if (!uid && cleanName) uid = `name:${cleanName}`;
    const now = Number(ts) || Date.now();
    const sc = isDesktopPet
      ? 'desktop:pet'
      : String(scope || (rawGid ? (isWc ? `wechat:group:${rawGid}` : `group:${rawGid}`) : (uid ? (isWc ? `wechat:private:${uid}` : `private:${uid}`) : 'global')));
    const profileGid = rawGid ? (isWc ? `wechat:${rawGid}` : rawGid) : (pm ? (isWc ? 'wechat:private' : 'private') : '');
    try {
      const evRes = stmtInsertEvent.run(sc, profileGid, uid, cleanName, cleanText, isSelf ? 1 : 0, now);
      upsertRawEventSegFts(evRes.lastInsertRowid, cleanName, cleanText);
      if (isSelf) {
        applyRoleBondTagsForSession(sc, cleanText, { userId: uid, nowMs: now });
        recordSelfFactsFromReply(cleanText, { scope: 'global', nowMs: now });
        const botPromises = extractPromisesFromText(cleanText, { isSelf: true, nowMs: now });
        for (const bp of botPromises) {
          addPromise({ scope: sc, ownerUid: uid, actor: 'bot', content: bp.content, sourceQuote: bp.sourceQuote, dueAt: bp.dueAt, nowMs: now });
        }
      } else {
        if (isDesktopPet || isPrivateMemoryScope(sc) || isDirectToBot) {
          noteRoleBondTurn({ scope: sc, userId: String(userId || '').trim() || uid, peerName: cleanName, nowMs: now });
        }
        if (hasPromiseCompletionCue(cleanText)) {
          const openList = listPromises({ scope: sc, ownerUid: uid, status: 'open', limit: 15 });
          if (openList.length > 0) {
            for (const pid of matchCompletedPromises(cleanText, openList)) {
              completePromise(pid, { nowMs: now });
            }
          }
        }
        const ownerPromises = extractPromisesFromText(cleanText, { isSelf: false, nowMs: now });
        for (const opItem of ownerPromises) {
          addPromise({ scope: sc, ownerUid: uid, actor: 'owner', content: opItem.content, sourceQuote: opItem.sourceQuote, dueAt: opItem.dueAt, nowMs: now });
        }
        const specialDays = extractSpecialDaysFromText(cleanText, {
          speakerName: cleanName || (isPrivateMemoryScope(sc) ? '主人' : '对方'),
        });
        for (const sd of specialDays) {
          addSpecialDay({
            scope: sc,
            ownerUid: uid,
            title: sd.title,
            kind: sd.kind,
            calendar: sd.calendar,
            year: sd.year,
            month: sd.month,
            day: sd.day,
            isLeap: sd.isLeap,
            nowMs: now,
          });
        }
      }
      if (!isSelf && uid) {
        const curOwnerQq = resolveOwnerQq();
        const curOwnerWx = resolveOwnerWechatId();
        if ((!isWc && curOwnerQq && uid === curOwnerQq) || (isWc && curOwnerWx && uid === curOwnerWx)) {
          resolveFirstOwnerAt(curOwnerQq, now);
        }
      }
      if (!isSelf && profileGid && uid) {
        const wcFlag = isWechatGroupId(profileGid) ? 1 : 0;
        const mergedUser = isMergedUser(uid, Boolean(wcFlag));
        const clusterWhere = mergedUser
          ? buildClusterWhereSql(getIdentityCluster(uid, Boolean(wcFlag)).members, 'user_id', 'group_id')
          : null;
        const curRow = db.prepareCached(`SELECT * FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(profileGid, uid)
          || (clusterWhere
            ? db.prepareCached(`
                SELECT * FROM member_profiles
                WHERE ${clusterWhere.sql}
                ORDER BY affinity_locked DESC, affinity DESC, updated_at DESC, rowid ASC LIMIT 1
              `).get(...clusterWhere.args)
            : null);

        // 1. 长期未互动温和衰减（仅未锁定且启用时触发，信任度永不衰减）
        if (curRow && affCfg.enabled && !curRow.affinity_locked) {
          const dec = computeInactivityDecay({
            affinity: curRow.affinity,
            intimacy: curRow.intimacy,
            lastInteractionAt: Number(curRow.last_seen_at) || 0,
            nowMs: now,
            locked: false,
            config: affCfg,
          });
          if (dec.decayed) {
            db.prepareCached(`UPDATE member_profiles SET affinity = ?, intimacy = ? WHERE group_id = ? AND user_id = ?`)
              .run(dec.afterAffinity, dec.afterIntimacy, curRow.group_id, curRow.user_id);
            curRow.affinity = dec.afterAffinity;
            curRow.intimacy = dec.afterIntimacy;
            if (mergedUser) syncUserAffectionRows(uid, curRow, profileGid);
            const stDec = resolveAffectionStage(dec.afterAffinity);
            insertAffectionLog({
              scope: sc,
              groupId: profileGid,
              userId: uid,
              nickname: cleanName || uid,
              source: 'decay',
              rawDelta: dec.affinityDelta,
              appliedDelta: dec.affinityDelta,
              beforeScore: roundAffectionScore((dec.afterAffinity || 0) - (dec.affinityDelta || 0)),
              afterScore: dec.afterAffinity,
              stageKey: stDec.key,
              stageLabel: stDec.label,
              damped: false,
              damperNote: `久未互动回落(${dec.inactiveDays}天)`,
              reason: `超过 ${affCfg.decayGraceDays} 天未互动温和衰减`,
              nowMs: now,
            });
          }
        }

        const interDelta = isDirectToBot ? 1 : 0;
        const affDelta = isDirectToBot ? 3 : 1;
        const warmCap = affCfg.enabled ? affCfg.passiveWarmupCap : 0;
        stmtUpsertActivity.run(profileGid, uid, cleanName, interDelta, warmCap, affDelta, now, now, warmCap, warmCap, warmCap);

        // 2. 跨天连续陪伴天数 + 亲密度被动滋养（受 passiveWarmupCap 封顶与锁定保护，并完整继承跨群初始档案）
        const updatedCur = db.prepareCached(`SELECT * FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(profileGid, uid);
        if (updatedCur) {
          const todayDate = getAffectionBeijingDate(now);
          const prevDate = String(curRow?.last_interaction_date || updatedCur.last_interaction_date || '');
          const yesterdayDate = getAffectionBeijingDate(now - 24 * 3600_000);
          const isNewDay = Boolean(todayDate && prevDate !== todayDate);
          let nextStreak = Math.max(1, Number(curRow?.streak_days ?? updatedCur.streak_days) || 0);
          if (isNewDay) {
            nextStreak = prevDate === yesterdayDate ? nextStreak + 1 : 1;
          }
          const isLockedNow = Boolean(curRow ? curRow.affinity_locked : updatedCur.affinity_locked);
          const streakBonus = affCfg.enabled && !isLockedNow
            ? computeStreakBonus({ streakDays: nextStreak, isNewDay })
            : 0;
          const meaningfulMsg = !TRIVIAL_NOISE_RE.test(cleanText) && cleanText.length >= 6;
          let nextIntimacy = roundDimensionScore(curRow?.intimacy ?? updatedCur.intimacy ?? 0);
          if (affCfg.enabled && !isLockedNow) {
            const intGain = streakBonus + (meaningfulMsg && nextIntimacy < warmCap ? (isDirectToBot ? 0.5 : 0.2) : 0);
            if (intGain > 0) {
              const intCap = Math.max(nextIntimacy, warmCap + (streakBonus > 0 ? 15 : 0));
              nextIntimacy = roundDimensionScore(Math.min(100, Math.min(intCap, nextIntimacy + intGain)));
            }
          }
          const curAffBase = curRow ? roundAffectionScore(curRow.affinity) : 0;
          const finalAff = mergedUser && curRow && !isLockedNow
            ? (curAffBase < 0
                ? curAffBase
                : roundAffectionScore(Math.min(Math.max(curAffBase, warmCap), curAffBase + (curAffBase < warmCap ? affDelta : 0))))
            : roundAffectionScore(updatedCur.affinity);
          const effectiveAff = mergedUser && curRow
            ? (isLockedNow ? curAffBase : (curAffBase < 0 ? curAffBase : Math.max(roundAffectionScore(updatedCur.affinity), finalAff)))
            : roundAffectionScore(updatedCur.affinity);
          let nextTrust = roundDimensionScore(curRow ? curRow.trust : updatedCur.trust);
          if (affCfg.enabled && !isLockedNow && curAffBase >= 0 && warmCap > 0) {
            const trustWarmCap = Math.max(0, Math.round(warmCap * 0.65));
            const trustStreakGain = (isNewDay && nextStreak >= 2) ? (nextStreak >= 7 ? 0.6 : 0.3) : 0;
            const trustDirectGain = (meaningfulMsg && isDirectToBot && nextTrust < trustWarmCap) ? 0.15 : 0;
            const totalTrustGain = trustStreakGain + trustDirectGain;
            if (totalTrustGain > 0) {
              const trustCap = Math.max(nextTrust, trustWarmCap + (trustStreakGain > 0 ? 8 : 0));
              nextTrust = roundDimensionScore(Math.min(100, Math.min(trustCap, nextTrust + totalTrustGain)));
            }
          }
          const nextNote = curRow ? String(curRow.affinity_note || '') : String(updatedCur.affinity_note || '');
          const nextUpdatedAt = Math.max(Number(curRow?.affinity_updated_at) || 0, Number(updatedCur.affinity_updated_at) || 0);
          const nextImpJson = curRow?.emotion_imprint_json && curRow.emotion_imprint_json !== '{}'
            ? curRow.emotion_imprint_json
            : (updatedCur.emotion_imprint_json || '{}');
          const nextMsJson = curRow?.milestones_json && curRow.milestones_json !== '[]'
            ? curRow.milestones_json
            : (updatedCur.milestones_json || '[]');

          const firstMetTs = Math.min(
            Number(curRow?.first_met_at) > 0 ? Number(curRow.first_met_at) : Infinity,
            Number(updatedCur?.first_met_at) > 0 ? Number(updatedCur.first_met_at) : Infinity,
            now,
          );
          db.prepareCached(`
            UPDATE member_profiles
            SET affinity = ?, trust = ?, intimacy = ?, affinity_locked = ?, affinity_note = ?,
                affinity_updated_at = ?, streak_days = ?, last_interaction_date = ?,
                emotion_imprint_json = ?, milestones_json = ?, first_met_at = ?
            WHERE group_id = ? AND user_id = ?
          `).run(
            effectiveAff,
            nextTrust,
            nextIntimacy,
            isLockedNow ? 1 : 0,
            nextNote,
            nextUpdatedAt,
            nextStreak,
            todayDate,
            nextImpJson,
            nextMsJson,
            firstMetTs,
            profileGid,
            uid,
          );

          if (mergedUser) {
            const freshRow = db.prepareCached(`SELECT * FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(profileGid, uid);
            if (freshRow) syncUserAffectionRows(uid, freshRow, profileGid);
          }
        }
      }
    } catch (err) {
      log(`[memory-sqlite] 写入 L0 事件失败: ${err?.message ?? err}`);
    }
  }

  function maybeRecordConflict(newRow, candidates, nowMs = Date.now()) {
    let created = 0;
    const newOwner = String(newRow.owner_uid || '').trim();
    for (const row of candidates) {
      if (row.id === newRow.id) continue;
      if ((row.visibility || 'public') !== (newRow.visibility || 'public')) continue;
      const rowOwner = String(row.owner_uid || '').trim();
      if (newOwner !== rowOwner) continue;
      let reason = '';
      if (newRow.fact_key && row.fact_key && row.fact_key === newRow.fact_key && row.content !== newRow.content) {
        reason = `同属性键「${newRow.fact_key}」存在不同表述`;
      } else if (
        (() => {
          const sim = jaccardBigram(row.content, newRow.content);
          return sim >= 0.38 && sim < 0.78;
        })()
      ) {
        reason = '同范围内表述部分重叠，疑似状态变更或冲突';
      }
      if (!reason) continue;
      const a = Math.min(row.id, newRow.id);
      const b = Math.max(row.id, newRow.id);
      const dupConf = db.prepareCached(`
        SELECT 1 FROM memory_conflicts
        WHERE ((left_fact_id = ? AND right_fact_id = ?) OR (left_fact_id = ? AND right_fact_id = ?))
        LIMIT 1
      `).get(a, b, b, a);
      if (dupConf) continue;
      db.prepareCached(`
        INSERT INTO memory_conflicts(scope, owner_uid, fact_key, left_fact_id, right_fact_id, reason, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
      `).run(newRow.scope, newRow.owner_uid || row.owner_uid || '', newRow.fact_key || row.fact_key || '', a, b, reason, nowMs);
      created += 1;
      break;
    }
    return created;
  }

  function addFact({
    scope = 'global',
    kind = 'fact',
    category = '其他',
    factKey = '',
    eventDate = '',
    ownerUid = '',
    visibility = 'public',
    noInject = false,
    content = '',
    hooks = null,
    quote = '',
    importance = 3,
    intrinsicWeight = undefined,
    valence = undefined,
    nowMs = Date.now(),
    source = '',
    autoSupersede = undefined,
  } = {}) {
    if (closed) return { ok: false, reason: 'closed' };
    const clean = String(content ?? '').trim();
    if (source === 'bot_self' || /^\[Bot提问(?:参考|上下文)-/i.test(clean) || (kind === 'llm_sleep' && BOT_SELF_SPECULATION_RE.test(clean))) {
      return { ok: false, reason: 'rejected_by_anti_feedback_firewall' };
    }
    if (!passesMemoryQualityGate(clean)) {
      return { ok: false, reason: 'rejected_by_quality_gate' };
    }
    const scRaw = String(scope || 'global').trim() || 'global';
    const isDesktopPet = /^desktop:pet$/i.test(scRaw);
    const sc = isDesktopPet ? 'desktop:pet' : scRaw;
    const privM = /^(?:(?:qq|wechat):)?private:(\d+)$/i.exec(sc);
    const isPrivScope = isDesktopPet || Boolean(privM) || sc.startsWith('private:');
    const vis = (isPrivScope || String(visibility || 'public').trim() === 'dm') ? 'dm' : 'public';
    const noInj = noInject ? 1 : 0;
    const cleanKind = String(kind || 'fact').slice(0, 24);
    const cleanCat = String(category || '其他').trim().slice(0, 16) || '其他';
    const cleanKey = String(factKey || '').trim().slice(0, 48);
    const cleanDate = String(eventDate || '').trim().slice(0, 24);
    const rawOwner = String(ownerUid || '').trim();
    const fallbackOwner = privM ? privM[1] : (isDesktopPet ? resolveOwnerQq() : '');
    const cleanOwner = (rawOwner || fallbackOwner).slice(0, 48);
    const imp = Math.min(5, Math.max(1, Math.round(Number(importance) || 3)));
    const cleanIntrinsic = Math.min(5, Math.max(imp, Math.round(Number(intrinsicWeight) || imp)));
    const cleanHooks = buildFactHooks(clean, hooks);
    const cleanQuote = String(quote || '').trim().slice(0, 120);
    const cleanValence = (valence !== undefined && Number.isFinite(Number(valence)))
      ? Math.max(-1, Math.min(1, Number(valence)))
      : inferFactValence(clean);
    const compatScopes = expandQqCompatibleScopes(sc);
    const existingRows = compatScopes.length === 1
      ? stmtSelectScopeFacts.all(compatScopes[0])
      : db.prepareCached(`
          SELECT * FROM memory_facts
          WHERE scope IN (${compatScopes.map(() => '?').join(', ')}) AND archived = 0
          ORDER BY updated_at DESC LIMIT 150
        `).all(...compatScopes);
    const activeOwnerQq = resolveOwnerQq();
    const activeOwnerWx = resolveOwnerWechatId();
    const seedOwner = activeOwnerQq || activeOwnerWx;
    let firstEraFlag = 0;
    if (seedOwner && isOwnerMemoryFact(sc, cleanOwner, activeOwnerQq, activeOwnerWx)) {
      const firstMeetAt = resolveFirstOwnerAt(activeOwnerQq, nowMs);
      if (firstMeetAt > 0) {
        const eraEval = evaluateFirstEraProtection({
          ownerQq: seedOwner,
          firstMeetAt,
          createdAt: nowMs,
          seed: `${cleanKey}|${clean}`,
        });
        if (eraEval.protected) firstEraFlag = 1;
      }
    }
    const existing = existingRows.filter(
      (r) => (r.visibility || 'public') === vis && String(r.owner_uid || '').trim() === cleanOwner,
    );
    for (const row of existing) {
      if (row.content === clean || jaccardBigram(row.content, clean) >= 0.78) {
        stmtBumpFact.run(imp, cleanIntrinsic, noInj, firstEraFlag, cleanHooks, cleanHooks, cleanQuote, cleanQuote, nowMs, row.id);
        if (!row.hooks && cleanHooks) {
          upsertMemoryFactSegFts(row.id, row.content, row.fact_key || '', cleanHooks);
        }
        return {
          ok: true,
          id: row.id,
          merged: true,
          firstEraProtected: Boolean(firstEraFlag || row.first_era),
        };
      }
    }
    const res = stmtInsertFact.run(
      sc, cleanKind, cleanCat, cleanKey, cleanDate, cleanOwner, vis, noInj, firstEraFlag,
      clean, cleanHooks, cleanQuote, imp, cleanIntrinsic, cleanValence, nowMs, nowMs,
    );
    const newId = Number(res.lastInsertRowid);
    upsertMemoryFactSegFts(newId, clean, cleanKey, cleanHooks);

    // 猫的记忆同 fact_key 即时新替旧（Supersede）：Agent / Sleep / LLM 画像归纳或显式 autoSupersede=true 时当场软归档旧条
    const shouldAutoSupersede = autoSupersede === true || (
      autoSupersede === undefined && (
        source === 'agent'
        || source === 'sleep_llm'
        || source === 'member_llm'
        || source === 'auto_supersede'
        || cleanKind === 'llm_sleep'
      )
    );
    const supersededIds = [];
    if (shouldAutoSupersede && cleanKey && !noInj) {
      for (const oldRow of existing) {
        if (Number(oldRow.no_inject) === 1) continue;
        if (oldRow.fact_key === cleanKey && oldRow.content !== clean && imp >= (Number(oldRow.importance) || 3) - 1) {
          const archRes = db.prepareCached(`
            UPDATE memory_facts SET archived = 1, superseded_by = ?, updated_at = ?
            WHERE id = ? AND archived = 0
          `).run(newId, nowMs, oldRow.id);
          if (archRes.changes > 0) {
            hasSupersededFactsCache = true;
            supersededIds.push(oldRow.id);
            try {
              db.prepareCached(`
                UPDATE memory_conflicts
                SET status = 'resolved', resolution = 'auto_supersede', resolved_at = ?
                WHERE status = 'pending' AND (left_fact_id = ? OR right_fact_id = ?)
              `).run(nowMs, oldRow.id, oldRow.id);
            } catch {}
            writeAudit(
              'supersede',
              'fact',
              sc,
              String(oldRow.id),
              `同键「${cleanKey}」旧记忆 #${oldRow.id} 被新记忆 #${newId} 即时取代`,
              nowMs,
            );
          }
        }
      }
    }

    const supersededSet = new Set(supersededIds);
    const remainingForConflict = supersededSet.size > 0
      ? existing.filter((r) => !supersededSet.has(r.id))
      : existing;
    const conflictCount = maybeRecordConflict({
      id: newId,
      scope: sc,
      owner_uid: cleanOwner,
      fact_key: cleanKey,
      visibility: vis,
      content: clean,
    }, remainingForConflict, nowMs);
    writeAudit('add', 'fact', sc, String(newId), `${vis === 'dm' ? '[私聊]' : ''}[${cleanCat}] ${clean.slice(0, 80)}`, nowMs);
    return {
      ok: true,
      id: newId,
      merged: false,
      conflictCreated: conflictCount > 0,
      supersededIds,
      firstEraProtected: Boolean(firstEraFlag),
      hooks: cleanHooks,
      quote: cleanQuote,
      valence: cleanValence,
    };
  }

  function updateFact({
    id,
    content,
    category,
    kind,
    importance,
    factKey,
    eventDate,
    visibility,
    noInject,
    hooks,
    quote,
    valence,
    nowMs = Date.now(),
  } = {}) {
    if (closed) return { ok: false, reason: 'closed' };
    const numId = Number(id);
    if (!Number.isSafeInteger(numId) || numId <= 0) return { ok: false, reason: 'invalid_id' };
    const cur = db.prepareCached(`SELECT * FROM memory_facts WHERE id = ?`).get(numId);
    if (!cur) return { ok: false, reason: 'not_found' };
    const nextContent = content !== undefined ? String(content).trim() : cur.content;
    if (!passesMemoryQualityGate(nextContent)) return { ok: false, reason: 'rejected_by_quality_gate' };
    const nextCat = category !== undefined ? (String(category).trim().slice(0, 16) || '其他') : (cur.category || '其他');
    const nextKind = kind !== undefined ? (String(kind).trim().slice(0, 24) || 'fact') : (cur.kind || 'fact');
    const nextImp = importance !== undefined ? Math.min(5, Math.max(1, Math.round(Number(importance) || 3))) : cur.importance;
    const nextIntrinsic = importance !== undefined
      ? Math.max(nextImp, Number(cur.intrinsic_weight) || 0)
      : Math.max(Number(cur.intrinsic_weight) || 0, nextImp);
    const nextKey = factKey !== undefined ? String(factKey).trim().slice(0, 48) : (cur.fact_key || '');
    const nextDate = eventDate !== undefined ? String(eventDate).trim().slice(0, 24) : (cur.event_date || '');
    const nextHooks = hooks !== undefined
      ? buildFactHooks(nextContent, hooks)
      : (nextContent !== cur.content ? buildFactHooks(nextContent, cur.hooks) : String(cur.hooks || ''));
    const nextQuote = quote !== undefined ? String(quote || '').trim().slice(0, 120)
      : (nextContent === cur.content ? String(cur.quote || '') : '');
    const nextValence = valence !== undefined
      ? Math.max(-1, Math.min(1, Number(valence) || 0))
      : (nextContent !== cur.content ? inferFactValence(nextContent) : (Number(cur.valence) || 0));
    const isCurPriv = /^(?:(?:qq|wechat):)?private:/i.test(String(cur.scope || ''));
    const nextVis = isCurPriv
      ? 'dm'
      : (visibility !== undefined ? (String(visibility) === 'dm' ? 'dm' : 'public') : (cur.visibility || 'public'));
    const nextNoInject = noInject !== undefined ? (noInject ? 1 : 0) : (Number(cur.no_inject) ? 1 : 0);
    db.prepareCached(`
      UPDATE memory_facts
      SET content = ?, category = ?, kind = ?, importance = ?, intrinsic_weight = ?, fact_key = ?, event_date = ?,
          visibility = ?, no_inject = ?, hooks = ?, quote = ?, valence = ?, updated_at = ?
      WHERE id = ?
    `).run(nextContent, nextCat, nextKind, nextImp, nextIntrinsic, nextKey, nextDate, nextVis, nextNoInject, nextHooks, nextQuote, nextValence, nowMs, numId);
    if (nextContent !== cur.content || nextKey !== (cur.fact_key || '') || nextHooks !== (cur.hooks || '')) {
      upsertMemoryFactSegFts(numId, nextContent, nextKey, nextHooks);
      if (nextContent !== cur.content) {
        try { db.prepareCached(`DELETE FROM memory_embeddings WHERE fact_id = ?`).run(numId); } catch {}
      }
    }
    writeAudit('update', 'fact', cur.scope, String(numId), `[${nextCat}] ${nextContent.slice(0, 80)}`, nowMs);
    return { ok: true, id: numId };
  }

  function archiveFact(id, nowMs = Date.now()) {
    if (closed) return false;
    const numId = Number(id);
    if (!Number.isSafeInteger(numId) || numId <= 0) return false;
    const cur = db.prepareCached(`SELECT scope, content FROM memory_facts WHERE id = ?`).get(numId);
    const res = db.prepareCached(`UPDATE memory_facts SET archived = 1, updated_at = ? WHERE id = ? AND archived = 0`).run(nowMs, numId);
    if (res.changes > 0 && cur) writeAudit('archive', 'fact', cur.scope, String(numId), cur.content.slice(0, 80), nowMs);
    return res.changes > 0;
  }

  function restoreFact(id, nowMs = Date.now()) {
    if (closed) return false;
    const numId = Number(id);
    if (!Number.isSafeInteger(numId) || numId <= 0) return false;
    const cur = db.prepareCached(`SELECT scope, content FROM memory_facts WHERE id = ?`).get(numId);
    const res = db.prepareCached(`UPDATE memory_facts SET archived = 0, superseded_by = 0, updated_at = ? WHERE id = ? AND archived = 1`).run(nowMs, numId);
    if (res.changes > 0 && cur) writeAudit('restore', 'fact', cur.scope, String(numId), cur.content.slice(0, 80), nowMs);
    return res.changes > 0;
  }

  /**
   * 一键撤销「同键新替旧」：恢复被取代的旧记忆（清零 superseded_by），同时归档取代它的新记忆以防新旧冲突并存。
   */
  function undoSupersedeFact(id, nowMs = Date.now()) {
    if (closed) return { ok: false, reason: 'closed' };
    const numId = Number(id);
    if (!Number.isSafeInteger(numId) || numId <= 0) return { ok: false, reason: 'invalid_id' };
    const cur = db.prepareCached(`SELECT * FROM memory_facts WHERE id = ?`).get(numId);
    if (!cur) return { ok: false, reason: 'not_found' };
    const successorId = Number(cur.superseded_by) || 0;
    if (!cur.archived && successorId <= 0) {
      return { ok: false, reason: 'not_superseded' };
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepareCached(`UPDATE memory_facts SET archived = 0, superseded_by = 0, updated_at = ? WHERE id = ?`).run(nowMs, numId);
      let archivedSuccessor = false;
      if (successorId > 0) {
        const sRes = db.prepareCached(`UPDATE memory_facts SET archived = 1, updated_at = ? WHERE id = ? AND archived = 0`).run(nowMs, successorId);
        archivedSuccessor = sRes.changes > 0;
      }
      db.exec('COMMIT');
      writeAudit(
        'undo_supersede',
        'fact',
        cur.scope,
        String(numId),
        `撤销取代：恢复旧记忆 #${numId}${successorId ? `，归档新记忆 #${successorId}` : ''}`,
        nowMs,
      );
      return {
        ok: true,
        id: numId,
        restoredId: numId,
        archivedSuccessorId: successorId,
        archivedSuccessor,
      };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      return { ok: false, reason: err?.message ?? String(err) };
    }
  }

  function deleteFact(id) {
    if (closed) return false;
    const numId = Number(id);
    if (!Number.isSafeInteger(numId) || numId <= 0) return false;
    const cur = db.prepareCached(`SELECT scope, content FROM memory_facts WHERE id = ?`).get(numId);
    const res = stmtDeleteFact.run(numId);
    try { db.prepareCached(`DELETE FROM memory_embeddings WHERE fact_id = ?`).run(numId); } catch {}
    try { db.prepareCached(`DELETE FROM memory_conflicts WHERE left_fact_id = ? OR right_fact_id = ?`).run(numId, numId); } catch {}
    if (res.changes > 0 && cur) writeAudit('delete', 'fact', cur.scope, String(numId), cur.content.slice(0, 80));
    return res.changes > 0;
  }

  function upsertFactEmbedding({ factId, model = '', vector = [], nowMs = Date.now() } = {}) {
    if (closed) return false;
    const fid = Number(factId);
    if (!Number.isSafeInteger(fid) || fid <= 0 || !Array.isArray(vector) || vector.length === 0) return false;
    const cleanVec = vector.map((n) => Number(Number(n).toFixed(6)) || 0);
    db.prepareCached(`
      INSERT INTO memory_embeddings(fact_id, model, dim, vector_json, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(fact_id) DO UPDATE SET
        model = excluded.model,
        dim = excluded.dim,
        vector_json = excluded.vector_json,
        updated_at = excluded.updated_at
    `).run(fid, String(model || '').slice(0, 100), cleanVec.length, JSON.stringify(cleanVec), Number(nowMs) || Date.now());
    // Timestamps may repeat when multiple updates land in the same millisecond.
    factVectors.delete(fid);
    return true;
  }

  function getEmbeddingStats(targetModel = '') {
    if (closed) return { totalFacts: 0, embeddedFacts: 0, missingFacts: 0, mismatchedFacts: 0, models: [] };
    const cleanTarget = String(targetModel || '').trim();
    const hasTarget = Boolean(cleanTarget && cleanTarget !== 'none');
    const totalFacts = Number(db.prepareCached(`SELECT COUNT(*) AS c FROM memory_facts WHERE archived = 0`).get()?.c) || 0;
    const embeddedFacts = Number(db.prepareCached(`
      SELECT COUNT(*) AS c FROM memory_embeddings e
      JOIN memory_facts f ON f.id = e.fact_id
      WHERE f.archived = 0
    `).get()?.c) || 0;
    const mismatchedFacts = hasTarget
      ? (Number(db.prepareCached(`
          SELECT COUNT(*) AS c FROM memory_embeddings e
          JOIN memory_facts f ON f.id = e.fact_id
          WHERE f.archived = 0 AND COALESCE(e.model, '') <> ?
        `).get(cleanTarget)?.c) || 0)
      : 0;
    const models = db.prepareCached(`
      SELECT e.model AS model, e.dim AS dim, COUNT(*) AS count
      FROM memory_embeddings e
      JOIN memory_facts f ON f.id = e.fact_id
      WHERE f.archived = 0
      GROUP BY e.model, e.dim
      ORDER BY count DESC
    `).all().map((r) => ({
      model: String(r.model || ''),
      dim: Number(r.dim) || 0,
      count: Number(r.count) || 0,
    }));
    return {
      totalFacts,
      embeddedFacts,
      missingFacts: Math.max(0, totalFacts - embeddedFacts),
      mismatchedFacts,
      ...(hasTarget ? { targetModel: cleanTarget, matchedFacts: Math.max(0, embeddedFacts - mismatchedFacts) } : {}),
      models,
    };
  }

  async function syncMissingEmbeddings({
    embedFn = null,
    modelName = '',
    limit = 200,
    includeMismatched = true,
    forceAll = false,
  } = {}) {
    if (closed || typeof embedFn !== 'function') {
      return { processed: 0, embedded: 0, upgraded: 0, failed: 0 };
    }
    const lim = Math.min(2000, Math.max(1, Math.round(Number(limit) || 200)));
    const cleanModel = String(modelName || '').trim();
    const checkMismatch = Boolean(includeMismatched && cleanModel && cleanModel !== 'none');
    let rows;
    if (forceAll) {
      rows = db.prepareCached(`
        SELECT f.id, f.content, e.model AS prev_model FROM memory_facts f
        LEFT JOIN memory_embeddings e ON f.id = e.fact_id
        WHERE f.archived = 0
        ORDER BY f.importance DESC, f.updated_at DESC
        LIMIT ?
      `).all(lim);
    } else if (checkMismatch) {
      rows = db.prepareCached(`
        SELECT f.id, f.content, e.model AS prev_model FROM memory_facts f
        LEFT JOIN memory_embeddings e ON f.id = e.fact_id
        WHERE f.archived = 0 AND (e.fact_id IS NULL OR COALESCE(e.model, '') <> ?)
        ORDER BY CASE WHEN e.fact_id IS NULL THEN 0 ELSE 1 END, f.importance DESC, f.updated_at DESC
        LIMIT ?
      `).all(cleanModel, lim);
    } else {
      rows = db.prepareCached(`
        SELECT f.id, f.content, e.model AS prev_model FROM memory_facts f
        LEFT JOIN memory_embeddings e ON f.id = e.fact_id
        WHERE f.archived = 0 AND e.fact_id IS NULL
        ORDER BY f.importance DESC, f.updated_at DESC
        LIMIT ?
      `).all(lim);
    }

    let embedded = 0;
    let upgraded = 0;
    let failed = 0;
    let lastError = '';
    for (const r of rows) {
      try {
        const vec = await embedFn(r.content);
        if (Array.isArray(vec) && vec.length > 0 && upsertFactEmbedding({ factId: r.id, model: cleanModel, vector: vec })) {
          embedded += 1;
          if (r.prev_model && r.prev_model !== cleanModel) upgraded += 1;
        } else {
          failed += 1;
          if (!lastError) lastError = 'Embedding 返回空向量';
        }
      } catch (err) {
        failed += 1;
        if (!lastError) lastError = String(err?.message ?? err).slice(0, 180);
      }
    }
    return {
      processed: rows.length,
      embedded,
      upgraded,
      failed,
      ...(lastError ? { lastError } : {}),
    };
  }

  const {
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
  } = createAffectionAndProfileMethods({
    db,
    isClosed: () => closed,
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
  });

  const DEFAULT_AUTO_INJECT_MIN_EVIDENCE_C = 0.25;
  const DEFAULT_EXPLICIT_LOOKUP_MIN_EVIDENCE_C = 0.12;

  function isPrivateMemoryScope(rawScope = '') {
    const s = String(rawScope || '').trim();
    return /^desktop:pet$/i.test(s) || /^(?:(?:qq|wechat):)?private:/i.test(s);
  }

  function buildOwnerInteropPlan(rawScope = '', isPrivate = false, cleanOwner = '', isWechatScope = false, ownerInterop = null) {
    const sc = String(rawScope || '').trim();
    const baseScopes = sc && sc !== 'global'
      ? [...expandQqCompatibleScopes(/^desktop:pet$/i.test(sc) ? 'desktop:pet' : sc), 'global']
      : ['global'];
    const hasInterop = Boolean(isPrivate && ownerInterop && typeof ownerInterop === 'object');
    if (!hasInterop) {
      const link = cleanOwner ? findIdentityLink(cleanOwner, isWechatScope) : null;
      const peerUid = link ? (isWechatScope ? link.qq : link.wechat) : '';
      const extraScopes = [];
      if (isPrivate && peerUid) {
        if (isWechatScope) extraScopes.push(`private:${peerUid}`, `qq:private:${peerUid}`);
        else extraScopes.push(`wechat:private:${peerUid}`);
        if (link?.isOwner) extraScopes.push('desktop:pet');
      }
      const uniqScopes = [...new Set([...baseScopes, ...extraScopes])];
      const clusterMembers = cleanOwner
        ? [
            { uid: cleanOwner, wcFlag: isWechatScope ? 1 : 0 },
            ...(peerUid ? [{ uid: peerUid, wcFlag: isWechatScope ? 0 : 1 }] : []),
          ]
        : [];
      const shouldCrossOwner = Boolean(cleanOwner && (isPrivate || peerUid));
      const cwFts = shouldCrossOwner ? buildClusterWhereSql(clusterMembers, 'f.owner_uid', 'f.scope') : null;
      const cwPlain = shouldCrossOwner ? buildClusterWhereSql(clusterMembers, 'owner_uid', 'scope') : null;
      // 非本人私聊作用域仅允许跨取非私聊公开事实（本人双端私聊作用域已包含在 uniqScopes 内，杜绝跨他人私聊串味）
      const nonPrivGuardF = "(f.scope NOT LIKE 'private:%' AND f.scope NOT LIKE '%:private:%' AND LOWER(f.scope) <> 'desktop:pet')";
      const nonPrivGuardP = "(scope NOT LIKE 'private:%' AND scope NOT LIKE '%:private:%' AND LOWER(scope) <> 'desktop:pet')";
      return {
        scopes: uniqScopes,
        crossScopeOwnerFts: cwFts ? ` OR (${cwFts.sql} AND ${nonPrivGuardF})` : '',
        crossScopeOwnerPlain: cwPlain ? ` OR (${cwPlain.sql} AND ${nonPrivGuardP})` : '',
        crossOwnerArgs: cwFts ? cwFts.args : [],
        ownerClusterUids: [cleanOwner, peerUid].filter(Boolean),
      };
    }
    const iQq = String(ownerInterop.ownerQq ?? ownerInterop.ownerQQ ?? resolveOwnerQq()).trim();
    const iWx = String(ownerInterop.ownerWechatId ?? resolveOwnerWechatId()).trim().replace(/^wechat:private:/i, '');
    const extraScopes = ['desktop:pet'];
    if (/^\d{1,24}$/.test(iQq)) extraScopes.push(`private:${iQq}`, `qq:private:${iQq}`);
    if (/^\d{1,24}$/.test(iWx)) extraScopes.push(`wechat:private:${iWx}`);
    const uniqScopes = [...new Set([...baseScopes, ...extraScopes])];
    const ftsParts = [];
    const plainParts = [];
    const args = [];
    const nonPrivOrOwnerF = (ownPrivCond) => `(${ownPrivCond} OR (f.scope NOT LIKE 'private:%' AND f.scope NOT LIKE '%:private:%'))`;
    const nonPrivOrOwnerP = (ownPrivCond) => `(${ownPrivCond} OR (scope NOT LIKE 'private:%' AND scope NOT LIKE '%:private:%'))`;
    if (iQq) {
      ftsParts.push(`(f.owner_uid = ? AND LOWER(f.scope) NOT LIKE 'wechat:%' AND ${nonPrivOrOwnerF("f.scope = 'private:' || ? OR LOWER(f.scope) = 'qq:private:' || ? OR LOWER(f.scope) = 'desktop:pet'")})`);
      plainParts.push(`(owner_uid = ? AND LOWER(scope) NOT LIKE 'wechat:%' AND ${nonPrivOrOwnerP("scope = 'private:' || ? OR LOWER(scope) = 'qq:private:' || ? OR LOWER(scope) = 'desktop:pet'")})`);
      args.push(iQq, iQq, iQq);
    }
    if (iWx) {
      ftsParts.push(`(f.owner_uid = ? AND (LOWER(f.scope) LIKE 'wechat:%' OR LOWER(f.scope) = 'desktop:pet') AND ${nonPrivOrOwnerF("LOWER(f.scope) = 'wechat:private:' || ? OR LOWER(f.scope) = 'desktop:pet'")})`);
      plainParts.push(`(owner_uid = ? AND (LOWER(scope) LIKE 'wechat:%' OR LOWER(scope) = 'desktop:pet') AND ${nonPrivOrOwnerP("LOWER(scope) = 'wechat:private:' || ? OR LOWER(scope) = 'desktop:pet'")})`);
      args.push(iWx, iWx);
    }
    if (!iQq && !iWx && cleanOwner) {
      const wcFlag = isWechatScope ? 1 : 0;
      ftsParts.push("(f.owner_uid = ? AND ((? = 1 AND LOWER(f.scope) LIKE 'wechat:%') OR (? = 0 AND LOWER(f.scope) NOT LIKE 'wechat:%')))");
      plainParts.push("(owner_uid = ? AND ((? = 1 AND LOWER(scope) LIKE 'wechat:%') OR (? = 0 AND LOWER(scope) NOT LIKE 'wechat:%')))");
      args.push(cleanOwner, wcFlag, wcFlag);
    }
    return {
      scopes: uniqScopes,
      crossScopeOwnerFts: ftsParts.length ? ` OR ${ftsParts.join(' OR ')}` : '',
      crossScopeOwnerPlain: plainParts.length ? ` OR ${plainParts.join(' OR ')}` : '',
      crossOwnerArgs: args,
      ownerClusterUids: [iQq, iWx, cleanOwner].filter(Boolean),
    };
  }

  const recallStmtCache = new Map();
  function prepareRecallStmt(sql) {
    let stmt = recallStmtCache.get(sql);
    if (!stmt) {
      if (recallStmtCache.size >= 128) {
        const oldest = recallStmtCache.keys().next().value;
        if (oldest !== undefined) recallStmtCache.delete(oldest);
      }
      stmt = db.prepare(sql);
      recallStmtCache.set(sql, stmt);
    }
    return stmt;
  }

  const factBm25DocKeyCache = new Map();
  function getFactBm25DocKey(row) {
    if (!row || !row.id) return null;
    const k = `${row.id}:${row.updated_at || 0}`;
    let obj = factBm25DocKeyCache.get(k);
    if (!obj) {
      if (factBm25DocKeyCache.size >= 1024) {
        const oldest = factBm25DocKeyCache.keys().next().value;
        if (oldest !== undefined) factBm25DocKeyCache.delete(oldest);
      }
      obj = Object.create(null);
      factBm25DocKeyCache.set(k, obj);
    }
    return obj;
  }

  function recall({
    scope = '',
    query = '',
    limit = 6,
    includeDm = false,
    includeNoInject = false,
    ownerUid = '',
    ownerInterop = null,
    minEvidenceC = undefined,
    recentContext = null,
    nowMs = Date.now(),
  } = {}) {
    if (closed) return [];
    const lim = Math.min(20, Math.max(1, Number(limit) || 6));
    const rawQ = String(query ?? '').trim();
    const q = (rawQ && Array.isArray(recentContext) && recentContext.length > 0)
      ? expandQueryWithRecentContext(rawQ, recentContext)
      : rawQ;
    const isPrivate = isPrivateMemoryScope(scope);
    const allowDm = Boolean(includeDm || isPrivate);
    const cleanOwner = String(ownerUid || '').trim();
    const isWechatScope = /^wechat:/i.test(String(scope || ''));
    const interopPlan = buildOwnerInteropPlan(scope, isPrivate, cleanOwner, isWechatScope, ownerInterop);
    const scopes = interopPlan.scopes;
    const placeholders = scopes.map(() => '?').join(', ');
    const visClause = allowDm ? '1 = 1' : "(COALESCE(f.visibility, 'public') <> 'dm' AND f.scope NOT LIKE 'private:%' AND f.scope NOT LIKE '%:private:%' AND LOWER(f.scope) <> 'desktop:pet')";
    const visClausePlain = allowDm ? '1 = 1' : "(COALESCE(visibility, 'public') <> 'dm' AND scope NOT LIKE 'private:%' AND scope NOT LIKE '%:private:%' AND LOWER(scope) <> 'desktop:pet')";
    const noInjectClauseF = includeNoInject ? '1 = 1' : 'COALESCE(f.no_inject, 0) = 0';
    const noInjectClausePlain = includeNoInject ? '1 = 1' : 'COALESCE(no_inject, 0) = 0';
    const crossScopeOwnerFts = interopPlan.crossScopeOwnerFts;
    const crossScopeOwnerPlain = interopPlan.crossScopeOwnerPlain;
    const crossOwnerArgs = interopPlan.crossOwnerArgs;

    const clusterOwnerUids = (!isPrivate && cleanOwner)
      ? [...new Set((interopPlan.ownerClusterUids?.length ? interopPlan.ownerClusterUids : [cleanOwner]).filter(Boolean))]
      : [];
    const recentOwnerFilter = clusterOwnerUids.length
      ? `AND (COALESCE(owner_uid, '') = '' OR owner_uid IN (${clusterOwnerUids.map(() => '?').join(', ')}))`
      : '';
    const recentOwnerArgs = clusterOwnerUids;

    function rankedRows({ pinned = false, take = 60 } = {}) {
      const order = pinned ? 'updated_at DESC' : 'importance DESC, updated_at DESC';
      const filter = `archived = 0 AND ${noInjectClausePlain} AND ${visClausePlain}
        ${pinned ? 'AND importance >= 5' : ''}
        ${recentOwnerFilter}`;
      // 跨会话 owner 和当前 scope 可能重叠，保留单次 OR 查询去重。
      if (crossScopeOwnerPlain) {
        return prepareRecallStmt(`SELECT * FROM memory_facts WHERE ${filter}
          AND (scope IN (${placeholders})${crossScopeOwnerPlain})
          ORDER BY ${order} LIMIT ?`).all(...recentOwnerArgs, ...scopes, ...crossOwnerArgs, take);
      }
      // scopes 已去重。逐个按索引读并归并，达到上限即可停止。同分同时间沿用原可见性索引顺序。
      const index = pinned ? 'idx_facts_recall_pinned' : 'idx_facts_recall_rank';
      const select = `SELECT * FROM memory_facts INDEXED BY ${index} WHERE scope = ? AND ${filter}`;
      const sql = scopes.map(() => select).join(' UNION ALL ');
      return prepareRecallStmt(`${sql} ORDER BY ${order}, scope, visibility, owner_uid, id LIMIT ?`)
        .all(...scopes.flatMap(sc => [sc, ...recentOwnerArgs]), take);
    }

    if (rawQ && !includeNoInject && !passesMemoryQueryGate(q)) {
      return rankedRows({ pinned: true, take: lim });
    }

    const pool = new Map();
    const archivedSupPool = new Map();
    let wgExpandedItems = [];
    let wgExpandedWords = [];
    if (q) {
      const wg = getWordGraph(scope);
      if (wg) {
        wgExpandedItems = wg.expandQuery(q, { topKPerWord: 3, maxTotal: 4, minWeight: 0.05 });
        wgExpandedWords = wgExpandedItems.map((x) => x.word);
      }
      const tokens = [...new Set([...tokenizeMultilingual(q), ...wgExpandedWords].filter((t) => t.length >= 2))].slice(0, 10);
      if (tokens.length > 0) {
        const quotedTokens = tokens.slice(0, 6).map((t) => `"${t.replace(/"/g, '')}"`);
        const orExpr = quotedTokens.join(' OR ');
        if (quotedTokens.length >= 2) {
          const andExpr = quotedTokens.join(' AND ');
          try {
            const segAndRows = prepareRecallStmt(`
              SELECT f.* FROM memory_facts f
              WHERE f.id IN (SELECT rowid FROM memory_facts_seg_fts WHERE memory_facts_seg_fts MATCH ?)
                AND f.archived = 0 AND ${noInjectClauseF} AND ${visClause}
                AND (f.scope IN (${placeholders})${crossScopeOwnerFts})
              ORDER BY f.importance DESC, f.updated_at DESC
              LIMIT 60
            `).all(andExpr, ...scopes, ...crossOwnerArgs);
            for (const r of segAndRows) pool.set(r.id, r);
          } catch {}
        }
        try {
          const segOrRows = prepareRecallStmt(`
            SELECT f.* FROM memory_facts f
            WHERE f.id IN (SELECT rowid FROM memory_facts_seg_fts WHERE memory_facts_seg_fts MATCH ?)
              AND f.archived = 0 AND ${noInjectClauseF} AND ${visClause}
              AND (f.scope IN (${placeholders})${crossScopeOwnerFts})
            ORDER BY f.importance DESC, f.updated_at DESC
            LIMIT 60
          `).all(orExpr, ...scopes, ...crossOwnerArgs);
          for (const r of segOrRows) {
            if (!pool.has(r.id)) pool.set(r.id, r);
          }
        } catch {}
        try {
          const ftsRows = prepareRecallStmt(`
            SELECT f.* FROM memory_facts f
            WHERE f.id IN (SELECT rowid FROM memory_facts_fts WHERE memory_facts_fts MATCH ?)
              AND f.archived = 0 AND ${noInjectClauseF} AND ${visClause}
              AND (f.scope IN (${placeholders})${crossScopeOwnerFts})
            LIMIT 40
          `).all(orExpr, ...scopes, ...crossOwnerArgs);
          for (const r of ftsRows) {
            if (!pool.has(r.id)) pool.set(r.id, r);
          }
        } catch {}

        const likeTokens = tokens.slice(0, 6).map((t) => `%${t.replace(/[\\%_]/g, '\\$&')}%`);
        const likeOrSql = likeTokens.map(() => "(content LIKE ? ESCAPE '\\' OR fact_key LIKE ? ESCAPE '\\' OR hooks LIKE ? ESCAPE '\\')").join(' OR ');
        const likePairArgs = [];
        for (const lt of likeTokens) likePairArgs.push(lt, lt, lt);
        try {
          const likeRows = prepareRecallStmt(`
            SELECT * FROM memory_facts
            WHERE archived = 0 AND ${noInjectClausePlain} AND ${visClausePlain}
              AND (scope IN (${placeholders})${crossScopeOwnerPlain})
              AND (${likeOrSql})
            ORDER BY importance DESC, updated_at DESC
            LIMIT 60
          `).all(...scopes, ...crossOwnerArgs, ...likePairArgs);
          for (const r of likeRows) {
            if (!pool.has(r.id)) pool.set(r.id, r);
          }
        } catch {}

        // v20 旧说法链式追新（superseded_by 最多 6 跳）：当对方按旧记忆提问（如“你不是在杭州吗”），顺着取代链把最新现行事实拉入召回
        if (checkHasSupersededFacts()) {
          try {
            const supRows = prepareRecallStmt(`
              SELECT f.* FROM memory_facts f
              WHERE f.id IN (SELECT rowid FROM memory_facts_seg_fts WHERE memory_facts_seg_fts MATCH ?)
                AND f.archived = 1 AND f.superseded_by > 0 AND ${visClause}
                AND (f.scope IN (${placeholders})${crossScopeOwnerFts})
              ORDER BY f.updated_at DESC
              LIMIT 16
            `).all(orExpr, ...scopes, ...crossOwnerArgs);
            for (const sr of supRows) archivedSupPool.set(sr.id, sr);
          } catch {}
        }
      }
    }

    // 补充近期与 ★5 置顶候选进评分池（使 BM25 文档频率统计完整；但有具体 query 时不再用无证据命中硬凑槽位）
    const recentRows = rankedRows();
    for (const r of recentRows) {
      if (!pool.has(r.id)) pool.set(r.id, r);
    }

    const evalNow = Number(nowMs) || Date.now();
    let currentMoodValence = 0;
    if (typeof getMoodState === 'function') {
      try { currentMoodValence = Number(getMoodState()?.valence) || 0; } catch {}
    }
    const factDecay = (row) => {
      const baseDecay = computeMemoryDecayFactor(
        Number(row.updated_at) || Number(row.created_at) || 0,
        evalNow,
        { isTransient: isShortTermStateFact(row.content), importance: Number(row.importance) || 3 },
      );
      if (baseDecay <= 0) return 0;
      return baseDecay * computeMoodCongruentBoost(row.valence, currentMoodValence);
    };

    const effMinC = Number.isFinite(Number(minEvidenceC))
      ? Math.max(0, Number(minEvidenceC))
      : (includeNoInject ? DEFAULT_EXPLICIT_LOOKUP_MIN_EVIDENCE_C : DEFAULT_AUTO_INJECT_MIN_EVIDENCE_C);

    const supersededChainHits = [];
    if (q && archivedSupPool.size > 0) {
      const baseCorpus = [...pool.values()];
      const supRanked = rankByBm25([...baseCorpus, ...archivedSupPool.values()], q, {
        getText: (r) => `${r.fact_key ? `${r.fact_key} ` : ''}${r.hooks ? `${r.hooks} ` : ''}${r.content}`,
        getDocumentKey: getFactBm25DocKey,
        minScore: 0.05,
        minEvidenceC: effMinC,
      }).filter((x) => archivedSupPool.has(x.item.id));
      if (supRanked.length > 0) {
        const stmtById = db.prepareCached('SELECT * FROM memory_facts WHERE id = ?');
        const isRowDmCheck = (r) => (r.visibility || 'public') === 'dm'
          || /^desktop:pet$/i.test(String(r.scope || ''))
          || /^private:/i.test(String(r.scope || ''))
          || /:private:/i.test(String(r.scope || ''));
        const seenTerminal = new Set();
        for (const hit of supRanked) {
          let cur = hit.item;
          const visited = new Set([cur.id]);
          let hops = 0;
          while (cur && Number(cur.superseded_by) > 0 && hops < 6) {
            const nextId = Number(cur.superseded_by);
            if (visited.has(nextId)) break;
            visited.add(nextId);
            cur = stmtById.get(nextId);
            hops += 1;
          }
          if (!cur || Number(cur.archived) !== 0) continue;
          if (!allowDm && isRowDmCheck(cur)) continue;
          if (!includeNoInject && Number(cur.no_inject) === 1) continue;
          if (factDecay(cur) <= 0) continue;
          if (!pool.has(cur.id)) pool.set(cur.id, cur);
          if (!seenTerminal.has(cur.id)) {
            seenTerminal.add(cur.id);
            supersededChainHits.push(cur);
          }
        }
      }
    }

    // 明确问某天时可按事件日期找到正文里没有写日期的旧事实。
    const date = rawQ.match(/(?:^|\D)(\d{4})[-年/](\d{1,2})[-月/](\d{1,2})(?!\d)/);
    const dated = [];
    if (date) {
      const day = [date[1],date[2].padStart(2,'0'),date[3].padStart(2,'0')].join('-');
      const rows = prepareRecallStmt(`SELECT * FROM memory_facts WHERE archived=0 AND event_date<>''
        AND event_date=? AND ${visClausePlain} AND ${noInjectClausePlain} ${recentOwnerFilter}
        AND (scope IN (${placeholders})${crossScopeOwnerPlain})
        ORDER BY importance DESC,updated_at DESC LIMIT 16`)
        .all(day,...recentOwnerArgs,...scopes,...crossOwnerArgs);
      for (const row of rows) {
        if (factDecay(row) <= 0) continue;
        pool.set(row.id,row);
        dated.push(row);
      }
    }
    const allCandidates = [...pool.values()];
    if (!allCandidates.length) return [];

    const aliveCandidates = allCandidates.filter((r) => factDecay(r) > 0);
    if (!aliveCandidates.length) return [];

    // 无 query（如全局列表/概览拉取）：维持重要度 + 时间 + MMR 多样性排序
    if (!q) {
      const recencyRanked = [...aliveCandidates].sort(
        (a, b) => (Number(b.importance) - Number(a.importance))
          || ((Number(b.updated_at) || Number(b.created_at) || 0) - (Number(a.updated_at) || Number(a.created_at) || 0)),
      );
      return fuseRrfAndMmr(
        [{ items: recencyRanked, weight: 1.0 }],
        {
          limit: lim,
          getId: (r) => r.id,
          getText: (r) => r.content,
          getDecay: factDecay,
        },
      );
    }

    // 2. 猫的记忆「证据门槛只卡 C」：门槛仅校验稀有词证据饱和度 evidenceC，淡忘系数只参与过槛后的最终排序
    const bm25Ranked = rankByBm25(aliveCandidates, q, {
      getText: (r) => `${r.fact_key ? `${r.fact_key} ` : ''}${r.hooks ? `${r.hooks} ` : ''}${r.content}`,
      getDocumentKey: getFactBm25DocKey,
      minScore: 0.05,
      minEvidenceC: effMinC,
    });
    const bm25Hits = bm25Ranked.map((x) => x.item);
    let wgHits = [];
    if (wgExpandedItems.length > 0 && aliveCandidates.length > 0) {
      const nDocs = aliveCandidates.length;
      const candTexts = aliveCandidates.map((r) => `${r.fact_key || ''} ${r.hooks || ''} ${r.content || ''}`);
      const activeTerms = [];
      for (const item of wgExpandedItems) {
        let df = 0;
        for (let i = 0; i < nDocs; i += 1) {
          if (candTexts[i].includes(item.word)) df += 1;
        }
        if (df > 0 && (nDocs <= 4 || df <= Math.ceil(nDocs * 0.5))) {
          activeTerms.push({ word: item.word, idfWeight: item.weight * Math.log(1 + nDocs / df) });
        }
      }
      if (activeTerms.length > 0) {
        const scoredWg = [];
        for (let i = 0; i < nDocs; i += 1) {
          let sc = 0;
          for (let j = 0; j < activeTerms.length; j += 1) {
            if (candTexts[i].includes(activeTerms[j].word)) sc += activeTerms[j].idfWeight;
          }
          if (sc > 0) scoredWg.push({ row: aliveCandidates[i], sc });
        }
        scoredWg.sort((a, b) => (b.sc - a.sc) || ((Number(b.row.importance) || 0) - (Number(a.row.importance) || 0)));
        wgHits = scoredWg.slice(0, Math.max(lim * 2, 8)).map((x) => x.row);
      }
    }

    // 主动按需检索（includeNoInject=true）只返回真正命中证据的记忆，不夹带无关置顶；自动注入保留 ★5 核心置顶常驻
    const pinnedCore = includeNoInject
      ? []
      : aliveCandidates
        .filter((r) => Number(r.importance) >= 5 && (isPrivate || !cleanOwner || !r.owner_uid || String(r.owner_uid) === cleanOwner))
        .sort((a, b) => (Number(b.updated_at) || 0) - (Number(a.updated_at) || 0));

    if (!dated.length && bm25Hits.length === 0 && wgHits.length === 0 && supersededChainHits.length === 0 && pinnedCore.length === 0) {
      return [];
    }

    const rrfChannels = [];
    if (dated.length) rrfChannels.push({ items: dated, weight: 1.8 });
    if (cleanOwner && /我(?:的|上次|之前|那天|说过|喜欢|答应)/.test(rawQ)) {
      const personal = bm25Hits.filter(row => row.owner_uid === cleanOwner &&
        /^wechat:/i.test(row.scope) === isWechatScope);
      if (personal.length) rrfChannels.push({items: personal, weight: .65});
    }
    if (wgHits.length > 0) {
      rrfChannels.push({ items: wgHits, weight: 0.58 });
    }
    if (bm25Hits.length > 0) {
      rrfChannels.push({ items: bm25Hits, weight: 2.0 });
      const hitImportanceOrder = [...bm25Hits].sort(
        (a, b) => (Number(b.importance) - Number(a.importance))
          || ((Number(b.updated_at) || 0) - (Number(a.updated_at) || 0)),
      );
      rrfChannels.push({ items: hitImportanceOrder, weight: 0.45 });
    }
    if (supersededChainHits.length > 0) {
      rrfChannels.push({ items: supersededChainHits, weight: 1.85 });
    }
    if (pinnedCore.length > 0) {
      rrfChannels.push({ items: pinnedCore, weight: 0.55 });
    }

    return fuseRrfAndMmr(
      rrfChannels,
      {
        limit: lim,
        getId: (r) => r.id,
        getText: (r) => r.content,
        getDecay: factDecay,
      },
    );
  }

  const { explainRecall } = createRecallExplainerMethod({
    db,
    isClosed: () => closed,
    prepareCached,
    getMoodState,
    resolveOwnerQq,
    ensureOwnerFirstEraSynced,
    DEFAULT_AUTO_INJECT_MIN_EVIDENCE_C,
    isPrivateMemoryScope,
    buildOwnerInteropPlan,
    recall,
  });
  const RECENT_EMBED_QUERY_CACHE_MAX = 64;
  const RECENT_EMBED_QUERY_TTL_MS = 5 * 60_000;
  const recentEmbedQueryCache = new Map();
  const pendingQueries = new Map();
  const factVectors = new Map();
  const profileHints = new Map();
  const embedIds = new WeakMap();
  let nextEmbedId = 0;

  function normalizedVector(raw) {
    if (!Array.isArray(raw) || !raw.length) return null;
    const values = Float64Array.from(raw, x => Number(x) || 0);
    let sum = 0;
    for (let i = 0; i < values.length; i++) sum += values[i] ** 2;
    const norm = Math.sqrt(sum);
    if (!Number.isFinite(norm) || !norm) return null;
    for (let i = 0; i < values.length; i++) values[i] /= norm;
    return values;
  }

  // Keep the visibility query independent of the vector cache. A warm lookup
  // should not transfer megabytes of JSON from SQLite just to compare strings.
  const readVersion = db.prepareCached('PRAGMA data_version');
  const readVectors = db.prepareCached(`
    SELECT fact_id, vector_json FROM memory_embeddings
    WHERE fact_id IN (SELECT value FROM json_each(?))
  `);
  const readMatchedFacts = db.prepareCached(`
    SELECT f.* FROM json_each(?) ids JOIN memory_facts f ON f.id = ids.value
    ORDER BY ids.key
  `);
  let vectorVersion;

  function loadFactVectors(rows, timing) {
    // Our only writer, upsertFactEmbedding, evicts by ID. A commit from another
    // connection invalidates even a replacement with the same ID, model and time.
    const version = readVersion.get().data_version;
    if (version !== vectorVersion) {
      factVectors.clear();
      vectorVersion = version;
    }
    const vectors = new Map();
    const missing = [];
    for (const { id } of rows) {
      const hit = factVectors.get(id);
      if (hit) {
        factVectors.delete(id);
        factVectors.set(id, hit);
        vectors.set(id, hit);
      } else {
        missing.push(id);
      }
    }
    if (timing) {
      timing.vectorHits = vectors.size;
      timing.vectorReads = missing.length;
    }
    if (missing.length) {
      for (const { fact_id: id, vector_json: raw } of readVectors.all(JSON.stringify(missing))) {
        let vector;
        try { vector = normalizedVector(JSON.parse(raw)); } catch { continue; }
        if (!vector) continue;
        const hit = { raw, vector };
        vectors.set(id, hit);
        if (raw.length <= 131072) {
          factVectors.set(id, hit);
          if (factVectors.size > 384) factVectors.delete(factVectors.keys().next().value);
        }
      }
    }
    return vectors;
  }

  function scoreFact(vector, query) {
    if (query.length !== vector?.length) return 0;
    let dot = 0;
    for (let i = 0; i < query.length; i++) dot += query[i] * vector[i];
    return dot;
  }

  function requestEmbedding(key, q, embedFn) {
    const previous = pendingQueries.get(key);
    if (previous && Date.now() - previous.at < 15000) return previous.task;
    const pending = Promise.withResolvers();
    const task = pending.promise.then(vec => {
      if (closed || !Array.isArray(vec) || !vec.length) return null;
      if (pendingQueries.get(key)?.task === task) rememberQueryEmbedding(key, vec);
      return vec;
    }).finally(() => {
      if (pendingQueries.get(key)?.task === task) pendingQueries.delete(key);
    });
    pendingQueries.set(key, { task, at: Date.now() });
    if (pendingQueries.size > RECENT_EMBED_QUERY_CACHE_MAX) pendingQueries.delete(pendingQueries.keys().next().value);
    // 先登记共享任务再启动请求，同步异常与异步失败都降级为文本召回。
    try { pending.resolve(embedFn(q)); } catch (err) { pending.reject(err); }
    return task;
  }

  function getCachedQueryEmbedding(queryKey, nowMs = Date.now()) {
    const hit = recentEmbedQueryCache.get(queryKey);
    if (!hit) return null;
    if (nowMs - hit.at > RECENT_EMBED_QUERY_TTL_MS) {
      recentEmbedQueryCache.delete(queryKey);
      return null;
    }
    recentEmbedQueryCache.delete(queryKey);
    recentEmbedQueryCache.set(queryKey, hit);
    return hit.vec;
  }

  function rememberQueryEmbedding(queryKey, vec) {
    if (!queryKey || !Array.isArray(vec) || vec.length === 0) return;
    if (recentEmbedQueryCache.has(queryKey)) recentEmbedQueryCache.delete(queryKey);
    while (recentEmbedQueryCache.size >= RECENT_EMBED_QUERY_CACHE_MAX) {
      const oldestKey = recentEmbedQueryCache.keys().next().value;
      if (oldestKey === undefined) break;
      recentEmbedQueryCache.delete(oldestKey);
    }
    recentEmbedQueryCache.set(queryKey, { vec, at: Date.now() });
  }

  const metrics = { calls: 0, cacheHits: 0, embedQueries: 0, expired: 0, suppressed: 0,
    delivered: 0, quoted: 0, historical: 0, scanFallbacks: 0, traceDrops: 0 };
  const durations = [];
  function performanceSnapshot() {
    const sorted = [...durations].sort((a,b) => a-b);
    const pct = n => Math.round((sorted[Math.ceil(sorted.length*n)-1] || 0)*10)/10;
    return { ...metrics, samples: sorted.length, p50: pct(.5), p95: pct(.95) };
  }

  async function recallAsync(opts = {}) {
    const start = performance.now();
    const timing = opts.timing || {};
    delete timing.expired;
    delete timing.cached;
    try {
      return await recallHybrid({ ...opts, timing });
    } finally {
      durations.push(performance.now()-start);
      if (durations.length > 256) durations.shift();
      metrics.calls++;
      if (timing.cached !== undefined) metrics.embedQueries++;
      if (timing.cached) metrics.cacheHits++;
      if (timing.expired) metrics.expired++;
    }
  }

  // One read-only scan per engine. Never queue interactive requests behind a slow scan.
  let reader, pendingScan;
  function scanHistory(job, budget) {
    if (pendingScan || budget <= 0) return null;
    if (!reader) {
      try {
        const worker = new Worker(new URL('./memory-history-worker.js', import.meta.url), {
          workerData: dbPath, execArgv: [],
        });
        reader = worker;
        worker.on('message', rows => { if (reader === worker) pendingScan?.(rows); });
        const stop = () => {
          if (reader !== worker) return;
          reader = null;
          pendingScan?.(null);
        };
        worker.on('error', stop);
        worker.on('exit', stop);
      } catch { return null; }
    }
    return new Promise(resolve => {
      reader.ref();
      const timer = setTimeout(() => resolve(null), budget);
      pendingScan = rows => {
        clearTimeout(timer);
        pendingScan = null;
        reader?.unref();
        resolve(rows);
      };
      try { reader.postMessage({ ...job, deadline: Date.now()+budget }); }
      catch { pendingScan(null); }
    });
  }

  async function recallHybrid({
    historyBudgetMs = 250,
    recentContext = [],
    scope = '',
    query = '',
    limit = 6,
    includeDm = false,
    includeNoInject = false,
    ownerUid = '',
    ownerInterop = null,
    embedFn = null,
    embedTimeoutMs = 0,
    skipRemoteEmbed = false,
    timing = null,
    vectorWeight = 0.35,
  } = {}) {
    if (closed) return [];
    const lim = Math.min(20, Math.max(1, Number(limit) || 6));
    const deadline = embedTimeoutMs > 0 ? Date.now()+embedTimeoutMs : Infinity;
    const rawQueryTrimmed = String(query ?? '').trim();
    const rawFailsGate = Boolean(rawQueryTrimmed && !includeNoInject && !passesMemoryQueryGate(rawQueryTrimmed));
    const q = expandQueryWithRecentContext(query, recentContext);
    if (!q || typeof embedFn !== 'function' || skipRemoteEmbed === true || rawFailsGate || (!includeNoInject && !passesMemoryQueryGate(q))) {
      if (timing) timing.skipped = true;
      return recall({ scope, query: q, limit: lim, includeDm, includeNoInject, ownerUid, ownerInterop });
    }

    const poolSize = Math.max(12, lim * 3);
    if (!embedIds.has(embedFn)) embedIds.set(embedFn, ++nextEmbedId);
    const cacheKey = embedIds.get(embedFn) + ':' + q;
    let queryVec = getCachedQueryEmbedding(cacheKey);
    if (timing) {
      timing.cached = !!queryVec;
      timing.joined = !queryVec && pendingQueries.has(cacheKey);
    }
    // 将远端请求的等待与同步文本检索重叠，超时预算从请求启动计算。
    let timer;
    let textHits;
    try {
      let embedding;
      if (!queryVec) {
        embedding = requestEmbedding(cacheKey, q, embedFn).catch(() => null);
        const budgetMs = Number(embedTimeoutMs);
        if (Number.isFinite(budgetMs) && budgetMs > 0) {
          const timeout = new Promise(resolve => {
            timer = setTimeout(() => {
              if (timing) timing.expired = true;
              resolve(null);
            }, Math.max(1, Math.round(budgetMs)));
            timer.unref?.();
          });
          embedding = Promise.race([embedding, timeout]);
        }
        // fetch 的 POST 请求体可能在下一轮才写出。给 I/O 一次轮询机会，
        // 本地向量或快速失败则直接继续，不等两次 immediate。
        const ioTurn = new Promise(resolve => setImmediate(() => setImmediate(resolve)));
        await Promise.race([embedding, ioTurn]);
        if (closed) return [];
      }
      textHits = recall({ scope, query: q, limit: poolSize, includeDm, includeNoInject, ownerUid, ownerInterop });
      if (embedding) queryVec = await embedding;
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (!Array.isArray(queryVec) || queryVec.length === 0) {
      return textHits.slice(0, lim);
    }

    if (closed) return [];
    const unitQuery = normalizedVector(queryVec);
    if (!unitQuery) return textHits.slice(0, lim);
    const isPrivate = isPrivateMemoryScope(scope);
    const allowDm = Boolean(includeDm || isPrivate);
    const cleanOwner = String(ownerUid || '').trim();
    const isWechatScope = /^wechat:/i.test(String(scope || ''));
    const interopPlan = buildOwnerInteropPlan(scope, isPrivate, cleanOwner, isWechatScope, ownerInterop);
    const scopes = interopPlan.scopes;
    const placeholders = scopes.map(() => '?').join(', ');
    const visClause = allowDm ? '1 = 1' : "(COALESCE(f.visibility, 'public') <> 'dm' AND f.scope NOT LIKE 'private:%' AND f.scope NOT LIKE '%:private:%' AND LOWER(f.scope) <> 'desktop:pet')";
    const noInjectClauseF = includeNoInject ? '1 = 1' : 'COALESCE(f.no_inject, 0) = 0';
    const { crossScopeOwnerFts: ownerClause, crossOwnerArgs: ownerArgs } = interopPlan;

    let historyJob;
    const vecScoreMap = new Map();
    const candidateMap = new Map(textHits.map(r => [r.id, r]));
    // Read metadata, misses and matched facts from one snapshot. Never keep a
    // transaction open across the asynchronous embedding request.
    db.exec('SAVEPOINT vector_recall');
    try {
      const filters = `f.archived = 0 AND ${noInjectClauseF} AND ${visClause}`;
      const vectorLimit = 150;
      let embRows;
      if (!ownerClause) {
        // 只探测排名最靠前的一批，限制稀疏向量库的随机回表次数。
        const probeLimit = 192;
        const select = `SELECT f.id, f.importance, f.updated_at, f.scope, f.visibility, f.owner_uid
          FROM memory_facts f INDEXED BY idx_facts_recall_rank WHERE ${filters} AND f.scope = ?`;
        const sql = scopes.map(() => select).join(' UNION ALL ');
        const probe = db.prepareCached(`
          SELECT ranked.id, (SELECT dim FROM memory_embeddings WHERE fact_id = ranked.id) AS dim
          FROM (${sql} ORDER BY importance DESC, updated_at DESC, scope, visibility, owner_uid, id LIMIT ?) ranked
        `).all(...scopes, probeLimit);
        const matched = probe.filter(row => row.dim === queryVec.length);
        if (probe.length < probeLimit || matched.length >= vectorLimit) embRows = matched.slice(0, vectorLimit);
      }
      // 向量稀疏或跨会话 owner 可能重叠时，完整查询保证不漏低排名有效向量。
      if (!embRows) {
        embRows = db.prepareCached(`
          SELECT f.id FROM memory_facts f
          JOIN memory_embeddings e ON f.id = e.fact_id
          WHERE ${filters} AND (f.scope IN (${placeholders}) ${ownerClause}) AND e.dim = ?
          ORDER BY f.importance DESC, f.updated_at DESC LIMIT ?
        `).all(...scopes, ...ownerArgs, queryVec.length, vectorLimit);
      }
      if (!embRows.length) return textHits.slice(0, lim);

      if (embRows.length === vectorLimit && historyBudgetMs > 0) {
        historyJob = {
          sql: `SELECT f.id,e.vector_json,e.updated_at AS stamp FROM memory_facts f
            JOIN memory_embeddings e ON e.fact_id=f.id
            WHERE ${filters} AND (f.scope IN (${placeholders}) ${ownerClause}) AND e.dim=?
              AND f.id NOT IN (SELECT value FROM json_each(?)) LIMIT 10000`,
          args: [...scopes, ...ownerArgs, queryVec.length, JSON.stringify(embRows.map(r => r.id))],
          vector: unitQuery, limit: poolSize,
        };
      }
      const vectors = loadFactVectors(embRows, timing);
      const extraIds = [];
      for (const { id } of embRows) {
        const sim = scoreFact(vectors.get(id)?.vector, unitQuery);
        if (sim <= 0.05) continue;
        vecScoreMap.set(id, sim);
        if (!candidateMap.has(id)) extraIds.push(id);
      }
      // Preserve tie order from the ranked query, including pinned memories.
      if (extraIds.length) {
        const facts = readMatchedFacts.all(JSON.stringify(extraIds));
        for (const row of facts) {
          row.vector_json = vectors.get(row.id).raw;
          row.dim = unitQuery.length;
          candidateMap.set(row.id, row);
        }
      }
    } finally {
      db.exec('RELEASE vector_recall');
    }

    if (historyJob) {
      const hits = await scanHistory(historyJob, Math.min(1000, historyBudgetMs, deadline - Date.now()));
      if (closed) return [];
      if (!hits) metrics.scanFallbacks++;
      else if (hits.length) {
        const scores = new Map(hits.map(h => [h.id, h]));
        const current = db.prepareCached(`SELECT f.*, e.updated_at AS stamp FROM memory_facts f
          JOIN memory_embeddings e ON e.fact_id=f.id WHERE f.archived=0 AND ${noInjectClauseF}
          AND ${visClause} AND (f.scope IN (${placeholders}) ${ownerClause}) AND e.dim=?
          AND f.id IN (SELECT value FROM json_each(?))`).all(...scopes, ...ownerArgs, queryVec.length, JSON.stringify([...scores.keys()]));
        for (const row of current) {
          const hit = scores.get(row.id);
          if (row.stamp !== hit.stamp) continue;
          vecScoreMap.set(row.id, hit.score);
          candidateMap.set(row.id, row);
          metrics.historical++;
        }
      }
    }

    const vw = Math.min(0.85, Math.max(0.05, Number(vectorWeight) || 0.35));
    const tw = 1 - vw;
    const nowMs = Date.now();
    const factDecay = (row) => computeMemoryDecayFactor(
      Number(row.updated_at) || Number(row.created_at) || 0,
      nowMs,
      { isTransient: isShortTermStateFact(row.content), importance: Number(row.importance) || 3 },
    );
    const vecRanked = [...candidateMap.values()]
      .filter((r) => (vecScoreMap.get(r.id) || 0) > 0.05)
      .sort((a, b) => (vecScoreMap.get(b.id) || 0) - (vecScoreMap.get(a.id) || 0));
    const pinnedList = [...candidateMap.values()]
      .filter((r) => Number(r.importance) >= 5)
      .sort((a, b) => (Number(b.updated_at) || 0) - (Number(a.updated_at) || 0));

    return fuseRrfAndMmr(
      [
        { items: textHits, weight: tw * 2.2 },
        { items: vecRanked, weight: vw * 2.2 },
        ...(pinnedList.length ? [{ items: pinnedList, weight: 0.5 }] : []),
      ],
      {
        limit: lim,
        getId: (r) => r.id,
        getText: (r) => r.content,
        getDecay: factDecay,
      },
    );
  }

  function renderProfileHint(prof, isPrivate, uid) {
    const aliases = safeParseJsonArray(prof.aliases_json, 6);
    const tags = safeParseJsonArray(prof.tags_json, 8);
    const jokes = safeParseJsonArray(prof.jokes_json, 4);
    const affScore = roundAffectionScore(prof.affinity);
    const affTrust = roundDimensionScore(prof.trust);
    const affIntimacy = roundDimensionScore(prof.intimacy);
    const affImprint = safeParseJsonObj(prof.emotion_imprint_json);
    const affMilestones = safeParseJsonArray(prof.milestones_json, 12);
    const affLine = affCfg.enabled
      ? formatMultiDimAffectionPrompt({
        affinity: affScore,
        trust: affTrust,
        intimacy: affIntimacy,
        locked: Boolean(prof.affinity_locked),
        imprint: affImprint,
        milestones: affMilestones,
        streakDays: Number(prof.streak_days) || 0,
        includeHint: affCfg.injectPromptStyle,
      })
      : `互动好感=${affScore}`;
    const hasMeaningfulAffection = affScore < 0 || affScore >= 10 || affTrust >= 15 || affIntimacy >= 15 || Boolean(prof.affinity_locked);
    if (isPrivate) {
      const nick = prof.dm_nickname || prof.nickname || uid;
      const rel = prof.dm_relation || prof.relation;
      const sum = prof.dm_summary || prof.summary;
      if (sum || rel || hasMeaningfulAffection || tags.length || aliases.length) {
        const desc = [
          nick,
          aliases.length ? `称呼:${aliases.slice(0, 4).join('/')}` : '',
          rel ? `关系:${rel}` : '',
          affLine,
          tags.length ? `兴趣:${tags.slice(0, 3).join('/')}` : '',
          sum || '',
        ].filter(Boolean).join(' · ');
        return (`- [私聊画像] ${desc}`);
      }
    } else if (prof.summary || prof.relation || hasMeaningfulAffection || tags.length || jokes.length || aliases.length) {
      const desc = [
        prof.nickname || uid,
        aliases.length ? `称呼:${aliases.slice(0, 4).join('/')}` : '',
        prof.relation ? `关系:${prof.relation}` : '',
        affLine,
        tags.length ? `兴趣:${tags.slice(0, 3).join('/')}` : '',
        prof.summary || '',
        jokes.length ? `梗:${jokes.slice(0, 2).join('/')}` : '',
      ].filter(Boolean).join(' · ');
      return (`- [画像] ${desc}`);
    }
    return '';
  }

  function recheckFacts(candidates, scope, isPrivate, owner, isWechat, interop) {
    if (!candidates.length) return [];
    const plan = buildOwnerInteropPlan(scope, isPrivate, owner, isWechat, interop);
    const ids = candidates.filter(f => f && !f.no_inject && !f.noInject).map(f => f.id);
    const placeholders = plan.scopes.map(() => '?').join(',');
    const visibility = isPrivate ? '1=1' : `COALESCE(f.visibility,'public') <> 'dm'
      AND f.scope NOT LIKE 'private:%' AND f.scope NOT LIKE '%:private:%' AND LOWER(f.scope) <> 'desktop:pet'`;
    return prepareRecallStmt(`SELECT f.* FROM json_each(?) ids JOIN memory_facts f ON f.id=ids.value
      WHERE f.archived=0 AND COALESCE(f.no_inject,0)=0 AND ${visibility}
      AND (f.scope IN (${placeholders})${plan.crossScopeOwnerFts}) ORDER BY ids.key`)
      .all(JSON.stringify(ids), ...plan.scopes, ...plan.crossOwnerArgs);
  }

  function buildPromptInjection({
    scope = '',
    query = '',
    speakerId = '',
    ownerInterop = null,
    maxChars = 640,
    recordTrace = false,
    precomputedFacts = null,
    recentContext = null,
    suppressRecentRepeats = false,
    delivery = null,
    roleName = '',
    nowMs = Date.now(),
  } = {}) {
    if (closed) return '';
    const sc = String(scope || '');
    const gm = /^(?:(?:qq|wechat):)?(group|private):(\d+)$/i.exec(sc);
    const isDesktopPet = /^desktop:pet$/i.test(sc.trim());
    const isWechatScope = !isDesktopPet && /^wechat:/i.test(sc);
    const wcFlag = isWechatScope ? 1 : 0;
    const isPrivate = isDesktopPet || Boolean(gm && gm[1].toLowerCase() === 'private');
    const cleanSpeaker = String(speakerId || '').replace(/\D/g, '');
    const resolvedOwnerUid = cleanSpeaker || (gm && gm[1].toLowerCase() === 'private' ? gm[2] : (isDesktopPet ? resolveOwnerQq() : ''));
    let effRecentContext = Array.isArray(recentContext) && recentContext.length > 0 ? recentContext : null;
    if (!effRecentContext && !Array.isArray(precomputedFacts) && sc && needsContextCorefExpansion(query)) {
      try {
        const compat = expandQqCompatibleScopes(sc);
        const holders = compat.map(() => '?').join(', ');
        const recentEvs = db.prepareCached(`
          SELECT text FROM raw_events
          WHERE scope IN (${holders}) AND is_self = 0 AND created_at >= ?
          ORDER BY id DESC LIMIT 4
        `).all(...compat, (Number(nowMs) || Date.now()) - 30 * 60_000);
        if (recentEvs.length > 0) {
          effRecentContext = recentEvs.reverse().map((r) => r.text);
        }
      } catch {}
    }
    // 同一轮预热和发送之间可能发生归档、改写或关闭注入。
    const rawFacts = Array.isArray(precomputedFacts)
      ? recheckFacts(precomputedFacts, sc, isPrivate, resolvedOwnerUid, isWechatScope, ownerInterop)
      : recall({
        scope: sc,
        query,
        limit: 4,
        includeDm: isPrivate,
        includeNoInject: false,
        ownerUid: resolvedOwnerUid,
        ownerInterop,
        recentContext: effRecentContext,
        nowMs,
      });
    const canonTrackScope = trackingScope(sc);
    const facts = suppressRecentRepeats
      ? rawFacts.filter((f) => !recentInjectionTracker.isRecentlyInjected(canonTrackScope, f, nowMs))
      : rawFacts;
    const renderedFacts = [];
    metrics.suppressed += rawFacts.length - facts.length;
    const speakerLink = resolvedOwnerUid ? findIdentityLink(resolvedOwnerUid, isWechatScope) : null;
    const speakerPeerUid = speakerLink ? (isWechatScope ? speakerLink.qq : speakerLink.wechat) : '';
    const ownerNickCache = new Map();
    const resolveFactOwnerLabel = (fOwnerUid, factScope = '') => {
      const u = String(fOwnerUid || '').trim();
      if (!u) return '';
      const factIsWc = /^wechat:/i.test(String(factScope || ''));
      const cacheKey = `${factIsWc ? 'wc' : 'qq'}:${u}`;
      if (ownerNickCache.has(cacheKey)) return ownerNickCache.get(cacheKey);
      const profGid = gm && factIsWc === isWechatScope
        ? (isWechatScope ? (isPrivate ? 'wechat:private' : `wechat:${gm[2]}`) : (isPrivate ? 'private' : gm[2]))
        : '';
      let row = profGid
        ? db.prepareCached(`SELECT nickname, dm_nickname FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(profGid, u)
        : null;
      if (!row || !row.nickname) {
        const cw = buildClusterWhereSql(getIdentityCluster(u, factIsWc).members, 'user_id', 'group_id');
        row = db.prepareCached(`
          SELECT nickname, dm_nickname FROM member_profiles
          WHERE ${cw.sql} AND (nickname <> '' OR dm_nickname <> '')
          ORDER BY updated_at DESC, rowid ASC LIMIT 1
        `).get(...cw.args) || row;
      }
      const linkFallback = findIdentityLink(u, factIsWc)?.label || '';
      const nick = sanitizeDisplayName((isPrivate ? (row?.dm_nickname || row?.nickname) : row?.nickname) || linkFallback || '', 30) || u;
      ownerNickCache.set(cacheKey, nick);
      return nick;
    };
    const lines = [];
    for (const f of facts) {
      const fOwner = String(f.owner_uid || '').trim();
      const dmTag = f.visibility === 'dm' ? '[私聊] ' : '';
      let ownerTag = '';
      if (fOwner) {
        const nick = resolveFactOwnerLabel(fOwner, f.scope);
        const isCurrentSpeaker = fOwner === cleanSpeaker || Boolean(speakerPeerUid && fOwner === speakerPeerUid);
        ownerTag = (!isPrivate && cleanSpeaker && !isCurrentSpeaker)
          ? `[群友 ${nick}] `
          : `[${nick}] `;
      }
      const renderedLine = formatFactByClarity(f, nowMs, { dmTag, ownerTag });
      if (renderedLine) {
        lines.push(renderedLine);
        renderedFacts.push({ line: renderedLine, id: f.id, updated_at: f.updated_at, quoted: !!f.quote });
      }
    }
    // v20 猫猫自述一致性记忆（SelfFacts）：当被问到自身偏好/身世或当前话题刚好命中猫猫曾立过的人设细节时自动带出
    const qTrim = String(query || '').trim();
    if (qTrim) {
      const selfRows = listSelfFacts({ scope: sc || 'global', limit: 24 });
      if (selfRows.length > 0) {
        const askingSelf = isAskingAboutCatSelf(qTrim);
        const qLow = qTrim.toLowerCase();
        const matchedSelf = selfRows.filter((sr) => {
          if (askingSelf) return true;
          const valLow = String(sr.value || '').toLowerCase();
          const subLow = String(sr.subject_key || '').toLowerCase();
          return (valLow.length >= 2 && qLow.includes(valLow)) || (subLow.length >= 2 && subLow !== 'origin:single' && qLow.includes(subLow));
        }).slice(0, askingSelf ? 3 : 2);
        for (const sr of matchedSelf) {
          const sfLine = formatSelfFactLine(sr);
          if (sfLine) lines.push(sfLine);
        }
      }
    }
    // v20 未了约定账本（Promises）：到期/临近（12h 内）或与当前话题词重合的开放约定自动提醒
    if (sc) {
      const openPromises = listPromises({ scope: sc, ownerUid: isPrivate ? resolvedOwnerUid : cleanSpeaker, status: 'open', limit: 8 });
      if (openPromises.length > 0) {
        const qToks = qTrim ? new Set(tokenizeMultilingual(qTrim).filter((t) => t.length >= 2)) : new Set();
        let shownPromises = 0;
        for (const p of openPromises) {
          const dueAt = Number(p.due_at) || 0;
          const isDueSoon = dueAt > 0 && dueAt <= (Number(nowMs) || Date.now()) + 12 * 3600_000;
          const hasLexOverlap = qToks.size > 0 && tokenizeMultilingual(p.content).some((t) => t.length >= 2 && qToks.has(t));
          if (!isDueSoon && !hasLexOverlap) continue;
          const actorLabel = p.actor === 'bot' ? '你答应过' : '对方约好';
          const dueNote = dueAt > 0
            ? (dueAt <= (Number(nowMs) || Date.now()) ? '·已到点' : '·即将到期')
            : '';
          lines.push(`- [未了约定${dueNote}] ${actorLabel}：${p.content}`);
          shownPromises += 1;
          if (shownPromises >= 2) break;
        }
      }
    }
    // v20 重要日子（公历/农历生日纪念日 3 天倒计时）+ 传统农历/公历大节（平时无事件 0 字占用）
    if (sc) {
      const upcomingSpecial = listUpcomingSpecialDays({
        scope: sc,
        ownerUid: isPrivate ? resolvedOwnerUid : cleanSpeaker,
        withinDays: 3,
        nowMs,
      });
      for (const sd of upcomingSpecial.slice(0, 2)) {
        lines.push(`- [重要日子] ${sd.description}`);
      }
      const fest = getUpcomingMajorFestival(nowMs, isPrivate ? 1 : 0);
      if (fest && fest.label) {
        lines.push(`- [节令时节] ${fest.label}`);
      }
    }
    if ((gm || isDesktopPet) && (speakerId || isPrivate)) {
      const profGid = isDesktopPet
        ? 'private'
        : (isWechatScope ? (isPrivate ? 'wechat:private' : `wechat:${gm[2]}`) : (isPrivate ? 'private' : gm[2]));
      const uid = cleanSpeaker || (isPrivate && gm ? gm[2] : (isDesktopPet ? resolveOwnerQq() : ''));
      let prof = (uid && profGid)
        ? db.prepareCached(`SELECT * FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(profGid, uid)
        : null;
      if (isPrivate && uid && (!prof || (!prof.dm_nickname && !prof.dm_relation && !prof.dm_summary))) {
        const crossProf = db.prepareCached(`
          SELECT * FROM member_profiles WHERE user_id = ?
            AND ((? = 1 AND LOWER(group_id) LIKE 'wechat:%') OR (? = 0 AND LOWER(group_id) NOT LIKE 'wechat:%'))
          ORDER BY (CASE WHEN dm_summary <> '' OR dm_nickname <> '' OR dm_relation <> '' THEN 0 ELSE 1 END), updated_at DESC, rowid ASC
          LIMIT 1
        `).get(uid, wcFlag, wcFlag);
        if (crossProf) {
          prof = prof
            ? {
                ...prof,
                dm_nickname: prof.dm_nickname || crossProf.dm_nickname || '',
                dm_relation: prof.dm_relation || crossProf.dm_relation || '',
                dm_summary: prof.dm_summary || crossProf.dm_summary || '',
                summary: prof.summary || crossProf.summary || '',
                relation: prof.relation || crossProf.relation || '',
                tags_json: JSON.stringify([...new Set([...safeParseJsonArray(prof.tags_json, 8), ...safeParseJsonArray(crossProf.tags_json, 8)])].slice(0, 8)),
                aliases_json: JSON.stringify([...new Set([...safeParseJsonArray(prof.aliases_json, 8), ...safeParseJsonArray(crossProf.aliases_json, 8)])].slice(0, 8)),
              }
            : crossProf;
        }
      }
      const profLink = uid ? findIdentityLink(uid, isWechatScope) : null;
      const peerUid = profLink ? (isWechatScope ? profLink.qq : profLink.wechat) : '';
      if (peerUid) {
        const peerWcFlag = isWechatScope ? 0 : 1;
        const peerProf = db.prepareCached(`
          SELECT * FROM member_profiles
          WHERE user_id = ?
            AND ((? = 1 AND LOWER(group_id) LIKE 'wechat:%') OR (? = 0 AND LOWER(group_id) NOT LIKE 'wechat:%'))
          ORDER BY (CASE WHEN group_id IN ('private', 'wechat:private') THEN 0 ELSE 1 END), affinity DESC, updated_at DESC, rowid ASC
          LIMIT 1
        `).get(peerUid, peerWcFlag, peerWcFlag);
        if (peerProf) {
          if (!prof) {
            prof = {
              ...peerProf,
              nickname: peerProf.nickname || profLink.label || uid,
              dm_nickname: isPrivate ? (peerProf.dm_nickname || '') : '',
              dm_relation: isPrivate ? (peerProf.dm_relation || '') : '',
              dm_summary: isPrivate ? (peerProf.dm_summary || '') : '',
            };
          } else {
            const useLocked = prof.affinity_locked ? prof : (peerProf.affinity_locked ? peerProf : null);
            prof = {
              ...prof,
              nickname: prof.nickname || peerProf.nickname || profLink.label || uid,
              summary: prof.summary || peerProf.summary || '',
              relation: prof.relation || peerProf.relation || '',
              dm_nickname: isPrivate ? (prof.dm_nickname || peerProf.dm_nickname || '') : '',
              dm_relation: isPrivate ? (prof.dm_relation || peerProf.dm_relation || '') : '',
              dm_summary: isPrivate ? (prof.dm_summary || peerProf.dm_summary || '') : '',
              affinity: useLocked ? useLocked.affinity : Math.max(Number(prof.affinity) || 0, Number(peerProf.affinity) || 0),
              trust: Math.max(Number(prof.trust) || 0, Number(peerProf.trust) || 0),
              intimacy: Math.max(Number(prof.intimacy) || 0, Number(peerProf.intimacy) || 0),
              affinity_locked: Boolean(prof.affinity_locked || peerProf.affinity_locked),
              streak_days: Math.max(Number(prof.streak_days) || 0, Number(peerProf.streak_days) || 0),
              tags_json: JSON.stringify([...new Set([...safeParseJsonArray(prof.tags_json, 8), ...safeParseJsonArray(peerProf.tags_json, 8)])].slice(0, 8)),
              aliases_json: JSON.stringify([...new Set([...safeParseJsonArray(prof.aliases_json, 8), ...safeParseJsonArray(peerProf.aliases_json, 8)])].slice(0, 8)),
              jokes_json: JSON.stringify([...new Set([...safeParseJsonArray(prof.jokes_json, 8), ...safeParseJsonArray(peerProf.jokes_json, 8)])].slice(0, 8)),
              milestones_json: (!prof.milestones_json || prof.milestones_json === '[]') ? (peerProf.milestones_json || '[]') : prof.milestones_json,
              emotion_imprint_json: (!prof.emotion_imprint_json || prof.emotion_imprint_json === '{}') ? (peerProf.emotion_imprint_json || '{}') : prof.emotion_imprint_json,
            };
          }
        }
      }
      if (prof) {
        // Re-read the profile before reuse, including external edits and DM overrides.
        const hintKey = JSON.stringify([sc, uid, isPrivate, affCfg.enabled, affCfg.injectPromptStyle, prof]);
        let hint = profileHints.get(hintKey);
        if (hint === undefined) {
          hint = renderProfileHint(prof, isPrivate, uid);
          if (hintKey.length < 16384) {
            profileHints.set(hintKey, hint);
            if (profileHints.size > 64) profileHints.delete(profileHints.keys().next().value);
          }
        }
        if (hint) lines.push(hint);
        const metBaseTs = (isPrivate && uid && uid === resolveOwnerQq())
          ? (resolveFirstOwnerAt(uid) || Number(prof.first_met_at) || 0)
          : (Number(prof.first_met_at) || 0);
        if (metBaseTs > 0) {
          const whoLabel = sanitizeDisplayName(prof.dm_nickname || prof.nickname, 20) || (isPrivate ? '对方' : uid);
          const metLine = computeMetMilestoneLine(metBaseTs, nowMs, whoLabel);
          if (metLine) lines.push(`- [相识纪念] ${metLine}`);
        }
      }
    }
    for (const bl of buildRoleBondPromptLines({ roleName, scope: sc, userId: isPrivate ? resolvedOwnerUid : cleanSpeaker, isPrivate, ownerInterop })) {
      lines.push(bl);
    }
    if (!lines.length) return '';
    const header = isPrivate ? '【L1/L2 私聊与跨场景记忆召回】' : '【L1/L2 分层长期记忆召回】';
    const rawText = `${header}\n${lines.join('\n')}`;
    const cap = Math.max(150, Math.min(1200, Number(maxChars) || 640));
    const finalText = rawText.length <= cap ? rawText : `${rawText.slice(0, cap - 1)}…`;
    let confirmed = false;
    const confirm = prompt => {
      if (closed || confirmed || !prompt?.includes(finalText)) return;
      confirmed = true;
      const shown = renderedFacts.filter(row => finalText.includes(row.line));
      metrics.delivered += shown.length;
      metrics.quoted += shown.filter(row => row.quoted).length;
      if (suppressRecentRepeats) recentInjectionTracker.markInjected(canonTrackScope, shown, nowMs);
      if (recordTrace) enqueueTrace([sc.slice(0,64), String(speakerId || '').slice(0,48),
        String(query || '').slice(0,120), lines.filter(line => finalText.includes(line)).length,
        finalText.slice(0,240), nowMs]);
    };
    if (delivery) delivery.confirmMemory = confirm;
    else confirm(finalText);
    return finalText;
  }

  const traces = [];
  let traceTimer;
  function enqueueTrace(row) {
    if (traces.length >= 128) { traces.shift(); metrics.traceDrops++; }
    traces.push(row);
    traceTimer ??= setImmediate(flushTraces);
  }

  function flushTraces() {
    if (traceTimer) clearImmediate(traceTimer);
    traceTimer = null;
    if (!traces.length) return;
    try {
      db.exec('SAVEPOINT recall_trace');
      const insert = db.prepareCached('INSERT INTO memory_recalls(scope,speaker_id,query,hit_count,preview,created_at) VALUES (?,?,?,?,?,?)');
      for (const row of traces) insert.run(...row);
      db.exec('DELETE FROM memory_recalls WHERE id < (SELECT id FROM memory_recalls ORDER BY id DESC LIMIT 1 OFFSET 299)');
      db.exec('RELEASE recall_trace');
    } catch {
      try { db.exec('ROLLBACK TO recall_trace; RELEASE recall_trace'); } catch {}
      metrics.traceDrops += traces.length;
    }
    traces.length = 0;
  }

  function listRecentRecalls({ scope = '', limit = 40 } = {}) {
    if (closed) return [];
    const lim = Math.min(100, Math.max(1, Number(limit) || 40));
    const sc = String(scope ?? '').trim();
    flushTraces();
    const rows = sc
      ? db.prepareCached(`SELECT * FROM memory_recalls WHERE scope = ? ORDER BY id DESC LIMIT ?`).all(sc, lim)
      : db.prepareCached(`SELECT * FROM memory_recalls ORDER BY id DESC LIMIT ?`).all(lim);
    return rows.map((r) => ({
      id: r.id,
      scope: r.scope || '',
      speakerId: r.speaker_id || '',
      query: r.query || '',
      hitCount: Number(r.hit_count) || 0,
      preview: r.preview || '',
      createdAt: Number(r.created_at) || 0,
    }));
  }

  const {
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
  } = createWikiDlqAndRelationMethods({
    db,
    isClosed: () => closed,
    log,
    writeAudit,
    expandQqCompatibleScopes,
    formatProfileScope,
    isPrivateProfileGroupId,
    safeParseJsonArray,
    addFact,
    archiveFact,
    consolidateMemberAsync: (opts) => consolidateMemberAsync(opts),
    markHasSupersededFacts: () => { hasSupersededFactsCache = true; },
  });

  const {
    runSleepConsolidation,
    runSleepConsolidationAsync,
    getMemberAffinity,
    getMemberDetail,
    collectMemberContextBundle,
    consolidateMember,
    consolidateMemberAsync,
    flushBacklog,
  } = createSleepConsolidationMethods({
    db,
    isClosed: () => closed,
    markHasSupersededFacts: () => { hasSupersededFactsCache = true; },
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
    getEpisodes: () => episodes,
  });
  function getOverview({ groupId = '', scope = '', factQuery = '' } = {}) {
    if (closed) return { ok: false };
    const l0Count = Number(db.prepareCached(`SELECT COUNT(*) AS c FROM raw_events`).get()?.c) || 0;
    const l1Count = Number(db.prepareCached(`SELECT COUNT(*) AS c FROM memory_facts WHERE archived = 0`).get()?.c) || 0;
    const l2Count = Number(db.prepareCached(`SELECT COUNT(*) AS c FROM member_profiles`).get()?.c) || 0;
    const conflictCount = Number(db.prepareCached(`SELECT COUNT(*) AS c FROM memory_conflicts WHERE status = 'pending'`).get()?.c) || 0;
    const archivedCount = Number(db.prepareCached(`SELECT COUNT(*) AS c FROM memory_facts WHERE archived = 1`).get()?.c) || 0;
    const supersededCount = Number(db.prepareCached(`SELECT COUNT(*) AS c FROM memory_facts WHERE archived = 1 AND COALESCE(superseded_by, 0) > 0`).get()?.c) || 0;
    const dmProfCount = Number(db.prepareCached(`SELECT COUNT(*) AS c FROM member_profiles WHERE dm_summary <> '' OR dm_nickname <> '' OR dm_relation <> ''`).get()?.c) || 0;
    const wikiCount = Number(db.prepareCached(`SELECT COUNT(*) AS c FROM memory_wiki`).get()?.c) || 0;
    const dlqPendingCount = Number(db.prepareCached(`SELECT COUNT(*) AS c FROM memory_dlq WHERE status = 'pending'`).get()?.c) || 0;
    const watermarkCount = Number(db.prepareCached(`SELECT COUNT(*) AS c FROM memory_watermarks`).get()?.c) || 0;
    const selfFactsCount = Number(db.prepareCached(`SELECT COUNT(*) AS c FROM cat_self_facts`).get()?.c) || 0;
    const openPromisesCount = Number(db.prepareCached(`SELECT COUNT(*) AS c FROM cat_promises WHERE status = 'open'`).get()?.c) || 0;
    const specialDaysCount = Number(db.prepareCached(`SELECT COUNT(*) AS c FROM cat_special_days`).get()?.c) || 0;
    const wordGraphsCount = Number(db.prepareCached(`SELECT COUNT(*) AS c FROM cat_word_graphs`).get()?.c) || 0;
    const lastSleep = db.prepareCached(`SELECT * FROM sleep_runs ORDER BY id DESC LIMIT 1`).get() || null;
    const rawScope = String(scope || '').trim();
    const cleanGroup = normalizeProfileGroupId(groupId);
    const targetScope = rawScope || (cleanGroup && !isPrivateProfileGroupId(cleanGroup) ? formatProfileScope(cleanGroup, '') : '');
    const cleanFactQuery = String(factQuery || '').trim();
    let facts;
    if (cleanFactQuery) {
      if (targetScope) {
        facts = recall({ scope: targetScope, query: cleanFactQuery, limit: 35, includeDm: false, includeNoInject: true });
        if (targetScope !== 'global') {
          const compatSet = new Set(expandQqCompatibleScopes(targetScope));
          facts = facts.filter((f) => compatSet.has(f.scope));
        }
      } else {
        const allPublicFacts = db.prepareCached(`
          SELECT * FROM memory_facts
          WHERE archived = 0 AND COALESCE(visibility, 'public') <> 'dm'
            AND scope NOT LIKE 'private:%' AND scope NOT LIKE '%:private:%'
          ORDER BY importance DESC, updated_at DESC LIMIT 400
        `).all();
        facts = rankByBm25(allPublicFacts, cleanFactQuery, {
          getText: (r) => `${r.fact_key ? `${r.fact_key} ` : ''}${r.content}`,
          limit: 35,
          minScore: 0.05,
          minEvidenceC: DEFAULT_EXPLICIT_LOOKUP_MIN_EVIDENCE_C,
        }).map((x) => x.item);
      }
    } else {
      facts = db.prepareCached(`
        SELECT * FROM memory_facts
        WHERE archived = 0 AND COALESCE(visibility, 'public') <> 'dm' AND scope NOT LIKE 'private:%' AND scope NOT LIKE '%:private:%'
        ORDER BY updated_at DESC LIMIT 50
      `).all();
    }
    const profiles = listProfiles({ groupId, limit: 60 });
    return {
      ok: true,
      dbPath,
      schemaVersion: getSchemaVersion(),
      recallPerformance: performanceSnapshot(),
      counts: {
        l0: l0Count,
        l1: l1Count,
        l2: l2Count,
        conflicts: conflictCount,
        archived: archivedCount,
        superseded: supersededCount,
        dmProfiles: dmProfCount,
        wikiPages: wikiCount,
        dlqPending: dlqPendingCount,
        watermarks: watermarkCount,
        selfFacts: selfFactsCount,
        openPromises: openPromisesCount,
        specialDays: specialDaysCount,
        wordGraphs: wordGraphsCount,
        v20Total: selfFactsCount + openPromisesCount + specialDaysCount,
      },
      lastSleep,
      watermarks: listWatermarks({ limit: 20 }),
      facts,
      profiles,
    };
  }

  /**
   * 猫的记忆全景档案目录索引（供空 query 的 <lookup type="wiki" query=""/> 0 膨胀渐进翻阅）。
   */
  function getArchiveIndex({ scope = '', includeDm = false } = {}) {
    if (closed) return { ok: false, formatted: '' };
    const sc = String(scope || '').trim() || 'global';
    const isPriv = /^(?:(?:qq|wechat):)?private:/i.test(sc);
    const allowDm = Boolean(includeDm || isPriv);
    const compatScopes = sc !== 'global' ? expandQqCompatibleScopes(sc) : ['global'];
    const scopePlaceholders = compatScopes.map(() => '?').join(', ');

    const groupMeta = !isPriv && sc !== 'global' ? getGroupMemory(sc) : { summary: '' };
    const wikiPages = listWikiPages({
      scope: sc === 'global' ? '' : sc,
      includeGroupMembers: true,
      includeDm: allowDm,
      limit: 30,
    });
    const diaries = wikiPages.filter((w) => w.kind === 'diary').slice(0, 5);
    const memberWikis = wikiPages.filter((w) => w.kind === 'member').slice(0, 10);
    const groupWikis = wikiPages.filter((w) => w.kind === 'group').slice(0, 3);

    const visSql = allowDm
      ? '1 = 1'
      : "(COALESCE(visibility, 'public') <> 'dm' AND scope NOT LIKE 'private:%' AND scope NOT LIKE '%:private:%')";
    const permanentCards = db.prepareCached(`
      SELECT id, category, fact_key, content, updated_at
      FROM memory_facts
      WHERE archived = 0 AND COALESCE(no_inject, 0) = 1 AND ${visSql}
        AND (scope IN (${scopePlaceholders}) OR scope = 'global')
      ORDER BY importance DESC, updated_at DESC
      LIMIT 15
    `).all(...compatScopes);

    const activeFactCount = Number(db.prepareCached(`
      SELECT COUNT(*) AS c FROM memory_facts
      WHERE archived = 0 AND COALESCE(no_inject, 0) = 0 AND ${visSql}
        AND (scope IN (${scopePlaceholders}) OR scope = 'global')
    `).get(...compatScopes)?.c) || 0;

    const l0Stat = sc !== 'global'
      ? db.prepareCached(`
          SELECT COUNT(*) AS cnt, MIN(created_at) AS minTs, MAX(created_at) AS maxTs
          FROM raw_events WHERE scope IN (${scopePlaceholders})
        `).get(...compatScopes)
      : db.prepareCached(`SELECT COUNT(*) AS cnt, MIN(created_at) AS minTs, MAX(created_at) AS maxTs FROM raw_events`).get();
    const wm = sc !== 'global' ? getWatermark(sc) : null;

    const fmtDate = (ts) => (Number(ts) > 0 ? getAffectionBeijingDate(Number(ts)) : '');
    const lines = [`[猫的记忆全景档案目录 · ${sc}]`];
    if (groupMeta?.summary) {
      lines.push(`- 群聊概况：${String(groupMeta.summary).slice(0, 120)}`);
    }
    lines.push(
      `- 记忆储备：活跃长期事实 ${activeFactCount} 条 · 永久归档卡 ${permanentCards.length} 张 · Wiki 档案 ${wikiPages.length} 页 · L0 原始消息 ${Number(l0Stat?.cnt) || 0} 条${l0Stat?.minTs ? ` (${fmtDate(l0Stat.minTs)} ~ ${fmtDate(l0Stat.maxTs)})` : ''}${wm?.lastEventId ? ` · Sleep水位 #${wm.lastEventId}` : ''}`,
    );
    if (permanentCards.length > 0) {
      const cardPreview = permanentCards
        .slice(0, 6)
        .map((c) => `#${c.id}[${c.category || '卡片'}${c.fact_key ? `/${c.fact_key}` : ''}] ${String(c.content || '').slice(0, 28)}`)
        .join('；');
      lines.push(`- 📌 永久不注入卡索引（可用 <lookup type="memory" query="关键词"/> 调阅全文）：${cardPreview}`);
    }
    if (diaries.length > 0) {
      lines.push(`- 📔 近期日记页（可用 <lookup type="wiki" query="日期或话题"/> 翻阅）：${diaries.map((d) => d.title).join(' | ')}`);
    }
    if (groupWikis.length > 0 || memberWikis.length > 0) {
      const names = [...groupWikis.map((g) => g.title), ...memberWikis.map((m) => m.title.replace(/^成员 Wiki · /, ''))];
      lines.push(`- 👤 已建档人物/群组页：${names.join('、')}`);
    }
    lines.push('（全景档案索引已加载；本轮请直接基于上述线索回复，后续回合可按需用 <lookup type="wiki" query="人物名/日期/关键词"/> 或 <lookup type="memory" query="关键词"/> 深翻具体档案）');

    return {
      ok: true,
      scope: sc,
      activeFactCount,
      permanentCards,
      diaries: diaries.map((d) => ({ wikiKey: d.wikiKey, title: d.title, updatedAt: d.updatedAt })),
      memberWikis: memberWikis.map((m) => ({ wikiKey: m.wikiKey, title: m.title, updatedAt: m.updatedAt })),
      l0Total: Number(l0Stat?.cnt) || 0,
      watermark: wm,
      formatted: lines.join('\n'),
    };
  }

  /**
   * 构建猫的记忆 2D 星空记忆与人际图谱数据（严格过滤私聊 DM 隐私，绝不在群星图中暴露私密节点）。
   */
  function getStarMapGraph(opts = {}) {
    return buildMemoryStarMapGraph({
      isClosed: () => closed,
      db,
      isPrivateProfileGroupId,
      isWechatGroupId,
      findIdentityLink,
      expandQqCompatibleScopes,
      listProfiles,
      formatProfileScope,
      getGroupMemory,
      listMemberEvents,
      ensureOwnerFirstEraSynced,
      buildClusterWhereSql,
      getIdentityCluster,
      listWikiPages,
    }, opts);
  }

  /**
   * 冷启动回填：当 SQLite 记忆库尚为空时，将存量 social-v2.json 中的近期对话、群友印象与活跃话题导入 L0/L1/L2。
   */
  function backfillFromSocialV2(conversations) {
    return runBackfillFromSocialV2({
      isClosed: () => closed,
      db,
      getAffCfg: () => affCfg,
      stmtUpsertActivity,
      recordEvent,
      upsertProfile,
      addFact,
      runSleepConsolidation,
    }, conversations);
  }

  try {
    if (affCfg.mergeAllUserAffection !== false) mergeAllUsersAffectionNow();
    else mergeOwnerAffectionNow();
  } catch {}

  function close() {
    if (closed) return;
    flushTraces();
    closed = true;
    pendingScan?.(null);
    reader?.terminate();
    reader = null;
    for (const cache of [pendingQueries, factVectors, recentEmbedQueryCache, profileHints, recentInjectionTracker, recallStmtCache, factBm25DocKeyCache, wordGraphCache, preparedStmtPool]) cache.clear();
    try { db.close(); } catch {}
  }

  const episodes = createGroupEpisodes(db, log);
  function getSqlitePragmaSnapshot() {
    if (closed) return { busyTimeoutMs: 0, journalMode: 'closed', cacheSize: 0, preparedPoolSize: 0 };
    return {
      busyTimeoutMs: Number(db.prepareCached('PRAGMA busy_timeout').get()?.timeout) || 0,
      journalMode: String(db.prepareCached('PRAGMA journal_mode').get()?.journal_mode || ''),
      cacheSize: Number(db.prepareCached('PRAGMA cache_size').get()?.cache_size) || 0,
      preparedPoolSize: preparedStmtPool.size,
    };
  }

  return {
    dbPath,
    getSqlitePragmaSnapshot,
    episodes,
    lastSleepTime: () => db.prepareCached('SELECT ran_at FROM sleep_runs ORDER BY id DESC LIMIT 1').get()?.ran_at || 0,
    getSchemaVersion,
    createHotBackup,
    recordEvent,
    recordSelfFactsFromReply,
    resolveRoleBondPeerKey, getRoleBond, listRoleBonds, upsertRoleBond,
    noteRoleBondTurn, addRoleDiaryEntry, listRoleDiaries, deleteRoleDiaryEntry,
    applyRoleBondTagsForSession, buildRoleBondPromptLines,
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
    clearRecentInjections,
    addFact,
    updateFact,
    archiveFact,
    restoreFact,
    undoSupersedeFact,
    deleteFact,
    upsertProfile,
    deleteProfile,
    listProfiles,
    listMemberEvents,
    searchHistory,
    getHistoryContext,
    listHistoryPage,
    upsertRelation,
    deleteRelation,
    getGroupMemory,
    saveGroupMemory,
    getGroupDetail,
    getMemberDetail,
    getMemberAffinity,
    collectMemberContextBundle,
    listConflicts,
    resolveConflict,
    consolidateMember,
    consolidateMemberAsync,
    flushBacklog,
    recall,
    recallAsync,
    touchRecalledFacts,
    getFirstOwnerAt: () => resolveFirstOwnerAt(resolveOwnerQq()),
    explainRecall,
    upsertFactEmbedding,
    getEmbeddingStats,
    syncMissingEmbeddings,
    buildPromptInjection,
    listRecentRecalls,
    getAffectionConfig,
    setAffectionConfig,
    mergeOwnerAffectionNow,
    mergeAllUsersAffectionNow,
    setMemberAffection,
    applyAffectionDelta,
    listAffectionLogs,
    getAffectionOverview,
    getWatermark,
    setWatermark,
    listWatermarks,
    runSleepConsolidation,
    runSleepConsolidationAsync,
    enqueueDlq,
    listDlq,
    getDlqStats,
    replayDlqItem,
    replayAllPendingDlq,
    discardDlqItem,
    getWikiPage,
    listWikiPages,
    rebuildWikiPages,
    getArchiveIndex,
    getStarMapGraph,
    backfillFromSocialV2,
    getOverview,
    close,
  };
}
