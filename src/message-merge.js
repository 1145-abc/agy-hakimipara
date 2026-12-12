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

/** 系统/定时/即时类唤醒原因不参与对话合并防抖等待 */
const IMMEDIATE_WAKE_REASON_RE = /^(?:bootstrap|admin|reminder|proactiveCheck|ownerMorningAlarm|ownerEventAlarm|timeout|replyCheck|fact_check(?:_auto)?|trpg_crit|group_increase|ncm_track_change|ncm_solo_open|ncm_invite_auto|ncmTrackChange|ncmSoloOpen|ncmInviteAuto)\b/i;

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
} = {}) {
  const baseWait = Math.max(200, Math.round(Number(mergeWaitMs) || DEFAULT_MESSAGE_MERGE_WAIT_MS));
  if (!isGroup) return baseWait;
  const cleanReason = String(reason ?? '').trim();
  if (!DIRECT_CALLOUT_WAKE_REASON_RE.test(cleanReason)) return baseWait;
  if (looksLikeUnfinished(lastMessageText)) return baseWait;
  const fastWait = Math.max(200, Math.round(Number(directBatchMs) || 500));
  if (Number(punctFastMs) > 0 && (hasTerminalSentencePunctuation(lastMessageText) || (adaptiveQuestions && isCompleteQuestion(lastMessageText)))) {
    const sprintWait = Math.max(150, Math.round(Number(punctFastMs)));
    return Math.min(baseWait, fastWait, sprintWait);
  }
  return Math.min(baseWait, fastWait);
}

/**
 * 私聊完句终结标点极速防抖计算：
 * 普通私聊默认等待 privateWaitMs（600ms）；当带有明确完句问号/感叹号/句号且开启 punctFastMs 时缩至 220ms 秒回。
 */
export function resolvePrivateFastMergeWaitMs({
  lastMessageText = '',
  mergeWaitMs = DEFAULT_MESSAGE_MERGE_WAIT_MS,
  privateWaitMs = undefined,
  privateMergeWaitMs = undefined,
  punctFastMs = 0,
  adaptiveQuestions = false,
} = {}) {
  const baseWait = Math.max(200, Math.round(Number(mergeWaitMs) || DEFAULT_MESSAGE_MERGE_WAIT_MS));
  const rawPriv = privateWaitMs !== undefined ? privateWaitMs : privateMergeWaitMs;
  const privNum = Number(rawPriv);
  const clampedPriv = Math.min(baseWait, Math.min(30000, Math.max(150, Math.round(Number.isFinite(privNum) && privNum > 0 ? privNum : 600))));
  if (Number(punctFastMs) > 0 && (hasTerminalSentencePunctuation(lastMessageText) || (adaptiveQuestions && isCompleteQuestion(lastMessageText)))) {
    const sprintWait = Math.max(150, Math.round(Number(punctFastMs)));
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
  const cleanWait = Math.max(150, Math.round(Number.isFinite(rawWaitNum) && rawWaitNum > 0 ? rawWaitNum : DEFAULT_MESSAGE_MERGE_WAIT_MS));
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
      ? Math.min(normalTargetMs, Math.max(150, Math.round(rawWaitNum)))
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
