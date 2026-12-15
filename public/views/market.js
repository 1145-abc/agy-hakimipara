// ── 独立一级「插件商店」页面、本地插件安装与 GitHub MOD 仓库发布台控制器 (public/views/market.js) ─────
var marketState;
var marketTab;
var marketFilterMod;
var marketQuery;
var marketSearchComposing;
var marketLoadError;
var marketBusy;
var marketListRequest;
var marketHighlightPluginId;
var MARKET_TAB_ORDER;
var HIDDEN_PLUGINS_STORAGE_KEY;
var extGuideCache;
var __lastExtensionsPayload;
var MARKET_FALLBACK_MODULES;
var MKT_ICO;
var modPublishState;

function ensureMarketVarsInit() {
  if (marketState === undefined) marketState = null;
  if (!marketTab) marketTab = 'browse';
  if (marketFilterMod === undefined) marketFilterMod = '';
  if (marketQuery === undefined) marketQuery = '';
  if (marketSearchComposing === undefined) marketSearchComposing = false;
  if (marketLoadError === undefined) marketLoadError = '';
  if (marketBusy === undefined) marketBusy = false;
  if (marketHighlightPluginId === undefined) marketHighlightPluginId = '';
  if (!Array.isArray(MARKET_TAB_ORDER)) MARKET_TAB_ORDER = ['browse', 'installed', 'source'];
  if (!HIDDEN_PLUGINS_STORAGE_KEY) HIDDEN_PLUGINS_STORAGE_KEY = 'agy-hakimipara-hidden-plugins';
  if (!(extGuideCache instanceof Map)) extGuideCache = new Map();
  if (__lastExtensionsPayload === undefined) __lastExtensionsPayload = null;
  if (!modPublishState || typeof modPublishState !== 'object') {
    modPublishState = { currentId: '', lastInspected: null, busy: false };
  }
  if (!(window.__installedExtensionsMap instanceof Map)) window.__installedExtensionsMap = new Map();
  if (!window.__extCapsuleAliases || typeof window.__extCapsuleAliases !== 'object') {
    window.__extCapsuleAliases = Object.create(null);
  }
  if (!Array.isArray(MARKET_FALLBACK_MODULES)) {
    MARKET_FALLBACK_MODULES = [
      { id: 'daily', label: '日常工作台', description: '运行总览、实时围观、猫猫形象、长期记忆及日常效率类插件胶囊' },
      { id: 'behavior', label: '聊天行为', description: '发言模式、黑话词库、接梗互动与聊天节奏类插件胶囊' },
      { id: 'channels', label: '接入与频道', description: '机器人接入、群聊白名单、多平台频道与外部订阅桥接类插件胶囊' },
      { id: 'ops', label: '管理与运维', description: '令牌与花费、访问与安全、巡检备份、诊断工具及未归类插件胶囊' },
    ];
  }
  if (!MKT_ICO) {
    MKT_ICO = Object.freeze({
      download: '<svg class="lg-sf-ico" viewBox="0 0 24 24" aria-hidden="true" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="m7 11 5 5 5-5"/><path d="M5 20h14"/></svg>',
      upload: '<svg class="lg-sf-ico" viewBox="0 0 24 24" aria-hidden="true" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M12 16V4"/><path d="m7 9 5-5 5 5"/><path d="M4 16v2.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V16"/></svg>',
      send: '<svg class="lg-sf-ico" viewBox="0 0 24 24" aria-hidden="true" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/></svg>',
      package: '<svg class="lg-sf-ico" viewBox="0 0 24 24" aria-hidden="true" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Z"/><path d="M12 12v9"/><path d="m4 7.5 8 4.5 8-4.5"/></svg>',
      upgrade: '<svg class="lg-sf-ico" viewBox="0 0 24 24" aria-hidden="true" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="m8.5 11.5 3.5-3.5 3.5 3.5M12 8v8"/></svg>',
      refresh: '<svg class="lg-sf-ico" viewBox="0 0 24 24" aria-hidden="true" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>',
      sliders: '<svg class="lg-sf-ico" viewBox="0 0 24 24" aria-hidden="true" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h16M4 12h16M4 18h16"/><circle cx="9" cy="6" r="2"/><circle cx="15" cy="12" r="2"/><circle cx="10" cy="18" r="2"/></svg>',
      compass: '<svg class="lg-sf-ico" viewBox="0 0 24 24" aria-hidden="true" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><polygon points="16.2 7.8 14.1 14.1 7.8 16.2 9.9 9.9 16.2 7.8"/></svg>',
      globe: '<svg class="lg-sf-ico" viewBox="0 0 24 24" aria-hidden="true" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8M3.6 15h16.8"/><path d="M12 3a13.5 13.5 0 0 1 0 18M12 3a13.5 13.5 0 0 0 0 18"/></svg>',
      puzzle: '<svg class="lg-sf-ico" viewBox="0 0 24 24" aria-hidden="true" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="3.5" width="7" height="7" rx="1.6"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.6"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.6"/><path d="M17 14v6M14 17h6"/></svg>',
      shield: '<svg class="lg-sf-ico" viewBox="0 0 24 24" aria-hidden="true" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l8 3v6c0 4.8-3.4 8-8 9-4.6-1-8-4.2-8-9V6z"/><path d="m9 12 2 2 4-4"/></svg>',
      warn: '<svg class="lg-sf-ico" viewBox="0 0 24 24" aria-hidden="true" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="m10.3 3.9-8.1 14a2 2 0 0 0 1.7 3h16.2a2 2 0 0 0 1.7-3l-8.1-14a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4.5M12 17h.01"/></svg>',
      terminal: '<svg class="lg-sf-ico" viewBox="0 0 24 24" aria-hidden="true" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M4 17l5.5-5L4 7"/><path d="M12.5 19H20"/></svg>',
      bolt: '<svg class="lg-sf-ico" viewBox="0 0 24 24" aria-hidden="true" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2 4 14h7l-1 8 9-12h-7l1-8z"/></svg>',
    });
  }
}

ensureMarketVarsInit();

function isPublishablePluginItem(ext) {
  const id = String(ext?.id || '').trim().toLowerCase();
  if (!id || id.startsWith('test-') || id.startsWith('_') || id.startsWith('.')) return false;
  return !ext?.placeholder;
}

function cssAttrEsc(val) {
  const str = String(val ?? '');
  if (typeof CSS !== 'undefined' && CSS && typeof CSS.escape === 'function') return CSS.escape(str);
  return str.replace(/["\\]/g, '\\$&');
}

function resolveMarketPluginVisualIcon(ext, fallbackKey = 'puzzle') {
  ensureMarketVarsInit();
  const logic = globalThis.SidebarNavLogic;
  if (logic && typeof logic.resolvePluginIconKey === 'function' && typeof logic.renderPluginIconSvg === 'function') {
    const key = logic.resolvePluginIconKey(ext);
    return {
      key,
      svg: logic.renderPluginIconSvg(key, 'lg-sf-ico'),
    };
  }
  const fb = MKT_ICO[fallbackKey] ? fallbackKey : 'puzzle';
  return { key: fb, svg: MKT_ICO[fb] };
}

function patchMarketHtml(el, nextHtml) {
  if (!el) return false;
  if (typeof window.patchHtmlIfChanged === 'function' && el.childNodes) {
    return window.patchHtmlIfChanged(el, nextHtml);
  }
  const html = String(nextHtml ?? '');
  if (el.__mktHtmlSig === html && el.innerHTML !== '') return false;
  el.__mktHtmlSig = html;
  el.innerHTML = html;
  return true;
}

function renderMarketEmptyState({ icon = 'tray', title = '暂无插件', hint = '', compact = true } = {}) {
  if (typeof window.renderAppleEmptyState === 'function') {
    return window.renderAppleEmptyState({ icon, title, hint, compact });
  }
  const t = esc(title);
  const h = hint ? `<span class="apple-empty-hint">${esc(hint)}</span>` : '';
  return `<div class="apple-empty-state${compact ? ' is-compact' : ''}" role="status"><div class="apple-empty-copy"><span class="apple-empty-title">${t}</span>${h}</div></div>`;
}

function upgradeMarketDynamicControls(rootEl) {
  if (!rootEl) return;
  if (typeof window.scanAuroraSelects === 'function') {
    window.scanAuroraSelects(rootEl);
  } else if (typeof window.upgradeAuroraSelect === 'function' && typeof rootEl.querySelectorAll === 'function') {
    for (const sel of rootEl.querySelectorAll('select')) {
      window.upgradeAuroraSelect(sel);
    }
  }
  if (typeof window.__lgMonochromeIcons?.normalizeSubtree === 'function') {
    window.__lgMonochromeIcons.normalizeSubtree(rootEl);
  }
}

function normalizeMarketTabKey(tab) {
  ensureMarketVarsInit();
  const raw = String(tab || '').trim();
  if (raw === 'all' || raw === 'current') return 'browse';
  return MARKET_TAB_ORDER.includes(raw) ? raw : 'browse';
}

function getMarketTabButtons(track) {
  const root = track || document.getElementById('marketMainTabs');
  if (!root || typeof root.querySelectorAll !== 'function') return [];
  return Array.from(root.querySelectorAll('.v2-main-tab')).filter((btn) => (
    Boolean(btn?.dataset?.marketTab || btn?.getAttribute?.('data-market-tab'))
  ));
}

function closestDatasetEl(startEl, stopEl, propName) {
  let cur = startEl;
  while (cur && cur !== stopEl) {
    if (cur.dataset && Object.hasOwn(cur.dataset, propName)) return cur;
    cur = cur.parentElement || null;
  }
  return null;
}

function ensureMarketTabsMounted() {
  const track = document.getElementById('marketMainTabs');
  if (!track || track.__lgSeg || typeof window.mountLiquidSegmented !== 'function') return track;
  window.mountLiquidSegmented(track, {
    itemSelector: '.v2-main-tab',
    activeClass: 'is-active',
    onPick: (btn) => {
      const nextKey = btn?.dataset?.marketTab || btn?.getAttribute?.('data-market-tab') || 'browse';
      setMarketTab(nextKey, { animate: true });
    },
  });
  return track;
}

function readHiddenPluginIds() {
  try {
    const raw = typeof safeStorageGet === 'function'
      ? safeStorageGet(HIDDEN_PLUGINS_STORAGE_KEY)
      : window.localStorage.getItem(HIDDEN_PLUGINS_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return new Set(Array.isArray(parsed) ? parsed.map((x) => String(x || '').trim()).filter(Boolean) : []);
  } catch {
    return new Set();
  }
}

function writeHiddenPluginIds(setObj) {
  const arr = [...(setObj instanceof Set ? setObj : new Set())].filter(Boolean);
  const val = JSON.stringify(arr);
  try {
    if (typeof safeStorageSet === 'function') safeStorageSet(HIDDEN_PLUGINS_STORAGE_KEY, val);
    else window.localStorage.setItem(HIDDEN_PLUGINS_STORAGE_KEY, val);
  } catch {}
}

window.readHiddenPluginIds = readHiddenPluginIds;
window.__getExtensionMarketList = function __getExtensionMarketList() {
  ensureMarketVarsInit();
  return Array.isArray(marketState?.list) ? marketState.list : [];
};

window.setPluginCapsuleHidden = function setPluginCapsuleHidden(extId, hidden, opts) {
  const clean = String(extId || '').trim();
  if (!clean) return false;
  const set = readHiddenPluginIds();
  if (hidden) set.add(clean);
  else set.delete(clean);
  writeHiddenPluginIds(set);
  if (!opts || !opts.skipRemoteSync) {
    window.__catSidebarPrefs?.scheduleSync?.(120);
  }
  if (__lastExtensionsPayload && typeof renderExtensionsTable === 'function') {
    renderExtensionsTable(__lastExtensionsPayload);
  } else {
    window.syncInstalledExtensionsData?.(__lastExtensionsPayload || { extensions: [...window.__installedExtensionsMap.values()] });
  }
  if (typeof currentConsolePage === 'string' && currentConsolePage === `ext:${clean}`) {
    window.renderExtensionCapsulePage?.(clean);
  }
  if ((!opts || !opts.silent) && typeof showConsoleToast === 'function') {
    showConsoleToast(hidden ? `已将「${clean}」移入侧边栏「已隐藏插件」` : `已恢复显示「${clean}」侧边栏胶囊`);
  }
  return Boolean(hidden);
};

window.syncInstalledExtensionsData = function syncInstalledExtensionsData(data) {
  if (data && Array.isArray(data.extensions)) {
    __lastExtensionsPayload = data;
  }
  const list = Array.isArray(data?.extensions)
    ? data.extensions
    : [...window.__installedExtensionsMap.values()];
  const map = new Map();
  const aliases = Object.create(null);
  const reservedPages = typeof consolePages === 'object' && consolePages ? consolePages : {};
  const reservedAliases = typeof consolePageAliases === 'object' && consolePageAliases ? consolePageAliases : {};
  for (const ext of list) {
    if (!ext || !ext.id) continue;
    map.set(ext.id, ext);
    const capId = String(ext.capsuleId || '').trim();
    if (capId && !Object.hasOwn(reservedPages, capId) && !Object.hasOwn(reservedAliases, capId)) {
      aliases[capId] = `ext:${ext.id}`;
    }
  }
  window.__installedExtensionsMap = map;
  window.__extCapsuleAliases = aliases;
  if (typeof window.syncSidebarPluginCapsules === 'function') {
    window.syncSidebarPluginCapsules(list, readHiddenPluginIds());
  }
  if (typeof currentConsolePage === 'string' && currentConsolePage.startsWith('ext:')) {
    const viewingId = currentConsolePage.slice(4);
    if (map.has(viewingId)) {
      window.renderExtensionCapsulePage?.(viewingId);
    } else if (typeof setConsolePage === 'function') {
      setConsolePage('overview');
    }
  }
};

function buildExtensionSettingsHtml(ext, { idPrefix = 'ext_cfg_' } = {}) {
  const id = esc(ext.id);
  const settings = Array.isArray(ext.settings) ? ext.settings : [];
  const cfg = ext.config && typeof ext.config === 'object' ? ext.config : {};
  const maskedMap = ext.secretConfigured && typeof ext.secretConfigured === 'object' ? ext.secretConfigured : {};

  if (settings.length > 0) {
    const fieldsHtml = settings.map((s) => {
      const k = esc(s.key);
      const val = cfg[s.key];
      const fieldId = `${idPrefix}${id}_${k}`;
      const descHtml = s.description ? `<div class="meta u-mt-4">${esc(s.description)}</div>` : '';
      if (s.type === 'boolean') {
        return `<div class="ext-field-row is-bool">
          <div class="ext-field-copy"><label for="${fieldId}" class="ext-field-label">${esc(s.label)}</label>${descHtml}</div>
          <div class="ext-field-ctrl"><label class="v2-switch"><input type="checkbox" id="${fieldId}" data-ext-field="${k}" data-ext-type="boolean"${val === true ? ' checked' : ''}><span class="v2-switch-slider"></span></label></div>
        </div>`;
      }
      if (s.type === 'select') {
        const optsHtml = (Array.isArray(s.options) ? s.options : []).map((o) => {
          const ov = String(o.value ?? '');
          return `<option value="${esc(ov)}"${String(val ?? '') === ov ? ' selected' : ''}>${esc(o.label ?? ov)}</option>`;
        }).join('');
        return `<div class="ext-field-row">
          <div class="ext-field-copy"><label for="${fieldId}" class="ext-field-label">${esc(s.label)}</label>${descHtml}</div>
          <div class="ext-field-ctrl"><select id="${fieldId}" data-ext-field="${k}" data-ext-type="select" class="ext-field-input u-flex-1">${optsHtml}</select></div>
        </div>`;
      }
      if (s.type === 'textarea') {
        return `<div class="ext-field-row is-stack">
          <div class="ext-field-copy"><label for="${fieldId}" class="ext-field-label">${esc(s.label)}</label>${descHtml}</div>
          <div class="ext-field-ctrl"><textarea id="${fieldId}" data-ext-field="${k}" data-ext-type="textarea" rows="3" placeholder="${esc(s.placeholder || '')}" class="ext-field-input">${esc(val ?? '')}</textarea></div>
        </div>`;
      }
      if (s.type === 'number') {
        const minAttr = s.min !== undefined ? ` min="${esc(s.min)}"` : '';
        const maxAttr = s.max !== undefined ? ` max="${esc(s.max)}"` : '';
        const stepAttr = s.step !== undefined ? ` step="${esc(s.step)}"` : '';
        return `<div class="ext-field-row">
          <div class="ext-field-copy"><label for="${fieldId}" class="ext-field-label">${esc(s.label)}</label>${descHtml}</div>
          <div class="ext-field-ctrl"><input type="number" id="${fieldId}" data-ext-field="${k}" data-ext-type="number" value="${esc(val ?? 0)}"${minAttr}${maxAttr}${stepAttr} class="ext-field-input"></div>
        </div>`;
      }
      const isMasked = s.type === 'password' || s.secret === true;
      const inputType = isMasked ? 'password' : 'text';
      const ph = isMasked && maskedMap[s.key]
        ? '已配置（留空则保持不变）'
        : (s.placeholder || (isMasked ? '输入凭据…' : ''));
      return `<div class="ext-field-row">
        <div class="ext-field-copy"><label for="${fieldId}" class="ext-field-label">${esc(s.label)}${isMasked && maskedMap[s.key] ? ' <span class="pill g">已配</span>' : ''}</label>${descHtml}</div>
        <div class="ext-field-ctrl"><input type="${inputType}" id="${fieldId}" data-ext-field="${k}" data-ext-type="${inputType}" value="${isMasked ? '' : esc(val ?? '')}" placeholder="${esc(ph)}" autocomplete="off" class="ext-field-input"></div>
      </div>`;
    }).join('');
    return `<div class="ext-subpanel">
      <div class="ext-subpanel-head">
        <strong>${MKT_ICO.sliders}插件设置（实时生效）</strong>
        <button type="button" class="small primary" data-ext-save-cfg="${id}">保存设置</button>
      </div>
      <div class="ext-field-list" data-ext-form="${id}">${fieldsHtml}</div>
    </div>`;
  }
  const rawJsonText = JSON.stringify(cfg || {}, null, 2);
  return `<div class="ext-subpanel">
    <div class="ext-subpanel-head">
      <strong>${MKT_ICO.sliders}自定义 JSON 配置</strong>
      <button type="button" class="small primary" data-ext-save-json="${id}">保存 JSON 配置</button>
    </div>
    <textarea rows="4" data-ext-json-input="${id}" spellcheck="false" class="ext-json-textarea">${esc(rawJsonText)}</textarea>
  </div>`;
}

function buildExtensionActionsHtml(ext) {
  const id = esc(ext.id);
  const actions = (Array.isArray(ext.actions) ? ext.actions : []).filter((a) => !a?.hidden);
  if (!actions.length) return '';
  return `<div class="ext-subpanel">
    <div class="ext-subpanel-head"><strong>${MKT_ICO.bolt}快捷调试动作</strong></div>
    <div class="row" style="gap:8px;flex-wrap:wrap">
      ${actions.map((a) => `<button type="button" class="small" data-ext-action="${id}" data-ext-action-id="${esc(a.id)}" title="${esc(a.description || a.id)}">${esc(a.label || a.id)}</button>`).join('')}
    </div>
  </div>`;
}

function buildExtensionCommandHtml(ext) {
  const id = esc(ext.id);
  const cmds = Array.isArray(ext.commands) ? ext.commands : [];
  if (!cmds.length) return '';
  return `<div class="ext-subpanel">
    <div class="ext-subpanel-head"><strong>${MKT_ICO.terminal}试跑斜杠命令</strong></div>
    <div class="row" style="gap:8px;flex-wrap:wrap;align-items:center">
      <input type="text" data-ext-test-input="${id}" value="${esc(cmds[0])}" placeholder="输入测试指令，例如 ${esc(cmds[0])} 参数" style="flex:1;min-width:200px">
      <button type="button" class="small primary" data-ext-test-run="${id}">试跑</button>
    </div>
  </div>`;
}

function bindExtensionDetailControls(containerEl, { onAfterAction } = {}) {
  if (!containerEl) return;
  upgradeMarketDynamicControls(containerEl);

  containerEl.querySelectorAll('[data-ext-save-cfg]').forEach((btn) => btn.addEventListener('click', async () => {
    const id = btn.dataset.extSaveCfg;
    const form = containerEl.querySelector(`[data-ext-form="${cssAttrEsc(id)}"]`);
    const outEl = containerEl.querySelector(`[data-ext-debug-out="${cssAttrEsc(id)}"]`);
    if (!form) return;
    const patch = {};
    form.querySelectorAll('[data-ext-field]').forEach((el) => {
      const k = el.dataset.extField;
      const t = el.dataset.extType;
      if (t === 'boolean') patch[k] = Boolean(el.checked);
      else if (t === 'number') patch[k] = Number(el.value);
      else if (t === 'password') {
        const s = String(el.value || '').trim();
        if (s) patch[k] = s;
      } else {
        patch[k] = el.value;
      }
    });
    btn.disabled = true;
    try {
      const r = await api('/api/extensions/config', 'POST', { id, config: patch });
      if (r?.ok) {
        if (typeof renderExtensionsTable === 'function') renderExtensionsTable(r);
        showConsoleToast(r.hookError ? `设置已保存，但回调报错：${r.hookError}` : `扩展 ${id} 设置已保存并生效`);
      } else if (outEl) {
        outEl.textContent = r?.error || '保存失败';
        outEl.className = 'meta err';
      }
    } finally {
      btn.disabled = false;
    }
  }));

  containerEl.querySelectorAll('[data-ext-save-json]').forEach((btn) => btn.addEventListener('click', async () => {
    const id = btn.dataset.extSaveJson;
    const ta = containerEl.querySelector(`[data-ext-json-input="${cssAttrEsc(id)}"]`);
    const outEl = containerEl.querySelector(`[data-ext-debug-out="${cssAttrEsc(id)}"]`);
    if (!ta) return;
    let parsed;
    try {
      parsed = JSON.parse(ta.value || '{}');
    } catch (err) {
      if (outEl) { outEl.textContent = 'JSON 格式无效：' + (err?.message ?? err); outEl.className = 'meta err'; }
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      if (outEl) { outEl.textContent = '配置顶层必须是 JSON 对象 {...}'; outEl.className = 'meta err'; }
      return;
    }
    btn.disabled = true;
    try {
      const r = await api('/api/extensions/config', 'POST', { id, config: parsed, replaceAll: true });
      if (r?.ok) {
        if (typeof renderExtensionsTable === 'function') renderExtensionsTable(r);
        showConsoleToast(`扩展 ${id} JSON 配置已保存`);
      } else if (outEl) {
        outEl.textContent = r?.error || '保存失败';
        outEl.className = 'meta err';
      }
    } finally {
      btn.disabled = false;
    }
  }));

  containerEl.querySelectorAll('[data-ext-action]').forEach((btn) => btn.addEventListener('click', async () => {
    const id = btn.dataset.extAction;
    const action = btn.dataset.extActionId;
    const outEl = containerEl.querySelector(`[data-ext-debug-out="${cssAttrEsc(id)}"]`);
    btn.disabled = true;
    if (outEl) { outEl.textContent = `正在执行 ${action}…`; outEl.className = 'meta'; }
    try {
      const r = await api('/api/extensions/action', 'POST', { id, action });
      if (outEl) {
        const resultText = typeof r?.result === 'string' ? r.result : JSON.stringify(r?.result ?? null, null, 2);
        if (r?.ok) {
          outEl.textContent = `动作「${action}」完成 (${r.elapsedMs ?? 0}ms)：\n${resultText}`;
          outEl.className = 'meta ok';
        } else {
          outEl.textContent = `动作「${action}」失败：${r?.error || '未知错误'}`;
          outEl.className = 'meta err';
        }
      }
      if (typeof onAfterAction === 'function') await onAfterAction(id, action, r);
    } finally {
      btn.disabled = false;
    }
  }));

  containerEl.querySelectorAll('[data-ext-test-run]').forEach((btn) => btn.addEventListener('click', async () => {
    const id = btn.dataset.extTestRun;
    const inp = containerEl.querySelector(`[data-ext-test-input="${cssAttrEsc(id)}"]`);
    const outEl = containerEl.querySelector(`[data-ext-debug-out="${cssAttrEsc(id)}"]`);
    const text = inp?.value?.trim() || '';
    if (!text) return;
    btn.disabled = true;
    if (outEl) { outEl.textContent = `正在试跑 ${text}…`; outEl.className = 'meta'; }
    try {
      const r = await api('/api/extensions/test-command', 'POST', { id, text });
      if (outEl) {
        if (r?.ok) {
          outEl.textContent = `试跑成功 (${r.elapsedMs ?? 0}ms · handled=${Boolean(r.handled)})：\n${r.reply || JSON.stringify(r.rawResult ?? null)}`;
          outEl.className = 'meta ok';
        } else {
          outEl.textContent = `试跑失败：${r?.error || '未知错误'}`;
          outEl.className = 'meta err';
        }
      }
    } finally {
      btn.disabled = false;
    }
  }));
}

window.buildExtensionSettingsHtml = buildExtensionSettingsHtml;
window.buildExtensionActionsHtml = buildExtensionActionsHtml;
window.buildExtensionCommandHtml = buildExtensionCommandHtml;
window.bindExtensionDetailControls = bindExtensionDetailControls;

function renderSetupGuideHtml(ext, state) {
  const id = esc(ext.id);
  if (!ext.hasSetupGuide) return '';
  if (!ext.enabled || ext.loadFailed) {
    return `<div class="ext-guide-card">
      ${renderMarketEmptyState({ icon: 'shield', title: '扩展尚未就绪', hint: '请先启用扩展并确保加载正常后，再使用交互式环境引导', compact: true })}
    </div>`;
  }
  if (!state || state.loading) {
    return `<div class="ext-guide-card">
      <div class="ext-subpanel-head">
        <strong>${MKT_ICO.compass}初始化与环境检测引导</strong>
        <span class="meta">正在检测运行环境…</span>
      </div>
    </div>`;
  }
  if (state.error) {
    return `<div class="ext-guide-card">
      <div class="ext-subpanel-head">
        <strong>${MKT_ICO.compass}初始化与环境检测引导</strong>
        <button type="button" class="small" data-ext-guide-refresh="${id}">${MKT_ICO.refresh}重试</button>
      </div>
      <div class="meta err u-mt-6">${esc(state.error)}</div>
    </div>`;
  }
  const guide = state.guide;
  if (!guide) return '';

  const checksHtml = (guide.checks || []).map((c) => {
    const badgeCls = c.status === 'ok' ? 'g' : (c.status === 'warn' ? 'y' : (c.status === 'missing' ? 'r' : 'b'));
    const badgeTxt = c.status === 'ok' ? '就绪' : (c.status === 'warn' ? '可选' : (c.status === 'missing' ? '未配置' : '提示'));
    const actBtn = c.actionId
      ? `<button type="button" class="small primary" data-ext-guide-action="${id}" data-ext-action-id="${esc(c.actionId)}">${esc(c.actionLabel || '立即配置')}</button>`
      : '';
    return `<div class="ext-guide-check">
      <div class="ext-guide-check-main">
        <div class="row" style="gap:6px;align-items:center;flex-wrap:wrap">
          <span class="pill ${badgeCls}">${badgeTxt}</span>
          <strong>${esc(c.label)}</strong>
        </div>
        ${c.detail ? `<div class="meta">${esc(c.detail)}</div>` : ''}
      </div>
      ${actBtn}
    </div>`;
  }).join('');

  const stepsHtml = (guide.steps || []).map((st, idx) => {
    const cmdHtml = st.command
      ? `<div class="ext-guide-cmd"><code>${esc(st.command)}</code><button type="button" class="small" data-ext-guide-copy="${esc(st.command)}">复制</button></div>`
      : '';
    const actBtn = st.actionId
      ? `<button type="button" class="small primary" data-ext-guide-action="${id}" data-ext-action-id="${esc(st.actionId)}">${esc(st.actionLabel || '一键执行')}</button>`
      : '';
    const linkBtn = st.url
      ? `<a class="small ext-guide-extlink" href="${esc(st.url)}" target="_blank" rel="noopener noreferrer">${esc(st.urlLabel || '查看文档')} ↗</a>`
      : '';
    return `<div class="ext-guide-step">
      <div class="ext-guide-step-title"><span class="ext-guide-num">${idx + 1}</span><span>${esc(st.title || `步骤 ${idx + 1}`)}</span></div>
      ${st.detail ? `<div class="meta">${esc(st.detail)}</div>` : ''}
      ${cmdHtml}
      ${(actBtn || linkBtn) ? `<div class="row" style="gap:8px;flex-wrap:wrap;margin-top:4px">${actBtn}${linkBtn}</div>` : ''}
    </div>`;
  }).join('');

  const linksHtml = (guide.links || []).length > 0
    ? `<div class="ext-guide-links">${guide.links.map((lk) => (
        `<a class="pill b" href="${esc(lk.url)}" target="_blank" rel="noopener noreferrer">${esc(lk.label)}${lk.license ? ` (${esc(lk.license)})` : ''} ↗</a>`
      )).join('')}</div>`
    : '';

  return `<div class="ext-guide-card">
    <div class="ext-subpanel-head">
      <strong>${MKT_ICO.compass}${esc(guide.title || '初始化引导')}</strong>
      <button type="button" class="small" data-ext-guide-refresh="${id}">${MKT_ICO.refresh}刷新检测</button>
    </div>
    ${guide.summary ? `<div class="meta">${esc(guide.summary)}</div>` : ''}
    ${guide.notice ? `<div class="ext-guide-notice">${esc(guide.notice)}</div>` : ''}
    ${checksHtml ? `<div class="ext-guide-checks">${checksHtml}</div>` : ''}
    ${stepsHtml ? `<div class="ext-guide-steps">${stepsHtml}</div>` : ''}
    ${linksHtml}
    <div class="meta" data-ext-guide-out="${id}" style="white-space:pre-wrap;word-break:break-word"></div>
  </div>`;
}

async function fetchExtensionSetupGuide(extId, { force = false } = {}) {
  const clean = String(extId || '').trim();
  if (!clean) return;
  const cur = extGuideCache.get(clean);
  if (cur?.loading) return;
  if (cur?.guide && !force) return;
  const request = { loading: true, guide: null, error: '' };
  extGuideCache.set(clean, request);
  try {
    const r = await api(`/api/extensions/setup-guide?id=${encodeURIComponent(clean)}`);
    if (extGuideCache.get(clean) !== request) return;
    if (r?.ok) {
      extGuideCache.set(clean, { loading: false, guide: r.guide || null, error: '' });
    } else {
      extGuideCache.set(clean, { loading: false, guide: null, error: r?.error || '读取初始化引导失败' });
    }
  } catch (err) {
    if (extGuideCache.get(clean) !== request) return;
    extGuideCache.set(clean, { loading: false, guide: null, error: err?.message ?? String(err) });
  }
  const slot = document.querySelector(`#extCapsulePage [data-ext-guide-slot="${cssAttrEsc(clean)}"]`);
  const ext = window.__installedExtensionsMap.get(clean);
  if (slot && ext) {
    slot.innerHTML = renderSetupGuideHtml(ext, extGuideCache.get(clean));
    bindSetupGuideEvents(slot);
  }
}

function bindSetupGuideEvents(rootEl) {
  if (!rootEl) return;
  rootEl.querySelectorAll('[data-ext-guide-refresh]').forEach((btn) => btn.addEventListener('click', () => {
    void fetchExtensionSetupGuide(btn.dataset.extGuideRefresh, { force: true });
  }));
  rootEl.querySelectorAll('[data-ext-guide-copy]').forEach((btn) => btn.addEventListener('click', async () => {
    const cmd = btn.dataset.extGuideCopy || '';
    if (!cmd) return;
    let copied = false;
    if (typeof copyTextWithFallback === 'function') copied = await copyTextWithFallback(cmd);
    else if (navigator.clipboard?.writeText) {
      try { await navigator.clipboard.writeText(cmd); copied = true; } catch {}
    }
    if (copied && typeof showConsoleToast === 'function') showConsoleToast('已复制命令到剪贴板');
  }));
  rootEl.querySelectorAll('[data-ext-guide-action]').forEach((btn) => btn.addEventListener('click', async () => {
    const id = btn.dataset.extGuideAction;
    const action = btn.dataset.extActionId;
    const outEl = rootEl.querySelector(`[data-ext-guide-out="${cssAttrEsc(id)}"]`);
    btn.disabled = true;
    if (outEl) { outEl.textContent = `正在执行 ${action}（下载类操作可能需要数秒至数十秒）…`; outEl.className = 'meta'; }
    try {
      const r = await api('/api/extensions/action', 'POST', { id, action });
      if (outEl) {
        const resultText = typeof r?.result === 'string'
          ? r.result
          : (r?.result?.message || JSON.stringify(r?.result ?? null, null, 2));
        if (r?.ok) {
          outEl.textContent = resultText;
          outEl.className = 'meta ok';
        } else {
          outEl.textContent = `失败：${r?.error || '未知错误'}`;
          outEl.className = 'meta err';
        }
      }
      await fetchExtensionSetupGuide(id, { force: true });
    } finally {
      btn.disabled = false;
    }
  }));
}

window.renderExtensionCapsulePage = function renderExtensionCapsulePage(extId, { forceGuide = false } = {}) {
  const pageEl = document.getElementById('extCapsulePage');
  if (!pageEl) return;
  const clean = String(extId || '').trim();
  const ext = window.__installedExtensionsMap.get(clean);
  if (!ext) {
    pageEl.innerHTML = `${renderMarketEmptyState({ icon: 'tray', title: `未找到插件「${clean}」`, hint: '该扩展可能已被卸载或移除', compact: true })}
      <div class="row u-mt-10"><button type="button" class="small primary" data-ext-cap-home="1">返回插件商店</button></div>`;
    pageEl.querySelector('[data-ext-cap-home]')?.addEventListener('click', () => setConsolePage?.('market'));
    return;
  }

  const id = esc(ext.id);
  const displayName = esc(ext.capsuleLabel || ext.name || ext.id);
  const hiddenNow = readHiddenPluginIds().has(ext.id);
  const statusPill = ext.loadFailed
    ? '<span class="pill r">加载失败</span>'
    : (ext.enabled ? '<span class="pill g">已启用</span>' : '<span class="pill y">已停用</span>');
  const sourcePill = ext.source === 'market' ? '<span class="pill b">商店插件</span>' : '<span class="pill">本地扩展</span>';
  const hiddenPill = hiddenNow ? '<span class="pill y">已隐藏</span>' : '';
  const capsHtml = (Array.isArray(ext.capabilities) ? ext.capabilities : [])
    .map((c) => `<span class="pill">${esc(c)}</span>`).join('');
  const toggleBtnCls = ext.enabled ? 'small' : 'small primary';
  const publishBtn = isPublishablePluginItem(ext)
    ? `<button type="button" class="small" data-ext-cap-publish="${id}" title="打包并提交该插件到 GitHub MOD 仓库">${MKT_ICO.send}提交 MOD</button>`
    : '';
  const uninstallControls = `<label class="apple-check-chip" title="勾选后卸载时一并清除已保存的扩展配置与启停记录"><input type="checkbox" data-ext-cap-purge="${id}"><span>清除配置</span></label>
    <button type="button" class="small is-subtle-danger" data-ext-cap-remove="${id}" data-ext-local="${ext.source === 'market' ? '0' : '1'}">卸载</button>`;

  const guideState = ext.hasSetupGuide ? extGuideCache.get(ext.id) : null;
  const guideHtml = ext.hasSetupGuide
    ? `<div data-ext-guide-slot="${id}">${renderSetupGuideHtml(ext, guideState || { loading: ext.enabled && !ext.loadFailed })}</div>`
    : '';

  const bodyControls = ext.loadFailed
    ? `<div class="lg-callout-banner is-warn u-mt-8">加载错误：${esc(ext.lastError || '未知错误')}</div>`
    : (ext.enabled
        ? `<div class="ext-capsule-sections">
            ${guideHtml}
            ${buildExtensionSettingsHtml(ext, { idPrefix: 'ext_cap_cfg_' })}
            ${buildExtensionActionsHtml(ext)}
            ${buildExtensionCommandHtml(ext)}
            <div class="meta" data-ext-debug-out="${id}" style="white-space:pre-wrap;word-break:break-word"></div>
          </div>`
        : `<div class="u-mt-10">${renderMarketEmptyState({ icon: 'sparkle', title: '当前扩展处于停用状态', hint: '点击右上角「启用」按钮即可热加载并恢复功能', compact: true })}</div>`);

  const headIcon = resolveMarketPluginVisualIcon(ext, ext.source === 'local' ? 'terminal' : 'puzzle');
  pageEl.innerHTML = `
    <div class="ext-capsule-head">
      <div style="min-width:0;flex:1">
        <div class="row" style="gap:8px;align-items:center;flex-wrap:wrap">
          <span class="ext-capsule-head-icon" data-ext-icon="${esc(headIcon.key)}" aria-hidden="true">${headIcon.svg}</span>
          <h2 class="u-m-0">${displayName}</h2>
          <code style="font-size:11.5px">${id}</code>
          <span class="meta">v${esc(ext.version || '1.0.0')}</span>
          <span class="pill b">${esc(ext.moduleLabel || '管理与运维')}</span>
          ${sourcePill}
          ${statusPill}
          ${hiddenPill}
          ${capsHtml}
        </div>
        <div class="meta u-mt-6">${esc(ext.description || ext.fileName || '')}</div>
        <div class="meta u-mt-4">${ext.author ? `作者：${esc(ext.author)} · ` : ''}${ext.license ? `协议：${esc(ext.license)} · ` : ''}命中 ${Number(ext.hitCount) || 0} · 异常 ${Number(ext.errorCount) || 0}</div>
      </div>
      <div class="row" style="gap:8px;flex-wrap:wrap;align-items:center">
        <button type="button" class="small" data-ext-cap-market="1">返回插件商店</button>
        ${publishBtn}
        <button type="button" class="small" data-ext-cap-hide="${id}" data-next-hidden="${hiddenNow ? '0' : '1'}">${hiddenNow ? '恢复胶囊' : '隐藏胶囊'}</button>
        ${uninstallControls}
        <button type="button" class="${toggleBtnCls}" data-ext-cap-toggle="${id}" data-ext-next="${ext.enabled ? '0' : '1'}" ${ext.loadFailed ? 'disabled' : ''}>${ext.enabled ? '停用' : '启用'}</button>
      </div>
    </div>
    ${bodyControls}`;

  pageEl.querySelector('[data-ext-cap-publish]')?.addEventListener('click', (ev) => {
    void openModPublishModal(ev.currentTarget.dataset.extCapPublish);
  });
  pageEl.querySelector('[data-ext-cap-hide]')?.addEventListener('click', (ev) => {
    const btn = ev.currentTarget;
    window.setPluginCapsuleHidden(btn.dataset.extCapHide, btn.dataset.nextHidden === '1');
  });
  pageEl.querySelector('[data-ext-cap-toggle]')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    const enabled = btn.dataset.extNext === '1';
    btn.disabled = true;
    try {
      const r = await api('/api/extensions/toggle', 'POST', { id: btn.dataset.extCapToggle, enabled });
      if (r?.ok) {
        void refreshAfterMarketChange(r, [clean]);
        showConsoleToast(`扩展 ${clean} 已${enabled ? '启用' : '停用'}`);
      } else {
        await uiAlert(r?.error || '操作失败');
      }
    } finally {
      btn.disabled = false;
    }
  });
  pageEl.querySelector('[data-ext-cap-remove]')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    const purgeChk = pageEl.querySelector('[data-ext-cap-purge]');
    await uninstallMarketExtension(btn.dataset.extCapRemove, {
      purge: Boolean(purgeChk?.checked),
      allowLocal: btn.dataset.extLocal === '1',
    });
  });
  pageEl.querySelector('[data-ext-cap-market]')?.addEventListener('click', () => {
    setConsolePage?.('market', { focus: true });
  });

  bindExtensionDetailControls(pageEl, {
    onAfterAction: async () => {
      if (ext.hasSetupGuide) await fetchExtensionSetupGuide(ext.id, { force: true });
    },
  });
  const guideSlot = pageEl.querySelector(`[data-ext-guide-slot="${cssAttrEsc(ext.id)}"]`);
  if (guideSlot) {
    bindSetupGuideEvents(guideSlot);
  }
  if (ext.hasSetupGuide && ext.enabled && !ext.loadFailed && (forceGuide || !guideState)) {
    void fetchExtensionSetupGuide(ext.id, { force: forceGuide });
  }
};

function marketSourceText(info) {
  if (!info) return '读取中';
  if (info.fallbackUsed || info.origin === 'local' || info.sourceMode === 'local') {
    return info.fallbackUsed ? '本地内置源（自动兜底）' : '本地内置源';
  }
  if (info.sourceMode === 'gitee') return 'Gitee 镜像源';
  if (info.sourceMode === 'custom') return '自定义索引源';
  return 'GitHub 官方商店源';
}

function updateSidebarMarketBadge() {
  const badge = document.getElementById('marketBadgeCount');
  const updateAllBtn = document.getElementById('marketUpdateAllBtn');
  if (!marketState) {
    if (badge) badge.hidden = true;
    if (updateAllBtn) updateAllBtn.hidden = true;
    return;
  }
  const updatesTotal = Number(marketState.updatesCount) || 0;
  const installedCount = (Array.isArray(marketState.list) ? marketState.list : []).filter((x) => x.installed).length;
  if (badge) {
    if (updatesTotal > 0) {
      badge.textContent = `${updatesTotal} 更新`;
      badge.classList.add('is-update');
      badge.hidden = false;
    } else if (installedCount > 0) {
      badge.textContent = `${installedCount}`;
      badge.classList.remove('is-update');
      badge.hidden = false;
    } else {
      badge.hidden = true;
    }
  }
  if (updateAllBtn) {
    updateAllBtn.hidden = updatesTotal === 0;
    updateAllBtn.innerHTML = `${MKT_ICO.upgrade}一键更新 (${updatesTotal})`;
  }
}

function renderMarketCard(item, { showPublish = false } = {}) {
  const id = esc(item.id);
  const caps = Array.isArray(item.capabilityDetails) ? item.capabilityDetails : [];
  const capHtml = caps.length > 0
    ? caps.map((c) => `<span class="market-cap-chip is-${esc(c.risk || 'medium')}" title="${esc(c.description || '')}">${esc(c.label || c.id)}</span>`).join('')
    : `<span class="market-cap-chip is-safe">${MKT_ICO.shield}无敏感权限</span>`;
  const tagsHtml = (Array.isArray(item.tags) ? item.tags : []).slice(0, 4)
    .map((t) => `<span class="pill">${esc(t)}</span>`).join('');
  const capsuleLabel = String(item.capsuleLabel || item.name || '').trim();
  const capsulePill = capsuleLabel
    ? `<span class="pill market-capsule-pill" title="安装启用后将在对应模块侧边栏挂载该胶囊">${esc(capsuleLabel)}</span>`
    : '';

  let statusPill = '';
  if (item.revokedReason) {
    statusPill = `<span class="pill r" title="${esc(item.revokedReason)}">已撤回</span>`;
  } else if (item.foreign) {
    statusPill = '<span class="pill y">本地同名</span>';
  } else if (item.installed) {
    statusPill = item.installedLoadFailed
      ? '<span class="pill r">加载异常</span>'
      : (item.installedEnabled ? `<span class="pill g">已启用 v${esc(item.installed)}</span>` : `<span class="pill y">已停用 v${esc(item.installed)}</span>`);
  }

  // Tahoe HIG 单主动作层级：每张卡片底栏最多 1 个 .primary 按钮并固定压轴居右
  const actions = [];
  if (item.foreign) {
    actions.push('<span class="meta">本地已安装同名扩展，不会被远端覆盖</span>');
    if (isPublishablePluginItem(item)) {
      actions.push(`<button type="button" class="small" data-mkt-publish="${id}">${MKT_ICO.send}提交 MOD</button>`);
    }
    actions.push(`<button type="button" class="small primary" data-mkt-open-capsule="ext:${id}">打开</button>`);
  } else if (item.blocked) {
    actions.push(`<span class="meta err">${esc(item.blocked)}</span>`);
  } else if (!item.installed) {
    actions.push(`<button type="button" class="small primary" data-mkt-install="${id}"${marketBusy ? ' disabled' : ''}>${MKT_ICO.download}获取</button>`);
  } else if (item.update) {
    if (showPublish && isPublishablePluginItem(item)) {
      actions.push(`<button type="button" class="small" data-mkt-publish="${id}">${MKT_ICO.send}提交 MOD</button>`);
    }
    actions.push(`<button type="button" class="small" data-mkt-open-capsule="ext:${id}">打开</button>`);
    actions.push(`<button type="button" class="small primary" data-mkt-install="${id}"${marketBusy ? ' disabled' : ''}>${MKT_ICO.upgrade}升级 v${esc(item.version)}</button>`);
  } else {
    if (showPublish && isPublishablePluginItem(item)) {
      actions.push(`<button type="button" class="small" data-mkt-publish="${id}">${MKT_ICO.send}提交 MOD</button>`);
    }
    if (!item.installedEnabled) {
      actions.push(`<button type="button" class="small" data-mkt-toggle="${id}" data-next="1"${marketBusy ? ' disabled' : ''}>启用</button>`);
    }
    actions.push(`<button type="button" class="small primary" data-mkt-open-capsule="ext:${id}">打开</button>`);
  }

  const isHighlighted = Boolean(marketHighlightPluginId && marketHighlightPluginId === item.id);
  const cardIcon = resolveMarketPluginVisualIcon(item, 'puzzle');
  return `<article class="market-card${item.installed ? ' is-installed' : ''}${isHighlighted ? ' is-highlighted' : ''}" data-mkt-card-id="${id}">
    <div class="market-card-head">
      <div class="market-card-icon" data-mkt-icon="${esc(cardIcon.key)}" aria-hidden="true">${cardIcon.svg}</div>
      <div class="market-card-info">
        <div class="market-card-title-row">
          <strong class="market-card-title">${esc(item.name)}</strong>
          <span class="meta">v${esc(item.version)}</span>
          ${statusPill}
        </div>
        <div class="market-card-sub-row">
          <span class="pill b">${esc(item.moduleLabel || '管理与运维')}</span>
          ${capsulePill}
          <code class="market-card-id">${id}</code>
        </div>
      </div>
    </div>
    <div class="market-card-desc">${esc(item.description || '')}</div>
    <div class="market-card-meta">
      ${capHtml}
      ${tagsHtml}
      ${item.author ? `<span class="meta">作者：${esc(item.author)}</span>` : ''}
    </div>
    <div class="market-card-foot">${actions.join('')}</div>
  </article>`;
}

function renderLocalExtCard(ext) {
  const id = esc(ext.id);
  const localIcon = resolveMarketPluginVisualIcon({ ...ext, source: 'local' }, 'terminal');
  const stateBadge = ext.loadFailed
    ? '<span class="pill r">加载失败</span>'
    : (ext.enabled ? '<span class="pill g">已启用</span>' : '<span class="pill y">已停用</span>');
  const enableBtn = !ext.enabled
    ? `<button type="button" class="small" data-mkt-toggle="${id}" data-next="1"${marketBusy ? ' disabled' : ''}>启用</button>`
    : '';
  const publishBtn = isPublishablePluginItem(ext)
    ? `<button type="button" class="small" data-mkt-publish="${id}"${marketBusy ? ' disabled' : ''}>${MKT_ICO.send}提交 MOD</button>`
    : '';
  const isHighlighted = Boolean(marketHighlightPluginId && marketHighlightPluginId === ext.id);
  return `<article class="market-card is-installed${isHighlighted ? ' is-highlighted' : ''}" data-mkt-card-id="${id}">
    <div class="market-card-head">
      <div class="market-card-icon" data-mkt-icon="${esc(localIcon.key)}" aria-hidden="true">${localIcon.svg}</div>
      <div class="market-card-info">
        <div class="market-card-title-row">
          <strong class="market-card-title">${esc(ext.name)}</strong>
          <span class="meta">v${esc(ext.version || '1.0.0')}</span>
          <span class="pill">本地安装</span>
          ${stateBadge}
        </div>
        <div class="market-card-sub-row">
          <span class="pill b">${esc(ext.moduleLabel || '管理与运维')}</span>
          <code class="market-card-id">${id}</code>
        </div>
      </div>
    </div>
    <div class="market-card-desc">${esc(ext.description || ext.fileName || '')}</div>
    <div class="market-card-foot">
      <button type="button" class="small is-subtle-danger" data-mkt-remove-local="${id}"${marketBusy ? ' disabled' : ''}>卸载</button>
      ${publishBtn}
      ${enableBtn}
      <button type="button" class="small primary" data-mkt-open-capsule="ext:${id}">打开</button>
    </div>
  </article>`;
}

function ensureMarketBodyScaffold(body) {
  if (!body) return null;
  if (body.__mktScaffold && body.__mktScaffold.searchInput?.parentElement) {
    return body.__mktScaffold;
  }

  const panelBrowse = document.createElement('div');
  panelBrowse.className = 'market-subpanel';
  panelBrowse.setAttribute('data-market-panel', 'browse');

  const toolbar = document.createElement('div');
  toolbar.className = 'market-toolbar';

  const chipsEl = document.createElement('div');
  chipsEl.id = 'mktModuleChips';
  chipsEl.className = 'market-module-chips sess-filter-tabs';
  chipsEl.setAttribute('role', 'tablist');
  chipsEl.setAttribute('aria-label', '按模块筛选插件');

  const searchInput = document.createElement('input');
  searchInput.type = 'search';
  searchInput.id = 'mktSearchInput';
  searchInput.className = 'market-search-input';
  searchInput.value = marketQuery;
  searchInput.setAttribute('placeholder', '搜索插件名称、胶囊名、ID 或标签…');
  searchInput.setAttribute('aria-label', '搜索插件');

  const browseGridWrap = document.createElement('div');
  browseGridWrap.id = 'mktBrowseGridWrap';
  browseGridWrap.className = 'market-browse-wrap';

  toolbar.append(chipsEl, searchInput);
  panelBrowse.append(toolbar, browseGridWrap);

  const panelInstalled = document.createElement('div');
  panelInstalled.id = 'mktInstalledPanel';
  panelInstalled.className = 'market-subpanel';
  panelInstalled.setAttribute('data-market-panel', 'installed');
  panelInstalled.hidden = true;

  const panelSource = document.createElement('div');
  panelSource.id = 'mktSourcePanel';
  panelSource.className = 'market-subpanel';
  panelSource.setAttribute('data-market-panel', 'source');
  panelSource.hidden = true;

  body.replaceChildren(panelBrowse, panelInstalled, panelSource);

  searchInput.addEventListener('compositionstart', () => {
    marketSearchComposing = true;
  });
  searchInput.addEventListener('compositionend', (ev) => {
    marketSearchComposing = false;
    const nextVal = String(ev?.target?.value ?? searchInput.value ?? '');
    if (nextVal !== marketQuery) {
      marketQuery = nextVal;
      if (body.__mktScaffold) renderMarketBrowseGrid(body.__mktScaffold);
    }
  });
  searchInput.addEventListener('input', (ev) => {
    if (ev?.isComposing || marketSearchComposing) return;
    marketQuery = String(ev?.target?.value ?? searchInput.value ?? '');
    if (body.__mktScaffold) renderMarketBrowseGrid(body.__mktScaffold);
  });

  if (!body.__mktDelegated) {
    body.__mktDelegated = true;
    body.addEventListener('click', async (ev) => {
      const target = ev?.target;
      if (!target) return;

      const modBtn = closestDatasetEl(target, body, 'mktMod');
      if (modBtn) {
        setMarketModuleFilter(modBtn.dataset.mktMod || '', body.__mktScaffold);
        return;
      }

      const openBtn = closestDatasetEl(target, body, 'mktOpenCapsule');
      if (openBtn) {
        const cid = openBtn.dataset.mktOpenCapsule;
        if (cid && typeof setConsolePage === 'function') {
          setConsolePage(cid, { focus: true });
        }
        return;
      }

      const publishBtn = closestDatasetEl(target, body, 'mktPublish');
      if (publishBtn && !publishBtn.disabled) {
        void openModPublishModal(publishBtn.dataset.mktPublish);
        return;
      }

      const openLocalModalBtn = closestDatasetEl(target, body, 'mktOpenLocalModal');
      if (openLocalModalBtn && !openLocalModalBtn.disabled) {
        openLocalInstallModal();
        return;
      }

      const openPubHubBtn = closestDatasetEl(target, body, 'mktOpenPublishHub');
      if (openPubHubBtn && !openPubHubBtn.disabled) {
        void openModPublishModal('');
        return;
      }

      const installBtn = closestDatasetEl(target, body, 'mktInstall');
      if (installBtn && !installBtn.disabled) {
        void installMarketExtension(installBtn.dataset.mktInstall);
        return;
      }

      const removeLocalBtn = closestDatasetEl(target, body, 'mktRemoveLocal');
      if (removeLocalBtn && !removeLocalBtn.disabled) {
        void uninstallMarketExtension(removeLocalBtn.dataset.mktRemoveLocal, { allowLocal: true });
        return;
      }

      const removeBtn = closestDatasetEl(target, body, 'mktRemove');
      if (removeBtn && !removeBtn.disabled) {
        void uninstallMarketExtension(removeBtn.dataset.mktRemove);
        return;
      }

      const cfgBtn = closestDatasetEl(target, body, 'mktCfg');
      if (cfgBtn) {
        const id = cfgBtn.dataset.mktCfg;
        if (typeof window.openExtensionSettingsInOps === 'function') {
          window.openExtensionSettingsInOps(id);
        }
        return;
      }

      const toggleBtn = closestDatasetEl(target, body, 'mktToggle');
      if (toggleBtn && !toggleBtn.disabled) {
        const id = toggleBtn.dataset.mktToggle;
        const enabled = toggleBtn.dataset.next === '1';
        toggleBtn.disabled = true;
        try {
          const r = await api('/api/extensions/toggle', 'POST', { id, enabled });
          if (r?.ok) {
            await refreshAfterMarketChange(r, [id]);
            showConsoleToast(`扩展 ${id} 已${enabled ? '启用' : '停用'}`);
          } else {
            await uiAlert(r?.error || '操作失败');
          }
        } finally {
          toggleBtn.disabled = false;
        }
        return;
      }

      const quickPathBtn = target.id === 'mktQuickLocalInstallBtn' ? target : target.closest?.('#mktQuickLocalInstallBtn');
      if (quickPathBtn && !quickPathBtn.disabled) {
        const localPath = document.getElementById('mktQuickLocalPath')?.value?.trim() || '';
        if (!localPath) {
          openLocalInstallModal();
          return;
        }
        await installLocalExtension({ localPath });
        return;
      }

      const saveSourceBtn = target.id === 'mktSaveSourceBtn' ? target : target.closest?.('#mktSaveSourceBtn');
      if (saveSourceBtn && !saveSourceBtn.disabled) {
        const sourceMode = document.getElementById('mktSourceMode')?.value || 'auto';
        const registryUrl = document.getElementById('mktRegistryUrl')?.value || '';
        const r = await api('/api/extensions/market/config', 'POST', { sourceMode, registryUrl });
        if (!r?.ok) {
          await uiAlert(r?.error || '保存失败');
          return;
        }
        if (body.__mktScaffold?.panelSource) body.__mktScaffold.panelSource.__mktSourceSig = '';
        await refreshAfterMarketChange(r, [], { force: true });
        showConsoleToast('已切换插件市场索引源');
        return;
      }

      const scaffoldBtn = target.id === 'mktCreateScaffoldBtn' ? target : target.closest?.('#mktCreateScaffoldBtn');
      if (scaffoldBtn && !scaffoldBtn.disabled) {
        const id = document.getElementById('mktNewId')?.value?.trim() || '';
        const name = document.getElementById('mktNewName')?.value?.trim() || '';
        const module = document.getElementById('mktNewModule')?.value || 'ops';
        const description = document.getElementById('mktNewDesc')?.value?.trim() || '';
        const msgEl = document.getElementById('mktScaffoldMsg');
        const r = await api('/api/extensions/scaffold', 'POST', { id, name, module, description });
        if (!r?.ok) {
          if (msgEl) {
            msgEl.textContent = r?.error || '生成失败';
            msgEl.className = 'meta err';
          }
          return;
        }
        marketHighlightPluginId = r.id;
        await refreshAfterMarketChange(r, [r.id]);
        showConsoleToast(`已创建并加载扩展 ${r.id}`);
        setMarketTab('installed', { animate: true });
      }
    });
  }

  const sc = {
    panelBrowse,
    toolbar,
    chipsEl,
    searchInput,
    browseGridWrap,
    panelInstalled,
    panelSource,
  };
  body.__mktScaffold = sc;
  return sc;
}

function getMarketModulesMeta() {
  return Array.isArray(marketState?.modulesMeta) && marketState.modulesMeta.length
    ? marketState.modulesMeta
    : MARKET_FALLBACK_MODULES;
}

function setMarketModuleFilter(nextMod, sc) {
  const normalized = String(nextMod || '').trim();
  const changed = marketFilterMod !== normalized;
  if (!changed) return;
  marketFilterMod = normalized;
  const targetSc = sc || document.getElementById('marketBody')?.__mktScaffold;
  if (targetSc) {
    renderMarketBrowseChips(targetSc, { animate: true });
    renderMarketBrowseGrid(targetSc);
    if (typeof window.animateSubPanel === 'function' && targetSc.browseGridWrap) {
      window.animateSubPanel(targetSc.browseGridWrap);
    }
  }
}

function ensureMarketModuleChipsMounted(chipsEl) {
  if (!chipsEl || chipsEl.__lgSeg || typeof window.mountLiquidSegmented !== 'function') return chipsEl;
  window.mountLiquidSegmented(chipsEl, {
    itemSelector: '.mkt-mod-tab',
    activeClass: 'is-active',
    onPick: (btn) => {
      const modId = btn?.dataset?.mktMod ?? btn?.getAttribute?.('data-mkt-mod') ?? '';
      setMarketModuleFilter(modId);
    },
  });
  return chipsEl;
}

function renderMarketBrowseChips(sc, { animate = false } = {}) {
  const chipsEl = sc?.chipsEl;
  if (!chipsEl) return;
  const allItems = Array.isArray(marketState?.list) ? marketState.list : [];
  const mods = getMarketModulesMeta();
  const specs = [
    { id: '', label: `全部 (${allItems.length})` },
    ...mods.map((m) => ({
      id: String(m.id || ''),
      label: `${m.label} (${marketState?.byModuleCounts?.[m.id]?.total || 0})`,
    })),
  ];

  const existingBtns = Array.from(chipsEl.querySelectorAll('.mkt-mod-tab'));
  const sameShape = existingBtns.length === specs.length
    && existingBtns.every((b, idx) => (b.dataset?.mktMod ?? '') === specs[idx].id);

  if (!sameShape) {
    for (const oldBtn of existingBtns) {
      try { oldBtn.remove(); } catch {}
    }
    for (const sp of specs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'sess-filter-tab mkt-mod-tab';
      btn.dataset.mktMod = sp.id;
      btn.setAttribute('data-mkt-mod', sp.id);
      btn.setAttribute('role', 'tab');
      chipsEl.appendChild(btn);
    }
  }

  const currentBtns = Array.from(chipsEl.querySelectorAll('.mkt-mod-tab'));
  currentBtns.forEach((btn, idx) => {
    const sp = specs[idx];
    if (!sp) return;
    if (btn.textContent !== sp.label) btn.textContent = sp.label;
    const active = marketFilterMod === sp.id;
    btn.classList.toggle('is-active', active);
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
    btn.setAttribute('tabindex', active ? '0' : '-1');
  });

  const wasMounted = Boolean(chipsEl.__lgSeg);
  ensureMarketModuleChipsMounted(chipsEl);
  chipsEl.__lgSeg?.sync?.({ immediate: Boolean(!wasMounted || !animate) });
}

function renderMarketBrowseGrid(sc) {
  if (!sc?.browseGridWrap) return;
  if (!marketState) {
    const emptyHtml = marketLoadError
      ? renderMarketEmptyState({ icon: 'shield', title: '读取插件商店失败', hint: marketLoadError, compact: true })
      : renderMarketEmptyState({ icon: 'clock', title: '正在同步插件商店索引…', hint: '正在读取精选扩展目录与本地安装状态', compact: true });
    patchMarketHtml(sc.browseGridWrap, emptyHtml);
    return;
  }
  const allItems = Array.isArray(marketState.list) ? marketState.list : [];
  const q = marketQuery.trim().toLowerCase();
  const filtered = allItems.filter((it) => {
    if (marketFilterMod && it.module !== marketFilterMod) return false;
    if (!q) return true;
    const hay = `${it.id} ${it.name} ${it.description} ${(it.tags || []).join(' ')} ${it.moduleLabel} ${it.capsuleLabel || ''}`.toLowerCase();
    return hay.includes(q);
  });
  const html = filtered.length
    ? `<div class="market-grid">${filtered.map((it) => renderMarketCard(it)).join('')}</div>`
    : renderMarketEmptyState({ icon: 'sparkle', title: '没有匹配的插件', hint: '尝试切换模块筛选或清空搜索关键词', compact: true });
  patchMarketHtml(sc.browseGridWrap, html);
}

function renderPluginDiagnostics(stats) {
  const d = stats?.diagnostics;
  const chat = stats?.chatDiagnostics;
  const names = { onMessage: '消息', onBeforeWake: '唤醒前', command: '命令' };
  const waitHtml = chat ? `<div class="meta">聊天等待 · P50 / P95（ms）</div>
    <div>${chat.stages.map(s => `${names[s.name] || '其他'} ${Number(s.p50)} / ${Number(s.p95)}（${Number(s.count)} 次）`).join(' · ') || '暂无样本'}</div>
    <div class="meta">后台观察 · 等待 ${Number(chat.queued)} · 执行 ${Number(chat.active)} · 完成 ${Number(chat.completed)} · 丢弃 ${Number(chat.dropped)} · 超时 ${Number(chat.timeouts)} · 异常 ${Number(chat.errors)}</div>` : '';
  if (!d) return waitHtml ? `<section class="market-diagnostics">${waitHtml}<button type="button" class="small" data-refresh-diagnostics>刷新诊断</button></section>` : '';
  const labels = { ready: '运行中', recovering: '恢复中', backoff: '恢复失败，稍后重试',
    idle: '空闲', offline: '离线，下次调用时恢复', closed: '已关闭', failed: '加载失败' };
  const hostRows = (d.hosts || []).map(h => {
    const r = h.resources;
    const usage = r ? `${(Number(r.rss) / 1048576).toFixed(1)} MiB · CPU ${Number(r.cpuMs)} ms` : '暂无采样';
    return `<tr><td>${h.name === 'shared' ? '共享宿主' : '编曲工坊'}</td>
      <td>${labels[h.state] || '未知'}</td><td>${Number(h.pid) || '—'}</td>
      <td>${Number(h.pending)}</td><td>${Number(h.timeouts)} / ${Number(h.recoveries)}</td><td>${usage}</td></tr>`;
  }).join('');
  const rows = [...d.plugins].sort((a, b) => b.p95 - a.p95);
  return `<section class="market-diagnostics">
    <div><strong>插件运行诊断</strong> · ${labels[d.state] || '未知'}
      <button type="button" class="small" data-refresh-diagnostics>刷新诊断</button></div>
    <div class="meta">在途 ${Number(d.pending)} · 宿主超时 ${Number(d.timeouts)} · 自动恢复 ${Number(d.recoveries)} · 恢复失败 ${Number(d.failures)}</div>
    ${d.preparing || d.draining ? `<div class="meta">新进程准备中 ${Number(d.preparing || 0)} · 等待旧进程完成请求 ${Number(d.draining || 0)}</div>` : ''}
    ${hostRows ? `<table><thead><tr><th>进程</th><th>状态</th><th>PID</th><th>在途</th><th>超时 / 恢复</th><th>内存与累计 CPU</th></tr></thead>
      <tbody>${hostRows}</tbody></table>
      <div class="meta">最近一次调用返回时采样，仅统计宿主进程，不含外部渲染程序。</div>` : ''}
    ${waitHtml}
    ${rows.length ? `<table><thead><tr><th>插件</th><th>样本</th><th>异常</th><th>P50 (ms)</th><th>P95 (ms)</th></tr></thead>
      <tbody>${rows.map(r => `<tr><td>${esc(r.id)}</td><td>${Number(r.count)}</td><td>${Number(r.errors)}</td><td>${Number(r.p50)}</td><td>${Number(r.p95)}</td></tr>`).join('')}</tbody></table>` : ''}
    <div class="meta">每个插件最近 128 次已完成调用，含抛出异常的调用。宿主超时单独统计。</div>
  </section>`;
}

function renderMarketInstalledPanel(sc) {
  if (!sc?.panelInstalled) return;
  if (!marketState) {
    const emptyHtml = marketLoadError
      ? renderMarketEmptyState({ icon: 'shield', title: '读取已安装列表失败', hint: marketLoadError, compact: true })
      : renderMarketEmptyState({ icon: 'clock', title: '正在读取已安装扩展…', compact: true });
    patchMarketHtml(sc.panelInstalled, emptyHtml);
    return;
  }
  const allItems = Array.isArray(marketState.list) ? marketState.list : [];
  const mktInstalled = allItems.filter((it) => Boolean(it.installed));
  const localExts = Array.isArray(marketState.localExtensions) ? marketState.localExtensions : [];
  const htmlParts = [
    renderPluginDiagnostics(marketState.stats),
    `<div class="row" style="justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
      <div class="meta">商店已装：<b>${mktInstalled.length}</b> 个 · 本地自有扩展：<b>${localExts.length}</b> 个</div>
      <div class="row" style="gap:8px;flex-wrap:wrap">
        <button type="button" class="small" data-mkt-open-local-modal="1">${MKT_ICO.upload}本地安装自有插件</button>
        <button type="button" class="small" data-mkt-open-publish-hub="1">${MKT_ICO.send}打包提交到 GitHub MOD 仓库</button>
      </div>
    </div>`,
  ];
  if (mktInstalled.length || localExts.length) {
    htmlParts.push(`<div class="market-grid">
      ${localExts.map((ext) => renderLocalExtCard(ext)).join('')}
      ${mktInstalled.map((it) => renderMarketCard(it, { showPublish: true })).join('')}
    </div>`);
  } else {
    htmlParts.push(renderMarketEmptyState({
      icon: 'tray',
      title: '尚未安装任何扩展插件',
      hint: '可点击右上角「本地安装插件」导入你自己的插件，或在「精选插件」一键获取社区扩展',
      compact: true,
    }));
  }
  patchMarketHtml(sc.panelInstalled, htmlParts.join(''));
  const refresh = sc.panelInstalled.querySelector?.('[data-refresh-diagnostics]');
  if (refresh) refresh.onclick = async () => {
    const snapshot = marketState;
    refresh.disabled = true;
    try {
      const result = await api('/api/extensions');
      if (snapshot !== marketState) return;
      if (!result?.ok) throw new Error(result?.error || '刷新诊断失败');
      snapshot.stats = result.stats;
      renderMarketInstalledPanel(sc);
    } catch (err) {
      showConsoleToast(err.message);
    } finally {
      refresh.disabled = false;
    }
  };
}

function renderMarketSourcePanel(sc) {
  if (!sc?.panelSource) return;
  const cfg = marketState?.sourceInfo || {};
  const mods = getMarketModulesMeta();
  const sig = JSON.stringify([
    cfg.sourceMode || 'auto',
    cfg.registryUrl || '',
    Boolean(cfg.fallbackUsed),
    cfg.fallbackReason || '',
    mods.map((m) => `${m.id}:${m.label}`),
  ]);
  if (sc.panelSource.__mktSourceSig === sig && sc.panelSource.innerHTML !== '') return;
  sc.panelSource.__mktSourceSig = sig;

  const modOpts = mods.map((m) => `<option value="${esc(m.id)}">${esc(m.label)} (${esc(m.id)})</option>`).join('');
  sc.panelSource.innerHTML = `<div class="market-dev-grid">
    <div class="market-dev-card">
      <h4 class="u-m-0">${MKT_ICO.upload}本地安装自有插件</h4>
      <div class="meta">支持拖拽上传 <code>.zip</code> 压缩包、单个 <code>.mjs / .js</code> 脚本或整个插件目录，也可直接粘贴本机路径安装；自动扫描敏感权限并热加载挂载胶囊。</div>
      <label for="mktQuickLocalPath">本机插件路径（可选快捷导入）</label>
      <div class="row" style="gap:8px;flex-wrap:wrap">
        <input type="text" id="mktQuickLocalPath" class="u-flex-1-min180" placeholder="例如 ~/my-plugin 或留空打开拖拽面板">
        <button type="button" class="small" id="mktQuickLocalInstallBtn">路径导入</button>
      </div>
      <div class="row u-mt-8" style="gap:8px;flex-wrap:wrap">
        <button type="button" class="small primary" data-mkt-open-local-modal="1">${MKT_ICO.upload}打开文件 / 文件夹拖拽安装器</button>
      </div>
    </div>

    <div class="market-dev-card">
      <h4 class="u-m-0">${MKT_ICO.send}提交已装插件到 GitHub MOD 仓库</h4>
      <div class="meta">把任意已安装并调试好的插件一键补齐标准清单、静态安全体检、生成确定性 <code>&lt;id&gt;-v&lt;version&gt;.zip</code>，直连提交到 <code>LeisureLake/agy-hakimipara</code> 的 <code>mods-registry</code> 分支。</div>
      <div class="meta u-mt-4">• <b>社区投稿</b>：自动 Fork 并创建带安全审计表的 Pull Request（或免 Token 网页投稿）<br>• <b>仓库维护者</b>：一键直推 <code>mods-registry</code> 立即更新索引上架商店</div>
      <div class="row u-mt-8" style="gap:8px;flex-wrap:wrap">
        <button type="button" class="small primary" data-mkt-open-publish-hub="1">${MKT_ICO.send}打开发布与投稿工作台</button>
      </div>
    </div>

    <div class="market-dev-card">
      <h4 class="u-m-0">${MKT_ICO.globe}插件市场索引源</h4>
      <div class="meta">默认「自动」优先读取你的 GitHub 官方商店源，离线或网络异常时自动无感回退本地内置源。</div>
      <label for="mktSourceMode">索引模式</label>
      <select id="mktSourceMode">
        <option value="auto"${cfg.sourceMode === 'auto' ? ' selected' : ''}>自动（远端优先，失败自动兜底本地源）</option>
        <option value="github"${cfg.sourceMode === 'github' ? ' selected' : ''}>GitHub 官方商店源 (LeisureLake)</option>
        <option value="local"${cfg.sourceMode === 'local' ? ' selected' : ''}>仅本地内置源 (market-catalog)</option>
        <option value="gitee"${cfg.sourceMode === 'gitee' ? ' selected' : ''}>Gitee 国内镜像</option>
        <option value="custom"${cfg.sourceMode === 'custom' ? ' selected' : ''}>自定义索引 URL</option>
      </select>
      <label for="mktRegistryUrl">自定义索引 URL（选填）</label>
      <input type="url" id="mktRegistryUrl" value="${esc(cfg.registryUrl || '')}" placeholder="https://.../index.json">
      ${cfg.fallbackUsed ? `<div class="meta">当前已自动回退至本地内置源（${esc(cfg.fallbackReason || '远端暂不可达')}）</div>` : ''}
      <div class="row u-mt-8" style="gap:8px">
        <button type="button" class="small primary" id="mktSaveSourceBtn">保存并刷新索引</button>
      </div>
    </div>

    <div class="market-dev-card">
      <h4 class="u-m-0">${MKT_ICO.puzzle}新建本地插件模板</h4>
      <div class="meta">在数据目录生成包含 <code>extension.json</code>、<code>index.mjs</code>、<code>README.md</code>、<code>LICENSE</code> 的标准目录插件并自动热加载。</div>
      <label for="mktNewId">插件 ID *（小写字母开头，含小写字母/数字/-）</label>
      <input type="text" id="mktNewId" placeholder="例如 my-cool-helper">
      <label for="mktNewName">胶囊显示名称 *</label>
      <input type="text" id="mktNewName" placeholder="例如 群聊实用小助手">
      <label for="mktNewModule">归属侧边栏模块 *</label>
      <select id="mktNewModule">${modOpts}</select>
      <label for="mktNewDesc">功能简介</label>
      <input type="text" id="mktNewDesc" placeholder="一句话描述插件用途">
      <div class="row u-mt-8" style="gap:8px;align-items:center">
        <button type="button" class="small primary" id="mktCreateScaffoldBtn">一键生成并热加载</button>
        <span class="meta" id="mktScaffoldMsg"></span>
      </div>
    </div>
  </div>`;
  upgradeMarketDynamicControls(sc.panelSource);
}

function renderMarketPanelsContent(sc) {
  if (!sc) return;
  if (!marketSearchComposing && document.activeElement !== sc.searchInput && sc.searchInput.value !== marketQuery) {
    sc.searchInput.value = marketQuery;
  }
  renderMarketBrowseChips(sc);
  renderMarketBrowseGrid(sc);
  renderMarketInstalledPanel(sc);
  renderMarketSourcePanel(sc);
}

function setMarketTab(targetTab, { animate = true, keepHighlight = false } = {}) {
  const nextTab = normalizeMarketTabKey(targetTab);
  const prevTab = normalizeMarketTabKey(marketTab);
  const body = document.getElementById('marketBody');
  const sc = body ? ensureMarketBodyScaffold(body) : null;
  const track = ensureMarketTabsMounted();

  if (!keepHighlight) marketHighlightPluginId = '';
  marketTab = nextTab;

  for (const btn of getMarketTabButtons(track)) {
    const key = btn.dataset?.marketTab || btn.getAttribute?.('data-market-tab') || '';
    const active = key === nextTab;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
  }

  const fromIdx = MARKET_TAB_ORDER.indexOf(prevTab);
  const toIdx = MARKET_TAB_ORDER.indexOf(nextTab);
  const motion = {
    dir: toIdx >= fromIdx ? 1 : -1,
    span: Math.max(1, Math.abs(toIdx - fromIdx)),
    changed: prevTab !== nextTab,
  };
  const marketSec = document.getElementById('section-market');
  const onMarketPage = (typeof currentConsolePage === 'string' && currentConsolePage === 'market')
    || Boolean(marketSec && !marketSec.hidden);
  const canAnimate = Boolean(animate && motion.changed && onMarketPage && sc);

  if (!motion.changed && sc) {
    const curPanel = [sc.panelBrowse, sc.panelInstalled, sc.panelSource].find((el) => el.dataset?.marketPanel === nextTab);
    if (curPanel && !curPanel.hidden) {
      renderMarketPanelsContent(sc);
      return;
    }
  }

  if (motion.changed || !track?.__lgSeg) {
    track?.__lgSeg?.sync?.({ immediate: !canAnimate });
  }

  if (!sc) return;
  renderMarketPanelsContent(sc);

  const panels = [sc.panelBrowse, sc.panelInstalled, sc.panelSource];
  const prevEls = panels.filter((el) => el.dataset?.marketPanel === prevTab);
  const nextEls = panels.filter((el) => el.dataset?.marketPanel === nextTab);
  const applyVisibility = () => {
    for (const el of panels) {
      el.hidden = el.dataset?.marketPanel !== nextTab;
    }
  };

  if (canAnimate && typeof window.transitionSubTabPanels === 'function') {
    window.transitionSubTabPanels({
      prevEls,
      nextEls,
      dir: motion.dir,
      span: motion.span,
      hostCard: marketSec,
      animate: true,
      applyVisibility,
    });
  } else {
    applyVisibility();
  }
}

function renderMarketPage() {
  const body = document.getElementById('marketBody');
  const pill = document.getElementById('marketSourcePill');
  const revokedEl = document.getElementById('marketRevokedBanner');
  const track = ensureMarketTabsMounted();
  const source = marketState?.sourceInfo;
  if (pill && source) {
    const stale = source.stale === true;
    pill.textContent = marketSourceText(source) + (stale ? ' · 缓存已过期' : '');
    const hint = source.refreshing && !marketLoadError ? '已请求后台更新。' : '';
    pill.title = stale ? `${hint}点「刷新索引」重新获取列表。` : '';
  }
  if (!body) return;

  marketTab = normalizeMarketTabKey(marketTab);

  if (revokedEl) {
    const rev = Array.isArray(marketState?.revoked) ? marketState.revoked : [];
    if (rev.length > 0) {
      revokedEl.hidden = false;
      revokedEl.innerHTML = `${MKT_ICO.warn}<b>检测到已安装插件存在安全撤回公告：</b>${rev.map((r) => `${esc(r.name || r.id)} v${esc(r.version)}（${esc(r.reason)}）`).join('；')}，建议立即卸载。`;
    } else {
      revokedEl.hidden = true;
      revokedEl.textContent = '';
    }
  }

  for (const btn of getMarketTabButtons(track)) {
    const key = btn.dataset?.marketTab || btn.getAttribute?.('data-market-tab') || '';
    const active = key === marketTab;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
  }
  track?.__lgSeg?.sync?.({ immediate: true });

  const sc = ensureMarketBodyScaffold(body);
  renderMarketPanelsContent(sc);
  for (const el of [sc.panelBrowse, sc.panelInstalled, sc.panelSource]) {
    el.hidden = el.dataset?.marketPanel !== marketTab;
  }

  if (marketHighlightPluginId && typeof body.querySelector === 'function') {
    const targetCard = body.querySelector(`[data-mkt-card-id="${cssAttrEsc(marketHighlightPluginId)}"]`);
    if (targetCard && targetCard.scrollIntoView) {
      targetCard.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }
}

function refreshExtensionMarket({ force = false } = {}) {
  const pending = marketListRequest;
  if (pending && pending.installed === __lastExtensionsPayload && (!force || pending.force)) {
    return pending.promise;
  }
  const request = { force, installed: __lastExtensionsPayload };
  marketListRequest = request;
  request.promise = readMarketSnapshot(request);
  return request.promise;
}

async function readMarketSnapshot(request) {
  try {
    const r = await api(request.force ? '/api/extensions/market/list?force=1' : '/api/extensions/market/list');
    if (marketListRequest !== request) return;
    if (r?.ok) {
      marketLoadError = '';
      marketState = r;
      if (Array.isArray(r.extensions)) window.syncInstalledExtensionsData?.(r);
      updateSidebarMarketBadge();
    } else {
      marketLoadError = r?.error || '读取插件商店失败';
    }
  } catch (err) {
    if (marketListRequest === request) marketLoadError = err?.message || String(err);
  } finally {
    if (marketListRequest === request) {
      marketListRequest = null;
      if (typeof currentConsolePage === 'string' && currentConsolePage === 'market') renderMarketPage();
    }
  }
}

function refreshAfterMarketChange(result, changedIds = [], { force = false } = {}) {
  marketListRequest = null;
  for (const id of changedIds) extGuideCache.delete(id);
  if (Array.isArray(result?.extensions) && typeof renderExtensionsTable === 'function') {
    renderExtensionsTable(result);
  }
  return refreshExtensionMarket({ force });
}

async function postMarketWithProgress(path, body) {
  const wrap = document.getElementById('marketProgressWrap');
  const textEl = document.getElementById('marketProgressText');
  const pctEl = document.getElementById('marketProgressPct');
  const fillEl = document.getElementById('marketProgressFill');
  if (textEl) textEl.textContent = '准备中…';
  if (pctEl) pctEl.textContent = '0%';
  if (fillEl) fillEl.style.width = '0%';
  if (wrap) wrap.hidden = false;

  let active = true;
  let timer;
  const tick = async () => {
    if (!active) return;
    try {
      const r = await api('/api/extensions/market/progress');
      const p = r?.progress;
      if (!active || !p) return;
      const stageMap = { index: '校验索引', download: '下载安装包', install: '校验并解压', start: '热加载插件' };
      const batchTxt = p.batch ? `(${p.batch.index}/${p.batch.total}) ` : '';
      let pct = p.stage === 'index' ? 15 : (p.stage === 'install' ? 75 : (p.stage === 'start' ? 92 : 40));
      if (p.stage === 'download' && p.total > 0) {
        pct = Math.max(20, Math.min(70, Math.round((p.received / p.total) * 50) + 20));
      }
      if (textEl) textEl.textContent = `${batchTxt}${p.name || p.id} · ${stageMap[p.stage] || '处理中'}…`;
      if (pctEl) pctEl.textContent = `${pct}%`;
      if (fillEl) fillEl.style.width = `${pct}%`;
    } catch {
      // 进度读取失败不应打断安装
    } finally {
      if (active) timer = setTimeout(tick, 350);
    }
  };
  timer = setTimeout(tick, 350);
  try {
    return await api(path, 'POST', body);
  } finally {
    active = false;
    clearTimeout(timer);
    if (wrap) wrap.hidden = true;
  }
}

async function runMarketOperation(operation) {
  if (marketBusy) return;
  marketBusy = true;
  const updateBtn = document.getElementById('marketUpdateAllBtn');
  try {
    if (updateBtn) updateBtn.disabled = true;
    renderMarketPage();
    await operation();
  } catch (err) {
    await uiAlert(`商店操作异常：${err?.message || String(err)}`);
  } finally {
    marketBusy = false;
    if (updateBtn) updateBtn.disabled = false;
    renderMarketPage();
  }
}

async function installMarketExtension(id) {
  if (!id) return;
  await runMarketOperation(async () => {
    const install = (confirmCapabilities, approvalId) => postMarketWithProgress('/api/extensions/market/install', { id, confirmCapabilities, approvalId });
    let r = await install(false);
    if (r?.needConfirm) {
      const caps = (r.capabilityDetails || []).map((c) => `• ${c.label}：${c.description}`).join('\n');
      const ok = await uiConfirm(`插件「${r.name || id}」v${r.version} 声明了以下运行权限：\n\n${caps}\n\n确认信任并安装该插件吗？`);
      if (!ok) return;
      r = await install(true, r.approvalId);
    }
    if (!r?.ok) {
      await uiAlert(r?.error || r?.message || '安装失败');
      return;
    }
    await refreshAfterMarketChange(r, [id]);
    showConsoleToast(r.message || `已安装 ${id}`);
  });
}

async function uninstallMarketExtension(id, { purge = false, allowLocal = false } = {}) {
  if (!id) return;
  await runMarketOperation(async () => {
    const shouldPurge = Boolean(purge);
    const kindLabel = allowLocal ? '本地扩展' : '商店插件';
    const confirmMsg = shouldPurge
      ? `确认卸载${kindLabel}「${id}」并清除已保存配置？\n\n插件源码将安全归档到 extensions/.trash/，同时清理该插件的配置与启停记录。`
      : `确认卸载${kindLabel}「${id}」？\n\n插件源码将安全归档到 extensions/.trash/，已保存的配置将保留以便日后重装恢复。`;
    if (!await uiConfirm(confirmMsg)) return;
    const reqBody = allowLocal ? { id, purge: shouldPurge, allowLocal: true } : { id, purge: shouldPurge };
    const r = await api('/api/extensions/market/remove', 'POST', reqBody);
    if (!r?.ok) {
      await uiAlert(r?.error || r?.message || '卸载失败');
      return;
    }
    await refreshAfterMarketChange(r, [id]);
    if (typeof currentConsolePage === 'string' && currentConsolePage === `ext:${id}` && typeof setConsolePage === 'function') {
      setConsolePage('market', { focus: true });
    }
    showConsoleToast(r.message || `已卸载 ${id}`);
  });
}

async function updateAllMarketExtensions() {
  await runMarketOperation(async () => {
    const r = await postMarketWithProgress('/api/extensions/market/update-all', {});
    const updatedIds = Array.isArray(r?.updated) ? r.updated.map((item) => item.id) : [];
    await refreshAfterMarketChange(r, updatedIds);
    const summary = r?.message || r?.error || (r?.ok ? '已完成一键更新' : '部分插件更新失败');
    const detail = r?.failed?.[0] || r?.skipped?.[0];
    showConsoleToast(detail ? `${summary} · ${detail.name || detail.id}：${detail.message}` : summary);
  });
}

// ── 本地安装自有插件（支持 .zip / 单 .mjs / 文件夹 / 拖拽目录 / 本机路径） ─────

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, sub);
  }
  return typeof btoa === 'function' ? btoa(binary) : Buffer.from(bytes).toString('base64');
}

function shouldSkipBrowserUploadPath(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!norm) return true;
  const segs = norm.split('/').filter(Boolean);
  if (!segs.length) return true;
  for (let i = 0; i < segs.length - 1; i += 1) {
    const s = segs[i];
    if (s === 'node_modules' || s === '.git' || s === '__MACOSX' || s === '.trash' || s.startsWith('.')) {
      return true;
    }
  }
  const base = segs[segs.length - 1];
  return base === '.DS_Store' || base === 'Thumbs.db' || base.startsWith('._');
}

async function buildPayloadFromBrowserFiles(fileRecords) {
  if (!Array.isArray(fileRecords) || fileRecords.length === 0) {
    throw new Error('未选择任何插件文件');
  }
  if (fileRecords.length === 1 && /\.zip$/i.test(fileRecords[0].file?.name || fileRecords[0].relPath || '')) {
    const f = fileRecords[0].file;
    const buf = await f.arrayBuffer();
    return {
      fileName: f.name,
      zipBase64: arrayBufferToBase64(buf),
    };
  }
  const files = [];
  for (const rec of fileRecords) {
    const f = rec.file;
    const rel = String(rec.relPath || f?.webkitRelativePath || f?.name || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!f || !rel || shouldSkipBrowserUploadPath(rel)) continue;
    const buf = await f.arrayBuffer();
    files.push({
      path: rel,
      contentBase64: arrayBufferToBase64(buf),
    });
  }
  if (!files.length) {
    throw new Error('所选目录中未找到有效的插件源码文件');
  }
  return {
    fileName: fileRecords[0].relPath || fileRecords[0].file?.name || '',
    files,
  };
}

async function extractDroppedFileRecords(dataTransfer) {
  const items = Array.from(dataTransfer?.items || []);
  const webkitEntries = items
    .map((it) => (typeof it.webkitGetAsEntry === 'function' ? it.webkitGetAsEntry() : null))
    .filter(Boolean);

  if (webkitEntries.some((e) => e.isDirectory)) {
    const collected = [];
    const readEntry = async (entry, prefix = '') => {
      if (entry.isFile) {
        const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (shouldSkipBrowserUploadPath(relPath)) return;
        const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
        collected.push({ relPath, file });
      } else if (entry.isDirectory) {
        if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '__MACOSX' || entry.name.startsWith('.')) {
          return;
        }
        const dirPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
        const reader = entry.createReader();
        while (true) {
          const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
          if (!batch || batch.length === 0) break;
          for (const child of batch) {
            await readEntry(child, dirPrefix);
          }
        }
      }
    };
    for (const rootEntry of webkitEntries) {
      await readEntry(rootEntry, '');
    }
    return collected;
  }

  return Array.from(dataTransfer?.files || []).map((file) => ({
    relPath: file.webkitRelativePath || file.name,
    file,
  }));
}

function collectLocalInstallModalOverrides() {
  const overrideModule = document.getElementById('localInstallOverrideModule')?.value?.trim() || '';
  const overrideId = document.getElementById('localInstallOverrideId')?.value?.trim() || '';
  const overrideName = document.getElementById('localInstallOverrideName')?.value?.trim() || '';
  const author = document.getElementById('localInstallOverrideAuthor')?.value?.trim() || '';
  return {
    ...(overrideModule ? { overrideModule } : {}),
    ...(overrideId ? { overrideId } : {}),
    ...(overrideName ? { overrideName } : {}),
    ...(author ? { author } : {}),
  };
}

function setLocalInstallStatus(text, isErr = false) {
  const el = document.getElementById('localInstallStatusMsg');
  if (!el) return;
  el.textContent = String(text || '');
  el.className = isErr ? 'meta err u-mt-8' : 'meta u-mt-8';
}

function openLocalInstallModal() {
  const ov = document.getElementById('localInstallModalOverlay');
  if (!ov) return;
  setLocalInstallStatus('');
  upgradeMarketDynamicControls(ov);
  ov.classList.add('open');
}

function closeLocalInstallModal() {
  document.getElementById('localInstallModalOverlay')?.classList?.remove('open');
}

async function installLocalExtension(payload) {
  if (!payload || typeof payload !== 'object') return null;
  let finalResult = null;
  await runMarketOperation(async () => {
    setLocalInstallStatus('正在校验并准备本地插件包…');
    let overwrite = false;
    let approvalId = '';
    let r = await postMarketWithProgress('/api/extensions/market/install-local', {
      ...payload,
      confirmCapabilities: false,
      overwrite: false,
    });

    if (r?.needOverwrite) {
      const okOverwrite = await uiConfirm(
        r.message || `本地已存在同名插件「${r.id}」，确认用当前本地包覆盖并保留现有配置吗？`,
      );
      if (!okOverwrite) {
        setLocalInstallStatus('已取消覆盖安装');
        return;
      }
      overwrite = true;
      approvalId = r.approvalId || '';
      r = await postMarketWithProgress('/api/extensions/market/install-local', {
        approvalId,
        overwrite: true,
        confirmCapabilities: false,
      });
    }

    if (r?.needConfirm) {
      const caps = (r.capabilityDetails || []).map((c) => `• ${c.label || c.id}：${c.description || ''}`).join('\n');
      const undeclaredHint = Array.isArray(r.undeclaredCapabilities) && r.undeclaredCapabilities.length > 0
        ? `\n\n（注：静态扫描自动识别并补齐了代码使用的权限：${r.undeclaredCapabilities.join(', ')}）`
        : '';
      const okCap = await uiConfirm(
        `本地插件「${r.name || r.id}」v${r.version || '1.0.0'} 需要以下运行权限：\n\n${caps}${undeclaredHint}\n\n确认信任并安装该本地插件吗？`,
      );
      if (!okCap) {
        setLocalInstallStatus('已取消权限授权');
        return;
      }
      r = await postMarketWithProgress('/api/extensions/market/install-local', {
        approvalId: r.approvalId || approvalId,
        overwrite,
        confirmCapabilities: true,
      });
    }

    if (!r?.ok) {
      const errMsg = r?.error || r?.message || '本地安装失败';
      setLocalInstallStatus(errMsg, true);
      await uiAlert(errMsg);
      return;
    }

    finalResult = r;
    setLocalInstallStatus('');
    closeLocalInstallModal();
    marketHighlightPluginId = r.id || '';
    if (typeof setConsolePage === 'function' && currentConsolePage !== 'market') {
      setConsolePage('market', { focus: true });
    }
    await refreshAfterMarketChange(r, r.id ? [r.id] : []);
    setMarketTab('installed', { animate: true, keepHighlight: true });
    showConsoleToast(r.message || `本地插件 ${r.id} 安装成功`);
  });
  return finalResult;
}

async function handleBrowserFileInstall(fileRecords) {
  try {
    setLocalInstallStatus('正在读取所选插件文件…');
    const filePayload = await buildPayloadFromBrowserFiles(fileRecords);
    const overrides = collectLocalInstallModalOverrides();
    await installLocalExtension({ ...filePayload, ...overrides });
  } catch (err) {
    const msg = err?.message || String(err);
    setLocalInstallStatus(msg, true);
    await uiAlert(msg);
  }
}

// ── GitHub MOD 仓库可视化打包、静态审计与一键提交发布台 ─────────────────────

function downloadBase64Zip(fileName, zipBase64) {
  const cleanName = String(fileName || 'plugin-package.zip').trim();
  const b64 = String(zipBase64 || '').trim();
  if (!b64 || typeof document?.createElement !== 'function') return false;
  const link = document.createElement('a');
  let objectUrl = '';
  try {
    if (typeof atob === 'function' && typeof Blob === 'function' && typeof URL?.createObjectURL === 'function') {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      const blob = new Blob([bytes], { type: 'application/zip' });
      objectUrl = URL.createObjectURL(blob);
      link.href = objectUrl;
    } else {
      link.href = `data:application/zip;base64,${b64}`;
    }
    link.download = cleanName;
    link.style.display = 'none';
    document.body?.appendChild?.(link);
    link.click?.();
    link.remove?.();
    if (objectUrl) setTimeout(() => { try { URL.revokeObjectURL(objectUrl); } catch {} }, 10_000);
    return true;
  } catch {
    return false;
  }
}

function updateModPublishAuthUi(cfg, verifiedUser = null) {
  const badge = document.getElementById('modPubAuthBadge');
  const clearBtn = document.getElementById('modPubClearTokenBtn');
  const repoInput = document.getElementById('modPubRepo');
  const modeSelect = document.getElementById('modPubMode');
  const hintEl = document.getElementById('modPubAuthHint');

  if (repoInput && cfg?.repo && !repoInput.dataset.userEdited) {
    repoInput.value = cfg.repo;
  }
  if (clearBtn) {
    clearBtn.hidden = !cfg?.hasSavedToken;
  }
  if (!badge) return;

  if (verifiedUser?.ok) {
    badge.className = 'pill g';
    badge.textContent = `@${verifiedUser.login}${verifiedUser.canDirectPush ? ' · 可直推维护者' : ' · Fork PR 模式'}`;
    if (modeSelect && verifiedUser.canDirectPush && !modeSelect.dataset.userEdited) {
      modeSelect.value = 'direct';
      upgradeMarketDynamicControls(modeSelect.parentElement || modeSelect);
    }
    if (hintEl) {
      hintEl.textContent = verifiedUser.canDirectPush
        ? `已认证 @${verifiedUser.login}：拥有 ${verifiedUser.repo} 推送权限，可直接推送到 ${verifiedUser.branch || 'mods-registry'} 立即上架，也可发起 PR。`
        : `已认证 @${verifiedUser.login}：提交时将自动在你的账号下同步 Fork 并向 ${verifiedUser.repo} (${verifiedUser.branch || 'mods-registry'}) 发起 Pull Request。`;
    }
    return;
  }

  const srcMap = {
    saved: `已保存 Token (${cfg?.maskedToken || '已就绪'})`,
    'gh-cli': '已自动识别本机 gh CLI 登录态',
    env: `已识别环境变量 Token (${cfg?.maskedToken || '已就绪'})`,
    input: '使用当前输入 Token',
  };
  if (cfg?.authConfigured) {
    badge.className = 'pill g';
    badge.textContent = srcMap[cfg.authSource] || 'GitHub 凭据已就绪';
  } else {
    badge.className = 'pill y';
    badge.textContent = '未配置 Token（可粘贴或用免 Token 网页投稿）';
  }
}

function collectModPublishFormPatch() {
  const name = document.getElementById('modPubName')?.value?.trim() || '';
  const version = document.getElementById('modPubVersion')?.value?.trim() || '';
  const module = document.getElementById('modPubModule')?.value || 'ops';
  const capsuleLabel = document.getElementById('modPubCapsuleLabel')?.value?.trim() || '';
  const author = document.getElementById('modPubAuthor')?.value?.trim() || '';
  const license = document.getElementById('modPubLicense')?.value?.trim() || 'MIT';
  const tagsRaw = document.getElementById('modPubTags')?.value?.trim() || '';
  const description = document.getElementById('modPubDesc')?.value?.trim() || '';
  const tags = tagsRaw
    ? tagsRaw.split(/[,，]+/).map((t) => t.trim()).filter(Boolean)
    : [];
  return {
    ...(name ? { name } : {}),
    ...(version ? { version } : {}),
    module,
    ...(capsuleLabel ? { capsuleLabel } : {}),
    ...(author ? { author } : {}),
    ...(license ? { license } : {}),
    tags,
    ...(description ? { description } : {}),
  };
}

function populateModPublishForm(entry) {
  if (!entry) return;
  const setVal = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.value = String(val ?? '');
  };
  setVal('modPubName', entry.name || entry.id || '');
  setVal('modPubVersion', entry.version || '1.0.0');
  setVal('modPubModule', entry.module || 'ops');
  setVal('modPubCapsuleLabel', entry.capsuleLabel || entry.name || entry.id || '');
  setVal('modPubAuthor', entry.author || '');
  setVal('modPubLicense', entry.license || 'MIT');
  setVal('modPubTags', Array.isArray(entry.tags) ? entry.tags.join(', ') : '');
  setVal('modPubDesc', entry.description || '');
  const modSel = document.getElementById('modPubModule');
  if (modSel) upgradeMarketDynamicControls(modSel.parentElement || modSel);
}

function renderModPublishAuditResult(data) {
  const box = document.getElementById('modPubAuditBox');
  const fixBtn = document.getElementById('modPubAutoFixBtn');
  if (!box) return;
  if (!data?.ok) {
    box.className = 'mod-audit-box is-warn u-mt-8';
    box.innerHTML = `<strong>读取插件信息失败：</strong>${esc(data?.error || '未知错误')}`;
    if (fixBtn) fixBtn.hidden = true;
    return;
  }
  const audit = data.audit || { ok: false, errors: [], warnings: [] };
  const needFix = Boolean(!audit.ok || audit.canAutoFix || data.wasSingleFile);
  if (fixBtn) {
    fixBtn.hidden = !needFix;
  }
  const sizeKb = ((Number(data.sizeBytes) || 0) / 1024).toFixed(1);
  const caps = Array.isArray(data.registryEntry?.capabilities) && data.registryEntry.capabilities.length
    ? data.registryEntry.capabilities.map((c) => `<code>${esc(c)}</code>`).join(' ')
    : '<span class="pill g">无敏感权限</span>';

  if (audit.ok && !data.wasSingleFile) {
    const warnHtml = Array.isArray(audit.warnings) && audit.warnings.length
      ? `<div class="meta u-mt-4">提示：${audit.warnings.map((w) => esc(w)).join('；')}</div>`
      : '';
    box.className = 'mod-audit-box is-ok u-mt-8';
    box.innerHTML = `<div class="row" style="justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
        <strong>静态安全与 MOD 仓库规范检查已通过</strong>
        <span class="meta">包名 <code>${esc(data.zipFileName)}</code> (${sizeKb} KB · ${Array.isArray(data.fileList) ? data.fileList.length : 0} 个文件)</span>
      </div>
      <div class="meta u-mt-4">权限声明：${caps} · SHA-256：<code>${esc(String(data.sha256 || '').slice(0, 16))}…</code></div>
      ${warnHtml}`;
  } else {
    const errs = [...(audit.errors || [])];
    if (data.wasSingleFile) {
      errs.unshift('当前为单文件 .mjs 脚本，点击右上角「一键补齐规范清单」即可自动升级为包含 extension.json / README.md / LICENSE 的标准目录包');
    }
    box.className = 'mod-audit-box is-warn u-mt-8';
    box.innerHTML = `<strong>待补齐或修复以下项目（提交或导出时勾选自动补齐也可一键处理）：</strong>
      <ul>${errs.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>`;
  }
}

function showModPublishResultBanner(html, isErr = false) {
  const box = document.getElementById('modPubResultBox');
  if (!box) return;
  box.hidden = false;
  box.className = isErr ? 'mod-pub-result is-err u-mt-10' : 'mod-pub-result u-mt-10';
  box.innerHTML = html;
  box.querySelector('[data-mod-pub-refresh-mkt]')?.addEventListener('click', () => {
    closeModPublishModal();
    void openExtensionMarket({ tab: 'browse' });
    void refreshExtensionMarket({ force: true });
  });
}

function hideModPublishResultBanner() {
  const box = document.getElementById('modPubResultBox');
  if (box) {
    box.hidden = true;
    box.innerHTML = '';
  }
}

async function inspectModForPublish(extId, { autoFix = false, persistChanges = false, useFormPatch = false } = {}) {
  ensureMarketVarsInit();
  const clean = String(extId || modPublishState.currentId || '').trim();
  if (!clean) return null;
  modPublishState.currentId = clean;
  hideModPublishResultBanner();
  const auditBox = document.getElementById('modPubAuditBox');
  if (auditBox) {
    auditBox.className = 'mod-audit-box u-mt-8';
    auditBox.innerHTML = '<span class="meta">正在对插件执行静态权限、敏感凭据与打包规范检查…</span>';
  }
  const patch = useFormPatch ? collectModPublishFormPatch() : null;
  const r = await api('/api/extensions/market/publish-inspect', 'POST', {
    id: clean,
    patch,
    autoFix,
    persistChanges,
  });
  if (r?.ok) {
    modPublishState.lastInspected = r;
    if (!useFormPatch || autoFix) {
      populateModPublishForm(r.registryEntry);
    }
    if (r.publishConfig) {
      updateModPublishAuthUi(r.publishConfig);
    }
    if (r.diskChanged) {
      await refreshAfterMarketChange(r, [clean]);
    }
  }
  renderModPublishAuditResult(r);
  return r;
}

function getPublishableInstalledPlugins() {
  const all = [...(window.__installedExtensionsMap instanceof Map ? window.__installedExtensionsMap.values() : [])]
    .filter((ext) => isPublishablePluginItem(ext));
  all.sort((a, b) => {
    const aLocal = a.source !== 'market' ? 0 : 1;
    const bLocal = b.source !== 'market' ? 0 : 1;
    if (aLocal !== bLocal) return aLocal - bLocal;
    return String(a.id).localeCompare(String(b.id));
  });
  return all;
}

async function openModPublishModal(preferredId = '') {
  ensureMarketVarsInit();
  if (window.__installedExtensionsMap.size === 0) {
    await refreshExtensionMarket({ force: false });
  }
  const candidates = getPublishableInstalledPlugins();
  if (!candidates.length) {
    await uiAlert('当前尚未安装可提交的扩展插件。\n\n请先点击「本地安装插件」导入你的插件，或在「源与开发」生成本地插件模板。');
    return;
  }

  const targetId = candidates.some((c) => c.id === preferredId)
    ? preferredId
    : candidates[0].id;

  const sel = document.getElementById('modPubPluginSelect');
  if (sel) {
    sel.innerHTML = candidates.map((ext) => {
      const tag = ext.source === 'market' ? '商店已装' : '本地扩展';
      return `<option value="${esc(ext.id)}"${ext.id === targetId ? ' selected' : ''}>[${tag}] ${esc(ext.name || ext.id)} (${esc(ext.id)} · v${esc(ext.version || '1.0.0')})</option>`;
    }).join('');
  }

  const ov = document.getElementById('modPublishModalOverlay');
  if (ov) {
    upgradeMarketDynamicControls(ov);
    ov.classList.add('open');
  }
  await inspectModForPublish(targetId, { autoFix: false, persistChanges: false, useFormPatch: false });
}

function closeModPublishModal() {
  document.getElementById('modPublishModalOverlay')?.classList?.remove('open');
}

async function exportModZipPackage({ openIssuePage = false } = {}) {
  ensureMarketVarsInit();
  const id = document.getElementById('modPubPluginSelect')?.value || modPublishState.currentId;
  if (!id || modPublishState.busy) return null;
  modPublishState.busy = true;
  const btn = document.getElementById(openIssuePage ? 'modPubWebIssueBtn' : 'modPubExportZipBtn');
  if (btn) btn.disabled = true;
  try {
    const patch = collectModPublishFormPatch();
    const r = await api('/api/extensions/market/export', 'POST', {
      id,
      patch,
      autoFix: true,
      persistChanges: true,
    });
    if (!r?.ok) {
      await uiAlert(r?.error || '导出安装包失败');
      return null;
    }
    renderModPublishAuditResult({
      ok: true,
      zipFileName: r.fileName,
      sizeBytes: r.sizeBytes,
      sha256: r.sha256,
      fileList: modPublishState.lastInspected?.fileList || [],
      registryEntry: r.registryEntry,
      audit: r.audit,
    });
    if (r.audit && !r.audit.ok) {
      await uiAlert(`导出前静态安全检查存在未通过项：\n• ${r.audit.errors.join('\n• ')}`);
      return r;
    }
    downloadBase64Zip(r.fileName, r.zipBase64);
    if (openIssuePage && r.issueFallbackUrl) {
      try {
        window.open?.(r.issueFallbackUrl, '_blank', 'noopener,noreferrer');
      } catch {}
      showModPublishResultBanner(
        `已导出标准包 <code>${esc(r.fileName)}</code>，请在新打开的 GitHub 投稿页面将 <code>.zip</code> 拖入正文中提交：<a href="${esc(r.issueFallbackUrl)}" target="_blank" rel="noopener noreferrer" style="font-weight:600;margin-left:6px">点此打开 GitHub 投稿页 ↗</a>`,
      );
    } else {
      showConsoleToast(`已导出标准插件包 ${r.fileName}`);
    }
    await refreshExtensionMarket({ force: false });
    return r;
  } finally {
    modPublishState.busy = false;
    if (btn) btn.disabled = false;
  }
}

async function verifyModGithubAuth() {
  const btn = document.getElementById('modPubVerifyBtn');
  const githubToken = document.getElementById('modPubTokenInput')?.value?.trim() || '';
  const repo = document.getElementById('modPubRepo')?.value?.trim() || '';
  const remember = Boolean(document.getElementById('modPubRememberToken')?.checked);
  if (btn) btn.disabled = true;
  try {
    const r = await api('/api/extensions/market/publish-verify', 'POST', { githubToken, repo });
    if (!r?.ok) {
      await uiAlert(r?.error || 'GitHub 认证校验失败');
      return r;
    }
    if (remember && githubToken) {
      const savedCfg = await api('/api/extensions/market/publish-config', 'POST', { repo, githubToken });
      updateModPublishAuthUi(savedCfg, r);
      const tokenEl = document.getElementById('modPubTokenInput');
      if (tokenEl) tokenEl.value = '';
    } else {
      updateModPublishAuthUi(null, r);
    }
    showConsoleToast(`GitHub 账号 @${r.login} 验证成功${r.canDirectPush ? '（可直推 mods-registry）' : '（将通过 Fork 发起 PR）'}`);
    return r;
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function submitModToGithub({ allowVersionBumpPrompt = true } = {}) {
  ensureMarketVarsInit();
  const id = document.getElementById('modPubPluginSelect')?.value || modPublishState.currentId;
  if (!id || modPublishState.busy) return null;
  modPublishState.busy = true;
  const submitBtn = document.getElementById('modPubSubmitBtn');
  if (submitBtn) submitBtn.disabled = true;
  hideModPublishResultBanner();

  try {
    const mode = document.getElementById('modPubMode')?.value === 'direct' ? 'direct' : 'pr';
    const repo = document.getElementById('modPubRepo')?.value?.trim() || '';
    const githubToken = document.getElementById('modPubTokenInput')?.value?.trim() || '';
    const rememberToken = Boolean(document.getElementById('modPubRememberToken')?.checked);
    const patch = collectModPublishFormPatch();

    const r = await api('/api/extensions/market/publish-github', 'POST', {
      id,
      mode,
      repo,
      patch,
      autoFix: true,
      githubToken,
      rememberToken,
    });

    if (r?.needVersionBump && r?.suggestedVersion && allowVersionBumpPrompt) {
      const okBump = await uiConfirm(
        `${r.error}\n\n是否自动将版本号升级为 v${r.suggestedVersion} 并立即提交？`,
      );
      if (okBump) {
        const verInput = document.getElementById('modPubVersion');
        if (verInput) verInput.value = r.suggestedVersion;
        modPublishState.busy = false;
        if (submitBtn) submitBtn.disabled = false;
        return submitModToGithub({ allowVersionBumpPrompt: false });
      }
    }

    if (!r?.ok) {
      if (r?.audit) {
        renderModPublishAuditResult({
          ok: true,
          zipFileName: `${id}-v${patch.version || '1.0.0'}.zip`,
          sizeBytes: 0,
          sha256: '',
          fileList: [],
          registryEntry: patch,
          audit: r.audit,
        });
      }
      showModPublishResultBanner(`<strong>提交未成功：</strong>${esc(r?.error || '未知错误')}`, true);
      return r;
    }

    if (rememberToken && githubToken) {
      const tokenEl = document.getElementById('modPubTokenInput');
      if (tokenEl) tokenEl.value = '';
    }

    await refreshAfterMarketChange(r, [id], { force: r.mode === 'direct' });
    await inspectModForPublish(id, { autoFix: false, persistChanges: false, useFormPatch: false });

    if (r.mode === 'direct') {
      showModPublishResultBanner(
        `<strong>已直接发布上架至 <code>${esc(r.repo)}@${esc(r.branch)}</code>！</strong><br>`
        + `提交记录：<a href="${esc(r.commitUrl)}" target="_blank" rel="noopener noreferrer" style="font-weight:600">${esc(String(r.commitSha || '').slice(0, 7))} ↗</a>`
        + ` · <button type="button" class="small primary" data-mod-pub-refresh-mkt="1" style="margin-left:6px">立即回商店查看</button>`,
      );
    } else {
      showModPublishResultBanner(
        `<strong>${esc(r.message || '已发起 MOD 投稿 Pull Request！')}</strong><br>`
        + `PR 地址：<a href="${esc(r.prUrl)}" target="_blank" rel="noopener noreferrer" style="font-weight:600">点击在 GitHub 查看 PR #${esc(r.prNumber)} ↗</a>`,
      );
    }
    showConsoleToast(r.message || `已提交 ${id} 到 GitHub MOD 仓库`);
    return r;
  } catch (err) {
    showModPublishResultBanner(`<strong>提交异常：</strong>${esc(err?.message || String(err))}`, true);
    return null;
  } finally {
    modPublishState.busy = false;
    if (submitBtn) submitBtn.disabled = false;
  }
}

async function openExtensionMarket({ tab = 'browse', module = '', highlightId = '' } = {}) {
  if (tab) marketTab = normalizeMarketTabKey(tab);
  if (module !== undefined) marketFilterMod = module;
  marketHighlightPluginId = highlightId || '';
  if (typeof setConsolePage === 'function' && currentConsolePage !== 'market') {
    setConsolePage('market', { focus: true });
  }
  renderMarketPage();
  await refreshExtensionMarket({ force: false });
}

window.openExtensionMarket = openExtensionMarket;
window.refreshExtensionMarket = refreshExtensionMarket;
window.uninstallMarketExtension = uninstallMarketExtension;
window.installLocalExtension = installLocalExtension;
window.openLocalInstallModal = openLocalInstallModal;
window.openModPublishModal = openModPublishModal;
window.submitModToGithub = submitModToGithub;
window.renderMarketPage = renderMarketPage;
window.setMarketTab = setMarketTab;

ensureMarketTabsMounted();

document.getElementById('extOpenMarketBtn')?.addEventListener?.('click', () => {
  void openExtensionMarket({ tab: 'browse' });
});
document.getElementById('marketRefreshBtn')?.addEventListener?.('click', () => {
  void refreshExtensionMarket({ force: true });
});
document.getElementById('marketLocalInstallBtn')?.addEventListener?.('click', () => {
  openLocalInstallModal();
});
document.getElementById('marketOpenPublishBtn')?.addEventListener?.('click', () => {
  void openModPublishModal('');
});

// 本地安装弹窗事件绑定
document.getElementById('localInstallCloseTopBtn')?.addEventListener?.('click', closeLocalInstallModal);
document.getElementById('localInstallCancelBtn')?.addEventListener?.('click', closeLocalInstallModal);
document.getElementById('localInstallModalOverlay')?.addEventListener?.('click', (ev) => {
  if (ev.target?.id === 'localInstallModalOverlay') closeLocalInstallModal();
});
document.getElementById('localInstallPickFileBtn')?.addEventListener?.('click', (ev) => {
  ev.stopPropagation?.();
  const inp = document.getElementById('localInstallFileInput');
  if (inp) { inp.value = ''; inp.click(); }
});
document.getElementById('localInstallPickDirBtn')?.addEventListener?.('click', (ev) => {
  ev.stopPropagation?.();
  const inp = document.getElementById('localInstallDirInput');
  if (inp) { inp.value = ''; inp.click(); }
});
document.getElementById('localInstallFileInput')?.addEventListener?.('change', (ev) => {
  const files = Array.from(ev.target?.files || []);
  if (files.length) void handleBrowserFileInstall(files.map((file) => ({ relPath: file.name, file })));
});
document.getElementById('localInstallDirInput')?.addEventListener?.('change', (ev) => {
  const files = Array.from(ev.target?.files || []);
  if (files.length) void handleBrowserFileInstall(files.map((file) => ({ relPath: file.webkitRelativePath || file.name, file })));
});
document.getElementById('localInstallByPathBtn')?.addEventListener?.('click', () => {
  const localPath = document.getElementById('localInstallPathInput')?.value?.trim() || '';
  if (!localPath) {
    setLocalInstallStatus('请先输入本机插件文件夹、.zip 或 .mjs 的完整路径', true);
    return;
  }
  const overrides = collectLocalInstallModalOverrides();
  void installLocalExtension({ localPath, ...overrides });
});

const __localDropZone = document.getElementById('localInstallDropZone');
if (__localDropZone) {
  __localDropZone.addEventListener?.('click', (ev) => {
    if (ev.target?.closest?.('button')) return;
    const inp = document.getElementById('localInstallFileInput');
    if (inp) { inp.value = ''; inp.click(); }
  });
  __localDropZone.addEventListener?.('dragover', (ev) => {
    ev.preventDefault?.();
    __localDropZone.classList?.add('is-dragover');
  });
  __localDropZone.addEventListener?.('dragleave', () => {
    __localDropZone.classList?.remove('is-dragover');
  });
  __localDropZone.addEventListener?.('drop', async (ev) => {
    ev.preventDefault?.();
    __localDropZone.classList?.remove('is-dragover');
    try {
      const records = await extractDroppedFileRecords(ev.dataTransfer);
      if (records.length) {
        await handleBrowserFileInstall(records);
      }
    } catch (err) {
      setLocalInstallStatus(err?.message || String(err), true);
    }
  });
}

// GitHub MOD 发布台弹窗事件绑定
document.getElementById('modPubCloseTopBtn')?.addEventListener?.('click', closeModPublishModal);
document.getElementById('modPubCancelBtn')?.addEventListener?.('click', closeModPublishModal);
document.getElementById('modPublishModalOverlay')?.addEventListener?.('click', (ev) => {
  if (ev.target?.id === 'modPublishModalOverlay') closeModPublishModal();
});
document.getElementById('modPubPluginSelect')?.addEventListener?.('change', (ev) => {
  const nextId = ev.target?.value || '';
  if (nextId) void inspectModForPublish(nextId, { autoFix: false, persistChanges: false, useFormPatch: false });
});
document.getElementById('modPubReinspectBtn')?.addEventListener?.('click', () => {
  const curId = document.getElementById('modPubPluginSelect')?.value || modPublishState?.currentId || '';
  if (curId) void inspectModForPublish(curId, { autoFix: false, persistChanges: false, useFormPatch: true });
});
document.getElementById('modPubAutoFixBtn')?.addEventListener?.('click', async () => {
  const curId = document.getElementById('modPubPluginSelect')?.value || modPublishState?.currentId || '';
  if (!curId) return;
  const r = await inspectModForPublish(curId, { autoFix: true, persistChanges: true, useFormPatch: true });
  if (r?.ok) {
    showConsoleToast(`已为 ${curId} 自动补齐标准目录清单与权限声明`);
  }
});
document.getElementById('modPubRepo')?.addEventListener?.('input', (ev) => {
  if (ev.target?.dataset) ev.target.dataset.userEdited = '1';
});
document.getElementById('modPubMode')?.addEventListener?.('change', (ev) => {
  if (ev.target?.dataset) ev.target.dataset.userEdited = '1';
});
document.getElementById('modPubVerifyBtn')?.addEventListener?.('click', () => {
  void verifyModGithubAuth();
});
document.getElementById('modPubClearTokenBtn')?.addEventListener?.('click', async () => {
  const r = await api('/api/extensions/market/publish-config', 'POST', { clearToken: true });
  if (r?.ok) {
    updateModPublishAuthUi(r);
    showConsoleToast('已清除本机保存的 GitHub Token');
  }
});
document.getElementById('modPubExportZipBtn')?.addEventListener?.('click', () => {
  void exportModZipPackage({ openIssuePage: false });
});
document.getElementById('modPubWebIssueBtn')?.addEventListener?.('click', () => {
  void exportModZipPackage({ openIssuePage: true });
});
document.getElementById('modPubSubmitBtn')?.addEventListener?.('click', () => {
  void submitModToGithub({ allowVersionBumpPrompt: true });
});

const __marketSourcePill = document.getElementById('marketSourcePill');
if (__marketSourcePill) {
  if (__marketSourcePill.style) __marketSourcePill.style.cursor = 'pointer';
  __marketSourcePill.addEventListener?.('click', () => {
    void refreshExtensionMarket({ force: true });
  });
}
document.getElementById('marketUpdateAllBtn')?.addEventListener?.('click', updateAllMarketExtensions);
document.getElementById('marketMainTabs')?.addEventListener?.('click', (ev) => {
  const track = document.getElementById('marketMainTabs');
  const btn = ev.target?.closest?.('.v2-main-tab')
    || getMarketTabButtons(track).find((b) => b === ev.target || b.contains?.(ev.target));
  const tabKey = btn?.dataset?.marketTab || btn?.getAttribute?.('data-market-tab');
  if (!tabKey) return;
  setMarketTab(tabKey, { animate: true });
});

// 控制台就绪后轻量同步一次商店角标与已安装插件胶囊，不阻塞首屏渲染
setTimeout(() => {
  if (typeof refreshExtensionsPanel === 'function') {
    void refreshExtensionsPanel().then(() => {
      let rawHash = typeof location === 'object' && location.hash ? location.hash.slice(1).trim() : '';
      if (rawHash) {
        try { rawHash = decodeURIComponent(rawHash).trim(); } catch {}
      }
      if (!rawHash || typeof setConsolePage !== 'function') return;
      const isExtHash = rawHash.startsWith('ext:') || (window.__extCapsuleAliases && Object.hasOwn(window.__extCapsuleAliases, rawHash));
      if (isExtHash && (!currentConsolePage || currentConsolePage === 'overview')) {
        setConsolePage(rawHash, { updateHash: false });
      }
    });
  }
  void refreshExtensionMarket({ force: false });
}, 500);
