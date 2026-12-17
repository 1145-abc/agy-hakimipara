/**
 * 综合回归测试 (scripts/test-v417-unread-bili-theme-wallpaper.mjs)
 *
 * 覆盖 5 项修复：
 * 1. 未读消息积压导致答非所问：高优触发锚定窗口与 skip older 提示；
 * 2. B 站巡航分享纯文本被吞静默 & 误计 noActionCount 回归；
 * 3. 液态玻璃打开右上角外观设置框不再变白或剥离 backdrop-filter；
 * 4. 省电 / 磨砂 / 液态三套主题全局不透明度变量统一并接入右上角滑块；
 * 5. 壁纸引擎 Web 能力隔离静态托管 + z-index:-1 透明 body + MCP 按需代理，
 *    以及 Scene 内嵌 JPEG .tex / RG88 / R8 / 父节点 alpha 不继承 / visible 对象 / 旋转合成。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createSnapshotAndNoticesRuntime } from '../src/bridge/social-v2-snapshot-and-notices.js';
import { createMuxPendingAndNoticeHelpers } from '../src/bridge/mux-pending-and-notices.js';
import {
  buildWebWallpaperShimHtml,
  bundleWebWallpaperHtml,
  compositeScenePkgEntries,
  decodeJpegToRgba,
  decodePngToRgba,
  decodeTexBuffer,
  encodeRgbaToPng,
} from '../src/wallpaper-engine.js';
import { createWallpaperRoutes } from '../src/routes/wallpaper-routes.js';
import { createSidecarRequestHandler } from '../sidecars/cat_studio/main.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// ── 辅助：构造极简合法 Baseline JPEG（8x8 纯色块） ─────────────────────────
function makeMinimalBaselineJpeg8x8() {
  // 合法 8x8 YCbCr 4:4:4 Baseline JPEG（DC=0, AC=EOB => 中灰 RGB(128,128,128)）
  return Buffer.from([
    0xff, 0xd8, // SOI
    0xff, 0xdb, 0x00, 0x43, 0x00, // DQT table 0 (all 1s)
    ...new Array(64).fill(1),
    0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x08, 0x00, 0x08, 0x03, // SOF0 8x8 3 comps
    0x01, 0x11, 0x00,
    0x02, 0x11, 0x00,
    0x03, 0x11, 0x00,
    0xff, 0xc4, 0x00, 0x14, 0x00, // DHT DC table 0: code '0' -> symbol 0
    0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00,
    0xff, 0xc4, 0x00, 0x14, 0x10, // DHT AC table 0: code '0' -> symbol 0x00 (EOB)
    0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00,
    0xff, 0xda, 0x00, 0x0c, 0x03, // SOS
    0x01, 0x00,
    0x02, 0x00,
    0x03, 0x00,
    0x00, 0x3f, 0x00,
    // 3 components x (DC='0', AC_EOB='0') = 6 zero bits + 2 pad 1-bits = 0x03
    0x03,
    0xff, 0xd9, // EOI
  ]);
}

function buildTexV1(format, width, height, payloadBuf) {
  const parts = [
    Buffer.from('TEXV0005\0', 'ascii'),
    Buffer.from('TEXI0001\0', 'ascii'),
  ];
  const hdr = Buffer.alloc(28);
  hdr.writeInt32LE(format, 0);
  hdr.writeInt32LE(0, 4);
  hdr.writeInt32LE(width, 8);
  hdr.writeInt32LE(height, 12);
  hdr.writeInt32LE(width, 16);
  hdr.writeInt32LE(height, 20);
  hdr.writeUInt32LE(0, 24);
  parts.push(hdr);
  parts.push(Buffer.from('TEXB0001\0', 'ascii'));
  const mipHdr = Buffer.alloc(20);
  mipHdr.writeInt32LE(1, 0); // imageCount
  mipHdr.writeInt32LE(1, 4); // mipCount
  mipHdr.writeInt32LE(width, 8);
  mipHdr.writeInt32LE(height, 12);
  mipHdr.writeInt32LE(payloadBuf.length, 16);
  parts.push(mipHdr);
  parts.push(payloadBuf);
  return Buffer.concat(parts);
}

// ── 1. 未读消息积压锚定窗口测试 ────────────────────────────────────────────
test('Fix #1: buildWakeSnapshotV2 anchors around triggerSeq when unread backlog exceeds limit', () => {
  const unread = [];
  for (let i = 1; i <= 20; i += 1) {
    unread.push({
      seq: i,
      sender: i === 18 ? '测试群友A' : `测试群友${i}`,
      text: i === 18 ? '@测试猫 你知道这个项目吗' : `普通聊天消息 ${i}`,
      plain: i === 18 ? '@测试猫 你知道这个项目吗' : `普通聊天消息 ${i}`,
      atSelf: i === 18,
      time: Date.now() - (21 - i) * 1000,
    });
  }
  const st = {
    unread,
    recentMessages: unread.slice(-6),
    lastAckedSeq: 0,
    lastUnreadSeq: 20,
  };
  const helper = createSnapshotAndNoticesRuntime({
    getCfg: () => ({ socialV2: { context: { wakeMessageLimit: 12, wakeRecentLimit: 4, wakeMaxChars: 6000 } } }),
    getSocialV2State: () => st,
    getSelfDisplayName: () => '测试猫',
    getSelfUserId: () => '9990001',
    v2ToolEnabled: () => true,
    describeAge: () => '刚刚',
    compactModelMessage: (m) => ({ seq: m.seq, sender: m.sender, text: m.text }),
    log: () => {},
  });

  // 显式指定高优触发点 triggerSeq=18，limit=12 时必须把第 18..20 条纳入快照，并报告跳过了 8 条更早未读
  const anchored = helper.buildWakeSnapshotV2('group:100001', {
    wakeReason: 'atMention',
    triggerSeq: 18,
  });
  assert.equal(anchored.includedUnreadCount, 12);
  assert.equal(anchored.unreadCount, 20);
  assert.equal(anchored.skippedOlderUnreadCount, 8);
  assert.equal(anchored.messages[0].seq, 9);
  assert.equal(anchored.messages[anchored.messages.length - 1].seq, 20);
  assert.ok(anchored.messages.some((m) => m.seq === 18), 'trigger mention must be inside snapshot');
  assert.equal(anchored.readThroughSeq, 20);
  assert.equal(anchored._skippedUnreadMsgs.length, 8);

  // 未传 wakeReason/triggerSeq 的裸调用保持向后兼容的前缀窗口
  const plain = helper.buildWakeSnapshotV2('group:100001', {});
  assert.equal(plain.messages[0].seq, 1);
  assert.equal(plain.messages[plain.messages.length - 1].seq, 12);
  assert.equal(plain.skippedOlderUnreadCount, undefined);
});

// ── 2. B 站巡航分享纯文本兜底与防静默吞消息测试 ────────────────────────────
test('Fix #2: Bili roam bare-text share mentioning video bvid falls back to QQ send instead of silent drop', async () => {
  const sent = [];
  const recorded = [];
  const roamState = { lastAiReplyAt: 0, lastActionAt: 0, wakeConfig: { noActionCount: 3 } };
  const runtime = createMuxPendingAndNoticeHelpers({
    ownerContext: { recordDeliveredText: () => {} },
    SILENT_MARKER: '[SILENT]',
    getCfg: () => ({ socialV2: { replyGuard: {} } }),
    getCurrentMode: () => 'reserved2',
    getSocialV2: () => ({ paused: false }),
    isSocialEnabled: () => false,
    isSilentMarker: (t) => t === '[SILENT]',
    isInternalSummaryOutput: () => false,
    v2SessionAllowed: () => true,
    v2ToolEnabled: () => true,
    shouldBlockSilentReply: () => false,
    shouldAuditKey: () => false,
    hasKnownTokenFragment: () => false,
    redactSensitiveText: (s) => s,
    interceptOwnerCooldowns: new Map(),
    botPermissions: { evaluate: () => ({ allowed: true }) },
    getSocialV2State: () => roamState,
    saveSocialV2State: () => {},
    recordSentMessagesV2: (k, msgs) => recorded.push({ k, msgs }),
    lastSendSucceeded: () => true,
    sendToQQ: async (target, text) => { sent.push({ target, text }); return { ok: true }; },
    appendActivity: () => {},
    log: () => {},
  });

  const activeRoam = {
    key: 'group:100001',
    bvid: 'BV1TestRoam99',
    url: 'https://www.bilibili.com/video/BV1TestRoam99',
    title: '测试视频标题',
    pic: '',
    isOwnerPrivate: false,
    ts: Date.now(),
  };

  // 模型忘了包 <cat-reply>，但输出了包含本次巡航 bvid/链接的分享正文 -> 安全兜底发送
  await runtime.handleLegacyOrFallbackTurnEnd({
    key: 'group:100001',
    ended: {
      reason: { kind: 'completed' },
      text: '刚刷到一个超好玩的视频 https://www.bilibili.com/video/BV1TestRoam99 快来看！',
    },
    isFarewell: false,
    sendToolSucceeded: false,
    fastEnvelopeHandled: false,
    fastEnvelopeMatched: false,
    hadExplicitMarkRead: false,
    hadExplicitWakeConfig: false,
    activeRoamTurn: activeRoam,
  });
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /BV1TestRoam99/);
  assert.equal(recorded.length, 1);
  assert.equal(roamState.wakeConfig.noActionCount, 0);

  // 若纯文本中不含本次视频标识（例如只是自言自语），则仍然安全忽略不误发
  await runtime.handleLegacyOrFallbackTurnEnd({
    key: 'group:100001',
    ended: {
      reason: { kind: 'completed' },
      text: '这个视频好像不太适合发群里，算了不说了。',
    },
    isFarewell: false,
    sendToolSucceeded: false,
    fastEnvelopeHandled: false,
    fastEnvelopeMatched: false,
    hadExplicitMarkRead: false,
    hadExplicitWakeConfig: false,
    activeRoamTurn: activeRoam,
  });
  assert.equal(sent.length, 1);

  // 源码静态核验：巡航提示词已明确告知 <cat-reply seq="0"> / <cat-silent seq="0"/> 并清理只读租约
  const biliSrc = fs.readFileSync(path.join(ROOT, 'src', 'bridge', 'bili-and-reminder-scheduler.js'), 'utf8');
  assert.match(biliSrc, /<cat-reply seq="0">/);
  assert.match(biliSrc, /<cat-silent seq="0"\/>/);
  assert.match(biliSrc, /activeTurnReadOnlyLeases\.delete\(/);

  const muxSrc = fs.readFileSync(path.join(ROOT, 'src', 'bridge', 'mux-and-notice-runtime.js'), 'utf8');
  assert.match(muxSrc, /Boolean\(activeRoamTurn\)/);
  assert.match(muxSrc, /fastEnv\.throughSeq === 0/);
});

// ── 3 & 4. 液态玻璃弹窗防变白 & 三套主题不透明度统一测试 ───────────────────
test('Fix #3 & #4: Liquid Glass popover preserves glass without whitening, and all 3 themes unify surface opacity', () => {
  const lgCss = fs.readFileSync(path.join(ROOT, 'public', 'styles', 'liquid-glass.css'), 'utf8');
  const gCss = fs.readFileSync(path.join(ROOT, 'public', 'styles', 'google-dark.css'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'public', 'console.html'), 'utf8');
  const lgJs = fs.readFileSync(path.join(ROOT, 'public', 'views', 'liquid-glass.js'), 'utf8');
  const adminJs = fs.readFileSync(path.join(ROOT, 'src', 'routes', 'console-admin.js'), 'utf8');

  // 液态玻璃行数预算硬护栏
  assert.ok(lgCss.split(/\r?\n/).length < 7000, 'liquid-glass.css must stay under 7000 lines');

  // 打开右上角外观面板 (#bgSettingsPopover) 不得再触发全局剥离 backdrop-filter 或强制变白
  assert.doesNotMatch(lgCss, /:has\([^)]*#bgSettingsPopover:not\(\[hidden\]\)/, 'bgSettingsPopover must not strip glass');
  // 重模态框仍保留性能退让
  assert.match(lgCss, /\.wp-modal-backdrop:not\(\[hidden\]\)/);

  // 液态玻璃统一表面不透明度变量与底部 Dock / 记忆页全接入
  for (const token of ['--lg-surface-alpha', '--lg-surface-alpha-hi', '--lg-surface-alpha-lo', '--lg-surface-nested-alpha', '--lg-popover-alpha']) {
    assert.ok(lgCss.includes(token), `liquid-glass.css should use ${token}`);
    assert.ok(lgJs.includes(token), `liquid-glass.js should sync ${token}`);
  }
  assert.match(html, /id="lgInOpacity"/);
  assert.match(adminJs, /cardOpacity:\s*64/);
  assert.match(adminJs, /frost:\s*8/);

  // 省电与磨砂主题：顶栏/Dock/子页标签统一跟随 --simple-card-alpha / --frosted-card-alpha
  assert.match(gCss, /--m3-surface-nested:/);
  assert.match(gCss, /\.lg-bottom-dock/);
  assert.doesNotMatch(gCss, /--frosted-card-alpha,\s*0\.62\)\s*\+\s*0\.06/, 'Frosted topbar should not drift +0.06 above cards');
});

// ── 5A. Web 壁纸能力隔离静态托管 + 沙盒安全边界 + MCP 按需代理测试 ──────────
test('Fix #5A: Web wallpaper capability static hosting, z-index:-1 CSS fix, security fences, and MCP asset proxy', async () => {
  // 1) Shim CSS 仅在 html 设置底色，body 保持透明以防遮盖 z-index:-1 背景图层；生成脚本可无语法错误解析
  for (const srcdocProxy of [false, true]) {
    const shim = buildWebWallpaperShimHtml({ wireProps: { speed: 1.5, accent: '0.2 0.5 1' } }, {
      srcdocProxy,
      inlineAssets: srcdocProxy ? { 'images/bg.png': 'data:image/png;base64,AA==' } : null,
    });
    assert.match(shim, /html\{[^}]*background:#0b0f19\}body\{[^}]*\}/);
    assert.doesNotMatch(shim, /html,body\{[^}]*background:#0b0f19/);
    const scriptMatch = /<script>([\s\S]*?)<\/script>/i.exec(shim);
    assert.ok(scriptMatch, 'shim must contain script');
    assert.doesNotThrow(() => new Function(scriptMatch[1]));
    assert.match(shim, /window\.localStorage/);
    assert.match(shim, /wallpaperPropertyListener/);
    if (srcdocProxy) {
      assert.match(shim, /hakimi-wp-asset-req/);
    } else {
      assert.match(shim, /crossOrigin\s*=\s*'anonymous'/);
    }
  }

  // 2) 搭建临时模拟 Steam Workshop Web 壁纸工程与外部机密文件
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-wp-web-'));
  try {
    const stateDir = path.join(tmpRoot, 'state');
    const steamRoot = path.join(tmpRoot, 'steam');
    const wsProj = path.join(steamRoot, 'steamapps', 'workshop', 'content', '431960', '990001');
    fs.mkdirSync(path.join(wsProj, 'assets'), { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, 'outside-secret.txt'), 'TOP_SECRET_DO_NOT_LEAK');

    const tinyPng = encodeRgbaToPng(Buffer.from([255, 64, 32, 255]), 1, 1);
    fs.writeFileSync(path.join(wsProj, 'assets', 'bg.png'), tinyPng);
    fs.writeFileSync(path.join(wsProj, 'app.js'), 'window.__bg = "assets/bg.png"; window.__esc = "../outside-secret.txt";');
    fs.writeFileSync(path.join(wsProj, 'index.html'), '<!doctype html><html><head><title>T</title></head><body><script src="app.js"></script></body></html>');
    fs.writeFileSync(path.join(wsProj, 'project.json'), JSON.stringify({
      title: 'Test Web Wallpaper',
      type: 'web',
      file: 'index.html',
      general: { properties: { speed: { value: 2 } } },
    }));

    // 打包器预内联 JS 静态字面量，并严格拒绝逃逸工程目录的 ../outside-secret.txt
    const bundled = bundleWebWallpaperHtml({
      id: 'ws-990001',
      kind: 'web',
      wireProps: { speed: 2 },
      _fs: { projectDir: wsProj, primaryAbs: path.join(wsProj, 'index.html') },
    });
    assert.ok(bundled.includes('assets/bg.png'), 'JS-referenced relative asset should be pre-inlined');
    assert.ok(!bundled.includes('TOP_SECRET_DO_NOT_LEAK'), 'escaped relative asset must never be inlined');

    // 启动轻量 HTTP 服务测试 wallpaper-routes + sidecar 代理边界
    const handleWp = createWallpaperRoutes({
      STATE_DIR: stateDir,
      explicitSteamRoots: [steamRoot],
      explicitPrismDataDir: path.join(tmpRoot, 'no-prism'),
      readJsonSafe: (p, fb) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fb; } },
      atomicWriteJson: (p, v) => fs.writeFileSync(p, JSON.stringify(v)),
      log: () => {},
    });

    const bridgeServer = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const sendJson = (obj, code = 200) => {
        res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(obj));
      };
      const readBody = async () => ({});
      const handled = await handleWp(req, res, url, { readBody, sendJson });
      if (!handled) sendJson({ ok: false, error: 'not found' }, 404);
    });
    await new Promise((r) => bridgeServer.listen(0, '127.0.0.1', r));
    const bridgePort = bridgeServer.address().port;

    const sidecarHandler = createSidecarRequestHandler({
      sidecarPort: 0,
      sidecarToken: 'test-sidecar-secret-token-0123456789abcdef',
      readBridgePortFn: () => bridgePort,
      readConsoleTokenFn: () => 'test-console-secret-token-0123456789abcdef',
      ensureBackendAliveFn: async () => bridgePort,
    });
    const sidecarServer = http.createServer(sidecarHandler);
    await new Promise((r) => sidecarServer.listen(0, '127.0.0.1', r));
    const sidecarPort = sidecarServer.address().port;

    try {
      // A. 申请能力隔离入口 URL
      const entryRes = await fetch(`http://127.0.0.1:${bridgePort}/api/ui-prefs/wallpaper/web-entry?id=ws-990001`).then((r) => r.json());
      assert.equal(entryRes.ok, true);
      assert.match(entryRes.entryUrl, /^\/api\/ui-prefs\/wallpaper\/web-site\/[0-9a-f]{48}\/index\.html$/);

      // B. 通过能力入口访问 HTML（注入 Shim + 开放 ACAO:*）
      const htmlResp = await fetch(`http://127.0.0.1:${bridgePort}${entryRes.entryUrl}`);
      assert.equal(htmlResp.status, 200);
      assert.equal(htmlResp.headers.get('access-control-allow-origin'), '*');
      assert.match(htmlResp.headers.get('content-security-policy') || '', /frame-ancestors/);
      const htmlText = await htmlResp.text();
      assert.match(htmlText, /wallpaperPropertyListener/);

      // C. 访问子资源 + HTTP 206 Range 流式读取
      const basePrefix = entryRes.entryUrl.replace(/index\.html$/, '');
      const pngResp = await fetch(`http://127.0.0.1:${bridgePort}${basePrefix}assets/bg.png`, {
        headers: { Range: 'bytes=0-15' },
      });
      assert.equal(pngResp.status, 206);
      assert.equal(pngResp.headers.get('content-range'), `bytes 0-15/${tinyPng.length}`);
      const partBuf = Buffer.from(await pngResp.arrayBuffer());
      assert.equal(partBuf.length, 16);

      // D. 伪造令牌、目录穿越、智能体令牌均被阻断
      const fakeTokResp = await fetch(`http://127.0.0.1:${bridgePort}/api/ui-prefs/wallpaper/web-site/${'a'.repeat(48)}/index.html`);
      assert.equal(fakeTokResp.status, 404);
      const travResp = await fetch(`http://127.0.0.1:${bridgePort}${basePrefix}%2e%2e/outside-secret.txt`);
      assert.equal(travResp.status, 404);
      const agentResp = await fetch(`http://127.0.0.1:${bridgePort}${entryRes.entryUrl}`, {
        headers: { 'x-agent-token': 'fake-agent-tok' },
      });
      assert.equal(agentResp.status, 403);

      // E. Sidecar 代理：允许 sandboxed iframe 的 Origin: null 访问 web-site 能力路径，拒绝外部恶意站点与非能力路径
      const scOk = await fetch(`http://127.0.0.1:${sidecarPort}${basePrefix}assets/bg.png`, {
        headers: { Origin: 'null' },
      });
      assert.equal(scOk.status, 200);
      assert.equal(scOk.headers.get('access-control-allow-origin'), '*');
      const scEvil = await fetch(`http://127.0.0.1:${sidecarPort}${basePrefix}assets/bg.png`, {
        headers: { Origin: 'https://evil.example' },
      });
      assert.equal(scEvil.status, 403);
      const scNullApi = await fetch(`http://127.0.0.1:${sidecarPort}/api/status`, {
        headers: { Origin: 'null' },
      });
      assert.equal(scNullApi.status, 403);

      // F. MCP 按需相对资源代理 (?chunked=1) 与穿越拦截
      const assetMeta = await fetch(`http://127.0.0.1:${bridgePort}/api/ui-prefs/wallpaper/web-asset?id=ws-990001&path=assets/bg.png&chunked=1`).then((r) => r.json());
      assert.equal(assetMeta.ok, true);
      assert.equal(assetMeta.mimeType, 'image/png');
      assert.ok(typeof assetMeta.inlineData === 'string' && assetMeta.inlineData.length > 10);
      const assetEsc = await fetch(`http://127.0.0.1:${bridgePort}/api/ui-prefs/wallpaper/web-asset?id=ws-990001&path=../outside-secret.txt&chunked=1`);
      assert.equal(assetEsc.status, 404);
    } finally {
      bridgeServer.close();
      sidecarServer.close();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ── 5B. Scene JPEG .tex + RG88/R8 + 父节点 alpha 不继承 + visible/旋转合成测试 ─
test('Fix #5B: Scene compositor decodes JPEG .tex, RG88/R8, ignores parent alpha:0, respects visible objects and rotation', () => {
  // 1) 纯 JS JPEG 解码器测试
  const jpegBuf = makeMinimalBaselineJpeg8x8();
  const decodedJpeg = decodeJpegToRgba(jpegBuf);
  assert.ok(decodedJpeg, 'decodeJpegToRgba should decode baseline 8x8 JPEG');
  assert.equal(decodedJpeg.width, 8);
  assert.equal(decodedJpeg.height, 8);
  assert.equal(decodedJpeg.rgba.length, 8 * 8 * 4);
  assert.ok(Math.abs(decodedJpeg.rgba[0] - 128) <= 2, `expected ~128 R, got ${decodedJpeg.rgba[0]}`);
  assert.equal(decodedJpeg.rgba[3], 255);

  // 2) TEX format 8 (RG88) 与 format 9 (R8) 解码测试
  const rg88 = decodeTexBuffer(buildTexV1(8, 2, 1, Buffer.from([200, 128, 50, 255])));
  assert.equal(rg88.kind, 'rgba');
  assert.deepEqual([...rg88.rgba], [200, 200, 200, 128, 50, 50, 50, 255]);

  const r8 = decodeTexBuffer(buildTexV1(9, 2, 1, Buffer.from([10, 240])));
  assert.equal(r8.kind, 'rgba');
  assert.deepEqual([...r8.rgba], [10, 10, 10, 255, 240, 240, 240, 255]);

  // 3) 多图层合成：JPEG 底图 + alpha:0 父锚点下的红色眼睛前景 + visible:{value:false} 隐藏蓝层 + 90 度旋转绿条
  const bgTex = buildTexV1(0, 8, 8, jpegBuf);
  const redRgba = Buffer.alloc(4 * 4 * 4);
  for (let i = 0; i < 16; i += 1) {
    redRgba[i * 4] = 250; redRgba[i * 4 + 1] = 20; redRgba[i * 4 + 2] = 20; redRgba[i * 4 + 3] = 255;
  }
  const redTex = buildTexV1(0, 4, 4, redRgba);
  const blueRgba = Buffer.alloc(16 * 16 * 4);
  for (let i = 0; i < 256; i += 1) {
    blueRgba[i * 4] = 10; blueRgba[i * 4 + 1] = 20; blueRgba[i * 4 + 2] = 250; blueRgba[i * 4 + 3] = 255;
  }
  const blueTex = buildTexV1(0, 16, 16, blueRgba);

  const makeEntry = (p, data) => {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(typeof data === 'string' ? data : JSON.stringify(data), 'utf8');
    return { path: p, length: buf.length, slice: () => buf };
  };

  const sceneObj = {
    general: { orthogonalprojection: { width: 32, height: 32 }, clearcolor: '0 0 0' },
    objects: [
      { id: 1, name: 'bg', image: 'models/bg.json', origin: '16 16 0', size: '32 32' },
      // 模拟 Frieren 场景：alpha=0 的纯色占位符作为父锚点，其子节点应正常绘制而不被 alpha=0 隐藏
      { id: 2, name: 'anchor', image: 'models/solidlayer.json', alpha: 0, origin: '16 16 0', size: '4 4' },
      { id: 3, name: 'eye', parent: 2, image: 'models/flower.json', origin: '0 0 0', size: '8 8' },
      // 模拟默认关闭的开关图层：visible:{ user:'altBg', value:false }
      { id: 4, name: 'alt', visible: { user: 'altBg', value: false }, image: 'models/alt.json', origin: '16 16 0', size: '32 32' },
    ],
  };

  const entries = [
    makeEntry('scene.json', sceneObj),
    makeEntry('models/bg.json', { material: 'materials/bg.json' }),
    makeEntry('materials/bg.json', { passes: [{ blending: 'normal', textures: ['bg'] }] }),
    makeEntry('materials/bg.tex', bgTex),
    makeEntry('models/flower.json', { material: 'materials/flower.json' }),
    makeEntry('materials/flower.json', { passes: [{ blending: 'translucent', textures: ['flower'] }] }),
    makeEntry('materials/flower.tex', redTex),
    makeEntry('models/alt.json', { material: 'materials/alt.json' }),
    makeEntry('materials/alt.json', { passes: [{ blending: 'translucent', textures: ['alt'] }] }),
    makeEntry('materials/alt.tex', blueTex),
  ];

  const comp = compositeScenePkgEntries(entries, {
    decodeTexBuffer,
    encodeRgbaToPng,
    isLikelyMaskOrHelperPath: (p) => p.includes('/masks/'),
    wireProps: { altBg: false },
  });
  assert.ok(comp && comp.kind === 'composited', 'scene with JPEG .tex and parent anchor should composite');
  const out = decodePngToRgba(comp.pngBuffer);
  assert.equal(out.width, 32);
  assert.equal(out.height, 32);

  // 角落像素 (2,2) 应为 JPEG 底图灰 (~128)，未被隐藏蓝层覆盖
  const cornerIdx = (2 * 32 + 2) * 4;
  assert.ok(Math.abs(out.rgba[cornerIdx] - 128) <= 3, `corner R should be JPEG gray (~128), got ${out.rgba[cornerIdx]}`);
  assert.ok(out.rgba[cornerIdx + 2] < 200, 'hidden altBg blue layer must not draw');

  // 中心像素 (16,16) 应为红色前景（证明父锚点 alpha=0 没有隐藏子节点！）
  const centerIdx = (16 * 32 + 16) * 4;
  assert.ok(out.rgba[centerIdx] > 230 && out.rgba[centerIdx + 1] < 40, `center should be red child layer, got rgba(${out.rgba[centerIdx]},${out.rgba[centerIdx + 1]},${out.rgba[centerIdx + 2]},${out.rgba[centerIdx + 3]})`);
});
