/**
 * GEMINI 桌宠核心运行时 (src/desktop-pet.js)
 *
 * 融合四套开源桌宠设计：
 * 1. hunmer/aboutme-pets (pets/gemini 帧动画规范与本地磁盘缓存降级)
 * 2. KCFindstr/hagemi-pet-agy & LYW199911/DesktopGeminiGirl (12fps 帧率与 60fps 拖拽倾角物理分离 + 漫画气泡 + 4 情绪标签)
 * 3. Mieksido/surfcore surfpet (pet-host.json 宿主发现清单 + workStatus/情绪 SSE 实时同步 + focusMode 专注免打扰)
 * 4. AGY 哈基米原生跨端猫的记忆互通 (desktop:pet ↔ 主人 QQ 私聊 ↔ 主人微信私聊 双向记忆共享，零 Electron 依赖)
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { buildPrivateCrossGroupMemory } from './bm25-search.js';
import { isGroupSessionKey, parsePlatformKey } from './platform-key.js';
import { normalizeTtsConfig, synthesizeSpeech } from './tts-engine.js';

export const DESKTOP_PET_SESSION_KEY = 'desktop:pet';

function resolveOwnerChannelLabel(key) {
  const k = String(key || '').trim();
  if (k === DESKTOP_PET_SESSION_KEY) return '桌面桌宠';
  if (k.startsWith('wechat:')) return '微信私聊';
  return 'QQ私聊';
}

export function buildOwnerRecentCrossChannelDialog({
  socialV2,
  currentKey = DESKTOP_PET_SESSION_KEY,
  ownerQq = '',
  ownerWechatId = '',
  isOwnerPrivateSessionKey = null,
  sanitize = (s) => String(s ?? ''),
  maxPerChannel = 5,
  maxTotal = 7,
  maxChars = 640,
  maxAgeMs = 48 * 3600 * 1000,
  nowMs = Date.now(),
} = {}) {
  if (!(socialV2?.conversations instanceof Map)) return { lines: [], block: '' };
  const cur = String(currentKey || '').trim();
  const curIsQqOwner = Boolean(ownerQq && (cur === `qq:private:${ownerQq}` || cur === `private:${ownerQq}`));
  const qqStr = String(ownerQq || '').trim();
  const wxStr = String(ownerWechatId || '').trim();
  const candidateKeys = new Set();
  if (cur !== DESKTOP_PET_SESSION_KEY) candidateKeys.add(DESKTOP_PET_SESSION_KEY);
  if (qqStr && !curIsQqOwner) {
    candidateKeys.add(`qq:private:${qqStr}`);
    candidateKeys.add(`private:${qqStr}`);
  }
  if (wxStr && cur !== `wechat:private:${wxStr}`) {
    candidateKeys.add(`wechat:private:${wxStr}`);
  }
  if (typeof isOwnerPrivateSessionKey === 'function') {
    for (const k of socialV2.conversations.keys()) {
      if (k === cur) continue;
      if (curIsQqOwner && (k === `qq:private:${qqStr}` || k === `private:${qqStr}`)) continue;
      if (isOwnerPrivateSessionKey(k)) candidateKeys.add(k);
    }
  }
  const items = [];
  const seenDedupe = new Set();
  for (const k of candidateKeys) {
    const st = socialV2.conversations.get(k);
    const recent = Array.isArray(st?.recentMessages) ? st.recentMessages.slice(-Math.max(1, maxPerChannel)) : [];
    const channelLabel = resolveOwnerChannelLabel(k);
    for (let idx = 0; idx < recent.length; idx += 1) {
      const m = recent[idx];
      if (!m) continue;
      const rawText = String(m.plain ?? m.text ?? '').replace(/\s+/g, ' ').trim();
      if (!rawText) continue;
      const ts = Number(m.ts ?? m.timestamp) || 0;
      if (ts > 0 && maxAgeMs > 0 && nowMs - ts > maxAgeMs) continue;
      const who = m.isSelf ? '你' : '主人';
      const clean = sanitize(rawText).replace(/\s+/g, ' ').trim().slice(0, 130);
      if (!clean) continue;
      const dedupeKey = `${channelLabel}|${who}|${clean}`;
      if (seenDedupe.has(dedupeKey)) continue;
      seenDedupe.add(dedupeKey);
      items.push({ ts, order: items.length, line: `[近期跨端·${channelLabel}] ${who}：${clean}` });
    }
  }
  if (!items.length) return { lines: [], block: '' };
  items.sort((a, b) => (a.ts && b.ts && a.ts !== b.ts ? a.ts - b.ts : a.order - b.order));
  const picked = items.slice(-Math.max(1, maxTotal));
  const lines = [];
  let usedChars = 0;
  for (const it of picked) {
    if (usedChars + it.line.length > maxChars && lines.length > 0) break;
    lines.push(it.line);
    usedChars += it.line.length + 1;
  }
  if (!lines.length) return { lines: [], block: '' };
  const bulletBody = lines.map((l) => `- ${l.replace(/^\[近期跨端·/, '[')}`).join('\n');
  const block = `【主人跨端近期对话（桌面桌宠 ↔ QQ ↔ 微信同一只猫实时互通，可直接接续刚才的话题）】\n${bulletBody}`;
  return { lines, block };
}

export const PET_SKINS = Object.freeze(['crosspet-hagemi', 'gemini-rig', 'aboutme-gemini', 'custom-avatar']);

export const PET_EMOTIONS = Object.freeze(['confident', 'curious', 'shocked', 'sleepy']);

export const PET_WORK_STATUSES = Object.freeze([
  'idle',
  'listening',
  'thinking',
  'speaking',
  'sleeping',
  'dragging',
  'dizzy',
  'focus',
]);

const ABOUTME_REPO_SLUG = 'hunmer/aboutme-pets';

export const ABOUTME_GEMINI_CDN_BASES = Object.freeze([
  `https://cdn.jsdelivr.net/gh/${ABOUTME_REPO_SLUG}@main/pets/gemini/`,
  `https://raw.githubusercontent.com/${ABOUTME_REPO_SLUG}/main/pets/gemini/`,
]);

export const DEFAULT_DESKTOP_PET_CONFIG = Object.freeze({
  enabled: true,
  skin: 'crosspet-hagemi',
  fps: 12,
  scale: 1,
  focusMode: false,
  voiceEnabled: false,
  syncMemoryWithChat: true,
  mirrorCrossChannelBubble: true,
  petName: '',
});

function cleanStr(v, maxLen = 120) {
  return typeof v === 'string' ? v.trim().slice(0, maxLen) : '';
}

export function normalizeDesktopPetConfig(raw = {}, prev = null) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const old = prev && typeof prev === 'object' && !Array.isArray(prev) ? prev : {};
  const merged = { ...DEFAULT_DESKTOP_PET_CONFIG, ...old, ...src };
  const rawSkin = cleanStr(merged.skin, 32);
  const skin = PET_SKINS.includes(rawSkin) ? rawSkin : DEFAULT_DESKTOP_PET_CONFIG.skin;
  const fpsNum = Number(merged.fps);
  const fps = Number.isFinite(fpsNum) ? Math.min(24, Math.max(8, Math.round(fpsNum))) : DEFAULT_DESKTOP_PET_CONFIG.fps;
  const scaleNum = Number(merged.scale);
  const scale = Number.isFinite(scaleNum)
    ? Math.min(1.8, Math.max(0.6, Number(scaleNum.toFixed(2))))
    : DEFAULT_DESKTOP_PET_CONFIG.scale;

  return {
    enabled: merged.enabled !== false,
    skin,
    fps,
    scale,
    focusMode: merged.focusMode === true,
    voiceEnabled: merged.voiceEnabled === true,
    syncMemoryWithChat: merged.syncMemoryWithChat !== false,
    mirrorCrossChannelBubble: merged.syncMemoryWithChat !== false && merged.mirrorCrossChannelBubble !== false,
    petName: cleanStr(merged.petName, 40),
  };
}

export function parsePetReplyEmotion(rawText = '', fallbackEmotion = 'confident') {
  let text = String(rawText ?? '').trim();
  const safeFallback = PET_EMOTIONS.includes(fallbackEmotion) ? fallbackEmotion : 'confident';
  if (!text) {
    return { text: '', emotion: safeFallback, explicitTag: false, silent: true };
  }

  if (/<cat-silent\s*\/?>/i.test(text) && !/<cat-reply\b/i.test(text)) {
    return { text: '', emotion: 'sleepy', explicitTag: false, silent: true };
  }

  const replyBlocks = [...text.matchAll(/<cat-reply\b[^>]*>([\s\S]*?)<\/cat-reply>/gi)];
  if (replyBlocks.length > 0) {
    text = replyBlocks.map((m) => String(m[1] || '').trim()).filter(Boolean).join('\n');
  }

  text = text
    .replace(/<\/?cat-reply\b[^>]*>/gi, '')
    .replace(/<cat-silent\s*\/?>/gi, '')
    .replace(/<lookup\b[^>]*\/?>/gi, '')
    .replace(/\[(?:SKIP|NO_REPLY)\]/gi, '')
    .trim();

  let explicitTag = false;
  let emotion = safeFallback;

  if (/\[SLEEP\]/i.test(text)) {
    emotion = 'sleepy';
    explicitTag = true;
    text = text.replace(/\[SLEEP\]/gi, '').trim();
  }

  const tagRe = /\[(confident|curious|shocked|sleepy)\]/i;
  const match = tagRe.exec(text);
  if (match) {
    emotion = match[1].toLowerCase();
    explicitTag = true;
    text = text.replace(/\[(confident|curious|shocked|sleepy)\]/gi, '').trim();
  } else if (!explicitTag) {
    if (/(?:困|哈欠|睡了|晚安|迷糊|打盹|zzz)/i.test(text)) emotion = 'sleepy';
    else if (/(?:？！|!\?|天哪|真的假的|吓我一跳|诶？！|呜哇|！！)/.test(text)) emotion = 'shocked';
    else if (/[？?]|(?:为什么|怎么|好奇|猜猜|呢)/.test(text)) emotion = 'curious';
  }

  text = text.replace(/\n{3,}/g, '\n\n').trim();
  return {
    text,
    emotion,
    explicitTag,
    silent: text.length === 0,
  };
}

export function inferIdlePetEmotion({ circadianPhase = 'awake', moodKey = '', focusMode = false } = {}) {
  if (circadianPhase === 'sleeping' || circadianPhase === 'drowsy' || circadianPhase === 'waking' || moodKey === 'sleepy') {
    return 'sleepy';
  }
  if (focusMode) return 'confident';
  if (moodKey === 'curious' || moodKey === 'playful') return 'curious';
  return 'confident';
}

export function writePetHostManifest(stateDir, manifest = {}) {
  if (!stateDir) return null;
  fs.mkdirSync(stateDir, { recursive: true });
  const targetPath = path.join(stateDir, 'pet-host.json');
  const tmpPath = `${targetPath}.tmp.${process.pid}`;
  const payload = {
    schema: 'hakimi-pet-host/v1',
    sessionKey: DESKTOP_PET_SESSION_KEY,
    pid: process.pid,
    updatedAt: Date.now(),
    ...manifest,
  };
  fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, targetPath);
  return payload;
}

export function createDesktopPetRuntime({
  stateDir,
  getConfig,
  saveConfig,
  getOwnerIdentity,
  getCompanionContext,
  getRoleName,
  fetchImpl = globalThis.fetch,
  log = () => {},
} = {}) {
  let workStatus = 'idle';
  let currentEmotion = 'confident';
  let lastBubble = null;
  let boundPort = 0;
  let getLaunchUrlFn = null;
  const sseClients = new Set();
  const recentPetBubbles = [];
  const MAX_RECENT_BUBBLES = 30;

  function readPetCfg() {
    const raw = typeof getConfig === 'function' ? getConfig() : {};
    return normalizeDesktopPetConfig(raw);
  }

  function buildStatusSnapshot() {
    const petCfg = readPetCfg();
    const ownerInfo = typeof getOwnerIdentity === 'function' ? getOwnerIdentity() : {};
    const compCtx = typeof getCompanionContext === 'function' ? getCompanionContext() : {};
    const activeRole = typeof getRoleName === 'function' ? String(getRoleName() || '').trim() : '';
    const displayName = petCfg.petName || activeRole || 'Gemini 猫耳娘';
    const circadianPhase = compCtx?.circadian?.phase || 'awake';
    const idleEmotion = inferIdlePetEmotion({
      circadianPhase,
      moodKey: compCtx?.moodKey || '',
      focusMode: petCfg.focusMode,
    });
    const isEnabled = petCfg.enabled !== false;
    const effectiveWorkStatus = !isEnabled
      ? 'disabled'
      : (petCfg.focusMode && workStatus === 'idle'
        ? 'focus'
        : (circadianPhase === 'sleeping' && workStatus === 'idle' ? 'sleeping' : workStatus));
    const effectiveEmotion = !isEnabled ? 'sleepy' : (workStatus === 'idle' ? idleEmotion : currentEmotion);

    return {
      ok: true,
      enabled: isEnabled,
      sessionKey: DESKTOP_PET_SESSION_KEY,
      displayName,
      roleName: activeRole || '哈基米',
      workStatus: effectiveWorkStatus,
      emotion: effectiveEmotion,
      config: petCfg,
      mood: compCtx?.moodLabel ? {
        key: compCtx.moodKey || 'calm',
        label: compCtx.moodLabel,
        valence: Number(compCtx.valence) || 0,
        arousal: Number(compCtx.arousal) || 50,
      } : null,
      circadian: compCtx?.circadian || { phase: 'awake', progress: 1 },
      interop: {
        syncEnabled: petCfg.syncMemoryWithChat !== false,
        ownerQqConfigured: Boolean(ownerInfo?.ownerQq),
        ownerQq: ownerInfo?.ownerQq ? String(ownerInfo.ownerQq) : '',
        ownerWechatConfigured: Boolean(ownerInfo?.ownerWechatId),
        ownerWechatId: ownerInfo?.ownerWechatId ? String(ownerInfo.ownerWechatId) : '',
        channels: [
          'desktop:pet',
          ...(ownerInfo?.ownerQq ? [`qq:private:${ownerInfo.ownerQq}`] : []),
          ...(ownerInfo?.ownerWechatId ? [`wechat:private:${ownerInfo.ownerWechatId}`] : []),
        ],
      },
      lastBubble,
      recentBubbles: recentPetBubbles.slice(-12),
      updatedAt: Date.now(),
    };
  }

  function syncManifest() {
    if (!stateDir || !boundPort) return null;
    try {
      const snap = buildStatusSnapshot();
      const petUrl = typeof getLaunchUrlFn === 'function'
        ? getLaunchUrlFn(boundPort)
        : `http://127.0.0.1:${boundPort}/pet`;
      return writePetHostManifest(stateDir, {
        enabled: snap.config.enabled !== false,
        port: boundPort,
        apiBase: `http://127.0.0.1:${boundPort}`,
        petUrl,
        displayName: snap.displayName,
        skin: snap.config.skin,
        focusMode: snap.config.focusMode,
        workStatus: snap.workStatus,
        emotion: snap.emotion,
        interopChannels: snap.interop.channels,
      });
    } catch (err) {
      log(`[desktop-pet] 写入 pet-host.json 失败: ${err?.message ?? err}`);
      return null;
    }
  }

  function broadcastSse(event, data) {
    if (sseClients.size === 0) return;
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of [...sseClients]) {
      if (res.writableEnded || res.destroyed) {
        sseClients.delete(res);
        continue;
      }
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  function setWorkStatus(nextStatus, { emotion = '' } = {}) {
    if (PET_WORK_STATUSES.includes(nextStatus)) {
      workStatus = nextStatus;
    }
    if (emotion && PET_EMOTIONS.includes(emotion)) {
      currentEmotion = emotion;
    }
    syncManifest();
    broadcastSse('state', buildStatusSnapshot());
  }

  function pushBubble({
    sender = 'pet',
    channel = 'desktop',
    text = '',
    emotion = '',
    audioBase64 = '',
    audioMimeType = '',
    ts = Date.now(),
  } = {}) {
    const clean = String(text ?? '').trim();
    if (!clean) return null;
    const emo = PET_EMOTIONS.includes(emotion) ? emotion : currentEmotion;
    if (sender === 'pet') currentEmotion = emo;
    const entry = {
      id: `pb_${ts.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      sender,
      channel,
      text: clean.slice(0, 500),
      emotion: emo,
      ts,
    };
    lastBubble = entry;
    recentPetBubbles.push(entry);
    if (recentPetBubbles.length > MAX_RECENT_BUBBLES) {
      recentPetBubbles.splice(0, recentPetBubbles.length - MAX_RECENT_BUBBLES);
    }
    broadcastSse('bubble', {
      ...entry,
      ...(audioBase64 ? { audioBase64, audioMimeType: audioMimeType || 'audio/mpeg' } : {}),
    });
    syncManifest();
    return entry;
  }

  function updateConfig(patch = {}) {
    const prev = readPetCfg();
    const next = normalizeDesktopPetConfig(patch, prev);
    if (typeof saveConfig === 'function') {
      saveConfig(next);
    }
    syncManifest();
    broadcastSse('state', buildStatusSnapshot());
    return next;
  }

  function isFocusModeActive() {
    const cfg = readPetCfg();
    return Boolean(cfg.enabled && cfg.focusMode === true);
  }

  function attachSseClient(req, res, headers = {}) {
    if (sseClients.size >= 16) {
      const oldest = sseClients.values().next().value;
      if (oldest) {
        sseClients.delete(oldest);
        try { oldest.end(); } catch {}
      }
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      ...headers,
    });
    sseClients.add(res);
    res.write(`event: state\ndata: ${JSON.stringify(buildStatusSnapshot())}\n\n`);
    const hb = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        clearInterval(hb);
        sseClients.delete(res);
        return;
      }
      try { res.write(': ping\n\n'); } catch {
        clearInterval(hb);
        sseClients.delete(res);
      }
    }, 25_000);
    hb.unref?.();
    req.on('close', () => {
      clearInterval(hb);
      sseClients.delete(res);
    });
  }

  async function resolveAboutmeGeminiAsset(fileName) {
    const safeName = String(fileName || '').trim();
    if (!/^[a-z0-9_-]+\.(?:json|webp|png)$/i.test(safeName)) {
      throw new Error('非法的桌宠资源文件名');
    }
    const cacheDir = path.join(stateDir, 'pet-assets', 'gemini');
    fs.mkdirSync(cacheDir, { recursive: true });
    const localFile = path.join(cacheDir, safeName);
    const ext = path.extname(safeName).toLowerCase();
    const mimeType = ext === '.json'
      ? 'application/json; charset=utf-8'
      : (ext === '.webp' ? 'image/webp' : 'image/png');

    if (fs.existsSync(localFile)) {
      const st = fs.statSync(localFile);
      if (st.size > 16) {
        return { buffer: fs.readFileSync(localFile), mimeType, cached: true };
      }
    }

    if (typeof fetchImpl !== 'function') {
      throw new Error('当前运行时未提供 fetch 实现');
    }

    let lastErr = null;
    for (const base of ABOUTME_GEMINI_CDN_BASES) {
      const url = `${base}${safeName}`;
      try {
        const res = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
        if (!res?.ok) {
          lastErr = new Error(`HTTP ${res?.status || 'err'}`);
          continue;
        }
        const ab = await res.arrayBuffer();
        const buf = Buffer.from(ab);
        if (buf.length < 16 || buf.length > 15 * 1024 * 1024) {
          lastErr = new Error('资源体积异常');
          continue;
        }
        if (ext === '.json') {
          JSON.parse(buf.toString('utf8'));
        }
        const tmp = `${localFile}.tmp.${process.pid}`;
        fs.writeFileSync(tmp, buf);
        fs.renameSync(tmp, localFile);
        return { buffer: buf, mimeType, cached: false, sourceUrl: url };
      } catch (err) {
        lastErr = err;
      }
    }
    throw new Error(`拉取 Aboutme-Pets Gemini 资源失败 (${safeName}): ${lastErr?.message ?? lastErr}`);
  }

  function bindServerPort(port, getLaunchUrl = null) {
    boundPort = Number(port) || 0;
    getLaunchUrlFn = getLaunchUrl;
    return syncManifest();
  }

  function forwardBubbleToFloatingSidecar(bubbleText, emo) {
    if (!stateDir || !readPetCfg().enabled) return;
    const sidecarFile = path.join(stateDir, 'pet-sidecar.json');
    if (!fs.existsSync(sidecarFile)) return;
    try {
      const meta = JSON.parse(fs.readFileSync(sidecarFile, 'utf8'));
      const port = Number(meta?.port) || 0;
      if (!port || meta?.settings?.muted) return;
      const payload = JSON.stringify({
        action: 'say',
        text: bubbleText.slice(0, 96),
        mood: emo === 'shocked' ? 'surprised' : (emo === 'sleepy' ? 'tired' : 'happy'),
      });
      const headers = {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      };
      if (meta.token) headers['x-sidecar-token'] = String(meta.token);
      const req = http.request({ hostname: '127.0.0.1', port, method: 'POST', path: '/admin/action', headers }, (res) => res.resume());
      req.on('error', () => {});
      req.setTimeout(600, () => req.destroy());
      req.end(payload);
    } catch {}
  }

  function notifyCrossChannelOwnerMessage({ channel = 'qq', direction = 'out', text = '' } = {}) {
    const cfg = readPetCfg();
    if (!cfg.enabled || !cfg.mirrorCrossChannelBubble) return;
    const clean = String(text ?? '').trim();
    if (!clean) return;
    const parsed = parsePetReplyEmotion(clean, currentEmotion);
    if (!parsed.text) return;
    pushBubble({
      sender: direction === 'in' ? 'owner' : 'pet',
      channel,
      text: parsed.text,
      emotion: parsed.emotion,
    });
    const chTag = channel === 'wechat' ? '微信' : 'QQ';
    forwardBubbleToFloatingSidecar(`[${chTag}${direction === 'in' ? '·主人' : ''}] ${parsed.text}`, parsed.emotion);
  }

  function close() {
    for (const res of [...sseClients]) {
      try { res.end(); } catch {}
    }
    sseClients.clear();
  }

  return {
    readConfig: readPetCfg,
    updateConfig,
    isFocusModeActive,
    getStatus: buildStatusSnapshot,
    setWorkStatus,
    pushBubble,
    attachSseClient,
    resolveAboutmeGeminiAsset,
    bindServerPort,
    notifyCrossChannelOwnerMessage,
    syncManifest,
    close,
  };
}

export function createDesktopPetChatRunner({
  stateDir,
  getCfg,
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
  log = () => {},
} = {}) {
  return async function chatWithDesktopPet(rawUserText, { wantVoice } = {}) {
    const cfg = getCfg();
    const api = getApi();
    const socialV2 = getSocialV2();
    const userText = String(rawUserText ?? '').trim().slice(0, 800);
    if (!userText) throw new Error('消息内容不能为空');
    if (!getDshReady()) {
      throw new Error('AI 推理引擎尚未就绪，请先确认 Antigravity 客户端已打开');
    }
    const petSt = getSocialV2State(DESKTOP_PET_SESSION_KEY);
    const now = Date.now();
    const ownerUidStr = String(cfg.ownerQQ || '').trim() || 'desktop_owner';
    const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
    petSt.lastUnreadSeq = (petSt.lastUnreadSeq || 0) + 1;
    petSt.lastIncomingAt = now;
    petSt.recentMessages.push({
      seq: petSt.lastUnreadSeq,
      sender: '主人',
      userId: ownerUidStr,
      text: userText,
      plain: userText,
      isOwner: true,
      isSelf: false,
      time: now,
    });
    if (petSt.recentMessages.length > recentLimit) {
      petSt.recentMessages.splice(0, petSt.recentMessages.length - recentLimit);
    }
    if (cfg.socialV2?.memoryV2?.enabled !== false) {
      sqliteMemory.recordEvent({
        scope: DESKTOP_PET_SESSION_KEY,
        userId: ownerUidStr,
        nickname: '主人',
        text: userText,
        isSelf: false,
        isDirectToBot: true,
        ts: now,
      });
    }
    saveSocialV2State();

    const petSessionId = 'desktop-pet-main';
    const prevChain = genericChannelLocks.get(petSessionId) || Promise.resolve();
    let releasePetLock;
    const nextChain = new Promise((r) => { releasePetLock = r; });
    genericChannelLocks.set(petSessionId, prevChain.then(() => nextChain));
    await prevChain;

    try {
      learnerSessions.add(petSessionId);
      await api.sessions.create({ sessionId: petSessionId, agentPreset: cfg.slang?.learnerPreset || 'qq-chat' });
      api.events.follow?.(petSessionId);
      await ensureChatModel(petSessionId, DESKTOP_PET_SESSION_KEY);
      if (getIsAgyBackend() && typeof api.checkAndRotateIfNeeded === 'function') {
        api.checkAndRotateIfNeeded(petSessionId);
      }
      const interopCtx = cfg.desktopPet?.syncMemoryWithChat !== false ? getOwnerInteropContext() : null;
      const roleHint = currentRoleHintV2();
      const compLine = companionState?.buildPromptLine?.() || '';
      const schedLine = agyDailySchedule?.buildPromptLine?.() || '';
      const sqliteBlock = (cfg.socialV2?.memoryV2?.enabled !== false)
        ? sqliteMemory.buildPromptInjection({
          scope: DESKTOP_PET_SESSION_KEY,
          query: userText,
          speakerId: String(cfg.ownerQQ || ''),
          ownerInterop: interopCtx,
          maxChars: 520,
          recordTrace: true,
        })
        : '';
      const groupEntries = [];
      const privateEntries = [];
      if (interopCtx) {
        for (const [gKey, gState] of socialV2.conversations.entries()) {
          if (!gState || gKey === DESKTOP_PET_SESSION_KEY) continue;
          if (isGroupSessionKey(gKey)) {
            const gp = parsePlatformKey(gKey);
            if (gp && allowed('group', gp.id, cfg, gp.platform)) groupEntries.push({ key: gKey, state: gState });
          } else if (isOwnerPrivateSessionKey(gKey)) {
            privateEntries.push({ key: gKey, state: gState, isOwner: true });
          }
        }
      }
      const crossBlock = interopCtx
        ? buildPrivateCrossGroupMemory({
          privateKey: DESKTOP_PET_SESSION_KEY,
          isOwner: true,
          ownerQQ: interopCtx.ownerQq,
          ownerWechatId: interopCtx.ownerWechatId,
          groupEntries,
          privateEntries,
          allowCrossPlatformForOwner: true,
          contextQuery: userText,
          sanitize: sanitizeUntrustedText,
        })
        : '';
      const ownerRecentCross = interopCtx
        ? buildOwnerRecentCrossChannelDialog({
          socialV2,
          currentKey: DESKTOP_PET_SESSION_KEY,
          ownerQq: interopCtx.ownerQq,
          ownerWechatId: interopCtx.ownerWechatId,
          isOwnerPrivateSessionKey,
          sanitize: sanitizeUntrustedText,
        })
        : { block: '' };
      const sharedBlock = sharedMemory.buildPromptInjection({
        isOwnerSession: true,
        isGroupSession: false,
        contextQuery: userText,
      });
      const recentHistory = petSt.recentMessages.slice(-9, -1).map((m) => {
        const who = m.isSelf ? '你(桌宠)' : '主人';
        return `- ${who}：${sanitizeUntrustedText(String(m.plain || m.text || '')).slice(0, 140)}`;
      }).join('\n');

      const fullPrompt = [
        roleHint ? `【当前角色设定】\n${roleHint}` : '',
        [compLine, schedLine].filter(Boolean).join('\n'),
        ownerRecentCross.block,
        sqliteBlock,
        crossBlock,
        sharedBlock ? sharedBlock.trim() : '',
        recentHistory ? `【桌面萌宠近期对话】\n${recentHistory}` : '',
        `【主人刚刚在电脑桌面上对你说】\n主人：${sanitizeUntrustedText(userText)}`,
        '你是正在主人电脑桌面上陪伴主人的桌宠（与 QQ 和微信里的你是同一个角色与意识、共用同一份猫的记忆，请严格保持角色设定的人格与称呼）。请在回复最开头附带一个情绪标签：[confident]、[curious]、[shocked] 或 [sleepy]，紧接着直接输出自然口语化的简短回复（1~3句，不要使用 Markdown 代码块，不要调用任何外部发送工具）。',
      ].filter(Boolean).join('\n\n');

      learnerCollectors.delete(petSessionId);
      const waitP = waitLearnerTurn(petSessionId, 90_000);
      let needStop = true;
      try {
        const accepted = await api.sessions.prompt({
          sessionId: petSessionId,
          mode: 'queue',
          content: [{ type: 'text', text: fullPrompt }],
          promptPreview: `[桌宠] 主人：${userText.slice(0, 80)}`,
        });
        if (!accepted?.result?.ok) {
          waitP.cancel?.('pet prompt rejected');
          waitP.catch(() => {});
          needStop = false;
          throw new Error(accepted?.result?.error?.message || '提交桌宠对话失败');
        }
        const rawReply = await waitP;
        needStop = false;
        if (cfg.socialV2?.memoryV2?.enabled !== false && typeof sqliteMemory?.applyRoleBondTagsForSession === 'function') {
          const activePetRole = resolveSessionRole(DESKTOP_PET_SESSION_KEY) || readRoleState()?.role || '';
          sqliteMemory.applyRoleBondTagsForSession(DESKTOP_PET_SESSION_KEY, String(rawReply || ''), { roleName: activePetRole });
        }
        const parsed = parsePetReplyEmotion(String(rawReply || ''), 'confident');
        const strippedPetText = String(parsed.text || '').replace(/\s*[\[【]\s*(?:手账|角色手账|角色日记|羁绊印象|专属称呼|diary|impression)\s*[:：]\s*[^\]】\r\n]{2,280}\s*[\]】]\s*/gi, ' ').trim();
        const cleanReply = redactKnownTokensOnly(strippedPetText || '喵呜～我在呢！').trim();
        const replyTs = Date.now();
        petSt.lastAiReplyAt = replyTs;
        petSt.recentMessages.push({
          sender: '我',
          text: cleanReply,
          plain: cleanReply,
          isOwner: false,
          isSelf: true,
          time: replyTs,
        });
        if (petSt.recentMessages.length > recentLimit) {
          petSt.recentMessages.splice(0, petSt.recentMessages.length - recentLimit);
        }
        if (cfg.socialV2?.memoryV2?.enabled !== false) {
          sqliteMemory.recordEvent({
            scope: DESKTOP_PET_SESSION_KEY,
            userId: getSelfUserId() || 'desktop_pet',
            nickname: getSelfDisplayName() || '我',
            text: cleanReply,
            isSelf: true,
            ts: replyTs,
          });
        }
        saveSocialV2State();
        appendActivity?.(`[desktop:pet] [${parsed.emotion}] ${cleanReply.slice(0, 60)}`);

        let audioBase64 = '';
        let audioMimeType = '';
        let voiceEngine = '';
        const shouldSpeak = wantVoice !== undefined ? Boolean(wantVoice) : Boolean(cfg.desktopPet?.voiceEnabled);
        const ttsCfg = normalizeTtsConfig(cfg.socialV2?.voice?.tts ?? {});
        if (shouldSpeak && ttsCfg.enabled && cleanReply) {
          try {
            const activeRole = resolveSessionRole(DESKTOP_PET_SESSION_KEY) || readRoleState()?.role || '';
            const synth = await synthesizeSpeech({
              text: cleanReply,
              config: ttsCfg,
              roleName: activeRole,
              cacheDir: path.join(stateDir, 'voice-cache'),
              log,
            });
            const buf = fs.readFileSync(synth.filePath);
            audioBase64 = buf.toString('base64');
            audioMimeType = synth.mimeType || 'audio/mpeg';
            voiceEngine = synth.engineUsed || '';
          } catch (ttsErr) {
            log(`[desktop-pet] TTS 语音合成降级纯文本: ${ttsErr?.message ?? ttsErr}`);
          }
        }

        return {
          ok: true,
          reply: cleanReply,
          rawReply: String(rawReply || ''),
          emotion: parsed.emotion,
          audioBase64,
          audioMimeType,
          voiceEngine,
          memoryInterop: getOwnerInteropContext(),
        };
      } catch (err) {
        waitP.cancel?.('pet turn error');
        waitP.catch(() => {});
        if (needStop) {
          try { await api.stopSessionWork?.(petSessionId); } catch {}
        }
        throw err;
      }
    } finally {
      releasePetLock?.();
    }
  };
}
