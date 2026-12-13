// 沙箱安全存储垫片（兼容 MCP App 不透明 Origin 下禁用 localStorage 的严格沙箱环境）
const __memStorage = new Map();
function safeStorageGet(k) {
  try { return window.localStorage.getItem(k); } catch (_) { return __memStorage.has(k) ? __memStorage.get(k) : null; }
}
function safeStorageSet(k, v) {
  const s = String(v ?? '');
  __memStorage.set(k, s);
  try { window.localStorage.setItem(k, s); } catch (_) {}
}
function safeStorageRemove(k) {
  __memStorage.delete(k);
  try { window.localStorage.removeItem(k); } catch (_) {}
}

(function () {
  // 仅在非客户端 Sidecar / MCP App 的独立浏览器模式下，才将 URL 上的 ?token= 作为 consoleToken 存入并清理 URL；
  // 客户端内嵌模式下 URL 上的 ?token= 是宿主网关令牌（ANTIGRAVITY_SIDECAR_UI_TOKEN），绝不能覆盖 consoleToken 或抹掉！
  if ((window.__CAT_SIDECAR__ && window.__CAT_SIDECAR__.embedded) || window.__CAT_MCP_APP__) return;
  const qs = new URLSearchParams(location.search);
  const token = qs.get('token');
  if (token) {
    safeStorageSet('consoleToken', token);
    safeStorageSet('qq_bridge_console_token', token);
    try { history.replaceState({}, '', location.pathname + location.hash); } catch (_) {}
  }
})();

// 内嵌异步模态对话框（兼容 Antigravity 客户端 Webview 沙箱，替代原生被禁用的 confirm/prompt/alert）
function ensureCatModalDom() {
  let backdrop = document.getElementById('catModalBackdrop');
  if (backdrop) return backdrop;
  backdrop = document.createElement('div');
  backdrop.id = 'catModalBackdrop';
  backdrop.className = 'cat-modal-backdrop';
  backdrop.hidden = true;
  backdrop.innerHTML = `
    <div class="cat-modal-card" role="dialog" aria-modal="true">
      <div class="cat-modal-title" id="catModalTitle"></div>
      <div id="catModalInputWrap" hidden>
        <input type="text" id="catModalInput" style="width:100%" autocomplete="off">
      </div>
      <div class="cat-modal-actions">
        <button type="button" id="catModalCancelBtn">取消</button>
        <button type="button" class="primary" id="catModalOkBtn">确定</button>
      </div>
    </div>`;
  document.body.appendChild(backdrop);
  return backdrop;
}

let __catModalCloseTimer = null;
function showCatDialog({ message, mode = 'confirm', defaultValue = '' }) {
  return new Promise((resolve) => {
    const backdrop = ensureCatModalDom();
    if (__catModalCloseTimer) {
      clearTimeout(__catModalCloseTimer);
      __catModalCloseTimer = null;
    }
    backdrop.classList.remove('is-closing');
    const titleEl = document.getElementById('catModalTitle');
    const wrapEl = document.getElementById('catModalInputWrap');
    const inputEl = document.getElementById('catModalInput');
    const cancelBtn = document.getElementById('catModalCancelBtn');
    const okBtn = document.getElementById('catModalOkBtn');

    titleEl.textContent = String(message ?? '');
    wrapEl.hidden = mode !== 'prompt';
    cancelBtn.hidden = mode === 'alert';
    if (mode === 'prompt') {
      inputEl.value = String(defaultValue ?? '');
    }
    backdrop.hidden = false;

    let settled = false;
    const onDocKeyDown = (ev) => {
      if (settled) return;
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        if (mode === 'alert') okBtn.click();
        else cancelBtn.click();
      } else if (ev.key === 'Enter' && mode !== 'prompt' && document.activeElement !== cancelBtn) {
        ev.preventDefault();
        okBtn.click();
      }
    };
    document.addEventListener('keydown', onDocKeyDown, true);

    const cleanup = (result) => {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onDocKeyDown, true);
      okBtn.onclick = null;
      cancelBtn.onclick = null;
      backdrop.onclick = null;
      inputEl.onkeydown = null;
      const reduced = document.documentElement?.classList?.contains('spring-reduced-motion');
      if (reduced) {
        backdrop.hidden = true;
      } else {
        backdrop.classList.add('is-closing');
        __catModalCloseTimer = setTimeout(() => {
          backdrop.classList.remove('is-closing');
          backdrop.hidden = true;
          __catModalCloseTimer = null;
        }, 150);
      }
      resolve(result);
    };

    okBtn.onclick = () => cleanup(mode === 'prompt' ? inputEl.value : true);
    cancelBtn.onclick = () => cleanup(mode === 'prompt' ? null : false);
    backdrop.onclick = (ev) => {
      if (ev.target === backdrop && mode !== 'alert') cancelBtn.click();
    };
    inputEl.onkeydown = (ev) => {
      if (ev.key === 'Enter') { ev.preventDefault(); okBtn.click(); }
      else if (ev.key === 'Escape') { ev.preventDefault(); cancelBtn.click(); }
    };
    setTimeout(() => {
      if (mode === 'prompt') { inputEl.focus(); inputEl.select(); }
      else okBtn.focus();
    }, 10);
  });
}

function uiConfirm(message) { return showCatDialog({ message, mode: 'confirm' }); }
function uiPrompt(message, defaultValue = '') { return showCatDialog({ message, mode: 'prompt', defaultValue }); }
function uiAlert(message) {
  if (typeof showConsoleToast === 'function') {
    showConsoleToast(String(message ?? ''));
    return Promise.resolve(true);
  }
  return showCatDialog({ message, mode: 'alert' });
}

function getMcpFrontendTimeoutMs(relPath) {
  if (relPath.startsWith('api/system/update-apply')) return 305_000;
  if (relPath.startsWith('api/system/update-check') || relPath.includes('codex-generate-image')) return 125_000;
  if (relPath === 'api/status') return 6_500;
  return 34_000;
}

async function api(path, method, body, _retried = 0) {
  if (method && typeof method === 'object' && !Array.isArray(method)) {
    const rawOpts = method;
    const rawBody = rawOpts.body;
    method = rawOpts.method || 'GET';
    if (body === undefined && rawBody !== undefined) {
      if (typeof rawBody === 'string') {
        try { body = JSON.parse(rawBody); } catch { body = rawBody; }
      } else {
        body = rawBody;
      }
    }
  }
  const relPath = String(path || '').startsWith('/') ? String(path).replace(/^\/+/, '') : String(path || '');
  // 通道 1：官方 MCP App JSON-RPC 桥接（左侧主栏全屏视图 / Aux Pane MCP 视图，零端口依赖、无视 CSP）
  if (window.__CAT_MCP_APP__ && typeof window.__catMcpApiCall === 'function') {
    const timeoutMs = getMcpFrontendTimeoutMs(relPath);
    let rpcRes;
    try {
      rpcRes = await new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          const tErr = new Error('客户端内嵌通道未响应，请点击右上角 🌐 在浏览器打开');
          tErr.isMcpChannelError = true;
          reject(tErr);
        }, timeoutMs);
        Promise.resolve(window.__catMcpApiCall(relPath, method || 'GET', body)).then(
          (val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(val);
          },
          (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(err);
          },
        );
      });
    } catch (mcpErr) {
      if (mcpErr && typeof mcpErr === 'object') mcpErr.isMcpChannelError = true;
      throw mcpErr;
    }
    if (!rpcRes) {
      const emptyErr = new Error('客户端内嵌通道未响应，请点击右上角 🌐 在浏览器打开');
      emptyErr.isMcpChannelError = true;
      throw emptyErr;
    }
    if (rpcRes.json !== undefined) {
      if (rpcRes.ok === false && Number(rpcRes.status) >= 502 && relPath === 'api/status') {
        throw new Error(rpcRes.json?.error || '连接本地桥接服务失败');
      }
      return rpcRes.json;
    }
    if (rpcRes.ok === false) {
      const failErr = new Error(rpcRes.error || '客户端内嵌通道未响应，请点击右上角 🌐 在浏览器打开');
      failErr.isMcpChannelError = true;
      throw failErr;
    }
    return rpcRes;
  }

  const headers = body ? {'content-type':'application/json'} : {};
  const sidecarBoot = window.__CAT_SIDECAR__ || null;
  const token = (sidecarBoot && sidecarBoot.consoleToken) || safeStorageGet('consoleToken') || safeStorageGet('qq_bridge_console_token');
  if (token) headers['x-console-token'] = token;
  if (sidecarBoot && sidecarBoot.sidecarToken) headers['x-sidecar-token'] = sidecarBoot.sidecarToken;
  const fetchFn = (window.sidecar && typeof window.sidecar.fetch === 'function')
    ? window.sidecar.fetch.bind(window.sidecar)
    : window.fetch.bind(window);
  let res;
  try {
    res = await fetchFn(relPath, { method: method || 'GET', headers, body: body ? JSON.stringify(body) : undefined });
  } catch (netErr) {
    // 若客户端 Sidecar Gateway 因后台重启更换了随机端口，自动回退直连固定本地桥接端口（默认 3120）
    if (sidecarBoot && sidecarBoot.bridgePort && token) {
      res = await window.fetch(`http://127.0.0.1:${sidecarBoot.bridgePort}/${relPath}`, {
        method: method || 'GET',
        headers,
        body: body ? JSON.stringify(body) : undefined,
      });
    } else {
      throw netErr;
    }
  }
  if (res.status === 401) {
    if (_retried >= 2) {
      safeStorageRemove('consoleToken');
      safeStorageRemove('qq_bridge_console_token');
      throw new Error('未授权');
    }
    const t = await uiPrompt('请输入控制台访问令牌：', '');
    if (t) {
      const cleanT = t.trim();
      safeStorageSet('consoleToken', cleanT);
      safeStorageSet('qq_bridge_console_token', cleanT);
      return api(path, method, body, _retried + 1);
    }
    safeStorageRemove('consoleToken');
    safeStorageRemove('qq_bridge_console_token');
    throw new Error('未授权');
  }
  const textBody = await res.text();
  try {
    return textBody ? JSON.parse(textBody) : { ok: res.ok };
  } catch {
    return { ok: false, error: `HTTP ${res.status}: ${textBody.slice(0, 160)}` };
  }
}
var currentConsolePage = 'overview';
var usageIsFlatPricing = false;
var obLoadedGroupsMeta = new Map();
var obLoadedFriendsMeta = new Map();
var wlSavedState = { ownerQQ: '', groups: new Set(), privates: new Set(), loaded: false };
var wlDraftDirty = false;
var wlContactsAutoFetched = false;
var cgFormInitialized = false;
var smCurrentFilter = 'all';
var smFormInitialized = false;
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
// 上游静默时长的人话渲染：只用于 OneBot 网关 健康提示（秒 / 分钟 / 小时）。
function fmtAgoMs(ms) {
  if (ms === null || ms === undefined || ms === '') return '未知';
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '未知';
  if (n < 1000) return '刚刚';
  if (n < 60_000) return Math.round(n / 1000) + ' 秒';
  if (n < 3_600_000) return Math.round(n / 60_000) + ' 分钟';
  if (n < 86_400_000) return Math.round(n / 3_600_000) + ' 小时';
  return Math.round(n / 86_400_000) + ' 天';
}
// OneBot 网关 上游健康：控制台是唯一的可视化出口（桥接侧只有日志）。
// 旧版桥接的 /api/status 没有 onebot 字段，一律当「未知」处理，不抛错。
function renderOnebotHealth(sl) {
  const el = document.getElementById('onebotWarn');
  const strong = document.getElementById('metricOnebot');
  const hint = document.getElementById('metricOnebotHint');
  const navBadge = document.getElementById('navOnebotBadge');
  if (!el || !strong || !hint) return;
  if (!sl || typeof sl !== 'object') {
    el.style.display = 'none';
    strong.textContent = '未知';
    strong.className = '';
    hint.textContent = '点击配置 OneBot 接入 ↗';
    return;
  }
  const degraded = sl.degraded === true;
  const connected = sl.connected === true;
  const ago = sl.lastPacketAgoMs;
  const receiving = Number.isFinite(ago);
  const implName = sl.implementation?.app_name ? `${sl.implementation.app_name}${sl.implementation.app_version ? ' ' + sl.implementation.app_version : ''}` : (sl.mode === 'ws-reverse' ? '反向 WS' : 'OneBot v11');
  const selfName = sl.self?.nickname ? `${sl.self.nickname} (${sl.self.user_id || ''})` : (sl.self?.user_id ? `QQ ${sl.self.user_id}` : '');
  if (navBadge) {
    navBadge.textContent = connected ? '已连' : '待配';
  }
  if (degraded) {
    strong.textContent = '状态告警';
    strong.className = 'err';
    hint.textContent = sl.hint || '已连接但状态异常，点击排查 ↗';
  } else if (!connected) {
    strong.textContent = '等待接入';
    strong.className = 'err';
    hint.textContent = sl.mode === 'ws-reverse' ? '等待机器人连入反向 WS · 点击配置 ↗' : '尚未连上 OneBot · 点击配置 ↗';
  } else {
    strong.textContent = selfName ? `在线 · ${sl.self.nickname || sl.self.user_id}` : '已连接';
    strong.className = 'ok';
    hint.textContent = [implName, receiving ? fmtAgoMs(ago) + '前活跃' : '连接正常'].filter(Boolean).join(' · ');
  }
  if (!degraded) { el.style.display = 'none'; return; }
  document.getElementById('onebotWarnHint').textContent = sl.hint || 'OneBot 连接存在告警。';
  document.getElementById('onebotWarnPkt').textContent = (receiving ? fmtAgoMs(ago) + '前' : '尚未收到') + (sl.lastPacketKind ? '（' + sl.lastPacketKind + '）' : '');
  document.getElementById('onebotWarnGood').textContent = sl.good === false ? '异常 (good=false)' : '静默超时';
  el.style.display = '';
}

let __initialUiAssetVer = '';
let __uiReloadScheduled = false;
let __uiStaleBannerShown = false;

function showUiStaleBanner() {
  if (__uiStaleBannerShown || !document.body) return;
  __uiStaleBannerShown = true;
  if (document.getElementById('catUiStaleBanner')) return;
  const bar = document.createElement('div');
  bar.id = 'catUiStaleBanner';
  bar.setAttribute('role', 'status');
  bar.style.cssText = 'position:sticky;top:0;z-index:9999;display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:10px 14px;background:linear-gradient(90deg,#1d4ed8,#4f46e5);color:#fff;font-size:12.5px;box-shadow:0 4px 16px rgba(0,0,0,.28)';
  const msg = document.createElement('span');
  msg.textContent = typeof window.__catMcpReloadInPlace === 'function'
    ? '控制台前端代码已更新，当前标签页仍运行旧版缓存；可点击右侧「原地加载新版」直接刷新界面，或重开控制台标签页。'
    : '控制台前端代码已更新，当前标签页仍运行旧版缓存；请关闭并重开左侧栏「AGY哈基米控制台」标签页（或点右侧在浏览器打开新版）。';
  const actions = document.createElement('div');
  actions.style.cssText = 'display:inline-flex;gap:8px;align-items:center;flex-wrap:wrap';
  if (typeof window.__catMcpReloadInPlace === 'function') {
    const reloadBtn = document.createElement('button');
    reloadBtn.type = 'button';
    reloadBtn.id = 'catUiReloadInPlaceBtn';
    reloadBtn.className = 'small';
    reloadBtn.style.cssText = 'background:#fff;color:#1e293b;border:0;font-weight:600';
    reloadBtn.textContent = '原地加载新版';
    reloadBtn.addEventListener('click', async () => {
      reloadBtn.disabled = true;
      reloadBtn.textContent = '正在热载新版…';
      try {
        await window.__catMcpReloadInPlace();
      } catch (err) {
        reloadBtn.disabled = false;
        reloadBtn.textContent = '原地加载新版';
        if (typeof showConsoleToast === 'function') {
          showConsoleToast('原地加载失败，请关闭并重开左侧「AGY哈基米控制台」标签页：' + (err?.message ?? err));
        }
      }
    });
    actions.appendChild(reloadBtn);
  }
  if (typeof window.__catMcpOpenBrowser === 'function') {
    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'small';
    openBtn.style.cssText = typeof window.__catMcpReloadInPlace === 'function'
      ? 'background:rgba(255,255,255,.2);color:#fff;border:1px solid rgba(255,255,255,.4);font-weight:600'
      : 'background:#fff;color:#1e293b;border:0;font-weight:600';
    openBtn.textContent = '在浏览器打开新版';
    openBtn.addEventListener('click', () => {
      const topBtn = document.getElementById('openExternalBrowser');
      if (topBtn && typeof topBtn.click === 'function') {
        topBtn.click();
        return;
      }
      Promise.resolve(window.__catMcpOpenBrowser()).then((res) => {
        if (res && res.ok === false && typeof showConsoleToast === 'function') {
          showConsoleToast('⚠️ ' + (res.error || '打开浏览器失败'));
        }
      }).catch((err) => {
        if (typeof showConsoleToast === 'function') showConsoleToast('⚠️ 打开浏览器失败：' + (err?.message ?? err));
      });
    });
    actions.appendChild(openBtn);
  }
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'small';
  closeBtn.style.cssText = 'background:rgba(255,255,255,.18);color:#fff;border:1px solid rgba(255,255,255,.35)';
  closeBtn.textContent = '知道了';
  closeBtn.addEventListener('click', () => bar.remove());
  actions.appendChild(closeBtn);
  bar.append(msg, actions);
  document.body.prepend(bar);
}

function checkConsoleUiFreshness(serverVer, serverPluginVer) {
  const nextVer = String(serverVer || '').trim();
  const nextPkgVer = String(serverPluginVer || '').trim();
  const bootPkgVer = typeof window.__BOOT_PLUGIN_VERSION__ === 'string' ? window.__BOOT_PLUGIN_VERSION__.trim() : '';
  const pkgMismatch = Boolean(bootPkgVer && nextPkgVer && bootPkgVer !== nextPkgVer);
  if (!nextVer && !pkgMismatch) return;
  if (!__initialUiAssetVer && nextVer) {
    __initialUiAssetVer = nextVer;
    if (!pkgMismatch) return;
  }
  if (!pkgMismatch && nextVer === __initialUiAssetVer) return;
  if (window.__CAT_MCP_APP__) {
    const reloadKey = `${nextPkgVer}:${nextVer}`;
    if (!__uiReloadScheduled && typeof window.__catMcpReloadInPlace === 'function' && window.__catMcpAutoReloadTried !== reloadKey) {
      __uiReloadScheduled = true;
      window.__catMcpAutoReloadTried = reloadKey;
      window.__catMcpReloadInPlace().catch(() => {
        __uiReloadScheduled = false;
        showUiStaleBanner();
      });
      return;
    }
    showUiStaleBanner();
    return;
  }
  if (__uiReloadScheduled) return;
  __uiReloadScheduled = true;
  if (typeof showConsoleToast === 'function') {
    showConsoleToast('✨ 检测到控制台前端已更新，正在加载新版界面…');
  }
  setTimeout(() => {
    try {
      window.location.reload();
    } catch {
      showUiStaleBanner();
    }
  }, 600);
}

async function refresh() {
  try {
    const s = await api('/api/status');
    if (!s || s.ok === false) {
      throw new Error(s?.error || '桥接状态获取失败');
    }
    checkConsoleUiFreshness(s?.uiAssetVer, s?.pluginVersion?.version);
    document.querySelectorAll('#modeRow button').forEach(b => (b.classList.toggle('active', b.dataset.mode === s.mode), b.setAttribute('aria-pressed', String(b.dataset.mode === s.mode))));
    document.getElementById('roleText').textContent = s.role || '无';
    document.getElementById('roleModeText').textContent = s.roleMode === 'silent' ? '静默' : '正常';
    const modeLabel = s.mode === 'reserved' ? '一代仿真模式' : s.mode === 'reserved2' ? '发言模式' : s.mode === 'closed-agent' ? '封闭 Agent' : '聊天模式';
    updateOverview(s, modeLabel);
    if (typeof window.notifyOnebotLiveConnected === 'function') {
      window.notifyOnebotLiveConnected(Boolean(s?.onebot?.connected));
    }
    document.getElementById('activity').textContent = s.activity || '（空）';
    const presetSel = document.getElementById('closedPreset');
    if (presetSel && document.activeElement !== presetSel) presetSel.value = s.closedAgentPreset || '';
  } catch (e) {
    const isMcpTimeout = Boolean(window.__CAT_MCP_APP__ && (e?.isMcpChannelError || /内嵌|MCP|握手超时/i.test(String(e?.message || ''))));
    document.getElementById('statusText').textContent = isMcpTimeout
      ? '内嵌通道未响应 · 请点右上角 🌐 在浏览器打开'
      : '连接中断 · 请检查桥接服务';
    setConnectionError(e);
  }
}

async function refreshPresets() {
  try {
    const r = await api('/api/presets');
    const sel = document.getElementById('closedPreset');
    sel.innerHTML = '';
    // 空值 = 使用引擎默认预设
    const defOpt = document.createElement('option');
    defOpt.value = '';
    defOpt.textContent = '（引擎默认预设）';
    sel.appendChild(defOpt);
    for (const p of r.presets) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.id + (p.trust === 'user' ? '（用户）' : '');
      sel.appendChild(opt);
    }
    refresh();
  } catch {}
}

async function saveMode(mode) {
  // 默认预设留空交由桥接自动匹配；
  // 留空表示使用桥接内置标准预设。
  const preset = document.getElementById('closedPreset').value || '';
  const r = await api('/api/mode', 'POST', { mode, closedAgentPreset: preset });
  if (r.ok) {
    refresh();
    // 同步模式状态至本地持久化配置。
    // 不提示的话用户只会看到「刚切过去又自己变回来了」，无从判断原因。
    if (r.dshSynced === false) {
      uiAlert('模式已写入本地，但推理引擎尚未就绪，请检查引擎连接状态与桥接日志。');
    }
  } else {
    uiAlert(r.error || '切换失败');
  }
  return r;
}

