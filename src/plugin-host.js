/**
 * 无密钥独立子进程插件沙箱宿主 (src/plugin-host.js)
 *
 * 设计目标（对标 `qq-bot-hakimi` `plugin_host.py`）：
 * 1. 环境变量净室隔离 (`stripSensitiveEnv`)：剥离所有包含 TOKEN / SECRET / KEY / PASSWORD / COOKIE /
 *    SESSDATA / BILI_JCT / CSRF / CREDENTIAL 等敏感凭据的环境变量，防止第三方社区扩展脚本窃取密钥；
 * 2. 独立进程故障与超时熔断：在受限子进程内动态加载 `.mjs` / `.js` 扩展，单次命令/钩子/动作超时自动强杀并拉起新沙箱，
 *    绝不拖垮或阻塞 `bridge.js` 主事件循环；
 * 3. 全量协议兼容：同时兼容数组式 `commands: [{ trigger, handler }]` 与映射式 `commands: { '/cmd': fn }`、
 *    可视化配置项 (`settings` / `defaultConfig`)、调试动作 (`actions`)、`onConfigChange` 与停用预跳过；
 * 4. 空闲零句柄阻塞：无活动扩展文件时不常驻子进程；空闲期自动 `unref` 子进程与 stdio 管道，不阻塞宿主优雅退出。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SENSITIVE_ENV_KEY_RE = /(?:TOKEN|SECRET|PASSWORD|PASSWD|API[_-]?KEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|CREDENTIAL|COOKIE|SESSDATA|BILI_JCT|CSRF|AUTH|BEARER|SESSION_KEY)/i;

const SAFE_ENV_ALLOWLIST = new Set([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'TEMP',
  'TMP',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'NODE_ENV',
  'ELECTRON_RUN_AS_NODE',
]);

/**
 * 构建剥离全部密钥与宿主敏感路径后的最小化净室环境变量。
 */
export function stripSensitiveEnv(rawEnv = process.env, { sandboxHomeDir = '' } = {}) {
  const clean = Object.create(null);
  const src = rawEnv && typeof rawEnv === 'object' ? rawEnv : {};
  for (const [k, v] of Object.entries(src)) {
    if (typeof v !== 'string') continue;
    if (SENSITIVE_ENV_KEY_RE.test(k)) continue;
    if (SAFE_ENV_ALLOWLIST.has(k) || SAFE_ENV_ALLOWLIST.has(k.toUpperCase())) {
      clean[k] = v;
    }
  }
  clean.QQ_CAT_PLUGIN_SANDBOX = '1';
  if (sandboxHomeDir) {
    const abs = path.resolve(String(sandboxHomeDir));
    try { fs.mkdirSync(abs, { recursive: true }); } catch {}
    clean.HOME = abs;
    clean.USERPROFILE = abs;
  }
  return clean;
}

export const OFFICIAL_HOST_DOWNLOAD_ASSETS = Object.freeze({
  'fluidsynth-win64-v2.6.3': Object.freeze({
    id: 'fluidsynth-win64-v2.6.3',
    label: 'FluidSynth Win64 v2.6.3',
    url: 'https://github.com/FluidSynth/fluidsynth/releases/download/v2.6.3/fluidsynth-v2.6.3-win10-x64-cpp11.zip',
    minBytes: 10_000,
    maxBytes: 100 * 1024 * 1024,
    magic: 'zip',
  }),
  'musescore-general-sf3': Object.freeze({
    id: 'musescore-general-sf3',
    label: 'MuseScore_General.sf3',
    url: 'https://ftp.osuosl.org/pub/musescore/soundfont/MuseScore_General/MuseScore_General.sf3',
    minBytes: 1024 * 1024,
    maxBytes: 250 * 1024 * 1024,
    magic: 'sfbk',
  }),
  'musescore-general-sf2': Object.freeze({
    id: 'musescore-general-sf2',
    label: 'MuseScore_General.sf2',
    url: 'https://ftp.osuosl.org/pub/musescore/soundfont/MuseScore_General/MuseScore_General.sf2',
    minBytes: 1024 * 1024,
    maxBytes: 350 * 1024 * 1024,
    magic: 'sfbk',
  }),
});

function redactUrlCredentials(text) {
  return String(text || '').replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi, '$1***@');
}

function extractErrorCauseCode(err) {
  const c = err?.cause;
  return String(err?.code || c?.code || c?.errno || err?.name || '').trim();
}

export async function downloadOfficialAssetOnHost({
  assetId,
  stagingDir,
  fetchImpl = globalThis.fetch,
  connectTimeoutMs = 20_000,
  chunkIdleTimeoutMs = 30_000,
  maxRedirects = 5,
  signal = null,
} = {}) {
  const spec = OFFICIAL_HOST_DOWNLOAD_ASSETS[String(assetId || '').trim()];
  if (!spec) {
    throw new Error(`未知受控官方资源 ID: ${String(assetId || '')}`);
  }
  if (typeof fetchImpl !== 'function') {
    throw new Error(`宿主下载不可用 (${spec.label}): fetch 未就绪`);
  }
  fs.mkdirSync(stagingDir, { recursive: true });
  const tempFilePath = path.join(
    stagingDir,
    `${spec.id}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.part`,
  );

  let currentUrl = spec.url;
  let stage = 'connect';
  let receivedBytes = 0;
  let resp = null;

  const failWithMeta = (err, overrideMsg = '') => {
    try { if (fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath); } catch {}
    const code = extractErrorCauseCode(err);
    const causeMsg = redactUrlCredentials(err?.cause?.message || '');
    const rawMsg = redactUrlCredentials(overrideMsg || err?.message || String(err));
    const detail = [
      `stage=${stage}`,
      code ? `cause=${code}` : '',
      causeMsg && !rawMsg.includes(causeMsg) ? `detail=${causeMsg}` : '',
      `received=${receivedBytes}B`,
    ].filter(Boolean).join(', ');
    const outErr = new Error(`宿主代下载 ${spec.label} 失败: ${rawMsg} (${detail})`);
    outErr.assetId = spec.id;
    outErr.stage = stage;
    outErr.causeCode = code;
    outErr.receivedBytes = receivedBytes;
    throw outErr;
  };

  try {
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      if (signal?.aborted) {
        stage = 'aborted';
        throw new Error('下载已被取消或沙箱已重置');
      }
      const parsed = new URL(currentUrl);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new Error(`重定向协议不受支持 (${parsed.protocol})`);
      }
      const ac = new AbortController();
      const onOuterAbort = () => ac.abort(signal?.reason || new Error('aborted'));
      signal?.addEventListener?.('abort', onOuterAbort, { once: true });
      const connTimer = setTimeout(() => ac.abort(Object.assign(new Error(`连接超时 (${connectTimeoutMs}ms)`), { code: 'ETIMEDOUT' })), connectTimeoutMs);
      connTimer.unref?.();
      try {
        resp = await fetchImpl(currentUrl, { redirect: 'manual', signal: ac.signal });
      } finally {
        clearTimeout(connTimer);
        signal?.removeEventListener?.('abort', onOuterAbort);
      }

      if (resp && resp.status >= 300 && resp.status < 400) {
        stage = 'redirect';
        const loc = resp.headers?.get?.('location') || '';
        try { await resp.body?.cancel?.(); } catch {}
        if (!loc) throw new Error(`HTTP ${resp.status} 重定向缺少 Location 头`);
        if (hop === maxRedirects) throw new Error(`重定向次数超过上限 (${maxRedirects})`);
        currentUrl = new URL(loc, currentUrl).toString();
        continue;
      }
      break;
    }

    if (!resp || !resp.ok) {
      throw new Error(`HTTP ${resp ? resp.status : 'NO_RESPONSE'}`);
    }

    const clHeader = Number(resp.headers?.get?.('content-length'));
    if (Number.isFinite(clHeader) && clHeader > spec.maxBytes) {
      stage = 'verify_size';
      throw new Error(`Content-Length 超出安全上限 (${clHeader} > ${spec.maxBytes})`);
    }

    stage = 'body_stream';
    const chunks = [];
    if (resp.body && typeof resp.body.getReader === 'function') {
      const reader = resp.body.getReader();
      while (true) {
        if (signal?.aborted) {
          try { await reader.cancel(); } catch {}
          stage = 'aborted';
          throw new Error('下载传输期间被取消');
        }
        let idleTimer = null;
        const chunkRes = await Promise.race([
          reader.read(),
          new Promise((_, rej) => {
            idleTimer = setTimeout(() => {
              try { reader.cancel(); } catch {}
              rej(Object.assign(new Error(`正文传输停滞超时 (${chunkIdleTimeoutMs}ms)`), { code: 'EBODY_STALL_TIMEOUT' }));
            }, chunkIdleTimeoutMs);
            idleTimer.unref?.();
          }),
        ]).finally(() => {
          if (idleTimer) clearTimeout(idleTimer);
        });
        if (chunkRes.done) break;
        const buf = Buffer.from(chunkRes.value);
        receivedBytes += buf.length;
        if (receivedBytes > spec.maxBytes) {
          try { await reader.cancel(); } catch {}
          stage = 'verify_size';
          throw new Error(`已接收字节超出安全上限 (${receivedBytes} > ${spec.maxBytes})`);
        }
        chunks.push(buf);
      }
    } else {
      const ab = await resp.arrayBuffer();
      const buf = Buffer.from(ab);
      receivedBytes = buf.length;
      if (receivedBytes > spec.maxBytes) {
        stage = 'verify_size';
        throw new Error(`已接收字节超出安全上限 (${receivedBytes} > ${spec.maxBytes})`);
      }
      chunks.push(buf);
    }

    const fullBuf = Buffer.concat(chunks);
    stage = 'verify_integrity';
    if (fullBuf.length < spec.minBytes) {
      throw new Error(`文件体积不完整 (${fullBuf.length} < ${spec.minBytes} bytes)`);
    }
    if (Number.isFinite(clHeader) && clHeader > 0 && fullBuf.length !== clHeader) {
      throw new Error(`正文长度与 Content-Length 不一致 (${fullBuf.length} !== ${clHeader})`);
    }
    if (spec.magic === 'zip') {
      if (fullBuf.length < 4 || fullBuf[0] !== 0x50 || fullBuf[1] !== 0x4b) {
        throw new Error('文件头不是有效的 ZIP 归档 (PK)');
      }
    } else if (spec.magic === 'sfbk') {
      const riff = fullBuf.subarray(0, 4).toString('ascii');
      const sfbk = fullBuf.subarray(8, 12).toString('ascii');
      if (riff !== 'RIFF' || sfbk !== 'sfbk') {
        throw new Error('文件头不是有效的 SoundFont (RIFF/sfbk)');
      }
    }

    fs.writeFileSync(tempFilePath, fullBuf);
    return {
      assetId: spec.id,
      label: spec.label,
      tempFilePath,
      sizeBytes: fullBuf.length,
    };
  } catch (err) {
    return failWithMeta(err);
  }
}

const SKIP_DIR_NAMES = new Set(['node_modules', '.git', '.hakimi-cache', '.hakimi-downloads', '.trash']);
const SNAPSHOT_DIR_NAME = '.hakimi-cache';
const MARKET_SOURCE_FILE = '.hakimi-source.json';

function readHostJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function listCandidateExtensionFiles(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return [];
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true })
      .filter((e) => {
        const fn = e.name;
        if (fn.startsWith('_') || fn.startsWith('.')) return false;
        if (e.isFile()) {
          if (/\.example\./i.test(fn)) return false;
          return /\.(?:mjs|js)$/i.test(fn);
        }
        if (e.isDirectory()) {
          if (SKIP_DIR_NAMES.has(fn)) return false;
          const dirFull = path.join(dirPath, fn);
          const manifest = readHostJsonSafe(path.join(dirFull, 'extension.json'));
          const entryName = String(manifest?.entry || 'index.mjs').trim();
          return fs.existsSync(path.join(dirFull, entryName))
            || fs.existsSync(path.join(dirFull, 'index.mjs'))
            || fs.existsSync(path.join(dirFull, 'index.js'));
        }
        return false;
      })
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((e) => ({ name: e.name, isDirectory: e.isDirectory() }));
  } catch {
    return [];
  }
}

// 两种运行模式共享预算。过期后原 Promise 可能仍在执行，结束前禁止重入。
export { runObservation } from './plugin-host-worker.mjs';

export const PLUGIN_HOST_WORKER_PATH = fileURLToPath(new URL('./plugin-host-worker.mjs', import.meta.url));
export const PLUGIN_HOST_SPAWN_ARGS = Object.freeze([PLUGIN_HOST_WORKER_PATH]);


export function createSandboxedPluginHost({
  extensionsDir = '',
  sandboxHomeDir = '',
  callTimeoutMs = 5000,
  nodeExecPath = process.execPath,
  baseEnv = process.env,
  fetchImpl = globalThis.fetch,
  downloadConnectTimeoutMs = 20_000,
  downloadChunkIdleTimeoutMs = 30_000,
  log = () => {},
} = {}) {
  const targetDir = extensionsDir ? path.resolve(String(extensionsDir)) : '';
  let child = null;
  let closed = false;
  let rpcSeq = 0;
  let stdoutBuf = '';
  let watcher = null;
  let reloadTimer = null;
  let cachedManifests = [];
  let loadPlan = null;
  let resources = null;
  let restoring = null;
  let retryAt = 0;
  let recoveries = 0;
  let timeouts = 0;
  let failures = 0;
  const samples = new Map();

  function recordTimings(rows) {
    if (!Array.isArray(rows)) return;
    for (const row of rows) {
      if (!row || typeof row.pluginId !== 'string' || !Number.isFinite(row.ms) || row.ms < 0) continue;
      const series = samples.get(row.pluginId) || [];
      if (series.length >= 128) series.shift();
      series.push({ ms: row.ms, failed: row.failed === true });
      samples.set(row.pluginId, series);
    }
  }

  function diagnostics() {
    const state = closed ? 'closed' : restoring ? 'recovering' : retryAt > Date.now() ? 'backoff'
      : !loadPlan ? 'idle' : child ? 'ready' : 'offline';
    const plugins = [];
    for (const [id, rows] of samples) {
      const values = rows.map(r => r.ms).sort((a, b) => a - b);
      const percentile = p => Math.round(values[Math.ceil(values.length * p) - 1] * 100) / 100;
      plugins.push({ id, count: rows.length, errors: rows.filter(r => r.failed).length,
        p50: percentile(0.5), p95: percentile(0.95) });
    }
    return { state, recoveries, timeouts, failures, pending: pending.size, plugins, resources: resources && { ...resources } };
  }
  let lastExitPromise = Promise.resolve();
  const pending = new Map();
  const activeHostDownloads = new Set();

  function syncChildRefState(proc = child) {
    if (!proc) return;
    if (pending.size > 0) {
      proc.ref?.();
      proc.stdout?.ref?.();
    } else {
      proc.unref?.();
      proc.stdin?.unref?.();
      proc.stdout?.unref?.();
      proc.stderr?.unref?.();
    }
  }

  function killChild(reason = 'sandbox terminated', errMeta = null) {
    const proc = child;
    child = null;
    resources = null;
    stdoutBuf = '';
    for (const ac of activeHostDownloads) {
      try { ac.abort(new Error(reason)); } catch {}
    }
    activeHostDownloads.clear();
    for (const [, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      const err = new Error(reason);
      if (errMeta && typeof errMeta === 'object') Object.assign(err, errMeta);
      entry.reject(err);
    }
    pending.clear();
    if (proc) {
      const waitExit = proc.exitCode !== null
        ? Promise.resolve()
        : new Promise((resolve) => {
            let settled = false;
            const finish = () => {
              if (settled) return;
              settled = true;
              clearTimeout(guard);
              resolve();
            };
            const guard = setTimeout(finish, 1500);
            proc.once('exit', finish);
            proc.once('close', finish);
            proc.once('error', finish);
          });
      try { proc.stdin?.destroy(); } catch {}
      try { proc.stdout?.destroy(); } catch {}
      try { proc.stderr?.destroy(); } catch {}
      try { proc.kill('SIGKILL'); } catch {
        try { proc.kill(); } catch {}
      }
      lastExitPromise = waitExit;
    }
    return lastExitPromise;
  }

  function ensureChild() {
    if (child && child.exitCode === null && !child.killed) return child;
    const cleanEnv = stripSensitiveEnv(baseEnv, { sandboxHomeDir });
    // 使用系统临时目录作为子进程工作目录，避免 Windows 下锁定临时 sandboxHomeDir 导致 rmSync EPERM
    const safeCwd = os.tmpdir();
    const proc = spawn(nodeExecPath, [...PLUGIN_HOST_SPAWN_ARGS], {
      cwd: safeCwd,
      env: cleanEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    proc.unref?.();
    proc.stdin?.unref?.();
    proc.stdout?.unref?.();
    proc.stderr?.unref?.();

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      if (child !== proc) return;
      stdoutBuf += chunk;
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, idx).trim();
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg && msg.hostCallId != null && msg.hostMethod === 'downloadOfficialAsset') {
          const callId = msg.hostCallId;
          const reqAssetId = String(msg.params?.assetId || '').trim();
          const resolvedHome = sandboxHomeDir ? path.resolve(String(sandboxHomeDir)) : '';
          const dlBase = resolvedHome && resolvedHome !== targetDir
            ? path.join(resolvedHome, '.hakimi-downloads')
            : path.join(os.tmpdir(), 'hakimi-plugin-downloads');
          const ac = new AbortController();
          activeHostDownloads.add(ac);
          void downloadOfficialAssetOnHost({
            assetId: reqAssetId,
            stagingDir: dlBase,
            fetchImpl,
            connectTimeoutMs: downloadConnectTimeoutMs,
            chunkIdleTimeoutMs: downloadChunkIdleTimeoutMs,
            signal: ac.signal,
          }).then((dlRes) => {
            if (child === proc && !proc.killed && proc.exitCode === null) {
              try {
                proc.stdin.write(`${JSON.stringify({ hostReplyId: callId, ok: true, result: dlRes })}\n`, 'utf8');
              } catch {}
            } else if (dlRes?.tempFilePath) {
              try { fs.unlinkSync(dlRes.tempFilePath); } catch {}
            }
          }).catch((dlErr) => {
            if (child === proc && !proc.killed && proc.exitCode === null) {
              try {
                proc.stdin.write(`${JSON.stringify({ hostReplyId: callId, ok: false, error: dlErr?.message || String(dlErr) })}\n`, 'utf8');
              } catch {}
            }
          }).finally(() => {
            activeHostDownloads.delete(ac);
          });
          continue;
        }
        const waiter = pending.get(msg?.id);
        if (!waiter) continue;
        pending.delete(msg.id);
        clearTimeout(waiter.timer);
        syncChildRefState(proc);
        if (Number.isFinite(msg.resources?.rss) && Number.isFinite(msg.resources?.cpuMs)) {
          resources = { rss: msg.resources.rss, cpuMs: msg.resources.cpuMs, sampledAt: Date.now() };
        }
        recordTimings(msg.timings);
        if (msg.ok) waiter.resolve(msg.result);
        else waiter.reject(new Error(msg.error || 'plugin rpc error'));
      }
    });

    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      const text = String(chunk || '').trim();
      if (text) log(`[plugin-host] stderr: ${text.slice(0, 300)}`);
    });

    proc.on('exit', (code) => {
      if (child === proc) {
        killChild(`plugin sandbox exited (${code ?? 'signal'})`);
      }
    });
    proc.on('error', (err) => {
      if (child === proc) {
        killChild(`plugin sandbox error: ${err?.message ?? err}`);
      }
    });

    child = proc;
    return proc;
  }

  async function restore(plan) {
    await lastExitPromise;
    if (closed || plan !== loadPlan) throw new Error('插件加载计划已变更');
    try {
      const loaded = await dispatch('load', plan);
      if (closed || plan !== loadPlan) throw new Error('插件加载计划已变更');
      const ids = list => list.filter(m => !m.loadFailed && !m.skippedDisabled)
        .map(m => JSON.stringify([m.id, m.version, m.marketSource?.sha256])).sort();
      if (JSON.stringify(ids(loaded)) !== JSON.stringify(ids(cachedManifests))) {
        throw new Error('插件恢复清单不一致，请手动重载');
      }
      recoveries++;
      retryAt = 0;
    } catch (err) {
      if (!closed && plan === loadPlan) {
        failures++;
        retryAt = Date.now() + 3000;
        killChild('plugin recovery failed');
      }
      throw err;
    }
  }

  async function callRpc(method, params, timeoutMs) {
    const plan = loadPlan;
    if (plan && (restoring || !child || child.killed || child.exitCode !== null)) {
      if (closed || Date.now() < retryAt) throw new Error('插件宿主暂不可用');
      if (!restoring) {
        const task = restore(plan).finally(() => { if (restoring === task) restoring = null; });
        restoring = task;
      }
      await restoring;
      if (!child || plan !== loadPlan) throw new Error('插件宿主已切换');
    }
    return dispatch(method, params, timeoutMs);
  }

  function dispatch(method, params = {}, timeoutMs = callTimeoutMs) {
    if (closed) return Promise.reject(new Error('plugin host is closed'));
    const proc = ensureChild();
    const id = ++rpcSeq;
    const budget = Math.max(200, Number(timeoutMs) || callTimeoutMs);
    return new Promise((resolve, reject) => {
      const label = method === 'runAction' && params?.actionId ? `${method}:${params.actionId}` : method;
      const timer = setTimeout(() => {
        pending.delete(id);
        timeouts++;
        log(`[plugin-host] 🛡️ 扩展沙箱调用 "${label}" 超时 (${budget}ms)，已终止子进程，下次调用时尝试恢复`);
        killChild(
          `plugin sandbox interrupted because sibling rpc "${label}" timed out (${budget}ms)`,
          { code: 'EPLUGIN_SIBLING_ABORT', abortedByRpc: label },
        );
        const selfErr = new Error(`plugin rpc "${method}" timed out (${budget}ms)`);
        selfErr.code = 'EPLUGIN_RPC_TIMEOUT';
        reject(selfErr);
      }, budget);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer });
      syncChildRefState(proc);
      try {
        proc.stdin.write(`${JSON.stringify({ id, method, params })}\n`, 'utf8');
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        killChild(err?.message || 'stdin write failed');
        reject(err);
      }
    });
  }

  async function reload({ disabledIds = [], candidates } = {}) {
    if (closed) return [];
    loadPlan = null;
    restoring = null;
    retryAt = 0;
    await killChild('hot reload');
    if (closed) return [];
    const entries = candidates ?? listCandidateExtensionFiles(targetDir);
    if (entries.length === 0) {
      samples.clear();
      cachedManifests = [];
      return [];
    }
    const disabledSet = new Set(Array.isArray(disabledIds) ? disabledIds.map((x) => String(x || '').trim()) : []);
    const hasLoadable = entries.some((e) => {
      if (e.isDirectory) {
        const manifest = readHostJsonSafe(path.join(targetDir, e.name, 'extension.json'));
        const eid = String(manifest?.id || e.name).trim();
        return !disabledSet.has(eid) && !disabledSet.has(e.name);
      }
      return !disabledSet.has(e.name.replace(/\.(?:mjs|js)$/i, ''));
    });
    if (!hasLoadable) {
      samples.clear();
      cachedManifests = entries.map((e) => {
        if (e.isDirectory) {
          const dirFull = path.join(targetDir, e.name);
          const manifest = readHostJsonSafe(path.join(dirFull, 'extension.json'));
          const marketSource = readHostJsonSafe(path.join(dirFull, MARKET_SOURCE_FILE));
          const eid = String(manifest?.id || e.name).trim();
          const entryName = String(manifest?.entry || 'index.mjs').trim();
          return {
            id: eid,
            name: String(manifest?.name || eid).trim(),
            version: String(manifest?.version || '-').trim(),
            description: '已停用（未加载）',
            author: String(manifest?.author || '').trim(),
            license: String(manifest?.license || '').trim(),
            homepage: String(manifest?.homepage || '').trim(),
            api: Number(manifest?.api ?? 1) || 1,
            module: String(manifest?.module || '').trim(),
            capsuleId: String(manifest?.capsuleId || '').trim().slice(0, 64),
            capsuleLabel: String(manifest?.capsuleLabel || '').trim().slice(0, 40),
            tags: Array.isArray(manifest?.tags) ? manifest.tags : [],
            capabilities: Array.isArray(manifest?.capabilities) ? manifest.capabilities : [],
            source: marketSource ? 'market' : 'local',
            marketSource: marketSource || null,
            isDirectory: true,
            dirPath: dirFull,
            fileName: path.join(e.name, entryName),
            filePath: path.join(dirFull, entryName),
            commands: [],
            commandTriggers: [],
            hooks: [],
            settings: [],
            defaultConfig: {},
            actions: [],
            hasSetupGuide: false,
            hasOnConfigChange: false,
            skippedDisabled: true,
            loadFailed: false,
          };
        }
        const stem = e.name.replace(/\.(?:mjs|js)$/i, '');
        return {
          id: stem,
          name: stem,
          version: '-',
          description: '已停用（未加载）',
          author: '',
          license: '',
          homepage: '',
          api: 1,
          module: '',
          capsuleId: '',
          capsuleLabel: '',
          tags: [],
          capabilities: [],
          source: 'local',
          marketSource: null,
          isDirectory: false,
          fileName: e.name,
          filePath: path.join(targetDir, e.name),
          commands: [],
          commandTriggers: [],
          hooks: [],
          settings: [],
          defaultConfig: {},
          actions: [],
          hasSetupGuide: false,
          hasOnConfigChange: false,
          skippedDisabled: true,
          loadFailed: false,
        };
      });
      return cachedManifests;
    }
    const plan = { extensionsDir: targetDir, disabledIds: [...disabledSet], allowedNames: entries.map(e => e.name) };
    cachedManifests = await dispatch('load', plan);
    loadPlan = plan;
    const ids = new Set(cachedManifests.map(m => m.id));
    for (const id of samples.keys()) if (!ids.has(id)) samples.delete(id);
    return cachedManifests;
  }

  async function init(opts = {}) {
    return reload(opts);
  }

  function startWatch({ debounceMs = 250 } = {}) {
    if (watcher || !targetDir || !fs.existsSync(targetDir)) return;
    try {
      watcher = fs.watch(targetDir, (_eventType, filename) => {
        const fn = String(filename || '');
        if (fn && (fn.startsWith('_') || fn.startsWith('.'))) return;
        if (reloadTimer) clearTimeout(reloadTimer);
        reloadTimer = setTimeout(() => {
          reloadTimer = null;
          void reload().catch((err) => log(`[plugin-host] 热重载失败: ${err?.message ?? err}`));
        }, debounceMs);
        reloadTimer.unref?.();
      });
      watcher.on?.('error', () => {
        stopWatch();
      });
      watcher.unref?.();
    } catch {}
  }

  function stopWatch() {
    if (reloadTimer) {
      clearTimeout(reloadTimer);
      reloadTimer = null;
    }
    if (watcher) {
      try { watcher.close(); } catch {}
      watcher = null;
    }
  }

  function close() {
    closed = true;
    stopWatch();
    return killChild('plugin host closed');
  }

  return {
    init,
    reload,
    diagnostics,
    ping: () => callRpc('ping'),
    list: () => [...cachedManifests],
    isChildAlive: () => Boolean(child && child.exitCode === null && !child.killed),
    getChildPid: () => (child && child.exitCode === null && !child.killed ? child.pid : 0),
    runCommand: (text, { ctx = {}, configs = {}, disabledIds = [], only = false, timeoutMs = callTimeoutMs } = {}) =>
      callRpc('runCommand', { text, ctx, configs, disabledIds, only }, timeoutMs),
    testCommand: (id, text, { ctx = {}, config = {}, timeoutMs = callTimeoutMs } = {}) =>
      callRpc('testCommand', { id, text, ctx, config }, timeoutMs),
    runAction: (id, actionId, { config = {}, payload = {}, timeoutMs = 10_000 } = {}) =>
      callRpc('runAction', { id, actionId, config, payload }, timeoutMs),
    getSetupGuide: (id, { config = {}, timeoutMs = callTimeoutMs } = {}) =>
      callRpc('getSetupGuide', { id, config }, timeoutMs),
    runConfigChange: (id, { config = {}, timeoutMs = callTimeoutMs } = {}) =>
      callRpc('runConfigChange', { id, config }, timeoutMs),
    observeMessage: (id, ctx, config) => callRpc('observeMessage', { id, ctx, config }),
    runHook: (hookName, { ctx = {}, configs = {}, disabledIds = [], only = false, timeoutMs = callTimeoutMs } = {}) =>
      callRpc('runHook', { hookName, ctx, configs, disabledIds, only }, timeoutMs),
    startWatch,
    stopWatch,
    close,
    pathToFileURL,
  };
}
