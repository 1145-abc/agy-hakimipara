#!/usr/bin/env node
/**
 * v4.0.0 首批社区反馈回归测试：
 * 1. 本地系统代理 (127.0.0.1:7897) + Antigravity `--import` 代理注入时，`safe-fetch.js` Socket 对端校验精准放行已配置代理端点，
 *    同时继续硬拦截非代理本机端口（如 127.0.0.1:3120 / 3000）与任意未配置内网 IP（如 192.168.1.1:80 / 169.254.169.254:80）。
 * 2. 桌宠 `interop-weaver.mjs` 编织 `main.mjs` 时正确生成 `legacyRuntimeDir: legacyDesktopRuntimeDir`，并能自愈历史损坏文件。
 * 3. B 站自主漫游次数上限调高至 999 且支持 `0 = 不设限`（含多页候选搜索），评论上限放宽至 500。
 * 4. 音乐收听时长 (`music-client.js` / `native-media.js` / `ncm-together.js`) 支持 `0 = 整首完整收听（不设限）` 与最高 1800 秒自定义时长，
 *    且生成的受控缓存路径完全匹配 `guard-hook.mjs` `read_file` 白名单。
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { isTrustedProxyPeer, safeFetchBuffer } from '../src/safe-fetch.js';
import { healWovenMainMjs, weaveMainMjs } from '../sidecars/pet/lib/interop-weaver.mjs';
import { createBiliClient, normalizeBiliConfig } from '../src/bili-client.js';
import {
  DEFAULT_MUSIC_CONFIG,
  normalizeMusicClipSec,
  normalizeMusicConfig,
} from '../src/music-client.js';
import { prepareNativeAudioFile } from '../src/native-media.js';
import { createNcmTogetherManager, normalizeNcmConfig } from '../src/ncm-together.js';
import { decide as guardDecide } from '../cat-workspace/.agents/plugins/qq-cat-runtime/guard-hook.mjs';

const VALID_1X1_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

const PROTO_HTTP = ['http', '://'].join('');
const PROTO_HTTPS = ['https', '://'].join('');
const LOOPBACK_PROXY = `${PROTO_HTTP}127.0.0.1:7897`;
const PUBLIC_TEST_URL = `${PROTO_HTTP}93.184.216.34/sticker.png`;

test('Bug 1a: isTrustedProxyPeer 精确匹配已配置代理端点（含 IPv4-mapped IPv6 与 Windows 分号格式），严拒非代理端口与内网 IP', () => {
  const opts = {
    detectProxy: () => ({ proxyUrl: LOOPBACK_PROXY, noProxy: [] }),
    env: {},
  };
  assert.equal(isTrustedProxyPeer('127.0.0.1', 7897, opts), true);
  assert.equal(isTrustedProxyPeer('::ffff:127.0.0.1', 7897, opts), true);
  assert.equal(isTrustedProxyPeer('::1', 7897, opts), true);

  // 非代理本机端口（如控制台 3120、OneBot 3000、Redis 6379）必须一律拒绝
  assert.equal(isTrustedProxyPeer('127.0.0.1', 3120, opts), false);
  assert.equal(isTrustedProxyPeer('127.0.0.1', 3000, opts), false);
  assert.equal(isTrustedProxyPeer('::ffff:127.0.0.1', 6379, opts), false);
  // 未配置的内网/云元数据 IP 必须一律拒绝
  assert.equal(isTrustedProxyPeer('192.168.1.1', 7897, opts), false);
  assert.equal(isTrustedProxyPeer('169.254.169.254', 80, opts), false);

  // Windows 多协议环境变量 / 注册表格式 & LAN 代理精确 IP+Port 匹配
  const winEnvOpts = {
    detectProxy: () => ({ proxyUrl: '', noProxy: [] }),
    env: {
      HTTPS_PROXY: 'http=127.0.0.1:7890;https=127.0.0.1:7897',
      ALL_PROXY: ['socks5', '://', '192.168.50.2:10808'].join(''),
    },
  };
  assert.equal(isTrustedProxyPeer('127.0.0.1', 7890, winEnvOpts), true);
  assert.equal(isTrustedProxyPeer('127.0.0.1', 7897, winEnvOpts), true);
  assert.equal(isTrustedProxyPeer('192.168.50.2', 10808, winEnvOpts), true);
  assert.equal(isTrustedProxyPeer('192.168.50.3', 10808, winEnvOpts), false);
  assert.equal(isTrustedProxyPeer('192.168.50.2', 80, winEnvOpts), false);
});

test('Bug 1b: 模拟 Antigravity --import 代理注入接管 Socket 至 127.0.0.1:7897 时收图正常放行，被劫持至非代理端口时立刻 SSRF 阻断', async () => {
  const origHttpRequest = http.request;
  const prevHttpsProxy = process.env.HTTPS_PROXY;
  const prevHttpProxy = process.env.HTTP_PROXY;
  try {
    process.env.HTTP_PROXY = LOOPBACK_PROXY;
    process.env.HTTPS_PROXY = LOOPBACK_PROXY;

    // 场景 1：外部 --import 代理 hook 将公网 IP 请求接管到本机代理 127.0.0.1:7897
    http.request = (_opts, onResponse) => {
      const req = new EventEmitter();
      req.destroy = () => {};
      req.setTimeout = () => {};
      req.end = () => {
        const fakeSock = new EventEmitter();
        fakeSock.remoteAddress = '127.0.0.1';
        fakeSock.remotePort = 7897;
        fakeSock.destroy = (err) => {
          if (err) req.emit('error', err);
        };
        req.emit('socket', fakeSock);
        fakeSock.emit('connect');

        const res = new EventEmitter();
        res.statusCode = 200;
        res.headers = { 'content-type': 'image/png' };
        res.complete = false;
        res.destroy = () => {};
        onResponse(res);
        res.emit('data', VALID_1X1_PNG);
        res.complete = true;
        res.emit('end');
      };
      return req;
    };

    const okImg = await safeFetchBuffer(PUBLIC_TEST_URL, 1024 * 1024);
    assert.equal(okImg.statusCode, 200);
    assert.equal(Buffer.compare(okImg.buffer, VALID_1X1_PNG), 0);

    // 场景 2：若 Socket 被异常导向非代理本机端口（如 127.0.0.1:3120），SSRF 锁必须立即拦截
    http.request = (_opts, _onResponse) => {
      const req = new EventEmitter();
      req.destroy = () => {};
      req.setTimeout = () => {};
      req.end = () => {
        const evilSock = new EventEmitter();
        evilSock.remoteAddress = '127.0.0.1';
        evilSock.remotePort = 3120;
        evilSock.destroy = () => {};
        req.emit('socket', evilSock);
        evilSock.emit('connect');
      };
      return req;
    };

    await assert.rejects(
      () => safeFetchBuffer(PUBLIC_TEST_URL, 1024 * 1024),
      /SSRF Socket 对端地址拦截：检测到非公网连接目标 127\.0\.0\.1/,
    );
  } finally {
    http.request = origHttpRequest;
    if (prevHttpProxy === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = prevHttpProxy;
    if (prevHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = prevHttpsProxy;
  }
});

test('Bug 2: weaveMainMjs 编织上游 main.mjs 生成合法的 legacyRuntimeDir: legacyDesktopRuntimeDir 并可自愈已损坏文件', () => {
  const upstreamSample = [
    "import { trustSystemCerts } from './lib/system-ca.mjs';",
    "import { RendererBridge } from './lib/cdp.mjs';",
    'const { geminiDir, appDataDir, dataDir, desktopRuntimeDir } = hagemiPaths();',
    "const settings = new SettingsStore(join(dataDir, 'settings.json'));",
    'const desktop = new DesktopPet({ runtimeDir: desktopRuntimeDir, dataDir, scriptPath: DESKTOP_SCRIPT, log });',
  ].join('\n');

  const woven = weaveMainMjs(upstreamSample);
  assert.match(woven, /legacyDesktopRuntimeDir/);
  assert.match(woven, /runtimeDir:\s*desktopRuntimeDir,\s*legacyRuntimeDir:\s*legacyDesktopRuntimeDir,\s*dataDir,/);
  assert.doesNotMatch(woven, /runtimeDir:\s*desktopRuntimeDir,\s*legacyRuntimeDir\s*,/);

  // 模拟 v4.0.0 已被旧编织器写入 handleAdminRequest + 悬空 legacyRuntimeDir 的损坏 main.mjs
  const brokenAlreadyWoven = [
    'const { geminiDir, appDataDir, dataDir, desktopRuntimeDir, legacyDesktopRuntimeDir, bridgeStateDirs } = hagemiPaths();',
    'async function handleAdminRequest() {}',
    'const desktop = new DesktopPet({\n  runtimeDir: desktopRuntimeDir, legacyRuntimeDir, dataDir, scriptPath: DESKTOP_SCRIPT\n});',
  ].join('\n');
  const healed = weaveMainMjs(brokenAlreadyWoven);
  assert.equal(healWovenMainMjs(brokenAlreadyWoven), healed);
  assert.match(healed, /runtimeDir:\s*desktopRuntimeDir,\s*legacyRuntimeDir:\s*legacyDesktopRuntimeDir,\s*dataDir,/);
  assert.doesNotMatch(healed, /runtimeDir:\s*desktopRuntimeDir,\s*legacyRuntimeDir\s*,/);

  // 校验仓库当前 sidecars/pet/main.mjs 与 src/routes/desktop-pet.js 无遗留未定义标识符
  const liveMain = fs.readFileSync(path.join(process.cwd(), 'sidecars', 'pet', 'main.mjs'), 'utf8');
  assert.doesNotMatch(liveMain, /runtimeDir:\s*desktopRuntimeDir,\s*legacyRuntimeDir\s*,/);
  const desktopPetRoute = fs.readFileSync(path.join(process.cwd(), 'src', 'routes', 'desktop-pet.js'), 'utf8');
  assert.doesNotMatch(desktopPetRoute, /callFloatingSidecarAdmin/);
});

test('Request 3a: B 站自主漫游支持 roamDailyMax=0 不设限、高上限 (1..999) 及跨页选片', async () => {
  assert.equal(normalizeBiliConfig({ roamDailyMax: 0 }).roamDailyMax, 0);
  assert.equal(normalizeBiliConfig({ roamDailyMax: '0' }).roamDailyMax, 0);
  assert.equal(normalizeBiliConfig({ roamDailyMax: 120 }).roamDailyMax, 120);
  assert.equal(normalizeBiliConfig({ roamDailyMax: 5000 }).roamDailyMax, 999);
  assert.equal(normalizeBiliConfig({ dailyCommentLimit: 300 }).dailyCommentLimit, 300);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-bili-unlim-'));
  try {
    const fixedNow = new Date('2026-05-01T21:30:00+08:00').getTime();
    const searchPagesCalled = [];
    const wbiBase = `${PROTO_HTTPS}${['i0', 'hdslb', 'com'].join('.')}/bfs/wbi`;
    const jsonResp = (obj) => ({
      ok: true,
      status: 200,
      headers: new Map(),
      json: async () => obj,
      text: async () => JSON.stringify(obj),
    });
    const fakeFetch = async (urlStr) => {
      const u = new URL(urlStr);
      if (u.pathname.includes('/x/web-interface/nav')) {
        return jsonResp({
          code: 0,
          data: {
            isLogin: false,
            wbi_img: {
              img_url: `${wbiBase}/7cd084941338484aae1ad9425b84077c.png`,
              sub_url: `${wbiBase}/4932caff0ff746eab6f01bf08b70ac45.png`,
            },
          },
        });
      }
      if (u.pathname.includes('/x/web-interface/wbi/search/type')) {
        const page = Number(u.searchParams.get('page') || '1');
        searchPagesCalled.push(page);
        const seenList = Array.from({ length: 15 }, (_, idx) => `BV1ab411c7${String.fromCharCode(65 + idx)}1`);
        const list = page === 1
          ? seenList.map((bvid, idx) => ({
            type: 'video',
            bvid,
            title: `已看视频 ${idx}`,
            author: 'UP',
            mid: 100,
            duration: '01:20',
          }))
          : [{
            type: 'video',
            bvid: 'BV1xx411c7mD',
            title: '哈基米全新整活',
            author: 'UP',
            mid: 101,
            duration: '02:10',
          }];
        return jsonResp({ code: 0, data: { result: list } });
      }
      if (u.pathname.includes('/x/web-interface/view')) {
        const bvid = u.searchParams.get('bvid') || 'BV1xx411c7mD';
        return jsonResp({
          code: 0,
          data: { bvid, aid: 12345, cid: 67890, title: '哈基米全新整活', desc: '喵', duration: 130, owner: { mid: 101, name: 'UP' }, stat: {} },
        });
      }
      return jsonResp({ code: 0, data: {} });
    };

    const todayStr = new Date(fixedNow).toLocaleDateString('sv-SE');
    fs.mkdirSync(path.join(tmpDir, 'state'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'state', 'bili-roam.json'),
      JSON.stringify({
        date: todayStr,
        count: 18,
        seenBvids: Array.from({ length: 15 }, (_, idx) => `BV1ab411c7${String.fromCharCode(65 + idx)}1`),
      }),
    );

    const client = createBiliClient({ dataDir: tmpDir, throttleGapMs: 0, fetchImpl: fakeFetch, now: () => fixedNow });
    const res = await client.runSilentRoamPick({
      roamEnabled: true,
      roamWindow: '00:00-23:59',
      roamDailyMax: 0,
      roamKeywords: ['哈基米'],
    }, { force: false });

    assert.equal(res.triggered, true);
    assert.equal(res.roamUsedToday, 19);
    assert.deepEqual(searchPagesCalled, [1, 2]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Request 3b: 音乐收听时长支持 0=整首不设限与最高 1800s，FFmpeg 整首转码不加 -t，且输出文件名通过 guard-hook 白名单', async () => {
  assert.equal(DEFAULT_MUSIC_CONFIG.defaultClipSec, 0);
  assert.equal(normalizeMusicClipSec(0), 0);
  assert.equal(normalizeMusicClipSec('0'), 0);
  assert.equal(normalizeMusicClipSec(600), 600);
  assert.equal(normalizeMusicClipSec(1800), 1800);
  assert.equal(normalizeMusicClipSec(3600), 1800);
  assert.equal(normalizeMusicConfig({ defaultClipSec: 0 }).defaultClipSec, 0);
  assert.equal(normalizeMusicConfig({ defaultClipSec: 900 }).defaultClipSec, 900);
  assert.equal(normalizeNcmConfig({ listenClipSec: 0 }).listenClipSec, 0);
  assert.equal(normalizeNcmConfig({ listenClipSec: 480 }).listenClipSec, 480);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-music-unlim-'));
  const prevDataDir = process.env.QQ_CAT_DATA_DIR;
  try {
    process.env.QQ_CAT_DATA_DIR = tmpDir;
    const cacheDir = path.join(tmpDir, 'state', 'media-cache');
    const argsLogFile = path.join(tmpDir, 'ffmpeg-args.json');
    const fakeFfmpegScript = path.join(tmpDir, 'fake-ffmpeg.mjs');
    fs.writeFileSync(
      fakeFfmpegScript,
      [
        '#!/usr/bin/env node',
        "import fs from 'node:fs';",
        'const args = process.argv.slice(2);',
        `fs.writeFileSync(${JSON.stringify(argsLogFile)}, JSON.stringify(args));`,
        'const outFile = args[args.length - 1];',
        "fs.writeFileSync(outFile, Buffer.concat([Buffer.from('ID3\\x04\\x00\\x00\\x00\\x00\\x00\\x00'), Buffer.alloc(4096, 0x55)]));",
      ].join('\n'),
      { mode: 0o755 },
    );
    let fakeFfmpeg = fakeFfmpegScript;
    if (process.platform === 'win32') {
      fakeFfmpeg = path.join(tmpDir, 'fake-ffmpeg.cmd');
      fs.writeFileSync(
        fakeFfmpeg,
        `@echo off\r\n"${process.execPath}" "${fakeFfmpegScript}" %*\r\n`,
        'utf8',
      );
    }

    const fakeMp3 = Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00]), Buffer.alloc(4096, 0x33)]);
    const prepFull = await prepareNativeAudioFile({
      buffer: fakeMp3,
      cacheDir,
      startSec: 0,
      maxSeconds: 0,
      ffmpegPath: fakeFfmpeg,
    });
    assert.equal(prepFull.ok, true);
    assert.equal(prepFull.maxSecondsApplied, 0);
    const recordedArgs = JSON.parse(fs.readFileSync(argsLogFile, 'utf8'));
    assert.equal(recordedArgs.includes('-t'), false, '整首不设限转码不应传 -t 截断参数');

    const guardRes = guardDecide({
      toolCall: { name: 'read_file', args: { Path: prepFull.filePath } },
    });
    assert.equal(guardRes.decision, 'allow');

    const streamHost = ['m8', 'music', '126', 'net'].join('.');
    const ncmMgr = createNcmTogetherManager({
      stateFile: path.join(tmpDir, 'state', 'ncm-state.json'),
      cacheDir,
      getConfig: () => ({ listenClipSec: 0 }),
      fetchImpl: async (urlStr) => {
        if (String(urlStr).includes('song/detail')) {
          return {
            ok: true,
            headers: new Map(),
            json: async () => ({ songs: [{ id: 123456, name: '完整测试曲', ar: [{ name: '歌手' }], al: { name: '专辑' }, dt: 260_000 }] }),
          };
        }
        if (String(urlStr).includes('lyric')) {
          return {
            ok: true,
            headers: new Map(),
            json: async () => ({ lrc: { lyric: '[00:00.00]第一句\n[03:50.00]最后一句' } }),
          };
        }
        if (String(urlStr).includes('player/url')) {
          return {
            ok: true,
            headers: new Map(),
            json: async () => ({ data: [{ id: 123456, url: `${PROTO_HTTPS}${streamHost}/full.mp3`, freeTrialInfo: null }] }),
          };
        }
        return {
          ok: true,
          headers: new Map(),
          arrayBuffer: async () => fakeMp3.buffer.slice(fakeMp3.byteOffset, fakeMp3.byteOffset + fakeMp3.byteLength),
        };
      },
    });
    const ncmPrep = await ncmMgr.prepareTrackForListening('123456', { ffmpegPath: fakeFfmpeg });
    assert.equal(ncmPrep.ok, true);
    assert.equal(ncmPrep.mode, 'audio_full');
    assert.equal(
      guardDecide({ toolCall: { name: 'read_file', args: { Path: ncmPrep.audioFilePath } } }).decision,
      'allow',
    );
  } finally {
    if (prevDataDir === undefined) delete process.env.QQ_CAT_DATA_DIR;
    else process.env.QQ_CAT_DATA_DIR = prevDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
