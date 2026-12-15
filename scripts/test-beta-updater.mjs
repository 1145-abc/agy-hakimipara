import { fileURLToPath as __shimFileUrl } from 'node:url';
import { dirname as __shimDir, resolve as __shimResolve } from 'node:path';
import { installSplitSourceTestShim as __installSplitShim } from './helpers/split-source-test-shim.mjs';
__installSplitShim(__shimResolve(__shimDir(__shimFileUrl(import.meta.url)), '..'));
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { test } from 'node:test';
import {
  INSTALL_META_FILE,
  checkPluginUpdate,
  clearLocalVersionInfoCache,
  compareVersions,
  computeGitBlobSha1,
  formatDisplayVersion,
  getLocalVersionInfo,
  inferUpdateChannel,
  isSafeGitBranchName,
  normalizeUpdaterConfig,
  performOnlineUpdate,
  readResponseBytesWithIdleTimeout,
  resolveUpdaterTarget,
  runCommandAsync,
} from '../src/self-updater.js';
import { proxyAwareFetch } from '../src/system-proxy.js';
import { createUsageAndSystemRoutes } from '../src/routes/usage-and-system.js';
import { buildMcpConsoleHtml } from '../src/mcp-console-app.js';
import { resolveNextSemver } from './bump-version.mjs';

function seedMinimalPluginDir(dir, version = '3.2.0') {
  fs.mkdirSync(path.join(dir, 'node_modules', '@modelcontextprotocol', 'sdk'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'agy-hakimipara', version, dependencies: { zod: '^4.6.7' } }),
    'utf8',
  );
  for (const rel of [
    ['src', 'bridge.js'],
    ['src', 'self-updater.js'],
    ['src', 'codex-imagegen.js'],
    ['src', 'mcp-onebot-safe.js'],
    ['src', 'mcp-console-app.js'],
    ['sidecars', 'cat_studio', 'main.mjs'],
    ['public', 'console.html'],
  ]) {
    const p = path.join(dir, ...rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, `// ${version}\n`, 'utf8');
  }
}

test('BetaUpdater-1: SemVer 2.0.0 预发布版本号比较、展示格式化与安全分支名校验', () => {
  assert.equal(formatDisplayVersion('3.2.0'), '3.2');
  assert.equal(formatDisplayVersion('3.2.1'), '3.2.1');
  assert.equal(formatDisplayVersion('v3.3.0-beta.1'), '3.3.0-beta.1');
  assert.equal(formatDisplayVersion('3.3.0-rc.2+build9'), '3.3.0-rc.2');

  // 3.3.0 > 3.3.0-rc.1 > 3.3.0-beta.10 > 3.3.0-beta.2 > 3.3.0-beta.1 > 3.2.0
  assert.equal(compareVersions('3.3.0-beta.1', '3.2.0'), 1);
  assert.equal(compareVersions('3.3.0-beta.2', '3.3.0-beta.1'), 1);
  assert.equal(compareVersions('3.3.0-beta.10', '3.3.0-beta.2'), 1);
  assert.equal(compareVersions('3.3.0-rc.1', '3.3.0-beta.9'), 1);
  assert.equal(compareVersions('3.3.0', '3.3.0-beta.5'), 1, '同版本号正式版必须高于 Beta 预发布版');
  assert.equal(compareVersions('3.3.0-beta.5', '3.3.0'), -1);
  assert.equal(compareVersions('3.3.0-beta.2', '3.3.0-beta.2'), 0);

  // 分支安全校验：拦截参数注入与路径穿越
  for (const okBr of ['main', 'beta', 'beta-v3.3', 'feat/v3.2-hybrid-speedup', 'release_3.3']) {
    assert.equal(isSafeGitBranchName(okBr), true, `应放行合法分支名: ${okBr}`);
  }
  for (const badBr of ['', '--upload-pack=evil', '-b', '../etc/passwd', 'foo..bar', '.hidden', 'a//b', 'ref.lock', 'bad branch']) {
    assert.equal(isSafeGitBranchName(badBr), false, `应拦截非法分支名: ${badBr}`);
  }

  // 配置归一化：默认 betaEnabled=false，并兼容旧版 channel='beta' 或 branch='beta'
  const defCfg = normalizeUpdaterConfig({});
  assert.deepEqual(defCfg, { betaEnabled: false, channel: 'stable', branch: 'main', betaBranch: 'beta', repo: '', notifyOwnerQQ: false });

  const explicitToggleOn = normalizeUpdaterConfig({ betaEnabled: true, betaBranch: 'beta-v3.3' });
  assert.equal(explicitToggleOn.betaEnabled, true);
  assert.equal(explicitToggleOn.channel, 'beta');
  assert.equal(explicitToggleOn.betaBranch, 'beta-v3.3');

  const legacyBeta = normalizeUpdaterConfig({ branch: 'beta', notifyOwnerQQ: true });
  assert.equal(legacyBeta.betaEnabled, true);
  assert.equal(legacyBeta.channel, 'beta');
  assert.equal(legacyBeta.branch, 'main', '旧版 branch=beta 迁移后应保留正式版分支为 main，确保随时能切回正式版');
  assert.equal(legacyBeta.betaBranch, 'beta');
  assert.equal(legacyBeta.notifyOwnerQQ, true);

  assert.equal(resolveUpdaterTarget(defCfg, { betaEnabled: true }).branch, 'beta');
  assert.equal(resolveUpdaterTarget(explicitToggleOn, { betaEnabled: false }).branch, 'main');
  assert.equal(inferUpdateChannel({ version: '3.3.0-beta.1' }), 'beta');
  assert.equal(inferUpdateChannel({ branch: 'beta' }), 'beta');
  assert.equal(inferUpdateChannel({ branch: 'main', version: '3.2.0' }), 'stable');

  // bump-version.mjs 发版版本号递进与转正
  assert.equal(resolveNextSemver('--beta', '3.2.0'), '3.3.0-beta.1');
  assert.equal(resolveNextSemver('--beta', '3.3.0-beta.1'), '3.3.0-beta.2');
  assert.equal(resolveNextSemver('--release', '3.3.0-beta.2'), '3.3.0');
  assert.equal(resolveNextSemver('3.3-beta.1', '3.2.0'), '3.3.0-beta.1');
  assert.equal(resolveNextSemver('3.3', '3.3.0-beta.2'), '3.3.0');
});

test('BetaUpdater-2: 远端尚未创建 beta 分支时优雅返回 branchExists=false，执行升级给出明确提示', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-beta-unpub-'));
  try {
    seedMinimalPluginDir(tmpDir, '3.2.0');
    fs.writeFileSync(
      path.join(tmpDir, INSTALL_META_FILE),
      JSON.stringify({
        version: '3.2.0',
        channel: 'stable',
        branch: 'main',
        commitSha: '1111111111111111111111111111111111111111',
        repo: 'LeisureLake/agy-hakimipara',
      }),
      'utf8',
    );
    clearLocalVersionInfoCache(tmpDir);

    const mockNoBetaFetch = async (url) => {
      const u = String(url);
      if (u.includes('/commits/beta')) {
        return { ok: false, status: 422 };
      }
      return { ok: false, status: 404 };
    };

    const chk = await checkPluginUpdate({
      codeRoot: tmpDir,
      channel: 'beta',
      betaBranch: 'beta',
      fetchImpl: mockNoBetaFetch,
    });
    assert.equal(chk.ok, true);
    assert.equal(chk.channel, 'beta');
    assert.equal(chk.branch, 'beta');
    assert.equal(chk.branchExists, false);
    assert.equal(chk.hasUpdate, false);

    await assert.rejects(
      () => performOnlineUpdate({
        codeRoot: tmpDir,
        targetPluginDir: path.join(tmpDir, 'dst'),
        channel: 'beta',
        betaBranch: 'beta',
        fetchImpl: mockNoBetaFetch,
      }),
      /暂未发布分支「beta」/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BetaUpdater-3: 正式版 -> Beta 尝鲜版 -> 切回正式版 / 升级同号正式版全链路闭环', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-beta-flow-'));
  try {
    const installedDir = path.join(tmpDir, 'installed');
    const betaUpstreamDir = path.join(tmpDir, 'upstream-beta');
    seedMinimalPluginDir(installedDir, '3.2.0');
    seedMinimalPluginDir(betaUpstreamDir, '3.3.0-beta.1');
    fs.writeFileSync(
      path.join(installedDir, INSTALL_META_FILE),
      JSON.stringify({
        version: '3.2.0',
        channel: 'stable',
        branch: 'main',
        commitSha: 'aaaaaaa111111111111111111111111111111111',
        commitDate: '2026-12-10T00:00:00Z',
        repo: 'LeisureLake/agy-hakimipara',
      }),
      'utf8',
    );
    clearLocalVersionInfoCache(installedDir);

    let stableRemoteVersion = '3.2.0';
    let stableRemoteSha = 'aaaaaaa111111111111111111111111111111111';
    const betaRemoteSha = 'bbbbbbb222222222222222222222222222222222';

    const mockDualChannelFetch = async (url) => {
      const u = String(url);
      if (u.includes('/commits/beta')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            sha: betaRemoteSha,
            commit: { message: 'feat(beta): experimental turbo engine', committer: { date: '2026-12-11T08:00:00Z' } },
          }),
        };
      }
      if (u.includes('/commits/main')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            sha: stableRemoteSha,
            commit: { message: `chore(release): v${stableRemoteVersion}`, committer: { date: '2026-12-10T00:00:00Z' } },
          }),
        };
      }
      if (u.includes(betaRemoteSha)) {
        return { ok: true, status: 200, json: async () => ({ version: '3.3.0-beta.1' }) };
      }
      return { ok: true, status: 200, json: async () => ({ version: stableRemoteVersion }) };
    };

    // 1. 当前在正式版 3.2.0，检查 Beta 通道发现 3.3.0-beta.1
    const chkBeta = await checkPluginUpdate({
      codeRoot: installedDir,
      channel: 'beta',
      fetchImpl: mockDualChannelFetch,
    });
    assert.equal(chkBeta.hasUpdate, true);
    assert.equal(chkBeta.versionBump, true);
    assert.equal(chkBeta.channel, 'beta');
    assert.equal(chkBeta.channelSwitch, true);
    assert.equal(chkBeta.remote.version, '3.3.0-beta.1');

    // 2. 执行升级到 Beta 通道，验证 .install-meta.json 持久化 channel='beta' & branch='beta'
    const updRes = await performOnlineUpdate({
      codeRoot: installedDir,
      targetPluginDir: installedDir,
      channel: 'beta',
      branch: 'beta',
      sourceTarballDir: betaUpstreamDir,
    });
    assert.equal(updRes.ok, true);
    assert.equal(updRes.current.version, '3.3.0-beta.1');
    assert.equal(updRes.current.channel, 'beta');
    assert.equal(updRes.current.branch, 'beta');
    const localAfterBeta = getLocalVersionInfo(installedDir, { force: true });
    assert.equal(localAfterBeta.channel, 'beta');
    assert.equal(localAfterBeta.displayVersion, '3.3.0-beta.1');

    // 3. 处于 3.3.0-beta.1 时切回检查正式版 (3.2.0)：不弹自动新版本报警 (hasUpdate=false)，但开启一键回退正式版 (canSwitchToStable=true)
    const chkRollbackStable = await checkPluginUpdate({
      codeRoot: installedDir,
      channel: 'stable',
      fetchImpl: mockDualChannelFetch,
    });
    assert.equal(chkRollbackStable.hasUpdate, false);
    assert.equal(chkRollbackStable.canSwitchToStable, true);
    assert.equal(chkRollbackStable.channelSwitch, true);
    assert.equal(chkRollbackStable.remote.displayVersion, '3.2');

    // 4. 当正式版发布 v3.3.0 转正后，3.3.0 > 3.3.0-beta.1，检查正式版立即提示有新版可转正升级
    stableRemoteVersion = '3.3.0';
    stableRemoteSha = 'ccccccc333333333333333333333333333333333';
    const chkGraduateStable = await checkPluginUpdate({
      codeRoot: installedDir,
      channel: 'stable',
      fetchImpl: mockDualChannelFetch,
    });
    assert.equal(chkGraduateStable.hasUpdate, true);
    assert.equal(chkGraduateStable.versionBump, true);
    assert.equal(chkGraduateStable.remote.version, '3.3.0');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BetaUpdater-4: HTTP 路由鉴权、通道与自定义 Beta 分支持久化及 MCP 前端内联完整性', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-beta-routes-'));
  try {
    const cfgFile = path.join(tmpDir, 'config.json');
    fs.writeFileSync(cfgFile, JSON.stringify({ updater: { channel: 'stable', branch: 'main', betaBranch: 'beta' } }), 'utf8');
    const liveCfg = { updater: { channel: 'stable', branch: 'main', betaBranch: 'beta', notifyOwnerQQ: false } };
    const checkCalls = [];
    const applyCalls = [];

    const handle = createUsageAndSystemRoutes({
      getCfg: () => liveCfg,
      CODE_ROOT: tmpDir,
      ROOT: tmpDir,
      readConfigObject: (fp) => JSON.parse(fs.readFileSync(fp, 'utf8')),
      atomicWriteJson: (fp, obj) => fs.writeFileSync(fp, JSON.stringify(obj, null, 2), 'utf8'),
      tokenLedger: { summary: () => ({}), stats: () => ({}) },
      promptAudit: { getReport: () => ({}) },
      runtimeMetrics: { getSnapshot: () => ({}) },
      priceTable: { symbol: '¥' },
      getLocalVersionInfo: () => ({ version: '3.2.0', channel: 'stable', branch: 'main' }),
      getInstalledPluginDir: () => tmpDir,
      checkPluginUpdate: async (opts) => {
        checkCalls.push(opts);
        return { ok: true, channel: opts.channel, branch: opts.branch, branchExists: true, hasUpdate: false, local: { version: '3.2.0' }, remote: { version: '3.2.0' } };
      },
      performOnlineUpdate: async (opts) => {
        applyCalls.push(opts);
        return { ok: true, updated: true, current: { version: '3.3.0-beta.1', shortSha: '1234567', channel: opts.channel, branch: opts.branch } };
      },
      discoverClientLanguageServer: async () => null,
      callClientLsRpc: async () => ({}),
      saveState: () => {},
      saveSocialV2State: () => {},
      releaseLock: () => {},
      spawnDetached: () => ({ unref: () => {} }),
      appendActivity: () => {},
      log: () => {},
    });

    const callRoute = async (method, urlStr, body = {}, headers = {}) => {
      let status = 200;
      let payload = null;
      const handled = await handle(
        { method, headers },
        {},
        new URL(urlStr, 'http://127.0.0.1:3120'),
        {
          readBody: async () => body,
          sendJson: (obj, sc = 200) => { payload = obj; status = sc; },
        },
      );
      return { handled, status, payload };
    };

    // 1. Agent 调用严格返回 403
    const agentBlocked = await callRoute('POST', '/api/system/update-channel', { betaEnabled: true }, { 'x-agent-token': 'tok' });
    assert.equal(agentBlocked.status, 403);

    // 2. 非法开关值、非法通道与非法分支名拦截返回 400
    assert.equal((await callRoute('POST', '/api/system/update-channel', { betaEnabled: 'yes' })).status, 400);
    assert.equal((await callRoute('POST', '/api/system/update-channel', { channel: 'nightly' })).status, 400);
    assert.equal((await callRoute('POST', '/api/system/update-channel', { betaEnabled: true, betaBranch: '--evil' })).status, 400);
    assert.equal((await callRoute('GET', '/api/system/update-check?channel=invalid')).status, 400);
    assert.equal((await callRoute('GET', '/api/system/update-check?beta=invalid')).status, 400);

    // 3. 单独打开 Beta 开关 (betaEnabled: true) 并自定义 betaBranch，验证落盘与 check 默认跟随
    const saveBeta = await callRoute('POST', '/api/system/update-channel', { betaEnabled: true, betaBranch: 'beta-v3.3' });
    assert.equal(saveBeta.status, 200);
    assert.equal(saveBeta.payload.betaEnabled, true);
    assert.equal(saveBeta.payload.updaterConfig.betaEnabled, true);
    assert.equal(saveBeta.payload.updaterConfig.channel, 'beta');
    assert.equal(saveBeta.payload.updaterConfig.betaBranch, 'beta-v3.3');
    const savedOnDisk = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    assert.equal(savedOnDisk.updater.betaEnabled, true);
    assert.equal(savedOnDisk.updater.channel, 'beta');
    assert.equal(savedOnDisk.updater.betaBranch, 'beta-v3.3');

    const chkDefault = await callRoute('GET', '/api/system/update-check');
    assert.equal(chkDefault.status, 200);
    assert.equal(chkDefault.payload.betaEnabled, true);
    assert.equal(checkCalls.at(-1).channel, 'beta');
    assert.equal(checkCalls.at(-1).branch, 'beta-v3.3');

    // 4. 关闭 Beta 开关 / update-apply 指定 betaEnabled=false (restart=false 避免测试进程退出)，验证透传 main 且自动更新持久化开关
    const applyStable = await callRoute('POST', '/api/system/update-apply', { betaEnabled: false, restart: false });
    assert.equal(applyStable.status, 200);
    assert.equal(applyCalls.at(-1).channel, 'stable');
    assert.equal(applyCalls.at(-1).branch, 'main');
    const afterCloseOnDisk = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    assert.equal(afterCloseOnDisk.updater.betaEnabled, false);
    assert.equal(afterCloseOnDisk.updater.channel, 'stable');

    // 5. 验证 MCP App 内联打包采用升级控制页单一视图 + 单独 Beta 开关（不含双通道切分标签）
    const bundled = buildMcpConsoleHtml();
    assert.match(bundled, /id="updBetaEnabledChk"/);
    assert.doesNotMatch(bundled, /id="updChannelTabs"/);
    assert.match(bundled, /id="updBetaBranchInput"/);
    assert.match(bundled, /\/api\/system\/update-channel/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function buildMinimalTarGzBuffer(rootPrefix, filesMap) {
  const blocks = [];
  for (const [relPath, rawContent] of Object.entries(filesMap)) {
    const body = Buffer.isBuffer(rawContent) ? rawContent : Buffer.from(String(rawContent), 'utf8');
    const fullName = `${rootPrefix}/${relPath}`;
    const header = Buffer.alloc(512, 0);
    header.write(fullName, 0, Math.min(100, Buffer.byteLength(fullName)), 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(`${body.byteLength.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii');
    header.fill(0x20, 148, 156);
    header[156] = 0x30; // '0'
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i];
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    blocks.push(header);
    blocks.push(body);
    const rem = body.byteLength % 512;
    if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

test('BetaUpdater-5: Commit 增量极速热更新（跳过未变动大文件、Blob SHA-1 防篡改、raw 阻断回退 git/blobs、重命名/删除原子回滚及异常自动降级 Tarball）', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-inc-patch-'));
  try {
    const installedDir = path.join(tmpDir, 'installed');
    seedMinimalPluginDir(installedDir, '3.4.1');
    // 预置未变动的大表情文件、将被重命名的旧模块、将被删除的废弃模块，以及用户自定义角色卡
    const stickerPath = path.join(installedDir, 'assets', 'stickers', 'keep-heavy.png');
    fs.mkdirSync(path.dirname(stickerPath), { recursive: true });
    const heavyBytes = Buffer.alloc(64 * 1024, 0x5a);
    fs.writeFileSync(stickerPath, heavyBytes);
    fs.writeFileSync(path.join(installedDir, 'src', 'old-util.js'), 'export const oldUtil = 1;\n', 'utf8');
    fs.writeFileSync(path.join(installedDir, 'src', 'obsolete.js'), 'export const obsolete = true;\n', 'utf8');
    fs.mkdirSync(path.join(installedDir, 'roles'), { recursive: true });
    fs.writeFileSync(path.join(installedDir, 'roles', '猫娘.md'), 'USER_CUSTOM_ROLE', 'utf8');

    const baseSha = '0a767b5000000000000000000000000000000001';
    const headSha = 'db5507b000000000000000000000000000000002';
    fs.writeFileSync(
      path.join(installedDir, INSTALL_META_FILE),
      JSON.stringify({ version: '3.4.1', channel: 'stable', branch: 'main', commitSha: baseSha }),
      'utf8',
    );
    clearLocalVersionInfoCache(installedDir);

    const nextPkgBuf = Buffer.from(JSON.stringify({ name: 'agy-hakimipara', version: '3.4.2', dependencies: { zod: '^4.6.7' } }), 'utf8');
    const nextBridgeBuf = Buffer.from('// 3.4.2 incremental fast bridge\n', 'utf8');
    const nextRenamedBuf = Buffer.from('export const newUtil = 2;\n', 'utf8');
    const nextAddedBuf = Buffer.from('export const addedFeature = true;\n', 'utf8');

    const blobTable = new Map([
      ['package.json', { buf: nextPkgBuf, sha: computeGitBlobSha1(nextPkgBuf) }],
      ['src/bridge.js', { buf: nextBridgeBuf, sha: computeGitBlobSha1(nextBridgeBuf) }],
      ['src/new-util.js', { buf: nextRenamedBuf, sha: computeGitBlobSha1(nextRenamedBuf) }],
      ['src/added-feature.js', { buf: nextAddedBuf, sha: computeGitBlobSha1(nextAddedBuf) }],
    ]);

    let tarballRequested = 0;
    let blobApiUsed = 0;
    let corruptBlobMode = false;

    const mockIncrementalFetch = async (url) => {
      const u = String(url);
      if (u.includes('/commits/main')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            sha: headSha,
            commit: { message: 'release(v3.4.2): incremental test', committer: { date: '2026-12-12T00:00:00Z' } },
          }),
        };
      }
      if (u.includes(`/compare/${baseSha}...${headSha}`)) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            status: 'ahead',
            behind_by: 0,
            merge_base_commit: { sha: baseSha },
            files: [
              { filename: 'package.json', status: 'modified', sha: blobTable.get('package.json').sha },
              { filename: 'src/bridge.js', status: 'modified', sha: blobTable.get('src/bridge.js').sha },
              { filename: 'src/new-util.js', previous_filename: 'src/old-util.js', status: 'renamed', sha: blobTable.get('src/new-util.js').sha },
              { filename: 'src/added-feature.js', status: 'added', sha: blobTable.get('src/added-feature.js').sha },
              { filename: 'src/obsolete.js', status: 'removed', sha: '0000000000000000000000000000000000000000' },
              { filename: '.github/workflows/ci.yml', status: 'modified', sha: '1234567890abcdef1234567890abcdef12345678' },
            ],
          }),
        };
      }
      // 模拟 src/new-util.js 在 raw 域名连接失败，验证自动回退同源 /git/blobs/{sha}
      if (u.includes(`/${headSha}/`)) {
        const rel = decodeURIComponent(u.split(`/${headSha}/`)[1] || '');
        if (rel === 'src/new-util.js') {
          return { ok: false, status: 502 };
        }
        const hit = blobTable.get(rel);
        if (hit) {
          const payload = corruptBlobMode && rel === 'src/bridge.js' ? Buffer.from('TAMPERED_BYTES') : hit.buf;
          return new Response(payload, { status: 200 });
        }
      }
      if (u.includes('/git/blobs/')) {
        const sha = u.split('/git/blobs/')[1];
        for (const [rel, entry] of blobTable.entries()) {
          if (entry.sha === sha) {
            if (corruptBlobMode && rel === 'src/bridge.js') {
              return { ok: false, status: 500 };
            }
            blobApiUsed += 1;
            return {
              ok: true,
              status: 200,
              json: async () => ({ encoding: 'base64', content: entry.buf.toString('base64') }),
            };
          }
        }
      }
      if (u.includes('/tar.gz/')) {
        tarballRequested += 1;
        const gz = buildMinimalTarGzBuffer('agy-hakimipara-main', {
          'package.json': nextPkgBuf,
          'src/bridge.js': '// 3.4.2 from fallback tarball\n',
          'src/self-updater.js': '// ok\n',
          'src/codex-imagegen.js': '// ok\n',
          'src/mcp-onebot-safe.js': '// ok\n',
          'src/mcp-console-app.js': '// ok\n',
          'sidecars/cat_studio/main.mjs': '// ok\n',
          'public/console.html': '<html>ok</html>',
        });
        return new Response(gz, { status: 200, headers: { 'content-length': String(gz.byteLength) } });
      }
      return { ok: false, status: 404 };
    };

    // 1) 故障注入：增量更新在 finalize 阶段抛错时，重命名/删除的旧文件与修改文件必须 100% 原子回滚
    await assert.rejects(
      () => performOnlineUpdate({
        codeRoot: installedDir,
        targetPluginDir: installedDir,
        fetchImpl: mockIncrementalFetch,
        _beforeFinalizeTestHook: async () => {
          throw new Error('simulated incremental finalize crash');
        },
      }),
      /simulated incremental finalize crash/,
    );
    assert.equal(fs.existsSync(path.join(installedDir, 'src', 'old-util.js')), true, '回滚后被重命名移除的旧文件必须恢复');
    assert.equal(fs.existsSync(path.join(installedDir, 'src', 'obsolete.js')), true, '回滚后被删除的旧文件必须恢复');
    assert.equal(fs.existsSync(path.join(installedDir, 'src', 'added-feature.js')), false, '回滚后新增文件必须清理');
    assert.equal(JSON.parse(fs.readFileSync(path.join(installedDir, 'package.json'), 'utf8')).version, '3.4.1');

    // 2) 正常执行增量热更新：0 次请求全量 tarball，跳过 64KB 未变表情包，raw 失败文件自动走 git/blobs 补齐
    const resInc = await performOnlineUpdate({
      codeRoot: installedDir,
      targetPluginDir: installedDir,
      fetchImpl: mockIncrementalFetch,
    });
    assert.equal(resInc.ok, true);
    assert.equal(resInc.method, 'incremental-patch');
    assert.equal(tarballRequested, 0, '增量更新命中时绝不应下载全量 tar.gz');
    assert.ok(blobApiUsed >= 1, 'raw 域名失败时应自动回退同源 git/blobs 接口');
    assert.equal(resInc.current.version, '3.4.2');
    assert.equal(resInc.current.commitSha, headSha);
    assert.equal(fs.readFileSync(path.join(installedDir, 'src', 'bridge.js'), 'utf8'), nextBridgeBuf.toString('utf8'));
    assert.equal(fs.readFileSync(path.join(installedDir, 'src', 'new-util.js'), 'utf8'), nextRenamedBuf.toString('utf8'));
    assert.equal(fs.readFileSync(path.join(installedDir, 'src', 'added-feature.js'), 'utf8'), nextAddedBuf.toString('utf8'));
    assert.equal(fs.existsSync(path.join(installedDir, 'src', 'old-util.js')), false, '重命名旧文件应被清理');
    assert.equal(fs.existsSync(path.join(installedDir, 'src', 'obsolete.js')), false, '上游删除文件应被清理');
    assert.equal(Buffer.compare(fs.readFileSync(stickerPath), heavyBytes), 0, '未变动表情包资源应原封保留');
    assert.equal(fs.readFileSync(path.join(installedDir, 'roles', '猫娘.md'), 'utf8'), 'USER_CUSTOM_ROLE');

    // 3) 当增量文件被代理篡改/截断导致 Blob SHA-1 校验不匹配时，必须自动无感降级到 Tarball 全量更新
    fs.writeFileSync(
      path.join(installedDir, INSTALL_META_FILE),
      JSON.stringify({ version: '3.4.1', channel: 'stable', branch: 'main', commitSha: baseSha }),
      'utf8',
    );
    clearLocalVersionInfoCache(installedDir);
    corruptBlobMode = true;
    const resFallback = await performOnlineUpdate({
      codeRoot: installedDir,
      targetPluginDir: installedDir,
      fetchImpl: mockIncrementalFetch,
    });
    assert.equal(resFallback.ok, true);
    assert.equal(resFallback.method, 'tarball', '增量校验失败时必须自动回退 tarball 全量包');
    assert.equal(tarballRequested, 1);
    assert.match(fs.readFileSync(path.join(installedDir, 'src', 'bridge.js'), 'utf8'), /from fallback tarball/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BetaUpdater-6: system-proxy 收到响应头后断流 AbortSignal 即时中断 + 空闲看门狗放行慢速流并拦截假死流', async () => {
  // 1a) 验证 system-proxy.js 源码在 HTTP 与 HTTPS 两条分支均保留响应流期间的 AbortSignal 销毁钩子，避免收到响应头后提前移除监听
  const sysProxySrc = fs.readFileSync(path.join(process.cwd(), 'src', 'system-proxy.js'), 'utf8');
  const destroyHits = sysProxySrc.match(/activeRes\?\.destroy\(abortErr\)/g) || [];
  assert.equal(destroyHits.length, 2, 'HTTP 与 HTTPS 代理分支均须在响应体流式读取期间响应 AbortSignal 销毁 activeRes');

  // 1b) 在允许本地端口监听的环境（如 CI / 本地终端）实测 proxyAwareFetch HTTP 200 后中途断流被空闲看门狗即时中断；无网络沙盒 EPERM 时走等效内存流验证
  const openServerSockets = new Set();
  const stallProxy = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': '1048576' });
    res.write(Buffer.from('first-chunk-before-stall'));
  });
  stallProxy.on('connection', (sock) => {
    openServerSockets.add(sock);
    sock.on('close', () => openServerSockets.delete(sock));
  });
  let proxyPort = 0;
  try {
    await new Promise((resolve, reject) => {
      stallProxy.once('error', reject);
      stallProxy.listen(0, '127.0.0.1', resolve);
    });
    proxyPort = stallProxy.address().port;
  } catch (err) {
    if (err?.code !== 'EPERM') throw err;
  }

  if (proxyPort > 0) {
    const mockRemoteUrl = ['http://', 'upd-test', '.invalid', '/pkg.tar.gz'].join('');
    try {
      const ac = new AbortController();
      const res = await proxyAwareFetch(
        mockRemoteUrl,
        { method: 'GET', signal: ac.signal },
        { proxyUrl: `http://127.0.0.1:${proxyPort}`, fallbackDirect: false },
      );
      assert.equal(res.status, 200);
      const t0 = Date.now();
      await assert.rejects(
        () => readResponseBytesWithIdleTimeout(res, {
          idleTimeoutMs: 220,
          maxTotalMs: 5000,
          abortController: ac,
          label: '测试更新包',
        }),
        /未收到新数据|aborted/i,
      );
      assert.ok(Date.now() - t0 < 2000, '空闲看门狗必须在超时阈值附近迅速唤醒，绝不能无限挂起');
      assert.equal(ac.signal.aborted, true);
    } finally {
      for (const s of openServerSockets) {
        try { s.destroy(); } catch {}
      }
      await new Promise((resolve) => stallProxy.close(resolve));
    }
  } else {
    const { PassThrough, Readable } = await import('node:stream');
    const pt = new PassThrough();
    pt.write(Buffer.from('first-chunk-before-stall'));
    const ac = new AbortController();
    ac.signal.addEventListener('abort', () => {
      pt.destroy(new DOMException('The operation was aborted.', 'AbortError'));
    }, { once: true });
    const stalledRes = new Response(Readable.toWeb(pt), { status: 200, headers: { 'content-length': '1048576' } });
    const t0 = Date.now();
    await assert.rejects(
      () => readResponseBytesWithIdleTimeout(stalledRes, {
        idleTimeoutMs: 220,
        maxTotalMs: 5000,
        abortController: ac,
        label: '测试更新包',
      }),
      /未收到新数据|aborted/i,
    );
    assert.ok(Date.now() - t0 < 2000);
    assert.equal(ac.signal.aborted, true);
  }

  // 2) 验证慢速但持续吐数据的流（总耗时 320ms > 单次空闲阈值 200ms，每 60ms 到达一块）不会被误杀
  const slowSteadyStream = new ReadableStream({
    async start(controller) {
      for (let i = 0; i < 5; i += 1) {
        await new Promise((r) => setTimeout(r, 65));
        controller.enqueue(new TextEncoder().encode(`part-${i};`));
      }
      controller.close();
    },
  });
  const steadyRes = new Response(slowSteadyStream, { status: 200 });
  const steadyOut = await readResponseBytesWithIdleTimeout(steadyRes, {
    idleTimeoutMs: 220,
    maxTotalMs: 5000,
  });
  assert.equal(steadyOut.buffer.toString('utf8'), 'part-0;part-1;part-2;part-3;part-4;');

  // 3) 验证 runCommandAsync 的 idleTimeoutMs：持续输出不杀，静默假死立杀
  const activeChild = await runCommandAsync(
    process.execPath,
    ['-e', 'let n=0; const t=setInterval(()=>{ console.error("Receiving objects: "+(++n)*25+"%"); if(n>=4) clearInterval(t); }, 60);'],
    { timeoutMs: 3000, idleTimeoutMs: 220 },
  );
  assert.equal(activeChild.status, 0);
  assert.equal(activeChild.timedOut, false);

  const hungChild = await runCommandAsync(
    process.execPath,
    ['-e', 'console.error("start"); setTimeout(()=>{}, 5000);'],
    { timeoutMs: 5000, idleTimeoutMs: 180 },
  );
  assert.equal(hungChild.timedOut, true);
  assert.equal(hungChild.idleTimedOut, true);
});
