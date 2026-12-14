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
