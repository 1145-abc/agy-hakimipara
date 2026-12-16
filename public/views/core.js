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
    const returnFocusEl = (typeof document !== 'undefined' && document.activeElement && document.activeElement !== document.body)
      ? document.activeElement
      : null;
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
      if (ev.key === 'Tab') {
        const focusList = [
          mode === 'prompt' ? inputEl : null,
          mode !== 'alert' ? cancelBtn : null,
          okBtn,
        ].filter((el) => el && !el.hidden && !el.disabled);
        if (focusList.length > 0) {
          const first = focusList[0];
          const last = focusList[focusList.length - 1];
          if (ev.shiftKey && (document.activeElement === first || !backdrop.contains?.(document.activeElement))) {
            ev.preventDefault();
            last.focus();
          } else if (!ev.shiftKey && (document.activeElement === last || !backdrop.contains?.(document.activeElement))) {
            ev.preventDefault();
            first.focus();
          }
        }
        return;
      }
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

    const restoreCallerFocus = () => {
      if (returnFocusEl && returnFocusEl.isConnected && typeof returnFocusEl.focus === 'function') {
        try { returnFocusEl.focus({ preventScroll: true }); } catch { returnFocusEl.focus(); }
      }
    };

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
        restoreCallerFocus();
      } else {
        backdrop.classList.add('is-closing');
        __catModalCloseTimer = setTimeout(() => {
          backdrop.classList.remove('is-closing');
          backdrop.hidden = true;
          __catModalCloseTimer = null;
          restoreCallerFocus();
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

/**
 * 签名短路 + 滚动锚点保留的增量 HTML 更新器：
 * - 当渲染出的 HTML 字符串与上一次一致且节点树未被外部清空时直接短路返回 false，实现零 DOM 抖动；
 * - 有变更时保留容器自身的 scrollTop / scrollLeft，返回 true 供调用方按需补绑事件。
 */
function patchHtmlIfChanged(el, nextHtml) {
  if (!el) return false;
  const html = String(nextHtml ?? '');
  const hasDom = html === '' ? el.childNodes.length === 0 : el.childNodes.length > 0;
  if (el.__appleHtmlSig === html && hasDom) return false;
  const prevTop = el.scrollTop;
  const prevLeft = el.scrollLeft;
  el.innerHTML = html;
  el.__appleHtmlSig = html;
  if (prevTop > 0) el.scrollTop = prevTop;
  if (prevLeft > 0) el.scrollLeft = prevLeft;
  return true;
}
window.patchHtmlIfChanged = patchHtmlIfChanged;

/**
 * 卡片删除 / 归档 / 状态刷新时保持局部滚动容器与页面视口停留在原位，杜绝列表弹回顶部或整列位移。
 */
function withPreservedScroll(targets, mutateFn) {
  const list = Array.isArray(targets) ? targets : (targets ? [targets] : []);
  const snapshots = [];
  for (const item of list) {
    const el = typeof item === 'string' ? document.getElementById(item) : item;
    if (el) {
      snapshots.push({ el, top: Number(el.scrollTop) || 0, left: Number(el.scrollLeft) || 0 });
    }
  }
  const hasWinScroll = typeof window !== 'undefined' && typeof window.scrollTo === 'function';
  const prevWinX = hasWinScroll ? (Number(window.scrollX ?? window.pageXOffset) || 0) : 0;
  const prevWinY = hasWinScroll ? (Number(window.scrollY ?? window.pageYOffset) || 0) : 0;
  const result = typeof mutateFn === 'function' ? mutateFn() : undefined;
  for (const snap of snapshots) {
    if (!snap.el || snap.el.isConnected === false) continue;
    if (snap.top > 0) snap.el.scrollTop = snap.top;
    if (snap.left > 0) snap.el.scrollLeft = snap.left;
  }
  if (hasWinScroll) {
    const curX = Number(window.scrollX ?? window.pageXOffset) || 0;
    const curY = Number(window.scrollY ?? window.pageYOffset) || 0;
    if (Math.abs(curY - prevWinY) > 1 || Math.abs(curX - prevWinX) > 1) {
      try { window.scrollTo(prevWinX, prevWinY); } catch {}
    }
  }
  return result;
}
window.withPreservedScroll = withPreservedScroll;

const __APPLE_EMPTY_ICONS = {
  tray: '<svg class="lg-sf-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 13h4.5l1.5 2.5h4L15.5 13H20"/><path d="M5.4 6h13.2a1.5 1.5 0 0 1 1.46 1.15L21.5 13v5a2 2 0 0 1-2 2h-15a2 2 0 0 1-2-2v-5l1.44-5.85A1.5 1.5 0 0 1 5.4 6Z"/></svg>',
  clock: '<svg class="lg-sf-ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5v4.8l3.2 1.9"/></svg>',
  photo: '<svg class="lg-sf-ico" viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><circle cx="8.8" cy="9.5" r="1.5"/><path d="m20.5 15.5-4.3-4.3a1.5 1.5 0 0 0-2.1 0L7 18.3"/></svg>',
  chart: '<svg class="lg-sf-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 19.5h16"/><path d="M7.5 16v-4.5"/><path d="M12 16V8"/><path d="M16.5 16v-7"/></svg>',
  sparkle: '<svg class="lg-sf-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3.5 1.9 5.1 5.1 1.9-5.1 1.9-1.9 5.1-1.9-5.1-5.1-1.9 5.1-1.9Z"/></svg>',
  shield: '<svg class="lg-sf-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5 5 6.5v5.2c0 4.5 3 7.9 7 8.8 4-.9 7-4.3 7-8.8V6.5Z"/><path d="m9.2 12.2 1.9 1.9 3.8-3.8"/></svg>',
};

function renderAppleEmptyState({ icon = 'tray', title = '暂无记录', hint = '', compact = true } = {}) {
  const safeTitle = String(title ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const safeHint = String(hint ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const svg = __APPLE_EMPTY_ICONS[icon] || __APPLE_EMPTY_ICONS.tray;
  return `<div class="apple-empty-state${compact ? ' is-compact' : ''}" role="status">${svg}<div class="apple-empty-copy"><span class="apple-empty-title">${safeTitle}</span>${safeHint ? `<span class="apple-empty-hint">${safeHint}</span>` : ''}</div></div>`;
}
window.renderAppleEmptyState = renderAppleEmptyState;

function getMcpFrontendTimeoutMs(relPath) {
  if (relPath.startsWith('api/system/update-apply')) return 305_000;
  if (relPath.startsWith('api/system/update-check') || relPath.includes('codex-generate-image') || relPath.startsWith('api/roles/co-create')) return 125_000;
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
    strong.textContent = '已在线';
    strong.title = selfName || 'OneBot 已连接';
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
  bar.className = 'cat-stale-banner';
  bar.setAttribute('role', 'status');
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
    reloadBtn.className = 'small cat-stale-btn-solid';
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
    openBtn.className = typeof window.__catMcpReloadInPlace === 'function'
      ? 'small cat-stale-btn-ghost'
      : 'small cat-stale-btn-solid';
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
  closeBtn.className = 'small cat-stale-btn-ghost';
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
    document.getElementById('roleText').textContent = s.role || '无';
    document.getElementById('roleModeText').textContent = s.roleMode === 'silent' ? '静默' : '正常';
    const modeLabel = s.mode === 'reserved' ? '一代仿真模式' : s.mode === 'reserved2' ? '发言模式' : s.mode === 'closed-agent' ? '封闭 Agent' : '聊天模式';
    updateOverview(s, modeLabel);
    if (typeof window.notifyOnebotLiveConnected === 'function') {
      window.notifyOnebotLiveConnected(Boolean(s?.onebot?.connected));
    }
    document.getElementById('activity').textContent = s.activity || '（空）';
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
    if (!sel) return;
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
  const preset = document.getElementById('closedPreset')?.value || '';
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


if (typeof window !== 'undefined' && window.HakimiViews && typeof window.HakimiViews.register === 'function') {
  window.HakimiViews.register('core', {
    safeStorageGet,
    safeStorageSet,
    safeStorageRemove,
    api: typeof api === 'function' ? api : null,
    showToast: typeof showToast === 'function' ? showToast : null,
  }, { allowOverride: true });
}
