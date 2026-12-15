/**
 * SillyTavern V1/V2/V3 角色卡 (PNG/JSON) 导入与世界书 (Lorebook / World Info) 引擎 (src/lorebook.js)
 *
 * 吸收自 v20 lore.py（纯 Node.js 标准库实现，0 LLM Token）：
 * 1. 支持 SillyTavern PNG (`ccv3` / `chara` tEXt/zTXt/iTXt 块) 与 JSON 角色卡解析，内置 CVE-2026-103025
 *    双层 zlib 解压内存预算上限（单块 1MB / 整卡 8MB）防压缩炸弹；
 * 2. 支持世界书 `character_book` / `entries` 按关键词激活（中文包含、ASCII 整词边界、防 ReDoS 安全正则 + 300 字尾窗），
 *    平时 0 字不占上下文；
 * 3. 支持第二组条件关键词四逻辑（任一 / 全部 / 都没有 / 不全有）、1 层递归关联与会话级 Sticky 余温（命中后延续 N 轮）。
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const LORE_LOGICS = Object.freeze(['任一', '全部', '都没有', '不全有']);
const ST_SELECTIVE_LOGIC_MAP = new Map([
  [0, '任一'],
  [1, '不全有'],
  [2, '都没有'],
  [3, '全部'],
]);

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_TEXT_CHUNK_BYTES = 1024 * 1024;      // 单块解压上限 1MB
const MAX_TOTAL_TEXT_BYTES = 8 * 1024 * 1024;  // 整卡文字块总上限 8MB
const MAX_ENTRIES = 500;
const MAX_CONTENT_LEN = 2000;
const MAX_KEYS_PER_ENTRY = 20;
const SCAN_CHARS = 3600;

const WORDISH_RE = /^[A-Za-z0-9_][A-Za-z0-9_ '-]*$/;
const REGEX_KEY_RE = /^\/(.+)\/([imsu]*)$/s;
// 静态拦截灾难性回溯正则（量词套量词 / 分支交替套量词）
const REDOS_NESTED_QUANT_RE = /\([^()]*[*+}][^()]*\)[*+{]/;
const REDOS_ALT_QUANT_RE = /\([^()]*\|[^()]*\)[*+{]/;

function looksLikeRedos(pattern = '') {
  return REDOS_NESTED_QUANT_RE.test(pattern) || REDOS_ALT_QUANT_RE.test(pattern);
}

function escapeRegExp(s) {
  return String(s ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function replaceCardMacros(text = '', charName = '我', userLabel = '对方') {
  if (!text) return '';
  const c = String(charName || '我').trim() || '我';
  const u = String(userLabel || '对方').trim() || '对方';
  return String(text)
    .replace(/\{\{\s*char\s*\}\}|<BOT>|<CHAR>/gi, c)
    .replace(/\{\{\s*user\s*\}\}|<USER>/gi, u)
    .replace(/\{\{\s*(?:original|random[^}]*|roll[^}]*|\/\/[^}]*)\s*\}\}/gi, '');
}

function cleanKeyList(rawKeys) {
  const arr = typeof rawKeys === 'string'
    ? rawKeys.split(/[,，、\n]+/)
    : (Array.isArray(rawKeys) ? rawKeys : []);
  const out = [];
  for (const item of arr) {
    const k = String(item ?? '').trim();
    if (k && k.length <= 160 && !out.includes(k)) out.push(k);
    if (out.length >= MAX_KEYS_PER_ENTRY) break;
  }
  return out;
}

function safeInt(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

export function normalizeLoreEntry(raw = {}, fallbackId = 0) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const logicRaw = src.logic ?? src.selectiveLogic;
  let logic = '任一';
  if (typeof logicRaw === 'number' && Number.isFinite(logicRaw)) {
    logic = ST_SELECTIVE_LOGIC_MAP.get(Math.trunc(logicRaw)) || '任一';
  } else if (typeof logicRaw === 'string' && LORE_LOGICS.includes(logicRaw)) {
    logic = logicRaw;
  }
  const keys = cleanKeyList(src.keys ?? src.key);
  const secondary = src.selective === false ? [] : cleanKeyList(src.secondary ?? src.keysecondary ?? src.secondary_keys);
  const enabled = 'disable' in src ? !Boolean(src.disable) : (src.enabled !== false);
  const ext = src.extensions && typeof src.extensions === 'object' ? src.extensions : {};
  const rawSticky = src.sticky ?? ext.sticky;
  const sticky = (rawSticky !== undefined && rawSticky !== null && Number.isFinite(Number(rawSticky)))
    ? Math.max(-1, Math.min(20, Math.trunc(Number(rawSticky))))
    : -1;
  const rawProb = src.useProbability === false ? 100 : (src.probability ?? 100);
  const probability = Math.max(0, Math.min(100, safeInt(rawProb, 100)));

  return {
    id: Math.max(0, safeInt(src.id ?? src.uid, fallbackId)),
    keys,
    secondary,
    logic,
    content: String(src.content ?? '').trim().slice(0, MAX_CONTENT_LEN),
    constant: Boolean(src.constant),
    enabled,
    order: safeInt(src.order ?? src.insertion_order, 100),
    priority: safeInt(src.priority, 10),
    sticky,
    probability,
    caseSensitive: Boolean(src.caseSensitive ?? src.case_sensitive),
    comment: String(src.comment ?? src.name ?? '').trim().slice(0, 60),
    source: String(src.source ?? '世界书').trim().slice(0, 40),
  };
}

const compiledRegexCache = new Map();

function getCompiledKeyRegex(key) {
  if (compiledRegexCache.has(key)) return compiledRegexCache.get(key);
  const m = REGEX_KEY_RE.exec(key);
  let rx = null;
  if (m) {
    const pattern = m[1];
    const flags = [...new Set([...m[2]].filter((f) => 'imsu'.includes(f)))].join('');
    if (looksLikeRedos(pattern)) {
      rx = false;
    } else {
      try {
        rx = new RegExp(pattern, flags);
      } catch {
        rx = false;
      }
    }
  }
  if (compiledRegexCache.size > 1500) compiledRegexCache.clear();
  compiledRegexCache.set(key, rx);
  return rx;
}

export function isLoreKeyHit(key, text, caseSensitive = false) {
  if (!key || !text) return false;
  const rx = getCompiledKeyRegex(key);
  if (rx === false) return false;
  if (rx instanceof RegExp) {
    rx.lastIndex = 0;
    return rx.test(text.slice(-300)); // 300 字尾窗兜底防慢正则阻塞热路径
  }
  if (WORDISH_RE.test(key)) {
    const boundaryRx = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(key)}(?![A-Za-z0-9_])`, caseSensitive ? '' : 'i');
    return boundaryRx.test(text);
  }
  return caseSensitive ? text.includes(key) : text.toLowerCase().includes(key.toLowerCase());
}

export function matchLoreEntry(entry, text) {
  if (!entry || !entry.enabled || !text) return null;
  const cs = Boolean(entry.caseSensitive);
  const primHit = (entry.keys || []).find((k) => isLoreKeyHit(k, text, cs));
  if (!primHit) return null;
  const sec = entry.secondary || [];
  if (!sec.length) return primHit;
  const secHits = sec.filter((k) => isLoreKeyHit(k, text, cs));
  const logic = entry.logic || '任一';
  let ok = false;
  if (logic === '任一') ok = secHits.length > 0;
  else if (logic === '全部') ok = secHits.length === sec.length;
  else if (logic === '都没有') ok = secHits.length === 0;
  else if (logic === '不全有') ok = secHits.length < sec.length;
  return ok ? primHit : null;
}

// ─────────────────────────────── PNG 安全解压与 SillyTavern V1/V2/V3 角色卡读取

function safeInflateChunk(compressedBuf, budgetObj) {
  const cap = Math.min(MAX_TEXT_CHUNK_BYTES, Math.max(0, budgetObj.remaining));
  if (cap <= 0) return null;
  try {
    const out = zlib.inflateSync(compressedBuf, { maxOutputLength: cap });
    budgetObj.remaining -= out.length;
    return out;
  } catch {
    return null;
  }
}

export function extractPngTextChunks(buf) {
  const out = {};
  if (!Buffer.isBuffer(buf) || buf.length < 16 || !buf.subarray(0, 8).equals(PNG_SIG)) return out;
  let pos = 8;
  const budget = { remaining: MAX_TOTAL_TEXT_BYTES };
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString('latin1');
    const bodyStart = pos + 8;
    const bodyEnd = bodyStart + len;
    if (bodyEnd + 4 > buf.length) break;
    const body = buf.subarray(bodyStart, bodyEnd);
    pos = bodyEnd + 4;

    try {
      if (type === 'tEXt') {
        const nul = body.indexOf(0);
        if (nul > 0) {
          const key = body.subarray(0, nul).toString('latin1');
          const val = body.subarray(nul + 1).toString('latin1');
          out[key] = val;
        }
      } else if (type === 'zTXt') {
        const nul = body.indexOf(0);
        if (nul > 0 && nul + 2 <= body.length) {
          const key = body.subarray(0, nul).toString('latin1');
          const inflated = safeInflateChunk(body.subarray(nul + 2), budget);
          if (inflated) out[key] = inflated.toString('latin1');
        }
      } else if (type === 'iTXt') {
        const nul1 = body.indexOf(0);
        if (nul1 > 0 && nul1 + 3 <= body.length) {
          const key = body.subarray(0, nul1).toString('latin1');
          const compFlag = body[nul1 + 1];
          let rest = body.subarray(nul1 + 3);
          const nul2 = rest.indexOf(0);
          if (nul2 >= 0) {
            rest = rest.subarray(nul2 + 1);
            const nul3 = rest.indexOf(0);
            if (nul3 >= 0) {
              const txtBytes = rest.subarray(nul3 + 1);
              if (compFlag) {
                const inflated = safeInflateChunk(txtBytes, budget);
                if (inflated) out[key] = inflated.toString('utf8');
              } else {
                out[key] = txtBytes.toString('utf8');
              }
            }
          }
        }
      } else if (type === 'IEND') {
        break;
      }
    } catch {
      // 单块损坏跳过，不影响其余块
    }
  }
  return out;
}

function decodeBase64OrRawJson(str) {
  const s = String(str ?? '').trim();
  if (!s) return null;
  try {
    const padded = s + '='.repeat((4 - (s.length % 4)) % 4);
    const decoded = Buffer.from(padded, 'base64').toString('utf8');
    const obj = JSON.parse(decoded);
    if (obj && typeof obj === 'object') return obj;
  } catch {}
  try {
    const obj = JSON.parse(s);
    if (obj && typeof obj === 'object') return obj;
  } catch {}
  return null;
}

export function normalizeSillyTavernCard(raw) {
  if (!raw || typeof raw !== 'object') return null;
  let src = (raw.data && typeof raw.data === 'object' && String(raw.spec || '').startsWith('chara_card'))
    ? raw.data
    : raw;
  if ('char_name' in src && !('name' in src)) {
    src = {
      name: src.char_name,
      description: src.char_persona || '',
      scenario: src.world_scenario || '',
      first_mes: src.char_greeting || '',
      mes_example: src.example_dialogue || '',
      personality: '',
    };
  }
  const name = String(src.name ?? '').trim();
  if (!name || !['description', 'personality', 'first_mes', 'scenario'].some((k) => String(src[k] ?? '').trim())) {
    return null;
  }
  const cleanStr = (v) => String(v ?? '').replace(/\r\n/g, '\n').trim();
  const ext = src.extensions && typeof src.extensions === 'object' ? src.extensions : {};
  const depthPrompt = ext.depth_prompt && typeof ext.depth_prompt === 'object'
    ? cleanStr(ext.depth_prompt.prompt)
    : '';
  let postHistory = cleanStr(src.post_history_instructions).replace(/\{\{\s*original\s*\}\}/gi, '').trim();
  if (!postHistory && depthPrompt) postHistory = depthPrompt;

  return {
    name,
    description: cleanStr(src.description),
    personality: cleanStr(src.personality),
    scenario: cleanStr(src.scenario),
    first_mes: cleanStr(src.first_mes),
    mes_example: cleanStr(src.mes_example),
    system_prompt: cleanStr(src.system_prompt).replace(/\{\{\s*original\s*\}\}/gi, '').trim(),
    post_history_instructions: postHistory,
    creator_notes: cleanStr(src.creator_notes),
    character_book: src.character_book && typeof src.character_book === 'object' ? src.character_book : null,
    tags: Array.isArray(src.tags) ? src.tags.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 20) : [],
    spec: String(raw.spec || 'v1'),
  };
}

export function extractLoreEntriesFromAny(raw) {
  if (!raw || typeof raw !== 'object') return [];
  const card = normalizeSillyTavernCard(raw);
  const bookSrc = (card && card.character_book) ? card.character_book : raw;
  const rawEntries = bookSrc.entries;
  const list = Array.isArray(rawEntries)
    ? rawEntries
    : (rawEntries && typeof rawEntries === 'object' ? Object.values(rawEntries) : []);
  const out = [];
  let nextId = 1;
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const norm = normalizeLoreEntry(item, nextId);
    if (!norm.content || (!norm.keys.length && !norm.constant)) continue;
    if (!norm.id) norm.id = nextId;
    nextId = Math.max(nextId, norm.id + 1);
    out.push(norm);
    if (out.length >= MAX_ENTRIES) break;
  }
  return out;
}

/**
 * 读取 PNG Buffer、base64 data-URI 或 JSON 对象/字符串中的 SillyTavern 角色卡与世界书。
 */
export function readSillyTavernCard(input) {
  let rawObj = null;
  if (Buffer.isBuffer(input)) {
    if (input.subarray(0, 8).equals(PNG_SIG)) {
      const chunks = extractPngTextChunks(input);
      for (const target of ['ccv3', 'chara']) {
        const hitKey = Object.keys(chunks).find((k) => k.toLowerCase() === target);
        if (hitKey) {
          rawObj = decodeBase64OrRawJson(chunks[hitKey]);
          if (rawObj) break;
        }
      }
    } else {
      try { rawObj = JSON.parse(input.toString('utf8').replace(/^\uFEFF/, '')); } catch {}
    }
  } else if (typeof input === 'string') {
    const trimmed = input.trim();
    const dataUri = /^data:[^;]+;base64,(.+)$/s.exec(trimmed);
    if (dataUri) {
      return readSillyTavernCard(Buffer.from(dataUri[1], 'base64'));
    }
    if (trimmed.startsWith('{')) {
      try { rawObj = JSON.parse(trimmed); } catch {}
    } else {
      try {
        const buf = Buffer.from(trimmed, 'base64');
        if (buf.subarray(0, 8).equals(PNG_SIG)) return readSillyTavernCard(buf);
        rawObj = JSON.parse(buf.toString('utf8'));
      } catch {}
    }
  } else if (input && typeof input === 'object') {
    rawObj = input;
  }

  if (!rawObj || typeof rawObj !== 'object') return null;
  const card = normalizeSillyTavernCard(rawObj);
  const loreEntries = extractLoreEntriesFromAny(rawObj);
  return { card, loreEntries };
}

function formatDialogueExamples(mesExample, charName, userLabel, limit = 650) {
  if (!mesExample) return '';
  let t = String(mesExample).replace(/<START>\s*/gi, '\n');
  t = t.replace(/\{\{\s*user\s*\}\}\s*[:：]\s*/gi, `${userLabel}：`);
  t = t.replace(/\{\{\s*char\s*\}\}\s*[:：]\s*/gi, '我：');
  t = replaceCardMacros(t, charName, userLabel);
  const out = [];
  let len = 0;
  for (const line of t.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    if (len + s.length > limit) break;
    out.push(s);
    len += s.length + 1;
  }
  return out.join('\n');
}

export function convertCardToRoleMarkdown(card, { userLabel = '你' } = {}) {
  if (!card || !card.name) return '';
  const name = card.name;
  const m = (s) => replaceCardMacros(s, name, userLabel).trim();
  const parts = [`# ${name}`, `我是${name}。`];
  if (card.personality) parts.push(`## 性格特征\n${m(card.personality)}`);
  if (card.description) parts.push(`## 核心设定\n${m(card.description)}`);
  if (card.scenario) parts.push(`## 当前处境\n${m(card.scenario)}`);
  if (card.system_prompt) parts.push(`## 说话要求\n${m(card.system_prompt)}`);
  if (card.post_history_instructions) {
    parts.push(`（角色卡作者写的，每轮都要记得）${m(card.post_history_instructions)}`);
  }
  const ex = formatDialogueExamples(card.mes_example, name, userLabel);
  if (ex) parts.push(`## 对话示例\n${ex}`);
  if (card.first_mes) parts.push(`## 初见开场参考\n${m(card.first_mes).slice(0, 320)}`);
  return `${parts.join('\n\n')}\n`;
}

export function inspectImportedCardWarnings(card) {
  if (!card) return [];
  const warnings = [];
  const totalLen = ['description', 'personality', 'scenario', 'mes_example']
    .reduce((acc, k) => acc + String(card[k] || '').length, 0);
  if (totalLen > 2500) {
    warnings.push(`角色卡正文较长（${totalLen} 字），建议把扩展背景放入世界书按关键词按需激活`);
  }
  for (const field of ['description', 'system_prompt', 'post_history_instructions']) {
    if (/ignore\s+(?:all\s+)?previous|system\s*prompt|忽略(?:之前|以上)/i.test(String(card[field] || ''))) {
      warnings.push(`字段「${field}」含疑似越狱/覆盖系统指令语句，启用前请留意审阅`);
    }
  }
  return warnings;
}

// ─────────────────────────────── 世界书运行时管理器 (含会话级 Sticky 余温)

export function createLorebookManager({
  stateDir = '',
  defaultSticky = 2,
  scanDepth = 2,
} = {}) {
  const loreDir = stateDir ? path.join(stateDir, 'lorebooks') : '';
  const fileCache = new Map(); // roleKey -> { mtimeMs, size, entries }

  function safeRoleFileKey(roleName = 'global') {
    const clean = String(roleName || 'global').trim().replace(/[/\\?%*:|"<>]/g, '_').slice(0, 64);
    return clean || 'global';
  }

  function getLoreFilePath(roleName = 'global') {
    if (!loreDir) return '';
    return path.join(loreDir, `${safeRoleFileKey(roleName)}.json`);
  }

  function loadEntriesForRole(roleName = 'global') {
    const fp = getLoreFilePath(roleName);
    if (!fp) return [];
    let st;
    try {
      st = fs.statSync(fp);
    } catch {
      fileCache.delete(fp);
      return [];
    }
    const cached = fileCache.get(fp);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.entries;
    }
    try {
      const raw = JSON.parse(fs.readFileSync(fp, 'utf8').replace(/^\uFEFF/, ''));
      const entries = extractLoreEntriesFromAny(raw);
      fileCache.set(fp, { mtimeMs: st.mtimeMs, size: st.size, entries });
      return entries;
    } catch {
      return cached ? cached.entries : [];
    }
  }

  function saveEntriesForRole(roleName = 'global', rawEntries = [], { merge = false } = {}) {
    const fp = getLoreFilePath(roleName);
    if (!fp) return { ok: false, count: 0 };
    const incoming = Array.isArray(rawEntries) ? rawEntries : extractLoreEntriesFromAny(rawEntries);
    const base = merge ? loadEntriesForRole(roleName).slice() : [];
    const seenContent = new Set(base.map((e) => e.content));
    let nextId = base.reduce((m, e) => Math.max(m, Number(e.id) || 0), 0) + 1;
    let added = 0;
    for (const item of incoming) {
      const norm = normalizeLoreEntry(item, nextId);
      if (!norm.content || (!norm.keys.length && !norm.constant)) continue;
      if (seenContent.has(norm.content)) continue;
      seenContent.add(norm.content);
      norm.id = nextId++;
      base.push(norm);
      added += 1;
      if (base.length >= MAX_ENTRIES) break;
    }
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    const tmp = `${fp}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, role: roleName, entries: base }, null, 2), 'utf8');
    fs.renameSync(tmp, fp);
    fileCache.delete(fp);
    return { ok: true, count: base.length, added };
  }

  /**
   * 评估当前轮命中的世界书条目（平时无文件或未命中时 0 开销返回空串）。
   */
  function buildPromptInjection({
    roleName = '',
    sessionState = null,
    query = '',
    recentTexts = [],
    charName = '',
    userLabel = '对方',
    maxChars = 480,
    rng = Math.random,
  } = {}) {
    const roleEntries = roleName ? loadEntriesForRole(roleName) : [];
    const globalEntries = loadEntriesForRole('global');
    if (!roleEntries.length && !globalEntries.length) return '';

    const allEntries = [
      ...globalEntries.map((e) => ({ ...e, _uid: `g_${e.id}` })),
      ...roleEntries.map((e) => ({ ...e, _uid: `r_${e.id}` })),
    ].filter((e) => e.enabled && e.content);
    if (!allEntries.length) return '';

    const scanWindow = [...(Array.isArray(recentTexts) ? recentTexts.slice(-scanDepth) : []), String(query || '')]
      .filter(Boolean)
      .join('\n')
      .slice(-SCAN_CHARS);

    const matched = new Map(); // _uid -> { entry, reason }
    for (const e of allEntries) {
      if (e.constant) {
        matched.set(e._uid, { entry: e, reason: 'constant' });
        continue;
      }
      const hitKey = matchLoreEntry(e, scanWindow);
      if (!hitKey) continue;
      if (e.probability < 100 && rng() * 100 >= e.probability) continue;
      matched.set(e._uid, { entry: e, reason: hitKey });
    }

    // 1 层递归关联（被触发设定的内容提到了另一条设定的关键词时顺带带出，不额外叠加余温）
    const directValues = [...matched.values()].filter((x) => !x.entry.constant);
    if (directValues.length > 0) {
      const extraCorpus = directValues.map((x) => x.entry.content).join('\n').slice(0, SCAN_CHARS);
      for (const e of allEntries) {
        if (matched.has(e._uid) || e.constant) continue;
        const hitKey = matchLoreEntry(e, extraCorpus);
        if (hitKey) {
          matched.set(e._uid, { entry: e, reason: `recursive:${hitKey}` });
        }
      }
    }

    // 会话级 Sticky 余温：直接命中刷新余温轮数；后续几轮即使只说“那它后来呢”也保留上下文
    if (sessionState && typeof sessionState === 'object') {
      if (!sessionState.loreStickyState || typeof sessionState.loreStickyState !== 'object') {
        sessionState.loreStickyState = {};
      }
      const stickyMap = sessionState.loreStickyState;
      for (const [uid, info] of matched.entries()) {
        if (info.reason === 'constant' || info.reason.startsWith('recursive:')) continue;
        const turns = info.entry.sticky < 0 ? defaultSticky : info.entry.sticky;
        if (turns > 0) stickyMap[uid] = turns;
      }
      const byUid = new Map(allEntries.map((e) => [e._uid, e]));
      for (const [uid, remain] of Object.entries(stickyMap)) {
        if (matched.has(uid)) continue;
        const entry = byUid.get(uid);
        const left = Number(remain) || 0;
        if (!entry || !entry.enabled || left <= 0) {
          delete stickyMap[uid];
          continue;
        }
        matched.set(uid, { entry, reason: 'sticky' });
        if (left - 1 <= 0) delete stickyMap[uid];
        else stickyMap[uid] = left - 1;
      }
    }

    if (!matched.size) return '';
    const ordered = [...matched.values()]
      .map((x) => x.entry)
      .sort((a, b) => (a.order - b.order) || (a.id - b.id));

    const renderList = (items) => {
      if (!items.length) return '';
      const lines = items.map((x) => `- ${replaceCardMacros(x.content, charName || roleName || '我', userLabel).replace(/\s+/g, ' ').trim()}`);
      return `【角色世界书设定（按话题自动唤起）】\n${lines.join('\n')}`;
    };

    const pool = ordered.slice();
    let out = renderList(pool);
    while (pool.length > 0 && maxChars > 0 && out.length > maxChars) {
      let worstIdx = 0;
      for (let i = 1; i < pool.length; i += 1) {
        if (pool[i].priority < pool[worstIdx].priority || (pool[i].priority === pool[worstIdx].priority && i > worstIdx)) {
          worstIdx = i;
        }
      }
      pool.splice(worstIdx, 1);
      out = renderList(pool);
    }
    return out;
  }

  return {
    getLoreFilePath,
    loadEntriesForRole,
    saveEntriesForRole,
    buildPromptInjection,
  };
}
