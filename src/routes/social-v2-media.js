/**
 * 二代社交贴图/语音/长等待/工具日志/记忆/转发/媒体拉取与统一发送 HTTP 路由模块 (src/routes/social-v2-media.js)
 */
import fs from 'node:fs';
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
import { evaluateReplyGuard } from '../v2-hybrid-speedup.js';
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
    if (req.method === 'POST' && url.pathname === '/api/socialV2/wait') {
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (body.purpose !== undefined && !['messages', 'reply'].includes(body.purpose)) {
        sendJson({ ok: false, error: 'purpose 必须是 messages（等后续消息）或 reply（回复前短静默）' }, 400);
        return true;
      }
      const replyWait = body.purpose === 'reply';
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('waitMessages')) { sendJson({ ok: false, error: '工具未启用：qq_wait_for_messages' }, 403); return true; }
      if (ctx.socialV2.paused) {
      const st = ctx.getSocialV2State(key);
        sendJson({ ok: true, key, paused: true, arrived: false, timeout: false, waitedMs: 0, newMessages: [], readThroughSeq: ctx.readThroughSeqV2(st), unreadCount: st.unread.length });
        return true;
      }
      const waitCfg = ctx.cfg.socialV2?.wait ?? {};
      const minNew = Math.max(1, Math.round(Number(body.minNewMessages) || 1));
      const defaultMs = Number(waitCfg.defaultMs) || 30000;
      const minMs = Math.max(100, Number(waitCfg.minMs) || 5000);
      const maxMs = Math.max(minMs, Number(waitCfg.maxMs) || 600000);
      const requestedTimeoutMs = Math.min(maxMs, Math.max(minMs, Math.round(Number(body.timeoutMs) || defaultMs)));
      // Google Antigravity 客户端对单次 MCP 工具调用设有 180s (3m0s) 硬超时：
      // 在 client-ls 模式下将实际阻塞时长钳制在 150s (2.5m) 安全窗口内提前返回，避免触发 context deadline exceeded。
      const isClientLsMode = ctx.isAgyBackend && ctx.api.getLiveStatus?.()?.backend === 'client-ls';
      const CLIENT_MCP_SAFE_WAIT_MS = 150_000;
      const timeoutMs = (!replyWait && isClientLsMode && requestedTimeoutMs > CLIENT_MCP_SAFE_WAIT_MS)
        ? CLIENT_MCP_SAFE_WAIT_MS
        : requestedTimeoutMs;
      const st = ctx.getSocialV2State(key);
      // 同一会话只允许一个长轮询等待，避免并发挂起耗尽 HTTP handler。
      // 租约按**归一后的** key 记账：`group:0123` 与 `group:123` 是同一个会话，
      // 用原始 key 会给出两个租约槽（同一会话并发多个 5~10 分钟等待、互相踩水位）。
      // 租约过期则视为残留（handler 异常退出没清干净），允许接管而不是永久 429。
      const leaseKey = ctx.canonicalV2Key(key) ?? key;
      if (ctx.activeWaits.has(leaseKey) && Date.now() - ctx.activeWaits.get(leaseKey) < ctx.ACTIVE_WAIT_LEASE_MS) {
        // 带上「还要等多久」和可执行动作：只说「请等待它结束」时，模型只会立刻重试，
        // 十几分钟里把几十万 token 的上下文空转烧掉（2026-10-07 那次事故）。
        const waitUntil = ctx.activeWaits.get(leaseKey) + ctx.ACTIVE_WAIT_LEASE_MS;
        sendJson({
          ok: false,
          error: '该会话已有一个等待中的 qq_wait_for_messages，请等待它结束；不要立刻重试（重试只会再拿到同样的拒绝）。',
          retryAfterMs: Math.max(0, waitUntil - Date.now()),
          hint: '若你只是要完成沉睡前观察：静候即可，观察窗口会随时间自然届满，不需要再发等待。'
        }, 429);
        return true;
      }
      const leaseStamp = Date.now();
      ctx.activeWaits.set(leaseKey, leaseStamp);
      // 只由「自己那一份租约」负责删除：超时接管后，旧等待结束时不能把新租约删掉。
      const finishWait = () => { if (ctx.activeWaits.get(leaseKey) === leaseStamp) ctx.activeWaits.delete(leaseKey); };
      req.on('close', finishWait);
      // 响应关闭也兜底清租约：handler 中途抛错时由外层 catch 回一个 JSON，
      // 那条路径不会经过下面的 finishWait()，会留下 15 分钟的假 429。
      res.on('close', finishWait);
      const minQuietAfterNewMs = Number.isFinite(Number(waitCfg.minQuietAfterNewMs)) ? Math.max(0, Number(waitCfg.minQuietAfterNewMs)) : 10000;
      const suggestedQuietMs = Math.max(ctx.suggestQuietMsV2(st), minQuietAfterNewMs);
      const rawQuietMs = body.quietMs != null ? Number(body.quietMs) : suggestedQuietMs;
      // 收到新消息后至少再等 minQuietAfterNewMs（默认 10 秒），防止抢话；
      // 即使 AI 传了 quietMs=0，也会被抬升到最小静默窗口。
      // 同时给 quietMs 加上限，避免被模型/群友诱导导致 HTTP handler 长时间挂起。
      const maxQuietMs = Math.max(minQuietAfterNewMs, Math.min(120000, Number(waitCfg.maxMs) || 600000));
      const quietMs = Math.min(maxQuietMs, Math.max(minQuietAfterNewMs, Math.round(rawQuietMs) || 0));
      if (st.pendingWakeTimer) {
        clearTimeout(st.pendingWakeTimer);
        st.pendingWakeTimer = null;
      }
      ctx.cancelReplyCheckV2(key); // AI 正在主动等待，取消回复检查定时器避免重复唤醒
      // A reply wait must also include messages received while the model
      // was reading/thinking after its snapshot, before this HTTP request.
      const requestSeq = st.lastUnreadSeq || 0;
      const baseline = replyWait && (ctx.v2ToolEnabled('getUnread') || ctx.v2ToolEnabled('getRecent')) ? ctx.readThroughSeqV2(st) : requestSeq;
      const start = Date.now();
      let arrived = false;
      let lastNewAt = 0;
      let aborted = false;
      req.on('close', () => { aborted = true; });
      if (replyWait) {
        const incomingAt = () => {
          const value = Number(st.lastIncomingAt);
          return Number.isFinite(value) && value > 0 ? Math.min(value, Date.now()) : start;
        };
        lastNewAt = incomingAt();
        let observedSeq = st.lastUnreadSeq || 0;
        // Batch delay and model reading time already count towards quiet.
        // New arrivals restart quiet, but timeoutMs remains a hard budget.
        while (!aborted && Date.now() - start < timeoutMs) {
          if ((st.lastUnreadSeq || 0) !== observedSeq) {
            observedSeq = st.lastUnreadSeq || 0;
            lastNewAt = incomingAt();
          }
          const remaining = quietMs - (Date.now() - lastNewAt);
          if (remaining <= 0) break;
          await ctx.sleep(Math.max(1, Math.min(100, remaining, timeoutMs - (Date.now() - start))));
        }
        // A message may arrive during the final sleep, exactly at timeout.
        // Its timestamp must still invalidate the previous quiet window.
        lastNewAt = incomingAt();
        arrived = (st.lastUnreadSeq || 0) > baseline;
      } else while (Date.now() - start < timeoutMs && !aborted) {
        let nowSeq = st.lastUnreadSeq || 0;
        if (nowSeq - baseline >= minNew) {
          arrived = true;
          lastNewAt = Date.now();
          // 已等到新消息：继续等到“最后一条新消息之后 quietMs 内不再有新消息”再返回。
          // 这里不再受原始 timeoutMs 限制，确保对方可能连续发消息时不会抢话。
          while (Date.now() - lastNewAt < quietMs && Date.now() - start < timeoutMs + maxQuietMs + 5000 && !aborted) {
            if ((st.lastUnreadSeq || 0) > nowSeq) {
              nowSeq = st.lastUnreadSeq || 0;
              lastNewAt = Date.now();
            }
            await ctx.sleep(200);
          }
          break;
        }
        await ctx.sleep(300);
      }
      const waitedMs = Date.now() - start;
      const canonWaitKey = ctx.canonicalV2Key(key) ?? key;
      const sameWaitState = ctx.socialV2.conversations.get(canonWaitKey) === st
        || ctx.socialV2.conversations.get(`qq:${canonWaitKey}`) === st
        || ctx.socialV2.conversations.get(`wechat:${canonWaitKey}`) === st;
      if (!sameWaitState ||
          (req.headers['x-agent-token'] && (ctx.currentMode !== 'reserved2' || ctx.socialV2.paused || ctx.cfg.socialV2?.enabled === false
            || !ctx.agentTokenOk(key, req.headers['x-agent-token']) || !ctx.v2SessionAllowed(key) || !ctx.v2ToolEnabled('waitMessages')))) {
        finishWait();
        sendJson({ ok: false, error: '等待期间会话已重置或权限已变化，请重新读取会话' }, 403);
        return true;
      }
      const rawPreSleepWaitMs = Math.max(0, Number(ctx.cfg.socialV2?.wake?.preSleepWaitMs) || 300000);
      const preSleepWaitMs = isClientLsMode
        ? Math.min(rawPreSleepWaitMs, CLIENT_MCP_SAFE_WAIT_MS)
        : rawPreSleepWaitMs;
      const preSleepCountsAsObservation = !replyWait && requestedTimeoutMs >= preSleepWaitMs;
      const quiet = (replyWait || (arrived && quietMs > 0)) && (Date.now() - lastNewAt >= quietMs);
      const preSleepAttempt = !replyWait && requestedTimeoutMs >= preSleepWaitMs;
      const preSleepSatisfiedNow = !replyWait && (!arrived
        ? waitedMs >= preSleepWaitMs - 1000
        : (quiet && (Date.now() - lastNewAt) >= preSleepWaitMs));
      if (preSleepSatisfiedNow) {
        st.preSleepWaitSatisfiedAt = Date.now();
        st.preSleepWaitObservedAt = 0;
        st.preSleepWaitAccumMs = 0;
      } else if (!replyWait && !arrived) {
        // 短等待不累计：必须单次等满观察窗口（或实际安静时间已足够时由 preSleepWaitBlockedV2 放行）
        st.preSleepWaitAccumMs = 0;
      } else if (!replyWait) {
        // 等待期间有新消息：
        // - 如果这是一次沉睡前观察尝试，则标记“已观察”，AI 看过 newMessages 后可自行决定是否参与；
        // - 否则只清空累计，不算完成沉睡前观察。
        if (preSleepAttempt) {
          st.preSleepWaitObservedAt = Date.now();
        }
        st.preSleepWaitAccumMs = 0;
      }
      const preSleepBlocked = ctx.preSleepWaitBlockedV2(st, key);
      const preSleepRemainingMs = preSleepBlocked
        ? Math.max(0, preSleepWaitMs - ((st.lastIncomingAt || 0) ? Date.now() - st.lastIncomingAt : 0))
        : 0;
      if (!replyWait) ctx.saveSocialV2State();
      // Each buffer is governed by its own tool switch: the unread buffer by
      // getUnread, the recent buffer by getRecent. A disabled switch must not leak
      // through either newMessages or the watermark, so the buffer is dropped
      // before arrival is judged -- not filtered afterwards.
      const history = replyWait
        ? [...(ctx.v2ToolEnabled('getUnread') ? st.unread : []),
          ...(ctx.v2ToolEnabled('getRecent') ? st.recentMessages : [])]
        : (Array.isArray(st.recentMessages) ? st.recentMessages : []);
      // ── 漏消息窗口（2026-10-18 修）──────────────────────────────────
      //
      // 旧实现按 `seq > baseline` 取"本次等待期间新到的"，而 baseline 对普通等待是
      // **请求开始时的 lastUnreadSeq**。于是「模型思考/发消息那几秒里到达的消息」
      // 永远落在窗口外：本次不返回、下次请求的 baseline 已经越过它们 ⇒ 既没展示给模型，
      // 也没进 readThroughSeq（连续游标）⇒ 水位从此卡死。
      // 实测：会话末段 readThroughSeq 钉在 185，可模型已经看过 205，
      // 之后每次等待都要多读一次 unread 才能收尾；期间有人 @ 也完全没进本回合。
      //
      // 现在按**已读过水位**取：凡是没有进入 readThroughSeq 的消息，一律补给它。
      // `arrived` 仍按 requestSeq 判（"有没有新动静"语义不变），所以等待不会变成忙轮询；
      // 只要这次确实返回了，返回的就是「从水位起连续的一段」，模型据此能正常推进水位。
      const watermarkAtRequest = ctx.readThroughSeqV2(st);
      const pendingFloor = Math.min(baseline, watermarkAtRequest);
      const fullPending = [...new Map(history
        .filter((m) => m && !m.isSelf && (m.seq || 0) > pendingFloor)
        .map((m) => [m.seq, m])).values()].sort((a, b) => a.seq - b.seq);
      // 有上限：一次倒 30 条旧账会把上下文挤爆。**必须从最老的开始取**（连续，
      // 水位才推得动）；被截断时 partial=true，提示模型用 unread 工具续读。
      const waitCap = Math.min(50, Math.max(12, Number(ctx.cfg.socialV2?.context?.unreadLimit) || 30));
      const pending = fullPending.length > waitCap ? fullPending.slice(0, waitCap) : fullPending;
      const pendingTruncated = fullPending.length > pending.length;
      // `arrived` is recomputed against what this request may actually hand over,
      // so a suppressed buffer cannot report an arrival it is not allowed to show.
      const newMessages = replyWait ? pending : (arrived ? pending : []);
      const readThroughSeq = req.headers['x-agent-token'] ? ctx.noteModelMessagesV2(st, newMessages) : ctx.readThroughSeqV2(st);
      const lastNew = newMessages.length ? newMessages[newMessages.length - 1]
        : replyWait ? [...st.recentMessages].reverse().find((m) => m && !m.isSelf) : null;
      const lastMessageUnfinished = lastNew ? looksLikeUnfinished(String(lastNew.tail || lastNew.plain || lastNew.text || '')) : false;
      finishWait();
      sendJson({
        ok: true,
        key,
        purpose: replyWait ? 'reply' : 'messages',
        arrived,
        quiet,
        quietMs,
        suggestedQuietMs,
        speakerLikelyDone: quiet,
        lastMessageUnfinished,
        timeout: replyWait ? !quiet : !arrived || (quietMs > 0 && !quiet && Date.now() - start >= timeoutMs),
        waitedMs,
        preSleepWaitSatisfied: preSleepSatisfiedNow,
        preSleepWaitObserved: !replyWait && !!st.preSleepWaitObservedAt,
        // 补发被上限截断时告诉模型「还有更老的没给」，它才知道要用 unread(afterSeq=readThroughSeq) 续读。
        ...(pendingTruncated ? { partial: true } : {}),
        // A reply check has no sleep countdown; showing one here suggests
        // the model should complete sleep observation before its first reply.
        ...(!replyWait ? { preSleepWaitMs, preSleepWaitRemainingMs: preSleepRemainingMs } : {}),
        // ── 直接说「现在能不能收尾、该怎么收」 ────────────────────────────
        //
        // 为什么不能只给 preSleepWaitRemainingMs 让模型自己解读：实测它会用一次
        // timeoutMs=90000 的等待去凑 180 秒的观察窗口（闸门根本不认），然后再补一次 180 秒，
        // 白花一轮。这里把闸门的判断结果和**该发的参数**直接写给它，
        // 并且**只在闸门真的放行时**才说「可以收尾」——绝不诱导它提前设置潜水
        // （那会被桥接 400 拒绝，反而更慢）。
        ...(!replyWait ? {
          canSleepNow: !preSleepBlocked,
          countsAsObservation: preSleepCountsAsObservation,
          hint: preSleepBlocked
            ? `还不能收尾：还需约 ${Math.ceil(preSleepRemainingMs / 1000)} 秒没有新消息。要完成沉睡前观察，请用 qq_wait_for_messages(timeoutMs=${preSleepWaitMs}) 一次等满——更短的 timeoutMs 不算观察，满足不了闸门（本次 ${Math.round(timeoutMs)}ms ${preSleepCountsAsObservation ? '达标' : '不达标'}）。`
            : '现在可以直接收尾：qq_mark_read(throughSeq=已读水位) 或 qq_set_wake_config(throughSeq=已读水位, config=…)。不用再等一轮。'
        } : {}),
        newMessages,
        readThroughSeq,
        unreadCount: st.unread.length
      });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/check-send') {
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      const tool = String(body.tool ?? '').trim();
      const token = String(body.token ?? '').trim();
      if (!key || !tool || !token) {
        sendJson({ ok: false, error: 'key/tool/token 不能为空' }, 400);
        return true;
      }
      if (!ctx.agentTokenOk(key, token)) {
        sendJson({ ok: false, error: 'agent token 无效' }, 403);
        return true;
      }
      if (!ctx.v2SessionAllowed(key)) {
        sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
        return true;
      }
      const flagMap = { sendGroup: 'sendGroup', sendPrivate: 'sendPrivate', reply: 'reply' };
      const flag = flagMap[tool];
      if (!flag) {
        sendJson({ ok: false, error: 'tool 必须是 sendGroup/sendPrivate/reply' }, 400);
        return true;
      }
      if (!ctx.v2ToolEnabled(flag)) {
        sendJson({ ok: false, error: `工具未启用：qq_${tool === 'sendGroup' ? 'send_group_message' : tool === 'sendPrivate' ? 'send_private_message' : 'reply'}` }, 403);
        return true;
      }
      sendJson({ ok: true, key, tool });
      return true;
    }
    // ── 工具调用日志 ─────────────────────────────────────────────────────
    if (req.method === 'GET' && url.pathname === '/api/socialV2/tool-log') {
      const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 200));
      sendJson({ ok: true, entries: ctx.readToolLog(limit) });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/tool-log/clear') {
      if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return true; }
      try { fs.writeFileSync(ctx.TOOL_LOG_FILE, '', 'utf8'); } catch {}
      ctx.log('控制台：工具调用日志已清空');
      sendJson({ ok: true });
      return true;
    }
    // ── 反馈 / 自己消息 / 消息详情 / 活跃成员 ────────────────────────────
    if (req.method === 'GET' && url.pathname === '/api/socialV2/feedback') {
      sendJson({ ok: true, entries: ctx.readFeedbackEntries() });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/feedback-clear') {
      if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return true; }
      ctx.atomicWriteJson(ctx.FEEDBACK_FILE, []);
      ctx.log('控制台：清空 AI 反馈');
      sendJson({ ok: true });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/feedback') {
      const body = await readBody();
      const rawKey = String(body.key ?? '').trim();
      const key = typeof ctx.canonicalV2Key === 'function' ? (ctx.canonicalV2Key(rawKey) || rawKey) : rawKey;
      const level = body.level === 'warning' || body.level === 'error' ? body.level : 'info';
      const rawMessage = String(body.message ?? '').trim();
      if (!key || !rawMessage) { sendJson({ ok: false, error: 'key 和 message 不能为空' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('feedback')) { sendJson({ ok: false, error: '工具未启用：qq_report_feedback' }, 403); return true; }
      // 反馈限频：防止持有会话 token 的调用方刷磁盘/日志。
      const fNow = Date.now();
      const fTimes = ctx.feedbackTimes.get(key) || [];
      const fRecentMinute = fTimes.filter((t) => fNow - t < 60000).length;
      const fRecentHour = fTimes.filter((t) => fNow - t < 3600000).length;
      if (fRecentMinute >= 5 || fRecentHour >= 20) {
        sendJson({ ok: false, error: '反馈过于频繁，请稍后再试' }, 429);
        return true;
      }
      fTimes.push(fNow);
      ctx.feedbackTimes.set(key, fTimes.slice(-100));
      const maxLength = Math.max(1, Number(ctx.cfg.socialV2?.feedback?.maxLength) || 500);
      const message = truncateText(rawMessage, maxLength);
      ctx.appendFeedbackEntry({ id: Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8), key, level, message, time: new Date().toISOString() });
      ctx.log(`[reserved2] AI 反馈 (${key}) [${level}]: ${message.slice(0, 80)}`);
      ctx.appendActivity(`${key} [reserved2] AI 反馈 [${level}]：${message.slice(0, 80)}`);
      if (ctx.cfg.socialV2?.feedback?.notifyOwnerOnError && level === 'error' && ctx.cfg.ownerQQ) {
        ctx.log(`[reserved2] 错误级反馈，可通知 owner ${ctx.cfg.ownerQQ}（当前仅记录日志）`);
      }
      sendJson({ ok: true, key, level, message });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/socialV2/my-recent') {
      const key = String(url.searchParams.get('key') ?? '').trim();
      const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 10));
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('getMyRecent')) { sendJson({ ok: false, error: '工具未启用：qq_get_my_recent_messages' }, 403); return true; }
      const st = ctx.getSocialV2State(key);
      const mine = st.recentMessages.filter((m) => m.isSelf).slice(-limit);
      sendJson({ ok: true, key, messages: mine, readThroughSeq: ctx.readThroughSeqV2(st) });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/record-sent') {
      // 内部接口不对外开放：防止持有会话 token 的调用方伪造“我说过…”的历史记录。
      sendJson({ ok: false, error: '该接口仅桥接内部使用，不接受外部调用' }, 403);
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/socialV2/message-detail') {
      const key = String(url.searchParams.get('key') ?? '').trim();
      const messageId = String(url.searchParams.get('messageId') ?? '').trim();
      if (!key || !messageId) { sendJson({ ok: false, error: 'key 和 messageId 不能为空' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('getMessageDetail')) { sendJson({ ok: false, error: '工具未启用：qq_get_message_detail' }, 403); return true; }
      const target = validateRouteSessionTarget(key, url.searchParams.get('platform'), ctx);
      if (!target.ok) { sendJson({ ok: false, error: target.error }, target.status); return true; }
      const { kind, id, platform } = target;
      try {
      const st = ctx.getSocialV2State(key);
        const found = (st.recentMessages || []).find((m) => m && (String(m.seq) === messageId || (m.messageId && String(m.messageId) === messageId)));
        const forwardFields = found ? {
          forwardIds: Array.isArray(found.forwardIds) ? found.forwardIds : [],
          hasForward: !!found.hasForward
        } : {};
        let info = null;
        // 如果入参命中本地 seq 且本地存有真实 messageId，优先按 seq 展示，避免与真实 id 冲突。
        if (found && found.messageId && String(found.messageId) !== messageId) {
          info = {
            sender: String(found.sender || ''),
            text: String(found.text || found.plain || '').slice(0, 200),
            userId: found.userId ? String(found.userId) : null,
            messageId: String(found.messageId),
            seq: found.seq
          };
        } else {
          info = await ctx.resolveReplyInfo(kind, id, messageId, null, platform);
          if (!info && found) {
            info = {
              sender: String(found.sender || ''),
              text: String(found.text || found.plain || '').slice(0, 200),
              userId: found.userId ? String(found.userId) : null,
              messageId: found.messageId ? String(found.messageId) : null,
              seq: found.seq
            };
          }
        }
        // 无论 info 来自本地还是 OneBot，只要本地有 found 就补充转发字段，避免提示词与实现不一致。
        if (info && found) Object.assign(info, forwardFields);
        // 正文本就是 200 字符预览；显式告知截断，避免模型把预览当成全文。
        if (info) info.textTruncated = String(info.text ?? '').length >= 200;
        sendJson({ ok: true, key, messageId, info });
      } catch (error) {
        sendJson({ ok: false, error: `获取消息详情失败：${error?.message ?? error}` }, 500);
      }
      return true;
    }
    // ── 合并转发消息查询端点（MCP qq_get_forward_msg 走这里） ────────────
    if (req.method === 'GET' && url.pathname === '/api/socialV2/forward-message') {
      const key = String(url.searchParams.get('key') ?? '').trim();
      const id = String(url.searchParams.get('id') ?? '').trim();
      const agentToken = String(req.headers['x-agent-token'] ?? '').trim();
      const target = validateRouteSessionTarget(key, url.searchParams.get('platform'), ctx);
      if (!target.ok) { sendJson({ ok: false, error: target.error }, target.status); return true; }
      if (!id) { sendJson({ ok: false, error: 'id 不能为空' }, 400); return true; }
      if (ctx.currentMode !== 'reserved2') {
        sendJson({ ok: false, error: '合并转发查看仅 reserved2 模式可用' }, 403);
        return true;
      }
      if (!agentToken) {
        sendJson({ ok: false, error: 'reserved2 模式读取合并转发必须携带 agent token' }, 403);
        return true;
      }
      if (!ctx.agentTokenOk(key, agentToken)) {
        sendJson({ ok: false, error: 'agent token 无效' }, 403);
        return true;
      }
      const { kind, id: num, platform } = target;
      if (!ctx.modeAllowed(key, kind, num, ctx.cfg, ctx.currentMode, platform)) {
        sendJson({ ok: false, error: '当前模式不允许读取该会话' }, 403);
        return true;
      }
      if (!ctx.v2ToolEnabled('getForwardMsg')) {
        sendJson({ ok: false, error: '工具未启用：qq_get_forward_msg' }, 403);
        return true;
      }
      // 安全边界：只允许读取本会话确实收到过的 forward id，防止 AI 任意探测/跨会话读取
      const st = ctx.getSocialV2State(key);
      const seenInRecent = (st?.recentMessages || []).some((m) => Array.isArray(m?.forwardIds) && m.forwardIds.includes(id));
      const seenInUnread = (st?.unread || []).some((m) => Array.isArray(m?.forwardIds) && m.forwardIds.includes(id));
      const seenInMemory = ctx.seenForwardIds.get(key)?.has(id) === true;
      if (!seenInRecent && !seenInUnread && !seenInMemory) {
        sendJson({ ok: false, error: '该转发消息 id 不在当前会话可见范围内，拒绝读取' }, 404);
        return true;
      }
      try {
        const fwdBot = ctx.getBotForKey ? ctx.getBotForKey(target.key) : ctx.bot;
        const data = await fwdBot.raw('get_forward_msg', { id });
        const formatted = formatForwardResponse(data);
        const remember = (fid) => {
          if (!fid) return;
          let set = ctx.seenForwardIds.get(key);
          if (!set) {
            set = new Set();
            ctx.seenForwardIds.set(key, set);
          }
          set.add(fid);
          if (set.size > 1000) {
            for (const old of set) {
              set.delete(old);
              if (set.size <= 1000) break;
            }
          }
        };
        // 把本层出现的嵌套 forward id 登记为“本会话已见过”，AI 后续可直接再次读取。
        for (const m of formatted.messages || []) {
          for (const fid of m.nestedForwardIds || []) remember(fid);
        }
        // 抓取嵌套转发的前几条作为预览，让 AI 不需要二次调用也能先看到内容。
        const nestedPreviews = [];
        const nestedIds = [];
        const seenNested = new Set();
        for (const m of formatted.messages || []) {
          for (const fid of m.nestedForwardIds || []) {
            if (!seenNested.has(fid) && nestedIds.length < 5) {
              seenNested.add(fid);
              nestedIds.push(fid);
            }
          }
        }
        for (const fid of nestedIds) {
          try {
            const ndata = await fwdBot.raw('get_forward_msg', { id: fid });
            const nfmt = formatForwardResponse(ndata, { maxMessages: 3, maxCharsPerMessage: 120 });
            for (const nm of nfmt.messages || []) {
              for (const nfid of nm.nestedForwardIds || []) remember(nfid);
            }
            nestedPreviews.push({ id: fid, ...nfmt });
          } catch (error) {
            ctx.log(`嵌套转发预览失败 ${key} ${fid}:`, error?.message ?? error);
            nestedPreviews.push({ id: fid, error: '嵌套转发读取失败' });
          }
        }
        // 把本层出现的媒体登记为「本会话确实见过」，供 qq_get_forward_media 取图。
        // 与 seenForwardIds 是同一套思路：只允许取回本会话见过的转发内容。
        ctx.rememberForwardMedia(key, formatted.messages || []);
        sendJson({ ok: true, key, id, ...formatted, nestedPreviews });
      } catch (error) {
        ctx.log(`合并转发查询失败 ${key} ${id}: ${error?.message ?? error}`);
        sendJson({ ok: false, error: `合并转发查询失败：${error?.message ?? error}` }, 500);
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/forward-media') {
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      const requestedMedia = Array.isArray(body.media) ? body.media : [];
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('getForwardMsg')) { sendJson({ ok: false, error: '工具未启用：qq_get_forward_msg' }, 403); return true; }
      if (ctx.currentMode !== 'reserved2') { sendJson({ ok: false, error: '转发媒体读取仅 reserved2 模式可用' }, 403); return true; }
      if (body.media != null && !Array.isArray(body.media)) { sendJson({ ok: false, error: 'media 必须是数组' }, 400); return true; }
      if (requestedMedia.length > ctx.MAX_MEDIA_COUNT) { sendJson({ ok: false, error: `media 数量超限（最多 ${ctx.MAX_MEDIA_COUNT} 项）` }, 400); return true; }
      // ── 只允许取回「本会话确实见过的」转发媒体 ────────────────────────────
      //
      // 原来这里直接把请求体的 media 交给 fetchMediaData()，而它会按 item.url /
      // item.file 真的去下载。于是模型（或被注入的群友文本）可以**凭空编一个 URL**
      // 让桥接去抓 —— 转发媒体的读取本该只覆盖"这条转发里确实有的图"，
      // 而不是"调用方说它有什么"。
      //
      // 与 qq_get_forward_msg 的 seenForwardIds 校验是同一套边界：那个校验保证
      // "只能读本会话见过的 forward id"，这个保证"只能取本会话见过的媒体"。
      // 登记发生在 qq_get_forward_msg 成功返回时（rememberForwardMedia）。
      const refs = ctx.forwardMediaRefs.get(ctx.canonicalV2Key(key));
      const media = [];
      for (const requested of requestedMedia) {
        const ref = ctx.forwardMediaKey(requested);
        const record = ref && refs?.get(ref);
        if (!record || record.until <= Date.now()) {
          sendJson({ ok: false, error: '媒体不在当前会话已读取的转发节点中' }, 403);
          return true;
        }
        media.push({ ...record.media });
      }
      if (!media.length) { sendJson({ ok: true, key, media: [], images: [] }); return true; }
      try {
        const images = await ctx.fetchMediaData(media);
        sendJson({ ok: true, key, media, images });
      } catch (error) {
        ctx.log(`转发媒体读取失败 ${key}:`, error?.message ?? error);
        sendJson({ ok: false, error: `转发媒体读取失败：${error?.message ?? error}` }, 500);
      }
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/socialV2/active-members') {
      const key = String(url.searchParams.get('key') ?? '').trim();
      const limit = Math.min(20, Math.max(1, Number(url.searchParams.get('limit')) || 10));
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('getActiveMembers')) { sendJson({ ok: false, error: '工具未启用：qq_get_active_members' }, 403); return true; }
      const st = ctx.getSocialV2State(key);
      const map = new Map();
      for (const m of st.recentMessages) {
        if (!m || m.isSelf) continue;
        const uid = m.userId ? String(m.userId) : '';
        const key2 = uid || String(m.sender || '未知');
        const cur = map.get(key2) || { sender: m.sender || key2, userId: uid || undefined, count: 0, lastTime: 0, isOwner: !!m.isOwner };
        if (!cur.userId && uid) cur.userId = uid;
        cur.count += 1;
        if (m.time > cur.lastTime) cur.lastTime = m.time;
        if (m.isOwner) cur.isOwner = true;
        map.set(key2, cur);
      }
      const members = [...map.values()].sort((a, b) => b.count - a.count || b.lastTime - a.lastTime).slice(0, limit);
      // ── 隐私分级：QQ 号与管理员身份默认不给 agent ────────────────────────
      //
      // `userId`（QQ 号）与 `isOwner`（谁是管理员）都是**标识性信息**：模型拿到之后
      // 既能把它们写进别的会话（见表情备注/黑话那条跨会话信息流），也能在群里
      // 报出来。而 agent 用这两个字段的场景其实很窄 —— 主要就是 `atUserId` 点名，
      // 那个可以直接用 `sender`（群名片）让模型自己对应。
      //
      // 因此默认只返回群名片；确实需要（例如要让模型按 QQ 号点名）时由
      // `socialV2.privacy.exposeUserId = true` 显式打开。
      // 控制台（无 x-agent-token）不受影响 —— 操作者本来就能看到这些。
      sendJson({ ok: true, key, members: ctx.agentMemberView(members, !!req.headers['x-agent-token']) });
      return true;
    }
    // ── 群成员列表（v2 读工具；替代只有 closed-agent 才能用的旧只读工具）────────
    //
    // 为什么需要这一条：qq-chat-v2 预设第 6 条明确要求「QQ 号从 qq_get_group_members 的
    // user_id 拿」，但旧版是无令牌工具、在 reserved2 下必然 403 —— 模型被自己的提示词
    // 引到一个永远失败的工具上（实测 turn10 白烧一步）。这里给它一个带会话令牌的 v2 形态。
    if (req.method === 'GET' && url.pathname === '/api/socialV2/group-members') {
      const key = String(url.searchParams.get('key') ?? '').trim();
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 50));
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      const parsedGroup = parsePlatformKey(key);
      if (!parsedGroup || parsedGroup.kind !== 'group' || !/^\d+$/.test(String(parsedGroup.id))) {
        sendJson({ ok: false, error: '群成员只能按 group:群号 查询' }, 400);
        return true;
      }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      // ⚠️ 白名单/模式判定**不能**挂在「有令牌」条件里：closed-agent 的代理调用本来就不带令牌
      // （它走的是操作者路径），只按 header 判断会让它拿任意群号去枚举成员 ——
      // 那正是旧 qq_get_group_members 明确防住的事（先 legacyReadToolAllowed 再 isAllowed）。
      //
      // 也不能直接用 v2SessionAllowed：它的 closed-agent 分支只放行 `private:<ownerQQ>`，
      // 于是「管理员在私聊里让 AI 看看某群成员」会 403 —— 那是旧工具本来支持的能力，
      // 属于这次改动不该带走的回归。所以 closed-agent 下按**同样严格的白名单**放行群读取。
      const groupMembersAllowed = ctx.currentMode === 'closed-agent'
        ? ctx.allowed('group', Number(parsedGroup.id), ctx.cfg, parsedGroup.platform)
        : ctx.v2SessionAllowed(key);
      if (!groupMembersAllowed) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('getGroupMembers')) { sendJson({ ok: false, error: '工具未启用：qq_get_group_members' }, 403); return true; }
      const groupId = Number(parsedGroup.id);
      const targetBot = (parsedGroup.platform === 'wechat' && ctx.getBotForKey)
        ? (ctx.getBotForKey(parsedGroup.key) || ctx.bot)
        : ctx.bot;
      try {
        let response;
        try {
          response = await targetBot.request('get_group_member_list', { group_id: groupId });
        } catch (wsError) {
          // 与表情库同步同一条原则：WS 挂了不代表网关挂了，读接口走 HTTP 兜底。
          response = await targetBot.requestViaHttp('get_group_member_list', { group_id: groupId });
        }
        const payload = response && typeof response === 'object' && response.data !== undefined ? response.data : response;
        const raw = Array.isArray(payload) ? payload : (Array.isArray(payload?.data) ? payload.data : null);
        if (!raw) { sendJson({ ok: false, error: '网关返回的成员列表格式异常，已拒绝' }, 502); return true; }
        const members = raw.slice(0, limit).map((m) => ({
          userId: m?.user_id != null ? String(m.user_id) : '',
          nickname: truncateText(String(m?.nickname ?? ''), 40),
          card: truncateText(String(m?.card ?? ''), 40),
          ...(m?.role ? { role: String(m.role) } : {})
        })).filter((m) => m.userId);
        sendJson({ ok: true, key, count: raw.length, returned: members.length, truncated: raw.length > members.length, members });
      } catch (error) {
        ctx.log(`群成员查询失败 ${key}: ${error?.message ?? error}`);
        sendJson({ ok: false, error: `获取群成员失败：${error?.message ?? error}` }, 500);
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/memory-append') {
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      const category = String(body.category ?? '').trim();
      const content = String(body.content ?? '').trim();
      const extra = body.extra && typeof body.extra === 'object' ? body.extra : {};
      if (!key || !category || !content) { sendJson({ ok: false, error: 'key/category/content 不能为空' }, 400); return true; }
      if (!['activeTopic', 'pendingThought', 'memberImpression'].includes(category)) { sendJson({ ok: false, error: 'category 必须是 activeTopic / pendingThought / memberImpression' }, 400); return true; }
      if (category === 'memberImpression' && !String(extra.target || '').trim()) { sendJson({ ok: false, error: 'memberImpression 需要 extra.target 指定群友名字' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('memory')) { sendJson({ ok: false, error: '工具未启用：qq_memory_append' }, 403); return true; }
      const st = ctx.getSocialV2State(key);
      ctx.appendMemoryV2(st, category, content, extra);
      if (ctx.cfg.socialV2?.memoryV2?.enabled !== false) {
        if (category === 'memberImpression' && isGroupSessionKey(key)) {
          const parsedImp = parsePlatformKey(key);
          ctx.sqliteMemory.upsertProfile({ groupId: parsedImp?.id || '', userId: String(extra.target || ''), nickname: String(extra.target || ''), summary: content });
        } else {
          const addRes = ctx.sqliteMemory.addFact({
            scope: key,
            kind: category,
            factKey: sanitizeCanonicalFactKey(extra?.factKey),
            ownerUid: String(extra?.ownerUid ?? extra?.userId ?? '').trim().replace(/\D/g, ''),
            content,
            importance: 3,
            source: req.headers['x-agent-token'] ? 'agent' : '',
          });
          if (addRes?.ok && addRes?.id) void ctx.embedSingleFactQuietly(addRes.id, content);
        }
      }
      sendJson({ ok: true, key, category, content, memory: ctx.formatMemoryV2(st) });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/memory-update') {
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      const category = String(body.category ?? '').trim();
      const oldContent = String(body.oldContent ?? '').trim();
      const target = ctx.redactKnownTokensOnly(String(body.target ?? '').trim());
      const newContent = body.newContent !== undefined && body.newContent !== null ? ctx.redactKnownTokensOnly(String(body.newContent).trim()) : undefined;
      const newExtra = body.newExtra && typeof body.newExtra === 'object' && !Array.isArray(body.newExtra) ? body.newExtra : {};
      const redactExtra = (v) => ctx.redactKnownTokensOnly(String(v ?? '')).trim();
      const cleanNewExtra = {
        ...newExtra,
        pendingQuestion: newExtra.pendingQuestion !== undefined ? redactExtra(newExtra.pendingQuestion) : undefined,
        participants: Array.isArray(newExtra.participants) ? newExtra.participants.map((p) => redactExtra(p)) : undefined,
        motivation: newExtra.motivation !== undefined ? redactExtra(newExtra.motivation) : undefined,
        target: newExtra.target !== undefined ? redactExtra(newExtra.target) : undefined
      };
      if (!key || !category) { sendJson({ ok: false, error: 'key/category 不能为空' }, 400); return true; }
      if (!['activeTopic', 'pendingThought', 'memberImpression'].includes(category)) { sendJson({ ok: false, error: 'category 必须是 activeTopic / pendingThought / memberImpression' }, 400); return true; }
      if (category === 'memberImpression' && !target) { sendJson({ ok: false, error: 'memberImpression 需要 target 指定原群友名字' }, 400); return true; }
      if (category !== 'memberImpression' && !oldContent) { sendJson({ ok: false, error: '该类别需要 oldContent 指定要编辑的记忆内容' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('memory')) { sendJson({ ok: false, error: '工具未启用：qq_memory_*' }, 403); return true; }
      const st = ctx.getSocialV2State(key);
      if (category === 'activeTopic' && Array.isArray(st.activeTopics)) {
        const idx = st.activeTopics.findIndex((t) => String(t?.text ?? '') === oldContent);
        if (idx < 0) { sendJson({ ok: false, error: '找不到要编辑的 activeTopic' }, 404); return true; }
        if (newContent !== undefined) st.activeTopics[idx].text = newContent.slice(0, 200);
        if (cleanNewExtra.pendingQuestion !== undefined) st.activeTopics[idx].pendingQuestion = String(cleanNewExtra.pendingQuestion).slice(0, 200);
        if (Array.isArray(cleanNewExtra.participants)) st.activeTopics[idx].participants = cleanNewExtra.participants.map(String).slice(0, 10);
      } else if (category === 'pendingThought' && Array.isArray(st.pendingThoughts)) {
        const idx = st.pendingThoughts.findIndex((t) => String(t?.text ?? '') === oldContent);
        if (idx < 0) { sendJson({ ok: false, error: '找不到要编辑的 pendingThought' }, 404); return true; }
        if (newContent !== undefined) st.pendingThoughts[idx].text = newContent.slice(0, 200);
        if (cleanNewExtra.motivation !== undefined) st.pendingThoughts[idx].motivation = String(cleanNewExtra.motivation).slice(0, 50);
        if (cleanNewExtra.expiresAtMs !== undefined) st.pendingThoughts[idx].expiresAt = Date.now() + Math.max(0, Number(cleanNewExtra.expiresAtMs) || 0);
      } else if (category === 'memberImpression' && st.memberImpressions && typeof st.memberImpressions === 'object') {
        const oldTarget = target;
        if (['__proto__', 'constructor', 'prototype'].includes(oldTarget)) { sendJson({ ok: false, error: '非法的群友名字' }, 400); return true; }
        // 必须命中**已有**条目（own property）：否则任意 target 都能凭空建一条，
        // 而 'toString'/'valueOf' 这类名字会从 Object.prototype 上取到继承来的函数，
        // 往函数对象上写 traits —— JSON.stringify 又会把它整个丢掉（静默数据丢失）。
        if (!Object.prototype.hasOwnProperty.call(st.memberImpressions, oldTarget)) {
          sendJson({ ok: false, error: '找不到要编辑的群友印象（新印象请用 qq_memory_append 添加）' }, 404);
          return true;
        }
        const im = st.memberImpressions[oldTarget];
        const newTarget = String(cleanNewExtra.target || oldTarget).trim().slice(0, 64);
        if (!newTarget || ['__proto__', 'constructor', 'prototype'].includes(newTarget)) { sendJson({ ok: false, error: '非法的群友名字' }, 400); return true; }
        if (newContent !== undefined) {
          im.traits = newContent.split(/[,，、]/).map((s) => s.trim()).filter(Boolean).slice(0, 20);
        }
        if (cleanNewExtra.interactionCount !== undefined) im.interactionCount = Math.max(0, Number(cleanNewExtra.interactionCount) || 0);
        if (newTarget !== oldTarget) delete st.memberImpressions[oldTarget];
        st.memberImpressions[newTarget] = im;
        // 与控制台/AI 的 append 路径保持一致：条目数上限 50，超了按 lastSeenAt 淘汰最旧，
        // 否则 memory-update 能无限塞名字（每次 1MB 请求 → 状态文件与每轮 prompt 一起膨胀）。
        const impressionEntries = Object.entries(st.memberImpressions);
        if (impressionEntries.length > 50) {
          impressionEntries.sort((a, b) => (Number(a[1]?.lastSeenAt) || 0) - (Number(b[1]?.lastSeenAt) || 0));
          for (let i = 0; i < impressionEntries.length - 50; i += 1) delete st.memberImpressions[impressionEntries[i][0]];
        }
      }
      ctx.saveSocialV2State();
      sendJson({ ok: true, key, category, memory: ctx.formatMemoryV2(st) });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/socialV2/memory') {
      const key = String(url.searchParams.get('key') ?? '').trim();
      const category = String(url.searchParams.get('category') ?? '').trim();
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('memory')) { sendJson({ ok: false, error: '工具未启用：qq_memory_query' }, 403); return true; }
      const st = ctx.getSocialV2State(key);
      const raw = {
        activeTopics: Array.isArray(st.activeTopics) ? st.activeTopics.slice(-20) : [],
        pendingThoughts: Array.isArray(st.pendingThoughts) ? st.pendingThoughts.filter((t) => !t.expiresAt || Date.now() < t.expiresAt).slice(-20) : [],
        memberImpressions: st.memberImpressions && typeof st.memberImpressions === 'object' ? st.memberImpressions : {}
      };
      if (category === 'activeTopic') {
        raw.pendingThoughts = [];
        raw.memberImpressions = {};
      } else if (category === 'pendingThought') {
        raw.activeTopics = [];
        raw.memberImpressions = {};
      } else if (category === 'memberImpression') {
        raw.activeTopics = [];
        raw.pendingThoughts = [];
      }
      sendJson({ ok: true, key, category, formatted: ctx.formatMemoryV2({ ...st, ...raw }), raw });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/memory-remove') {
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      const category = String(body.category ?? '').trim();
      const content = String(body.content ?? '').trim();
      const target = String(body.target ?? '').trim();
      if (!key || !category) { sendJson({ ok: false, error: 'key/category 不能为空' }, 400); return true; }
      if (!['activeTopic', 'pendingThought', 'memberImpression'].includes(category)) { sendJson({ ok: false, error: 'category 必须是 activeTopic / pendingThought / memberImpression' }, 400); return true; }
      if (category === 'memberImpression' && !target) { sendJson({ ok: false, error: 'memberImpression 需要 target 指定群友名字' }, 400); return true; }
      if (category === 'memberImpression' && ['__proto__', 'constructor', 'prototype'].includes(target)) { sendJson({ ok: false, error: '非法的群友名字' }, 400); return true; }
      if (category !== 'memberImpression' && !content) { sendJson({ ok: false, error: '该类别需要 content 指定要删除的记忆内容' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('memory')) { sendJson({ ok: false, error: '工具未启用：qq_memory_remove' }, 403); return true; }
      const st = ctx.getSocialV2State(key);
      if (category === 'activeTopic' && Array.isArray(st.activeTopics)) {
        st.activeTopics = st.activeTopics.filter((t) => String(t?.text ?? '') !== content);
      } else if (category === 'pendingThought' && Array.isArray(st.pendingThoughts)) {
        st.pendingThoughts = st.pendingThoughts.filter((t) => String(t?.text ?? '') !== content);
      } else if (category === 'memberImpression' && st.memberImpressions && typeof st.memberImpressions === 'object') {
        delete st.memberImpressions[target];
      }
      ctx.saveSocialV2State();
      sendJson({ ok: true, key, category, memory: ctx.formatMemoryV2(st) });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/memory-clear') {
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      const category = String(body.category ?? '').trim();
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (category && !['activeTopic', 'pendingThought', 'memberImpression'].includes(category)) { sendJson({ ok: false, error: 'category 必须是 activeTopic / pendingThought / memberImpression' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('memory')) { sendJson({ ok: false, error: '工具未启用：qq_memory_clear' }, 403); return true; }
      const st = ctx.getSocialV2State(key);
      if (!category || category === 'activeTopic') st.activeTopics = [];
      if (!category || category === 'pendingThought') st.pendingThoughts = [];
      if (!category || category === 'memberImpression') st.memberImpressions = {};
      ctx.saveSocialV2State();
      sendJson({ ok: true, key, category: category || 'all', memory: ctx.formatMemoryV2(st) });
      return true;
    }
    // ── 二代黑话学习（reserved2）：AI 查询/提交黑话候选 ─────────────────
    if (req.method === 'GET' && url.pathname === '/api/socialV2/slang/query') {
      const rawKey = String(url.searchParams.get('key') ?? '').trim();
      const key = typeof ctx.canonicalV2Key === 'function' ? (ctx.canonicalV2Key(rawKey) || rawKey) : rawKey;
      const q = String(url.searchParams.get('q') ?? '').trim().toLowerCase();
      const rawLimit = Number(url.searchParams.get('limit'));
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(500, Math.round(rawLimit)) : 200;
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('slangQuery')) { sendJson({ ok: false, error: '工具未启用：qq_slang_query' }, 403); return true; }
      const rawList = ctx.confirmedSlangListV2(key, { query: q, limit });
      const list = rawList.filter((e) => {
        if (!q) return true;
        const c = String(e?.content ?? '').toLowerCase();
        return c.includes(q)
          || (c.length >= 2 && q.includes(c))
          || String(e?.meaning ?? '').toLowerCase().includes(q)
          || String(e?.usage ?? '').toLowerCase().includes(q)
          || String(e?.example ?? '').toLowerCase().includes(q);
      });
      sendJson({
        ok: true,
        key,
        total: list.length,
        entries: list,
        block: buildSlangContext(list, Math.max(1, list.length), key, { disableRotation: true }),
      });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/slang/submit') {
      const body = await readBody();
      const rawKey = String(body.key ?? '').trim();
      const key = typeof ctx.canonicalV2Key === 'function' ? (ctx.canonicalV2Key(rawKey) || rawKey) : rawKey;
      const token = String(body.token ?? '').trim();
      const content = ctx.redactKnownTokensOnly(String(body.content ?? '')).trim();
      const context = ctx.redactKnownTokensOnly(String(body.context ?? '')).trim();
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('slangSubmit')) { sendJson({ ok: false, error: '工具未启用：qq_slang_submit' }, 403); return true; }
      if (ctx.cfg.slang?.enabled === false) { sendJson({ ok: false, error: '黑话学习已关闭（slang.enabled=false）' }, 403); return true; }
      if (!content) { sendJson({ ok: false, error: 'content 不能为空' }, 400); return true; }
      if (content.length > 50) { sendJson({ ok: false, error: '黑话词条过长（最多 50 字）' }, 400); return true; }
      if (!ctx.allowSlangSubmit(key)) { sendJson({ ok: false, error: '黑话提交过于频繁，请稍后再试' }, 429); return true; }
      const scope = ctx.canonicalV2Key(key);
      if (!scope) { sendJson({ ok: false, error: 'key 格式无效' }, 400); return true; }
      const existing = ctx.slangEntries.find((e) => e.content === content && normalizeSlangScope(e.scope) === scope);
      if (existing) {
        if (existing.status === SLANG_STATUS.CONFIRMED) {
          sendJson({ ok: true, duplicate: true, status: 'confirmed', entry: ctx.publicSlangEntry(existing) });
          return true;
        }
        if (existing.status === SLANG_STATUS.REJECTED) {
          sendJson({ ok: false, error: '该词已被管理员拒绝，如需重新收录请联系管理员' }, 403);
          return true;
        }
        // candidate：累计出现次数并追加语境证据
        existing.count = (Number(existing.count) || 0) + 1;
        if (context) {
          existing.evidence = mergeEvidence(existing.evidence, [{ key, sender: 'AI提交', text: context.slice(0, 200), time: Date.now() }]);
        }
        existing.updatedAt = new Date().toISOString();
        ctx.saveSlangStore();
        {
          const thresholds = Array.isArray(ctx.cfg.slang?.inferenceThresholds) ? ctx.cfg.slang.inferenceThresholds.map(Number).filter(Boolean) : [2, 4, 8];
          if (thresholds.includes(existing.count) && existing.count > (Number(existing.lastInferenceCount) || 0)) {
            ctx.maybeQueueSlangResearch([existing]);
          }
        }
        ctx.log(`[reserved2] AI 再次提交黑话候选「${content}」(${key})，累计 ${existing.count} 次`);
        sendJson({ ok: true, duplicate: true, status: 'candidate', entry: ctx.publicSlangEntry(existing) });
        return true;
      }
      const entry = createSlangEntry({
        content,
        source: 'ai',
        status: SLANG_STATUS.CANDIDATE,
        // 归属到提交它的那个会话：黑话的含义/语境来自该群聊天记录，不该注入别的会话。
        scope,
        evidence: context ? [{ key, sender: 'AI提交', text: context.slice(0, 200), time: Date.now() }] : []
      });
      ctx.slangEntries.push(entry);
      ctx.saveSlangStore();
      ctx.maybeQueueSlangResearch([entry]);
      ctx.log(`[reserved2] AI 提交黑话候选「${content}」(${key})`);
      ctx.appendActivity(`${key} [reserved2] AI 提交黑话候选：${content}${context ? '（附语境）' : ''}`);
      sendJson({ ok: true, entry: ctx.publicSlangEntry(entry) });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/authorize/read') {
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      const token = String(body.token ?? '').trim();
      const target = validateRouteSessionTarget(key, body.platform ?? body.channel, ctx);
      if (!target.ok) { sendJson({ ok: false, error: target.error }, target.status); return true; }
      if (!token || !ctx.agentTokenOk(key, token)) {
        // 空 token 一律拒绝：该端点对 agent 流量开放（见 startConsoleServer 里的
        // agent 白名单），而 MCP 的 agentApi 总是带着真实控制台令牌，
        // 所以「不传 token 就跳过校验」等于把它变成免鉴权端点。
        sendJson({ ok: false, error: token ? 'agent token 无效' : '缺少会话令牌；旧只读工具在需要令牌的模式下不可用，请改用带会话令牌的 v2 读工具' }, 403);
        return true;
      }
      const { kind, id, platform } = target;
      if (!ctx.modeAllowed(key, kind, id, ctx.cfg, ctx.currentMode, platform)) {
        sendJson({ ok: false, error: '当前模式不允许读取该会话' }, 403);
        return true;
      }
      sendJson({ ok: true, key });
      return true;
    }
    // ── 图片/表情查询端点（MCP qq_get_message_images 走这里） ────────────
    if (req.method === 'GET' && url.pathname === '/api/images/message') {
      const key = String(url.searchParams.get('key') ?? '').trim();
      const messageId = String(url.searchParams.get('messageId') ?? '').trim();
      const agentToken = String(req.headers['x-agent-token'] ?? '').trim();
      const target = validateRouteSessionTarget(key, url.searchParams.get('platform'), ctx);
      if (!target.ok) { sendJson({ ok: false, error: target.error }, target.status); return true; }
      if (!messageId) { sendJson({ ok: false, error: 'messageId 不能为空' }, 400); return true; }
      if (ctx.currentMode === 'reserved2' && !agentToken) {
        sendJson({ ok: false, error: 'reserved2 模式读取图片必须携带 agent token' }, 403);
        return true;
      }
      if (ctx.currentMode === 'chat' || ctx.currentMode === 'reserved') {
        sendJson({ ok: false, error: '一代 chat/reserved 模式图片已自动内联，按需图片工具仅 reserved2 模式可用' }, 403);
        return true;
      }
      if (agentToken && !ctx.agentTokenOk(key, agentToken)) {
        sendJson({ ok: false, error: 'agent token 无效' }, 403);
        return true;
      }
      const { kind, id, platform } = target;
      if (!ctx.modeAllowed(key, kind, id, ctx.cfg, ctx.currentMode, platform)) {
        sendJson({ ok: false, error: '当前模式不允许读取该会话' }, 403);
        return true;
      }
      if (agentToken && !ctx.v2ToolEnabled('getImages')) {
        sendJson({ ok: false, error: '工具未启用：qq_get_message_images' }, 403);
        return true;
      }
      if (!agentToken && ctx.currentMode === 'closed-agent' && !ctx.v2ToolEnabled('getImages')) {
        sendJson({ ok: false, error: '工具未启用：qq_get_message_images' }, 403);
        return true;
      }
      const media = ctx.findMessageMedia(key, messageId);
      let unreadSummary = null;
      const v2State = ctx.socialV2?.conversations?.get(key);
      if (v2State && Array.isArray(v2State.unread) && v2State.unread.length > 0) {
        const latestUnread = v2State.unread.slice(-5).map((m) => ({
          seq: m?.seq,
          sender: m?.sender || '',
          text: String(m?.text || m?.plain || '').slice(0, 120),
          time: m?.time || 0,
        }));
        const lastSeq = Number(v2State.unread[v2State.unread.length - 1]?.seq || v2State.lastUnreadSeq || 0);
        unreadSummary = {
          unreadCount: v2State.unread.length,
          readThroughSeq: lastSeq,
          latestUnread,
        };
      }
      if (!media.length) {
        sendJson({
          ok: true,
          messageId,
          media: [],
          images: [],
          ...(unreadSummary || {}),
          note: '该消息没有可读取的图片/表情元数据',
        });
        return true;
      }
      try {
        const images = await ctx.fetchMediaData(media, { sessionKey: target.key });
        const recentMsgText = Array.isArray(v2State?.recentMessages)
          ? v2State.recentMessages.filter((m) => m && !m.isSelf).slice(-3).map((m) => String(m.plain || m.text || '')).join('\n')
          : '';
        let selfReferenceImage = null;
        if (typeof ctx.getSelfAvatarThumbForSession === 'function') {
          try {
            selfReferenceImage = await ctx.getSelfAvatarThumbForSession(target.key, images, recentMsgText);
          } catch {}
        }
        sendJson({
          ok: true,
          messageId,
          media,
          images,
          ...(selfReferenceImage ? { selfReferenceImage } : {}),
          ...(unreadSummary || {}),
        });
      } catch (error) {
        ctx.log(`图片查询失败 ${key} ${messageId}: ${error?.message ?? error}`);
        sendJson({ ok: false, error: `图片查询失败：${error?.message ?? error}` }, 500);
      }
      return true;
    }
    // ── 原生视频/音频拉取与受控压缩端点（MCP qq_get_message_video / qq_get_message_audio 走这里） ─
    if (req.method === 'GET' && (url.pathname === '/api/images/video' || url.pathname === '/api/images/audio')) {
      const isVideo = url.pathname === '/api/images/video';
      const targetKind = isVideo ? 'video' : 'audio';
      const toolLabel = isVideo ? 'qq_get_message_video' : 'qq_get_message_audio';
      const key = String(url.searchParams.get('key') ?? '').trim();
      const messageId = String(url.searchParams.get('messageId') ?? '').trim();
      const mode = String(url.searchParams.get('mode') ?? 'native').trim().toLowerCase();
      const agentToken = String(req.headers['x-agent-token'] ?? '').trim();
      const target = validateRouteSessionTarget(key, url.searchParams.get('platform'), ctx);
      if (!target.ok) { sendJson({ ok: false, error: target.error }, target.status); return true; }
      if (!messageId) { sendJson({ ok: false, error: 'messageId 不能为空' }, 400); return true; }
      if (ctx.currentMode === 'reserved2' && !agentToken) {
        sendJson({ ok: false, error: `reserved2 模式读取${isVideo ? '视频' : '音频'}必须携带 agent token` }, 403);
        return true;
      }
      if (ctx.currentMode === 'chat' || ctx.currentMode === 'reserved') {
        sendJson({ ok: false, error: `一代 chat/reserved 模式禁止通过按需接口读取${isVideo ? '视频' : '音频'}` }, 403);
        return true;
      }
      if (agentToken && !ctx.agentTokenOk(key, agentToken)) {
        sendJson({ ok: false, error: 'agent token 无效' }, 403);
        return true;
      }
      const { kind, id, platform } = target;
      if (!ctx.modeAllowed(key, kind, id, ctx.cfg, ctx.currentMode, platform)) {
        sendJson({ ok: false, error: '当前模式不允许读取该会话' }, 403);
        return true;
      }
      if (agentToken && !ctx.v2ToolEnabled('getImages')) {
        sendJson({ ok: false, error: `工具未启用：${toolLabel}` }, 403);
        return true;
      }
      if (!agentToken && ctx.currentMode === 'closed-agent' && !ctx.v2ToolEnabled('getImages')) {
        sendJson({ ok: false, error: `工具未启用：${toolLabel}` }, 403);
        return true;
      }
      const mediaList = ctx.findMessageMedia(key, messageId).filter((m) => m?.kind === targetKind);
      if (!mediaList.length) {
        sendJson({ ok: true, messageId, [isVideo ? 'videos' : 'audios']: [], note: `该消息没有可读取的${isVideo ? '视频' : '音频/语音'}内容` });
        return true;
      }

      let transcript = '';
      const avBot = ctx.getBotForKey ? ctx.getBotForKey(target.key) : ctx.bot;
      if (!isVideo && avBot?.isConnected) {
        try {
          const ptt = await avBot.call('fetch_ptt_text', { message_id: String(messageId) }, { timeoutMs: 4000 });
          transcript = String(ptt?.text || ptt?.data?.text || '').trim().slice(0, 800);
        } catch {}
      }

      const cacheDir = path.join(ctx.STATE_DIR, 'media-cache');
      const results = [];
      for (let i = 0; i < Math.min(2, mediaList.length); i += 1) {
        const item = mediaList[i];
        try {
          const fetched = await ctx.fetchOneBotAvBuffer(item, { messageId, sessionKey: target.key });
          if (!fetched?.buffer) {
            results.push({ index: i + 1, ok: false, error: fetched?.error || '未能从 OneBot 获取媒体文件' });
            continue;
          }
          if (isVideo) {
            if (mode === 'grid') {
              const grid = await extractVideoStoryboardGrid({ buffer: fetched.buffer });
              results.push(grid.ok
                ? { index: i + 1, ok: true, mode: 'grid', mimeType: grid.mimeType, data: grid.data, bytes: grid.bytes }
                : { index: i + 1, ok: false, error: grid.error });
            } else {
              const prep = await prepareNativeVideoFile({ buffer: fetched.buffer, cacheDir });
              results.push(prep.ok
                ? { index: i + 1, ok: true, mode: 'native', filePath: prep.filePath, mimeType: prep.mimeType, bytes: prep.bytes, transcoded: prep.transcoded }
                : { index: i + 1, ok: false, error: prep.error });
            }
          } else {
            const prep = await prepareNativeAudioFile({ buffer: fetched.buffer, cacheDir });
            results.push(prep.ok
              ? { index: i + 1, ok: true, filePath: prep.filePath, mimeType: prep.mimeType, bytes: prep.bytes, transcoded: prep.transcoded }
              : { index: i + 1, ok: false, error: prep.error });
          }
        } catch (err) {
          results.push({ index: i + 1, ok: false, error: err?.message ?? String(err) });
        }
      }
      sendJson({
        ok: true,
        messageId,
        ...(transcript ? { transcript } : {}),
        [isVideo ? 'videos' : 'audios']: results,
      });
      return true;
    }

    // ── 统一发送端点（MCP 旧发送工具也走这里） ───────────────────────────
    if (req.method === 'POST' && (url.pathname === '/api/send/group' || url.pathname === '/api/send/private' || url.pathname === '/api/send/reply')) {
      const body = await readBody();
      const headerTok = String(req.headers['x-agent-token'] ?? '').trim();
      const bodyTok = String(body.token ?? '').trim();
      if (headerTok && bodyTok && headerTok !== bodyTok) {
        sendJson({ ok: false, error: 'agent token 与请求体 token 不一致' }, 403);
        return true;
      }
      const token = headerTok || bodyTok;
      const isAgentTraffic = Boolean(token) || req.headers['x-agent-call'] !== undefined;
      const isPrivate = url.pathname === '/api/send/private';
      const isReply = url.pathname === '/api/send/reply';
      const targetId = isPrivate ? String(body.userId ?? '').trim() : String(body.groupId ?? '').trim();
      const message = ctx.unquoteJsonString(String(body.message ?? '').trim());
      const replyToMessageId = body.replyToMessageId;
      const atUserId = body.atUserId ?? null;
      const rawKey = String(body.key ?? '').trim() || (isPrivate ? `private:${targetId}` : `group:${targetId}`);
      const key = typeof ctx.canonicalV2Key === 'function' ? (ctx.canonicalV2Key(rawKey) || rawKey) : rawKey;
      // 安全边界：发送工具只允许在 closed-agent（管理员私聊）或 reserved2（二代 AI 带会话令牌）下使用；
      // chat/reserved 的自动转发已覆盖正常回复，MCP 发送工具不应成为 prompt injection 的越权出口。
      if (ctx.currentMode === 'chat' || ctx.currentMode === 'reserved') {
        sendJson({ ok: false, error: '发送工具仅限 closed-agent / reserved2 模式使用' }, 403);
        return true;
      }
      if (isAgentTraffic && ctx.socialV2.paused) {
        sendJson({ ok: false, error: 'AI 已暂停，当前不允许执行发送工具' }, 403);
        return true;
      }
      if (isAgentTraffic && ctx.currentMode === 'reserved2' && ctx.cfg.socialV2?.enabled === false) {
        sendJson({ ok: false, error: '二代模式已关闭，当前不允许执行发送工具' }, 403);
        return true;
      }
      if (!targetId || !message) { sendJson({ ok: false, error: '目标 id 和 message 不能为空' }, 400); return true; }
      if (isPrivate && atUserId) { sendJson({ ok: false, error: '私聊不需要 @' }, 400); return true; }
      if (isReply && (replyToMessageId === undefined || replyToMessageId === null || String(replyToMessageId).trim() === '')) {
        sendJson({ ok: false, error: 'replyToMessageId 不能为空' }, 400);
        return true;
      }
      if (ctx.currentMode === 'reserved2' && !token) { sendJson({ ok: false, error: 'reserved2 模式发送必须携带 agent token' }, 403); return true; }
      if (token && !ctx.agentTokenOk(key, token)) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      const flag = isPrivate ? 'sendPrivate' : (isReply ? 'reply' : 'sendGroup');
      if (token && !ctx.v2ToolEnabled(flag)) { sendJson({ ok: false, error: `工具未启用：${flag}` }, 403); return true; }
      if (ctx.shouldBlockSilentReply(key)) {
        sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403);
        return true;
      }
      const target = validateRouteSessionTarget(key, body.platform ?? body.channel, ctx);
      if (!target.ok) { sendJson({ ok: false, error: target.error }, target.status); return true; }
      const { kind, id, platform } = target;
      if (!ctx.modeAllowed(key, kind, id, ctx.cfg, ctx.currentMode, platform)) {
        sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
        return true;
      }
      if (kind === 'group') {
        const pTxt = ctx.botPermissions.evaluate({ action: 'sendText', actorRole: 'autonomous', groupId: String(id), sessionKey: key, commit: true });
        if (!pTxt.allowed) { sendJson({ ok: false, error: pTxt.reason }, 403); return true; }
        if (atUserId !== undefined && atUserId !== null && String(atUserId).trim() !== '') {
          const pAt = ctx.botPermissions.evaluate({ action: 'atMention', actorRole: 'autonomous', groupId: String(id), sessionKey: key, atCount: 1, commit: true });
          if (!pAt.allowed) { sendJson({ ok: false, error: pAt.reason }, 403); return true; }
        }
      }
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
      const sendCfg = ctx.cfg.socialV2?.send ?? {};
      const maxChars = Math.max(1, Number(sendCfg.maxMessageChars) || 500);
      if (message.length > maxChars) { sendJson({ ok: false, error: `单条消息不能超过 ${maxChars} 字` }, 400); return true; }
      const msgGuard = evaluateReplyGuard(message, {
        shouldAudit: ctx.shouldAuditKey ? ctx.shouldAuditKey(key) : true,
        hasKnownTokenFragment: ctx.hasKnownTokenFragment,
      });
      if (!msgGuard.allowed || SENSITIVE_RE.test(message)) { sendJson({ ok: false, error: '消息含敏感信息或内部协议泄露，已阻止发送' }, 403); return true; }
      // st/now 必须声明在 try **之外**：下面的 catch 要用它们回滚预占的发送额度。
      // 写在 try 里时 catch 拿到的是块作用域外的名字 ⇒ ReferenceError（send-burst
      // 曾整段踩过同型问题，见体检报告 #1 / R2）。后果不是"少一行日志"，而是
      // 失败响应变成「st is not defined」、额度不回滚（接下来一分钟全是假 429），
      // 且部分成功的已发消息不会被记进 recentMessages。
      const st = ctx.getSocialV2State(key);
      const now = Date.now();
      try {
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
        const sentMessages = await ctx.sendMessagesV2(key, [message], [], actualReplyToMessageId, atUserId);
        ctx.recordSentMessagesV2(key, sentMessages);
        st.lastAiReplyAt = now;
        st.lastActionAt = now;
        st.wakeConfig.noActionCount = 0;
        ctx.saveSocialV2State();
        ctx.log(`[send] ${url.pathname} ${key}: 成功 ${sentMessages.length}/1 条`);
        ctx.appendActivity(`${key} [send] 成功 ${sentMessages.length}/1 条：${message.slice(0, 80)}`);
        if (sentMessages.length > 0) ctx.scheduleReplyCheckV2(key);
        sendJson({ ok: true, key, sent: sentMessages.length, failed: sentMessages.length ? 0 : 1, quoted: quotedInfo });
      } catch (error) {
        if (error?.sent?.length) {
          ctx.recordSentMessagesV2(key, error.sent);
          ctx.log(`[send] ${url.pathname} ${key} 部分成功 ${error.sent.length}/1 条，已记录已发消息`);
        }
        // 失败/未发出的消息回滚预占的发送额度，避免假 429。
        const sentCount = Array.isArray(error?.sent) ? error.sent.length : 0;
        const failedCount = Math.max(0, 1 - sentCount);
        for (let i = 0; i < failedCount; i++) {
          const idx = st.sendTimes.indexOf(now);
          if (idx >= 0) st.sendTimes.splice(idx, 1);
        }
        if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
        ctx.saveSocialV2State();
        sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
      }
      return true;
    }

    // ── AGY 每日日程查询与临时调整（MCP qq_schedule_view / qq_schedule_adjust） ──
    if (req.method === 'GET' && url.pathname === '/api/socialV2/schedule-view') {
      const key = String(url.searchParams.get('key') ?? '').trim();
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) {
        sendJson({ ok: false, error: 'agent token 无效' }, 403);
        return true;
      }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) {
        sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
        return true;
      }
      if (!ctx.agyDailySchedule) {
        sendJson({ ok: false, error: 'AGY 每日日程引擎未初始化' }, 503);
        return true;
      }
      const dayArg = String(url.searchParams.get('day') || 'today').trim().toLowerCase();
      const offset = dayArg === 'tomorrow' ? 1 : (dayArg === 'yesterday' ? -1 : 0);
      const targetInfo = getBeijingParts(Date.now(), offset);
      const dayData = offset === 0
        ? ctx.agyDailySchedule.getCurrentSlot()
        : { enabled: ctx.agyDailySchedule.getConfig().enabled, date: targetInfo.dateStr, weekday: targetInfo.weekdayLabel, day: ctx.agyDailySchedule.getDay(targetInfo.dateStr) };
      sendJson({ ok: true, requestedDay: dayArg, ...dayData });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/socialV2/schedule-adjust') {
      const body = await readBody();
      const key = String(body?.key ?? '').trim();
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      const agentTok = String(req.headers['x-agent-token'] ?? '').trim();
      if (req.headers['x-agent-call'] !== undefined || req.headers['x-agent-token'] !== undefined) {
        if (!agentTok || !ctx.agentTokenOk(key, agentTok)) {
          sendJson({ ok: false, error: 'agent token 无效' }, 403);
          return true;
        }
        if (!ctx.v2SessionAllowed(key)) {
          sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
          return true;
        }
        const ownerOk = typeof ctx.isOwnerAgentToken === 'function'
          ? ctx.isOwnerAgentToken(agentTok)
          : Boolean(ctx.isOwnerSessionKey?.(key));
        if (!ownerOk) {
          sendJson({ ok: false, error: '仅允许主人私聊或控制台调整每日日程' }, 403);
          return true;
        }
      }
      if (!ctx.agyDailySchedule) {
        sendJson({ ok: false, error: 'AGY 每日日程引擎未初始化' }, 503);
        return true;
      }
      try {
        const res = ctx.agyDailySchedule.adjustCurrentOrUpcoming({
          dateStr: body?.date,
          start: body?.start,
          end: body?.end,
          activity: body?.activity,
          scene: body?.scene,
          outfit: body?.outfit,
          outfitNote: body?.outfitNote,
          props: body?.props,
          withWhom: body?.withWhom,
          mood: body?.mood,
          reason: body?.reason,
        });
        sendJson(res);
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
      }
      return true;
    }

    return false;
  };
}
