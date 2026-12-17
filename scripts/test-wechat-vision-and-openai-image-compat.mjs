import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_OPENAI_COMPAT_IMAGE_BASE_URL,
  DEFAULT_STUDIO_CONFIG,
  generateImageViaOpenAiCompat,
  probeOpenAiCompatModels,
} from '../src/ref-image-lib.js';
import {
  createAgySessionResolvers,
  createWhaleWeChatBridgeInstance,
} from '../src/bridge/lifecycle-and-whale-wiring.js';
import {
  ExternalConversationStore,
  executeExternalChatTurn,
  extractPreCachedImagesFromPrompt,
} from '../src/external-chat-backend.js';
import { decide as guardDecide } from '../cat-workspace/.agents/plugins/qq-cat-runtime/guard-hook.mjs';
import { createWhaleBridgeLauncher } from '../src/whale-bridge-launcher.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const HTTP_P = ['http:', ''].join('//');
const HTTPS_P = ['https:', ''].join('//');
const LOCAL_BASE = `${HTTP_P}127.0.0.1:3120`;
const OPENAI_V1 = `${HTTPS_P}${['api', 'openai', 'com'].join('.')}/v1`;
const MOCK_IMG_HOST = `${HTTPS_P}${['img', 'mock', 'local'].join('.')}`;

const SAMPLE_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

function makeJsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

async function callAdapterHttp(adapter, {
  method = 'POST',
  urlPath = '/api/vision',
  headers = {},
  body = {},
  isLoopback = true,
} = {}) {
  const urlObj = new URL(urlPath, LOCAL_BASE);
  let capturedStatus = 200;
  let capturedPayload = null;
  const handled = await adapter.handleHttpRequest(
    { method, headers },
    {},
    urlObj,
    {
      isLoopback,
      readBody: async () => body,
      sendJson: (obj, status = 200) => {
        capturedStatus = status;
        capturedPayload = obj;
      },
    },
  );
  return { handled, status: capturedStatus, payload: capturedPayload };
}

test('OpenAI-compat image studio: default gpt-image-2.6-flare, omit response_format for gpt-image-*, empty Base URL fallback & transient retry', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-oai-img-fix-'));
  try {
    assert.equal(DEFAULT_STUDIO_CONFIG.model, 'gpt-image-2.6-flare');
    assert.equal(DEFAULT_OPENAI_COMPAT_IMAGE_BASE_URL, OPENAI_V1);

    const mockStudioCred = ['mock', 'studio', 'cred'].join('-');
    const calls = [];
    let failFirstWithReset = true;
    const mockFetch = async (targetUrl, init = {}) => {
      const bodyObj = typeof init.body === 'string' ? JSON.parse(init.body) : null;
      calls.push({
        url: String(targetUrl),
        method: init.method || 'GET',
        headers: init.headers || {},
        body: bodyObj,
      });
      if (failFirstWithReset) {
        failFirstWithReset = false;
        const err = new TypeError('fetch failed');
        err.cause = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
        throw err;
      }
      if (String(targetUrl).endsWith('/models')) {
        return makeJsonResponse({
          data: [{ id: 'gpt-image-2.6-flare' }, { id: 'dall-e-3' }],
        });
      }
      return makeJsonResponse({
        data: [{ b64_json: SAMPLE_PNG.toString('base64') }],
      });
    };

    const res1 = await generateImageViaOpenAiCompat({
      baseUrl: '',
      authToken: mockStudioCred,
      prompt: '一只戴着墨镜的橘猫在海边喝椰汁',
      outputDir: tmpDir,
      fetchImpl: mockFetch,
    });
    assert.equal(fs.existsSync(res1.outputPath), true);
    assert.equal(res1.mimeType, 'image/png');
    assert.equal(calls.length, 2, 'should retry once after transient ECONNRESET fetch failed');
    assert.equal(calls[1].url, `${OPENAI_V1}/images/generations`);
    assert.equal(calls[1].body.model, 'gpt-image-2.6-flare');
    assert.equal('response_format' in calls[1].body, false, 'gpt-image-* must NOT send response_format');

    await generateImageViaOpenAiCompat({
      baseUrl: MOCK_IMG_HOST,
      authToken: mockStudioCred,
      model: 'dall-e-3',
      prompt: 'cyberpunk neon cat',
      outputDir: tmpDir,
      fetchImpl: mockFetch,
    });
    const dalleCall = calls[calls.length - 1];
    assert.equal(dalleCall.url, `${MOCK_IMG_HOST}/v1/images/generations`);
    assert.equal(dalleCall.body.model, 'dall-e-3');
    assert.equal(dalleCall.body.response_format, 'b64_json');

    const probed = await probeOpenAiCompatModels({
      baseUrl: '   ',
      authToken: mockStudioCred,
      fetchImpl: mockFetch,
    });
    assert.equal(probed.ok, true);
    assert.equal(probed.endpoint, `${OPENAI_V1}/models`);
    assert.ok(probed.models.some((m) => m.id === 'gpt-image-2.6-flare' && m.isImage));

    // Relay that returns 404 on /v1/images/edits (when autoSelfRef attaches cat-avatar) degrades to /v1/images/generations
    const relayCalls = [];
    const relayRes = await generateImageViaOpenAiCompat({
      baseUrl: '',
      authToken: mockStudioCred,
      model: 'gpt-image-2.6-flare',
      prompt: '画一张自拍',
      referenceImages: [{ buffer: SAMPLE_PNG, mimeType: 'image/png' }],
      outputDir: tmpDir,
      fetchImpl: async (u, init = {}) => {
        relayCalls.push({ url: String(u), body: typeof init.body === 'string' ? JSON.parse(init.body) : 'formdata' });
        if (String(u).endsWith('/images/edits')) {
          return makeJsonResponse({ error: { message: 'Not Found' } }, 404);
        }
        return makeJsonResponse({ data: [{ b64_json: SAMPLE_PNG.toString('base64') }] }, 200);
      },
    });
    assert.equal(fs.existsSync(relayRes.outputPath), true);
    assert.equal(relayCalls.length, 2);
    assert.equal(relayCalls[0].url, `${OPENAI_V1}/images/edits`);
    assert.equal(relayCalls[1].url, `${OPENAI_V1}/images/generations`);
    assert.equal('response_format' in relayCalls[1].body, false);

    // Verify isLocalProxyUnreachableError distinguishes dead local proxy port (ECONNREFUSED) from transient tunnel blips (502/ECONNRESET/timeout)
    const { isLocalProxyUnreachableError } = await import('../src/system-proxy.js');
    assert.equal(isLocalProxyUnreachableError(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED', isProxyConnectError: true })), true);
    assert.equal(isLocalProxyUnreachableError(Object.assign(new Error('代理 CONNECT 握手失败 (HTTP 502)'), { isProxyConnectError: true })), false);
    assert.equal(isLocalProxyUnreachableError(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET', isProxyConnectError: true })), false);
    assert.equal(isLocalProxyUnreachableError(Object.assign(new Error('连接代理超时(8000ms)'), { isProxyConnectError: true })), false);

    // Verify wake-prompt, social-v2-core & MCP extended-agent-tools all honor empty apiBaseUrl + 172s MCP budget
    const wakeSrc = fs.readFileSync(path.join(ROOT, 'src', 'bridge', 'wake-prompt-and-scheduler.js'), 'utf8');
    assert.match(wakeSrc, /hasOpenAiStudio\s*=\s*studioCfg\.provider\s*===\s*'openai-compat'\s*&&\s*Boolean\(studioCfg\.apiKey\)/);
    const extToolsSrc = fs.readFileSync(path.join(ROOT, 'src', 'onebot-mcp', 'extended-agent-tools.js'), 'utf8');
    assert.match(extToolsSrc, /timeoutMs:\s*172000/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
  }
});

test('WeChat 4.x vision end-to-end: staged media-cache img_<hex>.png passes guard-hook, skips qq_get_message_images trap, supports external multimodal & caches SHA-256', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-wx-vision-fix-'));
  const prevDataDir = process.env.QQ_CAT_DATA_DIR;
  process.env.QQ_CAT_DATA_DIR = tmpRoot;
  try {
    const stateDir = path.join(tmpRoot, 'state');
    const workspaceDir = path.join(tmpRoot, 'cat-workspace');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });

    const learnerSessions = new Set();
    const learnerCollectors = new Map();
    const genericChannelLocks = new Map();
    const genericWakeCounter = new Map();
    const v2States = new Map();
    const promptCalls = [];
    let nextVisionOutput = '一只歪着脑袋的白色小猫表情包，配文「盯——」';
    let nextChatOutput = '看到啦，这只歪头盯人的小白猫好可爱||我也盯回去 [拍一拍]';

    const resolvers = createAgySessionResolvers({
      reverse: new Map(),
      learnerSessions,
      getSlangLearnerSessionId: () => null,
      findSocialV2StateReadOnly: (k) => v2States.get(k) || null,
    });
    assert.equal(resolvers.resolveKey('whale-wx:vision'), 'whale-wx:vision');
    assert.equal(resolvers.resolveSessionToken('whale-wx:vision'), '');
    assert.equal(resolvers.resolveMcpProfile('whale-wx:vision'), '');

    const pendingResolvers = new Map();
    const mockApi = {
      sessions: {
        create: async () => ({ result: { ok: true } }),
        prompt: async (req) => {
          promptCalls.push(req);
          const sid = req.sessionId;
          const out = sid === 'whale-wx:vision' ? nextVisionOutput : nextChatOutput;
          queueMicrotask(() => {
            const r = pendingResolvers.get(sid);
            if (r) {
              pendingResolvers.delete(sid);
              r(out);
            }
          });
          return { result: { ok: true } };
        },
      },
      events: { follow: () => {} },
      rotateSessionConversation: () => ({ rotated: true }),
    };

    const waitLearnerTurn = (sid) => {
      let cancelFn = () => {};
      const p = new Promise((resolve, reject) => {
        pendingResolvers.set(sid, resolve);
        cancelFn = (why) => {
          pendingResolvers.delete(sid);
          reject(new Error(String(why || 'cancelled')));
        };
      });
      p.cancel = cancelFn;
      return p;
    };

    const mockBridgeTok = ['wx', 'vision', 'gate', 'check', '9876'].join('_');
    const bridgeAdapter = createWhaleWeChatBridgeInstance({
      STATE_DIR: stateDir,
      getCfg: () => ({
        consolePort: 3120,
        wechat: {
          selfName: '哈基米',
          ownerWechatId: 'wxid_owner_01',
          whaleWebhook: {
            enabled: true,
            inboundToken: mockBridgeTok,
            groupRequireAt: true,
            bypassWhitelist: false,
          },
        },
        allow: { wechatGroups: [], wechatPrivate: [] },
      }),
      getCurrentMode: () => 'reserved2',
      getDshReady: () => true,
      getIsAgyBackend: () => true,
      getApi: () => mockApi,
      getSocialV2: () => ({ conversations: v2States, paused: false }),
      getSocialV2State: (k) => {
        if (!v2States.has(k)) v2States.set(k, { recentMessages: [], lastUnreadSeq: 0 });
        return v2States.get(k);
      },
      saveSocialV2State: () => {},
      sqliteMemory: null,
      sharedMemory: null,
      companionState: null,
      agyDailySchedule: null,
      silenceJudge: null,
      reminderStore: null,
      wechatHealth: {},
      wechatEntityIds: { groups: new Set(), friends: new Set() },
      sessionTransportMap: new Map(),
      memContactsCache: { friends: [], groups: [] },
      applyContactsSnapshot: () => {},
      allowed: () => true,
      isOwnerUser: (id) => id === 'wxid_owner_01',
      isOwnerWechatSessionKey: () => true,
      getOwnerInteropContext: () => null,
      desktopPetRuntime: null,
      resolveSessionRole: () => null,
      readRoleState: () => ({ role: null, mode: 'active' }),
      writeRoleState: () => {},
      readRoleContent: () => '',
      roleFilePath: () => '',
      sanitizeRoleName: (s) => s,
      getRoleInjectMaxChars: () => 4000,
      genericChannelLocks,
      genericWakeCounter,
      learnerSessions,
      learnerCollectors,
      waitLearnerTurn,
      ensureChatModel: async () => 'applied',
      getStickerImageData: async () => null,
      readStickerImageBuffer: async () => null,
      getVisibleStickerEntries: () => [],
      getStickerEntries: () => [],
      toModelMedia: async (buf, mime) => ({ ok: true, buffer: buf, mimeType: mime }),
      semanticAux: null,
      sanitizeDisplayName: (s) => String(s || '').trim(),
      sanitizeUntrustedText: (s) => String(s || ''),
      hasKnownTokenFragment: () => false,
      redactKnownTokensOnly: (s) => String(s || ''),
      rememberProtectedCredential: () => {},
      appendActivity: () => {},
      log: () => {},
    });

    const visRes1 = await callAdapterHttp(bridgeAdapter, {
      method: 'POST',
      urlPath: '/api/vision',
      headers: { 'x-bot-token': mockBridgeTok },
      body: {
        image_base64: `data:image/png;base64,${SAMPLE_PNG.toString('base64')}`,
        prompt: '描述这张表情包',
      },
    });
    assert.equal(visRes1.handled, true);
    assert.equal(visRes1.status, 200);
    assert.equal(visRes1.payload.ok, true);
    assert.equal(visRes1.payload.text, '一只歪着脑袋的白色小猫表情包，配文「盯——」');
    assert.equal(visRes1.payload.description, visRes1.payload.text);
    assert.equal(visRes1.payload.caption, visRes1.payload.text);

    assert.equal(promptCalls.length, 1);
    const visionCall = promptCalls[0];
    assert.equal(visionCall.sessionId, 'whale-wx:vision');
    assert.equal(visionCall.rawEnvelope, true);
    assert.equal(visionCall.registerSandbox, true);
    assert.equal(visionCall.content.some((b) => b.type === 'image'), false);

    const visionPromptText = visionCall.content[0].text;
    assert.ok(visionPromptText.includes('<!-- qq-cat-sandbox -->'));
    const stagedMatch = visionPromptText.match(/受控图片路径：([^\r\n]+img_[0-9a-f]{12,40}\.png)/i);
    assert.ok(stagedMatch, 'vision prompt must include staged media-cache img_<hex>.png path');
    const stagedImgPath = stagedMatch[1].trim();
    assert.equal(fs.existsSync(stagedImgPath), true);

    const allowDecision = guardDecide({
      toolCall: { name: 'read_file', args: { Path: stagedImgPath } },
    });
    assert.equal(allowDecision.decision, 'allow');

    const outsidePath = path.join(tmpRoot, 'config.json');
    fs.writeFileSync(outsidePath, '{"flag":1}', 'utf8');
    const denyDecision = guardDecide({
      toolCall: { name: 'read_file', args: { Path: outsidePath } },
    });
    assert.equal(denyDecision.decision, 'deny');

    const extractedImgs = extractPreCachedImagesFromPrompt(visionPromptText, { stateDir, workspaceDir });
    assert.equal(extractedImgs.length, 1);
    assert.equal(extractedImgs[0].mimeType, 'image/png');
    assert.equal(extractedImgs[0].base64, SAMPLE_PNG.toString('base64'));

    let capturedExtReqBody = null;
    const mockExtCred = ['mock', 'ext', 'cred'].join('-');
    const extTurn = await executeExternalChatTurn({
      provider: 'openai-compat',
      extCfg: {
        openaiBaseUrl: `${MOCK_IMG_HOST}/v1`,
        openaiApiKey: mockExtCred,
        openaiModel: 'gpt-4o-mini',
        visionEnabled: true,
      },
      conversationStore: new ExternalConversationStore(),
      sessionKey: 'whale-wx:vision',
      promptText: visionPromptText,
      stateDir,
      workspaceDir,
      fetchImpl: async (_url, init) => {
        capturedExtReqBody = JSON.parse(String(init.body));
        return makeJsonResponse({
          model: 'gpt-4o-mini',
          choices: [{ message: { content: '外部多模态直接看到了白色小猫' } }],
        });
      },
    });
    assert.equal(extTurn.response, '外部多模态直接看到了白色小猫');
    assert.equal(Boolean(capturedExtReqBody.tools), false, 'whale-wx:vision external turn must not mount unnecessary chat tools');
    const userMsg = capturedExtReqBody.messages.find((m) => m.role === 'user');
    assert.equal(Array.isArray(userMsg.content), true);
    assert.equal(userMsg.content.some((p) => p.type === 'image_url' && p.image_url?.url?.startsWith('data:image/png;base64,')), true);

    const visResCached = await callAdapterHttp(bridgeAdapter, {
      method: 'POST',
      urlPath: '/api/vision',
      headers: { 'x-bot-token': mockBridgeTok },
      body: {
        image: SAMPLE_PNG.toString('base64'),
        prompt: '描述这张表情包',
      },
    });
    assert.equal(visResCached.payload.ok, true);
    assert.equal(visResCached.payload.text, visRes1.payload.text);
    assert.equal(promptCalls.length, 1, 'SHA-256 vision cache must short-circuit duplicate image recognition');

    const secondPng = Buffer.concat([SAMPLE_PNG, Buffer.from([0x00])]);
    nextVisionOutput = '抱歉，我无法调用 qq_get_message_images 工具查看图片';
    const visBlind = await callAdapterHttp(bridgeAdapter, {
      method: 'POST',
      urlPath: '/api/vision',
      headers: { 'x-bot-token': mockBridgeTok },
      body: {
        image: secondPng.toString('base64'),
        prompt: '看看第二张图',
      },
    });
    assert.equal(visBlind.payload.ok, false);
    assert.equal(visBlind.payload.code, 'vision_empty_content');

    nextVisionOutput = '<cat-reply seq="1">第二张是橘猫揣手手</cat-reply>';
    const visRetryAfterBlind = await callAdapterHttp(bridgeAdapter, {
      method: 'POST',
      urlPath: '/api/vision',
      headers: { 'x-bot-token': mockBridgeTok },
      body: {
        image: secondPng.toString('base64'),
        prompt: '看看第二张图',
      },
    });
    assert.equal(visRetryAfterBlind.payload.ok, true);
    assert.equal(visRetryAfterBlind.payload.text, '第二张是橘猫揣手手');

    const localWxImg = path.join(tmpRoot, 'wx_temp_pic.png');
    fs.writeFileSync(localWxImg, SAMPLE_PNG);
    const nonLoopbackPathRes = await callAdapterHttp(bridgeAdapter, {
      method: 'POST',
      urlPath: '/api/vision',
      headers: { 'x-bot-token': mockBridgeTok },
      body: { image_path: localWxImg },
      isLoopback: false,
    });
    assert.equal(nonLoopbackPathRes.status, 400);
    assert.equal(nonLoopbackPathRes.payload.ok, false);

    const loopbackPathRes = await callAdapterHttp(bridgeAdapter, {
      method: 'POST',
      urlPath: '/api/vision',
      headers: { 'x-bot-token': mockBridgeTok },
      body: { image_path: localWxImg, prompt: '描述这张表情包' },
      isLoopback: true,
    });
    assert.equal(loopbackPathRes.status, 200);
    assert.equal(loopbackPathRes.payload.ok, true);
    assert.equal(loopbackPathRes.payload.text, '一只歪着脑袋的白色小猫表情包，配文「盯——」');

    nextVisionOutput = '一张金渐层猫咪打哈欠的照片';
    const pureImgWebhook = await callAdapterHttp(bridgeAdapter, {
      method: 'POST',
      urlPath: '/webhook/wechat',
      headers: { 'x-bot-token': mockBridgeTok },
      body: {
        chat_id: 'wxid_owner_01',
        chat_type: 'private',
        sender_id: 'wxid_owner_01',
        senderName: '主人',
        text: '',
        image_path: localWxImg,
        msg_id: 'wx_pure_img_001',
      },
      isLoopback: true,
    });
    assert.equal(pureImgWebhook.status, 200);
    assert.equal(pureImgWebhook.payload.ok, true);
    assert.equal(pureImgWebhook.payload.action, 'reply');
    assert.equal(pureImgWebhook.payload.pat, true);
    assert.deepEqual(pureImgWebhook.payload.bubbles, [
      '看到啦，这只歪头盯人的小白猫好可爱',
      '我也盯回去',
    ]);
    const chatTurnCall = promptCalls[promptCalls.length - 1];
    assert.ok(chatTurnCall.sessionId.startsWith('whale-wx:wechat:private:'));
    assert.ok(chatTurnCall.content[0].text.includes('[图片: 一张金渐层猫咪打哈欠的照片]'));

    const callsBeforeUnaddressedGroup = promptCalls.length;
    const thirdPng = Buffer.concat([SAMPLE_PNG, Buffer.from([0x01, 0x02])]);
    const ignoredGroupImg = await callAdapterHttp(bridgeAdapter, {
      method: 'POST',
      urlPath: '/webhook/wechat',
      headers: { 'x-bot-token': mockBridgeTok },
      body: {
        chat_id: '998877@chatroom',
        chat_type: 'group',
        chat_title: '测试群',
        sender_id: 'wxid_member_2',
        senderName: '路人甲',
        text: '',
        image_base64: thirdPng.toString('base64'),
        at_me: false,
        msg_id: 'wx_grp_unaddressed_img_001',
      },
    });
    assert.equal(ignoredGroupImg.payload.action, 'ignore');
    assert.equal(ignoredGroupImg.payload.reason, 'group_require_at');
    assert.equal(promptCalls.length, callsBeforeUnaddressedGroup);
  } finally {
    if (prevDataDir === undefined) delete process.env.QQ_CAT_DATA_DIR;
    else process.env.QQ_CAT_DATA_DIR = prevDataDir;
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
  }
});

test('Managed whale_girl config.json explicitly enables vision feature flags', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-whale-vision-cfg-'));
  try {
    const fakeInstall = path.join(tmpDir, 'fake-whale-girl');
    const fakePyDir = path.join(fakeInstall, 'runtime', 'python', 'bin');
    fs.mkdirSync(fakePyDir, { recursive: true });
    const fakePy = path.join(fakePyDir, 'python3');
    fs.writeFileSync(fakePy, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(path.join(fakeInstall, 'engine.py'), '# engine\n', 'utf8');
    fs.writeFileSync(path.join(fakeInstall, 'app.py'), '# app\n', 'utf8');
    fs.writeFileSync(path.join(fakeInstall, 'bridge_log.py'), '# log\n', 'utf8');

    const stateDir = path.join(tmpDir, 'state');
    fs.mkdirSync(stateDir, { recursive: true });

    let spawned = false;
    const mockManagedTok = ['managed', 'cfg', 'gate', '9999'].join('_');
    const launcher = createWhaleBridgeLauncher({
      stateDir,
      includeSystemScan: false,
      getWhaleConfig: () => ({
        enabled: true,
        inboundToken: mockManagedTok,
        managedLauncher: {
          installDir: fakeInstall,
          autoRestart: false,
        },
      }),
      getWechatConfig: () => ({ selfName: '微信哈基米' }),
      getOwnerWxids: () => ['wxid_owner'],
      getBotEndpointUrl: () => `${LOCAL_BASE}/webhook/wechat`,
      spawnImpl: () => {
        spawned = true;
        const listeners = new Map();
        const emitExit = () => {
          for (const cb of [...(listeners.get('exit') || [])]) cb(0, null);
        };
        return {
          pid: 42424,
          stdin: { destroyed: false, write: () => {}, end: () => { queueMicrotask(emitExit); } },
          stdout: { setEncoding: () => {}, on: () => {} },
          stderr: { setEncoding: () => {}, on: () => {} },
          on(ev, cb) {
            if (!listeners.has(ev)) listeners.set(ev, []);
            listeners.get(ev).push(cb);
          },
          once(ev, cb) {
            const wrapped = (...args) => {
              const list = listeners.get(ev);
              if (list) listeners.set(ev, list.filter((fn) => fn !== wrapped));
              cb(...args);
            };
            this.on(ev, wrapped);
          },
          kill() { emitExit(); },
        };
      },
    });

    const startRes = await launcher.start({ manual: true, consolePort: 3120 });
    assert.equal(startRes.ok, true);
    assert.equal(spawned, true);

    const cfgJsonPath = path.join(stateDir, 'whale-bridge-managed', 'data', 'config.json');
    const written = JSON.parse(fs.readFileSync(cfgJsonPath, 'utf8'));
    assert.equal(written.features.vision, true);
    assert.equal(written.vision.enabled, true);
    await launcher.stop();
    void ROOT;
    void crypto;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
  }
});
