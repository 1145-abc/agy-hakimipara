import { performanceOptions } from '../turn-performance.js';
import path from 'node:path';
import crypto from 'node:crypto';
import { normalizeOneBotConfig } from '../onebot-client.js';
import {
  DEFAULT_ONEBOT_LAUNCHER_CONFIG,
  normalizeOneBotLauncherConfig,
} from '../onebot-launcher.js';
import {
  AGY_BACKEND_MODES,
  normalizeMaxConcurrentTurns,
  resolveEffectiveBotAgyHome,
  validateSafeBotAgyHomePath,
} from '../agy-client.js';
import {
  isExternalChatBackendMode,
  normalizeExternalApiConfig,
} from '../external-chat-backend.js';
import { normalizeBiliConfig } from '../bili-client.js';
import { normalizeCompanionConfig } from '../companion-state.js';
import { normalizeGroupStyleConfig } from '../group-style.js';
import { DEFAULT_DOUYIN_CONFIG, normalizeDouyinConfig } from '../douyin-watch.js';
import { normalizeSharedMemoryConfig } from '../shared-memory.js';
import { normalizeGenericChannelConfig } from '../generic-adapter.js';
import { normalizeFfmpegPathInput } from '../voice-core.js';
import {
  DEFAULT_GROUP_WELCOME_CONFIG,
  DEFAULT_LONG_FORWARD_CONFIG,
  DEFAULT_REPEAT_CHAIN_CONFIG,
  DEFAULT_SMART_CHIME_CONFIG,
  normalizeSmartChimeConfig,
} from '../group-enhancements.js';
import { DEFAULT_AFFECTION_CONFIG, normalizeAffectionConfig } from '../affection-system.js';
import { DEFAULT_MUSIC_CONFIG, normalizeMusicConfig } from '../music-client.js';
import { normalizeNcmConfig } from '../ncm-together.js';
import {
  DEFAULT_OWNER_PROACTIVE_SCHEDULE,
  normalizeOwnerProactiveSchedule,
} from '../owner-proactive.js';
import {
  SUPPORTED_PLATFORMS,
  parsePlatformKey,
  canonicalPlatformSessionKey,
} from '../platform-key.js';
import { SENSITIVE_RE } from '../sensitive.js';
import { normalizeMessageMergeConfig } from '../message-merge.js';
import { normalizeTtsConfig } from '../tts-engine.js';
import { normalizeRemoteTaskConfig } from '../remote-task-runner.js';
import { normalizeJoinRequestsConfig } from '../join-requests.js';
import { normalizeUpdaterConfig } from '../self-updater.js';
import { normalizeTrpgConfig } from '../trpg-dice.js';
import { normalizeTabletopConfig } from '../tabletop-games.js';
import { normalizeFactCheckConfig } from '../fact-check.js';
import { normalizeSemanticAuxConfig } from '../semantic-backend.js';
import { normalizeDesktopPetConfig } from '../desktop-pet.js';
import { cleanWechatAccountRef, normalizeIdentityLinks } from '../identity-links.js';
import {
  normalizeDisabledPacks,
  normalizeStickerSendProbability,
} from '../sticker-lib.js';
import {
  DEFAULT_KAOMOJI_CONFIG,
  normalizeKaomojiConfig,
} from '../kaomoji-lib.js';
import {
  ROLE_INJECT_MAX_CHARS_DEFAULT,
  applyRoleInjectLimit,
} from './role-preset-files.js';
import {
  readJsonSafe,
  REASONING_EFFORT_DEFAULT,
  AGY_DEFAULT_MODEL,
  AGY_DEFAULT_EFFORT,
  normalizeReasoningEffort,
  normalizeOwnerQQ,
  normalizeIdList,
  normalizeWechatConfig,
  sanitizeMediaSummary,
} from './bootstrap-fs-and-lock.js';

export const SEND_TIMEOUT_MS = 15000;
export const DSH_CONTROL_TIMEOUT_MS = 15000;
export const BOUND_SESSION_ID_RE = /^qqb-[gp]-\d+(?:-[a-f0-9]{32})?$/;
export const APPROVE_WORDS = new Set(['通过', '同意', '允许', '批准', 'yes', 'y', 'approve', 'ok']);
export const REJECT_WORDS = new Set(['拒绝', '不同意', '不允许', '驳回', 'no', 'n', 'reject', 'deny']);

const TOKEN_FRAGMENT_WIDTH = 12;
const MAX_INDEXED_FRAGMENTS = 32768;

function containsProtectedFragment(value, tokens) {
  for (const token of tokens) {
    if (!token) continue;
    for (let i = 0; i + TOKEN_FRAGMENT_WIDTH <= token.length; i++) {
      if (value.includes(token.slice(i, i + TOKEN_FRAGMENT_WIDTH))) return true;
    }
  }
  return false;
}

// 两个集合可由控制台直接清空，索引与集合一起维护。共享片段按出现次数计数。
class ProtectedTokenSet extends Set {
  #counts = new Map();
  #overflow = new Set();

  #update(token, delta) {
    for (let i = 0; i + TOKEN_FRAGMENT_WIDTH <= token.length; i++) {
      const fragment = token.slice(i, i + TOKEN_FRAGMENT_WIDTH);
      const count = (this.#counts.get(fragment) || 0) + delta;
      if (count) this.#counts.set(fragment, count);
      else this.#counts.delete(fragment);
    }
  }

  add(token) {
    if (this.has(token)) return this;
    if (typeof token !== 'string' || this.#counts.size + token.length > MAX_INDEXED_FRAGMENTS) {
      this.#overflow.add(token);
    } else {
      this.#update(token, 1);
    }
    return super.add(token);
  }

  delete(token) {
    if (!super.delete(token)) return false;
    if (!this.#overflow.delete(token)) this.#update(token, -1);
    return true;
  }

  clear() {
    super.clear();
    this.#counts.clear();
    this.#overflow.clear();
  }

  matches(value) {
    if (!this.size) return false;
    // 少量令牌配长文本时，原生字符串查找比逐字切片更省。
    if (value.length > this.#counts.size * 2) return containsProtectedFragment(value, this);
    for (let i = 0; i + TOKEN_FRAGMENT_WIDTH <= value.length; i++) {
      if (this.#counts.has(value.slice(i, i + TOKEN_FRAGMENT_WIDTH))) return true;
    }
    return this.#overflow.size > 0 && containsProtectedFragment(value, this.#overflow);
  }
}

export function createConfigAndTokenGuard({
  ROOT,
  safeResolveAgyBinary,
  setRoleInjectMaxChars,
  resolveOwnerWechatUid = null,
  log,
}) {
  const KNOWN_AGENT_TOKENS = new ProtectedTokenSet();
  const CONVERSATION_TOKENS = new Map();
  const MAX_KNOWN_AGENT_TOKENS = 512;
  const EXTRA_PROTECTED_TOKENS = new ProtectedTokenSet();

  function rememberAgentToken(key, token) {
    const tk = String(token ?? '');
    if (!tk) return;
    const prev = CONVERSATION_TOKENS.get(key);
    if (prev && prev[0] === tk) return;
    const next = prev ? [tk, prev[0]] : [tk];
    if (prev && prev[1]) KNOWN_AGENT_TOKENS.delete(prev[1]);
    CONVERSATION_TOKENS.set(key, next);
    KNOWN_AGENT_TOKENS.add(tk);
    if (KNOWN_AGENT_TOKENS.size > MAX_KNOWN_AGENT_TOKENS) {
      const live = new Set([...CONVERSATION_TOKENS.values()].map((pair) => pair[0]));
      for (const old of [...KNOWN_AGENT_TOKENS]) {
        if (KNOWN_AGENT_TOKENS.size <= MAX_KNOWN_AGENT_TOKENS) break;
        if (!live.has(old)) KNOWN_AGENT_TOKENS.delete(old);
      }
    }
  }

  function forgetAgentToken(key) {
    const prev = CONVERSATION_TOKENS.get(key);
    if (!prev) return;
    for (const tk of prev) KNOWN_AGENT_TOKENS.delete(tk);
    CONVERSATION_TOKENS.delete(key);
  }

  function rememberProtectedCredential(token) {
    const tk = String(token ?? '').trim();
    if (tk && tk.length >= TOKEN_FRAGMENT_WIDTH) EXTRA_PROTECTED_TOKENS.add(tk);
  }

  function hasKnownTokenFragment(text) {
    const value = String(text ?? '');
    if (value.length < TOKEN_FRAGMENT_WIDTH) return false;
    return KNOWN_AGENT_TOKENS.matches(value) || EXTRA_PROTECTED_TOKENS.matches(value);
  }

  function redactSensitiveText(text) {
    let raw = String(text ?? '');
    try {
      const flags = SENSITIVE_RE.flags.includes('g') ? SENSITIVE_RE.flags : SENSITIVE_RE.flags + 'g';
      raw = raw.replace(new RegExp(SENSITIVE_RE.source, flags), '***');
    } catch {}
    for (const setRef of [KNOWN_AGENT_TOKENS, EXTRA_PROTECTED_TOKENS]) {
      for (const token of setRef) {
        if (token && raw.includes(token)) raw = raw.split(token).join('***');
      }
    }
    return hasKnownTokenFragment(raw) ? '***' : raw;
  }

  function loadConfig() {
    const p = path.join(ROOT, 'config.json');
    const file = readJsonSafe(p, null, true);
    if (!file || typeof file !== 'object' || Array.isArray(file)) throw new Error(`配置格式错误：${p}`);
    const cfg = {
      backend: 'agy-cli',
      dsh: {
        baseUrl: 'http://127.0.0.1:3080',
        provider: 'deepseek-official',
        model: 'deepseek-flash',
        reasoningEffort: 'max',
        authToken: '',
        authHeader: 'authorization',
        authPrefix: 'Bearer',
        allowRemote: false,
        autoDiscoverPort: true,
        ...(file.dsh ?? {}),
      },
      agy: (() => {
        const wsDir = file.agy?.workspaceDir ? path.resolve(ROOT, String(file.agy.workspaceDir)) : path.join(ROOT, 'cat-workspace');
        const iso = resolveEffectiveBotAgyHome(file.agy || {}, { dataDir: ROOT });
        const safeHomeCheck = iso.effectiveHome
          ? validateSafeBotAgyHomePath(iso.effectiveHome, { dataDir: ROOT, workspaceDir: wsDir })
          : { ok: true, value: '' };
        const effBotHome = safeHomeCheck.ok ? safeHomeCheck.value : '';
        const externalApi = normalizeExternalApiConfig(file.agy?.externalApi);
        if (externalApi.openaiApiKey) rememberProtectedCredential(externalApi.openaiApiKey);
        if (externalApi.geminiApiKey) rememberProtectedCredential(externalApi.geminiApiKey);
        return {
          performance: performanceOptions(file.agy?.performance),
          backendMode: AGY_BACKEND_MODES.includes(String(file.agy?.backendMode || '').trim())
            ? String(file.agy.backendMode).trim()
            : 'auto',
          externalApi,
          botAgyHomeEnabled: Boolean(effBotHome) && iso.enabled,
          botAgyHomePath: safeHomeCheck.ok ? iso.customPath : '',
          botAgyHome: effBotHome,
          binaryPath: safeResolveAgyBinary(file.agy?.binaryPath),
          workspaceDir: wsDir,
          model: String(file.agy?.model || AGY_DEFAULT_MODEL).trim() || AGY_DEFAULT_MODEL,
          effort: String(file.agy?.effort || AGY_DEFAULT_EFFORT).trim() || AGY_DEFAULT_EFFORT,
          turnTimeoutMs: (() => {
            const n = Number(file.agy?.turnTimeoutMs);
            return Number.isFinite(n) && n >= 10_000 ? Math.round(n) : 600_000;
          })(),
          toolStallTimeoutMs: (() => {
            const raw = file.agy?.toolStallTimeoutMs;
            if (raw === 0) return 0;
            const n = Number(raw);
            return Number.isFinite(n) && n >= 10_000 ? Math.min(600_000, Math.round(n)) : 150_000;
          })(),
          toolStallSlowTimeoutMs: (() => {
            const n = Number(file.agy?.toolStallSlowTimeoutMs);
            return Number.isFinite(n) && n >= 10_000 ? Math.min(600_000, Math.round(n)) : 300_000;
          })(),
          maxThinkingMs: (() => {
            const raw = file.agy?.maxThinkingMs;
            if (raw === 0) return 0;
            const n = Number(raw);
            return Number.isFinite(n) && n >= 10_000 ? Math.min(300_000, Math.round(n)) : 75_000;
          })(),
          maxThinkingChars: (() => {
            const raw = file.agy?.maxThinkingChars;
            if (raw === 0) return 0;
            const n = Number(raw);
            return Number.isFinite(n) && n >= 500 ? Math.min(50_000, Math.round(n)) : 5500;
          })(),
          warmIdleTtlMs: (() => {
            const n = Number(file.agy?.warmIdleTtlMs);
            return Number.isFinite(n) && n >= 60_000 ? Math.min(24 * 3600_000, Math.round(n)) : 2 * 60 * 60_000;
          })(),
          maxConcurrentTurns: normalizeMaxConcurrentTurns(file.agy?.maxConcurrentTurns, 2),
          contextGuard: (file.agy?.contextGuard && typeof file.agy.contextGuard === 'object' && !Array.isArray(file.agy.contextGuard))
            ? { ...file.agy.contextGuard }
            : undefined,
          sessionModelOverrides: (() => {
            const raw = file.agy?.sessionModelOverrides;
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
            const out = {};
            for (const [rawKey, entry] of Object.entries(raw)) {
              const k = String(rawKey ?? '').trim();
              if (!k || k.length > 120 || /\p{Cc}/u.test(k)) continue;
              if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
              const model = String(entry.model ?? '').trim();
              if (!model || model.length > 160 || /\p{Cc}/u.test(model)) continue;
              const effort = String(entry.effort ?? '').trim().toLowerCase();
              out[k] = { model, ...(effort ? { effort } : {}) };
            }
            return out;
          })(),
        };
      })(),
      onebot: normalizeOneBotConfig(file.onebot ?? {}),
      onebotLauncher: normalizeOneBotLauncherConfig(file.onebot?.launcher ?? file.onebotLauncher ?? DEFAULT_ONEBOT_LAUNCHER_CONFIG),
      wechat: normalizeWechatConfig(file.wechat ?? {}),
      ncm: normalizeNcmConfig(file.ncm ?? {}),
      sessionCwd: file.sessionCwd ?? '',
      agentPreset: file.agentPreset ?? 'qq-chat',
      workspaceTitle: file.workspaceTitle ?? 'QQ 聊天',
      ownerQQ: normalizeOwnerQQ(file.ownerQQ),
      proactiveGroupIds: normalizeIdList(file.proactiveGroupIds),
      allow: {
        private: normalizeIdList(file.allow?.private ?? file.allow?.privates ?? []),
        groups: normalizeIdList(file.allow?.groups ?? file.allow?.group ?? []),
      },
      deny: {
        private: normalizeIdList(file.deny?.private ?? file.deny?.privates ?? []),
        groups: normalizeIdList(file.deny?.groups ?? file.deny?.group ?? []),
      },
      ignore: { sendQQ: normalizeIdList(file.ignore?.sendQQ ?? file.ignore?.senders ?? []) },
      allowAllWhenEmpty: file.allowAllWhenEmpty === true,
      ackMessage: file.ackMessage ?? '🤔 收到，正在思考…',
      sendDelayMs: file.sendDelayMs ?? 300,
      questionTimeoutMs: file.questionTimeoutMs ?? 5 * 60 * 1000,
      consolePort: file.consolePort ?? 3120,
      consoleToken: file.consoleToken ?? '',
      pricing: file.pricing ?? null,
      remoteTask: normalizeRemoteTaskConfig(file.remoteTask),
      joinRequests: normalizeJoinRequestsConfig(file.joinRequests),
      security: {
        interceptNotify: true,
        interceptNotifyOwner: true,
        ...(file.security ?? {}),
        normalSessionPolicy: file.security?.normalSessionPolicy === 'conservative' ? 'conservative' : 'permissive',
      },
      slang: {
        enabled: false,
        autoExtract: false,
        extractMinMessages: 30,
        extractCooldownMs: 30 * 60 * 1000,
        inferenceThresholds: [3, 6, 12],
        injectMax: 8,
        learnerPreset: 'qq-chat',
        workspaceTitle: 'QQ 黑话学习',
        autoResearch: false,
        autoConfirm: false,
        onlineLookup: true,
        ...(file.slang ?? {}),
      },
      social: {
        enabled: true,
        triggerProbability: 0.1,
        contextWindow: 20,
        activeCheckMinMs: 10 * 1000,
        activeCheckMaxMs: 30 * 1000,
        activeReplyDelayMinMs: 2 * 1000,
        activeReplyDelayMaxMs: 8 * 1000,
        activeDurationEnabled: true,
        activeDurationMinMs: 15 * 60 * 1000,
        activeDurationMaxMs: 30 * 60 * 1000,
        idleWindowMs: 6 * 60 * 1000,
        idleRetryProbability: 0.25,
        idleRetryWaitMs: 2 * 60 * 1000,
        proactiveEnabled: false,
        proactiveIdleThresholdMs: 30 * 60 * 1000,
        proactiveCheckMinMs: 45 * 60 * 1000,
        proactiveCheckMaxMs: 90 * 60 * 1000,
        proactiveProbability: 0.2,
        skipProbability: 0.15,
        surrenderProbability: 0,
        maxReplyChars: 500,
        mustReplyKeywords: ['哈基米', '小猫', '猫猫', '咪', 'gemini', '在吗'],
        burstEnabled: true,
        burstIntervalMinMs: 350,
        adaptiveShortGap: true,
        burstIntervalMaxMs: 900,
        longGapProbability: 0.1,
        longGapMinMs: 2500,
        longGapMaxMs: 5000,
        ...(file.social ?? {}),
      },
      socialV2: {
        enabled: true,
        autoReplyCheckMs: 30000,
        agentPreset: 'qq-chat-v2',
        provideRecommendations: true,
        activePreset: '',
        customPreset: null,
        customPresets: [],
        tools: {
          getPrompt: true,
          getUnread: true,
          getRecent: true,
          socialState: true,
          sendGroup: true,
          sendPrivate: true,
          reply: true,
          sendBurst: true,
          sendMessage: true,
          waitMessages: true,
          feedback: true,
          getMyRecent: true,
          getMessageDetail: true,
          getActiveMembers: true,
          setWakeConfig: true,
          markRead: true,
          memory: true,
          getImages: true,
          getForwardMsg: true,
          sendPoke: true,
          reactEmoji: true,
          recallMessage: true,
          listStickers: true,
          getStickerImage: true,
          sendSticker: true,
          setStickerRemark: false,
          stickerNote: true,
          collectSticker: true,
          getSelfImage: true,
          sendSelfImage: true,
          sendGeneratedImage: true,
          sendWebImage: true,
          trpgDice: true,
          reminders: true,
          music: true,
        },
        music: { ...DEFAULT_MUSIC_CONFIG },
        wake: {
          defaultMode: 'diving',
          preSleepWaitEnabled: false,
          preSleepWaitMs: 300000,
          recommendedDefaultInfinite: true,
          sleepMinMs: 60000,
          sleepMaxMs: 0,
          recommendedSleepMinMs: 300000,
          recommendedSleepMaxMs: 7200000,
          recommendedProbability: 0.05,
          recommendedKeywords: ['哈基米', '小猫', '猫猫', '咪', 'Gemini', 'gemini'],
          recommendedAtMention: true,
          recommendedNameMention: true,
          recommendedQuestion: false,
          recommendedPoke: true,
          recommendedHint: '推荐一步省流收尾：发言时在 qq_send_message 中直接传入 throughSeq（及可选 stickerId）一步完成回复与已读收尾；不发言则直接调用 qq_mark_read(throughSeq) 结束回合。潜水建议设 infinite: true，普通消息概率 0.05，保留 @/名字/关键词/拍一拍唤醒。',
          batchWindowMs: 2800,
          directBatchWindowMs: 500,
          messageMergeEnabled: true,
          messageMergeWaitMs: 2000,
          privateMessageMergeWaitMs: 600,
          messageMergeMaxWaitMs: 10000,
          maxWakePerMinute: 1,
          maxWakePerHour: 12,
          lockAgentWakeOverride: true,
          noActionLimit: 3,
          maxWakeConfigReminders: 1,
          participationHintEnabled: true,
          proactiveHintEnabled: true,
          chineseThinkingEnabled: true,
          sessionHintOverrides: {},
          sessionWakeOverrides: {},
        },
        send: {
          burstEnabled: true,
          burstMaxMessages: 8,
          burstIntervalMinMs: 350,
        adaptiveShortGap: true,
          burstIntervalMaxMs: 750,
          longGapProbability: 0,
          longGapMinMs: 5000,
          longGapMaxMs: 10000,
          maxSendPerMinute: 20,
          maxSendPerHour: 150,
          maxMessageChars: 500,
          maxGapMs: 10000,
          gapBaseMs: 350,
          gapPerCharMs: 12,
          stickerGapMs: 240,
          fastReturnAfterFirst: true,
          recommendedHint: '单条消息不要用空格断句，中文短句用逗号/顿号或直接连写；分条时每条都要读起来完整，不要把同一句话拆到两条里；普通闲聊建议一次 1~2 条，轻快自然不拖沓；不要连续刷屏。',
        },
        wait: {
          defaultMs: 30000,
          minMs: 5000,
          maxMs: 600000,
          defaultQuietMs: 8000,
          minQuietAfterNewMs: 10000,
        },
        sticker: {
          enabled: true,
          includeBuiltinStickers: true,
          disabledPacks: [],
          syncTtlMs: 60000,
          maxListCount: 100,
          includeInPrompt: true,
          promptMaxStickers: 8,
          sendProbability: 1,
          collect: {
            enabled: true,
            maxPerMinute: 2,
            maxPerHour: 10,
            maxRemarkChars: 20,
          },
        },
        kaomoji: { ...DEFAULT_KAOMOJI_CONFIG },
        proactive: {
          enabled: false,
          ownerPrivateEnabled: false,
          checkIntervalMinMs: 30 * 60 * 1000,
          checkIntervalMaxMs: 90 * 60 * 1000,
          idleThresholdMs: 15 * 60 * 1000,
          probability: 0.2,
          ownerSchedule: normalizeOwnerProactiveSchedule(DEFAULT_OWNER_PROACTIVE_SCHEDULE),
        },
        repeatChain: { ...DEFAULT_REPEAT_CHAIN_CONFIG },
        longForward: { ...DEFAULT_LONG_FORWARD_CONFIG },
        groupWelcome: { ...DEFAULT_GROUP_WELCOME_CONFIG },
        smartChime: { ...DEFAULT_SMART_CHIME_CONFIG },
        silenceJudge: { mode: 'shadow', threshold: 0.45, judgeDriver: 'hybrid' },
        memoryV2: { enabled: true, sleepHour: 3, sleepMinute: 30, groupEpisodes: true, injectMaxChars: 420, ...(file.socialV2?.memoryV2 ?? {}) },
        feedback: {
          maxLength: 500,
          notifyOwnerOnError: false,
        },
        context: {
          recentLimit: 100,
          unreadLimit: 30,
          contextWindow: 20,
          inlineWakeMessages: true,
          wakeMessageLimit: 12,
          wakeRecentLimit: 4,
          wakeMaxChars: 6000,
          privateReadGroupMemory: true,
          privateReadGroupMaxGroups: 3,
          privateReadGroupMaxMessages: 4,
          privateReadGroupMaxChars: 900,
        },
        initialPromptMaxChars: 2000,
        media: {
          maxBytes: 8 * 1024 * 1024,
          maxPixels: 64_000_000,
          maxCount: 5,
        },
        fastPath: {
          enabled: true,
          scopedReadOnlyMcp: 'auto',
          lazyToolGuides: true,
          asyncVisionBackfill: true,
          clientLsSlimMcp: true,
          streamFirstBubble: true,
          streamSentenceSplit: true,
          compactGroupLifePrompt: true,
          simpleQuestionCompact: true,
          promptDiet: true,
          debouncePrewarm: true,
          voiceQueueOverlap: true,
          punctFastDebounce: true,
          directAtTurbo: true,
          adaptiveQuestions: true,
          adaptiveMerge: true,
          streamClosedShort: true,
          smartMergeCadence: true,
          dynamicPromptBudget: true,
          ...(file.socialV2?.fastPath ?? {}),
        },
        ...(file.socialV2 ?? {}),
      },
    };
    if (file.socialV2?.memoryV2 && typeof file.socialV2.memoryV2 === 'object') {
      cfg.socialV2.memoryV2 = {
        enabled: true,
        sleepHour: 3,
        sleepMinute: 30,
        groupEpisodes: true,
        injectMaxChars: 420,
        ...file.socialV2.memoryV2,
      };
    }
    if (file.socialV2?.fastPath && typeof file.socialV2.fastPath === 'object') {
      cfg.socialV2.fastPath = {
        enabled: true,
        scopedReadOnlyMcp: 'auto',
        lazyToolGuides: true,
        asyncVisionBackfill: true,
        clientLsSlimMcp: true,
        streamFirstBubble: true,
        streamSentenceSplit: true,
        compactGroupLifePrompt: true,
        promptDiet: true,
        debouncePrewarm: true,
        voiceQueueOverlap: true,
        punctFastDebounce: true,
        adaptiveQuestions: true,
        adaptiveMerge: true,
        streamClosedShort: true,
        smartMergeCadence: true,
        dynamicPromptBudget: true,
        ...file.socialV2.fastPath,
        directAtTurbo: file.socialV2.fastPath.directAtTurbo !== false,
        simpleQuestionCompact: file.socialV2.fastPath.simpleQuestionCompact !== false,
      };
    }

    cfg.socialV2.tools = {
      getPrompt: true,
      getUnread: true,
      getRecent: true,
      socialState: true,
      sendGroup: true,
      sendPrivate: true,
      reply: true,
      sendBurst: true,
      sendMessage: true,
      waitMessages: true,
      feedback: true,
      getMyRecent: true,
      getMessageDetail: true,
      getActiveMembers: true,
      setWakeConfig: true,
      markRead: true,
      memory: true,
      slangQuery: true,
      slangSubmit: true,
      getImages: true,
      getForwardMsg: true,
      sendPoke: true,
      reactEmoji: true,
      recallMessage: true,
      listStickers: true,
      getStickerImage: true,
      sendSticker: true,
      setStickerRemark: false,
      stickerNote: true,
      collectSticker: true,
      getSelfImage: true,
      sendVoice: false,
      sendSelfImage: true,
      sendGeneratedImage: true,
      sendWebImage: true,
      trpgDice: true,
      reminders: true,
      music: true,
      ...(cfg.socialV2.tools ?? {}),
    };
    cfg.socialV2.music = normalizeMusicConfig(cfg.socialV2?.music ?? DEFAULT_MUSIC_CONFIG);
    cfg.socialV2.trpg = normalizeTrpgConfig(cfg.socialV2?.trpg ?? {});
    cfg.socialV2.tabletop = normalizeTabletopConfig(cfg.socialV2?.tabletop ?? {});
    cfg.socialV2.factCheck = normalizeFactCheckConfig(cfg.socialV2?.factCheck ?? {});
    cfg.socialV2.smartChime = normalizeSmartChimeConfig(cfg.socialV2?.smartChime ?? DEFAULT_SMART_CHIME_CONFIG);
    const isPlainCfgObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
    const rawFileV2 = isPlainCfgObj(file.socialV2) ? file.socialV2 : null;
    const rawFileWake = isPlainCfgObj(rawFileV2?.wake) ? rawFileV2.wake : null;
    const rawFileSend = isPlainCfgObj(rawFileV2?.send) ? rawFileV2.send : null;
    cfg.socialV2.wake = {
      defaultMode: 'diving',
      preSleepWaitEnabled: false,
      preSleepWaitMs: 300000,
      recommendedDefaultInfinite: true,
      sleepMinMs: 60000,
      sleepMaxMs: 0,
      recommendedSleepMinMs: 300000,
      recommendedSleepMaxMs: 7200000,
      recommendedProbability: 0.05,
      recommendedKeywords: ['哈基米', '小猫', '猫猫', '咪', 'Gemini', 'gemini'],
      recommendedAtMention: true,
      recommendedNameMention: true,
      recommendedQuestion: false,
      recommendedPoke: true,
      recommendedHint: '推荐一步省流收尾：发言时在 qq_send_message 中直接传入 throughSeq（及可选 stickerId）一步完成回复与已读收尾；不发言则直接调用 qq_mark_read(throughSeq) 结束回合。潜水建议设 infinite: true，普通消息概率 0.05，保留 @/名字/关键词/拍一拍唤醒。',
      batchWindowMs: 2800,
      directBatchWindowMs: 500,
      messageMergeEnabled: true,
      messageMergeWaitMs: 2000,
      privateMessageMergeWaitMs: 600,
      messageMergeMaxWaitMs: 10000,
      maxWakePerMinute: 1,
      maxWakePerHour: 12,
      lockAgentWakeOverride: true,
      noActionLimit: 3,
      maxWakeConfigReminders: 1,
      participationHintEnabled: true,
      proactiveHintEnabled: true,
      sessionHintOverrides: {},
      ...(isPlainCfgObj(cfg.socialV2?.wake) ? cfg.socialV2.wake : {}),
    };
    cfg.socialV2.send = {
      burstEnabled: true,
      burstMaxMessages: 8,
      burstIntervalMinMs: 350,
        adaptiveShortGap: true,
      burstIntervalMaxMs: 750,
      longGapProbability: 0,
      longGapMinMs: 5000,
      longGapMaxMs: 10000,
      maxSendPerMinute: 20,
      maxSendPerHour: 150,
      maxMessageChars: 500,
      maxGapMs: 10000,
      gapBaseMs: 350,
      gapPerCharMs: 12,
      stickerGapMs: 240,
      fastReturnAfterFirst: true,
      recommendedHint: '单条消息不要用空格断句，中文短句用逗号/顿号或直接连写；分条时每条都要读起来完整，不要把同一句话拆到两条里；普通闲聊建议一次 1~2 条，轻快自然不拖沓；不要连续刷屏。',
      ...(isPlainCfgObj(cfg.socialV2?.send) ? cfg.socialV2.send : {}),
    };
    if (rawFileSend && rawFileSend.stickerGapMs === undefined && (rawFileSend.burstIntervalMinMs !== undefined || rawFileSend.gapBaseMs !== undefined)) {
      cfg.socialV2.send.stickerGapMs = 900;
    }
    cfg.socialV2.wait = {
      defaultMs: 30000,
      minMs: 5000,
      maxMs: 600000,
      defaultQuietMs: 8000,
      minQuietAfterNewMs: 10000,
      ...(isPlainCfgObj(cfg.socialV2?.wait) ? cfg.socialV2.wait : {}),
    };
    cfg.socialV2.proactive = {
      enabled: false,
      ownerPrivateEnabled: false,
      checkIntervalMinMs: 30 * 60 * 1000,
      checkIntervalMaxMs: 90 * 60 * 1000,
      idleThresholdMs: 15 * 60 * 1000,
      probability: 0.2,
      ...(isPlainCfgObj(cfg.socialV2?.proactive) ? cfg.socialV2.proactive : {}),
      ownerSchedule: normalizeOwnerProactiveSchedule(cfg.socialV2?.proactive?.ownerSchedule),
    };
    cfg.socialV2.context = {
      recentLimit: 100,
      unreadLimit: 30,
      contextWindow: 20,
      inlineWakeMessages: true,
      wakeMessageLimit: 12,
      wakeRecentLimit: 4,
      wakeMaxChars: 6000,
      privateReadGroupMemory: true,
      privateReadGroupMaxGroups: 3,
      privateReadGroupMaxMessages: 4,
      privateReadGroupMaxChars: 900,
      ...(isPlainCfgObj(cfg.socialV2?.context) ? cfg.socialV2.context : {}),
    };
    const normMerge = normalizeMessageMergeConfig(cfg.socialV2.wake);
    cfg.socialV2.wake.messageMergeEnabled = normMerge.enabled;
    cfg.socialV2.wake.messageMergeWaitMs = normMerge.waitMs;
    cfg.socialV2.wake.messageMergeMaxWaitMs = normMerge.maxWaitMs;
    if (rawFileWake && rawFileWake.privateMessageMergeWaitMs === undefined && rawFileWake.messageMergeWaitMs !== undefined) {
      cfg.socialV2.wake.privateMessageMergeWaitMs = Math.min(30000, Math.max(200, Math.round(Number(cfg.socialV2.wake.messageMergeWaitMs) || 600)));
    }
    cfg.socialV2.wake.participationHintEnabled = cfg.socialV2.wake.participationHintEnabled !== false;
    cfg.socialV2.wake.proactiveHintEnabled = cfg.socialV2.wake.proactiveHintEnabled !== false;
    if (!cfg.socialV2.wake.sessionHintOverrides || typeof cfg.socialV2.wake.sessionHintOverrides !== 'object' || Array.isArray(cfg.socialV2.wake.sessionHintOverrides)) {
      cfg.socialV2.wake.sessionHintOverrides = {};
    }

    const preserveCustomWakeProb = rawFileV2?.activePreset === 'custom'
      || String(rawFileV2?.activePreset || '').startsWith('custom:')
      || rawFileV2?.activePreset === 'full'
      || Number(rawFileV2?.customPreset?.socialV2?.wake?.recommendedProbability) === 0.08
      || (Array.isArray(rawFileV2?.customPresets) && rawFileV2.customPresets.some((p) => Number(p?.socialV2?.wake?.recommendedProbability) === 0.08));
    if (!preserveCustomWakeProb && cfg.socialV2?.wake && Number(cfg.socialV2.wake.recommendedProbability) === 0.08) {
      cfg.socialV2.wake.recommendedProbability = 0.05;
    }

    cfg.socialV2.voice = {
      enabled: false,
      dir: 'audio',
      maxSeconds: 300,
      maxBytes: 20 * 1024 * 1024,
      maxPerMinute: 2,
      maxPerHour: 10,
      allowAbsolutePath: false,
      defaultVolume: 1,
      loudness: 'normal',
      ffmpegPath: '',
      autoReadback: true,
      ...(cfg.socialV2?.voice ?? {}),
      tts: normalizeTtsConfig(cfg.socialV2?.voice?.tts ?? {}),
    };
    cfg.socialV2.voice.ffmpegPath = normalizeFfmpegPathInput(cfg.socialV2.voice.ffmpegPath);

    cfg.socialV2.sticker = {
      enabled: true,
      includeBuiltinStickers: true,
      disabledPacks: [],
      syncTtlMs: 60000,
      maxListCount: 100,
      includeInPrompt: true,
      promptMaxStickers: 8,
      sendProbability: 1,
      collect: {
        enabled: true,
        maxPerMinute: 2,
        maxPerHour: 10,
        maxRemarkChars: 20,
        ...((cfg.socialV2?.sticker?.collect) ?? {}),
      },
      ...(cfg.socialV2?.sticker ?? {}),
      collect: {
        enabled: true,
        maxPerMinute: 2,
        maxPerHour: 10,
        maxRemarkChars: 20,
        ...((cfg.socialV2?.sticker?.collect) ?? {}),
      },
    };
    cfg.socialV2.sticker.disabledPacks = normalizeDisabledPacks(cfg.socialV2.sticker.disabledPacks);
    cfg.socialV2.sticker.sendProbability = normalizeStickerSendProbability(cfg.socialV2.sticker.sendProbability, 1);
    cfg.socialV2.kaomoji = normalizeKaomojiConfig(cfg.socialV2?.kaomoji, DEFAULT_KAOMOJI_CONFIG);

    cfg.socialV2.media = {
      maxBytes: 8 * 1024 * 1024,
      maxPixels: 64_000_000,
      maxCount: 5,
      ...((cfg.socialV2?.media && typeof cfg.socialV2.media === 'object' && !Array.isArray(cfg.socialV2.media)) ? cfg.socialV2.media : {}),
    };
    cfg.socialV2.affection = normalizeAffectionConfig(cfg.socialV2?.affection ?? DEFAULT_AFFECTION_CONFIG);
    cfg.socialV2.identityLinks = normalizeIdentityLinks(file.socialV2?.identityLinks ?? cfg.socialV2?.identityLinks);

    {
      const raw = Number(cfg.socialV2?.initialPromptMaxChars);
      cfg.socialV2.initialPromptMaxChars = Number.isFinite(raw) && raw > 0
        ? Math.min(8000, Math.max(100, Math.round(raw)))
        : 2000;
    }

    if (cfg.backend === 'agy-cli') {
      try {
        cfg.agy.effort = normalizeReasoningEffort(cfg.agy.effort ?? AGY_DEFAULT_EFFORT);
      } catch (error) {
        log(`⚠️ config.json 的 agy.effort「${cfg.agy.effort}」非法，已回退 ${AGY_DEFAULT_EFFORT}（${error?.message ?? error}）`);
        cfg.agy.effort = AGY_DEFAULT_EFFORT;
      }
      const extMode = isExternalChatBackendMode(cfg.agy.backendMode);
      cfg.dsh.provider = extMode ? cfg.agy.backendMode : 'antigravity';
      cfg.dsh.model = cfg.agy.backendMode === 'openai-compat'
        ? (cfg.agy.externalApi?.openaiModel || cfg.agy.model)
        : (cfg.agy.backendMode === 'gemini-api'
            ? (cfg.agy.externalApi?.geminiModel || cfg.agy.model)
            : cfg.agy.model);
      cfg.dsh.reasoningEffort = extMode ? 'none' : cfg.agy.effort;
      cfg.dsh.authTokenExplicit = false;
    } else {
      cfg.dsh.authTokenExplicit = Boolean(cfg.dsh.authToken);
      try {
        cfg.dsh.reasoningEffort = normalizeReasoningEffort(cfg.dsh.reasoningEffort ?? REASONING_EFFORT_DEFAULT);
      } catch (error) {
        log(`⚠️ config.json 的 dsh.reasoningEffort「${cfg.dsh.reasoningEffort}」非法，已回退 ${REASONING_EFFORT_DEFAULT}（${error?.message ?? error}）`);
        cfg.dsh.reasoningEffort = REASONING_EFFORT_DEFAULT;
      }
    }

    cfg.role = {
      maxInjectChars: ROLE_INJECT_MAX_CHARS_DEFAULT,
      injectEveryNWakes: 12,
      injectDedupeWindowMs: 8000,
      ...(file.role ?? {}),
    };
    if (rawFileV2?.activePreset !== 'custom' && Number(cfg.role.injectEveryNWakes) === 4) {
      cfg.role.injectEveryNWakes = 12;
    }
    const nextMaxChars = applyRoleInjectLimit(cfg.role.maxInjectChars);
    setRoleInjectMaxChars(nextMaxChars);
    if (nextMaxChars !== cfg.role.maxInjectChars) {
      log(`人格注入上限已按范围校正为 ${nextMaxChars} 字符（配置值 ${cfg.role.maxInjectChars}，允许 1000~20000）`);
    }

    cfg.semanticAux = normalizeSemanticAuxConfig(file.semanticAux);
    cfg.douyin = normalizeDouyinConfig(file.douyin ?? DEFAULT_DOUYIN_CONFIG);
    cfg.bilibili = normalizeBiliConfig(file.bilibili);
    cfg.sharedMemory = normalizeSharedMemoryConfig(file.sharedMemory);
    cfg.genericChannel = normalizeGenericChannelConfig(file.genericChannel);
    cfg.companion = normalizeCompanionConfig(file.companion);
    cfg.groupStyle = normalizeGroupStyleConfig(file.groupStyle);
    cfg.updater = normalizeUpdaterConfig(file.updater);
    cfg.desktopPet = normalizeDesktopPetConfig(file.desktopPet);

    return cfg;
}

  function extractMediaFromSegments(segments) {
    const media = [];
    for (const seg of segments ?? []) {
      if (!seg || typeof seg !== 'object') continue;
      const d = seg.data ?? {};
      const emojiFields = {
        emojiId: String(d.emoji_id ?? d.emojiId ?? ''),
        emojiPackageId: String(d.emoji_package_id ?? d.emojiPackageId ?? ''),
        emojiKey: String(d.key ?? ''),
      };
      if (seg.type === 'image') {
        media.push({
          kind: 'image',
          file: String(d.file ?? ''),
          url: String(d.url ?? ''),
          subType: (d.sub_type ?? d.subType) != null ? String(d.sub_type ?? d.subType) : '',
          summary: sanitizeMediaSummary(d.summary),
          ...emojiFields,
        });
      } else if (seg.type === 'mface') {
        media.push({
          kind: 'sticker',
          file: String(d.file ?? ''),
          url: String(d.url ?? ''),
          subType: '1',
          summary: sanitizeMediaSummary(d.summary),
          ...emojiFields,
        });
      } else if (seg.type === 'face') {
        media.push({
          kind: 'face',
          faceId: String(d.id ?? ''),
          url: String(d.url ?? ''),
          summary: sanitizeMediaSummary(d.summary),
        });
      } else if (seg.type === 'video') {
        media.push({
          kind: 'video',
          file: String(d.file ?? ''),
          url: String(d.url ?? ''),
          fileId: String(d.file_id ?? d.fileId ?? ''),
          summary: sanitizeMediaSummary(d.summary || d.file_name || d.name || ''),
        });
      } else if (seg.type === 'record') {
        media.push({
          kind: 'audio',
          file: String(d.file ?? ''),
          url: String(d.url ?? ''),
          fileId: String(d.file_id ?? d.fileId ?? ''),
          summary: sanitizeMediaSummary(d.summary || d.text || ''),
        });
      } else if (seg.type === 'file') {
        const fname = String(d.name ?? d.file ?? '').trim();
        if (/\.(?:mp4|webm|mov|mkv|avi)$/i.test(fname)) {
          media.push({
            kind: 'video',
            file: String(d.file ?? ''),
            url: String(d.url ?? ''),
            fileId: String(d.file_id ?? d.fileId ?? ''),
            summary: sanitizeMediaSummary(fname),
          });
        } else if (/\.(?:mp3|wav|ogg|flac|m4a|aac|amr)$/i.test(fname)) {
          media.push({
            kind: 'audio',
            file: String(d.file ?? ''),
            url: String(d.url ?? ''),
            fileId: String(d.file_id ?? d.fileId ?? ''),
            summary: sanitizeMediaSummary(fname),
          });
        }
      }
    }
    return media;
  }

  function matchesPlatformScopedList(list, kind, idStr, normPlat) {
    for (const raw of Array.isArray(list) ? list : []) {
      const entry = String(raw ?? '').trim();
      if (!entry) continue;
      const m = /^(qq|wechat):(?:(group|private):)?(\d+)$/i.exec(entry);
      if (m) {
        const ePlat = m[1].toLowerCase();
        const eKind = m[2] ? m[2].toLowerCase() : '';
        const eId = String(Number(m[3]));
        if (eId !== String(Number(idStr))) continue;
        if (eKind && eKind !== kind) continue;
        if (normPlat && normPlat === ePlat) return true;
        continue;
      }
      if (entry === idStr) return true;
    }
    return false;
  }

  function allowed(kind, id, cfg, platform = '', { ownerWechatUid } = {}) {
    const s = String(id);
    const p = String(platform ?? '').trim().toLowerCase();
    const normPlat = SUPPORTED_PLATFORMS.includes(p) ? p : '';
    const denyList = cfg?.deny?.[kind] ?? cfg?.deny?.[kind + 's'] ?? [];
    if (matchesPlatformScopedList(denyList, kind, s, normPlat)) return false;
    if (kind === 'private' && (!normPlat || normPlat === 'qq') && cfg?.ownerQQ != null && String(cfg.ownerQQ).trim() !== '' && s === String(cfg.ownerQQ).trim()) {
      return true;
    }
    if (kind === 'private' && normPlat === 'wechat') {
      const ownerWx = (ownerWechatUid ?? (typeof resolveOwnerWechatUid === 'function' ? String(resolveOwnerWechatUid() || '').trim() : ''))
        || (() => { const raw = cleanWechatAccountRef(cfg?.wechat?.ownerWechatId ?? ''); return /^\d+$/.test(raw) ? raw : ''; })();
      if (ownerWx && s === ownerWx) return true;
    }
    const allowList = cfg?.allow?.[kind] ?? cfg?.allow?.[kind + 's'] ?? [];
    if (allowList.length > 0) return matchesPlatformScopedList(allowList, kind, s, normPlat);
    return Boolean(cfg?.allowAllWhenEmpty);
  }

  function canonicalV2Key(key) {
    return canonicalPlatformSessionKey(key);
  }

  function encodeSelfKey(key) {
    const canonical = canonicalV2Key(key);
    if (!canonical) return '';
    const parsed = parsePlatformKey(canonical);
    if (!parsed) return '';
    return `qqb-${parsed.kind === 'group' ? 'g' : 'p'}-${parsed.id}-${crypto.randomBytes(16).toString('hex')}`;
  }

  return {
    KNOWN_AGENT_TOKENS,
    CONVERSATION_TOKENS,
    EXTRA_PROTECTED_TOKENS,
    rememberAgentToken,
    forgetAgentToken,
    rememberProtectedCredential,
    hasKnownTokenFragment,
    redactSensitiveText,
    loadConfig,
    extractMediaFromSegments,
    matchesPlatformScopedList,
    allowed,
    canonicalV2Key,
    encodeSelfKey,
  };
}
