/**
 * 微信 4.x / Docker 外部桥接网关：Phase 2 出站状态机、隔离群成员视图与虚拟 OneBot v11 传输层
 * (src/whale/outbox-and-transport.js)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeMessage } from '../onebot-client.js';
import {
  MAX_STICKER_STAGE_BYTES,
  OUTBOX_ITEM_TTL_MS,
  STICKER_JOB_TTL_MS,
  detectImageFormatFromBytes,
} from './id-store-and-config.js';

export function createWhaleOutboxAndTransport({
  idStore,
  launcher,
  runtimeState,
  getCfg = () => ({}),
  readWhaleConfig,
  getDshReady = () => false,
  getSocialV2State = () => null,
  reminderStore = null,
  isOnline,
  verifyAuth,
  recordConversationHistory,
  log = () => {},
}) {
  let stickerGeneration = 1;
  let syntheticMsgSeq = 900_000_000;
  const stickerJobs = new Map();
  const textOutboxQueue = new Map();
  const careOutboxQueue = new Map();
  const bridgeActionQueue = new Map();
  const recentPatAcks = [];
  const groupMembersByGroupId = new Map(); // groupNumId -> Map<uidStr, { user_id, nickname, card }>

  function noteObservedGroupMember(groupNumId, senderNumId, senderName) {
    const gid = Number(groupNumId);
    const uidStr = String(senderNumId || '').trim();
    if (!Number.isSafeInteger(gid) || gid <= 0 || !uidStr || uidStr === 'self') return;
    let bucket = groupMembersByGroupId.get(gid);
    if (!bucket) {
      bucket = new Map();
      groupMembersByGroupId.set(gid, bucket);
      if (groupMembersByGroupId.size > 200) {
        const oldestGid = groupMembersByGroupId.keys().next().value;
        if (oldestGid !== undefined) groupMembersByGroupId.delete(oldestGid);
      }
    }
    const cleanNick = String(senderName || uidStr).trim() || uidStr;
    if (bucket.has(uidStr)) bucket.delete(uidStr);
    bucket.set(uidStr, {
      user_id: Number(uidStr) || uidStr,
      nickname: cleanNick,
      card: cleanNick,
    });
    if (bucket.size > 500) {
      const oldestUid = bucket.keys().next().value;
      if (oldestUid !== undefined) bucket.delete(oldestUid);
    }
  }

  function resolveEffectiveStickerOutboxDir() {
    const wCfg = readWhaleConfig();
    if (wCfg.stickerStagingDir) {
      const custom = path.resolve(wCfg.stickerStagingDir);
      fs.mkdirSync(custom, { recursive: true, mode: 0o700 });
      return custom;
    }
    fs.mkdirSync(launcher.stickerOutboxDir, { recursive: true, mode: 0o700 });
    return launcher.stickerOutboxDir;
  }

  function resolveEffectiveFileOutboxDir() {
    fs.mkdirSync(launcher.fileOutboxDir, { recursive: true, mode: 0o700 });
    return launcher.fileOutboxDir;
  }

  function unlinkQuietly(filePath) {
    if (!filePath) return;
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch {}
  }

  function pruneExpiredOutboxItems(nowMs = Date.now()) {
    for (const [id, job] of stickerJobs.entries()) {
      if (nowMs - job.createdAt > STICKER_JOB_TTL_MS) {
        if (job.cleanupOnFinish) unlinkQuietly(job.stagedFilePath);
        job.waiters?.forEach((w) => w({ ok: false, status: 'expired' }));
        stickerJobs.delete(id);
      }
    }
    for (const [id, item] of textOutboxQueue.entries()) {
      if (nowMs - item.createdAt > OUTBOX_ITEM_TTL_MS) {
        textOutboxQueue.delete(id);
      }
    }
    for (const [id, item] of careOutboxQueue.entries()) {
      if (nowMs - item.createdAt > OUTBOX_ITEM_TTL_MS) {
        careOutboxQueue.delete(id);
      }
    }
    for (const [id, item] of bridgeActionQueue.entries()) {
      if (nowMs - item.createdAt > OUTBOX_ITEM_TTL_MS) {
        if (item.cleanupOnFinish) unlinkQuietly(item.stagedFilePath);
        item.waiters?.forEach((w) => w({ ok: false, error: 'expired' }));
        bridgeActionQueue.delete(id);
      }
    }
  }

  function toPublicStickerJob(job) {
    return {
      id: job.id,
      generation: job.generation,
      status: job.status,
      path: job.path,
      chat: job.chat,
      chatUsername: job.chatUsername,
    };
  }

  function stageImageBufferForStickerTransport(buf, hintId = 'img') {
    if (!Buffer.isBuffer(buf) || !buf.length) {
      throw new Error('待发送微信图片字节为空');
    }
    if (buf.length > MAX_STICKER_STAGE_BYTES) {
      throw new Error('待发送微信图片超过 20MB 安全上限');
    }
    const fmt = detectImageFormatFromBytes(buf);
    if (!fmt) {
      throw new Error('微信 4.x 图片发送仅支持 PNG/JPEG/GIF/WebP 魔数格式');
    }
    const outDir = resolveEffectiveStickerOutboxDir();
    const safeTag = String(hintId || 'img').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) || 'img';
    const fileName = `hk_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}_${safeTag}${fmt.ext}`;
    const fullPath = path.join(outDir, fileName);
    fs.writeFileSync(fullPath, buf, { mode: 0o600 });
    return { fullPath, mime: fmt.mime, ext: fmt.ext };
  }

  function resolveChatRecordOrThrow(sessionOrTarget) {
    if (typeof sessionOrTarget === 'object' && sessionOrTarget?.wxid) return sessionOrTarget;
    const raw = String(sessionOrTarget || '').trim();
    const byKey = idStore.getBySessionKey(raw);
    if (byKey) return byKey;
    if (/^\d+$/.test(raw)) {
      const byNum = idStore.getByNumericId(Number(raw));
      if (byNum) return byNum;
    }
    const byWx = idStore.findByWxid(raw);
    if (byWx) return byWx;
    const err = new Error(`未找到微信 4.x 会话映射记录: ${raw}（请先收到一条消息或同步联系人）`);
    err.statusCode = 404;
    throw err;
  }

  function enqueueStickerOrImageBuffer({
    target,
    buffer,
    hintId = 'img',
    initialStatus = 'pending',
  }) {
    pruneExpiredOutboxItems();
    const rec = resolveChatRecordOrThrow(target);
    const staged = stageImageBufferForStickerTransport(buffer, hintId);
    const id = `stk_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const job = {
      id,
      generation: stickerGeneration,
      status: initialStatus,
      path: staged.fullPath,
      stagedFilePath: staged.fullPath,
      cleanupOnFinish: true,
      chat: rec.name || rec.wxid,
      chatUsername: rec.wxid || rec.key,
      sessionKey: rec.sessionKey,
      createdAt: Date.now(),
      claimedAt: 0,
      waiters: [],
    };
    stickerJobs.set(id, job);
    return job;
  }

  function enqueueAsyncTextMessage(arg1, arg2, arg3 = {}) {
    const isPositional = typeof arg1 === 'string' || typeof arg1 === 'number' || Boolean(arg1?.wxid && arg2 !== undefined);
    const target = isPositional ? arg1 : arg1?.target;
    const text = isPositional ? arg2 : arg1?.text;
    const atName = isPositional ? (arg3?.atName ?? '') : (arg1?.atName ?? '');
    pruneExpiredOutboxItems();
    const rec = resolveChatRecordOrThrow(target);
    const cleanText = String(text ?? '').trim();
    if (!cleanText) throw new Error('发送文本不能为空');
    const id = `wxout_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const item = {
      id,
      wxid: rec.wxid || rec.key,
      name: rec.name || rec.wxid,
      text: cleanText,
      chatType: rec.is_group ? 'group' : 'private',
      atName: rec.is_group ? String(atName || '').trim() : '',
      sessionKey: rec.sessionKey,
      createdAt: Date.now(),
      claimedAt: 0,
    };
    textOutboxQueue.set(id, item);
    return item;
  }

  function enqueueProactiveCare(arg1, arg2) {
    const isPositional = typeof arg1 === 'string' || typeof arg1 === 'number' || Boolean(arg1?.wxid && arg2 !== undefined);
    const target = isPositional ? arg1 : arg1?.target;
    const text = isPositional ? arg2 : arg1?.text;
    pruneExpiredOutboxItems();
    const rec = resolveChatRecordOrThrow(target);
    const cleanText = String(text ?? '').trim();
    if (!cleanText) throw new Error('主动关怀文本不能为空');
    const id = `wxcare_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const item = {
      id,
      wxid: rec.wxid || rec.key,
      name: rec.name || rec.wxid,
      isGroup: Boolean(rec.is_group),
      text: cleanText,
      sessionKey: rec.sessionKey,
      createdAt: Date.now(),
    };
    careOutboxQueue.set(id, item);
    return item;
  }

  function enqueuePatAction(arg1, arg2 = {}) {
    const isPositional = typeof arg1 === 'string' || typeof arg1 === 'number' || Boolean(arg1?.wxid && !('target' in arg1));
    const target = isPositional ? arg1 : arg1?.target;
    const opts = isPositional ? (arg2 || {}) : (arg1 || {});
    const waitMs = Number(opts.waitMs) || 0;
    pruneExpiredOutboxItems();
    const rec = resolveChatRecordOrThrow(target);
    const id = `wxact_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const patId = `pat_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const item = {
      id,
      kind: 'pat',
      patId,
      targetUid: String(opts.targetUid || '').trim(),
      targetName: String(opts.targetName || '').trim(),
      chat: rec.name || rec.wxid,
      chatUsername: rec.wxid || rec.key,
      sessionKey: rec.sessionKey,
      createdAt: Date.now(),
      claimedAt: 0,
      cleanupOnFinish: false,
      stagedFilePath: '',
      waiters: [],
    };
    bridgeActionQueue.set(id, item);
    const baseRes = { ok: true, queued: true, id, actionId: id, patId };
    if (waitMs > 0) {
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(baseRes), waitMs);
        timer.unref?.();
        item.waiters.push((outcome) => {
          clearTimeout(timer);
          resolve({ ...baseRes, ...outcome });
        });
      });
    }
    return baseRes;
  }

  async function enqueueFileSend(arg1, arg2, arg3 = {}) {
    const isPositional = typeof arg1 === 'string' || typeof arg1 === 'number' || Boolean(arg1?.wxid && arg2 !== undefined);
    const target = isPositional ? arg1 : arg1?.target;
    const sourceFilePath = isPositional ? arg2 : (arg1?.sourceFilePath ?? arg1?.filePath);
    const opts = isPositional ? (arg3 || {}) : (arg1 || {});
    const sendAsFile = Boolean(opts.sendAsFile);
    const waitMs = Number(opts.waitMs) || 0;
    const customFileName = String(opts.fileName || '').trim();
    pruneExpiredOutboxItems();
    const rec = resolveChatRecordOrThrow(target);
    const resolvedSrc = path.resolve(String(sourceFilePath || '').trim());
    const st = fs.statSync(resolvedSrc);
    if (!st.isFile() || st.size <= 0) {
      throw new Error('待发送文件不存在或为空文件');
    }
    if (st.size > 50 * 1024 * 1024) {
      throw new Error('待发送微信文件超过 50MB 安全上限');
    }
    const srcExt = path.extname(resolvedSrc);
    const baseName = (customFileName && !path.extname(customFileName) && srcExt)
      ? `${customFileName}${srcExt}`
      : (customFileName || path.basename(resolvedSrc));
    if (
      !sendAsFile
      && st.size <= MAX_STICKER_STAGE_BYTES
      && (/\.(?:png|jpe?g|gif|webp)$/i.test(baseName) || !path.extname(baseName))
    ) {
      const buf = fs.readFileSync(resolvedSrc);
      const detectedFmt = detectImageFormatFromBytes(buf);
      if (detectedFmt) {
        const ext = detectedFmt.ext || '.png';
        const imgFileName = path.extname(baseName) ? baseName : `${baseName}${ext}`;
        const job = enqueueStickerOrImageBuffer({
          target: rec,
          buffer: buf,
          hintId: imgFileName,
          initialStatus: 'pending',
        });
        const baseImgRes = {
          ok: true,
          queued: true,
          transport: 'sticker_outbox',
          jobId: job.id,
          actionId: job.id,
          fileName: imgFileName,
          bytes: st.size,
        };
        if (waitMs > 0) {
          return new Promise((resolve) => {
            const timer = setTimeout(() => resolve(baseImgRes), waitMs);
            timer.unref?.();
            job.waiters.push((outcome) => {
              clearTimeout(timer);
              resolve({ ...baseImgRes, ok: outcome.ok !== false, status: outcome.status });
            });
          });
        }
        return baseImgRes;
      }
    }

    const outDir = resolveEffectiveFileOutboxDir();
    const safeName = baseName.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 120) || 'file.bin';
    const subDir = path.join(outDir, `${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`);
    fs.mkdirSync(subDir, { recursive: true, mode: 0o700 });
    const stagedPath = path.join(subDir, safeName);
    fs.copyFileSync(resolvedSrc, stagedPath);

    const id = `wxact_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const item = {
      id,
      kind: 'send_file',
      path: stagedPath,
      fileName: safeName,
      bytes: st.size,
      chat: rec.name || rec.wxid,
      chatUsername: rec.wxid || rec.key,
      sessionKey: rec.sessionKey,
      createdAt: Date.now(),
      claimedAt: 0,
      cleanupOnFinish: true,
      stagedFilePath: stagedPath,
      stagedSubDir: subDir,
      waiters: [],
    };
    bridgeActionQueue.set(id, item);

    const baseFileRes = {
      ok: true,
      queued: true,
      transport: 'bridge_send_file',
      actionId: id,
      fileName: safeName,
      bytes: st.size,
    };
    if (waitMs > 0) {
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(baseFileRes), waitMs);
        timer.unref?.();
        item.waiters.push((outcome) => {
          clearTimeout(timer);
          resolve({ ...baseFileRes, ok: outcome.ok !== false, ...(outcome.error ? { error: outcome.error } : {}) });
        });
      });
    }
    return baseFileRes;
  }

  function decodeOneBotImageFileRef(fileRef = '') {
    const raw = String(fileRef || '').trim();
    if (!raw) throw new Error('图片引用为空');
    if (raw.startsWith('base64://')) {
      return Buffer.from(raw.slice('base64://'.length).replace(/\s+/g, ''), 'base64');
    }
    if (raw.startsWith('data:image/')) {
      const idx = raw.indexOf(',');
      if (idx > 0) return Buffer.from(raw.slice(idx + 1).replace(/\s+/g, ''), 'base64');
    }
    if (/^file:\/\//i.test(raw)) {
      const localPath = fileURLToPath(raw);
      return fs.readFileSync(localPath);
    }
    throw new Error('不支持的图片引用格式');
  }

  /**
   * 暴露虚拟 OneBot v11 传输接口，使哈基米全部二代工具与主动关怀/提醒无缝投递到微信 4.x 桥。
   * Bug 3a 修复：get_group_member_list 仅返回该群真实活跃发言者（recentMessages + groupMembersByGroupId），
   * 严禁混入 idStore.listFriends() 的私聊微信好友，防止跨群隐私泄露。
   */
  const virtualOneBotTransport = {
    peerId: 'whale-wechat-4x',
    isLoopbackPeer: true,
    _connectionEpoch: 1,
    _httpEpoch: 1,
    get isConnected() {
      return isOnline() || Boolean(readWhaleConfig().enabled && idStore.counts().total > 0);
    },
    async setInputStatus() {
      return null;
    },
    async call(action, params = {}) {
      const cleanAct = String(action || '').replace(/^\/+/, '').trim();
      if (cleanAct === 'get_login_info') {
        return {
          user_id: runtimeState.account || 'whale_4x',
          nickname: getCfg()?.wechat?.selfName || '微信 4.x',
        };
      }
      if (cleanAct === 'get_status') {
        return { online: isOnline(), good: isOnline() };
      }
      if (cleanAct === 'get_version_info') {
        return { app_name: 'hakimi-whale-4x-gateway', app_version: '2.0.0', protocol_version: 'v11' };
      }
      if (cleanAct === 'get_friend_list') {
        return idStore.listFriends();
      }
      if (cleanAct === 'get_group_list') {
        return idStore.listGroups();
      }
      if (cleanAct === 'get_group_member_list') {
        const gid = Number(params?.group_id);
        const membersMap = new Map();
        const st = typeof getSocialV2State === 'function' ? getSocialV2State(`wechat:group:${gid}`) : null;
        for (const m of (Array.isArray(st?.recentMessages) ? st.recentMessages : [])) {
          if (!m || m.isSelf || !m.userId) continue;
          const uidStr = String(m.userId);
          if (!membersMap.has(uidStr)) {
            membersMap.set(uidStr, {
              group_id: gid,
              user_id: Number(uidStr) || uidStr,
              nickname: String(m.sender || uidStr),
              card: String(m.sender || uidStr),
              role: 'member',
            });
          }
        }
        const observed = groupMembersByGroupId.get(gid);
        if (observed) {
          for (const [uidStr, info] of observed.entries()) {
            if (!membersMap.has(uidStr)) {
              membersMap.set(uidStr, {
                group_id: gid,
                user_id: info.user_id,
                nickname: info.nickname,
                card: info.card || info.nickname,
                role: 'member',
              });
            }
          }
        }
        return [...membersMap.values()];
      }
      if (cleanAct === 'get_group_member_info') {
        const gid = Number(params?.group_id);
        const uid = Number(params?.user_id);
        const uidStr = String(params?.user_id ?? '').trim();
        const observed = groupMembersByGroupId.get(gid)?.get(uidStr);
        if (observed) {
          return {
            group_id: gid,
            user_id: observed.user_id,
            nickname: observed.nickname,
            card: observed.card || observed.nickname,
            role: 'member',
          };
        }
        const st = typeof getSocialV2State === 'function' ? getSocialV2State(`wechat:group:${gid}`) : null;
        const msgHit = Array.isArray(st?.recentMessages)
          ? st.recentMessages.findLast((m) => m && !m.isSelf && String(m.userId) === uidStr)
          : null;
        if (msgHit) {
          return {
            group_id: gid,
            user_id: uid || uidStr,
            nickname: String(msgHit.sender || uidStr),
            card: String(msgHit.sender || uidStr),
            role: 'member',
          };
        }
        const rec = idStore.getByNumericId(uid);
        if (!rec || rec.is_group) return null;
        return {
          group_id: gid,
          user_id: uid,
          nickname: rec.name || rec.wxid,
          card: rec.remark || rec.name || rec.wxid,
          role: 'member',
        };
      }
      if (cleanAct === 'group_poke' || cleanAct === 'send_poke' || cleanAct === 'friend_poke') {
        const gid = Number(params?.group_id);
        const uid = Number(params?.user_id);
        const targetRec = Number.isSafeInteger(gid) && gid > 0
          ? idStore.getByNumericId(gid)
          : idStore.getByNumericId(uid);
        if (!targetRec) {
          throw new Error('未找到对应的微信 4.x 会话映射，无法发送拍一拍');
        }
        await enqueuePatAction({ target: targetRec, waitMs: 0 });
        return { ok: true };
      }
      if (cleanAct === 'send_private_msg' || cleanAct === 'send_group_msg') {
        const isGroup = cleanAct === 'send_group_msg';
        const numId = Number(isGroup ? params?.group_id : params?.user_id);
        const rec = idStore.getByNumericId(numId);
        if (!rec) {
          throw new Error(`未找到微信 4.x ${isGroup ? '群' : '好友'}映射 ID=${numId}`);
        }
        const segs = normalizeMessage(params?.message);
        const segList = typeof segs === 'string' ? [{ type: 'text', data: { text: segs } }] : (Array.isArray(segs) ? segs : []);
        const textChunks = [];
        let atName = '';
        for (const seg of segList) {
          if (!seg || typeof seg !== 'object') continue;
          if (seg.type === 'text') {
            const t = String(seg.data?.text ?? '');
            if (t) textChunks.push(t);
          } else if (seg.type === 'at' && isGroup) {
            const atUid = String(seg.data?.qq ?? '').trim();
            if (atUid && atUid !== 'all') {
              const memberRec = /^\d+$/.test(atUid) ? idStore.getByNumericId(Number(atUid)) : null;
              atName = memberRec?.name || atUid;
            }
          } else if (seg.type === 'image') {
            const imgBuf = decodeOneBotImageFileRef(seg.data?.file);
            enqueueStickerOrImageBuffer({
              target: rec,
              buffer: imgBuf,
              hintId: seg.data?.sub_type === 1 ? 'sticker' : 'image',
              initialStatus: 'pending',
            });
          } else if (seg.type === 'poke') {
            await enqueuePatAction({ target: rec, waitMs: 0 });
          }
        }
        const joinedText = textChunks.join('').trim();
        if (joinedText) {
          enqueueAsyncTextMessage({
            target: rec,
            text: joinedText,
            atName,
          });
        }
        syntheticMsgSeq += 1;
        return { message_id: syntheticMsgSeq };
      }
      throw new Error(`微信 4.x Webhook 兼容通道暂不支持 OneBot 动作: ${cleanAct}`);
    },
    raw(action, params = {}, options = {}) {
      return this.call(action, params, options);
    },
    async request(action, params = {}, options = {}) {
      const data = await this.call(action, params, options);
      return { status: 'ok', retcode: 0, data, wording: '' };
    },
    async requestViaHttp(action, params = {}, options = {}) {
      return this.request(action, params, options);
    },
    sendPrivateMessage(userId, message, options = {}) {
      return this.call('send_private_msg', { user_id: Number(userId) || userId, message }, options);
    },
    sendGroupMessage(groupId, message, options = {}) {
      return this.call('send_group_msg', { group_id: Number(groupId) || groupId, message }, options);
    },
    getFriendList(options) {
      return this.call('get_friend_list', {}, options);
    },
    getGroupList(options) {
      return this.call('get_group_list', {}, options);
    },
    getGroupMemberList(groupId, options) {
      return this.call('get_group_member_list', { group_id: groupId }, options);
    },
    getGroupMemberInfo(groupId, userId, options) {
      return this.call('get_group_member_info', { group_id: groupId, user_id: userId }, options);
    },
    getLoginInfo(options) {
      return this.call('get_login_info', {}, options);
    },
    getStatus(options) {
      return this.call('get_status', {}, options);
    },
  };

  function collectDueRemindersAndAsyncTexts() {
    pruneExpiredOutboxItems();
    const now = Date.now();
    const items = [];

    for (const item of textOutboxQueue.values()) {
      if (item.claimedAt > 0 && now - item.claimedAt < 45_000) continue;
      item.claimedAt = now;
      items.push({
        id: item.id,
        wxid: item.wxid,
        name: item.name,
        text: item.text,
        chatType: item.chatType,
        ...(item.atName ? { atName: item.atName } : {}),
      });
      if (items.length >= 6) break;
    }

    let nextDueAt = 0;
    if (reminderStore && typeof reminderStore.list === 'function') {
      try {
        const wxReminders = reminderStore.list('').filter(
          (r) => r && r.enabled && String(r.key || '').startsWith('wechat:'),
        );
        for (const r of wxReminders) {
          const dueTs = Number(r.nextDueAt) || 0;
          if (dueTs > 0 && (nextDueAt === 0 || dueTs < nextDueAt)) {
            nextDueAt = dueTs;
          }
        }
        if (!getDshReady() && items.length < 6 && typeof reminderStore.claimDue === 'function') {
          const claimed = reminderStore.claimDue(now);
          for (const rem of claimed) {
            if (!String(rem?.key || '').startsWith('wechat:')) {
              reminderStore.releaseDue?.(rem._claim);
              continue;
            }
            const rec = idStore.getBySessionKey(rem.key);
            if (!rec) {
              reminderStore.releaseDue?.(rem._claim);
              continue;
            }
            const wrapId = `wxrem_${rem.id}`;
            textOutboxQueue.set(wrapId, {
              id: wrapId,
              wxid: rec.wxid || rec.key,
              name: rec.name || rec.wxid,
              text: `定时提醒：${rem.message}`,
              chatType: rec.is_group ? 'group' : 'private',
              atName: '',
              sessionKey: rec.sessionKey,
              createdAt: now,
              claimedAt: now,
              reminderClaim: rem._claim,
            });
            items.push({
              id: wrapId,
              wxid: rec.wxid || rec.key,
              name: rec.name || rec.wxid,
              text: `定时提醒：${rem.message}`,
              chatType: rec.is_group ? 'group' : 'private',
            });
          }
        }
      } catch {}
    }

    return { items, nextDueAt };
  }

  function findOutboxMatchedRecord(needleSet) {
    const matchIter = (iter, getFields) => {
      for (const item of iter) {
        const fields = getFields(item).map((s) => String(s || '').trim().toLowerCase()).filter(Boolean);
        if (fields.some((f) => needleSet.has(f)) && item?.sessionKey) {
          return idStore.getBySessionKey(item.sessionKey);
        }
      }
      return null;
    };
    return matchIter(textOutboxQueue.values(), (it) => [it.wxid, it.name])
      || matchIter(stickerJobs.values(), (it) => [it.chatUsername, it.chat])
      || matchIter(careOutboxQueue.values(), (it) => [it.wxid, it.name])
      || matchIter(bridgeActionQueue.values(), (it) => [it.chatUsername, it.chat]);
  }

  async function handleOutboxHttpRoutes(req, urlObj, pathname, wCfg, { readBody, sendJson, isLoopback = false }) {
    const isReadOnlyPoll = req.method === 'GET' && (
      pathname === '/api/care/due'
      || pathname === '/api/care'
      || pathname === '/api/stickers/gate'
      || pathname === '/api/stickers/pending'
      || pathname === '/api/reminders/due'
      || pathname === '/api/wechat/whale/bridge-actions/due'
    );
    const auxAuth = verifyAuth(req, urlObj, {
      allowRecentLoopbackSession: isReadOnlyPoll,
      isLoopback,
    });
    if (!auxAuth.ok) {
      sendJson({ ok: false, error: auxAuth.error }, auxAuth.status || 401);
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/stickers/pending') {
      pruneExpiredOutboxItems();
      const pendingList = [];
      for (const job of stickerJobs.values()) {
        if (job.status === 'pending') pendingList.push(toPublicStickerJob(job));
      }
      sendJson({ ok: true, generation: stickerGeneration, items: pendingList }, 200);
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/stickers/claim') {
      pruneExpiredOutboxItems();
      const body = await readBody().catch(() => ({}));
      const id = String(body?.id ?? '').trim();
      const job = id ? stickerJobs.get(id) : null;
      if (!job || (job.status !== 'pending' && job.status !== 'sending')) {
        sendJson({ ok: false, error: 'sticker_job_not_found' }, 404);
        return true;
      }
      job.status = 'sending';
      job.claimedAt = Date.now();
      sendJson({ ok: true, item: toPublicStickerJob(job) }, 200);
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/stickers/gate') {
      pruneExpiredOutboxItems();
      const wantId = String(urlObj?.searchParams?.get('id') ?? '').trim();
      const jobs = [];
      if (wantId) {
        const job = stickerJobs.get(wantId);
        if (job) jobs.push({ id: job.id, status: job.status, generation: job.generation });
      } else {
        for (const job of stickerJobs.values()) {
          if (job.status === 'pending' || job.status === 'sending') {
            jobs.push({ id: job.id, status: job.status, generation: job.generation });
          }
        }
      }
      sendJson({ ok: true, enabled: wCfg.enabled !== false, generation: stickerGeneration, jobs }, 200);
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/stickers/ack') {
      const body = await readBody().catch(() => ({}));
      const id = String(body?.id ?? '').trim();
      const statusStr = String(body?.status || 'confirmed').trim();
      const errorStr = String(body?.error || '').trim().slice(0, 180);
      const job = id ? stickerJobs.get(id) : null;
      if (job) {
        job.status = statusStr;
        job.error = errorStr;
        const succeeded = statusStr === 'confirmed' || statusStr === 'unconfirmed';
        if (succeeded) runtimeState.totalStickersSent += 1;
        job.waiters?.forEach((w) => w({ ok: succeeded, status: statusStr, error: errorStr }));
        job.waiters = [];
        if (job.cleanupOnFinish && statusStr !== 'unconfirmed') {
          unlinkQuietly(job.stagedFilePath);
        } else if (job.cleanupOnFinish) {
          const p = job.stagedFilePath;
          setTimeout(() => unlinkQuietly(p), 30_000).unref?.();
        }
        stickerJobs.delete(id);
      }
      sendJson({ ok: true, id, status: statusStr }, 200);
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/stickers/cancel') {
      const body = await readBody().catch(() => ({}));
      const id = String(body?.id ?? '').trim();
      const chatUsername = String(body?.chatUsername ?? '').trim();
      const job = id ? stickerJobs.get(id) : null;
      if (job) {
        job.status = 'cancelled';
        job.waiters?.forEach((w) => w({ ok: false, status: 'cancelled' }));
        job.waiters = [];
        if (job.cleanupOnFinish) unlinkQuietly(job.stagedFilePath);
        stickerJobs.delete(id);
      }
      sendJson({
        ok: true,
        item: {
          id,
          generation: job?.generation || stickerGeneration,
          chatUsername: job?.chatUsername || chatUsername,
          status: 'cancelled',
        },
      }, 200);
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/reminders/due') {
      const due = collectDueRemindersAndAsyncTexts();
      sendJson({ ok: true, items: due.items, nextDueAt: due.nextDueAt }, 200);
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/reminders/ack') {
      const body = await readBody().catch(() => ({}));
      const id = String(body?.id ?? '').trim();
      const ok = body?.ok !== false;
      const item = id ? textOutboxQueue.get(id) : null;
      if (item) {
        if (ok) {
          if (item.reminderClaim && reminderStore?.ackDue) {
            try { reminderStore.ackDue(item.reminderClaim, Date.now()); } catch {}
          }
          textOutboxQueue.delete(id);
        } else if (item.reminderClaim && reminderStore?.releaseDue) {
          try { reminderStore.releaseDue(item.reminderClaim); } catch {}
          textOutboxQueue.delete(id);
        } else if ((item.retryCount || 0) < 1) {
          item.retryCount = (item.retryCount || 0) + 1;
          item.claimedAt = 0;
        } else {
          log(`[whale-wechat] 异步文字出站发送失败 (${item.sessionKey}): ${String(body?.error || 'unknown').slice(0, 120)}`);
          textOutboxQueue.delete(id);
        }
      }
      sendJson({ ok: true }, 200);
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/care/due') {
      pruneExpiredOutboxItems();
      const first = careOutboxQueue.values().next().value || null;
      if (!first) {
        sendJson({ ok: true, due: false, reason: 'no_pending_care' }, 200);
        return true;
      }
      sendJson({
        ok: true,
        due: true,
        target: { wxid: first.wxid, name: first.name, isGroup: first.isGroup },
      }, 200);
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/care') {
      pruneExpiredOutboxItems();
      const chatWxid = String(urlObj?.searchParams?.get('chat') ?? '').trim();
      let matched = null;
      for (const item of careOutboxQueue.values()) {
        if (!chatWxid || item.wxid === chatWxid || item.name === chatWxid) {
          matched = item;
          break;
        }
      }
      sendJson({ ok: true, id: matched?.id || '', text: matched?.text || '' }, 200);
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/care/sent') {
      const body = await readBody().catch(() => ({}));
      const id = String(body?.id ?? '').trim();
      const chat = String(body?.chat ?? '').trim();
      const text = String(body?.text ?? '').trim();
      if (id && careOutboxQueue.has(id)) {
        careOutboxQueue.delete(id);
      } else if (chat) {
        for (const [k, item] of careOutboxQueue.entries()) {
          if (item.wxid === chat || item.name === chat) {
            careOutboxQueue.delete(k);
            break;
          }
        }
      }
      if (chat && text) {
        const rec = idStore.findByWxid(chat);
        if (rec) {
          recordConversationHistory({
            sessionKey: rec.sessionKey,
            isGroup: rec.is_group,
            groupNumId: rec.is_group ? rec.id : 0,
            senderNumId: 'self',
            senderName: getCfg()?.wechat?.selfName || '我',
            text,
            isOwner: false,
            isDirectToBot: false,
            isSelf: true,
          });
        }
      }
      sendJson({ ok: true }, 200);
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/pat/ack') {
      const body = await readBody().catch(() => ({}));
      recentPatAcks.push({
        ts: Date.now(),
        chatId: String(body?.chatId || '').slice(0, 80),
        patId: String(body?.patId || '').slice(0, 64),
        ok: body?.ok !== false,
        reason: String(body?.reason || '').slice(0, 120),
      });
      if (recentPatAcks.length > 50) recentPatAcks.splice(0, recentPatAcks.length - 50);
      sendJson({ ok: true }, 200);
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/wechat/whale/bridge-actions/due') {
      pruneExpiredOutboxItems();
      const now = Date.now();
      const items = [];
      for (const act of bridgeActionQueue.values()) {
        if (act.claimedAt > 0 && now - act.claimedAt < 45_000) continue;
        act.claimedAt = now;
        items.push({
          id: act.id,
          kind: act.kind,
          ...(act.path ? { path: act.path, fileName: act.fileName } : {}),
          ...(act.patId ? { patId: act.patId } : {}),
          chat: act.chat,
          chatUsername: act.chatUsername,
        });
        if (items.length >= 4) break;
      }
      sendJson({ ok: true, items }, 200);
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/wechat/whale/bridge-actions/ack') {
      const body = await readBody().catch(() => ({}));
      const id = String(body?.id ?? '').trim();
      const ok = body?.ok !== false;
      const errStr = String(body?.error || '').trim().slice(0, 180);
      const act = id ? bridgeActionQueue.get(id) : null;
      if (act) {
        if (ok) {
          if (act.kind === 'send_file') runtimeState.totalFilesSent += 1;
          if (act.kind === 'pat') runtimeState.totalPatsSent += 1;
        }
        act.waiters?.forEach((w) => w({ ok, error: errStr }));
        act.waiters = [];
        if (act.cleanupOnFinish) {
          unlinkQuietly(act.stagedFilePath);
          if (act.stagedSubDir) {
            try { fs.rmdirSync(act.stagedSubDir); } catch {}
          }
        }
        bridgeActionQueue.delete(id);
      }
      sendJson({ ok: true }, 200);
      return true;
    }

    return false;
  }

  return {
    stickerJobs,
    textOutboxQueue,
    careOutboxQueue,
    bridgeActionQueue,
    noteObservedGroupMember,
    unlinkQuietly,
    toPublicStickerJob,
    enqueueStickerOrImageBuffer,
    enqueueAsyncTextMessage,
    enqueueProactiveCare,
    enqueuePatAction,
    enqueueFileSend,
    findOutboxMatchedRecord,
    handleOutboxHttpRoutes,
    virtualOneBotTransport,
  };
}
