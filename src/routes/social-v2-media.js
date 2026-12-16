import { createWaitAndInspectRoutes } from './social-v2-wait-and-inspect.js';
/**
 * 二代社交贴图/语音/长等待/工具日志/记忆/转发/媒体拉取与统一发送 HTTP 路由模块 (src/routes/social-v2-media.js)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateImageWithCodex } from '../codex-imagegen.js';
import { getBeijingParts } from '../agy-daily-schedule.js';
import { generateImageViaComfyUi, generateImageViaOpenAiCompat } from '../ref-image-lib.js';
import { formatForwardResponse } from '../forward.js';
import { getImageDimensions, mimeFromBuffer, mimeFromUrl } from '../bridge/media-pipeline.js';
import { truncateText } from '../md-to-plain.js';
import { extractVideoStoryboardGrid, prepareNativeAudioFile, prepareNativeVideoFile } from '../native-media.js';
import { SENSITIVE_RE } from '../sensitive.js';
import { sanitizeCanonicalFactKey } from '../semantic-backend.js';
import { evaluateReplyGuard, extractAndStripHakimiScoreBlocks, resolveTurnComposerOwnerContext } from '../v2-hybrid-speedup.js';
import {
  buildSlangContext,
  createSlangEntry,
  mergeEvidence,
  normalizeSlangScope,
  SLANG_STATUS,
} from '../slang-learner.js';
import { evaluateStickerTurnGate, filterStickerEntries, formatStickerList, stickerForScope } from '../sticker-lib.js';
import {
  DEFAULT_TTS_CONFIG,
  DOUBAO_TTS_VOICES,
  EDGE_TTS_VOICES,
  GOOGLECLOUD_TTS_VOICES,
  maskTtsConfig,
  normalizeTtsConfig,
  synthesizeSpeech,
} from '../tts-engine.js';
import {
  describeAudio,
  inspectAudio,
  listAudioFiles,
  parseTargetKey,
  resolveAudioProcessing,
} from '../send-voice-lib.js';
import { looksLikeUnfinished } from '../v2-wait.js';
import {
  parsePlatformKey,
  isGroupSessionKey,
  validateRouteSessionTarget,
} from '../platform-key.js';

const PRE_SEND_IMAGE_ERR_RE = /(?:找不到|不存在|缺失|损坏|为空|目录之外|禁止访问|未配置|未设置|未选中|未启用|无法读取|空图|不支持|格式|不能为空|下载.*失败|网络图片.*失败|Codex.*失败|未生成|unsafe|invalid|unsupported|ENOTFOUND|ECONNREFUSED)/i;
const AMBIGUOUS_SEND_ERR_RE = /(?:超时|timeout|timed?\s*out|ETIMEDOUT|AbortError|ONEBOT_RECONFIGURED|ONEBOT_RESET|ONEBOT_CLOSED|WebSocket 已断开|已断开|socket|ECONNRESET|EPIPE)/i;

function shouldRollbackImageQuota(err, { qqSendStarted = false } = {}) {
  // 还在下载、校验或生成素材（尚未实际进入 QQ 发送调用）时发生的任何失败/超时都必须释放本次预占。
  if (!qqSendStarted) return true;
  if (!err || typeof err !== 'object') return false;
  if (err._notSentOverWs === true) return true;
  const code = String(err.code || '').trim();
  if (code === 'ONEBOT_RECONFIGURED' || code === 'ONEBOT_RESET' || code === 'ONEBOT_CLOSED' || code === 'ETIMEDOUT' || code === 'ABORT_ERR') {
    return false;
  }
  const msg = String(err.message ?? err ?? '');
  if (AMBIGUOUS_SEND_ERR_RE.test(msg)) return false;
  return PRE_SEND_IMAGE_ERR_RE.test(msg);
}

function reserveGroupImageQuotaSync(ctx, kind, id, key, hasAt = false) {
  if (kind !== 'group') return { allowed: true, committed: false, reservation: null };
  if (hasAt) {
    const preAt = ctx.botPermissions.evaluate({ action: 'atMention', actorRole: 'autonomous', groupId: String(id), sessionKey: key, atCount: 1, commit: false });
    if (!preAt.allowed) return { allowed: false, reason: preAt.reason, committed: false, reservation: null };
  }
  const pImg = ctx.botPermissions.evaluate({ action: 'sendImage', actorRole: 'autonomous', groupId: String(id), sessionKey: key, commit: true });
  if (!pImg.allowed) return { allowed: false, reason: pImg.reason, committed: false, reservation: null };
  if (hasAt) {
    ctx.botPermissions.evaluate({ action: 'atMention', actorRole: 'autonomous', groupId: String(id), sessionKey: key, atCount: 1, commit: true });
  }
  return { allowed: true, committed: true, reservation: pImg.reservation || null };
}

/**
 * 创建二代贴图、语音、长等待、工具日志、记忆、转发与媒体发送路由处理器。
 * @param {object} ctx - 共享桥接上下文
 */
export function createSocialV2MediaRoutes(ctx) {
  const handleWaitAndInspectRoutes = createWaitAndInspectRoutes(ctx);
  let lastForcedAgentStickerSync = 0; // AI 强制刷新表情库的最小间隔保护

  return async function handleSocialV2MediaRoutes(req, res, url, { readBody, sendJson, closedAgentMedia = false }) {
    // ── 表情包体系（reserved2） ──────────────────────────────────────
    if (req.method === 'GET' && url.pathname === '/api/socialV2/sticker-image') {
      if (!ctx.stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return true; }
      const key = String(url.searchParams.get('key') ?? '').trim();
      const stickerId = String(url.searchParams.get('stickerId') ?? '').trim();
      if (!key || !stickerId) { sendJson({ ok: false, error: 'key 和 stickerId 不能为空' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('getStickerImage')) { sendJson({ ok: false, error: '工具未启用：qq_get_sticker_image' }, 403); return true; }
      try {
        const entry = stickerForScope(await ctx.getStickerImageData(stickerId, key), key);
        if (!entry) {
          sendJson({ ok: false, error: `找不到表情 ${stickerId}` }, 404);
          return true;
        }
        const fetched = await ctx.readStickerImageBuffer(entry);
        const dims = getImageDimensions(fetched.buffer);
        if (dims && dims.width * dims.height > ctx.MAX_MEDIA_PIXELS) {
          sendJson({ ok: false, error: `表情图片像素超限（${dims.width}x${dims.height}），已拒绝` }, 400);
          return true;
        }
        const mimeType = mimeFromBuffer(fetched.buffer) || mimeFromUrl(entry.url);
        const prep = await ctx.toModelMedia(fetched.buffer, mimeType, `收藏表情 ${entry.id}`);
        if (!prep.ok) {
          sendJson({ ok: false, error: `表情图片无法提供给模型：${prep.error}` }, 413);
          return true;
        }
        sendJson({
          ok: true,
          key,
          sticker: {
            id: entry.id,
            desc: entry.desc || '',
            localNote: entry.localNote || '',
            tags: entry.tags || [],
            url: entry.url,
            md5: entry.md5
          },
          image: { mimeType: prep.mimeType, data: prep.buffer.toString('base64') },
          ...(prep.note ? { note: prep.note } : {})
        });
      } catch (error) {
        sendJson({ ok: false, error: `获取表情图片失败：${error?.message ?? error}` }, 500);
      }
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/socialV2/self-image') {
      const key = String(url.searchParams.get('key') ?? '').trim();
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('getSelfImage')) { sendJson({ ok: false, error: '工具未启用：qq_get_self_image' }, 403); return true; }
      const selfPath = ctx.resolveSelfAvatarPath();
      try {
        if (!fs.existsSync(selfPath)) { sendJson({ ok: false, error: '未找到猫猫形象图片 assets/cat-avatar.png' }, 404); return true; }
        const buf = fs.readFileSync(selfPath);
        const mimeType = mimeFromBuffer(buf) || 'image/png';
        sendJson({ ok: true, key, image: { mimeType, data: buf.toString('base64') } });
      } catch (error) {
        sendJson({ ok: false, error: `读取 AI 形象图片失败：${error?.message ?? error}` }, 500);
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/send-self-image') {
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('sendSelfImage')) { sendJson({ ok: false, error: '工具未启用：qq_send_self_image' }, 403); return true; }
      if (ctx.currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return true; }
      if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: 'reserved2 模式发送必须携带 agent token' }, 403); return true; }
      const target = validateRouteSessionTarget(key, body.platform ?? body.channel, ctx);
      if (!target.ok) { sendJson({ ok: false, error: target.error }, target.status); return true; }
      const { kind, id, platform } = target;
      const canonicalKey = target.key || key;
      if (!ctx.modeAllowed(canonicalKey, kind, id, ctx.cfg, ctx.currentMode, platform)) {
        sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
        return true;
      }
      if (ctx.shouldBlockSilentReply(canonicalKey)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403); return true; }
      const imgReserve = reserveGroupImageQuotaSync(ctx, kind, id, canonicalKey, false);
      if (!imgReserve.allowed) { sendJson({ ok: false, error: imgReserve.reason }, 403); return true; }
      const qqSendStarted = true;
      try {
        const result = await ctx.sendSelfImageV2(key);
        sendJson({ ok: true, key, messageId: result.messageId });
      } catch (error) {
        if (imgReserve.committed && shouldRollbackImageQuota(error, { qqSendStarted })) {
          ctx.botPermissions.releaseImageQuota?.({ groupId: String(id), sessionKey: key, reservation: imgReserve.reservation });
        }
        sendJson({ ok: false, error: `发送形象图片失败：${error?.message ?? error}` }, 500);
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/send-generated-image') {
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      const imagePath = String(body.imagePath ?? '').trim();
      if (!key || !imagePath) { sendJson({ ok: false, error: 'key 和 imagePath 不能为空' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('sendGeneratedImage')) { sendJson({ ok: false, error: '工具未启用：qq_send_generated_image' }, 403); return true; }
      if (ctx.currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return true; }
      if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: 'reserved2 模式发送必须携带 agent token' }, 403); return true; }
      const target = validateRouteSessionTarget(key, body.platform ?? body.channel, ctx);
      if (!target.ok) { sendJson({ ok: false, error: target.error }, target.status); return true; }
      const { kind, id, platform } = target;
      const canonicalKey = target.key || key;
      if (!ctx.modeAllowed(canonicalKey, kind, id, ctx.cfg, ctx.currentMode, platform)) {
        sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
        return true;
      }
      if (ctx.shouldBlockSilentReply(canonicalKey)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403); return true; }
      const hasGenAt = body.atUserId !== undefined && body.atUserId !== null && String(body.atUserId).trim() !== '';
      const genReserve = reserveGroupImageQuotaSync(ctx, kind, id, canonicalKey, hasGenAt);
      if (!genReserve.allowed) { sendJson({ ok: false, error: genReserve.reason }, 403); return true; }
      const qqSendStarted = true;
      try {
        const result = await ctx.sendGeneratedImageV2(key, imagePath, {
          replyToMessageId: body.replyToMessageId,
          atUserId: body.atUserId
        });
        ctx.log(`[generated-image] 已发送生成图片 ${key}: ${path.basename(imagePath)}`);
        ctx.appendActivity(`${key} [reserved2] 发送 AI 生成图片`);
        sendJson({ ok: true, key, messageId: result.messageId });
      } catch (error) {
        if (genReserve.committed && shouldRollbackImageQuota(error, { qqSendStarted })) {
          ctx.botPermissions.releaseImageQuota?.({ groupId: String(id), sessionKey: key, reservation: genReserve.reservation });
        }
        sendJson({ ok: false, error: `发送生成图片失败：${error?.message ?? error}` }, 500);
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/send-web-image') {
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      const imageUrl = String(body.imageUrl ?? body.url ?? '').trim();
      const fallbackUrl = String(body.fallbackUrl ?? '').trim();
      const caption = typeof body.caption === 'string' ? body.caption.trim() : '';
      if (!key || !imageUrl) { sendJson({ ok: false, error: 'key 和 imageUrl 不能为空' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('sendWebImage')) { sendJson({ ok: false, error: '工具未启用：qq_send_web_image' }, 403); return true; }
      if (ctx.currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return true; }
      if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: 'reserved2 模式发送必须携带 agent token' }, 403); return true; }
      const target = validateRouteSessionTarget(key, body.platform ?? body.channel, ctx);
      if (!target.ok) { sendJson({ ok: false, error: target.error }, target.status); return true; }
      const { kind, id, platform } = target;
      const canonicalKey = target.key || key;
      if (!ctx.modeAllowed(canonicalKey, kind, id, ctx.cfg, ctx.currentMode, platform)) {
        sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
        return true;
      }
      if (ctx.shouldBlockSilentReply(canonicalKey)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403); return true; }
      if (caption) {
        const capGuard = evaluateReplyGuard(caption, {
          shouldAudit: ctx.shouldAuditKey ? ctx.shouldAuditKey(canonicalKey) : true,
          hasKnownTokenFragment: ctx.hasKnownTokenFragment,
        });
        if (!capGuard.allowed || SENSITIVE_RE.test(caption)) {
          sendJson({ ok: false, error: `安全审计拦截：配文包含疑似敏感凭据或违规内容（${capGuard.reason || 'sensitive_pattern'}），已拒绝发送` }, 403);
          return true;
        }
      }
      const st = ctx.getSocialV2State(canonicalKey);
      const hasWebAt = body.atUserId !== undefined && body.atUserId !== null && String(body.atUserId).trim() !== '';
      const webReserve = reserveGroupImageQuotaSync(ctx, kind, id, canonicalKey, hasWebAt);
      if (!webReserve.allowed) { sendJson({ ok: false, error: webReserve.reason }, 403); return true; }
      let actualReplyToMessageId = null;
      let qqSendStarted = false;
      try {
        if (body.replyToMessageId !== undefined && body.replyToMessageId !== null && String(body.replyToMessageId).trim() !== '') {
          const resolved = await ctx.resolveReplyTargetV2(st, kind, id, String(body.replyToMessageId).trim());
          if (!resolved) {
            if (webReserve.committed) {
              ctx.botPermissions.releaseImageQuota?.({ groupId: String(id), sessionKey: key, reservation: webReserve.reservation });
            }
            sendJson({ ok: false, error: `找不到要引用的消息 ${body.replyToMessageId}` }, 400);
            return true;
          }
          actualReplyToMessageId = resolved.messageId;
        }
        qqSendStarted = true;
        const result = await ctx.sendWebImageV2(key, {
          imageUrl,
          fallbackUrl,
          replyToMessageId: actualReplyToMessageId,
          atUserId: body.atUserId,
          caption,
        });
        const now = Date.now();
        const recentText = caption ? `[图片] ${caption.slice(0, 160)}` : '[网络图片]';
        st.recentMessages.push({
          ...(result.messageId != null ? { messageId: String(result.messageId) } : {}),
          sender: '我',
          text: recentText,
          plain: recentText,
          quoteTargetIsSelf: false,
          isOwner: false,
          ownerLabel: '',
          isSelf: true,
          media: [],
          hasMedia: false,
          forwardIds: [],
          hasForward: false,
          time: now,
        });
        const rLim = Number(ctx.cfg.socialV2?.context?.recentLimit) || 100;
        if (st.recentMessages.length > rLim) st.recentMessages.splice(0, st.recentMessages.length - rLim);
        st.lastAiReplyAt = now;
        st.lastActionAt = now;
        st.wakeConfig.noActionCount = 0;
        st.preSleepWaitSatisfiedAt = 0;
        st.preSleepWaitObservedAt = 0;
        st.preSleepWaitAccumMs = 0;

        let autoMarkedRead = false;
        let markedCount = 0;
        if (body.throughSeq !== undefined && body.throughSeq !== null) {
          try {
            const reqSeq = ctx.requestedReadThroughSeqV2(st, body, true);
            markedCount = ctx.acknowledgeMessagesV2(st, reqSeq);
            const canAutoFinish = !(ctx.isSleepingConfigV2(st.wakeConfig) && ctx.preSleepWaitBlockedV2(st, key));
            if (canAutoFinish) {
              if (!st.wakeConfig.infinite && !st.wakeConfig.sleepUntil) st.wakeConfig.infinite = true;
              ctx.ensureWakeableV2(st, { key });
              st.wakeConfig.confirmedAt = Date.now();
              st.wakeConfig.confirmedBy = 'send_web_image_through_seq';
              ctx.cancelReplyCheckV2(key);
              ctx.markReadCalledKeys.add(key);
              autoMarkedRead = true;
            }
          } catch {}
        }
        ctx.saveSocialV2State();
        ctx.log(`[web-image] 已发送网络图片 ${key}: ${result.usedUrl.slice(0, 90)}${result.usedFallback ? ' (fallback)' : ''}`);
        ctx.appendActivity(`${key} [reserved2] 发送网络图片${caption ? '：' + caption.slice(0, 40) : ''}`);
        sendJson({
          ok: true,
          key,
          messageId: result.messageId,
          usedFallback: result.usedFallback,
          bytes: result.bytes,
          ...(autoMarkedRead ? {
            markedRead: true,
            markedCount,
            unreadCount: st.unread.length,
            turnCompleted: true,
            nextAction: '图片已发出且已读收尾已一步完成，无需再调用 qq_mark_read，请立即结束回复。',
          } : {}),
        });
      } catch (error) {
        if (webReserve.committed && shouldRollbackImageQuota(error, { qqSendStarted })) {
          ctx.botPermissions.releaseImageQuota?.({ groupId: String(id), sessionKey: key, reservation: webReserve.reservation });
        }
        sendJson({ ok: false, error: `发送网络图片失败：${error?.message ?? error}` }, 400);
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/codex-generate-image') {
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      const promptText = String(body.prompt ?? '').trim();
      if (!key || !promptText) { sendJson({ ok: false, error: 'key 和 prompt 不能为空' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('sendGeneratedImage')) { sendJson({ ok: false, error: '工具未启用：生图发送已关闭' }, 403); return true; }
      if (ctx.currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return true; }
      if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: 'reserved2 模式发送必须携带 agent token' }, 403); return true; }
      const target = validateRouteSessionTarget(key, body.platform ?? body.channel, ctx);
      if (!target.ok) { sendJson({ ok: false, error: target.error }, target.status); return true; }
      const { kind, id, platform } = target;
      const canonicalKey = target.key || key;
      if (!ctx.modeAllowed(canonicalKey, kind, id, ctx.cfg, ctx.currentMode, platform)) {
        sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
        return true;
      }
      if (ctx.shouldBlockSilentReply(canonicalKey)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403); return true; }
      const hasCodexAt = body.atUserId !== undefined && body.atUserId !== null && String(body.atUserId).trim() !== '';
      const codexReserve = reserveGroupImageQuotaSync(ctx, kind, id, canonicalKey, hasCodexAt);
      if (!codexReserve.allowed) { sendJson({ ok: false, error: codexReserve.reason }, 403); return true; }

      let outFile = '';
      let qqSendStarted = false;
      try {
        const refIds = Array.isArray(body.referenceMessageIds)
          ? body.referenceMessageIds.map((x) => String(x ?? '').trim()).filter(Boolean).slice(0, 3)
          : [];
        const refBuffers = [];
        for (const refId of refIds) {
          const mediaItems = ctx.findMessageMedia(key, refId);
          if (mediaItems.length > 0) {
            const fetchedList = await ctx.fetchMediaData(mediaItems.slice(0, 2));
            for (const img of fetchedList) {
              if (img?.data) {
                refBuffers.push({
                  buffer: Buffer.from(img.data, 'base64'),
                  mimeType: img.mimeType || 'image/jpeg',
                });
              }
              if (refBuffers.length >= 3) break;
            }
          }
          if (refBuffers.length >= 3) break;
        }

        const studioCfg = ctx.refImageStore?.getStudioConfig?.({ maskSecret: false });
        const appliedRefImages = [];
        if (refBuffers.length < 3 && body.disableAutoRef !== true && ctx.refImageStore) {
          const stForRef = typeof ctx.getSocialV2State === 'function' ? ctx.getSocialV2State(canonicalKey) : null;
          const recentUserTexts = Array.isArray(stForRef?.recentMessages)
            ? stForRef.recentMessages
                .filter((m) => m && !m.isSelf)
                .slice(-3)
                .map((m) => String(m.plain || m.text || '').trim())
                .filter(Boolean)
            : [];
          const baseText = [promptText, ...recentUserTexts].filter(Boolean).join('\n');
          const roleName = typeof ctx.resolveSessionRole === 'function' ? String(ctx.resolveSessionRole(canonicalKey) || '').trim() : '';
          const selfDisp = typeof ctx.getSelfDisplayName === 'function' ? String(ctx.getSelfDisplayName() || '').trim() : '';
          const selfNames = [roleName, selfDisp].filter((s) => s.length >= 2);
          const lowerBase = baseText.toLowerCase();
          const wantSelfRef = selfNames.some((n) => lowerBase.includes(n.toLowerCase()))
            || /画(?:一?[张幅个下点]*(?:你自己|自己|你|本人|自画像|头像)|你|自己|本人|自画像)|(?:把|给)(?:你自己|自己|你|本人)画|你(?:自己|本人|的)?(?:自拍|照片|写真|穿搭|衣服|样子|形象|立绘|头像)|自拍|自设|本人|自画像|看看你|(?:拍|发|来|整)一?[张幅个](?:照|照片|自拍|写真)|穿搭|衣服|此刻|现在|在哪|日常|照片|cat|猫猫|哈基米|基米/i.test(baseText);
          const needScheduleLink = ctx.agyDailySchedule && wantSelfRef;
          const linkText = needScheduleLink ? String(ctx.agyDailySchedule.getActiveStudioLinkText() || '') : '';
          const matchText = [baseText, linkText].filter(Boolean).join('\n');
          const explicitTagIds = Array.isArray(body.referenceTagIds)
            ? body.referenceTagIds.map((x) => String(x ?? '').trim()).filter(Boolean)
            : [];

          let pinnedSelfId = '';
          if (wantSelfRef && studioCfg?.autoSelfRefInImages !== false && refBuffers.length < 3) {
            const selfEntry = typeof ctx.refImageStore.getSelfEntry === 'function' ? ctx.refImageStore.getSelfEntry() : null;
            if (selfEntry?.id) {
              try {
                const selfData = ctx.refImageStore.readFileBuffer(selfEntry.id);
                refBuffers.push({
                  buffer: selfData.buffer,
                  mimeType: selfData.mimeType || 'image/png',
                  label: selfEntry.name,
                  note: selfEntry.note || '本人主设参考图，人物外貌特征请严格以此图为准',
                });
                pinnedSelfId = selfEntry.id;
                appliedRefImages.push({
                  id: selfEntry.id,
                  name: selfEntry.name,
                  isSelf: true,
                  matchedTags: ['⭐本人主设'],
                });
              } catch (selfErr) {
                ctx.log(`[codex-imagegen] 读取本人主设图 ${selfEntry.id} 失败: ${selfErr?.message ?? selfErr}`);
              }
            } else if (typeof ctx.resolveSelfAvatarPath === 'function') {
              const fallbackAvatar = String(ctx.resolveSelfAvatarPath() || '').trim();
              if (fallbackAvatar && fs.existsSync(fallbackAvatar)) {
                try {
                  const avatarBuf = fs.readFileSync(fallbackAvatar);
                  if (avatarBuf.length > 0 && avatarBuf.length <= 8 * 1024 * 1024) {
                    refBuffers.push({
                      buffer: avatarBuf,
                      mimeType: mimeFromBuffer(avatarBuf) || 'image/png',
                      label: '默认猫猫本人主设',
                      note: '未上传自定义主设图时默认沿用内置形象，人物外貌特征请严格以此图为准',
                    });
                    appliedRefImages.push({
                      id: '__builtin_self_avatar__',
                      name: '默认猫猫本人主设',
                      isSelf: true,
                      matchedTags: ['⭐本人默认主设'],
                    });
                  }
                } catch {}
              }
            }
          }

          const matchedRefs = ctx.refImageStore.matchByText(matchText, {
            maxCount: Math.max(0, 3 - refBuffers.length + (pinnedSelfId ? 1 : 0)),
            explicitIds: explicitTagIds,
          });
          for (const m of matchedRefs) {
            if (refBuffers.length >= 3) break;
            if (pinnedSelfId && m.id === pinnedSelfId) continue;
            try {
              const fileData = ctx.refImageStore.readFileBuffer(m.id);
              refBuffers.push({
                buffer: fileData.buffer,
                mimeType: fileData.mimeType || 'image/png',
                label: m.name,
                note: m.note,
              });
              appliedRefImages.push({
                id: m.id,
                name: m.name,
                matchedTags: Array.isArray(m.matchedTags) ? m.matchedTags : [],
              });
            } catch (refErr) {
              ctx.log(`[codex-imagegen] 跳过无效本地参考图 ${m.id}: ${refErr?.message ?? refErr}`);
            }
          }
        }
        const useComfyUiStudio = studioCfg?.provider === 'comfyui' && Boolean(studioCfg.comfyuiBaseUrl);
        const useOpenAiStudio = studioCfg?.provider === 'openai-compat' && Boolean(studioCfg.apiBaseUrl && studioCfg.apiKey);
        const genRes = useComfyUiStudio
          ? await generateImageViaComfyUi({
              baseUrl: studioCfg.comfyuiBaseUrl,
              checkpoint: studioCfg.comfyuiCheckpoint || '',
              negativePrompt: studioCfg.comfyuiNegativePrompt,
              steps: studioCfg.comfyuiSteps,
              cfg: studioCfg.comfyuiCfg,
              workflowJson: studioCfg.comfyuiWorkflowJson || '',
              prompt: promptText,
              referenceImages: refBuffers,
              shape: String(body.shape || '1:1 square').trim(),
              outputDir: path.join(ctx.ROOT, 'cat-workspace', 'codex-out'),
              timeoutMs: 180_000,
            })
          : (useOpenAiStudio
            ? await generateImageViaOpenAiCompat({
                baseUrl: studioCfg.apiBaseUrl,
                authToken: studioCfg.apiKey,
                model: studioCfg.model || 'gpt-image-1',
                prompt: promptText,
                referenceImages: refBuffers,
                shape: String(body.shape || '1:1 square').trim(),
                outputDir: path.join(ctx.ROOT, 'cat-workspace', 'codex-out'),
                timeoutMs: 90_000,
              })
            : await generateImageWithCodex({
                prompt: promptText,
                referenceImages: refBuffers,
                shape: String(body.shape || '1:1 square').trim(),
                transparent: Boolean(body.transparent),
                outputDir: path.join(ctx.ROOT, 'cat-workspace', 'codex-out'),
                timeoutMs: 160_000,
              }));
        outFile = genRes.outputPath;

        qqSendStarted = true;
        const sendRes = await ctx.sendGeneratedImageV2(key, outFile, {
          replyToMessageId: body.replyToMessageId,
          atUserId: body.atUserId,
        });
        const engineLabel = useComfyUiStudio ? '本地 ComfyUI' : (useOpenAiStudio ? 'OpenAI 兼容接口' : 'Codex');
        ctx.log(`[codex-imagegen] 已通过 ${engineLabel} 生成并发送图片 ${key} (${Math.round(genRes.elapsedMs / 1000)}s, ${Math.round(genRes.bytes / 1024)}KB${appliedRefImages.length ? `, 自动命中参考图=${appliedRefImages.map((x) => x.name).join('/')}` : ''})`);
        ctx.appendActivity(`${key} [reserved2] 发送 ${engineLabel} 生成图片`);
        sendJson({
          ok: true,
          key,
          messageId: sendRes.messageId,
          elapsedMs: genRes.elapsedMs,
          referenceCount: refBuffers.length,
          matchedRefImages: appliedRefImages,
        });
      } catch (error) {
        if (codexReserve.committed && shouldRollbackImageQuota(error, { qqSendStarted })) {
          ctx.botPermissions.releaseImageQuota?.({ groupId: String(id), sessionKey: key, reservation: codexReserve.reservation });
        }
        ctx.log(`[codex-imagegen] 失败 ${key}:`, error?.message ?? error);
        sendJson({ ok: false, error: `Codex 生图发送失败：${error?.message ?? error}` }, 500, { safeError: true });
      } finally {
        if (outFile) {
          try { fs.unlinkSync(outFile); } catch {}
        }
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/sticker-note') {
      if (!ctx.stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return true; }
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      const stickerId = String(body.stickerId ?? '').trim();
      if (!key || !stickerId) { sendJson({ ok: false, error: 'key 和 stickerId 不能为空' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('stickerNote')) { sendJson({ ok: false, error: '工具未启用：qq_sticker_note' }, 403); return true; }
      const note = body.note !== undefined && body.note !== null ? String(body.note).trim().slice(0, 200) : undefined;
      const tags = body.tags !== undefined && body.tags !== null ? (Array.isArray(body.tags) ? body.tags.map(String).map((s) => s.trim()).filter(Boolean).slice(0, 20) : []) : undefined;
      const usage = body.usage !== undefined && body.usage !== null ? String(body.usage).trim().slice(0, 200) : undefined;
      const entry = ctx.applyStickerNoteV2(stickerId, note, tags, usage, key);
      if (!entry) { sendJson({ ok: false, error: `找不到表情 ${stickerId} 或无权访问该表情` }, 404); return true; }
      ctx.log(`[sticker] 更新表情本地认知 ${key}: ${entry.id}`);
      sendJson({ ok: true, key, sticker: stickerForScope(entry, key) });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/sticker-remark') {
      if (!ctx.stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return true; }
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      const stickerId = String(body.stickerId ?? '').trim();
      if (!key || !stickerId) { sendJson({ ok: false, error: 'key 和 stickerId 不能为空' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('setStickerRemark')) { sendJson({ ok: false, error: '工具未启用：qq_set_sticker_remark' }, 403); return true; }
      try {
        const entry = await ctx.setStickerRemarkV2(stickerId, String(body.remark ?? ''), key);
        ctx.log(`[sticker] 修改 QQ 收藏表情备注 ${key}: ${entry.id} -> ${entry.desc}`);
        sendJson({ ok: true, key, sticker: stickerForScope(entry, key) });
      } catch (error) {
        sendJson({ ok: false, error: `修改备注失败：${error?.message ?? error}` }, error?.statusCode || 500);
      }
      return true;
    }
    // ── 语音发送（操作者通道：CLI / 控制台，凭 consoleToken） ──────────────
    //
    // 与 /api/send/* 的 agent 通道分开：操作者可能不在任何 QQ 会话里，
    // 所以不套「会话/模式」闸门，但白名单 + 语音限流 + 文件名审计一个都不少。
    if (req.method === 'POST' && (url.pathname === '/api/voice/send' || url.pathname === '/api/send/voice')) {
      const body = await readBody();
      const agentToken = String(req.headers['x-agent-token'] ?? '').trim();
      const isAgentCall = Boolean(agentToken) || req.headers['x-agent-call'] !== undefined;
      const voice = ctx.voiceCfg();
      // 严禁任何智能体调用（含仅带 x-agent-call 的无 token 调用）借用操作者语音发送通道读宿主机任意路径！
      if (isAgentCall) {
        sendJson({
          ok: false,
          error: 'AI 请改用 /api/socialV2/send-voice（带 key + token），禁止使用操作者语音发送通道'
        }, 403);
        return true;
      }
      const key = String(body.target ?? body.key ?? '').trim();
      const parsedTarget = parseTargetKey(key);
      if (!parsedTarget) { sendJson({ ok: false, error: 'target 格式应为 group:群号 或 private:QQ号' }, 400); return true; }
      if (!ctx.modeAllowed(key, parsedTarget.kind, Number(parsedTarget.id), ctx.cfg, ctx.currentMode)) {
        const a = ctx.cfg.allow ?? {};
        sendJson({
          ok: false,
          error: `目标 ${key} 不在白名单内（config.json allow.groups / allow.private：群 ${(a.groups ?? []).join(', ') || '空'}；私聊 ${(a.private ?? []).join(', ') || '空'}）`
        }, 403);
        return true;
      }
      let resolved;
      try {
        resolved = ctx.resolveVoicePathForOperator(body.file ?? body.path ?? '');
      } catch (error) {
        sendJson({ ok: false, error: error?.message ?? String(error) }, 400);
        return true;
      }
      // 音量参数先校验（写错了当场告诉你，不要等到发的时候才炸）
      try {
        resolveAudioProcessing({
          volume: body.volume ?? voice.defaultVolume,
          normalize: body.normalize === true,
          loudness: body.loudness ?? voice.loudness
        });
      } catch (error) {
        sendJson({ ok: false, error: error.message }, 400);
        return true;
      }
      const probe = await inspectAudio(resolved.path, { maxBytes: voice.maxBytes, maxSeconds: voice.maxSeconds });
      if (!probe.ok) { sendJson({ ok: false, error: probe.error }, 400); return true; }
      const preview = {
        key,
        file: resolved.path,
        via: resolved.via,
        bytes: probe.size,
        duration: probe.duration,
        codec: probe.codec,
        detail: describeAudio(probe),
        warnings: probe.warnings ?? [],
        limits: { maxSeconds: voice.maxSeconds, maxBytes: voice.maxBytes, maxPerMinute: voice.maxPerMinute, maxPerHour: voice.maxPerHour }
      };
      if (body.dryRun === true) { sendJson({ ok: true, dryRun: true, ...preview }); return true; }
      const now = Date.now();
      try {
        ctx.voiceBudgetCheck('operator:cli', voice);
        const sent = await ctx.sendVoiceV2(key, resolved.path, {
          guard: false,
          audit: true,
          audio: {
            volume: body.volume ?? voice.defaultVolume,
            normalize: body.normalize === true,
            loudness: body.loudness ?? voice.loudness
          }
        });
        ctx.voiceBudgetCommit('operator:cli', now);
        ctx.log(`[voice] (操作者) ${key} 已发送语音 ${path.basename(resolved.path)} (${sent.detail}${sent.audioMode === 'original' ? '' : '，' + sent.audioProcessing}, messageId=${sent.messageId ?? '?'})`);
        ctx.appendActivity(`${key} [voice] (操作者) 发送语音 ${path.basename(resolved.path)} (${sent.detail})`);
        // CLI 默认要落地校验（--verify 之外也能给出可信证据）；readback 仅在做"收到的语音"实验时用。
        const verification = body.verify === false ? null : await ctx.verifyVoiceMessageSent(sent.messageId);
        let readbackText = null;
        if (body.readback === true && sent.messageId) {
          try {
            const rb = await ctx.bot.call('fetch_ptt_text', { message_id: String(sent.messageId) }, { timeoutMs: 30000 });
            readbackText = rb?.text ?? '';
          } catch (error) {
            ctx.log(`[voice] 转写回读失败：${error?.message ?? error}`);
          }
        }
        sendJson({
          ok: true,
          ...preview,
          messageId: sent.messageId,
          verified: verification?.confirmed === true,
          readback: readbackText,
          audioProcessing: sent.audioProcessing,
          volume: sent.volume,
          loudness: sent.loudness
        });
      } catch (error) {
        if (error instanceof ctx.VoiceRateLimitError) {
          sendJson({ ok: false, error: error.message }, 429);
          return true;
        }
        sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
      }
      return true;
    }

    // ── 语音发送（AI 通道：reserved2 + agent token，只能发自己那个会话） ────
    if (req.method === 'POST' && url.pathname === '/api/socialV2/send-voice') {
      const body = await readBody();
      const token = String(body.token ?? req.headers['x-agent-token'] ?? '').trim();
      const key = String(body.key ?? body.target ?? '').trim();
      const voice = ctx.voiceCfg();
      if (!voice.enabled) { sendJson({ ok: false, error: '语音功能已关闭' }, 403); return true; }
      if (!key) { sendJson({ ok: false, error: 'key 不能为空（格式 group:群号 或 private:QQ号）' }, 400); return true; }
      if (ctx.currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return true; }
      if (!token) { sendJson({ ok: false, error: 'reserved2 模式发送必须携带 agent token' }, 403); return true; }
      if (!ctx.agentTokenOk(key, token)) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (!ctx.v2ToolEnabled('sendVoice')) { sendJson({ ok: false, error: '工具未启用：qq_send_voice' }, 403); return true; }
      if (!ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (ctx.shouldBlockSilentReply(key)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403); return true; }
      const target = validateRouteSessionTarget(key, body.platform ?? body.channel, ctx);
      if (!target.ok) { sendJson({ ok: false, error: target.error }, target.status); return true; }
      const { kind, id, platform } = target;
      if (platform === 'wechat') {
        sendJson({ ok: false, error: '微信通道暂不支持发送 QQ 语音条' }, 400);
        return true;
      }
      if (typeof ctx.modeAllowed === 'function' && !ctx.modeAllowed(key, kind, id, ctx.cfg, ctx.currentMode, platform)) {
        sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
        return true;
      }
      if (kind === 'group' && typeof ctx.botPermissions?.evaluate === 'function') {
        const pVoice = ctx.botPermissions.evaluate({
          action: 'sendVoice',
          actorRole: 'autonomous',
          groupId: String(id),
          sessionKey: key,
          commit: body.dryRun !== true,
        });
        if (!pVoice.allowed) {
          sendJson({ ok: false, error: pVoice.reason || '权限矩阵禁止发送语音' }, 403);
          return true;
        }
      }
      // 只要名字（解析）不要内容（预览）：dry-run 也必须经过与真发相同的解析与校验。
      let resolved;
      try {
        resolved = ctx.resolveVoicePathForV2(body.voice ?? body.file ?? '');
      } catch (error) {
        sendJson({ ok: false, error: error?.message ?? String(error) }, 400);
        return true;
      }
      try {
        ctx.voiceBudgetCheck(key, voice);
        if (body.dryRun === true) {
          const probe = await inspectAudio(resolved.path, { maxBytes: voice.maxBytes, maxSeconds: voice.maxSeconds });
          if (!probe.ok) { sendJson({ ok: false, error: probe.error }, 400); return true; }
          sendJson({ ok: true, dryRun: true, key, file: resolved.path, detail: describeAudio(probe) });
          return true;
        }
        const sent = await ctx.sendVoiceForV2(key, body.voice ?? body.file, {
          label: body.label ? String(body.label).slice(0, 100) : '',
          verify: body.verify,
          readback: body.readback === true,
          // AI 也可以调音量（默认走 config 的 defaultVolume）
          audio: (body.volume !== undefined || body.normalize === true || body.loudness !== undefined)
            ? { volume: body.volume, normalize: body.normalize === true, loudness: body.loudness }
            : null
        });
        sendJson({
          ok: true,
          key,
          messageId: sent.messageId,
          file: path.basename(sent.file),
          detail: sent.detail,
          audioProcessing: sent.audioProcessing,
          // verified=true 表示已用 get_msg 回读到这条消息的 record 段（"真的发出去了"的硬证据）
          verified: sent.verification?.confirmed === true,
          readback: sent.readback,
          warnings: sent.warnings
        });
      } catch (error) {
        // 额度只在真正发出后才记账（voiceBudgetCommit），所以失败路径无需回滚。
        if (error instanceof ctx.VoiceRateLimitError) {
          sendJson({ ok: false, error: error.message }, 429);
          return true;
        }
        sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
      }
      return true;
    }

    // ── TTS 语音合成配置、网页一键试听与 AI 发语音条接口 ──────────────────
    if (url.pathname === '/api/voice/tts/config') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该语音合成管理接口仅控制台管理员可用' }, 403);
        return true;
      }
      const normFn = typeof ctx.normalizeTtsConfig === 'function' ? ctx.normalizeTtsConfig : normalizeTtsConfig;
      const maskFn = typeof ctx.maskTtsConfig === 'function' ? ctx.maskTtsConfig : maskTtsConfig;
      if (req.method === 'GET') {
        const cur = normFn(ctx.cfg?.socialV2?.voice?.tts ?? {});
        sendJson({
          ok: true,
          config: maskFn(cur),
          voices: ctx.EDGE_TTS_VOICES || EDGE_TTS_VOICES,
          doubaoVoices: ctx.DOUBAO_TTS_VOICES || DOUBAO_TTS_VOICES,
          googlecloudVoices: ctx.GOOGLECLOUD_TTS_VOICES || GOOGLECLOUD_TTS_VOICES,
        });
        return true;
      }
      if (req.method === 'POST') {
        const body = await readBody();
        const incoming = (body && typeof body.config === 'object' && body.config) ? body.config : body;
        const prev = normFn(ctx.cfg?.socialV2?.voice?.tts ?? {});
        const nextTts = normFn(incoming, prev);
        const configFile = path.join(ctx.ROOT, 'config.json');
        const file = ctx.readConfigObject(configFile);
        file.socialV2 = file.socialV2 && typeof file.socialV2 === 'object' ? file.socialV2 : {};
        file.socialV2.voice = file.socialV2.voice && typeof file.socialV2.voice === 'object' ? file.socialV2.voice : {};
        file.socialV2.voice.tts = nextTts;
        ctx.atomicWriteJson(configFile, file);
        ctx.cfg.socialV2 = ctx.cfg.socialV2 && typeof ctx.cfg.socialV2 === 'object' ? ctx.cfg.socialV2 : {};
        ctx.cfg.socialV2.voice = ctx.cfg.socialV2.voice && typeof ctx.cfg.socialV2.voice === 'object' ? ctx.cfg.socialV2.voice : {};
        ctx.cfg.socialV2.voice.tts = nextTts;
        ctx.log?.(`控制台：已保存 TTS 语音配置 (enabled=${nextTts.enabled}, engine=${nextTts.engine}, voice=${nextTts.voice})`);
        sendJson({
          ok: true,
          config: maskFn(nextTts),
          voices: ctx.EDGE_TTS_VOICES || EDGE_TTS_VOICES,
          doubaoVoices: ctx.DOUBAO_TTS_VOICES || DOUBAO_TTS_VOICES,
          googlecloudVoices: ctx.GOOGLECLOUD_TTS_VOICES || GOOGLECLOUD_TTS_VOICES,
        });
        return true;
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/voice/tts/preview') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '试听接口仅控制台管理员可用' }, 403);
        return true;
      }
      const body = await readBody();
      const normFn = typeof ctx.normalizeTtsConfig === 'function' ? ctx.normalizeTtsConfig : normalizeTtsConfig;
      const synthFn = typeof ctx.synthesizeSpeech === 'function' ? ctx.synthesizeSpeech : synthesizeSpeech;
      const prev = normFn(ctx.cfg?.socialV2?.voice?.tts ?? {});
      const draft = (body && typeof body.config === 'object' && body.config) ? body.config : {};
      const merged = normFn({ ...draft, enabled: true }, prev);
      const previewText = String(body?.text || '主人好呀，这是一条测试语音，听起来自然吗？').trim();
      const previewRoleName = String(body?.roleName || '').trim().slice(0, 64);
      try {
        const cacheDir = path.join(ctx.STATE_DIR, 'voice-cache');
        const res = await synthFn({ text: previewText, config: merged, roleName: previewRoleName, cacheDir, log: ctx.log });
        const buf = fs.readFileSync(res.filePath);
        try { fs.unlinkSync(res.filePath); } catch {}
        sendJson({
          ok: true,
          mimeType: res.mimeType,
          audioBase64: buf.toString('base64'),
          bytes: res.bytes,
          engineUsed: res.engineUsed,
          roleName: res.roleName || '',
          hasRoleBinding: Boolean(res.hasRoleBinding),
          cleanText: res.cleanText,
        });
      } catch (error) {
        sendJson({ ok: false, error: `语音试听失败：${error?.message ?? error}` }, 400);
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/socialV2/speak') {
      const body = await readBody();
      const token = String(body.token ?? req.headers['x-agent-token'] ?? '').trim();
      const key = String(body.key ?? body.target ?? '').trim();
      const text = String(body.text ?? '').trim();
      const instructions = typeof body.instructions === 'string' ? body.instructions.trim().slice(0, 300) : '';
      const throughSeq = body.throughSeq ?? null;
      if (!key) { sendJson({ ok: false, error: 'key 不能为空（格式 group:群号 或 private:QQ号）' }, 400); return true; }
      if (!text) { sendJson({ ok: false, error: '语音内容 text 不能为空' }, 400); return true; }
      if (ctx.currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return true; }
      if (!token) { sendJson({ ok: false, error: 'reserved2 模式发送语音必须携带 agent token' }, 403); return true; }
      if (!ctx.agentTokenOk(key, token)) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (!ctx.v2ToolEnabled('sendVoice')) { sendJson({ ok: false, error: '工具未启用：qq_speak' }, 403); return true; }
      if (!ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (ctx.shouldBlockSilentReply(key)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403); return true; }
      const target = validateRouteSessionTarget(key, body.platform ?? body.channel, ctx);
      if (!target.ok) { sendJson({ ok: false, error: target.error }, target.status); return true; }
      if (target.platform === 'wechat') {
        sendJson({ ok: false, error: '微信通道暂不支持发送 QQ 语音条' }, 400);
        return true;
      }
      if (typeof ctx.modeAllowed === 'function' && !ctx.modeAllowed(key, target.kind, target.id, ctx.cfg, ctx.currentMode, target.platform)) {
        sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
        return true;
      }
      if (target.kind === 'group' && typeof ctx.botPermissions?.evaluate === 'function') {
        const pVoice = ctx.botPermissions.evaluate({
          action: 'sendVoice',
          actorRole: 'autonomous',
          groupId: String(target.id),
          sessionKey: key,
          commit: true,
        });
        if (!pVoice.allowed) {
          sendJson({ ok: false, error: pVoice.reason || '权限矩阵禁止发送语音' }, 403);
          return true;
        }
      }
      try {
        const res = await ctx.speakVoiceV2(key, text, { throughSeq, instructions });
        sendJson(res);
      } catch (error) {
        if (error instanceof ctx.VoiceRateLimitError) {
          sendJson({ ok: false, error: error.message }, 429);
          return true;
        }
        sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/socialV2/send-sticker') {
      if (!ctx.stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return true; }
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      const stickerId = String(body.stickerId ?? '').trim();
      const caption = String(body.message ?? body.caption ?? '').trim();
      const replyToMessageId = body.replyToMessageId;
      const atUserId = body.atUserId ?? null;
      if (!key || !stickerId) { sendJson({ ok: false, error: 'key 和 stickerId 不能为空' }, 400); return true; }
      // 仿真常识：表情消息只能是一张表情，不能在同一气泡里附带文字说明。
      if (caption) {
        sendJson({ ok: false, error: '表情消息不能附带文字；请先用 qq_send_message / qq_reply 把想说的话作为单独气泡发送，再单独 qq_send_sticker 发表情' }, 400);
        return true;
      }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('sendSticker')) { sendJson({ ok: false, error: '工具未启用：qq_send_sticker' }, 403); return true; }
      if (ctx.currentMode !== 'reserved2' && !closedAgentMedia) { sendJson({ ok: false, error: '该接口仅 reserved2 或管理员私聊模式可用' }, 403); return true; }
      if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: '发送表情必须携带 agent token' }, 403); return true; }
      const target = validateRouteSessionTarget(key, body.platform ?? body.channel, ctx);
      if (!target.ok) { sendJson({ ok: false, error: target.error }, target.status); return true; }
      const { kind, id, platform } = target;
      if (!ctx.modeAllowed(key, kind, id, ctx.cfg, ctx.currentMode, platform)) {
        sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
        return true;
      }
      if (kind === 'private' && atUserId) { sendJson({ ok: false, error: '私聊不需要 @' }, 400); return true; }
      if (ctx.shouldBlockSilentReply(key)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403); return true; }
      if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '' && !/^-?[1-9]\d*$/.test(String(replyToMessageId).trim())) {
        sendJson({ ok: false, error: 'replyToMessageId 必须是非零整数（消息 id 可能为负数）' }, 400);
        return true;
      }
      let quotedInfo = null;
      let actualReplyToMessageId = replyToMessageId;
      if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
        const stForReply = ctx.getSocialV2State(key);
        const resolved = await ctx.resolveReplyTargetV2(stForReply, kind, id, String(replyToMessageId).trim(), platform);
        if (!resolved) {
          sendJson({ ok: false, error: '无法解析被引用消息，请确认 message id 正确且属于当前会话（可用 qq_get_message_detail 查看）' }, 400);
          return true;
        }
        quotedInfo = resolved.info;
        actualReplyToMessageId = resolved.messageId;
      }
      if (kind === 'group' && atUserId !== undefined && atUserId !== null && String(atUserId).trim() !== '') {
        const pAt = ctx.botPermissions.evaluate({ action: 'atMention', actorRole: 'autonomous', groupId: String(id), sessionKey: key, atCount: 1, commit: true });
        if (!pAt.allowed) { sendJson({ ok: false, error: pAt.reason }, 403); return true; }
      }
      const sendCfg = ctx.cfg.socialV2?.send ?? {};
      const now = Date.now();
      try {
      const st = ctx.getSocialV2State(key);
        const stickerGate = evaluateStickerTurnGate(st, ctx.cfg.socialV2?.sticker?.sendProbability);
        if (!stickerGate.allowed) {
          ctx.log(`[sticker] 工具发送表情被概率门控略过 ${key}: ${stickerId} (prob=${Math.round(stickerGate.probability * 100)}%)`);
          sendJson({
            ok: true,
            key,
            sent: 0,
            failed: 0,
            skippedByProbability: true,
            probability: stickerGate.probability,
            nextAction: '本次表情未命中控制台设定的表情包发送概率，已由网关自动略过。请勿再次调用 qq_send_sticker 重试；若本轮尚未发送文字且需要回应对方，请改用 qq_send_message 发送文字回复，否则直接调用 qq_mark_read 结束本轮。',
          });
          return true;
        }
        const maxPerMinute = Number(sendCfg.maxSendPerMinute) || 0;
        const maxPerHour = Number(sendCfg.maxSendPerHour) || 0;
        const recentMinute = (st.sendTimes || []).filter((t) => now - t < 60000).length;
        const recentHour = (st.sendTimes || []).filter((t) => now - t < 3600000).length;
        if ((maxPerMinute > 0 && recentMinute + 1 > maxPerMinute) || (maxPerHour > 0 && recentHour + 1 > maxPerHour)) {
          sendJson({ ok: false, error: '发送频率超限，请稍后再试' }, 429);
          return true;
        }
        st.sendTimes.push(now);
        if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
        const sent = await ctx.sendStickerV2(key, stickerId, {
          replyToMessageId: actualReplyToMessageId,
          atUserId
        });
        // 记录到二代会话的 recentMessages，让 AI 知道自己发过这个表情
        const label = sent.entry?.desc || sent.entry?.localNote || '表情包';
        const text = `[表情包:${label}]`;
        st.recentMessages.push({
          messageId: sent.messageId ? String(sent.messageId) : null,
          sender: '我',
          text: truncateText(text, 200),
          plain: truncateText(text, 200),
          quoteTargetIsSelf: false,
          isOwner: false,
          ownerLabel: '',
          isSelf: true,
          media: [],
          hasMedia: false,
          forwardIds: [],
          hasForward: false,
          sticker: { id: sent.entry?.id || stickerId, desc: sent.entry?.desc || '', localNote: sent.entry?.localNote || '' },
          time: Date.now()
        });
        const recentLimit = Number(ctx.cfg.socialV2?.context?.recentLimit) || 100;
        if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
        st.lastAiReplyAt = now;
        st.lastActionAt = now;
        st.wakeConfig.noActionCount = 0;
        st.preSleepWaitSatisfiedAt = 0;
        st.preSleepWaitObservedAt = 0;
        st.preSleepWaitAccumMs = 0;
        ctx.saveSocialV2State();
        ctx.scheduleReplyCheckV2(key);
        ctx.log(`[sticker] 工具发送表情 ${key}: ${sent.entry?.id || stickerId}`);
        ctx.appendActivity(`${key} [sticker] 工具发送表情：${label}`);
        sendJson({ ok: true, key, sticker: sent.entry, sent: 1, failed: 0, quoted: quotedInfo });
      } catch (error) {
      const st = ctx.getSocialV2State(key);
        const idx = st.sendTimes.indexOf(now);
        if (idx >= 0) st.sendTimes.splice(idx, 1);
        if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
        ctx.saveSocialV2State();
        ctx.log(`[sticker] 工具发送表情失败 ${key}: ${error?.message ?? error}`);
        sendJson({ ok: false, error: `发送表情失败：${error?.message ?? error}` }, 500);
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/collect-sticker') {
      if (!ctx.stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return true; }
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      const messageRef = String(body.messageId ?? body.seq ?? '').trim();
      const imageUrl = String(body.imageUrl ?? '').trim();
      const fallbackUrl = String(body.fallbackUrl ?? '').trim();
      const imageIndex = Number.isFinite(Number(body.imageIndex)) ? Math.max(0, Math.round(Number(body.imageIndex))) : 0;
      const compress = body.compress === true;
      const maxEdge = Number(body.maxEdge) || 0;
      const tags = Array.isArray(body.tags) ? body.tags : [];
      const remark = String(body.remark ?? '').trim();
      if (!key || (!messageRef && !imageUrl)) {
        sendJson({ ok: false, error: 'key 不能为空，且必须提供 messageId/seq 或 imageUrl 之一' }, 400);
        return true;
      }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('collectSticker')) { sendJson({ ok: false, error: '工具未启用：qq_collect_sticker' }, 403); return true; }
      const target = validateRouteSessionTarget(key, body.platform ?? body.channel, ctx);
      if (!target.ok) { sendJson({ ok: false, error: target.error }, target.status); return true; }
      const st = ctx.getSocialV2State(key);
      const collectCfg = ctx.cfg.socialV2?.sticker?.collect ?? {};
      if (collectCfg.enabled === false) { sendJson({ ok: false, error: 'AI 收藏表情功能已关闭' }, 403); return true; }
      const now = Date.now();
      const maxPerMinute = Math.max(0, Number(collectCfg.maxPerMinute) || 0);
      const maxPerHour = Math.max(0, Number(collectCfg.maxPerHour) || 0);
      const recentMinute = (st.stickerCollectTimes || []).filter((t) => now - t < 60000).length;
      const recentHour = (st.stickerCollectTimes || []).filter((t) => now - t < 3600000).length;
      if ((maxPerMinute > 0 && recentMinute + 1 > maxPerMinute) || (maxPerHour > 0 && recentHour + 1 > maxPerHour)) {
        sendJson({ ok: false, error: '收藏表情太频繁了，请过一会儿再偷图' }, 429);
        return true;
      }
      // 先预占收藏次数，避免并发调用绕过限频；失败时回滚。
      st.stickerCollectTimes = st.stickerCollectTimes || [];
      st.stickerCollectTimes.push(now);
      if (st.stickerCollectTimes.length > 500) st.stickerCollectTimes = st.stickerCollectTimes.slice(-500);
      try {
        const result = await ctx.collectStickerV2(key, {
          messageId: messageRef,
          imageIndex,
          imageUrl,
          fallbackUrl,
          remark,
          tags,
          compress,
          maxEdge,
        });
        ctx.saveSocialV2State();
        ctx.log(`[sticker] AI 收藏表情 ${key}: ${result.emojiId} (${result.via || 'unknown'})${result.remark ? '（备注：' + result.remark + '）' : ''}${result.compressNote ? ' [' + result.compressNote + ']' : ''}`);
        ctx.appendActivity(`${key} [sticker] AI 收藏表情：${result.remark || result.emojiId}`);
        sendJson({
          ok: true,
          key,
          sticker: result.entry,
          emojiId: result.emojiId,
          remark: result.remark,
          compressed: Boolean(result.compressed),
          compressNote: result.compressNote || '',
          via: result.via || 'qq_official',
        });
      } catch (error) {
        const idx = st.stickerCollectTimes.indexOf(now);
        if (idx >= 0) st.stickerCollectTimes.splice(idx, 1);
        if (st.stickerCollectTimes.length > 500) st.stickerCollectTimes = st.stickerCollectTimes.slice(-500);
        ctx.saveSocialV2State();
        ctx.log(`[sticker] AI 收藏表情失败 ${key}: ${error?.message ?? error}`);
        sendJson({ ok: false, error: `收藏表情失败：${error?.message ?? error}` }, 500);
      }
      return true;
    }
    // 语音库列表。两条通道共用：
    //   - 带 agent token（AI 的 qq_list_voices）→ 必须带 key，校验会话白名单/工具开关；
    //   - 不带 agent token（控制台调试面板 / CLI）→ 只需控制台令牌，不需要 key。
    // 返回一律只有文件名/大小/时长，**不含绝对路径**（AI 侧防路径外泄，控制台侧由试发接口解析）。
    if (req.method === 'GET' && (url.pathname === '/api/socialV2/voices' || url.pathname === '/api/voice/list')) {
      const key = String(url.searchParams.get('key') ?? '').trim();
      const voice = ctx.voiceCfg();
      const agentCall = Boolean(req.headers['x-agent-token']);
      // 与发送接口同样的分层：voice.enabled 只关 AI 通道；操作者（控制台面板）仍可列语音库。
      if (agentCall && !voice.enabled) { sendJson({ ok: false, error: '语音功能已关闭' }, 403); return true; }
      if (agentCall && !key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (agentCall && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (agentCall && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (agentCall && !ctx.v2ToolEnabled('sendVoice')) { sendJson({ ok: false, error: '工具未启用：qq_send_voice' }, 403); return true; }
      const wantProbe = url.searchParams.get('probe') !== '0';
      try {
        const files = listAudioFiles(voice.dir);
        const items = [];
        for (const f of files.slice(0, 100)) {
          const entry = { name: path.relative(voice.dir, f).split(path.sep).join('/') };
          if (wantProbe) {
            const info = await inspectAudio(f, { maxBytes: voice.maxBytes, maxSeconds: voice.maxSeconds });
            entry.ok = info.ok;
            entry.bytes = info.size;
            entry.detail = info.ok ? describeAudio(info) : null;
            entry.seconds = info.duration ?? null;
            if (!info.ok) entry.error = info.error;
          }
          items.push(entry);
        }
        sendJson({
          ok: true,
          key: key || null,
          dir: agentCall ? undefined : voice.dir,
          count: items.length,
          voices: items,
          limits: { maxSeconds: voice.maxSeconds, maxBytes: voice.maxBytes, maxPerMinute: voice.maxPerMinute, maxPerHour: voice.maxPerHour },
          // ⚠️ 提示语里也不能出现绝对路径：AI 通道下同样要脱敏（dir 字段已经抑制了，
          // 但这里的模板字符串曾无条件插值 voice.dir —— 等于从旁边的字段又漏出去一次）。
          hint: items.length
            ? '用 qq_send_voice 传 name 即可把其中一个当语音发出去'
            : (agentCall ? '语音库为空：请让管理员先把音频放进语音库' : `语音库为空：把音频文件放进 ${voice.dir} 后重试`)
        });
      } catch (error) {
        sendJson({ ok: false, error: `读取语音库失败：${error?.message ?? error}` }, 500);
      }
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/socialV2/sticker-list') {
      if (!ctx.stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return true; }
      const key = String(url.searchParams.get('key') ?? '').trim();
      const query = String(url.searchParams.get('query') ?? '').trim();
      const pack = String(url.searchParams.get('pack') ?? '').trim();
      const isAgent = Boolean(req.headers['x-agent-token']);
      const compact = isAgent || url.searchParams.get('compact') === 'true' || url.searchParams.get('compact') === '1';
      const maxCount = Math.max(1, Number(ctx.cfg.socialV2?.sticker?.maxListCount) || 250);
      const rawCount = url.searchParams.get('count') ?? url.searchParams.get('limit');
      const count = compact
        ? Math.min(Math.min(maxCount, 40), Math.max(1, Number(rawCount) || (query ? 15 : 20)))
        : Math.min(500, Math.max(1, Math.min(Number(rawCount) || 30, maxCount)));
      // GET 上**不再支持** refresh：强制同步是有副作用的写操作（拉 OneBot 收藏表情并落盘），
      // 挂在 GET 上会绕开「非 GET 必须 application/json + 同源 Origin」的 CSRF 防护。
      // 需要强制同步时请用同一路径的 POST，或控制台的 POST /api/stickers/sync。
      const force = false;
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('listStickers')) { sendJson({ ok: false, error: '工具未启用：qq_list_stickers' }, 403); return true; }
      try {
        const synced = await ctx.syncStickerLibrary(force);
        const visible = typeof ctx.getVisibleStickerEntries === 'function'
          ? ctx.getVisibleStickerEntries(synced?.entries ?? ctx.stickerEntries, key)
          : filterStickerEntries(synced?.entries ?? ctx.stickerEntries, { includeBuiltin: ctx.cfg.socialV2?.sticker?.includeBuiltinStickers !== false, currentKey: key });
        const list = formatStickerList(visible, query, count, key, compact ? { pack, compact: true, maxChars: 6000 } : { pack });
        sendJson({ ok: true, key, ...list, syncedAt: synced?.syncedAt ?? ctx.stickerSyncedAt, fromCache: synced?.fromCache ?? false });
      } catch (error) {
        sendJson({ ok: false, error: `获取表情列表失败：${error?.message ?? error}` }, 500);
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/sticker-list') {
      if (!ctx.stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return true; }
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      const query = String(body.query ?? '').trim();
      const pack = String(body.pack ?? '').trim();
      const isAgent = Boolean(req.headers['x-agent-token']);
      const compact = isAgent || body.compact === true;
      const maxCount = Math.max(1, Number(ctx.cfg.socialV2?.sticker?.maxListCount) || 250);
      const rawCount = body.count ?? body.limit;
      const count = compact
        ? Math.min(Math.min(maxCount, 40), Math.max(1, Number(rawCount) || (query ? 15 : 20)))
        : Math.min(500, Math.max(1, Math.min(Number(rawCount) || 30, maxCount)));
      let force = body.refresh === true;
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('listStickers')) { sendJson({ ok: false, error: '工具未启用：qq_list_stickers' }, 403); return true; }
      // AI 强制刷新加最小间隔，避免反复调用 OneBot 表情接口造成限频/负载。
      if (req.headers['x-agent-token'] && force) {
        const now = Date.now();
        if (now - lastForcedAgentStickerSync < 10000) force = false;
        else lastForcedAgentStickerSync = now;
      }
      try {
        const synced = await ctx.syncStickerLibrary(force);
        const visible = typeof ctx.getVisibleStickerEntries === 'function'
          ? ctx.getVisibleStickerEntries(synced?.entries ?? ctx.stickerEntries, key)
          : filterStickerEntries(synced?.entries ?? ctx.stickerEntries, { includeBuiltin: ctx.cfg.socialV2?.sticker?.includeBuiltinStickers !== false, currentKey: key });
        const list = formatStickerList(visible, query, count, key, compact ? { pack, compact: true, maxChars: 6000 } : { pack });
        sendJson({ ok: true, key, ...list, syncedAt: synced?.syncedAt ?? ctx.stickerSyncedAt, fromCache: synced?.fromCache ?? false });
      } catch (error) {
        sendJson({ ok: false, error: `获取表情列表失败：${error?.message ?? error}` }, 500);
      }
      return true;
    }
    // ── AI 编曲工坊受控结构化乐谱提交路由（Issue #66） ──────────────────────
    if (req.method === 'POST' && url.pathname === '/api/socialV2/compose-music') {
      const body = await readBody();
      const key = String(body?.key ?? '').trim();
      if (!key) { sendJson({ ok: false, code: 'missing_key', error: 'key 不能为空' }, 400); return true; }
      const headerTok = req.headers['x-agent-token'] !== undefined ? String(req.headers['x-agent-token'] || '').trim() : '';
      const effectiveTok = headerTok || String(body?.token ?? '').trim();
      if (!effectiveTok) { sendJson({ ok: false, code: 'missing_token', error: 'reserved2 模式必须携带会话令牌 token' }, 403); return true; }
      if (!ctx.agentTokenOk(key, effectiveTok)) { sendJson({ ok: false, code: 'invalid_token', error: 'agent token 无效' }, 403); return true; }
      if (ctx.currentMode !== 'reserved2') { sendJson({ ok: false, code: 'wrong_mode', error: '该接口仅 reserved2 模式可用' }, 403); return true; }
      if (!ctx.v2SessionAllowed(key)) { sendJson({ ok: false, code: 'session_not_allowed', error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (!ctx.v2ToolEnabled('composeMusic')) { sendJson({ ok: false, code: 'tool_disabled', error: '工具未启用：qq_compose_music' }, 403); return true; }
      const target = validateRouteSessionTarget(key, body?.platform ?? body?.channel, ctx);
      if (!target.ok) { sendJson({ ok: false, code: 'invalid_target', error: target.error }, target.status); return true; }
      const { kind, id, platform } = target;
      const canonicalKey = target.key || key;
      if (!ctx.modeAllowed(canonicalKey, kind, id, ctx.cfg, ctx.currentMode, platform)) {
        sendJson({ ok: false, code: 'session_not_allowed', error: '目标不在当前模式允许范围内' }, 403);
        return true;
      }
      if (!ctx.extensionManager || typeof ctx.extensionManager.runAction !== 'function') {
        sendJson({ ok: false, code: 'extension_unavailable', error: '扩展管理器未初始化，无法调用 AI 编曲工坊' }, 503);
        return true;
      }

      const st = ctx.getSocialV2State(canonicalKey);
      const isOwnerPrivate = typeof ctx.isOwnerChatSessionKey === 'function'
        ? Boolean(ctx.isOwnerChatSessionKey(canonicalKey))
        : (kind === 'private' && String(ctx.cfg?.ownerQQ || '').trim() !== '' && String(id) === String(ctx.cfg.ownerQQ).trim());
      const liveTurnOwner = (st?.lastWakeOwnerCtx && (Date.now() - (Number(st.lastWakeOwnerCtx.at) || 0)) < 15 * 60_000)
        ? st.lastWakeOwnerCtx
        : resolveTurnComposerOwnerContext({ st, cfg: ctx.cfg, key: canonicalKey, isOwnerSession: isOwnerPrivate });

      const rawReplyText = typeof body?.replyText === 'string' ? extractAndStripHakimiScoreBlocks(body.replyText).cleanText.trim() : '';
      if (rawReplyText) {
        const guard = evaluateReplyGuard(rawReplyText, {
          shouldAudit: ctx.shouldAuditKey ? ctx.shouldAuditKey(canonicalKey) : true,
          hasKnownTokenFragment: ctx.hasKnownTokenFragment,
        });
        if (!guard.allowed || SENSITIVE_RE.test(rawReplyText)) {
          sendJson({ ok: false, code: 'reply_blocked', error: `安全审计拦截：附带回复包含疑似敏感内容（${guard.reason || 'sensitive_pattern'}）` }, 403);
          return true;
        }
      }

      const actRes = await ctx.extensionManager.runAction('fluidsynth-composer', 'composeScore', {
        score: body?.score,
        sessionKey: canonicalKey,
        isOwner: Boolean(liveTurnOwner?.isOwner),
        callerUserId: String(liveTurnOwner?.triggerUserId || ''),
        waitRender: body?.waitRender !== false,
      });

      if (!actRes?.ok) {
        const status = actRes?.status || 400;
        sendJson({
          ok: false,
          code: status === 404 ? 'composer_not_installed' : (status === 403 ? 'composer_disabled' : 'composer_action_error'),
          error: actRes?.error || '调用 AI 编曲工坊失败，请确认已在扩展市场安装并启用 fluidsynth-composer',
        }, status);
        return true;
      }

      const inner = actRes.result && typeof actRes.result === 'object' ? actRes.result : { ok: true, code: 'ok' };
      if (inner.ok === false) {
        const httpCode = inner.code === 'forbidden_not_owner' ? 403 : (inner.code === 'engine_not_ready' ? 503 : 400);
        sendJson({ ...inner, key: canonicalKey }, httpCode);
        return true;
      }

      let replySent = false;
      if (rawReplyText && !ctx.shouldBlockSilentReply?.(canonicalKey)) {
        const permOk = kind !== 'group' || !ctx.botPermissions
          ? true
          : Boolean(ctx.botPermissions.evaluate({ action: 'sendText', actorRole: 'autonomous', groupId: String(id), sessionKey: canonicalKey, commit: true })?.allowed);
        if (permOk && typeof ctx.sendMessagesV2 === 'function') {
          const cleanBubble = truncateText(rawReplyText, Math.max(80, Number(ctx.cfg?.socialV2?.send?.maxMessageChars) || 500));
          const sent = await ctx.sendMessagesV2(canonicalKey, [cleanBubble], [400]);
          ctx.recordSentMessagesV2?.(canonicalKey, sent);
          replySent = Array.isArray(sent) && sent.length > 0;
        }
      }

      let markedRead = false;
      let markedCount = 0;
      const doneTs = Date.now();
      if (st) {
        st.lastAiReplyAt = doneTs;
        st.lastActionAt = doneTs;
        if (st.wakeConfig) st.wakeConfig.noActionCount = 0;
      }
      if (ctx.state?.sessions?.[canonicalKey] && typeof ctx.getSendToolSucceededSessions === 'function') {
        ctx.getSendToolSucceededSessions().add(ctx.state.sessions[canonicalKey]);
      }
      if (body?.throughSeq !== undefined && body?.throughSeq !== null && st && typeof ctx.acknowledgeMessagesV2 === 'function') {
        try {
          const reqSeq = typeof ctx.requestedReadThroughSeqV2 === 'function'
            ? ctx.requestedReadThroughSeqV2(st, { throughSeq: body.throughSeq }, true)
            : Number(body.throughSeq);
          if (Number.isFinite(reqSeq) && reqSeq > 0) {
            markedCount = ctx.acknowledgeMessagesV2(st, reqSeq);
            ctx.cancelReplyCheckV2?.(canonicalKey);
            ctx.getMarkReadCalledKeys?.()?.add(canonicalKey);
            markedRead = true;
          }
        } catch {}
      }
      ctx.saveSocialV2State?.({ key: canonicalKey });
      ctx.appendActivity?.(`${canonicalKey} [AI编曲工坊] 《${inner.title || '新曲目'}》 (${inner.code || 'ok'})`);
      sendJson({
        ...inner,
        ok: true,
        key: canonicalKey,
        replySent,
        markedRead,
        markedCount,
      });
      return true;
    }
    // 管理端表情库接口（控制台）
    if (req.method === 'GET' && url.pathname === '/api/stickers') {
      const query = String(url.searchParams.get('query') ?? '').trim();
      const pack = String(url.searchParams.get('pack') ?? '').trim();
      const maxCount = Math.max(1, Number(ctx.cfg.socialV2?.sticker?.maxListCount) || 250);
      const rawCount = url.searchParams.get('count') ?? url.searchParams.get('limit');
      const count = Math.min(500, Math.max(1, Math.min(Number(rawCount) || 30, maxCount)));
      // GET 不再触发强制同步（写副作用不能挂在读接口上）：请用 POST /api/stickers/sync。
      try {
        const synced = await ctx.syncStickerLibrary(false);
        const visible = typeof ctx.getVisibleStickerEntries === 'function'
          ? ctx.getVisibleStickerEntries(synced?.entries ?? ctx.stickerEntries)
          : filterStickerEntries(synced?.entries ?? ctx.stickerEntries, { includeBuiltin: ctx.cfg.socialV2?.sticker?.includeBuiltinStickers !== false });
        const list = formatStickerList(visible, query, count, '', { pack });
        sendJson({ ok: true, ...list, syncedAt: synced?.syncedAt ?? ctx.stickerSyncedAt, fromCache: synced?.fromCache ?? false, writable: ctx.stickerStoreWritable });
      } catch (error) {
        sendJson({ ok: false, error: `获取表情失败：${error?.message ?? error}` }, 500);
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/stickers/sync') {
      try {
        const synced = await ctx.syncStickerLibrary(true);
        sendJson({ ok: true, total: synced?.entries?.length ?? ctx.stickerEntries.length, syncedAt: synced?.syncedAt ?? ctx.stickerSyncedAt });
      } catch (error) {
        sendJson({ ok: false, error: `同步表情失败：${error?.message ?? error}` }, 500);
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/stickers/note') {
      const body = await readBody();
      const stickerId = String(body.stickerId ?? '').trim();
      const note = body.note !== undefined && body.note !== null ? String(body.note).trim().slice(0, 200) : undefined;
      const tags = body.tags !== undefined && body.tags !== null ? (Array.isArray(body.tags) ? body.tags.map(String).map((s) => s.trim()).filter(Boolean).slice(0, 20) : []) : undefined;
      const usage = body.usage !== undefined && body.usage !== null ? String(body.usage).trim().slice(0, 200) : undefined;
      if (!stickerId) { sendJson({ ok: false, error: 'stickerId 不能为空' }, 400); return true; }
      const entry = ctx.applyStickerNoteV2(stickerId, note, tags, usage);
      if (!entry) { sendJson({ ok: false, error: `找不到表情 ${stickerId}` }, 404); return true; }
      sendJson({ ok: true, sticker: entry });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/stickers/remark') {
      const body = await readBody();
      const stickerId = String(body.stickerId ?? '').trim();
      if (!stickerId) { sendJson({ ok: false, error: 'stickerId 不能为空' }, 400); return true; }
      try {
        const entry = await ctx.setStickerRemarkV2(stickerId, String(body.remark ?? ''));
        sendJson({ ok: true, sticker: entry });
      } catch (error) {
        sendJson({ ok: false, error: `修改备注失败：${error?.message ?? error}` }, 500);
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/wechat-send-file') {
      const body = await readBody();
      const key = String(body?.key ?? '').trim();
      let rawFilePath = String(body?.filePath ?? body?.path ?? '').trim();
      const caption = typeof body?.caption === 'string' ? body.caption.trim().slice(0, 300) : '';
      if (!key || !rawFilePath) { sendJson({ ok: false, error: 'key 和 filePath 不能为空' }, 400); return true; }
      if (ctx.currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return true; }
      const token = String(req.headers['x-agent-token'] ?? body?.token ?? '').trim();
      if (!token) { sendJson({ ok: false, error: 'reserved2 模式发送文件必须携带 agent token' }, 403); return true; }
      if (!ctx.agentTokenOk(key, token)) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (!ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (!ctx.v2ToolEnabled('sendGeneratedImage')) { sendJson({ ok: false, error: '工具未启用：本地文件/图片发送已关闭' }, 403); return true; }
      if (ctx.socialV2.paused) { sendJson({ ok: false, error: '二代 AI 已暂停，不能发送文件' }, 403); return true; }
      const target = validateRouteSessionTarget(key, body?.platform ?? body?.channel, ctx);
      if (!target.ok) { sendJson({ ok: false, error: target.error }, target.status); return true; }
      const { kind, id, platform } = target;
      const canonicalKey = target.key || key;
      if (platform !== 'wechat') { sendJson({ ok: false, error: 'wechat_send_file 仅支持微信会话（wechat:group:* 或 wechat:private:*）' }, 400); return true; }
      if (!ctx.whaleWechatAdapter?.isTransportReady?.()) {
        sendJson({ ok: false, error: '微信 4.x 外部桥当前未在线，无法投递本地文件' }, 503);
        return true;
      }
      if (!ctx.modeAllowed(canonicalKey, kind, id, ctx.cfg, ctx.currentMode, platform)) {
        sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
        return true;
      }
      if (ctx.shouldBlockSilentReply(canonicalKey)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许发送文件' }, 403); return true; }
      if (rawFilePath.includes('\0')) { sendJson({ ok: false, error: '非法文件路径' }, 400); return true; }
      if (/^file:\/\//i.test(rawFilePath)) {
        try {
          const u = new URL(rawFilePath);
          let p = decodeURIComponent(u.pathname || '');
          if (process.platform === 'win32' && /^\/[A-Za-z]:/.test(p)) p = p.slice(1);
          rawFilePath = p;
        } catch {
          sendJson({ ok: false, error: '无效的 file:// 地址' }, 400);
          return true;
        }
      }
      const candidateHomes = [os.homedir()];
      const activeBotHome = String(ctx.cfg?.agy?.botAgyHome || process.env.BOT_AGY_HOME || '').trim();
      if (activeBotHome) candidateHomes.push(path.resolve(ctx.ROOT, activeBotHome));
      const toRealRoot = (p) => {
        const abs = path.resolve(p);
        try { return fs.existsSync(abs) ? fs.realpathSync(abs) : abs; } catch { return abs; }
      };
      const brainRoots = [...new Set(candidateHomes)].flatMap((hDir) =>
        ['antigravity', 'antigravity-cli', 'antigravity-ide'].flatMap((d) => {
          const raw = path.resolve(hDir, '.gemini', d, 'brain');
          return [...new Set([raw, toRealRoot(raw)])];
        }),
      );
      const catWsRoots = [...new Set([path.resolve(ctx.ROOT, 'cat-workspace'), toRealRoot(path.join(ctx.ROOT, 'cat-workspace'))])];
      const mediaCacheRoots = [...new Set([path.resolve(ctx.STATE_DIR, 'media-cache'), toRealRoot(path.join(ctx.STATE_DIR, 'media-cache'))])];
      const isInside = (base, tgt) => {
        const rel = path.relative(base, tgt);
        return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
      };
      const isAllowedFile = (tgt) => (
        catWsRoots.some((r) => isInside(r, tgt))
        || mediaCacheRoots.some((r) => isInside(r, tgt))
        || (brainRoots.some((r) => isInside(r, tgt)) && !tgt.split(/[\\/]+/).includes('.system_generated'))
      );
      const resolvedPath = path.isAbsolute(rawFilePath) ? path.resolve(rawFilePath) : path.resolve(catWsRoot, rawFilePath);
      if (!isAllowedFile(resolvedPath) || !fs.existsSync(resolvedPath)) {
        sendJson({ ok: false, error: '拒绝发送：文件不存在或不在受控工作区目录（cat-workspace / brain / media-cache）内' }, 403);
        return true;
      }
      const realPath = fs.realpathSync(resolvedPath);
      if (!isAllowedFile(realPath)) {
        sendJson({ ok: false, error: '拒绝发送：文件真实路径超出受控安全目录' }, 403);
        return true;
      }
      const baseName = path.basename(realPath);
      if (/\.(?:env|pem|key|pfx|p12|sqlite|sqlite3|db|wal|shm)$/i.test(baseName)
        || /(?:^|[._-])(?:token|secret|credential|password|config\.json|sessions\.json|console-token)/i.test(baseName)) {
        sendJson({ ok: false, error: '安全护栏拦截：禁止发送疑似包含凭据、配置或状态数据库的文件' }, 403);
        return true;
      }
      const stFile = fs.statSync(realPath);
      if (!stFile.isFile() || stFile.size <= 0) { sendJson({ ok: false, error: '目标不是有效的非空文件' }, 400); return true; }
      if (stFile.size > 25 * 1024 * 1024) { sendJson({ ok: false, error: '文件体积超过 25MB 上限' }, 413); return true; }
      if (/\.(?:txt|md|json|ya?ml|csv|log|js|mjs|cjs|ts|py|html?|xml|ini|toml|sh|bat|ps1)$/i.test(baseName) && stFile.size <= 512 * 1024) {
        const txtSample = fs.readFileSync(realPath, 'utf8');
        const fileGuard = evaluateReplyGuard(txtSample, {
          shouldAudit: ctx.shouldAuditKey ? ctx.shouldAuditKey(canonicalKey) : true,
          hasKnownTokenFragment: ctx.hasKnownTokenFragment,
        });
        if (!fileGuard.allowed || SENSITIVE_RE.test(txtSample)) {
          sendJson({ ok: false, error: `安全审计拦截：待发送文本文件包含疑似敏感凭据（${fileGuard.reason || 'sensitive_pattern'}）` }, 403);
          return true;
        }
      }
      if (caption) {
        const capGuard = evaluateReplyGuard(caption, {
          shouldAudit: ctx.shouldAuditKey ? ctx.shouldAuditKey(canonicalKey) : true,
          hasKnownTokenFragment: ctx.hasKnownTokenFragment,
        });
        if (!capGuard.allowed || SENSITIVE_RE.test(caption)) {
          sendJson({ ok: false, error: `安全审计拦截：配文包含疑似敏感内容（${capGuard.reason || 'sensitive_pattern'}）` }, 403);
          return true;
        }
      }
      const fileReserve = reserveGroupImageQuotaSync(ctx, kind, id, canonicalKey, false);
      if (!fileReserve.allowed) { sendJson({ ok: false, error: fileReserve.reason }, 403); return true; }
      try {
        const displayFileName = String(body?.fileName || baseName).replace(/[\\/:*?"<>|\r\n]+/g, '_').trim().slice(0, 96) || baseName;
        const queuedFile = await ctx.whaleWechatAdapter.enqueueFileSend(canonicalKey, realPath, { fileName: displayFileName });
        if (caption) {
          ctx.whaleWechatAdapter.enqueueAsyncTextMessage(canonicalKey, caption);
        }
        const st = ctx.getSocialV2State(canonicalKey);
        const now = Date.now();
        const recentText = `[文件:${displayFileName}]${caption ? ' ' + caption.slice(0, 120) : ''}`;
        st.recentMessages.push({
          messageId: queuedFile.actionId,
          sender: '我',
          text: recentText,
          plain: recentText,
          quoteTargetIsSelf: false,
          isOwner: false,
          ownerLabel: '',
          isSelf: true,
          media: [],
          hasMedia: false,
          forwardIds: [],
          hasForward: false,
          time: now,
        });
        const rLim = Number(ctx.cfg.socialV2?.context?.recentLimit) || 100;
        if (st.recentMessages.length > rLim) st.recentMessages.splice(0, st.recentMessages.length - rLim);
        st.lastAiReplyAt = now;
        st.lastActionAt = now;
        st.wakeConfig.noActionCount = 0;
        const sid = ctx.state?.sessions?.[canonicalKey] || ctx.state?.sessions?.[key];
        if (sid) ctx.sendToolSucceededSessions?.add(sid);
        let autoMarkedRead = false;
        let markedCount = 0;
        if (body?.throughSeq !== undefined && body?.throughSeq !== null && String(body.throughSeq).trim() !== '') {
          try {
            const reqSeq = ctx.requestedReadThroughSeqV2(st, body, true);
            markedCount = ctx.acknowledgeMessagesV2(st, reqSeq);
            const canAutoFinish = !(ctx.isSleepingConfigV2(st.wakeConfig) && ctx.preSleepWaitBlockedV2(st, canonicalKey));
            if (canAutoFinish) {
              if (!st.wakeConfig.infinite && !st.wakeConfig.sleepUntil) st.wakeConfig.infinite = true;
              ctx.ensureWakeableV2(st, { key: canonicalKey });
              st.wakeConfig.confirmedAt = now;
              st.wakeConfig.confirmedBy = 'wechat_send_file_through_seq';
              ctx.cancelReplyCheckV2(canonicalKey);
              ctx.markReadCalledKeys.add(canonicalKey);
              autoMarkedRead = true;
            }
          } catch {}
        }
        ctx.saveSocialV2State({ key: canonicalKey });
        ctx.log(`[whale-wechat] 已入队发送微信文件 ${canonicalKey}: ${displayFileName} (${Math.round(queuedFile.bytes / 1024)}KB)`);
        ctx.appendActivity(`${canonicalKey} [reserved2] 发送微信文件：${displayFileName}`);
        sendJson({
          ok: true,
          key: canonicalKey,
          actionId: queuedFile.actionId,
          fileName: displayFileName,
          bytes: queuedFile.bytes,
          ...(caption ? { captionSent: true } : {}),
          ...(autoMarkedRead ? { markedRead: true, markedCount, unreadCount: st.unread.length, turnCompleted: true } : {}),
        });
      } catch (err) {
        if (fileReserve.committed) {
          ctx.botPermissions.releaseImageQuota?.({ groupId: String(id), sessionKey: canonicalKey, reservation: fileReserve.reservation });
        }
        sendJson({ ok: false, error: `发送微信文件失败：${err?.message ?? err}` }, err?.statusCode || 500);
      }
      return true;
    }
    return await handleWaitAndInspectRoutes(req, res, url, { readBody, sendJson, closedAgentMedia });
  };
}
