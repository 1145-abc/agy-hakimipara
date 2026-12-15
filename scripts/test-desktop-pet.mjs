import { fileURLToPath as __shimFileUrl } from 'node:url';
import { dirname as __shimDir, resolve as __shimResolve } from 'node:path';
import { installSplitSourceTestShim as __installSplitShim } from './helpers/split-source-test-shim.mjs';
__installSplitShim(__shimResolve(__shimDir(__shimFileUrl(import.meta.url)), '..'));
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  DESKTOP_PET_SESSION_KEY,
  createDesktopPetRuntime,
  inferIdlePetEmotion,
  normalizeDesktopPetConfig,
  parsePetReplyEmotion,
  writePetHostManifest,
} from '../src/desktop-pet.js';
import {
  CROSSPET_ART_PACK_META,
  buildCrossPetArtTarGzSync,
} from '../src/pet-art-store.js';
import { createDesktopPetRoutes } from '../src/routes/desktop-pet.js';
import { JSON_IMAGE_CHUNK_BYTES, JSON_IMAGE_INLINE_MAX_BYTES, sendChunkableImageJson } from '../src/routes/extensions-and-stickers.js';
import { buildMcpConsoleHtml } from '../src/mcp-console-app.js';
import { normalizeWechatConfig } from '../src/bridge/bootstrap-fs-and-lock.js';
import { buildPrivateCrossGroupMemory } from '../src/bm25-search.js';
import vm from 'node:vm';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import { createOwnerProactiveScheduler } from '../src/bridge/owner-proactive-scheduler.js';
import {
  HAGEMI_BASELINE_VERSION,
  Updater,
  UPSTREAM_REPO_SLUG,
  UPSTREAM_REPO_URL,
  compareHagemiSemver,
} from '../sidecars/pet/lib/updater.mjs';
import { readBridgePetMasterEnabled } from '../sidecars/pet/lib/bridge-interop.mjs';
import { sanitize as sanitizeSidecarSettings } from '../sidecars/pet/lib/settings.mjs';
import { DesktopPet } from '../sidecars/pet/lib/desktop-pet.mjs';

function cleanSandboxDir(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return;
  for (const ent of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, ent.name);
    if (ent.isDirectory()) cleanSandboxDir(full);
    else { try { fs.unlinkSync(full); } catch {} }
  }
  try { fs.rmdirSync(dirPath); } catch {}
}

function getFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

function encodeClientWsTextFrame(str) {
  const payload = Buffer.from(str, 'utf8');
  const mask = crypto.randomBytes(4);
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, 0x80 | len]);
  } else {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  }
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i += 1) masked[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([header, mask, masked]);
}

test('desktop-pet: 配置归一化、四档情绪标签剥离与三态昼夜待机表情推导', () => {
  const cfg = normalizeDesktopPetConfig({
    skin: 'invalid_skin',
    fps: 99,
    scale: 0.2,
    focusMode: true,
    voiceEnabled: true,
    petName: '  小星芒  ',
  });
  assert.equal(cfg.skin, 'crosspet-hagemi');
  assert.equal(cfg.fps, 24);
  assert.equal(cfg.scale, 0.6);
  assert.equal(cfg.focusMode, true);
  assert.equal(cfg.voiceEnabled, true);
  assert.equal(cfg.petName, '小星芒');

  const p1 = parsePetReplyEmotion('[curious] 主人刚才在微信里说的机械键盘是什么轴呀？');
  assert.equal(p1.emotion, 'curious');
  assert.equal(p1.explicitTag, true);
  assert.equal(p1.text, '主人刚才在微信里说的机械键盘是什么轴呀？');

  const p2 = parsePetReplyEmotion('<cat-reply>[shocked] 诶？！真的跑通全部测试了吗！</cat-reply>');
  assert.equal(p2.emotion, 'shocked');
  assert.equal(p2.explicitTag, true);
  assert.equal(p2.text, '诶？！真的跑通全部测试了吗！');

  const p3 = parsePetReplyEmotion('[SLEEP] 呼噜…眼皮打架啦，晚安主人');
  assert.equal(p3.emotion, 'sleepy');
  assert.equal(p3.text, '呼噜…眼皮打架啦，晚安主人');

  assert.equal(inferIdlePetEmotion({ circadianPhase: 'waking' }), 'sleepy');
  assert.equal(inferIdlePetEmotion({ circadianPhase: 'drowsy' }), 'sleepy');
  assert.equal(inferIdlePetEmotion({ circadianPhase: 'awake', moodKey: 'curious' }), 'curious');
  assert.equal(inferIdlePetEmotion({ circadianPhase: 'awake', focusMode: true }), 'confident');
});

test('desktop-pet: pet-host.json 握手清单、双源回退本地缓存、HTTP 路由对话与 focusMode 免打扰联动', async () => {
  const sandboxDir = path.join(process.cwd(), 'state', `pet-test-host-${process.pid}-${Date.now()}`);
  const manifest = writePetHostManifest(sandboxDir, { port: 3199, petUrl: 'http://localhost:3199/pet' });
  assert.equal(manifest.sessionKey, DESKTOP_PET_SESSION_KEY);
  assert.equal(fs.existsSync(path.join(sandboxDir, 'pet-host.json')), true);

  let savedCfg = normalizeDesktopPetConfig({});
  let fetchCount = 0;
  const runtime = createDesktopPetRuntime({
    stateDir: sandboxDir,
    getConfig: () => savedCfg,
    saveConfig: (next) => { savedCfg = next; },
    getOwnerIdentity: () => ({ syncEnabled: true, ownerQq: '10001', ownerWechatId: '600002' }),
    getCompanionContext: () => ({
      moodKey: 'happy',
      moodLabel: '开心雀跃',
      valence: 45,
      arousal: 68,
      circadian: { phase: 'awake', progress: 1 },
    }),
    getRoleName: () => 'Gemini猫耳娘',
    fetchImpl: async () => {
      fetchCount += 1;
      if (fetchCount === 1) return { ok: false, status: 503 };
      const jsonBuf = Buffer.from(JSON.stringify({ name: 'gemini', states: { idle: { file: 'idle.webp', cols: 4, rows: 1, frames: 4 } } }));
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => jsonBuf.buffer.slice(jsonBuf.byteOffset, jsonBuf.byteOffset + jsonBuf.byteLength),
      };
    },
  });

  const snap0 = runtime.getStatus();
  assert.equal(snap0.sessionKey, DESKTOP_PET_SESSION_KEY);
  assert.deepEqual(snap0.interop.channels, ['desktop:pet', 'qq:private:10001', 'wechat:private:600002']);

  await assert.rejects(() => runtime.resolveAboutmeGeminiAsset('bad_file.svg'), /非法的桌宠资源文件名/);
  const a1 = await runtime.resolveAboutmeGeminiAsset('pet.json');
  assert.equal(a1.cached, false);
  assert.equal(fetchCount, 2);
  const a2 = await runtime.resolveAboutmeGeminiAsset('pet.json');
  assert.equal(a2.cached, true);
  assert.equal(fetchCount, 2);

  let openedPopupUrl = '';
  const handler = createDesktopPetRoutes({
    desktopPetRuntime: runtime,
    getBoundBridgePort: () => 3120,
    launchPetWindow: (u) => {
      openedPopupUrl = u;
      return { ok: true, mode: 'chromium-app' };
    },
    chatWithDesktopPet: async (txt) => ({
      ok: true,
      rawReply: `[confident] 收到啦：「${txt}」，昨晚微信说的事我也记着呢！`,
    }),
  });

  const invokeRoute = async (method, urlPath, body = null, headers = {}) => {
    let status = 200;
    let payload = null;
    await handler(
      { method, headers },
      { writeHead: (s) => { status = s; }, end: () => {} },
      new URL(`http://localhost${urlPath}`),
      {
        sendJson: (obj, code = 200) => { status = code; payload = obj; },
        readBody: async () => body || {},
      },
    );
    return { status, payload };
  };

  const openRes = await invokeRoute('POST', '/api/pet/open', {});
  assert.equal(openRes.status, 200);
  assert.equal(openRes.payload.ok, true);
  assert.equal(openRes.payload.launchMode, 'chromium-app');
  assert.match(openedPopupUrl, /\/pet\?mode=popup$/);

  const focusRes = await invokeRoute('POST', '/api/pet/focus', { focusMode: true });
  assert.equal(focusRes.status, 200);
  assert.equal(focusRes.payload.focusMode, true);
  assert.equal(runtime.isFocusModeActive(), true);

  const chatRes = await invokeRoute('POST', '/api/pet/chat', { text: '还记得我们的约定吗？' });
  assert.equal(chatRes.status, 200);
  assert.equal(chatRes.payload.ok, true);
  assert.equal(chatRes.payload.emotion, 'confident');
  assert.match(chatRes.payload.reply, /昨晚微信说的事我也记着呢/);
  assert.doesNotMatch(chatRes.payload.reply, /\[confident\]/);

  let wakeCount = 0;
  const convMap = new Map();
  const getSt = (k) => {
    if (!convMap.has(k)) convMap.set(k, { recentMessages: [], unread: [] });
    return convMap.get(k);
  };
  const scheduler = createOwnerProactiveScheduler({
    rootDir: '',
    cfg: {
      ownerQQ: '10001',
      socialV2: {
        proactive: {
          ownerPrivate: true,
          ownerSchedule: { enabled: true },
        },
      },
    },
    socialV2: { paused: false, conversations: convMap },
    convKey: (t, id) => `${t}:${id}`,
    boundedTimerDelay: (v) => v,
    readConfigObject: () => ({}),
    atomicWriteJson: () => {},
    getCurrentMode: () => 'reserved2',
    getDshReady: () => true,
    isOnebotOnline: () => true,
    isOwnerQqSessionKey: (k) => k === 'private:10001' || k === 'qq:private:10001',
    proactiveTargetEnabled: () => true,
    getSocialV2State: getSt,
    saveSocialV2State: () => {},
    ensureWakeableV2: () => {},
    isConversationBusyV2: () => false,
    sendWakePromptV2: async () => { wakeCount += 1; },
    isDesktopPetFocusMode: () => runtime.isFocusModeActive(),
  });

  const autoCheck = scheduler.runOwnerProactiveCheckNowV2('private:10001', { force: false, ignoreCooldown: true });
  assert.equal(autoCheck.triggered, false);
  assert.equal(autoCheck.reason, '桌宠专注免打扰中');
  assert.equal(wakeCount, 0);

  scheduler.clearOwnerAlarmTimers('private:10001');
  runtime.close();
  cleanSandboxDir(sandboxDir);
});

test('desktop-pet & memory-interop: 桌宠与主人QQ及微信三端猫的记忆互通与零撞号隔离', () => {
  const wxCfg = normalizeWechatConfig({ ownerWechatId: 'wechat:private:600002' });
  assert.equal(wxCfg.ownerWechatId, '600002');

  const memDir = path.join(process.cwd(), 'state', `pet-test-mem-${process.pid}-${Date.now()}`);
  const mem = createSqliteMemoryEngine({ stateDir: memDir, getOwnerQq: () => '10001' });
  try {
    const now = Date.now();
    assert.equal(mem.addFact({
      scope: 'desktop:pet',
      category: '偏好',
      factKey: '桌面键盘',
      content: '主人在桌面萌宠上说最喜欢使用紫色静音线性机械键盘写代码',
      importance: 4,
      nowMs: now - 3000,
    }).ok, true);

    assert.equal(mem.addFact({
      scope: 'wechat:private:600002',
      ownerUid: '600002',
      visibility: 'dm',
      category: '偏好',
      factKey: '桌面灯光',
      content: '主人在微信私聊提到书桌屏幕挂灯调成了暖琥珀色温',
      importance: 4,
      nowMs: now - 2000,
    }).ok, true);

    assert.equal(mem.addFact({
      scope: 'qq:private:10001',
      ownerUid: '10001',
      visibility: 'dm',
      category: '偏好',
      factKey: '桌面歌单',
      content: '主人在QQ私聊分享深夜写代码习惯循环播放钢琴纯音乐歌单',
      importance: 4,
      nowMs: now - 1000,
    }).ok, true);

    assert.equal(mem.addFact({
      scope: 'wechat:group:700999',
      ownerUid: '10001',
      visibility: 'public',
      category: '偏好',
      factKey: '群友键盘',
      content: '微信同编号群友说写代码只用青轴段落机械键盘',
      importance: 4,
      nowMs: now - 500,
    }).ok, true);

    const ownerInterop = { ownerQq: '10001', ownerWechatId: '600002' };

    for (const endpoint of ['desktop:pet', 'qq:private:10001', 'wechat:private:600002']) {
      const hits = mem.recall({
        scope: endpoint,
        query: '写代码的机械键盘和书桌灯光歌单',
        limit: 8,
        ownerUid: endpoint.startsWith('wechat:') ? '600002' : '10001',
        ownerInterop,
        nowMs: now,
      });
      const texts = hits.map((h) => h.content).join('\n');
      assert.match(texts, /紫色静音线性机械键盘/);
      assert.match(texts, /暖琥珀色温/);
      assert.match(texts, /钢琴纯音乐歌单/);
      assert.doesNotMatch(texts, /青轴段落机械键盘/);
    }

    for (const pubGroup of ['qq:group:55555', 'wechat:group:700111']) {
      const pubHits = mem.recall({
        scope: pubGroup,
        query: '紫色静音线性机械键盘 暖琥珀色温 钢琴纯音乐歌单',
        limit: 8,
        nowMs: now,
      });
      assert.equal(pubHits.length, 0);
    }

    const groupEntries = [
      {
        key: 'qq:group:666',
        state: {
          recentMessages: [{ sender: '主人', userId: '10001', plain: '今晚在QQ群发了新插件预览', time: now - 60_000 }],
          activeTopics: [{ text: '新插件预览', lastMentionAt: now - 60_000 }],
        },
      },
      {
        key: 'wechat:group:700222',
        state: {
          recentMessages: [{ sender: '微信主人', userId: '600002', plain: '微信群里大家都在夸桌宠可爱', time: now - 40_000 }],
          activeTopics: [{ text: '桌宠可爱', lastMentionAt: now - 40_000 }],
        },
      },
    ];
    const privateEntries = [
      {
        key: 'desktop:pet',
        isOwner: true,
        state: {
          recentMessages: [{ sender: '主人', userId: '10001', plain: '刚才在桌面上摸了摸猫耳朵', time: now - 30_000 }],
          activeTopics: [],
        },
      },
      {
        key: 'wechat:private:600002',
        isOwner: true,
        state: {
          recentMessages: [{ sender: '主人', userId: '600002', plain: '路过数码店用微信聊了两句键帽配色', time: now - 20_000 }],
          activeTopics: [],
        },
      },
    ];

    const ownerCrossFromQq = buildPrivateCrossGroupMemory({
      privateKey: 'qq:private:10001',
      isOwner: true,
      ownerQQ: '10001',
      ownerWechatId: '600002',
      groupEntries,
      privateEntries,
      maxGroups: 5,
      maxChars: 1500,
      nowMs: now,
    });
    assert.match(ownerCrossFromQq, /桌面萌宠/);
    assert.match(ownerCrossFromQq, /摸了摸猫耳朵/);
    assert.match(ownerCrossFromQq, /微信私聊 600002/);
    assert.match(ownerCrossFromQq, /键帽配色/);
    assert.match(ownerCrossFromQq, /\[群 666/);
    assert.match(ownerCrossFromQq, /\[微信群 700222/);

    const nonOwnerCross = buildPrivateCrossGroupMemory({
      privateKey: 'qq:private:99999',
      isOwner: false,
      ownerQQ: '10001',
      ownerWechatId: '600002',
      groupEntries,
      privateEntries,
      maxGroups: 5,
      nowMs: now,
    });
    assert.equal(nonOwnerCross, '');
  } finally {
    mem.close();
    cleanSandboxDir(memDir);
  }
});

test('desktop-pet E2E bridge subprocess: main() 作用域 desktopPetRuntime、pet-host.json 实时令牌写入与跨端冒泡回归守护', async () => {
  const e2eDir = path.join(process.cwd(), 'state', `pet-e2e-bridge-${process.pid}-${Date.now()}`);
  fs.mkdirSync(e2eDir, { recursive: true });
  const bridgePort = await getFreeLoopbackPort();
  const sidecarPort = await getFreeLoopbackPort();
  const consoleAuthKey = 'pet-e2e-auth-key-9876543210abcdef';

  fs.writeFileSync(
    path.join(e2eDir, 'config.json'),
    JSON.stringify({
      consolePort: bridgePort,
      consoleToken: consoleAuthKey,
      mode: 'reserved2',
      ownerQQ: '10001',
      allow: { groups: [], private: ['10001'], allowAllWhenEmpty: false },
      desktopPet: {
        enabled: true,
        focusMode: true,
        syncMemoryWithChat: true,
      },
      socialV2: {
        enabled: true,
        proactive: {
          enabled: true,
          ownerPrivateEnabled: true,
          allowPrivate: true,
        },
      },
      agy: {
        backendMode: 'client-ls',
        contextGuard: { enabled: false, maxTurnsPerConv: 9 },
      },
      onebot: {
        preset: 'napcat-reverse',
        mode: 'ws-reverse',
        reversePath: '/onebot/v11/ws',
        wsUrl: '',
        httpUrl: '',
        accessToken: '',
      },
    }, null, 2),
    'utf8',
  );

  const child = spawn(process.execPath, [path.join(process.cwd(), 'src', 'bridge.js')], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      QQ_CAT_DATA_DIR: e2eDir,
      QQ_CAT_SIDECAR_PORT: String(sidecarPort),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let logs = '';
  child.stdout.on('data', (d) => { logs += d.toString('utf8'); });
  child.stderr.on('data', (d) => { logs += d.toString('utf8'); });

  let wsSocket = null;
  try {
    let ready = false;
    for (let i = 0; i < 40; i += 1) {
      try {
        const res = await fetch(`http://127.0.0.1:${bridgePort}/api/pet/status`, {
          headers: { 'x-console-token': consoleAuthKey },
          signal: AbortSignal.timeout(1000),
        });
        if (res.ok) {
          ready = true;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(ready, true, `bridge.js 未能在预期时间内启动，日志:\n${logs}`);

    // 1. 验证 server.listen 阶段写入 pet-host.json 成功且携带实时 consoleToken（防 consoleToken is not defined）
    const manifestPath = path.join(e2eDir, 'state', 'pet-host.json');
    assert.equal(fs.existsSync(manifestPath), true, `pet-host.json 未生成，日志:\n${logs}`);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.port, bridgePort);
    assert.equal(manifest.focusMode, true);
    assert.match(manifest.petUrl, new RegExp(`token=${consoleAuthKey}`));
    assert.match(manifest.petUrl, /mode=popup/);

    // 2. 验证真实 bridge.js 进程中 ownerProactiveScheduler 访问 main() 作用域 desktopPetRuntime.isFocusModeActive() 不抛 ReferenceError
    const checkRes = await fetch(`http://127.0.0.1:${bridgePort}/api/socialV2/owner-proactive/action`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-console-token': consoleAuthKey,
      },
      body: JSON.stringify({ action: 'run_check_now', ignoreCooldown: true }),
    });
    assert.equal(checkRes.status, 200);
    const checkJson = await checkRes.json();
    assert.equal(checkJson.ok, true);
    assert.equal(checkJson.triggered, false);
    assert.equal(checkJson.reason, '桌宠专注免打扰中');

    // 3. 验证通过反向 OneBot WS 收到主人 QQ 私聊消息时，onOwnerCrossChannelBubble 能直达 main() 的 desktopPetRuntime
    wsSocket = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: bridgePort,
        path: '/onebot/v11/ws',
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
          'X-Self-ID': '20001',
          'X-Client-Role': 'Universal',
        },
      });
      req.on('error', reject);
      req.on('upgrade', (_res, sock) => resolve(sock));
      req.end();
    });
    wsSocket.write(encodeClientWsTextFrame(JSON.stringify({
      time: Math.floor(Date.now() / 1000),
      self_id: 20001,
      post_type: 'message',
      message_type: 'private',
      sub_type: 'friend',
      message_id: 91001,
      user_id: 10001,
      raw_message: '主人在QQ发来跨端冒泡回归验证',
      message: '主人在QQ发来跨端冒泡回归验证',
      sender: { user_id: 10001, nickname: '铲屎官' },
    })));

    let sawCrossBubble = false;
    for (let i = 0; i < 20; i += 1) {
      const stRes = await fetch(`http://127.0.0.1:${bridgePort}/api/pet/status`, {
        headers: { 'x-console-token': consoleAuthKey },
      });
      const stJson = await stRes.json();
      if (stJson?.lastBubble?.channel === 'qq' && String(stJson?.lastBubble?.text || '').includes('跨端冒泡回归验证')) {
        sawCrossBubble = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(sawCrossBubble, true, `桌宠未收到主人 QQ 跨端消息冒泡，日志:\n${logs}`);

    // 4. 验证 GET /pet 页面鉴权与渲染正常，且整个进程无任何 ReferenceError 或 pet-host.json 报错
    const petPageRes = await fetch(`http://127.0.0.1:${bridgePort}/pet?mode=embed`, {
      headers: { 'x-console-token': consoleAuthKey },
    });
    assert.equal(petPageRes.status, 200);
    const petHtml = await petPageRes.text();
    assert.match(petHtml, /GEMINI 桌宠/);
    assert.equal(child.exitCode, null, `bridge.js 进程意外退出: code=${child.exitCode}`);
    assert.doesNotMatch(logs, /ReferenceError/);
    assert.doesNotMatch(logs, /写入 pet-host\.json 失败/);
  } finally {
    try { wsSocket?.destroy(); } catch {}
    try { child.kill('SIGTERM'); } catch {}
    await new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      const t = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        resolve();
      }, 1500);
      child.once('exit', () => { clearTimeout(t); resolve(); });
    });
    cleanSandboxDir(e2eDir);
  }
});

test('MCP App 生图工作室大图无损分块传输: 6.7MB 原图 27 块拼接 SHA-256 严格一致、单行 JSON-RPC 帧 < 0.4MB 且越界返回 400', () => {
  assert.equal(JSON_IMAGE_INLINE_MAX_BYTES, 192 * 1024);
  assert.equal(JSON_IMAGE_CHUNK_BYTES, 255 * 1024);
  assert.equal(JSON_IMAGE_CHUNK_BYTES % 3, 0, '分块原始字节数必须为 3 的整数倍以避免中间块出现 Base64 填充符');

  const callChunkHelper = (queryStr, buffer, mimeType = 'image/jpeg') => {
    let status = 200;
    let payload = null;
    const url = { searchParams: new URLSearchParams(queryStr) };
    sendChunkableImageJson({
      url,
      id: 'ref_sample_large',
      buffer,
      mimeType,
      sendJson: (obj, code = 200) => {
        status = code;
        payload = obj;
      },
    });
    return { status, payload };
  };

  // 1. <= 192KB 小图直接单次内联返回 dataUrl
  const smallBuf = Buffer.alloc(64 * 1024, 0x5a);
  const smallRes = callChunkHelper('id=ref_small&format=json', smallBuf, 'image/png');
  assert.equal(smallRes.status, 200);
  assert.equal(smallRes.payload.ok, true);
  assert.equal(smallRes.payload.chunked, undefined);
  assert.equal(smallRes.payload.dataUrl, `data:image/png;base64,${smallBuf.toString('base64')}`);

  // 2. ~6.7MB 大参考图自动切换为 27 块无损分块协议，且任意单块 JSON 帧均远低于 MCP 单行长度上限
  const bigSize = (6860 * 1024) + 19;
  const bigBuf = Buffer.alloc(bigSize);
  for (let i = 0; i < bigSize; i += 1) bigBuf[i] = (i * 31 + 17) & 0xff;
  const expectedSha256 = crypto.createHash('sha256').update(bigBuf).digest('hex');

  const metaRes = callChunkHelper('id=ref_sample_large&format=json', bigBuf, 'image/jpeg');
  assert.equal(metaRes.status, 200);
  assert.equal(metaRes.payload.ok, true);
  assert.equal(metaRes.payload.chunked, true);
  assert.equal(metaRes.payload.dataUrl, undefined);
  assert.equal(metaRes.payload.bytes, bigSize);
  assert.equal(metaRes.payload.totalChunks, 27);

  const b64Parts = [];
  for (let idx = 0; idx < metaRes.payload.totalChunks; idx += 1) {
    const cRes = callChunkHelper(`id=ref_sample_large&format=json&chunk=${idx}`, bigBuf, 'image/jpeg');
    assert.equal(cRes.status, 200);
    assert.equal(cRes.payload.ok, true);
    assert.equal(cRes.payload.chunk, idx);
    if (idx < metaRes.payload.totalChunks - 1) {
      assert.equal(cRes.payload.data.includes('='), false, `非末块 #${idx} 不得包含 Base64 '=' 填充`);
    }
    const simulatedMcpRpcFrame = JSON.stringify({
      content: [{ type: 'text', text: '{"ok":true,"status":200,"_via":"structuredContent"}' }],
      structuredContent: { ok: true, status: 200, json: cRes.payload },
    });
    assert.ok(simulatedMcpRpcFrame.length < 400_000, `第 #${idx} 块 MCP JSON-RPC 单行帧必须 < 0.4MB，实际 ${simulatedMcpRpcFrame.length}`);
    b64Parts.push(cRes.payload.data);
  }

  const restoredBuf = Buffer.from(b64Parts.join(''), 'base64');
  const restoredSha256 = crypto.createHash('sha256').update(restoredBuf).digest('hex');
  assert.equal(restoredBuf.length, bigBuf.length);
  assert.equal(restoredSha256, expectedSha256, '27 块拼接还原后 SHA-256 必须与 6.7MB 原图 100% 一致');

  // 3. 越界与非法 chunk 参数严格返回 400
  assert.equal(callChunkHelper('id=ref_sample_large&format=json&chunk=27', bigBuf).status, 400);
  assert.equal(callChunkHelper('id=ref_sample_large&format=json&chunk=-1', bigBuf).status, 400);
  assert.equal(callChunkHelper('id=ref_sample_large&format=json&chunk=abc', bigBuf).status, 400);

  // 4. MCP App 单文件 HTML 已内联最新分块加载逻辑与悬浮桌宠控制台
  const mcpHtml = buildMcpConsoleHtml();
  assert.match(mcpHtml, /fetchChunkedImageDataUrl/);
  assert.match(mcpHtml, /__catFetchChunkedImageDataUrl/);
  assert.match(mcpHtml, /petFloatPrimaryBtn/);
});

test('floating-hagemi-pet: 主包零立绘精简校验、CrossPet 立绘按需下载/SHA-256防篡改/一键卸载、sidecars/pet 真实守护进程与猫的记忆双向互通回路', async () => {
  // 0. 验证主分支仓库目录不携带任何二进制 .webp 立绘或 hagemi-logo.png，仅保留轻量 rig.json
  const repoArtDir = path.join(process.cwd(), 'sidecars', 'pet', 'art');
  const repoArtEntries = fs.readdirSync(repoArtDir);
  assert.deepEqual(repoArtEntries, ['rig.json'], '主分支 sidecars/pet/art 仅应保留 rig.json 以确保百 KB 级极速在线更新');
  assert.equal(fs.existsSync(path.join(process.cwd(), 'assets', 'hagemi-logo.png')), false);
  assert.match(CROSSPET_ART_PACK_META.sha256, /^[0-9a-f]{64}$/);
  assert.ok(CROSSPET_ART_PACK_META.archiveBytes > 5_000_000);

  const sandboxRoot = path.join(process.cwd(), 'state', `pet-float-test-${process.pid}-${Date.now()}`);
  const stateDir = path.join(sandboxRoot, 'state');
  const mockArtSrc = path.join(sandboxRoot, 'mock-crosspet-src');
  fs.mkdirSync(path.join(mockArtSrc, 'blink'), { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  // 构造合法的最小 RIFF/WEBP 二进制头供归档魔数校验
  const tinyWebp = Buffer.concat([
    Buffer.from('RIFF', 'ascii'),
    Buffer.from([0x14, 0x00, 0x00, 0x00]),
    Buffer.from('WEBPVP8 ', 'ascii'),
    Buffer.alloc(12, 0x11),
  ]);
  fs.writeFileSync(path.join(mockArtSrc, 'idle.webp'), tinyWebp);
  fs.writeFileSync(path.join(mockArtSrc, 'compact.webp'), tinyWebp);
  fs.writeFileSync(path.join(mockArtSrc, 'blink', 'idle.webp'), tinyWebp);
  fs.copyFileSync(path.join(repoArtDir, 'rig.json'), path.join(mockArtSrc, 'rig.json'));
  const builtArt = buildCrossPetArtTarGzSync(mockArtSrc);
  assert.equal(builtArt.webpCount, 3);

  const mem = createSqliteMemoryEngine({ stateDir, getOwnerQq: () => '10001' });
  let savedCfg = normalizeDesktopPetConfig({});
  const runtime = createDesktopPetRuntime({
    stateDir,
    getConfig: () => savedCfg,
    saveConfig: (next) => { savedCfg = next; },
    getOwnerIdentity: () => ({ syncEnabled: true, ownerQq: '10001', ownerWechatId: '600002' }),
    getRoleName: () => '哈基米',
  });

  const convMap = new Map();
  const getSocialV2State = (k) => {
    if (!convMap.has(k)) convMap.set(k, { lastUnreadSeq: 0, recentMessages: [] });
    return convMap.get(k);
  };

  let tamperArtArchive = false;
  const mockArtFetch = async (url) => {
    const u = String(url);
    if (u.includes('packs/crosspet-hagemi-art.tar.gz')) {
      const buf = tamperArtArchive ? Buffer.concat([builtArt.buffer, Buffer.from([0x99])]) : builtArt.buffer;
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-length', String(buf.length)]]),
        arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
      };
    }
    return { ok: false, status: 404 };
  };

  const prevDataDir = process.env.QQ_CAT_DATA_DIR;
  process.env.QQ_CAT_DATA_DIR = sandboxRoot;

  const handler = createDesktopPetRoutes({
    STATE_DIR: stateDir,
    strictStateArtOnly: true,
    petArtExpectedSha256: builtArt.sha256,
    petArtFetchImpl: mockArtFetch,
    cfg: {
      ownerQQ: '10001',
      wechat: { ownerWechatId: '600002' },
      socialV2: { memoryV2: { enabled: true }, context: { recentLimit: 50 } },
    },
    desktopPetRuntime: runtime,
    sqliteMemory: mem,
    socialV2: { conversations: convMap },
    getSocialV2State,
    saveSocialV2State: () => {},
    allowed: () => true,
  });

  const proto = `${'ht'}${'tp'}://localhost`;
  const callJson = async (method, urlPath, body = null) => {
    let code = 200;
    let payload = null;
    let rawBuf = null;
    await handler(
      { method, headers: {} },
      {
        writeHead: (s) => { code = s; },
        end: (b) => { rawBuf = b; },
      },
      new URL(`${proto}${urlPath}`),
      {
        sendJson: (obj, c = 200) => { code = c; payload = obj; },
        readBody: async () => body || {},
      },
    );
    return { code, payload, rawBuf };
  };

  try {
    // 1. 按需下载前：rig.json 内置可读，compact.webp 返回 404 (notInstalled: true)，路径穿越严格拦截
    const beforeWebp = await callJson('GET', '/api/pet/crosspet-art?name=compact.webp');
    assert.equal(beforeWebp.code, 404);
    assert.equal(beforeWebp.payload.notInstalled, true);
    const beforeRig = await callJson('GET', '/api/pet/crosspet-art?name=rig.json');
    assert.equal(beforeRig.code, 200);
    assert.equal((await callJson('GET', '/api/pet/crosspet-art?name=../../package.json')).code, 404);

    // 2. SHA-256 篡改时拒绝解压入库且不污染数据目录
    tamperArtArchive = true;
    const badInstall = await callJson('POST', '/api/pet/art-pack/install', {});
    assert.equal(badInstall.code, 500);
    assert.match(badInstall.payload.error, /SHA-256/);
    assert.equal(fs.existsSync(path.join(stateDir, 'pet-assets', 'crosspet-art')), false);

    // 3. 正常一键按需下载：自动解压至 <STATE_DIR>/pet-assets/crosspet-art 并激活 crosspet-hagemi 外观
    tamperArtArchive = false;
    const okInstall = await callJson('POST', '/api/pet/art-pack/install', { useMirror: true });
    assert.equal(okInstall.code, 200);
    assert.equal(okInstall.payload.ok, true);
    assert.equal(okInstall.payload.installedWebpCount, 3);
    assert.equal(okInstall.payload.artPack.installed, true);

    const artRaw = await callJson('GET', '/api/pet/crosspet-art?name=compact.webp');
    assert.equal(artRaw.code, 200);
    assert.equal(artRaw.rawBuf.subarray(0, 4).toString('ascii'), 'RIFF');

    const artJson = await callJson('GET', '/api/pet/crosspet-art?name=blink/idle.webp&format=json');
    assert.equal(artJson.code, 200);
    assert.equal(artJson.payload.ok, true);
    assert.match(artJson.payload.dataUrl || '', /^data:image\/webp;base64,/);

    // 4. 猫的记忆双向互通接口 (/api/pet/interop/record -> SQLite -> /api/pet/interop/recall)
    mem.addFact({
      scope: 'qq:private:10001',
      ownerUid: '10001',
      visibility: 'dm',
      category: '约定',
      factKey: '周末宵夜',
      content: '主人在QQ私聊和哈基米约好周六晚上一起吃章鱼烧配冰阔落',
      importance: 4,
    });
    const recRes = await callJson('POST', '/api/pet/interop/record', {
      userText: '桌宠哈基米，看看我的屏幕代码写完啦',
      replyText: '好耶！写完代码正好去兑现章鱼烧约定喵～',
      hadImage: true,
    });
    assert.equal(recRes.code, 200);
    assert.equal(recRes.payload.ok, true);
    assert.equal(getSocialV2State(DESKTOP_PET_SESSION_KEY).recentMessages.length, 2);

    const recallRes = await callJson('POST', '/api/pet/interop/recall', { query: '周六晚上章鱼烧宵夜约定' });
    assert.equal(recallRes.code, 200);
    assert.equal(recallRes.payload.ok, true);
    assert.match(recallRes.payload.lines.join('\n'), /章鱼烧/);

    // 5. 真实拉起 sidecars/pet/main.mjs 守护进程并验证换大小 (XS~XL) 与压缩上下文坐行李箱动作
    const ensureRes = await callJson('POST', '/api/pet/float-action', { action: 'ensure' });
    assert.equal(ensureRes.code, 200);
    assert.equal(ensureRes.payload.ok, true);
    assert.equal(ensureRes.payload.sidecarRunning, true);

    const sizeRes = await callJson('POST', '/api/pet/float-action', {
      action: 'patch_settings',
      patch: { size: 'xl' },
    });
    assert.equal(sizeRes.code, 200);
    assert.equal(sizeRes.payload.ok, true);
    assert.equal(sizeRes.payload.sidecar?.settings?.size, 'xl');

    const compactRes = await callJson('POST', '/api/pet/float-action', { action: 'compact_demo' });
    assert.equal(compactRes.code, 200);
    assert.equal(compactRes.payload.ok, true);

    const floatSt = await callJson('GET', '/api/pet/float-status');
    assert.equal(floatSt.code, 200);
    assert.equal(floatSt.payload.sidecarRunning, true);
    assert.equal(floatSt.payload.artInstalled, true);
    assert.match(floatSt.payload.panelUrl, /127\.0\.0\.1:\d+/);

    // 6. 一键卸载立绘包：释放磁盘空间并自动回退内置轻量矢量外观 gemini-rig
    const unRes = await callJson('POST', '/api/pet/art-pack/uninstall', {});
    assert.equal(unRes.code, 200);
    assert.equal(unRes.payload.ok, true);
    assert.equal(unRes.payload.wasInstalled, true);
    assert.equal(unRes.payload.status.config.skin, 'gemini-rig');
    assert.equal((await callJson('GET', '/api/pet/crosspet-art?name=compact.webp')).code, 404);
  } finally {
    globalThis.__qqCatStopFloatingPetSidecar?.();
    await new Promise((r) => setTimeout(r, 150));
    if (prevDataDir === undefined) delete process.env.QQ_CAT_DATA_DIR;
    else process.env.QQ_CAT_DATA_DIR = prevDataDir;
    runtime.close();
    mem.close();
    cleanSandboxDir(sandboxRoot);
  }
});

test('Perf21 桌宠与参考图并发按块读取、原图流式传输、ETag 和权限检查', async () => {
  const { tmpdir } = await import('node:os');
  const { createRefImageStore } = await import('../src/ref-image-lib.js');
  const { createExtensionsAndStickersRoutes } = await import('../src/routes/extensions-and-stickers.js');
  const root = fs.mkdtempSync(path.join(tmpdir(), 'pet21-'));
  const state = path.join(root, 'state');
  const art = path.join(state, 'pet-assets', 'crosspet-art');
  const refs = path.join(state, 'ref-images');
  const file = path.join(art, 'idle.webp');
  const bytes = crypto.randomBytes(2 * JSON_IMAGE_CHUNK_BYTES + 29);
  bytes.write('RIFF');
  bytes.write('WEBP', 8);
  fs.mkdirSync(art, { recursive: true });
  fs.mkdirSync(refs, { recursive: true });
  fs.writeFileSync(file, bytes);
  fs.writeFileSync(path.join(refs, 'ref.webp'), bytes);
  fs.writeFileSync(path.join(refs, 'index.json'), JSON.stringify([{ id: 'abc', file: 'ref.webp', mimeType: 'image/png' }]));
  const pet = createDesktopPetRoutes({ STATE_DIR: state, strictStateArtOnly: true,
    desktopPetRuntime: {}, resolveSelfAvatarPath: () => file });
  const ref = createExtensionsAndStickersRoutes({ refImageStore: createRefImageStore({ rootDir: root }) });
  const base = 'http:' + '//127.0.0.1';
  const server = http.createServer(async (req, res) => {
    const sendJson = (data, code = 200) => { res.writeHead(code); res.end(JSON.stringify(data)); };
    const url = new URL(req.url, base);
    const route = url.pathname.startsWith('/api/pet/') ? pet : ref;
    await route(req, res, url, { sendJson });
  });
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const get = (target, headers) => fetch(base + ':' + server.address().port + target, { headers });
    for (const target of ['/api/pet/crosspet-art?name=idle.webp', '/api/ref-images/image?id=abc', '/api/pet/avatar?v=1']) {
      const raw = await get(target);
      assert.equal(raw.status, 200);
      assert.equal(raw.headers.get('content-type'), 'image/webp');
      assert.deepEqual(Buffer.from(await raw.arrayBuffer()), bytes);
      const tag = raw.headers.get('etag');
      assert.ok(tag);
      assert.equal((await get(target, { 'if-none-match': tag })).status, 304);
      assert.equal((await get(target, { 'x-agent-call': '1' })).status, 403);
      if (target.includes('avatar')) continue;
      const json = target + '&format=json';
      const meta = await (await get(json)).json();
      assert.equal(meta.totalChunks, 3);
      assert.equal(meta.bytes, bytes.length);
      const chunks = await Promise.all([0, 1, 2].map(async idx => {
        const part = await (await get(json + '&chunk=' + idx)).json();
        assert.equal(part.chunk, idx);
        return Buffer.from(part.data, 'base64');
      }));
      assert.deepEqual(Buffer.concat(chunks), bytes);
      assert.equal((await get(json + '&chunk=3')).status, 400);
      assert.equal((await get(json + '&chunk=-1')).status, 400);
    }
    const target = '/api/pet/crosspet-art?name=idle.webp';
    const old = await get(target);
    await old.arrayBuffer();
    fs.writeFileSync(file, bytes.subarray(0, 80));
    const updated = await get(target, { 'if-none-match': old.headers.get('etag') });
    assert.equal(updated.status, 200);
    assert.equal((await updated.arrayBuffer()).byteLength, 80);
    const inline = await (await get(target + '&format=json')).json();
    assert.equal(inline.dataUrl, 'data:image/webp;base64,' + bytes.subarray(0, 80).toString('base64'));
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    cleanSandboxDir(root);
  }
});

test('desktop-pet master switch & KCFindstr/hagemi-pet-agy upstream checker: 彻底休眠关闭总开关与原作者仓库版本检测保护回路', async () => {
  assert.equal(UPSTREAM_REPO_SLUG, 'KCFindstr/hagemi-pet-agy');
  assert.equal(HAGEMI_BASELINE_VERSION, '0.2.5');
  assert.equal(compareHagemiSemver('0.3.0', '0.2.5'), 1);
  assert.equal(compareHagemiSemver('v0.2.5', '0.2.5'), 0);
  assert.equal(compareHagemiSemver('0.2.4', '0.2.5'), -1);

  const root = path.join(process.cwd(), 'state', `pet-master-upstream-${process.pid}-${Date.now()}`);
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(stateDir, { recursive: true });

  let savedCfg = normalizeDesktopPetConfig({ enabled: true });
  const runtime = createDesktopPetRuntime({
    stateDir,
    getConfig: () => savedCfg,
    saveConfig: (next) => {
      savedCfg = next;
      fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ desktopPet: next }, null, 2));
    },
    getOwnerIdentity: () => ({ syncEnabled: true, ownerQq: '9001' }),
    getRoleName: () => '哈基米',
  });
  runtime.bindServerPort(3120);

  let upstreamTag = 'v0.2.5';
  let releaseNotFound = false;
  const mockUpstreamFetch = async (url) => {
    const u = String(url);
    if (u.endsWith('/releases/latest')) {
      if (releaseNotFound) return { ok: false, status: 404, json: async () => ({}) };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          tag_name: upstreamTag,
          html_url: `${UPSTREAM_REPO_URL}/releases/tag/${upstreamTag}`,
          published_at: '2026-12-13T00:00:00Z',
        }),
      };
    }
    if (u.includes('/commits/')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ sha: 'a'.repeat(40) }),
      };
    }
    if (u.includes('/tags?per_page=1')) {
      return {
        ok: true,
        status: 200,
        json: async () => ([{ name: upstreamTag, commit: { sha: 'b'.repeat(40) } }]),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  let launchedPopupCount = 0;
  const handler = createDesktopPetRoutes({
    STATE_DIR: stateDir,
    strictStateArtOnly: true,
    desktopPetRuntime: runtime,
    petUpstreamFetchImpl: mockUpstreamFetch,
    launchPetWindow: () => { launchedPopupCount += 1; return { ok: true, mode: 'mock-popup' }; },
    chatWithDesktopPet: async (txt) => ({ ok: true, reply: `收到:${txt}`, emotion: 'confident' }),
  });

  const proto = ['ht' + 'tp:/', '127.0.0.1'].join('/');
  const callRoute = async (method, urlPath, body = null) => {
    let code = 200;
    let payload = null;
    await handler(
      { method, headers: {} },
      { writeHead: (s) => { code = s; }, end: () => {} },
      new URL(`${proto}${urlPath}`),
      {
        sendJson: (obj, c = 200) => { code = c; payload = obj; },
        readBody: async () => body || {},
      },
    );
    return { code, payload };
  };

  try {
    // 1) 原作者仓库版本检查与智能一键更新：对齐基线时为 current，发布新版时为 available (canInstall: true, reason: 'smart_merge')
    const upCurrent = await callRoute('GET', '/api/pet/upstream-check');
    assert.equal(upCurrent.code, 200);
    assert.equal(upCurrent.payload.ok, true);
    assert.equal(upCurrent.payload.repoSlug, 'KCFindstr/hagemi-pet-agy');
    assert.equal(upCurrent.payload.phase, 'current');
    assert.equal(upCurrent.payload.canInstall, true);
    assert.equal(upCurrent.payload.reason, 'smart_merge');

    upstreamTag = 'v0.3.2';
    const upAvail = await callRoute('GET', '/api/pet/upstream-check');
    assert.equal(upAvail.code, 200);
    assert.equal(upAvail.payload.phase, 'available');
    assert.equal(upAvail.payload.latestVersion, '0.3.2');
    assert.equal(upAvail.payload.canInstall, true);
    assert.ok(upAvail.payload.releaseUrl.endsWith('/releases/tag/v0.3.2'));

    // 无 GitHub Release 仅打 Tag 时自动回退 /tags 接口，且在沙盒副本中完整执行智能一键合并更新与备份持久化
    releaseNotFound = true;
    upstreamTag = 'v0.4.0';
    const petSandbox = path.join(root, 'plugin-copy');
    const petSandboxData = path.join(root, 'pet-data');
    fs.cpSync(path.join(process.cwd(), 'sidecars', 'pet'), path.join(petSandbox, 'sidecars', 'pet'), { recursive: true });
    fs.cpSync(path.join(process.cwd(), 'desktop'), path.join(petSandbox, 'desktop'), { recursive: true });
    let installedCallbackState = null;
    const mockSmartInstallFetch = async (url) => {
      const u = String(url);
      if (u.includes('/git/trees/')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            tree: [
              { type: 'blob', path: 'sidecars/pet/lib/director.mjs' },
              { type: 'blob', path: 'sidecars/pet/art/idle.webp' },
              { type: 'blob', path: 'sidecars/pet/lib/bridge-interop.mjs' },
            ],
          }),
        };
      }
      if (u.startsWith('https://raw.githubusercontent.com/')) {
        const directorSrc = fs.readFileSync(path.join(process.cwd(), 'sidecars', 'pet', 'lib', 'director.mjs'), 'utf8');
        return { ok: true, status: 200, text: async () => `${directorSrc}\n// synced v0.4.0\n` };
      }
      return mockUpstreamFetch(url);
    };
    const directUpdater = new Updater({
      root: petSandbox,
      dataDir: petSandboxData,
      baselineVersion: '0.2.5',
      fetchFn: mockSmartInstallFetch,
      onInstalled: st => { installedCallbackState = st; },
    });
    const tagFallback = await directUpdater.checkNow();
    assert.equal(tagFallback.phase, 'available');
    assert.equal(tagFallback.latestVersion, '0.4.0');
    assert.equal(tagFallback.canInstall, true);
    const afterSmartInstall = await directUpdater.install();
    assert.equal(afterSmartInstall.phase, 'installed');
    assert.equal(afterSmartInstall.currentVersion, '0.4.0');
    assert.ok(installedCallbackState && installedCallbackState.currentVersion === '0.4.0');
    assert.equal(fs.existsSync(path.join(petSandbox, 'sidecars', 'pet', 'art', 'idle.webp')), false, '一键更新严禁写入 .webp 二进制立绘到主包');
    assert.match(fs.readFileSync(path.join(petSandbox, 'sidecars', 'pet', 'lib', 'director.mjs'), 'utf8'), /synced v0\.4\.0/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(petSandboxData, 'upstream-baseline.json'), 'utf8')).version, '0.4.0');

    // 2) 桌宠总开关关闭 -> 彻底休眠：拦截悬浮窗/小窗/对话、停止跨端气泡镜像、同步 pet-host.json 与 Sidecar masterEnabled
    const offRes = await callRoute('POST', '/api/pet/toggle', { enabled: false });
    assert.equal(offRes.code, 200);
    assert.equal(offRes.payload.enabled, false);
    assert.equal(offRes.payload.status.workStatus, 'disabled');
    assert.equal(readBridgePetMasterEnabled([stateDir]), false);

    const sOff = sanitizeSidecarSettings({ masterEnabled: false, desktopFloat: true });
    assert.equal(sOff.masterEnabled, false);
    const mockDesk = new DesktopPet({
      runtimeDir: root,
      dataDir: root,
      scriptPath: 'setup.mjs',
      getSettings: () => sOff,
      find: () => '/mock/electron',
    });
    mockDesk.port = 3199;
    assert.equal(mockDesk.wanted, false, 'masterEnabled=false 时 DesktopPet 绝不能启动悬浮窗');

    const floatStOff = await callRoute('GET', '/api/pet/float-status');
    assert.equal(floatStOff.payload.masterEnabled, false);
    assert.equal(floatStOff.payload.dormant, true);
    assert.equal(floatStOff.payload.sidecarRunning, false);
    assert.equal(floatStOff.payload.panelUrl, '');

    const blockedFloat = await callRoute('POST', '/api/pet/float-action', { action: 'resume' });
    assert.equal(blockedFloat.code, 409);
    assert.equal(blockedFloat.payload.disabled, true);

    const blockedOpen = await callRoute('POST', '/api/pet/open', {});
    assert.equal(blockedOpen.code, 409);
    assert.equal(launchedPopupCount, 0);

    const blockedChat = await callRoute('POST', '/api/pet/chat', { text: '在吗' });
    assert.equal(blockedChat.code, 409);

    const bubblesBefore = runtime.getStatus().recentBubbles.length;
    runtime.notifyCrossChannelOwnerMessage({ channel: 'qq', direction: 'out', text: '休眠期间不应镜像气泡' });
    assert.equal(runtime.getStatus().recentBubbles.length, bubblesBefore);

    // 3) 重新开启总开关 -> 立即恢复活跃状态、放行小窗/对话与跨端气泡镜像
    const onRes = await callRoute('POST', '/api/pet/toggle', { enabled: true, resumeDesktop: false });
    assert.equal(onRes.code, 200);
    assert.equal(onRes.payload.enabled, true);
    assert.notEqual(onRes.payload.status.workStatus, 'disabled');
    assert.equal(readBridgePetMasterEnabled([stateDir]), true);

    const openOk = await callRoute('POST', '/api/pet/open', {});
    assert.equal(openOk.code, 200);
    assert.equal(launchedPopupCount, 1);

    runtime.notifyCrossChannelOwnerMessage({ channel: 'qq', direction: 'out', text: '唤醒后正常同步气泡喵' });
    assert.equal(runtime.getStatus().recentBubbles.length, bubblesBefore + 1);

    // 4) MCP 单文件控制台打包完整性与语法校验
    const mcpHtml = buildMcpConsoleHtml();
    assert.ok(mcpHtml.includes('id="petMasterEnableCheckbox"'));
    assert.ok(mcpHtml.includes('id="petCheckUpstreamBtn"'));
    assert.ok(mcpHtml.includes('id="petOpenUpstreamRepoLink"'));
    assert.ok(mcpHtml.includes('id="petDisabledNotice"'));
    const scriptRe = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
    let m;
    while ((m = scriptRe.exec(mcpHtml)) !== null) {
      if (!m[1].trim()) continue;
      assert.doesNotThrow(() => new vm.Script(m[1]));
    }
  } finally {
    runtime.close();
    cleanSandboxDir(root);
  }
});
