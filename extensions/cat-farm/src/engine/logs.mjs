/**
 * 主人与猫猫共同农场日志模块 (src/engine/logs.mjs)
 *
 * 定位：主人与猫猫共同维护菜园，双方均可互相查看对方最近在农场做了什么，
 * 每条日志均带有「行为标签（如 💧浇水 / 🌱播种 / 🧪施肥）」与「双向已读标记（readByOwner / readByCat）」。
 * - actor: 'owner' | 'cat' | 'farm'
 * - source: 'qq' | 'console' | 'web' | 'ai-patrol' | 'sim'
 */

export const MAX_FARM_LOGS = 100;

const SOURCE_LABELS = {
  qq: '主人·QQ',
  console: '主人·控制台',
  web: '主人·网页',
  'ai-patrol': '猫猫·巡园',
  'ai-reply': '猫猫·操作',
  sim: '菜园·自然',
};

const ACTOR_LABELS = {
  owner: '主人',
  cat: '猫猫',
  farm: '菜园',
};

const ACTION_TAG_MAP = Object.freeze({
  water: { key: 'water', label: '💧 浇水', color: '#38bdf8' },
  '浇水': { key: 'water', label: '💧 浇水', color: '#38bdf8' },
  '水': { key: 'water', label: '💧 浇水', color: '#38bdf8' },
  plant: { key: 'plant', label: '🌱 播种', color: '#22c55e' },
  '种': { key: 'plant', label: '🌱 播种', color: '#22c55e' },
  '播': { key: 'plant', label: '🌱 播种', color: '#22c55e' },
  fertilize: { key: 'fertilize', label: '🧪 施肥', color: '#a855f7' },
  '施肥': { key: 'fertilize', label: '🧪 施肥', color: '#a855f7' },
  harvest: { key: 'harvest', label: '🧺 收获', color: '#f59e0b' },
  '收获': { key: 'harvest', label: '🧺 收获', color: '#f59e0b' },
  '收': { key: 'harvest', label: '🧺 收获', color: '#f59e0b' },
  unlock: { key: 'unlock', label: '⛏️ 开垦', color: '#eab308' },
  '开垦': { key: 'unlock', label: '⛏️ 开垦', color: '#eab308' },
  '开地': { key: 'unlock', label: '⛏️ 开垦', color: '#eab308' },
  sell: { key: 'sell', label: '💰 出售', color: '#f97316' },
  '卖': { key: 'sell', label: '💰 出售', color: '#f97316' },
  buy: { key: 'buy', label: '🛒 购买', color: '#06b6d4' },
  '买': { key: 'buy', label: '🛒 购买', color: '#06b6d4' },
  '购买': { key: 'buy', label: '🛒 购买', color: '#06b6d4' },
  buy_seed: { key: 'buy', label: '🛒 购买', color: '#06b6d4' },
  '买种': { key: 'buy', label: '🛒 购买', color: '#06b6d4' },
  buy_pot: { key: 'buy', label: '🛒 购买', color: '#06b6d4' },
  '买盆': { key: 'buy', label: '🛒 购买', color: '#06b6d4' },
  feed: { key: 'feed', label: '🌿 喂薄荷', color: '#10b981' },
  '喂薄荷': { key: 'feed', label: '🌿 喂薄荷', color: '#10b981' },
  patrol: { key: 'patrol', label: '🐾 巡园', color: '#fbbf24' },
  wake: { key: 'patrol', label: '🐾 巡园', color: '#fbbf24' },
  '巡园': { key: 'patrol', label: '🐾 巡园', color: '#fbbf24' },
  '定时巡园': { key: 'patrol', label: '🐾 巡园', color: '#fbbf24' },
  note: { key: 'note', label: '✏️ 留言', color: '#60a5fa' },
  '留言': { key: 'note', label: '✏️ 留言', color: '#60a5fa' },
  '记一笔': { key: 'note', label: '✏️ 留言', color: '#60a5fa' },
  drain: { key: 'drain', label: '🧽 排水', color: '#0ea5e9' },
  '排水': { key: 'drain', label: '🧽 排水', color: '#0ea5e9' },
  '排': { key: 'drain', label: '🧽 排水', color: '#0ea5e9' },
  irrigate: { key: 'irrigate', label: '💧 滴灌', color: '#38bdf8' },
  '灌溉': { key: 'irrigate', label: '💧 滴灌', color: '#38bdf8' },
  compost: { key: 'compost', label: '♻️ 堆肥', color: '#84cc16' },
  '堆肥': { key: 'compost', label: '♻️ 堆肥', color: '#84cc16' },
  facility: { key: 'facility', label: '🏗️ 设施', color: '#cbd5e1' },
  '设施': { key: 'facility', label: '🏗️ 设施', color: '#cbd5e1' },
  transplant: { key: 'transplant', label: '🔀 移栽', color: '#2dd4bf' },
  '移栽': { key: 'transplant', label: '🔀 移栽', color: '#2dd4bf' },
  place_pot: { key: 'pot', label: '🪴 花盆', color: '#d97706' },
  remove_pot: { key: 'pot', label: '🪴 花盆', color: '#d97706' },
  '放盆': { key: 'pot', label: '🪴 花盆', color: '#d97706' },
  '收盆': { key: 'pot', label: '🪴 花盆', color: '#d97706' },
  collection: { key: 'collection', label: '📖 标本', color: '#c084fc' },
  '标本': { key: 'collection', label: '📖 标本', color: '#c084fc' },
  rename: { key: 'rename', label: '✏️ 改名', color: '#f472b6' },
  '改名': { key: 'rename', label: '✏️ 改名', color: '#f472b6' },
  upgrade: { key: 'upgrade', label: '⬆️ 升级', color: '#facc15' },
  '升级': { key: 'upgrade', label: '⬆️ 升级', color: '#facc15' },
  '扩建': { key: 'upgrade', label: '⬆️ 升级', color: '#facc15' },
  remove: { key: 'remove', label: '🗑️ 铲除', color: '#f87171' },
  '铲除': { key: 'remove', label: '🗑️ 铲除', color: '#f87171' },
  mark_logs_read: { key: 'mark_logs_read', label: '✅ 已读', color: '#22c55e' },
  mark_read: { key: 'mark_logs_read', label: '✅ 已读', color: '#22c55e' },
  '已读': { key: 'mark_logs_read', label: '✅ 已读', color: '#22c55e' },
  sim: { key: 'sim', label: '🌿 生长', color: '#4ade80' },
  grow: { key: 'sim', label: '🌿 生长', color: '#4ade80' },
});

const DEFAULT_ACTION_TAG = Object.freeze({ key: 'update', label: '📝 动态', color: '#94a3b8' });

export function getActionTagMeta(action = 'update') {
  const raw = String(action || '').trim();
  if (!raw) return DEFAULT_ACTION_TAG;
  const hit = ACTION_TAG_MAP[raw] || ACTION_TAG_MAP[raw.toLowerCase()];
  return hit || DEFAULT_ACTION_TAG;
}

export function isSystemSettingLog(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const act = String(entry.action || '').trim().toLowerCase();
  if (['rename', 'autocare', 'patrol_config', 'mark_logs_read'].includes(act)) {
    return true;
  }
  const sum = String(entry.summary || '').trim();
  return /^(?:已切换自动打理模式|已(?:开启|关闭)宠物主动提醒|已保存定时巡园设置|已将农场招牌改名为)/.test(sum);
}

export function appendFarmLog(state, {
  actor = 'owner',
  source = 'qq',
  action = 'update',
  summary = '',
  nowMs = Date.now(),
} = {}) {
  if (!Array.isArray(state.logs)) state.logs = [];
  const cleanSummary = String(summary || '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180);
  if (!cleanSummary) return null;

  const normActor = ['owner', 'cat', 'farm'].includes(actor) ? actor : 'owner';
  const nextSeq = Math.max(0, Math.floor(Number(state.logSeq) || 0)) + 1;
  state.logSeq = nextSeq;
  const tagMeta = getActionTagMeta(action);

  const entry = {
    id: `log_${nowMs}_${nextSeq}`,
    seq: nextSeq,
    at: Number(nowMs) || Date.now(),
    actor: normActor,
    source: String(source || 'qq').slice(0, 24),
    action: tagMeta.key || String(action || 'update').slice(0, 32),
    actionTag: tagMeta.label,
    readByCat: normActor === 'cat',
    readByOwner: normActor === 'owner',
    summary: cleanSummary,
  };
  state.logs.push(entry);
  if (state.logs.length > MAX_FARM_LOGS) {
    state.logs = state.logs.slice(-MAX_FARM_LOGS);
  }
  return entry;
}

export function countUnreadLogs(state, reader = 'owner') {
  const list = Array.isArray(state?.logs) ? state.logs : [];
  let count = 0;
  for (const item of list) {
    if (!item) continue;
    if (reader === 'cat') {
      if (!item.readByCat) count += 1;
    } else if (!item.readByOwner) {
      count += 1;
    }
  }
  return count;
}

export function parseLogSeqList(raw) {
  const chunks = Array.isArray(raw) ? raw.map((x) => String(x ?? '')) : [String(raw ?? '')];
  const seen = new Set();
  const out = [];
  for (const chunk of chunks) {
    const matches = chunk.match(/\d+/g) || [];
    for (const m of matches) {
      const n = Number(m);
      if (Number.isInteger(n) && n > 0 && !seen.has(n)) {
        seen.add(n);
        out.push(n);
      }
    }
  }
  return out;
}

export function markLogsRead(state, reader = 'owner', throughSeqOrOpts = Infinity) {
  const list = Array.isArray(state?.logs) ? state.logs : [];
  const opts = throughSeqOrOpts && typeof throughSeqOrOpts === 'object' ? throughSeqOrOpts : null;
  const idSet = new Set(
    (Array.isArray(opts?.ids) ? opts.ids : [])
      .map((x) => String(x ?? '').trim())
      .filter(Boolean),
  );
  const seqSet = new Set(parseLogSeqList(opts?.seqs || []));
  const hasSelectiveFilter = idSet.size > 0 || seqSet.size > 0;
  const rawCap = opts ? opts.throughSeq : throughSeqOrOpts;
  const cap = rawCap !== undefined && rawCap !== null && Number.isFinite(Number(rawCap))
    ? Number(rawCap)
    : Infinity;

  let updated = 0;
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const seq = Number(item.seq) || 0;
    if (hasSelectiveFilter) {
      const itemId = String(item.id || '').trim();
      if (!idSet.has(itemId) && !seqSet.has(seq)) continue;
    } else if (seq > cap) {
      continue;
    }

    if (reader === 'cat') {
      if (!item.readByCat) {
        item.readByCat = true;
        updated += 1;
      }
    } else if (reader === 'both') {
      if (!item.readByOwner || !item.readByCat) {
        item.readByOwner = true;
        item.readByCat = true;
        updated += 1;
      }
    } else if (!item.readByOwner) {
      item.readByOwner = true;
      updated += 1;
    }
  }
  return updated;
}

export function queryFarmLogs(state, { actor = 'all', unreadOnlyFor = '', limit = 15 } = {}) {
  const list = Array.isArray(state?.logs) ? state.logs : [];
  const filtered = list.filter((item) => {
    if (!item) return false;
    if (actor && actor !== 'all' && item.actor !== actor) return false;
    if (unreadOnlyFor === 'cat' && item.readByCat) return false;
    if (unreadOnlyFor === 'owner' && item.readByOwner) return false;
    return true;
  });
  const max = Math.max(1, Math.min(50, Math.floor(Number(limit) || 15)));
  return filtered.slice(-max).reverse().map((item) => {
    const tagMeta = getActionTagMeta(item.action);
    return {
      ...item,
      actionTag: item.actionTag || tagMeta.label,
      actionColor: tagMeta.color,
      readByCat: Boolean(item.readByCat),
      readByOwner: Boolean(item.readByOwner),
    };
  });
}

function summarizeActorCounts(entries) {
  const counts = new Map();
  const noteQuotes = [];
  for (const e of entries) {
    const tagMeta = getActionTagMeta(e.action);
    if (tagMeta.key === 'note') {
      const m = /「([^」]+)」/.exec(String(e.summary || ''));
      const q = (m ? m[1] : String(e.summary || '')).trim().slice(0, 36);
      if (q) noteQuotes.push(q);
    } else {
      const shortLbl = tagMeta.label.replace(/^[^\u4e00-\u9fa5A-Za-z0-9]+/, '').trim() || tagMeta.label;
      counts.set(shortLbl, (counts.get(shortLbl) || 0) + 1);
    }
  }
  const parts = [];
  for (const [lbl, cnt] of counts.entries()) {
    parts.push(cnt > 1 ? `${lbl}×${cnt}` : lbl);
  }
  if (noteQuotes.length > 0) {
    parts.push(`留言「${noteQuotes.slice(-2).join('；')}」`);
  }
  return parts.join('、');
}

/**
 * 为基米生成简洁的自然汇总（按未读计数，杜绝漏读与机械逐条拼接）
 */
export function summarizeUnreadLogsForCat(state) {
  const list = Array.isArray(state?.logs) ? state.logs : [];
  const unread = list.filter((item) => item && !item.readByCat);
  if (unread.length === 0) {
    return { unreadCount: 0, summaryText: '', maxSeq: 0, unreadSeqs: [], unreadItems: [] };
  }
  let maxSeq = 0;
  const ownerEntries = [];
  const farmEntries = [];
  for (const e of unread) {
    if ((Number(e.seq) || 0) > maxSeq) maxSeq = Number(e.seq) || 0;
    if (e.actor === 'owner') ownerEntries.push(e);
    else if (e.actor === 'farm') farmEntries.push(e);
  }
  const segs = [];
  const ownerDigest = summarizeActorCounts(ownerEntries);
  if (ownerDigest) segs.push(`主人最近做了${ownerDigest}`);
  const farmDigest = summarizeActorCounts(farmEntries);
  if (farmDigest) segs.push(`菜园自然发生了${farmDigest}`);
  if (!segs.length) segs.push(`新增 ${unread.length} 条农场动态`);
  const unreadSeqs = unread.slice(-12).map((e) => Number(e.seq) || 0).filter((n) => n > 0);
  const unreadItems = unread.slice(-6).map((e) => {
    const tagMeta = getActionTagMeta(e.action);
    return {
      seq: Number(e.seq) || 0,
      actor: e.actor,
      action: e.action,
      actionTag: e.actionTag || tagMeta.label,
      summary: String(e.summary || '').trim(),
    };
  });
  return {
    unreadCount: unread.length,
    summaryText: segs.join('；'),
    maxSeq,
    unreadSeqs,
    unreadItems,
  };
}

function formatLogTime(ts) {
  try {
    const d = new Date(ts);
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    return `${mm}-${dd} ${hh}:${mi}`;
  } catch {
    return '--:--';
  }
}

export function getLogBadge(entry) {
  return SOURCE_LABELS[entry?.source] || ACTOR_LABELS[entry?.actor] || '记录';
}

export function formatFarmLogsText(state, { actor = 'all', limit = 12, unreadOnlyFor = '' } = {}) {
  const rows = queryFarmLogs(state, { actor, limit, unreadOnlyFor });
  const ownerUnread = countUnreadLogs(state, 'owner');
  const catUnread = countUnreadLogs(state, 'cat');
  const filterName = unreadOnlyFor === 'owner'
    ? '主人未读日志'
    : (unreadOnlyFor === 'cat'
      ? '猫未读日志'
      : (actor === 'owner' ? '主人记录' : (actor === 'cat' ? '猫猫记录' : (actor === 'farm' ? '菜园自然记录' : '共同日志'))));
  if (rows.length === 0) {
    return `📜 「${state.farmName}」${filterName}暂无记录（主人未读 ${ownerUnread} 条 · 猫未读 ${catUnread} 条）。\n主人在 QQ/控制台打理菜园，或猫猫巡园后，都会记在这里方便互相查看！`;
  }
  const lines = rows.map((r) => {
    const readNote = !r.readByOwner && !r.readByCat
      ? '双方未读'
      : (!r.readByOwner ? '主人未读' : (!r.readByCat ? '猫未读' : '双方已读'));
    return `• [#${r.seq} · ${formatLogTime(r.at)} · ${getLogBadge(r)} · ${r.actionTag} · ${readNote}] ${r.summary}`;
  });
  return [
    `📜 「${state.farmName}」${filterName}（最近 ${rows.length} 条 · 主人未读 ${ownerUnread} / 猫未读 ${catUnread}）：`,
    ...lines,
    '💡 用法：/农场 日志 [未读|猫未读|主人|猫猫|菜园] | /农场 日志 已读 <编号|全部> | /农场 留言 <内容>',
  ].join('\n');
}

export function formatFarmLogsForCat(state, { limit = 8 } = {}) {
  const recentOwner = queryFarmLogs(state, { actor: 'owner', limit: 4 });
  const recentCat = queryFarmLogs(state, { actor: 'cat', limit: 3 });
  const recentAll = queryFarmLogs(state, { actor: 'all', limit });
  const unreadDigest = summarizeUnreadLogsForCat(state);

  return {
    farmName: state.farmName,
    catName: state.cat?.name || '',
    unreadCount: unreadDigest.unreadCount,
    unreadSummary: unreadDigest.summaryText,
    unreadSeqs: unreadDigest.unreadSeqs,
    unreadItems: unreadDigest.unreadItems,
    ownerRecentActions: recentOwner.map((r) => `[#${r.seq} ${formatLogTime(r.at)} ${r.actionTag}] ${r.summary}`),
    catRecentActions: recentCat.map((r) => `[#${r.seq} ${formatLogTime(r.at)} ${r.actionTag}] ${r.summary}`),
    timelineText: recentAll.map((r) => `[#${r.seq} ${formatLogTime(r.at)} ${getLogBadge(r)} ${r.actionTag}] ${r.summary}`).join('\n') || '暂无农场日志',
  };
}
