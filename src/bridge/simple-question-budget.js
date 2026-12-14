import { parsePlatformKey } from '../platform-key.js';

// 只认封闭、可独立理解的句式。不能仅凭字数或问号推断“不依赖上文”。
const SIMPLE_QUESTION = [
  /^\d{1,8}(?:\.\d{1,4})? *(?:[+*/×÷＋－-]|加|减|乘以?|除以) *\d{1,8}(?:\.\d{1,4})? *(?:等于多少|是多少|等于几|= *[?？])[?？]?$/u,
  /^\d{1,7}(?:\.\d{1,3})? *(?:毫米|厘米|米|千米|公里|毫克|克|千克|公斤|分钟|小时|天|秒) *(?:等于|是|有) *(?:多少|几) *(?:毫米|厘米|米|千米|公里|毫克|克|千克|公斤|分钟|小时|天|秒)[?？]?$/u,
  /^(?:什么是 *(?:CPU|GPU|SSD|RAM|DNS|HTTP|HTTPS|TCP|IP|USB|光合作用|勾股定理)|(?:CPU|GPU|SSD|RAM|DNS|HTTP|HTTPS|TCP|IP|USB|光合作用|勾股定理) *(?:是什么|是什么意思|的全称是什么))[?？]?$/iu,
  /^(?:中国|美国|英国|法国|德国|日本|韩国|意大利|加拿大|澳大利亚)的首都(?:是哪里|在哪儿?|叫什么|是什么)[?？]?$/u,
];

// 只给本进程收到的原始纯文本打标；持久化、转发、补录或合成的消息不继承。
const candidates = new WeakMap();
export function noteSimpleQuestion(key, msg, event, receivedAt, selfId) {
  const target = parsePlatformKey(key);
  const group = target?.kind === 'group';
  const segments = event?.message;
  if (target?.platform !== 'qq' || !msg || !selfId || String(event?.self_id) !== String(selfId)
      || event.post_type !== 'message' || event.message_type !== target.kind
      || event.sub_type !== (group ? 'normal' : 'friend')
      || String(group ? event.group_id : event.user_id) !== target.id
      || !msg.messageId || String(event.message_id ?? event.msg_id) !== String(msg.messageId)
      || !msg.userId || String(event.user_id) !== String(msg.userId) || msg.receivedAt !== receivedAt
      || !(receivedAt > 0) || !(Math.abs(receivedAt - Number(event.time) * 1000) <= 5000)
      || !Array.isArray(segments) || segments.length !== (group ? 2 : 1)
      || (group && (segments[0]?.type !== 'at' || String(segments[0]?.data?.qq) !== String(selfId)))) return;
  const segment = segments.at(-1);
  if (segment?.type !== 'text' || typeof segment.data?.text !== 'string') return;
  const text = segment.data.text.trim();
  if (!text || text.length > 36 || !SIMPLE_QUESTION.some(re => re.test(text))) return;
  if (typeof msg.text !== 'string' || msg.text !== msg.plain || (msg.tail && msg.tail !== msg.text)) return;
  if (group ? (!msg.text.startsWith('@') || !msg.text.endsWith(text)) : msg.text !== text) return;
  candidates.set(msg, { key, seq: msg.seq, text: msg.text, id: msg.messageId, selfId: String(selfId) });
}

export function canBudgetHistory(key, st, snapshot, cursor, opts, selfId) {
  if (opts.retry || opts.lookupContinuation || opts.silent || opts.farewell || opts.media?.length
      || !opts.scheduledAt || !(opts.wakeAt >= opts.scheduledAt)
      || st.unread?.length !== 1 || st.carryoverSummary || st.pendingWakeTimer || st.pendingWakeReason
      || snapshot.partial !== false || snapshot.messages?.length !== 1 || snapshot.recent?.length !== 0) return false;
  const msg = st.unread[0];
  const seen = candidates.get(msg);
  if (!seen || seen.key !== key || seen.selfId !== String(selfId) || seen.seq !== msg.seq || seen.id !== msg.messageId
      || seen.text !== msg.text || msg.text !== msg.plain || (msg.tail && msg.tail !== msg.text)
      || msg.isSelf || msg.quoteTargetIsSelf || msg.hasMedia || msg.media?.length || msg.hasForward || msg.forwardIds?.length
      || !(msg.receivedAt <= opts.scheduledAt) || opts.wakeAt - msg.receivedAt > 15000) return false;
  const trigger = parsePlatformKey(key)?.kind === 'group' ? 'atMention' : 'private';
  return (opts.wakeReason === trigger || opts.wakeReason === trigger + '@seq' + msg.seq)
    && st.lastUnreadSeq === msg.seq && st.lastReadThroughSeq === msg.seq - 1
    && cursor.lastDeliveredSeq === msg.seq - 1 && snapshot.readThroughSeq === msg.seq
    && snapshot.messages[0]?.seq === msg.seq && snapshot.messages[0]?.messageId === msg.messageId;
}

// Perf 10: 动态 Prompt 瘦身——按消息复杂度分配上下文预算（保留核心人设一致性，裁剪无关背景输入）
const GREETING_TIER_RE = /^(?:在吗|在不在|在嘛|早安|早上好|早呀|午安|晚安|哈喽|hello|hi|hey|你好|您好|睡了吗|忙吗|有空吗|出来玩)[？?！!。～~呀啊嘛呢]*$/iu;
const EMOTIONAL_TIER_RE = /(?:难过|委屈|伤心|开心|高兴|生气|烦死|焦虑|压力大|累死了|想你|抱抱|安慰|失恋|吵架|崩溃|心情|孤独|害怕|紧张|感动|谢谢你|喜欢你)/u;
const HISTORY_LOOKUP_TIER_RE = /(?:上次|之前|记得|还记不记得|那天|前几天|上周|上个月|去年|以前说过|承诺|约定|纪念日|生日|聊过|提到过|欠我)/u;
const TOOL_REQUEST_TIER_RE = /(?:画一张|生图|画图|发语音|说句话|点歌|放首歌|听歌|搜一下|查一下|搜索|天气|闹钟|提醒我|看视频|b站|抖音|空间|拍一拍)/iu;

/**
 * 根据消息内容与元信息评估本轮复杂度，返回推荐的上下文预算配置。
 * @param {string} rawText
 * @param {{ hasMedia?: boolean, hasForward?: boolean }} [ctx]
 */
export function classifyTurnComplexity(rawText = '', { hasMedia = false, hasForward = false } = {}) {
  const text = String(rawText ?? '').replace(/^(?:@\S+\s*)+/u, '').trim();
  if (hasMedia || hasForward) {
    return { tier: 'tool_request', maxRecentMessages: 8, memoryBudgetRatio: 0.85, allowFullHistory: false, allowLowPriorityBlocks: false };
  }
  if (!text) {
    return { tier: 'chat', maxRecentMessages: 8, memoryBudgetRatio: 0.75, allowFullHistory: false, allowLowPriorityBlocks: true };
  }
  if (TOOL_REQUEST_TIER_RE.test(text)) {
    return { tier: 'tool_request', maxRecentMessages: 6, memoryBudgetRatio: 0.65, allowFullHistory: false, allowLowPriorityBlocks: false };
  }
  if (HISTORY_LOOKUP_TIER_RE.test(text)) {
    return { tier: 'history_lookup', maxRecentMessages: 12, memoryBudgetRatio: 1.0, allowFullHistory: true, allowLowPriorityBlocks: false };
  }
  if (EMOTIONAL_TIER_RE.test(text)) {
    return { tier: 'emotional', maxRecentMessages: 10, memoryBudgetRatio: 1.0, allowFullHistory: true, allowLowPriorityBlocks: true };
  }
  if (text.length <= 36 && SIMPLE_QUESTION.some((re) => re.test(text))) {
    return { tier: 'simple_question', maxRecentMessages: 0, memoryBudgetRatio: 0.25, allowFullHistory: false, allowLowPriorityBlocks: false };
  }
  if (text.length <= 16 && GREETING_TIER_RE.test(text)) {
    return { tier: 'greeting', maxRecentMessages: 2, memoryBudgetRatio: 0.35, allowFullHistory: false, allowLowPriorityBlocks: false };
  }
  return { tier: 'chat', maxRecentMessages: 8, memoryBudgetRatio: 0.75, allowFullHistory: false, allowLowPriorityBlocks: true };
}
