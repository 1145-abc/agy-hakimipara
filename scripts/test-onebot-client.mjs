import { fileURLToPath as __shimFileUrl } from 'node:url';
import { dirname as __shimDir, resolve as __shimResolve } from 'node:path';
import { installSplitSourceTestShim as __installSplitShim } from './helpers/split-source-test-shim.mjs';
__installSplitShim(__shimResolve(__shimDir(__shimFileUrl(import.meta.url)), '..'));
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  OneBotClient,
  ONEBOT_PRESETS,
  normalizeOneBotConfig,
  probeOneBotConnection,
  inspectLocalOneBotConfigFile,
  discoverLocalOneBotConfig,
  parseCqCodeToSegments,
  text,
  at,
  reply,
  image,
  sticker,
} from '../src/onebot-client.js';
import { buildMcpConsoleHtml, createConsoleMcpServer, CONSOLE_APP_URI, validateExternalHttpUrl } from '../src/mcp-console-app.js';
import { checkPluginUpdate, getLocalVersionInfo, INSTALL_META_FILE, performOnlineUpdate, resolveRepoSlug } from '../src/self-updater.js';
import { createSidecarRequestHandler, isAllowedSidecarHost, isAllowedSidecarOrigin } from '../sidecars/cat_studio/main.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

// Minimal RFC 6455 frame helpers for mock OneBot peer
function encodeFrame(payloadStr, masked = false) {
  const payload = Buffer.from(payloadStr, 'utf8');
  const len = payload.length;
  const maskBit = masked ? 0x80 : 0;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, maskBit | len]);
  } else {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = maskBit | 126;
    header.writeUInt16BE(len, 2);
  }
  if (!masked) return Buffer.concat([header, payload]);
  const maskKey = crypto.randomBytes(4);
  const maskedPayload = Buffer.alloc(len);
  for (let i = 0; i < len; i += 1) maskedPayload[i] = payload[i] ^ maskKey[i & 3];
  return Buffer.concat([header, maskKey, maskedPayload]);
}

function attachFrameReader(socket, isServer, onText) {
  let buf = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskBytes = masked ? 4 : 0;
      if (buf.length < offset + maskBytes + len) return;
      let payload = buf.subarray(offset + maskBytes, offset + maskBytes + len);
      if (masked) {
        const key = buf.subarray(offset, offset + 4);
        const out = Buffer.alloc(len);
        for (let i = 0; i < len; i += 1) out[i] = payload[i] ^ key[i & 3];
        payload = out;
      }
      buf = buf.subarray(offset + maskBytes + len);
      if (opcode === 0x8) {
        socket.end();
        return;
      }
      if (opcode === 0x9) {
        // Pong
        const pong = Buffer.from([0x8a, isServer ? 0 : 0x80, ...(isServer ? [] : [0, 0, 0, 0])]);
        socket.write(pong);
        continue;
      }
      if (opcode === 0x1) {
        onText(payload.toString('utf8'));
      }
    }
  });
}

function handleMockAction(reqObj) {
  const { action, params, echo } = reqObj;
  if (action === 'get_login_info') {
    return { status: 'ok', retcode: 0, data: { user_id: 20001, nickname: '测试小猫' }, echo };
  }
  if (action === 'get_version_info') {
    return { status: 'ok', retcode: 0, data: { app_name: 'MockNapCat', app_version: '4.0.0', protocol_version: 'v11' }, echo };
  }
  if (action === 'get_status') {
    return { status: 'ok', retcode: 0, data: { online: true, good: true }, echo };
  }
  if (action === 'get_group_list') {
    return {
      status: 'ok',
      retcode: 0,
      data: [
        { group_id: 30001, group_name: '反重力吸猫群', member_count: 42 },
        { group_id: 30002, group_name: '开发交流群', member_count: 18 },
      ],
      echo,
    };
  }
  if (action === 'get_friend_list') {
    return {
      status: 'ok',
      retcode: 0,
      data: [{ user_id: 40001, nickname: '铲屎官', remark: '主人' }],
      echo,
    };
  }
  if (action === 'send_group_msg' || action === 'send_private_msg' || action === 'send_msg') {
    return { status: 'ok', retcode: 0, data: { message_id: 9001, sent: params }, echo };
  }
  return { status: 'ok', retcode: 0, data: { action, params }, echo };
}

function createMockForwardServer({ expectedToken = '' } = {}) {
  const clients = new Set();
  const server = http.createServer(async (req, res) => {
    if (expectedToken) {
      const auth = String(req.headers.authorization || '');
      if (auth !== `Bearer ${expectedToken}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'failed', retcode: 1403, message: 'unauthorized' }));
        return;
      }
    }
    let raw = '';
    for await (const c of req) raw += c;
    const params = raw ? JSON.parse(raw) : {};
    const action = new URL(req.url, 'http://127.0.0.1').pathname.replace(/^\/+/, '');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(handleMockAction({ action, params })));
  });

  server.on('upgrade', (req, socket) => {
    if (expectedToken) {
      const auth = String(req.headers.authorization || '');
      const qTok = new URL(req.url, 'http://127.0.0.1').searchParams.get('access_token') || '';
      if (auth !== `Bearer ${expectedToken}` && qTok !== expectedToken) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
    }
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    clients.add(socket);
    socket.on('close', () => clients.delete(socket));
    attachFrameReader(socket, true, (msg) => {
      const reqObj = JSON.parse(msg);
      const replyObj = handleMockAction(reqObj);
      socket.write(encodeFrame(JSON.stringify(replyObj), false));
    });
  });

  return {
    server,
    broadcastEvent(ev) {
      const frame = encodeFrame(JSON.stringify(ev), false);
      for (const s of clients) s.write(frame);
    },
    async listen() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      return server.address().port;
    },
    async close() {
      for (const s of clients) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function dialReverseMockBot({ port, wsPath = '/onebot/v11/ws', token = '', selfId = '20001' }) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const headers = {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': key,
      'X-Self-ID': selfId,
      'X-Client-Role': 'Universal',
    };
    if (token) headers.Authorization = `Bearer ${token}`;

    const req = http.request({ host: '127.0.0.1', port, path: wsPath, headers });
    req.on('response', (res) => {
      reject(new Error(`Unexpected HTTP ${res.statusCode}`));
    });
    req.on('upgrade', (_res, socket, head) => {
      if (head?.length) socket.unshift(head);
      attachFrameReader(socket, false, (msg) => {
        const reqObj = JSON.parse(msg);
        const replyObj = handleMockAction(reqObj);
        socket.write(encodeFrame(JSON.stringify(replyObj), true));
      });
      resolve({
        socket,
        sendEvent(ev) {
          socket.write(encodeFrame(JSON.stringify(ev), true));
        },
        close() {
          socket.destroy();
        },
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS: ${name}`);
}

console.log('Running OneBot v11 protocol & bridge E2E tests...');

await test('segment builders, OpenQQ & SnowLuma presets, and local config file importer', async () => {
  const presetIds = ONEBOT_PRESETS.map((p) => p.id);
  assert.ok(presetIds.includes('openqq-reverse'), 'missing openqq-reverse preset');
  assert.ok(presetIds.includes('openqq-forward'), 'missing openqq-forward preset');
  assert.ok(presetIds.includes('snowluma-forward'), 'missing snowluma-forward preset');
  assert.deepEqual(text('喵'), [{ type: 'text', data: { text: '喵' } }]);
  assert.deepEqual(at(10001), [{ type: 'at', data: { qq: '10001' } }]);
  assert.deepEqual(reply(88), [{ type: 'reply', data: { id: '88' } }]);
  const normalImgSeg = image('https://example.com/a.png');
  assert.equal(normalImgSeg[0].type, 'image');
  assert.equal(normalImgSeg[0].data.sub_type, undefined);
  assert.deepEqual(sticker('base64://abc'), [{
    type: 'image',
    data: { file: 'base64://abc', sub_type: 1, subType: 1, summary: '[动画表情]' },
  }]);

  const norm = normalizeOneBotConfig({ mode: 'ws-reverse', reversePath: 'onebot/v11/ws/' });
  assert.equal(norm.mode, 'ws-reverse');
  assert.equal(norm.reversePath, '/onebot/v11/ws');

  // Verify OpenQQ config/openqq.json & SnowLuma config/onebot_*.json read-only importer
  const tmpCfgRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'onebot-import-test-'));
  try {
    const oqqDir = path.join(tmpCfgRoot, 'mock-openqq');
    fs.mkdirSync(path.join(oqqDir, 'config'), { recursive: true });
    fs.writeFileSync(
      path.join(oqqDir, 'config', 'openqq.json'),
      JSON.stringify({
        version: 1,
        qqRoot: 'C:\\Program Files\\Tencent\\QQNT',
        webPort: 17860,
        accessToken: 'openqq-test-token-123456',
        ws: { enabled: true, host: '127.0.0.1', port: 3001 },
        reverseWs: [],
        http: { enabled: true, host: '127.0.0.1', port: 5700 },
        httpPost: [],
      }),
      'utf8'
    );
    const oqqDetected = inspectLocalOneBotConfigFile(oqqDir);
    assert.equal(oqqDetected.ok, true);
    assert.equal(oqqDetected.framework, 'OpenQQ');
    assert.equal(oqqDetected.mode, 'hybrid');
    assert.equal(oqqDetected.wsUrl, 'ws://127.0.0.1:3001');
    assert.equal(oqqDetected.httpUrl, 'http://127.0.0.1:5700');
    assert.equal(oqqDetected.accessToken, 'openqq-test-token-123456');

    const slDir = path.join(tmpCfgRoot, 'mock-sl');
    fs.mkdirSync(path.join(slDir, 'config'), { recursive: true });
    fs.writeFileSync(
      path.join(slDir, 'config', 'onebot_10001.json'),
      JSON.stringify({ ws_port: 3001, http_port: 3000, access_token: 'sl-test-token-987' }),
      'utf8'
    );
    const slDetected = inspectLocalOneBotConfigFile(slDir);
    assert.equal(slDetected.ok, true);
    assert.equal(slDetected.preset, 'snowluma-forward');
    assert.equal(slDetected.mode, 'hybrid');
    assert.equal(slDetected.httpUrl, 'http://127.0.0.1:3000');
    assert.equal(slDetected.accessToken, 'sl-test-token-987');

    // SnowLuma v2 / NapCat v4 `networks.{wsServers, httpServers}` with distinct WS & HTTP tokens
    const slV2Dir = path.join(tmpCfgRoot, 'SnowLuma-v2.4.0-mock');
    fs.mkdirSync(path.join(slV2Dir, 'config'), { recursive: true });
    fs.writeFileSync(
      path.join(slV2Dir, 'config', 'onebot_20002.json'),
      JSON.stringify({
        mode: 'snapshot',
        networks: {
          httpServers: [{ name: 'http-default', host: '127.0.0.1', port: 3000, path: '/', accessToken: 'sl-http-distinct-tok-aaa' }],
          wsServers: [{ name: 'ws-default', host: '127.0.0.1', port: 3001, path: '/', accessToken: 'sl-ws-distinct-tok-bbb' }],
        },
      }),
      'utf8'
    );
    const slV2Detected = inspectLocalOneBotConfigFile(slV2Dir);
    assert.equal(slV2Detected.ok, true);
    assert.equal(slV2Detected.framework, 'SnowLuma');
    assert.equal(slV2Detected.preset, 'snowluma-forward');
    assert.equal(slV2Detected.mode, 'hybrid');
    assert.equal(slV2Detected.wsUrl, 'ws://127.0.0.1:3001');
    assert.equal(slV2Detected.httpUrl, 'http://127.0.0.1:3000');
    assert.equal(slV2Detected.accessToken, 'sl-ws-distinct-tok-bbb');
    assert.equal(slV2Detected.httpAccessToken, 'sl-http-distinct-tok-aaa');

    // NapCatQQ v4 `network.{websocketServers, websocketClients, httpServers}` (`onebot11_<QQ>.json`)
    const napcatDir = path.join(tmpCfgRoot, 'NapCat.Shell-mock');
    fs.mkdirSync(path.join(napcatDir, 'config'), { recursive: true });
    fs.writeFileSync(
      path.join(napcatDir, 'config', 'onebot11_30003.json'),
      JSON.stringify({
        network: {
          httpServers: [{ name: 'http-srv', enable: true, host: '0.0.0.0', port: 3000, token: 'nc-http-tok' }],
          websocketServers: [{ name: 'ws-srv', enable: true, host: '', port: 3001, token: 'nc-ws-tok' }],
          websocketClients: [{ name: 'ws-cli', enable: true, url: 'ws://127.0.0.1:3120/qqbot', token: 'nc-rev-tok' }],
        },
      }),
      'utf8'
    );
    const ncFwd = inspectLocalOneBotConfigFile(napcatDir, { preferredPreset: 'napcat-forward' });
    assert.equal(ncFwd.framework, 'NapCatQQ');
    assert.equal(ncFwd.preset, 'napcat-forward');
    assert.equal(ncFwd.mode, 'hybrid');
    assert.equal(ncFwd.accessToken, 'nc-ws-tok');
    assert.equal(ncFwd.httpAccessToken, 'nc-http-tok');

    const ncRev = inspectLocalOneBotConfigFile(napcatDir, { preferredPreset: 'napcat-reverse' });
    assert.equal(ncRev.framework, 'NapCatQQ');
    assert.equal(ncRev.preset, 'napcat-reverse');
    assert.equal(ncRev.mode, 'ws-reverse');
    assert.equal(ncRev.reversePath, '/qqbot');
    assert.equal(ncRev.accessToken, 'nc-rev-tok');

    // Empty NapCat `onebot11_<QQ>.json` (no network endpoints configured yet) must not misclassify as SnowLuma
    const emptyNapcatDir = path.join(tmpCfgRoot, 'NapCat-empty-mock');
    fs.mkdirSync(path.join(emptyNapcatDir, 'napcat', 'config'), { recursive: true });
    fs.writeFileSync(
      path.join(emptyNapcatDir, 'napcat', 'config', 'onebot11_469508057.json'),
      JSON.stringify({ network: { httpServers: [], websocketServers: [], websocketClients: [] } }),
      'utf8'
    );
    const ncEmpty = await discoverLocalOneBotConfig(emptyNapcatDir, { preferredPreset: 'napcat-reverse' });
    assert.equal(ncEmpty.ok, false);
    assert.equal(ncEmpty.framework, 'NapCatQQ');
    assert.match(ncEmpty.error, /尚未启用任何 OneBot 网络服务/);

    // LLOneBot / LuckyLilliaBot `ob11` (`config_<QQ>.json`)
    const llDir = path.join(tmpCfgRoot, 'LLOneBot-mock');
    fs.mkdirSync(path.join(llDir, 'data'), { recursive: true });
    fs.writeFileSync(
      path.join(llDir, 'data', 'config_40004.json'),
      JSON.stringify({
        ob11: {
          enableWs: true,
          wsPort: 3011,
          enableHttp: true,
          httpPort: 3010,
          enableWsReverse: true,
          reverseWs: { enable: true, urls: ['ws://127.0.0.1:3120/onebot/ws'] },
          token: 'll-token-xyz',
        },
      }),
      'utf8'
    );
    const llFwd = inspectLocalOneBotConfigFile(llDir, { preferredPreset: 'llonebot-forward' });
    assert.equal(llFwd.framework, 'LLOneBot');
    assert.equal(llFwd.preset, 'llonebot-forward');
    assert.equal(llFwd.mode, 'hybrid');
    assert.equal(llFwd.wsUrl, 'ws://127.0.0.1:3011');
    assert.equal(llFwd.httpUrl, 'http://127.0.0.1:3010');
    assert.equal(llFwd.accessToken, 'll-token-xyz');

    const llRev = inspectLocalOneBotConfigFile(llDir, { preferredPreset: 'llonebot-reverse' });
    assert.equal(llRev.mode, 'ws-reverse');
    assert.equal(llRev.reversePath, '/onebot/ws');

    // Lagrange.OneBot `appsettings.json` with ForwardWebSocket + Http + ReverseWebSocket
    const lagDir = path.join(tmpCfgRoot, 'Lagrange-mock');
    fs.mkdirSync(lagDir, { recursive: true });
    fs.writeFileSync(
      path.join(lagDir, 'appsettings.json'),
      JSON.stringify({
        Implementations: [
          { Type: 'ForwardWebSocket', Host: '127.0.0.1', Port: 8081, Suffix: '/onebot/v11/ws', AccessToken: 'lag-ws-tok' },
          { Type: 'Http', Host: '127.0.0.1', Port: 8080, Suffix: '/', AccessToken: 'lag-http-tok' },
          { Type: 'ReverseWebSocket', Host: '127.0.0.1', Port: 3120, Suffix: '/lagrange/ws', AccessToken: 'lag-rev-tok' },
        ],
      }),
      'utf8'
    );
    const lagFwd = inspectLocalOneBotConfigFile(lagDir, { preferredPreset: 'lagrange-forward' });
    assert.equal(lagFwd.framework, 'Lagrange.OneBot');
    assert.equal(lagFwd.mode, 'hybrid');
    assert.equal(lagFwd.wsUrl, 'ws://127.0.0.1:8081/onebot/v11/ws');
    assert.equal(lagFwd.httpUrl, 'http://127.0.0.1:8080');
    assert.equal(lagFwd.accessToken, 'lag-ws-tok');
    assert.equal(lagFwd.httpAccessToken, 'lag-http-tok');

    const lagRev = inspectLocalOneBotConfigFile(lagDir, { preferredPreset: 'lagrange-reverse' });
    assert.equal(lagRev.mode, 'ws-reverse');
    assert.equal(lagRev.reversePath, '/lagrange/ws');
    assert.equal(lagRev.accessToken, 'lag-rev-tok');

    // CQ-code string (`messagePostFormat: "string"`) parser verification
    const cqSegs = parseCqCodeToSegments('你好&#91;猫猫&#93;[CQ:at,qq=10001][CQ:image,file=a&#44;b.jpg,url=https://example.com/1.jpg?a=1&amp;b=2]尾巴');
    assert.deepEqual(cqSegs, [
      { type: 'text', data: { text: '你好[猫猫]' } },
      { type: 'at', data: { qq: '10001' } },
      { type: 'image', data: { file: 'a,b.jpg', url: 'https://example.com/1.jpg?a=1&b=2' } },
      { type: 'text', data: { text: '尾巴' } },
    ]);
  } finally {
    fs.rmSync(tmpCfgRoot, { recursive: true, force: true });
  }
});

await test('Forward WebSocket + Bearer Token + Event middleware + probeOneBotConnection', async () => {
  const mock = createMockForwardServer({ expectedToken: 'tok-forward-99' });
  const port = await mock.listen();
  const bot = new OneBotClient({
    mode: 'ws',
    wsUrl: `ws://127.0.0.1:${port}`,
    accessToken: 'tok-forward-99',
    reconnect: false,
  });

  try {
    // Wrong token probe must fail cleanly
    const badProbe = await probeOneBotConnection({
      mode: 'ws',
      wsUrl: `ws://127.0.0.1:${port}`,
      accessToken: 'wrong-token',
    });
    assert.equal(badProbe.ok, false);

    // Correct token probe must succeed and return login + version
    const okProbe = await probeOneBotConnection({
      mode: 'hybrid',
      wsUrl: `ws://127.0.0.1:${port}`,
      httpUrl: `http://127.0.0.1:${port}`,
      accessToken: 'tok-forward-99',
    });
    assert.equal(okProbe.ok, true);
    assert.equal(okProbe.self.nickname, '测试小猫');
    assert.equal(okProbe.httpReachable, true);

    await bot.connect();
    assert.equal(bot.isConnected, true);

    const login = await bot.getLoginInfo();
    assert.equal(login.user_id, 20001);

    let gotGroupMsg = null;
    bot.onGroupMessage((ev) => { gotGroupMsg = ev; });
    mock.broadcastEvent({
      post_type: 'message',
      message_type: 'group',
      group_id: 30001,
      user_id: 40001,
      raw_message: '你好猫猫',
      message: [{ type: 'text', data: { text: '你好猫猫' } }],
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(gotGroupMsg?.raw_message, '你好猫猫');

    // CQ-code string event (`messagePostFormat: "string"`) must auto-normalize to segment array
    mock.broadcastEvent({
      post_type: 'message',
      message_type: 'group',
      group_id: 30001,
      user_id: 40001,
      self_id: 20001,
      message: '[CQ:at,qq=20001] 出来玩喵',
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(Array.isArray(gotGroupMsg?.message), true);
    assert.equal(gotGroupMsg.message[0].type, 'at');
    assert.equal(gotGroupMsg.message[0].data.qq, '20001');
    assert.equal(gotGroupMsg.raw_message, '[CQ:at,qq=20001] 出来玩喵');

    const sent = await bot.sendGroupMessage(30001, [text('喵呜！')]);
    assert.equal(sent.message_id, 9001);

    const reacted = await bot.setMsgEmojiLike('9001', 76, true);
    assert.equal(reacted.action, 'set_msg_emoji_like');
    assert.equal(reacted.params.message_id, 9001);
    assert.equal(reacted.params.emoji_id, '76');
    assert.equal(reacted.params.set, true);

    const deleted = await bot.deleteMsg('9001');
    assert.equal(deleted.action, 'delete_msg');
    assert.equal(deleted.params.message_id, 9001);
  } finally {
    bot.close();
    await mock.close();
  }
});

await test('Reverse WebSocket upgrade + 401 token rejection + HTTP fallback + live reconfigure', async () => {
  const mockHttp = createMockForwardServer({ expectedToken: 'tok-hybrid-77' });
  const httpPort = await mockHttp.listen();

  const bot = new OneBotClient({
    mode: 'ws-reverse',
    reversePath: '/onebot/v11/ws',
    accessToken: 'rev-secret-123',
    reconnect: false,
  });
  bot.on('error', () => {});

  const hostServer = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  hostServer.on('upgrade', (req, socket, head) => {
    if (!bot.handleUpgrade(req, socket, head)) socket.destroy();
  });
  await new Promise((r) => hostServer.listen(0, '127.0.0.1', r));
  const revPort = hostServer.address().port;

  let peer = null;
  try {
    // Unauthorized reverse WS client must get HTTP 401
    await assert.rejects(
      () => dialReverseMockBot({ port: revPort, token: 'bad-token' }),
      /401/
    );
    assert.equal(bot.isConnected, false);

    // Authorized reverse WS client connects and serves actions + events
    peer = await dialReverseMockBot({ port: revPort, token: 'rev-secret-123' });
    assert.equal(bot.isConnected, true);

    const groups = await bot.call('get_group_list', {});
    assert.equal(groups.length, 2);
    assert.equal(groups[0].group_name, '反重力吸猫群');

    let receivedNotice = null;
    bot.onNotice('notify', (ev) => { receivedNotice = ev; });
    peer.sendEvent({ post_type: 'notice', notice_type: 'notify', sub_type: 'poke', target_id: 20001 });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(receivedNotice?.sub_type, 'poke');

    // Verify reconfigure aborts pending requests on old connection & clears stuck _connectPromise immediately
    bot._connectPromise = new Promise(() => {});
    let pendingRejected = false;
    const staleReq = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout')), 10_000);
      bot._pending.set('__stale_reconfigure_echo__', { resolve, reject, timer });
    }).catch((err) => {
      pendingRejected = /已中止|reconfigure|切换/i.test(String(err?.message || ''));
    });

    // Hot reconfigure from ws-reverse -> hybrid (with WS offline, verifying HTTP fallback!)
    await bot.reconfigure({
      mode: 'hybrid',
      wsUrl: 'ws://127.0.0.1:1',
      httpUrl: `http://127.0.0.1:${httpPort}`,
      accessToken: 'tok-hybrid-77',
    });
    await staleReq;
    assert.equal(pendingRejected, true, 'reconfigure must immediately reject stale pending requests');
    const viaHttp = await bot.getLoginInfo();
    assert.equal(viaHttp.nickname, '测试小猫');
  } finally {
    peer?.close();
    bot.close();
    await new Promise((r) => hostServer.close(r));
    await mockHttp.close();
  }
});

await test('Bridge E2E boot: isolated QQ_CAT_DATA_DIR + Reverse WS + Console Onboarding APIs + Sidecar UI', async () => {
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-cat-bridge-e2e-'));
  const bridgePort = await getFreePort();
  const sidecarPort = await getFreePort();
  const consoleToken = 'test-console-token-abcdef1234567890';

  fs.writeFileSync(
    path.join(tmpDataDir, 'config.json'),
    JSON.stringify({
      consolePort: bridgePort,
      consoleToken,
      ownerQQ: '',
      allow: { groups: [], private: [], allowAllWhenEmpty: false },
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
        accessToken: 'e2e-ob-tok',
      },
    }, null, 2),
    'utf8'
  );

  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'bridge.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      QQ_CAT_DATA_DIR: tmpDataDir,
      QQ_CAT_SIDECAR_PORT: String(sidecarPort),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let logs = '';
  child.stdout.on('data', (d) => { logs += d.toString('utf8'); });
  child.stderr.on('data', (d) => { logs += d.toString('utf8'); });

  let peer = null;
  try {
    // Poll until bridge HTTP server is ready
    let ready = false;
    for (let i = 0; i < 40; i += 1) {
      try {
        const res = await fetch(`http://127.0.0.1:${bridgePort}/api/status`, {
          headers: { 'x-console-token': consoleToken },
          signal: AbortSignal.timeout(1000),
        });
        if (res.ok) {
          ready = true;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(ready, `Bridge failed to boot in time. Logs:\n${logs}`);

    // 1. Unauthenticated request to main port must return 401
    const unauth = await fetch(`http://127.0.0.1:${bridgePort}/api/status`);
    assert.equal(unauth.status, 401);

    // 2. Sidecar port serves console HTML without X-Frame-Options: DENY, NEVER leaks consoleToken, blocks unauthenticated API, bad Host & bad Origin
    const sidecarHtmlRes = await fetch(`http://127.0.0.1:${sidecarPort}/`);
    assert.equal(sidecarHtmlRes.status, 200);
    assert.equal(sidecarHtmlRes.headers.get('x-frame-options'), null);
    assert.ok(String(sidecarHtmlRes.headers.get('content-security-policy') || '').includes('frame-ancestors'));
    const sidecarHtml = await sidecarHtmlRes.text();
    assert.ok(sidecarHtml.includes('window.__CAT_SIDECAR__'));
    assert.ok(!sidecarHtml.includes(consoleToken), 'Sidecar GET / must NEVER embed consoleToken in HTML');
    assert.ok(!sidecarHtml.includes('localStorage.setItem'), 'Sidecar GET / must NEVER write consoleToken to localStorage');
    assert.ok(sidecarHtml.includes('机器人接入'));

    // Unauthenticated API on Sidecar port must fail 401 even when QQ_CAT_SIDECAR_TOKEN is unset
    const sidecarUnauthApi = await fetch(`http://127.0.0.1:${sidecarPort}/api/status`);
    assert.equal(sidecarUnauthApi.status, 401, 'Sidecar /api/status without token must return 401');

    // Cross-origin request from arbitrary website must fail 403 without CORS reflection
    const sidecarBadOrigin = await fetch(`http://127.0.0.1:${sidecarPort}/`, {
      headers: { Origin: 'https://evil-attacker.example' },
    });
    assert.equal(sidecarBadOrigin.status, 403, 'Sidecar must reject arbitrary Origin with 403');
    assert.equal(sidecarBadOrigin.headers.get('access-control-allow-origin'), null);
    assert.equal(sidecarBadOrigin.headers.get('access-control-allow-private-network'), null);

    // Forged Host header (DNS Rebinding) on Sidecar port must fail 403
    const rebindStatus = await new Promise((resolve, reject) => {
      const r = http.request({
        host: '127.0.0.1',
        port: sidecarPort,
        path: '/',
        method: 'GET',
        headers: { Host: `evil-rebind.example:${sidecarPort}` },
      }, (resp) => { resp.resume(); resolve(resp.statusCode); });
      r.on('error', reject);
      r.end();
    });
    assert.equal(rebindStatus, 403, 'Sidecar must reject non-loopback Host header (DNS Rebinding protection)');

    // 3. Connect mock NapCat reverse WS client into bridgePort
    peer = await dialReverseMockBot({ port: bridgePort, token: 'e2e-ob-tok' });
    await new Promise((r) => setTimeout(r, 150));

    // 4. Verify /api/onebot/config, /api/onebot/test, /api/onebot/contacts, /api/onebot/proxy
    const obCfgRes = await fetch(`http://127.0.0.1:${bridgePort}/api/onebot/config`, {
      headers: { 'x-console-token': consoleToken },
    });
    const obCfg = await obCfgRes.json();
    assert.equal(obCfg.ok, true);
    assert.equal(obCfg.health.connected, true);
    assert.equal(obCfg.reverseWsUrl, `ws://127.0.0.1:${bridgePort}/onebot/v11/ws`);
    assert.ok(Array.isArray(obCfg.presets) && obCfg.presets.length >= 5);

    const contactsRes = await fetch(`http://127.0.0.1:${bridgePort}/api/onebot/contacts`, {
      headers: { 'x-console-token': consoleToken },
    });
    const contacts = await contactsRes.json();
    assert.equal(contacts.ok, true);
    assert.equal(contacts.groups.length, 2);
    assert.equal(contacts.friends[0].nickname, '铲屎官');

    const proxyRes = await fetch(`http://127.0.0.1:${bridgePort}/api/onebot/proxy`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-console-token': consoleToken,
      },
      body: JSON.stringify({ action: 'get_login_info', params: {} }),
    });
    const proxyJson = await proxyRes.json();
    assert.equal(proxyJson.ok, true);
    assert.equal(proxyJson.data.nickname, '测试小猫');

    // Verify fresh user installation exposes the lightweight core built-in hakimi (64) stickers out-of-the-box, plus official pack store catalog!
    const stickersRes = await fetch(`http://127.0.0.1:${bridgePort}/api/stickers`, {
      headers: { 'x-console-token': consoleToken },
    });
    const stickersJson = await stickersRes.json();
    assert.equal(stickersJson.ok, true);
    assert.equal(stickersJson.total, 64, `Expected 64 core built-in hakimi stickers out of the box, got ${stickersJson.total}`);
    const topIds = stickersJson.stickers.slice(0, 6).map((s) => s.id);
    assert.ok(topIds.every((id) => id.startsWith('local:hakimi/')), 'Core built-in stickers must come from local:hakimi/');

    const queryWave = await (await fetch(`http://127.0.0.1:${bridgePort}/api/stickers?query=${encodeURIComponent('元气招手')}`, {
      headers: { 'x-console-token': consoleToken },
    })).json();
    assert.ok(queryWave.matched >= 1, 'Built-in hakimi pack-meta search must match 元气招手');

    const storeRes = await (await fetch(`http://127.0.0.1:${bridgePort}/api/stickers/official-packs`, {
      headers: { 'x-console-token': consoleToken },
    })).json();
    assert.equal(storeRes.ok, true);
    assert.ok(storeRes.packs.some((p) => p.id === 'gemini-neko' && p.count === 54));
    assert.ok(storeRes.packs.some((p) => p.id === 'gemini-flash' && p.count === 88));

    // 5. Verify Sidecar Webview POST (with custom Origin like vscode-webview://) for role switch, role edit & sim-prompt
    const simPromptRes = await fetch(`http://127.0.0.1:${sidecarPort}/api/preset/sim-prompt?preset=qq-chat-v2`, {
      headers: { 'x-console-token': consoleToken },
    });
    const simPromptJson = await simPromptRes.json();
    assert.equal(simPromptJson.ok, true);
    assert.ok(simPromptJson.content.length > 100);

    const roleSwitchRes = await fetch(`http://127.0.0.1:${sidecarPort}/api/role`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-console-token': consoleToken,
        Origin: 'vscode-webview://antigravity-sidecar-panel',
      },
      body: JSON.stringify({ role: '傲娇助手' }),
    });
    const roleSwitchJson = await roleSwitchRes.json();
    assert.equal(roleSwitchJson.ok, true);
    assert.equal(roleSwitchJson.role, '傲娇助手');

    const roleUpdateRes = await fetch(`http://127.0.0.1:${sidecarPort}/api/roles/update`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-console-token': consoleToken,
        Origin: 'vscode-webview://antigravity-sidecar-panel',
      },
      body: JSON.stringify({ name: '傲娇助手', content: '# 傲娇助手\n- 性格：测试更新成功！' }),
    });
    const roleUpdateJson = await roleUpdateRes.json();
    assert.equal(roleUpdateJson.ok, true);
    assert.ok(fs.readFileSync(path.join(tmpDataDir, 'roles', '傲娇助手.md'), 'utf8').includes('测试更新成功'));

    // 6. Verify /api/socialV2/wait returns valid JSON without ReferenceError
    const waitRes = await fetch(`http://127.0.0.1:${sidecarPort}/api/socialV2/wait`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-console-token': consoleToken },
      body: JSON.stringify({ key: 'group:30001', timeoutMs: 200, minMs: 100 }),
    });
    const waitJson = await waitRes.json();
    assert.equal(waitRes.status, 200);
    assert.equal(waitJson.ok, true);
    assert.equal(typeof waitJson.preSleepWaitMs, 'number');

    // 7. Verify core built-in hakimi (64) stickers + pack-meta.json load out of the box in fresh QQ_CAT_DATA_DIR
    const hakimiListJson = await (await fetch(`http://127.0.0.1:${bridgePort}/api/stickers?query=${encodeURIComponent('哈基米')}&count=100`, {
      headers: { 'x-console-token': consoleToken },
    })).json();
    assert.equal(hakimiListJson.ok, true);
    assert.equal(hakimiListJson.total, 64, 'Total core built-in stickers must equal 64 (hakimi only)');
    assert.equal(hakimiListJson.matched, 64, 'Fresh install must index all 64 hakimi stickers via pack-meta.json');
    assert.ok(hakimiListJson.stickers.some((s) => s.desc.includes('元气招手') && s.usage.includes('打招呼')));

    // 8. Verify /api/system/version works for admin console and strictly rejects agent calls (403)
    const sysVerRes = await fetch(`http://127.0.0.1:${bridgePort}/api/system/version`, {
      headers: { 'x-console-token': consoleToken },
    });
    const sysVerJson = await sysVerRes.json();
    assert.equal(sysVerRes.status, 200);
    assert.equal(sysVerJson.ok, true);
    assert.ok(sysVerJson.local?.version);

    const sysAgentBlocked = await fetch(`http://127.0.0.1:${bridgePort}/api/system/update-apply`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-console-token': consoleToken,
        'x-agent-call': '1',
      },
      body: JSON.stringify({}),
    });
    assert.equal(sysAgentBlocked.status, 403, 'Agent calls must be strictly blocked from /api/system/*');

    // 9. Verify loadConfig() preserves agy.backendMode & agy.contextGuard across bridge boot
    const cgRes = await fetch(`http://127.0.0.1:${bridgePort}/api/context-guard`, {
      headers: { 'x-console-token': consoleToken },
    });
    const cgJson = await cgRes.json();
    assert.equal(cgRes.status, 200);
    assert.equal(cgJson.ok, true);
    assert.equal(cgJson.contextGuard?.enabled, false, 'loadConfig must preserve agy.contextGuard.enabled=false');
    assert.equal(cgJson.contextGuard?.maxTurnsPerConv, 9, 'loadConfig must preserve agy.contextGuard.maxTurnsPerConv');

    // 10. Security: POST /api/agy/config must reject non-official / arbitrary binaryPath executables (prevent Token->RCE)
    for (const evilBin of ['C:\\Windows\\System32\\cmd.exe', '/bin/sh', '\\\\evil-server\\share\\agy.exe', 'calc.exe']) {
      const evilRes = await fetch(`http://127.0.0.1:${bridgePort}/api/agy/config`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-console-token': consoleToken,
        },
        body: JSON.stringify({ backendMode: 'agy-cli', binaryPath: evilBin }),
      });
      assert.equal(evilRes.status, 400, `POST /api/agy/config must block arbitrary binaryPath: ${evilBin}`);
    }

    // 11. Security: standalone Sidecar proxy shell (sidecars/cat_studio/main.mjs) Host / Origin / Token isolation
    assert.equal(isAllowedSidecarHost('127.0.0.1:4100', 4100), true);
    assert.equal(isAllowedSidecarHost('evil-rebind.com:4100', 4100), false);
    assert.equal(isAllowedSidecarOrigin('plugin://agy-hakimipara--cat_studio-4100', 4100, bridgePort), true);
    assert.equal(isAllowedSidecarOrigin('https://evil.example', 4100, bridgePort), false);
    assert.equal(isAllowedSidecarOrigin('null', 4100, bridgePort), false);

    const proxyHandler = createSidecarRequestHandler({
      sidecarPort: 0,
      sidecarToken: '',
      codeRoot: ROOT,
      readBridgePortFn: () => bridgePort,
      readConsoleTokenFn: () => consoleToken,
      ensureBackendAliveFn: async () => bridgePort,
    });
    const proxySrv = http.createServer(proxyHandler);
    await new Promise((res) => proxySrv.listen(0, '127.0.0.1', res));
    try {
      const pPort = proxySrv.address().port;
      const htmlRes = await fetch(`http://127.0.0.1:${pPort}/`);
      assert.equal(htmlRes.status, 200);
      const htmlBody = await htmlRes.text();
      assert.ok(!htmlBody.includes(consoleToken), 'cat_studio GET / must NEVER leak consoleToken in HTML');
      assert.ok(!htmlBody.includes(proxyHandler.effectiveSidecarToken), 'cat_studio GET / must NEVER leak sidecarToken in HTML');

      const unauthApi = await fetch(`http://127.0.0.1:${pPort}/api/status`);
      assert.equal(unauthApi.status, 401, 'cat_studio proxy must reject unauthenticated /api/status with 401');

      const evilCors = await fetch(`http://127.0.0.1:${pPort}/api/status`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example' },
      });
      assert.equal(evilCors.status, 403, 'cat_studio proxy must block evil Origin OPTIONS with 403');
      assert.equal(evilCors.headers.get('access-control-allow-origin'), null);

      const authApi = await fetch(`http://127.0.0.1:${pPort}/api/status`, {
        headers: { 'x-sidecar-token': proxyHandler.effectiveSidecarToken },
      });
      assert.equal(authApi.status, 200, 'cat_studio proxy must allow valid X-Sidecar-Token');
    } finally {
      proxySrv.close();
    }
  } finally {
    peer?.close();
    child.kill();
    await new Promise((resolve) => {
      child.once('exit', resolve);
      setTimeout(resolve, 2000);
    });
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
});

await test('MCP Global/Aux-Pane App single-file HTML bundle & stateless Sidecar proxy shell', async () => {
  const mcpHtml = buildMcpConsoleHtml();
  assert.ok(mcpHtml.includes('window.__CAT_MCP_APP__ = true'), 'MCP HTML must enable __CAT_MCP_APP__');
  assert.ok(mcpHtml.includes('globalThis.__MCP_EXT_APPS__='), 'MCP HTML must inline @modelcontextprotocol/ext-apps');
  assert.ok(mcpHtml.includes('window.__catMcpApiCall'), 'MCP HTML must expose __catMcpApiCall');
  assert.ok(mcpHtml.length < 4 * 1024 * 1024, 'MCP HTML must stay well under 10 MiB limit');

  // Verify every inline <script> inside the assembled MCP App HTML parses cleanly
  const scriptRe = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  let scriptCount = 0;
  while ((m = scriptRe.exec(mcpHtml)) !== null) {
    new vm.Script(m[1], { filename: `mcp-console-app.html#${++scriptCount}` });
  }
  assert.ok(scriptCount >= 4, 'MCP App HTML must contain ext-apps IIFE + adapter + console scripts');
  assert.ok(mcpHtml.includes('ms-lg-thumb') && mcpHtml.includes('syncLiquidEffortThumb'), 'MCP App HTML must bundle Apple Liquid Glass effort slider');
  assert.ok(mcpHtml.includes('linkRes.isError') && mcpHtml.includes('clientHandlesOpen: false'), 'MCP App browser launcher must prioritize server-side passwordless open and check openLink isError');
  assert.ok(mcpHtml.includes('window.__catMcpOpenExternalUrl') && mcpHtml.includes('qq_cat_open_external_url') && mcpHtml.includes("closest('a[href]')"), 'MCP App HTML must intercept external HTTPS links and fall back to server tool');

  // validateExternalHttpUrl allowlist & security checks
  const validGh = validateExternalHttpUrl('https://github.com/LeisureLake/agy-hakimipara/issues');
  assert.equal(validGh.ok, true);
  assert.equal(validGh.url, 'https://github.com/LeisureLake/agy-hakimipara/issues');
  for (const badUrl of [
    '',
    'javascript:alert(1)',
    'file:///C:/Windows/win.ini',
    'http://127.0.0.1:8787/',
    'https://localhost:3120/',
    'https://127.0.0.1/',
    'https://[::1]/',
    'https://github.com/LeisureLake/agy-hakimipara/issues\necho pwned',
  ]) {
    assert.equal(validateExternalHttpUrl(badUrl).ok, false, `Must reject invalid/unsafe external URL: ${JSON.stringify(badUrl)}`);
  }

  const mcpSrv = createConsoleMcpServer();
  assert.ok(mcpSrv._registeredResources[CONSOLE_APP_URI], 'Must register ui://qq-cat/console.html resource');
  assert.ok(mcpSrv._registeredTools.open_qq_cat_console, 'Must register open_qq_cat_console entrypoint tool');
  assert.ok(mcpSrv._registeredTools.qq_cat_api_proxy, 'Must register app-only qq_cat_api_proxy tool');
  const extTool = mcpSrv._registeredTools.qq_cat_open_external_url;
  assert.ok(extTool, 'Must register app-only qq_cat_open_external_url tool');
  assert.deepEqual(extTool._meta?.ui?.visibility, ['app']);
  const badResJs = await extTool.handler({ url: 'javascript:alert(1)' });
  assert.equal(badResJs?.structuredContent?.ok, false);
  const badResLocal = await extTool.handler({ url: 'http://127.0.0.1:8787/' });
  assert.equal(badResLocal?.structuredContent?.ok, false);
});

await test('Self-updater offline checkPluginUpdate & performOnlineUpdate staging sync', async () => {
  assert.equal(resolveRepoSlug(ROOT), 'LeisureLake/agy-hakimipara');

  const tmpUpd = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-cat-updater-test-'));
  try {
    const installedDir = path.join(tmpUpd, 'installed-plugin');
    const upstreamDir = path.join(tmpUpd, 'mock-upstream');
    fs.mkdirSync(installedDir, { recursive: true });
    fs.mkdirSync(upstreamDir, { recursive: true });

    // Seed old installed version
    fs.writeFileSync(path.join(installedDir, 'package.json'), JSON.stringify({ name: 'agy-hakimipara', version: '1.0.0', dependencies: { zod: '^4.6.7' } }), 'utf8');
    fs.mkdirSync(path.join(installedDir, 'node_modules', '@modelcontextprotocol', 'sdk'), { recursive: true });
    fs.writeFileSync(
      path.join(installedDir, INSTALL_META_FILE),
      JSON.stringify({ version: '1.0.0', commitSha: '1111111111111111111111111111111111111111', repo: 'LeisureLake/agy-hakimipara' }),
      'utf8',
    );

    // Mock GitHub API fetch
    const pkgUrls = [];
    const mockFetch = async (url) => {
      const u = String(url);
      if (u.includes('/commits/')) {
        return {
          ok: true,
          json: async () => ({
            sha: '2222222222222222222222222222222222222222',
            commit: { message: 'feat: shiny online update', committer: { date: '2026-12-02T00:00:00Z' } },
          }),
        };
      }
      pkgUrls.push(u);
      return {
        ok: true,
        json: async () => ({ version: '1.1.0' }),
      };
    };

    const chk = await checkPluginUpdate({ codeRoot: installedDir, fetchImpl: mockFetch });
    assert.equal(chk.hasUpdate, true);
    assert.equal(chk.local.shortSha, '1111111');
    assert.equal(chk.remote.shortSha, '2222222');
    assert.equal(chk.remote.version, '1.1.0');
    assert.ok(pkgUrls.some((u) => u.includes('/2222222222222222222222222222222222222222/package.json')), 'Must fetch package.json by immutable commitSha to bypass CDN branch cache');

    // Verify sameSha aligns version even if remote CDN returns stale version
    const staleSameShaFetch = async (url) => {
      const u = String(url);
      if (u.includes('/commits/')) {
        return {
          ok: true,
          json: async () => ({
            sha: '1111111111111111111111111111111111111111',
            commit: { message: 'same commit', committer: { date: '2026-12-02T00:00:00Z' } },
          }),
        };
      }
      return { ok: true, json: async () => ({ version: '0.9.0' }) };
    };
    const sameChk = await checkPluginUpdate({ codeRoot: installedDir, fetchImpl: staleSameShaFetch });
    assert.equal(sameChk.hasUpdate, false);
    assert.equal(sameChk.aheadOfRemote, false);
    assert.equal(sameChk.remote.version, '1.0.0');

    // Prepare mock upstream source with required core files and same dependencies (reuses node_modules)
    fs.writeFileSync(path.join(upstreamDir, 'package.json'), JSON.stringify({ name: 'agy-hakimipara', version: '1.1.0', dependencies: { zod: '^4.6.7' } }), 'utf8');
    for (const rel of [
      ['src', 'bridge.js'],
      ['src', 'self-updater.js'],
      ['src', 'codex-imagegen.js'],
      ['src', 'mcp-onebot-safe.js'],
      ['src', 'mcp-console-app.js'],
      ['desktop', 'main.mjs'],
      ['sidecars', 'cat_studio', 'main.mjs'],
      ['sidecars', 'pet', 'main.mjs'],
      ['public', 'console.html'],
    ]) {
      const f = path.join(upstreamDir, ...rel);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, '// updated content v1.1.0\n', 'utf8');
    }

    const upd = await performOnlineUpdate({
      codeRoot: installedDir,
      targetPluginDir: installedDir,
      sourceTarballDir: upstreamDir,
    });
    assert.equal(upd.ok, true);
    assert.equal(upd.updated, true);
    assert.equal(upd.depsReinstalled, false);
    assert.equal(upd.current.version, '1.1.0');
    assert.equal(getLocalVersionInfo(installedDir).shortSha, 'fffffff');
  } finally {
    fs.rmSync(tmpUpd, { recursive: true, force: true });
  }
});

await test('OneBotClient.resetConnection clears old transport, tokens, identity and pending calls, then allows reconfigure', async () => {
  const mock = createMockForwardServer({ expectedToken: 'new-ws-token' });
  const port1 = await mock.listen();

  const bot = new OneBotClient({
    preset: 'snowluma-forward',
    mode: 'hybrid',
    wsUrl: `ws://127.0.0.1:${port1}`,
    httpUrl: `http://127.0.0.1:${port1}`,
    accessToken: 'new-ws-token',
    httpAccessToken: 'old-http-token',
    tokenInQuery: true,
    reconnect: false,
  });

  try {
    await bot.connect();
    bot.selfInfo = { user_id: 111111, nickname: 'OldBot' };
    bot.peerImplementation = { app_name: 'SnowLuma', app_version: '0.9.0' };
    bot.lastError = 'stale warning';

    let rejectedErr = null;
    const pendingPromise = new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout')), 10_000);
      bot._pending.set('reset-test-echo', {
        resolve: () => {},
        reject: (e) => { rejectedErr = e; reject(e); },
        timer,
      });
    }).catch(() => {});

    const res = bot.resetConnection({ silenceWarnMs: 90_000 });
    await pendingPromise;

    assert.equal(res.onebot.preset, 'napcat-reverse');
    assert.equal(res.onebot.mode, 'ws-reverse');
    assert.equal(res.onebot.wsUrl, '');
    assert.equal(res.onebot.httpUrl, '');
    assert.equal(res.onebot.reversePath, '/onebot/v11/ws');
    assert.equal(res.onebot.accessToken, '');
    assert.equal(res.onebot.httpAccessToken, '');
    assert.equal(res.onebot.tokenInQuery, false);

    assert.equal(bot.mode, 'ws-reverse');
    assert.equal(bot.url, '');
    assert.equal(bot.httpUrl, '');
    assert.equal(bot.accessToken, '');
    assert.equal(bot.httpAccessToken, '');
    assert.equal(bot.tokenInQuery, false);
    assert.equal(bot.isConnected, false);
    assert.equal(bot._closedByUser, true);
    assert.equal(bot.selfInfo, null);
    assert.equal(bot.peerImplementation, null);
    assert.equal(bot.lastError, null);
    assert.equal(bot._pending.size, 0);
    assert.match(String(rejectedErr?.message || ''), /清理重置/);

    // Ensure reconfigure after resetConnection clears _closedByUser and connects cleanly
    const summary = await bot.reconfigure({
      preset: 'napcat-forward',
      mode: 'ws',
      wsUrl: `ws://127.0.0.1:${port1}`,
      httpUrl: '',
      accessToken: 'new-ws-token',
    });
    assert.equal(bot._closedByUser, false);
    assert.equal(summary.connected, true);
    assert.equal(bot.mode, 'ws');
  } finally {
    bot.close();
    await mock.close();
  }
});

await test('OneBotClient ws-reverse disconnects old peers on token rotation & close() aborts in-flight forward handshake', async () => {
  // 1) ws-reverse 同模式下更换 accessToken，旧连接必须立即断开且不再投递事件
  const botRev = new OneBotClient({
    mode: 'ws-reverse',
    reversePath: '/onebot/v11/ws',
    accessToken: 'rev-tok-v1',
    reconnect: false,
  });
  botRev.on('error', () => {});
  const hostServer = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  hostServer.on('upgrade', (req, socket, head) => {
    if (!botRev.handleUpgrade(req, socket, head)) socket.destroy();
  });
  await new Promise((r) => hostServer.listen(0, '127.0.0.1', r));
  const revPort = hostServer.address().port;

  let peerOld = null;
  let peerNew = null;
  let delayedSrv = null;
  let botFwd = null;
  const delayedSockets = new Set();
  let peerCloseServer = null;
  const peerCloseSockets = new Set();
  let bHttpSrv = null;
  let botEpoch = null;
  let botStale = null;
  let botRevClose = null;
  let botFwdClose = null;
  let botCloseIso = null;
  try {
    peerOld = await dialReverseMockBot({ port: revPort, token: 'rev-tok-v1' });
    assert.equal(botRev.isConnected, true);

    const events = [];
    botRev.onNotice('notify', (ev) => events.push(ev));

    // 留在 ws-reverse 模式仅轮换 accessToken
    await botRev.reconfigure({
      mode: 'ws-reverse',
      reversePath: '/onebot/v11/ws',
      accessToken: 'rev-tok-v2',
    });
    assert.equal(botRev._reverseClients.size, 0, '旧反向连接必须在令牌轮换后立即移除');
    assert.equal(botRev.isConnected, false);

    // 即使旧 peer 在断开瞬间尝试发事件，也不应被接收
    try { peerOld.sendEvent({ post_type: 'notice', notice_type: 'notify', sub_type: 'stale_poke' }); } catch {}
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(events.some((e) => e?.sub_type === 'stale_poke'), false, '轮换后旧连接事件必须被忽略');

    // 旧令牌重连必须被 401 拒绝；新令牌连接正常生效
    await assert.rejects(() => dialReverseMockBot({ port: revPort, token: 'rev-tok-v1' }), /401/);
    peerNew = await dialReverseMockBot({ port: revPort, token: 'rev-tok-v2' });
    assert.equal(botRev.isConnected, true);
    peerNew.sendEvent({ post_type: 'notice', notice_type: 'notify', sub_type: 'fresh_poke' });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(events.some((e) => e?.sub_type === 'fresh_poke'), true);

    // 2) close() 调用时若正向握手仍在进行，晚到的握手完成后必须丢弃连接且不触发 open
    let serverSocketClosed = false;
    delayedSrv = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
    delayedSrv.on('upgrade', (req, socket) => {
      delayedSockets.add(socket);
      const wsKey = String(req.headers['sec-websocket-key'] || '').trim();
      const accept = crypto.createHash('sha1').update(wsKey + WS_GUID).digest('base64');
      socket.on('error', () => {});
      socket.on('end', () => { try { socket.end(); } catch {} });
      socket.on('close', () => {
        serverSocketClosed = true;
        delayedSockets.delete(socket);
      });
      socket.resume();
      setTimeout(() => {
        if (socket.destroyed) return;
        try {
          socket.write(
            'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
            + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
          );
        } catch {}
      }, 120);
    });
    await new Promise((r) => delayedSrv.listen(0, '127.0.0.1', r));
    const delayedPort = delayedSrv.address().port;

    botFwd = new OneBotClient({
      mode: 'ws',
      wsUrl: `ws://127.0.0.1:${delayedPort}`,
      reconnect: false,
    });
    botFwd.on('error', () => {});
    let openFired = false;
    botFwd.on('open', () => { openFired = true; });

    const connectP = botFwd.connect().catch(() => {});
    await new Promise((r) => setTimeout(r, 20));
    botFwd.close(1000, 'user-closed-during-handshake');
    await connectP;
    await new Promise((r) => setTimeout(r, 180));

    assert.equal(botFwd.isConnected, false, 'close() 之后晚到的握手不得重新建立连接');
    assert.equal(botFwd._forwardConn, null);
    assert.equal(openFired, false, 'close() 之后晚到的握手不得触发 open 事件');
    assert.equal(serverSocketClosed, true, '被丢弃的过期 socket 应被主动关闭');

    // 3) 旧正向连接延迟触发 close 事件时，不得误伤新连接或触发虚假 close/重连
    botStale = new OneBotClient({ mode: 'ws', wsUrl: 'ws://127.0.0.1:1', reconnect: false });
    const fakeSock1 = new (await import('node:events')).EventEmitter();
    fakeSock1.destroy = () => {};
    fakeSock1.end = () => {};
    fakeSock1.write = () => {};
    const fakeConn1 = { on() {}, removeAllListeners() {}, close() {} };
    let closeCount = 0;
    botStale.on('close', () => { closeCount += 1; });
    const fakeEventConn = new (await import('node:events')).EventEmitter();
    fakeEventConn.readyState = 1;
    botStale._forwardConn = fakeEventConn;
    botStale._bindForwardConn(fakeEventConn);
    // 切换为新连接 fakeConn2，随后触发旧连接 close
    const fakeConn2 = new (await import('node:events')).EventEmitter();
    fakeConn2.readyState = 1;
    botStale._forwardConn = fakeConn2;
    let pendingRejected = false;
    const pWait = new Promise((_, rej) => botStale._pending.set('keep', { resolve() {}, reject: () => { pendingRejected = true; rej(); }, timer: setTimeout(() => {}, 5000) })).catch(() => {});
    fakeEventConn.emit('close', { code: 1000 });
    assert.equal(botStale._forwardConn, fakeConn2, '旧连接 close 不得清空当前活跃连接');
    assert.equal(closeCount, 0, '旧连接 close 不得对外触发假断线事件');
    assert.equal(pendingRejected, false, '旧连接 close 不得误杀新连接在途请求');
    botStale._rejectAllPending(new Error('cleanup'));
    await pWait;
    void fakeSock1; void fakeConn1;

    // 4) 正向模式下 handleUpgrade 不得劫持反向或通用 /ws 路径
    assert.equal(botStale.handleUpgrade({ url: '/ws', headers: {} }, {}, Buffer.alloc(0)), false);

    // 5) 反向令牌轮换踢掉最后一个连接时必须发出单次 close 通知；主动 close() 必须立即摘除 message 监听
    let revCloseEvents = 0;
    let revLateMessages = 0;
    botRevClose = new OneBotClient({
      mode: 'ws-reverse',
      reversePath: '/onebot/v11/ws',
      accessToken: 'tok-before',
      reconnect: false,
    });
    botRevClose.on('close', () => { revCloseEvents += 1; });
    botRevClose.on('event', () => { revLateMessages += 1; });
    const mockRevConn = new (await import('node:events')).EventEmitter();
    mockRevConn.readyState = 1;
    mockRevConn.close = () => { mockRevConn.readyState = 3; };
    botRevClose._reverseClients.add({
      conn: mockRevConn,
      role: 'universal',
      selfId: '10001',
      pathname: '/onebot/v11/ws',
      remoteAddress: '127.0.0.1',
      connectedAt: Date.now(),
    });
    mockRevConn.on('message', (d) => botRevClose._handleIncomingRaw(d));
    assert.equal(botRevClose.isConnected, true);
    await botRevClose.reconfigure({ mode: 'ws-reverse', reversePath: '/onebot/v11/ws', accessToken: 'tok-after' });
    assert.equal(botRevClose.isConnected, false);
    assert.equal(revCloseEvents, 1, '轮换令牌踢掉最后一个反向连接后必须触发一次 close 事件');
    mockRevConn.emit('message', JSON.stringify({ post_type: 'message', message_type: 'private', user_id: 1, raw_message: 'late' }));
    assert.equal(revLateMessages, 0, '旧反向连接被踢后发来的消息不得被分发');

    // 6) 正向连接调用 close() 时同样立即摘除 message 监听器并发出单次 close
    let fwdCloseEvents = 0;
    let fwdLateMessages = 0;
    botFwdClose = new OneBotClient({ mode: 'ws', wsUrl: 'ws://127.0.0.1:1', reconnect: false });
    botFwdClose.on('close', () => { fwdCloseEvents += 1; });
    botFwdClose.on('event', () => { fwdLateMessages += 1; });
    const mockFwdConn = new (await import('node:events')).EventEmitter();
    mockFwdConn.readyState = 1;
    mockFwdConn.close = () => { mockFwdConn.readyState = 3; };
    botFwdClose._forwardConn = mockFwdConn;
    botFwdClose._bindForwardConn(mockFwdConn);
    botFwdClose.close(1000, 'manual-stop');
    mockFwdConn.emit('message', JSON.stringify({ post_type: 'message', message_type: 'private', user_id: 2, raw_message: 'late-fwd' }));
    mockFwdConn.emit('close', { code: 1000 });
    assert.equal(fwdLateMessages, 0, '主动 close() 后底层缓冲残留报文不得继续上抛');
    assert.equal(fwdCloseEvents, 1, '主动 close() 只发出一次 close 通知');

    // 7) 账号 A 延迟回执期间 reconfigure 切换到账号 B（带 HTTP），旧发送动作不得通过 B 的 HTTP 地址和凭据重发
    let bHttpHits = 0;
    bHttpSrv = http.createServer((_req, res) => {
      bHttpHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 999 } }));
    });
    await new Promise((r) => bHttpSrv.listen(0, '127.0.0.1', r));
    const bHttpPort = bHttpSrv.address().port;
    botEpoch = new OneBotClient({
      mode: 'ws-reverse',
      reversePath: '/onebot/v11/ws',
      accessToken: 'tok-account-A',
      reconnect: false,
    });
    botEpoch.on('error', () => {});
    const mockConnA = new (await import('node:events')).EventEmitter();
    mockConnA.readyState = 1;
    mockConnA.send = () => {}; // 模拟 A 已发出请求但延迟无回执
    mockConnA.close = () => { mockConnA.readyState = 3; };
    botEpoch._reverseClients.add({
      conn: mockConnA,
      role: 'universal',
      selfId: '1000A',
      pathname: '/onebot/v11/ws',
      remoteAddress: '127.0.0.1',
      connectedAt: Date.now(),
    });
    const inFlightSendP = assert.rejects(
      () => botEpoch.request('send_group_msg', { group_id: 12345, message: [{ type: 'text', data: { text: 'account-A-msg' } }] }),
      /切换|中止/,
    );
    await botEpoch.reconfigure({
      mode: 'hybrid',
      wsUrl: 'ws://127.0.0.1:1',
      httpUrl: `http://127.0.0.1:${bHttpPort}`,
      accessToken: 'tok-account-B',
      httpAccessToken: 'tok-account-B',
    });
    await inFlightSendP;
    assert.equal(bHttpHits, 0, '切换到账号 B 后，账号 B 的 HTTP 接口必须收到 0 次旧动作');
    botEpoch.close();
    await new Promise((r) => bHttpSrv.close(r));

    // 8) Rfc6455Connection 收到对端 Close 帧后紧跟一条数据帧：迟到数据帧不得进入业务层，断线通知恰好一次
    botCloseIso = new OneBotClient({ mode: 'ws', wsUrl: 'ws://127.0.0.1:1', reconnect: false });
    botCloseIso.on('error', () => {});
    let closeIsoCount = 0;
    let closeIsoEvents = 0;
    botCloseIso.on('close', () => { closeIsoCount += 1; });
    botCloseIso.on('event', () => { closeIsoEvents += 1; });
    peerCloseServer = http.createServer();
    peerCloseServer.on('upgrade', (req, socket) => {
      peerCloseSockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => peerCloseSockets.delete(socket));
      socket.resume();
      const key = String(req.headers['sec-websocket-key'] || '');
      const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
        + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
      // 同一 TCP chunk 中连发 Close 帧与迟到 TEXT 帧
      const closeFrame = Buffer.from([0x88, 0x02, 0x03, 0xe8]);
      const msgPayload = Buffer.from(JSON.stringify({ post_type: 'message', message_type: 'private', user_id: 77, raw_message: 'after-close' }), 'utf8');
      const textHeader = Buffer.from([0x81, msgPayload.length]);
      socket.write(Buffer.concat([closeFrame, textHeader, msgPayload]));
      setTimeout(() => { try { socket.destroy(); } catch {} }, 30);
    });
    await new Promise((r) => peerCloseServer.listen(0, '127.0.0.1', r));
    botCloseIso.url = `ws://127.0.0.1:${peerCloseServer.address().port}`;
    await botCloseIso.connect();
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(closeIsoEvents, 0, 'Close 帧之后的迟到数据帧绝不能进入业务事件流');
    assert.equal(closeIsoCount, 1, 'Close 帧与底层 socket 关闭合计只能触发 1 次 close 事件');
  } finally {
    try { peerOld?.close(); } catch {}
    try { peerNew?.close(); } catch {}
    try { botRev.close(); } catch {}
    try { botFwd?.close(); } catch {}
    try { botStale?.close(); } catch {}
    try { botRevClose?.close(); } catch {}
    try { botFwdClose?.close(); } catch {}
    try { botEpoch?.close(); } catch {}
    try { botCloseIso?.close(); } catch {}
    if (bHttpSrv) {
      try { bHttpSrv.closeAllConnections?.(); } catch {}
      await new Promise((r) => bHttpSrv.close(r));
    }
    if (peerCloseServer) {
      for (const s of [...peerCloseSockets]) { try { s.destroy(); } catch {} }
      try { peerCloseServer.closeAllConnections?.(); } catch {}
      await new Promise((r) => peerCloseServer.close(r));
    }
    try { hostServer.closeAllConnections?.(); } catch {}
    await new Promise((r) => hostServer.close(r));
    if (delayedSrv) {
      for (const s of [...delayedSockets]) {
        try { s.destroy(); } catch {}
      }
      try { delayedSrv.closeAllConnections?.(); } catch {}
      await new Promise((r) => delayedSrv.close(r));
    }
  }
});

await test('A3: cold-reconnect WS timeout never replays writes via HTTP, stale middleware/metadata dropped on epoch switch', async () => {
  const httpActions = [];
  const wsActions = [];
  const srv = http.createServer((req, res) => {
    const action = req.url?.replace(/^\/+/, '');
    httpActions.push(action);
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 777, nickname: 'HTTP_SAFE' } }));
    });
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const addr = srv.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const wss = { sockets: new Set() };
  srv.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    wss.sockets.add(socket);
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const len = buf[1] & 0x7f;
        let offset = 2;
        let plen = len;
        if (len === 126) {
          if (buf.length < 4) break;
          plen = buf.readUInt16BE(2);
          offset = 4;
        }
        const masked = (buf[1] & 0x80) !== 0;
        const headerLen = offset + (masked ? 4 : 0);
        if (buf.length < headerLen + plen) break;
        const payload = Buffer.from(buf.subarray(headerLen, headerLen + plen));
        if (masked) {
          const mask = buf.subarray(offset, offset + 4);
          for (let i = 0; i < plen; i += 1) payload[i] ^= mask[i % 4];
        }
        buf = buf.subarray(headerLen + plen);
        try {
          const parsed = JSON.parse(payload.toString('utf8'));
          if (parsed?.action) wsActions.push(parsed.action);
          if ((parsed?.action === 'get_login_info' || parsed?.action === 'get_version_info') && parsed?.echo !== undefined && wsActions.filter((a) => a === parsed.action).length === 1) {
            const respBuf = Buffer.from(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: 10000, nickname: 'AccA', app_name: 'MockA' }, echo: parsed.echo }), 'utf8');
            const hdr = respBuf.length < 126
              ? Buffer.from([0x81, respBuf.length])
              : Buffer.from([0x81, 126, (respBuf.length >> 8) & 0xff, respBuf.length & 0xff]);
            socket.write(Buffer.concat([hdr, respBuf]));
          }
        } catch {}
      }
    });
  });

  const client = new OneBotClient({
    mode: 'hybrid',
    wsUrl: `ws://127.0.0.1:${addr.port}`,
    httpUrl: baseUrl,
    requestTimeoutMs: 120,
    reconnect: false,
  });
  client.on('error', () => {});

  try {
    // 1) 冷连接状态下发写动作：自动重连上 WS 并已发出 send_group_msg 后回执超时，HTTP 写请求必须为 0 次
    await assert.rejects(
      () => client.request('send_group_msg', { group_id: 1001, message: '冷重连发一次' }, { timeoutMs: 100 }),
      /超时/,
    );
    assert.equal(wsActions.filter((a) => a === 'send_group_msg').length, 1);
    assert.equal(httpActions.filter((a) => a === 'send_group_msg').length, 0, '冷重连 WS 已发出的写请求超时后绝不得通过 HTTP 重放');

    // 2) 安全只读动作在 WS 超时时仍保留 HTTP 兜底
    const readRes = await client.request('get_login_info', {}, { timeoutMs: 100 });
    assert.equal(readRes?.status, 'ok');
    assert.equal(httpActions.filter((a) => a === 'get_login_info').length, 1, '安全只读动作应保留 HTTP 兜底');

    // 2b) 冷连接握手失败时，安全只读动作依然走 HTTP 兜底
    client.reconfigure({ mode: 'hybrid', wsUrl: 'ws://127.0.0.1:1', httpUrl: baseUrl, requestTimeoutMs: 120, reconnect: false });
    const readColdRes = await client.request('get_login_info', {}, { timeoutMs: 100 });
    assert.equal(readColdRes?.status, 'ok');
    assert.equal(httpActions.filter((a) => a === 'get_login_info').length, 2);

    // 3) 异步中间件运行期间切账号（reconfigure / resetConnection），迟到事件不得进入业务层
    const receivedEvents = [];
    let releaseMw;
    const mwGate = new Promise((r) => { releaseMw = r; });
    client.use(async (_ev, next) => {
      await mwGate;
      await next();
    });
    client.on('event', (ev) => receivedEvents.push(ev));
    client._handleIncomingRaw(JSON.stringify({ post_type: 'message', message_type: 'group', group_id: 999, user_id: 1, raw_message: 'old-account' }));
    client.resetConnection(); // 代际推进，切换到新账号
    releaseMw();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(receivedEvents.length, 0, '异步中间件完成后若已切账号，旧事件绝不可再触发');

    // 4) _refreshPeerMetadata 在途期间切账号，旧账号回执不得覆写新账号元数据
    client.selfInfo = { user_id: 22222, nickname: 'NewAccountB' };
    client.peerImplementation = { app_name: 'NewImpl', app_version: '2.0', protocol_version: 'v11' };
    const origGetLogin = client.getLoginInfo.bind(client);
    const origGetVer = client.getVersionInfo.bind(client);
    let resolveLateMeta;
    const lateMetaGate = new Promise((r) => { resolveLateMeta = r; });
    client.getLoginInfo = async () => { await lateMetaGate; return { user_id: 11111, nickname: 'StaleAccountA' }; };
    client.getVersionInfo = async () => { await lateMetaGate; return { app_name: 'StaleImpl', app_version: '1.0' }; };
    const refreshP = client._refreshPeerMetadata();
    client._connectionEpoch += 1;
    resolveLateMeta();
    await refreshP;
    client.getLoginInfo = origGetLogin;
    client.getVersionInfo = origGetVer;
    assert.equal(client.selfInfo.user_id, 22222, '旧连接元数据晚到不得覆盖新账号 selfInfo');
    assert.equal(client.peerImplementation.app_name, 'NewImpl', '旧连接元数据晚到不得覆盖新账号 peerImplementation');
  } finally {
    try { client.close(); } catch {}
    for (const s of [...wss.sockets]) { try { s.destroy(); } catch {} }
    try { srv.closeAllConnections?.(); } catch {}
    await new Promise((r) => srv.close(r));
  }
});

await test('Astra #1: ws-reverse reconfigure keeping auth/path preserves live socket & epoch so events and API receipts still deliver; rotating token invalidates old socket', async () => {
  const sameToken = 'rev-hot-save-secret-1';
  const bot = new OneBotClient({
    mode: 'ws-reverse',
    reversePath: '/onebot/v11/ws',
    accessToken: sameToken,
    requestTimeoutMs: 1200,
    reconnect: false,
  });
  bot.on('error', () => {});

  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  server.on('upgrade', (req, socket, head) => {
    if (!bot.handleUpgrade(req, socket, head)) {
      socket.destroy();
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  let peerSockA = null;
  let peerCloseCountA = 0;
  let reconnectOpens = 0;
  bot.on('open', () => { reconnectOpens += 1; });
  const incomingEvents = [];
  bot.on('event', (ev) => incomingEvents.push(ev));

  const sendWsTextFrame = (sock, payloadObj) => {
    const data = Buffer.from(JSON.stringify(payloadObj), 'utf8');
    const hdr = data.length < 126
      ? Buffer.from([0x81, 0x80 | data.length])
      : Buffer.from([0x81, 0xfe, (data.length >> 8) & 0xff, data.length & 0xff]);
    const mask = Buffer.from([0x11, 0x22, 0x33, 0x44]);
    const masked = Buffer.from(data);
    for (let i = 0; i < masked.length; i += 1) masked[i] ^= mask[i % 4];
    sock.write(Buffer.concat([hdr, mask, masked]));
  };

  try {
    // 使用原生 http upgrade 建立反向连接并拦截 API 请求回执
    peerSockA = await new Promise((resolve, reject) => {
      const req = http.get({
        host: '127.0.0.1',
        port,
        path: '/onebot/v11/ws',
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
          'Sec-WebSocket-Version': '13',
          Authorization: `Bearer ${sameToken}`,
          'X-Self-ID': '556677',
          'X-Client-Role': 'Universal',
        },
      });
      req.on('upgrade', (_res, socket) => resolve(socket));
      req.on('error', reject);
    });
    peerSockA.on('close', () => { peerCloseCountA += 1; });
    let recvBuf = Buffer.alloc(0);
    peerSockA.on('data', (chunk) => {
      recvBuf = Buffer.concat([recvBuf, chunk]);
      while (recvBuf.length >= 2) {
        const len = recvBuf[1] & 0x7f;
        let offset = 2;
        let plen = len;
        if (len === 126) {
          if (recvBuf.length < 4) break;
          plen = recvBuf.readUInt16BE(2);
          offset = 4;
        }
        if (recvBuf.length < offset + plen) break;
        const txt = recvBuf.subarray(offset, offset + plen).toString('utf8');
        recvBuf = recvBuf.subarray(offset + plen);
        try {
          const msg = JSON.parse(txt);
          if (msg?.action === 'send_group_msg' && msg?.echo !== undefined) {
            sendWsTextFrame(peerSockA, { status: 'ok', retcode: 0, data: { message_id: 9001 }, echo: msg.echo });
          }
        } catch {}
      }
    });

    const epochBefore = bot._connectionEpoch;
    // 先让服务端完成身份/版本填充（P2-1）
    bot.selfInfo = { user_id: 556677, nickname: 'KeptBotA' };
    bot.peerImplementation = { app_name: 'KeptImpl', app_version: '1.0', protocol_version: 'v11' };
    // 热保存普通配置（令牌、路径、模式、HTTP均未变），不得重连或推进代际，且必须保留身份缓存
    const reconfKept = await bot.reconfigure({
      mode: 'ws-reverse',
      reversePath: '/onebot/v11/ws',
      accessToken: sameToken,
      silenceWarnMs: 660_000,
    });
    assert.equal(bot.isConnected, true, '热保存普通配置后反向连接应保持在线');
    assert.equal(bot._connectionEpoch, epochBefore, '保留原反向连接时不得推进 _connectionEpoch');
    assert.equal(reconfKept.self?.user_id, 556677, 'P2-1: 保留反向连接热保存后必须维持 selfInfo');
    assert.equal(reconfKept.implementation?.app_name, 'KeptImpl', 'P2-1: 保留反向连接热保存后必须维持 peerImplementation');
    assert.equal(peerCloseCountA, 0);
    assert.equal(reconnectOpens, 1);

    // P1-1 回归：API peer A 在途期间再连入 event-only peer，然后切换 HTTP 地址和令牌到 B；
    // 必须推进 epoch 并中止旧请求，绝不能让 A 的只读查询兜底发给 B 的 HTTP 接口
    let bHttpHits = 0;
    const bSrv = http.createServer((_req, res) => {
      bHttpHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', retcode: 0, data: [] }));
    });
    await new Promise((r) => bSrv.listen(0, '127.0.0.1', r));
    const bPort = bSrv.address().port;
    let peerEventOnly = null;
    try {
      peerEventOnly = await new Promise((resolve, reject) => {
        const req = http.get({
          host: '127.0.0.1',
          port,
          path: '/onebot/v11/ws',
          headers: {
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
            'Sec-WebSocket-Version': '13',
            Authorization: `Bearer ${sameToken}`,
            'X-Self-ID': '556677',
            'X-Client-Role': 'Event',
          },
        });
        req.on('upgrade', (_res, socket) => resolve(socket));
        req.on('error', reject);
      });
      // 在 A 上发起只读请求（服务端 mock 对 get_friend_list 不回执，保持在途）
      const pendingReadA = bot.request('get_friend_list', {}, { timeoutMs: 250 });
      await new Promise((r) => setTimeout(r, 20));
      // 切换 HTTP 到账号 B：必须推进代际并立刻拒绝 A 的在途请求，B HTTP 命中必须为 0
      await bot.reconfigure({
        mode: 'ws-reverse',
        reversePath: '/onebot/v11/ws',
        accessToken: sameToken,
        httpUrl: `http://127.0.0.1:${bPort}`,
        httpAccessToken: 'tok-b',
      });
      await assert.rejects(() => pendingReadA, (err) => err?.code === 'ONEBOT_RECONFIGURED');
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(bHttpHits, 0, 'P1-1: HTTP 地址/令牌切到 B 后，旧 A 的在途读请求绝不得兜底发到 B');
    } finally {
      try { peerEventOnly?.destroy(); } catch {}
      try { bSrv.closeAllConnections?.(); } catch {}
      await new Promise((r) => bSrv.close(r));
    }

    // 同一条保留下来的反向 socket 在未切 HTTP 时必须仍能正常工作；先重置回原空 HTTP 再验证事件和回执
    await bot.reconfigure({
      mode: 'ws-reverse',
      reversePath: '/onebot/v11/ws',
      accessToken: sameToken,
      httpUrl: '',
      httpAccessToken: '',
    });

    // 同一条保留 socket 必须能正常接收事件与 API 回执
    sendWsTextFrame(peerSockA, { post_type: 'message', message_type: 'group', group_id: 1001, user_id: 222, raw_message: 'kept-socket-hello' });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(incomingEvents.some((e) => e.raw_message === 'kept-socket-hello'), true, '热保存后同一反向连接必须继续收到入站事件');
    const apiRes = await bot.call('send_group_msg', { group_id: 1001, message: 'ping' });
    assert.equal(apiRes?.message_id, 9001, '热保存后同一反向连接必须继续收到 API 回执');

    // 轮换令牌触发 reconfigure：必须断开旧 socket 并使残留监听器/迟到事件失效
    await bot.reconfigure({
      mode: 'ws-reverse',
      reversePath: '/onebot/v11/ws',
      accessToken: 'rev-hot-save-secret-2-rotated',
    });
    assert.ok(bot._connectionEpoch > epochBefore, '轮换令牌必须推进 _connectionEpoch');
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(peerCloseCountA >= 1, '轮换令牌后必须断开旧反向 socket');
    bot._handleIncomingRaw(JSON.stringify({ post_type: 'message', message_type: 'group', group_id: 1001, user_id: 222, raw_message: 'stale-after-rotate' }), epochBefore);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(incomingEvents.some((e) => e.raw_message === 'stale-after-rotate'), false, '旧代际迟到消息必须被丢弃');
  } finally {
    try { peerSockA?.destroy(); } catch {}
    try { bot.close(); } catch {}
    try { server.closeAllConnections?.(); } catch {}
    await new Promise((r) => server.close(r));
  }
});

await test('Astra P1-2: same-epoch reverse multi-peer late login response from older peer A cannot overwrite newer peer B identity', async () => {
  const { attachOneBotEventDispatch } = await import('../src/events/onebot-dispatch.js');
  const tok = 'multi-peer-same-epoch-tok';
  const bot = new OneBotClient({
    mode: 'ws-reverse',
    reversePath: '/onebot/v11/ws',
    accessToken: tok,
    requestTimeoutMs: 1500,
    reconnect: false,
  });
  bot.on('error', () => {});

  const server = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  server.on('upgrade', (req, socket, head) => {
    if (!bot.handleUpgrade(req, socket, head)) socket.destroy();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  let dispatchNick = '';
  let dispatchUid = '';
  attachOneBotEventDispatch(bot, {
    getCfg: () => ({ onebot: { reversePath: '/onebot/v11/ws' } }),
    handleIncoming: () => {}, handlePokeNotice: () => {}, handleGroupBanNotice: () => {},
    handleGroupIncreaseNotice: () => {}, handleRecallNotice: () => {},
    onebotHealth: {}, pollOnebotStatus: () => {},
    setSelfUserId: (u) => { dispatchUid = u; },
    setSelfIdentity: (n) => { dispatchNick = n; },
    log: () => {},
  });

  // 劫持 bot.getLoginInfo / getVersionInfo 模拟 peer A 回执慢于 peer B
  const origGetLogin = bot.getLoginInfo.bind(bot);
  const origGetVer = bot.getVersionInfo.bind(bot);
  let resolveLoginA;
  let resolveVerA;
  bot.getLoginInfo = () => {
    if (bot._reverseClients.size <= 1) {
      return new Promise((r) => { resolveLoginA = r; });
    }
    return Promise.resolve({ user_id: 20002, nickname: 'PeerB' });
  };
  bot.getVersionInfo = () => {
    if (bot._reverseClients.size <= 1) {
      return new Promise((r) => { resolveVerA = r; });
    }
    return Promise.resolve({ app_name: 'ImplB', app_version: '2.0' });
  };

  let sockA = null;
  let sockB = null;
  const connectUniversal = (selfId) => new Promise((resolve, reject) => {
    const req = http.get({
      host: '127.0.0.1',
      port,
      path: '/onebot/v11/ws',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
        'Sec-WebSocket-Version': '13',
        Authorization: `Bearer ${tok}`,
        'X-Self-ID': selfId,
        'X-Client-Role': 'Universal',
      },
    });
    req.on('upgrade', (_res, socket) => resolve(socket));
    req.on('error', reject);
  });

  try {
    sockA = await connectUniversal('10001');
    await new Promise((r) => setTimeout(r, 20));
    sockB = await connectUniversal('20002');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(dispatchUid, '20002');
    assert.equal(dispatchNick, 'PeerB');
    assert.equal(bot.selfInfo?.user_id, 20002);

    // 迟到的旧 peer A 登录/版本回执到达（同一 epoch 下！）——绝不能覆盖当前活动的 B
    resolveLoginA?.({ user_id: 10001, nickname: 'StalePeerA' });
    resolveVerA?.({ app_name: 'StaleImplA', app_version: '1.0' });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(dispatchUid, '20002', '同 epoch 后继 peer B 就位后，旧 peer A 晚到回执不得覆盖 dispatch identity');
    assert.equal(dispatchNick, 'PeerB');
    assert.equal(bot.selfInfo?.user_id, 20002, '同 epoch 旧 peer A 晚到回执不得覆盖 bot.selfInfo');
    assert.equal(bot.peerImplementation?.app_name, 'ImplB');
  } finally {
    bot.getLoginInfo = origGetLogin;
    bot.getVersionInfo = origGetVer;
    try { sockA?.destroy(); } catch {}
    try { sockB?.destroy(); } catch {}
    try { bot.close(); } catch {}
    try { server.closeAllConnections?.(); } catch {}
    await new Promise((r) => server.close(r));
  }
});

await test('Reverse peer identity binding: reject mismatched peer events/health & allow split same-account event/api peers', async () => {
  const { attachOneBotEventDispatch } = await import('../src/events/onebot-dispatch.js');
  const tok = 'rev-peer-identity-tok';
  const bot = new OneBotClient({
    mode: 'ws-reverse',
    reversePath: '/onebot/v11/ws',
    accessToken: tok,
    requestTimeoutMs: 1200,
    reconnect: false,
  });
  bot.on('error', () => {});

  const server = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  server.on('upgrade', (req, socket, head) => {
    if (!bot.handleUpgrade(req, socket, head)) socket.destroy();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const dispatchedMessages = [];
  const onebotHealth = { connected: false, accountOnline: true, good: true };
  let selfUid = '';
  let selfNick = '';
  attachOneBotEventDispatch(bot, {
    getCfg: () => ({ onebot: { reversePath: '/onebot/v11/ws' } }),
    handleIncoming: (kind, id, event) => {
      dispatchedMessages.push({
        kind,
        id: String(id),
        raw: event.raw_message,
        peer: event._peer ? { ...event._peer } : null,
      });
    },
    handlePokeNotice: () => {},
    handleGroupBanNotice: () => {},
    handleGroupIncreaseNotice: () => {},
    handleRecallNotice: () => {},
    noteReceiveHealth: (g) => { onebotHealth.good = g; },
    reportOnebotHealth: () => {},
    onebotHealth,
    pollOnebotStatus: () => {},
    getSelfUserId: () => selfUid,
    setSelfUserId: (u) => { selfUid = u; },
    setSelfIdentity: (n) => { selfNick = n; },
    log: () => {},
  });

  const peerRequests = new Map();
  const connectMockReversePeer = ({ selfId, role = 'Universal', nickname = `Bot-${selfId}` }) => new Promise((resolve, reject) => {
    const req = http.get({
      host: '127.0.0.1',
      port,
      path: '/onebot/v11/ws',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
        'Sec-WebSocket-Version': '13',
        Authorization: `Bearer ${tok}`,
        'X-Self-ID': String(selfId),
        'X-Client-Role': role,
      },
    });
    req.on('upgrade', (_res, socket, head) => {
      peerRequests.set(selfId, []);
      if (head?.length) socket.unshift(head);
      attachFrameReader(socket, false, (msg) => {
        const reqMsg = JSON.parse(msg);
        peerRequests.get(selfId).push(reqMsg.action);
        if (reqMsg.action === 'get_login_info') {
          socket.write(encodeFrame(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: Number(selfId), nickname }, echo: reqMsg.echo }), true));
        } else if (reqMsg.action === 'get_version_info') {
          socket.write(encodeFrame(JSON.stringify({ status: 'ok', retcode: 0, data: { app_name: `Mock-${selfId}`, app_version: '1.0' }, echo: reqMsg.echo }), true));
        } else if (reqMsg.action === 'send_group_msg' || reqMsg.action === 'send_private_msg') {
          if (reqMsg.params?.delayReply !== true) {
            socket.write(encodeFrame(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: Number(selfId) + 100 }, echo: reqMsg.echo }), true));
          }
        }
      });
      resolve({
        socket,
        sendEvent: (ev) => socket.write(encodeFrame(JSON.stringify(ev), true)),
        sendRawObj: (obj) => socket.write(encodeFrame(JSON.stringify(obj), true)),
      });
    });
    req.on('error', reject);
  });

  const socks = [];
  try {
    // 1) Peer A (10001) 与 Peer B (20002) 先后以 Universal 连入，当前活动账号为 Peer B (20002)
    const peerA = await connectMockReversePeer({ selfId: '10001', role: 'Universal', nickname: 'BotA' });
    socks.push(peerA.socket);
    await new Promise((r) => setTimeout(r, 40));
    const peerB = await connectMockReversePeer({ selfId: '20002', role: 'Universal', nickname: 'BotB' });
    socks.push(peerB.socket);
    await new Promise((r) => setTimeout(r, 60));

    assert.equal(selfUid, '20002');
    assert.equal(selfNick, 'BotB');
    assert.equal(bot.getActivePeerIdentity()?.selfId, '20002');

    // 场景 1：活动 Peer B (握手 selfId=20002) 发送帧内 self_id=10001 的消息/心跳/bot_status → 必须拒绝！
    peerB.sendEvent({ post_type: 'message', message_type: 'group', group_id: 9001, user_id: 555, self_id: 10001, raw_message: 'spoofed-frame-10001' });
    peerB.sendEvent({ post_type: 'meta_event', meta_event_type: 'heartbeat', self_id: 10001, status: { online: false, good: false } });
    peerB.sendEvent({ post_type: 'notice', notice_type: 'bot_status', sub_type: 'offline', self_id: 10001 });
    // 同时旧非活动 Peer A（已替换）发送消息/心跳/bot_status → 也必须拦截！
    peerA.sendEvent({ post_type: 'message', message_type: 'group', group_id: 9001, user_id: 555, self_id: 10001, raw_message: 'from-peer-a' });
    peerA.sendEvent({ post_type: 'meta_event', meta_event_type: 'heartbeat', self_id: 10001, status: { online: false, good: false } });
    peerA.sendEvent({ post_type: 'notice', notice_type: 'bot_status', sub_type: 'offline', self_id: 10001 });
    await new Promise((r) => setTimeout(r, 60));

    assert.equal(dispatchedMessages.length, 0, '帧 self_id 与连接握手身份不符或非活动 peer 的事件必须全部拒绝');
    assert.equal(onebotHealth.accountOnline, true, '帧身份不符与旧 peer 的状态事件不得覆盖在线状态');
    assert.equal(onebotHealth.good, true, '帧身份不符与旧 peer 的心跳不得覆盖健康状态');
    assert.equal(selfUid, '20002');

    // 场景 2：Peer B 握手 selfId=20002、登录 user_id=20002、帧 self_id=20002 三者一致 → 正常处理
    peerB.sendEvent({ post_type: 'message', message_type: 'group', group_id: 9002, user_id: 666, self_id: 20002, raw_message: 'from-peer-b' });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(dispatchedMessages.length, 1);
    assert.equal(dispatchedMessages[0].raw, 'from-peer-b');
    assert.equal(dispatchedMessages[0].peer?.selfId, '20002');
    assert.equal(dispatchedMessages[0].peer?.role, 'universal');

    // 场景 5a：旧 Peer A 试图用同 echo 抢答 Peer B 的未完成 API 请求 → 必须忽略，真正走 Peer B 回执
    const customEcho = 'race-echo-b-only';
    const raceCall = bot.call('send_group_msg', { group_id: 9002, message: 'hi', delayReply: true }, { echo: customEcho, timeoutMs: 800 });
    await new Promise((r) => setTimeout(r, 20));
    peerA.sendRawObj({ status: 'ok', retcode: 0, data: { message_id: 10199 }, echo: customEcho });
    await new Promise((r) => setTimeout(r, 20));
    peerB.sendRawObj({ status: 'ok', retcode: 0, data: { message_id: 20299 }, echo: customEcho });
    const raceRes = await raceCall;
    assert.equal(raceRes.message_id, 20299, '旧 peer A 的同 echo 抢答回执必须被拒绝，只认发出请求的 peer B');

    // 场景 3 & 4：同账号拆分 event + api 通道 (30003) 正常工作；不匹配 (40004) 与缺 selfId 的 event peer 必须拦截
    const apiPeerC = await connectMockReversePeer({ selfId: '30003', role: 'API', nickname: 'SplitBotC' });
    const eventPeerC = await connectMockReversePeer({ selfId: '30003', role: 'Event', nickname: 'SplitBotC' });
    const strayEventPeerD = await connectMockReversePeer({ selfId: '40004', role: 'Event', nickname: 'StrayBotD' });
    const noIdEventPeer = await connectMockReversePeer({ selfId: '', role: 'Event', nickname: 'NoIdBot' });
    socks.push(apiPeerC.socket, eventPeerC.socket, strayEventPeerD.socket, noIdEventPeer.socket);
    await new Promise((r) => setTimeout(r, 70));

    assert.equal(selfUid, '30003');
    assert.equal(bot.getActivePeerIdentity()?.selfId, '30003');

    eventPeerC.sendEvent({ post_type: 'message', message_type: 'private', user_id: 777, self_id: 30003, raw_message: 'split-event-ok' });
    eventPeerC.sendEvent({ post_type: 'meta_event', meta_event_type: 'heartbeat', self_id: 30003, status: { online: true, good: true } });
    strayEventPeerD.sendEvent({ post_type: 'message', message_type: 'private', user_id: 888, self_id: 40004, raw_message: 'stray-event-drop' });
    strayEventPeerD.sendEvent({ post_type: 'notice', notice_type: 'bot_status', sub_type: 'offline', self_id: 40004 });
    noIdEventPeer.sendEvent({ post_type: 'message', message_type: 'private', user_id: 888, self_id: 30003, raw_message: 'noid-event-drop' });
    noIdEventPeer.sendEvent({ post_type: 'notice', notice_type: 'bot_status', sub_type: 'offline' });
    await new Promise((r) => setTimeout(r, 60));

    const splitGot = dispatchedMessages.find((m) => m.raw === 'split-event-ok');
    assert.ok(splitGot, '同账号拆分 event/api peer 消息必须正常到达业务 handler');
    assert.equal(splitGot.peer?.role, 'event');
    assert.equal(splitGot.peer?.selfId, '30003');
    assert.equal(dispatchedMessages.some((m) => m.raw === 'stray-event-drop'), false, '不匹配账号的 event peer 必须拦截');
    assert.equal(dispatchedMessages.some((m) => m.raw === 'noid-event-drop'), false, '缺少握手 selfId 的 event peer 不得靠伪造帧 self_id 混入');
    assert.equal(onebotHealth.accountOnline, true, '不匹配或无身份的 event peer 不得篡改在线状态');

    const sendViaSplitApi = await bot.sendPrivateMessage(777, [text('reply-via-split-api')]);
    assert.equal(sendViaSplitApi.message_id, 30103);
    assert.ok(peerRequests.get('30003').includes('send_private_msg'), '回复必须通过同账号 API peer 发出');

    // 场景 5b：peer 断开/被踢后，直接从其残留句柄传入的事件不得再被处理
    const staleRevEntry = [...bot._reverseClients].find((c) => c.selfId === '10001');
    assert.ok(staleRevEntry);
    peerA.socket.destroy();
    await new Promise((r) => setTimeout(r, 40));
    bot._handleIncomingRaw(JSON.stringify({ post_type: 'message', message_type: 'group', group_id: 9001, user_id: 555, self_id: 10001, raw_message: 'after-disconnect-a' }), bot._connectionEpoch, staleRevEntry);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(dispatchedMessages.some((m) => m.raw === 'after-disconnect-a'), false, '已断开移除的旧 peer 迟到帧必须拒绝');
  } finally {
    for (const s of socks) { try { s.destroy(); } catch {} }
    try { bot.close(); } catch {}
    try { server.closeAllConnections?.(); } catch {}
    await new Promise((r) => server.close(r));
  }
});

console.log(`\nAll ${passed} OneBot & bridge E2E tests passed!`);
