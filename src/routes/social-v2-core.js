/**
 * 二代自主社交核心配置、读写、主动唤醒与文字/表情交互 HTTP 路由模块 (src/routes/social-v2-core.js)
 */
import path from 'node:path';
import { normalizeAffectionConfig } from '../affection-system.js';
import { normalizeTrpgConfig } from '../trpg-dice.js';
import { normalizeFactCheckConfig } from '../fact-check.js';
import { normalizeMaxConcurrentTurns } from '../agy-client.js';
import { resolveCodexBinary } from '../codex-imagegen.js';
import {
  DEFAULT_SMART_CHIME_CONFIG,
  normalizeGroupWelcomeConfig,
  normalizeLongForwardConfig,
  normalizeRepeatChainConfig,
  normalizeSmartChimeConfig,
  pickContextualAutoSticker,
  shouldConvertReplyToAutoVoice,
} from '../group-enhancements.js';
import { truncateText } from '../md-to-plain.js';
import { maskTtsConfig, normalizeTtsConfig } from '../tts-engine.js';
import { SENSITIVE_RE } from '../sensitive.js';
import { evaluateReplyGuard, evaluateScopedMcpAccess } from '../v2-hybrid-speedup.js';
import { buildSlangContext } from '../slang-learner.js';
import {
  buildStickerContext,
  buildStickerStrategyHint,
  evaluateStickerTurnGate,
  filterStickerEntries,
  normalizeDisabledPacks,
  normalizeStickerSendProbability,
} from '../sticker-lib.js';
import {
  DEFAULT_KAOMOJI_CONFIG,
  normalizeKaomojiConfig,
  evaluateKaomojiTurnGate,
  buildKaomojiPromptLine,
  pickKaomojiSample,
  replaceKaomojiPlaceholders,
  stripKaomojiPlaceholders,
  stripKaomojiFromText,
} from '../kaomoji-lib.js';
import {
  parsePlatformKey,
  isPrivateSessionKey,
  validateRouteSessionTarget,
} from '../platform-key.js';
import {
  DEFAULT_OWNER_PROACTIVE_SCHEDULE,
  normalizeOwnerProactiveSchedule,
  stripHiddenProactiveTags,
} from '../owner-proactive.js';
import {
  DEFAULT_MUSIC_CONFIG,
  normalizeMusicConfig,
} from '../music-client.js';
import { normalizeIdentityLinks } from '../identity-links.js';
import { executeOneBotPoke, resolveGroupPokeTargetUid } from '../onebot-client.js';

const VALID_SOCIAL_V2_PRESETS = new Set(['eco', 'balanced', 'lively', 'full', 'custom']);
const MAX_CUSTOM_PRESETS = 12;

function isValidSocialV2ActivePreset(val) {
  const s = String(val || '').trim();
  return VALID_SOCIAL_V2_PRESETS.has(s) || /^custom:[a-zA-Z0-9_-]{1,40}$/.test(s);
}

/**
 * 创建二代自主社交核心配置、读写、唤醒控制与交互路由处理器。
 * @param {object} ctx - 共享桥接上下文
 */
export function createSocialV2CoreRoutes(ctx) {
  function canonicalSessionKey(key) {
    const s = String(key ?? '').trim();
    if (!s) return null;
    if (typeof ctx.canonicalV2Key === 'function') return ctx.canonicalV2Key(s);
    const parsed = parsePlatformKey(s);
    return parsed ? parsed.key : null;
  }

  function normalizeSessionHintOverridesMap(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
      const ck = canonicalSessionKey(k);
      if (!ck || !v || typeof v !== 'object' || Array.isArray(v)) continue;
      const entry = {};
      if (typeof v.participationHintEnabled === 'boolean') entry.participationHintEnabled = v.participationHintEnabled;
      if (typeof v.proactiveHintEnabled === 'boolean') entry.proactiveHintEnabled = v.proactiveHintEnabled;
      if (Object.keys(entry).length) out[ck] = entry;
    }
    return out;
  }

  const VALID_SESSION_WAKE_PRESETS = new Set(['at_only', 'eco', 'balanced', 'lively']);
  function normalizeSessionWakeOverridesMap(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
      const ck = canonicalSessionKey(k);
      if (!ck) continue;
      const preset = typeof v === 'string'
        ? v.trim()
        : (v && typeof v === 'object' ? String(v.preset || '').trim() : '');
      if (VALID_SESSION_WAKE_PRESETS.has(preset)) {
        out[ck] = { preset };
      }
    }
    return out;
  }

  function parseTriStateHintValue(raw) {
    if (raw === undefined) return { provided: false, value: undefined };
    if (raw === null || raw === '' || raw === 'inherit') return { provided: true, value: null };
    if (typeof raw === 'boolean') return { provided: true, value: raw };
    if (raw === 'on' || raw === 'true') return { provided: true, value: true };
    if (raw === 'off' || raw === 'false') return { provided: true, value: false };
    return { provided: true, invalid: true };
  }

  function resolveEffectiveSessionHints(key) {
    if (typeof ctx.resolveSessionPromptHintsV2 === 'function') {
      return ctx.resolveSessionPromptHintsV2(key);
    }
    const ck = canonicalSessionKey(key) || String(key ?? '').trim();
    const wakeCfg = ctx.cfg?.socialV2?.wake ?? {};
    const globalParticipation = wakeCfg.participationHintEnabled !== false;
    const globalProactive = wakeCfg.proactiveHintEnabled !== false;
    const ovMap = normalizeSessionHintOverridesMap(wakeCfg.sessionHintOverrides);
    const ov = ck && ovMap[ck] ? ovMap[ck] : null;
    return {
      participationHintEnabled: typeof ov?.participationHintEnabled === 'boolean' ? ov.participationHintEnabled : globalParticipation,
      proactiveHintEnabled: typeof ov?.proactiveHintEnabled === 'boolean' ? ov.proactiveHintEnabled : globalProactive,
      override: ov,
      global: {
        participationHintEnabled: globalParticipation,
        proactiveHintEnabled: globalProactive,
      },
    };
  }

  const CUSTOM_PRESET_V2_KEYS = [
    'enabled',
    'provideRecommendations',
    'autoReplyCheckMs',
    'tools',
    'wake',
    'send',
    'wait',
    'proactive',
    'sticker',
    'kaomoji',
    'feedback',
    'context',
    'smartChime',
    'repeatChain',
    'longForward',
    'groupWelcome',
    'silenceJudge',
  ];

  function clonePlainJson(val) {
    return val === undefined ? undefined : JSON.parse(JSON.stringify(val));
  }

  const SOCIAL_V2_SUB_OBJECTS = [
    'tools',
    'wake',
    'send',
    'wait',
    'proactive',
    'sticker',
    'kaomoji',
    'feedback',
    'context',
    'voice',
    'repeatChain',
    'longForward',
    'groupWelcome',
    'silenceJudge',
    'affection',
    'trpg',
    'factCheck',
    'smartChime',
  ];

  function isPlainObj(x) {
    return Boolean(x && typeof x === 'object' && !Array.isArray(x));
  }

  function mergeBaseSocialV2(runtimeV2, fileV2) {
    const rt = isPlainObj(runtimeV2) ? runtimeV2 : {};
    const fv = isPlainObj(fileV2) ? fileV2 : {};
    const out = { ...rt, ...fv };
    for (const sub of SOCIAL_V2_SUB_OBJECTS) {
      if (isPlainObj(rt[sub]) || isPlainObj(fv[sub])) {
        out[sub] = { ...(isPlainObj(rt[sub]) ? rt[sub] : {}), ...(isPlainObj(fv[sub]) ? fv[sub] : {}) };
      }
    }
    if (isPlainObj(rt.sticker?.collect) || isPlainObj(fv.sticker?.collect)) {
      out.sticker = {
        ...(isPlainObj(out.sticker) ? out.sticker : {}),
        collect: { ...(isPlainObj(rt.sticker?.collect) ? rt.sticker.collect : {}), ...(isPlainObj(fv.sticker?.collect) ? fv.sticker.collect : {}) },
      };
    }
    if (isPlainObj(rt.voice?.tts) || isPlainObj(fv.voice?.tts)) {
      out.voice = {
        ...(isPlainObj(out.voice) ? out.voice : {}),
        tts: { ...(isPlainObj(rt.voice?.tts) ? rt.voice.tts : {}), ...(isPlainObj(fv.voice?.tts) ? fv.voice.tts : {}) },
      };
    }
    return out;
  }

  function buildCustomPresetSnapshot(file) {
    const srcV2 = mergeBaseSocialV2(ctx.cfg?.socialV2, file?.socialV2);
    const v2Snap = {};
    for (const k of CUSTOM_PRESET_V2_KEYS) {
      if (srcV2[k] !== undefined) v2Snap[k] = clonePlainJson(srcV2[k]);
    }
    if (v2Snap.kaomoji !== undefined) {
      v2Snap.kaomoji = normalizeKaomojiConfig(v2Snap.kaomoji, DEFAULT_KAOMOJI_CONFIG);
    }
    if (v2Snap.smartChime !== undefined) {
      v2Snap.smartChime = normalizeSmartChimeConfig(v2Snap.smartChime, DEFAULT_SMART_CHIME_CONFIG);
    }
    if (v2Snap.repeatChain !== undefined) {
      v2Snap.repeatChain = normalizeRepeatChainConfig(v2Snap.repeatChain);
    }
    if (v2Snap.longForward !== undefined) {
      v2Snap.longForward = normalizeLongForwardConfig(v2Snap.longForward);
    }
    if (v2Snap.groupWelcome !== undefined) {
      v2Snap.groupWelcome = normalizeGroupWelcomeConfig(v2Snap.groupWelcome);
    }
    if (isPlainObj(v2Snap.silenceJudge)) {
      v2Snap.silenceJudge = {
        ...(v2Snap.silenceJudge.mode !== undefined ? { mode: String(v2Snap.silenceJudge.mode) } : {}),
        ...(Number.isFinite(Number(v2Snap.silenceJudge.threshold)) ? { threshold: Number(v2Snap.silenceJudge.threshold) } : {}),
      };
    }
    if (isPlainObj(v2Snap.wake)) {
      delete v2Snap.wake.sessionHintOverrides;
      delete v2Snap.wake.sessionWakeOverrides;
    }
    const srcSlang = (ctx.cfg?.slang && typeof ctx.cfg.slang === 'object')
      ? ctx.cfg.slang
      : ((file?.slang && typeof file.slang === 'object') ? file.slang : {});
    return {
      savedAt: Date.now(),
      socialV2: v2Snap,
      slang: {
        enabled: srcSlang.enabled === true,
        autoExtract: srcSlang.autoExtract === true,
        autoResearch: srcSlang.autoResearch === true,
      },
      maxConcurrentTurns: normalizeMaxConcurrentTurns(ctx.cfg?.agy?.maxConcurrentTurns ?? file?.agy?.maxConcurrentTurns, 2),
    };
  }

  function sanitizeCustomPresetId(raw) {
    return String(raw || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
  }

  function sanitizeCustomPresetName(raw, fallback = '自定义预设') {
    const cleaned = String(raw ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 32);
    return cleaned || fallback;
  }

  function stripNestedPresetFieldsFromSnapshot(snap) {
    if (!snap || typeof snap !== 'object') return null;
    const out = clonePlainJson(snap);
    if (isPlainObj(out.socialV2)) {
      delete out.socialV2.customPreset;
      delete out.socialV2.customPresets;
      delete out.socialV2.activePreset;
    }
    return out;
  }

  function resolveNormalizedCustomPresets(primaryV2, fallbackV2) {
    const rawList = Array.isArray(primaryV2?.customPresets)
      ? primaryV2.customPresets
      : (Array.isArray(fallbackV2?.customPresets) ? fallbackV2.customPresets : null);
    const out = [];
    const seen = new Set();
    if (Array.isArray(rawList) && rawList.length > 0) {
      for (let i = 0; i < rawList.length; i += 1) {
        if (out.length >= MAX_CUSTOM_PRESETS) break;
        const item = rawList[i];
        if (!item || typeof item !== 'object' || !isPlainObj(item.socialV2)) continue;
        const clean = stripNestedPresetFieldsFromSnapshot(item);
        let id = sanitizeCustomPresetId(clean.id) || `preset_${i + 1}`;
        if (seen.has(id)) id = `${id}_${i + 1}`.slice(0, 40);
        seen.add(id);
        clean.id = id;
        clean.name = sanitizeCustomPresetName(clean.name, id === 'default' ? '自定义' : `预设 ${out.length + 1}`);
        out.push(clean);
      }
      if (out.length > 0) return out;
    }
    const legacy = primaryV2?.customPreset !== undefined
      ? primaryV2.customPreset
      : fallbackV2?.customPreset;
    if (legacy && typeof legacy === 'object' && isPlainObj(legacy.socialV2)) {
      const clean = stripNestedPresetFieldsFromSnapshot(legacy);
      clean.id = sanitizeCustomPresetId(clean.id) || 'default';
      clean.name = sanitizeCustomPresetName(clean.name, '自定义');
      return [clean];
    }
    return [];
  }

  function syncRuntimeWakeAndProactiveV2({ forceSync = false, resetAdminOverrides = false, wakeDefaultChanged = false, mergedProactive = null } = {}) {
    let forceSyncedCount = 0;
    const convs = ctx.socialV2?.conversations;
    if (!convs || typeof convs.values !== 'function') return 0;
    if (forceSync) {
      for (const st of convs.values()) {
        if (!st || !st.wakeConfig) continue;
        if (!resetAdminOverrides && st.wakeConfig.confirmedBy === 'set_wake_config_admin') {
          continue;
        }
        if (resetAdminOverrides && Object.prototype.hasOwnProperty.call(st.wakeConfig, 'maxWakePerHour')) {
          delete st.wakeConfig.maxWakePerHour;
        }
        st.wakeConfig.confirmedBy = 'default';
        forceSyncedCount += 1;
      }
      ctx.refreshAllDefaultWakeConfigsV2?.();
    } else if (wakeDefaultChanged) {
      ctx.refreshAllDefaultWakeConfigsV2?.();
    }
    for (const k of convs.keys()) {
      if (isPrivateSessionKey(k)) {
        ctx.cancelProactiveCheckV2?.(k);
      } else if (mergedProactive?.enabled === false) {
        ctx.cancelProactiveCheckV2?.(k);
      }
    }
    if (ctx.currentMode === 'reserved2') {
      ctx.syncProactiveTimersV2?.();
    }
    return forceSyncedCount;
  }

  function parseOptionalFiniteNumber(raw) {
    if (raw === undefined || raw === null || raw === '') return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  }

  function resolveAffectionTargetFromSession(st, key, {
    target = '',
    replyToMessageId = null,
    quotedInfo = null,
    atUserId = null,
    visibleThroughSeq = null,
    prevReadThroughSeq = null,
    reasonText = '',
    outgoingText = '',
  } = {}) {
    const parsedKey = parsePlatformKey(key);
    if (parsedKey?.kind === 'private') {
      return { groupId: 'private', userId: parsedKey.id, nickname: '' };
    }
    const gid = parsedKey?.kind === 'group' ? parsedKey.id : '';
    const rawTarget = String(target || '').trim();
    const recent = Array.isArray(st?.recentMessages) ? st.recentMessages : [];
    const allIncoming = recent.filter((m) => m && !m.isSelf);

    let maxVisibleSeq = (Number.isSafeInteger(visibleThroughSeq) && visibleThroughSeq > 0)
      ? visibleThroughSeq
      : 0;
    if (!maxVisibleSeq && typeof ctx.readThroughSeqV2 === 'function') {
      const rts = ctx.readThroughSeqV2(st);
      if (Number.isSafeInteger(rts) && rts > 0) maxVisibleSeq = rts;
    }
    // 严格排除模型在读取快照后、思考回复期间才新插进来的未见消息（seq > maxVisibleSeq），防止快嘴群友或群内其他 Bot 截胡好感。
    const visibleIncoming = maxVisibleSeq > 0
      ? allIncoming.filter((m) => !(Number.isSafeInteger(m.seq) && m.seq > maxVisibleSeq))
      : allIncoming;

    const curPlat = parsedKey?.platform || 'qq';
    const ownerUidStr = curPlat === 'wechat'
      ? (typeof ctx.resolveOwnerWechatUid === 'function' ? String(ctx.resolveOwnerWechatUid() || '').trim() : '')
      : ((ctx.cfg?.ownerQQ != null && String(ctx.cfg.ownerQQ).trim() !== '') ? String(ctx.cfg.ownerQQ).trim() : '');
    const speakerKeyOf = (m) => {
      const uid = m?.userId != null ? String(m.userId).trim() : '';
      const nick = String(m?.sender || '').trim();
      return uid ? `uid:${uid}` : (nick ? `nick:${nick}` : '');
    };
    const collectUniqueSpeakers = (msgs) => {
      const map = new Map();
      for (let i = msgs.length - 1; i >= 0; i -= 1) {
        const m = msgs[i];
        if (!m || m.isSelf) continue;
        const sk = speakerKeyOf(m);
        if (!sk) continue;
        const uid = m.userId != null ? String(m.userId).trim() : '';
        const nick = String(m.sender || '').trim();
        const isOwner = Boolean(m.isOwner || (ownerUidStr && uid === ownerUidStr) || (typeof ctx.isOwnerUser === 'function' && ctx.isOwnerUser(uid, curPlat)));
        if (!map.has(sk)) {
          map.set(sk, { key: sk, userId: uid, nickname: nick, isOwner });
        } else {
          const cur = map.get(sk);
          if (!cur.nickname && nick) cur.nickname = nick;
          if (isOwner) cur.isOwner = true;
        }
      }
      return [...map.values()];
    };

    // 1. 显式传入 target / affectionTarget（支持 QQ 号、管理员尊称、精确/忽略大小写/唯一子串昵称匹配）
    if (rawTarget) {
      const cleanTarget = rawTarget.replace(/^@+/, '').trim();
      if (/^\d{5,20}$/.test(cleanTarget)) {
        const hit = [...allIncoming].reverse().find((m) => String(m.userId || '').trim() === cleanTarget);
        return { groupId: gid, userId: cleanTarget, nickname: hit ? String(hit.sender || '').trim() : '' };
      }
      if (/^(?:主人|老大|管理员)$/.test(cleanTarget) && ownerUidStr) {
        const literalOther = visibleIncoming.some((m) => String(m.sender || '').trim() === cleanTarget && String(m.userId || '').trim() !== ownerUidStr);
        if (!literalOther) {
          const ownerHit = [...allIncoming].reverse().find((m) => m.isOwner || String(m.userId || '').trim() === ownerUidStr);
          return { groupId: gid, userId: ownerUidStr, nickname: ownerHit ? String(ownerHit.sender || '').trim() : '' };
        }
      }
      for (const pool of [visibleIncoming, allIncoming]) {
        for (let i = pool.length - 1; i >= 0; i -= 1) {
          const m = pool[i];
          const nick = String(m.sender || '').trim();
          if (nick && nick === cleanTarget) {
            return { groupId: gid, userId: m.userId != null ? String(m.userId) : '', nickname: nick };
          }
        }
        const lowTarget = cleanTarget.toLowerCase();
        for (let i = pool.length - 1; i >= 0; i -= 1) {
          const m = pool[i];
          const nick = String(m.sender || '').trim();
          if (nick && nick.toLowerCase() === lowTarget) {
            return { groupId: gid, userId: m.userId != null ? String(m.userId) : '', nickname: nick };
          }
        }
      }
      if (cleanTarget.length >= 2) {
        const lowTarget = cleanTarget.toLowerCase();
        const subMatches = collectUniqueSpeakers(visibleIncoming).filter((sp) => {
          const lowNick = sp.nickname.toLowerCase();
          return lowNick && (lowNick.includes(lowTarget) || (lowNick.length >= 2 && lowTarget.includes(lowNick)));
        });
        if (subMatches.length === 1) {
          return { groupId: gid, userId: subMatches[0].userId, nickname: subMatches[0].nickname };
        }
      }
      return { groupId: gid, userId: '', nickname: cleanTarget };
    }

    // 2. 显式传入 atUserId 或 replyToMessageId 引用
    if (atUserId != null && /^\d{5,20}$/.test(String(atUserId).trim())) {
      const cleanAt = String(atUserId).trim();
      const hit = [...allIncoming].reverse().find((m) => String(m.userId || '').trim() === cleanAt);
      return { groupId: gid, userId: cleanAt, nickname: hit ? String(hit.sender || '').trim() : '' };
    }
    if (replyToMessageId != null && String(replyToMessageId).trim() !== '') {
      const repStr = String(replyToMessageId).trim();
      const hit = [...allIncoming].reverse().find((m) => String(m.messageId) === repStr || String(m.seq) === repStr);
      if (hit) {
        return { groupId: gid, userId: hit.userId != null ? String(hit.userId) : '', nickname: String(hit.sender || '') };
      }
      const qUid = quotedInfo?.userId ?? quotedInfo?.senderId;
      if ((qUid != null && String(qUid).trim() !== '') || quotedInfo?.sender) {
        return {
          groupId: gid,
          userId: qUid != null ? String(qUid).trim() : '',
          nickname: String(quotedInfo?.sender || '').trim(),
        };
      }
    }

    const visibleSpeakers = collectUniqueSpeakers(visibleIncoming);
    if (!visibleSpeakers.length) {
      return { groupId: gid, userId: '', nickname: '' };
    }

    // 3. 从发送正文的 @昵称 或好感原因（如“老大护短”“清风帮忙”）反推唯一目标对象
    const cleanOut = String(outgoingText || '').trim();
    if (cleanOut.includes('@')) {
      const byNickLen = [...visibleSpeakers].filter((s) => s.nickname).sort((a, b) => b.nickname.length - a.nickname.length);
      const mentioned = byNickLen.filter((s) => cleanOut.includes(`@${s.nickname}`));
      if (mentioned.length === 1) {
        return { groupId: gid, userId: mentioned[0].userId, nickname: mentioned[0].nickname };
      }
    }

    const cleanReason = String(reasonText || '').trim();
    if (cleanReason) {
      if (/(?:主人|老大|管理员)/.test(cleanReason)) {
        const ownerSpeakers = visibleSpeakers.filter((s) => s.isOwner);
        const literalNonOwner = visibleSpeakers.some((s) => !s.isOwner && /^(?:主人|老大|管理员)$/.test(s.nickname));
        if (ownerSpeakers.length === 1 && !literalNonOwner) {
          return { groupId: gid, userId: ownerSpeakers[0].userId || ownerUidStr, nickname: ownerSpeakers[0].nickname };
        }
      }
      const aliasByUid = new Map();
      if (gid && typeof ctx.sqliteMemory?.listProfiles === 'function') {
        try {
          for (const p of ctx.sqliteMemory.listProfiles({ groupId: gid, limit: 60 })) {
            if (p?.userId && Array.isArray(p.aliases) && p.aliases.length) {
              aliasByUid.set(String(p.userId), p.aliases.filter((a) => String(a || '').trim().length >= 2));
            }
          }
        } catch {}
      }
      const lowReason = cleanReason.toLowerCase();
      const reasonMatched = visibleSpeakers.filter((sp) => {
        if (sp.nickname && sp.nickname.length >= 2 && lowReason.includes(sp.nickname.toLowerCase())) return true;
        const aliases = sp.userId ? (aliasByUid.get(sp.userId) || []) : [];
        return aliases.some((al) => lowReason.includes(String(al).toLowerCase()));
      });
      if (reasonMatched.length === 1) {
        return { groupId: gid, userId: reasonMatched[0].userId, nickname: reasonMatched[0].nickname };
      }
    }

    // 4. 锁定本轮活跃对话窗口：单人发言直接命中；多人混聊优先唯一直呼猫猫者，仍无法唯一区分时宁可跳过绝不乱加给旁人
    let turnIncoming = [];
    if (Number.isSafeInteger(prevReadThroughSeq) && prevReadThroughSeq >= 0 && maxVisibleSeq > prevReadThroughSeq) {
      turnIncoming = visibleIncoming.filter((m) => Number.isSafeInteger(m.seq) && m.seq > prevReadThroughSeq);
    }
    if (!turnIncoming.length) {
      const lastReplyAt = Number(st?.lastAiReplyAt) || 0;
      const latestTs = Number(visibleIncoming[visibleIncoming.length - 1]?.time) || 0;
      turnIncoming = visibleIncoming.filter((m) => {
        const t = Number(m?.time) || 0;
        if (lastReplyAt > 0 && t > lastReplyAt) return true;
        if (latestTs > 0 && t > 0 && (latestTs - t) <= 90_000) return true;
        return false;
      });
      if (!turnIncoming.length) turnIncoming = visibleIncoming.slice(-5);
    }

    const turnSpeakers = collectUniqueSpeakers(turnIncoming);
    if (turnSpeakers.length === 1) {
      return { groupId: gid, userId: turnSpeakers[0].userId, nickname: turnSpeakers[0].nickname };
    }

    if (turnSpeakers.length > 1) {
      const botTokens = new Set(
        [
          ctx.selfDisplayName,
          typeof ctx.resolveSessionRole === 'function' ? ctx.resolveSessionRole(key) : '',
          ...(Array.isArray(st?.wakeConfig?.triggers?.keywords) ? st.wakeConfig.triggers.keywords : []),
          ...(Array.isArray(ctx.cfg?.socialV2?.wake?.recommendedKeywords) ? ctx.cfg.socialV2.wake.recommendedKeywords : []),
        ]
          .map((x) => String(x || '').trim().toLowerCase())
          .filter((x) => x.length >= 2),
      );
      const isDirectToBotMsg = (m) => {
        if (m?.quoteTargetIsSelf) return true;
        const txt = String(m?.plain || m?.text || '').toLowerCase();
        if (!txt) return false;
        if (ctx.selfUserId && txt.includes(`@${String(ctx.selfUserId)}`)) return true;
        for (const tk of botTokens) {
          if (txt.includes(tk)) return true;
        }
        return false;
      };
      const directSpeakers = collectUniqueSpeakers(turnIncoming.filter(isDirectToBotMsg));
      if (directSpeakers.length === 1) {
        return { groupId: gid, userId: directSpeakers[0].userId, nickname: directSpeakers[0].nickname };
      }
      return {
        groupId: gid,
        userId: '',
        nickname: '',
        ambiguous: true,
        candidateNames: turnSpeakers.map((s) => s.nickname || s.userId).filter(Boolean).slice(0, 5),
      };
    }

    return { groupId: gid, userId: visibleSpeakers[0].userId, nickname: visibleSpeakers[0].nickname };
  }

  return async function handleSocialV2CoreRoutes(req, res, url, { readBody, sendJson }) {
    // ── 二代仿真模式（reserved2）内部 Agent API ─────────────────────────
    if (req.method === 'GET' && url.pathname === '/api/socialV2/config') {
      const maxConcurrentTurns = normalizeMaxConcurrentTurns(ctx.cfg.agy?.maxConcurrentTurns, 2);
      const nowMs = Date.now();
      let usedMax = 0;
      let usedTotal = 0;
      let activeSessions = 0;
      const convs = ctx.socialV2?.conversations;
      if (convs && typeof convs.values === 'function') {
        for (const st of convs.values()) {
          if (!st || !Array.isArray(st.wakeTimes)) continue;
          const cnt = st.wakeTimes.filter((t) => nowMs - Number(t) < 3_600_000).length;
          if (cnt > 0) {
            activeSessions += 1;
            usedTotal += cnt;
            if (cnt > usedMax) usedMax = cnt;
          }
        }
      }
      const wakeHourly = {
        usedMax,
        usedTotal,
        activeSessions,
        limit: Number(ctx.cfg.socialV2?.wake?.maxWakePerHour) || 0,
      };
      const slang = {
        enabled: ctx.cfg.slang?.enabled === true,
        autoExtract: ctx.cfg.slang?.autoExtract === true,
        autoResearch: ctx.cfg.slang?.autoResearch === true,
      };
      const maskV2 = (v2) => {
        if (!isPlainObj(v2)) return v2;
        if (!isPlainObj(v2.voice) || !isPlainObj(v2.voice.tts)) return v2;
        return {
          ...v2,
          voice: {
            ...v2.voice,
            tts: maskTtsConfig(v2.voice.tts),
          },
        };
      };
      const outConfig = maskV2({
        ...(ctx.cfg.socialV2 ?? {}),
        customPresets: resolveNormalizedCustomPresets(ctx.cfg.socialV2, null),
      });
      sendJson({ ok: true, config: outConfig, maxConcurrentTurns, slang, wakeHourly });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/config') {
      const body = await readBody();
      const configFile = path.join(ctx.ROOT, 'config.json');
      const file = ctx.readConfigObject(configFile);
      // current 必须是「当前**生效**的 socialV2」，而不是文件里恰好写着的那一份。
      //
      // config.json 里没有 socialV2 段（或该段不是普通对象）时，旧写法 current={} 会让下面所有
      // `current.xxx ?? 默认` 的兜底全部落空，并把只剩本次提交字段的段落盘。最危险的一处是工具开关
      // 归一化：`typeof merged.tools[k] !== 'boolean'` 时写的是 `current.tools?.[k] !== false` ——
      // current 为空 → undefined !== false → true，于是**一次控制台保存就把默认关闭的
      // setStickerRemark / sendVoice 静默打开**（它们默认 false 是有意的：一个是风险操作，
      // 一个是需要先准备语音库的强表达）。cfg.socialV2 是「文件 + 默认值」深度合并后的运行时配置，
      // 用它兜底才和真正生效的设置一致（也就不会再出现"文件里没有 → 保存一次就变了"）。
      const fileV2 = isPlainObj(file.socialV2) ? file.socialV2 : null;
      const current = mergeBaseSocialV2(ctx.cfg.socialV2, fileV2);
      const merged = { ...current, ...body };
      delete merged.forceSyncSessions;
      delete merged.maxConcurrentTurns;
      // 子对象必须是非 null 对象；null/数组/基本类型会覆盖默认值导致工具开关被绕过，这里直接保留当前值。
      for (const sub of SOCIAL_V2_SUB_OBJECTS) {
        if (body[sub] !== undefined && !isPlainObj(body[sub])) {
          merged[sub] = current[sub] ?? {};
        }
      }
      if (isPlainObj(body.factCheck)) {
        merged.factCheck = normalizeFactCheckConfig(body.factCheck, current.factCheck);
      }
      if (isPlainObj(body.trpg)) {
        merged.trpg = normalizeTrpgConfig(body.trpg, current.trpg);
      }
      if (isPlainObj(body.affection)) {
        merged.affection = normalizeAffectionConfig(body.affection, current.affection);
        ctx.sqliteMemory?.setAffectionConfig?.(merged.affection);
      }
      // 可执行文件位置只接受本机配置/环境变量，HTTP 配置接口不能更换运行的程序。
      if (isPlainObj(body.voice)) {
        if (Object.prototype.hasOwnProperty.call(body.voice, 'ffmpegPath')) {
          sendJson({ ok: false, error: 'ffmpegPath 只能在本机 config.json 或 FFMPEG_PATH 中配置' }, 400);
          return true;
        }
        const currentVoice = isPlainObj(current.voice) ? current.voice : {};
        const nextTts = isPlainObj(body.voice.tts)
          ? normalizeTtsConfig(body.voice.tts, currentVoice.tts ?? {})
          : currentVoice.tts;
        merged.voice = {
          ...currentVoice,
          ...body.voice,
          ffmpegPath: currentVoice.ffmpegPath ?? '',
          ...(nextTts !== undefined ? { tts: nextTts } : {}),
        };
      }
      if (merged.autoReplyCheckMs !== undefined) {
        const n = Number(merged.autoReplyCheckMs);
        merged.autoReplyCheckMs = Number.isFinite(n) ? Math.max(1000, Math.round(n)) : (current.autoReplyCheckMs ?? 30000);
      }
      // tools：只接受布尔开关（setStickerRemark 与 sendVoice 默认必须为 false）
      const defaultOffTools = new Set(['setStickerRemark', 'sendVoice']);
      const toolFlags = ['getPrompt', 'getUnread', 'getRecent', 'socialState', 'sendGroup', 'sendPrivate', 'reply', 'sendBurst', 'sendMessage', 'waitMessages', 'feedback', 'getMyRecent', 'getMessageDetail', 'getActiveMembers', 'setWakeConfig', 'markRead', 'memory', 'slangQuery', 'slangSubmit', 'getImages', 'getForwardMsg', 'sendPoke', 'reactEmoji', 'recallMessage', 'listStickers', 'getStickerImage', 'sendSticker', 'setStickerRemark', 'stickerNote', 'collectSticker', 'getSelfImage', 'sendSelfImage', 'sendGeneratedImage', 'sendWebImage', 'sendVoice', 'trpgDice', 'reminders', 'music'];
      if (isPlainObj(body.tools)) {
        merged.tools = { ...(current.tools ?? {}), ...body.tools };
        for (const k of toolFlags) {
          if (typeof merged.tools[k] !== 'boolean') {
            merged.tools[k] = current.tools?.[k] !== undefined
              ? current.tools[k] !== false
              : !defaultOffTools.has(k);
          }
        }
      }
      // wake：数值与字符串数组归一化
      if (isPlainObj(body.wake)) {
        merged.wake = { ...(current.wake ?? {}), ...body.wake };
        for (const k of ['sleepMinMs', 'sleepMaxMs', 'recommendedSleepMinMs', 'recommendedSleepMaxMs', 'recommendedProbability', 'batchWindowMs', 'directBatchWindowMs', 'messageMergeWaitMs', 'privateMessageMergeWaitMs', 'messageMergeMaxWaitMs', 'maxWakePerMinute', 'maxWakePerHour', 'noActionLimit', 'maxWakeConfigReminders', 'preSleepWaitMs']) {
          if (merged.wake[k] !== undefined) {
            const n = Number(merged.wake[k]);
            merged.wake[k] = Number.isFinite(n) ? n : current.wake?.[k] ?? 0;
            // 毫秒/次数类字段统一非负取整；概率字段单独 clamp。
            if (k !== 'recommendedProbability') merged.wake[k] = Math.max(0, Math.round(merged.wake[k]));
          }
        }
        if (merged.wake.messageMergeEnabled !== undefined) merged.wake.messageMergeEnabled = merged.wake.messageMergeEnabled !== false;
        if (merged.wake.messageMergeWaitMs !== undefined) {
          merged.wake.messageMergeWaitMs = Math.min(30000, Math.max(500, Number(merged.wake.messageMergeWaitMs) || 2000));
        }
        if (merged.wake.privateMessageMergeWaitMs !== undefined) {
          merged.wake.privateMessageMergeWaitMs = Math.min(30000, Math.max(200, Number(merged.wake.privateMessageMergeWaitMs) || 600));
        }
        if (merged.wake.messageMergeMaxWaitMs !== undefined) {
          const waitFloor = Math.max(1000, Number(merged.wake.messageMergeWaitMs ?? current.wake?.messageMergeWaitMs) || 2000);
          merged.wake.messageMergeMaxWaitMs = Math.min(60000, Math.max(waitFloor, Number(merged.wake.messageMergeMaxWaitMs) || 10000));
        }
        if (merged.wake.recommendedProbability !== undefined) merged.wake.recommendedProbability = Math.min(1, Math.max(0, Number(merged.wake.recommendedProbability) || 0));
        if (merged.wake.preSleepWaitEnabled !== undefined) merged.wake.preSleepWaitEnabled = merged.wake.preSleepWaitEnabled === true;
        if (merged.wake.lockAgentWakeOverride !== undefined) merged.wake.lockAgentWakeOverride = merged.wake.lockAgentWakeOverride !== false;
        if (merged.wake.participationHintEnabled !== undefined) merged.wake.participationHintEnabled = merged.wake.participationHintEnabled !== false;
        if (merged.wake.proactiveHintEnabled !== undefined) merged.wake.proactiveHintEnabled = merged.wake.proactiveHintEnabled !== false;
        if (merged.wake.chineseThinkingEnabled !== undefined) merged.wake.chineseThinkingEnabled = merged.wake.chineseThinkingEnabled !== false;
        merged.wake.sessionHintOverrides = normalizeSessionHintOverridesMap(
          body.wake.sessionHintOverrides !== undefined
            ? body.wake.sessionHintOverrides
            : (current.wake?.sessionHintOverrides ?? ctx.cfg.socialV2?.wake?.sessionHintOverrides),
        );
        merged.wake.sessionWakeOverrides = normalizeSessionWakeOverridesMap(
          body.wake.sessionWakeOverrides !== undefined
            ? body.wake.sessionWakeOverrides
            : (current.wake?.sessionWakeOverrides ?? ctx.cfg.socialV2?.wake?.sessionWakeOverrides),
        );
        if (merged.wake.recommendedDefaultInfinite !== undefined) merged.wake.recommendedDefaultInfinite = merged.wake.recommendedDefaultInfinite === true;
        if (merged.wake.recommendedPoke !== undefined) merged.wake.recommendedPoke = merged.wake.recommendedPoke === true;
        if (merged.wake.recommendedKeywords !== undefined) {
          merged.wake.recommendedKeywords = (Array.isArray(merged.wake.recommendedKeywords) ? merged.wake.recommendedKeywords : String(merged.wake.recommendedKeywords).split(/[,，\s]+/)).map(String).filter(Boolean);
        }
        if (merged.wake.defaultMode !== 'active') merged.wake.defaultMode = 'diving';
        if (merged.wake.recommendedHint !== undefined) merged.wake.recommendedHint = String(merged.wake.recommendedHint ?? '');
      }
      // send：数值归一化
      if (isPlainObj(body.send)) {
        merged.send = { ...(current.send ?? {}), ...body.send };
        for (const k of ['burstMaxMessages', 'burstIntervalMinMs', 'burstIntervalMaxMs', 'longGapProbability', 'longGapMinMs', 'longGapMaxMs', 'maxSendPerMinute', 'maxSendPerHour', 'maxMessageChars', 'maxGapMs', 'gapBaseMs', 'gapPerCharMs', 'stickerGapMs']) {
          if (merged.send[k] !== undefined) {
            const n = Number(merged.send[k]);
            merged.send[k] = Number.isFinite(n) ? n : current.send?.[k] ?? 0;
            // 次数/毫秒/字符数统一非负取整；概率字段单独 clamp。
            if (k !== 'longGapProbability') merged.send[k] = Math.max(0, Math.round(merged.send[k]));
          }
        }
        if (merged.send.longGapProbability !== undefined) merged.send.longGapProbability = Math.min(1, Math.max(0, Number(merged.send.longGapProbability) || 0));
        if (merged.send.stickerGapMs !== undefined) merged.send.stickerGapMs = Math.min(3000, Math.max(0, Number(merged.send.stickerGapMs) || 0));
        if (merged.send.fastReturnAfterFirst !== undefined) merged.send.fastReturnAfterFirst = merged.send.fastReturnAfterFirst !== false;
        if (merged.send.burstEnabled !== undefined) merged.send.burstEnabled = merged.send.burstEnabled === true;
        if (merged.send.recommendedHint !== undefined) merged.send.recommendedHint = String(merged.send.recommendedHint ?? '');
      }
      // wait：数值归一化
      if (isPlainObj(body.wait)) {
        merged.wait = { ...(current.wait ?? {}), ...body.wait };
        for (const k of ['defaultMs', 'minMs', 'maxMs', 'defaultQuietMs', 'minQuietAfterNewMs']) {
          if (merged.wait[k] !== undefined) {
            const n = Number(merged.wait[k]);
            merged.wait[k] = Number.isFinite(n) ? Math.max(0, Math.round(n)) : current.wait?.[k] ?? 5000;
          }
        }
      }
      // proactive：主动机会参数
      if (isPlainObj(body.proactive)) {
        merged.proactive = { ...(current.proactive ?? {}), ...body.proactive };
        for (const k of ['checkIntervalMinMs', 'checkIntervalMaxMs', 'idleThresholdMs', 'probability']) {
          if (merged.proactive[k] !== undefined) {
            const n = Number(merged.proactive[k]);
            merged.proactive[k] = Number.isFinite(n) ? n : current.proactive?.[k] ?? 0;
            // 毫秒类字段统一非负取整；概率字段单独 clamp。
            if (k !== 'probability') merged.proactive[k] = Math.max(0, Math.round(merged.proactive[k]));
          }
        }
        if (merged.proactive.enabled !== undefined) merged.proactive.enabled = merged.proactive.enabled === true;
        if (merged.proactive.ownerPrivateEnabled !== undefined) merged.proactive.ownerPrivateEnabled = merged.proactive.ownerPrivateEnabled === true;
        if (merged.proactive.probability !== undefined) merged.proactive.probability = Math.min(1, Math.max(0, Number(merged.proactive.probability) || 0));
        if (body.proactive.ownerSchedule !== undefined) {
          merged.proactive.ownerSchedule = normalizeOwnerProactiveSchedule(
            body.proactive.ownerSchedule,
            current.proactive?.ownerSchedule ?? DEFAULT_OWNER_PROACTIVE_SCHEDULE,
          );
        }
      }
      // sticker：表情包体系参数归一化
      if (isPlainObj(body.sticker)) {
        merged.sticker = { ...(current.sticker ?? {}), ...body.sticker };
        if (merged.sticker.enabled !== undefined) merged.sticker.enabled = merged.sticker.enabled === true;
        for (const k of ['syncTtlMs', 'maxListCount', 'promptMaxStickers']) {
          if (merged.sticker[k] !== undefined) {
            const n = Number(merged.sticker[k]);
            merged.sticker[k] = Number.isFinite(n) ? Math.max(0, Math.round(n)) : current.sticker?.[k] ?? 0;
          }
        }
        if (merged.sticker.maxListCount !== undefined) merged.sticker.maxListCount = Math.min(500, Math.max(1, merged.sticker.maxListCount));
        if (merged.sticker.promptMaxStickers !== undefined) merged.sticker.promptMaxStickers = Math.min(30, Math.max(1, merged.sticker.promptMaxStickers));
        if (merged.sticker.includeInPrompt !== undefined) merged.sticker.includeInPrompt = merged.sticker.includeInPrompt === true;
        if (merged.sticker.includeBuiltinStickers !== undefined) merged.sticker.includeBuiltinStickers = merged.sticker.includeBuiltinStickers === true;
        if (merged.sticker.disabledPacks !== undefined) merged.sticker.disabledPacks = normalizeDisabledPacks(merged.sticker.disabledPacks);
        if (merged.sticker.sendProbability !== undefined) {
          merged.sticker.sendProbability = normalizeStickerSendProbability(
            merged.sticker.sendProbability,
            current.sticker?.sendProbability ?? 1,
          );
        }
        if (isPlainObj(body.sticker.collect)) {
          merged.sticker.collect = { ...(current.sticker?.collect ?? {}), ...body.sticker.collect };
          if (merged.sticker.collect.enabled !== undefined) merged.sticker.collect.enabled = merged.sticker.collect.enabled === true;
          for (const k of ['maxPerMinute', 'maxPerHour', 'maxRemarkChars']) {
            if (merged.sticker.collect[k] !== undefined) {
              const n = Number(merged.sticker.collect[k]);
              merged.sticker.collect[k] = Number.isFinite(n) ? Math.max(0, Math.round(n)) : current.sticker?.collect?.[k] ?? 0;
            }
          }
        } else if (body.sticker.collect !== undefined) {
          merged.sticker.collect = current.sticker?.collect ?? {};
        }
      }
      // kaomoji：颜文字开关与发送频率归一化
      if (isPlainObj(body.kaomoji)) {
        merged.kaomoji = normalizeKaomojiConfig(body.kaomoji, current.kaomoji ?? DEFAULT_KAOMOJI_CONFIG);
      }
      if (isPlainObj(body.music)) {
        merged.music = normalizeMusicConfig({ ...(current.music ?? DEFAULT_MUSIC_CONFIG), ...body.music });
      }
      // feedback：数值/布尔归一化
      if (isPlainObj(body.feedback)) {
        merged.feedback = { ...(current.feedback ?? {}), ...body.feedback };
        if (merged.feedback.maxLength !== undefined) {
          const n = Number(merged.feedback.maxLength);
          merged.feedback.maxLength = Number.isFinite(n) ? Math.max(1, Math.round(n)) : current.feedback?.maxLength ?? 500;
        }
        if (merged.feedback.notifyOwnerOnError !== undefined) merged.feedback.notifyOwnerOnError = merged.feedback.notifyOwnerOnError === true;
      }
      // context：数值归一化
      if (isPlainObj(body.context)) {
        merged.context = { ...(current.context ?? {}), ...body.context };
        for (const k of ['recentLimit', 'unreadLimit', 'contextWindow']) {
          if (merged.context[k] !== undefined) {
            const n = Number(merged.context[k]);
            merged.context[k] = Number.isFinite(n) ? Math.max(1, Math.round(n)) : current.context?.[k] ?? 20;
          }
        }
        for (const [name, fallback, min, max] of [['wakeMessageLimit', 12, 1, 100], ['wakeRecentLimit', 4, 0, 20], ['wakeMaxChars', 6000, 500, 20000]]) {
          const n = Number(merged.context[name] ?? fallback);
          merged.context[name] = Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
        }
        if (merged.context.inlineWakeMessages !== undefined) merged.context.inlineWakeMessages = merged.context.inlineWakeMessages === true;
      }
      if (isPlainObj(body.repeatChain)) {
        merged.repeatChain = normalizeRepeatChainConfig({ ...(current.repeatChain ?? {}), ...body.repeatChain });
      }
      if (isPlainObj(body.longForward)) {
        merged.longForward = normalizeLongForwardConfig({ ...(current.longForward ?? {}), ...body.longForward });
      }
      if (isPlainObj(body.groupWelcome)) {
        merged.groupWelcome = normalizeGroupWelcomeConfig({ ...(current.groupWelcome ?? {}), ...body.groupWelcome });
      }
      if (isPlainObj(body.silenceJudge)) {
        merged.silenceJudge = ctx.silenceJudge.updateConfig({ ...(current.silenceJudge ?? {}), ...body.silenceJudge });
      }
      if (isPlainObj(body.smartChime)) {
        merged.smartChime = normalizeSmartChimeConfig(body.smartChime, current.smartChime);
      }
      if (merged.enabled !== undefined) merged.enabled = merged.enabled === true;
      if (merged.provideRecommendations !== undefined) merged.provideRecommendations = merged.provideRecommendations === true;
      if (merged.agentPreset !== undefined) merged.agentPreset = String(merged.agentPreset ?? '');
      if (body.activePreset !== undefined) {
        const nextPreset = String(body.activePreset || '').trim();
        merged.activePreset = isValidSocialV2ActivePreset(nextPreset) ? nextPreset : '';
      } else {
        merged.activePreset = current.activePreset ?? ctx.cfg.socialV2?.activePreset ?? '';
      }
      if (body.customPreset === undefined) {
        merged.customPreset = current.customPreset ?? ctx.cfg.socialV2?.customPreset ?? null;
      }
      if (body.customPresets === undefined) {
        merged.customPresets = resolveNormalizedCustomPresets(current, ctx.cfg.socialV2);
      }
      merged.identityLinks = normalizeIdentityLinks(
        body.identityLinks !== undefined
          ? body.identityLinks
          : (current.identityLinks ?? ctx.cfg.socialV2?.identityLinks),
      );
      if (body.identityLinks !== undefined) {
        ctx.sqliteMemory?.mergeAllUsersAffectionNow?.();
      }
      if (isPlainObj(body.fastPath)) {
        const prevFp = isPlainObj(current.fastPath) ? current.fastPath : {};
        merged.fastPath = { ...prevFp, ...body.fastPath };
        // 此项默认关闭，不能用其他提速项的“除 false 外都开启”规则。
        merged.fastPath.directAtTurbo = merged.fastPath.directAtTurbo === true;
        for (const bk of ['enabled', 'lazyToolGuides', 'asyncVisionBackfill', 'clientLsSlimMcp', 'streamFirstBubble', 'streamSentenceSplit', 'compactGroupLifePrompt', 'promptDiet', 'debouncePrewarm', 'voiceQueueOverlap', 'punctFastDebounce', 'streamClosedShort', 'adaptiveQuestions', 'adaptiveMerge']) {
          if (merged.fastPath[bk] !== undefined) merged.fastPath[bk] = merged.fastPath[bk] !== false;
        }
        merged.fastPath.simpleQuestionCompact = merged.fastPath.simpleQuestionCompact === true;
      }
      file.socialV2 = merged;
      if (body.maxConcurrentTurns !== undefined) {
        const nextMax = normalizeMaxConcurrentTurns(body.maxConcurrentTurns, 2);
        file.agy = { ...(file.agy && typeof file.agy === 'object' ? file.agy : {}), maxConcurrentTurns: nextMax };
        if (ctx.cfg.agy && typeof ctx.cfg.agy === 'object') ctx.cfg.agy.maxConcurrentTurns = nextMax;
        ctx.api?.setMaxConcurrentTurns?.(nextMax);
      }
      ctx.atomicWriteJson(configFile, file);
      ctx.cfg.socialV2 = { ...(ctx.cfg.socialV2 ?? {}), ...merged };
      const timingOnly = isPlainObj(body.fastPath) && Object.keys(body.fastPath).every(k => k === 'directAtTurbo' || k === 'simpleQuestionCompact');
      if (body.tools !== undefined || (body.fastPath !== undefined && !timingOnly) || body.wake?.preSleepWaitEnabled !== undefined || body.trpg !== undefined) {
        import('../client-ls-runner.js')
          .then((m) => m.refreshClientLsOnebotMcp?.({ log: ctx.log }))
          .catch(() => {});
      }
      // 仅当“会影响默认唤醒配置”的字段变化时，才同步到仍使用默认配置的现有会话。
      // 避免只改发送/等待/工具开关时，意外重置正在等待的潜水/唤醒计划。
      const WAKE_DEFAULT_KEYS = [
        'defaultMode', 'recommendedDefaultInfinite',
        'recommendedSleepMinMs', 'recommendedSleepMaxMs',
        'recommendedProbability', 'recommendedKeywords',
        'recommendedAtMention', 'recommendedNameMention', 'recommendedQuestion', 'recommendedPoke',
        'sleepMinMs', 'sleepMaxMs', 'batchWindowMs'
      ];
      const wakeDefaultChanged = body.wake && typeof body.wake === 'object' &&
        WAKE_DEFAULT_KEYS.some((k) => Object.prototype.hasOwnProperty.call(body.wake, k));
      const forceSyncAll = body.forceSyncSessions === 'all';
      const forceSyncedCount = syncRuntimeWakeAndProactiveV2({
        forceSync: body.forceSyncSessions === true || forceSyncAll,
        resetAdminOverrides: forceSyncAll,
        wakeDefaultChanged,
        mergedProactive: merged.proactive,
      });
      ctx.log(`控制台：二代仿真配置已更新${forceSyncedCount ? `（已强制同步 ${forceSyncedCount} 个存量会话唤醒策略）` : ''}`);
      const maxConcurrentTurns = normalizeMaxConcurrentTurns(ctx.cfg.agy?.maxConcurrentTurns, 2);
      if (isPlainObj(body.proactive) && (body.proactive.ownerSchedule !== undefined || body.proactive.ownerPrivateEnabled !== undefined)) {
        ctx.scheduleOwnerProactiveV2?.('', { reschedule: true });
      }
      const maskedPostConfig = isPlainObj(ctx.cfg.socialV2) && isPlainObj(ctx.cfg.socialV2.voice) && isPlainObj(ctx.cfg.socialV2.voice.tts)
        ? { ...ctx.cfg.socialV2, voice: { ...ctx.cfg.socialV2.voice, tts: maskTtsConfig(ctx.cfg.socialV2.voice.tts) } }
        : ctx.cfg.socialV2;
      sendJson({ ok: true, config: maskedPostConfig, maxConcurrentTurns, forceSyncedCount });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/socialV2/owner-proactive/status') {
      const status = typeof ctx.getOwnerProactiveStatusV2 === 'function'
        ? ctx.getOwnerProactiveStatusV2()
        : { ok: false, error: '当前运行态未启用管理员私聊主动搭话状态接口' };
      sendJson(status);
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/owner-proactive/action') {
      const body = await readBody();
      const action = String(body?.action || '').trim();
      let result = { ok: false, error: `未知操作: ${action}` };
      if (action === 'reschedule') {
        const delayMs = ctx.scheduleOwnerProactiveV2?.('', { reschedule: true }) ?? 0;
        result = { ok: true, action, delayMs };
      } else if (action === 'run_check_now') {
        result = ctx.runOwnerProactiveCheckNowV2?.('', { force: false, ignoreCooldown: body?.ignoreCooldown === true }) ?? { ok: false, error: '未就绪' };
      } else if (action === 'force_trigger') {
        result = ctx.runOwnerProactiveCheckNowV2?.('', { force: true, ignoreCooldown: true }) ?? { ok: false, error: '未就绪' };
      } else if (action === 'enter_sleep') {
        result = ctx.enterOwnerSleepModeV2?.('', '控制台手动开启休眠', {
          alarmDelayMin: body?.alarmDelayMin,
          targetTime: body?.targetTime,
          tier: body?.tier,
          title: body?.title,
        }) ?? { ok: false, error: '未就绪' };
      } else if (action === 'cancel_sleep') {
        result = ctx.cancelOwnerSleepModeV2?.('', '控制台手动取消休眠') ?? { ok: false, error: '未就绪' };
      } else if (action === 'wake_reset') {
        result = ctx.wakeResetOwnerProactiveV2?.('', '控制台手动解除休眠/重置状态') ?? { ok: false, error: '未就绪' };
      } else if (action === 'create_alarm') {
        result = ctx.createOwnerEventAlarmV2?.('', {
          title: body?.title,
          tier: body?.tier,
          delayMin: body?.delayMin,
          targetTime: body?.targetTime,
          kind: body?.kind,
        }) ?? { ok: false, error: '未就绪' };
      } else if (action === 'cancel_alarm') {
        result = ctx.cancelOwnerEventAlarmV2?.('', String(body?.alarmId || ''), '控制台手动结束') ?? { ok: false, error: '未就绪' };
      } else if (action === 'adjust_slot') {
        result = ctx.adjustOwnerSlotByBotV2?.('', {
          slotIndex: body?.slotIndex,
          tier: body?.tier,
          name: body?.name,
          reason: body?.reason,
        }) ?? { ok: false, error: '未就绪' };
      } else if (action === 'clear_logs') {
        result = ctx.clearOwnerProactiveLogsV2?.('') ?? { ok: false, error: '未就绪' };
      } else if (action === 'reset_default_schedule') {
        const configFile = path.join(ctx.ROOT, 'config.json');
        const file = ctx.readConfigObject(configFile);
        const fileV2 = (file.socialV2 && typeof file.socialV2 === 'object' && !Array.isArray(file.socialV2)) ? file.socialV2 : {};
        const defSched = normalizeOwnerProactiveSchedule(DEFAULT_OWNER_PROACTIVE_SCHEDULE);
        file.socialV2 = {
          ...fileV2,
          proactive: {
            ...(fileV2.proactive ?? ctx.cfg.socialV2?.proactive ?? {}),
            ownerSchedule: defSched,
          },
        };
        ctx.atomicWriteJson(configFile, file);
        if (!ctx.cfg.socialV2 || typeof ctx.cfg.socialV2 !== 'object') ctx.cfg.socialV2 = {};
        if (!ctx.cfg.socialV2.proactive || typeof ctx.cfg.socialV2.proactive !== 'object') ctx.cfg.socialV2.proactive = {};
        ctx.cfg.socialV2.proactive.ownerSchedule = defSched;
        ctx.scheduleOwnerProactiveV2?.('', { reschedule: true });
        result = { ok: true, action, schedule: defSched };
      }
      const status = typeof ctx.getOwnerProactiveStatusV2 === 'function' ? ctx.getOwnerProactiveStatusV2() : null;
      sendJson({ ...result, status });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/owner-proactive/agent-control') {
      const body = await readBody();
      const key = canonicalSessionKey(body?.key);
      if (!key) {
        sendJson({ ok: false, error: 'key 格式无效' }, 400);
        return true;
      }
      if (!req.headers['x-agent-token'] || !ctx.agentTokenOk(key, req.headers['x-agent-token'])) {
        sendJson({ ok: false, error: 'agent token 无效' }, 403);
        return true;
      }
      const isOwnerChat = typeof ctx.isOwnerChatSessionKey === 'function'
        ? Boolean(ctx.isOwnerChatSessionKey(key))
        : Boolean(typeof ctx.isOwnerQqSessionKey === 'function' ? ctx.isOwnerQqSessionKey(key) : false);
      if (!isOwnerChat) {
        sendJson({ ok: false, error: '该工具仅限管理员私聊会话调用' }, 403);
        return true;
      }
      const action = String(body?.action || '').trim();
      let result = { ok: false, error: `未知 action: ${action}` };
      if (action === 'status') {
        result = { ok: true };
      } else if (action === 'enter_sleep') {
        result = ctx.enterOwnerSleepModeV2?.(key, body?.reason ? `模型开启休眠（${String(body.reason).slice(0, 60)}）` : '模型判断进入休眠', {
          alarmDelayMin: body?.alarmDelayMin,
          targetTime: body?.targetTime,
          tier: body?.tier,
          title: body?.title,
        }) ?? { ok: false, error: '未就绪' };
      } else if (action === 'cancel_sleep') {
        result = ctx.cancelOwnerSleepModeV2?.(key, body?.reason ? `模型取消休眠（${String(body.reason).slice(0, 60)}）` : '模型判断取消休眠') ?? { ok: false, error: '未就绪' };
      } else if (action === 'create_alarm') {
        result = ctx.createOwnerEventAlarmV2?.(key, {
          title: body?.title,
          tier: body?.tier,
          delayMin: body?.delayMin,
          targetTime: body?.targetTime,
          kind: body?.kind,
        }) ?? { ok: false, error: '未就绪' };
      } else if (action === 'cancel_alarm') {
        result = ctx.cancelOwnerEventAlarmV2?.(key, String(body?.alarmId || ''), body?.reason || '模型确认已完成/取消') ?? { ok: false, error: '未就绪' };
      } else if (action === 'adjust_slot') {
        result = ctx.adjustOwnerSlotByBotV2?.(key, {
          slotIndex: body?.slotIndex,
          tier: body?.tier,
          name: body?.name,
          reason: body?.reason,
        }) ?? { ok: false, error: '未就绪' };
      }
      const status = typeof ctx.getOwnerProactiveStatusV2 === 'function' ? ctx.getOwnerProactiveStatusV2() : null;
      sendJson({
        ...result,
        summary: status ? {
          isSleeping: status.isSleeping,
          currentSlot: status.currentSlot,
          activeAlarms: (status.eventAlarms || []).map((a) => ({ id: a.id, tier: a.tier, title: a.title, nextFireAt: a.nextFireAt, nagCount: a.nagCount, maxNagCount: a.maxNagCount })),
        } : null,
      });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/session-hints') {
      const body = await readBody();
      const canonical = canonicalSessionKey(body?.key);
      if (!canonical) {
        sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400);
        return true;
      }
      const pParsed = parseTriStateHintValue(body?.participationHintEnabled);
      const rParsed = parseTriStateHintValue(body?.proactiveHintEnabled);
      if (pParsed.invalid || rParsed.invalid) {
        sendJson({ ok: false, error: '开关值仅支持 true / false / null / "inherit"' }, 400);
        return true;
      }
      const configFile = path.join(ctx.ROOT, 'config.json');
      const file = ctx.readConfigObject(configFile);
      const fileV2 = (file.socialV2 && typeof file.socialV2 === 'object' && !Array.isArray(file.socialV2)) ? file.socialV2 : {};
      const currentWake = (fileV2.wake && typeof fileV2.wake === 'object' && !Array.isArray(fileV2.wake))
        ? fileV2.wake
        : ((ctx.cfg.socialV2?.wake && typeof ctx.cfg.socialV2.wake === 'object') ? ctx.cfg.socialV2.wake : {});
      const baseOverrides = normalizeSessionHintOverridesMap(
        currentWake.sessionHintOverrides ?? ctx.cfg.socialV2?.wake?.sessionHintOverrides,
      );
      const nextEntry = { ...(baseOverrides[canonical] ?? {}) };
      if (pParsed.provided) {
        if (pParsed.value === null) delete nextEntry.participationHintEnabled;
        else nextEntry.participationHintEnabled = pParsed.value;
      }
      if (rParsed.provided) {
        if (rParsed.value === null) delete nextEntry.proactiveHintEnabled;
        else nextEntry.proactiveHintEnabled = rParsed.value;
      }
      if (Object.keys(nextEntry).length) baseOverrides[canonical] = nextEntry;
      else delete baseOverrides[canonical];

      const nextWake = { ...currentWake, sessionHintOverrides: baseOverrides };
      file.socialV2 = { ...fileV2, wake: nextWake };
      ctx.atomicWriteJson(configFile, file);
      if (!ctx.cfg.socialV2 || typeof ctx.cfg.socialV2 !== 'object') ctx.cfg.socialV2 = {};
      ctx.cfg.socialV2.wake = { ...(ctx.cfg.socialV2.wake ?? {}), sessionHintOverrides: baseOverrides };

      const resolved = resolveEffectiveSessionHints(canonical);
      ctx.log(`控制台：已更新会话提示开关 ${canonical}（参与度=${resolved.participationHintEnabled ? '开' : '关'}，积极性=${resolved.proactiveHintEnabled ? '开' : '关'}）`);
      sendJson({
        ok: true,
        key: canonical,
        effective: {
          participationHintEnabled: resolved.participationHintEnabled,
          proactiveHintEnabled: resolved.proactiveHintEnabled,
        },
        override: resolved.override,
        global: resolved.global,
        overrides: baseOverrides,
      });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/session-wake') {
      const body = await readBody();
      const canonical = canonicalSessionKey(body?.key);
      if (!canonical) {
        sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400);
        return true;
      }
      const rawPreset = body?.preset;
      const nextPreset = (rawPreset === null || rawPreset === undefined || rawPreset === '' || rawPreset === 'inherit')
        ? ''
        : String(rawPreset).trim();
      if (nextPreset && !VALID_SESSION_WAKE_PRESETS.has(nextPreset)) {
        sendJson({ ok: false, error: `无效的活跃度预设: ${nextPreset}` }, 400);
        return true;
      }

      const configFile = path.join(ctx.ROOT, 'config.json');
      const file = ctx.readConfigObject(configFile);
      const fileV2 = (file.socialV2 && typeof file.socialV2 === 'object' && !Array.isArray(file.socialV2)) ? file.socialV2 : {};
      const currentWake = (fileV2.wake && typeof fileV2.wake === 'object' && !Array.isArray(fileV2.wake))
        ? fileV2.wake
        : ((ctx.cfg.socialV2?.wake && typeof ctx.cfg.socialV2.wake === 'object') ? ctx.cfg.socialV2.wake : {});
      const baseOverrides = normalizeSessionWakeOverridesMap(
        currentWake.sessionWakeOverrides ?? ctx.cfg.socialV2?.wake?.sessionWakeOverrides,
      );
      if (nextPreset) baseOverrides[canonical] = { preset: nextPreset };
      else delete baseOverrides[canonical];

      const nextWake = { ...currentWake, sessionWakeOverrides: baseOverrides };
      file.socialV2 = { ...fileV2, wake: nextWake };
      ctx.atomicWriteJson(configFile, file);
      if (!ctx.cfg.socialV2 || typeof ctx.cfg.socialV2 !== 'object') ctx.cfg.socialV2 = {};
      ctx.cfg.socialV2.wake = { ...(ctx.cfg.socialV2.wake ?? {}), sessionWakeOverrides: baseOverrides };

      ctx.applySessionWakeOverrideNowV2?.(canonical);
      ctx.log(`控制台：已更新会话 ${canonical} 活跃度预设 -> ${nextPreset || '跟随全局'}`);
      sendJson({
        ok: true,
        key: canonical,
        preset: nextPreset,
        overrides: baseOverrides,
      });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/custom-preset') {
      const body = await readBody();
      const action = String(body?.action || 'save').trim();
      const configFile = path.join(ctx.ROOT, 'config.json');
      const file = ctx.readConfigObject(configFile);
      const fileV2 = (file.socialV2 && typeof file.socialV2 === 'object' && !Array.isArray(file.socialV2)) ? file.socialV2 : {};

      if (action === 'clear') {
        const prevActive = String(fileV2.activePreset ?? ctx.cfg.socialV2?.activePreset ?? '');
        const nextActive = (prevActive === 'custom' || prevActive.startsWith('custom:')) ? '' : prevActive;
        file.socialV2 = { ...fileV2, customPreset: null, customPresets: [], activePreset: nextActive };
        ctx.atomicWriteJson(configFile, file);
        if (!ctx.cfg.socialV2 || typeof ctx.cfg.socialV2 !== 'object') ctx.cfg.socialV2 = {};
        ctx.cfg.socialV2.customPreset = null;
        ctx.cfg.socialV2.customPresets = [];
        ctx.cfg.socialV2.activePreset = nextActive;
        ctx.log('控制台：已清空全部自定义场景预设快照');
        sendJson({ ok: true, action: 'clear', customPreset: null, customPresets: [], activePreset: nextActive });
        return true;
      }

      if (action === 'delete') {
        const targetId = sanitizeCustomPresetId(body?.id);
        if (!targetId) {
          sendJson({ ok: false, error: '缺少要删除的预设 id' }, 400);
          return true;
        }
        const presetsList = resolveNormalizedCustomPresets(fileV2, ctx.cfg.socialV2);
        const idx = presetsList.findIndex((p) => p.id === targetId);
        if (idx < 0) {
          sendJson({ ok: false, error: '未找到对应的自定义预设' }, 404);
          return true;
        }
        const [removed] = presetsList.splice(idx, 1);
        const nextLegacy = presetsList.length > 0 ? clonePlainJson(presetsList[0]) : null;
        const prevActive = String(fileV2.activePreset ?? ctx.cfg.socialV2?.activePreset ?? '');
        const wasActive = prevActive === `custom:${targetId}`
          || (prevActive === 'custom' && targetId === 'default')
          || (presetsList.length === 0 && (prevActive === 'custom' || prevActive.startsWith('custom:')));
        const nextActive = wasActive ? '' : prevActive;
        file.socialV2 = { ...fileV2, customPreset: nextLegacy, customPresets: presetsList, activePreset: nextActive };
        ctx.atomicWriteJson(configFile, file);
        if (!ctx.cfg.socialV2 || typeof ctx.cfg.socialV2 !== 'object') ctx.cfg.socialV2 = {};
        ctx.cfg.socialV2.customPreset = clonePlainJson(nextLegacy);
        ctx.cfg.socialV2.customPresets = clonePlainJson(presetsList);
        ctx.cfg.socialV2.activePreset = nextActive;
        ctx.log(`控制台：已删除自定义场景预设「${removed?.name || targetId}」`);
        sendJson({
          ok: true,
          action: 'delete',
          deletedId: targetId,
          customPreset: nextLegacy,
          customPresets: presetsList,
          activePreset: nextActive,
        });
        return true;
      }

      if (action === 'rename') {
        const targetId = sanitizeCustomPresetId(body?.id);
        const rawName = String(body?.name ?? '').trim();
        if (!targetId || !rawName) {
          sendJson({ ok: false, error: '预设 id 与新名称不能为空' }, 400);
          return true;
        }
        const presetsList = resolveNormalizedCustomPresets(fileV2, ctx.cfg.socialV2);
        const target = presetsList.find((p) => p.id === targetId);
        if (!target) {
          sendJson({ ok: false, error: '未找到对应的自定义预设' }, 404);
          return true;
        }
        target.name = sanitizeCustomPresetName(rawName, target.name);
        let nextLegacy = fileV2.customPreset ?? ctx.cfg.socialV2?.customPreset ?? null;
        if (nextLegacy && typeof nextLegacy === 'object') {
          const legId = sanitizeCustomPresetId(nextLegacy.id) || 'default';
          if (legId === targetId) {
            nextLegacy = { ...clonePlainJson(nextLegacy), name: target.name };
          }
        }
        const curActive = String(fileV2.activePreset ?? ctx.cfg.socialV2?.activePreset ?? '');
        file.socialV2 = { ...fileV2, customPreset: nextLegacy, customPresets: presetsList, activePreset: curActive };
        ctx.atomicWriteJson(configFile, file);
        if (!ctx.cfg.socialV2 || typeof ctx.cfg.socialV2 !== 'object') ctx.cfg.socialV2 = {};
        ctx.cfg.socialV2.customPreset = clonePlainJson(nextLegacy);
        ctx.cfg.socialV2.customPresets = clonePlainJson(presetsList);
        ctx.log(`控制台：已将自定义场景预设重命名为「${target.name}」`);
        sendJson({
          ok: true,
          action: 'rename',
          preset: clonePlainJson(target),
          customPreset: nextLegacy,
          customPresets: presetsList,
          activePreset: curActive,
        });
        return true;
      }

      if (action === 'apply') {
        const reqId = sanitizeCustomPresetId(body?.id);
        const presetsList = resolveNormalizedCustomPresets(fileV2, ctx.cfg.socialV2);
        let snap = null;
        if (reqId) {
          snap = presetsList.find((p) => p.id === reqId) || null;
          if (!snap) {
            sendJson({ ok: false, error: '未找到该自定义预设，可能已被删除' }, 404);
            return true;
          }
        } else {
          snap = fileV2.customPreset ?? ctx.cfg.socialV2?.customPreset ?? (presetsList[0] || null);
        }
        if (!snap || typeof snap !== 'object' || !snap.socialV2 || typeof snap.socialV2 !== 'object') {
          sendJson({ ok: false, error: '尚未保存自定义配置，请先点击「+ 另存当前为预设」' }, 400);
          return true;
        }
        const restoredV2 = mergeBaseSocialV2(ctx.cfg.socialV2, fileV2);
        const liveSessionHints = normalizeSessionHintOverridesMap(restoredV2.wake?.sessionHintOverrides);
        const liveSessionWakes = normalizeSessionWakeOverridesMap(restoredV2.wake?.sessionWakeOverrides);
        for (const k of CUSTOM_PRESET_V2_KEYS) {
          if (snap.socialV2[k] === undefined) continue;
          const snapVal = clonePlainJson(snap.socialV2[k]);
          if (k === 'kaomoji') {
            restoredV2.kaomoji = normalizeKaomojiConfig(
              snapVal,
              isPlainObj(restoredV2.kaomoji) ? restoredV2.kaomoji : DEFAULT_KAOMOJI_CONFIG,
            );
          } else if (k === 'smartChime') {
            restoredV2.smartChime = normalizeSmartChimeConfig(
              snapVal,
              isPlainObj(restoredV2.smartChime) ? restoredV2.smartChime : DEFAULT_SMART_CHIME_CONFIG,
            );
          } else if (k === 'repeatChain') {
            restoredV2.repeatChain = normalizeRepeatChainConfig({ ...(isPlainObj(restoredV2.repeatChain) ? restoredV2.repeatChain : {}), ...(isPlainObj(snapVal) ? snapVal : {}) });
          } else if (k === 'longForward') {
            restoredV2.longForward = normalizeLongForwardConfig({ ...(isPlainObj(restoredV2.longForward) ? restoredV2.longForward : {}), ...(isPlainObj(snapVal) ? snapVal : {}) });
          } else if (k === 'groupWelcome') {
            restoredV2.groupWelcome = normalizeGroupWelcomeConfig({ ...(isPlainObj(restoredV2.groupWelcome) ? restoredV2.groupWelcome : {}), ...(isPlainObj(snapVal) ? snapVal : {}) });
          } else if (k === 'silenceJudge') {
            const mergedSj = { ...(isPlainObj(restoredV2.silenceJudge) ? restoredV2.silenceJudge : {}), ...(isPlainObj(snapVal) ? snapVal : {}) };
            restoredV2.silenceJudge = typeof ctx.silenceJudge?.updateConfig === 'function'
              ? ctx.silenceJudge.updateConfig(mergedSj)
              : mergedSj;
          } else if (isPlainObj(snapVal) && isPlainObj(restoredV2[k])) {
            restoredV2[k] = { ...restoredV2[k], ...snapVal };
            if (k === 'sticker' && (isPlainObj(restoredV2.sticker?.collect) || isPlainObj(snapVal.collect))) {
              restoredV2.sticker.collect = {
                ...(isPlainObj(ctx.cfg.socialV2?.sticker?.collect) ? ctx.cfg.socialV2.sticker.collect : {}),
                ...(isPlainObj(fileV2?.sticker?.collect) ? fileV2.sticker.collect : {}),
                ...(isPlainObj(snapVal.collect) ? snapVal.collect : {}),
              };
            }
          } else {
            restoredV2[k] = snapVal;
          }
        }
        if (isPlainObj(snap.socialV2.wake) && snap.socialV2.wake.privateMessageMergeWaitMs === undefined && snap.socialV2.wake.messageMergeWaitMs !== undefined && isPlainObj(restoredV2.wake)) {
          restoredV2.wake.privateMessageMergeWaitMs = Math.min(30000, Math.max(200, Math.round(Number(snap.socialV2.wake.messageMergeWaitMs) || 600)));
        }
        if (isPlainObj(snap.socialV2.send) && snap.socialV2.send.stickerGapMs === undefined && (snap.socialV2.send.burstIntervalMinMs !== undefined || snap.socialV2.send.gapBaseMs !== undefined) && isPlainObj(restoredV2.send)) {
          restoredV2.send.stickerGapMs = 900;
        }
        if (isPlainObj(restoredV2.wake)) {
          restoredV2.wake.sessionHintOverrides = liveSessionHints;
          restoredV2.wake.sessionWakeOverrides = liveSessionWakes;
        }
        restoredV2.customPreset = stripNestedPresetFieldsFromSnapshot(snap);
        restoredV2.customPresets = clonePlainJson(presetsList);
        restoredV2.activePreset = reqId ? `custom:${snap.id}` : 'custom';
        file.socialV2 = restoredV2;
        ctx.cfg.socialV2 = { ...(ctx.cfg.socialV2 ?? {}), ...restoredV2 };

        if (snap.slang && typeof snap.slang === 'object') {
          const curSlang = (file.slang && typeof file.slang === 'object') ? file.slang : (ctx.cfg.slang ?? {});
          const nextSlang = {
            ...curSlang,
            enabled: snap.slang.enabled === true,
            autoExtract: snap.slang.autoExtract === true,
            autoResearch: snap.slang.autoResearch === true,
          };
          file.slang = nextSlang;
          ctx.cfg.slang = { ...(ctx.cfg.slang ?? {}), ...nextSlang };
        }

        let maxConcurrentTurns = normalizeMaxConcurrentTurns(ctx.cfg.agy?.maxConcurrentTurns, 2);
        if (snap.maxConcurrentTurns !== undefined) {
          maxConcurrentTurns = normalizeMaxConcurrentTurns(snap.maxConcurrentTurns, 2);
          file.agy = { ...(file.agy && typeof file.agy === 'object' ? file.agy : {}), maxConcurrentTurns };
          if (ctx.cfg.agy && typeof ctx.cfg.agy === 'object') ctx.cfg.agy.maxConcurrentTurns = maxConcurrentTurns;
          ctx.api?.setMaxConcurrentTurns?.(maxConcurrentTurns);
        }

        ctx.atomicWriteJson(configFile, file);
        if (snap.socialV2.tools !== undefined || snap.socialV2.wake?.preSleepWaitEnabled !== undefined) {
          import('../client-ls-runner.js')
            .then((m) => m.refreshClientLsOnebotMcp?.({ log: ctx.log }))
            .catch(() => {});
        }
        if (snap.socialV2.proactive !== undefined) {
          ctx.scheduleOwnerProactiveV2?.('', { reschedule: true });
        }
        const forceSyncAllApply = body?.forceSyncSessions === 'all';
        const forceSyncedCount = syncRuntimeWakeAndProactiveV2({
          forceSync: body?.forceSyncSessions !== false,
          resetAdminOverrides: forceSyncAllApply,
          wakeDefaultChanged: true,
          mergedProactive: restoredV2.proactive,
        });
        const appliedLabel = snap.name || '自定义配置';
        ctx.log(`控制台：已恢复「${appliedLabel}」预设（刷新 ${forceSyncedCount} 个存量会话）`);
        const maskedApplyConfig = isPlainObj(ctx.cfg.socialV2) && isPlainObj(ctx.cfg.socialV2.voice) && isPlainObj(ctx.cfg.socialV2.voice.tts)
          ? { ...ctx.cfg.socialV2, voice: { ...ctx.cfg.socialV2.voice, tts: maskTtsConfig(ctx.cfg.socialV2.voice.tts) } }
          : ctx.cfg.socialV2;
        sendJson({
          ok: true,
          action: 'apply',
          config: maskedApplyConfig,
          preset: clonePlainJson(snap),
          customPreset: restoredV2.customPreset,
          customPresets: restoredV2.customPresets,
          activePreset: restoredV2.activePreset,
          maxConcurrentTurns,
          forceSyncedCount,
        });
        return true;
      }

      // action === 'save'（默认：兼容旧版无参保存，同时支持新建多套命名预设与按 id 覆盖指定预设）
      const snapshot = stripNestedPresetFieldsFromSnapshot(buildCustomPresetSnapshot(file));
      const presetsList = resolveNormalizedCustomPresets(fileV2, ctx.cfg.socialV2);
      const reqId = sanitizeCustomPresetId(body?.id);
      const hasExplicitName = typeof body?.name === 'string' && body.name.trim().length > 0;
      const createNew = body?.createNew === true;
      const setActive = body?.setActive !== false;
      const prevActive = String(fileV2.activePreset ?? ctx.cfg.socialV2?.activePreset ?? '');

      let savedEntry = null;
      let legacySnap = snapshot;
      let nextActive = prevActive;

      if (!reqId && !hasExplicitName && !createNew) {
        // 旧版单槽兼容调用
        const defIdx = presetsList.findIndex((p) => p.id === 'default');
        const keepName = defIdx >= 0 ? presetsList[defIdx].name : '自定义';
        savedEntry = { ...clonePlainJson(snapshot), id: 'default', name: keepName };
        if (defIdx >= 0) presetsList[defIdx] = savedEntry;
        else if (presetsList.length < MAX_CUSTOM_PRESETS) presetsList.unshift(savedEntry);
        legacySnap = snapshot;
        nextActive = setActive ? 'custom' : prevActive;
      } else if (reqId && !createNew && presetsList.some((p) => p.id === reqId)) {
        // 按 id 定向更新既有预设，绝不触碰其他预设存档
        const idx = presetsList.findIndex((p) => p.id === reqId);
        const nextName = hasExplicitName
          ? sanitizeCustomPresetName(body.name, presetsList[idx].name)
          : presetsList[idx].name;
        savedEntry = { ...clonePlainJson(snapshot), id: reqId, name: nextName };
        presetsList[idx] = savedEntry;
        legacySnap = clonePlainJson(savedEntry);
        nextActive = setActive ? `custom:${reqId}` : prevActive;
      } else {
        // 新建命名场景预设
        if (presetsList.length >= MAX_CUSTOM_PRESETS) {
          sendJson({ ok: false, error: `自定义场景预设最多保存 ${MAX_CUSTOM_PRESETS} 套，请先删除或更新已有预设` }, 400);
          return true;
        }
        const newId = (reqId && !presetsList.some((p) => p.id === reqId))
          ? reqId
          : `cp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        const nextName = sanitizeCustomPresetName(body?.name, `预设 ${presetsList.length + 1}`);
        savedEntry = { ...clonePlainJson(snapshot), id: newId, name: nextName };
        presetsList.push(savedEntry);
        legacySnap = clonePlainJson(savedEntry);
        nextActive = setActive ? `custom:${newId}` : prevActive;
      }

      file.socialV2 = {
        ...fileV2,
        customPreset: legacySnap,
        customPresets: presetsList,
        activePreset: nextActive,
      };
      ctx.atomicWriteJson(configFile, file);
      if (!ctx.cfg.socialV2 || typeof ctx.cfg.socialV2 !== 'object') ctx.cfg.socialV2 = {};
      ctx.cfg.socialV2.customPreset = clonePlainJson(legacySnap);
      ctx.cfg.socialV2.customPresets = clonePlainJson(presetsList);
      ctx.cfg.socialV2.activePreset = nextActive;
      ctx.log(`控制台：已保存发言模式场景预设「${savedEntry?.name || '自定义配置'}」`);
      sendJson({
        ok: true,
        action: 'save',
        preset: clonePlainJson(savedEntry),
        customPreset: legacySnap,
        customPresets: presetsList,
        activePreset: nextActive,
      });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/socialV2/activity') {
      sendJson({ ok: true, paused: ctx.socialV2.paused });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/activity') {
      const body = await readBody();
      const paused = body.paused === true;
      ctx.socialV2.paused = paused;
      if (paused) {
        ctx.clearAllSocialV2Timers();
        ctx.log('控制台：二代 AI 已暂停（唤醒/等待任务已停止）');
      } else {
        ctx.log('控制台：二代 AI 已恢复');
        for (const key of ctx.socialV2.conversations.keys()) {
          ctx.setupSleepTimerV2(key);
        }
        ctx.syncProactiveTimersV2?.();
      }
      ctx.saveSocialV2State();
      sendJson({ ok: true, paused: ctx.socialV2.paused });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/reset') {
      ctx.sessionEpoch++;
      ctx.sessionPromises.clear();
      ctx.clearAllSocialV2Timers();
      ctx.drainAllPromptQueues('二代状态已重置');
      for (const key of [...ctx.socialV2.conversations.keys()]) {
        const sid = ctx.state.sessions[key];
        if (sid) {
          delete ctx.state.sessions[key];
          // 与 retireSession / session-reset / workspace-reset 一致：先让 DSH 停下这个会话的活。
          // 少了这一步，DSH 会继续跑完在途/排队的 turn（token 照烧、副作用照做），
          // 而桥接这边已经把所有映射删掉 —— 输出被静默丢弃，agentToken 也已轮换（它的 MCP 发送全部 403）。
          ctx.stopRetiredSessionWork(sid, key);
          ctx.sessionModels.delete(sid);
          ctx.modelAppliedSessions.delete(sid);
          ctx.reverse.delete(sid);
          ctx.forgetDeliveryCursor(sid);
          ctx.collectors.delete(sid);
          ctx.v2TurnStartAt.delete(sid);
          ctx.turnLeaseNoted.delete(sid);
          ctx.toolCallNames.delete(sid);
          ctx.pendingSendToolCalls.delete(sid);
          ctx.sendToolSucceededSessions.delete(sid);
          // 订阅也要退掉，否则它会在每次重连时被重新 follow 并重发整份快照。
          ctx.api.events.forget?.(sid);
        }
        delete ctx.state.sessionPolicies[key];
        ctx.forgetAgentToken(key);
        ctx.socialV2.conversations.delete(key);
        ctx.seenForwardIds.delete(key);
      }
      ctx.saveState();
      ctx.pendingWakeKeys.clear();
      ctx.clearAllPendingWakeLeases();
      ctx.wakeConfigUpdatedKeys.clear();
      ctx.markReadCalledKeys.clear();
      ctx.wakeConfigMissCount.clear();
      ctx.socialV2.paused = false;
      try { ctx.atomicWriteJson(ctx.SOCIAL_V2_FILE, { conversations: {} }); } catch (error) { ctx.log('重置二代状态：写空状态文件失败:', error?.message ?? error); }
      ctx.log('控制台：二代 AI 状态已重置（会话、定时器、唤醒配置已清空，工具日志保留）');
      sendJson({ ok: true });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/socialV2/state') {
      const key = String(url.searchParams.get('key') ?? '').trim();
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('socialState')) { sendJson({ ok: false, error: '工具未启用：qq_social_state' }, 403); return true; }
      const st = ctx.getSocialV2State(key);
      sendJson({
        ok: true,
        key,
        wakeConfig: st.wakeConfig,
        wakeSafety: ctx.computeWakeSafetyV2(st.wakeConfig),
        unreadCount: st.unread.length,
        recentCount: st.recentMessages.length,
        lastWakeReason: st.lastWakeReason,
        lastAiReplyAt: st.lastAiReplyAt
      });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/socialV2/prompt') {
      const key = String(url.searchParams.get('key') ?? '').trim();
      const rawSection = String(url.searchParams.get('section') ?? 'all').trim().toLowerCase();
      const section = ['all', 'role', 'config', 'memory'].includes(rawSection) ? rawSection : 'all';
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('getPrompt')) { sendJson({ ok: false, error: '工具未启用：qq_get_prompt' }, 403); return true; }
      const st = ctx.getSocialV2State(key);
      const roleState = ctx.readRoleState();
      const effectiveRole = typeof ctx.resolveSessionRole === 'function'
        ? ctx.resolveSessionRole(key)
        : (roleState.role ?? null);
      const selfInfo = {
        nickname: ctx.selfDisplayName || null,
        userId: ctx.selfUserId || null,
        line: ctx.selfIdentityTextV2().trim() || null
      };
      if (section === 'role') {
        sendJson({
          ok: true,
          key,
          section: 'role',
          time: new Date().toISOString(),
          self: selfInfo,
          role: {
            name: effectiveRole,
            hint: ctx.currentMode === 'reserved2' ? ctx.currentRoleHintV2(key) : ctx.currentRoleHint(key),
          },
        });
        return true;
      }
      if (section === 'memory') {
        sendJson({
          ok: true,
          key,
          section: 'memory',
          time: new Date().toISOString(),
          memory: ctx.formatMemoryV2(st),
          participation: ctx.formatParticipationV2(st, key),
        });
        return true;
      }
      const toolMap = {
        getPrompt: 'qq_get_prompt',
        getUnread: 'qq_get_unread_messages',
        getRecent: 'qq_get_recent_messages',
        socialState: 'qq_social_state',
        sendGroup: 'qq_send_group_message',
        sendPrivate: 'qq_send_private_message',
        reply: 'qq_reply',
        sendBurst: 'qq_send_burst',
        sendMessage: 'qq_send_message',
        waitMessages: 'qq_wait_for_messages',
        feedback: 'qq_report_feedback',
        getMyRecent: 'qq_get_my_recent_messages',
        getMessageDetail: 'qq_get_message_detail',
        getActiveMembers: 'qq_get_active_members',
        setWakeConfig: 'qq_set_wake_config',
        markRead: 'qq_mark_read',
        memory: 'qq_memory_append / qq_memory_query / qq_memory_remove / qq_memory_clear',
        slangQuery: 'qq_slang_query',
        slangSubmit: 'qq_slang_submit',
        getImages: 'qq_get_message_images',
        getForwardMsg: 'qq_get_forward_msg',
        sendPoke: 'qq_send_poke',
        reactEmoji: 'qq_react_emoji',
        recallMessage: 'qq_recall_message',
        listStickers: 'qq_list_stickers',
        getStickerImage: 'qq_get_sticker_image',
        sendSticker: 'qq_send_sticker',
        setStickerRemark: 'qq_set_sticker_remark',
        stickerNote: 'qq_sticker_note',
        collectSticker: 'qq_collect_sticker',
        getSelfImage: 'qq_get_self_image',
        sendSelfImage: 'qq_send_self_image',
        sendGeneratedImage: 'qq_send_generated_image',
        sendWebImage: 'qq_send_web_image',
        ...(resolveCodexBinary() ? { codexGenerateImage: 'qq_codex_generate_image' } : {}),
        sendVoice: 'qq_send_voice / qq_list_voices',
        reminders: 'qq_reminder_add / qq_reminder_list / qq_reminder_remove',
        music: 'music_listen / music_search / qq_share_music'
      };
      const tools = ctx.cfg.socialV2?.tools ?? {};
      const stickerToolFlags = new Set(['listStickers', 'getStickerImage', 'sendSticker', 'setStickerRemark', 'stickerNote', 'collectSticker']);
      const enabledTools = [];
      for (const [flag, name] of Object.entries(toolMap)) {
        if (tools[flag] !== false && !(stickerToolFlags.has(flag) && !ctx.stickerEnabled())) enabledTools.push(name);
      }
      if (section === 'config') {
        sendJson({
          ok: true,
          key,
          section: 'config',
          time: new Date().toISOString(),
          self: selfInfo,
          roleName: effectiveRole,
          recommended: ctx.cfg.socialV2?.provideRecommendations === false ? null : {
            wake: ctx.cfg.socialV2?.wake ?? {},
            send: ctx.cfg.socialV2?.send ?? {},
            wait: ctx.cfg.socialV2?.wait ?? {},
            proactive: ctx.cfg.socialV2?.proactive ?? {}
          },
          enabledTools,
          replyTiming: ctx.replyTimingV2(st),
          unreadCount: st.unread.length,
          recentCount: st.recentMessages.length,
          currentWakeConfig: st.wakeConfig,
          wakeSafety: ctx.computeWakeSafetyV2(st.wakeConfig),
        });
        return true;
      }
      // 让 prompt 里的表情摘要尽量新鲜：按 TTL 同步一次 QQ 收藏表情（失败不阻塞）。
      if (ctx.cfg.socialV2?.sticker?.enabled !== false) {
        try { await ctx.syncStickerLibrary(false); } catch {}
      }
      const promptContextQuery = typeof ctx.extractContextQueryV2 === 'function'
        ? ctx.extractContextQueryV2(st)
        : [...(Array.isArray(st?.unread) ? st.unread : []), ...(Array.isArray(st?.recentMessages) ? st.recentMessages.slice(-6) : [])]
            .filter((m) => m && !m.isSelf)
            .map((m) => String(m.plain || m.text || '').trim())
            .filter(Boolean)
            .join(' ');
      const slangList = (ctx.confirmedSlangListV2(key, { contextQuery: promptContextQuery }) || [])
        .slice(0, 15)
        .map((e) => ({ content: e?.content || '', meaning: e?.meaning || '', usage: e?.usage || '' }));
      sendJson({
        ok: true,
        key,
        section: 'all',
        time: new Date().toISOString(),
        // 机器人自己的身份：agent 需要它才能把「@樰」对到自己身上（issue #29）。
        self: selfInfo,
        role: { name: effectiveRole, hint: ctx.currentMode === 'reserved2' ? ctx.currentRoleHintV2(key) : ctx.currentRoleHint(key) },
        recommended: ctx.cfg.socialV2?.provideRecommendations === false ? null : {
          wake: ctx.cfg.socialV2?.wake ?? {},
          send: ctx.cfg.socialV2?.send ?? {},
          wait: ctx.cfg.socialV2?.wait ?? {},
          proactive: ctx.cfg.socialV2?.proactive ?? {}
        },
        enabledTools,
        replyTiming: ctx.replyTimingV2(st),
        unreadCount: st.unread.length,
        recentCount: st.recentMessages.length,
        currentWakeConfig: st.wakeConfig,
        wakeSafety: ctx.computeWakeSafetyV2(st.wakeConfig),
        memory: ctx.formatMemoryV2(st),
        participation: ctx.formatParticipationV2(st, key),
        slang: {
          enabled: ctx.cfg.slang?.enabled !== false,
          entries: slangList,
          block: buildSlangContext(ctx.slangEntries, ctx.cfg.slang?.injectMax ?? 8, key, { contextQuery: promptContextQuery })
        },
        stickers: (() => {
          const stickerAllowed = ctx.cfg.socialV2?.sticker?.enabled !== false;
          const stickerGate = stickerAllowed
            ? evaluateStickerTurnGate(st, ctx.cfg.socialV2?.sticker?.sendProbability)
            : { allowed: false, probability: 0 };
          if (stickerAllowed && !stickerGate.allowed) {
            return {
              enabled: false,
              blockedByProbability: true,
              probability: stickerGate.probability,
              total: 0,
              context: '',
              strategy: '本轮已按控制台表情包发送概率限制设为纯文字回合，请勿调用表情工具。',
            };
          }
          const visibleEntries = typeof ctx.getVisibleStickerEntries === 'function'
            ? ctx.getVisibleStickerEntries(ctx.stickerEntries, key)
            : filterStickerEntries(ctx.stickerEntries, { includeBuiltin: ctx.cfg.socialV2?.sticker?.includeBuiltinStickers !== false, currentKey: key });
          return {
            enabled: stickerAllowed,
            probability: stickerGate.probability,
            total: visibleEntries.length,
            context: ctx.cfg.socialV2?.sticker?.includeInPrompt !== false
              ? buildStickerContext(visibleEntries, ctx.cfg.socialV2?.sticker?.promptMaxStickers ?? 8, key, {
                includeBuiltin: ctx.cfg.socialV2?.sticker?.includeBuiltinStickers !== false,
              })
              : '',
            strategy: ctx.cfg.socialV2?.sticker?.includeInPrompt !== false ? buildStickerStrategyHint(stickerGate.probability) : '',
          };
        })(),
        kaomoji: (() => {
          const kaomojiGate = evaluateKaomojiTurnGate(st, ctx.cfg.socialV2?.kaomoji);
          return {
            enabled: kaomojiGate.enabled,
            allowed: kaomojiGate.allowed,
            probability: kaomojiGate.probability,
            hint: buildKaomojiPromptLine(kaomojiGate),
          };
        })(),
        // 语音库摘要：让 AI 一开始就知道有哪些语音可发（真发之前用 qq_list_voices 看详情）。
        voices: ctx.cfg.socialV2?.voice?.enabled === false ? { enabled: false } : {
          enabled: true,
          total: ctx.voiceLibrary().length,
          names: ctx.voiceLibrary().slice(0, 12).map((v) => v.name),
          maxSeconds: ctx.voiceCfg().maxSeconds,
          hint: '可用 qq_list_voices 查看语音库，再用 qq_send_voice 把其中一个当语音发出去'
        }
      });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/socialV2/unread') {
      const key = String(url.searchParams.get('key') ?? '').trim();
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 30));
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('getUnread')) { sendJson({ ok: false, error: '工具未启用：qq_get_unread_messages' }, 403); return true; }
      const afterRaw = url.searchParams.get('afterSeq');
      const afterSeq = afterRaw === null ? null : Number(afterRaw);
      if (afterRaw !== null && (!/^\d+$/.test(afterRaw) || !Number.isSafeInteger(afterSeq) || afterSeq < 0)) {
        sendJson({ ok: false, error: 'afterSeq 必须是非负安全整数；从最早未读开始请传 0' }, 400);
        return true;
      }
      const st = ctx.getSocialV2State(key);
      // Preserve the old tail read by default; cursor paging lets a backlog
      // larger than one response be read completely, even outside recent.
      const messages = afterSeq === null ? st.unread.slice(-limit)
        : st.unread.filter((m) => Number.isSafeInteger(m.seq) && m.seq > afterSeq).slice(0, limit);
      const readThroughSeq = req.headers['x-agent-token'] ? ctx.noteModelMessagesV2(st, messages) : ctx.readThroughSeqV2(st);
      sendJson({ ok: true, key, unreadCount: st.unread.length, messages, readThroughSeq });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/socialV2/recent') {
      const key = String(url.searchParams.get('key') ?? '').trim();
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 20));
      const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('getRecent')) { sendJson({ ok: false, error: '工具未启用：qq_get_recent_messages' }, 403); return true; }
      const st = ctx.getSocialV2State(key);
      const start = Math.max(0, st.recentMessages.length - offset - limit);
      const end = Math.max(0, st.recentMessages.length - offset);
      const messages = st.recentMessages.slice(start, end);
      const readThroughSeq = req.headers['x-agent-token'] ? ctx.noteModelMessagesV2(st, messages) : ctx.readThroughSeqV2(st);
      sendJson({ ok: true, key, messages, readThroughSeq });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/socialV2/history-search') {
      const key = String(url.searchParams.get('key') ?? '').trim();
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('getRecent')) { sendJson({ ok: false, error: '工具未启用：qq_get_recent_messages' }, 403); return true; }
      const q = String(url.searchParams.get('q') ?? url.searchParams.get('query') ?? '').trim();
      const sender = String(url.searchParams.get('sender') ?? '').trim();
      const userId = String(url.searchParams.get('userId') ?? '').trim();
      const daysAgo = Number(url.searchParams.get('daysAgo')) || 0;
      let afterTs = Number(url.searchParams.get('afterTs')) || 0;
      if (!afterTs && daysAgo > 0) {
        afterTs = Date.now() - Math.min(365, Math.max(0.01, daysAgo)) * 86_400_000;
      }
      const beforeTs = Number(url.searchParams.get('beforeTs')) || 0;
      const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 15));
      const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
      const result = ctx.sqliteMemory.searchHistory({
        scope: key,
        query: q,
        sender,
        userId,
        afterTs,
        beforeTs,
        limit,
        offset,
      });
      sendJson(result, result?.ok === false ? 400 : 200);
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/socialV2/history-context') {
      const key = String(url.searchParams.get('key') ?? '').trim();
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('getRecent')) { sendJson({ ok: false, error: '工具未启用：qq_get_recent_messages' }, 403); return true; }
      const eventId = Number(url.searchParams.get('eventId')) || 0;
      if (eventId > 0) {
        const rawBefore = url.searchParams.get('before');
        const rawAfter = url.searchParams.get('after');
        const result = ctx.sqliteMemory.getHistoryContext({
          scope: key,
          eventId,
          before: rawBefore === null ? 6 : Number(rawBefore),
          after: rawAfter === null ? 6 : Number(rawAfter),
        });
        sendJson(result, result?.ok === false ? 404 : 200);
        return true;
      }
      const beforeId = Number(url.searchParams.get('beforeId')) || 0;
      const beforeTs = Number(url.searchParams.get('beforeTs')) || 0;
      const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 20));
      const result = ctx.sqliteMemory.listHistoryPage({
        scope: key,
        beforeId,
        beforeTs,
        limit,
      });
      sendJson(result, result?.ok === false ? 400 : 200);
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/mark-read') {
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('markRead')) { sendJson({ ok: false, error: '工具未启用：qq_mark_read' }, 403); return true; }
      const st = ctx.getSocialV2State(key);
      // 注意：不带 throughSeq 的调用会清空全部未读，这是**有意保留的兼容语义**
      // （旧 preset 与「没有水位」的收尾调用；见 acknowledgeMessagesV2 的注释与
      // test-token-economy 的 legacy 用例）。当前 preset 会明确要求带上 readThroughSeq 水位。
      const throughSeq = ctx.requestedReadThroughSeqV2(st, body, !!req.headers['x-agent-token']);
      // 如果当前已经是“潜水”唤醒配置，且最近还有对话/刚被唤醒，不允许用 mark_read 直接回到潜水；
      // 必须先等够沉睡前观察窗口，避免“聊两句又去潜水”。
      if (ctx.isSleepingConfigV2(st.wakeConfig) && ctx.preSleepWaitBlockedV2(st, key)) {
        const preSleepMs = Math.max(0, Number(ctx.cfg.socialV2?.wake?.preSleepWaitMs) || 300000);
        const remaining = Math.max(0, preSleepMs - ((st.lastIncomingAt || 0) ? Date.now() - st.lastIncomingAt : 0));
        const remainMin = Math.ceil(remaining / 60000);
        sendJson({
          ok: false,
          error: `还不能通过 qq_mark_read 直接回到潜水：还需等待约 ${remainMin} 分钟无新消息，或调用 qq_wait_for_messages(timeoutMs=${preSleepMs}) 完成一次沉睡前观察。如果等待期间有人发新消息，请先查看返回的 newMessages；判断不需要你参与就可以直接收尾沉睡，若你参与了则需下次再等观察窗口。`,
          preSleepWaitMs: preSleepMs,
          preSleepWaitRemainingMs: remaining
        }, 400);
        return true;
      }
      const markedCount = ctx.acknowledgeMessagesV2(st, throughSeq);
      st.lastActionAt = Date.now();
      st.wakeConfig.noActionCount = 0;
      // 防止“有限潜水被 timeout 唤醒后 sleepUntil 被清空、又 mark_read 收尾”导致无定时器无触发条件的静默态。
      if (!st.wakeConfig.infinite && !st.wakeConfig.sleepUntil) {
        st.wakeConfig.infinite = true;
      }
      ctx.ensureWakeableV2(st, { key });
      st.wakeConfig.confirmedAt = Date.now();
      st.wakeConfig.confirmedBy = 'mark_read';
      ctx.cancelReplyCheckV2(key);
      ctx.markReadCalledKeys.add(key);
      ctx.saveSocialV2State();
      ctx.log(`[reserved2] 控制台/工具标记 ${key} 未读已读：${markedCount} 条，已确认下一次唤醒配置`);
      sendJson({ ok: true, key, markedCount, unreadCount: st.unread.length, readThroughSeq: ctx.readThroughSeqV2(st), wakeGuaranteed: ctx.computeWakeSafetyV2(st.wakeConfig).guaranteed, wakeSafety: ctx.computeWakeSafetyV2(st.wakeConfig), wakeConfig: st.wakeConfig });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/wake-config') {
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('setWakeConfig')) { sendJson({ ok: false, error: '工具未启用：qq_set_wake_config' }, 403); return true; }
      const st = ctx.getSocialV2State(key);
      const throughSeq = ctx.requestedReadThroughSeqV2(st, body, !!req.headers['x-agent-token']);
      // Preserve the deployed behavior: with markRead disabled, update wake configuration only.
      const acknowledgeOnClose = throughSeq !== null && ctx.v2ToolEnabled('markRead');
      const input = body.config && typeof body.config === 'object' && !Array.isArray(body.config) ? body.config : {};
      const current = st.wakeConfig;
      const inputTriggers = input.triggers && typeof input.triggers === 'object' && !Array.isArray(input.triggers) ? input.triggers : {};
      const configFields = ['mode', 'infinite', 'sleepUntil', 'sleepMs', 'triggers', 'batchWindowMs', 'maxWakePerHour'];
      const unknownFields = [
        ...Object.keys(input).filter((name) => !configFields.includes(name)).map((name) => `config.${name}`),
        ...Object.keys(inputTriggers).filter((name) => !ctx.WAKE_TRIGGER_KEYS.includes(name)).map((name) => `triggers.${name}`)
      ];
      if (unknownFields.length) { sendJson({ ok: false, error: `未知唤醒配置字段：${unknownFields.join('、')}` }, 400); return true; }
      if (input.mode !== undefined && !['diving', 'active'].includes(input.mode)) {
        sendJson({ ok: false, error: 'mode 必须是 diving（潜水）或 active（活跃）' }, 400); return true;
      }
      if (input.triggers !== undefined && (!input.triggers || typeof input.triggers !== 'object' || Array.isArray(input.triggers))) {
        sendJson({ ok: false, error: 'triggers 必须是对象' }, 400); return true;
      }
      if (inputTriggers.keywords !== undefined && typeof inputTriggers.keywords !== 'string' && !Array.isArray(inputTriggers.keywords)) {
        sendJson({ ok: false, error: 'keywords 必须是字符串或关键词数组，未修改原配置' }, 400); return true;
      }
      const normalizeTriggerBool = (name, fallback) => {
        if (name in inputTriggers) return inputTriggers[name] === true;
        return fallback;
      };
      const rawKeywords = inputTriggers.keywords;
      const nextKeywords = rawKeywords !== undefined
        ? (typeof rawKeywords === 'string' ? rawKeywords.split(/[,，、\s]+/) : rawKeywords)
            .map((k) => String(k ?? '').trim()).filter(Boolean).slice(0, 50).map((k) => k.slice(0, 100))
        : (Array.isArray(current.triggers.keywords) ? current.triggers.keywords.slice(0, 50).map((k) => String(k).slice(0, 100)) : []);
      const next = {
        ...current,
        mode: input.mode === 'active' ? 'active' : input.mode === 'diving' ? 'diving' : current.mode,
        infinite: typeof input.infinite === 'boolean' ? input.infinite : current.infinite,
        sleepUntil: current.sleepUntil,
        triggers: {
          // 只带已知字段（见 WAKE_TRIGGER_KEYS 的说明）；未知键一律丢弃。
          ...ctx.pickWakeTriggersV2(inputTriggers, current.triggers),
          atMention: normalizeTriggerBool('atMention', current.triggers.atMention === true),
          nameMention: normalizeTriggerBool('nameMention', current.triggers.nameMention === true),
          question: normalizeTriggerBool('question', current.triggers.question === true),
          anyMessage: normalizeTriggerBool('anyMessage', current.triggers.anyMessage === true),
          poke: normalizeTriggerBool('poke', current.triggers.poke === true),
          keywords: nextKeywords
        },
        // 全局 wake.batchWindowMs 是唯一权威值：AI 不显式传该字段时跟随全局，
        // 不再沿用会话里的旧值（否则旧值会被永久钉死，改全局配置也不生效）。
        batchWindowMs: Number.isFinite(Number(input.batchWindowMs)) && Number(input.batchWindowMs) >= 1000
          ? Math.min(3600000, Math.round(Number(input.batchWindowMs)))
          : (Number(ctx.cfg.socialV2?.wake?.batchWindowMs) >= 1000
            ? Math.min(3600000, Math.round(Number(ctx.cfg.socialV2.wake.batchWindowMs)))
            : current.batchWindowMs)
      };
      // 从 active 切回 diving 时，若 AI 没显式保留 anyMessage，则清除，避免“潜水=每条都唤醒”的语义矛盾。
      if (next.mode === 'diving' && !('anyMessage' in inputTriggers)) {
        next.triggers.anyMessage = false;
      }
      if (next.mode === 'active') {
        next.infinite = true;
        next.sleepUntil = null;
        next.triggers.anyMessage = true;
      }
      // 单群独立每小时常规唤醒上限（仅控制台管理员请求可写；0 表示跟随全局，AI 调用无权自行抬高或取消单群限频）
      if (!req.headers['x-agent-token'] && 'maxWakePerHour' in input) {
        const rawH = input.maxWakePerHour;
        if (rawH === null || rawH === '' || Number(rawH) <= 0) {
          next.maxWakePerHour = 0;
        } else if (Number.isFinite(Number(rawH))) {
          next.maxWakePerHour = Math.min(200, Math.max(1, Math.round(Number(rawH))));
        }
      } else if (Number(current.maxWakePerHour) > 0) {
        next.maxWakePerHour = Math.min(200, Math.round(Number(current.maxWakePerHour)));
      }
      // 控制台档位锁定：禁止智能体在群聊里自己切回 active / anyMessage=true 或擅自调高随机概率导致 100% 参团刷屏。
      if (req.headers['x-agent-token'] && ctx.cfg.socialV2?.wake?.lockAgentWakeOverride !== false && !isPrivateSessionKey(key)) {
        if (next.mode === 'active') next.mode = 'diving';
        next.triggers.anyMessage = false;
        const recProb = Math.min(1, Math.max(0, Number(ctx.cfg.socialV2?.wake?.recommendedProbability ?? 0.05) || 0));
        const curProb = Math.min(1, Math.max(0, Number(current.triggers?.probability) || 0));
        const capProb = current.confirmedBy === 'set_wake_config_admin' ? curProb : Math.max(curProb, recProb);
        if (Number(next.triggers.probability) > capProb) next.triggers.probability = capProb;
      }
      // 已移除有限定时潜水闹钟：无论调用方是否传 infinite: false / sleepMs / sleepUntil，
      // 一律收敛为无限潜水 + 条件触发，彻底杜绝无人说话时每 5 分钟定时空转烧额度。
      next.infinite = true;
      next.sleepUntil = null;
      // 归一化概率
      if (next.triggers.probability !== undefined) {
        next.triggers.probability = Math.min(1, Math.max(0, Number(next.triggers.probability) || 0));
      }
      // 归一化拍一拍触发（只接受布尔，防脏字符串被当成 true）
      if (input.triggers && typeof input.triggers === 'object' && 'poke' in input.triggers) {
        next.triggers.poke = input.triggers.poke === true;
      }
      // 归一化“指定成员”触发：只保留正整数 QQ 号，去重，限制数量；
      // null/undefined/非法值统一清空，避免“null”被当成有效唤醒条件绕过防永眠。
      next.triggers.speakerIds = ctx.normalizeSpeakerIdsV2(next.triggers.speakerIds);
      // 私聊不适用“指定成员发言醒来”：清除以免误导/脏数据（私聊仍按原有逻辑每次消息都唤醒）。
      if (isPrivateSessionKey(key)) {
        next.triggers.speakerIds = [];
      }
      // 防止 AI 永眠：无限期潜水必须至少有一个可触发条件；
      // 若旧调用方传了 infinite: false 且未传触发条件，则自动保留 atMention 防止拒绝报错。
      {
        const tr = next.triggers ?? {};
        let hasTrigger = tr.atMention || tr.nameMention || tr.poke || (Array.isArray(tr.keywords) && tr.keywords.length > 0) || tr.question || tr.anyMessage || (Number(tr.probability) > 0) || (Array.isArray(tr.speakerIds) && tr.speakerIds.length > 0);
        if (!hasTrigger && input.infinite === false) {
          next.triggers.atMention = true;
          hasTrigger = true;
        }
        if (!hasTrigger) {
          sendJson({ ok: false, error: '无限期潜水必须至少保留一个唤醒条件（@/名字/拍一拍/关键词/提问/anyMessage/概率>0），否则 AI 可能永眠' }, 400);
          return true;
        }
      }
      // 沉睡前强制观察窗口：除非对方明确结束、或已经安静/等待足够时间，否则不允许 AI 聊两句就设置潜水。
      if (ctx.isSleepingConfigV2(next) && ctx.preSleepWaitBlockedV2(st, key)) {
        const preSleepMs = Math.max(0, Number(ctx.cfg.socialV2?.wake?.preSleepWaitMs) || 300000);
        const remaining = Math.max(0, preSleepMs - ((st.lastIncomingAt || 0) ? Date.now() - st.lastIncomingAt : 0));
        const remainMin = Math.ceil(remaining / 60000);
        sendJson({
          ok: false,
          error: `还不能立刻设置潜水/下一次唤醒：还需等待约 ${remainMin} 分钟无新消息，或调用 qq_wait_for_messages(timeoutMs=${preSleepMs}) 完成一次沉睡前观察。如果等待期间有人发新消息，请先查看返回的 newMessages；判断不需要你参与就可以直接设置并沉睡，若你参与了则需下次再等观察窗口。`,
          preSleepWaitMs: preSleepMs,
          preSleepWaitRemainingMs: remaining
        }, 400);
        return true;
      }
      const activeWakeOverride = typeof ctx.resolveSessionWakeOverrideV2 === 'function'
        ? ctx.resolveSessionWakeOverrideV2(key)
        : (() => {
            const ck = canonicalSessionKey(key) || key;
            const ovMap = normalizeSessionWakeOverridesMap(ctx.cfg?.socialV2?.wake?.sessionWakeOverrides);
            return ovMap[ck] || null;
          })();
      if (req.headers['x-agent-token'] && activeWakeOverride) {
        const markedCount = acknowledgeOnClose ? ctx.acknowledgeMessagesV2(st, throughSeq) : 0;
        st.lastActionAt = Date.now();
        st.preSleepWaitSatisfiedAt = 0;
        st.preSleepWaitObservedAt = 0;
        st.preSleepWaitAccumMs = 0;
        ctx.saveSocialV2State();
        ctx.wakeConfigUpdatedKeys.add(key);
        ctx.wakeConfigMissCount.delete(key);
        sendJson({
          ok: true,
          key,
          lockedBySessionPreset: activeWakeOverride.preset,
          wakeConfig: st.wakeConfig,
          markedRead: markedCount,
          note: `当前群已由管理员锁定分群预设（${activeWakeOverride.preset}），已保留原触发条件并完成标已读收尾`,
        });
        return true;
      }

      const markedCount = acknowledgeOnClose ? ctx.acknowledgeMessagesV2(st, throughSeq) : 0;
      st.wakeConfig = next;
      st.wakeConfig.lastWakeAt = st.wakeConfig.lastWakeAt || 0;
      st.wakeConfig.wakeCount = st.wakeConfig.wakeCount || 0;
      st.wakeConfig.noActionCount = 0;
      st.wakeConfig.confirmedAt = Date.now();
      st.wakeConfig.confirmedBy = req.headers['x-agent-token'] ? 'set_wake_config' : 'set_wake_config_admin';
      st.lastActionAt = Date.now();
      // 已成功设置下一次唤醒：本轮沉睡前观察标记作废，下次想再睡需重新走 5 分钟观察。
      st.preSleepWaitSatisfiedAt = 0;
      st.preSleepWaitObservedAt = 0;
      st.preSleepWaitAccumMs = 0;
      ctx.saveSocialV2State();
      ctx.wakeConfigUpdatedKeys.add(key);
      ctx.wakeConfigMissCount.delete(key);
      if (st.pendingWakeTimer) {
        clearTimeout(st.pendingWakeTimer);
        st.pendingWakeTimer = null;
      }
      ctx.cancelReplyCheckV2(key); // AI 已主动设置新的唤醒配置，取消回复检查
      ctx.setupSleepTimerV2(key);
      ctx.log(`[reserved2] 更新唤醒配置 ${key}: mode=${next.mode} infinite=${next.infinite} sleepUntil=${next.sleepUntil ?? 'null'}`);
      sendJson({ ok: true, key, markedCount, unreadCount: st.unread.length, readThroughSeq: ctx.readThroughSeqV2(st), wakeConfig: next, wakeSafety: ctx.computeWakeSafetyV2(next) });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/socialV2/states') {
      const list = [];
      const seenKeys = new Set();
      const nowTs = Date.now();
      const isAgyNow = Boolean(ctx.isAgyBackend);
      const globalModelName = String((isAgyNow ? ctx.cfg?.agy?.model : ctx.cfg?.dsh?.model) || ctx.cfg?.dsh?.model || 'gemini-4-hydrogen');
      const globalEffortName = String((isAgyNow ? ctx.cfg?.agy?.effort : ctx.cfg?.dsh?.reasoningEffort) || 'low');
      const sessionModelOverrides = (ctx.cfg?.agy?.sessionModelOverrides && typeof ctx.cfg.agy.sessionModelOverrides === 'object')
        ? ctx.cfg.agy.sessionModelOverrides
        : {};
      const resolveModelOv = (rawKey) => {
        const s = String(rawKey ?? '').trim();
        if (!s) return null;
        const cands = [s];
        if (typeof ctx.canonicalV2Key === 'function') {
          const ck = String(ctx.canonicalV2Key(s) || '').trim();
          if (ck && !cands.includes(ck)) cands.push(ck);
        }
        const m = /^(qq|wechat):(group|private):(\d+)$/i.exec(s);
        if (m && m[1].toLowerCase() === 'qq') {
          const bare = `${m[2].toLowerCase()}:${m[3]}`;
          if (!cands.includes(bare)) cands.push(bare);
        } else if (/^(group|private):(\d+)$/i.test(s)) {
          const qqk = `qq:${s.toLowerCase()}`;
          if (!cands.includes(qqk)) cands.push(qqk);
        }
        for (const cand of cands) {
          const entry = sessionModelOverrides[cand];
          if (entry && typeof entry === 'object' && typeof entry.model === 'string' && entry.model.trim()) {
            return {
              model: entry.model.trim(),
              effort: typeof entry.effort === 'string' ? entry.effort.trim().toLowerCase() : '',
            };
          }
        }
        return null;
      };
      const addSeen = (k) => {
        const s = String(k ?? '').trim();
        if (!s) return;
        seenKeys.add(s);
        if (typeof ctx.canonicalV2Key === 'function') {
          const ck = String(ctx.canonicalV2Key(s) || '').trim();
          if (ck) seenKeys.add(ck);
        }
      };
      for (const [key, st] of ctx.socialV2.conversations) {
        addSeen(key);
        const wakeTimes = Array.isArray(st.wakeTimes) ? st.wakeTimes : [];
        const wakesLastMinute = wakeTimes.filter((t) => nowTs - t < 60000).length;
        const wakesLastHour = wakeTimes.filter((t) => nowTs - t < 3600000).length;
        const wakeOverride = typeof ctx.resolveSessionWakeOverrideV2 === 'function' ? ctx.resolveSessionWakeOverrideV2(key) : null;
        list.push({
          key,
          wakeConfig: st.wakeConfig,
          sessionWakePreset: wakeOverride?.preset || '',
          modelOverride: resolveModelOv(key),
          unreadCount: st.unread.length,
          recentCount: st.recentMessages.length,
          lastWakeReason: st.lastWakeReason,
          lastAiReplyAt: st.lastAiReplyAt,
          noActionCount: st.wakeConfig.noActionCount || 0,
          wakesLastMinute,
          wakesLastHour,
          mutedUntil: st.mutedUntil > nowTs ? st.mutedUntil : 0,
          postMuteWaitExplicitAt: Boolean(st.postMuteWaitExplicitAt),
        });
      }
      // 重启桥接后尚未收到新消息的白名单群与已配置单群预设的群也需在监控列表可见，方便随时原地切换档位
      const candidateGroupKeys = [];
      const normalizeAllowGroup = (raw) => {
        const s = String(raw ?? '').trim();
        if (!s || s === '*') return '';
        let m = /^(qq|wechat):group:(\S+)$/i.exec(s);
        if (m) return `${m[1].toLowerCase()}:group:${m[2]}`;
        m = /^(qq|wechat):(\d+)$/i.exec(s);
        if (m) return `${m[1].toLowerCase()}:group:${m[2]}`;
        m = /^group:(\S+)$/i.exec(s);
        const bareId = m ? m[1] : (/^\d+$/.test(s) ? s : '');
        if (!bareId) return '';
        const cand = typeof ctx.canonicalV2Key === 'function'
          ? String(ctx.canonicalV2Key(`group:${bareId}`) || '').trim()
          : '';
        if (/^(?:qq|wechat):group:/i.test(cand)) return cand;
        return `qq:group:${bareId}`;
      };
      for (const g of (Array.isArray(ctx.cfg?.allow?.groups) ? ctx.cfg.allow.groups : [])) {
        const gk = normalizeAllowGroup(g);
        if (gk) candidateGroupKeys.push(gk);
      }
      const overridesObj = ctx.cfg.socialV2?.wake?.sessionWakeOverrides;
      if (overridesObj && typeof overridesObj === 'object') {
        for (const rawK of Object.keys(overridesObj)) {
          const ck = typeof ctx.canonicalV2Key === 'function'
            ? String(ctx.canonicalV2Key(rawK) || '').trim()
            : String(rawK || '').trim();
          if (/^(?:(?:qq|wechat):)?group:\S+$/i.test(ck)) candidateGroupKeys.push(ck);
        }
      }
      for (const gKey of candidateGroupKeys) {
        if (seenKeys.has(gKey)) continue;
        addSeen(gKey);
        const wakeOverride = typeof ctx.resolveSessionWakeOverrideV2 === 'function' ? ctx.resolveSessionWakeOverrideV2(gKey) : null;
        const wakeConfig = typeof ctx.defaultWakeConfigV2 === 'function'
          ? ctx.defaultWakeConfigV2(gKey)
          : {
              mode: 'diving',
              triggers: {
                atMention: true,
                nameMention: true,
                poke: true,
                probability: Number(ctx.cfg.socialV2?.wake?.recommendedProbability ?? 0.05) || 0,
              },
            };
        list.push({
          key: gKey,
          wakeConfig,
          sessionWakePreset: wakeOverride?.preset || '',
          modelOverride: resolveModelOv(gKey),
          unreadCount: 0,
          recentCount: 0,
          lastWakeReason: '',
          lastAiReplyAt: 0,
          noActionCount: 0,
          wakesLastMinute: 0,
          wakesLastHour: 0,
          mutedUntil: 0,
          postMuteWaitExplicitAt: false,
          idle: true,
        });
      }
      sendJson({
        ok: true,
        conversations: list,
        sessionWakeOverrides: ctx.cfg.socialV2?.wake?.sessionWakeOverrides || {},
        sessionModelOverrides,
        globalModel: {
          model: globalModelName,
          effort: globalEffortName,
        },
        limits: {
          maxWakePerMinute: Number(ctx.cfg.socialV2?.wake?.maxWakePerMinute) || 0,
          maxWakePerHour: Number(ctx.cfg.socialV2?.wake?.maxWakePerHour) || 0,
          recommendedProbability: Number(ctx.cfg.socialV2?.wake?.recommendedProbability ?? 0.05) || 0,
          lockAgentWakeOverride: ctx.cfg.socialV2?.wake?.lockAgentWakeOverride !== false,
        },
      });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/wake-quota-reset') {
      const body = await readBody();
      const key = String(body?.key ?? '').trim();
      let st = ctx.socialV2.conversations.get(key);
      if (!st && typeof ctx.canonicalV2Key === 'function') {
        const ck = String(ctx.canonicalV2Key(key) || '').trim();
        if (ck) st = ctx.socialV2.conversations.get(ck);
      }
      if (!st) {
        sendJson({ ok: true, key, alreadyZero: true });
        return true;
      }
      st.wakeTimes = [];
      if (st.rateLimitRetryTimer) {
        clearTimeout(st.rateLimitRetryTimer);
        st.rateLimitRetryTimer = null;
      }
      ctx.saveSocialV2State();
      ctx.log(`[reserved2] 控制台已清零 ${key} 本小时唤醒频率计数`);
      sendJson({ ok: true, key });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/wake') {
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      const reason = String(body.reason ?? 'admin').trim() || 'admin';
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (ctx.currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return true; }
      const target = validateRouteSessionTarget(key, body.platform ?? body.channel, ctx);
      if (!target.ok) { sendJson({ ok: false, error: target.error }, target.status); return true; }
      const { kind, id, platform } = target;
      const resolvedKey = target.key || key;
      if (!ctx.modeAllowed(resolvedKey, kind, id, ctx.cfg, ctx.currentMode, platform)) {
        sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
        return true;
      }
      const st = ctx.getSocialV2State(resolvedKey);
      if (st.pendingWakeTimer) {
        clearTimeout(st.pendingWakeTimer);
        st.pendingWakeTimer = null;
      }
      // 第一次唤醒必须走 bootstrap：那条 prompt 里带着「二代协议说明 + 操作者为这个会话
      // 预写的初始提示词（群环境/氛围）」。若用手动唤醒的 admin 文案顶掉它，这个会话就
      // 永远拿不到引导 —— 而 bootstrapSent 一旦置真，后续再也不会补发。
      const firstWake = !st.bootstrapSent;
      if (firstWake) st.bootstrapSent = true;
      const effectiveReason = firstWake ? 'bootstrap' : reason;
      ctx.saveSocialV2State();
      // 和其它唤醒入口保持一致：sendWakePromptV2 是异步的，这里不 await（不能让 HTTP 回复
      // 等一个可能卡几十秒的模型回合），但必须挂 catch。裸调用一旦 reject 就是
      // unhandledRejection：Node 会打警告甚至按配置退出进程，而 HTTP 那边已经回了 {ok:true}，
      // 表面上"唤醒成功"，实际上谁也不知道它失败了。
      void ctx.sendWakePromptV2(resolvedKey, effectiveReason).catch((error) => ctx.log(`[reserved2] 手动唤醒异常 ${resolvedKey}:`, error?.message ?? error));
      ctx.log(`控制台：手动唤醒 ${resolvedKey}（${effectiveReason}${firstWake && reason !== effectiveReason ? `，首次唤醒，请求原因 ${reason} 已升级为 bootstrap` : ''}）`);
      sendJson({ ok: true, key: resolvedKey, reason: effectiveReason, requestedReason: reason, firstWake });
      return true;
    }
    // 操作者预写的「会话初始提示词」：控制台专用（AI 既读不到也改不了 —— adminOnlyV2Paths）。
    // 内容只在该会话**首次唤醒**（bootstrap）时注入一次，见 buildWakePromptV2。
    if (url.pathname === '/api/socialV2/initial-prompt' && (req.method === 'GET' || req.method === 'POST')) {
      if (req.method === 'GET') {
        const key = String(url.searchParams.get('key') ?? '').trim();
        if (!key) {
          const entries = [...ctx.initialPrompts.entries()]
            .map(([entryKey, entry]) => ({
              key: entryKey,
              chars: entry.text.length,
              createdAt: entry.createdAt || 0,
              updatedAt: entry.updatedAt || 0,
              preview: entry.text.replace(/\s+/g, ' ').slice(0, 80)
            }))
            .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
          sendJson({ ok: true, entries, maxChars: ctx.initialPromptMaxChars(), writable: ctx.initialPromptsWritable });
          return true;
        }
        const canonical = ctx.canonicalV2Key(key);
        if (!canonical) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return true; }
        const entry = ctx.initialPrompts.get(canonical) ?? null;
        sendJson({
          ok: true,
          key: canonical,
          exists: !!entry,
          text: entry?.text ?? '',
          createdAt: entry?.createdAt || 0,
          updatedAt: entry?.updatedAt || 0,
          maxChars: ctx.initialPromptMaxChars(),
          writable: ctx.initialPromptsWritable
        });
        return true;
      }
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      const explicitDelete = body.delete === true;
      // 只接受 { key, text: string } 或 { key, delete: true }：
      // 缺 text 时不当作"清空"（否则一次漏字段的调用就把操作者写的内容删了）。
      if (!explicitDelete && typeof body.text !== 'string') {
        sendJson({ ok: false, error: 'text 必须是字符串（留空表示删除），或用 delete:true 显式删除' }, 400);
        return true;
      }
      const result = ctx.setInitialPrompt(key, explicitDelete ? '' : body.text);
      if (!result.ok) { sendJson({ ok: false, error: result.error }, result.statusCode ?? 400); return true; }
      ctx.log(`控制台：${result.deleted ? '已删除' : '已保存'}会话初始提示词 ${result.key}${result.deleted ? '' : `（${result.chars} 字符，仅首次唤醒注入）`}`);
      sendJson({
        ok: true,
        key: result.key,
        deleted: result.deleted,
        chars: result.chars,
        exists: !!result.entry,
        updatedAt: result.entry?.updatedAt || 0,
        maxChars: ctx.initialPromptMaxChars()
      });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/send-burst') {
      const body = await readBody();
      const rawKey = String(body.key ?? '').trim();
      const key = typeof ctx.canonicalV2Key === 'function' ? (ctx.canonicalV2Key(rawKey) || rawKey) : rawKey;
      let rawMessages = body.messages;
      if (typeof rawMessages === 'string') {
        const trimmed = rawMessages.trim();
        if (trimmed.startsWith('[')) {
          try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) rawMessages = parsed.map(String);
          } catch {}
        } else if (trimmed.startsWith('"')) {
          // 兼容模型把单条消息序列化成 JSON 字符串的情况，例如 "\"你好\"" → "你好"。
          try {
            const parsed = JSON.parse(trimmed);
            if (typeof parsed === 'string') rawMessages = parsed;
            else if (Array.isArray(parsed)) rawMessages = parsed.map(String);
          } catch {}
        }
      }
      let messages = Array.isArray(rawMessages)
        ? rawMessages.map((m) => String(m ?? '').trim()).filter(Boolean)
        : (typeof rawMessages === 'string' ? [String(rawMessages).trim()].filter(Boolean) : []);
      const replyToMessageId = body.replyToMessageId;
      const optKaomoji = typeof body.kaomoji === 'string' ? body.kaomoji.trim() : '';
      if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
        sendJson({ ok: false, error: 'qq_send_burst 暂不支持引用，请使用 qq_reply' }, 400);
        return true;
      }
      if (!key || !messages.length) {
        sendJson({ ok: false, error: 'key 和 messages 不能为空' }, 400);
        return true;
      }
      const sendCfgBurst = ctx.cfg.socialV2?.send ?? {};
      if (sendCfgBurst.burstEnabled === false && messages.length > 1) {
        sendJson({ ok: false, error: '已禁用多条发送，请合并为一条消息' }, 403);
        return true;
      }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token']) {
        const boundIdent = typeof ctx.resolveAgentTokenIdentity === 'function' ? ctx.resolveAgentTokenIdentity(req.headers['x-agent-token']) : null;
        const scopeCheck = evaluateScopedMcpAccess({
          boundKey: boundIdent?.key || '',
          requestedKey: key,
          toolName: 'qq_send_burst',
          scopedReadOnlyMcp: ctx.cfg.socialV2?.fastPath?.scopedReadOnlyMcp === true,
          canonicalizeKey: ctx.canonicalV2Key,
        });
        if (!scopeCheck.allowed) { sendJson({ ok: false, error: scopeCheck.reason, code: scopeCheck.code }, scopeCheck.status); return true; }
      }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('sendBurst')) { sendJson({ ok: false, error: '工具未启用：qq_send_burst' }, 403); return true; }
      if (ctx.currentMode !== 'reserved2') {
        sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403);
        return true;
      }
      if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: 'reserved2 模式发送必须携带 agent token' }, 403); return true; }
      const target = validateRouteSessionTarget(key, body.platform ?? body.channel, ctx);
      if (!target.ok) {
        sendJson({ ok: false, error: target.error }, target.status);
        return true;
      }
      const { kind, id, platform } = target;
      if (!ctx.modeAllowed(key, kind, id, ctx.cfg, ctx.currentMode, platform)) {
        sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
        return true;
      }
      if (ctx.shouldBlockSilentReply(key)) {
        sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403);
        return true;
      }
      if (kind === 'group') {
        const pText = ctx.botPermissions.evaluate({ action: 'sendText', actorRole: 'autonomous', groupId: String(id), sessionKey: key, commit: true });
        if (!pText.allowed) { sendJson({ ok: false, error: pText.reason }, 403); return true; }
      }
      const sendCfg = ctx.cfg.socialV2?.send ?? {};
      const maxMsgs = Math.max(1, Number(sendCfg.burstMaxMessages) || 8);
      const maxChars = Math.max(1, Number(sendCfg.maxMessageChars) || 500);
      if (messages.length > maxMsgs) {
        sendJson({ ok: false, error: `最多发送 ${maxMsgs} 条` }, 400);
        return true;
      }
      for (const msg of messages) {
        if (msg.length > maxChars) {
          sendJson({ ok: false, error: `单条消息不能超过 ${maxChars} 字` }, 400);
          return true;
        }
        const guardRes = evaluateReplyGuard(msg, { shouldAudit: true, hasKnownTokenFragment: ctx.hasKnownTokenFragment });
        if (!guardRes.allowed || SENSITIVE_RE.test(msg)) {
          sendJson({ ok: false, error: `消息含敏感信息或内部指令片段（${guardRes.reason || '安全拦截'}），已阻止发送` }, 403);
          return true;
        }
      }
      const st = ctx.getSocialV2State(key);
      if (messages.some((m) => /\[sleep\]/i.test(String(m || '')))) {
        ctx.onOwnerRawSleepTagV2?.(key);
      }
      messages = messages.map((m) => stripHiddenProactiveTags(m)).filter(Boolean);
      if (messages.length === 0) {
        ctx.saveSocialV2State();
        sendJson({ ok: true, key, sent: 0, failed: 0, skippedByHiddenTag: true });
        return true;
      }
      const kaomojiCfg = normalizeKaomojiConfig(ctx.cfg.socialV2?.kaomoji ?? DEFAULT_KAOMOJI_CONFIG);
      let kaomojiApplied = '';
      let kaomojiSkippedByProbability = false;
      const hasBurstKaomojiPlaceholder = messages.some((m) => /\{\{\s*k\s*[:：]/i.test(m));
      if (!kaomojiCfg.enabled) {
        messages = messages.map((m) => {
          const noPh = stripKaomojiPlaceholders(m);
          const stripped = stripKaomojiFromText(noPh);
          return stripped || noPh;
        }).filter(Boolean);
        if (messages.length === 0) {
          sendJson({ ok: true, key, sent: 0, failed: 0, skippedByKaomojiDisabled: true });
          return true;
        }
      } else if (hasBurstKaomojiPlaceholder || (optKaomoji && messages.length > 0)) {
        const kaomojiGate = evaluateKaomojiTurnGate(st, kaomojiCfg);
        if (!kaomojiGate.allowed) {
          kaomojiSkippedByProbability = true;
          if (hasBurstKaomojiPlaceholder) {
            messages = messages.map((m) => stripKaomojiPlaceholders(m)).filter(Boolean);
            if (messages.length === 0) {
              sendJson({ ok: true, key, sent: 0, failed: 0, kaomojiSkippedByProbability: true });
              return true;
            }
          }
        } else {
          if (hasBurstKaomojiPlaceholder) {
            messages = messages.map((m) => replaceKaomojiPlaceholders(m));
          }
          if (optKaomoji && messages.length > 0 && !hasBurstKaomojiPlaceholder) {
            const picked = pickKaomojiSample(optKaomoji);
            if (picked) {
              const lastIdx = messages.length - 1;
              const lastText = messages[lastIdx];
              if (!lastText.includes(picked) && (lastText.length + 1 + picked.length) <= maxChars) {
                messages[lastIdx] = `${lastText} ${picked}`;
                kaomojiApplied = picked;
              }
            }
          }
        }
      }
      const now = Date.now();
      try {
        const maxPerMinute = Number(sendCfg.maxSendPerMinute) || 0;
        const maxPerHour = Number(sendCfg.maxSendPerHour) || 0;
        const recentMinute = (st.sendTimes || []).filter((t) => now - t < 60000).length;
        const recentHour = (st.sendTimes || []).filter((t) => now - t < 3600000).length;
        if ((maxPerMinute > 0 && recentMinute + messages.length > maxPerMinute) || (maxPerHour > 0 && recentHour + messages.length > maxPerHour)) {
          sendJson({ ok: false, error: '发送频率超限，请稍后再试' }, 429);
          return true;
        }
        // 先预占发送额度，避免并发绕过限频
        for (let i = 0; i < messages.length; i++) st.sendTimes.push(now);
        if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
        const delays = ctx.computeGapsV2(messages, 'auto', undefined, undefined, sendCfg);
        const useFastReturnBurst = sendCfg.fastReturnAfterFirst !== false;
        let firstSentAt = 0;
        const sentMessages = await ctx.sendMessagesV2(key, messages, delays, null, null, {
          onFirstBubbleSent: (at) => { firstSentAt = at; },
          returnAfterFirst: useFastReturnBurst,
          onTailBubbleSent: (msg, msgIdStr) => {
            const single = [msg];
            single.messageIds = [msgIdStr];
            ctx.recordSentMessagesV2(key, single);
          },
          onTailBubbleFailed: () => {
            const idx = st.sendTimes.indexOf(now);
            if (idx >= 0) st.sendTimes.splice(idx, 1);
            ctx.saveSocialV2State();
          },
        });
        ctx.recordSentMessagesV2(key, sentMessages);
        const queuedTailBurst = sentMessages?.tailScheduled ? (Number(sentMessages.queuedTailCount) || 0) : 0;
        const acceptedBurstCount = sentMessages.length + queuedTailBurst;
        st.lastAiReplyAt = firstSentAt || Date.now();
        st.lastActionAt = st.lastAiReplyAt;
        st.wakeConfig.noActionCount = 0;
        ctx.saveSocialV2State();
        ctx.log(`[reserved2] 工具分条发送 ${key}: 成功 ${acceptedBurstCount}/${messages.length} 条${queuedTailBurst > 0 ? `（首条已送达，余 ${queuedTailBurst} 条后台保序连发）` : ''}`);
        ctx.appendActivity(`${key} [reserved2] 工具分条发送：成功 ${acceptedBurstCount}/${messages.length} 条`);
        if (acceptedBurstCount > 0) ctx.scheduleReplyCheckV2(key);
        const burstHint = messages.length >= 3 ? '你已经连发了多条，确认是必要的吗？真人很少一口气补完。' : undefined;
        const spaceWarn = ctx.findCjkSpaceWarning(messages);
        const splitWarn = ctx.findSplitBoundaryWarning(messages);
        sendJson({ ok: true, key, sent: acceptedBurstCount, failed: messages.length - acceptedBurstCount, ...(queuedTailBurst > 0 ? { firstBubbleSent: true, queuedTail: queuedTailBurst } : {}), ...(burstHint ? { hint: burstHint } : {}), ...(spaceWarn ? { warn: spaceWarn } : {}), ...(splitWarn ? { splitWarn } : {}) });
      } catch (error) {
        if (error?.sent?.length) {
          ctx.recordSentMessagesV2(key, error.sent);
          ctx.log(`[reserved2] 工具分条发送部分成功 ${error.sent.length}/${messages.length} 条，已记录已发消息`);
        }
        // 失败/未发出的消息回滚预占的发送额度，避免假 429。
        const sentCount = Array.isArray(error?.sent) ? error.sent.length : 0;
        const failedCount = Math.max(0, messages.length - sentCount);
        for (let i = 0; i < failedCount; i++) {
          const idx = st.sendTimes.indexOf(now);
          if (idx >= 0) st.sendTimes.splice(idx, 1);
        }
        if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
        ctx.saveSocialV2State();
        sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/send-message') {
      const body = await readBody();
      const rawKey = String(body.key ?? '').trim();
      const key = typeof ctx.canonicalV2Key === 'function' ? (ctx.canonicalV2Key(rawKey) || rawKey) : rawKey;
      let rawMessages = body.messages;
      if (typeof rawMessages === 'string') {
        const trimmed = rawMessages.trim();
        // 兼容模型把数组序列化成 JSON 字符串传入的情况，例如 "[...]"。
        if (trimmed.startsWith('[')) {
          try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) rawMessages = parsed.map(String);
          } catch {}
        } else if (trimmed.startsWith('"')) {
          // 兼容模型把单条消息序列化成 JSON 字符串的情况，例如 "\"你好\"" → "你好"。
          try {
            const parsed = JSON.parse(trimmed);
            if (typeof parsed === 'string') rawMessages = parsed;
            else if (Array.isArray(parsed)) rawMessages = parsed.map(String);
          } catch {}
        }
      }
      const isRawString = typeof rawMessages === 'string';
      let messages = Array.isArray(rawMessages)
        ? rawMessages.map((m) => String(m ?? '').trim()).filter(Boolean)
        : (isRawString ? [String(rawMessages).trim()].filter(Boolean) : []);
      const replyToMessageId = body.replyToMessageId;
      const atUserId = body.atUserId ?? null;
      const optKaomoji = typeof body.kaomoji === 'string' ? body.kaomoji.trim() : '';
      // 二代不再按空格自动分条：字符串就是一条消息，数组模式原样使用调用方间隔。
      // 旧写法是 `(isRawString && messages.length > 1) ? 'auto' : ...` —— 上面 messages 的构造
      // 保证 isRawString 为真时 length 恒为 1，这个分支永远不可达，留着只会让人以为
      // "字符串多段时有特殊间隔策略"。
      const gapMode = (body.gapMode === 'fixed' || body.gapMode === 'byLength') ? body.gapMode : 'auto';
      const gapMs = Number(body.gapMs);
      const gaps = Array.isArray(body.gaps) ? body.gaps.map(Number) : [];
      if (!key || !messages.length) {
        sendJson({ ok: false, error: 'key 和 messages 不能为空' }, 400);
        return true;
      }
      const sendCfgBurst = ctx.cfg.socialV2?.send ?? {};
      if (sendCfgBurst.burstEnabled === false && messages.length > 1) {
        sendJson({ ok: false, error: '已禁用多条发送，请合并为一条消息' }, 403);
        return true;
      }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token']) {
        const boundIdent = typeof ctx.resolveAgentTokenIdentity === 'function' ? ctx.resolveAgentTokenIdentity(req.headers['x-agent-token']) : null;
        const scopeCheck = evaluateScopedMcpAccess({
          boundKey: boundIdent?.key || '',
          requestedKey: key,
          toolName: 'qq_send_message',
          scopedReadOnlyMcp: ctx.cfg.socialV2?.fastPath?.scopedReadOnlyMcp === true,
          canonicalizeKey: ctx.canonicalV2Key,
        });
        if (!scopeCheck.allowed) { sendJson({ ok: false, error: scopeCheck.reason, code: scopeCheck.code }, scopeCheck.status); return true; }
      }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('sendMessage')) { sendJson({ ok: false, error: '工具未启用：qq_send_message' }, 403); return true; }
      if (ctx.currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return true; }
      if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: 'reserved2 模式发送必须携带 agent token' }, 403); return true; }
      const target = validateRouteSessionTarget(key, body.platform ?? body.channel, ctx);
      if (!target.ok) { sendJson({ ok: false, error: target.error }, target.status); return true; }
      const { kind, id, platform } = target;
      if (!ctx.modeAllowed(key, kind, id, ctx.cfg, ctx.currentMode, platform)) {
        sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
        return true;
      }
      if (kind === 'private' && atUserId) {
        sendJson({ ok: false, error: '私聊不需要 @' }, 400);
        return true;
      }
      if (ctx.shouldBlockSilentReply(key)) {
        sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403);
        return true;
      }
      if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '' && !/^-?[1-9]\d*$/.test(String(replyToMessageId).trim())) {
        sendJson({ ok: false, error: 'replyToMessageId 必须是非零整数（消息 id 可能为负数）' }, 400);
        return true;
      }
      const sendCfg = ctx.cfg.socialV2?.send ?? {};
      const maxMsgs = Math.max(1, Number(sendCfg.burstMaxMessages) || 8);
      const maxChars = Math.max(1, Number(sendCfg.maxMessageChars) || 500);
      if (messages.length > maxMsgs) {
        sendJson({ ok: false, error: `最多发送 ${maxMsgs} 条` }, 400);
        return true;
      }
      for (const msg of messages) {
        if (msg.length > maxChars) {
          sendJson({ ok: false, error: `单条消息不能超过 ${maxChars} 字` }, 400);
          return true;
        }
        const guardRes = evaluateReplyGuard(msg, { shouldAudit: true, hasKnownTokenFragment: ctx.hasKnownTokenFragment });
        if (!guardRes.allowed || SENSITIVE_RE.test(msg)) {
          sendJson({ ok: false, error: `消息含敏感信息或内部指令片段（${guardRes.reason || '安全拦截'}），已阻止发送` }, 403);
          return true;
        }
      }
      if (kind === 'group') {
        const pText = ctx.botPermissions.evaluate({ action: 'sendText', actorRole: 'autonomous', groupId: String(id), sessionKey: key, commit: true });
        if (!pText.allowed) { sendJson({ ok: false, error: pText.reason }, 403); return true; }
        if (atUserId) {
          const pAt = ctx.botPermissions.evaluate({ action: 'atMention', actorRole: 'autonomous', groupId: String(id), atCount: 1, sessionKey: key, commit: true });
          if (!pAt.allowed) { sendJson({ ok: false, error: pAt.reason }, 403); return true; }
        }
      }
      const st = ctx.getSocialV2State(key);
      if (messages.some((m) => /\[sleep\]/i.test(String(m || '')))) {
        ctx.onOwnerRawSleepTagV2?.(key);
      }
      messages = messages.map((m) => stripHiddenProactiveTags(m)).filter(Boolean);
      if (messages.length === 0) {
        let autoMarkedRead = false;
        let markedCount = 0;
        if (body.throughSeq !== undefined && body.throughSeq !== null) {
          try {
            const reqSeq = ctx.requestedReadThroughSeqV2(st, body, !!req.headers['x-agent-token']);
            markedCount = ctx.acknowledgeMessagesV2(st, reqSeq);
            const canAutoFinish = !(ctx.isSleepingConfigV2(st.wakeConfig) && ctx.preSleepWaitBlockedV2(st, key));
            if (canAutoFinish) {
              if (!st.wakeConfig.infinite && !st.wakeConfig.sleepUntil) st.wakeConfig.infinite = true;
              ctx.ensureWakeableV2(st, { key });
              st.wakeConfig.confirmedAt = Date.now();
              st.wakeConfig.confirmedBy = 'send_message_hidden_tag_skip';
              ctx.cancelReplyCheckV2(key);
              ctx.markReadCalledKeys.add(key);
              autoMarkedRead = true;
            }
          } catch {}
        }
        ctx.saveSocialV2State();
        sendJson({ ok: true, key, sent: 0, failed: 0, skippedByHiddenTag: true, markedRead: autoMarkedRead, markedCount });
        return true;
      }
      // 先做颜文字门控与 {{k:...}} 占位符展开/清理，再计算字数间隔与预占发送额度。
      const kaomojiCfg = normalizeKaomojiConfig(ctx.cfg.socialV2?.kaomoji ?? DEFAULT_KAOMOJI_CONFIG);
      let kaomojiApplied = '';
      let kaomojiSkippedByProbability = false;
      const hasMsgKaomojiPlaceholder = messages.some((m) => /\{\{\s*k\s*[:：]/i.test(m));
      if (!kaomojiCfg.enabled) {
        messages = messages.map((m) => {
          const noPh = stripKaomojiPlaceholders(m);
          const stripped = stripKaomojiFromText(noPh);
          return stripped || noPh;
        }).filter(Boolean);
        if (messages.length === 0) {
          sendJson({ ok: true, key, sent: 0, failed: 0, skippedByKaomojiDisabled: true });
          return true;
        }
      } else if (hasMsgKaomojiPlaceholder || (optKaomoji && messages.length > 0)) {
        const kaomojiGate = evaluateKaomojiTurnGate(st, kaomojiCfg);
        if (!kaomojiGate.allowed) {
          kaomojiSkippedByProbability = true;
          if (hasMsgKaomojiPlaceholder) {
            messages = messages.map((m) => stripKaomojiPlaceholders(m)).filter(Boolean);
            if (messages.length === 0) {
              sendJson({ ok: true, key, sent: 0, failed: 0, kaomojiSkippedByProbability: true });
              return true;
            }
          }
        } else {
          if (hasMsgKaomojiPlaceholder) {
            messages = messages.map((m) => replaceKaomojiPlaceholders(m));
          }
          if (optKaomoji && messages.length > 0 && !hasMsgKaomojiPlaceholder) {
            const picked = pickKaomojiSample(optKaomoji);
            if (picked) {
              const lastIdx = messages.length - 1;
              const lastText = messages[lastIdx];
              if (!lastText.includes(picked) && (lastText.length + 1 + picked.length) <= maxChars) {
                messages[lastIdx] = `${lastText} ${picked}`;
                kaomojiApplied = picked;
              }
            }
          }
        }
      }
      const delays = ctx.computeGapsV2(messages, gapMode, gapMs, gaps, sendCfg);
      const now = Date.now();
      const maxPerMinute = Number(sendCfg.maxSendPerMinute) || 0;
      const maxPerHour = Number(sendCfg.maxSendPerHour) || 0;
      const recentMinute = (st.sendTimes || []).filter((t) => now - t < 60000).length;
      const recentHour = (st.sendTimes || []).filter((t) => now - t < 3600000).length;
      if ((maxPerMinute > 0 && recentMinute + messages.length > maxPerMinute) || (maxPerHour > 0 && recentHour + messages.length > maxPerHour)) {
        sendJson({ ok: false, error: '发送频率超限，请稍后再试' }, 429);
        return true;
      }
      // 先预占发送额度，避免并发绕过限频
      for (let i = 0; i < messages.length; i++) st.sendTimes.push(now);
      if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
      let quotedInfo = null;
      let actualReplyToMessageId = replyToMessageId;
      if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
        const resolved = await ctx.resolveReplyTargetV2(st, kind, id, String(replyToMessageId).trim(), platform);
        if (!resolved) {
          // 引用解析失败：回滚已预占的发送额度
          for (let i = 0; i < messages.length; i++) {
            const idx = st.sendTimes.indexOf(now);
            if (idx >= 0) st.sendTimes.splice(idx, 1);
          }
          ctx.saveSocialV2State();
          sendJson({ ok: false, error: '无法解析被引用消息，请确认 message id 正确且属于当前会话（可用 qq_get_message_detail 查看）' }, 400);
          return true;
        }
        quotedInfo = resolved.info;
        actualReplyToMessageId = resolved.messageId;
      }
      const reqAffDelta = parseOptionalFiniteNumber(body.affectionDelta);
      const reqTrustDelta = parseOptionalFiniteNumber(body.affectionTrustDelta);
      const reqIntimacyDelta = parseOptionalFiniteNumber(body.affectionIntimacyDelta);
      const hasAffDelta = reqAffDelta !== undefined && Math.abs(reqAffDelta) >= 0.05;
      const hasTrustDelta = reqTrustDelta !== undefined && Math.abs(reqTrustDelta) >= 0.05;
      const hasIntimacyDelta = reqIntimacyDelta !== undefined && Math.abs(reqIntimacyDelta) >= 0.05;
      const hasAffEvent = Boolean(String(body.affectionEmotionLabel || '').trim() || String(body.affectionMilestone || '').trim());
      const hasInlineAffection = Boolean(hasAffDelta || hasTrustDelta || hasIntimacyDelta || hasAffEvent);
      try {
        const useFastReturn = sendCfg.fastReturnAfterFirst !== false;
        const stickerDelayMs = Number.isFinite(Number(sendCfg.stickerGapMs))
          ? Math.min(3000, Math.max(0, Math.round(Number(sendCfg.stickerGapMs))))
          : 240;
        let sentStickerEntry = null;
        let stickerSkippedByProbability = false;
        let stickerGateProb = 1;
        let shouldSendSticker = false;
        let autoStickerPicked = false;
        const rawOptStickerId = typeof body.stickerId === 'string' ? body.stickerId.trim() : '';
        let effectiveStickerId = rawOptStickerId;
        if (effectiveStickerId && ctx.cfg.socialV2?.sticker?.enabled !== false && ctx.v2ToolEnabled('sendSticker')) {
          const stickerGate = evaluateStickerTurnGate(st, ctx.cfg.socialV2?.sticker?.sendProbability);
          stickerGateProb = stickerGate.probability;
          if (!stickerGate.allowed) {
            stickerSkippedByProbability = true;
            ctx.log(`[sticker] ${key} qq_send_message 附带表情 ${effectiveStickerId} 未命中发送概率 (${Math.round(stickerGate.probability * 100)}%)，已按硬门控略过`);
          } else {
            shouldSendSticker = true;
          }
        } else if (
          !effectiveStickerId
          && isPlainObj(ctx.cfg.socialV2?.smartChime)
          && ctx.cfg.socialV2?.sticker?.enabled !== false
          && ctx.v2ToolEnabled('sendSticker')
        ) {
          const visibleStickers = typeof ctx.getVisibleStickerEntries === 'function'
            ? ctx.getVisibleStickerEntries(ctx.stickerEntries, key)
            : filterStickerEntries(ctx.stickerEntries, { includeBuiltin: ctx.cfg.socialV2?.sticker?.includeBuiltinStickers !== false, currentKey: key });
          const pickedSticker = pickContextualAutoSticker({
            kind,
            config: ctx.cfg.socialV2.smartChime,
            stickerEntries: visibleStickers,
            replyText: messages.join(' '),
            recentMessages: st.recentMessages,
            lastStickerId: st.lastAutoStickerId || '',
          });
          if (pickedSticker?.id) {
            const stickerGate = evaluateStickerTurnGate(st, ctx.cfg.socialV2?.sticker?.sendProbability);
            stickerGateProb = stickerGate.probability;
            if (stickerGate.allowed) {
              effectiveStickerId = String(pickedSticker.id);
              st.lastAutoStickerId = effectiveStickerId;
              shouldSendSticker = true;
              autoStickerPicked = true;
            }
          }
        }
        const sendAndRecordTrailingSticker = async (inlineOnChain = false) => {
          if (stickerDelayMs > 0) await new Promise((r) => setTimeout(r, stickerDelayMs));
          const sRes = await ctx.sendStickerV2(key, effectiveStickerId, inlineOnChain ? { inlineOnCurrentChain: true, customDelayMs: 0 } : {});
          const entry = sRes.entry || { id: effectiveStickerId };
          const sLabel = entry?.desc || entry?.localNote || '表情包';
          st.recentMessages.push({
            messageId: sRes.messageId ? String(sRes.messageId) : null,
            sender: '我',
            text: truncateText(`[表情包:${sLabel}]`, 200),
            plain: truncateText(`[表情包:${sLabel}]`, 200),
            quoteTargetIsSelf: false,
            isOwner: false,
            ownerLabel: '',
            isSelf: true,
            media: [],
            hasMedia: false,
            forwardIds: [],
            hasForward: false,
            sticker: { id: entry?.id || effectiveStickerId, desc: entry?.desc || '', localNote: entry?.localNote || '' },
            time: Date.now(),
          });
          const rLim = Number(ctx.cfg.socialV2?.context?.recentLimit) || 100;
          if (st.recentMessages.length > rLim) st.recentMessages.splice(0, st.recentMessages.length - rLim);
          ctx.saveSocialV2State();
          return entry;
        };
        let sentMessages = null;
        let firstSentAt = 0;
        let autoVoiceResult = null;
        if (isPlainObj(ctx.cfg.socialV2?.smartChime)) {
          const canAutoSpeak = platform === 'qq'
            && ctx.cfg.socialV2?.voice?.enabled !== false
            && ctx.cfg.socialV2?.voice?.tts?.enabled === true
            && typeof ctx.speakVoiceV2 === 'function'
            && (kind !== 'group' || typeof ctx.botPermissions?.evaluate !== 'function' || ctx.botPermissions.evaluate({
              action: 'sendVoice',
              actorRole: 'autonomous',
              groupId: String(id),
              sessionKey: key,
              commit: false,
            }).allowed);
          const autoVoiceCheck = shouldConvertReplyToAutoVoice({
            kind,
            messages,
            config: ctx.cfg.socialV2.smartChime,
            ttsEnabled: canAutoSpeak,
            hasAt: Boolean(atUserId),
            hasReply: Boolean(actualReplyToMessageId),
          });
          if (autoVoiceCheck.convert) {
            try {
              const vRes = await ctx.speakVoiceV2(key, messages[0], {});
              if (vRes?.ok) {
                autoVoiceResult = vRes;
                sentMessages = [messages[0]];
              }
            } catch (vErr) {
              ctx.log(`[tts] ${key} 自动转语音降级为文字发送（${vErr?.message ?? vErr}）`);
            }
          }
        }
        if (!sentMessages) {
          sentMessages = await ctx.sendMessagesV2(key, messages, delays, actualReplyToMessageId, atUserId, {
            returnAfterFirst: useFastReturn,
            onFirstBubbleSent: (at) => { firstSentAt = at; },
            onTailBubbleSent: (msg, msgIdStr) => {
              const single = [msg];
              single.messageIds = [msgIdStr];
              ctx.recordSentMessagesV2(key, single);
            },
            onTailBubbleFailed: () => {
              const idx = st.sendTimes.indexOf(now);
              if (idx >= 0) st.sendTimes.splice(idx, 1);
              ctx.saveSocialV2State();
            },
            ...(useFastReturn && shouldSendSticker ? {
              afterTail: async () => {
                try {
                  await sendAndRecordTrailingSticker(true);
                } catch (sErr) {
                  ctx.log(`[reserved2] qq_send_message 附带表情 ${effectiveStickerId} 发送失败: ${sErr?.message ?? sErr}`);
                }
              },
            } : {}),
          });
        }
        if (!firstSentAt && sentMessages.length) firstSentAt = Date.now();
        if (hasInlineAffection && sentMessages.length > 0) {
          st.lastAffectionEvalAt = now;
        }
        if (!autoVoiceResult) {
          ctx.recordSentMessagesV2(key, sentMessages);
        }
        if (shouldSendSticker && sentMessages.length > 0) {
          if (sentMessages?.tailScheduled && useFastReturn) {
            sentStickerEntry = { id: effectiveStickerId, queued: true, ...(autoStickerPicked ? { autoPicked: true } : {}) };
          } else {
            try {
              sentStickerEntry = await sendAndRecordTrailingSticker();
              if (autoStickerPicked && sentStickerEntry && typeof sentStickerEntry === 'object') {
                sentStickerEntry = { ...sentStickerEntry, autoPicked: true };
              }
            } catch (sErr) {
              ctx.log(`[reserved2] qq_send_message 附带表情 ${effectiveStickerId} 发送失败: ${sErr?.message ?? sErr}`);
            }
          }
        }

        // 在推进已读水位前先锁存模型本轮真实可见水位与上一轮已读水位，用于群聊精确归属好感对象
        const preAckPrevReadSeq = Number.isSafeInteger(st.lastReadThroughSeq) ? st.lastReadThroughSeq : 0;
        const preAckVisibleSeq = typeof ctx.readThroughSeqV2 === 'function' ? ctx.readThroughSeqV2(st) : 0;
        let effectiveVisibleSeq = preAckVisibleSeq;

        let autoMarkedRead = false;
        let markedCount = 0;
        let markReadNote = '';
        if (body.throughSeq !== undefined && body.throughSeq !== null && sentMessages.length > 0) {
          try {
            const reqSeq = ctx.requestedReadThroughSeqV2(st, body, !!req.headers['x-agent-token']);
            if (Number.isSafeInteger(reqSeq) && reqSeq > 0) {
              effectiveVisibleSeq = preAckVisibleSeq > 0 ? Math.min(reqSeq, preAckVisibleSeq) : reqSeq;
            }
            markedCount = ctx.acknowledgeMessagesV2(st, reqSeq);
            const canAutoFinish = !(ctx.isSleepingConfigV2(st.wakeConfig) && ctx.preSleepWaitBlockedV2(st, key));
            if (canAutoFinish) {
              if (!st.wakeConfig.infinite && !st.wakeConfig.sleepUntil) st.wakeConfig.infinite = true;
              ctx.ensureWakeableV2(st, { key });
              st.wakeConfig.confirmedAt = Date.now();
              st.wakeConfig.confirmedBy = 'send_message_through_seq';
              ctx.cancelReplyCheckV2(key);
              ctx.markReadCalledKeys.add(key);
              autoMarkedRead = true;
            } else {
              markReadNote = '已推进已读水位，但群聊尚在沉睡前观察窗口内，暂未自动进入沉睡';
            }
          } catch (markErr) {
            // 隔离保护：文字消息已成功发出，绝不能因 throughSeq 传错（如误传 QQ messageId）返回 500 导致模型重发复读！
            markReadNote = String(markErr?.message ?? markErr);
            ctx.log(`[reserved2] qq_send_message 消息已发出，但顺带 throughSeq 校验未通过（不阻断发送）: ${markReadNote}`);
          }
        }

        let affectionApplied = null;
        if (
          sentMessages.length > 0
          && hasInlineAffection
          && typeof ctx.sqliteMemory?.applyAffectionDelta === 'function'
        ) {
          try {
            const tgt = resolveAffectionTargetFromSession(st, key, {
              target: body.affectionTarget,
              replyToMessageId,
              quotedInfo,
              atUserId,
              visibleThroughSeq: effectiveVisibleSeq,
              prevReadThroughSeq: preAckPrevReadSeq,
              reasonText: [body.affectionReason, body.affectionEmotionLabel, body.affectionMilestone].filter(Boolean).join(' '),
              outgoingText: messages.join(' '),
            });
            if (tgt.userId || tgt.nickname) {
              affectionApplied = ctx.sqliteMemory.applyAffectionDelta({
                groupId: tgt.groupId,
                userId: tgt.userId,
                nickname: tgt.nickname,
                delta: reqAffDelta !== undefined ? reqAffDelta : 0,
                trustDelta: reqTrustDelta,
                intimacyDelta: reqIntimacyDelta,
                emotionTag: String(body.affectionEmotionTag || '').trim().slice(0, 32),
                emotionLabel: String(body.affectionEmotionLabel || '').trim().slice(0, 40),
                milestone: String(body.affectionMilestone || '').trim().slice(0, 60),
                reason: String(body.affectionReason || '对话互动好感动态评估').slice(0, 100),
                isFriendlyBanter: Boolean(body.affectionFriendlyBanter),
                source: 'llm_turn',
              });
              st.lastAffectionEvalAt = now;
              if (affectionApplied?.ok && (Math.abs(affectionApplied.appliedDelta || 0) >= 0.05 || reqTrustDelta !== undefined || reqIntimacyDelta !== undefined)) {
                const sign = (affectionApplied.appliedDelta || 0) > 0 ? '+' : '';
                ctx.log(`[affection] ${key} ${affectionApplied.nickname}: 好感 ${affectionApplied.beforeScore} -> ${affectionApplied.afterScore} (${sign}${affectionApplied.appliedDelta ?? 0}), 信任=${affectionApplied.trust ?? 0}, 亲密=${affectionApplied.intimacy ?? 0}${affectionApplied.damperNote ? ` (${affectionApplied.damperNote})` : ''} [${affectionApplied.afterStage?.label}]`);
                try {
                  const ad = Number(affectionApplied.appliedDelta) || 0;
                  if (ad > 0) ctx.companionState?.nudgeMood?.({ dValence: Math.min(10, ad * 2), dArousal: 3, reason: `${affectionApplied.nickname || '群友'}聊得开心`, source: 'qq' });
                  else if (ad < 0 && !body.affectionFriendlyBanter) ctx.companionState?.nudgeMood?.({ dValence: Math.max(-14, ad * 2.5), dArousal: 4, reason: `${affectionApplied.nickname || '群友'}惹猫猫不爽`, source: 'qq' });
                } catch {}
              }
            } else if (tgt.ambiguous) {
              const candStr = (tgt.candidateNames || []).join('、');
              ctx.log(`[affection] ${key} 本轮群聊有多位成员发言（${candStr}）且未指定 affectionTarget，已跳过好感变更防加错对象`);
              affectionApplied = {
                ok: false,
                skipped: true,
                ambiguousTarget: true,
                candidates: tgt.candidateNames || [],
                note: `本轮群聊有多位成员发言（${candStr}），未传 affectionTarget 无法唯一确认对象，已跳过好感变更防加错人；如需补记请调用 qq_adjust_affection 并传 target`,
              };
            }
          } catch (affErr) {
            ctx.log(`[affection] ${key} 顺带调整好感度异常（不阻断发消息）: ${affErr?.message ?? affErr}`);
          }
        }

        const queuedTailCount = sentMessages?.tailScheduled ? (Number(sentMessages.queuedTailCount) || 0) : 0;
        const acceptedCount = sentMessages.length + queuedTailCount;
        st.lastAiReplyAt = firstSentAt || Date.now();
        st.lastActionAt = st.lastAiReplyAt;
        st.wakeConfig.noActionCount = 0;
        ctx.saveSocialV2State();
        ctx.log(`[reserved2] 工具统一发送 ${key}: 成功 ${acceptedCount}/${messages.length} 条${queuedTailCount > 0 ? `（首条已送达，余 ${queuedTailCount} 条后台保序连发）` : ''}${sentStickerEntry ? ' (+1表情)' : ''}${autoMarkedRead ? ` (一步标已读 ${markedCount} 条)` : ''}`);
        ctx.appendActivity(`${key} [reserved2] 工具统一发送：成功 ${acceptedCount}/${messages.length} 条${sentStickerEntry ? ' +表情' : ''}`);
        if (acceptedCount > 0 && !autoMarkedRead) ctx.scheduleReplyCheckV2(key);
        const burstHint = messages.length >= 3 ? '你已经连发了多条，确认是必要的吗？真人很少一口气补完。' : undefined;
        const spaceWarn = ctx.findCjkSpaceWarning(messages);
        const splitWarn = ctx.findSplitBoundaryWarning(messages);
        sendJson({
          ok: true,
          key,
          sent: acceptedCount,
          failed: messages.length - acceptedCount,
          ...(queuedTailCount > 0 ? { firstBubbleSent: true, queuedTail: queuedTailCount } : {}),
          ...(Array.isArray(sentMessages.messageIds) && sentMessages.messageIds.some(Boolean)
            ? { messageIds: sentMessages.messageIds.filter(Boolean) }
            : {}),
          delays,
          quoted: quotedInfo,
          ...(autoVoiceResult ? { autoVoice: true, voice: autoVoiceResult } : {}),
          ...(sentStickerEntry ? { sticker: sentStickerEntry } : {}),
          ...(stickerSkippedByProbability ? { stickerSkippedByProbability: true, stickerProbability: stickerGateProb } : {}),
          ...(kaomojiApplied ? { kaomoji: kaomojiApplied } : {}),
          ...(kaomojiSkippedByProbability ? { kaomojiSkippedByProbability: true, kaomojiProbability: kaomojiCfg.sendProbability } : {}),
          ...(affectionApplied ? {
            affection: affectionApplied.ambiguousTarget
              ? {
                  ok: false,
                  skipped: true,
                  ambiguousTarget: true,
                  candidates: affectionApplied.candidates,
                  note: affectionApplied.note,
                }
              : {
                  ok: affectionApplied.ok,
                  target: affectionApplied.nickname || affectionApplied.userId || '',
                  locked: Boolean(affectionApplied.locked),
                  appliedDelta: affectionApplied.appliedDelta ?? 0,
                  afterScore: affectionApplied.afterScore,
                  afterTrust: affectionApplied.trust,
                  afterIntimacy: affectionApplied.intimacy,
                  stage: affectionApplied.stage?.label || affectionApplied.afterStage?.label || '',
                  damped: Boolean(affectionApplied.damped),
                  damperNote: affectionApplied.damperNote || '',
                },
          } : {}),
          ...(autoMarkedRead ? {
            markedRead: true,
            markedCount,
            unreadCount: st.unread.length,
            turnCompleted: true,
            nextAction: '消息已发出且本轮已读收尾已一步完成，无需再调用 qq_mark_read，请仅输出单个句号「。」结束本轮（不要输出总结文字，也避免空输出触发引擎重试）。',
          } : (markedCount > 0 ? {
            waterMarkAdvanced: true,
            markedCount,
            unreadCount: st.unread.length,
          } : {})),
          ...(markReadNote ? { markReadSkipped: markReadNote } : {}),
          ...(burstHint ? { hint: burstHint } : {}),
          ...(spaceWarn ? { warn: spaceWarn } : {}),
          ...(splitWarn ? { splitWarn } : {}),
        });
      } catch (error) {
        if (error?.sent?.length) {
          ctx.recordSentMessagesV2(key, error.sent);
          ctx.log(`[reserved2] 工具统一发送部分成功 ${error.sent.length}/${messages.length} 条，已记录已发消息`);
        }
        // 失败/未发出的消息回滚预占的发送额度，避免假 429。
        const sentCount = Array.isArray(error?.sent) ? error.sent.length : 0;
        const failedCount = Math.max(0, messages.length - sentCount);
        for (let i = 0; i < failedCount; i++) {
          const idx = st.sendTimes.indexOf(now);
          if (idx >= 0) st.sendTimes.splice(idx, 1);
        }
        if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
        ctx.saveSocialV2State();
        sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/send-poke') {
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      const rawTargetInput = String(body.targetUserId ?? body.userId ?? body.qq ?? body.uid ?? body.to ?? '').trim();
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (ctx.currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return true; }
      if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: 'reserved2 模式发送拍一拍必须携带 agent token' }, 403); return true; }
      if (!ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (!ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (!ctx.v2ToolEnabled('sendPoke')) { sendJson({ ok: false, error: '工具未启用：qq_send_poke' }, 403); return true; }
      if (ctx.socialV2.paused) { sendJson({ ok: false, error: '二代 AI 已暂停，不能发送拍一拍' }, 403); return true; }
      const target = validateRouteSessionTarget(key, body.platform ?? body.channel, ctx);
      if (!target.ok) { sendJson({ ok: false, error: target.error }, target.status); return true; }
      const { kind, id, platform } = target;
      if (platform === 'wechat') {
        sendJson({ ok: false, error: '当前 PC 微信通道暂不支持发送拍一拍，请改用文字或表情互动' }, 400);
        return true;
      }
      if (!ctx.modeAllowed(key, kind, id, ctx.cfg, ctx.currentMode, platform)) {
        sendJson({ ok: false, error: '当前模式不允许操作该会话' }, 403);
        return true;
      }
      if (ctx.shouldBlockSilentReply(key)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许拍一拍' }, 403); return true; }
      const st = ctx.getSocialV2State(key);
      const targetBot = ctx.getBotForKey ? ctx.getBotForKey(key) : ctx.bot;
      let resolvedTargetUid = '';
      let resolvedDisplayName = '';
      if (kind === 'group') {
        const resolved = await resolveGroupPokeTargetUid(st, rawTargetInput, {
          ownerQq: ctx.cfg?.ownerQQ,
          targetBot,
          groupId: id,
        });
        if (!resolved.userId) {
          sendJson({ ok: false, error: resolved.error || 'targetUserId 必须是正整数 QQ 号或群内成员昵称' }, 400);
          return true;
        }
        resolvedTargetUid = resolved.userId;
        resolvedDisplayName = resolved.displayName || '';
      } else {
        const cleanPrivTarget = rawTargetInput.replace(/^@+/, '').trim();
        if (cleanPrivTarget && !/^[1-9]\d*$/.test(cleanPrivTarget)) {
          const peerMatched = /^(?:你|对方|auto|back|回拍|拍回去|主人|老大|管理员)$/i.test(cleanPrivTarget)
            || [...(st.recentMessages || [])].some((m) => m && !m.isSelf && String(m.sender || '').trim() === cleanPrivTarget);
          if (!peerMatched) {
            sendJson({ ok: false, error: 'targetUserId 必须是正整数 QQ 号' }, 400);
            return true;
          }
        }
        resolvedTargetUid = String(id);
      }
      const sendGuard = ctx.captureSendGuard(key, { ai: true });
      // 群聊必须确认目标确实是本群成员（私聊天然只有双方，无需校验）。
      if (kind === 'group') {
        const memberError = await ctx.assertGroupMember(id, resolvedTargetUid, platform);
        if (memberError) { sendJson({ ok: false, error: memberError }, 403); return true; }
      }
      if (kind === 'group') {
        const pPoke = ctx.botPermissions.evaluate({ action: 'sendPoke', actorRole: 'autonomous', groupId: String(id), sessionKey: key, commit: true });
        if (!pPoke.allowed) { sendJson({ ok: false, error: pPoke.reason }, 403); return true; }
      }
      const sendCfg = ctx.cfg.socialV2?.send ?? {};
      const now = Date.now();
      const maxPerMinute = Number(sendCfg.maxSendPerMinute) || 0;
      const maxPerHour = Number(sendCfg.maxSendPerHour) || 0;
      const recentMinute = (st.sendTimes || []).filter((t) => now - t < 60000).length;
      const recentHour = (st.sendTimes || []).filter((t) => now - t < 3600000).length;
      if ((maxPerMinute > 0 && recentMinute + 1 > maxPerMinute) || (maxPerHour > 0 && recentHour + 1 > maxPerHour)) {
        sendJson({ ok: false, error: '发送频率超限，请稍后再试' }, 429);
        return true;
      }
      st.sendTimes.push(now);
      if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
      try {
        sendGuard();
        if (ctx.shouldBlockSilentReply(key)) {
          const blocked = new Error('静默模式已开启，当前不允许拍一拍');
          blocked.statusCode = 403;
          throw blocked;
        }
        const pokeRes = await executeOneBotPoke(targetBot, {
          kind,
          groupId: id,
          userId: resolvedTargetUid,
        });
        st.lastActionAt = now;
        st.lastAiReplyAt = now;
        st.wakeConfig.noActionCount = 0;
        const canonKey = typeof ctx.canonicalV2Key === 'function' ? (ctx.canonicalV2Key(key) || key) : key;
        const sid = ctx.state?.sessions?.[canonKey] || ctx.state?.sessions?.[key];
        if (sid) ctx.sendToolSucceededSessions?.add(sid);
        const targetLabel = resolvedDisplayName ? `${resolvedDisplayName}(${resolvedTargetUid})` : resolvedTargetUid;
        const pokeText = kind === 'group'
          ? `[拍一拍] 我拍了拍 ${targetLabel}`
          : '[拍一拍] 我拍了拍你';
        st.recentMessages.push({
          messageId: null,
          sender: '我',
          text: pokeText,
          plain: pokeText,
          tail: pokeText,
          kind: 'poke',
          quoteTargetIsSelf: false,
          isOwner: false,
          ownerLabel: '',
          isSelf: true,
          media: [],
          hasMedia: false,
          forwardIds: [],
          hasForward: false,
          poke: { targetId: resolvedTargetUid, targetIsSelf: false, groupId: kind === 'group' ? String(id) : null },
          time: Date.now(),
        });
        const recentLimit = Number(ctx.cfg.socialV2?.context?.recentLimit) || 100;
        if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
        let autoMarkedRead = false;
        let markedCount = 0;
        let markReadNote = '';
        if (body.throughSeq !== undefined && body.throughSeq !== null && String(body.throughSeq).trim() !== '') {
          try {
            const reqSeq = ctx.requestedReadThroughSeqV2(st, body, !!req.headers['x-agent-token']);
            markedCount = ctx.acknowledgeMessagesV2(st, reqSeq);
            const canAutoFinish = !(ctx.isSleepingConfigV2(st.wakeConfig) && ctx.preSleepWaitBlockedV2(st, key));
            if (canAutoFinish) {
              if (!st.wakeConfig.infinite && !st.wakeConfig.sleepUntil) st.wakeConfig.infinite = true;
              ctx.ensureWakeableV2(st, { key });
              st.wakeConfig.confirmedAt = Date.now();
              st.wakeConfig.confirmedBy = 'send_poke_through_seq';
              ctx.cancelReplyCheckV2(key);
              ctx.markReadCalledKeys.add(key);
              autoMarkedRead = true;
            } else {
              markReadNote = '已推进已读水位，但群聊尚在沉睡前观察窗口内，暂未自动进入沉睡';
            }
          } catch (markErr) {
            markReadNote = String(markErr?.message ?? markErr);
          }
        }
        if (!autoMarkedRead) {
          st.preSleepWaitSatisfiedAt = 0;
          st.preSleepWaitObservedAt = 0;
          st.preSleepWaitAccumMs = 0;
          ctx.scheduleReplyCheckV2?.(key);
        }
        ctx.saveSocialV2State();
        ctx.log(`[reserved2] 工具拍一拍 ${key}${kind === 'group' ? ' -> ' + targetLabel : ''} (${pokeRes.actionUsed})${autoMarkedRead ? ` (一步标已读 ${markedCount} 条)` : ''}`);
        ctx.appendActivity(`${key} [reserved2] 工具拍一拍${kind === 'group' ? ' -> ' + targetLabel : ''}`);
        sendJson({
          ok: true,
          key,
          kind,
          targetUserId: resolvedTargetUid,
          actionUsed: pokeRes.actionUsed,
          ...(autoMarkedRead ? {
            markedRead: true,
            markedCount,
            unreadCount: st.unread.length,
            turnCompleted: true,
            nextAction: '拍一拍已发出且本轮已读收尾已一步完成，无需再调用 qq_mark_read，请仅输出单个句号「。」结束本轮。',
          } : (markedCount > 0 ? {
            waterMarkAdvanced: true,
            markedCount,
            unreadCount: st.unread.length,
          } : {})),
          ...(markReadNote ? { markReadSkipped: markReadNote } : {}),
        });
      } catch (error) {
        const idx = st.sendTimes.indexOf(now);
        if (idx >= 0) st.sendTimes.splice(idx, 1);
        if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
        ctx.log(`[reserved2] 工具拍一拍失败 ${key}:`, error?.message ?? error);
        sendJson({ ok: false, error: `拍一拍失败：${error?.message ?? error}` }, error?.statusCode ?? 500);
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/react-emoji') {
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      const messageIdRef = String(body.messageId ?? '').trim();
      const emojiId = String(body.emojiId ?? '').trim();
      const setLike = body.set !== false;
      if (!key || !messageIdRef || !emojiId) { sendJson({ ok: false, error: 'key、messageId 和 emojiId 不能为空' }, 400); return true; }
      if (ctx.currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return true; }
      if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: 'reserved2 模式贴表情必须携带 agent token' }, 403); return true; }
      if (!ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (!ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (!ctx.v2ToolEnabled('reactEmoji')) { sendJson({ ok: false, error: '工具未启用：qq_react_emoji' }, 403); return true; }
      if (ctx.socialV2.paused) { sendJson({ ok: false, error: '二代 AI 已暂停，不能贴表情' }, 403); return true; }
      if (!/^\d+$/.test(emojiId)) { sendJson({ ok: false, error: 'emojiId 必须是正整数表情 ID 或 Unicode 码点' }, 400); return true; }
      const target = validateRouteSessionTarget(key, body.platform ?? body.channel, ctx);
      if (!target.ok) { sendJson({ ok: false, error: target.error }, target.status); return true; }
      const { kind, id, platform } = target;
      if (!ctx.modeAllowed(key, kind, id, ctx.cfg, ctx.currentMode, platform)) {
        sendJson({ ok: false, error: '当前模式不允许操作该会话' }, 403);
        return true;
      }
      if (ctx.shouldBlockSilentReply(key)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许贴表情' }, 403); return true; }
      if (kind === 'group') {
        const pLike = ctx.botPermissions.evaluate({ action: 'emojiLike', actorRole: 'autonomous', groupId: String(id), sessionKey: key, commit: true });
        if (!pLike.allowed) { sendJson({ ok: false, error: pLike.reason }, 403); return true; }
      }
      const st = ctx.getSocialV2State(key);
      const matchedSeq = (st.recentMessages || []).find((m) => m && String(m.seq) === messageIdRef && m.messageId);
      const targetMsgId = matchedSeq ? String(matchedSeq.messageId) : messageIdRef;
      if (!/^-?[1-9]\d*$/.test(targetMsgId)) {
        sendJson({ ok: false, error: '找不到对应的真实消息 messageId（仅支持贴在带真实 messageId 的消息上）' }, 400);
        return true;
      }
      const sendGuard = ctx.captureSendGuard(key, { ai: true });
      const now = Date.now();
      const sendCfg = ctx.cfg.socialV2?.send ?? {};
      const maxPerMinute = Number(sendCfg.maxSendPerMinute) || 0;
      const maxPerHour = Number(sendCfg.maxSendPerHour) || 0;
      if (!Array.isArray(st.reactionTimes)) st.reactionTimes = [];
      const recentMinute = st.reactionTimes.filter((t) => now - t < 60000).length;
      const recentHour = st.reactionTimes.filter((t) => now - t < 3600000).length;
      if ((maxPerMinute > 0 && recentMinute + 1 > maxPerMinute) || (maxPerHour > 0 && recentHour + 1 > maxPerHour)) {
        sendJson({ ok: false, error: '互动频率超限，请稍后再试' }, 429);
        return true;
      }
      st.reactionTimes.push(now);
      if (st.reactionTimes.length > 200) st.reactionTimes = st.reactionTimes.slice(-200);
      try {
        sendGuard();
        const targetBot = ctx.getBotForKey ? ctx.getBotForKey(key) : ctx.bot;
        await ctx.withTimeout(targetBot.setMsgEmojiLike(targetMsgId, emojiId, setLike), 15000, '贴表情回应');
        st.lastActionAt = now;
        st.wakeConfig.noActionCount = 0;
        ctx.saveSocialV2State();
        ctx.log(`[reserved2] 贴表情回应 ${key} msg=${targetMsgId} emoji=${emojiId} set=${setLike}`);
        ctx.appendActivity(`${key} [reserved2] 贴表情回应：msg=${targetMsgId} emoji=${emojiId}`);
        sendJson({ ok: true, key, messageId: targetMsgId, emojiId, set: setLike });
      } catch (error) {
        const idx = st.reactionTimes.indexOf(now);
        if (idx >= 0) st.reactionTimes.splice(idx, 1);
        const rawMsg = String(error?.message ?? error ?? '');
        const unsupported = /unsupported|unknown action|not found|404|未实现|不支持/i.test(rawMsg);
        const hintMsg = unsupported
          ? '当前 OneBot 协议端不支持 set_msg_emoji_like（需要 NapCat / LLOneBot）'
          : `贴表情失败：${rawMsg}`;
        ctx.log(`[reserved2] 贴表情失败 ${key}:`, rawMsg);
        sendJson({ ok: false, error: hintMsg, unsupported }, unsupported ? 400 : (error?.statusCode ?? 500));
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/recall-message') {
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      const messageIdRef = String(body.messageId ?? '').trim();
      if (!key || !messageIdRef) { sendJson({ ok: false, error: 'key 和 messageId 不能为空' }, 400); return true; }
      if (ctx.currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return true; }
      if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: 'reserved2 模式撤回消息必须携带 agent token' }, 403); return true; }
      if (!ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (!ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (!ctx.v2ToolEnabled('recallMessage')) { sendJson({ ok: false, error: '工具未启用：qq_recall_message' }, 403); return true; }
      if (ctx.socialV2.paused) { sendJson({ ok: false, error: '二代 AI 已暂停，不能撤回消息' }, 403); return true; }
      const target = validateRouteSessionTarget(key, body.platform ?? body.channel, ctx);
      if (!target.ok) { sendJson({ ok: false, error: target.error }, target.status); return true; }
      const { kind, id, platform } = target;
      if (!ctx.modeAllowed(key, kind, id, ctx.cfg, ctx.currentMode, platform)) {
        sendJson({ ok: false, error: '当前模式不允许操作该会话' }, 403);
        return true;
      }
      if (ctx.shouldBlockSilentReply(key)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许撤回消息' }, 403); return true; }
      if (kind === 'group') {
        const pDel = ctx.botPermissions.evaluate({ action: 'deleteMsg', actorRole: 'autonomous', groupId: String(id), sessionKey: key, commit: true });
        if (!pDel.allowed) { sendJson({ ok: false, error: pDel.reason }, 403); return true; }
      }
      const st = ctx.getSocialV2State(key);
      const selfSeqMatch = (st.recentMessages || []).find(
        (m) => m && m.isSelf && m.messageId && (String(m.seq) === messageIdRef || String(m.messageId) === messageIdRef),
      );
      const targetMsgId = selfSeqMatch ? String(selfSeqMatch.messageId) : messageIdRef;
      const isSelfRecent = Boolean(selfSeqMatch) || ctx.isSelfSentMessageId(key, targetMsgId);
      if (!isSelfRecent) {
        sendJson({ ok: false, error: '安全护栏：仅允许撤回机器人自己近期发出的消息' }, 403);
        return true;
      }
      const sendGuard = ctx.captureSendGuard(key, { ai: true });
      try {
        sendGuard();
        const targetBot = ctx.getBotForKey ? ctx.getBotForKey(key) : ctx.bot;
        await ctx.withTimeout(targetBot.deleteMsg(targetMsgId), 15000, '撤回消息');
        if (selfSeqMatch) {
          selfSeqMatch.recalled = true;
          if (selfSeqMatch.text && !String(selfSeqMatch.text).startsWith('[已撤回]')) {
            selfSeqMatch.text = `[已撤回] ${selfSeqMatch.text}`.slice(0, 200);
            selfSeqMatch.plain = selfSeqMatch.text;
          }
        }
        st.lastActionAt = Date.now();
        ctx.saveSocialV2State();
        ctx.log(`[reserved2] 撤回自发消息 ${key} msg=${targetMsgId}`);
        ctx.appendActivity(`${key} [reserved2] 撤回自发消息：msg=${targetMsgId}`);
        sendJson({ ok: true, key, messageId: targetMsgId, recalled: true });
      } catch (error) {
        ctx.log(`[reserved2] 撤回消息失败 ${key}:`, error?.message ?? error);
        sendJson({ ok: false, error: `撤回消息失败：${error?.message ?? error}` }, error?.statusCode ?? 500);
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/affection-adjust') {
      const body = await readBody();
      const key = String(body?.key ?? '').trim();
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (ctx.currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return true; }
      if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: '必须携带会话 agent token' }, 403); return true; }
      const rawDelta = Number(body?.delta);
      if (!Number.isFinite(rawDelta)) {
        sendJson({ ok: false, error: 'delta 必须为数字' }, 400);
        return true;
      }
      const st = ctx.getSocialV2State(key);
      const tgt = resolveAffectionTargetFromSession(st, key, {
        target: body?.target,
        prevReadThroughSeq: Number.isSafeInteger(st.lastReadThroughSeq) ? st.lastReadThroughSeq : 0,
        reasonText: [body?.reason, body?.emotionLabel, body?.milestone].filter(Boolean).join(' '),
      });
      if (!tgt.userId && !tgt.nickname) {
        const errMsg = tgt.ambiguous
          ? `当前群聊近期有多位成员发言（${(tgt.candidateNames || []).join('、')}），请传入 target（对方昵称或 QQ 号）以防好感度加错对象`
          : '未能定位要调整好感度的目标成员，请提供 target 昵称或 QQ 号';
        sendJson({ ok: false, error: errMsg, ...(tgt.ambiguous ? { candidates: tgt.candidateNames } : {}) }, 400);
        return true;
      }
      const resAff = ctx.sqliteMemory?.applyAffectionDelta?.({
        groupId: tgt.groupId,
        userId: tgt.userId,
        nickname: tgt.nickname,
        delta: rawDelta,
        trustDelta: parseOptionalFiniteNumber(body?.trustDelta),
        intimacyDelta: parseOptionalFiniteNumber(body?.intimacyDelta),
        emotionTag: String(body?.emotionTag || '').trim().slice(0, 32),
        emotionLabel: String(body?.emotionLabel || '').trim().slice(0, 40),
        milestone: String(body?.milestone || '').trim().slice(0, 60),
        reason: String(body?.reason || '对话互动好感调整').slice(0, 100),
        isFriendlyBanter: Boolean(body?.isFriendlyBanter),
        source: 'llm_tool',
      });
      if (!resAff) {
        sendJson({ ok: false, error: '好感度存储未初始化' }, 503);
        return true;
      }
      st.lastAffectionEvalAt = Date.now();
      try {
        const ad = Number(resAff.appliedDelta) || 0;
        if (ad > 0) ctx.companionState?.nudgeMood?.({ dValence: Math.min(10, ad * 2), dArousal: 2, reason: `${resAff.nickname || '群友'}互动升温`, source: 'qq_tool' });
        else if (ad < 0 && !body?.isFriendlyBanter) ctx.companionState?.nudgeMood?.({ dValence: Math.max(-14, ad * 2.5), dArousal: 4, reason: `${resAff.nickname || '群友'}互动降好感`, source: 'qq_tool' });
      } catch {}
      sendJson({
        ok: Boolean(resAff.ok || resAff.locked || resAff.skipped),
        target: resAff.nickname || resAff.userId || '',
        locked: Boolean(resAff.locked),
        skipped: Boolean(resAff.skipped),
        beforeScore: resAff.beforeScore,
        afterScore: resAff.afterScore,
        afterTrust: resAff.trust,
        afterIntimacy: resAff.intimacy,
        appliedDelta: resAff.appliedDelta ?? 0,
        stage: resAff.stage?.label || resAff.afterStage?.label || '',
        damped: Boolean(resAff.damped),
        damperNote: resAff.damperNote || '',
        reason: resAff.reason || '',
      });
      return true;
    }

    return false;
  };
}
