/**
 * 对话合并（滑动防抖等待）纯逻辑工具 (src/message-merge.js)
 *
 * 收到消息后不立刻唤醒 AI，而是进入可配置的等待期；期间陆续发来的多条消息
 * 会滑动顺延（受最长总等待上限约束），待对方说完停顿后再合并进同一次唤醒，
 * 既防止拆开刷屏，也明显节省每轮调用与上下文开销。
 */

import { looksLikeUnfinished } from './v2-wait.js';

export const DEFAULT_MESSAGE_MERGE_WAIT_MS = 2000;
export const DEFAULT_MESSAGE_MERGE_MAX_WAIT_MS = 10000;
export const DEFAULT_PUNCT_FAST_WAIT_MS = 220;
export const DIRECT_CALLOUT_WAKE_REASON_RE = /^(?:atMention|nameMention|poke|direct)\b/i;

// Perf 08: 智能消息合并分级匹配表
const QUICK_GREETING_RE = /^(?:在吗|在不在|在嘛|哈喽|hello|hi|hey|早安|早呀|早上好|午安|晚安|睡了吗|起床了吗|忙吗|有空吗|出来玩|出来聊)[？?！!。～~呀啊嘛呢]*$/iu;
const SHORT_CLOSED_QUESTION_RE = /^(?:你(?:叫什么名字?|是谁|多大了|在哪[里儿]?|在干嘛|在做什么)|现在几点了?|今天(?:几号|星期几|周几)|明天(?:星期几|周几)|怎么了|怎么回事)[？?！!呀啊呢]*$/iu;
const COMPLETE_SHORT_CHAT_RE = /^(?:今天过得怎么样|最近怎么样|吃饭了吗|吃了啥|干嘛呢|在忙啥|好久不见|谢谢|谢啦|好的|收到|明白|可以|没问题|太棒了|真不错)[？?！!。～~呀啊嘛呢]*$/iu;
const TRANSITION_LEADIN_RE = /(?:我跟你说个事|跟你讲个事|问你个事|问你个问题|给你看个东西|听我说|跟你说一下|有件事|说个事|等会发你|你看这个|先别走)[，,。！!~～]*$/u;
const ELLIPSIS_OR_TRAIL_RE = /(?:\.{2,}|。{2,}|…+)$/u;

/**
 * Perf 08: 在线学习每个用户连续发消息的时间间隔 EMA（轻量 LRU，上限 512 人），
 * 自动区分「连发多条气泡党」与「单句说完党」，降低抢话与误切分概率。
 */
export function createUserCadenceLearner({ maxUsers = 512 } = {}) {
  const cap = Math.max(32, Math.round(Number(maxUsers) || 512));
  const users = new Map();

  function observe(userId, nowMs = Date.now()) {
    const uid = String(userId ?? '').trim();
    if (!uid || !(nowMs > 0)) return null;
    const prev = users.get(uid);
    if (!prev) {
      if (users.size >= cap) {
        const oldestKey = users.keys().next().value;
        if (oldestKey !== undefined) users.delete(oldestKey);
      }
      const entry = { lastAt: nowMs, emaMs: 0, samples: 0, burstCount: 0 };
      users.set(uid, entry);
      return entry;
    }
    const gap = nowMs - prev.lastAt;
    prev.lastAt = nowMs;
    // 移至 Map 尾部维持 LRU
    users.delete(uid);
    users.set(uid, prev);
    if (gap >= 120 && gap <= 4500) {
      prev.samples += 1;
      prev.emaMs = prev.emaMs > 0 ? Math.round(prev.emaMs * 0.65 + gap * 0.35) : gap;
      if (gap <= 1400) prev.burstCount += 1;
    }
    return prev;
  }

  function getHint(userId) {
    const uid = String(userId ?? '').trim();
    const rec = uid ? users.get(uid) : null;
    if (!rec || rec.samples < 3) {
      return { style: 'unknown', emaMs: rec?.emaMs || 0, samples: rec?.samples || 0 };
    }
    const burstRatio = rec.burstCount / Math.max(1, rec.samples);
    if (rec.emaMs <= 1250 || burstRatio >= 0.6) {
      return { style: 'burst', emaMs: rec.emaMs, samples: rec.samples };
    }
    if (rec.emaMs >= 2400 && burstRatio <= 0.25) {
      return { style: 'single', emaMs: rec.emaMs, samples: rec.samples };
    }
    return { style: 'normal', emaMs: rec.emaMs, samples: rec.samples };
  }

  return { observe, getHint, size: () => users.size };
}

/**
 * Perf 08: 按消息完整度、图文组合状态与用户发言节奏计算智能防抖建议毫秒数。
 */
export function classifySmartMergeWaitMs(text = '', {
  hasMedia = false,
  isBurstContinuation = false,
  cadenceStyle = 'unknown',
  baseWaitMs = 600,
} = {}) {
  const raw = String(text ?? '').trim();
  const body = raw.replace(/^(?:@\S+\s*)+/u, '').trim();
  const base = Math.max(80, Math.round(Number(baseWaitMs) || 600));

  // 图文组合或连续多条输入：动态延长，等待组合完整
  if (hasMedia) {
    return Math.min(Math.max(base, 650), 1600);
  }
  if (!body) return base;
  if (ELLIPSIS_OR_TRAIL_RE.test(body) || looksLikeUnfinished(body)) {
    return Math.max(600, Math.min(base, 1200));
  }
  if (TRANSITION_LEADIN_RE.test(body)) {
    return Math.min(base, 400);
  }

  let suggested = null;
  if (QUICK_GREETING_RE.test(body)) {
    suggested = 50;
  } else if (SHORT_CLOSED_QUESTION_RE.test(body)) {
    suggested = 80;
  } else if (COMPLETE_SHORT_CHAT_RE.test(body)) {
    suggested = 120;
  }

  if (suggested !== null) {
    if (isBurstContinuation) return Math.min(base, Math.max(suggested + 180, 260));
    if (cadenceStyle === 'burst') return Math.min(base, Math.max(suggested + 120, 180));
    return Math.min(base, suggested);
  }

  if (isBurstContinuation) {
    return Math.min(Math.max(base, 500), 1500);
  }
  if (cadenceStyle === 'burst') {
    return Math.min(Math.round(base * 1.25), 1800);
  }
  if (body.length >= 2 && body.length <= 28 && (hasTerminalSentencePunctuation(body) || isCompleteQuestion(body))) {
    const isStrongQueryOrExclaim = /[？?！!]$/u.test(body) || isCompleteQuestion(body);
    return Math.min(base, (isStrongQueryOrExclaim || cadenceStyle === 'single') ? 65 : 85);
  }
  if (cadenceStyle === 'single' && hasTerminalSentencePunctuation(body)) {
    return Math.min(base, 85);
  }
  return null;
}

/** 系统/定时/即时类唤醒原因不参与对话合并防抖等待 */
const IMMEDIATE_WAKE_REASON_RE = /^(?:bootstrap|admin|reminder|proactiveCheck|ownerMorningAlarm|ownerEventAlarm|timeout|replyCheck|fact_check(?:_auto)?|trpg_crit|tabletop_host|group_increase|ncm_track_change|ncm_solo_open|ncm_invite_auto|ncmTrackChange|ncmSoloOpen|ncmInviteAuto)\b/i;

/**
 * 判断消息是否以明确的完句终结标点（？ / ? / ！ / ! / 。 / ～ / ~）收束，且非省略号、非单字符“？”试探、非半截话。
 */
export function hasTerminalSentencePunctuation(text = '') {
  const raw = String(text ?? '').trim();
  if (!raw || looksLikeUnfinished(raw)) return false;
  const noLeadingAt = raw.replace(/^(?:@\S+\s*)+/u, '').trim();
  const stripped = noLeadingAt.replace(/[”"’'）)】\]\s]+$/u, '');
  if (!stripped) return false;
  if (/(?:\.{2,}|。{2,}|…+|～{3,}|~{3,})$/u.test(stripped)) return false;
  if (!/[？?！!。～~]$/u.test(stripped)) return false;
  const bodyWithoutTerminal = stripped.replace(/[？?！!。～~]+$/u, '').trim();
  return [...bodyWithoutTerminal].length >= 2;
}

// Only shorten a complete direct question after four separated, recent
// messages by this same sender. receivedAt is live-only, never restored.
export function canShortenQuestionWindow(history, latest, now = Date.now()) {
  if (!Array.isArray(history) || !latest?.userId || latest.isSelf || latest.hasMedia || latest.hasForward
    || latest.recalled || !(latest.receivedAt > 0) || latest.receivedAt > now
    || now - latest.receivedAt > 1000 || history.at(-1) !== latest) return false;
  const text = String(latest.tail || latest.plain || latest.text || '').trim();
  if (looksLikeUnfinished(text) || (!/[?？]$/u.test(text) && !isCompleteQuestion(text))) return false;
  let next = latest.receivedAt;
  let gaps = 0;
  for (let i = history.length - 2; i >= 0 && i >= history.length - 40; i--) {
    const msg = history[i];
    if (!msg || msg.isSelf || msg.userId !== latest.userId) continue;
    if (msg.recalled || !(msg.receivedAt > 0) || now - msg.receivedAt > 180_000
      || next - msg.receivedAt < 2500) return false;
    next = msg.receivedAt;
    if (++gaps === 4) return true;
  }
  return false;
}

// 口语问句常省略问号。只识别明确的疑问结尾，单字试探、分段输入和省略号保留原等待。
function isCompleteQuestion(text) {
  const raw = String(text ?? '').trim();
  if (raw.length > 120 || /[\r\n…]|\.{2,}/u.test(raw)) return false;
  // Strip only trailing emoji for classification. Leave the actual message untouched.
  const body = raw.replace(/^(?:@\S+\s*)+/u, '');
  const s = body.replace(/(?:\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?\s*){1,2}$/u, '').trim();
  if (s.length < 3 || s.length > 80 || looksLikeUnfinished(s)) return false;
  if (s !== body && hasTerminalSentencePunctuation(s)) return true;
  if (/[\p{Script=Han}\d](?:吗|呢|几点|多少|哪[里个儿]|好不好|行不行|对不对|是不是|能不能|怎么样|怎么办|什么|啥)$/u.test(s)) return true;
  // Anchor short colloquial questions so "我不知道你是谁" keeps the normal window.
  return /^(?:你(?:是谁|在干嘛|在做什么|叫什么名字|多大了|在哪|在不在)|现在几点了?|今天(?:几号|星期几|周几)|明天(?:星期几|周几)|几点了|怎么回事|怎么了|发生什么事了)[呀啊]?$/.test(s);
}

/**
 * 群聊直接点名（@ / 叫名字 / 拍一拍）完句秒通防抖计算：
 * 当群友话已说完（非逗号/“我跟你说/等一下”等半截话）时，直接走 directBatchMs（默认 500ms）极速唤醒，立省 1.5s；
 * 若进一步携带明确完句终结标点且开启 punctFastMs（如 220ms），压至 220ms 秒级发车；
 * 若检测到对方话没说完（looksLikeUnfinished === true），自动保留完整 mergeWaitMs（默认 2000ms）合并后续气泡。
 */
export function resolveSmartDirectMergeWaitMs({
  isGroup = false,
  reason = '',
  lastMessageText = '',
  mergeWaitMs = DEFAULT_MESSAGE_MERGE_WAIT_MS,
  directBatchMs = 500,
  punctFastMs = 0,
  adaptiveQuestions = false,
  smartMerge = false,
  hasMedia = false,
  isBurstContinuation = false,
  cadenceStyle = 'unknown',
} = {}) {
  const baseWait = Math.max(200, Math.round(Number(mergeWaitMs) || DEFAULT_MESSAGE_MERGE_WAIT_MS));
  if (!isGroup) return baseWait;
  const cleanReason = String(reason ?? '').trim();
  if (!DIRECT_CALLOUT_WAKE_REASON_RE.test(cleanReason)) return baseWait;
  if (looksLikeUnfinished(lastMessageText)) return baseWait;
  const fastWait = Math.max(200, Math.round(Number(directBatchMs) || 500));
  if (smartMerge) {
    const smartMs = classifySmartMergeWaitMs(lastMessageText, {
      hasMedia,
      isBurstContinuation,
      cadenceStyle,
      baseWaitMs: fastWait,
    });
    if (smartMs !== null) return Math.min(baseWait, smartMs);
  }
  if (Number(punctFastMs) > 0 && (hasTerminalSentencePunctuation(lastMessageText) || (adaptiveQuestions && isCompleteQuestion(lastMessageText)))) {
    const sprintWait = Math.max(50, Math.round(Number(punctFastMs)));
    return Math.min(baseWait, fastWait, sprintWait);
  }
  return Math.min(baseWait, fastWait);
}

/**
 * 私聊完句终结标点极速防抖计算：
 * 普通私聊默认等待 privateWaitMs（600ms）；当带有明确完句问号/感叹号/句号且开启 punctFastMs 时缩至 220ms 秒回；
 * 开启 Perf 08 智能合并（smartMerge）时，短问候/封闭短问句进一步压缩至 50~120ms，过渡句 400ms，未完结 600ms。
 */
export function resolvePrivateFastMergeWaitMs({
  lastMessageText = '',
  mergeWaitMs = DEFAULT_MESSAGE_MERGE_WAIT_MS,
  privateWaitMs = undefined,
  privateMergeWaitMs = undefined,
  punctFastMs = 0,
  adaptiveQuestions = false,
  smartMerge = false,
  hasMedia = false,
  isBurstContinuation = false,
  cadenceStyle = 'unknown',
} = {}) {
  const rawPriv = privateWaitMs !== undefined ? privateWaitMs : privateMergeWaitMs;
  const privNum = Number(rawPriv);
  // 私聊防抢话优先级独立于群聊对话合并：绝不受群聊 mergeWaitMs 下限封顶压制
  const clampedPriv = Math.min(30000, Math.max(150, Math.round(Number.isFinite(privNum) && privNum > 0 ? privNum : 600)));
  // 当用户显式将私聊防抢话等待调高至 > 1000ms（如 1.5s~30s）时，优先完整保障防抢话窗口，不被完句 220ms / 50ms 提前截断
  if (clampedPriv > 1000) {
    return clampedPriv;
  }
  if (smartMerge) {
    const smartMs = classifySmartMergeWaitMs(lastMessageText, {
      hasMedia,
      isBurstContinuation,
      cadenceStyle,
      baseWaitMs: clampedPriv,
    });
    if (smartMs !== null) return Math.min(clampedPriv, smartMs);
  }
  if (Number(punctFastMs) > 0 && (hasTerminalSentencePunctuation(lastMessageText) || (adaptiveQuestions && isCompleteQuestion(lastMessageText)))) {
    const sprintWait = Math.max(50, Math.round(Number(punctFastMs)));
    return Math.min(clampedPriv, sprintWait);
  }
  return clampedPriv;
}

/**
 * 归一化对话合并配置，确保等待期与最长等待上限处于安全范围。
 * @param {Record<string, any>} [wakeCfg]
 * @returns {{ enabled: boolean, waitMs: number, maxWaitMs: number }}
 */
export function normalizeMessageMergeConfig(wakeCfg = {}) {
  const src = wakeCfg && typeof wakeCfg === 'object' ? wakeCfg : {};
  const enabled = src.messageMergeEnabled !== false;
  const rawWait = Number(src.messageMergeWaitMs);
  const waitMs = Number.isFinite(rawWait)
    ? Math.min(30000, Math.max(500, Math.round(rawWait)))
    : DEFAULT_MESSAGE_MERGE_WAIT_MS;
  const minMaxWait = Math.max(waitMs, 1000);
  const rawMax = Number(src.messageMergeMaxWaitMs);
  const maxWaitMs = Number.isFinite(rawMax)
    ? Math.min(60000, Math.max(minMaxWait, Math.round(rawMax)))
    : Math.min(60000, Math.max(minMaxWait, DEFAULT_MESSAGE_MERGE_MAX_WAIT_MS));
  return { enabled, waitMs, maxWaitMs };
}

/**
 * 判断该唤醒原因是否属于普通聊天的消息触发（应当应用对话合并防抖）。
 * @param {string} [reason]
 * @returns {boolean}
 */
export function shouldApplyMessageMerge(reason) {
  const clean = String(reason ?? '').trim();
  if (!clean) return false;
  return !IMMEDIATE_WAKE_REASON_RE.test(clean);
}

/**
 * 计算滑动防抖顺延后的等待毫秒数，保证总等待时间不会突破 maxWaitMs。
 * @param {{ nowMs?: number, firstMessageAt?: number, waitMs?: number, maxWaitMs?: number }} [params]
 * @returns {{ delayMs: number, reset: boolean, capped: boolean }}
 */
export function computeMessageMergeDelay({
  nowMs = Date.now(),
  firstMessageAt = 0,
  waitMs = DEFAULT_MESSAGE_MERGE_WAIT_MS,
  maxWaitMs = DEFAULT_MESSAGE_MERGE_MAX_WAIT_MS,
} = {}) {
  const rawWaitNum = Number(waitMs);
  const cleanWait = Math.max(45, Math.round(Number.isFinite(rawWaitNum) && rawWaitNum > 0 ? rawWaitNum : DEFAULT_MESSAGE_MERGE_WAIT_MS));
  const cleanMax = Math.max(cleanWait, Math.round(Number(maxWaitMs) || DEFAULT_MESSAGE_MERGE_MAX_WAIT_MS));
  const firstAt = Number(firstMessageAt) || 0;
  if (firstAt <= 0) {
    return { delayMs: cleanWait, reset: true, capped: false };
  }
  const elapsed = Math.max(0, Number(nowMs) - firstAt);
  const remainingCap = Math.max(0, cleanMax - elapsed);
  if (remainingCap <= 50) {
    return { delayMs: 0, reset: false, capped: true };
  }
  return {
    delayMs: Math.min(cleanWait, remainingCap),
    reset: true,
    capped: remainingCap < cleanWait,
  };
}

/**
 * 已有待唤醒定时器时，综合原原因、新到达原因与剩余截止时间决策是否顺延或提前收口。
 * 核心约束：已经排定的即时/系统唤醒绝不会被后续普通消息延后。
 * @param {object} params
 * @returns {{ action: 'keep'|'defer'|'shorten', finalReason: string, delayMs?: number, resetFirstAt?: boolean }}
 */
export function resolveExistingWakeUpdate({
  curReason = '',
  nextReason = '',
  curPriority = 0,
  nextPriority = 0,
  nowMs = Date.now(),
  firstMessageAt = 0,
  deadlineAt = 0,
  immediateDeadlineAt = 0,
  mergeEnabled = true,
  waitMs = DEFAULT_MESSAGE_MERGE_WAIT_MS,
  maxWaitMs = DEFAULT_MESSAGE_MERGE_MAX_WAIT_MS,
  normalTargetMs = 500,
  normalBatchMs = 2800,
  curIsDirect = false,
  nextIsDirect = false,
  nextDirectFast = false,
} = {}) {
  const upgraded = Number(nextPriority) > Number(curPriority);
  const finalReason = String(upgraded ? nextReason : (curReason || nextReason)).trim();
  const curImmediate = !shouldApplyMessageMerge(curReason);
  const nextImmediate = !shouldApplyMessageMerge(nextReason);
  const finalImmediate = !shouldApplyMessageMerge(finalReason);
  const alreadyLockedImmediate = curImmediate || Number(immediateDeadlineAt) > 0;
  const anyImmediate = alreadyLockedImmediate || nextImmediate || finalImmediate;
  const curRemaining = deadlineAt > 0 ? Math.max(0, deadlineAt - nowMs) : Infinity;
  const immRemaining = Number(immediateDeadlineAt) > 0 ? Math.max(0, Number(immediateDeadlineAt) - nowMs) : Infinity;
  const effectiveRemaining = Math.min(curRemaining, immRemaining);

  if (!alreadyLockedImmediate && (finalImmediate || nextImmediate)) {
    const clampedDelay = Number.isFinite(effectiveRemaining)
      ? Math.min(normalTargetMs, effectiveRemaining)
      : normalTargetMs;
    return {
      action: 'shorten',
      finalReason,
      delayMs: clampedDelay,
      resetFirstAt: true,
      lockImmediate: true,
    };
  }

  if (anyImmediate) {
    if ((finalImmediate || nextImmediate || nextIsDirect) && normalTargetMs + 20 < effectiveRemaining) {
      return {
        action: 'shorten',
        finalReason,
        delayMs: normalTargetMs,
        resetFirstAt: true,
        lockImmediate: true,
      };
    }
    return { action: 'keep', finalReason, lockImmediate: true };
  }

  if (mergeEnabled) {
    const rawWaitNum = Number(waitMs);
    const fastTargetMs = Number.isFinite(rawWaitNum) && rawWaitNum > 0
      ? Math.min(normalTargetMs, Math.max(45, Math.round(rawWaitNum)))
      : normalTargetMs;
    if (nextDirectFast && fastTargetMs + 20 < effectiveRemaining) {
      return {
        action: 'shorten',
        finalReason,
        delayMs: fastTargetMs,
        resetFirstAt: true,
      };
    }
    const { delayMs, reset } = computeMessageMergeDelay({
      nowMs,
      firstMessageAt: firstMessageAt || nowMs,
      waitMs,
      maxWaitMs,
    });
    if (reset) {
      return { action: 'defer', finalReason, delayMs, resetFirstAt: false };
    }
    return { action: 'keep', finalReason };
  }

  if (nextIsDirect && !curIsDirect && normalBatchMs > normalTargetMs + 500 && normalTargetMs + 20 < effectiveRemaining) {
    return { action: 'shorten', finalReason, delayMs: normalTargetMs, resetFirstAt: true };
  }
  return { action: 'keep', finalReason };
}
