/**
 * 官方扩展表情包按需下载商店单测 (scripts/test-official-sticker-packs.mjs)
 *
 * 覆盖：
 * 1. PAX UTF-8 `.tar.gz` 归档构建与含中文/Emoji 文件名字节级无损解包；
 * 2. GET /api/stickers/official-packs、POST /install、POST /uninstall 全链路与 403 Agent 隔离；
 * 3. 安装至 USER_STICKERS_DIR 后自动索引 pack-meta.json、标记为非内置 (builtin=false) 支持单张删除与整包卸载；
 * 4. SHA-256 完整性防篡改拦截、非图片载荷拦截、写盘失败先落盘后删文件保护；
 * 5. self-updater 在线升级从旧版三包目录平滑清理已迁出的内置目录且绝不误删用户目录扩展包。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createMediaAndVoiceActions } from '../src/bridge/v2-media-and-voice-actions.js';
import {
  buildStickerPackTarGzSync,
  clearOfficialStickerCatalogCache,
  OFFICIAL_STICKER_PACKS,
} from '../src/sticker-pack-store.js';
import { createStickerLibraryRuntime } from '../src/bridge/sticker-library-runtime.js';
import { createExtensionsAndStickersRoutes } from '../src/routes/extensions-and-stickers.js';
import { extractTarGzBufferSync, performOnlineUpdate } from '../src/self-updater.js';
import { isBuiltinStickerEntry } from '../src/sticker-lib.js';

const TINY_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

test('StickerStore-1: 内置核心仅保留 hakimi (64张)，且官方商店清单内置精确 SHA-256 指纹', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const builtinDir = path.join(repoRoot, 'assets', 'stickers');
  const subDirs = fs.readdirSync(builtinDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
  assert.deepEqual(subDirs, ['hakimi'], '主分支 assets/stickers 应仅保留轻量核心 hakimi 目录');

  const hakimiPngs = fs.readdirSync(path.join(builtinDir, 'hakimi')).filter((f) => f.endsWith('.png'));
  assert.equal(hakimiPngs.length, 64);

  assert.equal(OFFICIAL_STICKER_PACKS.length, 2);
  for (const pack of OFFICIAL_STICKER_PACKS) {
    assert.match(pack.sha256, /^[0-9a-f]{64}$/, `${pack.id} 必须配置 64 位 SHA-256 校验值`);
    assert.ok(pack.archiveBytes > 1_000_000, `${pack.id} archiveBytes 应为真实归档字节数`);
  }
});

test('StickerStore-2: PAX UTF-8 tar.gz 构建、下载安装、pack-meta 自动索引、SHA-256 防篡改与一键卸载', async () => {
  clearOfficialStickerCatalogCache();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-pack-store-'));
  try {
    const srcPackDir = path.join(tmpDir, 'mock-neko-src');
    const builtinDir = path.join(tmpDir, 'builtin-stickers');
    const userDir = path.join(tmpDir, 'user-stickers');
    const stickerStoreFile = path.join(tmpDir, 'state', 'stickers.json');
    fs.mkdirSync(path.join(builtinDir, 'hakimi'), { recursive: true });
    fs.writeFileSync(path.join(builtinDir, 'hakimi', '01_元气招手_😄.png'), TINY_PNG);
    fs.writeFileSync(
      path.join(builtinDir, 'hakimi', 'pack-meta.json'),
      JSON.stringify({
        id: 'hakimi',
        name: '哈基米',
        version: '1.0.0',
        items: { '01_元气招手_😄.png': { desc: '元气招手', tags: ['哈基米', '你好'], usage: '开场打招呼' } },
      }),
      'utf8',
    );

    fs.mkdirSync(srcPackDir, { recursive: true });
    fs.writeFileSync(path.join(srcPackDir, '01_猫娘捧心_💖.png'), TINY_PNG);
    fs.writeFileSync(path.join(srcPackDir, '02_猫娘敲代码…！.png'), TINY_PNG);
    fs.writeFileSync(path.join(srcPackDir, 'LICENSE'), 'MIT License\n', 'utf8');
    fs.writeFileSync(
      path.join(srcPackDir, 'pack-meta.json'),
      JSON.stringify({
        id: 'gemini-neko',
        name: 'Gemini猫娘',
        version: '2.3.0',
        count: 2,
        items: {
          '01_猫娘捧心_💖.png': { desc: '猫娘捧心发射', tags: ['Gemini猫娘', '爱心', '贴贴'], usage: '表达喜爱与感谢' },
          '02_猫娘敲代码…！.png': { desc: '猫娘狂飙敲代码', tags: ['Gemini猫娘', '敲代码'], usage: '全力写代码' },
        },
      }),
      'utf8',
    );

    const built = buildStickerPackTarGzSync(srcPackDir, 'gemini-neko');
    assert.equal(built.imageCount, 2);
    assert.match(built.sha256, /^[0-9a-f]{64}$/);

    // 验证中文 + Emoji + 全角省略号文件名无损解包
    const roundTripDir = path.join(tmpDir, 'roundtrip');
    extractTarGzBufferSync(built.buffer, roundTripDir, { stripComponents: 1 });
    assert.equal(fs.existsSync(path.join(roundTripDir, '01_猫娘捧心_💖.png')), true);
    assert.equal(fs.existsSync(path.join(roundTripDir, '02_猫娘敲代码…！.png')), true);

    let entries = [];
    let storeWritable = true;
    const cfg = { socialV2: { sticker: { enabled: true, includeBuiltinStickers: true, disabledPacks: ['gemini-neko'] } } };
    const runtime = createStickerLibraryRuntime({
      cfg,
      stickerFile: stickerStoreFile,
      builtinStickersDir: builtinDir,
      userStickersDir: userDir,
      maxMediaBytes: 10 * 1024 * 1024,
      mediaFetchAllowPorts: [],
      getStickerEntries: () => entries,
      setStickerEntries: (next) => { entries = next; },
      isStickerStoreWritable: () => storeWritable,
      getBot: () => null,
    });
    await runtime.syncStickerLibrary(true);
    assert.equal(entries.length, 1);
    assert.equal(isBuiltinStickerEntry(entries[0]), true);

    let tamperArchive = false;
    const mockFetch = async (url) => {
      const u = String(url);
      if (u.includes('catalog.json')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            schemaVersion: 1,
            packs: [
              {
                id: 'gemini-neko',
                name: 'Gemini猫娘',
                version: '2.3.0',
                count: 2,
                archivePath: 'packs/gemini-neko.tar.gz',
                archiveBytes: built.archiveBytes,
                sha256: built.sha256,
              },
            ],
          }),
        };
      }
      if (u.includes('packs/gemini-neko.tar.gz')) {
        const payload = tamperArchive ? Buffer.concat([built.buffer, Buffer.from([0x00])]) : built.buffer;
        return {
          ok: true,
          status: 200,
          headers: new Map([['content-length', String(payload.length)]]),
          arrayBuffer: async () => payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength),
        };
      }
      return { ok: false, status: 404 };
    };

    const handler = createExtensionsAndStickersRoutes({
      getStickerEntries: () => entries,
      setStickerEntries: (next) => { entries = next; },
      commitStickerEntries: (next) => runtime.commitStickerEntries(next),
      syncStickerLibrary: (force) => runtime.syncStickerLibrary(force),
      scanLocalStickerEntries: (opts) => runtime.scanLocalStickerEntries(opts),
      saveStickerStoreSafe: () => runtime.saveStickerStoreSafe(),
      readStickerImageBuffer: (e) => runtime.readStickerImageBuffer(e),
      USER_STICKERS_DIR: userDir,
      cfg,
      officialPackFetchImpl: mockFetch,
      get stickerStoreWritable() { return storeWritable; },
    });

    const invoke = async (method, pathname, body = {}, headers = {}) => {
      let status = 200;
      let payload = null;
      const handled = await handler(
        { method, headers },
        {},
        new URL(`http://127.0.0.1:3120${pathname}`),
        {
          readBody: async () => body,
          sendJson: (p, sc = 200) => { payload = p; status = sc; },
        },
      );
      assert.equal(handled, true);
      return { status, payload };
    };

    // 1) 严禁 Agent Token 调用商店管理接口
    const blockedAgent = await invoke('GET', '/api/stickers/official-packs', {}, { 'x-agent-token': 'tok' });
    assert.equal(blockedAgent.status, 403);

    // 2) 未安装前查询商店状态
    const listBefore = await invoke('GET', '/api/stickers/official-packs?refresh=1');
    assert.equal(listBefore.status, 200);
    const nekoBefore = listBefore.payload.packs.find((p) => p.id === 'gemini-neko');
    assert.equal(nekoBefore.installed, false);

    // 3) SHA-256 篡改时拒绝解压入库且不污染 userStickersDir
    tamperArchive = true;
    const tamperedRes = await invoke('POST', '/api/stickers/official-packs/install', { packId: 'gemini-neko' });
    assert.equal(tamperedRes.status, 500);
    assert.match(tamperedRes.payload.error, /SHA-256/);
    assert.equal(fs.existsSync(path.join(userDir, 'gemini-neko')), false);

    // 4) 正常一键下载安装：自动入库、加载 pack-meta.json 精修备注/用法、解除分组禁用，且标记为非内置扩展包
    tamperArchive = false;
    const installRes = await invoke('POST', '/api/stickers/official-packs/install', { packId: 'gemini-neko' });
    assert.equal(installRes.status, 200);
    assert.equal(installRes.payload.installedCount, 2);
    assert.equal(entries.length, 3);
    assert.equal(cfg.socialV2.sticker.disabledPacks.includes('gemini-neko'), false);

    const installedHeart = entries.find((e) => e.id === 'local:gemini-neko/01_猫娘捧心_💖.png');
    assert.ok(installedHeart, '安装后应立即合并进活跃表情库');
    assert.equal(isBuiltinStickerEntry(installedHeart), false, '按需下载的扩展表情包必须为非内置 (builtin=false)');
    assert.match(installedHeart.desc, /猫娘捧心发射/);
    assert.match(installedHeart.usage, /喜爱与感谢/);
    assert.ok(installedHeart.tags.includes('贴贴'));

    // 5) 支持单张物理删除已下载的扩展表情（不会像内置表情一样只能隐藏）
    const singleDel = await invoke('POST', '/api/stickers/delete', { id: 'local:gemini-neko/02_猫娘敲代码…！.png' });
    assert.equal(singleDel.status, 200);
    assert.equal(singleDel.payload.mode, 'deleted');
    assert.equal(fs.existsSync(path.join(userDir, 'gemini-neko', '02_猫娘敲代码…！.png')), false);

    // 6) 只读降级故障时拒绝卸载且不误删磁盘文件
    storeWritable = false;
    const roUninstall = await invoke('POST', '/api/stickers/official-packs/uninstall', { packId: 'gemini-neko' });
    assert.equal(roUninstall.status, 503);
    assert.equal(fs.existsSync(path.join(userDir, 'gemini-neko', '01_猫娘捧心_💖.png')), true);

    // 7) 恢复可写后整包卸载：彻底移除目录与内存/磁盘条目，内置 hakimi 完好无损
    storeWritable = true;
    const uninstallRes = await invoke('POST', '/api/stickers/official-packs/uninstall', { packId: 'gemini-neko' });
    assert.equal(uninstallRes.status, 200);
    assert.equal(uninstallRes.payload.removedCount, 1);
    assert.equal(fs.existsSync(path.join(userDir, 'gemini-neko')), false);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].id, 'local:hakimi/01_元气招手_😄.png');

    // 8) 严禁通过商店接口卸载核心内置包 hakimi
    const forbidHakimi = await invoke('POST', '/api/stickers/official-packs/uninstall', { packId: 'hakimi' });
    assert.equal(forbidHakimi.status, 400);
  } finally {
    clearOfficialStickerCatalogCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('StickerStore-3: performOnlineUpdate 从旧版升级时自动清理插件目录内已迁出的旧表情包且支持失败原子回滚', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-upd-retire-'));
  try {
    const prodDir = path.join(tmpDir, 'prod');
    const upDir = path.join(tmpDir, 'upstream');
    const userDataDir = path.join(tmpDir, 'user-data', 'stickers', 'gemini-neko');
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(path.join(userDataDir, 'user_kept.png'), TINY_PNG);

    for (const [base, ver] of [[prodDir, '3.4.3'], [upDir, '3.4.4']]) {
      fs.mkdirSync(path.join(base, 'src'), { recursive: true });
      fs.mkdirSync(path.join(base, 'public'), { recursive: true });
      fs.mkdirSync(path.join(base, 'hooks'), { recursive: true });
      fs.mkdirSync(path.join(base, 'sidecars', 'cat_studio'), { recursive: true });
      fs.mkdirSync(path.join(base, 'assets', 'stickers', 'hakimi'), { recursive: true });
      fs.mkdirSync(path.join(base, 'node_modules', '@modelcontextprotocol', 'sdk'), { recursive: true });
      fs.writeFileSync(path.join(base, 'package.json'), JSON.stringify({
        name: 'agy-hakimipara',
        version: ver,
        dependencies: { '@modelcontextprotocol/sdk': '^1.0.0' },
      }), 'utf8');
      fs.writeFileSync(path.join(base, 'src', 'bridge.js'), `// v${ver}\n`, 'utf8');
      fs.writeFileSync(path.join(base, 'src', 'codex-imagegen.js'), '// codex\n', 'utf8');
      fs.writeFileSync(path.join(base, 'src', 'mcp-onebot-safe.js'), '// mcp\n', 'utf8');
      fs.writeFileSync(path.join(base, 'src', 'mcp-console-app.js'), '// app\n', 'utf8');
      fs.writeFileSync(path.join(base, 'sidecars', 'cat_studio', 'main.mjs'), '// sidecar\n', 'utf8');
      fs.writeFileSync(path.join(base, 'public', 'console.html'), `<h1>${ver}</h1>`, 'utf8');
      fs.writeFileSync(path.join(base, 'hooks', 'hooks.json'), '{}', 'utf8');
      fs.writeFileSync(path.join(base, 'assets', 'stickers', 'hakimi', '01.png'), TINY_PNG);
    }

    // 模拟旧版 3.4.3 插件安装目录中仍残留内置 gemini-neko 与 gemini-flash
    fs.mkdirSync(path.join(prodDir, 'assets', 'stickers', 'gemini-neko'), { recursive: true });
    fs.writeFileSync(path.join(prodDir, 'assets', 'stickers', 'gemini-neko', 'old_neko.png'), TINY_PNG);

    // 1) 更新中途失败触发回滚时，旧版内置 gemini-neko 文件必须原样恢复
    await assert.rejects(
      () => performOnlineUpdate({
        codeRoot: prodDir,
        targetPluginDir: prodDir,
        sourceTarballDir: upDir,
        _beforeFinalizeTestHook: async () => {
          throw new Error('simulated finalize error');
        },
      }),
      /simulated finalize error/,
    );
    assert.equal(fs.existsSync(path.join(prodDir, 'assets', 'stickers', 'gemini-neko', 'old_neko.png')), true);

    // 2) 正常更新至 3.4.4 后，插件代码目录内已迁出的 gemini-neko 自动清退，内置 hakimi 与用户独立数据目录完好无损
    const res = await performOnlineUpdate({
      codeRoot: prodDir,
      targetPluginDir: prodDir,
      sourceTarballDir: upDir,
    });
    assert.equal(res.ok, true);
    assert.equal(fs.existsSync(path.join(prodDir, 'assets', 'stickers', 'gemini-neko')), false);
    assert.equal(fs.existsSync(path.join(prodDir, 'assets', 'stickers', 'hakimi', '01.png')), true);
    assert.equal(fs.existsSync(path.join(userDataDir, 'user_kept.png')), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('发送表情共享冷启动和缓存，逐次校验可见性与权限，收藏变更不沿用旧请求', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-sticker-sync-'));
  let entries = [], calls = 0, sent = 0, guards = 0, permitted = true;
  const deps = {
    cfg: { socialV2: { sticker: { enabled: true } } },
    builtinStickersDir: dir, userStickersDir: dir,
    getStickerEntries: () => entries,
    setStickerEntries: next => { entries = next; },
    isStickerStoreWritable: () => false,
    getBot: () => ({ isConnected: true, call: async () => {
      calls++;
      await new Promise(resolve => setTimeout(resolve, 20));
      return [{ id: 'test-face', url: 'https://example.org/face.png' }];
    } }),
  };
  try {
    const runtime = createStickerLibraryRuntime(deps);
    const { sendStickerV2 } = createMediaAndVoiceActions({
      ...deps, getStickerImageData: runtime.getStickerImageData,
      captureSendGuard: () => () => { guards++; },
      botPermissions: { evaluate: () => ({ allowed: permitted }) },
      readStickerImageBuffer: async () => ({ buffer: TINY_PNG }),
      getBotForKey: () => ({ call: async () => ({ message_id: ++sent }) }),
      rememberSelfSentMessageId() {}, saveStickerStoreSafe() {},
    });
    const send = (key = 'group:10001') => sendStickerV2(key, 'test-face', { inlineOnCurrentChain: true });
    await Promise.all(Array.from({ length: 5 }, () => send()));
    assert.equal(calls, 1);
    for (let i = 0; i < 5; i++) await send();
    assert.equal(calls, 1);
    assert.equal(guards, 10);
    permitted = false;
    await assert.rejects(send(), /权限/);
    permitted = true;
    entries[0].collectedScope = 'group:10001';
    await assert.rejects(send('group:10002'), /找不到表情/);
    assert.equal(sent, 10);
    assert.equal(calls, 2);
    runtime.setStickerSyncedAt(0);
    await assert.rejects(runtime.getStickerImageData('missing'), /找不到/);
    assert.equal(calls, 3);
    await Promise.all([runtime.syncStickerLibrary(true), runtime.syncStickerLibrary(true, { afterMutation: true })]);
    assert.equal(calls, 5);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
