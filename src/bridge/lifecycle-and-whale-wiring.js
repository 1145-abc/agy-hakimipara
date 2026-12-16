/**
 * 桥接主进程会话身份路由、微信 4.x 网关装配、控制台启动桥接与异步优雅停机控制器
 * (src/bridge/lifecycle-and-whale-wiring.js)
 */
import http from 'node:http';
import path from 'node:path';
import { createWhaleWeChatAdapter } from '../whale-wechat-adapter.js';
import {
  DESKTOP_PET_SESSION_KEY,
  createDesktopPetChatRunner,
} from '../desktop-pet.js';
import { isVirtualSystemFriend, isVirtualSystemUid } from '../contacts-filter.js';
import { startConsoleServerRuntime } from './console-server-runtime.js';
import {
  ADMIN_ONLY_V2_PATHS,
  TOKENLESS_AGENT_ALLOWED_PREFIXES,
  createConsoleAuthAndTurnGuards,
} from './aux-runtime-wiring.js';

/**
 * 将推理引擎内部 sessionId 解析为真实业务会话 key。
 * 修复 Bug 2：避免 `whale-wx:wechat:group:*` / `whale-wx:wechat:private:*` 因加入 `learnerSessions`
 * 而被误判为 `'slang:learner'`，确保私聊 ContextGuard 覆盖、会话令牌与 MCP 权限档位准确绑定。
 */
export function resolveLogicalSessionKey(sid, {
  reverse = null,
  learnerSessions = null,
  slangLearnerSessionId = null,
} = {}) {
  const s = String(sid || '').trim();
  if (!s) return '';
  const mapped = reverse?.get?.(s);
  if (mapped) return String(mapped);
  if (s.startsWith('whale-wx:')) {
    const inner = s.slice('whale-wx:'.length);
    if (inner === 'vision') return 'whale-wx:vision';
    if (/^wechat:(?:group|private):/.test(inner)) return inner;
  }
  if (s.startsWith('bili-')) return s;
  if (s === DESKTOP_PET_SESSION_KEY || s.startsWith('desktop:')) return s;
  if (s.startsWith('generic:')) return s;
  if (learnerSessions?.has?.(s) || (slangLearnerSessionId && s === slangLearnerSessionId)) {
    return 'slang:learner';
  }
  return '';
}

export function createAgySessionResolvers({
  reverse,
  learnerSessions,
  getSlangLearnerSessionId = () => null,
  findSocialV2StateReadOnly = () => null,
  getSocialV2State = null,
  biliRuntime = null,
  getBiliSessionToken = () => '',
  isGroupSessionKey = () => false,
  getCfg = () => ({}),
} = {}) {
  const resolveKey = (sid) => resolveLogicalSessionKey(sid, {
    reverse,
    learnerSessions,
    slangLearnerSessionId: getSlangLearnerSessionId(),
  });

  const resolveSessionToken = (sid) => {
    const k = resolveKey(sid);
    if (!k || k === 'slang:learner' || k === 'whale-wx:vision') return '';
    const v2st = findSocialV2StateReadOnly(k)
      || (typeof getSocialV2State === 'function' && /^(?:(?:qq|wechat):)?(?:group|private):/.test(k)
        ? getSocialV2State(k)
        : null);
    if (v2st?.agentToken) return String(v2st.agentToken);
    if (biliRuntime?.sessionTokens?.has?.(k)) return String(biliRuntime.sessionTokens.get(k) || '');
    if (/^(?:bili-dm:\d{1,20}|bili-inbox:\d{1,20}|bili-roam(?:-comment)?)$/.test(k)) {
      return String(getBiliSessionToken(k) || '');
    }
    return '';
  };

  const resolveMcpProfile = (sid) => {
    const k = resolveKey(sid);
    if (!k || k === 'slang:learner' || k === 'whale-wx:vision') return '';
    if (isGroupSessionKey(k)) {
      return getCfg()?.socialV2?.fastPath?.scopedReadOnlyMcp === true ? 'group_readonly' : 'group_scoped';
    }
    return 'full';
  };

  return {
    resolveKey,
    resolveSessionToken,
    resolveMcpProfile,
  };
}

/**
 * 修复 Bug 1：兼容 `getStickerImageData` 直接返回 `entry`（或 `{ entry, buffer }`）
 * 以及 `readStickerImageBuffer` 返回 `{ buffer: Buffer }`（或裸 `Buffer`）的真实运行时契约。
 */
export async function resolveWhaleStickerBuffer({
  stickerId,
  sessionKey,
  getStickerImageData,
  readStickerImageBuffer,
} = {}) {
  if (!stickerId || typeof getStickerImageData !== 'function') return null;
  let raw;
  try {
    raw = await getStickerImageData(stickerId, sessionKey);
  } catch {
    return null;
  }
  if (!raw) return null;
  const entry = raw.entry && typeof raw.entry === 'object' ? raw.entry : raw;
  if (!entry || typeof entry !== 'object') return null;
  let buf = Buffer.isBuffer(raw.buffer) ? raw.buffer : null;
  if (!buf && typeof readStickerImageBuffer === 'function') {
    const readRes = await readStickerImageBuffer(entry);
    buf = Buffer.isBuffer(readRes)
      ? readRes
      : (Buffer.isBuffer(readRes?.buffer) ? readRes.buffer : null);
  }
  if (!Buffer.isBuffer(buf) || buf.length === 0) return null;
  const urlOrFile = String(entry.file || entry.url || '');
  const cleanPath = urlOrFile.replace(/^local:\/\//i, '').split('?')[0];
  return {
    id: String(entry.id || stickerId),
    buffer: buf,
    entry,
    ext: path.extname(cleanPath) || '',
  };
}

export function createWhaleWeChatBridgeInstance({
  STATE_DIR,
  getCfg,
  getCurrentMode,
  getDshReady,
  getIsAgyBackend,
  getApi,
  getSocialV2,
  getSocialV2State,
  saveSocialV2State,
  sqliteMemory,
  sharedMemory,
  companionState,
  agyDailySchedule,
  silenceJudge,
  reminderStore,
  wechatHealth,
  wechatEntityIds,
  sessionTransportMap,
  memContactsCache,
  applyContactsSnapshot,
  allowed,
  isOwnerUser,
  isOwnerWechatSessionKey,
  getOwnerInteropContext,
  desktopPetRuntime,
  resolveSessionRole,
  readRoleState,
  writeRoleState,
  readRoleContent,
  roleFilePath,
  sanitizeRoleName,
  getRoleInjectMaxChars,
  genericChannelLocks,
  genericWakeCounter,
  learnerSessions,
  learnerCollectors,
  waitLearnerTurn,
  ensureChatModel,
  getStickerImageData,
  readStickerImageBuffer,
  getVisibleStickerEntries,
  getStickerEntries,
  semanticAux,
  sanitizeDisplayName,
  sanitizeUntrustedText,
  hasKnownTokenFragment,
  redactKnownTokensOnly,
  rememberProtectedCredential,
  appendActivity,
  log,
}) {
  return createWhaleWeChatAdapter({
    stateDir: STATE_DIR,
    getCfg,
    getCurrentMode,
    getDshReady,
    getIsAgyBackend,
    getApi,
    getSocialV2,
    getSocialV2State,
    saveSocialV2State,
    sqliteMemory,
    sharedMemory,
    companionState,
    agyDailySchedule,
    silenceJudge,
    reminderStore,
    wechatHealth,
    wechatEntityIds,
    sessionTransportMap,
    memContactsCache,
    applyContactsSnapshot,
    allowed,
    isOwnerUser,
    getOwnerInteropContext,
    onOwnerCrossChannelBubble: (k, dir, txt) => {
      if (isOwnerWechatSessionKey(k)) {
        desktopPetRuntime?.notifyCrossChannelOwnerMessage?.({ channel: 'wechat', direction: dir, text: txt });
      }
    },
    resolveSessionRole,
    readRoleState,
    writeRoleState,
    readRoleContent,
    roleFilePath,
    sanitizeRoleName,
    getRoleInjectMaxChars,
    genericChannelLocks,
    genericWakeCounter,
    learnerSessions,
    learnerCollectors,
    waitLearnerTurn,
    ensureChatModel,
    resolveStickerBufferFn: (stickerId, sessionKey) => resolveWhaleStickerBuffer({
      stickerId,
      sessionKey,
      getStickerImageData,
      readStickerImageBuffer,
    }),
    getPromptStickersSummaryFn: (sessionKey) => getVisibleStickerEntries(getStickerEntries(), sessionKey)
      .slice(0, 8)
      .map((e) => `${e.id}(${e.desc || e.localNote || '表情'})`)
      .join('、'),
    describeImageFn: async ({ base64, mimeType, prompt }) => {
      const aux = await semanticAux?.describeImageWithLlm?.({
        base64Data: base64,
        mimeType,
        contextText: prompt,
        timeoutMs: 20_000,
      });
      if (aux) return aux;
      if (!getDshReady()) return '';
      const api = getApi();
      const cfg = getCfg();
      const sid = 'whale-wx:vision';
      learnerSessions.add(sid);
      await api.sessions.create({ sessionId: sid, agentPreset: cfg.slang?.learnerPreset || 'qq-chat' });
      api.events.follow?.(sid);
      await ensureChatModel(sid, '');
      learnerCollectors.delete(sid);
      const wp = waitLearnerTurn(sid, 25_000);
      const acc = await api.sessions.prompt({
        sessionId: sid,
        mode: 'queue',
        content: [
          { type: 'image', mediaType: mimeType, data: base64, name: 'wx-vision.png' },
          { type: 'text', text: prompt },
        ],
      });
      if (!acc?.result?.ok) {
        wp.cancel?.('vision rejected');
        wp.catch(() => {});
        return '';
      }
      return wp;
    },
    sanitizeDisplayName,
    sanitizeUntrustedText,
    hasKnownTokenFragment,
    redactKnownTokensOnly,
    rememberProtectedCredential,
    appendActivity,
    log,
  });
}

export function launchBridgeConsoleServer(ctx) {
  const {
    cfg,
    STATE_DIR,
    loadOrCreateConsoleToken,
    loadOrCreateDesktopOwnerToken,
    rememberProtectedCredential,
    findSocialV2StateReadOnly,
    reverse,
    getState,
    hasActiveSemanticAuxTurns,
    v2TurnStartAt,
    learnerCollectors,
    biliRuntime,
    isOwnerChatSessionKey,
    isOwnerBiliSessionKey,
    memContactsCache,
    resolveSessionDisplayMetaImpl,
    buildLiveSessionDisplayPayloadImpl,
    getDshReady,
    getIsAgyBackend,
    getApi,
    getSocialV2,
    getSocialV2State,
    saveSocialV2State,
    sqliteMemory,
    sharedMemory,
    companionState,
    agyDailySchedule,
    genericChannelLocks,
    learnerSessions,
    waitLearnerTurn,
    ensureChatModel,
    currentRoleHintV2,
    resolveSessionRole,
    readRoleState,
    getSelfUserId,
    getSelfDisplayName,
    allowed,
    isOwnerPrivateSessionKey,
    getOwnerInteropContext,
    sanitizeUntrustedText,
    redactKnownTokensOnly,
    appendActivity,
    log,
    runtimeParams,
  } = ctx;

  const port = cfg.consolePort ?? 3100;
  const configuredToken = String(cfg.consoleToken ?? '').trim();
  const tokenValid = configuredToken.length >= 16 && configuredToken.length <= 128 && /^[A-Za-z0-9_-]+$/.test(configuredToken);
  let consoleToken = tokenValid ? configuredToken : loadOrCreateConsoleToken();
  const desktopOwnerToken = loadOrCreateDesktopOwnerToken();
  rememberProtectedCredential(consoleToken);
  rememberProtectedCredential(desktopOwnerToken);
  if (!consoleToken) throw new Error('控制台令牌为空：拒绝以无鉴权方式启动控制台 API');
  if (!tokenValid && configuredToken) log('控制台 config.consoleToken 长度/字符不合法，已忽略并回退到自动生成令牌');
  if (!configuredToken) log('控制台未配置 consoleToken，已自动生成并保存到 state/console-token');

  const {
    tokenEq,
    agentTokenOk,
    hasActiveNonOwnerCatTurn,
  } = createConsoleAuthAndTurnGuards({
    findSocialV2StateReadOnly,
    reverse,
    getState,
    hasActiveSemanticAuxTurns,
    v2TurnStartAt,
    learnerCollectors,
    biliRuntime,
    isOwnerChatSessionKey,
    isOwnerBiliSessionKey,
  });

  function resolveSessionDisplayMeta(key, contacts = memContactsCache, overviewCacheRef = null) {
    return resolveSessionDisplayMetaImpl(key, contacts, overviewCacheRef);
  }
  function buildLiveSessionDisplayPayload(rawStatus, history = [], contacts = memContactsCache) {
    return buildLiveSessionDisplayPayloadImpl(rawStatus, history, contacts);
  }

  const chatWithDesktopPet = createDesktopPetChatRunner({
    stateDir: STATE_DIR,
    getCfg: () => cfg,
    getDshReady,
    getIsAgyBackend,
    getApi,
    getSocialV2,
    getSocialV2State,
    saveSocialV2State,
    sqliteMemory,
    sharedMemory,
    companionState,
    agyDailySchedule,
    genericChannelLocks,
    learnerSessions,
    learnerCollectors,
    waitLearnerTurn,
    ensureChatModel,
    currentRoleHintV2,
    resolveSessionRole,
    readRoleState,
    getSelfUserId,
    getSelfDisplayName,
    allowed,
    isOwnerPrivateSessionKey,
    getOwnerInteropContext,
    sanitizeUntrustedText,
    redactKnownTokensOnly,
    appendActivity,
    log,
  });

  return startConsoleServerRuntime({
    ...runtimeParams,
    port,
    tokenEq,
    agentTokenOk,
    desktopOwnerToken,
    getConsoleToken: () => consoleToken,
    setConsoleToken: (v) => { consoleToken = v; },
    hasActiveNonOwnerCatTurn,
    resolveSessionDisplayMeta,
    buildLiveSessionDisplayPayload,
    adminOnlyV2Paths: ADMIN_ONLY_V2_PATHS,
    tokenlessAgentAllowedPrefixes: TOKENLESS_AGENT_ALLOWED_PREFIXES,
    chatWithDesktopPet,
    isBlockedAvatarUid: (uid) => { if (isVirtualSystemUid(uid)) return true; return false; },
    guardResponseAlive: (res) => (!(res.headersSent || res.writableEnded || res.destroyed) ? true : undefined),
    markConnectionClose: (res) => { res.setHeader('Connection', 'close'); },
    probeExistingBridgePort: (port, cb) => http.get(`http://127.0.0.1:${port}/api/status`, { timeout: 1200 }, cb),
    isVirtualSystemFriend,
  });
}

/**
 * 修复 Bug 4：单飞异步优雅停机控制器，带超时兜底等待所有异步子进程/沙箱关闭后再落盘释放锁并退出，
 * 彻底消除同步 `process.exit(0)` 导致的孤儿桥接/扩展子进程残留。
 */
export function createGracefulShutdownController({
  getStopHooks = () => [],
  closeWarmProcesses = () => {},
  flushSocialV2State = () => {},
  closeConsoleServers = () => {},
  closeSqliteMemory = () => {},
  closeRuntimeDb = () => {},
  saveState = () => {},
  releaseLock = () => {},
  log = () => {},
  exitFn = (code) => process.exit(code),
  timeoutMs = 1500,
} = {}) {
  let fullStopPromise = null;
  let exitPromise = null;

  async function runStopSequence({ closeServers = true } = {}) {
    const pendingAsync = [];
    for (const fn of getStopHooks()) {
      if (typeof fn !== 'function') continue;
      try {
        const ret = fn();
        if (ret && typeof ret.then === 'function') {
          pendingAsync.push(Promise.resolve(ret).catch(() => {}));
        }
      } catch {}
    }
    try {
      const warmRet = closeWarmProcesses();
      if (warmRet && typeof warmRet.then === 'function') {
        pendingAsync.push(Promise.resolve(warmRet).catch(() => {}));
      }
    } catch {}

    if (pendingAsync.length > 0 && timeoutMs > 0) {
      let timer = null;
      await Promise.race([
        Promise.allSettled(pendingAsync),
        new Promise((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
    }

    try { flushSocialV2State(); } catch {}
    if (closeServers) {
      try { closeConsoleServers(); } catch {}
    }
    try { closeSqliteMemory(); } catch {}
    try { closeRuntimeDb(); } catch {}
  }

  function gracefulStopAllSubsystems({ closeServers = true } = {}) {
    if (closeServers) {
      if (!fullStopPromise) {
        fullStopPromise = runStopSequence({ closeServers: true });
      }
      return fullStopPromise;
    }
    return runStopSequence({ closeServers: false });
  }

  function exitBridgeGracefully(reason = '') {
    if (exitPromise) return exitPromise;
    if (reason) {
      try { log(reason); } catch {}
    }
    exitPromise = (async () => {
      try {
        await gracefulStopAllSubsystems({ closeServers: true });
      } catch {}
      try { saveState(); } catch {}
      try { releaseLock(); } catch {}
      exitFn(0);
    })();
    return exitPromise;
  }

  return {
    gracefulStopAllSubsystems,
    exitBridgeGracefully,
  };
}
