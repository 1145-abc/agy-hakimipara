/**
 * 角色 × 对话伙伴 (`role_name × peer_key`) 组合隔离的第一人称羁绊印象与猫猫手账日记
 * (src/memory/role-bond-diary.js)
 *
 * 设计要点（借鉴 agy-soul 组合隔离第一人称日记并融合 SQLite 猫的记忆）：
 * 1. 严格按 `role_name` 物理隔离：切到 `Gemineko` 时只召回 Gemineko 视角下对主人的印象、专属称呼与手账，
 *    绝不串入 `双子星猫` 或 `天台黑猫` 的私人昵称与口吻；切回原卡时原羁绊手账完好如初。
 * 2. 主人跨端归一：主人 QQ 私聊、微信私聊与桌面萌宠 (`desktop:pet`) 统一归一到 `peer_key = "owner"`，
 *    群友或非主人私聊按 `user:<platform>:<uid>` 独立隔离，杜绝跨人串记。
 * 3. 零额外 LLM 调用：对话满 N 轮（默认 10 轮）自动附带一行轻量手账提示，支持模型在回复末尾顺手附带
 *    隐藏标签 `[手账: ...]` / `[羁绊印象: ...]` / `[专属称呼: ...]`（出站管线自动剥离不外泄并落库），
 *    同时支持控制台可视化增删改查与 IDE `soul-card-cli.mjs diary` 命令管理。
 */
import { SENSITIVE_RE } from '../sensitive.js';

const ROLE_DIARY_TAG_RE = /[\[【]\s*(手账|角色手账|角色日记|羁绊印象|专属称呼|diary|impression)\s*[:：]\s*([^\]】\r\n]{2,280})\s*[\]】]/gi;

export function extractRoleBondDiaryTags(rawText) {
  const src = String(rawText ?? '');
  if (!src || (!src.includes('[') && !src.includes('【'))) return [];
  const out = [];
  ROLE_DIARY_TAG_RE.lastIndex = 0;
  let m;
  while ((m = ROLE_DIARY_TAG_RE.exec(src)) !== null) {
    const rawKind = String(m[1] || '').trim().toLowerCase();
    const val = String(m[2] || '').replace(/\s+/g, ' ').trim();
    if (!val || SENSITIVE_RE.test(val)) continue;
    let kind = 'diary';
    if (rawKind === '羁绊印象' || rawKind === 'impression') kind = 'impression';
    else if (rawKind === '专属称呼') kind = 'nickname';
    out.push({ kind, text: val.slice(0, kind === 'nickname' ? 32 : 260) });
    if (out.length >= 4) break;
  }
  return out;
}

export function stripRoleBondDiaryTags(rawText) {
  const src = String(rawText ?? '');
  if (!src || (!src.includes('[') && !src.includes('【'))) return src;
  ROLE_DIARY_TAG_RE.lastIndex = 0;
  return src.replace(ROLE_DIARY_TAG_RE, ' ').replace(/[ \t]{2,}/g, ' ').trim();
}

function cleanRoleKey(raw) {
  return String(raw ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')
    .trim()
    .slice(0, 40);
}

export function createRoleBondDiaryMethods({
  db,
  isClosed = () => false,
  getRoleName = null,
  resolveOwnerQq = () => '',
  resolveOwnerWechatId = () => '',
  sanitizeDisplayName = (s, n = 30) => String(s ?? '').trim().slice(0, n),
}) {
  function resolveRoleBondPeerKey({
    peerKey = '',
    scope = '',
    userId = '',
    ownerInterop = null,
  } = {}) {
    const explicit = String(peerKey || '').trim();
    if (explicit) return explicit.slice(0, 80);

    const sc = String(scope || '').trim();
    const uid = String(userId || '').trim();
    const ownerQq = String(ownerInterop?.ownerQq || resolveOwnerQq() || '').trim();
    const ownerWx = String(ownerInterop?.ownerWechatId || resolveOwnerWechatId() || '').trim();

    if (/^desktop:pet$/i.test(sc)) return 'owner';
    if (ownerQq && (uid === ownerQq || sc === `private:${ownerQq}` || sc === `qq:private:${ownerQq}`)) {
      return 'owner';
    }
    if (ownerWx && (uid === ownerWx || sc === `wechat:private:${ownerWx}`)) {
      return 'owner';
    }
    const pm = /^(?:(qq|wechat):)?private:(.+)$/i.exec(sc);
    if (pm) {
      const plat = (pm[1] || 'qq').toLowerCase();
      return `user:${plat}:${pm[2].trim()}`.slice(0, 80);
    }
    if (uid) {
      const plat = /^wechat:/i.test(sc) ? 'wechat' : 'qq';
      return `user:${plat}:${uid}`.slice(0, 80);
    }
    if (sc) return `scope:${sc}`.slice(0, 80);
    return 'owner';
  }

  function resolveEffectiveRoleName(roleName = '', scope = '') {
    const direct = cleanRoleKey(roleName);
    if (direct) return direct;
    if (typeof getRoleName === 'function') {
      return cleanRoleKey(getRoleName(scope));
    }
    return '';
  }

  function formatBondRow(row) {
    if (!row) return null;
    return {
      roleName: row.role_name,
      peerKey: row.peer_key,
      peerName: row.peer_name || '',
      impression: row.impression || '',
      sharedNickname: row.shared_nickname || '',
      turnCount: Number(row.turn_count) || 0,
      lastDiaryTurn: Number(row.last_diary_turn) || 0,
      updatedAt: Number(row.updated_at) || 0,
    };
  }

  function formatDiaryRow(row) {
    if (!row) return null;
    return {
      id: Number(row.id),
      roleName: row.role_name,
      peerKey: row.peer_key,
      peerName: row.peer_name || '',
      mood: row.mood || '',
      entry: row.entry || '',
      source: row.source || 'chat_tag',
      createdAt: Number(row.created_at) || 0,
    };
  }

  function getRoleBond({ roleName = '', peerKey = '', scope = '', userId = '', ownerInterop = null } = {}) {
    if (isClosed()) return null;
    const rn = resolveEffectiveRoleName(roleName, scope);
    if (!rn) return null;
    const pk = resolveRoleBondPeerKey({ peerKey, scope, userId, ownerInterop });
    const row = db.prepareCached(`
      SELECT * FROM role_persona_bonds WHERE role_name = ? AND peer_key = ?
    `).get(rn, pk);
    return formatBondRow(row);
  }

  function listRoleBonds({ roleName = '', limit = 30 } = {}) {
    if (isClosed()) return [];
    const rn = cleanRoleKey(roleName);
    const lim = Math.min(100, Math.max(1, Number(limit) || 30));
    const rows = rn
      ? db.prepareCached(`
          SELECT * FROM role_persona_bonds WHERE role_name = ? ORDER BY updated_at DESC LIMIT ?
        `).all(rn, lim)
      : db.prepareCached(`
          SELECT * FROM role_persona_bonds ORDER BY updated_at DESC LIMIT ?
        `).all(lim);
    return rows.map(formatBondRow).filter(Boolean);
  }

  function upsertRoleBond({
    roleName = '',
    peerKey = '',
    scope = '',
    userId = '',
    ownerInterop = null,
    peerName = undefined,
    impression = undefined,
    sharedNickname = undefined,
    nowMs = Date.now(),
  } = {}) {
    if (isClosed()) return null;
    const rn = resolveEffectiveRoleName(roleName, scope);
    if (!rn) return null;
    const pk = resolveRoleBondPeerKey({ peerKey, scope, userId, ownerInterop });
    const ts = Number(nowMs) || Date.now();
    const prev = db.prepareCached(`
      SELECT * FROM role_persona_bonds WHERE role_name = ? AND peer_key = ?
    `).get(rn, pk);

    const nextPeerName = peerName !== undefined
      ? sanitizeDisplayName(peerName, 32)
      : (prev?.peer_name || (pk === 'owner' ? '主人' : ''));
    const cleanImp = impression !== undefined
      ? String(impression ?? '').replace(/\s+/g, ' ').trim().slice(0, 260)
      : (prev?.impression || '');
    if (cleanImp && SENSITIVE_RE.test(cleanImp)) {
      throw new Error('羁绊印象包含疑似敏感路径或凭据片段，已拒绝写入');
    }
    const cleanNick = sharedNickname !== undefined
      ? sanitizeDisplayName(sharedNickname, 32)
      : (prev?.shared_nickname || '');

    db.prepareCached(`
      INSERT INTO role_persona_bonds (
        role_name, peer_key, peer_name, impression, shared_nickname, turn_count, last_diary_turn, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(role_name, peer_key) DO UPDATE SET
        peer_name = excluded.peer_name,
        impression = excluded.impression,
        shared_nickname = excluded.shared_nickname,
        updated_at = excluded.updated_at
    `).run(
      rn,
      pk,
      nextPeerName,
      cleanImp,
      cleanNick,
      Number(prev?.turn_count) || 0,
      Number(prev?.last_diary_turn) || 0,
      ts,
    );

    return getRoleBond({ roleName: rn, peerKey: pk });
  }

  function noteRoleBondTurn({
    roleName = '',
    peerKey = '',
    scope = '',
    userId = '',
    ownerInterop = null,
    peerName = '',
    nowMs = Date.now(),
  } = {}) {
    if (isClosed()) return null;
    const rn = resolveEffectiveRoleName(roleName, scope);
    if (!rn) return null;
    const pk = resolveRoleBondPeerKey({ peerKey, scope, userId, ownerInterop });
    const ts = Number(nowMs) || Date.now();
    const cleanPeer = sanitizeDisplayName(peerName, 32) || (pk === 'owner' ? '主人' : '');

    db.prepareCached(`
      INSERT INTO role_persona_bonds (
        role_name, peer_key, peer_name, impression, shared_nickname, turn_count, last_diary_turn, updated_at
      ) VALUES (?, ?, ?, '', '', 1, 0, ?)
      ON CONFLICT(role_name, peer_key) DO UPDATE SET
        turn_count = role_persona_bonds.turn_count + 1,
        peer_name = CASE WHEN excluded.peer_name <> '' THEN excluded.peer_name ELSE role_persona_bonds.peer_name END,
        updated_at = excluded.updated_at
    `).run(rn, pk, cleanPeer, ts);

    return getRoleBond({ roleName: rn, peerKey: pk });
  }

  function addRoleDiaryEntry({
    roleName = '',
    peerKey = '',
    scope = '',
    userId = '',
    ownerInterop = null,
    peerName = '',
    mood = '',
    entry = '',
    source = 'chat_tag',
    resetTurnCounter = true,
    maxEntriesPerPair = 40,
    nowMs = Date.now(),
  } = {}) {
    if (isClosed()) return null;
    const rn = resolveEffectiveRoleName(roleName, scope);
    if (!rn) return null;
    const cleanEntry = String(entry ?? '').replace(/\s+/g, ' ').trim().slice(0, 280);
    if (!cleanEntry) return null;
    if (SENSITIVE_RE.test(cleanEntry)) {
      throw new Error('手账内容包含疑似敏感路径或凭据片段，已拒绝写入');
    }
    const pk = resolveRoleBondPeerKey({ peerKey, scope, userId, ownerInterop });
    const ts = Number(nowMs) || Date.now();
    const cleanPeer = sanitizeDisplayName(peerName, 32) || (pk === 'owner' ? '主人' : '');
    const cleanMood = String(mood ?? '').trim().slice(0, 24);
    const cleanSource = String(source || 'chat_tag').trim().slice(0, 24);

    // 若与最近一条完全一致，跳过重复落库但刷新 last_diary_turn
    const latest = db.prepareCached(`
      SELECT * FROM role_persona_diaries
      WHERE role_name = ? AND peer_key = ?
      ORDER BY created_at DESC, id DESC LIMIT 1
    `).get(rn, pk);

    let insertedId = latest?.id ? Number(latest.id) : 0;
    if (!latest || latest.entry !== cleanEntry) {
      const ins = db.prepareCached(`
        INSERT INTO role_persona_diaries (role_name, peer_key, peer_name, mood, entry, source, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(rn, pk, cleanPeer, cleanMood, cleanEntry, cleanSource, ts);
      insertedId = Number(ins.lastInsertRowid);

      const cap = Math.max(5, Math.min(200, Number(maxEntriesPerPair) || 40));
      db.prepareCached(`
        DELETE FROM role_persona_diaries
        WHERE role_name = ? AND peer_key = ?
          AND id NOT IN (
            SELECT id FROM role_persona_diaries
            WHERE role_name = ? AND peer_key = ?
            ORDER BY created_at DESC, id DESC LIMIT ?
          )
      `).run(rn, pk, rn, pk, cap);
    }

    if (resetTurnCounter) {
      db.prepareCached(`
        INSERT INTO role_persona_bonds (
          role_name, peer_key, peer_name, impression, shared_nickname, turn_count, last_diary_turn, updated_at
        ) VALUES (?, ?, ?, '', '', 0, 0, ?)
        ON CONFLICT(role_name, peer_key) DO UPDATE SET
          last_diary_turn = role_persona_bonds.turn_count,
          peer_name = CASE WHEN excluded.peer_name <> '' THEN excluded.peer_name ELSE role_persona_bonds.peer_name END,
          updated_at = excluded.updated_at
      `).run(rn, pk, cleanPeer, ts);
    }

    const saved = db.prepareCached(`SELECT * FROM role_persona_diaries WHERE id = ?`).get(insertedId);
    return formatDiaryRow(saved);
  }

  function listRoleDiaries({
    roleName = '',
    peerKey = '',
    scope = '',
    userId = '',
    ownerInterop = null,
    limit = 20,
  } = {}) {
    if (isClosed()) return [];
    const rn = cleanRoleKey(roleName);
    const lim = Math.min(100, Math.max(1, Number(limit) || 20));
    const hasPeerFilter = Boolean(peerKey || scope || userId);
    const pk = hasPeerFilter ? resolveRoleBondPeerKey({ peerKey, scope, userId, ownerInterop }) : '';

    let rows;
    if (rn && pk) {
      rows = db.prepareCached(`
        SELECT * FROM role_persona_diaries
        WHERE role_name = ? AND peer_key = ?
        ORDER BY created_at DESC, id DESC LIMIT ?
      `).all(rn, pk, lim);
    } else if (rn) {
      rows = db.prepareCached(`
        SELECT * FROM role_persona_diaries
        WHERE role_name = ?
        ORDER BY created_at DESC, id DESC LIMIT ?
      `).all(rn, lim);
    } else {
      rows = db.prepareCached(`
        SELECT * FROM role_persona_diaries
        ORDER BY created_at DESC, id DESC LIMIT ?
      `).all(lim);
    }
    return rows.map(formatDiaryRow).filter(Boolean);
  }

  function deleteRoleDiaryEntry(id, { roleName = '' } = {}) {
    if (isClosed()) return { deleted: false };
    const numId = Number(id);
    if (!Number.isInteger(numId) || numId <= 0) return { deleted: false };
    const rn = cleanRoleKey(roleName);
    const res = rn
      ? db.prepareCached(`DELETE FROM role_persona_diaries WHERE id = ? AND role_name = ?`).run(numId, rn)
      : db.prepareCached(`DELETE FROM role_persona_diaries WHERE id = ?`).run(numId);
    return { deleted: Number(res.changes) > 0 };
  }

  function applyRoleBondTagsForSession(scope, rawTextOrTags, {
    roleName = '',
    userId = '',
    peerName = '',
    ownerInterop = null,
    nowMs = Date.now(),
  } = {}) {
    if (isClosed()) return { applied: 0 };
    const tags = Array.isArray(rawTextOrTags) ? rawTextOrTags : extractRoleBondDiaryTags(rawTextOrTags);
    if (!tags.length) return { applied: 0 };
    const rn = resolveEffectiveRoleName(roleName, scope);
    if (!rn) return { applied: 0 };

    let applied = 0;
    for (const tag of tags) {
      if (!tag || !tag.text) continue;
      try {
        if (tag.kind === 'impression') {
          upsertRoleBond({ roleName: rn, scope, userId, ownerInterop, peerName: peerName || undefined, impression: tag.text, nowMs });
          applied += 1;
        } else if (tag.kind === 'nickname') {
          upsertRoleBond({ roleName: rn, scope, userId, ownerInterop, peerName: peerName || undefined, sharedNickname: tag.text, nowMs });
          applied += 1;
        } else {
          addRoleDiaryEntry({ roleName: rn, scope, userId, ownerInterop, peerName, entry: tag.text, source: 'chat_tag', nowMs });
          applied += 1;
        }
      } catch {}
    }
    return { applied, roleName: rn };
  }

  function buildRoleBondPromptLines({
    roleName = '',
    scope = '',
    userId = '',
    isPrivate = false,
    ownerInterop = null,
    diaryReminderEveryTurns = 10,
  } = {}) {
    if (isClosed()) return [];
    const rn = resolveEffectiveRoleName(roleName, scope);
    if (!rn) return [];
    // 群聊仅在明确锁定发言人 userId 时才查询该角色对该群友的专属印象；无明确对象时 0 字占用
    if (!isPrivate && !String(userId || '').trim()) return [];

    const pk = resolveRoleBondPeerKey({ scope, userId, ownerInterop });
    const bond = getRoleBond({ roleName: rn, peerKey: pk });
    const diaries = listRoleDiaries({ roleName: rn, peerKey: pk, limit: 2 });

    const out = [];
    if (bond?.sharedNickname || bond?.impression) {
      const nickPart = bond.sharedNickname ? `专属称呼「${bond.sharedNickname}」` : '';
      const impPart = bond.impression ? bond.impression.slice(0, 130) : '';
      out.push(`- [我(${rn})眼中的Ta] ${[nickPart, impPart].filter(Boolean).join(' · ')}`);
    }
    if (diaries.length > 0) {
      const snippets = diaries.map((d) => d.entry.slice(0, 90)).join(' / ');
      out.push(`- [我(${rn})的专属手账] ${snippets}`);
    }

    const every = Math.max(4, Number(diaryReminderEveryTurns) || 10);
    const turnsSinceDiary = bond ? Math.max(0, bond.turnCount - bond.lastDiaryTurn) : 0;
    if (isPrivate && turnsSinceDiary >= every) {
      out.push(`- [手账小提醒] 你以「${rn}」身份已与对方新聊了 ${turnsSinceDiary} 轮；若本轮有值得记下的小默契，可在回复最末尾附隐藏标签 [手账: 第一人称一句话日记] 或 [羁绊印象: 我眼中的Ta]（发送前自动剥离存入猫的记忆）`);
    }
    return out;
  }

  return {
    resolveRoleBondPeerKey,
    getRoleBond,
    listRoleBonds,
    upsertRoleBond,
    noteRoleBondTurn,
    addRoleDiaryEntry,
    listRoleDiaries,
    deleteRoleDiaryEntry,
    applyRoleBondTagsForSession,
    buildRoleBondPromptLines,
  };
}
