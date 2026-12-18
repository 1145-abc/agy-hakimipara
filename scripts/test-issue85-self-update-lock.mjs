import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SELF_UPDATE_LOCK_FILE,
  acquireSelfUpdateLock,
  releaseSelfUpdateLock,
} from '../src/self-updater.js';
import { isLiveSelfUpdateLock } from '../sidecars/cat_studio/main.mjs';

test('Issue #85: ITEMS_TO_SYNC writes package.json and plugin.json after code directories', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'src', 'self-updater.js'), 'utf8');
  const m = src.match(/const ITEMS_TO_SYNC = \[([\s\S]*?)\];/);
  assert.ok(m, 'ITEMS_TO_SYNC must exist');
  const items = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
  const pkgIdx = items.indexOf('package.json');
  const pluginIdx = items.indexOf('plugin.json');
  assert.ok(pkgIdx >= 0 && pluginIdx >= 0, 'ITEMS_TO_SYNC must include package.json and plugin.json');
  for (const dir of ['src', 'public', 'scripts', 'sidecars']) {
    const dirIdx = items.indexOf(dir);
    assert.ok(dirIdx >= 0, `ITEMS_TO_SYNC must include ${dir}`);
    assert.ok(pkgIdx > dirIdx, `package.json (${pkgIdx}) must be synced after ${dir} (${dirIdx})`);
    assert.ok(pluginIdx > dirIdx, `plugin.json (${pluginIdx}) must be synced after ${dir} (${dirIdx})`);
  }
});

test('Issue #85: acquireSelfUpdateLock / releaseSelfUpdateLock & isLiveSelfUpdateLock lifecycle', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-issue85-'));
  try {
    assert.equal(isLiveSelfUpdateLock(tmpDir), false);

    const lockPath = acquireSelfUpdateLock(tmpDir, { version: '4.1.8', commitSha: 'abc1234' });
    assert.equal(lockPath, path.join(tmpDir, SELF_UPDATE_LOCK_FILE));
    assert.equal(fs.existsSync(lockPath), true);
    assert.equal(isLiveSelfUpdateLock(tmpDir), true);

    const payload = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    assert.equal(payload.pid, process.pid);
    assert.equal(payload.version, '4.1.8');

    // stale lock should not be treated as live
    assert.equal(isLiveSelfUpdateLock(tmpDir, payload.startedAt + 10 * 60_000), false);

    // dead PID lock should not be treated as live
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, startedAt: Date.now() }), 'utf8');
    assert.equal(isLiveSelfUpdateLock(tmpDir), false);

    // releaseSelfUpdateLock should NOT delete another PID's lock
    releaseSelfUpdateLock(tmpDir);
    assert.equal(fs.existsSync(lockPath), true);

    // acquiring over dead PID succeeds and records current PID
    acquireSelfUpdateLock(tmpDir, { version: '4.1.8' });
    assert.equal(isLiveSelfUpdateLock(tmpDir), true);

    releaseSelfUpdateLock(tmpDir);
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(isLiveSelfUpdateLock(tmpDir), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Issue #85: cat_studio drift check skips recycle when self-update lock is live', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'sidecars', 'cat_studio', 'main.mjs'), 'utf8');
  assert.match(src, /const selfUpdating = isLiveSelfUpdateLock\(CODE_ROOT\);/);
  assert.match(src, /if \(!installingDeps && !selfUpdating && managedChild/);
});

test('Issue #85: fresh sidecar defers bridge restart while update lock is live', async () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'sidecars', 'cat_studio', 'main.mjs'), 'utf8');
  const start = src.indexOf('  const ensureBackendAlive = async');
  const end = src.indexOf('\n  for (const stream', start);
  assert.ok(start >= 0 && end > start);
  const init = new Function('mocks', `
    const { path, isLiveSelfUpdateLock, isTcpPortOpen, probeBridgeVersionInfo, recycleRunningBridge } = mocks;
    const CODE_ROOT = 'code';
    const sidecarPort = 3130;
    const readBridgePort = () => 3120;
    const resolveDataDir = () => 'data';
    const computeBridgeCodeFingerprint = () => 'disk';
    const readConsoleToken = () => '';
    const isVerifiedBridgeLockPid = () => ({ verified: true });
    const writeSidecarGuardianStamp = () => {};
    let initialBootPending = true;
    let shuttingDown = false;
    let bootPromise = null;
    ${src.slice(start, end)}
    return ensureBackendAlive;
  `);

  let locked = true;
  let lockDuringProbe = true;
  let probes = 0;
  let restarts = 0;
  const ensureBackendAlive = init({
    path,
    isLiveSelfUpdateLock: () => locked,
    isTcpPortOpen: async () => true,
    probeBridgeVersionInfo: async () => {
      probes++;
      locked = lockDuringProbe;
      return null;
    },
    recycleRunningBridge: async () => { restarts++; },
  });

  assert.equal(await ensureBackendAlive(), 3120);
  assert.equal(probes, 0);
  assert.equal(restarts, 0);
  locked = false;
  assert.equal(await ensureBackendAlive(), 3120);
  assert.equal(probes, 1);
  assert.equal(restarts, 0);
  locked = false;
  lockDuringProbe = false;
  assert.equal(await ensureBackendAlive(), 3120);
  assert.equal(probes, 2);
  assert.equal(restarts, 1);
});
