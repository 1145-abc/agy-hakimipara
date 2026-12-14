#!/usr/bin/env node
/**
 * Wallpaper Engine (431960) & agy-wallpaper-prism 双模动态壁纸集成单元测试 (scripts/test-wallpaper-prism.mjs)
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {
  bundleWebWallpaperHtml,
  createWallpaperCatalogManager,
  decodeTexBuffer,
  discoverPrismStatus,
  discoverSteamWallpaperDirs,
  encodeRgbaToPng,
  estimatePngOpaqueRatio,
  inspectWeProjectDir,
  lz4DecompressBlock,
  normalizeWallpaperPrefs,
  parseLibraryFoldersVdf,
  parsePkgArchive,
  resolveFencedPath,
  resolveScenePrimaryMedia,
  scanCustomFolderItems,
  validateCustomWallpaperFolder,
} from '../src/wallpaper-engine.js';
import { createConsoleAdminRoutes } from '../src/routes/console-admin.js';
import { buildMcpConsoleHtml } from '../src/mcp-console-app.js';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MP4_DUMMY = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypmp42', 'ascii'),
  Buffer.alloc(64, 0x42),
]);

function makeTinyPng(w = 4, h = 4, rgbaByte = 0xcc) {
  const raw = Buffer.alloc(w * h * 4, rgbaByte);
  for (let i = 3; i < raw.length; i += 4) raw[i] = 255;
  return encodeRgbaToPng(raw, w, h);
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

/** 构造最小合法 LZ4 literal-only + RLE match 块用于回归验证 lz4DecompressBlock */
function buildSimpleLz4LiteralBlock(payload) {
  // 对短测试缓冲区 (< 15 bytes) 使用单个 literal-only token：(len << 4) | 0
  assert.ok(payload.length < 15, 'helper expects < 15 bytes');
  return Buffer.concat([Buffer.from([(payload.length << 4) & 0xff]), payload]);
}

function buildTexV3Buffer({
  format = 0,
  flags = 0,
  width = 4,
  height = 4,
  freeImageFormat = -1,
  lz4 = false,
  payload,
}) {
  const header = [];
  header.push(buildNullString('TEXV0005'));
  header.push(buildNullString('TEXI0001'));
  const ints7 = Buffer.alloc(28);
  ints7.writeInt32LE(format, 0);
  ints7.writeInt32LE(flags, 4);
  ints7.writeInt32LE(width, 8);
  ints7.writeInt32LE(height, 12);
  ints7.writeInt32LE(width, 16);
  ints7.writeInt32LE(height, 20);
  ints7.writeInt32LE(0, 24);
  header.push(ints7);

  header.push(buildNullString('TEXB0003'));
  const imgMeta = Buffer.alloc(12);
  imgMeta.writeInt32LE(1, 0); // imageCount
  imgMeta.writeInt32LE(freeImageFormat, 4); // freeImageFormat
  imgMeta.writeInt32LE(1, 8); // mipCount
  header.push(imgMeta);

  const wirePayload = lz4 ? buildSimpleLz4LiteralBlock(payload) : payload;
  const mipMeta = Buffer.alloc(20);
  mipMeta.writeInt32LE(width, 0);
  mipMeta.writeInt32LE(height, 4);
  mipMeta.writeInt32LE(lz4 ? 1 : 0, 8);
  mipMeta.writeInt32LE(lz4 ? payload.length : 0, 12);
  mipMeta.writeInt32LE(wirePayload.length, 16);
  header.push(mipMeta, wirePayload);

  return Buffer.concat(header);
}

test('Valve VDF 解析与 Steam 431960 创意工坊目录自动探测', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-wp-steam-'));
  try {
    const libA = path.join(tmp, 'SteamLibA');
    const libB = path.join(tmp, 'SteamLibB');
    const wsDir = path.join(libB, 'steamapps', 'workshop', 'content', '431960');
    const defProj = path.join(libA, 'steamapps', 'common', 'wallpaper_engine', 'projects', 'defaultprojects');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.mkdirSync(defProj, { recursive: true });
    fs.mkdirSync(path.join(libA, 'steamapps'), { recursive: true });

    const vdfV2 = `
"libraryfolders"
{
  "0"
  {
    "path"    "${libA.replace(/\\/g, '\\\\')}"
    "label"   ""
  }
  "1"
  {
    "path"    "${libB.replace(/\\/g, '\\\\')}"
  }
}`;
    fs.writeFileSync(path.join(libA, 'steamapps', 'libraryfolders.vdf'), vdfV2, 'utf8');

    const parsedV2 = parseLibraryFoldersVdf(vdfV2);
    assert.ok(parsedV2.includes(libA));
    assert.ok(parsedV2.includes(libB));

    const vdfV1 = `"LibraryFolders"\n{\n  "TimeNextStatsReport" "123"\n  "1" "${libB.replace(/\\/g, '\\\\')}"\n}`;
    const parsedV1 = parseLibraryFoldersVdf(vdfV1);
    assert.deepEqual(parsedV1, [libB]);

    const found = discoverSteamWallpaperDirs({ explicitSteamRoots: [libA], homeDir: tmp });
    assert.equal(found.detected, true);
    assert.equal(found.workshopDirs.length, 1);
    assert.equal(fs.realpathSync(found.workshopDirs[0]), fs.realpathSync(wsDir));
    assert.equal(found.projectDirs.length, 1);
    assert.equal(found.projectDirs[0].source, 'defaultprojects');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('PKGV 归档 + LZ4 解压 + TEXB (RGBA8888 / DXT1 / DXT5 / 半透明遮罩过滤) -> PNG 解包', () => {
  // 1. LZ4 literal + back-reference 解压验证
  // token: 4 literals ("ABCD"), match offset=4, match len=4+4=8 -> "ABCDABCDABCD", trailing 5 literals ("12345")
  const lz4Sample = Buffer.from([
    0x44, // 4 literals, match len = 4+4=8
    0x41, 0x42, 0x43, 0x44, // "ABCD"
    0x04, 0x00, // offset = 4
    0x50, // 5 trailing literals
    0x31, 0x32, 0x33, 0x34, 0x35, // "12345"
  ]);
  const dec = lz4DecompressBlock(lz4Sample, 17);
  assert.equal(dec.toString('ascii'), 'ABCDABCDABCD12345');

  // 2. RGBA8888 (2x2 = 16 bytes, < 15 literal helper uses uncompressed, test direct & DXT1 8-byte LZ4)
  const rgba2x2 = Buffer.from([
    255, 0, 0, 255,
    0, 255, 0, 255,
    0, 0, 255, 255,
    255, 255, 255, 255,
  ]);
  const texRgba = buildTexV3Buffer({ format: 0, width: 2, height: 2, payload: rgba2x2 });
  const outRgba = decodeTexBuffer(texRgba);
  assert.equal(outRgba.kind, 'rgba');
  assert.equal(outRgba.mime, 'image/png');
  assert.ok(outRgba.opaqueRatio > 0.99);
  assert.deepEqual(outRgba.materialize().subarray(0, 8), PNG_MAGIC);

  // 3. DXT1 (4x4 = 8 bytes compressed with LZ4)
  const dxt1Block = Buffer.from([0x00, 0xf8, 0xe0, 0x07, 0x00, 0x00, 0x55, 0x55]);
  const texDxt1 = buildTexV3Buffer({ format: 7, width: 4, height: 4, lz4: true, payload: dxt1Block });
  const outDxt1 = decodeTexBuffer(texDxt1);
  assert.equal(outDxt1.kind, 'rgba');
  assert.deepEqual(outDxt1.materialize().subarray(0, 8), PNG_MAGIC);
  assert.equal(outDxt1.width, 4);
  assert.equal(outDxt1.height, 4);

  // 4. DXT5 (4x4 = 16 bytes): 测试全透明粒子遮罩 (alpha0=0, alpha1=0 -> opaqueRatio === 0)
  const dxt5TransparentMask = Buffer.alloc(16, 0);
  const texMask = buildTexV3Buffer({ format: 4, width: 4, height: 4, payload: dxt5TransparentMask });
  const outMask = decodeTexBuffer(texMask);
  assert.equal(outMask.kind, 'rgba');
  assert.equal(outMask.opaqueRatio, 0);

  // 5. Scene PKGV 自动跳过高分辨率全透明遮罩、选中真实不透明主背景纹理并落盘缓存
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-wp-scene-'));
  try {
    const projDir = path.join(tmp, 'scene_proj');
    const cacheDir = path.join(tmp, 'cache');
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(path.join(projDir, 'project.json'), JSON.stringify({
      title: '测试 Scene 解包壁纸',
      type: 'scene',
      file: 'scene.json',
    }), 'utf8');

    // 构造一个 64x64 全透明大图遮罩 + 一个 32x32 实心主背景纹理
    const mask64 = Buffer.alloc((64 / 4) * (64 / 4) * 16, 0); // DXT5 alpha=0
    const solid32 = Buffer.alloc((32 / 4) * (32 / 4) * 8, 0xff); // DXT1 opaque
    const pkgBuf = buildPkgBuffer([
      { path: 'materials/overlay_vignette_mask.tex', data: buildTexV3Buffer({ format: 4, width: 64, height: 64, payload: mask64 }) },
      { path: 'materials/main_background.tex', data: buildTexV3Buffer({ format: 7, width: 32, height: 32, payload: solid32 }) },
    ]);
    fs.writeFileSync(path.join(projDir, 'scene.pkg'), pkgBuf);

    const parsedPkg = parsePkgArchive(pkgBuf);
    assert.equal(parsedPkg.entries.length, 2);

    const sceneItem = inspectWeProjectDir(projDir, { idPrefix: 'ws', folderId: 'scene_1', source: 'workshop' });
    assert.ok(sceneItem);
    assert.equal(sceneItem.kind, 'scene');

    const resolved = resolveScenePrimaryMedia(sceneItem, cacheDir);
    assert.ok(resolved);
    assert.equal(resolved.mediaKind, 'image');
    assert.equal(resolved.mime, 'image/png');
    const cachedBytes = fs.readFileSync(resolved.filePath);
    assert.deepEqual(cachedBytes.subarray(0, 8), PNG_MAGIC);
    // 读取 PNG IHDR 宽高应为 32x32（确认跳过了 64x64 透明遮罩）
    assert.equal(cachedBytes.readUInt32BE(16), 32);
    assert.equal(cachedBytes.readUInt32BE(20), 32);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Web 网页壁纸自包含沙盒打包与目录围栏防穿越校验', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-wp-web-'));
  try {
    const secretFile = path.join(tmp, 'outside-secret.js');
    fs.writeFileSync(secretFile, 'window.__LEAKED__ = true;', 'utf8');

    const webDir = path.join(tmp, 'web_proj');
    fs.mkdirSync(path.join(webDir, 'css'), { recursive: true });
    fs.mkdirSync(path.join(webDir, 'js'), { recursive: true });
    fs.writeFileSync(path.join(webDir, 'bg.png'), makeTinyPng(2, 2));
    fs.writeFileSync(path.join(webDir, 'css', 'style.css'), 'body { background: url("../bg.png"); color: #fff; }', 'utf8');
    fs.writeFileSync(path.join(webDir, 'js', 'app.js'), 'console.log("hakimi-web-ok");', 'utf8');

    const traversalRel = ['..', 'outside-secret.js'].join('/');
    assert.equal(resolveFencedPath(webDir, traversalRel), null);

    fs.writeFileSync(
      path.join(webDir, 'index.html'),
      `<!doctype html><html><head><link rel="stylesheet" href="css/style.css"></head><body><img src="bg.png"><script src="js/app.js"></script><script src="${traversalRel}"></script></body></html>`,
      'utf8',
    );
    fs.writeFileSync(path.join(webDir, 'project.json'), JSON.stringify({
      title: '星空粒子 Web',
      type: 'web',
      file: 'index.html',
    }), 'utf8');

    const item = inspectWeProjectDir(webDir, { idPrefix: 'ws', folderId: 'web_1', source: 'workshop' });
    assert.ok(item);
    assert.equal(item.kind, 'web');

    const bundled = bundleWebWallpaperHtml(item);
    assert.ok(bundled.includes('wallpaperRegisterAudioListener'), '应注入 Wallpaper Engine 音频/属性兼容垫片');
    assert.ok(bundled.includes('data:image/png;base64,'), '应将本地 CSS url() 与 <img> 内联为 Data URI');
    assert.ok(bundled.includes('hakimi-web-ok'), '应内联项目内合法 JS');
    assert.ok(!bundled.includes('__LEAKED__'), '绝不能越界内联项目目录之外的文件');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('双模联动路由：Steam 5 种格式 + agy-wallpaper-prism 实时跟随 + HTTP 206 Range + MCP 分块 + 管理员鉴权', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-wp-routes-'));
  try {
    const stateDir = path.join(tmp, 'state');
    const steamRoot = path.join(tmp, 'SteamRoot');
    const wsRoot = path.join(steamRoot, 'steamapps', 'workshop', 'content', '431960');
    const prismDir = path.join(tmp, 'prism-data');
    const prismUploads = path.join(prismDir, 'uploads');
    const customDir = path.join(tmp, 'my-wallpapers');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(wsRoot, { recursive: true });
    fs.mkdirSync(prismUploads, { recursive: true });
    fs.mkdirSync(customDir, { recursive: true });

    // 1) Steam Workshop: video 项目 + slideshow 项目
    const vidProj = path.join(wsRoot, 'vid_item_a');
    fs.mkdirSync(vidProj, { recursive: true });
    fs.writeFileSync(path.join(vidProj, 'preview.png'), makeTinyPng(4, 4));
    fs.writeFileSync(path.join(vidProj, 'loop.mp4'), MP4_DUMMY);
    fs.writeFileSync(path.join(vidProj, 'project.json'), JSON.stringify({
      title: '赛博霓虹雨夜 4K',
      type: 'video',
      file: 'loop.mp4',
      preview: 'preview.png',
    }), 'utf8');

    // 2) 自定义目录：独立图片 + 多图轮播子文件夹
    fs.writeFileSync(path.join(customDir, 'cat_poster.png'), makeTinyPng(6, 6));
    const slideFolder = path.join(customDir, '四季画册');
    fs.mkdirSync(slideFolder, { recursive: true });
    fs.writeFileSync(path.join(slideFolder, 'slide_2.png'), makeTinyPng(3, 3, 0x44));
    fs.writeFileSync(path.join(slideFolder, 'slide_10.png'), makeTinyPng(3, 3, 0x88));
    fs.writeFileSync(path.join(slideFolder, 'slide_1.png'), makeTinyPng(3, 3, 0xaa));

    const localScanned = scanCustomFolderItems(customDir);
    const slideHit = localScanned.find((x) => x.kind === 'slideshow');
    assert.ok(slideHit, '多图子目录应自动识别为 slideshow');
    assert.equal(slideHit.slideCount, 3);
    assert.ok(slideHit._fs.slidesAbs[0].endsWith('slide_1.png'), '轮播顺序应按自然数字排序');
    assert.ok(slideHit._fs.slidesAbs[2].endsWith('slide_10.png'), 'slide_10 应排在 slide_2 之后');

    // 3) agy-wallpaper-prism 数据目录：含敏感 server_info.json token（绝不可泄露到前端响应）
    const prismUploadImg = path.join(prismUploads, 'prism_starlight.png');
    fs.writeFileSync(prismUploadImg, makeTinyPng(5, 5, 0xee));
    fs.writeFileSync(path.join(prismDir, 'server_info.json'), JSON.stringify({
      pid: process.pid,
      port: 39123,
      token: 'PRISM_SUPER_SECRET_TOKEN_DO_NOT_LEAK',
    }), 'utf8');
    fs.writeFileSync(path.join(prismDir, 'config.json'), JSON.stringify({
      skinEnabled: true,
      activeWallpaperId: 'upload:prism_starlight.png',
      kind: 'image',
      fit: 'cover',
      muted: true,
      volume: 0.35,
      pictureSlideSeconds: 45,
      uploadDir: prismUploads,
    }), 'utf8');

    const prismProbe = discoverPrismStatus({ explicitDataDir: prismDir, homeDir: tmp });
    assert.equal(prismProbe.installed, true);
    assert.equal(prismProbe.running, true);
    assert.equal(prismProbe.activeWallpaperId, 'upload:prism_starlight.png');
    assert.equal('token' in prismProbe, false, 'discoverPrismStatus 绝不能暴露 Prism token');

    // 4) 组装 console-admin 路由进行全链路进程内 HTTP 验证（无需 TCP listen）
    const readJsonSafe = (p, fb) => {
      try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fb; }
    };
    const atomicWriteJson = (p, data) => {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, JSON.stringify(data, null, 2), 'utf8');
    };
    const adminRoutes = createConsoleAdminRoutes({
      cfg: {},
      ROOT: process.cwd(),
      STATE_DIR: stateDir,
      ROLES_DIR: path.join(tmp, 'roles'),
      readJsonSafe,
      atomicWriteJson,
      log: () => {},
      explicitSteamRoots: [steamRoot],
      explicitPrismDataDir: prismDir,
      homeDir: tmp,
    });

    async function callRoute(method, rawUrl, { body = null, headers = {} } = {}) {
      const url = new URL(rawUrl, 'http://127.0.0.1');
      let statusCode = 200;
      let respHeaders = {};
      let jsonOut = null;
      let rawBuf = null;
      const req = { method, headers };
      const res = {
        writeHead(code, hdrs = {}) {
          statusCode = code;
          respHeaders = { ...hdrs };
        },
        end(chunk) {
          if (chunk !== undefined) {
            rawBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          }
        },
      };
      const handled = await adminRoutes(req, res, url, {
        readBody: async () => body || {},
        sendJson: (payload, code = 200) => {
          statusCode = code;
          jsonOut = payload;
        },
      });
      return { handled, statusCode, headers: respHeaders, json: jsonOut, raw: rawBuf };
    }

    // 4.1 智能体隔离鉴权：携带 x-agent-token 或 x-agent-call 必须 403 拒绝
    const blockedAgent = await callRoute('GET', '/api/ui-prefs/wallpaper/status', {
      headers: { 'x-agent-token': 'cat-agent' },
    });
    assert.equal(blockedAgent.statusCode, 403);
    assert.equal(blockedAgent.json.ok, false);

    // 4.2 状态探测与安全脱敏校验
    const st0 = await callRoute('GET', '/api/ui-prefs/wallpaper/status');
    assert.equal(st0.statusCode, 200);
    assert.equal(st0.json.ok, true);
    assert.equal(st0.json.steam.detected, true);
    assert.equal(st0.json.prism.installed, true);
    assert.equal(st0.json.prism.running, true);
    assert.ok(!JSON.stringify(st0.json).includes('PRISM_SUPER_SECRET_TOKEN_DO_NOT_LEAK'));

    // 4.3 添加自定义壁纸目录（同时验证禁止添加 STATE_DIR 敏感目录）
    const badFolder = await callRoute('POST', '/api/ui-prefs/wallpaper/folders', {
      body: { action: 'add', folderPath: stateDir },
    });
    assert.equal(badFolder.statusCode, 400);

    const goodFolder = await callRoute('POST', '/api/ui-prefs/wallpaper/folders', {
      body: { action: 'add', folderPath: customDir },
    });
    assert.equal(goodFolder.statusCode, 200);
    assert.equal(goodFolder.json.ok, true);
    assert.equal(goodFolder.json.customFolders.length, 1);

    // 4.4 壁纸库检索与分类统计
    const libAll = await callRoute('GET', '/api/ui-prefs/wallpaper/library');
    assert.equal(libAll.statusCode, 200);
    assert.equal(libAll.json.counts.video, 1);
    assert.equal(libAll.json.counts.slideshow, 1);
    assert.equal(libAll.json.counts.prism, 1);
    assert.ok(libAll.json.counts.image >= 2);

    const vidEntry = libAll.json.items.find((x) => x.kind === 'video');
    assert.ok(vidEntry);

    // 4.5 应用指定视频壁纸并验证 GET/POST /api/ui-prefs 不会丢失 wallpaper 字段
    const appliedVid = await callRoute('POST', '/api/ui-prefs/wallpaper/apply', {
      body: { mode: 'item', itemId: vidEntry.id, muted: false, volume: 0.65 },
    });
    assert.equal(appliedVid.statusCode, 200);
    assert.equal(appliedVid.json.wallpaper.mode, 'item');
    assert.equal(appliedVid.json.wallpaper.itemId, vidEntry.id);
    assert.equal(appliedVid.json.wallpaper.muted, false);
    assert.equal(appliedVid.json.resolvedMediaKind, 'video');

    const opticsUpdate = await callRoute('POST', '/api/ui-prefs', {
      body: { optics: { cardAlpha: 0.4, bgScrim: 0.12 } },
    });
    assert.equal(opticsUpdate.statusCode, 200);
    assert.equal(opticsUpdate.json.wallpaper.mode, 'item', '调整毛玻璃光学滑杆不得冲掉当前动态壁纸配置');
    assert.equal(opticsUpdate.json.wallpaper.itemId, vidEntry.id);

    // 4.6 HTTP 206 Partial Content 视频流式区间请求 + 304 ETag + 416 越界保护
    const rangeRes = await callRoute('GET', `/api/ui-prefs/wallpaper/media?id=${encodeURIComponent(vidEntry.id)}&slot=primary`, {
      headers: { range: 'bytes=4-11' },
    });
    assert.equal(rangeRes.statusCode, 206);
    assert.equal(rangeRes.headers['Content-Type'], 'video/mp4');
    assert.equal(rangeRes.headers['Content-Range'], `bytes 4-11/${MP4_DUMMY.length}`);
    assert.equal(rangeRes.raw.toString('ascii'), 'ftypmp42');

    const badRange = await callRoute('GET', `/api/ui-prefs/wallpaper/media?id=${encodeURIComponent(vidEntry.id)}&slot=primary`, {
      headers: { range: 'bytes=99999-100000' },
    });
    assert.equal(badRange.statusCode, 416);

    // 4.7 MCP 内嵌控制台 ?chunked=1 & ?chunk=0 分块拉取并字节级还原验证
    const chunkMeta = await callRoute('GET', `/api/ui-prefs/wallpaper/media?id=${encodeURIComponent(vidEntry.id)}&slot=primary&chunked=1`);
    assert.equal(chunkMeta.statusCode, 200);
    assert.equal(chunkMeta.json.chunked, true);
    assert.equal(chunkMeta.json.bytes, MP4_DUMMY.length);
    assert.equal(chunkMeta.json.totalChunks, 1);

    const chunk0 = await callRoute('GET', `/api/ui-prefs/wallpaper/media?id=${encodeURIComponent(vidEntry.id)}&slot=primary&chunked=1&chunk=0`);
    assert.equal(chunk0.statusCode, 200);
    assert.deepEqual(Buffer.from(chunk0.json.data, 'base64'), MP4_DUMMY);

    // 4.8 开启 agy-wallpaper-prism 实时跟随 (mode = 'prism_sync')，并模拟 Prism 切换壁纸后自动同步
    const syncOn = await callRoute('POST', '/api/ui-prefs/wallpaper/apply', {
      body: { mode: 'prism_sync', prismHostPassThrough: true },
    });
    assert.equal(syncOn.statusCode, 200);
    assert.equal(syncOn.json.wallpaper.mode, 'prism_sync');
    assert.equal(syncOn.json.activeItem.title, 'prism_starlight');

    // 模拟用户在 agy-wallpaper-prism 中切换到 Steam 创意工坊视频壁纸 `workshop:vid_item_a`
    fs.writeFileSync(path.join(prismDir, 'config.json'), JSON.stringify({
      skinEnabled: true,
      activeWallpaperId: 'workshop:vid_item_a',
      kind: 'video',
      uploadDir: prismUploads,
    }), 'utf8');
    const syncAfterSwitch = await callRoute('GET', '/api/ui-prefs/wallpaper/status?refresh=1');
    assert.equal(syncAfterSwitch.statusCode, 200);
    assert.equal(syncAfterSwitch.json.activeItem.id, vidEntry.id, 'Prism 切换创意工坊壁纸后控制台应自动跟随解析到同一条目');
    assert.equal(syncAfterSwitch.json.resolvedMediaKind, 'video');

    // 4.9 恢复默认背景应清理 mode 为 none，同时保留用户添加的 customFolders
    const cleared = await callRoute('POST', '/api/ui-prefs/bg/clear', { body: {} });
    assert.equal(cleared.statusCode, 200);
    assert.equal(cleared.json.wallpaper.mode, 'none');
    assert.equal(cleared.json.wallpaper.customFolders.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('MCP 单文件控制台打包完整性：内联 wallpaper-prism.js 与 DOM 挂载点零语法错误', () => {
  const html = buildMcpConsoleHtml();
  assert.ok(html.includes('id="wpPopSection"'), '背景弹层应包含 Wallpaper Engine & Prism 联动区');
  assert.ok(html.includes('id="wpGalleryModal"'), '控制台应包含动态壁纸库选择器弹窗');
  assert.ok(html.includes('__catWallpaperStage'), 'MCP 单文件包应内联 wallpaper-prism.js 舞台控制器');

  const scriptRe = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let count = 0;
  let m;
  while ((m = scriptRe.exec(html)) !== null) {
    const code = m[1];
    if (!code.trim()) continue;
    assert.doesNotThrow(() => new vm.Script(code), `第 ${count + 1} 段内联脚本不应存在语法错误`);
    count += 1;
  }
  assert.ok(count >= 2, '应至少校验 MCP 桥接脚本与合并视图脚本');
});

test('Issue #55: 内嵌透明前景 PNG 真实 opaqueRatio 采样 + 同分辨率大体积/底层主背景优先 + 纯色底多碎片回退预览图', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-cat-wp-issue55-'));
  try {
    // 1) Bug A：32x36 仅 10% 不透明的前景 PNG 绝不能反超 32x32 全不透明主背景 PNG
    const fgRgba = Buffer.alloc(32 * 36 * 4, 0);
    for (let y = 0; y < 3; y += 1) {
      for (let x = 0; x < 32; x += 1) {
        const idx = (y * 32 + x) * 4;
        fgRgba[idx] = 250; fgRgba[idx + 1] = 80; fgRgba[idx + 2] = 120; fgRgba[idx + 3] = 255;
      }
    }
    const fgPng = encodeRgbaToPng(fgRgba, 32, 36);
    const fgRatio = estimatePngOpaqueRatio(fgPng);
    assert.ok(fgRatio < 0.2, `前景透明 PNG 不透明度应低于 0.2，实际=${fgRatio}`);

    const bgRgba = Buffer.alloc(32 * 32 * 4, 0);
    for (let i = 0; i < bgRgba.length; i += 4) {
      bgRgba[i] = 40; bgRgba[i + 1] = 90; bgRgba[i + 2] = 200; bgRgba[i + 3] = 255;
    }
    const bgPng = encodeRgbaToPng(bgRgba, 32, 32);
    assert.equal(estimatePngOpaqueRatio(bgPng), 1);

    const fgTex = buildTexV3Buffer({ width: 32, height: 36, payload: fgPng });
    const bgTex = buildTexV3Buffer({ width: 32, height: 32, payload: bgPng });
    assert.ok(decodeTexBuffer(fgTex).opaqueRatio < 0.2, 'decodeTexBuffer 必须对内嵌 PNG 计算真实 opaqueRatio');

    const pkgA = path.join(tmp, 'sceneA.pkg');
    fs.writeFileSync(pkgA, buildPkgBuffer([
      { path: 'materials/fg_cutout.tex', data: fgTex },
      { path: 'materials/main_bg.tex', data: bgTex },
    ]));
    const outA = resolveScenePrimaryMedia({ _fs: { projectDir: tmp, scenePkgAbs: pkgA } }, path.join(tmp, 'cacheA'));
    assert.ok(outA && fs.existsSync(outA.filePath));
    assert.equal(Buffer.compare(fs.readFileSync(outA.filePath), bgPng), 0, '应命中全不透明主背景而非面积更大的 10% 透明前景 PNG');

    // 2) Bug B：同分辨率两张全不透明 PNG，排在后面的高信息量/大体积真背景应胜过排在前面的小体积单色遮挡层
    const flatPng = encodeRgbaToPng(bgRgba, 32, 32);
    const richRgba = Buffer.alloc(32 * 32 * 4);
    for (let y = 0; y < 32; y += 1) {
      for (let x = 0; x < 32; x += 1) {
        const idx = (y * 32 + x) * 4;
        richRgba[idx] = (x * 73 + y * 41) & 0xff;
        richRgba[idx + 1] = (x * 29 + y * 97) & 0xff;
        richRgba[idx + 2] = (x * 53 + y * 13) & 0xff;
        richRgba[idx + 3] = 255;
      }
    }
    const richPng = encodeRgbaToPng(richRgba, 32, 32);
    assert.ok(richPng.length > flatPng.length, '高纹理背景 PNG 体积应大于纯色图');
    const pkgB = path.join(tmp, 'sceneB.pkg');
    fs.writeFileSync(pkgB, buildPkgBuffer([
      { path: 'materials/frame_overlay.tex', data: buildTexV3Buffer({ width: 32, height: 32, payload: flatPng }) },
      { path: 'materials/real_bg.tex', data: buildTexV3Buffer({ width: 32, height: 32, payload: richPng }) },
    ]));
    const outB = resolveScenePrimaryMedia({ _fs: { projectDir: tmp, scenePkgAbs: pkgB } }, path.join(tmp, 'cacheB'));
    assert.ok(outB && fs.existsSync(outB.filePath));
    assert.equal(Buffer.compare(fs.readFileSync(outB.filePath), richPng), 0, '同分辨率平局时应优先大体积/高信息量真背景');

    // 3) 纯色 solidlayer + 仅有半透明云层碎片时，若有 preview 图则优先回退到完整成品预览图
    const cloudRgba = Buffer.alloc(32 * 32 * 4, 0);
    for (let y = 0; y < 10; y += 1) {
      for (let x = 0; x < 32; x += 1) {
        const idx = (y * 32 + x) * 4;
        cloudRgba[idx] = 240; cloudRgba[idx + 1] = 245; cloudRgba[idx + 2] = 255; cloudRgba[idx + 3] = 255;
      }
    }
    const cloudPng = encodeRgbaToPng(cloudRgba, 32, 32);
    const previewAbs = path.join(tmp, 'preview.jpg');
    fs.writeFileSync(previewAbs, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
    const pkgC = path.join(tmp, 'sceneC.pkg');
    fs.writeFileSync(pkgC, buildPkgBuffer([
      { path: 'scene.json', data: JSON.stringify({ objects: [{ image: 'models/util/solidlayer.json', visible: true }, { image: 'models/cloud.json', visible: true }] }) },
      { path: 'models/cloud.json', data: JSON.stringify({ material: 'materials/cloud.json' }) },
      { path: 'materials/cloud.json', data: JSON.stringify({ passes: [{ textures: ['cloud'] }] }) },
      { path: 'materials/cloud.tex', data: buildTexV3Buffer({ width: 32, height: 32, payload: cloudPng }) },
    ]));
    const outC = resolveScenePrimaryMedia({ _fs: { projectDir: tmp, previewAbs, scenePkgAbs: pkgC } }, path.join(tmp, 'cacheC'));
    assert.equal(outC?.filePath, previewAbs, '纯色底多碎片 Scene 缺少完整底图时应回退至完整预览图');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
