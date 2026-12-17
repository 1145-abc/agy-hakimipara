/**
 * 农场业务操作层 (src/engine/actions.mjs)
 */
import {
  CROPS,
  FACILITIES,
  FARM_LEVELS,
  GRID_COLS,
  GRID_ROWS,
  MAX_TILES,
  POTS,
  TILE_UNLOCK_COSTS,
  resolveCrop,
  resolveFacility,
  resolvePot,
} from '../constants.mjs';
import {
  calculateBasketSummary,
  calculateFarmRating,
  calculateFruitUnitPrice,
  calculateLivePlantPrice,
  getQualityTier,
} from './scoring.mjs';
import {
  advancePlantStageFromHours,
  computeDaylight,
  getFarmTodoSummary,
  inspectTileDiagnostics,
} from './simulation.mjs';
import {
  coordKey,
  countUnlockedTiles,
  isAdjacentToUnlocked,
  parseCoordInput,
  sanitizeFarmName,
} from './state.mjs';
import { appendFarmLog } from './logs.mjs';

export function getNextTileUnlockCost(state) {
  const unlocked = countUnlockedTiles(state);
  const idx = unlocked - 4;
  if (idx < 0 || idx >= TILE_UNLOCK_COSTS.length) return null;
  return TILE_UNLOCK_COSTS[idx];
}

export function renameFarm(state, rawName) {
  const clean = String(rawName ?? '').replace(/[\x00-\x1f\x7f<>]/g, '').replace(/\s+/g, ' ').trim();
  if (!clean || clean.length > 24) {
    return { ok: false, changed: false, shouldPhoto: false, message: '农场名称需为 1–24 个有效字符喵！' };
  }
  state.farmName = sanitizeFarmName(clean);
  state.lastActionAt = Date.now();
  return { ok: true, changed: true, shouldPhoto: true, skipActionLog: true, message: `已将农场招牌改名为「${state.farmName}」` };
}

export function unlockTile(state, coordInput) {
  const coord = parseCoordInput(coordInput);
  if (!coord) {
    return { ok: false, changed: false, shouldPhoto: false, message: `请输入有效坐标（支持「行-列」如 1行3列 或 x:1~${GRID_COLS}, y:1~${GRID_ROWS}）` };
  }
  const tile = state.tiles[coord.key];
  if (!tile) return { ok: false, changed: false, shouldPhoto: false, message: `坐标越界，户外花园最大为 ${GRID_ROWS}×${GRID_COLS}。` };
  if (tile.unlocked) return { ok: false, changed: false, shouldPhoto: false, message: `地块 (${coord.key}) 已经开垦过了哦。` };
  if (!isAdjacentToUnlocked(state, coord.x, coord.y)) {
    return { ok: false, changed: false, shouldPhoto: false, message: `地块 (${coord.key}) 需与已开垦田地上下左右相邻才能开垦！` };
  }

  const levelSpec = FARM_LEVELS[state.level] || FARM_LEVELS[1];
  const curUnlocked = countUnlockedTiles(state);
  if (curUnlocked >= levelSpec.maxUnlockedTiles) {
    const nextLv = FARM_LEVELS[state.level + 1];
    return {
      ok: false,
      changed: false,
      shouldPhoto: false,
      message: nextLv
        ? `当前 Lv.${state.level}「${levelSpec.name}」最多开垦 ${levelSpec.maxUnlockedTiles} 格！请先将菜园评级提升至 ${nextLv.requiredRating} 并执行 /农场 升级。`
        : `全园 ${GRID_ROWS}×${GRID_COLS} 共 ${MAX_TILES} 格已全部开垦完毕！`,
    };
  }

  const cost = getNextTileUnlockCost(state);
  if (cost === null) return { ok: false, changed: false, shouldPhoto: false, message: '地块已全部解锁！' };
  if (state.coins < cost) {
    return { ok: false, changed: false, shouldPhoto: false, message: `开垦第 ${curUnlocked + 1} 格 (${coord.key}) 需要 ${cost} 猫币（当前仅有 ${state.coins} 猫币）。` };
  }

  state.coins -= cost;
  tile.unlocked = true;
  tile.moisture = 55;
  state.lastActionAt = Date.now();
  return {
    ok: true,
    changed: true,
    shouldPhoto: true,
    message: `花费 ${cost} 猫币开垦了 (${coord.key})！当前已开垦 ${curUnlocked + 1}/${levelSpec.maxUnlockedTiles} 格。`,
  };
}

export function upgradeFarm(state) {
  if (state.level >= 4) {
    return { ok: false, changed: false, shouldPhoto: false, message: '农场已达最高等级 Lv.4「星空秘境」！' };
  }
  const { rating } = calculateFarmRating(state);
  if (rating > state.peakRating) state.peakRating = rating;
  const nextLv = FARM_LEVELS[state.level + 1];
  const best = Math.max(rating, state.peakRating);
  if (best < nextLv.requiredRating) {
    return {
      ok: false,
      changed: false,
      shouldPhoto: false,
      message: `升级 Lv.${nextLv.level}「${nextLv.name}」需要菜园评级达到 ${nextLv.requiredRating}（当前 ${best}，还差 ${nextLv.requiredRating - best}）。精养高星级品质作物和多样搭配可快速提分！`,
    };
  }
  if (state.coins < nextLv.upgradeCost) {
    return {
      ok: false,
      changed: false,
      shouldPhoto: false,
      message: `菜园评级已达标！升级 Lv.${nextLv.level}「${nextLv.name}」还需 ${nextLv.upgradeCost} 猫币（当前 ${state.coins}）。`,
    };
  }

  state.coins -= nextLv.upgradeCost;
  state.level = nextLv.level;
  state.lastActionAt = Date.now();
  return {
    ok: true,
    changed: true,
    shouldPhoto: true,
    message: `恭喜晋升 Lv.${nextLv.level}「${nextLv.name}」！最大可开垦上限提升至 ${nextLv.maxUnlockedTiles} 格（请用 /农场 开垦 逐格扩地），已解锁：${nextLv.unlockSummary}`,
  };
}

export function plantCrop(state, cropInput, coordInput = '', nowMs = Date.now()) {
  const crop = resolveCrop(cropInput);
  if (!crop) {
    return { ok: false, changed: false, shouldPhoto: false, message: `未找到作物品种「${cropInput || ''}」，发 /农场 商店 可查看全部品种。` };
  }
  if (state.level < crop.unlockLevel) {
    return { ok: false, changed: false, shouldPhoto: false, message: `「${crop.name}」需农场达到 Lv.${crop.unlockLevel} 才能种植！` };
  }

  let targetTile = null;
  if (coordInput) {
    const coord = parseCoordInput(coordInput);
    if (!coord) return { ok: false, changed: false, shouldPhoto: false, message: '坐标格式错误，例如：/农场 种 草莓 1,2' };
    const tile = state.tiles[coord.key];
    if (!tile?.unlocked) return { ok: false, changed: false, shouldPhoto: false, message: `地块 (${coord.key}) 尚未开垦，请先 /农场 开垦 ${coord.key}` };
    if (tile.plant) return { ok: false, changed: false, shouldPhoto: false, message: `地块 (${coord.key}) 上已经种着 ${CROPS[tile.plant.cropId]?.name || '作物'} 啦！` };
    targetTile = tile;
  } else {
    for (let y = 1; y <= GRID_ROWS; y += 1) {
      for (let x = 1; x <= GRID_COLS; x += 1) {
        const t = state.tiles[coordKey(x, y)];
        if (t?.unlocked && !t.plant) {
          targetTile = t;
          break;
        }
      }
      if (targetTile) break;
    }
    if (!targetTile) {
      return { ok: false, changed: false, shouldPhoto: false, message: '已开垦的地块全种满啦！可先开垦新格或铲除/出售腾出空位。' };
    }
  }

  let usedPack = false;
  if ((state.seedPacks[crop.id] || 0) > 0) {
    state.seedPacks[crop.id] -= 1;
    if (state.seedPacks[crop.id] <= 0) delete state.seedPacks[crop.id];
    usedPack = true;
  } else {
    const directCost = crop.seedPrice;
    if (state.coins < directCost) {
      return { ok: false, changed: false, shouldPhoto: false, message: `没有「${crop.name}」种子包，现场购种需 ${directCost} 猫币（当前 ${state.coins}）。` };
    }
    state.coins -= directCost;
  }

  const plantId = `p_${state.nextIdSeq++}`;
  targetTile.plant = {
    id: plantId,
    cropId: crop.id,
    plantedAt: nowMs,
    germinated: false,
    germinateProgress: usedPack ? 1 : 0, // 种子包自带 1h 起步萌发进度
    stage: 0,
    ageHours: 0,
    naturalHours: 0,
    growthHours: 0,
    health: 100,
    qualityScore: 40,
    wilted: false,
    pollinatedCharges: 0,
    harvestReadyRounds: 0,
    fruitTimerHours: 0,
    leafTimerHours: 0,
  };
  state.lastActionAt = nowMs;

  return {
    ok: true,
    changed: true,
    shouldPhoto: true,
    message: `在 (${targetTile.key}) 种下了「${crop.name}」${usedPack ? '（消耗 1 份加速种子包，起步 +1h 萌发）' : `（花费 ${crop.seedPrice} 猫币）`}。`,
  };
}

export function waterTiles(state, target = '', { preview = false } = {}) {
  const clean = String(target || '').trim();
  const isAll = clean === '全部' || clean === 'all' || clean === '全';
  const coord = (!isAll && clean && clean !== '缺水') ? parseCoordInput(clean) : null;
  if (clean && !isAll && clean !== '缺水' && !coord) {
    return { ok: false, changed: false, shouldPhoto: false, message: '浇水参数无效，支持：/农场 水、/农场 水 1,2、/农场 水 全部' };
  }

  const targets = [];
  if (coord) {
    const tile = state.tiles[coord.key];
    if (!tile?.unlocked) return { ok: false, changed: false, shouldPhoto: false, message: `地块 (${coord.key}) 尚未开垦！` };
    targets.push(tile);
  } else {
    for (const tile of Object.values(state.tiles)) {
      if (!tile.unlocked) continue;
      if (isAll) targets.push(tile);
      else if (tile.plant) {
        const crop = CROPS[tile.plant.cropId];
        if (crop && tile.moisture < crop.moisture[0] + 6) targets.push(tile);
      }
    }
  }

  if (targets.length === 0) {
    return { ok: true, changed: false, shouldPhoto: false, message: '当前没有偏干需要浇水的地块，土壤湿度刚刚好~' };
  }

  const details = [];
  for (const tile of targets) {
    const crop = tile.plant ? CROPS[tile.plant.cropId] : null;
    const ideal = crop ? Math.round((crop.moisture[0] + crop.moisture[1]) / 2) : 60;
    const nextMoisture = Math.min(100, Math.max(tile.moisture, ideal));
    const delta = Number((nextMoisture - tile.moisture).toFixed(1));
    details.push(`${tile.key}: ${Math.round(tile.moisture)}→${Math.round(nextMoisture)}`);
    if (!preview) {
      tile.moisture = nextMoisture;
      if (tile.plant && nextMoisture >= (crop?.moisture[0] || 20)) {
        tile.plant.wilted = false;
      }
    }
  }

  if (!preview) state.lastActionAt = Date.now();
  return {
    ok: true,
    changed: !preview,
    shouldPhoto: !preview,
    message: `${preview ? '[预览] ' : ''}已为 ${targets.length} 格补水至黄金湿度（${details.join('，')}）。`,
  };
}

export function drainTile(state, coordInput, amountInput = 20) {
  const coord = parseCoordInput(coordInput);
  if (!coord) return { ok: false, changed: false, shouldPhoto: false, message: '请指定坐标，如：/农场 排水 1,2' };
  const tile = state.tiles[coord.key];
  if (!tile?.unlocked) return { ok: false, changed: false, shouldPhoto: false, message: `地块 (${coord.key}) 尚未开垦！` };
  const amt = Math.max(5, Math.min(80, Number(amountInput) || 20));
  const before = Math.round(tile.moisture);
  tile.moisture = Math.max(0, tile.moisture - amt);
  if (tile.plant) {
    const crop = CROPS[tile.plant.cropId];
    if (crop && tile.moisture <= crop.moisture[1]) tile.plant.wilted = false;
  }
  state.lastActionAt = Date.now();
  return { ok: true, changed: true, shouldPhoto: false, message: `已为 (${coord.key}) 排水：湿度 ${before} → ${Math.round(tile.moisture)}。` };
}

export function setIrrigation(state, targetInput, modeInput) {
  if (state.level < 2) {
    return { ok: false, changed: false, shouldPhoto: false, message: '0-Token 自动灌溉器需要农场达到 Lv.2「阳光花圃」后解锁！' };
  }
  const cleanTarget = String(targetInput || '').trim();
  const isAll = cleanTarget === '全部' || cleanTarget === 'all';
  const coord = !isAll ? parseCoordInput(cleanTarget) : null;
  if (!isAll && !coord) {
    return { ok: false, changed: false, shouldPhoto: false, message: '格式：/农场 灌溉 <x,y|全部> <目标湿度|关>' };
  }

  const modeStr = String(modeInput || '').trim().toLowerCase();
  const disable = modeStr === '关' || modeStr === 'off' || modeStr === '0' || modeStr === 'false';
  const targetVal = disable ? 60 : Math.max(25, Math.min(80, Math.round(Number(modeStr) || 60)));

  const list = coord ? [state.tiles[coord.key]] : Object.values(state.tiles).filter((t) => t.unlocked);
  if (!list[0]?.unlocked) return { ok: false, changed: false, shouldPhoto: false, message: '目标地块尚未开垦！' };

  for (const tile of list) {
    tile.irrigation.enabled = !disable;
    tile.irrigation.targetMoisture = targetVal;
    tile.irrigation.intervalMinutes = 60;
  }
  state.lastActionAt = Date.now();
  return {
    ok: true,
    changed: true,
    shouldPhoto: false,
    message: disable
      ? `已关闭 ${isAll ? '全园' : `(${coord.key})`} 的自动灌溉。`
      : `已开启 ${isAll ? '全园' : `(${coord.key})`} 0-Token 自动灌溉：每小时低于 ${targetVal}% 自动补水。`,
  };
}

export function harvestCrops(state, targetInput = '', nowMs = Date.now()) {
  const clean = String(targetInput || '').trim();
  const coord = (clean && clean !== '全部' && clean !== 'all') ? parseCoordInput(clean) : null;
  if (clean && clean !== '全部' && clean !== 'all' && !coord) {
    return { ok: false, changed: false, shouldPhoto: false, message: '坐标格式有误，支持：/农场 收 或 /农场 收 1,2' };
  }

  const tiles = coord ? [state.tiles[coord.key]] : Object.values(state.tiles).filter((t) => t.unlocked);
  const gainedList = [];
  let catnipUsed = false;
  let highQualityHit = false;

  for (const tile of tiles) {
    if (!tile?.unlocked || !tile.plant) continue;
    const p = tile.plant;
    const crop = CROPS[p.cropId];
    if (!crop || p.harvestReadyRounds <= 0) continue;

    const rounds = p.harvestReadyRounds;
    const pollBonus = p.pollinatedCharges > 0 ? 1 : 0;
    if (pollBonus > 0) {
      p.pollinatedCharges = Math.max(0, p.pollinatedCharges - rounds);
    }
    let yieldCount = rounds * ((crop.harvestYield || 1) + pollBonus);
    let effQuality = p.qualityScore + (pollBonus ? 8 : 0);

    if (state.cat?.catnipBuff && !catnipUsed) {
      yieldCount += 1;
      effQuality = Math.min(100, effQuality + 10);
      state.cat.catnipBuff = false;
      catnipUsed = true;
    }
    const tier = getQualityTier(Math.min(100, effQuality));
    if (tier.star >= 4) highQualityHit = true;
    const bk = `${crop.id}::${tier.star}`;
    if (!state.basket[bk]) state.basket[bk] = { cropId: crop.id, star: tier.star, count: 0 };
    state.basket[bk].count += yieldCount;
    p.harvestReadyRounds = 0;
    gainedList.push(`${tier.starsText}${crop.fruitName}×${yieldCount}`);
  }

  if (gainedList.length === 0) {
    return { ok: false, changed: false, shouldPhoto: false, message: '目前还没有可采收的成熟果实哦，再耐心等一等太阳吧~' };
  }

  let moodDelta = null;
  if (highQualityHit) {
    const today = new Date(nowMs).toISOString().slice(0, 10);
    if (state.cat.highQualityMoodDay !== today) {
      state.cat.highQualityMoodDay = today;
      state.cat.highQualityMoodCountToday = 0;
    }
    if ((state.cat.highQualityMoodCountToday || 0) < 2) {
      state.cat.highQualityMoodCountToday += 1;
      moodDelta = { dValence: 2, dArousal: 1, reason: '在猫猫农场丰收了高星级精品果实' };
    }
  }

  state.lastActionAt = nowMs;
  return {
    ok: true,
    changed: true,
    shouldPhoto: true,
    moodDelta,
    message: `采收成功！收获 ${gainedList.join('、')}${catnipUsed ? '（触发猫薄荷品质暴击+1！）' : ''}，已放入果篮（发 /农场 卖 果篮 可一键变现）。`,
  };
}

export function transplantCrop(state, fromInput, toInput) {
  const from = parseCoordInput(fromInput);
  const to = parseCoordInput(toInput);
  if (!from || !to) return { ok: false, changed: false, shouldPhoto: false, message: '格式：/农场 移栽 1,1 2,2' };
  const src = state.tiles[from.key];
  const dst = state.tiles[to.key];
  if (!src?.unlocked || !dst?.unlocked) return { ok: false, changed: false, shouldPhoto: false, message: '起止地块都必须是已开垦地块！' };
  if (!src.plant) return { ok: false, changed: false, shouldPhoto: false, message: `(${from.key}) 没有植株可移栽。` };
  if (dst.plant) return { ok: false, changed: false, shouldPhoto: false, message: `(${to.key}) 已有植物占用。` };

  dst.plant = src.plant;
  src.plant = null;
  state.lastActionAt = Date.now();
  return {
    ok: true,
    changed: true,
    shouldPhoto: true,
    message: `已将 ${CROPS[dst.plant.cropId]?.name || '作物'} 从 (${from.key}) 无损移栽到 (${to.key})（花盆留在原格，品质与成熟度完整保留）。`,
  };
}

export function removeCrop(state, coordInput) {
  const coord = parseCoordInput(coordInput);
  if (!coord) return { ok: false, changed: false, shouldPhoto: false, message: '格式：/农场 铲除 1,2' };
  const tile = state.tiles[coord.key];
  if (!tile?.unlocked || !tile.plant) return { ok: false, changed: false, shouldPhoto: false, message: `(${coord.key}) 没有作物可铲除。` };
  const name = CROPS[tile.plant.cropId]?.name || '植物';
  tile.plant = null;
  state.lastActionAt = Date.now();
  return { ok: true, changed: true, shouldPhoto: false, message: `已清理 (${coord.key}) 的「${name}」，空出的土地和花盆可继续使用。` };
}

export function compostLeavesOrPlant(state, targetInput = '落叶') {
  if (!state.facilities?.compost_bin?.built || !state.facilities?.compost_bin?.enabled) {
    return { ok: false, changed: false, shouldPhoto: false, message: '需达到 Lv.2 并先建造启用「堆肥桶」才能堆肥：/农场 设施 建 堆肥桶' };
  }
  const clean = String(targetInput || '落叶').trim();
  if (!clean || clean === '落叶' || clean === 'leaves') {
    let usedLeaves = 0;
    let totalAvail = 0;
    for (const tile of Object.values(state.tiles)) {
      if (tile.unlocked) totalAvail += tile.leaves || 0;
    }
    const gained = Math.floor(totalAvail / 3);
    if (gained <= 0) {
      return { ok: false, changed: false, shouldPhoto: false, message: `全园落叶共 ${totalAvail} 份，满 3 份才可合成 1 份肥料哦。` };
    }
    let need = gained * 3;
    for (const tile of Object.values(state.tiles)) {
      if (!tile.unlocked || need <= 0 || !tile.leaves) continue;
      const take = Math.min(tile.leaves, need);
      tile.leaves -= take;
      need -= take;
      usedLeaves += take;
    }
    state.fertilizer += gained;
    state.lastActionAt = Date.now();
    return { ok: true, changed: true, shouldPhoto: false, message: `分解了 ${usedLeaves} 份落叶，获得 ${gained} 份肥料（库存 ${state.fertilizer} 份）！` };
  }

  const coord = parseCoordInput(clean);
  if (!coord) return { ok: false, changed: false, shouldPhoto: false, message: '支持：/农场 堆肥 落叶 或 /农场 堆肥 1,2' };
  const tile = state.tiles[coord.key];
  if (!tile?.unlocked || !tile.plant) return { ok: false, changed: false, shouldPhoto: false, message: `(${coord.key}) 没有可堆肥的植株。` };
  const name = CROPS[tile.plant.cropId]?.name || '植株';
  tile.plant = null;
  state.fertilizer += 1;
  state.lastActionAt = Date.now();
  return { ok: true, changed: true, shouldPhoto: false, message: `已将 (${coord.key}) 的「${name}」转为 1 份肥料（库存 ${state.fertilizer} 份）。` };
}

export function fertilizeTile(state, coordInput, portionsInput = 1) {
  const coord = parseCoordInput(coordInput);
  if (!coord) return { ok: false, changed: false, shouldPhoto: false, message: '格式：/农场 施肥 1,2 [份数]' };
  const tile = state.tiles[coord.key];
  if (!tile?.unlocked || !tile.plant) return { ok: false, changed: false, shouldPhoto: false, message: `(${coord.key}) 没有可施肥的作物！` };
  const pot = tile.potId ? POTS[tile.potId] : null;
  if (pot?.freezeGrowth) {
    return { ok: false, changed: false, shouldPhoto: false, message: `(${coord.key}) 放着「留景盆」，无法施肥，请先收盆。` };
  }

  const portions = Math.max(1, Math.min(20, Math.floor(Number(portionsInput) || 1)));
  if (state.fertilizer < portions) {
    return { ok: false, changed: false, shouldPhoto: false, message: `肥料不足（需要 ${portions} 份，当前仅有 ${state.fertilizer} 份）。收集落叶可堆肥！` };
  }

  const p = tile.plant;
  const crop = CROPS[p.cropId];
  let hoursToAdd = portions * 2;
  state.fertilizer -= portions;

  if (!p.germinated) {
    const needGerm = Math.max(0, crop.germinateHours - p.germinateProgress);
    if (hoursToAdd >= needGerm) {
      p.germinated = true;
      p.germinateProgress = crop.germinateHours;
      hoursToAdd -= needGerm;
    } else {
      p.germinateProgress += hoursToAdd;
      hoursToAdd = 0;
    }
  }
  if (p.germinated && hoursToAdd > 0) {
    p.growthHours += hoursToAdd;
    advancePlantStageFromHours(p, crop);
  }
  state.lastActionAt = Date.now();
  return {
    ok: true,
    changed: true,
    shouldPhoto: false,
    message: `已给 (${coord.key})「${crop.name}」施用 ${portions} 份肥料（推进 ${portions * 2}h 外观生长，当前阶段 ${p.stage}/3；注：施肥不提升品质分）。`,
  };
}

export function manageFacility(state, actionRaw = '', facInput = '', coordInput = '') {
  const act = String(actionRaw || '').trim().toLowerCase();
  if (!act || act === '列表' || act === 'list' || act === '状态') {
    const lines = Object.values(FACILITIES).map((f) => {
      const cur = state.facilities[f.id];
      const st = !cur?.built ? `未建造(Lv.${f.unlockLevel} · ${f.cost}币)` : (cur.enabled ? `已启用${cur.x ? `(${cur.x},${cur.y})` : ''}` : '已关闭');
      return `• ${f.name} [${st}]：${f.desc}`;
    });
    return { ok: true, changed: false, shouldPhoto: false, message: `🛠️ 农场设施一览：\n${lines.join('\n')}\n用法：/农场 设施 建 <名称> [x,y] | 移 <名称> <x,y> | 开/关 <名称>` };
  }

  const fac = resolveFacility(facInput);
  if (!fac) return { ok: false, changed: false, shouldPhoto: false, message: '未知设施名称（支持：保湿覆盖 / 堆肥桶 / 遮阴棚 / 育苗灯）。' };
  const slot = state.facilities[fac.id];

  if (act === '关' || act === 'off') {
    if (!slot?.built) return { ok: false, changed: false, shouldPhoto: false, message: `尚未建造「${fac.name}」。` };
    slot.enabled = false;
    state.lastActionAt = Date.now();
    return { ok: true, changed: true, shouldPhoto: true, message: `已暂停使用「${fac.name}」。` };
  }
  if (act === '开' || act === 'on') {
    if (!slot?.built) return { ok: false, changed: false, shouldPhoto: false, message: `尚未建造「${fac.name}」。` };
    slot.enabled = true;
    state.lastActionAt = Date.now();
    return { ok: true, changed: true, shouldPhoto: true, message: `已重新启用「${fac.name}」。` };
  }

  const needsCoord = fac.id === 'shade' || fac.id === 'grow_light';
  const coord = coordInput ? parseCoordInput(coordInput) : null;
  if (needsCoord && (!coord || !state.tiles[coord.key]?.unlocked)) {
    return { ok: false, changed: false, shouldPhoto: false, message: `「${fac.name}」影响自身及十字邻格，请指定一个已开垦坐标，如：/农场 设施 建 ${fac.name} 1,1` };
  }

  if (act === '移' || act === 'move') {
    if (!slot?.built) return { ok: false, changed: false, shouldPhoto: false, message: `尚未建造「${fac.name}」。` };
    if (coord) {
      slot.x = coord.x;
      slot.y = coord.y;
    }
    state.lastActionAt = Date.now();
    return { ok: true, changed: true, shouldPhoto: true, message: `已将「${fac.name}」移动至 (${slot.x},${slot.y})。` };
  }

  if (act === '建' || act === 'build' || act === '安放') {
    if (slot?.built) return { ok: false, changed: false, shouldPhoto: false, message: `「${fac.name}」已经建造过了！` };
    if (state.level < fac.unlockLevel) {
      return { ok: false, changed: false, shouldPhoto: false, message: `「${fac.name}」需要农场达到 Lv.${fac.unlockLevel} 才能建造！` };
    }
    if (state.coins < fac.cost) {
      return { ok: false, changed: false, shouldPhoto: false, message: `建造「${fac.name}」需要 ${fac.cost} 猫币（当前 ${state.coins}）。` };
    }
    state.coins -= fac.cost;
    slot.built = true;
    slot.enabled = true;
    slot.x = coord ? coord.x : 1;
    slot.y = coord ? coord.y : 1;
    state.lastActionAt = Date.now();
    return { ok: true, changed: true, shouldPhoto: true, message: `花费 ${fac.cost} 猫币建造并启用了「${fac.name}」${needsCoord ? `于 (${slot.x},${slot.y})` : ''}！` };
  }

  return { ok: false, changed: false, shouldPhoto: false, message: '支持操作：建 / 移 / 开 / 关' };
}

const ZH_COUNT_MAP = Object.freeze({
  一: 1,
  二: 2,
  两: 2,
  俩: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
});

export function parseZhOrNumCount(raw, fallback = 1) {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return fallback;
    return Math.max(1, Math.min(10, Math.floor(raw)));
  }
  const clean = String(raw ?? '').trim();
  if (!clean) return fallback;
  const numMatch = /^(\d{1,2})\s*(?:包|份|个|只|袋|颗|棵)?$/.exec(clean);
  if (numMatch) {
    return Math.max(1, Math.min(10, Number(numMatch[1])));
  }
  const zhMatch = /^([一二两俩三四五六七八九十])\s*(?:包|份|个|只|袋|颗|棵)?$/.exec(clean);
  if (zhMatch && ZH_COUNT_MAP[zhMatch[1]]) {
    return ZH_COUNT_MAP[zhMatch[1]];
  }
  return fallback;
}

function resolveCropWithSeedSuffix(rawInput) {
  const direct = resolveCrop(rawInput);
  if (direct) return direct;
  const stripped = String(rawInput || '').trim().replace(/(?:的)?(?:加速)?(?:种子包?|种包)$/, '').trim();
  return stripped ? resolveCrop(stripped) : null;
}

export function buySeedPack(state, cropInput, portionsInput = 1) {
  const crop = resolveCropWithSeedSuffix(cropInput);
  if (!crop) return { ok: false, changed: false, shouldPhoto: false, message: `未知品种「${cropInput}」。` };
  if (state.level < crop.unlockLevel) {
    return { ok: false, changed: false, shouldPhoto: false, message: `「${crop.name}」种子包需 Lv.${crop.unlockLevel} 解锁！` };
  }
  const portions = parseZhOrNumCount(portionsInput, 1);
  const cost = crop.seedPrice * portions;
  if (state.coins < cost) {
    return { ok: false, changed: false, shouldPhoto: false, message: `购买 ${portions} 包「${crop.name}」需要 ${cost} 猫币（当前 ${state.coins}）。` };
  }
  state.coins -= cost;
  state.seedPacks[crop.id] = Math.min(10000, (state.seedPacks[crop.id] || 0) + portions);
  state.lastActionAt = Date.now();
  return { ok: true, changed: true, shouldPhoto: false, message: `花费 ${cost} 猫币购入 ${portions} 包「${crop.name}」加速种子（现有 ${state.seedPacks[crop.id]} 包）。` };
}

export function buyPot(state, potInput, countInput = 1) {
  const pot = resolvePot(potInput);
  if (!pot) return { ok: false, changed: false, shouldPhoto: false, message: `未知花盆「${potInput}」，发 /农场 商店 查看。` };
  if (state.level < pot.unlockLevel) {
    return { ok: false, changed: false, shouldPhoto: false, message: `「${pot.name}」需农场 Lv.${pot.unlockLevel} 解锁！` };
  }
  const count = parseZhOrNumCount(countInput, 1);
  const totalCost = pot.price * count;
  if (state.coins < totalCost) {
    return {
      ok: false,
      changed: false,
      shouldPhoto: false,
      message: count > 1
        ? `购买 ${count} 只「${pot.name}」需要 ${totalCost} 猫币（当前 ${state.coins}）。`
        : `购买「${pot.name}」需要 ${pot.price} 猫币（当前 ${state.coins}）。`,
    };
  }
  const placedCount = Object.values(state.tiles).filter((t) => t.potId).length;
  const invCount = Object.values(state.potInventory).reduce((s, n) => s + n, 0);
  if (placedCount + invCount + count > 48) {
    return { ok: false, changed: false, shouldPhoto: false, message: '花盆库存已达上限（48 只）！' };
  }
  state.coins -= totalCost;
  state.potInventory[pot.id] = (state.potInventory[pot.id] || 0) + count;
  state.lastActionAt = Date.now();
  return {
    ok: true,
    changed: true,
    shouldPhoto: false,
    message: count > 1
      ? `花费 ${totalCost} 猫币购入 ${count} 只「${pot.name}」（库存 ${state.potInventory[pot.id]} 只），可用 /农场 放盆 ${pot.name} 1,1 摆放。`
      : `花费 ${pot.price} 猫币购入「${pot.name}」（库存 ${state.potInventory[pot.id]} 只），可用 /农场 放盆 ${pot.name} 1,1 摆放。`,
  };
}

export function buyShopItem(state, itemInput, arg2 = '') {
  const rawTokens = Array.isArray(itemInput)
    ? itemInput.map((x) => String(x ?? '').trim()).filter(Boolean)
    : [String(itemInput ?? '').trim(), String(arg2 ?? '').trim()].filter(Boolean);

  if (rawTokens.length === 0) {
    return { ok: false, changed: false, shouldPhoto: false, message: '请指定要购买的物品，例如：/农场 买 草莓 2 或 /农场 买 素陶盆' };
  }

  let count = 1;
  let coordArg = '';
  const nameTokens = [];

  for (const tok of rawTokens) {
    const pureCountMatch = /^([1-9]|10|[一二两俩三四五六七八九十])\s*(?:包|份|个|只|袋|颗|棵)?$/.exec(tok);
    if (pureCountMatch) {
      count = parseZhOrNumCount(pureCountMatch[1], count);
      continue;
    }
    const coord = parseCoordInput(tok);
    if (coord && nameTokens.length > 0) {
      coordArg = coord.key;
      continue;
    }
    nameTokens.push(tok);
  }

  let itemName = nameTokens.join(' ').trim();
  const leadingCountMatch = /^([1-9]|10|[一二两俩三四五六七八九十])\s*(?:包|份|个|只|袋|颗|棵)?\s*(.+)$/.exec(itemName);
  if (leadingCountMatch) {
    count = parseZhOrNumCount(leadingCountMatch[1], count);
    itemName = leadingCountMatch[2].trim();
  }
  const trailingCountMatch = /^(.+?)\s*[×xX*]\s*([1-9]|10)$/.exec(itemName);
  if (trailingCountMatch) {
    itemName = trailingCountMatch[1].trim();
    count = parseZhOrNumCount(trailingCountMatch[2], count);
  }

  if (!itemName) {
    return { ok: false, changed: false, shouldPhoto: false, message: '请指定要购买的物品名称，发 /农场 商店 查看在售商品。' };
  }

  const pot = resolvePot(itemName);
  if (pot) {
    return { ...buyPot(state, pot.id, count), actionType: 'buy_pot' };
  }

  const fac = resolveFacility(itemName);
  if (fac) {
    return { ...manageFacility(state, '建', fac.id, coordArg), actionType: 'facility' };
  }

  const crop = resolveCropWithSeedSuffix(itemName);
  if (crop) {
    return { ...buySeedPack(state, crop.id, count), actionType: 'buy_seed' };
  }

  return {
    ok: false,
    changed: false,
    shouldPhoto: false,
    message: `未在农场商店找到「${itemName}」，发 /农场 商店 查看在售种子、花盆与设施。`,
  };
}

export function placePot(state, potInput, coordInput) {
  const pot = resolvePot(potInput);
  const coord = parseCoordInput(coordInput);
  if (!pot || !coord) return { ok: false, changed: false, shouldPhoto: false, message: '格式：/农场 放盆 <花盆名> <x,y>' };
  const tile = state.tiles[coord.key];
  if (!tile?.unlocked) return { ok: false, changed: false, shouldPhoto: false, message: `地块 (${coord.key}) 尚未开垦！` };
  if ((state.potInventory[pot.id] || 0) <= 0) {
    return { ok: false, changed: false, shouldPhoto: false, message: `背包里没有「${pot.name}」，可先 /农场 买盆 ${pot.name}` };
  }
  state.potInventory[pot.id] -= 1;
  if (state.potInventory[pot.id] <= 0) delete state.potInventory[pot.id];
  let replacedMsg = '';
  if (tile.potId && POTS[tile.potId]) {
    state.potInventory[tile.potId] = (state.potInventory[tile.potId] || 0) + 1;
    replacedMsg = `（原「${POTS[tile.potId].name}」已收回背包）`;
  }
  tile.potId = pot.id;
  state.lastActionAt = Date.now();
  return { ok: true, changed: true, shouldPhoto: true, message: `已在 (${coord.key}) 摆好「${pot.name}」${replacedMsg}。` };
}

export function removePot(state, coordInput) {
  const coord = parseCoordInput(coordInput);
  if (!coord) return { ok: false, changed: false, shouldPhoto: false, message: '格式：/农场 收盆 <x,y>' };
  const tile = state.tiles[coord.key];
  if (!tile?.unlocked || !tile.potId) return { ok: false, changed: false, shouldPhoto: false, message: `(${coord.key}) 没有摆放花盆。` };
  const old = POTS[tile.potId];
  state.potInventory[tile.potId] = (state.potInventory[tile.potId] || 0) + 1;
  tile.potId = '';
  state.lastActionAt = Date.now();
  return { ok: true, changed: true, shouldPhoto: true, message: `已从 (${coord.key}) 收回「${old?.name || '花盆'}」到背包。` };
}

export function sellItems(state, args = []) {
  const arg0 = String(args[0] || '').trim();
  if (!arg0 || arg0 === '果篮' || arg0 === 'all' || arg0 === '全部') {
    const summary = calculateBasketSummary(state.basket);
    if (summary.totalCount <= 0) {
      return { ok: false, changed: false, shouldPhoto: false, message: '果篮空空如也，先去收获成熟的果实吧~' };
    }
    state.basket = {};
    state.coins += summary.totalValue;
    state.lastActionAt = Date.now();
    return {
      ok: true,
      changed: true,
      shouldPhoto: false,
      message: `一键卖出果篮共 ${summary.totalCount} 份果蔬，入账 ${summary.totalValue} 猫币！（余额 ${state.coins}）`,
    };
  }

  if (arg0 === '株' || arg0 === '活株' || arg0 === 'plant') {
    const coord = parseCoordInput(args[1]);
    if (!coord) return { ok: false, changed: false, shouldPhoto: false, message: '格式：/农场 卖 株 <x,y>' };
    const tile = state.tiles[coord.key];
    if (!tile?.unlocked || !tile.plant) return { ok: false, changed: false, shouldPhoto: false, message: `(${coord.key}) 没有可出售的活株。` };
    const evalRes = calculateLivePlantPrice(tile.plant);
    if (!evalRes.sellable) return { ok: false, changed: false, shouldPhoto: false, message: `暂不可售：${evalRes.reason}` };
    const crop = CROPS[tile.plant.cropId];
    tile.plant = null;
    state.coins += evalRes.price;
    state.lastActionAt = Date.now();
    return {
      ok: true,
      changed: true,
      shouldPhoto: true,
      message: `售出 (${coord.key}) 的 ${evalRes.tier.starsText}「${crop.name}」活株，获得 ${evalRes.price} 猫币！（花盆留在原格，余额 ${state.coins}）`,
    };
  }

  const crop = resolveCrop(arg0);
  if (!crop) return { ok: false, changed: false, shouldPhoto: false, message: '用法：/农场 卖 果篮  或  /农场 卖 株 <x,y>  或  /农场 卖 <作物>' };
  let soldCount = 0;
  let soldValue = 0;
  for (const [bk, entry] of Object.entries(state.basket)) {
    if (entry.cropId === crop.id && entry.count > 0) {
      soldCount += entry.count;
      soldValue += calculateFruitUnitPrice(entry.cropId, entry.star) * entry.count;
      delete state.basket[bk];
    }
  }
  if (soldCount <= 0) return { ok: false, changed: false, shouldPhoto: false, message: `果篮里没有「${crop.name}」可出售。` };
  state.coins += soldValue;
  state.lastActionAt = Date.now();
  return { ok: true, changed: true, shouldPhoto: false, message: `售出 ${soldCount} 份「${crop.fruitName}」，获得 ${soldValue} 猫币！` };
}

export function manageCollection(state, sub = '列表', arg1 = '', arg2 = '') {
  const cap = (FARM_LEVELS[state.level] || FARM_LEVELS[1]).collectionCap;
  const cleanSub = String(sub || '列表').trim().toLowerCase();

  if (!cleanSub || cleanSub === '列表' || cleanSub === 'list') {
    if (!state.collection.length) {
      return { ok: true, changed: false, shouldPhoto: false, message: `📖 标本册为空（容量 0/${cap}）。可将满星或心爱植株用 /农场 标本 收藏 <x,y> 永久定格珍藏！` };
    }
    const lines = state.collection.map((item, idx) => {
      const c = CROPS[item.cropId];
      const tier = getQualityTier(item.qualityScore);
      return `${idx + 1}. ${tier.starsText} ${c?.name || item.cropId}（品质 ${Math.round(item.qualityScore)} · 阶段 ${item.stage}/3）`;
    });
    return { ok: true, changed: false, shouldPhoto: false, message: `📖 猫猫植物标本册 (${state.collection.length}/${cap})：\n${lines.join('\n')}\n放回田地：/农场 标本 放回 <编号> <x,y>` };
  }

  if (cleanSub === '收藏' || cleanSub === 'collect') {
    const coord = parseCoordInput(arg1);
    if (!coord) return { ok: false, changed: false, shouldPhoto: false, message: '格式：/农场 标本 收藏 <x,y>' };
    if (state.collection.length >= cap) return { ok: false, changed: false, shouldPhoto: false, message: `标本册已满（${cap}/${cap}），请先升级农场或放回旧标本。` };
    const tile = state.tiles[coord.key];
    if (!tile?.unlocked || !tile.plant) return { ok: false, changed: false, shouldPhoto: false, message: `(${coord.key}) 没有可收藏的作物。` };
    const p = tile.plant;
    const crop = CROPS[p.cropId];
    state.collection.push({
      id: p.id,
      cropId: p.cropId,
      ageHours: p.ageHours,
      naturalHours: p.naturalHours,
      growthHours: p.growthHours,
      stage: p.stage,
      germinated: Boolean(p.germinated),
      germinateProgress: Number(p.germinateProgress) || 0,
      qualityScore: p.qualityScore,
      health: p.health,
      collectedAt: Date.now(),
    });
    tile.plant = null;
    state.lastActionAt = Date.now();
    return { ok: true, changed: true, shouldPhoto: true, message: `已将 ${getQualityTier(p.qualityScore).starsText}「${crop?.name}」永久珍藏进标本册（冻结一切消耗）！` };
  }

  if (cleanSub === '放回' || cleanSub === 'restore') {
    const idx = Math.floor(Number(arg1)) - 1;
    const coord = parseCoordInput(arg2);
    if (!Number.isInteger(idx) || idx < 0 || idx >= state.collection.length || !coord) {
      return { ok: false, changed: false, shouldPhoto: false, message: '格式：/农场 标本 放回 <编号> <x,y>' };
    }
    const tile = state.tiles[coord.key];
    if (!tile?.unlocked || tile.plant) return { ok: false, changed: false, shouldPhoto: false, message: `(${coord.key}) 必须为已开垦空地！` };
    const [item] = state.collection.splice(idx, 1);
    const restoredGerm = item.germinated !== undefined ? Boolean(item.germinated) : true;
    const restoredProg = Number.isFinite(Number(item.germinateProgress))
      ? Number(item.germinateProgress)
      : (restoredGerm ? 2 : 0);
    tile.plant = {
      id: item.id,
      cropId: item.cropId,
      plantedAt: Date.now(),
      germinated: restoredGerm,
      germinateProgress: restoredProg,
      stage: item.stage,
      ageHours: item.ageHours,
      naturalHours: item.naturalHours,
      growthHours: item.growthHours,
      health: item.health,
      qualityScore: item.qualityScore,
      wilted: item.health <= 10,
      pollinatedCharges: 0,
      harvestReadyRounds: 0,
      fruitTimerHours: 0,
      leafTimerHours: 0,
    };
    state.lastActionAt = Date.now();
    return { ok: true, changed: true, shouldPhoto: true, message: `已将「${CROPS[item.cropId]?.name}」从标本册放回 (${coord.key}) 继续培育！` };
  }

  return { ok: false, changed: false, shouldPhoto: false, message: '支持：/农场 标本 列表 | 收藏 <x,y> | 放回 <编号> <x,y>' };
}

export function feedCatnip(state, nowMs = Date.now()) {
  const cooldownMs = 3 * 3600_000;
  const leftMs = cooldownMs - (nowMs - (state.cat.lastCatnipAt || 0));
  if (leftMs > 0) {
    const mins = Math.ceil(leftMs / 60_000);
    return {
      ok: false,
      changed: false,
      shouldPhoto: false,
      message: `${state.cat.name}刚吸过猫薄荷还飘着呢，请再等约 ${mins} 分钟再喂吧（防上头冷却 3 小时）。`,
    };
  }
  let pickedKey = '';
  for (const [bk, entry] of Object.entries(state.basket)) {
    if (entry.cropId === 'catnip' && entry.count > 0) {
      pickedKey = bk;
      break;
    }
  }
  if (!pickedKey) {
    return { ok: false, changed: false, shouldPhoto: false, message: '果篮里暂时没有「猫薄荷束」哦，快去种一株猫薄荷并收获吧！' };
  }
  state.basket[pickedKey].count -= 1;
  if (state.basket[pickedKey].count <= 0) delete state.basket[pickedKey];
  state.cat.catnipBuff = true;
  state.cat.lastCatnipAt = nowMs;
  state.lastActionAt = nowMs;
  return {
    ok: true,
    changed: true,
    shouldPhoto: false,
    moodDelta: { dValence: 6, dArousal: 4, reason: '在猫猫农场吃了香喷喷的猫薄荷' },
    message: `猫猫抱着猫薄荷美美打了个滚（系统心情 愉悦+6 / 精力+4），下次采收将触发【品质暴击 +10 & 产量 +1】！`,
  };
}

export function addFarmNote(state, rawText, nowMs = Date.now()) {
  const clean = String(rawText ?? '').replace(/[\x00-\x1f\x7f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  if (!clean) {
    return { ok: false, changed: false, shouldPhoto: false, message: '请输入 1–60 字的农场留言内容，例如：/农场 留言 今天帮草莓浇水啦' };
  }
  state.lastActionAt = nowMs;
  return {
    ok: true,
    changed: true,
    shouldPhoto: false,
    noteText: clean,
    message: `已记入共同农场日志：「${clean}」`,
  };
}

export function getShopCatalogSnapshot(state) {
  const unlockedTiles = countUnlockedTiles(state);
  const nextTileCost = getNextTileUnlockCost(state);
  const nextLv = FARM_LEVELS[state.level + 1] || null;
  const basket = calculateBasketSummary(state.basket);

  return {
    farmName: state.farmName,
    level: state.level,
    coins: state.coins,
    unlockedTiles,
    maxTiles: MAX_TILES,
    nextTileCost,
    nextLevel: nextLv
      ? {
          level: nextLv.level,
          name: nextLv.name,
          requiredRating: nextLv.requiredRating,
          upgradeCost: nextLv.upgradeCost,
        }
      : null,
    basket,
    seedPacks: { ...(state.seedPacks || {}) },
    potInventory: { ...(state.potInventory || {}) },
    crops: Object.values(CROPS).map((c) => ({
      id: c.id,
      name: c.name,
      category: c.category,
      price: c.seedPrice,
      fruitPrice: c.fruitPrice,
      liveBasePrice: c.liveBasePrice,
      unlockLevel: c.unlockLevel,
      unlocked: state.level >= c.unlockLevel,
      owned: state.seedPacks?.[c.id] || 0,
      desc: c.desc,
    })),
    pots: Object.values(POTS).map((p) => ({
      id: p.id,
      name: p.name,
      price: p.price,
      unlockLevel: p.unlockLevel,
      unlocked: state.level >= p.unlockLevel,
      owned: state.potInventory?.[p.id] || 0,
      desc: p.desc,
    })),
    facilities: Object.values(FACILITIES).map((f) => {
      const slot = state.facilities?.[f.id];
      return {
        id: f.id,
        name: f.name,
        cost: f.cost,
        unlockLevel: f.unlockLevel,
        unlocked: state.level >= f.unlockLevel,
        built: Boolean(slot?.built),
        enabled: Boolean(slot?.enabled),
        desc: f.desc,
      };
    }),
  };
}

export function formatShopText(state) {
  const unlockedTiles = countUnlockedTiles(state);
  const nextCost = getNextTileUnlockCost(state);
  const nextLv = FARM_LEVELS[state.level + 1];
  const basket = calculateBasketSummary(state.basket);

  const cropLines = Object.values(CROPS).map((c) => {
    const lock = state.level < c.unlockLevel ? `[Lv.${c.unlockLevel}解锁]` : '';
    const owned = state.seedPacks[c.id] || 0;
    const fruitTxt = c.fruitPrice > 0 ? `果${c.fruitPrice}币` : `活株${c.liveBasePrice}币`;
    return `• ${c.name} ${lock}：种${c.seedPrice}币 | ${fruitTxt}${owned ? ` | 包:${owned}` : ''}`;
  });
  const potLines = Object.values(POTS).map((p) => {
    const lock = state.level < p.unlockLevel ? `[Lv.${p.unlockLevel}]` : '';
    const owned = state.potInventory[p.id] || 0;
    return `• ${p.name} ${lock} ${p.price}币${owned ? `(背包${owned})` : ''}：${p.desc}`;
  });
  const facLines = Object.values(FACILITIES).map((f) => {
    const slot = state.facilities?.[f.id];
    const lock = state.level < f.unlockLevel ? `[Lv.${f.unlockLevel}解锁]` : '';
    const st = slot?.built ? (slot.enabled ? '[已建造·启用]' : '[已建造·暂停]') : `${f.cost}币`;
    return `• ${f.name} ${lock} ${st}：${f.desc}`;
  });

  return [
    `🛒 「${state.farmName}」猫猫货摊（💰 猫币：${state.coins}）`,
    `📐 田地进度：${unlockedTiles}/${MAX_TILES} 格${nextCost ? `（下一格开垦 ${nextCost} 币）` : '（已全开）'}${nextLv ? ` | 升 Lv.${nextLv.level} 需评级 ${nextLv.requiredRating} & ${nextLv.upgradeCost} 币` : ''}`,
    `🧺 果篮库存：${basket.totalCount} 份（约值 ${basket.totalValue} 币）→ /农场 卖 果篮`,
    '',
    '🌱 种子与作物：',
    ...cropLines,
    '',
    '🪴 功能与装饰花盆：',
    ...potLines,
    '',
    '🛠️ 农场设施：',
    ...facLines,
    '',
    '💡 常用：/农场 买 <物品> [数量] | /农场 买种 <作物> [数量] | /农场 买盆 <花盆> | /农场 放盆 <花盆> <x,y> | /农场 卖 株 <x,y>',
  ].join('\n');
}

export function formatTileDetailText(state, coordInput, daylightMode = 'realtime', nowMs = Date.now()) {
  const coord = parseCoordInput(coordInput);
  if (!coord) return '请输入有效坐标，例如：/农场 详情 1,1';
  const tile = state.tiles[coord.key];
  if (!tile) return '坐标越界。';
  if (!tile.unlocked) {
    const cost = getNextTileUnlockCost(state);
    const adj = isAdjacentToUnlocked(state, coord.x, coord.y);
    return `🌱 地块 (${coord.key}) 尚未开垦。${adj ? `与现有田地相邻，${cost ? `当前开垦需 ${cost} 猫币（/农场 开垦 ${coord.key}）` : '已达上限'}` : '需先开垦与之相邻的地块。'}`;
  }
  const dl = computeDaylight(nowMs, daylightMode);
  const diag = inspectTileDiagnostics(state, tile, dl);
  const potName = tile.potId ? (POTS[tile.potId]?.name || tile.potId) : '无';
  const irrTxt = tile.irrigation?.enabled ? `开启(低于${tile.irrigation.targetMoisture}%补水)` : '未开启';

  if (!tile.plant) {
    return [
      `🟫 地块 (${coord.key}) 详情：`,
      `• 土壤湿度：${Math.round(tile.moisture)}% | 当前有效光照：${diag.effLight}`,
      `• 花盆：${potName} | 落叶：${tile.leaves} 份 | 自动灌溉：${irrTxt}`,
      `• 状态：空闲良田（发 /农场 种 草莓 ${coord.key} 即可播种）`,
    ].join('\n');
  }

  const p = tile.plant;
  const crop = CROPS[p.cropId];
  const tier = getQualityTier(p.qualityScore);
  const sellEval = calculateLivePlantPrice(p);
  return [
    `🌱 地块 (${coord.key})「${crop.name}」详情：`,
    `• 品质评级：${tier.starsText} ${tier.label}（${Math.round(p.qualityScore)}/100 · 售价倍率 ×${tier.priceMult}）`,
    `• 成长状态：${p.germinated ? `阶段 ${p.stage}/3` : `萌发中(${p.germinateProgress.toFixed(1)}/${crop.germinateHours}h)`} | 自然生长 ${p.naturalHours.toFixed(1)}h | 健康 ${Math.round(p.health)}/100`,
    `• 当前环境：湿度 ${Math.round(tile.moisture)}%（适宜 ${crop.moisture[0]}–${crop.moisture[1]}）| 光照 ${diag.effLight}（适宜 ${crop.light[0]}–${crop.light[1]}）${diag.golden ? ' ✨处于黄金沉淀带' : ''}`,
    `• 附加状态：花盆[${potName}] | 授粉充能 ${p.pollinatedCharges}/3 | 待采 ${p.harvestReadyRounds} 轮 | 落叶 ${tile.leaves} 份`,
    `• 活株报价：${sellEval.sellable ? `${sellEval.price} 猫币（/农场 卖 株 ${coord.key}）` : sellEval.reason}`,
  ].join('\n');
}

export function canTriggerAiPatrol(state, config = {}, nowMs = Date.now()) {
  if (config.autoCareMode !== 'ai-patrol' && config.autoCareMode !== 'ai-remind') {
    return { allowed: false, reason: '未开启宠物主动提醒模式' };
  }

  // 解析时段窗口 e.g. "09:00-22:00"
  const rangeStr = String(config.aiPatrolHours || '09:00-22:00').trim();
  const m = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/.exec(rangeStr);
  if (m) {
    const d = new Date(nowMs);
    const curMin = d.getHours() * 60 + d.getMinutes();
    const startMin = Number(m[1]) * 60 + Number(m[2]);
    const endMin = Number(m[3]) * 60 + Number(m[4]);
    const inWindow = startMin <= endMin
      ? (curMin >= startMin && curMin <= endMin)
      : (curMin >= startMin || curMin <= endMin);
    if (!inWindow) return { allowed: false, reason: `不在提醒时间窗 (${rangeStr}) 内` };
  }

  const today = new Date(nowMs).toISOString().slice(0, 10);
  const maxPerDay = Math.max(1, Math.min(3, Math.floor(Number(config.aiPatrolMaxPerDay) || 1)));
  const countToday = state.autoCare.aiPatrolDay === today ? (state.autoCare.aiPatrolCountToday || 0) : 0;
  if (countToday >= maxPerDay) {
    return { allowed: false, reason: `今日主动提醒已达上限 (${countToday}/${maxPerDay})` };
  }

  const minIntervalMs = 6 * 3600_000;
  if (nowMs - (state.autoCare.lastAiPatrolAt || 0) < minIntervalMs) {
    return { allowed: false, reason: '距上次主动提醒间隔不足 6 小时' };
  }

  const todo = getFarmTodoSummary(state, config.daylightMode, nowMs);
  if (!todo.hasPendingCare) {
    return { allowed: false, reason: '菜园一切健康无待办，省下本次唤醒' };
  }

  return { allowed: true, reason: '满足主人授权的宠物主动提醒条件', todo };
}

export function recordAiPatrolWake(state, nowMs = Date.now()) {
  const today = new Date(nowMs).toISOString().slice(0, 10);
  if (state.autoCare.aiPatrolDay !== today) {
    state.autoCare.aiPatrolDay = today;
    state.autoCare.aiPatrolCountToday = 0;
  }
  state.autoCare.aiPatrolCountToday += 1;
  state.autoCare.lastAiPatrolAt = nowMs;
}

export function parsePatrolTimes(raw) {
  const list = Array.isArray(raw)
    ? raw
    : String(raw ?? '').split(/[，,;\s]+/);
  const valid = [];
  for (const item of list) {
    const s = String(item || '').trim().replace('：', ':');
    const m = /^(\d{1,2}):(\d{2})$/.exec(s);
    if (!m) continue;
    const hh = Number(m[1]);
    const mm = Number(m[2]);
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59) continue;
    valid.push(`${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`);
  }
  return [...new Set(valid)].sort().slice(0, 6);
}

export function parsePatrolActions(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return {
      water: raw.water !== false,
      harvest: Boolean(raw.harvest),
      compost: Boolean(raw.compost),
    };
  }
  const s = String(raw ?? '').toLowerCase();
  const tokens = s.split(/[，,;\s]+/).filter(Boolean);
  return {
    water: tokens.includes('water') || tokens.includes('浇水') || tokens.includes('补水') || tokens.length === 0,
    harvest: tokens.includes('harvest') || tokens.includes('收获') || tokens.includes('收菜'),
    compost: tokens.includes('compost') || tokens.includes('堆肥'),
  };
}

export function updatePatrolSchedule(state, patch = {}) {
  if (!state.autoCare || typeof state.autoCare !== 'object') state.autoCare = {};
  if (patch.modeOverride !== undefined) {
    const rawM = String(patch.modeOverride || '').trim();
    if (rawM === 'off' || rawM === 'ai-patrol') {
      state.autoCare.modeOverride = rawM;
    }
  }
  if (patch.patrolTimes !== undefined) {
    state.autoCare.patrolTimes = parsePatrolTimes(patch.patrolTimes);
  }
  if (patch.patrolCondition !== undefined) {
    const c = String(patch.patrolCondition || 'on_need');
    if (['on_need', 'always', 'dry_only', 'ready_only'].includes(c)) {
      state.autoCare.patrolCondition = c;
    }
  }
  if (patch.patrolActions !== undefined) {
    state.autoCare.patrolActions = parsePatrolActions(patch.patrolActions);
  }
  if (patch.patrolReportMode !== undefined) {
    const r = String(patch.patrolReportMode || 'photo_text');
    if (['photo_text', 'persona_wake'].includes(r)) {
      state.autoCare.patrolReportMode = r;
    }
  }
  state.lastActionAt = Date.now();
  const timesTxt = (state.autoCare.patrolTimes || []).length
    ? state.autoCare.patrolTimes.join('、')
    : '未设固定时间';
  const condMap = {
    on_need: '有待照料事项才执行',
    always: '到点必巡园',
    dry_only: '仅偏干/打蔫时执行',
    ready_only: '仅熟果待收时执行',
  };
  return {
    ok: true,
    changed: true,
    shouldPhoto: false,
    skipActionLog: true,
    message: `已保存定时巡园设置：时间 [${timesTxt}] · 条件 [${condMap[state.autoCare.patrolCondition] || '有需要才执行'}]`,
  };
}

export function evaluateScheduledPatrolSlot(state, config = {}, nowMs = Date.now()) {
  const mode = config.autoCareMode === 'ai-patrol' || config.autoCareMode === 'ai-remind' ? 'ai-patrol' : 'off';
  const times = parsePatrolTimes(
    (state.autoCare?.patrolTimes && state.autoCare.patrolTimes.length > 0)
      ? state.autoCare.patrolTimes
      : config.patrolTimes,
  );
  const condition = String(state.autoCare?.patrolCondition || config.patrolCondition || 'on_need');
  const actions = state.autoCare?.patrolActions && typeof state.autoCare.patrolActions === 'object'
    ? state.autoCare.patrolActions
    : parsePatrolActions(config.patrolActions);
  const reportMode = String(state.autoCare?.patrolReportMode || config.patrolReportMode || 'photo_text');

  if (mode !== 'ai-patrol' || times.length === 0) {
    return { due: false, slotKey: '', times, condition, actions, reportMode, reason: mode !== 'ai-patrol' ? 'mode_off' : 'no_times' };
  }

  const d = new Date(nowMs);
  const dayStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const curMin = d.getHours() * 60 + d.getMinutes();

  for (const t of times) {
    const [hh, mm] = t.split(':').map(Number);
    const targetMin = hh * 60 + mm;
    if (curMin >= targetMin && curMin <= targetMin + 2) {
      const slotKey = `${dayStr}_${t}`;
      if (state.autoCare?.lastPatrolSlotKey === slotKey) {
        return { due: false, slotKey, times, condition, actions, reportMode, reason: 'already_ran_slot' };
      }
      return { due: true, slotKey, timeStr: t, times, condition, actions, reportMode };
    }
  }
  return { due: false, slotKey: '', times, condition, actions, reportMode, reason: 'not_in_slot' };
}

export function runScheduledPatrol(state, config = {}, nowMs = Date.now(), { force = false, slotKey = '', inspectOnly = false } = {}) {
  const slotInfo = evaluateScheduledPatrolSlot(state, config, nowMs);
  const condition = slotInfo.condition || 'on_need';
  const actions = inspectOnly
    ? { water: false, harvest: false, compost: false }
    : (slotInfo.actions || { water: true, harvest: false, compost: false });
  const todo = getFarmTodoSummary(state, config.daylightMode || 'realtime', nowMs);

  const hasDry = todo.dryTiles.length > 0 || todo.wiltedTiles.length > 0;
  const hasReady = todo.readyTiles.length > 0;
  const hasLeaves = todo.totalLeaves >= 3 && Boolean(state.facilities?.compost_bin?.built && state.facilities?.compost_bin?.enabled);

  let condOk = true;
  if (!force) {
    if (condition === 'dry_only') condOk = hasDry;
    else if (condition === 'ready_only') condOk = hasReady;
    else if (condition === 'on_need') condOk = todo.hasPendingCare || (actions.compost && hasLeaves);
  }

  if (slotKey) {
    state.autoCare.lastPatrolSlotKey = slotKey;
  }

  if (!condOk) {
    return {
      ok: true,
      ran: false,
      changed: Boolean(slotKey),
      didReport: false,
      reason: 'condition_not_met',
      actionsDone: [],
      reportMode: slotInfo.reportMode,
      reportText: `菜园当前状态良好，本次巡园无需操作。`,
      todo,
    };
  }

  const actionsDone = [];
  if (actions.water && hasDry) {
    const wRes = waterTiles(state, '');
    if (wRes.changed) {
      actionsDone.push(wRes.message);
      appendFarmLog(state, {
        actor: 'cat',
        source: 'ai-patrol',
        action: 'water',
        summary: `猫猫巡园：${wRes.message}`,
        nowMs,
      });
    }
  }
  if (actions.harvest && hasReady) {
    const hRes = harvestCrops(state, '', nowMs);
    if (hRes.changed) {
      actionsDone.push(hRes.message);
      appendFarmLog(state, {
        actor: 'cat',
        source: 'ai-patrol',
        action: 'harvest',
        summary: `猫猫巡园：${hRes.message}`,
        nowMs,
      });
    }
  }
  if (actions.compost && hasLeaves) {
    const cRes = compostLeavesOrPlant(state, '落叶');
    if (cRes.changed) {
      actionsDone.push(cRes.message);
      appendFarmLog(state, {
        actor: 'cat',
        source: 'ai-patrol',
        action: 'compost',
        summary: `猫猫巡园：${cRes.message}`,
        nowMs,
      });
    }
  }

  const afterTodo = getFarmTodoSummary(state, config.daylightMode || 'realtime', nowMs);
  const statusLine = [
    afterTodo.readyTiles.length ? `待收 ${afterTodo.readyTiles.length} 处` : '',
    afterTodo.dryTiles.length ? `偏干 ${afterTodo.dryTiles.length} 格` : '',
    afterTodo.wiltedTiles.length ? `打蔫 ${afterTodo.wiltedTiles.length} 格` : '',
  ].filter(Boolean).join(' · ') || '田间水光状态良好';

  if (actionsDone.length === 0) {
    appendFarmLog(state, {
      actor: 'cat',
      source: 'ai-patrol',
      action: 'patrol',
      summary: `猫猫巡视了一圈「${state.farmName}」：${statusLine}`,
      nowMs,
    });
  }

  recordAiPatrolWake(state, nowMs);

  const reportText = actionsDone.length > 0
    ? `🐾 「${state.farmName}」巡园战报：\n${actionsDone.map((a) => `• ${a}`).join('\n')}\n📌 巡后现状：${statusLine}`
    : `🐾 「${state.farmName}」巡园完毕：暂未动手改动田地。\n📌 现状：${statusLine}`;

  return {
    ok: true,
    ran: true,
    changed: true,
    didReport: true,
    actionsDone,
    reportMode: slotInfo.reportMode,
    reportText,
    todo: afterTodo,
  };
}
