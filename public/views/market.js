// ── 独立一级「插件商店」页面与动态插件胶囊页控制器 (public/views/market.js) ─────
let marketState = null;
let marketTab = 'browse';
let marketFilterMod = '';
let marketQuery = '';
let marketBusy = false;
let marketPollTimer = null;
let marketHighlightPluginId = '';

const HIDDEN_PLUGINS_STORAGE_KEY = 'agy-hakimipara-hidden-plugins';
const extGuideCache = new Map();
let __lastExtensionsPayload = null;
window.__installedExtensionsMap = window.__installedExtensionsMap instanceof Map ? window.__installedExtensionsMap : new Map();
window.__extCapsuleAliases = window.__extCapsuleAliases && typeof window.__extCapsuleAliases === 'object' ? window.__extCapsuleAliases : Object.create(null);

const MARKET_FALLBACK_MODULES = [
  { id: 'daily', label: '日常工作台', description: '运行总览、实时围观、猫猫形象、长期记忆及日常效率类插件胶囊' },
  { id: 'behavior', label: '聊天行为', description: '发言模式、黑话词库、接梗互动与聊天节奏类插件胶囊' },
  { id: 'channels', label: '接入与频道', description: '机器人接入、群聊白名单、多平台频道与外部订阅桥接类插件胶囊' },
  { id: 'ops', label: '管理与运维', description: '令牌与花费、访问与安全、巡检备份、诊断工具及未归类插件胶囊' },
];

const MKT_ICO = Object.freeze({
  download: '<svg class="lg-sf-ico" viewBox="0 0 24 24" aria-hidden="true" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="m7 11 5 5 5-5"/><path d="M5 20h14"/></svg>',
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

window.setPluginCapsuleHidden = function setPluginCapsuleHidden(extId, hidden) {
  const clean = String(extId || '').trim();
  if (!clean) return false;
  const set = readHiddenPluginIds();
  if (hidden) set.add(clean);
  else set.delete(clean);
  writeHiddenPluginIds(set);
  if (__lastExtensionsPayload && typeof renderExtensionsTable === 'function') {
    renderExtensionsTable(__lastExtensionsPayload);
  } else {
    window.syncInstalledExtensionsData?.(__lastExtensionsPayload || { extensions: [...window.__installedExtensionsMap.values()] });
  }
  if (typeof currentConsolePage === 'string' && currentConsolePage === `ext:${clean}`) {
    window.renderExtensionCapsulePage?.(clean);
  }
  if (typeof showConsoleToast === 'function') {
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
  const secretMap = ext.secretConfigured && typeof ext.secretConfigured === 'object' ? ext.secretConfigured : {};

  if (settings.length > 0) {
    const fieldsHtml = settings.map((s) => {
      const k = esc(s.key);
      const val = cfg[s.key];
      const fieldId = `${idPrefix}${id}_${k}`;
      const descHtml = s.description ? `<div class="meta u-mt-4">${esc(s.description)}</div>` : '';
      if (s.type === 'boolean') {
        return `<div class="ext-field-box is-bool">
          <div><label for="${fieldId}" class="ext-field-label">${esc(s.label)}</label>${descHtml}</div>
          <label class="v2-switch"><input type="checkbox" id="${fieldId}" data-ext-field="${k}" data-ext-type="boolean"${val === true ? ' checked' : ''}><span class="v2-switch-slider"></span></label>
        </div>`;
      }
      if (s.type === 'select') {
        const optsHtml = (Array.isArray(s.options) ? s.options : []).map((o) => {
          const ov = String(o.value ?? '');
          return `<option value="${esc(ov)}"${String(val ?? '') === ov ? ' selected' : ''}>${esc(o.label ?? ov)}</option>`;
        }).join('');
        return `<div class="ext-field-box">
          <label for="${fieldId}" class="ext-field-label">${esc(s.label)}</label>
          <select id="${fieldId}" data-ext-field="${k}" data-ext-type="select" class="ext-field-input">${optsHtml}</select>
          ${descHtml}
        </div>`;
      }
      if (s.type === 'textarea') {
        return `<div class="ext-field-box is-full">
          <label for="${fieldId}" class="ext-field-label">${esc(s.label)}</label>
          <textarea id="${fieldId}" data-ext-field="${k}" data-ext-type="textarea" rows="3" placeholder="${esc(s.placeholder || '')}" class="ext-field-input">${esc(val ?? '')}</textarea>
          ${descHtml}
        </div>`;
      }
      if (s.type === 'number') {
        const minAttr = s.min !== undefined ? ` min="${esc(s.min)}"` : '';
        const maxAttr = s.max !== undefined ? ` max="${esc(s.max)}"` : '';
        const stepAttr = s.step !== undefined ? ` step="${esc(s.step)}"` : '';
        return `<div class="ext-field-box">
          <label for="${fieldId}" class="ext-field-label">${esc(s.label)}</label>
          <input type="number" id="${fieldId}" data-ext-field="${k}" data-ext-type="number" value="${esc(val ?? 0)}"${minAttr}${maxAttr}${stepAttr} class="ext-field-input">
          ${descHtml}
        </div>`;
      }
      const isSecret = s.type === 'password' || s.secret === true;
      const ph = isSecret && secretMap[s.key]
        ? '已配置密钥（留空则保持不变）'
        : (s.placeholder || (isSecret ? '输入密钥/Token…' : ''));
      return `<div class="ext-field-box">
        <label for="${fieldId}" class="ext-field-label">${esc(s.label)}${isSecret && secretMap[s.key] ? ' <span class="pill g">已配</span>' : ''}</label>
        <input type="${isSecret ? 'password' : 'text'}" id="${fieldId}" data-ext-field="${k}" data-ext-type="${isSecret ? 'password' : 'text'}" value="${isSecret ? '' : esc(val ?? '')}" placeholder="${esc(ph)}" autocomplete="off" class="ext-field-input">
        ${descHtml}
      </div>`;
    }).join('');
    return `<div class="ext-subpanel">
      <div class="ext-subpanel-head">
        <strong>${MKT_ICO.sliders}插件设置（实时生效）</strong>
        <button type="button" class="small primary" data-ext-save-cfg="${id}">保存设置</button>
      </div>
      <div class="ext-field-grid" data-ext-form="${id}">${fieldsHtml}</div>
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
  const actions = Array.isArray(ext.actions) ? ext.actions : [];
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

  containerEl.querySelectorAll('[data-ext-save-cfg]').forEach((btn) => btn.addEventListener('click', async () => {
    const id = btn.dataset.extSaveCfg;
    const form = containerEl.querySelector(`[data-ext-form="${CSS.escape(id)}"]`);
    const outEl = containerEl.querySelector(`[data-ext-debug-out="${CSS.escape(id)}"]`);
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
    const ta = containerEl.querySelector(`[data-ext-json-input="${CSS.escape(id)}"]`);
    const outEl = containerEl.querySelector(`[data-ext-debug-out="${CSS.escape(id)}"]`);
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
    const outEl = containerEl.querySelector(`[data-ext-debug-out="${CSS.escape(id)}"]`);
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
    const inp = containerEl.querySelector(`[data-ext-test-input="${CSS.escape(id)}"]`);
    const outEl = containerEl.querySelector(`[data-ext-debug-out="${CSS.escape(id)}"]`);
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
      <div class="meta">请先启用扩展并确保加载正常后，再使用交互式环境引导。</div>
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
  extGuideCache.set(clean, { loading: true, guide: null, error: '' });
  try {
    const r = await api(`/api/extensions/setup-guide?id=${encodeURIComponent(clean)}`);
    if (r?.ok) {
      extGuideCache.set(clean, { loading: false, guide: r.guide || null, error: '' });
    } else {
      extGuideCache.set(clean, { loading: false, guide: null, error: r?.error || '读取初始化引导失败' });
    }
  } catch (err) {
    extGuideCache.set(clean, { loading: false, guide: null, error: err?.message ?? String(err) });
  }
  const slot = document.querySelector(`#extCapsulePage [data-ext-guide-slot="${CSS.escape(clean)}"]`);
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
    const outEl = rootEl.querySelector(`[data-ext-guide-out="${CSS.escape(id)}"]`);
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
    pageEl.innerHTML = `<div class="meta">未找到插件「${esc(clean)}」，可能已被卸载或移除。</div>
      <div class="row u-mt-10"><button type="button" class="small" data-ext-cap-home="1">返回插件商店</button></div>`;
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
  const uninstallBtn = ext.source === 'market'
    ? `<button type="button" class="small is-subtle-danger" data-ext-cap-remove="${id}">卸载</button>`
    : '';

  const guideState = ext.hasSetupGuide ? extGuideCache.get(ext.id) : null;
  const guideHtml = ext.hasSetupGuide
    ? `<div data-ext-guide-slot="${id}">${renderSetupGuideHtml(ext, guideState || { loading: ext.enabled && !ext.loadFailed })}</div>`
    : '';

  const bodyControls = ext.loadFailed
    ? `<div class="meta err u-mt-8">加载错误：${esc(ext.lastError || '未知错误')}</div>`
    : (ext.enabled
        ? `<div class="ext-capsule-sections">
            ${guideHtml}
            ${buildExtensionSettingsHtml(ext, { idPrefix: 'ext_cap_cfg_' })}
            ${buildExtensionActionsHtml(ext)}
            ${buildExtensionCommandHtml(ext)}
            <div class="meta" data-ext-debug-out="${id}" style="white-space:pre-wrap;word-break:break-word"></div>
          </div>`
        : '<div class="meta u-mt-10">当前扩展处于停用状态，点击上方「启用」按钮即可热加载并恢复功能。</div>');

  pageEl.innerHTML = `
    <div class="ext-capsule-head">
      <div style="min-width:0;flex:1">
        <div class="row" style="gap:6px;align-items:center;flex-wrap:wrap">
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
        <button type="button" class="small" data-ext-cap-hide="${id}" data-next-hidden="${hiddenNow ? '0' : '1'}">${hiddenNow ? '恢复胶囊' : '隐藏胶囊'}</button>
        <button type="button" class="small primary" data-ext-cap-toggle="${id}" data-ext-next="${ext.enabled ? '0' : '1'}" ${ext.loadFailed ? 'disabled' : ''}>${ext.enabled ? '停用' : '启用'}</button>
        ${uninstallBtn}
        <button type="button" class="small" data-ext-cap-market="1">返回插件商店</button>
      </div>
    </div>
    ${bodyControls}`;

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
        extGuideCache.delete(clean);
        if (typeof renderExtensionsTable === 'function') renderExtensionsTable(r);
        void refreshExtensionMarket({ force: false });
        showConsoleToast(`扩展 ${clean} 已${enabled ? '启用' : '停用'}`);
      } else {
        await uiAlert(r?.error || '操作失败');
      }
    } finally {
      btn.disabled = false;
    }
  });
  pageEl.querySelector('[data-ext-cap-remove]')?.addEventListener('click', async (ev) => {
    await uninstallMarketExtension(ev.currentTarget.dataset.extCapRemove);
  });
  pageEl.querySelector('[data-ext-cap-market]')?.addEventListener('click', () => {
    setConsolePage?.('market', { focus: true });
  });

  bindExtensionDetailControls(pageEl, {
    onAfterAction: async () => {
      if (ext.hasSetupGuide) await fetchExtensionSetupGuide(ext.id, { force: true });
    },
  });
  const guideSlot = pageEl.querySelector(`[data-ext-guide-slot="${CSS.escape(ext.id)}"]`);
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

function renderMarketCard(item) {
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

  const actions = [];
  if (item.foreign) {
    actions.push('<span class="meta">存在本地手写扩展，不可覆盖</span>');
  } else if (item.blocked) {
    actions.push(`<span class="meta err">${esc(item.blocked)}</span>`);
  } else if (!item.installed) {
    actions.push(`<button type="button" class="small primary" data-mkt-install="${id}"${marketBusy ? ' disabled' : ''}>${MKT_ICO.download}获取</button>`);
  } else {
    if (item.update) {
      actions.push(`<button type="button" class="small primary" data-mkt-install="${id}"${marketBusy ? ' disabled' : ''}>${MKT_ICO.upgrade}升级 v${esc(item.version)}</button>`);
    }
    actions.push(`<button type="button" class="small primary" data-mkt-open-capsule="ext:${id}">打开</button>`);
    actions.push(`<button type="button" class="small" data-mkt-toggle="${id}" data-next="${item.installedEnabled ? '0' : '1'}"${marketBusy ? ' disabled' : ''}>${item.installedEnabled ? '停用' : '启用'}</button>`);
    actions.push(`<button type="button" class="small is-subtle-danger" data-mkt-remove="${id}"${marketBusy ? ' disabled' : ''}>卸载</button>`);
  }

  const isHighlighted = Boolean(marketHighlightPluginId && marketHighlightPluginId === item.id);
  return `<article class="market-card${item.installed ? ' is-installed' : ''}${isHighlighted ? ' is-highlighted' : ''}" data-mkt-card-id="${id}">
    <div class="market-card-head">
      <div class="market-card-icon" aria-hidden="true">${MKT_ICO.puzzle}</div>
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
  const stateBadge = ext.loadFailed
    ? '<span class="pill r">加载失败</span>'
    : (ext.enabled ? '<span class="pill g">已启用</span>' : '<span class="pill y">已停用</span>');
  return `<article class="market-card is-installed">
    <div class="market-card-head">
      <div class="market-card-icon" aria-hidden="true">${MKT_ICO.terminal}</div>
      <div class="market-card-info">
        <div class="market-card-title-row">
          <strong class="market-card-title">${esc(ext.name)}</strong>
          <span class="pill">本地手写</span>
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
      <button type="button" class="small primary" data-mkt-open-capsule="ext:${id}">打开</button>
      <button type="button" class="small" data-mkt-cfg="${id}">运维表配置</button>
      <button type="button" class="small" data-mkt-toggle="${id}" data-next="${ext.enabled ? '0' : '1'}"${marketBusy ? ' disabled' : ''}>${ext.enabled ? '停用' : '启用'}</button>
    </div>
  </article>`;
}

function renderMarketPage() {
  const body = document.getElementById('marketBody');
  const pill = document.getElementById('marketSourcePill');
  const revokedEl = document.getElementById('marketRevokedBanner');
  if (!body) return;

  if (pill && marketState?.sourceInfo) {
    pill.textContent = marketSourceText(marketState.sourceInfo);
  }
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

  document.querySelectorAll('#marketMainTabs [data-market-tab]').forEach((btn) => {
    const active = btn.dataset.marketTab === marketTab;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  document.getElementById('marketMainTabs')?.__lgSeg?.sync?.({ immediate: true });

  if (!marketState) {
    body.innerHTML = '<div class="meta">正在同步插件商店索引…</div>';
    return;
  }

  const allItems = Array.isArray(marketState.list) ? marketState.list : [];
  const mods = Array.isArray(marketState.modulesMeta) && marketState.modulesMeta.length
    ? marketState.modulesMeta
    : MARKET_FALLBACK_MODULES;

  if (marketTab === 'browse') {
    const q = marketQuery.trim().toLowerCase();
    const filtered = allItems.filter((it) => {
      if (marketFilterMod && it.module !== marketFilterMod) return false;
      if (!q) return true;
      const hay = `${it.id} ${it.name} ${it.description} ${(it.tags || []).join(' ')} ${it.moduleLabel} ${it.capsuleLabel || ''}`.toLowerCase();
      return hay.includes(q);
    });
    const chips = [
      `<button type="button" class="tag${!marketFilterMod ? ' active' : ''}" data-mkt-mod="">全部 (${allItems.length})</button>`,
      ...mods.map((m) => {
        const cnt = marketState.byModuleCounts?.[m.id]?.total || 0;
        return `<button type="button" class="tag${marketFilterMod === m.id ? ' active' : ''}" data-mkt-mod="${esc(m.id)}">${esc(m.label)} (${cnt})</button>`;
      }),
    ].join('');

    body.innerHTML = `<div class="market-toolbar">
        <div class="market-module-chips">${chips}</div>
        <input type="search" id="mktSearchInput" class="market-search-input" value="${esc(marketQuery)}" placeholder="搜索插件名称、胶囊名、ID 或标签…">
      </div>
      <div class="market-grid">
        ${filtered.length ? filtered.map((it) => renderMarketCard(it)).join('') : '<div class="meta" style="grid-column:1/-1;padding:18px 0">没有匹配的插件。</div>'}
      </div>`;
  } else if (marketTab === 'installed') {
    const mktInstalled = allItems.filter((it) => Boolean(it.installed));
    const localExts = Array.isArray(marketState.localExtensions) ? marketState.localExtensions : [];
    const htmlParts = [];
    htmlParts.push(`<div class="meta u-mb-8">商店已装：<b>${mktInstalled.length}</b> 个 · 本地自写扩展：<b>${localExts.length}</b> 个</div>`);
    if (mktInstalled.length || localExts.length) {
      htmlParts.push(`<div class="market-grid">
        ${mktInstalled.map((it) => renderMarketCard(it)).join('')}
        ${localExts.map((ext) => renderLocalExtCard(ext)).join('')}
      </div>`);
    } else {
      htmlParts.push('<div class="lg-inset-box" style="padding:16px"><div class="meta">尚未安装任何扩展插件，前往「精选插件」即可一键获取并自动挂载到侧边栏。</div></div>');
    }
    body.innerHTML = htmlParts.join('');
  } else {
    const cfg = marketState.sourceInfo || {};
    const modOpts = mods.map((m) => `<option value="${esc(m.id)}">${esc(m.label)} (${esc(m.id)})</option>`).join('');
    body.innerHTML = `<div class="market-dev-grid">
      <div class="lg-inset-box market-dev-card">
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
        <input type="url" id="mktRegistryUrl" value="${esc(cfg.registryUrl || '')}" placeholder="https://raw.githubusercontent.com/.../index.json">
        ${cfg.fallbackUsed ? `<div class="meta">当前已自动回退至本地内置源（${esc(cfg.fallbackReason || '远端暂不可达')}）</div>` : ''}
        <div class="row u-mt-8" style="gap:8px">
          <button type="button" class="small primary" id="mktSaveSourceBtn">保存并刷新索引</button>
        </div>
      </div>

      <div class="lg-inset-box market-dev-card">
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
  }

  bindMarketBodyEvents();

  if (marketHighlightPluginId) {
    const targetCard = body.querySelector(`[data-mkt-card-id="${CSS.escape(marketHighlightPluginId)}"]`);
    if (targetCard && targetCard.scrollIntoView) {
      targetCard.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }
}

function bindMarketBodyEvents() {
  const body = document.getElementById('marketBody');
  if (!body) return;

  document.getElementById('mktSearchInput')?.addEventListener('input', (ev) => {
    marketQuery = ev.target.value || '';
    const pos = ev.target.selectionStart;
    renderMarketPage();
    const nextInp = document.getElementById('mktSearchInput');
    if (nextInp) {
      nextInp.focus();
      if (typeof pos === 'number') nextInp.setSelectionRange(pos, pos);
    }
  });
  body.querySelectorAll('[data-mkt-mod]').forEach((btn) => btn.addEventListener('click', () => {
    marketFilterMod = btn.dataset.mktMod || '';
    renderMarketPage();
  }));
  body.querySelectorAll('[data-mkt-open-capsule]').forEach((btn) => btn.addEventListener('click', () => {
    const cid = btn.dataset.mktOpenCapsule;
    if (cid && typeof setConsolePage === 'function') {
      setConsolePage(cid, { focus: true });
    }
  }));
  body.querySelectorAll('[data-mkt-install]').forEach((btn) => btn.addEventListener('click', () => {
    void installMarketExtension(btn.dataset.mktInstall);
  }));
  body.querySelectorAll('[data-mkt-remove]').forEach((btn) => btn.addEventListener('click', () => {
    void uninstallMarketExtension(btn.dataset.mktRemove);
  }));
  body.querySelectorAll('[data-mkt-cfg]').forEach((btn) => btn.addEventListener('click', () => {
    const id = btn.dataset.mktCfg;
    if (typeof window.openExtensionSettingsInOps === 'function') {
      window.openExtensionSettingsInOps(id);
    }
  }));
  body.querySelectorAll('[data-mkt-toggle]').forEach((btn) => btn.addEventListener('click', async () => {
    const id = btn.dataset.mktToggle;
    const enabled = btn.dataset.next === '1';
    btn.disabled = true;
    try {
      const r = await api('/api/extensions/toggle', 'POST', { id, enabled });
      if (r?.ok) {
        extGuideCache.delete(id);
        if (typeof renderExtensionsTable === 'function') renderExtensionsTable(r);
        await refreshExtensionMarket({ force: false });
        showConsoleToast(`扩展 ${id} 已${enabled ? '启用' : '停用'}`);
      } else {
        await uiAlert(r?.error || '操作失败');
      }
    } finally {
      btn.disabled = false;
    }
  }));

  document.getElementById('mktSaveSourceBtn')?.addEventListener('click', async () => {
    const sourceMode = document.getElementById('mktSourceMode')?.value || 'auto';
    const registryUrl = document.getElementById('mktRegistryUrl')?.value || '';
    const r = await api('/api/extensions/market/config', 'POST', { sourceMode, registryUrl });
    if (!r?.ok) {
      await uiAlert(r?.error || '保存失败');
      return;
    }
    await refreshExtensionMarket({ force: true });
    showConsoleToast('已切换插件市场索引源');
  });

  document.getElementById('mktCreateScaffoldBtn')?.addEventListener('click', async () => {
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
    if (typeof renderExtensionsTable === 'function') renderExtensionsTable(r);
    await refreshExtensionMarket({ force: false });
    showConsoleToast(`已创建并加载扩展 ${r.id}`);
    marketTab = 'installed';
    renderMarketPage();
  });
}

function startMarketProgressPoll() {
  stopMarketProgressPoll();
  const wrap = document.getElementById('marketProgressWrap');
  const textEl = document.getElementById('marketProgressText');
  const pctEl = document.getElementById('marketProgressPct');
  const fillEl = document.getElementById('marketProgressFill');
  if (wrap) wrap.hidden = false;

  const tick = async () => {
    try {
      const r = await api('/api/extensions/market/progress');
      const p = r?.progress;
      if (!p) return;
      const stageMap = { index: '校验索引', download: '下载安装包', install: '校验并解压', start: '热加载插件' };
      const batchTxt = p.batch ? `(${p.batch.index}/${p.batch.total}) ` : '';
      let pct = p.stage === 'index' ? 15 : (p.stage === 'install' ? 75 : (p.stage === 'start' ? 92 : 40));
      if (p.stage === 'download' && p.total > 0) {
        pct = Math.max(20, Math.min(70, Math.round((p.received / p.total) * 50) + 20));
      }
      if (textEl) textEl.textContent = `${batchTxt}${p.name || p.id} · ${stageMap[p.stage] || '处理中'}…`;
      if (pctEl) pctEl.textContent = `${pct}%`;
      if (fillEl) fillEl.style.width = `${pct}%`;
    } catch {}
  };
  void tick();
  marketPollTimer = setInterval(tick, 350);
}

function stopMarketProgressPoll() {
  if (marketPollTimer) {
    clearInterval(marketPollTimer);
    marketPollTimer = null;
  }
  const wrap = document.getElementById('marketProgressWrap');
  if (wrap) wrap.hidden = true;
}

async function installMarketExtension(id, confirmCapabilities = false) {
  if (!id || marketBusy) return;
  marketBusy = true;
  renderMarketPage();
  startMarketProgressPoll();
  try {
    const r = await api('/api/extensions/market/install', 'POST', { id, confirmCapabilities });
    if (r?.needConfirm) {
      stopMarketProgressPoll();
      const caps = (r.capabilityDetails || []).map((c) => `• ${c.label}：${c.description}`).join('\n');
      const ok = await uiConfirm(`插件「${r.name || id}」v${r.version} 声明了以下运行权限：\n\n${caps}\n\n确认信任并安装该插件吗？`);
      if (ok) {
        marketBusy = false;
        await installMarketExtension(id, true);
        return;
      }
      return;
    }
    if (!r?.ok) {
      await uiAlert(r?.error || r?.message || '安装失败');
      return;
    }
    extGuideCache.delete(id);
    if (typeof renderExtensionsTable === 'function') renderExtensionsTable(r);
    await refreshExtensionMarket({ force: false });
    showConsoleToast(r.message || `已安装 ${id}`);
  } finally {
    stopMarketProgressPoll();
    marketBusy = false;
    renderMarketPage();
  }
}

async function uninstallMarketExtension(id) {
  if (!id || marketBusy) return;
  const ok = await uiConfirm(`确认卸载商店插件「${id}」？\n\n插件源码将安全归档到 extensions/.trash/，需要时可找回。`);
  if (!ok) return;
  const purge = await uiConfirm('是否同时清除该插件保存的配置与启停记录？\n\n点「确定」彻底清除配置；点「取消」仅卸载源码并保留设置。');
  marketBusy = true;
  renderMarketPage();
  try {
    const r = await api('/api/extensions/market/remove', 'POST', { id, purge });
    if (!r?.ok) {
      await uiAlert(r?.error || r?.message || '卸载失败');
      return;
    }
    extGuideCache.delete(id);
    if (typeof renderExtensionsTable === 'function') renderExtensionsTable(r);
    await refreshExtensionMarket({ force: false });
    showConsoleToast(r.message || `已卸载 ${id}`);
  } finally {
    marketBusy = false;
    renderMarketPage();
  }
}

async function refreshExtensionMarket({ force = false } = {}) {
  try {
    const url = force ? '/api/extensions/market/list?force=1' : '/api/extensions/market/list';
    const r = await api(url);
    if (r?.ok) {
      marketState = r;
      if (Array.isArray(r.extensions) && typeof window.syncInstalledExtensionsData === 'function') {
        window.syncInstalledExtensionsData(r);
      }
      updateSidebarMarketBadge();
      if (typeof currentConsolePage === 'string' && currentConsolePage === 'market') {
        renderMarketPage();
      }
    } else if (typeof currentConsolePage === 'string' && currentConsolePage === 'market') {
      const body = document.getElementById('marketBody');
      if (body) body.innerHTML = `<div class="meta err">${esc(r?.error || '读取插件商店失败')}</div>`;
    }
  } catch (err) {
    if (typeof currentConsolePage === 'string' && currentConsolePage === 'market') {
      const body = document.getElementById('marketBody');
      if (body) body.innerHTML = `<div class="meta err">${esc(err?.message || String(err))}</div>`;
    }
  }
}

async function openExtensionMarket({ tab = 'browse', module = '', highlightId = '' } = {}) {
  if (tab === 'all' || tab === 'current') tab = 'browse';
  if (tab) marketTab = tab;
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
window.renderMarketPage = renderMarketPage;

document.getElementById('extOpenMarketBtn')?.addEventListener('click', () => {
  void openExtensionMarket({ tab: 'browse' });
});
document.getElementById('marketRefreshBtn')?.addEventListener('click', () => {
  void refreshExtensionMarket({ force: true });
});
document.getElementById('marketUpdateAllBtn')?.addEventListener('click', async () => {
  if (marketBusy) return;
  marketBusy = true;
  renderMarketPage();
  startMarketProgressPoll();
  try {
    const r = await api('/api/extensions/market/update-all', 'POST', {});
    if (typeof renderExtensionsTable === 'function') renderExtensionsTable(r);
    await refreshExtensionMarket({ force: false });
    showConsoleToast(r?.message || (r?.ok ? '已完成一键更新' : '部分插件更新失败'));
  } finally {
    stopMarketProgressPoll();
    marketBusy = false;
    renderMarketPage();
  }
});
document.getElementById('marketMainTabs')?.addEventListener('click', (ev) => {
  const btn = ev.target?.closest?.('[data-market-tab]');
  if (!btn) return;
  marketHighlightPluginId = '';
  marketTab = btn.dataset.marketTab || 'browse';
  renderMarketPage();
});

// 控制台就绪后轻量同步一次商店角标与已安装插件胶囊，不阻塞首屏渲染
setTimeout(() => {
  if (typeof refreshExtensionsPanel === 'function') {
    void refreshExtensionsPanel().then(() => {
      const rawHash = typeof location === 'object' && location.hash ? location.hash.slice(1).trim() : '';
      if (!rawHash || typeof setConsolePage !== 'function') return;
      const isExtHash = rawHash.startsWith('ext:') || (window.__extCapsuleAliases && Object.hasOwn(window.__extCapsuleAliases, rawHash));
      if (isExtHash && (!currentConsolePage || currentConsolePage === 'overview')) {
        setConsolePage(rawHash, { updateHash: false });
      }
    });
  }
  void refreshExtensionMarket({ force: false });
}, 500);
