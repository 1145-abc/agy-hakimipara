/**
 * 本地回环 Token 鉴权独立 Web UI HTTP 服务器 (src/web/ui-server.mjs)
 */
import crypto from 'node:crypto';
import http from 'node:http';
import { sendFarmPhotoToOwnerQq } from '../delivery/onebot-photo.mjs';
import { createFarmUiController } from './ui-controller.mjs';
import { renderInteractiveFarmHtml } from './ui-html.mjs';
import { getFarmUiAssetBuffer } from './ui-assets.mjs';

const MAX_BODY_BYTES = 64 * 1024;

function isLoopbackHostHeader(rawHost) {
  const host = String(rawHost || '').trim().toLowerCase();
  if (!host) return true;
  return /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(host);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(new Error('JSON 请求体必须是对象'));
        }
        resolve(parsed);
      } catch {
        reject(new Error('JSON 格式无效'));
      }
    });
    req.on('error', reject);
  });
}

export function createFarmUiServer({
  storage,
  getConfig = () => ({}),
  sendPhotoImpl = sendFarmPhotoToOwnerQq,
  nowFn = () => Date.now(),
  log = () => {},
} = {}) {
  const token = crypto.randomBytes(24).toString('hex');
  const controller = createFarmUiController({ storage, getConfig, sendPhotoImpl, nowFn });
  let server = null;
  let boundPort = 0;
  let startPromise = null;

  function checkToken(req, url) {
    const headerToken = String(req.headers['x-catfarm-token'] || '').trim();
    const queryToken = String(url.searchParams.get('token') || '').trim();
    return headerToken === token || queryToken === token;
  }

  function sendJson(res, status, data) {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(data));
  }

  async function handleRequest(req, res) {
    if (!isLoopbackHostHeader(req.headers.host)) {
      sendJson(res, 403, { ok: false, error: 'Forbidden host' });
      return;
    }
    const url = new URL(req.url || '/', 'http://127.0.0.1');

    if (req.method === 'GET' && url.pathname.startsWith('/assets/')) {
      const fileName = url.pathname.slice('/assets/'.length);
      const buf = getFarmUiAssetBuffer(fileName);
      if (!buf) {
        sendJson(res, 404, { ok: false, error: 'Asset not found' });
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'image/webp',
        'Content-Length': String(buf.length),
        'Cache-Control': 'public, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(buf);
      return;
    }

    if (!checkToken(req, url)) {
      if (url.pathname === '/') {
        res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<h3>401 Unauthorized · 请通过 AGY哈基米控制台「猫猫农场」引导链接打开页面</h3>');
      } else {
        sendJson(res, 401, { ok: false, error: 'Unauthorized' });
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/') {
      const embedded = url.searchParams.get('embed') === '1';
      const html = renderInteractiveFarmHtml({ token, embedded });
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "frame-ancestors 'self' sidecar: plugin: vscode-webview: file: http://127.0.0.1:* http://localhost:*;",
      });
      res.end(html);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/state') {
      sendJson(res, 200, controller.getStatePayload());
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/action') {
      const body = await readJsonBody(req);
      sendJson(res, 200, controller.runAction(body, null, { source: 'web' }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/poster.png') {
      const rendered = controller.getPosterPng();
      if (!rendered.pngBuffer) {
        const svgRaw = Buffer.from(rendered.dataUrl.split(',')[1] || '', 'base64');
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Content-Length': String(svgRaw.length),
          'Cache-Control': 'no-store',
        });
        res.end(svgRaw);
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Content-Length': String(rendered.pngBuffer.length),
        'Cache-Control': 'no-store',
      });
      res.end(rendered.pngBuffer);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/send-photo') {
      const body = await readJsonBody(req);
      const resSend = await controller.sendPhotoToQq(body.ownerQq);
      sendJson(res, resSend.status || 200, resSend);
      return;
    }

    sendJson(res, 404, { ok: false, error: 'Not Found' });
  }

  async function tryListen(port) {
    return new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        void handleRequest(req, res).catch((err) => {
          log?.(`[cat-farm-ui] 请求异常: ${err?.message || err}`);
          if (!res.headersSent) sendJson(res, 500, { ok: false, error: err?.message || 'Internal Error' });
        });
      });
      srv.on('error', reject);
      srv.listen(port, '127.0.0.1', () => {
        srv.unref();
        const addr = srv.address();
        resolve({ srv, port: Number(addr?.port || port) });
      });
    });
  }

  async function ensureStarted({ preferredPort = 3188 } = {}) {
    if (server && boundPort > 0) {
      return {
        ok: true,
        port: boundPort,
        token,
        baseUrl: `http://127.0.0.1:${boundPort}`,
        url: `http://127.0.0.1:${boundPort}/?token=${token}`,
        embedUrl: `http://127.0.0.1:${boundPort}/?token=${token}&embed=1`,
      };
    }
    if (startPromise) return startPromise;

    startPromise = (async () => {
      const basePort = Math.max(0, Math.min(65535, Math.floor(Number(preferredPort) || 0)));
      const candidates = basePort > 0
        ? [...Array.from({ length: 11 }, (_, i) => basePort + i).filter((p) => p <= 65535), 0]
        : [0];

      let lastErr = null;
      for (const candidate of candidates) {
        try {
          const { srv, port } = await tryListen(candidate);
          server = srv;
          boundPort = port;
          return {
            ok: true,
            port,
            token,
            baseUrl: `http://127.0.0.1:${port}`,
            url: `http://127.0.0.1:${port}/?token=${token}`,
            embedUrl: `http://127.0.0.1:${port}/?token=${token}&embed=1`,
          };
        } catch (err) {
          lastErr = err;
          if (err?.code !== 'EADDRINUSE' && err?.code !== 'EACCES') break;
        }
      }
      throw lastErr || new Error('无法启动猫猫农场互动 UI 服务');
    })();

    try {
      return await startPromise;
    } finally {
      startPromise = null;
    }
  }

  async function close() {
    if (!server) return;
    const s = server;
    server = null;
    boundPort = 0;
    await new Promise((resolve) => s.close(() => resolve()));
  }

  return {
    controller,
    ensureStarted,
    close,
    getInfo: () => ({
      running: Boolean(server && boundPort),
      port: boundPort,
      url: boundPort ? `http://127.0.0.1:${boundPort}/?token=${token}` : '',
      embedUrl: boundPort ? `http://127.0.0.1:${boundPort}/?token=${token}&embed=1` : '',
    }),
  };
}
