/**
 * 回归测试：
 * 1. Issue #80：Windows 网易云 WMI 启动钩子 Quota violation (0x80041032) 熔断释放与低频轮询降级（防 WmiPrvSE.exe CPU 100%）
 * 2. 多参考图生图：OpenAI /v1/images/edits 2+ 张参考图自动使用 image[] 字段（防 HTTP 400 Duplicate parameter: 'image'）及旧中转单图回退
 * 3. Windows FFmpeg：双斜杠/引号路径清洗、whale-girl 内置 imageio_ffmpeg 零配置自动发现、磁盘 config.json 免重启热同步
 * 4. Windows 桥接进程匹配：stop-bridge-instance 识别 Antigravity.exe (ELECTRON_RUN_AS_NODE=1) 宿主与自拉起 -e file:///...bridge.js，且绝不误杀主界面进程
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

import {
  buildNcmWmiWatcherScript,
  createNcmTogetherManager,
} from '../src/ncm-together.js';
import {
  generateImageViaOpenAiCompat,
} from '../src/ref-image-lib.js';
import {
  normalizeFfmpegPathInput,
  discoverLocalFfmpegBinary,
  probeFfmpegExecutable,
  resolveFfmpeg,
  resetFfmpegProbeCache,
  syncLiveFfmpegPathFromDisk,
} from '../src/voice-core.js';
import {
  isBridgeHostProcessName,
  isBridgeCommandLine,
  isBridgeProcess,
  planStop,
} from './stop-bridge-instance.mjs';

const ONE_PIXEL_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x04, 0x00, 0x00, 0x00, 0xb5, 0x1c, 0x0c,
  0x02, 0x00, 0x00, 0x00, 0x0b, 0x49, 0x44, 0x41, 0x54, 0x78, 0xda, 0x63, 0x64, 0xf8, 0x0f, 0x00,
  0x01, 0x05, 0x01, 0x01, 0x27, 0x18, 0xe3, 0x66, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44,
  0xae, 0x42, 0x60, 0x82,
]);

test('Issue #80: buildNcmWmiWatcherScript enforces Stop error preference, Quota violation exit 22, backoff, and finally Dispose', () => {
  const script = buildNcmWmiWatcherScript({
    exeName: 'cloudmusic.exe',
    dirLower: 'c:\\program files\\netease\\cloudmusic',
  });
  assert.match(script, /\$ErrorActionPreference\s*=\s*"Stop"/);
  assert.match(script, /Quota violation\|0x80041032/);
  assert.match(script, /NCM_WMI_ERR:/);
  assert.match(script, /exit 22/);
  assert.match(script, /Start-Sleep -Seconds \(5 \* \$failCount\)/);
  assert.match(script, /finally\s*\{[\s\S]*\$w\.Stop\(\)[\s\S]*\$w\.Dispose\(\)/);
});

test('Issue #80: createNcmTogetherManager circuit-breaks WMI watcher on Quota violation without respawning powershell death loop', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-ncm-wmi-test-'));
  let wmiSpawnCount = 0;
  const logs = [];

  const mockSpawn = (cmd, args) => {
    const joined = Array.isArray(args) ? args.join(' ') : '';
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = () => {};

    if (joined.includes('ManagementEventWatcher')) {
      wmiSpawnCount += 1;
      setTimeout(() => {
        proc.stderr.emit('data', Buffer.from('NCM_WMI_ERR:Quota violation\r\n', 'utf8'));
        proc.emit('exit', 22, null);
      }, 10);
    } else {
      setTimeout(() => {
        proc.stdout.emit('data', Buffer.from('{"running":false}', 'utf8'));
        proc.emit('exit', 0, null);
      }, 5);
    }
    return proc;
  };

  const mgr = createNcmTogetherManager({
    stateFile: path.join(tmpDir, 'ncm-state.json'),
    cacheDir: path.join(tmpDir, 'ncm-cache'),
    getConfig: () => ({
      enabled: true,
      processHookEnabled: true,
      clientPath: 'C:\\Program Files\\NetEase\\CloudMusic\\cloudmusic.exe',
    }),
    spawnImpl: mockSpawn,
    platformOverride: 'win32',
    idleFallbackPollMs: 45,
    log: (msg) => logs.push(String(msg)),
  });

  try {
    mgr.startProcessHook();
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(wmiSpawnCount, 1, 'WMI watcher should spawn once and circuit-break on exit 22');

    // Even if syncProcessHook is triggered again later, degraded WMI state prevents re-spawning WMI watcher
    mgr.syncProcessHook();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(wmiSpawnCount, 1, 'Degraded WMI state must not respawn ManagementEventWatcher');

    const snap = await mgr.getStatusSnapshot();
    assert.ok(
      logs.some((line) => line.includes('已自动熔断 WMI 订阅并降级为'))
      && snap.logs.some((item) => String(item?.msg || item?.text || item).includes('已自动熔断 WMI 订阅并降级为')),
      'Should record WMI fallback log entry',
    );
  } finally {
    mgr.stopProcessHook();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Multi-ref image edit: sends single image field for 1 ref, image[] for 2+ refs, and falls back for legacy single-image relays', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-multiref-test-'));
  const refObj1 = { buffer: ONE_PIXEL_PNG, mimeType: 'image/png' };
  const refObj2 = { buffer: ONE_PIXEL_PNG, mimeType: 'image/png' };

  try {
    // Case A: 1 reference image -> field name MUST be 'image'
    let singleForm = null;
    const resSingle = await generateImageViaOpenAiCompat({
      apiKey: 'sk-test',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-image-1',
      prompt: 'draw cat',
      referenceImages: [refObj1],
      outputDir: tmpDir,
      fetchImpl: async (_url, init) => {
        singleForm = init.body;
        return new Response(JSON.stringify({ data: [{ b64_json: ONE_PIXEL_PNG.toString('base64') }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    assert.equal(resSingle.usedEditEndpoint, true);
    assert.equal(resSingle.usedReferenceCount, 1);
    assert.equal(singleForm.getAll('image').length, 1);
    assert.equal(singleForm.getAll('image[]').length, 0);

    // Case B: 2 reference images -> field name MUST be 'image[]' (fixes OpenAI HTTP 400 Duplicate parameter: 'image')
    let multiForm = null;
    const resMulti = await generateImageViaOpenAiCompat({
      apiKey: 'sk-test',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-image-1',
      prompt: 'draw cat cosplaying user photo',
      referenceImages: [refObj1, refObj2],
      outputDir: tmpDir,
      fetchImpl: async (_url, init) => {
        multiForm = init.body;
        return new Response(JSON.stringify({ data: [{ b64_json: ONE_PIXEL_PNG.toString('base64') }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    assert.equal(resMulti.usedEditEndpoint, true);
    assert.equal(resMulti.usedReferenceCount, 2);
    assert.equal(multiForm.getAll('image[]').length, 2);
    assert.equal(multiForm.getAll('image').length, 0);

    // Case C: Legacy third-party relay rejecting 'image[]' with HTTP 400 -> auto-falls back to single 'image'
    const attempts = [];
    const resFallback = await generateImageViaOpenAiCompat({
      apiKey: 'sk-test',
      baseUrl: 'https://relay.example.com/v1',
      model: 'gpt-image-1',
      prompt: 'draw cat',
      referenceImages: [refObj1, refObj2],
      outputDir: tmpDir,
      fetchImpl: async (_url, init) => {
        const form = init.body;
        attempts.push({
          imageCount: form.getAll('image').length,
          imageArrayCount: form.getAll('image[]').length,
        });
        if (attempts.length === 1) {
          return new Response(JSON.stringify({ error: { message: 'Missing required parameter: image (unknown field image[])' } }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ data: [{ b64_json: ONE_PIXEL_PNG.toString('base64') }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts[0], { imageCount: 0, imageArrayCount: 2 });
    assert.deepEqual(attempts[1], { imageCount: 1, imageArrayCount: 0 });
    assert.equal(resFallback.usedReferenceCount, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Windows FFmpeg: double-slash normalization, whale-girl imageio_ffmpeg auto-discovery, and disk config.json hot-sync', () => {
  const drv = ['D', ':'].join('');
  assert.equal(
    normalizeFfmpegPathInput(`  "${drv}\\\\whale-girl\\\\runtime\\\\python\\\\ffmpeg-win-x86_64-v9.0.2.exe" `, { platform: 'win32' }),
    `${drv}\\whale-girl\\runtime\\python\\ffmpeg-win-x86_64-v9.0.2.exe`,
  );
  assert.equal(
    normalizeFfmpegPathInput('\\\\nas-server\\share\\\\tools\\\\ffmpeg.exe', { platform: 'win32' }),
    '\\\\nas-server\\share\\tools\\ffmpeg.exe',
  );

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-ffmpeg-discover-'));
  try {
    const binDir = path.join(
      tmpHome,
      'whale-girl',
      'runtime',
      'python',
      'Lib',
      'site-packages',
      'imageio_ffmpeg',
      'binaries',
    );
    fs.mkdirSync(binDir, { recursive: true });
    const fakeFfmpeg = path.join(binDir, 'ffmpeg-win-x86_64-v9.0.2.exe');
    fs.writeFileSync(fakeFfmpeg, 'MZ-fake-ffmpeg');

    resetFfmpegProbeCache();
    const discovered = discoverLocalFfmpegBinary({
      platform: 'win32',
      env: { PATH: '' },
      homeDir: tmpHome,
      includeDriveScan: false,
    });
    assert.ok(discovered, 'Should auto-discover whale-girl imageio_ffmpeg binary');
    assert.equal(discovered.path, fakeFfmpeg);
    assert.equal(discovered.via, 'whale-bundled');

    const probed = probeFfmpegExecutable({
      ffmpegPath: null,
      platform: 'win32',
      env: { PATH: '' },
      homeDir: tmpHome,
      includeDriveScan: false,
      bypassCache: true,
    });
    assert.equal(probed.available, true);
    assert.equal(probed.path, fakeFfmpeg);
    assert.equal(probed.via, 'whale-bundled');

    const resolved = resolveFfmpeg({
      ffmpegPath: null,
      platform: 'win32',
      env: { PATH: '' },
      homeDir: tmpHome,
      includeDriveScan: false,
    });
    assert.equal(resolved, fakeFfmpeg);

    // Disk config.json hot-sync without restart
    const cfg = { socialV2: { voice: { ffmpegPath: '' } } };
    const configFile = path.join(tmpHome, 'config.json');
    const messyPath = `${tmpHome}//whale-girl//runtime//python//Lib//site-packages//imageio_ffmpeg//binaries//ffmpeg-win-x86_64-v9.0.2.exe`;
    fs.writeFileSync(configFile, JSON.stringify({
      socialV2: { voice: { ffmpegPath: messyPath } },
    }), 'utf8');

    const synced = syncLiveFfmpegPathFromDisk(cfg, tmpHome);
    assert.ok(!synced.includes('//'), 'Redundant double slashes should be collapsed on hot-sync');
    assert.equal(cfg.socialV2.voice.ffmpegPath, synced);
  } finally {
    resetFfmpegProbeCache();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('Windows bridge stop planner: recognizes Antigravity.exe bridge host & -e file:/// respawn while protecting main IDE processes', () => {
  assert.equal(isBridgeHostProcessName('Antigravity.exe'), true);
  assert.equal(isBridgeHostProcessName('node.exe'), true);
  assert.equal(isBridgeHostProcessName('chrome.exe'), false);

  const winPluginRoot = 'C:\\Users\\demo\\.gemini\\antigravity\\plugins\\agy-hakimipara';
  const directAntigravityProc = {
    pid: 18420,
    parentPid: 4100,
    name: 'Antigravity.exe',
    commandLine: '"C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe" "C:\\Users\\demo\\.gemini\\antigravity\\plugins\\agy-hakimipara\\src\\bridge.js"',
  };
  assert.equal(isBridgeCommandLine(directAntigravityProc.commandLine), true);
  assert.equal(isBridgeProcess(directAntigravityProc, winPluginRoot), true);

  const planDirect = planStop({
    port: 3120,
    root: winPluginRoot,
    lockPid: 18420,
    listenerPid: 18420,
    processes: [directAntigravityProc],
  });
  assert.equal(planDirect.action, 'stop');
  assert.equal(planDirect.bridgePid, 18420);

  // Self-respawned via console-admin.js `-e "setTimeout(() => { import(\"file:///.../src/bridge.js\") ..."`
  const respawnedAntigravityProc = {
    pid: 29512,
    parentPid: 1,
    name: 'Antigravity.exe',
    commandLine: '"C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe" -e "setTimeout(() => { import(\\"file:///C:/Users/demo/.gemini/antigravity/plugins/agy-hakimipara/src/bridge.js\\") }, 450);"',
  };
  assert.equal(isBridgeCommandLine(respawnedAntigravityProc.commandLine), true);
  assert.equal(isBridgeProcess(respawnedAntigravityProc, winPluginRoot), true);

  const planRespawned = planStop({
    port: 3120,
    root: winPluginRoot,
    lockPid: 29512,
    listenerPid: 29512,
    processes: [respawnedAntigravityProc],
  });
  assert.equal(planRespawned.action, 'stop');
  assert.equal(planRespawned.bridgePid, 29512);

  // Main Antigravity IDE GUI / renderer process MUST NEVER match as bridge
  const mainIdeProc = {
    pid: 4100,
    parentPid: 1200,
    name: 'Antigravity.exe',
    commandLine: '"C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe" --type=renderer --lang=zh-CN',
  };
  assert.equal(isBridgeProcess(mainIdeProc, winPluginRoot), false);
  const planProtectIde = planStop({
    port: 3120,
    root: winPluginRoot,
    lockPid: 4100,
    listenerPid: 4100,
    processes: [mainIdeProc],
  });
  assert.equal(planProtectIde.action, 'abort');
});
