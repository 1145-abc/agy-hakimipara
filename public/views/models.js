// ── 模型与思考强度配置 ──────────────────────────────────────────────────────
let currentBackend = 'agy-cli';
let currentLiveModel = '';
let currentLiveEffort = '';
let currentActiveTurns = 0;
let lastKnownStatus = null;
let msActiveProvider = '';

function getEffectiveEngineMode(status) {
  const s = status || lastKnownStatus;
  const fromStatus = String(s?.agy?.backend || s?.agy?.backendMode || '').trim();
  if (fromStatus === 'openai-compat' || fromStatus === 'gemini-api' || fromStatus === 'client-ls' || fromStatus === 'agy-cli') {
    return fromStatus;
  }
  if (msActiveProvider === 'openai-compat' || msActiveProvider === 'gemini-api') {
    return msActiveProvider;
  }
  return fromStatus;
}

function isExternalEngineActive(status) {
  const mode = getEffectiveEngineMode(status);
  return mode === 'openai-compat' || mode === 'gemini-api';
}

function formatModelBadge(model, effort) {
  const m = String(model || '').trim();
  const e = String(effort || '').trim();
  if (!m) return '模型未指定';
  return e && e !== 'none' ? `${m} · ${e}` : m;
}

function updateLiveModelChip(model, effort) {
  if (model) currentLiveModel = String(model);
  if (effort !== undefined) currentLiveEffort = String(effort);
  const chip = document.getElementById('liveCurrentModel');
  if (chip) chip.textContent = formatModelBadge(currentLiveModel, currentLiveEffort);
}

function updateLiveActiveBadge(count) {
  const n = Math.max(0, Number(count) || 0);
  currentActiveTurns = n;
  const badge = document.getElementById('liveActiveCount');
  if (badge) {
    badge.textContent = String(n);
    badge.classList.toggle('live-busy', n > 0);
    badge.title = n > 0 ? `${n} 个回合正在思考中` : '当前无活跃回合';
  }
  const abortBtn = document.getElementById('liveAbortBtn');
  if (abortBtn) {
    abortBtn.classList.toggle('is-live-idle', n === 0);
  }
}

function applyBackendBranding(status) {
  const effStatus = status || lastKnownStatus;
  const isAgy = (effStatus?.backend || currentBackend) === 'agy-cli';
  const agyMode = getEffectiveEngineMode(effStatus);
  const isOpenAi = isAgy && agyMode === 'openai-compat';
  const isGeminiApi = isAgy && agyMode === 'gemini-api';
  const quotaFallback = Boolean(isAgy && effStatus?.agy?.quotaFallbackActive);
  const useClientLs = isAgy && agyMode === 'client-ls';
  const brandSub = document.getElementById('brandSubtitle');
  const bottomSub = document.getElementById('sidebarBottomSub');
  const metricLabel = document.getElementById('metricDshLabel');
  const dshTitle = document.getElementById('engineSectionTitle');
  if (brandSub) {
    brandSub.textContent = isOpenAi
      ? 'By Bilibili 陆嘉静 · OpenAI API'
      : (isGeminiApi
        ? 'By Bilibili 陆嘉静 · Gemini API'
        : (quotaFallback
          ? 'By Bilibili 陆嘉静 · API 兜底中'
          : (useClientLs ? 'By Bilibili 陆嘉静 · 内置引擎' : 'By Bilibili 陆嘉静 · AGY 引擎')));
  }
  if (bottomSub) {
    const linkLabel = isOpenAi
      ? 'QQ ↔ OpenAI 兼容 API'
      : (isGeminiApi
        ? 'QQ ↔ Gemini 官方 API'
        : (quotaFallback
          ? 'QQ ↔ 外部 API 额度兜底'
          : (useClientLs ? 'QQ ↔ 客户端内置引擎' : 'QQ ↔ AGY 独立引擎')));
    bottomSub.innerHTML = '<span class="local-dot"></span>' + linkLabel;
  }
  if (metricLabel) {
    metricLabel.textContent = isOpenAi
      ? 'OpenAI 兼容引擎'
      : (isGeminiApi
        ? 'Google Gemini API'
        : (quotaFallback
          ? 'AGY 引擎 (API 兜底)'
          : (useClientLs ? 'Antigravity 内置引擎' : 'AGY 推理引擎')));
  }
  if (dshTitle) dshTitle.textContent = (isOpenAi || isGeminiApi) ? '主聊天模型选择' : '模型与思考强度';
}

const MS_EFFORT_DEFS = [
  { id: 'low',    paths: ['M13 2 4 14h7l-1 8 9-12h-7l1-8z'], title: '低',    badge: '',     desc: '秒回，适合日常闲聊' },
  { id: 'medium', paths: ['M4 7h16', 'M4 17h16', 'M9 4v6', 'M15 14v6'], title: '中', badge: '',     desc: '均衡，推荐默认' },
  { id: 'high',   paths: ['M9.5 3a3.5 3.5 0 0 0-3.3 4.7A3.5 3.5 0 0 0 5 14.3 3.5 3.5 0 0 0 9.5 21h.5V3h-.5Z', 'M14.5 3a3.5 3.5 0 0 1 3.3 4.7 3.5 3.5 0 0 1 1.2 6.6A3.5 3.5 0 0 1 14.5 21H14V3h.5Z'], title: '高',   badge: '慢速', desc: '深度思考，群聊较慢' },
  { id: 'xhigh',  paths: ['m12 2.5 2.1 5.4 5.4 2.1-5.4 2.1-2.1 5.4-2.1-5.4-5.4-2.1 5.4-2.1 2.1-5.4Z', 'M19 16v4', 'M17 18h4'], title: '极高', badge: '慢速', desc: '最深推演，群聊很慢' },
  { id: 'max',    paths: ['M12 2.5c2.2 3.4 5.5 5.6 5.5 10.2a5.5 5.5 0 1 1-11 0c0-2.6 1.3-4.8 2.8-6.4.4 1.8 1.5 2.7 2.7 2.7.5-2.1.4-4.3 0-6.5Z'], title: '最大',   badge: '',     desc: '极限思考预算' },
];

function buildEffortSfGlyph(paths) {
  const ns = 'http://www.w3.org/2000/svg';
  const mk = (tag) => (typeof document.createElementNS === 'function' ? document.createElementNS(ns, tag) : document.createElement(tag));
  const svg = mk('svg');
  if (svg.classList && svg.classList.add) svg.classList.add('lg-sf-ico');
  if (svg.setAttribute) {
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.75');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
  }
  for (const d of (paths || [])) {
    const p = mk('path');
    if (p.setAttribute) p.setAttribute('d', d);
    if (svg.appendChild) svg.appendChild(p);
  }
  return svg;
}

const MS_FAMILY_DESCRIPTIONS = {
  'gemini-4-neon': '旗舰高频群聊主力 · 反应敏锐懂梗',
  'gemini-4-carbon': '全能深度均衡 · 长上下文最稳',
  'gemini-4-argon': '严谨逻辑推理 · 深度事实核查',
  'gemini-4-hydrogen': '高性价比全能主力 · 日常挂机推荐',
  'gemini-3.8-flash': '轻量极速秒回 · 日常挂机最省',
  'claude-opus-5-5': '殿堂级细腻文笔 · 极高活人角色感',
  'claude-sonnet-5-5': '自然灵动口语 · 均衡角色扮演',
  'gemini-pro-orchestrator-neon': '多步任务编排路由 · Neon 内核',
  'gemini-pro-orchestrator': '多步任务编排路由 · Carbon 内核',
  'gemini-pro-orchestrator-argon': '多步任务编排路由 · Argon 内核',
  'gpt-oss-120b': '120B 开源大参数对话模型',
};

let msFamilies = [];
let msSelectedBaseId = '';
let msSelectedEffort = 'medium';
let msVendorFilter = 'all';
let msAdvertisedEfforts = ['low', 'medium', 'high', 'xhigh'];

const GEMINI_LOGO_SVG = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><defs><clipPath id="g"><path d="M12 1C12.35 6.8 17.2 11.65 23 12C17.2 12.35 12.35 17.2 12 23C11.65 17.2 6.8 12.35 1 12C6.8 11.65 11.65 6.8 12 1Z"/></clipPath><radialGradient id="gr" cx=".5" cy=".08" r=".65"><stop offset="0" stop-color="#EA4335"/><stop offset="1" stop-color="#EA4335" stop-opacity="0"/></radialGradient><radialGradient id="gy" cx=".08" cy=".5" r=".65"><stop offset="0" stop-color="#FBBC04"/><stop offset="1" stop-color="#FBBC04" stop-opacity="0"/></radialGradient><radialGradient id="gg" cx=".5" cy=".92" r=".65"><stop offset="0" stop-color="#34A853"/><stop offset="1" stop-color="#34A853" stop-opacity="0"/></radialGradient><radialGradient id="gb" cx=".92" cy=".5" r=".65"><stop offset="0" stop-color="#4285F4"/><stop offset="1" stop-color="#4285F4" stop-opacity="0"/></radialGradient></defs><g clip-path="url(#g)"><rect width="24" height="24" fill="#4285F4"/><rect width="24" height="24" fill="url(#gy)"/><rect width="24" height="24" fill="url(#gg)"/><rect width="24" height="24" fill="url(#gr)"/><rect width="24" height="24" fill="url(#gb)"/></g></svg>');
const CLAUDE_LOGO_SVG = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#D97757" stroke-width="1.9" stroke-linecap="round"><path d="M12 2.2V8.2M12 15.8V21.8M2.2 12H8.2M15.8 12H21.8M5.1 5.1L9.3 9.3M14.7 14.7L18.9 18.9M18.9 5.1L14.7 9.3M9.3 14.7L5.1 18.9M8.3 3.1L10.5 8.5M13.5 15.5L15.7 20.9M20.9 8.3L15.5 10.5M8.5 13.5L3.1 15.7M15.7 3.1L13.5 8.5M10.5 15.5L8.3 20.9M20.9 15.7L15.5 13.5M8.5 10.5L3.1 8.3"/></svg>');

const MS_VENDOR_LOGOS = {
  gemini: GEMINI_LOGO_SVG,
  claude: CLAUDE_LOGO_SVG,
};

function splitModelAndEffort(rawId, rawName = '') {
  const id = String(rawId || '').trim();
  const m = id.match(/^(.*?)-(low|medium|high|xhigh|max)$/i);
  const baseId = m ? m[1] : id;
  const suffixEffort = m ? m[2].toLowerCase() : '';
  // Strip trailing " (Low)" / " (Medium)" / " (High)" / " (XHigh)" / " - High" from display name!
  let cleanName = String(rawName || baseId)
    .replace(/\s*[\(\[（【]\s*(?:low|medium|high|xhigh|max|低|中|高|极高|最大)\s*[\)\]）】]\s*$/i, '')
    .replace(/\s+-\s+(?:low|medium|high|xhigh|max)\s*$/i, '')
    .trim();
  if (!cleanName) cleanName = baseId;
  const lowBase = baseId.toLowerCase();
  let vendor = 'other';
  let vendorIcon = '';
  let vendorText = '◎ 其他';
  if (lowBase.includes('gemini')) {
    vendor = 'gemini';
    if (lowBase.includes('orchestrator')) {
      vendorText = '◎ Orchestrator';
    } else {
      vendorIcon = 'gemini';
      vendorText = 'Google';
    }
  } else if (lowBase.includes('claude')) {
    vendor = 'claude';
    vendorIcon = 'claude';
    vendorText = 'Anthropic';
  } else if (lowBase.includes('gpt')) {
    vendor = 'other';
    vendorText = '◇ GPT';
  }
  return { id, baseId, suffixEffort, cleanName, vendor, vendorIcon, vendorText, vendorLabel: vendorText };
}

function buildModelFamilies(models, currentFullModel) {
  const map = new Map();
  const externalActive = isExternalEngineActive();
  const list = Array.isArray(models) ? models.filter((x) => x && x.id) : [];
  for (const item of list) {
    const rawLow = String(item.id || '').trim().toLowerCase();
    if (!externalActive && (rawLow === 'gemini-pro-orchestrator-argon' || /^gpt(?:-|_|$)/.test(rawLow) || rawLow.includes('gpt-oss'))) continue;
    const sp = splitModelAndEffort(item.id, item.name);
    let fam = map.get(sp.baseId);
    if (!fam) {
      fam = {
        baseId: sp.baseId,
        cleanName: sp.cleanName,
        vendor: sp.vendor,
        vendorIcon: sp.vendorIcon,
        vendorText: sp.vendorText,
        vendorLabel: sp.vendorLabel,
        desc: MS_FAMILY_DESCRIPTIONS[sp.baseId.toLowerCase()] || String(item.group || '通用对话与推理模型'),
        variants: {},
        standaloneId: '',
      };
      map.set(sp.baseId, fam);
    }
    if (sp.suffixEffort) {
      fam.variants[sp.suffixEffort] = sp.id;
    } else {
      fam.standaloneId = sp.id;
    }
  }
  const curSp = splitModelAndEffort(currentFullModel, currentFullModel);
  // 仅当后端尚未返回任何可用模型清单（离线空表）时才用当前配置模型兜底；
  // 外部 API 直连模式下若当前填写的自定义模型不在 /models 列表中，也保留该卡片便于切换。
  const allowFallbackCard = externalActive
    ? Boolean(curSp.baseId && !map.has(curSp.baseId))
    : Boolean(list.length === 0 && curSp.baseId && !/^gpt(?:-|_|$)|gpt-oss/i.test(curSp.baseId) && !map.has(curSp.baseId));
  if (allowFallbackCard) {
    const extraFam = {
      baseId: curSp.baseId,
      cleanName: curSp.cleanName,
      vendor: curSp.vendor,
      vendorIcon: curSp.vendorIcon,
      vendorText: curSp.vendorText,
      vendorLabel: curSp.vendorLabel,
      desc: '当前配置模型',
      variants: curSp.suffixEffort ? { [curSp.suffixEffort]: curSp.id } : {},
      standaloneId: curSp.suffixEffort ? '' : curSp.id,
    };
    map.set(curSp.baseId, extraFam);
  }
  return [...map.values()];
}

function getStandaloneSupportedEfforts(fam) {
  const id = String(fam?.baseId || '').toLowerCase();
  if (id.includes('neon') || id.includes('hydrogen')) {
    return ['low', 'medium', 'high', 'xhigh'];
  }
  return ['low', 'medium', 'high'];
}

function getFamilySupportedEfforts(fam) {
  if (!fam) return ['low', 'medium', 'high', 'xhigh'];
  const varKeys = Object.keys(fam.variants || {});
  if (varKeys.length > 0) return varKeys;
  return getStandaloneSupportedEfforts(fam);
}

function resolveModelFamilyRoute(baseId, desiredEffort = 'medium') {
  const fam = msFamilies.find((f) => f.baseId === baseId) || msFamilies[0] || null;
  let finalModelId = baseId || '';
  let finalEffort = String(desiredEffort || 'medium').trim().toLowerCase();
  if (!finalEffort || finalEffort === 'none') finalEffort = 'medium';
  if (fam) {
    const varKeys = Object.keys(fam.variants || {});
    if (varKeys.length > 0) {
      if (!fam.variants[finalEffort]) {
        const order = (finalEffort === 'max' || finalEffort === 'xhigh')
          ? ['xhigh', 'high', 'medium', 'low', 'max']
          : (finalEffort === 'low' ? ['low', 'medium', 'high', 'xhigh', 'max'] : ['medium', 'high', 'low', 'xhigh', 'max']);
        finalEffort = order.find((k) => Boolean(fam.variants[k])) || varKeys[0];
      }
      finalModelId = fam.variants[finalEffort];
    } else {
      const allowed = getStandaloneSupportedEfforts(fam);
      if (!allowed.includes(finalEffort)) {
        finalEffort = allowed.includes('high') && finalEffort === 'xhigh' ? 'high' : 'medium';
      }
      finalModelId = fam.standaloneId || fam.baseId;
    }
  }
  return { fam, modelId: finalModelId, effort: finalEffort };
}

function syncResolvedModelInputs() {
  const resolved = resolveModelFamilyRoute(msSelectedBaseId, msSelectedEffort);
  msSelectedEffort = resolved.effort;
  const finalModelId = resolved.modelId;
  const finalEffort = resolved.effort;
  const hidModel = document.getElementById('dshModelSelect');
  const hidEffort = document.getElementById('dshEffortSelect');
  const prevEl = document.getElementById('msResolvedIdPreview');
  if (hidModel) hidModel.value = finalModelId;
  if (hidEffort) hidEffort.value = finalEffort;
  if (prevEl) {
    prevEl.textContent = finalModelId
      ? (isExternalEngineActive() ? `${finalModelId} (API 直连)` : `${finalModelId} (effort=${finalEffort})`)
      : '—';
  }
}

const __reducedMotionQuery = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;

function pulseElementClass(el, cls = 'is-just-selected', dur = 600) {
  if (!el || (__reducedMotionQuery && __reducedMotionQuery.matches)) return;
  if (el.__msPulseTimer) clearTimeout(el.__msPulseTimer);
  el.classList.remove(cls);
  void el.offsetWidth;
  el.classList.add(cls);
  el.__msPulseTimer = setTimeout(() => {
    el.classList.remove(cls);
    el.__msPulseTimer = null;
  }, dur);
}

const MS_CONFIG_GRID_COLS = 5;

function renderModelStudioUI({ reason = 'init' } = {}) {
  const grid = document.getElementById('msModelGrid');
  const track = document.getElementById('msEffortTrack');
  const hint = document.getElementById('msEffortSupportHint');
  const prevEl = document.getElementById('msResolvedIdPreview');
  const beforePreview = prevEl ? prevEl.textContent : '';
  if (!grid || !track) return;

  syncResolvedModelInputs();
  const curFam = msFamilies.find((f) => f.baseId === msSelectedBaseId) || null;

  // 合并 Google / Orchestrator 为一行，各组按从弱到强排序（氢排第 1）
  msVendorFilter = 'all';
  const getModelStrengthRank = (fam) => {
    const id = `${fam?.baseId || ''} ${fam?.cleanName || ''}`.toLowerCase();
    const isOrch = id.includes('orchestrator');
    if (fam?.vendor === 'gemini' || isOrch) {
      if (!isOrch && id.includes('hydrogen')) return 10;
      if (!isOrch && id.includes('neon')) return 20;
      if (!isOrch && id.includes('carbon')) return 30;
      if (isOrch && id.includes('neon')) return 40;
      if (isOrch && id.includes('carbon')) return 50;
      return 60;
    }
    if (fam?.vendor === 'claude') {
      if (id.includes('haiku')) return 10;
      if (id.includes('sonnet')) return 20;
      if (id.includes('opus')) return 30;
      return 40;
    }
    return 50;
  };
  const groupDefs = [
    { key: 'google', label: 'Google / Orchestrator', match: (f) => f.vendor === 'gemini' || String(f.baseId || '').toLowerCase().includes('orchestrator') },
    { key: 'anthropic', label: 'Anthropic', match: (f) => f.vendor === 'claude' },
    { key: 'other', label: '其他模型', match: (f) => f.vendor !== 'gemini' && f.vendor !== 'claude' && !String(f.baseId || '').toLowerCase().includes('orchestrator') },
  ];
  const groupedRows = [];
  for (const gd of groupDefs) {
    const items = msFamilies.filter(gd.match).sort((a, b) => getModelStrengthRank(a) - getModelStrengthRank(b));
    if (items.length > 0) groupedRows.push({ key: gd.key, label: gd.label, items });
  }
  const orderedFams = groupedRows.flatMap((g) => g.items);
  const layoutSig = groupedRows.map((g) => `${g.key}:${g.items.map((x) => x.baseId).join(',')}`).join('|');
  const existingCards = Array.from(grid.querySelectorAll('button.ms-model-card'));
  const sameModelLayout =
    orderedFams.length > 0 &&
    grid.dataset.vendorFilter === layoutSig &&
    existingCards.length === orderedFams.length &&
    existingCards.every((el, idx) => el.dataset.baseId === orderedFams[idx].baseId);

  if (!orderedFams.length) {
    delete grid.dataset.vendorFilter;
    grid.innerHTML = window.__msCatalogLoaded
      ? '<div class="meta">该分类下暂无可选模型</div>'
      : '<div class="meta">正在读取可用基座模型库…</div>';
  } else if (sameModelLayout) {
    existingCards.forEach((btn, idx) => {
      const fam = orderedFams[idx];
      const isSel = fam.baseId === msSelectedBaseId;
      const wasSel = btn.classList.contains('is-selected');
      btn.classList.toggle('is-selected', isSel);
      btn.setAttribute('aria-checked', String(isSel));
      if (isSel && (!wasSel || reason === 'select-model')) {
        pulseElementClass(btn, 'is-just-selected', 620);
      }
    });
  } else {
    grid.replaceChildren();
    grid.dataset.vendorFilter = layoutSig;
    for (const grp of groupedRows) {
      const grpWrap = document.createElement('div');
      grpWrap.className = 'ms-vendor-group';
      const grpSpan = Math.min(Math.max(grp.items.length, 1), MS_CONFIG_GRID_COLS);
      grpWrap.style.gridColumn = grpSpan >= MS_CONFIG_GRID_COLS ? '1 / -1' : `span ${grpSpan}`;

      const grpHead = document.createElement('div');
      grpHead.className = 'ms-vendor-group-head';
      grpHead.textContent = grp.label;
      grpWrap.appendChild(grpHead);

      const grpGrid = document.createElement('div');
      grpGrid.className = 'ms-vendor-group-grid';
      grpGrid.dataset.cols = String(Math.min(Math.max(grp.items.length, 1), 5));

      for (const fam of grp.items) {
        const isSel = fam.baseId === msSelectedBaseId;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.dataset.baseId = fam.baseId;
        btn.className = 'ms-model-card' + (isSel ? ' is-selected' : '');
        btn.setAttribute('role', 'radio');
        btn.setAttribute('aria-checked', String(isSel));

        const top = document.createElement('div');
        top.className = 'ms-card-top';
        const mName = document.createElement('div');
        mName.className = 'ms-model-name';
        mName.textContent = fam.cleanName;
        const chk = document.createElement('span');
        chk.className = 'ms-check-dot';
        chk.setAttribute('aria-hidden', 'true');
        chk.textContent = '✓';
        top.append(mName, chk);

        const mDesc = document.createElement('div');
        mDesc.className = 'ms-model-desc';
        mDesc.textContent = fam.desc;

        btn.append(top, mDesc);
        btn.addEventListener('click', () => {
          const changedModel = msSelectedBaseId !== fam.baseId;
          msSelectedBaseId = fam.baseId;
          renderModelStudioUI({ reason: changedModel ? 'select-model' : 'reselect-model' });
          if (changedModel && typeof window.autoSaveModelSelection === 'function') {
            window.autoSaveModelSelection();
          }
        });
        grpGrid.appendChild(btn);
      }
      grpWrap.appendChild(grpGrid);
      grid.appendChild(grpWrap);
    }
  }

  // 思考强度放到最后一组模型右侧的剩余列（剩余不足 2 列时独占一行）
  const effortRow = document.querySelector('#section-engine .ms-effort-row');
  if (effortRow && effortRow.style && groupedRows.length) {
    const lastCount = groupedRows[groupedRows.length - 1].items.length;
    const used = lastCount % MS_CONFIG_GRID_COLS || MS_CONFIG_GRID_COLS;
    const remain = MS_CONFIG_GRID_COLS - used;
    effortRow.style.gridColumn = remain >= 2 ? `span ${remain}` : '1 / -1';
    effortRow.classList.toggle('is-inline', remain >= 2);
  }

  // 2. 原地复用或渲染独立思考程度档位卡
  const famVarKeys = curFam ? Object.keys(curFam.variants) : [];
  const isStandaloneOnly = Boolean(curFam && famVarKeys.length === 0);
  const standaloneEfforts = curFam ? getStandaloneSupportedEfforts(curFam) : ['low', 'medium', 'high', 'xhigh'];
  const activeSupportedKeys = !curFam
    ? ['low', 'medium', 'high', 'xhigh']
    : (isStandaloneOnly ? standaloneEfforts : famVarKeys);

  if (hint) {
    const extMode = getEffectiveEngineMode();
    const nextHint = curFam
      ? (isExternalEngineActive()
        ? `${extMode === 'gemini-api' ? 'Gemini API' : 'OpenAI 兼容 API'} 直连 · 由服务端决定`
        : `${activeSupportedKeys.length} 档可用`)
      : '';
    if (hint.textContent !== nextHint) {
      hint.textContent = nextHint;
      if (reason === 'select-model' && typeof window.animateSubPanel === 'function') {
        window.animateSubPanel(hint);
      }
    }
  }

  // Max 档仅在模型自身真实具备 -max 变体时展示；Orchestrator (Neon) 支持 4 档，Orchestrator (Carbon) 支持 3 档
  const effortsToRender = MS_EFFORT_DEFS.filter((def) => def.id !== 'max' || famVarKeys.includes('max'));
  track.style.setProperty('--ms-eff-cols', String(effortsToRender.length));

  let thumbEl = track.querySelector(':scope > .ms-lg-thumb');
  const existingPills = Array.from(track.querySelectorAll('button.ms-effort-pill'));
  const sameEffortLayout =
    Boolean(thumbEl) &&
    existingPills.length === effortsToRender.length &&
    existingPills.every((el, idx) => el.dataset.effortId === effortsToRender[idx].id);

  if (sameEffortLayout) {
    existingPills.forEach((pill, idx) => {
      const def = effortsToRender[idx];
      const supported = activeSupportedKeys.includes(def.id);
      const selected = msSelectedEffort === def.id && supported;
      pill.classList.toggle('is-selected', selected);
      pill.disabled = !supported;
      pill.setAttribute('aria-checked', String(selected));
      pill.title = supported ? def.desc : '当前模型未开放';
    });
  } else {
    track.replaceChildren();
    thumbEl = document.createElement('div');
    thumbEl.className = 'ms-lg-thumb';
    thumbEl.setAttribute('aria-hidden', 'true');
    track.appendChild(thumbEl);

    for (const def of effortsToRender) {
      const supported = activeSupportedKeys.includes(def.id);
      const pill = document.createElement('button');
      pill.type = 'button';
      pill.dataset.effortId = def.id;
      const selected = msSelectedEffort === def.id && supported;
      pill.className = 'ms-effort-pill' + (selected ? ' is-selected' : '');
      pill.disabled = !supported;
      pill.setAttribute('role', 'radio');
      pill.setAttribute('aria-checked', String(selected));

      const st = document.createElement('strong');
      const headWrap = document.createElement('span');
      headWrap.className = 'ms-effort-head';
      headWrap.appendChild(buildEffortSfGlyph(def.paths));
      const titleSpan = document.createElement('span');
      titleSpan.textContent = def.title;
      headWrap.appendChild(titleSpan);
      if (def.badge) {
        const badgeSpan = document.createElement('span');
        badgeSpan.className = 'ms-effort-badge';
        badgeSpan.textContent = def.badge;
        headWrap.appendChild(badgeSpan);
      }
      st.appendChild(headWrap);
      // Apple 分段控件：仅保留短标签，说明收进悬停提示与无障碍标签
      pill.title = supported ? def.desc : '当前模型未开放';
      pill.setAttribute('aria-label', `${def.title}：${def.desc}`);
      pill.append(st);
      pill.addEventListener('click', () => {
        if (track.__suppressNextClick) {
          track.__suppressNextClick = false;
          return;
        }
        if (pill.disabled) return;
        const changedEffort = msSelectedEffort !== def.id;
        msSelectedEffort = def.id;
        renderModelStudioUI({ reason: 'select-effort' });
        if (changedEffort && typeof window.autoSaveModelSelection === 'function') {
          window.autoSaveModelSelection();
        }
      });
      track.appendChild(pill);
    }
  }

  // 驱动 Apple 液态玻璃水滴滑块二阶弹簧定位与拉伸形变
  syncLiquidEffortThumb({ immediate: reason === 'init' && !track.__lgThumbReady });

  if ((reason === 'select-model' || reason === 'select-effort') && prevEl && prevEl.textContent !== beforePreview) {
    if (typeof window.animateSubPanel === 'function') window.animateSubPanel(prevEl);
  }
}

// ── Apple iOS 26 / Kyant0 液态玻璃水滴滑块物理引擎（2D 二阶胡克弹簧 + pressProgress 鼓起浮升 + 速度耦合拉伸倾斜 + 指数橡皮筋边界阻尼）──
const __lgSlider = {
  ready: false,
  raf: 0,
  lastT: 0,
  pressed: false,
  dragging: false,
  pressP: 0, vPress: 0,
  gelX: 0, vGelX: 0, gelY: 0, vGelY: 0,
  skew: 0, vSkew: 0,
  overRatio: 0,
  x: 0, y: 0, w: 0, h: 0,
  vx: 0, vy: 0, vw: 0, vh: 0,
  tx: 0, ty: 0, tw: 0, th: 0,
  liveBaseW: 0, liveBaseH: 0,
  lastPaintW: -1, lastPaintH: -1,
  lastBorderRadius: '',
  lastLiveClass: false,
  lastVars: Object.create(null),
  cachedPills: null,
  cachedChildCount: -1,
  isBypassed() {
    const root = document.documentElement;
    if (Boolean(__reducedMotionQuery && __reducedMotionQuery.matches)) return true;
    if (!root) return false;
    if (root.classList?.contains('spring-reduced-motion')) return true;
    const variant = root.dataset ? root.dataset.themeVariant : root.getAttribute?.('data-theme-variant');
    return typeof variant === 'string' && variant.startsWith('google-');
  },
  isNoMagnetic() {
    const root = document.documentElement;
    return Boolean(root && ((root.dataset && root.dataset.noMagnetic === '1') || root.getAttribute?.('data-no-magnetic') === '1'));
  },
};

function setEffortTrackVar(track, prop, val) {
  if (__lgSlider.lastVars[prop] === val) return;
  __lgSlider.lastVars[prop] = val;
  track.style?.setProperty?.(prop, val);
}
const qEffortPress = (v) => (v <= 0.004 ? '0' : (v >= 0.985 ? '1' : (Math.round(v * 40) / 40).toFixed(3)));
const qEffortGel = (v) => (v <= 0.003 ? '0' : (Math.round(v * 60) / 60).toFixed(3));
const qEffortChroma = (v) => (v <= 0.01 ? '0' : (Math.round(v * 32) / 32).toFixed(3));
const qEffortSkew = (v) => (Math.abs(v) < 0.12 ? '0deg' : `${(Math.round(v * 4) / 4).toFixed(2)}deg`);

function getEffortTrackPills(track, force = false) {
  const len = track && track.children ? track.children.length : 0;
  if (force || !__lgSlider.cachedPills || len !== __lgSlider.cachedChildCount) {
    __lgSlider.cachedPills = track ? Array.from(track.querySelectorAll('button.ms-effort-pill')) : [];
    __lgSlider.cachedChildCount = track && track.children ? track.children.length : 0;
  }
  return __lgSlider.cachedPills;
}

function getEffortThumbEl(track) {
  if (!track) return null;
  if (track.__lgThumbEl && track.__lgThumbEl.parentElement === track) return track.__lgThumbEl;
  const found = track.querySelector(':scope > .ms-lg-thumb');
  track.__lgThumbEl = found || null;
  return track.__lgThumbEl;
}

function stepLiquidEffortThumb(now) {
  if (typeof __lgSlider.pendingDragFn === 'function') {
    const fn = __lgSlider.pendingDragFn;
    __lgSlider.pendingDragFn = null;
    fn();
  }
  const track = document.getElementById('msEffortTrack');
  const thumb = getEffortThumbEl(track);
  if (!track || !thumb || track.offsetParent === null) {
    __lgSlider.raf = 0;
    return;
  }
  if (__lgSlider.isBypassed()) {
    __lgSlider.x = __lgSlider.tx; __lgSlider.y = __lgSlider.ty;
    __lgSlider.w = __lgSlider.tw; __lgSlider.h = __lgSlider.th;
    __lgSlider.vx = 0; __lgSlider.vy = 0; __lgSlider.vw = 0; __lgSlider.vh = 0;
    __lgSlider.pressP = 0; __lgSlider.vPress = 0;
    __lgSlider.gelX = 0; __lgSlider.vGelX = 0; __lgSlider.gelY = 0; __lgSlider.vGelY = 0;
    __lgSlider.skew = 0; __lgSlider.vSkew = 0; __lgSlider.overRatio = 0;
    __lgSlider.lastLiveClass = false;
    track.classList?.remove?.('is-droplet-live');
    setEffortTrackVar(track, '--seg-press-p', '0');
    setEffortTrackVar(track, '--seg-gel', '0');
    setEffortTrackVar(track, '--seg-skew', '0deg');
    setEffortTrackVar(track, '--seg-chroma', '0');
    const restW = Math.max(20, __lgSlider.w);
    const restH = Math.max(20, __lgSlider.h);
    __lgSlider.liveBaseW = restW;
    __lgSlider.liveBaseH = restH;
    __lgSlider.lastPaintW = restW;
    __lgSlider.lastPaintH = restH;
    if (__lgSlider.lastBorderRadius !== '') { thumb.style.borderRadius = ''; __lgSlider.lastBorderRadius = ''; }
    thumb.style.width = `${restW.toFixed(2)}px`;
    thumb.style.height = `${restH.toFixed(2)}px`;
    const restTf = `translate3d(${__lgSlider.x.toFixed(2)}px, ${__lgSlider.y.toFixed(2)}px, 0) scale(1, 1)`;
    if (__lgSlider.lastTransform !== restTf) { thumb.style.transform = restTf; __lgSlider.lastTransform = restTf; }
    if (typeof window.__lgSyncDropletLens === 'function') window.__lgSyncDropletLens(track, { active: false });
    __lgSlider.raf = 0;
    return;
  }

  const rawDt = (now - __lgSlider.lastT) / 1000;
  __lgSlider.lastT = now;
  const dt = Math.min(0.032, Math.max(0.001, rawDt || 0.016));
  const subDt = dt * 0.25;
  // v3.5.0-beta.54: 点选跳档升级为近似临界阻尼弹簧 (k=465, c=37.5, zeta=0.87)，~24 帧丝滑着陆零尾端颤动
  const k = __lgSlider.dragging ? 780 : 465;
  const c = __lgSlider.dragging ? 42 : 37.5;
  const glideSpan = Math.max(28, (__lgSlider.tw || __lgSlider.w || 80) * 0.52);
  const glideP = Math.min(0.92, Math.hypot(__lgSlider.x - __lgSlider.tx, __lgSlider.y - __lgSlider.ty) / glideSpan);
  const tPress = (__lgSlider.pressed || __lgSlider.dragging) ? 1 : (glideP > 0.06 ? glideP : 0);
  const noMag = __lgSlider.isNoMagnetic();

  for (let s = 0; s < 4; s += 1) {
    __lgSlider.vx += (-k * (__lgSlider.x - __lgSlider.tx) - c * __lgSlider.vx) * subDt;
    __lgSlider.x += __lgSlider.vx * subDt;
    __lgSlider.vy += (-k * (__lgSlider.y - __lgSlider.ty) - c * __lgSlider.vy) * subDt;
    __lgSlider.y += __lgSlider.vy * subDt;
    __lgSlider.vw += (-k * (__lgSlider.w - __lgSlider.tw) - c * __lgSlider.vw) * subDt;
    __lgSlider.w += __lgSlider.vw * subDt;
    __lgSlider.vh += (-k * (__lgSlider.h - __lgSlider.th) - c * __lgSlider.vh) * subDt;
    __lgSlider.h += __lgSlider.vh * subDt;
    const kPress = tPress > __lgSlider.pressP ? 1850 : 210;
    const cPress = tPress > __lgSlider.pressP ? 86.0 : 29.0;
    __lgSlider.vPress += (-kPress * (__lgSlider.pressP - tPress) - cPress * __lgSlider.vPress) * subDt;
    __lgSlider.pressP += __lgSlider.vPress * subDt;
    const tGelX = noMag ? 0 : Math.min(0.145, Math.abs(__lgSlider.vx) * 0.000125);
    const tGelY = noMag ? 0 : Math.min(0.095, Math.abs(__lgSlider.vy) * 0.000095);
    __lgSlider.vGelX += (-240 * (__lgSlider.gelX - tGelX) - 31.0 * __lgSlider.vGelX) * subDt;
    __lgSlider.gelX += __lgSlider.vGelX * subDt;
    __lgSlider.vGelY += (-240 * (__lgSlider.gelY - tGelY) - 31.0 * __lgSlider.vGelY) * subDt;
    __lgSlider.gelY += __lgSlider.vGelY * subDt;
    const tSkew = noMag ? 0 : Math.max(-9.5, Math.min(9.5, -__lgSlider.vx * 0.0062 - __lgSlider.overRatio * 4.2));
    __lgSlider.vSkew += (-340 * (__lgSlider.skew - tSkew) - 21 * __lgSlider.vSkew) * subDt;
    __lgSlider.skew += __lgSlider.vSkew * subDt;
  }

  // 连续 pressProgress 鼓起浮升 (无缩放过冲) + 滞后 gelSpring 体积守恒拉伸 + 越界张力形变 + 动量倾斜
  const speedX = Math.abs(__lgSlider.vx);
  const speedY = Math.abs(__lgSlider.vy);
  const pClamped = Math.max(0, Math.min(1.02, __lgSlider.pressP));
  const gelXClamped = Math.max(0, Math.min(0.16, __lgSlider.gelX));
  const gelYClamped = Math.max(0, Math.min(0.11, __lgSlider.gelY));
  const absOver = Math.min(1, Math.abs(__lgSlider.overRatio));
  const pressSx = 1 + 0.088 * pClamped + absOver * 0.075;
  const pressSy = 1 + 0.165 * pClamped - absOver * 0.062;
  const velSx = noMag ? 1 : (1 + gelXClamped - gelYClamped * 0.52);
  const velSy = noMag ? 1 : (1 - gelXClamped * 0.56 + gelYClamped);
  const sx = Math.max(0.82, Math.min(1.44, velSx * pressSx));
  const sy = Math.max(0.80, Math.min(1.38, velSy * pressSy));
  const liftY = -1.55 * pClamped;
  const skewDeg = Math.max(-12, Math.min(12, __lgSlider.skew));
  const segGel = Math.min(0.25, gelXClamped + gelYClamped);

  const segChroma = Math.min(1.45, pClamped * 0.86 + Math.min(0.68, Math.max(speedX / 320, gelXClamped * 4.6)));
  const distRem = Math.hypot(__lgSlider.x - __lgSlider.tx, __lgSlider.y - __lgSlider.ty) + Math.abs(__lgSlider.w - __lgSlider.tw) * 0.5;
  const isLive = Boolean(distRem > 0.65 || pClamped > 0.08 || segChroma > 0.08 || segGel > 0.008 || __lgSlider.pressed || __lgSlider.dragging);
  const liveTextLens = Boolean(__lgSlider.pressed || __lgSlider.dragging || distRem > 2.2);
  const curW = Math.max(20, __lgSlider.w);
  const curH = Math.max(20, __lgSlider.h);
  const curY = __lgSlider.y + liftY;
  if (__lgSlider.lastLiveClass !== isLive) {
    __lgSlider.lastLiveClass = isLive;
    track.classList?.toggle?.('is-droplet-live', isLive);
  }
  setEffortTrackVar(track, '--seg-press-p', qEffortPress(pClamped));
  setEffortTrackVar(track, '--seg-gel', qEffortGel(segGel));
  setEffortTrackVar(track, '--seg-skew', qEffortSkew(skewDeg));
  setEffortTrackVar(track, '--seg-chroma', qEffortChroma(segChroma));
  if (speedX > 4) setEffortTrackVar(track, '--seg-dir', __lgSlider.vx >= 0 ? '1' : '-1');
  if (__lgSlider.liveBaseW <= 0) __lgSlider.liveBaseW = curW;
  if (__lgSlider.liveBaseH <= 0) __lgSlider.liveBaseH = curH;
  if (__lgSlider.lastPaintW < 0) {
    thumb.style.width = `${__lgSlider.liveBaseW.toFixed(2)}px`;
    __lgSlider.lastPaintW = __lgSlider.liveBaseW;
  }
  if (__lgSlider.lastPaintH < 0) {
    thumb.style.height = `${__lgSlider.liveBaseH.toFixed(2)}px`;
    __lgSlider.lastPaintH = __lgSlider.liveBaseH;
  }
  const ratioX = curW / __lgSlider.liveBaseW;
  const ratioY = curH / __lgSlider.liveBaseH;
  const effSx = sx * ratioX;
  const effSy = sy * ratioY;
  const tx = __lgSlider.x + (curW - __lgSlider.liveBaseW) * 0.5;
  const ty = curY + (curH - __lgSlider.liveBaseH) * 0.5;
  if (Math.abs(ratioX - 1) > 0.025 || Math.abs(ratioY - 1) > 0.025) {
    const br = `${(19 / Math.max(0.2, ratioX)).toFixed(1)}px / ${(19 / Math.max(0.2, ratioY)).toFixed(1)}px`;
    if (__lgSlider.lastBorderRadius !== br) {
      thumb.style.borderRadius = br;
      __lgSlider.lastBorderRadius = br;
    }
  } else if (__lgSlider.lastBorderRadius !== '') {
    thumb.style.borderRadius = '';
    __lgSlider.lastBorderRadius = '';
  }
  const nextTf = `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${effSx.toFixed(4)}, ${effSy.toFixed(4)}) skewX(${skewDeg.toFixed(2)}deg)`;
  if (__lgSlider.lastTransform !== nextTf) {
    thumb.style.transform = nextTf;
    __lgSlider.lastTransform = nextTf;
  }
  if (typeof window.__lgSyncDropletLens === 'function') {
    const lensOn = Boolean(isLive && liveTextLens);
    window.__lgSyncDropletLens(track, {
      active: lensOn,
      items: lensOn ? getEffortTrackPills(track) : null,
      x: __lgSlider.x,
      y: curY,
      w: curW,
      h: curH,
      sx,
      sy,
      skewDeg,
      radiusPx: 18,
    });
  }

  const targetSkewNow = noMag ? 0 : Math.max(-9.5, Math.min(9.5, -__lgSlider.vx * 0.0062 - __lgSlider.overRatio * 4.2));
  const settled =
    Math.abs(__lgSlider.x - __lgSlider.tx) < 0.15 &&
    Math.abs(__lgSlider.y - __lgSlider.ty) < 0.15 &&
    Math.abs(__lgSlider.w - __lgSlider.tw) < 0.15 &&
    Math.abs(__lgSlider.h - __lgSlider.th) < 0.15 &&
    speedX < 0.8 &&
    speedY < 0.8 &&
    Math.abs(__lgSlider.pressP - tPress) < 0.004 &&
    Math.abs(__lgSlider.vPress) < 0.025 &&
    Math.abs(__lgSlider.gelX) < 0.0025 &&
    Math.abs(__lgSlider.vGelX) < 0.018 &&
    Math.abs(__lgSlider.gelY) < 0.0025 &&
    Math.abs(__lgSlider.vGelY) < 0.018 &&
    Math.abs(__lgSlider.skew - targetSkewNow) < 0.06 &&
    Math.abs(__lgSlider.vSkew) < 0.16;

  if (settled) {
    __lgSlider.x = __lgSlider.tx;
    __lgSlider.y = __lgSlider.ty;
    __lgSlider.w = __lgSlider.tw;
    __lgSlider.h = __lgSlider.th;
    __lgSlider.vx = 0; __lgSlider.vy = 0; __lgSlider.vw = 0; __lgSlider.vh = 0;
    __lgSlider.pressP = tPress; __lgSlider.vPress = 0;
    __lgSlider.gelX = 0; __lgSlider.vGelX = 0; __lgSlider.gelY = 0; __lgSlider.vGelY = 0;
    __lgSlider.skew = targetSkewNow; __lgSlider.vSkew = 0;
    const stillLive = Boolean(tPress > 0.10 || __lgSlider.pressed || __lgSlider.dragging);
    __lgSlider.lastLiveClass = stillLive;
    track.classList?.toggle?.('is-droplet-live', stillLive);
    setEffortTrackVar(track, '--seg-press-p', qEffortPress(tPress));
    setEffortTrackVar(track, '--seg-gel', '0');
    setEffortTrackVar(track, '--seg-skew', qEffortSkew(targetSkewNow));
    if (tPress === 0 && Math.abs(targetSkewNow) < 0.01) {
      __lgSlider.liveBaseW = __lgSlider.w;
      __lgSlider.liveBaseH = __lgSlider.h;
      __lgSlider.lastPaintW = __lgSlider.w;
      __lgSlider.lastPaintH = __lgSlider.h;
      if (__lgSlider.lastBorderRadius !== '') { thumb.style.borderRadius = ''; __lgSlider.lastBorderRadius = ''; }
      thumb.style.width = `${__lgSlider.w.toFixed(2)}px`;
      thumb.style.height = `${__lgSlider.h.toFixed(2)}px`;
      __lgSlider.lastLiveClass = false;
      track.classList?.remove?.('is-droplet-live');
      setEffortTrackVar(track, '--seg-press-p', '0');
      setEffortTrackVar(track, '--seg-gel', '0');
      setEffortTrackVar(track, '--seg-skew', '0deg');
      setEffortTrackVar(track, '--seg-chroma', '0');
      thumb.style.transform = `translate3d(${__lgSlider.x.toFixed(2)}px, ${__lgSlider.y.toFixed(2)}px, 0) scale(1, 1)`;
      if (typeof window.__lgSyncDropletLens === 'function') window.__lgSyncDropletLens(track, { active: false });
    }
    __lgSlider.raf = 0;
  } else {
    __lgSlider.raf = requestAnimationFrame(stepLiquidEffortThumb);
  }
}

function wakeLiquidEffortThumb() {
  if (__lgSlider.isBypassed()) return;
  if (!__lgSlider.raf) {
    __lgSlider.lastT = performance.now();
    __lgSlider.raf = requestAnimationFrame(stepLiquidEffortThumb);
  }
}

function syncLiquidEffortThumb({ immediate = false } = {}) {
  const track = document.getElementById('msEffortTrack');
  const thumb = getEffortThumbEl(track);
  const activePill = track && track.querySelector('button.ms-effort-pill.is-selected');
  if (!track || !thumb || !activePill) return;
  getEffortTrackPills(track, true);
  // 页面处于其他导航视图（hidden）时直接退出，由 ResizeObserver 与 setConsolePage('overview') 在重新可见时单次校准，严禁挂载递归 rAF
  if (track.offsetParent === null || activePill.offsetWidth === 0) return;

  const nx = activePill.offsetLeft;
  const ny = activePill.offsetTop;
  const nw = activePill.offsetWidth;
  const nh = activePill.offsetHeight;
  __lgSlider.tx = nx;
  __lgSlider.ty = ny;
  __lgSlider.tw = nw;
  __lgSlider.th = nh;

  if (immediate || !track.__lgThumbReady || __lgSlider.isBypassed()) {
    track.__lgThumbReady = true;
    __lgSlider.x = nx; __lgSlider.y = ny; __lgSlider.w = nw; __lgSlider.h = nh;
    __lgSlider.vx = 0; __lgSlider.vy = 0; __lgSlider.vw = 0; __lgSlider.vh = 0;
    __lgSlider.pressP = 0; __lgSlider.vPress = 0;
    __lgSlider.gelX = 0; __lgSlider.vGelX = 0; __lgSlider.gelY = 0; __lgSlider.vGelY = 0;
    __lgSlider.skew = 0; __lgSlider.vSkew = 0; __lgSlider.overRatio = 0;
    __lgSlider.liveBaseW = nw; __lgSlider.liveBaseH = nh;
    __lgSlider.lastPaintW = nw; __lgSlider.lastPaintH = nh;
    if (__lgSlider.lastBorderRadius !== '') { thumb.style.borderRadius = ''; __lgSlider.lastBorderRadius = ''; }
    track.classList?.remove?.('is-droplet-live');
    track.style?.setProperty?.('--seg-press-p', '0');
    track.style?.setProperty?.('--seg-gel', '0');
    track.style?.setProperty?.('--seg-skew', '0deg');
    thumb.style.width = `${nw}px`;
    thumb.style.height = `${nh}px`;
    const snapTf = `translate3d(${nx}px, ${ny}px, 0) scale(1, 1)`;
    __lgSlider.lastTransform = snapTf;
    thumb.style.transform = snapTf;
    if (typeof window.__lgSyncDropletLens === 'function') window.__lgSyncDropletLens(track, { active: false });
    return;
  }
  if (!__lgSlider.dragging && Math.hypot(nx - __lgSlider.x, ny - __lgSlider.y) > 8) {
    __lgSlider.vPress = Math.max(__lgSlider.vPress, 3.5);
  }
  wakeLiquidEffortThumb();
}

(function bindLiquidEffortSliderInteractions() {
  const track = document.getElementById('msEffortTrack');
  if (!track) return;
  const MAX_OVER_PX = 9.5;
  const OVER_TAU_PX = 38.0;

  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(() => {
      if (!__lgSlider.dragging) syncLiquidEffortThumb({ immediate: true });
    }).observe(track);
  }

  track.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0) return;
    const allPills = getEffortTrackPills(track, true);
    const enabledPills = allPills.filter((p) => !p.disabled);
    if (!enabledPills.length) return;
    const clickedPill = ev.target.closest('button.ms-effort-pill');
    if (clickedPill && clickedPill.disabled) return;

    const startClientX = ev.clientX;
    const startClientY = ev.clientY;
    let lastClientX = ev.clientX;
    let lastClientY = ev.clientY;
    let lastMoveTs = performance.now();
    let gestureVx = 0;
    let moved = false;

    // v3.5.0-beta.40: 起拖时一次性快照轨道与档位胶囊盒模型，pointermove 全程 0 次 getBoundingClientRect / offsetLeft 读取
    const snapRect = track.getBoundingClientRect();
    const snapScaleX = track.offsetWidth > 0 ? snapRect.width / track.offsetWidth : 1;
    const snapScaleY = track.offsetHeight > 0 ? snapRect.height / track.offsetHeight : 1;
    const pillBoxes = enabledPills.map((p) => ({
      el: p,
      id: p.dataset.effortId,
      left: p.offsetLeft,
      top: p.offsetTop,
      width: p.offsetWidth,
      height: p.offsetHeight,
    }));

    if (typeof window !== 'undefined') window.__lgEffortDragging = true;
    if (!__lgSlider.isBypassed()) {
      __lgSlider.pressed = true;
      __lgSlider.overRatio = 0;
      track.classList.add('is-pressing');
      wakeLiquidEffortThumb();
    }

    const updateDragAt = (clientX, clientY) => {
      const relX = (clientX - snapRect.left) / (snapScaleX || 1);
      const relY = (clientY - snapRect.top) / (snapScaleY || 1);

      // 1. 先按指针 Y 坐标锁定最近的可用行（兼容窄屏 <= 680px 侧边栏 2x2 双行网格，防止滑入右侧禁用格时跨行跳回上一行）
      let bestRowTop = pillBoxes[0].top;
      let minRowDistY = Infinity;
      for (const b of pillBoxes) {
        const cy = b.top + b.height * 0.5;
        const dy = Math.abs(relY - cy);
        if (dy < minRowDistY) {
          minRowDistY = dy;
          bestRowTop = b.top;
        }
      }
      const rowPills = pillBoxes.filter((b) => Math.abs(b.top - bestRowTop) <= 10);
      const candidates = rowPills.length > 0 ? rowPills : pillBoxes;

      // 2. 在当前行可用档位内匹配水平最近项，并施加指数渐近橡皮筋边界阻尼与张力形变
      let nearestBox = candidates[0];
      let minDistX = Infinity;
      let rowMinLeft = Infinity;
      let rowMaxRight = -Infinity;
      for (const b of candidates) {
        const cx = b.left + b.width * 0.5;
        const dx = Math.abs(relX - cx);
        if (dx < minDistX) {
          minDistX = dx;
          nearestBox = b;
        }
        if (b.left < rowMinLeft) rowMinLeft = b.left;
        if (b.left + b.width > rowMaxRight) rowMaxRight = b.left + b.width;
      }

      const targetW = nearestBox.width;
      const targetH = nearestBox.height;
      const rawLeft = relX - targetW * 0.5;
      const maxAllowedLeft = Math.max(rowMinLeft, rowMaxRight - targetW);
      let clampedLeft = rawLeft;
      if (rawLeft < rowMinLeft) {
        const excess = rowMinLeft - rawLeft;
        const over = -MAX_OVER_PX * (1 - Math.exp(-excess / OVER_TAU_PX));
        clampedLeft = rowMinLeft + over;
        __lgSlider.overRatio = over / MAX_OVER_PX;
      } else if (rawLeft > maxAllowedLeft) {
        const excess = rawLeft - maxAllowedLeft;
        const over = MAX_OVER_PX * (1 - Math.exp(-excess / OVER_TAU_PX));
        clampedLeft = maxAllowedLeft + over;
        __lgSlider.overRatio = over / MAX_OVER_PX;
      } else {
        __lgSlider.overRatio = 0;
      }
      const nearestCenterY = nearestBox.top + targetH * 0.5;
      const rawDy = relY - nearestCenterY;
      const dampedDy = rawDy === 0
        ? 0
        : Math.sign(rawDy) * 4.5 * (1 - Math.exp(-Math.abs(rawDy) / 28));
      const dampedTop = nearestBox.top + dampedDy;

      __lgSlider.tx = clampedLeft;
      __lgSlider.ty = dampedTop;
      __lgSlider.tw = targetW;
      __lgSlider.th = targetH;
      if (__lgSlider.isBypassed()) {
        syncLiquidEffortThumb({ immediate: true });
      } else {
        wakeLiquidEffortThumb();
      }

      const nextId = nearestBox.id;
      if (nextId && nextId !== msSelectedEffort) {
        msSelectedEffort = nextId;
        for (const b of allPills) {
          const isSel = b === nearestBox.el;
          b.classList.toggle('is-selected', isSel);
          b.setAttribute('aria-checked', String(isSel));
        }
        syncResolvedModelInputs();
      }
    };

    const onMove = (mv) => {
      const nowTs = performance.now();
      const dt = Math.max(0.004, (nowTs - lastMoveTs) / 1000);
      gestureVx = gestureVx * 0.45 + ((mv.clientX - lastClientX) / dt) * 0.55;
      lastClientX = mv.clientX;
      lastClientY = mv.clientY;
      lastMoveTs = nowTs;
      if (!moved && Math.hypot(mv.clientX - startClientX, mv.clientY - startClientY) > 4) {
        moved = true;
        __lgSlider.dragging = true;
        track.classList.add('is-dragging');
      }
      if (moved) {
        if (__lgSlider.isBypassed()) {
          __lgSlider.pendingDragFn = null;
          updateDragAt(mv.clientX, mv.clientY);
        } else {
          const px = mv.clientX;
          const py = mv.clientY;
          __lgSlider.pendingDragFn = () => updateDragAt(px, py);
          wakeLiquidEffortThumb();
        }
      }
    };

    const onUp = (upEv) => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onUp, true);
      if (typeof window !== 'undefined') window.__lgEffortDragging = false;
      if (typeof __lgSlider.pendingDragFn === 'function') {
        const fn = __lgSlider.pendingDragFn;
        __lgSlider.pendingDragFn = null;
        fn();
      }
      __lgSlider.pressed = false;
      __lgSlider.overRatio = 0;
      track.classList.remove('is-pressing');
      if (moved) {
        track.__suppressNextClick = true;
        setTimeout(() => { track.__suppressNextClick = false; }, 0);
        __lgSlider.dragging = false;
        track.classList.remove('is-dragging');
        // Emil apple-design / gestures: 释放速度前向动量投射 + 速度无缝注入着陆弹簧
        const freshVx = (!upEv || upEv.type !== 'pointercancel') && (performance.now() - lastMoveTs) < 90 ? gestureVx : 0;
        if (Math.abs(freshVx) > 140) {
          updateDragAt(lastClientX + freshVx * 0.088, lastClientY);
          if (!__lgSlider.isBypassed() && !__lgSlider.isNoMagnetic()) {
            __lgSlider.vx += Math.max(-1400, Math.min(1400, freshVx * 0.36));
          }
        }
        syncLiquidEffortThumb({ immediate: false });
        const prevEl = document.getElementById('msResolvedIdPreview');
        if (prevEl && typeof window.animateSubPanel === 'function') window.animateSubPanel(prevEl);
        if (typeof window.autoSaveModelSelection === 'function') window.autoSaveModelSelection();
      } else if (!__lgSlider.isBypassed()) {
        wakeLiquidEffortThumb();
      }
    };

    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onUp, true);
  });
})();

// 首帧立即预渲染液态玻璃思考强度滑块轨道，避免等待 CLI 模型列表期间空白
renderModelStudioUI({ reason: 'init' });

// Bind vendor filter tabs once
document.querySelectorAll('#msVendorTabs [data-ms-vendor]').forEach((tabBtn) => {
  tabBtn.addEventListener('click', () => {
    msVendorFilter = tabBtn.dataset.msVendor || 'all';
    document.querySelectorAll('#msVendorTabs [data-ms-vendor]').forEach((b) => {
      b.classList.toggle('active', b === tabBtn);
    });
    renderModelStudioUI();
    if (typeof window.staggerRevealCards === 'function') {
      window.staggerRevealCards(
        document.querySelectorAll('#msModelGrid .ms-model-card, #msEffortTrack'),
        { baseDelay: 0, stepMs: 36, maxDelay: 380 }
      );
    }
  });
});

let msGlobalModelState = { model: '', effort: 'medium', provider: 'antigravity' };
let msSessionModelOverrides = {};
let msSessionTargets = [];
let msSelectedScopeKey = '';

const MS_EFFORT_SHORT_LABELS = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
  none: '默认',
};

function getModelDisplayParts(fullModelId, rawEffort = '') {
  const rawModel = String(fullModelId || '').trim();
  const sp = splitModelAndEffort(rawModel, rawModel);
  const matchedFam = msFamilies.find((f) => f.baseId === sp.baseId);
  const cleanName = matchedFam?.cleanName || sp.cleanName || rawModel || '未指定';
  let effort = sp.suffixEffort || String(rawEffort || msGlobalModelState.effort || 'medium').trim().toLowerCase();
  if (!effort || effort === 'none') effort = 'medium';
  const effortDef = MS_EFFORT_DEFS.find((d) => d.id === effort);
  const effortTitle = effortDef ? effortDef.title : effort;
  const effortShort = MS_EFFORT_SHORT_LABELS[effort] || effort;
  const shortName = formatShortModelName(cleanName);
  return {
    rawModel,
    baseId: sp.baseId,
    cleanName,
    shortName,
    effort,
    effortTitle,
    effortShort,
    summary: `${cleanName} · ${effortShort}`,
    shortSummary: `${shortName} · ${effortTitle}`,
  };
}

function formatShortModelName(cleanName) {
  const s = String(cleanName || '').trim();
  if (!s) return '未指定';
  const orch = /^Orchestrator\s*\(([^)]+)\)$/i.exec(s);
  if (orch) return `Orch · ${orch[1].trim()}`;
  return s
    .replace(/^Gemini\s+[\d.]+\s+/i, '')
    .replace(/^Claude\s+/i, '')
    .trim() || s;
}

function findSessionModelOverrideClient(key) {
  const k = String(key || '').trim();
  if (!k || !msSessionModelOverrides || typeof msSessionModelOverrides !== 'object') return null;
  const cands = [k];
  const m = /^(qq|wechat):(group|private):(\d+)$/i.exec(k);
  if (m) {
    const canon = `${m[1].toLowerCase()}:${m[2].toLowerCase()}:${m[3]}`;
    if (!cands.includes(canon)) cands.push(canon);
    if (m[1].toLowerCase() === 'qq') {
      const bare = `${m[2].toLowerCase()}:${m[3]}`;
      if (!cands.includes(bare)) cands.push(bare);
    }
  } else if (/^(group|private):(\d+)$/i.test(k)) {
    const qqCanon = `qq:${k.toLowerCase()}`;
    if (!cands.includes(qqCanon)) cands.push(qqCanon);
  }
  for (const c of cands) {
    const ov = msSessionModelOverrides[c];
    if (ov && typeof ov === 'object' && typeof ov.model === 'string' && ov.model.trim()) {
      return { model: ov.model.trim(), effort: String(ov.effort || '').trim().toLowerCase() };
    }
  }
  return null;
}

function getEffectiveModelForKey(key, explicitOverride = null) {
  const ov = (explicitOverride && typeof explicitOverride === 'object' && explicitOverride.model)
    ? explicitOverride
    : findSessionModelOverrideClient(key);
  const effectiveModel = ov?.model || msGlobalModelState.model || '';
  const effectiveEffort = ov?.effort || msGlobalModelState.effort || 'medium';
  const parts = getModelDisplayParts(effectiveModel, effectiveEffort);
  return {
    isCustom: Boolean(ov),
    model: effectiveModel,
    effort: parts.effort,
    ...parts,
  };
}

function resolveChatTargetMetaInfo(targetOrKey) {
  const target = (targetOrKey && typeof targetOrKey === 'object')
    ? targetOrKey
    : (msSessionTargets.find((t) => t.key === targetOrKey) || null);
  const key = String(target?.key || targetOrKey || '').trim();
  const parsed = /^(qq|wechat):(group|private):(\d+)$/i.exec(key);
  const platform = target?.platform || (parsed ? parsed[1].toLowerCase() : 'qq');
  const kind = target?.kind || (parsed ? parsed[2].toLowerCase() : (/group/i.test(key) ? 'group' : 'private'));
  const rawId = target?.rawId || (parsed ? parsed[3] : key.replace(/^(?:qq|wechat):(?:group|private):/i, ''));
  let displayName = String(target?.displayName || '').trim();
  if (!displayName && typeof getLiveSessionDisplayName === 'function') {
    displayName = String(getLiveSessionDisplayName(key) || '').trim();
  }
  if (!displayName && kind === 'group' && typeof obLoadedGroupsMeta !== 'undefined' && obLoadedGroupsMeta instanceof Map) {
    const gm = obLoadedGroupsMeta.get(`${platform}:${rawId}`) || obLoadedGroupsMeta.get(rawId);
    if (gm?.group_name) displayName = String(gm.group_name).trim();
  }
  if (!displayName && kind === 'private' && typeof obLoadedFriendsMeta !== 'undefined' && obLoadedFriendsMeta instanceof Map) {
    const fm = obLoadedFriendsMeta.get(`${platform}:${rawId}`) || obLoadedFriendsMeta.get(rawId);
    if (fm) displayName = String(fm.remark || fm.nickname || '').trim();
  }
  return {
    key,
    platform,
    kind,
    rawId,
    owner: Boolean(target?.owner),
    displayName: displayName || (kind === 'group' ? `群 ${rawId}` : `好友 ${rawId}`),
    hasName: Boolean(displayName),
  };
}

function renderModelScopeSidebar() {
  const listEl = document.getElementById('msScopeTargetList');
  const countEl = document.getElementById('msScopeCount');
  if (!listEl) return;

  const mergedMap = new Map();
  for (const t of msSessionTargets) {
    if (t && t.key) mergedMap.set(t.key, t);
  }
  for (const ok of Object.keys(msSessionModelOverrides || {})) {
    if (!mergedMap.has(ok) && /^(?:(?:qq|wechat):)?(?:group|private):\d+$/i.test(ok)) {
      mergedMap.set(ok, { key: ok });
    }
  }
  const targets = [...mergedMap.values()];
  if (countEl) countEl.textContent = `${targets.length} 个聊天`;

  const globalParts = getModelDisplayParts(msGlobalModelState.model, msGlobalModelState.effort);
  const itemsHtml = [];
  itemsHtml.push(
    `<button type="button" class="ms-scope-item${!msSelectedScopeKey ? ' is-active' : ''}" data-ms-scope-key="" role="option" aria-selected="${!msSelectedScopeKey ? 'true' : 'false'}">`
    + `<div class="ms-scope-item-top"><span class="ms-scope-name"><svg class="lg-sf-ico" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8M3.6 15h16.8"/><path d="M12 3a13.5 13.5 0 0 1 0 18M12 3a13.5 13.5 0 0 0 0 18"/></svg>全局默认</span></div>`
    + `<div class="ms-scope-sub"><span class="ms-scope-meta">默认基线</span><span class="ms-scope-model" title="${esc(globalParts.summary)}">${esc(globalParts.shortSummary)}</span></div>`
    + `</button>`
  );

  if (!targets.length) {
    itemsHtml.push(`<div class="meta ms-scope-empty">暂无白名单群聊或私聊</div>`);
  } else {
    for (const t of targets) {
      const info = resolveChatTargetMetaInfo(t);
      const eff = getEffectiveModelForKey(info.key, t.override);
      const isActive = msSelectedScopeKey === info.key;
      const typeLabel = info.kind === 'group' ? '群聊' : (info.owner ? '主人' : '私聊');
      const platPrefix = info.platform === 'wechat' ? '微信' : '';
      const scopeTypeShort = platPrefix ? `${platPrefix}${typeLabel}` : typeLabel;
      const scopeTypeFull = `${scopeTypeShort} · ${info.rawId}`;
      const badgeHtml = eff.isCustom
        ? '<span class="ms-scope-badge is-custom">独立</span>'
        : '<span class="ms-scope-badge is-follow">跟随</span>';
      itemsHtml.push(
        `<button type="button" class="ms-scope-item${isActive ? ' is-active' : ''}" data-ms-scope-key="${esc(info.key)}" role="option" aria-selected="${isActive ? 'true' : 'false'}">`
        + `<div class="ms-scope-item-top"><span class="ms-scope-name" title="${esc(info.displayName)} (${esc(scopeTypeFull)})">${esc(info.displayName)}</span>`
        + `${badgeHtml}</div>`
        + `<div class="ms-scope-sub"><span class="ms-scope-meta" title="${esc(scopeTypeFull)}">${esc(scopeTypeShort)}</span>${eff.isCustom ? `<span class="ms-scope-model" title="${esc(eff.summary)}">${esc(eff.shortSummary)}</span>` : ''}<span hidden aria-hidden="true"></span></div>`
        + `</button>`
      );
    }
  }

  listEl.innerHTML = itemsHtml.join('');
  listEl.querySelectorAll('[data-ms-scope-key]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextKey = String(btn.dataset.msScopeKey || '');
      selectModelStudioScope(nextKey, { animate: true });
    });
  });
}

function selectModelStudioScope(scopeKey, { animate = true } = {}) {
  const key = String(scopeKey || '').trim();
  msSelectedScopeKey = key;

  const scopeBadge = document.getElementById('msScopeActiveBadge');
  const resetBtn = document.getElementById('msScopeResetGlobal');
  const saveBtn = document.getElementById('dshEffortSave');
  const modelTextEl = document.getElementById('dshModelText');
  const effChipEl = document.getElementById('msActiveEffortChip');

  let activeModel = msGlobalModelState.model || '';
  let activeEffort = msGlobalModelState.effort || 'medium';

  if (key) {
    const info = resolveChatTargetMetaInfo(key);
    const eff = getEffectiveModelForKey(key);
    activeModel = eff.model || activeModel;
    activeEffort = eff.effort || activeEffort;
    if (scopeBadge) {
      const idText = info.kind === 'group' ? `群 ${info.rawId}` : `QQ ${info.rawId}`;
      scopeBadge.textContent = info.hasName ? info.displayName : idText;
      scopeBadge.title = `${idText} · ${eff.isCustom ? '已独立指定模型' : '当前跟随全局默认，修改后自动独立保存'}`;
      scopeBadge.className = `ms-scope-current-name${eff.isCustom ? ' is-custom' : ''}`;
      scopeBadge.hidden = false;
    }
    if (resetBtn) resetBtn.hidden = !eff.isCustom;
    if (saveBtn) saveBtn.textContent = '应用到此聊天';
  } else {
    if (scopeBadge) {
      scopeBadge.textContent = '全局默认';
      scopeBadge.title = '未单独指定模型的会话都将使用此配置';
      scopeBadge.className = 'ms-scope-current-name';
      scopeBadge.hidden = false;
    }
    if (resetBtn) resetBtn.hidden = true;
    if (saveBtn) saveBtn.textContent = '应用全局模型与思考强度';
  }

  const parts = getModelDisplayParts(activeModel, activeEffort);
  if (modelTextEl) modelTextEl.textContent = parts.cleanName || activeModel || '-';
  if (effChipEl) {
    effChipEl.textContent = isExternalEngineActive()
      ? (getEffectiveEngineMode() === 'gemini-api' ? '直连：Gemini API' : '直连：OpenAI API')
      : `思考：${parts.effortTitle}`;
  }

  const sp = splitModelAndEffort(activeModel, activeModel);
  const hasMatchedBase = Boolean(sp.baseId && msFamilies.some((f) => f.baseId === sp.baseId));
  if (hasMatchedBase) msSelectedBaseId = sp.baseId;
  else if (!msSelectedBaseId && msFamilies[0]?.baseId) msSelectedBaseId = msFamilies[0].baseId;
  msSelectedEffort = parts.effort || 'medium';

  document.querySelectorAll('#msScopeTargetList [data-ms-scope-key]').forEach((el) => {
    const active = String(el.dataset.msScopeKey || '') === msSelectedScopeKey;
    el.classList.toggle('is-active', active);
    el.setAttribute('aria-selected', active ? 'true' : 'false');
  });

  renderModelStudioUI({ reason: animate ? 'select-model' : 'init' });
}

function syncAllModelViews({ refreshWake = true } = {}) {
  renderModelScopeSidebar();
  selectModelStudioScope(msSelectedScopeKey, { animate: false });
  if (refreshWake && typeof renderV2WakeMonitor === 'function') {
    void renderV2WakeMonitor();
  }
}

async function saveSessionModelOverride(key, { model = '', effort = '', inherit = false } = {}) {
  const payload = inherit
    ? { key, inherit: true }
    : { key, model, reasoningEffort: effort };
  const r = await api('/api/engine/session-model', 'POST', payload);
  if (!r || !r.ok) {
    throw new Error(r?.error || '保存单聊模型失败');
  }
  if (r.sessionModelOverrides && typeof r.sessionModelOverrides === 'object') {
    msSessionModelOverrides = r.sessionModelOverrides;
  } else {
    if (inherit) delete msSessionModelOverrides[key];
    else msSessionModelOverrides[key] = { model: r.model || model, effort: r.reasoningEffort || effort };
  }
  const target = msSessionTargets.find((t) => t.key === (r.key || key));
  if (target) {
    target.override = inherit ? null : { model: r.model || model, effort: r.reasoningEffort || effort };
    target.effectiveModel = r.model || msGlobalModelState.model;
    target.effectiveEffort = r.reasoningEffort || msGlobalModelState.effort;
  }
  syncAllModelViews({ refreshWake: true });
  return r;
}

document.getElementById('msScopeResetGlobal')?.addEventListener('click', async function () {
  if (!msSelectedScopeKey) return;
  const msg = document.getElementById('dshEffortMsg');
  this.disabled = true;
  if (msg) {
    msg.textContent = '正在恢复跟随全局…';
    msg.className = 'meta';
  }
  try {
    const info = resolveChatTargetMetaInfo(msSelectedScopeKey);
    await saveSessionModelOverride(msSelectedScopeKey, { inherit: true });
    if (msg) {
      msg.textContent = `✅ 「${info.displayName}」已恢复跟随全局默认模型`;
      msg.className = 'meta ok';
    }
    if (typeof showConsoleToast === 'function') {
      showConsoleToast(`已将 ${info.displayName} 恢复跟随全局默认`);
    }
    pulseElementClass(document.getElementById('dshModelText'), 'is-ms-chip-pulse', 600);
    pulseElementClass(document.getElementById('msActiveEffortChip'), 'is-ms-chip-pulse', 600);
  } catch (err) {
    if (msg) {
      msg.textContent = '❌ ' + (err?.message || err);
      msg.className = 'meta err';
    }
  } finally {
    this.disabled = false;
  }
});

function populateDshModelSelect(models, currentModel, { stagger = false } = {}) {
  window.__msCatalogLoaded = true;
  msFamilies = buildModelFamilies(models, currentModel);
  const sp = splitModelAndEffort(currentModel, currentModel);
  const hasMatchedBase = Boolean(sp.baseId && msFamilies.some((f) => f.baseId === sp.baseId));
  msSelectedBaseId = hasMatchedBase ? sp.baseId : (msFamilies[0]?.baseId || '');
  if (sp.suffixEffort) {
    msSelectedEffort = sp.suffixEffort;
  }
  renderModelScopeSidebar();
  selectModelStudioScope(msSelectedScopeKey, { animate: false });
  if ((stagger || !window.__msInitialStaggered) && currentConsolePage === 'overview' && typeof window.staggerRevealCards === 'function') {
    window.__msInitialStaggered = true;
    window.staggerRevealCards(
      document.querySelectorAll('#msModelGrid .ms-model-card, #msEffortTrack'),
      { baseDelay: 20, stepMs: 36, maxDelay: 400 }
    );
  }
}

function formatProviderDisplayLabel(provider, backend) {
  const p = String(provider || '').trim().toLowerCase();
  const b = String(backend || '').trim().toLowerCase();
  if (p === 'gemini-api' || b === 'gemini-api') return 'Gemini API 直连';
  if (p === 'openai-compat' || b === 'openai-compat') return 'OpenAI API 直连';
  if (b === 'agy-cli') return 'CLI 引擎';
  if (!p || p === 'antigravity' || p === 'client-ls' || b === 'client-ls' || b === 'auto') return '客户端引擎';
  return String(provider || backend || '-').trim();
}

async function refreshDshModel(force = false, opts = {}) {
  const msgEl = document.getElementById('dshEffortMsg');
  try {
    const r = await api('/api/engine/model' + (force ? '?refresh=1' : ''));
    if (r.backend) currentBackend = String(r.backend);
    msActiveProvider = String(r.provider || '').trim();
    const isAgy = currentBackend === 'agy-cli';
    applyBackendBranding(lastKnownStatus ? { ...lastKnownStatus, backend: currentBackend } : { backend: currentBackend, agy: { backend: msActiveProvider } });

    const spActive = splitModelAndEffort(r.model || '', r.model || '');
    const activeEffort = spActive.suffixEffort || String(r.reasoningEffort || 'medium');

    const providerEl = document.getElementById('dshProviderText');
    if (providerEl) {
      const rawProvider = r.provider || (isAgy ? 'antigravity' : '-');
      providerEl.textContent = formatProviderDisplayLabel(rawProvider, currentBackend);
      providerEl.title = `引擎提供方：${rawProvider}`;
    }

    const models = Array.isArray(r.models) ? r.models : [];
    msAdvertisedEfforts = Array.isArray(r.options) && r.options.length ? r.options : ['low', 'medium', 'high', 'xhigh'];
    const normalizedEff = (!activeEffort || activeEffort === 'none') ? 'medium' : activeEffort;
    msGlobalModelState = {
      model: String(r.model || ''),
      effort: normalizedEff,
      provider: r.provider || (isAgy ? 'antigravity' : '-'),
    };
    msSessionModelOverrides = (r.sessionModelOverrides && typeof r.sessionModelOverrides === 'object')
      ? r.sessionModelOverrides
      : {};
    msSessionTargets = Array.isArray(r.sessionTargets) ? r.sessionTargets : [];
    if (
      msSelectedScopeKey
      && !msSessionTargets.some((t) => t.key === msSelectedScopeKey)
      && !findSessionModelOverrideClient(msSelectedScopeKey)
    ) {
      msSelectedScopeKey = '';
    }

    msSelectedEffort = normalizedEff;
    populateDshModelSelect(models, r.model);
    updateLiveModelChip(r.model || '', normalizedEff);

    document.getElementById('dshEffortNote').textContent = `已聚合 ${msFamilies.length} 款基座模型 · 选择后自动保存并热同步`;
    document.getElementById('dshEffortSideEffect').textContent = '';

    if (!opts.keepMsg && msgEl) {
      msgEl.textContent = force ? `已刷新模型库（${msFamilies.length} 款基座模型）` : '';
      msgEl.className = force ? 'meta ok' : 'meta';
    }
    if (isAgy && currentConsolePage === 'live' && !document.hidden && typeof ensureLiveStream === 'function') ensureLiveStream();
    return r;
  } catch (error) {
    if (msgEl) {
      msgEl.textContent = '读取失败：' + (error?.message ?? error);
      msgEl.className = 'meta err';
    }
    return null;
  }
}

