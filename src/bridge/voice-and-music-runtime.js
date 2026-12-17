import fs from 'node:fs';
import path from 'node:path';
import {
  AUDIO_EXTS,
  cleanupTemp,
  describeAudio,
  inspectAudio,
  listAudioFiles,
  processAudioVolume,
  resolveAudioSource,
  safeJoinLibrary,
} from '../send-voice-lib.js';
import { SENSITIVE_RE } from '../sensitive.js';
import { parsePlatformKey } from '../platform-key.js';
import { createAutoVoiceAbortError } from './outbound-reply-pipeline.js';

export class VoiceRateLimitError extends Error {
  constructor(message) {
    super(message);
    this.statusCode = 429;
  }
}

export function createVoiceAndMusicRuntime({
  ROOT,
  getCfg,
  getState,
  getMusicClient,
  getBotForKey,
  getSocialV2State,
  saveSocialV2State,
  hasKnownTokenFragment,
  shouldAuditKey,
  captureSendGuard,
  sendChainFor,
  rememberSendChain,
  rememberSelfSentMessageId,
  recordSentMessagesV2,
  sendMessagesV2,
  getSendToolSucceededSessions,
  getMarkReadCalledKeys,
  requestedReadThroughSeqV2,
  acknowledgeMessagesV2,
  isSleepingConfigV2,
  preSleepWaitBlockedV2,
  ensureWakeableV2,
  cancelReplyCheckV2,
  scheduleReplyCheckV2,
  sleep,
  randInt,
  appendActivity,
  log,
}) {
  // 语音发送时间戳（scopeKey → number[]）：与文本发送分开计数，语音额度独立。
  const voiceSendTimes = new Map();

  function assertOutboundAuditOk(key, subject) {
    const text = String(subject ?? '');
    const hasKnownToken = hasKnownTokenFragment(text);
    if (shouldAuditKey(key) && (SENSITIVE_RE.test(text) || hasKnownToken)) {
      log(`⚠️ 语音发送被安全策略拦截 (${key})：${hasKnownToken ? '文件名含会话令牌' : '文件名疑似含敏感信息'}`);
      appendActivity(`${key} [voice] 发送被拦截（文件名疑似敏感信息${hasKnownToken ? '/会话令牌' : ''}）`);
      throw new Error('音频文件名疑似包含敏感信息（路径/凭据/会话令牌），已阻止发送；请重命名后再发');
    }
  }

  function voiceCfg() {
    const cfg = getCfg();
    const v = cfg.socialV2?.voice ?? {};
    return {
      enabled: v.enabled !== false,
      dir: path.resolve(ROOT, String(v.dir ?? 'audio')),
      maxSeconds: Number(v.maxSeconds) > 0 ? Number(v.maxSeconds) : 300,
      maxBytes: Number(v.maxBytes) > 0 ? Number(v.maxBytes) : 20 * 1024 * 1024,
      maxPerMinute: Number(v.maxPerMinute) >= 0 ? Number(v.maxPerMinute) : 2,
      maxPerHour: Number(v.maxPerHour) >= 0 ? Number(v.maxPerHour) : 10,
      allowAbsolutePath: v.allowAbsolutePath === true,
      defaultVolume: Number(v.defaultVolume) > 0 ? Number(v.defaultVolume) : 1,
      loudness: v.loudness || 'normal',
      ffmpegPath: process.env.FFMPEG_PATH || v.ffmpegPath || null,
      autoReadback: v.autoReadback !== false,
    };
  }

  function voiceLibrary() {
    const dir = voiceCfg().dir;
    const files = listAudioFiles(dir);
    return files.map((f) => {
      let stat = null;
      try { stat = fs.statSync(f); } catch {}
      return { name: path.relative(dir, f).split(path.sep).join('/'), bytes: stat?.size ?? 0, mtimeMs: stat?.mtimeMs ?? 0 };
    });
  }

  function voicePathInsideLibrary(vc, absPath) {
    const rel = path.relative(vc.dir, absPath);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) return null;
    return safeJoinLibrary(vc.dir, rel);
  }

  function resolveVoicePathForV2(input) {
    const vc = voiceCfg();
    const raw = String(input ?? '').trim();
    if (!raw) throw new Error('缺少音频：给语音库里的文件名（可用 qq_list_voices 查看）');
    if (/^(base64:\/\/|data:|https?:\/\/)/i.test(raw)) {
      throw new Error('语音只接受语音库里的本地文件；不接受 base64://、data: 或 http(s):// 来源');
    }
    const isAbs = path.isAbsolute(raw) || /^file:\/\//i.test(raw) || raw.startsWith('~');

    let resolved = null;
    if (isAbs) {
      const r = resolveAudioSource(raw, {});
      const confined = r.path ? voicePathInsideLibrary(vc, r.path) : null;
      if (confined) {
        resolved = { path: confined, via: `${r.via}+library-confined` };
      } else {
        throw new Error(`语音只能从语音库取文件（语音库目录：${path.basename(vc.dir)}）；即使是绝对路径也必须位于语音库之内（socialV2.voice.allowAbsolutePath 已不再放宽 AI 通道）。请把音频放进语音库，或用操作者通道（CLI / 控制台）发送库外文件。`);
      }
    } else {
      const joined = safeJoinLibrary(vc.dir, raw);
      if (joined && fs.existsSync(joined) && fs.statSync(joined).isFile()) {
        resolved = { path: joined, via: 'voice-dir-safe' };
      } else {
        if (!path.extname(raw)) {
          for (const ext of AUDIO_EXTS) {
            const cand = safeJoinLibrary(vc.dir, `${raw}${ext}`);
            if (cand && fs.existsSync(cand) && fs.statSync(cand).isFile()) {
              resolved = { path: cand, via: 'voice-dir-safe+ext' };
              break;
            }
          }
        }
        if (!resolved) {
          const looksLikeEscape = /(^|[\\/])\.\.([\\/]|$)/.test(raw) || path.isAbsolute(raw);
          if (looksLikeEscape) {
            throw new Error('语音只能从语音库取文件：路径里出现了「..」或绝对路径，已拒绝（防止读到库外的本机文件）');
          }
        }
      }
    }

    if (resolved) return { path: resolved.path, via: resolved.via, resolvedFrom: raw };

    const library = voiceLibrary();
    const hint = library.length
      ? `语音库里现有：${library.slice(0, 12).map((x) => x.name).join('、')}${library.length > 12 ? ` 等 ${library.length} 个` : ''}`
      : `语音库（${path.basename(vc.dir)}）目前是空的，先把音频文件放进去`;
    const want = path.basename(raw).toLowerCase();
    const wantNoExt = want.replace(/\.[^.]+$/, '');
    const fuzzyHits = library
      .filter((x) => {
        const base = path.basename(x.name).toLowerCase();
        return base === want || base.replace(/\.[^.]+$/, '') === wantNoExt;
      })
      .map((x) => x.name);
    const fuzzy = fuzzyHits.length ? `；近似匹配：${fuzzyHits.join('、')}` : '';
    throw new Error(`语音库里找不到「${raw}」${fuzzy}。${hint}`);
  }

  function resolveVoicePathForOperator(input) {
    const vc = voiceCfg();
    const raw = String(input ?? '').trim();
    if (!raw) throw new Error('缺少音频路径');
    if (/^(base64:\/\/|data:|https?:\/\/)/i.test(raw)) {
      throw new Error('语音只接受本地文件；不接受 base64://、data: 或 http(s):// 来源');
    }
    const r = resolveAudioSource(raw, { voiceDir: vc.dir });
    if (r.path) return { path: r.path, via: r.via, resolvedFrom: raw };
    const fuzzy = r.candidates?.length ? `；语音库近似匹配：${r.candidates.map((c) => path.basename(c.path)).join('、')}` : '';
    throw new Error(`找不到音频「${raw}」${fuzzy}`);
  }

  function voiceBudgetCheck(scopeKey, cfgV) {
    const now = Date.now();
    const bucket = voiceSendTimes.get(scopeKey) ?? [];
    const inMinute = bucket.filter((t) => now - t < 60000);
    const inHour = bucket.filter((t) => now - t < 3600000);
    if (cfgV.maxPerMinute > 0 && inMinute.length + 1 > cfgV.maxPerMinute) {
      throw new VoiceRateLimitError(`语音发送频率超限（每分钟最多 ${cfgV.maxPerMinute} 条），请稍后再试`);
    }
    if (cfgV.maxPerHour > 0 && inHour.length + 1 > cfgV.maxPerHour) {
      throw new VoiceRateLimitError(`语音发送频率超限（每小时最多 ${cfgV.maxPerHour} 条），请稍后再试`);
    }
  }

  function voiceBudgetCommit(scopeKey, at = Date.now()) {
    const bucket = (voiceSendTimes.get(scopeKey) ?? []).filter((t) => at - t < 3600000);
    bucket.push(at);
    voiceSendTimes.set(scopeKey, bucket);
  }

  async function sendVoiceV2(key, filePath, { guard = false, audit = true, audio = null, signal = null, autoVoiceGuard = null } = {}) {
    const avGuard = autoVoiceGuard || signal?._autoVoiceGuard || null;
    const assertNotCancelled = () => {
      if (signal?.aborted || avGuard?.cancelled || avGuard?.textFallbackCommitted) {
        throw createAutoVoiceAbortError(signal);
      }
    };
    assertNotCancelled();
    const assertSendAllowed = guard ? captureSendGuard(key, { ai: true }) : null;
    const vc = voiceCfg();
    if (audit) assertOutboundAuditOk(key, `[语音:${path.basename(filePath)}]`);
    let info;
    try {
      info = await inspectAudio(filePath, { maxBytes: vc.maxBytes, maxSeconds: vc.maxSeconds, signal });
    } catch (error) {
      if (error?.name === 'AbortError' || error?.code === 'AUTO_VOICE_ABORTED' || error?.code === 'AUTO_VOICE_TIMEOUT') throw error;
      assertNotCancelled();
      throw new Error(`音频检查失败：${error?.message ?? error}`);
    }
    if (!info.ok) throw new Error(`音频不可发送：${info.error}`);
    assertNotCancelled();

    let processed;
    try {
      processed = await processAudioVolume(filePath, {
        volume: audio?.volume ?? vc.defaultVolume,
        normalize: audio?.normalize === true,
        loudness: audio?.loudness ?? vc.loudness,
        ffmpegPath: vc.ffmpegPath,
        signal,
      });
    } catch (error) {
      if (error?.name === 'AbortError' || error?.code === 'AUTO_VOICE_ABORTED' || error?.code === 'AUTO_VOICE_TIMEOUT') throw error;
      assertNotCancelled();
      throw new Error(`音量处理失败：${error?.message ?? error}`);
    }
    const sendPath = processed.path;
    try {
      assertNotCancelled();
      const partsVoice = parsePlatformKey(key);
      if (!partsVoice) throw new Error(`无效会话 key: ${key}`);
      if (partsVoice.platform === 'wechat') {
        throw new Error('微信通道暂不支持发送 QQ 语音条（record）');
      }
      const { kind, id } = partsVoice;
      const recordSegment = { type: 'record', data: { file: sendPath } };
      let resolveSend;
      let rejectSend;
      const sendPromise = new Promise((resolve, reject) => { resolveSend = resolve; rejectSend = reject; });
      const sendChain = sendChainFor(key).then(async () => {
        try {
          assertNotCancelled();
          if (avGuard) {
            if (!avGuard.commitVoiceSend()) throw createAutoVoiceAbortError(signal);
          } else if (typeof signal?._commitAutoVoiceSend === 'function' && !signal._commitAutoVoiceSend()) {
            throw createAutoVoiceAbortError(signal);
          }
          if (assertSendAllowed) assertSendAllowed();
          const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
          const params = kind === 'private'
            ? { user_id: Number(id), message: [recordSegment] }
            : { group_id: Number(id), message: [recordSegment] };
          const data = await getBotForKey(key).call(action, params, { timeoutMs: 60000 });
          resolveSend(data);
        } catch (error) {
          rejectSend(error);
        }
      });
      rememberSendChain(key, sendChain);
      const data = await sendPromise;
      return {
        messageId: data?.message_id ?? null,
        bytes: info.size,
        duration: info.duration ?? null,
        codec: info.codec ?? '',
        warnings: info.warnings ?? [],
        detail: describeAudio(info),
        audioProcessing: processed.detail,
        volume: processed.volume,
        loudness: processed.loudness,
        audioMode: processed.mode,
      };
    } finally {
      cleanupTemp(sendPath, processed.converted);
    }
  }

  async function shareMusicCardV2(key, targetInput, { platform = 'auto', comment = '', throughSeq = null, hasAgentToken = false } = {}) {
    const cfg = getCfg();
    const state = getState();
    const musicClient = getMusicClient();
    const assertSendAllowed = captureSendGuard(key, { ai: true, explicitAllow: true });
    const parsedKey = parsePlatformKey(key);
    if (!parsedKey) throw new Error(`无效会话 key: ${key}`);
    const { kind, id, platform: chatPlat } = parsedKey;
    const st = getSocialV2State(key);
    const sendCfg = cfg.socialV2?.send ?? {};
    const now = Date.now();
    const neededSlots = comment ? 2 : 1;
    const maxPerMinute = Number(sendCfg.maxSendPerMinute) || 0;
    const maxPerHour = Number(sendCfg.maxSendPerHour) || 0;
    const recentMinute = (st.sendTimes || []).filter((t) => now - t < 60000).length;
    const recentHour = (st.sendTimes || []).filter((t) => now - t < 3600000).length;
    if ((maxPerMinute > 0 && recentMinute + neededSlots > maxPerMinute) || (maxPerHour > 0 && recentHour + neededSlots > maxPerHour)) {
      const rateErr = new Error('发送频率超限，请稍后再试');
      rateErr.statusCode = 429;
      throw rateErr;
    }

    const song = await musicClient.resolveSongForShare(targetInput, { platform });
    for (let i = 0; i < neededSlots; i++) st.sendTimes.push(now);
    if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);

    let deliveryMode = 'card';
    let messageId = null;
    try {
      if (chatPlat === 'qq') {
        const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
        const baseParam = kind === 'private' ? { user_id: Number(id) } : { group_id: Number(id) };
        let cardData = null;
        const runCardAttempt = async (segData) => {
          let resResolve;
          let resReject;
          const p = new Promise((resolve, reject) => { resResolve = resolve; resReject = reject; });
          const chain = sendChainFor(key).then(async () => {
            try {
              await sleep(randInt(450, 1100));
              assertSendAllowed();
              const resp = await getBotForKey(key).call(action, { ...baseParam, message: [{ type: 'music', data: segData }] }, { timeoutMs: 18000 });
              resResolve(resp);
            } catch (err) {
              resReject(err);
            }
          });
          rememberSendChain(key, chain);
          return p;
        };

        if (song.songId && /^\d+$/.test(String(song.songId))) {
          try {
            cardData = await runCardAttempt({
              type: song.platform === 'qq' ? 'qq' : '163',
              id: String(song.songId),
            });
            deliveryMode = `native_${song.platform}_card`;
          } catch (nativeErr) {
            log(`[music] ${key} 原生 ${song.platform} 音乐卡片签名未就绪，尝试自定义音乐卡: ${nativeErr?.message ?? nativeErr}`);
          }
        }
        if (!cardData) {
          try {
            cardData = await runCardAttempt({
              type: 'custom',
              url: song.shareUrl,
              audio: song.audioStreamUrl || song.shareUrl,
              title: song.title,
              content: song.artists,
              ...(song.coverUrl ? { image: song.coverUrl } : {}),
            });
            deliveryMode = 'custom_music_card';
          } catch (customErr) {
            log(`[music] ${key} 自定义音乐卡发送受限，自动降级为链接图文消息: ${customErr?.message ?? customErr}`);
          }
        }
        if (cardData) {
          messageId = cardData?.message_id ?? null;
          rememberSelfSentMessageId(key, messageId);
          const cardRecord = [`[音乐卡片:${song.platformName}] 《${song.title}》 - ${song.artists}`];
          if (messageId != null) cardRecord.messageIds = [messageId];
          recordSentMessagesV2(key, cardRecord);
        }
      }

      if ((messageId === null && deliveryMode === 'card') || chatPlat !== 'qq' || (deliveryMode !== 'custom_music_card' && !deliveryMode.startsWith('native_'))) {
        deliveryMode = 'link_fallback';
        const fallbackText = `🎵 《${song.title}》 - ${song.artists}${song.album ? `（${song.album}）` : ''}\n${song.shareUrl}`;
        const sentFallback = await sendMessagesV2(key, [fallbackText], [400]);
        recordSentMessagesV2(key, sentFallback);
        messageId = sentFallback?.messageIds?.[0] ?? null;
      }

      let commentSent = false;
      if (comment) {
        const sentComment = await sendMessagesV2(key, [comment], [650]);
        recordSentMessagesV2(key, sentComment);
        commentSent = sentComment.length > 0;
      }

      const doneTs = Date.now();
      st.lastAiReplyAt = doneTs;
      st.lastActionAt = doneTs;
      st.wakeConfig.noActionCount = 0;
      if (state.sessions?.[key]) {
        getSendToolSucceededSessions().add(state.sessions[key]);
      }

      let markedRead = false;
      let markedCount = 0;
      if (throughSeq !== undefined && throughSeq !== null) {
        try {
          const reqSeq = requestedReadThroughSeqV2(st, { throughSeq }, hasAgentToken);
          markedCount = acknowledgeMessagesV2(st, reqSeq);
          const canAutoFinish = !(isSleepingConfigV2(st.wakeConfig) && preSleepWaitBlockedV2(st, key));
          if (canAutoFinish) {
            if (!st.wakeConfig.infinite && !st.wakeConfig.sleepUntil) st.wakeConfig.infinite = true;
            ensureWakeableV2(st, { key });
            st.wakeConfig.confirmedAt = doneTs;
            st.wakeConfig.confirmedBy = 'share_music_through_seq';
            cancelReplyCheckV2(key);
            getMarkReadCalledKeys().add(key);
            markedRead = true;
          }
        } catch (markErr) {
          log(`[music] qq_share_music 已发出，但顺带 throughSeq 校验未通过: ${markErr?.message ?? markErr}`);
        }
      }
      if (!markedRead) scheduleReplyCheckV2(key);
      saveSocialV2State();
      log(`[music] ${key} 已分享音乐 [${song.platformName}] 《${song.title}》 - ${song.artists} (${deliveryMode})`);
      appendActivity(`${key} [点歌:${song.platformName}] 《${song.title}》 - ${song.artists}`);
      return {
        ok: true,
        key,
        deliveryMode,
        messageId,
        song: {
          platform: song.platform,
          platformName: song.platformName,
          id: song.id,
          title: song.title,
          artists: song.artists,
          album: song.album,
          shareUrl: song.shareUrl,
        },
        commentSent,
        markedRead,
        markedCount,
      };
    } catch (error) {
      for (let i = 0; i < neededSlots; i++) {
        const idx = st.sendTimes.indexOf(now);
        if (idx >= 0) st.sendTimes.splice(idx, 1);
      }
      saveSocialV2State();
      throw error;
    }
  }

  return {
    voiceSendTimes,
    assertOutboundAuditOk,
    voiceCfg,
    voiceLibrary,
    voicePathInsideLibrary,
    resolveVoicePathForV2,
    resolveVoicePathForOperator,
    VoiceRateLimitError,
    voiceBudgetCheck,
    voiceBudgetCommit,
    sendVoiceV2,
    shareMusicCardV2,
  };
}
