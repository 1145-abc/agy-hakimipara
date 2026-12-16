#!/usr/bin/env node
/**
 * Comprehensive regression suite for v4.1.1-beta fixes:
 * 1. Antigravity 2.41.0+ deferred archive leak on fresh/rebuilt & aborted conversations (archive.bind + reapply)
 * 2. Antigravity offloaded MCP vision guidance (qq_get_message_images header, guidedWake, fact-check directive),
 *    fact-check 24h cache poisoning guard, and current-conv offloaded image-to-image guard-hook allowlist
 * 3. Theme CSS future-proof --btn-* token decoupling at (0,0,1) specificity + Wallpaper modal volume slider fix
 * 4. Wallpaper Engine 3D perspective scene fallback, ent.length fix, resolution memoization, LRU cache pruning,
 *    Web audio/pause postMessage shim, and stage teardown/static-BG restore
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildFirstTurnSystemEnvelope,
  buildFollowUpEnvelope,
  executeClientLsTurn,
} from '../src/client-ls-runner.js';
import {
  buildFactCheckDirective,
  createFactCheckStore,
  evaluateFactCheckCacheEligibility,
  finalizeDeferredFactCheckCache,
  observeFactCheckToolCall,
  observeFactCheckToolResult,
} from '../src/fact-check.js';
import {
  bundleWebWallpaperHtml,
  encodeRgbaToPng,
  pruneWallpaperCacheDir,
  resolveScenePrimaryMedia,
} from '../src/wallpaper-engine.js';
import { decide as guardDecide } from '../cat-workspace/.agents/plugins/qq-cat-runtime/guard-hook.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function checkBalancedBraces(cssText, name) {
  let depth = 0;
  let inComment = false;
  let inQuote = '';
  for (let i = 0; i < cssText.length; i += 1) {
    const c = cssText[i];
    const n = cssText[i + 1];
    if (inComment) {
      if (c === '*' && n === '/') { inComment = false; i += 1; }
      continue;
    }
    if (inQuote) {
      if (c === '\\') { i += 1; continue; }
      if (c === inQuote) inQuote = '';
      continue;
    }
    if (c === '/' && n === '*') { inComment = true; i += 1; continue; }
    if (c === '"' || c === "'") { inQuote = c; continue; }
    if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      assert.ok(depth >= 0, `${name}: unexpected closing brace at offset ${i}`);
    }
  }
  assert.equal(depth, 0, `${name}: unbalanced CSS braces (depth=${depth})`);
}

function buildSizedString(str) {
  const b = Buffer.from(str, 'utf8');
  const len = Buffer.alloc(4);
  len.writeInt32LE(b.length, 0);
  return Buffer.concat([len, b]);
}

function buildNullString(str) {
  return Buffer.concat([Buffer.from(str, 'ascii'), Buffer.from([0])]);
}

function buildPkgBuffer(entries) {
  const headerParts = [buildSizedString('PKGV0018')];
  const countBuf = Buffer.alloc(4);
  countBuf.writeInt32LE(entries.length, 0);
  headerParts.push(countBuf);
  let offset = 0;
  const payloads = [];
  for (const ent of entries) {
    const data = Buffer.isBuffer(ent.data) ? ent.data : Buffer.from(ent.data);
    const meta = Buffer.alloc(8);
    meta.writeUInt32LE(offset, 0);
    meta.writeUInt32LE(data.length, 4);
    headerParts.push(buildSizedString(ent.path), meta);
    payloads.push(data);
    offset += data.length;
  }
  return Buffer.concat([...headerParts, ...payloads]);
}

function buildTexV3Png(width, height, pngPayload) {
  const header = [];
  header.push(buildNullString('TEXV0005'));
  header.push(buildNullString('TEXI0001'));
  const ints7 = Buffer.alloc(28);
  ints7.writeInt32LE(0, 0);
  ints7.writeInt32LE(0, 4);
  ints7.writeInt32LE(width, 8);
  ints7.writeInt32LE(height, 12);
  ints7.writeInt32LE(width, 16);
  ints7.writeInt32LE(height, 20);
  ints7.writeInt32LE(0, 24);
  header.push(ints7);
  header.push(buildNullString('TEXB0003'));
  const imgMeta = Buffer.alloc(12);
  imgMeta.writeInt32LE(1, 0);
  imgMeta.writeInt32LE(13, 4); // FIF_PNG
  imgMeta.writeInt32LE(1, 8);
  header.push(imgMeta);
  const mipMeta = Buffer.alloc(20);
  mipMeta.writeInt32LE(width, 0);
  mipMeta.writeInt32LE(height, 4);
  mipMeta.writeInt32LE(0, 8);
  mipMeta.writeInt32LE(0, 12);
  mipMeta.writeInt32LE(pngPayload.length, 16);
  header.push(mipMeta, pngPayload);
  return Buffer.concat(header);
}

test('Antigravity 2.41.1+ fresh conversation binds archive lane and archives cleanly upon RUN_STATE_IDLE', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-241-archive-'));
  try {
    const stateDir = path.join(tmp, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const convId = '24112411-aaaa-4bbb-8ccc-1234567890ab';
    const rpcLog = [];
    let getConvCalls = 0;

    const mockFetch = async (url, init = {}) => {
      const u = String(url);
      const body = init.body ? JSON.parse(String(init.body)) : {};
      const method = u.split('/').pop();
      rpcLog.push({ method, body });

      const jsonResp = (obj) => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify(obj),
        json: async () => obj,
      });

      if (method === 'GetMcpServerStates') {
        return jsonResp({
          states: [{ serverName: 'agy-hakimipara_onebot', status: 'MCP_SERVER_STATUS_READY', tools: [{ name: 'qq_send_message' }] }],
        });
      }
      if (method === 'GetCascadeModelConfigData') {
        return jsonResp({
          clientModelConfigs: [{ modelOrAlias: { model: 'flash' }, label: 'Flash' }],
        });
      }
      if (method === 'CreateConversation') {
        return jsonResp({
          conversation: { id: convId, annotations: { title: body.title || '' }, state: { runState: 'RUN_STATE_RUNNING' } },
        });
      }
      if (method === 'GetConversation') {
        getConvCalls += 1;
        const idle = getConvCalls >= 2;
        return jsonResp({
          conversation: {
            id: convId,
            annotations: { title: '[QQ猫猫] qq:group:10001' },
            state: { runState: idle ? 'RUN_STATE_IDLE' : 'RUN_STATE_RUNNING' },
          },
        });
      }
      if (method === 'GetCascadeTrajectory') {
        return jsonResp({
          trajectory: {
            steps: [
              { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ text: 'hi' }] } },
              ...(getConvCalls >= 2 ? [{
                type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
                plannerResponse: { modifiedResponse: '<cat-reply seq="1">喵</cat-reply>' },
              }] : []),
            ],
          },
        });
      }
      if (method === 'UpdateConversation') {
        return jsonResp({
          conversation: { id: convId, annotations: body.annotations || {} },
        });
      }
      return jsonResp({});
    };

    const res = await executeClientLsTurn({
      workspaceDir: tmp,
      stateDir,
      homeDir: tmp,
      conversationId: '',
      sessionKey: 'qq:group:10001',
      model: 'flash',
      promptText: '【会话令牌】tok\n你好',
      pollIntervalMs: 10,
      approvalCheckIntervalMs: 10,
      fetchImpl: mockFetch,
      endpointOverride: {
        address: '127.0.0.1:59999',
        csrfToken: 'csrf-test',
        lsVersion: '2.41.1',
        product: 'antigravity',
        source: 'daemon-hub',
      },
    });

    assert.equal(res.conversationId, convId);
    const updateCalls = rpcLog.filter((r) => r.method === 'UpdateConversation');
    assert.equal(updateCalls.length, 1, 'Fresh 2.41.1 conversation must emit UpdateConversation(archived=true) once after IDLE');
    assert.equal(updateCalls[0].body?.conversationId, convId);
    assert.equal(updateCalls[0].body?.annotations?.archived, true);

    const firstUpdateIdx = rpcLog.findIndex((r) => r.method === 'UpdateConversation');
    const lastGetConvIdx = rpcLog.map((r) => r.method).lastIndexOf('GetConversation');
    assert.ok(firstUpdateIdx > lastGetConvIdx, '2.41.1 archive RPC must occur strictly after RUN_STATE_IDLE is observed');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Offloaded MCP vision guidance (guidedWake, qq_get_message_images, fact-check) and cache poisoning guard', () => {
  const sample = '【会话令牌】tok-sample\n\n用户消息：看看图';
  const guidedFirst = buildFirstTurnSystemEnvelope('', sample, { guidedWake: true });
  const guidedFollow = buildFollowUpEnvelope(sample, { guidedWake: true });
  assert.ok(guidedFirst.includes('qq_get_message_images') && guidedFirst.includes('read_file') && guidedFirst.includes('media_*'));
  assert.ok(guidedFollow.includes('qq_get_message_images') && guidedFollow.includes('read_file') && guidedFollow.includes('media_*'));

  const mcpSrc = fs.readFileSync(path.join(ROOT, 'src', 'mcp-onebot-safe.js'), 'utf8');
  assert.ok(mcpSrc.includes('【读图必检】'), 'qq_get_message_images header must warn about offloaded media_*');
  assert.ok(mcpSrc.includes('Resource offloaded to'), 'qq_get_message_images header must reference Resource offloaded to');
  assert.ok(mcpSrc.includes('media_${validImageCount}'), 'selfReferenceImage note must clarify media_0..media_N indexing');

  const fcDir = buildFactCheckDirective({
    mode: 'manual',
    sender: '群友A',
    hasMedia: true,
    quotedTarget: { messageId: '101', imageMessageId: '101', hasMedia: true, forwardIds: [] },
  });
  assert.ok(fcDir.includes('Resource offloaded to') && fcDir.includes('read_file') && fcDir.includes('盲猜'));

  // Fact-check 24h cache poisoning guard scenarios
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-fc-guard-'));
  try {
    const store = createFactCheckStore(tmp);
    const pendingMap = new Map();

    // Case A: Media fact-check offloaded by host, model SKIPS read_file -> MUST NOT cache
    const fcBlind = { fingerprint: 'media:aaa', mode: 'manual', preview: '[图片]', hasMedia: true, turnActive: true };
    pendingMap.set('qq:group:1', fcBlind);
    observeFactCheckToolResult(fcBlind, 'qq_get_message_images', 'c1', {
      isError: false,
      outputText: '消息 101 的媒体内容\n[Resource offloaded to file:///tmp/steps/7/media_0.jpg]',
    });
    fcBlind.deferredSave = { fingerprint: 'media:aaa', sessionKey: 'qq:group:1', mode: 'manual', reply: '🔍【基米求真】❌ 谣言' };
    const blindRes = finalizeDeferredFactCheckCache(pendingMap, 'qq:group:1', store);
    assert.equal(blindRes.saved, false);
    assert.equal(blindRes.reason, 'offloaded_media_unread');
    assert.equal(store.lookupCache('media:aaa', 24), null, 'Blind offloaded verdict must never poison 24h cache');

    // Case B: Media fact-check never fetched OR read -> MUST NOT cache
    assert.deepEqual(evaluateFactCheckCacheEligibility({ hasMedia: true }), { allow: false, reason: 'media_not_inspected' });

    // Case C: Media fact-check offloaded AND read_file succeeded on media_0.jpg -> MUST cache
    const fcRead = { fingerprint: 'media:bbb', mode: 'manual', preview: '[图片]', hasMedia: true, turnActive: true };
    pendingMap.set('qq:group:2', fcRead);
    observeFactCheckToolResult(fcRead, 'qq_get_message_images', 'c2', {
      isError: false,
      outputText: '[Resource offloaded to file:///tmp/steps/8/media_0.jpg]',
    });
    observeFactCheckToolCall(fcRead, 'read_file', 'c3', { Path: '/tmp/brain/conv/.system_generated/steps/8/media_0.jpg' });
    observeFactCheckToolResult(fcRead, 'read_file', 'c3', { isError: false, outputText: 'image loaded' });
    fcRead.deferredSave = { fingerprint: 'media:bbb', sessionKey: 'qq:group:2', mode: 'manual', reply: '🔍【基米求真】✅ 属实' };
    const readRes = finalizeDeferredFactCheckCache(pendingMap, 'qq:group:2', store);
    assert.equal(readRes.saved, true);
    assert.equal(readRes.reason, 'media_read');
    assert.ok(store.lookupCache('media:bbb', 24), 'Verified read_file verdict must be cached');

    // Case D: Inline (non-offloaded) backend -> MUST cache
    assert.deepEqual(
      evaluateFactCheckCacheEligibility({ hasMedia: true, mediaFetched: true, mediaOffloaded: false }),
      { allow: true, reason: 'media_inline' },
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // guard-hook.mjs: allow generate_image ImagePaths on current-conv offloaded media_*, deny cross-conv & logs
  const convA = '11111111-2222-3333-4444-555555555555';
  const convB = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const ownOffloaded = path.join(os.homedir(), '.gemini', 'antigravity', 'brain', convA, '.system_generated', 'steps', '12', 'media_0.jpg');
  const crossOffloaded = path.join(os.homedir(), '.gemini', 'antigravity', 'brain', convB, '.system_generated', 'steps', '12', 'media_0.jpg');
  const ownLog = path.join(os.homedir(), '.gemini', 'antigravity', 'brain', convA, '.system_generated', 'logs', 'transcript.jsonl');

  assert.equal(guardDecide({ conversationId: convA, toolCall: { name: 'generate_image', args: { Prompt: 'edit', ImagePaths: [ownOffloaded] } } }).decision, 'allow');
  assert.equal(guardDecide({ conversationId: convA, toolCall: { name: 'generate_image', args: { Prompt: 'edit', ImagePaths: [crossOffloaded] } } }).decision, 'deny');
  assert.equal(guardDecide({ conversationId: convA, toolCall: { name: 'generate_image', args: { Prompt: 'edit', ImagePaths: [ownLog] } } }).decision, 'deny');
});

test('Theme CSS --btn-* token decoupling (0-0-1 specificity) & Wallpaper modal volume slider fix', () => {
  const baseCss = fs.readFileSync(path.join(ROOT, 'public', 'styles', 'base.css'), 'utf8');
  const lgCss = fs.readFileSync(path.join(ROOT, 'public', 'styles', 'liquid-glass.css'), 'utf8');
  const gdCss = fs.readFileSync(path.join(ROOT, 'public', 'styles', 'google-dark.css'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'public', 'console.html'), 'utf8');
  const wpJs = fs.readFileSync(path.join(ROOT, 'public', 'views', 'wallpaper-prism.js'), 'utf8');

  checkBalancedBraces(baseCss, 'base.css');
  checkBalancedBraces(lgCss, 'liquid-glass.css');
  checkBalancedBraces(gdCss, 'google-dark.css');

  // Token-driven (0,0,1) button architecture prevents theme-level button overrides from crushing .wp-card etc.
  assert.ok(baseCss.includes('border-radius: var(--btn-radius, var(--radius-sm))'));
  assert.ok(baseCss.includes('button:where(:hover:not(:disabled))'));
  assert.ok(lgCss.includes('--btn-radius: 999px;'));
  assert.ok(lgCss.includes('button:where(:hover:not(:disabled))'));
  assert.ok(gdCss.includes('html[data-theme-variant^="google-"] {\n    --btn-radius: 999px;') || gdCss.includes('html[data-theme-variant^="google-"] {\r\n    --btn-radius: 999px;'));
  assert.equal(
    /html\[data-theme\]\[data-theme-variant\^="google-"\]\s+button\s*,/.test(gdCss),
    false,
    'google-dark.css must not use high-specificity blanket button selector that crushes .wp-card to circles',
  );

  // Volume slider: explicit flex/width on .lg-lens-slider wrapper + div container + setLgSliderPct sync
  assert.ok(html.includes('<div class="wp-foot-item wp-vol-wrap">'));
  assert.ok(html.includes('<label for="wpVolumeRange">音量</label>'));
  assert.ok(baseCss.includes('.wp-vol-wrap .lg-lens-slider'));
  assert.ok(lgCss.includes('min-width: 72px;'));
  assert.ok(wpJs.includes('setLgSliderPct(volumeRange)'));
  assert.ok(wpJs.includes('upgradeLgGlassSliders(modal)'));
});

test('Wallpaper Engine 3D perspective scene fallback, ent.length fix, LRU pruning, memoization & Web audio shim', () => {
  const wpEngineSrc = fs.readFileSync(path.join(ROOT, 'src', 'wallpaper-engine.js'), 'utf8');
  assert.ok(
    wpEngineSrc.includes("decoded.kind === 'encoded' ? (decoded.buffer?.length || 0) : (ent.length || 0)"),
    'wallpaper-engine.js must use ent.length rather than undefined ent.size for PKG texture scoring',
  );

  const wpJs = fs.readFileSync(path.join(ROOT, 'public', 'views', 'wallpaper-prism.js'), 'utf8');
  assert.ok(wpJs.includes('__catRestoreStaticCustomBg'), 'deactivating dynamic wallpaper should restore static custom bg or clear cleanly');
  assert.ok(wpJs.includes('hakimi-wp-control'), 'wallpaper-prism.js must sync mute/volume/pause to Web wallpapers via postMessage');
  assert.ok(wpJs.includes('revokeOrphanObjectUrl'), 'wallpaper-prism.js must revoke orphaned blob URLs on superseded renders');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-wp-3d-'));
  try {
    // 1. 3D perspective scene (no orthogonalprojection + 3D model meshes + tiny 2D HUD icons + solid UV texture)
    const projDir = path.join(tmp, 'scene3d');
    const cacheDir = path.join(tmp, 'cache');
    fs.mkdirSync(projDir, { recursive: true });
    const previewAbs = path.join(projDir, 'preview.jpg');
    fs.writeFileSync(previewAbs, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]));

    const hudRgba = Buffer.alloc(16 * 16 * 4, 0);
    hudRgba[0] = 255; hudRgba[1] = 255; hudRgba[2] = 255; hudRgba[3] = 255; // tiny white icon pixel
    const hudPng = encodeRgbaToPng(hudRgba, 16, 16);

    const uvRgba = Buffer.alloc(32 * 32 * 4, 0xff); // fake 3D planet equirectangular albedo
    const uvPng = encodeRgbaToPng(uvRgba, 32, 32);

    const pkgAbs = path.join(projDir, 'scene.pkg');
    fs.writeFileSync(pkgAbs, buildPkgBuffer([
      {
        path: 'scene.json',
        data: JSON.stringify({
          general: { clearcolor: '0 0 0' },
          objects: [
            { id: 1, model: 'models/planet_sphere.json', visible: true },
            { id: 2, image: 'models/hud_icon_1.json', visible: true },
            { id: 3, image: 'models/hud_icon_2.json', visible: true },
          ],
        }),
      },
      { path: 'models/hud_icon_1.json', data: JSON.stringify({ material: 'materials/hud_1.json' }) },
      { path: 'models/hud_icon_2.json', data: JSON.stringify({ material: 'materials/hud_2.json' }) },
      { path: 'materials/hud_1.json', data: JSON.stringify({ passes: [{ textures: ['hud_1'] }] }) },
      { path: 'materials/hud_2.json', data: JSON.stringify({ passes: [{ textures: ['hud_2'] }] }) },
      { path: 'materials/hud_1.tex', data: buildTexV3Png(16, 16, hudPng) },
      { path: 'materials/hud_2.tex', data: buildTexV3Png(16, 16, hudPng) },
      { path: 'materials/planet_albedo.tex', data: buildTexV3Png(32, 32, uvPng) },
    ]));

    const item = { _fs: { projectDir: projDir, previewAbs, scenePkgAbs: pkgAbs } };
    const r1 = resolveScenePrimaryMedia(item, cacheDir);
    assert.equal(r1?.filePath, previewAbs, '3D perspective scene must fall back to preview.jpg rather than blank HUD PNG or 3D UV texture');
    const r2 = resolveScenePrimaryMedia(item, cacheDir);
    assert.equal(r2?.filePath, previewAbs, 'Memoized 3D fallback must return identically without breaking');

    // 2. LRU cache pruning
    const pruneDir = path.join(tmp, 'prune');
    fs.mkdirSync(pruneDir, { recursive: true });
    for (let i = 0; i < 5; i += 1) {
      const f = path.join(pruneDir, `scene_item_${i}.png`);
      fs.writeFileSync(f, Buffer.alloc(1024, i));
      const t = new Date(Date.now() - (5 - i) * 10_000);
      fs.utimesSync(f, t, t);
    }
    const keepOldest = path.join(pruneDir, 'scene_item_0.png');
    const pruned = pruneWallpaperCacheDir(pruneDir, { keepPath: keepOldest, maxFiles: 2, maxTotalBytes: 100 * 1024 });
    assert.equal(pruned.removed, 3);
    assert.equal(pruned.remaining, 2);
    assert.ok(fs.existsSync(keepOldest), 'keepPath must never be evicted');
    assert.ok(fs.existsSync(path.join(pruneDir, 'scene_item_4.png')), 'most recent file should remain');

    // 3. Web wallpaper shim contains hakimi-wp-control postMessage handler & setPaused bridge
    const webDir = path.join(tmp, 'web');
    fs.mkdirSync(webDir, { recursive: true });
    const webHtmlAbs = path.join(webDir, 'index.html');
    fs.writeFileSync(webHtmlAbs, '<!doctype html><html><head></head><body><audio></audio></body></html>', 'utf8');
    const bundled = bundleWebWallpaperHtml({
      kind: 'web',
      wireProps: {},
      _fs: { projectDir: webDir, primaryAbs: webHtmlAbs },
    });
    assert.ok(bundled.includes('hakimi-wp-control'));
    assert.ok(bundled.includes('wallpaperPropertyListener.setPaused'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
