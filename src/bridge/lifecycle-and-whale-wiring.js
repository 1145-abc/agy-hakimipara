/**
 * 桥接主进程会话身份路由、微信 4.x 网关装配、控制台启动桥接与异步优雅停机控制器
 * (src/bridge/lifecycle-and-whale-wiring.js)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { isExternalChatBackendMode } from '../external-chat-backend.js';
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
  trpgStore = null,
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
  confirmedSlangListV2 = null,
  toModelMedia = null,
  semanticAux,
  sanitizeDisplayName,
  sanitizeUntrustedText,
  hasKnownTokenFragment,
  redactKnownTokensOnly,
  rememberProtectedCredential,
  appendActivity,
  log,
}) {
  const visionDescCache = new Map();
  const MAX_VISION_DESC_CACHE = 128;
  const VISION_BLIND_FALLBACK_RE = /(?:qq_get_message_images|无法查看图片|看不到图片|未收到图片|没有看到图片|请提供图片路径|缺少会话令牌|agent\s*token)/i;

  function cleanVisionModelText(raw) {
    let s = String(raw || '').trim();
    if (!s) return '';
    const replyMatches = [...s.matchAll(/<cat-reply\b[^>]*>([\s\S]*?)<\/cat-reply>/gi)];
    if (replyMatches.length > 0) {
      s = replyMatches.map((m) => String(m[1] || '').trim()).filter(Boolean).join(' ');
    }
    s = s
      .replace(/<\/?cat-reply\b[^>]*>/gi, '')
      .replace(/<cat-silent\b[^>]*\/?>/gi, '')
      .replace(/<lookup\b[^>]*\/?>/gi, '')
      .replace(/^\s*\[(?:SILENT|SKIP|NO_REPLY)\]\s*$/i, '')
      .trim();
    if (!s || /^[。\.…·\s]+$/.test(s) || VISION_BLIND_FALLBACK_RE.test(s)) return '';
    return s;
  }

  function stageWhaleVisionMediaCacheFile(buf, mimeType, shaHex) {
    const cacheDir = path.join(STATE_DIR, 'media-cache');
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const mimeLower = String(mimeType || '').toLowerCase();
    const ext = mimeLower.includes('png')
      ? '.png'
      : (mimeLower.includes('webp') ? '.webp' : (mimeLower.includes('gif') ? '.gif' : '.jpg'));
    const safeHex = /^[0-9a-f]{12,64}$/i.test(String(shaHex || ''))
      ? String(shaHex).toLowerCase().slice(0, 24)
      : crypto.createHash('sha256').update(buf).digest('hex').slice(0, 24);
    const filePath = path.join(cacheDir, `img_${safeHex}${ext}`);
    if (!fs.existsSync(filePath)) {
      const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, buf, { mode: 0o600 });
      fs.renameSync(tmp, filePath);
    }
    try {
      const entries = fs.readdirSync(cacheDir)
        .filter((n) => /^img_[0-9a-f]{12,40}\.(?:png|jpe?g|webp|gif)$/i.test(n));
      if (entries.length > 160) {
        const sorted = entries
          .map((n) => {
            const fp = path.join(cacheDir, n);
            let mtimeMs = 0;
            try { mtimeMs = fs.statSync(fp).mtimeMs; } catch {}
            return { fp, mtimeMs };
          })
          .sort((a, b) => a.mtimeMs - b.mtimeMs);
        for (let i = 0; i < sorted.length - 120; i += 1) {
          try { fs.unlinkSync(sorted[i].fp); } catch {}
        }
      }
    } catch {}
    return filePath;
  }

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
    semanticAux,
    reminderStore,
    trpgStore,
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
    querySlangFn: typeof confirmedSlangListV2 === 'function'
      ? (q, sc) => confirmedSlangListV2(sc, { query: q, limit: 6 })
      : null,
    canDirectInlineImagesFn: () => {
      const c = getCfg() || {};
      return isExternalChatBackendMode(c.agy?.backendMode) && c.agy?.externalApi?.visionEnabled !== false;
    },
    stageInboundImageFn: async ({ buf, base64, mimeType, sha256 }) => {
      const rawBuf = Buffer.isBuffer(buf)
        ? buf
        : (base64 ? Buffer.from(String(base64).trim(), 'base64') : null);
      if (!rawBuf || !rawBuf.length) return '';
      let normBuf = rawBuf;
      let normMime = mimeType || 'image/png';
      if (typeof toModelMedia === 'function') {
        try {
          const prep = await toModelMedia(rawBuf, normMime, '微信识图');
          if (prep?.ok && Buffer.isBuffer(prep.buffer) && prep.buffer.length > 0) {
            normBuf = prep.buffer;
            normMime = prep.mimeType || normMime;
          }
        } catch {}
      }
      return stageWhaleVisionMediaCacheFile(normBuf, normMime, sha256);
    },
    describeImageFn: async ({ base64, mimeType, prompt, sha256 }) => {
      const cleanB64 = String(base64 || '').trim();
      if (!cleanB64) return '';
      const rawBuf = Buffer.from(cleanB64, 'base64');
      if (!rawBuf.length) return '';
      const imgSha = /^[0-9a-f]{16,64}$/i.test(String(sha256 || ''))
        ? String(sha256).toLowerCase()
        : crypto.createHash('sha256').update(rawBuf).digest('hex');
      const taskPrompt = String(prompt || '简短描述这张微信图片或表情包的主体、情绪和文字，看不清请直说。').trim().slice(0, 400);
      const cacheKey = `${imgSha}:${crypto.createHash('sha1').update(taskPrompt).digest('hex').slice(0, 10)}`;
      const cachedHit = visionDescCache.get(cacheKey);
      if (cachedHit) {
        visionDescCache.delete(cacheKey);
        visionDescCache.set(cacheKey, cachedHit);
        return cachedHit;
      }

      const rememberCache = (desc) => {
        const cleaned = cleanVisionModelText(desc);
        if (!cleaned) return '';
        visionDescCache.set(cacheKey, cleaned);
        while (visionDescCache.size > MAX_VISION_DESC_CACHE) {
          const oldest = visionDescCache.keys().next().value;
          if (oldest === undefined) break;
          visionDescCache.delete(oldest);
        }
        return cleaned;
      };

      let normBuf = rawBuf;
      let normMime = mimeType || 'image/png';
      if (typeof toModelMedia === 'function') {
        try {
          const prep = await toModelMedia(rawBuf, normMime, '微信识图');
          if (prep?.ok && Buffer.isBuffer(prep.buffer) && prep.buffer.length > 0) {
            normBuf = prep.buffer;
            normMime = prep.mimeType || normMime;
          }
        } catch {}
      }

      try {
        const aux = await semanticAux?.describeImageWithLlm?.({
          base64Data: normBuf.toString('base64'),
          mimeType: normMime,
          contextText: taskPrompt,
          timeoutMs: 20_000,
        });
        const cachedAux = rememberCache(aux);
        if (cachedAux) return cachedAux;
      } catch {}

      if (!getDshReady() || typeof waitLearnerTurn !== 'function') return '';
      const stagedPath = stageWhaleVisionMediaCacheFile(normBuf, normMime, imgSha);
      const sid = 'whale-wx:vision';
      const prevLock = genericChannelLocks?.get?.(sid) || Promise.resolve();
      let releaseVisionLock;
      const nextLock = new Promise((r) => { releaseVisionLock = r; });
      const lockChain = prevLock.then(() => nextLock);
      genericChannelLocks?.set?.(sid, lockChain);
      await prevLock;
      try {
        const recheck = visionDescCache.get(cacheKey);
        if (recheck) return recheck;
        const api = getApi();
        const cfg = getCfg() || {};
        learnerSessions.add(sid);
        await api.sessions.create({ sessionId: sid, agentPreset: cfg.slang?.learnerPreset || 'qq-chat' });
        api.events.follow?.(sid);
        try { api.rotateSessionConversation?.(sid, 'whale_vision_stateless'); } catch {}
        await ensureChatModel(sid, '');
        learnerCollectors.delete(sid);
        const visionPrompt = [
          '<!-- qq-cat-sandbox -->',
          '【微信图片/表情包客观识图任务】',
          `受控图片路径：${stagedPath}`,
          `若当前请求尚未直接内联附带图片画面，请立即调用一次 \`read_file\`（参数 \`Path\`: ${JSON.stringify(stagedPath)}）查看该图片文件；严禁调用任何 \`qq_*\` 工具，严禁输出 \`<cat-reply>\` 或 \`<cat-silent/>\` 等 XML 标签。`,
          `看完画面后，请直接输出纯文本客观描述（包含主体、表情动作与图中可见文字）：${taskPrompt}`,
        ].join('\n');
        const wp = waitLearnerTurn(sid, 45_000);
        const acc = await api.sessions.prompt({
          sessionId: sid,
          mode: 'queue',
          rawEnvelope: true,
          registerSandbox: true,
          promptPreview: `[微信4.x·识图] ${path.basename(stagedPath)}`,
          content: [{ type: 'text', text: visionPrompt }],
        });
        if (!acc?.result?.ok) {
          wp.cancel?.('vision rejected');
          wp.catch(() => {});
          return '';
        }
        const rawOut = await wp;
        try { api.rotateSessionConversation?.(sid, 'whale_vision_done'); } catch {}
        return rememberCache(rawOut);
      } finally {
        releaseVisionLock?.();
        if (genericChannelLocks?.get?.(sid) === lockChain) {
          genericChannelLocks.delete(sid);
        }
      }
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
