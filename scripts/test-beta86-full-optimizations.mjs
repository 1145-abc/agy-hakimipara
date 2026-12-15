#!/usr/bin/env node
import { fileURLToPath as __shimFileUrl } from 'node:url';
import { dirname as __shimDir, resolve as __shimResolve } from 'node:path';
import { installSplitSourceTestShim as __installSplitShim } from './helpers/split-source-test-shim.mjs';
__installSplitShim(__shimResolve(__shimDir(__shimFileUrl(import.meta.url)), '..'));
/**
 * v3.5.0-beta.86 全量缺陷修复与架构瘦身专项回归测试 (scripts/test-beta86-full-optimizations.mjs)
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createUsageAndSystemRoutes } from '../src/routes/usage-and-system.js';
import {
  DEFAULT_PRICE_TABLE,
  GOOGLE_OFFICIAL_PRICE_TABLE,
  normalizePriceModelKey,
  normalizeUsage,
  priceUsage,
} from '../src/model-prices.js';
import { createExtensionManager } from '../src/extensions-loader.js';
import { buildExtensionScaffoldFiles } from '../src/extension-scaffold-templates.js';
import { resolveEffectiveSemanticAuxConfig } from '../src/bridge/aux-runtime-wiring.js';
import { buildMcpConsoleHtml, getConsoleUiHash, readConsoleDiskFingerprint } from '../src/mcp-console-app.js';
import {
  decodePngToRgba,
  encodeRgbaToPng,
  resolveScenePrimaryMedia,
} from '../src/wallpaper-engine.js';
import * as agyClientMod from '../src/agy-client.js';
import * as memorySqliteMod from '../src/memory-sqlite.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function countFileLines(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath)).toString('utf8').split('\n').length;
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

function buildTexV3Buffer({ format = 0, width = 16, height = 16, payload }) {
  const ints7 = Buffer.alloc(28);
  ints7.writeInt32LE(format, 0);
  ints7.writeInt32LE(0, 4);
  ints7.writeInt32LE(width, 8);
  ints7.writeInt32LE(height, 12);
  ints7.writeInt32LE(width, 16);
  ints7.writeInt32LE(height, 20);
  ints7.writeInt32LE(0, 24);

  const imgMeta = Buffer.alloc(12);
  imgMeta.writeInt32LE(1, 0);
  imgMeta.writeInt32LE(-1, 4);
  imgMeta.writeInt32LE(1, 8);

  const mipMeta = Buffer.alloc(20);
  mipMeta.writeInt32LE(width, 0);
  mipMeta.writeInt32LE(height, 4);
  mipMeta.writeInt32LE(0, 8);
  mipMeta.writeInt32LE(0, 12);
  mipMeta.writeInt32LE(payload.length, 16);

  return Buffer.concat([
    buildNullString('TEXV0005'),
    buildNullString('TEXI0001'),
    ints7,
    buildNullString('TEXB0003'),
    imgMeta,
    mipMeta,
    payload,
  ]);
}

test('1. update-apply 路由：400 参数校验失败不锁死 __qqCatUpdateBusy，异步/同步释放语义正确', async () => {
  globalThis.__qqCatUpdateBusy = false;
  globalThis.__qqCatUpdateJob = null;

  let exitScheduled = false;
  const routes = createUsageAndSystemRoutes({
    getCfg: () => ({}),
    ROOT,
    CODE_ROOT: ROOT,
    PROCESS_BOOT_ID: 'boot-test-1',
    STATE_DIR: os.tmpdir(),
    tokenLedger: null,
    socialMemory: null,
    getSqliteMemory: () => null,
    getAgy: () => null,
    getMcpTransportMode: () => 'stdio',
    getRecentLogs: () => [],
    getInstalledPluginDir: () => os.tmpdir(),
    backupUserDataBeforeUpdate: () => {},
    performOnlineUpdate: async () => ({
      ok: true,
      updated: true,
      current: { version: '3.5.0-beta.86', shortSha: '8600abc' },
    }),
    appendActivity: () => {},
    saveState: () => {},
    saveSocialV2State: () => {},
    releaseLock: () => {},
    saveConfig: () => {},
    log: () => {},
    onBeforeUpdateExit: async () => {
      exitScheduled = true;
    },
  });

  async function callApply(body) {
    const fakeUrl = { pathname: '/api/system/update-apply', searchParams: new URLSearchParams() };
    let codeOut = 200;
    let payloadOut = null;
    const handled = await routes({ method: 'POST', headers: {} }, {}, fakeUrl, {
      readBody: async () => body,
      sendJson: (payload, code = 200) => {
        codeOut = code;
        payloadOut = payload;
      },
    });
    return { handled, status: codeOut, json: payloadOut };
  }

  try {
    const badChan = await callApply({ channel: 'invalid-channel' });
    assert.equal(badChan.status, 400);
    assert.equal(globalThis.__qqCatUpdateBusy, false, '400 channel 校验失败后必须释放 __qqCatUpdateBusy');

    const badBranch = await callApply({ channel: 'beta', branch: 'beta;whoami' });
    assert.equal(badBranch.status, 400);
    assert.equal(globalThis.__qqCatUpdateBusy, false, '400 branch 校验失败后必须释放 __qqCatUpdateBusy');

    const noRestart = await callApply({ channel: 'beta', async: true, restart: false });
    assert.equal(noRestart.status, 200);
    assert.equal(noRestart.json.accepted, true);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(globalThis.__qqCatUpdateBusy, false, '无需重启的更新任务结束后应正常解锁');
    assert.equal(exitScheduled, false);

    const syncNoRestart = await callApply({ channel: 'stable', async: false, restart: false });
    assert.equal(syncNoRestart.status, 200);
    assert.equal(syncNoRestart.json.ok, true);
    assert.equal(globalThis.__qqCatUpdateBusy, false);
  } finally {
    globalThis.__qqCatUpdateBusy = false;
    globalThis.__qqCatUpdateJob = null;
  }
});

test('2. 隐私扫描门禁与核心架构行数红线全面达标', () => {
  const scanOut = execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'privacy-scan.mjs')], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.ok(scanOut.includes('未发现敏感信息'), `privacy-scan 应零误报通过，实际输出: ${scanOut}`);

  const bridgeLines = countFileLines('src/bridge.js');
  const extLoaderLines = countFileLines('src/extensions-loader.js');
  const cssLines = countFileLines('public/styles/liquid-glass.css');
  const agyClientLines = countFileLines('src/agy-client.js');
  const memSqliteLines = countFileLines('src/memory-sqlite.js');

  assert.ok(bridgeLines < 2000, `src/bridge.js 行数 (${bridgeLines}) 必须严格 < 2000`);
  assert.ok(extLoaderLines < 2000, `src/extensions-loader.js 行数 (${extLoaderLines}) 必须 < 2000`);
  assert.ok(cssLines <= 9000, `public/styles/liquid-glass.css 行数 (${cssLines}) 必须 <= 9000`);
  assert.ok(agyClientLines < 4400, `src/agy-client.js 拆分后行数 (${agyClientLines}) 应显著低于原 5180 行`);
  assert.ok(memSqliteLines < 7400, `src/memory-sqlite.js 拆分后行数 (${memSqliteLines}) 应显著低于原 8107 行`);
});

test('3. 扩展热监听 pauseWatch/resumeWatch 冷却窗口与脚手架模板独立模块', async () => {
  const files = buildExtensionScaffoldFiles({
    cleanId: 'hello-cat-tool',
    cleanName: '猫猫测试扩展',
    cleanDesc: '测试脚手架生成',
    cleanAuthor: 'tester',
    modNorm: { module: 'chat', moduleLabel: '聊天增强' },
  });
  assert.ok(files && typeof files === 'object' && Object.keys(files).length > 0, '独立模板模块应生成完整扩展脚手架文件');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-ext-watch-'));
  const extDir = path.join(tmp, 'extensions');
  fs.mkdirSync(extDir, { recursive: true });
  const modFile = path.join(extDir, 'cool-mod.mjs');
  fs.writeFileSync(modFile, "export default { id: 'cool-mod', name: 'Cool Mod v1', commands: { '/cool': () => ({ handled: true, reply: 'v1' }) } };", 'utf8');

  const mgr = createExtensionManager({
    stateDir: tmp,
    extensionsDir: extDir,
    sandbox: false,
    log: () => {},
  });

  try {
    await mgr.init();
    assert.equal((await mgr.runCommand('/cool')).reply, 'v1');
    // 等待 macOS FSEvents 清空建目录残余事件后再挂载 watcher
    await new Promise((r) => setTimeout(r, 120));
    mgr.startWatch();
    await new Promise((r) => setTimeout(r, 80));

    // 模拟 API 内部写入 cool-mod.mjs 后立即 resumeWatch()：320ms 冷却期内迟到的 fs.watch 尾包必须被抑制（不自动重载成 v2）
    mgr.pauseWatch('cool-mod');
    fs.writeFileSync(modFile, "export default { id: 'cool-mod', name: 'Cool Mod v2', commands: { '/cool': () => ({ handled: true, reply: 'v2' }) } };", 'utf8');
    mgr.resumeWatch();

    await new Promise((r) => setTimeout(r, 260));
    assert.equal((await mgr.runCommand('/cool')).reply, 'v1', 'pauseWatch/resumeWatch 冷却窗口内迟到 fs.watch 事件不得触发意外自动重载');
  } finally {
    await mgr.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('4. 外部 OpenAI 兼容与 Gemini 2.5 官方模型价目表精确计价（零估算兜底）', () => {
  assert.equal(normalizePriceModelKey('models/gemini-2.5-flash-001'), 'gemini-2.5-flash');
  assert.equal(normalizePriceModelKey('models/gemini-2.5-pro-preview-05-06'), 'gemini-2.5-pro');
  assert.equal(normalizePriceModelKey('openai/gpt-4o-mini-2024-07-18'), 'gpt-4o-mini');
  assert.equal(normalizePriceModelKey('anthropic/claude-3-7-sonnet-latest'), 'claude-3-7-sonnet');

  const buckets = normalizeUsage({
    inputTokens: 100_000,
    outputTokens: 20_000,
    cacheReadTokens: 50_000,
  });

  for (const dsModel of ['deepseek-chat', 'deepseek-reasoner']) {
    const cnyRes = priceUsage(buckets, { model: dsModel, at: Date.now(), table: DEFAULT_PRICE_TABLE });
    assert.equal(cnyRes.rates.estimated, false, `CNY 价目表应精确命中 ${dsModel}`);
    assert.ok(cnyRes.cost.total > 0);
  }

  for (const modelId of [
    'deepseek-chat',
    'deepseek-reasoner',
    'gpt-4o',
    'openai/gpt-4o-mini-2024-07-18',
    'gpt-4.1',
    'gpt-4.1-mini',
    'gpt-4.1-nano',
    'models/gemini-2.5-pro-preview-05-06',
    'models/gemini-2.5-flash-001',
    'gemini-2.5-flash-lite',
    'gemini-2.0-flash',
    'claude-3-7-sonnet-latest',
    'claude-sonnet-4-5-20250929',
  ]) {
    const usdRes = priceUsage(buckets, { model: modelId, at: Date.now(), table: GOOGLE_OFFICIAL_PRICE_TABLE });
    assert.equal(usdRes.rates.estimated, false, `USD 官方价目表应精确命中 ${modelId}`);
    assert.ok(usdRes.cost.total > 0, `模型 ${modelId} 应计算出正数 USD 成本`);
  }
});

test('5. semanticAux 自动复用 agy.externalApi 凭据 + MCP 控制台指纹缓存命中', () => {
  const inheritedOpenAi = resolveEffectiveSemanticAuxConfig({
    semanticAux: { enabled: true },
    agy: {
      backendMode: 'openai-compat',
      externalApi: {
        openaiApiKey: 'mock-key-1',
        openaiModel: 'deepseek-chat',
      },
    },
  });
  assert.equal(inheritedOpenAi.apiKey, 'mock-key-1');
  assert.ok(inheritedOpenAi.baseUrl.endsWith('/v1'));
  assert.equal(inheritedOpenAi.chatModel, 'deepseek-chat');

  const inheritedGemini = resolveEffectiveSemanticAuxConfig({
    semanticAux: { enabled: true, chatProvider: 'openai-compat' },
    agy: {
      backendMode: 'gemini-api',
      externalApi: {
        geminiApiKey: 'mock-key-2',
        geminiModel: 'gemini-2.5-flash',
      },
    },
  });
  assert.equal(inheritedGemini.chatProvider, 'antigravity');

  const h1 = getConsoleUiHash();
  const t0 = performance.now();
  const h2 = getConsoleUiHash();
  const elapsedMs = performance.now() - t0;
  assert.equal(h1, h2);
  assert.match(h1, /^[0-9a-f]{8,16}$/);
  assert.ok(elapsedMs < 35, `命中 stat 签名缓存的 getConsoleUiHash 应极速返回 (<35ms)，实际 ${elapsedMs.toFixed(2)}ms`);

  const pkgVer = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  assert.equal(readConsoleDiskFingerprint(ROOT).version, pkgVer);
  const html = buildMcpConsoleHtml();
  assert.ok(html.includes('猫的记忆'), 'MCP 单文件控制台必须包含“猫的记忆”品牌标识');
});

test('6. Issue #55 根治验证：多图层 Scene 壁纸（纯色天幕 + 中景山脉 + 半透明前景角色 + 隐藏层过滤）纯 JS RGBA 合成', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-scene-comp-'));
  try {
    const projDir = path.join(tmp, 'multi_scene');
    const cacheDir = path.join(tmp, 'cache');
    fs.mkdirSync(projDir, { recursive: true });

    const groundRgba = Buffer.alloc(16 * 16 * 4, 0);
    for (let y = 8; y < 16; y += 1) {
      for (let x = 0; x < 16; x += 1) {
        const idx = (y * 16 + x) * 4;
        groundRgba[idx] = 40;
        groundRgba[idx + 1] = 180;
        groundRgba[idx + 2] = 90;
        groundRgba[idx + 3] = 255;
      }
    }

    const charRgba = Buffer.alloc(16 * 16 * 4, 0);
    for (let y = 4; y < 12; y += 1) {
      for (let x = 5; x < 11; x += 1) {
        const idx = (y * 16 + x) * 4;
        charRgba[idx] = 240;
        charRgba[idx + 1] = 100;
        charRgba[idx + 2] = 120;
        charRgba[idx + 3] = 255;
      }
    }
    const charPng = encodeRgbaToPng(charRgba, 16, 16);

    const hiddenRgba = Buffer.alloc(16 * 16 * 4, 255);
    for (let i = 0; i < hiddenRgba.length; i += 4) {
      hiddenRgba[i] = 255;
      hiddenRgba[i + 1] = 255;
      hiddenRgba[i + 2] = 0;
      hiddenRgba[i + 3] = 255;
    }

    const sceneJson = {
      general: {
        clearcolor: '0.1 0.2 0.4',
        orthogonalprojection: { width: 16, height: 16 },
      },
      objects: [
        { id: 1, image: 'models/util/solidlayer.json', visible: true, color: '0.1 0.2 0.4', alpha: 1 },
        { id: 2, image: 'models/ground.json', visible: true, origin: '8 8 0', scale: '1 1 1', alpha: 1 },
        { id: 3, image: 'models/character.json', visible: true, origin: '8 8 0', scale: '1 1 1', alpha: 1 },
        { id: 4, image: 'models/hidden_debug.json', visible: false, origin: '8 8 0', scale: '1 1 1', alpha: 1 },
      ],
    };

    const pkgBuf = buildPkgBuffer([
      { path: 'scene.json', data: JSON.stringify(sceneJson) },
      { path: 'models/ground.json', data: JSON.stringify({ material: 'materials/ground.json', width: 16, height: 16 }) },
      { path: 'materials/ground.json', data: JSON.stringify({ passes: [{ blending: 'translucent', textures: ['ground'] }] }) },
      { path: 'materials/ground.tex', data: buildTexV3Buffer({ format: 0, width: 16, height: 16, payload: groundRgba }) },
      { path: 'models/character.json', data: JSON.stringify({ material: 'materials/character.json', width: 16, height: 16 }) },
      { path: 'materials/character.json', data: JSON.stringify({ passes: [{ blending: 'translucent', textures: ['character'] }] }) },
      { path: 'materials/character.tex', data: buildTexV3Buffer({ format: 0, width: 16, height: 16, payload: charPng }) },
      { path: 'models/hidden_debug.json', data: JSON.stringify({ material: 'materials/hidden_debug.json', width: 16, height: 16 }) },
      { path: 'materials/hidden_debug.json', data: JSON.stringify({ passes: [{ blending: 'normal', textures: ['hidden_debug'] }] }) },
      { path: 'materials/hidden_debug.tex', data: buildTexV3Buffer({ format: 0, width: 16, height: 16, payload: hiddenRgba }) },
    ]);

    const pkgAbs = path.join(projDir, 'scene.pkg');
    fs.writeFileSync(pkgAbs, pkgBuf);

    const fakePreview = path.join(projDir, 'preview.jpg');
    fs.writeFileSync(fakePreview, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

    const resolved = resolveScenePrimaryMedia({
      _fs: { projectDir: projDir, previewAbs: fakePreview, scenePkgAbs: pkgAbs },
    }, cacheDir);

    assert.ok(resolved && resolved.filePath !== fakePreview, '多图层 Scene 应产出合成 PNG 而非退回缩略预览图');
    assert.equal(resolved.mime, 'image/png');

    const decodedOut = decodePngToRgba(fs.readFileSync(resolved.filePath));
    assert.ok(decodedOut);
    assert.equal(decodedOut.width, 16);
    assert.equal(decodedOut.height, 16);

    const pixelAt = (x, y) => {
      const o = (y * 16 + x) * 4;
      return [decodedOut.rgba[o], decodedOut.rgba[o + 1], decodedOut.rgba[o + 2], decodedOut.rgba[o + 3]];
    };

    assert.deepEqual(pixelAt(1, 1), [26, 51, 102, 255]);
    assert.deepEqual(pixelAt(7, 7), [240, 100, 120, 255]);
    assert.deepEqual(pixelAt(1, 14), [40, 180, 90, 255]);
    assert.deepEqual(pixelAt(7, 10), [240, 100, 120, 255]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('7. agy-client 与 memory-sqlite 模块化拆分后公共导出 100% 兼容且猫的记忆星图/回填正常闭环', () => {
  for (const sym of [
    'AGY_BACKEND_MODES',
    'AgyApiClient',
    'buildAgyCliEnv',
    'fitPromptWithinBudget',
    'inspectBotAgyHomeCredentials',
    'pickBestAvailableAgyModel',
    'resolveEffectiveBotAgyHome',
    'summarizePromptForLivePreview',
    'syncBotAgyHomeCredentials',
  ]) {
    assert.ok(sym in agyClientMod, `src/agy-client.js 必须保持导出符号 ${sym}`);
  }

  for (const sym of [
    'MEMORY_SCHEMA_VERSION',
    'buildCjkFtsTerms',
    'cosineSimilarity',
    'createSqliteMemoryEngine',
    'extractMemberFactsFromTexts',
    'filterEventsWithAntiFeedbackFirewall',
    'passesMemoryQualityGate',
    'sanitizeDisplayName',
  ]) {
    assert.ok(sym in memorySqliteMod, `src/memory-sqlite.js 必须保持导出符号 ${sym}`);
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-mem-mod-'));
  const engine = memorySqliteMod.createSqliteMemoryEngine({ stateDir: tmp });
  try {
    const bf = engine.backfillFromSocialV2({
      'group:888001': {
        recentMessages: [
          { userId: '10001', sender: '阿猫', plain: '今晚一起打永劫无间吗', time: Date.now() - 5000 },
          { userId: '10002', sender: '阿狗', plain: '冲冲冲，我也喜欢永劫无间', time: Date.now() - 3000 },
        ],
        activeTopics: ['周末永劫无间开黑'],
      },
    });
    assert.equal(bf.skipped, false);
    assert.ok(bf.eventsAdded >= 2);

    const graph = engine.getStarMapGraph({ groupId: '888001' });
    assert.equal(graph.ok, true);
    assert.ok(graph.nodes.some((n) => n.type === 'group' && n.groupId === '888001'));
    assert.ok(graph.nodes.some((n) => n.type === 'member' && n.userId === '10001'));
  } finally {
    engine.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
