/**
 * 小黑盒（Heybox）社区自包含客户端与 0-Token 记忆模块 (heybox-core.mjs)
 * 协议与签名算法移植自 lumingfei004/dph-heybox (MIT License)
 *
 * 安全与沙箱适配要点：
 * - 登录态完全通过扩展 settings 密钥字段（heyboxCookie，宿主 0600 持久化并自动脱敏）传入，
 *   不读取环境变量或宿主机外部路径，完全兼容默认无密钥沙箱子进程与自定义数据目录（set-datadir）；
 * - 记忆与每日配额状态写入沙箱/扩展受控目录，采用串行队列防并发竞态，并使用 mode: 0o600 + 临时文件原子替换落盘；
 * - 严格配额边界：dailyLimit <= 0 视为禁止操作（绝不取消上限）；
 * - 收紧单次 fetch 超时与节流间隔，避免触碰共享沙箱超时阈值。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { qrcode as createQrCode } from './qrcode.mjs';

export const HEYBOX_API_BASE = 'https://api.xiaoheihe.cn';
export const HEYBOX_WEB_BASE = 'https://www.xiaoheihe.cn';
export const ALPHABET = 'AB45STUVWZEFGJ6CH01D237IXYPQRKLMN89';
export const HMAC_SALT = 'Z7mFG4tQp9Ws2LxB8H';

export const BASE_PARAMS = Object.freeze({
  os_type: 'web',
  app: 'heybox',
  client_type: 'web',
  version: '999.0.4',
  web_version: '3.0',
  x_client_type: 'web',
  x_app: 'heybox_website',
  x_os_type: 'Windows',
  device_info: 'Chrome',
  device_id: '2c2fef8385ccef915e3b3caf94e3aa06',
});

const AUTH_STATUS = new Set(['relogin', 'not_login', 'need_login', 'login_required', 'need_google_check']);
const CAPTCHA_STATUS = new Set(['show_captcha', 'need_captcha']);

const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
const dbl = (v) => ((v << 1) ^ (v & 128 ? 27 : 0)) & 255;
const three = (v) => dbl(v) ^ v;
const nine = (v) => three(dbl(v));
const eleven = (v) => nine(three(dbl(v)));
const thirteen = (v) => eleven(v) ^ nine(v) ^ three(v);

function mix4(a, b, c, d) {
  return [
    thirteen(a) ^ eleven(b) ^ nine(c) ^ three(d),
    three(a) ^ thirteen(b) ^ eleven(c) ^ nine(d),
    nine(a) ^ three(b) ^ thirteen(c) ^ eleven(d),
    eleven(a) ^ nine(b) ^ three(c) ^ thirteen(d),
  ];
}

function mapChars(value, alphabet) {
  let out = '';
  for (const ch of value) out += alphabet[ch.charCodeAt(0) % alphabet.length];
  return out;
}

export function computeHkey(reqPath, timestamp, nonce) {
  const norm = '/' + String(reqPath).split('/').filter(Boolean).join('/') + '/';
  const comps = [
    mapChars(String(timestamp), ALPHABET.slice(0, -2)),
    mapChars(norm, ALPHABET),
    mapChars(nonce, ALPHABET),
  ];
  const max = Math.max(...comps.map((c) => c.length));
  let interleaved = '';
  for (let k = 0; k < max; k += 1) {
    for (const c of comps) if (k < c.length) interleaved += c[k];
  }
  const digest = md5(interleaved.slice(0, 20));
  const tail = [...digest.slice(-6)].map((c) => c.charCodeAt(0));
  const mixed = [...mix4(tail[0], tail[1], tail[2], tail[3]), tail[4], tail[5]];
  const checksum = String(mixed.reduce((a, b) => a + b, 0) % 100).padStart(2, '0');
  const prefix = mapChars(digest.slice(0, 5), ALPHABET.slice(0, -4));
  return prefix + checksum;
}

export function makeNonce(timestamp = Math.floor(Date.now() / 1000)) {
  return md5(`${timestamp}${Date.now()}${Math.random()}`).toUpperCase();
}

export function rndSignature(nonce, time) {
  const message = `${HMAC_SALT}${nonce}${time}:${nonce}`;
  return '15:' + crypto.createHmac('sha256', HMAC_SALT).update(message).digest('hex');
}

export function signParams(reqPath, { timestamp, nonce, workshop = false } = {}) {
  const t = timestamp ?? Math.floor(Date.now() / 1000);
  const n = nonce ?? makeNonce(t);
  const out = { hkey: computeHkey(reqPath, t, n), _time: t, nonce: n };
  if (workshop) out._rnd = rndSignature(n, t);
  return out;
}

export function parseCookieString(raw) {
  const out = {};
  if (!raw) return out;
  if (typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) {
      if (k && v != null) out[String(k).trim()] = String(v).trim();
    }
    return out;
  }
  for (const pair of String(raw).split(';')) {
    const idx = pair.indexOf('=');
    if (idx <= 0) continue;
    const name = pair.slice(0, idx).trim();
    const value = pair.slice(idx + 1).trim();
    if (name) out[name] = value;
  }
  if (out.user_pkey && !out.pkey) out.pkey = out.user_pkey;
  if (out.pkey && !out.user_pkey) out.user_pkey = out.pkey;
  if (out.user_heybox_id && !out.heybox_id) out.heybox_id = out.user_heybox_id;
  if (out.heybox_id && !out.user_heybox_id) out.user_heybox_id = out.heybox_id;
  return out;
}

export function extractLinkId(input) {
  const s = String(input ?? '').trim();
  if (!s) return '';
  if (/^\d{4,20}$/.test(s)) return s;
  const m1 = s.match(/\/link\/(\d{4,20})/i);
  if (m1) return m1[1];
  const m2 = s.match(/[?&]link_id=(\d{4,20})/i);
  if (m2) return m2[1];
  return '';
}

function beijingDateStr() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

/** 严格解析每日限额：<= 0 或非有限正数视为 0（禁止操作，绝不取消上限） */
export function parseStrictDailyLimit(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n;
}

function extractBlocksText(value) {
  if (typeof value === 'string') {
    try {
      const blocks = JSON.parse(value);
      if (Array.isArray(blocks)) {
        return blocks
          .filter((b) => b && (b.type === 'text' || typeof b.text === 'string'))
          .map((b) => String(b.text || '').trim())
          .filter(Boolean)
          .join('\n');
      }
    } catch {}
    return value;
  }
  return '';
}

function findCommentsRecursive(value, depth = 0) {
  if (!value || depth > 4) return null;
  if (Array.isArray(value)) {
    if (value.length && value.every((v) => v && typeof v === 'object' && ('commentid' in v || 'comment_id' in v))) {
      return value;
    }
    for (const v of value) {
      const r = findCommentsRecursive(v, depth + 1);
      if (r) return r;
    }
    return null;
  }
  if (typeof value === 'object') {
    for (const k of ['comments', 'comment_list', 'list', 'data']) {
      if (value[k]) {
        const r = findCommentsRecursive(value[k], depth + 1);
        if (r) return r;
      }
    }
    for (const v of Object.values(value)) {
      const r = findCommentsRecursive(v, depth + 1);
      if (r) return r;
    }
  }
  return null;
}

/** 解析沙箱/扩展受控可写目录（在默认沙箱子进程中 os.homedir() 已重定向至 <DATA_DIR>/plugin-sandbox-home） */
export function resolveSandboxStateFile(extensionDir = '') {
  const baseDir = extensionDir
    ? path.join(extensionDir, '.hakimi-cache')
    : path.join(os.homedir(), '.heybox-community');
  return path.join(baseDir, 'memory-state.json');
}

/** 解析沙箱受控的扫码会话凭据文件（0600 原子落盘，永不回显 pkey） */
export function resolveSandboxSessionFile(extensionDir = '') {
  const baseDir = extensionDir
    ? path.join(extensionDir, '.hakimi-cache')
    : path.join(os.homedir(), '.heybox-community');
  return path.join(baseDir, 'heybox-session.json');
}

export function resolveSandboxQrHtmlFile(extensionDir = '') {
  const baseDir = extensionDir
    ? path.join(extensionDir, '.hakimi-cache')
    : path.join(os.homedir(), '.heybox-community');
  return path.join(baseDir, 'heybox-qr.html');
}

export function resolveSandboxQrPendingFile(extensionDir = '') {
  const baseDir = extensionDir
    ? path.join(extensionDir, '.hakimi-cache')
    : path.join(os.homedir(), '.heybox-community');
  return path.join(baseDir, 'heybox-qr-pending.json');
}

export function getActivePendingQr(extensionDir = '') {
  try {
    const pf = resolveSandboxQrPendingFile(extensionDir);
    const hf = resolveSandboxQrHtmlFile(extensionDir);
    if (!fs.existsSync(pf) || !fs.existsSync(hf)) return null;
    const saved = JSON.parse(fs.readFileSync(pf, 'utf8'));
    if (!saved?.token) return null;
    const expireSec = Number(saved.expire || 120);
    const ageSec = Math.floor((Date.now() - Number(saved.createdAt || 0)) / 1000);
    const remainSec = expireSec - ageSec;
    if (remainSec <= 0) return null;
    return {
      remainSec,
      htmlPath: hf,
      fileUrl: 'file:///' + hf.replace(/\\/g, '/'),
    };
  } catch {
    return null;
  }
}

export function renderQrSvg(text) {
  const qr = createQrCode(0, 'M');
  qr.addData(String(text || ''));
  qr.make();
  return qr.createSvgTag({ cellSize: 8, margin: 4 });
}

export function renderQrHtmlPage(qrUrl, expire = 120) {
  const svg = renderQrSvg(qrUrl);
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>小黑盒扫码登录</title>
<style>
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center; background:#0f172a; color:#f8fafc; font-family:system-ui,-apple-system,sans-serif; }
  .box { background:#1e293b; padding:28px 32px; border-radius:18px; text-align:center; box-shadow:0 20px 50px rgba(0,0,0,.45); max-width:380px; }
  .qr { background:#ffffff; padding:16px; border-radius:14px; display:inline-block; margin:16px 0; }
  .qr svg { display:block; width:260px; height:260px; }
  h1 { font-size:18px; margin:0 0 8px; }
  p { font-size:13px; color:#cbd5e1; margin:6px 0; line-height:1.6; }
</style>
</head>
<body>
  <div class="box">
    <h1>小黑盒 App 扫码登录</h1>
    <div class="qr">${svg}</div>
    <p>1. 打开手机「小黑盒 App」右上角扫一扫</p>
    <p>2. 手机点击「确认登录」后，回到哈基米控制台点击<br><strong>「② 确认扫码完成登录」</strong></p>
    <p style="opacity:.7">有效期约 ${expire} 秒</p>
  </div>
</body>
</html>
`;
}

export function mergeSetCookies(cookies, setCookies) {
  for (const raw of setCookies || []) {
    const first = String(raw).split(';')[0];
    const idx = first.indexOf('=');
    if (idx <= 0) continue;
    const name = first.slice(0, idx).trim();
    const value = first.slice(idx + 1).trim();
    if (name) cookies[name] = value;
  }
  return cookies;
}

export class HeyboxCommunityClient {
  constructor({ fetchImpl = fetch, throttleMs = 350 } = {}) {
    this.fetchImpl = fetchImpl;
    this.throttleMs = Math.max(0, Number(throttleMs) || 0);
    this.lastAt = 0;
    this.reqQueue = Promise.resolve();
    this.stateQueue = Promise.resolve();
    this.pendingQr = null;
  }

  #enqueueReq(fn) {
    const run = this.reqQueue.then(async () => {
      const wait = this.throttleMs - (Date.now() - this.lastAt);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      this.lastAt = Date.now();
      return fn();
    });
    this.reqQueue = run.catch(() => {});
    return run;
  }

  /** 串行化状态文件读写，消除并发调用下的读写竞态 */
  #withStateLock(extensionDir, fn) {
    const filePath = resolveSandboxStateFile(extensionDir);
    const run = this.stateQueue.then(() => {
      const st = this.readMemoryState(extensionDir);
      const res = fn(st);
      if (res && res.__save) {
        this.#atomicWriteState(filePath, st);
        return res.value;
      }
      return res;
    });
    this.stateQueue = run.catch(() => {});
    return run;
  }

  #atomicWriteState(filePath, st) {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const payload = JSON.stringify(st, null, 2) + '\n';
    try {
      fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      try { fs.chmodSync(tmpPath, 0o600); } catch {}
      fs.renameSync(tmpPath, filePath);
      try { fs.chmodSync(filePath, 0o600); } catch {}
    } catch (err) {
      try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
      throw err;
    }
  }

  readMemoryState(extensionDir = '') {
    const filePath = resolveSandboxStateFile(extensionDir);
    const today = beijingDateStr();
    const blank = { date: today, daily: { likes: 0, comments: 0, posts: 0 }, entries: [] };
    try {
      if (!fs.existsSync(filePath)) return blank;
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
      const sameDay = parsed?.date === today;
      return {
        date: today,
        daily: sameDay && parsed?.daily ? { ...blank.daily, ...parsed.daily } : { ...blank.daily },
        entries: Array.isArray(parsed?.entries) ? parsed.entries.slice(0, 40) : [],
      };
    } catch {
      return blank;
    }
  }

  /** 0-Token 原子写入精简记忆（自动去重，单条 <= 160 字，最多保留 40 条） */
  recordMemory({ extensionDir = '', kind = 'roam', linkId = '', summary = '' } = {}) {
    const text = String(summary || '').replace(/\s+/g, ' ').trim().slice(0, 160);
    if (!text) return Promise.resolve(null);
    return this.#withStateLock(extensionDir, (st) => {
      const dedupeKey = `${kind}:${linkId || text.slice(0, 32)}`;
      const filtered = st.entries.filter((e) => e.key !== dedupeKey);
      const entry = {
        key: dedupeKey,
        date: beijingDateStr(),
        at: new Date().toISOString(),
        kind,
        linkId: String(linkId || ''),
        summary: text,
      };
      st.entries = [entry, ...filtered].slice(0, 40);
      return { __save: true, value: entry };
    });
  }

  readSandboxSessionCookies(extensionDir = '') {
    const filePath = resolveSandboxSessionFile(extensionDir);
    try {
      if (!fs.existsSync(filePath)) return {};
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
      return parseCookieString(parsed?.cookies || {});
    } catch {
      return {};
    }
  }

  saveSandboxSessionCookies(cookies, extensionDir = '') {
    const filePath = resolveSandboxSessionFile(extensionDir);
    const merged = parseCookieString(cookies);
    this.#atomicWriteState(filePath, { cookies: merged, savedAt: new Date().toISOString() });
    return merged;
  }

  clearSandboxSessionCookies(extensionDir = '') {
    for (const filePath of [
      resolveSandboxSessionFile(extensionDir),
      resolveSandboxQrPendingFile(extensionDir),
      resolveSandboxQrHtmlFile(extensionDir),
    ]) {
      try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } catch {}
    }
    this.pendingQr = null;
  }

  /** 优先读取 settings 密钥字段 heyboxCookie，其次回退沙箱受控扫码凭据（完全兼容无密钥沙箱） */
  resolveCookies(config = {}, extensionDir = '') {
    const fromSetting = parseCookieString(config?.heyboxCookie || '');
    const fromQr = this.readSandboxSessionCookies(extensionDir);
    return parseCookieString({ ...fromQr, ...fromSetting });
  }

  hasLogin(config = {}, extensionDir = '') {
    const c = this.resolveCookies(config, extensionDir);
    return Boolean(c.pkey || c.user_pkey);
  }

  hasBrowserToken(config = {}, extensionDir = '') {
    const c = this.resolveCookies(config, extensionDir);
    return Boolean(c.x_xhh_tokenid);
  }

  heyboxId(config = {}, extensionDir = '') {
    const c = this.resolveCookies(config, extensionDir);
    return String(c.heybox_id || c.user_heybox_id || '');
  }

  async startQrLogin({ extensionDir = '', timeoutMs = 6000 } = {}) {
    const data = await this.request({
      path: '/account/get_qrcode_url/',
      params: { app: 'web' },
      cookiesOverride: {},
      timeoutMs,
    });
    const qrUrl = data.result?.qr_url;
    if (!qrUrl) throw new Error('小黑盒接口未返回二维码地址');
    const token = new URL(qrUrl).searchParams.get('qr') || '';
    if (!token) throw new Error('二维码地址中缺少 qr token');
    const expire = Number(data.result?.expire ?? 120);
    this.pendingQr = { token, qrUrl, cookies: {}, createdAt: Date.now(), expire };
    this.#atomicWriteState(resolveSandboxQrPendingFile(extensionDir), this.pendingQr);

    const baseDir = extensionDir
      ? path.join(extensionDir, '.hakimi-cache')
      : path.join(os.homedir(), '.heybox-community');
    fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
    const htmlPath = path.join(baseDir, 'heybox-qr.html');
    fs.writeFileSync(htmlPath, renderQrHtmlPage(qrUrl, expire), { encoding: 'utf8', mode: 0o600 });
    const fileUrl = 'file:///' + htmlPath.replace(/\\/g, '/');

    return [
      `✅ 二维码已生成（有效期 ${expire} 秒）`,
      `请复制下方地址到浏览器打开，用手机小黑盒扫一扫：`,
      fileUrl,
      `手机点「确认登录」后，再点「② 确认扫码登录」即可。`,
    ].join('\n');
  }

  async completeQrLogin({ extensionDir = '', timeoutMs = 6000 } = {}) {
    if (!this.pendingQr?.token) {
      const pf = resolveSandboxQrPendingFile(extensionDir);
      try {
        if (fs.existsSync(pf)) {
          const saved = JSON.parse(fs.readFileSync(pf, 'utf8'));
          if (saved?.token) this.pendingQr = saved;
        }
      } catch {}
    }
    if (!this.pendingQr?.token) {
      throw new Error('请先点击「① 生成小黑盒扫码二维码（免抓包）」生成二维码');
    }
    const { data, setCookies } = await this.request({
      path: '/account/qr_state/',
      params: { app: 'web', qr: this.pendingQr.token },
      cookiesOverride: this.pendingQr.cookies,
      captureCookies: true,
      timeoutMs,
    });
    const cookies = mergeSetCookies({ ...this.pendingQr.cookies }, setCookies);
    this.pendingQr.cookies = cookies;
    const result = data.result ?? {};
    const state = String(result.error ?? '');
    if (state === 'ok') {
      if (result.pkey) cookies.pkey = String(result.pkey);
      if (result.user_pkey) cookies.user_pkey = String(result.user_pkey);
      const profile = result.profile ?? {};
      const detail = result.account_detail ?? {};
      const heyboxId = String(profile.heybox_id ?? detail.userid ?? result.heybox_id ?? '');
      const username = String(profile.username ?? profile.nickname ?? detail.nickname ?? '');
      if (heyboxId) {
        cookies.heybox_id = heyboxId;
        cookies.user_heybox_id = heyboxId;
      }
      this.saveSandboxSessionCookies(cookies, extensionDir);
      this.pendingQr = null;
      for (const f of [resolveSandboxQrPendingFile(extensionDir), resolveSandboxQrHtmlFile(extensionDir)]) {
        try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch {}
      }
      return {
        ok: true,
        state: 'ok',
        heyboxId,
        username,
        message: '扫码登录成功！登录凭据已以 0600 原子落盘至沙箱受控目录（不回显敏感令牌）。',
      };
    }
    if (state === 'ready') {
      return { ok: false, state: 'ready', message: '已在手机扫码，请在小黑盒 App 上点击「确认登录」后再点一次本按钮。' };
    }
    if (state === 'wait' || !state) {
      return { ok: false, state: 'wait', message: '等待扫码中，请用小黑盒 App 扫码确认后再点一次本按钮。' };
    }
    this.pendingQr = null;
    throw new Error(`二维码已失效或被取消（${state}），请重新点击「① 获取小黑盒扫码链接（免抓包）」`);
  }

  async request({ path: reqPath, params = {}, method = 'GET', body, workshop = false, config = {}, extensionDir = '', cookiesOverride = null, captureCookies = false, timeoutMs = 6000 } = {}) {
    const cookies = cookiesOverride ?? this.resolveCookies(config, extensionDir);
    if (method !== 'GET' && !(cookies.pkey || cookies.user_pkey)) {
      throw new Error('小黑盒写操作需要登录，请先点击扫码登录按钮或在设置中填写「小黑盒登录 Cookie」');
    }

    return this.#enqueueReq(async () => {
      const query = { ...BASE_PARAMS, ...params, ...signParams(reqPath, { workshop }) };
      const url = new URL(HEYBOX_API_BASE + reqPath);
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
      }

      const headers = {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
        accept: 'application/json, text/plain, */*',
        referer: HEYBOX_WEB_BASE + '/',
        origin: HEYBOX_WEB_BASE,
      };
      const cookieStr = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
      if (cookieStr) headers.cookie = cookieStr;

      let payload;
      if (body !== undefined) {
        headers['content-type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
        const form = new URLSearchParams();
        for (const [k, v] of Object.entries(body)) {
          if (v !== undefined && v !== null) form.set(k, String(v));
        }
        payload = form.toString();
      }

      const res = await this.fetchImpl(url, {
        method,
        headers,
        body: payload,
        signal: AbortSignal.timeout(Math.max(1500, Math.min(12000, Number(timeoutMs) || 6000))),
      });
      if (res.status === 401 || res.status === 403) throw new Error('小黑盒返回 401/403：登录态可能失效，请更新设置中的 Cookie');
      if (res.status === 429) throw new Error('小黑盒限流（429），已停止请求');
      const setCookies = typeof res.headers?.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
      const data = await res.json();
      if (data?.status === 'ok') return captureCookies ? { data, setCookies } : data;
      if (AUTH_STATUS.has(data?.status)) throw new Error(`登录态失效（${data.status}），请更新设置中的 Cookie`);
      if (CAPTCHA_STATUS.has(data?.status)) throw new Error(`触发验证码（${data.status}），请稍后再试`);
      throw new Error(`小黑盒拒绝（${data?.status ?? 'error'}）：${data?.msg ?? ''}`.trim());
    });
  }

  async verifyStatus({ config = {}, extensionDir = '', timeoutMs = 6000 } = {}) {
    if (!this.hasLogin(config, extensionDir)) return { loggedIn: false, heyboxId: '', username: '', hasBrowserToken: false };
    const data = await this.request({ path: '/account/restore_login', config, extensionDir, timeoutMs });
    const r = data.result ?? {};
    const profile = r.profile ?? {};
    const detail = r.account_detail ?? {};
    const id = String(profile.heybox_id ?? detail.userid ?? r.heybox_id ?? this.heyboxId(config, extensionDir));
    const username = String(profile.username ?? profile.nickname ?? detail.nickname ?? '');
    return { loggedIn: Boolean(id), heyboxId: id, username, hasBrowserToken: this.hasBrowserToken(config, extensionDir) };
  }

  async getFeed({ limit = 8, blockWords = [], config = {}, extensionDir = '', timeoutMs = 6000 } = {}) {
    const data = await this.request({
      path: '/bbs/app/feeds',
      params: { offset: 0, limit: Math.min(25, limit + 8), pull: '0', dw: '604' },
      config,
      extensionDir,
      timeoutMs,
    });
    const raw = data.result?.links ?? [];
    const blocks = blockWords.map((w) => w.toLowerCase()).filter(Boolean);
    const items = [];
    for (const it of raw) {
      const id = String(it.linkid ?? it.link_id ?? '');
      if (!id) continue;
      const title = String(it.title ?? it.description ?? '（无标题）').replace(/\s+/g, ' ').trim().slice(0, 90);
      const topics = Array.isArray(it.topics) ? it.topics.map((t) => String(t?.name || '')).filter(Boolean) : [];
      const hay = `${title} ${topics.join(' ')}`.toLowerCase();
      if (blocks.some((b) => hay.includes(b))) continue;
      items.push({
        linkId: id,
        title,
        author: String(it.user?.username ?? it.user?.nickname ?? ''),
        likes: Number(it.link_award_num ?? it.up ?? 0),
        comments: Number(it.comment_num ?? 0),
        url: `${HEYBOX_WEB_BASE}/app/bbs/link/${id}`,
      });
      if (items.length >= limit) break;
    }
    return items;
  }

  async searchPosts(keyword, { limit = 6, config = {}, extensionDir = '', timeoutMs = 6000 } = {}) {
    const data = await this.request({
      path: '/bbs/app/api/general/search/v1',
      params: { q: keyword, search_type: 'link', offset: 0, limit: Math.max(3, limit) },
      config,
      extensionDir,
      timeoutMs,
    });
    return (data.result?.items ?? [])
      .map((it) => it.info ?? it)
      .filter((info) => info && (info.linkid ?? info.link_id))
      .slice(0, limit)
      .map((info) => {
        const id = String(info.linkid ?? info.link_id ?? '');
        return {
          linkId: id,
          title: String(info.title ?? info.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 90),
          author: String(info.user?.username ?? info.user?.nickname ?? ''),
          likes: Number(info.link_award_num ?? info.up ?? 0),
          url: `${HEYBOX_WEB_BASE}/app/bbs/link/${id}`,
        };
      });
  }

  async getPostDetail(target, { ownerHeyboxId = '', config = {}, extensionDir = '', timeoutMs = 6000 } = {}) {
    const linkId = extractLinkId(target);
    if (!linkId) throw new Error('请提供有效的小黑盒 link_id 或帖子链接');
    const data = await this.request({
      path: '/bbs/app/link/tree',
      params: { link_id: linkId, page: 1, is_first: 1, index: 1, owner_only: 0, offset: 0, limit: 10, sort_filter: 'hot' },
      config,
      extensionDir,
      timeoutMs,
    });
    const result = data.result ?? {};
    const link = result.link ?? result;
    const user = link.user ?? {};
    const authorId = String(user.userid ?? user.heybox_id ?? '');
    const comments = (findCommentsRecursive(result) ?? []).slice(0, 6).map((c) => ({
      author: String(c.user?.username ?? c.user?.nickname ?? '匿名'),
      likes: Number(c.up ?? c.like_num ?? 0),
      text: String(c.text ?? c.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 140),
    }));
    return {
      linkId,
      title: String(link.title ?? '（无标题）').trim(),
      author: String(user.username ?? user.nickname ?? '未知'),
      isOwnerAuthor: Boolean(ownerHeyboxId && authorId && authorId === ownerHeyboxId),
      likes: Number(link.link_like_count ?? link.like_num ?? 0),
      commentCount: Number(link.comment_num ?? comments.length),
      text: (extractBlocksText(link.text) || String(link.description ?? '')).trim().slice(0, 800),
      comments,
      url: `${HEYBOX_WEB_BASE}/app/bbs/link/${linkId}`,
    };
  }

  async getGames(query = '', { config = {}, extensionDir = '', timeoutMs = 6000 } = {}) {
    if (query) {
      const data = await this.request({ path: '/game/search/', params: { q: query, offset: 0, limit: 10 }, config, extensionDir, timeoutMs });
      return (data.result?.games ?? []).slice(0, 10).map((g) => ({
        appid: String(g.appid ?? g.steam_appid ?? ''),
        name: String(g.name ?? g.game_name ?? ''),
        score: g.score ?? g.comment_score ?? null,
      }));
    }
    const uid = this.heyboxId(config, extensionDir);
    if (!uid) throw new Error('未检测到 heybox_id，请先扫码登录或在设置中填写 Cookie');
    const data = await this.request({ path: '/account/game_list/', params: { userid: uid, offset: 0, limit: 12, sort: 'time' }, config, extensionDir, timeoutMs });
    return (data.result?.game_list ?? []).slice(0, 12).map((g) => ({
      appid: String(g.appid ?? g.steam_appid ?? ''),
      name: String(g.name ?? g.game_name ?? ''),
      score: g.score ?? g.comment_score ?? null,
    }));
  }

  async #reserveDailyQuota({ extensionDir = '', field, limit, label }) {
    const strictLimit = parseStrictDailyLimit(limit, 0);
    if (strictLimit <= 0) {
      throw new Error(`今日${label}限额为 0（已禁止该操作），请在设置中设为 >= 1`);
    }
    return this.#withStateLock(extensionDir, (st) => {
      const used = Number(st.daily[field] || 0);
      if (used >= strictLimit) {
        throw new Error(`今日${label}已达上限 (${used}/${strictLimit})`);
      }
      st.daily[field] = used + 1;
      return { __save: true, value: st.daily[field] };
    });
  }

  async #rollbackDailyQuota({ extensionDir = '', field }) {
    try {
      await this.#withStateLock(extensionDir, (st) => {
        st.daily[field] = Math.max(0, Number(st.daily[field] || 0) - 1);
        return { __save: true, value: st.daily[field] };
      });
    } catch {}
  }

  async likePost(target, { allowLike = false, dailyLimit = 15, config = {}, extensionDir = '', timeoutMs = 6000 } = {}) {
    if (!allowLike) throw new Error('点赞开关默认关闭，请在扩展设置中开启「允许小黑盒点赞」');
    const linkId = extractLinkId(target);
    if (!linkId) throw new Error('请提供有效的 link_id');
    await this.#reserveDailyQuota({ extensionDir, field: 'likes', limit: dailyLimit, label: '点赞' });
    try {
      await this.request({
        path: '/bbs/app/profile/award/link',
        method: 'POST',
        body: { link_id: linkId, award_type: '1' },
        workshop: true,
        config,
        extensionDir,
        timeoutMs,
      });
      return { ok: true, linkId };
    } catch (err) {
      await this.#rollbackDailyQuota({ extensionDir, field: 'likes' });
      throw err;
    }
  }

  async commentPost(target, text, { allowComment = false, dailyLimit = 5, syncMemory = true, config = {}, extensionDir = '', timeoutMs = 6000 } = {}) {
    if (!allowComment) throw new Error('评论开关默认关闭防误发，请在扩展设置中开启「允许发表公开评论」');
    const linkId = extractLinkId(target);
    const content = String(text || '').trim().slice(0, 500);
    if (!linkId || !content) throw new Error('发表评论需要提供有效的 link_id 与正文');
    await this.#reserveDailyQuota({ extensionDir, field: 'comments', limit: dailyLimit, label: '评论' });
    try {
      const data = await this.request({
        path: '/bbs/app/comment/create',
        method: 'POST',
        body: { link_id: linkId, text: content, root_id: '-1', reply_id: '-1', is_cy: '0' },
        workshop: true,
        config,
        extensionDir,
        timeoutMs,
      });
      if (syncMemory) {
        await this.recordMemory({ extensionDir, kind: 'comment', linkId, summary: `评论了帖子 ${linkId}：「${content.slice(0, 70)}」` });
      }
      return { ok: true, linkId, commentId: String(data.commentid ?? data.result?.commentid ?? ''), url: `${HEYBOX_WEB_BASE}/app/bbs/link/${linkId}` };
    } catch (err) {
      await this.#rollbackDailyQuota({ extensionDir, field: 'comments' });
      if (String(err?.message || '').includes('评论功能暂不可用')) {
        throw new Error('小黑盒评论需要浏览器完整 Cookie（含 x_xhh_tokenid），请在扩展设置的「小黑盒登录 Cookie」中更新');
      }
      throw err;
    }
  }

  async createPost(title, text, { allowPost = false, draft = false, dailyLimit = 2, syncMemory = true, config = {}, extensionDir = '', timeoutMs = 6000 } = {}) {
    if (!allowPost) throw new Error('发帖开关默认关闭防误发，请在扩展设置中开启「允许发表文字帖」');
    const cleanTitle = String(title || '').trim().slice(0, 80);
    const cleanText = String(text || '').trim().slice(0, 4000);
    if (!cleanTitle || !cleanText) throw new Error('发帖需要提供标题与正文');
    if (!draft) {
      await this.#reserveDailyQuota({ extensionDir, field: 'posts', limit: dailyLimit, label: '发帖' });
    }
    try {
      const data = await this.request({
        path: '/bbs/app/api/link/post',
        method: 'POST',
        body: {
          title: cleanTitle,
          text: JSON.stringify([{ type: 'text', text: cleanText }]),
          post_type: '1',
          link_tag: '11',
          draft: draft ? '1' : '0',
          view_limit: '1',
          original: '1',
          words_count: String(cleanText.length),
        },
        workshop: true,
        config,
        extensionDir,
        timeoutMs,
      });
      const linkId = String(data.link_id ?? data.result?.link_id ?? '');
      if (!draft && syncMemory) {
        await this.recordMemory({ extensionDir, kind: 'post', linkId, summary: `发布了帖子《${cleanTitle}》` });
      }
      return { ok: true, draft: Boolean(draft), linkId, url: linkId ? `${HEYBOX_WEB_BASE}/app/bbs/link/${linkId}` : '' };
    } catch (err) {
      if (!draft) await this.#rollbackDailyQuota({ extensionDir, field: 'posts' });
      throw err;
    }
  }
}
