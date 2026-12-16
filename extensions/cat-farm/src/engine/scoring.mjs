/**
 * 作物品质星级、菜园评级与经济估价计算 (src/engine/scoring.mjs)
 */
import { CROPS, FARM_LEVELS, QUALITY_TIERS } from '../constants.mjs';

export function getQualityTier(qualityScore = 40) {
  const q = Math.max(0, Math.min(100, Number(qualityScore) || 0));
  for (const tier of QUALITY_TIERS) {
    if (q >= tier.min && q <= tier.max) return tier;
  }
  return QUALITY_TIERS[0];
}

export function calculatePlantRating(plant) {
  if (!plant || !plant.germinated) return 0;
  const ageFactor = 0.25 + 0.75 * Math.min((Number(plant.ageHours) || 0) / 24, 1);
  const q = Math.max(20, Math.min(100, Number(plant.qualityScore) || 40));
  const qualityMult = 0.8 + 1.3 * Math.pow(q / 100, 2);
  const stage = Math.max(0, Math.min(3, Number(plant.stage) || 0));
  const health = Math.max(10, Math.min(100, Number(plant.health) || 100));
  return (stage + 1) * (health / 10) * ageFactor * qualityMult;
}

export function calculateFarmRating(state) {
  const bySpecies = new Map();
  for (const tile of Object.values(state.tiles || {})) {
    if (!tile?.unlocked || !tile.plant || !tile.plant.germinated) continue;
    const score = calculatePlantRating(tile.plant);
    if (!bySpecies.has(tile.plant.cropId)) bySpecies.set(tile.plant.cropId, []);
    bySpecies.get(tile.plant.cropId).push(score);
  }

  let baseTotal = 0;
  for (const list of bySpecies.values()) {
    list.sort((a, b) => b - a);
    if (list[0]) baseTotal += list[0] * 1.0;
    if (list[1]) baseTotal += list[1] * 0.5;
    // 第 3 株起同种不重复计分，鼓励 4x4 精巧多样化配置
  }

  const finalRating = baseTotal <= 200
    ? Math.round(baseTotal)
    : Math.round(200 + 200 * Math.log(baseTotal / 200));

  return {
    baseRating: Number(baseTotal.toFixed(2)),
    rating: finalRating,
  };
}

export function getNextLevelInfo(state) {
  const curLv = Math.max(1, Math.min(4, Number(state.level) || 1));
  if (curLv >= 4) return null;
  return FARM_LEVELS[curLv + 1] || null;
}

export function calculateLivePlantPrice(plant) {
  if (!plant || !plant.germinated) return { sellable: false, price: 0, reason: '种子尚未萌发' };
  const crop = CROPS[plant.cropId];
  if (!crop) return { sellable: false, price: 0, reason: '未知作物品种' };
  if ((plant.naturalHours || 0) < 6) {
    return { sellable: false, price: 0, reason: `需自然生长 ≥ 6h（当前 ${plant.naturalHours.toFixed(1)}h）` };
  }
  if ((plant.health || 0) < 40) {
    return { sellable: false, price: 0, reason: `需健康 ≥ 40（当前 ${Math.round(plant.health)}）` };
  }
  const tier = getQualityTier(plant.qualityScore);
  const growthFactor = Math.min(2, 1 + (plant.naturalHours - 6) / 42);
  const price = Math.floor(crop.liveBasePrice * growthFactor * (plant.health / 100) * tier.priceMult);
  return { sellable: true, price: Math.max(1, price), tier };
}

export function calculateFruitUnitPrice(cropId, star = 1) {
  const crop = CROPS[cropId];
  if (!crop || !crop.fruitPrice) return 0;
  const tier = QUALITY_TIERS.find((t) => t.star === star) || QUALITY_TIERS[0];
  return Math.max(1, Math.round(crop.fruitPrice * tier.priceMult));
}

export function calculateBasketSummary(basket = {}) {
  let totalCount = 0;
  let totalValue = 0;
  const items = [];
  for (const entry of Object.values(basket)) {
    if (!entry || entry.count <= 0) continue;
    const crop = CROPS[entry.cropId];
    if (!crop) continue;
    const unitPrice = calculateFruitUnitPrice(entry.cropId, entry.star);
    const subtotal = unitPrice * entry.count;
    totalCount += entry.count;
    totalValue += subtotal;
    items.push({
      cropId: entry.cropId,
      cropName: crop.name,
      fruitName: crop.fruitName,
      star: entry.star,
      count: entry.count,
      unitPrice,
      subtotal,
    });
  }
  items.sort((a, b) => b.subtotal - a.subtotal || b.star - a.star);
  return { totalCount, totalValue, items };
}
