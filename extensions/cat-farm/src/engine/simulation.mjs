/**
 * 农场确定性惰性模拟引擎 (src/engine/simulation.mjs)
 *
 * 特点：
 * - 零大模型调用，纯确定性步进推进（默认 0.5 小时步长）
 * - 昼夜节律严格跟随电脑本机实时时间（06:00–18:30 白天正弦光照，其余夜晚）
 * - 固定温和护肝模式：缺水或过湿健康最低降至 10 进入打蔫休眠，不直接枯死
 * - 核心成长依赖作物品质沉淀（黄金水光带 + 缓时盆 + 伴生 + 授粉 + 猫猫心情）
 */
import { CROPS, FACILITIES, GRID_COLS, GRID_ROWS, POTS } from '../constants.mjs';
import { appendFarmLog } from './logs.mjs';
import { calculateFarmRating } from './scoring.mjs';
import { coordKey, getOrthogonalNeighbors } from './state.mjs';

const STEP_HOURS = 0.5;
const STEP_MS = STEP_HOURS * 3600_000;

export function computeDaylight(nowMs = Date.now(), _daylightMode = 'realtime') {
  const d = new Date(nowMs);
  const hourOfDay = d.getHours() + d.getMinutes() / 60 + d.getSeconds() / 3600;

  const isDay = hourOfDay >= 6.0 && hourOfDay <= 18.5;
  if (!isDay) {
    return { isDay: false, light: 0, hourOfDay, label: '夜晚' };
  }
  const ratio = (hourOfDay - 6.0) / 12.5;
  const raw = Math.sin(ratio * Math.PI);
  const light = Number(Math.max(0.2, Math.min(1.0, 0.2 + raw * 0.8)).toFixed(2));
  let label = '白天';
  if (hourOfDay < 8.5) label = '清晨';
  else if (hourOfDay >= 16.0) label = '傍晚';
  return { isDay: true, light, hourOfDay, label };
}

function isFacilityAffectingTile(facility, tile) {
  if (!facility?.built || !facility?.enabled || !facility.x || !facility.y) return false;
  const dx = Math.abs(facility.x - tile.x);
  const dy = Math.abs(facility.y - tile.y);
  return dx + dy <= 1;
}

export function getEffectiveTileLight(state, tile, baseDaylight) {
  if (!baseDaylight.isDay || baseDaylight.light <= 0) return 0;
  let light = baseDaylight.light;
  if (isFacilityAffectingTile(state.facilities?.shade, tile)) {
    light *= 0.6;
  }
  if (isFacilityAffectingTile(state.facilities?.grow_light, tile)) {
    light = Math.max(light, 0.75);
  }
  const pot = tile.potId ? POTS[tile.potId] : null;
  if (pot && pot.lightMult !== 1) {
    light *= pot.lightMult;
  }
  return Number(Math.max(0, Math.min(1, light)).toFixed(2));
}

function isInGoldenZone(val, [min, max]) {
  const span = max - min;
  const margin = span * 0.2;
  return val >= (min + margin) && val <= (max - margin);
}

function isInSuitableRange(val, [min, max]) {
  return val >= min && val <= max;
}

function hasBloomingPollinator(state) {
  for (const t of Object.values(state.tiles)) {
    if (!t.unlocked || !t.plant || !t.plant.germinated) continue;
    const crop = CROPS[t.plant.cropId];
    if (crop?.pollinator && t.plant.stage >= 3 && !t.plant.wilted) {
      return true;
    }
  }
  return false;
}

function hasMossNeighborOrSelf(state, tile) {
  const check = (t) => t?.unlocked && t.plant?.germinated && t.plant.cropId === 'moss' && t.plant.health >= 60;
  if (check(tile)) return true;
  return getOrthogonalNeighbors(tile.x, tile.y).some((nb) => check(state.tiles[nb.key]));
}

function hasBasilCompanionBonus(state, tile) {
  if (!tile.plant?.germinated) return false;
  const targetFruits = new Set(['strawberry', 'tomato', 'melon']);
  if (tile.plant.cropId === 'basil') {
    return getOrthogonalNeighbors(tile.x, tile.y).some((nb) => {
      const p = state.tiles[nb.key]?.plant;
      return p?.germinated && !p.wilted && targetFruits.has(p.cropId);
    });
  }
  if (targetFruits.has(tile.plant.cropId)) {
    return getOrthogonalNeighbors(tile.x, tile.y).some((nb) => {
      const p = state.tiles[nb.key]?.plant;
      return p?.germinated && !p.wilted && p.cropId === 'basil';
    });
  }
  return false;
}

export function advancePlantStageFromHours(plant, crop) {
  if (!plant.germinated) return false;
  const [s1, s2, s3] = crop.stageHours;
  const prev = plant.stage;
  if (plant.growthHours >= s3) plant.stage = 3;
  else if (plant.growthHours >= s2) plant.stage = 2;
  else if (plant.growthHours >= s1) plant.stage = 1;
  else plant.stage = 0;
  return plant.stage > prev;
}

export function simulateFarmTo(state, nowMs = Date.now(), config = {}, { systemMood = null } = {}) {
  const maxDays = Math.max(1, Math.min(30, Number(config.maxOfflineDays) || 30));
  const daylightMode = config.daylightMode || 'realtime';
  const prevSimAt = Number(state.lastSimAt) || nowMs;

  const rawElapsed = Math.max(0, nowMs - prevSimAt);
  const cappedElapsed = Math.min(rawElapsed, maxDays * 86_400_000);
  const totalSteps = Math.floor(cappedElapsed / STEP_MS);

  if (totalSteps <= 0) {
    return { state, simulatedHours: 0, report: null };
  }

  const beforeHealthMin = getMinHealth(state);
  const beforeHarvestRounds = getTotalReadyRounds(state);
  let newlyGerminated = 0;
  let newlyStageUps = 0;
  let autoIrrigatedCount = 0;
  const autoCareTriggered = 0;

  for (let i = 1; i <= totalSteps; i += 1) {
    const stepMs = prevSimAt + i * STEP_MS;
    const dl = computeDaylight(stepMs, daylightMode);
    const mulchActive = Boolean(state.facilities?.mulch?.built && state.facilities?.mulch?.enabled);
    const pollinatorPresent = dl.isDay && hasBloomingPollinator(state);

    // 1. 定时灌溉器 + 蒸发 + 透雨盆排水
    for (const tile of Object.values(state.tiles)) {
      if (!tile.unlocked) continue;
      if (state.level >= 2 && tile.irrigation?.enabled) {
        const intervalMs = (Number(tile.irrigation.intervalMinutes) || 60) * 60_000;
        if (stepMs - (tile.irrigation.lastRunAt || 0) >= intervalMs) {
          if (tile.moisture < tile.irrigation.targetMoisture) {
            tile.moisture = tile.irrigation.targetMoisture;
            autoIrrigatedCount += 1;
          }
          tile.irrigation.lastRunAt = stepMs;
        }
      }

      let evap = (dl.isDay ? 1.8 : 0.6) * STEP_HOURS;
      if (mulchActive) evap *= 0.75;
      if (hasMossNeighborOrSelf(state, tile)) evap *= 0.85;
      const pot = tile.potId ? POTS[tile.potId] : null;
      if (pot) evap *= pot.evapMult;
      tile.moisture = Math.max(0, tile.moisture - evap);

      if (pot?.extraDrain > 0 && tile.moisture > 60) {
        tile.moisture = Math.max(60, tile.moisture - pot.extraDrain * STEP_HOURS);
      }
    }

    // 2. 相邻已开垦地块之间温和渗透
    const deltas = {};
    for (const tile of Object.values(state.tiles)) {
      if (!tile.unlocked) continue;
      for (const nb of getOrthogonalNeighbors(tile.x, tile.y)) {
        const nbTile = state.tiles[nb.key];
        if (!nbTile?.unlocked) continue;
        const diff = tile.moisture - nbTile.moisture;
        if (diff > 2) {
          const transfer = diff * 0.03 * STEP_HOURS;
          deltas[tile.key] = (deltas[tile.key] || 0) - transfer;
          deltas[nbTile.key] = (deltas[nbTile.key] || 0) + transfer;
        }
      }
    }
    for (const [k, d] of Object.entries(deltas)) {
      state.tiles[k].moisture = Number(Math.max(0, Math.min(100, state.tiles[k].moisture + d)).toFixed(2));
    }

    // 3. 植株生长、健康、品质沉淀、授粉、多轮果实与落叶
    const catBonus = Number(systemMood?.qualityMult) > 0 ? Number(systemMood.qualityMult) : 1.0;

    for (const tile of Object.values(state.tiles)) {
      if (!tile.unlocked || !tile.plant) continue;
      const p = tile.plant;
      const crop = CROPS[p.cropId];
      if (!crop) continue;
      const pot = tile.potId ? POTS[tile.potId] : null;
      const effLight = getEffectiveTileLight(state, tile, dl);

      p.ageHours += STEP_HOURS;

      const moistOk = isInSuitableRange(tile.moisture, crop.moisture);
      const lightOk = dl.isDay && isInSuitableRange(effLight, crop.light);

      // 温和模式健康结算：仅当水分过干或过湿时缓慢掉健康，最低锁定 10（打蔫休眠不枯死）
      if (!moistOk) {
        p.health = Math.max(10, Number((p.health - 2.0 * STEP_HOURS).toFixed(2)));
        p.wilted = p.health <= 10;
        p.qualityScore = Math.max(20, Number((p.qualityScore - 0.3 * STEP_HOURS).toFixed(2)));
      } else {
        p.wilted = false;
        const baseHeal = dl.isDay ? 0.5 : 0.25;
        const potHeal = (dl.isDay && lightOk && pot?.healPerHour) ? pot.healPerHour : 0;
        p.health = Math.min(100, Number((p.health + (baseHeal + potHeal) * STEP_HOURS).toFixed(2)));
      }

      if (pot?.freezeGrowth) {
        continue; // 留景盆定格萌发、生长与品质，只参与基础水分与健康维持
      }

      if (moistOk && lightOk && !p.wilted) {
        const basilBonus = hasBasilCompanionBonus(state, tile);
        const growthMult = (pot ? pot.growthMult : 1) * (basilBonus ? 1.1 : 1);
        const effHours = STEP_HOURS * growthMult;

        if (!p.germinated) {
          p.germinateProgress += effHours;
          if (p.germinateProgress >= crop.germinateHours) {
            p.germinated = true;
            const overflow = p.germinateProgress - crop.germinateHours;
            p.growthHours += overflow;
            p.naturalHours += overflow;
            newlyGerminated += 1;
          }
        } else {
          p.growthHours += effHours;
          p.naturalHours += effHours;
          if (advancePlantStageFromHours(p, crop)) {
            newlyStageUps += 1;
          }

          // 品质核心沉淀
          const goldenMoist = isInGoldenZone(tile.moisture, crop.moisture);
          const goldenLight = isInGoldenZone(effLight, crop.light);
          const baseQualRate = (goldenMoist && goldenLight) ? 1.2 : 0.4;
          const potQualMult = pot ? pot.qualityMult : 1;
          const basilQualMult = basilBonus ? 1.25 : 1;
          const qualGain = baseQualRate * potQualMult * basilQualMult * catBonus * STEP_HOURS;
          p.qualityScore = Math.min(100, Number((p.qualityScore + qualGain).toFixed(2)));

          // 落叶产生（每 6h 自然生长 1 份，上限 15）
          p.leafTimerHours += effHours;
          while (p.leafTimerHours >= 6) {
            p.leafTimerHours -= 6;
            tile.leaves = Math.min(15, (tile.leaves || 0) + 1);
          }

          // 授粉与多轮果蔬结果
          if (crop.pollinatable && p.stage >= 3 && pollinatorPresent && p.pollinatedCharges < 3) {
            // 白天有授粉花且己株盛开时逐步蓄满授粉机会
            if (i % 2 === 0) {
              p.pollinatedCharges = Math.min(3, p.pollinatedCharges + 1);
            }
          }

          if (crop.multiHarvest && p.stage >= 3 && p.health >= 40) {
            if (p.harvestReadyRounds === 0 && p.fruitTimerHours === 0 && p.naturalHours >= crop.stageHours[2] && p.naturalHours < crop.stageHours[2] + effHours + 0.01) {
              p.harvestReadyRounds = 1;
            } else {
              p.fruitTimerHours += effHours;
              const interval = crop.harvestEveryHours || 8;
              while (p.fruitTimerHours >= interval) {
                p.fruitTimerHours -= interval;
                if (p.harvestReadyRounds < (crop.maxStoredRounds || 3)) {
                  p.harvestReadyRounds += 1;
                }
              }
            }
          }
        }
      }
    }
  }

  state.lastSimAt = prevSimAt + totalSteps * STEP_MS;
  const ratingInfo = calculateFarmRating(state);
  if (ratingInfo.rating > state.peakRating) {
    state.peakRating = ratingInfo.rating;
  }

  const simulatedHours = Number((totalSteps * STEP_HOURS).toFixed(1));
  let report = null;
  if (simulatedHours >= 0.5) {
    const newReady = Math.max(0, getTotalReadyRounds(state) - beforeHarvestRounds);
    report = {
      at: nowMs,
      simulatedHours,
      newlyGerminated,
      newlyStageUps,
      autoIrrigatedCount,
      autoCareTriggered,
      newReadyRounds: newReady,
      minHealthNow: getMinHealth(state),
      minHealthBefore: beforeHealthMin,
    };
    state.returnReport = report;
    const simParts = [];
    if (newlyGerminated > 0) simParts.push(`新萌发 ${newlyGerminated} 株`);
    if (newlyStageUps > 0) simParts.push(`生长进阶 ${newlyStageUps} 次`);
    if (newReady > 0) simParts.push(`新熟果 ${newReady} 轮`);
    if (autoIrrigatedCount > 0) simParts.push(`自动滴灌 ${autoIrrigatedCount} 次`);
    if (simParts.length > 0) {
      appendFarmLog(state, {
        actor: 'farm',
        source: 'sim',
        action: 'grow',
        summary: `菜园经历 ${simulatedHours}h：${simParts.join('、')}`,
        nowMs,
      });
    }
  }
  updateCatIdleAction(state, computeDaylight(nowMs, daylightMode));
  return { state, simulatedHours, report };
}

function getMinHealth(state) {
  let min = 100;
  for (const t of Object.values(state.tiles)) {
    if (t.unlocked && t.plant) min = Math.min(min, t.plant.health);
  }
  return Math.round(min);
}

function getTotalReadyRounds(state) {
  let total = 0;
  for (const t of Object.values(state.tiles)) {
    if (t.unlocked && t.plant) total += t.plant.harvestReadyRounds || 0;
  }
  return total;
}

export function updateCatIdleAction(state, dl) {
  const ready = getTotalReadyRounds(state);
  const dry = Object.values(state.tiles).filter((t) => {
    if (!t.unlocked || !t.plant) return false;
    const c = CROPS[t.plant.cropId];
    return c && t.moisture < c.moisture[0];
  }).length;
  if (ready > 0) {
    state.cat.idleAction = '蹲在成熟作物旁晃尾巴等采收';
  } else if (dry > 0) {
    state.cat.idleAction = '叼着小水壶提醒主人浇水';
  } else if (!dl.isDay) {
    state.cat.idleAction = '窝在田埂边看月亮打呼噜';
  } else if (hasBloomingPollinator(state)) {
    state.cat.idleAction = '在花丛边追小蝴蝶打滚';
  } else {
    state.cat.idleAction = '踩着小猫步悠闲巡园中';
  }
}

export function inspectTileDiagnostics(state, tile, dl) {
  if (!tile.unlocked) {
    return { status: 'locked', label: '未开垦草地' };
  }
  const effLight = getEffectiveTileLight(state, tile, dl);
  if (!tile.plant) {
    return { status: 'empty', label: '空闲良田', moisture: Math.round(tile.moisture), light: effLight };
  }
  const p = tile.plant;
  const crop = CROPS[p.cropId];
  const issues = [];
  if (tile.moisture < crop.moisture[0]) issues.push('偏干');
  else if (tile.moisture > crop.moisture[1]) issues.push('过湿');
  if (dl.isDay && effLight < crop.light[0]) issues.push('偏暗');
  else if (dl.isDay && effLight > crop.light[1]) issues.push('偏晒');
  if (p.wilted) issues.push('打蔫休眠');
  if (p.harvestReadyRounds > 0) issues.push(`可采${p.harvestReadyRounds}轮`);

  const golden = isInGoldenZone(tile.moisture, crop.moisture) && (!dl.isDay || isInGoldenZone(effLight, crop.light));
  return {
    status: p.wilted ? 'wilted' : (issues.length ? 'attention' : 'healthy'),
    issues,
    golden,
    effLight,
    moisture: Math.round(tile.moisture),
  };
}

export function getFarmTodoSummary(state, daylightMode = 'realtime', nowMs = Date.now()) {
  const dl = computeDaylight(nowMs, daylightMode);
  const dryTiles = [];
  const wetTiles = [];
  const readyTiles = [];
  const wiltedTiles = [];
  let totalLeaves = 0;

  for (let y = 1; y <= GRID_ROWS; y += 1) {
    for (let x = 1; x <= GRID_COLS; x += 1) {
      const tile = state.tiles[coordKey(x, y)];
      if (!tile?.unlocked) continue;
      totalLeaves += tile.leaves || 0;
      if (!tile.plant) continue;
      const crop = CROPS[tile.plant.cropId];
      if (!crop) continue;
      if (tile.moisture < crop.moisture[0]) dryTiles.push(tile.key);
      if (tile.moisture > crop.moisture[1]) wetTiles.push(tile.key);
      if (tile.plant.wilted) wiltedTiles.push(tile.key);
      if (tile.plant.harvestReadyRounds > 0) readyTiles.push(`${crop.name}(${tile.key})×${tile.plant.harvestReadyRounds}`);
    }
  }

  return {
    daylight: dl,
    dryTiles,
    wetTiles,
    readyTiles,
    wiltedTiles,
    totalLeaves,
    hasPendingCare: dryTiles.length > 0 || wetTiles.length > 0 || readyTiles.length > 0 || wiltedTiles.length > 0,
  };
}
