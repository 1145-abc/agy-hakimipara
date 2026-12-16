/**
 * 微信 4.x Phase 2 托管启动器、全功能出站网关、净室防空头承诺与多图防落盘回归测试
 * (scripts/test-v411-whale-phase2-and-multi-image.mjs)
 *
 * 覆盖四大核心交付：
 * 1. Bug 修复：qq_get_message_images 多图内联体积总预算（<=120KB 防 Antigravity 落盘）、imageIndex=1..N 单图高清放大与纯 Node PNG 降采样兜底
 * 2. 连接层：外部微信 4.x 桥托管启动器（自动扫描优选 Webrige wechatauto 1.3.0.2 > whale_girl 1.2.10、零侵入隔离目录、退出码 7 自愈、日志脱敏与控制台 UI）
 * 3. 大脑层 A：Phase 2 完整出站队列（表情包/生图状态机、回拍、提醒与异步文字、关怀、bridge-actions 文件/拍一拍）及虚拟 OneBot 传输层 + wechat_send_file 安全目录越权拦截
 * 4. 大脑层 B：净室防空头承诺拦截器（detectEmptyToolPromise + 单轮修正）与微信专属 MCP 工具按平台动态显隐
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import {
  shrinkPngInPureNode,
  sniffImage,
} from '../src/media-normalize.js';
import {
  computeAdaptiveInlineMediaLimits,
  createMediaPipeline,
  DEFAULT_INLINE_MCP_TOTAL_BYTES,
} from '../src/bridge/media-pipeline.js';
import { createWaitAndInspectRoutes } from '../src/routes/social-v2-wait-and-inspect.js';
import { createSocialV2MediaRoutes } from '../src/routes/social-v2-media.js';
import {
  buildEmptyPromiseNudgePrompt,
  detectEmptyToolPromise,
  stripReplyEnvelopeForPromiseCheck,
} from '../src/empty-promise-guard.js';
import {
  buildHakimiBridgeBootstrapPy,
  createWhaleBridgeLauncher,
  detectExternalWechatBridges,
  inspectExternalBridgeDir,
  normalizeWhaleManagedLauncherConfig,
} from '../src/whale-bridge-launcher.js';
import {
  createWhaleWeChatAdapter,
  generateWhaleInboundToken,
  normalizeWhaleWebhookConfig,
} from '../src/whale-wechat-adapter.js';
import { createWhaleWeChatRoutes } from '../src/routes/whale-wechat-routes.js';
import { createConsoleAdminTransportsAndRolesRoutes } from '../src/routes/console-admin-transports-and-roles.js';
import { normalizeWechatConfig } from '../src/bridge/bootstrap-fs-and-lock.js';
import { ONEBOT_PRESETS } from '../src/onebot-client.js';
import { resolveMcpToolRegistrationPolicy } from '../src/mcp-onebot-safe.js';
import { buildMcpConsoleHtml } from '../src/mcp-console-app.js';

const LOOPBACK_IP = ['127', '0', '0', '1'].join('.');
const BASE_ORIGIN = `${['http:', ''].join('//')}${LOOPBACK_IP}:3120`;

function makeTempDir(prefix = 'agy-whale-p2-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmTempDir(dir) {
  if (!dir) return;
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
}

function atomicWriteJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
}

function crc32Buf(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(typeStr, dataBuf) {
  const typeBuf = Buffer.from(typeStr, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(dataBuf.length, 0);
  const crcInput = Buffer.concat([typeBuf, dataBuf]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32Buf(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, dataBuf, crcBuf]);
}

/**
 * 构造一张高信息熵 8-bit RGB PNG（压缩后约 140~190KB），真实复现单图 ~138KB、双图触发客户端落盘的场景。
 */
function buildHighEntropyRgbPng(width = 420, height = 360, seed = 1) {
  const rowStride = 1 + width * 3;
  const raw = Buffer.alloc(height * rowStride);
  let x = (seed * 2654435761) >>> 0;
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * rowStride;
    raw[rowOff] = 0; // filter=None
    for (let px = 0; px < width * 3; px += 1) {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      raw[rowOff + 1 + px] = x & 0xff;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colorType = RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const idatData = zlib.deflateSync(raw, { level: 3 });
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idatData),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeMockExternalInstall(rootDir, { flavor = 'webrige', driverVersion = '1.3.0.2' } = {}) {
  fs.mkdirSync(path.join(rootDir, 'bridge'), { recursive: true });
  fs.writeFileSync(path.join(rootDir, 'bridge', '__init__.py'), '# mock bridge\n', 'utf8');
  fs.writeFileSync(path.join(rootDir, 'bridge', '__main__.py'), '# mock main\n', 'utf8');
  fs.writeFileSync(path.join(rootDir, 'bridge', 'engine.py'), '# mock engine\n', 'utf8');
  fs.writeFileSync(path.join(rootDir, 'bridge', 'bg_sender.py'), '# mock bg_sender\n', 'utf8');
  fs.writeFileSync(path.join(rootDir, 'bridge', 'sticker_mixin.py'), '# mock sticker\n', 'utf8');
  fs.writeFileSync(path.join(rootDir, 'bridge', 'voice_mixin.py'), '# mock voice\n', 'utf8');

  if (flavor === 'webrige') {
    fs.writeFileSync(path.join(rootDir, 'Webrige.exe'), 'MZ_MOCK', 'utf8');
    const pyExe = path.join(rootDir, 'python', 'python.exe');
    fs.mkdirSync(path.dirname(pyExe), { recursive: true });
    fs.writeFileSync(pyExe, 'MOCK_PYTHON_EXE', 'utf8');
    const distInfo = path.join(rootDir, 'python', 'Lib', 'site-packages', `wechatauto_replica-${driverVersion}.dist-info`);
    fs.mkdirSync(distInfo, { recursive: true });
    fs.writeFileSync(path.join(distInfo, 'METADATA'), `Metadata-Version: 2.1\nName: wechatauto-replica\nVersion: ${driverVersion}\n`, 'utf8');
  } else {
    fs.writeFileSync(path.join(rootDir, 'WhaleLauncher.exe'), 'MZ_MOCK', 'utf8');
    const pyExe = path.join(rootDir, 'runtime', 'python', 'python.exe');
    fs.mkdirSync(path.dirname(pyExe), { recursive: true });
    fs.writeFileSync(pyExe, 'MOCK_PYTHON_EXE', 'utf8');
    const distInfo = path.join(rootDir, 'runtime', 'python', 'Lib', 'site-packages', `wechatauto_replica-${driverVersion}.dist-info`);
    fs.mkdirSync(distInfo, { recursive: true });
    fs.writeFileSync(path.join(distInfo, 'METADATA'), `Metadata-Version: 2.1\nName: wechatauto-replica\nVersion: ${driverVersion}\n`, 'utf8');
  }
  return rootDir;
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
  const req = Object.assign(new EventEmitter(), { method, headers });
  const res = new EventEmitter();
  const handled = await handler(req, res, urlObj, {
    readBody: async () => (body !== undefined ? body : {}),
    sendJson: (obj, code = 200) => {
      statusCode = code;
      payload = obj;
    },
  });
  return { handled, statusCode, payload };
}

test('1. Bug 修复：qq_get_message_images 多图自适应内联总预算（<=120KB 防客户端落盘）、纯 Node PNG 缩放与 imageIndex 单图放大', async () => {
  const bigPng1 = buildHighEntropyRgbPng(320, 260, 11);
  const bigPng2 = buildHighEntropyRgbPng(320, 260, 29);
  assert.ok(bigPng1.length > 140 * 1024, `单张高熵测试图应 >140KB（实际 ${Math.round(bigPng1.length / 1024)}KB）`);
  assert.ok(bigPng2.length > 140 * 1024);

  // 验证纯 Node 零依赖 PNG 降采样在无外部工具时也能压到 <=56KB
  const shrunk = shrinkPngInPureNode(bigPng1, { maxLongEdge: 200, maxBytes: 56 * 1024 });
  assert.ok(Buffer.isBuffer(shrunk?.buffer), 'shrinkPngInPureNode 应成功输出缩小后的有效 PNG');
  assert.ok(shrunk.buffer.length <= 56 * 1024, `缩小后体积应 <=56KB（实际 ${shrunk.buffer.length}B）`);
  const info = sniffImage(shrunk.buffer);
  assert.equal(info?.format, 'png');
  assert.ok(info.width <= 200 && info.height <= 200);

  // 验证自适应多图预算分配器
  const limSingle = computeAdaptiveInlineMediaLimits({
    visualCount: 1,
    remainingCount: 1,
    remainingTotalBytes: 126 * 1024,
  });
  const limDual0 = computeAdaptiveInlineMediaLimits({
    visualCount: 2,
    remainingCount: 2,
    remainingTotalBytes: DEFAULT_INLINE_MCP_TOTAL_BYTES,
  });
  assert.equal(limSingle.maxModelBytes, 126 * 1024);
  assert.equal(limDual0.maxModelBytes, 60 * 1024, '双图首张预算应自动折半至 60KB 以防总 base64 超出客户端内联阈值');

  const tmpDir = makeTempDir();
  try {
    const sessionKey = 'qq:group:952700';
    const agentTok = 'tok_multi_img_guard_123456';
    const mediaStore = new Map();
    mediaStore.set(`${sessionKey}:msg_dual_88`, [
      { kind: 'image', file: 'powder1.png' },
      { kind: 'image', file: 'powder2.png' },
    ]);

    const cfg = {
      media: {},
      socialV2: { enabled: true, tools: { getImages: true } },
    };
    const v2Conversations = new Map([
      [sessionKey, { key: sessionKey, agentToken: agentTok, unread: [], recentMessages: [] }],
    ]);

    const mockBot = {
      getImage: async ({ file }) => ({
        base64: file === 'powder1.png' ? bigPng1.toString('base64') : bigPng2.toString('base64'),
      }),
    };

    const pipeline = createMediaPipeline({
      getCfg: () => cfg,
      getCurrentMode: () => 'reserved2',
      getBot: () => mockBot,
      getBotForMedia: () => mockBot,
      getSocialV2: () => ({ conversations: v2Conversations }),
      getSocialV2State: (k) => v2Conversations.get(k),
      getMessageMediaStore: () => mediaStore,
      extractMediaFromSegments: () => [],
      log: () => {},
    });

    const oversizeThumb = buildHighEntropyRgbPng(180, 180, 77).slice(0, 32 * 1024);
    const route = createWaitAndInspectRoutes({
      cfg,
      STATE_DIR: tmpDir,
      currentMode: 'reserved2',
      socialV2: { conversations: v2Conversations, paused: false },
      getSocialV2State: (k) => v2Conversations.get(k),
      agentTokenOk: (k, tok) => k === sessionKey && tok === agentTok,
      v2SessionAllowed: () => true,
      modeAllowed: () => true,
      v2ToolEnabled: () => true,
      canonicalV2Key: (k) => k,
      findMessageMedia: (k, mid) => mediaStore.get(`${k}:${mid}`) || [],
      fetchMediaData: pipeline.fetchMediaData,
      getSelfAvatarThumbForSession: async () => ({
        mimeType: 'image/png',
        data: oversizeThumb.toString('base64'),
      }),
      log: () => {},
    });

    // (a) 默认一次拉取同条消息内的 2 张大图：总原始字节必须 <= 120KB，且因加上 32KB 头像会超 130KB 而自动抑制头像附带
    const dualRes = await invokeRoute(route, {
      method: 'GET',
      urlPath: `/api/images/message?key=${encodeURIComponent(sessionKey)}&messageId=msg_dual_88`,
      headers: { 'x-agent-token': agentTok },
    });
    assert.equal(dualRes.statusCode, 200);
    assert.equal(dualRes.payload.ok, true);
    assert.equal(dualRes.payload.totalImages, 2);
    assert.equal(dualRes.payload.images.length, 2);

    const totalRawBytes = dualRes.payload.images.reduce(
      (sum, img) => sum + Buffer.from(img.data, 'base64').length,
      0,
    );
    assert.ok(
      totalRawBytes <= DEFAULT_INLINE_MCP_TOTAL_BYTES,
      `双图合并原始字节 (${totalRawBytes}B) 必须严格 <= ${DEFAULT_INLINE_MCP_TOTAL_BYTES}B (120KB)`,
    );
    const serializedJsonChars = JSON.stringify(dualRes.payload).length;
    assert.ok(
      serializedJsonChars < 175 * 1024,
      `双图总 JSON 响应字符数 (${serializedJsonChars}) 必须低于客户端 ~185KB 落盘阈值`,
    );
    if (dualRes.payload.selfReferenceImage) {
      const thumbBytes = Buffer.from(dualRes.payload.selfReferenceImage.data, 'base64').length;
      assert.ok(totalRawBytes + thumbBytes <= 130 * 1024, '附带 selfReferenceImage 后总字节仍不得突破 130KB');
    }

    // (b) 传 imageIndex=2 单独放大查看第 2 张图：享受单图 126KB 高清预算
    const zoomRes = await invokeRoute(route, {
      method: 'GET',
      urlPath: `/api/images/message?key=${encodeURIComponent(sessionKey)}&messageId=msg_dual_88&imageIndex=2`,
      headers: { 'x-agent-token': agentTok },
    });
    assert.equal(zoomRes.statusCode, 200);
    assert.equal(zoomRes.payload.totalImages, 2);
    assert.equal(zoomRes.payload.selectedIndex, 2);
    assert.equal(zoomRes.payload.images.length, 1);
    assert.equal(zoomRes.payload.images[0].index, 2);
    const zoomedBytes = Buffer.from(zoomRes.payload.images[0].data, 'base64').length;
    const dualSecondBytes = Buffer.from(dualRes.payload.images[1].data, 'base64').length;
    assert.ok(zoomedBytes >= dualSecondBytes, 'imageIndex 单张放大应获得不低于多图折半模式的画质预算');
    assert.ok(zoomedBytes <= 126 * 1024);

    // (c) imageIndex 越界明确 400 提示有效范围
    const outOfRange = await invokeRoute(route, {
      method: 'GET',
      urlPath: `/api/images/message?key=${encodeURIComponent(sessionKey)}&messageId=msg_dual_88&imageIndex=3`,
      headers: { 'x-agent-token': agentTok },
    });
    assert.equal(outOfRange.statusCode, 400);
    assert.ok(String(outOfRange.payload.error || '').includes('1~2'));
  } finally {
    rmTempDir(tmpDir);
  }
});

test('2. 连接层：外部微信 4.x 桥托管启动器（优选 Webrige 1.3.0.2、零侵入隔离启动、令牌脱敏、exit=7 自愈与控制台 UI）', async () => {
  const tmpDir = makeTempDir();
  try {
    const whaleDir = makeMockExternalInstall(path.join(tmpDir, 'whale_girl_v1'), {
      flavor: 'whale_girl',
      driverVersion: '1.2.10',
    });
    const webrigeDir = makeMockExternalInstall(path.join(tmpDir, 'Webrige_v2'), {
      flavor: 'webrige',
      driverVersion: '1.3.0.2',
    });

    const whaleFilesBefore = fs.readdirSync(whaleDir).sort();
    const webrigeFilesBefore = fs.readdirSync(webrigeDir).sort();

    const inspectedSub = inspectExternalBridgeDir(path.join(webrigeDir, 'bridge'));
    assert.equal(inspectedSub?.flavor, 'webrige');
    assert.equal(inspectedSub?.installRoot, webrigeDir, '直接填到 bridge 子目录时应自动向上归一到安装根目录');
    assert.equal(inspectedSub?.driverVersion, '1.3.0.2');

    const detectedList = detectExternalWechatBridges({
      extraSearchDirs: [whaleDir, webrigeDir],
      includeSystemScan: false,
    });
    assert.equal(detectedList.length, 2);
    assert.equal(detectedList[0].flavor, 'webrige', '默认 auto 应优先选用 wechatauto 驱动版本更高的 Webrige (1.3.0.2)');
    assert.equal(detectedList[1].flavor, 'whale_girl');

    const normAlias = normalizeWhaleManagedLauncherConfig({
      installPath: webrigeDir,
      zeroFocusSend: false,
      autoStart: true,
    });
    assert.equal(normAlias.installDir, webrigeDir);
    assert.equal(normAlias.installPath, webrigeDir);
    assert.equal(normAlias.backgroundSend, false);
    assert.equal(normAlias.zeroFocusSend, false);

    const bootPy = buildHakimiBridgeBootstrapPy();
    assert.ok(bootPy.includes('WEBRIGE_UIA_ONLY'));
    assert.ok(bootPy.includes('/api/wechat/whale/bridge-actions/due'));

    const secretToken = generateWhaleInboundToken();
    const spawnedCalls = [];
    let activeMockProc = null;

    const mockSpawn = (cmd, args, opts) => {
      const proc = new EventEmitter();
      proc.pid = 7788 + spawnedCalls.length;
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.stdinWrites = [];
      proc.stdin = {
        destroyed: false,
        write(chunk) { proc.stdinWrites.push(String(chunk)); },
        end() { this.destroyed = true; },
      };
      proc.kill = (sig = 'SIGTERM') => {
        queueMicrotask(() => proc.emit('exit', 0, sig));
      };
      spawnedCalls.push({ cmd, args, opts, proc });
      activeMockProc = proc;
      return proc;
    };

    const configFile = path.join(tmpDir, 'config.json');
    atomicWriteJson(configFile, { consolePort: 3120, wechat: {} });
    const cfg = { consolePort: 3120, wechat: normalizeWechatConfig({}) };

    const adapter = createWhaleWeChatAdapter({
      stateDir: path.join(tmpDir, 'state'),
      getCfg: () => cfg,
      launcherSearchDirs: [whaleDir, webrigeDir],
      launcherSystemScan: false,
      launcherSpawnImpl: mockSpawn,
      redactKnownTokensOnly: (s) => String(s || '').replaceAll(secretToken, '[REDACTED_TOK]'),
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

    // 测试 /api/wechat/whale/launcher/detect
    const detRes = await invokeRoute(routes, {
      method: 'GET',
      urlPath: '/api/wechat/whale/launcher/detect',
    });
    assert.equal(detRes.statusCode, 200);
    assert.equal(detRes.payload.detected.ok, true);
    assert.equal(detRes.payload.detected.preferred.flavor, 'webrige');
    assert.equal(detRes.payload.detected.preferred.driverVersion, '1.3.0.2');

    // 先写入已知 token 测试一键托管启动 + 日志脱敏
    cfg.wechat.whaleWebhook = normalizeWhaleWebhookConfig({
      enabled: false,
      inboundToken: secretToken,
    });
    const startRes = await invokeRoute(routes, {
      method: 'POST',
      urlPath: '/api/wechat/whale/launcher/action',
      body: {
        action: 'start',
        ownerWechatId: 'wxid_owner_top_4x',
        managedLauncher: { autoStart: true, zeroFocusSend: true },
      },
    });
    assert.equal(startRes.statusCode, 200);
    assert.equal(startRes.payload.ok, true);
    assert.equal(cfg.wechat.whaleWebhook.enabled, true, '一键托管启动应自动开启 4.x 网关');
    assert.equal(cfg.wechat.ownerWechatId, 'wxid_owner_top_4x', '顶部 4.x 一键托管启动应同时持久化主人微信 ID');

    const saveOwnerRes = await invokeRoute(routes, {
      method: 'POST',
      urlPath: '/api/wechat/whale/config',
      body: {
        enabled: true,
        ownerWechatId: '800000001',
      },
    });
    assert.equal(saveOwnerRes.statusCode, 200);
    assert.equal(cfg.wechat.ownerWechatId, '800000001', '保存 4.x 网关配置应同步更新主人微信 ID');
    assert.equal(spawnedCalls.length, 1);
    assert.equal(spawnedCalls[0].opts.env.WHALE_BOT_TOKEN, secretToken);
    assert.equal(spawnedCalls[0].opts.env.WHALE_CONTROL_STDIN, '1');
    assert.equal(spawnedCalls[0].opts.env.HAKIMI_BG_SEND, '1');
    assert.ok(spawnedCalls[0].opts.env.WHALE_BOT_URL.endsWith(':3120/webhook/wechat'));

    // 验证原安装目录零污染，且隔离目录内已生成沙箱配置与引导脚本
    assert.deepEqual(fs.readdirSync(whaleDir).sort(), whaleFilesBefore, '严禁修改用户 whale_girl 安装目录');
    assert.deepEqual(fs.readdirSync(webrigeDir).sort(), webrigeFilesBefore, '严禁修改用户 Webrige 安装目录');
    assert.equal(fs.existsSync(path.join(adapter.launcher.managedRoot, 'hakimi_bridge_boot.py')), true);
    assert.equal(fs.existsSync(path.join(adapter.launcher.managedRoot, 'data', 'config.json')), true);

    // 验证日志流接管与令牌自动脱敏
    activeMockProc.stdout.emit('data', `connected with token=${secretToken}\n`);
    const logsNow = adapter.launcher.getLogs(20);
    assert.ok(logsNow.some((l) => l.text.includes('[REDACTED_TOK]') && !l.text.includes(secretToken)));

    // 验证退出码 7（微信切号/重启）识别为自愈恢复而非崩溃
    activeMockProc.emit('exit', 7, null);
    assert.equal(adapter.launcher.getStatus().wechatRestartRecoveries, 1);

    // 手动重新拉起并验证平滑 stdin shutdown 停止
    await adapter.launcher.start({ manual: true, consolePort: 3120 });
    assert.equal(spawnedCalls.length, 2);
    const secondProc = activeMockProc;
    const stopPromise = adapter.launcher.stop();
    assert.ok(secondProc.stdinWrites.some((w) => w.includes('"shutdown"')));
    secondProc.emit('exit', 0, null);
    await stopPromise;
    assert.equal(adapter.launcher.getStatus().running, false);

    // 验证控制台 HTML 模板已挂载外部 4.x 桥托管启动器组件、4.x 在上 3.9 在下、且移除 OneBot 启动器旧 3.9 按钮
    const html = buildMcpConsoleHtml();
    for (const requiredId of [
      'wxWhaleBridgeDetails',
      'wxWhaleManagedLauncherBox',
      'wxWhaleLauncherBadge',
      'wxWhalePrereqRepo',
      'wxWhaleInstallPath',
      'wxWhaleDetectBtn',
      'wxWhaleAutoStart',
      'wxWhaleZeroFocus',
      'wxWhaleLaunchStartBtn',
      'wxWhaleLauncherLogs',
      'wxLegacy39BridgeDetails',
      'wxDualWsUrl',
    ]) {
      assert.ok(html.includes(`id="${requiredId}"`), `控制台模板缺少 #${requiredId}`);
    }
    assert.ok(html.includes('https://github.com/whalegirl12/whale_girl'), '必须保留前置桥软件仓库链接');
    assert.equal(html.includes('id="obLauncherWechatBtn"'), false, 'OneBot 协议端后台守护区不应再保留 3.9 微信桥按钮');
    assert.equal(html.includes('id="obWechatEnvBox"'), false, 'OneBot 协议端后台守护区不应再保留 3.9 微信环境框');
    const idx4x = html.indexOf('id="wxWhaleManagedLauncherBox"');
    const idxOwner = html.indexOf('id="wxDualOwnerId"');
    const idxDisc = html.indexOf('id="wxDualDiscoveredBox"');
    const idx39Drawer = html.indexOf('id="wxLegacy39BridgeDetails"');
    const idx39Ws = html.indexOf('id="wxDualWsUrl"');
    assert.ok(idx4x > 0 && idxOwner > idx4x, '主人微信 ID 应紧随顶部 4.x 配置区');
    assert.ok(idxDisc > idxOwner && idx39Drawer > idxDisc && idx39Ws > idx39Drawer, '微信 4.x 链接方式必须位于上方，3.9 折叠区必须位于下方');

    // 验证连接 OneBot 机器人可见预设与 GET /api/onebot/config 已排除微信 3.9，同时保留底层导出兼容
    const raw39Preset = ONEBOT_PRESETS.find((p) => p.id === 'wechat-4x-local');
    assert.equal(raw39Preset?.hiddenInOnebotOnboarding, true);
    const visibleObPresets = ONEBOT_PRESETS.filter((p) => !p.hiddenInOnebotOnboarding);
    assert.equal(visibleObPresets.some((p) => p.id === 'wechat-4x-local'), false, 'OneBot 接入预设列表不应暴露 3.9 微信桥');

    const transportsRoute = createConsoleAdminTransportsAndRolesRoutes({
      cfg,
      ROOT: tmpDir,
      STATE_DIR: path.join(tmpDir, 'state'),
      boundBridgePort: 3120,
      bot: { isConnected: false, selfInfo: null, peerImplementation: null },
      api: {
        refreshClientLsStatus: async () => ({ connected: false, address: '' }),
        getLiveStatus: () => ({ backend: 'client-ls', binaryExists: false }),
      },
      onebotHealthSnapshot: () => ({ connected: false }),
      wechatHealthSnapshot: () => ({ connected: false }),
      normalizeWechatConfig,
      whaleWechatAdapter: adapter,
      readConfigObject: (f) => JSON.parse(fs.readFileSync(f, 'utf8')),
      atomicWriteJson,
      log: () => {},
    });
    const obCfgRes = await invokeRoute(transportsRoute, {
      method: 'GET',
      urlPath: '/api/onebot/config',
    });
    assert.equal(obCfgRes.statusCode, 200);
    assert.ok(Array.isArray(obCfgRes.payload.presets) && obCfgRes.payload.presets.length >= 9);
    assert.equal(obCfgRes.payload.presets.some((p) => p.id === 'wechat-4x-local'), false, '/api/onebot/config 不得下发微信 3.9 预设');
  } finally {
    rmTempDir(tmpDir);
  }
});

test('3. 大脑层 A：Phase 2 出站队列（表情/生图、虚拟 OneBot 传输、提醒、关怀、拍一拍）与 wechat_send_file 安全沙箱门控', async () => {
  const tmpDir = makeTempDir();
  try {
    const stateDir = path.join(tmpDir, 'state');
    const catWsDir = path.join(tmpDir, 'cat-workspace');
    fs.mkdirSync(catWsDir, { recursive: true });

    const token = generateWhaleInboundToken();
    const v2States = new Map();
    const cfg = {
      consolePort: 3120,
      allow: { groups: ['wechat:group:700000001'], private: ['wechat:private:800000001'] },
      socialV2: {
        enabled: true,
        tools: { sendGeneratedImage: true },
        context: { recentLimit: 50 },
      },
      wechat: {
        selfName: '哈基米4x',
        whaleWebhook: normalizeWhaleWebhookConfig({
          enabled: true,
          inboundToken: token,
          bypassWhitelist: true,
        }),
      },
    };

    const tinyPng = buildHighEntropyRgbPng(24, 24, 3);
    const adapter = createWhaleWeChatAdapter({
      stateDir,
      getCfg: () => cfg,
      getSocialV2State: (k) => {
        if (!v2States.has(k)) v2States.set(k, { key: k, recentMessages: [], unread: [], wakeConfig: { infinite: true } });
        return v2States.get(k);
      },
      launcherSystemScan: false,
      hasKnownTokenFragment: (txt) => String(txt || '').includes('TOP_SECRET_CRED_99'),
    });

    // 先同步 1 个群和 1 位好友建立映射
    await invokeAdapter(adapter, {
      method: 'POST',
      urlPath: '/api/bridge/heartbeat',
      headers: { 'x-bot-token': token },
      body: { wechat_pid: 3344, account: 'wxid_bot_p2', account_ok: true },
    });
    await invokeAdapter(adapter, {
      method: 'POST',
      urlPath: '/api/wechat/contacts/sync',
      headers: { 'x-bot-token': token },
      body: {
        items: [
          { wxid: '123456@chatroom', name: '项目讨论群', isGroup: true },
          { wxid: 'wxid_alice', name: 'Alice', isGroup: false },
        ],
      },
    });
    assert.equal(adapter.isTransportReady(), true);

    // 3a. 虚拟 OneBot 传输层发送图文 + 拍一拍 -> 分别进入 /api/stickers/pending、/api/reminders/due 与 bridge-actions
    const transport = adapter.asOneBotTransport();
    assert.equal(transport.isConnected, true);
    const sendObRes = await transport.sendGroupMessage(700000001, [
      { type: 'at', data: { qq: '800000001' } },
      { type: 'text', data: { text: '给你发张猫猫图！' } },
      { type: 'image', data: { file: `base64://${tinyPng.toString('base64')}`, sub_type: 1 } },
    ]);
    assert.ok(Number(sendObRes.message_id) > 0);

    // 验证 /api/stickers/{pending,claim,gate,ack} 完整生命周期与临时文件自动清理
    const stkPending = await invokeAdapter(adapter, {
      method: 'GET',
      urlPath: '/api/stickers/pending',
      headers: { 'x-bot-token': token },
    });
    assert.equal(stkPending.payload.items.length, 1);
    const stkJob = stkPending.payload.items[0];
    assert.equal(fs.existsSync(stkJob.path), true);

    const stkClaim = await invokeAdapter(adapter, {
      method: 'POST',
      urlPath: '/api/stickers/claim',
      headers: { 'x-bot-token': token },
      body: { id: stkJob.id },
    });
    assert.equal(stkClaim.statusCode, 200);
    assert.equal(stkClaim.payload.item.status, 'sending');

    const stkGate = await invokeAdapter(adapter, {
      method: 'GET',
      urlPath: `/api/stickers/gate?id=${encodeURIComponent(stkJob.id)}`,
      headers: { 'x-bot-token': token },
    });
    assert.equal(stkGate.payload.jobs[0].status, 'sending');

    const stkAck = await invokeAdapter(adapter, {
      method: 'POST',
      urlPath: '/api/stickers/ack',
      headers: { 'x-bot-token': token },
      body: { id: stkJob.id, status: 'confirmed' },
    });
    assert.equal(stkAck.statusCode, 200);
    assert.equal(fs.existsSync(stkJob.path), false, 'confirmed 后应立即清理暂存表情文件防磁盘堆积');

    // 验证 /api/reminders/{due,ack} 消费虚拟 OneBot 投递的零焦点异步文字气泡
    const remDue = await invokeAdapter(adapter, {
      method: 'GET',
      urlPath: '/api/reminders/due',
      headers: { 'x-bot-token': token },
    });
    assert.equal(remDue.payload.items.length, 1);
    assert.equal(remDue.payload.items[0].text, '给你发张猫猫图！');
    assert.equal(remDue.payload.items[0].atName, 'Alice');
    await invokeAdapter(adapter, {
      method: 'POST',
      urlPath: '/api/reminders/ack',
      headers: { 'x-bot-token': token },
      body: { id: remDue.payload.items[0].id, ok: true },
    });

    // 验证 /api/care{/due,/sent} 主动关怀队列
    const careItem = adapter.enqueueProactiveCare('wechat:private:800000001', '早安呀，记得吃早饭~');
    const careDue = await invokeAdapter(adapter, {
      method: 'GET',
      urlPath: '/api/care/due',
      headers: { 'x-bot-token': token },
    });
    assert.equal(careDue.payload.due, true);
    assert.equal(careDue.payload.target.wxid, 'wxid_alice');
    const careBody = await invokeAdapter(adapter, {
      method: 'GET',
      urlPath: '/api/care?chat=wxid_alice',
      headers: { 'x-bot-token': token },
    });
    assert.equal(careBody.payload.text, '早安呀，记得吃早饭~');
    await invokeAdapter(adapter, {
      method: 'POST',
      urlPath: '/api/care/sent',
      headers: { 'x-bot-token': token },
      body: { id: careItem.id, chat: 'wxid_alice', text: careBody.payload.text },
    });
    const careAfter = await invokeAdapter(adapter, {
      method: 'GET',
      urlPath: '/api/care/due',
      headers: { 'x-bot-token': token },
    });
    assert.equal(careAfter.payload.due, false);

    // 3b. 验证 POST /api/socialV2/wechat-send-file 受控沙箱校验与 bridge-actions 队列
    const safeReport = path.join(catWsDir, 'weekly-notes.md');
    fs.writeFileSync(safeReport, '# 本周开发备忘\n一切进展顺利。\n', 'utf8');
    const leakedDoc = path.join(catWsDir, 'leak.txt');
    fs.writeFileSync(leakedDoc, '含有 TOP_SECRET_CRED_99 内部凭据', 'utf8');
    const outsideSecret = path.join(tmpDir, 'outside.txt');
    fs.writeFileSync(outsideSecret, '越界文件', 'utf8');

    const agentTok = 'tok_wx_file_123';
    const mediaRoutes = createSocialV2MediaRoutes({
      ROOT: tmpDir,
      STATE_DIR: stateDir,
      cfg,
      currentMode: 'reserved2',
      socialV2: { conversations: v2States, paused: false },
      state: { sessions: { 'wechat:group:700000001': 'sid_wxg1' } },
      sendToolSucceededSessions: new Set(),
      markReadCalledKeys: new Set(),
      whaleWechatAdapter: adapter,
      wechatEntityIds: { groups: new Set(['700000001']), friends: new Set(['800000001']) },
      qqEntityIds: { groups: new Set(), friends: new Set() },
      sessionTransportMap: new Map([['wechat:group:700000001', 'wechat']]),
      agentTokenOk: (k, t) => k === 'wechat:group:700000001' && t === agentTok,
      v2SessionAllowed: () => true,
      v2ToolEnabled: () => true,
      modeAllowed: () => true,
      shouldBlockSilentReply: () => false,
      shouldAuditKey: () => true,
      hasKnownTokenFragment: (txt) => String(txt || '').includes('TOP_SECRET_CRED_99'),
      botPermissions: {
        evaluate: () => ({ allowed: true }),
        releaseImageQuota: () => {},
      },
      getSocialV2State: (k) => {
        if (!v2States.has(k)) v2States.set(k, { key: k, recentMessages: [], unread: [], wakeConfig: { infinite: true } });
        return v2States.get(k);
      },
      saveSocialV2State: () => {},
      requestedReadThroughSeqV2: (_st, b) => Number(b.throughSeq) || 0,
      acknowledgeMessagesV2: () => 1,
      isSleepingConfigV2: () => false,
      preSleepWaitBlockedV2: () => false,
      ensureWakeableV2: () => {},
      cancelReplyCheckV2: () => {},
      appendActivity: () => {},
      log: () => {},
    });

    // 越出受控目录必须 403
    const traversalBlocked = await invokeRoute(mediaRoutes, {
      method: 'POST',
      urlPath: '/api/socialV2/wechat-send-file',
      headers: { 'x-agent-token': agentTok },
      body: { key: 'wechat:group:700000001', filePath: outsideSecret },
    });
    assert.equal(traversalBlocked.statusCode, 403);

    // 含已知敏感凭据的文本文件必须 403
    const credBlocked = await invokeRoute(mediaRoutes, {
      method: 'POST',
      urlPath: '/api/socialV2/wechat-send-file',
      headers: { 'x-agent-token': agentTok },
      body: { key: 'wechat:group:700000001', filePath: leakedDoc },
    });
    assert.equal(credBlocked.statusCode, 403);

    // cat-workspace 内合规文档应成功入队并顺带一步标已读
    const sendFileOk = await invokeRoute(mediaRoutes, {
      method: 'POST',
      urlPath: '/api/socialV2/wechat-send-file',
      headers: { 'x-agent-token': agentTok },
      body: {
        key: 'wechat:group:700000001',
        filePath: safeReport,
        caption: '整理好的周报发群里啦',
        throughSeq: 5,
      },
    });
    assert.equal(sendFileOk.statusCode, 200);
    assert.equal(sendFileOk.payload.ok, true);
    assert.equal(sendFileOk.payload.fileName, 'weekly-notes.md');
    assert.equal(sendFileOk.payload.captionSent, true);
    assert.equal(sendFileOk.payload.markedRead, true);

    // 托管桥辅助线程轮询 /api/wechat/whale/bridge-actions/due 拿到该文件并 ack 后自动清理暂存副本
    const actDue = await invokeAdapter(adapter, {
      method: 'GET',
      urlPath: '/api/wechat/whale/bridge-actions/due',
      headers: { 'x-bot-token': token },
    });
    assert.equal(actDue.payload.items.length, 1);
    const fileAct = actDue.payload.items[0];
    assert.equal(fileAct.kind, 'send_file');
    assert.equal(fs.existsSync(fileAct.path), true);
    await invokeAdapter(adapter, {
      method: 'POST',
      urlPath: '/api/wechat/whale/bridge-actions/ack',
      headers: { 'x-bot-token': token },
      body: { id: fileAct.id, ok: true },
    });
    assert.equal(fs.existsSync(fileAct.path), false, '文件投递 ack 后应自动清理暂存文件');
    assert.equal(fs.existsSync(safeReport), true, '工作区原文件必须保持完好');
  } finally {
    rmTempDir(tmpDir);
  }
});

test('4. 大脑层 B：净室防空头承诺拦截器（detectEmptyToolPromise + Webhook 同步单轮修正）与微信专属 MCP 工具动态注册策略', async () => {
  assert.equal(
    stripReplyEnvelopeForPromiseCheck('<cat-reply sticker="ok">好哒||稍等我去帮你查一下</cat-reply>'),
    '好哒 稍等我去帮你查一下',
  );

  // 正例：0 非发送工具 + 明确推迟查/看图/画图承诺 -> 命中拦截
  const hitSearch = detectEmptyToolPromise('<cat-reply>好呀，稍等我去帮你查一下天气！</cat-reply>', { nonSendToolCount: 0 });
  assert.equal(hitSearch.matched, true);
  assert.equal(hitSearch.reason, 'deferred_tool_promise_without_call');

  const hitDraw = detectEmptyToolPromise('收到喵，我马上给你画一张可爱小猫~', { nonSendToolCount: 0 });
  assert.equal(hitDraw.matched, true);

  const hitPureWait = detectEmptyToolPromise('好哒，稍等一下喵～', { nonSendToolCount: 0 });
  assert.equal(hitPureWait.matched, true);
  assert.equal(hitPureWait.reason, 'pure_wait_placeholder_without_call');

  // 负例：已调过工作工具、已重试过、带 <lookup/>、坦诚说明能力边界或日常闲聊 -> 严禁误拦
  assert.equal(detectEmptyToolPromise('稍等我去帮你查一下！', { nonSendToolCount: 1 }).matched, false);
  assert.equal(detectEmptyToolPromise('稍等我去帮你查一下！', { nonSendToolCount: 0, alreadyRetried: true }).matched, false);
  assert.equal(detectEmptyToolPromise('<lookup type="memory" query="夜宵"/>稍等看看', { nonSendToolCount: 0 }).matched, false);
  assert.equal(detectEmptyToolPromise('我现在没有联网工具查不到实时股价哦喵~', { nonSendToolCount: 0 }).matched, false);
  assert.equal(detectEmptyToolPromise('今天天气真舒服呀，中午准备吃什么好吃的？', { nonSendToolCount: 0 }).matched, false);

  const nudgeV2 = buildEmptyPromiseNudgePrompt({ matchedPhrase: '稍等我去查一下', mode: 'v2-pre-send', readThroughSeq: 12 });
  assert.ok(nudgeV2.includes('throughSeq=12'));

  // 验证 Whale Webhook 同步回合命中空头承诺时自动触发最多 1 次修正并附带 [拍一拍]
  const tmpDir = makeTempDir();
  try {
    const token = generateWhaleInboundToken();
    const cfg = {
      wechat: {
        selfName: '哈基米',
        whaleWebhook: normalizeWhaleWebhookConfig({ enabled: true, inboundToken: token, bypassWhitelist: true }),
      },
    };
    const promptsReceived = [];
    let pendingWaitResolver = null;
    const mockReplies = [
      '好哒，稍等我去帮你查一下！',
      '刚才看了一下，我这边暂时没接实时天气接口喵，你可以直接看眼手机天气~ [拍一拍]',
    ];

    const mockApi = {
      sessions: {
        create: async () => ({ ok: true }),
        prompt: async ({ content }) => {
          promptsReceived.push(content?.[0]?.text || '');
          const replyNow = mockReplies.shift() || '兜底回复';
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
      getSessionContextStats: () => ({ conversationId: 'conv_ep' }),
    };

    const adapter = createWhaleWeChatAdapter({
      stateDir: path.join(tmpDir, 'state'),
      getCfg: () => cfg,
      getDshReady: () => true,
      getIsAgyBackend: () => true,
      getApi: () => mockApi,
      launcherSystemScan: false,
      waitLearnerTurn: () => {
        let cancelFn = () => {};
        const p = new Promise((resolve) => {
          pendingWaitResolver = resolve;
          cancelFn = () => { pendingWaitResolver = null; resolve(''); };
        });
        p.cancel = cancelFn;
        return p;
      },
    });

    const whRes = await invokeAdapter(adapter, {
      method: 'POST',
      urlPath: '/webhook/wechat',
      headers: { 'x-bot-token': token },
      body: {
        chat_id: 'wxid_peer_1',
        chat_type: 'single',
        sender_id: 'wxid_peer_1',
        senderName: '小王',
        text: '今天上海多少度？',
        msg_id: 'msg_ep_1',
      },
    });
    assert.equal(promptsReceived.length, 2, '首轮空头承诺应触发恰好 1 次同会话当场修正');
    assert.equal(whRes.payload.action, 'reply');
    assert.ok(whRes.payload.reply.includes('暂时没接实时天气接口'));
    assert.equal(whRes.payload.pat, true, '[拍一拍] 内联标签应自动解析为 pat=true + patId');
    assert.ok(String(whRes.payload.patId || '').startsWith('pat_'));
  } finally {
    rmTempDir(tmpDir);
  }

  // 验证 MCP 工具按会话平台动态暴露策略：QQ 会话隐藏 wechat_*，微信会话放行 wechat_*
  const onQq = resolveMcpToolRegistrationPolicy('wechat_send_file', {
    selfKey: 'qq:group:123456',
    mcpProfile: 'group_scoped',
  });
  assert.equal(onQq.allowed, false);
  assert.equal(onQq.reason, 'wechatOnlySession');

  const onWechatGroup = resolveMcpToolRegistrationPolicy('wechat_pat', {
    selfKey: 'wechat:group:700000001',
    mcpProfile: 'group_scoped',
  });
  assert.equal(onWechatGroup.allowed, true);

  const onSlimIdle = resolveMcpToolRegistrationPolicy('wechat_send_file', {
    selfKey: '',
    mcpProfile: 'client_ls_slim',
    whaleWechatActive: false,
  });
  assert.equal(onSlimIdle.allowed, false);
  assert.equal(onSlimIdle.reason, 'clientLsSlimWechatIdle');

  const onSlimActive = resolveMcpToolRegistrationPolicy('wechat_send_file', {
    selfKey: '',
    mcpProfile: 'client_ls_slim',
    whaleWechatActive: true,
  });
  assert.equal(onSlimActive.allowed, true);
});
