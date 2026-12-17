import {
  buildShortPhraseTtsCacheKey,
  isEligibleShortPhraseForTtsCache,
  lookupShortPhraseTtsCache,
  storeShortPhraseTtsCache,
} from './tts-short-phrase-cache.js';
/**
 * 纯 Node 零依赖语音合成 (TTS) 引擎 (src/tts-engine.js)
 *
 * 默认使用微软免费 Edge-TTS（完整实现最新 Sec-MS-GEC v2 DRM + 时钟校准与原生 RFC 6455 WSS 客户端），
 * 同时内置系统语音兜底、Gemini 3.8 Flash TTS、OpenAI 兼容接口以及本地 GPT-SoVITS HTTP 对接。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { proxyAwareFetch } from './system-proxy.js';

const execFileAsync = promisify(execFile);

export const EDGE_TTS_VOICES = Object.freeze([
  { id: 'zh-CN-XiaoyiNeural', name: '晓伊 · 活泼少女（推荐默认）', locale: 'zh-CN' },
  { id: 'zh-CN-XiaoxiaoNeural', name: '晓晓 · 温暖自然', locale: 'zh-CN' },
  { id: 'zh-CN-YunxiNeural', name: '云希 · 阳光少年', locale: 'zh-CN' },
  { id: 'zh-CN-YunyangNeural', name: '云扬 · 沉稳播音', locale: 'zh-CN' },
  { id: 'zh-CN-liaoning-XiaobeiNeural', name: '晓北 · 东北幽默', locale: 'zh-CN' },
  { id: 'zh-CN-shaanxi-XiaoniNeural', name: '晓妮 · 陕西特色', locale: 'zh-CN' },
  { id: 'zh-TW-HsiaoChenNeural', name: '晓臻 · 台湾软萌', locale: 'zh-TW' },
]);

export const DOUBAO_TTS_VOICES = Object.freeze([
  { id: 'zh_female_vv_uranus_bigtts', name: 'Vivi 2.0 · 自然通用女声（推荐默认）', ver: '2.0' },
  { id: 'zh_female_sajiaoxuemei_uranus_bigtts', name: '撒娇学妹 2.0 · 角色扮演', ver: '2.0' },
  { id: 'zh_female_qiaopinv_uranus_bigtts', name: '俏皮女声 2.0 · 灵动活泼', ver: '2.0' },
  { id: 'zh_female_kailangjiejie_uranus_bigtts', name: '开朗姐姐 2.0 · 亲和热情', ver: '2.0' },
  { id: 'zh_female_qinqienv_uranus_bigtts', name: '亲切女声 2.0 · 温柔自然', ver: '2.0' },
  { id: 'zh_female_gufengshaoyu_uranus_bigtts', name: '古风少御 2.0 · 角色扮演', ver: '2.0' },
  { id: 'zh_female_xiaohe_uranus_bigtts', name: '小何 2.0 · 清新女声', ver: '2.0' },
  { id: 'zh_female_shuangkuaisisi_moon_bigtts', name: '爽快思思 1.0 · 清脆口语', ver: '1.0' },
  { id: 'zh_male_yangguangqingnian_moon_bigtts', name: '阳光青年 1.0 · 少年音', ver: '1.0' },
]);

export const GOOGLECLOUD_TTS_VOICES = Object.freeze([
  { id: 'cmn-CN-Wavenet-A', name: 'cmn-CN-Wavenet-A · 普通话女声 A（推荐默认）', lang: 'cmn-CN' },
  { id: 'cmn-CN-Wavenet-D', name: 'cmn-CN-Wavenet-D · 普通话女声 D（清晰自然）', lang: 'cmn-CN' },
  { id: 'cmn-CN-Wavenet-B', name: 'cmn-CN-Wavenet-B · 普通话男声 B', lang: 'cmn-CN' },
  { id: 'cmn-CN-Wavenet-C', name: 'cmn-CN-Wavenet-C · 普通话男声 C', lang: 'cmn-CN' },
  { id: 'cmn-CN-Chirp3-HD-Aoede', name: 'cmn-CN-Chirp3-HD-Aoede · 普通话高清女声 Aoede', lang: 'cmn-CN' },
  { id: 'cmn-CN-Chirp3-HD-Leda', name: 'cmn-CN-Chirp3-HD-Leda · 普通话高清少女 Leda', lang: 'cmn-CN' },
  { id: 'cmn-CN-Chirp3-HD-Kore', name: 'cmn-CN-Chirp3-HD-Kore · 普通话高清女声 Kore', lang: 'cmn-CN' },
  { id: 'cmn-CN-Chirp3-HD-Puck', name: 'cmn-CN-Chirp3-HD-Puck · 普通话高清男声 Puck', lang: 'cmn-CN' },
  { id: 'cmn-TW-Wavenet-A', name: 'cmn-TW-Wavenet-A · 台湾国语女声 A', lang: 'cmn-TW' },
  { id: 'cmn-TW-Wavenet-B', name: 'cmn-TW-Wavenet-B · 台湾国语男声 B', lang: 'cmn-TW' },
  { id: 'cmn-TW-Wavenet-C', name: 'cmn-TW-Wavenet-C · 台湾国语男声 C', lang: 'cmn-TW' },
  { id: 'yue-HK-Standard-A', name: 'yue-HK-Standard-A · 粤语女声 A', lang: 'yue-HK' },
  { id: 'yue-HK-Standard-C', name: 'yue-HK-Standard-C · 粤语女声 C', lang: 'yue-HK' },
  { id: 'yue-HK-Standard-B', name: 'yue-HK-Standard-B · 粤语男声 B', lang: 'yue-HK' },
  { id: 'yue-HK-Standard-D', name: 'yue-HK-Standard-D · 粤语男声 D', lang: 'yue-HK' },
]);

export const TTS_ENGINES = Object.freeze(['edge', 'doubao', 'system', 'gemini', 'googlecloud', 'breeze', 'fish', 'openai', 'gptsovits']);

export const GPTSOVITS_SPLIT_METHODS = Object.freeze(['cut0', 'cut1', 'cut2', 'cut3', 'cut4', 'cut5']);

export const DEFAULT_TTS_CONFIG = Object.freeze({
  enabled: false,
  engine: 'edge',
  voice: 'zh-CN-XiaoyiNeural',
  rate: '+0%',
  pitch: '+0Hz',
  fallbackToSystem: true,
  fallbackToText: true,
  maxTextChars: 180,
  autoVoiceTimeoutMs: 4800,
  doubaoApiKey: '',
  doubaoVoice: 'zh_female_vv_uranus_bigtts',
  doubaoResourceId: '',
  doubaoSpeedRatio: 1,
  geminiApiKey: '',
  geminiBaseUrl: '',
  geminiModel: 'gemini-3.8-flash-lite-tts',
  geminiVoice: 'Kore',
  googlecloudApiKey: '',
  googlecloudBaseUrl: '',
  googlecloudLanguageCode: 'cmn-CN',
  googlecloudVoice: 'cmn-CN-Wavenet-A',
  googlecloudSpeakingRate: 1,
  googlecloudPitch: 0,
  googlecloudVolumeGainDb: 0,
  googlecloudEffectsProfile: '',
  breezeApiKey: '',
  breezeBaseUrl: '',
  breezeVoiceId: '',
  breezeModelId: 'breeze-tts-2',
  breezeOutputFormat: 'mp3',
  breezeInstructions: '',
  breezeGuidanceScale: 1,
  breezeSpeakerBoost: true,
  fishApiKey: '',
  fishVoiceId: '',
  fishInstructions: '',
  openaiBaseUrl: '',
  openaiApiKey: '',
  openaiModel: 'tts-1',
  openaiVoice: 'alloy',
  gptsovitsUrl: 'http://127.0.0.1:9880/tts',
  gptsovitsRefAudio: '',
  gptsovitsPromptText: '',
  gptsovitsPromptLang: 'zh',
  gptsovitsTextLang: 'zh',
  gptsovitsSplitMethod: 'cut0',
  strictRoleVoice: false,
  roleVoices: Object.freeze({}),
});

// ── Edge-TTS Sec-MS-GEC v2 DRM 实现（对齐 rany2/edge-tts drm.py） ──────────
const EDGE_TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const EDGE_CHROMIUM_FULL_VERSION = '143.0.3650.75';
const EDGE_CHROMIUM_MAJOR = EDGE_CHROMIUM_FULL_VERSION.split('.')[0];
const EDGE_SEC_MS_GEC_VERSION = `2-${EDGE_CHROMIUM_FULL_VERSION}`;
const EDGE_ORIGIN = 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold';
const EDGE_UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${EDGE_CHROMIUM_MAJOR}.0.0.0 Safari/537.36 Edg/${EDGE_CHROMIUM_MAJOR}.0.0.0`;

const WIN_EPOCH_SEC = 11644473600;

const SHA256_INITIAL = Uint32Array.from([
  0x6A09E667, 0xBB67AE85, 0x3C6EF372, 0xA54FF53A,
  0x510E527F, 0x9B05688C, 0x1F83D9AB, 0x5BE0CD19,
]);
const SHA256_STATE = Uint32Array.from([
  0xFD9FBEA2, 0x91243CE7, 0xBE499094, 0xCD2E1E0A,
  0x6C006F49, 0x04BD35AB, 0xFEB0A7E4, 0x03EFFBD2,
]);
const SHA256_SCHEDULE = Uint32Array.from([
  0xEB24BF9E, 0x1558691F, 0xA0C09EE2, 0x0CFA32BA,
  0xA622EE8C, 0xD1DD9491, 0xC0DD25A0, 0xF9E70AB6,
  0xF0C31573, 0x7058CE4E, 0x7188E606, 0x00E5AB33,
  0xD258B060, 0x72766564,
]);
const SHA256_ROUND_CONSTANTS = Uint32Array.from([
  0x428A2F98, 0x71374491, 0xB5C0FBCF, 0xE9B5DBA5, 0x3956C25B, 0x59F111F1, 0x923F82A4, 0xAB1C5ED5,
  0xD807AA98, 0x12835B01, 0x243185BE, 0x550C7DC3, 0x72BE5D74, 0x80DEB1FE, 0x9BDC06A7, 0xC19BF174,
  0xE49B69C1, 0xEFBE4786, 0x0FC19DC6, 0x240CA1CC, 0x2DE92C6F, 0x4A7484AA, 0x5CB0A9DC, 0x76F988DA,
  0x983E5152, 0xA831C66D, 0xB00327C8, 0xBF597FC7, 0xC6E00BF3, 0xD5A79147, 0x06CA6351, 0x14292967,
  0x27B70A85, 0x2E1B2138, 0x4D2C6DFC, 0x53380D13, 0x650A7354, 0x766A0ABB, 0x81C2C92E, 0x92722C85,
  0xA2BFE8A1, 0xA81A664B, 0xC24B8B70, 0xC76C51A3, 0xD192E819, 0xD6990624, 0xF40E3585, 0x106AA070,
  0x19A4C116, 0x1E376C08, 0x2748774C, 0x34B0BCB5, 0x391C0CB3, 0x4ED8AA4A, 0x5B9CCA4F, 0x682E6FF3,
  0x748F82EE, 0x78A5636F, 0x84C87814, 0x8CC70208, 0x90BEFFFA, 0xA4506CEB, 0xBEF9A3F7, 0xC67178F2,
]);
const SHA256_ADJUSTMENT = 0xC9DC06A7;
const SHA256_BLOCK_CONSTANTS = Uint32Array.from([
  ...SHA256_ROUND_CONSTANTS.slice(0, 14),
  SHA256_ADJUSTMENT,
  ...SHA256_ROUND_CONSTANTS.slice(15),
]);
const SHA256_SIGMA0_ADJUSTMENT = 0x059C0B80;
const SHA256_SIGMA1_ADJUSTMENT = 0x000B92C0;

const CS64_COEFFICIENTS = [
  [0xE82E91B1, 0xB32700D0],
  [0x44DE24C6, 0x88DFF51D],
  [0x3BEB65BC, 0x29514038],
  [0xC89C5933, 0xB328CBDF],
  [0x8D1EC211, 0xD405B4D5],
  [0x314EF5D5, 0x26E55F3C],
  [0xE92491B1, 0x607801C6],
  [0xF0A5B9D5, 0x82B2C1FB],
  [0x06064CF3, 0xFA51A3DA],
  [0xDA79FA60, 0x207CC464],
  [0xBED20560, 0x3C3C74F3],
  [0x89F9C9F8, 0xD2D14B61],
  [0x35FA38C6, 0xBB04A2C1],
  [0xCB49E3C6, 0xC5626167],
];
const CS64_FACTOR = 0x82893933;
const CS64_ADJUSTMENT0 = 0xF2F90B1A;
const CS64_ADJUSTMENT1 = 0x0B1A0000;

let clockSkewSeconds = 0;

function rotr32(v, n) {
  return ((v >>> n) | (v << (32 - n))) >>> 0;
}

function rol16(v) {
  return (((v << 16) | (v >>> 16)) >>> 0);
}

function sigma0(v) {
  return (rotr32(v, 7) ^ rotr32(v, 18) ^ (v >>> 3)) >>> 0;
}

function sigma1(v) {
  return (rotr32(v, 17) ^ rotr32(v, 19) ^ (v >>> 10)) >>> 0;
}

function sha256Rounds(state, words, firstRound = 0) {
  let [a, b, c, d, e, f, g, h] = state;
  const constants = firstRound === 14 ? SHA256_BLOCK_CONSTANTS : SHA256_ROUND_CONSTANTS;
  for (let i = firstRound; i < 64; i += 1) {
    const S1 = (rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25)) >>> 0;
    const ch = ((e & f) ^ ((~e) & g)) >>> 0;
    const t1 = (h + S1 + ch + constants[i] + words[i]) >>> 0;
    const S0 = (rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22)) >>> 0;
    const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
    const t2 = (S0 + maj) >>> 0;
    h = g;
    g = f;
    f = e;
    e = (d + t1) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (t1 + t2) >>> 0;
  }
  return [a, b, c, d, e, f, g, h];
}

function expandSha256Schedule(words, firstWord = 16) {
  for (let i = firstWord; i < 64; i += 1) {
    words[i] = (sigma1(words[i - 2]) + words[i - 7] + sigma0(words[i - 15]) + words[i - 16]) >>> 0;
  }
}

function readUintBE(buf, offset, len) {
  let val = 0;
  for (let i = 0; i < len; i += 1) {
    val = ((val * 256) + buf[offset + i]) >>> 0;
  }
  return val >>> 0;
}

function drmSha256Digest(data) {
  if (data.length < 7) throw new Error('Token salt must contain at least seven bytes');
  const words0 = new Uint32Array(64);
  words0[14] = readUintBE(data, 0, 3);
  words0[15] = readUintBE(data, 3, 4);
  for (let i = 16; i < 30; i += 1) {
    let v = SHA256_SCHEDULE[i - 16];
    if (i - 2 >= 14) {
      const s1 = sigma1(words0[i - 2]);
      v = (v + (i === 16 ? ((s1 ^ SHA256_SIGMA1_ADJUSTMENT) >>> 0) : s1)) >>> 0;
    }
    if (i - 7 >= 14) {
      v = (v + words0[i - 7]) >>> 0;
    }
    if (i - 15 >= 14) {
      const s0 = sigma0(words0[i - 15]);
      v = (v + (i === 29 ? ((s0 ^ SHA256_SIGMA0_ADJUSTMENT) >>> 0) : s0)) >>> 0;
    }
    words0[i] = v >>> 0;
  }
  words0[30] = (
    sigma1(words0[28])
    + words0[23]
    + sigma0(words0[15])
    + words0[14]
    + SHA256_ADJUSTMENT
    - SHA256_ROUND_CONSTANTS[14]
  ) >>> 0;
  expandSha256Schedule(words0, 31);
  const working0 = sha256Rounds(SHA256_STATE, words0, 14);
  let state = Array.from({ length: 8 }, (_, idx) => (SHA256_INITIAL[idx] + working0[idx]) >>> 0);

  const rem = data.subarray(7);
  const totalBytes = 57 + data.length;
  const zeroPadLen = (55 - (totalBytes % 64) + 64) % 64;
  const padded = Buffer.alloc(rem.length + 1 + zeroPadLen + 8);
  rem.copy(padded, 0);
  padded[rem.length] = 0x80;
  const bitLen = BigInt(totalBytes) * 8n;
  padded.writeBigUInt64BE(bitLen, padded.length - 8);

  const blockWords = new Uint32Array(64);
  for (let off = 0; off < padded.length; off += 64) {
    for (let j = 0; j < 16; j += 1) {
      blockWords[j] = padded.readUInt32BE(off + j * 4);
    }
    expandSha256Schedule(blockWords, 16);
    const working = sha256Rounds(state, blockWords, 0);
    state = state.map((x, idx) => (x + working[idx]) >>> 0);
  }
  const out = Buffer.alloc(32);
  for (let i = 0; i < 8; i += 1) out.writeUInt32BE(state[i], i * 4);
  return out;
}

function wordsLe4Even(data) {
  const padLen = (-data.length % 4 + 4) % 4;
  const buf = padLen ? Buffer.concat([data, Buffer.alloc(padLen)]) : data;
  const words = [];
  for (let off = 0; off < buf.length; off += 4) {
    words.push(buf.readUInt32LE(off));
  }
  if (words.length % 2 === 1) words.push(0);
  return words;
}

function drmCs64Digest(data, digest) {
  const keyA = (digest.readUInt32LE(0) | 1) >>> 0;
  const keyB = (digest.readUInt32LE(4) | 1) >>> 0;
  const factorA = Math.imul(keyA, CS64_FACTOR) >>> 0;
  const factorB = Math.imul(keyB, CS64_FACTOR) >>> 0;
  const terms = CS64_COEFFICIENTS.map(([coeff], idx) => Math.imul(coeff, idx % 2 === 0 ? factorA : factorB) >>> 0);
  const offsets = CS64_COEFFICIENTS.map(([, offset]) => offset >>> 0);

  const prefixed = Buffer.concat([Buffer.from([0]), data]);
  const words = wordsLe4Even(prefixed);
  for (let idx = 0; idx < words.length; idx += 1) {
    const w = words[idx];
    let term = Math.imul(w, idx % 2 === 0 ? keyA : keyB) >>> 0;
    let offset = Math.imul(rol16(w), idx % 2 === 0 ? 0xEF0569FB : 0xC31713DB) >>> 0;
    if (idx === 0) {
      term = (term + (Math.imul(CS64_ADJUSTMENT0, factorA) >>> 0)) >>> 0;
      offset = (offset + CS64_ADJUSTMENT1) >>> 0;
    }
    terms.push(term);
    offsets.push(offset);
  }

  let swapAcc = 0;
  let swapLast = 0;
  let state = 0;
  let acc = 0n;

  for (let idx = 0; idx < terms.length; idx += 2) {
    const x = terms[idx];
    const y = terms[idx + 1];

    let t = rol16((offsets[idx] + x) >>> 0);
    let q = Math.imul(t, 0x76F50F34) >>> 0;
    swapAcc = (swapAcc + ((Math.imul(rol16(q), 0xC3EFEA97) + q) >>> 0)) >>> 0;

    t = rol16((offsets[idx + 1] + y) >>> 0);
    q = Math.imul(t, 0x1881CE3C) >>> 0;
    swapLast = (Math.imul(rol16(q), 0x35BD1EC9) + q) >>> 0;
    swapAcc = (swapAcc + swapLast) >>> 0;

    state = (Math.imul(state, keyA) + x) >>> 0;
    state = Math.imul(rol16(state), 0xCF98B111) >>> 0;
    state = Math.imul(rol16(state), 0x87085B9F) >>> 0;
    state = Math.imul(rol16(state), 0x12CEB96D) >>> 0;
    state = Math.imul(rol16(state), 0x257E1D83) >>> 0;
    acc += BigInt(state);

    let tb = (Math.imul(state, keyB) + y) >>> 0;
    tb = Math.imul(rol16(tb), 0xA27416F5) >>> 0;
    tb = Math.imul(rol16(tb), 0xD38396FF) >>> 0;
    state = Math.imul(rol16(Math.imul(rol16(tb), 0x7C932B89) >>> 0), 0xBFA49F69) >>> 0;
    acc += BigInt(state);
  }

  const accLow = Number(acc & 0xFFFFFFFFn) >>> 0;
  const out = Buffer.alloc(8);
  out.writeUInt32LE((swapLast ^ state) >>> 0, 0);
  out.writeUInt32LE((swapAcc ^ accLow) >>> 0, 4);
  return {
    cs64Hex: out.toString('hex').toUpperCase(),
  };
}

/**
 * 生成微软 Edge-TTS Sec-MS-GEC v2 令牌（格式：`<16 hex>-<64 hex>`）。
 */
export function generateSecMsGecV2(unixSeconds = null) {
  const baseSec = unixSeconds === null || unixSeconds === undefined
    ? (Date.now() / 1000 + clockSkewSeconds)
    : Number(unixSeconds);
  let ticks = baseSec + WIN_EPOCH_SEC;
  ticks -= ticks % 300;
  const ticks100Ns = BigInt(Math.round(ticks)) * 10000000n;
  const payload = Buffer.from(`${ticks100Ns.toString()}${EDGE_TRUSTED_CLIENT_TOKEN}`, 'ascii');
  const sha = drmSha256Digest(payload);
  const { cs64Hex } = drmCs64Digest(payload, sha);
  return `${cs64Hex}-${sha.toString('hex').toUpperCase()}`;
}

// ── 配置归一化、脱敏与口语文本清洗 ────────────────────────────────────────

function cleanStr(val, max = 300) {
  return String(val ?? '').replace(/[\u0000-\u001f\u007f]+/g, '').trim().slice(0, max);
}

function normalizeRate(raw) {
  const s = cleanStr(raw, 16);
  const m = /^([+-]?\d{1,3})%$/.exec(s);
  if (!m) return '+0%';
  const n = Math.max(-50, Math.min(100, Number(m[1])));
  return `${n >= 0 ? '+' : ''}${n}%`;
}

function normalizePitch(raw) {
  const s = cleanStr(raw, 16);
  const m = /^([+-]?\d{1,3})Hz$/i.exec(s);
  if (!m) return '+0Hz';
  const n = Math.max(-50, Math.min(50, Number(m[1])));
  return `${n >= 0 ? '+' : ''}${n}Hz`;
}

function normalizeRoleVoiceEntry(rawEntry) {
  if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) return null;
  const out = {};
  const eng = cleanStr(rawEntry.engine, 24);
  if (eng && TTS_ENGINES.includes(eng)) out.engine = eng;
  const rawVoice = cleanStr(rawEntry.voice, 80);
  if (/^[A-Za-z0-9_-]{3,80}$/.test(rawVoice)) out.voice = rawVoice;
  if (cleanStr(rawEntry.rate, 16)) out.rate = normalizeRate(rawEntry.rate);
  if (cleanStr(rawEntry.pitch, 16)) out.pitch = normalizePitch(rawEntry.pitch);
  const strFields = [
    ['doubaoVoice', 100],
    ['geminiVoice', 80],
    ['googlecloudVoice', 100],
    ['googlecloudLanguageCode', 24],
    ['breezeVoiceId', 120],
    ['breezeInstructions', 300],
    ['fishVoiceId', 100],
    ['fishInstructions', 300],
    ['openaiVoice', 80],
    ['gptsovitsUrl', 240],
    ['gptsovitsRefAudio', 260],
    ['gptsovitsPromptText', 240],
    ['gptsovitsPromptLang', 16],
    ['gptsovitsTextLang', 16],
  ];
  for (const [field, maxLen] of strFields) {
    const v = cleanStr(rawEntry[field], maxLen);
    if (v) out[field] = v;
  }
  const split = cleanStr(rawEntry.gptsovitsSplitMethod, 16);
  if (GPTSOVITS_SPLIT_METHODS.includes(split)) out.gptsovitsSplitMethod = split;
  return Object.keys(out).length > 0 ? out : null;
}

function normalizeRoleVoicesMap(rawMap) {
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return {};
  const out = {};
  for (const [rawName, rawEntry] of Object.entries(rawMap)) {
    if (Object.keys(out).length >= 40) break;
    const roleName = cleanStr(rawName, 64);
    if (!roleName || roleName === '__proto__' || roleName === 'constructor' || roleName === 'prototype') continue;
    const entry = normalizeRoleVoiceEntry(rawEntry);
    if (entry) out[roleName] = entry;
  }
  return out;
}

export function normalizeTtsConfig(raw = {}, prev = null) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const old = prev && typeof prev === 'object' && !Array.isArray(prev) ? prev : {};
  const merged = { ...DEFAULT_TTS_CONFIG, ...old, ...src };
  const engine = TTS_ENGINES.includes(String(merged.engine || '').trim())
    ? String(merged.engine).trim()
    : DEFAULT_TTS_CONFIG.engine;
  const clamp = (v, min, max, def) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : def;
  };
  const pickKey = (field, clearKey) => {
    if (Object.prototype.hasOwnProperty.call(src, field)) {
      const val = cleanStr(src[field], 300);
      if (val) return val;
      if (clearKey && src[clearKey] === true) return '';
    }
    return cleanStr(old[field], 300);
  };
  const rawVoice = cleanStr(merged.voice, 80);
  const safeVoice = /^[A-Za-z0-9_-]{3,80}$/.test(rawVoice) ? rawVoice : DEFAULT_TTS_CONFIG.voice;
  const rawSpeed = Number(merged.doubaoSpeedRatio);
  const doubaoSpeedRatio = Number.isFinite(rawSpeed)
    ? Math.min(2, Math.max(0.5, Number(rawSpeed.toFixed(2))))
    : DEFAULT_TTS_CONFIG.doubaoSpeedRatio;
  const clampFloat = (v, min, max, def, digits = 2) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Number(n.toFixed(digits)))) : def;
  };
  const googlecloudVoice = cleanStr(merged.googlecloudVoice, 100) || DEFAULT_TTS_CONFIG.googlecloudVoice;
  const rawGcLang = cleanStr(merged.googlecloudLanguageCode, 24);
  const inferredGcLang = /^([a-z]{2,3}-[A-Z]{2})(?:-|$)/.exec(googlecloudVoice)?.[1] || DEFAULT_TTS_CONFIG.googlecloudLanguageCode;
  const googlecloudLanguageCode = rawGcLang || inferredGcLang;
  const rawSplit = cleanStr(merged.gptsovitsSplitMethod, 16);
  const gptsovitsSplitMethod = GPTSOVITS_SPLIT_METHODS.includes(rawSplit)
    ? rawSplit
    : DEFAULT_TTS_CONFIG.gptsovitsSplitMethod;

  return {
    enabled: merged.enabled === true,
    engine,
    voice: safeVoice,
    rate: normalizeRate(merged.rate),
    pitch: normalizePitch(merged.pitch),
    fallbackToSystem: merged.fallbackToSystem !== false,
    fallbackToText: merged.fallbackToText !== false,
    maxTextChars: clamp(merged.maxTextChars, 20, 400, DEFAULT_TTS_CONFIG.maxTextChars),
    autoVoiceTimeoutMs: clamp(merged.autoVoiceTimeoutMs, 500, 20000, DEFAULT_TTS_CONFIG.autoVoiceTimeoutMs),
    doubaoApiKey: pickKey('doubaoApiKey', 'clearDoubaoSecret'),
    doubaoVoice: cleanStr(merged.doubaoVoice, 100) || DEFAULT_TTS_CONFIG.doubaoVoice,
    doubaoResourceId: cleanStr(merged.doubaoResourceId, 60),
    doubaoSpeedRatio,
    geminiApiKey: pickKey('geminiApiKey', 'clearGeminiSecret'),
    geminiBaseUrl: cleanStr(merged.geminiBaseUrl, 240).replace(/\/+$/, ''),
    geminiModel: cleanStr(merged.geminiModel, 80) || DEFAULT_TTS_CONFIG.geminiModel,
    geminiVoice: cleanStr(merged.geminiVoice, 80) || DEFAULT_TTS_CONFIG.geminiVoice,
    googlecloudApiKey: pickKey('googlecloudApiKey', 'clearGooglecloudSecret'),
    googlecloudBaseUrl: cleanStr(merged.googlecloudBaseUrl, 240).replace(/\/+$/, ''),
    googlecloudLanguageCode,
    googlecloudVoice,
    googlecloudSpeakingRate: clampFloat(merged.googlecloudSpeakingRate, 0.25, 4.0, DEFAULT_TTS_CONFIG.googlecloudSpeakingRate, 2),
    googlecloudPitch: clampFloat(merged.googlecloudPitch, -20.0, 20.0, DEFAULT_TTS_CONFIG.googlecloudPitch, 1),
    googlecloudVolumeGainDb: clampFloat(merged.googlecloudVolumeGainDb, -96.0, 16.0, DEFAULT_TTS_CONFIG.googlecloudVolumeGainDb, 1),
    googlecloudEffectsProfile: cleanStr(merged.googlecloudEffectsProfile, 80),
    breezeApiKey: pickKey('breezeApiKey', 'clearBreezeSecret'),
    breezeBaseUrl: cleanStr(merged.breezeBaseUrl, 240).replace(/\/+$/, ''),
    breezeVoiceId: cleanStr(merged.breezeVoiceId, 120),
    breezeModelId: cleanStr(merged.breezeModelId, 80) || DEFAULT_TTS_CONFIG.breezeModelId,
    breezeOutputFormat: cleanStr(merged.breezeOutputFormat, 16).toLowerCase() === 'wav' ? 'wav' : 'mp3',
    breezeInstructions: cleanStr(merged.breezeInstructions, 300),
    breezeGuidanceScale: clampFloat(merged.breezeGuidanceScale, 1.0, 10.0, DEFAULT_TTS_CONFIG.breezeGuidanceScale, 1),
    breezeSpeakerBoost: merged.breezeSpeakerBoost !== false,
    fishApiKey: pickKey('fishApiKey', 'clearFishSecret'),
    fishVoiceId: cleanStr(merged.fishVoiceId, 100),
    fishInstructions: cleanStr(merged.fishInstructions, 300),
    openaiBaseUrl: cleanStr(merged.openaiBaseUrl, 240).replace(/\/+$/, ''),
    openaiApiKey: pickKey('openaiApiKey', 'clearOpenaiSecret'),
    openaiModel: cleanStr(merged.openaiModel, 80) || DEFAULT_TTS_CONFIG.openaiModel,
    openaiVoice: cleanStr(merged.openaiVoice, 80) || DEFAULT_TTS_CONFIG.openaiVoice,
    gptsovitsUrl: cleanStr(merged.gptsovitsUrl, 240) || DEFAULT_TTS_CONFIG.gptsovitsUrl,
    gptsovitsRefAudio: cleanStr(merged.gptsovitsRefAudio, 260),
    gptsovitsPromptText: cleanStr(merged.gptsovitsPromptText, 240),
    gptsovitsPromptLang: cleanStr(merged.gptsovitsPromptLang, 16) || 'zh',
    gptsovitsTextLang: cleanStr(merged.gptsovitsTextLang, 16) || 'zh',
    gptsovitsSplitMethod,
    strictRoleVoice: merged.strictRoleVoice === true,
    roleVoices: normalizeRoleVoicesMap(merged.roleVoices),
  };
}

/**
 * 按当前会话激活角色名解析专属 TTS 配置，并执行严格角色音色保护（防机械音 / 跨角色串音）。
 */
export function resolveRoleTtsConfig(baseConfig = {}, roleName = '') {
  const cfg = normalizeTtsConfig(baseConfig);
  const cleanRole = cleanStr(roleName, 64);
  const roleMap = cfg.roleVoices && typeof cfg.roleVoices === 'object' ? cfg.roleVoices : {};
  const roleKeys = Object.keys(roleMap);
  let matchedKey = '';
  if (cleanRole) {
    if (Object.prototype.hasOwnProperty.call(roleMap, cleanRole)) {
      matchedKey = cleanRole;
    } else {
      const lower = cleanRole.toLowerCase();
      matchedKey = roleKeys.find((k) => k.toLowerCase() === lower) || '';
    }
  }
  const entry = matchedKey ? roleMap[matchedKey] : null;
  const hasRoleBinding = Boolean(entry);
  const effective = { ...cfg };
  if (entry) {
    for (const [k, v] of Object.entries(entry)) {
      if (v !== undefined && v !== null && v !== '') {
        effective[k] = v;
      }
    }
    if (entry.googlecloudVoice && !entry.googlecloudLanguageCode) {
      const inferred = /^([a-z]{2,3}-[A-Z]{2})(?:-|$)/.exec(entry.googlecloudVoice)?.[1];
      if (inferred) effective.googlecloudLanguageCode = inferred;
    }
  }
  let blockedByStrictRole = false;
  let strictBlockReason = '';
  if (cfg.strictRoleVoice === true) {
    effective.fallbackToSystem = false;
    if (cleanRole && roleKeys.length > 0 && !hasRoleBinding) {
      blockedByStrictRole = true;
      strictBlockReason = `角色「${cleanRole}」尚未绑定专属声线，已启用严格角色音色保护（禁止串音回退默认音色）`;
    }
  }
  return {
    config: effective,
    roleName: matchedKey || cleanRole,
    hasRoleBinding,
    strictRoleVoice: cfg.strictRoleVoice === true,
    blockedByStrictRole,
    strictBlockReason,
  };
}

export function maskTtsConfig(cfg = {}) {
  const norm = normalizeTtsConfig(cfg);
  const { doubaoApiKey, geminiApiKey, googlecloudApiKey, breezeApiKey, fishApiKey, openaiApiKey, ...rest } = norm;
  return {
    ...rest,
    hasDoubaoApiKey: Boolean(doubaoApiKey),
    hasGeminiApiKey: Boolean(geminiApiKey),
    hasGooglecloudApiKey: Boolean(googlecloudApiKey),
    hasBreezeApiKey: Boolean(breezeApiKey),
    hasFishApiKey: Boolean(fishApiKey),
    hasOpenaiApiKey: Boolean(openaiApiKey),
  };
}

/**
 * 剥离 TTS 舞台动作与 Fish Drama 3 表演标签（用于 L0 记忆落盘、活动日志与纯文本降级兜底）。
 */
export function stripTtsPerformanceMarkup(rawText) {
  return String(rawText ?? '')
    .replace(/\{\{\s*k\s*[:：]\s*[^}]+?\s*\}\}/gi, ' ')
    .replace(/\[[^\]\r\n]{1,80}\]/g, ' ')
    .replace(/\[[^\]\r\n]*$/g, ' ')
    .replace(/<\/?[a-zA-Z][a-zA-Z0-9_-]{0,24}(?:\s+[^>\r\n]{0,60})?>/g, ' ')
    .replace(/<[^>\r\n]*$/g, ' ')
    .replace(/[（(][^）()\r\n]{1,30}[）)]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function balanceFishDramaTags(raw) {
  let s = String(raw ?? '')
    .replace(/\[[^\]\r\n]*$/, '')
    .replace(/<[^>\r\n]*$/, '');
  const tagRe = /<(\/?)([a-zA-Z][a-zA-Z0-9_-]{0,24})(?:\s+[^>\r\n]{0,60})?>/g;
  const stack = [];
  let out = '';
  let lastIdx = 0;
  let match;
  while ((match = tagRe.exec(s)) !== null) {
    out += s.slice(lastIdx, match.index);
    lastIdx = match.index + match[0].length;
    const isClose = match[1] === '/';
    const tagName = match[2];
    if (!isClose) {
      stack.push(tagName);
      out += match[0];
    } else if (stack.length > 0 && stack[stack.length - 1].toLowerCase() === tagName.toLowerCase()) {
      const opened = stack.pop();
      out += `</${opened}>`;
    }
  }
  out += s.slice(lastIdx);
  while (stack.length > 0) {
    out += `</${stack.pop()}>`;
  }
  return out
    .replace(/<([a-zA-Z][a-zA-Z0-9_-]{0,24})(?:\s+[^>\r\n]{0,60})?>\s*<\/\1>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 口语预处理：清洗 Markdown、URL、括号舞台动作与 Emoji，避免 TTS 机械读出符号。
 * 当 preserveDirections=true（Fish Audio Drama 3）时保留内联 [...] 舞台指令与 <whisper> 等闭合标签，并在截断后自动配平。
 */
export function cleanTextForTts(rawText, maxChars = 180, preserveDirections = false) {
  let s = String(rawText ?? '');
  if (!s.trim()) return '';
  s = s
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\{\{\s*k\s*[:：]\s*[^}]+?\s*\}\}/gi, ' ')
    // 过滤圆括号舞台动作如 （小声嘀咕） / (笑)
    .replace(/[（(][^）()\r\n]{1,30}[）)]/g, ' ')
    // 过滤 Emoji 符号段，防止念出奇怪名字或空白卡顿
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, ' ');
  if (preserveDirections) {
    s = s
      .replace(/\[CQ:[^\]\r\n]*\]/gi, ' ')
      .replace(/[*_~#]+/g, ' ');
  } else {
    s = s
      .replace(/\[[^\]\r\n]{1,80}\]/g, ' ')
      .replace(/<\/?[a-zA-Z][a-zA-Z0-9_-]{0,24}(?:\s+[^>\r\n]{0,60})?>/g, ' ')
      .replace(/[*_~>#]+/g, ' ');
  }
  s = s
    .replace(/[\r\n]+/g, '，')
    .replace(/\s+/g, ' ')
    .trim();
  const limit = Math.max(20, Math.min(400, Number(maxChars) || 180));
  if (s.length > limit) {
    s = s.slice(0, limit).trim();
  }
  if (preserveDirections) {
    s = balanceFishDramaTags(s);
    if (!stripTtsPerformanceMarkup(s)) return '';
  }
  return s;
}

function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function createTtsAbortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) {
    if (!reason.code) reason.code = 'AUTO_VOICE_ABORTED';
    return reason;
  }
  const err = new Error(typeof reason === 'string' && reason ? reason : 'TTS 合成请求已取消');
  err.name = 'AbortError';
  err.code = 'AUTO_VOICE_ABORTED';
  return err;
}

function isTtsAbortError(err, signal = null) {
  return Boolean(
    signal?.aborted
    || err?.name === 'AbortError'
    || err?.code === 'AUTO_VOICE_TIMEOUT'
    || err?.code === 'AUTO_VOICE_ABORTED'
    || err?.code === 'ABORT_ERR'
  );
}

function composeTtsSignal(signal, timeoutMs = 45_000) {
  if (signal?.aborted) throw createTtsAbortError(signal);
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeoutSignal;
  return typeof AbortSignal.any === 'function'
    ? AbortSignal.any([signal, timeoutSignal])
    : signal;
}

export async function raceWithAbortSignal(promise, signal, onAbort = null) {
  if (!signal) return promise;
  if (signal.aborted) {
    if (typeof onAbort === 'function') { try { onAbort(); } catch {} }
    throw createTtsAbortError(signal);
  }
  let onAbortHandler = null;
  try {
    return await Promise.race([
      Promise.resolve(promise).catch((err) => {
        if (signal.aborted) throw createTtsAbortError(signal);
        throw err;
      }),
      new Promise((_, reject) => {
        onAbortHandler = () => {
          if (typeof onAbort === 'function') { try { onAbort(); } catch {} }
          reject(createTtsAbortError(signal));
        };
        signal.addEventListener('abort', onAbortHandler, { once: true });
      }),
    ]);
  } finally {
    if (onAbortHandler) {
      try { signal.removeEventListener('abort', onAbortHandler); } catch {}
    }
  }
}

// ── Edge-TTS 原生 RFC 6455 WSS 客户端 ────────────────────────────────────────
function runEdgeWsOnce(text, { voice, rate, pitch, timeoutMs = 15000, signal = null }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createTtsAbortError(signal));
      return;
    }
    const gec = generateSecMsGecV2();
    const connId = crypto.randomUUID().replace(/-/g, '');
    const muid = crypto.randomBytes(16).toString('hex').toUpperCase();
    const wsKey = crypto.randomBytes(16).toString('base64');
    const reqPath = `/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=${EDGE_TRUSTED_CLIENT_TOKEN}&Sec-MS-GEC=${gec}&Sec-MS-GEC-Version=${EDGE_SEC_MS_GEC_VERSION}&ConnectionId=${connId}`;

    const req = https.request({
      hostname: 'speech.platform.bing.com',
      port: 443,
      path: reqPath,
      method: 'GET',
      headers: {
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Key': wsKey,
        'Sec-WebSocket-Version': '13',
        'User-Agent': EDGE_UA,
        Origin: EDGE_ORIGIN,
        Pragma: 'no-cache',
        'Cache-Control': 'no-cache',
        'Accept-Encoding': 'gzip, deflate, br',
        'Accept-Language': 'en-US,en;q=0.9',
        Cookie: `muid=${muid};`,
      },
    });

    let settled = false;
    let upgradedSocket = null;
    let sawTurnEnd = false;
    const onAbort = () => {
      try { req.destroy(); } catch {}
      try { upgradedSocket?.destroy(); } catch {}
      finishErr(createTtsAbortError(signal));
    };
    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      reject(err);
    };
    const finishOk = (buf) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      resolve(buf);
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      try { req.destroy(); } catch {}
      try { upgradedSocket?.destroy(); } catch {}
      finishErr(new Error('Edge-TTS WebSocket 超时'));
    }, timeoutMs);
    timer.unref?.();

    req.on('response', (res) => {
      clearTimeout(timer);
      const err = new Error(`Edge-TTS HTTP ${res.statusCode} ${res.statusMessage || ''}`.trim());
      err.statusCode = res.statusCode;
      err.serverDate = res.headers?.date || '';
      res.resume();
      finishErr(err);
    });

    req.on('error', (err) => {
      clearTimeout(timer);
      try { upgradedSocket?.destroy(); } catch {}
      finishErr(err);
    });

    req.on('upgrade', (_res, socket, head) => {
      upgradedSocket = socket;
      const sendFrame = (msg, opcode = 0x81) => {
        const payload = Buffer.isBuffer(msg) ? msg : Buffer.from(msg, 'utf8');
        const mask = crypto.randomBytes(4);
        let header;
        if (payload.length < 126) {
          header = Buffer.from([opcode, 0x80 | payload.length]);
        } else if (payload.length < 65536) {
          header = Buffer.alloc(4);
          header[0] = opcode;
          header[1] = 0x80 | 126;
          header.writeUInt16BE(payload.length, 2);
        } else {
          header = Buffer.alloc(10);
          header[0] = opcode;
          header[1] = 0x80 | 127;
          header.writeBigUInt64BE(BigInt(payload.length), 2);
        }
        const masked = Buffer.allocUnsafe(payload.length);
        for (let i = 0; i < payload.length; i += 1) {
          masked[i] = payload[i] ^ mask[i & 3];
        }
        socket.write(Buffer.concat([header, mask, masked]));
      };

      let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
      const chunks = [];
      let fragOpcode = 0;
      let fragParts = [];

      const handleMessageFrame = (msgOpcode, payload) => {
        if (msgOpcode === 0x01) {
          if (payload.toString('utf8').includes('Path:turn.end')) {
            sawTurnEnd = true;
            clearTimeout(timer);
            try { socket.end(); } catch {}
            finishOk(Buffer.concat(chunks));
            return true;
          }
        } else if (msgOpcode === 0x02 && payload.length > 2) {
          const hLen = payload.readUInt16BE(0);
          if (payload.length > 2 + hLen) {
            chunks.push(payload.subarray(2 + hLen));
          }
        }
        return false;
      };

      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
          const b0 = buf[0];
          const b1 = buf[1];
          const fin = (b0 & 0x80) !== 0;
          const opcode = b0 & 0x0F;
          const masked = (b1 & 0x80) !== 0;
          let len = b1 & 0x7F;
          let off = 2;
          if (len === 126) {
            if (buf.length < 4) break;
            len = buf.readUInt16BE(2);
            off = 4;
          } else if (len === 127) {
            if (buf.length < 10) break;
            len = Number(buf.readBigUInt64BE(2));
            off = 10;
          }
          const maskLen = masked ? 4 : 0;
          if (buf.length < off + maskLen + len) break;
          let payload = buf.subarray(off + maskLen, off + maskLen + len);
          if (masked) {
            const maskKey = buf.subarray(off, off + 4);
            const unmasked = Buffer.allocUnsafe(len);
            for (let i = 0; i < len; i += 1) unmasked[i] = payload[i] ^ maskKey[i & 3];
            payload = unmasked;
          }
          buf = buf.subarray(off + maskLen + len);

          if (opcode === 0x08) {
            clearTimeout(timer);
            try { socket.end(); } catch {}
            if (sawTurnEnd) finishOk(Buffer.concat(chunks));
            else finishErr(new Error('Edge-TTS 提前关闭连接且未收到完整结束标记'));
            return;
          }
          if (opcode === 0x09) {
            try { sendFrame(payload.subarray(0, Math.min(payload.length, 125)), 0x8A); } catch {}
            continue;
          }
          if (opcode === 0x0A) continue;
          if (opcode === 0x00) {
            if (fragOpcode === 0) continue;
            fragParts.push(payload);
            if (fin) {
              const full = Buffer.concat(fragParts);
              const doneOp = fragOpcode;
              fragOpcode = 0;
              fragParts = [];
              if (handleMessageFrame(doneOp, full)) return;
            }
            continue;
          }
          if (opcode === 0x01 || opcode === 0x02) {
            if (fin) {
              if (handleMessageFrame(opcode, payload)) return;
            } else {
              fragOpcode = opcode;
              fragParts = [payload];
            }
          }
        }
      });

      socket.on('error', (err) => {
        clearTimeout(timer);
        finishErr(err);
      });
      socket.on('close', () => {
        clearTimeout(timer);
        if (sawTurnEnd) finishOk(Buffer.concat(chunks));
        else finishErr(new Error('Edge-TTS 连接中断，音频未合成完毕'));
      });

      const ts = new Date().toUTCString();
      const cfgMsg = `X-Timestamp:${ts}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}`;
      const reqId = crypto.randomUUID().replace(/-/g, '');
      const langMatch = /^([a-z]{2,3}-[A-Z]{2})-/i.exec(voice);
      const xmlLang = langMatch ? langMatch[1] : 'zh-CN';
      const ssml = `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='${xmlLang}'><voice name='${escapeXml(voice)}'><prosody pitch='${escapeXml(pitch)}' rate='${escapeXml(rate)}'>${escapeXml(text)}</prosody></voice></speak>`;
      const ssmlMsg = `X-RequestId:${reqId}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${ts}\r\nPath:ssml\r\n\r\n${ssml}`;
      sendFrame(cfgMsg);
      sendFrame(ssmlMsg);
    });

    req.end();
  });
}

export async function synthesizeEdgeTts(text, { voice = DEFAULT_TTS_CONFIG.voice, rate = '+0%', pitch = '+0Hz', timeoutMs = 15000, signal = null } = {}) {
  try {
    const buf = await runEdgeWsOnce(text, { voice, rate, pitch, timeoutMs, signal });
    if (!buf || buf.length < 256) throw new Error('Edge-TTS 返回空音频');
    return { buffer: buf, mimeType: 'audio/mpeg', ext: '.mp3' };
  } catch (err) {
    if (!isTtsAbortError(err, signal) && err?.statusCode === 403 && err?.serverDate) {
      const serverMs = Date.parse(err.serverDate);
      if (Number.isFinite(serverMs)) {
        clockSkewSeconds = (serverMs - Date.now()) / 1000;
        const retryBuf = await runEdgeWsOnce(text, { voice, rate, pitch, timeoutMs, signal });
        if (retryBuf && retryBuf.length >= 256) {
          return { buffer: retryBuf, mimeType: 'audio/mpeg', ext: '.mp3' };
        }
        throw new Error('Edge-TTS 重试后返回空音频');
      }
    }
    throw err;
  }
}

export async function synthesizeSystemTts(text, outDir, { timeoutMs = 25000, signal = null } = {}) {
  if (signal?.aborted) throw createTtsAbortError(signal);
  const id = `tts_sys_${crypto.randomBytes(6).toString('hex')}`;
  if (process.platform === 'win32') {
    const outFile = path.join(outDir, `${id}.wav`);
    const psScript = [
      'Add-Type -AssemblyName System.Speech;',
      '$t=$env:HAKIMI_TTS_TEXT;',
      '$s=New-Object System.Speech.Synthesis.SpeechSynthesizer;',
      "$zh=$s.GetInstalledVoices()|Where-Object{$_.VoiceInfo.Culture.Name -like 'zh*'}|Select-Object -First 1;",
      'if($zh){$s.SelectVoice($zh.VoiceInfo.Name)};',
      '$s.SetOutputToWaveFile($env:HAKIMI_TTS_OUT);',
      '$s.Speak($t);',
      '$s.Dispose();',
    ].join('');
    try {
      await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
        timeout: timeoutMs,
        signal: signal || undefined,
        windowsHide: true,
        env: { ...process.env, HAKIMI_TTS_TEXT: text, HAKIMI_TTS_OUT: outFile },
      });
      if (signal?.aborted) throw createTtsAbortError(signal);
      if (!fs.existsSync(outFile) || fs.statSync(outFile).size < 512) {
        throw new Error('Windows 系统语音生成失败');
      }
      const buffer = fs.readFileSync(outFile);
      return { buffer, mimeType: 'audio/wav', ext: '.wav' };
    } finally {
      try { if (fs.existsSync(outFile)) fs.unlinkSync(outFile); } catch {}
    }
  }
  if (process.platform === 'darwin') {
    const outFile = path.join(outDir, `${id}.m4a`);
    try {
      await execFileAsync('say', ['-o', outFile, '--data-format=aac', text], {
        timeout: timeoutMs,
        signal: signal || undefined,
      });
      if (signal?.aborted) throw createTtsAbortError(signal);
      if (!fs.existsSync(outFile) || fs.statSync(outFile).size < 256) {
        throw new Error('macOS say 语音生成失败');
      }
      const buffer = fs.readFileSync(outFile);
      return { buffer, mimeType: 'audio/mp4', ext: '.m4a' };
    } finally {
      try { if (fs.existsSync(outFile)) fs.unlinkSync(outFile); } catch {}
    }
  }
  throw new Error('当前平台未提供系统语音兜底');
}

export function volcanoResourceFor(voiceType = '') {
  return /uranus/i.test(String(voiceType || '')) ? 'seed-tts-2.0' : 'seed-tts-1.0';
}

export function splitJsonObjects(raw = '') {
  const s = String(raw || '');
  const out = [];
  let depth = 0;
  let start = -1;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        out.push(s.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return out;
}

function volcanoHint(code, message) {
  const m = String(message || '');
  const n = Number(code) || 0;
  if (n === 45000010 || /Invalid X-Api-Key/i.test(m)) {
    return '豆包 API Key 无效：请确认复制自火山「语音技术 → 设置 → API Key」（与方舟大模型 Key 不通用），刚建 Key 请稍等 1~2 分钟再试';
  }
  if (n === 45000030 || /resource not granted/i.test(m)) {
    return '该音色对应的模型版本未开通 (45000030)：id 含 uranus 走 seed-tts-2.0，含 moon/mars 走 seed-tts-1.0，请在火山控制台开通对应版本';
  }
  if (n === 55000000 || /mismatched with speaker/i.test(m)) {
    return '音色 ID 与资源版本不匹配：uranus 音色需配 seed-tts-2.0，moon/mars 需配 seed-tts-1.0';
  }
  if (n === 40402003 || /TTSExceededTextLimit/i.test(m)) {
    return '单条文本过长，超出豆包单次合成上限，请精简短句';
  }
  if (/concurrency|quota/i.test(m)) {
    return '豆包语音并发或额度已用尽，请稍后再试';
  }
  return '';
}

export async function synthesizeDoubaoTts(text, cfg, fetchImpl = proxyAwareFetch, { signal = null } = {}) {
  const apiKey = String(cfg?.doubaoApiKey || '').trim();
  if (!apiKey) throw new Error('豆包语音尚未配置 API Key');
  const speaker = String(cfg?.doubaoVoice || DEFAULT_TTS_CONFIG.doubaoVoice).trim();
  const resourceId = String(cfg?.doubaoResourceId || '').trim() || volcanoResourceFor(speaker);
  const speed = Number(cfg?.doubaoSpeedRatio) || 1;
  const audioParams = { format: 'mp3', sample_rate: 24000 };
  if (Math.abs(speed - 1) > 0.001) {
    audioParams.speech_rate = Math.round((speed - 1) * 100);
  }

  const endpoint = 'https://openspeech.bytedance.com/api/v3/tts/unidirectional';
  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'X-Api-Key': apiKey,
      'X-Api-Resource-Id': resourceId,
      'X-Api-Request-Id': crypto.randomUUID(),
    },
    body: JSON.stringify({
      user: { uid: 'hakimi' },
      req_params: {
        text,
        speaker,
        audio_params: audioParams,
      },
    }),
    signal: composeTtsSignal(signal, 45_000),
  });
  if (!res?.ok) {
    const rawErr = await readLimitedErrorSnippet(res, 4096);
    let parsed = null;
    try { parsed = JSON.parse(rawErr); } catch {}
    const code = parsed?.header?.code ?? parsed?.code;
    const msg = parsed?.header?.message ?? parsed?.message ?? rawErr;
    throw new Error(volcanoHint(code, msg) || `豆包语音请求失败 (${res?.status || 'err'}): ${String(msg).slice(0, 160)}`);
  }
  const raw = await raceWithAbortSignal(res.text(), signal, () => {
    try { res?.body?.cancel?.(); } catch {}
  });

  const parts = [];
  let firstError = '';
  for (const seg of splitJsonObjects(raw)) {
    let obj = null;
    try { obj = JSON.parse(seg); } catch { continue; }
    const header = obj?.header && typeof obj.header === 'object' ? obj.header : obj;
    const code = header?.code;
    if (code && code !== 0 && code !== 20000000 && !firstError) {
      firstError = `${code} ${header?.message || ''}`;
    }
    if (typeof obj?.data === 'string' && obj.data.length > 20) {
      parts.push(Buffer.from(obj.data, 'base64'));
    }
  }
  if (!parts.length) {
    const sp = firstError.indexOf(' ');
    const code = sp > 0 ? firstError.slice(0, sp) : '0';
    const msg = sp > 0 ? firstError.slice(sp + 1) : firstError;
    throw new Error(volcanoHint(code, msg) || '豆包语音未返回有效音频数据');
  }
  const buffer = Buffer.concat(parts);
  if (buffer.length < 256) throw new Error('豆包语音返回音频过短');
  return { buffer, mimeType: 'audio/mpeg', ext: '.mp3' };
}

export async function synthesizeGeminiTts(text, cfg, fetchImpl = proxyAwareFetch, { signal = null } = {}) {
  const apiKey = String(cfg?.geminiApiKey || '').trim();
  if (!apiKey) throw new Error('Gemini TTS 尚未配置 API Key');
  const base = (String(cfg?.geminiBaseUrl || '').trim() || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');
  const model = String(cfg?.geminiModel || DEFAULT_TTS_CONFIG.geminiModel).trim();
  const voice = String(cfg?.geminiVoice || DEFAULT_TTS_CONFIG.geminiVoice).trim();
  const res = await fetchImpl(`${base}/v1beta/interactions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      model,
      input: [{
        type: 'user_input',
        content: [{ type: 'text', text }],
      }],
      response_format: { type: 'audio' },
      generation_config: {
        speech_config: [{ voice }],
      },
    }),
    signal: composeTtsSignal(signal, 45_000),
  });
  if (!res?.ok) {
    const errText = await readLimitedErrorSnippet(res, 2048);
    let errJson = null;
    try { errJson = JSON.parse(errText); } catch {}
    throw new Error(`Gemini TTS 请求失败 (${res?.status || 'err'}): ${errJson?.error?.message || errText.slice(0, 160)}`);
  }
  const json = await raceWithAbortSignal(
    res.json().catch((err) => { if (isTtsAbortError(err, signal)) throw err; return null; }),
    signal,
    () => { try { res?.body?.cancel?.(); } catch {} },
  );
  const isAudioObj = (o) => o && typeof o === 'object' && o.data && (o.type === 'audio' || String(o.mime_type || o.mimeType || '').startsWith('audio/'));
  const stepParts = [];
  if (Array.isArray(json?.steps)) {
    for (const step of json.steps) {
      const contents = Array.isArray(step?.content) ? step.content : [];
      for (const c of contents) {
        if (isAudioObj(c) || (c?.data && c?.type === 'audio')) stepParts.push(c);
      }
    }
  }
  const outputs = Array.isArray(json?.outputs) ? json.outputs : [];
  const audioPart = (stepParts.length ? stepParts[stepParts.length - 1] : null)
    || (json?.output_audio?.data ? json.output_audio : null)
    || (json?.outputAudio?.data ? json.outputAudio : null)
    || outputs.find((o) => isAudioObj(o));
  if (!audioPart?.data) {
    const topKeys = json && typeof json === 'object' ? Object.keys(json).join(',') : typeof json;
    throw new Error(`Gemini TTS 响应未包含音频数据 (keys=${topKeys || 'empty'})`);
  }
  const mimeType = String(audioPart.mime_type || audioPart.mimeType || 'audio/wav');
  const ext = mimeType.includes('mpeg') || mimeType.includes('mp3') ? '.mp3' : '.wav';
  const buffer = Buffer.from(String(audioPart.data), 'base64');
  if (buffer.length < 256) throw new Error('Gemini TTS 音频数据过小');
  return { buffer, mimeType, ext };
}

export async function synthesizeGoogleCloudTts(text, cfg, fetchImpl = proxyAwareFetch, { signal = null } = {}) {
  const apiKey = String(cfg?.googlecloudApiKey || '').trim();
  if (!apiKey) throw new Error('Google Cloud TTS 尚未配置 API Key');
  const rawBase = String(cfg?.googlecloudBaseUrl || '').trim().replace(/\/+$/, '');
  const base = rawBase || 'https://texttospeech.googleapis.com';
  const endpoint = /\/text:synthesize$/i.test(base)
    ? base
    : (/\/v\d+(?:beta\d*)?$/i.test(base) ? `${base}/text:synthesize` : `${base}/v1/text:synthesize`);
  const voiceName = String(cfg?.googlecloudVoice || DEFAULT_TTS_CONFIG.googlecloudVoice).trim();
  const languageCode = String(cfg?.googlecloudLanguageCode || '').trim()
    || /^([a-z]{2,3}-[A-Z]{2})(?:-|$)/.exec(voiceName)?.[1]
    || DEFAULT_TTS_CONFIG.googlecloudLanguageCode;
  const speakingRate = Number.isFinite(Number(cfg?.googlecloudSpeakingRate))
    ? Math.min(4.0, Math.max(0.25, Number(cfg.googlecloudSpeakingRate)))
    : 1;
  const volumeGainDb = Number.isFinite(Number(cfg?.googlecloudVolumeGainDb))
    ? Math.min(16.0, Math.max(-96.0, Number(cfg.googlecloudVolumeGainDb)))
    : 0;
  const pitch = Number.isFinite(Number(cfg?.googlecloudPitch))
    ? Math.min(20.0, Math.max(-20.0, Number(cfg.googlecloudPitch)))
    : 0;
  const effectsProfile = String(cfg?.googlecloudEffectsProfile || '').trim();

  const audioConfig = {
    audioEncoding: 'MP3',
    speakingRate,
    volumeGainDb,
  };
  // Chirp3-HD 系列音色不支持 pitch 参数（传入会触发 HTTP 400），仅对非 Chirp3 音色且非 0 时透传
  if (!/chirp3/i.test(voiceName) && pitch !== 0) {
    audioConfig.pitch = pitch;
  }
  if (effectsProfile) {
    audioConfig.effectsProfileId = [effectsProfile];
  }

  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': apiKey,
    },
    body: JSON.stringify({
      input: { text },
      voice: { languageCode, name: voiceName },
      audioConfig,
    }),
    signal: composeTtsSignal(signal, 45_000),
  });
  if (!res?.ok) {
    const errText = await readLimitedErrorSnippet(res, 2048);
    let errJson = null;
    try { errJson = JSON.parse(errText); } catch {}
    throw new Error(`Google Cloud TTS 请求失败 (${res?.status || 'err'}): ${errJson?.error?.message || errText.slice(0, 180)}`);
  }
  const json = await raceWithAbortSignal(
    res.json().catch((err) => { if (isTtsAbortError(err, signal)) throw err; return null; }),
    signal,
    () => { try { res?.body?.cancel?.(); } catch {} },
  );
  const b64 = String(json?.audioContent || '').trim();
  if (!b64) throw new Error('Google Cloud TTS 响应未包含 audioContent');
  const buffer = Buffer.from(b64, 'base64');
  if (buffer.length < 256) throw new Error('Google Cloud TTS 返回音频数据过小');
  return { buffer, mimeType: 'audio/mpeg', ext: '.mp3' };
}

export const MAX_TTS_RESPONSE_BYTES = 15 * 1024 * 1024;

export function detectTtsAudioFormat(buffer, contentType = '', { strict = false } = {}) {
  if (Buffer.isBuffer(buffer) && buffer.length >= 12) {
    if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WAVE') {
      return { mimeType: 'audio/wav', ext: '.wav', byMagic: true };
    }
    if (buffer.subarray(0, 3).toString('ascii') === 'ID3' || (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0)) {
      return { mimeType: 'audio/mpeg', ext: '.mp3', byMagic: true };
    }
    if (buffer.subarray(0, 4).toString('ascii') === 'OggS') {
      return { mimeType: 'audio/ogg', ext: '.ogg', byMagic: true };
    }
    if (buffer.subarray(0, 4).toString('ascii') === 'fLaC') {
      return { mimeType: 'audio/flac', ext: '.flac', byMagic: true };
    }
  }
  const respType = String(contentType || '').toLowerCase();
  const isTextOrHtml = /(?:text\/html|application\/json|text\/plain|application\/xml|text\/xml)/i.test(respType);
  const headText = Buffer.isBuffer(buffer) ? buffer.subarray(0, 32).toString('utf8').trimStart() : '';
  const looksLikeMarkupOrJson = headText.startsWith('<') || headText.startsWith('{') || headText.startsWith('[');
  if (isTextOrHtml || looksLikeMarkupOrJson || strict) {
    return null;
  }
  if (respType.includes('wav')) return { mimeType: 'audio/wav', ext: '.wav', byMagic: false };
  if (respType.includes('ogg')) return { mimeType: 'audio/ogg', ext: '.ogg', byMagic: false };
  if (respType.includes('flac')) return { mimeType: 'audio/flac', ext: '.flac', byMagic: false };
  return { mimeType: 'audio/mpeg', ext: '.mp3', byMagic: false };
}

async function readLimitedErrorSnippet(res, maxBytes = 2048) {
  const reader = res?.body?.getReader?.();
  if (reader) {
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const part = Buffer.from(value);
        if (total + part.length >= maxBytes) {
          const remain = Math.max(0, maxBytes - total);
          if (remain > 0) chunks.push(part.subarray(0, remain));
          try { await reader.cancel(); } catch {}
          break;
        }
        chunks.push(part);
        total += part.length;
      }
      return Buffer.concat(chunks).toString('utf8');
    } catch {
      try { await reader.cancel(); } catch {}
      return Buffer.concat(chunks).toString('utf8');
    } finally {
      try { reader.releaseLock?.(); } catch {}
    }
  }
  try {
    const txt = await res?.text?.();
    return String(txt || '').slice(0, maxBytes);
  } catch {
    return '';
  }
}

async function readLimitedResponseBuffer(res, maxBytes = MAX_TTS_RESPONSE_BYTES, label = 'TTS', signal = null) {
  if (signal?.aborted) {
    try { await res?.body?.cancel?.(); } catch {}
    throw createTtsAbortError(signal);
  }
  const declaredLen = Number(res?.headers?.get?.('content-length'));
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    try { await res?.body?.cancel?.(); } catch {}
    throw new Error(`${label} 响应体积超限 (${declaredLen} > ${maxBytes} 字节)`);
  }
  const reader = res?.body?.getReader?.();
  if (reader) {
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await raceWithAbortSignal(reader.read(), signal, () => {
          try { reader.cancel(); } catch {}
        });
        if (done) break;
        const part = Buffer.from(value);
        total += part.length;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch {}
          throw new Error(`${label} 响应体积超限 (>${maxBytes} 字节)`);
        }
        chunks.push(part);
      }
      return Buffer.concat(chunks);
    } finally {
      try { reader.releaseLock?.(); } catch {}
    }
  }
  const ab = await raceWithAbortSignal(res.arrayBuffer(), signal, () => {
    try { res?.body?.cancel?.(); } catch {}
  });
  const buffer = Buffer.from(ab);
  if (buffer.length > maxBytes) {
    throw new Error(`${label} 响应体积超限 (${buffer.length} > ${maxBytes} 字节)`);
  }
  return buffer;
}

export async function synthesizeBreezeTts(text, cfg, fetchImpl = proxyAwareFetch, { signal = null } = {}) {
  const apiKey = String(cfg?.breezeApiKey || '').trim();
  if (!apiKey) throw new Error('BreezeBlue 云端语音尚未配置 API Key（xi-api-key）');
  const voiceId = String(cfg?.breezeVoiceId || '').trim();
  if (!voiceId) throw new Error('BreezeBlue 云端语音尚未配置 Voice ID（如 voc_...）');

  const rawBase = String(cfg?.breezeBaseUrl || '').trim().replace(/\/+$/, '') || 'https://api.breeze.blue/v1';
  const outputFormat = String(cfg?.breezeOutputFormat || DEFAULT_TTS_CONFIG.breezeOutputFormat).trim().toLowerCase() === 'wav'
    ? 'wav'
    : 'mp3';
  const encodedVoice = encodeURIComponent(voiceId);
  const baseEndpoint = /\/text-to-speech\/[^/?]+/i.test(rawBase)
    ? rawBase
    : (/\/v\d+$/i.test(rawBase) ? `${rawBase}/text-to-speech/${encodedVoice}` : `${rawBase}/v1/text-to-speech/${encodedVoice}`);
  const endpoint = /[?&]output_format=/i.test(baseEndpoint)
    ? baseEndpoint
    : `${baseEndpoint}${baseEndpoint.includes('?') ? '&' : '?'}output_format=${encodeURIComponent(outputFormat)}`;

  const modelId = String(cfg?.breezeModelId || DEFAULT_TTS_CONFIG.breezeModelId).trim() || 'breeze-tts-2';
  const instructions = String(cfg?.breezeInstructions || '').trim();
  const guidanceScale = Number.isFinite(Number(cfg?.breezeGuidanceScale))
    ? Math.min(10.0, Math.max(1.0, Number(cfg.breezeGuidanceScale)))
    : 1.0;
  const useSpeakerBoost = cfg?.breezeSpeakerBoost !== false;

  const res = await fetchImpl(endpoint, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'Content-Type': 'application/json',
      'xi-api-key': apiKey,
      Accept: 'audio/*',
    },
    body: JSON.stringify({
      text,
      model_id: modelId,
      ...(instructions ? { instructions } : {}),
      voice_settings: {
        guidance_scale: guidanceScale,
        use_speaker_boost: useSpeakerBoost,
      },
    }),
    signal: composeTtsSignal(signal, 45_000),
  });
  if (res?.status >= 300 && res?.status < 400) {
    throw new Error(`BreezeBlue TTS 拒绝重定向响应 (${res.status})，防止 xi-api-key 随跨源跳转泄露`);
  }
  if (!res?.ok) {
    const errText = await readLimitedErrorSnippet(res, 2048);
    throw new Error(`BreezeBlue TTS 请求失败 (${res?.status || 'err'}): ${errText.slice(0, 200)}`);
  }
  const respType = String(res.headers?.get?.('content-type') || '');
  if (/(?:text\/html|application\/json|text\/plain|application\/xml|text\/xml)/i.test(respType)) {
    throw new Error(`BreezeBlue TTS 返回非音频内容类型 (${respType})`);
  }
  const buffer = await readLimitedResponseBuffer(res, MAX_TTS_RESPONSE_BYTES, 'BreezeBlue TTS', signal);
  if (buffer.length < 256) throw new Error('BreezeBlue TTS 返回音频数据过小');
  const detected = detectTtsAudioFormat(buffer, respType, { strict: true });
  if (!detected) {
    throw new Error('BreezeBlue TTS 响应体未命中有效音频格式签名（已拒绝 HTML/JSON 或损坏响应）');
  }
  return {
    buffer,
    mimeType: detected.mimeType,
    ext: detected.ext,
  };
}

export async function synthesizeFishDrama3(text, cfg, fetchImpl = proxyAwareFetch, { signal = null } = {}) {
  const apiKey = String(cfg?.fishApiKey || '').trim();
  if (!apiKey) throw new Error('Fish Audio 尚未配置 API Key');
  const voiceId = String(cfg?.fishVoiceId || '').trim();
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(voiceId)) {
    throw new Error('Fish Audio 尚未配置有效的音色 ID（reference_id）');
  }
  const direction = String(cfg?.fishInstructions || '').replace(/[\[\]\r\n]+/g, ' ').trim();
  const finalText = direction ? `[${direction}] ${text}` : text;

  const res = await fetchImpl('https://api.fish.audio/v1/tts', {
    method: 'POST',
    redirect: 'error',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
      model: 'drama-3',
      Accept: 'audio/*',
    },
    body: JSON.stringify({
      text: finalText,
      reference_id: voiceId,
      format: 'mp3',
    }),
    signal: composeTtsSignal(signal, 45_000),
  });
  if (res?.status >= 300 && res?.status < 400) {
    try { await res?.body?.cancel?.(); } catch {}
    throw new Error(`Fish Audio TTS 拒绝重定向响应 (${res.status})，防止 API Key 随跨源跳转泄露`);
  }
  if (!res?.ok) {
    try { await res?.body?.cancel?.(); } catch {}
    const status = Number(res?.status) || 0;
    const reasonMap = {
      401: 'API Key 无效或已过期 (401)',
      402: '账户余额或并发额度不足 (402)',
      403: '无权访问该模型或音色 (403)',
      422: '请求参数或音色 reference_id 无效 (422)',
      429: '请求过于频繁，触发限流 (429)',
    };
    const reason = reasonMap[status] || `HTTP ${res?.status || 'err'}`;
    throw new Error(`Fish Audio TTS 请求失败：${reason}`);
  }
  const respType = String(res.headers?.get?.('content-type') || '');
  if (/(?:text\/html|application\/json|text\/plain|application\/xml|text\/xml)/i.test(respType)) {
    try { await res?.body?.cancel?.(); } catch {}
    throw new Error(`Fish Audio TTS 返回非音频内容类型 (${respType})`);
  }
  const buffer = await readLimitedResponseBuffer(res, MAX_TTS_RESPONSE_BYTES, 'Fish Audio TTS', signal);
  if (buffer.length < 256) throw new Error('Fish Audio TTS 返回音频数据过小');
  const detected = detectTtsAudioFormat(buffer, respType, { strict: true });
  if (!detected) {
    throw new Error('Fish Audio TTS 响应体未命中有效音频格式签名（已拒绝 HTML/JSON 或损坏响应）');
  }
  return {
    buffer,
    mimeType: detected.mimeType,
    ext: detected.ext,
  };
}

export async function synthesizeOpenAiTts(text, cfg, fetchImpl = proxyAwareFetch, { signal = null } = {}) {
  const base = String(cfg?.openaiBaseUrl || '').trim().replace(/\/+$/, '');
  const apiKey = String(cfg?.openaiApiKey || '').trim();
  if (!base) throw new Error('OpenAI 兼容 TTS 尚未配置 Base URL');
  const endpoint = /\/audio\/speech$/i.test(base)
    ? base
    : (/\/v\d+$/i.test(base) ? `${base}/audio/speech` : `${base}/v1/audio/speech`);
  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify({
      model: String(cfg?.openaiModel || 'tts-1').trim(),
      voice: String(cfg?.openaiVoice || 'alloy').trim(),
      input: text,
      response_format: 'mp3',
    }),
    signal: composeTtsSignal(signal, 45_000),
  });
  if (!res?.ok) {
    const errText = await readLimitedErrorSnippet(res, 2048);
    throw new Error(`OpenAI TTS 请求失败 (${res?.status || 'err'}): ${errText.slice(0, 180)}`);
  }
  const buffer = await readLimitedResponseBuffer(res, MAX_TTS_RESPONSE_BYTES, 'OpenAI TTS', signal);
  if (buffer.length < 256) throw new Error('OpenAI TTS 返回音频为空');
  const ct = String(res.headers?.get?.('content-type') || '').toLowerCase();
  const detected = detectTtsAudioFormat(buffer, ct, { strict: true });
  if (!detected) throw new Error('OpenAI TTS 返回非有效音频数据');
  return { buffer, mimeType: detected.mimeType || 'audio/mpeg', ext: detected.ext || '.mp3' };
}

export async function synthesizeGptSovitsTts(text, cfg, fetchImpl = proxyAwareFetch, { signal = null } = {}) {
  const endpoint = String(cfg?.gptsovitsUrl || DEFAULT_TTS_CONFIG.gptsovitsUrl).trim();
  if (!/^https?:\/\//i.test(endpoint)) {
    throw new Error('GPT-SoVITS / 本地 HTTP TTS 地址无效');
  }
  const splitMethodRaw = String(cfg?.gptsovitsSplitMethod || '').trim();
  const textSplitMethod = GPTSOVITS_SPLIT_METHODS.includes(splitMethodRaw) ? splitMethodRaw : 'cut0';
  const body = {
    text,
    text_lang: String(cfg?.gptsovitsTextLang || 'zh').trim(),
    prompt_lang: String(cfg?.gptsovitsPromptLang || 'zh').trim(),
    text_split_method: textSplitMethod,
    media_type: 'wav',
  };
  if (cfg?.gptsovitsRefAudio) body.ref_audio_path = String(cfg.gptsovitsRefAudio).trim();
  if (cfg?.gptsovitsPromptText) body.prompt_text = String(cfg.gptsovitsPromptText).trim();

  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: composeTtsSignal(signal, 60_000),
  });
  if (!res?.ok) {
    const errText = await readLimitedErrorSnippet(res, 2048);
    throw new Error(`GPT-SoVITS 请求失败 (${res?.status || 'err'}): ${errText.slice(0, 180)}`);
  }
  const buffer = await readLimitedResponseBuffer(res, MAX_TTS_RESPONSE_BYTES, 'GPT-SoVITS TTS', signal);
  if (buffer.length < 256) throw new Error('GPT-SoVITS 返回音频为空');
  const ct = String(res.headers?.get?.('content-type') || '').toLowerCase();
  const detected = detectTtsAudioFormat(buffer, ct, { strict: true });
  if (!detected) throw new Error('GPT-SoVITS 返回非有效音频数据');
  const isMp3 = detected.ext === '.mp3' || ct.includes('mpeg') || ct.includes('mp3');
  return { buffer, mimeType: detected.mimeType || (isMp3 ? 'audio/mpeg' : 'audio/wav'), ext: detected.ext || (isMp3 ? '.mp3' : '.wav') };
}

const VOICE_CACHE_PRUNE_INTERVAL_MS = 60_000;
const voiceCacheLastPruneAt = new Map();
const voiceCachePruneInFlight = new Map();

export async function pruneVoiceCacheAsync(cacheDir, maxAgeMs = 86_400_000, maxFiles = 60, { skipIfInFlight = false } = {}) {
  if (!cacheDir) return 0;
  const existing = voiceCachePruneInFlight.get(cacheDir);
  if (existing) {
    if (skipIfInFlight) return 0;
    try { await existing; } catch {}
    if (voiceCachePruneInFlight.has(cacheDir)) return 0;
  }
  const runPromise = (async () => {
    let removed = 0;
    try {
      const now = Date.now();
      const names = await fs.promises.readdir(cacheDir);
      const matched = names.filter((n) => /^tts_[0-9a-z_-]+\.(?:mp3|wav|m4a)$/i.test(n));
      const stats = await Promise.all(
        matched.map(async (n) => {
          const full = path.join(cacheDir, n);
          try {
            const st = await fs.promises.stat(full);
            return { full, mtimeMs: st.mtimeMs || 0 };
          } catch {
            return null;
          }
        }),
      );
      const list = stats.filter(Boolean).sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (let i = 0; i < list.length; i += 1) {
        if (i >= maxFiles || (now - list[i].mtimeMs) > maxAgeMs) {
          try {
            await fs.promises.unlink(list[i].full);
            removed += 1;
          } catch {}
        }
      }
    } catch {}
    return removed;
  })();
  voiceCachePruneInFlight.set(cacheDir, runPromise);
  try {
    return await runPromise;
  } finally {
    if (voiceCachePruneInFlight.get(cacheDir) === runPromise) {
      voiceCachePruneInFlight.delete(cacheDir);
    }
  }
}

function schedulePruneVoiceCacheAsync(cacheDir, maxAgeMs = 86_400_000, maxFiles = 60) {
  if (!cacheDir) return false;
  const now = Date.now();
  const lastAt = voiceCacheLastPruneAt.get(cacheDir) || 0;
  if (now - lastAt < VOICE_CACHE_PRUNE_INTERVAL_MS) return false;
  voiceCacheLastPruneAt.set(cacheDir, now);
  if (voiceCacheLastPruneAt.size > 32) {
    const oldest = voiceCacheLastPruneAt.keys().next().value;
    if (oldest !== undefined) voiceCacheLastPruneAt.delete(oldest);
  }
  const handle = setImmediate(() => {
    void pruneVoiceCacheAsync(cacheDir, maxAgeMs, maxFiles, { skipIfInFlight: true });
  });
  handle.unref?.();
  return true;
}

/**
 * 统一语音合成入口：清洗口语文本 → 解析角色专属声线与严格防串音策略 → 调用指定 TTS 引擎 → 落盘缓存文件。
 */
export async function synthesizeSpeech({
  text = '',
  config = {},
  roleName = '',
  instructions = '',
  cacheDir = path.join(os.tmpdir(), 'hakimi-voice-cache'),
  fetchImpl = proxyAwareFetch,
  signal = null,
  log = () => {},
} = {}) {
  if (signal?.aborted) throw createTtsAbortError(signal);
  const resolvedRole = resolveRoleTtsConfig(config, roleName);
  if (resolvedRole.blockedByStrictRole) {
    throw new Error(resolvedRole.strictBlockReason);
  }
  const cleanInst = cleanStr(instructions, 300);
  const cfg = cleanInst
    ? { ...resolvedRole.config, breezeInstructions: cleanInst, fishInstructions: cleanInst }
    : resolvedRole.config;
  const isFish = cfg.engine === 'fish';
  const cleanText = cleanTextForTts(text, cfg.maxTextChars, isFish);
  if (!cleanText) {
    throw new Error('语音文本清洗后为空，请传入有效的中文或口语短句');
  }
  const displayText = isFish ? (stripTtsPerformanceMarkup(cleanText) || cleanText) : cleanText;

  const shortCacheEnabled = config?.shortPhraseCache !== false && isEligibleShortPhraseForTtsCache(cleanText);
  const shortCacheKey = shortCacheEnabled
    ? buildShortPhraseTtsCacheKey({
        engine: cfg.engine,
        voice: cfg.voice || cfg.doubaoVoiceType || cfg.openaiVoice || cfg.fishReferenceId || cfg.googlecloudVoiceName || cfg.breezeVoice || '',
        rate: cfg.rate,
        pitch: cfg.pitch,
        roleName: resolvedRole.roleName || '',
        instructions: cleanInst,
        model: cfg.geminiModel || cfg.openaiModel || '',
        refAudio: cfg.gptsovitsRefAudio || '',
        cleanText,
      })
    : '';
  if (shortCacheKey) {
    const cachedHit = lookupShortPhraseTtsCache(shortCacheKey, { cacheDir });
    if (cachedHit) {
      return {
        ok: true,
        filePath: cachedHit.filePath,
        fileName: cachedHit.fileName,
        mimeType: cachedHit.mimeType,
        bytes: cachedHit.bytes,
        engineUsed: cachedHit.engineUsed || cfg.engine,
        roleName: resolvedRole.roleName || '',
        hasRoleBinding: Boolean(resolvedRole.hasRoleBinding),
        strictRoleVoice: Boolean(resolvedRole.strictRoleVoice),
        cleanText,
        displayText,
        cached: true,
      };
    }
  }

  if (signal?.aborted) throw createTtsAbortError(signal);
  await fs.promises.mkdir(cacheDir, { recursive: true });
  schedulePruneVoiceCacheAsync(cacheDir);

  let result = null;
  let engineUsed = cfg.engine;
  if (cfg.engine === 'edge') {
    try {
      result = await synthesizeEdgeTts(cleanText, { voice: cfg.voice, rate: cfg.rate, pitch: cfg.pitch, signal });
    } catch (edgeErr) {
      if (isTtsAbortError(edgeErr, signal) || !cfg.fallbackToSystem) throw edgeErr;
      log(`[tts] Edge-TTS 失败（${edgeErr?.message ?? edgeErr}），回退系统语音兜底…`);
      result = await synthesizeSystemTts(cleanText, cacheDir, { signal });
      engineUsed = 'system';
    }
  } else if (cfg.engine === 'doubao') {
    result = await synthesizeDoubaoTts(cleanText, cfg, fetchImpl, { signal });
  } else if (cfg.engine === 'system') {
    result = await synthesizeSystemTts(cleanText, cacheDir, { signal });
  } else if (cfg.engine === 'gemini') {
    result = await synthesizeGeminiTts(cleanText, cfg, fetchImpl, { signal });
  } else if (cfg.engine === 'googlecloud') {
    result = await synthesizeGoogleCloudTts(cleanText, cfg, fetchImpl, { signal });
  } else if (cfg.engine === 'breeze') {
    result = await synthesizeBreezeTts(cleanText, cfg, fetchImpl, { signal });
  } else if (cfg.engine === 'fish') {
    result = await synthesizeFishDrama3(cleanText, cfg, fetchImpl, { signal });
  } else if (cfg.engine === 'openai') {
    result = await synthesizeOpenAiTts(cleanText, cfg, fetchImpl, { signal });
  } else if (cfg.engine === 'gptsovits') {
    result = await synthesizeGptSovitsTts(cleanText, cfg, fetchImpl, { signal });
  } else {
    throw new Error(`不支持的 TTS 引擎: ${cfg.engine}`);
  }

  if (signal?.aborted) throw createTtsAbortError(signal);
  if (shortCacheKey && result?.buffer) {
    storeShortPhraseTtsCache(shortCacheKey, {
      buffer: result.buffer,
      ext: result.ext || '.mp3',
      mimeType: result.mimeType,
      engineUsed,
    });
  }
  const fileName = `tts_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}${result.ext || '.mp3'}`;
  const filePath = path.join(cacheDir, fileName);
  await fs.promises.writeFile(filePath, result.buffer);
  return {
    ok: true,
    filePath,
    fileName,
    mimeType: result.mimeType,
    bytes: result.buffer.length,
    engineUsed,
    roleName: resolvedRole.roleName || '',
    hasRoleBinding: Boolean(resolvedRole.hasRoleBinding),
    strictRoleVoice: Boolean(resolvedRole.strictRoleVoice),
    cleanText,
    displayText,
  };
}
