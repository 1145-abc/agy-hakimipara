/**
 * 猫猫农场可互动 Web UI 前端交互脚本 (src/web/ui-client.js)
 * PVZ 户外花园 5x6 + 右侧资源功能坞与常驻地块详情 + 购买/出售分栏货架 + 5s 自动消隐提示条
 */
(() => {
  const BOOT = window.__CAT_FARM_BOOT__ || {};
  const API_TOKEN = BOOT.token ?? window.__CAT_FARM_TOKEN__ ?? '';
  const BRIDGE_MODE = BOOT.bridgeMode === 'postMessage' ? 'postMessage' : 'http';
  const STANDALONE_URL = String(BOOT.standaloneUrl || '');

  let ASSETS_MAP = {};
  let DATA = null;
  let selectedKey = '1,1';
  let openPanel = '';
  let shopTab = 'buy';
  let logFilter = 'all';
  let selectedLogIds = new Set();
  let transplantFrom = '';
  let editingName = false;
  let nameDraft = '';
  let noteDraft = '';
  let qqDraft = '';
  let posterUrl = '';
  let posterLoading = false;
  let noticeState = { msg: '', err: false };
  let toastTimer = null;
  let reqSeq = 0;
  const pendingHostCalls = new Map();
  let cropFontSize = (() => {
    try {
      const n = Number(window.localStorage?.getItem('cf_crop_font_px'));
      if (Number.isFinite(n) && n >= 10 && n <= 18) return Math.round(n);
    } catch {}
    return 13;
  })();

  function esc(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtCoord(x, y) {
    return `${y}行${x}列`;
  }

  function fmtKey(key) {
    const m = /^(\d+),(\d+)$/.exec(String(key || '').trim());
    return m ? `${m[2]}行${m[1]}列` : String(key || '');
  }

  function hideNoticeDom() {
    const slot = document.getElementById('noticeSlot');
    if (slot && !transplantFrom) {
      slot.classList.add('is-hidden');
    }
  }

  function renderNoticeSlot() {
    const slot = document.getElementById('noticeSlot');
    if (!slot) return;
    if (transplantFrom) {
      slot.className = 'notice-slot is-ok';
      slot.innerHTML = `<span class="notice-slot-text">🌱 请点击左侧空闲已开垦地块作为 ${esc(fmtKey(transplantFrom))} 的移栽目标</span><button type="button" class="small" style="pointer-events:auto" data-ui-cmd="cancel-transplant">取消移栽</button>`;
      return;
    }
    if (noticeState.msg) {
      slot.className = `notice-slot ${noticeState.err ? 'is-err' : 'is-ok'}`;
      slot.innerHTML = `<span class="notice-slot-text">${noticeState.err ? '⚠️ ' : '🐾 '}${esc(noticeState.msg)}</span>`;
      return;
    }
    slot.className = 'notice-slot is-hidden';
    slot.innerHTML = '';
  }

  function showToast(msg, isErr) {
    noticeState = { msg: String(msg || ''), err: Boolean(isErr) };
    renderNoticeSlot();
    clearTimeout(toastTimer);
    if (noticeState.msg && !transplantFrom) {
      toastTimer = setTimeout(() => {
        noticeState = { msg: '', err: false };
        toastTimer = null;
        hideNoticeDom();
      }, 5000);
    }
    const el = document.getElementById('toast');
    if (el) el.classList.remove('show');
  }

  async function apiGet(path) {
    const r = await fetch(path, { headers: { 'X-CatFarm-Token': API_TOKEN } });
    const j = await r.json();
    if (!r.ok || !j.ok) throw new Error(j.error || ('HTTP ' + r.status));
    return j;
  }

  async function apiPost(path, body) {
    const r = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CatFarm-Token': API_TOKEN },
      body: JSON.stringify(body || {}),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
    return j;
  }

  if (BRIDGE_MODE === 'postMessage') {
    window.addEventListener('message', (ev) => {
      const d = ev?.data;
      if (!d || typeof d !== 'object') return;
      if (d.type === 'hakimi-ext-result' && d.reqId && pendingHostCalls.has(d.reqId)) {
        const entry = pendingHostCalls.get(d.reqId);
        pendingHostCalls.delete(d.reqId);
        clearTimeout(entry.timer);
        if (d.ok) entry.resolve(d.result);
        else entry.reject(new Error(d.error || '宿主调用失败'));
      }
    });
  }

  function callHostAction(action, payload) {
    return new Promise((resolve, reject) => {
      reqSeq += 1;
      const reqId = `cf-${Date.now()}-${reqSeq}`;
      const timer = setTimeout(() => {
        if (!pendingHostCalls.has(reqId)) return;
        pendingHostCalls.delete(reqId);
        reject(new Error('宿主通道响应超时'));
      }, 12000);
      pendingHostCalls.set(reqId, { resolve, reject, timer });
      window.parent.postMessage({
        type: 'hakimi-ext-action',
        reqId,
        action,
        payload: payload || {},
      }, '*');
    });
  }

  function assetUrl(name) {
    const clean = String(name || '').replace(/\.webp$/i, '');
    if (ASSETS_MAP && ASSETS_MAP[clean]) return ASSETS_MAP[clean];
    return BRIDGE_MODE === 'postMessage' ? '' : `/assets/${clean}.webp`;
  }

  async function ensureAssets() {
    if (BRIDGE_MODE !== 'postMessage' || Object.keys(ASSETS_MAP).length > 0) return;
    try {
      const r = await callHostAction('uiAssets');
      if (r?.assets && typeof r.assets === 'object') {
        ASSETS_MAP = r.assets;
        if (DATA) renderAll();
      }
    } catch {}
  }

  async function loadPoster() {
    if (BRIDGE_MODE !== 'postMessage') return;
    posterLoading = true;
    renderTabBody();
    try {
      const r = await callHostAction('uiPoster');
      if (r?.dataUrl) posterUrl = r.dataUrl;
      else if (r?.error) showToast(r.error, true);
    } catch (err) {
      showToast(err?.message || '生成海报失败', true);
    } finally {
      posterLoading = false;
      if (openPanel === 'poster') renderTabBody();
    }
  }

  async function doAction(type, payload) {
    try {
      const body = Object.assign({ type }, payload || {});
      const res = BRIDGE_MODE === 'postMessage'
        ? await callHostAction('uiAction', body)
        : await apiPost('/api/action', body);
      if (res?.statePayload) DATA = res.statePayload;
      renderAll();
      if (openPanel === 'poster' && BRIDGE_MODE === 'postMessage') void loadPoster();
      if (res?.message) showToast(res.message, !res.ok);
    } catch (err) {
      showToast(err?.message || '操作失败', true);
    }
  }

  async function refreshState(quiet) {
    try {
      DATA = BRIDGE_MODE === 'postMessage'
        ? await callHostAction('uiState')
        : await apiGet('/api/state');
      if (DATA?.state?.tiles && !DATA.state.tiles[selectedKey]) selectedKey = '1,1';
      renderAll();
      if (!quiet) showToast('农场状态已刷新');
    } catch (err) {
      if (!quiet) showToast(err?.message || '状态获取失败', true);
    }
  }

  function getTier(q) {
    const tiers = DATA.catalog.qualityTiers || [];
    return tiers.find((t) => q >= t.min && q <= t.max) || tiers[0] || { star: 1, starsText: '★', label: '普通', priceMult: 1, color: '#94a3b8' };
  }

  function evalLivePlant(plant, crops) {
    if (!plant || !plant.germinated) return { sellable: false, price: 0, reason: '未萌发' };
    const crop = crops?.[plant.cropId];
    if (!crop) return { sellable: false, price: 0, reason: '未知' };
    if ((plant.naturalHours || 0) < 6) return { sellable: false, price: 0, reason: `需自然≥6h(当前${Number(plant.naturalHours || 0).toFixed(1)}h)` };
    if ((plant.health || 0) < 40) return { sellable: false, price: 0, reason: `需健康≥40(当前${Math.round(plant.health || 0)})` };
    const tier = getTier(plant.qualityScore);
    const growthFactor = Math.min(2, 1 + (plant.naturalHours - 6) / 42);
    const price = Math.max(1, Math.floor(crop.liveBasePrice * growthFactor * (plant.health / 100) * (tier.priceMult || 1)));
    return { sellable: true, price, tier };
  }

  function isAdjacentUnlocked(x, y) {
    const t = DATA.state.tiles;
    return [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]].some(([nx, ny]) => Boolean(t[`${nx},${ny}`]?.unlocked));
  }

  function renderSelectedTileDetail(lvSpec) {
    const s = DATA.state;
    const t = s.tiles[selectedKey] || s.tiles['1,1'];
    if (!t) return { title: '🌱 地块详情', badge: '', body: '' };
    const cLbl = fmtCoord(t.x, t.y);
    let badge = '';
    let body = '';

    if (!t.unlocked) {
      const adj = isAdjacentUnlocked(t.x, t.y);
      const canSlot = DATA.unlockedCount < lvSpec.maxUnlockedTiles;
      badge = adj && canSlot ? '<span class="pill gold">可开垦</span>' : '<span class="pill">未开垦</span>';
      body = `
        <div class="subbox">
          <div class="between"><strong>🌿 未开垦草地 (${cLbl})</strong><span class="meta">已开垦 ${DATA.unlockedCount}/${lvSpec.maxUnlockedTiles} 格</span></div>
          <div class="meta">农场升级只解锁格数上限，需与已开垦地块正交相邻逐格开垦。</div>
          ${adj && canSlot && DATA.nextTileCost
            ? `<div class="row"><button type="button" class="primary" data-act="unlock" data-coord="${t.key}">⛏️ 花费 ${DATA.nextTileCost} 猫币开垦此地块</button></div>`
            : `<div class="meta">${!canSlot ? '当前等级格数已达上限，请提升菜园评级后在顶部升级农场。' : '请先开垦与之相邻的地块（金色虚线框草地）。'}</div>`}
        </div>`;
    } else if (t.plant) {
      const p = t.plant;
      const crop = DATA.catalog.crops[p.cropId];
      const tier = getTier(p.qualityScore);
      const pot = t.potId ? DATA.catalog.pots[t.potId] : null;
      const potsInBag = Object.entries(s.potInventory || {}).filter(([, cnt]) => cnt > 0);
      badge = `<span class="pill" style="color:${tier.color};background:rgba(255,255,255,0.9)">${tier.starsText} ${Math.round(p.qualityScore)}分</span>`;
      body = `
        <div class="subbox">
          <div class="between">
            <strong>🌱 ${esc(crop.name)} · ${esc(tier.label)}</strong>
            <span class="meta">健康 ${Math.round(p.health)} · 阶段 ${p.stage}/3</span>
          </div>
          <div class="meta">湿度 ${Math.round(t.moisture)}% (适 ${crop.moisture[0]}–${crop.moisture[1]}) · 自然 ${p.naturalHours.toFixed(1)}h · 授粉 ${p.pollinatedCharges}/3 · 盆 [${esc(pot?.name || '无')}]</div>
          <div class="row">
            <button type="button" class="small blue" data-act="water" data-target="${t.key}">💧 补水</button>
            <button type="button" class="small" data-act="drain" data-coord="${t.key}" data-amount="20">🧽 排水</button>
            ${p.harvestReadyRounds > 0 ? `<button type="button" class="small green" data-act="harvest" data-target="${t.key}">🧺 收获×${p.harvestReadyRounds}</button>` : ''}
            <button type="button" class="small" data-act="fertilize" data-coord="${t.key}" data-portions="1">🧪 施肥(${s.fertilizer})</button>
            <button type="button" class="small" data-ui-cmd="start-transplant" data-coord="${t.key}">🔀 移栽</button>
            <button type="button" class="small" data-act="collection" data-sub="收藏" data-arg1="${t.key}">📖 收藏</button>
            <button type="button" class="small primary" data-act="sell" data-args="株,${t.key}">💰 卖活株</button>
            <button type="button" class="small danger" data-act="remove" data-coord="${t.key}">🗑️ 铲除</button>
          </div>
          ${s.level >= 2 ? `<div class="row meta"><span>0-Token 滴灌：</span><button type="button" class="small" data-act="irrigate" data-target="${t.key}" data-mode="${t.irrigation?.enabled ? '关' : '60'}">${t.irrigation?.enabled ? `关闭自动灌溉 (<${t.irrigation.targetMoisture}%)` : '开启低于60%自动补水'}</button></div>` : ''}
          ${t.potId
            ? `<div class="row"><button type="button" class="small" data-act="remove_pot" data-coord="${t.key}">🪴 收回「${esc(pot?.name || '')}」</button></div>`
            : (potsInBag.length ? `<div class="row meta"><span>套花盆：</span>${potsInBag.map(([pid, cnt]) => `<button type="button" class="small" data-act="place_pot" data-pot="${pid}" data-coord="${t.key}">放${esc(DATA.catalog.pots[pid]?.name || pid)}(${cnt})</button>`).join('')}</div>` : '')}
        </div>`;
    } else {
      const potsInBag = Object.entries(s.potInventory || {}).filter(([, cnt]) => cnt > 0);
      badge = `<span class="pill green">湿度 ${Math.round(t.moisture)}%</span>`;
      const cropsHtml = Object.values(DATA.catalog.crops).map((c) => {
        const unlocked = s.level >= c.unlockLevel;
        const packs = s.seedPacks[c.id] || 0;
        return `
          <div class="item-card ${unlocked ? '' : 'locked-item'}">
            <div class="between"><strong>${esc(c.name)}</strong><span class="meta">${unlocked ? (packs ? `包×${packs}` : `${c.seedPrice}币`) : `Lv.${c.unlockLevel}`}</span></div>
            <div class="meta">水 ${c.moisture[0]}-${c.moisture[1]} · 光 ${c.light[0]}-${c.light[1]}</div>
            <button type="button" class="small ${unlocked ? 'green' : ''}" ${unlocked ? '' : 'disabled'} data-act="plant" data-crop="${c.id}" data-coord="${t.key}">🌱 播种</button>
          </div>`;
      }).join('');

      body = `
        <div class="subbox">
          <div class="between"><strong>🟫 空闲良田 (${cLbl})</strong><span class="meta">盆 [${esc(t.potId ? DATA.catalog.pots[t.potId]?.name : '无')}] · 落叶 ${t.leaves}</span></div>
          <div class="row">
            <button type="button" class="small blue" data-act="water" data-target="${t.key}">💧 补水</button>
            ${t.potId
              ? `<button type="button" class="small" data-act="remove_pot" data-coord="${t.key}">🪴 收回花盆</button>`
              : potsInBag.map(([pid, cnt]) => `<button type="button" class="small" data-act="place_pot" data-pot="${pid}" data-coord="${t.key}">🪴 放${esc(DATA.catalog.pots[pid]?.name || pid)}(${cnt})</button>`).join('')}
          </div>
          <div class="catalog-grid">${cropsHtml}</div>
        </div>`;
    }
    return { title: `🌱 地块详情 · ${cLbl}`, badge, body };
  }

  function buildWorldAndShellHtml() {
    const s = DATA.state;
    const dl = DATA.daylight;
    const isNight = !dl.isDay;
    document.body.classList.toggle('night', isNight);
    const nextLv = DATA.nextLevel;
    const best = Math.max(DATA.rating, s.peakRating || 0);
    const pct = nextLv ? Math.min(100, Math.round((best / nextLv.requiredRating) * 100)) : 100;
    const lvSpec = DATA.catalog.levels[s.level] || DATA.catalog.levels[1];
    const autoLabels = { off: '纯手动 · 0 Token', 'ai-patrol': '宠物主动提醒 · 限频' };
    const autoBadge = autoLabels[DATA.effectiveConfig.autoCareMode] || '纯手动 · 0 Token';
    const sm = DATA.systemMood || { valence: 12, arousal: 48, qualityBonusPct: 0, mood: { icon: '😌', label: '平静自然' } };
    const bonusTxt = sm.qualityBonusPct > 0 ? ` · 品质+${sm.qualityBonusPct}%` : '';

    const cols = DATA.grid?.cols || 5;
    const rows = DATA.grid?.rows || 4;
    const maxTiles = DATA.grid?.maxTiles || (cols * rows);
    const catnipStock = Object.values(s.basket || {}).filter((e) => e?.cropId === 'catnip').reduce((acc, e) => acc + (e.count || 0), 0);

    const cellsHtml = [];
    for (let y = 1; y <= rows; y += 1) {
      for (let x = 1; x <= cols; x += 1) {
        const k = `${x},${y}`;
        const t = s.tiles[k];
        if (!t) continue;
        const isSel = selectedKey === k;
        const cLbl = fmtCoord(x, y);

        if (!t.unlocked) {
          const adj = isAdjacentUnlocked(x, y);
          const canSlot = DATA.unlockedCount < lvSpec.maxUnlockedTiles;
          const hl = adj && canSlot;
          const grassImg = assetUrl('tex-grass');
          const grassLayer = `<span class="cf-cell-grass-bg ${hl ? '' : 'is-gray'}" style="${grassImg ? `background-image:url('${grassImg}')` : ''}"></span>`;
          const costLbl = hl && DATA.nextTileCost ? `⛏️ ${DATA.nextTileCost}币` : (canSlot ? '待相邻' : `Lv.${Math.min(4, s.level + 1)}`);
          cellsHtml.push(`
            <div class="cf-zen-cell ${hl ? 'is-unlockable' : 'is-locked'} ${isSel ? 'is-sel' : ''}" data-tile="${k}">
              ${grassLayer}
              <div class="cf-cell-top"><span class="cf-cell-coord">${cLbl}</span></div>
              <div class="cf-cell-lock-pill" style="background:${hl ? '#fef3c7' : 'rgba(15,23,42,0.74)'};color:${hl ? '#b45309' : '#e2e8f0'}">${esc(costLbl)}</div>
            </div>`);
          continue;
        }

        const moist = Math.round(t.moisture);
        const soilTex = assetUrl(moist < 32 ? 'tex-soil-dry' : (moist > 76 ? 'tex-soil-wet' : 'tex-soil-moist'));
        const p = t.plant;
        const crop = p ? DATA.catalog.crops[p.cropId] : null;
        const tier = p ? getTier(p.qualityScore) : null;
        const pot = t.potId ? DATA.catalog.pots[t.potId] : null;
        const isTarget = Boolean(transplantFrom && !p);

        let badgeHtml = '';
        if (p) {
          if (p.harvestReadyRounds > 0) badgeHtml = `<div class="cf-cell-badge ready cf-harvest-pop">🧺 ×${p.harvestReadyRounds}</div>`;
          else if (p.wilted) badgeHtml = '<div class="cf-cell-badge wilted">🥀 打蔫</div>';
          else if (crop && t.moisture < crop.moisture[0]) badgeHtml = '<div class="cf-cell-badge dry">💧 缺水</div>';
        }

        const spriteKey = p ? (!p.germinated ? 'crop-seedling' : (p.stage === 0 ? 'crop-sprout' : `crop-${p.cropId}`)) : '';
        const cropSize = p ? (!p.germinated ? 34 : (p.stage === 0 ? 42 : (p.stage === 1 ? 50 : (p.stage === 2 ? 56 : 62)))) : 0;

        const potUrl = assetUrl('icon-zen-pot');
        const cropImgUrl = spriteKey ? assetUrl(spriteKey) : '';
        let stageVisual = '';
        if (p && crop) {
          stageVisual = `<div class="cf-cell-stage">${potUrl ? `<img class="cf-cell-pot" src="${potUrl}" alt="pot" />` : ''}${cropImgUrl ? `<img class="cf-cell-crop ${p.germinated && !p.wilted ? 'cf-sway' : ''} ${p.wilted ? 'is-wilted' : ''}" src="${cropImgUrl}" style="width:${cropSize}px;height:${cropSize}px" alt="${esc(crop.name)}" />` : ''}</div>`;
        } else if (pot) {
          stageVisual = `<div class="cf-cell-stage">${potUrl ? `<img class="cf-cell-pot" src="${potUrl}" alt="${esc(pot.name)}" />` : ''}</div>`;
        } else {
          stageVisual = '<div class="cf-cell-stage"></div>';
        }

        const labelTxt = p && crop ? `${crop.name}${p.germinated ? '' : '(芽)'}` : (pot ? `🪴${pot.name}` : '空闲良田');
        const extrasHtml = (t.irrigation?.enabled || t.leaves >= 3)
          ? `<div class="cf-cell-extras">${t.leaves >= 3 ? `<span class="cf-cell-mini leaf">${t.leaves}</span>` : '<span></span>'}${t.irrigation?.enabled ? '<span class="cf-cell-mini irr">滴</span>' : '<span></span>'}</div>`
          : '';

        cellsHtml.push(`
          <div class="cf-zen-cell is-unlocked ${isSel ? 'is-sel' : ''} ${isTarget ? 'is-target' : ''}" data-tile="${k}" style="${soilTex ? `background-image:url('${soilTex}')` : ''}">
            <div class="cf-cell-top">
              <span class="cf-cell-coord">${cLbl}·${moist}%</span>
              ${tier ? `<span class="cf-cell-star" style="color:${tier.color}">${tier.starsText}</span>` : ''}
            </div>
            ${badgeHtml}
            ${extrasHtml}
            ${stageVisual}
            <div class="cf-cell-name">${esc(labelTxt)}</div>
          </div>`);
      }
    }

    const titleHtml = editingName
      ? `<input type="text" id="renameInput" class="inline-input" maxlength="24" value="${esc(nameDraft)}" placeholder="新名称（1–24字）" style="width:155px" />
         <button type="button" class="small primary" data-ui-cmd="rename-save">保存</button>
         <button type="button" class="small" data-ui-cmd="rename-cancel">取消</button>`
      : `<strong style="font-size:15.5px">🐾 ${esc(s.farmName)}</strong>
         <button type="button" class="small" data-ui-cmd="rename" title="修改农场名称">✏️</button>`;

    const catnipDesc = '消耗 1 束自种猫薄荷：提升内置系统心情（愉悦 +6 / 活力 +4，3小时冷却），并激活「薄荷暴击」让下次采收品质 +10、产量 +1！';
    const tileDetail = renderSelectedTileDetail(lvSpec);

    const stage = document.getElementById('farmStage');
    stage.style.setProperty('--cf-crop-font', `${cropFontSize}px`);
    const bgImgUrl = assetUrl(isNight ? 'outdoor-bg-night' : 'outdoor-bg-day');
    const logIconUrl = assetUrl('icon-notebook');
    const shelfIconUrl = assetUrl('icon-shelf');
    const openBrowserBtn = (BRIDGE_MODE === 'postMessage' && STANDALONE_URL)
      ? '<button type="button" class="small" data-ui-cmd="open-browser">🌐 独立窗口 ↗</button>'
      : '';
    stage.innerHTML = `
      ${bgImgUrl ? `<img class="cf-zen-bg" src="${bgImgUrl}" alt="户外花园背景" />` : ''}
      <div class="cf-zen-bg-scrim"></div>
      <div class="cf-hud-glass cf-hud-topbar">
        <div class="cf-hud-topbar-left">
          ${titleHtml}
          <span class="pill gold">Lv.${s.level} ${esc(lvSpec.name)}</span>
          ${nextLv ? `<button type="button" class="small primary" data-act="upgrade">⬆ 升Lv.${nextLv.level}(${nextLv.upgradeCost}币)</button>` : ''}
          <span class="pill green">已开垦 ${DATA.unlockedCount}/${maxTiles}格</span>
        </div>
        <div class="cf-hud-topbar-right">
          <span class="pill">${esc(autoBadge)}</span>
          <span class="cf-font-ctrl" title="调节农田作物与坐标字体大小"><span>字</span><button type="button" data-ui-cmd="font-dec" ${cropFontSize <= 10 ? 'disabled' : ''}>A-</button><span>${cropFontSize}px</span><button type="button" data-ui-cmd="font-inc" ${cropFontSize >= 18 ? 'disabled' : ''}>A+</button></span>
          <button type="button" class="small" data-ui-cmd="refresh">🔄 刷新</button>
          ${openBrowserBtn}
        </div>
      </div>
      <div id="noticeSlot" class="notice-slot is-hidden"></div>
      <div class="cf-zen-main">
        <div class="cf-zen-stage">
          <div class="cf-zen-grid">${cellsHtml.join('')}</div>
        </div>
        <div class="cf-zen-right-dock">
          <div class="cf-hud-glass cf-dock-card cf-dock-top">
            <div class="cf-kpi-grid">
              <div class="cf-kpi-box"><span class="cf-kpi-lbl">💰 猫币</span><span class="cf-kpi-val">${s.coins}</span></div>
              <div class="cf-kpi-box"><span class="cf-kpi-lbl">🧪 肥料</span><span class="cf-kpi-val">${s.fertilizer} 份</span></div>
              <div class="cf-kpi-box is-btn" data-open-shop="sell" title="点击打开出售变现"><span class="cf-kpi-lbl">🧺 果篮(点击卖)</span><span class="cf-kpi-val">${DATA.basket.totalCount}件·${DATA.basket.totalValue}币</span></div>
              <div class="cf-kpi-box"><span class="cf-kpi-lbl">${dl.isDay ? `☀️ ${esc(dl.label)}` : '🌙 夜晚'}</span><span class="cf-kpi-val">光照 ${dl.light}</span></div>
            </div>
            <div class="between">
              <div class="row">
                <span class="meta">🌿 评级 <strong>${DATA.rating}</strong>${nextLv ? `/${nextLv.requiredRating}` : '(满)'}</span>
                <span class="progress-wrap"><span class="progress-fill" style="width:${pct}%"></span></span>
                <span class="pill">${esc(sm.mood?.icon || '😌')} ${esc(sm.mood?.label || '平静自然')}${bonusTxt}</span>
              </div>
              <div class="row">
                ${s.cat?.catnipBuff ? '<span class="pill green">✨ 下次采收暴击中</span>' : ''}
                <span class="cf-tip-wrap">
                  <button type="button" class="small green" data-act="feed" title="${esc(catnipDesc)}">🌿 喂薄荷${catnipStock > 0 ? `(×${catnipStock})` : ''} ⓘ</button>
                  <span class="cf-tip-bubble"><strong>🌿 喂食自种猫薄荷效果说明</strong><br/>${esc(catnipDesc)}</span>
                </span>
              </div>
            </div>
          </div>
          <div class="cf-hud-glass cf-dock-card">
            <div class="row">
              <button type="button" class="small blue" style="flex:1" data-act="water" data-target="">💧 智能补水</button>
              <button type="button" class="small green" style="flex:1" data-act="harvest" data-target="">🧺 一键收获</button>
              <button type="button" class="small ${DATA.basket.totalCount > 0 ? 'primary' : ''}" style="flex:1" data-open-shop="sell">💰 出售变现${DATA.basket.totalCount > 0 ? `(+${DATA.basket.totalValue})` : ''}</button>
            </div>
            <div class="cf-flat-grid">
              <button type="button" class="cf-flat-btn ${openPanel === 'logs' ? 'is-open' : ''}" data-open-panel="logs">
                ${logIconUrl ? `<img src="${logIconUrl}" alt="共同日志" />` : '<span class="cf-flat-ico">📒</span>'}
                <span class="cf-flat-lbl">日志(${(DATA.logs || []).length})${DATA.unreadLogsForOwner > 0 ? `·新${DATA.unreadLogsForOwner}` : ''}</span>
              </button>
              <button type="button" class="cf-flat-btn ${openPanel === 'shop' && shopTab === 'buy' ? 'is-open' : ''}" data-open-shop="buy">
                ${shelfIconUrl ? `<img src="${shelfIconUrl}" alt="购买货架" />` : '<span class="cf-flat-ico">🛒</span>'}
                <span class="cf-flat-lbl">购买商店</span>
              </button>
              <button type="button" class="cf-flat-btn ${openPanel === 'facility' ? 'is-open' : ''}" data-open-panel="facility">
                <span class="cf-flat-ico">🛠️</span>
                <span class="cf-flat-lbl">设施·堆肥</span>
              </button>
              <button type="button" class="cf-flat-btn ${openPanel === 'collection' ? 'is-open' : ''}" data-open-panel="collection">
                <span class="cf-flat-ico">📖</span>
                <span class="cf-flat-lbl">标本(${s.collection.length})</span>
              </button>
              <button type="button" class="cf-flat-btn ${openPanel === 'poster' ? 'is-open' : ''}" data-open-panel="poster">
                <span class="cf-flat-ico">📸</span>
                <span class="cf-flat-lbl">海报·提醒</span>
              </button>
            </div>
          </div>
          <div class="cf-hud-glass cf-dock-card cf-tile-embedded">
            <div class="between" style="border-bottom:1px solid rgba(255,255,255,0.14);padding-bottom:5px">
              <strong>${esc(tileDetail.title)}</strong>
              ${tileDetail.badge}
            </div>
            <div class="cf-drawer-scroll">${tileDetail.body}</div>
          </div>
        </div>
      </div>
      <div id="floatingPanelSlot"></div>`;
    renderNoticeSlot();
  }

  function renderTopbar() {
    if (DATA) buildWorldAndShellHtml();
  }

  function renderGrid() {
    if (DATA) buildWorldAndShellHtml();
  }

  function renderTabs() {}

  function renderTabBody() {
    const slot = document.getElementById('floatingPanelSlot');
    if (!slot || !DATA) return;
    if (!openPanel) {
      slot.innerHTML = '';
      return;
    }

    const s = DATA.state;
    let panelTitle = '';
    let bodyHtml = '';

    if (openPanel === 'shop') {
      const isSellTab = shopTab === 'sell';
      panelTitle = '🛒 猫猫货架（购买 / 出售）';
      const subTabsHtml = `<div class="cf-subtabs">
        <button type="button" class="cf-subtab-btn ${!isSellTab ? 'is-active' : ''}" data-shop-tab="buy">🛒 购买商店（种子与花盆）</button>
        <button type="button" class="cf-subtab-btn ${isSellTab ? 'is-active' : ''}" data-shop-tab="sell">💰 出售变现（果篮与活株）</button>
      </div>`;

      if (!isSellTab) {
        const seedCards = Object.values(DATA.catalog.crops).map((c) => {
          const ok = s.level >= c.unlockLevel;
          const owned = s.seedPacks[c.id] || 0;
          return `
            <div class="item-card ${ok ? '' : 'locked-item'}">
              <div class="between"><strong>${esc(c.name)}</strong><span class="meta">背包 ${owned}</span></div>
              <div class="meta">${esc(c.desc)}</div>
              <button type="button" class="small" ${ok ? '' : 'disabled'} data-act="buy_seed" data-crop="${c.id}" data-portions="1">${ok ? `买 1 包 (${c.seedPrice}币)` : `Lv.${c.unlockLevel}解锁`}</button>
            </div>`;
        }).join('');

        const potCards = Object.values(DATA.catalog.pots).map((p) => {
          const ok = s.level >= p.unlockLevel;
          const owned = s.potInventory[p.id] || 0;
          return `
            <div class="item-card ${ok ? '' : 'locked-item'}">
              <div class="between"><strong>🪴 ${esc(p.name)}</strong><span class="meta">背包 ${owned}</span></div>
              <div class="meta">${esc(p.desc)}</div>
              <button type="button" class="small" ${ok ? '' : 'disabled'} data-act="buy_pot" data-pot="${p.id}">${ok ? `购买 (${p.price}币)` : `Lv.${p.unlockLevel}解锁`}</button>
            </div>`;
        }).join('');

        bodyHtml = `${subTabsHtml}<div class="subbox"><strong>🌱 购买加速种子包（播种自带 +1h 起步萌发）</strong><div class="catalog-grid">${seedCards}</div></div><div class="subbox"><strong>🪴 购买功能与装饰花盆</strong><div class="catalog-grid">${potCards}</div></div>`;
      } else {
        const basketCards = DATA.basket.items.map((it) => `
          <div class="item-card">
            <div class="between"><strong>${esc(it.fruitName)} ×${it.count}</strong><span class="pill gold">${'★'.repeat(it.star)}</span></div>
            <div class="meta">单价 ${it.unitPrice} 币 · 小计 ${it.subtotal} 币</div>
            <button type="button" class="small" data-act="sell" data-args="${it.cropId}">卖出此类</button>
          </div>`).join('');
        const basketHtml = DATA.basket.totalCount > 0
          ? `<div class="subbox"><div class="between"><strong>🧺 果篮待售 ${DATA.basket.totalCount} 件（总估价 ${DATA.basket.totalValue} 猫币）</strong><button type="button" class="small primary" data-act="sell" data-args="果篮">💰 一键全部卖出</button></div><div class="catalog-grid">${basketCards}</div></div>`
          : '<div class="subbox"><span class="meta">🧺 果篮暂时空空的，采收成熟果蔬后可在此按品质星级高价卖出。</span></div>';

        const plantedTiles = Object.values(s.tiles).filter((t) => t?.unlocked && t?.plant);
        const liveCards = plantedTiles.map((t) => {
          const p = t.plant;
          const crop = DATA.catalog.crops[p.cropId];
          const ev = evalLivePlant(p, DATA.catalog.crops);
          const tier = getTier(p.qualityScore);
          return `<div class="item-card ${ev.sellable ? '' : 'locked-item'}">
            <div class="between"><strong>${fmtCoord(t.x, t.y)} · ${esc(crop?.name || p.cropId)}</strong><span style="color:${tier.color}">${tier.starsText}</span></div>
            <div class="meta">${ev.sellable ? `活株估价 ${ev.price} 币` : esc(ev.reason)}</div>
            <button type="button" class="small ${ev.sellable ? 'primary' : ''}" ${ev.sellable ? '' : 'disabled'} data-act="sell" data-args="株,${t.key}">${ev.sellable ? `💰 卖出 (${ev.price}币)` : '未达标'}</button>
          </div>`;
        }).join('');
        const liveBox = `<div class="subbox"><strong>🪴 出售在田活株（花盆保留在原格）</strong>${plantedTiles.length ? `<div class="catalog-grid">${liveCards}</div>` : '<span class="meta">当前田间暂无在种植株。</span>'}</div>`;
        bodyHtml = `${subTabsHtml}${basketHtml}${liveBox}`;
      }
    } else if (openPanel === 'facility') {
      const selLabel = fmtKey(selectedKey);
      panelTitle = `🛠️ 设施与堆肥（选中格 ${selLabel}）`;
      const facCards = Object.values(DATA.catalog.facilities).map((f) => {
        const slotObj = s.facilities[f.id] || {};
        const lvOk = s.level >= f.unlockLevel;
        let btns = '';
        if (!slotObj.built) {
          btns = `<button type="button" class="small primary" ${lvOk ? '' : 'disabled'} data-act="facility" data-fac-act="建" data-facility="${f.id}" data-coord="${selectedKey}">${lvOk ? `建造 (${f.cost}币)` : `Lv.${f.unlockLevel}解锁`}</button>`;
        } else {
          btns = `<button type="button" class="small" data-act="facility" data-fac-act="${slotObj.enabled ? '关' : '开'}" data-facility="${f.id}">${slotObj.enabled ? '⏸ 暂停' : '▶ 启用'}</button>`
            + ((f.id === 'shade' || f.id === 'grow_light') ? `<button type="button" class="small" data-act="facility" data-fac-act="移" data-facility="${f.id}" data-coord="${selectedKey}">📍 移至(${selLabel})</button>` : '');
        }
        return `
          <div class="item-card">
            <div class="between"><strong>${esc(f.name)}</strong><span class="pill ${slotObj.built ? (slotObj.enabled ? 'green' : 'warn') : ''}">${slotObj.built ? (slotObj.enabled ? '启用中' : '已停用') : '未建造'}</span></div>
            <div class="meta">${esc(f.desc)}${slotObj.built && (f.id === 'shade' || f.id === 'grow_light') ? ` · 位于(${fmtCoord(slotObj.x, slotObj.y)})` : ''}</div>
            <div class="row">${btns}</div>
          </div>`;
      }).join('');

      bodyHtml = `<div class="subbox"><div class="between"><strong>♻️ 落叶堆肥与肥料（当前落叶 ${DATA.todo.totalLeaves} 份 · 肥料 ${s.fertilizer} 份）</strong><button type="button" class="small green" data-act="compost" data-target="落叶">♻️ 一键落叶全堆肥</button></div><div class="meta">启用 Lv.2 堆肥桶后，每 3 份落叶合成 1 份肥料（每份推进 2h 外观生长）。</div></div><div class="subbox"><strong>🏗️ 菜园设施管理（当前选中格：${selLabel}）</strong><div class="catalog-grid">${facCards}</div></div>`;
    } else if (openPanel === 'collection') {
      const cap = DATA.catalog.levels[s.level].collectionCap;
      const selLabel = fmtKey(selectedKey);
      panelTitle = `📖 猫猫植物标本册 (${s.collection.length}/${cap})`;
      const listHtml = s.collection.length === 0
        ? '<div class="meta">标本册空空的！可在右侧地块详情中把满星作物永久珍藏进标本册，冻结一切时间与水分消耗。</div>'
        : `<div class="catalog-grid">${s.collection.map((item, idx) => {
            const c = DATA.catalog.crops[item.cropId];
            const tier = getTier(item.qualityScore);
            return `
              <div class="item-card">
                <div class="between"><strong>${esc(c?.name || item.cropId)}</strong><span class="pill" style="color:${tier.color}">${tier.starsText}</span></div>
                <div class="meta">品质 ${Math.round(item.qualityScore)} · 阶段 ${item.stage}/3</div>
                <button type="button" class="small green" data-act="collection" data-sub="放回" data-arg1="${idx + 1}" data-arg2="${selectedKey}">放回 (${selLabel})</button>
              </div>`;
          }).join('')}</div>`;
      bodyHtml = `<div class="subbox">${listHtml}</div>`;
    } else if (openPanel === 'logs') {
      panelTitle = '📒 主人 & 猫猫共同农场日志';
      const allLogs = Array.isArray(DATA.logs) ? DATA.logs : [];
      const unreadOwnerCnt = Number(DATA.unreadLogsForOwner) || 0;
      const unreadCatCnt = Number(DATA.unreadLogsForCat) || 0;
      const unreadOwnerIdSet = new Set(
        allLogs.filter((l) => l && !l.readByOwner && l.id).map((l) => String(l.id)),
      );
      for (const sid of [...selectedLogIds]) {
        if (!unreadOwnerIdSet.has(sid)) selectedLogIds.delete(sid);
      }
      const shown = logFilter === 'unread'
        ? allLogs.filter((l) => !l.readByOwner)
        : (logFilter === 'cat_unread'
          ? allLogs.filter((l) => !l.readByCat)
          : (logFilter === 'all' ? allLogs : allLogs.filter((l) => l.actor === logFilter)));
      const visibleSlice = shown.slice(0, 30);
      const visibleUnreadIds = visibleSlice.filter((l) => !l.readByOwner && l.id).map((l) => String(l.id));
      const allVisibleSelected = visibleUnreadIds.length > 0 && visibleUnreadIds.every((id) => selectedLogIds.has(id));
      const srcNames = {
        qq: '主人·QQ',
        console: '主人·控制台',
        web: '主人·网页',
        'auto-rule': '猫猫·管家',
        'ai-patrol': '猫猫·巡园',
        'ai-reply': '猫猫·操作',
        sim: '菜园·自然',
      };
      const rowsHtml = visibleSlice.length === 0
        ? '<div class="meta">暂无符合条件的共同日志，主人在 QQ/控制台操作或猫猫巡园后都会记在这里~</div>'
        : visibleSlice.map((l) => {
            const dt = new Date(l.at);
            const ts = `${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')} ${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
            const pillCls = l.actor === 'cat' ? 'gold' : (l.actor === 'farm' ? 'green' : 'blue');
            const actTag = l.actionTag || '📝 动态';
            const logId = String(l.id || '');
            const seqLabel = l.seq ? `#${l.seq}` : '';
            const readBadge = !l.readByOwner && !l.readByCat
              ? '<span class="pill gold">🔴 主人未读</span><span class="pill blue">🐱 猫未读</span>'
              : (!l.readByOwner
                ? '<span class="pill gold">🔴 主人未读</span>'
                : (!l.readByCat
                  ? '<span class="pill blue">🐱 猫未读</span>'
                  : '<span class="pill green">✓ 双方已读</span>'));
            const selectBox = !l.readByOwner && logId
              ? `<input type="checkbox" data-log-select="${esc(logId)}" ${selectedLogIds.has(logId) ? 'checked' : ''} style="cursor:pointer;margin-right:4px;vertical-align:middle" />`
              : '';
            const markOneBtn = !l.readByOwner && logId
              ? `<button type="button" class="small green" data-ui-cmd="mark-one-read" data-log-id="${esc(logId)}">✓ 已读</button>`
              : '';
            return [
              '<div class="between" style="padding:6px 8px;border-bottom:1px solid rgba(148,163,184,0.16);font-size:12.5px">',
              `<span>${selectBox}${seqLabel ? `<span class="pill" style="margin-right:4px">${esc(seqLabel)}</span>` : ''}`,
              `<span class="pill ${pillCls}" style="margin-right:4px">${esc(srcNames[l.source] || l.actor)}</span>`,
              `<span class="pill" style="margin-right:6px">${esc(actTag)}</span>${esc(l.summary)}</span>`,
              `<span class="row" style="gap:5px">${readBadge}${markOneBtn}<span class="meta">${ts}</span></span>`,
              '</div>',
            ].join('');
          }).join('');
      const readToolbarBtns = unreadOwnerCnt > 0
        ? [
            visibleUnreadIds.length > 0
              ? `<button type="button" class="small" data-ui-cmd="toggle-select-unread-logs">${allVisibleSelected ? '取消全选' : '全选当前未读'}</button>`
              : '',
            selectedLogIds.size > 0
              ? `<button type="button" class="small primary" data-ui-cmd="mark-selected-read">☑️ 标选中已读 (${selectedLogIds.size})</button>`
              : '',
            '<button type="button" class="small green" data-act="mark_logs_read">✅ 全部标已读</button>',
          ].join('')
        : '<span class="meta">✓ 主人已全读</span>';
      bodyHtml = `
        <div class="subbox">
          <div class="between">
            <div class="row">
              <button type="button" class="small ${logFilter === 'all' ? 'primary' : ''}" data-log-filter="all">全部 (${allLogs.length})</button>
              <button type="button" class="small ${logFilter === 'unread' ? 'primary' : ''}" data-log-filter="unread">未读 (${unreadOwnerCnt})</button>
              <button type="button" class="small ${logFilter === 'cat_unread' ? 'primary' : ''}" data-log-filter="cat_unread">🐱 猫未读 (${unreadCatCnt})</button>
              <button type="button" class="small ${logFilter === 'owner' ? 'primary' : ''}" data-log-filter="owner">🧑 主人</button>
              <button type="button" class="small ${logFilter === 'cat' ? 'primary' : ''}" data-log-filter="cat">🐱 猫猫</button>
              <button type="button" class="small ${logFilter === 'farm' ? 'primary' : ''}" data-log-filter="farm">🌿 菜园自然</button>
              ${readToolbarBtns}
            </div>
            <div class="row">
              <input type="text" id="noteInput" class="inline-input" maxlength="60" placeholder="给猫猫和自己留一句小记（1–60字）" value="${esc(noteDraft)}" style="width:220px" />
              <button type="button" class="small primary" data-ui-cmd="note-submit">✏️ 记一笔</button>
            </div>
          </div>
          <div>${rowsHtml}</div>
        </div>`;
    } else if (openPanel === 'poster') {
      panelTitle = '📸 实时花园海报与定时条件巡园';
      const ec = DATA.effectiveConfig || {};
      const mode = ec.autoCareMode || 'off';
      const pTimes = Array.isArray(ec.patrolTimes) ? ec.patrolTimes.join(',') : '09:00,18:00';
      const pCond = ec.patrolCondition || 'on_need';
      const pActs = ec.patrolActions || { water: true, harvest: false, compost: false };
      const pRep = ec.patrolReportMode || 'photo_text';
      const activePosterUrl = BRIDGE_MODE === 'postMessage'
        ? posterUrl
        : `/api/poster.png?token=${encodeURIComponent(API_TOKEN)}&t=${Date.now()}`;
      const posterImgHtml = activePosterUrl
        ? `<img class="poster-preview" src="${esc(activePosterUrl)}" alt="猫猫农场实拍海报" />`
        : `<div class="meta">${posterLoading ? '正在渲染高清实拍海报…' : '点击上方「重拍海报」生成最新实拍预览'}</div>`;
      const posterDlName = activePosterUrl.startsWith('data:image/svg') ? 'cat-farm.svg' : 'cat-farm.png';
      bodyHtml = `
        <div class="subbox">
          <strong>⏰ 定时 / 条件猫猫主动巡园与汇报</strong>
          <div class="row">
            <button type="button" class="small ${mode === 'off' ? 'primary' : ''}" data-act="autocare" data-mode="off">关闭 · 纯手动打理 (0 Token)</button>
            <button type="button" class="small ${mode === 'ai-patrol' ? 'primary' : ''}" data-act="autocare" data-mode="ai-patrol">🔔 开启 · 定时/条件巡园汇报</button>
          </div>
          <div class="cf-patrol-grid">
            <div class="cf-field"><span>巡园时刻（逗号分隔）</span><input type="text" id="patrolTimesInput" class="inline-input" value="${esc(pTimes)}" placeholder="09:00,18:00" /></div>
            <div class="cf-field"><span>触发条件</span><select id="patrolCondSelect" class="inline-input">
              <option value="on_need" ${pCond === 'on_need' ? 'selected' : ''}>有待照料才巡</option>
              <option value="always" ${pCond === 'always' ? 'selected' : ''}>到点必巡</option>
              <option value="dry_only" ${pCond === 'dry_only' ? 'selected' : ''}>仅偏干/打蔫</option>
              <option value="ready_only" ${pCond === 'ready_only' ? 'selected' : ''}>仅熟果待收</option>
            </select></div>
            <div class="cf-field"><span>汇报方式</span><select id="patrolReportSelect" class="inline-input">
              <option value="photo_text" ${pRep === 'photo_text' ? 'selected' : ''}>实拍图+战报(0 Token)</option>
              <option value="persona_wake" ${pRep === 'persona_wake' ? 'selected' : ''}>实拍图+唤醒猫猫口头汇报</option>
            </select></div>
          </div>
          <div class="cf-patrol-actions-row">
            <div class="cf-check-group">
              <span class="meta">顺手动作：</span>
              <label class="cf-check-item"><input type="checkbox" id="patrolActWater" ${pActs.water !== false ? 'checked' : ''} /><span>💧 补水</span></label>
              <label class="cf-check-item"><input type="checkbox" id="patrolActHarvest" ${pActs.harvest ? 'checked' : ''} /><span>🧺 收获</span></label>
              <label class="cf-check-item"><input type="checkbox" id="patrolActCompost" ${pActs.compost ? 'checked' : ''} /><span>♻️ 堆肥</span></label>
            </div>
            <div class="row">
              <button type="button" class="small primary" data-ui-cmd="save-patrol">💾 保存巡园设置</button>
              <button type="button" class="small" data-act="patrol_now">🐾 立即巡园一次</button>
            </div>
          </div>
        </div>
        <div class="subbox">
          <div class="between">
            <strong>📸 实时农场实拍海报（960×760）</strong>
            <div class="row">
              ${BRIDGE_MODE === 'postMessage' ? '<button type="button" class="small" data-ui-cmd="reload-poster">🔄 重拍海报</button>' : ''}
              ${activePosterUrl ? `<a href="${esc(activePosterUrl)}" download="${posterDlName}" style="text-decoration:none"><button type="button" class="small">⬇️ 下载海报</button></a>` : ''}
              <input type="text" id="sendQqInput" class="inline-input" placeholder="接收海报 QQ 号" value="${esc(qqDraft || DATA.effectiveConfig.ownerQqForWebPhoto || '')}" style="width:136px" />
              <button type="button" class="small blue" data-ui-cmd="send-qq">📤 发到 QQ</button>
            </div>
          </div>
          ${posterImgHtml}
        </div>`;
    }

    slot.innerHTML = `<div class="cf-modal-backdrop" data-backdrop="1">
      <div class="cf-hud-glass cf-modal-sheet">
        <div class="between" style="border-bottom:1px solid rgba(255,255,255,0.14);padding-bottom:6px">
          <strong>${esc(panelTitle)}</strong>
          <button type="button" class="small" data-ui-cmd="close-panel">✕ 关闭</button>
        </div>
        <div class="cf-drawer-scroll">${bodyHtml}</div>
      </div>
    </div>`;
  }

  function renderAll() {
    if (!DATA) return;
    buildWorldAndShellHtml();
    renderTabBody();
  }

  function startRename() {
    editingName = true;
    nameDraft = DATA?.state?.farmName || '';
    renderAll();
    const inp = document.getElementById('renameInput');
    if (inp) { inp.focus(); inp.select(); }
  }

  function submitRename() {
    const inp = document.getElementById('renameInput');
    const trimmed = String(inp ? inp.value : nameDraft).trim();
    if (!trimmed) return showToast('农场名称不能为空（1–24 字）', true);
    editingName = false;
    void doAction('rename', { name: trimmed });
  }

  function submitNote() {
    const inp = document.getElementById('noteInput');
    const txt = String(inp ? inp.value : noteDraft).trim();
    if (!txt) return showToast('请输入 1–60 字的农场小记', true);
    noteDraft = '';
    void doAction('note', { text: txt });
  }

  async function sendPosterToQq() {
    const inp = document.getElementById('sendQqInput');
    const qq = String(inp ? inp.value : (qqDraft || DATA?.effectiveConfig?.ownerQqForWebPhoto || '')).trim();
    if (!/^\d+$/.test(qq)) {
      return showToast('请先在右侧输入框填写接收海报的主人 QQ 号', true);
    }
    qqDraft = qq;
    try {
      const res = BRIDGE_MODE === 'postMessage'
        ? await callHostAction('uiSendPhoto', { ownerQq: qq })
        : await apiPost('/api/send-photo', { ownerQq: qq });
      showToast(res?.message || res?.error || '已发送到 QQ 私聊！', !res?.ok);
    } catch (err) {
      showToast(err?.message || '发送失败', true);
    }
  }

  document.addEventListener('change', (ev) => {
    const selEl = ev.target.closest?.('[data-log-select]');
    if (selEl) {
      const logId = String(selEl.dataset.logSelect || '');
      if (logId) {
        if (selEl.checked) selectedLogIds.add(logId);
        else selectedLogIds.delete(logId);
        renderTabBody();
      }
    }
  });

  document.addEventListener('input', (ev) => {
    if (ev.target.id === 'renameInput') nameDraft = ev.target.value;
    else if (ev.target.id === 'noteInput') noteDraft = ev.target.value;
    else if (ev.target.id === 'sendQqInput') qqDraft = ev.target.value;
  });

  document.addEventListener('keydown', (ev) => {
    if (ev.target.id === 'renameInput') {
      if (ev.key === 'Enter') { ev.preventDefault(); submitRename(); }
      else if (ev.key === 'Escape') { ev.preventDefault(); editingName = false; renderAll(); }
    } else if (ev.target.id === 'noteInput' && ev.key === 'Enter') {
      ev.preventDefault();
      submitNote();
    } else if (ev.key === 'Escape' && openPanel) {
      openPanel = '';
      renderAll();
    }
  });

  document.addEventListener('click', (ev) => {
    const backdropEl = ev.target.closest('[data-backdrop="1"]');
    if (backdropEl && ev.target === backdropEl) {
      openPanel = '';
      renderAll();
      return;
    }

    const lfBtn = ev.target.closest('[data-log-filter]');
    if (lfBtn) {
      logFilter = lfBtn.dataset.logFilter || 'all';
      renderTabBody();
      return;
    }

    const shopOpenBtn = ev.target.closest('[data-open-shop]');
    if (shopOpenBtn) {
      const nextTab = shopOpenBtn.dataset.openShop === 'sell' ? 'sell' : 'buy';
      if (openPanel === 'shop' && shopTab === nextTab) {
        openPanel = '';
      } else {
        openPanel = 'shop';
        shopTab = nextTab;
      }
      renderAll();
      return;
    }

    const shopTabBtn = ev.target.closest('[data-shop-tab]');
    if (shopTabBtn) {
      shopTab = shopTabBtn.dataset.shopTab === 'sell' ? 'sell' : 'buy';
      renderTabBody();
      return;
    }

    const panelBtn = ev.target.closest('[data-open-panel]');
    if (panelBtn) {
      const pid = panelBtn.dataset.openPanel || '';
      openPanel = openPanel === pid ? '' : pid;
      renderAll();
      if (openPanel === 'poster' && BRIDGE_MODE === 'postMessage') void loadPoster();
      return;
    }

    const tileEl = ev.target.closest('[data-tile]');
    if (tileEl) {
      const k = tileEl.dataset.tile;
      if (transplantFrom) {
        const t = DATA?.state?.tiles?.[k];
        if (t?.unlocked && !t.plant) {
          const from = transplantFrom;
          transplantFrom = '';
          selectedKey = k;
          void doAction('transplant', { from, to: k });
          return;
        }
        showToast('请选择一个已开垦的空闲地块作为移栽目标', true);
        return;
      }
      selectedKey = k;
      renderAll();
      return;
    }

    const uiCmdBtn = ev.target.closest('[data-ui-cmd]');
    if (uiCmdBtn) {
      const cmd = uiCmdBtn.dataset.uiCmd;
      if (cmd === 'rename') startRename();
      else if (cmd === 'rename-save') submitRename();
      else if (cmd === 'rename-cancel') { editingName = false; renderAll(); }
      else if (cmd === 'close-panel') { openPanel = ''; renderAll(); }
      else if (cmd === 'refresh') void refreshState(false);
      else if (cmd === 'cancel-transplant') { transplantFrom = ''; renderAll(); }
      else if (cmd === 'start-transplant') { transplantFrom = uiCmdBtn.dataset.coord || ''; renderAll(); }
      else if (cmd === 'note-submit') submitNote();
      else if (cmd === 'mark-one-read') {
        const logId = String(uiCmdBtn.dataset.logId || '').trim();
        if (logId) {
          selectedLogIds.delete(logId);
          void doAction('mark_logs_read', { reader: 'owner', ids: [logId] });
        }
      } else if (cmd === 'mark-selected-read') {
        const ids = [...selectedLogIds].filter(Boolean);
        if (ids.length > 0) {
          selectedLogIds.clear();
          void doAction('mark_logs_read', { reader: 'owner', ids });
        }
      } else if (cmd === 'toggle-select-unread-logs') {
        const allLogs = Array.isArray(DATA?.logs) ? DATA.logs : [];
        const shown = logFilter === 'unread'
          ? allLogs.filter((l) => !l.readByOwner)
          : (logFilter === 'cat_unread'
            ? allLogs.filter((l) => !l.readByCat)
            : (logFilter === 'all' ? allLogs : allLogs.filter((l) => l.actor === logFilter)));
        const visIds = shown.slice(0, 30).filter((l) => !l.readByOwner && l.id).map((l) => String(l.id));
        const allSel = visIds.length > 0 && visIds.every((id) => selectedLogIds.has(id));
        for (const id of visIds) {
          if (allSel) selectedLogIds.delete(id);
          else selectedLogIds.add(id);
        }
        renderTabBody();
      }
      else if (cmd === 'send-qq') void sendPosterToQq();
      else if (cmd === 'reload-poster') void loadPoster();
      else if (cmd === 'open-browser' && STANDALONE_URL) {
        window.parent.postMessage({ type: 'hakimi-ext-open-url', url: STANDALONE_URL }, '*');
      }
      else if (cmd === 'font-dec' || cmd === 'font-inc') {
        cropFontSize = cmd === 'font-dec' ? Math.max(10, cropFontSize - 1) : Math.min(18, cropFontSize + 1);
        try { window.localStorage?.setItem('cf_crop_font_px', String(cropFontSize)); } catch {}
        renderAll();
      } else if (cmd === 'save-patrol') {
        const times = document.getElementById('patrolTimesInput')?.value || '';
        const cond = document.getElementById('patrolCondSelect')?.value || 'on_need';
        const rep = document.getElementById('patrolReportSelect')?.value || 'photo_text';
        const water = Boolean(document.getElementById('patrolActWater')?.checked);
        const harvest = Boolean(document.getElementById('patrolActHarvest')?.checked);
        const compost = Boolean(document.getElementById('patrolActCompost')?.checked);
        void doAction('patrol_config', {
          patrolTimes: times,
          patrolCondition: cond,
          patrolReportMode: rep,
          patrolActions: { water, harvest, compost },
        });
      }
      return;
    }

    const actBtn = ev.target.closest('[data-act]');
    if (actBtn && !actBtn.disabled) {
      const d = actBtn.dataset;
      const type = d.act;
      const payload = {};
      if (d.target !== undefined) payload.target = d.target;
      if (d.coord !== undefined) payload.coord = d.coord;
      if (d.crop !== undefined) payload.crop = d.crop;
      if (d.pot !== undefined) payload.pot = d.pot;
      if (d.mode !== undefined) payload.mode = d.mode;
      if (d.paused !== undefined) payload.paused = d.paused === '1';
      if (d.amount !== undefined) payload.amount = Number(d.amount);
      if (d.portions !== undefined) payload.portions = Number(d.portions);
      if (d.facAct !== undefined) payload.act = d.facAct;
      if (d.facility !== undefined) payload.facility = d.facility;
      if (d.sub !== undefined) payload.sub = d.sub;
      if (d.arg1 !== undefined) payload.arg1 = d.arg1;
      if (d.arg2 !== undefined) payload.arg2 = d.arg2;
      if (d.args !== undefined) payload.args = d.args.split(',');
      void doAction(type, payload);
    }
  });

  void ensureAssets();
  void refreshState(true);
  setInterval(() => {
    if (!document.hidden && openPanel !== 'poster') {
      void ensureAssets();
  void refreshState(true);
    }
  }, 30000);
})();
