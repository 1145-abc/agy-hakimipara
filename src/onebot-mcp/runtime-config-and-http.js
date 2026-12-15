/**
 * OneBot MCP 运行时配置 mtimeMs:size 零读盘缓存与本地桥接 HTTP Keep-Alive 通信层
 * (src/onebot-mcp/runtime-config-and-http.js)
 *
 * 解决痛点：
 * 1. 消除每次 qq_send_message 等 MCP 工具调用时对 config.json、console-token、
 *    contacts-cache.json、wechat-id-map.json 的 4~6 次重复同步 readFileSync + JSON.parse；
 * 2. 当磁盘文件被控制台或外部编辑器修改时，statSync (mtimeMs + size) 指纹变化立即 0 延迟热失效；
 * 3. 使用持久化 http.Agent({ keepAlive: true }) 复用本地 127.0.0.1:3120 TCP 连接，降低工具往返延迟。
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const jsonFileCache = new Map();
const textFileCache = new Map();

const bridgeKeepAliveAgent = new http.Agent({
  keepAlive: true,
  maxSockets: 16,
  maxFreeSockets: 8,
  keepAliveMsecs: 30_000,
});

export function readJsonFileStatCached(filePath, fallback = {}) {
  try {
    const st = fs.statSync(filePath, { throwIfNoEntry: false });
    if (!st || !st.isFile()) {
      jsonFileCache.delete(filePath);
      return fallback;
    }
    const sig = `${st.mtimeMs}:${st.size}:${st.ino}`;
    const hit = jsonFileCache.get(filePath);
    if (hit && hit.sig === sig) {
      return hit.value;
    }
    let text = fs.readFileSync(filePath, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const parsed = JSON.parse(text);
    jsonFileCache.set(filePath, { sig, value: parsed });
    return parsed;
  } catch {
    return fallback;
  }
}

export function readTextFileStatCached(filePath, fallback = '') {
  try {
    const st = fs.statSync(filePath, { throwIfNoEntry: false });
    if (!st || !st.isFile()) {
      textFileCache.delete(filePath);
      return fallback;
    }
    const sig = `${st.mtimeMs}:${st.size}:${st.ino}`;
    const hit = textFileCache.get(filePath);
    if (hit && hit.sig === sig) {
      return hit.value;
    }
    const val = fs.readFileSync(filePath, 'utf8').trim();
    textFileCache.set(filePath, { sig, value: val });
    return val;
  } catch {
    return fallback;
  }
}

export function errorText(value, fallback) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (value && typeof value === 'object') {
    try {
      const text = JSON.stringify(value);
      if (text && text !== '{}') return text.slice(0, 500);
    } catch {}
    const message = value.message ?? value.msg ?? value.error;
    if (typeof message === 'string' && message.trim()) return message.trim().slice(0, 500);
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return fallback;
}

export function createMcpRuntimeHttp({
  rootDir,
  rawSelfKeyEnv = '',
  boundAgentTokenEnv = '',
}) {
  const configPath = path.join(rootDir, 'config.json');
  const consoleTokenPath = path.join(rootDir, 'state', 'console-token');
  const desktopTokenPath = path.join(rootDir, 'state', 'desktop-owner-token');
  const contactsCachePath = path.join(rootDir, 'state', 'contacts-cache.json');
  const wechatIdMapPath = path.join(rootDir, 'state', 'wechat-id-map.json');

  function getConfig() {
    return readJsonFileStatCached(configPath, {});
  }

  function resolveOwnerWechatUidForMcp(c = getConfig()) {
    const raw = String(c?.wechat?.ownerWechatId ?? '')
      .trim()
      .replace(/^wechat:(?:private:)?/i, '')
      .replace(/^private:/i, '')
      .trim();
    if (!raw) return '';
    if (/^\d+$/.test(raw)) return raw;
    const contacts = readJsonFileStatCached(contactsCachePath, null);
    const friends = Array.isArray(contacts?.friends) ? contacts.friends : [];
    const hit = friends.find((f) => f && (!f.platform || f.platform === 'wechat') && (
      f.rawId === raw || f.wxid === raw || String(f.id ?? f.user_id ?? '') === raw || f.remark === raw || f.nickname === raw
    ));
    const mapped = hit ? String(hit.id ?? hit.user_id ?? '').trim() : '';
    if (/^\d+$/.test(mapped)) return mapped;

    const idMapRaw = readJsonFileStatCached(wechatIdMapPath, null);
    const entries = idMapRaw?.entries && typeof idMapRaw.entries === 'object' ? idMapRaw.entries : idMapRaw;
    if (entries && typeof entries === 'object') {
      for (const dk of [raw, `u:${raw}`]) {
        const e = entries[dk];
        if (e && e.is_group !== true && !String(dk).startsWith('g:') && /^\d+$/.test(String(e.id ?? ''))) return String(e.id);
      }
      for (const [k, e] of Object.entries(entries)) {
        if (!e || e.is_group === true || String(k).startsWith('g:')) continue;
        if (/^\d+$/.test(String(e.id ?? '')) && (e.wxid === raw || e.raw_id === raw || e.rawId === raw || e.name === raw)) return String(e.id);
      }
    }
    return '';
  }

  function getAccess() {
    const c = getConfig();
    const owner = c.ownerQQ != null && String(c.ownerQQ).trim() !== '' ? String(c.ownerQQ).trim() : '';
    const ownerWx = resolveOwnerWechatUidForMcp(c);
    const allowPrivate = (c.allow?.private ?? []).map(String);
    if (owner && !allowPrivate.includes(owner)) allowPrivate.push(owner);
    if (ownerWx && !allowPrivate.includes(`wechat:private:${ownerWx}`)) allowPrivate.push(`wechat:private:${ownerWx}`);
    return {
      allowGroups: (c.allow?.groups ?? []).map(String),
      allowPrivate,
      denyGroups: (c.deny?.groups ?? []).map(String),
      denyPrivate: (c.deny?.private ?? []).map(String),
      allowAllWhenEmpty: c.allowAllWhenEmpty === true,
    };
  }

  function getOneBotConfig() {
    const c = getConfig();
    const ob = c.onebot ?? {};
    return {
      httpUrl: String(ob.httpUrl ?? '').trim().replace(/\/+$/, ''),
      token: String(ob.accessToken ?? '').trim(),
    };
  }

  function agentApiBase() {
    const port = Number(getConfig().consolePort) || 3120;
    return `http://127.0.0.1:${port}`;
  }

  function readConsoleToken() {
    const c = getConfig();
    const configured = String(c.consoleToken ?? '').trim();
    if (/^[A-Za-z0-9_-]{16,128}$/.test(configured)) return configured;
    return readTextFileStatCached(consoleTokenPath, '');
  }

  function readDesktopOwnerToken() {
    if (rawSelfKeyEnv || boundAgentTokenEnv) return '';
    return readTextFileStatCached(desktopTokenPath, '');
  }

  function desktopOwnerHeaders() {
    const desktopToken = readDesktopOwnerToken();
    return desktopToken ? { 'x-desktop-token': desktopToken } : {};
  }

  function agentHeaders(extra = {}) {
    const consoleToken = readConsoleToken();
    const extraObj = extra && typeof extra === 'object' ? { ...extra } : {};
    const explicitAgentTok = String(extraObj['x-agent-token'] ?? '').trim();
    const effectiveAgentTok = explicitAgentTok || (rawSelfKeyEnv ? boundAgentTokenEnv : '');
    const headers = {
      'content-type': 'application/json',
      ...(consoleToken ? { 'x-console-token': consoleToken } : {}),
      ...(rawSelfKeyEnv ? { 'x-agent-self-key': rawSelfKeyEnv } : {}),
      ...extraObj,
      ...(effectiveAgentTok && !explicitAgentTok ? { 'x-agent-token': effectiveAgentTok } : {}),
      'x-agent-call': '1',
    };
    return headers;
  }

  function requestBridgeHttp(apiPath, init = {}, { maxBytes = 12 * 1024 * 1024, useKeepAlive = true, timeoutLabel = '请求' } = {}) {
    const timeoutMs = Math.max(500, Number(init.timeoutMs) || 15000);
    const url = new URL(`${agentApiBase()}${apiPath}`);
    const hasBody = init.body !== undefined && init.body !== null;
    const bodyBuf = hasBody
      ? (Buffer.isBuffer(init.body) ? init.body : Buffer.from(String(init.body), 'utf8'))
      : null;
    const method = init.method || (hasBody ? 'POST' : 'GET');
    const headers = agentHeaders(init.headers);
    if (bodyBuf) {
      headers['content-length'] = bodyBuf.byteLength;
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      let req;
      let res;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(value);
      };
      const timer = setTimeout(() => {
        const error = new Error(`${timeoutLabel}超时（${Math.round(timeoutMs / 1000)}s）`);
        finish(error);
        req?.destroy(error);
        res?.destroy();
      }, timeoutMs);
      timer.unref?.();
      try {
        req = http.request({
          hostname: url.hostname,
          port: url.port || 80,
          path: url.pathname + url.search,
          method,
          headers,
          agent: useKeepAlive ? bridgeKeepAliveAgent : false,
          timeout: 0,
        }, (response) => {
          res = response;
          const chunks = [];
          let size = 0;
          response.on('data', (chunk) => {
            if (settled) return;
            size += chunk.length;
            if (size > maxBytes) {
              finish(new Error(`${timeoutLabel}响应体过大，已中止`));
              response.destroy();
              return;
            }
            chunks.push(chunk);
          });
          response.on('error', (error) => finish(error));
          response.on('aborted', () => finish(new Error(`${timeoutLabel}响应中断`)));
          response.on('close', () => { if (!response.complete) finish(new Error(`${timeoutLabel}响应中断`)); });
          response.on('end', () => {
            if (settled) return;
            let parsed = null;
            try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { parsed = null; }
            const status = response.statusCode || 0;
            if (status < 200 || status >= 300) {
              finish(new Error(errorText(parsed?.error, `桥接 API HTTP ${status}`)));
              return;
            }
            if (parsed && typeof parsed === 'object' && parsed.ok === false) {
              finish(new Error(errorText(parsed.error, '桥接 API 返回 ok:false（未说明原因）')));
              return;
            }
            finish(null, parsed);
          });
        });
        req.on('error', (error) => finish(error));
        if (bodyBuf) req.end(bodyBuf);
        else req.end();
      } catch (error) {
        finish(error);
        req?.destroy();
      }
    });
  }

  function agentApi(apiPath, init = {}) {
    return requestBridgeHttp(apiPath, init, { maxBytes: 16 * 1024 * 1024, useKeepAlive: true, timeoutLabel: '桥接请求' });
  }

  function agentApiLongPoll(apiPath, init = {}) {
    return requestBridgeHttp(apiPath, init, { maxBytes: 4 * 1024 * 1024, useKeepAlive: false, timeoutLabel: '等待' });
  }

  async function onebot(action, params = {}) {
    const consoleToken = readConsoleToken();
    if (consoleToken) {
      try {
        const proxyBody = await requestBridgeHttp('/api/onebot/proxy', {
          method: 'POST',
          headers: { 'x-console-token': consoleToken },
          body: JSON.stringify({ action, params }),
          timeoutMs: 15000,
        });
        if (proxyBody?.ok) return proxyBody.data;
      } catch (proxyErr) {
        if (!getOneBotConfig().httpUrl) throw proxyErr;
      }
    }

    const { httpUrl, token } = getOneBotConfig();
    if (!httpUrl) {
      throw new Error(`OneBot 尚未连接（无法执行 ${action}），请在控制台「机器人接入」页检查连接状态`);
    }
    const res = await fetch(`${httpUrl}/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      const hint = res.status === 426 ? '；HTTP 426 通常表示 httpUrl 指向了 WebSocket 端口，请检查 config.json 的 onebot.httpUrl' : '';
      throw new Error(`HTTP ${res.status}${hint}`);
    }
    const body = await res.json();
    if (body.status !== 'ok' || body.retcode !== 0) {
      throw new Error(`OneBot ${action} 失败: retcode=${body.retcode} ${body.wording ?? ''}`);
    }
    return body.data;
  }

  function getStatCacheSizes() {
    return { jsonFiles: jsonFileCache.size, textFiles: textFileCache.size };
  }

  return {
    getConfig,
    resolveOwnerWechatUidForMcp,
    getAccess,
    getOneBotConfig,
    agentApiBase,
    readConsoleToken,
    readDesktopOwnerToken,
    desktopOwnerHeaders,
    agentHeaders,
    agentApi,
    agentApiLongPoll,
    onebot,
    getStatCacheSizes,
  };
}
