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
  messages = messages.map((m) => stripHiddenProactiveTags(m)).filter(Boolean);
  if (messages.length === 0) {
    return { ok: true, emptyReason: 'hidden_tag', messages: [], kaomojiApplied: '', kaomojiSkippedByProbability: false };
  }

  const kaomojiCfg = normalizeKaomojiConfig(socialV2Cfg?.kaomoji ?? DEFAULT_KAOMOJI_CONFIG);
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
      return { ok: true, emptyReason: 'kaomoji_disabled', messages: [], kaomojiApplied: '', kaomojiSkippedByProbability: false };
    }
  } else if (hasMsgKaomojiPlaceholder || (optKaomoji && messages.length > 0)) {
    const kaomojiGate = evaluateKaomojiTurnGate(st, kaomojiCfg);
    if (!kaomojiGate.allowed) {
      kaomojiSkippedByProbability = true;
      if (hasMsgKaomojiPlaceholder) {
        messages = messages.map((m) => stripKaomojiPlaceholders(m)).filter(Boolean);
        if (messages.length === 0) {
          return { ok: true, emptyReason: 'kaomoji_probability', messages: [], kaomojiApplied: '', kaomojiSkippedByProbability: true };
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
  };
}
