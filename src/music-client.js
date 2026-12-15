/**
 * AGY哈基米控制台 —— 网易云音乐 & QQ 音乐双平台原生听歌与点歌客户端 (src/music-client.js)
 *
 * 核心能力：
 * 1. 全格式链接/短链/分享卡片自动识别：支持网易云与 QQ 音乐长短链、分享卡片及关键词搜歌；
 * 2. 原生多模态音频直听：拉取音源流（优先使用 QQ 卡片自带签名 musicUrl，其次官方音源流/试听片段），
 *    经 FFmpeg 自动定位人声/副歌精华段并转码为受控体积单声道 MP3 落盘至 state/media-cache/，
 *    供模型通过内置 read_file 原生多模态听辨旋律、唱腔、编曲与情绪；
 * 3. 双语时间轴歌词 + 热评 + 专辑封面：免登录获取完整 LRC 时间轴歌词与中文翻译、热门评论及封面图；
 * 4. 安全与隐私隔离：全部外链与重定向逐跳经过 SSRF 校验；可选 VIP Cookie 独立保存在
 *    DATA_DIR/state/music-credentials.json（0o600 权限），严格按官方域名隔离发送，绝不跨站泄露或明文回显。
 */

import fs from 'node:fs';
import path from 'node:path';
import { detectAudioFormat, prepareNativeAudioFile } from './native-media.js';
import {
  encryptWeapi,
  filterAndRankMusicCandidates,
  isNeteaseDecoySongList,
  normalizeMusicQueryTokens,
  scoreMusicCandidateRelevance,
} from './ncm-together.js';
import { sanitizeUntrustedText } from './qq-model-view.js';
import { resolveDataDir } from './runtime-paths.js';
import { looksLikeImageBuffer, safeFetchBuffer, validateFetchUrl } from './safe-fetch.js';
import { proxyAwareFetch } from './system-proxy.js';

const HTTPS = 'https://';
const NE_HOST = ['music', '163', 'com'].join('.');
const NE_IF3_HOST = ['interface3', 'music', '163', 'com'].join('.');
const NE_SHORT_HOST = ['163cn', 'tv'].join('.');
const QQ_HOST = ['y', 'qq', 'com'].join('.');
const QQ_U_HOST = ['u', 'y', 'qq', 'com'].join('.');
const QQ_C_HOST = ['c', 'y', 'qq', 'com'].join('.');
const QQ_I_HOST = ['i', 'y', 'qq', 'com'].join('.');
const QQ_GTIMG_HOST = ['y', 'gtimg', 'cn'].join('.');
const QQ_STREAM_HOST = ['ws', 'stream', 'qqmusic', 'qq', 'com'].join('.');
const URL_CN_HOST = ['url', 'cn'].join('.');

const NE_ORIGIN = `${HTTPS}${NE_HOST}`;
const NE_IF3_ORIGIN = `${HTTPS}${NE_IF3_HOST}`;
const QQ_ORIGIN = `${HTTPS}${QQ_HOST}`;
const QQ_U_ORIGIN = `${HTTPS}${QQ_U_HOST}`;
const QQ_C_ORIGIN = `${HTTPS}${QQ_C_HOST}`;
const QQ_I_ORIGIN = `${HTTPS}${QQ_I_HOST}`;
const QQ_GTIMG_ORIGIN = `${HTTPS}${QQ_GTIMG_HOST}`;
const QQ_STREAM_ORIGIN = `${HTTPS}${QQ_STREAM_HOST}`;

const DEFAULT_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MAX_RAW_AUDIO_BYTES = 48 * 1024 * 1024;
const MAX_NATIVE_CLIP_BYTES = 16 * 1024 * 1024;
const MAX_COVER_BYTES = 512 * 1024;

export const DEFAULT_MUSIC_CONFIG = Object.freeze({
  defaultClipSec: 0,
  preferPlatform: 'auto',
  includeCover: true,
  includeComments: true,
});

/**
 * 规范化音乐收听时长秒数：
 * - 0（或 <= 0）表示「不设限，完整收听整首歌」；
 * - 正数允许 15 ~ 1800 秒（最长 30 分钟）；
 * - 空串 / 非数字回退到 fallback。
 */
export function normalizeMusicClipSec(rawVal, fallback = DEFAULT_MUSIC_CONFIG.defaultClipSec) {
  if (rawVal === '' || rawVal === null || rawVal === undefined) return fallback;
  const n = Number(rawVal);
  if (!Number.isFinite(n)) return fallback;
  const rounded = Math.round(n);
  if (rounded <= 0) return 0;
  return Math.min(1800, Math.max(15, rounded));
}

export function normalizeMusicConfig(raw = {}) {
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const defaultClipSec = normalizeMusicClipSec(src.defaultClipSec, DEFAULT_MUSIC_CONFIG.defaultClipSec);
  const plat = String(src.preferPlatform || 'auto').trim().toLowerCase();
  const preferPlatform = ['auto', 'netease', 'qq'].includes(plat) ? plat : 'auto';
  return {
    defaultClipSec,
    preferPlatform,
    includeCover: src.includeCover !== false,
    includeComments: src.includeComments !== false,
  };
}

function cleanCookieHeader(raw) {
  return String(raw ?? '')
    .replace(/[\r\n\u0000-\u001f]+/g, ' ')
    .trim()
    .slice(0, 8192);
}

function normalizeNeteaseCookieInput(raw) {
  const s = cleanCookieHeader(raw);
  if (!s) return '';
  if (!s.includes('=')) {
    return `MUSIC_U=${s}; os=pc; appver=2.10.13`;
  }
  if (!/\bos=/i.test(s)) {
    return `${s.replace(/;\s*$/, '')}; os=pc; appver=2.10.13`;
  }
  return s;
}

function maskCookiePreview(cookieStr, keyHint = '') {
  const s = String(cookieStr || '').trim();
  if (!s) return '';
  if (keyHint) {
    const re = new RegExp(`\\b${keyHint}=([^;\\s]+)`, 'i');
    const m = re.exec(s);
    if (m && m[1]) {
      const val = m[1];
      return val.length > 8
        ? `${keyHint}=${val.slice(0, 4)}***${val.slice(-4)}`
        : `${keyHint}=***`;
    }
  }
  return s.length > 10 ? `${s.slice(0, 4)}***${s.slice(-4)}` : '***';
}

function isNeteaseOfficialHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === NE_HOST || h.endsWith(`.${NE_HOST}`);
}

function isQqMusicOfficialHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === QQ_HOST || h.endsWith(`.${QQ_HOST}`);
}

function upgradeToHttps(rawUrl) {
  return String(rawUrl || '').replace(/^http:\/\//i, HTTPS);
}

function formatDurationMmSs(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

export function parseBilingualLyrics(rawLrc = '', rawTransLrc = '', { maxLines = 120, durationSec = 0 } = {}) {
  const parseTrack = (text) => {
    const entries = [];
    const lines = String(text || '').split(/\r?\n/);
    const tagRe = /\[(\d{1,3}):(\d{1,2})(?:\.(\d{1,3}))?\]/g;
    for (const line of lines) {
      tagRe.lastIndex = 0;
      const times = [];
      let m;
      let lastEnd = 0;
      while ((m = tagRe.exec(line)) !== null) {
        const min = Number(m[1]) || 0;
        const sec = Number(m[2]) || 0;
        const frac = m[3] ? Number(`0.${m[3]}`) : 0;
        times.push(min * 60 + sec + frac);
        lastEnd = tagRe.lastIndex;
      }
      const content = sanitizeUntrustedText(line.slice(lastEnd)).trim();
      if (!content) continue;
      if (times.length === 0) {
        entries.push({ sec: -1, text: content });
      } else {
        for (const t of times) entries.push({ sec: t, text: content });
      }
    }
    return entries.sort((a, b) => a.sec - b.sec);
  };

  const mainEntries = parseTrack(rawLrc);
  const transEntries = parseTrack(rawTransLrc);
  const transMap = new Map();
  for (const item of transEntries) {
    if (item.sec < 0 || /^\/\/$/.test(item.text)) continue;
    const bucket = Math.round(item.sec * 2) / 2;
    if (!transMap.has(bucket)) transMap.set(bucket, item.text);
  }

  const creditRe = /^(?:作词|作曲|编曲|制作人|混音|母带|录音|吉他|贝斯|鼓|弦乐|和声|词|曲|OP|SP|出品|演唱)\s*[:：]/i;
  let firstVocalSec = 0;
  const merged = [];
  for (const item of mainEntries) {
    if (item.sec >= 0 && firstVocalSec === 0 && !creditRe.test(item.text) && item.sec >= 2) {
      firstVocalSec = Math.floor(item.sec);
    }
    let tr = '';
    if (item.sec >= 0 && transMap.size > 0) {
      const b0 = Math.round(item.sec * 2) / 2;
      tr = transMap.get(b0) || transMap.get(b0 - 0.5) || transMap.get(b0 + 0.5) || '';
    }
    const stamp = item.sec >= 0 ? `[${formatDurationMmSs(item.sec)}] ` : '';
    const lineStr = (tr && tr !== item.text)
      ? `${stamp}${item.text}  〖译：${tr}〗`
      : `${stamp}${item.text}`;
    merged.push({ sec: item.sec, line: lineStr });
  }

  let suggestedStartSec = 0;
  const dur = Number(durationSec) || 0;
  if (dur >= 95) {
    const ideal = Math.max(firstVocalSec, Math.min(48, Math.floor(dur * 0.22)));
    suggestedStartSec = Math.max(0, Math.min(ideal, Math.max(0, Math.floor(dur - 50))));
  } else if (firstVocalSec > 5 && dur > firstVocalSec + 25) {
    suggestedStartSec = Math.max(0, firstVocalSec - 2);
  }

  const truncated = merged.length > maxLines;
  return {
    hasLyrics: merged.length > 0,
    hasTranslation: transMap.size > 0,
    totalLines: merged.length,
    truncated,
    firstVocalSec,
    suggestedStartSec,
    lines: merged.slice(0, maxLines).map((x) => x.line),
  };
}

export function extractMusicTargetFromInput(rawInput = '') {
  const text = String(rawInput ?? '').trim();
  if (!text) return { kind: 'empty' };

  let embeddedAudioUrl = '';
  const audioHintMatch = /音源直链:\s*(https?:\/\/[^\s|\]]+)/i.exec(text);
  if (audioHintMatch) {
    embeddedAudioUrl = audioHintMatch[1].trim();
  }

  const prefixMatch = /^(?:(163|netease|wy)|qq)\s*[:：]\s*([0-9A-Za-z]{1,24})$/i.exec(text);
  if (prefixMatch) {
    const isNe = Boolean(prefixMatch[1]);
    const id = prefixMatch[2];
    if (isNe && /^\d+$/.test(id)) {
      return { kind: 'netease', id, embeddedAudioUrl };
    }
    if (!isNe) {
      return /^\d+$/.test(id)
        ? { kind: 'qq', songId: id, songMid: '', embeddedAudioUrl }
        : { kind: 'qq', songMid: id, songId: '', embeddedAudioUrl };
    }
  }

  const linkFieldMatch = /链接:\s*(https?:\/\/[^\s|\]]+)/i.exec(text);
  const urlCandidates = [];
  if (linkFieldMatch) urlCandidates.push(linkFieldMatch[1]);
  for (const m of text.matchAll(/https?:\/\/[^\s|\])"'<>]+/gi)) {
    if (m[0] !== embeddedAudioUrl && !urlCandidates.includes(m[0])) {
      urlCandidates.push(m[0]);
    }
  }

  for (const u of urlCandidates) {
    const parsed = classifyMusicUrl(u);
    if (parsed.kind !== 'unknown') {
      return { ...parsed, embeddedAudioUrl };
    }
  }

  if (/^\d{5,15}$/.test(text)) {
    return { kind: 'netease', id: text, embeddedAudioUrl };
  }

  return { kind: 'search', query: text.slice(0, 120), embeddedAudioUrl };
}

export function classifyMusicUrl(rawUrl = '') {
  const s = String(rawUrl ?? '').trim();
  if (!s) return { kind: 'unknown' };
  let u;
  try {
    u = new URL(s);
  } catch {
    return { kind: 'unknown' };
  }
  const host = u.hostname.toLowerCase();

  if (host === NE_SHORT_HOST || host.endsWith(`.${NE_SHORT_HOST}`)) {
    return { kind: 'redirect', platformHint: 'netease', url: u.toString() };
  }
  if (isNeteaseOfficialHost(host)) {
    const qId = u.searchParams.get('id');
    if (qId && /^\d+$/.test(qId)) return { kind: 'netease', id: qId, url: u.toString() };
    const hashMatch = /(?:[?&]id=|\/song\/)(\d{4,20})/.exec(`${u.pathname}${u.search}${u.hash}`);
    if (hashMatch) return { kind: 'netease', id: hashMatch[1], url: u.toString() };
  }

  if ((isQqMusicOfficialHost(host) || host === URL_CN_HOST) && (u.pathname.includes('/fcgi-bin/u') || host === URL_CN_HOST)) {
    return { kind: 'redirect', platformHint: 'qq', url: u.toString() };
  }
  if (isQqMusicOfficialHost(host)) {
    const midParam = u.searchParams.get('songmid') || u.searchParams.get('mid');
    if (midParam && /^[0-9A-Za-z]{8,24}$/.test(midParam)) {
      return { kind: 'qq', songMid: midParam, songId: '', url: u.toString() };
    }
    const idParam = u.searchParams.get('songid') || u.searchParams.get('id');
    if (idParam && /^\d{4,20}$/.test(idParam)) {
      return { kind: 'qq', songId: idParam, songMid: '', url: u.toString() };
    }
    const detailMatch = /\/songDetail\/([0-9A-Za-z]{4,24})/.exec(`${u.pathname}${u.hash}`);
    if (detailMatch) {
      const token = detailMatch[1];
      return /^\d+$/.test(token)
        ? { kind: 'qq', songId: token, songMid: '', url: u.toString() }
        : { kind: 'qq', songMid: token, songId: '', url: u.toString() };
    }
    return { kind: 'redirect', platformHint: 'qq', url: u.toString() };
  }

  return { kind: 'unknown' };
}

export function createMusicClient({
  dataDir = resolveDataDir(),
  log = () => {},
  fetchImpl = proxyAwareFetch,
  validateUrlImpl = validateFetchUrl,
} = {}) {
  const stateDir = path.join(dataDir, 'state');
  const credFile = path.join(stateDir, 'music-credentials.json');
  const ncmStateFile = path.join(stateDir, 'ncm-together.json');
  const mediaCacheDir = path.join(stateDir, 'media-cache');

  function loadNcmTogetherFallbackCookie() {
    try {
      if (!fs.existsSync(ncmStateFile)) return '';
      const raw = JSON.parse(fs.readFileSync(ncmStateFile, 'utf8'));
      return normalizeNeteaseCookieInput(raw?.cookie || '');
    } catch {
      return '';
    }
  }

  function loadCredentials() {
    try {
      if (!fs.existsSync(credFile)) {
        return { neteaseCookie: loadNcmTogetherFallbackCookie(), qqMusicCookie: '', updatedAt: 0 };
      }
      const raw = JSON.parse(fs.readFileSync(credFile, 'utf8'));
      return {
        neteaseCookie: normalizeNeteaseCookieInput(raw?.neteaseCookie || '') || loadNcmTogetherFallbackCookie(),
        qqMusicCookie: cleanCookieHeader(raw?.qqMusicCookie || ''),
        updatedAt: Number(raw?.updatedAt) || 0,
      };
    } catch {
      return { neteaseCookie: loadNcmTogetherFallbackCookie(), qqMusicCookie: '', updatedAt: 0 };
    }
  }

  function saveCredentials({ neteaseCookie, qqMusicCookie } = {}) {
    const prev = loadCredentials();
    const next = {
      neteaseCookie: neteaseCookie !== undefined ? normalizeNeteaseCookieInput(neteaseCookie) : prev.neteaseCookie,
      qqMusicCookie: qqMusicCookie !== undefined ? cleanCookieHeader(qqMusicCookie) : prev.qqMusicCookie,
      updatedAt: Date.now(),
    };
    fs.mkdirSync(stateDir, { recursive: true });
    const tmp = `${credFile}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, credFile);
    try { fs.chmodSync(credFile, 0o600); } catch {}
    return getMaskedCredentialStatus();
  }

  function getMaskedCredentialStatus() {
    const c = loadCredentials();
    return {
      hasNeteaseCookie: Boolean(c.neteaseCookie),
      neteaseMasked: maskCookiePreview(c.neteaseCookie, 'MUSIC_U'),
      hasQqMusicCookie: Boolean(c.qqMusicCookie),
      qqMasked: maskCookiePreview(c.qqMusicCookie, 'qm_keyst') || maskCookiePreview(c.qqMusicCookie, 'qqmusic_key') || maskCookiePreview(c.qqMusicCookie),
      updatedAt: c.updatedAt || 0,
    };
  }

  async function musicHttpRequest(targetUrl, {
    method = 'GET',
    headers = {},
    body = undefined,
    attachCookie = false,
    timeoutMs = 14000,
    maxRedirects = 5,
  } = {}) {
    const creds = attachCookie ? loadCredentials() : { neteaseCookie: '', qqMusicCookie: '' };
    let currentUrl = String(targetUrl);
    let currentMethod = method;
    let currentBody = body;

    for (let hop = 0; hop <= maxRedirects; hop++) {
      const { url } = await validateUrlImpl(currentUrl);
      const reqHeaders = {
        'user-agent': DEFAULT_UA,
        accept: 'application/json, text/plain, */*',
        ...headers,
      };
      if (isNeteaseOfficialHost(url.hostname)) {
        reqHeaders.referer = `${NE_ORIGIN}/`;
        reqHeaders.origin = NE_ORIGIN;
        if (!reqHeaders.cookie) {
          if (attachCookie && creds.neteaseCookie) {
            reqHeaders.cookie = creds.neteaseCookie.includes('os=')
              ? creds.neteaseCookie
              : `os=pc; appver=3.0.18.203152; channel=netease; ${creds.neteaseCookie}`;
          } else {
            reqHeaders.cookie = 'os=pc; appver=3.0.18.203152; channel=netease';
          }
        }
      } else if (isQqMusicOfficialHost(url.hostname)) {
        reqHeaders.referer = `${QQ_ORIGIN}/`;
        reqHeaders.origin = QQ_ORIGIN;
        if (attachCookie && creds.qqMusicCookie && !reqHeaders.cookie) {
          reqHeaders.cookie = creds.qqMusicCookie;
        }
      }

      const res = await fetchImpl(url.toString(), {
        method: currentMethod,
        headers: reqHeaders,
        body: currentBody,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });

      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const loc = res.headers.get('location');
        if (!loc) throw new Error(`音乐链接重定向缺少 Location (${res.status})`);
        currentUrl = new URL(loc, url).toString();
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === 'POST')) {
          currentMethod = 'GET';
          currentBody = undefined;
        }
        continue;
      }

      const text = await res.text();
      return {
        ok: res.ok,
        status: res.status,
        finalUrl: url.toString(),
        text,
        json() {
          try { return JSON.parse(text); } catch { return null; }
        },
      };
    }
    throw new Error('音乐链接重定向跳数过多');
  }

  async function resolveShortRedirectTarget(shortUrl) {
    let currentUrl = String(shortUrl);
    for (let hop = 0; hop < 5; hop++) {
      const { url } = await validateUrlImpl(currentUrl);
      const classified = classifyMusicUrl(url.toString());
      if (classified.kind === 'netease' || classified.kind === 'qq') {
        return classified;
      }
      const res = await fetchImpl(url.toString(), {
        method: 'GET',
        headers: { 'user-agent': DEFAULT_UA },
        redirect: 'manual',
        signal: AbortSignal.timeout(9000),
      });
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const loc = res.headers.get('location');
        if (!loc) break;
        const nextUrl = new URL(loc, url).toString();
        const nextClass = classifyMusicUrl(nextUrl);
        if (nextClass.kind === 'netease' || nextClass.kind === 'qq') {
          return nextClass;
        }
        currentUrl = nextUrl;
        continue;
      }
      const html = (await res.text()).slice(0, 60000);
      const midInHtml = /"songmid"\s*:\s*"([0-9A-Za-z]{10,20})"/.exec(html)
        || /songDetail\/([0-9A-Za-z]{10,20})/.exec(html);
      if (midInHtml) return { kind: 'qq', songMid: midInHtml[1], songId: '', url: url.toString() };
      const neInHtml = /\/(?:#\/)?song\?id=(\d{4,20})/.exec(html);
      if (neInHtml) return { kind: 'netease', id: neInHtml[1], url: url.toString() };
      break;
    }
    return { kind: 'unknown' };
  }

  // ── 网易云音乐：详情 / 歌词 / 热评 / 音源 / 搜索 ──────────────────────────
  async function fetchNeteaseSongDetail(songId) {
    const idNum = Number(songId);
    const form = new URLSearchParams({
      c: JSON.stringify([{ id: idNum }]),
      ids: JSON.stringify([idNum]),
    });
    const r = await musicHttpRequest(`${NE_ORIGIN}/api/v3/song/detail`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      attachCookie: true,
    });
    let song = r.json()?.songs?.[0];
    if (!song) {
      const r2 = await musicHttpRequest(`${NE_ORIGIN}/api/song/detail/?id=${encodeURIComponent(songId)}&ids=%5B${encodeURIComponent(songId)}%5D`, {
        attachCookie: true,
      });
      song = r2.json()?.songs?.[0];
    }
    if (!song) throw new Error(`未找到网易云音乐曲目 (id=${songId})`);
    const artistsList = Array.isArray(song.ar) ? song.ar : (Array.isArray(song.artists) ? song.artists : []);
    const albumObj = song.al || song.album || {};
    const durationMs = Number(song.dt ?? song.duration ?? 0);
    const fee = Number(song.fee ?? 0);
    return {
      platform: 'netease',
      platformName: '网易云音乐',
      id: String(song.id || songId),
      songId: String(song.id || songId),
      songMid: '',
      title: sanitizeUntrustedText(song.name || '未知歌曲'),
      artists: artistsList.map((a) => sanitizeUntrustedText(a?.name || '')).filter(Boolean).join(' / ') || '未知歌手',
      album: sanitizeUntrustedText(albumObj?.name || ''),
      durationSec: durationMs > 0 ? Math.round(durationMs / 1000) : 0,
      coverUrl: albumObj?.picUrl ? `${upgradeToHttps(albumObj.picUrl)}?param=300y300` : '',
      isVip: fee === 1 || fee === 4,
      fee,
      shareUrl: `${NE_ORIGIN}/#/song?id=${song.id || songId}`,
    };
  }

  async function fetchNeteaseLyrics(songId, durationSec = 0, maxLines = 120) {
    try {
      const r = await musicHttpRequest(`${NE_ORIGIN}/api/song/lyric?id=${encodeURIComponent(songId)}&lv=1&tv=1`, {
        attachCookie: false,
      });
      const data = r.json() || {};
      if (data.nolyric || data.pureMusic) {
        return {
          hasLyrics: false,
          pureMusic: true,
          hasTranslation: false,
          totalLines: 0,
          truncated: false,
          firstVocalSec: 0,
          suggestedStartSec: durationSec >= 90 ? 30 : 0,
          lines: ['[纯音乐 / 无歌词曲目，请直接通过音频文件欣赏旋律与编曲]'],
        };
      }
      return parseBilingualLyrics(data?.lrc?.lyric || '', data?.tlyric?.lyric || '', { maxLines, durationSec });
    } catch {
      return { hasLyrics: false, hasTranslation: false, totalLines: 0, truncated: false, firstVocalSec: 0, suggestedStartSec: 0, lines: [] };
    }
  }

  async function fetchNeteaseHotComments(songId, limit = 6) {
    try {
      const r = await musicHttpRequest(`${NE_ORIGIN}/api/v1/resource/comments/R_SO_4_${encodeURIComponent(songId)}?limit=${limit}&offset=0`, {
        attachCookie: false,
      });
      const data = r.json() || {};
      const list = Array.isArray(data.hotComments) && data.hotComments.length > 0
        ? data.hotComments
        : (Array.isArray(data.comments) ? data.comments : []);
      return list.slice(0, limit).map((c) => ({
        user: sanitizeUntrustedText(c?.user?.nickname || '云村网友').slice(0, 32),
        likes: Number(c?.likedCount) || 0,
        content: sanitizeUntrustedText(c?.content || '').slice(0, 180),
      })).filter((c) => c.content);
    } catch {
      return [];
    }
  }

  async function resolveNeteaseAudioStream(songId) {
    try {
      const form = new URLSearchParams({
        ids: JSON.stringify([Number(songId)]),
        level: 'standard',
        encodeType: 'mp3',
      });
      const r = await musicHttpRequest(`${NE_IF3_ORIGIN}/api/song/enhance/player/url/v1`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
        attachCookie: true,
      });
      const item = r.json()?.data?.[0];
      if (item?.url && /^https?:\/\//i.test(item.url)) {
        const trial = item.freeTrialInfo && typeof item.freeTrialInfo === 'object'
          ? { startSec: Number(item.freeTrialInfo.start) || 0, endSec: Number(item.freeTrialInfo.end) || 0 }
          : null;
        return {
          url: upgradeToHttps(item.url),
          isTrialClip: Boolean(trial),
          trialInfo: trial,
          br: Number(item.br) || 0,
        };
      }
    } catch {}
    return {
      url: `${NE_ORIGIN}/song/media/outer/url?id=${encodeURIComponent(songId)}.mp3`,
      isTrialClip: false,
      trialInfo: null,
      br: 0,
    };
  }

  function mapNeteaseSearchItem(s) {
    const ar = Array.isArray(s?.ar) ? s.ar : (Array.isArray(s?.artists) ? s.artists : []);
    const al = s?.al || s?.album || {};
    const fee = Number(s?.fee ?? 0);
    const id = String(s?.id || '');
    const aliases = [];
    for (const arr of [s?.alia, s?.alias, s?.tns, s?.transNames]) {
      if (Array.isArray(arr)) aliases.push(...arr.filter(Boolean));
    }
    for (const a of ar) {
      for (const arr of [a?.alias, a?.alia, a?.tns, a?.transNames]) {
        if (Array.isArray(arr)) aliases.push(...arr.filter(Boolean));
      }
    }
    return {
      platform: 'netease',
      platformName: '网易云音乐',
      id,
      songId: id,
      songMid: '',
      title: sanitizeUntrustedText(s?.name || ''),
      artists: ar.map((a) => sanitizeUntrustedText(a?.name || '')).filter(Boolean).join(' / ') || '未知歌手',
      album: sanitizeUntrustedText(al?.name || ''),
      durationSec: Math.round((Number(s?.dt ?? s?.duration ?? 0)) / 1000),
      isVip: fee === 1 || fee === 4,
      coverUrl: al?.picUrl ? `${upgradeToHttps(al.picUrl)}?param=300y300` : '',
      shareUrl: `${NE_ORIGIN}/#/song?id=${id}`,
      aliases,
    };
  }

  async function searchNeteaseSongs(query, limit = 6) {
    const q = String(query || '').trim();
    if (!q) return [];
    const cap = Math.min(15, Math.max(1, Number(limit) || 6));
    const fetchLimit = Math.min(20, Math.max(8, cap * 2));
    const creds = loadCredentials();
    const csrfMatch = /(?:^|;\s*)__csrf=([^;]+)/.exec(creds.neteaseCookie || '');
    const csrf = csrfMatch ? csrfMatch[1] : '';

    const queryNeteasePass = async (searchKeyword, rankQuery, requirePrimaryTitleHit = false) => {
      const { tokens: fullTokens } = normalizeMusicQueryTokens(rankQuery);
      const primaryTok = fullTokens[0] || '';
      const attempts = [
        { url: `${NE_ORIGIN}/weapi/cloudsearch/get/web?csrf_token=${encodeURIComponent(csrf)}`, weapi: true, attachCookie: true },
        { url: `${NE_ORIGIN}/weapi/search/get?csrf_token=${encodeURIComponent(csrf)}`, weapi: true, attachCookie: true },
        ...(creds.neteaseCookie ? [
          { url: `${NE_ORIGIN}/weapi/cloudsearch/get/web?csrf_token=`, weapi: true, attachCookie: false },
          { url: `${NE_ORIGIN}/weapi/search/get?csrf_token=`, weapi: true, attachCookie: false },
        ] : []),
        { url: `${NE_ORIGIN}/api/search/get`, weapi: false, attachCookie: true },
        { url: `${NE_ORIGIN}/api/cloudsearch/pc`, weapi: false, attachCookie: true },
      ];
      for (const att of attempts) {
        try {
          const bodyStr = att.weapi
            ? new URLSearchParams(encryptWeapi({
              s: searchKeyword,
              type: 1,
              offset: 0,
              limit: fetchLimit,
              total: true,
              csrf_token: att.attachCookie ? csrf : '',
            })).toString()
            : new URLSearchParams({
              s: searchKeyword,
              type: '1',
              offset: '0',
              limit: String(fetchLimit),
              total: 'true',
            }).toString();
          const r = await musicHttpRequest(att.url, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: bodyStr,
            attachCookie: att.attachCookie,
          });
          const parsed = r.json();
          const code = Number(parsed?.code ?? 200);
          if (code && code !== 200) continue;
          const rawSongs = Array.isArray(parsed?.result?.songs) ? parsed.result.songs : [];
          if (!rawSongs.length || isNeteaseDecoySongList(rawSongs, rankQuery)) continue;
          let mapped = rawSongs.map(mapNeteaseSearchItem).filter((s) => s.id && s.title);
          if (requirePrimaryTitleHit && primaryTok) {
            mapped = mapped.filter((item) => {
              const t = normalizeMusicQueryTokens(`${item.title} ${(item.aliases || []).join(' ')}`);
              return t.normFull.includes(primaryTok) || t.compactFull.includes(primaryTok);
            });
          }
          const ranked = filterAndRankMusicCandidates(mapped, rankQuery, cap)
            .map(({ aliases, ...clean }) => clean);
          if (ranked.length > 0) return ranked;
        } catch {}
      }
      return [];
    };

    const direct = await queryNeteasePass(q, q, false);
    if (direct.length > 0) return direct;

    const { tokens } = normalizeMusicQueryTokens(q);
    if (tokens.length >= 2) {
      const nonCjkPhrase = tokens.filter((t) => /^[a-z0-9]+$/i.test(t)).join(' ');
      const primaryCandidate = nonCjkPhrase.length >= 2
        ? nonCjkPhrase
        : (tokens[0].length >= 2 ? tokens[0] : tokens.reduce((a, b) => (b.length > a.length ? b : a), tokens[0]));
      if (primaryCandidate && primaryCandidate !== q.toLowerCase()) {
        const relaxed = await queryNeteasePass(primaryCandidate, q, true);
        if (relaxed.length > 0) return relaxed;
      }
    }
    return [];
  }

  // ── QQ 音乐：详情 / 歌词 / 热评 / 音源 / 搜索 ─────────────────────────────
  function extractQqMusicCookieUin() {
    const c = loadCredentials().qqMusicCookie;
    const m = /\buin=o?(\d{4,15})/i.exec(c);
    return m ? m[1] : '0';
  }

  async function fetchQqSongDetail({ songMid = '', songId = '' } = {}) {
    const param = {};
    if (songMid) param.song_mid = String(songMid);
    if (songId && /^\d+$/.test(String(songId))) param.song_id = Number(songId);
    const payload = {
      comm: { ct: 24, cv: 0 },
      songinfo: {
        module: 'music.pf_song_detail_svr',
        method: 'get_song_detail_yqq',
        param,
      },
    };
    const r = await musicHttpRequest(`${QQ_U_ORIGIN}/cgi-bin/musicu.fcg`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      attachCookie: true,
    });
    const track = r.json()?.songinfo?.data?.track_info;
    if (!track || (!track.mid && !track.id)) {
      throw new Error(`未找到 QQ 音乐曲目 (${songMid || songId})`);
    }
    const mid = String(track.mid || songMid || '');
    const numId = track.id ? String(track.id) : String(songId || '');
    const singers = Array.isArray(track.singer) ? track.singer : [];
    const albumMid = String(track.album?.mid || '').trim();
    return {
      platform: 'qq',
      platformName: 'QQ音乐',
      id: mid || numId,
      songId: numId,
      songMid: mid,
      title: sanitizeUntrustedText(track.name || track.title || '未知歌曲'),
      artists: singers.map((s) => sanitizeUntrustedText(s?.name || '')).filter(Boolean).join(' / ') || '未知歌手',
      album: sanitizeUntrustedText(track.album?.name || ''),
      durationSec: Number(track.interval) || 0,
      coverUrl: albumMid ? `${QQ_GTIMG_ORIGIN}/music/photo_new/T002R300x300M000${albumMid}.jpg` : '',
      isVip: Boolean(track.pay?.pay_play === 1),
      shareUrl: mid ? `${QQ_ORIGIN}/n/ryqq/songDetail/${mid}` : `${QQ_I_ORIGIN}/v8/playsong.html?songid=${numId}`,
    };
  }

  async function fetchQqLyrics(songMid, durationSec = 0, maxLines = 120) {
    if (!songMid) return { hasLyrics: false, hasTranslation: false, totalLines: 0, truncated: false, firstVocalSec: 0, suggestedStartSec: 0, lines: [] };
    try {
      const q = new URLSearchParams({
        songmid: String(songMid),
        format: 'json',
        nobase64: '0',
        g_tk: '5381',
      });
      const r = await musicHttpRequest(`${QQ_C_ORIGIN}/lyric/fcgi-bin/fcg_query_lyric_new.fcg?${q.toString()}`, {
        attachCookie: true,
      });
      let text = r.text.trim();
      const cbMatch = /^[A-Za-z0-9_]+\(([\s\S]+)\)\s*;?$/.exec(text);
      if (cbMatch) text = cbMatch[1];
      const data = JSON.parse(text);
      const rawLrc = data?.lyric ? Buffer.from(String(data.lyric), 'base64').toString('utf8') : '';
      const rawTrans = data?.trans ? Buffer.from(String(data.trans), 'base64').toString('utf8') : '';
      return parseBilingualLyrics(rawLrc, rawTrans, { maxLines, durationSec });
    } catch {
      return { hasLyrics: false, hasTranslation: false, totalLines: 0, truncated: false, firstVocalSec: 0, suggestedStartSec: 0, lines: [] };
    }
  }

  async function fetchQqHotComments(songId, limit = 6) {
    if (!songId || !/^\d+$/.test(String(songId))) return [];
    try {
      const payload = {
        comm: { ct: 24, cv: 0 },
        comment: {
          module: 'music.globalComment.CommentRead',
          method: 'GetHotCommentList',
          param: {
            BizType: 1,
            BizId: String(songId),
            PageSize: limit,
            PageNum: 0,
            WithHot: 1,
          },
        },
      };
      const r = await musicHttpRequest(`${QQ_U_ORIGIN}/cgi-bin/musicu.fcg`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        attachCookie: false,
      });
      const list = r.json()?.comment?.data?.CommentList?.Comments || [];
      return (Array.isArray(list) ? list : []).slice(0, limit).map((c) => ({
        user: sanitizeUntrustedText(c?.Nick || 'QQ音乐听众').slice(0, 32),
        likes: Number(c?.PraiseNum) || 0,
        content: sanitizeUntrustedText(c?.Content || '').slice(0, 180),
      })).filter((c) => c.content);
    } catch {
      return [];
    }
  }

  async function resolveQqAudioStream(songMid) {
    if (!songMid) return { url: '', isTrialClip: false, trialInfo: null };
    try {
      const uin = extractQqMusicCookieUin();
      const guid = String(1000000000 + Math.floor(Math.random() * 8999999999));
      const payload = {
        req_0: {
          module: 'vkey.GetVkeyServer',
          method: 'CgiGetVkey',
          param: {
            guid,
            songmid: [String(songMid)],
            songtype: [0],
            uin,
            loginflag: 1,
            platform: '20',
          },
        },
        comm: { uin: Number(uin) || 0, format: 'json', ct: 24, cv: 0 },
      };
      const r = await musicHttpRequest(`${QQ_U_ORIGIN}/cgi-bin/musicu.fcg`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        attachCookie: true,
      });
      const data = r.json()?.req_0?.data;
      const purl = data?.midurlinfo?.[0]?.purl;
      if (purl) {
        const sip = (Array.isArray(data?.sip) && data.sip.find((s) => /^https?:\/\//i.test(s))) || `${QQ_STREAM_ORIGIN}/`;
        const base = upgradeToHttps(sip).replace(/\/+$/, '');
        return {
          url: `${base}/${String(purl).replace(/^\/+/, '')}`,
          isTrialClip: false,
          trialInfo: null,
        };
      }
    } catch {}
    return { url: '', isTrialClip: false, trialInfo: null };
  }

  async function searchQqSongs(query, limit = 6) {
    const payload = {
      comm: { ct: 24, cv: 0 },
      req: {
        module: 'music.search.SearchCgiService',
        method: 'DoSearchForQQMusicDesktop',
        param: {
          search_type: 0,
          query: String(query || '').trim(),
          page_num: 1,
          num_per_page: Math.min(15, Math.max(1, limit)),
        },
      },
    };
    const r = await musicHttpRequest(`${QQ_U_ORIGIN}/cgi-bin/musicu.fcg`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      attachCookie: true,
    });
    const list = r.json()?.req?.data?.body?.song?.list || [];
    return (Array.isArray(list) ? list : []).slice(0, limit).map((s) => {
      const mid = String(s.mid || s.songmid || '');
      const numId = s.id ? String(s.id) : String(s.songid || '');
      const singers = Array.isArray(s.singer) ? s.singer : [];
      const albumMid = String(s.album?.mid || s.albummid || '').trim();
      return {
        platform: 'qq',
        platformName: 'QQ音乐',
        id: mid || numId,
        songId: numId,
        songMid: mid,
        title: sanitizeUntrustedText(s.name || s.title || s.songname || ''),
        artists: singers.map((x) => sanitizeUntrustedText(x?.name || '')).filter(Boolean).join(' / ') || '未知歌手',
        album: sanitizeUntrustedText(s.album?.name || s.albumname || ''),
        durationSec: Number(s.interval) || 0,
        isVip: Boolean(s.pay?.pay_play === 1 || s.pay?.payplay === 1),
        coverUrl: albumMid ? `${QQ_GTIMG_ORIGIN}/music/photo_new/T002R300x300M000${albumMid}.jpg` : '',
        shareUrl: mid ? `${QQ_ORIGIN}/n/ryqq/songDetail/${mid}` : `${QQ_I_ORIGIN}/v8/playsong.html?songid=${numId}`,
      };
    }).filter((s) => (s.songMid || s.songId) && s.title);
  }

  async function searchMusic(query, { platform = 'auto', limit = 6 } = {}) {
    const q = String(query ?? '').trim();
    if (!q) throw new Error('搜歌关键词不能为空');
    const cleanLimit = Math.min(12, Math.max(1, Math.round(Number(limit) || 6)));
    const plat = String(platform || 'auto').toLowerCase();

    if (plat === 'netease' || plat === '163') {
      const items = await searchNeteaseSongs(q, cleanLimit);
      return { ok: true, query: q, platform: 'netease', items };
    }
    if (plat === 'qq') {
      const rawQq = await searchQqSongs(q, Math.max(cleanLimit, 8));
      const items = filterAndRankMusicCandidates(rawQq, q, cleanLimit);
      return { ok: true, query: q, platform: 'qq', items };
    }

    const perPlatLimit = Math.max(5, Math.ceil(cleanLimit / 2) + 2);
    const [neRes, qqRes] = await Promise.allSettled([
      searchNeteaseSongs(q, perPlatLimit),
      searchQqSongs(q, perPlatLimit),
    ]);
    const neItems = neRes.status === 'fulfilled' ? neRes.value : [];
    const qqItems = qqRes.status === 'fulfilled' ? filterAndRankMusicCandidates(qqRes.value, q, perPlatLimit) : [];
    const merged = [];
    const maxLen = Math.max(neItems.length, qqItems.length);
    for (let i = 0; i < maxLen; i++) {
      if (neItems[i]) merged.push(neItems[i]);
      if (qqItems[i]) merged.push(qqItems[i]);
    }
    const ranked = merged
      .map((item) => ({ item, rel: scoreMusicCandidateRelevance(item, q) }))
      .filter((x) => x.rel > 0)
      .sort((a, b) => {
        if (Math.abs(b.rel - a.rel) > 5) return b.rel - a.rel;
        if (Boolean(a.item.isVip) !== Boolean(b.item.isVip)) return a.item.isVip ? 1 : -1;
        return b.rel - a.rel;
      })
      .slice(0, cleanLimit)
      .map((x) => x.item);
    return {
      ok: true,
      query: q,
      platform: 'auto',
      items: ranked,
    };
  }

  async function tryDownloadValidAudio(streamUrl) {
    if (!streamUrl) return null;
    try {
      const fetched = await safeFetchBuffer(streamUrl, MAX_RAW_AUDIO_BYTES, { requireImage: false });
      if (!fetched?.buffer || fetched.buffer.length < 2048) return null;
      const ext = detectAudioFormat(fetched.buffer);
      if (!ext) return null;
      return { buffer: fetched.buffer, ext, finalUrl: fetched.url };
    } catch {
      return null;
    }
  }

  async function listenMusic(targetInput, {
    audioUrl = '',
    startSec = undefined,
    clipSec = 0,
    includeCover = true,
    includeComments = true,
    maxLyricLines = 300,
    preferPlatform = 'auto',
  } = {}) {
    let effectiveTarget = String(targetInput ?? '').trim();
    let effectiveAudioUrl = String(audioUrl ?? '').trim();
    const isSessionKeyTarget = /^(?:(?:qq|wechat):)?(?:private|group):[^\s]+$/i.test(effectiveTarget);
    if ((isSessionKeyTarget || !effectiveTarget) && effectiveAudioUrl) {
      effectiveTarget = effectiveAudioUrl;
      effectiveAudioUrl = '';
    } else if (isSessionKeyTarget) {
      throw new Error('target 参数应填写歌曲链接、分享卡片、歌曲 ID 或歌名，而不是 QQ/微信会话 key');
    }
    let parsed = extractMusicTargetFromInput(effectiveTarget);
    const cardAudioUrl = String(effectiveAudioUrl || parsed.embeddedAudioUrl || '').trim();

    if (parsed.kind === 'empty') {
      throw new Error('请传入音乐链接、分享卡片文本、歌曲 ID 或歌名关键词');
    }
    if (parsed.kind === 'redirect') {
      const resolved = await resolveShortRedirectTarget(parsed.url);
      if (resolved.kind === 'netease' || resolved.kind === 'qq') {
        parsed = { ...resolved, embeddedAudioUrl: cardAudioUrl };
      } else {
        throw new Error(`无法从短链解析出歌曲 ID：${parsed.url}`);
      }
    }
    if (parsed.kind === 'search') {
      const searchRes = await searchMusic(parsed.query, { platform: preferPlatform, limit: 4 });
      const best = searchRes.items?.[0];
      if (!best) throw new Error(`未搜索到匹配歌曲：${parsed.query}`);
      parsed = best.platform === 'qq'
        ? { kind: 'qq', songMid: best.songMid, songId: best.songId }
        : { kind: 'netease', id: best.id };
    }

    let song;
    let lyrics;
    let hotComments = [];
    let apiStream = { url: '', isTrialClip: false, trialInfo: null };

    if (parsed.kind === 'netease') {
      song = await fetchNeteaseSongDetail(parsed.id);
      const [lrcRes, cmRes, stRes] = await Promise.all([
        fetchNeteaseLyrics(song.id, song.durationSec, maxLyricLines),
        includeComments ? fetchNeteaseHotComments(song.id, 6) : Promise.resolve([]),
        resolveNeteaseAudioStream(song.id),
      ]);
      lyrics = lrcRes;
      hotComments = cmRes;
      apiStream = stRes;
    } else if (parsed.kind === 'qq') {
      song = await fetchQqSongDetail({ songMid: parsed.songMid, songId: parsed.songId });
      const [lrcRes, cmRes, stRes] = await Promise.all([
        fetchQqLyrics(song.songMid, song.durationSec, maxLyricLines),
        includeComments ? fetchQqHotComments(song.songId, 6) : Promise.resolve([]),
        resolveQqAudioStream(song.songMid),
      ]);
      lyrics = lrcRes;
      hotComments = cmRes;
      apiStream = stRes;
    } else {
      throw new Error('暂不支持该音乐链接格式（目前支持网易云音乐与 QQ 音乐）');
    }

    let downloaded = null;
    let audioSourceKind = '';
    if (cardAudioUrl) {
      downloaded = await tryDownloadValidAudio(cardAudioUrl);
      if (downloaded) audioSourceKind = 'card_direct_stream';
    }
    if (!downloaded && apiStream.url) {
      downloaded = await tryDownloadValidAudio(apiStream.url);
      if (downloaded) audioSourceKind = apiStream.isTrialClip ? 'platform_trial_clip' : 'platform_stream';
    }

    const cleanClipSec = normalizeMusicClipSec(clipSec, 0);
    const isUnlimitedTrack = cleanClipSec === 0;
    const hasExplicitStart = startSec !== undefined && startSec !== null && startSec !== '' && Number.isFinite(Number(startSec));
    const desiredStartSec = hasExplicitStart
      ? Math.max(0, Number(startSec))
      : ((isUnlimitedTrack || audioSourceKind === 'platform_trial_clip') ? 0 : (lyrics?.suggestedStartSec || 0));

    let audioPayload = {
      available: false,
      status: song.isVip ? 'vip_locked_lyrics_only' : 'unavailable_lyrics_only',
      sourceKind: 'none',
      isTrialClip: false,
      fullTrack: false,
      trialInfo: null,
      filePath: '',
      mimeType: '',
      bytes: 0,
      startSec: 0,
      clipSec: 0,
      requestedClipSec: cleanClipSec,
      streamUrl: cardAudioUrl || apiStream.url || '',
      note: song.isVip
        ? '该曲目受平台 VIP / 版权保护且当前未获取到可播放音轨（可在控制台配置对应平台 Cookie 解锁）。请仅依据完整歌词、封面与热评自然交流，不要假装听到了编曲或歌手唱腔细节。'
        : '当前未能拉取到该曲目的音频流，请依据完整歌词、专辑信息与热评交流。',
    };

    if (downloaded) {
      const prep = await prepareNativeAudioFile({
        buffer: downloaded.buffer,
        cacheDir: mediaCacheDir,
        startSec: desiredStartSec,
        maxSeconds: cleanClipSec,
        maxBytes: MAX_NATIVE_CLIP_BYTES,
      });
      if (prep.ok && prep.filePath) {
        const appliedStart = prep.startSecApplied ?? desiredStartSec;
        const isTrial = audioSourceKind === 'platform_trial_clip';
        const fullTrack = isUnlimitedTrack && !isTrial;
        const effectiveClipSec = isUnlimitedTrack
          ? (isTrial ? 30 : Math.max(0, (Number(song.durationSec) || 0) - Math.round(appliedStart)))
          : cleanClipSec;
        const durationDesc = fullTrack
          ? `从 ${formatDurationMmSs(appliedStart)} 起完整收听整首原声音轨${song.durationFormatted ? `（全曲 ${song.durationFormatted}）` : ''}`
          : `从 ${formatDurationMmSs(appliedStart)} 起截取约 ${effectiveClipSec} 秒${isTrial ? '官方高潮试听片段' : '音轨'}`;
        audioPayload = {
          available: true,
          status: isTrial ? 'ready_trial_clip' : 'ready_audio',
          sourceKind: audioSourceKind,
          isTrialClip: isTrial,
          fullTrack,
          trialInfo: apiStream.trialInfo,
          filePath: prep.filePath,
          mimeType: prep.mimeType || 'audio/mpeg',
          bytes: prep.bytes || 0,
          startSec: appliedStart,
          clipSec: effectiveClipSec,
          requestedClipSec: cleanClipSec,
          streamUrl: downloaded.finalUrl || cardAudioUrl || apiStream.url || '',
          note: `原声音轨已准备就绪（${durationDesc}）。请立即调用内置 read_file(Path="${prep.filePath}") 原生收听旋律、乐器编曲、节奏与人声情绪！`,
        };
      } else {
        log(`[music] ${song.platform}:${song.id} 音频转码失败: ${prep.error}`);
      }
    }

    let cover = null;
    if (includeCover && song.coverUrl) {
      try {
        const cov = await safeFetchBuffer(song.coverUrl, MAX_COVER_BYTES, { requireImage: true });
        if (cov?.buffer && looksLikeImageBuffer(cov.buffer)) {
          const isPng = cov.buffer[0] === 0x89 && cov.buffer[1] === 0x50;
          const isWebp = cov.buffer[0] === 0x52 && cov.buffer[1] === 0x49;
          cover = {
            mimeType: isPng ? 'image/png' : (isWebp ? 'image/webp' : 'image/jpeg'),
            bytes: cov.buffer.length,
            base64: cov.buffer.toString('base64'),
          };
        }
      } catch {}
    }

    return {
      ok: true,
      song: {
        ...song,
        durationFormatted: formatDurationMmSs(song.durationSec),
      },
      audio: audioPayload,
      lyrics,
      hotComments,
      cover,
    };
  }

  async function resolveSongForShare(targetOrQuery, { platform = 'auto' } = {}) {
    let parsed = extractMusicTargetFromInput(targetOrQuery);
    if (parsed.kind === 'empty') throw new Error('请提供要分享的歌曲名称、链接或 ID');
    if (parsed.kind === 'redirect') {
      parsed = await resolveShortRedirectTarget(parsed.url);
    }
    let song;
    if (parsed.kind === 'netease') {
      song = await fetchNeteaseSongDetail(parsed.id);
    } else if (parsed.kind === 'qq') {
      song = await fetchQqSongDetail({ songMid: parsed.songMid, songId: parsed.songId });
    } else {
      const searchRes = await searchMusic(parsed.query || String(targetOrQuery), { platform, limit: 5 });
      const candidate = searchRes.items?.[0];
      if (!candidate) throw new Error(`未搜到可分享的歌曲：${targetOrQuery}`);
      song = candidate.platform === 'qq'
        ? await fetchQqSongDetail({ songMid: candidate.songMid, songId: candidate.songId }).catch(() => candidate)
        : await fetchNeteaseSongDetail(candidate.id).catch(() => candidate);
    }
    let audioStreamUrl = '';
    try {
      const st = song.platform === 'qq'
        ? await resolveQqAudioStream(song.songMid)
        : await resolveNeteaseAudioStream(song.id);
      audioStreamUrl = st?.url || '';
    } catch {}
    return { ...song, audioStreamUrl };
  }

  return {
    loadCredentials,
    saveCredentials,
    getMaskedCredentialStatus,
    searchMusic,
    listenMusic,
    resolveSongForShare,
  };
}
