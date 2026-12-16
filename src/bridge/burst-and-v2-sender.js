import { computeAdaptiveShortBubbleFactor } from './outbound-reply-pipeline.js';
import { captureTextReceipt } from '../runtime-metrics.js';
import { text } from '../onebot-client.js';
import { parsePlatformKey } from '../platform-key.js';
import { shouldPackLongForward } from '../group-enhancements.js';
import { mdToPlain } from '../md-to-plain.js';
import { cleanProactiveText } from '../autonomy-v20.js';
import {
  replaceKaomojiPlaceholders,
  stripKaomojiPlaceholders,
  stripKaomojiFromText,
} from '../kaomoji-lib.js';

function splitDenseParagraphForMobile(line, { triggerLen = 72, minChunkLen = 42, minTailLen = 18 } = {}) {
  const clean = String(line ?? '').replace(/[ \t]{2,}/g, ' ').trim();
  if (!clean || clean.length < triggerLen) return clean ? [clean] : [];
  const sentenceRe = /[^。！？!?…~～]+[。！？!?…~～]+['"”’）)】\]]*/g;
  const sentences = [];
  let lastIdx = 0;
  let m;
  while ((m = sentenceRe.exec(clean)) !== null) {
    if (m.index > lastIdx) {
      const gap = clean.slice(lastIdx, m.index).trim();
      if (gap) sentences.push(gap);
    }
    sentences.push(m[0].trim());
    lastIdx = m.index + m[0].length;
  }
  if (lastIdx < clean.length) {
    const tail = clean.slice(lastIdx).trim();
    if (tail) sentences.push(tail);
  }
  if (sentences.length <= 1) return [clean];

  const chunks = [];
  let acc = '';
  let consumedLen = 0;
  const totalLen = sentences.reduce((sum, seg) => sum + seg.length, 0);
  for (let i = 0; i < sentences.length; i += 1) {
    const seg = sentences[i];
    acc += seg;
    consumedLen += seg.length;
    const remainLen = totalLen - consumedLen;
    if (acc.length >= minChunkLen && remainLen >= minTailLen) {
      chunks.push(acc.trim());
      acc = '';
    }
  }
  if (acc.trim()) {
    if (chunks.length > 0 && acc.trim().length < minTailLen) {
      chunks[chunks.length - 1] = `${chunks[chunks.length - 1]}${acc.trim()}`;
    } else {
      chunks.push(acc.trim());
    }
  }
  return chunks.filter(Boolean);
}

/**
 * QQ 手机端友好排版：剥离裸 Markdown 符号，短句保持紧凑单行，
 * 多行结构化列表与高密度长段落在句末自然边界自动分段并插入空行（\n\n）。
 */
export function singleLineForQQ(s) {
  const raw = String(s ?? '').replace(/\r\n?/g, '\n').trim();
  if (!raw) return '';
  const plain = mdToPlain(raw);
  if (!plain) return '';

  const urls = [];
  const masked = plain.replace(/https?:\/\/[^\s，。；、）】\]]+/g, (u) => {
    urls.push(u);
    return `\u0000URL${urls.length - 1}\u0000`;
  });
  const unmask = (str) => str.replace(/\u0000URL(\d+)\u0000/g, (_, idx) => urls[Number(idx)] ?? '');

  const rawLines = masked
    .split(/\n+/)
    .map((l) => l.replace(/[ \t]{2,}/g, ' ').trim())
    .filter(Boolean);
  if (rawLines.length === 0) return '';

  const paragraphs = [];
  for (const line of rawLines) {
    paragraphs.push(...splitDenseParagraphForMobile(line));
  }
  const joined = paragraphs.length <= 1 ? (paragraphs[0] || '') : paragraphs.join('\n\n');
  return unmask(joined).trim();
}

export function splitLongSegment(segment, max) {
  const s = String(segment ?? '').trim();
  if (!s) return [];
  const safeMax = Number.isFinite(max) && max >= 1 ? Math.floor(max) : 500;
  if (s.length <= safeMax) return [s];

  const urlRe = /https?:\/\/[^\s，。；、]+/g;
  const urls = [];
  const masked = s.replace(urlRe, (m) => {
    urls.push(m);
    return `\u0000URL${urls.length - 1}\u0000`;
  });

  const raw = masked.split(/([，、；：,;:])/);
  const tokens = [];
  for (let i = 0; i < raw.length; i += 2) {
    tokens.push(((raw[i] ?? '') + (raw[i + 1] ?? '')).trim());
  }
  const out = [];
  let cur = '';
  const PLACEHOLDER_ALL = /\u0000URL\d+\u0000/g;
  const splitByPlaceholder = (tok) => {
    const parts = [];
    let last = 0;
    let m;
    PLACEHOLDER_ALL.lastIndex = 0;
    while ((m = PLACEHOLDER_ALL.exec(tok)) !== null) {
      if (m.index > last) parts.push({ text: tok.slice(last, m.index), isPlaceholder: false });
      parts.push({ text: m[0], isPlaceholder: true });
      last = m.index + m[0].length;
    }
    if (last < tok.length) parts.push({ text: tok.slice(last), isPlaceholder: false });
    return parts;
  };
  for (const tok of tokens) {
    if (!tok) continue;
    if (tok.length > safeMax) {
      if (cur) { out.push(cur); cur = ''; }
      for (const piece of splitByPlaceholder(tok)) {
        if (piece.isPlaceholder) { out.push(piece.text); continue; }
        for (let i = 0; i < piece.text.length;) {
          let end = Math.min(i + safeMax, piece.text.length);
          if (end < piece.text.length && end - i > 1) {
            const last = piece.text.charCodeAt(end - 1);
            if (last >= 0xd800 && last <= 0xdbff) end -= 1;
          }
          out.push(piece.text.slice(i, end));
          i += end > i ? end - i : safeMax;
        }
      }
    } else if (cur.length + tok.length <= safeMax) {
      cur += tok;
    } else {
      out.push(cur);
      cur = tok;
    }
  }
  if (cur) out.push(cur);

  return out
    .map((chunk) => chunk.replace(/\u0000URL(\d+)\u0000/g, (_, i) => urls[Number(i)] ?? ''))
    .filter(Boolean);
}

export function isCjkChar(ch) {
  if (!ch) return false;
  const code = ch.codePointAt(0);
  return (
    (code >= 0x4E00 && code <= 0x9FFF) ||
    (code >= 0x3400 && code <= 0x4DBF) ||
    (code >= 0xF900 && code <= 0xFAFF)
  );
}

export function splitByCjkSpaces(src) {
  const tokens = String(src ?? '').split(/\s+/).map((t) => t.trim()).filter(Boolean);
  if (tokens.length <= 1) return tokens;
  const groups = [];
  let cur = tokens[0];
  for (let i = 1; i < tokens.length; i++) {
    const prevLast = [...cur].pop() || '';
    const currFirst = [...tokens[i]][0] || '';
    if (isCjkChar(prevLast) || isCjkChar(currFirst)) {
      groups.push(cur);
      cur = tokens[i];
    } else {
      cur = cur + ' ' + tokens[i];
    }
  }
  if (cur) groups.push(cur);
  return groups;
}

export function planSocialTimeline(textInput, socialCfg) {
  const src = String(textInput ?? '').replace(/\r\n/g, '\n').trim();
  const rawMaxChars = Number(socialCfg?.maxReplyChars ?? 500);
  const maxChars = Number.isFinite(rawMaxChars) && rawMaxChars >= 1 ? Math.floor(rawMaxChars) : 500;
  const enabled = socialCfg?.burstEnabled !== false;
  if (!src) return { main: [], followUp: null };

  if (!enabled) {
    return { main: splitLongSegment(src, maxChars).map(singleLineForQQ), followUp: null };
  }

  const parts = splitByCjkSpaces(src);
  if (parts.length <= 1) {
    return { main: splitLongSegment(parts[0] || src, maxChars).map(singleLineForQQ), followUp: null };
  }

  const main = [];
  for (const part of parts) {
    main.push(...splitLongSegment(part, maxChars).map(singleLineForQQ));
  }
  return { main: main.filter(Boolean), followUp: null };
}

export function clampGapV2(ms, sendCfg) {
  const min = Math.max(100, Number(sendCfg.burstIntervalMinMs) || 300);
  const max = Math.max(min, Number(sendCfg.maxGapMs) || 10000);
  return Math.max(min, Math.min(max, Math.round(Number(ms) || min)));
}

export function createBurstAndV2Sender({
  SEND_TIMEOUT_MS,
  getCfg,
  getSocialV2,
  getBotForKey,
  sendChainFor,
  sendChainKey,
  rememberSendChain,
  runInActiveSendChain,
  captureSendGuard,
  redactKnownTokensOnly,
  hasKnownTokenFragment,
  escapeCqText,
  withTimeout,
  lastSendFailed,
  trySendGroupForward,
  rememberSelfSentMessageId,
  cancelProactiveCheckV2,
  markGroupMuted,
  beforeAiTextSend = null,
  getTypingScale = null,
  isProactiveSessionTurn = null,
  sleep,
  randInt,
  log,
}) {
  // 只有本实例生成的默认 auto 计划可缩短。复制、重填、按字数和固定间隔均保留原样。
  const automaticPlans = new WeakMap();
  const pendingTails = new WeakMap();
  const defaultRhythm = cfg => cfg?.burstEnabled !== false && cfg?.fastReturnAfterFirst !== false
    && cfg?.burstIntervalMinMs === 350 && cfg.burstIntervalMaxMs === 750
    && cfg.longGapProbability === 0 && cfg.maxGapMs === 10000;

  function waitTailGap(tail, index, gap) {
    if (!tail || tail.plan.samples[index] !== gap || !(gap > tail.floor)) return sleep(gap);
    const canShorten = () => {
      const cfg = getCfg();
      return cfg.socialV2?.fastPath?.enabled !== false
        && cfg.socialV2?.send === tail.plan.send && defaultRhythm(cfg.socialV2.send)
        && Number(cfg.sendDelayMs ?? 300) <= tail.floor;
    };
    if (tail.queued) return sleep(canShorten() ? tail.floor : gap);
    // 正常只用原时长的一个定时器；晚到的新任务可唤醒当前等待，但不能越过最小间隔。
    return new Promise(resolve => {
      const start = performance.now();
      const timer = setTimeout(() => { tail.expedite = null; resolve(); }, gap);
      tail.expedite = () => {
        tail.expedite = null;
        if (!canShorten()) return;
        clearTimeout(timer);
        const left = Math.ceil(tail.floor - (performance.now() - start));
        if (left > 0) setTimeout(resolve, left);
        else resolve();
      };
    });
  }

  function computeGapsV2(messages, gapMode, gapMs, gaps, sendCfg) {
    const delays = [];
    if (!messages || messages.length <= 1) return delays;
    const mode = gapMode === 'fixed' || gapMode === 'byLength' ? gapMode : 'auto';
    if (mode === 'fixed') {
      if (Array.isArray(gaps) && gaps.length >= messages.length - 1) {
        for (let i = 0; i < messages.length - 1; i++) delays.push(clampGapV2(gaps[i], sendCfg));
      } else {
        const g = clampGapV2(Number(gapMs) || Number(sendCfg.burstIntervalMinMs) || 350, sendCfg);
        for (let i = 0; i < messages.length - 1; i++) delays.push(g);
      }
    } else if (mode === 'byLength') {
      const tScale = typeof getTypingScale === 'function' ? (Number(getTypingScale()) || 1) : 1;
      const base = Number(sendCfg.gapBaseMs) || 800;
      const perChar = Number(sendCfg.gapPerCharMs) || 20;
      for (let i = 0; i < messages.length - 1; i++) {
        const chars = Math.max(1, String(messages[i] || '').length);
        const shortFactor = sendCfg?.adaptiveShortGap === true
          ? computeAdaptiveShortBubbleFactor(messages[i + 1])
          : 1;
        const rawByLen = Math.round((base + chars * perChar) * tScale * shortFactor);
        if (shortFactor < 1) {
          const adaptiveFloor = Math.min(Math.max(180, Number(sendCfg.burstIntervalMinMs) || 300), 220);
          const maxCap = Math.max(adaptiveFloor, Number(sendCfg.maxGapMs) || 10000);
          delays.push(Math.min(maxCap, Math.max(adaptiveFloor, rawByLen)));
        } else {
          delays.push(clampGapV2(rawByLen, sendCfg));
        }
      }
    } else {
      const tScale = typeof getTypingScale === 'function' ? (Number(getTypingScale()) || 1) : 1;
      const longProb = Math.min(1, Math.max(0, Number(sendCfg.longGapProbability) || 0));
      const enableAdaptiveAuto = sendCfg?.adaptiveShortGap === true;
      for (let i = 0; i < messages.length - 1; i++) {
        const useLong = longProb > 0 && Math.random() < longProb;
        const min = useLong ? (Number(sendCfg.longGapMinMs) || 5000) : (Number(sendCfg.burstIntervalMinMs) || 350);
        const max = useLong ? (Number(sendCfg.longGapMaxMs) || 10000) : (Number(sendCfg.burstIntervalMaxMs) || 900);
        const rawSample = randInt(Math.max(100, min), Math.max(100, max));
        const lenFactor = (!useLong && enableAdaptiveAuto)
          ? computeAdaptiveShortBubbleFactor(messages[i + 1])
          : 1;
        if (!useLong && enableAdaptiveAuto && lenFactor < 1) {
          const adaptiveFloor = Math.min(Math.max(180, min), 220);
          const scaled = Math.max(adaptiveFloor, Math.round(rawSample * tScale * lenFactor));
          const maxCap = Math.max(adaptiveFloor, Number(sendCfg.maxGapMs) || 10000);
          delays.push(Math.min(maxCap, scaled));
        } else {
          delays.push(clampGapV2(Math.round(rawSample * tScale * lenFactor), sendCfg));
        }
      }
    }
    if (gapMode === 'auto' && (gapMs === undefined || Number.isNaN(gapMs))
        && (gaps === undefined || (Array.isArray(gaps) && !gaps.length)) && defaultRhythm(sendCfg)) {
      automaticPlans.set(delays, { messages, send: sendCfg, samples: delays.slice() });
    }
    return delays;
  }

  function sendBurstToQQ(key, messages, socialCfgOrMin, maybeMax) {
    if (Array.isArray(messages) && messages.length > 0 && typeof beforeAiTextSend === 'function') {
      try { beforeAiTextSend(key); } catch {}
    }
    let sendChain = sendChainFor(key);
    const assertSendAllowed = captureSendGuard(key, { ai: true });
    const partsBurst = parsePlatformKey(key);
    if (!partsBurst) throw new Error(`无效会话 key: ${key}`);
    const { kind, id } = partsBurst;
    let min;
    let max;
    let longProb = 0;
    let longMin = 0;
    let longMax = 0;
    if (typeof socialCfgOrMin === 'object' && socialCfgOrMin !== null) {
      const sCfg = socialCfgOrMin;
      min = Math.max(0, Number(sCfg.burstIntervalMinMs) || 350);
      max = Math.max(min, Number(sCfg.burstIntervalMaxMs) || Math.max(min, 900));
      longProb = Math.min(1, Math.max(0, Number(sCfg.longGapProbability) || 0));
      longMin = Math.max(0, Number(sCfg.longGapMinMs) || 8000);
      longMax = Math.max(longMin, Number(sCfg.longGapMaxMs) || longMin);
    } else {
      min = Math.max(0, Number(socialCfgOrMin) || 0);
      max = Math.max(min, Number(maybeMax) || min);
    }

    const sent = [];
    for (let i = 0; i < messages.length; i++) {
      const msg = redactKnownTokensOnly(messages[i]);
      const isLast = i === messages.length - 1;
      sendChain = sendChain
        .then(async () => {
          assertSendAllowed();
          if (kind === 'private') await withTimeout(getBotForKey(key).sendPrivateMessage(Number(id), text(escapeCqText(msg))), SEND_TIMEOUT_MS, `QQ发送 ${kind}:${id}`);
          else await withTimeout(getBotForKey(key).sendGroupMessage(Number(id), text(escapeCqText(msg))), SEND_TIMEOUT_MS, `QQ发送 ${kind}:${id}`);
          sent.push(msg);
        })
        .catch((error) => {
          log(`QQ 发送失败 (${key}):`, error?.message ?? error);
          lastSendFailed.set(key, true);
        });
      if (!isLast) {
        const useLong = longProb > 0 && Math.random() < longProb;
        const delay = useLong ? randInt(longMin, longMax) : randInt(min, max);
        sendChain = sendChain.then(() => sleep(delay));
      }
    }
    return rememberSendChain(key, sendChain).then(() => sent);
  }

  async function onebotSend(kind, id, message, replyToMessageId, atUserId = null, sessionKey = '') {
    const cfg = getCfg();
    const segments = [];
    if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
      const rid = String(replyToMessageId).trim();
      if (!/^-?[1-9]\d*$/.test(rid)) throw new Error('replyToMessageId 必须是非零整数（消息 id 可能为负数）');
      segments.push({ type: 'reply', data: { id: rid } });
    }
    if (atUserId !== undefined && atUserId !== null && String(atUserId).trim() !== '') {
      const at = String(atUserId).trim();
      if (!/^\d+$/.test(at)) throw new Error('atUserId 必须是正整数 QQ 号，且不能为 all');
      segments.push({ type: 'at', data: { qq: at } });
    }
    let rawMessage = String(message ?? '');
    if (rawMessage && sessionKey && typeof isProactiveSessionTurn === 'function' && isProactiveSessionTurn(sessionKey)) {
      const cleanedProactive = cleanProactiveText(rawMessage);
      if (cleanedProactive.text) rawMessage = cleanedProactive.text;
    }
    if (cfg.socialV2?.kaomoji?.enabled === true) {
      if (rawMessage.includes('{{')) {
        rawMessage = replaceKaomojiPlaceholders(rawMessage);
      }
    } else if (rawMessage) {
      const noPh = stripKaomojiPlaceholders(rawMessage);
      const stripped = stripKaomojiFromText(noPh);
      rawMessage = stripped || noPh;
    }
    if (hasKnownTokenFragment(rawMessage)) {
      log(`发送内容包含会话令牌，已阻止发送 (${kind}:${id})`);
      throw new Error('发送内容包含会话令牌，已阻止发送');
    }
    if (rawMessage && cfg.socialV2?.send?.mobileAutoParagraph !== false) {
      const formatted = singleLineForQQ(rawMessage);
      if (formatted) rawMessage = formatted;
    }
    if (hasKnownTokenFragment(rawMessage)) {
      log(`发送内容包含会话令牌，已阻止发送 (${kind}:${id})`);
      throw new Error('发送内容包含会话令牌，已阻止发送');
    }
    segments.push({ type: 'text', data: { text: escapeCqText(rawMessage) } });
    const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
    const params = kind === 'private' ? { user_id: Number(id), message: segments } : { group_id: Number(id), message: segments };
    const targetBot = sessionKey ? getBotForKey(sessionKey) : getBotForKey(`${kind}:${id}`);
    return await targetBot.call(action, params, { timeoutMs: 20000 });
  }

  function sendMessagesV2(key, messages, delays, replyToMessageId, atUserId = null, opts = null) {
    const cfg = getCfg();
    const socialV2 = getSocialV2();
    if (hasKnownTokenFragment(messages.join(''))) {
      log(`发送内容包含会话令牌，已阻止整批发送 (${key})`);
      return Promise.reject(new Error('发送内容包含会话令牌，已阻止发送'));
    }
    if (Array.isArray(messages) && messages.length > 0 && typeof beforeAiTextSend === 'function') {
      try { beforeAiTextSend(key); } catch {}
    }
    let sendChain = sendChainFor(key);
    const assertSendAllowed = captureSendGuard(key, { ai: true });
    const partsV2 = parsePlatformKey(key);
    if (!partsV2) return Promise.reject(new Error(`无效会话 key: ${key}`));
    const { kind, id } = partsV2;
    const previousTail = pendingTails.get(sendChain);
    function enqueue(chain) {
      const registered = rememberSendChain(key, chain);
      // 只有已排在同一发送链之后的真实文字批次才施加压力；嵌套发送不会自唤醒。
      if (previousTail && previousTail.key === key && messages.length) {
        previousTail.queued = true;
        previousTail.expedite?.();
      }
      return registered;
    }
    const handleSendFailure = (error) => {
      recordReceipt?.failed?.(error);
      const errMsg = String(error?.message ?? error);
      log(`QQ 发送失败 (${key}):`, errMsg);
      if (/已被移出该群|请重新加群|不是群成员|群不存在|result=110\b/i.test(errMsg)) {
        const st = socialV2.conversations.get(key);
        if (st && !st.notInGroup) {
          st.notInGroup = true;
          cancelProactiveCheckV2(key);
          log(`[reserved2] 检测到机器人已不在 ${key} 内，已暂停该群主动冒泡定时器（重新入群收到消息后自动恢复）`);
        }
      } else if (kind === 'group' && /禁言|shut\s*up|muted|retcode[=:\s]*120\b|result[=:\s]*120\b/i.test(errMsg)) {
        markGroupMuted(key, 600, '发送触发禁言错误码');
      }
    };
    const recordReceipt = captureTextReceipt(socialV2?.conversations?.get(key));
    const confirmFirst = (sendAt) => {
      const ackAt = Date.now();
      recordReceipt?.(sendAt, ackAt);
      // 发送已确认，统计回调失败不能触发重发。
      try { opts?.onFirstBubbleSent?.(ackAt); } catch (err) {
        log('首泡回执回调失败:', err?.message ?? err);
      }
    };
    const sendSingleBubble = async (msg, i) => {
      const useReply = i === 0 ? replyToMessageId : null;
      const useAt = i === 0 ? atUserId : null;
      assertSendAllowed();
      if (
        kind === 'group'
        && !useReply
        && !useAt
        && messages.length === 1
        && shouldPackLongForward(msg, cfg.socialV2?.longForward)
      ) {
        const packed = await trySendGroupForward(id, redactKnownTokensOnly(msg), key);
        if (packed) return null;
        assertSendAllowed();
      }
      const sendRes = await onebotSend(kind, id, msg, useReply, useAt, key);
      const msgIdStr = sendRes?.message_id != null ? String(sendRes.message_id) : null;
      if (msgIdStr) rememberSelfSentMessageId(key, msgIdStr);
      return msgIdStr;
    };

    if (opts?.returnAfterFirst === true && messages.length >= 1 && (messages.length > 1 || typeof opts?.afterTail === 'function')) {
      const firstSent = [];
      const firstMessageIds = [];
      let firstError = null;
      const firstStep = sendChain
        .then(async () => {
          const sendAt = Date.now();
          const msgIdStr = await sendSingleBubble(messages[0], 0);
          confirmFirst(sendAt);
          firstSent.push(messages[0]);
          firstMessageIds.push(msgIdStr);
        })
        .catch((error) => {
          handleSendFailure(error);
          firstError = error;
        });
      const activeKey = sendChainKey(key);
      const plan = automaticPlans.get(delays);
      if (plan) automaticPlans.delete(delays);
      const tail = partsV2.platform === 'qq' && plan?.messages === messages && plan.send === cfg.socialV2?.send
        && plan.samples.length === delays.length && plan.samples.every((ms, i) => ms === delays[i])
        ? { key, plan, floor: Math.max(350, Math.ceil(Number(cfg.sendDelayMs ?? 300))), queued: false, expedite: null }
        : null;
      const tailStep = firstStep.then(() => runInActiveSendChain(activeKey, async () => {
        try {
          if (firstError) return;
          for (let i = 1; i < messages.length; i++) {
            const gap = i - 1 < delays.length ? Number(delays[i - 1]) : 0;
            if (gap > 0) await waitTailGap(tail, i - 1, gap);
            try {
              const msgIdStr = await sendSingleBubble(messages[i], i);
              await opts?.onTailBubbleSent?.(messages[i], msgIdStr, i);
            } catch (error) {
              handleSendFailure(error);
              await opts?.onTailBubbleFailed?.(error, messages[i], i);
            }
          }
          if (typeof opts?.afterTail === 'function') {
            try {
              await opts.afterTail();
            } catch (error) {
              log(`QQ 尾随动作失败 (${key}):`, error?.message ?? error);
            }
          }
        } finally {
          if (typeof opts?.onTailFinish === 'function') {
            try {
              await opts.onTailFinish();
            } catch (error) {
              log(`QQ 尾随完成回调失败 (${key}):`, error?.message ?? error);
            }
          }
        }
      }));
      if (tail) pendingTails.set(tailStep, tail);
      enqueue(tailStep);
      return firstStep.then(() => {
        if (firstError) {
          const err = new Error(`QQ 发送失败 1/${messages.length} 条：${firstError?.message ?? '未知错误'}`);
          err.sent = Object.assign([], { messageIds: [] });
          throw err;
        }
        firstSent.messageIds = firstMessageIds;
        firstSent.tailScheduled = true;
        firstSent.queuedTailCount = Math.max(0, messages.length - 1);
        return firstSent;
      });
    }

    const sent = [];
    const sentMessageIds = [];
    const failed = [];
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      sendChain = sendChain
        .then(async () => {
          const sendAt = Date.now();
          const msgIdStr = await sendSingleBubble(msg, i);
          if (!sent.length) confirmFirst(sendAt);
          sent.push(msg);
          sentMessageIds.push(msgIdStr);
        })
        .catch((error) => {
          handleSendFailure(error);
          failed.push(error);
        });
      if (i < delays.length) {
        const d = delays[i];
        sendChain = sendChain.then(() => sleep(d));
      }
    }
    return enqueue(sendChain).then(() => {
      if (failed.length > 0) {
        const err = new Error(`QQ 发送失败 ${failed.length}/${messages.length} 条：${failed[0]?.message ?? '未知错误'}`);
        sent.messageIds = sentMessageIds;
        err.sent = sent.slice();
        err.sent.messageIds = sentMessageIds.slice();
        throw err;
      }
      sent.messageIds = sentMessageIds;
      return sent;
    });
  }

  return {
    singleLineForQQ,
    splitLongSegment,
    isCjkChar,
    splitByCjkSpaces,
    planSocialTimeline,
    sendBurstToQQ,
    onebotSend,
    clampGapV2,
    computeGapsV2,
    sendMessagesV2,
  };
}
