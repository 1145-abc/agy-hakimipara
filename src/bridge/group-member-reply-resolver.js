import { lookupLocalMessageByIdOrSeq } from './outbound-reply-pipeline.js';
/**
 * 群成员名片/归属校验与引用回复消息解析器
 * (src/bridge/group-member-reply-resolver.js)
 *
 * 从 src/bridge.js 渐进剥离：
 * - 群成员名片缓存、整群列表回退查询与拍一拍成员归属 fail-closed 校验
 * - 引用消息跨群/跨私聊防越权校验、seq 本地映射与“是否引用机器人自己”判定
 */
import { parsePlatformKey, makePlatformKey } from '../platform-key.js';
import { sanitizeDisplayName } from '../memory-sqlite.js';
import { extractForwardIds, sanitizeForwardId } from '../forward.js';

const GROUP_MEMBER_NAME_TTL_MS = 5 * 60 * 1000;
const GROUP_MEMBER_IDS_TTL_MS = 60 * 1000;
const REPLY_INFO_TTL_MS = 10 * 60 * 1000;
const REPLY_NEGATIVE_TTL_MS = 5 * 1000;

// 只认本进程实际收到的明文消息。持久化恢复、模型参数和撤回占位符均无法复制此关联。
const incomingRefs = new WeakMap();
export function rememberIncomingRef(key, msg) {
  if (!msg?.messageId || msg.isSelf || msg.hasMedia || msg.hasForward || msg.recalled) return;
  if (!/^-?[1-9]\d*$/.test(msg.messageId) || !Number.isSafeInteger(Number(msg.messageId))) return;
  incomingRefs.set(msg, { key, id: String(msg.messageId), ts: Date.now() });
}

// 快发仅接受近期真实入站的消息 ID。序号别名、歧义和恢复记录交给回合结束时的解析器。
export function canStreamIncomingReply(key, st, id, throughSeq) {
  if (!Array.isArray(st?.recentMessages) || !Number.isSafeInteger(throughSeq)) return false;
  let target;
  for (const msg of st.recentMessages) {
    if (!msg) continue;
    if (String(msg.seq) === id && String(msg.messageId) !== id) return false;
    if (String(msg.messageId) !== id) continue;
    if (target || msg.recalled || msg.isSelf || msg.hasMedia || msg.hasForward
      || !Number.isSafeInteger(msg.seq) || msg.seq <= 0 || msg.seq > throughSeq) return false;
    target = msg;
  }
  const ref = incomingRefs.get(target);
  return Boolean(ref && ref.key === key && ref.id === id && Date.now() - ref.ts < REPLY_INFO_TTL_MS);
}

function joinLookup(inFlight, key, load) {
  if (inFlight.has(key)) return inFlight.get(key);
  const job = Promise.resolve().then(load).finally(() => inFlight.delete(key));
  inFlight.set(key, job);
  return job;
}

export function createGroupMemberAndReplyResolver({
  getBotForKey,
  segmentsToText,
  extractMediaFromSegments,
  rememberSeenForwardIds,
  log = () => {},
}) {
  const groupMemberNameCache = new Map();
  const groupMemberIdsCache = new Map();
  const replyInfoCache = new Map();
  const namesInFlight = new Map();
  const listsInFlight = new Map();
  const messagesInFlight = new Map();
  const loadMembers = (key, gid) => joinLookup(listsInFlight, key,
    () => getBotForKey(key).getGroupMemberList(Number(gid)));

  // 只合并同一连接代际、同一会话的原始只读请求。调用方各自检查撤回和权限；
  // 独立于发送/成员资格校验，短预算不影响这些调用，也不共享调用方的提交权限。
  const incomingReads = new WeakMap();
  function incomingPeer(bot) {
    let peer = incomingReads.get(bot);
    const epoch = `${bot._connectionEpoch}:${bot._httpEpoch}`;
    if (!peer || peer.epoch !== epoch) {
      peer = { epoch, tag: Symbol(), jobs: new Map() };
      incomingReads.set(bot, peer);
    }
    return peer;
  }

  function incomingRead(scope, session, operation, read) {
    const bot = getBotForKey(session);
    return joinLookup(incomingPeer(bot).jobs, `${session}:${operation}`, () => {
      if (!scope.active()) return null;
      const timeoutMs = Math.max(1, scope.deadline - Date.now());
      return Promise.race([read(bot, { timeoutMs }), scope.expired]);
    });
  }

  function pruneGroupMemberNameCache() {
    const now = Date.now();
    for (const [k, v] of groupMemberNameCache) {
      if (now - v.ts > GROUP_MEMBER_NAME_TTL_MS) groupMemberNameCache.delete(k);
    }
    if (groupMemberNameCache.size > 2000) {
      const keys = [...groupMemberNameCache.keys()].slice(0, groupMemberNameCache.size - 2000);
      for (const k of keys) groupMemberNameCache.delete(k);
    }
  }

  async function assertGroupMember(groupId, userId, platform = '') {
    const gid = String(groupId);
    const uid = String(userId);
    const parsedG = parsePlatformKey(gid);
    const targetKey = parsedG ? parsedG.key : (platform ? makePlatformKey(platform, 'group', gid) : `group:${gid}`);
    const bareGid = parsedG ? parsedG.id : gid;
    let cached = groupMemberIdsCache.get(targetKey);
    if (!cached || Date.now() - cached.ts > GROUP_MEMBER_IDS_TTL_MS) {
      let list;
      try {
        list = await loadMembers(targetKey, bareGid);
      } catch (error) {
        return `无法获取群 ${targetKey} 的成员列表：${error?.message ?? error}`;
      }
      const members = Array.isArray(list) ? list : (list?.data ?? []);
      const ids = new Set(members.map((m) => String(m?.user_id ?? '')).filter(Boolean));
      if (!ids.size) return `群 ${targetKey} 的成员列表为空，无法校验拍一拍目标`;
      cached = { ids, ts: Date.now() };
      groupMemberIdsCache.set(targetKey, cached);
      if (groupMemberIdsCache.size > 50) {
        for (const [k, v] of groupMemberIdsCache) {
          if (Date.now() - v.ts > 10 * 60 * 1000) groupMemberIdsCache.delete(k);
        }
      }
    }
    return cached.ids.has(uid) ? null : `ID ${uid} 不是群 ${bareGid} 的成员，已拒绝拍一拍`;
  }

  async function resolveGroupMemberName(groupId, userId, platform = '', scope = null) {
    const parsedG = parsePlatformKey(String(groupId));
    const bareGid = parsedG ? parsedG.id : String(groupId);
    const sKey = parsedG ? parsedG.key : (platform ? makePlatformKey(platform, 'group', bareGid) : `group:${bareGid}`);
    const key = `${sKey}:${String(userId)}`;
    const hit = groupMemberNameCache.get(key);
    if (hit && Date.now() - hit.ts < GROUP_MEMBER_NAME_TTL_MS) return hit.name;
    if (scope) return fetchMemberName(key, sKey, bareGid, userId, scope);
    return joinLookup(namesInFlight, key, () => fetchMemberName(key, sKey, bareGid, userId));
  }

  async function fetchMemberName(key, sKey, bareGid, userId, scope = null) {
    try {
      let name = null;
      try {
        const info = scope
          ? await incomingRead(scope, sKey, `name:${userId}`, (bot, opts) => bot.getGroupMemberInfo(Number(bareGid), Number(userId), opts))
          : await getBotForKey(sKey).getGroupMemberInfo(Number(bareGid), Number(userId));
        name = sanitizeDisplayName(info?.card || info?.nickname) || null;
      } catch {}
      if (scope && !scope.active()) return null;
      const names = [];
      if (name) {
        names.push([key, name]);
      } else {
        const list = scope
          ? await incomingRead(scope, sKey, 'members', (bot, opts) => bot.getGroupMemberList(Number(bareGid), opts))
          : await loadMembers(sKey, bareGid);
        if (scope && !scope.active()) return null;
        const members = Array.isArray(list) ? list : (list?.data ?? []);
        for (const m of members) {
          const n = sanitizeDisplayName(m?.card || m?.nickname) || null;
          if (!n) continue;
          names.push([`${sKey}:${String(m.user_id)}`, n]);
          if (String(m.user_id) === String(userId)) name = n;
        }
      }
      const ts = Date.now();
      const save = () => {
        for (const [id, value] of names) groupMemberNameCache.set(id, { name: value, ts });
        pruneGroupMemberNameCache();
      };
      if (scope) scope.effects.push(save);
      else save();
      return name;
    } catch {
      return null;
    }
  }

  function pruneReplyInfoCache() {
    if (replyInfoCache.size <= 1000) return;
    const now = Date.now();
    for (const [k, v] of replyInfoCache) {
      if (now - v.ts > REPLY_INFO_TTL_MS) replyInfoCache.delete(k);
    }
    if (replyInfoCache.size > 1000) {
      const oldestKey = replyInfoCache.keys().next().value;
      if (oldestKey !== undefined) replyInfoCache.delete(oldestKey);
    }
  }

  async function resolveReplyInfo(kind, convId, messageId, selfId = null, platform = '', scope = null) {
    pruneReplyInfoCache();
    const sKey = platform ? makePlatformKey(platform, kind, convId) : `${kind}:${String(convId)}`;
    const cacheKey = `${sKey}:${String(messageId)}`;
    if (scope && !/^-?[1-9]\d*$/.test(String(messageId))) return null;
    const hit = replyInfoCache.get(cacheKey);
    const peer = scope ? incomingPeer(getBotForKey(sKey)).tag : null;
    if (hit && (!scope || (hit.peer === peer && hit.selfId === selfId))
      && Date.now() - hit.ts < (hit.info ? REPLY_INFO_TTL_MS : REPLY_NEGATIVE_TTL_MS)) return hit.info;
    const remember = (info) => {
      const ts = Date.now();
      const save = () => replyInfoCache.set(cacheKey, scope ? { info, ts, peer, selfId } : { info, ts });
      if (scope) scope.effects.push(save);
      else save();
      return info;
    };
    try {
      const numericId = Number(messageId);
      if (!Number.isSafeInteger(numericId)) {
        log(`引用消息 id 超出安全整数范围，拒绝解析: ${messageId}`);
        return remember(null);
      }
      // 共享查询，归属判断仍逐请求执行，不能跨群、跨平台复用。
      const raw = scope
        ? await incomingRead(scope, sKey, `quote:${numericId}`, (bot, opts) => bot.getMessage(numericId, opts))
        : await (() => {
          let timer;
          return Promise.race([
            joinLookup(messagesInFlight, cacheKey, () => getBotForKey(sKey).getMessage(numericId, { timeoutMs: 650 })),
            new Promise((resolve) => {
              timer = setTimeout(() => resolve(null), 650);
              timer.unref?.();
            }),
          ]).finally(() => clearTimeout(timer));
        })();
      if (scope && (!scope.active() || raw?.recalled
        || String(raw?.message_id ?? raw?.messageId ?? messageId) !== String(messageId)
        || (raw?.sender?.user_id != null && raw.user_id != null && String(raw.sender.user_id) !== String(raw.user_id)))) return null;
      if (!raw) return scope ? null : remember(null);
      if (kind === 'group') {
        const rawGroup = raw.group_id ?? raw.groupId;
        if (rawGroup == null || String(rawGroup) !== String(convId)) {
          return remember(null);
        }
      } else {
        const rawUser = raw.user_id ?? raw.userId ?? raw.sender?.user_id;
        const rawGroup = raw.group_id ?? raw.groupId;
        if (rawGroup != null || rawUser == null) {
          return remember(null);
        }
        if (String(rawUser) !== String(convId) && !(selfId != null && String(rawUser) === String(selfId))) {
          return remember(null);
        }
      }
      const sender = sanitizeDisplayName(raw.sender?.card || raw.sender?.nickname) || String(raw.sender?.user_id ?? raw.user_id ?? '未知');
      const text = await segmentsToText(raw.message ?? [], {
        resolveAtName: kind === 'group' ? (scope?.resolveAtName ?? (qq => resolveGroupMemberName(convId, qq, platform))) : null,
        includeReply: false,
      });
      if (scope && !scope.active()) return null;
      const senderUserId = raw.sender?.user_id ?? raw.user_id ?? null;
      const replyForwardIds = extractForwardIds(raw.message ?? []).map(sanitizeForwardId).filter(Boolean);
      const replyMedia = extractMediaFromSegments(raw.message ?? []);
      // 实时入站由 appendSocialV2Message 在按序入库时登记，迟到或被撤回的引用不可登记。
      if (!scope && replyForwardIds.length) {
        rememberSeenForwardIds(sKey, replyForwardIds);
      }
      const info = {
        sender: String(sender ?? ''),
        text: String(text ?? '').slice(0, 200),
        userId: senderUserId != null ? String(senderUserId) : null,
        forwardIds: replyForwardIds,
        media: replyMedia,
      };
      return remember(info);
    } catch (error) {
      if (scope && !scope.active()) return null;
      log('解析引用消息失败:', error?.message ?? error);
      return scope ? null : remember(null);
    }
  }

  // The send path only needs a verified id. Do not parse body text, resolve
  // mentions or populate a partial entry in the full reply-info cache.
  async function verifyReplyId(st, kind, convId, id, platform, local) {
    if (!/^-?[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) return null;
    const key = platform ? makePlatformKey(platform, kind, convId) : `${kind}:${String(convId)}`;
    const cacheKey = `${key}:${id}`;
    const cached = replyInfoCache.get(cacheKey);
    if (cached?.info && Date.now() - cached.ts < REPLY_INFO_TTL_MS
      && (kind === 'group' || String(cached.info.userId) === String(convId))) return { messageId: id };
    if (cached && !cached.info && Date.now() - cached.ts < REPLY_NEGATIVE_TTL_MS) return null;
    let timer;
    try {
      const raw = await Promise.race([
        joinLookup(messagesInFlight, cacheKey, () => getBotForKey(key).getMessage(Number(id))),
        new Promise(resolve => { timer = setTimeout(() => resolve(null), 250); }),
      ]);
      if (!raw || raw.recalled || String(raw.message_id ?? raw.messageId ?? id) !== id) return null;
      const group = raw.group_id ?? raw.groupId;
      const user = raw.user_id ?? raw.userId ?? raw.sender?.user_id;
      if (kind === 'group' ? group == null || String(group) !== String(convId)
        : kind !== 'private' || group != null || user == null || String(user) !== String(convId)) return null;
      // Recall notices replace the original object while get_msg is pending.
      if (local && !st?.recentMessages?.includes(local)) return null;
      if (st?.recentMessages?.some(m => m?.recalled && String(m.messageId) === id)) return null;
      return { messageId: id };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function resolveReplyTargetV2(st, kind, convId, ref, platform = '', { idOnly = false } = {}) {
    const refStr = String(ref ?? '').trim();
    if (!refStr) return null;
    const { bySeq: found, local } = lookupLocalMessageByIdOrSeq(st, refStr);
    if (local?.recalled) return null;
    const incoming = incomingRefs.get(local);
    if (incoming) {
      const key = platform ? makePlatformKey(platform, kind, convId) : `${kind}:${String(convId)}`;
      if (incoming.key !== key || incoming.id !== String(local.messageId)) return null;
      if (Date.now() - incoming.ts < REPLY_INFO_TTL_MS) {
        return {
          messageId: incoming.id,
          info: {
            sender: String(local.sender || ''), userId: local.userId ?? null,
            text: String(local.text || local.plain || '').slice(0, 200), forwardIds: [], media: [],
          },
        };
      }
    }
    if (idOnly) return verifyReplyId(st, kind, convId, String(found?.messageId || refStr), platform, local);
    if (found && found.messageId && String(found.messageId) !== refStr) {
      const realId = String(found.messageId);
      const realInfo = await resolveReplyInfo(kind, convId, realId, null, platform);
      return {
        info: realInfo || {
          sender: String(found.sender || ''),
          text: String(found.text || found.plain || '').slice(0, 200),
          userId: null,
          messageId: realId,
          seq: found.seq,
        },
        messageId: realId,
      };
    }
    const info = await resolveReplyInfo(kind, convId, refStr, null, platform);
    if (info) return { info, messageId: refStr };
    if (found && found.messageId) {
      const realId = String(found.messageId);
      const realInfo = await resolveReplyInfo(kind, convId, realId, null, platform);
      return {
        info: realInfo || {
          sender: String(found.sender || ''),
          text: String(found.text || found.plain || '').slice(0, 200),
          userId: null,
          messageId: realId,
          seq: found.seq,
        },
        messageId: realId,
      };
    }
    return null;
  }

  async function isQuoteTargetSelf(message, kind, id, selfId, platform = '') {
    if (!Array.isArray(message) || selfId == null) return false;
    for (const seg of message) {
      if (seg?.type === 'reply' && seg.data?.id != null) {
        const info = await resolveReplyInfo(kind, id, String(seg.data.id), selfId, platform);
        if (info?.userId && String(info.userId) === String(selfId)) return true;
      }
    }
    return false;
  }

  return {
    groupMemberNameCache,
    groupMemberIdsCache,
    replyInfoCache,
    pruneGroupMemberNameCache,
    assertGroupMember,
    resolveGroupMemberName,
    pruneReplyInfoCache,
    resolveReplyInfo,
    resolveReplyTargetV2,
    isQuoteTargetSelf,
  };
}
