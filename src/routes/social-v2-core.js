import {
  MAX_CUSTOM_PRESETS,
  VALID_SOCIAL_V2_PRESETS,
  clonePlainJson,
  createSocialV2RouteHelpers,
  isPlainObj,
  isValidSocialV2ActivePreset,
  parseOptionalFiniteNumber,
  parseRouteMessagesList,
} from './social-v2-route-helpers.js';
import { createSocialV2WakeAndWaitRoutes } from './social-v2-wake-and-wait.js';
import { buildAssistantStickerRecord, hasRecentCrossChannelEcho, prepareOutboundV2Messages, raceAutoVoiceWithTimeout, resolveAutoVoiceTimeoutMs } from '../bridge/outbound-reply-pipeline.js';
/**
 * 二代自主社交核心配置、读写、主动唤醒与文字/表情交互 HTTP 路由模块 (src/routes/social-v2-core.js)
 */
import path from 'node:path';
import { normalizeAffectionConfig } from '../affection-system.js';
import { normalizeTrpgConfig } from '../trpg-dice.js';
import { normalizeFactCheckConfig } from '../fact-check.js';
import { normalizeMaxConcurrentTurns } from '../agy-client.js';
import { resolveCodexBinary } from '../codex-imagegen.js';
import {
  DEFAULT_SMART_CHIME_CONFIG,
  normalizeGroupWelcomeConfig,
  normalizeLongForwardConfig,
  normalizeRepeatChainConfig,
  normalizeSmartChimeConfig,
  pickContextualAutoSticker,
  shouldConvertReplyToAutoVoice,
} from '../group-enhancements.js';
import { truncateText } from '../md-to-plain.js';
import { maskTtsConfig, normalizeTtsConfig } from '../tts-engine.js';
import { SENSITIVE_RE } from '../sensitive.js';
import { evaluateReplyGuard, evaluateScopedMcpAccess } from '../v2-hybrid-speedup.js';
import { buildSlangContext } from '../slang-learner.js';
import {
  buildStickerContext,
  buildStickerStrategyHint,
  evaluateStickerTurnGate,
  filterStickerEntries,
  normalizeDisabledPacks,
  normalizeStickerSendProbability,
} from '../sticker-lib.js';
import {
  DEFAULT_KAOMOJI_CONFIG,
  normalizeKaomojiConfig,
  evaluateKaomojiTurnGate,
  buildKaomojiPromptLine,
  pickKaomojiSample,
  replaceKaomojiPlaceholders,
  stripKaomojiPlaceholders,
  stripKaomojiFromText,
} from '../kaomoji-lib.js';
import {
  parsePlatformKey,
  isPrivateSessionKey,
  validateRouteSessionTarget,
} from '../platform-key.js';
import {
  DEFAULT_OWNER_PROACTIVE_SCHEDULE,
  normalizeOwnerProactiveSchedule,
  stripHiddenProactiveTags,
} from '../owner-proactive.js';
import {
  DEFAULT_MUSIC_CONFIG,
  normalizeMusicConfig,
} from '../music-client.js';
import { normalizeIdentityLinks } from '../identity-links.js';
import { executeOneBotPoke, resolveGroupPokeTargetUid } from '../onebot-client.js';
import {
  buildProviderMemoryBlock,
  buildProviderPersonaBlock,
} from '../owner-context.js';


function parseSnapshotMessageId(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^-?\d+$/.test(value))) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : null;
}

function parseSnapshotContextCount(raw) {
  const value = raw === null ? 6 : Number(raw);
  return Math.min(20, Math.max(0, Number.isFinite(value) ? Math.round(value) : 6));
}

function formatSnapshotHistoryItem(msg) {
  const id = parseSnapshotMessageId(msg.messageId);
  return {
    messageId: id === null ? null : String(id),
    userId: String(msg.userId ?? ''),
    nickname: String(msg.sender ?? '').slice(0, 40),
    text: String(msg.plain ?? msg.text ?? '').slice(0, 280),
    isSelf: Boolean(msg.isSelf),
    createdAt: Number(msg.time) || 0,
  };
}

/**
 * 创建二代自主社交核心配置、读写、唤醒控制与交互路由处理器。
 * @param {object} ctx - 共享桥接上下文
 */

export function createSocialV2CoreRoutes(ctx) {
  const handleWakeAndWaitRoutes = createSocialV2WakeAndWaitRoutes(ctx);

  const {
    canonicalSessionKey,
    normalizeSessionHintOverridesMap,
    normalizeSessionWakeOverridesMap,
    parseTriStateHintValue,
    resolveEffectiveSessionHints,
    mergeBaseSocialV2,
    buildCustomPresetSnapshot,
    resolveNormalizedCustomPresets,
    syncRuntimeWakeAndProactiveV2,
    resolveAffectionTargetFromSession,
  } = createSocialV2RouteHelpers(ctx);

  return async function handleSocialV2CoreRoutes(req, res, url, helpers) {
    if (await handleWakeAndWaitRoutes(req, res, url, helpers)) return true;
    const { readBody, sendJson } = helpers;
    if (req.method === 'GET' && url.pathname === '/api/socialV2/prompt') {
      const key = String(url.searchParams.get('key') ?? '').trim();
      const rawSection = String(url.searchParams.get('section') ?? 'all').trim().toLowerCase();
      const section = ['all', 'role', 'config', 'memory'].includes(rawSection) ? rawSection : 'all';
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('getPrompt')) { sendJson({ ok: false, error: '工具未启用：qq_get_prompt' }, 403); return true; }
      const st = ctx.getSocialV2State(key);
      const roleState = ctx.readRoleState();
      const providerActive = Boolean(ctx.ownerContext?.isTargetKey?.(key));
      const providerCtx = providerActive ? ctx.ownerContext.getLatestContext(key) : null;
      const effectiveRole = providerActive
        ? (providerCtx?.name || 'Provider')
        : (typeof ctx.resolveSessionRole === 'function'
          ? ctx.resolveSessionRole(key)
          : (roleState.role ?? null));
      const effectiveRoleHint = providerActive
        ? (providerCtx ? buildProviderPersonaBlock(providerCtx) : '')
        : (ctx.currentMode === 'reserved2' ? ctx.currentRoleHintV2(key) : ctx.currentRoleHint(key));
      const effectiveMemory = providerActive
        ? (providerCtx ? buildProviderMemoryBlock(providerCtx) : '')
        : ctx.formatMemoryV2(st);
      const scopedStForPart = providerActive && providerCtx
        ? { ...st, recentMessages: ctx.ownerContext.filterMessagesForScope(key, st.recentMessages, providerCtx.scopeId) }
        : st;
      const effectiveParticipation = ctx.formatParticipationV2(scopedStForPart, key);
      const selfInfo = {
        nickname: ctx.selfDisplayName || null,
        userId: ctx.selfUserId || null,
        line: ctx.selfIdentityTextV2().trim() || null
      };
      if (section === 'role') {
        sendJson({
          ok: true,
          key,
          section: 'role',
          time: new Date().toISOString(),
          self: selfInfo,
          role: {
            name: effectiveRole,
            hint: effectiveRoleHint,
          },
        });
        return true;
      }
      if (section === 'memory') {
        sendJson({
          ok: true,
          key,
          section: 'memory',
          time: new Date().toISOString(),
          memory: effectiveMemory,
          participation: effectiveParticipation,
        });
        return true;
      }
      const toolMap = {
        getPrompt: 'qq_get_prompt',
        getUnread: 'qq_get_unread_messages',
        getRecent: 'qq_get_recent_messages',
        socialState: 'qq_social_state',
        sendGroup: 'qq_send_group_message',
        sendPrivate: 'qq_send_private_message',
        reply: 'qq_reply',
        sendBurst: 'qq_send_burst',
        sendMessage: 'qq_send_message',
        waitMessages: 'qq_wait_for_messages',
        feedback: 'qq_report_feedback',
        getMyRecent: 'qq_get_my_recent_messages',
        getMessageDetail: 'qq_get_message_detail',
        getActiveMembers: 'qq_get_active_members',
        setWakeConfig: 'qq_set_wake_config',
        markRead: 'qq_mark_read',
        memory: 'qq_memory_append / qq_memory_query / qq_memory_remove / qq_memory_clear',
        slangQuery: 'qq_slang_query',
        slangSubmit: 'qq_slang_submit',
        getImages: 'qq_get_message_images',
        getForwardMsg: 'qq_get_forward_msg',
        sendPoke: 'qq_send_poke',
        reactEmoji: 'qq_react_emoji',
        recallMessage: 'qq_recall_message',
        listStickers: 'qq_list_stickers',
        getStickerImage: 'qq_get_sticker_image',
        sendSticker: 'qq_send_sticker',
        setStickerRemark: 'qq_set_sticker_remark',
        stickerNote: 'qq_sticker_note',
        collectSticker: 'qq_collect_sticker',
        getSelfImage: 'qq_get_self_image',
        sendSelfImage: 'qq_send_self_image',
        sendGeneratedImage: 'qq_send_generated_image',
        sendWebImage: 'qq_send_web_image',
        ...((() => {
          const stCfg = ctx.refImageStore?.getStudioConfig?.({ maskSecret: false });
          const hasExtImg = (stCfg?.provider === 'openai-compat' && Boolean(stCfg.apiKey))
            || (stCfg?.provider === 'comfyui' && Boolean(stCfg.comfyuiBaseUrl));
          return (hasExtImg || resolveCodexBinary()) ? { codexGenerateImage: 'qq_codex_generate_image' } : {};
        })()),
        sendVoice: 'qq_send_voice / qq_list_voices',
        reminders: 'qq_reminder_add / qq_reminder_list / qq_reminder_remove',
        music: 'music_listen / music_search / qq_share_music'
      };
      const tools = ctx.cfg.socialV2?.tools ?? {};
      const stickerToolFlags = new Set(['listStickers', 'getStickerImage', 'sendSticker', 'setStickerRemark', 'stickerNote', 'collectSticker']);
      const enabledTools = [];
      for (const [flag, name] of Object.entries(toolMap)) {
        if (tools[flag] !== false && !(stickerToolFlags.has(flag) && !ctx.stickerEnabled())) enabledTools.push(name);
      }
      if (section === 'config') {
        sendJson({
          ok: true,
          key,
          section: 'config',
          time: new Date().toISOString(),
          self: selfInfo,
          roleName: effectiveRole,
          recommended: ctx.cfg.socialV2?.provideRecommendations === false ? null : {
            wake: ctx.cfg.socialV2?.wake ?? {},
            send: ctx.cfg.socialV2?.send ?? {},
            wait: ctx.cfg.socialV2?.wait ?? {},
            proactive: ctx.cfg.socialV2?.proactive ?? {}
          },
          enabledTools,
          replyTiming: ctx.replyTimingV2(st),
          unreadCount: st.unread.length,
          recentCount: st.recentMessages.length,
          currentWakeConfig: st.wakeConfig,
          wakeSafety: ctx.computeWakeSafetyV2(st.wakeConfig),
        });
        return true;
      }
      // 让 prompt 里的表情摘要尽量新鲜：按 TTL 同步一次 QQ 收藏表情（失败不阻塞）。
      if (ctx.cfg.socialV2?.sticker?.enabled !== false) {
        try { await ctx.syncStickerLibrary(false); } catch {}
      }
      const promptContextQuery = typeof ctx.extractContextQueryV2 === 'function'
        ? ctx.extractContextQueryV2(st)
        : [...(Array.isArray(st?.unread) ? st.unread : []), ...(Array.isArray(st?.recentMessages) ? st.recentMessages.slice(-6) : [])]
            .filter((m) => m && !m.isSelf)
            .map((m) => String(m.plain || m.text || '').trim())
            .filter(Boolean)
            .join(' ');
      const slangList = (ctx.confirmedSlangListV2(key, { contextQuery: promptContextQuery }) || [])
        .slice(0, 15)
        .map((e) => ({ content: e?.content || '', meaning: e?.meaning || '', usage: e?.usage || '' }));
      sendJson({
        ok: true,
        key,
        section: 'all',
        time: new Date().toISOString(),
        // 机器人自己的身份：agent 需要它才能把「@樰」对到自己身上（issue #29）。
        self: selfInfo,
        role: { name: effectiveRole, hint: effectiveRoleHint },
        recommended: ctx.cfg.socialV2?.provideRecommendations === false ? null : {
          wake: ctx.cfg.socialV2?.wake ?? {},
          send: ctx.cfg.socialV2?.send ?? {},
          wait: ctx.cfg.socialV2?.wait ?? {},
          proactive: ctx.cfg.socialV2?.proactive ?? {}
        },
        enabledTools,
        replyTiming: ctx.replyTimingV2(st),
        unreadCount: st.unread.length,
        recentCount: scopedStForPart.recentMessages.length,
        currentWakeConfig: st.wakeConfig,
        wakeSafety: ctx.computeWakeSafetyV2(st.wakeConfig),
        memory: effectiveMemory,
        participation: effectiveParticipation,
        slang: {
          enabled: ctx.cfg.slang?.enabled !== false,
          entries: slangList,
          block: buildSlangContext(ctx.slangEntries, ctx.cfg.slang?.injectMax ?? 8, key, { contextQuery: promptContextQuery })
        },
        stickers: (() => {
          const stickerAllowed = ctx.cfg.socialV2?.sticker?.enabled !== false;
          const stickerGate = stickerAllowed
            ? evaluateStickerTurnGate(st, ctx.cfg.socialV2?.sticker?.sendProbability)
            : { allowed: false, probability: 0 };
          if (stickerAllowed && !stickerGate.allowed) {
            return {
              enabled: false,
              blockedByProbability: true,
              probability: stickerGate.probability,
              total: 0,
              context: '',
              strategy: '本轮已按控制台表情包发送概率限制设为纯文字回合，请勿调用表情工具。',
            };
          }
          const visibleEntries = typeof ctx.getVisibleStickerEntries === 'function'
            ? ctx.getVisibleStickerEntries(ctx.stickerEntries, key)
            : filterStickerEntries(ctx.stickerEntries, { includeBuiltin: ctx.cfg.socialV2?.sticker?.includeBuiltinStickers !== false, currentKey: key });
          return {
            enabled: stickerAllowed,
            probability: stickerGate.probability,
            total: visibleEntries.length,
            context: ctx.cfg.socialV2?.sticker?.includeInPrompt !== false
              ? buildStickerContext(visibleEntries, ctx.cfg.socialV2?.sticker?.promptMaxStickers ?? 8, key, {
                includeBuiltin: ctx.cfg.socialV2?.sticker?.includeBuiltinStickers !== false,
              })
              : '',
            strategy: ctx.cfg.socialV2?.sticker?.includeInPrompt !== false ? buildStickerStrategyHint(stickerGate.probability) : '',
          };
        })(),
        kaomoji: (() => {
          const kaomojiGate = evaluateKaomojiTurnGate(st, ctx.cfg.socialV2?.kaomoji);
          return {
            enabled: kaomojiGate.enabled,
            allowed: kaomojiGate.allowed,
            probability: kaomojiGate.probability,
            hint: buildKaomojiPromptLine(kaomojiGate),
          };
        })(),
        // 语音库摘要：让 AI 一开始就知道有哪些语音可发（真发之前用 qq_list_voices 看详情）。
        voices: ctx.cfg.socialV2?.voice?.enabled === false ? { enabled: false } : {
          enabled: true,
          total: ctx.voiceLibrary().length,
          names: ctx.voiceLibrary().slice(0, 12).map((v) => v.name),
          maxSeconds: ctx.voiceCfg().maxSeconds,
          hint: '可用 qq_list_voices 查看语音库，再用 qq_send_voice 把其中一个当语音发出去'
        }
      });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/socialV2/unread') {
      const key = String(url.searchParams.get('key') ?? '').trim();
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 30));
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('getUnread')) { sendJson({ ok: false, error: '工具未启用：qq_get_unread_messages' }, 403); return true; }
      const afterRaw = url.searchParams.get('afterSeq');
      const afterSeq = afterRaw === null ? null : Number(afterRaw);
      if (afterRaw !== null && (!/^\d+$/.test(afterRaw) || !Number.isSafeInteger(afterSeq) || afterSeq < 0)) {
        sendJson({ ok: false, error: 'afterSeq 必须是非负安全整数；从最早未读开始请传 0' }, 400);
        return true;
      }
      const st = ctx.getSocialV2State(key);
      // Preserve the old tail read by default; cursor paging lets a backlog
      // larger than one response be read completely, even outside recent.
      const messages = afterSeq === null ? st.unread.slice(-limit)
        : st.unread.filter((m) => Number.isSafeInteger(m.seq) && m.seq > afterSeq).slice(0, limit);
      const readThroughSeq = req.headers['x-agent-token'] ? ctx.noteModelMessagesV2(st, messages) : ctx.readThroughSeqV2(st);
      sendJson({ ok: true, key, unreadCount: st.unread.length, messages, readThroughSeq });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/socialV2/recent') {
      const key = String(url.searchParams.get('key') ?? '').trim();
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 20));
      const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('getRecent')) { sendJson({ ok: false, error: '工具未启用：qq_get_recent_messages' }, 403); return true; }
      const st = ctx.getSocialV2State(key);
      const start = Math.max(0, st.recentMessages.length - offset - limit);
      const end = Math.max(0, st.recentMessages.length - offset);
      const messages = st.recentMessages.slice(start, end);
      const readThroughSeq = req.headers['x-agent-token'] ? ctx.noteModelMessagesV2(st, messages) : ctx.readThroughSeqV2(st);
      sendJson({ ok: true, key, messages, readThroughSeq });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/socialV2/history-search') {
      const key = String(url.searchParams.get('key') ?? '').trim();
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('getRecent')) { sendJson({ ok: false, error: '工具未启用：qq_get_recent_messages' }, 403); return true; }
      const q = String(url.searchParams.get('q') ?? url.searchParams.get('query') ?? '').trim();
      const sender = String(url.searchParams.get('sender') ?? '').trim();
      const userId = String(url.searchParams.get('userId') ?? '').trim();
      const daysAgo = Number(url.searchParams.get('daysAgo')) || 0;
      let afterTs = Number(url.searchParams.get('afterTs')) || 0;
      if (!afterTs && daysAgo > 0) {
        afterTs = Date.now() - Math.min(365, Math.max(0.01, daysAgo)) * 86_400_000;
      }
      const beforeTs = Number(url.searchParams.get('beforeTs')) || 0;
      const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 15));
      const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
      const result = ctx.sqliteMemory.searchHistory({
        scope: key,
        query: q,
        sender,
        userId,
        afterTs,
        beforeTs,
        limit,
        offset,
      });
      sendJson(result, result?.ok === false ? 400 : 200);
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/socialV2/history-context') {
      const key = String(url.searchParams.get('key') ?? '').trim();
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('getRecent')) { sendJson({ ok: false, error: '工具未启用：qq_get_recent_messages' }, 403); return true; }
      const eventId = Number(url.searchParams.get('eventId')) || 0;
      const rawBefore = url.searchParams.get('before');
      const rawAfter = url.searchParams.get('after');
      const rawMessageId = url.searchParams.get('messageId');
      if (rawMessageId !== null) {
        const messageId = parseSnapshotMessageId(rawMessageId);
        if (messageId === null) {
          sendJson({ ok: false, error: 'messageId 必须是安全整数或整数字符串', items: [] }, 400);
          return true;
        }
        const parsed = parsePlatformKey(key);
        // 裸 key 只有明确解析为 QQ 时才做快照匹配，不把同号的微信会话当作 QQ。
        const resolved = parsed && !parsed.explicit ? ctx.resolveSessionPlatform?.(parsed.bareKey) : null;
        if (parsed?.platform === 'qq' || (resolved?.ok && !resolved.ambiguous && resolved.platform === 'qq')) {
          const recent = ctx.getSocialV2State(key).recentMessages;
          const scoped = ctx.ownerContext?.isTargetKey?.(key)
            ? ctx.ownerContext.filterMessagesForScope(key, recent)
            : recent;
          const visible = Array.isArray(scoped) ? scoped.filter((msg) => msg && !msg.recalled) : [];
          const anchor = visible.findLastIndex((msg) => parseSnapshotMessageId(msg.messageId) === messageId);
          if (anchor !== -1) {
            const before = parseSnapshotContextCount(rawBefore);
            const after = parseSnapshotContextCount(rawAfter);
            // QQ messageId 与 SQLite eventId 独立。只返回授权快照里的文本窗口，
            // 不猜数据库 id，也不返回媒体路径等运行时字段。
            const items = visible.slice(Math.max(0, anchor - before), anchor + after + 1).map(formatSnapshotHistoryItem);
            sendJson({ ok: true, scope: key, source: 'recent', anchorMessageId: String(messageId), items });
            return true;
          }
        }
        if (eventId <= 0) {
          sendJson({
            ok: false,
            error: 'message_not_found_in_scope',
            hint: '当前 QQ 会话的最近快照中找不到这条消息，可用 qq_search_history 搜索更早的聊天，再用返回的 eventId 查询。',
            items: [],
          }, 404);
          return true;
        }
      }
      if (eventId > 0) {
        const result = ctx.sqliteMemory.getHistoryContext({
          scope: key,
          eventId,
          before: rawBefore === null ? 6 : Number(rawBefore),
          after: rawAfter === null ? 6 : Number(rawAfter),
        });
        sendJson(result, result?.ok === false ? 404 : 200);
        return true;
      }
      const beforeId = Number(url.searchParams.get('beforeId')) || 0;
      const beforeTs = Number(url.searchParams.get('beforeTs')) || 0;
      const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 20));
      const result = ctx.sqliteMemory.listHistoryPage({
        scope: key,
        beforeId,
        beforeTs,
        limit,
      });
      sendJson(result, result?.ok === false ? 400 : 200);
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/send-burst') {
      const body = await readBody();
      const rawKey = String(body.key ?? '').trim();
      const key = typeof ctx.canonicalV2Key === 'function' ? (ctx.canonicalV2Key(rawKey) || rawKey) : rawKey;
      let messages = parseRouteMessagesList(body.messages);
      const replyToMessageId = body.replyToMessageId;
      const optKaomoji = typeof body.kaomoji === 'string' ? body.kaomoji.trim() : '';
      if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
        sendJson({ ok: false, error: 'qq_send_burst 暂不支持引用，请使用 qq_reply' }, 400);
        return true;
      }
      if (!key || !messages.length) {
        sendJson({ ok: false, error: 'key 和 messages 不能为空' }, 400);
        return true;
      }
      const sendCfgBurst = ctx.cfg.socialV2?.send ?? {};
      if (sendCfgBurst.burstEnabled === false && messages.length > 1) {
        sendJson({ ok: false, error: '已禁用多条发送，请合并为一条消息' }, 403);
        return true;
      }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token']) {
        const boundIdent = typeof ctx.resolveAgentTokenIdentity === 'function' ? ctx.resolveAgentTokenIdentity(req.headers['x-agent-token']) : null;
        const scopeCheck = evaluateScopedMcpAccess({
          boundKey: boundIdent?.key || '',
          requestedKey: key,
          toolName: 'qq_send_burst',
          scopedReadOnlyMcp: ctx.cfg.socialV2?.fastPath?.scopedReadOnlyMcp === true,
          canonicalizeKey: ctx.canonicalV2Key,
        });
        if (!scopeCheck.allowed) { sendJson({ ok: false, error: scopeCheck.reason, code: scopeCheck.code }, scopeCheck.status); return true; }
      }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('sendBurst')) { sendJson({ ok: false, error: '工具未启用：qq_send_burst' }, 403); return true; }
      if (ctx.currentMode !== 'reserved2') {
        sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403);
        return true;
      }
      if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: 'reserved2 模式发送必须携带 agent token' }, 403); return true; }
      const target = validateRouteSessionTarget(key, body.platform ?? body.channel, ctx);
      if (!target.ok) {
        sendJson({ ok: false, error: target.error }, target.status);
        return true;
      }
      const { kind, id, platform } = target;
      if (!ctx.modeAllowed(key, kind, id, ctx.cfg, ctx.currentMode, platform)) {
        sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
        return true;
      }
      if (ctx.shouldBlockSilentReply(key)) {
        sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403);
        return true;
      }
      const stBurst = ctx.getSocialV2State(key);
      const prepBurst = prepareOutboundV2Messages({
        rawMessages: messages,
        optKaomoji,
        st: stBurst,
        socialV2Cfg: ctx.cfg.socialV2 ?? {},
        hasKnownTokenFragment: ctx.hasKnownTokenFragment,
        onRawSleepTag: () => ctx.onOwnerRawSleepTagV2?.(key),
        onRoleDiaryTags: (tags) => ctx.sqliteMemory?.applyRoleBondTagsForSession?.(key, tags),
      });
      if (!prepBurst.ok) { sendJson({ ok: false, error: prepBurst.error }, prepBurst.status || 400); return true; }
      if (kind === 'group') {
        const pText = ctx.botPermissions.evaluate({ action: 'sendText', actorRole: 'autonomous', groupId: String(id), sessionKey: key, commit: true });
        if (!pText.allowed) { sendJson({ ok: false, error: pText.reason }, 403); return true; }
      }
      if (prepBurst.emptyReason === 'hidden_tag') {
        ctx.saveSocialV2State({ key });
        sendJson({ ok: true, key, sent: 0, failed: 0, skippedByHiddenTag: true });
        return true;
      }
      if (prepBurst.emptyReason === 'kaomoji_disabled') { sendJson({ ok: true, key, sent: 0, failed: 0, skippedByKaomojiDisabled: true }); return true; }
      if (prepBurst.emptyReason === 'kaomoji_probability') { sendJson({ ok: true, key, sent: 0, failed: 0, kaomojiSkippedByProbability: true }); return true; }
      messages = prepBurst.messages;
      const sendCfgB = ctx.cfg.socialV2?.send ?? {};
      const nowB = Date.now();
      try {
        const maxPerMinB = Number(sendCfgB.maxSendPerMinute) || 0;
        const maxPerHrB = Number(sendCfgB.maxSendPerHour) || 0;
        const recMinB = (stBurst.sendTimes || []).filter((t) => nowB - t < 60000).length;
        const recHrB = (stBurst.sendTimes || []).filter((t) => nowB - t < 3600000).length;
        if ((maxPerMinB > 0 && recMinB + messages.length > maxPerMinB) || (maxPerHrB > 0 && recHrB + messages.length > maxPerHrB)) {
          sendJson({ ok: false, error: '发送频率超限，请稍后再试' }, 429);
          return true;
        }
        for (let i = 0; i < messages.length; i++) stBurst.sendTimes.push(nowB);
        if (stBurst.sendTimes.length > 500) stBurst.sendTimes = stBurst.sendTimes.slice(-500);
        const delaysB = ctx.computeGapsV2(messages, 'auto', undefined, undefined, sendCfgB);
        const useFastRetB = sendCfgB.fastReturnAfterFirst !== false;
        const providerTailBurst = Boolean(useFastRetB && messages.length > 1 && ctx.ownerContext?.isTargetKey?.(key));
        if (providerTailBurst) ctx.ownerContext.beginTailDelivery(key);
        let firstSentAtB = 0;
        const sentBurst = await ctx.sendMessagesV2(key, messages, delaysB, null, null, {
          onFirstBubbleSent: (at) => { firstSentAtB = at; },
          returnAfterFirst: useFastRetB,
          onTailBubbleSent: (msg, msgIdStr) => {
            const single = [msg];
            single.messageIds = [msgIdStr];
            ctx.recordSentMessagesV2(key, single);
          },
          onTailBubbleFailed: () => {
            const idx = stBurst.sendTimes.indexOf(nowB);
            if (idx >= 0) stBurst.sendTimes.splice(idx, 1);
            ctx.saveSocialV2State({ key });
          },
          ...(providerTailBurst ? {
            onTailFinish: () => {
              ctx.ownerContext.finishTailDelivery(key);
            },
          } : {}),
        });
        ctx.recordSentMessagesV2(key, sentBurst);
        const queuedTailB = sentBurst?.tailScheduled ? (Number(sentBurst.queuedTailCount) || 0) : 0;
        const acceptedB = sentBurst.length + queuedTailB;
        stBurst.lastAiReplyAt = firstSentAtB || Date.now();
        stBurst.lastActionAt = stBurst.lastAiReplyAt;
        stBurst.wakeConfig.noActionCount = 0;
        ctx.saveSocialV2State({ key });
        ctx.log(`[reserved2] 工具分条发送 ${key}: 成功 ${acceptedB}/${messages.length} 条${queuedTailB > 0 ? `（首条已送达，余 ${queuedTailB} 条后台保序连发）` : ''}`);
        ctx.appendActivity(`${key} [reserved2] 工具分条发送：成功 ${acceptedB}/${messages.length} 条`);
        if (acceptedB > 0) ctx.scheduleReplyCheckV2(key);
        const burstHintB = messages.length >= 3 ? '你已经连发了多条，确认是必要的吗？真人很少一口气补完。' : undefined;
        const spaceWarnB = ctx.findCjkSpaceWarning(messages);
        const splitWarnB = ctx.findSplitBoundaryWarning(messages);
        sendJson({ ok: true, key, sent: acceptedB, failed: messages.length - acceptedB, ...(queuedTailB > 0 ? { firstBubbleSent: true, queuedTail: queuedTailB } : {}), ...(prepBurst.kaomojiApplied ? { kaomoji: prepBurst.kaomojiApplied } : {}), ...(burstHintB ? { hint: burstHintB } : {}), ...(spaceWarnB ? { warn: spaceWarnB } : {}), ...(splitWarnB ? { splitWarn: splitWarnB } : {}) });
      } catch (error) {
        if (error?.sent?.length) ctx.recordSentMessagesV2(key, error.sent);
        const failedCnt = Math.max(0, messages.length - (Array.isArray(error?.sent) ? error.sent.length : 0));
        for (let i = 0; i < failedCnt; i++) {
          const idx = stBurst.sendTimes.indexOf(nowB);
          if (idx >= 0) stBurst.sendTimes.splice(idx, 1);
        }
        ctx.saveSocialV2State({ key, defer: true });
        sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/send-message') {
      const body = await readBody();
      const rawKey = String(body.key ?? '').trim();
      const key = typeof ctx.canonicalV2Key === 'function' ? (ctx.canonicalV2Key(rawKey) || rawKey) : rawKey;
      let messages = parseRouteMessagesList(body.messages);
      const replyToMessageId = body.replyToMessageId;
      const atUserId = body.atUserId ?? null;
      const optKaomoji = typeof body.kaomoji === 'string' ? body.kaomoji.trim() : '';
      const gapMode = (body.gapMode === 'fixed' || body.gapMode === 'byLength') ? body.gapMode : 'auto';
      const gapMs = Number(body.gapMs);
      const gaps = Array.isArray(body.gaps) ? body.gaps.map(Number) : [];
      if (!key || !messages.length) { sendJson({ ok: false, error: 'key 和 messages 不能为空' }, 400); return true; }
      const sendCfg = ctx.cfg.socialV2?.send ?? {};
      if (sendCfg.burstEnabled === false && messages.length > 1) { sendJson({ ok: false, error: '已禁用多条发送，请合并为一条消息' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
      if (req.headers['x-agent-token']) {
        const boundIdent = typeof ctx.resolveAgentTokenIdentity === 'function' ? ctx.resolveAgentTokenIdentity(req.headers['x-agent-token']) : null;
        const scopeCheck = evaluateScopedMcpAccess({
          boundKey: boundIdent?.key || '',
          requestedKey: key,
          toolName: 'qq_send_message',
          scopedReadOnlyMcp: ctx.cfg.socialV2?.fastPath?.scopedReadOnlyMcp === true,
          canonicalizeKey: ctx.canonicalV2Key,
        });
        if (!scopeCheck.allowed) { sendJson({ ok: false, error: scopeCheck.reason, code: scopeCheck.code }, scopeCheck.status); return true; }
      }
      if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('sendMessage')) { sendJson({ ok: false, error: '工具未启用：qq_send_message' }, 403); return true; }
      if (ctx.currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return true; }
      if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: 'reserved2 模式发送必须携带 agent token' }, 403); return true; }
      const target = validateRouteSessionTarget(key, body.platform ?? body.channel, ctx);
      if (!target.ok) { sendJson({ ok: false, error: target.error }, target.status); return true; }
      const { kind, id, platform } = target;
      if (!ctx.modeAllowed(key, kind, id, ctx.cfg, ctx.currentMode, platform)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
      if (kind === 'private' && atUserId) { sendJson({ ok: false, error: '私聊不需要 @' }, 400); return true; }
      if (ctx.shouldBlockSilentReply(key)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403); return true; }
      if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '' && !/^-?[1-9]\d*$/.test(String(replyToMessageId).trim())) {
        sendJson({ ok: false, error: 'replyToMessageId 必须是非零整数（消息 id 可能为负数）' }, 400);
        return true;
      }
      if (kind === 'group') {
        const pText = ctx.botPermissions.evaluate({ action: 'sendText', actorRole: 'autonomous', groupId: String(id), sessionKey: key, commit: false });
        if (!pText.allowed) { sendJson({ ok: false, error: pText.reason }, 403); return true; }
        if (atUserId) {
          const pAt = ctx.botPermissions.evaluate({ action: 'atMention', actorRole: 'autonomous', groupId: String(id), atCount: 1, sessionKey: key, commit: false });
          if (!pAt.allowed) { sendJson({ ok: false, error: pAt.reason }, 403); return true; }
        }
      }
      const st = ctx.getSocialV2State(key);
      const prep = prepareOutboundV2Messages({
        rawMessages: messages,
        optKaomoji,
        st,
        socialV2Cfg: ctx.cfg.socialV2 ?? {},
        hasKnownTokenFragment: ctx.hasKnownTokenFragment,
        onRawSleepTag: () => ctx.onOwnerRawSleepTagV2?.(key),
        onRoleDiaryTags: (tags) => ctx.sqliteMemory?.applyRoleBondTagsForSession?.(key, tags),
      });
      if (!prep.ok) {
        sendJson({ ok: false, error: prep.error }, prep.status || 400);
        return true;
      }
      if (kind === 'group') {
        const pText = ctx.botPermissions.evaluate({ action: 'sendText', actorRole: 'autonomous', groupId: String(id), sessionKey: key, commit: true });
        if (!pText.allowed) { sendJson({ ok: false, error: pText.reason }, 403); return true; }
        if (atUserId) {
          const pAt = ctx.botPermissions.evaluate({ action: 'atMention', actorRole: 'autonomous', groupId: String(id), atCount: 1, sessionKey: key, commit: true });
          if (!pAt.allowed) { sendJson({ ok: false, error: pAt.reason }, 403); return true; }
        }
      }
      if (prep.emptyReason === 'hidden_tag') {
        let autoMarkedRead = false;
        let markedCount = 0;
        if (body.throughSeq !== undefined && body.throughSeq !== null) {
          try {
            const reqSeq = ctx.requestedReadThroughSeqV2(st, body, !!req.headers['x-agent-token']);
            markedCount = ctx.acknowledgeMessagesV2(st, reqSeq);
            const canAutoFinish = !(ctx.isSleepingConfigV2(st.wakeConfig) && ctx.preSleepWaitBlockedV2(st, key));
            if (canAutoFinish) {
              if (!st.wakeConfig.infinite && !st.wakeConfig.sleepUntil) st.wakeConfig.infinite = true;
              ctx.ensureWakeableV2(st, { key });
              st.wakeConfig.confirmedAt = Date.now();
              st.wakeConfig.confirmedBy = 'send_message_hidden_tag_skip';
              ctx.cancelReplyCheckV2(key);
              ctx.markReadCalledKeys.add(key);
              autoMarkedRead = true;
            }
          } catch {}
        }
        ctx.saveSocialV2State({ key });
        sendJson({ ok: true, key, sent: 0, failed: 0, skippedByHiddenTag: true, markedRead: autoMarkedRead, markedCount });
        return true;
      }
      if (prep.emptyReason === 'kaomoji_disabled') {
        sendJson({ ok: true, key, sent: 0, failed: 0, skippedByKaomojiDisabled: true });
        return true;
      }
      if (prep.emptyReason === 'kaomoji_probability') {
        sendJson({ ok: true, key, sent: 0, failed: 0, kaomojiSkippedByProbability: true });
        return true;
      }
      messages = prep.messages;
      if (body.allowRepeatText !== true && Array.isArray(st?.recentMessages) && st.recentMessages.length > 0) {
        const nowEchoCheck = Date.now();
        const nonEchoMessages = messages.filter((m) => !hasRecentCrossChannelEcho(st.recentMessages, m, { targetChannel: 'text', nowMs: nowEchoCheck }));
        if (nonEchoMessages.length === 0) {
          let autoMarkedRead = false;
          let markedCount = 0;
          if (body.throughSeq !== undefined && body.throughSeq !== null) {
            try {
              const reqSeq = ctx.requestedReadThroughSeqV2(st, body, !!req.headers['x-agent-token']);
              markedCount = ctx.acknowledgeMessagesV2(st, reqSeq);
              const canAutoFinish = !(ctx.isSleepingConfigV2(st.wakeConfig) && ctx.preSleepWaitBlockedV2(st, key));
              if (canAutoFinish) {
                if (!st.wakeConfig.infinite && !st.wakeConfig.sleepUntil) st.wakeConfig.infinite = true;
                ctx.ensureWakeableV2(st, { key });
                st.wakeConfig.confirmedAt = Date.now();
                st.wakeConfig.confirmedBy = 'send_message_voice_echo_skip';
                ctx.cancelReplyCheckV2(key);
                ctx.markReadCalledKeys.add(key);
                autoMarkedRead = true;
              }
              ctx.saveSocialV2State({ key });
            } catch {}
          }
          ctx.log(`[tts] ${key} 检测到 20 秒内已发送相同语音条，已拦截重复文字气泡复述`);
          sendJson({ ok: true, key, sent: 0, failed: 0, deduplicated: true, deduplicatedAgainstVoice: true, skippedEcho: true, markedRead: autoMarkedRead, markedCount });
          return true;
        }
        messages = nonEchoMessages;
      }
      const kaomojiApplied = prep.kaomojiApplied;
      const kaomojiSkippedByProbability = prep.kaomojiSkippedByProbability;
      const delays = ctx.computeGapsV2(messages, gapMode, gapMs, gaps, sendCfg);
      const now = Date.now();
      const maxPerMinute = Number(sendCfg.maxSendPerMinute) || 0;
      const maxPerHour = Number(sendCfg.maxSendPerHour) || 0;
      const recentMinute = (st.sendTimes || []).filter((t) => now - t < 60000).length;
      const recentHour = (st.sendTimes || []).filter((t) => now - t < 3600000).length;
      if ((maxPerMinute > 0 && recentMinute + messages.length > maxPerMinute) || (maxPerHour > 0 && recentHour + messages.length > maxPerHour)) {
        sendJson({ ok: false, error: '发送频率超限，请稍后再试' }, 429);
        return true;
      }
      // 先预占发送额度，避免并发绕过限频
      for (let i = 0; i < messages.length; i++) st.sendTimes.push(now);
      if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
      let quotedInfo = null;
      let actualReplyToMessageId = replyToMessageId;
      if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
        const resolved = await ctx.resolveReplyTargetV2(st, kind, id, String(replyToMessageId).trim(), platform);
        if (!resolved) {
          // 引用解析失败：回滚已预占的发送额度
          for (let i = 0; i < messages.length; i++) {
            const idx = st.sendTimes.indexOf(now);
            if (idx >= 0) st.sendTimes.splice(idx, 1);
          }
          ctx.saveSocialV2State({ key });
          sendJson({ ok: false, error: '无法解析被引用消息，请确认 message id 正确且属于当前会话（可用 qq_get_message_detail 查看）' }, 400);
          return true;
        }
        quotedInfo = resolved.info;
        actualReplyToMessageId = resolved.messageId;
      }
      const reqAffDelta = parseOptionalFiniteNumber(body.affectionDelta);
      const reqTrustDelta = parseOptionalFiniteNumber(body.affectionTrustDelta);
      const reqIntimacyDelta = parseOptionalFiniteNumber(body.affectionIntimacyDelta);
      const hasAffDelta = reqAffDelta !== undefined && Math.abs(reqAffDelta) >= 0.05;
      const hasTrustDelta = reqTrustDelta !== undefined && Math.abs(reqTrustDelta) >= 0.05;
      const hasIntimacyDelta = reqIntimacyDelta !== undefined && Math.abs(reqIntimacyDelta) >= 0.05;
      const hasAffEvent = Boolean(String(body.affectionEmotionLabel || '').trim() || String(body.affectionMilestone || '').trim());
      const hasInlineAffection = Boolean(hasAffDelta || hasTrustDelta || hasIntimacyDelta || hasAffEvent);
      try {
        const useFastReturn = sendCfg.fastReturnAfterFirst !== false;
        const stickerDelayMs = Number.isFinite(Number(sendCfg.stickerGapMs))
          ? Math.min(3000, Math.max(0, Math.round(Number(sendCfg.stickerGapMs))))
          : 240;
        let sentStickerEntry = null;
        let stickerSkippedByProbability = false;
        let stickerGateProb = 1;
        let shouldSendSticker = false;
        let autoStickerPicked = false;
        const rawOptStickerId = typeof body.stickerId === 'string' ? body.stickerId.trim() : '';
        let effectiveStickerId = rawOptStickerId;
        if (effectiveStickerId && ctx.cfg.socialV2?.sticker?.enabled !== false && ctx.v2ToolEnabled('sendSticker')) {
          const stickerGate = evaluateStickerTurnGate(st, ctx.cfg.socialV2?.sticker?.sendProbability);
          stickerGateProb = stickerGate.probability;
          if (!stickerGate.allowed) {
            stickerSkippedByProbability = true;
            ctx.log(`[sticker] ${key} qq_send_message 附带表情 ${effectiveStickerId} 未命中发送概率 (${Math.round(stickerGate.probability * 100)}%)，已按硬门控略过`);
          } else {
            shouldSendSticker = true;
          }
        } else if (
          !effectiveStickerId
          && isPlainObj(ctx.cfg.socialV2?.smartChime)
          && ctx.cfg.socialV2?.sticker?.enabled !== false
          && ctx.v2ToolEnabled('sendSticker')
        ) {
          const visibleStickers = typeof ctx.getVisibleStickerEntries === 'function'
            ? ctx.getVisibleStickerEntries(ctx.stickerEntries, key)
            : filterStickerEntries(ctx.stickerEntries, { includeBuiltin: ctx.cfg.socialV2?.sticker?.includeBuiltinStickers !== false, currentKey: key });
          const pickedSticker = pickContextualAutoSticker({
            kind,
            config: ctx.cfg.socialV2.smartChime,
            stickerEntries: visibleStickers,
            replyText: messages.join(' '),
            recentMessages: st.recentMessages,
            lastStickerId: st.lastAutoStickerId || '',
          });
          if (pickedSticker?.id) {
            const stickerGate = evaluateStickerTurnGate(st, ctx.cfg.socialV2?.sticker?.sendProbability);
            stickerGateProb = stickerGate.probability;
            if (stickerGate.allowed) {
              effectiveStickerId = String(pickedSticker.id);
              st.lastAutoStickerId = effectiveStickerId;
              shouldSendSticker = true;
              autoStickerPicked = true;
            }
          }
        }
        const sendAndRecordTrailingSticker = async (inlineOnChain = false) => {
          if (stickerDelayMs > 0) await new Promise((r) => setTimeout(r, stickerDelayMs));
          const sRes = await ctx.sendStickerV2(key, effectiveStickerId, inlineOnChain ? { inlineOnCurrentChain: true, customDelayMs: 0 } : {});
          const entry = sRes.entry || { id: effectiveStickerId };
          const sLabel = entry?.desc || entry?.localNote || '表情包';
          st.recentMessages.push(buildAssistantStickerRecord({
            messageId: sRes.messageId,
            entry,
            fallbackId: effectiveStickerId,
            stickerLiveText: truncateText(`[表情包:${sLabel}]`, 200),
          }));
          const rLim = Number(ctx.cfg.socialV2?.context?.recentLimit) || 100;
          if (st.recentMessages.length > rLim) st.recentMessages.splice(0, st.recentMessages.length - rLim);
          ctx.saveSocialV2State({ key });
          return entry;
        };
        let sentMessages = null;
        let firstSentAt = 0;
        let autoVoiceResult = null;
        if (isPlainObj(ctx.cfg.socialV2?.smartChime)) {
          const canAutoSpeak = platform === 'qq'
            && ctx.cfg.socialV2?.voice?.enabled !== false
            && ctx.cfg.socialV2?.voice?.tts?.enabled === true
            && typeof ctx.speakVoiceV2 === 'function'
            && (kind !== 'group' || typeof ctx.botPermissions?.evaluate !== 'function' || ctx.botPermissions.evaluate({
              action: 'sendVoice',
              actorRole: 'autonomous',
              groupId: String(id),
              sessionKey: key,
              commit: false,
            }).allowed);
          const autoVoiceCheck = shouldConvertReplyToAutoVoice({
            kind,
            messages,
            config: ctx.cfg.socialV2.smartChime,
            ttsEnabled: canAutoSpeak,
            hasAt: Boolean(atUserId),
            hasReply: Boolean(actualReplyToMessageId),
          });
          if (autoVoiceCheck.convert) {
            let avGuard = null;
            try {
              const autoVoiceTimeoutMs = resolveAutoVoiceTimeoutMs(ctx.cfg.socialV2?.smartChime, ctx.cfg.socialV2?.voice?.tts);
              const vRes = await raceAutoVoiceWithTimeout((signal, guard) => {
                avGuard = guard;
                return ctx.speakVoiceV2(key, messages[0], { signal, autoVoiceGuard: guard, isAutoVoice: true });
              }, autoVoiceTimeoutMs);
              if (vRes?.ok) {
                autoVoiceResult = vRes;
                sentMessages = [messages[0]];
              } else {
                avGuard?.markTextFallback?.();
              }
            } catch (vErr) {
              if (avGuard?.voiceCommitted) {
                sentMessages = [messages[0]];
              } else {
                avGuard?.markTextFallback?.();
                ctx.log(`[tts] ${key} 自动转语音降级为文字发送（${vErr?.message ?? vErr}）`);
              }
            }
          }
        }
        if (!sentMessages) {
          const hasTailMsg = Boolean(useFastReturn && messages.length >= 1 && (messages.length > 1 || shouldSendSticker));
          const providerTailMsg = Boolean(hasTailMsg && ctx.ownerContext?.isTargetKey?.(key));
          if (providerTailMsg) ctx.ownerContext.beginTailDelivery(key);
          sentMessages = await ctx.sendMessagesV2(key, messages, delays, actualReplyToMessageId, atUserId, {
            returnAfterFirst: useFastReturn,
            onFirstBubbleSent: (at) => { firstSentAt = at; },
            onTailBubbleSent: (msg, msgIdStr) => {
              const single = [msg];
              single.messageIds = [msgIdStr];
              ctx.recordSentMessagesV2(key, single);
            },
            onTailBubbleFailed: () => {
              const idx = st.sendTimes.indexOf(now);
              if (idx >= 0) st.sendTimes.splice(idx, 1);
              ctx.saveSocialV2State({ key });
            },
            ...(useFastReturn && shouldSendSticker ? {
              afterTail: async () => {
                try {
                  await sendAndRecordTrailingSticker(true);
                } catch (sErr) {
                  ctx.log(`[reserved2] qq_send_message 附带表情 ${effectiveStickerId} 发送失败: ${sErr?.message ?? sErr}`);
                }
              },
            } : {}),
            ...(providerTailMsg ? {
              onTailFinish: () => {
                ctx.ownerContext.finishTailDelivery(key);
              },
            } : {}),
          });
        }
        if (!firstSentAt && sentMessages.length) firstSentAt = Date.now();
        if (hasInlineAffection && sentMessages.length > 0) {
          st.lastAffectionEvalAt = now;
        }
        if (!autoVoiceResult) {
          ctx.recordSentMessagesV2(key, sentMessages);
        }
        if (shouldSendSticker && sentMessages.length > 0) {
          if (sentMessages?.tailScheduled && useFastReturn) {
            sentStickerEntry = { id: effectiveStickerId, queued: true, ...(autoStickerPicked ? { autoPicked: true } : {}) };
          } else {
            try {
              sentStickerEntry = await sendAndRecordTrailingSticker();
              if (autoStickerPicked && sentStickerEntry && typeof sentStickerEntry === 'object') {
                sentStickerEntry = { ...sentStickerEntry, autoPicked: true };
              }
            } catch (sErr) {
              ctx.log(`[reserved2] qq_send_message 附带表情 ${effectiveStickerId} 发送失败: ${sErr?.message ?? sErr}`);
            }
          }
        }

        // 在推进已读水位前先锁存模型本轮真实可见水位与上一轮已读水位，用于群聊精确归属好感对象
        const preAckPrevReadSeq = Number.isSafeInteger(st.lastReadThroughSeq) ? st.lastReadThroughSeq : 0;
        const preAckVisibleSeq = typeof ctx.readThroughSeqV2 === 'function' ? ctx.readThroughSeqV2(st) : 0;
        let effectiveVisibleSeq = preAckVisibleSeq;

        let autoMarkedRead = false;
        let markedCount = 0;
        let markReadNote = '';
        if (body.throughSeq !== undefined && body.throughSeq !== null && sentMessages.length > 0) {
          try {
            const reqSeq = ctx.requestedReadThroughSeqV2(st, body, !!req.headers['x-agent-token']);
            if (Number.isSafeInteger(reqSeq) && reqSeq > 0) {
              effectiveVisibleSeq = preAckVisibleSeq > 0 ? Math.min(reqSeq, preAckVisibleSeq) : reqSeq;
            }
            markedCount = ctx.acknowledgeMessagesV2(st, reqSeq);
            const canAutoFinish = !(ctx.isSleepingConfigV2(st.wakeConfig) && ctx.preSleepWaitBlockedV2(st, key));
            if (canAutoFinish) {
              if (!st.wakeConfig.infinite && !st.wakeConfig.sleepUntil) st.wakeConfig.infinite = true;
              ctx.ensureWakeableV2(st, { key });
              st.wakeConfig.confirmedAt = Date.now();
              st.wakeConfig.confirmedBy = 'send_message_through_seq';
              ctx.cancelReplyCheckV2(key);
              ctx.markReadCalledKeys.add(key);
              autoMarkedRead = true;
            } else {
              markReadNote = '已推进已读水位，但群聊尚在沉睡前观察窗口内，暂未自动进入沉睡';
            }
          } catch (markErr) {
            // 隔离保护：文字消息已成功发出，绝不能因 throughSeq 传错（如误传 QQ messageId）返回 500 导致模型重发复读！
            markReadNote = String(markErr?.message ?? markErr);
            ctx.log(`[reserved2] qq_send_message 消息已发出，但顺带 throughSeq 校验未通过（不阻断发送）: ${markReadNote}`);
          }
        }

        let affectionApplied = null;
        if (
          !ctx.ownerContext?.isTargetKey?.(key)
          && sentMessages.length > 0
          && hasInlineAffection
          && typeof ctx.sqliteMemory?.applyAffectionDelta === 'function'
        ) {
          try {
            const tgt = resolveAffectionTargetFromSession(st, key, {
              target: body.affectionTarget,
              replyToMessageId,
              quotedInfo,
              atUserId,
              visibleThroughSeq: effectiveVisibleSeq,
              prevReadThroughSeq: preAckPrevReadSeq,
              reasonText: [body.affectionReason, body.affectionEmotionLabel, body.affectionMilestone].filter(Boolean).join(' '),
              outgoingText: messages.join(' '),
            });
            if (tgt.userId || tgt.nickname) {
              affectionApplied = ctx.sqliteMemory.applyAffectionDelta({
                groupId: tgt.groupId,
                userId: tgt.userId,
                nickname: tgt.nickname,
                delta: reqAffDelta !== undefined ? reqAffDelta : 0,
                trustDelta: reqTrustDelta,
                intimacyDelta: reqIntimacyDelta,
                emotionTag: String(body.affectionEmotionTag || '').trim().slice(0, 32),
                emotionLabel: String(body.affectionEmotionLabel || '').trim().slice(0, 40),
                milestone: String(body.affectionMilestone || '').trim().slice(0, 60),
                reason: String(body.affectionReason || '对话互动好感动态评估').slice(0, 100),
                isFriendlyBanter: Boolean(body.affectionFriendlyBanter),
                source: 'llm_turn',
              });
              st.lastAffectionEvalAt = now;
              if (affectionApplied?.ok && (Math.abs(affectionApplied.appliedDelta || 0) >= 0.05 || reqTrustDelta !== undefined || reqIntimacyDelta !== undefined)) {
                const sign = (affectionApplied.appliedDelta || 0) > 0 ? '+' : '';
                ctx.log(`[affection] ${key} ${affectionApplied.nickname}: 好感 ${affectionApplied.beforeScore} -> ${affectionApplied.afterScore} (${sign}${affectionApplied.appliedDelta ?? 0}), 信任=${affectionApplied.trust ?? 0}, 亲密=${affectionApplied.intimacy ?? 0}${affectionApplied.damperNote ? ` (${affectionApplied.damperNote})` : ''} [${affectionApplied.afterStage?.label}]`);
                try {
                  const ad = Number(affectionApplied.appliedDelta) || 0;
                  if (ad > 0) ctx.companionState?.nudgeMood?.({ dValence: Math.min(10, ad * 2), dArousal: 3, reason: `${affectionApplied.nickname || '群友'}聊得开心`, source: 'qq' });
                  else if (ad < 0 && !body.affectionFriendlyBanter) ctx.companionState?.nudgeMood?.({ dValence: Math.max(-14, ad * 2.5), dArousal: 4, reason: `${affectionApplied.nickname || '群友'}惹猫猫不爽`, source: 'qq' });
                } catch {}
              }
            } else if (tgt.ambiguous) {
              const candStr = (tgt.candidateNames || []).join('、');
              ctx.log(`[affection] ${key} 本轮群聊有多位成员发言（${candStr}）且未指定 affectionTarget，已跳过好感变更防加错对象`);
              affectionApplied = {
                ok: false,
                skipped: true,
                ambiguousTarget: true,
                candidates: tgt.candidateNames || [],
                note: `本轮群聊有多位成员发言（${candStr}），未传 affectionTarget 无法唯一确认对象，已跳过好感变更防加错人；如需补记请调用 qq_adjust_affection 并传 target`,
              };
            }
          } catch (affErr) {
            ctx.log(`[affection] ${key} 顺带调整好感度异常（不阻断发消息）: ${affErr?.message ?? affErr}`);
          }
        }

        const queuedTailCount = sentMessages?.tailScheduled ? (Number(sentMessages.queuedTailCount) || 0) : 0;
        const acceptedCount = sentMessages.length + queuedTailCount;
        st.lastAiReplyAt = firstSentAt || Date.now();
        st.lastActionAt = st.lastAiReplyAt;
        st.wakeConfig.noActionCount = 0;
        ctx.saveSocialV2State({ key });
        ctx.log(`[reserved2] 工具统一发送 ${key}: 成功 ${acceptedCount}/${messages.length} 条${queuedTailCount > 0 ? `（首条已送达，余 ${queuedTailCount} 条后台保序连发）` : ''}${sentStickerEntry ? ' (+1表情)' : ''}${autoMarkedRead ? ` (一步标已读 ${markedCount} 条)` : ''}`);
        ctx.appendActivity(`${key} [reserved2] 工具统一发送：成功 ${acceptedCount}/${messages.length} 条${sentStickerEntry ? ' +表情' : ''}`);
        if (acceptedCount > 0 && !autoMarkedRead) ctx.scheduleReplyCheckV2(key);
        const burstHint = messages.length >= 3 ? '你已经连发了多条，确认是必要的吗？真人很少一口气补完。' : undefined;
        const spaceWarn = ctx.findCjkSpaceWarning(messages);
        const splitWarn = ctx.findSplitBoundaryWarning(messages);
        sendJson({
          ok: true,
          key,
          sent: acceptedCount,
          failed: messages.length - acceptedCount,
          ...(queuedTailCount > 0 ? { firstBubbleSent: true, queuedTail: queuedTailCount } : {}),
          ...(Array.isArray(sentMessages.messageIds) && sentMessages.messageIds.some(Boolean)
            ? { messageIds: sentMessages.messageIds.filter(Boolean) }
            : {}),
          delays,
          quoted: quotedInfo,
          ...(autoVoiceResult ? { autoVoice: true, voice: autoVoiceResult } : {}),
          ...(sentStickerEntry ? { sticker: sentStickerEntry } : {}),
          ...(stickerSkippedByProbability ? { stickerSkippedByProbability: true, stickerProbability: stickerGateProb } : {}),
          ...(kaomojiApplied ? { kaomoji: kaomojiApplied } : {}),
          ...(kaomojiSkippedByProbability ? { kaomojiSkippedByProbability: true, kaomojiProbability: prep.kaomojiProbability } : {}),
          ...(affectionApplied ? {
            affection: affectionApplied.ambiguousTarget
              ? {
                  ok: false,
                  skipped: true,
                  ambiguousTarget: true,
                  candidates: affectionApplied.candidates,
                  note: affectionApplied.note,
                }
              : {
                  ok: affectionApplied.ok,
                  target: affectionApplied.nickname || affectionApplied.userId || '',
                  locked: Boolean(affectionApplied.locked),
                  appliedDelta: affectionApplied.appliedDelta ?? 0,
                  afterScore: affectionApplied.afterScore,
                  afterTrust: affectionApplied.trust,
                  afterIntimacy: affectionApplied.intimacy,
                  stage: affectionApplied.stage?.label || affectionApplied.afterStage?.label || '',
                  damped: Boolean(affectionApplied.damped),
                  damperNote: affectionApplied.damperNote || '',
                },
          } : {}),
          ...(autoMarkedRead ? {
            markedRead: true,
            markedCount,
            unreadCount: st.unread.length,
            turnCompleted: true,
            nextAction: '消息已发出且本轮已读收尾已一步完成，无需再调用 qq_mark_read，请仅输出单个句号「。」结束本轮（不要输出总结文字，也避免空输出触发引擎重试）。',
          } : (markedCount > 0 ? {
            waterMarkAdvanced: true,
            markedCount,
            unreadCount: st.unread.length,
          } : {})),
          ...(markReadNote ? { markReadSkipped: markReadNote } : {}),
          ...(burstHint ? { hint: burstHint } : {}),
          ...(spaceWarn ? { warn: spaceWarn } : {}),
          ...(splitWarn ? { splitWarn } : {}),
        });
      } catch (error) {
        if (error?.sent?.length) {
          ctx.recordSentMessagesV2(key, error.sent);
          ctx.log(`[reserved2] 工具统一发送部分成功 ${error.sent.length}/${messages.length} 条，已记录已发消息`);
        }
        // 失败/未发出的消息回滚预占的发送额度，避免假 429。
        const sentCount = Array.isArray(error?.sent) ? error.sent.length : 0;
        const failedCount = Math.max(0, messages.length - sentCount);
        for (let i = 0; i < failedCount; i++) {
          const idx = st.sendTimes.indexOf(now);
          if (idx >= 0) st.sendTimes.splice(idx, 1);
        }
        if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
        ctx.saveSocialV2State({ key, defer: true });
        sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
      }
      return true;
    }
    return false;
  };
}
