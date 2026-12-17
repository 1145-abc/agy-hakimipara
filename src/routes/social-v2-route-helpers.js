/**
 * 二代自主社交路由公共辅助函数与参数规范化单源模块 (src/routes/social-v2-route-helpers.js)
 *
 * 消除 social-v2-core.js 与 social-v2-wake-and-wait.js 之间约 520 行重复逻辑，
 * 并统一提供 parseRouteMessagesList 防止 send-burst / send-message 解析分叉或未定义报错。
 */
import { createHash } from 'node:crypto';
import { normalizeAffectionConfig } from '../affection-system.js';
import { normalizeMaxConcurrentTurns } from '../agy-client.js';
import { normalizeTrpgConfig } from '../trpg-dice.js';
import { normalizeFactCheckConfig } from '../fact-check.js';
import {
  DEFAULT_SMART_CHIME_CONFIG,
  normalizeGroupWelcomeConfig,
  normalizeLongForwardConfig,
  normalizeRepeatChainConfig,
  normalizeSmartChimeConfig,
} from '../group-enhancements.js';
import { normalizeTtsConfig } from '../tts-engine.js';
import {
  normalizeDisabledPacks,
  normalizeStickerSendProbability,
} from '../sticker-lib.js';
import {
  DEFAULT_KAOMOJI_CONFIG,
  normalizeKaomojiConfig,
} from '../kaomoji-lib.js';
import {
  parsePlatformKey,
  isPrivateSessionKey,
} from '../platform-key.js';
import {
  DEFAULT_OWNER_PROACTIVE_SCHEDULE,
  normalizeOwnerProactiveSchedule,
} from '../owner-proactive.js';
import {
  DEFAULT_MUSIC_CONFIG,
  normalizeMusicConfig,
} from '../music-client.js';
import { normalizeIdentityLinks } from '../identity-links.js';

export const VALID_SOCIAL_V2_PRESETS = new Set(['eco', 'balanced', 'lively', 'full', 'custom']);
export const MAX_CUSTOM_PRESETS = 12;

export const BUILTIN_SOCIAL_V2_PRESET_SIGNATURES = Object.freeze([
  Object.freeze({
    id: 'eco',
    recommendedProbability: 0,
    maxWakePerHour: 10,
    preSleepWaitEnabled: false,
    recommendedQuestion: false,
    proactiveEnabled: false,
    ownerPrivateEnabled: false,
    stickerIncludeInPrompt: false,
    stickerSendProbability: 1,
    smartChimeProbability: 0,
    slangAutoOn: false,
  }),
  Object.freeze({
    id: 'balanced',
    recommendedProbability: 0.03,
    maxWakePerHour: 15,
    preSleepWaitEnabled: false,
    recommendedQuestion: false,
    proactiveEnabled: false,
    ownerPrivateEnabled: false,
    stickerIncludeInPrompt: true,
    stickerSendProbability: 1,
    smartChimeProbability: 0.1,
    slangAutoOn: false,
  }),
  Object.freeze({
    id: 'lively',
    recommendedProbability: 0.05,
    maxWakePerHour: 20,
    preSleepWaitEnabled: false,
    recommendedQuestion: true,
    proactiveEnabled: true,
    ownerPrivateEnabled: true,
    proactiveProbability: 0.2,
    stickerIncludeInPrompt: true,
    stickerSendProbability: 1,
    smartChimeProbability: 0.2,
    slangAutoOn: true,
  }),
  Object.freeze({
    id: 'full',
    recommendedProbability: 0.08,
    maxWakePerHour: 30,
    preSleepWaitEnabled: true,
    recommendedQuestion: true,
    proactiveEnabled: true,
    ownerPrivateEnabled: true,
    proactiveProbability: 0.35,
    stickerIncludeInPrompt: true,
    stickerSendProbability: 1,
    smartChimeProbability: 0.3,
    slangAutoOn: true,
  }),
]);

function approxEq(a, b, eps = 0.0015) {
  return Math.abs(Number(a) - Number(b)) <= eps;
}

export function matchesBuiltinPreset(v2Cfg, sig, { slang } = {}) {
  if (!v2Cfg || typeof v2Cfg !== 'object' || !sig) return false;
  const w = v2Cfg.wake || {};
  const pa = v2Cfg.proactive || {};
  const stk = v2Cfg.sticker || {};
  const sc = v2Cfg.smartChime || {};
  if (!approxEq(w.recommendedProbability ?? 0.05, sig.recommendedProbability)) return false;
  if (Number(w.maxWakePerHour ?? 12) !== sig.maxWakePerHour) return false;
  if ((w.preSleepWaitEnabled === true) !== sig.preSleepWaitEnabled) return false;
  if (w.recommendedQuestion !== undefined && (w.recommendedQuestion === true) !== sig.recommendedQuestion) return false;
  if ((pa.enabled === true) !== sig.proactiveEnabled) return false;
  if ((pa.ownerPrivateEnabled === true) !== sig.ownerPrivateEnabled) return false;
  if (sig.proactiveEnabled && sig.proactiveProbability !== undefined && pa.probability !== undefined) {
    if (!approxEq(pa.probability, sig.proactiveProbability)) return false;
  }
  if (stk.enabled === false) return false;
  if (stk.includeInPrompt !== undefined && (stk.includeInPrompt !== false) !== sig.stickerIncludeInPrompt) return false;
  if (!approxEq(stk.sendProbability ?? 1, sig.stickerSendProbability)) return false;
  if (sc.chimeProbability !== undefined && !approxEq(sc.chimeProbability, sig.smartChimeProbability)) return false;
  if (slang && typeof slang === 'object') {
    if (sig.slangAutoOn) {
      if (slang.enabled === false || slang.autoExtract !== true || slang.autoResearch !== true || slang.autoConfirm !== true) return false;
    } else if (slang.autoExtract === true || slang.autoResearch === true || slang.autoConfirm === true) {
      return false;
    }
  }
  return true;
}

export function matchesCustomPreset(v2Cfg, customPreset, { slang, maxConcurrentTurns } = {}) {
  if (!v2Cfg || typeof v2Cfg !== 'object' || !customPreset || typeof customPreset !== 'object' || !customPreset.socialV2) return false;
  const w = v2Cfg.wake || {};
  const pa = v2Cfg.proactive || {};
  const stk = v2Cfg.sticker || {};
  const cpV2 = customPreset.socialV2 || {};
  const cpW = cpV2.wake || {};
  const cpPa = cpV2.proactive || {};
  const cpStk = cpV2.sticker || {};
  if (!approxEq(w.recommendedProbability ?? 0.05, cpW.recommendedProbability ?? 0.05)) return false;
  if (Number(w.maxWakePerHour ?? 12) !== Number(cpW.maxWakePerHour ?? 12)) return false;
  if ((w.preSleepWaitEnabled === true) !== (cpW.preSleepWaitEnabled === true)) return false;
  if ((pa.enabled === true) !== (cpPa.enabled === true)) return false;
  if ((pa.ownerPrivateEnabled === true) !== (cpPa.ownerPrivateEnabled === true)) return false;
  if (!approxEq(stk.sendProbability ?? 1, cpStk.sendProbability ?? 1)) return false;
  if ((w.participationHintEnabled !== false) !== (cpW.participationHintEnabled !== false)) return false;
  if ((w.proactiveHintEnabled !== false) !== (cpW.proactiveHintEnabled !== false)) return false;
  if (cpV2.smartChime && typeof cpV2.smartChime === 'object' && cpV2.smartChime.chimeProbability !== undefined) {
    if (!approxEq(v2Cfg.smartChime?.chimeProbability ?? 0.2, cpV2.smartChime.chimeProbability)) return false;
  }
  if (cpV2.repeatChain && typeof cpV2.repeatChain === 'object' && cpV2.repeatChain.enabled !== undefined) {
    if ((v2Cfg.repeatChain?.enabled !== false) !== (cpV2.repeatChain.enabled !== false)) return false;
  }
  if (cpV2.longForward && typeof cpV2.longForward === 'object' && cpV2.longForward.enabled !== undefined) {
    if ((v2Cfg.longForward?.enabled !== false) !== (cpV2.longForward.enabled !== false)) return false;
  }
  if (cpV2.groupWelcome && typeof cpV2.groupWelcome === 'object' && cpV2.groupWelcome.enabled !== undefined) {
    if ((v2Cfg.groupWelcome?.enabled === true) !== (cpV2.groupWelcome.enabled === true)) return false;
  }
  if (slang && typeof slang === 'object' && customPreset.slang && typeof customPreset.slang === 'object') {
    for (const k of ['autoExtract', 'autoResearch', 'autoConfirm']) {
      if (customPreset.slang[k] !== undefined && (slang[k] === true) !== (customPreset.slang[k] === true)) return false;
    }
  }
  if (Number.isFinite(Number(maxConcurrentTurns)) && Number.isFinite(Number(customPreset.maxConcurrentTurns))) {
    if (Number(maxConcurrentTurns) !== Number(customPreset.maxConcurrentTurns)) return false;
  }
  return true;
}

/**
 * 双向耦合解析：当用户手动微调参数并调回与某内置档位或已保存自定义预设完全一致的组合时，自动回落匹配对应档位 ID。
 */
export function resolveMatchingSocialPreset(v2Cfg, opts = {}) {
  for (const sig of BUILTIN_SOCIAL_V2_PRESET_SIGNATURES) {
    if (matchesBuiltinPreset(v2Cfg, sig, opts)) return sig.id;
  }
  const list = Array.isArray(v2Cfg?.customPresets) ? v2Cfg.customPresets : [];
  for (const cp of list) {
    if (cp && cp.id && matchesCustomPreset(v2Cfg, cp, opts)) {
      return `custom:${cp.id}`;
    }
  }
  return '';
}

export function isValidSocialV2ActivePreset(val) {
  const s = String(val || '').trim();
  return VALID_SOCIAL_V2_PRESETS.has(s) || /^custom:[a-zA-Z0-9_-]{1,40}$/.test(s);
}

/**
 * 统一规范化 send-burst 与 send-message 的 messages 入参（兼容 JSON 字符串数组、单字符串及普通数组）。
 */
export function parseRouteMessagesList(rawMessages) {
  let raw = rawMessages;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) raw = parsed.map((item) => String(item ?? ''));
      } catch {}
    } else if (trimmed.startsWith('"')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (typeof parsed === 'string') raw = parsed;
        else if (Array.isArray(parsed)) raw = parsed.map((item) => String(item ?? ''));
      } catch {}
    }
  }
  if (Array.isArray(raw)) {
    return raw.map((m) => String(m ?? '').trim()).filter(Boolean);
  }
  if (typeof raw === 'string') {
    const single = raw.trim();
    return single ? [single] : [];
  }
  return [];
}

export function isPlainObj(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export function clonePlainJson(v) {
  if (v === undefined) return undefined;
  return JSON.parse(JSON.stringify(v));
}

export function parseOptionalFiniteNumber(val) {
  if (val === undefined || val === null || val === '') return undefined;
  const n = Number(val);
  return Number.isFinite(n) ? n : undefined;
}

export function createSocialV2RouteHelpers(ctx) {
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
    'tabletop',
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
        ...(v2Snap.silenceJudge.judgeDriver !== undefined ? { judgeDriver: String(v2Snap.silenceJudge.judgeDriver) } : {}),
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

  return {
    VALID_SESSION_WAKE_PRESETS,
    CUSTOM_PRESET_V2_KEYS,
    SOCIAL_V2_SUB_OBJECTS,
    canonicalSessionKey,
    normalizeSessionHintOverridesMap,
    normalizeSessionWakeOverridesMap,
    parseTriStateHintValue,
    resolveEffectiveSessionHints,
    isPlainObj,
    clonePlainJson,
    mergeBaseSocialV2,
    buildCustomPresetSnapshot,
    sanitizeCustomPresetId,
    sanitizeCustomPresetName,
    stripNestedPresetFieldsFromSnapshot,
    resolveNormalizedCustomPresets,
    syncRuntimeWakeAndProactiveV2,
    parseOptionalFiniteNumber,
    resolveAffectionTargetFromSession,
  };
}
