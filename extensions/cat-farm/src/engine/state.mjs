/**
 * 农场存档状态工厂与坐标工具 (src/engine/state.mjs)
 */
import { GRID_COLS, GRID_ROWS, INITIAL_UNLOCKED, CROPS, POTS } from '../constants.mjs';
import { getActionTagMeta, isSystemSettingLog } from './logs.mjs';

export const STATE_SCHEMA_VERSION = 1;

export function sanitizeFarmName(raw, fallback = '哈基米的向阳小菜园') {
  const cleaned = String(raw ?? '')
    .replace(/[\x00-\x1f\x7f<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 24);
  return cleaned || fallback;
}

export function coordKey(x, y) {
  return `${x},${y}`;
}

export function formatTileCoord(x, y) {
  return `${y}行${x}列`;
}

export function parseCoordKey(key) {
  const m = /^(\d+),(\d+)$/.exec(String(key || '').trim());
  if (!m) return null;
  const x = Number(m[1]);
  const y = Number(m[2]);
  if (x < 1 || x > GRID_COLS || y < 1 || y > GRID_ROWS) return null;
  return { x, y, key: `${x},${y}` };
}

export function parseCoordInput(raw) {
  const rawStr = String(raw ?? '').trim();
  const cn = /^[(（]?\s*(\d+)\s*行\s*(\d+)\s*列\s*[)）]?$/.exec(rawStr);
  if (cn) {
    const y = Number(cn[1]);
    const x = Number(cn[2]);
    if (x < 1 || x > GRID_COLS || y < 1 || y > GRID_ROWS) return null;
    return { x, y, key: `${x},${y}` };
  }
  const s = rawStr.replace(/[，、\s-]+/g, ',').replace(/^\(|\)$/g, '');
  const m = /^(\d+),(\d+)$/.exec(s);
  if (!m) return null;
  const x = Number(m[1]);
  const y = Number(m[2]);
  if (x < 1 || x > GRID_COLS || y < 1 || y > GRID_ROWS) return null;
  return { x, y, key: `${x},${y}` };
}

export function getOrthogonalNeighbors(x, y) {
  const dirs = [
    [x - 1, y],
    [x + 1, y],
    [x, y - 1],
    [x, y + 1],
  ];
  return dirs
    .filter(([nx, ny]) => nx >= 1 && nx <= GRID_COLS && ny >= 1 && ny <= GRID_ROWS)
    .map(([nx, ny]) => ({ x: nx, y: ny, key: coordKey(nx, ny) }));
}

function makeEmptyTile(x, y, unlocked) {
  return {
    x,
    y,
    key: coordKey(x, y),
    unlocked: Boolean(unlocked),
    moisture: 55,
    potId: '',
    leaves: 0,
    irrigation: {
      enabled: false,
      targetMoisture: 60,
      intervalMinutes: 60,
      lastRunAt: 0,
    },
    plant: null,
  };
}

export function createInitialFarmState({ farmName = '哈基米的向阳小菜园', nowMs = Date.now() } = {}) {
  const unlockedSet = new Set(INITIAL_UNLOCKED);
  const tiles = {};
  for (let y = 1; y <= GRID_ROWS; y += 1) {
    for (let x = 1; x <= GRID_COLS; x += 1) {
      const k = coordKey(x, y);
      tiles[k] = makeEmptyTile(x, y, unlockedSet.has(k));
    }
  }

  return {
    schemaVersion: STATE_SCHEMA_VERSION,
    farmName: sanitizeFarmName(farmName),
    lastConfigFarmName: '',
    level: 1,
    coins: 50,
    fertilizer: 1,
    peakRating: 0,
    paused: false,
    pausedAt: 0,
    createdAt: nowMs,
    lastSimAt: nowMs,
    lastActionAt: nowMs,
    nextIdSeq: 1,
    logSeq: 0,
    tiles,
    seedPacks: {
      catgrass: 3,
      strawberry: 2,
    },
    potInventory: {},
    basket: {}, // key: `${cropId}::${star}` -> { cropId, star, count }
    facilities: {
      mulch: { built: false, enabled: false, x: 0, y: 0 },
      compost_bin: { built: false, enabled: false, x: 0, y: 0 },
      shade: { built: false, enabled: false, x: 0, y: 0 },
      grow_light: { built: false, enabled: false, x: 0, y: 0 },
    },
    collection: [], // { id, cropId, ageHours, naturalHours, growthHours, stage, qualityScore, health, collectedAt }
    cat: {
      name: '',
      catnipBuff: false,
      lastCatnipAt: 0,
      highQualityMoodDay: '',
      highQualityMoodCountToday: 0,
      idleAction: '在 2×2 菜畦边踩奶巡逻',
    },
    autoCare: {
      lastAiPatrolAt: 0,
      aiPatrolDay: '',
      aiPatrolCountToday: 0,
      lastDailyReportDay: '',
      modeOverride: '',
      patrolTimes: [],
      patrolCondition: 'on_need', // 'on_need' | 'always' | 'dry_only' | 'ready_only'
      patrolActions: { water: true, harvest: false, compost: false },
      patrolReportMode: 'photo_text', // 'photo_text' | 'persona_wake'
      lastPatrolSlotKey: '',
    },
    returnReport: null,
    logs: [], // 共同维护日志：{ id, seq, at, actor, source, action, actionTag, readByCat, readByOwner, summary }
  };
}

function normalizePlant(raw, nowMs) {
  if (!raw || typeof raw !== 'object') return null;
  const crop = CROPS[String(raw.cropId || '')];
  if (!crop) return null;
  const stage = Math.max(0, Math.min(3, Math.floor(Number(raw.stage) || 0)));
  const health = Math.max(10, Math.min(100, Number.isFinite(Number(raw.health)) ? Number(raw.health) : 100));
  const qualityScore = Math.max(20, Math.min(100, Number.isFinite(Number(raw.qualityScore)) ? Number(raw.qualityScore) : 40));
  return {
    id: String(raw.id || `p_${nowMs}`),
    cropId: crop.id,
    plantedAt: Number(raw.plantedAt) || nowMs,
    germinated: Boolean(raw.germinated),
    germinateProgress: Math.max(0, Number(raw.germinateProgress) || 0),
    stage,
    ageHours: Math.max(0, Number(raw.ageHours) || 0),
    naturalHours: Math.max(0, Number(raw.naturalHours) || 0),
    growthHours: Math.max(0, Number(raw.growthHours) || 0),
    health,
    qualityScore,
    wilted: Boolean(raw.wilted) || health <= 10,
    pollinatedCharges: Math.max(0, Math.min(3, Math.floor(Number(raw.pollinatedCharges) || 0))),
    harvestReadyRounds: Math.max(0, Math.min(3, Math.floor(Number(raw.harvestReadyRounds) || 0))),
    fruitTimerHours: Math.max(0, Number(raw.fruitTimerHours) || 0),
    leafTimerHours: Math.max(0, Number(raw.leafTimerHours) || 0),
  };
}

export function normalizeFarmState(raw, { farmNameFallback = '哈基米的向阳小菜园', nowMs = Date.now() } = {}) {
  const base = createInitialFarmState({ farmName: farmNameFallback, nowMs });
  if (!raw || typeof raw !== 'object') return base;

  const out = {
    ...base,
    schemaVersion: STATE_SCHEMA_VERSION,
    farmName: sanitizeFarmName(raw.farmName, base.farmName),
    lastConfigFarmName: String(raw.lastConfigFarmName || '').trim().slice(0, 24),
    level: Math.max(1, Math.min(4, Math.floor(Number(raw.level) || 1))),
    coins: Math.max(0, Math.min(1_000_000_000, Math.floor(Number(raw.coins) || 0))),
    fertilizer: Math.max(0, Math.floor(Number(raw.fertilizer) || 0)),
    peakRating: Math.max(0, Math.floor(Number(raw.peakRating) || 0)),
    paused: false,
    pausedAt: 0,
    createdAt: Number(raw.createdAt) || nowMs,
    lastSimAt: Number(raw.lastSimAt) || nowMs,
    lastActionAt: Number(raw.lastActionAt) || nowMs,
    nextIdSeq: Math.max(1, Math.floor(Number(raw.nextIdSeq) || 1)),
    logSeq: Math.max(0, Math.floor(Number(raw.logSeq) || 0)),
  };

  for (let y = 1; y <= GRID_ROWS; y += 1) {
    for (let x = 1; x <= GRID_COLS; x += 1) {
      const k = coordKey(x, y);
      const srcTile = raw.tiles?.[k];
      const defTile = base.tiles[k];
      if (!srcTile || typeof srcTile !== 'object') continue;
      const potId = POTS[String(srcTile.potId || '')] ? String(srcTile.potId) : '';
      const irr = srcTile.irrigation && typeof srcTile.irrigation === 'object' ? srcTile.irrigation : {};
      out.tiles[k] = {
        x,
        y,
        key: k,
        unlocked: defTile.unlocked ? true : Boolean(srcTile.unlocked),
        moisture: Math.max(0, Math.min(100, Number.isFinite(Number(srcTile.moisture)) ? Number(srcTile.moisture) : 55)),
        potId,
        leaves: Math.max(0, Math.min(15, Math.floor(Number(srcTile.leaves) || 0))),
        irrigation: {
          enabled: Boolean(irr.enabled),
          targetMoisture: Math.max(20, Math.min(85, Number(irr.targetMoisture) || 60)),
          intervalMinutes: Math.max(30, Math.min(720, Number(irr.intervalMinutes) || 60)),
          lastRunAt: Number(irr.lastRunAt) || 0,
        },
        plant: normalizePlant(srcTile.plant, nowMs),
      };
    }
  }

  out.seedPacks = {};
  if (raw.seedPacks && typeof raw.seedPacks === 'object') {
    for (const [cid, cnt] of Object.entries(raw.seedPacks)) {
      if (CROPS[cid] && Number(cnt) > 0) out.seedPacks[cid] = Math.min(10000, Math.floor(Number(cnt)));
    }
  }

  out.potInventory = {};
  if (raw.potInventory && typeof raw.potInventory === 'object') {
    for (const [pid, cnt] of Object.entries(raw.potInventory)) {
      if (POTS[pid] && Number(cnt) > 0) out.potInventory[pid] = Math.min(64, Math.floor(Number(cnt)));
    }
  }

  out.basket = {};
  if (raw.basket && typeof raw.basket === 'object') {
    for (const [bk, entry] of Object.entries(raw.basket)) {
      if (!entry || typeof entry !== 'object') continue;
      const cid = String(entry.cropId || '');
      const star = Math.max(1, Math.min(5, Math.floor(Number(entry.star) || 1)));
      const count = Math.max(0, Math.floor(Number(entry.count) || 0));
      if (CROPS[cid] && count > 0) {
        out.basket[`${cid}::${star}`] = { cropId: cid, star, count };
      }
    }
  }

  for (const fk of Object.keys(base.facilities)) {
    const srcF = raw.facilities?.[fk];
    if (srcF && typeof srcF === 'object') {
      out.facilities[fk] = {
        built: Boolean(srcF.built),
        enabled: Boolean(srcF.enabled),
        x: Math.max(0, Math.min(GRID_COLS, Math.floor(Number(srcF.x) || 0))),
        y: Math.max(0, Math.min(GRID_ROWS, Math.floor(Number(srcF.y) || 0))),
      };
    }
  }

  if (Array.isArray(raw.collection)) {
    out.collection = raw.collection.slice(0, 128).filter((c) => c && CROPS[c.cropId]).map((c) => ({
      id: String(c.id || `c_${nowMs}`),
      cropId: c.cropId,
      ageHours: Math.max(0, Number(c.ageHours) || 0),
      naturalHours: Math.max(0, Number(c.naturalHours) || 0),
      growthHours: Math.max(0, Number(c.growthHours) || 0),
      stage: Math.max(0, Math.min(3, Math.floor(Number(c.stage) || 0))),
      germinated: c.germinated !== undefined ? Boolean(c.germinated) : true,
      germinateProgress: Number.isFinite(Number(c.germinateProgress)) ? Math.max(0, Number(c.germinateProgress)) : (c.germinated === false ? 0 : 2),
      qualityScore: Math.max(20, Math.min(100, Number(c.qualityScore) || 40)),
      health: Math.max(10, Math.min(100, Number(c.health) || 100)),
      collectedAt: Number(c.collectedAt) || nowMs,
    }));
  }

  if (raw.cat && typeof raw.cat === 'object') {
    const rawCatName = sanitizeFarmName(raw.cat.name, '').slice(0, 12);
    out.cat = {
      name: rawCatName === '橘团子' ? '' : rawCatName,
      catnipBuff: Boolean(raw.cat.catnipBuff),
      lastCatnipAt: Number(raw.cat.lastCatnipAt) || 0,
      highQualityMoodDay: String(raw.cat.highQualityMoodDay || ''),
      highQualityMoodCountToday: Math.max(0, Math.floor(Number(raw.cat.highQualityMoodCountToday) || 0)),
      idleAction: String(raw.cat.idleAction || base.cat.idleAction).slice(0, 60),
    };
  }

  if (raw.autoCare && typeof raw.autoCare === 'object') {
    const rawOverride = String(raw.autoCare.modeOverride || '');
    const rawCond = String(raw.autoCare.patrolCondition || 'on_need');
    const rawRpt = String(raw.autoCare.patrolReportMode || 'photo_text');
    const rawActs = raw.autoCare.patrolActions && typeof raw.autoCare.patrolActions === 'object'
      ? raw.autoCare.patrolActions
      : {};
    const times = Array.isArray(raw.autoCare.patrolTimes)
      ? raw.autoCare.patrolTimes
          .map((t) => String(t || '').trim())
          .filter((t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t))
          .slice(0, 6)
      : [];
    out.autoCare = {
      lastAiPatrolAt: Number(raw.autoCare.lastAiPatrolAt) || 0,
      aiPatrolDay: String(raw.autoCare.aiPatrolDay || ''),
      aiPatrolCountToday: Math.max(0, Math.floor(Number(raw.autoCare.aiPatrolCountToday) || 0)),
      lastDailyReportDay: String(raw.autoCare.lastDailyReportDay || ''),
      modeOverride: rawOverride === 'ai-patrol' || rawOverride === 'off' ? rawOverride : '',
      patrolTimes: [...new Set(times)].sort(),
      patrolCondition: ['on_need', 'always', 'dry_only', 'ready_only'].includes(rawCond) ? rawCond : 'on_need',
      patrolActions: {
        water: rawActs.water !== false,
        harvest: Boolean(rawActs.harvest),
        compost: Boolean(rawActs.compost),
      },
      patrolReportMode: ['photo_text', 'persona_wake'].includes(rawRpt) ? rawRpt : 'photo_text',
      lastPatrolSlotKey: String(raw.autoCare.lastPatrolSlotKey || '').slice(0, 32),
    };
  }

  out.returnReport = raw.returnReport && typeof raw.returnReport === 'object' ? raw.returnReport : null;
  let maxSeqSeen = out.logSeq;
  out.logs = Array.isArray(raw.logs)
    ? raw.logs.slice(-100).filter((l) => l && typeof l.summary === 'string' && !isSystemSettingLog(l)).map((l, idx) => {
        const actor = ['owner', 'cat', 'farm'].includes(l.actor) ? l.actor : 'owner';
        const seq = Math.max(1, Math.floor(Number(l.seq) || (idx + 1)));
        if (seq > maxSeqSeen) maxSeqSeen = seq;
        const tagMeta = getActionTagMeta(l.action);
        return {
          id: String(l.id || `log_${nowMs}_${seq}`),
          seq,
          at: Number(l.at) || nowMs,
          actor,
          source: String(l.source || 'qq').slice(0, 24),
          action: tagMeta.key || String(l.action || 'update').slice(0, 32),
          actionTag: String(l.actionTag || tagMeta.label).slice(0, 24),
          readByCat: typeof l.readByCat === 'boolean' ? l.readByCat : actor === 'cat',
          readByOwner: typeof l.readByOwner === 'boolean' ? l.readByOwner : true,
          summary: String(l.summary).slice(0, 180),
        };
      })
    : [];
  out.logSeq = maxSeqSeen;
  return out;
}

export function getUnlockedTiles(state) {
  return Object.values(state.tiles).filter((t) => t.unlocked);
}

export function countUnlockedTiles(state) {
  let count = 0;
  for (const t of Object.values(state.tiles)) {
    if (t.unlocked) count += 1;
  }
  return count;
}

export function isAdjacentToUnlocked(state, x, y) {
  return getOrthogonalNeighbors(x, y).some((nb) => Boolean(state.tiles[nb.key]?.unlocked));
}
