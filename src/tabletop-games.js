/**
 * 短局群聊桌游状态机引擎：海龟汤、谁是卧底 & 数字炸弹 (src/tabletop-games.js)
 *
 * 核心架构（三支柱 + 跨重启快照恢复）：
 * 1. 入座玩家分流（Seated Player Routing）：
 *    - 单会话单活跃牌桌，精准维护入座玩家集合（seatedPlayers）；
 *    - 未入座群友正常水群 100% 原样放行（{ handled: false }），零误触、零污染；
 *    - 入座玩家以括号 `(` / `（` 开头的发言视为场外话（OOC），同样原样放行。
 * 2. 15 分钟无操作自动散桌（Idle Auto-Disband）+ 活跃牌桌原子持久化（tabletop-active.json）：
 *    - 每次有效桌游交互刷新 lastActiveAt、顺延定时器并落盘快照，进程热重启后按剩余时间无缝续接牌桌；
 *    - 超时自动揭晓未完汤底/卧底词底/炸弹数字、立即清空入座分流表恢复正常群聊，并回调通知群内。
 * 3. 本地题库骨架（50 汤 + 120 组卧底词对 + JSON/YAML 自定义题包）：
 *    - 内置精选分级海龟汤题库与 8 大领域谁是卧底词对库；
 *    - 支持在 `<stateDir>/tabletop-packs/` 导入 `.json` / `.yaml` / `.yml` 自定义题包；
 *    - 全程使用 node:crypto randomInt 加密级真随机，零新依赖、零外部网络请求。
 */

import { createHash, randomInt } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';
import {
  BUILTIN_TURTLE_SOUPS,
  BUILTIN_UNDERCOVER_PAIRS,
} from './tabletop-builtin-bank.js';

export { BUILTIN_TURTLE_SOUPS, BUILTIN_UNDERCOVER_PAIRS };

export const DEFAULT_TABLETOP_CONFIG = Object.freeze({
  enabled: false,
  allowGroups: [],
  idleTimeoutMinutes: 15,
  aiHost: true,
});

const MAX_PACK_BYTES = 512 * 1024;
const SAFE_PACK_EXTS = new Set(['.json', '.yaml', '.yml']);

export function normalizeTabletopConfig(raw = {}, existing = DEFAULT_TABLETOP_CONFIG) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const prev = existing && typeof existing === 'object' ? existing : DEFAULT_TABLETOP_CONFIG;

  const parseGroups = (val) => {
    const arr = Array.isArray(val)
      ? val
      : (typeof val === 'string' ? val.split(/[\s,，、;；]+/).filter(Boolean) : []);
    const parsed = [...new Set(
      arr.map((x) => String(x || '').trim().replace(/^(?:(?:qq|wechat):)?group:/i, ''))
        .filter((x) => /^\d{4,20}$/.test(x)),
    )].slice(0, 100);
    if (arr.length > 0 && parsed.length === 0) return ['__invalid_none__'];
    return parsed;
  };

  const rawMin = src.idleTimeoutMinutes !== undefined ? Number(src.idleTimeoutMinutes) : Number(prev.idleTimeoutMinutes ?? 15);
  const idleTimeoutMinutes = Number.isFinite(rawMin)
    ? Math.min(60, Math.max(3, Math.round(rawMin)))
    : 15;

  return {
    enabled: src.enabled !== undefined ? Boolean(src.enabled) : Boolean(prev.enabled),
    allowGroups: src.allowGroups !== undefined ? parseGroups(src.allowGroups) : parseGroups(prev.allowGroups),
    idleTimeoutMinutes,
    aiHost: src.aiHost !== undefined ? Boolean(src.aiHost) : (prev.aiHost !== false),
  };
}

export function isTabletopSessionAllowed(sessionKey, config = DEFAULT_TABLETOP_CONFIG) {
  const cfg = normalizeTabletopConfig(config);
  if (!cfg.enabled) return false;
  const k = String(sessionKey || '').trim();
  if (!k) return false;
  if (!cfg.allowGroups.length) return true;
  const m = /^(?:(?:qq|wechat):)?group:(\d+)$/i.exec(k);
  if (m) {
    const gid = m[1];
    return cfg.allowGroups.includes(gid) || cfg.allowGroups.includes(k);
  }
  return false;
}

export function isOocRemark(text = '') {
  const s = String(text || '').trim();
  if (!s) return false;
  return s.startsWith('(') || s.startsWith('（') || /^【场外】/.test(s);
}

function sanitizePackFileName(rawName = '') {
  const base = path.basename(String(rawName || '').trim());
  const ext = path.extname(base).toLowerCase();
  if (!SAFE_PACK_EXTS.has(ext)) {
    throw new Error('题包文件仅支持 .json / .yaml / .yml 格式');
  }
  const stem = base.slice(0, base.length - ext.length).replace(/[^a-zA-Z0-9_\u4e00-\u9fa5-]/g, '_').slice(0, 48);
  if (!stem) throw new Error('题包文件名无效');
  return `${stem}${ext}`;
}

function normalizeCustomSoupItem(item, fallbackPrefix = 'custom_soup', idx = 0) {
  if (!item || typeof item !== 'object') return null;
  const title = String(item.title || item.name || item.标题 || '').trim().slice(0, 48);
  const surface = String(item.surface || item.question || item.汤面 || '').trim().slice(0, 600);
  const bottom = String(item.bottom || item.answer || item.truth || item.汤底 || '').trim().slice(0, 800);
  if (!title || !surface || !bottom) return null;
  const category = String(item.category || item.分类 || '自定义').trim().slice(0, 20) || '自定义';
  const difficulty = String(item.difficulty || item.难度 || '进阶').trim().slice(0, 12) || '进阶';
  const rawHints = Array.isArray(item.hints || item.线索 || item.提示) ? (item.hints || item.线索 || item.提示) : [];
  const hints = rawHints.map((h) => String(h || '').trim().slice(0, 200)).filter(Boolean).slice(0, 5);
  const toStrArr = (v) => (Array.isArray(v) ? v.map((x) => String(x || '').trim()).filter(Boolean) : []);
  const rawAns = item.answerKeywords || item.keyGroups || item.破案关键词 || [];
  const answerKeywords = Array.isArray(rawAns)
    ? rawAns
        .map((g) => (Array.isArray(g) ? toStrArr(g) : (typeof g === 'string' && g.trim() ? [g.trim()] : [])))
        .filter((g) => g.length > 0)
    : [];
  const idSeed = String(item.id || `${fallbackPrefix}_${idx}_${title}`);
  const id = `pack_${createHash('sha256').update(idSeed).digest('hex').slice(0, 12)}`;
  return {
    id,
    title,
    category,
    difficulty,
    surface,
    bottom,
    hints,
    yesKeywords: toStrArr(item.yesKeywords || item.是关键词),
    noKeywords: toStrArr(item.noKeywords || item.否关键词),
    answerKeywords,
    custom: true,
  };
}

function normalizeCustomPairItem(item, fallbackPrefix = 'custom_uc', idx = 0) {
  if (Array.isArray(item) && item.length >= 2) {
    const c = String(item[0] || '').trim().slice(0, 24);
    const u = String(item[1] || '').trim().slice(0, 24);
    if (!c || !u || c === u) return null;
    const cat = item[2] ? String(item[2]).trim().slice(0, 20) : '自定义';
    const id = `uc_${createHash('sha256').update(`${fallbackPrefix}_${idx}_${c}_${u}`).digest('hex').slice(0, 12)}`;
    return { id, category: cat || '自定义', civilian: c, undercover: u, custom: true };
  }
  if (!item || typeof item !== 'object') return null;
  const civilian = String(item.civilian || item.wordA || item.平民词 || item.平民 || '').trim().slice(0, 24);
  const undercover = String(item.undercover || item.wordB || item.卧底词 || item.卧底 || '').trim().slice(0, 24);
  if (!civilian || !undercover || civilian === undercover) return null;
  const category = String(item.category || item.分类 || '自定义').trim().slice(0, 20) || '自定义';
  const id = `uc_${createHash('sha256').update(`${fallbackPrefix}_${idx}_${civilian}_${undercover}`).digest('hex').slice(0, 12)}`;
  return { id, category, civilian, undercover, custom: true };
}

function parseTabletopPackDocument(rawContent, fileName = 'pack.json') {
  const str = typeof rawContent === 'string' ? rawContent : JSON.stringify(rawContent);
  if (Buffer.byteLength(str, 'utf8') > MAX_PACK_BYTES) {
    throw new Error('题包体积不能超过 512 KB');
  }
  const ext = path.extname(fileName).toLowerCase();
  let doc;
  if (ext === '.yaml' || ext === '.yml') {
    doc = yaml.load(str, { schema: yaml.JSON_SCHEMA });
  } else {
    try {
      doc = JSON.parse(str);
    } catch {
      doc = yaml.load(str, { schema: yaml.JSON_SCHEMA });
    }
  }
  if (!doc || typeof doc !== 'object') {
    throw new Error('题包内容必须是有效的 JSON 或 YAML 对象');
  }
  const stem = path.basename(fileName, path.extname(fileName));
  const title = String(doc.title || doc.name || doc.题包名 || stem).trim().slice(0, 48) || stem;

  const rawSoups = Array.isArray(doc)
    ? doc
    : (doc.soups || doc.turtleSoups || doc.海龟汤 || []);
  const rawPairs = Array.isArray(doc)
    ? []
    : (doc.undercover || doc.wordPairs || doc.undercoverPairs || doc.谁是卧底 || []);

  const soups = (Array.isArray(rawSoups) ? rawSoups : [])
    .map((it, i) => normalizeCustomSoupItem(it, stem, i))
    .filter(Boolean);
  const pairs = (Array.isArray(rawPairs) ? rawPairs : [])
    .map((it, i) => normalizeCustomPairItem(it, stem, i))
    .filter(Boolean);

  if (soups.length === 0 && pairs.length === 0) {
    throw new Error('题包中未解析到有效的海龟汤题目（soups）或谁是卧底词对（undercover）');
  }
  return { title, soups, pairs };
}

function matchesSoupSolution(soup, guessText = '') {
  const clean = String(guessText || '').toLowerCase();
  if (!clean || clean.length < 3) return { solved: false, hitGroups: 0, totalGroups: 0 };
  const groups = Array.isArray(soup?.answerKeywords) ? soup.answerKeywords : [];
  if (!groups.length) return { solved: false, hitGroups: 0, totalGroups: 0 };
  let hitGroups = 0;
  for (const g of groups) {
    if (Array.isArray(g) && g.some((kw) => kw && clean.includes(String(kw).toLowerCase()))) {
      hitGroups += 1;
    }
  }
  const required = groups.length <= 2 ? groups.length : Math.max(2, groups.length - 1);
  return {
    solved: hitGroups >= required,
    hitGroups,
    totalGroups: groups.length,
  };
}

function judgeSoupLocally(soup, questionText = '') {
  const clean = String(questionText || '').toLowerCase();
  const sol = matchesSoupSolution(soup, clean);
  if (sol.solved) return { verdict: '破案', solved: true };
  const yesHit = (soup?.yesKeywords || []).some((kw) => kw && clean.includes(String(kw).toLowerCase()));
  const noHit = (soup?.noKeywords || []).some((kw) => kw && clean.includes(String(kw).toLowerCase()));
  if (yesHit && noHit) return { verdict: '是也不是（部分沾边，建议拆细一点问）', solved: false };
  if (yesHit) return { verdict: '是！', solved: false };
  if (noHit) return { verdict: '不是。', solved: false };
  return { verdict: '无关（或离线模式下无法仅凭关键词确认，可换个具体关键词追问或用 .提示）', solved: false };
}

function looksLikeSoupQuestion(text = '') {
  const s = String(text || '').trim();
  if (!s || s.length > 160) return false;
  if (/[?？]$/.test(s)) return true;
  return /(?:是不是|有没有|是否|对不对|行不行|能不能|会是|难道|莫非|有关|因为|死|盲|瞎|凶手|职业|[吗呢]\s*$)/u.test(s);
}

function shuffleWithCrypto(items) {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = randomInt(0, i + 1);
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

function gameDisplayName(gameType) {
  if (gameType === 'turtle_soup') return '海龟汤';
  if (gameType === 'undercover') return '谁是卧底';
  if (gameType === 'number_bomb') return '数字炸弹';
  return '桌游';
}

/**
 * 创建短局桌游状态机与本地题库管理器。
 * @param {string} stateDir - 状态持久化目录
 * @param {{ idleTimeoutMsOverride?: number }} [options]
 */
export function createTabletopGameManager(stateDir, options = {}) {
  const packsDir = stateDir ? path.join(stateDir, 'tabletop-packs') : '';
  const activeSnapshotFile = stateDir ? path.join(stateDir, 'tabletop-active.json') : '';
  const customPacks = new Map(); // id(fileName) -> { id, fileName, title, soups, pairs, updatedAt }
  const tables = new Map(); // sessionKey -> Table
  const recentHistory = new Map(); // sessionKey -> { soups: string[], pairs: string[] }
  let asyncNotifier = null;

  function loadCustomPacksFromDisk() {
    customPacks.clear();
    if (!packsDir || !fs.existsSync(packsDir)) return;
    let names = [];
    try {
      names = fs.readdirSync(packsDir);
    } catch {
      return;
    }
    for (const name of names) {
      const ext = path.extname(name).toLowerCase();
      if (!SAFE_PACK_EXTS.has(ext)) continue;
      const fullPath = path.join(packsDir, name);
      try {
        const st = fs.statSync(fullPath);
        if (!st.isFile() || st.size > MAX_PACK_BYTES) continue;
        const raw = fs.readFileSync(fullPath, 'utf8');
        const parsed = parseTabletopPackDocument(raw, name);
        customPacks.set(name, {
          id: name,
          fileName: name,
          title: parsed.title,
          soups: parsed.soups,
          pairs: parsed.pairs,
          updatedAt: st.mtimeMs || Date.now(),
        });
      } catch {}
    }
  }

  function persistActiveTables() {
    if (!activeSnapshotFile) return;
    try {
      if (tables.size === 0) {
        if (fs.existsSync(activeSnapshotFile)) {
          try { fs.unlinkSync(activeSnapshotFile); } catch {}
        }
        return;
      }
      const serialized = [];
      for (const t of tables.values()) {
        const { idleTimer: _timer, seatedPlayers, votes, ...rest } = t;
        serialized.push({
          ...rest,
          seatedPlayers: [...(seatedPlayers?.values() || [])],
          votes: votes instanceof Map ? [...votes.entries()] : [],
        });
      }
      fs.mkdirSync(path.dirname(activeSnapshotFile), { recursive: true });
      const tmp = `${activeSnapshotFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, savedAt: Date.now(), tables: serialized }, null, 2), 'utf8');
      fs.renameSync(tmp, activeSnapshotFile);
    } catch {}
  }

  function clearTableTimer(table) {
    if (table?.idleTimer) {
      clearTimeout(table.idleTimer);
      table.idleTimer = null;
    }
  }

  function formatTimeoutDisbandReply(table) {
    const mins = Math.max(1, Math.round((table.idleTimeoutMs || 900_000) / 60_000));
    const idleLabel = table.idleTimeoutMs < 60_000
      ? `${Math.max(1, Math.round(table.idleTimeoutMs / 1000))} 秒`
      : `${mins} 分钟`;
    if (table.gameType === 'turtle_soup' && table.soup) {
      return [
        `⏰【自动散桌】本桌海龟汤《${table.soup.title}》已连续 ${idleLabel} 无有效互动，牌桌自动解散（入座分流已解除，群聊恢复常态）。`,
        `📖 未完汤底揭晓：${table.soup.bottom}`,
      ].join('\n');
    }
    if (table.gameType === 'undercover') {
      const lines = [
        `⏰【自动散桌】本桌「谁是卧底」已连续 ${idleLabel} 无操作，牌桌自动解散（入座分流已解除）。`,
      ];
      if (table.phase !== 'lobby' && table.pair) {
        lines.push(`🔑 本局词底：平民词【${table.pair.civilianWord}】｜卧底词【${table.pair.undercoverWord}】`);
        const roleLines = [...table.seatedPlayers.values()]
          .sort((a, b) => a.seatNo - b.seatNo)
          .map((p) => `#${p.seatNo} ${p.name}：${p.role === 'undercover' ? '卧底' : (p.role === 'blank' ? '白板' : '平民')}`);
        lines.push(`🎭 身份揭晓：${roleLines.join(' · ')}`);
      }
      return lines.join('\n');
    }
    if (table.gameType === 'number_bomb') {
      return `⏰【自动散桌】本桌「数字炸弹」已连续 ${idleLabel} 无操作自动解散（隐藏炸弹数字为：【${table.bombNumber}】，入座分流已解除）。`;
    }
    return '⏰【自动散桌】桌游牌桌已超时自动解散。';
  }

  function armExpiryTimer(table, delayMs) {
    clearTableTimer(table);
    const waitMs = Math.max(20, Math.round(Number(delayMs) || 900_000));
    table.idleTimer = setTimeout(() => {
      const current = tables.get(table.sessionKey);
      if (current !== table) return;
      tables.delete(table.sessionKey);
      table.idleTimer = null;
      persistActiveTables();
      const publicReply = formatTimeoutDisbandReply(table);
      if (typeof asyncNotifier === 'function') {
        void Promise.resolve(asyncNotifier({
          sessionKey: table.sessionKey,
          publicReply,
          reason: 'idle_timeout',
          gameType: table.gameType,
        })).catch(() => {});
      }
    }, waitMs);
    table.idleTimer.unref?.();
  }

  function touchTableTimer(table, cfg = DEFAULT_TABLETOP_CONFIG) {
    const now = Date.now();
    table.lastActiveAt = now;
    const cfgNorm = normalizeTabletopConfig(cfg);
    const timeoutMs = Number(options.idleTimeoutMsOverride) > 0
      ? Number(options.idleTimeoutMsOverride)
      : (Number(table.customIdleTimeoutMs) > 0 ? Number(table.customIdleTimeoutMs) : cfgNorm.idleTimeoutMinutes * 60_000);
    table.idleTimeoutMs = timeoutMs;
    table.expiresAt = now + timeoutMs;
    armExpiryTimer(table, timeoutMs);
    persistActiveTables();
  }

  function restoreActiveTablesFromDisk() {
    if (!activeSnapshotFile || !fs.existsSync(activeSnapshotFile)) return;
    let hadExpired = false;
    try {
      const parsed = JSON.parse(fs.readFileSync(activeSnapshotFile, 'utf8'));
      const list = Array.isArray(parsed?.tables) ? parsed.tables : [];
      const now = Date.now();
      for (const raw of list) {
        if (!raw || typeof raw !== 'object' || !raw.sessionKey || !raw.gameType) continue;
        const expiresAt = Number(raw.expiresAt) || 0;
        if (expiresAt <= now) {
          hadExpired = true;
          continue;
        }
        const playerArr = Array.isArray(raw.seatedPlayers) ? raw.seatedPlayers : [];
        if (playerArr.length === 0) continue;
        const seatedMap = new Map();
        for (const p of playerArr) {
          if (p && p.userId) seatedMap.set(String(p.userId), { ...p, userId: String(p.userId) });
        }
        if (seatedMap.size === 0) continue;
        const voteEntries = Array.isArray(raw.votes) ? raw.votes : [];
        const restored = {
          ...raw,
          seatedPlayers: seatedMap,
          votes: new Map(voteEntries.map(([k, v]) => [String(k), Number(v) || 0])),
          idleTimer: null,
        };
        tables.set(restored.sessionKey, restored);
        armExpiryTimer(restored, expiresAt - now);
      }
    } catch {
      return;
    }
    if (hadExpired) persistActiveTables();
  }

  loadCustomPacksFromDisk();
  restoreActiveTablesFromDisk();

  function getAllSoups() {
    const custom = [...customPacks.values()].flatMap((p) => p.soups);
    return [...BUILTIN_TURTLE_SOUPS, ...custom];
  }

  function getAllPairs() {
    const custom = [...customPacks.values()].flatMap((p) => p.pairs);
    return [...BUILTIN_UNDERCOVER_PAIRS, ...custom];
  }

  function listPacks() {
    const builtin = {
      id: '__builtin__',
      fileName: 'builtin-starter-bank',
      title: '内置精选桌游大题库底座',
      builtin: true,
      soupCount: BUILTIN_TURTLE_SOUPS.length,
      pairCount: BUILTIN_UNDERCOVER_PAIRS.length,
      categories: [...new Set([
        ...BUILTIN_TURTLE_SOUPS.map((s) => s.category),
        ...BUILTIN_UNDERCOVER_PAIRS.map((p) => p.category),
      ])],
    };
    const custom = [...customPacks.values()]
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .map((p) => ({
        id: p.id,
        fileName: p.fileName,
        title: p.title,
        builtin: false,
        soupCount: p.soups.length,
        pairCount: p.pairs.length,
        updatedAt: p.updatedAt,
      }));
    return [builtin, ...custom];
  }

  function savePackFile({ fileName, content }) {
    if (!packsDir) throw new Error('未配置桌游题包存储目录');
    const cleanName = sanitizePackFileName(fileName);
    const textContent = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
    const parsed = parseTabletopPackDocument(textContent, cleanName);
    fs.mkdirSync(packsDir, { recursive: true });
    const fullPath = path.join(packsDir, cleanName);
    const tmp = `${fullPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, textContent, 'utf8');
    fs.renameSync(tmp, fullPath);
    const rec = {
      id: cleanName,
      fileName: cleanName,
      title: parsed.title,
      soups: parsed.soups,
      pairs: parsed.pairs,
      updatedAt: Date.now(),
    };
    customPacks.set(cleanName, rec);
    return {
      id: rec.id,
      fileName: rec.fileName,
      title: rec.title,
      soupCount: rec.soups.length,
      pairCount: rec.pairs.length,
    };
  }

  function deletePackFile(id) {
    const cleanId = path.basename(String(id || '').trim());
    if (!cleanId || cleanId === '__builtin__') {
      throw new Error('内置题库底座不可删除');
    }
    const existed = customPacks.delete(cleanId);
    if (packsDir) {
      const fullPath = path.join(packsDir, cleanId);
      if (fs.existsSync(fullPath)) {
        try { fs.unlinkSync(fullPath); } catch {}
      }
    }
    return existed;
  }

  function getSessionHistory(sessionKey) {
    let h = recentHistory.get(sessionKey);
    if (!h) {
      h = { soups: [], pairs: [] };
      recentHistory.set(sessionKey, h);
    }
    return h;
  }

  function pickSoup(sessionKey, filterKeyword = '') {
    const all = getAllSoups();
    const kw = String(filterKeyword || '').trim().toLowerCase();
    let pool = kw
      ? all.filter((s) => (
          s.title.toLowerCase().includes(kw)
          || s.category.toLowerCase().includes(kw)
          || s.difficulty.toLowerCase().includes(kw)
          || s.surface.toLowerCase().includes(kw)
        ))
      : all;
    if (!pool.length) pool = all;
    const hist = getSessionHistory(sessionKey);
    let fresh = pool.filter((s) => !hist.soups.includes(s.id));
    if (!fresh.length) {
      hist.soups = [];
      fresh = pool;
    }
    const picked = fresh[randomInt(0, fresh.length)];
    hist.soups.push(picked.id);
    if (hist.soups.length > 35) hist.soups.shift();
    return picked;
  }

  function pickUndercoverPair(sessionKey, filterCategory = '') {
    const all = getAllPairs();
    const kw = String(filterCategory || '').trim().toLowerCase();
    let pool = kw
      ? all.filter((p) => (
          p.category.toLowerCase().includes(kw)
          || p.civilian.toLowerCase().includes(kw)
          || p.undercover.toLowerCase().includes(kw)
        ))
      : all;
    if (!pool.length) pool = all;
    const hist = getSessionHistory(sessionKey);
    let fresh = pool.filter((p) => !hist.pairs.includes(p.id));
    if (!fresh.length) {
      hist.pairs = [];
      fresh = pool;
    }
    const picked = fresh[randomInt(0, fresh.length)];
    hist.pairs.push(picked.id);
    if (hist.pairs.length > 60) hist.pairs.shift();
    const swap = randomInt(0, 2) === 1;
    return {
      id: picked.id,
      category: picked.category,
      civilianWord: swap ? picked.undercover : picked.civilian,
      undercoverWord: swap ? picked.civilian : picked.undercover,
    };
  }

  function destroyTable(sessionKey) {
    const t = tables.get(sessionKey);
    if (t) {
      clearTableTimer(t);
      tables.delete(sessionKey);
      persistActiveTables();
    }
    return t || null;
  }

  function setTimeoutNotifier(fn) {
    asyncNotifier = typeof fn === 'function' ? fn : null;
  }

  /**
   * 停止当前实例内的内存定时器。默认 `preserveDisk = true` 保留磁盘活跃快照以便桥接热重启后无缝恢复；
   * 传 `{ clearDisk: true }` 则同时清理快照文件。
   */
  function close({ clearDisk = false } = {}) {
    for (const t of tables.values()) {
      clearTableTimer(t);
    }
    tables.clear();
    if (clearDisk) persistActiveTables();
  }

  function serializeTable(t) {
    const now = Date.now();
    const players = [...t.seatedPlayers.values()]
      .sort((a, b) => a.seatNo - b.seatNo)
      .map((p) => ({
        userId: p.userId,
        name: p.name,
        seatNo: p.seatNo,
        alive: p.alive,
      }));
    const title = t.gameType === 'turtle_soup'
      ? t.soup?.title
      : (t.gameType === 'number_bomb'
          ? `范围 ${t.lowBound}~${t.highBound}`
          : (t.pair?.category || '大厅组局中'));
    return {
      sessionKey: t.sessionKey,
      gameType: t.gameType,
      gameLabel: gameDisplayName(t.gameType),
      phase: t.phase,
      title,
      hostId: t.hostId,
      hostName: t.hostName,
      playerCount: players.length,
      players,
      round: t.round || 1,
      questionCount: t.questionCount || 0,
      hintsUsed: t.hintsUsed || 0,
      lowBound: t.lowBound ?? null,
      highBound: t.highBound ?? null,
      startedAt: t.startedAt,
      lastActiveAt: t.lastActiveAt,
      expiresAt: t.expiresAt,
      remainingSec: Math.max(0, Math.round(((t.expiresAt || now) - now) / 1000)),
    };
  }

  function getStatusSnapshot() {
    const activeTables = [...tables.values()].map(serializeTable);
    return {
      activeTables,
      bank: {
        soupCount: getAllSoups().length,
        builtinSoupCount: BUILTIN_TURTLE_SOUPS.length,
        pairCount: getAllPairs().length,
        builtinPairCount: BUILTIN_UNDERCOVER_PAIRS.length,
        packCount: customPacks.size + 1,
      },
      packs: listPacks(),
    };
  }

  function getTable(sessionKey) {
    const t = tables.get(String(sessionKey || '').trim());
    return t ? serializeTable(t) : null;
  }

  function disbandTable(sessionKey, { reason = 'manual', actorName = '管理员' } = {}) {
    const key = String(sessionKey || '').trim();
    const table = destroyTable(key);
    if (!table) return { ok: false, existed: false, publicReply: '' };
    let publicReply = '';
    if (table.gameType === 'turtle_soup' && table.soup) {
      publicReply = [
        `🛑【海龟汤散桌】${actorName} 结束了本局《${table.soup.title}》（共提问 ${table.questionCount} 次，使用提示 ${table.hintsUsed}/${table.soup.hints.length}）。`,
        `📖 汤底真相：${table.soup.bottom}`,
        '（入座分流已清空，群聊恢复常态）',
      ].join('\n');
    } else if (table.gameType === 'undercover') {
      const lines = [`🛑【谁是卧底散桌】${actorName} 结束了本局牌桌（入座分流已清空）。`];
      if (table.phase !== 'lobby' && table.pair) {
        lines.push(`🔑 词底揭晓：平民词【${table.pair.civilianWord}】｜卧底词【${table.pair.undercoverWord}】`);
        const roleStr = [...table.seatedPlayers.values()]
          .sort((a, b) => a.seatNo - b.seatNo)
          .map((p) => `#${p.seatNo} ${p.name}(${p.role === 'undercover' ? '卧底' : (p.role === 'blank' ? '白板' : '平民')})`)
          .join('、');
        lines.push(`🎭 玩家身份：${roleStr}`);
      }
      publicReply = lines.join('\n');
    } else if (table.gameType === 'number_bomb') {
      publicReply = `🛑【数字炸弹散桌】${actorName} 结束了本局（隐藏炸弹数字为：【${table.bombNumber}】，入座分流已清空）。`;
    }
    if (reason === 'admin_console' && publicReply && typeof asyncNotifier === 'function') {
      void Promise.resolve(asyncNotifier({
        sessionKey: key,
        publicReply,
        reason,
        gameType: table.gameType,
      })).catch(() => {});
    }
    return { ok: true, existed: true, publicReply, gameType: table.gameType };
  }

  /**
   * 当 AI 汤主在回复中输出 `【汤底揭晓】` 时自动归档结案，释放所有入座玩家。
   */
  function settleSolvedSoup(sessionKey) {
    const key = String(sessionKey || '').trim();
    const t = tables.get(key);
    if (!t || t.gameType !== 'turtle_soup') return null;
    destroyTable(key);
    const closingNotice = `🎉【海龟汤结案归档】《${t.soup.title}》已成功破案！（本局共 ${t.questionCount} 问 · 提示 ${t.hintsUsed}/${t.soup.hints.length}，入座分流已自动解除）\n📖 官方汤底：${t.soup.bottom}`;
    if (typeof asyncNotifier === 'function') {
      void Promise.resolve(asyncNotifier({
        sessionKey: key,
        publicReply: closingNotice,
        reason: 'ai_host_solved',
        gameType: 'turtle_soup',
      })).catch(() => {});
    }
    return { settled: true, title: t.soup.title, bottom: t.soup.bottom, closingNotice };
  }

  function findActiveUndercoverTableForUser(userId, cfg) {
    const uid = String(userId || '').trim();
    if (!uid) return null;
    for (const t of tables.values()) {
      if (t.gameType === 'undercover' && t.seatedPlayers.has(uid) && isTabletopSessionAllowed(t.sessionKey, cfg)) {
        return t;
      }
    }
    return null;
  }

  function nextSeatNumber(table) {
    const used = new Set([...table.seatedPlayers.values()].map((p) => p.seatNo));
    let n = 1;
    while (used.has(n)) n += 1;
    return n;
  }

  function formatSoupCard(table, { header = '🐢【海龟汤开桌】' } = {}) {
    const s = table.soup;
    const seats = [...table.seatedPlayers.values()]
      .sort((a, b) => a.seatNo - b.seatNo)
      .map((p) => `#${p.seatNo} ${p.name}`)
      .join('、');
    const mins = Math.max(1, Math.round((table.idleTimeoutMs || 900_000) / 60_000));
    const lines = [
      `${header}《${s.title}》 [${s.category} · ${s.difficulty}]`,
      `📜 汤面：${s.surface}`,
    ];
    if (table.hintsUsed > 0) {
      const shownHints = s.hints.slice(0, table.hintsUsed).map((h, i) => `  💡 提示${i + 1}：${h}`);
      lines.push(...shownHints);
    }
    lines.push(
      `🪑 在座侦探（${table.seatedPlayers.size}人）：${seats}`,
      `💬 玩法：群友发「.上桌」入座（未入座群友聊天零打扰）；入座后发「问：...」提问、「猜：...」还原真相、「.提示」看线索、「.公布汤底」结案（括号开头为场外话，${mins} 分钟无操作自动散桌）。`,
    );
    return lines.join('\n');
  }

  function buildHelpText() {
    const snap = getStatusSnapshot();
    return [
      `🎲 短局桌游指令速查（内置海龟汤 ${snap.bank.soupCount} 题 · 谁是卧底 ${snap.bank.pairCount} 组词对 · 数字炸弹）：`,
      '【通用牌桌】.上桌（或 .入座）｜.退桌｜.牌桌｜.散桌（未入座群友正常聊天 100% 不受打扰；入座玩家用括号（...）说场外话不触发判定；15 分钟无操作自动散桌）',
      '【海龟汤】.海龟汤 [分类/关键词]｜.汤面｜.提示（最多 3 条线索）｜问：...｜猜：...｜.换汤｜.公布汤底',
      '【谁是卧底】.谁是卧底 [白板] [分类]｜.发牌（3~12 人私聊发词）｜私聊发 .查词 查看底词｜描述：...｜投 <座号>（支持群内或私聊暗投）｜.跳过｜.结算投票',
      '【数字炸弹】.数字炸弹 [上限]（或 .开口中，默认 1~100）｜入座玩家直接发数字缩圈，踩雷结算散桌（旁观群友发数字零误触）',
    ].join('\n');
  }

  function resolveUndercoverEliminationAndCheckWin(table, eliminatedPlayer, voteSummaryLines) {
    eliminatedPlayer.alive = false;
    const aliveList = [...table.seatedPlayers.values()].filter((p) => p.alive);
    const aliveUndercovers = aliveList.filter((p) => p.role === 'undercover').length;
    const aliveBlanks = aliveList.filter((p) => p.role === 'blank').length;
    const aliveCivilians = aliveList.filter((p) => p.role === 'civilian').length;

    const allInfiltratorsOut = aliveUndercovers === 0 && aliveBlanks === 0;
    const infiltratorsOverpower = (aliveUndercovers + aliveBlanks) >= aliveCivilians;

    if (allInfiltratorsOut || infiltratorsOverpower) {
      const winBanner = allInfiltratorsOut
        ? '🏆【平民阵营胜利】所有潜伏者均已被找出！'
        : '🕵️【卧底阵营胜利】卧底成功潜伏到了最后！';
      const revealRows = [...table.seatedPlayers.values()]
        .sort((a, b) => a.seatNo - b.seatNo)
        .map((p) => {
          const rLabel = p.role === 'undercover' ? '卧底' : (p.role === 'blank' ? '白板' : '平民');
          return `#${p.seatNo} ${p.name} [${rLabel}${p.alive ? '·存活' : '·出局'}]`;
        });
      destroyTable(table.sessionKey);
      return [
        ...voteSummaryLines,
        `📢 [#${eliminatedPlayer.seatNo} ${eliminatedPlayer.name}] 得票最高出局！`,
        winBanner,
        `🔑 词底揭晓：平民词【${table.pair.civilianWord}】｜卧底词【${table.pair.undercoverWord}】`,
        `🎭 全员身份：${revealRows.join(' · ')}`,
        '（牌桌已自动结算关闭，群聊恢复常态）',
      ].join('\n');
    }

    table.round += 1;
    table.phase = 'describe';
    const aliveOrdered = aliveList.sort((a, b) => a.seatNo - b.seatNo);
    const startOffset = table.round % aliveOrdered.length;
    table.turnOrder = [
      ...aliveOrdered.slice(startOffset),
      ...aliveOrdered.slice(0, startOffset),
    ].map((p) => p.userId);
    table.turnCursor = 0;
    table.roundDescriptions = [];
    table.votes.clear();
    table.hadTieThisRound = false;
    table.tieCandidates = null;
    persistActiveTables();
    const firstSpeaker = table.seatedPlayers.get(table.turnOrder[0]);
    const roleTag = eliminatedPlayer.role === 'undercover' ? '潜伏者之一' : '场上玩家';
    return [
      ...voteSummaryLines,
      `📢 [#${eliminatedPlayer.seatNo} ${eliminatedPlayer.name}]（${roleTag}）得票最高出局！场上还剩 ${aliveOrdered.length} 人，胜负未分！`,
      `🔄 进入第 ${table.round} 轮描述，请 [#${firstSpeaker.seatNo} ${firstSpeaker.name}] 先发言：`,
    ].join('\n');
  }

  function tallyUndercoverVotes(table) {
    const alivePlayers = [...table.seatedPlayers.values()].filter((p) => p.alive).sort((a, b) => a.seatNo - b.seatNo);
    const tally = new Map();
    const voteLog = [];
    for (const voter of alivePlayers) {
      const targetSeat = table.votes.get(voter.userId);
      if (!targetSeat || targetSeat === 0) {
        voteLog.push(`#${voter.seatNo}→弃票`);
        continue;
      }
      voteLog.push(`#${voter.seatNo}→#${targetSeat}`);
      tally.set(targetSeat, (tally.get(targetSeat) || 0) + 1);
    }

    const summaryHeader = `🗳️【第 ${table.round} 轮开票】${voteLog.join(' · ')}`;
    if (tally.size === 0) {
      table.round += 1;
      table.phase = 'describe';
      table.turnOrder = alivePlayers.map((p) => p.userId);
      table.turnCursor = 0;
      table.roundDescriptions = [];
      table.votes.clear();
      table.hadTieThisRound = false;
      table.tieCandidates = null;
      persistActiveTables();
      const first = alivePlayers[0];
      return [
        summaryHeader,
        `⚖️ 本轮全员弃票无人出局，直接进入第 ${table.round} 轮描述！请 [#${first.seatNo} ${first.name}] 发言：`,
      ].join('\n');
    }

    let maxVotes = 0;
    for (const c of tally.values()) {
      if (c > maxVotes) maxVotes = c;
    }
    const topSeats = [...tally.entries()]
      .filter(([, c]) => c === maxVotes)
      .map(([seatNo]) => seatNo)
      .sort((a, b) => a - b);

    if (topSeats.length > 1) {
      const tiedNames = topSeats
        .map((sn) => [...table.seatedPlayers.values()].find((p) => p.seatNo === sn))
        .filter(Boolean)
        .map((p) => `#${p.seatNo} ${p.name}`)
        .join('、');
      if (!table.hadTieThisRound) {
        table.hadTieThisRound = true;
        table.tieCandidates = topSeats;
        table.votes.clear();
        persistActiveTables();
        return [
          summaryHeader,
          `⚖️ 出现最高票平票（${tiedNames} 各 ${maxVotes} 票）！开启一轮 PK 复投：请存活玩家在 [${topSeats.map((s) => `#${s}`).join(' / ')}] 中重新发送「投 座号」（再次平票则无人出局进入下一轮）。`,
        ].join('\n');
      }
      table.round += 1;
      table.phase = 'describe';
      table.turnOrder = alivePlayers.map((p) => p.userId);
      table.turnCursor = 0;
      table.roundDescriptions = [];
      table.votes.clear();
      table.hadTieThisRound = false;
      table.tieCandidates = null;
      persistActiveTables();
      const first = alivePlayers[0];
      return [
        summaryHeader,
        `⚖️ PK 复投依然平票（${tiedNames}），本轮平安夜无人出局！直接进入第 ${table.round} 轮描述，请 [#${first.seatNo} ${first.name}] 发言：`,
      ].join('\n');
    }

    const outSeat = topSeats[0];
    const outPlayer = [...table.seatedPlayers.values()].find((p) => p.seatNo === outSeat);
    return resolveUndercoverEliminationAndCheckWin(table, outPlayer, [summaryHeader]);
  }

  function handlePrivateDmMessage({ raw, uid, cfg }) {
    const ucTable = findActiveUndercoverTableForUser(uid, cfg);
    if (!ucTable) return { handled: false };
    const player = ucTable.seatedPlayers.get(uid);
    if (!player) return { handled: false };

    if (/^[.。]?(?:查词|我的词|看词|底词)$/i.test(raw)) {
      if (ucTable.phase === 'lobby') {
        return {
          handled: true,
          publicReply: `🪑 你已在群（${ucTable.sessionKey}）入座 #${player.seatNo}，当前还在等待房主发送 .发牌 开局。`,
        };
      }
      const wordText = player.role === 'blank'
        ? '【白板】（本局无底词，请听大家描述顺势伪装）'
        : `【${player.word}】`;
      return {
        handled: true,
        publicReply: `🃏 你在（${ucTable.sessionKey}）的座号是 #${player.seatNo}，本局底词为：${wordText}`,
      };
    }

    const dmVoteMatch = /^[.。]?(?:投票?|vote)\s*#?(\d+|弃票)$/i.exec(raw) || (/^弃票$/.test(raw) ? [raw, '弃票'] : null);
    if (dmVoteMatch && ucTable.phase === 'vote') {
      if (!player.alive) {
        return { handled: true, publicReply: '⚠️ 你在本局已出局，无法参与投票哦。' };
      }
      const arg = dmVoteMatch[1];
      const targetSeat = arg === '弃票' || arg === '0' ? 0 : Number(arg);
      if (targetSeat !== 0) {
        const targetPlayer = [...ucTable.seatedPlayers.values()].find((p) => p.seatNo === targetSeat);
        if (!targetPlayer || !targetPlayer.alive) {
          return { handled: true, publicReply: `⚠️ 座号 #${targetSeat} 不存在或已出局，请投给存活座号。` };
        }
        if (targetPlayer.userId === uid) {
          return { handled: true, publicReply: '⚠️ 不能投给自己哦，请选择其他存活座号或发「弃票」。' };
        }
        if (Array.isArray(ucTable.tieCandidates) && !ucTable.tieCandidates.includes(targetSeat)) {
          return {
            handled: true,
            publicReply: `⚠️ 当前为平票 PK 轮，只能在 ${ucTable.tieCandidates.map((s) => `#${s}`).join(' / ')} 中选择投票。`,
          };
        }
      }
      ucTable.votes.set(uid, targetSeat);
      touchTableTimer(ucTable, cfg);
      const aliveCount = [...ucTable.seatedPlayers.values()].filter((p) => p.alive).length;
      if (ucTable.votes.size >= aliveCount) {
        const groupBroadcast = tallyUndercoverVotes(ucTable);
        return {
          handled: true,
          targetSessionKey: ucTable.sessionKey,
          publicReply: groupBroadcast,
          privateReplies: [{
            userId: uid,
            seatNo: player.seatNo,
            name: player.name,
            text: `✅ 已记录你的暗投（${targetSeat === 0 ? '弃票' : `#${targetSeat}`}），全员投票完毕，结果已在群内揭晓！`,
          }],
        };
      }
      return {
        handled: true,
        publicReply: `✅ 已记录你的私聊暗投（${targetSeat === 0 ? '弃票' : `#${targetSeat}`}），当前投票进度 ${ucTable.votes.size}/${aliveCount}。`,
      };
    }

    return { handled: false };
  }

  /**
   * 统一处理入站消息（群聊开桌/入座分流/发言推进 + 私聊查词/暗投）。
   */
  function handleIncomingMessage({
    text = '',
    sessionKey = '',
    kind = 'group',
    userId = '',
    senderName = '',
    mentions = [],
    isOwner = false,
    config = DEFAULT_TABLETOP_CONFIG,
    aiHostAvailable = false,
    customIdleTimeoutMs = 0,
  }) {
    const raw = String(text || '').trim();
    if (!raw) return { handled: false };
    const cfg = normalizeTabletopConfig(config);
    if (!cfg.enabled) return { handled: false };

    const uid = String(userId || senderName || 'player').trim();
    const who = String(senderName || userId || '群友').trim().slice(0, 28);

    // 1. 私聊优先检查是否为在座「谁是卧底」玩家查词或暗投
    if (kind === 'private' && !tables.has(sessionKey)) {
      const dmRes = handlePrivateDmMessage({ raw, uid, cfg });
      if (dmRes.handled) return dmRes;
    }

    if (!isTabletopSessionAllowed(sessionKey, cfg)) {
      return { handled: false };
    }

    const table = tables.get(sessionKey) || null;

    // 2. 全局显式点号桌游指令（支持 `.` 或 `。` 前缀）
    if (raw[0] === '.' || raw[0] === '。') {
      const body = raw.slice(1).trim();

      if (/^(?:桌游|桌游帮助|tabletop)(?:\s|$)/i.test(body)) {
        return { handled: true, publicReply: buildHelpText() };
      }

      if (/^(?:牌桌|桌游状态)(?:\s|$)/i.test(body)) {
        if (!table) {
          return { handled: true, publicReply: '🪑 当前会话没有进行中的桌游牌桌（发送 .海龟汤、.谁是卧底 或 .数字炸弹 即可开桌）。' };
        }
        touchTableTimer(table, cfg);
        if (table.gameType === 'turtle_soup') {
          return { handled: true, publicReply: formatSoupCard(table, { header: '🐢【当前海龟汤牌桌】' }) };
        }
        const seats = [...table.seatedPlayers.values()]
          .sort((a, b) => a.seatNo - b.seatNo)
          .map((p) => `#${p.seatNo} ${p.name}${table.gameType === 'undercover' && table.phase !== 'lobby' ? (p.alive ? '(存活)' : '(出局)') : ''}`)
          .join('、');
        if (table.gameType === 'number_bomb') {
          return {
            handled: true,
            publicReply: `💣【当前数字炸弹牌桌】安全猜数区间：[${table.lowBound} ~ ${table.highBound}]（已猜 ${table.questionCount} 次）\n🪑 在座玩家（${table.seatedPlayers.size}人）：${seats}`,
          };
        }
        return {
          handled: true,
          publicReply: `🕵️【当前谁是卧底牌桌】阶段：${table.phase === 'lobby' ? '组局等待发牌' : `第 ${table.round} 轮 · ${table.phase === 'describe' ? '轮流描述' : '投票归票'}`}\n🪑 座位（${table.seatedPlayers.size}人）：${seats}`,
        };
      }

      const activeBusyLabel = () => {
        if (!table) return '';
        if (table.gameType === 'turtle_soup') return `海龟汤《${table.soup.title}》`;
        if (table.gameType === 'number_bomb') return `「数字炸弹 (${table.lowBound}~${table.highBound})」`;
        return '「谁是卧底」';
      };

      // 开局：海龟汤
      const soupStartM = /^(?:海龟汤|开汤)(?:\s+(.*))?$/i.exec(body);
      if (soupStartM) {
        if (table) {
          return {
            handled: true,
            publicReply: `⚠️ 当前已有进行中的${activeBusyLabel()}牌桌，请先完成本局或发送 .散桌 结束。`,
          };
        }
        const filterKw = String(soupStartM[1] || '').trim();
        const soup = pickSoup(sessionKey, filterKw);
        const newTable = {
          sessionKey,
          gameType: 'turtle_soup',
          phase: 'playing',
          hostId: uid,
          hostName: who,
          soup,
          seatedPlayers: new Map([[uid, { userId: uid, name: who, seatNo: 1, alive: true }]]),
          questionCount: 0,
          hintsUsed: 0,
          history: [],
          startedAt: Date.now(),
          lastActiveAt: Date.now(),
          customIdleTimeoutMs: Number(customIdleTimeoutMs) > 0 ? Number(customIdleTimeoutMs) : 0,
          idleTimer: null,
        };
        tables.set(sessionKey, newTable);
        touchTableTimer(newTable, cfg);
        return {
          handled: true,
          publicReply: formatSoupCard(newTable, { header: '🐢【海龟汤开桌】' }),
        };
      }

      // 开局：谁是卧底
      const ucStartM = /^(?:谁是卧底|开卧底)(?:\s+(.*))?$/i.exec(body);
      if (ucStartM) {
        if (table) {
          return {
            handled: true,
            publicReply: `⚠️ 当前已有进行中的${activeBusyLabel()}牌桌，请先完成本局或发送 .散桌 结束。`,
          };
        }
        if (kind === 'private') {
          return { handled: true, publicReply: '⚠️「谁是卧底」需至少 3 人参与，请在群聊中发送 .谁是卧底 开桌组局！' };
        }
        const rawArgs = String(ucStartM[1] || '').trim();
        const enableBlank = /白板/.test(rawArgs);
        const categoryFilter = rawArgs.replace(/白板/g, '').trim();
        const newTable = {
          sessionKey,
          gameType: 'undercover',
          phase: 'lobby',
          hostId: uid,
          hostName: who,
          enableBlank,
          categoryFilter,
          pair: null,
          seatedPlayers: new Map([[uid, { userId: uid, name: who, seatNo: 1, alive: true, role: '', word: '' }]]),
          round: 0,
          turnOrder: [],
          turnCursor: 0,
          roundDescriptions: [],
          votes: new Map(),
          hadTieThisRound: false,
          tieCandidates: null,
          startedAt: Date.now(),
          lastActiveAt: Date.now(),
          customIdleTimeoutMs: Number(customIdleTimeoutMs) > 0 ? Number(customIdleTimeoutMs) : 0,
          idleTimer: null,
        };
        tables.set(sessionKey, newTable);
        touchTableTimer(newTable, cfg);
        const blankNote = enableBlank ? '（已开启白板模式）' : '';
        return {
          handled: true,
          publicReply: [
            `🕵️【谁是卧底 · 开桌招人】${blankNote}`,
            `🪑 已入座（1/12）：#1 ${who}（房主）`,
            '👉 群友发送「.上桌」即可入座（满 3 人后发送「.发牌」私聊发词；未入座群友正常水群完全不受影响）。',
          ].join('\n'),
        };
      }

      // 开局：数字炸弹（开口中）
      const bombStartM = /^(?:数字炸弹|开口中|炸弹)(?:\s+(\d+))?$/i.exec(body);
      if (bombStartM) {
        if (table) {
          return {
            handled: true,
            publicReply: `⚠️ 当前已有进行中的${activeBusyLabel()}牌桌，请先完成本局或发送 .散桌 结束。`,
          };
        }
        const rawMax = bombStartM[1] ? Number(bombStartM[1]) : 100;
        const maxBound = Math.min(10_000, Math.max(10, Math.round(rawMax || 100)));
        const bombNumber = randomInt(2, maxBound); // 严格落在开区间 (1, maxBound) 内，首轮绝不边界误伤
        const newTable = {
          sessionKey,
          gameType: 'number_bomb',
          phase: 'playing',
          hostId: uid,
          hostName: who,
          lowBound: 1,
          highBound: maxBound,
          bombNumber,
          questionCount: 0,
          seatedPlayers: new Map([[uid, { userId: uid, name: who, seatNo: 1, alive: true }]]),
          startedAt: Date.now(),
          lastActiveAt: Date.now(),
          customIdleTimeoutMs: Number(customIdleTimeoutMs) > 0 ? Number(customIdleTimeoutMs) : 0,
          idleTimer: null,
        };
        tables.set(sessionKey, newTable);
        touchTableTimer(newTable, cfg);
        return {
          handled: true,
          publicReply: [
            `💣【数字炸弹 · 开桌】安全范围：[1 ~ ${maxBound}]`,
            `🪑 在座玩家：#1 ${who}（群友发「.上桌」随时加入，未入座群友发数字零误触）`,
            `👉 在座玩家直接发送区间内的数字即可缩圈，踩中隐藏炸弹者接受惩罚！`,
          ].join('\n'),
        };
      }

      // 入座 / 上桌
      if (/^(?:上桌|入座|加入|join)$/i.test(body)) {
        if (!table) {
          return { handled: true, publicReply: '🪑 当前还没有开启的桌游牌桌，发送 .海龟汤、.谁是卧底 或 .数字炸弹 即可开桌！' };
        }
        if (table.seatedPlayers.has(uid)) {
          const p = table.seatedPlayers.get(uid);
          touchTableTimer(table, cfg);
          return { handled: true, publicReply: `🪑 ${who} 你已经在座啦（座号 #${p.seatNo}）！` };
        }
        if (table.gameType === 'undercover' && table.phase !== 'lobby') {
          return { handled: true, publicReply: '⚠️ 本局「谁是卧底」已经发牌开局，请先旁观，等本局结算后再上桌哦～' };
        }
        const maxSeats = table.gameType === 'undercover' ? 12 : 16;
        if (table.seatedPlayers.size >= maxSeats) {
          return { handled: true, publicReply: `⚠️ 当前牌桌座位已满（上限 ${maxSeats} 人）。` };
        }
        const seatNo = nextSeatNumber(table);
        table.seatedPlayers.set(uid, { userId: uid, name: who, seatNo, alive: true, role: '', word: '' });
        touchTableTimer(table, cfg);
        const roster = [...table.seatedPlayers.values()].sort((a, b) => a.seatNo - b.seatNo).map((p) => `#${p.seatNo} ${p.name}`).join('、');
        if (table.gameType === 'turtle_soup') {
          return {
            handled: true,
            publicReply: `🪑 欢迎 [#${seatNo} ${who}] 入座海龟汤《${table.soup.title}》！直接发「问：...」或问句即可提问（当前在座：${roster}）。`,
          };
        }
        if (table.gameType === 'number_bomb') {
          return {
            handled: true,
            publicReply: `🪑 [#${seatNo} ${who}] 已上桌数字炸弹！当前区间 [${table.lowBound} ~ ${table.highBound}]，直接发数字即可猜数（在座：${roster}）。`,
          };
        }
        const readyNote = table.seatedPlayers.size >= 3 ? '人数已满 3 人，随时可发「.发牌」开局！' : `还差 ${3 - table.seatedPlayers.size} 人即可发牌开局。`;
        return {
          handled: true,
          publicReply: `🪑 [#${seatNo} ${who}] 已上桌！（当前 ${table.seatedPlayers.size} 人：${roster}）${readyNote}`,
        };
      }

      // 退桌 / 下桌
      if (/^(?:退桌|下桌|退出桌游|leave)$/i.test(body)) {
        if (!table) return { handled: false };
        const leaving = table.seatedPlayers.get(uid);
        if (!leaving) {
          return { handled: true, publicReply: `ℹ️ ${who} 你当前不在牌桌上，无需退桌。` };
        }
        table.seatedPlayers.delete(uid);
        if (table.seatedPlayers.size === 0) {
          destroyTable(sessionKey);
          return { handled: true, publicReply: `🪑 ${who} 已退桌，场上已无在座玩家，牌桌自动关闭。` };
        }
        if (table.hostId === uid) {
          const nextHost = [...table.seatedPlayers.values()].sort((a, b) => a.seatNo - b.seatNo)[0];
          table.hostId = nextHost.userId;
          table.hostName = nextHost.name;
        }
        touchTableTimer(table, cfg);
        if (table.gameType === 'undercover' && table.phase !== 'lobby') {
          table.votes.delete(uid);
          const aliveList = [...table.seatedPlayers.values()].filter((p) => p.alive);
          const aliveUndercovers = aliveList.filter((p) => p.role === 'undercover').length;
          const aliveBlanks = aliveList.filter((p) => p.role === 'blank').length;
          const aliveCivilians = aliveList.filter((p) => p.role === 'civilian').length;
          if ((aliveUndercovers === 0 && aliveBlanks === 0) || (aliveUndercovers + aliveBlanks) >= aliveCivilians) {
            const disband = disbandTable(sessionKey, { reason: 'player_left_end', actorName: `${who} 退桌触发结算` });
            return { handled: true, publicReply: disband.publicReply };
          }
          if (table.phase === 'describe') {
            const idx = table.turnOrder.indexOf(uid);
            if (idx >= 0) {
              table.turnOrder.splice(idx, 1);
              if (idx < table.turnCursor) table.turnCursor -= 1;
              if (table.turnCursor >= table.turnOrder.length) {
                table.phase = 'vote';
                table.votes.clear();
                persistActiveTables();
                return {
                  handled: true,
                  publicReply: `🪑 #${leaving.seatNo} ${who} 已退桌，本轮描述已全部完成，进入投票环节！请发送「投 座号」投票。`,
                };
              }
              persistActiveTables();
              const cur = table.seatedPlayers.get(table.turnOrder[table.turnCursor]);
              return {
                handled: true,
                publicReply: `🪑 #${leaving.seatNo} ${who} 已退桌，当前请 [#${cur.seatNo} ${cur.name}] 继续描述：`,
              };
            }
          }
        }
        return { handled: true, publicReply: `🪑 #${leaving.seatNo} ${who} 已退桌（剩余 ${table.seatedPlayers.size} 人在座）。` };
      }

      // 散桌
      if (/^(?:散桌|结束桌游|关闭牌桌)$/i.test(body)) {
        if (!table) {
          return { handled: true, publicReply: 'ℹ️ 当前没有进行中的桌游牌桌。' };
        }
        if (!isOwner && table.hostId !== uid && !table.seatedPlayers.has(uid)) {
          return { handled: true, publicReply: `⚠️ 仅房主（${table.hostName}）、在座玩家或群管理员可执行 .散桌。` };
        }
        const res = disbandTable(sessionKey, { reason: 'command', actorName: who });
        return { handled: true, publicReply: res.publicReply };
      }
    }

    // 3. 若当前无活跃牌桌 -> 100% 放行普通聊天与其他模块
    if (!table) return { handled: false };

    // ── 数字炸弹（开口中）进行中路由（100% 0-Token）────────────────────────
    if (table.gameType === 'number_bomb') {
      const isSeated = table.seatedPlayers.has(uid);
      if (!isSeated || isOocRemark(raw)) return { handled: false };
      const numM = /^[.。]?\s*(?:猜\s*[:：]?\s*)?(\d{1,6})$/.exec(raw);
      if (!numM) return { handled: false };

      const guess = Number(numM[1]);
      const player = table.seatedPlayers.get(uid);
      if (guess < table.lowBound || guess > table.highBound) {
        touchTableTimer(table, cfg);
        return {
          handled: true,
          publicReply: `⚠️ [#${player.seatNo} ${player.name}] 请输入当前有效区间 [${table.lowBound} ~ ${table.highBound}] 内的数字！`,
        };
      }

      table.questionCount += 1;
      if (guess === table.bombNumber) {
        const totalTries = table.questionCount;
        destroyTable(sessionKey);
        return {
          handled: true,
          publicReply: [
            `💥【数字炸弹引爆】轰！！[#${player.seatNo} ${player.name}] 在第 ${totalTries} 次报数精准踩中了隐藏炸弹【${guess}】！`,
            '（本局牌桌已自动结算关闭，入座分流已解除）',
          ].join('\n'),
        };
      }

      if (guess < table.bombNumber) {
        table.lowBound = Math.max(table.lowBound, guess + 1);
      } else {
        table.highBound = Math.min(table.highBound, guess - 1);
      }
      touchTableTimer(table, cfg);

      if (table.lowBound === table.highBound) {
        const doomed = table.lowBound;
        destroyTable(sessionKey);
        return {
          handled: true,
          publicReply: [
            `🎯 [#${player.seatNo} ${player.name}] 报出 ${guess} 极限擦边逃生！区间已被彻底锁死在唯一炸弹数字【${doomed}】！`,
            `🏆 安全缩圈完美收官（共 ${table.questionCount} 次报数，牌桌自动散桌）！`,
          ].join('\n'),
        };
      }

      return {
        handled: true,
        publicReply: `💣 [#${player.seatNo} ${player.name}] 报数 ${guess} 安全！新区间缩紧为 👉 [${table.lowBound} ~ ${table.highBound}]`,
      };
    }

    // ── 海龟汤进行中路由 ────────────────────────────────────────────────────
    if (table.gameType === 'turtle_soup') {
      const isSeated = table.seatedPlayers.has(uid);

      // 点号专属指令（.汤面 / .提示 / .换汤 / .公布汤底 / .问 / .猜）
      if (raw[0] === '.' || raw[0] === '。') {
        const body = raw.slice(1).trim();
        if (/^(?:汤面|线索)$/i.test(body)) {
          touchTableTimer(table, cfg);
          return { handled: true, publicReply: formatSoupCard(table, { header: '🐢【海龟汤汤面回顾】' }) };
        }
        if (/^(?:提示|hint)$/i.test(body)) {
          if (!isSeated && !isOwner) {
            return { handled: true, publicReply: '🪑 请先发送「.上桌」加入牌桌后再请求线索提示哦～' };
          }
          const hints = table.soup.hints || [];
          if (!hints.length) {
            touchTableTimer(table, cfg);
            return { handled: true, publicReply: '💡 本题未附带额外提示线索，试试从人物身份、身体特征或环境误会切入提问！' };
          }
          if (table.hintsUsed >= hints.length) {
            touchTableTimer(table, cfg);
            const allHints = hints.map((h, i) => `💡 提示${i + 1}：${h}`).join('\n');
            return { handled: true, publicReply: `💡 本题全部 ${hints.length} 条提示均已揭晓：\n${allHints}` };
          }
          table.hintsUsed += 1;
          touchTableTimer(table, cfg);
          const hintText = hints[table.hintsUsed - 1];
          return {
            handled: true,
            publicReply: `💡【海龟汤提示 ${table.hintsUsed}/${hints.length}】${hintText}`,
          };
        }
        const swapM = /^换汤(?:\s+(.*))?$/i.exec(body);
        if (swapM) {
          if (!isOwner && table.hostId !== uid) {
            return { handled: true, publicReply: `⚠️ 仅房主（${table.hostName}）或管理员可操作 .换汤。` };
          }
          table.soup = pickSoup(sessionKey, String(swapM[1] || '').trim());
          table.questionCount = 0;
          table.hintsUsed = 0;
          table.history = [];
          touchTableTimer(table, cfg);
          return { handled: true, publicReply: formatSoupCard(table, { header: '🐢【已更换新海龟汤】' }) };
        }
        if (/^(?:公布汤底|揭晓汤底|汤底|投降)$/i.test(body)) {
          if (!isSeated && !isOwner) {
            return { handled: true, publicReply: '⚠️ 仅在座玩家或管理员可以公布汤底结案哦。' };
          }
          const res = disbandTable(sessionKey, { reason: 'reveal', actorName: who });
          return { handled: true, publicReply: res.publicReply };
        }
        if (!isSeated && /^(?:问|提问|猜|破案)(?:\s|[:：])/.test(body)) {
          return {
            handled: true,
            publicReply: `🪑 ${who} 你还未入座本局海龟汤，先发送「.上桌」加入牌桌即可提问破案（未入座聊天不会触发汤主判定）。`,
          };
        }
      }

      // 核心支柱 1：未入座旁观群友正常水群 -> 100% 放行零打扰！
      if (!isSeated) return { handled: false };

      // 入座玩家以括号开头说场外话或发其他点号骰子指令 -> 100% 放行！
      if (isOocRemark(raw)) return { handled: false };
      if ((raw[0] === '.' || raw[0] === '。') && !/^[.。]\s*(?:问|提问|猜|破案|还原|汤底是)(?:\s|[:：])/i.test(raw)) {
        return { handled: false };
      }

      const player = table.seatedPlayers.get(uid);

      // 显式破案猜测：猜：... / .猜 ... / 破案：...
      const guessM = /^[.。]?\s*(?:猜|破案|还原|汤底是)\s*[:：]?\s*(.+)$/is.exec(raw);
      if (guessM) {
        const guessText = guessM[1].trim();
        if (!guessText) return { handled: true, publicReply: '⚠️ 请在「猜：」后面写下你推理出的事件真相！' };
        table.questionCount += 1;
        touchTableTimer(table, cfg);
        const sol = matchesSoupSolution(table.soup, guessText);
        if (sol.solved) {
          const soup = table.soup;
          const qCount = table.questionCount;
          const hUsed = table.hintsUsed;
          destroyTable(sessionKey);
          return {
            handled: true,
            publicReply: [
              `🎉【汤底揭晓】恭喜 [#${player.seatNo} ${player.name}] 一举推理出《${soup.title}》核心真相！（共 ${qCount} 问 · 提示 ${hUsed}/${soup.hints.length}）`,
              `📖 完整汤底：${soup.bottom}`,
              '（本局牌桌已圆满散桌，入座分流已解除）',
            ].join('\n'),
          };
        }
        if (aiHostAvailable) {
          const directive = [
            `【海龟汤汤主破案裁定】当前汤目：《${table.soup.title}》`,
            `汤面：${table.soup.surface}`,
            `隐藏汤底（未破案前严禁剧透）：${table.soup.bottom}`,
            `入座侦探 [#${player.seatNo} ${player.name}] 提交了破案还原：「${guessText}」（第 ${table.questionCount} 问）。`,
            '请比对汤底：若已还原出核心因果真相，必须在回复最开头加上「【汤底揭晓】」并用你的人设口吻祝贺并讲述完整真相（宿主检测到【汤底揭晓】会自动结案散桌）；若尚缺关键反转或方向有误，请简短指出“很接近了但还差关键原因”或“方向不对”，切勿直接剧透汤底！',
          ].join('\n');
          return { handled: true, aiHostDirective: directive };
        }
        return {
          handled: true,
          publicReply: `🔍【汤主破案判定】#${player.seatNo} ${player.name} 的推演还未拼齐全部关键真相${sol.totalGroups ? `（已命中 ${sol.hitGroups}/${sol.totalGroups} 处核心要素）` : ''}，可继续用「问：...」缩小范围或发送「.提示」！`,
        };
      }

      // 入座提问：问：... / .问 ... 或带明显疑问特征的直接推理句
      const explicitQM = /^[.。]?\s*(?:问|提问)\s*[:：]?\s*(.+)$/is.exec(raw);
      const questionText = explicitQM ? explicitQM[1].trim() : (looksLikeSoupQuestion(raw) ? raw : '');
      if (!questionText) {
        return { handled: false };
      }

      table.questionCount += 1;
      table.history.push({ seatNo: player.seatNo, name: player.name, q: questionText });
      if (table.history.length > 24) table.history.shift();
      touchTableTimer(table, cfg);

      if (aiHostAvailable) {
        const directive = [
          `【海龟汤汤主裁定】当前汤目：《${table.soup.title}》`,
          `汤面：${table.soup.surface}`,
          `隐藏汤底（严禁提前剧透）：${table.soup.bottom}`,
          `入座侦探 [#${player.seatNo} ${player.name}] 第 ${table.questionCount} 问：「${questionText}」`,
          '裁定规则：请严格依据汤底给出「是」「不是」「无关」或「是也不是」的明确判定，可带半句符合你角色人设的轻快微评但绝不能剧透未猜出的汤底；唯有当玩家这句话已经把核心真相完整猜穿时，在回复最开头加上「【汤底揭晓】」并揭晓真相。',
        ].join('\n');
        return { handled: true, aiHostDirective: directive };
      }

      const localJudge = judgeSoupLocally(table.soup, questionText);
      if (localJudge.solved) {
        const soup = table.soup;
        const qCount = table.questionCount;
        destroyTable(sessionKey);
        return {
          handled: true,
          publicReply: [
            `🎉【汤底揭晓】恭喜 [#${player.seatNo} ${player.name}] 在第 ${qCount} 问直接一锤定音猜穿《${soup.title}》真相！`,
            `📖 完整汤底：${soup.bottom}`,
            '（本局牌桌已圆满散桌，入座分流已解除）',
          ].join('\n'),
        };
      }
      return {
        handled: true,
        publicReply: `🐢【第 ${table.questionCount} 问】#${player.seatNo} ${player.name}：「${questionText}」\n👉 汤主裁定：${localJudge.verdict}`,
      };
    }

    // ── 谁是卧底进行中路由（100% 0-Token 确定性状态机）──────────────────────
    if (table.gameType === 'undercover') {
      const isSeated = table.seatedPlayers.has(uid);

      // 点号专属控制指令（.发牌 / .查词 / .跳过 / .结算投票 / .投）
      if (raw[0] === '.' || raw[0] === '。') {
        const body = raw.slice(1).trim();

        if (/^(?:发牌|开局|开始)$/i.test(body)) {
          if (table.phase !== 'lobby') {
            return { handled: true, publicReply: '⚠️ 本局已经发牌开局啦！' };
          }
          if (!isSeated && !isOwner) {
            return { handled: true, publicReply: '⚠️ 请先发送 .上桌 入座后再发牌开局。' };
          }
          const players = [...table.seatedPlayers.values()].sort((a, b) => a.seatNo - b.seatNo);
          if (players.length < 3) {
            return {
              handled: true,
              publicReply: `⚠️「谁是卧底」至少需要 3 名玩家入座（当前 ${players.length} 人），快喊群友发「.上桌」加入吧！`,
            };
          }
          const pair = pickUndercoverPair(sessionKey, table.categoryFilter);
          table.pair = pair;
          const total = players.length;
          const undercoverCount = total >= 6 ? 2 : 1;
          const blankCount = (table.enableBlank && total >= 4) ? 1 : 0;
          const indices = shuffleWithCrypto(players.map((_, idx) => idx));
          const ucSet = new Set(indices.slice(0, undercoverCount));
          const blankSet = new Set(indices.slice(undercoverCount, undercoverCount + blankCount));

          const privateReplies = [];
          players.forEach((p, idx) => {
            p.alive = true;
            if (ucSet.has(idx)) {
              p.role = 'undercover';
              p.word = pair.undercoverWord;
            } else if (blankSet.has(idx)) {
              p.role = 'blank';
              p.word = '';
            } else {
              p.role = 'civilian';
              p.word = pair.civilianWord;
            }
            const cardMsg = p.role === 'blank'
              ? `🕵️【谁是卧底 · 私密发牌】你的座号是 #${p.seatNo}，本局你抽到了【白板】（没有底词，请听大家描述顺势伪装）！`
              : `🕵️【谁是卧底 · 私密发牌】你的座号是 #${p.seatNo}（词库分类：${pair.category}），你的底词是：【${p.word}】（请勿直报底词；忘记可私聊回复 .查词）`;
            privateReplies.push({ userId: p.userId, seatNo: p.seatNo, name: p.name, isDealCard: true, text: cardMsg });
          });

          const startIdx = randomInt(0, players.length);
          const ordered = [...players.slice(startIdx), ...players.slice(0, startIdx)];
          table.phase = 'describe';
          table.round = 1;
          table.turnOrder = ordered.map((p) => p.userId);
          table.turnCursor = 0;
          table.roundDescriptions = [];
          table.votes.clear();
          table.hadTieThisRound = false;
          table.tieCandidates = null;
          touchTableTimer(table, cfg);

          const firstSpeaker = ordered[0];
          const compDesc = `${total - undercoverCount - blankCount} 平民 + ${undercoverCount} 卧底${blankCount ? ' + 1 白板' : ''}`;
          const seatLine = players.map((p) => `#${p.seatNo} ${p.name}`).join(' → ');
          return {
            handled: true,
            privateReplies,
            publicReply: [
              `🃏【谁是卧底 · 发牌完毕】配置：${compDesc}（分类：${pair.category}）`,
              `🪑 座位：${seatLine}`,
              '📩 底词已通过私聊秘密下发（若因非好友未收到私聊，可直接私戳机器人发送「.查词」0-Token 获取）！',
              `🎙️ 第 1 轮描述开始！请 [#${firstSpeaker.seatNo} ${firstSpeaker.name}] 先发言（直接说话或发「描述：...」，括号开头（...）为场外话不消耗回合）：`,
            ].join('\n'),
          };
        }

        if (/^(?:查词|我的词|看词|底词)$/i.test(body)) {
          if (!isSeated) return { handled: false };
          const p = table.seatedPlayers.get(uid);
          if (table.phase === 'lobby') {
            return { handled: true, publicReply: `🪑 #${p.seatNo} ${p.name} 当前还在等待房主发送 .发牌 开局哦。` };
          }
          const secretText = p.role === 'blank'
            ? `🕵️ 你在本局（#${p.seatNo}）抽到的是：【白板】`
            : `🕵️ 你在本局（#${p.seatNo}）的底词是：【${p.word}】`;
          return {
            handled: true,
            publicReply: `🤫 为防群内泄密，已将 [#${p.seatNo} ${p.name}] 的底词重新私聊发送！（也可直接在私聊窗口发 .查词）`,
            privateReplies: [{ userId: uid, seatNo: p.seatNo, name: p.name, isDealCard: true, text: secretText }],
          };
        }

        if (/^(?:跳过|skip)$/i.test(body) && table.phase === 'describe') {
          if (!isOwner && table.hostId !== uid) {
            return { handled: true, publicReply: `⚠️ 仅房主（${table.hostName}）或管理员可执行 .跳过。` };
          }
          const skippedUid = table.turnOrder[table.turnCursor];
          const skippedP = table.seatedPlayers.get(skippedUid);
          table.roundDescriptions.push({
            seatNo: skippedP?.seatNo || 0,
            name: skippedP?.name || '玩家',
            text: '（超时跳过）',
          });
          table.turnCursor += 1;
          if (table.turnCursor >= table.turnOrder.length) {
            table.phase = 'vote';
            table.votes.clear();
            touchTableTimer(table, cfg);
            const recap = table.roundDescriptions.map((d) => `  #${d.seatNo} ${d.name}：${d.text}`).join('\n');
            return {
              handled: true,
              publicReply: `⏭️ 已跳过 #${skippedP?.seatNo}，本轮全员描述完毕！\n📝 第 ${table.round} 轮发言汇总：\n${recap}\n🗳️ 进入投票环节！请存活玩家发送「投 座号」（如：投 2，或私聊机器人暗投）。`,
            };
          }
          touchTableTimer(table, cfg);
          const nextP = table.seatedPlayers.get(table.turnOrder[table.turnCursor]);
          return {
            handled: true,
            publicReply: `⏭️ 已跳过 [#${skippedP?.seatNo} ${skippedP?.name}]，接下来请 [#${nextP.seatNo} ${nextP.name}] 描述：`,
          };
        }

        if (/^(?:结算投票|开票)$/i.test(body) && table.phase === 'vote') {
          if (!isOwner && table.hostId !== uid) {
            return { handled: true, publicReply: `⚠️ 仅房主（${table.hostName}）或管理员可强制提前开票。` };
          }
          touchTableTimer(table, cfg);
          return { handled: true, publicReply: tallyUndercoverVotes(table) };
        }
      }

      // 未入座旁观群友正常聊天 -> 100% 原样放行！
      if (!isSeated) return { handled: false };

      // 场外括号发言或其他非桌游点号指令 -> 100% 放行！
      if (isOocRemark(raw)) return { handled: false };
      if ((raw[0] === '.' || raw[0] === '。') && !/^[.。]\s*(?:描述|发言|投票?|vote|弃票)(?:\s|[:：]|#|\d|$)/i.test(raw)) {
        return { handled: false };
      }

      const player = table.seatedPlayers.get(uid);

      // 描述阶段
      if (table.phase === 'describe') {
        const explicitDescM = /^[.。]?\s*(?:描述|发言)\s*[:：]?\s*(.+)$/is.exec(raw);
        if (!player.alive) {
          if (explicitDescM) {
            return { handled: true, publicReply: `🤫 #${player.seatNo} ${player.name} 你已出局，请保持观战勿剧透底词哦～` };
          }
          return { handled: false };
        }
        const currentSpeakerUid = table.turnOrder[table.turnCursor];
        if (uid !== currentSpeakerUid) {
          if (explicitDescM) {
            const curP = table.seatedPlayers.get(currentSpeakerUid);
            return {
              handled: true,
              publicReply: `⏳ 还没轮到你哦，当前请 [#${curP?.seatNo} ${curP?.name}] 先描述！`,
            };
          }
          return { handled: false };
        }

        const descText = (explicitDescM ? explicitDescM[1] : raw).trim().slice(0, 140);
        if (!descText) return { handled: false };
        const leakedWarn = (player.word && descText.includes(player.word)) ? '（⚠️ 警告：发言中直接包含了自身底词！）' : '';
        table.roundDescriptions.push({
          seatNo: player.seatNo,
          name: player.name,
          text: `${descText}${leakedWarn}`,
        });
        table.turnCursor += 1;

        if (table.turnCursor < table.turnOrder.length) {
          touchTableTimer(table, cfg);
          const nextP = table.seatedPlayers.get(table.turnOrder[table.turnCursor]);
          return {
            handled: true,
            publicReply: `📝 已记录 [#${player.seatNo} ${player.name}] 的描述${leakedWarn}！\n👉 下一位请 [#${nextP.seatNo} ${nextP.name}] 描述：`,
          };
        }

        table.phase = 'vote';
        table.votes.clear();
        touchTableTimer(table, cfg);
        const recap = table.roundDescriptions.map((d) => `  #${d.seatNo} ${d.name}：${d.text}`).join('\n');
        return {
          handled: true,
          publicReply: [
            `📝 第 ${table.round} 轮全员描述完毕！发言汇总：`,
            recap,
            '🗳️ 现在进入投票环节！请存活玩家发送「投 座号」（例如：投 2、.投 2、弃票，也支持私聊机器人发送「投 2」暗投）。',
          ].join('\n'),
        };
      }

      // 投票阶段
      if (table.phase === 'vote') {
        let targetSeat = null;
        if (/^[.。]?\s*弃票$/i.test(raw)) {
          targetSeat = 0;
        } else {
          const voteSeatM = /^[.。]?\s*(?:投票?|vote)\s*[:：]?\s*#?(\d+|弃票)\s*$/i.exec(raw);
          if (voteSeatM) {
            targetSeat = voteSeatM[1] === '弃票' ? 0 : Number(voteSeatM[1]);
          } else if (/^[.。]?\s*(?:投票?|vote)\b/i.test(raw) && Array.isArray(mentions) && mentions.length === 1) {
            const mentionedP = table.seatedPlayers.get(String(mentions[0].userId || '').trim());
            if (mentionedP) targetSeat = mentionedP.seatNo;
          }
        }

        if (targetSeat === null) {
          return { handled: false };
        }
        if (!player.alive) {
          return { handled: true, publicReply: `⚠️ #${player.seatNo} ${player.name} 你已出局，无法参与投票。` };
        }
        if (targetSeat !== 0) {
          const targetPlayer = [...table.seatedPlayers.values()].find((p) => p.seatNo === targetSeat);
          if (!targetPlayer || !targetPlayer.alive) {
            return { handled: true, publicReply: `⚠️ 座号 #${targetSeat} 不存在或已出局，请投给在场存活玩家。` };
          }
          if (targetPlayer.userId === uid) {
            return { handled: true, publicReply: '⚠️ 不能投给自己哦，请投其他座号或发送「弃票」。' };
          }
          if (Array.isArray(table.tieCandidates) && !table.tieCandidates.includes(targetSeat)) {
            return {
              handled: true,
              publicReply: `⚠️ 当前为平票 PK 轮，只能在 [${table.tieCandidates.map((s) => `#${s}`).join(' / ')}] 中投票！`,
            };
          }
        }

        table.votes.set(uid, targetSeat);
        touchTableTimer(table, cfg);
        const alivePlayers = [...table.seatedPlayers.values()].filter((p) => p.alive).sort((a, b) => a.seatNo - b.seatNo);
        if (table.votes.size >= alivePlayers.length) {
          return { handled: true, publicReply: tallyUndercoverVotes(table) };
        }
        const waiting = alivePlayers.filter((p) => !table.votes.has(p.userId)).map((p) => `#${p.seatNo}`).join('、');
        return {
          handled: true,
          publicReply: `🗳️ 已记录 [#${player.seatNo} ${player.name}] 投票（进度 ${table.votes.size}/${alivePlayers.length}，待投：${waiting}）。`,
        };
      }
    }

    return { handled: false };
  }

  return {
    listPacks,
    savePackFile,
    deletePackFile,
    getStatusSnapshot,
    getTable,
    disbandTable,
    settleSolvedSoup,
    setTimeoutNotifier,
    handleIncomingMessage,
    close,
  };
}
