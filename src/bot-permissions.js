/**
 * 三维细粒度 QQ 动作权限矩阵 (src/bot-permissions.js)
 *
 * 控制维度：
 * 1. 全局总开关（global）
 * 2. 触发者身份分级（roles: owner / member / autonomous）
 * 3. 单群独立覆写（groups[groupId]）
 * 解析优先级：单群覆写 > 身份级开关 > 全局开关（未配置项默认放行，高危如 atAll 默认关闭）。
 *
 * 内置硬护栏：单轮发图上限（maxImagesPerTurn）、单条 @ 上限（maxAtsPerMessage）、戳一戳冷却（pokeCooldownSec）。
 */
import fs from 'node:fs';
import path from 'node:path';

export const PERMISSION_ACTIONS = Object.freeze([
  'sendText',
  'atMention',
  'atAll',
  'sendSticker',
  'sendImage',
  'sendPoke',
  'emojiLike',
  'deleteMsg',
  'sendForward',
  'webSearch',
  'sendVoice',
  'shareMusic',
  'collectSticker',
  'fetchExternalMedia',
  'readBilibili',
  'trpgRoll',
  'manageReminders',
  'kickMember',
  'muteMember',
  'setGroupCard',
  'approveGroupJoin',
  'approveFriendAdd',
  'postQzone',
]);

export const HIGH_RISK_PERMISSION_ACTIONS = Object.freeze([
  'atAll',
  'kickMember',
  'muteMember',
  'setGroupCard',
  'approveGroupJoin',
  'approveFriendAdd',
  'postQzone',
]);

export const PERMISSION_ACTION_LABELS = Object.freeze({
  sendText: '发送文本消息',
  atMention: '@ 提及群友',
  atAll: '@ 全体成员（高危）',
  sendSticker: '发送收藏表情',
  sendImage: '发送 / 生成图片',
  sendPoke: '发送 QQ 拍一拍',
  emojiLike: '消息贴表情回应',
  deleteMsg: '撤回自发消息',
  sendForward: '打包合并转发',
  webSearch: '只读联网搜索',
  sendVoice: '发送 TTS / 语音条',
  shareMusic: '点歌 / 分享音乐卡片',
  collectSticker: '偷图收藏群表情',
  fetchExternalMedia: '抓取群外链媒体（防 SSRF）',
  readBilibili: '解析 B 站视频 / 分镜',
  trpgRoll: 'TRPG 跑团投骰',
  manageReminders: '创建 / 管理持久化提醒',
  kickMember: '踢出群成员（高危禁闭）',
  muteMember: '禁言群成员（高危管理）',
  setGroupCard: '修改群名片 / 头衔（高危管理）',
  approveGroupJoin: '自动审批入群请求（高危管理）',
  approveFriendAdd: '自动审批好友申请（高危管理）',
  postQzone: '发布 / 互动 QQ 空间说说（高危外发）',
});

function deepFreeze(obj) {
  if (!obj || typeof obj !== 'object' || Object.isFrozen(obj)) return obj;
  for (const val of Object.values(obj)) {
    if (val && typeof val === 'object') deepFreeze(val);
  }
  return Object.freeze(obj);
}

const DEFAULT_HIGH_RISK_FALSE = Object.freeze({
  atAll: false,
  kickMember: false,
  muteMember: false,
  setGroupCard: false,
  approveGroupJoin: false,
  approveFriendAdd: false,
  postQzone: false,
});

export const DEFAULT_BOT_PERMISSIONS = deepFreeze({
  global: {
    sendText: true,
    atMention: true,
    atAll: false,
    sendSticker: true,
    sendImage: true,
    sendPoke: true,
    emojiLike: true,
    deleteMsg: true,
    sendForward: true,
    webSearch: true,
    sendVoice: true,
    shareMusic: true,
    collectSticker: true,
    fetchExternalMedia: true,
    readBilibili: true,
    trpgRoll: true,
    manageReminders: true,
    kickMember: false,
    muteMember: false,
    setGroupCard: false,
    approveGroupJoin: false,
    approveFriendAdd: false,
    postQzone: false,
  },
  roles: {
    owner: { ...DEFAULT_HIGH_RISK_FALSE, postQzone: true },
    member: { ...DEFAULT_HIGH_RISK_FALSE },
    autonomous: { ...DEFAULT_HIGH_RISK_FALSE },
  },
  groups: {}, // groupId -> { ...actionBools }
  limits: {
    maxImagesPerTurn: 2,
    maxAtsPerMessage: 3,
    pokeCooldownSec: 60,
  },
});

function pickActionMap(raw, fallback = {}) {
  const out = {};
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  for (const act of PERMISSION_ACTIONS) {
    if (typeof src[act] === 'boolean') out[act] = src[act];
    else if (typeof fallback[act] === 'boolean') out[act] = fallback[act];
  }
  return out;
}

export function normalizeBotPermissions(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const clamp = (v, def, min, max) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : def;
  };
  const globalMap = pickActionMap(src.global, DEFAULT_BOT_PERMISSIONS.global);
  const rawRoles = src.roles && typeof src.roles === 'object' ? src.roles : {};
  const roles = {
    owner: pickActionMap(rawRoles.owner, DEFAULT_BOT_PERMISSIONS.roles.owner),
    member: pickActionMap(rawRoles.member, DEFAULT_BOT_PERMISSIONS.roles.member),
    autonomous: pickActionMap(rawRoles.autonomous, DEFAULT_BOT_PERMISSIONS.roles.autonomous),
  };
  const groups = {};
  const rawGroups = src.groups && typeof src.groups === 'object' && !Array.isArray(src.groups) ? src.groups : {};
  for (const [gid, gVal] of Object.entries(rawGroups)) {
    const rawStr = String(gid || '').trim();
    const platM = /^(qq|wechat):(?:group:)?(\d+)$/i.exec(rawStr);
    const cleanGid = platM
      ? `${platM[1].toLowerCase()}:${platM[2]}`
      : rawStr.replace(/\D/g, '');
    if (!cleanGid) continue;
    const picked = pickActionMap(gVal, {});
    if (Object.keys(picked).length > 0) groups[cleanGid] = picked;
  }
  const rawLim = src.limits && typeof src.limits === 'object' ? src.limits : {};
  return deepFreeze({
    global: globalMap,
    roles,
    groups,
    limits: {
      maxImagesPerTurn: clamp(rawLim.maxImagesPerTurn, DEFAULT_BOT_PERMISSIONS.limits.maxImagesPerTurn, 0, 20),
      maxAtsPerMessage: clamp(rawLim.maxAtsPerMessage, DEFAULT_BOT_PERMISSIONS.limits.maxAtsPerMessage, 0, 20),
      pokeCooldownSec: clamp(rawLim.pokeCooldownSec, DEFAULT_BOT_PERMISSIONS.limits.pokeCooldownSec, 0, 3600),
    },
  });
}

export function createBotPermissionsManager({ stateDir = '', atomicWriteJson = null } = {}) {
  const filePath = stateDir ? path.join(stateDir, 'bot-permissions.json') : '';
  let config = normalizeBotPermissions({});
  const lastPokeByGroup = new Map(); // scopeKey -> ts
  const imageCountBySession = new Map(); // sessionKey -> number
  const turnEpochBySession = new Map(); // sessionKey -> monotonic turn epoch

  function load() {
    if (!filePath || !fs.existsSync(filePath)) return;
    try {
      let raw = fs.readFileSync(filePath, 'utf8');
      if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
      config = normalizeBotPermissions(JSON.parse(raw));
    } catch {}
  }

  function save() {
    if (!filePath) return;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      if (typeof atomicWriteJson === 'function') {
        atomicWriteJson(filePath, config);
      } else {
        fs.writeFileSync(filePath, JSON.stringify(config, null, 2), 'utf8');
      }
    } catch {}
  }

  load();

  function getConfig() {
    return deepFreeze(JSON.parse(JSON.stringify(config)));
  }

  function updateConfig(patch = {}) {
    const src = patch && typeof patch === 'object' ? patch : {};
    config = normalizeBotPermissions({
      global: { ...config.global, ...(src.global || {}) },
      roles: {
        owner: { ...config.roles.owner, ...(src.roles?.owner || {}) },
        member: { ...config.roles.member, ...(src.roles?.member || {}) },
        autonomous: { ...config.roles.autonomous, ...(src.roles?.autonomous || {}) },
      },
      groups: src.replaceGroups ? (src.groups || {}) : { ...config.groups, ...(src.groups || {}) },
      limits: { ...config.limits, ...(src.limits || {}) },
    });
    save();
    return getConfig();
  }

  function resolveActionAllowed(action, actorRole = 'autonomous', groupId = '', platform = '') {
    const cleanPlat = String(platform || '').trim().toLowerCase();
    const gid = String(groupId || '').replace(/\D/g, '');
    const platGid = cleanPlat && gid ? `${cleanPlat}:${gid}` : '';
    if (platGid && config.groups[platGid] && typeof config.groups[platGid][action] === 'boolean') {
      return { allowed: config.groups[platGid][action], source: `group:${platGid}` };
    }
    if (gid && config.groups[gid] && typeof config.groups[gid][action] === 'boolean') {
      return { allowed: config.groups[gid][action], source: `group:${gid}` };
    }
    const roleKey = ['owner', 'member', 'autonomous'].includes(actorRole) ? actorRole : 'autonomous';
    if (config.roles[roleKey] && typeof config.roles[roleKey][action] === 'boolean') {
      return { allowed: config.roles[roleKey][action], source: `role:${roleKey}` };
    }
    const gVal = typeof config.global[action] === 'boolean' ? config.global[action] : true;
    return { allowed: gVal, source: 'global' };
  }

  function canonicalScopeKey(sessionKey = '', groupId = '') {
    const raw = String(sessionKey || '').trim();
    const m = /^(?:(qq|wechat):)?(group|private):0*(\d{1,20})$/i.exec(raw);
    if (m) {
      const idNum = Number(m[3]);
      if (Number.isSafeInteger(idNum) && idNum > 0) {
        const prefix = m[1] ? `${m[1].toLowerCase()}:` : '';
        return `${prefix}${m[2].toLowerCase()}:${idNum}`;
      }
    }
    if (raw) return raw;
    const gid = String(groupId || '').replace(/\D/g, '').replace(/^0+(?=\d)/, '');
    return gid ? `group:${gid}` : 'global';
  }

  function resetTurnCounters(sessionKey) {
    if (sessionKey) {
      const k = canonicalScopeKey(sessionKey);
      imageCountBySession.delete(k);
      turnEpochBySession.set(k, (turnEpochBySession.get(k) || 0) + 1);
    } else {
      imageCountBySession.clear();
      for (const k of turnEpochBySession.keys()) {
        turnEpochBySession.set(k, (turnEpochBySession.get(k) || 0) + 1);
      }
    }
  }

  function evaluate({
    action,
    actorRole = 'autonomous',
    groupId = '',
    atCount = 0,
    sessionKey = '',
    commit = false,
    nowMs = Date.now(),
  } = {}) {
    if (!PERMISSION_ACTIONS.includes(action)) {
      return { allowed: true, source: 'unknown_action' };
    }
    const platMatch = /^(qq|wechat):/i.exec(String(sessionKey || '').trim());
    const base = resolveActionAllowed(action, actorRole, groupId, platMatch ? platMatch[1].toLowerCase() : '');
    if (!base.allowed) {
      return {
        allowed: false,
        source: base.source,
        reason: `权限矩阵已禁用动作 "${PERMISSION_ACTION_LABELS[action] || action}"（规则来源：${base.source}）`,
      };
    }

    if (action === 'atMention' && config.limits.maxAtsPerMessage >= 0 && Number(atCount) > config.limits.maxAtsPerMessage) {
      return {
        allowed: false,
        source: 'limit:maxAtsPerMessage',
        reason: `单条 @ 人数超过权限上限（${atCount} > ${config.limits.maxAtsPerMessage}）`,
      };
    }

    const scopeKey = canonicalScopeKey(sessionKey, groupId);

    if (action === 'sendPoke' && config.limits.pokeCooldownSec > 0) {
      const lastTs = lastPokeByGroup.get(scopeKey) || 0;
      const elapsedSec = (nowMs - lastTs) / 1000;
      if (lastTs > 0 && elapsedSec < config.limits.pokeCooldownSec) {
        const waitSec = Math.ceil(config.limits.pokeCooldownSec - elapsedSec);
        return {
          allowed: false,
          source: 'limit:pokeCooldown',
          reason: `拍一拍冷却中，请 ${waitSec} 秒后再戳`,
        };
      }
      if (commit) lastPokeByGroup.set(scopeKey, nowMs);
    }

    if (action === 'sendImage' && config.limits.maxImagesPerTurn >= 0) {
      const used = imageCountBySession.get(scopeKey) || 0;
      if (used >= config.limits.maxImagesPerTurn) {
        return {
          allowed: false,
          source: 'limit:maxImagesPerTurn',
          reason: `本轮发图已达权限上限（${used}/${config.limits.maxImagesPerTurn}）`,
        };
      }
      if (commit) {
        imageCountBySession.set(scopeKey, used + 1);
        const turnEpoch = turnEpochBySession.get(scopeKey) || 0;
        return {
          allowed: true,
          source: base.source,
          reservation: { scopeKey, turnEpoch, released: false },
        };
      }
    }

    return { allowed: true, source: base.source };
  }

  function releaseImageQuota({ groupId = '', sessionKey = '', reservation = null } = {}) {
    if (reservation && typeof reservation === 'object') {
      if (reservation.released) return imageCountBySession.get(reservation.scopeKey) || 0;
      const curEpoch = turnEpochBySession.get(reservation.scopeKey) || 0;
      if (reservation.turnEpoch !== curEpoch) return imageCountBySession.get(reservation.scopeKey) || 0;
      reservation.released = true;
      const used = imageCountBySession.get(reservation.scopeKey) || 0;
      const next = Math.max(0, used - 1);
      if (next <= 0) imageCountBySession.delete(reservation.scopeKey);
      else imageCountBySession.set(reservation.scopeKey, next);
      return next;
    }
    const scopeKey = canonicalScopeKey(sessionKey, groupId);
    const used = imageCountBySession.get(scopeKey) || 0;
    const next = Math.max(0, used - 1);
    if (next <= 0) {
      imageCountBySession.delete(scopeKey);
    } else {
      imageCountBySession.set(scopeKey, next);
    }
    return next;
  }

  return {
    getConfig,
    updateConfig,
    evaluate,
    releaseImageQuota,
    resetTurnCounters,
    resolveActionAllowed,
  };
}
