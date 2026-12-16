// ── OneBot v11 可视化接入向导逻辑 ──────────────────────────────────────────
let obPresetsCache = [];
let obCurrentPresetId = 'napcat-reverse';
let obCurrentMode = 'ws-reverse';
let obBridgePort = 3120;
let obAutoRedirectDone = false;
var obEditExpanded = false;
var obLastConnected = false;
var obActiveJumpTarget = 'section-onboarding-status';
let obLauncherFormLoaded = false;
let wxDualFormLoaded = false;
let wxWhaleFormLoaded = false;
let wxWhalePlainTokenCache = '';

function syncOnboardingSectionVisibility() {
  const onPage = typeof currentConsolePage === 'string' && currentConsolePage === 'onboarding';
  const statusSec = document.getElementById('section-onboarding-status');
  const connectSec = document.getElementById('section-onboarding-step2');
  const launcherSec = document.getElementById('section-onboarding-launcher');
  const wechatSec = document.getElementById('section-onboarding-wechat-dual');
  const checkSec = document.getElementById('section-onboarding-checklist');
  const jumpNav = document.getElementById('obJumpNav');
  const editBtn = document.getElementById('obStatusEditBtn');

  // 严禁跨页泄漏：非 onboarding 页时强制保持全部 onboarding 卡片隐藏！
  if (!onPage) {
    for (const el of [jumpNav, statusSec, connectSec, launcherSec, wechatSec, checkSec]) {
      if (el) el.hidden = true;
    }
    return;
  }

  const liveConnected = Boolean(obLastConnected || (typeof lastKnownStatus !== 'undefined' && lastKnownStatus?.onebot?.connected));
  const tab = obActiveJumpTarget || 'section-onboarding-status';
  if (jumpNav) {
    jumpNav.hidden = false;
    jumpNav.querySelectorAll('[data-jump-target]').forEach((b) => {
      const active = b.dataset.jumpTarget === tab;
      b.classList.toggle('is-active', active);
      b.setAttribute('aria-selected', String(active));
    });
    jumpNav.__lgSeg?.sync?.();
  }
  if (statusSec) statusSec.hidden = false;

  const showConnect = tab === 'section-onboarding-step2' || (tab === 'section-onboarding-status' && (!liveConnected || obEditExpanded));
  if (connectSec) connectSec.hidden = !showConnect;
  if (launcherSec) launcherSec.hidden = tab !== 'section-onboarding-launcher';
  if (wechatSec) wechatSec.hidden = tab !== 'section-onboarding-wechat-dual';
  if (checkSec) checkSec.hidden = !(tab === 'section-onboarding-checklist' || (tab === 'section-onboarding-status' && liveConnected && !obEditExpanded));

  if (editBtn) {
    editBtn.hidden = !liveConnected;
    editBtn.textContent = showConnect ? '收起连接设置' : '修改连接';
  }
}
window.syncOnboardingSectionVisibility = syncOnboardingSectionVisibility;

window.setOnboardingSubTab = function (targetId, { animate = true } = {}) {
  const obOrder = ['section-onboarding-status', 'section-onboarding-step2', 'section-onboarding-launcher', 'section-onboarding-wechat-dual', 'section-onboarding-checklist'];
  const prevTab = obActiveJumpTarget || 'section-onboarding-status';
  const nextTab = targetId || 'section-onboarding-status';
  const onObPage = typeof currentConsolePage === 'string' && currentConsolePage === 'onboarding';
  const motion = typeof window.resolveTabDirection === 'function'
    ? window.resolveTabDirection(obOrder, prevTab, nextTab)
    : { dir: 1, span: 1, changed: prevTab !== nextTab };
  const managed = ['section-onboarding-step2', 'section-onboarding-launcher', 'section-onboarding-wechat-dual', 'section-onboarding-checklist']
    .map((id) => document.getElementById(id))
    .filter(Boolean);
  const prevVisible = managed.filter((el) => !el.hidden);
  const applyDom = () => {
    obActiveJumpTarget = nextTab;
    if (obActiveJumpTarget === 'section-onboarding-step2') {
      obEditExpanded = true;
    } else if (obActiveJumpTarget === 'section-onboarding-status' && (obLastConnected || (typeof lastKnownStatus !== 'undefined' && lastKnownStatus?.onebot?.connected))) {
      obEditExpanded = false;
    }
    syncOnboardingSectionVisibility();
  };
  if (animate && onObPage && motion.changed && typeof window.transitionSubTabPanels === 'function') {
    window.transitionSubTabPanels({
      prevEls: prevVisible,
      nextEls: () => managed.filter((el) => !el.hidden),
      dir: motion.dir,
      span: motion.span,
      animate: true,
      applyVisibility: applyDom,
    });
  } else {
    applyDom();
  }
  if (obActiveJumpTarget === 'section-onboarding-step2') {
    requestAnimationFrame(() => document.getElementById('obModeTabs')?.__lgSeg?.sync?.({ immediate: true }));
  }
};

window.notifyOnebotLiveConnected = function (isConn) {
  const nextConn = Boolean(isConn);
  const justConnected = !obLastConnected && nextConn;
  if (nextConn) obLastConnected = true;
  if (justConnected) {
    obEditExpanded = false;
    if (obActiveJumpTarget === 'section-onboarding-step2') {
      obActiveJumpTarget = 'section-onboarding-status';
    }
  }
  syncOnboardingSectionVisibility();
};

const OB_MCP_DONE_STORAGE_KEY = 'hakimi.onboarding.mcpAllowDone';

function isObMcpAllowDone() {
  try {
    return window.localStorage?.getItem(OB_MCP_DONE_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function setObMcpAllowDone(done) {
  try {
    if (done) window.localStorage?.setItem(OB_MCP_DONE_STORAGE_KEY, '1');
    else window.localStorage?.removeItem(OB_MCP_DONE_STORAGE_KEY);
  } catch {}
}

function renderObMcpChecklistItem() {
  const mcpItem = document.getElementById('obCheckMcp');
  const mcpTitle = document.getElementById('obCheckMcpTitle');
  const mcpBtn = document.getElementById('obMarkMcpDoneBtn');
  if (!mcpItem) return;
  const mcpDone = isObMcpAllowDone();
  if (mcpTitle) {
    mcpTitle.textContent = mcpDone ? '✅ MCP 权限放行规则（3 条）：已确认添加' : '⬜ MCP 权限放行规则（3 条）';
  }
  if (mcpBtn) {
    mcpBtn.textContent = mcpDone ? '↩ 标记为未完成' : '✅ 我已在客户端设置里添加';
  }
  mcpItem.classList.toggle('is-done', mcpDone);
  mcpItem.open = !mcpDone;
}

function renderObAgyChecklistItem(agyInfo) {
  const agyItem = document.getElementById('obCheckAgy');
  const agyTitle = document.getElementById('obCheckAgyTitle');
  const agyDesc = document.getElementById('obCheckAgyDesc');
  if (!agyItem) return;
  const bMode = agyInfo?.backendMode || 'auto';
  const ext = agyInfo?.externalApi || {};
  let ready = false;
  let titleTxt = '⬜ AI 引擎：尚未就绪';
  let descTxt = '未检测到运行中的反重力客户端、独立 agy CLI 或外部 API；请保持客户端开启，或前往模型与引擎设置配置。';
  if (bMode === 'openai-compat') {
    ready = Boolean(ext.openaiReady);
    titleTxt = ready ? `✅ AI 引擎：OpenAI 兼容 API 已就绪 (${ext.openaiModel || '自定义模型'})` : '⬜ AI 引擎：OpenAI 兼容 API 待填写密钥';
    descTxt = ready
      ? `直连 ${ext.openaiBaseUrl || 'OpenAI 兼容接口'}，完整保留角色卡、唤醒词与猫的记忆。`
      : '请前往「模型与思考 -> AI 推理引擎」填写 Base URL、API Key 与默认模型。';
  } else if (bMode === 'gemini-api') {
    ready = Boolean(ext.geminiReady);
    titleTxt = ready ? `✅ AI 引擎：Google Gemini API 已就绪 (${ext.geminiModel || 'gemini-2.5-flash'})` : '⬜ AI 引擎：Google Gemini API 待填写密钥';
    descTxt = ready
      ? `通过 Google Gemini 官方 API 直连（模型 ${ext.geminiModel || 'gemini-2.5-flash'}），完整支持多模态看图与猫的记忆。`
      : '请前往「模型与思考 -> AI 推理引擎」填写 Gemini API Key 与默认模型。';
  } else {
    ready = Boolean(agyInfo?.clientLsConnected || agyInfo?.binaryExists || ext.fallbackReady);
    const fbSuffix = ext.fallbackReady ? `（已开启 429 自动降级至 ${ext.effectiveFallbackProvider === 'gemini-api' ? 'Gemini API' : 'OpenAI 兼容 API'}）` : '';
    if (agyInfo?.clientLsConnected) {
      titleTxt = '✅ AI 引擎：客户端内置引擎已就绪';
      descTxt = `正在使用客户端内置引擎（${agyInfo.clientLsAddress || '本地连接'}），免装 CLI${fbSuffix}。`;
    } else if (agyInfo?.binaryExists) {
      titleTxt = '✅ AI 引擎：agy CLI 已就绪';
      descTxt = `已就绪（${agyInfo.resolvedBinaryPath || agyInfo.binaryPath || 'agy'}）${fbSuffix}。`;
    } else if (ext.fallbackReady) {
      titleTxt = '✅ AI 引擎：备用外部 API 守护已就绪';
      descTxt = `反重力未开启，但已配置 ${ext.effectiveFallbackProvider === 'gemini-api' ? 'Google Gemini API' : 'OpenAI 兼容 API'} 备用通道。`;
    }
  }
  if (agyTitle) agyTitle.textContent = titleTxt;
  if (agyDesc) agyDesc.textContent = descTxt;
  agyItem.classList.toggle('is-done', ready);
  agyItem.open = !ready;
}

function renderObChecklist(r, w) {
  renderObAgyChecklistItem(r?.agy);
  renderObMcpChecklistItem();

  const wlItem = document.getElementById('obCheckWhitelist');
  const wlTitle = document.getElementById('obCheckWhitelistTitle');
  const wlDesc = document.getElementById('obCheckWhitelistDesc');
  if (wlItem) {
    const groupsCnt = Array.isArray(w?.allow?.groups) ? w.allow.groups.length : 0;
    const privateCnt = Array.isArray(w?.allow?.private) ? w.allow.private.length : 0;
    const wlDone = groupsCnt > 0 || privateCnt > 0;
    if (wlTitle) {
      wlTitle.textContent = wlDone
        ? `✅ 白名单已配置（${groupsCnt} 个群 · ${privateCnt} 个私聊）`
        : '⬜ 白名单尚未配置（至少勾选 1 个群或好友）';
    }
    if (wlDesc) {
      wlDesc.textContent = wlDone
        ? '只有已勾选的群聊或私聊好友，猫猫才会接收和回复；可随时去白名单页增删。'
        : '默认安全白名单处于空置状态，请前往勾选允许猫猫发言的 QQ 群或好友。';
    }
    wlItem.classList.toggle('is-done', wlDone);
    wlItem.open = !wlDone;
  }
}

function buildObStatusChip(label, value, { warn = false } = {}) {
  const chip = document.createElement('span');
  chip.className = 'ob-status-chip' + (warn ? ' warn' : '');
  const lbl = document.createElement('span');
  lbl.textContent = label + ' ';
  const b = document.createElement('b');
  b.textContent = value;
  chip.append(lbl, b);
  return chip;
}

function renderObStatusCard(r, w) {
  const dotEl = document.getElementById('obStatusDot');
  const titleEl = document.getElementById('obStatusTitle');
  const subEl = document.getElementById('obStatusSub');
  const chipsEl = document.getElementById('obStatusChips');
  const editBtn = document.getElementById('obStatusEditBtn');
  const connectSec = document.getElementById('section-onboarding-step2');
  if (!dotEl || !titleEl || !subEl || !chipsEl || !connectSec) return;

  const ob = r?.onebot || {};
  const connected = Boolean(r?.health?.connected || (typeof lastKnownStatus !== 'undefined' && lastKnownStatus?.onebot?.connected));
  const isRev = ob.mode === 'ws-reverse';
  if (!obLastConnected && connected) {
    obEditExpanded = false;
    if (obActiveJumpTarget === 'section-onboarding-step2') {
      obActiveJumpTarget = 'section-onboarding-status';
    }
  }
  obLastConnected = connected;

  dotEl.className = 'ob-status-dot ' + (connected ? 'is-ok' : (isRev ? 'is-wait' : 'is-err'));
  titleEl.textContent = connected
    ? '机器人已连接'
    : (isRev ? '等待机器人反向连入' : '机器人尚未连接');

  if (r?.self?.user_id != null) {
    subEl.textContent = r.self.nickname
      ? `${r.self.nickname} (${r.self.user_id})`
      : String(r.self.user_id);
  } else {
    subEl.textContent = connected ? '账号信息读取中' : '请在下方完成连接配置';
  }
  subEl.className = 'meta';

  chipsEl.replaceChildren();
  const presetObj = obPresetsCache.find((x) => x.id === ob.preset);
  let fwText = presetObj?.title || ob.preset || '未选择';
  if (r?.implementation?.app_name) {
    const ver = r.implementation.app_version ? ` ${r.implementation.app_version}` : '';
    fwText += ` · ${r.implementation.app_name}${ver}`;
  }
  chipsEl.appendChild(buildObStatusChip('框架', fwText));

  const modeLabel = isRev ? '反向 WS' : (ob.mode === 'hybrid' ? '正向 WS + HTTP' : '正向 WS');
  let addrText = isRev ? (r?.reverseWsUrl || '') : (ob.wsUrl || '未填');
  if (ob.mode === 'hybrid' && ob.httpUrl) addrText += ` + ${ob.httpUrl}`;
  chipsEl.appendChild(buildObStatusChip('连接', `${modeLabel} ${addrText}`.trim()));

  chipsEl.appendChild(buildObStatusChip('Token', ob.hasToken ? '已设置' : '未设置', { warn: !ob.hasToken }));

  const groupsCnt = Array.isArray(w?.allow?.groups) ? w.allow.groups.length : 0;
  const privateCnt = Array.isArray(w?.allow?.private) ? w.allow.private.length : 0;
  chipsEl.appendChild(buildObStatusChip('白名单', `${groupsCnt} 个群 · ${privateCnt} 个私聊`, { warn: groupsCnt === 0 && privateCnt === 0 }));

  let agyText = '未就绪';
  let agyWarn = true;
  const agyModeNow = r?.agy?.backendMode || 'auto';
  const agyExtNow = r?.agy?.externalApi || {};
  if (agyModeNow === 'openai-compat') {
    agyText = agyExtNow.openaiReady ? `OpenAI API (${agyExtNow.openaiModel || '就绪'})` : 'OpenAI API 待配置';
    agyWarn = !agyExtNow.openaiReady;
  } else if (agyModeNow === 'gemini-api') {
    agyText = agyExtNow.geminiReady ? `Gemini API (${agyExtNow.geminiModel || '就绪'})` : 'Gemini API 待配置';
    agyWarn = !agyExtNow.geminiReady;
  } else if (r?.agy?.quotaFallbackActive) {
    agyText = `429 备用接管 (${r.agy.quotaFallbackBackend === 'gemini-api' ? 'Gemini' : 'OpenAI'})`;
    agyWarn = false;
  } else if (r?.agy?.clientLsConnected) {
    agyText = '客户端内置引擎就绪';
    agyWarn = false;
  } else if (r?.agy?.binaryExists) {
    agyText = 'agy CLI 就绪';
    agyWarn = false;
  } else if (agyExtNow.fallbackReady) {
    agyText = '备用 API 已就绪';
    agyWarn = false;
  }
  chipsEl.appendChild(buildObStatusChip('AI 引擎', agyText, { warn: agyWarn }));

  const manualDetails = document.getElementById('obManualPresetDetails');
  if (manualDetails) {
    manualDetails.open = !connected;
  }
  syncOnboardingSectionVisibility();
}

function syncObModeVisibility(mode, { animate = false } = {}) {
  const prevMode = obCurrentMode || 'ws-reverse';
  obCurrentMode = mode || 'ws-reverse';
  const motion = typeof window.resolveTabDirection === 'function'
    ? window.resolveTabDirection(['ws-reverse', 'ws-forward', 'hybrid'], prevMode, obCurrentMode)
    : { dir: 1, span: 1, changed: prevMode !== obCurrentMode };
  document.querySelectorAll('#obModeTabs [data-ob-mode]').forEach((btn) => {
    const active = btn.dataset.obMode === obCurrentMode;
    btn.classList.toggle('active', active);
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  document.getElementById('obModeTabs')?.__lgSeg?.sync();
  const revBox = document.getElementById('obReverseBox');
  const fwdBox = document.getElementById('obForwardBox');
  const httpBox = document.getElementById('obHttpBox');
  const boxes = [revBox, fwdBox, httpBox].filter(Boolean);
  const prevVisible = boxes.filter((b) => !b.hidden);
  const applyDom = () => {
    if (revBox) revBox.hidden = obCurrentMode !== 'ws-reverse';
    if (fwdBox) fwdBox.hidden = obCurrentMode === 'ws-reverse';
    if (httpBox) httpBox.hidden = obCurrentMode !== 'hybrid';
    const copyOqqBtn = document.getElementById('obCopyOpenqqJsonBtn');
    if (copyOqqBtn) copyOqqBtn.hidden = !(obCurrentMode === 'ws-reverse' && String(obCurrentPresetId).startsWith('openqq'));
    updateObReverseUrlPreview();
  };
  if (animate && motion.changed && typeof window.transitionSubTabPanels === 'function') {
    window.transitionSubTabPanels({
      prevEls: prevVisible,
      nextEls: () => boxes.filter((b) => !b.hidden),
      dir: motion.dir,
      span: motion.span,
      hostCard: document.getElementById('section-onboarding-step2'),
      animate: true,
      applyVisibility: applyDom,
    });
  } else {
    applyDom();
  }
}

function updateObReverseUrlPreview() {
  const rawPath = (document.getElementById('obReversePath').value || '/onebot/v11/ws').trim();
  const normPath = (rawPath.startsWith('/') ? rawPath : '/' + rawPath).replace(/\/+$/, '') || '/onebot/v11/ws';
  document.getElementById('obReverseUrlText').textContent = `ws://127.0.0.1:${obBridgePort}${normPath}`;
}

function renderObGuide(preset, { animate = false } = {}) {
  if (!preset) return;
  document.getElementById('obGuideTitle').textContent = `📖 ${preset.title} · 配置步骤`;
  const ol = document.getElementById('obGuideSteps');
  ol.replaceChildren();
  const revUrl = document.getElementById('obReverseUrlText').textContent;
  for (const step of (preset.steps || [])) {
    const li = document.createElement('li');
    li.textContent = String(step).replaceAll('ws://127.0.0.1:3100/onebot/v11/ws', revUrl).replaceAll('ws://127.0.0.1:3120/onebot/v11/ws', revUrl).replaceAll('Port 设为 3100', `Port 设为 ${obBridgePort}`);
    ol.appendChild(li);
  }
  if (animate && typeof window.staggerRevealCards === 'function') {
    if (typeof window.animateSubPanel === 'function') window.animateSubPanel(document.getElementById('obGuideBox'));
    window.staggerRevealCards(ol.querySelectorAll('li'), { baseDelay: 25, stepMs: 36, sortVisual: false });
  }
}

function renderObPresets() {
  const grid = document.getElementById('obPresetGrid');
  if (!grid) return;
  grid.replaceChildren();
  for (const p of obPresetsCache) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ob-preset-card' + (p.id === obCurrentPresetId ? ' active' : '');
    btn.innerHTML = `<div class="ob-preset-head"><span class="ob-preset-fw">${esc(p.title)}</span><span class="ob-preset-badge">${esc(p.badge || p.mode)}</span></div><div class="ob-preset-desc">${esc(p.summary || '')}</div>`;
    btn.addEventListener('click', () => {
      obCurrentPresetId = p.id;
      document.getElementById('obWsUrl').value = p.wsUrl || 'ws://127.0.0.1:3001';
      document.getElementById('obHttpUrl').value = p.httpUrl || '';
      document.getElementById('obReversePath').value = p.reversePath || '/onebot/v11/ws';
      syncObModeVisibility(p.mode, { animate: true });
      renderObPresets();
      renderObGuide(p, { animate: true });
    });
    grid.appendChild(btn);
  }
  const active = obPresetsCache.find((x) => x.id === obCurrentPresetId) || obPresetsCache[0];
  if (active) renderObGuide(active);
}

let obImportedHttpToken = '';

function collectObFormPayload() {
  return {
    preset: obCurrentPresetId,
    mode: obCurrentMode,
    wsUrl: document.getElementById('obWsUrl').value.trim(),
    httpUrl: document.getElementById('obHttpUrl').value.trim(),
    reversePath: document.getElementById('obReversePath').value.trim() || '/onebot/v11/ws',
    accessToken: document.getElementById('obAccessToken').value.trim(),
    httpAccessToken: obImportedHttpToken,
    clearToken: document.getElementById('obClearToken').checked,
    tokenInQuery: document.getElementById('obTokenInQuery').checked,
  };
}

async function loadOnboardingConfig() {
  try {
    const [r, w] = await Promise.all([api('/api/onebot/config'), api('/api/whitelist')]);
    if (r && r.ok) {
      obBridgePort = Number(r.consolePort) || 3120;
      obPresetsCache = Array.isArray(r.presets) ? r.presets : [];
      const ob = r.onebot || {};
      obCurrentPresetId = ob.preset || 'napcat-reverse';
      document.getElementById('obWsUrl').value = ob.wsUrl || '';
      document.getElementById('obHttpUrl').value = ob.httpUrl || '';
      document.getElementById('obReversePath').value = ob.reversePath || '/onebot/v11/ws';
      document.getElementById('obTokenInQuery').checked = Boolean(ob.tokenInQuery);
      document.getElementById('obClearToken').checked = false;
      document.getElementById('obAccessToken').value = '';
      obImportedHttpToken = '';
      const badge = document.getElementById('obTokenSavedBadge');
      badge.textContent = ob.hasToken
        ? (ob.hasHttpToken ? '🔒 当前已配置 WS + HTTP 双安全令牌（不修改请留空）' : '🔒 当前已配置安全令牌（不修改请留空）')
        : '（当前未设密码，本机直连可用）';
      badge.className = ob.hasToken ? 'meta ok' : 'meta';
      syncObModeVisibility(ob.mode || 'ws-reverse');
      const hadObPresets = Boolean(document.querySelector('#obPresetGrid .ob-preset-card'));
      renderObPresets();
      if (!hadObPresets && currentConsolePage === 'onboarding' && typeof window.staggerRevealCards === 'function') {
        window.staggerRevealCards(document.querySelectorAll('#obPresetGrid .ob-preset-card'), { baseDelay: 40, stepMs: 32, maxDelay: 380 });
      }

      if (r.agy) {
        const modeSel = document.getElementById('obAgyBackendMode');
        const bMode = r.agy.backendMode || 'auto';
        if (modeSel) modeSel.value = bMode;
        const cliRow = document.getElementById('obCliPathRow');
        if (cliRow) cliRow.hidden = bMode !== 'agy-cli';
        document.getElementById('obAgyBinInput').value = r.agy.binaryPath || '';
        renderExternalApiPanel(r.agy);
        renderBotAgyHomePanel(r.agy);
        renderAgyEngineBadge(r.agy);
      }
    }
    if (w) {
      if (typeof applySavedWhitelistSnapshot === 'function') {
        applySavedWhitelistSnapshot(w);
      } else {
        document.getElementById('obOwnerQQ').value = w.ownerQQ != null ? String(w.ownerQQ) : '';
        document.getElementById('obAllowGroups').value = (w.allow?.groups || []).join(', ');
        document.getElementById('obAllowPrivate').value = (w.allow?.private || []).join(', ');
      }
      if (typeof evaluateObQuotaRisk === 'function') evaluateObQuotaRisk();
      if (typeof syncWlSaveBar === 'function') syncWlSaveBar();
      if (typeof renderUnifiedSessionsTable === 'function') renderUnifiedSessionsTable();
    }
    if (r && r.ok) {
      renderObStatusCard(r, w);
      renderObChecklist(r, w);
    }
    if (typeof loadGenericChannelConfig === 'function') void loadGenericChannelConfig();
  } catch (err) {
    // ignore transient load failure
  }
}

async function loadGenericChannelConfig() {
  try {
    const r = await api('/api/generic/admin/config');
    if (!r || !r.ok || !r.config) return;
    const c = r.config;
    document.getElementById('gcEnabled').checked = c.enabled === true;
    document.getElementById('gcInjectPublicMem').checked = c.injectSharedMemoryPublic !== false;
    document.getElementById('gcRateLimit').value = String(c.maxRequestsPerMinute ?? 20);
    document.getElementById('gcAllowChannels').value = Array.isArray(c.allowChannels) ? c.allowChannels.join(', ') : '';
    const tokInput = document.getElementById('gcTokenInput');
    if (tokInput && !tokInput.value) {
      tokInput.placeholder = c.hasToken ? `已配置（${c.tokenPreview}），留空保持不变` : '留空开启时自动生成，或填写 16~128 位自定义令牌';
    }
    if (r.httpEndpoint) document.getElementById('gcHttpEndpoint').textContent = r.httpEndpoint;
    if (r.wsEndpoint) document.getElementById('gcWsEndpoint').textContent = r.wsEndpoint;
    const badge = document.getElementById('gcStatusBadge');
    if (badge) {
      badge.className = 'pill ' + (c.enabled ? 'g' : 'b');
      badge.textContent = `${c.enabled ? '已启用' : '未启用'} · WS 在线 ${Number(r.onlineClients) || 0}`;
    }
  } catch {}
  void loadOneBotLauncherPanel({ fillForm: !obLauncherFormLoaded });
  void loadWechatDualPanel({ fillForm: !wxDualFormLoaded });
}

function renderOneBotLauncher(data, { fillForm = false } = {}) {
  const cfg = data?.config || {};
  const st = data?.status || {};
  const logs = Array.isArray(data?.logs) ? data.logs : [];

  const badge = document.getElementById('obLauncherBadge');
  if (badge) {
    if (st.running) {
      badge.textContent = `后台运行中 (PID ${st.pid || '?'})`;
      badge.className = 'pill g';
    } else if (st.lastError) {
      badge.textContent = '启动异常';
      badge.className = 'pill y';
    } else {
      badge.textContent = '未运行';
      badge.className = 'pill';
    }
  }

  const logBox = document.getElementById('obLauncherLogs');
  if (logBox) {
    if (logs.length) {
      logBox.textContent = logs.map((l) => {
        const t = l.ts ? new Date(l.ts).toLocaleTimeString('zh-CN', { hour12: false }) : '';
        return `[${t}][${l.stream || 'out'}] ${l.text}`;
      }).join('\n');
      logBox.scrollTop = logBox.scrollHeight;
    } else {
      logBox.textContent = '暂无协议端输出日志（点击「▶ 后台无窗启动」后实时接管输出）。';
    }
  }

  if (fillForm || !obLauncherFormLoaded) {
    obLauncherFormLoaded = true;
    const setChk = (id, v) => { const el = document.getElementById(id); if (el) el.checked = Boolean(v); };
    const setVal = (id, v) => { const el = document.getElementById(id); if (el && v !== undefined) el.value = String(v); };
    setChk('obLauncherEnabled', cfg.enabled === true);
    setChk('obLauncherAutoRestart', cfg.autoRestart !== false);
    setVal('obLauncherPath', cfg.executablePath || '');
    setVal('obLauncherArgs', cfg.args || '');
    setVal('obLauncherCwd', cfg.cwd || '');
  }
}

async function loadOneBotLauncherPanel({ fillForm = false } = {}) {
  try {
    const r = await api('/api/onebot/launcher');
    if (r?.ok) renderOneBotLauncher(r, { fillForm });
  } catch {}
}

async function saveGenericChannelConfig({ regenerateToken = false } = {}) {
  const msgEl = document.getElementById('gcSaveMsg');
  msgEl.textContent = '保存中…';
  msgEl.className = 'meta';
  const allowRaw = document.getElementById('gcAllowChannels').value.trim();
  const allowChannels = allowRaw ? allowRaw.split(/[,，\n\s]+/).map((s) => s.trim()).filter(Boolean) : [];
  const payload = {
    enabled: document.getElementById('gcEnabled').checked,
    injectSharedMemoryPublic: document.getElementById('gcInjectPublicMem').checked,
    maxRequestsPerMinute: Math.max(1, Number(document.getElementById('gcRateLimit').value) || 20),
    allowChannels,
    allowAllChannels: allowChannels.length === 0,
    ...(regenerateToken ? { regenerateToken: true } : {}),
  };
  const explicitTok = document.getElementById('gcTokenInput').value.trim();
  if (!regenerateToken && explicitTok) payload.token = explicitTok;

  const r = await api('/api/generic/admin/config', 'POST', payload);
  if (r && r.ok) {
    if (r.generatedToken) {
      document.getElementById('gcTokenInput').value = r.generatedToken;
      msgEl.textContent = '✅ 已保存并生成新独立令牌（请复制上方输入框中的令牌）';
      showConsoleToast('已生成新的通用桥接 Bearer Token');
    } else {
      msgEl.textContent = '✅ 通用标准桥接接口配置已保存';
      showConsoleToast('已保存通用标准桥接接口配置');
    }
    msgEl.className = 'meta ok';
    await loadGenericChannelConfig();
  } else {
    msgEl.textContent = '❌ ' + (r?.error || '保存失败');
    msgEl.className = 'meta err';
  }
}

async function copyTextWithFallback(text) {
  const value = String(text ?? '');
  if (!value) return false;
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {}
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '0';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, value.length);
    const ok = typeof document.execCommand === 'function' && document.execCommand('copy');
    document.body.removeChild(ta);
    return Boolean(ok);
  } catch {
    return false;
  }
}

function selectElementText(el) {
  if (!el || typeof window.getSelection !== 'function') return;
  try {
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);
  } catch {}
}

document.getElementById('gcSaveBtn')?.addEventListener('click', () => void saveGenericChannelConfig({ regenerateToken: false }));
document.getElementById('gcRegenTokenBtn')?.addEventListener('click', () => void saveGenericChannelConfig({ regenerateToken: true }));
document.getElementById('gcCopyHttpBtn')?.addEventListener('click', async () => {
  const txt = document.getElementById('gcHttpEndpoint')?.textContent || '';
  if (await copyTextWithFallback(txt)) showConsoleToast('已复制 HTTP Webhook 地址');
  else showConsoleToast('请直接选中框内地址按 Ctrl+C 复制');
});
document.getElementById('gcCopyWsBtn')?.addEventListener('click', async () => {
  const txt = document.getElementById('gcWsEndpoint')?.textContent || '';
  if (await copyTextWithFallback(txt)) showConsoleToast('已复制 WebSocket 地址');
  else showConsoleToast('请直接选中框内地址按 Ctrl+C 复制');
});

document.querySelectorAll('#obModeTabs [data-ob-mode]').forEach((btn) => {
  btn.addEventListener('click', () => syncObModeVisibility(btn.dataset.obMode, { animate: true }));
});
document.getElementById('obReversePath').addEventListener('input', () => {
  updateObReverseUrlPreview();
  const active = obPresetsCache.find((x) => x.id === obCurrentPresetId);
  if (active) renderObGuide(active);
});
document.getElementById('obCopyReverseBtn').addEventListener('click', async () => {
  const urlEl = document.getElementById('obReverseUrlText');
  const urlText = urlEl?.textContent || '';
  if (await copyTextWithFallback(urlText)) {
    showConsoleToast('已复制反向 WebSocket 地址：' + urlText);
  } else {
    selectElementText(urlEl);
    showConsoleToast('已为你选中反向 WS 地址，请直接按 Ctrl+C 复制');
  }
});
document.getElementById('obCopyOpenqqJsonBtn').addEventListener('click', async () => {
  const urlText = document.getElementById('obReverseUrlText').textContent;
  const tok = document.getElementById('obAccessToken').value.trim();
  const snippet = JSON.stringify({ enabled: true, url: urlText, token: tok }, null, 2);
  if (await copyTextWithFallback(snippet)) {
    showConsoleToast('已复制 OpenQQ reverseWs 配置项 JSON，可粘贴至 openqq.json 的 reverseWs 数组中');
  } else {
    showConsoleToast('复制失败，请手动复制反向 WS 地址');
  }
});
document.getElementById('obAccessToken').addEventListener('input', () => {
  // 手动编辑输入框时重置导入缓存的独立 HTTP 令牌，保持手动输入一致
  obImportedHttpToken = '';
});
document.getElementById('obImportLocalBtn').addEventListener('click', async function () {
  this.disabled = true;
  const msgEl = document.getElementById('obImportMsg');
  const customPath = document.getElementById('obImportPathInput').value.trim();
  msgEl.textContent = '正在扫描配置文件…';
  msgEl.className = 'meta';
  try {
    const r = await api('/api/onebot/import-local', 'POST', { path: customPath, preset: obCurrentPresetId });
    if (r.ok) {
      if (r.preset) obCurrentPresetId = r.preset;
      if (r.wsUrl) document.getElementById('obWsUrl').value = r.wsUrl;
      if (r.httpUrl !== undefined) document.getElementById('obHttpUrl').value = r.httpUrl;
      if (r.reversePath) document.getElementById('obReversePath').value = r.reversePath;
      obImportedHttpToken = r.httpAccessToken || '';
      if (r.accessToken) {
        document.getElementById('obAccessToken').value = r.accessToken;
        document.getElementById('obClearToken').checked = false;
      }
      syncObModeVisibility(r.mode || obCurrentMode);
      renderObPresets();
      const dualNote = obImportedHttpToken ? '（已同时读取独立的 WS 与 HTTP 双令牌）' : '';
      msgEl.textContent = `✅ 已从 ${r.framework} (${r.fileName}) 读取端口与令牌${dualNote}！请点下方「保存并立即重连」。`;
      msgEl.className = 'meta ok';
      showConsoleToast(`✅ 已导入 ${r.framework} 配置`);
    } else {
      msgEl.textContent = '⚠️ ' + (r.error || '未找到配置文件');
      msgEl.className = 'meta err';
    }
  } catch (err) {
    msgEl.textContent = '❌ ' + (err?.message ?? err);
    msgEl.className = 'meta err';
  } finally {
    this.disabled = false;
  }
});
document.getElementById('obToggleTokenVis').addEventListener('click', function () {
  const inp = document.getElementById('obAccessToken');
  const show = inp.type === 'password';
  inp.type = show ? 'text' : 'password';
  this.textContent = show ? '隐藏' : '显示';
});
document.getElementById('obGenTokenBtn').addEventListener('click', () => {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  const tok = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  const inp = document.getElementById('obAccessToken');
  inp.type = 'text';
  document.getElementById('obToggleTokenVis').textContent = '隐藏';
  inp.value = tok;
  document.getElementById('obClearToken').checked = false;
  showConsoleToast('已生成随机 Token，请同步粘贴到机器人网络配置并点击「保存并立即重连」');
});

function showObProbeBox(ok, htmlContent) {
  const box = document.getElementById('obProbeResult');
  box.hidden = false;
  box.className = 'ob-probe-result ' + (ok ? 'ok' : 'err');
  box.innerHTML = htmlContent;
}

document.getElementById('obTestConnBtn').addEventListener('click', async function () {
  this.disabled = true;
  const msg = document.getElementById('obSaveMsg');
  msg.textContent = '正在探测 OneBot 连接…';
  msg.className = 'meta';
  try {
    const r = await api('/api/onebot/test', 'POST', collectObFormPayload());
    if (r.ok) {
      const nick = r.self?.nickname ? `${esc(r.self.nickname)} (${esc(r.self.user_id)})` : esc(r.self?.user_id || '已响应');
      const ver = r.version?.app_name ? `${esc(r.version.app_name)} ${esc(r.version.app_version || '')}` : 'OneBot v11';
      const warnHtml = r.partialWarning ? `<div class="apple-fg-amber" style="margin-top:6px">⚠️ ${esc(r.partialWarning)}</div>` : '';
      showObProbeBox(true, `<b>✅ 连接测试成功！</b> 延迟 ${Number(r.latencyMs) || 0}ms · 登录账号：<b>${nick}</b> · 协议端：<code>${ver}</code>${warnHtml}`);
      msg.textContent = '✅ 测试通过';
      msg.className = 'meta ok';
    } else {
      showObProbeBox(false, `<b>⏳ 尚未连通：</b>${esc(r.hint || r.error || '请检查机器人客户端是否已启动并开启对应网络服务')}`);
      msg.textContent = '';
    }
  } catch (err) {
    showObProbeBox(false, `<b>❌ 测试出错：</b>${esc(err?.message ?? err)}`);
    msg.textContent = '';
  } finally {
    this.disabled = false;
  }
});

document.getElementById('obSaveConnectBtn').addEventListener('click', async function () {
  this.disabled = true;
  const msg = document.getElementById('obSaveMsg');
  msg.textContent = '正在保存并热切换连接…';
  msg.className = 'meta';
  try {
    const r = await api('/api/onebot/config', 'POST', collectObFormPayload());
    if (r.ok) {
      const tr = r.transport || {};
      const isRev = (r.onebot && r.onebot.mode) === 'ws-reverse';
      if (tr.connected) {
        obEditExpanded = false;
        const nick = r.self?.nickname ? `${esc(r.self.nickname)} (${esc(r.self.user_id)})` : esc(r.self?.user_id || '在线');
        const ver = r.implementation?.app_name ? `${esc(r.implementation.app_name)} ${esc(r.implementation.app_version || '')}` : 'OneBot v11';
        const autoTip = r.autoImportedFrom ? ` · 已自动从本机 <code>${esc(r.autoImportedFrom)}</code> 同步令牌` : '';
        showObProbeBox(true, `<b>✅ 已保存并成功连上机器人！</b> 登录账号：<b>${nick}</b> · 协议端：<code>${ver}</code>${autoTip}`);
        msg.textContent = '✅ 已连接成功！现在可以往下拉取群列表了';
        msg.className = 'meta ok';
        showConsoleToast('✅ 已成功连上 OneBot 机器人');
      } else if (isRev) {
        showObProbeBox(true, `<b>📡 已保存反向 WebSocket 配置：</b>正在监听 <code>${esc(r.reverseWsUrl || '')}</code>，等待机器人主动连入…`);
        msg.textContent = '✅ 配置已保存，等待反向连入';
        msg.className = 'meta ok';
        showConsoleToast('反向 WebSocket 配置已生效');
      } else {
        const errDetail = esc(tr.lastError || '目标端口未响应或鉴权不匹配');
        showObProbeBox(false, `<b>⚠️ 配置已保存，但尚未连上机器人：</b>${errDetail}<div style="margin-top:6px">提示：请确认对应机器人已启动，或点击上方「📂 从本机配置文件导入」一键读取正确令牌后再保存。</div>`);
        msg.textContent = '⚠️ 已保存，但连接未成功（见上方原因）';
        msg.className = 'meta err';
        showConsoleToast('⚠️ 配置已保存，但连接未成功，请查看提示');
      }
      await loadOnboardingConfig();
      await refresh();
      if (!tr.connected) {
        setTimeout(() => { void loadOnboardingConfig(); void refresh(); }, 750);
      }
    } else {
      msg.textContent = '❌ ' + (r.error || '保存失败');
      msg.className = 'meta err';
    }
  } catch (err) {
    msg.textContent = '❌ ' + (err?.message ?? err);
    msg.className = 'meta err';
  } finally {
    this.disabled = false;
  }
});

document.getElementById('obResetConnBtn').addEventListener('click', async function () {
  const confirmed = await uiConfirm('确定要断开当前 OneBot 连接并清空之前保存的连接方式、端口与 Access Token 吗？\n\n（不会影响白名单、AI 引擎、角色卡与聊天记忆）');
  if (!confirmed) return;

  this.disabled = true;
  const msg = document.getElementById('obSaveMsg');
  msg.textContent = '正在清理旧连接配置并断开连接…';
  msg.className = 'meta';
  try {
    const r = await api('/api/onebot/reset', 'POST', {});
    if (r.ok) {
      obEditExpanded = true;
      obImportedHttpToken = '';
      document.getElementById('obImportPathInput').value = '';
      document.getElementById('obAccessToken').value = '';
      document.getElementById('obWsUrl').value = '';
      document.getElementById('obHttpUrl').value = '';
      document.getElementById('obClearToken').checked = false;
      document.getElementById('obTokenInQuery').checked = false;
      const importMsg = document.getElementById('obImportMsg');
      if (importMsg) {
        importMsg.textContent = '只读解析端口与 Access Token 填入下方表单，不会修改原程序任何文件。';
        importMsg.className = 'meta';
      }
      showObProbeBox(
        true,
        '<b>🧹 已清理之前的连接方式并断开旧连接。</b><div style="margin-top:4px">白名单、AI 引擎与角色记忆均已保留；现在可以重新选择框架或点击上方「📂 读取并自动填入」再保存重连。</div>',
      );
      msg.textContent = '✅ 已清理旧连接方式';
      msg.className = 'meta ok';
      showConsoleToast('🧹 已清理旧 OneBot 连接配置');
      await loadOnboardingConfig();
      await refresh();
    } else {
      msg.textContent = '❌ ' + (r.error || '清理失败');
      msg.className = 'meta err';
    }
  } catch (err) {
    msg.textContent = '❌ ' + (err?.message ?? err);
    msg.className = 'meta err';
  } finally {
    this.disabled = false;
  }
});

document.getElementById('obStatusEditBtn')?.addEventListener('click', () => {
  const connectSec = document.getElementById('section-onboarding-step2');
  const currentlyShown = Boolean(connectSec && !connectSec.hidden);
  if (currentlyShown) {
    obEditExpanded = false;
    if (obActiveJumpTarget === 'section-onboarding-step2') {
      obActiveJumpTarget = 'section-onboarding-status';
    }
  } else {
    obEditExpanded = true;
    obActiveJumpTarget = 'section-onboarding-step2';
  }
  syncOnboardingSectionVisibility();
  if (connectSec && !connectSec.hidden) {
    requestAnimationFrame(() => document.getElementById('obModeTabs')?.__lgSeg?.sync?.({ immediate: true }));
    if (typeof window.animateSubPanel === 'function') window.animateSubPanel(connectSec);
  }
});

document.getElementById('obStatusTestBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  const subEl = document.getElementById('obStatusSub');
  if (subEl) {
    subEl.textContent = '正在探测 OneBot 连接…';
    subEl.className = 'meta';
  }
  try {
    const r = await api('/api/onebot/test', 'POST', {});
    if (r.ok) {
      if (subEl) {
        subEl.textContent = `✅ 连接正常 · 延迟 ${Number(r.latencyMs) || 0}ms`;
        subEl.className = 'meta ok';
      }
      showConsoleToast(`✅ 连接正常（${Number(r.latencyMs) || 0}ms）`);
    } else {
      const reason = r.hint || r.error || '请检查机器人客户端是否已启动并开启对应网络服务';
      if (subEl) {
        subEl.textContent = `❌ ${reason}`;
        subEl.className = 'meta err';
      }
      showConsoleToast('❌ 测试未连通');
    }
  } catch (err) {
    if (subEl) {
      subEl.textContent = `❌ ${err?.message ?? err}`;
      subEl.className = 'meta err';
    }
  } finally {
    this.disabled = false;
  }
});

function renderBotAgyHomePanel(agyInfo) {
  if (!agyInfo) return;
  const chk = document.getElementById('obBotAgyHomeEnabled');
  const box = document.getElementById('obBotAgyHomeBox');
  const inp = document.getElementById('obBotAgyHomeInput');
  const credEl = document.getElementById('obBotAgyHomeCredStatus');
  const cmdEl = document.getElementById('obBotAgyHomeLoginCmd');
  const enabled = Boolean(agyInfo.botAgyHomeEnabled ?? agyInfo.botAgyHome);
  if (chk) chk.checked = enabled;
  if (box) box.hidden = !enabled;
  if (inp) {
    if (agyInfo.botAgyHomePath !== undefined) {
      inp.value = agyInfo.botAgyHomePath || '';
    }
    if (agyInfo.botAgyHomeDefault) {
      inp.placeholder = `留空默认使用：${agyInfo.botAgyHomeDefault}`;
    }
  }
  const st = agyInfo.botAgyHomeStatus || {};
  if (cmdEl && st.loginCommand) {
    cmdEl.textContent = st.loginCommand;
  }
  if (credEl) {
    const syncTime = st.lastSyncedAt
      ? ` · 上次同步 ${new Date(st.lastSyncedAt).toLocaleTimeString('zh-CN', { hour12: false })}`
      : '';
    if (st.hasCredentials) {
      credEl.textContent = `✅ 隔离目录登录凭据已就绪（共 ${st.credentialFilesCount || 1} 项认证文件，已自动剥离第三方 MCP 插件与 hooks.json${syncTime}）`;
      credEl.className = 'meta ok';
    } else if (st.desktopHasCredentials) {
      credEl.textContent = '💡 检测到桌面端已有登录态，保存开启时会自动同步（或点击下方「🔄 同步桌面端登录凭据」一键复用）';
      credEl.className = 'meta';
    } else {
      credEl.textContent = '⚠️ 隔离目录与桌面主目录均未检测到 CLI 登录凭据；请点击下方「🔑 终端引导隔离登录」或复制命令完成一次 agy login';
      credEl.className = 'meta err';
    }
  }
}

const EXT_OPENAI_PRESETS = {
  deepseek: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  siliconflow: { baseUrl: 'https://api.siliconflow.cn/v1', model: 'deepseek-ai/DeepSeek-V3' },
  openrouter: { baseUrl: 'https://openrouter.ai/api/v1', model: 'deepseek/deepseek-chat' },
  ollama: { baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' },
};

function syncExternalApiPanelVisibility({ animate = false } = {}) {
  const modeVal = document.getElementById('obAgyBackendMode')?.value || 'auto';
  const fallbackChecked = Boolean(document.getElementById('obAutoFallbackOnQuota')?.checked);
  const isDirectExt = modeVal === 'openai-compat' || modeVal === 'gemini-api';
  const showBox = isDirectExt || fallbackChecked;

  const toggleRow = document.getElementById('obQuotaFallbackToggleRow');
  if (toggleRow) toggleRow.hidden = isDirectExt;

  const box = document.getElementById('obExternalApiBox');
  const fbRow = document.getElementById('obFallbackProviderRow');
  const fbSel = document.getElementById('obFallbackProvider');
  const openaiFields = document.getElementById('obOpenaiFields');
  const geminiFields = document.getElementById('obGeminiFields');

  if (fbRow) fbRow.hidden = isDirectExt || !fallbackChecked;
  const activeChannel = isDirectExt
    ? modeVal
    : (fbSel?.value === 'gemini-api' ? 'gemini-api' : 'openai-compat');

  if (openaiFields) openaiFields.hidden = activeChannel !== 'openai-compat';
  if (geminiFields) geminiFields.hidden = activeChannel !== 'gemini-api';

  if (box) {
    const wasHidden = box.hidden;
    box.hidden = !showBox;
    if (animate && showBox && wasHidden && typeof window.animateSubPanel === 'function') {
      window.animateSubPanel(box);
    }
  }
}

function collectExternalApiFormPayload() {
  return {
    autoFallbackOnQuota: Boolean(document.getElementById('obAutoFallbackOnQuota')?.checked),
    fallbackProvider: document.getElementById('obFallbackProvider')?.value || 'openai-compat',
    openaiBaseUrl: document.getElementById('obOpenaiBaseUrl')?.value?.trim() || 'https://api.openai.com/v1',
    openaiApiKey: document.getElementById('obOpenaiApiKey')?.value?.trim() || '',
    clearOpenaiApiKey: Boolean(document.getElementById('obClearOpenaiKey')?.checked),
    openaiModel: document.getElementById('obOpenaiModel')?.value?.trim() || 'gpt-4o-mini',
    geminiBaseUrl: document.getElementById('obGeminiBaseUrl')?.value?.trim() || 'https://generativelanguage.googleapis.com',
    geminiApiKey: document.getElementById('obGeminiApiKey')?.value?.trim() || '',
    clearGeminiApiKey: Boolean(document.getElementById('obClearGeminiKey')?.checked),
    geminiModel: document.getElementById('obGeminiModel')?.value?.trim() || 'gemini-2.5-flash',
    visionEnabled: document.getElementById('obExtVisionEnabled') ? Boolean(document.getElementById('obExtVisionEnabled').checked) : true,
  };
}

function renderExternalApiPanel(agyInfo) {
  const ext = agyInfo?.externalApi || {};
  const fbChk = document.getElementById('obAutoFallbackOnQuota');
  const fbSel = document.getElementById('obFallbackProvider');
  if (fbChk) fbChk.checked = Boolean(ext.autoFallbackOnQuota);
  if (fbSel) fbSel.value = ext.fallbackProvider === 'gemini-api' ? 'gemini-api' : 'openai-compat';

  const oUrl = document.getElementById('obOpenaiBaseUrl');
  const oKey = document.getElementById('obOpenaiApiKey');
  const oClr = document.getElementById('obClearOpenaiKey');
  const oMod = document.getElementById('obOpenaiModel');
  const oBdg = document.getElementById('obOpenaiKeyBadge');
  if (oUrl) oUrl.value = ext.openaiBaseUrl || 'https://api.openai.com/v1';
  if (oKey) oKey.value = '';
  if (oClr) oClr.checked = false;
  if (oMod) oMod.value = ext.openaiModel || 'gpt-4o-mini';
  if (oBdg) {
    oBdg.textContent = ext.hasOpenaiApiKey
      ? `🔒 已保存密钥（${ext.openaiApiKeyPreview || '***'}），留空保持不变`
      : '尚未保存 API Key（本地免密服务如 Ollama 可直接留空）';
    oBdg.className = ext.hasOpenaiApiKey ? 'meta ok' : 'meta';
  }

  const gUrl = document.getElementById('obGeminiBaseUrl');
  const gKey = document.getElementById('obGeminiApiKey');
  const gClr = document.getElementById('obClearGeminiKey');
  const gMod = document.getElementById('obGeminiModel');
  const gBdg = document.getElementById('obGeminiKeyBadge');
  if (gUrl) gUrl.value = ext.geminiBaseUrl || 'https://generativelanguage.googleapis.com';
  if (gKey) gKey.value = '';
  if (gClr) gClr.checked = false;
  if (gMod) gMod.value = ext.geminiModel || 'gemini-2.5-flash';
  if (gBdg) {
    gBdg.textContent = ext.hasGeminiApiKey
      ? `🔒 已保存 Gemini API Key（${ext.geminiApiKeyPreview || '***'}），留空保持不变`
      : '尚未保存 Google Gemini API Key';
    gBdg.className = ext.hasGeminiApiKey ? 'meta ok' : 'meta';
  }

  const visChk = document.getElementById('obExtVisionEnabled');
  if (visChk) visChk.checked = ext.visionEnabled !== false;

  const bMode = agyInfo?.backendMode || 'auto';
  const detailsEl = document.getElementById('obAgyEngineDetails');
  if (detailsEl && ((bMode === 'openai-compat' && !ext.openaiReady) || (bMode === 'gemini-api' && !ext.geminiReady))) {
    detailsEl.open = true;
  }
  syncExternalApiPanelVisibility({ animate: false });
}

function renderAgyEngineBadge(agyInfo) {
  const statusEl = document.getElementById('obAgyBinStatus');
  if (!statusEl || !agyInfo) return;
  const mode = agyInfo.backendMode || 'auto';
  const ext = agyInfo.externalApi || {};
  const isoSuffix = (agyInfo.botAgyHomeEnabled || agyInfo.botAgyHome) ? ' · 🛡️ CLI 独立目录已隔离' : '';
  const fbSuffix = ext.autoFallbackOnQuota
    ? (ext.fallbackReady
        ? ` · 🛡️ 429自动降级(${ext.effectiveFallbackProvider === 'gemini-api' ? 'Gemini API' : 'OpenAI API'})已开启`
        : ' · ⚠️ 429自动降级待填密钥')
    : '';

  if (mode === 'openai-compat') {
    if (ext.openaiReady) {
      statusEl.textContent = `✅ OpenAI 兼容 API 已就绪 (${ext.openaiBaseUrl || '自定义端点'} · 模型 ${ext.openaiModel || '未指定'})`;
      statusEl.className = 'meta ok';
    } else {
      statusEl.textContent = '⚠️ OpenAI 兼容 API 尚未配置完整，请在下方填写 Base URL、API Key 与模型名称并保存';
      statusEl.className = 'meta err';
    }
    renderObAgyChecklistItem(agyInfo);
    return;
  }
  if (mode === 'gemini-api') {
    if (ext.geminiReady) {
      statusEl.textContent = `✅ Google Gemini 官方 API 已就绪 (模型 ${ext.geminiModel || 'gemini-2.5-flash'} · Key ${ext.geminiApiKeyPreview || '已配置'})`;
      statusEl.className = 'meta ok';
    } else {
      statusEl.textContent = '⚠️ Google Gemini API 尚未配置密钥，请在下方填写 AI Studio API Key 并保存';
      statusEl.className = 'meta err';
    }
    renderObAgyChecklistItem(agyInfo);
    return;
  }
  if (agyInfo.quotaFallbackActive) {
    statusEl.textContent = `⚡ AGY 429 冷却中，当前已由备用 ${agyInfo.quotaFallbackBackend === 'gemini-api' ? 'Google Gemini API' : 'OpenAI 兼容 API'} 无感接管回复`;
    statusEl.className = 'meta ok';
    renderObAgyChecklistItem(agyInfo);
    return;
  }
  if (mode === 'client-ls' || (mode === 'auto' && agyInfo.clientLsConnected)) {
    if (agyInfo.clientLsConnected) {
      statusEl.textContent = `✅ 客户端内置引擎已就绪 (${agyInfo.clientLsAddress || '本地连接'}) · 无需安装 CLI${isoSuffix}${fbSuffix}`;
      statusEl.className = 'meta ok';
    } else {
      statusEl.textContent = `⚠️ 未检测到运行中的反重力客户端窗口，请保持客户端开启${fbSuffix}`;
      statusEl.className = ext.fallbackReady ? 'meta ok' : 'meta err';
    }
    renderObAgyChecklistItem(agyInfo);
    return;
  }
  statusEl.textContent = agyInfo.binaryExists
    ? `✅ agy CLI 已就绪 (${agyInfo.resolvedBinaryPath || agyInfo.binaryPath})${isoSuffix}${fbSuffix}`
    : `⚠️ 未检测到 agy CLI（推荐切换为客户端内置引擎，或使用 OpenAI / Gemini API）${fbSuffix}`;
  statusEl.className = (agyInfo.binaryExists || ext.fallbackReady) ? 'meta ok' : 'meta err';
  renderObAgyChecklistItem(agyInfo);
}

document.getElementById('obAgyBackendMode').addEventListener('change', function () {
  const cliRow = document.getElementById('obCliPathRow');
  if (cliRow) {
    const show = this.value === 'agy-cli';
    cliRow.hidden = !show;
    if (show && typeof window.animateSubPanel === 'function') window.animateSubPanel(cliRow);
  }
  syncExternalApiPanelVisibility({ animate: true });
});

document.getElementById('obAutoFallbackOnQuota')?.addEventListener('change', () => {
  syncExternalApiPanelVisibility({ animate: true });
});

document.getElementById('obFallbackProvider')?.addEventListener('change', () => {
  syncExternalApiPanelVisibility({ animate: true });
});

document.querySelectorAll('[data-ext-preset]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const preset = EXT_OPENAI_PRESETS[btn.dataset.extPreset];
    if (!preset) return;
    const urlInput = document.getElementById('obOpenaiBaseUrl');
    const modInput = document.getElementById('obOpenaiModel');
    if (urlInput) urlInput.value = preset.baseUrl;
    if (modInput) modInput.value = preset.model;
    const testMsg = document.getElementById('obExtApiTestMsg');
    if (testMsg) {
      testMsg.textContent = `已填入 ${btn.textContent} 端点与推荐模型，请填写 API Key 后测试或保存`;
      testMsg.className = 'meta';
    }
  });
});

document.getElementById('obTestExtApiBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  const msgEl = document.getElementById('obExtApiTestMsg');
  if (msgEl) {
    msgEl.textContent = '正在探测外部 API 连通性…';
    msgEl.className = 'meta';
  }
  try {
    const modeVal = document.getElementById('obAgyBackendMode')?.value || 'auto';
    const isDirectExt = modeVal === 'openai-compat' || modeVal === 'gemini-api';
    const provider = isDirectExt
      ? modeVal
      : (document.getElementById('obFallbackProvider')?.value === 'gemini-api' ? 'gemini-api' : 'openai-compat');
    const externalApi = collectExternalApiFormPayload();
    const r = await api('/api/agy/external-test', 'POST', { provider, externalApi });
    if (r?.ok) {
      const text = `✅ 连通正常 · ${r.model || ''} · ${Number(r.latencyMs) || 0}ms（回复: ${r.sampleReply || 'OK'}）`;
      if (msgEl) {
        msgEl.textContent = text;
        msgEl.className = 'meta ok';
      }
      showConsoleToast(text);
    } else {
      const errText = `❌ ${r?.error || '连通性测试失败'}`;
      if (msgEl) {
        msgEl.textContent = errText;
        msgEl.className = 'meta err';
      }
      showConsoleToast(errText);
    }
  } catch (err) {
    if (msgEl) {
      msgEl.textContent = '❌ ' + (err?.message ?? err);
      msgEl.className = 'meta err';
    }
  } finally {
    this.disabled = false;
  }
});

document.getElementById('obBotAgyHomeEnabled')?.addEventListener('change', function () {
  const box = document.getElementById('obBotAgyHomeBox');
  if (box) {
    box.hidden = !this.checked;
    if (this.checked && typeof window.animateSubPanel === 'function') window.animateSubPanel(box);
  }
});

document.getElementById('obSaveAgyBinBtn').addEventListener('click', async function () {
  this.disabled = true;
  const statusEl = document.getElementById('obAgyBinStatus');
  try {
    const backendMode = document.getElementById('obAgyBackendMode').value;
    const binaryPath = document.getElementById('obAgyBinInput').value.trim();
    const botAgyHomeEnabled = Boolean(document.getElementById('obBotAgyHomeEnabled')?.checked);
    const botAgyHomePath = document.getElementById('obBotAgyHomeInput')?.value?.trim() || '';
    const externalApi = collectExternalApiFormPayload();
    const r = await api('/api/agy/config', 'POST', {
      backendMode,
      binaryPath,
      botAgyHomeEnabled,
      botAgyHomePath,
      externalApi,
    });
    if (r.ok) {
      renderExternalApiPanel(r);
      renderBotAgyHomePanel(r);
      renderAgyEngineBadge(r);
      const syncTip = r.credentialSync?.hasCredentials
        ? `（已自动复用桌面端 ${r.credentialSync.syncedCount || 1} 项登录凭据）`
        : '';
      showConsoleToast(`✅ AI 推理引擎设置已保存生效${syncTip}`);
      await loadOnboardingConfig();
      if (typeof refreshDshModel === 'function') {
        await refreshDshModel(true);
      }
      await refresh();
    } else {
      statusEl.textContent = '❌ ' + (r.error || '保存失败');
      statusEl.className = 'meta err';
    }
  } catch (err) {
    statusEl.textContent = '❌ ' + (err?.message ?? err);
    statusEl.className = 'meta err';
  } finally {
    this.disabled = false;
  }
});

document.getElementById('obSyncBotHomeCredsBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  const credEl = document.getElementById('obBotAgyHomeCredStatus');
  if (credEl) {
    credEl.textContent = '正在从桌面主目录安全同步登录凭据（自动剔除第三方 MCP 与钩子）…';
    credEl.className = 'meta';
  }
  try {
    const botAgyHomePath = document.getElementById('obBotAgyHomeInput')?.value?.trim() || '';
    const r = await api('/api/agy/bot-home/sync', 'POST', { botAgyHomePath });
    if (r?.ok) {
      renderBotAgyHomePanel({ botAgyHomeEnabled: true, botAgyHomePath, botAgyHomeStatus: r.botAgyHomeStatus });
      if (r.hasCredentials) {
        showConsoleToast(`✅ 已同步 ${r.syncedCount || 1} 项登录凭据至独立隔离目录`);
      } else {
        showConsoleToast('⚠️ 桌面主目录暂未检测到 CLI 凭据文件，请使用右侧终端引导登录');
      }
    } else if (credEl) {
      credEl.textContent = '❌ ' + (r?.error || '同步凭据失败');
      credEl.className = 'meta err';
    }
  } catch (err) {
    if (credEl) {
      credEl.textContent = '❌ ' + (err?.message ?? err);
      credEl.className = 'meta err';
    }
  } finally {
    this.disabled = false;
  }
});

document.getElementById('obLaunchBotHomeLoginBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  try {
    const botAgyHomePath = document.getElementById('obBotAgyHomeInput')?.value?.trim() || '';
    const r = await api('/api/agy/bot-home/login', 'POST', { botAgyHomePath });
    if (r?.loginCommand) {
      const cmdEl = document.getElementById('obBotAgyHomeLoginCmd');
      if (cmdEl) cmdEl.textContent = r.loginCommand;
    }
    if (r?.ok && r.launched) {
      showConsoleToast('🔑 已拉起独立隔离终端窗口，请在终端中完成 agy login 后回到此处查看状态');
    } else if (r?.ok && r.fallbackCopy) {
      await copyTextWithFallback(r.loginCommand || '');
      showConsoleToast('📋 当前系统无桌面终端窗口，已为你复制隔离目录登录命令');
    } else {
      showConsoleToast('❌ ' + (r?.error || '无法启动终端登录，请直接复制下方命令执行'));
    }
  } catch (err) {
    showConsoleToast('❌ ' + (err?.message ?? err));
  } finally {
    this.disabled = false;
  }
});

document.getElementById('obCopyBotHomeLoginCmdBtn')?.addEventListener('click', async () => {
  const cmdEl = document.getElementById('obBotAgyHomeLoginCmd');
  const txt = cmdEl?.textContent || '';
  if (await copyTextWithFallback(txt)) {
    showConsoleToast('📋 已复制隔离目录 agy login 命令');
  } else {
    selectElementText(cmdEl);
    showConsoleToast('已选中命令文本，请按 Ctrl+C 复制');
  }
});

function normalizeWhitelistDraftToken(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return Number.isSafeInteger(n) && n > 0 ? String(n) : '';
  }
  const m = /^(qq|wechat):(?:(group|private):)?(\d+)$/i.exec(s);
  if (!m) return '';
  const n = Number(m[3]);
  if (!Number.isSafeInteger(n) || n <= 0) return '';
  const plat = m[1].toLowerCase();
  const kind = m[2] ? m[2].toLowerCase() : '';
  return kind ? `${plat}:${kind}:${n}` : `${plat}:${n}`;
}

function parseCsvIdSet(inputId) {
  const out = new Set();
  for (const part of String(document.getElementById(inputId)?.value || '').split(/[,，\s]+/)) {
    const norm = normalizeWhitelistDraftToken(part);
    if (norm) out.add(norm);
  }
  return out;
}

function writeCsvIdSet(inputId, idSet) {
  document.getElementById(inputId).value = [...idSet].join(', ');
  if (inputId === 'obAllowGroups' && typeof evaluateObQuotaRisk === 'function') evaluateObQuotaRisk();
}

function evaluateObQuotaRisk() {
  const banner = document.getElementById('obQuotaGuardBanner');
  const titleEl = document.getElementById('obQuotaGuardTitle');
  const descEl = document.getElementById('obQuotaGuardDesc');
  const grpInput = document.getElementById('obAllowGroups');
  if (!banner || !titleEl || !descEl || !grpInput) return;

  const ids = [...parseCsvIdSet('obAllowGroups')];
  const bigGroups = [];
  for (const gid of ids) {
    const m = /^(qq|wechat):(?:group:)?(\d+)$/i.exec(gid);
    const lookupKey = m ? `${m[1].toLowerCase()}:${m[2]}` : `qq:${gid}`;
    const meta = obLoadedGroupsMeta.get(lookupKey) || obLoadedGroupsMeta.get(gid);
    if (meta && meta.member_count >= 80) {
      bigGroups.push(`${meta.group_name || gid} (${meta.member_count}人)`);
    }
  }
  const activeMode = lastKnownStatus?.mode || 'reserved2';
  const isChatAllMode = activeMode === 'chat';

  if (isChatAllMode && ids.length > 0) {
    banner.classList.add('is-warn');
    titleEl.textContent = '⚠️ 高频耗额预警：当前处于「聊天模式（每条必回）」，群聊极易吸干周额度！';
    descEl.textContent = `你已勾选 ${ids.length} 个群聊，在「聊天模式」下群友每发一句话都会唤醒模型。强烈建议点击右侧按钮切回「发言模式 + 大群省流保护」！`;
  } else if (bigGroups.length > 0 || ids.length >= 3) {
    banner.classList.add('is-warn');
    const detail = bigGroups.length > 0
      ? `检测到已勾选热闹大群：${bigGroups.slice(0, 3).join('、')}${bigGroups.length > 3 ? ' 等' : ''}`
      : `当前已同时开启 ${ids.length} 个白名单群聊`;
    titleEl.textContent = `⚠️ 周额度防吸干提醒：${detail}`;
    descEl.textContent = '百人活跃群刷屏极快，强烈建议点击右侧「一键开启大群省流保护」，关闭普通消息随机插话与冷场开话题，仅在被 @、叫名字或拍一拍时才唤醒！';
  } else {
    banner.classList.remove('is-warn');
    titleEl.textContent = '🛡️ 群聊额度保护贴士：热闹大群建议开启「大群省流档」';
    descEl.textContent = '百人以上活跃水群消息密集，若同时勾选多个大群可能快速消耗周额度；点击右侧按钮可一键设为「仅 @提及 / 叫名字 / 拍一拍才唤醒」，省流 80% 以上。';
  }
}

document.getElementById('obAllowGroups')?.addEventListener('input', evaluateObQuotaRisk);

let v2PresetApplying = false;
let v2PresetEditorState = { mode: 'create', id: '' };
let v2PresetDeleteArmedId = '';
let v2PresetDeleteArmedTimer = null;

function openV2PresetEditor({ mode = 'create', id = '', initialName = '' } = {}) {
  const bar = document.getElementById('v2PresetEditorBar');
  const label = document.getElementById('v2PresetEditorLabel');
  const input = document.getElementById('v2PresetNameInput');
  const confirmBtn = document.getElementById('v2PresetEditorConfirmBtn');
  if (!bar || !input) return;
  v2PresetEditorState = { mode, id: String(id || '') };
  const existingCount = Array.isArray(v2CustomPresetsCache) ? v2CustomPresetsCache.length : 0;
  if (mode === 'rename') {
    if (label) label.textContent = '重命名预设：';
    if (confirmBtn) confirmBtn.textContent = '确认改名';
    input.value = initialName || '';
  } else {
    if (label) label.textContent = '另存当前设置为预设：';
    if (confirmBtn) confirmBtn.textContent = '保存预设';
    input.value = initialName || `场景预设 ${existingCount + 1}`;
  }
  bar.hidden = false;
  requestAnimationFrame(() => {
    input.focus();
    input.select();
  });
}

function closeV2PresetEditor() {
  const bar = document.getElementById('v2PresetEditorBar');
  if (bar) bar.hidden = true;
}

async function saveV2CustomPreset({
  silent = false,
  id = '',
  name = '',
  createNew = false,
  setActive = true,
} = {}) {
  try {
    if (!silent && typeof v2Dirty !== 'undefined' && v2Dirty.size > 0 && typeof saveV2Config === 'function') {
      await saveV2Config({ preserveActivePreset: true });
    }
    const payload = { action: 'save', setActive };
    if (id) payload.id = id;
    if (name) payload.name = name;
    if (createNew) payload.createNew = true;
    const r = await api('/api/socialV2/custom-preset', 'POST', payload);
    if (r && r.ok) {
      if (typeof renderV2CustomPresetsList === 'function') {
        renderV2CustomPresetsList(r.customPresets, r.customPreset || null);
      } else if (typeof renderV2CustomPresetCard === 'function') {
        renderV2CustomPresetCard(r.customPreset || null, r.customPresets);
      }
      if (typeof syncV2PresetCards === 'function' && !silent && setActive) {
        syncV2PresetCards(r.activePreset || (r.preset?.id ? `custom:${r.preset.id}` : 'custom'));
      }
      if (!silent) {
        const savedName = r.preset?.name || name || '自定义预设';
        const v2Msg = document.getElementById('v2EcoPresetMsg');
        if (v2Msg) {
          v2Msg.textContent = createNew
            ? `✅ 已新建并启用场景预设「${savedName}」（日常微调设置不会覆盖它）`
            : `✅ 已用当前页面设置更新预设「${savedName}」`;
          v2Msg.className = 'meta ok';
        }
        showConsoleToast(createNew ? `✅ 已保存新预设「${savedName}」` : `✅ 已更新预设「${savedName}」`);
      }
      return true;
    }
    if (!silent) showConsoleToast('❌ 保存场景预设失败：' + (r?.error || '未知错误'));
  } catch (err) {
    if (!silent) showConsoleToast('❌ 保存场景预设失败：' + (err?.message ?? err));
  }
  return false;
}

async function applyV2CustomPresetById(customId = '') {
  if (v2PresetApplying) return;
  v2PresetApplying = true;
  if (typeof syncV2PresetCards === 'function') {
    syncV2PresetCards(customId ? `custom:${customId}` : 'custom');
  }
  try {
    const payload = { action: 'apply', forceSyncSessions: true };
    if (customId) payload.id = customId;
    const r = await api('/api/socialV2/custom-preset', 'POST', payload);
    if (r && r.ok) {
      if (typeof loadV2Config === 'function') await loadV2Config();
      if (typeof v2Dirty !== 'undefined' && typeof syncV2SaveBar === 'function') {
        v2Dirty.clear();
        syncV2SaveBar();
      }
      if (typeof renderV2WakeMonitor === 'function') void renderV2WakeMonitor();
      if (typeof refreshSlang === 'function') void Promise.resolve(refreshSlang()).catch(() => {});
      if (typeof refreshV2HubSlangCfg === 'function') void Promise.resolve(refreshV2HubSlangCfg()).catch(() => {});
      void Promise.resolve(refresh()).catch(() => {});
      const activeKey = r.activePreset || (customId ? `custom:${customId}` : 'custom');
      if (typeof syncV2PresetCards === 'function') syncV2PresetCards(activeKey);
      if (typeof updateV2PromptOverheadCard === 'function') updateV2PromptOverheadCard();
      const appliedName = r.preset?.name || '自定义预设';
      const syncHint = r.forceSyncedCount ? `（已刷新 ${r.forceSyncedCount} 个存量会话）` : '';
      const v2Msg = document.getElementById('v2EcoPresetMsg');
      if (v2Msg) {
        v2Msg.textContent = `✅ 已切换至预设「${appliedName}」${syncHint}`;
        v2Msg.className = 'meta ok';
      }
      showConsoleToast(`✅ 已切换至「${appliedName}」${syncHint}`);
    } else {
      if (typeof loadV2Config === 'function') await loadV2Config();
      showConsoleToast('❌ 切换预设失败：' + (r?.error || '未知错误'));
    }
  } catch (err) {
    if (typeof loadV2Config === 'function') await loadV2Config();
    showConsoleToast('❌ 切换预设失败：' + (err?.message ?? err));
  } finally {
    v2PresetApplying = false;
  }
}

async function renameV2CustomPresetById(customId, nextName) {
  const trimmed = String(nextName || '').trim();
  if (!customId || !trimmed) {
    showConsoleToast('请输入预设名称');
    return false;
  }
  try {
    const r = await api('/api/socialV2/custom-preset', 'POST', { action: 'rename', id: customId, name: trimmed });
    if (r && r.ok) {
      if (typeof renderV2CustomPresetsList === 'function') {
        renderV2CustomPresetsList(r.customPresets, r.customPreset || null);
      }
      if (typeof syncV2PresetCards === 'function') {
        syncV2PresetCards(r.activePreset || '');
      }
      showConsoleToast(`✅ 已重命名为「${r.preset?.name || trimmed}」`);
      return true;
    }
    showConsoleToast('❌ 重命名失败：' + (r?.error || '未知错误'));
  } catch (err) {
    showConsoleToast('❌ 重命名失败：' + (err?.message ?? err));
  }
  return false;
}

async function deleteV2CustomPresetById(customId) {
  if (!customId) return false;
  try {
    const r = await api('/api/socialV2/custom-preset', 'POST', { action: 'delete', id: customId });
    if (r && r.ok) {
      if (typeof renderV2CustomPresetsList === 'function') {
        renderV2CustomPresetsList(r.customPresets, r.customPreset || null);
      }
      if (typeof syncV2PresetCards === 'function') {
        syncV2PresetCards(r.activePreset || '');
      }
      const v2Msg = document.getElementById('v2EcoPresetMsg');
      if (v2Msg) {
        v2Msg.textContent = '🗑️ 已删除该自定义场景预设';
        v2Msg.className = 'meta';
      }
      showConsoleToast('🗑️ 已删除自定义预设');
      return true;
    }
    showConsoleToast('❌ 删除预设失败：' + (r?.error || '未知错误'));
  } catch (err) {
    showConsoleToast('❌ 删除预设失败：' + (err?.message ?? err));
  }
  return false;
}

async function submitV2PresetEditor() {
  const input = document.getElementById('v2PresetNameInput');
  const name = String(input?.value || '').trim();
  if (!name) {
    showConsoleToast('请先输入场景预设名称');
    input?.focus();
    return;
  }
  let ok = false;
  if (v2PresetEditorState.mode === 'rename' && v2PresetEditorState.id) {
    ok = await renameV2CustomPresetById(v2PresetEditorState.id, name);
  } else {
    ok = await saveV2CustomPreset({ silent: false, name, createNew: true, setActive: true });
  }
  if (ok) closeV2PresetEditor();
}

async function applyV2WakeEcoPreset(presetId) {
  if (v2PresetApplying) return;
  if (presetId === 'custom') {
    const customCardEl = document.getElementById('v2CustomPresetCard');
    const hasAny = (typeof v2CustomPresetsCache !== 'undefined' && Array.isArray(v2CustomPresetsCache) && v2CustomPresetsCache.length > 0)
      || (typeof v2CustomPresetCache !== 'undefined' && Boolean(v2CustomPresetCache));
    if (!hasAny || customCardEl?.dataset?.manualTuning === '1') {
      openV2PresetEditor({ mode: 'create' });
      return;
    }
    const firstId = (Array.isArray(v2CustomPresetsCache) && v2CustomPresetsCache[0]?.id) || '';
    await applyV2CustomPresetById(firstId);
    return;
  }
  const presets = {
    eco: {
      label: '🛡️ 极致省流档（推荐）',
      disableSlang: true,
      sticker: {
        enabled: true,
        includeInPrompt: false,
        sendProbability: 1,
      },
      smartChime: {
        chimeProbability: 0,
      },
      wake: {
        defaultMode: 'diving',
        preSleepWaitEnabled: false,
        recommendedDefaultInfinite: true,
        recommendedProbability: 0,
        recommendedAtMention: true,
        recommendedNameMention: true,
        recommendedQuestion: false,
        recommendedPoke: true,
        maxWakePerMinute: 1,
        maxWakePerHour: 10,
      },
      proactive: {
        enabled: false,
        ownerPrivateEnabled: false,
      },
      send: {
        maxSendPerMinute: 12,
        maxSendPerHour: 90,
      },
    },
    balanced: {
      label: '⚖️ 均衡群友档',
      disableSlang: true,
      sticker: {
        enabled: true,
        includeInPrompt: true,
        sendProbability: 1,
      },
      smartChime: {
        chimeProbability: 0.1,
      },
      wake: {
        defaultMode: 'diving',
        preSleepWaitEnabled: false,
        recommendedDefaultInfinite: true,
        recommendedProbability: 0.03,
        recommendedAtMention: true,
        recommendedNameMention: true,
        recommendedQuestion: false,
        recommendedPoke: true,
        maxWakePerMinute: 1,
        maxWakePerHour: 15,
      },
      proactive: {
        enabled: false,
        ownerPrivateEnabled: false,
      },
      send: {
        maxSendPerMinute: 20,
        maxSendPerHour: 150,
      },
    },
    lively: {
      label: '🔥 活跃群聊档（互动 + 控耗）',
      disableSlang: false,
      enableSlang: true,
      sticker: {
        enabled: true,
        includeInPrompt: true,
        sendProbability: 1,
      },
      smartChime: {
        chimeProbability: 0.2,
      },
      wake: {
        defaultMode: 'diving',
        preSleepWaitEnabled: false,
        recommendedDefaultInfinite: true,
        recommendedProbability: 0.05,
        recommendedAtMention: true,
        recommendedNameMention: true,
        recommendedQuestion: true,
        recommendedPoke: true,
        maxWakePerMinute: 2,
        maxWakePerHour: 20,
      },
      proactive: {
        enabled: true,
        ownerPrivateEnabled: true,
        probability: 0.2,
      },
      send: {
        maxSendPerMinute: 28,
        maxSendPerHour: 210,
      },
    },
    full: {
      label: '🚀 全功能完整模式',
      disableSlang: false,
      enableSlang: true,
      enableAllTools: true,
      provideRecommendations: true,
      sticker: {
        enabled: true,
        includeInPrompt: true,
        sendProbability: 1,
      },
      smartChime: {
        chimeProbability: 0.3,
      },
      wake: {
        defaultMode: 'diving',
        preSleepWaitEnabled: true,
        recommendedDefaultInfinite: true,
        recommendedProbability: 0.08,
        recommendedAtMention: true,
        recommendedNameMention: true,
        recommendedQuestion: true,
        recommendedPoke: true,
        maxWakePerMinute: 3,
        maxWakePerHour: 30,
      },
      proactive: {
        enabled: true,
        ownerPrivateEnabled: true,
        probability: 0.35,
      },
      send: {
        maxSendPerMinute: 36,
        maxSendPerHour: 280,
      },
    },
  };
  const chosen = presets[presetId];
  if (!chosen) return;
  if (typeof window !== 'undefined') {
    window.__cancelWakeSlidersAutoSave?.();
    window.__cancelScopedV2AutoSave?.();
    window.__lgSliderEngine?.releaseAll?.({ resetNativeDrag: true });
    if (document.activeElement?.matches?.('input[type="range"].lg-slider')) {
      try { document.activeElement.blur(); } catch {}
    }
  }
  v2PresetApplying = true;
  if (typeof syncV2PresetCards === 'function') {
    syncV2PresetCards(presetId);
  }
  try {
    let autoBackedUp = false;
    let hasExistingCustom = (typeof v2CustomPresetsCache !== 'undefined' && Array.isArray(v2CustomPresetsCache) && v2CustomPresetsCache.length > 0)
      || (typeof v2CustomPresetCache !== 'undefined' && Boolean(v2CustomPresetCache));
    if (!hasExistingCustom && (typeof v2ConfigLoadedOnce === 'undefined' || !v2ConfigLoadedOnce)) {
      try {
        const probe = await api('/api/socialV2/config');
        const probeList = probe?.config?.customPresets;
        if ((Array.isArray(probeList) && probeList.length > 0) || probe?.config?.customPreset) {
          hasExistingCustom = true;
          if (typeof renderV2CustomPresetsList === 'function') {
            renderV2CustomPresetsList(probeList, probe?.config?.customPreset || null);
          }
        }
      } catch {}
    }
    if (!hasExistingCustom) {
      autoBackedUp = await saveV2CustomPreset({ silent: true, name: '初始备份', createNew: true, setActive: false });
    }
    if (lastKnownStatus && lastKnownStatus.mode !== 'reserved2' && (presetId === 'eco' || presetId === 'full')) {
      await api('/api/mode', 'POST', { mode: 'reserved2' });
    }
    // 黑话开关走 /api/slang/config（/api/slang 的 POST 是「新增词条」接口，传 enabled 会被当成空词条拒绝）。
    // 省流档只关后台学习与联网研究，保留已确认词库注入，避免误伤你手动维护的黑话。
    if (chosen.disableSlang) {
      try { await api('/api/slang/config', 'POST', { autoExtract: false, autoResearch: false, autoConfirm: false }); } catch {}
    } else if (chosen.enableSlang) {
      try { await api('/api/slang/config', 'POST', { enabled: true, autoExtract: true, autoResearch: true, autoConfirm: true }); } catch {}
    }
    const ecoHintText = '推荐一步省流收尾：发言时在 qq_send_message 中直接传入 throughSeq（及可选 stickerId）一步完成回复与已读收尾；不发言则直接调用 qq_mark_read(throughSeq) 结束回合。潜水建议设 infinite: true，保留 @/名字/关键词/拍一拍唤醒。';
    const payload = {
      enabled: true,
      activePreset: presetId,
      wake: { ...chosen.wake, recommendedHint: ecoHintText },
      proactive: chosen.proactive,
      forceSyncSessions: true,
    };
    if (chosen.provideRecommendations !== undefined) {
      payload.provideRecommendations = chosen.provideRecommendations;
    }
    if (chosen.sticker) {
      payload.sticker = chosen.sticker;
    }
    if (chosen.smartChime) {
      payload.smartChime = chosen.smartChime;
    }
    // 颜文字开关在「人设与性格」页独立维护，切换内置场景预设时不覆盖用户偏好
    if (chosen.send) {
      payload.send = chosen.send;
    }
    if (chosen.enableAllTools) {
      const tools = {};
      document.querySelectorAll('[data-v2-tool]').forEach((el) => {
        const k = el.dataset.v2Tool;
        if (!k) return;
        if (k === 'setStickerRemark') tools[k] = false;
        else if (k === 'sendVoice') tools[k] = Boolean(el.checked);
        else tools[k] = true;
      });
      if (Object.keys(tools).length) payload.tools = tools;
    }
    const r = await api('/api/socialV2/config', 'POST', payload);
    if (r && r.ok) {
      if (typeof loadV2Config === 'function') await loadV2Config();
      if (typeof v2Dirty !== 'undefined' && typeof syncV2SaveBar === 'function') {
        v2Dirty.clear();
        syncV2SaveBar();
      }
      if (typeof renderV2WakeMonitor === 'function') void renderV2WakeMonitor();
      if (typeof refreshSlang === 'function') void Promise.resolve(refreshSlang()).catch(() => {});
      if (typeof refreshV2HubSlangCfg === 'function') void Promise.resolve(refreshV2HubSlangCfg()).catch(() => {});
      void Promise.resolve(refresh()).catch(() => {});
      if (typeof syncV2PresetCards === 'function') {
        syncV2PresetCards(presetId);
      } else {
        document.querySelectorAll('[data-v2-eco-preset]').forEach((btn) => {
          const on = btn.dataset.v2EcoPreset === presetId;
          btn.classList.toggle('primary', on);
          btn.classList.toggle('is-active', on);
          const act = btn.querySelector('.v2-preset-action');
          if (act) act.textContent = on ? '当前生效' : '切换';
        });
      }
      if (typeof updateV2PromptOverheadCard === 'function') updateV2PromptOverheadCard();
      const actionSummary = chosen.enableSlang
        ? '已开启全套工具、5 分钟蹲守与后台黑话'
        : (chosen.disableSlang ? '已同步关闭 5 分钟蹲守、后台黑话' : '已同步关闭 5 分钟蹲守');
      const syncHint = r.forceSyncedCount
        ? `（${actionSummary}，并刷新 ${r.forceSyncedCount} 个存量会话${autoBackedUp ? '；原配置已自动备份至自定义' : ''}）`
        : `（${actionSummary}${autoBackedUp ? '；原配置已自动备份至自定义' : ''}）`;
      const v2Msg = document.getElementById('v2EcoPresetMsg');
      if (v2Msg) {
        v2Msg.textContent = `✅ 已切换至 ${chosen.label}${syncHint}`;
        v2Msg.className = 'meta ok';
      }
      showConsoleToast(`✅ 已启用 ${chosen.label}${syncHint}`);
    } else {
      if (typeof loadV2Config === 'function') await loadV2Config();
      showConsoleToast('❌ 应用预设失败：' + (r?.error || '未知错误'));
    }
  } catch (err) {
    if (typeof loadV2Config === 'function') await loadV2Config();
    showConsoleToast('❌ 应用预设失败：' + (err?.message ?? err));
  } finally {
    v2PresetApplying = false;
  }
}

document.getElementById('obApplyEcoPresetBtn')?.addEventListener('click', () => applyV2WakeEcoPreset('eco'));
document.getElementById('v2SaveCustomPresetBtn')?.addEventListener('click', () => openV2PresetEditor({ mode: 'create' }));
document.getElementById('v2PresetEditorConfirmBtn')?.addEventListener('click', () => { void submitV2PresetEditor(); });
document.getElementById('v2PresetEditorCancelBtn')?.addEventListener('click', () => closeV2PresetEditor());
document.getElementById('v2PresetNameInput')?.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') {
    ev.preventDefault();
    void submitV2PresetEditor();
  } else if (ev.key === 'Escape') {
    ev.preventDefault();
    closeV2PresetEditor();
  }
});
document.querySelectorAll('[data-v2-eco-preset]').forEach((btn) => {
  btn.addEventListener('click', () => applyV2WakeEcoPreset(btn.dataset.v2EcoPreset));
});
document.getElementById('v2CustomPresetsList')?.addEventListener('click', (ev) => {
  const actEl = ev.target.closest('[data-v2-custom-act]');
  if (actEl) {
    ev.preventDefault();
    ev.stopPropagation();
    const act = actEl.dataset.v2CustomAct;
    const id = actEl.dataset.id || '';
    const found = (Array.isArray(v2CustomPresetsCache) ? v2CustomPresetsCache : []).find((p) => p.id === id);
    if (act === 'overwrite') {
      void saveV2CustomPreset({ silent: false, id, name: found?.name || '', createNew: false, setActive: true });
    } else if (act === 'rename') {
      openV2PresetEditor({ mode: 'rename', id, initialName: found?.name || '' });
    } else if (act === 'delete') {
      if (v2PresetDeleteArmedId !== id) {
        v2PresetDeleteArmedId = id;
        actEl.textContent = '确认?';
        actEl.classList.add('is-confirming');
        if (v2PresetDeleteArmedTimer) clearTimeout(v2PresetDeleteArmedTimer);
        v2PresetDeleteArmedTimer = setTimeout(() => {
          if (v2PresetDeleteArmedId === id) v2PresetDeleteArmedId = '';
          if (actEl.isConnected) {
            actEl.textContent = '×';
            actEl.classList.remove('is-confirming');
          }
        }, 3000);
        return;
      }
      if (v2PresetDeleteArmedTimer) clearTimeout(v2PresetDeleteArmedTimer);
      v2PresetDeleteArmedId = '';
      void deleteV2CustomPresetById(id);
    }
    return;
  }
  const cardBtn = ev.target.closest('[data-v2-custom-id]');
  if (cardBtn && cardBtn.dataset.v2CustomId) {
    void applyV2CustomPresetById(cardBtn.dataset.v2CustomId);
  }
});

async function renderV2WakeMonitor() {
  const listEl = document.getElementById('v2WakeMonitorList');
  const sumEl = document.getElementById('v2WakeMonitorSummary');
  if (!listEl) return;
  try {
    if (!window.__msCatalogLoaded && typeof refreshDshModel === 'function') {
      try { await refreshDshModel(false, { keepMsg: true }); } catch {}
    }
    const r = await api('/api/socialV2/states');
    if (!r || !r.ok) {
      listEl.innerHTML = `<div class="meta err">读取失败：${esc(r?.error || '未知错误')}</div>`;
      return;
    }
    if (r.globalModel && typeof msGlobalModelState === 'object') {
      if (r.globalModel.model) msGlobalModelState.model = String(r.globalModel.model);
      if (r.globalModel.effort) msGlobalModelState.effort = String(r.globalModel.effort);
    }
    if (r.sessionModelOverrides && typeof r.sessionModelOverrides === 'object' && typeof msSessionModelOverrides !== 'undefined') {
      msSessionModelOverrides = r.sessionModelOverrides;
      if (typeof renderModelScopeSidebar === 'function') renderModelScopeSidebar();
      if (typeof selectModelStudioScope === 'function' && typeof msSelectedScopeKey === 'string') {
        selectModelStudioScope(msSelectedScopeKey, { animate: false });
      }
    }
    const convs = Array.isArray(r.conversations) ? r.conversations : [];
    const lim = r.limits || {};
    const maxHour = Number(lim.maxWakePerHour) || 0;
    const recProb = Number(lim.recommendedProbability ?? 0.05);
    if (sumEl) {
      sumEl.textContent = `共 ${convs.length} 个会话 · 常规上限 ${maxHour ? `${maxHour} 次/小时` : '不限'}（直接 @ 保底 ${maxHour ? Math.max(maxHour * 3, 60) : '不限'} 次/小时）· ${lim.lockAgentWakeOverride !== false ? '🔒 档位已锁定' : '🔓 允许猫自调'}`;
    }
    if (!convs.length) {
      listEl.innerHTML = '<div class="meta">暂无群聊/私聊唤醒状态记录，群里发一条消息后即在此实时显示。</div>';
      return;
    }
    const isGroupWakeKey = (k) => /^(?:(?:qq|wechat):)?group:/.test(String(k || ''));
    const sessionOverrides = r.sessionWakeOverrides && typeof r.sessionWakeOverrides === 'object' ? r.sessionWakeOverrides : {};
    const presetBadgeMap = {
      at_only: '<span class="pill apple-badge-amber">🔕 仅 @ 唤醒</span>',
      eco: '<span class="pill">🌱 省流预设</span>',
      balanced: '<span class="pill">⚖️ 均衡预设</span>',
      lively: '<span class="pill b">🔥 活跃预设</span>',
    };
    const globalModelParts = typeof getModelDisplayParts === 'function'
      ? getModelDisplayParts(r.globalModel?.model || msGlobalModelState?.model || '', r.globalModel?.effort || msGlobalModelState?.effort || 'medium')
      : { cleanName: r.globalModel?.model || '默认模型', effort: r.globalModel?.effort || 'medium', effortTitle: r.globalModel?.effort || 'medium', summary: r.globalModel?.model || '默认模型' };
    const availableFamilies = Array.isArray(msFamilies) ? msFamilies : [];
    const effortDefsList = Array.isArray(MS_EFFORT_DEFS) ? MS_EFFORT_DEFS : [
      { id: 'low', title: '低 · Low' },
      { id: 'medium', title: '中 · Medium' },
      { id: 'high', title: '高 · High' },
      { id: 'xhigh', title: '极高 · XHigh' },
    ];
    // 群聊排前面，按本小时唤醒数倒序
    convs.sort((a, b) => {
      const ag = isGroupWakeKey(a.key) ? 0 : 1;
      const bg = isGroupWakeKey(b.key) ? 0 : 1;
      if (ag !== bg) return ag - bg;
      return (Number(b.wakesLastHour) || 0) - (Number(a.wakesLastHour) || 0);
    });
    listEl.innerHTML = convs.map((c) => {
      const wc = c.wakeConfig || {};
      const tr = wc.triggers || {};
      const isGroup = isGroupWakeKey(c.key);
      const wakePreset = String(c.sessionWakePreset || sessionOverrides[c.key]?.preset || '').trim();
      const isActiveAll = wc.mode === 'active' || tr.anyMessage === true;
      const modePill = isActiveAll
        ? '<span class="pill r">活跃</span>'
        : '<span class="pill g">潜水</span>';
      const presetPill = isGroup && presetBadgeMap[wakePreset] ? presetBadgeMap[wakePreset] : '';
      const customGroupHour = Number(wc.maxWakePerHour) || 0;
      const effMaxHour = customGroupHour > 0 ? customGroupHour : maxHour;
      const usedHr = Number(c.wakesLastHour) || 0;
      const hitLimit = effMaxHour > 0 && usedHr >= effMaxHour;
      const quotaPill = effMaxHour > 0
        ? `<span class="pill ${hitLimit ? 'r' : 'b'}">${usedHr} / ${effMaxHour} 次·时${customGroupHour > 0 ? ' (单群)' : ''}${hitLimit ? ' · 常规已满(@仍可用)' : ''}</span>`
        : `<span class="pill b">本小时 ${usedHr} 次</span>`;
      const effModel = typeof getEffectiveModelForKey === 'function'
        ? getEffectiveModelForKey(c.key, c.modelOverride)
        : { isCustom: Boolean(c.modelOverride?.model), baseId: '', cleanName: globalModelParts.cleanName, effort: globalModelParts.effort, effortTitle: globalModelParts.effortTitle, summary: globalModelParts.summary };
      const modelPill = `<span class="pill ${effModel.isCustom ? 'b' : ''}" title="当前会话生效模型与思考强度">🤖 ${esc(effModel.summary)}${effModel.isCustom ? ' · 独立' : ' · 全局'}</span>`;
      const triggers = [];
      if (tr.atMention) triggers.push('@/引用');
      if (tr.nameMention) triggers.push('名字');
      if (tr.poke) triggers.push('拍一拍');
      if (Array.isArray(tr.keywords) && tr.keywords.length) triggers.push(`词×${tr.keywords.length}`);
      if (Number(tr.probability) > 0) triggers.push(`随机 ${Math.round(Number(tr.probability) * 100)}%`);
      if (tr.anyMessage) triggers.push('全部消息');
      const probPct = Math.min(30, Math.max(0, Math.round((Number(tr.probability) || 0) * 100)));
      const probZeroHint = isGroup ? `接话概率: ${Math.round((Number(tr.probability) || 0) * 100)}%` : '私聊每条必醒';

      const modelOptParts = [
        `<option value="__inherit__"${!effModel.isCustom ? ' selected' : ''}>跟随全局（${esc(globalModelParts.summary)}）</option>`,
      ];
      let matchedCustomFam = false;
      for (const fam of availableFamilies) {
        const sel = effModel.isCustom && effModel.baseId === fam.baseId;
        if (sel) matchedCustomFam = true;
        modelOptParts.push(`<option value="${esc(fam.baseId)}"${sel ? ' selected' : ''}>${esc(fam.cleanName)}</option>`);
      }
      if (effModel.isCustom && !matchedCustomFam && effModel.baseId) {
        modelOptParts.push(`<option value="${esc(effModel.baseId)}" selected>${esc(effModel.cleanName || effModel.baseId)}</option>`);
      }

      const activeFamObj = effModel.isCustom
        ? availableFamilies.find((f) => f.baseId === effModel.baseId) || null
        : null;
      const supportedEfforts = (activeFamObj && typeof getFamilySupportedEfforts === 'function')
        ? getFamilySupportedEfforts(activeFamObj)
        : ['low', 'medium', 'high', 'xhigh'];
      const effortOptParts = [];
      if (!effModel.isCustom) {
        effortOptParts.push(`<option value="${esc(globalModelParts.effort)}" selected>跟随全局（${esc(globalModelParts.effortTitle)}）</option>`);
      } else {
        for (const def of effortDefsList) {
          if (!supportedEfforts.includes(def.id)) continue;
          const sel = effModel.effort === def.id;
          effortOptParts.push(`<option value="${esc(def.id)}"${sel ? ' selected' : ''}>${esc(def.title)}</option>`);
        }
        if (!supportedEfforts.includes(effModel.effort)) {
          effortOptParts.push(`<option value="${esc(effModel.effort)}" selected>${esc(effModel.effort)}</option>`);
        }
      }

      const wakeModelBarHtml = `<div class="wake-group-tune wake-model-tune" style="margin-top:6px">`
        + `<div class="wake-group-tune-row" style="gap:8px;align-items:center">`
        + `<label style="margin:0;flex:0 0 88px;font-weight:600">🤖 本会话模型</label>`
        + `<select data-wake-model-select="${esc(c.key)}" data-prev-model="${esc(effModel.isCustom ? effModel.baseId : '__inherit__')}" style="flex:1;min-width:150px;padding:4px 8px;font-size:12px" aria-label="本会话模型">`
        + modelOptParts.join('')
        + `</select></div>`
        + `<div class="wake-group-tune-row" style="gap:8px;align-items:center">`
        + `<label style="margin:0;flex:0 0 88px;font-weight:600">🧠 思考强度</label>`
        + `<select data-wake-effort-select="${esc(c.key)}" data-prev-effort="${esc(effModel.effort)}"${effModel.isCustom ? '' : ' disabled'} style="flex:1;min-width:150px;padding:4px 8px;font-size:12px" aria-label="本会话思考强度">`
        + effortOptParts.join('')
        + `</select></div>`
        + `</div>`;

      const wakePresetBarHtml = isGroup
        ? `<div class="wake-group-tune" style="margin-top:8px">`
          + `<div class="wake-group-tune-row" style="gap:8px;align-items:center">`
          + `<label style="margin:0;flex:0 0 auto;font-weight:600">🎚️ 本群活跃度：</label>`
          + `<select data-group-wake-preset="${esc(c.key)}" data-prev-preset="${esc(wakePreset || 'inherit')}" style="flex:1;min-width:165px;padding:4px 8px;font-size:12px" aria-label="本群活跃度">`
          + `<option value="inherit"${!wakePreset ? ' selected' : ''}>跟随全局档位</option>`
          + `<option value="at_only"${wakePreset === 'at_only' ? ' selected' : ''}>🔕 仅 @ 唤醒（不随机插话、不主动冒泡）</option>`
          + `<option value="eco"${wakePreset === 'eco' ? ' selected' : ''}>🌱 省流潜水（约 3% · 10 次/时）</option>`
          + `<option value="balanced"${wakePreset === 'balanced' ? ' selected' : ''}>⚖️ 均衡默认（约 5% · 15 次/时）</option>`
          + `<option value="lively"${wakePreset === 'lively' ? ' selected' : ''}>🔥 活跃互动（约 12% · 25 次/时）</option>`
          + `</select></div>`
          + (wakePreset === 'at_only'
            ? `<div class="meta" style="margin-top:4px">已锁定为「仅 @ 唤醒」：仅在被直接 @ 或引用回复时触发，已关闭随机插话与主动冒泡。</div>`
            : '')
          + `</div>`
        : '';
      const customTuneHtml = isGroup && wakePreset !== 'at_only'
        ? `<div class="wake-group-tune">`
          + `<div class="wake-group-tune-row"><span style="flex:1">本群随机概率：<b data-group-prob-label="${esc(c.key)}" style="color:var(--accent)">${probPct}%</b></span><span class="meta">0%=仅@与叫名字 · 自动保存</span></div>`
          + `<input type="range" class="lg-slider" data-group-prob-slider="${esc(c.key)}" min="0" max="30" step="1" value="${probPct}" style="--pct:${(probPct / 30 * 100).toFixed(1)}%">`
          + `<div class="wake-group-tune-row"><label style="margin:0;flex:0 0 auto">本群小时上限</label><input type="number" data-group-hour-input="${esc(c.key)}" min="0" max="200" value="${customGroupHour || ''}" placeholder="跟随全局(${maxHour || '不限'})" style="width:118px;padding:4px 8px;font-size:12px"><span class="meta" data-group-save-status="${esc(c.key)}">已热生效</span><button type="button" class="small" data-group-save-wake="${esc(c.key)}" hidden>保存</button></div>`
          + `</div>`
        : '';
      const dn = typeof getLiveSessionDisplayName === 'function' ? getLiveSessionDisplayName(c.key) : '';
      return `<div class="wake-monitor-item">`
        + `<div class="wake-monitor-top"><strong>${esc(dn || c.key)}${dn ? `<span class="wm-key">${esc(c.key)}</span>` : ''}</strong><div style="display:flex;gap:4px;flex-wrap:wrap">${modePill}${presetPill}${quotaPill}${modelPill}</div></div>`
        + `<div class="meta">触发：${esc(triggers.join(' / ') || '无')} · ${esc(probZeroHint)} · 上次唤醒：${esc(c.lastWakeReason || '无')}</div>`
        + wakeModelBarHtml
        + wakePresetBarHtml
        + customTuneHtml
        + `<div class="wake-monitor-actions">`
        + (isGroup && wakePreset !== 'at_only' ? `<button type="button" class="small" data-wake-reset-diving="${esc(c.key)}" data-wake-prob="${recProb}">切回潜水</button>` : '')
        + (isGroup ? `<button type="button" class="small" data-wake-open-detail="${esc(c.key)}">⚙️ 群详情</button>` : '')
        + `<button type="button" class="small" data-wake-reset-quota="${esc(c.key)}">清零计数</button>`
        + `</div></div>`;
    }).join('');

    listEl.querySelectorAll('[data-wake-model-select]').forEach((sel) => {
      sel.addEventListener('change', async () => {
        const key = sel.dataset.wakeModelSelect;
        const val = String(sel.value || '__inherit__').trim();
        const prev = sel.dataset.prevModel || '__inherit__';
        const effSel = [...listEl.querySelectorAll('[data-wake-effort-select]')].find((el) => el.dataset.wakeEffortSelect === key);
        sel.disabled = true;
        if (effSel) effSel.disabled = true;
        try {
          if (val === '__inherit__') {
            await saveSessionModelOverride(key, { inherit: true });
            showConsoleToast(`✅ 已将 ${key} 恢复跟随全局默认模型`);
          } else {
            const desiredEffort = effSel?.value || msGlobalModelState?.effort || 'medium';
            const resolved = typeof resolveModelFamilyRoute === 'function'
              ? resolveModelFamilyRoute(val, desiredEffort)
              : { modelId: val, effort: desiredEffort };
            await saveSessionModelOverride(key, { model: resolved.modelId, effort: resolved.effort });
            showConsoleToast(`✅ 已将 ${key} 模型切换为 ${resolved.modelId} (${resolved.effort})`);
          }
        } catch (err) {
          sel.value = prev;
          showConsoleToast('❌ 模型切换失败：' + (err?.message || err));
          void renderV2WakeMonitor();
        }
      });
    });

    listEl.querySelectorAll('[data-wake-effort-select]').forEach((sel) => {
      sel.addEventListener('change', async () => {
        const key = sel.dataset.wakeEffortSelect;
        const nextEffort = String(sel.value || 'medium').trim().toLowerCase();
        const prev = sel.dataset.prevEffort || 'medium';
        const modelSel = [...listEl.querySelectorAll('[data-wake-model-select]')].find((el) => el.dataset.wakeModelSelect === key);
        const baseId = String(modelSel?.value || '').trim();
        if (!baseId || baseId === '__inherit__') return;
        sel.disabled = true;
        if (modelSel) modelSel.disabled = true;
        try {
          const resolved = typeof resolveModelFamilyRoute === 'function'
            ? resolveModelFamilyRoute(baseId, nextEffort)
            : { modelId: baseId, effort: nextEffort };
          await saveSessionModelOverride(key, { model: resolved.modelId, effort: resolved.effort });
          showConsoleToast(`✅ 已将 ${key} 思考强度设为 ${resolved.effort}`);
        } catch (err) {
          sel.value = prev;
          showConsoleToast('❌ 思考强度切换失败：' + (err?.message || err));
          void renderV2WakeMonitor();
        }
      });
    });

    listEl.querySelectorAll('[data-group-wake-preset]').forEach((sel) => {
      sel.addEventListener('change', async () => {
        const key = sel.dataset.groupWakePreset;
        const preset = String(sel.value || 'inherit').trim() || 'inherit';
        const prev = sel.dataset.prevPreset || 'inherit';
        const labelMap = { inherit: '跟随全局档位', at_only: '🔕 仅 @ 唤醒', eco: '🌱 省流潜水', balanced: '⚖️ 均衡默认', lively: '🔥 活跃互动' };
        sel.disabled = true;
        try {
          const res = await api('/api/socialV2/session-wake', 'POST', { key, preset });
          if (res && res.ok) {
            showConsoleToast(`✅ 已将 ${key} 设为「${labelMap[preset] || preset}」`);
            if (typeof refreshSessions === 'function') void refreshSessions();
            void renderV2WakeMonitor();
          } else {
            sel.value = prev;
            showConsoleToast('❌ 切换失败：' + (res?.error || '未知错误'));
          }
        } catch (err) {
          sel.value = prev;
          showConsoleToast('❌ 切换失败：' + (err?.message || err));
        } finally {
          sel.disabled = false;
        }
      });
    });

    listEl.querySelectorAll('[data-wake-open-detail]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const key = btn.dataset.wakeOpenDetail;
        if (!key) return;
        if (typeof setConsolePage === 'function') setConsolePage('sessions', { focus: true });
        if (typeof refreshSessions === 'function') {
          try { await refreshSessions(); } catch {}
        }
        if (typeof openSessionDetailDrawer === 'function') {
          void openSessionDetailDrawer(key);
        }
      });
    });

    upgradeLgGlassSliders(listEl);
    const groupWakeTimers = new Map();
    const saveGroupWakeForKey = async (key) => {
      const sl = [...listEl.querySelectorAll('[data-group-prob-slider]')].find((el) => el.dataset.groupProbSlider === key);
      const hrInp = [...listEl.querySelectorAll('[data-group-hour-input]')].find((el) => el.dataset.groupHourInput === key);
      const stSpan = [...listEl.querySelectorAll('[data-group-save-status]')].find((el) => el.dataset.groupSaveStatus === key);
      const btn = [...listEl.querySelectorAll('[data-group-save-wake]')].find((el) => el.dataset.groupSaveWake === key);
      const prob = Number((Math.max(0, Math.min(30, Number(sl?.value) || 0)) / 100).toFixed(2));
      const rawHr = hrInp?.value?.trim() || '';
      const customHr = rawHr === '' ? 0 : Math.min(200, Math.max(0, Math.round(Number(rawHr) || 0)));
      if (btn) btn.disabled = true;
      if (stSpan) stSpan.textContent = '保存中…';
      try {
        const res = await api('/api/socialV2/wake-config', 'POST', {
          key,
          config: {
            mode: 'diving',
            maxWakePerHour: customHr,
            triggers: { anyMessage: false, probability: prob, atMention: true, nameMention: true, poke: true, question: false },
          },
        });
        if (res && res.ok) {
          if (stSpan) stSpan.textContent = '✅ 已保存';
          showConsoleToast(`✅ 已自动保存 ${key} 独立频率（${Math.round(prob * 100)}%${customHr > 0 ? `，上限 ${customHr} 次/时` : '，上限跟随全局'}）`);
          void renderV2WakeMonitor();
        } else {
          if (stSpan) stSpan.textContent = '❌ 失败';
          showConsoleToast('❌ 保存失败：' + (res?.error || '未知错误'));
        }
      } finally {
        if (btn) btn.disabled = false;
      }
    };
    const scheduleGroupWakeSave = (key, delayMs = 280) => {
      const prev = groupWakeTimers.get(key);
      if (prev) clearTimeout(prev);
      groupWakeTimers.set(key, setTimeout(() => {
        groupWakeTimers.delete(key);
        void saveGroupWakeForKey(key);
      }, delayMs));
    };

    listEl.querySelectorAll('[data-group-prob-slider]').forEach((sl) => {
      setLgSliderPct(sl);
      sl.addEventListener('input', () => {
        setLgSliderPct(sl);
        const lbl = [...listEl.querySelectorAll('[data-group-prob-label]')].find((el) => el.dataset.groupProbLabel === sl.dataset.groupProbSlider);
        if (lbl) lbl.textContent = `${sl.value}%`;
      });
      sl.addEventListener('change', () => scheduleGroupWakeSave(sl.dataset.groupProbSlider, 260));
    });
    listEl.querySelectorAll('[data-group-hour-input]').forEach((inp) => {
      inp.addEventListener('change', () => scheduleGroupWakeSave(inp.dataset.groupHourInput, 260));
    });
    listEl.querySelectorAll('[data-group-save-wake]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.groupSaveWake;
        const prev = groupWakeTimers.get(key);
        if (prev) { clearTimeout(prev); groupWakeTimers.delete(key); }
        void saveGroupWakeForKey(key);
      });
    });

    listEl.querySelectorAll('[data-wake-reset-diving]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const key = btn.dataset.wakeResetDiving;
        const prob = Number(btn.dataset.wakeProb ?? 0.05) || 0;
        const res = await api('/api/socialV2/wake-config', 'POST', {
          key,
          config: { mode: 'diving', triggers: { anyMessage: false, probability: prob, atMention: true, nameMention: true, poke: true, question: false } },
        });
        if (res && res.ok) {
          showConsoleToast(`🌙 已将 ${key} 强制切回省流潜水（概率 ${Math.round(prob * 100)}%）`);
          void renderV2WakeMonitor();
        } else {
          showConsoleToast('❌ 操作失败：' + (res?.error || '未知错误'));
        }
      });
    });

    listEl.querySelectorAll('[data-wake-reset-quota]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const key = btn.dataset.wakeResetQuota;
        const res = await api('/api/socialV2/wake-quota-reset', 'POST', { key });
        if (res && res.ok) {
          showConsoleToast(`↻ 已清零 ${key} 本小时唤醒计数`);
          void renderV2WakeMonitor();
        } else {
          showConsoleToast('❌ 清零失败：' + (res?.error || '未知错误'));
        }
      });
    });
  } catch (err) {
    listEl.innerHTML = `<div class="meta err">监控读取失败：${esc(err?.message ?? err)}</div>`;
  }
}

let lastDoctorReportCache = null;

function redactDoctorText(raw) {
  return String(raw || '')
    .replace(/\/Users\/[^/\s)]+/g, '~')
    .replace(/\/home\/[^/\s)]+/g, '~')
    .replace(/[A-Za-z]:\\Users\\[^\\\s)]+/g, '~');
}

async function triggerDoctorFix(fixAction, btnEl = null) {
  const orig = btnEl ? btnEl.textContent : '';
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = '修复中…';
  }
  try {
    const res = await api('/api/doctor/fix', 'POST', { action: fixAction });
    if (res?.ok) {
      showConsoleToast(`✅ ${res.message || '自愈操作已完成'}`);
      await runConsoleDoctor({ manual: false });
    } else {
      showConsoleToast('❌ 修复失败：' + (res?.error || '未知错误'));
    }
  } catch (err) {
    showConsoleToast('❌ 修复请求失败：' + (err?.message ?? err));
  } finally {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = orig;
    }
  }
}

async function runConsoleDoctor({ manual = false } = {}) {
  const box = document.getElementById('doctorReportBox');
  const scoreBanner = document.getElementById('doctorScoreBanner');
  const btn = document.getElementById('runDoctorBtn');
  const timeEl = document.getElementById('doctorCheckedAt');
  if (!box) return;
  const origLabel = btn ? btn.textContent : '立即全面体检';
  if (btn) {
    btn.disabled = true;
    btn.textContent = '正在体检…';
  }
  if (manual) {
    box.innerHTML = '<div class="meta">正在逐项检测本机链路、端口冲突、沙箱隔离与客户端 MCP 状态…</div>';
  }
  try {
    const minSpin = manual ? new Promise((resolve) => setTimeout(resolve, 220)) : Promise.resolve();
    const [r] = await Promise.all([api('/api/doctor'), minSpin]);
    if (!r || !Array.isArray(r.checks)) {
      box.innerHTML = `<div class="meta err">体检接口异常：${esc(r?.error || '未知错误')}</div>`;
      if (manual) showConsoleToast('❌ 体检失败：' + (r?.error || '未知错误'));
      return;
    }
    lastDoctorReportCache = r;
    let okCount = 0;
    let warnCount = 0;
    let failCount = 0;
    for (const c of r.checks) {
      if (c.status === 'ok') okCount += 1;
      else if (c.status === 'warn') warnCount += 1;
      else failCount += 1;
    }
    const score = Number.isFinite(Number(r.score))
      ? Number(r.score)
      : Math.max(0, Math.round(((okCount + warnCount * 0.6) / Math.max(1, r.checks.length)) * 100));

    if (scoreBanner) {
      const scoreCls = failCount > 0 ? 'r' : (warnCount > 0 ? 'b' : 'g');
      const healthLabel = failCount > 0 ? '需处理异常' : (warnCount > 0 ? '运行良好（有优化建议）' : '全链路健康');
      const durText = Number.isFinite(Number(r.durationMs)) ? ` · 耗时 ${r.durationMs}ms` : '';
      scoreBanner.hidden = false;
      scoreBanner.innerHTML = `<div class="wake-monitor-top">`
        + `<div><strong>健康度评分：<span style="font-size:16px;color:var(--accent)">${score} / 100</span></strong>`
        + `<span class="meta" style="margin-left:8px">Node ${esc(r.nodeVersion || '')}${esc(durText)}</span></div>`
        + `<div style="display:flex;gap:6px;flex-wrap:wrap">`
        + `<span class="pill ${scoreCls}">${healthLabel}</span>`
        + `<span class="pill g">${okCount} 正常</span>`
        + (warnCount ? `<span class="pill b">${warnCount} 注意</span>` : '')
        + (failCount ? `<span class="pill r">${failCount} 异常</span>` : '')
        + `</div></div>`
        + `<div class="meta" style="margin-top:4px">${esc(r.summary || `已完成 ${r.checks.length} 项环境与架构体检`)}</div>`;
    }

    box.innerHTML = r.checks.map((c, idx) => {
      const pillCls = c.status === 'ok' ? 'g' : (c.status === 'warn' ? 'b' : 'r');
      const pillText = c.status === 'ok' ? '正常' : (c.status === 'warn' ? '注意' : '异常');
      const titleText = c.title || c.name || `检查项 #${idx + 1}`;
      const summaryText = c.detail || c.summary || '';
      const latBadge = Number.isFinite(Number(c.latencyMs)) && Number(c.latencyMs) > 0
        ? `<span class="pill">${Number(c.latencyMs)}ms</span>`
        : '';
      const qa = c.quickAction && typeof c.quickAction === 'object' ? c.quickAction : null;
      let actionHtml = '';
      if (qa && qa.type === 'fix' && qa.fixAction) {
        actionHtml = `<button type="button" class="small primary" data-doc-fix="${esc(qa.fixAction)}">${esc(qa.label || '一键修复')}</button>`;
      } else if (qa && qa.type === 'jump' && qa.page) {
        actionHtml = `<button type="button" class="small" data-doc-jump-page="${esc(qa.page)}" data-doc-jump-target="${esc(qa.target || '')}">${esc(qa.label || '前往设置')}</button>`;
      }
      return `<div class="wake-monitor-item">`
        + `<div class="wake-monitor-top"><strong>${esc(titleText)}</strong><div style="display:flex;gap:6px;align-items:center">${latBadge}${actionHtml}<span class="pill ${pillCls}">${pillText}</span></div></div>`
        + `<div class="meta">${esc(summaryText)}</div>`
        + (c.advice ? `<div class="meta" style="color:var(--accent);margin-top:3px">建议：${esc(c.advice)}</div>` : '')
        + `</div>`;
    }).join('');

    box.querySelectorAll('[data-doc-fix]').forEach((fixBtn) => {
      fixBtn.addEventListener('click', () => void triggerDoctorFix(fixBtn.dataset.docFix, fixBtn));
    });
    box.querySelectorAll('[data-doc-jump-page]').forEach((jmpBtn) => {
      jmpBtn.addEventListener('click', () => {
        const page = jmpBtn.dataset.docJumpPage;
        const target = jmpBtn.dataset.docJumpTarget;
        if (typeof setConsolePage === 'function' && page) {
          setConsolePage(page, { focus: true });
        }
        if (target) {
          setTimeout(() => {
            document.getElementById(target)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }, 80);
        }
      });
    });

    if (timeEl) {
      const nowStr = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      timeEl.textContent = `更新于 ${nowStr}（${score}分 · ${okCount}/${r.checks.length} 正常）`;
    }
    if (typeof window.staggerRevealCards === 'function') {
      window.staggerRevealCards(box.querySelectorAll('.wake-monitor-item'), { baseDelay: 15, stepMs: 28, maxDelay: 240 });
    }
    if (manual) {
      showConsoleToast(`${failCount ? '⚠️' : '✅'} 体检完成（${score}/100）：${okCount} 正常，${warnCount} 注意，${failCount} 异常`);
    }
  } catch (err) {
    box.innerHTML = `<div class="meta err">体检请求失败：${esc(err?.message ?? err)}</div>`;
    if (manual) showConsoleToast('❌ 体检请求失败：' + (err?.message ?? err));
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = origLabel || '立即全面体检';
    }
  }
}
document.getElementById('runDoctorBtn')?.addEventListener('click', () => void runConsoleDoctor({ manual: true }));
document.getElementById('doctorAutoHealBtn')?.addEventListener('click', function () {
  void triggerDoctorFix('auto_heal', this);
});
document.getElementById('doctorCopyReportBtn')?.addEventListener('click', async () => {
  if (!lastDoctorReportCache || !Array.isArray(lastDoctorReportCache.checks)) {
    await runConsoleDoctor({ manual: false });
  }
  const rep = lastDoctorReportCache;
  if (!rep || !Array.isArray(rep.checks)) {
    showConsoleToast('⚠️ 暂无可复制的体检报告');
    return;
  }
  const lines = [
    `### AGY哈基米 · 环境与架构体检报告 (${rep.score ?? '-'} / 100)`,
    `- 时间：${rep.checkedAt || new Date().toISOString()} · Node ${rep.nodeVersion || ''} · 耗时 ${rep.durationMs ?? 0}ms`,
    `- 结论：${redactDoctorText(rep.summary || '')}`,
    '',
    ...rep.checks.map((c) => {
      const icon = c.status === 'ok' ? '✅' : (c.status === 'warn' ? '⚠️' : '❌');
      const adv = c.advice ? ` （建议：${redactDoctorText(c.advice)}）` : '';
      return `- ${icon} **${c.title || c.name}**：${redactDoctorText(c.detail || c.summary || '')}${adv}`;
    }),
  ];
  if (await copyTextWithFallback(lines.join('\n'))) {
    showConsoleToast('📋 已复制脱敏后的 Markdown 体检报告');
  } else {
    showConsoleToast('⚠️ 面板剪贴板受限，请重试');
  }
});
void runConsoleDoctor({ manual: false });

document.querySelectorAll('#obMcpAllowRulesList [data-copy-mcp-rule]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const rule = btn.getAttribute('data-copy-mcp-rule') || '';
    const msgEl = document.getElementById('obCopyMcpRulesMsg');
    const codeEl = btn.closest('.ob-copy-box')?.querySelector('.ob-mcp-rule-code');
    if (await copyTextWithFallback(rule)) {
      btn.textContent = '✅ 已复制';
      if (msgEl) {
        msgEl.textContent = `✅ 已复制 ${rule}，粘贴到 Antigravity 设置 → Permissions → MCP 添加为 Allow 即可。`;
        msgEl.className = 'meta ok';
      }
      showConsoleToast(`✅ 已复制 ${rule}`);
    } else {
      selectElementText(codeEl);
      if (msgEl) {
        msgEl.textContent = `⚠️ 面板剪贴板受限，已为你自动选中 ${rule}，直接按 Ctrl+C 复制即可。`;
        msgEl.className = 'meta err';
      }
      showConsoleToast(`已选中 ${rule}，请按 Ctrl+C 复制`);
    }
  });
});

document.getElementById('obCopyMcpRulesBtn')?.addEventListener('click', async () => {
  const rulesText = 'agy-hakimipara_onebot/*\nagy-hakimipara_onebot-host/*\nagy-hakimipara_web-search-safe/*';
  const msgEl = document.getElementById('obCopyMcpRulesMsg');
  if (await copyTextWithFallback(rulesText)) {
    if (msgEl) {
      msgEl.textContent = '✅ 已复制全部 3 条规则！请前往 Antigravity 设置 → Permissions → MCP 中逐条添加为 Allow。';
      msgEl.className = 'meta ok';
    }
    showConsoleToast('✅ 已复制 3 条客户端 MCP Allow 放行规则');
  } else {
    if (msgEl) {
      msgEl.textContent = '⚠️ 面板剪贴板受限，可点击上方各行「复制」按钮选中单条规则后按 Ctrl+C 复制。';
      msgEl.className = 'meta err';
    }
  }
});

document.getElementById('obMarkMcpDoneBtn')?.addEventListener('click', () => {
  const nextDone = !isObMcpAllowDone();
  setObMcpAllowDone(nextDone);
  renderObMcpChecklistItem();
  showConsoleToast(nextDone ? '✅ 已确认 MCP 放行规则（清单项已折叠）' : '已重新展开 MCP 放行规则');
});

async function saveOneBotLauncherConfig() {
  const msgEl = document.getElementById('obLauncherMsg');
  const body = {
    enabled: Boolean(document.getElementById('obLauncherEnabled')?.checked),
    autoRestart: Boolean(document.getElementById('obLauncherAutoRestart')?.checked),
    executablePath: document.getElementById('obLauncherPath')?.value?.trim() || '',
    args: document.getElementById('obLauncherArgs')?.value?.trim() || '',
    cwd: document.getElementById('obLauncherCwd')?.value?.trim() || '',
  };
  const r = await api('/api/onebot/launcher/config', 'POST', body);
  if (r?.ok) {
    renderOneBotLauncher(r, { fillForm: true });
    if (msgEl) { msgEl.textContent = '✅ 托管配置已保存'; msgEl.className = 'meta ok'; }
    showConsoleToast('✅ 协议端后台托管配置已保存');
    return true;
  }
  if (msgEl) { msgEl.textContent = '❌ ' + (r?.error || '保存失败'); msgEl.className = 'meta err'; }
  showConsoleToast('❌ ' + (r?.error || '保存失败'));
  return false;
}

async function runOneBotLauncherAction(action, triggerBtn) {
  const msgEl = document.getElementById('obLauncherMsg');
  if (triggerBtn) triggerBtn.disabled = true;
  try {
    if (action === 'start' || action === 'restart') {
      await saveOneBotLauncherConfig();
    }
    const r = await api('/api/onebot/launcher/action', 'POST', { action });
    if (r?.ok) {
      renderOneBotLauncher(r, { fillForm: false });
      const labelMap = { start: '已在后台无黑窗拉起协议端', stop: '已停止后台协议端', restart: '已重启协议端', clear_logs: '已清空接管日志' };
      if (msgEl) { msgEl.textContent = '✅ ' + (labelMap[action] || '操作成功'); msgEl.className = 'meta ok'; }
      showConsoleToast('✅ ' + (labelMap[action] || '操作成功'));
    } else {
      if (msgEl) { msgEl.textContent = '❌ ' + (r?.error || '操作失败'); msgEl.className = 'meta err'; }
      showConsoleToast('❌ ' + (r?.error || '操作失败'));
    }
  } finally {
    if (triggerBtn) triggerBtn.disabled = false;
  }
}

document.getElementById('obLauncherSaveBtn')?.addEventListener('click', () => void saveOneBotLauncherConfig());
document.getElementById('obLauncherStartBtn')?.addEventListener('click', function () { void runOneBotLauncherAction('start', this); });
document.getElementById('obLauncherRestartBtn')?.addEventListener('click', function () { void runOneBotLauncherAction('restart', this); });
document.getElementById('obLauncherStopBtn')?.addEventListener('click', function () { void runOneBotLauncherAction('stop', this); });
document.getElementById('obLauncherRefreshBtn')?.addEventListener('click', () => void loadOneBotLauncherPanel({ fillForm: false }));
document.getElementById('obLauncherClearLogBtn')?.addEventListener('click', function () { void runOneBotLauncherAction('clear_logs', this); });

document.getElementById('obLauncherWechatBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  const msgEl = document.getElementById('obLauncherMsg');
  const envBox = document.getElementById('obWechatEnvBox');
  if (msgEl) { msgEl.textContent = '正在探测本机 Node 与微信运行环境…'; msgEl.className = 'meta'; }
  try {
    const r = await api('/api/onebot/launcher/wechat-info');
    if (!r?.ok) {
      if (msgEl) { msgEl.textContent = '❌ ' + (r?.error || '获取微信桥配置失败'); msgEl.className = 'meta err'; }
      return;
    }
    const setChk = (id, v) => { const el = document.getElementById(id); if (el) el.checked = Boolean(v); };
    const setVal = (id, v) => { const el = document.getElementById(id); if (el && v !== undefined) el.value = String(v); };
    setChk('obLauncherEnabled', true);
    setVal('obLauncherPath', r.executablePath || '');
    setVal('obLauncherArgs', r.args || '');
    setVal('obLauncherCwd', r.cwd || '');

    obCurrentPresetId = 'wechat-4x-local';
    if (obCurrentMode !== 'ws-reverse' && typeof syncObModeVisibility === 'function') {
      syncObModeVisibility('ws-reverse', { animate: true });
    }
    if (typeof renderObPresets === 'function') renderObPresets();

    const env = r.env || {};
    if (envBox) {
      envBox.hidden = false;
      const nodeBadge = `✅ Node ${esc(env.nodeVersion || '22+')}（零 Python 依赖）`;
      const engineLabel = env.nativeEngine === 'dotnet-uia'
        ? 'Windows .NET UIA'
        : (env.nativeEngine === 'macos-ax' ? 'macOS 辅助功能' : '不受支持的系统');
      const engineBadge = env.nativeReady ? `✅ 原生驱动就绪 (${engineLabel})` : `⚠️ ${engineLabel} 未就绪`;
      const wxBadge = env.wechatRunning
        ? (env.wechatIs4x ? `⚠️ 检测到 ${esc(env.wechatProcess || '微信 4.x')}（不兼容）` : `✅ 已运行 ${esc(env.wechatProcess || '微信 3.9')}`)
        : '⚠️ 未检测到运行中的桌面微信（需 3.9.x）';
      let html = `<div><b>微信桥环境检测：</b>${nodeBadge} · ${engineBadge} · ${wxBadge}</div>`;
      html += '<div class="apple-fg-amber" style="margin-top:4px">版本与合规说明：仅支持 Windows 微信 3.9.x（及 macOS 微信）；微信 4.X 所有接入功能需注入/修改进程内存，违反腾讯用户协议，本插件不予支持。</div>';
      if (env.wechatIs4x) {
        html += '<div style="margin-top:4px;color:var(--err)">⚠️ 当前运行的是微信 4.X（Weixin.exe），4.X 所有接入功能需注入内存且违反腾讯用户协议，纯无障碍无法读取消息；请改用微信 3.9.x 或企业微信官方接口。</div>';
      } else if (r.platform === 'darwin') {
        html += '<div style="margin-top:4px;color:var(--muted)">macOS 提示：若无法读取或发送微信消息，请在「系统设置 → 隐私与安全性 → 辅助功能」中授权当前客户端/Node 进程。</div>';
      } else if (r.platform === 'win32') {
        html += '<div style="margin-top:4px;color:var(--ok)">开箱即用：登录微信 3.9.x 后先保存顶部「反向 WebSocket」连接，再点「▶ 后台无窗启动」（可将常用群拖成独立窗体实现不抢焦点的后台回复）。</div>';
      } else {
        html += '<div style="margin-top:4px;color:var(--err)">微信桌面桥接仅支持 Windows 与 macOS 桌面环境。</div>';
      }
      envBox.innerHTML = html;
    }
    if (msgEl) { msgEl.textContent = '✅ 已填入微信 3.9 原生桥启动参数（微信 4.X 需注入内存且违反腾讯用户协议，本插件不支持）'; msgEl.className = 'meta ok'; }
    showConsoleToast('已填入微信 3.9 本地桥参数');
  } catch (err) {
    if (msgEl) { msgEl.textContent = '❌ ' + (err?.message ?? err); msgEl.className = 'meta err'; }
  } finally {
    this.disabled = false;
  }
});

function renderWechatDualPanel(data, { fillForm = false } = {}) {
  const cfg = data?.config || {};
  const health = data?.health || {};
  const whale = data?.whale || null;
  const st = data?.status || {};
  const logs = Array.isArray(data?.logs) ? data.logs : [];
  const discovered = Array.isArray(data?.discoveredChats) ? data.discoveredChats : [];

  const connBadge = document.getElementById('wxDualConnBadge');
  if (connBadge) {
    if (whale?.online) {
      const kindTag = whale.bridgeKind === 'linux-docker' ? 'Docker 桥' : '4.x 桥';
      connBadge.textContent = `已在线 (${whale.account || kindTag})`;
      connBadge.className = 'pill g';
    } else if (health.connected) {
      connBadge.textContent = `已在线 (${health.nickname || cfg.selfName || '微信'})`;
      connBadge.className = 'pill g';
    } else if (cfg.enabled || whale?.config?.enabled) {
      connBadge.textContent = whale?.config?.enabled ? '等待微信 4.x 桥心跳' : '等待微信桥连入';
      connBadge.className = 'pill y';
    } else {
      connBadge.textContent = '未启用';
      connBadge.className = 'pill';
    }
  }
  const wsUrlEl = document.getElementById('wxDualWsUrl');
  const nextWsUrl = String(health.wsUrl || cfg.wsUrl || '').trim();
  if (wsUrlEl && nextWsUrl) {
    wsUrlEl.textContent = nextWsUrl;
  }

  const procBadge = document.getElementById('wxDualProcBadge');
  if (procBadge) {
    if (st.running) {
      procBadge.textContent = `进程运行中 (PID ${st.pid || '?'})`;
      procBadge.className = 'pill g';
    } else if (st.lastError) {
      procBadge.textContent = '启动异常';
      procBadge.className = 'pill y';
    } else {
      procBadge.textContent = '未启动';
      procBadge.className = 'pill';
    }
  }

  const logBox = document.getElementById('wxDualLogs');
  if (logBox) {
    if (logs.length) {
      logBox.textContent = logs.map((l) => {
        const t = l.ts ? new Date(l.ts).toLocaleTimeString('zh-CN', { hour12: false }) : '';
        return `[${t}][${l.stream || 'out'}] ${l.text}`;
      }).join('\n');
      logBox.scrollTop = logBox.scrollHeight;
    } else {
      logBox.textContent = '暂无微信并发通道日志（点击「▶ 一键启动微信通道」即可与 QQ 同时在线）。';
    }
  }

  const discBox = document.getElementById('wxDualDiscoveredBox');
  const discList = document.getElementById('wxDualDiscoveredList');
  const discSum = document.getElementById('wxDualDiscoveredSummary');
  if (discBox && discList) {
    discBox.hidden = false;
    if (!discovered.length) {
      if (discSum) discSum.textContent = st.running ? '尚未扫描到聊天（请确认桌面微信 3.9 已登录且未最小化托盘隐藏）' : '启动微信通道后自动扫描桌面微信左侧会话';
      discList.innerHTML = '<div class="meta u-m-0">暂无已识别的微信群或好友，启动通道或收到一条消息后点「刷新」即可见。</div>';
    } else {
      const wlCount = discovered.filter((c) => c.whitelisted).length;
      if (discSum) discSum.textContent = `共 ${discovered.length} 个会话 · 已放行 ${wlCount} 个`;
      discList.innerHTML = discovered.map((c) => {
        const kindTag = c.isGroup ? '群聊' : '私聊';
        const statusCls = c.isOwner ? 'pill g' : (c.whitelisted ? 'pill b' : 'pill');
        const statusTxt = c.isOwner ? '主人 · 已放行' : (c.whitelisted ? '已放行' : '未放行');
        const wlBtnTxt = c.whitelisted ? '移出白名单' : '加入白名单';
        const ownerBtn = !c.isGroup
          ? `<button type="button" class="small" data-wx-set-owner="${esc(c.id)}" data-wx-name="${esc(c.name)}" ${c.isOwner ? 'disabled' : ''}>${c.isOwner ? '当前主人' : '设为主人'}</button>`
          : '';
        return `<div class="wx-discovered-row">`
          + `<div class="wx-discovered-meta">`
          + `<span class="wx-discovered-name" title="${esc(c.name)}">${esc(c.name)}</span>`
          + `<span class="meta u-m-0">${kindTag} · <code>${esc(c.id)}</code></span>`
          + `<span class="${statusCls}">${statusTxt}</span>`
          + `</div>`
          + `<div class="wx-discovered-actions">`
          + `<button type="button" class="small${c.whitelisted ? '' : ' primary'}" data-wx-toggle-wl="${esc(c.id)}" data-wx-group="${c.isGroup ? '1' : '0'}" data-wx-allow="${c.whitelisted ? '1' : '0'}" ${c.isOwner ? 'disabled title="主人自动放行"' : ''}>${wlBtnTxt}</button>`
          + ownerBtn
          + `</div></div>`;
      }).join('');

      discList.querySelectorAll('[data-wx-toggle-wl]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const rawId = String(btn.dataset.wxToggleWl || '').trim();
          const isGroup = btn.dataset.wxGroup === '1';
          const isOn = btn.dataset.wxAllow === '1';
          if (!rawId) return;
          btn.disabled = true;
          try {
            const cur = await api('/api/whitelist');
            const allow = cur?.allow || { groups: [], private: [] };
            const groups = Array.isArray(allow.groups) ? allow.groups.map(String) : [];
            const priv = Array.isArray(allow.private) ? allow.private.map(String) : [];
            const scoped = `wechat:${isGroup ? 'group' : 'private'}:${rawId}`;
            const matches = (entry) => {
              const s = String(entry || '').trim();
              if (s === rawId || s === scoped) return true;
              const m = /^(qq|wechat):(?:(group|private):)?(\d+)$/i.exec(s);
              return Boolean(m && m[1].toLowerCase() === 'wechat' && m[3] === rawId);
            };
            const nextGroups = isGroup
              ? (isOn ? groups.filter((x) => !matches(x)) : (groups.some(matches) ? groups : [...groups, scoped]))
              : groups;
            const nextPriv = !isGroup
              ? (isOn ? priv.filter((x) => !matches(x)) : (priv.some(matches) ? priv : [...priv, scoped]))
              : priv;
            const saveRes = await api('/api/whitelist', 'POST', { allow: { groups: nextGroups, private: nextPriv } });
            if (saveRes?.ok) {
              showConsoleToast(isOn ? `已移出微信白名单 (${rawId})` : `已加入微信白名单 (${rawId})`);
              await loadWechatDualPanel({ fillForm: false });
              if (typeof refresh === 'function') void refresh();
            }
          } finally {
            btn.disabled = false;
          }
        });
      });

      discList.querySelectorAll('[data-wx-set-owner]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const uid = String(btn.dataset.wxSetOwner || '').trim();
          const name = String(btn.dataset.wxName || '').trim();
          if (!uid) return;
          const ownerEl = document.getElementById('wxDualOwnerId');
          if (ownerEl) ownerEl.value = uid;
          btn.disabled = true;
          try {
            const ok = await saveWechatDualConfig({ silent: true, forceEnable: Boolean(document.getElementById('wxDualEnabled')?.checked) });
            if (ok) {
              showConsoleToast(`已将「${name || uid}」(${uid}) 设为主人微信 ID`);
              await loadWechatDualPanel({ fillForm: false });
            }
          } finally {
            btn.disabled = false;
          }
        });
      });
    }
  }

  if (fillForm || !wxDualFormLoaded) {
    wxDualFormLoaded = true;
    const enabledEl = document.getElementById('wxDualEnabled');
    if (enabledEl) enabledEl.checked = cfg.enabled === true;
    const autoEl = document.getElementById('wxDualAutoStart');
    if (autoEl) autoEl.checked = cfg.autoStart === true;
    const nameEl = document.getElementById('wxDualSelfName');
    if (nameEl && cfg.selfName !== undefined) nameEl.value = String(cfg.selfName || '');
    const watchEl = document.getElementById('wxDualWatch');
    if (watchEl && cfg.watch !== undefined) watchEl.value = String(cfg.watch || '');
    const ownerWxEl = document.getElementById('wxDualOwnerId');
    if (ownerWxEl && cfg.ownerWechatId !== undefined) ownerWxEl.value = String(cfg.ownerWechatId || '');
  }
  if (whale) {
    renderWhaleWechatPanel(whale, { fillForm });
  }
}

async function loadWechatDualPanel({ fillForm = false, probeEnv = false } = {}) {
  try {
    const qs = probeEnv ? '?probeEnv=1' : '';
    const r = await api('/api/wechat/status' + qs);
    if (r?.ok) {
      renderWechatDualPanel(r, { fillForm });
      if (probeEnv && r.env) {
        const envBox = document.getElementById('wxDualEnvBox');
        const env = r.env;
        if (envBox) {
          envBox.hidden = false;
          const nodeBadge = `✅ Node ${esc(env.nodeVersion || '22+')}`;
          const engineLabel = env.nativeEngine === 'dotnet-uia'
            ? 'Windows .NET UIA'
            : (env.nativeEngine === 'macos-ax' ? 'macOS 辅助功能' : '不支持的系统');
          const engineBadge = env.nativeReady ? `✅ 原生驱动就绪 (${engineLabel})` : `⚠️ ${engineLabel} 未就绪`;
          const wxBadge = env.wechatRunning
            ? (env.wechatIs4x ? `⚠️ 检测到 ${esc(env.wechatProcess || '微信 4.x')}（不兼容）` : `✅ 已运行 ${esc(env.wechatProcess || '微信 3.9')}`)
            : '⚠️ 未检测到运行中的桌面微信（需 3.9.x）';
          envBox.innerHTML = `<div><b>微信并发通道检测：</b>${nodeBadge} · ${engineBadge} · ${wxBadge} · 独立网关 <code>${esc(r.health?.wsUrl || '')}</code></div>`;
        }
      }
    }
  } catch {}
}

async function saveWechatDualConfig({ silent = false, forceEnable = false } = {}) {
  const msgEl = document.getElementById('wxDualMsg');
  if (msgEl && !silent) { msgEl.textContent = '保存中…'; msgEl.className = 'meta'; }
  const enabledEl = document.getElementById('wxDualEnabled');
  const nextEnabled = forceEnable ? true : Boolean(enabledEl ? enabledEl.checked : true);
  if (enabledEl && forceEnable) enabledEl.checked = true;
  const payload = {
    enabled: nextEnabled,
    autoStart: Boolean(document.getElementById('wxDualAutoStart')?.checked),
    selfName: document.getElementById('wxDualSelfName')?.value?.trim() || '微信哈基米',
    ownerWechatId: document.getElementById('wxDualOwnerId')?.value?.trim() || '',
    watch: document.getElementById('wxDualWatch')?.value?.trim() || '',
  };
  const r = await api('/api/wechat/config', 'POST', { config: payload });
  if (r?.ok) {
    renderWechatDualPanel(r, { fillForm: true });
    if (msgEl && !silent) {
      msgEl.textContent = r.restarted
        ? '✅ 已保存并热重启微信通道使新参数生效'
        : (nextEnabled ? '✅ 微信并发通道配置已保存（不覆盖 QQ 配置）' : '⏹ 已保存并停用微信并发通道');
      msgEl.className = 'meta ok';
    }
    if (!silent) showConsoleToast(r.restarted ? '已保存并热重启微信通道' : '已保存微信并发通道配置');
    return true;
  }
  if (msgEl) {
    msgEl.textContent = '❌ ' + (r?.error || '保存失败');
    msgEl.className = 'meta err';
  }
  return false;
}

async function runWechatDualAction(action, triggerBtn) {
  const msgEl = document.getElementById('wxDualMsg');
  if (triggerBtn) triggerBtn.disabled = true;
  if (msgEl) {
    const labelMap = { start: '正在启动微信并发通道…', stop: '正在停止微信并发通道…', restart: '正在重启微信并发通道…', clear_logs: '清理日志中…' };
    msgEl.textContent = labelMap[action] || '执行中…';
    msgEl.className = 'meta';
  }
  try {
    if (action === 'start' || action === 'restart') {
      await saveWechatDualConfig({ silent: true, forceEnable: true });
    }
    const r = await api('/api/wechat/action', 'POST', { action });
    if (r?.ok) {
      renderWechatDualPanel(r, { fillForm: action === 'start' || action === 'restart' });
      const textMap = {
        start: '✅ 微信并发通道已在后台启动，正在扫描桌面微信会话…',
        stop: '⏹ 已停止微信并发通道进程（如需彻底停用请关闭上方总开关）',
        restart: '🔄 已重启微信并发通道',
        clear_logs: '🧹 已清空微信通道日志',
      };
      if (msgEl) { msgEl.textContent = textMap[action] || '✅ 已完成'; msgEl.className = 'meta ok'; }
      setTimeout(() => void loadWechatDualPanel({ fillForm: false }), 1800);
    } else if (msgEl) {
      msgEl.textContent = '❌ ' + (r?.error || '操作失败');
      msgEl.className = 'meta err';
    }
  } finally {
    if (triggerBtn) triggerBtn.disabled = false;
  }
}

document.getElementById('wxDualEnabled')?.addEventListener('change', () => void saveWechatDualConfig());
document.getElementById('wxDualGotoWhitelistBtn')?.addEventListener('click', () => {
  if (typeof window.openSessionsForWechatWhitelist === 'function') {
    window.openSessionsForWechatWhitelist();
  }
});

document.getElementById('wxDualSaveBtn')?.addEventListener('click', () => void saveWechatDualConfig());
document.getElementById('wxDualStartBtn')?.addEventListener('click', function () { void runWechatDualAction('start', this); });
document.getElementById('wxDualRestartBtn')?.addEventListener('click', function () { void runWechatDualAction('restart', this); });
document.getElementById('wxDualStopBtn')?.addEventListener('click', function () { void runWechatDualAction('stop', this); });
document.getElementById('wxDualRefreshBtn')?.addEventListener('click', () => void loadWechatDualPanel({ fillForm: false }));
document.getElementById('wxDualClearLogBtn')?.addEventListener('click', function () { void runWechatDualAction('clear_logs', this); });
document.getElementById('wxDualCopyWsBtn')?.addEventListener('click', async () => {
  const urlText = (document.getElementById('wxDualWsUrl')?.textContent || '').trim();
  if (!urlText) return;
  const ok = await copyTextWithFallback(urlText);
  if (ok) {
    showConsoleToast(`✅ 已复制微信反向 WS 接入地址：${urlText}`);
  } else {
    showConsoleToast('⚠️ 自动复制失败，请手动选中上方地址复制');
  }
});
document.getElementById('wxDualCheckEnvBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  const msgEl = document.getElementById('wxDualMsg');
  if (msgEl) { msgEl.textContent = '正在检测本机微信环境…'; msgEl.className = 'meta'; }
  try {
    await loadWechatDualPanel({ fillForm: false, probeEnv: true });
    if (msgEl) { msgEl.textContent = '已完成本机微信并发环境检测'; msgEl.className = 'meta ok'; }
  } finally {
    this.disabled = false;
  }
});

function buildWhaleFallbackUrls() {
  const scheme = ['http:', ''].join('//');
  const portNum = Number(obBridgePort) || 3120;
  const localHost = ['127', '0', '0', '1'].join('.');
  const dockerHost = ['host', 'docker', 'internal'].join('.');
  return {
    localUrl: `${scheme}${localHost}:${portNum}/webhook/wechat`,
    dockerUrl: `${scheme}${dockerHost}:${portNum}/webhook/wechat`,
  };
}

function collectWhaleManagedLauncherFormPayload() {
  return {
    installPath: String(document.getElementById('wxWhaleInstallPath')?.value || '').trim(),
    autoStart: Boolean(document.getElementById('wxWhaleAutoStart')?.checked),
    zeroFocusSend: document.getElementById('wxWhaleZeroFocus')
      ? Boolean(document.getElementById('wxWhaleZeroFocus').checked)
      : true,
  };
}

function renderWhaleWechatPanel(whale, { fillForm = false } = {}) {
  if (!whale || typeof whale !== 'object') return;
  const wCfg = whale.config || {};
  const eps = whale.endpoints || {};
  const lSt = whale.launcher || {};
  const mCfg = wCfg.managedLauncher || lSt.config || {};
  const fb = buildWhaleFallbackUrls();

  const localUrlEl = document.getElementById('wxWhaleLocalUrl');
  if (localUrlEl) localUrlEl.textContent = String(eps.localWebhookUrl || fb.localUrl);
  const dockerUrlEl = document.getElementById('wxWhaleDockerUrl');
  if (dockerUrlEl) {
    const preferredDocker = (wCfg.dedicatedPort >= 1024 && wCfg.dockerBindAll && eps.linuxDockerBridgeUrl)
      ? eps.linuxDockerBridgeUrl
      : (eps.dockerDesktopWebhookUrl || fb.dockerUrl);
    dockerUrlEl.textContent = String(preferredDocker);
  }

  const badgeEl = document.getElementById('wxWhaleStatusBadge');
  if (badgeEl) {
    if (whale.online) {
      const kind = whale.bridgeKind === 'linux-docker' ? 'Docker 桥在线' : 'Windows 4.x 桥在线';
      badgeEl.textContent = whale.account ? `${kind} (${whale.account})` : kind;
      badgeEl.className = 'pill g';
    } else if (lSt.running) {
      badgeEl.textContent = '托管桥运行中 · 等待心跳';
      badgeEl.className = 'pill y';
    } else if (wCfg.enabled) {
      badgeEl.textContent = '已启用 · 等待桥心跳';
      badgeEl.className = 'pill y';
    } else {
      badgeEl.textContent = '未启用';
      badgeEl.className = 'pill';
    }
  }

  const launchBadgeEl = document.getElementById('wxWhaleLauncherBadge');
  if (launchBadgeEl) {
    if (lSt.running) {
      const drvTag = lSt.activeDriverVersion ? ` · wechatauto ${lSt.activeDriverVersion}` : '';
      launchBadgeEl.textContent = `托管运行中 (PID ${lSt.pid || '?'}${drvTag})`;
      launchBadgeEl.className = 'pill g';
    } else if (lSt.lastError) {
      launchBadgeEl.textContent = '启动异常';
      launchBadgeEl.className = 'pill y';
    } else {
      launchBadgeEl.textContent = '未启动';
      launchBadgeEl.className = 'pill';
    }
  }

  const detectedInfoEl = document.getElementById('wxWhaleDetectedInfo');
  if (detectedInfoEl) {
    const det = whale.detected || lSt.detected || null;
    if (lSt.running) {
      const flv = lSt.activeFlavor === 'webrige' ? 'Webrige' : (lSt.activeFlavor === 'whale_girl' ? 'whale_girl' : (lSt.activeFlavor || '外部桥'));
      const drv = lSt.activeDriverVersion ? ` (wechatauto ${lSt.activeDriverVersion})` : '';
      const rootTxt = lSt.activeInstallRoot ? ` · 目录: ${lSt.activeInstallRoot}` : '';
      detectedInfoEl.textContent = `当前托管: ${flv}${drv}${rootTxt}`;
      detectedInfoEl.className = 'meta u-mt-6 ok';
    } else if (lSt.lastError) {
      detectedInfoEl.textContent = `托管启动异常: ${lSt.lastError}`;
      detectedInfoEl.className = 'meta u-mt-6 err';
    } else if (det && det.ok && det.preferred) {
      const p = det.preferred;
      const drv = p.driverVersion ? ` (wechatauto ${p.driverVersion})` : '';
      const extraCnt = Array.isArray(det.candidates) && det.candidates.length > 1 ? `（共识别到 ${det.candidates.length} 个候选目录，已自动优选高版本驱动）` : '';
      detectedInfoEl.textContent = `已识别本机 4.x 桥: ${p.label || p.flavor}${drv} · ${p.installRoot}${extraCnt}`;
      detectedInfoEl.className = 'meta u-mt-6 ok';
    } else if (det && det.ok === false) {
      detectedInfoEl.textContent = '未在默认目录扫描到 Webrige 或 whale_girl；请先安装任一软件，或在下方粘贴其安装目录路径。';
      detectedInfoEl.className = 'meta u-mt-6 err';
    }
  }

  if (Array.isArray(whale.logs)) {
    const logPre = document.getElementById('wxWhaleLauncherLogs');
    if (logPre) {
      if (whale.logs.length > 0) {
        logPre.textContent = whale.logs.map((l) => {
          const t = l.ts ? new Date(l.ts).toLocaleTimeString('zh-CN', { hour12: false }) : '';
          return `[${t}][${l.stream || 'out'}] ${l.text}`;
        }).join('\n');
        logPre.scrollTop = logPre.scrollHeight;
      } else {
        logPre.textContent = '暂无托管微信 4.x 桥日志（点击「一键托管启动 4.x 桥」后在此实时显示脱敏输出）。';
      }
    }
  }

  const tokenHintEl = document.getElementById('wxWhaleTokenHint');
  if (tokenHintEl) {
    if (wxWhalePlainTokenCache) {
      tokenHintEl.textContent = '已就绪：可直接点击右侧按钮复制令牌或一键复制启动命令。';
    } else if (wCfg.hasInboundToken && wCfg.inboundTokenPreview) {
      tokenHintEl.textContent = `当前已保存令牌：${wCfg.inboundTokenPreview}（如需查看完整明文可点「重新生成令牌」或填入自定义令牌保存）。`;
    } else {
      tokenHintEl.textContent = '独立于控制台管理令牌，首次勾选启用或一键托管启动时自动生成 40 位随机令牌。';
    }
  }

  const metaEl = document.getElementById('wxWhaleRuntimeMeta');
  if (metaEl) {
    const parts = [];
    if (whale.online) {
      parts.push(`心跳正常${whale.wechatPid ? ` (PID ${whale.wechatPid})` : ''}`);
    } else if (whale.lastHeartbeatAt > 0) {
      parts.push('心跳已超时离线');
    } else {
      parts.push('尚未收到外部桥心跳');
    }
    parts.push(`已映射 ${Number(whale.mappedGroups) || 0} 群 / ${Number(whale.mappedFriends) || 0} 好友`);
    if (whale.totalInbound > 0) {
      parts.push(`收 ${whale.totalInbound} / 回 ${whale.totalReplied}`);
    }
    const ob = whale.outbox || {};
    const pendingTotal = (Number(ob.pendingStickers) || 0)
      + (Number(ob.pendingAsyncTexts) || 0)
      + (Number(ob.pendingCare) || 0)
      + (Number(ob.pendingBridgeActions) || 0)
      + (Number(ob.pendingPat) || 0);
    if (pendingTotal > 0) {
      parts.push(`待投递动作 ${pendingTotal}`);
    }
    if (whale.dedicatedServer?.listening) {
      parts.push(`隔离端口 ${whale.dedicatedServer.host}:${whale.dedicatedServer.port}`);
    } else if (whale.dedicatedServer?.error) {
      parts.push(`隔离端口异常: ${whale.dedicatedServer.error}`);
    }
    metaEl.textContent = parts.join(' · ');
  }

  if (fillForm || !wxWhaleFormLoaded) {
    const firstLoad = !wxWhaleFormLoaded;
    wxWhaleFormLoaded = true;
    const enEl = document.getElementById('wxWhaleEnabled');
    if (enEl) enEl.checked = wCfg.enabled === true;
    const atEl = document.getElementById('wxWhaleRequireAt');
    if (atEl) atEl.checked = wCfg.groupRequireAt !== false;
    const bwEl = document.getElementById('wxWhaleBypassWl');
    if (bwEl) bwEl.checked = wCfg.bypassWhitelist === true;
    const dpEl = document.getElementById('wxWhaleDedicatedPort');
    if (dpEl) dpEl.value = wCfg.dedicatedPort > 0 ? String(wCfg.dedicatedPort) : '';
    const bindEl = document.getElementById('wxWhaleDockerBindAll');
    if (bindEl) bindEl.checked = wCfg.dockerBindAll === true;
    const instPathEl = document.getElementById('wxWhaleInstallPath');
    if (instPathEl && mCfg.installPath !== undefined) instPathEl.value = String(mCfg.installPath || '');
    const autoEl = document.getElementById('wxWhaleAutoStart');
    if (autoEl) autoEl.checked = mCfg.autoStart === true;
    const zfEl = document.getElementById('wxWhaleZeroFocus');
    if (zfEl) zfEl.checked = mCfg.zeroFocusSend !== false;
    if (firstLoad && (wCfg.enabled || whale.online || lSt.running || mCfg.autoStart)) {
      const det = document.getElementById('wxWhaleBridgeDetails');
      if (det) det.open = true;
    }
  }
}

async function refreshWhaleWechatStatus({ probeInstalls = false, logs = true } = {}) {
  try {
    const qs = `?probeInstalls=${probeInstalls ? '1' : '0'}&logs=${logs ? '1' : '0'}`;
    const r = await api('/api/wechat/whale/status' + qs);
    if (r?.ok) renderWhaleWechatPanel(r, { fillForm: false });
  } catch {}
}

async function runWhaleManagedLauncherAction(action, triggerBtn) {
  const msgEl = document.getElementById('wxWhaleMsg');
  if (triggerBtn) triggerBtn.disabled = true;
  if (msgEl) {
    const progressMap = {
      start: '正在托管启动微信 4.x 桥进程…',
      restart: '正在重启微信 4.x 桥进程…',
      stop: '正在停止托管微信 4.x 桥进程…',
      clear_logs: '正在清空日志…',
    };
    msgEl.textContent = progressMap[action] || '执行中…';
    msgEl.className = 'meta';
  }
  try {
    const managedLauncher = collectWhaleManagedLauncherFormPayload();
    const r = await api('/api/wechat/whale/launcher/action', 'POST', {
      action,
      installPath: managedLauncher.installPath,
      managedLauncher,
    });
    if (r?.generatedToken) {
      wxWhalePlainTokenCache = String(r.generatedToken);
      const tokInput = document.getElementById('wxWhaleTokenInput');
      if (tokInput) tokInput.value = wxWhalePlainTokenCache;
    }
    if (r?.ok) {
      renderWhaleWechatPanel(r, { fillForm: action === 'start' || action === 'restart' });
      if (action === 'start' || action === 'restart') {
        const logDet = document.getElementById('wxWhaleLauncherLogDetails');
        if (logDet) logDet.open = true;
      }
      const doneMap = {
        start: '已在后台隔离拉起外部微信 4.x 桥进程',
        restart: '已重启外部微信 4.x 桥进程',
        stop: '已停止托管的微信 4.x 桥进程',
        clear_logs: '已清空托管微信 4.x 桥日志',
      };
      const doneTxt = doneMap[action] || '操作已完成';
      if (msgEl) { msgEl.textContent = doneTxt; msgEl.className = 'meta ok'; }
      showConsoleToast(doneTxt);
      setTimeout(() => void refreshWhaleWechatStatus({ probeInstalls: false, logs: true }), 1600);
    } else {
      if (r && typeof r === 'object') renderWhaleWechatPanel(r, { fillForm: false });
      const errTxt = r?.error || '托管启动器操作失败';
      if (msgEl) { msgEl.textContent = errTxt; msgEl.className = 'meta err'; }
      showConsoleToast(errTxt);
    }
  } catch (err) {
    const errTxt = err?.message ?? String(err);
    if (msgEl) { msgEl.textContent = errTxt; msgEl.className = 'meta err'; }
    showConsoleToast(errTxt);
  } finally {
    if (triggerBtn) triggerBtn.disabled = false;
  }
}

async function saveWhaleWechatConfig({ regenerateToken = false } = {}) {
  const msgEl = document.getElementById('wxWhaleMsg');
  if (msgEl) { msgEl.textContent = regenerateToken ? '正在重新生成令牌…' : '保存中…'; msgEl.className = 'meta'; }
  const tokInput = document.getElementById('wxWhaleTokenInput');
  const typedToken = String(tokInput?.value || '').trim();
  const rawPort = String(document.getElementById('wxWhaleDedicatedPort')?.value || '').trim();
  const payload = {
    enabled: regenerateToken ? true : Boolean(document.getElementById('wxWhaleEnabled')?.checked),
    groupRequireAt: Boolean(document.getElementById('wxWhaleRequireAt')?.checked),
    bypassWhitelist: Boolean(document.getElementById('wxWhaleBypassWl')?.checked),
    dedicatedPort: rawPort ? Number(rawPort) : 0,
    dockerBindAll: Boolean(document.getElementById('wxWhaleDockerBindAll')?.checked),
    managedLauncher: collectWhaleManagedLauncherFormPayload(),
    regenerateToken: Boolean(regenerateToken),
  };
  if (!regenerateToken && typedToken) {
    payload.inboundToken = typedToken;
  }
  const r = await api('/api/wechat/whale/config', 'POST', payload);
  if (r?.ok) {
    if (r.generatedToken) {
      wxWhalePlainTokenCache = String(r.generatedToken);
      if (tokInput) tokInput.value = wxWhalePlainTokenCache;
    } else if (typedToken) {
      wxWhalePlainTokenCache = typedToken;
    }
    renderWhaleWechatPanel(r, { fillForm: true });
    if (msgEl) {
      msgEl.textContent = r.generatedToken ? '已保存并生成新桥接令牌' : '微信 4.x 兼容网关配置已保存';
      msgEl.className = 'meta ok';
    }
    showConsoleToast(r.generatedToken ? '已生成并保存微信 4.x 桥接令牌' : '已保存微信 4.x 兼容网关配置');
    void loadWechatDualPanel({ fillForm: false });
    return;
  }
  if (msgEl) {
    msgEl.textContent = r?.error || '保存失败';
    msgEl.className = 'meta err';
  }
}

function currentWhaleTokenForCopy() {
  const typed = String(document.getElementById('wxWhaleTokenInput')?.value || '').trim();
  return typed || wxWhalePlainTokenCache || '';
}

document.getElementById('wxWhaleDetectBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  const infoEl = document.getElementById('wxWhaleDetectedInfo');
  const pathInput = document.getElementById('wxWhaleInstallPath');
  const customPath = String(pathInput?.value || '').trim();
  if (infoEl) {
    infoEl.textContent = '正在扫描本机 Webrige / whale_girl 安装目录与驱动版本…';
    infoEl.className = 'meta u-mt-6';
  }
  try {
    const qs = customPath ? `?path=${encodeURIComponent(customPath)}` : '';
    const r = await api('/api/wechat/whale/launcher/detect' + qs);
    if (r?.ok) {
      renderWhaleWechatPanel(r, { fillForm: false });
      const pref = r.detected?.preferred;
      if (pref && pathInput && !customPath) {
        pathInput.value = String(pref.installRoot || '');
      }
      if (pref) {
        showConsoleToast(`已识别 ${pref.label || pref.flavor}${pref.driverVersion ? ` (wechatauto ${pref.driverVersion})` : ''}`);
      } else {
        showConsoleToast('未扫描到 Webrige 或 whale_girl 安装目录');
      }
    } else if (infoEl) {
      infoEl.textContent = r?.error || '扫描失败';
      infoEl.className = 'meta u-mt-6 err';
    }
  } catch (err) {
    if (infoEl) {
      infoEl.textContent = err?.message ?? String(err);
      infoEl.className = 'meta u-mt-6 err';
    }
  } finally {
    this.disabled = false;
  }
});
document.getElementById('wxWhaleLaunchStartBtn')?.addEventListener('click', function () { void runWhaleManagedLauncherAction('start', this); });
document.getElementById('wxWhaleLaunchRestartBtn')?.addEventListener('click', function () { void runWhaleManagedLauncherAction('restart', this); });
document.getElementById('wxWhaleLaunchStopBtn')?.addEventListener('click', function () { void runWhaleManagedLauncherAction('stop', this); });
document.getElementById('wxWhaleLaunchClearLogBtn')?.addEventListener('click', function () { void runWhaleManagedLauncherAction('clear_logs', this); });
document.getElementById('wxWhaleLaunchRefreshLogBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  try {
    await refreshWhaleWechatStatus({ probeInstalls: true, logs: true });
    showConsoleToast('已刷新微信 4.x 托管桥状态与日志');
  } finally {
    this.disabled = false;
  }
});
document.getElementById('wxWhaleSaveBtn')?.addEventListener('click', () => void saveWhaleWechatConfig({ regenerateToken: false }));
document.getElementById('wxWhaleRegenTokenBtn')?.addEventListener('click', () => void saveWhaleWechatConfig({ regenerateToken: true }));
document.getElementById('wxWhaleToggleTokenBtn')?.addEventListener('click', function () {
  const inp = document.getElementById('wxWhaleTokenInput');
  if (!inp) return;
  const nextType = inp.type === 'password' ? 'text' : 'password';
  inp.type = nextType;
  this.textContent = nextType === 'password' ? '显示' : '隐藏';
});
document.getElementById('wxWhaleCopyTokenBtn')?.addEventListener('click', async () => {
  const tok = currentWhaleTokenForCopy();
  if (!tok) {
    showConsoleToast('当前令牌已脱敏隐藏，可点击「重新生成令牌」获取新明文令牌');
    return;
  }
  const ok = await copyTextWithFallback(tok);
  showConsoleToast(ok ? '已复制 WHALE_BOT_TOKEN 桥接鉴权令牌' : '自动复制失败，请点击「显示」后手动复制');
});
document.getElementById('wxWhaleCopyLocalBtn')?.addEventListener('click', async () => {
  const u = (document.getElementById('wxWhaleLocalUrl')?.textContent || '').trim();
  if (!u) return;
  const ok = await copyTextWithFallback(u);
  showConsoleToast(ok ? `已复制本机 WHALE_BOT_URL：${u}` : '自动复制失败，请手动选中地址复制');
});
document.getElementById('wxWhaleCopyDockerBtn')?.addEventListener('click', async () => {
  const u = (document.getElementById('wxWhaleDockerUrl')?.textContent || '').trim();
  if (!u) return;
  const ok = await copyTextWithFallback(u);
  showConsoleToast(ok ? `已复制 Docker 容器 WHALE_BOT_URL：${u}` : '自动复制失败，请手动选中地址复制');
});
document.getElementById('wxWhaleCopyPsCmdBtn')?.addEventListener('click', async () => {
  const u = (document.getElementById('wxWhaleLocalUrl')?.textContent || '').trim();
  const tok = currentWhaleTokenForCopy() || '<填入你的WHALE_BOT_TOKEN>';
  const cmd = `$env:WHALE_BOT_URL="${u}"; $env:WHALE_BOT_TOKEN="${tok}"; python -m bridge`;
  const ok = await copyTextWithFallback(cmd);
  showConsoleToast(ok ? '已复制 Windows PowerShell 微信 4.x 桥启动命令' : '复制失败，请手动复制地址与令牌');
});
document.getElementById('wxWhaleCopyDockerEnvBtn')?.addEventListener('click', async () => {
  const u = (document.getElementById('wxWhaleDockerUrl')?.textContent || '').trim();
  const tok = currentWhaleTokenForCopy() || '<填入你的WHALE_BOT_TOKEN>';
  const snippet = `-e WHALE_BOT_URL="${u}" -e WHALE_BOT_TOKEN="${tok}"`;
  const ok = await copyTextWithFallback(snippet);
  showConsoleToast(ok ? '已复制 Docker 容器桥环境变量参数' : '复制失败，请手动复制地址与令牌');
});
document.getElementById('wxWhaleSyncContactsBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  const msgEl = document.getElementById('wxWhaleMsg');
  try {
    const r = await api('/api/wechat/whale/refresh-contacts', 'POST', {});
    if (r?.ok) {
      renderWhaleWechatPanel(r, { fillForm: false });
      if (msgEl) {
        msgEl.textContent = '已下发联系人同步指令，将在外部桥下次心跳（约 20 秒内）拉取';
        msgEl.className = 'meta ok';
      }
      showConsoleToast('已排队微信 4.x 联系人同步指令');
    } else if (msgEl) {
      msgEl.textContent = r?.error || '下发同步指令失败';
      msgEl.className = 'meta err';
    }
  } finally {
    this.disabled = false;
  }
});
