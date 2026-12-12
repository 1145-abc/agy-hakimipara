/**
 * QQ 空间（Qzone）说说发布、动态读取与互动客户端 (src/qzone-client.js)
 *
 * 设计要点：
 * - 物理级分组热插拔：默认 enabled=false（0 MCP 工具、0 Schema 开销）；开启后仅暴露单聚合工具 `qq_qzone`
 * - 多凭据通道：优先复用 OneBot v11 `get_cookies({ domain: "qzone.qq.com" })` 自动换算 `g_tk`，支持手动 Cookie 与外部 Webhook 网关兜底
 * - 纵深安全护栏：出站正文 `evaluateReplyGuard` + `SENSITIVE_RE`、配图白名单 `realpath` 校验、私聊记忆物理隔离、`state/qzone-state.json` 频控账本。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SENSITIVE_RE } from './sensitive.js';
import { evaluateReplyGuard } from './v2-hybrid-speedup.js';
import { getBeijingDateParts } from './douyin-watch.js';

export const DEFAULT_QZONE_CONFIG = Object.freeze({
  enabled: false,
  cookieMode: 'onebot', // 'onebot' | 'manual' | 'webhook'
  manualCookie: '',
  webhookUrl: '',
  dailyPostLimit: 3,
  minPostIntervalMin: 30,
  dailyInteractLimit: 20,
  allowAutoSchedulePost: false,
  autoPostHour: 20,
  linkStudioSelfie: true,
});

const ALLOWED_IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;
const MAX_QZONE_IMAGE_BYTES = 8 * 1024 * 1024;
const PRODUCT_BRAIN_DIRS = ['antigravity-cli', 'antigravity', 'antigravity-ide'];

function cleanShortText(val, max = 200) {
  return String(val ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, ' ')
    .trim()
    .slice(0, max);
}

export function normalizeQzoneConfig(raw = {}, prev = DEFAULT_QZONE_CONFIG) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const base = prev && typeof prev === 'object' ? prev : DEFAULT_QZONE_CONFIG;
  const clampInt = (v, def, min, max) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : def;
  };
  const rawMode = String(src.cookieMode ?? base.cookieMode ?? 'onebot').trim().toLowerCase();
  const cookieMode = ['onebot', 'manual', 'webhook'].includes(rawMode) ? rawMode : 'onebot';

  let manualCookie = base.manualCookie || '';
  if (typeof src.manualCookie === 'string') {
    const trimmed = src.manualCookie.trim();
    if (trimmed !== '******') {
      manualCookie = trimmed.replace(/[\r\n]+/g, ' ').slice(0, 4096);
    }
  }

  let webhookUrl = String(src.webhookUrl ?? base.webhookUrl ?? '').trim().slice(0, 500);
  if (webhookUrl) {
    try {
      const u = new URL(webhookUrl);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') webhookUrl = '';
    } catch {
      webhookUrl = '';
    }
  }

  return {
    enabled: src.enabled !== undefined ? src.enabled === true : (base.enabled === true),
    cookieMode,
    manualCookie,
    webhookUrl,
    dailyPostLimit: clampInt(src.dailyPostLimit ?? base.dailyPostLimit, DEFAULT_QZONE_CONFIG.dailyPostLimit, 1, 20),
    minPostIntervalMin: clampInt(src.minPostIntervalMin ?? base.minPostIntervalMin, DEFAULT_QZONE_CONFIG.minPostIntervalMin, 0, 1440),
    dailyInteractLimit: clampInt(src.dailyInteractLimit ?? base.dailyInteractLimit, DEFAULT_QZONE_CONFIG.dailyInteractLimit, 1, 100),
    allowAutoSchedulePost: src.allowAutoSchedulePost !== undefined
      ? src.allowAutoSchedulePost === true
      : (base.allowAutoSchedulePost === true),
    autoPostHour: clampInt(src.autoPostHour ?? base.autoPostHour, DEFAULT_QZONE_CONFIG.autoPostHour, 0, 23),
    linkStudioSelfie: src.linkStudioSelfie !== undefined
      ? src.linkStudioSelfie !== false
      : (base.linkStudioSelfie !== false),
  };
}

export function maskQzoneConfig(cfg = DEFAULT_QZONE_CONFIG) {
  const norm = normalizeQzoneConfig(cfg);
  return {
    ...norm,
    hasManualCookie: Boolean(norm.manualCookie),
    manualCookie: norm.manualCookie ? '******' : '',
  };
}

export function computeQzoneGtk(skeyOrPskey = '') {
  const str = String(skeyOrPskey || '').trim();
  if (!str) return 0;
  let hash = 5381;
  for (let i = 0; i < str.length; i += 1) {
    hash += (hash << 5) + str.charCodeAt(i);
  }
  return hash & 0x7fffffff;
}

export function parseQzoneCookieString(cookieStr = '', fallbackUin = '') {
  const raw = String(cookieStr || '').trim();
  const map = new Map();
  if (raw) {
    for (const part of raw.split(';')) {
      const eq = part.indexOf('=');
      if (eq <= 0) continue;
      const k = part.slice(0, eq).trim();
      const v = part.slice(eq + 1).trim();
      if (k && v) map.set(k, v);
    }
  }
  const pSkey = map.get('p_skey') || '';
  const skey = map.get('skey') || '';
  const rawUin = map.get('p_uin') || map.get('uin') || String(fallbackUin || '').trim();
  const uin = String(rawUin || '').replace(/^[oO]0*/, '').replace(/\D/g, '');
  const signToken = pSkey || skey;
  const gtk = signToken ? computeQzoneGtk(signToken) : 0;

  if (!uin || !/^[1-9]\d{4,12}$/.test(uin) || !signToken || !gtk) {
    return {
      ok: false,
      uin: uin || '',
      gtk: 0,
      hasPskey: Boolean(pSkey),
      hasSkey: Boolean(skey),
      cookieHeader: '',
      tokens: [pSkey, skey].filter(Boolean),
    };
  }

  if (!map.has('uin')) map.set('uin', `o${uin}`);
  if (pSkey && !map.has('p_uin')) map.set('p_uin', `o${uin}`);
  const cookieHeader = [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ');

  return {
    ok: true,
    uin,
    gtk,
    hasPskey: Boolean(pSkey),
    hasSkey: Boolean(skey),
    cookieHeader,
    tokens: [pSkey, skey].filter((t) => t && t.length >= 8),
  };
}

export function parseQzoneJsonp(rawBody = '') {
  const trimmed = String(rawBody ?? '').trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try { return JSON.parse(trimmed); } catch {}
  }
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try { return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1)); } catch {}
  }
  return null;
}

function isWithinDir(baseDir, targetPath) {
  if (!baseDir || !targetPath) return false;
  const rel = path.relative(baseDir, targetPath);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function isAllowedQzoneImagePath(rawPath, { rootDir = '', codeRoot = '' } = {}) {
  if (typeof rawPath !== 'string') return false;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0')) return false;
  const resolved = path.resolve(trimmed);
  if (!ALLOWED_IMAGE_EXT_RE.test(resolved)) return false;

  const allowedRoots = [];
  const pushRoot = (p) => {
    if (!p) return;
    const abs = path.resolve(p);
    allowedRoots.push(abs);
    try { if (fs.existsSync(abs)) allowedRoots.push(fs.realpathSync(abs)); } catch {}
  };

  if (rootDir) {
    pushRoot(path.join(rootDir, 'state', 'ref-images'));
    pushRoot(path.join(rootDir, 'state', 'media-cache'));
    pushRoot(path.join(rootDir, 'assets'));
    pushRoot(path.join(rootDir, 'cat-workspace'));
  }
  if (codeRoot) {
    pushRoot(path.join(codeRoot, 'assets'));
    pushRoot(path.join(codeRoot, 'cat-workspace'));
  }
  const home = os.homedir();
  for (const prod of PRODUCT_BRAIN_DIRS) {
    pushRoot(path.join(home, '.gemini', prod, 'brain'));
  }

  const uniqueRoots = [...new Set(allowedRoots)];
  const checkCandidate = (cand) => (
    ALLOWED_IMAGE_EXT_RE.test(cand) && uniqueRoots.some((base) => isWithinDir(base, cand))
  );

  if (!checkCandidate(resolved)) return false;
  try {
    const st = fs.statSync(resolved);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_QZONE_IMAGE_BYTES) return false;
    const real = fs.realpathSync(resolved);
    return checkCandidate(real);
  } catch {
    return false;
  }
}

export function filterPublicSafeMemoriesForQzone(facts = [], { hasKnownTokenFragment = null } = {}) {
  if (!Array.isArray(facts) || facts.length === 0) return [];
  const safe = [];
  for (const item of facts) {
    if (!item || typeof item !== 'object') continue;
    if (item.no_inject || item.noInject) continue;
    const vis = String(item.visibility || '').trim().toLowerCase();
    if (vis === 'owner' || vis === 'private' || vis === 'dm') continue;
    const scope = String(item.scope || '').trim().toLowerCase();
    if (scope.includes('private:') || scope.startsWith('dm') || scope.startsWith('bili-dm:') || scope.includes('owner')) {
      continue;
    }
    const source = String(item.source || '').trim().toLowerCase();
    if (source.includes('dm') || source.includes('private') || source.includes('owner')) continue;

    const content = cleanShortText(item.content || item.summary || '', 160);
    if (!content) continue;
    const guard = evaluateReplyGuard(content, { shouldAudit: true, hasKnownTokenFragment });
    if (!guard.allowed || SENSITIVE_RE.test(content)) continue;
    safe.push({ category: cleanShortText(item.category || '日常', 16), content });
  }
  return safe;
}

export function createQzoneClient({
  rootDir = '',
  codeRoot = '',
  stateDir = '',
  getConfig = () => DEFAULT_QZONE_CONFIG,
  getBot = () => null,
  getSelfUserId = () => '',
  fetchImpl = fetch,
  hasKnownTokenFragment = null,
  rememberProtectedCredential = null,
  atomicWriteJson = null,
  log = () => {},
} = {}) {
  const effectiveStateDir = stateDir || (rootDir ? path.join(rootDir, 'state') : os.tmpdir());
  const storePath = path.join(effectiveStateDir, 'qzone-state.json');

  let cachedCreds = null;
  let cachedCredsAt = 0;

  function createEmptyLedger(dateStr = getBeijingDateParts().dateStr) {
    return {
      dateStr,
      posts: 0,
      lastPostAt: 0,
      interactions: 0,
      selfPublishedTids: [],
      autoPostedDates: [],
      pausedReason: '',
      records: [],
    };
  }

  let state = { ledger: createEmptyLedger() };

  function normalizeLedger(raw) {
    const def = createEmptyLedger();
    if (!raw || typeof raw !== 'object') return def;
    return {
      dateStr: String(raw.dateStr || def.dateStr),
      posts: Math.max(0, Math.round(Number(raw.posts) || 0)),
      lastPostAt: Math.max(0, Number(raw.lastPostAt) || 0),
      interactions: Math.max(0, Math.round(Number(raw.interactions) || 0)),
      selfPublishedTids: Array.isArray(raw.selfPublishedTids)
        ? raw.selfPublishedTids.map((x) => String(x || '').trim()).filter(Boolean).slice(-200)
        : [],
      autoPostedDates: Array.isArray(raw.autoPostedDates)
        ? raw.autoPostedDates.map((x) => String(x || '').trim()).filter(Boolean).slice(-30)
        : [],
      pausedReason: cleanShortText(raw.pausedReason, 200),
      records: Array.isArray(raw.records) ? raw.records.slice(0, 50) : [],
    };
  }

  function loadState() {
    try {
      if (fs.existsSync(storePath)) {
        const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          state = { ledger: normalizeLedger(parsed.ledger ?? parsed) };
        }
      }
    } catch {}
  }

  function saveState() {
    try {
      fs.mkdirSync(path.dirname(storePath), { recursive: true });
      if (typeof atomicWriteJson === 'function') {
        atomicWriteJson(storePath, state);
      } else {
        const tmp = `${storePath}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
        fs.renameSync(tmp, storePath);
      }
    } catch {}
  }

  loadState();

  function ensureLedgerToday(nowMs = Date.now()) {
    const { dateStr } = getBeijingDateParts(nowMs);
    if (!state.ledger || typeof state.ledger !== 'object') {
      state.ledger = createEmptyLedger(dateStr);
    }
    if (state.ledger.dateStr !== dateStr) {
      state.ledger = {
        ...createEmptyLedger(dateStr),
        lastPostAt: state.ledger.lastPostAt || 0,
        selfPublishedTids: Array.isArray(state.ledger.selfPublishedTids) ? state.ledger.selfPublishedTids.slice(-200) : [],
        autoPostedDates: Array.isArray(state.ledger.autoPostedDates) ? state.ledger.autoPostedDates.slice(-30) : [],
        pausedReason: cleanShortText(state.ledger.pausedReason, 200),
        records: Array.isArray(state.ledger.records) ? state.ledger.records.slice(0, 50) : [],
      };
      saveState();
    }
    return state.ledger;
  }

  function pushLedgerRecord(entry, nowMs = Date.now()) {
    const ledger = ensureLedgerToday(nowMs);
    ledger.records.unshift({ ts: nowMs, ...entry });
    if (ledger.records.length > 50) ledger.records = ledger.records.slice(0, 50);
  }

  function getLedgerSummary(nowMs = Date.now()) {
    const l = ensureLedgerToday(nowMs);
    return {
      dateStr: l.dateStr,
      posts: l.posts,
      lastPostAt: l.lastPostAt,
      interactions: l.interactions,
      selfPublishedCount: l.selfPublishedTids.length,
      autoPostedToday: l.autoPostedDates.includes(l.dateStr),
      pausedReason: l.pausedReason,
      records: l.records.slice(0, 15),
    };
  }

  function clearLedgerPause(nowMs = Date.now()) {
    const l = ensureLedgerToday(nowMs);
    l.pausedReason = '';
    saveState();
    return { ok: true, ledger: getLedgerSummary(nowMs) };
  }

  function invalidateCookieCache() {
    cachedCreds = null;
    cachedCredsAt = 0;
  }

  function protectTokens(tokens = []) {
    if (typeof rememberProtectedCredential !== 'function') return;
    for (const tok of tokens) {
      if (typeof tok === 'string' && tok.length >= 10) {
        try { rememberProtectedCredential(tok); } catch {}
      }
    }
  }

  async function resolveCredentials({ forceRefresh = false } = {}) {
    const cfg = normalizeQzoneConfig(getConfig());
    if (cfg.manualCookie) {
      const parsedManual = parseQzoneCookieString(cfg.manualCookie, getSelfUserId());
      protectTokens(parsedManual.tokens);
    }
    if (cfg.cookieMode === 'webhook') {
      if (!cfg.webhookUrl) {
        return { ok: false, mode: 'webhook', error: '已选择 Webhook 网关模式，但尚未填写 webhookUrl' };
      }
      return { ok: true, mode: 'webhook', webhookUrl: cfg.webhookUrl, uin: String(getSelfUserId() || '').replace(/\D/g, '') };
    }

    const now = Date.now();
    if (!forceRefresh && cachedCreds && cachedCreds.ok && cachedCreds.mode === cfg.cookieMode && now - cachedCredsAt < 10 * 60_000) {
      return cachedCreds;
    }

    const fallbackUin = String(getSelfUserId() || '').replace(/\D/g, '');
    if (cfg.cookieMode === 'manual') {
      const parsed = parseQzoneCookieString(cfg.manualCookie, fallbackUin);
      if (!parsed.ok) {
        return { ok: false, mode: 'manual', error: '手动填写的 QQ 空间 Cookie 缺少有效的 uin 或 p_skey/skey' };
      }
      protectTokens(parsed.tokens);
      cachedCreds = { ...parsed, mode: 'manual', source: 'manual_config' };
      cachedCredsAt = now;
      return cachedCreds;
    }

    const bot = typeof getBot === 'function' ? getBot() : null;
    let onebotErr = '';
    if (bot && typeof bot.call === 'function') {
      for (const domain of ['qzone.qq.com', 'user.qzone.qq.com']) {
        try {
          const res = await bot.call('get_cookies', { domain }, { timeoutMs: 8000 });
          const rawCookies = String(res?.cookies || res?.data?.cookies || '').trim();
          if (rawCookies) {
            const parsed = parseQzoneCookieString(rawCookies, fallbackUin);
            if (parsed.ok) {
              protectTokens(parsed.tokens);
              cachedCreds = { ...parsed, mode: 'onebot', source: `onebot:${domain}` };
              cachedCredsAt = now;
              return cachedCreds;
            }
          }
        } catch (err) {
          onebotErr = String(err?.message ?? err).slice(0, 140);
        }
      }
    } else {
      onebotErr = 'OneBot 尚未连接';
    }

    if (cfg.manualCookie) {
      const parsedFallback = parseQzoneCookieString(cfg.manualCookie, fallbackUin);
      if (parsedFallback.ok) {
        protectTokens(parsedFallback.tokens);
        cachedCreds = { ...parsedFallback, mode: 'onebot', source: 'manual_fallback' };
        cachedCredsAt = now;
        return cachedCreds;
      }
    }

    return {
      ok: false,
      mode: 'onebot',
      error: `无法从 OneBot 获取 qzone.qq.com Cookie（${onebotErr || '返回缺少 p_skey'}）；可在控制台切换为手动 Cookie 或检查 NapCat/LLOneBot 登录状态`,
    };
  }

  function buildQzoneHeaders(creds) {
    return {
      Cookie: creds.cookieHeader,
      Referer: `https://user.qzone.qq.com/${creds.uin}/main`,
      Origin: 'https://user.qzone.qq.com',
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    };
  }

  async function uploadSingleImageToQzone(filePath, creds) {
    if (!isAllowedQzoneImagePath(filePath, { rootDir, codeRoot })) {
      throw new Error('安全拦截：配图路径不在允许的生图工作室/媒体缓存白名单目录内');
    }
    const buf = fs.readFileSync(path.resolve(filePath));
    const base64 = buf.toString('base64');
    const form = new URLSearchParams({
      filename: 'filename',
      uin: creds.uin,
      skey: '',
      zzpaneluin: creds.uin,
      zzpanelkey: '',
      p_uin: creds.uin,
      p_skey: '',
      qzonetoken: '',
      uploadtype: '1',
      albumtype: '7',
      exttype: '0',
      refer: 'shuoshuo',
      output_type: 'jsonhtml',
      charset: 'utf-8',
      output_charset: 'utf-8',
      upload_hd: '1',
      hd_width: '2048',
      hd_height: '10000',
      hd_quality: '96',
      backUrls: 'http://upbak.photo.qzone.qq.com/cgi-bin/upload/cgi_upload_image,http://119.147.64.75/cgi-bin/upload/cgi_upload_image',
      url: `https://up.qzone.qq.com/cgi-bin/upload/cgi_upload_image?g_tk=${creds.gtk}`,
      base64: '1',
      picfile: base64,
    });

    const resp = await fetchImpl(`https://up.qzone.qq.com/cgi-bin/upload/cgi_upload_image?g_tk=${creds.gtk}`, {
      method: 'POST',
      headers: {
        ...buildQzoneHeaders(creds),
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
      },
      body: form.toString(),
      signal: AbortSignal.timeout(25_000),
    });
    const text = await resp.text();
    const parsed = parseQzoneJsonp(text);
    const data = parsed?.data;
    if (!resp.ok || !data || (!data.url && !data.lloc)) {
      const msg = cleanShortText(parsed?.error?.msg || parsed?.msg || `HTTP ${resp.status}`, 120);
      throw new Error(`上传空间配图失败：${msg}`);
    }
    const rawUrl = String(data.url || '');
    const boMatch = /[?&]bo=([^&]+)/.exec(rawUrl);
    const bo = boMatch ? boMatch[1] : '';
    const richval = `,${data.albumid || ''},${data.lloc || ''},${data.sloc || data.lloc || ''},${data.type || 1},${data.height || 0},${data.width || 0},,${data.height || 0},${data.width || 0}`;
    return { richval, bo, url: rawUrl };
  }

  function validateOutboundQzoneText(rawText, maxLen = 800) {
    const cleaned = String(rawText ?? '')
      .replace(/\r\n/g, '\n')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, '')
      .trim()
      .slice(0, maxLen);
    if (!cleaned) return { ok: false, text: '', error: '内容不能为空' };
    const guard = evaluateReplyGuard(cleaned, { shouldAudit: true, hasKnownTokenFragment });
    if (!guard.allowed || SENSITIVE_RE.test(cleaned)) {
      return {
        ok: false,
        text: '',
        reason: 'sensitive_content',
        error: `内容命中出站防泄露守卫（${guard.reason || 'sensitive_pattern'}），已拦截发布`,
      };
    }
    return { ok: true, text: cleaned };
  }

  async function callWebhookGateway(webhookUrl, payload) {
    const resp = await fetchImpl(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(25_000),
    });
    const json = await resp.json().catch(() => null);
    if (!resp.ok || json?.ok === false) {
      return { ok: false, error: cleanShortText(json?.error || json?.message || `Webhook HTTP ${resp.status}`, 160) };
    }
    return { ok: true, ...(json && typeof json === 'object' ? json : {}) };
  }

  async function listFeeds({ targetUin = '', count = 10 } = {}, nowMs = Date.now()) {
    const cfg = normalizeQzoneConfig(getConfig());
    if (!cfg.enabled) {
      return { ok: false, statusCode: 403, reason: 'disabled', error: '物理关闭拦截：QQ 空间功能总开关当前处于关闭状态' };
    }
    const creds = await resolveCredentials();
    if (!creds.ok) return { ok: false, statusCode: 400, reason: 'auth_unavailable', error: creds.error };
    const safeCount = Math.min(20, Math.max(1, Math.round(Number(count) || 10)));
    const hostUin = String(targetUin || creds.uin || '').replace(/\D/g, '') || creds.uin;
    if (!hostUin || !/^[1-9]\d{4,12}$/.test(hostUin)) {
      return { ok: false, statusCode: 400, reason: 'invalid_uin', error: '无效的目标 QQ 号' };
    }

    if (creds.mode === 'webhook') {
      const wh = await callWebhookGateway(creds.webhookUrl, { action: 'list_feeds', targetUin: hostUin, count: safeCount });
      if (!wh.ok) return { ok: false, statusCode: 502, reason: 'webhook_failed', error: wh.error };
      return { ok: true, targetUin: hostUin, feeds: Array.isArray(wh.feeds) ? wh.feeds.slice(0, safeCount) : [], ledger: getLedgerSummary(nowMs) };
    }

    const qs = new URLSearchParams({
      uin: hostUin,
      ftype: '0',
      sort: '0',
      pos: '0',
      num: String(safeCount),
      replynum: '5',
      g_tk: String(creds.gtk),
      callback: '_preloadCallback',
      code_version: '1',
      format: 'json',
      need_private_comment: '1',
    });
    const url = `https://user.qzone.qq.com/proxy/domain/taotao.qq.com/cgi-bin/emotion_cgi_msglist_v6?${qs.toString()}`;
    const resp = await fetchImpl(url, { method: 'GET', headers: buildQzoneHeaders(creds), signal: AbortSignal.timeout(15_000) });
    const parsed = parseQzoneJsonp(await resp.text());
    const code = Number(parsed?.code ?? parsed?.subcode ?? 0);
    if (!resp.ok || (code !== 0 && !Array.isArray(parsed?.msglist))) {
      if (code === -3000) invalidateCookieCache();
      return {
        ok: false,
        statusCode: 400,
        reason: code === -3000 ? 'cookie_expired' : 'qzone_api_error',
        error: cleanShortText(parsed?.message || `读取空间动态失败 (code=${code})`, 160),
      };
    }

    const rawList = Array.isArray(parsed?.msglist) ? parsed.msglist : [];
    const feeds = rawList.slice(0, safeCount).map((item) => ({
      tid: String(item?.tid || ''),
      uin: String(item?.uin || hostUin),
      nickname: cleanShortText(item?.name || '', 40),
      content: cleanShortText(item?.content || '', 360),
      createdTime: Number(item?.created_time) || 0,
      createTimeText: cleanShortText(item?.createTime || '', 32),
      imageCount: Array.isArray(item?.pic) ? item.pic.length : 0,
      commentCount: Math.max(0, Number(item?.cmtnum) || 0),
      comments: (Array.isArray(item?.commentlist) ? item.commentlist : []).slice(0, 5).map((c) => ({
        uin: String(c?.uin || ''),
        nickname: cleanShortText(c?.name || '', 32),
        content: cleanShortText(c?.content || '', 160),
      })),
    }));

    return { ok: true, targetUin: hostUin, count: feeds.length, feeds, ledger: getLedgerSummary(nowMs) };
  }

  async function publishEmotion({
    content = '',
    imagePaths = [],
    isAutonomous = false,
    markAutoDate = false,
  } = {}, nowMs = Date.now()) {
    const cfg = normalizeQzoneConfig(getConfig());
    const ledger = ensureLedgerToday(nowMs);
    if (!cfg.enabled) {
      return { ok: false, statusCode: 403, reason: 'disabled', error: '物理关闭拦截：QQ 空间功能总开关当前处于关闭状态' };
    }
    if (ledger.pausedReason) {
      return { ok: false, statusCode: 409, paused: true, reason: 'circuit_breaker', error: `QQ 空间外发已熔断暂停：${ledger.pausedReason}` };
    }
    if (ledger.posts >= cfg.dailyPostLimit) {
      return {
        ok: false,
        statusCode: 429,
        reason: 'daily_limit',
        error: `今日发布空间说说已达配额上限 (${ledger.posts}/${cfg.dailyPostLimit})`,
        ledger: getLedgerSummary(nowMs),
      };
    }
    if (cfg.minPostIntervalMin > 0 && ledger.lastPostAt > 0) {
      const elapsedMin = (nowMs - ledger.lastPostAt) / 60_000;
      if (elapsedMin < cfg.minPostIntervalMin) {
        const waitMin = Math.max(1, Math.ceil(cfg.minPostIntervalMin - elapsedMin));
        return {
          ok: false,
          statusCode: 429,
          reason: 'cooldown',
          error: `说说发布间隔冷却中，请等待约 ${waitMin} 分钟后再发`,
          ledger: getLedgerSummary(nowMs),
        };
      }
    }

    const textCheck = validateOutboundQzoneText(content, 800);
    if (!textCheck.ok) {
      return { ok: false, statusCode: 400, reason: textCheck.reason || 'invalid_content', error: textCheck.error };
    }

    const cleanImages = (Array.isArray(imagePaths) ? imagePaths : [])
      .map((p) => String(p || '').trim())
      .filter(Boolean)
      .slice(0, 9);
    for (const imgPath of cleanImages) {
      if (!isAllowedQzoneImagePath(imgPath, { rootDir, codeRoot })) {
        return {
          ok: false,
          statusCode: 403,
          reason: 'forbidden_image_path',
          error: '安全边界拒绝：空间配图仅允许使用 AGY 生图工作室、会话媒体缓存或内置素材目录中的图片',
        };
      }
    }

    const creds = await resolveCredentials();
    if (!creds.ok) return { ok: false, statusCode: 400, reason: 'auth_unavailable', error: creds.error };

    let tid = '';
    if (creds.mode === 'webhook') {
      const wh = await callWebhookGateway(creds.webhookUrl, { action: 'publish', content: textCheck.text, imagePaths: cleanImages });
      if (!wh.ok) return { ok: false, statusCode: 502, reason: 'webhook_failed', error: wh.error };
      tid = String(wh.tid || `wh_${nowMs}`);
    } else {
      const uploaded = [];
      for (const imgPath of cleanImages) uploaded.push(await uploadSingleImageToQzone(imgPath, creds));

      const form = new URLSearchParams({
        syn_tweet_verson: '1',
        paramstr: '1',
        pic_template: uploaded.length > 1 ? `tpl-${uploaded.length}-1` : '',
        richtype: uploaded.length > 0 ? '1' : '',
        richval: uploaded.length > 0 ? uploaded.map((u) => u.richval).join('\t') : '',
        special_url: '',
        subrichtype: uploaded.length > 0 ? '1' : '',
        con: textCheck.text,
        feedversion: '1',
        ver: '1',
        ugc_right: '1',
        to_sign: '0',
        hostuin: creds.uin,
        code_version: '1',
        format: 'json',
        qzreferrer: `https://user.qzone.qq.com/${creds.uin}`,
      });
      if (uploaded.length > 0) {
        const bos = uploaded.map((u) => u.bo).filter(Boolean);
        if (bos.length > 0) {
          const joinedBo = bos.join(',');
          form.set('pic_bo', `${joinedBo}\t${joinedBo}`);
        }
      }

      const pubUrl = `https://user.qzone.qq.com/proxy/domain/taotao.qzone.qq.com/cgi-bin/emotion_cgi_publish_v6?&g_tk=${creds.gtk}`;
      const resp = await fetchImpl(pubUrl, {
        method: 'POST',
        headers: { ...buildQzoneHeaders(creds), 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body: form.toString(),
        signal: AbortSignal.timeout(20_000),
      });
      const parsed = parseQzoneJsonp(await resp.text());
      const code = Number(parsed?.code ?? parsed?.subcode ?? -1);
      tid = String(parsed?.tid || parsed?.t1_tid || '').trim();
      if (!resp.ok || (code !== 0 && !tid)) {
        if (code === -3000) invalidateCookieCache();
        if (code === -10001 || /验证|频繁|安全/.test(String(parsed?.message || ''))) {
          ledger.pausedReason = cleanShortText(parsed?.message || '空间接口触发风控或验证码，已自动熔断暂停', 200);
          saveState();
        }
        return {
          ok: false,
          statusCode: ledger.pausedReason ? 409 : 400,
          paused: Boolean(ledger.pausedReason),
          reason: code === -3000 ? 'cookie_expired' : 'publish_failed',
          error: cleanShortText(parsed?.message || `发布说说失败 (code=${code})`, 160),
          ledger: getLedgerSummary(nowMs),
        };
      }
    }

    ledger.posts += 1;
    ledger.lastPostAt = nowMs;
    if (tid) {
      ledger.selfPublishedTids.push(tid);
      if (ledger.selfPublishedTids.length > 200) ledger.selfPublishedTids = ledger.selfPublishedTids.slice(-200);
    }
    if (markAutoDate && !ledger.autoPostedDates.includes(ledger.dateStr)) {
      ledger.autoPostedDates.push(ledger.dateStr);
      if (ledger.autoPostedDates.length > 30) ledger.autoPostedDates = ledger.autoPostedDates.slice(-30);
    }
    pushLedgerRecord({
      type: isAutonomous ? 'auto_publish' : 'publish',
      tid,
      imageCount: cleanImages.length,
      preview: textCheck.text.slice(0, 60),
    }, nowMs);
    saveState();
    log(`[qzone] 已发布说说 tid=${tid || 'ok'} (images=${cleanImages.length}, auto=${Boolean(isAutonomous)})`);

    return { ok: true, tid, uin: creds.uin, imageCount: cleanImages.length, content: textCheck.text, ledger: getLedgerSummary(nowMs) };
  }

  const QZONE_PROXY_BASE = 'https://user.qzone.qq.com/proxy/domain';

  async function postQzoneForm(cgiPath, creds, formObj) {
    const targetUrl = `${QZONE_PROXY_BASE}/${cgiPath}?g_tk=${creds.gtk}`;
    const resp = await fetchImpl(targetUrl, {
      method: 'POST',
      headers: { ...buildQzoneHeaders(creds), 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: new URLSearchParams(formObj).toString(),
      signal: AbortSignal.timeout(15_000),
    });
    const parsed = parseQzoneJsonp(await resp.text());
    const code = Number(parsed?.code ?? 0);
    if (code === -3000) invalidateCookieCache();
    return { ok: Boolean(resp.ok && code === 0), code, parsed };
  }

  async function likeFeed({ tid = '', targetUin = '' } = {}, nowMs = Date.now()) {
    const cfg = normalizeQzoneConfig(getConfig());
    const ledger = ensureLedgerToday(nowMs);
    if (!cfg.enabled) return { ok: false, statusCode: 403, reason: 'disabled', error: '物理关闭拦截：QQ 空间总开关已关闭' };
    if (ledger.pausedReason) return { ok: false, statusCode: 409, paused: true, reason: 'circuit_breaker', error: `空间外发已熔断：${ledger.pausedReason}` };
    const cleanTid = String(tid || '').trim();
    if (!/^[A-Za-z0-9_-]{4,80}$/.test(cleanTid)) return { ok: false, statusCode: 400, reason: 'invalid_tid', error: '请提供合法的说说 tid' };
    if (ledger.interactions >= cfg.dailyInteractLimit) return { ok: false, statusCode: 429, reason: 'daily_limit', error: `今日空间互动已达上限 (${ledger.interactions}/${cfg.dailyInteractLimit})` };
    const creds = await resolveCredentials();
    if (!creds.ok) return { ok: false, statusCode: 400, reason: 'auth_unavailable', error: creds.error };
    const hostUin = String(targetUin || creds.uin || '').replace(/\D/g, '') || creds.uin;
    if (creds.mode === 'webhook') {
      const wh = await callWebhookGateway(creds.webhookUrl, { action: 'like', tid: cleanTid, targetUin: hostUin });
      if (!wh.ok) return { ok: false, statusCode: 502, reason: 'webhook_failed', error: wh.error };
    } else {
      const moodRef = `https://user.qzone.qq.com/${hostUin}/mood/${cleanTid}`;
      const r = await postQzoneForm('w.qzone.qq.com/cgi-bin/likes/internal_dolike_app', creds, {
        qzreferrer: `https://user.qzone.qq.com/${creds.uin}`, opuin: creds.uin, unikey: moodRef, curkey: moodRef,
        from: '1', appid: '311', typeid: '0', abstime: String(Math.floor(nowMs / 1000)), fid: cleanTid, active: '0', fupdate: '1',
      });
      if (!r.ok) return { ok: false, statusCode: 400, reason: 'like_failed', error: cleanShortText(r.parsed?.message || `空间点赞失败 (code=${r.code})`, 140) };
    }
    ledger.interactions += 1;
    pushLedgerRecord({ type: 'like', tid: cleanTid, targetUin: hostUin }, nowMs);
    saveState();
    return { ok: true, tid: cleanTid, targetUin: hostUin, ledger: getLedgerSummary(nowMs) };
  }

  async function commentFeed({ tid = '', targetUin = '', content = '' } = {}, nowMs = Date.now()) {
    const cfg = normalizeQzoneConfig(getConfig());
    const ledger = ensureLedgerToday(nowMs);
    if (!cfg.enabled) return { ok: false, statusCode: 403, reason: 'disabled', error: '物理关闭拦截：QQ 空间总开关已关闭' };
    if (ledger.pausedReason) return { ok: false, statusCode: 409, paused: true, reason: 'circuit_breaker', error: `空间外发已熔断：${ledger.pausedReason}` };
    const cleanTid = String(tid || '').trim();
    if (!/^[A-Za-z0-9_-]{4,80}$/.test(cleanTid)) return { ok: false, statusCode: 400, reason: 'invalid_tid', error: '请提供合法的说说 tid' };
    const textCheck = validateOutboundQzoneText(content, 240);
    if (!textCheck.ok) return { ok: false, statusCode: 400, reason: textCheck.reason || 'invalid_content', error: textCheck.error };
    if (ledger.interactions >= cfg.dailyInteractLimit) return { ok: false, statusCode: 429, reason: 'daily_limit', error: `今日空间互动已达上限 (${ledger.interactions}/${cfg.dailyInteractLimit})` };
    const creds = await resolveCredentials();
    if (!creds.ok) return { ok: false, statusCode: 400, reason: 'auth_unavailable', error: creds.error };
    const hostUin = String(targetUin || creds.uin || '').replace(/\D/g, '') || creds.uin;
    if (creds.mode === 'webhook') {
      const wh = await callWebhookGateway(creds.webhookUrl, { action: 'comment', tid: cleanTid, targetUin: hostUin, content: textCheck.text });
      if (!wh.ok) return { ok: false, statusCode: 502, reason: 'webhook_failed', error: wh.error };
    } else {
      const r = await postQzoneForm('taotao.qzone.qq.com/cgi-bin/emotion_cgi_re_feeds', creds, {
        topicId: `${hostUin}_${cleanTid}__1`, feedsType: '100', inCharset: 'utf-8', outCharset: 'utf-8',
        plat: 'qzone', source: 'ic', hostUin, isSignIn: '', platformid: '52', uin: creds.uin,
        format: 'json', ref: 'feeds', content: textCheck.text, richval: '', richtype: '', private: '0', paramstr: '1',
        qzreferrer: `https://user.qzone.qq.com/${creds.uin}`,
      });
      if (!r.ok) return { ok: false, statusCode: 400, reason: 'comment_failed', error: cleanShortText(r.parsed?.message || `空间评论失败 (code=${r.code})`, 140) };
    }
    ledger.interactions += 1;
    pushLedgerRecord({ type: 'comment', tid: cleanTid, targetUin: hostUin, preview: textCheck.text.slice(0, 50) }, nowMs);
    saveState();
    return { ok: true, tid: cleanTid, targetUin: hostUin, content: textCheck.text, ledger: getLedgerSummary(nowMs) };
  }

  async function removeFeed({ tid = '', actorRole = 'owner' } = {}, nowMs = Date.now()) {
    const cfg = normalizeQzoneConfig(getConfig());
    const ledger = ensureLedgerToday(nowMs);
    if (!cfg.enabled) return { ok: false, statusCode: 403, reason: 'disabled', error: '物理关闭拦截：QQ 空间总开关已关闭' };
    const cleanTid = String(tid || '').trim();
    if (!/^[A-Za-z0-9_-]{4,80}$/.test(cleanTid)) return { ok: false, statusCode: 400, reason: 'invalid_tid', error: '请提供合法的说说 tid' };
    if (actorRole !== 'owner' && !ledger.selfPublishedTids.includes(cleanTid)) {
      return { ok: false, statusCode: 403, reason: 'not_self_published', error: '安全限制：非主人调用仅允许撤回近期由哈基米发布的说说' };
    }
    const creds = await resolveCredentials();
    if (!creds.ok) return { ok: false, statusCode: 400, reason: 'auth_unavailable', error: creds.error };
    if (creds.mode === 'webhook') {
      const wh = await callWebhookGateway(creds.webhookUrl, { action: 'delete', tid: cleanTid });
      if (!wh.ok) return { ok: false, statusCode: 502, reason: 'webhook_failed', error: wh.error };
    } else {
      const qzRef = buildQzoneHeaders(creds).Referer.replace(/\/main$/, '');
      const cgi = ['taotao.qzone.qq.com', 'cgi-bin', 'emotion_cgi_delete_v6'].join('/');
      const r = await postQzoneForm(cgi, creds, {
        hostuin: creds.uin, tid: cleanTid, t1_source: '1', code_version: '1', format: 'json', qzreferrer: qzRef,
      });
      if (!r.ok) return { ok: false, statusCode: 400, reason: 'delete_failed', error: cleanShortText(r.parsed?.message || `撤回说说失败 (code=${r.code})`, 140) };
    }
    ledger.selfPublishedTids = ledger.selfPublishedTids.filter((x) => x !== cleanTid);
    pushLedgerRecord({ type: 'delete', tid: cleanTid }, nowMs);
    saveState();
    return { ok: true, tid: cleanTid, ledger: getLedgerSummary(nowMs) };
  }

  async function getStatusSnapshot({ verifyCookie = false } = {}, nowMs = Date.now()) {
    const cfg = normalizeQzoneConfig(getConfig());
    const creds = verifyCookie
      ? await resolveCredentials({ forceRefresh: false })
      : (cachedCreds && cachedCreds.ok ? cachedCreds : null);
    return {
      config: maskQzoneConfig(cfg),
      mcpToolActive: Boolean(cfg.enabled),
      credential: creds
        ? { ready: Boolean(creds.ok), uin: creds.uin || '', mode: creds.mode || cfg.cookieMode, source: creds.source || '', hasPskey: Boolean(creds.hasPskey) }
        : { ready: Boolean(cfg.cookieMode === 'webhook' && cfg.webhookUrl), uin: String(getSelfUserId() || '').replace(/\D/g, ''), mode: cfg.cookieMode, source: 'unchecked', hasPskey: false },
      ledger: getLedgerSummary(nowMs),
    };
  }

  async function executeAction(payload = {}, nowMs = Date.now()) {
    const act = String(payload?.action || 'status').trim().toLowerCase();
    if (act === 'status') {
      const snap = await getStatusSnapshot({ verifyCookie: true }, nowMs);
      return { ok: true, ...snap };
    }
    if (act === 'list_feeds' || act === 'feeds') return listFeeds(payload, nowMs);
    if (act === 'publish' || act === 'post') return publishEmotion(payload, nowMs);
    if (act === 'like') return likeFeed(payload, nowMs);
    if (act === 'comment') return commentFeed(payload, nowMs);
    if (act === 'delete' || act === 'remove') return removeFeed(payload, nowMs);
    return { ok: false, statusCode: 400, reason: 'unknown_action', error: `不支持的 qq_qzone action: ${act}` };
  }

  return {
    resolveCredentials,
    invalidateCookieCache,
    getLedgerSummary,
    clearLedgerPause,
    getStatusSnapshot,
    listFeeds,
    publishEmotion,
    likeFeed,
    commentFeed,
    deleteFeed: removeFeed,
    executeAction,
  };
}
