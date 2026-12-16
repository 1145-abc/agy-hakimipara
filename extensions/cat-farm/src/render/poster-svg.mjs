/**
 * 760x920 高清卡通农场实拍 SVG 海报生成器 (src/render/poster-svg.mjs)
 */
import { CROPS, FARM_LEVELS, GRID_COLS, GRID_ROWS, MAX_TILES, POTS } from '../constants.mjs';
import { getNextTileUnlockCost } from '../engine/actions.mjs';
import { calculateBasketSummary, calculateFarmRating, getNextLevelInfo, getQualityTier } from '../engine/scoring.mjs';
import { computeDaylight, inspectTileDiagnostics } from '../engine/simulation.mjs';
import { coordKey, countUnlockedTiles, isAdjacentToUnlocked } from '../engine/state.mjs';

export function escapeXml(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderCropGraphic(cx, cy, plant, crop, wilted) {
  const pal = crop.palette || { main: '#22C55E', accent: '#15803D', bloom: '#FB7185' };
  const opacity = wilted ? '0.68' : '1';
  if (!plant.germinated) {
    return `
      <g opacity="${opacity}">
        <ellipse cx="${cx}" cy="${cy + 18}" rx="20" ry="7" fill="#78350F" opacity="0.45"/>
        <ellipse cx="${cx - 5}" cy="${cy + 14}" rx="5" ry="3.5" fill="#D97706"/>
        <ellipse cx="${cx + 6}" cy="${cy + 15}" rx="4.5" ry="3" fill="#B45309"/>
      </g>`;
  }

  const stage = plant.stage || 0;
  if (stage === 0) {
    return `
      <g opacity="${opacity}">
        <path d="M ${cx} ${cy + 20} Q ${cx} ${cy + 2} ${cx - 2} ${cy - 4}" stroke="${pal.accent}" stroke-width="3.5" fill="none" stroke-linecap="round"/>
        <ellipse cx="${cx - 9}" cy="${cy - 4}" rx="9" ry="5" transform="rotate(-25 ${cx - 9} ${cy - 4})" fill="${pal.main}"/>
        <ellipse cx="${cx + 7}" cy="${cy - 2}" rx="8" ry="4.5" transform="rotate(22 ${cx + 7} ${cy - 2})" fill="${pal.main}"/>
      </g>`;
  }

  if (stage === 1) {
    return `
      <g opacity="${opacity}">
        <path d="M ${cx} ${cy + 20} Q ${cx - 2} ${cy} ${cx} ${cy - 14}" stroke="${pal.accent}" stroke-width="4" fill="none" stroke-linecap="round"/>
        <ellipse cx="${cx - 14}" cy="${cy + 2}" rx="12" ry="6.5" transform="rotate(-28 ${cx - 14} ${cy + 2})" fill="${pal.main}"/>
        <ellipse cx="${cx + 14}" cy="${cy + 1}" rx="12" ry="6.5" transform="rotate(28 ${cx + 14} ${cy + 1})" fill="${pal.main}"/>
        <ellipse cx="${cx - 9}" cy="${cy - 12}" rx="10" ry="5.5" transform="rotate(-18 ${cx - 9} ${cy - 12})" fill="${pal.main}"/>
        <ellipse cx="${cx + 9}" cy="${cy - 13}" rx="10" ry="5.5" transform="rotate(18 ${cx + 9} ${cy - 13})" fill="${pal.main}"/>
      </g>`;
  }

  if (stage === 2) {
    return `
      <g opacity="${opacity}">
        <ellipse cx="${cx}" cy="${cy + 6}" rx="28" ry="18" fill="${pal.accent}" opacity="0.22"/>
        <path d="M ${cx} ${cy + 20} Q ${cx} ${cy - 4} ${cx} ${cy - 20}" stroke="${pal.accent}" stroke-width="4.5" fill="none" stroke-linecap="round"/>
        <ellipse cx="${cx - 17}" cy="${cy + 5}" rx="14" ry="7.5" transform="rotate(-24 ${cx - 17} ${cy + 5})" fill="${pal.main}"/>
        <ellipse cx="${cx + 17}" cy="${cy + 5}" rx="14" ry="7.5" transform="rotate(24 ${cx + 17} ${cy + 5})" fill="${pal.main}"/>
        <ellipse cx="${cx - 12}" cy="${cy - 10}" rx="12" ry="6.5" transform="rotate(-15 ${cx - 12} ${cy - 10})" fill="${pal.main}"/>
        <ellipse cx="${cx + 12}" cy="${cy - 10}" rx="12" ry="6.5" transform="rotate(15 ${cx + 12} ${cy - 10})" fill="${pal.main}"/>
        <circle cx="${cx}" cy="${cy - 20}" r="6" fill="${pal.bloom}" stroke="${pal.accent}" stroke-width="1.5"/>
        <circle cx="${cx - 11}" cy="${cy - 5}" r="4" fill="${pal.bloom}" opacity="0.85"/>
      </g>`;
  }

  // Stage 3: 盛花 / 硕果特写
  if (crop.id === 'sunflower') {
    return `
      <g opacity="${opacity}">
        <path d="M ${cx} ${cy + 22} L ${cx} ${cy - 8}" stroke="#15803D" stroke-width="5" stroke-linecap="round"/>
        <ellipse cx="${cx - 14}" cy="${cy + 8}" rx="12" ry="6" transform="rotate(-25 ${cx - 14} ${cy + 8})" fill="#22C55E"/>
        <ellipse cx="${cx + 14}" cy="${cy + 10}" rx="12" ry="6" transform="rotate(25 ${cx + 14} ${cy + 10})" fill="#22C55E"/>
        <circle cx="${cx}" cy="${cy - 16}" r="18" fill="#FACC15" stroke="#EA580C" stroke-width="2"/>
        <circle cx="${cx}" cy="${cy - 16}" r="10" fill="#78350F"/>
      </g>`;
  }

  if (crop.id === 'wheat') {
    return `
      <g opacity="${opacity}">
        <path d="M ${cx - 10} ${cy + 22} Q ${cx - 14} ${cy - 2} ${cx - 18} ${cy - 20}" stroke="#CA8A04" stroke-width="3" fill="none"/>
        <path d="M ${cx} ${cy + 22} Q ${cx} ${cy - 4} ${cx} ${cy - 25}" stroke="#CA8A04" stroke-width="3.5" fill="none"/>
        <path d="M ${cx + 10} ${cy + 22} Q ${cx + 14} ${cy - 2} ${cx + 18} ${cy - 20}" stroke="#CA8A04" stroke-width="3" fill="none"/>
        <ellipse cx="${cx - 17}" cy="${cy - 14}" rx="5" ry="10" transform="rotate(-15 ${cx - 17} ${cy - 14})" fill="#FACC15"/>
        <ellipse cx="${cx}" cy="${cy - 18}" rx="6" ry="12" fill="#FDE047" stroke="#CA8A04" stroke-width="1"/>
        <ellipse cx="${cx + 17}" cy="${cy - 14}" rx="5" ry="10" transform="rotate(15 ${cx + 17} ${cy - 14})" fill="#FACC15"/>
      </g>`;
  }

  if (crop.id === 'starlily') {
    return `
      <g opacity="${opacity}">
        <path d="M ${cx} ${cy + 22} Q ${cx - 4} ${cy} ${cx + 2} ${cy - 22}" stroke="#16A34A" stroke-width="4" fill="none"/>
        <ellipse cx="${cx - 14}" cy="${cy + 9}" rx="12" ry="5.5" transform="rotate(-30 ${cx - 14} ${cy + 9})" fill="#22C55E"/>
        <ellipse cx="${cx + 13}" cy="${cy + 10}" rx="12" ry="5.5" transform="rotate(28 ${cx + 13} ${cy + 10})" fill="#22C55E"/>
        <circle cx="${cx - 10}" cy="${cy - 10}" r="8" fill="#818CF8"/>
        <circle cx="${cx + 8}" cy="${cy - 18}" r="9" fill="#6366F1"/>
        <circle cx="${cx + 2}" cy="${cy - 4}" r="7" fill="#A5B4FC"/>
        <circle cx="${cx + 8}" cy="${cy - 18}" r="3.5" fill="#FDE047"/>
      </g>`;
  }

  if (crop.id === 'moss') {
    return `
      <g opacity="${opacity}">
        <ellipse cx="${cx - 12}" cy="${cy + 12}" rx="16" ry="10" fill="#15803D"/>
        <ellipse cx="${cx + 12}" cy="${cy + 13}" rx="15" ry="9" fill="#16A34A"/>
        <ellipse cx="${cx}" cy="${cy + 6}" rx="18" ry="11" fill="#22C55E"/>
        <circle cx="${cx - 6}" cy="${cy + 3}" r="2.5" fill="#BBF7D0"/>
        <circle cx="${cx + 8}" cy="${cy + 5}" r="2" fill="#BBF7D0"/>
      </g>`;
  }

  if (crop.category === 'flower') {
    return `
      <g opacity="${opacity}">
        <path d="M ${cx} ${cy + 22} L ${cx} ${cy - 8}" stroke="${pal.accent}" stroke-width="4"/>
        <ellipse cx="${cx - 13}" cy="${cy + 8}" rx="11" ry="5.5" transform="rotate(-24 ${cx - 13} ${cy + 8})" fill="${pal.main}"/>
        <ellipse cx="${cx + 13}" cy="${cy + 8}" rx="11" ry="5.5" transform="rotate(24 ${cx + 13} ${cy + 8})" fill="${pal.main}"/>
        <circle cx="${cx - 9}" cy="${cy - 14}" r="7" fill="${pal.bloom}" stroke="${pal.accent}" stroke-width="1"/>
        <circle cx="${cx + 9}" cy="${cy - 14}" r="7" fill="${pal.bloom}" stroke="${pal.accent}" stroke-width="1"/>
        <circle cx="${cx}" cy="${cy - 22}" r="7.5" fill="${pal.bloom}" stroke="${pal.accent}" stroke-width="1"/>
        <circle cx="${cx}" cy="${cy - 7}" r="7" fill="${pal.bloom}" stroke="${pal.accent}" stroke-width="1"/>
        <circle cx="${cx}" cy="${cy - 14}" r="5" fill="#FACC15"/>
      </g>`;
  }

  // 通用果蔬与特色草本满级形态
  return `
    <g opacity="${opacity}">
      <ellipse cx="${cx}" cy="${cy + 4}" rx="28" ry="19" fill="${pal.main}"/>
      <ellipse cx="${cx - 13}" cy="${cy - 6}" rx="15" ry="12" fill="${pal.accent}"/>
      <ellipse cx="${cx + 13}" cy="${cy - 5}" rx="15" ry="12" fill="${pal.main}"/>
      <circle cx="${cx - 11}" cy="${cy - 6}" r="6.5" fill="${pal.bloom}" stroke="#FFFFFF" stroke-width="1.2"/>
      <circle cx="${cx + 11}" cy="${cy - 2}" r="7" fill="${pal.bloom}" stroke="#FFFFFF" stroke-width="1.2"/>
      <circle cx="${cx}" cy="${cy + 9}" r="6.5" fill="${pal.bloom}" stroke="#FFFFFF" stroke-width="1.2"/>
    </g>`;
}

export function buildFarmPosterSvg(state, config = {}, nowMs = Date.now(), fontFamily = 'Microsoft YaHei, Noto Sans SC, SimHei, sans-serif', systemMood = null) {
  const dl = computeDaylight(nowMs, config.daylightMode || 'realtime');
  const { rating } = calculateFarmRating(state);
  const nextLv = getNextLevelInfo(state);
  const lvSpec = FARM_LEVELS[state.level] || FARM_LEVELS[1];
  const unlockedCount = countUnlockedTiles(state);
  const nextUnlockCost = getNextTileUnlockCost(state);
  const basket = calculateBasketSummary(state.basket);

  const bgTop = dl.isDay ? '#E0F2FE' : '#1E1B4B';
  const bgBottom = dl.isDay ? '#FEF9C3' : '#312E81';
  const cardBg = dl.isDay ? '#FFFBEB' : '#1E293B';
  const textMain = dl.isDay ? '#1E293B' : '#F8FAFC';
  const textSub = dl.isDay ? '#64748B' : '#CBD5E1';

  const autoModeLabels = {
    off: '纯手动 · 0 Token',
    'ai-patrol': '宠物主动提醒 · 限频',
  };
  const autoBadge = autoModeLabels[config.autoCareMode || 'off'] || '纯手动 · 0 Token';
  const timeStr = new Date(nowMs).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });

  const tileSize = 114;
  const gapX = 22;
  const gapY = 16;
  const gridOriginX = 151;
  const gridOriginY = 122;

  const tilesSvg = [];
  for (let y = 1; y <= GRID_ROWS; y += 1) {
    for (let x = 1; x <= GRID_COLS; x += 1) {
      const k = coordKey(x, y);
      const tile = state.tiles[k];
      const tx = gridOriginX + (x - 1) * (tileSize + gapX);
      const ty = gridOriginY + (y - 1) * (tileSize + gapY);
      const cx = tx + tileSize / 2;
      const cy = ty + tileSize / 2 + 6;
      const coordLbl = `${y}行${x}列`;

      if (!tile.unlocked) {
        const adj = isAdjacentToUnlocked(state, x, y);
        const canAffordSlot = unlockedCount < lvSpec.maxUnlockedTiles;
        const highlight = adj && canAffordSlot;
        tilesSvg.push(`
          <g>
            <rect x="${tx}" y="${ty}" width="${tileSize}" height="${tileSize}" rx="14"
              fill="${highlight ? '#ECFDF5' : '#E2E8F0'}"
              stroke="${highlight ? '#F59E0B' : '#94A3B8'}"
              stroke-width="${highlight ? '2' : '1.2'}"
              stroke-dasharray="${highlight ? '6 3' : '4 4'}" opacity="0.92"/>
            <text x="${tx + 7}" y="${ty + 17}" font-size="9.5" font-weight="700" fill="${highlight ? '#15803D' : '#475569'}">${coordLbl}</text>
            <path d="M ${cx - 12} ${cy + 6} Q ${cx - 8} ${cy - 8} ${cx - 5} ${cy + 6} M ${cx} ${cy + 6} Q ${cx + 2} ${cy - 10} ${cx + 5} ${cy + 6} M ${cx + 8} ${cy + 6} Q ${cx + 12} ${cy - 4} ${cx + 15} ${cy + 6}"
              stroke="${highlight ? '#22C55E' : '#94A3B8'}" stroke-width="2.2" fill="none" stroke-linecap="round"/>
            <rect x="${cx - 38}" y="${cy + 13}" width="76" height="19" rx="7" fill="${highlight ? '#FEF3C7' : '#FFFFFF'}" stroke="${highlight ? '#D97706' : '#CBD5E1'}" stroke-width="1"/>
            <text x="${cx}" y="${cy + 26}" text-anchor="middle" font-size="9.5" font-weight="700" fill="${highlight ? '#B45309' : '#64748B'}">${highlight && nextUnlockCost ? `开垦 ${nextUnlockCost}币` : (canAffordSlot ? '待相邻' : `Lv.${Math.min(4, state.level + 1)}`)}</text>
          </g>`);
        continue;
      }

      // 已开垦土地
      const moist = tile.moisture;
      const isDrySoil = moist < 32;
      const soilFill = isDrySoil ? '#FDE68A' : (moist > 76 ? '#92400E' : '#D97706');
      const soilInner = isDrySoil ? '#FEF3C7' : (moist > 76 ? '#78350F' : '#B45309');
      const coordTextColor = isDrySoil ? '#78350F' : '#FEF3C7';
      const pot = tile.potId ? POTS[tile.potId] : null;
      const p = tile.plant;
      const crop = p ? CROPS[p.cropId] : null;
      const tier = p ? getQualityTier(p.qualityScore) : null;
      const diag = inspectTileDiagnostics(state, tile, dl);

      let inner = '';
      if (pot) {
        inner += `
          <g>
            <polygon points="${cx - 20},${cy + 14} ${cx + 20},${cy + 14} ${cx + 15},${cy + 28} ${cx - 15},${cy + 28}" fill="${pot.color}" stroke="#451A03" stroke-width="1.2"/>
            <rect x="${cx - 23}" y="${cy + 9}" width="46" height="6" rx="3" fill="${pot.color}" stroke="#451A03" stroke-width="1.2"/>
          </g>`;
      }

      if (p && crop) {
        inner += `<g transform="translate(${cx}, ${cy - (pot ? 4 : 0)}) scale(0.76) translate(${-cx}, ${-(cy - (pot ? 4 : 0))})">${renderCropGraphic(cx, cy - (pot ? 4 : 0), p, crop, p.wilted)}</g>`;
        const labelTxt = `${crop.name}${p.germinated ? '' : '(芽)'}`;
        inner += `
          <rect x="${tx + 7}" y="${ty + tileSize - 22}" width="${tileSize - 14}" height="17" rx="6" fill="#FFFFFF" opacity="0.93"/>
          <text x="${cx}" y="${ty + tileSize - 9.5}" text-anchor="middle" font-size="10" font-weight="700" fill="#1E293B">${escapeXml(labelTxt)}</text>`;

        inner += `
          <rect x="${tx + tileSize - 46}" y="${ty + 6}" width="40" height="15" rx="7" fill="${tier.bg}" stroke="${tier.border}" stroke-width="1.2"/>
          <text x="${tx + tileSize - 26}" y="${ty + 17}" text-anchor="middle" font-size="9" font-weight="800" fill="${tier.color}">${tier.starsText}</text>`;

        if (p.harvestReadyRounds > 0) {
          inner += `
            <rect x="${tx + 6}" y="${ty + 22}" width="38" height="15" rx="7" fill="#FEF08A" stroke="#EA580C" stroke-width="1.2"/>
            <text x="${tx + 25}" y="${ty + 33}" text-anchor="middle" font-size="9" font-weight="800" fill="#C2410C">收×${p.harvestReadyRounds}</text>`;
        } else if (p.wilted) {
          inner += `
            <rect x="${tx + 6}" y="${ty + 22}" width="32" height="15" rx="7" fill="#FEE2E2" stroke="#EF4444" stroke-width="1.2"/>
            <text x="${tx + 22}" y="${ty + 33}" text-anchor="middle" font-size="9" font-weight="800" fill="#B91C1C">打蔫</text>`;
        } else if (diag.issues?.includes('偏干')) {
          inner += `
            <rect x="${tx + 6}" y="${ty + 22}" width="32" height="15" rx="7" fill="#E0F2FE" stroke="#0284C7" stroke-width="1.2"/>
            <text x="${tx + 22}" y="${ty + 33}" text-anchor="middle" font-size="9" font-weight="800" fill="#0369A1">偏干</text>`;
        }
      } else {
        inner += `<text x="${cx}" y="${cy + 3}" text-anchor="middle" font-size="10" font-weight="600" fill="#FEF3C7" opacity="0.85">空闲</text>`;
      }

      const leafBadge = tile.leaves >= 3
        ? `<circle cx="${tx + tileSize - 13}" cy="${ty + 32}" r="6.5" fill="#D97706" stroke="#FEF3C7" stroke-width="1"/><text x="${tx + tileSize - 13}" y="${ty + 35}" text-anchor="middle" font-size="8.5" font-weight="700" fill="#FFFFFF">${tile.leaves}</text>`
        : '';
      const irrBadge = tile.irrigation?.enabled
        ? `<circle cx="${tx + 14}" cy="${ty + 66}" r="6" fill="#0EA5E9" stroke="#FFFFFF" stroke-width="1"/><text x="${tx + 14}" y="${ty + 69}" text-anchor="middle" font-size="8" font-weight="800" fill="#FFFFFF">滴</text>`
        : '';

      tilesSvg.push(`
        <g>
          <rect x="${tx}" y="${ty}" width="${tileSize}" height="${tileSize}" rx="14" fill="${soilFill}" stroke="${tier?.star === 5 ? '#F59E0B' : '#92400E'}" stroke-width="${tier?.star === 5 ? '3' : '1.6'}"/>
          <rect x="${tx + 6}" y="${ty + 6}" width="${tileSize - 12}" height="${tileSize - 12}" rx="10" fill="${soilInner}" opacity="0.48"/>
          <text x="${tx + 7}" y="${ty + 17}" font-size="8.5" font-weight="700" fill="${coordTextColor}">${coordLbl} ${Math.round(moist)}%</text>
          ${inner}
          ${leafBadge}
          ${irrBadge}
        </g>`);
    }
  }

  const upgradePct = nextLv ? Math.min(100, Math.round((Math.max(rating, state.peakRating) / nextLv.requiredRating) * 100)) : 100;
  const upgradeText = nextLv
    ? `评级 ${rating}/${nextLv.requiredRating} (升Lv.${nextLv.level})`
    : `评级 ${rating} · 已满级`;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="760" viewBox="0 0 960 760">
  <defs>
    <linearGradient id="skyGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${bgTop}"/>
      <stop offset="100%" stop-color="${bgBottom}"/>
    </linearGradient>
    <filter id="cardShadow" x="-5%" y="-5%" width="110%" height="110%">
      <feDropShadow dx="0" dy="6" stdDeviation="8" flood-color="#0F172A" flood-opacity="0.12"/>
    </filter>
  </defs>

  <rect width="960" height="760" fill="url(#skyGrad)"/>

  <!-- 主卡片背景 -->
  <rect x="24" y="20" width="912" height="720" rx="26" fill="${cardBg}" filter="url(#cardShadow)"/>

  <!-- 顶部标题招牌 -->
  <rect x="42" y="34" width="876" height="68" rx="18" fill="${dl.isDay ? '#FEF3C7' : '#334155'}" stroke="${dl.isDay ? '#F59E0B' : '#6366F1'}" stroke-width="2"/>
  <text x="64" y="67" font-family="${escapeXml(fontFamily)}" font-size="23" font-weight="800" fill="${textMain}">${escapeXml(state.farmName)}</text>
  <text x="64" y="90" font-family="${escapeXml(fontFamily)}" font-size="12.5" font-weight="600" fill="${textSub}">Lv.${state.level} ${escapeXml(lvSpec.name)} · 已开垦 ${unlockedCount}/${MAX_TILES} 格 · ${escapeXml(dl.label)} 光照 ${dl.light}</text>

  <!-- 昼夜太阳/月亮角标 -->
  <circle cx="880" cy="68" r="21" fill="${dl.isDay ? '#FACC15' : '#A5B4FC'}" stroke="${dl.isDay ? '#EA580C' : '#E0E7FF'}" stroke-width="2"/>
  <text x="880" y="72.5" text-anchor="middle" font-family="${escapeXml(fontFamily)}" font-size="12.5" font-weight="800" fill="${dl.isDay ? '#9A3412' : '#1E1B4B'}">${dl.isDay ? '晴昼' : '星夜'}</text>

  <!-- 4x5 户外花园网格 -->
  <g font-family="${escapeXml(fontFamily)}">
    ${tilesSvg.join('\n')}
  </g>

  <!-- 底部纯农场状态面板 -->
  <rect x="42" y="654" width="876" height="74" rx="18" fill="${dl.isDay ? '#F8FAFC' : '#0F172A'}" stroke="${dl.isDay ? '#E2E8F0' : '#475569'}" stroke-width="1.5"/>
  <g font-family="${escapeXml(fontFamily)}">
    <text x="62" y="682" font-size="15" font-weight="800" fill="${textMain}">猫币 ${state.coins}   ·   肥料 ${state.fertilizer}   ·   果篮 ${basket.totalCount}件(约${basket.totalValue}币)</text>
    <text x="62" y="704" font-size="12.5" font-weight="600" fill="${textSub}">${escapeXml(upgradeText)}</text>

    <!-- 评级进度条 -->
    <rect x="290" y="695" width="290" height="10" rx="5" fill="#E2E8F0"/>
    <rect x="290" y="695" width="${Math.max(8, Math.round(290 * upgradePct / 100))}" height="10" rx="5" fill="#10B981"/>

    <!-- 自动打理徽章与时间戳 -->
    <rect x="610" y="690" width="150" height="22" rx="11" fill="#DBEAFE"/>
    <text x="685" y="705" text-anchor="middle" font-size="11.5" font-weight="700" fill="#1D4ED8">${escapeXml(autoBadge)}</text>
    <text x="898" y="705" text-anchor="end" font-size="11.5" font-weight="600" fill="${textSub}">拍于 ${escapeXml(timeStr)}</text>
  </g>
</svg>`;
}
