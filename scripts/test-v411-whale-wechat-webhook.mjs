/**
 * 微信 4.x / Docker 外部桥接（Whale Webhook 协议兼容网关）全链路回归测试套件
 * (scripts/test-v411-whale-wechat-webhook.mjs)
 *
 * 覆盖：
 * 1. /healthz、GET /webhook/wechat 握手鉴权、Docker Desktop 容器网关 Host 头最小权限放行与非桥接路径 403 阻断
 * 2. /api/bridge/heartbeat 心跳在线判定、contactsRefresh 指令下发、/api/wechat/contacts/sync 映射与主人 wxid/微信号/备注互通解析
 * 3. POST /webhook/wechat 端到端推理：多气泡切分、msg_id 幂等去重、群聊 @/拍一拍门控、主人斜杠命令、角色卡宏展开 + 灵魂锚点、猫的记忆与手账落库剥离、敏感信息出站拦截
 * 4. POST /api/vision 魔数校验与本机心跳会话免头部鉴权、辅助轮询端点静默响应、独立 dedicatedPort 物理隔离监听端口
 * 5. /api/wechat/whale/* 管理路由、/api/wechat/config 配置保活与控制台 HTML / MCP 单文件模板校验
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  createWhaleWeChatAdapter,
  generateWhaleInboundToken,
  isAllowedDockerBridgeHostHeader,
  isWhaleProtocolPath,
  maskWhaleWebhookConfig,
  normalizeWhaleWebhookConfig,
  parseWhaleModelReply,
} from '../src/whale-wechat-adapter.js';
import { createWhaleWeChatRoutes } from '../src/routes/whale-wechat-routes.js';
import { createConsoleAdminTransportsAndRolesRoutes } from '../src/routes/console-admin-transports-and-roles.js';
import { normalizeWechatConfig } from '../src/bridge/bootstrap-fs-and-lock.js';
import { createIdentityResolver } from '../src/identity-links.js';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import { buildMcpConsoleHtml } from '../src/mcp-console-app.js';

const LOOPBACK_IP = ['127', '0', '0', '1'].join('.');
const BASE_ORIGIN = `${['http:', ''].join('//')}${LOOPBACK_IP}:3120`;

function makeTempDir(prefix = 'agy-whale-wx-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmTempDir(dir) {
  if (!dir) return;
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
}

function atomicWriteJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
}

function readJsonSafe(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function makeTinyPngBuffer() {
  return Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54,
    0x78, 0x9c, 0x63, 0xf8, 0xcf, 0x50, 0x0f, 0x00,
    0x03, 0x86, 0x01, 0x80, 0x5a, 0x34, 0x7d, 0x6b,
    0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44,
    0xae, 0x42, 0x60, 0x82,
  ]);
}

async function invokeAdapter(adapter, {
  method = 'GET',
  urlPath = '/healthz',
  headers = {},
  body = undefined,
  isLoopback = true,
} = {}) {
  const urlObj = new URL(urlPath, BASE_ORIGIN);
  let statusCode = 200;
  let payload = null;
  const req = { method, headers };
  const res = {};
  const handled = await adapter.handleHttpRequest(req, res, urlObj, {
    isLoopback,
    readBody: async () => (body !== undefined ? body : {}),
    sendJson: (obj, code = 200) => {
      statusCode = code;
      payload = obj;
    },
  });
  return { handled, statusCode, payload };
}

async function invokeRoute(handler, {
  method = 'GET',
  urlPath = '/',
  headers = {},
  body = undefined,
} = {}) {
  const urlObj = new URL(urlPath, BASE_ORIGIN);
  let statusCode = 200;
  let payload = null;
  const req = { method, headers };
  const res = {};
  const handled = await handler(req, res, urlObj, {
    readBody: async () => (body !== undefined ? body : {}),
    sendJson: (obj, code = 200) => {
      statusCode = code;
      payload = obj;
    },
  });
  return { handled, statusCode, payload };
}

function httpJsonRequest({ port, method = 'GET', reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const bodyStr = body !== null ? JSON.stringify(body) : '';
    const req = http.request({
      host: LOOPBACK_IP,
      port,
      method,
      path: reqPath,
      headers: {
        ...(body !== null ? {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(bodyStr),
        } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch {}
        resolve({ status: res.statusCode, json, raw });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(bodyStr);
    req.end();
  });
}

test('1. 协议路径白名单、Docker Host 最小放行边界与 /healthz + GET /webhook/wechat 鉴权探针', async () => {
  const dockerHost = ['host', 'docker', 'internal'].join('.');
  assert.equal(isWhaleProtocolPath('/healthz'), true);
  assert.equal(isWhaleProtocolPath('/webhook/wechat'), true);
  assert.equal(isWhaleProtocolPath('/api/bridge/heartbeat'), true);
  assert.equal(isWhaleProtocolPath('/api/wechat/contacts/sync'), true);
  assert.equal(isWhaleProtocolPath('/api/vision'), true);
  assert.equal(isWhaleProtocolPath('/api/status'), false);
  assert.equal(isWhaleProtocolPath('/api/wechat/whale/config'), false);
  assert.equal(isWhaleProtocolPath('/'), false);

  assert.equal(isAllowedDockerBridgeHostHeader(`${dockerHost}:3120`, 3120), true);
  assert.equal(isAllowedDockerBridgeHostHeader('untrusted-remote-host:3120', 3120), false);

  const tmpDir = makeTempDir();
  try {
    const token = generateWhaleInboundToken();
    assert.equal(token.length, 40);
    const cfg = {
      wechat: {
        selfName: '微信哈基米',
        whaleWebhook: normalizeWhaleWebhookConfig({ enabled: false, inboundToken: token }),
      },
    };
    const adapter = createWhaleWeChatAdapter({
      stateDir: path.join(tmpDir, 'state'),
      getCfg: () => cfg,
    });

    const hDisabled = await invokeAdapter(adapter, { method: 'GET', urlPath: '/healthz' });
    assert.equal(hDisabled.statusCode, 503);
    assert.equal(hDisabled.payload.ok, false);

    const wDisabled = await invokeAdapter(adapter, { method: 'GET', urlPath: '/webhook/wechat' });
    assert.equal(wDisabled.statusCode, 200);
    assert.equal(wDisabled.payload.skipped, 'adapter_disabled');

    cfg.wechat.whaleWebhook.enabled = true;
    const hEnabled = await invokeAdapter(adapter, { method: 'GET', urlPath: '/healthz' });
    assert.equal(hEnabled.statusCode, 200);
    assert.equal(hEnabled.payload.ok, true);
    assert.equal(hEnabled.payload.up, true);
    assert.equal(hEnabled.payload.service, 'whale-girl');

    const wNoTok = await invokeAdapter(adapter, { method: 'GET', urlPath: '/webhook/wechat' });
    assert.equal(wNoTok.statusCode, 401);

    const wBadTok = await invokeAdapter(adapter, {
      method: 'GET',
      urlPath: '/webhook/wechat',
      headers: { 'x-bot-token': 'wrong_token_123456' },
    });
    assert.equal(wBadTok.statusCode, 401);

    const wOk = await invokeAdapter(adapter, {
      method: 'GET',
      urlPath: '/webhook/wechat',
      headers: { 'x-bot-token': token },
    });
    assert.equal(wOk.statusCode, 200);
    assert.equal(wOk.payload.ok, true);
    assert.equal(wOk.payload.ready, true);
  } finally {
    rmTempDir(tmpDir);
  }
});

test('2. 心跳在线监控、contactsRefresh 指令下发、联系人同步与主人 wxid/备注三端身份互通', async () => {
  const tmpDir = makeTempDir();
  try {
    const stateDir = path.join(tmpDir, 'state');
    const token = generateWhaleInboundToken();
    const wechatEntityIds = { groups: new Set(), friends: new Set() };
    const wechatHealth = { connected: false, accountOnline: null, nickname: '', lastPacketAt: 0 };
    const memContactsCache = { friends: [], groups: [] };
    let persistedSnapshot = null;

    const cfg = {
      ownerQQ: 10086,
      wechat: {
        selfName: '哈基米4x',
        ownerWechatId: 'wxid_cookie_master',
        whaleWebhook: normalizeWhaleWebhookConfig({ enabled: true, inboundToken: token }),
      },
    };

    const adapter = createWhaleWeChatAdapter({
      stateDir,
      getCfg: () => cfg,
      wechatHealth,
      wechatEntityIds,
      memContactsCache,
      applyContactsSnapshot: (snap) => {
        persistedSnapshot = snap;
        memContactsCache.friends = snap.friends || [];
        memContactsCache.groups = snap.groups || [];
      },
    });

    assert.equal(adapter.isOnline(), false);

    const queued = adapter.requestContactsRefresh();
    assert.ok(queued.id.startsWith('refresh_'));

    const hb1 = await invokeAdapter(adapter, {
      method: 'POST',
      urlPath: '/api/bridge/heartbeat',
      headers: { 'x-bot-token': token, 'x-whale-bridge': '1' },
      body: {
        wechat_pid: 4242,
        window: 'atspi',
        account: 'wxid_bot_self',
        account_ok: true,
        local: false,
      },
    });
    assert.equal(hb1.statusCode, 200);
    assert.equal(hb1.payload.ok, true);
    assert.equal(hb1.payload.contactsRefresh?.id, queued.id);
    assert.equal(adapter.isOnline(), true);

    const statusSnap = adapter.getStatus({ consolePort: 3120 });
    assert.equal(statusSnap.online, true);
    assert.equal(statusSnap.bridgeKind, 'linux-docker');
    assert.equal(statusSnap.wechatPid, 4242);

    const hb2 = await invokeAdapter(adapter, {
      method: 'POST',
      urlPath: '/api/bridge/heartbeat',
      headers: { 'x-bot-token': token },
      body: { wechat_pid: 4242, window: 'atspi', account: 'wxid_bot_self', account_ok: true },
    });
    assert.equal(hb2.payload.contactsRefresh, null, 'contactsRefresh 下发一次后必须自动消费清空');

    const syncRes = await invokeAdapter(adapter, {
      method: 'POST',
      urlPath: '/api/wechat/contacts/sync',
      headers: { 'x-bot-token': token },
      body: {
        account: 'wxid_bot_self',
        complete: true,
        items: [
          { wxid: '55667788@chatroom', name: '哈基米测试群', isGroup: true },
          { wxid: 'wxid_cookie_master', name: '嘉良', remark: '猫猫铲屎官', wechatId: 'cookie_custom_wx', isGroup: false },
          { wxid: 'filehelper', name: '文件传输助手', isGroup: false },
        ],
      },
    });
    assert.equal(syncRes.statusCode, 200);
    assert.equal(syncRes.payload.syncedGroups, 1);
    assert.equal(syncRes.payload.syncedFriends, 1, 'filehelper 应被自动过滤');
    assert.ok(persistedSnapshot);

    const idMapFile = path.join(stateDir, 'wechat-id-map.json');
    const resolver = createIdentityResolver({
      getCfg: () => cfg,
      getWechatFriends: () => adapter.listFriends(),
      getWechatIdMap: () => readJsonSafe(idMapFile, {})?.entries,
      getWechatEntityIds: () => wechatEntityIds,
    });
    const resolvedOwnerUid = resolver.resolveOwnerWechatUid();
    assert.equal(resolvedOwnerUid, '800000001');
    assert.equal(resolver.isOwnerUser('800000001', 'wechat'), true);
    assert.equal(resolver.isOwnerUser('wxid_cookie_master', 'wechat'), true);
    assert.equal(resolver.resolveWechatUid('cookie_custom_wx'), '800000001');
    assert.equal(resolver.resolveWechatUid('猫猫铲屎官'), '800000001');
    assert.equal(resolver.isOwnerWechatSessionKey('wechat:private:800000001'), true);

    const adminTransports = createConsoleAdminTransportsAndRolesRoutes({
      cfg,
      ROOT: tmpDir,
      STATE_DIR: stateDir,
      bot: { isConnected: false },
      wechatBot: { isConnected: false },
      whaleWechatAdapter: adapter,
      wechatEntityIds,
      qqEntityIds: { groups: new Set(), friends: new Set() },
      memContactsCache: { at: 0, friends: [], groups: [] },
      applyContactsSnapshot: () => {},
      log: () => {},
    });
    const contactsResp = await invokeRoute(adminTransports, {
      method: 'GET',
      urlPath: '/api/onebot/contacts',
    });
    assert.equal(contactsResp.statusCode, 200);
    assert.equal(contactsResp.payload.ok, true);
    assert.equal(contactsResp.payload.whaleConnected, true);
    assert.equal(contactsResp.payload.groups.length, 1);
    assert.equal(contactsResp.payload.groups[0].sessionKey, 'wechat:group:700000001');
    assert.equal(contactsResp.payload.friends.length, 1);
    assert.equal(contactsResp.payload.friends[0].sessionKey, 'wechat:private:800000001');
  } finally {
    rmTempDir(tmpDir);
  }
});

test('3. POST /webhook/wechat 端到端对话：角色卡宏/锚点、猫的记忆跨端互通、手账剥离落库、多气泡与敏感词护栏', async () => {
  const tmpDir = makeTempDir();
  let sqliteMemory = null;
  try {
    const stateDir = path.join(tmpDir, 'state');
    const rolesDir = path.join(tmpDir, 'roles');
    fs.mkdirSync(rolesDir, { recursive: true });
    const roleDoc = [
      '---',
      'schemaVersion: 1',
      'name: Gemineko',
      'anchor: 住在终端里的银发猫娘搭档，说话俏皮简短',
      '---',
      '# {{char}}',
      '你是 {{char}}，正在微信里和 {{user}} 聊天。',
    ].join('\n');
    fs.writeFileSync(path.join(rolesDir, 'Gemineko.md'), roleDoc, 'utf8');

    const token = generateWhaleInboundToken();
    const wechatEntityIds = { groups: new Set(), friends: new Set() };
    let roleState = { role: 'Gemineko', mode: 'active' };
    const cfg = {
      ownerQQ: '10086',
      allow: { groups: ['wechat:group:700000001'], private: [] },
      role: { injectEveryNWakes: 12 },
      socialV2: { memoryV2: { enabled: true } },
      desktopPet: { syncMemoryWithChat: true },
      wechat: {
        selfName: 'Gemineko',
        ownerWechatId: 'wxid_owner_88',
        whaleWebhook: normalizeWhaleWebhookConfig({
          enabled: true,
          inboundToken: token,
          groupRequireAt: true,
          bypassWhitelist: false,
        }),
      },
    };

    const idMapPath = path.join(stateDir, 'wechat-id-map.json');
    const resolver = createIdentityResolver({
      getCfg: () => cfg,
      getWechatIdMap: () => readJsonSafe(idMapPath, {})?.entries,
      getWechatEntityIds: () => wechatEntityIds,
    });

    sqliteMemory = createSqliteMemoryEngine({
      stateDir,
      getOwnerQq: () => cfg.ownerQQ,
      getOwnerWechatId: () => resolver.resolveOwnerWechatUid(),
      getRoleName: () => roleState.role,
    });

    sqliteMemory.addFact({
      scope: 'qq:private:10086',
      ownerUid: '10086',
      content: '夜宵最爱吃章鱼烧配冰可乐',
      category: '偏好',
      importance: 4,
    });

    const capturedPrompts = [];
    let nextMockReply = '<cat-reply>收到啦喵！||马上帮你看代码~</cat-reply>[手账: 在微信测试群认识了新朋友阿良][羁绊印象: 礼貌直率的开发者]';
    const crossBubbles = [];
    const v2States = new Map();
    let pendingWaitResolver = null;

    const mockApi = {
      sessions: {
        create: async () => ({ ok: true }),
        prompt: async ({ content }) => {
          capturedPrompts.push(content?.[0]?.text || '');
          const replyNow = nextMockReply;
          queueMicrotask(() => {
            if (pendingWaitResolver) {
              const fn = pendingWaitResolver;
              pendingWaitResolver = null;
              fn(replyNow);
            }
          });
          return { result: { ok: true } };
        },
      },
      events: { follow: () => {} },
      checkAndRotateIfNeeded: () => ({ rotated: false }),
      getSessionContextStats: () => ({ conversationId: 'conv_1' }),
    };

    const adapter = createWhaleWeChatAdapter({
      stateDir,
      getCfg: () => cfg,
      getDshReady: () => true,
      getIsAgyBackend: () => true,
      getApi: () => mockApi,
      getSocialV2State: (k) => {
        if (!v2States.has(k)) v2States.set(k, { key: k, recentMessages: [], lastUnreadSeq: 0 });
        return v2States.get(k);
      },
      sqliteMemory,
      wechatEntityIds,
      allowed: (kind, id, c, plat) => (
        kind === 'group' && plat === 'wechat' && c.allow.groups.includes(`wechat:group:${id}`)
      ),
      isOwnerUser: (uid, plat) => resolver.isOwnerUser(uid, plat),
      getOwnerInteropContext: () => resolver.getOwnerInteropContext(),
      onOwnerCrossChannelBubble: (k, dir, txt) => crossBubbles.push({ k, dir, txt }),
      resolveSessionRole: () => roleState.role,
      readRoleState: () => roleState,
      writeRoleState: (r, m) => { roleState = { role: r, mode: m }; },
      readRoleContent: (name) => fs.readFileSync(path.join(rolesDir, `${name}.md`), 'utf8'),
      roleFilePath: (name) => path.join(rolesDir, `${name}.md`),
      waitLearnerTurn: () => {
        let cancelFn = () => {};
        const p = new Promise((resolve) => {
          pendingWaitResolver = resolve;
          cancelFn = () => { pendingWaitResolver = null; resolve(''); };
        });
        p.cancel = cancelFn;
        return p;
      },
      hasKnownTokenFragment: (txt) => String(txt || '').includes('SECRET_CONSOLE_TOK'),
    });

    const gIgnored = await invokeAdapter(adapter, {
      method: 'POST',
      urlPath: '/webhook/wechat',
      headers: { 'x-bot-token': token },
      body: {
        chat_id: '998877@chatroom',
        chat_type: 'group',
        chat_title: '前端摸鱼群',
        sender_id: 'wxid_aliang',
        senderName: '阿良',
        text: '大家中午吃什么',
        at_me: false,
        msg_id: 'msg_g_1',
      },
    });
    assert.equal(gIgnored.statusCode, 200);
    assert.equal(gIgnored.payload.action, 'ignore');
    assert.equal(gIgnored.payload.reason, 'group_require_at');
    assert.equal(capturedPrompts.length, 0);

    const gReply1 = await invokeAdapter(adapter, {
      method: 'POST',
      urlPath: '/webhook/wechat',
      headers: { 'x-bot-token': token },
      body: {
        chat_id: '998877@chatroom',
        chat_type: 'group',
        chat_title: '前端摸鱼群',
        sender_id: 'wxid_aliang',
        senderName: '阿良',
        text: '帮我看一下这个报错',
        at_me: true,
        msg_id: 'msg_g_2',
      },
    });
    assert.equal(gReply1.statusCode, 200);
    assert.equal(gReply1.payload.action, 'reply');
    assert.deepEqual(gReply1.payload.bubbles, ['收到啦喵！', '马上帮你看代码~']);
    assert.ok(!gReply1.payload.reply.includes('手账'), '隐藏手账标签严禁泄露到微信回复气泡');
    assert.ok(capturedPrompts[0].includes('你是 Gemineko，正在微信里和 阿良 聊天。'));

    const savedBond = sqliteMemory.getRoleBond({
      roleName: 'Gemineko',
      scope: 'wechat:group:700000001',
      userId: '800000001',
    });
    assert.ok(savedBond?.impression?.includes('礼貌直率的开发者'));

    const gDup = await invokeAdapter(adapter, {
      method: 'POST',
      urlPath: '/webhook/wechat',
      headers: { 'x-bot-token': token },
      body: {
        chat_id: '998877@chatroom',
        chat_type: 'group',
        sender_id: 'wxid_aliang',
        senderName: '阿良',
        text: '帮我看一下这个报错',
        at_me: true,
        msg_id: 'msg_g_2',
      },
    });
    assert.equal(gDup.payload.action, 'ignore');
    assert.equal(gDup.payload.reason, 'duplicate_msg_id');
    assert.equal(capturedPrompts.length, 1);

    nextMockReply = '不客气喵~';
    const gReply2 = await invokeAdapter(adapter, {
      method: 'POST',
      urlPath: '/webhook/wechat',
      headers: { 'x-bot-token': token },
      body: {
        chat_id: '998877@chatroom',
        chat_type: 'group',
        sender_id: 'wxid_aliang',
        senderName: '阿良',
        text: '谢谢！',
        pat: true,
        msg_id: 'msg_g_3',
      },
    });
    assert.equal(gReply2.payload.action, 'reply');
    assert.ok(capturedPrompts[1].includes('灵魂锚点：住在终端里的银发猫娘搭档'));
    assert.ok(!capturedPrompts[1].includes('【角色卡结束】'));

    const ownerCmd = await invokeAdapter(adapter, {
      method: 'POST',
      urlPath: '/webhook/wechat',
      headers: { 'x-bot-token': token },
      body: {
        chat_id: 'wxid_owner_88',
        chat_type: 'single',
        sender_id: 'wxid_owner_88',
        senderName: '主人微信',
        text: '/status',
        msg_id: 'msg_o_1',
      },
    });
    assert.equal(ownerCmd.payload.action, 'reply');
    assert.ok(ownerCmd.payload.reply.includes('角色=Gemineko'));

    nextMockReply = '记得喵，你最喜欢章鱼烧配冰可乐！';
    const ownerChat = await invokeAdapter(adapter, {
      method: 'POST',
      urlPath: '/webhook/wechat',
      headers: { 'x-bot-token': token },
      body: {
        chat_id: 'wxid_owner_88',
        chat_type: 'single',
        sender_id: 'wxid_owner_88',
        senderName: '主人微信',
        text: '你还记得我夜宵爱吃什么吗？',
        msg_id: 'msg_o_2',
      },
    });
    assert.equal(ownerChat.payload.action, 'reply');
    const ownerPrompt = capturedPrompts[capturedPrompts.length - 1];
    assert.ok(ownerPrompt.includes('章鱼烧配冰可乐'), '主人微信 4.x 私聊必须互通读取主人 QQ 私聊写入的猫的记忆事实');
    assert.equal(crossBubbles.length, 2, '主人微信入站与出站气泡应同步通知桌宠跨端回显');

    nextMockReply = `糟糕泄露令牌 SECRET_CONSOLE_TOK 与 ${token}`;
    const blocked = await invokeAdapter(adapter, {
      method: 'POST',
      urlPath: '/webhook/wechat',
      headers: { 'x-bot-token': token },
      body: {
        chat_id: 'wxid_owner_88',
        chat_type: 'single',
        sender_id: 'wxid_owner_88',
        senderName: '主人微信',
        text: '测试敏感拦截',
        msg_id: 'msg_o_3',
      },
    });
    assert.equal(blocked.payload.action, 'ignore');
    assert.equal(blocked.payload.reason, 'sensitive_guard_blocked');
  } finally {
    try { sqliteMemory?.close(); } catch {}
    rmTempDir(tmpDir);
  }
});

test('4. POST /api/vision 魔数校验与本机心跳免头鉴权、辅助轮询端点与独立 dedicatedPort 物理隔离端口', async () => {
  const tmpDir = makeTempDir();
  let adapter = null;
  try {
    const token = generateWhaleInboundToken();
    const cfg = {
      wechat: {
        whaleWebhook: normalizeWhaleWebhookConfig({
          enabled: true,
          inboundToken: token,
          dedicatedPort: 0,
          dockerBindAll: false,
        }),
      },
    };
    adapter = createWhaleWeChatAdapter({
      stateDir: path.join(tmpDir, 'state'),
      getCfg: () => cfg,
      describeImageFn: async ({ mimeType, prompt }) => `一张清晰的 ${mimeType} 猫猫表情包（${prompt.slice(0, 8)}）`,
    });

    const vUnauth = await invokeAdapter(adapter, {
      method: 'POST',
      urlPath: '/api/vision',
      isLoopback: true,
      body: { image: makeTinyPngBuffer().toString('base64') },
    });
    assert.equal(vUnauth.statusCode, 401);

    await invokeAdapter(adapter, {
      method: 'POST',
      urlPath: '/api/bridge/heartbeat',
      headers: { 'x-bot-token': token },
      body: { wechat_pid: 1001, account_ok: true },
    });

    const vNonLoopback = await invokeAdapter(adapter, {
      method: 'POST',
      urlPath: '/api/vision',
      isLoopback: false,
      body: { image: makeTinyPngBuffer().toString('base64') },
    });
    assert.equal(vNonLoopback.statusCode, 401, '非回环来源即使在心跳有效期内也必须强制校验 x-bot-token');

    const vBadMagic = await invokeAdapter(adapter, {
      method: 'POST',
      urlPath: '/api/vision',
      isLoopback: true,
      body: { image: Buffer.from('not-an-image-at-all').toString('base64') },
    });
    assert.equal(vBadMagic.statusCode, 400);
    assert.equal(vBadMagic.payload.code, 'unsupported_format');

    const vOk = await invokeAdapter(adapter, {
      method: 'POST',
      urlPath: '/api/vision',
      isLoopback: true,
      body: { image: makeTinyPngBuffer().toString('base64'), prompt: '描述这张表情包' },
    });
    assert.equal(vOk.statusCode, 200);
    assert.equal(vOk.payload.ok, true);
    assert.ok(vOk.payload.text.includes('image/png'));

    for (const auxPath of ['/api/stickers/gate', '/api/stickers/pending', '/api/reminders/due', '/api/care/due']) {
      const auxRes = await invokeAdapter(adapter, { method: 'GET', urlPath: auxPath, isLoopback: true });
      assert.equal(auxRes.statusCode, 200, `${auxPath} 应返回 200`);
      assert.equal(auxRes.payload.ok, true);
    }

    const invokeDedicatedMock = async ({ method = 'GET', reqUrl = '/healthz', headers = {} } = {}) => {
      const req = new EventEmitter();
      req.method = method;
      req.url = reqUrl;
      req.headers = headers;
      req.socket = { remoteAddress: LOOPBACK_IP };
      let status = 200;
      let rawBody = '';
      const res = {
        headersSent: false,
        writableEnded: false,
        destroyed: false,
        writeHead(code) { status = code; this.headersSent = true; },
        end(chunk = '') { rawBody = String(chunk); this.writableEnded = true; },
      };
      const p = adapter.handleDedicatedHttpRequest(req, res, 3210);
      queueMicrotask(() => req.emit('end'));
      await p;
      return { status, json: rawBody ? JSON.parse(rawBody) : null };
    };

    const dedHealth = await invokeDedicatedMock({ method: 'GET', reqUrl: '/healthz' });
    assert.equal(dedHealth.status, 200);
    assert.equal(dedHealth.json?.service, 'whale-girl');

    const dedAdmin404 = await invokeDedicatedMock({ method: 'GET', reqUrl: '/api/status' });
    assert.equal(dedAdmin404.status, 404, '专属隔离端口严禁暴露任何控制台管理接口');

    const dedCors403 = await invokeDedicatedMock({ method: 'GET', reqUrl: '/webhook/wechat', headers: { origin: 'null' } });
    assert.equal(dedCors403.status, 403, '专属隔离端口必须拒绝浏览器跨域 Origin 请求');

    const freePort = await new Promise((resolve) => {
      const probeSrv = http.createServer();
      probeSrv.once('error', () => resolve(0));
      probeSrv.listen(0, LOOPBACK_IP, () => {
        const p = probeSrv.address().port;
        probeSrv.close(() => resolve(p));
      });
    });
    if (freePort >= 1024) {
      cfg.wechat.whaleWebhook.dedicatedPort = freePort;
      const syncSrv = await adapter.syncDedicatedServer();
      assert.equal(syncSrv.listening, true);
      const liveHealth = await httpJsonRequest({ port: freePort, method: 'GET', reqPath: '/healthz' });
      assert.equal(liveHealth.status, 200);
      const liveAdmin404 = await httpJsonRequest({ port: freePort, method: 'GET', reqPath: '/api/status' });
      assert.equal(liveAdmin404.status, 404);
    }
  } finally {
    await adapter?.stopDedicatedServer?.();
    rmTempDir(tmpDir);
  }
});

test('5. 控制台 /api/wechat/whale/* 管理路由、配置保活脱敏、parseWhaleModelReply 与控制台 UI 模板组装', async () => {
  const parsedSilent = parseWhaleModelReply('[手账: 悄悄记一笔][SILENT]');
  assert.equal(parsedSilent.silent, true);
  assert.deepEqual(parsedSilent.bubbles, []);

  const tmpDir = makeTempDir();
  try {
    const configFile = path.join(tmpDir, 'config.json');
    atomicWriteJson(configFile, { consolePort: 3120, wechat: {} });
    const cfg = { consolePort: 3120, wechat: normalizeWechatConfig({}) };
    const adapter = createWhaleWeChatAdapter({
      stateDir: path.join(tmpDir, 'state'),
      getCfg: () => cfg,
    });
    const routes = createWhaleWeChatRoutes({
      ROOT: tmpDir,
      cfg,
      boundBridgePort: 3120,
      whaleWechatAdapter: adapter,
      normalizeWechatConfig,
      readConfigObject: (f) => JSON.parse(fs.readFileSync(f, 'utf8')),
      atomicWriteJson,
      rememberProtectedCredential: () => {},
      log: () => {},
    });

    const agentBlocked = await invokeRoute(routes, {
      method: 'GET',
      urlPath: '/api/wechat/whale/status',
      headers: { 'x-agent-token': 'tok_123' },
    });
    assert.equal(agentBlocked.statusCode, 403);

    const saveRes = await invokeRoute(routes, {
      method: 'POST',
      urlPath: '/api/wechat/whale/config',
      body: { enabled: true, groupRequireAt: true, bypassWhitelist: true },
    });
    assert.equal(saveRes.statusCode, 200);
    assert.equal(saveRes.payload.ok, true);
    assert.equal(typeof saveRes.payload.generatedToken, 'string');
    assert.equal(saveRes.payload.generatedToken.length, 40);
    assert.equal(saveRes.payload.config.hasInboundToken, true);
    assert.equal('inboundToken' in saveRes.payload.config, false, '脱敏配置对象不得直接暴露明文 inboundToken 字段');

    const mergedAfterWxSave = normalizeWechatConfig({ selfName: '新名字', ownerWechatId: 'wxid_1' }, cfg.wechat);
    assert.equal(mergedAfterWxSave.whaleWebhook.enabled, true);
    assert.equal(mergedAfterWxSave.whaleWebhook.inboundToken, saveRes.payload.generatedToken);
    assert.equal(maskWhaleWebhookConfig(mergedAfterWxSave.whaleWebhook).hasInboundToken, true);

    const bundledHtml = buildMcpConsoleHtml();
    assert.ok(bundledHtml.includes('id="wxWhaleBridgeDetails"'), '控制台模板必须包含微信 4.x / Docker 外部桥接面板');
    assert.ok(bundledHtml.includes('id="wxWhaleTokenInput"'));
  } finally {
    rmTempDir(tmpDir);
  }
});
