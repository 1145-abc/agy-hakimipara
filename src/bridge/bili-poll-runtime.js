import fs from 'node:fs';
import path from 'node:path';
import { normalizeBiliConfig } from '../bili-client.js';
import { loadStickerStore, findSticker } from '../sticker-lib.js';
import { sanitizeUntrustedText } from '../qq-model-view.js';

export function createBiliPollRuntime({
  STICKER_FILE,
  USER_STICKERS_DIR,
  BUILTIN_STICKERS_DIR,
  getCfg,
  biliRuntime,
  biliClient,
  getStickerEntries,
  mergeLocalStickersIntoLibrary,
  getVisibleStickerEntries,
  triggerBiliRoamShare,
  dispatchBiliWakePrompt,
  appendActivity,
  log,
}) {
  function recordBiliCommentTarget(sessionKey, target) {
    const key = String(sessionKey || '').trim();
    if (!key || !target) return;
    const now = Date.now();
    const prev = (biliRuntime.commentTargets.get(key) || []).filter((t) => now - t.createdAt < 2 * 3600_000);
    const entry = {
      bvid: String(target.bvid || '').trim(),
      oid: String(target.oid || '').trim(),
      type: Number(target.type || 1) || 1,
      root: String(target.root || '').trim(),
      parent: String(target.parent || '').trim(),
      allowTopLevel: Boolean(target.allowTopLevel),
      createdAt: now,
    };
    const next = [...prev, entry].slice(-20);
    biliRuntime.commentTargets.set(key, next);
  }

  function getAllowedBiliMids() {
    const c = normalizeBiliConfig(getCfg().bilibili);
    return [...new Set([c.ownerMid, ...c.allowMids].filter(Boolean))];
  }

  function resolveBiliStickerFilePath(stickerId) {
    const id = String(stickerId || '').trim();
    if (!id) return '';
    const stickerEntries = getStickerEntries();
    const baseEntries = Array.isArray(stickerEntries) && stickerEntries.length > 0
      ? stickerEntries
      : loadStickerStore(STICKER_FILE);
    const merged = mergeLocalStickersIntoLibrary(baseEntries);
    const found = findSticker(getVisibleStickerEntries(merged, ''), id);
    if (!found) return '';
    if (found.filePath && fs.existsSync(found.filePath)) {
      return found.filePath;
    }
    const url = String(found.url || '').trim();
    if (url.startsWith('local://')) {
      const rel = url.slice('local://'.length).replace(/^\/+/, '');
      if (!rel || rel.includes('\0')) return '';
      const candidateRoots = [...new Set([USER_STICKERS_DIR, BUILTIN_STICKERS_DIR].map((d) => path.resolve(d)))];
      for (const rootDir of candidateRoots) {
        const cand = path.resolve(rootDir, rel);
        if (!cand.startsWith(rootDir + path.sep)) return '';
        try {
          if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
            return cand;
          }
        } catch {}
      }
    }
    return '';
  }

  async function runBiliPollTickImpl() {
    if (biliRuntime.busy) return;
    const bCfg = normalizeBiliConfig(getCfg().bilibili);
    if (!bCfg.enabled && !bCfg.roamEnabled) {
      biliRuntime.running = false;
      return;
    }
    biliRuntime.busy = true;
    biliRuntime.running = true;
    try {
      const { dms, mentions } = bCfg.enabled
        ? await biliClient.pollNewEvents(bCfg)
        : { dms: [], mentions: [] };
      biliRuntime.lastPollAt = new Date().toISOString();
      biliRuntime.lastError = '';

      const roamCheckIntervalMs = (bCfg.roamDailyMax === 0 || bCfg.roamDailyMax > 6)
        ? 5 * 60_000
        : 15 * 60_000;
      if (bCfg.roamEnabled && Date.now() - biliRuntime.lastRoamCheckAt >= roamCheckIntervalMs) {
        biliRuntime.lastRoamCheckAt = Date.now();
        void triggerBiliRoamShare(bCfg, { force: false });
      }

      if (dms.length > 0) {
        const byMid = new Map();
        for (const dm of dms) {
          const list = byMid.get(dm.talkerMid) || [];
          list.push(dm);
          byMid.set(dm.talkerMid, list);
        }
        for (const [mid, list] of byMid.entries()) {
          const isOwner = Boolean(bCfg.ownerMid && mid === bCfg.ownerMid);
          const speakerLabel = isOwner ? `${bCfg.ownerName || '主人'} (UID:${mid})` : `B站白名单好友 (UID:${mid})`;
          const msgLines = list.map((m) => `[${m.timeText || '刚刚'}] ${speakerLabel}：${sanitizeUntrustedText(m.text)}${m.imageUrl ? ` (图片: ${m.imageUrl})` : ''}`).join('\n');
          log(`[bili] 收到来自 UID:${mid} 的 ${list.length} 条新 B 站私信，正在唤醒哈基米响应`);
          appendActivity(`B站私信 收到 UID:${mid} (${list.length} 条)：${list[list.length - 1].text.slice(0, 60)}`);

          const prompt = [
            '【B站私信新消息通知】',
            `发送方：${speakerLabel}`,
            msgLines,
            '说明：这是来自 Bilibili 私信的真实消息（非 QQ 群聊）。' +
              (bCfg.allowSendDm
                ? `请结合你的人格设定自然回应，直接调用工具 \`bili_send_dm\`（参数 \`toMid="${mid}"\`，可选附带 \`stickerId\` 发送表情包）将回复发回对方 B 站私信；如果对方发了 BV 视频号或分享卡片，你可以先调 \`bili_read_video\` 读懂视频内容与热评再聊！你的纯文本输出不会自动发出，务必通过 \`bili_send_dm\` 发送。`
                : '当前控制台已关闭私信发送开关，请仅阅读理解，不要尝试发送。'),
          ].join('\n\n');
          await dispatchBiliWakePrompt(`bili-dm:${mid}`, prompt);
        }
      }

      if (mentions.length > 0) {
        for (const item of mentions) {
          const isOwner = Boolean(bCfg.ownerMid && item.mid === bCfg.ownerMid);
          const who = `${sanitizeUntrustedText(item.uname || '用户')}${isOwner ? `（${bCfg.ownerName || '主人'}）` : ''} (UID:${item.mid})`;
          log(`[bili] 收到 B 站收件箱(${item.kind}) 来自 ${item.mid}: ${item.content.slice(0, 50)}`);
          appendActivity(`B站通知(${item.kind}) UID:${item.mid}：${item.content.slice(0, 60)}`);

          const prompt = [
            `【B站评论区 ${item.kind === 'at' ? '@提及' : '回复'} 通知】`,
            `来自：${who}`,
            `关联稿件/标题：${sanitizeUntrustedText(item.targetTitle || item.bvid || item.oid)}`,
            `内容：${sanitizeUntrustedText(item.content)}`,
            `定位参数：bvid="${item.bvid}" oid="${item.oid}" type=${item.businessId || 1} root="${item.root || item.parent}" parent="${item.parent}"`,
            bCfg.allowPublicComment
              ? '说明：控制台已开启公开评论回复权限。若值得回应，可先调用 `bili_read_video` 了解视频背景，再调用 `bili_reply_comment` 回复该楼层；若无需回复可直接结束回合。'
              : (bCfg.allowSendDm && isOwner
                  ? `说明：控制台当前未开启公开评论写入，但发送者是主人，你可以通过 \`bili_send_dm(toMid="${item.mid}")\` 私信回应主人。`
                  : '说明：控制台当前关闭了公开评论回复权限，请只读了解，无需调用写操作。'),
          ].join('\n');
          const inboxKey = `bili-inbox:${item.mid}`;
          recordBiliCommentTarget(inboxKey, {
            bvid: item.bvid,
            oid: item.oid,
            type: item.businessId || 1,
            root: item.root || item.parent,
            parent: item.parent,
            allowTopLevel: false,
          });
          await dispatchBiliWakePrompt(inboxKey, prompt);
        }
      }
    } catch (err) {
      biliRuntime.lastError = String(err?.message ?? err);
      log('[bili] 后台轮询异常:', biliRuntime.lastError);
    } finally {
      biliRuntime.busy = false;
    }
  }

  function scheduleBiliWatch(runTickFn = runBiliPollTickImpl) {
    if (biliRuntime.timer) {
      clearInterval(biliRuntime.timer);
      biliRuntime.timer = null;
    }
    const bCfg = normalizeBiliConfig(getCfg().bilibili);
    if (!bCfg.enabled && !bCfg.roamEnabled) {
      biliRuntime.running = false;
      return;
    }
    biliRuntime.running = true;
    const intervalMs = Math.max(10_000, bCfg.pollIntervalSec * 1000);
    void runTickFn();
    biliRuntime.timer = setInterval(() => {
      void runTickFn();
    }, intervalMs);
    biliRuntime.timer.unref?.();
  }

  return {
    recordBiliCommentTarget,
    getAllowedBiliMids,
    resolveBiliStickerFilePath,
    runBiliPollTickImpl,
    scheduleBiliWatch,
  };
}
