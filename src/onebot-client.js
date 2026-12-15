import { ONEBOT_MODES, ONEBOT_PRESETS, createOneBotDiscoveryTools } from './onebot/presets-and-local-discovery.js';
/**
 * 通用 OneBot v11 协议适配器（零第三方私有依赖，基于 Node.js 原生模块实现 RFC 6455）
 *
 * 支持主流标准 OneBot v11 机器人框架：
 *   - NapCatQQ
 *   - Lagrange.OneBot
 *   - LLOneBot / LuckyLilliaBot
 *   - OpenShamrock / go-cqhttp / 其他 OneBot v11 实现
 *
 * 支持三种连接模式并可在运行时热切换（无需重启进程）：
 *   1. ws-reverse（反向 WebSocket，推荐）：
 *      桥接在本地 HTTP 服务上挂载 WebSocket 升级端点（默认 /onebot/v11/ws），
 *      机器人框架作为客户端主动连入，免去在机器人侧额外开放端口与跨域配置。
 *   2. ws（正向 WebSocket）：
 *      桥接主动连接机器人框架开放的 WebSocket 服务端（如 ws://127.0.0.1:3001），
 *      事件接收与 API 动作调用复用同一条全双工 WebSocket。
 *   3. hybrid（正向 WebSocket + HTTP API）：
 *      WebSocket 接收实时事件并优先调用动作，失败或未就绪时自动回退至 HTTP POST /<action>。
 */

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const NATIVE_BOOT_FETCH = globalThis.fetch;
const ONEBOT_HTTP_KEEPALIVE_AGENT = new http.Agent({ keepAlive: true, maxSockets: 32, keepAliveMsecs: 15_000 });
const ONEBOT_HTTPS_KEEPALIVE_AGENT = new https.Agent({ keepAlive: true, maxSockets: 32, keepAliveMsecs: 15_000 });

function postOneBotJsonKeepAlive(targetUrl, bodyStr, headers, timeoutMs) {
  return new Promise((resolve, reject) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(targetUrl);
    } catch (err) {
      reject(err);
      return;
    }
    const isHttps = parsedUrl.protocol === 'https:';
    const transport = isHttps ? https : http;
    const req = transport.request(parsedUrl, {
      method: 'POST',
      agent: isHttps ? ONEBOT_HTTPS_KEEPALIVE_AGENT : ONEBOT_HTTP_KEEPALIVE_AGENT,
      headers: {
        ...headers,
        'content-length': Buffer.byteLength(bodyStr),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const rawText = Buffer.concat(chunks).toString('utf8');
        resolve({
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode || 0,
          json: async () => JSON.parse(rawText),
        });
      });
    });
    const timer = setTimeout(() => {
      req.destroy(new Error(`OneBot HTTP 请求超时 (${timeoutMs}ms)`));
    }, timeoutMs);
    timer.unref?.();
    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.on('close', () => clearTimeout(timer));
    req.end(bodyStr);
  });
}
import https from 'node:https';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export { ONEBOT_MODES, ONEBOT_PRESETS };

// ── 消息段构造辅助函数（兼容 OneBot v11 数组段格式） ────────────────────────

export function text(content) {
  return [{ type: 'text', data: { text: String(content ?? '') } }];
}

export function image(file, extra = {}) {
  return [{ type: 'image', data: { file: String(file ?? ''), ...extra } }];
}

export function sticker(file, extra = {}) {
  return [{
    type: 'image',
    data: {
      file: String(file ?? ''),
      sub_type: 1,
      subType: 1,
      summary: '[动画表情]',
      ...extra,
    },
  }];
}

export function record(file, extra = {}) {
  return [{ type: 'record', data: { file: String(file ?? ''), ...extra } }];
}

export function reply(id) {
  return [{ type: 'reply', data: { id: String(id ?? '') } }];
}

export function at(qq) {
  return [{ type: 'at', data: { qq: String(qq ?? '') } }];
}

export function face(id) {
  return [{ type: 'face', data: { id: String(id ?? '0') } }];
}

/**
 * 兼容各主流 OneBot v11 协议端的统一「拍一拍」发送器：
 * - 群聊依次尝试：group_poke（NapCat/go-cqhttp）→ send_poke({ group_id, user_id })（Lagrange/统一 OB11）→ CQ poke 消息段兜底；
 * - 私聊依次尝试：send_poke({ user_id })（NapCat/Lagrange）→ friend_poke({ user_id })（LLOneBot/Shamrock）→ CQ poke 消息段兜底。
 */
export async function executeOneBotPoke(targetBot, { kind = 'group', groupId = '', userId = '' } = {}) {
  if (!targetBot || typeof targetBot.raw !== 'function') {
    throw new Error('OneBot 客户端未就绪，无法发送拍一拍');
  }
  const uidStr = String(userId ?? '').trim();
  const uid = Number(uidStr);
  if (!/^[1-9]\d*$/.test(uidStr) || !Number.isSafeInteger(uid) || uid <= 0) {
    const err = new Error('targetUserId 必须是正整数 QQ 号');
    err.statusCode = 400;
    throw err;
  }
  if (kind === 'group') {
    const gidStr = String(groupId ?? '').trim();
    const gid = Number(gidStr);
    if (!/^[1-9]\d*$/.test(gidStr) || !Number.isSafeInteger(gid) || gid <= 0) {
      const err = new Error('groupId 必须是正整数群号');
      err.statusCode = 400;
      throw err;
    }
    let primaryErr = null;
    try {
      await targetBot.raw('group_poke', { group_id: gid, user_id: uid });
      return { actionUsed: 'group_poke' };
    } catch (err1) {
      primaryErr = err1;
    }
    try {
      await targetBot.raw('send_poke', { group_id: gid, user_id: uid });
      return { actionUsed: 'send_poke' };
    } catch {}
    try {
      await targetBot.raw('send_group_msg', {
        group_id: gid,
        message: [{ type: 'poke', data: { qq: String(uid) } }],
      });
      return { actionUsed: 'cq_poke_segment' };
    } catch {}
    throw primaryErr;
  }

  let primaryErr = null;
  try {
    await targetBot.raw('send_poke', { user_id: uid });
    return { actionUsed: 'send_poke' };
  } catch (err1) {
    primaryErr = err1;
  }
  try {
    await targetBot.raw('friend_poke', { user_id: uid });
    return { actionUsed: 'friend_poke' };
  } catch {}
  try {
    await targetBot.raw('send_private_msg', {
      user_id: uid,
      message: [{ type: 'poke', data: { qq: String(uid) } }],
    });
    return { actionUsed: 'cq_poke_segment' };
  } catch {}
  throw primaryErr;
}

/**
 * 解析群聊拍一拍目标 QQ 号：
 * 支持正整数 QQ 号、`@昵称` / 群名片、管理员尊称、以及刚被群友拍一拍时省略或传 auto 自动回拍。
 */
export async function resolveGroupPokeTargetUid(st, rawTarget, { ownerQq = '', targetBot = null, groupId = '' } = {}) {
  const clean = String(rawTarget ?? '').trim().replace(/^@+/, '').trim();
  if (/^[1-9]\d*$/.test(clean)) {
    return { userId: clean, displayName: '' };
  }
  const pool = [
    ...(Array.isArray(st?.unread) ? st.unread : []),
    ...(Array.isArray(st?.recentMessages) ? st.recentMessages : []),
  ].filter((m) => m && !m.isSelf);

  const isAutoBack = /^(?:auto|back|回拍|拍回去)$/i.test(clean);
  if (!clean || isAutoBack) {
    const lastPoker = [...pool].reverse().find(
      (m) => m.kind === 'poke' && m.poke?.targetIsSelf && /^[1-9]\d*$/.test(String(m.userId || '')),
    );
    if (lastPoker) {
      return { userId: String(lastPoker.userId), displayName: String(lastPoker.sender || '') };
    }
    if (isAutoBack) {
      const lastSpeaker = [...pool].reverse().find((m) => /^[1-9]\d*$/.test(String(m.userId || '')));
      if (lastSpeaker) {
        return { userId: String(lastSpeaker.userId), displayName: String(lastSpeaker.sender || '') };
      }
    }
    return {
      userId: '',
      error: '群聊拍一拍必须指定 targetUserId（要拍的群友 QQ 号或群昵称）',
    };
  }

  const cleanOwner = String(ownerQq ?? '').trim();
  if (/^(?:主人|老大|管理员)$/.test(clean) && /^[1-9]\d*$/.test(cleanOwner)) {
    const literalOther = pool.some(
      (m) => String(m.sender || '').trim() === clean && String(m.userId || '').trim() !== cleanOwner,
    );
    if (!literalOther) {
      return { userId: cleanOwner, displayName: clean };
    }
  }

  const lowClean = clean.toLowerCase();
  for (let i = pool.length - 1; i >= 0; i -= 1) {
    const m = pool[i];
    const uid = String(m.userId ?? '').trim();
    const nick = String(m.sender ?? '').trim();
    if (/^[1-9]\d*$/.test(uid) && nick && nick === clean) {
      return { userId: uid, displayName: nick };
    }
  }
  for (let i = pool.length - 1; i >= 0; i -= 1) {
    const m = pool[i];
    const uid = String(m.userId ?? '').trim();
    const nick = String(m.sender ?? '').trim();
    if (/^[1-9]\d*$/.test(uid) && nick && nick.toLowerCase() === lowClean) {
      return { userId: uid, displayName: nick };
    }
  }
  if (clean.length >= 2) {
    const uniqByUid = new Map();
    for (let i = pool.length - 1; i >= 0; i -= 1) {
      const m = pool[i];
      const uid = String(m.userId ?? '').trim();
      const nick = String(m.sender ?? '').trim();
      if (/^[1-9]\d*$/.test(uid) && nick && !uniqByUid.has(uid)) {
        uniqByUid.set(uid, nick);
      }
    }
    const subHits = [...uniqByUid.entries()].filter(([, nick]) => {
      const lowNick = nick.toLowerCase();
      return lowNick.includes(lowClean) || (lowNick.length >= 2 && lowClean.includes(lowNick));
    });
    if (subHits.length === 1) {
      return { userId: subHits[0][0], displayName: subHits[0][1] };
    }
  }

  if (targetBot && groupId && /^[1-9]\d*$/.test(String(groupId))) {
    try {
      let rawList = null;
      if (typeof targetBot.getGroupMemberList === 'function') {
        rawList = await targetBot.getGroupMemberList(Number(groupId));
      } else if (typeof targetBot.request === 'function') {
        const resp = await targetBot.request('get_group_member_list', { group_id: Number(groupId) });
        rawList = resp?.data ?? resp;
      }
      const members = Array.isArray(rawList) ? rawList : (Array.isArray(rawList?.data) ? rawList.data : []);
      if (members.length > 0) {
        const exactHit = members.find((m) => {
          const uid = String(m?.user_id ?? '').trim();
          if (!/^[1-9]\d*$/.test(uid)) return false;
          return String(m?.card ?? '').trim() === clean || String(m?.nickname ?? '').trim() === clean;
        });
        if (exactHit) {
          return { userId: String(exactHit.user_id).trim(), displayName: String(exactHit.card || exactHit.nickname || '').trim() };
        }
        const ciHit = members.find((m) => {
          const uid = String(m?.user_id ?? '').trim();
          if (!/^[1-9]\d*$/.test(uid)) return false;
          return String(m?.card ?? '').trim().toLowerCase() === lowClean
            || String(m?.nickname ?? '').trim().toLowerCase() === lowClean;
        });
        if (ciHit) {
          return { userId: String(ciHit.user_id).trim(), displayName: String(ciHit.card || ciHit.nickname || '').trim() };
        }
        if (clean.length >= 2) {
          const subMembers = members.filter((m) => {
            const uid = String(m?.user_id ?? '').trim();
            if (!/^[1-9]\d*$/.test(uid)) return false;
            const c = String(m?.card ?? '').trim().toLowerCase();
            const n = String(m?.nickname ?? '').trim().toLowerCase();
            return (c && c.includes(lowClean)) || (n && n.includes(lowClean));
          });
          if (subMembers.length === 1) {
            return {
              userId: String(subMembers[0].user_id).trim(),
              displayName: String(subMembers[0].card || subMembers[0].nickname || '').trim(),
            };
          }
        }
      }
    } catch {}
  }

  return {
    userId: '',
    error: `未能解析群友「${clean}」的 QQ 号，请传正整数 QQ 号（或先调 qq_get_group_members 查询）`,
  };
}

function unescapeCqValue(str, isText = false) {
  const s = String(str ?? '');
  if (isText) {
    return s
      .replaceAll('&#91;', '[')
      .replaceAll('&#93;', ']')
      .replaceAll('&amp;', '&');
  }
  return s
    .replaceAll('&#91;', '[')
    .replaceAll('&#93;', ']')
    .replaceAll('&#44;', ',')
    .replaceAll('&amp;', '&');
}

/**
 * 将 OneBot v11 CQ 码字符串（当机器人配置了 messagePostFormat: "string" 时上报）无损解析为标准消息段数组。
 */
export function parseCqCodeToSegments(raw) {
  if (Array.isArray(raw)) return raw;
  const str = String(raw ?? '');
  if (!str) return [];
  if (!str.includes('[CQ:')) {
    return [{ type: 'text', data: { text: unescapeCqValue(str, true) } }];
  }
  const segments = [];
  const cqRe = /\[CQ:([a-zA-Z0-9_.-]+)((?:,[^,\]]+=[^\]]*)*)\]/g;
  let lastIndex = 0;
  let match;
  while ((match = cqRe.exec(str)) !== null) {
    if (match.index > lastIndex) {
      const plain = unescapeCqValue(str.slice(lastIndex, match.index), true);
      if (plain) segments.push({ type: 'text', data: { text: plain } });
    }
    const type = match[1];
    const paramsRaw = match[2] || '';
    const data = {};
    if (paramsRaw.startsWith(',')) {
      for (const part of paramsRaw.slice(1).split(',')) {
        const eqIdx = part.indexOf('=');
        if (eqIdx > 0) {
          const k = part.slice(0, eqIdx).trim();
          const v = unescapeCqValue(part.slice(eqIdx + 1), false);
          data[k] = v;
        }
      }
    }
    segments.push({ type, data });
    lastIndex = cqRe.lastIndex;
  }
  if (lastIndex < str.length) {
    const tail = unescapeCqValue(str.slice(lastIndex), true);
    if (tail) segments.push({ type: 'text', data: { text: tail } });
  }
  return segments;
}

function normalizeIncomingOneBotPayload(val, depth = 0) {
  if (depth > 6 || !val || typeof val !== 'object') return val;
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i += 1) {
      normalizeIncomingOneBotPayload(val[i], depth + 1);
    }
    return val;
  }
  if (typeof val.message === 'string') {
    if (val.raw_message === undefined) val.raw_message = val.message;
    val.message = parseCqCodeToSegments(val.message);
  }
  if (typeof val.content === 'string' && (val.type === 'node' || val.sender || val.message_id !== undefined)) {
    val.content = parseCqCodeToSegments(val.content);
  }
  if (Array.isArray(val.messages)) {
    normalizeIncomingOneBotPayload(val.messages, depth + 1);
  }
  if (val.data && typeof val.data === 'object' && (val.type === 'node' || Array.isArray(val.data.messages))) {
    normalizeIncomingOneBotPayload(val.data, depth + 1);
  }
  return val;
}

export function normalizeMessage(msg) {
  if (msg === null || msg === undefined) return [];
  if (typeof msg === 'string') return msg;
  if (Array.isArray(msg)) {
    const out = [];
    for (const item of msg) {
      if (!item) continue;
      if (typeof item === 'string') {
        out.push({ type: 'text', data: { text: item } });
      } else if (Array.isArray(item)) {
        out.push(...normalizeMessage(item));
      } else if (typeof item === 'object' && typeof item.type === 'string') {
        out.push({ type: item.type, data: item.data ?? {} });
      }
    }
    return out;
  }
  if (typeof msg === 'object' && typeof msg.type === 'string') {
    return [{ type: msg.type, data: msg.data ?? {} }];
  }
  return String(msg);
}

export class OneBotApiError extends Error {
  constructor(response, action = '') {
    const code = response?.retcode ?? -1;
    const wording = response?.wording || response?.msg || response?.message || '';
    super(`OneBot ${action || 'API'} 失败 (retcode=${code})${wording ? `: ${wording}` : ''}`);
    this.name = 'OneBotApiError';
    this.retcode = code;
    this.wording = wording;
    this.response = response;
  }
}

// ── 轻量级 RFC 6455 WebSocket 连接封装（同时支持客户端掩码发送与服务端无掩码发送） ─

class Rfc6455Connection extends EventEmitter {
  constructor(socket, { isServer = false, head = null, maxPayloadBytes = 32 * 1024 * 1024 } = {}) {
    super();
    this.socket = socket;
    this.isServer = isServer;
    this.maxPayloadBytes = maxPayloadBytes;
    this.readyState = 1; // OPEN
    this._buffer = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
    this._fragments = [];
    this._fragmentOpcode = 0;
    this._fragmentBytes = 0;
    this._closeSent = false;
    this._closeEmitted = false;
    this.lastInboundAt = Date.now();

    socket.setNoDelay?.(true);
    socket.setKeepAlive?.(true, 15_000);
    socket.on('data', (chunk) => {
      this.lastInboundAt = Date.now();
      this._onData(chunk);
    });
    socket.on('error', (err) => {
      if (this._closeSent && (err?.code === 'ECONNRESET' || err?.code === 'EPIPE')) return;
      if (this.listenerCount('error') > 0) this.emit('error', err);
    });
    socket.on('close', () => {
      this.readyState = 3;
      this._buffer = Buffer.alloc(0);
      this._fragments = [];
      this._fragmentOpcode = 0;
      this._fragmentBytes = 0;
      this._emitCloseOnce({ code: this._closeCode ?? 1006, reason: this._closeReason ?? '' });
    });
    socket.on('end', () => {
      try { socket.end(); } catch {}
    });

    if (this._buffer.length > 0) {
      setImmediate(() => this._drainFrames());
    }
  }

  _emitCloseOnce(info) {
    if (this._closeEmitted) return;
    this._closeEmitted = true;
    this.emit('close', info);
  }

  send(data) {
    if (this.readyState !== 1) throw new Error('OneBot WebSocket 未处于打开状态');
    const payload = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
    const opcode = typeof data === 'string' ? 0x01 : 0x02;
    this._writeFrame(opcode, payload);
  }

  ping(payload = Buffer.alloc(0)) {
    if (this.readyState !== 1) return;
    try { this._writeFrame(0x09, Buffer.from(payload)); } catch {}
  }

  close(code = 1000, reason = '') {
    if (this.readyState === 3) return;
    this._closeCode = code;
    this._closeReason = String(reason || '');
    if (!this._closeSent && !this.socket.destroyed) {
      this._closeSent = true;
      const reasonBuf = Buffer.from(this._closeReason.slice(0, 120), 'utf8');
      const body = Buffer.alloc(2 + reasonBuf.length);
      body.writeUInt16BE(code, 0);
      reasonBuf.copy(body, 2);
      try { this._writeFrame(0x08, body); } catch {}
    }
    this.readyState = 2; // CLOSING
    const timer = setTimeout(() => {
      try { this.socket.destroy(); } catch {}
    }, 1000);
    timer.unref?.();
    try { this.socket.end(); } catch {}
  }

  _writeFrame(opcode, payload) {
    const maskBit = this.isServer ? 0 : 0x80;
    const len = payload.length;
    let headerLen = 2;
    if (len >= 126 && len <= 65535) headerLen += 2;
    else if (len > 65535) headerLen += 8;
    const maskKey = this.isServer ? null : crypto.randomBytes(4);
    const frame = Buffer.allocUnsafe(headerLen + (maskKey ? 4 : 0) + len);
    frame[0] = 0x80 | (opcode & 0x0f);
    let offset = 2;
    if (len < 126) {
      frame[1] = maskBit | len;
    } else if (len <= 65535) {
      frame[1] = maskBit | 126;
      frame.writeUInt16BE(len, 2);
      offset = 4;
    } else {
      frame[1] = maskBit | 127;
      frame.writeBigUInt64BE(BigInt(len), 2);
      offset = 10;
    }
    if (maskKey) {
      maskKey.copy(frame, offset);
      offset += 4;
      for (let i = 0; i < len; i += 1) {
        frame[offset + i] = payload[i] ^ maskKey[i & 3];
      }
    } else {
      payload.copy(frame, offset);
    }
    this.socket.write(frame);
  }

  _onData(chunk) {
    if (this.readyState >= 3) {
      this._buffer = Buffer.alloc(0);
      return;
    }
    this._buffer = this._buffer.length === 0 ? chunk : Buffer.concat([this._buffer, chunk]);
    this._drainFrames();
  }

  _drainFrames() {
    while (this.readyState < 3 && this._buffer.length >= 2) {
      const b0 = this._buffer[0];
      const b1 = this._buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this._buffer.length < 4) return;
        payloadLen = this._buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this._buffer.length < 10) return;
        const bigLen = this._buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(this.maxPayloadBytes)) {
          this.emit('error', new Error('OneBot WebSocket 单帧体积超过安全上限'));
          this.socket.destroy();
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > this.maxPayloadBytes) {
        this.emit('error', new Error('OneBot WebSocket 载荷超过上限'));
        this.socket.destroy();
        return;
      }

      const maskBytes = masked ? 4 : 0;
      const totalFrameLen = offset + maskBytes + payloadLen;
      if (this._buffer.length < totalFrameLen) return;

      let payload = this._buffer.subarray(offset + maskBytes, totalFrameLen);
      if (masked) {
        const mask = this._buffer.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i += 1) {
          unmasked[i] = payload[i] ^ mask[i & 3];
        }
        payload = unmasked;
      } else {
        payload = Buffer.from(payload);
      }
      this._buffer = this._buffer.subarray(totalFrameLen);

      if (opcode === 0x08) {
        // Close
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
        this._closeCode = code;
        this._closeReason = reason;
        if (!this._closeSent && !this.socket.destroyed) {
          this._closeSent = true;
          try { this._writeFrame(0x08, payload.subarray(0, Math.min(payload.length, 125))); } catch {}
        }
        this.readyState = 3;
        this._buffer = Buffer.alloc(0);
        this._fragments = [];
        this._fragmentOpcode = 0;
        this._fragmentBytes = 0;
        const destroyTimer = setTimeout(() => {
          try { this.socket.destroy(); } catch {}
        }, 1000);
        destroyTimer.unref?.();
        try { this.socket.end(); } catch {}
        this._emitCloseOnce({ code, reason });
        return;
      }

      if (this.readyState !== 1) {
        continue;
      }

      if (opcode === 0x09) {
        // Ping -> Pong
        if (!this._closeSent && !this.socket.destroyed) {
          try { this._writeFrame(0x0a, payload.subarray(0, Math.min(payload.length, 125))); } catch {}
        }
        this.emit('ping', payload);
        continue;
      }

      if (opcode === 0x0a) {
        this.emit('pong', payload);
        continue;
      }

      if (opcode === 0x00) {
        // Continuation
        if (this._fragmentOpcode === 0) continue;
        this._fragmentBytes += payload.length;
        if (this._fragmentBytes > this.maxPayloadBytes) {
          this.emit('error', new Error('OneBot WebSocket 分片累计体积超过上限'));
          this.socket.destroy();
          return;
        }
        this._fragments.push(payload);
        if (fin) {
          const full = Buffer.concat(this._fragments);
          const doneOp = this._fragmentOpcode;
          this._fragments = [];
          this._fragmentOpcode = 0;
          this._fragmentBytes = 0;
          this._emitPayload(doneOp, full);
        }
        continue;
      }

      if (opcode === 0x01 || opcode === 0x02) {
        if (fin) {
          this._emitPayload(opcode, payload);
        } else {
          this._fragmentOpcode = opcode;
          this._fragments = [payload];
          this._fragmentBytes = payload.length;
        }
      }
    }
  }

  _emitPayload(opcode, buf) {
    if (opcode === 0x01) {
      this.emit('message', buf.toString('utf8'));
    } else {
      this.emit('message', buf);
    }
  }
}

function dialWebSocketOnce(rawUrl, { accessToken = '', tokenInQuery = false, timeoutMs = 10000 } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(String(rawUrl));
    } catch {
      reject(new Error(`无效的 WebSocket URL: ${rawUrl}`));
      return;
    }
    const isSecure = parsed.protocol === 'wss:' || parsed.protocol === 'https:';
    const mod = isSecure ? https : http;
    if (tokenInQuery && accessToken && !parsed.searchParams.has('access_token')) {
      parsed.searchParams.set('access_token', accessToken);
    }
    const key = crypto.randomBytes(16).toString('base64');
    const expectedAccept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    const headers = {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': key,
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
    };

    let settled = false;
    const req = mod.request({
      protocol: isSecure ? 'https:' : 'http:',
      hostname: parsed.hostname,
      port: parsed.port || (isSecure ? 443 : 80),
      path: `${parsed.pathname || '/'}${parsed.search || ''}`,
      method: 'GET',
      headers,
      timeout: timeoutMs,
    });

    const fail = (err) => {
      if (settled) return;
      settled = true;
      try { req.destroy(); } catch {}
      reject(err);
    };

    req.on('upgrade', (res, socket, head) => {
      if (settled) {
        try { socket.destroy(); } catch {}
        return;
      }
      const accept = String(res.headers['sec-websocket-accept'] || '').trim();
      if (accept !== expectedAccept) {
        settled = true;
        try { socket.destroy(); } catch {}
        reject(new Error('OneBot WebSocket 握手校验失败（Sec-WebSocket-Accept 不匹配）'));
        return;
      }
      settled = true;
      resolve(new Rfc6455Connection(socket, { isServer: false, head }));
    });

    req.on('response', (res) => {
      res.resume();
      const status = res.statusCode || 0;
      const hint = status === 401 || status === 403
        ? '（Access Token 鉴权被拒绝，请检查机器人端与桥接的 Token 是否一致）'
        : (status === 200 || status === 404 ? '（目标端口返回普通 HTTP 响应而非 WebSocket，请确认填的是 WS 端口而非 HTTP 端口）' : '');
      fail(Object.assign(new Error(`WebSocket 升级失败 HTTP ${status}${hint}`), { status }));
    });

    req.on('timeout', () => fail(new Error(`连接 OneBot WebSocket 超时 (${timeoutMs}ms)`)));
    req.on('error', (err) => fail(err));
    req.end();
  });
}

async function dialWebSocket(rawUrl, { accessToken = '', tokenInQuery = false, timeoutMs = 10000 } = {}) {
  try {
    return await dialWebSocketOnce(rawUrl, { accessToken, tokenInQuery, timeoutMs });
  } catch (err) {
    // 兼容仅识别 URL Query `?access_token=` 而不识别 Authorization Bearer 头的部分 OneBot 实现（如旧版 go-cqhttp / Shamrock）
    if (!tokenInQuery && accessToken && (err?.status === 401 || err?.status === 403)) {
      return await dialWebSocketOnce(rawUrl, { accessToken, tokenInQuery: true, timeoutMs });
    }
    throw err;
  }
}

function safeTokenEquals(expected, provided) {
  const exp = Buffer.from(String(expected ?? ''), 'utf8');
  const got = Buffer.from(String(provided ?? ''), 'utf8');
  if (exp.length !== got.length) return false;
  return crypto.timingSafeEqual(exp, got);
}

function extractRequestToken(req, parsedUrl) {
  const auth = String(req.headers?.authorization || '').trim();
  if (auth) {
    const m = /^(?:Bearer|Token)\s+(.+)$/i.exec(auth);
    return (m ? m[1] : auth).trim();
  }
  const fromQuery = parsedUrl?.searchParams?.get('access_token') || parsedUrl?.searchParams?.get('token') || '';
  return String(fromQuery).trim();
}

export function normalizeOneBotConfig(raw = {}, legacy = {}) {
  const merged = { ...(legacy || {}), ...(raw || {}) };
  let mode = String(merged.mode || '').trim().toLowerCase();
  if (!ONEBOT_MODES.includes(mode)) {
    if (merged.httpUrl && merged.wsUrl) mode = 'hybrid';
    else if (merged.wsUrl) mode = 'ws';
    else mode = 'ws-reverse';
  }
  const reversePathRaw = String(merged.reversePath || '/onebot/v11/ws').trim();
  const reversePath = (reversePathRaw.startsWith('/') ? reversePathRaw : `/${reversePathRaw}`).replace(/\/+$/, '') || '/onebot/v11/ws';
  return {
    preset: String(merged.preset || 'napcat-reverse').trim() || 'custom',
    mode,
    wsUrl: String(merged.wsUrl ?? 'ws://127.0.0.1:3001').trim(),
    httpUrl: String(merged.httpUrl ?? '').trim().replace(/\/+$/, ''),
    reversePath,
    accessToken: String(merged.accessToken ?? '').trim(),
    httpAccessToken: String(merged.httpAccessToken ?? '').trim(),
    tokenInQuery: merged.tokenInQuery === true,
    silenceWarnMs: Math.max(60_000, Number(merged.silenceWarnMs) || 10 * 60_000),
  };
}

/**
 * 通用 OneBot v11 客户端与反向网关适配器
 */
export class OneBotClient extends EventEmitter {
  constructor(options = {}) {
    super();
    const norm = normalizeOneBotConfig(options);
    this.preset = norm.preset;
    this.mode = norm.mode;
    this.url = norm.wsUrl;
    this.httpUrl = norm.httpUrl;
    this.reversePath = norm.reversePath;
    this.accessToken = norm.accessToken;
    this.httpAccessToken = norm.httpAccessToken;
    this.tokenInQuery = norm.tokenInQuery;
    this.requestTimeoutMs = Number(options.requestTimeoutMs) > 0 ? Number(options.requestTimeoutMs) : 30_000;
    this.reconnect = options.reconnect !== false;
    this.strictReversePath = Boolean(options.strictReversePath);
    this.lastError = null;

    this._echoSeq = 0;
    this._peerSeq = 0;
    this._connectionEpoch = 0;
    this._httpEpoch = 0;
    this._pending = new Map();
    this._middlewares = [];
    this._forwardConn = null;
    this._forwardPeer = null;
    this._connectPromise = null;
    this._reconnectTimer = null;
    this._reconnectAttempts = 0;
    this._closedByUser = false;

    // 反向 WebSocket 客户端集合：每个元素 { conn, role: 'universal'|'api'|'event', selfId, remoteAddress, connectedAt }
    this._reverseClients = new Set();
    this._pingTimer = setInterval(() => this._sendHeartbeatPing(), 25_000);
    this._pingTimer.unref?.();

    // 最近探测到的协议实现信息（如 NapCat.Onebot / Lagrange.OneBot / LLOneBot）
    this.peerImplementation = null;
    this.selfInfo = null;
  }

  get isConnected() {
    if (this.mode === 'ws-reverse') {
      for (const c of this._reverseClients) {
        if (c.conn.readyState === 1) return true;
      }
      return false;
    }
    return this._forwardConn?.readyState === 1;
  }

  get activeTransportSummary() {
    if (this.mode === 'ws-reverse') {
      const openList = [...this._reverseClients].filter((c) => c.conn.readyState === 1);
      return {
        mode: 'ws-reverse',
        connected: openList.length > 0,
        endpoint: this.reversePath,
        clients: openList.length,
        roles: [...new Set(openList.map((c) => c.role))],
      };
    }
    return {
      mode: this.mode,
      connected: this._forwardConn?.readyState === 1,
      endpoint: this.url,
      httpUrl: this.httpUrl || null,
    };
  }

  // ── 事件订阅（100% 兼容桥接原有订阅接口） ───────────────────────────────────

  onEvent(listener) {
    this.on('event', listener);
    return () => this.off('event', listener);
  }

  use(middleware) {
    this._middlewares.push(middleware);
    return () => {
      const idx = this._middlewares.indexOf(middleware);
      if (idx >= 0) this._middlewares.splice(idx, 1);
    };
  }

  when(predicate, handler) {
    return this.use(async (event, next) => {
      if (predicate(event)) {
        await handler(event);
      }
      await next();
    });
  }

  onPrivateMessage(handler) {
    return this.when(
      (ev) => (ev?.post_type === 'message' || ev?.post_type === 'message_sent') && ev?.message_type === 'private',
      handler
    );
  }

  onGroupMessage(handler) {
    return this.when(
      (ev) => (ev?.post_type === 'message' || ev?.post_type === 'message_sent') && ev?.message_type === 'group',
      handler
    );
  }

  onNotice(typeOrHandler, handler) {
    if (typeof typeOrHandler === 'string') {
      return this.when((ev) => ev?.post_type === 'notice' && ev?.notice_type === typeOrHandler, handler);
    }
    return this.when((ev) => ev?.post_type === 'notice', typeOrHandler);
  }

  onBotStatus(handler) {
    return this.when(
      (ev) => ev?.post_type === 'notice' && ev?.notice_type === 'bot_status' && (ev?.sub_type === 'online' || ev?.sub_type === 'offline'),
      handler
    );
  }

  // ── 连接管理与热切换 ───────────────────────────────────────────────────────

  async connect() {
    this._closedByUser = false;
    if (this.mode === 'ws-reverse') {
      // 反向模式下由 HTTP server upgrade 被动接收机器人连接，不主动外连
      return;
    }
    if (!this.url) {
      throw new Error('未配置正向 WebSocket 地址 (onebot.wsUrl)');
    }
    if (this._forwardConn?.readyState === 1) return;
    if (this._connectPromise) return this._connectPromise;

    const connPromise = (async () => {
      try {
        const conn = await dialWebSocket(this.url, {
          accessToken: this.accessToken,
          tokenInQuery: this.tokenInQuery,
          timeoutMs: 10_000,
        });
        // 若连接握手期间用户又切了配置或关闭了客户端，立即丢弃并销毁过期连接，避免半开 socket 残留或触发旧重连。
        if (this._closedByUser || this._connectPromise !== connPromise) {
          try { conn.close(1000, this._closedByUser ? 'closed' : 'superseded'); } catch {}
          try { conn.socket.destroy(); } catch {}
          return;
        }
        this._forwardConn = conn;
        this._reconnectAttempts = 0;
        this.lastError = null;
        this._bindForwardConn(conn);
        this.emit('open', { mode: this.mode, url: this.url, peerId: this._forwardPeer?.peerId || '' });
        await this._refreshPeerMetadata(conn);
      } catch (err) {
        if (this._closedByUser || this._connectPromise !== connPromise) return;
        this._forwardConn = null;
        this.lastError = err?.message ?? String(err);
        this._emitError(err);
        if (!this._closedByUser && this.reconnect && this.mode !== 'ws-reverse') {
          this._scheduleReconnect();
        }
        throw err;
      } finally {
        if (this._connectPromise === connPromise) {
          this._connectPromise = null;
        }
      }
    })();
    this._connectPromise = connPromise;

    return connPromise;
  }

  /**
   * 挂载到 HTTP Server 的 `upgrade` 事件，处理反向 WebSocket 连入。
   * @returns {boolean} 若路径匹配并已接管该 socket 则返回 true
   */
  handleUpgrade(req, socket, head) {
    if (this._closedByUser || this.mode !== 'ws-reverse') return false;
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      return false;
    }
    const pathname = parsedUrl.pathname.replace(/\/+$/, '') || '/';
    const base = this.reversePath.replace(/\/+$/, '') || '/onebot/v11/ws';
    if (this.strictReversePath) {
      const strictAllowedPaths = new Set([
        base,
        `${base}/universal`,
        `${base}/api`,
        `${base}/event`,
      ]);
      if (!strictAllowedPaths.has(pathname)) return false;
    } else {
      const hasOneBotHeaders = Boolean(req.headers['x-self-id'] || req.headers['x-client-role']);
      const allowedPaths = new Set([
        base,
        `${base}/universal`,
        `${base}/api`,
        `${base}/event`,
        '/onebot/v11/ws',
        '/onebot/v11/ws/universal',
        '/onebot/v11/ws/api',
        '/onebot/v11/ws/event',
        '/onebot/v11',
        '/onebot/ws',
        '/onebot',
        '/qqbot',
      ]);
      const isOneBotPath = allowedPaths.has(pathname) || pathname.startsWith('/onebot/');
      if (!isOneBotPath && !hasOneBotHeaders) return false;
    }

    // 校验是否为本机或允许的来源（OneBot 反向连接默认校验 Token）
    if (this.accessToken) {
      const provided = extractRequestToken(req, parsedUrl);
      if (!provided || !safeTokenEquals(this.accessToken, provided)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\nUnauthorized OneBot Token\r\n');
        socket.destroy();
        this._emitError(new Error('反向 WebSocket 连入被拒绝：Access Token 不匹配 (401)'));
        return true;
      }
    }

    const wsKey = String(req.headers['sec-websocket-key'] || '').trim();
    if (!wsKey) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\nMissing Sec-WebSocket-Key\r\n');
      socket.destroy();
      return true;
    }

    const accept = crypto.createHash('sha1').update(wsKey + WS_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n`
      + '\r\n'
    );

    const rawRole = String(req.headers['x-client-role'] || '').trim().toLowerCase();
    let role = 'universal';
    if (rawRole === 'api' || pathname.endsWith('/api')) role = 'api';
    else if (rawRole === 'event' || pathname.endsWith('/event')) role = 'event';

    const selfId = String(req.headers['x-self-id'] || '').trim();
    const wasConnected = this.isConnected;
    const conn = new Rfc6455Connection(socket, { isServer: true, head });
    const entry = {
      peerId: `rev-${++this._peerSeq}`,
      conn,
      role,
      selfId,
      verifiedSelfId: '',
      pathname,
      remoteAddress: socket.remoteAddress || '127.0.0.1',
      connectedAt: Date.now(),
    };
    const connEpoch = this._connectionEpoch;
    this._reverseClients.add(entry);

    conn.on('message', (data) => this._handleIncomingRaw(data, connEpoch, entry));
    conn.on('error', (err) => this._emitError(err));
    conn.on('close', (info) => {
      if (!this._reverseClients.delete(entry)) return;
      this._rejectPendingForPeer(entry.peerId, new Error('OneBot 反向 WebSocket 连接已断开'));
      if (!this.isConnected) {
        this._rejectAllPending(new Error('OneBot 反向 WebSocket 连接已断开'));
        this.emit('close', info);
      }
    });

    if (!wasConnected || role === 'universal' || role === 'api') {
      this.emit('open', { mode: 'ws-reverse', path: pathname, role, selfId, peerId: entry.peerId });
      if (role === 'universal' || role === 'api') {
        void this._refreshPeerMetadata(conn);
      }
    }
    return true;
  }

  /**
   * 运行时热更新配置（控制台点保存后立即切换连接，无需重启进程）
   */
  async reconfigure(nextOptions = {}) {
    const norm = normalizeOneBotConfig(nextOptions, {
      preset: this.preset,
      mode: this.mode,
      wsUrl: this.url,
      httpUrl: this.httpUrl,
      reversePath: this.reversePath,
      accessToken: this.accessToken,
      httpAccessToken: this.httpAccessToken,
      tokenInQuery: this.tokenInQuery,
    });

    const prevAccessToken = this.accessToken;
    const prevReversePath = this.reversePath;
    const prevHttpUrl = this.httpUrl;
    const prevHttpAccessToken = this.httpAccessToken;
    const wasConnected = this.isConnected;

    this.preset = norm.preset;
    this.mode = norm.mode;
    this.url = norm.wsUrl;
    this.httpUrl = norm.httpUrl;
    this.reversePath = norm.reversePath;
    this.accessToken = norm.accessToken;
    this.httpAccessToken = norm.httpAccessToken;
    this.tokenInQuery = norm.tokenInQuery;
    if (nextOptions.strictReversePath !== undefined) {
      this.strictReversePath = Boolean(nextOptions.strictReversePath);
    }
    this.lastError = null;

    // 清理旧的正向连接与反向连接，立即释放挂起请求，使新配置和鉴权即时生效
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    this._reconnectAttempts = 0;
    const reverseAuthChanged = prevAccessToken !== this.accessToken || prevReversePath !== this.reversePath;
    const httpChanged = prevHttpUrl !== this.httpUrl || prevHttpAccessToken !== this.httpAccessToken;
    const keepReverseClients = this.mode === 'ws-reverse' && !reverseAuthChanged && this._reverseClients.size > 0;
    if (httpChanged) {
      this._httpEpoch += 1;
      this._rejectAllPending(new Error('OneBot HTTP 兜底配置已切换，已中止旧请求'), 'ONEBOT_RECONFIGURED');
    }
    if (!keepReverseClients) {
      this.peerImplementation = null;
      this.selfInfo = null;
      this._connectionEpoch += 1;
      this._rejectAllPending(new Error('OneBot 配置已切换，已中止旧请求'), 'ONEBOT_RECONFIGURED');
    }
    this._connectPromise = null;
    let disconnectReason = 'reconfigure';
    if (this._forwardConn) {
      const old = this._forwardConn;
      this._forwardConn = null;
      this._forwardPeer = null;
      if (keepReverseClients) {
        this._connectionEpoch += 1;
      }
      try { old.removeAllListeners?.('message'); } catch {}
      try { old.close(1000, 'reconfigure'); } catch {}
    }
    if ((this.mode !== 'ws-reverse' || reverseAuthChanged) && this._reverseClients.size > 0) {
      const closeReason = this.mode !== 'ws-reverse' ? 'mode-switched' : 'auth-rotated';
      disconnectReason = closeReason;
      for (const c of [...this._reverseClients]) {
        this._reverseClients.delete(c);
        try { c.conn.removeAllListeners?.('message'); } catch {}
        try { c.conn.close(1000, closeReason); } catch {}
      }
    }
    if (wasConnected && !this.isConnected) {
      this.emit('close', { code: 1000, reason: disconnectReason });
    }

    this._closedByUser = false;
    if (this.mode !== 'ws-reverse') {
      let timer = null;
      try {
        await Promise.race([
          this.connect(),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('OneBot 连接建连超时（25s）')), 25_000);
          }),
        ]);
      } catch (err) {
        this.lastError = err?.message ?? String(err);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    return {
      ...this.activeTransportSummary,
      lastError: this.lastError,
      self: this.selfInfo,
      implementation: this.peerImplementation,
    };
  }

  /**
   * 清理旧连接方式：断开现有正/反向连接，中止自动重连并清空地址、令牌与身份缓存
   */
  resetConnection(options = {}) {
    const norm = normalizeOneBotConfig({
      preset: options.preset || 'napcat-reverse',
      mode: 'ws-reverse',
      wsUrl: '',
      httpUrl: '',
      reversePath: '/onebot/v11/ws',
      accessToken: '',
      httpAccessToken: '',
      tokenInQuery: false,
      silenceWarnMs: options.silenceWarnMs,
    });

    const wasConnected = this.isConnected;
    this._closedByUser = true;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    this._reconnectAttempts = 0;
    this._connectionEpoch += 1;
    this._httpEpoch += 1;
    this._rejectAllPending(new Error('OneBot 连接配置已清理重置'), 'ONEBOT_RESET');
    this._connectPromise = null;

    if (this._forwardConn) {
      const old = this._forwardConn;
      this._forwardConn = null;
      this._forwardPeer = null;
      try { old.removeAllListeners?.('message'); } catch {}
      try { old.close(1000, 'reset'); } catch {}
    }
    if (this._reverseClients.size > 0) {
      for (const entry of [...this._reverseClients]) {
        this._reverseClients.delete(entry);
        try { entry.conn.removeAllListeners?.('message'); } catch {}
        try { entry.conn.close(1000, 'reset'); } catch {}
      }
    }
    if (wasConnected && !this.isConnected) {
      this.emit('close', { code: 1000, reason: 'reset' });
    }

    this.preset = norm.preset;
    this.mode = norm.mode;
    this.url = norm.wsUrl;
    this.httpUrl = norm.httpUrl;
    this.reversePath = norm.reversePath;
    this.accessToken = '';
    this.httpAccessToken = '';
    this.tokenInQuery = false;
    this.peerImplementation = null;
    this.selfInfo = null;
    this.lastError = null;

    return {
      onebot: norm,
      transport: {
        ...this.activeTransportSummary,
        lastError: null,
        self: null,
        implementation: null,
      },
    };
  }

  close(code = 1000, reason = 'normal') {
    const wasConnected = this.isConnected;
    this._closedByUser = true;
    this._connectionEpoch += 1;
    this._connectPromise = null;
    if (this._pingTimer) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    this._rejectAllPending(new Error('OneBot 客户端已关闭'), 'ONEBOT_CLOSED');
    if (this._forwardConn) {
      const c = this._forwardConn;
      this._forwardConn = null;
      this._forwardPeer = null;
      try { c.removeAllListeners?.('message'); } catch {}
      try { c.close(code, reason); } catch {}
    }
    for (const entry of [...this._reverseClients]) {
      this._reverseClients.delete(entry);
      try { entry.conn.removeAllListeners?.('message'); } catch {}
      try { entry.conn.close(code, reason); } catch {}
    }
    if (wasConnected && !this.isConnected) {
      this.emit('close', { code, reason });
    }
  }

  // ── OneBot v11 动作调用（WS 优先 + HTTP 自动兜底） ─────────────────────────

  _getActiveActionPeer() {
    if (this.mode === 'ws-reverse') {
      const list = [...this._reverseClients].filter((c) => c.conn.readyState === 1);
      // 优先挑选最新连入的 api 或 universal 通道
      const apiCapable = list.filter((c) => c.role === 'universal' || c.role === 'api');
      if (apiCapable.length > 0) return apiCapable[apiCapable.length - 1];
      return null;
    }
    if (this._forwardConn?.readyState === 1) {
      return this._forwardPeer || { peerId: 'fwd-active', conn: this._forwardConn, role: 'universal', selfId: '', verifiedSelfId: '' };
    }
    return null;
  }

  _getPeerByConn(conn) {
    if (!conn) return null;
    if (this.mode === 'ws-reverse') {
      for (const c of this._reverseClients) {
        if (c.conn === conn) return c;
      }
      return null;
    }
    if (this._forwardConn === conn) return this._forwardPeer;
    return null;
  }

  getActivePeerIdentity() {
    const p = this._getActiveActionPeer();
    if (!p) return null;
    return {
      peerId: p.peerId || '',
      role: p.role || 'universal',
      selfId: String(p.verifiedSelfId || p.selfId || '').trim(),
    };
  }

  /**
   * 校验入站事件来源 peer 是否与当前活动账号/API 通道匹配。
   * 规则：
   * - 非活跃的旧 universal/api peer 必须拦截（防止 A 账号推送事件走 B 账号 API 回复）；
   * - 拆分 event peer 必须明确声明且匹配当前活动 API peer 的 selfId；
   * - 同一连接上若握手/登录 selfId 与帧内 self_id 矛盾，一律拦截。
   */
  isEventPeerMatched(sourcePeer, event = null) {
    if (!this.isConnected || this._closedByUser) return false;
    const evSelf = (event?.self_id !== undefined && event?.self_id !== null && String(event.self_id).trim() !== '')
      ? String(event.self_id).trim()
      : '';

    if (this.mode !== 'ws-reverse') {
      if (sourcePeer?.peerId && this._forwardPeer?.peerId && sourcePeer.peerId !== this._forwardPeer.peerId) {
        return false;
      }
      const fwdSelf = String(this._forwardPeer?.verifiedSelfId || '').trim();
      if (evSelf && fwdSelf && evSelf !== fwdSelf) return false;
      return true;
    }

    if (!sourcePeer || !sourcePeer.peerId) {
      // 仅用于测试脚本直接调用 _handleIncomingRaw 而不传 sourcePeer 的向后兼容场景
      return Boolean(this._getActiveActionPeer());
    }

    let entry = null;
    for (const c of this._reverseClients) {
      if (c.peerId === sourcePeer.peerId) {
        entry = c;
        break;
      }
    }
    if (!entry || entry.conn.readyState !== 1) return false;

    const handSelf = String(entry.selfId || '').trim();
    const verSelf = String(entry.verifiedSelfId || '').trim();
    // 握手 X-Self-ID 与登录回执 verifiedSelfId 同时存在时必须彼此一致
    if (handSelf && verSelf && handSelf !== verSelf) {
      return false;
    }

    const entrySelf = verSelf || handSelf;
    if (evSelf && entrySelf && evSelf !== entrySelf) {
      return false;
    }

    const activeApi = this._getActiveActionPeer();
    if (!activeApi) {
      // 当前没有 API peer 时（仅存在 event peer），要求至少自身握手/登录身份未矛盾（且存在一定身份信息或单通道正常行为）
      return true;
    }

    if (entry.peerId === activeApi.peerId) {
      return true;
    }

    // 多条反向连接并存时：只有明确标注 role==='event' 且拥有明确连接身份并与活动 API peer 完全一致的拆分通道才允许进入业务处理
    if (entry.role !== 'event') {
      return false;
    }
    const apiHandSelf = String(activeApi.selfId || '').trim();
    const apiVerSelf = String(activeApi.verifiedSelfId || '').trim();
    if (apiHandSelf && apiVerSelf && apiHandSelf !== apiVerSelf) {
      return false;
    }
    const apiSelf = apiVerSelf || apiHandSelf;
    if (!apiSelf || !entrySelf || apiSelf !== entrySelf) {
      return false;
    }
    return true;
  }

  _pickActionSocket() {
    const active = this._getActiveActionPeer();
    return active?.conn || null;
  }

  async requestViaWs(conn, action, params = {}, options = {}) {
    const echo = options.echo ?? `ob-${process.pid}-${++this._echoSeq}-${Date.now().toString(36)}`;
    const key = String(echo);
    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : this.requestTimeoutMs;
    const targetPeer = this._getPeerByConn(conn);

    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(key);
        reject(new Error(`OneBot WS 请求 ${action} 超时 (${timeoutMs}ms)`));
      }, timeoutMs);
      timer.unref?.();
      this._pending.set(key, { resolve, reject, timer, peerId: targetPeer?.peerId || '' });
    });

    try {
      conn.send(JSON.stringify({
        action,
        params: params ?? {},
        echo,
      }));
    } catch (err) {
      const p = this._pending.get(key);
      if (p) {
        clearTimeout(p.timer);
        this._pending.delete(key);
      }
      if (err && typeof err === 'object') err._notSentOverWs = true;
      throw err;
    }
    return promise;
  }

  async requestViaHttp(action, params = {}, options = {}) {
    const base = String(options.httpUrl ?? this.httpUrl ?? '').trim().replace(/\/+$/, '');
    if (!base) {
      throw new Error(`OneBot 未就绪（WebSocket 未连接且未配置 HTTP API 备用地址，无法执行 ${action}）`);
    }
    const token = options.accessToken !== undefined
      ? String(options.accessToken)
      : (this.httpAccessToken || this.accessToken);
    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : this.requestTimeoutMs;
    const cleanAction = String(action).replace(/^\/+/, '');

    const reqHeaders = {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    };
    const bodyStr = JSON.stringify(params ?? {});
    const useCustomFetch = typeof options.fetchImpl === 'function' || globalThis.fetch !== NATIVE_BOOT_FETCH;
    const res = useCustomFetch
      ? await (options.fetchImpl || fetch)(`${base}/${cleanAction}`, {
          method: 'POST',
          headers: reqHeaders,
          body: bodyStr,
          signal: AbortSignal.timeout(timeoutMs),
        })
      : await postOneBotJsonKeepAlive(`${base}/${cleanAction}`, bodyStr, reqHeaders, timeoutMs);

    if (!res.ok) {
      const hint = res.status === 426
        ? '（HTTP 426：httpUrl 指向了 WebSocket 端口，请改为 OneBot HTTP API 端口或切换为纯 WebSocket 模式）'
        : (res.status === 401 || res.status === 403 ? '（HTTP 鉴权失败，请核对 Access Token）' : '');
      throw new Error(`OneBot HTTP ${cleanAction} 响应 ${res.status}${hint}`);
    }

    const body = await res.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      throw new Error(`OneBot HTTP ${cleanAction} 返回了非 JSON 内容`);
    }
    return body;
  }

  /**
   * 发送一个 OneBot v11 动作并返回原始信封 `{ status, retcode, data, wording, echo }`
   */
  async request(action, params = {}, options = {}) {
    const startEpoch = this._connectionEpoch;
    const startHttpEpoch = this._httpEpoch;
    const cleanAction = String(action || '').replace(/^\/+/, '');
    const safeReadActions = OneBotClient.SAFE_HTTP_FALLBACK_READ_ACTIONS;
    const fastHttpActions = OneBotClient.HYBRID_FAST_HTTP_ACTIONS;
    const sock = this._pickActionSocket();
    if (sock && this.mode === 'hybrid' && this.httpUrl && options?.preferHttpWhenCongested !== false) {
      const pendingBytes = Number(sock?.socket?.writableLength ?? sock?.writableLength ?? 0);
      const threshold = Number(options?.wsCongestionBypassBytes) > 0
        ? Number(options.wsCongestionBypassBytes)
        : OneBotClient.WS_CONGESTION_BYPASS_BYTES;
      if (pendingBytes > threshold && (fastHttpActions.has(cleanAction) || safeReadActions.has(cleanAction))) {
        return await this.requestViaHttp(action, params, options);
      }
    }
    if (sock) {
      try {
        return await this.requestViaWs(sock, action, params, options);
      } catch (wsErr) {
        const abortedByLifecycle = this._connectionEpoch !== startEpoch
          || this._httpEpoch !== startHttpEpoch
          || this._closedByUser
          || wsErr?.code === 'ONEBOT_RECONFIGURED'
          || wsErr?.code === 'ONEBOT_RESET'
          || wsErr?.code === 'ONEBOT_CLOSED';
        if (abortedByLifecycle) {
          throw wsErr;
        }
        // 已发出且非安全只读动作，结果未知时严禁自动 HTTP 重放（防止重复发消息/跨账号重放）
        if (!wsErr?._notSentOverWs && !safeReadActions.has(cleanAction)) {
          throw wsErr;
        }
        if (this.httpUrl) {
          return await this.requestViaHttp(action, params, options);
        }
        throw wsErr;
      }
    }

    // 若为正向模式且当前未连接，尝试快速重连一次，失败则走 HTTP 兜底
    if (this.mode !== 'ws-reverse' && !this._closedByUser) {
      let afterSock = null;
      try {
        if (this.httpUrl) {
          let fastTimer = null;
          await Promise.race([
            this.connect(),
            new Promise((_, rej) => {
              fastTimer = setTimeout(() => {
                const err = new Error('WS 快速重连超过 1.2s，切换 HTTP 热备投递');
                err._notSentOverWs = true;
                rej(err);
              }, 1200);
              fastTimer.unref?.();
            }),
          ]).finally(() => clearTimeout(fastTimer));
        } else {
          await this.connect();
        }
        if (this._connectionEpoch !== startEpoch || this._httpEpoch !== startHttpEpoch || this._closedByUser) {
          const e = new Error('OneBot 连接已切换或关闭，已取消旧请求');
          e.code = 'ONEBOT_RECONFIGURED';
          throw e;
        }
        afterSock = this._pickActionSocket();
        if (afterSock) {
          return await this.requestViaWs(afterSock, action, params, options);
        }
      } catch (connErr) {
        const abortedByLifecycle = this._connectionEpoch !== startEpoch
          || this._httpEpoch !== startHttpEpoch
          || this._closedByUser
          || connErr?.code === 'ONEBOT_RECONFIGURED'
          || connErr?.code === 'ONEBOT_RESET'
          || connErr?.code === 'ONEBOT_CLOSED';
        if (abortedByLifecycle) {
          throw connErr;
        }
        // 已通过重连后的 WS 发送且非安全只读动作，结果未知时严禁再用 HTTP 重放
        if (afterSock && !connErr?._notSentOverWs && !safeReadActions.has(cleanAction)) {
          throw connErr;
        }
        // 若配置了 httpUrl，允许通过 HTTP 兜底执行
      }
    }

    if (this._connectionEpoch !== startEpoch || this._httpEpoch !== startHttpEpoch || this._closedByUser) {
      const e = new Error('OneBot 连接已切换或关闭，已取消旧请求');
      e.code = 'ONEBOT_RECONFIGURED';
      throw e;
    }

    if (this.httpUrl) {
      return await this.requestViaHttp(action, params, options);
    }

    const modeHint = this.mode === 'ws-reverse'
      ? `当前为反向 WebSocket 模式，等待机器人在 ${this.reversePath} 连入`
      : `正向 WebSocket (${this.url}) 尚未连接`;
    throw new Error(`OneBot 尚未连接（${modeHint}），无法调用 ${action}`);
  }

  async call(action, params = {}, options = {}) {
    const response = await this.request(action, params, options);
    const ok = response?.status === 'ok' || response?.status === 'async' || response?.retcode === 0 || response?.retcode === 1;
    if (!ok || (typeof response?.retcode === 'number' && response.retcode !== 0 && response.retcode !== 1)) {
      throw new OneBotApiError(response, action);
    }
    return normalizeIncomingOneBotPayload(response.data);
  }

  raw(action, params = {}, options = {}) {
    return this.call(action, params, options);
  }

  // ── 常用类型化方法封装 ─────────────────────────────────────────────────────

  getLoginInfo(options) {
    return this.call('get_login_info', {}, options);
  }

  getStatus(options) {
    return this.call('get_status', {}, options);
  }

  getVersionInfo(options) {
    return this.call('get_version_info', {}, options);
  }

  async setInputStatus(userId, eventType = 1, options = {}) {
    if (this._inputStatusUnsupported) return null;
    const uid = String(userId ?? '').trim();
    if (!uid || !/^\d+$/.test(uid)) return null;
    try {
      return await this.call('set_input_status', {
        user_id: uid,
        event_type: Number(eventType) || 1,
      }, { timeoutMs: 800, ...options });
    } catch (err) {
      const msg = String(err?.message ?? err ?? '');
      const rc = Number(err?.retcode);
      if ([1404, 10002, 10004, 404].includes(rc) || /10002|1404|404|unsupported|not[_\s-]*found|不支持|未知动作/i.test(msg)) {
        this._inputStatusUnsupported = true;
      }
      return null;
    }
  }

  sendPrivateMessage(userId, message, options = {}) {
    return this.call('send_private_msg', {
      user_id: Number.isFinite(Number(userId)) ? Number(userId) : userId,
      message: normalizeMessage(message),
      ...(options.autoEscape !== undefined ? { auto_escape: options.autoEscape } : {}),
    }, options);
  }

  sendGroupMessage(groupId, message, options = {}) {
    return this.call('send_group_msg', {
      group_id: Number.isFinite(Number(groupId)) ? Number(groupId) : groupId,
      message: normalizeMessage(message),
      ...(options.autoEscape !== undefined ? { auto_escape: options.autoEscape } : {}),
    }, options);
  }

  getMessage(messageId, options) {
    const strId = String(messageId ?? '').trim();
    const normId = /^-?\d+$/.test(strId) && Number.isSafeInteger(Number(strId)) ? Number(strId) : messageId;
    return this.call('get_msg', { message_id: normId }, options);
  }

  getFriendList(options) {
    return this.call('get_friend_list', {}, options);
  }

  getGroupList(options) {
    return this.call('get_group_list', { ...(options?.noCache ? { no_cache: true } : {}) }, options);
  }

  getGroupMemberList(groupId, options) {
    return this.call('get_group_member_list', {
      group_id: Number.isFinite(Number(groupId)) ? Number(groupId) : groupId,
      ...(options?.noCache ? { no_cache: true } : {}),
    }, options);
  }

  getGroupMemberInfo(groupId, userId, options) {
    return this.call('get_group_member_info', {
      group_id: Number.isFinite(Number(groupId)) ? Number(groupId) : groupId,
      user_id: Number.isFinite(Number(userId)) ? Number(userId) : userId,
      ...(options?.noCache ? { no_cache: true } : {}),
    }, options);
  }

  getImage(params, options) {
    return this.call('get_image', params, options);
  }

  fetchFaceEntity(faceId, options = {}) {
    return this.call('fetch_face_entity', { face_id: faceId, refresh: options.refresh ?? false }, options);
  }

  /** 对指定消息贴/取消表情回应（NapCat / LLOneBot 扩展接口）。 */
  setMsgEmojiLike(messageId, emojiId, set = true, options = {}) {
    const strId = String(messageId ?? '').trim();
    const normId = /^-?\d+$/.test(strId) && Number.isSafeInteger(Number(strId)) ? Number(strId) : strId;
    return this.call('set_msg_emoji_like', {
      message_id: normId,
      emoji_id: String(emojiId ?? '').trim(),
      set: Boolean(set),
    }, options);
  }

  /** 撤回指定消息（OneBot v11 标准接口）。 */
  deleteMsg(messageId, options = {}) {
    const strId = String(messageId ?? '').trim();
    const normId = /^-?\d+$/.test(strId) && Number.isSafeInteger(Number(strId)) ? Number(strId) : strId;
    return this.call('delete_msg', { message_id: normId }, options);
  }

  /** 处理加群请求／邀群请求（OneBot v11 标准接口）。 */
  setGroupAddRequest(flag, subType = 'add', approve = true, reason = '', options = {}) {
    const payload = {
      flag: String(flag ?? '').trim(),
      sub_type: String(subType || 'add').trim(),
      approve: Boolean(approve),
    };
    const cleanReason = String(reason ?? '').trim().slice(0, 120);
    if (!payload.approve && cleanReason) payload.reason = cleanReason;
    return this.call('set_group_add_request', payload, options);
  }

  /** 处理加好友请求（OneBot v11 标准接口）。 */
  setFriendAddRequest(flag, approve = true, remark = '', options = {}) {
    const payload = {
      flag: String(flag ?? '').trim(),
      approve: Boolean(approve),
    };
    const cleanRemark = String(remark ?? '').trim().slice(0, 64);
    if (payload.approve && cleanRemark) payload.remark = cleanRemark;
    return this.call('set_friend_add_request', payload, options);
  }

  /** 拉取群系统消息（离线加群/邀群申请对账）。 */
  getGroupSystemMsg(options = {}) {
    return this.call('get_group_system_msg', {}, options);
  }

  /** 单人禁言 / 解禁（durationSec=0 为解禁）。 */
  setGroupBan(groupId, userId, durationSec = 600, options = {}) {
    return this.call('set_group_ban', {
      group_id: Number(groupId),
      user_id: Number(userId),
      duration: Math.max(0, Math.min(30 * 86400, Math.round(Number(durationSec) || 0))),
    }, options);
  }

  /** 群组踢人。 */
  setGroupKick(groupId, userId, rejectAddRequest = false, options = {}) {
    return this.call('set_group_kick', {
      group_id: Number(groupId),
      user_id: Number(userId),
      reject_add_request: Boolean(rejectAddRequest),
    }, options);
  }

  /** 设置群名片（card 为空串表示取消群名片）。 */
  setGroupCard(groupId, userId, card = '', options = {}) {
    return this.call('set_group_card', {
      group_id: Number(groupId),
      user_id: Number(userId),
      card: String(card ?? '').trim().slice(0, 60),
    }, options);
  }

  // ── 内部帧分发与重连 ──────────────────────────────────────────────────────

  _emitError(err) {
    if (this._closedByUser && (err?.code === 'ECONNRESET' || err?.code === 'EPIPE')) return;
    if (this.listenerCount('error') > 0) {
      this.emit('error', err);
    }
  }

  _bindForwardConn(conn) {
    const connEpoch = this._connectionEpoch;
    const peer = {
      peerId: `fwd-${++this._peerSeq}`,
      conn,
      role: 'universal',
      selfId: '',
      verifiedSelfId: '',
    };
    this._forwardPeer = peer;
    conn.on('message', (data) => this._handleIncomingRaw(data, connEpoch, peer));
    conn.on('error', (err) => this._emitError(err));
    conn.on('close', (info) => {
      if (this._forwardConn !== conn) return;
      this._forwardConn = null;
      this._forwardPeer = null;
      this._rejectAllPending(new Error('OneBot WebSocket 已断开'));
      this.emit('close', info);
      if (!this._closedByUser && this.reconnect && this.mode !== 'ws-reverse') {
        this._scheduleReconnect();
      }
    });
  }

  _handleIncomingRaw(raw, connEpoch = this._connectionEpoch, sourcePeer = null) {
    if (this._closedByUser || connEpoch !== this._connectionEpoch) return;
    const str = typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8');
    this.emit('raw', str);
    let parsed;
    try {
      parsed = JSON.parse(str);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;

    // 1) API 动作回执（含 echo 字段）
    if (parsed.echo !== undefined && parsed.echo !== null && typeof parsed.post_type !== 'string') {
      const key = typeof parsed.echo === 'object' ? JSON.stringify(parsed.echo) : String(parsed.echo);
      const pending = this._pending.get(key);
      if (pending) {
        if (pending.peerId && (!sourcePeer?.peerId || pending.peerId !== sourcePeer.peerId)) {
          return;
        }
        this._pending.delete(key);
        clearTimeout(pending.timer);
        pending.resolve(parsed);
      }
      return;
    }

    // 2) OneBot 事件包（message / notice / request / meta_event）
    if (typeof parsed.post_type === 'string') {
      if (sourcePeer && !this.isEventPeerMatched(sourcePeer, parsed)) return;
      void this._dispatchEvent(parsed, connEpoch, sourcePeer).catch((err) => this._emitError(err));
    }
  }

  async _dispatchEvent(event, connEpoch = this._connectionEpoch, sourcePeer = null) {
    if (this._closedByUser || connEpoch !== this._connectionEpoch) return;
    if (sourcePeer) {
      if (!this.isEventPeerMatched(sourcePeer, event)) return;
      Object.defineProperty(event, '_peer', {
        value: {
          peerId: sourcePeer.peerId || '',
          role: sourcePeer.role || 'universal',
          selfId: String(sourcePeer.verifiedSelfId || sourcePeer.selfId || '').trim(),
        },
        enumerable: false,
        configurable: true,
        writable: true,
      });
    }
    normalizeIncomingOneBotPayload(event);
    let idx = -1;
    const next = async () => {
      if (this._closedByUser || connEpoch !== this._connectionEpoch) return;
      if (sourcePeer && !this.isEventPeerMatched(sourcePeer, event)) return;
      idx += 1;
      const mw = this._middlewares[idx];
      if (!mw) return;
      await mw(event, next);
    };
    await next();
    if (this._closedByUser || connEpoch !== this._connectionEpoch) return;
    if (sourcePeer && !this.isEventPeerMatched(sourcePeer, event)) return;
    this.emit('event', event);
  }

  async _refreshPeerMetadata(expectedSock = null) {
    const startEpoch = this._connectionEpoch;
    const pinnedSock = expectedSock || this._pickActionSocket();
    const pinnedPeer = pinnedSock ? this._getPeerByConn(pinnedSock) : this._getActiveActionPeer();
    const [loginRes, verRes] = await Promise.allSettled([
      this.getLoginInfo({ timeoutMs: 3500 }),
      this.getVersionInfo({ timeoutMs: 3500 }),
    ]);
    if (this._closedByUser || this._connectionEpoch !== startEpoch) return;
    if (pinnedSock && this._pickActionSocket() !== pinnedSock) return;
    if (pinnedPeer && this._getActiveActionPeer()?.peerId !== pinnedPeer.peerId) return;
    if (loginRes.status === 'fulfilled' && loginRes.value && typeof loginRes.value === 'object') {
      const loginUid = loginRes.value.user_id != null ? String(loginRes.value.user_id).trim() : '';
      const handSelf = String(pinnedPeer?.selfId || '').trim();
      if (handSelf && loginUid && handSelf !== loginUid) {
        // 握手声称身份与登录回执矛盾，拒绝写入不一致身份
        return;
      }
      if (pinnedPeer && loginUid) {
        pinnedPeer.verifiedSelfId = loginUid;
      }
      this.selfInfo = {
        user_id: loginRes.value.user_id,
        nickname: loginRes.value.nickname || '',
      };
    }
    if (verRes.status === 'fulfilled' && verRes.value && typeof verRes.value === 'object') {
      this.peerImplementation = {
        app_name: String(verRes.value.app_name || verRes.value.nt_protocol || 'OneBot v11'),
        app_version: String(verRes.value.app_version || verRes.value.version || ''),
        protocol_version: String(verRes.value.protocol_version || 'v11'),
      };
    }
  }

  _sendHeartbeatPing() {
    const now = Date.now();
    const staleMs = 90_000;
    if (this._forwardConn?.readyState === 1) {
      if (this._forwardConn.lastInboundAt && (now - this._forwardConn.lastInboundAt) > staleMs) {
        try { this._forwardConn.socket?.destroy(); } catch {}
      } else {
        this._forwardConn.ping?.();
      }
    }
    for (const c of [...this._reverseClients]) {
      if (c.conn?.readyState === 1) {
        if (c.conn.lastInboundAt && (now - c.conn.lastInboundAt) > staleMs) {
          try { c.conn.socket?.destroy(); } catch {}
        } else {
          c.conn.ping?.();
        }
      }
    }
  }

  _rejectPendingForPeer(peerId, err, reasonCode = 'ONEBOT_PEER_DISCONNECTED') {
    if (!peerId) return;
    if (err && typeof err === 'object' && !err.code) {
      err.code = reasonCode;
    }
    for (const [key, p] of [...this._pending.entries()]) {
      if (p.peerId === peerId) {
        clearTimeout(p.timer);
        this._pending.delete(key);
        p.reject(err);
      }
    }
  }

  _scheduleReconnect() {
    if (this._reconnectTimer || this._closedByUser || this.mode === 'ws-reverse') return;
    const delay = Math.min(30_000, 1000 * (2 ** Math.min(this._reconnectAttempts, 5)));
    this._reconnectAttempts += 1;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (this._closedByUser || this.mode === 'ws-reverse') return;
      void this.connect().catch(() => {});
    }, delay);
    this._reconnectTimer.unref?.();
  }

  _rejectAllPending(err, reasonCode = 'ONEBOT_DISCONNECTED') {
    if (err && typeof err === 'object' && !err.code) {
      err.code = reasonCode;
    }
    for (const [, p] of this._pending.entries()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this._pending.clear();
  }
}

OneBotClient.WS_CONGESTION_BYPASS_BYTES = 64 * 1024;
OneBotClient.HYBRID_FAST_HTTP_ACTIONS = new Set([
  'send_group_msg',
  'send_private_msg',
  'send_msg',
  'send_group_forward_msg',
  'send_private_forward_msg',
  'delete_msg',
  'set_msg_emoji_like',
]);

OneBotClient.SAFE_HTTP_FALLBACK_READ_ACTIONS = new Set([
  'get_login_info',
  'get_status',
  'get_version_info',
  'get_group_list',
  'get_friend_list',
  'get_group_info',
  'get_group_member_list',
  'get_group_member_info',
  'get_stranger_info',
  'get_msg',
  'get_forward_msg',
  'get_image',
  'get_record',
  'fetch_custom_face',
  'fetch_custom_face_detail',
  'fetch_ptt_text',
]);

const _onebotDiscoveryTools = createOneBotDiscoveryTools({ normalizeOneBotConfig, OneBotClient });
export const probeOneBotConnection = _onebotDiscoveryTools.probeOneBotConnection;
export const inspectLocalOneBotConfigFile = _onebotDiscoveryTools.inspectLocalOneBotConfigFile;
export const discoverLocalOneBotConfig = _onebotDiscoveryTools.discoverLocalOneBotConfig;
