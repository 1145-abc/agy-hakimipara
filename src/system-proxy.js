/**
 * 零依赖系统代理自动兼容模块 (src/system-proxy.js)
 *
 * 目标：让未开启 TUN 模式、仅开启系统 HTTP/HTTPS 代理（Clash / Mihomo / v2rayN 等）的用户
 * 开箱即用所有外网功能（agy-cli 子进程、实时围观思考中译、外网搜索/抓取、GitHub 检查更新），
 * 同时保证本地回环（127.0.0.1 / localhost / ::1）与内网地址永远直连、不绕过 SSRF 防护。
 */

import { execFileSync } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Readable } from 'node:stream';
import tls from 'node:tls';

export const DEFAULT_NO_PROXY_LIST = Object.freeze([
  '127.0.0.1',
  'localhost',
  '::1',
  '0.0.0.0',
  '*.local',
]);

const SYSTEM_PROXY_CACHE_TTL_MS = 30_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

let cachedSystemProxy = null;
let cachedSystemProxyAt = 0;

// 记录每个 env 对象由本模块自动注入的代理 URL，以便用户在系统代理关闭后能及时清理
const autoInjectedProxyMap = new WeakMap();

const PROXY_HTTP_AGENTS = new Map();
const PROXY_TLS_TUNNEL_POOL = new Map();
const PROXY_TLS_IDLE_TTL_MS = 30_000;
const PROXY_TLS_MAX_PER_KEY = 6;
const PROXY_TLS_MAX_TOTAL = 32;
let proxyTlsPoolHits = 0;
let proxyTlsPoolMisses = 0;
let proxyTlsPoolReleases = 0;

function getHttpProxyKeepAliveAgent(proxyParsed) {
  const isHttpsProxy = proxyParsed.protocol === 'https:';
  const key = `${proxyParsed.protocol}//${proxyParsed.host}`;
  let agent = PROXY_HTTP_AGENTS.get(key);
  if (!agent) {
    const Mod = isHttpsProxy ? https : http;
    agent = new Mod.Agent({
      keepAlive: true,
      maxSockets: 16,
      maxFreeSockets: 8,
      keepAliveMsecs: 15_000,
    });
    PROXY_HTTP_AGENTS.set(key, agent);
  }
  return agent;
}

function totalIdleProxyTlsSockets() {
  let sum = 0;
  for (const list of PROXY_TLS_TUNNEL_POOL.values()) sum += list.length;
  return sum;
}

function evictProxyTlsEntry(poolKey, entry, destroySockets = true) {
  const list = PROXY_TLS_TUNNEL_POOL.get(poolKey);
  if (list) {
    const idx = list.indexOf(entry);
    if (idx >= 0) list.splice(idx, 1);
    if (list.length === 0) PROXY_TLS_TUNNEL_POOL.delete(poolKey);
  }
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
  if (entry.onDead) {
    try { entry.tlsSocket?.removeListener('close', entry.onDead); } catch {}
    try { entry.tlsSocket?.removeListener('error', entry.onDead); } catch {}
    try { entry.tlsSocket?.removeListener('end', entry.onDead); } catch {}
    try { entry.tunnelSocket?.removeListener('close', entry.onDead); } catch {}
    try { entry.tunnelSocket?.removeListener('error', entry.onDead); } catch {}
  }
  if (destroySockets) {
    try { entry.tlsSocket?.destroy(); } catch {}
    try { entry.tunnelSocket?.destroy(); } catch {}
  }
}

function acquirePooledProxyTlsSocket(poolKey) {
  const list = PROXY_TLS_TUNNEL_POOL.get(poolKey);
  while (list && list.length > 0) {
    const entry = list.pop();
    if (list.length === 0) PROXY_TLS_TUNNEL_POOL.delete(poolKey);
    evictProxyTlsEntry(poolKey, entry, false);
    const { tlsSocket, tunnelSocket } = entry;
    if (
      tlsSocket && !tlsSocket.destroyed && tlsSocket.writable && tlsSocket.readable
      && tunnelSocket && !tunnelSocket.destroyed
    ) {
      proxyTlsPoolHits += 1;
      return { tlsSocket, tunnelSocket, reused: true };
    }
    try { tlsSocket?.destroy(); } catch {}
    try { tunnelSocket?.destroy(); } catch {}
  }
  proxyTlsPoolMisses += 1;
  return null;
}

function releasePooledProxyTlsSocket(poolKey, tlsSocket, tunnelSocket) {
  if (
    !poolKey
    || !tlsSocket || tlsSocket.destroyed || !tlsSocket.writable || !tlsSocket.readable
    || !tunnelSocket || tunnelSocket.destroyed
  ) {
    try { tlsSocket?.destroy(); } catch {}
    try { tunnelSocket?.destroy(); } catch {}
    return false;
  }
  while (totalIdleProxyTlsSockets() >= PROXY_TLS_MAX_TOTAL) {
    const oldestKey = PROXY_TLS_TUNNEL_POOL.keys().next().value;
    const oldestList = oldestKey ? PROXY_TLS_TUNNEL_POOL.get(oldestKey) : null;
    if (!oldestList || oldestList.length === 0) break;
    evictProxyTlsEntry(oldestKey, oldestList[0], true);
  }
  let list = PROXY_TLS_TUNNEL_POOL.get(poolKey);
  if (!list) {
    list = [];
    PROXY_TLS_TUNNEL_POOL.set(poolKey, list);
  }
  while (list.length >= PROXY_TLS_MAX_PER_KEY) {
    evictProxyTlsEntry(poolKey, list[0], true);
  }
  tlsSocket.removeAllListeners('error');
  const entry = { tlsSocket, tunnelSocket, idleTimer: null, onDead: null };
  entry.onDead = () => evictProxyTlsEntry(poolKey, entry, true);
  entry.idleTimer = setTimeout(() => evictProxyTlsEntry(poolKey, entry, true), PROXY_TLS_IDLE_TTL_MS);
  entry.idleTimer.unref?.();
  tlsSocket.once('close', entry.onDead);
  tlsSocket.once('error', entry.onDead);
  tlsSocket.once('end', entry.onDead);
  tunnelSocket.once('close', entry.onDead);
  tunnelSocket.once('error', entry.onDead);
  tlsSocket.unref?.();
  tunnelSocket.unref?.();
  list.push(entry);
  proxyTlsPoolReleases += 1;
  return true;
}

export function getProxyTunnelPoolStats() {
  return {
    idleHttpsSockets: totalIdleProxyTlsSockets(),
    originBuckets: PROXY_TLS_TUNNEL_POOL.size,
    httpProxyAgents: PROXY_HTTP_AGENTS.size,
    hits: proxyTlsPoolHits,
    misses: proxyTlsPoolMisses,
    releases: proxyTlsPoolReleases,
  };
}

export function clearProxyTunnelPool() {
  for (const [k, list] of [...PROXY_TLS_TUNNEL_POOL.entries()]) {
    for (const entry of [...list]) {
      evictProxyTlsEntry(k, entry, true);
    }
  }
  PROXY_TLS_TUNNEL_POOL.clear();
  for (const agent of PROXY_HTTP_AGENTS.values()) {
    try { agent.destroy(); } catch {}
  }
  PROXY_HTTP_AGENTS.clear();
  proxyTlsPoolHits = 0;
  proxyTlsPoolMisses = 0;
  proxyTlsPoolReleases = 0;
}


function normalizeSingleProxyEndpoint(rawEntry, defaultScheme = 'http') {
  const raw = String(rawEntry || '').trim();
  if (!raw) return '';
  if (/^(?:socks\d*[a-z]*|ftp):\/\//i.test(raw)) return '';

  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `${defaultScheme}://${raw}`;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  if (!parsed.hostname || !parsed.port) return '';

  const portNum = Number(parsed.port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return '';

  const cleanHost = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!cleanHost) return '';
  const hostAuthority = net.isIP(cleanHost) === 6 ? `[${cleanHost}]` : cleanHost;
  const authPrefix = parsed.username
    ? `${encodeURIComponent(decodeURIComponent(parsed.username))}${parsed.password ? `:${encodeURIComponent(decodeURIComponent(parsed.password))}` : ''}@`
    : '';
  return `${parsed.protocol}//${authPrefix}${hostAuthority}:${portNum}`;
}

/**
 * 解析 Windows ProxyServer 或常规代理配置字符串，归一化为 `http(s)://host:port`；
 * 支持：
 * - `127.0.0.1:7897`
 * - `http://127.0.0.1:7897`
 * - `http=127.0.0.1:7897;https=127.0.0.1:7897;socks=127.0.0.1:7898`
 */
export function parseWindowsProxyServer(rawProxyServer) {
  const raw = String(rawProxyServer || '').trim();
  if (!raw) return '';

  if (raw.includes('=') || raw.includes(';')) {
    const parts = raw.split(';').map((s) => s.trim()).filter(Boolean);
    const kv = new Map();
    const bare = [];
    for (const part of parts) {
      const eqIdx = part.indexOf('=');
      if (eqIdx > 0) {
        const key = part.slice(0, eqIdx).trim().toLowerCase();
        const val = part.slice(eqIdx + 1).trim();
        if (val) kv.set(key, val);
      } else {
        bare.push(part);
      }
    }
    for (const proto of ['https', 'http']) {
      if (!kv.has(proto)) continue;
      // 注意：Windows `https=127.0.0.1:7897` 表示“HTTPS 流量走这个 HTTP CONNECT 代理”，代理本身协议仍默认 http
      const normalized = normalizeSingleProxyEndpoint(kv.get(proto), 'http');
      if (normalized) return normalized;
    }
    for (const item of bare) {
      const normalized = normalizeSingleProxyEndpoint(item, 'http');
      if (normalized) return normalized;
    }
    return '';
  }

  return normalizeSingleProxyEndpoint(raw, 'http');
}

export function parseNoProxyList(rawList) {
  const items = Array.isArray(rawList)
    ? rawList
    : String(rawList || '').split(/[,;\s]+/);
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const clean = String(item || '').trim().toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function mergeNoProxyLists(...lists) {
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    for (const entry of parseNoProxyList(list)) {
      if (seen.has(entry)) continue;
      seen.add(entry);
      out.push(entry);
    }
  }
  return out;
}

function isLocalOrPrivateLiteralHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) return true;

  const ipFamily = net.isIP(h);
  if (ipFamily === 4) {
    const parts = h.split('.').map(Number);
    if (parts[0] === 127 || parts[0] === 10 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    return false;
  }
  if (ipFamily === 6) {
    if (h === '::1' || h === '::' || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd')) {
      return true;
    }
    if (h.startsWith('::ffff:')) {
      return isLocalOrPrivateLiteralHost(h.slice(7));
    }
  }
  return false;
}

function matchNoProxyRule(hostname, port, rule) {
  const r = String(rule || '').trim().toLowerCase();
  if (!r) return false;
  if (r === '*') return true;
  if (r === '<local>') return !hostname.includes('.');

  let ruleHost = r;
  let rulePort = '';
  const bracketPort = r.match(/^\[([^\]]+)\]:(\d+)$/);
  if (bracketPort) {
    ruleHost = bracketPort[1];
    rulePort = bracketPort[2];
  } else if (!r.includes('::') && /^[^:]+:\d+$/.test(r)) {
    const idx = r.lastIndexOf(':');
    ruleHost = r.slice(0, idx);
    rulePort = r.slice(idx + 1);
  }
  if (rulePort && port && String(port) !== rulePort) return false;

  const cleanRuleHost = ruleHost.replace(/^\[|\]$/g, '');
  if (!cleanRuleHost) return false;

  if (cleanRuleHost.startsWith('*.')) {
    const suffix = cleanRuleHost.slice(2);
    return hostname === suffix || hostname.endsWith(`.${suffix}`);
  }
  if (cleanRuleHost.startsWith('.')) {
    const suffix = cleanRuleHost.slice(1);
    return hostname === suffix || hostname.endsWith(`.${suffix}`);
  }
  if (cleanRuleHost.includes('*')) {
    const escaped = cleanRuleHost.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${escaped}$`, 'i').test(hostname);
  }
  return hostname === cleanRuleHost;
}

/**
 * 判断目标 URL 是否应当绕过代理（本地回环、私有 IP、*.local 及自定义 NO_PROXY 始终直连）。
 */
export function shouldBypassProxy(targetUrl, noProxyList = DEFAULT_NO_PROXY_LIST) {
  let url;
  try {
    url = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl || '').trim());
  } catch {
    return true;
  }

  const hostname = String(url.hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!hostname) return true;
  if (isLocalOrPrivateLiteralHost(hostname)) return true;

  const port = url.port || (url.protocol === 'https:' ? '443' : (url.protocol === 'http:' ? '80' : ''));
  const rules = mergeNoProxyLists(DEFAULT_NO_PROXY_LIST, noProxyList);
  for (const rule of rules) {
    if (matchNoProxyRule(hostname, port, rule)) return true;
  }
  return false;
}

function readWindowsRegistrySystemProxy() {
  try {
    const out = execFileSync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', timeout: 1500, windowsHide: true },
    );
    const enableMatch = out.match(/^\s*ProxyEnable\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)/im);
    if (!enableMatch) return null;
    const enabledVal = Number.parseInt(enableMatch[1], enableMatch[1].startsWith('0x') ? 16 : 10);
    if (enabledVal !== 1) return null;

    const serverMatch = out.match(/^\s*ProxyServer\s+REG_(?:SZ|EXPAND_SZ)\s+(.+)$/im);
    const proxyUrl = parseWindowsProxyServer(serverMatch ? serverMatch[1] : '');
    if (!proxyUrl) return null;

    const overrideMatch = out.match(/^\s*ProxyOverride\s+REG_(?:SZ|EXPAND_SZ)\s+(.+)$/im);
    const noProxy = mergeNoProxyLists(DEFAULT_NO_PROXY_LIST, overrideMatch ? overrideMatch[1] : '');
    return { proxyUrl, noProxy, source: 'windows-registry' };
  } catch {
    return null;
  }
}

function readMacOsSystemProxy() {
  try {
    const out = execFileSync('scutil', ['--proxy'], { encoding: 'utf8', timeout: 1500, windowsHide: true });
    const getVal = (key) => {
      const m = out.match(new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, 'im'));
      return m ? m[1].trim() : '';
    };
    const parseProto = (enableKey, hostKey, portKey) => {
      if (getVal(enableKey) !== '1') return '';
      const host = getVal(hostKey);
      const port = getVal(portKey);
      if (!host || !port) return '';
      return normalizeSingleProxyEndpoint(`${host}:${port}`, 'http');
    };
    const proxyUrl = parseProto('HTTPSEnable', 'HTTPSProxy', 'HTTPSPort')
      || parseProto('HTTPEnable', 'HTTPProxy', 'HTTPPort');
    if (!proxyUrl) return null;

    const exceptions = [];
    const exBlock = out.match(/ExceptionsList\s*:\s*<array>\s*\{([\s\S]*?)\}/i);
    if (exBlock) {
      for (const line of exBlock[1].split(/\r?\n/)) {
        const item = line.match(/^\s*\d+\s*:\s*(.+)$/);
        if (item && item[1]) exceptions.push(item[1].trim());
      }
    }
    return {
      proxyUrl,
      noProxy: mergeNoProxyLists(DEFAULT_NO_PROXY_LIST, exceptions),
      source: 'macos-scutil',
    };
  } catch {
    return null;
  }
}

function readExplicitEnvProxy(env) {
  if (!env || typeof env !== 'object') return null;
  const raw = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || '';
  const autoInjected = autoInjectedProxyMap.get(env);
  if (autoInjected && raw === autoInjected) {
    return null;
  }
  const proxyUrl = parseWindowsProxyServer(raw);
  if (!proxyUrl) return null;
  const rawNoProxy = env.NO_PROXY || env.no_proxy || '';
  return {
    proxyUrl,
    noProxy: mergeNoProxyLists(DEFAULT_NO_PROXY_LIST, rawNoProxy),
    source: 'env',
  };
}

/**
 * 探测当前系统有效 HTTP/HTTPS 代理配置：
 * 1. 优先保留用户显式设置的环境变量代理；
 * 2. Windows 自动读取 `HKCU\...\Internet Settings`（ProxyEnable=1）；
 * 3. macOS 自动读取 `scutil --proxy`；
 * 4. 带有 30 秒 TTL 缓存，永不抛异常。
 */
export function detectSystemProxy({ force = false, env = process.env, platform = process.platform } = {}) {
  const fromEnv = readExplicitEnvProxy(env);
  if (fromEnv) return fromEnv;

  const isDefaultTarget = env === process.env && platform === process.platform;
  const now = Date.now();
  if (
    isDefaultTarget
    && !force
    && cachedSystemProxy
    && (now - cachedSystemProxyAt) < SYSTEM_PROXY_CACHE_TTL_MS
  ) {
    return {
      proxyUrl: cachedSystemProxy.proxyUrl,
      noProxy: [...cachedSystemProxy.noProxy],
      source: cachedSystemProxy.source,
    };
  }

  let detected = null;
  if (platform === 'win32') {
    detected = readWindowsRegistrySystemProxy();
  } else if (platform === 'darwin') {
    detected = readMacOsSystemProxy();
  }

  const result = detected || {
    proxyUrl: '',
    noProxy: [...DEFAULT_NO_PROXY_LIST],
    source: 'none',
  };

  if (isDefaultTarget) {
    cachedSystemProxy = {
      proxyUrl: result.proxyUrl,
      noProxy: [...result.noProxy],
      source: result.source,
    };
    cachedSystemProxyAt = now;
  }
  return result;
}

export function resetSystemProxyCache() {
  cachedSystemProxy = null;
  cachedSystemProxyAt = 0;
}

/**
 * 将系统代理安全写入目标环境变量对象（默认 `process.env` 或子进程 `env`）：
 * - 不覆盖用户显式设置的 `HTTP_PROXY`/`HTTPS_PROXY`；
 * - 始终将 `127.0.0.1,localhost,::1,*.local` 写入 `NO_PROXY`；
 * - 若系统代理已关闭且此前由本模块自动写入，则自动清理残留变量。
 */
export function applySystemProxyToEnv(
  targetEnv = process.env,
  { includeNodeUseEnvProxy = true, force = false, detected = null } = {},
) {
  if (!targetEnv || typeof targetEnv !== 'object') {
    return { applied: false, proxyUrl: '', source: 'none' };
  }

  const explicitEnv = readExplicitEnvProxy(targetEnv);
  if (explicitEnv) {
    const mergedNoProxy = mergeNoProxyLists(
      DEFAULT_NO_PROXY_LIST,
      targetEnv.NO_PROXY || targetEnv.no_proxy || '',
    ).join(',');
    targetEnv.NO_PROXY = mergedNoProxy;
    targetEnv.no_proxy = mergedNoProxy;
    if (includeNodeUseEnvProxy && !targetEnv.NODE_USE_ENV_PROXY) {
      targetEnv.NODE_USE_ENV_PROXY = '1';
    }
    return { applied: false, proxyUrl: explicitEnv.proxyUrl, source: 'env' };
  }

  const info = detected || detectSystemProxy({ force, env: targetEnv });
  if (info?.proxyUrl) {
    const mergedNoProxy = mergeNoProxyLists(
      DEFAULT_NO_PROXY_LIST,
      info.noProxy || [],
      targetEnv.NO_PROXY || targetEnv.no_proxy || '',
    ).join(',');
    targetEnv.HTTP_PROXY = info.proxyUrl;
    targetEnv.HTTPS_PROXY = info.proxyUrl;
    targetEnv.http_proxy = info.proxyUrl;
    targetEnv.https_proxy = info.proxyUrl;
    targetEnv.NO_PROXY = mergedNoProxy;
    targetEnv.no_proxy = mergedNoProxy;
    if (includeNodeUseEnvProxy && !targetEnv.NODE_USE_ENV_PROXY) {
      targetEnv.NODE_USE_ENV_PROXY = '1';
    }
    autoInjectedProxyMap.set(targetEnv, info.proxyUrl);
    return { applied: true, proxyUrl: info.proxyUrl, source: info.source };
  }

  const prevAuto = autoInjectedProxyMap.get(targetEnv);
  if (prevAuto) {
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) {
      if (targetEnv[key] === prevAuto) delete targetEnv[key];
    }
    autoInjectedProxyMap.delete(targetEnv);
  }
  return { applied: false, proxyUrl: '', source: 'none' };
}

function encodeProxyAuthorization(proxyParsed) {
  if (!proxyParsed.username && !proxyParsed.password) return '';
  const user = decodeURIComponent(proxyParsed.username || '');
  const pass = decodeURIComponent(proxyParsed.password || '');
  return `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
}

/**
 * 向 HTTP/HTTPS 代理发送 CONNECT 隧道握手并返回建立好的底层 socket。
 */
export function openProxyTunnel({
  proxyUrl,
  targetHost,
  targetPort,
  timeoutMs = 8000,
  signal = null,
} = {}) {
  return new Promise((resolve, reject) => {
    let proxyParsed;
    try {
      proxyParsed = new URL(String(proxyUrl || '').trim());
    } catch {
      reject(new Error('代理地址格式无效'));
      return;
    }

    const cleanTargetHost = String(targetHost || '').replace(/^\[|\]$/g, '');
    const portNum = Number(targetPort) || 443;
    const authority = `${net.isIP(cleanTargetHost) === 6 ? `[${cleanTargetHost}]` : cleanTargetHost}:${portNum}`;
    const proxyMod = proxyParsed.protocol === 'https:' ? https : http;
    const headers = { Host: authority };
    const proxyAuth = encodeProxyAuthorization(proxyParsed);
    if (proxyAuth) headers['Proxy-Authorization'] = proxyAuth;

    let settled = false;
    let req = null;
    let timer = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal) {
        try { signal.removeEventListener('abort', onAbort); } catch {}
      }
    };

    const fail = (err, markProxyTransport = true) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (markProxyTransport && err && typeof err === 'object') {
        err.isProxyConnectError = true;
      }
      try { req?.destroy(); } catch {}
      reject(err);
    };

    const onAbort = () => {
      fail(new DOMException('The operation was aborted.', 'AbortError'), false);
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => {
      fail(new Error(`连接代理超时(${timeoutMs}ms): ${proxyParsed.host}`));
    }, Math.max(500, Number(timeoutMs) || 8000));

    try {
      req = proxyMod.request({
        host: proxyParsed.hostname.replace(/^\[|\]$/g, ''),
        port: Number(proxyParsed.port) || (proxyParsed.protocol === 'https:' ? 443 : 80),
        method: 'CONNECT',
        path: authority,
        headers,
        agent: false,
      });
    } catch (err) {
      fail(err);
      return;
    }

    req.on('connect', (res, socket, head) => {
      if (settled) {
        try { socket?.destroy(); } catch {}
        return;
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        try { socket?.destroy(); } catch {}
        fail(new Error(`代理 CONNECT 握手失败 (HTTP ${res.statusCode})`));
        return;
      }
      settled = true;
      cleanup();
      if (head && head.length > 0 && socket) {
        socket.unshift(head);
      }
      resolve(socket);
    });

    req.on('error', (err) => fail(err));
    req.end();
  });
}

function normalizeInitHeaders(rawHeaders) {
  const out = {};
  if (!rawHeaders) return out;
  const h = new Headers(rawHeaders);
  h.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

export async function normalizeBodyWithContentType(body) {
  if (body === undefined || body === null) return { buffer: null, contentType: '' };
  if (typeof body === 'string') return { buffer: Buffer.from(body, 'utf8'), contentType: '' };
  if (Buffer.isBuffer(body)) return { buffer: body, contentType: '' };
  if (body instanceof ArrayBuffer) return { buffer: Buffer.from(body), contentType: '' };
  if (ArrayBuffer.isView(body)) {
    return { buffer: Buffer.from(body.buffer, body.byteOffset, body.byteLength), contentType: '' };
  }
  const tag = body?.[Symbol.toStringTag];
  if (
    (typeof FormData !== 'undefined' && body instanceof FormData)
    || tag === 'FormData'
    || (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams)
    || tag === 'URLSearchParams'
  ) {
    const encoded = new Response(body);
    const contentType = encoded.headers.get('content-type') || '';
    const buffer = Buffer.from(await encoded.arrayBuffer());
    return { buffer, contentType };
  }
  if (typeof body.arrayBuffer === 'function') {
    const contentType = typeof body.type === 'string' ? body.type : '';
    return { buffer: Buffer.from(await body.arrayBuffer()), contentType };
  }
  if (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) {
    const encoded = new Response(body);
    return { buffer: Buffer.from(await encoded.arrayBuffer()), contentType: '' };
  }
  return { buffer: Buffer.from(String(body), 'utf8'), contentType: '' };
}

function incomingHeadersToFetchHeaders(rawHeaders) {
  const headers = new Headers();
  if (!rawHeaders || typeof rawHeaders !== 'object') return headers;
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      for (const item of v) headers.append(k, String(item));
    } else {
      headers.set(k, String(v));
    }
  }
  return headers;
}

async function sendSingleProxiedHttpRequest(targetUrl, init, proxyUrl) {
  const proxyParsed = new URL(proxyUrl);
  const method = String(init?.method || 'GET').toUpperCase();
  const signal = init?.signal || null;
  if (signal?.aborted) {
    throw new DOMException('The operation was aborted.', 'AbortError');
  }

  const reqHeaders = normalizeInitHeaders(init?.headers);
  if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'connection')) {
    reqHeaders.connection = 'close';
  }
  const { buffer: bodyBuf, contentType: autoContentType } = (method === 'GET' || method === 'HEAD')
    ? { buffer: null, contentType: '' }
    : await normalizeBodyWithContentType(init?.body);
  if (autoContentType && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-type')) {
    reqHeaders['content-type'] = autoContentType;
  }
  if (bodyBuf && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
    reqHeaders['content-length'] = String(bodyBuf.byteLength);
  }

  if (targetUrl.protocol === 'http:') {
    const proxyAuth = encodeProxyAuthorization(proxyParsed);
    if (proxyAuth && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'proxy-authorization')) {
      reqHeaders['proxy-authorization'] = proxyAuth;
    }
    if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'host')) {
      reqHeaders.host = targetUrl.host;
    }

    const proxyMod = proxyParsed.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
      let settled = false;
      let req = null;
      let activeRes = null;

      const cleanup = () => {
        if (signal) {
          try { signal.removeEventListener('abort', onAbort); } catch {}
        }
      };

      const fail = (err, markProxyTransport = false) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (markProxyTransport && err && typeof err === 'object') {
          err.isProxyConnectError = true;
        }
        try { req?.destroy(); } catch {}
        reject(err);
      };

      const onAbort = () => {
        const abortErr = new DOMException('The operation was aborted.', 'AbortError');
        if (!settled) {
          fail(abortErr, false);
          return;
        }
        cleanup();
        try { activeRes?.destroy(abortErr); } catch {}
        try { req?.destroy(abortErr); } catch {}
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      try {
        req = proxyMod.request({
          host: proxyParsed.hostname.replace(/^\[|\]$/g, ''),
          port: Number(proxyParsed.port) || (proxyParsed.protocol === 'https:' ? 443 : 80),
          method,
          path: targetUrl.toString(),
          headers: { connection: 'keep-alive', ...reqHeaders },
          agent: getHttpProxyKeepAliveAgent(proxyParsed),
        }, (res) => {
          if (settled) {
            res.resume();
            return;
          }
          settled = true;
          const fetchHeaders = incomingHeadersToFetchHeaders(res.headers);
          const status = res.statusCode || 200;
          const isNullBody = method === 'HEAD' || NULL_BODY_STATUSES.has(status);
          let bodyStream = null;
          if (isNullBody) {
            res.resume();
            cleanup();
          } else {
            activeRes = res;
            bodyStream = Readable.toWeb(res);
            res.once('end', cleanup);
            res.once('close', cleanup);
          }
          if (signal?.aborted && !isNullBody) {
            onAbort();
          }
          const response = new Response(bodyStream, {
            status,
            statusText: res.statusMessage || '',
            headers: fetchHeaders,
          });
          resolve(response);
        });
      } catch (err) {
        fail(err, true);
        return;
      }

      req.on('error', (err) => fail(err, true));
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
  }

  // HTTPS 目标：优先从 Keep-Alive CONNECT+TLS 隧道池获取热连接，未命中再新建 CONNECT 隧道与端到端 TLS 握手
  const cleanHost = targetUrl.hostname.replace(/^\[|\]$/g, '');
  const targetPort = Number(targetUrl.port) || 443;
  const poolKey = `${proxyUrl}|${cleanHost}:${targetPort}`;
  const callerClose = String(reqHeaders?.connection || '').toLowerCase() === 'close';

  const attemptHttpsOverProxy = async (allowPooled) => {
    const pooled = (!callerClose && allowPooled) ? acquirePooledProxyTlsSocket(poolKey) : null;
    const tunnelSocket = pooled ? pooled.tunnelSocket : await openProxyTunnel({
      proxyUrl,
      targetHost: cleanHost,
      targetPort,
      timeoutMs: 8000,
      signal,
    });

    return new Promise((resolve, reject) => {
      let settled = false;
      let req = null;
      let tlsSocket = pooled ? pooled.tlsSocket : null;
      let activeRes = null;
      let finished = false;

      tunnelSocket?.setMaxListeners?.(0);
      if (pooled) {
        tlsSocket?.setMaxListeners?.(0);
        tlsSocket.ref?.();
        tunnelSocket.ref?.();
      }

      const onReqTlsError = (err) => fail(err);
      const cleanup = () => {
        if (signal) {
          try { signal.removeEventListener('abort', onAbort); } catch {}
        }
        try { tlsSocket?.removeListener?.('error', onReqTlsError); } catch {}
      };

      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (pooled && !signal?.aborted) {
          err = Object.assign(err instanceof Error ? err : new Error(String(err)), { __pooledSocketStale: true });
        }
        try { req?.destroy(); } catch {}
        try { tlsSocket?.destroy(); } catch {}
        try { tunnelSocket?.destroy(); } catch {}
        reject(err);
      };

      const onAbort = () => {
        const abortErr = new DOMException('The operation was aborted.', 'AbortError');
        if (!settled) {
          fail(abortErr);
          return;
        }
        cleanup();
        try { activeRes?.destroy(abortErr); } catch {}
        try { req?.destroy(abortErr); } catch {}
        try { tlsSocket?.destroy(); } catch {}
        try { tunnelSocket?.destroy(); } catch {}
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      try {
        if (!tlsSocket) {
          tlsSocket = tls.connect({
            socket: tunnelSocket,
            host: cleanHost,
            servername: !net.isIP(cleanHost) ? cleanHost : undefined,
            rejectUnauthorized: true,
          });
          tlsSocket.setMaxListeners?.(0);
        }
        tlsSocket.on('error', onReqTlsError);

        req = https.request({
          host: cleanHost,
          port: targetPort,
          method,
          path: targetUrl.pathname + targetUrl.search,
          headers: {
            host: targetUrl.host,
            connection: 'keep-alive',
            ...reqHeaders,
          },
          createConnection: () => tlsSocket,
        }, (res) => {
          if (settled) {
            res.resume();
            return;
          }
          settled = true;
          const fetchHeaders = incomingHeadersToFetchHeaders(res.headers);
          const status = res.statusCode || 200;
          const isNullBody = method === 'HEAD' || NULL_BODY_STATUSES.has(status);
          const serverClose = /close/i.test(String(res.headers?.connection || ''));
          const finishSockets = (fromEnd = false) => {
            if (finished) return;
            finished = true;
            cleanup();
            const canReuse = fromEnd && !callerClose && !serverClose && !signal?.aborted && (isNullBody || (res.complete && !res.destroyed));
            if (canReuse) {
              releasePooledProxyTlsSocket(poolKey, tlsSocket, tunnelSocket);
            } else {
              try { tlsSocket?.destroy(); } catch {}
              try { tunnelSocket?.destroy(); } catch {}
            }
          };
          let bodyStream = null;
          if (isNullBody) {
            res.resume();
            finishSockets(true);
          } else {
            activeRes = res;
            bodyStream = Readable.toWeb(res);
            res.once('end', () => finishSockets(true));
            res.once('close', () => finishSockets(false));
          }
          if (signal?.aborted && !isNullBody) {
            onAbort();
          }
          const response = new Response(bodyStream, {
            status,
            statusText: res.statusMessage || '',
            headers: fetchHeaders,
          });
          resolve(response);
        });
        req.on('error', (err) => fail(err));
        if (bodyBuf) req.write(bodyBuf);
        req.end();
      } catch (err) {
        fail(err);
      }
    });
  };

  try {
    return await attemptHttpsOverProxy(true);
  } catch (err) {
    if (err?.__pooledSocketStale && !signal?.aborted) {
      return attemptHttpsOverProxy(false);
    }
    throw err;
  }
}

function stripSensitiveCrossOriginHeaders(headersObj) {
  if (!headersObj || typeof headersObj !== 'object') return {};
  const next = {};
  for (const [k, v] of Object.entries(headersObj)) {
    const lk = k.toLowerCase();
    if (lk === 'authorization' || lk === 'cookie' || lk === 'proxy-authorization') continue;
    next[k] = v;
  }
  return next;
}

export function isLocalProxyUnreachableError(err) {
  if (!err || err.isProxyConnectError !== true) return false;
  const code = String(err.code || err.cause?.code || '').trim().toUpperCase();
  return code === 'ECONNREFUSED' || code === 'ENETUNREACH' || code === 'EHOSTUNREACH' || code === 'EADDRNOTAVAIL';
}

function isTransientProxyTunnelError(err) {
  if (!err || isLocalProxyUnreachableError(err)) return false;
  const name = String(err.name || '');
  if (name === 'AbortError' || name === 'TimeoutError') return false;
  const code = String(err.code || err.cause?.code || '').trim().toUpperCase();
  if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'ETIMEDOUT' || code === 'UND_ERR_SOCKET') {
    return true;
  }
  const msg = `${String(err.message || '')} ${String(err.cause?.message || '')}`;
  return /socket hang up|ECONNRESET|unexpected end of file|连接代理超时|代理 CONNECT 握手失败 \(HTTP 50[234]\)/i.test(msg);
}

/**
 * 代理感知 Fetch：
 * - 若命中本地回环/内网/NO_PROXY 或未开启系统代理，直接走原生 `fetch`；
 * - 若开启系统代理（含 Windows 注册表 / macOS scutil / 环境变量），自动经代理转发；
 * - 若代理隧道发生瞬时抖动（如 ECONNRESET / 502 / CONNECT 超时），清理连接池后仍走代理重试 1 次，绝不盲目回退被墙直连；
 * - 仅当本机代理端口本身拒绝连接（ECONNREFUSED，即代理软件已退出但系统代理开关未关）时，才平滑回退原生 `fetch`。
 */
export async function proxyAwareFetch(
  inputUrl,
  init = {},
  {
    proxyUrl: explicitProxyUrl = '',
    noProxy: explicitNoProxy = null,
    fallbackDirect = true,
    directFetch = fetch,
  } = {},
) {
  let currentUrl;
  try {
    currentUrl = inputUrl instanceof URL ? new URL(inputUrl.toString()) : new URL(String(inputUrl || '').trim());
  } catch {
    return directFetch(inputUrl, init);
  }

  let activeProxyUrl = '';
  let activeNoProxy = DEFAULT_NO_PROXY_LIST;
  if (explicitProxyUrl) {
    activeProxyUrl = parseWindowsProxyServer(explicitProxyUrl);
    activeNoProxy = explicitNoProxy ? mergeNoProxyLists(DEFAULT_NO_PROXY_LIST, explicitNoProxy) : DEFAULT_NO_PROXY_LIST;
  } else {
    const detected = detectSystemProxy();
    activeProxyUrl = detected.proxyUrl;
    activeNoProxy = explicitNoProxy
      ? mergeNoProxyLists(detected.noProxy, explicitNoProxy)
      : detected.noProxy;
  }

  if (!activeProxyUrl || shouldBypassProxy(currentUrl, activeNoProxy)) {
    return directFetch(currentUrl.toString(), init);
  }

  const redirectMode = String(init?.redirect || 'follow').toLowerCase();
  let curInit = { ...(init || {}) };
  let hops = 0;

  while (true) {
    let res;
    try {
      res = await sendSingleProxiedHttpRequest(currentUrl, curInit, activeProxyUrl);
    } catch (err) {
      if (!curInit?.signal?.aborted && isTransientProxyTunnelError(err)) {
        clearProxyTunnelPool();
        await new Promise((r) => setTimeout(r, 250));
        if (!curInit?.signal?.aborted) {
          try {
            res = await sendSingleProxiedHttpRequest(currentUrl, curInit, activeProxyUrl);
          } catch (retryErr) {
            if (fallbackDirect && isLocalProxyUnreachableError(retryErr) && !curInit?.signal?.aborted) {
              return directFetch(currentUrl.toString(), curInit);
            }
            throw retryErr;
          }
        } else {
          throw err;
        }
      } else if (fallbackDirect && isLocalProxyUnreachableError(err) && !curInit?.signal?.aborted) {
        return directFetch(currentUrl.toString(), curInit);
      } else {
        throw err;
      }
    }

    if (!REDIRECT_STATUSES.has(res.status)) {
      return res;
    }

    if (redirectMode === 'manual') return res;
    if (redirectMode === 'error') {
      try { await res.body?.cancel(); } catch {}
      throw new TypeError(`Unexpected redirect (${res.status}) for ${currentUrl.toString()}`);
    }

    const location = res.headers.get('location');
    if (!location) return res;
    if (hops >= 5) {
      try { await res.body?.cancel(); } catch {}
      throw new TypeError('redirect count exceeded');
    }
    hops += 1;

    try { await res.body?.cancel(); } catch {}
    const nextUrl = new URL(location, currentUrl);
    if (nextUrl.origin !== currentUrl.origin) {
      curInit = {
        ...curInit,
        headers: stripSensitiveCrossOriginHeaders(normalizeInitHeaders(curInit.headers)),
      };
    }
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && String(curInit.method || 'GET').toUpperCase() === 'POST')) {
      curInit = {
        ...curInit,
        method: 'GET',
        body: undefined,
      };
    }
    currentUrl = nextUrl;
    if (shouldBypassProxy(currentUrl, activeNoProxy)) {
      return directFetch(currentUrl.toString(), curInit);
    }
  }
}
