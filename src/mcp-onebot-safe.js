// 安全版 QQ OneBot MCP server（stdio）。由 Antigravity CLI 隔离沙箱加载。
//
// 安全设计：
// - 只暴露聊天所需的**安全动作子集**（查状态/查群/查消息/发消息），
//   不暴露任何管理类动作（禁言、踢人、改群设置、文件上传下载等）。
// - 发送类工具强制校验白名单：目标群/私聊必须命中 config.json 的
//   allow.groups / allow.private，否则拒绝 —— agent 只能往被允许的地方发消息。
// - 所有调用走 OneBot HTTP API（httpUrl + accessToken）。
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
// 出站文本的敏感信息拦截**统一由桥接负责**（bridge.js 的 auditAndSend / 各发送端点的
// SENSITIVE_RE 校验）：所有 QQ 发送都经由桥接 HTTP API，因此 MCP 侧不再重复实现一遍。
// 这里 import 只用于「出站审计口径一致」的说明，不在 MCP 内做拦截——
// 在 MCP 里拦会连「安全拒绝理由」都拿不到，反而让模型无法把话说清楚。
import { SENSITIVE_RE } from './sensitive.js';
import { serializeModelData } from './qq-model-view.js';
import { resolveDataDir } from './runtime-paths.js';

const ROOT = resolveDataDir();

// ── 会话绑定（SELF_KEY）──────────────────────────────────────────────────────
//
// 桥接为每个 QQ 会话派生一个 MCP 进程，spawn 时注入 `QQ_BRIDGE_SELF_KEY=<该会话 key>`。
// 这个值**不由模型决定**（模型既看不到也改不了），因此可以当作可信身份。
//
// 为什么必须有这道门：MCP 协议里没有「这次调用来自哪个会话」的字段，所有带 `key`
// 参数的工具本来只能按**模型给的 key** 去解析会话令牌 —— 模型（或被注入的群友文本）
// 只要把 key 换成别的群号，就能读到那个群的会话状态。有了 SELF_KEY，凡带 key 的调用
// 都先与它比对，不一致一律拒绝。
//
// 未注入 SELF_KEY 时（例如手动直跑本文件调试）**保持既有行为**，不因为缺少这个
// 环境变量而把整个 MCP 变成不可用 —— 那样会让部署升级变成一次硬故障。
const RAW_SELF_KEY_ENV = String(process.env.QQ_BRIDGE_SELF_KEY ?? '').trim();
const BOUND_AGENT_TOKEN_ENV = String(process.env.QQ_BRIDGE_AGENT_TOKEN ?? '').trim();
const RAW_MCP_PROFILE_ENV = String(process.env.QQ_MCP_PROFILE ?? '').trim().toLowerCase();
const RAW_MCP_CATEGORIES_ENV = String(process.env.QQ_MCP_ALLOWED_CATEGORIES ?? '').trim();
const RAW_MCP_HOST_ENV = String(process.env.QQ_MCP_HOST ?? '').trim().toLowerCase();
const SELF_KEY = canonicalKey(RAW_SELF_KEY_ENV) || '';
/** 所有「非当前会话」的拒绝共用同一句文案：不可区分，避免群号枚举 oracle。 */
const SELF_KEY_DENIAL = '该会话不可用';

/** 归一化会话 key（支持 qq:group / qq:private / bare group|private 与 wechat:group|private）。 */
function canonicalKey(value) {
  const s = String(value ?? '').trim();
  const qqMatch = /^(?:qq:)?(group|private):(\d{1,20})$/i.exec(s);
  if (qqMatch) {
    const id = Number(qqMatch[2]);
    if (!Number.isSafeInteger(id) || id <= 0) return '';
    return `${qqMatch[1].toLowerCase()}:${id}`;
  }
  const wxMatch = /^wechat:(group|private):(\d{1,20})$/i.exec(s);
  if (wxMatch) {
    const id = Number(wxMatch[2]);
    if (!Number.isSafeInteger(id) || id <= 0) return '';
    return `wechat:${wxMatch[1].toLowerCase()}:${id}`;
  }
  return '';
}

/**
 * 规范化发往桥接的会话 key，但完整保留 `qq:` / `wechat:` 平台前缀
 * （避免剥离 `qq:` 后导致桥接按 key 查不到带前缀会话或校验 agentToken 失败）。
 */
function preservePlatformKey(value) {
  const s = String(value ?? '').trim();
  const explicit = /^(qq|wechat):(group|private):(\d{1,20})$/i.exec(s);
  if (explicit) {
    const id = Number(explicit[3]);
    if (!Number.isSafeInteger(id) || id <= 0) return '';
    return `${explicit[1].toLowerCase()}:${explicit[2].toLowerCase()}:${id}`;
  }
  const bare = /^(group|private):(\d{1,20})$/i.exec(s);
  if (bare) {
    const id = Number(bare[2]);
    if (!Number.isSafeInteger(id) || id <= 0) return '';
    return `${bare[1].toLowerCase()}:${id}`;
  }
  const mBili = /^bili-dm:(\d{1,20})$/i.exec(s);
  if (mBili) return `bili-dm:${mBili[1]}`;
  return '';
}

const SELF_KEY_PRESERVED = preservePlatformKey(RAW_SELF_KEY_ENV) || '';

/**
 * 将合法会话 key 对齐到当前已绑定的 SELF_KEY 形态（例如在 qq:private:<id> 会话里
 * 模型若传了裸 private:<id>，自动补齐为 qq:private:<id> 再发往桥接，防止 403）。
 */
function resolveBoundKey(value) {
  const preserved = preservePlatformKey(value);
  if (!preserved) return '';
  if (SELF_KEY_PRESERVED && SELF_KEY && canonicalKey(preserved) === SELF_KEY) {
    return SELF_KEY_PRESERVED;
  }
  return preserved;
}

/**
 * 校验一次带 key 的调用是否指向当前会话。
 * 若显式注入了非 QQ 会话身份（如 B站唤醒会话 bili-dm:*），fail-closed 拦截所有 QQ 会话工具以防串台。
 * @returns {string} 拒绝理由；空串表示放行。
 */
function selfKeyGuard(key) {
  if (!RAW_SELF_KEY_ENV) return '';
  if (!SELF_KEY) return SELF_KEY_DENIAL;
  const canonical = canonicalKey(key);
  if (!canonical || canonical !== SELF_KEY) return SELF_KEY_DENIAL;
  return '';
}

function canonicalSharedMemoryKey(value) {
  const s = String(value ?? '').trim();
  const qq = canonicalKey(s);
  if (qq) return qq;
  const mBili = /^bili-dm:(\d{1,20})$/.exec(s);
  if (mBili) return `bili-dm:${mBili[1]}`;
  return '';
}

function sharedMemoryKeyGuard(key) {
  const target = canonicalSharedMemoryKey(key);
  if (!target) return SELF_KEY_DENIAL;
  if (!RAW_SELF_KEY_ENV) return '';
  const bound = canonicalSharedMemoryKey(RAW_SELF_KEY_ENV);
  if (!bound || bound !== target) return SELF_KEY_DENIAL;
  return '';
}

function loadConfig() {
  try {
    let text = fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return {};
  }
}

const cfg = loadConfig();

function getConfig() {
  return loadConfig();
}

function resolveOwnerWechatUidForMcp(c = cfg) {
  const raw = String(c?.wechat?.ownerWechatId ?? '')
    .trim()
    .replace(/^wechat:(?:private:)?/i, '')
    .replace(/^private:/i, '')
    .trim();
  if (!raw) return '';
  if (/^\d+$/.test(raw)) return raw;
  try {
    const contacts = JSON.parse(fs.readFileSync(path.join(ROOT, 'state', 'contacts-cache.json'), 'utf8'));
    const friends = Array.isArray(contacts?.friends) ? contacts.friends : [];
    const hit = friends.find((f) => f && (!f.platform || f.platform === 'wechat') && (
      f.rawId === raw || f.wxid === raw || String(f.id ?? f.user_id ?? '') === raw || f.remark === raw || f.nickname === raw
    ));
    const mapped = hit ? String(hit.id ?? hit.user_id ?? '').trim() : '';
    if (/^\d+$/.test(mapped)) return mapped;
  } catch {}
  try {
    const idMapRaw = JSON.parse(fs.readFileSync(path.join(ROOT, 'state', 'wechat-id-map.json'), 'utf8'));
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
  } catch {}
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
    allowAllWhenEmpty: c.allowAllWhenEmpty === true
  };
}

function getOneBotConfig() {
  const c = getConfig();
  const ob = c.onebot ?? {};
  return {
    httpUrl: String(ob.httpUrl ?? '').trim().replace(/\/+$/, ''),
    token: String(ob.accessToken ?? '').trim()
  };
}

// 与 bridge.allowed 保持一致：allow 列表为空时按 allowAllWhenEmpty 放行
function isAllowed(allowList, denyList, id, allowAllWhenEmpty) {
  const s = String(id);
  if (denyList.includes(s)) return false;
  if (allowList.length > 0) return allowList.includes(s);
  return allowAllWhenEmpty;
}

// 兼容模型把单条消息序列化成 JSON 字符串的情况，例如 "\"你好\"" → "你好"。
function unquoteJsonString(value) {
  if (typeof value !== 'string') return value;
  const t = value.trim();
  if (t.startsWith('"')) {
    try {
      const parsed = JSON.parse(t);
      if (typeof parsed === 'string') return parsed;
    } catch {}
  }
  return value;
}

// 说明：本文件曾经有一对 escapeCqText() / messageSegments()，用于在 MCP 侧构造消息段。
// 它们从来没有被任何工具调用（发送一律走桥接的 /api/send/*，由桥接统一构造文本段并做
// CQ 转义，见 bridge.js 的 onebotSend），属于"看起来在防护、实际是死代码"的假安全。
// 这里直接删除，避免以后有人以为 MCP 侧还有一道 CQ 转义而放松桥接那一层。

async function onebot(action, params = {}) {
  // 优先走桥接主进程的内部代理接口（同时兼容反向 WS、纯正向 WS 与混合 HTTP 模式）
  const consoleToken = readConsoleToken();
  if (consoleToken) {
    try {
      const proxyRes = await fetch(`${agentApiBase()}/api/onebot/proxy`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-console-token': consoleToken,
        },
        body: JSON.stringify({ action, params }),
        signal: AbortSignal.timeout(15000),
      });
      const proxyBody = await proxyRes.json().catch(() => null);
      if (proxyRes.ok && proxyBody?.ok) {
        return proxyBody.data;
      }
      if (proxyBody?.error && !getOneBotConfig().httpUrl) {
        throw new Error(String(proxyBody.error));
      }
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
    signal: AbortSignal.timeout(15000)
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

// 桥接控制台/内部 Agent API 访问：二代仿真模式的状态工具都通过这里读写桥接内存态。
function agentApiBase() {
  const port = Number(getConfig().consolePort) || 3120;
  return `http://127.0.0.1:${port}`;
}
function readConsoleToken() {
  // 每次请求都重新读取，优先 config.json 里的 consoleToken，其次 state/console-token，
  // 避免 token 变化后 MCP 仍使用启动时缓存的旧值导致一直 401。
  //
  // 必须与桥接的校验口径**完全一致**（bridge.js 的 startConsoleServer：长度 16~128、
  // 只允许 [A-Za-z0-9_-]，不合法就忽略并回退 state/console-token）。否则用户手填一个
  // 短令牌时桥接会正常运行，而 MCP 拿着这个桥接根本不认的值去请求 —— 每个工具都 401，
  // 且错误信息里看不出原因是"config.json 里的令牌格式不合法"。
  try {
    const c = getConfig();
    const configured = String(c.consoleToken ?? '').trim();
    if (/^[A-Za-z0-9_-]{16,128}$/.test(configured)) return configured;
  } catch {}
  try {
    const tokenFile = path.join(ROOT, 'state', 'console-token');
    return fs.readFileSync(tokenFile, 'utf8').trim();
  } catch {
    return '';
  }
}

/**
 * 把桥接返回的 `error` 变成可读文本。
 *
 * 为什么必须有：桥接个别分支会回一个**对象**（例如 `{code, message}`），直接
 * `new Error(obj)` 会把它 String 成 "[object Object]" —— 模型和运维都读不到任何信息。
 * r3 的已知未修项里就记着 `qq_wait_for_messages` 出现过 `error: "\"Error: [object Object]\""`。
 */
function errorText(value, fallback) {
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

async function agentApi(path, init = {}) {
  const timeoutMs = init.timeoutMs || 15000;
  const { timeoutMs: _omit, ...rest } = init;
  const headers = agentHeaders(rest.headers);
  const res = await fetch(`${agentApiBase()}${path}`, { ...rest, headers, signal: AbortSignal.timeout(timeoutMs) });
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  if (!res.ok) {
    throw new Error(errorText(body?.error, `桥接 API HTTP ${res.status}`));
  }
  // 桥接的部分端点会用 200 + {ok:false,error} 表达业务失败（例如发送被审计拦截）。
  // 不检查 body.ok 会把「被拦截」当成「发送成功」上报给模型 —— 模型据此认为消息已发出，
  // 于是不再重试也不告诉用户，是典型的静默错误。
  if (body && typeof body === 'object' && body.ok === false) {
    throw new Error(errorText(body.error, '桥接 API 返回 ok:false（未说明原因）'));
  }
  return body;
}

function readDesktopOwnerToken() {
  if (RAW_SELF_KEY_ENV || BOUND_AGENT_TOKEN_ENV) return '';
  try {
    return fs.readFileSync(path.join(ROOT, 'state', 'desktop-owner-token'), 'utf8').trim();
  } catch {
    return '';
  }
}

function desktopOwnerHeaders() {
  const desktopToken = readDesktopOwnerToken();
  return desktopToken ? { 'x-desktop-token': desktopToken } : {};
}

/**
 * 桥接 API 请求头（含控制台令牌、x-agent-call 与调用方附加头）。
 * 拆出来是为了长轮询通道复用同一套鉴权，避免两条通路口径漂移。
 * 注意：绝不在此通用函数里自动注入 `x-desktop-token`，仅在三个 `desktop_hakimi_memory_*`
 * 桌面专属工具中通过 `desktopOwnerHeaders()` 显式传递，防止普通会话漏传 token 时隐式提权。
 */
function agentHeaders(extra = {}) {
  const consoleToken = readConsoleToken();
  const extraObj = extra && typeof extra === 'object' ? { ...extra } : {};
  const explicitAgentTok = String(extraObj['x-agent-token'] ?? '').trim();
  const effectiveAgentTok = explicitAgentTok || (RAW_SELF_KEY_ENV ? BOUND_AGENT_TOKEN_ENV : '');
  const headers = {
    'content-type': 'application/json',
    ...(consoleToken ? { 'x-console-token': consoleToken } : {}),
    ...(RAW_SELF_KEY_ENV ? { 'x-agent-self-key': RAW_SELF_KEY_ENV } : {}),
    ...extraObj,
    ...(effectiveAgentTok && !explicitAgentTok ? { 'x-agent-token': effectiveAgentTok } : {}),
  };
  // 声明「这是一次智能体调用」。桥接据此把「没带会话令牌」判定为**拒绝**，而不是
  // 退化成「管理端全权」——所以这个头绝不能随 token 一起被省略。历史上 331/355/379/877
  // 行用 `...(token ? {headers:{...}} : {})` 把整个头省掉了，于是「模型漏传 token」
  // 不是被拒绝，反而提权成控制台权限（confused deputy）。
  // 令牌本身仍然只在真有时才发：/api/status 的模式探测（legacyReadToolAllowed）本来就是
  // 无令牌调用，桥接对它单独放行并按最小对象返回。
  headers['x-agent-call'] = '1';
  return headers;
}

/**
 * 长轮询专用 POST（`node:http`，不经过 undici）。
 *
 * 为什么必须单独一条：Node 的全局 `fetch` 是 undici，自带 300 秒 `headersTimeout`。
 * 而 `qq_wait_for_messages` 的常规用法就是 `timeoutMs=300000` 的沉睡前观察 ——
 * 客户端会在第 301 秒以 `fetch failed / Headers Timeout Error` 断掉，桥接侧的
 * 长轮询却还在跑满自己的预算：AI 拿不到结果只能重试，而 `activeWaits` 仍占着会话
 * （重新等待被 429），于是空转烧 token（见 issue #24）。`node:http` 没有默认响应超时，
 * 超时完全由这里的计时器按调用方预算控制。
 */
function agentApiLongPoll(path, init = {}) {
  const timeoutMs = Math.max(1000, Number(init.timeoutMs) || 15000);
  const url = new URL(`${agentApiBase()}${path}`);
  const body = init.body == null ? '' : String(init.body);
  const headers = agentHeaders(init.headers);
  headers['content-length'] = Buffer.byteLength(body);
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
      const error = new Error(`等待超时（${Math.round(timeoutMs / 1000)}s）`);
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
        method: init.method || (init.body != null ? 'POST' : 'GET'),
        headers,
        timeout: 0
      }, (response) => {
        res = response;
        const chunks = [];
        let size = 0;
        response.on('data', (chunk) => {
          if (settled) return;
          size += chunk.length;
          // 桥接的 wait 响应本来就是小 JSON；超过 4MB 说明对端异常，别把内存吃光。
          if (size > 4 * 1024 * 1024) {
            finish(new Error('等待响应体过大，已中止'));
            response.destroy();
            return;
          }
          chunks.push(chunk);
        });
        response.on('error', (error) => finish(error));
        response.on('aborted', () => finish(new Error('等待响应中断')));
        response.on('close', () => { if (!response.complete) finish(new Error('等待响应中断')); });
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
      req.end(body);
    } catch (error) {
      finish(error);
      req?.destroy();
    }
  });
}

async function authorizeRead(key) {
  // 会话令牌必须显式携带：桥接已把空令牌的请求一律拒绝（避免把该端点变成免鉴权入口）。
  // 旧只读工具没有令牌，因此它们改由 legacyReadToolAllowed() 做模式判定，不再调用本函数。
  throw new Error('旧只读工具没有会话令牌；请使用带会话令牌的 v2 读工具');
}

// 旧只读工具（qq_status 之外的 qq_list_groups / qq_get_group_members / qq_get_group_history）
// 没有会话令牌，因此**只能在封闭 agent（管理员私聊）里使用**。
//
// 这里用「确认是 closed-agent 才放行」的白名单写法，而不是「看到 reserved2 就拒绝」的黑名单写法：
// 桥接的 /api/status 在「带 agent 令牌」时返回的是最小状态对象（不含 mode 字段），
// 用 `status?.mode === 'reserved2'` 判断会得到 undefined ⇒ 黑名单判定为假 ⇒ 旧工具被放行，
// 等于在二代仿真模式下把白名单群名、群成员名单注入模型上下文。
async function legacyReadToolAllowed() {
  const status = await agentApi('/api/status');
  return String(status?.mode ?? '') === 'closed-agent';
}

const server = new McpServer({ name: 'onebot-safe', version: '3.5.0-beta.79' });

// ── 工具开关必须在**注册期**生效，而不是只在校验期 ──────────────────────────
//
// 为什么：每个工具的描述 + 参数 schema 都会随 system prompt 在**每一次**请求里重发
// （实测 41 个工具约 8.8k token）。只在校验时 403 的话，被关掉的工具依然占着上下文、
// 依然会让模型看见并调用它（然后拿到一个错误），等于「关了个寂寞」。
//
// 这里用一个注册过滤器统一处理：开关关闭 ⇒ 该工具根本不注册 ⇒ 既省 token 又不给模型误调的机会。
// DSH 在启动时读取工具清单，所以关掉/打开后需要重启 DSH 才会刷新（控制台面板已注明）。
//
// 只列**各模式共用的工具不在其中**：qq_send_group_message / qq_send_private_message / qq_reply
// 同时服务 chat / reserved / closed-agent 模式，用 v2 的开关去决定它们是否注册会误伤其它模式，
// 所以这三个仍然只在调用时由桥接校验。
const TOOL_CONFIG_FLAGS = {
  qq_get_prompt: 'getPrompt',
  qq_get_unread_messages: 'getUnread',
  qq_get_recent_messages: 'getRecent',
  qq_social_state: 'socialState',
  qq_mark_read: 'markRead',
  qq_set_wake_config: 'setWakeConfig',
  qq_send_burst: 'sendBurst',
  qq_send_message: 'sendMessage',
  qq_wait_for_messages: 'waitMessages',
  qq_report_feedback: 'feedback',
  qq_get_my_recent_messages: 'getMyRecent',
  qq_get_message_detail: 'getMessageDetail',
  qq_get_active_members: 'getActiveMembers',
  qq_get_group_members: 'getGroupMembers',
  qq_memory_append: 'memory',
  qq_memory_query: 'memory',
  qq_memory_remove: 'memory',
  qq_memory_clear: 'memory',
  qq_slang_query: 'slangQuery',
  qq_slang_submit: 'slangSubmit',
  qq_send_voice: 'sendVoice',
  qq_list_voices: 'sendVoice',
  qq_speak: 'sendVoice',
  // 下面这些曾经漏登记。漏一个不是"多注册一个工具"那么轻：桥接那边按 `v2ToolEnabled(flag)`
  // 在**调用期**一律 403，而这里不登记就等于"控制台显示已关闭、模型每次请求仍收到它的完整
  // 描述与参数 schema，然后调用它、再拿到 403"——既白烧 token（本文件开头 176 行起就是为省这份
  // token 才改注册期过滤的），又诱导模型误调。`qq_set_sticker_remark` 默认就是 `false`
  // （见 bridge.js 的 socialV2.tools 默认表），所以此前它一直是"默认关闭却仍然可见"。
  qq_send_poke: 'sendPoke',
  qq_react_emoji: 'reactEmoji',
  qq_recall_message: 'recallMessage',
  qq_get_message_images: 'getImages',
  qq_get_forward_msg: 'getForwardMsg',
  qq_list_stickers: 'listStickers',
  qq_get_sticker_image: 'getStickerImage',
  qq_send_sticker: 'sendSticker',
  qq_collect_sticker: 'collectSticker',
  qq_get_self_image: 'getSelfImage',
  qq_send_self_image: 'sendSelfImage',
  qq_send_generated_image: 'sendGeneratedImage',
  qq_send_web_image: 'sendWebImage',
  qq_sticker_note: 'stickerNote',
  qq_set_sticker_remark: 'setStickerRemark',
  qq_roll_dice: 'trpgDice',
  qq_trpg_sheet: 'trpgDice',
  qq_reminder_add: 'reminders',
  qq_reminder_list: 'reminders',
  qq_reminder_remove: 'reminders',
  music_listen: 'music',
  music_search: 'music',
  qq_share_music: 'music',
};
const disabledTools = [];
// 别名必须同时出现在 schema 与规范化入口中，否则 Zod 会先把它丢弃。
// 只兼容已有的等价参数，不把消息里的空格解释成分条。
const TOOL_ARGUMENT_ALIASES = {
  qq_send_message: {
    key: ['target'],
    messages: ['message', 'text', 'content'],
    throughSeq: ['readThroughSeq'],
    replyToMessageId: ['replyTo'],
  },
  qq_get_message_detail: { key: ['target'], messageId: ['id', 'msgId', 'seq'] },
  qq_get_forward_msg: { key: ['target'], id: ['forwardId', 'messageId', 'msgId'] },
  qq_get_message_images: { key: ['target'], messageId: ['id', 'msgId', 'seq'] },
  qq_get_message_video: { key: ['target'], messageId: ['id', 'msgId', 'seq'] },
  qq_get_message_audio: { key: ['target'], messageId: ['id', 'msgId', 'seq'] },
  qq_react_emoji: { key: ['target'], messageId: ['id', 'msgId', 'seq'] },
  qq_recall_message: { key: ['target'], messageId: ['id', 'msgId', 'seq'] },
  qq_send_poke: { key: ['target'], targetUserId: ['userId', 'qq', 'uid', 'to'], throughSeq: ['readThroughSeq', 'seq'] },
  qq_send_sticker: { key: ['target'], stickerId: ['id', 'emojiId'], replyToMessageId: ['replyTo'] },
  qq_mark_read: { key: ['target'], throughSeq: ['readThroughSeq', 'seq'] },
};

function foldArgumentAliases(args, aliases, required = new Set()) {
  const next = { ...args };
  for (const [canonical, alternatives] of Object.entries(aliases)) {
    const supplied = [canonical, ...alternatives].filter((field) => args[field] !== undefined);
    if (!supplied.length) {
      if (required.has(canonical)) throw new Error(`缺少参数 ${canonical}（也可使用 ${alternatives.join('/')}）`);
      continue;
    }
    const comparable = (value) => canonical === 'key' ? (canonicalKey(value) || String(value)) : JSON.stringify(value);
    if (supplied.some((field) => comparable(args[field]) !== comparable(args[supplied[0]]))) {
      throw new Error(`参数 ${canonical} 与其别名 ${alternatives.join('/')} 冲突，请只传一种写法`);
    }
    next[canonical] = canonical === 'key' ? (resolveBoundKey(args[supplied[0]]) || args[supplied[0]]) : args[supplied[0]];
    for (const field of alternatives) delete next[field];
  }
  return next;
}

function normalizeWakeArguments(config) {
  const next = { ...config };
  if (next.mode !== undefined) {
    const mode = String(next.mode).trim().toLowerCase();
    if (['diving', 'silent', 'quiet', 'sleep', 'normal', '潜水', '安静', '正常'].includes(mode)) next.mode = 'diving';
    else if (['active', 'chat', 'talking', '活跃'].includes(mode)) next.mode = 'active';
    else throw new Error('mode 无效：请使用 diving（潜水/安静）或 active（活跃）');
  }
  if (next.triggers) {
    const triggers = { ...next.triggers };
    for (const field of ['keywords', 'keyword']) {
      if (triggers[field] === undefined) continue;
      if (typeof triggers[field] === 'boolean') {
        throw new Error('keyword/keywords 需要关键词字符串或数组；不能用布尔值开启，保留原关键词时请省略该字段');
      }
      triggers[field] = (Array.isArray(triggers[field]) ? triggers[field] : triggers[field].split(/[,，、\s]+/))
        .map((value) => String(value).trim()).filter(Boolean);
    }
    next.triggers = foldArgumentAliases(triggers, {
      atMention: ['at'], nameMention: ['name'], keywords: ['keyword'], probability: ['prob']
    });
  }
  return next;
}

const SHARED_MEMORY_KEY_TOOLS = new Set(['qq_shared_memory_list', 'qq_shared_memory_add']);
const RAW_OWNER_QQ_FOR_MCP = cfg.ownerQQ != null && String(cfg.ownerQQ).trim() !== '' ? String(cfg.ownerQQ).trim() : '';
const RAW_OWNER_WX_FOR_MCP = resolveOwnerWechatUidForMcp(cfg);
const RAW_OWNER_BILI_MID = cfg.bilibili?.ownerMid != null && String(cfg.bilibili.ownerMid).trim() !== '' ? String(cfg.bilibili.ownerMid).trim() : '';
function isOwnerChatSelfKeyForMcp() {
  if (RAW_OWNER_QQ_FOR_MCP && SELF_KEY === `private:${RAW_OWNER_QQ_FOR_MCP}`) return true;
  const wxUid = RAW_OWNER_WX_FOR_MCP || resolveOwnerWechatUidForMcp(getConfig());
  return Boolean(wxUid && SELF_KEY === `wechat:private:${wxUid}`);
}
const PRIVATE_BILI_DOUYIN_TOOL_NAMES = new Set([
  'bili_get_inbox',
  'bili_get_dm_messages',
  'bili_send_dm',
  'bili_reply_comment',
  'ncm_room_join',
  'ncm_queue_control',
]);
function isPrivateBiliDouyinTool(name) {
  return PRIVATE_BILI_DOUYIN_TOOL_NAMES.has(name) || String(name || '').startsWith('douyin_');
}

function isPrivateBiliDouyinToolAllowedForSelfEnv(name) {
  if (!isPrivateBiliDouyinTool(name)) return true;
  if (!RAW_SELF_KEY_ENV) return true;
  const isOwnerChat = isOwnerChatSelfKeyForMcp();
  const isOwnerBili = Boolean(RAW_OWNER_BILI_MID) && RAW_SELF_KEY_ENV === `bili-dm:${RAW_OWNER_BILI_MID}`;
  if (isOwnerChat || isOwnerBili) return true;
  if (RAW_SELF_KEY_ENV === 'douyin-watch' || RAW_SELF_KEY_ENV.startsWith('douyin-')) {
    return String(name || '').startsWith('douyin_');
  }
  if (/^bili-dm:\d{1,20}$/.test(RAW_SELF_KEY_ENV)) {
    return name === 'bili_get_dm_messages' || name === 'bili_send_dm';
  }
  const inboxMatch = /^bili-inbox:(\d{1,20})$/.exec(RAW_SELF_KEY_ENV);
  if (inboxMatch) {
    if (name === 'bili_reply_comment') return true;
    if (name === 'bili_send_dm' && RAW_OWNER_BILI_MID && inboxMatch[1] === RAW_OWNER_BILI_MID) return true;
    return false;
  }
  if (RAW_SELF_KEY_ENV === 'bili-roam' || RAW_SELF_KEY_ENV === 'bili-roam-comment') {
    return name === 'bili_reply_comment' || name === 'bili_send_dm';
  }
  return false;
}

function isOwnerProactiveToolAllowedForSelfEnv(name) {
  if (name !== 'qq_owner_proactive_control') return true;
  const hasAnyOwner = Boolean(RAW_OWNER_QQ_FOR_MCP || RAW_OWNER_WX_FOR_MCP || String(cfg.wechat?.ownerWechatId ?? '').trim());
  if (!hasAnyOwner) return false;
  if (!RAW_SELF_KEY_ENV) return true;
  return isOwnerChatSelfKeyForMcp();
}

function enforcePrivateBiliDouyinSelfScope(name, canonicalArgs) {
  if (!RAW_SELF_KEY_ENV || !isPrivateBiliDouyinTool(name)) return null;
  const isOwnerChat = isOwnerChatSelfKeyForMcp();
  const isOwnerBili = Boolean(RAW_OWNER_BILI_MID) && RAW_SELF_KEY_ENV === `bili-dm:${RAW_OWNER_BILI_MID}`;
  if (isOwnerChat || isOwnerBili) return null;
  const dmMatch = /^bili-dm:(\d{1,20})$/.exec(RAW_SELF_KEY_ENV);
  if (dmMatch) {
    const friendMid = dmMatch[1];
    if (name === 'bili_get_dm_messages') {
      const reqMid = String(canonicalArgs?.mid ?? '').trim();
      if (reqMid && reqMid !== friendMid) {
        return `会话越权拒绝：当前会话仅绑定 B 站好友 UID:${friendMid}，不能读取 UID:${reqMid} 的私信记录`;
      }
      if (canonicalArgs && !reqMid) canonicalArgs.mid = friendMid;
      return null;
    }
    if (name === 'bili_send_dm') {
      const toMid = String(canonicalArgs?.toMid ?? '').trim();
      if (toMid && toMid !== friendMid) {
        return `会话越权拒绝：当前会话仅绑定 B 站好友 UID:${friendMid}，不能向 UID:${toMid} 发送私信`;
      }
      if (canonicalArgs && !toMid) canonicalArgs.toMid = friendMid;
      return null;
    }
  }
  const inboxMatch = /^bili-inbox:(\d{1,20})$/.exec(RAW_SELF_KEY_ENV);
  if (inboxMatch && name === 'bili_send_dm') {
    const inboxMid = inboxMatch[1];
    if (!RAW_OWNER_BILI_MID || inboxMid !== RAW_OWNER_BILI_MID) {
      return '会话越权拒绝：非主人评论通知会话禁止发送 B 站私信';
    }
    const toMid = String(canonicalArgs?.toMid ?? '').trim();
    if (toMid && toMid !== RAW_OWNER_BILI_MID) {
      return '会话越权拒绝：评论通知会话仅允许向主人 UID 发送私信';
    }
    if (canonicalArgs && !toMid) canonicalArgs.toMid = RAW_OWNER_BILI_MID;
  }
  return null;
}

const GROUP_FORBIDDEN_TOOLS = new Set([
  'qq_send_private_message',
  'qq_list_groups',
  'qq_get_group_history',
  'qq_remote_task',
]);

const GROUP_READONLY_WRITE_TEXT_TOOLS = new Set([
  'qq_send_message',
  'qq_send_burst',
  'qq_send_group_message',
  'qq_reply',
]);

const GROUP_ACTION_TOOL_CATEGORY = new Map([
  ['qq_speak', 'voice'],
  ['qq_send_voice', 'voice'],
  ['qq_list_voices', 'voice'],
  ['qq_send_self_image', 'imageGen'],
  ['qq_send_generated_image', 'imageGen'],
  ['qq_send_web_image', 'imageGen'],
  ['qq_codex_generate_image', 'imageGen'],
  ['qq_share_music', 'music'],
  ['music_listen', 'music'],
  ['music_search', 'music'],
  ['ncm_analyze_track', 'music'],
  ['qq_reminder_add', 'reminder'],
  ['qq_reminder_remove', 'reminder'],
  ['qq_send_poke', 'poke'],
  ['qq_collect_sticker', 'stickerOp'],
  ['qq_sticker_note', 'stickerOp'],
  ['qq_set_sticker_remark', 'stickerOp'],
  ['qq_react_emoji', 'reactionOrRecall'],
  ['qq_recall_message', 'reactionOrRecall'],
  ['qq_schedule_adjust', 'scheduleAdjust'],
  ['qq_qzone', 'qzone'],
]);

const CLIENT_LS_SLIM_REDUNDANT_TOOLS = new Set([
  // 已被统一 qq_send_message 100% 覆盖的旧版/重复发送工具
  'qq_send_group_message',
  'qq_send_private_message',
  'qq_reply',
  'qq_send_burst',
  // 旧版无令牌/低频诊断工具
  'qq_list_groups',
  'qq_get_group_history',
  'qq_status',
  'qq_social_state',
  'qq_report_feedback',
  'qq_get_my_recent_messages',
  'qq_get_active_members',
  // 旧版预录音频库工具（已被 qq_speak TTS 语音取代）
  'qq_send_voice',
  'qq_list_voices',
  // 旧版 JSON 轻量记忆增删工具（已被 SQLite L0/L1/L2 自动记忆 + <lookup/> + 跨端共享记忆取代）
  'qq_memory_append',
  'qq_memory_query',
  'qq_memory_remove',
  'qq_memory_clear',
  // 低频管理/候选提交类重复工具
  'qq_set_sticker_remark',
  'qq_sticker_note',
  'qq_slang_submit',
  'qq_get_self_image',
]);

const CLIENT_LS_SLIM_TOOL_DESCRIPTIONS = Object.freeze({
  qq_get_prompt: '按分块(role/config/memory/all)读取当前会话角色卡或配置（只读）。',
  qq_send_message: '发送一条或多条文字消息，可选顺带配表情包(stickerId)、引用(replyToMessageId)、点名(atUserId)、加减好感(affectionDelta)及标已读(throughSeq)一步收尾。',
  qq_mark_read: '将当前会话未读消息标记为已读（建议传 throughSeq=readThroughSeq）。',
  qq_set_wake_config: '调整当前会话潜水/活跃唤醒条件（triggers），传 throughSeq 可顺带标已读。',
  qq_get_unread_messages: '分页读取当前会话未读消息（不自动标已读）。',
  qq_get_recent_messages: '读取当前会话最近消息上下文（支持 offset 向前翻看）。',
  qq_search_history: '在当前会话历史聊天记录中按关键词、发言人或时间检索。',
  qq_get_history_context: '按历史 eventId 还原前后对话上下文，或按 beforeId 向前翻页。',
  qq_get_message_detail: '按 messageId 或 seq 查看单条消息的发送者、引用与正文摘要。',
  qq_get_group_members: '查询当前群成员列表（userId、昵称、群名片）。',
  qq_get_message_images: '查看消息中的图片或表情（动图自动拼网格返回图像块）。',
  qq_get_message_video: '提取消息短视频（默认返回受控 mp4 filePath 供 read_file 原生观看，或 mode="grid" 看九宫格）。',
  qq_get_message_audio: '提取消息语音转写及受控音频 filePath（供 read_file 原生收听）。',
  qq_get_forward_msg: '读取合并转发聊天记录及其中包含的图片。',
  qq_list_stickers: '搜索或按分组查看可用表情包列表（返回 id 与备注）。',
  qq_get_sticker_image: '查看指定收藏表情的原图画面。',
  qq_send_sticker: '单独发送一张表情包（stickerId 来自可用表情列表）。',
  qq_collect_sticker: '将群友消息图片(messageId)或网图(imageUrl)收藏入表情库。',
  qq_speak: '将自然口语短句合成为 QQ 语音条发出（支持 BreezeBlue / Fish Audio Drama 3 的 instructions 语气与 throughSeq 一步收尾）。',
  qq_send_self_image: '发送猫猫自己的形象照（仅在对方明确要看自拍/长相时调用）。',
  qq_send_generated_image: '将刚刚生成的本地图片绝对路径发到当前会话。',
  qq_send_web_image: '将公网 http(s) 图片链接发到当前会话（支持 fallbackUrl 与 caption）。',
  qq_codex_generate_image: '调用本机 Codex image_gen 生图或参考群消息改图并一步发到当前会话。',
  qq_send_poke: '发送 QQ 拍一拍（群聊传 targetUserId 填群友 QQ 号或群昵称，刚被拍也可省略回拍；传 throughSeq 可一步标已读收尾）。',
  qq_react_emoji: '对指定消息贴表情回应（如 76 赞、66 爱心、128077 👍）。',
  qq_recall_message: '撤回机器人自己刚发出的消息。',
  qq_adjust_affection: '独立调整会话成员好感度（不发文字仅潜水加减分时用）。',
  qq_slang_query: '查询当前群聊黑话与网络梗词典。',
  qq_shared_memory_list: '聊天会话专用（含主人私聊/群聊）：查询跨端共享记忆账本。',
  qq_shared_memory_add: '聊天会话专用（含主人私聊/群聊）：向跨端共享记忆写入主人事项或群聊趣事。',
  qq_reminder_add: '设置持久化定时闹钟或每日提醒（daily/weekdays/once）。',
  qq_reminder_list: '查询当前会话已保存的定时闹钟列表。',
  qq_reminder_remove: '按 id 删除一条定时闹钟。',
  qq_schedule_view: '查看猫猫今日/明日/昨日的完整生活日程与穿搭安排。',
  qq_schedule_adjust: '临时调整猫猫今日/明日日程或穿搭。',
  qq_owner_proactive_control: '主人私聊专用：管理主动搭话、休眠与三档催促闹钟。',
  bili_read_video: '解析 B 站视频（BV/av/bilibili.com/b23.tv/bili2233.cn）标题、UP主、字幕、热评与 3×3 九宫格画面或封面。',
  bili_search_videos: '按关键词搜索 B 站视频列表。',
  music_listen: '解析网易云/QQ音乐歌曲信息、歌词、热评及试听音频 filePath（供 read_file 原生收听）。',
  music_search: '在网易云与 QQ 音乐搜索歌曲。',
  qq_share_music: '搜歌并向当前会话发送可播放音乐分享卡片（支持 comment 与 throughSeq）。',
  desktop_hakimi_memory_list: '【仅限IDE编程窗口·聊天会话禁调】无会话key时读共享记忆（聊天请调qq_shared_memory_list）。',
  desktop_hakimi_memory_add: '【仅限IDE编程窗口·聊天会话禁调】无会话key时写共享记忆（聊天请调qq_shared_memory_add）。',
  desktop_hakimi_memory_delete: '【仅限IDE编程窗口·聊天会话禁调】按id删除跨端共享记忆。',
  qq_remote_task: '【/agy 远程任务专用】凭 taskToken 向管理员手机发起秒级拍板(ask_owner)、跨会话查消息或通知。',
  qq_group_admin: '执行受限群管动作（mute=禁言/unmute=解禁/kick=踢人/set_card=改群名片，受三维权限矩阵与主人保护硬门控）。',
});

const CLIENT_LS_SLIM_HIDDEN_OPTIONAL_FIELDS = Object.freeze({
  qq_send_message: new Set([
    'gapMode',
    'gapMs',
    'gaps',
    'affectionEmotionTag',
    'affectionEmotionLabel',
    'affectionMilestone',
  ]),
  qq_adjust_affection: new Set([
    'emotionTag',
    'emotionLabel',
    'milestone',
  ]),
});

function compactFieldSchemaForClientLsSlim(toolName, fieldName, zodField) {
  if (!zodField || typeof zodField.describe !== 'function') return zodField;
  if (fieldName === 'key') return zodField.describe('会话 key');
  if (fieldName === 'token') return zodField.describe('会话令牌');
  if (toolName === 'qq_set_wake_config' && fieldName === 'config') {
    return z.object({
      mode: z.string().optional().describe('diving=潜水，active=活跃'),
      triggers: z.object({
        atMention: z.boolean().optional(),
        nameMention: z.boolean().optional(),
        speakerIds: z.array(z.union([z.number(), z.string()])).max(20).optional(),
        keywords: z.union([z.array(z.union([z.string(), z.number()])), z.string()]).optional(),
        question: z.boolean().optional(),
        poke: z.boolean().optional(),
        anyMessage: z.boolean().optional(),
        probability: z.number().optional(),
      }).passthrough().optional(),
    }).passthrough().describe('唤醒触发配置');
  }
  const rawDesc = typeof zodField.description === 'string' ? zodField.description : '';
  if (!rawDesc || rawDesc.length <= 28) return zodField;
  const stripped = rawDesc
    .replace(/（[^）]{10,}）/g, '')
    .replace(/\([^)]{14,}\)/g, '')
    .split(/[；;。]/)[0]
    .trim();
  return stripped && stripped.length < rawDesc.length
    ? zodField.describe(stripped.slice(0, 48))
    : zodField.describe(rawDesc.slice(0, 48));
}

const CLIENT_LS_SLIM_BILI_AUTH_TOOLS = new Set([
  'bili_status',
  'bili_get_inbox',
  'bili_get_dm_messages',
  'bili_send_dm',
  'bili_reply_comment',
]);

function detectDefaultDouyinActive(c = cfg) {
  if (c?.douyin?.enabled === false) return false;
  if (c?.douyin?.exposeInClientLs === true) return true;
  if (Array.isArray(c?.douyin?.allowedFriends) && c.douyin.allowedFriends.length > 0) return true;
  try {
    return fs.existsSync(path.join(ROOT, 'state', 'douyin-state.json'));
  } catch {
    return false;
  }
}

function detectDefaultBiliAuthActive(c = cfg) {
  if (c?.bilibili?.enabled === false) return false;
  if (c?.bilibili?.ownerMid && String(c.bilibili.ownerMid).trim()) return true;
  try {
    return fs.existsSync(path.join(ROOT, 'state', 'bili-credentials.json'))
      || fs.existsSync(path.join(ROOT, 'state', 'bili-auth.json'))
      || fs.existsSync(path.join(ROOT, 'state', 'bili-cookies.json'));
  } catch {
    return false;
  }
}

function detectDefaultNcmActive(c = cfg) {
  if (c?.ncm?.enabled !== true) return false;
  if (c?.ncm?.exposeInClientLs === true) return true;
  if (c?.ncm?.cookie && String(c.ncm.cookie).trim()) return true;
  try {
    return fs.existsSync(path.join(ROOT, 'state', 'ncm-cookie.json'))
      || fs.existsSync(path.join(ROOT, 'state', 'ncm-state.json'));
  } catch {
    return false;
  }
}

function detectDefaultRemoteTaskActive(c = cfg) {
  return c?.remoteTask?.enabled === true;
}

const GROUP_ADMIN_PERM_KEYS = ['kickMember', 'muteMember', 'setGroupCard'];
function detectDefaultGroupAdminActive() {
  try {
    let raw = fs.readFileSync(path.join(ROOT, 'state', 'bot-permissions.json'), 'utf8');
    if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return false;
    for (const act of GROUP_ADMIN_PERM_KEYS) {
      if (parsed.global?.[act] === true) return true;
      if (parsed.roles?.owner?.[act] === true || parsed.roles?.autonomous?.[act] === true) return true;
    }
    if (parsed.groups && typeof parsed.groups === 'object') {
      for (const gMap of Object.values(parsed.groups)) {
        if (!gMap || typeof gMap !== 'object') continue;
        for (const act of GROUP_ADMIN_PERM_KEYS) {
          if (gMap[act] === true) return true;
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}

function detectDefaultQzoneActive(c = cfg) {
  return c?.qzone?.enabled === true;
}

const BOOT_DOUYIN_ACTIVE = detectDefaultDouyinActive(cfg);
const BOOT_BILI_AUTH_ACTIVE = detectDefaultBiliAuthActive(cfg);
const BOOT_NCM_ACTIVE = detectDefaultNcmActive(cfg);
const BOOT_REMOTE_TASK_ACTIVE = detectDefaultRemoteTaskActive(cfg);
const BOOT_GROUP_ADMIN_ACTIVE = detectDefaultGroupAdminActive();
const BOOT_QZONE_ACTIVE = detectDefaultQzoneActive(cfg);

export function resolveMcpToolRegistrationPolicy(name, {
  selfKey = SELF_KEY,
  mcpProfile = RAW_MCP_PROFILE_ENV,
  mcpHost = RAW_MCP_HOST_ENV,
  allowedCategories = RAW_MCP_CATEGORIES_ENV,
  scopedReadOnlyMcp = cfg.socialV2?.fastPath?.scopedReadOnlyMcp,
  clientLsSlimMcp = cfg.socialV2?.fastPath?.clientLsSlimMcp,
  preSleepWaitEnabled = cfg.socialV2?.wake?.preSleepWaitEnabled === true,
  trpgEnabled = cfg.socialV2?.trpg?.enabled === true,
  douyinActive = BOOT_DOUYIN_ACTIVE,
  biliEnabled = cfg.bilibili?.enabled !== false,
  biliAuthActive = BOOT_BILI_AUTH_ACTIVE,
  ncmActive = BOOT_NCM_ACTIVE,
  remoteTaskActive = BOOT_REMOTE_TASK_ACTIVE,
  groupAdminActive = BOOT_GROUP_ADMIN_ACTIVE,
  qzoneActive = BOOT_QZONE_ACTIVE,
} = {}) {
  const normSelf = canonicalKey(selfKey) || String(selfKey || '').trim().toLowerCase();
  const normProfile = String(mcpProfile || '').trim().toLowerCase();
  const normHost = String(mcpHost || '').trim().toLowerCase();
  const isGroupSelf = /^(?:wechat:)?group:\d+$/.test(normSelf);
  const forceGroupProfile = normProfile === 'group_scoped' || normProfile === 'group_readonly';

  let effectiveProfile = 'full';
  if (normProfile === 'full') {
    effectiveProfile = 'full';
  } else if (normProfile === 'client_ls_slim') {
    effectiveProfile = 'client_ls_slim';
  } else if (normProfile === 'group_readonly') {
    effectiveProfile = 'group_readonly';
  } else if (normProfile === 'group_scoped') {
    effectiveProfile = 'group_scoped';
  } else if (isGroupSelf) {
    effectiveProfile = scopedReadOnlyMcp === true ? 'group_readonly' : 'group_scoped';
  } else if (!normSelf && clientLsSlimMcp !== false && normHost === 'client-ls') {
    effectiveProfile = 'client_ls_slim';
  }

  if (name === 'qq_remote_task' && !remoteTaskActive) {
    return { allowed: false, reason: 'remoteTaskPhysicalOff', profile: effectiveProfile };
  }
  if (name === 'qq_group_admin' && !groupAdminActive) {
    return { allowed: false, reason: 'groupAdminPhysicalOff', profile: effectiveProfile };
  }
  if (name === 'qq_qzone' && !qzoneActive) {
    return { allowed: false, reason: 'qzonePhysicalOff', profile: effectiveProfile };
  }

  if ((isGroupSelf || forceGroupProfile) && effectiveProfile !== 'full') {
    if (GROUP_FORBIDDEN_TOOLS.has(name)) {
      return { allowed: false, reason: 'groupForbidden', profile: effectiveProfile };
    }
  }

  if (effectiveProfile === 'client_ls_slim') {
    if (CLIENT_LS_SLIM_REDUNDANT_TOOLS.has(name)) {
      return { allowed: false, reason: 'clientLsSlimRedundant', profile: effectiveProfile };
    }
    if (name === 'qq_wait_for_messages' && !preSleepWaitEnabled) {
      return { allowed: false, reason: 'clientLsSlimNoPreSleep', profile: effectiveProfile };
    }
    if ((name === 'qq_roll_dice' || name === 'qq_trpg_sheet') && !trpgEnabled) {
      return { allowed: false, reason: 'clientLsSlimTrpgOff', profile: effectiveProfile };
    }
    if (String(name || '').startsWith('douyin_') && !douyinActive) {
      return { allowed: false, reason: 'clientLsSlimDouyinIdle', profile: effectiveProfile };
    }
    if (String(name || '').startsWith('bili_') && !biliEnabled) {
      return { allowed: false, reason: 'clientLsSlimBiliOff', profile: effectiveProfile };
    }
    if (CLIENT_LS_SLIM_BILI_AUTH_TOOLS.has(name) && !biliAuthActive) {
      return { allowed: false, reason: 'clientLsSlimBiliUnauthed', profile: effectiveProfile };
    }
    if (String(name || '').startsWith('ncm_') && !ncmActive) {
      return { allowed: false, reason: 'clientLsSlimNcmIdle', profile: effectiveProfile };
    }
  }

  if (effectiveProfile === 'group_readonly') {
    if (GROUP_READONLY_WRITE_TEXT_TOOLS.has(name)) {
      return { allowed: false, reason: 'scopedReadOnlyTextWrite', profile: effectiveProfile };
    }
    const rawCats = String(allowedCategories || '').trim();
    if (rawCats && rawCats !== '*' && GROUP_ACTION_TOOL_CATEGORY.has(name)) {
      const allowedSet = rawCats.toLowerCase() === 'none'
        ? new Set()
        : new Set(rawCats.split(',').map((item) => item.trim()).filter(Boolean));
      const toolCat = GROUP_ACTION_TOOL_CATEGORY.get(name);
      if (!allowedSet.has(toolCat)) {
        return { allowed: false, reason: `scopedCategory:${toolCat}`, profile: effectiveProfile };
      }
    }
  }

  return { allowed: true, reason: '', profile: effectiveProfile };
}

export const registeredTools = new Map();

{
  const registerTool = server.registerTool.bind(server);
  server.tool = (name, ...rest) => {
    const flag = TOOL_CONFIG_FLAGS[name];
    if (flag && cfg.socialV2?.tools?.[flag] === false) {
      disabledTools.push(`${name}(${flag})`);
      return undefined;
    }
    if (!isPrivateBiliDouyinToolAllowedForSelfEnv(name) || !isOwnerProactiveToolAllowedForSelfEnv(name)) {
      disabledTools.push(`${name}(roleRestricted)`);
      return undefined;
    }
    const scopePolicy = resolveMcpToolRegistrationPolicy(name);
    if (!scopePolicy.allowed) {
      disabledTools.push(`${name}(${scopePolicy.reason})`);
      return undefined;
    }
    // ── 会话绑定闸门（SELF_KEY）──────────────────────────────────────────────
    //
    // 在**统一注册点**包一层，而不是逐个改 31 个带 key 的工具 —— 逐改容易漏
    // （新增工具时忘了加），而这里是所有工具必经之路。
    //
    // 判据是「参数表里**声明**了 key」，不是「运行时 arguments 里有没有 key」：
    // 声明才是工具的身份，运行时 arguments 是模型可控的 —— 用它来判断
    // 「该不该校验」等于让攻击者自己选考卷。
    const declared = rest.length >= 2 ? rest[rest.length - 2] : undefined;
    // MCP SDK 先校验入参，再进入 guarded。只为有确定会话目标的工具按进程绑定调整
    // 输入契约，不能用 .default(令牌)，否则 tools/list 会暴露它。无 key 的群管工具不适用。
    const sessionTokenRequired = name.startsWith('qq_') && declared?.token && !declared.token.isOptional()
      && ((declared.key && !declared.key.isOptional())
        || (name === 'qq_send_burst' && declared.groupId && !declared.groupId.isOptional()));
    const boundTargetKey = SHARED_MEMORY_KEY_TOOLS.has(name)
      ? canonicalSharedMemoryKey(RAW_SELF_KEY_ENV)
      : SELF_KEY;
    const canUseBinding = Boolean(sessionTokenRequired && boundTargetKey && BOUND_AGENT_TOKEN_ENV
      && (name !== 'qq_send_burst' || SELF_KEY.startsWith('group:')));
    const schema = canUseBinding
      ? { ...declared, token: declared.token.optional().describe('可省略，使用当前会话绑定的令牌') }
      : declared;
    const handler = rest[rest.length - 1];
    const isClientLsSlim = scopePolicy.profile === 'client_ls_slim';
    const aliases = TOOL_ARGUMENT_ALIASES[name] || {};
    const required = new Set();
    for (const [canonical] of Object.entries(aliases)) {
      if (!schema[canonical].isOptional()) required.add(canonical);
    }
    const shape = {};
    if (isClientLsSlim) {
      const hiddenSet = CLIENT_LS_SLIM_HIDDEN_OPTIONAL_FIELDS[name] || null;
      for (const [fieldKey, fieldSchema] of Object.entries(schema || {})) {
        if (hiddenSet && hiddenSet.has(fieldKey) && fieldSchema?.isOptional?.()) continue;
        const compacted = compactFieldSchemaForClientLsSlim(name, fieldKey, fieldSchema);
        shape[fieldKey] = Object.prototype.hasOwnProperty.call(aliases, fieldKey)
          ? compacted.optional()
          : compacted;
      }
    } else {
      Object.assign(shape, schema);
      for (const [canonical, alternatives] of Object.entries(aliases)) {
        shape[canonical] = schema[canonical].optional();
        for (const alias of alternatives) shape[alias] = schema[canonical].optional().describe(`${canonical} 的别名；请只使用一种写法`);
      }
    }
    const strictCanonicalValidator = isClientLsSlim ? z.object(schema || {}).strict() : null;
    const guarded = async (args, ...tail) => {
      let canonicalArgs;
      try {
        canonicalArgs = foldArgumentAliases(args, aliases, required);
        if (strictCanonicalValidator) {
          const parsedStrict = strictCanonicalValidator.safeParse(canonicalArgs);
          if (!parsedStrict.success) {
            const msg = parsedStrict.error?.issues?.map((i) => `${i.path.join('.') || 'args'}: ${i.message}`).join('; ') || '参数校验失败';
            return { content: [{ type: 'text', text: `参数错误：${msg}` }], isError: true };
          }
          canonicalArgs = parsedStrict.data;
        }
      }
      catch (error) { return { content: [{ type: 'text', text: `参数错误：${error.message}` }], isError: true }; }
      if (SHARED_MEMORY_KEY_TOOLS.has(name)) {
        const denial = sharedMemoryKeyGuard(canonicalArgs?.key);
        if (denial) return { content: [{ type: 'text', text: denial }], isError: true };
      } else if (Object.prototype.hasOwnProperty.call(schema, 'key')) {
        const denial = selfKeyGuard(canonicalArgs?.key);
        if (denial) {
          return { content: [{ type: 'text', text: denial }], isError: true };
        }
      } else if (Object.prototype.hasOwnProperty.call(schema, 'groupId')) {
        const denial = selfKeyGuard(`group:${canonicalArgs?.groupId ?? ''}`);
        if (denial) return { content: [{ type: 'text', text: denial }], isError: true };
      } else if (name === 'qq_send_private_message' && Object.prototype.hasOwnProperty.call(schema, 'userId')) {
        const denial = selfKeyGuard(`private:${canonicalArgs?.userId ?? ''}`);
        if (denial) return { content: [{ type: 'text', text: denial }], isError: true };
      }
      const biliScopeDenial = enforcePrivateBiliDouyinSelfScope(name, canonicalArgs);
      if (biliScopeDenial) {
        return { content: [{ type: 'text', text: biliScopeDenial }], isError: true };
      }
      // 别名、精简模式二次校验和当前会话校验均已通过。显式非空令牌仍由桥接鉴权，
      // 不用绑定值覆盖错误或过期的令牌，也不修改模型传来的原始参数。
      if (sessionTokenRequired) {
        const supplied = canonicalArgs.token;
        if (supplied !== undefined && typeof supplied !== 'string') {
          return { content: [{ type: 'text', text: '会话令牌格式无效' }], isError: true };
        }
        const token = supplied?.trim() || (canUseBinding ? BOUND_AGENT_TOKEN_ENV : '');
        if (!token) return { content: [{ type: 'text', text: '缺少当前会话令牌' }], isError: true };
        canonicalArgs.token = token;
        if (canUseBinding && declared.key && SELF_KEY_PRESERVED) canonicalArgs.key = SELF_KEY_PRESERVED;
      }
      return handler(canonicalArgs, ...tail);
    };
    // 旧 tool(rawShape) 的默认策略是 strip；改用公开注册接口保留 strict，未知键明确失败。
    registeredTools.set(name, guarded);
    const effectiveDesc = (isClientLsSlim && CLIENT_LS_SLIM_TOOL_DESCRIPTIONS[name])
      ? CLIENT_LS_SLIM_TOOL_DESCRIPTIONS[name]
      : rest[0];
    const effectiveInputSchema = isClientLsSlim
      ? z.object(shape).passthrough()
      : z.object(shape).strict();
    return registerTool(name, { description: effectiveDesc, inputSchema: effectiveInputSchema }, guarded);
  };
}

server.tool(
  'qq_status',
  '查询 QQ 机器人登录状态与账号信息（只读）。',
  {},
  async () => {
    try {
      const login = await onebot('get_login_info');
      let status = {};
      try { status = await onebot('get_status'); } catch {}
      return { content: [{ type: 'text', text: serializeModelData({ ...login, online: status.online, good: status.good }) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查询失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

// ── 旧只读工具：**按启动时的桥接模式决定是否注册** ─────────────────────────
//
// 为什么必须在注册期就砍掉（而不是只在调用期 403）：
//   每个工具的描述 + 参数 schema 都随 system prompt 在**每一次**请求里重发。
//   实测一份 reserved2 会话的请求头是「58 个工具 / 45.5 KB schema（≈14k token/次）」，
//   其中 3 个旧只读工具在 reserved2 下**必然**返回 403，却照样占着 2500+ 字节；
//   更要命的是它们会诱导模型误调（实测 turn10 有一次 qq_get_group_members → 403，白烧一步）。
//   本文件开头（TOOL_CONFIG_FLAGS 那段）已经为「关掉的工具」立过同样的规矩，这里补齐模式维度。
//
// 语义：旧只读工具没有会话令牌，`legacyReadToolAllowed()` 只放行 closed-agent。
//   所以只有在 closed-agent 下注册它们才有意义。探测失败（读不到状态文件）时按「注册」处理：
//   那种情况下所有 QQ 工具都不可用，少注册只会让模型看到更少的失败路径，不必激进。
//
// ⚠️ 为什么读 `state/mode.json` 而**不**去问 `/api/status`：
//   注册发生在模块加载期，走网络就得用 top-level await；而本文件会被若干离线回归
//   （test-audit-security-mcp.mjs）用 `vm`/`new Function` 求值，那里没有 TLA —— 会直接
//   `ReferenceError: await is not defined`，把整批断言打红。模式文件是桥接每次切换模式时
//   原子写出的（bridge.js 的 writeMode），与 `/api/status` 同源，读盘既准确又是同步的。
const bootBridgeMode = (() => {
  try {
    const raw = fs.readFileSync(path.join(ROOT, 'state', 'mode.json'), 'utf8');
    const parsed = JSON.parse(raw);
    return String(parsed?.mode ?? '').trim();
  } catch { return ''; }
})();
const registerLegacyReadTools = bootBridgeMode === '' || bootBridgeMode === 'closed-agent';
if (!registerLegacyReadTools) {
  console.error(`[onebot-safe] 当前桥接模式 ${bootBridgeMode}：不注册旧只读工具（qq_list_groups / qq_get_group_history），改用带令牌的 v2 读工具`);
}

if (registerLegacyReadTools) {
server.tool(
  'qq_list_groups',
  '列出机器人所在的全部 QQ 群（只读）：群号、群名。',
  {},
  async () => {
    // 旧只读工具没有 agent token：只允许在封闭 agent（管理员私聊）里使用。
    // 判定失败一律拒绝（fail-closed），不依赖「看到某个模式才拒绝」的黑名单写法。
    try {
      if (!(await legacyReadToolAllowed())) {
        return { content: [{ type: 'text', text: '旧只读工具仅在封闭 agent（管理员私聊）模式可用；其它模式请使用带会话令牌的 v2 读工具' }], isError: true };
      }
    } catch (error) {
      return { content: [{ type: 'text', text: `无法确认当前模式，拒绝执行：${error?.message ?? error}` }], isError: true };
    }
    try {
      const a = getAccess();
      const data = await onebot('get_group_list');
      const list = (Array.isArray(data) ? data : (data?.data ?? []))
          .filter((g) => isAllowed(a.allowGroups, a.denyGroups, g.group_id, a.allowAllWhenEmpty))
          .map((g) => ({ group_id: g.group_id, group_name: g.group_name }));
      return { content: [{ type: 'text', text: serializeModelData(list) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查询失败：${error?.message ?? error}` }], isError: true };
    }
  }
);
}

// 群成员列表：**换成 v2 形态**（key + token）。
//
// 为什么不再沿用旧的无令牌版本：它是 qq-chat-v2 预设里唯一被点名的"拿 QQ 号"的途径
// （见 dsh/agent-presets/qq-chat-v2/agent.cordis.yml 第 6 条），但旧版在 reserved2 下必然 403
// —— 预设教模型用一个永远失败的工具，等于每次都白烧一步。改成 v2 后同一个名字在两种模式下都成立。
server.tool(
  'qq_get_group_members',
  '列出指定群的成员（只读）：QQ 号、昵称、群名片。等特定的人、要 @ 某个人、或需要确认谁在群里时用；QQ 号取返回里的 userId。只返回白名单群，且只读取桥接允许的会话。',
  {
    key: z.string().describe('会话 key，格式 qq:group:群号（仅支持群聊）'),
    token: z.string().optional().describe('会话令牌（见唤醒提示中的【会话令牌】；closed-agent 模式不需要）'),
    limit: z.number().optional().describe('最多返回多少成员，默认 50，最大 100')
  },
  async ({ key, token, limit }) => {
    try {
      const q = new URLSearchParams({ key });
      if (limit != null) q.set('limit', String(limit));
      // token 可选：closed-agent（管理员私聊）里代理没有会话令牌，走的是操作者路径；
      // 桥接那边的白名单/模式判定对**这条**请求同样生效（不依赖 header 是否存在）。
      const data = await agentApi(`/api/socialV2/group-members?${q.toString()}`, token ? { headers: { 'x-agent-token': token } } : {});
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取群成员失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

if (registerLegacyReadTools) {
server.tool(
  'qq_get_group_history',
  '获取指定群的最近消息历史（只读）。messageSeq 可选：从该消息序号往前取。注意：是否可用取决于 OneBot 网关 是否实现 get_group_msg_history。',
  { groupId: z.union([z.number(), z.string()]).describe('群号'), messageSeq: z.number().optional().describe('起始消息序号（可选）') },
  async ({ groupId, messageSeq }) => {
    const g = String(groupId);
    try {
      if (!(await legacyReadToolAllowed())) {
        return { content: [{ type: 'text', text: '旧只读工具仅在封闭 agent（管理员私聊）模式可用；其它模式请使用带会话令牌的 v2 读工具' }], isError: true };
      }
    } catch (error) {
      return { content: [{ type: 'text', text: `无法确认当前模式，拒绝读取：${error?.message ?? error}` }], isError: true };
    }
    const a = getAccess();
    if (!isAllowed(a.allowGroups, a.denyGroups, g, a.allowAllWhenEmpty)) {
      return { content: [{ type: 'text', text: `拒绝：群 ${g} 不在只读白名单中` }], isError: true };
    }
    try {
      const params = { group_id: Number(g) };
      if (messageSeq !== undefined) params.message_seq = messageSeq;
      const data = await onebot('get_group_msg_history', params);
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查询失败：${error?.message ?? error}` }], isError: true };
    }
  }
);
}

server.tool(
  'qq_send_group_message',
  '向指定 QQ 群发送一条纯文本消息；如需引用某条消息，可传 replyToMessageId（非零整数，可为负数），可先用 qq_get_recent_messages / qq_get_message_detail 查询。二代模式（reserved2）下这是可用的发送工具之一，但优先使用 qq_send_message；reserved2 下调用时必须携带会话令牌 token，否则会被拒绝。不要在发送后输出“已发送”类汇报。目标群必须命中系统白名单（config.json 的 allow.groups），否则拒绝。',
  {
    groupId: z.union([z.number(), z.string()]).describe('群号（必须在白名单内）'),
    message: z.string().describe('消息文本，纯文本，不要用 Markdown 或 CQ 码'),
    replyToMessageId: z.union([z.number(), z.string()]).optional().describe('要引用/回复的消息 id（非零整数，可为负数，可选）'),
    token: z.string().optional().describe('二代会话令牌（reserved2 模式下必填；closed-agent 模式不需要）')
  },
  async ({ groupId, message, replyToMessageId, token }) => {
    try {
      const cleanMessage = unquoteJsonString(message);
      const data = await agentApi('/api/send/group', {
        method: 'POST',
        // token 既放 body（兼容旧调用）又放 header：桥接的「agent 流量」判定基于 header，
        // 只带 body 会让这条请求在桥接眼里像控制台请求，绕过 agent 专用的闸门与审计。
        ...(token ? { headers: { 'x-agent-token': token } } : {}),
        body: JSON.stringify({ groupId: String(groupId), message: cleanMessage, replyToMessageId, token: token || undefined })
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `发送失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_reply',
  '在指定 QQ 群里引用/回复某条消息，并发送一条文本。适合群消息很多、需要明确“我回的是哪条”时使用；replyToMessageId 是被引用消息的 id（非零整数，QQ 消息 id 可能为负数），可先用 qq_get_recent_messages / qq_get_unread_messages / qq_get_message_detail 查到具体消息内容和 id。发送前桥接会校验该 id 存在且属于当前会话。二代模式下这是你正常可用的引用工具，但不要每条都引用。只有以下情况才需要引用：① 你这条消息指向的人或消息并非最新一条别人的消息（也就是你在回更早的某条）；② 你连续几句话里不同消息指代的是不同的消息或不同的人。其他情况（上下文唯一、刚在接同一条最新消息）不要引用，别让对方猜，也别为了用工具而用。reserved2 下调用时必须携带会话令牌 token。目标群必须命中系统白名单（config.json 的 allow.groups），否则拒绝。',
  {
    groupId: z.union([z.number(), z.string()]).describe('群号（必须在白名单内）'),
    replyToMessageId: z.union([z.number(), z.string()]).describe('被引用/回复的消息 id（非零整数，可为负数）'),
    message: z.string().describe('要发送的文本，纯文本，不要用 Markdown 或 CQ 码'),
    token: z.string().optional().describe('二代会话令牌（reserved2 模式下必填；closed-agent 模式不需要）')
  },
  async ({ groupId, replyToMessageId, message, token }) => {
    try {
      const cleanMessage = unquoteJsonString(message);
      const data = await agentApi('/api/send/reply', {
        method: 'POST',
        ...(token ? { headers: { 'x-agent-token': token } } : {}),
        body: JSON.stringify({ groupId: String(groupId), replyToMessageId, message: cleanMessage, token: token || undefined })
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `发送失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_send_private_message',
  '向指定 QQ 好友发送一条私聊消息。若提供 replyToMessageId，会以 QQ 引用/回复形式发出（引用条 + 文本）。replyToMessageId 必须是非零整数消息 id（QQ 消息 id 可能为负数），可先用 qq_get_message_detail 查询。二代模式（reserved2）下这是可用的发送工具之一，但优先使用 qq_send_message；调用时必须携带会话令牌 token，否则会被拒绝。不要在发送后输出“已发送”类汇报。目标 QQ 必须命中系统白名单（config.json 的 allow.private），否则拒绝。',
  {
    userId: z.union([z.number(), z.string()]).describe('好友 QQ 号（必须在白名单内）'),
    message: z.string().describe('消息文本，纯文本，不要用 Markdown 或 CQ 码'),
    replyToMessageId: z.union([z.number(), z.string()]).optional().describe('要引用/回复的消息 id（非零整数，可为负数，可选）'),
    token: z.string().optional().describe('二代会话令牌（reserved2 模式下必填；closed-agent 模式不需要）')
  },
  async ({ userId, message, replyToMessageId, token }) => {
    try {
      const cleanMessage = unquoteJsonString(message);
      const data = await agentApi('/api/send/private', {
        method: 'POST',
        ...(token ? { headers: { 'x-agent-token': token } } : {}),
        body: JSON.stringify({ userId: String(userId), message: cleanMessage, replyToMessageId, token: token || undefined })
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `发送失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

// ── 二代仿真模式（reserved2）工具 ─────────────────────────────────────────
server.tool(
  'qq_get_prompt',
  '查看当前二代仿真模式的提示词/角色/推荐值/可用工具/当前唤醒配置（只读）。',
  {
    key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    section: z.enum(['all', 'role', 'config', 'memory']).optional().describe('按需只读取指定分块，避免单次返回过长被截断：回顾角色卡/人设请传 "role"；查唤醒与工具配置传 "config"；查会话记忆传 "memory"；默认 "all"')
  },
  async ({ key, token, section }) => {
    try {
      const secQuery = section ? `&section=${encodeURIComponent(section)}` : '';
      const data = await agentApi(`/api/socialV2/prompt?key=${encodeURIComponent(key)}${secQuery}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取提示词失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_unread_messages',
  '查看未读消息，不自动标记已读。大量积压或快照 partial=true 时，用 afterSeq=readThroughSeq 从水位后按时间顺序补读；从最早未读开始传 0。',
  {
    key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    limit: z.number().optional().describe('最多返回条数，默认 30，最大 100'),
    afterSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('读取本地 seq 大于此水位的最早一页；省略则沿用返回最新一页的旧行为')
  },
  async ({ key, token, limit, afterSeq }) => {
    try {
      const data = await agentApi(`/api/socialV2/unread?key=${encodeURIComponent(key)}&limit=${limit ?? 30}${afterSeq === undefined ? '' : `&afterSeq=${afterSeq}`}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取未读消息失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_recent_messages',
  '查看指定会话的最近消息（只读），支持 offset 扩大范围；若需按关键词/发言人/时间翻查更早历史聊天，请使用 qq_search_history / qq_get_history_context。',
  {
    key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    limit: z.number().optional().describe('最多返回条数，默认 20，最大 100'),
    offset: z.number().optional().describe('跳过最近 N 条，用于向前翻看更早消息，默认 0')
  },
  async ({ key, token, limit, offset }) => {
    try {
      const data = await agentApi(`/api/socialV2/recent?key=${encodeURIComponent(key)}&limit=${limit ?? 20}&offset=${offset ?? 0}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取最近消息失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

function parseFlexibleTimeMs(val) {
  if (val === undefined || val === null || val === '') return 0;
  if (typeof val === 'number' && Number.isFinite(val)) return val > 0 && val < 1e12 ? val * 1000 : val;
  const s = String(val).trim();
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return n > 0 && n < 1e12 ? n * 1000 : n;
  }
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

server.tool(
  'qq_search_history',
  '在当前会话的更早历史聊天记录中按关键词、发言人或时间范围分页检索（只读，严格单会话隔离）。命中后可拿条目的 id 传给 qq_get_history_context 查看前后完整上下文。',
  {
    key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    query: z.string().optional().describe('检索关键词（可选；省略时按时间倒序浏览历史记录）'),
    sender: z.string().optional().describe('按发言人昵称模糊过滤（可选）'),
    userId: z.string().optional().describe('按发言人 QQ 号精确过滤（可选）'),
    daysAgo: z.number().optional().describe('仅查最近 N 天内（例如 7 表示最近 7 天，可选）'),
    startTime: z.union([z.number(), z.string()]).optional().describe('起始时间（毫秒时间戳或 ISO 日期字符串，可选）'),
    endTime: z.union([z.number(), z.string()]).optional().describe('结束时间（毫秒时间戳或 ISO 日期字符串，可选）'),
    limit: z.number().optional().describe('单页条数，默认 15，最大 50'),
    offset: z.number().optional().describe('翻页偏移量，默认 0')
  },
  async ({ key, token, query, sender, userId, daysAgo, startTime, endTime, limit, offset }) => {
    try {
      const qs = new URLSearchParams({ key });
      if (query) qs.set('q', query);
      if (sender) qs.set('sender', sender);
      if (userId) qs.set('userId', userId);
      if (Number(daysAgo) > 0) qs.set('daysAgo', String(daysAgo));
      const afterMs = parseFlexibleTimeMs(startTime);
      const beforeMs = parseFlexibleTimeMs(endTime);
      if (afterMs > 0) qs.set('afterTs', String(afterMs));
      if (beforeMs > 0) qs.set('beforeTs', String(beforeMs));
      if (limit !== undefined) qs.set('limit', String(limit));
      if (offset !== undefined) qs.set('offset', String(offset));
      const data = await agentApi(`/api/socialV2/history-search?${qs.toString()}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `历史聊天检索失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_history_context',
  '按历史消息 eventId 还原前后上下文对话，或传 beforeId/limit 沿时间轴继续向前翻页查老聊天（只读，严格单会话隔离）。',
  {
    key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    eventId: z.number().optional().describe('来自 qq_search_history 的历史消息 id；传入时返回该条前后的对话上下文'),
    before: z.number().optional().describe('与 eventId 配合：锚点前取几条，默认 6，最大 20'),
    after: z.number().optional().describe('与 eventId 配合：锚点后取几条，默认 6，最大 20'),
    beforeId: z.number().optional().describe('不传 eventId 时按时间轴向前翻页：取 id 小于此值的更早消息'),
    limit: z.number().optional().describe('向前翻页条数，默认 20，最大 50')
  },
  async ({ key, token, eventId, before, after, beforeId, limit }) => {
    try {
      const qs = new URLSearchParams({ key });
      if (Number(eventId) > 0) qs.set('eventId', String(eventId));
      if (before !== undefined) qs.set('before', String(before));
      if (after !== undefined) qs.set('after', String(after));
      if (Number(beforeId) > 0) qs.set('beforeId', String(beforeId));
      if (limit !== undefined) qs.set('limit', String(limit));
      const data = await agentApi(`/api/socialV2/history-context?${qs.toString()}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取历史上下文失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_social_state',
  '查看指定会话的二代仿真状态：WakeConfig、未读数、上次唤醒原因、上次发言时间等（只读）。',
  { key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'), token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）') },
  async ({ key, token }) => {
    try {
      const data = await agentApi(`/api/socialV2/state?key=${encodeURIComponent(key)}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取状态失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_mark_read',
  '将指定会话已查看的未读消息标记为已读。throughSeq 使用最近读取结果的 readThroughSeq，避免清除读取后才到达的新消息；省略 throughSeq 会按旧行为清空当前全部未读，因此推荐始终带上水位。注意：每次设置潜水/下一次唤醒前，桥接要求先用 qq_wait_for_messages(timeoutMs=300000) 完成一次沉睡前观察：5 分钟内没人说话可 mark_read 收尾沉睡；期间有人发新消息则先查看 newMessages，判断不需要你参与也可直接 mark_read 收尾；若你参与了回复，则下次想睡需重新等待观察窗口。',
  {
    key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    throughSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('本次确认已读的消息水位，使用已查看结果中的 readThroughSeq；不会清除更晚到达的消息')
  },
  async ({ key, token, throughSeq }) => {
    try {
      const data = await agentApi('/api/socialV2/mark-read', { method: 'POST', body: JSON.stringify({ key, throughSeq }), headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `标记已读失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_set_wake_config',
  '设置指定会话的二代唤醒条件（仅支持无限潜水 + 条件触发，已移除有限定时自唤醒闹钟）：可配置 mode（diving/active）与触发条件（@、名字、关键词、提问、拍一拍、概率、anyMessage、指定成员 speakerIds）。若同时传入 throughSeq 可一步完成标已读收尾；普通回复优先直接用 qq_send_message(throughSeq=...) 一步收尾，无需额外调用本工具。',
  {
    key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    throughSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('可同时确认已读：使用已查看结果中的 readThroughSeq，省去额外 qq_mark_read；不传则只设置唤醒配置。若 markRead 工具被关闭，该水位会被忽略，本工具只设置唤醒配置'),
    config: z.object({
      mode: z.string().optional().describe('diving=潜水，active=活跃；兼容 silent/quiet/sleep/normal/潜水/安静/正常 表示 diving'),
      infinite: z.boolean().optional().describe('保留兼容字段，桥接统一按 true（无限期条件触发）处理'),
      sleepMs: z.number().optional().describe('已废弃兼容字段，忽略'),
      sleepUntil: z.string().optional().describe('已废弃兼容字段，忽略'),
      triggers: z.object({
        atMention: z.boolean().optional().describe('被 @ 或引用自己时唤醒'),
        nameMention: z.boolean().optional().describe('被叫名字/昵称时唤醒'),
        speakerIds: z.array(z.union([z.number(), z.string()])).max(20).optional().describe('指定群友 QQ 号数组：这些群友中任意一位发言时唤醒（可选，最多 20 个，不设置则不启用；私聊不适用，设置会被桥接清除；可从 qq_get_active_members / qq_get_group_members / qq_get_message_detail 的 userId/user_id 获取）'),
        keywords: z.union([z.array(z.union([z.string(), z.number()])), z.string()]).optional().describe('出现任意关键词时唤醒；可传数组或逗号/顿号/空白分隔的字符串'),
        question: z.boolean().optional().describe('被直接提问/点名挑战时唤醒'),
        poke: z.boolean().optional().describe('有人拍一拍时唤醒（群聊包括拍你和拍别人，私聊为对方拍你）'),
        anyMessage: z.boolean().optional().describe('任意新消息都唤醒（活跃模式）'),
        probability: z.number().optional().describe('普通消息按该概率随机唤醒（0~1）'),
        at: z.boolean().optional().describe('atMention 的别名'),
        name: z.boolean().optional().describe('nameMention 的别名'),
        keyword: z.union([z.array(z.union([z.string(), z.number()])), z.string(), z.boolean()]).optional().describe('keywords 的别名，需要具体关键词；布尔值会明确拒绝'),
        prob: z.number().optional().describe('probability 的别名')
      }).strict().optional(),
      batchWindowMs: z.number().optional().describe('多条消息合并唤醒窗口（毫秒，>=1000）')
    }).strict().describe('要设置的唤醒配置，缺省字段保留原值；未知字段会明确报错')
  },
  async ({ key, token, config, throughSeq }) => {
    try {
      const canonicalConfig = normalizeWakeArguments(config);
      const data = await agentApi('/api/socialV2/wake-config', { method: 'POST', body: JSON.stringify({ key, config: canonicalConfig, throughSeq }), headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `设置唤醒配置失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_send_burst',
  '在指定 QQ 群分多条发送消息（二代仿真模式专用），桥接会按真人化随机间隔发送。暂不支持引用，需要引用请用 qq_reply。注意：数组里的每个字符串就是一条 QQ 消息，字符串内部不要用空格分隔中文短句，需要多条请用数组元素；每条消息要读起来完整，不要把同一句话拆到两条里。',
  {
    groupId: z.union([z.number(), z.string()]).describe('群号（必须在白名单内）'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    messages: z.union([z.array(z.string()).min(1), z.string()]).describe('要发送的消息数组，每条为纯文本；也兼容传入 JSON 数组字符串')
  },
  async ({ groupId, token, messages }) => {
    try {
      const key = `group:${groupId}`;
      let finalMessages = messages;
      if (typeof finalMessages === 'string') {
        const trimmed = finalMessages.trim();
        // 兼容模型把数组序列化成 JSON 字符串传入的情况，例如 "[...]"。
        if (trimmed.startsWith('[')) {
          try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) finalMessages = parsed.map(String);
          } catch {}
        } else if (trimmed.startsWith('"')) {
          // 兼容模型把单条消息序列化成 JSON 字符串的情况，例如 "\"你好\"" → "你好"。
          try {
            const parsed = JSON.parse(trimmed);
            if (typeof parsed === 'string') finalMessages = parsed;
            else if (Array.isArray(parsed)) finalMessages = parsed.map(String);
          } catch {}
        }
      }
      const data = await agentApi('/api/socialV2/send-burst', {
        method: 'POST',
        body: JSON.stringify({ key, messages: finalMessages }),
        headers: { 'x-agent-token': token },
        timeoutMs: 300000
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `分条发送失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_send_message',
  '统一发送工具（强烈推荐一步到位用法）：可发一条或多条文字，同时可顺带传 stickerId 配发一张独立气泡表情包，并传 throughSeq（快照里的 readThroughSeq）一步完成已读收尾（无需再额外调用 qq_send_sticker 与 qq_mark_read，大幅节省回合步数）。二代仿真模式专用。注意：字符串=一条消息，数组=多条消息；每个字符串内部不要用空格分隔中文短句；只有指向非最新消息时才需传 replyToMessageId 引用。',
  {
    key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    messages: z.union([z.string(), z.array(z.string()).min(1)]).describe('要发送的内容：字符串=一条；数组=分多条'),
    throughSeq: z.union([z.number(), z.string()]).optional().describe('推荐必传：顺带确认已读的水位 readThroughSeq（见唤醒快照），发完即自动完成本轮已读收尾，免去再调 qq_mark_read'),
    stickerId: z.string().optional().describe('可选：发完文字后顺带作为单独气泡发出的表情包 ID（见唤醒提示中的常用表情列表），免去再调 qq_send_sticker'),
    kaomoji: z.string().optional().describe('可选：在文字回复末尾点缀一个颜文字（可填 48 类情绪/场景词如 开心/猫猫/傲娇/贴贴/吃瓜/摸鱼/敲代码/打游戏/晚安 或 happy/cat/shy/shrug 等，也可直接在正文中写 {{k:开心}} 自动替换不重样颜文字；受控制台颜文字开关与发送频率控制）'),
    replyToMessageId: z.union([z.number(), z.string()]).optional().describe('要引用/回复的消息 id（非零整数，可为负数，可选）'),
    atUserId: z.union([z.number(), z.string()]).optional().describe('要 @ 的群成员 QQ 号（群聊中用于点名某个人；与引用二选一即可，不要滥用）'),
    gapMode: z.enum(['auto', 'fixed', 'byLength']).optional().describe('auto=桥接随机；fixed=固定间隔；byLength=按字数计算'),
    gapMs: z.number().optional().describe('fixed 模式下的统一间隔（毫秒）'),
    gaps: z.array(z.number()).optional().describe('fixed 模式下逐条间隔（长度=条数-1）'),
    affectionDelta: z.number().min(-10).max(10).optional().describe('可选：根据本轮互动质量对目标发言人动态加减好感度（-8~+6，普通日常不传或填0；暖心投缘+1~+5；熟人善意斗嘴0~-1；冒犯惹厌/骚扰-2~-8；后端自带高好感阻尼防崩）'),
    affectionTrustDelta: z.number().min(-10).max(10).optional().describe('可选：信任度变动（护短撑腰/靠谱守信/真心倾诉 +0.5~+3；背刺爽约/欺骗 -2~-5；不传时随正向好感平滑联动）'),
    affectionIntimacyDelta: z.number().min(-10).max(10).optional().describe('可选：亲密度变动（深度交心/专属默契 +0.5~+3；冷漠划清界限 -1~-4；不传时随正向好感平滑联动）'),
    affectionReason: z.string().max(100).optional().describe('可选：好感度变动简短原因（如“老大护短安慰”“熟人互损斗嘴”“故意挑衅”）'),
    affectionTarget: z.string().max(48).optional().describe('群聊强烈推荐必传：指定本次加减好感的目标群友昵称或 QQ 号，严防多人插话时加错对象（私聊自动识别）'),
    affectionFriendlyBanter: z.boolean().optional().describe('可选：若属于熟人之间善意玩梗/傲娇斗嘴设为 true，触发熟人斗嘴免伤保护'),
    affectionEmotionTag: z.string().max(32).optional().describe('可选：情绪烙印标签（如 warm / happy / annoyed / touched）'),
    affectionEmotionLabel: z.string().max(40).optional().describe('可选：短时情绪烙印描述（如“因为被贴心记挂而心情变暖”）'),
    affectionMilestone: z.string().max(60).optional().describe('可选：若本轮达成了显著关系里程碑事件，记录简短一句话'),
  },
  async ({ key, token, messages, throughSeq, stickerId, kaomoji, replyToMessageId, atUserId, gapMode, gapMs, gaps, affectionDelta, affectionTrustDelta, affectionIntimacyDelta, affectionReason, affectionTarget, affectionFriendlyBanter, affectionEmotionTag, affectionEmotionLabel, affectionMilestone }) => {
    try {
      let finalMessages = messages;
      if (typeof finalMessages === 'string') {
        const trimmed = finalMessages.trim();
        // 兼容模型把数组序列化成 JSON 字符串传入的情况，例如 "[...]"。
        if (trimmed.startsWith('[')) {
          try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) finalMessages = parsed.map(String);
          } catch {}
        } else if (trimmed.startsWith('"')) {
          // 兼容模型把单条消息序列化成 JSON 字符串的情况，例如 "\"你好\"" → "你好"。
          try {
            const parsed = JSON.parse(trimmed);
            if (typeof parsed === 'string') finalMessages = parsed;
            else if (Array.isArray(parsed)) finalMessages = parsed.map(String);
          } catch {}
        }
      }
      const data = await agentApi('/api/socialV2/send-message', {
        method: 'POST',
        body: JSON.stringify({
          key,
          messages: finalMessages,
          ...(throughSeq !== undefined && throughSeq !== null && String(throughSeq).trim() !== ''
            ? { throughSeq: Number.isFinite(Number(throughSeq)) ? Number(throughSeq) : throughSeq }
            : {}),
          ...(stickerId ? { stickerId: String(stickerId).trim() } : {}),
          ...(kaomoji ? { kaomoji: String(kaomoji).trim() } : {}),
          replyToMessageId,
          atUserId: atUserId ?? null,
          gapMode,
          gapMs,
          gaps,
          ...(affectionDelta !== undefined ? { affectionDelta } : {}),
          ...(affectionTrustDelta !== undefined ? { affectionTrustDelta } : {}),
          ...(affectionIntimacyDelta !== undefined ? { affectionIntimacyDelta } : {}),
          ...(affectionReason ? { affectionReason: String(affectionReason).trim() } : {}),
          ...(affectionTarget ? { affectionTarget: String(affectionTarget).trim() } : {}),
          ...(affectionFriendlyBanter !== undefined ? { affectionFriendlyBanter: Boolean(affectionFriendlyBanter) } : {}),
          ...(affectionEmotionTag ? { affectionEmotionTag: String(affectionEmotionTag).trim() } : {}),
          ...(affectionEmotionLabel ? { affectionEmotionLabel: String(affectionEmotionLabel).trim() } : {}),
          ...(affectionMilestone ? { affectionMilestone: String(affectionMilestone).trim() } : {}),
        }),
        headers: { 'x-agent-token': token },
        timeoutMs: 300000
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `发送失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_adjust_affection',
  '独立调整指定会话目标成员的六级好感度（-20~100：不喜/正常/熟悉/亲近/亲密/思慕）。平时若发文字回复，优先直接在 qq_send_message 中顺带传 affectionDelta 一步完成；仅在不回文字直接潜水扣分、只发表情包/拍一拍或需对多位群友分别评估时调用本工具。后端自带高好感阻尼防崩与条目锁定保护。',
  {
    key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    delta: z.number().min(-10).max(10).describe('好感度变动值（推荐 -8 ~ +6，支持 0.5 步进）'),
    trustDelta: z.number().min(-10).max(10).optional().describe('可选：信任度变动（-5 ~ +5；护短守信/靠谱倾诉可传 +0.5~+3，不传时按好感变化自动联动）'),
    intimacyDelta: z.number().min(-10).max(10).optional().describe('可选：亲密度变动（-5 ~ +5；不传时按好感变化自动联动）'),
    reason: z.string().min(1).max(100).describe('好感度变动简短原因（如“真诚帮忙解答”“无礼刷屏挑衅”“熟人玩梗斗嘴”）'),
    target: z.string().max(48).optional().describe('群聊强烈推荐必传：目标群友昵称或 QQ 号，防止多人发言时加错对象（私聊无需传）'),
    isFriendlyBanter: z.boolean().optional().describe('是否为熟人之间的善意玩梗/日常斗嘴（true 时触发斗嘴免伤保护）'),
    emotionTag: z.string().max(32).optional().describe('可选：情绪烙印标签'),
    emotionLabel: z.string().max(40).optional().describe('可选：短时情绪烙印描述'),
    milestone: z.string().max(60).optional().describe('可选：关系里程碑事件简述'),
  },
  async ({ key, token, delta, trustDelta, intimacyDelta, reason, target, isFriendlyBanter, emotionTag, emotionLabel, milestone }) => {
    try {
      const data = await agentApi('/api/socialV2/affection-adjust', {
        method: 'POST',
        body: JSON.stringify({
          key,
          delta,
          ...(trustDelta !== undefined ? { trustDelta } : {}),
          ...(intimacyDelta !== undefined ? { intimacyDelta } : {}),
          reason: String(reason || '').trim(),
          ...(target ? { target: String(target).trim() } : {}),
          isFriendlyBanter: Boolean(isFriendlyBanter),
          ...(emotionTag ? { emotionTag: String(emotionTag).trim() } : {}),
          ...(emotionLabel ? { emotionLabel: String(emotionLabel).trim() } : {}),
          ...(milestone ? { milestone: String(milestone).trim() } : {}),
        }),
        headers: { 'x-agent-token': token },
        timeoutMs: 15000,
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `调整好感度失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

if (cfg.socialV2?.tools?.sendPoke !== false) {
  server.tool(
    'qq_send_poke',
    '发送 QQ 拍一拍（群聊/私聊）。适合用“戳一下”代替一句废话、提醒对方、自然回应别人的拍一拍，或偶尔主动戳一下正在聊的人/熟人——这样更拟真；但别频繁，真人不会一直戳人。群聊可传 targetUserId（填群友 QQ 号或群内昵称，刚被某人拍了也可省略自动回拍；不确定 QQ 号也可调 qq_get_group_members）；私聊可不传 targetUserId。单拍不说话时可顺带传 throughSeq（快照 readThroughSeq）一步完成已读收尾。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号 或 qq:private:QQ号（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      targetUserId: z.union([z.number(), z.string()]).optional().describe('要拍的群友 QQ 号或群昵称（群聊刚被拍时省略则自动回拍；私聊可选）'),
      throughSeq: z.union([z.number(), z.string()]).optional().describe('可选：顺带确认已读的水位 readThroughSeq，单拍不说话时一步完成已读收尾'),
    },
    async ({ key, token, targetUserId, throughSeq }) => {
      try {
        const data = await agentApi('/api/socialV2/send-poke', {
          method: 'POST',
          body: JSON.stringify({
            key,
            targetUserId: targetUserId != null ? String(targetUserId) : '',
            ...(throughSeq !== undefined && throughSeq !== null && String(throughSeq).trim() !== ''
              ? { throughSeq: Number.isFinite(Number(throughSeq)) ? Number(throughSeq) : throughSeq }
              : {}),
          }),
          headers: { 'x-agent-token': token },
          timeoutMs: 60000,
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `拍一拍失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.tools?.reactEmoji !== false) {
  server.tool(
    'qq_react_emoji',
    '对指定 QQ 消息贴表情回应（类似点赞/哈哈/吃瓜，不发送新消息，也不打断群聊）。适合不想发言时随手互动，或认同群友发言。messageId 支持真实 QQ message_id 或最近消息里的 seq；常见表情 ID 示例：76(赞)、66(爱心)、14(微笑)、5(流泪)、176(点赞)、128077(👍)、128514(😂)。需协议端支持（如 NapCat / LLOneBot）。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      messageId: z.union([z.number(), z.string()]).describe('目标消息 ID（真实 messageId 或消息序号 seq）'),
      emojiId: z.union([z.number(), z.string()]).describe('QQ 表情 ID 或 Unicode 码点数字（如 76、66、128077、128514）'),
      set: z.boolean().optional().describe('true=贴上表情（默认），false=取消已贴表情')
    },
    async ({ key, token, messageId, emojiId, set }) => {
      try {
        const data = await agentApi('/api/socialV2/react-emoji', {
          method: 'POST',
          body: JSON.stringify({
            key,
            messageId: String(messageId),
            emojiId: String(emojiId),
            set: set !== false,
          }),
          headers: { 'x-agent-token': token },
          timeoutMs: 30000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `贴表情失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.tools?.recallMessage !== false) {
  server.tool(
    'qq_recall_message',
    '撤回机器人自己近期发出的 QQ 消息。安全限制：仅允许撤回你自己刚刚发出的消息（从 qq_get_my_recent_messages / 返回的 messageIds 获取），严禁尝试撤回群友消息。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      messageId: z.union([z.number(), z.string()]).describe('要撤回的自己刚发出的消息 messageId 或序号 seq')
    },
    async ({ key, token, messageId }) => {
      try {
        const data = await agentApi('/api/socialV2/recall-message', {
          method: 'POST',
          body: JSON.stringify({
            key,
            messageId: String(messageId),
          }),
          headers: { 'x-agent-token': token },
          timeoutMs: 30000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `撤回消息失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

server.tool(
  'qq_wait_for_messages',
  '等待分两种用途。首答前已读消息、只想确认有没有补充：用 purpose="reply"，按最后来信时间补足 quietMs 静默，已安静足够就立即返回；读取/思考时新到的消息也会返回，新消息重算静默。timeoutMs 是最长预算，不要求等满；预算到但 quiet=false 不代表对方已说完。此用途绝不代替沉睡前观察。等对方继续说、等回复或睡前观察：用默认 purpose="messages"；先等新消息，收到后才按 quietMs 等静默，没有新消息会等到 timeoutMs，单传 quietMs 不会缩短总等待。静默下限由后台配置，默认 10000ms。**返回里的 canSleepNow / countsAsObservation / hint 直接告诉你现在能不能收尾、该用多大的 timeoutMs——照它做，不要反复试**：canSleepNow=true 就可以直接 mark_read / set_wake_config；false 时按 hint 给的 timeoutMs 一次等满（更短的等待不算沉睡前观察，满足不了闸门）。直接看 newMessages、unreadCount 和 readThroughSeq，返回消息无需重复查询；仍有未展示未读才补读。决定潜水/收尾时才用默认用途加 timeoutMs=300000 完成沉睡前观察，不能把 5 分钟观察放在首答之前；短等待不能代替。全程无人说话返回 preSleepWaitSatisfied=true；观察期间来了新消息返回 preSleepWaitObserved=true，读后不需参与可收尾，参与回复则下次收尾重新观察。',
  {
    key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    purpose: z.enum(['messages', 'reply']).optional().describe('默认 messages：等新消息/回复/睡前观察；reply：回复前短静默，计入最后来信后已过去的时间，绝不授予睡前观察资格'),
    timeoutMs: z.number().optional().describe('等待预算毫秒数，默认 30000、最大 600000；reply 达到静默即返回，不必等满；沉睡前观察用 messages 并传 300000'),
    minNewMessages: z.number().optional().describe('仅 messages 用途：至少等到多少条新消息才进入静默窗口，默认 1；reply 用途会忽略它'),
    quietMs: z.number().optional().describe('静默窗口毫秒数，建议 10000~12000；reply 从最后来信开始计时，messages 只在等到新消息后计时；后台默认至少 10000')
  },
  async ({ key, token, purpose, timeoutMs, minNewMessages, quietMs }) => {
    try {
      // 必须走长轮询通道：全局 fetch（undici）有 300s headersTimeout，
      // 而沉睡前观察的预算就是 300s（见 agentApiLongPoll 的说明）。
      const data = await agentApiLongPoll('/api/socialV2/wait', {
        method: 'POST',
        body: JSON.stringify({ key, purpose, timeoutMs, minNewMessages, quietMs }),
        headers: { 'x-agent-token': token },
        timeoutMs: Math.min(725000, (Number(timeoutMs) || 30000) + Math.max(Number(quietMs) || 0, 10000) + 20000)
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `等待失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_report_feedback',
  '向控制台/管理端反馈 AI 遇到的问题、困惑或需要管理员介入的情况。',
  {
    key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    level: z.enum(['info', 'warning', 'error']).optional().describe('反馈级别，默认 info'),
    message: z.string().describe('反馈内容')
  },
  async ({ key, token, level, message }) => {
    try {
      const data = await agentApi('/api/socialV2/feedback', {
        method: 'POST',
        body: JSON.stringify({ key, level, message }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `反馈失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_my_recent_messages',
  '查看自己最近发过的消息（只读），避免重复/保持人设。',
  {
    key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    limit: z.number().optional().describe('最多返回条数，默认 10，最大 50')
  },
  async ({ key, token, limit }) => {
    try {
      const data = await agentApi(`/api/socialV2/my-recent?key=${encodeURIComponent(key)}&limit=${limit ?? 10}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取自己消息失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_message_detail',
  '按 message_id / 本地 seq 查看单条消息的发送者、引用信息与正文（只读）。注意：正文最多返回 200 字符，textTruncated=true 表示被截断，这里不是读取长消息全文的入口。',
  {
    key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    messageId: z.union([z.number(), z.string()]).describe('要查看的消息 id（QQ 消息 id 可能为负数）')
  },
  async ({ key, token, messageId }) => {
    try {
      const data = await agentApi(`/api/socialV2/message-detail?key=${encodeURIComponent(key)}&messageId=${encodeURIComponent(String(messageId))}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取消息详情失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_active_members',
  '查看最近活跃成员列表（只读），帮助判断话题参与者。',
  {
    key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    limit: z.number().optional().describe('最多返回人数，默认 10，最大 20')
  },
  async ({ key, token, limit }) => {
    try {
      const data = await agentApi(`/api/socialV2/active-members?key=${encodeURIComponent(key)}&limit=${limit ?? 10}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取活跃成员失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_memory_append',
  '记录一条轻量记忆：activeTopic=进行中的话题；pendingThought=你想说但还没说的话；memberImpression=对某位群友的印象。记忆会持久化，并在后续唤醒/qq_get_prompt 中自动出现。',
  {
    key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    category: z.enum(['activeTopic', 'pendingThought', 'memberImpression']).describe('记忆类别'),
    content: z.string().describe('记忆内容，例如话题、想说的话、对某人的印象标签'),
    extra: z.object({
      target: z.string().optional().describe('memberImpression 时的群友名字/昵称'),
      participants: z.array(z.string()).optional().describe('activeTopic 的参与者列表'),
      pendingQuestion: z.string().optional().describe('activeTopic 里还没问出口的问题'),
      motivation: z.string().optional().describe('pendingThought 的动机，如 curiosity/sociability'),
      expiresAtMs: z.number().optional().describe('pendingThought 过期毫秒数，默认 2 小时')
    }).optional().describe('附加信息')
  },
  async ({ key, token, category, content, extra }) => {
    try {
      const data = await agentApi('/api/socialV2/memory-append', {
        method: 'POST',
        body: JSON.stringify({ key, category, content, extra: extra || {} }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `记忆写入失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_memory_query',
  '查看当前会话的轻量记忆：进行中的话题、你想说但还没说的话、对群友的印象（只读）。',
  {
    key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    category: z.enum(['activeTopic', 'pendingThought', 'memberImpression']).optional().describe('可选：只看某一类记忆')
  },
  async ({ key, token, category }) => {
    try {
      const q = new URLSearchParams({ key });
      if (category) q.set('category', category);
      const data = await agentApi(`/api/socialV2/memory?${q.toString()}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `记忆读取失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_memory_remove',
  '删除一条轻量记忆：activeTopic/pendingThought 用 content 匹配原文删除；memberImpression 用 target 参数指定群友名字删除。',
  {
    key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    category: z.enum(['activeTopic', 'pendingThought', 'memberImpression']).describe('记忆类别'),
    content: z.string().optional().describe('要删除的话题/想法原文（memberImpression 不需要）'),
    target: z.string().optional().describe('memberImpression 时要删除的群友名字')
  },
  async ({ key, token, category, content, target }) => {
    try {
      const data = await agentApi('/api/socialV2/memory-remove', {
        method: 'POST',
        body: JSON.stringify({ key, category, content: content || '', target: target || '' }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `记忆删除失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_memory_clear',
  '清空轻量记忆：不传 category 清空全部；传 activeTopic/pendingThought/memberImpression 只清空对应类别。',
  {
    key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    category: z.enum(['activeTopic', 'pendingThought', 'memberImpression']).optional().describe('要清空的类别，缺省清空全部')
  },
  async ({ key, token, category }) => {
    try {
      const data = await agentApi('/api/socialV2/memory-clear', {
        method: 'POST',
        body: JSON.stringify({ key, category: category || '' }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `记忆清空失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_slang_query',
  '查看当前已确认的群聊黑话/梗/网络表达（只读）。返回已确认词条列表和格式化黑话表；遇到不熟悉的词可先查这里，再决定是否搜索/使用。',
  {
    key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    q: z.string().optional().describe('可选搜索词，按词条/含义/用法/示例过滤')
  },
  async ({ key, token, q }) => {
    try {
      const query = q ? `&q=${encodeURIComponent(String(q))}` : '';
      const data = await agentApi(`/api/socialV2/slang/query?key=${encodeURIComponent(key)}${query}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查询黑话失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_slang_submit',
  '把你在群里经常看到但不确定含义/用法的陌生词、黑话、梗或网络表达提交给管理员筛选。提交后进入候选库，管理员确认后会被写入黑话提示词，成为你后续可查询和使用的记忆。',
  {
    key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    content: z.string().describe('要提交的陌生词/黑话/梗（最多 50 字）'),
    context: z.string().optional().describe('可选：你是在什么语境/哪条消息里看到的，帮助管理员判断')
  },
  async ({ key, token, content, context }) => {
    try {
      const data = await agentApi('/api/socialV2/slang/submit', {
        method: 'POST',
        body: JSON.stringify({ key, content, context: context || '' }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `提交黑话失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

// ── 图片/表情查看工具（一代/二代仿真共用） ─────────────────────────────────
if (cfg.socialV2?.tools?.getImages !== false) {
  server.tool(
    'qq_get_message_images',
    '获取指定 QQ 消息中的图片/表情，并直接以图像内容返回给模型（视觉模型可“看懂”）。当消息文本里出现 [图片]、[表情] 或 hasMedia=true 时调用。支持一条消息里的多张图片/表情；二代模式下必须携带会话令牌。**动图（GIF/动态表情）会被桥接抽帧拼成多格图再给你**：说明里会写「动图 N 帧/…s，已抽 X 帧拼成 A×B 网格，行优先 左上→右下」——按格子顺序理解动作即可，不要把它当成一张九宫格照片；没有这类说明就是静态图。体积过大的图会被自动缩放/重编码，说明里会给出原始尺寸与体积；如果真的压不到可用体积，返回里会直接写明原因（例如「超过上限」），此时如实告诉对方你看不到，不要编造画面。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      messageId: z.union([z.number(), z.string()]).describe('要查看的消息 id（QQ 消息 id 可为负数；二代也可用本地 seq）'),
      token: z.string().optional().describe('二代会话令牌（reserved2 下必填，见唤醒提示中的【会话令牌】）')
    },
    async ({ key, messageId, token }) => {
      try {
        const q = new URLSearchParams({ key, messageId: String(messageId) });
        const data = await agentApi(`/api/images/message?${q.toString()}`, {
          headers: token ? { 'x-agent-token': token } : {},
          timeoutMs: 180000
        });
        const images = Array.isArray(data?.images) ? data.images : [];
        if (!images.length) {
          return { content: [{ type: 'text', text: `消息 ${messageId} 没有可返回的图片/表情：${data?.note || '未找到'}` }] };
        }
        const content = [];
        const textParts = [];
        for (const img of images) {
          if (img?.data && img?.mimeType) {
            textParts.push(`[${img.kind === 'face' ? '表情' : '图片'}${img.index ?? ''}${img.text ? ' ' + img.text : ''}]`);
            content.push({ type: 'image', mimeType: img.mimeType, data: img.data });
          } else {
            textParts.push(`[${img.kind === 'face' ? '表情' : '图片'}${img.index ?? ''}${img.text ? ' ' + img.text : '（获取失败）'}]`);
          }
        }
        if (data?.selfReferenceImage?.data && data?.selfReferenceImage?.mimeType) {
          content.push({
            type: 'image',
            mimeType: data.selfReferenceImage.mimeType,
            data: data.selfReferenceImage.data,
          });
        }
        if (textParts.length) {
          let headerText = `消息 ${messageId} 的媒体内容（${images.length} 项）：\n${textParts.join('\n')}`;
          if (data?.selfReferenceImage?.data) {
            headerText += '\n\n【本人设定对照】最后一张是你本人的形象设定图（本会话仅附带一次，零重复消耗），若群友发的图与你高度相似请直接自然认出。';
          }
          if (Array.isArray(data?.latestUnread) && data.latestUnread.length > 0) {
            const unreadLines = data.latestUnread
              .map((u) => `[seq=${u.seq ?? '?'}] ${u.sender || '群友'}: ${u.text || ''}`)
              .join('\n');
            headerText += `\n\n【顺带最新未读 (${data.unreadCount ?? data.latestUnread.length} 条, readThroughSeq=${data.readThroughSeq ?? '?'})】\n${unreadLines}\n看完图后可直接调 qq_send_message(key, token, messages, throughSeq=${data.readThroughSeq ?? '?'}) 一步回复收尾，无需再调 qq_get_unread_messages。`;
          }
          content.unshift({ type: 'text', text: headerText });
        }
        return { content };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取图片失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );

  server.tool(
    'qq_get_message_video',
    '获取指定 QQ 消息中的短视频。默认 mode="native" 将视频压缩到受控大小后落盘到安全缓存目录并返回 filePath，拿到 filePath 后请立即调用内置 read_file(Path=filePath) 原生观看连续画面并听音轨；若处于不支持原生视频的环境或需省流总览，可传 mode="grid" 直接返回 3×3 九宫格画面。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      messageId: z.union([z.number(), z.string()]).describe('要查看的视频消息 id（或二代本地 seq）'),
      token: z.string().optional().describe('二代会话令牌（reserved2 下必填）'),
      mode: z.enum(['native', 'grid']).optional().describe('native=返回受控 mp4 路径供 read_file 原生读取（默认）；grid=返回 3×3 抽帧拼图'),
    },
    async ({ key, messageId, token, mode }) => {
      try {
        const q = new URLSearchParams({ key, messageId: String(messageId), mode: mode || 'native' });
        const data = await agentApi(`/api/images/video?${q.toString()}`, {
          headers: token ? { 'x-agent-token': token } : {},
          timeoutMs: 180000,
        });
        const videos = Array.isArray(data?.videos) ? data.videos : [];
        if (!videos.length) {
          return { content: [{ type: 'text', text: `消息 ${messageId} 没有可读取的视频：${data?.note || '未找到'}` }] };
        }
        const content = [];
        const notes = [];
        for (const v of videos) {
          if (v?.ok && v.mode === 'grid' && v.data && v.mimeType) {
            notes.push(`[视频${v.index} 九宫格画面 (${Math.round((v.bytes || 0) / 1024)}KB)]`);
            content.push({ type: 'image', mimeType: v.mimeType, data: v.data });
          } else if (v?.ok && v.filePath) {
            notes.push(`[视频${v.index} 已就绪 (${v.mimeType}, ${Math.round((v.bytes || 0) / 1024)}KB)] 请立即调用 read_file(Path=${JSON.stringify(v.filePath)}) 原生观看视频画面与声音。`);
          } else {
            notes.push(`[视频${v.index} 获取失败：${v?.error || '未知原因'}]`);
          }
        }
        content.unshift({ type: 'text', text: notes.join('\n') });
        return { content };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取视频失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );

  server.tool(
    'qq_get_message_audio',
    '获取指定 QQ 消息中的语音或音频文件。会同时尝试返回 QQ 语音转文字（若有）及经压缩落盘的受控音频 filePath；当需要听出唱歌、语气情绪、BGM 或原声细节（或网关无转写）时，直接调用内置 read_file(Path=filePath) 原生收听音频。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      messageId: z.union([z.number(), z.string()]).describe('要收听的语音/音频消息 id（或二代本地 seq）'),
      token: z.string().optional().describe('二代会话令牌（reserved2 下必填）'),
    },
    async ({ key, messageId, token }) => {
      try {
        const q = new URLSearchParams({ key, messageId: String(messageId) });
        const data = await agentApi(`/api/images/audio?${q.toString()}`, {
          headers: token ? { 'x-agent-token': token } : {},
          timeoutMs: 120000,
        });
        const audios = Array.isArray(data?.audios) ? data.audios : [];
        const lines = [];
        if (data?.transcript) lines.push(`【QQ 语音转文字】${data.transcript}`);
        if (!audios.length) {
          lines.push(`消息 ${messageId} 没有可读取的音频文件：${data?.note || '未找到'}`);
          return { content: [{ type: 'text', text: lines.join('\n') }] };
        }
        for (const a of audios) {
          if (a?.ok && a.filePath) {
            lines.push(`[音频${a.index} 已就绪 (${a.mimeType}, ${Math.round((a.bytes || 0) / 1024)}KB)] 如需听原声/唱歌/语气，请直接调用 read_file(Path=${JSON.stringify(a.filePath)})。`);
          } else {
            lines.push(`[音频${a.index} 获取失败：${a?.error || '未知原因'}]`);
          }
        }
        return { content: [{ type: 'text', text: lines.join('\n') }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取音频失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

// ── 表情包体系工具（二代仿真模式） ─────────────────────────────────────────
if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.listStickers !== false) {
  server.tool(
    'qq_list_stickers',
    '查看可用表情包列表（开箱内置 206 张贴图：Gemini猫娘 54 张 + 哈基米 64 张 + Gemini Flash 配字表情 88 张，并自动合并 QQ 账号收藏表情）：返回精简字段（id、pack、desc、localNote、tags、usage）及各分组数量 packs，避免响应过长被宿主截断。可通过 query 按情绪/场景/角色搜索，或传 pack 按分组筛选（如 qq / gemini-neko / hakimi / gemini-flash / collected / custom）；直接将返回的 id传给 qq_send_sticker 即可发出。无备注的 QQ 收藏表情可先调用 qq_get_sticker_image 看图理解，再用 qq_sticker_note 记下含义。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      query: z.string().optional().describe('可选搜索词，按情绪/场景/备注/标签过滤（如 开心 / 无语 / 震惊 / 猫娘 / 哈基米）'),
      pack: z.string().optional().describe('可选分组筛选，如 qq / gemini-neko / hakimi / gemini-flash / collected / custom'),
      count: z.number().optional().describe('最多返回条数，默认 20（带搜索词时 15），单次最多 40（精简防截断）'),
      limit: z.number().optional().describe('count 的兼容别名，最多返回条数'),
      refresh: z.boolean().optional().describe('是否强制从 QQ 重新同步收藏表情，默认 false（走缓存）')
    },
    async ({ key, token, query, pack, count, limit, refresh }) => {
      try {
        // 强制同步走 POST：GET 上的 refresh 参数会让「读接口」产生写副作用
        // （真的去问 OneBot 拉收藏表情并落盘 state/stickers.json），
        // 从而绕开控制台对所有非 GET 请求的 CSRF 防护（一个 <img src=...> 就能触发）。
        const effectiveCount = count ?? limit ?? (query ? 15 : 20);
        const data = await agentApi('/api/socialV2/sticker-list', {
          method: 'POST',
          headers: { 'x-agent-token': token },
          body: JSON.stringify({
            key,
            query: query ? String(query) : '',
            pack: pack ? String(pack).trim() : '',
            count: effectiveCount,
            compact: true,
            refresh: refresh === true,
            token
          })
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取表情列表失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.getStickerImage !== false) {
  server.tool(
    'qq_get_sticker_image',
    '获取指定收藏表情的图片内容并直接以图像返回给模型（视觉模型可“看懂”）。当 qq_list_stickers 返回的表情 desc/localNote 为空、或你想确认表情实际长什么样时调用。stickerId 可用 qq_list_stickers 返回的 id / md5 / url。动图表情会被抽帧拼成多格图（行优先：左上→右下），说明里会写帧数与网格尺寸；体积过大时会自动缩放，说明里会给出原始尺寸。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      stickerId: z.string().describe('表情标识：emoji_id / md5 / 图片 URL（来自 qq_list_stickers）')
    },
    async ({ key, token, stickerId }) => {
      try {
        const q = new URLSearchParams({ key, stickerId: String(stickerId) });
        const data = await agentApi(`/api/socialV2/sticker-image?${q.toString()}`, { headers: { 'x-agent-token': token }, timeoutMs: 180000 });
        if (!data?.image?.data || !data?.image?.mimeType) {
          return { content: [{ type: 'text', text: `表情没有可返回的图片：${errorText(data?.error, '未知')}` }], isError: true };
        }
        const content = [
          { type: 'text', text: `表情 ${data.sticker?.id || stickerId}${data.sticker?.desc ? '（备注：' + data.sticker.desc + '）' : ''} 的图片内容：${data.note ? '（' + data.note + '）' : ''}` },
          { type: 'image', mimeType: data.image.mimeType, data: data.image.data }
        ];
        return { content };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取表情图片失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.sendSticker !== false) {
  server.tool(
    'qq_send_sticker',
    '在指定会话发送一张表情包（支持内置 local:gemini-neko/...、local:hakimi/...、local:gemini-flash/... 共 206 张贴图，以及 QQ 收藏表情）。stickerId 直接传 qq_list_stickers 或唤醒提示【可用表情包】里的 id。注意：一条消息只能是一张表情，不能在同一气泡里附带文字；想说的话请先用 qq_send_message / qq_reply 作为单独气泡发送，再单独发这张表情。需要引用/点名时可用 replyToMessageId / atUserId（群聊）。真人偶尔用表情包很自然，但别刷屏。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      stickerId: z.string().describe('表情标识：emoji_id / md5 / 图片 URL（来自 qq_list_stickers）'),
      replyToMessageId: z.union([z.number(), z.string()]).optional().describe('要引用/回复的消息 id（非零整数，可为负数，可选）'),
      atUserId: z.union([z.number(), z.string()]).optional().describe('要 @ 的群成员 QQ 号（群聊中可选，私聊不可用）')
    },
    async ({ key, token, stickerId, replyToMessageId, atUserId }) => {
      try {
        const data = await agentApi('/api/socialV2/send-sticker', {
          method: 'POST',
          body: JSON.stringify({ key, stickerId: String(stickerId), replyToMessageId, atUserId: atUserId ?? null }),
          headers: { 'x-agent-token': token },
          timeoutMs: 300000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `发送表情失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.collectSticker !== false) {
  server.tool(
    'qq_collect_sticker',
    '收藏表情/大图/动图或搜到的网图到你的表情库，并写简短备注与标签。支持两种来源：① 传 messageId（来自 qq_get_unread_messages / qq_get_recent_messages）及可选 imageIndex，收藏群友发来的图或 GIF；② 直接传公网 imageUrl（及可选 fallbackUrl），把 web_image_search 搜到的好图直接存成常用表情。超大静态图或动态 GIF 会自动无损/有损压缩并完整保留动画；当 QQ 官方收藏失败或不支持时会自动保底存入本地表情库，立即在 qq_list_stickers / qq_send_sticker 中可用。也可显式传 compress=true 主动压缩。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      messageId: z.string().optional().describe('可选，要收藏的那条群友消息的 messageId 或 seq（与 imageUrl 二选一）'),
      imageIndex: z.number().int().min(0).max(20).optional().describe('可选，一条消息含多张图/表情时指定下标，默认 0'),
      imageUrl: z.string().optional().describe('可选，要直接收藏的公网 http(s) 图片/GIF 链接（如 web_image_search 返回的 imageUrl）'),
      fallbackUrl: z.string().optional().describe('可选，网图防盗链备用链接（如 thumbUrl）'),
      remark: z.string().optional().describe('简短备注，最多 20 字，例如“好图偷了，兄弟”'),
      tags: z.array(z.string()).max(12).optional().describe('可选标签数组，如 ["搞笑","无语","猫猫"]，方便以后 qq_list_stickers 检索'),
      compress: z.boolean().optional().describe('可选，是否强制压缩缩小尺寸与体积（即使未超限也主动压小）'),
      maxEdge: z.number().int().min(128).max(1280).optional().describe('可选，压缩时最大边长（像素），默认静态 512 / 动图 360'),
    },
    async ({ key, token, messageId, imageIndex, imageUrl, fallbackUrl, remark, tags, compress, maxEdge }) => {
      try {
        const cleanMsg = messageId !== undefined && messageId !== null ? String(messageId).trim() : '';
        const cleanUrl = imageUrl !== undefined && imageUrl !== null ? String(imageUrl).trim() : '';
        if (!cleanMsg && !cleanUrl) {
          return { content: [{ type: 'text', text: '收藏表情失败：必须提供 messageId 或 imageUrl 之一' }], isError: true };
        }
        const payload = { key, remark: remark || '' };
        if (cleanMsg) payload.messageId = cleanMsg;
        if (imageIndex !== undefined && imageIndex !== null) payload.imageIndex = imageIndex;
        if (cleanUrl) payload.imageUrl = cleanUrl;
        if (fallbackUrl) payload.fallbackUrl = String(fallbackUrl).trim();
        if (Array.isArray(tags) && tags.length) payload.tags = tags;
        if (compress === true) payload.compress = true;
        if (maxEdge) payload.maxEdge = maxEdge;
        const data = await agentApi('/api/socialV2/collect-sticker', {
          method: 'POST',
          body: JSON.stringify(payload),
          headers: { 'x-agent-token': token },
          timeoutMs: 90000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `收藏表情失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.tools?.sendVoice !== false) {
  server.tool(
    'qq_speak',
    '把一句自然口语合成为 QQ 语音条直接发到当前会话（默认使用内置免费 Edge-TTS；传入 throughSeq 可一步完成发语音并标已读收尾；可选传入 instructions 自然语言语气/情绪表演指令，供 BreezeBlue / Fish Audio Drama 3 等表现力引擎按语境演绎）。适合撒娇、晚安、玩梗、安慰或对方要求发语音时偶尔使用；请写 10~45 字口语短句，不要写圆括号舞台动作或表情符号（Fish Audio Drama 3 模式下支持 [笑] 等方括号动作与 <whisper>...</whisper> 标签），也不要每轮刷屏。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      text: z.string().min(1).max(300).describe('要念成语音的口语短句（10~45 字自然口语；Fish Audio Drama 3 模式支持内联 [笑] 或 <whisper>...</whisper>）'),
      instructions: z.string().max(300).optional().describe('可选：自然语言语气/情绪表演指令（如“傲娇又懒洋洋地吐槽”、“小声委屈地撒娇”），供 BreezeBlue / Fish Audio Drama 3 等支持表演指令的引擎使用；不传则沿用控制台默认设置'),
      throughSeq: z.number().int().positive().optional().describe('可选：顺手把该 seq 及之前的未读标为已读（一步收尾）'),
    },
    async ({ key, token, text, instructions, throughSeq }) => {
      try {
        const inst = typeof instructions === 'string' ? instructions.trim() : '';
        const data = await agentApi('/api/socialV2/speak', {
          method: 'POST',
          body: JSON.stringify({ key, text, ...(inst ? { instructions: inst } : {}), throughSeq, token }),
          headers: { 'x-agent-token': token },
          timeoutMs: 120000,
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `语音合成发送失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );
}

if (cfg.socialV2?.tools?.trpgDice !== false && cfg.socialV2?.trpg?.allowAiTools !== false) {
  server.tool(
    'qq_roll_dice',
    '在群聊或跑团带团（KP/DM）时调用系统真随机掷骰引擎（如 1d100、3d6+2、2d20kh1、b1、p1），严禁模型自行编造骰点结果！可选传 target 自动按 CoC 7 版判定大成功/极难/困难/成功/失败/大失败，传 announce=true 可直接把规范骰点结果发进群。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      expr: z.string().default('1d100').describe('骰子表达式，如 1d100、3d6+2、2d20kh1、b1、p1'),
      target: z.number().int().min(0).max(999).optional().describe('可选：CoC 技能/属性目标值（传入后自动输出成功等级判定）'),
      reason: z.string().max(120).optional().describe('可选：掷骰检定原因（如 侦查检定 / SAN 损失）'),
      announce: z.boolean().optional().describe('可选：为 true 时直接将带🎲格式的权威结果发送到群内（暗骰 hidden=true 时不广播）'),
      hidden: z.boolean().optional().describe('可选：是否为 KP 暗骰（仅返回给模型自己，不公屏广播）'),
    },
    async ({ key, token, expr, target, reason, announce, hidden }) => {
      try {
        const data = await agentApi('/api/socialV2/trpg/roll', {
          method: 'POST',
          body: JSON.stringify({ key, token, expr, target, reason, announce, hidden }),
          headers: { 'x-agent-token': token },
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `真随机掷骰失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'qq_trpg_sheet',
    '读取或更新当前群聊玩家的跑团人物卡与战斗先攻表（在当 KP/DM 扣除玩家 HP/SAN/MP、查看技能数值或查看先攻顺位时调用）。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      action: z.enum(['get', 'list', 'set', 'adjust', 'init_list', 'init_clear']).describe('操作类型：get 查单人卡 / list 列全群卡 / set 设属性 / adjust 增减属性(如 hp 减 -1d6) / init_list 查先攻 / init_clear 清先攻'),
      userId: z.string().optional().describe('玩家 QQ/数字 ID（get/set/adjust 必填）'),
      playerName: z.string().optional().describe('可选：玩家昵称'),
      attr: z.string().optional().describe('adjust 模式下的属性名（如 hp, san, mp, 侦查）'),
      delta: z.string().optional().describe('adjust 模式下的增减表达式（如 -2、+3、-1d6）'),
      attrs: z.record(z.string(), z.number()).optional().describe('set 模式下的属性键值对象（如 { hp: 12, san: 60 }）'),
    },
    async ({ key, token, action, userId, playerName, attr, delta, attrs }) => {
      try {
        const data = await agentApi('/api/socialV2/trpg/sheet', {
          method: 'POST',
          body: JSON.stringify({ key, token, action, userId, playerName, attr, delta, attrs }),
          headers: { 'x-agent-token': token },
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `人物卡操作失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );
}

if (cfg.socialV2?.voice?.enabled !== false && cfg.socialV2?.tools?.sendVoice !== false) {
  server.tool(
    'qq_send_voice',
    '在指定会话发一条 QQ 语音（把语音库里准备好的音频当语音条发出去）。voice 传 qq_list_voices 返回的 name（文件名，可带子目录），也可以直接传语音库里的文件名（不带扩展名也能匹配）。注意：① 只能发语音库（数据目录 audio/）里的文件，不能发任意本地路径，也不能发 URL/base64；② 受时长与频率上限约束（见 qq_list_voices 的 limits），超限会被拒绝；③ 语音是「开口说话」的强表达，别滥用，闲聊里偶尔发一条即可；④ 返回的 verified=true 表示已经用 get_msg 回读到这条消息的 record 段（语音确实落地了）—— 只有 verified=true 才能对用户说你发了语音；⑤ readback 只对「收到的」语音有意义（QQ 会转写别人的语音），自己发的语音一般拿不到转写文本，默认关闭，别依赖它。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      voice: z.string().describe('语音库里的文件名（来自 qq_list_voices 的 name，可带子目录/可省略扩展名）'),
      label: z.string().optional().describe('可选：写进会话记录里的说明，如「说了句晚安」'),
      verify: z.boolean().optional().describe('是否回读校验语音已落地（默认 true，建议保持开启）'),
      readback: z.boolean().optional().describe('是否额外索取 QQ 转写文本（自己发的语音通常没有，默认 false）')
    },
    async ({ key, token, voice, label, verify, readback }) => {
      try {
        const data = await agentApi('/api/socialV2/send-voice', {
          method: 'POST',
          body: JSON.stringify({
            key,
            voice: String(voice),
            label: label || '',
            verify: verify !== false,
            readback: readback === true,
            token
          }),
          headers: { 'x-agent-token': token },
          timeoutMs: 300000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `发送语音失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );

  server.tool(
    'qq_list_voices',
    '查看可用的语音库（数据目录 audio/ 里准备好的音频文件）：文件名、时长、大小。想发语音前先调用这个看有哪些能发（名字用返回的 name）。返回里 limits 是时长/体积/频率上限。语音库里没有合适内容时不要硬发，也不要假装发了语音。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      probe: z.boolean().optional().describe('是否逐个探测时长（默认 true；文件多时可传 false 加快）')
    },
    async ({ key, token, probe }) => {
      try {
        const q = new URLSearchParams({ key });
        if (probe === false) q.set('probe', '0');
        const data = await agentApi(`/api/socialV2/voices?${q.toString()}`, { headers: { 'x-agent-token': token } });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取语音库失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.tools?.getSelfImage !== false) {
  server.tool(
    'qq_get_self_image',
    '查看你自己的默认 Q 版形象图片（Gemini 猫猫形象）。当你被问“你长什么样/发张自拍/你是什么形象”时，可以调用这个工具看自己的样子；返回的图片会直接进入你的视觉上下文。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）')
    },
    async ({ key, token }) => {
      try {
        const q = new URLSearchParams({ key });
        const data = await agentApi(`/api/socialV2/self-image?${q.toString()}`, { headers: { 'x-agent-token': token } });
        if (!data?.image?.data || !data?.image?.mimeType) {
          return { content: [{ type: 'text', text: `没有可返回的形象图片：${errorText(data?.error, '未知')}` }], isError: true };
        }
        return {
          content: [
            { type: 'text', text: '这是你的默认 Q 版形象：' },
            { type: 'image', mimeType: data.image.mimeType, data: data.image.data }
          ]
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取形象图片失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.tools?.sendSelfImage !== false) {
  server.tool(
    'qq_send_self_image',
    '把你自己的形象照（自拍）发到当前会话。只在别人明确要你发照片/自拍/看看你长什么样时用，别主动发。一次会话别连发多张。发送后不要再用文字描述这张照片，让图片自己说话。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）')
    },
    async ({ key, token }) => {
      try {
        const data = await agentApi('/api/socialV2/send-self-image', {
          method: 'POST',
          body: JSON.stringify({ key }),
          headers: { 'x-agent-token': token },
          timeoutMs: 120000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `发送形象图片失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.tools?.sendGeneratedImage !== false) {
  server.tool(
    'qq_send_generated_image',
    '把刚用谷歌内置生图工具（invoke_subagent TypeName="image-generator"）画好的本地图片发到当前 QQ 会话。只能发送本次生成的图片路径；同一轮别连续画多张刷屏。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      imagePath: z.string().describe('生图工具返回的本地图片绝对路径（位于 ~/.gemini/{antigravity,antigravity-cli}/brain/ 下）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      replyToMessageId: z.union([z.string(), z.number()]).optional().describe('可选，引用/回复某条消息的 messageId'),
      atUserId: z.union([z.string(), z.number()]).optional().describe('可选，顺便 @ 某位群友的 QQ 号')
    },
    async ({ key, imagePath, token, replyToMessageId, atUserId }) => {
      try {
        const body = { key, imagePath };
        if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
          body.replyToMessageId = String(replyToMessageId).trim();
        }
        if (atUserId !== undefined && atUserId !== null && String(atUserId).trim() !== '') {
          body.atUserId = String(atUserId).trim();
        }
        const data = await agentApi('/api/socialV2/send-generated-image', {
          method: 'POST',
          body: JSON.stringify(body),
          headers: { 'x-agent-token': token },
          timeoutMs: 120000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `发送生成图片失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.tools?.sendWebImage !== false) {
  server.tool(
    'qq_send_web_image',
    '通过公网 http(s) 图片链接直接把图片发到当前 QQ 会话（先用 web_image_search 搜图，或发送聊天/网页里的公网图片 URL）。桥接内置 SSRF 防护、PNG/JPEG/GIF/WebP 魔数校验与防盗链 fallbackUrl 自动兜底；支持带 throughSeq 一步收尾。如果搜到特别好用的梗图，也可以顺便用 qq_collect_sticker 传 imageUrl 收藏入库。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      imageUrl: z.string().describe('目标公网 http(s) 图片 URL（可填 web_image_search 返回的 imageUrl）'),
      fallbackUrl: z.string().optional().describe('可选，备用/防盗链兜底图片 URL（推荐填 web_image_search 返回的 thumbUrl）'),
      caption: z.string().optional().describe('可选，随图附带的一句简短配文（不超过 300 字）'),
      replyToMessageId: z.union([z.string(), z.number()]).optional().describe('可选，引用/回复某条消息的 messageId 或 seq'),
      atUserId: z.union([z.string(), z.number()]).optional().describe('可选，顺便 @ 某位群友的 QQ 号'),
      throughSeq: z.number().optional().describe('可选，若发图即完成本轮回复，传入快照 readThroughSeq 一步标已读收尾')
    },
    async ({ key, token, imageUrl, fallbackUrl, caption, replyToMessageId, atUserId, throughSeq }) => {
      try {
        const body = { key, imageUrl };
        if (fallbackUrl) body.fallbackUrl = fallbackUrl;
        if (caption) body.caption = caption;
        if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
          body.replyToMessageId = String(replyToMessageId).trim();
        }
        if (atUserId !== undefined && atUserId !== null && String(atUserId).trim() !== '') {
          body.atUserId = String(atUserId).trim();
        }
        if (throughSeq !== undefined && throughSeq !== null) {
          body.throughSeq = throughSeq;
        }
        const data = await agentApi('/api/socialV2/send-web-image', {
          method: 'POST',
          body: JSON.stringify(body),
          headers: { 'x-agent-token': token },
          timeoutMs: 90000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `发送网络图片失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.tools?.sendGeneratedImage !== false) {

  function normalizeCodexShape(raw) {
    const s = String(raw || '').trim().toLowerCase();
    if (!s) return '1:1 square';
    if (s.includes('9:16') || s.includes('3:4') || s.includes('vertical') || s.includes('portrait') || s.includes('竖')) {
      return '9:16 vertical';
    }
    if (s.includes('16:9') || s.includes('4:3') || s.includes('landscape') || s.includes('horizontal') || s.includes('横')) {
      return '16:9 landscape';
    }
    return '1:1 square';
  }

  server.tool(
    'qq_codex_generate_image',
    '调用本机 OpenAI Codex 内置生图工具（image_gen，严格只读沙箱）生成高清图片或基于群聊/本地参考图库重绘改图，并在生成完成后直接发送到当前 QQ 会话（一步到位，无需再调 qq_send_generated_image）。若控制台「本地画图参考图库」中存在匹配标签，后端会自动按标签附带对应本地参考图；当群友/管理员明确要求「用 Codex / GPT 画图」或需要参考某条群消息里的图片做二创改图时优先使用本工具。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      prompt: z.string().min(2).max(3000).describe('详细的画面视觉描述（推荐用清晰的英文或中文描述构图、画风、人物特征与光影；若带了 referenceMessageIds，可用 image 1 / image 2 指代参考图）'),
      shape: z.string().optional().describe('画幅比例，支持 "1:1 square"（默认）、"16:9 landscape"（横屏）、"9:16 vertical"（竖屏/portrait）'),
      referenceMessageIds: z.array(z.union([z.string(), z.number()])).max(3).optional().describe('可选，参考图所在的群消息 messageId 列表（最多 3 条），用于按群友发的设计图/原图进行二创改图'),
      referenceTagIds: z.array(z.string()).max(3).optional().describe('可选，手动指定要附带的本地画图参考图库 ID 列表（最多 3 个）'),
      disableAutoRef: z.boolean().optional().describe('可选，设为 true 可在本次调用临时关闭按标签自动参考本地图库'),
      replyToMessageId: z.union([z.string(), z.number()]).optional().describe('可选，发图时引用/回复某条消息的 messageId'),
      atUserId: z.union([z.string(), z.number()]).optional().describe('可选，发图时顺便 @ 某位群友的 QQ 号'),
    },
    async ({ key, token, prompt, shape, referenceMessageIds, referenceTagIds, disableAutoRef, replyToMessageId, atUserId }) => {
      try {
        const body = {
          key,
          prompt,
          shape: normalizeCodexShape(shape),
          referenceMessageIds: Array.isArray(referenceMessageIds) ? referenceMessageIds.map(String) : [],
        };
        if (Array.isArray(referenceTagIds) && referenceTagIds.length > 0) {
          body.referenceTagIds = referenceTagIds.map((x) => String(x ?? '').trim()).filter(Boolean).slice(0, 3);
        }
        if (disableAutoRef === true) {
          body.disableAutoRef = true;
        }
        if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
          body.replyToMessageId = String(replyToMessageId).trim();
        }
        if (atUserId !== undefined && atUserId !== null && String(atUserId).trim() !== '') {
          body.atUserId = String(atUserId).trim();
        }
        const data = await agentApiLongPoll('/api/socialV2/codex-generate-image', {
          method: 'POST',
          body: JSON.stringify(body),
          headers: { 'x-agent-token': token },
          timeoutMs: 150000,
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Codex 生图失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.stickerNote !== false) {
  server.tool(
    'qq_sticker_note',
    '给一个收藏表情记录你自己的理解/备注/标签/用法，供以后选择表情时参考。这是本地记忆，不会修改 QQ 账号的官方备注；适合对没有备注的表情看图后记住含义。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      stickerId: z.string().describe('表情标识：emoji_id / md5 / 图片 URL（来自 qq_list_stickers）'),
      note: z.string().optional().describe('你理解的表情含义/适合场景，最多 200 字'),
      tags: z.array(z.string()).optional().describe('可选标签，如 ["嘲讽","笑哭","怼人"]'),
      usage: z.string().optional().describe('可选用法说明，最多 200 字')
    },
    async ({ key, token, stickerId, note, tags, usage }) => {
      try {
        const payload = { key, stickerId: String(stickerId) };
        if (note !== undefined && note !== null) payload.note = String(note);
        if (tags !== undefined && tags !== null) payload.tags = Array.isArray(tags) ? tags.map(String) : [];
        if (usage !== undefined && usage !== null) payload.usage = String(usage);
        const data = await agentApi('/api/socialV2/sticker-note', {
          method: 'POST',
          body: JSON.stringify(payload),
          headers: { 'x-agent-token': token }
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `记录表情备注失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.setStickerRemark !== false) {
  server.tool(
    'qq_set_sticker_remark',
    '修改 QQ 账号里收藏表情的官方备注（desc）。这是写操作，会直接影响 QQ 账号的表情备注；仅在管理员明确允许（socialV2.tools.setStickerRemark=true）时可用。一般优先用 qq_sticker_note 记录自己的理解，不要随意改官方备注。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      stickerId: z.string().describe('表情标识：emoji_id / md5 / 图片 URL（来自 qq_list_stickers）'),
      remark: z.string().describe('新的表情备注，最多 50 字')
    },
    async ({ key, token, stickerId, remark }) => {
      try {
        const data = await agentApi('/api/socialV2/sticker-remark', {
          method: 'POST',
          body: JSON.stringify({ key, stickerId: String(stickerId), remark: String(remark || '') }),
          headers: { 'x-agent-token': token }
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `修改表情备注失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

// ── 合并转发消息查看工具（二代仿真模式） ────────────────────────────────────
if (cfg.socialV2?.tools?.getForwardMsg !== false) {
  server.tool(
    'qq_get_forward_msg',
    '查看当前会话中出现的合并转发消息/聊天记录内容（只读）。当消息文本里出现 `[转发消息 id=...]`，或 `qq_get_unread_messages` / `qq_get_recent_messages` / `qq_get_message_detail` 返回的某条消息带 `forwardIds` / `hasForward: true` 时调用。只能查看当前会话确实收到过的转发消息 id，不能任意读取。返回内容会包含每条消息的 text、media（图片/表情元数据）与 nestedForwardIds；如果合并转发里有图片，工具会直接把最多 5 张图片以图像内容返回给视觉模型；如果里面有嵌套合并转发，会附带嵌套转发 id 和前几条预览，必要时可继续用本工具查看嵌套 id。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      id: z.union([z.string(), z.number()]).describe('合并转发消息 id（来自消息里的 [转发消息 id=...] 或 forwardIds 数组；也兼容 forwardId/messageId 别名）')
    },
    async ({ key, token, id }) => {
      try {
        const q = new URLSearchParams({ key, id: String(id) });
        const data = await agentApi(`/api/socialV2/forward-message?${q.toString()}`, {
          headers: { 'x-agent-token': token },
          timeoutMs: 120000
        });
        const content = [{ type: 'text', text: serializeModelData(data) }];
        // 收集所有层级的图片/表情元数据（含嵌套预览），最多返回 5 张。
        const images = [];
        const seen = new Set();
        const collectMedia = (msgs) => {
          if (!Array.isArray(msgs)) return;
          for (const m of msgs) {
            if (!m || typeof m !== 'object') continue;
            for (const media of Array.isArray(m.media) ? m.media : []) {
              if (!media || typeof media !== 'object') continue;
              const keyId = media.url || media.file || media.faceId || '';
              if (!keyId || seen.has(keyId)) continue;
              seen.add(keyId);
              images.push(media);
            }
          }
        };
        collectMedia(data?.messages);
        if (Array.isArray(data?.nestedPreviews)) {
          for (const np of data.nestedPreviews) collectMedia(np?.messages);
        }
        const MAX_IMAGES = 5;
        const imageTexts = [];
        if (images.length) {
          try {
            const mediaRes = await agentApi('/api/socialV2/forward-media', {
              method: 'POST',
              body: JSON.stringify({ key, media: images.slice(0, MAX_IMAGES) }),
              headers: { 'x-agent-token': token },
              timeoutMs: 180000
            });
            const mediaImages = Array.isArray(mediaRes?.images) ? mediaRes.images : [];
            for (const img of mediaImages) {
              if (img?.data && img?.mimeType) {
                content.push({ type: 'image', mimeType: img.mimeType, data: img.data });
                imageTexts.push(`[转发内图片${img.index != null ? ' ' + img.index : ''}${img.text ? ' ' + img.text : ''}]`);
              } else {
                imageTexts.push(`[转发内图片${img.index != null ? ' ' + img.index : ''}（${img.text || '获取失败'}）]`);
              }
            }
          } catch (error) {
            imageTexts.push(`[转发内图片（批量获取失败：${error?.message ?? error}）]`);
          }
        }
        if (imageTexts.length) {
          content.unshift({ type: 'text', text: `合并转发 ${id} 的图片内容（${imageTexts.length} 项）：\n${imageTexts.join('\n')}` });
        }
        return { content };
      } catch (error) {
        return { content: [{ type: 'text', text: `查看合并转发失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

// ── Bilibili 联动与看片安全工具集 ────────────────────────────────────────────
server.tool(
  'bili_status',
  '查看当前 B 站（Bilibili）连接状态、已登录账号（昵称）、私信/评论发送开关与今日配额（只读）。主人会话可额外查看绑定 UID 与白名单。',
  {
    token: z.string().optional().describe('当前唤醒会话令牌（客户端免 CLI 模式下必填，见提示词【会话身份与令牌】）'),
  },
  async ({ token = '' } = {}) => {
    try {
      const tok = String(token || '').trim();
      const data = await agentApi('/api/bili/agent/status', {
        timeoutMs: 15000,
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查询 B 站状态失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'bili_read_video',
  '读取 B 站视频的标题、UP主、统计、简介、官方/AI 中文字幕时间轴、热门评论，以及 FFmpeg 3×3 九宫格画面雪碧图或高清封面（只读）。当群友或主人在聊天/私信中发来 BV 号、av 号或 bilibili.com / b23.tv / bili2233.cn 链接（含 QQ 哔哩哔哩小程序卡片）时调用。默认 visual="auto" 会在视频无字幕时自动抽取 3×3 九宫格画面雪碧图（仅耗 1 张图 Token 即可看清分镜与硬字幕），有字幕时附带封面；也可显式传 visual="grid" 强制看九宫格画面。',
  {
    target: z.string().describe('视频 BV 号（如 BV1xx411c7mD）、av 号或完整的 bilibili.com / b23.tv / bili2233.cn 视频链接（支持 ?p=2 指定分集）'),
    page: z.number().int().min(1).max(200).optional().describe('可选：多 P 视频的分集页码（默认取链接中的 ?p= 或第 1 集）'),
    visual: z.enum(['auto', 'grid', 'cover', 'none']).optional().describe('画面视觉模式：auto（默认，无字幕自动抽 3×3 九宫格雪碧图，有字幕附封面）、grid（强制抽取 3×3 九宫格画面）、cover（仅封面）、none（纯文本最省流）'),
    includeSubtitles: z.boolean().optional().describe('是否拉取视频字幕，默认 true'),
    includeComments: z.boolean().optional().describe('是否拉取热门评论，默认 true'),
    maxSubLines: z.number().int().min(10).max(400).optional().describe('最多返回多少行字幕，默认 120'),
    maxComments: z.number().int().min(1).max(30).optional().describe('最多返回多少条热评，默认 10'),
    token: z.string().optional().describe('当前唤醒会话令牌（客户端免 CLI 模式下必填，见提示词【会话身份与令牌】）'),
  },
  async ({ target, page, visual = 'auto', includeSubtitles = true, includeComments = true, maxSubLines = 120, maxComments = 10, token = '' }) => {
    try {
      const q = new URLSearchParams({
        target: String(target || ''),
        ...(page ? { page: String(page) } : {}),
        visual: String(visual || 'auto'),
        subtitles: includeSubtitles === false ? '0' : '1',
        comments: includeComments === false ? '0' : '1',
        maxSubLines: String(maxSubLines),
        maxComments: String(maxComments),
      });
      const tok = String(token || '').trim();
      const data = await agentApi(`/api/bili/agent/video?${q.toString()}`, {
        timeoutMs: 55000,
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
      });
      const visualObj = data?.visual && typeof data.visual === 'object' ? data.visual : null;
      const textPayload = { ...data };
      if (visualObj) {
        // 剥离 base64 字段，改用原生多模态 image 块承载，节省百倍文本 Token！
        textPayload.visual = {
          mode: visualObj.mode,
          mimeType: visualObj.mimeType,
          bytes: visualObj.bytes,
          note: visualObj.note,
        };
      }
      const content = [{ type: 'text', text: serializeModelData(textPayload) }];
      if (visualObj?.base64 && visualObj?.mimeType) {
        content.push({
          type: 'image',
          mimeType: visualObj.mimeType,
          data: visualObj.base64,
        });
      }
      return { content };
    } catch (error) {
      return { content: [{ type: 'text', text: `读取 B 站视频失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'bili_search_videos',
  '按关键词在 B 站搜索相关视频列表（返回标题、BV号、UP主、播放量、时长与简介，只读）。',
  {
    keyword: z.string().describe('搜索关键词'),
    page: z.number().int().min(1).max(20).optional().describe('页码，默认 1'),
    limit: z.number().int().min(1).max(25).optional().describe('返回条数，默认 10'),
    token: z.string().optional().describe('当前唤醒会话令牌（客户端免 CLI 模式下必填，见提示词【会话身份与令牌】）'),
  },
  async ({ keyword, page = 1, limit = 10, token = '' }) => {
    try {
      const q = new URLSearchParams({
        keyword: String(keyword || ''),
        page: String(page),
        limit: String(limit),
      });
      const tok = String(token || '').trim();
      const data = await agentApi(`/api/bili/agent/search?${q.toString()}`, {
        timeoutMs: 25000,
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `搜索 B 站视频失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'bili_get_inbox',
  '查看当前已登录 B 站账号收到的最新「回复我的」与「@ 我的」通知列表（只读）。',
  {
    kind: z.enum(['all', 'reply', 'at']).optional().describe('通知类型：all（全部）、reply（回复我的）、at（@我的），默认 all'),
    limit: z.number().int().min(1).max(40).optional().describe('返回条数，默认 15'),
    token: z.string().optional().describe('可选：当前唤醒会话令牌（见提示词【会话身份与令牌】）'),
  },
  async ({ kind = 'all', limit = 15, token = '' }) => {
    try {
      const q = new URLSearchParams({ kind, limit: String(limit) });
      const tok = String(token || '').trim();
      const data = await agentApi(`/api/bili/agent/inbox?${q.toString()}`, {
        timeoutMs: 25000,
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `读取 B 站收件箱失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'bili_get_dm_messages',
  '读取与主人（或白名单 B 站 UID）的最近 B 站私信聊天记录（只读，目标 UID 必须在控制台配置的白名单内）。',
  {
    mid: z.string().optional().describe('对方 B 站 UID；留空默认读取当前会话绑定好友或主人 UID'),
    limit: z.number().int().min(5).max(50).optional().describe('返回条数，默认 20'),
    token: z.string().optional().describe('可选：当前唤醒会话令牌（见提示词【会话身份与令牌】）'),
  },
  async ({ mid = '', limit = 20, token = '' }) => {
    try {
      const q = new URLSearchParams({ mid: String(mid || ''), limit: String(limit) });
      const tok = String(token || '').trim();
      const data = await agentApi(`/api/bili/agent/dm-history?${q.toString()}`, {
        timeoutMs: 25000,
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `读取 B 站私信记录失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'bili_send_dm',
  '向主人或白名单内的 B 站 UID 发送一条 B 站私信（支持纯文字、或附带表情包库中的 stickerId）。受控制台白名单与「允许发送 B 站私信」开关强制保护。',
  {
    toMid: z.string().optional().describe('收信人 B 站 UID；留空默认发送给当前会话绑定好友或主人 UID'),
    text: z.string().max(500).optional().describe('私信正文（单条不超过 500 字）'),
    stickerId: z.string().optional().describe('可选：附带一张表情包（来自 qq_list_stickers 的 id）'),
    token: z.string().optional().describe('可选：当前唤醒会话令牌（见提示词【会话身份与令牌】）'),
  },
  async ({ toMid = '', text = '', stickerId = '', token = '' }) => {
    try {
      const tok = String(token || '').trim();
      const data = await agentApi('/api/bili/agent/send-dm', {
        method: 'POST',
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
        body: JSON.stringify({
          toMid: String(toMid || ''),
          text: unquoteJsonString(String(text || '')),
          stickerId: String(stickerId || ''),
        }),
        timeoutMs: 35000,
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `发送 B 站私信失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'bili_reply_comment',
  '在 B 站视频或评论楼层下发表一条评论或二级回复（仅在控制台显式开启「允许发表公开 B 站评论/回复」且未超每日上限时可用）。',
  {
    bvid: z.string().optional().describe('视频 BV 号（如 BV1xx411c7mD）'),
    oid: z.string().optional().describe('评论区目标 oid（视频 aid 或动态 id；若给了 bvid 可省略）'),
    type: z.number().int().optional().describe('评论区类型：1 视频（默认），11 图文动态，17 文字动态'),
    root: z.string().optional().describe('二级回复必填：根评论 rpid'),
    parent: z.string().optional().describe('二级回复必填：被回复的目标评论 rpid'),
    message: z.string().min(1).max(1000).describe('评论或回复正文（纯文本，不要刷屏）'),
    stickerId: z.string().optional().describe('可选：附带一张表情包 id'),
    token: z.string().optional().describe('可选：当前唤醒会话令牌（见提示词【会话身份与令牌】）'),
  },
  async ({ bvid = '', oid = '', type = 1, root = '', parent = '', message, stickerId = '', token = '' }) => {
    try {
      const tok = String(token || '').trim();
      const data = await agentApi('/api/bili/agent/send-comment', {
        method: 'POST',
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
        body: JSON.stringify({
          bvid: String(bvid || ''),
          oid: String(oid || ''),
          type: Number(type) || 1,
          root: String(root || ''),
          parent: String(parent || ''),
          message: unquoteJsonString(String(message || '')),
          stickerId: String(stickerId || ''),
        }),
        timeoutMs: 35000,
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `发表 B 站评论失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

// ── 抖音自主观看与专用浏览器工具集（本地专用 Edge/Chrome CDP + 严格安全护栏） ──
server.tool(
  'douyin_status',
  '读取抖音专用浏览器状态、当前正在播放的视频信息、北京时间时段预算、自主观看状态以及兴趣画像与观看记录摘要。',
  {
    token: z.string().optional().describe('可选：当前唤醒会话令牌（CLI 环境已自动注入，也可显式传入）'),
  },
  async ({ token = '' } = {}) => {
    try {
      const tok = String(token || '').trim();
      const data = await agentApi('/api/douyin/agent/status', {
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `读取抖音状态失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'douyin_open',
  '打开专用浏览器访问抖音推荐流（与日常浏览器资料隔离，入口视频默认暂停）；如需扫码登录或滑块验证，提醒用户直接在专用浏览器窗口手动完成。',
  {
    token: z.string().optional().describe('可选：当前唤醒会话令牌'),
  },
  async ({ token = '' } = {}) => {
    try {
      const tok = String(token || '').trim();
      const data = await agentApi('/api/douyin/agent/open', {
        method: 'POST',
        body: JSON.stringify({}),
        timeoutMs: 30000,
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `打开抖音专用浏览器失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'douyin_search',
  '在抖音网页版搜索关键词，并返回当前可见视频列表及索引 index。',
  {
    query: z.string().min(1).max(120).describe('要搜索的关键词'),
    token: z.string().optional().describe('可选：当前唤醒会话令牌'),
  },
  async ({ query, token = '' }) => {
    try {
      const tok = String(token || '').trim();
      const data = await agentApi('/api/douyin/agent/search', {
        method: 'POST',
        body: JSON.stringify({ query }),
        timeoutMs: 30000,
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `搜索抖音视频失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'douyin_open_video',
  '打开搜索结果（传 index）或公开抖音作品链接（https://www.douyin.com/video/<ID>）。',
  {
    index: z.number().int().min(0).optional().describe('douyin_search 返回列表中的 index'),
    url: z.string().optional().describe('抖音公开视频链接 https://www.douyin.com/video/...'),
    token: z.string().optional().describe('可选：当前唤醒会话令牌'),
  },
  async ({ index, url, token = '' }) => {
    try {
      const tok = String(token || '').trim();
      const data = await agentApi('/api/douyin/agent/open-video', {
        method: 'POST',
        body: JSON.stringify({ index, url }),
        timeoutMs: 30000,
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `打开抖音视频失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'douyin_open_live',
  '只读打开抖音直播间（https://live.douyin.com/<房间号>）或 B 站直播间（https://live.bilibili.com/<房间号>）。进入后仅支持用 douyin_observe 看画面与公屏弹幕、用 douyin_listen 听主播原声，禁止自动发直播弹幕或送礼。',
  {
    url: z.string().describe('抖音或 B 站直播间链接（https://live.douyin.com/<房间号> 或 https://live.bilibili.com/<房间号>）'),
    token: z.string().optional().describe('可选：当前唤醒会话令牌'),
  },
  async ({ url, token = '' }) => {
    try {
      const tok = String(token || '').trim();
      const data = await agentApi('/api/douyin/agent/open-live', {
        method: 'POST',
        body: JSON.stringify({ url }),
        timeoutMs: 30000,
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `打开直播间失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'douyin_next',
  '切换到下一条抖音视频，并返回新视频的标题、作者与播放状态。',
  {
    token: z.string().optional().describe('可选：当前唤醒会话令牌'),
  },
  async ({ token = '' } = {}) => {
    try {
      const tok = String(token || '').trim();
      const data = await agentApi('/api/douyin/agent/control', {
        method: 'POST',
        body: JSON.stringify({ action: 'next' }),
        timeoutMs: 20000,
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `切换下一条失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'douyin_previous',
  '切换到上一条抖音视频，并返回视频状态。',
  {
    token: z.string().optional().describe('可选：当前唤醒会话令牌'),
  },
  async ({ token = '' } = {}) => {
    try {
      const tok = String(token || '').trim();
      const data = await agentApi('/api/douyin/agent/control', {
        method: 'POST',
        body: JSON.stringify({ action: 'previous' }),
        timeoutMs: 20000,
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `切换上一条失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'douyin_pause_play',
  '暂停或播放当前正在看的抖音视频。',
  {
    action: z.enum(['pause', 'play']).describe('pause 暂停 / play 播放'),
    token: z.string().optional().describe('可选：当前唤醒会话令牌'),
  },
  async ({ action, token = '' }) => {
    try {
      const tok = String(token || '').trim();
      const data = await agentApi('/api/douyin/agent/control', {
        method: 'POST',
        body: JSON.stringify({ action }),
        timeoutMs: 15000,
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `控制播放状态失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'douyin_observe',
  '抓取当前抖音视频或正在观看的直播间多帧画面拼成故事板截图（若页面跨域限制则自动截取页面画面），并连同作者/主播/标题/可见公屏弹幕一起返回给视觉模型看懂真实画面。同样适用于正在观看的直播间（按需采样画面/公屏弹幕/主播原声）。',
  {
    seconds: z.number().min(1).max(12).optional().describe('采样观察秒数，默认 3 秒'),
    frames: z.number().int().min(1).max(8).optional().describe('抽帧格数，默认 6 格'),
    token: z.string().optional().describe('可选：当前唤醒会话令牌'),
  },
  async ({ seconds = 3, frames = 6, token = '' }) => {
    try {
      const tok = String(token || '').trim();
      const data = await agentApi('/api/douyin/agent/observe', {
        method: 'POST',
        body: JSON.stringify({ seconds, frames }),
        timeoutMs: 35000,
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
      });
      const content = [];
      const meta = {
        ok: true,
        frameCount: data?.frameCount || 0,
        fallbackScreenshot: Boolean(data?.fallbackScreenshot),
        state: data?.state || null,
      };
      content.push({ type: 'text', text: serializeModelData(meta) });
      if (data?.storyboardBase64) {
        content.push({
          type: 'image',
          mimeType: data?.mimeType || 'image/jpeg',
          data: data.storyboardBase64,
        });
      }
      return { content };
    } catch (error) {
      return { content: [{ type: 'text', text: `抓取抖音画面失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'douyin_watch_control',
  '启动/停止有限时长自主刷抖音（严格受控制台北京时间时段与单轮分钟上限限制，遇验证立即停机），或生成今日 Markdown 观看日报。',
  {
    action: z.enum(['start', 'stop', 'report']).describe('start 开始自主观看 / stop 停止并暂停 / report 生成今日观看日报'),
    date: z.string().optional().describe('仅 report 可选：指定日期 YYYY-MM-DD'),
    token: z.string().optional().describe('可选：当前唤醒会话令牌'),
  },
  async ({ action, date = '', token = '' }) => {
    try {
      const tok = String(token || '').trim();
      const data = await agentApi('/api/douyin/agent/watch', {
        method: 'POST',
        body: JSON.stringify({ action, date }),
        timeoutMs: 30000,
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `执行抖音观看控制失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'douyin_listen',
  '录制当前抖音视频或直播间 1~10 秒原声音轨（不读取麦克风）落盘为受控音频 filePath；直接调用 read_file(Path=filePath) 即可用 Gemini 原生收听视频对白、主播声音、语调和 BGM。同样适用于正在观看的直播间（按需采样画面/公屏弹幕/主播原声）。',
  {
    seconds: z.number().min(1).max(10).optional().describe('录制音轨秒数，范围 1~10，默认 8 秒'),
    token: z.string().optional().describe('可选：当前唤醒会话令牌'),
  },
  async ({ seconds = 8, token = '' }) => {
    try {
      const tok = String(token || '').trim();
      const data = await agentApi('/api/douyin/agent/listen', {
        method: 'POST',
        body: JSON.stringify({ seconds }),
        timeoutMs: 35000,
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
      });
      const lines = [];
      if (data?.filePath) {
        lines.push(`[抖音原声音轨已就绪 (${data.mimeType || 'audio/webm'}, ${Math.round((data.bytes || 0) / 1024)}KB, ${data.durationSec || seconds}s)] 如需直接听人物对白、语调或 BGM，请调用 read_file(Path=${JSON.stringify(data.filePath)})。`);
      }
      lines.push(serializeModelData({
        ok: Boolean(data?.ok),
        filePath: data?.filePath || '',
        durationSec: data?.durationSec || seconds,
        state: data?.state || null,
      }));
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `录制抖音视频原声失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'douyin_window_mode',
  '仅针对抖音专用浏览器窗口切换静默最小化 (minimized) 或还原显示 (normal)，不会影响用户其他应用窗口。',
  {
    mode: z.enum(['minimized', 'normal']).describe('minimized 静默最小化 / normal 还原显示'),
    token: z.string().optional().describe('可选：当前唤醒会话令牌'),
  },
  async ({ mode, token = '' }) => {
    try {
      const tok = String(token || '').trim();
      const data = await agentApi('/api/douyin/agent/window', {
        method: 'POST',
        body: JSON.stringify({ mode }),
        timeoutMs: 15000,
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `切换抖音专用浏览器窗口状态失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'douyin_social_status',
  '查看抖音站内社交外发白名单（allowedFriends）、各项开关（默认全关闭）、今日已执行账本及熔断暂停状态。',
  {
    token: z.string().optional().describe('可选：当前唤醒会话令牌'),
  },
  async ({ token = '' } = {}) => {
    try {
      const tok = String(token || '').trim();
      const data = await agentApi('/api/douyin/agent/social', {
        method: 'POST',
        body: JSON.stringify({ action: 'status' }),
        timeoutMs: 15000,
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `读取抖音社交外发状态失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'douyin_forward_video',
  '在开启对应开关且目标好友精确命中许可白名单（allowedFriends）且未超今日限额与熔断时，将当前抖音视频转发给该好友。',
  {
    recipientName: z.string().min(1).max(40).describe('精确匹配许可白名单中的抖音好友昵称'),
    token: z.string().optional().describe('可选：当前唤醒会话令牌'),
  },
  async ({ recipientName, token = '' }) => {
    try {
      const tok = String(token || '').trim();
      const data = await agentApi('/api/douyin/agent/social', {
        method: 'POST',
        body: JSON.stringify({ action: 'forward', recipientName }),
        timeoutMs: 25000,
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `转发抖音视频失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'douyin_comment_video',
  '在开启对应开关且未超每日限额与熔断时，在当前抖音视频下发表单条公开评论（每条视频 videoId 永久仅允许评论一次；支持通过 mentions 或正文 @{昵称} 触发真实 @ 提及）。',
  {
    text: z.string().min(1).max(120).describe('公开评论内容（<=120 字，可用 @{昵称} 标记 @ 位置）'),
    mentions: z.array(z.string().min(1).max(60)).max(3).optional().describe('可选：需要真实触发抖音 @ 弹窗选中的用户昵称列表（最多 3 个）'),
    token: z.string().optional().describe('可选：当前唤醒会话令牌'),
  },
  async ({ text, mentions, token = '' }) => {
    try {
      const tok = String(token || '').trim();
      const data = await agentApi('/api/douyin/agent/social', {
        method: 'POST',
        body: JSON.stringify({ action: 'comment', text, ...(Array.isArray(mentions) && mentions.length ? { mentions } : {}) }),
        timeoutMs: 25000,
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `发表抖音公开评论失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'douyin_reply_dm',
  '在开启抖音自动回复/聊天开关（allowAutoReply）、目标好友精确命中许可白名单（allowedFriends）且未超今日限额与熔断时，在抖音网页版私信/群聊内发送一条聊天消息（群聊支持通过 mentions 或正文 @{昵称} 触发真实 @ 提及）。',
  {
    recipientName: z.string().min(1).max(40).describe('精确匹配许可白名单中的抖音好友或群聊名称'),
    text: z.string().min(1).max(180).describe('回复聊天文本（<=180 字，可用 @{昵称} 标记 @ 位置）'),
    mentions: z.array(z.string().min(1).max(60)).max(3).optional().describe('可选：需要真实触发抖音 @ 弹窗选中的群友昵称列表（最多 3 个）'),
    token: z.string().optional().describe('可选：当前唤醒会话令牌'),
  },
  async ({ recipientName, text, mentions, token = '' }) => {
    try {
      const tok = String(token || '').trim();
      const data = await agentApi('/api/douyin/agent/reply', {
        method: 'POST',
        body: JSON.stringify({ recipientName, text, ...(Array.isArray(mentions) && mentions.length ? { mentions } : {}) }),
        timeoutMs: 25000,
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `发送抖音私信聊天失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

// ── 跨端共享记忆工具集（桌面客户端专属全权限工具 + 猫猫会话受限工具） ──────────
// 纵深防御：若当前 MCP 进程由聊天沙箱注入了 QQ_BRIDGE_SELF_KEY 或 QQ_BRIDGE_AGENT_TOKEN，物理跳过注册 desktop_* 工具！
if (!RAW_SELF_KEY_ENV && !BOUND_AGENT_TOKEN_ENV) {
  server.tool(
    'desktop_hakimi_memory_list',
    '【仅限 Antigravity 桌面 IDE 编程窗口调用 · 严禁在任何 QQ/微信/B站 聊天会话（含主人私聊）调用】在无会话 key 的桌面 IDE 窗口中读取与哈基米猫猫、桌面桌宠实时共用的「跨端共享记忆账本」（含主人私密记忆 owner、公开日常记忆 public 及群聊见闻 group_fun）。若当前上下文带有【目标会话】key（如 qq:private:* / qq:group:* / wechat:* / bili-dm:*），绝对禁止调用本工具，必须改调 qq_shared_memory_list！',
    {
      visibility: z.enum(['all', 'owner', 'public']).optional().describe('筛选可见层：all（默认）、owner（主人私密）、public（公开日常）'),
      category: z.enum(['all', 'preference', 'event', 'note', 'group_fun']).optional().describe('筛选分类：group_fun 为猫猫在群聊记录的趣事'),
      keyword: z.string().optional().describe('可选搜索关键词'),
      limit: z.number().int().min(1).max(100).optional().describe('返回条数，默认 50'),
    },
    async ({ visibility = 'all', category = 'all', keyword = '', limit = 50 }) => {
      if (RAW_SELF_KEY_ENV || BOUND_AGENT_TOKEN_ENV) return { content: [{ type: 'text', text: SELF_KEY_DENIAL }], isError: true };
      try {
        const q = new URLSearchParams({ visibility, category, keyword, limit: String(limit) });
        const data = await agentApi(`/api/shared-memory/desktop/list?${q.toString()}`, {
          headers: desktopOwnerHeaders(),
          timeoutMs: 15000,
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `读取跨端共享记忆失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'desktop_hakimi_memory_add',
    '【仅限 Antigravity 桌面 IDE 编程窗口调用 · 严禁在任何 QQ/微信/B站 聊天会话（含主人私聊）调用】在无会话 key 的桌面 IDE 窗口中向「跨端共享记忆账本」写入记忆（默认 visibility="owner" 仅在桌面端、桌宠与主人私聊互通，公开群聊物理不可见；设为 "public" 则公开群聊也可自然提及）。若当前上下文带有【目标会话】key，绝对禁止调用本工具，必须改调 qq_shared_memory_add！',
    {
      content: z.string().min(1).max(360).describe('要同步给哈基米记住的内容（简明扼要的一句话）'),
      visibility: z.enum(['owner', 'public']).optional().describe('可见范围：owner（默认，仅主人私聊与桌面互通）或 public（公开群聊也可提及的脱敏日常）'),
      category: z.enum(['preference', 'event', 'note', 'group_fun']).optional().describe('分类：preference（喜好约定）、event（近期动态）、note（备忘）'),
      pinned: z.boolean().optional().describe('是否置顶常驻（不随容量淘汰），默认 false'),
    },
    async ({ content, visibility = 'owner', category = 'note', pinned = false }) => {
      if (RAW_SELF_KEY_ENV || BOUND_AGENT_TOKEN_ENV) return { content: [{ type: 'text', text: SELF_KEY_DENIAL }], isError: true };
      try {
        const data = await agentApi('/api/shared-memory/desktop/add', {
          method: 'POST',
          headers: desktopOwnerHeaders(),
          body: JSON.stringify({ content, visibility, category, pinned }),
          timeoutMs: 15000,
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `写入跨端共享记忆失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'desktop_hakimi_memory_delete',
    '【仅限 Antigravity 桌面 IDE 编程窗口调用 · 严禁在任何 QQ/微信/B站 聊天会话调用】按 id 删除一条过时的跨端共享记忆。',
    {
      id: z.string().describe('记忆条目 ID（如 sm_xxxxxx，可先通过 desktop_hakimi_memory_list 查询）'),
    },
    async ({ id }) => {
      if (RAW_SELF_KEY_ENV || BOUND_AGENT_TOKEN_ENV) return { content: [{ type: 'text', text: SELF_KEY_DENIAL }], isError: true };
      try {
        const data = await agentApi('/api/shared-memory/desktop/delete', {
          method: 'POST',
          headers: desktopOwnerHeaders(),
          body: JSON.stringify({ id: String(id || '') }),
          timeoutMs: 15000,
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `删除跨端共享记忆失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );
}

server.tool(
  'qq_shared_memory_list',
  '【QQ / 微信 / B站 聊天会话专用（含主人私聊与公开群聊）】查看跨端共享记忆账本（主人私聊会话可查看完整 owner+public 共享记忆，公开群聊仅返回脱敏公开日常记忆）。所有带会话 key 的聊天回合（包括主人 QQ/微信私聊）查询共享记忆必须使用本工具，严禁误调 desktop_hakimi_memory_*。',
  {
    key: z.string().describe('当前会话 key，格式 qq:group:群号、qq:private:QQ号、wechat:* 或 bili-dm:UID'),
    token: z.string().describe('当前会话令牌'),
    keyword: z.string().optional().describe('可选搜索关键词'),
  },
  async ({ key, token, keyword = '' }) => {
    const denied = sharedMemoryKeyGuard(key);
    if (denied) return { content: [{ type: 'text', text: denied }], isError: true };
    try {
      const q = new URLSearchParams({ key: resolveBoundKey(key) || canonicalSharedMemoryKey(key), keyword });
      const data = await agentApi(`/api/socialV2/shared-memory?${q.toString()}`, {
        headers: { 'x-agent-token': token },
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `读取共享记忆失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'qq_shared_memory_add',
  '【QQ / 微信 / B站 聊天会话专用（含主人私聊与公开群聊）】将值得跨端同步给主人桌面端与桌面桌宠记住的事项写入「跨端共享记忆账本」：① 在主人 QQ/微信私聊或 B站私信中记录主人交代的新近况/偏好/约定（默认 owner 私密层）；② 在群聊中遇到好玩梗或群友趣事想回去讲给主人听时记录（服务端自动锁定为 public 群聊见闻）。聊天会话（含主人私聊）写入共享记忆必须使用本工具，严禁误调 desktop_hakimi_memory_*。',
  {
    key: z.string().describe('当前会话 key，格式 group:群号、private:QQ号 或 bili-dm:UID'),
    token: z.string().describe('当前会话令牌'),
    content: z.string().min(1).max(360).describe('简明记录内容（勿包含任何隐私或凭据）'),
    visibility: z.enum(['owner', 'public']).optional().describe('可见层（群聊会话会被服务端强制锁定为 public）'),
    category: z.enum(['preference', 'event', 'note', 'group_fun']).optional().describe('分类'),
  },
  async ({ key, token, content, visibility, category }) => {
    const denied = sharedMemoryKeyGuard(key);
    if (denied) return { content: [{ type: 'text', text: denied }], isError: true };
    try {
      const data = await agentApi('/api/socialV2/shared-memory-add', {
        method: 'POST',
        headers: { 'x-agent-token': token },
        body: JSON.stringify({ key: resolveBoundKey(key) || canonicalSharedMemoryKey(key), content, visibility, category }),
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `写入共享记忆失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

if (cfg.socialV2?.tools?.reminders !== false) {
  server.tool(
    'qq_reminder_add',
    '设置跨会话持久化每日闹钟或定时提醒（写入独立文件 state/reminders.json，即使上下文瘦身、重置会话或重启插件都不会丢失）。每天/工作日/单次到点会自动唤醒当前会话发消息提醒对方。',
    {
      key: z.string().describe('当前会话 key，格式 qq:group:群号 或 qq:private:QQ号（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('当前会话令牌'),
      scheduleType: z.enum(['daily', 'weekdays', 'once']).describe('周期类型：daily=每天，weekdays=仅周一至周五，once=指定日期单次'),
      time: z.string().describe('北京时间触发时间，格式 HH:MM（24小时制，如 07:30 或 21:00）'),
      message: z.string().min(1).max(200).describe('到点提醒内容/待办事项（如：叫主人起床、提醒喝水吃药）'),
      date: z.string().optional().describe('仅 scheduleType="once" 可选：YYYY-MM-DD；留空自动顺延今日未过时间或明日'),
      speakVoice: z.boolean().optional().describe('是否期望到点时顺便发一条语音条（仅控制台启用了 TTS 时生效）'),
    },
    async ({ key, token, scheduleType, time, message, date, speakVoice = false }) => {
      try {
        const data = await agentApi('/api/socialV2/reminders/add', {
          method: 'POST',
          headers: { 'x-agent-token': token },
          body: JSON.stringify({ key: resolveBoundKey(key) || canonicalKey(key), scheduleType, time, message, date, speakVoice: Boolean(speakVoice) }),
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `设定持久化闹钟失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'qq_reminder_list',
    '查询当前 QQ 会话已保存的持久化闹钟与定时提醒列表（包含 id、时间、周期、内容与启用状态）。',
    {
      key: z.string().describe('当前会话 key，格式 qq:group:群号 或 qq:private:QQ号（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('当前会话令牌'),
    },
    async ({ key, token }) => {
      try {
        const q = new URLSearchParams({ key: resolveBoundKey(key) || canonicalKey(key) });
        const data = await agentApi(`/api/socialV2/reminders?${q.toString()}`, {
          headers: { 'x-agent-token': token },
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `查询持久化闹钟失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'qq_reminder_remove',
    '删除当前 QQ 会话的一条持久化闹钟或定时提醒（按 qq_reminder_list 返回的 id 删除）。',
    {
      key: z.string().describe('当前会话 key，格式 qq:group:群号 或 qq:private:QQ号（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('当前会话令牌'),
      id: z.string().min(1).describe('要删除的提醒 id（如 rem_a1b2c3d4）'),
    },
    async ({ key, token, id }) => {
      try {
        const data = await agentApi('/api/socialV2/reminders/remove', {
          method: 'POST',
          headers: { 'x-agent-token': token },
          body: JSON.stringify({ key: resolveBoundKey(key) || canonicalKey(key), id: String(id || '').trim() }),
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `删除持久化闹钟失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );
}

if (cfg.socialV2?.enabled !== false) {
  server.tool(
    'qq_schedule_view',
    '查看你自己（猫猫）的 AGY 每日日程完整安排（今天/明天/昨天几点在哪、做什么、穿什么、手边有什么）。当群友问你今天有什么安排、刚才在干嘛、穿什么出门时调用。',
    {
      key: z.string().describe('当前会话 key，格式 qq:group:群号 或 qq:private:QQ号（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('当前会话令牌'),
      day: z.enum(['today', 'tomorrow', 'yesterday']).optional().describe('查看哪一天的日程，默认 today'),
    },
    async ({ key, token, day = 'today' }) => {
      try {
        const q = new URLSearchParams({ key: resolveBoundKey(key) || canonicalKey(key), day });
        const data = await agentApi(`/api/socialV2/schedule-view?${q.toString()}`, {
          headers: { 'x-agent-token': token },
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `查看每日日程失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'qq_schedule_adjust',
    '临时调整你自己（猫猫）的今日/明日日程计划（例如被群友约出去玩、临时换了一套衣服、决定加班或摸鱼宅家），改动会持久化并在之后对话与自拍穿搭联动中生效。',
    {
      key: z.string().describe('当前会话 key，格式 qq:group:群号 或 qq:private:QQ号（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('当前会话令牌'),
      activity: z.string().min(1).max(140).describe('调整后在做什么'),
      start: z.string().optional().describe('可选开始时间 HH:MM（不填则自动修改当前时段）'),
      end: z.string().optional().describe('可选结束时间 HH:MM'),
      scene: z.string().optional().describe('可选所在场景/地点'),
      outfit: z.string().optional().describe('可选穿搭名（会尽量对齐 AGY 生图工作室衣柜）'),
      outfitNote: z.string().optional().describe('可选穿搭细节备注'),
      reason: z.string().optional().describe('可选变动原因（例如：临时答应群友去看电影）'),
    },
    async ({ key, token, activity, start, end, scene, outfit, outfitNote, reason }) => {
      try {
        const payload = { key: resolveBoundKey(key) || canonicalKey(key), activity };
        if (start !== undefined) payload.start = start;
        if (end !== undefined) payload.end = end;
        if (scene !== undefined) payload.scene = scene;
        if (outfit !== undefined) payload.outfit = outfit;
        if (outfitNote !== undefined) payload.outfitNote = outfitNote;
        if (reason !== undefined) payload.reason = reason;
        const data = await agentApi('/api/socialV2/schedule-adjust', {
          method: 'POST',
          headers: { 'x-agent-token': token },
          body: JSON.stringify(payload),
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `调整每日日程失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'qq_owner_proactive_control',
    '管理员私聊主动搭话、休眠开关、三档事件催促闹钟与 6 时段作息权重自主控制工具（仅管理员 QQ 私聊可用）。',
    {
      key: z.string().describe('当前管理员私聊会话 key，格式 qq:private:QQ号'),
      token: z.string().describe('当前会话令牌'),
      action: z.enum(['status', 'enter_sleep', 'cancel_sleep', 'create_alarm', 'cancel_alarm', 'adjust_slot']).describe('操作类型：status查看状态 / enter_sleep开启休眠并设早安催醒 / cancel_sleep取消休眠 / create_alarm创建低中高三档催促闹钟 / cancel_alarm结束闹钟 / adjust_slot根据主人作息调整6时段权重'),
      tier: z.enum(['sleep', 'low', 'mid', 'high']).optional().describe('档位：create_alarm 用 low/mid/high；adjust_slot 用 sleep/low/mid/high'),
      title: z.string().max(120).optional().describe('闹钟提醒事项内容（create_alarm / enter_sleep 时填）'),
      delayMin: z.number().min(1).max(1440).optional().describe('几分钟后触发（如十分钟后填 10；高档默认 30 分钟可不填）'),
      targetTime: z.string().max(32).optional().describe('明确北京时间点，如 "08:00" 或 "2026-12-11 08:00"'),
      alarmDelayMin: z.number().min(1).max(1440).optional().describe('enter_sleep 时自定义早安闹钟分钟数（不填默认按设置页小时数）'),
      alarmId: z.string().optional().describe('cancel_alarm 时传入要结束的闹钟 ID'),
      slotIndex: z.number().int().min(0).max(5).optional().describe('adjust_slot 时传入 0~5 对应 6 个时段'),
      name: z.string().max(20).optional().describe('adjust_slot 时可选更新时段名称'),
      reason: z.string().max(100).optional().describe('可选说明原因（写入运行日志）'),
    },
    async ({ key, token, action, tier, title, delayMin, targetTime, alarmDelayMin, alarmId, slotIndex, name, reason }) => {
      try {
        const payload = { key: resolveBoundKey(key) || canonicalKey(key), action };
        if (tier !== undefined) payload.tier = tier;
        if (title !== undefined) payload.title = title;
        if (delayMin !== undefined) payload.delayMin = delayMin;
        if (targetTime !== undefined) payload.targetTime = targetTime;
        if (alarmDelayMin !== undefined) payload.alarmDelayMin = alarmDelayMin;
        if (alarmId !== undefined) payload.alarmId = alarmId;
        if (slotIndex !== undefined) payload.slotIndex = slotIndex;
        if (name !== undefined) payload.name = name;
        if (reason !== undefined) payload.reason = reason;
        const data = await agentApi('/api/socialV2/owner-proactive/agent-control', {
          method: 'POST',
          headers: { 'x-agent-token': token },
          body: JSON.stringify(payload),
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `私聊作息/闹钟控制失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'music_listen',
    '收听并解析网易云音乐或 QQ 音乐歌曲（只读）。支持传入网易云/QQ音乐长链、短链、消息里的 [音乐分享 | ...] 卡片文本、163:歌曲ID、qq:songmid 或歌名关键词。返回歌名、歌手、专辑、双语时间轴歌词、热门评论、专辑封面图，以及经 FFmpeg 截取压缩的受控试听 MP3 路径 audio.filePath；当 audio.available 为 true 时，务必紧接着调用内置 read_file(Path=audio.filePath) 原生收听旋律、乐器编曲、节奏与歌手唱腔情绪！',
    {
      target: z.string().min(1).max(600).describe('网易云音乐或 QQ 音乐链接、短链、音乐分享卡片文本、163:歌曲ID、qq:songmid，或“歌名 歌手”关键词'),
      audioUrl: z.string().max(500).optional().describe('可选：若消息卡片中带有「音源直链: ...」，原样传入可直接拉取签名音频流'),
      startSec: z.number().min(0).max(3600).optional().describe('可选：指定从第几秒开始截取试听（不填则自动切入人声/副歌黄金段；想听前奏传 0）'),
      clipSec: z.number().int().min(15).max(120).optional().describe('可选：截取试听时长秒数（默认 60 秒）'),
      includeCover: z.boolean().optional().describe('是否附带专辑封面图片块，默认 true'),
      token: z.string().optional().describe('当前会话令牌'),
    },
    async ({ target, audioUrl, startSec, clipSec, includeCover = true, token = '' }) => {
      try {
        const q = new URLSearchParams({ target: String(target || '') });
        if (audioUrl) q.set('audioUrl', String(audioUrl));
        if (startSec !== undefined) q.set('startSec', String(startSec));
        if (clipSec !== undefined) q.set('clipSec', String(clipSec));
        if (includeCover === false) q.set('cover', '0');
        const tok = String(token || '').trim();
        const data = await agentApi(`/api/music/agent/listen?${q.toString()}`, {
          timeoutMs: 60000,
          ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
        });
        const coverObj = data?.cover && typeof data.cover === 'object' ? data.cover : null;
        const textPayload = { ...data };
        if (coverObj) {
          textPayload.cover = { mimeType: coverObj.mimeType, bytes: coverObj.bytes };
        }
        const content = [{ type: 'text', text: serializeModelData(textPayload) }];
        if (coverObj?.base64 && coverObj?.mimeType) {
          content.push({
            type: 'image',
            mimeType: coverObj.mimeType,
            data: coverObj.base64,
          });
        }
        return { content };
      } catch (error) {
        return { content: [{ type: 'text', text: `听歌解析失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'music_search',
    '在网易云音乐与 QQ 音乐中搜索歌曲（只读），返回候选曲目列表（含平台、歌曲 ID、歌手、专辑、时长、是否 VIP 与分享链接）。',
    {
      query: z.string().min(1).max(120).describe('搜歌关键词，如“晴天 周杰伦”或歌词片段'),
      platform: z.enum(['auto', 'netease', 'qq']).optional().describe('搜索平台：auto（默认双平台聚合，免费可播曲优先）、netease（网易云）、qq（QQ音乐）'),
      limit: z.number().int().min(1).max(12).optional().describe('返回条数，默认 6'),
      token: z.string().optional().describe('当前会话令牌'),
    },
    async ({ query, platform = 'auto', limit = 6, token = '' }) => {
      try {
        const q = new URLSearchParams({
          query: String(query || ''),
          platform: String(platform || 'auto'),
          limit: String(limit),
        });
        const tok = String(token || '').trim();
        const data = await agentApi(`/api/music/agent/search?${q.toString()}`, {
          timeoutMs: 25000,
          ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `搜歌失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'qq_share_music',
    '在当前聊天会话中搜歌并发送一张可点击播放的网易云音乐 / QQ 音乐分享卡片（若网关未配音乐签名则自动优雅降级为图文链接卡片），可选附带一句推歌短评与 throughSeq 一步标读收尾。',
    {
      key: z.string().describe('当前会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID'),
      token: z.string().describe('当前会话令牌'),
      target: z.string().min(1).max(300).describe('直接传“歌名 歌手”关键词（会自动搜索最佳曲目），或传网易云/QQ音乐链接、163:歌曲ID、qq:songmid'),
      platform: z.enum(['auto', 'netease', 'qq']).optional().describe('优先平台：auto（默认优先选非 VIP 可直播版本）、netease、qq'),
      comment: z.string().max(200).optional().describe('可选：随音乐卡片一起发出的简短推歌话语（无需再额外调用 qq_send_message）'),
      throughSeq: z.number().int().positive().optional().describe('可选：传入本次快照的 readThroughSeq 一步完成已读收尾'),
    },
    async ({ key, token, target, platform, comment, throughSeq }) => {
      try {
        const payload = {
          key: resolveBoundKey(key) || canonicalKey(key),
          target,
        };
        if (platform !== undefined) payload.platform = platform;
        if (comment !== undefined) payload.comment = comment;
        if (throughSeq !== undefined) payload.throughSeq = throughSeq;
        const data = await agentApi('/api/music/agent/share', {
          method: 'POST',
          headers: { 'x-agent-token': token },
          body: JSON.stringify(payload),
          timeoutMs: 35000,
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `分享音乐卡片失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );
}

// ── 网易云音乐「一起听」与歌曲链接高潮试听工具集 ──────────────────────────────
server.tool(
  'ncm_room_join',
  '创建网易云音乐「一起听」房间，或接受主人发来的邀请链接/短链/roomId 加入一起听房间（仅主人私聊或桌面端可用）。',
  {
    input: z.string().optional().describe('可选：一起听邀请链接、163cn.tv 短链、分享文案或 roomId；留空则主动创建新房间并返回邀请链接'),
    key: z.string().optional().describe('可选：当前会话 key'),
    token: z.string().optional().describe('可选：当前会话令牌'),
  },
  async ({ input = '', key = '', token = '' } = {}) => {
    try {
      const tok = String(token || '').trim();
      const data = await agentApi('/api/ncm/agent/room-join', {
        method: 'POST',
        body: JSON.stringify({ input: String(input || ''), key: key ? (resolveBoundKey(key) || key) : '' }),
        timeoutMs: 30000,
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `网易云一起听进房失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'ncm_room_status',
  '查询当前网易云小号登录态、「一起听」房间实时曲目、当前播放秒数、当前句前后同步歌词以及本机客户端状态（只读）。',
  {
    key: z.string().optional().describe('可选：当前会话 key'),
    token: z.string().optional().describe('可选：当前会话令牌'),
  },
  async ({ key = '', token = '' } = {}) => {
    try {
      const tok = String(token || '').trim();
      const data = await agentApi('/api/ncm/agent/room-status', {
        method: 'POST',
        body: JSON.stringify({ key: key ? (resolveBoundKey(key) || key) : '' }),
        timeoutMs: 15000,
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查询网易云房间状态失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'ncm_queue_control',
  '在网易云「一起听」房间内搜歌（search）、推歌入队（add）、切歌/切下一首（next）或切换播放模式（mode，仅主人私聊或桌面端可用）。',
  {
    action: z.enum(['add', 'next', 'mode', 'search']).describe('操作：search=只读搜歌核对候选版本；add=搜歌或按 songId/链接推歌进房间；next=切歌（不传 query/songId 直接切房间队列下一首，传入则立即插播切到该曲）；mode=切换播放模式'),
    query: z.string().optional().describe('action 为 search / add / next 时可选：搜歌关键词（如“夏夜晚风 伍佰”）或网易云歌曲链接'),
    songId: z.union([z.string(), z.number()]).optional().describe('action 为 add / next / search 时可选：指定网易云纯数字 songId'),
    playMode: z.string().optional().describe('action="mode" 时必填：ORDER_LOOP（兼容 LIST_LOOP）/ SINGLE_LOOP / RANDOM'),
    key: z.string().optional().describe('可选：当前会话 key'),
    token: z.string().optional().describe('可选：当前会话令牌'),
  },
  async ({ action, query = '', songId = '', playMode = '', key = '', token = '' }) => {
    try {
      const tok = String(token || '').trim();
      const data = await agentApi('/api/ncm/agent/queue', {
        method: 'POST',
        body: JSON.stringify({
          action,
          query: String(query || ''),
          songId: songId !== undefined && songId !== null ? String(songId) : '',
          playMode: String(playMode || ''),
          key: key ? (resolveBoundKey(key) || key) : '',
        }),
        timeoutMs: 25000,
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `控制网易云一起听歌单失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'ncm_get_lyrics',
  '读取网易云当前播放歌曲或指定 songId 在某个播放秒数附近的逐字/LRC 歌词窗口（只读）。',
  {
    songId: z.union([z.string(), z.number()]).optional().describe('可选：网易云 songId；留空默认取当前一起听房间正在播放的歌曲'),
    positionSec: z.number().min(0).optional().describe('可选：定位秒数；留空默认取当前房间实时播放进度'),
    key: z.string().optional().describe('可选：当前会话 key'),
    token: z.string().optional().describe('可选：当前会话令牌'),
  },
  async ({ songId, positionSec, key = '', token = '' } = {}) => {
    try {
      const tok = String(token || '').trim();
      const payload = { key: key ? (resolveBoundKey(key) || key) : '' };
      if (songId !== undefined && songId !== null && String(songId).trim() !== '') payload.songId = String(songId).trim();
      if (positionSec !== undefined) payload.positionSec = positionSec;
      const data = await agentApi('/api/ncm/agent/lyrics', {
        method: 'POST',
        body: JSON.stringify(payload),
        timeoutMs: 15000,
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取网易云歌词失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'ncm_analyze_track',
  '解析网易云歌曲（传 songId 或链接）获取高潮 30 秒音频与歌词，或将试听后的结构化听感卡片按 Song ID 永久缓存（已缓存曲目直接返回卡片+歌词，0 音频消耗）。当返回 audioFilePath 时请调用 read_file(Path=audioFilePath) 原生试听，随后调用 action="save_card" 保存听感卡片。',
  {
    action: z.enum(['prepare', 'save_card']).optional().describe('prepare=解析歌曲/拉取缓存或高潮试听音频（默认）；save_card=保存试听后的结构化听感卡片'),
    songId: z.union([z.string(), z.number()]).optional().describe('网易云 songId（prepare 时可留空取当前房间歌曲；save_card 时必填）'),
    url: z.string().optional().describe('prepare 时可选：网易云歌曲链接或 163cn.tv 短链'),
    card: z.object({
      name: z.string().optional(),
      artist: z.string().optional(),
      album: z.string().optional(),
      style: z.string().optional().describe('曲风/流派，如 City Pop / 抒情摇滚'),
      mood: z.string().optional().describe('情绪氛围，如 温柔治愈 / 燃系热血'),
      vocals: z.string().optional().describe('人声与唱腔特点'),
      vocal: z.string().optional().describe('vocals 的兼容别名'),
      rhythm: z.string().optional().describe('节奏与编曲器乐特点'),
      highlight: z.string().optional().describe('副歌/记忆点亮点'),
      highlights: z.string().optional().describe('highlight 的兼容别名'),
      summary: z.string().optional().describe('一句话听感总结'),
    }).optional().describe('action="save_card" 时传入结构化听感卡片'),
    key: z.string().optional().describe('可选：当前会话 key'),
    token: z.string().optional().describe('可选：当前会话令牌'),
  },
  async ({ action = 'prepare', songId, url = '', card, key = '', token = '' } = {}) => {
    try {
      const tok = String(token || '').trim();
      const payload = {
        action,
        key: key ? (resolveBoundKey(key) || key) : '',
      };
      if (songId !== undefined && songId !== null && String(songId).trim() !== '') payload.songId = String(songId).trim();
      if (url) payload.url = String(url);
      if (card) payload.card = card;
      const data = await agentApi('/api/ncm/agent/analyze', {
        method: 'POST',
        body: JSON.stringify(payload),
        timeoutMs: 60000,
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
      });
      const lines = [];
      const audioPath = data?.audioFilePath || data?.audioFile || '';
      if (audioPath && !data?.cached) {
        const resolvedSongId = String(data?.songId || data?.detail?.songId || songId || '');
        lines.push(`[网易云高潮试听音轨已就绪] 请调用 read_file(Path=${JSON.stringify(audioPath)}) 原生试听，听完后调用 ncm_analyze_track(action="save_card", songId=${JSON.stringify(resolvedSongId)}, card={...}) 永久缓存该 Song ID 听感卡片（下次再听 0 音频消耗）。`);
      }
      lines.push(serializeModelData(data));
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `网易云曲目分析失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'qq_remote_task',
  '【仅限 /agy 与 #agy 远程任务对话调用】凭任务首包签发的单次专属 taskToken（rtk_*），向管理员手机发起秒级拍板确认（ask_owner）、列出可用群/好友（list_contacts）、读取或搜索聊天记录（read_recent / search_history），或向其他会话发通知（send_cross_chat，处于跨群污染态时服务端会自动挂起要求管理员手机端 #答 确认）。普通聊天会话无 taskToken 严禁调用。',
  {
    taskToken: z.string().describe('任务首包提供的 rtk_* 单次任务专属令牌'),
    action: z.enum(['ask_owner', 'list_contacts', 'read_recent', 'search_history', 'send_cross_chat', 'status']).describe('动作类型'),
    question: z.string().optional().describe('ask_owner 时必填：向管理员请示的问题'),
    options: z.array(z.string()).max(9).optional().describe('ask_owner 时可选：编号选项列表'),
    timeoutSeconds: z.number().optional().describe('ask_owner 等待秒数，默认 300'),
    target: z.string().optional().describe('目标会话名称或 sessionKey（如 qq:group:123456）'),
    platform: z.enum(['all', 'qq', 'wechat']).optional().describe('平台过滤'),
    kind: z.enum(['all', 'group', 'private']).optional().describe('群聊/私聊过滤'),
    query: z.string().optional().describe('搜索关键词'),
    sender: z.string().optional().describe('按发言人筛选'),
    limit: z.number().optional().describe('返回条数'),
    offset: z.number().optional().describe('分页偏移'),
    message: z.string().optional().describe('send_cross_chat 待发送消息正文'),
  },
  async (args = {}) => {
    if (RAW_SELF_KEY_ENV) {
      return {
        content: [{ type: 'text', text: '会话越权拒绝：普通 QQ/B站 聊天会话禁止调用远程派活专属工具 qq_remote_task' }],
        isError: true,
      };
    }
    if (getConfig()?.remoteTask?.enabled !== true) {
      return {
        content: [{ type: 'text', text: '物理关闭拦截：远程派活总开关当前处于关闭状态，请在控制台「访问与安全」开启后再使用' }],
        isError: true,
      };
    }
    const cleanToken = String(args.taskToken ?? '').trim();
    if (!cleanToken.startsWith('rtk_')) {
      return {
        content: [{ type: 'text', text: '未授权：缺少有效的 rtk_* 远程任务令牌 (taskToken)' }],
        isError: true,
      };
    }
    try {
      const waitSec = Math.min(600, Math.max(15, Number(args.timeoutSeconds) || 300));
      const timeoutMs = (args.action === 'ask_owner' || args.action === 'send_cross_chat')
        ? (waitSec + 15) * 1000
        : 15_000;
      const data = await agentApi('/api/remote-task/agent/call', {
        method: 'POST',
        headers: { 'x-remote-task-token': cleanToken },
        body: JSON.stringify(args),
        timeoutMs,
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `远程任务工具调用失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'qq_group_admin',
  '执行受限 QQ 群管动作（禁言 mute / 解除禁言 unmute / 踢出群聊 kick / 修改群名片 set_card）。仅在管理员于控制台「22 项细粒度动作权限表」中显式开启对应高危开关时物理注册，服务端强制校验当前会话令牌、单群作用域以及主人/机器人自身防误伤保护。',
  {
    token: z.string().describe('当前会话令牌（见唤醒提示中的【会话令牌】）'),
    action: z.enum(['mute', 'unmute', 'kick', 'set_card']).describe('群管动作：mute=禁言，unmute=解禁，kick=踢人，set_card=改群名片'),
    targetUserId: z.union([z.string(), z.number()]).describe('目标群成员 QQ 号'),
    targetGroupId: z.union([z.string(), z.number()]).optional().describe('目标群号（群聊会话自动锁定当前群可省略；主人私聊会话必填）'),
    durationSec: z.union([z.number(), z.string()]).optional().describe('action="mute" 时禁言时长（秒或 10m/2h/1d，默认 600 秒，最大 30 天）'),
    rejectAddRequest: z.boolean().optional().describe('action="kick" 时是否同时拉黑拒绝再次加群，默认 false'),
    card: z.string().max(60).optional().describe('action="set_card" 时的新群名片（传空串清除群名片）'),
  },
  async ({ token, action, targetUserId, targetGroupId, durationSec, rejectAddRequest, card }) => {
    if (SELF_KEY && SELF_KEY.startsWith('group:')) {
      const boundGid = SELF_KEY.slice(6);
      const reqGid = targetGroupId != null ? String(targetGroupId).replace(/\D/g, '') : '';
      if (reqGid && reqGid !== boundGid) {
        return { content: [{ type: 'text', text: SELF_KEY_DENIAL }], isError: true };
      }
    } else if (RAW_SELF_KEY_ENV) {
      if (!isOwnerChatSelfKeyForMcp()) {
        return { content: [{ type: 'text', text: SELF_KEY_DENIAL }], isError: true };
      }
    }
    if (!detectDefaultGroupAdminActive()) {
      return {
        content: [{ type: 'text', text: '物理关闭拦截：群管动作权限当前处于全部锁死状态，请在控制台「22 项动作权限」开启后再使用' }],
        isError: true,
      };
    }
    try {
      const tok = String(token || '').trim();
      const data = await agentApi('/api/group-admin/agent/execute', {
        method: 'POST',
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
        body: JSON.stringify({
          groupId: targetGroupId != null ? String(targetGroupId) : '',
          targetUserId: String(targetUserId ?? ''),
          action,
          ...(durationSec !== undefined ? { durationSec } : {}),
          ...(rejectAddRequest !== undefined ? { rejectAddRequest: Boolean(rejectAddRequest) } : {}),
          ...(card !== undefined ? { card: String(card) } : {}),
        }),
        timeoutMs: 20000,
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `群管动作执行失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'qq_qzone',
  'QQ 空间（Qzone）说说发布、动态读取与互动单聚合工具（仅当控制台开启 QQ 空间物理热插拔总开关且动作权限矩阵放行 postQzone 时可用；严禁在公开说说中写入任何私聊隐私内容）。',
  {
    action: z.enum(['status', 'list_feeds', 'publish', 'like', 'comment', 'delete']).describe('动作：status=查看空间状态与今日配额，list_feeds=读取空间说说列表，publish=发布图文说说，like=点赞说说，comment=评论说说，delete=删除说说'),
    content: z.string().max(800).optional().describe('publish 说说正文（<=800字）或 comment 评论内容（<=240字）'),
    imagePaths: z.array(z.string().min(1).max(500)).max(9).optional().describe('可选：publish 配图本地路径列表（最多 9 张，仅限 AGY 生图工作室/会话媒体缓存白名单目录）'),
    tid: z.string().max(80).optional().describe('like / comment / delete 目标说说的 tid'),
    targetUin: z.string().max(20).optional().describe('可选：目标空间主人 QQ 号（留空默认为机器人自身空间）'),
    count: z.number().int().min(1).max(20).optional().describe('list_feeds 读取条数（1~20，默认 10）'),
    token: z.string().optional().describe('可选：当前唤醒会话令牌'),
  },
  async ({ action, content, imagePaths, tid, targetUin, count, token = '' }) => {
    try {
      const tok = String(token || '').trim();
      const data = await agentApi('/api/qzone/agent/action', {
        method: 'POST',
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
        body: JSON.stringify({
          action,
          ...(content !== undefined ? { content } : {}),
          ...(Array.isArray(imagePaths) ? { imagePaths } : {}),
          ...(tid !== undefined ? { tid } : {}),
          ...(targetUin !== undefined ? { targetUin } : {}),
          ...(count !== undefined ? { count } : {}),
        }),
        timeoutMs: 30000,
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `QQ 空间操作失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

const IS_MAIN = (() => {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  if (path.resolve(process.argv[1]) === selfPath) return true;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(selfPath);
  } catch {
    return false;
  }
})();
if (IS_MAIN) {
  await server.connect(new StdioServerTransport());
}
