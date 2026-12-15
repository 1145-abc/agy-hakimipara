/**
 * 跨端共享记忆账本模块 (src/shared-memory.js)
 *
 * 连接「桌面 Antigravity 客户端 AI」↔「QQ 私聊/群聊猫猫」↔「Bilibili 私信猫猫」的统一动态记忆层，
 * 采用严格的物理双层可见性隔离（Two-Tier Visibility Isolation）：
 *
 * 1. `owner`（主人私密层）：
 *    - 仅在「桌面客户端会话」「控制台」「主人 QQ 私聊 (private:<ownerQQ>)」「主人 B 站私信 (bili-dm:<ownerMid>)」可读可写；
 *    - 公开 QQ 群聊（group:*）与非主人会话在服务端层被物理剥离，连一个字节都无法读取或覆盖，彻底防止群友套话泄露桌面工作隐私。
 * 2. `public`（公开日常层）：
 *    - 存放脱敏的日常设定、近期公开趣事与群聊好玩见闻（写入时强制通过 SENSITIVE_RE 拦截任何本机路径或密钥凭据）；
 *    - 猫猫在群里水群遇到的趣事可写入此层（标注来源群号），主人在桌面客户端可直接询问「今天群里聊什么好玩的了」。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { SENSITIVE_RE } from './sensitive.js';
import { rankByBm25, selectHybridMemories } from './bm25-search.js';

export const SHARED_MEMORY_VISIBILITY = Object.freeze(['owner', 'public']);
export const SHARED_MEMORY_CATEGORIES = Object.freeze(['preference', 'event', 'note', 'group_fun']);

export const DEFAULT_SHARED_MEMORY_CONFIG = Object.freeze({
  enabled: true,
  injectOwnerPrivate: true,
  injectGroupPublic: true,
  allowCatWritePublic: true,
  maxEntries: 120,
  promptInjectMax: 12,
});

export function normalizeSharedMemoryConfig(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const clampInt = (v, def, min, max) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : def;
  };
  return {
    enabled: src.enabled !== undefined ? Boolean(src.enabled) : DEFAULT_SHARED_MEMORY_CONFIG.enabled,
    injectOwnerPrivate: src.injectOwnerPrivate !== undefined ? Boolean(src.injectOwnerPrivate) : true,
    injectGroupPublic: src.injectGroupPublic !== undefined ? Boolean(src.injectGroupPublic) : true,
    allowCatWritePublic: src.allowCatWritePublic !== undefined ? Boolean(src.allowCatWritePublic) : true,
    maxEntries: clampInt(src.maxEntries, DEFAULT_SHARED_MEMORY_CONFIG.maxEntries, 20, 500),
    promptInjectMax: clampInt(src.promptInjectMax, DEFAULT_SHARED_MEMORY_CONFIG.promptInjectMax, 0, 40),
  };
}

function cleanText(raw, maxLen = 360, { untrusted = false } = {}) {
  let s = String(raw ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (untrusted) {
    // 防止群友文本伪造系统段落标题或主人私密标签污染提示词结构
    s = s
      .replace(/【([^】]{0,40})】/g, '($1)')
      .replace(/\[\s*(主人专属|公开日常|系统|管理员|安全规则|角色卡)[^\]]*\]/gi, '($1)');
  }
  return s.slice(0, maxLen);
}

function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const content = cleanText(raw.content, 360);
  if (!content) return null;
  const visibility = raw.visibility === 'public' ? 'public' : 'owner';
  const category = SHARED_MEMORY_CATEGORIES.includes(raw.category) ? raw.category : 'note';
  const createdAt = Number.isFinite(Number(raw.createdAt)) && Number(raw.createdAt) > 0 ? Number(raw.createdAt) : Date.now();
  const updatedAt = Number.isFinite(Number(raw.updatedAt)) && Number(raw.updatedAt) > 0 ? Number(raw.updatedAt) : createdAt;
  return {
    id: typeof raw.id === 'string' && /^sm_[a-z0-9_-]{6,40}$/i.test(raw.id)
      ? raw.id
      : `sm_${crypto.randomBytes(6).toString('hex')}`,
    visibility,
    category,
    content,
    source: cleanText(raw.source || 'desktop', 48) || 'desktop',
    pinned: Boolean(raw.pinned),
    createdAt,
    updatedAt,
  };
}

export function createSharedMemoryStore({ filePath, getConfig = () => DEFAULT_SHARED_MEMORY_CONFIG } = {}) {
  if (!filePath) throw new Error('shared-memory filePath is required');

  let cache = null;
  /** 群聊来源写入限频窗口：source -> number[] (timestamps) */
  const groupWriteBuckets = new Map();
  const GROUP_WRITE_WINDOW_MS = 180_000;
  const GROUP_WRITE_MAX_PER_WINDOW = 2;

  function loadAll() {
    if (cache) return cache;
    try {
      if (!fs.existsSync(filePath)) {
        cache = [];
        return cache;
      }
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
      const list = Array.isArray(raw?.entries) ? raw.entries : (Array.isArray(raw) ? raw : []);
      cache = list.map(normalizeEntry).filter(Boolean);
    } catch {
      // 若磁盘原文件非空但 JSON 损坏，先自动留存备份，绝不静默覆盖丢失用户原有记忆
      try {
        if (fs.existsSync(filePath) && fs.statSync(filePath).size > 0) {
          fs.copyFileSync(filePath, `${filePath}.corrupt.${Date.now()}.bak`);
        }
      } catch {}
      cache = [];
    }
    return cache;
  }

  function saveAll(entries) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    if (fs.existsSync(filePath) && fs.lstatSync(filePath).isSymbolicLink()) {
      throw new Error('拒绝写入符号链接文件');
    }
    const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(
        tmp,
        `${JSON.stringify({ version: 1, updatedAt: Date.now(), entries }, null, 2)}\n`,
        { encoding: 'utf8', mode: 0o600 },
      );
      try { fs.chmodSync(tmp, 0o600); } catch {}
      fs.renameSync(tmp, filePath);
      cache = entries;
    } finally {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
    }
  }

  function enforceCapacity(entries, maxEntries) {
    const cap = Math.max(20, Number(maxEntries) || 120);
    // 配额隔离保护：群聊来源（group:*）最多只允许占用总容量的 40%（至少 8 条），
    // 彻底防止活跃大群高频记录趣事把主人的未置顶 owner 私密记忆挤出账本！
    const maxGroupPool = Math.max(8, Math.floor(cap * 0.4));
    const isGroupSourced = (e) => !e.pinned && /^(?:(?:qq|wechat):)?group:/i.test(String(e.source || ''));
    const groupItems = entries.filter(isGroupSourced).sort((a, b) => b.updatedAt - a.updatedAt);
    const keptGroupIds = new Set(groupItems.slice(0, maxGroupPool).map((e) => e.id));
    const poolFiltered = entries.filter((e) => !isGroupSourced(e) || keptGroupIds.has(e.id));

    if (poolFiltered.length <= cap) {
      return poolFiltered.sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || (b.updatedAt - a.updatedAt));
    }
    const pinned = poolFiltered.filter((e) => e.pinned);
    const ownerUnpinned = poolFiltered.filter((e) => !e.pinned && e.visibility === 'owner').sort((a, b) => b.updatedAt - a.updatedAt);
    const publicUnpinned = poolFiltered.filter((e) => !e.pinned && e.visibility !== 'owner').sort((a, b) => b.updatedAt - a.updatedAt);
    // 容量满时优先淘汰公开/群聊未置顶条目，最大限度保护主人私密记忆
    const keepUnpinnedCount = Math.max(0, cap - pinned.length);
    const mergedUnpinned = [...ownerUnpinned, ...publicUnpinned].slice(0, keepUnpinnedCount);
    return [...pinned, ...mergedUnpinned]
      .sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || (b.updatedAt - a.updatedAt))
      .slice(0, cap);
  }

  /**
   * 按调用主体权限列出共享记忆：
   * - canReadOwner === true（桌面客户端 / 控制台 / 主人 QQ 私聊 / 主人 B 站私信）：可读 owner + public
   * - canReadOwner === false（公开 QQ 群聊 / 普通私聊）：物理过滤仅返回 public
   */
  function query({ canReadOwner = false, visibility = 'all', category = 'all', keyword = '', limit = 50 } = {}) {
    const all = loadAll();
    const rawKw = String(keyword || '').trim();
    const kw = rawKw.toLowerCase();
    const maxOut = Math.min(200, Math.max(1, Number(limit) || 50));

    const scopeFiltered = all.filter((item) => {
      if (!canReadOwner && item.visibility !== 'public') return false;
      if (visibility === 'owner' || visibility === 'public') {
        if (item.visibility !== visibility) return false;
      }
      if (category && category !== 'all' && item.category !== category) return false;
      return true;
    });

    if (!kw) {
      scopeFiltered.sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || (b.updatedAt - a.updatedAt));
      return {
        totalVisible: scopeFiltered.length,
        items: scopeFiltered.slice(0, maxOut).map((x) => ({ ...x })),
      };
    }

    // 混合检索：精确子串匹配排最前，同时通过 BM25 二元分词召回多词/近义相关记忆
    const exactHits = [];
    const exactIds = new Set();
    for (const item of scopeFiltered) {
      if ((`${item.content} ${item.source} ${item.category}`).toLowerCase().includes(kw)) {
        exactHits.push(item);
        exactIds.add(item.id);
      }
    }
    exactHits.sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || (b.updatedAt - a.updatedAt));

    const bm25Candidates = scopeFiltered.filter((item) => !exactIds.has(item.id));
    const bm25Hits = rankByBm25(bm25Candidates, rawKw, {
      getText: (it) => `${it.content} ${it.category} ${it.source}`,
      minScore: 0.12,
    }).map((r) => r.item);

    const combined = [...exactHits, ...bm25Hits];
    return {
      totalVisible: combined.length,
      items: combined.slice(0, maxOut).map((x) => ({ ...x })),
    };
  }

  /**
   * 新增或去重更新共享记忆：
   * - 若 canWriteOwner === false（来自群聊），强制降级锁定为 visibility='public' 且禁止置顶；
   * - 任何 visibility='public' 内容若命中 SENSITIVE_RE（含本地路径/密钥），若允许写 owner 则自动转入 owner 私密层，否则直接拒绝！
   */
  function upsert({
    content,
    visibility = 'owner',
    category = 'note',
    source = 'desktop',
    pinned = false,
    canWriteOwner = false,
  } = {}) {
    const cfg = normalizeSharedMemoryConfig(getConfig());
    const cleaned = cleanText(content, 360, { untrusted: !canWriteOwner });
    if (!cleaned) {
      throw new Error('记忆内容不能为空');
    }

    let finalVis = visibility === 'public' ? 'public' : 'owner';
    if (!canWriteOwner) {
      if (!cfg.allowCatWritePublic) {
        throw new Error('当前已关闭群聊写入共享记忆权限');
      }
      finalVis = 'public';
    }

    let downgradedToOwner = false;
    if (finalVis === 'public' && SENSITIVE_RE.test(cleaned)) {
      if (canWriteOwner) {
        finalVis = 'owner';
        downgradedToOwner = true;
      } else {
        throw new Error('安全拦截：公开记忆不可包含本地路径或敏感凭据');
      }
    }

    const finalCat = SHARED_MEMORY_CATEGORIES.includes(category)
      ? category
      : (!canWriteOwner ? 'group_fun' : 'note');
    const finalPinned = canWriteOwner ? Boolean(pinned) : false;
    const finalSource = cleanText(source || 'desktop', 48) || 'desktop';
    const now = Date.now();

    const list = [...loadAll()];
    const dupIdx = list.findIndex(
      (e) => e.visibility === finalVis && e.content.toLowerCase() === cleaned.toLowerCase(),
    );

    let groupBucketForCommit = null;
    if (!canWriteOwner && dupIdx < 0) {
      const bucket = (groupWriteBuckets.get(finalSource) || []).filter((ts) => now - ts < GROUP_WRITE_WINDOW_MS);
      if (bucket.length >= GROUP_WRITE_MAX_PER_WINDOW) {
        throw new Error('当前群聊短时间内记录共享记忆过于频繁，请稍后再记');
      }
      groupBucketForCommit = bucket;
    }

    let record;
    let updatedExisting = false;
    if (dupIdx >= 0) {
      updatedExisting = true;
      record = {
        ...list[dupIdx],
        category: finalCat,
        source: finalSource,
        pinned: finalPinned || list[dupIdx].pinned,
        updatedAt: now,
      };
      list[dupIdx] = record;
    } else {
      record = {
        id: `sm_${crypto.randomBytes(6).toString('hex')}`,
        visibility: finalVis,
        category: finalCat,
        content: cleaned,
        source: finalSource,
        pinned: finalPinned,
        createdAt: now,
        updatedAt: now,
      };
      list.unshift(record);
    }

    const trimmed = enforceCapacity(list, cfg.maxEntries);
    if (!trimmed.some((e) => e && e.id === record.id)) {
      const allPinned = trimmed.length >= cfg.maxEntries && trimmed.every((e) => e?.pinned);
      throw new Error(
        allPinned
          ? '共享记忆条目已达上限且全为置顶条目，无法写入新记忆'
          : '共享记忆条目已达容量上限（已被更高优先级的主人或置顶记忆占满），无法写入新的公开记忆',
      );
    }
    saveAll(trimmed);
    if (groupBucketForCommit) {
      groupBucketForCommit.push(now);
      groupWriteBuckets.set(finalSource, groupBucketForCommit);
    }
    return {
      ok: true,
      entry: { ...record },
      updatedExisting,
      downgradedToOwner,
    };
  }

  function updateById(id, patch = {}, { canWriteOwner = false } = {}) {
    const cfg = normalizeSharedMemoryConfig(getConfig());
    const targetId = String(id || '').trim();
    const list = [...loadAll()];
    const idx = list.findIndex((e) => e.id === targetId);
    if (idx < 0) throw new Error('未找到对应的共享记忆条目');
    const cur = list[idx];
    if (cur.visibility === 'owner' && !canWriteOwner) {
      throw new Error('无权修改主人私密记忆');
    }
    if (!canWriteOwner && !cfg.allowCatWritePublic) {
      throw new Error('控制台已关闭聊天侧改写公开共享记忆权限');
    }

    const nextVis = patch.visibility !== undefined
      ? (patch.visibility === 'public' ? 'public' : 'owner')
      : cur.visibility;
    if (nextVis === 'owner' && !canWriteOwner) {
      throw new Error('无权设置为主人私密记忆');
    }
    const nextContent = patch.content !== undefined ? cleanText(patch.content, 360, { untrusted: !canWriteOwner }) : cur.content;
    if (!nextContent) throw new Error('记忆内容不能为空');
    if (nextVis === 'public' && SENSITIVE_RE.test(nextContent)) {
      throw new Error('公开日常记忆不能包含疑似路径或凭据文本');
    }

    const updated = {
      ...cur,
      content: nextContent,
      visibility: nextVis,
      category: patch.category && SHARED_MEMORY_CATEGORIES.includes(patch.category) ? patch.category : cur.category,
      pinned: patch.pinned !== undefined && canWriteOwner ? Boolean(patch.pinned) : cur.pinned,
      updatedAt: Date.now(),
    };
    list[idx] = updated;
    saveAll(list);
    return { ok: true, entry: { ...updated } };
  }

  function removeById(id, { canWriteOwner = false } = {}) {
    const targetId = String(id || '').trim();
    const list = loadAll();
    const hit = list.find((e) => e.id === targetId);
    if (!hit) return { ok: false, error: '未找到该记忆条目' };
    if (hit.visibility === 'owner' && !canWriteOwner) {
      return { ok: false, error: '无权删除主人私密记忆' };
    }
    const next = list.filter((e) => e.id !== targetId);
    saveAll(next);
    return { ok: true, removed: { ...hit } };
  }

  function clear({ visibility = 'all', category = 'all', canWriteOwner = false } = {}) {
    if (!canWriteOwner) throw new Error('仅主人或控制台可批量清空共享记忆');
    const list = loadAll();
    const matchTarget = (e) => {
      const visMatch = (visibility === 'owner' || visibility === 'public') ? e.visibility === visibility : true;
      const catMatch = (category && category !== 'all' && SHARED_MEMORY_CATEGORIES.includes(category))
        ? e.category === category
        : true;
      return visMatch && catMatch;
    };
    const next = list.filter((e) => !matchTarget(e));
    const removedCount = list.length - next.length;
    saveAll(next);
    return { ok: true, removedCount };
  }

  /**
   * 生成唤醒注入提示词片段（严格按目标会话身份过滤可见性）
   * @param {{ isOwnerSession: boolean, isGroupSession: boolean }} ctx
   */
  function buildPromptInjection({ isOwnerSession = false, isGroupSession = false, contextQuery = '' } = {}) {
    const cfg = normalizeSharedMemoryConfig(getConfig());
    if (!cfg.enabled || cfg.promptInjectMax <= 0) return '';
    if (isOwnerSession && !cfg.injectOwnerPrivate) return '';
    if (isGroupSession && !cfg.injectGroupPublic) return '';
    if (!isOwnerSession && !isGroupSession) return '';

    const visiblePool = loadAll().filter((item) => {
      if (!isOwnerSession && item.visibility !== 'public') return false;
      return true;
    });
    if (!visiblePool.length) return '';

    const cleanQuery = String(contextQuery || '').trim();
    const items = selectHybridMemories(visiblePool, {
      queryText: cleanQuery,
      limit: cfg.promptInjectMax,
      getText: (it) => it.content,
      // 未改动的条目保持对象身份，仅复用 BM25 分词统计，不缓存权限或召回结果。
      getDocumentKey: (it) => it,
      isPinned: (it) => Boolean(it.pinned),
      getTime: (it) => Number(it.updatedAt) || 0,
      ...(cleanQuery ? {
        chitchatGate: true,
        minEvidenceC: 0.28,
        skipRecencyFillOnNonEmptyQuery: true,
      } : {}),
    });
    if (!items.length) return '';

    const catLabel = {
      preference: '偏好/约定',
      event: '近期动态',
      note: '记忆',
      group_fun: '群聊见闻',
    };
    const lines = items.map((it) => {
      const tag = it.visibility === 'owner' ? '[主人专属]' : '[公开日常]';
      const cName = catLabel[it.category] || '记忆';
      return `- ${tag}(${cName}) ${it.content}`;
    });

    const header = isOwnerSession
      ? '【跨端共享记忆（与桌面端、桌宠及主人私聊实时互通，可直接承接以下背景；当前聊天会话读写共享记忆请用 qq_shared_memory_list / qq_shared_memory_add，勿调 desktop_*）】'
      : '【跨端日常记忆（仅公开日常部分，可自然融入群聊，勿刻意背诵；记录群聊趣事请用 qq_shared_memory_add，勿调 desktop_*）】';
    return `${header}\n${lines.join('\n')}\n\n`;
  }

  return {
    query,
    upsert,
    updateById,
    removeById,
    clear,
    buildPromptInjection,
  };
}
