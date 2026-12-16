import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  claimBridgeOwner,
  clearSidecarGuardianStamp,
  computeBridgeCodeFingerprint,
  createBridgeRuntimeOwnerState,
  evaluateMcpBootBridgeAction,
  evaluateSidecarBootBridgeAction,
  isLocalTcpPortOpen,
  isPidAlive,
  probeBridgeVersionInfo,
  readLiveSidecarGuardian,
  recycleRunningBridge,
  startBridgeSidecarOwnerWatchdog,
  writeSidecarGuardianStamp,
} from '../src/bridge-lifecycle.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function cleanRmSync(dirPath) {
  try {
    fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
  } catch {}
}

function tryGetFreeLoopbackPort() {
  return new Promise((resolve) => {
    const srv = http.createServer();
    srv.once('error', () => resolve(0));
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address()?.port || 0;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForBridgeReady(port, consoleToken, timeoutMs = 8000, excludeBootId = '') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ver = await probeBridgeVersionInfo({ port, consoleToken, timeoutMs: 800 });
    if (ver?.ok && ver.bootId && ver.bootId !== excludeBootId && !ver.restarting) {
      return ver;
    }
    await new Promise((r) => setTimeout(r, 140));
  }
  return null;
}

test('PluginReload-1: 代码指纹、Sidecar 守护印记与宿主归属权注册表状态机', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-reload-unit-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ version: '4.1.1-beta.4' }), 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'src', 'bridge.js'), '// v1\n', 'utf8');
    const fp1 = computeBridgeCodeFingerprint(tmpDir);
    assert.match(fp1, /^[0-9a-f]{12}$/);

    fs.writeFileSync(path.join(tmpDir, 'src', 'bridge.js'), '// v2 changed\n', 'utf8');
    const fp2 = computeBridgeCodeFingerprint(tmpDir);
    assert.notEqual(fp2, fp1, '修改 src/bridge.js 后代码指纹必须立即变化');

    // Sidecar 守护印记读写与跨 PID 防误删保护
    const stateDir = path.join(tmpDir, 'state');
    writeSidecarGuardianStamp(stateDir, { pid: 1001, ppid: 500, codeRoot: tmpDir, sidecarPort: 4310 });
    const aliveSet = new Set([1001, 2001, 2002]);
    const fakeAlive = (p) => aliveSet.has(Number(p));

    const g1 = readLiveSidecarGuardian(stateDir, { isPidAliveFn: fakeAlive });
    assert.equal(g1.alive, true);
    assert.equal(g1.pid, 1001);
    assert.equal(g1.ppid, 500);

    // 其他 PID 调用 clear 不得误删当前存活的 1001 印记
    clearSidecarGuardianStamp(stateDir, 9999);
    assert.equal(readLiveSidecarGuardian(stateDir, { isPidAliveFn: fakeAlive }).alive, true);

    // 1001 死亡后自动判定为不存活
    aliveSet.delete(1001);
    assert.equal(readLiveSidecarGuardian(stateDir, { isPidAliveFn: fakeAlive }).alive, false);
    clearSidecarGuardianStamp(stateDir, 1001);

    // createBridgeRuntimeOwnerState 归属权与多窗口 MCP 客户端挂载
    const ownerState = createBridgeRuntimeOwnerState(
      {
        QQ_CAT_SIDECAR_MODE: '1',
        QQ_CAT_OWNER_KIND: 'sidecar',
        QQ_CAT_OWNER_PID: '2001',
        QQ_CAT_OWNER_PPID: '900',
      },
      { codeRoot: tmpDir, isPidAliveFn: fakeAlive },
    );
    assert.equal(ownerState.ownerKind, 'sidecar');
    assert.equal(ownerState.ownerPid, 2001);

    // 挂载 MCP 控制台客户端时保留存活的 sidecar 为主归属人
    const snap1 = ownerState.claim({ kind: 'mcp-console', pid: 2002, ppid: 900 }, fakeAlive);
    assert.equal(snap1.ownerKind, 'sidecar');
    assert.equal(snap1.ownerPid, 2001);
    assert.equal(snap1.attachedMcpClients.length, 1);
    assert.equal(snap1.attachedMcpClients[0].pid, 2002);

    // 当 sidecar 死亡后，新的 MCP 客户端认领将接管主归属权并自动清理死 PID
    aliveSet.delete(2001);
    aliveSet.delete(2002);
    aliveSet.add(3003);
    const snap2 = ownerState.claim({ kind: 'mcp-console', pid: 3003, ppid: 900 }, fakeAlive);
    assert.equal(snap2.ownerKind, 'mcp-console');
    assert.equal(snap2.ownerPid, 3003);
    assert.deepEqual(snap2.attachedMcpClients.map((c) => c.pid), [3003]);
  } finally {
    cleanRmSync(tmpDir);
  }
});

test('PluginReload-2: Sidecar 与 MCP 重载决策矩阵（覆盖 Windows TerminateProcess、同宿主重载、多开窗口与自更新防二次重启）', () => {
  const aliveSet = new Set([1100, 2200, 3300]);
  const isAlive = (p) => aliveSet.has(Number(p));
  const fp = 'abcdef123456';

  // 1. Windows TerminateProcess 强杀旧 cat_studio (PID 999 已死) -> 新 cat_studio (PID 1100) 启动必须 recycle
  const winSidecarReload = evaluateSidecarBootBridgeAction({
    diskCodeFingerprint: fp,
    bridgeVersionInfo: {
      ok: true,
      codeFingerprint: fp,
      ownerState: { ownerKind: 'sidecar', ownerPid: 999, ownerParentPid: 500 },
    },
    sidecarPid: 1100,
    sidecarParentPid: 500,
    isPidAliveFn: isAlive,
  });
  assert.equal(winSidecarReload.action, 'recycle');
  assert.equal(winSidecarReload.reason, 'adopt_into_new_sidecar');

  // 2. 同一 Antigravity 宿主窗口 (ppid=500) 重载插件，哪怕旧 cat_studio (PID 2200) 尚未完全退出也必须 recycle
  const sameHostSidecarReload = evaluateSidecarBootBridgeAction({
    diskCodeFingerprint: fp,
    bridgeVersionInfo: {
      ok: true,
      codeFingerprint: fp,
      ownerState: { ownerKind: 'sidecar', ownerPid: 2200, ownerParentPid: 500 },
    },
    sidecarPid: 1100,
    sidecarParentPid: 500,
    isPidAliveFn: isAlive,
  });
  assert.equal(sameHostSidecarReload.action, 'recycle');
  assert.equal(sameHostSidecarReload.reason, 'sidecar_reloaded_same_host');

  // 3. 多开第二个 Antigravity 窗口 (ppid=600 != 500)，窗口 1 的 cat_studio (PID 2200) 仍存活且代码一致 -> keep 零打扰
  const multiWinSidecar = evaluateSidecarBootBridgeAction({
    diskCodeFingerprint: fp,
    bridgeVersionInfo: {
      ok: true,
      codeFingerprint: fp,
      ownerState: { ownerKind: 'sidecar', ownerPid: 2200, ownerParentPid: 500 },
    },
    sidecarPid: 1100,
    sidecarParentPid: 600,
    isPidAliveFn: isAlive,
  });
  assert.equal(multiWinSidecar.action, 'keep');
  assert.equal(multiWinSidecar.reason, 'peer_window_sidecar_alive');

  // 4. 插件同时启用了 Sidecar 与 MCP：Sidecar (PID 1100) 刚完成重载拉起新 bridge (bootAt 距今 1.5s) -> MCP 直接挂载不重复重启
  const now = Date.now();
  const concurrentSidecarAndMcp = evaluateMcpBootBridgeAction({
    diskCodeFingerprint: fp,
    bridgeVersionInfo: {
      ok: true,
      bootAt: now - 1500,
      codeFingerprint: fp,
      ownerState: { ownerKind: 'sidecar', ownerPid: 1100, ownerParentPid: 500, attachedMcpClients: [] },
    },
    mcpPid: 3300,
    mcpParentPid: 500,
    liveSidecarGuardian: { alive: true, pid: 1100, ppid: 500, startedAt: now - 1800 },
    nowMs: now,
    isPidAliveFn: isAlive,
  });
  assert.equal(concurrentSidecarAndMcp.action, 'keep_and_claim');
  assert.equal(concurrentSidecarAndMcp.reason, 'freshly_spawned_by_live_sidecar');

  // 5. 禁用 Sidecar 模式（或仅点击 Refresh MCP Servers）：同窗口旧 MCP (PID 888, ppid 500) 被替换 -> 必须 recycle 重启 bridge.js
  const mcpOnlyReload = evaluateMcpBootBridgeAction({
    diskCodeFingerprint: fp,
    bridgeVersionInfo: {
      ok: true,
      bootAt: now - 60_000,
      codeFingerprint: fp,
      ownerState: {
        ownerKind: 'mcp-console',
        ownerPid: 888,
        ownerParentPid: 500,
        attachedMcpClients: [{ pid: 888, ppid: 500, attachedAt: now - 60_000 }],
      },
    },
    mcpPid: 3300,
    mcpParentPid: 500,
    isPidAliveFn: isAlive,
  });
  assert.equal(mcpOnlyReload.action, 'recycle');
  assert.equal(mcpOnlyReload.reason, 'mcp_reloaded_same_host');

  // 6. 多开第二个窗口的 MCP (PID 3300, ppid 600)，窗口 1 的 MCP (PID 2200, ppid 500) 仍存活 -> keep_and_claim
  const multiWinMcp = evaluateMcpBootBridgeAction({
    diskCodeFingerprint: fp,
    bridgeVersionInfo: {
      ok: true,
      bootAt: now - 60_000,
      codeFingerprint: fp,
      ownerState: {
        ownerKind: 'mcp-console',
        ownerPid: 2200,
        ownerParentPid: 500,
        attachedMcpClients: [{ pid: 2200, ppid: 500, attachedAt: now - 60_000 }],
      },
    },
    mcpPid: 3300,
    mcpParentPid: 600,
    isPidAliveFn: isAlive,
  });
  assert.equal(multiWinMcp.action, 'keep_and_claim');
  assert.equal(multiWinMcp.reason, 'peer_window_mcp_alive');

  // 7. 在线热更新 (self-update) 后 12s driftWatchdog 回收旧 MCP 拉起新 MCP：新 bridge 已是最新指纹且无死亡旧客户端 -> keep_and_claim
  const postSelfUpdateDrift = evaluateMcpBootBridgeAction({
    diskCodeFingerprint: fp,
    bridgeVersionInfo: {
      ok: true,
      bootAt: now - 13_000,
      codeFingerprint: fp,
      ownerState: {
        ownerKind: 'self-update',
        ownerPid: 0,
        ownerParentPid: 0,
        attachedMcpClients: [],
      },
    },
    mcpPid: 3300,
    mcpParentPid: 500,
    isPidAliveFn: isAlive,
  });
  assert.equal(postSelfUpdateDrift.action, 'keep_and_claim');
  assert.equal(postSelfUpdateDrift.reason, 'attach_to_healthy_bridge');

  // 8. 代码指纹漂移 -> 无论归属状态如何一律 recycle
  const codeDrift = evaluateMcpBootBridgeAction({
    diskCodeFingerprint: 'newfp9999999',
    bridgeVersionInfo: {
      ok: true,
      bootAt: now - 5000,
      codeFingerprint: fp,
      ownerState: { ownerKind: 'sidecar', ownerPid: 1100, ownerParentPid: 500, attachedMcpClients: [] },
    },
    mcpPid: 3300,
    mcpParentPid: 500,
    isPidAliveFn: isAlive,
  });
  assert.equal(codeDrift.action, 'recycle');
  assert.equal(codeDrift.reason, 'code_drift');

  // 9. startBridgeSidecarOwnerWatchdog 在托管 sidecar 进程死亡时立即回调触发退出
  let deadOwnerTriggered = 0;
  const stopWatchdog = startBridgeSidecarOwnerWatchdog({
    getOwnerState: () => ({ ownerKind: 'sidecar', ownerPid: 7777, restarting: false }),
    onOwnerDead: (pid) => { deadOwnerTriggered = pid; },
    intervalMs: 400,
    isPidAliveFn: () => false,
  });
  return new Promise((resolve, reject) => {
    setTimeout(() => {
      stopWatchdog();
      try {
        assert.equal(deadOwnerTriggered, 7777, '托管 Sidecar 进程死亡后看门狗必须立即触发桥接退出回调');
        resolve();
      } catch (err) {
        reject(err);
      }
    }, 520);
  });
});

test('PluginReload-3: 真实子进程 E2E —— 插件重载回收、Windows 强杀父 Sidecar 自动收敛与 POST /api/restart 独立自拉起闭环', async (t) => {
  const bridgePort = await tryGetFreeLoopbackPort();
  if (!bridgePort) {
    t.skip('当前沙盒禁止绑定本地回环端口 (EPERM)');
    return;
  }

  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-reload-e2e-'));
  const consoleToken = 'reload-e2e-token-1234567890abcdef';
  const spawnedChildren = new Set();

  const killTrackedPid = async (pid) => {
    if (!pid || !isPidAlive(pid)) return;
    try { process.kill(pid, 'SIGTERM'); } catch {}
    for (let i = 0; i < 20; i += 1) {
      if (!isPidAlive(pid)) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    try { process.kill(pid, 'SIGKILL'); } catch {}
  };

  try {
    fs.writeFileSync(
      path.join(tmpDataDir, 'config.json'),
      JSON.stringify({
        consolePort: bridgePort,
        consoleToken,
        ownerQQ: '',
        allow: { groups: [], private: [], allowAllWhenEmpty: false },
        agy: { backendMode: 'client-ls', contextGuard: { enabled: false } },
        onebot: { preset: 'napcat-reverse', mode: 'ws-reverse', reversePath: '/onebot/v11/ws' },
      }, null, 2),
      'utf8',
    );

    // ── 阶段 A: 模拟 Windows TerminateProcess (SIGKILL) 强杀父 Sidecar，验证 bridge.js 自动检测父死并优雅释放锁与端口 ──
    const fakeSidecar = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000);'], {
      stdio: 'ignore',
    });
    spawnedChildren.add(fakeSidecar.pid);

    const bridgeA = spawn(process.execPath, [path.join(REPO_ROOT, 'src', 'bridge.js')], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        QQ_CAT_DATA_DIR: tmpDataDir,
        QQ_CAT_SIDECAR_MODE: '1',
        QQ_CAT_OWNER_KIND: 'sidecar',
        QQ_CAT_OWNER_PID: String(fakeSidecar.pid),
        QQ_CAT_OWNER_PPID: String(process.pid),
      },
      stdio: 'ignore',
    });
    spawnedChildren.add(bridgeA.pid);

    const verA = await waitForBridgeReady(bridgePort, consoleToken, 9000);
    assert.ok(verA?.ok, '阶段 A: bridge.js 必须正常启动');
    assert.equal(verA.pid, bridgeA.pid);
    assert.equal(verA.ownerState?.ownerKind, 'sidecar');
    assert.equal(verA.ownerState?.ownerPid, fakeSidecar.pid);

    // 用 SIGKILL 模拟 Windows TerminateProcess（父进程无机会发 SIGTERM 给子进程）
    try { process.kill(fakeSidecar.pid, 'SIGKILL'); } catch {}
    let bridgeExitedAfterSidecarKill = false;
    for (let i = 0; i < 35; i += 1) {
      await new Promise((r) => setTimeout(r, 150));
      if (!isPidAlive(bridgeA.pid) && !(await isLocalTcpPortOpen(bridgePort))) {
        bridgeExitedAfterSidecarKill = true;
        break;
      }
    }
    assert.equal(bridgeExitedAfterSidecarKill, true, '父 Sidecar 被强杀后，bridge.js 必须在数秒内自动退出并释放端口');

    // ── 阶段 B: 模拟 MCP-only 模式启动 -> 登记归属权 -> 重载回收 -> 手动 POST /api/restart 自拉起换新进程 ──
    const bridgeB = spawn(process.execPath, [path.join(REPO_ROOT, 'src', 'bridge.js')], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        QQ_CAT_DATA_DIR: tmpDataDir,
      },
      stdio: 'ignore',
    });
    spawnedChildren.add(bridgeB.pid);

    const verB = await waitForBridgeReady(bridgePort, consoleToken, 9000);
    assert.ok(verB?.ok, '阶段 B: bridge.js 必须正常启动');

    // 登记一个模拟的 MCP 客户端（使用当前测试进程 PID 以保持存活），验证 claim-owner 与 POST /api/restart 自拉起保留挂载
    const claimRes = await claimBridgeOwner({
      port: bridgePort,
      consoleToken,
      kind: 'mcp-console',
      pid: process.pid,
      ppid: process.ppid,
      codeRoot: REPO_ROOT,
    });
    assert.equal(claimRes?.ok, true);
    assert.ok(claimRes.ownerState.attachedMcpClients.some((c) => c.pid === process.pid));

    // 触发运维页 `#restartBtn` 相同接口 `POST /api/restart`（不带 ?recycle=1），验证非 Sidecar 模式下真实自拉起新 PID！
    const restartHttp = await fetch(`http://127.0.0.1:${bridgePort}/api/restart`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-console-token': consoleToken,
      },
      body: '{}',
    });
    assert.equal(restartHttp.status, 200);
    const restartJson = await restartHttp.json();
    assert.equal(restartJson.ok, true);
    assert.equal(restartJson.restarting, true);
    assert.equal(restartJson.selfRespawn, true, '无 Sidecar 守护时 POST /api/restart 必须启用自拉起 (selfRespawn=true)');
    assert.equal(restartJson.previousBootId, verB.bootId);

    const verC = await waitForBridgeReady(bridgePort, consoleToken, 10_000, verB.bootId);
    assert.ok(verC?.ok, 'POST /api/restart 后自拉起的新 bridge.js 必须重新上线');
    spawnedChildren.add(verC.pid);
    assert.notEqual(verC.bootId, verB.bootId, '重启后 bootId 必须轮换');
    assert.notEqual(verC.pid, verB.pid, '重启后进程 PID 必须轮换为全新进程');
    assert.ok(
      verC.ownerState?.attachedMcpClients?.some((c) => c.pid === process.pid),
      '自拉起后的新 bridge.js 必须继承存活的 attachedMcpClients，确保后续重载插件仍能识别并重启',
    );

    // 最后通过 recycleRunningBridge (noSelfSpawn=1) 干净回收自拉起进程
    const recycled = await recycleRunningBridge({
      port: bridgePort,
      dataDir: tmpDataDir,
      consoleToken,
    });
    assert.equal(recycled.ok, true);
    assert.equal(await isLocalTcpPortOpen(bridgePort), false);
  } finally {
    try {
      const lockPid = Number(fs.readFileSync(path.join(tmpDataDir, 'state', 'bridge.lock'), 'utf8').trim());
      if (lockPid > 1) spawnedChildren.add(lockPid);
    } catch {}
    for (const pid of spawnedChildren) {
      await killTrackedPid(pid);
    }
    cleanRmSync(tmpDataDir);
  }
});
