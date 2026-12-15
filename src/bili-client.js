/**
 * AGY哈基米控制台 —— 原生 Bilibili 连接与交互客户端 (src/bili-client.js)
 *
 * 核心设计原则：
 * 1. 零外部新增依赖，纯 Node.js 原生 crypto / fs / zlib 实现二维码扫码登录、Cookie 导入、WBI 签名与风控熔断保护；
 * 2. 凭据严格隔离保存在 DATA_DIR/state/bili-credentials.json（0o600 权限），任何状态接口绝不回显 SESSDATA / bili_jct 明文；
 * 3. 内置 300ms 串行请求节流与 HTTP 412 / -412 指数退避熔断，保护用户账号安全；
 * 4. 私信发送强制校验白名单 UID（主人 UID + allowMids），公开评论默认关闭且受每日配额硬限制。
 */

import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renderQrDataUrl } from './bili-qr.js';
import { resolveDataDir } from './runtime-paths.js';

export class BiliAuthError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BiliAuthError';
  }
}

const PASSPORT_ORIGIN = 'https://passport.bilibili.com';
const API_ORIGIN = 'https://api.bilibili.com';
const VC_ORIGIN = 'https://api.vc.bilibili.com';
const QR_TTL_MS = 180_000;
const QR_POLL_INTERVAL_MS = 2_000;
const NAV_TTL_MS = 10 * 60 * 1000;
const META_CACHE_TTL_MS = 30 * 60 * 1000;
const THROTTLE_GAP_MS = 300;
const BAN_CODES = new Set([-412, -352, -799, -509, -10403]);

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const WBI_MIXIN_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

const BV_RE = /\b(BV[0-9A-Za-z]{10})\b/;
const AV_RE = /\bav(\d{1,15})\b/i;
const SAFE_MID_RE = /^[1-9]\d{0,19}$/;

export const DEFAULT_BILI_CONFIG = Object.freeze({
  enabled: false,
  ownerMid: '',
  ownerName: '主人',
  allowMids: [],
  listenDm: true,
  listenMentions: false,
  pollIntervalSec: 25,
  allowSendDm: true,
  allowPublicComment: false,
  dailyCommentLimit: 10,
  roamEnabled: false,
  roamWindow: '20:00-23:30',
  roamDailyMax: 5,
  roamKeywords: ['哈基米', '猫咪', '鬼畜'],
  roamBlacklist: ['带货', '擦边', '标题党', '纯搬运'],
  roamShareTarget: '',
  roamShareTargets: [],
  roamShareCover: true,
  roamCommentEnabled: false,
});

function parseTagList(raw, fallback = []) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map((x) => String(x ?? '').trim()).filter(Boolean))].slice(0, 20);
  }
  if (typeof raw === 'string') {
    const arr = raw.split(/[,，;；\r\n]+/).map((x) => x.trim()).filter(Boolean);
    return [...new Set(arr)].slice(0, 20);
  }
  return [...fallback];
}

/**
 * 解析并规范化「逛 B 站分享目标」列表（支持多目标、中文冒号与简写别名），并返回无效项清单。
 */
export function parseRoamShareTargets(raw = '') {
  const tokens = Array.isArray(raw)
    ? raw.map((x) => String(x ?? '').trim()).filter(Boolean)
    : String(raw ?? '').split(/[,，;；\r\n]+/).map((x) => x.trim()).filter(Boolean);

  const targets = [];
  const invalid = [];
  const seen = new Set();

  for (const rawTok of tokens) {
    const cleaned = rawTok.replace(/\s*[：:]\s*/g, ':').trim();
    let normalized = '';
    let m;
    if ((m = /^(qq|wechat):(?:group|g|群):(\d{1,20})$/i.exec(cleaned))) {
      normalized = `${m[1].toLowerCase()}:group:${m[2]}`;
    } else if ((m = /^(qq|wechat):(?:private|p|私聊|好友):(\d{1,20})$/i.exec(cleaned))) {
      normalized = `${m[1].toLowerCase()}:private:${m[2]}`;
    } else if ((m = /^(?:微信群):(\d{1,20})$/i.exec(cleaned))) {
      normalized = `wechat:group:${m[1]}`;
    } else if ((m = /^(?:微信私聊|微信好友):(\d{1,20})$/i.exec(cleaned))) {
      normalized = `wechat:private:${m[1]}`;
    } else if ((m = /^(?:group|g|群|qq群):(\d{1,20})$/i.exec(cleaned))) {
      normalized = `group:${m[1]}`;
    } else if ((m = /^(?:private|p|qq|私聊|好友):(\d{1,20})$/i.exec(cleaned))) {
      normalized = `private:${m[1]}`;
    } else if (/^(?:bili-dm|bili|dm|b站私信|私信)$/i.exec(cleaned)) {
      normalized = 'bili-dm';
    } else if ((m = /^(?:bili-dm|bili|dm|b站私信):(\d{1,20})$/i.exec(cleaned))) {
      normalized = `bili-dm:${m[1]}`;
    } else if (/^\d{5,20}$/.test(cleaned)) {
      invalid.push({ raw: rawTok, reason: '纯数字缺少前缀，请写成 qq:group:群号 或 qq:private:QQ号' });
      continue;
    } else {
      invalid.push({ raw: rawTok, reason: '格式无效，支持 qq:group:群号、qq:private:QQ号、wechat:group:群ID 或 bili-dm' });
      continue;
    }

    if (!seen.has(normalized)) {
      seen.add(normalized);
      targets.push(normalized);
      if (targets.length >= 10) break;
    }
  }

  return { targets, invalid };
}

export function isTimeInWindow(windowStr, dateObj = new Date()) {
  const m = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/.exec(String(windowStr || '').trim());
  if (!m) return false;
  const sh = Number(m[1]);
  const sm = Number(m[2]);
  const eh = Number(m[3]);
  const em = Number(m[4]);
  if (sh > 23 || sm > 59 || eh > 24 || (eh === 24 && em > 0) || em > 59) return false;
  const startMin = sh * 60 + sm;
  const endMin = eh * 60 + em;
  const curMin = dateObj.getHours() * 60 + dateObj.getMinutes();
  if (startMin <= endMin) {
    return curMin >= startMin && curMin <= endMin;
  }
  // 支持跨零点窗口（如 23:00-01:30）
  return curMin >= startMin || curMin <= endMin;
}

export function normalizeBiliConfig(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const ownerMid = String(src.ownerMid ?? '').trim();
  const cleanAllow = Array.isArray(src.allowMids)
    ? [...new Set(src.allowMids.map((x) => String(x ?? '').trim()).filter((x) => SAFE_MID_RE.test(x)))]
    : String(src.allowMids ?? '')
        .split(/[\s,，;；]+/)
        .map((x) => x.trim())
        .filter((x) => SAFE_MID_RE.test(x));
  const pollSecRaw = Number(src.pollIntervalSec);
  const pollIntervalSec = Number.isFinite(pollSecRaw)
    ? Math.min(600, Math.max(10, Math.round(pollSecRaw)))
    : DEFAULT_BILI_CONFIG.pollIntervalSec;
  const dailyRaw = (src.dailyCommentLimit === '' || src.dailyCommentLimit === null || src.dailyCommentLimit === undefined)
    ? NaN
    : Number(src.dailyCommentLimit);
  const dailyCommentLimit = Number.isFinite(dailyRaw)
    ? Math.min(500, Math.max(0, Math.round(dailyRaw)))
    : DEFAULT_BILI_CONFIG.dailyCommentLimit;
  const roamMaxRaw = (src.roamDailyMax === '' || src.roamDailyMax === null || src.roamDailyMax === undefined)
    ? NaN
    : Number(src.roamDailyMax);
  // 0 表示不设每日逛片次数上限，1..999 为指定上限
  const roamDailyMax = Number.isFinite(roamMaxRaw)
    ? Math.min(999, Math.max(0, Math.round(roamMaxRaw)))
    : DEFAULT_BILI_CONFIG.roamDailyMax;
  const roamWinRaw = String(src.roamWindow ?? DEFAULT_BILI_CONFIG.roamWindow).trim();
  const roamWindow = /^\d{1,2}:\d{2}\s*-\s*\d{1,2}:\d{2}$/.test(roamWinRaw)
    ? roamWinRaw.replace(/\s+/g, '')
    : DEFAULT_BILI_CONFIG.roamWindow;

  const rawShareSource = src.roamShareTargets !== undefined
    ? src.roamShareTargets
    : (src.roamShareTarget ?? '');
  const parsedShare = parseRoamShareTargets(rawShareSource);

  return {
    enabled: Boolean(src.enabled),
    ownerMid: SAFE_MID_RE.test(ownerMid) ? ownerMid : '',
    ownerName: String(src.ownerName ?? '主人').trim().slice(0, 32) || '主人',
    allowMids: cleanAllow,
    listenDm: src.listenDm !== undefined ? Boolean(src.listenDm) : true,
    listenMentions: Boolean(src.listenMentions),
    pollIntervalSec,
    allowSendDm: src.allowSendDm !== undefined ? Boolean(src.allowSendDm) : true,
    allowPublicComment: Boolean(src.allowPublicComment),
    dailyCommentLimit,
    roamEnabled: Boolean(src.roamEnabled),
    roamWindow,
    roamDailyMax,
    roamKeywords: src.roamKeywords !== undefined
      ? parseTagList(src.roamKeywords, DEFAULT_BILI_CONFIG.roamKeywords)
      : [...DEFAULT_BILI_CONFIG.roamKeywords],
    roamBlacklist: src.roamBlacklist !== undefined
      ? parseTagList(src.roamBlacklist, DEFAULT_BILI_CONFIG.roamBlacklist)
      : [...DEFAULT_BILI_CONFIG.roamBlacklist],
    roamShareTargets: parsedShare.targets,
    roamShareTarget: parsedShare.targets.join(', ').slice(0, 256),
    roamShareCover: src.roamShareCover !== undefined ? Boolean(src.roamShareCover) : true,
    roamCommentEnabled: Boolean(src.roamCommentEnabled),
  };
}

/**
 * 解析手动粘贴的 Cookie（支持整串 Cookie 字符串或分字段传入），防 CRLF/分号注入
 */
export function parseBiliCookieInput(input = {}) {
  const rawObj = typeof input === 'string' ? { rawCookie: input } : (input || {});
  const fullCookie = String(rawObj.rawCookie || rawObj.cookie || '').trim();

  const pickField = (explicitVal, cookieKey) => {
    const base = String(explicitVal || fullCookie || '').trim();
    if (!base) return '';
    const match = base.match(new RegExp(`(?:^|;)\\s*${cookieKey}\\s*=\\s*([^;]+)`, 'i'));
    const extracted = match
      ? match[1]
      : (explicitVal ? base.replace(new RegExp(`^${cookieKey}\\s*=`, 'i'), '') : '');
    return extracted.replace(/^["'\s]+|["';\s]+$/g, '').trim();
  };

  const sessdata = pickField(rawObj.sessdata ?? rawObj.SESSDATA, 'SESSDATA');
  const bili_jct = pickField(rawObj.bili_jct ?? rawObj.csrf, 'bili_jct');
  const buvid3 = pickField(rawObj.buvid3, 'buvid3');
  const dedeUserId = pickField(rawObj.dedeUserId ?? rawObj.DedeUserID, 'DedeUserID');

  const fields = [sessdata, bili_jct, buvid3, dedeUserId];
  if (
    sessdata.length < 16
    || sessdata.length > 8192
    || !/^[0-9a-fA-F]{32}$/.test(bili_jct)
    || fields.some((v) => /[\r\n;\x00-\x1f\x7f]/.test(v) || v.length > 8192)
  ) {
    throw new BiliAuthError('Cookie 凭据不完整或格式无效：请确保同时包含有效的 SESSDATA 与 32 位十六进制 bili_jct。');
  }

  return {
    sessdata,
    bili_jct,
    buvid3,
    ...(SAFE_MID_RE.test(dedeUserId) ? { dedeUserId } : {}),
  };
}

function wbiKeyPart(urlStr) {
  const clean = String(urlStr || '').split('?')[0];
  const file = clean.slice(clean.lastIndexOf('/') + 1);
  const dot = file.indexOf('.');
  return dot >= 0 ? file.slice(0, dot) : file;
}

/**
 * 标准 Bilibili WBI 参数签名
 */
export function signWbi(params = {}, wbiImg = {}, nowMs = Date.now()) {
  const raw = wbiKeyPart(wbiImg.img_url) + wbiKeyPart(wbiImg.sub_url);
  if (raw.length < 64) {
    throw new Error('WBI 签名密钥无效或未就绪');
  }
  const mixinKey = WBI_MIXIN_TAB.map((idx) => raw[idx]).join('').slice(0, 32);
  const nextParams = { ...params, wts: Math.floor(nowMs / 1000) };
  delete nextParams.w_rid;

  const query = Object.keys(nextParams)
    .filter((k) => nextParams[k] !== undefined && nextParams[k] !== null)
    .sort()
    .map((k) => {
      const cleanedVal = String(nextParams[k]).replace(/[!'()*]/g, '');
      return `${encodeURIComponent(k)}=${encodeURIComponent(cleanedVal)}`;
    })
    .join('&');

  const wRid = crypto.createHash('md5').update(query + mixinKey).digest('hex');
  return `${query}&w_rid=${wRid}`;
}

/**
 * 从 BV 号、av 号或 bilibili URL 提取视频标识及可选分 P 页码 (?p=N)
 */
export function parseVideoIdentifier(input) {
  const text = String(input || '').trim();
  if (!text) return null;
  let page = 0;
  const pageMatch = text.match(/[?&]p=(\d{1,4})\b/i);
  if (pageMatch) {
    const pNum = Number(pageMatch[1]);
    if (Number.isInteger(pNum) && pNum >= 1) page = pNum;
  }
  const bvMatch = text.match(BV_RE);
  if (bvMatch) return { bvid: bvMatch[1], aid: '', ...(page ? { page } : {}) };
  const avMatch = text.match(AV_RE);
  if (avMatch) return { bvid: '', aid: avMatch[1], ...(page ? { page } : {}) };
  if (/^\d{1,15}$/.test(text)) return { bvid: '', aid: text };
  return null;
}

function atomicWriteSecretJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (fs.existsSync(filePath) && fs.lstatSync(filePath).isSymbolicLink()) {
    throw new Error('拒绝写入符号链接路径');
  }
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch {}
    fs.renameSync(tmp, filePath);
  } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
  }
}

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

/**
 * 词法级 64 位大整数无损 JSON 解析器：
 * 扫描并跳过 JSON 字符串字面量（含转义符），仅将双引号外部超过 15 位的纯整数包裹为字符串再执行 JSON.parse，
 * 彻底防止 Bilibili 接口中 19 位 msg_key / msg_seqno / rpid / subject_id 因 IEEE-754 双精度截断丢失末三位变成 000。
 */
export function parseExactJson(rawText) {
  const src = String(rawText ?? '');
  let out = '';
  let i = 0;
  const len = src.length;
  let inString = false;

  while (i < len) {
    const ch = src[i];
    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < len) {
        out += src[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if ((ch === '-' && i + 1 < len && src[i + 1] >= '0' && src[i + 1] <= '9') || (ch >= '0' && ch <= '9')) {
      let end = i + (ch === '-' ? 1 : 0);
      while (end < len && src[end] >= '0' && src[end] <= '9') end += 1;
      const isFloat = end < len && (src[end] === '.' || src[end] === 'e' || src[end] === 'E');
      if (isFloat) {
        while (end < len && /[0-9.eE+-]/.test(src[end])) end += 1;
        out += src.slice(i, end);
        i = end;
        continue;
      }
      const token = src.slice(i, end);
      const digits = ch === '-' ? token.slice(1) : token;
      if (digits.length > 16 || (digits.length === 16 && BigInt(digits) > 9007199254740991n)) {
        out += `"${token}"`;
      } else {
        out += token;
      }
      i = end;
      continue;
    }

    out += ch;
    i += 1;
  }

  return JSON.parse(out);
}

async function readResponseExactJson(res) {
  const text = await res.text();
  return parseExactJson(text);
}

function formatSec(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

function normalizeDmRow(row) {
  const ts = Number(row?.timestamp ?? 0);
  const sender = String(row?.sender_uid ?? '');
  const type = Number(row?.msg_type ?? 1);
  const seq = String(row?.msg_seqno ?? '');
  const key = String(row?.msg_key ?? (seq || crypto.createHash('sha1').update(`${ts}:${sender}:${row?.content ?? ''}`).digest('hex')));
  const rawContent = String(row?.content ?? '');

  let withdrawnKey = '';
  if (type === 5) {
    try {
      const parsed = parseExactJson(rawContent);
      withdrawnKey = String(parsed?.msg_key ?? parsed?.msg_key_str ?? parsed ?? '');
    } catch {
      withdrawnKey = rawContent;
    }
  }

  let text = rawContent;
  let imageUrl = '';
  let share = null;

  if (type === 7) {
    try {
      const parsed = parseExactJson(rawContent);
      const title = String(parsed?.title || parsed?.headline || '').trim().slice(0, 200);
      const author = String(parsed?.author || '').trim().slice(0, 80);
      const bvid = BV_RE.exec(String(parsed?.bvid || parsed?.url || parsed?.uri || ''))?.[1] || '';
      share = { title, author, bvid };
      text = `[视频分享] ${title || '未知标题'}${author ? `（UP：${author}）` : ''}${bvid ? ` ${bvid}` : ''}`;
    } catch {
      text = '[视频分享卡片]';
    }
  } else {
    try {
      const parsed = parseExactJson(rawContent);
      if (type === 2 && parsed?.url) {
        imageUrl = String(parsed.url);
        text = '[图片]';
      } else if (parsed && typeof parsed === 'object') {
        text = String(parsed.content ?? parsed.text ?? rawContent);
      }
    } catch {}
  }

  return {
    key,
    seq: /^\d+$/.test(seq) ? seq : '',
    ts,
    timeText: ts > 0 ? new Date(ts * 1000).toLocaleString('zh-CN', { hour12: false }) : '',
    sender,
    type,
    text: String(text || '').trim(),
    imageUrl,
    share,
    withdrawnKey,
  };
}

const IMAGE_MIME_MAP = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

const IMAGE_SHORT_TYPE = {
  '.png': 'png',
  '.jpg': 'jpeg',
  '.jpeg': 'jpeg',
  '.gif': 'gif',
  '.webp': 'webp',
};

const SAFE_BILI_MEDIA_HOST_RE = /(?:^|\.)(?:hdslb\.com|bilivideo\.com|bilivideo\.cn|akamaized\.net|biliimg\.com)$/i;

let cachedFfmpegBin = undefined;

export function detectFfmpegBinary(explicitPath = '') {
  const custom = String(explicitPath || process.env.FFMPEG_PATH || '').trim();
  if (custom && fs.existsSync(custom)) return custom;
  if (cachedFfmpegBin !== undefined) return cachedFfmpegBin;

  const binNames = process.platform === 'win32' ? ['ffmpeg.exe', 'ffmpeg'] : ['ffmpeg'];
  const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    for (const name of binNames) {
      const full = path.join(dir, name);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          cachedFfmpegBin = full;
          return full;
        }
      } catch {}
    }
  }
  cachedFfmpegBin = '';
  return '';
}

function runFfmpegArgs(ffmpegBin, args, timeoutMs = 25_000) {
  return new Promise((resolve, reject) => {
    execFile(
      ffmpegBin,
      args,
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (err, _stdout, stderr) => {
        if (err) {
          reject(new Error(String(stderr || err.message || 'ffmpeg execution failed').slice(0, 300)));
          return;
        }
        resolve();
      },
    );
  });
}

export function createBiliClient({
  dataDir = '',
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  throttleGapMs = THROTTLE_GAP_MS,
  ffmpegPath = '',
} = {}) {
  const getStateDir = () => path.join(dataDir ? path.resolve(dataDir) : resolveDataDir(), 'state');
  const credFile = () => path.join(getStateDir(), 'bili-credentials.json');
  const buvidFile = () => path.join(getStateDir(), 'bili-buvid.json');
  const devIdFile = () => path.join(getStateDir(), 'bili-dev-id');
  const cursorFile = () => path.join(getStateDir(), 'bili-cursors.json');
  const quotaFile = () => path.join(getStateDir(), 'bili-quota.json');
  const picCacheFile = () => path.join(getStateDir(), 'bili-pic-uploads.json');
  const roamFile = () => path.join(getStateDir(), 'bili-roam.json');

  let qrSession = null;
  let nextQrStartAt = 0;
  let navCache = { at: 0, mid: '', data: null };
  const metaCache = new Map();
  let banState = { until: 0, streak: 0, why: '' };
  let lastReqAt = 0;
  let reqChain = Promise.resolve();
  let writeTail = Promise.resolve();

  function throttle() {
    if (throttleGapMs <= 0) return Promise.resolve();
    const step = reqChain.then(async () => {
      const elapsed = now() - lastReqAt;
      if (elapsed < throttleGapMs) {
        await new Promise((r) => setTimeout(r, throttleGapMs - elapsed));
      }
      lastReqAt = now();
    });
    reqChain = step.catch(() => {});
    return step;
  }

  function loadStoredCred() {
    const raw = readJsonSafe(credFile(), null);
    if (!raw || typeof raw !== 'object') return null;
    try {
      const parsed = parseBiliCookieInput(raw);
      return {
        ...parsed,
        mid: SAFE_MID_RE.test(String(raw.mid ?? '')) ? String(raw.mid) : (parsed.dedeUserId || ''),
        uname: String(raw.uname ?? '').slice(0, 120),
        face: String(raw.face ?? '').slice(0, 500),
        level: Number(raw.level) || 0,
        savedAt: String(raw.savedAt ?? ''),
      };
    } catch {
      return null;
    }
  }

  function getStableDevId() {
    const fp = devIdFile();
    try {
      const v = fs.readFileSync(fp, 'utf8').trim();
      if (/^WEB-[0-9A-F-]{20,}$/i.test(v)) return v;
    } catch {}
    const generated = `WEB-${crypto.randomUUID().toUpperCase()}`;
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, `${generated}\n`, { encoding: 'utf8', mode: 0o600 });
    return generated;
  }

  async function ensureBuvidBundle(existingB3 = '') {
    const trimmed = String(existingB3 || '').trim();
    const cached = readJsonSafe(buvidFile(), null);
    if (trimmed) {
      return {
        buvid3: trimmed,
        buvid4: (cached && typeof cached.buvid4 === 'string') ? cached.buvid4 : '',
        bNut: (cached && cached.bNut) ? String(cached.bNut) : String(Math.floor(now() / 1000)),
      };
    }
    if (cached && typeof cached.buvid3 === 'string' && cached.buvid3) {
      return {
        buvid3: cached.buvid3,
        buvid4: typeof cached.buvid4 === 'string' ? cached.buvid4 : '',
        bNut: cached.bNut ? String(cached.bNut) : String(Math.floor(now() / 1000)),
      };
    }
    try {
      await throttle();
      const res = await fetchImpl(`${API_ORIGIN}/x/frontend/finger/spi`, {
        headers: { 'user-agent': DEFAULT_UA, referer: 'https://www.bilibili.com/' },
        signal: AbortSignal.timeout(12_000),
      });
      if (!res.ok) return { buvid3: '', buvid4: '', bNut: '' };
      const j = await readResponseExactJson(res);
      const b3 = String(j?.data?.b_3 ?? '').trim();
      const b4 = String(j?.data?.b_4 ?? '').trim();
      const bNut = String(Math.floor(now() / 1000));
      if (j?.code === 0 && b3) {
        atomicWriteSecretJson(buvidFile(), { buvid3: b3, buvid4: b4, bNut, at: new Date(now()).toISOString() });
        return { buvid3: b3, buvid4: b4, bNut };
      }
    } catch {}
    return { buvid3: '', buvid4: '', bNut: '' };
  }

  async function ensureBuvid(existing = '') {
    const b = await ensureBuvidBundle(existing);
    return b.buvid3;
  }

  async function buildHeaders(cred, referer = 'https://www.bilibili.com/') {
    const headers = {
      'user-agent': DEFAULT_UA,
      referer,
    };
    const bundle = await ensureBuvidBundle(cred?.buvid3 || '');
    const parts = [];
    if (cred && cred.sessdata) {
      parts.push(`SESSDATA=${cred.sessdata}`, `bili_jct=${cred.bili_jct}`);
    }
    if (bundle.buvid3) parts.push(`buvid3=${bundle.buvid3}`);
    if (bundle.buvid4) parts.push(`buvid4=${bundle.buvid4}`);
    if (bundle.bNut) parts.push(`b_nut=${bundle.bNut}`);
    if (parts.length > 0) {
      headers.cookie = parts.join('; ');
    }
    return headers;
  }

  function recordBan(why) {
    banState.streak += 1;
    const mins = Math.min(30, 5 * (2 ** (banState.streak - 1)));
    banState.until = now() + mins * 60_000;
    banState.why = why;
    return mins;
  }

  function assertNotBanned() {
    if (banState.until > now()) {
      const leftMin = Math.max(1, Math.ceil((banState.until - now()) / 60_000));
      throw new Error(`B站风控退避保护中（${banState.why}），约 ${leftMin} 分钟后自动恢复`);
    }
  }

  function handleBiliWriteOrPollFailure(res, json, actionLabel) {
    if (res && (res.status === 412 || res.status === 429)) {
      const mins = recordBan(`HTTP ${res.status}`);
      throw new Error(`${actionLabel}触发 B 站限流（HTTP ${res.status}），已自动熔断保护 ${mins} 分钟`);
    }
    const code = Number(json?.code);
    if (BAN_CODES.has(code)) {
      const mins = recordBan(`code=${code}`);
      throw new Error(`${actionLabel}受风控限制：${json?.message || `code=${code}`}（已自动退避 ${mins} 分钟）`);
    }
  }

  async function apiGetJson(urlStr, { cred = loadStoredCred(), referer = 'https://www.bilibili.com/', useCache = false, signal } = {}) {
    if (banState.until > now()) {
      const leftMin = Math.max(1, Math.ceil((banState.until - now()) / 60_000));
      return { code: -412, message: `B站风控退避保护中（${banState.why}），约 ${leftMin} 分钟后自动恢复` };
    }
    if (useCache) {
      const hit = metaCache.get(urlStr);
      if (hit && now() - hit.at < META_CACHE_TTL_MS) {
        return hit.data;
      }
    }
    await throttle();
    const headers = await buildHeaders(cred, referer);
    const res = await fetchImpl(urlStr, {
      headers,
      signal: signal || AbortSignal.timeout(20_000),
    });
    if (res.status === 412 || res.status === 429) {
      try { await res.body?.cancel?.(); } catch {}
      const mins = recordBan(`HTTP ${res.status}`);
      return { code: -412, message: `触发 B 站限流（HTTP ${res.status}），已自动熔断保护 ${mins} 分钟` };
    }
    if (!res.ok) {
      try { await res.body?.cancel?.(); } catch {}
      return { code: -1, message: `HTTP ${res.status}` };
    }
    const text = await res.text();
    let json;
    try {
      json = parseExactJson(text);
    } catch {
      return { code: -1, message: 'B站返回非 JSON 响应' };
    }
    if (BAN_CODES.has(Number(json?.code))) {
      const mins = recordBan(`code=${json.code}`);
      return { ...json, message: `${json.message || '风控限制'}（已自动退避 ${mins} 分钟）` };
    }
    if (Number(json?.code) === 0) {
      banState.streak = 0;
      if (useCache) {
        metaCache.set(urlStr, { at: now(), data: json });
        if (metaCache.size > 200) {
          const firstKey = metaCache.keys().next().value;
          if (firstKey) metaCache.delete(firstKey);
        }
      }
    }
    return json;
  }

  async function getNav({ cred = loadStoredCred(), force = false, signal } = {}) {
    const credMidKey = cred ? `${cred.sessdata.slice(0, 12)}` : 'anon';
    if (!force && navCache.data && navCache.mid === credMidKey && now() - navCache.at < NAV_TTL_MS) {
      return navCache.data;
    }
    const j = await apiGetJson(`${API_ORIGIN}/x/web-interface/nav`, { cred, signal });
    if (j?.code === 0 || j?.data?.wbi_img) {
      navCache = { at: now(), mid: credMidKey, data: j };
    }
    return j;
  }

  function clearStateCacheOnAccountChange() {
    navCache = { at: 0, mid: '', data: null };
    metaCache.clear();
    try { if (fs.existsSync(cursorFile())) fs.unlinkSync(cursorFile()); } catch {}
  }

  async function verifyAndPersistCredentials(rawInput, { signal } = {}) {
    const task = writeTail.then(async () => {
      const prevMid = loadStoredCred()?.mid || '';
      const parsed = parseBiliCookieInput(rawInput);
      const nav = await getNav({ cred: parsed, force: true, signal });
      const d = nav?.data;
      if (nav?.code !== 0 || d?.isLogin !== true || !SAFE_MID_RE.test(String(d?.mid ?? ''))) {
        throw new BiliAuthError('B站登录态校验未通过（Cookie 可能已失效或不完整），原有登录态保持不变。');
      }
      const nextMid = String(d.mid);
      if (prevMid && prevMid !== nextMid) {
        clearStateCacheOnAccountChange();
      }
      const buvid3 = await ensureBuvid(parsed.buvid3);
      const account = {
        mid: nextMid,
        uname: String(d.uname ?? '').slice(0, 120),
        face: String(d.face ?? '').replace(/^http:\/\//i, 'https://').slice(0, 500),
        level: Number(d.level_info?.current_level ?? 0) || 0,
        money: Number(d.money ?? 0) || 0,
        vipLabel: String(d.vip_label?.text ?? ''),
      };
      atomicWriteSecretJson(credFile(), {
        sessdata: parsed.sessdata,
        bili_jct: parsed.bili_jct,
        buvid3,
        mid: account.mid,
        uname: account.uname,
        face: account.face,
        level: account.level,
        savedAt: new Date(now()).toISOString(),
      });
      navCache = { at: now(), mid: parsed.sessdata.slice(0, 12), data: nav };
      return account;
    });
    writeTail = task.catch(() => {});
    return task;
  }

  // ── 扫码登录流程 ───────────────────────────────────────────────────────────
  function formatQrState(s) {
    return {
      id: s.id,
      status: s.status,
      expiresAt: s.expiresAt,
      ...(s.status === 'waiting' || s.status === 'scanned' ? { image: s.image } : {}),
      ...(s.account ? { account: s.account } : {}),
      ...(s.error ? { error: s.error } : {}),
    };
  }

  async function qrStart() {
    if (now() < nextQrStartAt) {
      throw new BiliAuthError('二维码生成过于频繁，请稍等 2 秒再试。');
    }
    nextQrStartAt = now() + QR_POLL_INTERVAL_MS;
    qrCancel();

    const session = {
      id: crypto.randomUUID(),
      status: 'waiting',
      controller: new AbortController(),
      expiresAt: now() + QR_TTL_MS,
      nextPollAt: now() + QR_POLL_INTERVAL_MS,
      key: '',
      image: '',
      account: null,
      error: '',
      inFlight: null,
    };
    qrSession = session;

    try {
      await throttle();
      const res = await fetchImpl(`${PASSPORT_ORIGIN}/x/passport-login/web/qrcode/generate`, {
        redirect: 'error',
        headers: { 'user-agent': DEFAULT_UA, referer: `${PASSPORT_ORIGIN}/login` },
        signal: AbortSignal.any([AbortSignal.timeout(15_000), session.controller.signal]),
      });
      if (!res.ok) throw new BiliAuthError(`请求二维码失败（HTTP ${res.status}）`);
      const body = await res.json();
      if (body?.code !== 0 || !body?.data?.url || !body?.data?.qrcode_key) {
        throw new BiliAuthError(body?.message || '二维码接口返回无效数据');
      }
      const qrUrl = new URL(String(body.data.url));
      if (![PASSPORT_ORIGIN, 'https://account.bilibili.com'].includes(qrUrl.origin) || qrUrl.username || qrUrl.password) {
        throw new BiliAuthError('二维码链接安全校验未通过');
      }
      const qrKey = String(body.data.qrcode_key);
      if (!/^[A-Za-z0-9_-]{8,256}$/.test(qrKey)) {
        throw new BiliAuthError('二维码密钥格式异常');
      }
      session.key = qrKey;
      session.image = renderQrDataUrl(qrUrl.href, { width: 232, margin: 2 });
      return formatQrState(session);
    } catch (err) {
      session.status = session.controller.signal.aborted ? 'cancelled' : 'error';
      session.error = err instanceof BiliAuthError ? err.message : `二维码生成失败：${err?.message || err}`;
      throw err instanceof BiliAuthError ? err : new BiliAuthError(session.error);
    }
  }

  async function qrPoll(id) {
    const s = qrSession;
    if (!s || (id && s.id !== id)) {
      throw new BiliAuthError('当前扫码会话已失效，请重新点击生成二维码。');
    }
    if (['success', 'expired', 'cancelled', 'error'].includes(s.status)) {
      return formatQrState(s);
    }
    if (now() >= s.expiresAt) {
      s.status = 'expired';
      s.controller.abort();
      s.key = '';
      s.image = '';
      return formatQrState(s);
    }
    if (s.inFlight) return s.inFlight;
    if (now() < s.nextPollAt) return formatQrState(s);

    s.nextPollAt = now() + QR_POLL_INTERVAL_MS;
    s.inFlight = (async () => {
      try {
        const pollUrl = new URL('/x/passport-login/web/qrcode/poll', PASSPORT_ORIGIN);
        pollUrl.searchParams.set('qrcode_key', s.key);
        const res = await fetchImpl(pollUrl.href, {
          redirect: 'error',
          headers: { 'user-agent': DEFAULT_UA, referer: `${PASSPORT_ORIGIN}/login` },
          signal: AbortSignal.any([AbortSignal.timeout(15_000), s.controller.signal]),
        });
        if (!res.ok) throw new BiliAuthError(`扫码轮询失败（HTTP ${res.status}）`);
        const body = await res.json();
        if (body?.code !== 0) throw new BiliAuthError(body?.message || '扫码状态异常');

        const statusCode = Number(body?.data?.code);
        if (statusCode === 86101) {
          s.status = 'waiting';
        } else if (statusCode === 86090) {
          s.status = 'scanned';
        } else if (statusCode === 86038) {
          s.status = 'expired';
          s.key = '';
          s.image = '';
        } else if (statusCode === 0) {
          const cookieMap = {};
          const hasGetSetCookie = typeof res.headers?.getSetCookie === 'function';
          const setCookies = hasGetSetCookie
            ? res.headers.getSetCookie()
            : (res.headers?.get?.('set-cookie') ? [res.headers.get('set-cookie')] : []);
          for (const item of setCookies) {
            const segments = hasGetSetCookie ? [String(item)] : String(item).split(/,(?=\s*(?:SESSDATA|bili_jct|buvid3|DedeUserID)=)/);
            for (const seg of segments) {
              const pair = seg.split(';', 1)[0];
              const eq = pair.indexOf('=');
              if (eq <= 0) continue;
              const k = pair.slice(0, eq).trim();
              const v = pair.slice(eq + 1).trim();
              if (['SESSDATA', 'bili_jct', 'buvid3', 'DedeUserID'].includes(k)) {
                cookieMap[k] = v;
              }
            }
          }
          // 兼容部分环境下 body.data.url 查询串中也携带 SESSDATA / bili_jct
          if ((!cookieMap.SESSDATA || !cookieMap.bili_jct) && typeof body?.data?.url === 'string') {
            try {
              const u = new URL(body.data.url);
              if (!cookieMap.SESSDATA && u.searchParams.get('SESSDATA')) cookieMap.SESSDATA = u.searchParams.get('SESSDATA');
              if (!cookieMap.bili_jct && u.searchParams.get('bili_jct')) cookieMap.bili_jct = u.searchParams.get('bili_jct');
              if (!cookieMap.DedeUserID && u.searchParams.get('DedeUserID')) cookieMap.DedeUserID = u.searchParams.get('DedeUserID');
            } catch {}
          }
          s.account = await verifyAndPersistCredentials(
            {
              sessdata: cookieMap.SESSDATA,
              bili_jct: cookieMap.bili_jct,
              buvid3: cookieMap.buvid3,
              dedeUserId: cookieMap.DedeUserID,
            },
            { signal: s.controller.signal },
          );
          s.status = 'success';
          s.key = '';
          s.image = '';
        } else {
          throw new BiliAuthError(`未知扫码状态码：${statusCode}`);
        }
      } catch (err) {
        if (!['success', 'expired', 'cancelled'].includes(s.status)) {
          s.status = s.controller.signal.aborted ? 'cancelled' : 'error';
          s.error = err instanceof BiliAuthError ? err.message : `扫码验证失败：${err?.message || err}`;
          s.key = '';
          s.image = '';
        }
      } finally {
        s.inFlight = null;
      }
      return formatQrState(s);
    })();

    return s.inFlight;
  }

  function qrCancel(id = '') {
    const s = qrSession;
    if (!s || (id && s.id !== id)) return { status: 'cancelled' };
    if (!['success', 'expired', 'cancelled', 'error'].includes(s.status)) {
      s.status = 'cancelled';
    }
    try { s.controller.abort(); } catch {}
    s.key = '';
    s.image = '';
    return formatQrState(s);
  }

  async function loginWithCookie(input) {
    qrCancel();
    return verifyAndPersistCredentials(input);
  }

  function logout() {
    qrCancel();
    clearStateCacheOnAccountChange();
    try {
      if (fs.existsSync(credFile())) fs.unlinkSync(credFile());
    } catch {}
    return { ok: true };
  }

  // ── 状态与互关体检 ─────────────────────────────────────────────────────────
  function getTodayQuota(dailyLimit = 10) {
    const today = new Date(now()).toLocaleDateString('sv-SE');
    const q = readJsonSafe(quotaFile(), { date: today, comments: 0 });
    const used = q?.date === today ? (Number(q.comments) || 0) : 0;
    return {
      date: today,
      commentsUsed: used,
      commentsLimit: dailyLimit,
    };
  }

  function incrementCommentQuota() {
    const today = new Date(now()).toLocaleDateString('sv-SE');
    const q = readJsonSafe(quotaFile(), { date: today, comments: 0 });
    const used = q?.date === today ? (Number(q.comments) || 0) : 0;
    atomicWriteSecretJson(quotaFile(), { date: today, comments: used + 1, updatedAt: new Date(now()).toISOString() });
  }

  function getCommentQuotaStatus(dailyLimit = 10) {
    const quota = getTodayQuota(dailyLimit);
    const limit = Math.max(0, Number(quota.commentsLimit) || 0);
    const used = Math.max(0, Number(quota.commentsUsed) || 0);
    return {
      date: quota.date,
      used,
      limit,
      remaining: Math.max(0, limit - used),
    };
  }

  function hasCommentedVideo(bvid) {
    const clean = String(bvid || '').trim();
    if (!clean) return false;
    const store = readJsonSafe(roamFile(), { commentedBvids: [] });
    return Array.isArray(store?.commentedBvids) && store.commentedBvids.includes(clean);
  }

  function markCommentedVideo(bvid) {
    const clean = String(bvid || '').trim();
    if (!clean) return;
    const todayStr = new Date(now()).toLocaleDateString('sv-SE');
    const store = readJsonSafe(roamFile(), { date: todayStr, count: 0, seenBvids: [], commentedBvids: [] }) || {};
    const prevList = Array.isArray(store.commentedBvids) ? store.commentedBvids : [];
    const nextCommented = [...prevList.filter((id) => id && id !== clean), clean].slice(-500);
    atomicWriteSecretJson(roamFile(), {
      date: store.date || todayStr,
      count: Number(store.count) || 0,
      ...(store.lastRoamAt ? { lastRoamAt: store.lastRoamAt } : {}),
      ...(store.lastBvid ? { lastBvid: store.lastBvid } : {}),
      seenBvids: Array.isArray(store.seenBvids) ? store.seenBvids : [],
      commentedBvids: nextCommented,
    });
  }

  async function checkRelation(targetMid) {
    const mid = String(targetMid || '').trim();
    if (!SAFE_MID_RE.test(mid)) return null;
    const cred = loadStoredCred();
    if (!cred) return null;
    const j = await apiGetJson(`${API_ORIGIN}/x/relation?fid=${mid}`, { cred });
    if (j?.code !== 0) {
      return { ok: false, mid, error: j?.message || `code=${j?.code}` };
    }
    const attr = Number(j.data?.attribute ?? 0);
    return {
      ok: true,
      mid,
      attribute: attr,
      mutual: attr === 6,
      following: attr === 2 || attr === 6,
      label: attr === 6 ? '已互关（可自由收发私信）' : attr === 2 ? '已单向关注对方（建议对方回关以免私信受限）' : '尚未关注',
    };
  }

  async function getStatus({ verifyOnline = false, ownerMid = '', dailyCommentLimit = 10 } = {}) {
    const cred = loadStoredCred();
    const banLeftMin = banState.until > now() ? Math.ceil((banState.until - now()) / 60_000) : 0;
    const quota = getTodayQuota(dailyCommentLimit);
    const resolvedFfmpeg = detectFfmpegBinary(ffmpegPath);
    const todayStr = new Date(now()).toLocaleDateString('sv-SE');
    const roamStore = readJsonSafe(roamFile(), { date: todayStr, count: 0, seenBvids: [] }) || {};
    const roamUsedToday = roamStore.date === todayStr ? (Number(roamStore.count) || 0) : 0;
    const capabilities = {
      ffmpegAvailable: Boolean(resolvedFfmpeg),
      roamUsedToday,
      seenVideosCount: Array.isArray(roamStore.seenBvids) ? roamStore.seenBvids.length : 0,
    };

    if (!cred) {
      return {
        loggedIn: false,
        credentials: { present: false, hasSess: false, hasJct: false, hasBuvid: false },
        account: null,
        relation: null,
        ban: { active: banLeftMin > 0, minutesLeft: banLeftMin, why: banState.why || '' },
        quota,
        capabilities,
      };
    }

    let account = {
      mid: cred.mid || '',
      uname: cred.uname || '',
      face: cred.face || '',
      level: cred.level || 0,
      savedAt: cred.savedAt || '',
    };
    let onlineValid = true;
    let onlineError = '';

    if (verifyOnline || !account.mid || !account.uname) {
      const nav = await getNav({ cred, force: verifyOnline });
      if (nav?.code === 0 && nav?.data?.isLogin) {
        account = {
          mid: String(nav.data.mid),
          uname: String(nav.data.uname ?? ''),
          face: String(nav.data.face ?? '').replace(/^http:\/\//i, 'https://'),
          level: Number(nav.data.level_info?.current_level ?? account.level ?? 0) || 0,
          money: Number(nav.data.money ?? 0) || 0,
          vipLabel: String(nav.data.vip_label?.text ?? ''),
          savedAt: cred.savedAt || '',
        };
      } else if (nav?.code === -101) {
        onlineValid = false;
        onlineError = 'B站 Cookie 已过期，请重新扫码登录';
      } else if (nav?.code && nav.code !== 0) {
        onlineError = nav.message || `校验异常 (${nav.code})`;
      }
    }

    let relation = null;
    if (verifyOnline && onlineValid && SAFE_MID_RE.test(String(ownerMid || '').trim()) && String(ownerMid).trim() !== account.mid) {
      relation = await checkRelation(ownerMid);
    }

    return {
      loggedIn: onlineValid && Boolean(account.mid),
      onlineValid,
      onlineError,
      credentials: {
        present: true,
        hasSess: Boolean(cred.sessdata),
        hasJct: Boolean(cred.bili_jct),
        hasBuvid: Boolean(cred.buvid3),
      },
      account,
      relation,
      ban: { active: banLeftMin > 0, minutesLeft: banLeftMin, why: banState.why || '' },
      quota,
      capabilities,
    };
  }

  // ── 安全下载受限体积媒体流 & FFmpeg 3×3 九宫格雪碧图提取 ─────────────────
  async function fetchSafeBiliBytes(rawUrl, { referer = 'https://www.bilibili.com/', maxBytes = 20 * 1024 * 1024, rangeBytes = 0 } = {}) {
    const targetUrl = String(rawUrl || '').startsWith('//') ? `https:${rawUrl}` : String(rawUrl || '');
    const u = new URL(targetUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') {
      throw new Error('不支持的媒体协议');
    }
    if (!SAFE_BILI_MEDIA_HOST_RE.test(u.hostname)) {
      throw new Error(`安全拦截：非 B 站官方媒体域名 (${u.hostname})`);
    }
    let currentUrl = u;
    let res = null;
    for (let hop = 0; hop < 4; hop += 1) {
      if (currentUrl.protocol !== 'https:' && currentUrl.protocol !== 'http:') {
        throw new Error('不支持的媒体协议');
      }
      if (!SAFE_BILI_MEDIA_HOST_RE.test(currentUrl.hostname)) {
        throw new Error(`安全拦截：非 B 站官方媒体域名 (${currentUrl.hostname})`);
      }
      currentUrl.protocol = 'https:';
      const headers = {
        'user-agent': DEFAULT_UA,
        referer,
        ...(rangeBytes > 0 ? { range: `bytes=0-${rangeBytes - 1}` } : {}),
      };
      await throttle();
      res = await fetchImpl(currentUrl.href, {
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(25_000),
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers?.get?.('location') || '';
        try { await res.body?.cancel?.(); } catch {}
        if (!loc) throw new Error(`媒体重定向缺少 Location (HTTP ${res.status})`);
        let nextUrl;
        try {
          nextUrl = new URL(loc, currentUrl.href);
        } catch {
          throw new Error('媒体重定向地址无效');
        }
        currentUrl = nextUrl;
        if (hop === 3) throw new Error('媒体重定向次数过多');
        continue;
      }
      break;
    }
    if (!res || (!res.ok && res.status !== 206)) {
      try { await res?.body?.cancel?.(); } catch {}
      throw new Error(`媒体拉取失败 HTTP ${res?.status ?? 'unknown'}`);
    }
    const contentType = String(res.headers?.get?.('content-type') || '');
    if (!res.body || typeof res.body.getReader !== 'function') {
      const ab = await res.arrayBuffer();
      const buf = Buffer.from(ab);
      return { buffer: buf.length > maxBytes ? buf.subarray(0, maxBytes) : buf, contentType };
    }
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        if (total + buf.length >= maxBytes) {
          chunks.push(buf.subarray(0, maxBytes - total));
          total = maxBytes;
          break;
        }
        chunks.push(buf);
        total += buf.length;
      }
    } finally {
      try { await reader.cancel(); } catch {}
    }
    return { buffer: Buffer.concat(chunks), contentType };
  }

  async function buildVideoVisual({ bvid, cid, durationSec, coverUrl, cred, wbiImg, referer, mode = 'grid' }) {
    const resolvedFfmpeg = detectFfmpegBinary(ffmpegPath);
    if (mode === 'grid' && resolvedFfmpeg && bvid && cid && wbiImg) {
      let tmpDir = '';
      try {
        const playQuery = signWbi(
          { bvid, cid, qn: 16, fnval: 1, fourk: 0, platform: 'html5', high_quality: 0 },
          wbiImg,
          now(),
        );
        const playRes = await apiGetJson(`${API_ORIGIN}/x/player/wbi/playurl?${playQuery}`, { cred, referer });
        const durlObj = playRes?.data?.durl?.[0] || null;
        const rawCandidates = durlObj
          ? [durlObj.url, ...(Array.isArray(durlObj.backup_url) ? durlObj.backup_url : [])]
              .map((x) => String(x || '').trim())
              .filter(Boolean)
          : [];
        // 优先选择主干云镜像节点（如 upos-*），将慢速易超时的省市 PCDN (*.mcdn.*) 排在后面作兜底
        const streamUrls = [...new Set(rawCandidates)].sort((a, b) => {
          const aMcdn = /\.mcdn\./i.test(a) ? 1 : 0;
          const bMcdn = /\.mcdn\./i.test(b) ? 1 : 0;
          return aMcdn - bMcdn;
        });
        if (playRes?.code === 0 && streamUrls.length > 0) {
          let mp4Buf = Buffer.alloc(0);
          for (const candidateUrl of streamUrls.slice(0, 3)) {
            try {
              const fetched = await fetchSafeBiliBytes(candidateUrl, {
                referer,
                maxBytes: 18 * 1024 * 1024,
                rangeBytes: 18 * 1024 * 1024,
              });
              if (fetched.buffer.length > 16 * 1024) {
                mp4Buf = fetched.buffer;
                break;
              }
            } catch {}
          }
          if (mp4Buf.length > 16 * 1024) {
            tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-bili-grid-'));
            const inMp4 = path.join(tmpDir, 'sample.mp4');
            const outJpg = path.join(tmpDir, 'grid.jpg');
            fs.writeFileSync(inMp4, mp4Buf);
            const effDur = Math.max(9, Math.min(Number(durationSec) || 45, 360));
            const stepSec = Math.max(1, Math.floor(effDur / 9));
            const vf = `select='isnan(prev_selected_t)+gte(t-prev_selected_t,${stepSec})',scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2,tile=3x3`;
            await runFfmpegArgs(resolvedFfmpeg, [
              '-hide_banner',
              '-loglevel', 'error',
              '-y',
              '-i', inMp4,
              '-vf', vf,
              '-frames:v', '1',
              '-q:v', '5',
              outJpg,
            ]);
            if (fs.existsSync(outJpg)) {
              const jpgBuf = fs.readFileSync(outJpg);
              if (jpgBuf.length > 0 && jpgBuf.length <= 2 * 1024 * 1024) {
                return {
                  mode: 'grid-3x3',
                  mimeType: 'image/jpeg',
                  bytes: jpgBuf.length,
                  base64: jpgBuf.toString('base64'),
                  note: `FFmpeg 3×3 九宫格画面抽帧（步长约 ${stepSec}s）`,
                };
              }
            }
          }
        }
      } catch {
        // 抽帧异常时平滑回退到封面图，不影响视频阅读主流程
      } finally {
        if (tmpDir) {
          try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
        }
      }
    }

    if (coverUrl) {
      try {
        const { buffer: covBuf, contentType } = await fetchSafeBiliBytes(coverUrl, {
          referer,
          maxBytes: 3 * 1024 * 1024,
        });
        if (covBuf.length > 0) {
          const mime = contentType.includes('png')
            ? 'image/png'
            : contentType.includes('webp')
              ? 'image/webp'
              : 'image/jpeg';
          return {
            mode: 'cover',
            mimeType: mime,
            bytes: covBuf.length,
            base64: covBuf.toString('base64'),
            note: resolvedFfmpeg ? '视频封面图' : '视频封面图（未检测到 ffmpeg，自动使用封面省流模式）',
          };
        }
      } catch {}
    }
    return null;
  }

  // ── 视频阅读（元信息 + WBI 字幕 + 热评） ───────────────────────────────────
  async function resolveShortUrlIfNeeded(rawInput) {
    const text = String(rawInput || '').trim();
    const m = text.match(/https?:\/\/(?:b23\.tv|bili2233\.cn)\/[A-Za-z0-9_-]+/i);
    if (!m) return text;
    try {
      await throttle();
      const res = await fetchImpl(m[0], {
        method: 'GET',
        redirect: 'manual',
        headers: { 'user-agent': DEFAULT_UA },
        signal: AbortSignal.timeout(10_000),
      });
      const loc = res.headers?.get?.('location') || '';
      if (loc) {
        const u = new URL(loc, m[0]);
        if (u.hostname === 'bilibili.com' || u.hostname.endsWith('.bilibili.com')) {
          return u.href;
        }
      }
    } catch {}
    return text;
  }

  async function readVideo(rawInput, {
    page = 0,
    includeSubtitles = true,
    includeComments = true,
    visual = 'none',
    maxSubtitleLines = 120,
    maxComments = 10,
  } = {}) {
    const resolvedText = await resolveShortUrlIfNeeded(rawInput);
    const idObj = parseVideoIdentifier(resolvedText);
    if (!idObj) {
      throw new Error('未识别到有效的 B 站 BV 号或 av 号（示例：BV1xx411c7mD）');
    }

    const cred = loadStoredCred();
    const nav = await getNav({ cred });
    const wbiImg = nav?.data?.wbi_img;

    const viewParams = idObj.bvid ? { bvid: idObj.bvid } : { aid: idObj.aid };
    const viewUrl = wbiImg
      ? `${API_ORIGIN}/x/web-interface/wbi/view?${signWbi(viewParams, wbiImg, now())}`
      : `${API_ORIGIN}/x/web-interface/view?${new URLSearchParams(viewParams).toString()}`;

    const viewRes = await apiGetJson(viewUrl, { cred, useCache: true });
    if (viewRes?.code !== 0 || !viewRes?.data) {
      throw new Error(`读取视频信息失败：${viewRes?.message || `code=${viewRes?.code}`}`);
    }

    const d = viewRes.data;
    const bvid = String(d.bvid || idObj.bvid || '');
    const aid = String(d.aid || idObj.aid || '');
    const desiredPage = Number(page) > 0 ? Number(page) : (idObj.page || 1);
    const pagesArr = Array.isArray(d.pages) ? d.pages : [];
    const matchedPageObj = pagesArr.find((p) => Number(p.page) === desiredPage) || pagesArr[0] || null;
    const cid = String(matchedPageObj?.cid || d.cid || '');
    const activePageNum = Number(matchedPageObj?.page || 1);
    const referer = bvid ? `https://www.bilibili.com/video/${bvid}/` : 'https://www.bilibili.com/';
    const coverUrl = String(d.pic ?? '').replace(/^http:\/\//i, 'https://');

    const summary = {
      ok: true,
      bvid,
      aid,
      cid,
      page: activePageNum,
      partTitle: matchedPageObj?.part ? String(matchedPageObj.part) : '',
      url: bvid
        ? `https://www.bilibili.com/video/${bvid}${activePageNum > 1 ? `?p=${activePageNum}` : ''}`
        : `https://www.bilibili.com/video/av${aid}`,
      coverUrl,
      title: String(d.title ?? ''),
      desc: String(d.desc ?? '').slice(0, 1500),
      durationSec: Number(matchedPageObj?.duration ?? d.duration ?? 0) || 0,
      durationText: formatSec(matchedPageObj?.duration ?? d.duration),
      pubdate: d.pubdate ? new Date(Number(d.pubdate) * 1000).toLocaleString('zh-CN', { hour12: false }) : '',
      owner: {
        mid: String(d.owner?.mid ?? ''),
        name: String(d.owner?.name ?? ''),
      },
      stat: {
        view: Number(d.stat?.view ?? 0),
        danmaku: Number(d.stat?.danmaku ?? 0),
        reply: Number(d.stat?.reply ?? 0),
        like: Number(d.stat?.like ?? 0),
        coin: Number(d.stat?.coin ?? 0),
        favorite: Number(d.stat?.favorite ?? 0),
        share: Number(d.stat?.share ?? 0),
      },
      pages: pagesArr
        .slice(0, 20)
        .map((p) => ({ page: p.page, cid: String(p.cid), part: String(p.part ?? ''), duration: p.duration })),
      subtitle: null,
      comments: [],
    };

    if (includeSubtitles && cid && wbiImg) {
      try {
        const pUrl = `${API_ORIGIN}/x/player/wbi/v2?${signWbi({ bvid, cid }, wbiImg, now())}`;
        const pRes = await apiGetJson(pUrl, { cred, referer });
        let tracks = Array.isArray(pRes?.data?.subtitle?.subtitles) ? pRes.data.subtitle.subtitles : [];
        if (!tracks.length && aid && activePageNum === 1) {
          const ext = encodeURIComponent(JSON.stringify({ video_type: 1 }));
          const p2 = await apiGetJson(
            `${API_ORIGIN}/x/v2/subtitle/web/view?oid=${encodeURIComponent(aid)}&pid=${encodeURIComponent(aid)}&context_ext=${ext}&type=1&cur_production_type=0&preferred_language=ai-zh&playlist_switch=0`,
            { cred, referer },
          );
          if (Array.isArray(p2?.data?.subtitle?.subtitles) && p2.data.subtitle.subtitles.length > 0) {
            tracks = p2.data.subtitle.subtitles;
          }
        }
        const picked = tracks.find((t) => /^zh/i.test(String(t.lan)))
          || tracks.find((t) => /ai-zh/i.test(String(t.lan)))
          || tracks[0];
        if (picked && picked.subtitle_url) {
          const subUrl = String(picked.subtitle_url).startsWith('http')
            ? String(picked.subtitle_url)
            : `https:${picked.subtitle_url}`;
          const parsedSubUrl = new URL(subUrl);
          if (parsedSubUrl.hostname.endsWith('.hdslb.com') || parsedSubUrl.hostname.endsWith('.bilibili.com')) {
            await throttle();
            const subResp = await fetchImpl(parsedSubUrl.href, {
              headers: { 'user-agent': DEFAULT_UA, referer },
              signal: AbortSignal.timeout(15_000),
            });
            if (subResp.ok) {
              const subJson = await subResp.json().catch(() => null);
              const bodyArr = Array.isArray(subJson?.body) ? subJson.body : [];
              if (bodyArr.length > 0) {
                const limitLines = Math.min(400, Math.max(10, Number(maxSubtitleLines) || 120));
                summary.subtitle = {
                  lan: String(picked.lan || ''),
                  lanDoc: String(picked.lan_doc || ''),
                  totalLines: bodyArr.length,
                  truncated: bodyArr.length > limitLines,
                  lines: bodyArr.slice(0, limitLines).map((item) => `[${formatSec(item.from)}] ${String(item.content ?? '').trim()}`),
                };
              }
            }
          }
        }
      } catch {}
    }

    if (includeComments && aid) {
      try {
        const ps = Math.min(30, Math.max(1, Number(maxComments) || 10));
        const repRes = await apiGetJson(`${API_ORIGIN}/x/v2/reply?type=1&oid=${encodeURIComponent(aid)}&sort=2&ps=${ps}&pn=1`, {
          cred,
          referer,
        });
        if (repRes?.code === 0 && repRes?.data) {
          const mapComment = (r, tag = '') => ({
            rpid: String(r?.rpid_str ?? r?.rpid ?? ''),
            mid: String(r?.member?.mid ?? ''),
            uname: String(r?.member?.uname ?? ''),
            like: Number(r?.like ?? 0),
            rcount: Number(r?.rcount ?? 0),
            message: String(r?.content?.message ?? '').replace(/\s+/g, ' ').trim().slice(0, 300),
            ...(tag ? { tag } : {}),
          });
          const tops = [
            ...(Array.isArray(repRes.data.top_replies) ? repRes.data.top_replies.map((r) => mapComment(r, '置顶')) : []),
            ...(repRes.data.upper?.top ? [mapComment(repRes.data.upper.top, 'UP置顶')] : []),
          ];
          const normal = Array.isArray(repRes.data.replies) ? repRes.data.replies.map((r) => mapComment(r)) : [];
          summary.comments = [...tops, ...normal].slice(0, ps);
        }
      } catch {}
    }

    const normVisual = String(visual || 'none').toLowerCase();
    if (normVisual === 'grid' || (normVisual === 'auto' && !summary.subtitle)) {
      summary.visual = await buildVideoVisual({
        bvid,
        cid,
        durationSec: summary.durationSec,
        coverUrl,
        cred,
        wbiImg,
        referer,
        mode: 'grid',
      });
    } else if (normVisual === 'cover' || (normVisual === 'auto' && summary.subtitle)) {
      summary.visual = await buildVideoVisual({
        bvid,
        cid,
        durationSec: summary.durationSec,
        coverUrl,
        cred,
        wbiImg,
        referer,
        mode: 'cover',
      });
    } else {
      summary.visual = null;
    }

    return summary;
  }

  async function searchVideos(keyword, { page = 1, limit = 10 } = {}) {
    const kw = String(keyword || '').trim();
    if (!kw) throw new Error('搜索关键词不能为空');
    const cred = loadStoredCred();
    const nav = await getNav({ cred });
    if (!nav?.data?.wbi_img) {
      throw new Error(`无法获取 B 站 WBI 签名密钥：${nav?.message || '请先在控制台扫码登录 B 站账号'}`);
    }
    const pn = Math.max(1, Math.round(Number(page) || 1));
    const ps = Math.min(25, Math.max(1, Math.round(Number(limit) || 10)));
    const q = signWbi({ search_type: 'video', keyword: kw.slice(0, 80), page: pn, page_size: ps }, nav.data.wbi_img, now());
    const res = await apiGetJson(`${API_ORIGIN}/x/web-interface/wbi/search/type?${q}`, {
      cred,
      referer: 'https://search.bilibili.com/',
    });
    if (res?.code !== 0) {
      throw new Error(`搜索失败：${res?.message || `code=${res?.code}`}`);
    }
    const list = Array.isArray(res?.data?.result) ? res.data.result : [];
    return {
      ok: true,
      keyword: kw,
      page: pn,
      items: list.slice(0, ps).map((row) => ({
        bvid: String(row.bvid ?? ''),
        aid: String(row.aid ?? ''),
        title: String(row.title ?? '').replace(/<[^>]+>/g, '').trim(),
        author: String(row.author ?? ''),
        mid: String(row.mid ?? ''),
        play: Number(row.play ?? 0),
        danmaku: Number(row.video_review ?? row.danmaku ?? 0),
        duration: String(row.duration ?? ''),
        description: String(row.description ?? '').slice(0, 200),
        url: row.bvid ? `https://www.bilibili.com/video/${row.bvid}` : '',
      })),
    };
  }

  // ── 收件箱（回复我的 / @我的）与私信读写 ───────────────────────────────────
  async function resolveCommentTextFromThread({ cred, businessId, oid, root, parent, mid }) {
    if (!oid || !mid) return '';
    const replyType = [11, 17].includes(Number(businessId)) ? Number(businessId) : 1;
    const threadRoot = root && String(root) !== '0' ? String(root) : String(parent || '');
    if (!threadRoot) return '';
    const url = `${API_ORIGIN}/x/v2/reply/reply?type=${replyType}&oid=${encodeURIComponent(oid)}&root=${encodeURIComponent(threadRoot)}&ps=20&pn=1`;
    const res = await apiGetJson(url, { cred });
    if (res?.code !== 0 || !res?.data) return '';
    const list = [];
    if (res.data.root) list.push(res.data.root);
    if (Array.isArray(res.data.replies)) list.push(...res.data.replies);
    const byUser = list.filter((r) => String(r?.mid ?? r?.member?.mid ?? '') === String(mid));
    if (!byUser.length) return '';
    const exactHit = parent
      ? (byUser.find((r) => String(r?.rpid_str ?? r?.rpid ?? '') === String(parent))
        || [...byUser].reverse().find((r) => String(r?.parent_str ?? r?.parent ?? '') === String(parent)))
      : null;
    const picked = exactHit || byUser[byUser.length - 1];
    return String(picked?.content?.message ?? '').trim().slice(0, 400);
  }

  async function getInbox({ kind = 'all', limit = 15 } = {}) {
    const cred = loadStoredCred();
    if (!cred) throw new BiliAuthError('尚未连接 B 站账号，请先在控制台「B站接入」页扫码登录');
    const kinds = kind === 'reply' ? ['reply'] : kind === 'at' ? ['at'] : ['reply', 'at'];
    const items = [];
    for (const k of kinds) {
      const res = await apiGetJson(`${API_ORIGIN}/x/msgfeed/${k}?platform=web&build=0&mobi_app=web`, { cred });
      if (res?.code !== 0) {
        throw new Error(`读取收件箱(${k})失败：${res?.message || `code=${res?.code}`}`);
      }
      const arr = Array.isArray(res?.data?.items) ? res.data.items : [];
      for (const it of arr) {
        const uri = String(it.item?.native_uri || it.item?.uri || '');
        let rootId = String(it.item?.root_id ?? '');
        if ((!rootId || rootId === '0') && k === 'at' && uri.includes('?')) {
          try {
            rootId = String(new URLSearchParams(uri.split('?')[1]).get('comment_root_id') || '');
          } catch {}
        }
        const oid = String(it.item?.subject_id ?? '');
        const parent = String(it.item?.source_id ?? '');
        const mid = String(it.user?.mid ?? '');
        const businessId = Number(it.item?.business_id ?? 1);
        let content = String(it.item?.source_content ?? '').trim().slice(0, 400);
        if (!content && oid && mid) {
          try {
            content = await resolveCommentTextFromThread({ cred, businessId, oid, root: rootId, parent, mid });
          } catch {}
        }
        items.push({
          kind: k,
          id: String(it.id ?? ''),
          ts: Number(it.reply_time ?? it.at_time ?? 0),
          timeText: (it.reply_time || it.at_time)
            ? new Date(Number(it.reply_time || it.at_time) * 1000).toLocaleString('zh-CN', { hour12: false })
            : '',
          mid,
          uname: String(it.user?.nickname ?? ''),
          content: content || '（请回读原帖评论楼层查看详情）',
          targetTitle: String(it.item?.title ?? '').trim().slice(0, 160),
          businessId,
          oid,
          root: rootId,
          parent,
          bvid: BV_RE.exec(uri)?.[1] || '',
          uri: String(it.item?.uri ?? ''),
        });
      }
    }
    items.sort((a, b) => b.ts - a.ts);
    const maxItems = Math.min(40, Math.max(1, Number(limit) || 15));
    return { ok: true, count: Math.min(items.length, maxItems), items: items.slice(0, maxItems) };
  }

  async function getDmHistory(talkerMid, { limit = 20 } = {}) {
    const mid = String(talkerMid || '').trim();
    if (!SAFE_MID_RE.test(mid)) throw new Error('对方 B 站 UID 格式无效');
    const cred = loadStoredCred();
    if (!cred) throw new BiliAuthError('尚未连接 B 站账号，请先在控制台「B站接入」页扫码登录');
    const nav = await getNav({ cred });
    if (!nav?.data?.wbi_img) {
      throw new Error(`无法获取私信签名密钥：${nav?.message || '登录态可能已失效'}`);
    }
    assertNotBanned();
    const size = Math.min(50, Math.max(5, Number(limit) || 20));
    const q = signWbi({ talker_id: mid, session_type: 1, size, begin_seqno: 0 }, nav.data.wbi_img, now());
    const headers = await buildHeaders(cred, 'https://message.bilibili.com/');
    await throttle();
    const res = await fetchImpl(`${VC_ORIGIN}/svr_sync/v1/svr_sync/fetch_session_msgs?${q}`, {
      headers,
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 412 || res.status === 429) {
      try { await res.body?.cancel?.(); } catch {}
      handleBiliWriteOrPollFailure(res, null, '读取私信');
    }
    if (!res.ok) {
      try { await res.body?.cancel?.(); } catch {}
      throw new Error(`读取私信失败（HTTP ${res.status}）`);
    }
    const body = await readResponseExactJson(res);
    handleBiliWriteOrPollFailure(res, body, '读取私信');
    if (body?.code !== 0) {
      throw new Error(`读取私信失败：${body?.message || `code=${body?.code}`}`);
    }
    banState.streak = 0;
    const rawList = Array.isArray(body?.data?.messages) ? body.data.messages : [];
    const normalized = rawList.map(normalizeDmRow);
    const withdrawnSet = new Set(normalized.filter((r) => r.type === 5 && r.withdrawnKey).map((r) => r.withdrawnKey));
    const visible = normalized
      .filter((r) => r.type !== 5 && !withdrawnSet.has(r.key))
      .sort((a, b) => a.ts - b.ts);
    return {
      ok: true,
      talkerMid: mid,
      selfMid: String(nav.data?.mid || cred.mid || ''),
      messages: visible.slice(-size),
    };
  }

  async function uploadImage(filePath) {
    const abs = path.resolve(String(filePath || '').trim());
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      throw new Error(`图片文件不存在：${abs}`);
    }
    const ext = path.extname(abs).toLowerCase();
    if (!IMAGE_MIME_MAP[ext]) {
      throw new Error('仅支持上传 PNG / JPG / GIF / WEBP 图片');
    }
    const buf = fs.readFileSync(abs);
    if (!buf.length || buf.length > 15 * 1024 * 1024) {
      throw new Error('图片文件为空或超过 15MB 限制');
    }
    const cred = loadStoredCred();
    if (!cred) throw new BiliAuthError('尚未连接 B 站账号');

    const sha = crypto.createHash('sha256').update(cred.sessdata.slice(0, 16)).update('\0').update(buf).digest('hex');
    const cache = readJsonSafe(picCacheFile(), {}) || {};
    const hit = cache[sha];
    if (hit && hit.at && now() - hit.at < 24 * 3600 * 1000 && hit.image_url) {
      return hit;
    }

    assertNotBanned();
    const headers = await buildHeaders(cred, 'https://t.bilibili.com/');
    const fd = new FormData();
    fd.append('csrf', cred.bili_jct);
    fd.append('file_up', new Blob([buf], { type: IMAGE_MIME_MAP[ext] }), path.basename(abs));
    fd.append('category', 'daily');
    fd.append('biz', 'new_dyn');

    await throttle();
    const res = await fetchImpl(`${API_ORIGIN}/x/dynamic/feed/draw/upload_bfs`, {
      method: 'POST',
      headers,
      body: fd,
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status === 412 || res.status === 429) {
      try { await res.body?.cancel?.(); } catch {}
      handleBiliWriteOrPollFailure(res, null, '上传图片至 B 站');
    }
    const j = await readResponseExactJson(res).catch(() => ({}));
    handleBiliWriteOrPollFailure(res, j, '上传图片至 B 站');
    if (!res.ok || j?.code !== 0 || !j?.data?.image_url) {
      throw new Error(`上传图片至 B 站失败：${j?.message || `HTTP ${res.status} code=${j?.code}`}`);
    }
    banState.streak = 0;
    const imgUrl = String(j.data.image_url).replace(/^http:\/\//i, 'https://');
    const record = {
      at: now(),
      image_url: imgUrl,
      image_width: Number(j.data.image_width) || 240,
      image_height: Number(j.data.image_height) || 240,
      img_size: Number(j.data.img_size) || Math.ceil(buf.length / 1024),
      bytes: buf.length,
      imageType: IMAGE_SHORT_TYPE[ext] || 'png',
    };
    cache[sha] = record;
    const keys = Object.keys(cache);
    if (keys.length > 100) {
      for (const k of keys.slice(0, keys.length - 100)) delete cache[k];
    }
    atomicWriteSecretJson(picCacheFile(), cache);
    return record;
  }

  async function sendDm({ toMid, text = '', imagePath = '', allowedMids = null } = {}) {
    const receiver = String(toMid || '').trim();
    if (!SAFE_MID_RE.test(receiver)) {
      throw new Error('收信人 B 站 UID 格式无效');
    }
    if (Array.isArray(allowedMids)) {
      const allowSet = new Set(allowedMids.map((x) => String(x || '').trim()).filter(Boolean));
      if (!allowSet.has(receiver)) {
        throw new Error(`安全白名单拦截：目标 UID (${receiver}) 不在已授权的 B 站私信白名单内`);
      }
    }

    const msgText = String(text || '').trim();
    const imgPath = String(imagePath || '').trim();
    if (!msgText && !imgPath) {
      throw new Error('私信文字与图片不能同时为空');
    }
    if (msgText.length > 500) {
      throw new Error(`私信单条不能超过 500 字（当前 ${msgText.length} 字）`);
    }

    const cred = loadStoredCred();
    if (!cred) throw new BiliAuthError('尚未连接 B 站账号，请先扫码登录');
    const nav = await getNav({ cred });
    const senderMid = String(nav?.data?.mid || cred.mid || '');
    if (!SAFE_MID_RE.test(senderMid)) {
      throw new BiliAuthError('B站登录态已失效，请重新扫码登录');
    }
    if (senderMid === receiver) {
      throw new Error('B站不支持给当前登录账号自己发送私信，请填写你自己的另一个主人 UID');
    }

    const headers = {
      ...(await buildHeaders(cred, 'https://message.bilibili.com/')),
      origin: 'https://message.bilibili.com',
      'content-type': 'application/x-www-form-urlencoded',
    };
    const devId = getStableDevId();
    const receipts = [];

    const postSingleMsg = async (msgType, contentJson) => {
      const form = new URLSearchParams();
      form.set('msg[sender_uid]', senderMid);
      form.set('msg[receiver_id]', receiver);
      form.set('msg[receiver_type]', '1');
      form.set('msg[msg_type]', String(msgType));
      form.set('msg[msg_status]', '0');
      form.set('msg[timestamp]', String(Math.floor(now() / 1000)));
      form.set('msg[dev_id]', devId);
      form.set('msg[new_face_version]', '1');
      form.set('msg[content]', contentJson);
      form.set('csrf', cred.bili_jct);
      form.set('csrf_token', cred.bili_jct);

      assertNotBanned();
      await throttle();
      const res = await fetchImpl(`${VC_ORIGIN}/web_im/v1/web_im/send_msg`, {
        method: 'POST',
        headers,
        body: form.toString(),
        signal: AbortSignal.timeout(20_000),
      });
      if (res.status === 412 || res.status === 429) {
        try { await res.body?.cancel?.(); } catch {}
        handleBiliWriteOrPollFailure(res, null, 'B站私信发送');
      }
      const j = await readResponseExactJson(res).catch(() => ({}));
      handleBiliWriteOrPollFailure(res, j, 'B站私信发送');
      if (!res.ok || j?.code !== 0) {
        throw new Error(`B站私信发送失败：${j?.message || `HTTP ${res.status} code=${j?.code}`}`);
      }
      banState.streak = 0;
      return String(j?.data?.msg_key ?? j?.data?.msg_seqno ?? 'ok');
    };

    if (msgText) {
      receipts.push(await postSingleMsg(1, JSON.stringify({ content: msgText })));
    }
    if (imgPath) {
      const pic = await uploadImage(imgPath);
      receipts.push(
        await postSingleMsg(
          2,
          JSON.stringify({
            url: pic.image_url,
            width: pic.image_width,
            height: pic.image_height,
            imageType: pic.imageType,
            original: 1,
            size: pic.bytes,
          }),
        ),
      );
    }

    return {
      ok: true,
      senderMid,
      toMid: receiver,
      receipts,
    };
  }

  async function sendComment({
    bvid = '',
    oid = '',
    type = 1,
    root = '',
    parent = '',
    message = '',
    imagePath = '',
    dailyLimit = 10,
  } = {}) {
    const msg = String(message || '').trim();
    if (!msg) throw new Error('评论内容不能为空');
    if (msg.length > 1000) throw new Error(`评论长度不能超过 1000 字（当前 ${msg.length} 字）`);

    const quota = getTodayQuota(dailyLimit);
    if (dailyLimit <= 0 || quota.commentsUsed >= dailyLimit) {
      throw new Error(`已达今日 B 站评论发送上限（${quota.commentsUsed}/${dailyLimit}），已拦截发送`);
    }

    const cred = loadStoredCred();
    if (!cred) throw new BiliAuthError('尚未连接 B 站账号，请先扫码登录');
    const nav = await getNav({ cred });
    if (!nav?.data?.isLogin || !nav?.data?.wbi_img) {
      throw new BiliAuthError('B站登录态已失效，请重新扫码登录');
    }

    let resolvedOid = String(oid || '').trim();
    let resolvedBvid = String(bvid || '').trim();
    if (!resolvedOid && resolvedBvid) {
      const v = await readVideo(resolvedBvid, { includeSubtitles: false, includeComments: false });
      resolvedOid = v.aid;
      resolvedBvid = v.bvid;
    }
    if (!resolvedOid) {
      throw new Error('缺少目标视频 BV 号或评论区 oid');
    }

    let resolvedRoot = String(root || '').trim();
    const resolvedParent = String(parent || '').trim();
    if (resolvedParent && (!resolvedRoot || resolvedRoot === '0')) {
      resolvedRoot = resolvedParent;
    }
    const isTopLevelVideoComment = !resolvedRoot && !resolvedParent && Boolean(resolvedBvid);
    if (isTopLevelVideoComment && hasCommentedVideo(resolvedBvid)) {
      throw new Error(`已对该视频 (${resolvedBvid}) 发表过一级评论，已跳过重复评论`);
    }

    const params = {
      type: String(type || 1),
      oid: resolvedOid,
      message: msg,
      plat: '1',
      csrf: cred.bili_jct,
    };
    if (resolvedRoot) params.root = resolvedRoot;
    if (resolvedParent) params.parent = resolvedParent;

    const imgPath = String(imagePath || '').trim();
    if (imgPath) {
      const pic = await uploadImage(imgPath);
      params.pictures = JSON.stringify([
        {
          img_src: pic.image_url,
          img_width: pic.image_width,
          img_height: pic.image_height,
          img_size: pic.img_size,
        },
      ]);
    }

    const signedQuery = signWbi(params, nav.data.wbi_img, now());
    const wRidMatch = signedQuery.match(/(?:^|&)w_rid=([^&]+)/);
    const wtsMatch = signedQuery.match(/(?:^|&)wts=([^&]+)/);
    const postUrl = wRidMatch && wtsMatch
      ? `${API_ORIGIN}/x/v2/reply/add?w_rid=${wRidMatch[1]}&wts=${wtsMatch[1]}`
      : `${API_ORIGIN}/x/v2/reply/add`;

    const referer = resolvedBvid ? `https://www.bilibili.com/video/${resolvedBvid}/` : 'https://www.bilibili.com/';
    const headers = {
      ...(await buildHeaders(cred, referer)),
      origin: 'https://www.bilibili.com',
      'content-type': 'application/x-www-form-urlencoded',
    };

    assertNotBanned();
    await throttle();
    const res = await fetchImpl(postUrl, {
      method: 'POST',
      headers,
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 412 || res.status === 429) {
      try { await res.body?.cancel?.(); } catch {}
      handleBiliWriteOrPollFailure(res, null, 'B站评论发送');
    }
    const j = await readResponseExactJson(res).catch(() => ({}));
    handleBiliWriteOrPollFailure(res, j, 'B站评论发送');
    if (!res.ok || j?.code !== 0) {
      throw new Error(`评论发送失败：${j?.message || `HTTP ${res.status} code=${j?.code}`}`);
    }
    banState.streak = 0;
    const rpid = String(j?.data?.rpid_str ?? j?.data?.rpid ?? '');
    incrementCommentQuota();
    if (isTopLevelVideoComment) {
      markCommentedVideo(resolvedBvid);
    }
    return {
      ok: true,
      rpid,
      oid: resolvedOid,
      bvid: resolvedBvid,
      url: resolvedBvid && rpid ? `https://www.bilibili.com/video/${resolvedBvid}/#reply${rpid}` : '',
    };
  }

  // ── 后台增量轮询（带游标基线防历史重放） ───────────────────────────────────
  async function pollNewEvents(biliCfg = {}) {
    const cfg = normalizeBiliConfig(biliCfg);
    if (!cfg.enabled) return { dms: [], mentions: [] };
    const cred = loadStoredCred();
    if (!cred || banState.until > now()) return { dms: [], mentions: [] };

    const cursors = readJsonSafe(cursorFile(), { dm: {}, inbox: { initialized: false, lastTs: 0, seenIds: [] } }) || {
      dm: {},
      inbox: { initialized: false, lastTs: 0, seenIds: [] },
    };
    cursors.dm = cursors.dm && typeof cursors.dm === 'object' ? cursors.dm : {};
    cursors.inbox = cursors.inbox && typeof cursors.inbox === 'object'
      ? cursors.inbox
      : { initialized: false, lastTs: 0, seenIds: [] };

    let dirty = false;
    const newDms = [];
    const newMentions = [];

    if (cfg.listenDm) {
      const watchMids = [...new Set([cfg.ownerMid, ...cfg.allowMids].filter((x) => SAFE_MID_RE.test(x)))];
      for (const mid of watchMids) {
        if (cred.mid && mid === cred.mid) continue;
        try {
          const hist = await getDmHistory(mid, { limit: 20 });
          const incoming = hist.messages.filter((m) => m.sender === mid);
          const cur = cursors.dm[mid];
          if (!cur || typeof cur.lastTs !== 'number') {
            // 首次为该 UID 建立静默游标基线：严格以服务端现有消息的最大时间戳为准（空会话设为 0），
            // 防止用户本机时钟快于 B 站服务器时钟时漏掉开启监听后刚收到的新消息！
            const maxTs = incoming.reduce((acc, m) => Math.max(acc, m.ts), 0);
            cursors.dm[mid] = {
              lastTs: maxTs,
              seenKeys: incoming.slice(-30).map((m) => m.key),
            };
            dirty = true;
            continue;
          }
          const seenSet = new Set(Array.isArray(cur.seenKeys) ? cur.seenKeys : []);
          const fresh = incoming.filter((m) => m.ts > cur.lastTs || (m.ts === cur.lastTs && !seenSet.has(m.key)));
          if (fresh.length > 0) {
            for (const m of fresh) {
              newDms.push({ talkerMid: mid, ...m });
              seenSet.add(m.key);
              if (m.ts > cur.lastTs) cur.lastTs = m.ts;
            }
            cur.seenKeys = [...seenSet].slice(-50);
            dirty = true;
          }
        } catch {}
      }
    }

    if (cfg.listenMentions) {
      try {
        const allowSet = new Set([cfg.ownerMid, ...cfg.allowMids].filter(Boolean));
        if (allowSet.size > 0) {
          const inbox = await getInbox({ kind: 'all', limit: 15 });
          const selfMid = cred.mid || '';
          const relevant = inbox.items.filter((it) => it.mid && it.mid !== selfMid && allowSet.has(it.mid));
          if (!cursors.inbox.initialized) {
            const maxTs = relevant.reduce((acc, it) => Math.max(acc, it.ts), 0);
            cursors.inbox = {
              initialized: true,
              lastTs: maxTs,
              seenIds: relevant.slice(0, 30).map((it) => `${it.kind}:${it.id}`),
            };
            dirty = true;
          } else {
            const seenSet = new Set(Array.isArray(cursors.inbox.seenIds) ? cursors.inbox.seenIds : []);
            const fresh = relevant
              .filter((it) => {
                const uidKey = `${it.kind}:${it.id}`;
                return it.ts > cursors.inbox.lastTs || (it.ts === cursors.inbox.lastTs && !seenSet.has(uidKey));
              })
              .reverse();
            if (fresh.length > 0) {
              for (const it of fresh) {
                newMentions.push(it);
                seenSet.add(`${it.kind}:${it.id}`);
                if (it.ts > cursors.inbox.lastTs) cursors.inbox.lastTs = it.ts;
              }
              cursors.inbox.seenIds = [...seenSet].slice(-80);
              dirty = true;
            }
          }
        }
      } catch {}
    }

    if (dirty) {
      try { atomicWriteSecretJson(cursorFile(), cursors); } catch {}
    }

    return { dms: newDms, mentions: newMentions };
  }

  /**
   * 0-Token 本地静默选题器：
   * 仅在作息时间窗内且未超日配额时搜索候选，过滤黑名单与历史已读视频后，
   * 预先提取好字幕 + 热评 + 九宫格雪碧图，最后一次性交付给上层唤醒大模型（绝不空转烧 Token，绝不自动点赞）。
   */
  async function runSilentRoamPick(biliCfg = {}, { force = false } = {}) {
    const cfg = normalizeBiliConfig(biliCfg);
    if (!force && !cfg.roamEnabled) {
      return { triggered: false, reason: 'roam_disabled' };
    }
    const nowDate = new Date(now());
    const todayStr = nowDate.toLocaleDateString('sv-SE');
    if (!force && !isTimeInWindow(cfg.roamWindow, nowDate)) {
      return { triggered: false, reason: 'outside_window' };
    }

    const store = readJsonSafe(roamFile(), { date: todayStr, count: 0, seenBvids: [] }) || {
      date: todayStr,
      count: 0,
      seenBvids: [],
    };
    const usedToday = store.date === todayStr ? (Number(store.count) || 0) : 0;
    if (!force && cfg.roamDailyMax > 0 && usedToday >= cfg.roamDailyMax) {
      return { triggered: false, reason: 'daily_quota_reached' };
    }
    if (banState.until > now()) {
      return { triggered: false, reason: 'ban_cooldown' };
    }

    const keywords = cfg.roamKeywords.length > 0 ? [...cfg.roamKeywords] : ['哈基米'];
    for (let i = keywords.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [keywords[i], keywords[j]] = [keywords[j], keywords[i]];
    }
    const seenSet = new Set(Array.isArray(store.seenBvids) ? store.seenBvids : []);
    const blackLower = cfg.roamBlacklist.map((w) => w.toLowerCase());
    let pickedKw = keywords[0];
    let candidates = [];
    const kwTryList = keywords.slice(0, Math.min(2, keywords.length));
    for (const kw of kwTryList) {
      pickedKw = kw;
      for (let page = 1; page <= 3; page += 1) {
        const searchRes = await searchVideos(kw, { page, limit: 25 });
        const items = Array.isArray(searchRes?.items) ? searchRes.items : [];
        candidates = items.filter((item) => {
          if (!item.bvid || seenSet.has(item.bvid)) return false;
          const hay = `${item.title} ${item.description || ''}`.toLowerCase();
          if (blackLower.some((bw) => bw && hay.includes(bw))) return false;
          return true;
        });
        if (candidates.length > 0 || items.length < 15) break;
      }
      if (candidates.length > 0) break;
    }

    if (candidates.length === 0) {
      return { triggered: false, reason: 'no_fresh_candidates', keyword: pickedKw };
    }

    const chosen = candidates[0];
    const detail = await readVideo(chosen.bvid, {
      visual: 'auto',
      maxSubtitleLines: 90,
      maxComments: 8,
    });

    const nextSeen = [...seenSet, chosen.bvid].slice(-600);
    atomicWriteSecretJson(roamFile(), {
      date: todayStr,
      count: usedToday + 1,
      lastRoamAt: nowDate.toISOString(),
      lastBvid: chosen.bvid,
      seenBvids: nextSeen,
      commentedBvids: Array.isArray(store.commentedBvids) ? store.commentedBvids : [],
    });

    return {
      triggered: true,
      keyword: pickedKw,
      video: detail,
      roamUsedToday: usedToday + 1,
    };
  }

  return {
    qrStart,
    qrPoll,
    qrCancel,
    loginWithCookie,
    logout,
    getStatus,
    checkRelation,
    readVideo,
    searchVideos,
    getInbox,
    getDmHistory,
    uploadImage,
    sendDm,
    sendComment,
    hasCommentedVideo,
    getCommentQuotaStatus,
    pollNewEvents,
    runSilentRoamPick,
    fetchSafeBiliBytes,
  };
}
