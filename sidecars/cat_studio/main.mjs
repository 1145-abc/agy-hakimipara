#!/usr/bin/env node
/**
 * Antigravity 客户端永不退出型无状态 Sidecar 代理守护壳 (sidecars/cat_studio/main.mjs)
 *
 * 核心稳定性与安全边界设计：
 * 1. 本进程在 `ANTIGRAVITY_SIDECAR_WEB_PORT` 上常驻运行轻量级无状态 HTTP/SSE 反向代理，
 *    自身不争抢 `bridge.lock`、不退出进程，保证客户端分配的 `plugin://` 网关端口在整个生命周期恒定不变；
 * 2. Host 白名单校验阻断 DNS Rebinding；严格 Origin 白名单禁止任意站点跨域或内网探测；
 * 3. `GET /` 静态壳绝不在 HTML 中回吐明文 `consoleToken` 或 `sidecarToken`；所有 API 请求强制校验高熵 Sidecar/控制台令牌；
 * 4. 在后台自动监控并托管真正的桥接服务子进程 (`src/bridge.js`, 默认监听 `127.0.0.1:3120`)。
 */

import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CODE_ROOT, ensureRuntimeInitialized, resolveDataDir, resolveNodeRuntimeExecutable } from '../../src/runtime-paths.js';
import { readConsoleHtmlCached } from '../../src/console-template-assembler.js';
import {
  clearSidecarGuardianStamp,
  computeBridgeCodeFingerprint,
  evaluateSidecarBootBridgeAction,
  isVerifiedBridgeLockPid,
  probeBridgeVersionInfo,
  readLiveSidecarGuardian,
  recycleRunningBridge,
  writeSidecarGuardianStamp,
} from '../../src/bridge-lifecycle.js';

function readBridgePort() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(resolveDataDir(), 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
    const p = Number(cfg?.consolePort);
    if (Number.isInteger(p) && p > 0) return p;
  } catch {}
  return 3120;
}

function readConsoleToken() {
  const curDir = resolveDataDir();
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(curDir, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
    const explicit = String(cfg?.consoleToken || '').trim();
    if (/^[A-Za-z0-9_-]{16,128}$/.test(explicit)) return explicit;
  } catch {}
  try {
    return fs.readFileSync(path.join(curDir, 'state', 'console-token'), 'utf8').trim();
  } catch {
    return '';
  }
}

export function isLiveSelfUpdateLock(codeRoot, nowMs = Date.now(), staleMs = 5 * 60_000) {
  if (!codeRoot) return false;
  const lockPath = path.join(codeRoot, '.self-update.lock');
  if (!fs.existsSync(lockPath)) return false;
  try {
    const raw = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    const startedAt = Number(raw?.startedAt || 0);
    const pid = Number(raw?.pid || 0);
    if (startedAt > 0 && nowMs - startedAt >= staleMs) return false;
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        return err?.code === 'EPERM';
      }
    }
    const st = fs.statSync(lockPath);
    return nowMs - st.mtimeMs < staleMs;
  } catch {
    try {
      const st = fs.statSync(lockPath);
      return nowMs - st.mtimeMs < staleMs;
    } catch {
      return false;
    }
  }
}

function isTcpPortOpen(port, timeoutMs = 350) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: '127.0.0.1', port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.on('connect', () => finish(true));
    sock.on('timeout', () => finish(false));
    sock.on('error', () => finish(false));
  });
}

function safeTokenEq(expected, provided) {
  const a = Buffer.from(String(expected || ''), 'utf8');
  const b = Buffer.from(String(provided || ''), 'utf8');
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

function readCookieValue(req, name) {
  const raw = String(req?.headers?.cookie || '');
  if (!raw) return '';
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return part.slice(eq + 1).trim();
      }
    }
  }
  return '';
}

/**
 * 校验 Host 头是否属于本机回环或 Antigravity 插件 Sidecar 网关域名，防 DNS Rebinding。
 */
export function isAllowedSidecarHost(hostHeader, expectedPort = 0) {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (!raw) return false;
  if (/^agy-hakimipara--cat_studio(?:-\d+)?$/i.test(raw)) return true;
  const portPart = expectedPort > 0 ? `:${Number(expectedPort)}` : '(?::\\d+)?';
  const hostRe = new RegExp(`^(?:127\\.0\\.0\\.1|localhost|\\[::1\\])${portPart}$`, 'i');
  return hostRe.test(raw);
}

/**
 * 校验 Origin 是否属于受信任的 Antigravity 宿主上下文或本机精确监听端口，禁止任意外站反射 CORS。
 */
export function isAllowedSidecarOrigin(originHeader, sidecarPort = 0, bridgePort = 0) {
  const raw = String(originHeader || '').trim();
  if (!raw) return true;
  if (raw === 'null') return false;
  if (/^(?:plugin:\/\/agy-hakimipara(?:--|$|[/:])|vscode-webview:\/\/[a-z0-9._-]+$)/i.test(raw)) {
    return true;
  }
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) return false;
    const p = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    return (sidecarPort > 0 && p === Number(sidecarPort))
      || (bridgePort > 0 && p === Number(bridgePort));
  } catch {
    return false;
  }
}

const PRELOAD_SHIM = `(function(){var p=new URLSearchParams(window.location.search);var tok=p.get('token')||'';var cid=p.get('conversationId')||'';if(!window.sidecar){window.sidecar={conversationId:cid,fetch:function(u,o){var init=Object.assign({},o||{});var h=new Headers(init.headers||{});if(tok&&!h.has('X-Sidecar-Token'))h.set('X-Sidecar-Token',tok);if(init.body&&typeof init.body==='string'&&!h.has('Content-Type'))h.set('Content-Type','application/json');init.headers=h;return window.fetch(u,init);}};}})();`;

const BASE_SECURITY_HEADERS = Object.freeze({
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'self' data: blob:; img-src 'self' data: blob: https: http:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'self' plugin: vscode-webview: file: http://127.0.0.1:* http://localhost:*;",
});

/**
 * 构建带完整 Host/Origin/Token 纵深防线的 Sidecar HTTP 请求处理器（支持单测注入依赖）。
 */
export function createSidecarRequestHandler({
  sidecarPort = 0,
  sidecarToken = '',
  codeRoot = CODE_ROOT,
  readBridgePortFn = readBridgePort,
  readConsoleTokenFn = readConsoleToken,
  ensureBackendAliveFn = async () => readBridgePortFn(),
} = {}) {
  const effectiveSidecarToken = String(sidecarToken || '').trim() || crypto.randomBytes(24).toString('hex');

  const handler = async (req, res) => {
    const basePort = sidecarPort || Number(readBridgePortFn()) || 3120;
    let urlObj;
    try {
      urlObj = new URL(req.url || '/', `http://127.0.0.1:${basePort}`);
    } catch {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', ...BASE_SECURITY_HEADERS });
      res.end(JSON.stringify({ ok: false, error: '无效的请求地址' }));
      return;
    }
    const pathname = urlObj.pathname;

    // 1. Host 头校验（防 DNS Rebinding）
    if (!isAllowedSidecarHost(req.headers.host, sidecarPort)) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', ...BASE_SECURITY_HEADERS });
      res.end(JSON.stringify({ ok: false, error: 'Host 头不被允许：拒绝非本机回环访问' }));
      return;
    }

    // 2. Origin 白名单校验（禁止任意外站 CORS 反射与 Private Network Access）
    const reqOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    const isWallpaperWebSiteReq = (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS')
      && /^\/api\/ui-prefs\/wallpaper\/web-site\/[0-9a-f]{48}(?:\/|$)/i.test(pathname);
    const currentBridgePort = Number(readBridgePortFn()) || 3120;
    if (reqOrigin && !isAllowedSidecarOrigin(reqOrigin, sidecarPort, currentBridgePort) && !(isWallpaperWebSiteReq && reqOrigin === 'null')) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', ...BASE_SECURITY_HEADERS });
      res.end(JSON.stringify({ ok: false, error: 'Origin 不在 Sidecar 允许白名单内' }));
      return;
    }

    const trustedCorsHeaders = {};
    if (reqOrigin && !(isWallpaperWebSiteReq && reqOrigin === 'null')) {
      trustedCorsHeaders['access-control-allow-origin'] = reqOrigin;
      trustedCorsHeaders.vary = 'Origin';
    }

    if (req.method === 'OPTIONS') {
      if (isWallpaperWebSiteReq) {
        res.writeHead(204, {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, HEAD, OPTIONS',
          'access-control-allow-headers': 'Range, Content-Type',
          'x-content-type-options': 'nosniff',
        });
        res.end();
        return;
      }
      const optHeaders = {
        ...BASE_SECURITY_HEADERS,
        ...trustedCorsHeaders,
        'access-control-allow-methods': 'GET, HEAD, POST, PUT, DELETE, OPTIONS',
        'access-control-allow-headers': 'Content-Type, X-Sidecar-Token, X-Console-Token, Cache-Control',
      };
      if (reqOrigin && /^(?:plugin:\/\/|vscode-webview:\/\/)/i.test(reqOrigin)) {
        optHeaders['access-control-allow-private-network'] = 'true';
      }
      res.writeHead(204, optHeaders);
      res.end();
      return;
    }

    if (req.method === 'GET' && pathname === '/preload.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', ...BASE_SECURITY_HEADERS, ...trustedCorsHeaders });
      res.end(PRELOAD_SHIM);
      return;
    }

    if (req.method === 'GET' && (pathname === '/favicon.ico' || pathname === '/apple-touch-icon.png')) {
      res.writeHead(204, BASE_SECURITY_HEADERS);
      res.end();
      return;
    }

    if (req.method === 'GET' && (pathname === '/author-avatar.jpg' || pathname === '/feedback-qq-qr.jpg' || pathname === '/feedback-qq-qr-light.jpg')) {
      const names = pathname === '/feedback-qq-qr-light.jpg'
        ? ['feedback-qq-group-qr-light.jpg', 'feedback-qq-qr-light.jpg']
        : (pathname === '/feedback-qq-qr.jpg' ? ['feedback-qq-group-qr.jpg', 'feedback-qq-qr.jpg'] : ['author-avatar.jpg']);
      const candidates = names.flatMap((n) => [path.join(codeRoot, 'assets', n), path.join(codeRoot, 'public', n)]);
      const hitPath = candidates.find((p) => fs.existsSync(p));
      if (!hitPath) {
        res.writeHead(404, BASE_SECURITY_HEADERS);
        res.end();
        return;
      }
      try {
        const buf = fs.readFileSync(hitPath);
        res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'public, max-age=86400', 'x-content-type-options': 'nosniff' });
        res.end(buf);
      } catch {
        res.writeHead(404, BASE_SECURITY_HEADERS);
        res.end();
      }
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/styles/')) {
      const fileName = pathname.slice(8);
      if (!/^[a-z0-9-]+\.css$/i.test(fileName)) {
        res.writeHead(404, BASE_SECURITY_HEADERS);
        res.end();
        return;
      }
      try {
        const cssBuf = fs.readFileSync(path.join(codeRoot, 'public', 'styles', fileName));
        res.writeHead(200, { 'content-type': 'text/css; charset=utf-8', ...BASE_SECURITY_HEADERS, ...trustedCorsHeaders });
        res.end(cssBuf);
      } catch {
        res.writeHead(404, BASE_SECURITY_HEADERS);
        res.end();
      }
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/views/')) {
      const fileName = pathname.slice(7);
      if (!/^[a-z0-9-]+\.js$/i.test(fileName)) {
        res.writeHead(404, BASE_SECURITY_HEADERS);
        res.end();
        return;
      }
      try {
        const jsBuf = fs.readFileSync(path.join(codeRoot, 'public', 'views', fileName));
        res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', ...BASE_SECURITY_HEADERS, ...trustedCorsHeaders });
        res.end(jsBuf);
      } catch {
        res.writeHead(404, BASE_SECURITY_HEADERS);
        res.end();
      }
      return;
    }

    const bridgePort = Number(await ensureBackendAliveFn()) || 3120;
    const consoleToken = String(readConsoleTokenFn() || '').trim();
    const providedSidecarTok = String(
      req.headers['x-sidecar-token']
      ?? urlObj.searchParams.get('sidecarToken')
      ?? urlObj.searchParams.get('token')
      ?? readCookieValue(req, '__cat_sidecar_tok')
      ?? ''
    ).trim();
    const providedConsoleTok = String(req.headers['x-console-token'] ?? '').trim();

    // 3. 首页静态 HTML 壳：绝不向 HTML 注入明文 consoleToken 或 sidecarToken
    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      try {
        let html = readConsoleHtmlCached(codeRoot);
        const bootPayload = JSON.stringify({
          embedded: true,
          bridgePort,
        }).replace(/</g, '\\u003c');
        const bootScript = `<script src="/preload.js"></script>\n<script>window.__CAT_SIDECAR__=${bootPayload};</script>`;
        html = html.replace('<head>', () => `<head>\n${bootScript}`);
        const htmlHeaders = {
          'content-type': 'text/html; charset=utf-8',
          ...BASE_SECURITY_HEADERS,
          ...trustedCorsHeaders,
        };
        const urlSidecarTok = String(urlObj.searchParams.get('sidecarToken') ?? urlObj.searchParams.get('token') ?? '').trim();
        if (urlSidecarTok && safeTokenEq(effectiveSidecarToken, urlSidecarTok)) {
          htmlHeaders['set-cookie'] = `__cat_sidecar_tok=${encodeURIComponent(effectiveSidecarToken)}; HttpOnly; SameSite=Strict; Path=/`;
        }
        res.writeHead(200, htmlHeaders);
        res.end(html);
      } catch (err) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8', ...BASE_SECURITY_HEADERS });
        res.end('Failed to load console.html: ' + (err?.message || err));
      }
      return;
    }

    // 4. 所有业务接口（含 GET 与 POST）一律强制校验强密钥（Web 壁纸能力隔离静态路径由上游 192-bit 能力令牌校验）
    const isPublicAvatarImg = req.method === 'GET' && pathname === '/api/memory-v2/avatar' && urlObj.searchParams.get('format') !== 'json';
    if (!isPublicAvatarImg && !isWallpaperWebSiteReq) {
      const authPass = safeTokenEq(effectiveSidecarToken, providedSidecarTok)
        || (consoleToken && safeTokenEq(consoleToken, providedConsoleTok));
      if (!authPass) {
        res.writeHead(401, { 'content-type': 'application/json; charset=utf-8', ...BASE_SECURITY_HEADERS, ...trustedCorsHeaders });
        res.end(JSON.stringify({ ok: false, error: '未授权的 Sidecar 请求' }));
        return;
      }
    }

    // 5. 仅通过鉴权后才转发至本地常驻桥接 127.0.0.1:<bridgePort>
    const fwdHeaders = { ...req.headers };
    fwdHeaders.host = `127.0.0.1:${bridgePort}`;
    delete fwdHeaders.origin;
    delete fwdHeaders.cookie;
    if (consoleToken && !isWallpaperWebSiteReq) fwdHeaders['x-console-token'] = consoleToken;

    const upReq = http.request(
      {
        hostname: '127.0.0.1',
        port: bridgePort,
        path: `${pathname}${urlObj.search}`,
        method: req.method,
        headers: fwdHeaders,
        agent: false,
      },
      (upRes) => {
        const outHeaders = { ...upRes.headers };
        delete outHeaders['x-frame-options'];
        if (isWallpaperWebSiteReq) {
          outHeaders['x-content-type-options'] = outHeaders['x-content-type-options'] || 'nosniff';
          outHeaders['referrer-policy'] = outHeaders['referrer-policy'] || 'no-referrer';
          if (!outHeaders['access-control-allow-origin'] && trustedCorsHeaders['access-control-allow-origin']) {
            Object.assign(outHeaders, trustedCorsHeaders);
          }
        } else {
          delete outHeaders['access-control-allow-origin'];
          delete outHeaders['access-control-allow-private-network'];
          Object.assign(outHeaders, BASE_SECURITY_HEADERS, trustedCorsHeaders);
        }
        res.writeHead(upRes.statusCode || 200, outHeaders);
        upRes.pipe(res);
        res.on('close', () => {
          if (!res.writableFinished) {
            try { upRes.destroy(); } catch {}
            try { upReq.destroy(); } catch {}
          }
        });
      },
    );

    const abortUpstream = () => {
      try { upReq.destroy(); } catch {}
    };
    req.on('aborted', abortUpstream);
    res.on('close', () => {
      if (!res.writableFinished) abortUpstream();
    });

    upReq.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json; charset=utf-8', ...BASE_SECURITY_HEADERS, ...trustedCorsHeaders });
        res.end(JSON.stringify({ ok: false, error: `桥接后端启动中，请稍候自动恢复 (${err?.message || err})` }));
      } else {
        try { res.end(); } catch {}
      }
    });

    req.pipe(upReq);
  };

  handler.effectiveSidecarToken = effectiveSidecarToken;
  return handler;
}

function startImmortalSidecarProxy(sidecarPort, sidecarToken) {
  let managedChild = null;
  let shuttingDown = false;
  let bootPromise = null;
  let initialBootPending = true;
  let lastSpawnedFingerprint = '';
  let fastRespawnTimer = null;
  const effectiveToken = String(sidecarToken || '').trim() || crypto.randomBytes(24).toString('hex');

  const stampGuardianIfOwner = () => {
    const stDir = path.join(resolveDataDir(), 'state');
    const cur = readLiveSidecarGuardian(stDir);
    if (!cur.alive || cur.pid === process.pid || (Number(process.ppid) > 1 && cur.ppid === Number(process.ppid))) {
      writeSidecarGuardianStamp(stDir, {
        pid: process.pid,
        ppid: process.ppid,
        codeRoot: CODE_ROOT,
        sidecarPort,
      });
    }
  };
  stampGuardianIfOwner();

  const ensureBackendAlive = async ({ checkDrift = false } = {}) => {
    const port = readBridgePort();
    if (shuttingDown) return port;
    const portOpenNow = await isTcpPortOpen(port);
    if (portOpenNow && !initialBootPending && !checkDrift) return port;
    if (bootPromise) return bootPromise;
    // 新开窗口或已退出的桥接也不能在更新写入期间重启。
    if (isLiveSelfUpdateLock(CODE_ROOT)) return port;

    bootPromise = (async () => {
      try {
        const curDir = resolveDataDir();
        const stDir = path.join(curDir, 'state');
        const diskFp = computeBridgeCodeFingerprint(CODE_ROOT);
        const tok = readConsoleToken();
        if (await isTcpPortOpen(port)) {
          if (initialBootPending) {
            const verInfo = await probeBridgeVersionInfo({ port, consoleToken: tok, timeoutMs: 1400 });
            if (isLiveSelfUpdateLock(CODE_ROOT)) return port;
            initialBootPending = false;
            if (!verInfo || verInfo.ok !== true) {
              const lockCheck = isVerifiedBridgeLockPid(curDir);
              if (!lockCheck.verified && verInfo?.status !== 401 && verInfo?.status !== 403) {
                return port;
              }
              writeSidecarGuardianStamp(stDir, { pid: process.pid, ppid: process.ppid, codeRoot: CODE_ROOT, sidecarPort });
              await recycleRunningBridge({
                port,
                dataDir: curDir,
                consoleToken: tok,
                isPortOpenFn: isTcpPortOpen,
                log: (m) => console.log(`[cat_studio] ${m}`),
              });
            } else {
              let decision = evaluateSidecarBootBridgeAction({
                diskCodeFingerprint: diskFp,
                bridgeVersionInfo: verInfo,
                sidecarPid: process.pid,
                sidecarParentPid: process.ppid,
              });
              if (decision.action === 'keep' && decision.reason === 'peer_window_sidecar_alive') {
                await new Promise((r) => setTimeout(r, 250));
                decision = evaluateSidecarBootBridgeAction({
                  diskCodeFingerprint: diskFp,
                  bridgeVersionInfo: verInfo,
                  sidecarPid: process.pid,
                  sidecarParentPid: process.ppid,
                });
              }
              if (decision.action === 'wait_restarting') {
                for (let i = 0; i < 18; i += 1) {
                  await new Promise((r) => setTimeout(r, 140));
                  if (!(await isTcpPortOpen(port))) break;
                }
              } else if (decision.action === 'recycle') {
                if (isLiveSelfUpdateLock(CODE_ROOT)) {
                  initialBootPending = true;
                  return port;
                }
                console.log(`[cat_studio] 检测到插件重载或旧桥接残留 (${decision.reason})，正在平滑重启 bridge.js…`);
                writeSidecarGuardianStamp(stDir, { pid: process.pid, ppid: process.ppid, codeRoot: CODE_ROOT, sidecarPort });
                await recycleRunningBridge({
                  port,
                  dataDir: curDir,
                  consoleToken: tok,
                  isPortOpenFn: isTcpPortOpen,
                  log: (m) => console.log(`[cat_studio] ${m}`),
                });
              }
            }
          } else if (checkDrift) {
            const installingDeps = fs.existsSync(path.join(CODE_ROOT, '.npm-install.lock'));
            const selfUpdating = isLiveSelfUpdateLock(CODE_ROOT);
            if (!installingDeps && !selfUpdating && managedChild && managedChild.exitCode === null && lastSpawnedFingerprint && diskFp && diskFp !== lastSpawnedFingerprint) {
              console.log('[cat_studio] 检测到磁盘桥接代码指纹更新，正在热重启托管 bridge.js…');
              await recycleRunningBridge({
                port,
                dataDir: curDir,
                consoleToken: tok,
                isPortOpenFn: isTcpPortOpen,
                log: (m) => console.log(`[cat_studio] ${m}`),
              });
            }
          }
          if (await isTcpPortOpen(port)) return port;
        }

        if (shuttingDown || isLiveSelfUpdateLock(CODE_ROOT)) return port;
        initialBootPending = false;
        if (!managedChild || managedChild.exitCode !== null) {
          writeSidecarGuardianStamp(stDir, { pid: process.pid, ppid: process.ppid, codeRoot: CODE_ROOT, sidecarPort });
          const bridgeScript = path.join(CODE_ROOT, 'src', 'bridge.js');
          const nodeRuntime = resolveNodeRuntimeExecutable();
          const child = spawn(nodeRuntime.command, [bridgeScript], {
            cwd: curDir,
            env: {
              ...process.env,
              ...nodeRuntime.env,
              QQ_CAT_DATA_DIR: curDir,
              QQ_CAT_SIDECAR_MODE: '1',
              QQ_CAT_SIDECAR_TOKEN: effectiveToken,
              QQ_CAT_OWNER_KIND: 'sidecar',
              QQ_CAT_OWNER_PID: String(process.pid),
              QQ_CAT_OWNER_PPID: String(process.ppid || 0),
            },
            stdio: ['ignore', 'inherit', 'inherit'],
            windowsHide: true,
          });
          managedChild = child;
          lastSpawnedFingerprint = diskFp;
          child.on('exit', () => {
            if (managedChild === child) managedChild = null;
            if (!shuttingDown && !fastRespawnTimer) {
              fastRespawnTimer = setTimeout(() => {
                fastRespawnTimer = null;
                if (!shuttingDown) void ensureBackendAlive();
              }, 320);
              fastRespawnTimer.unref?.();
            }
          });
        }
        for (let i = 0; i < 30; i += 1) {
          await new Promise((r) => setTimeout(r, 150));
          if (await isTcpPortOpen(port)) return port;
        }
        return port;
      } finally {
        bootPromise = null;
      }
    })();

    return bootPromise;
  };

  for (const stream of [process.stdout, process.stderr]) {
    stream?.on?.('error', (err) => {
      if (err?.code === 'EPIPE' || err?.code === 'ERR_STREAM_DESTROYED') return;
      throw err;
    });
  }

  // 启动时立即确保桥接后端就绪，并每 5 秒后台巡检自愈与宿主存活检测（防孤儿 Sidecar 残留竞争）
  void ensureBackendAlive();
  const isParentDead = () => {
    const ppid = Number(process.ppid);
    if (!Number.isInteger(ppid) || ppid <= 1) return false;
    try {
      process.kill(ppid, 0);
      return false;
    } catch (err) {
      return err?.code === 'ESRCH';
    }
  };
  const watchdog = setInterval(() => {
    if (shuttingDown) return;
    if (isParentDead()) {
      cleanup();
      return;
    }
    if (managedChild && managedChild.exitCode === null) {
      stampGuardianIfOwner();
    }
    void ensureBackendAlive({ checkDrift: true });
  }, 5000);
  watchdog.unref?.();

  const requestHandler = createSidecarRequestHandler({
    sidecarPort,
    sidecarToken: effectiveToken,
    codeRoot: CODE_ROOT,
    readBridgePortFn: readBridgePort,
    readConsoleTokenFn: readConsoleToken,
    ensureBackendAliveFn: () => ensureBackendAlive(),
  });

  const proxyServer = http.createServer(requestHandler);
  proxyServer.listen(sidecarPort, '127.0.0.1', () => {
    console.log(`[cat_studio] Antigravity 客户端常驻内嵌代理已启动：http://127.0.0.1:${sidecarPort} -> 127.0.0.1:${readBridgePort()}`);
  });

  const cleanup = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(watchdog);
    if (fastRespawnTimer) {
      clearTimeout(fastRespawnTimer);
      fastRespawnTimer = null;
    }
    clearSidecarGuardianStamp(path.join(resolveDataDir(), 'state'), process.pid);
    if (managedChild && managedChild.exitCode === null) {
      try { managedChild.kill('SIGTERM'); } catch {}
    }
    try { proxyServer.close(() => process.exit(0)); } catch { process.exit(0); }
    setTimeout(() => process.exit(0), 800).unref?.();
  };

  process.once('SIGINT', cleanup);
  process.once('SIGTERM', cleanup);
  // 注意：Antigravity 客户端启动 HTTP Sidecar 时不会保持 stdin 管道打开（启动即收到 EOF），
  // 宿主存活已由上方 5 秒轮询的 isParentDead() 守护，切勿监听 process.stdin 的 end/close，否则会导致 Sidecar 秒退。
}

const isMainEntry = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMainEntry) {
  ensureRuntimeInitialized(resolveDataDir());

  // 若用户直接将源码克隆至 plugins/agy-hakimipara 而未手动运行 npm install，在后台异步自动补装生产依赖
  const needsDeps = !fs.existsSync(path.join(CODE_ROOT, 'node_modules', '@modelcontextprotocol', 'sdk', 'package.json'))
    || !fs.existsSync(path.join(CODE_ROOT, 'node_modules', 'zod', 'package.json'));
  if (needsDeps && fs.existsSync(path.join(CODE_ROOT, 'package.json'))) {
    const lockFile = path.join(CODE_ROOT, '.npm-install.lock');
    let lockFd = null;
    try {
      let skipLocked = false;
      if (fs.existsSync(lockFile)) {
        try {
          const st = fs.statSync(lockFile);
          if (Date.now() - st.mtimeMs < 180_000) {
            skipLocked = true;
          } else {
            fs.rmSync(lockFile, { force: true });
          }
        } catch {}
      }
      if (!skipLocked) {
        lockFd = fs.openSync(lockFile, 'wx');
        fs.writeFileSync(lockFd, JSON.stringify({ pid: process.pid, startedAt: Date.now() }), 'utf8');
        fs.closeSync(lockFd);
        lockFd = null;

        const clearLock = () => {
          try { fs.rmSync(lockFile, { force: true }); } catch {}
        };
        const installer = process.platform === 'win32'
          ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'npm.cmd install --omit=dev --no-audit --no-fund --ignore-scripts'], {
              cwd: CODE_ROOT,
              stdio: 'ignore',
              windowsHide: true,
            })
          : spawn('npm', ['install', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts'], {
              cwd: CODE_ROOT,
              stdio: 'ignore',
              windowsHide: true,
            });
        installer.on('exit', clearLock);
        installer.on('error', clearLock);
        installer.unref?.();
      }
    } catch {
      if (lockFd !== null) {
        try { fs.closeSync(lockFd); } catch {}
        try { fs.rmSync(lockFile, { force: true }); } catch {}
      }
    }
  }

  const sidecarPortRaw = parseInt(
    process.env.ANTIGRAVITY_SIDECAR_WEB_PORT
      || process.env.ANTIGRAVITY_SIDECAR_PORT
      || process.env.PORT
      || '',
    10,
  );
  const sidecarPort = Number.isFinite(sidecarPortRaw) && sidecarPortRaw > 0 ? sidecarPortRaw : 0;
  const sidecarToken = String(
    process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN
      || process.env.ANTIGRAVITY_SIDECAR_AUTH_TOKEN
      || process.env.ANTIGRAVITY_SIDECAR_WEB_TOKEN
      || '',
  ).trim();

  if (!sidecarPort) {
    await import('../../src/bridge.js');
  } else {
    startImmortalSidecarProxy(sidecarPort, sidecarToken);
  }
}
