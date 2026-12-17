/**
 * 网易云音乐「一起听」+ 歌曲链接高潮试听 + Windows 进程启动钩子核心模块 (src/ncm-together.js)
 *
 * 1. 纯 Node.js 原生 crypto 实现网易云 weapi 加密，零外部依赖
 * 2. 独立小号二维码扫码登录 + Cookie 持久化（严禁使用主号）
 * 3. 一起听建房 / 粘贴链接进房 / 25s 心跳保活 / 毫秒级进度本地平滑推算 / 推歌切歌
 * 4. Song ID 永久「听感卡片」缓存：听过的歌只读当前秒数与对应歌词，绝不重复听音频烧 Token
 * 5. 网易云歌曲链接（含 163cn.tv 短链）自动解析 -> 未缓存则拉取高潮附近 30 秒音频供模型 read_file 听
 * 6. Windows WMI 事件钩子：平时 0 轮询 0 日志；仅在 cloudmusic.exe 启动瞬间触发客观事实唤醒，
 *    并仅在运行期间启动 10 秒存活检测（进程关闭即停，支持联动自动停止听歌）
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto, { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { resolveFfmpeg } from './voice-core.js';

export function buildNcmWmiWatcherScript({ exeName = 'cloudmusic.exe', dirLower = '' } = {}) {
  const safeExe = String(exeName || '').replace(/[^a-zA-Z0-9._-]/g, '') || 'cloudmusic.exe';
  const safeDir = String(dirLower || '').replace(/'/g, "''");
  const emitStmt = safeDir
    ? `$ep = [string]$ev.TargetInstance.ExecutablePath; if (-not $ep -or $ep.ToLower().StartsWith('${safeDir}')) { [Console]::Out.WriteLine("NCM_STARTED"); [Console]::Out.Flush(); }`
    : '[Console]::Out.WriteLine("NCM_STARTED"); [Console]::Out.Flush();';
  return [
    '$ErrorActionPreference = "Stop";',
    '$w = $null;',
    '$failCount = 0;',
    'try {',
    `  $q = New-Object System.Management.WqlEventQuery("SELECT * FROM __InstanceCreationEvent WITHIN 3 WHERE TargetInstance ISA 'Win32_Process' AND TargetInstance.Name = '${safeExe}'");`,
    '  $w = New-Object System.Management.ManagementEventWatcher($q);',
    '  while ($true) {',
    '    try {',
    '      $ev = $w.WaitForNextEvent();',
    '      $failCount = 0;',
    `      if ($ev) { ${emitStmt} }`,
    '    } catch {',
    '      $failCount++;',
    '      $msg = [string]$_.Exception.Message;',
    '      [Console]::Error.WriteLine("NCM_WMI_ERR:" + $msg);',
    '      [Console]::Error.Flush();',
    "      if ($failCount -ge 3 -or $msg -match 'Quota violation|0x80041032|Access denied|Invalid namespace|Initialization failure') {",
    '        exit 22;',
    '      }',
    '      Start-Sleep -Seconds (5 * $failCount);',
    '    }',
    '  }',
    '} catch {',
    '  [Console]::Error.WriteLine("NCM_WMI_ERR:" + [string]$_.Exception.Message);',
    '  [Console]::Error.Flush();',
    '  exit 22;',
    '} finally {',
    '  if ($w -ne $null) {',
    '    try { $w.Stop() } catch {}',
    '    try { $w.Dispose() } catch {}',
    '  }',
    '}',
  ].join(' ');
}

function getBeijingTimeParts(ts = Date.now()) {
  const bj = new Date(Number(ts) + 8 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  const h = pad(bj.getUTCHours());
  const m = pad(bj.getUTCMinutes());
  return {
    hhmm: `${h}:${m}`,
    full: `${bj.getUTCFullYear()}-${pad(bj.getUTCMonth() + 1)}-${pad(bj.getUTCDate())} ${h}:${m}`,
  };
}

const WEAPI_PRESET_KEY = Buffer.from('0CoJUm6Qyw8W8jud', 'utf8');
const WEAPI_IV = Buffer.from('0102030405060708', 'utf8');
const WEAPI_BASE62 = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const WEAPI_RSA_PUBKEY = [
  '-----BEGIN PUBLIC KEY-----',
  'MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDgtQn2JZ34ZC28NWYpAUd98iZ3',
  '7BUrX/aKzmFbt7clFSs6sXqHauqKWqdtLkF2KexO40H1YTX8z2lSgBBOAxLsvakl',
  'V8k4cBFK9snQXE9/DDaFt6Rr7iVZMldczhC0JNgTz+SHXT6CBHuX3e9SdB1Ua44o',
  'ncaTWz7OBGLbCiK45wIDAQAB',
  '-----END PUBLIC KEY-----',
].join('\n');

const NCM_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

export const DEFAULT_NCM_CONFIG = {
  enabled: true,
  clientPath: '',
  processHookEnabled: true,
  autoStopOnClientExit: true,
  autoReactOnLink: true,
  notifyOnSoloOpen: true,
  soloOpenCooldownMin: 30,
  trackChangeDebounceSec: 15,
  listenClipSec: 0,
};

function normalizeListenClipSec(val, fallback = 0) {
  if (val === '' || val === null || val === undefined) return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  const rounded = Math.round(n);
  if (rounded <= 0) return 0;
  return Math.min(1800, Math.max(15, rounded));
}

export function normalizeNcmConfig(raw = {}, fallback = DEFAULT_NCM_CONFIG) {
  const base = fallback && typeof fallback === 'object' ? fallback : DEFAULT_NCM_CONFIG;
  const src = raw && typeof raw === 'object' ? raw : {};
  const clamp = (v, fb, lo, hi) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : fb;
  };
  const clientPath = src.clientPath !== undefined
    ? String(src.clientPath ?? '').trim().slice(0, 260)
    : String(base.clientPath ?? '').trim().slice(0, 260);
  return {
    enabled: src.enabled !== undefined ? src.enabled === true : (base.enabled !== false),
    clientPath,
    processHookEnabled: src.processHookEnabled !== undefined ? src.processHookEnabled === true : (base.processHookEnabled !== false),
    autoStopOnClientExit: src.autoStopOnClientExit !== undefined ? src.autoStopOnClientExit === true : (base.autoStopOnClientExit !== false),
    autoReactOnLink: src.autoReactOnLink !== undefined ? src.autoReactOnLink === true : (base.autoReactOnLink !== false),
    notifyOnSoloOpen: src.notifyOnSoloOpen !== undefined ? src.notifyOnSoloOpen === true : (base.notifyOnSoloOpen !== false),
    soloOpenCooldownMin: clamp(src.soloOpenCooldownMin, base.soloOpenCooldownMin ?? 30, 1, 720),
    trackChangeDebounceSec: clamp(src.trackChangeDebounceSec, base.trackChangeDebounceSec ?? 15, 3, 120),
    listenClipSec: normalizeListenClipSec(src.listenClipSec, normalizeListenClipSec(base.listenClipSec, 0)),
  };
}

function aesEncryptCbcBase64(text, keyBuf) {
  const cipher = crypto.createCipheriv('aes-128-cbc', keyBuf, WEAPI_IV);
  return Buffer.concat([cipher.update(Buffer.from(text, 'utf8')), cipher.final()]).toString('base64');
}

function rsaEncryptNoPaddingHex(reversedKeyBuf) {
  const padded = Buffer.concat([Buffer.alloc(128 - reversedKeyBuf.length, 0), reversedKeyBuf]);
  return crypto.publicEncrypt(
    { key: WEAPI_RSA_PUBKEY, padding: crypto.constants.RSA_NO_PADDING },
    padded,
  ).toString('hex');
}

export function encryptWeapi(payloadObj = {}) {
  const text = JSON.stringify(payloadObj);
  const randBytes = crypto.randomBytes(16);
  let secretKey = '';
  for (let i = 0; i < 16; i++) secretKey += WEAPI_BASE62[randBytes[i] % 62];
  const keyBuf = Buffer.from(secretKey, 'utf8');
  const first = aesEncryptCbcBase64(text, WEAPI_PRESET_KEY);
  const params = aesEncryptCbcBase64(first, keyBuf);
  const encSecKey = rsaEncryptNoPaddingHex(Buffer.from(secretKey.split('').reverse().join(''), 'utf8'));
  return { params, encSecKey };
}

const NCM_DECOY_SONG_IDS = new Set(['150565', '19869614', '27591651', '441491828', '28195217']);

export function normalizeMusicQueryTokens(rawQuery = '') {
  const cleaned = String(rawQuery ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[《》「」『』【】()（）[\]"'“”‘’、，,。！？!?·~～:：;；/\\|+&]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const tokens = cleaned ? cleaned.split(' ').filter(Boolean) : [];
  return {
    normFull: cleaned,
    compactFull: tokens.join(''),
    tokens,
  };
}

function extractCjkBigrams(str = '') {
  const out = new Set();
  const runs = String(str || '').match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const run of runs) {
    for (let i = 0; i < run.length - 1; i++) {
      out.add(run.slice(i, i + 2));
    }
  }
  return out;
}

/**
 * 识别网易云明文/风控搜歌接口常见的固定反爬蜜罐歌单（如 Taylor Swift《22》、陶喆《二十二》150565、《Barricades》）。
 */
export function isNeteaseDecoySongList(rawSongs = [], query = '') {
  if (!Array.isArray(rawSongs) || rawSongs.length === 0) return false;
  const { compactFull } = normalizeMusicQueryTokens(query);
  if (/(?:^22$|二十二|taylor|陶喆|barricades|sawano|泽野|150565)/i.test(compactFull)) {
    return false;
  }
  let decoyHits = 0;
  const sample = rawSongs.slice(0, 6);
  for (const s of sample) {
    const id = String(s?.id ?? s?.songId ?? '').trim();
    const name = String(s?.name ?? s?.title ?? '').normalize('NFKC').toLowerCase().trim();
    const arList = Array.isArray(s?.ar) ? s.ar : (Array.isArray(s?.artists) ? s.artists : []);
    const artist = (arList.length ? arList.map((a) => a?.name || '').join(' ') : String(s?.artists ?? s?.artist ?? ''))
      .normalize('NFKC')
      .toLowerCase();
    if (
      NCM_DECOY_SONG_IDS.has(id)
      || (name === '22' && artist.includes('taylor'))
      || (name === '二十二' && artist.includes('陶喆'))
      || (name === 'barricades' && (artist.includes('sawano') || artist.includes('mpi') || artist.includes('泽野')))
    ) {
      decoyHits += 1;
    }
  }
  return decoyHits >= 2 || (sample.length <= 2 && decoyHits >= 1);
}

/**
 * 计算候选歌曲与搜歌关键词的相关性得分；完全无关（0 词元且 0 双字重合）严格返回 0。
 */
export function scoreMusicCandidateRelevance(candidate = {}, query = '') {
  const { normFull, compactFull, tokens } = normalizeMusicQueryTokens(query);
  if (!compactFull || tokens.length === 0) return 0;

  const rawTitle = String(candidate?.title ?? candidate?.name ?? '');
  const rawArtist = String(candidate?.artists ?? candidate?.artist ?? '');
  const rawAlbum = String(candidate?.album ?? '');
  const rawAliases = Array.isArray(candidate?.aliases)
    ? candidate.aliases.join(' ')
    : String(candidate?.aliases ?? '');

  const tNorm = normalizeMusicQueryTokens(rawTitle);
  const aNorm = normalizeMusicQueryTokens(rawArtist);
  const alNorm = normalizeMusicQueryTokens(rawAlbum);
  const aliasNorm = normalizeMusicQueryTokens(rawAliases);

  const titleHay = `${tNorm.normFull} ${tNorm.compactFull} ${aliasNorm.normFull} ${aliasNorm.compactFull}`;
  const artistHay = `${aNorm.normFull} ${aNorm.compactFull}`;
  const albumHay = `${alNorm.normFull} ${alNorm.compactFull}`;

  let score = 0;
  let titleTokenHits = 0;
  let artistTokenHits = 0;
  let albumTokenHits = 0;
  let bigramHits = 0;

  const hayTitleBigrams = extractCjkBigrams(`${tNorm.compactFull} ${aliasNorm.compactFull}`);
  const hayArtistBigrams = extractCjkBigrams(aNorm.compactFull);

  for (const tok of tokens) {
    const isMeaningful = tok.length >= 2 || /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(tok);
    if (!isMeaningful && tokens.length > 1) continue;
    let matchedThisTok = false;
    if (titleHay.includes(tok)) {
      score += 55;
      titleTokenHits += 1;
      matchedThisTok = true;
    }
    if (artistHay.includes(tok)) {
      score += 42;
      artistTokenHits += 1;
      matchedThisTok = true;
    } else if (!matchedThisTok && albumHay.includes(tok)) {
      score += 16;
      albumTokenHits += 1;
      matchedThisTok = true;
    }
    if (!matchedThisTok) {
      for (const bg of extractCjkBigrams(tok)) {
        if (hayTitleBigrams.has(bg)) {
          score += 24;
          titleTokenHits += 1;
          bigramHits += 1;
          break;
        }
        if (hayArtistBigrams.has(bg)) {
          score += 22;
          artistTokenHits += 1;
          bigramHits += 1;
          break;
        }
      }
    }
  }

  if (titleTokenHits === 0 && artistTokenHits === 0 && albumTokenHits === 0 && bigramHits === 0) {
    return 0;
  }
  // 多关键词查询（如“夏夜晚风 伍佰”）必须至少命中歌名/别名或歌手之一，防止仅撞无关专辑词
  if (tokens.length >= 2 && titleTokenHits === 0 && artistTokenHits === 0) {
    return 0;
  }

  if (tNorm.compactFull && tNorm.compactFull === compactFull) {
    score += 120;
  } else if (tNorm.compactFull && tokens[0] && tNorm.compactFull === tokens[0] && artistTokenHits > 0) {
    score += 110;
  }
  if (tokens.length >= 2 && titleTokenHits > 0 && artistTokenHits > 0) {
    score += 130;
  }

  const penaltyRe = /(?:伴奏|instrumental|karaoke|dj版|翻唱|cover)/i;
  if (penaltyRe.test(rawTitle) && !penaltyRe.test(normFull)) {
    score = Math.max(5, score - 22);
  }
  return score;
}

export function filterAndRankMusicCandidates(candidates = [], query = '', limit = 6) {
  if (!Array.isArray(candidates) || candidates.length === 0) return [];
  if (isNeteaseDecoySongList(candidates, query)) return [];
  const scored = [];
  for (const item of candidates) {
    const rel = scoreMusicCandidateRelevance(item, query);
    if (rel > 0) scored.push({ item, rel });
  }
  scored.sort((a, b) => {
    if (Math.abs(b.rel - a.rel) > 5) return b.rel - a.rel;
    if (Boolean(a.item?.isVip) !== Boolean(b.item?.isVip)) return a.item?.isVip ? 1 : -1;
    return b.rel - a.rel;
  });
  const cap = Math.max(1, Number(limit) || 6);
  return scored.slice(0, cap).map((x) => x.item);
}

/** 解析 LRC / YRC 歌词为按秒排序的时间轴数组 */
export function parseNcmLyrics(rawLrc = '') {
  const lines = String(rawLrc || '').split(/\r?\n/);
  const result = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // YRC 行格式：[startMs,durationMs](wordStart,wordDur,0)字...
    const yrcMatch = /^\[(\d+),(\d+)\](.*)$/.exec(trimmed);
    if (yrcMatch) {
      const timeSec = Number(yrcMatch[1]) / 1000;
      const cleanText = yrcMatch[3].replace(/\(\d+,\d+,\d+\)/g, '').trim();
      if (cleanText) result.push({ timeSec, text: cleanText });
      continue;
    }
    // 标准 LRC 行格式：[mm:ss.xx]文本（支持多时间戳）
    const tagRe = /\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]/g;
    const times = [];
    let m;
    while ((m = tagRe.exec(trimmed)) !== null) {
      const min = Number(m[1]);
      const sec = Number(m[2]);
      const msRaw = m[3] ? m[3].padEnd(3, '0') : '0';
      times.push(min * 60 + sec + Number(msRaw) / 1000);
    }
    if (times.length) {
      const cleanText = trimmed.replace(tagRe, '').trim();
      if (cleanText) {
        for (const t of times) result.push({ timeSec: t, text: cleanText });
      }
    }
  }
  result.sort((a, b) => a.timeSec - b.timeSec);
  return result;
}

/** 根据当前秒数提取对应歌词句及前后上下文 */
export function getLyricsWindow(parsedLines = [], positionSec = 0, radius = 4) {
  if (!Array.isArray(parsedLines) || !parsedLines.length) {
    return { currentIndex: -1, currentLine: null, window: [] };
  }
  const pos = Math.max(0, Number(positionSec) || 0);
  let idx = 0;
  for (let i = 0; i < parsedLines.length; i++) {
    if (parsedLines[i].timeSec <= pos + 0.4) idx = i;
    else break;
  }
  const start = Math.max(0, idx - radius);
  const end = Math.min(parsedLines.length, idx + radius + 1);
  return {
    currentIndex: idx,
    currentLine: parsedLines[idx] || null,
    window: parsedLines.slice(start, end).map((item, offset) => ({
      ...item,
      isCurrent: (start + offset) === idx,
    })),
  };
}

/** 从任意聊天文本中提取网易云歌曲 ID、一起听房间信息或短链 */
export function extractNcmLinkInfo(text = '') {
  const s = String(text || '');
  if (!s) return null;
  // 1) 一起听邀请链接（支持 st.music.163.com / y.music.163.com / music.163.com）
  const roomUrl = /https?:\/\/(?:[a-z0-9-]+\.)?music\.163\.com\/[^\s"'<>]*?roomId=([a-zA-Z0-9_-]+)[^\s"'<>]*/i.exec(s);
  if (roomUrl) {
    const full = roomUrl[0];
    const songM = /[?&]songId=(\d{4,15})/i.exec(full);
    const invM = /[?&]inviterId=(\d{4,15})/i.exec(full);
    return {
      type: 'room',
      roomId: roomUrl[1],
      songId: songM ? songM[1] : '',
      inviterId: invM ? invM[1] : '',
      url: full,
    };
  }
  // 2) 直接带 song?id=xxx 或 /song/xxx
  const direct = /https?:\/\/(?:[a-z0-9-]+\.)?music\.163\.com\/(?:#\/|m\/)?song(?:\?[^\s"'<>]*?id=|\/)(\d{4,15})/i.exec(s);
  if (direct) return { type: 'song', songId: direct[1], url: direct[0] };
  // 3) 163cn.tv 短链
  const shortUrl = /https?:\/\/163cn\.tv\/[a-zA-Z0-9_-]+/i.exec(s);
  if (shortUrl) return { type: 'short', url: shortUrl[0] };
  return null;
}

export function createNcmTogetherManager({
  stateFile,
  cacheDir,
  getConfig,
  fetchImpl = globalThis.fetch,
  spawnImpl = spawn,
  platformOverride = process.platform,
  idleFallbackPollMs = 30 * 1000,
  log = () => {},
  onTrackChanged = null,
  onSoloClientOpened = null,
  onClientStopped = null,
} = {}) {
  let state = {
    cookie: '',
    account: null, // { userId, nickname, avatarUrl, vipType }
    room: null, // { roomId, inviteUrl, active, songId, name, artist, album, coverUrl, durationSec, positionSec, positionSyncedAt, playing, userCount, soloEmptySince, playMode }
    songCards: {}, // { [songId]: { songId, name, artist, album, coverUrl, durationSec, mood, style, vocals, rhythm, highlight, summary, listenedAt } }
    lyricsCache: {}, // 内存为主，少量热缓存
    logs: [],
    lastSoloNotifyAt: 0,
    clientRunning: false,
    clientStartedAt: 0,
    localTrack: null, // { title, artist, playing } from SMTC
  };

  let heartbeatTimer = null;
  let trackDebounceTimer = null;
  let lastNotifiedSongId = '';
  let wmiWatcherProc = null;
  let alivePollTimer = null;
  let fallbackIdlePollTimer = null;
  let wmiDegradedReason = '';
  let pendingQr = null; // { unikey, qrUrl, createdAt }
  const lyricsMemCache = new Map();
  const coverMemCache = new Map(); // songId -> data:image/jpeg;base64,...
  const detailMemCache = new Map(); // songId -> detail object

  async function fetchCoverDataUrl(songId, coverUrl) {
    const id = String(songId || '').trim();
    const urlStr = String(coverUrl || '').trim().replace(/^http:\/\//i, 'https://');
    if (!id || !urlStr) return '';
    if (coverMemCache.has(id)) return coverMemCache.get(id);
    for (let attempt = 0; attempt < 2; attempt++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 5000);
      try {
        const target = `${urlStr}${urlStr.includes('?') ? '&' : '?'}param=240y240`;
        const res = await fetchImpl(target, {
          headers: { 'User-Agent': NCM_UA, 'Referer': 'https://music.163.com/' },
          signal: ctrl.signal,
        });
        clearTimeout(timer);
        if (!res.ok) continue;
        const ct = (res.headers?.get?.('content-type') || 'image/jpeg').split(';')[0].trim();
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length < 256) continue;
        const dataUrl = `data:${ct};base64,${buf.toString('base64')}`;
        coverMemCache.set(id, dataUrl);
        if (coverMemCache.size > 60) {
          coverMemCache.delete(coverMemCache.keys().next().value);
        }
        return dataUrl;
      } catch {
        clearTimeout(timer);
      }
    }
    return '';
  }

  function cfg() {
    return normalizeNcmConfig(typeof getConfig === 'function' ? getConfig() : DEFAULT_NCM_CONFIG);
  }

  function pushLog(msg) {
    const bj = getBeijingTimeParts(Date.now());
    const line = `[${bj.hhmm}] ${String(msg || '').trim()}`;
    state.logs.push({ ts: Date.now(), time: bj.hhmm, text: line });
    if (state.logs.length > 60) state.logs.splice(0, state.logs.length - 60);
    log(`[ncm] ${line}`);
    saveState();
  }

  function loadState() {
    if (!stateFile) return;
    try {
      if (!fs.existsSync(stateFile)) return;
      const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (raw && typeof raw === 'object') {
        state.cookie = String(raw.cookie || '');
        state.account = raw.account && typeof raw.account === 'object' ? raw.account : null;
        state.songCards = raw.songCards && typeof raw.songCards === 'object' ? raw.songCards : {};
        state.logs = Array.isArray(raw.logs) ? raw.logs.slice(-60) : [];
        state.lastSoloNotifyAt = Number(raw.lastSoloNotifyAt) || 0;
        if (raw.room && raw.room.roomId) {
          state.room = { ...raw.room };
        }
      }
    } catch (err) {
      log(`[ncm] 读取状态失败: ${err?.message ?? err}`);
    }
  }

  /** 启动后自动恢复未结束的一起听房间（或同步云端正在进行中的房间） */
  async function restoreActiveRoomOnBoot() {
    if (!state.cookie || !cfg().enabled) return;
    if (state.room?.active && state.room.roomId) {
      pushLog(`重启恢复一起听房间：${state.room.roomId}`);
      startRoomHeartbeat();
      return;
    }
    try {
      const { data } = await weapiPost('/weapi/listen/together/status/get', {});
      const info = data?.data;
      if (info && info.inRoom === true && info.roomInfo?.roomId) {
        const roomId = String(info.roomInfo.roomId);
        state.room = {
          roomId,
          inviteUrl: `https://st.music.163.com/listen-together/share/?roomId=${roomId}`,
          active: true,
          songId: String(info.status?.songId || info.roomInfo?.songId || ''),
          name: '',
          artist: '',
          album: '',
          coverUrl: '',
          durationSec: 0,
          positionSec: Number(info.status?.progress || 0) / 1000,
          positionSyncedAt: Date.now(),
          playing: info.status?.status === 'PLAY' || info.status?.playing === true,
          userCount: Array.isArray(info.roomInfo?.roomUsers) ? info.roomInfo.roomUsers.length : 2,
          soloEmptySince: 0,
          playMode: 'ORDER',
        };
        pushLog(`检测到云端仍有进行中的一起听房间：${roomId}，已自动重连同步`);
        startRoomHeartbeat();
      }
    } catch {}
  }

  function saveState() {
    if (!stateFile) return;
    try {
      const dir = path.dirname(stateFile);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const snap = {
        cookie: state.cookie,
        account: state.account,
        room: state.room,
        songCards: state.songCards,
        logs: state.logs.slice(-60),
        lastSoloNotifyAt: state.lastSoloNotifyAt,
      };
      const tmpFile = `${stateFile}.tmp`;
      fs.writeFileSync(tmpFile, JSON.stringify(snap, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpFile, stateFile);
    } catch (err) {
      log(`[ncm] 保存状态失败: ${err?.message ?? err}`);
    }
  }

  function extractCsrf(cookieStr) {
    const m = /(?:^|;\s*)__csrf=([^;]+)/.exec(String(cookieStr || ''));
    return m ? m[1] : '';
  }

  function mergeCookies(prevCookie, setCookieList = []) {
    const map = new Map();
    for (const part of String(prevCookie || '').split(';')) {
      const idx = part.indexOf('=');
      if (idx > 0) map.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
    }
    for (const sc of setCookieList) {
      const first = String(sc || '').split(';')[0];
      const idx = first.indexOf('=');
      if (idx > 0) map.set(first.slice(0, idx).trim(), first.slice(idx + 1).trim());
    }
    return [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  function ensureDesktopCookie(rawCookie = '') {
    const base = 'os=pc; appver=3.0.18.203152; channel=netease';
    if (!rawCookie) return base;
    return mergeCookies(base, String(rawCookie).split(';').map((s) => s.trim()).filter(Boolean));
  }

  async function weapiPost(endpoint, payload = {}, { cookieOverride = null, timeoutMs = 15000, retries = 1 } = {}) {
    const rawCookie = cookieOverride !== null ? cookieOverride : state.cookie;
    const activeCookie = ensureDesktopCookie(rawCookie);
    const csrf = extractCsrf(activeCookie);
    const enc = encryptWeapi({ ...payload, csrf_token: csrf });
    const body = new URLSearchParams(enc).toString();
    const url = `https://music.163.com${endpoint}${endpoint.includes('?') ? '&' : '?'}csrf_token=${encodeURIComponent(csrf)}`;

    let lastErr = null;
    const maxAttempts = Math.max(1, Number(retries) + 1);
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await fetchImpl(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': NCM_UA,
            'Referer': 'https://music.163.com/',
            'Cookie': activeCookie,
          },
          body,
          signal: ctrl.signal,
        });
        const setCookies = typeof res.headers?.getSetCookie === 'function'
          ? res.headers.getSetCookie()
          : (res.headers?.get?.('set-cookie') ? [res.headers.get('set-cookie')] : []);
        const rawText = typeof res.text === 'function'
          ? await res.text()
          : JSON.stringify(await res.json());
        const trimmed = String(rawText ?? '').trim();
        if (!trimmed) {
          if (res.ok) {
            return { ok: true, status: res.status, data: { code: 200, _emptyBody: true }, setCookies };
          }
          throw new Error(`网易云接口返回空响应 (HTTP ${res.status})`);
        }
        let data;
        try {
          data = JSON.parse(trimmed);
        } catch {
          throw new Error(`网易云接口返回非 JSON 响应 (HTTP ${res.status ?? 'unknown'})`);
        }
        return { ok: Boolean(res.ok), status: res.status, data, setCookies };
      } catch (err) {
        lastErr = err;
        const isTimeoutAbort = ctrl.signal.aborted || err?.name === 'AbortError';
        const isJsonSyntax = /返回(?:空|非 JSON)响应/.test(String(err?.message || ''));
        if (attempt + 1 < maxAttempts && !isTimeoutAbort && !isJsonSyntax) {
          await new Promise((r) => setTimeout(r, 220));
          continue;
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastErr || new Error('网易云请求失败');
  }

  async function refreshAccount() {
    if (!state.cookie) {
      state.account = null;
      saveState();
      return null;
    }
    const { data } = await weapiPost('/weapi/nuser/account/get', {});
    const profile = data?.profile;
    if (profile && profile.userId) {
      state.account = {
        userId: String(profile.userId),
        nickname: String(profile.nickname || '网易云小号'),
        avatarUrl: String(profile.avatarUrl || ''),
        vipType: Number(profile.vipType || data?.account?.vipType || 0),
      };
      saveState();
      return state.account;
    }
    return null;
  }

  async function createQrLogin() {
    const { data } = await weapiPost('/weapi/login/qrcode/unikey', { type: 1 });
    const unikey = data?.unikey;
    if (!unikey) throw new Error(data?.message || '获取网易云扫码 key 失败');
    const qrUrl = `https://music.163.com/login?codekey=${unikey}`;
    pendingQr = { unikey, qrUrl, createdAt: Date.now() };
    pushLog('已生成网易云小号扫码登录二维码');
    return { ok: true, unikey, qrUrl };
  }

  async function checkQrLogin(unikey = '') {
    const key = unikey || pendingQr?.unikey;
    if (!key) return { ok: false, code: 0, message: '请先生成二维码' };
    const { data, setCookies } = await weapiPost('/weapi/login/qrcode/client/login', { key, type: 1 });
    const code = Number(data?.code || 0);
    if (code === 803) {
      state.cookie = mergeCookies(state.cookie, setCookies);
      if (!state.cookie.includes('os=')) state.cookie = mergeCookies(state.cookie, ['os=pc']);
      const acc = await refreshAccount();
      pendingQr = null;
      pushLog(`小号扫码登录成功：${acc?.nickname || '已登录'}（VIP=${acc?.vipType ? '是' : '否'}）`);
      return { ok: true, code: 803, loggedIn: true, account: acc, message: '登录成功' };
    }
    return { ok: true, code, loggedIn: false, message: data?.message || (code === 800 ? '二维码已过期' : (code === 802 ? '已扫码，请在手机确认' : '等待扫码')) };
  }

  function logoutAccount() {
    stopRoomHeartbeat();
    state.cookie = '';
    state.account = null;
    if (state.room) state.room.active = false;
    pendingQr = null;
    pushLog('已退出网易云小号登录');
    return { ok: true };
  }

  async function fetchSongDetail(songId) {
    const id = String(songId || '').trim();
    if (!/^\d+$/.test(id)) throw new Error('无效的 songId');
    if (detailMemCache.has(id)) return detailMemCache.get(id);
    const { data } = await weapiPost('/weapi/v3/song/detail', { c: JSON.stringify([{ id: Number(id) }]) });
    const song = Array.isArray(data?.songs) ? data.songs[0] : null;
    if (!song) throw new Error('未找到歌曲信息');
    const detail = {
      songId: String(song.id),
      name: String(song.name || ''),
      artist: (Array.isArray(song.ar) ? song.ar.map((a) => a.name).filter(Boolean).join(' / ') : '') || '未知歌手',
      album: String(song.al?.name || ''),
      coverUrl: String(song.al?.picUrl || ''),
      durationSec: Math.round((Number(song.dt) || 0) / 1000),
      fee: Number(song.fee || 0),
    };
    detailMemCache.set(id, detail);
    if (detailMemCache.size > 200) detailMemCache.delete(detailMemCache.keys().next().value);
    return detail;
  }

  async function fetchSongLyrics(songId) {
    const id = String(songId || '').trim();
    if (!/^\d+$/.test(id)) return { lines: [], raw: '' };
    if (lyricsMemCache.has(id)) return lyricsMemCache.get(id);
    const { data } = await weapiPost('/weapi/song/lyric/v1', {
      id: Number(id),
      cp: false,
      tv: 0,
      lv: 0,
      rv: 0,
      kv: 0,
      yv: 0,
      ytv: 0,
      yrv: 0,
    });
    const raw = String(data?.yrc?.lyric || data?.lrc?.lyric || '');
    const lines = parseNcmLyrics(raw);
    const entry = { lines, raw, isYrc: Boolean(data?.yrc?.lyric) };
    lyricsMemCache.set(id, entry);
    if (lyricsMemCache.size > 80) {
      const firstKey = lyricsMemCache.keys().next().value;
      lyricsMemCache.delete(firstKey);
    }
    return entry;
  }

  function mapRawNcmSearchSong(song) {
    if (!song || !song.id) return null;
    const arList = Array.isArray(song.ar) ? song.ar : (Array.isArray(song.artists) ? song.artists : []);
    const alObj = song.al || song.album || {};
    const aliasParts = [];
    for (const arr of [song.alia, song.alias, song.tns, song.transNames]) {
      if (Array.isArray(arr)) aliasParts.push(...arr.filter(Boolean));
    }
    for (const a of arList) {
      for (const arr of [a?.alias, a?.alia, a?.tns, a?.transNames]) {
        if (Array.isArray(arr)) aliasParts.push(...arr.filter(Boolean));
      }
    }
    const fee = Number(song.fee ?? 0);
    return {
      songId: String(song.id),
      name: String(song.name || ''),
      artist: (arList.map((a) => a?.name).filter(Boolean).join(' / ')) || '未知歌手',
      album: String(alObj?.name || ''),
      durationSec: Math.round((Number(song.dt ?? song.duration ?? 0)) / 1000),
      isVip: fee === 1 || fee === 4,
      aliases: aliasParts,
    };
  }

  async function searchSongsWithMeta(query, limit = 5) {
    const q = String(query || '').trim();
    if (!q) return { items: [], upstreamError: '', decoyBlocked: false };
    const cap = Math.min(20, Math.max(1, Number(limit) || 5));
    const fetchLimit = Math.min(20, Math.max(8, cap * 2));
    const endpoints = ['/weapi/cloudsearch/get/web', '/weapi/search/get'];
    const cookieModes = state.cookie ? [null, ''] : [null];

    let upstreamError = '';
    let decoyBlocked = false;

    const runPass = async (searchKeyword, rankAgainstQuery, requirePrimaryTitleHit = false) => {
      const { tokens: fullTokens } = normalizeMusicQueryTokens(rankAgainstQuery);
      const primaryTok = fullTokens[0] || '';
      for (const cookieOverride of cookieModes) {
        for (const ep of endpoints) {
          try {
            const { data } = await weapiPost(
              ep,
              { s: searchKeyword, type: 1, limit: fetchLimit, offset: 0, total: true },
              { cookieOverride, retries: 0 },
            );
            const code = Number(data?.code ?? 200);
            if (code && code !== 200) {
              upstreamError = data?.message || data?.msg || `code=${code}`;
              continue;
            }
            const rawList = Array.isArray(data?.result?.songs) ? data.result.songs : [];
            if (!rawList.length) continue;
            if (isNeteaseDecoySongList(rawList, rankAgainstQuery)) {
              decoyBlocked = true;
              continue;
            }
            let mapped = rawList.map(mapRawNcmSearchSong).filter(Boolean);
            if (requirePrimaryTitleHit && primaryTok) {
              mapped = mapped.filter((item) => {
                const t = normalizeMusicQueryTokens(`${item.name} ${(item.aliases || []).join(' ')}`);
                return t.normFull.includes(primaryTok) || t.compactFull.includes(primaryTok);
              });
            }
            const ranked = filterAndRankMusicCandidates(mapped, rankAgainstQuery, cap)
              .map(({ aliases, ...clean }) => clean);
            if (ranked.length > 0) {
              return ranked;
            }
          } catch (err) {
            upstreamError = err?.message ?? String(err);
          }
        }
      }
      return null;
    };

    const directHits = await runPass(q, q, false);
    if (directHits && directHits.length > 0) {
      return { items: directHits, upstreamError: '', decoyBlocked: false };
    }

    // 多词跨语种兜底：例如搜“Plastic Love 竹内玛莉亚”，云端登记歌手为日文“竹内まりや”导致整串 0 命中时，自动按主歌名回退并按全词相关性择优
    const { tokens } = normalizeMusicQueryTokens(q);
    if (tokens.length >= 2) {
      const nonCjkPhrase = tokens.filter((t) => /^[a-z0-9]+$/i.test(t)).join(' ');
      const primaryCandidate = nonCjkPhrase.length >= 2
        ? nonCjkPhrase
        : (tokens[0].length >= 2 ? tokens[0] : tokens.reduce((a, b) => (b.length > a.length ? b : a), tokens[0]));
      if (primaryCandidate && primaryCandidate !== q.toLowerCase()) {
        const relaxedHits = await runPass(primaryCandidate, q, true);
        if (relaxedHits && relaxedHits.length > 0) {
          return { items: relaxedHits, upstreamError: '', decoyBlocked: false };
        }
      }
    }

    return { items: [], upstreamError, decoyBlocked };
  }

  async function searchSongs(query, limit = 5) {
    const res = await searchSongsWithMeta(query, limit);
    return res.items;
  }

  /** 解析短链 163cn.tv -> 最终歌曲 ID 或房间 ID（优先直接读 302 Location 头，更快更稳） */
  async function resolveLinkFromText(text) {
    const info = extractNcmLinkInfo(text);
    if (!info) return null;
    if (info.type !== 'short') return info;
    try {
      const r0 = await fetchImpl(info.url, { method: 'GET', redirect: 'manual', headers: { 'User-Agent': NCM_UA } });
      const loc = r0?.headers?.get?.('location') || '';
      if (loc) {
        const fromLoc = extractNcmLinkInfo(loc);
        if (fromLoc) return fromLoc;
      }
      const res = await fetchImpl(loc || info.url, { method: 'GET', redirect: 'follow', headers: { 'User-Agent': NCM_UA } });
      const finalUrl = res?.url || '';
      const resolved = extractNcmLinkInfo(finalUrl);
      if (resolved) return resolved;
      const html = await res.text();
      return extractNcmLinkInfo(html);
    } catch {
      return null;
    }
  }

  /** 为指定歌曲准备听感分析材料：已缓存 Song ID 直接返回卡片（0 音频消耗）；未缓存则按配置准备整首完整音轨或自定义秒数切片 */
  async function prepareTrackForListening(songId, { ffmpegPath = '', clipSec = undefined } = {}) {
    const id = String(songId || '').trim();
    const currentCfg = normalizeNcmConfig(typeof getConfig === 'function' ? getConfig() : {});
    const effectiveClipSec = normalizeListenClipSec(clipSec, currentCfg.listenClipSec);
    const isUnlimited = effectiveClipSec === 0;
    const cachedCard = state.songCards[id] || null;
    if (cachedCard) {
      const detail = await fetchSongDetail(id).catch(() => ({
        songId: id,
        name: cachedCard.name || '',
        artist: cachedCard.artist || '',
        album: cachedCard.album || '',
        coverUrl: cachedCard.coverUrl || '',
        durationSec: cachedCard.durationSec || 0,
      }));
      const lyrics = await fetchSongLyrics(id).catch(() => ({ lines: [], raw: '' }));
      return {
        ok: true,
        songId: id,
        cached: true,
        detail,
        card: cachedCard,
        lyricsCount: lyrics.lines.length,
        lyricsPreview: lyrics.lines.slice(0, 240).map((l) => `[${Math.floor(l.timeSec / 60)}:${String(Math.floor(l.timeSec % 60)).padStart(2, '0')}] ${l.text}`).join('\n'),
        audioFilePath: '',
        audioFile: '',
        mode: 'cached_card',
      };
    }
    const detail = await fetchSongDetail(id);
    const lyrics = await fetchSongLyrics(id);

    // 未缓存：拉取音频直链（支持整首完整转码或按秒数裁切；VIP 受限曲目降级官方试听段）
    let audioFilePath = '';
    let audioMode = 'lyrics_only';
    let audioNote = '';
    try {
      const { data } = await weapiPost('/weapi/song/enhance/player/url/v1', {
        ids: JSON.stringify([Number(id)]),
        level: 'standard',
        encodeType: 'mp3',
      });
      const item = Array.isArray(data?.data) ? data.data[0] : null;
      const audioUrl = String(item?.url || '').trim();
      const isTrial = Boolean(item?.freeTrialInfo);
      if (audioUrl && cacheDir) {
        if (!fs.existsSync(cacheDir)) fs.mkdirSync(cacheDir, { recursive: true });
        const rawHex = createHash('sha256').update(`ncm-raw:${id}`).digest('hex').slice(0, 16);
        const targetTag = isUnlimited ? 'full' : `clip${effectiveClipSec}s`;
        const clipHex = createHash('sha256').update(`ncm-${targetTag}:${id}`).digest('hex').slice(0, 16);
        const rawPath = path.join(cacheDir, `aud_${rawHex}.mp3`);
        const clipPath = path.join(cacheDir, `aud_${clipHex}.mp3`);
        if (fs.existsSync(clipPath) && fs.statSync(clipPath).size > 2048) {
          return {
            ok: true,
            songId: id,
            cached: false,
            detail,
            card: null,
            lyricsCount: lyrics.lines.length,
            lyricsPreview: lyrics.lines.slice(0, 240).map((l) => `[${Math.floor(l.timeSec / 60)}:${String(Math.floor(l.timeSec % 60)).padStart(2, '0')}] ${l.text}`).join('\n'),
            audioFilePath: clipPath,
            audioFile: clipPath,
            mode: isUnlimited ? 'audio_full' : `audio_clip_${effectiveClipSec}s`,
            audioNote: isUnlimited ? '已复用本地整首完整音频缓存' : `已复用本地 ${effectiveClipSec} 秒音频切片`,
          };
        }
        const res = await fetchImpl(audioUrl, { headers: { 'User-Agent': NCM_UA } });
        if (res.ok) {
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.length > 4096) {
            fs.writeFileSync(rawPath, buf);
            const ff = resolveFfmpeg({ ffmpegPath });
            if (isTrial) {
              audioFilePath = rawPath;
              audioMode = 'audio_trial_clip';
              audioNote = 'VIP 试听片段（约 20–30 秒高潮段）';
            } else if (isUnlimited || (detail.durationSec > 0 && detail.durationSec <= effectiveClipSec)) {
              const transcoded = await tryClipAudioWithFfmpeg(ff, rawPath, clipPath, 0, 0);
              if (transcoded) {
                audioFilePath = clipPath;
                audioMode = 'audio_full';
                audioNote = '已准备整首完整音频';
                try { fs.unlinkSync(rawPath); } catch {}
              } else if (buf.length <= 16 * 1024 * 1024) {
                audioFilePath = rawPath;
                audioMode = 'audio_full';
                audioNote = '已直接准备整首标准音质完整音频';
              } else {
                audioNote = '音频体积过大且未配置 ffmpeg，已降级为歌词模式';
              }
            } else {
              const totalSec = detail.durationSec || 180;
              const startSec = Math.max(0, Math.min(Math.max(0, totalSec - effectiveClipSec), Math.round(totalSec * 0.25)));
              const clipped = await tryClipAudioWithFfmpeg(ff, rawPath, clipPath, startSec, effectiveClipSec);
              if (clipped) {
                audioFilePath = clipPath;
                audioMode = `audio_clip_${effectiveClipSec}s`;
                audioNote = `已截取 ${effectiveClipSec} 秒音轨（${startSec}s–${startSec + effectiveClipSec}s）`;
                try { fs.unlinkSync(rawPath); } catch {}
              } else if (buf.length <= 16 * 1024 * 1024) {
                audioFilePath = rawPath;
                audioMode = 'audio_full';
                audioNote = '本机未配置 ffmpeg，直接提供整首标准音质音频';
              } else {
                audioNote = '音频体积过大且未配置 ffmpeg，已降级为歌词模式';
              }
            }
          }
        }
      }
    } catch (err) {
      audioNote = `拉取音频失败，已自动降级歌词模式（${err?.message ?? err}）`;
    }

    return {
      ok: true,
      songId: id,
      cached: false,
      detail,
      card: null,
      lyricsCount: lyrics.lines.length,
      lyricsPreview: lyrics.lines.slice(0, 240).map((l) => `[${Math.floor(l.timeSec / 60)}:${String(Math.floor(l.timeSec % 60)).padStart(2, '0')}] ${l.text}`).join('\n'),
      audioFilePath,
      audioFile: audioFilePath,
      mode: audioMode,
      audioNote,
    };
  }

  function tryClipAudioWithFfmpeg(ffmpegBin, inputPath, outputPath, startSec = 0, durationSec = 0) {
    return new Promise((resolve) => {
      try {
        const args = [
          '-y',
          ...(startSec > 0 ? ['-ss', String(startSec)] : []),
          ...(durationSec > 0 ? ['-t', String(durationSec)] : []),
          '-i', inputPath,
          '-vn',
          '-ac', '1',
          '-ar', '22050',
          '-b:a', '64k',
          outputPath,
        ];
        const proc = spawn(ffmpegBin, args, { windowsHide: true, stdio: 'ignore' });
        const timer = setTimeout(() => { try { proc.kill(); } catch {}; resolve(false); }, 45000);
        proc.on('error', () => { clearTimeout(timer); resolve(false); });
        proc.on('exit', (code) => {
          clearTimeout(timer);
          resolve(code === 0 && fs.existsSync(outputPath) && fs.statSync(outputPath).size > 2048);
        });
      } catch {
        resolve(false);
      }
    });
  }

  function saveSongCard(songId, cardPatch = {}) {
    const id = String(songId || '').trim();
    if (!id) return { ok: false, error: '缺少 songId' };
    const prev = state.songCards[id] || {};
    state.songCards[id] = {
      songId: id,
      name: String(cardPatch.name || prev.name || ''),
      artist: String(cardPatch.artist || prev.artist || ''),
      album: String(cardPatch.album || prev.album || ''),
      coverUrl: String(cardPatch.coverUrl || prev.coverUrl || ''),
      durationSec: Number(cardPatch.durationSec || prev.durationSec || 0),
      mood: String(cardPatch.mood || prev.mood || '').slice(0, 80),
      style: String(cardPatch.style || prev.style || '').slice(0, 80),
      vocals: String(cardPatch.vocals || cardPatch.vocal || prev.vocals || '').slice(0, 120),
      rhythm: String(cardPatch.rhythm || prev.rhythm || '').slice(0, 80),
      highlight: String(cardPatch.highlight || cardPatch.highlights || prev.highlight || '').slice(0, 160),
      summary: String(cardPatch.summary || prev.summary || '').slice(0, 300),
      listenedAt: Date.now(),
    };
    // 控制最多缓存 300 首
    const keys = Object.keys(state.songCards);
    if (keys.length > 300) {
      keys.sort((a, b) => (state.songCards[a]?.listenedAt || 0) - (state.songCards[b]?.listenedAt || 0));
      for (const k of keys.slice(0, keys.length - 300)) delete state.songCards[k];
    }
    pushLog(`已缓存听感卡片：《${state.songCards[id].name || id}》（后续遇到同曲 0 音频开销）`);
    saveState();
    return { ok: true, card: state.songCards[id] };
  }

  // ── 一起听房间管理与心跳 ──────────────────────────────────────────────
  function getCurrentPositionSec() {
    const r = state.room;
    if (!r || !r.active) return 0;
    let pos = Number(r.positionSec) || 0;
    if (r.playing && r.positionSyncedAt > 0) {
      pos += (Date.now() - r.positionSyncedAt) / 1000;
    }
    if (r.durationSec > 0) pos = Math.min(r.durationSec, pos);
    return Math.max(0, Number(pos.toFixed(1)));
  }

  async function pollRoomStatusOnce() {
    if (!state.cookie || !state.room?.active) return null;
    try {
      const { data } = await weapiPost('/weapi/listen/together/status/get', {});
      const info = data?.data;
      if (!info || info.inRoom === false) {
        if (state.room?.active) {
          pushLog('检测到一起听房间已结束，自动停止心跳');
          stopRoomHeartbeat();
        }
        return null;
      }
      const roomInfo = info.roomInfo || {};
      const roomId = String(roomInfo.roomId || state.room.roomId || '');
      const connStatus = String(info.status || '').toUpperCase();
      const userCount = Array.isArray(roomInfo.roomUsers) ? roomInfo.roomUsers.length : (info.inRoom ? 2 : 0);
      const ownerGone = userCount <= 1 || (connStatus && connStatus !== 'CONNECTED');

      if (ownerGone) {
        state.room.playing = false;
        state.room.userCount = userCount;
        if (!state.room.soloEmptySince) {
          state.room.soloEmptySince = Date.now();
          saveState();
          return state.room;
        }
        if (Date.now() - state.room.soloEmptySince >= 15 * 1000) {
          pushLog('检测到主人已离开一起听房间（仅剩 Bot 超过 15 秒），自动退出房间停止听歌');
          await leaveRoom('主人已离开一起听房间');
          return null;
        }
        saveState();
        return state.room;
      }
      state.room.soloEmptySince = 0;

      // 关键：从 /weapi/listen/together/sync/playlist/get 读取真实播放歌曲、播放状态、毫秒进度与歌单队列
      let songId = String(state.room.songId || '');
      let playing = state.room.playing === true;
      let posSec = getCurrentPositionSec();
      let queueIds = Array.isArray(state.room.queueIds) ? state.room.queueIds : [];
      let playMode = String(state.room.playMode || 'ORDER_LOOP');
      if (roomId) {
        try {
          const syncRes = await weapiPost('/weapi/listen/together/sync/playlist/get', { roomId });
          const pl = syncRes?.data?.data?.playlist;
          if (pl?.playMode) playMode = String(pl.playMode);
          const rawList = (playMode.includes('RANDOM') && Array.isArray(pl?.randomList) && pl.randomList.length)
            ? pl.randomList
            : (Array.isArray(pl?.displayList?.result) ? pl.displayList.result : []);
          if (rawList.length) {
            queueIds = rawList.map((x) => String(x)).filter(Boolean);
            state.room.queueIds = queueIds;
          }
          state.room.playMode = playMode;

          const cmd = syncRes?.data?.data?.playCommand;
          if (cmd && typeof cmd === 'object') {
            if (cmd.targetSongId) songId = String(cmd.targetSongId);
            playing = String(cmd.playStatus || '').toUpperCase() === 'PLAY';
            const baseMs = Number(cmd.progress) || 0;
            const seqTs = Number(cmd.serverSeq) || 0;
            const elapsedMs = (playing && seqTs > 0 && Date.now() > seqTs) ? (Date.now() - seqTs) : 0;
            posSec = Math.max(0, (baseMs + elapsedMs) / 1000);
          }

          // 自然播完自动顺延：当 playCommand 尚未更新且推算进度已超过当前曲目时长时，按歌单队列自动推进到下一首
          if (playing && songId && posSec > 0) {
            for (let hops = 0; hops < 12; hops++) {
              const curDetail = await fetchSongDetail(songId).catch(() => null);
              const dur = Number(curDetail?.durationSec || 0);
              if (!dur || posSec < dur) break;
              if (playMode.includes('SINGLE')) {
                posSec = posSec % dur;
                break;
              }
              const idx = queueIds.indexOf(songId);
              if (idx < 0 || queueIds.length <= 1) {
                posSec = dur;
                break;
              }
              posSec -= dur;
              songId = queueIds[(idx + 1) % queueIds.length];
            }
          }
        } catch (syncErr) {
          log(`[ncm] 同步一起听播放指令失败: ${syncErr?.message ?? syncErr}`);
        }
      }

      const prevSongId = state.room.songId;
      state.room.roomId = roomId;
      state.room.playing = playing;
      state.room.positionSec = posSec;
      state.room.positionSyncedAt = Date.now();
      state.room.userCount = userCount;

      if (songId && (songId !== prevSongId || !state.room.name)) {
        state.room.songId = songId;
        try {
          const detail = await fetchSongDetail(songId);
          Object.assign(state.room, detail);
          await fetchSongLyrics(songId);
          if (songId !== prevSongId) pushLog(`切歌同步：《${detail.name}》- ${detail.artist}`);
        } catch {}
        if (songId !== prevSongId) scheduleTrackChangeNotify(songId);
      } else if (songId && !lyricsMemCache.has(songId)) {
        // 重启恢复房间时补拉当前歌歌词
        await fetchSongLyrics(songId).catch(() => {});
      }
      if (state.room.durationSec > 0 && state.room.positionSec > state.room.durationSec) {
        state.room.positionSec = state.room.durationSec;
      }
      saveState();
      return state.room;
    } catch (err) {
      log(`[ncm] 同步一起听状态失败: ${err?.message ?? err}`);
      return null;
    }
  }

  function scheduleTrackChangeNotify(songId) {
    if (trackDebounceTimer) clearTimeout(trackDebounceTimer);
    const sec = cfg().trackChangeDebounceSec;
    trackDebounceTimer = setTimeout(() => {
      trackDebounceTimer = null;
      if (!state.room?.active || !state.room.playing) return;
      if (state.room.userCount <= 1) return;
      if (state.room.songId !== songId || lastNotifiedSongId === songId) return;
      lastNotifiedSongId = songId;
      if (typeof onTrackChanged === 'function') {
        void onTrackChanged({
          songId,
          room: { ...state.room, positionSec: getCurrentPositionSec() },
          cachedCard: state.songCards[songId] || null,
        });
      }
    }, sec * 1000);
    trackDebounceTimer.unref?.();
  }

  function startRoomHeartbeat() {
    stopRoomHeartbeat({ keepActive: true });
    if (!state.room) return;
    state.room.active = true;
    void pollRoomStatusOnce();
    let tickCount = 0;
    heartbeatTimer = setInterval(async () => {
      if (!state.room?.active || !state.cookie) {
        stopRoomHeartbeat();
        return;
      }
      tickCount += 1;
      // 每 8 秒同步一次播放指令与进度，每 24 秒（3 轮）发一次心跳
      if (tickCount % 3 === 1) {
        try {
          await weapiPost('/weapi/listen/together/heartbeat', {
            roomId: state.room.roomId,
            songId: state.room.songId || '',
            playStatus: state.room.playing ? 'PLAY' : 'PAUSE',
            progress: Math.round(getCurrentPositionSec() * 1000),
          });
        } catch {}
      }
      await pollRoomStatusOnce();
    }, 8 * 1000);
    heartbeatTimer.unref?.();
  }

  function stopRoomHeartbeat({ keepActive = false } = {}) {
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    if (trackDebounceTimer) { clearTimeout(trackDebounceTimer); trackDebounceTimer = null; }
    if (!keepActive && state.room) {
      state.room.active = false;
      state.room.playing = false;
      saveState();
    }
  }

  async function createOrJoinRoom({ input = '' } = {}) {
    if (!state.cookie) return { ok: false, error: '请先在控制台「网易云接入」使用小号扫码登录' };
    const trimmed = String(input || '').trim();
    if (trimmed) {
      const parsed = await resolveLinkFromText(trimmed);
      const roomId = parsed?.roomId || (/^[a-zA-Z0-9_-]{6,64}$/.test(trimmed) ? trimmed : '');
      if (!roomId) return { ok: false, error: '未识别到有效的一起听房间链接或 roomId' };
      const checkRes = await weapiPost('/weapi/listen/together/room/check', { roomId }).catch(() => null);
      if (parsed?.inviterId) {
        await weapiPost('/weapi/listen/together/play/invitation/accept', {
          refer: 'songplay_more',
          roomId,
          inviterId: parsed.inviterId,
          ...(parsed.songId ? { songId: parsed.songId } : {}),
        }).catch(() => null);
      }
      state.room = {
        roomId,
        inviteUrl: parsed?.url || `https://st.music.163.com/listen-together/share/?roomId=${roomId}`,
        active: true,
        songId: parsed?.songId || '',
        name: '',
        artist: '',
        album: '',
        coverUrl: '',
        durationSec: 0,
        positionSec: 0,
        positionSyncedAt: Date.now(),
        playing: false,
        userCount: 2,
        soloEmptySince: 0,
        playMode: 'ORDER',
      };
      if (parsed?.songId) {
        try {
          const detail = await fetchSongDetail(parsed.songId);
          Object.assign(state.room, detail);
          void fetchSongLyrics(parsed.songId);
        } catch {}
      }
      startRoomHeartbeat();
      pushLog(`已加入一起听房间：${roomId}${state.room.name ? `（当前：《${state.room.name}》）` : ''}`);
      return { ok: true, room: state.room, raw: checkRes?.data?.data || null };
    }
    // 创建新房间
    const { data } = await weapiPost('/weapi/listen/together/room/create', {});
    const roomId = String(data?.data?.roomInfo?.roomId || data?.data?.roomId || '');
    if (!roomId) {
      return { ok: false, error: data?.message || '创建一起听房间失败（可能触发风控或小号未实名/需刷新登录）' };
    }
    const inviteUrl = `https://y.music.163.com/m/listen-together?roomId=${roomId}`;
    state.room = {
      roomId,
      inviteUrl,
      active: true,
      songId: '',
      name: '',
      artist: '',
      album: '',
      coverUrl: '',
      durationSec: 0,
      positionSec: 0,
      positionSyncedAt: Date.now(),
      playing: false,
      userCount: 1,
      soloEmptySince: 0,
      playMode: 'ORDER',
    };
    startRoomHeartbeat();
    pushLog(`已创建一起听房间：${roomId}`);
    return { ok: true, room: state.room, inviteUrl };
  }

  async function leaveRoom(reason = '主动离开房间') {
    if (state.room?.roomId && state.cookie) {
      try {
        await weapiPost('/weapi/listen/together/end/v2', { roomId: state.room.roomId });
      } catch {}
    }
    stopRoomHeartbeat();
    pushLog(`已退出一起听房间（${reason}）`);
    return { ok: true };
  }

  function normalizeNcmSongIdInput(rawInput = '') {
    const s = String(rawInput ?? '').trim();
    if (!s) return '';
    if (/^\d+$/.test(s)) return s;
    const pref = /^(?:163|netease|wy|ncm)\s*[:：]\s*(\d+)$/i.exec(s);
    if (pref) return pref[1];
    const info = extractNcmLinkInfo(s);
    if (info?.songId && /^\d+$/.test(String(info.songId))) return String(info.songId);
    return '';
  }

  function normalizeTogetherPlayMode(rawMode = '') {
    const s = String(rawMode ?? '').trim().toUpperCase().replace(/[\s-]+/g, '_');
    if (!s) return '';
    if (['ORDER', 'ORDER_LOOP', 'LIST_LOOP', 'LOOP', '列表循环', '顺序', '顺序播放'].includes(s)) return 'ORDER_LOOP';
    if (['SINGLE', 'SINGLE_LOOP', 'REPEAT_ONE', 'ONE', '单曲', '单曲循环'].includes(s)) return 'SINGLE_LOOP';
    if (['RANDOM', 'SHUFFLE', '随机', '随机播放'].includes(s)) return 'RANDOM';
    return '';
  }

  async function controlQueue({ action = 'add', songId = '', query = '', playMode = '' } = {}) {
    const act = String(action || 'add').trim().toLowerCase();
    const rawQuery = String(query ?? '').trim();
    const rawSongId = String(songId ?? '').trim();

    // 1. 只读搜歌（可在进房前或房内先核对候选版本，避免盲推错版）
    if (act === 'search') {
      if (!rawQuery && !rawSongId) {
        return { ok: false, error: '搜歌请提供关键词 query' };
      }
      const directId = normalizeNcmSongIdInput(rawSongId || rawQuery);
      if (directId) {
        const detail = await fetchSongDetail(directId).catch(() => null);
        return detail
          ? { ok: true, action: 'search', query: rawQuery || directId, items: [detail] }
          : { ok: false, error: `未找到指定 songId 的歌曲信息：${directId}` };
      }
      if (/https?:\/\//i.test(rawQuery)) {
        const linkInfo = await resolveLinkFromText(rawQuery);
        if (linkInfo?.songId) {
          const detail = await fetchSongDetail(linkInfo.songId).catch(() => null);
          if (detail) return { ok: true, action: 'search', query: rawQuery, items: [detail] };
        }
      }
      const searched = await searchSongsWithMeta(rawQuery, 6);
      if (!searched.items.length && (searched.upstreamError || searched.decoyBlocked)) {
        const reason = searched.decoyBlocked ? '触发反爬蜜罐拦截' : searched.upstreamError;
        return { ok: false, error: `网易云搜歌失败（${reason}），请稍后重试或直接传入网易云歌曲链接 / songId` };
      }
      return { ok: true, action: 'search', query: rawQuery, items: searched.items };
    }

    if (!state.cookie || !state.room?.active) {
      return { ok: false, error: '当前未在一起听房间中' };
    }

    // 2. 切换播放模式（统一兼容 ORDER_LOOP / LIST_LOOP / SINGLE_LOOP / RANDOM）
    if (act === 'mode') {
      const m = normalizeTogetherPlayMode(playMode);
      if (!m) {
        return { ok: false, error: '切换播放模式请提供有效的 playMode（ORDER_LOOP / LIST_LOOP / SINGLE_LOOP / RANDOM）' };
      }
      const modeRes = await weapiPost('/weapi/listen/together/play/command/report', {
        roomId: state.room.roomId,
        commandInfo: JSON.stringify({ commandType: 'CHANGE_PLAY_MODE', playMode: m }),
      });
      const modeCode = Number(modeRes?.data?.code ?? 200);
      if (modeCode && modeCode !== 200) {
        return { ok: false, error: modeRes?.data?.message || `切换一起听播放模式失败 (code=${modeCode})` };
      }
      state.room.playMode = m;
      saveState();
      pushLog(`已切换播放模式：${m}`);
      return { ok: true, action: 'mode', playMode: m };
    }

    // 3. 解析可选的指定歌曲（支持数字 songId、netease:ID、网易云长短链、关键词相关性搜歌）
    let targetId = '';
    let matchedCandidates = null;
    if (rawSongId) {
      if (/https?:\/\//i.test(rawSongId)) {
        const parsedLink = await resolveLinkFromText(rawSongId);
        targetId = normalizeNcmSongIdInput(parsedLink?.songId || '');
      } else {
        targetId = normalizeNcmSongIdInput(rawSongId);
      }
      if (!targetId) {
        return { ok: false, error: `无效的网易云 songId：${rawSongId}（需为纯数字歌曲 ID 或网易云歌曲链接）` };
      }
    } else if (rawQuery) {
      if (/https?:\/\//i.test(rawQuery)) {
        const parsedLink = await resolveLinkFromText(rawQuery);
        targetId = normalizeNcmSongIdInput(parsedLink?.songId || '');
      }
      if (!targetId) {
        targetId = normalizeNcmSongIdInput(rawQuery);
      }
      if (!targetId) {
        const searched = await searchSongsWithMeta(rawQuery, 5);
        if (!searched.items.length) {
          if (searched.upstreamError || searched.decoyBlocked) {
            const reason = searched.decoyBlocked ? '上游返回风控无关结果已拦截' : searched.upstreamError;
            return { ok: false, error: `网易云搜歌失败（${reason}），可尝试直接发送网易云歌曲链接或 songId` };
          }
          return { ok: false, error: `未搜到与「${rawQuery}」匹配的歌曲` };
        }
        matchedCandidates = searched.items;
        targetId = searched.items[0].songId;
      }
    }

    // 4. 切歌（action === 'next'）：支持无参切房间队列下一首，也支持指定 songId / query 立即插播切歌
    if (act === 'next') {
      let queueIds = Array.isArray(state.room.queueIds) ? state.room.queueIds.map(String).filter(Boolean) : [];
      let curSongId = String(state.room.songId || '').trim();

      if (!targetId && queueIds.length <= 1) {
        try {
          const syncRes = await weapiPost('/weapi/listen/together/sync/playlist/get', { roomId: state.room.roomId });
          const pl = syncRes?.data?.data?.playlist;
          const pm = String(pl?.playMode || state.room.playMode || 'ORDER_LOOP');
          const rawList = (pm.includes('RANDOM') && Array.isArray(pl?.randomList) && pl.randomList.length)
            ? pl.randomList
            : (Array.isArray(pl?.displayList?.result) ? pl.displayList.result : []);
          if (rawList.length) {
            queueIds = rawList.map((x) => String(x)).filter(Boolean);
            state.room.queueIds = queueIds;
          }
          const cmdTarget = syncRes?.data?.data?.playCommand?.targetSongId;
          if (cmdTarget) curSongId = String(cmdTarget);
        } catch {}
      }

      let nextId = targetId;
      if (!nextId) {
        if (queueIds.length > 1) {
          const idx = curSongId ? queueIds.indexOf(curSongId) : -1;
          nextId = idx >= 0
            ? queueIds[(idx + 1) % queueIds.length]
            : (queueIds.find((id) => id !== curSongId) || queueIds[0]);
        } else if (queueIds.length === 1) {
          if (queueIds[0] !== curSongId || String(state.room.playMode || '').includes('SINGLE')) {
            nextId = queueIds[0];
          } else {
            return { ok: false, error: '当前一起听歌单仅有 1 首歌曲，请先点歌加入队列，或在 next 时传入 query / songId 直接指定切歌' };
          }
        } else {
          return { ok: false, error: '当前一起听房间歌单为空，请先点歌或传入 query / songId 指定切歌' };
        }
      }

      // 若指定切播的新歌尚未在房间歌单中，先推入歌单再发切播指令
      if (targetId && !queueIds.includes(String(nextId))) {
        const addRes = await weapiPost('/weapi/listen/together/sync/list/command/report', {
          roomId: state.room.roomId,
          commandType: 'ADD',
          addSongIds: JSON.stringify([Number(nextId)]),
          commandInfo: JSON.stringify({
            commandType: 'ADD',
            anchorSongId: curSongId || '',
            addSongIds: [Number(nextId)],
          }),
        });
        const addCode = Number(addRes?.data?.code ?? 200);
        if (addCode && addCode !== 200) {
          return { ok: false, error: addRes?.data?.message || `将歌曲加入一起听歌单失败 (code=${addCode})` };
        }
        const insIdx = curSongId ? queueIds.indexOf(curSongId) : -1;
        if (insIdx >= 0) queueIds.splice(insIdx + 1, 0, String(nextId));
        else queueIds.push(String(nextId));
        state.room.queueIds = queueIds;
      }

      const playRes = await weapiPost('/weapi/listen/together/play/command/report', {
        roomId: state.room.roomId,
        commandInfo: JSON.stringify({
          commandType: 'NEXT',
          playStatus: 'PLAY',
          targetSongId: String(nextId),
          progress: 0,
        }),
      });
      const playCode = Number(playRes?.data?.code ?? 200);
      if (playCode && playCode !== 200) {
        return { ok: false, error: playRes?.data?.message || `一起听切歌指令失败 (code=${playCode})` };
      }

      const detail = await fetchSongDetail(nextId).catch(() => {
        const cand = matchedCandidates?.find((c) => String(c.songId) === String(nextId));
        return { songId: String(nextId), name: cand?.name || String(nextId), artist: cand?.artist || '' };
      });
      Object.assign(state.room, detail, {
        songId: String(nextId),
        playing: true,
        positionSec: 0,
        positionSyncedAt: Date.now(),
      });
      saveState();
      pushLog(`已切歌至：《${detail.name}》- ${detail.artist}`);
      return { ok: true, action: 'next', songId: String(nextId), song: detail };
    }

    // 5. 点歌加入队列（action === 'add'）
    if (act === 'add') {
      if (!targetId) {
        return { ok: false, error: '推歌进房间请提供 query（歌名/歌手）或 songId' };
      }
      const curSongId = String(state.room.songId || '').trim();
      const listRes = await weapiPost('/weapi/listen/together/sync/list/command/report', {
        roomId: state.room.roomId,
        commandType: 'ADD',
        addSongIds: JSON.stringify([Number(targetId)]),
        commandInfo: JSON.stringify({
          commandType: 'ADD',
          anchorSongId: curSongId || '',
          addSongIds: [Number(targetId)],
        }),
      });
      const listCode = Number(listRes?.data?.code ?? 200);
      if (listCode && listCode !== 200) {
        return { ok: false, error: listRes?.data?.message || `向一起听歌单推歌失败 (code=${listCode})` };
      }
      const queueIds = Array.isArray(state.room.queueIds) ? state.room.queueIds.map(String).filter(Boolean) : [];
      if (!queueIds.includes(String(targetId))) {
        queueIds.push(String(targetId));
        state.room.queueIds = queueIds;
      }
      const detail = await fetchSongDetail(targetId).catch(() => {
        const cand = matchedCandidates?.find((c) => String(c.songId) === String(targetId));
        return { songId: String(targetId), name: cand?.name || String(targetId), artist: cand?.artist || '' };
      });
      if (!curSongId) {
        await weapiPost('/weapi/listen/together/play/command/report', {
          roomId: state.room.roomId,
          commandInfo: JSON.stringify({
            commandType: 'PLAY',
            playStatus: 'PLAY',
            targetSongId: String(targetId),
            progress: 0,
          }),
        }).catch(() => null);
        Object.assign(state.room, detail, {
          songId: String(targetId),
          playing: true,
          positionSec: 0,
          positionSyncedAt: Date.now(),
        });
      }
      saveState();
      pushLog(`已向一起听歌单推送：《${detail.name}》- ${detail.artist}`);
      return {
        ok: true,
        action: 'add',
        songId: String(targetId),
        song: detail,
        ...(matchedCandidates ? { candidates: matchedCandidates.slice(0, 3) } : {}),
      };
    }

    return { ok: false, error: `不支持的歌单操作 action：${action}（可选 add / next / mode / search）` };
  }

  // ── Windows 网易云启动事件钩子（平时 0 轮询 0 日志） ────────────────────
  function resolveNcmTargetProcess() {
    const raw = String(cfg().clientPath || '').trim().replace(/^["']|["']$/g, '');
    if (!raw) return { exeName: 'cloudmusic.exe', procName: 'cloudmusic', dirLower: '' };
    const normalized = path.win32.normalize(raw);
    if (/\.exe$/i.test(normalized)) {
      const exeName = path.win32.basename(normalized);
      return {
        exeName,
        procName: exeName.replace(/\.exe$/i, ''),
        dirLower: path.win32.dirname(normalized).toLowerCase(),
      };
    }
    // 填的是目录路径：优先检测目录下常见网易云可执行文件
    let exeName = 'cloudmusic.exe';
    try {
      if (fs.existsSync(normalized) && fs.statSync(normalized).isDirectory()) {
        const files = fs.readdirSync(normalized);
        const found = files.find((f) => /^cloudmusic\.exe$/i.test(f))
          || files.find((f) => /netease.*music.*\.exe$/i.test(f));
        if (found) exeName = found;
      }
    } catch {}
    return {
      exeName,
      procName: exeName.replace(/\.exe$/i, ''),
      dirLower: normalized.replace(/[\\/]+$/, '').toLowerCase(),
    };
  }

  function stopAlivePoll() {
    if (alivePollTimer) { clearInterval(alivePollTimer); alivePollTimer = null; }
  }

  function stopFallbackIdlePoll() {
    if (fallbackIdlePollTimer) { clearInterval(fallbackIdlePollTimer); fallbackIdlePollTimer = null; }
  }

  function queryWindowsClientAndSmtc() {
    return new Promise((resolve) => {
      if (platformOverride !== 'win32') { resolve({ running: false, track: null }); return; }
      const target = resolveNcmTargetProcess();
      const safeProc = target.procName.replace(/[^a-zA-Z0-9._-]/g, '') || 'cloudmusic';
      const safeDir = target.dirLower.replace(/'/g, "''");
      const ps = [
        `$procs = @(Get-Process -Name '${safeProc}' -ErrorAction SilentlyContinue);`,
        safeDir
          ? `$matched = $procs | Where-Object { try { $_.Path -and $_.Path.ToLower().StartsWith('${safeDir}') } catch { $true } }; $running = (@($matched).Count -gt 0);`
          : '$running = ($procs.Count -gt 0);',
        '$title = ""; $artist = ""; $playing = $false;',
        'if ($running) {',
        '  try {',
        '    Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null;',
        '    $mgr = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime]::RequestAsync().GetAwaiter().GetResult();',
        '    $cur = $mgr.GetCurrentSession();',
        '    if ($cur) {',
        '      $props = $cur.TryGetMediaPropertiesAsync().GetAwaiter().GetResult();',
        '      $pb = $cur.GetPlaybackInfo();',
        '      $title = [string]$props.Title;',
        '      $artist = [string]$props.Artist;',
        '      $playing = ($pb.PlaybackStatus -eq 4);',
        '    }',
        '  } catch {}',
        '}',
        '@{ running=$running; title=$title; artist=$artist; playing=$playing } | ConvertTo-Json -Compress',
      ].join(' ');
      const proc = spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      const timer = setTimeout(() => { try { proc.kill(); } catch {}; resolve({ running: state.clientRunning, track: state.localTrack }); }, 4000);
      proc.stdout?.on('data', (d) => { out += d.toString('utf8'); });
      proc.on('error', () => { clearTimeout(timer); resolve({ running: false, track: null }); });
      proc.on('exit', () => {
        clearTimeout(timer);
        try {
          const parsed = JSON.parse(out.trim());
          resolve({
            running: Boolean(parsed?.running),
            track: parsed?.title ? { title: String(parsed.title), artist: String(parsed.artist || ''), playing: Boolean(parsed.playing) } : null,
          });
        } catch {
          resolve({ running: false, track: null });
        }
      });
    });
  }

  function handleDetectedClientStarted(now = Date.now(), initialTrack = null) {
    const wasRunning = state.clientRunning;
    state.clientRunning = true;
    if (initialTrack) state.localTrack = initialTrack;
    if (!wasRunning) {
      state.clientStartedAt = now;
      startRunningAlivePoll();
      // 稍等 3 秒看是否读到 SMTC 曲目，并决定是否触发“主人独自打开网易云”客观事实通知
      setTimeout(async () => {
        const info = await queryWindowsClientAndSmtc();
        state.localTrack = info.track;
        if (!cfg().notifyOnSoloOpen) return;
        if (state.room?.active) return; // 已经在一起听中不重复打扰
        const cdMs = cfg().soloOpenCooldownMin * 60 * 1000;
        if (state.lastSoloNotifyAt > 0 && (Date.now() - state.lastSoloNotifyAt) < cdMs) return;
        state.lastSoloNotifyAt = Date.now();
        pushLog(`进程钩子触发：主人打开了网易云客户端${info.track?.title ? `（正在播放：${info.track.title}）` : ''}`);
        if (typeof onSoloClientOpened === 'function') {
          void onSoloClientOpened({ openedAt: now, track: info.track });
        }
      }, 3000).unref?.();
    }
  }

  function startFallbackIdlePoll(reason = '') {
    if (fallbackIdlePollTimer) return;
    const interval = Math.max(50, Number(idleFallbackPollMs) || 30_000);
    if (reason && wmiDegradedReason !== reason) {
      wmiDegradedReason = reason;
      const msg = `Windows WMI 事件钩子不可用（${reason}），已自动熔断 WMI 订阅并降级为 ${Math.max(1, Math.round(interval / 1000))}s 低频轻量探测，防止 WmiPrvSE.exe 高占用`;
      log(`[ncm] ${msg}`);
      pushLog(msg);
    }
    fallbackIdlePollTimer = setInterval(async () => {
      if (platformOverride !== 'win32' || !cfg().enabled || !cfg().processHookEnabled) {
        stopFallbackIdlePoll();
        return;
      }
      if (state.clientRunning) return;
      const info = await queryWindowsClientAndSmtc();
      if (info?.running) {
        handleDetectedClientStarted(Date.now(), info.track);
      }
    }, interval);
    fallbackIdlePollTimer.unref?.();
  }

  function startRunningAlivePoll() {
    if (alivePollTimer) return;
    // 仅在检测到 cloudmusic.exe 启动后，才每 10 秒检查一次存活与 SMTC 状态
    alivePollTimer = setInterval(async () => {
      const info = await queryWindowsClientAndSmtc();
      state.localTrack = info.track;
      if (!info.running) {
        state.clientRunning = false;
        state.localTrack = null;
        stopAlivePoll();
        pushLog('检测到本机网易云客户端已关闭 -> 停止运行期存活监控');
        if (cfg().autoStopOnClientExit && state.room?.active) {
          await leaveRoom('本机网易云客户端已关闭');
        }
        if (typeof onClientStopped === 'function') onClientStopped();
      }
    }, 10 * 1000);
    alivePollTimer.unref?.();
  }

  function startProcessHook() {
    stopProcessHook();
    if (platformOverride !== 'win32' || !cfg().enabled || !cfg().processHookEnabled) return;
    const target = resolveNcmTargetProcess();
    const psScript = buildNcmWmiWatcherScript(target);
    try {
      // 启动钩子时先探测一次：若网易云原本就开着，直接进入运行期 10 秒存活监控（没开则保持 0 轮询静默）
      void queryWindowsClientAndSmtc().then((initInfo) => {
        if (initInfo?.running) {
          state.clientRunning = true;
          state.clientStartedAt = Date.now();
          state.localTrack = initInfo.track;
          startRunningAlivePoll();
        }
      }).catch(() => {});

      // 若当前机器此前已确认 WMI 配额/命名空间不可用，直接走低频探测，不再反复拉起 WMI 订阅打扰 WmiPrvSE.exe
      if (wmiDegradedReason) {
        startFallbackIdlePoll(wmiDegradedReason);
        return;
      }

      const proc = spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      wmiWatcherProc = proc;
      let stderrTail = '';
      proc.stdout?.on('data', (chunk) => {
        const txt = chunk.toString('utf8');
        if (!txt.includes('NCM_STARTED')) return;
        handleDetectedClientStarted(Date.now());
      });
      proc.stderr?.on('data', (chunk) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-600);
      });
      proc.on('error', (err) => {
        if (wmiWatcherProc === proc) wmiWatcherProc = null;
        if (cfg().enabled && cfg().processHookEnabled) {
          startFallbackIdlePoll(String(err?.message || err).slice(0, 120) || 'spawn_error');
        }
      });
      proc.on('exit', (code) => {
        const wasCurrent = wmiWatcherProc === proc;
        if (wasCurrent) wmiWatcherProc = null;
        if (!wasCurrent || !cfg().enabled || !cfg().processHookEnabled) return;
        const errMatch = /NCM_WMI_ERR:([^\r\n]+)/.exec(stderrTail);
        const errSummary = errMatch?.[1]?.trim() || (code ? `exit=${code}` : '');
        if (code === 22 || errMatch) {
          startFallbackIdlePoll(errSummary || 'WMI Quota violation');
        }
      });
    } catch (err) {
      log(`[ncm] 启动网易云进程钩子失败: ${err?.message ?? err}`);
      startFallbackIdlePoll(String(err?.message || err).slice(0, 120) || 'init_error');
    }
  }

  function stopProcessHook() {
    stopAlivePoll();
    stopFallbackIdlePoll();
    if (wmiWatcherProc) {
      const proc = wmiWatcherProc;
      wmiWatcherProc = null;
      try { proc.kill(); } catch {}
    }
  }

  async function getStatusSnapshot() {
    const pos = getCurrentPositionSec();
    let lyricsWindow = { currentIndex: -1, currentLine: null, window: [] };
    let coverDataUrl = '';
    if (state.room?.songId) {
      const lyr = lyricsMemCache.get(state.room.songId);
      if (lyr) lyricsWindow = getLyricsWindow(lyr.lines, pos, 5);
      if (state.room.coverUrl) {
        const cachedCover = coverMemCache.get(state.room.songId);
        if (cachedCover) {
          coverDataUrl = cachedCover;
        } else {
          const bgCover = fetchCoverDataUrl(state.room.songId, state.room.coverUrl).catch(() => '');
          coverDataUrl = await Promise.race([
            bgCover,
            new Promise((resolve) => setTimeout(() => resolve(''), 450)),
          ]);
        }
      }
    }
    const cardsList = Object.values(state.songCards)
      .sort((a, b) => (b.listenedAt || 0) - (a.listenedAt || 0))
      .slice(0, 30);
    return {
      ok: true,
      config: cfg(),
      loggedIn: Boolean(state.cookie && state.account),
      account: state.account,
      pendingQr,
      room: state.room ? {
        ...state.room,
        positionSec: pos,
        coverDataUrl,
        cachedCard: state.room.songId ? (state.songCards[state.room.songId] || null) : null,
      } : null,
      lyrics: lyricsWindow,
      clientRunning: state.clientRunning,
      clientStartedAt: state.clientStartedAt,
      localTrack: state.localTrack,
      songCardsCount: Object.keys(state.songCards).length,
      recentCards: cardsList,
      logs: state.logs.slice(-50).reverse(),
    };
  }

  function clearLogs() {
    state.logs = [];
    saveState();
    return { ok: true };
  }

  loadState();
  setTimeout(() => { void restoreActiveRoomOnBoot(); }, 2000).unref?.();

  return {
    createQrLogin,
    checkQrLogin,
    refreshAccount,
    logoutAccount,
    createOrJoinRoom,
    leaveRoom,
    controlQueue,
    fetchSongDetail,
    fetchSongLyrics,
    searchSongs,
    resolveLinkFromText,
    prepareTrackForListening,
    saveSongCard,
    getSongCard: (songId) => state.songCards[String(songId || '').trim()] || null,
    getCurrentPositionSec,
    getLyricsWindowAt: async (songId, posSec) => {
      const lyr = await fetchSongLyrics(songId);
      return getLyricsWindow(lyr.lines, posSec, 5);
    },
    startProcessHook,
    stopProcessHook,
    syncProcessHook: () => {
      if (cfg().enabled && cfg().processHookEnabled) {
        startProcessHook();
      } else {
        stopProcessHook();
      }
    },
    getStatusSnapshot,
    clearLogs,
    getState: () => state,
  };
}
