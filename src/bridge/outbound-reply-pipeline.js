/**
 * 统一出站消息预处理、颜文字门控、O(1) 消息引用哈希索引与短句节奏因子管线
 * (src/bridge/outbound-reply-pipeline.js)
 *
 * 解决痛点：
 * 1. 将散落在 social-v2-core.js 的隐藏标签剥离、安全防泄密校验、颜文字门控与占位符展开抽为单一事实源；
 * 2. 为会话 recentMessages 建立按长度版本号驱动的 O(1) Map 哈希索引（seq / messageId 双键），消除线性扫描与冗余 get_msg RPC；
 * 3. 提供短句（<=6 字语气词/短接话）自适应节奏缩放因子，让多气泡连发短句更干脆利落。
 */
import { SENSITIVE_RE } from '../sensitive.js';
import { evaluateReplyGuard } from '../v2-hybrid-speedup.js';
import { stripHiddenProactiveTags } from '../owner-proactive.js';
import { stripTtsPerformanceMarkup } from '../tts-engine.js';
import { extractRoleBondDiaryTags } from '../memory/role-bond-diary.js';
import {
  DEFAULT_KAOMOJI_CONFIG,
  normalizeKaomojiConfig,
  evaluateKaomojiTurnGate,
  pickKaomojiSample,
  replaceKaomojiPlaceholders,
  stripKaomojiPlaceholders,
  stripKaomojiFromText,
} from '../kaomoji-lib.js';

const conversationMsgIndexCache = new WeakMap();

/**
 * 为单个会话状态对象构建/复用 O(1) 引用查找索引（按数组引用 + 长度 + 末条引用自动增量校验）
 */
export function lookupLocalMessageByIdOrSeq(st, rawRef) {
  const refStr = String(rawRef ?? '').trim();
  if (!refStr || !st || !Array.isArray(st.recentMessages) || st.recentMessages.length === 0) {
    return { bySeq: null, byId: null, local: null };
  }
  const arr = st.recentMessages;
  const len = arr.length;
  const firstRef = arr[0];
  const lastRef = arr[len - 1];
  let cached = conversationMsgIndexCache.get(st);
  if (!cached || cached.arr !== arr || cached.len !== len || cached.firstRef !== firstRef || cached.lastRef !== lastRef) {
    const seqMap = new Map();
    const idMap = new Map();
    for (let i = 0; i < len; i += 1) {
      const m = arr[i];
      if (!m) continue;
      if (m.seq !== undefined && m.seq !== null) {
        seqMap.set(String(m.seq), m);
      }
      if (m.messageId !== undefined && m.messageId !== null && m.messageId !== '') {
        idMap.set(String(m.messageId), m);
      }
    }
    cached = { arr, len, firstRef, lastRef, seqMap, idMap };
    conversationMsgIndexCache.set(st, cached);
  }
  const bySeq = cached.seqMap.get(refStr) || null;
  const byId = cached.idMap.get(refStr) || null;
  const local = bySeq?.messageId ? bySeq : byId;
  return { bySeq, byId, local };
}

/**
 * 根据下一条待发气泡的字数计算自适应间隔倍率：
 * - <= 6 字短促语气词/接话（"哈哈"、"来啦"、"真的假的"）-> 0.58x 快速弹出
 * - 7 ~ 15 字简短句 -> 0.82x 轻快自然
 * - 16 ~ 45 字常规句 -> 1.0x 标准节奏
 * - > 45 字长段落 -> 1.12x 留出阅读呼吸感
 */
export function computeAdaptiveShortBubbleFactor(nextMsg) {
  const cleanLen = [...String(nextMsg ?? '').trim()].length;
  if (cleanLen <= 6) return 0.58;
  if (cleanLen <= 15) return 0.82;
  if (cleanLen <= 45) return 1.0;
  return 1.12;
}

/**
 * 统一出站文本数组校验、隐藏标签清理与颜文字展开/剥离管线
 */
export function prepareOutboundV2Messages({
  rawMessages,
  optKaomoji = '',
  st,
  socialV2Cfg = {},
  hasKnownTokenFragment,
  onRawSleepTag = null,
  onRoleDiaryTags = null,
}) {
  let messages = Array.isArray(rawMessages)
    ? rawMessages.map((m) => String(m ?? '').trim()).filter(Boolean)
    : [];
  const sendCfg = socialV2Cfg?.send ?? {};
  const maxMsgs = Math.max(1, Number(sendCfg.burstMaxMessages) || 8);
  const maxChars = Math.max(1, Number(sendCfg.maxMessageChars) || 500);
  if (messages.length > maxMsgs) {
    return { ok: false, status: 400, error: `最多发送 ${maxMsgs} 条` };
  }
  for (const msg of messages) {
    if (msg.length > maxChars) {
      return { ok: false, status: 400, error: `单条消息不能超过 ${maxChars} 字` };
    }
    const guardRes = evaluateReplyGuard(msg, { shouldAudit: true, hasKnownTokenFragment });
    if (!guardRes.allowed || SENSITIVE_RE.test(msg)) {
      return {
        ok: false,
        status: 403,
        error: `消息含敏感信息或内部指令片段（${guardRes.reason || '安全拦截'}），已阻止发送`,
      };
    }
  }
  if (messages.some((m) => /\[sleep\]/i.test(String(m || '')))) {
    onRawSleepTag?.();
  }
  if (typeof onRoleDiaryTags === 'function') {
    const diaryTags = messages.flatMap((m) => extractRoleBondDiaryTags(m));
    if (diaryTags.length > 0) onRoleDiaryTags(diaryTags);
  }
  messages = messages.map((m) => stripHiddenProactiveTags(m)).filter(Boolean);
  const kaomojiCfg = normalizeKaomojiConfig(socialV2Cfg?.kaomoji ?? DEFAULT_KAOMOJI_CONFIG);
  const kaomojiProbability = kaomojiCfg.sendProbability;
  if (messages.length === 0) {
    return { ok: true, emptyReason: 'hidden_tag', messages: [], kaomojiApplied: '', kaomojiSkippedByProbability: false, kaomojiProbability };
  }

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
      return { ok: true, emptyReason: 'kaomoji_disabled', messages: [], kaomojiApplied: '', kaomojiSkippedByProbability: false, kaomojiProbability };
    }
  } else if (hasMsgKaomojiPlaceholder || (optKaomoji && messages.length > 0)) {
    const kaomojiGate = evaluateKaomojiTurnGate(st, kaomojiCfg);
    if (!kaomojiGate.allowed) {
      kaomojiSkippedByProbability = true;
      if (hasMsgKaomojiPlaceholder) {
        messages = messages.map((m) => stripKaomojiPlaceholders(m)).filter(Boolean);
        if (messages.length === 0) {
          return { ok: true, emptyReason: 'kaomoji_probability', messages: [], kaomojiApplied: '', kaomojiSkippedByProbability: true, kaomojiProbability };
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

  return {
    ok: true,
    emptyReason: '',
    messages,
    kaomojiApplied,
    kaomojiSkippedByProbability,
    kaomojiProbability,
  };
}

export const DEFAULT_AUTO_VOICE_TIMEOUT_MS = 4800;

export function resolveAutoVoiceTimeoutMs(smartChimeCfg, ttsCfg) {
  const scVal = Number(smartChimeCfg?.autoVoiceTimeoutMs);
  const ttsVal = Number(ttsCfg?.autoVoiceTimeoutMs);
  const hasCustomSc = Number.isFinite(scVal) && scVal > 0 && scVal !== DEFAULT_AUTO_VOICE_TIMEOUT_MS;
  const hasCustomTts = Number.isFinite(ttsVal) && ttsVal > 0 && ttsVal !== DEFAULT_AUTO_VOICE_TIMEOUT_MS;
  const picked = hasCustomSc ? scVal : (hasCustomTts ? ttsVal : (Number.isFinite(scVal) && scVal > 0 ? scVal : ttsVal));
  if (Number.isFinite(picked) && picked > 0) {
    return Math.min(20000, Math.max(500, Math.round(picked)));
  }
  return DEFAULT_AUTO_VOICE_TIMEOUT_MS;
}

export function createAutoVoiceAbortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) {
    if (!reason.code) reason.code = 'AUTO_VOICE_ABORTED';
    return reason;
  }
  const err = new Error(typeof reason === 'string' && reason ? reason : '自动转语音已超时取消');
  err.name = 'AbortError';
  err.code = 'AUTO_VOICE_ABORTED';
  return err;
}

/**
 * 统一自动转语音超时竞速与取消控制器（默认 4.8s，支持 autoVoiceTimeoutMs 配置）：
 * - 超时立即触发 AbortController.abort() 中止在途云端 TTS 请求并拦截后台幽灵语音发送，彻底杜绝“文字+语音双发”；
 * - 一旦语音进入 OneBot 实际发包临界点（_commitAutoVoiceSend），原子撤除超时定时器，防止已发包后误判超时双发。
 */
export const VOICE_TEXT_ECHO_DEDUP_WINDOW_MS = 20_000;

export function normalizeTextForVoiceEchoDedup(raw) {
  return stripTtsPerformanceMarkup(String(raw ?? ''))
    .replace(/^\[语音[^\]]*\]\s*/i, '')
    .replace(/\[CQ:[^\]]*\]/gi, '')
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .toLowerCase();
}

export function hasRecentCrossChannelEcho(recentMessages, candidateText, {
  targetChannel = 'voice',
  nowMs = Date.now(),
  windowMs = VOICE_TEXT_ECHO_DEDUP_WINDOW_MS,
} = {}) {
  const candNorm = normalizeTextForVoiceEchoDedup(String(candidateText ?? '').slice(0, 200));
  if (!candNorm) return false;
  const list = Array.isArray(recentMessages) ? recentMessages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i];
    if (!m || m.isSelf !== true) continue;
    const msgAt = Number(m.at ?? m.time ?? 0);
    const ageMs = nowMs - msgAt;
    if (!(msgAt > 0 && ageMs <= windowMs && ageMs >= -15_000)) continue;
    const rawMsg = String(m.text ?? m.plain ?? '').trim();
    if (!rawMsg) continue;
    if (/^\[(?:表情包|拍一拍|音乐卡片|图片|文件|视频)(?:[\]\s:]|$)/.test(rawMsg)) continue;
    const isVoiceEntry = /^\[语音(?:[\]\s:]|$)/.test(rawMsg);
    if (targetChannel === 'voice' && isVoiceEntry) continue;
    if (targetChannel === 'text' && !isVoiceEntry) continue;
    const prevNorm = normalizeTextForVoiceEchoDedup(rawMsg);
    if (!prevNorm) continue;
    if (
      candNorm === prevNorm
      || (prevNorm.length >= 30 && candNorm.startsWith(prevNorm))
      || (candNorm.length >= 30 && prevNorm.startsWith(candNorm))
    ) {
      return true;
    }
  }
  return false;
}

export async function raceAutoVoiceWithTimeout(speakFn, timeoutMs = DEFAULT_AUTO_VOICE_TIMEOUT_MS) {
  const capMs = Math.max(200, Number(timeoutMs) || DEFAULT_AUTO_VOICE_TIMEOUT_MS);
  const controller = new AbortController();
  let ttsTimer = null;
  const guard = {
    cancelled: false,
    textFallbackCommitted: false,
    voiceCommitted: false,
    markTextFallback() {
      if (this.voiceCommitted) return false;
      this.cancelled = true;
      this.textFallbackCommitted = true;
      if (ttsTimer) { clearTimeout(ttsTimer); ttsTimer = null; }
      if (!controller.signal.aborted) {
        controller.abort(createAutoVoiceAbortError(controller.signal));
      }
      return true;
    },
    commitVoiceSend() {
      if (this.cancelled || this.textFallbackCommitted || controller.signal.aborted) return false;
      this.voiceCommitted = true;
      if (ttsTimer) {
        clearTimeout(ttsTimer);
        ttsTimer = null;
      }
      return true;
    },
  };
  Object.defineProperty(controller.signal, '_autoVoiceGuard', {
    value: guard,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(controller.signal, '_commitAutoVoiceSend', {
    value: () => guard.commitVoiceSend(),
    enumerable: false,
    configurable: true,
  });
  const taskPromise = Promise.resolve().then(() => speakFn(controller.signal, guard));
  taskPromise.catch(() => {});
  try {
    return await Promise.race([
      taskPromise,
      new Promise((_, rej) => {
        ttsTimer = setTimeout(() => {
          if (guard.voiceCommitted) return;
          guard.cancelled = true;
          const err = new Error(`TTS 合成响应超过 ${(capMs / 1000).toFixed(1)}s 极速阈值`);
          err.name = 'AbortError';
          err.code = 'AUTO_VOICE_TIMEOUT';
          controller.abort(err);
          rej(err);
        }, capMs);
      }),
    ]);
  } finally {
    if (ttsTimer) clearTimeout(ttsTimer);
  }
}

/**
 * 流式首泡已发出后的 turn/end 尾泡续发频控评估：
 * - 若首泡尚未流式发出（alreadyStreamedCnt === 0），严格执行每分钟/每小时消息上限；
 * - 若本回合流式阶段已通过权限与频控发出了首泡（alreadyStreamedCnt > 0），允许放行本句剩余尾泡（最多 maxContinuationGrace 条），
 *   防止“话说一半在 turn/end 被静默腰斩”且保证后续贴纸/好感/标已读正常收尾。
 */
export function evaluateContinuationRateLimit({
  sendTimes = [],
  now = Date.now(),
  maxPerMin = 0,
  maxPerHr = 0,
  alreadyStreamedCnt = 0,
  requestedCount = 0,
  maxContinuationGrace = 2,
} = {}) {
  const reqCnt = Math.max(0, Number(requestedCount) || 0);
  if (reqCnt === 0) {
    return { allowed: true, allowedCount: 0, rateBlocked: false, continuationGraceUsed: false };
  }
  const times = Array.isArray(sendTimes) ? sendTimes : [];
  const recMin = maxPerMin > 0 ? times.filter((t) => now - t < 60000).length : 0;
  const recHr = maxPerHr > 0 ? times.filter((t) => now - t < 3600000).length : 0;
  const remMin = maxPerMin > 0 ? Math.max(0, maxPerMin - recMin) : Infinity;
  const remHr = maxPerHr > 0 ? Math.max(0, maxPerHr - recHr) : Infinity;
  const strictAllowance = Math.min(reqCnt, remMin, remHr);
  if (strictAllowance >= reqCnt) {
    return { allowed: true, allowedCount: reqCnt, rateBlocked: false, continuationGraceUsed: false };
  }
  if (alreadyStreamedCnt > 0) {
    const graceCount = Math.min(reqCnt, Math.max(strictAllowance, Math.max(1, Number(maxContinuationGrace) || 2)));
    return {
      allowed: graceCount > 0,
      allowedCount: graceCount,
      rateBlocked: false,
      continuationGraceUsed: graceCount > strictAllowance,
    };
  }
  return { allowed: false, allowedCount: 0, rateBlocked: true, continuationGraceUsed: false };
}

/**
 * 构建统一的机器人自身表情包历史消息条目（同时对齐 time 与 at 时间戳字段）。
 */
export function buildAssistantStickerRecord({
  messageId = null,
  entry = null,
  fallbackId = '',
  stickerLiveText = '[表情包]',
  now = Date.now(),
} = {}) {
  return {
    messageId: messageId ? String(messageId) : null,
    sender: '我',
    text: stickerLiveText,
    plain: stickerLiveText,
    quoteTargetIsSelf: false,
    isOwner: false,
    ownerLabel: '',
    isSelf: true,
    media: [],
    hasMedia: false,
    forwardIds: [],
    hasForward: false,
    sticker: {
      id: entry?.id || fallbackId,
      desc: entry?.desc || '',
      localNote: entry?.localNote || '',
    },
    time: now,
    at: now,
  };
}
