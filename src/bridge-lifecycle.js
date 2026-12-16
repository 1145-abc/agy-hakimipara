/**
 * 桥接主进程 (src/bridge.js) 生命周期、宿主归属权追踪与插件重载协调器 (src/bridge-lifecycle.js)
 *
 * 解决痛点：
 * 1. Windows 客户端重载/禁用插件时通过 TerminateProcess 强杀 sidecar (cat_studio/main.mjs)，
 *    无法触发 SIGTERM cleanup，导致旧 bridge.js 残留占用端口与 bridge.lock；
 * 2. 新版 cat_studio 或 mcp-console-app 启动时若仅检测 3120 端口可连通便直接复用，
 *    会导致重载插件后后台 bridge.js 永不重启、新代码或新状态不生效；
 * 3. 控制台顶栏与运维页手动点击「重启桥接」在非 Sidecar / MCP-only 模式下缺乏自拉起闭环；
 * 4. 冷启动双入口并发、多开 Antigravity 窗口、以及在线热更新后 12 秒 driftWatchdog 回收时避免二次重复重启。
 */

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const PROCESS_BOOT_ID = `${process.pid}-${Date.now().toString(36)}`;
export const PROCESS_BOOT_AT = Date.now();
export const SIDECAR_GUARDIAN_FILE = 'sidecar-guardian.json';

const VALID_OWNER_KINDS = new Set([
  'sidecar',
  'mcp-console',
  'self-restart',
  'self-update',
  'supervise',
  'standalone',
]);

/**
 * 跨平台检测目标 PID 是否存活（EPERM 表示进程存在但属其他权限上下文，视为存活）。
 */
export function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 1) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * 探测本地回环 TCP 端口是否已处于监听状态。
 */
export function isLocalTcpPortOpen(port, host = '127.0.0.1', timeoutMs = 350) {
  const targetPort = Number(port);
  if (!Number.isInteger(targetPort) || targetPort <= 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port: targetPort });
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.on('connect', () => finish(true));
    sock.on('timeout', () => finish(false));
    sock.on('error', () => finish(false));
  });
}

/**
 * 计算当前代码目录的核心后端代码指纹（12 位 hex），用于跨进程精准识别代码变更。
 */
export function computeBridgeCodeFingerprint(codeRoot) {
  if (!codeRoot) return '';
  try {
    const hash = crypto.createHash('sha256');
    const trackedRelPaths = [
      ['package.json'],
      ['.install-meta.json'],
      ['src', 'bridge.js'],
      ['src', 'bridge-lifecycle.js'],
      ['src', 'mcp-console-app.js'],
      ['src', 'mcp-onebot-safe.js'],
      ['src', 'routes', 'console-admin.js'],
      ['src', 'routes', 'usage-and-system.js'],
      ['sidecars', 'cat_studio', 'main.mjs'],
    ];
    let hitCount = 0;
    for (const segs of trackedRelPaths) {
      const fp = path.join(codeRoot, ...segs);
      try {
        if (fs.existsSync(fp)) {
          hash.update(segs.join('/'));
          hash.update('\0');
          hash.update(fs.readFileSync(fp));
          hash.update('\0');
          hitCount += 1;
        }
      } catch {}
    }
    if (!hitCount) return '';
    return hash.digest('hex').slice(0, 12);
  } catch {
    return '';
  }
}

/**
 * 记录常驻 Sidecar 守护壳 (cat_studio/main.mjs) 存活印记，供桥接自重启与 MCP 控制台协同避让。
 */
export function writeSidecarGuardianStamp(stateDir, {
  pid = process.pid,
  ppid = process.ppid,
  codeRoot = '',
  sidecarPort = 0,
  startedAt = Date.now(),
} = {}) {
  if (!stateDir) return false;
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    const stampPath = path.join(stateDir, SIDECAR_GUARDIAN_FILE);
    const tmpPath = `${stampPath}.${process.pid}.tmp`;
    const payload = {
      pid: Number(pid) || process.pid,
      ppid: Number(ppid) || 0,
      startedAt: Number(startedAt) || Date.now(),
      codeRoot: String(codeRoot || ''),
      sidecarPort: Number(sidecarPort) || 0,
    };
    fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    try {
      fs.renameSync(tmpPath, stampPath);
    } catch {
      fs.writeFileSync(stampPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      try { fs.rmSync(tmpPath, { force: true }); } catch {}
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 读取当前存活的 Sidecar 守护壳信息；若印记不存在或记录的 PID 已退出则返回 `{ alive: false }`。
 */
export function readLiveSidecarGuardian(stateDir, { isPidAliveFn = isPidAlive } = {}) {
  if (!stateDir) return { alive: false, pid: 0, ppid: 0, startedAt: 0, codeRoot: '', sidecarPort: 0 };
  try {
    const stampPath = path.join(stateDir, SIDECAR_GUARDIAN_FILE);
    if (!fs.existsSync(stampPath)) {
      return { alive: false, pid: 0, ppid: 0, startedAt: 0, codeRoot: '', sidecarPort: 0 };
    }
    const parsed = JSON.parse(fs.readFileSync(stampPath, 'utf8'));
    const pid = Number(parsed?.pid) || 0;
    if (pid <= 1 || !isPidAliveFn(pid)) {
      return { alive: false, pid: 0, ppid: 0, startedAt: 0, codeRoot: '', sidecarPort: 0 };
    }
    return {
      alive: true,
      pid,
      ppid: Number(parsed?.ppid) || 0,
      startedAt: Number(parsed?.startedAt) || 0,
      codeRoot: String(parsed?.codeRoot || ''),
      sidecarPort: Number(parsed?.sidecarPort) || 0,
    };
  } catch {
    return { alive: false, pid: 0, ppid: 0, startedAt: 0, codeRoot: '', sidecarPort: 0 };
  }
}

/**
 * Sidecar 正常退出时清理自身写入的守护印记（仅当印记 PID 与自身一致时才移除，防误删新实例印记）。
 */
export function clearSidecarGuardianStamp(stateDir, expectedPid = process.pid) {
  if (!stateDir) return;
  try {
    const stampPath = path.join(stateDir, SIDECAR_GUARDIAN_FILE);
    if (!fs.existsSync(stampPath)) return;
    if (expectedPid) {
      const parsed = JSON.parse(fs.readFileSync(stampPath, 'utf8'));
      if (Number(parsed?.pid) !== Number(expectedPid)) return;
    }
    fs.rmSync(stampPath, { force: true });
  } catch {}
}

function normalizeOwnerKind(rawKind, env = {}) {
  const k = String(rawKind || '').trim().toLowerCase();
  if (VALID_OWNER_KINDS.has(k)) return k;
  if (env?.QQ_CAT_SUPERVISED === '1') return 'supervise';
  if (env?.QQ_CAT_SIDECAR_MODE) return 'sidecar';
  return 'standalone';
}

/**
 * 在 bridge.js 内存维护当前桥接进程的宿主归属权与已挂载 MCP 控制台客户端列表。
 */
export function createBridgeRuntimeOwnerState(env = process.env, {
  codeRoot = '',
  bootId = PROCESS_BOOT_ID,
  bootAt = PROCESS_BOOT_AT,
  isPidAliveFn = isPidAlive,
} = {}) {
  let ownerKind = normalizeOwnerKind(env?.QQ_CAT_OWNER_KIND, env);
  let ownerPid = Math.max(0, Number(env?.QQ_CAT_OWNER_PID) || 0);
  let ownerParentPid = Math.max(0, Number(env?.QQ_CAT_OWNER_PPID) || 0);
  let restarting = false;
  const attachedMcpClients = [];

  const upsertMcpClient = (pidRaw, ppidRaw, attachedAtRaw = Date.now()) => {
    const pid = Number(pidRaw);
    const ppid = Math.max(0, Number(ppidRaw) || 0);
    if (!Number.isInteger(pid) || pid <= 1 || !isPidAliveFn(pid)) return;
    for (let i = attachedMcpClients.length - 1; i >= 0; i -= 1) {
      const cur = attachedMcpClients[i];
      if (cur.pid === pid || !isPidAliveFn(cur.pid) || (ppid > 1 && cur.ppid === ppid && !isPidAliveFn(cur.pid))) {
        attachedMcpClients.splice(i, 1);
      }
    }
    attachedMcpClients.push({
      pid,
      ppid,
      attachedAt: Number(attachedAtRaw) || Date.now(),
    });
    while (attachedMcpClients.length > 16) {
      attachedMcpClients.shift();
    }
  };

  if (env?.QQ_CAT_ATTACHED_MCP_JSON) {
    try {
      const list = JSON.parse(String(env.QQ_CAT_ATTACHED_MCP_JSON));
      if (Array.isArray(list)) {
        for (const item of list) {
          upsertMcpClient(item?.pid, item?.ppid, item?.attachedAt);
        }
      }
    } catch {}
  }
  if (env?.QQ_CAT_MCP_CONSOLE_PID) {
    upsertMcpClient(env.QQ_CAT_MCP_CONSOLE_PID, env.QQ_CAT_MCP_CONSOLE_PPID, bootAt);
  }
  if (ownerKind === 'mcp-console' && ownerPid > 1) {
    upsertMcpClient(ownerPid, ownerParentPid, bootAt);
  }

  const pruneDeadMcpClients = (aliveFn = isPidAliveFn) => {
    for (let i = attachedMcpClients.length - 1; i >= 0; i -= 1) {
      if (!aliveFn(attachedMcpClients[i].pid)) {
        attachedMcpClients.splice(i, 1);
      }
    }
  };

  return {
    bootId,
    bootAt,
    codeRoot: String(codeRoot || ''),
    get restarting() { return restarting; },
    set restarting(val) { restarting = Boolean(val); },
    get ownerKind() { return ownerKind; },
    get ownerPid() { return ownerPid; },
    get ownerParentPid() { return ownerParentPid; },
    pruneDeadMcpClients,
    claim({ kind = '', pid = 0, ppid = 0 } = {}, aliveFn = isPidAliveFn) {
      pruneDeadMcpClients(aliveFn);
      const normKind = String(kind || '').trim().toLowerCase();
      const numPid = Number(pid) || 0;
      const numPpid = Math.max(0, Number(ppid) || 0);
      if (normKind === 'sidecar' && numPid > 1) {
        ownerKind = 'sidecar';
        ownerPid = numPid;
        ownerParentPid = numPpid;
      } else if (normKind === 'mcp-console' && numPid > 1) {
        upsertMcpClient(numPid, numPpid, Date.now());
        const hasLiveSidecarOwner = ownerKind === 'sidecar' && ownerPid > 1 && aliveFn(ownerPid);
        if (!hasLiveSidecarOwner) {
          ownerKind = 'mcp-console';
          ownerPid = numPid;
          ownerParentPid = numPpid;
        }
      }
      return this.snapshot(aliveFn);
    },
    serializeLiveMcpClients(aliveFn = isPidAliveFn) {
      pruneDeadMcpClients(aliveFn);
      return JSON.stringify(attachedMcpClients);
    },
    snapshot(aliveFn = isPidAliveFn) {
      pruneDeadMcpClients(aliveFn);
      return {
        ownerKind,
        ownerPid,
        ownerParentPid,
        attachedMcpClients: attachedMcpClients.map((c) => ({ ...c })),
      };
    },
  };
}

/**
 * 决策新启动的 cat_studio Sidecar 在发现桥接端口已打开时是否应当热重启旧 bridge.js。
 */
export function evaluateSidecarBootBridgeAction({
  diskCodeFingerprint = '',
  bridgeVersionInfo = null,
  sidecarPid = process.pid,
  sidecarParentPid = process.ppid,
  isPidAliveFn = isPidAlive,
} = {}) {
  if (!bridgeVersionInfo || typeof bridgeVersionInfo !== 'object' || bridgeVersionInfo.ok !== true) {
    return { action: 'recycle', reason: 'unresponsive_or_legacy_bridge' };
  }
  if (bridgeVersionInfo.restarting === true) {
    return { action: 'wait_restarting', reason: 'already_restarting' };
  }
  const bridgeFp = String(bridgeVersionInfo.codeFingerprint || '').trim();
  if (!bridgeFp || (diskCodeFingerprint && bridgeFp !== String(diskCodeFingerprint).trim())) {
    return { action: 'recycle', reason: 'code_drift' };
  }
  const owner = bridgeVersionInfo.ownerState && typeof bridgeVersionInfo.ownerState === 'object'
    ? bridgeVersionInfo.ownerState
    : {};
  const ownerKind = String(owner.ownerKind || '').trim();
  const ownerPid = Number(owner.ownerPid) || 0;
  const ownerParentPid = Number(owner.ownerParentPid) || 0;
  const curPid = Number(sidecarPid) || 0;
  const curPpid = Number(sidecarParentPid) || 0;

  if (ownerKind === 'sidecar' && ownerPid > 1 && ownerPid === curPid) {
    return { action: 'keep', reason: 'already_owned_by_self' };
  }
  if (ownerKind === 'sidecar' && ownerPid > 1 && isPidAliveFn(ownerPid)) {
    // 同一宿主窗口重载 Sidecar 时（旧 Sidecar 尚未彻底退出但 ppid 相同），立即触发重启接管；
    // 不同宿主窗口（如多开第二个 Antigravity 窗口）且首个窗口 Sidecar 仍健康存活时，复用同一后台桥接避免互踢。
    if (curPpid > 1 && ownerParentPid > 1 && ownerParentPid === curPpid) {
      return { action: 'recycle', reason: 'sidecar_reloaded_same_host' };
    }
    return { action: 'keep', reason: 'peer_window_sidecar_alive' };
  }
  return { action: 'recycle', reason: 'adopt_into_new_sidecar' };
}

/**
 * 决策长驻 MCP 控制台服务 (src/mcp-console-app.js, isMain=true) 启动时是否应当重启存量 bridge.js。
 */
export function evaluateMcpBootBridgeAction({
  diskCodeFingerprint = '',
  bridgeVersionInfo = null,
  mcpPid = process.pid,
  mcpParentPid = process.ppid,
  liveSidecarGuardian = null,
  nowMs = Date.now(),
  isPidAliveFn = isPidAlive,
} = {}) {
  if (!bridgeVersionInfo || typeof bridgeVersionInfo !== 'object' || bridgeVersionInfo.ok !== true) {
    return { action: 'recycle', reason: 'unresponsive_or_legacy_bridge' };
  }
  if (bridgeVersionInfo.restarting === true) {
    return { action: 'wait_restarting', reason: 'already_restarting' };
  }
  const bridgeFp = String(bridgeVersionInfo.codeFingerprint || '').trim();
  if (!bridgeFp || (diskCodeFingerprint && bridgeFp !== String(diskCodeFingerprint).trim())) {
    return { action: 'recycle', reason: 'code_drift' };
  }

  const owner = bridgeVersionInfo.ownerState && typeof bridgeVersionInfo.ownerState === 'object'
    ? bridgeVersionInfo.ownerState
    : {};
  const ownerKind = String(owner.ownerKind || '').trim();
  const ownerPid = Number(owner.ownerPid) || 0;
  const rawClients = Array.isArray(owner.attachedMcpClients) ? owner.attachedMcpClients : [];
  const curPid = Number(mcpPid) || 0;
  const curPpid = Number(mcpParentPid) || 0;

  // 若当前插件同时启用了 Sidecar，且该存活 Sidecar 刚刚在本次重载窗口期内拉起了全新的 bridge.js，则直接挂载复用，避免双入口并发二次重启
  if (
    liveSidecarGuardian?.alive
    && ownerKind === 'sidecar'
    && ownerPid === Number(liveSidecarGuardian.pid)
    && rawClients.length === 0
    && (Number(nowMs) - Number(bridgeVersionInfo.bootAt || 0)) < 12_000
  ) {
    return { action: 'keep_and_claim', reason: 'freshly_spawned_by_live_sidecar' };
  }

  const otherClients = rawClients.filter((c) => Number(c?.pid) > 1 && Number(c?.pid) !== curPid);
  if (otherClients.length > 0) {
    // 1) 同一宿主进程 (ppid 相同) 重新拉起了新的 agy-hakimipara_console MCP 服务 -> 明确的插件重载或 RefreshMcpServers
    if (curPpid > 1 && otherClients.some((c) => Number(c?.ppid) === curPpid)) {
      return { action: 'recycle', reason: 'mcp_reloaded_same_host' };
    }
    // 2) 之前挂载过的所有 MCP 控制台进程均已退出 -> 插件被禁用后重开或客户端重启后孤儿 bridge 残留
    const anyPriorAlive = otherClients.some((c) => isPidAliveFn(Number(c.pid)));
    if (!anyPriorAlive) {
      return { action: 'recycle', reason: 'all_prior_mcp_clients_dead' };
    }
    // 3) 存在其他窗口仍在活跃运行的 MCP 控制台实例 -> 多窗口共存，仅追加挂载当前窗口客户端
    return { action: 'keep_and_claim', reason: 'peer_window_mcp_alive' };
  }

  if ((ownerKind === 'mcp-console' || ownerKind === 'sidecar') && ownerPid > 1 && ownerPid !== curPid && !isPidAliveFn(ownerPid)) {
    return { action: 'recycle', reason: 'owner_dead' };
  }

  return { action: 'keep_and_claim', reason: 'attach_to_healthy_bridge' };
}

/**
 * 读取运行中桥接的 `/api/system/version` 元数据（含 bootId、codeFingerprint 与 ownerState）。
 */
export async function probeBridgeVersionInfo({
  port,
  consoleToken = '',
  timeoutMs = 1500,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (typeof fetchImpl !== 'function' || !port) return null;
  const headers = {};
  if (consoleToken) headers['x-console-token'] = consoleToken;
  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}/api/system/version`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false, status: res.status };
    const json = await res.json();
    return json && typeof json === 'object' ? json : null;
  } catch {
    return null;
  }
}

/**
 * 向运行中桥接登记当前宿主进程（Sidecar 或 MCP 控制台）的归属权/挂载关系。
 */
export async function claimBridgeOwner({
  port,
  consoleToken = '',
  kind = 'mcp-console',
  pid = process.pid,
  ppid = process.ppid,
  codeRoot = '',
  timeoutMs = 1500,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (typeof fetchImpl !== 'function' || !port || !consoleToken) return null;
  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}/api/system/claim-owner`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-console-token': consoleToken,
      },
      body: JSON.stringify({ kind, pid, ppid, codeRoot }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * 校验 `state/bridge.lock` 中的 PID 是否属于真实的 `bridge.js` 进程（防止误杀操作系统复用的无关 PID）。
 */
export function isVerifiedBridgeLockPid(dataDir, { isPidAliveFn = isPidAlive } = {}) {
  if (!dataDir) return { verified: false, pid: 0 };
  try {
    const lockFile = path.join(dataDir, 'state', 'bridge.lock');
    if (!fs.existsSync(lockFile)) return { verified: false, pid: 0 };
    const lockPid = Number(fs.readFileSync(lockFile, 'utf8').trim());
    if (!Number.isInteger(lockPid) || lockPid <= 1 || lockPid === process.pid || !isPidAliveFn(lockPid)) {
      return { verified: false, pid: 0 };
    }
    let cmdLine = '';
    if (process.platform === 'win32') {
      try {
        cmdLine = execFileSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-WindowStyle',
            'Hidden',
            '-Command',
            `(Get-CimInstance Win32_Process -Filter "ProcessId = ${lockPid}" -ErrorAction SilentlyContinue).CommandLine`,
          ],
          { encoding: 'utf8', windowsHide: true, timeout: 2500 },
        ).trim();
      } catch {}
    } else {
      try {
        cmdLine = execFileSync('ps', ['-p', String(lockPid), '-o', 'command='], {
          encoding: 'utf8',
          timeout: 2000,
        }).trim();
      } catch {}
    }
    if (cmdLine && /(?:^|[\\/\s"'])bridge\.js\b/i.test(cmdLine)) {
      return { verified: true, pid: lockPid, cmdLine };
    }
    return { verified: false, pid: lockPid };
  } catch {
    return { verified: false, pid: 0 };
  }
}

/**
 * 平滑终止当前运行中的旧 `bridge.js` 实例并等待端口释放（优先走鉴权 HTTP 优雅退出，超时回退经校验的 lock PID 信号终止）。
 */
export async function recycleRunningBridge({
  port,
  dataDir = '',
  consoleToken = '',
  timeoutMs = 4000,
  fetchImpl = globalThis.fetch,
  isPortOpenFn = isLocalTcpPortOpen,
  isPidAliveFn = isPidAlive,
  log = null,
} = {}) {
  const deadline = Date.now() + Math.max(800, Number(timeoutMs) || 4000);
  const lockBefore = isVerifiedBridgeLockPid(dataDir, { isPidAliveFn });
  let httpAccepted = false;

  if (consoleToken && typeof fetchImpl === 'function' && port) {
    try {
      const res = await fetchImpl(`http://127.0.0.1:${port}/api/restart?recycle=1&noSelfSpawn=1`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-console-token': consoleToken,
        },
        body: '{}',
        signal: AbortSignal.timeout(1500),
      });
      httpAccepted = res.ok;
    } catch {}
  }

  const httpWaitUntil = Math.min(deadline, Date.now() + (httpAccepted ? 2400 : 450));
  while (Date.now() < httpWaitUntil) {
    const portBusy = port ? await isPortOpenFn(port) : false;
    const pidBusy = lockBefore.verified ? isPidAliveFn(lockBefore.pid) : false;
    if (!portBusy && !pidBusy) {
      return { ok: true, method: 'http' };
    }
    await new Promise((r) => setTimeout(r, 120));
  }

  const lockNow = lockBefore.verified ? lockBefore : isVerifiedBridgeLockPid(dataDir, { isPidAliveFn });
  if (lockNow.verified && isPidAliveFn(lockNow.pid)) {
    log?.(`[bridge-lifecycle] HTTP 优雅退出超时，正在向旧 bridge.js (PID ${lockNow.pid}) 发送终止信号…`);
    try {
      process.kill(lockNow.pid, 'SIGTERM');
    } catch {}
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 120));
      const portBusy = port ? await isPortOpenFn(port) : false;
      const pidBusy = isPidAliveFn(lockNow.pid);
      if (!portBusy && !pidBusy) {
        return { ok: true, method: 'signal', pid: lockNow.pid };
      }
    }
  }

  const stillOpen = port ? await isPortOpenFn(port) : false;
  return { ok: !stillOpen, method: httpAccepted ? 'http_timeout' : 'unverified_occupant' };
}

/**
 * 在无外部常驻守护壳（非 Sidecar / 非 supervise）场景下，以独立后台进程延迟拉起新 `bridge.js`，供自重启与热更新平滑交接端口。
 */
export function spawnReplacementBridgeDetached({
  nextBridgePath,
  dataDir,
  nodeRuntime,
  spawnFn = spawn,
  extraEnv = {},
  delayMs = 380,
} = {}) {
  const waitMs = Math.max(80, Number(delayMs) || 380);
  const bootExpr = `setTimeout(() => { import(${JSON.stringify(pathToFileURL(nextBridgePath).href)}).catch((e) => { console.error('[bridge-respawn]', e); process.exit(1); }); }, ${waitMs});`;
  const env = {
    ...process.env,
    ...(nodeRuntime?.env || {}),
    QQ_CAT_DATA_DIR: dataDir,
    ...extraEnv,
  };
  delete env.QQ_CAT_SIDECAR_MODE;
  delete env.ANTIGRAVITY_SIDECAR_WEB_PORT;
  delete env.ANTIGRAVITY_SIDECAR_PORT;
  const child = spawnFn(nodeRuntime.command, ['-e', bootExpr], {
    cwd: dataDir,
    env,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref?.();
  return child;
}

/**
 * 在 Sidecar 托管模式下于 `bridge.js` 内部轮询父守护进程 `ownerPid` 存活状态：
 * 解决 Windows `TerminateProcess` 强杀 `cat_studio` 时不触发 `SIGTERM` 导致旧 `bridge.js` 永久残留的问题。
 */
export function startBridgeSidecarOwnerWatchdog({
  getOwnerState,
  onOwnerDead,
  intervalMs = 2500,
  isPidAliveFn = isPidAlive,
  log = null,
} = {}) {
  if (typeof getOwnerState !== 'function' || typeof onOwnerDead !== 'function') {
    return () => {};
  }
  let stopped = false;
  const timer = setInterval(() => {
    if (stopped) return;
    const st = getOwnerState();
    if (!st || st.restarting) return;
    if (st.ownerKind !== 'sidecar') return;
    const ownerPid = Number(st.ownerPid) || 0;
    if (ownerPid <= 1) return;
    if (!isPidAliveFn(ownerPid)) {
      stopped = true;
      clearInterval(timer);
      log?.(`[bridge-lifecycle] 检测到托管 Sidecar 进程 (PID ${ownerPid}) 已退出，正在同步优雅关闭桥接子进程…`);
      onOwnerDead(ownerPid);
    }
  }, Math.max(400, Number(intervalMs) || 2500));
  timer.unref?.();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
