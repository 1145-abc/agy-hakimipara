let toastTimer;
function showConsoleToast(message) {
  const toast = document.getElementById('consoleToast');
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 4200);
}
// ── 全局界面卡片交错缓出级联弹出引擎（Staggered Card Cascade Engine）──────────────
const __staggerTimers = new WeakMap();
const isStreamlinedMotionTheme = () => {
  const v = document.documentElement.dataset.themeVariant;
  return typeof v === 'string' && v.startsWith('google-');
};

function staggerRevealCards(nodeList, { baseDelay = 0, stepMs = 50, maxDelay = 480, sortVisual = true } = {}) {
  if (__reducedMotionQuery && __reducedMotionQuery.matches) return;
  if (!nodeList) return;
  // Google 暗色：保留轻量级联，但压到 32ms 间隔 / 160ms 上限，避免大量合成层同时入场
  if (isStreamlinedMotionTheme()) {
    stepMs = Math.min(stepMs, 32);
    maxDelay = Math.min(maxDelay, 160);
    baseDelay = Math.min(baseDelay, 160);
  }
  let items = Array.from(nodeList).filter((el) => el && !el.hidden && el.offsetParent !== null);
  if (!items.length) return;

  if (sortVisual && items.length > 1) {
    const measured = items.map((el) => {
      const r = el.getBoundingClientRect();
      return { el, row: Math.round(r.top / 24), left: r.left };
    });
    measured.sort((a, b) => (a.row !== b.row ? a.row - b.row : a.left - b.left));
    items = measured.map((m) => m.el);
  }

  for (const el of items) {
    const prevTimer = __staggerTimers.get(el);
    if (prevTimer) clearTimeout(prevTimer);
    el.classList.remove('is-stagger-pop');
    el.style.removeProperty('--stagger-delay');
  }
  // 强制轻量 reflow，确保连续重复点击同一导航/刷新按钮时动画从 0% 重新干脆弹出
  void document.body.offsetWidth;

  items.forEach((el, idx) => {
    const delay = Math.min(maxDelay, baseDelay + idx * stepMs);
    el.style.setProperty('--stagger-delay', `${delay}ms`);
    el.classList.add('is-stagger-pop');

    const cleanup = () => {
      const t = __staggerTimers.get(el);
      if (t) {
        clearTimeout(t);
        __staggerTimers.delete(el);
      }
      el.classList.remove('is-stagger-pop');
      el.style.removeProperty('--stagger-delay');
    };
    el.addEventListener('animationend', cleanup, { once: true });
    __staggerTimers.set(el, setTimeout(cleanup, delay + 460));
  });
}
window.staggerRevealCards = staggerRevealCards;

function triggerPageCardCascade(page) {
  if (__reducedMotionQuery && __reducedMotionQuery.matches) return;
  const streamlined = isStreamlinedMotionTheme();
  const heading = document.querySelector('.page-heading');
  if (heading) {
    heading.style.animation = 'none';
    void heading.offsetWidth;
    heading.style.animation = '';
  }

  const topCards = [];
  if (page === 'overview') {
    const banner = document.getElementById('onboardingQuickBanner');
    if (banner && !banner.hidden) topCards.push(banner);
    document.querySelectorAll('#overviewSummary:not([hidden]) > .metric').forEach((m) => topCards.push(m));
  }
  document.querySelectorAll(`section.card[data-page="${page}"]:not([hidden])`).forEach((sec) => {
    topCards.push(sec);
  });

  // 按屏幕真实视觉流排定主卡片弹出次序
  const measuredTop = topCards
    .filter((el) => el.offsetParent !== null)
    .map((el) => {
      const r = el.getBoundingClientRect();
      return { el, row: Math.round(r.top / 24), left: r.left };
    })
    .sort((a, b) => (a.row !== b.row ? a.row - b.row : a.left - b.left));

  staggerRevealCards(
    measuredTop.map((x) => x.el),
    streamlined
      ? { baseDelay: 0, stepMs: 32, maxDelay: 160, sortVisual: false }
      : { baseDelay: 0, stepMs: 45, maxDelay: 320, sortVisual: false }
  );

  // Google 暗色只做顶层标题与主卡片的一轮轻量入场，跳过大量细碎子按钮的级联动画
  if (streamlined) return;

  // 二级子卡片矩阵紧随所属大卡片之后级联交错弹出
  measuredTop.forEach((entry, pIdx) => {
    const sec = entry.el;
    if (!sec.matches || !sec.matches('section.card')) return;
    const parentStart = Math.min(260, pIdx * 45) + 45;
    const subCards = sec.querySelectorAll(
      '#usageSummary > .metric, .mode-row > button, #msModelGrid .ms-model-card, #msEffortTrack, #obPresetGrid .ob-preset-card, .ob-mode-tabs > button, #roleList .persona-item'
    );
    if (subCards.length > 0) {
      staggerRevealCards(subCards, { baseDelay: parentStart, stepMs: 28, maxDelay: 390, sortVisual: true });
    }
  });
}
window.triggerPageCardCascade = triggerPageCardCascade;

// ── 二级菜单核心控制器：纯 CSS transition 双向可打断 <details> 抽屉平滑开合 + 二级子面板联动缓出 ──
const __detailsState = new WeakMap();
const __subPanelTimers = new WeakMap();

function animateSubPanel(el) {
  if (!el || el.hidden || (__reducedMotionQuery && __reducedMotionQuery.matches)) return;
  const prev = __subPanelTimers.get(el);
  if (prev) clearTimeout(prev);
  el.classList.remove('is-subpanel-pop');
  void el.offsetWidth;
  el.classList.add('is-subpanel-pop');
  const done = () => {
    const t = __subPanelTimers.get(el);
    if (t) {
      clearTimeout(t);
      __subPanelTimers.delete(el);
    }
    el.classList.remove('is-subpanel-pop');
  };
  el.addEventListener('animationend', done, { once: true });
  __subPanelTimers.set(el, setTimeout(done, 400));
}
window.animateSubPanel = animateSubPanel;

document.addEventListener('click', (ev) => {
  if (__reducedMotionQuery && __reducedMotionQuery.matches) return;
  const summary = ev.target && ev.target.closest ? ev.target.closest('details > summary') : null;
  if (!summary) return;
  const det = summary.parentElement;
  if (!det || det.tagName !== 'DETAILS') return;
  const content = det.querySelector(':scope > .settings-content, :scope > .live-block-thinking-body, :scope > .live-tool-detail');
  if (!content) return;

  ev.preventDefault();
  const prev = __detailsState.get(det);
  if (prev && prev.timer) clearTimeout(prev.timer);

  const isClosing = det.open && !det.classList.contains('is-closing');
  const clearInline = () => {
    content.style.transition = '';
    content.style.height = '';
    content.style.opacity = '';
    content.style.transform = '';
    content.style.overflow = '';
  };

  const fastMotion = isStreamlinedMotionTheme();
  if (isClosing) {
    const startH = content.offsetHeight;
    det.classList.add('is-closing');
    content.style.overflow = 'hidden';
    content.style.transition = 'none';
    content.style.height = `${startH}px`;
    content.style.opacity = '1';
    content.style.transform = 'translate3d(0, 0, 0)';
    void content.offsetHeight;
    const dur = fastMotion ? 115 : 260;
    content.style.transition = fastMotion
      ? `height ${dur}ms cubic-bezier(0.2, 0, 0, 1), opacity ${dur}ms ease`
      : 'height 0.26s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.20s ease, transform 0.26s cubic-bezier(0.16, 1, 0.3, 1)';
    content.style.height = '0px';
    content.style.opacity = '0';
    if (!fastMotion) content.style.transform = 'translate3d(0, -6px, 0)';

    const timer = setTimeout(() => {
      det.open = false;
      det.classList.remove('is-closing');
      clearInline();
      __detailsState.delete(det);
    }, dur + 15);
    __detailsState.set(det, { timer });
  } else {
    const curH = det.open ? content.offsetHeight : 0;
    det.classList.remove('is-closing');
    det.open = true;
    content.style.transition = 'none';
    content.style.height = 'auto';
    const endH = content.scrollHeight;
    content.style.overflow = 'hidden';
    content.style.height = `${curH}px`;
    content.style.opacity = curH > 0 ? '0.7' : '0';
    if (!fastMotion) content.style.transform = 'translate3d(0, -6px, 0)';
    void content.offsetHeight;
    const dur = fastMotion ? 130 : 340;
    content.style.transition = fastMotion
      ? `height ${dur}ms cubic-bezier(0.2, 0, 0, 1), opacity ${dur}ms ease`
      : 'height 0.34s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.26s ease, transform 0.34s cubic-bezier(0.16, 1, 0.3, 1)';
    content.style.height = `${endH}px`;
    content.style.opacity = '1';
    content.style.transform = 'translate3d(0, 0, 0)';

    const timer = setTimeout(() => {
      clearInline();
      __detailsState.delete(det);
    }, dur + 15);
    __detailsState.set(det, { timer });

    if (!fastMotion) {
      const innerCards = det.querySelectorAll('.v2-tool-item');
      if (innerCards.length > 0) {
        staggerRevealCards(Array.from(innerCards).slice(0, 32), { baseDelay: 15, stepMs: 18, maxDelay: 340, sortVisual: true });
      } else if (det.classList.contains('settings-group')) {
        const rows = det.querySelectorAll(':scope > .settings-content > .row, :scope > .settings-content > pre, :scope > .settings-content > .tool-log-table');
        staggerRevealCards(Array.from(rows).slice(0, 14), { baseDelay: 15, stepMs: 24, maxDelay: 280, sortVisual: false });
      }
    }
  }
});
const consolePageAliases = {
  whitelist: 'sessions',
  roles: 'persona',
  role: 'persona',
  mem: 'memory',
  v2: 'social-v2',
  v1: 'social-v1',
  bili: 'bilibili',
  dy: 'douyin',
  music: 'ncm',
  netease: 'ncm',
};
function normalizeConsolePage(page) {
  const raw = String(page || '').trim();
  const mapped = Object.hasOwn(consolePageAliases, raw) ? consolePageAliases[raw] : raw;
  return Object.hasOwn(consolePages, mapped) ? mapped : 'overview';
}
window.setConsolePage = setConsolePage;

const __bootLoadedPages = new Set();
function ensurePageBootLoaded(page) {
  page = normalizeConsolePage(page);
  if (!window.__allViewsBootstrapped || __bootLoadedPages.has(page)) return;
  __bootLoadedPages.add(page);
  if (page === 'overview') {
    if (typeof refreshSessions === 'function') void refreshSessions();
    if (typeof refreshOverviewLivePreview === 'function') void refreshOverviewLivePreview();
  } else if (page === 'persona') {
    if (typeof refreshRoles === 'function') void refreshRoles();
    if (typeof refreshSharedMemory === 'function') void refreshSharedMemory({ fillForm: true });
    if (typeof refreshSimPrompt === 'function') void refreshSimPrompt();
  } else if (page === 'memory') {
    if (typeof refreshSqliteMemoryOverview === 'function') void refreshSqliteMemoryOverview();
    if (typeof refreshSharedMemory === 'function') void refreshSharedMemory({ fillForm: true });
  } else if (page === 'bilibili') {
    if (typeof refreshBiliAdmin === 'function') void refreshBiliAdmin({ fillForm: true });
  } else if (page === 'ncm') {
    if (typeof refreshNcmAdmin === 'function') void refreshNcmAdmin({ fillForm: true });
  } else if (page === 'sessions') {
    if (typeof refreshWhitelist === 'function') void refreshWhitelist();
    if (typeof refreshSessions === 'function') void refreshSessions();
    if (document.getElementById('pendingList') && typeof refreshPending === 'function') void refreshPending();
  } else if (page === 'social-v2') {
    if (typeof loadV2Config === 'function') void loadV2Config();
    if (typeof refreshV2Activity === 'function') void refreshV2Activity();
    if (typeof loadV2ToolLog === 'function') void loadV2ToolLog();
    if (typeof loadV2SessionOptions === 'function') void loadV2SessionOptions();
  } else if (page === 'social-v1') {
    if (typeof loadSocialForm === 'function') void loadSocialForm();
  } else if (page === 'slang') {
    if (typeof refreshSlang === 'function') void refreshSlang();
    if (typeof loadSlangConfig === 'function') void loadSlangConfig();
  } else if (page === 'access') {
    if (typeof loadSecurity === 'function') void loadSecurity();
    if (typeof loadRemoteTaskPanel === 'function') void loadRemoteTaskPanel({ fillForm: true });
    if (typeof loadJoinRequestsPanel === 'function') void loadJoinRequestsPanel({ fillForm: true });
  } else if (page === 'operations') {
    if (typeof refreshPresets === 'function') void refreshPresets();
    if (typeof refreshSimPrompt === 'function') void refreshSimPrompt();
  } else if (page === 'usage') {
    if (typeof refreshUsage === 'function') void refreshUsage();
    if (typeof refreshUsageChart === 'function') void refreshUsageChart();
    if (typeof refreshUsageRecent === 'function') void refreshUsageRecent();
  }
}
window.ensurePageBootLoaded = ensurePageBootLoaded;

function setConsolePage(page, { updateHash = true, focus = false, target = '' } = {}) {
  page = normalizeConsolePage(page);
  const gpPage = document.getElementById('v2GroupProactivePage');
  if (currentConsolePage === 'social-v2' && page !== currentConsolePage && gpPage && !gpPage.hidden) {
    if (typeof closeProactiveGroups === 'function') closeProactiveGroups(false);
  }
  const opPage = document.getElementById('v2OwnerProactivePage');
  if (currentConsolePage === 'social-v2' && page !== currentConsolePage && opPage && !opPage.hidden) {
    if (typeof closeOwnerProactivePage === 'function') closeOwnerProactivePage(false);
  }
  const mcPage = document.getElementById('v2MusicConfigPage');
  if (currentConsolePage === 'social-v2' && page !== currentConsolePage && mcPage && !mcPage.hidden) {
    if (typeof closeMusicConfigPage === 'function') closeMusicConfigPage(false);
  }
  currentConsolePage = page;
  ensurePageBootLoaded(page);
  document.querySelectorAll('[data-page]').forEach(el => { el.hidden = el.dataset.page !== page; });
  document.querySelectorAll('#mainNav [data-view]').forEach(button => {
    const selected = button.dataset.view === page;
    button.classList.toggle('active', selected);
    if (selected) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  const bc = document.getElementById('breadcrumbPage');
  if (bc) bc.textContent = consolePages[page][0];
  document.getElementById('pageTitle').textContent = consolePages[page][0];
  document.getElementById('pageDescription').textContent = consolePages[page][2];
  document.title = consolePages[page][0] + ' · AGY哈基米控制台';
  if (updateHash && location.hash !== '#' + page) history.pushState({}, '', '#' + page);
  closeConsoleSearch();
  // 触发当前页面所有顶层卡片与二级子卡片波浪式交错缓出弹出
  triggerPageCardCascade(page);
  if (page === 'overview') {
    tickBridgeUptimeDisplay();
    requestAnimationFrame(() => syncLiquidEffortThumb({ immediate: true }));
    if (typeof loadOnboardingConfig === 'function') void loadOnboardingConfig();
    void refreshOverviewCostMetric();
    void refreshOverviewLivePreview();
    void refreshOverviewExtras(lastKnownStatus, { force: true });
  }
  if (page === 'slang') {
    requestAnimationFrame(syncSlangTabIndicator);
    if (typeof refreshSlang === 'function') void refreshSlang();
  }
  if (page === 'persona' && typeof refreshRoles === 'function') {
    void refreshRoles({ force: true });
  }
  if (page === 'live') {
    requestAnimationFrame(() => {
      document.getElementById('liveViewModeGroup')?.__lgSeg?.sync({ immediate: true });
    });
  }
  if (page === 'memory') {
    if (typeof refreshSqliteMemoryOverview === 'function') void refreshSqliteMemoryOverview();
    if (typeof refreshSharedMemory === 'function') void refreshSharedMemory({ fillForm: !smFormInitialized });
    requestAnimationFrame(() => {
      document.getElementById('memMainTabs')?.__lgSeg?.sync({ immediate: true });
    });
  }
  if (page === 'access') {
    if (typeof loadBotPermissions === 'function') void loadBotPermissions();
    if (typeof loadGenericChannelConfig === 'function') void loadGenericChannelConfig();
    if (typeof loadRemoteTaskPanel === 'function') void loadRemoteTaskPanel({ fillForm: false });
    if (typeof loadJoinRequestsPanel === 'function') void loadJoinRequestsPanel({ fillForm: false });
    requestAnimationFrame(() => {
      const nav = document.getElementById('accessJumpNav');
      if (nav) {
        if (target) {
          nav.querySelectorAll('[data-jump-target]').forEach((b) => {
            const on = b.dataset.jumpTarget === target;
            b.classList.toggle('is-active', on);
            b.setAttribute('aria-selected', String(on));
          });
        }
        nav.__lgSeg?.sync({ immediate: true });
      }
    });
  }
  if (page === 'operations') {
    if (typeof refreshExtensionsPanel === 'function') void refreshExtensionsPanel();
    requestAnimationFrame(() => {
      const nav = document.getElementById('opsJumpNav');
      if (nav) {
        if (target) {
          nav.querySelectorAll('[data-jump-target]').forEach((b) => {
            const on = b.dataset.jumpTarget === target;
            b.classList.toggle('is-active', on);
            b.setAttribute('aria-selected', String(on));
          });
        }
        nav.__lgSeg?.sync({ immediate: true });
      }
    });
  }
  if (page === 'bilibili' && typeof refreshBiliAdmin === 'function') void refreshBiliAdmin({ fillForm: !biliFormLoaded });
  if (page !== 'bilibili' && typeof stopBiliQrPollLoop === 'function') stopBiliQrPollLoop();
  if (page === 'douyin' && typeof refreshDouyinAdmin === 'function') void refreshDouyinAdmin({ fillForm: !dyFormLoaded });
  if (page === 'ncm' && typeof refreshNcmAdmin === 'function') void refreshNcmAdmin({ fillForm: !window.__ncmFormLoaded });
  if (page === 'sessions') {
    if (typeof loadOnboardingConfig === 'function') void loadOnboardingConfig();
    if (typeof refreshSessions === 'function') void refreshSessions();
    if (!wlContactsAutoFetched && typeof fetchContactsQuietly === 'function') {
      wlContactsAutoFetched = true;
      void fetchContactsQuietly({ manual: false });
    }
    requestAnimationFrame(() => { if (typeof syncSessTabIndicators === 'function') syncSessTabIndicators({ immediate: true }); });
  }
  // 语音库与唤醒监控按需加载：进入发言模式页时才探测。
  if (page === 'social-v2') {
    if (typeof loadVoiceLibrary === 'function') loadVoiceLibrary();
    if (typeof renderV2WakeMonitor === 'function') void renderV2WakeMonitor();
    if (typeof loadSilenceJudge === 'function') void loadSilenceJudge();
    if (!cgFormInitialized && typeof refreshSessions === 'function') void refreshSessions();
    requestAnimationFrame(() => {
      document.getElementById('v2MainTabs')?.__lgSeg?.sync({ immediate: true });
    });
  }
  if (page === 'persona') {
    if (typeof currentPersonaTab === 'string' && currentPersonaTab === 'studio') {
      if (typeof loadRefImages === 'function') void loadRefImages();
    }
    if (typeof currentPersonaTab === 'string' && currentPersonaTab === 'stickers') {
      if (typeof loadStickerManager === 'function') void loadStickerManager();
      if (typeof loadKaomojiConfig === 'function') void loadKaomojiConfig();
    }
    requestAnimationFrame(() => {
      document.getElementById('personaMainTabs')?.__lgSeg?.sync({ immediate: true });
    });
  }
  if (page === 'onboarding') {
    if (typeof loadOnboardingConfig === 'function') loadOnboardingConfig();
    requestAnimationFrame(() => {
      const nav = document.getElementById('obJumpNav');
      if (nav) {
        if (target) {
          nav.querySelectorAll('[data-jump-target]').forEach((b) => {
            const on = b.dataset.jumpTarget === target;
            b.classList.toggle('is-active', on);
            b.setAttribute('aria-selected', String(on));
          });
        }
        nav.__lgSeg?.sync({ immediate: true });
      }
      document.getElementById('obModeTabs')?.__lgSeg?.sync({ immediate: true });
    });
  }
  // 实时围观仅在 live 页且前台可见时建立 SSE 流，切离页面立即释放连接，杜绝占满 Chromium 同源 6 连接上限。
  if (page === 'live' && !document.hidden && typeof ensureLiveStream === 'function') {
    ensureLiveStream();
    if (typeof scheduleLiveAutoScroll === 'function') scheduleLiveAutoScroll();
  } else if (page !== 'live' && typeof teardownLiveStream === 'function') {
    teardownLiveStream();
  }
  if (focus) {
    document.getElementById('mainContent').focus({ preventScroll: true });
    document.getElementById(target || 'mainContent')?.scrollIntoView({ block: 'start', behavior: 'instant' });
  }
}
document.querySelectorAll('[data-view]').forEach(button => {
  button.__catViewBound = true;
  button.addEventListener('click', () => {
    setConsolePage(button.dataset.view, { focus: true, target: button.dataset.target });
  });
});
window.addEventListener('hashchange', () => {
  const raw = location.hash.slice(1);
  if (!raw || Object.hasOwn(consolePages, raw) || Object.hasOwn(consolePageAliases, raw)) {
    setConsolePage(raw, { updateHash: false });
  }
});
document.querySelector('.skip-link').addEventListener('click', event => {
  event.preventDefault();
  document.getElementById('mainContent').focus();
  document.getElementById('mainContent').scrollIntoView({ block: 'start', behavior: 'instant' });
});
function formatObsMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '—';
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 1 : 2)}s` : `${Math.round(n)}ms`;
}
function formatObsUptime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}h ${m}m ${r}s`;
  if (m > 0) return `${m}m ${r}s`;
  return `${r}s`;
}
function renderObservabilityCard(obs) {
  if (!obs || typeof obs !== 'object') return;
  const upEl = document.getElementById('obsUptimeText');
  const ratioEl = document.getElementById('obsReplyRatio');
  const ratioDetEl = document.getElementById('obsReplyDetail');
  const latEl = document.getElementById('obsLatencyMain');
  const latDetEl = document.getElementById('obsLatencyDetail');
  const memEl = document.getElementById('obsMemoryMain');
  const memDetEl = document.getElementById('obsMemoryDetail');
  const modBox = document.getElementById('obsModulesGrid');

  if (upEl) upEl.textContent = formatObsUptime(obs.uptimeSec);
  const t = obs.turns || {};
  const totalTurns = Number(t.totalTurns) || 0;
  const judgeBlocked = Number(t.judgeBlocked) || 0;
  if (ratioEl) {
    if (t.replyRatePct != null) {
      ratioEl.textContent = `${t.replyRatePct}% / ${t.diveRatePct}%`;
      ratioEl.classList.remove('is-empty');
    } else {
      ratioEl.textContent = '—';
      ratioEl.classList.add('is-empty');
    }
  }
  if (ratioDetEl) {
    ratioDetEl.textContent = (totalTurns === 0 && judgeBlocked === 0)
      ? '重启后还没有完成的回合，跑完一轮就会出数据'
      : `发言 ${t.replied || 0} · 潜水 ${t.silent || 0} · 判官拦截 ${judgeBlocked}`;
  }

  const lat = obs.latency || {};
  if (latEl) {
    if (lat.sampleCount > 0) {
      latEl.textContent = `${formatObsMs(lat.p50Ms)} / ${formatObsMs(lat.p95Ms)}`;
      latEl.classList.remove('is-empty');
    } else {
      latEl.textContent = '—';
      latEl.classList.add('is-empty');
    }
  }
  if (latDetEl) {
    latDetEl.textContent = lat.sampleCount > 0
      ? `均值 ${formatObsMs(lat.avgMs)} · 最近 ${lat.sampleCount} 轮`
      : '暂无延迟样本';
  }

  const mem = obs.memory || {};
  if (memEl) memEl.textContent = `RSS ${Number(mem.rssMb || 0).toFixed(1)} MB`;
  if (memDetEl) {
    memDetEl.textContent = `Heap ${Number(mem.heapUsedMb || 0).toFixed(1)} / ${Number(mem.heapTotalMb || 0).toFixed(1)} MB · SQLite ${mem.sqliteSizeKb || 0} KB`;
  }

  if (modBox) {
    modBox.className = 'obs-dots';
    modBox.removeAttribute('style');
    const mods = Array.isArray(obs.modules) ? obs.modules : [];
    if (!mods.length) {
      modBox.innerHTML = '<span class="meta">暂无模块状态</span>';
    } else {
      modBox.innerHTML = mods.map((m) => (
        `<span class="obs-dot ${m.ok ? '' : 'bad'}" title="${esc(m.state)}（${esc(m.detail || '')}）"><i></i><b>${esc(m.name)}</b>${esc(m.state)}</span>`
      )).join('');
    }
  }

  const statMemEl = document.getElementById('ovStatMem');
  if (statMemEl) {
    statMemEl.textContent = Number.isFinite(Number(mem.rssMb)) && Number(mem.rssMb) > 0
      ? `${Number(mem.rssMb).toFixed(0)}MB`
      : '—';
  }
  const statTurnsEl = document.getElementById('ovStatTurns');
  if (statTurnsEl) {
    statTurnsEl.textContent = `${t.replied || 0} / ${t.silent || 0}`;
  }
  const statRateEl = document.getElementById('ovStatRate');
  if (statRateEl) {
    statRateEl.textContent = t.replyRatePct != null ? `${t.replyRatePct}%` : '—';
  }
  const statLatEl = document.getElementById('ovStatLat');
  if (statLatEl) {
    statLatEl.textContent = lat.sampleCount > 0 ? formatObsMs(lat.avgMs) : '—';
  }
  const ffMod = (Array.isArray(obs.modules) ? obs.modules : []).find((m) => m && m.id === 'ffmpeg');
  if (ffMod) {
    renderFfmpegCapabilityStatus({ available: Boolean(ffMod.ok), detail: ffMod.detail || '' });
  }
  renderClientLsSpeedupPanel(obs.clientLsSpeedup || null, __ovLastSocialV2Config);
}

function renderConcurrencyPanel(data, perf) {
  const el = id => document.getElementById(id);
  if (!el('ovLoadTitle')) return;
  const { live, peak, stages, top } = data || {};
  const loop = data?.loop == null ? '待采样' : data.loop + ' ms';
  el('ovLoadTitle').textContent = live
    ? '多群并发 · ' + live.lanes + ' 个活跃会话 · ' + live.mux + ' 帧排队 · 主线程延迟 P95 ' + loop
    : '多群并发 · 暂无监控数据';
  for (const id of ['ovLoadCards', 'ovLoadStages', 'ovLoadGroups']) el(id).replaceChildren();
  el('ovLoadInfo').textContent = live
    ? '本次运行累计合并 ' + data.merged + ' 帧 · 暂停读取 ' + data.pauses + ' 次 · 文字优先调度 ' + (data.promotions ?? 0) + ' 次 · 轨迹复用 '
      + (data.trajectoryHits ?? 0) + ' / ' + (data.trajectoryReads ?? 0) + ' 次 · 并发指标各保留最近 ' + data.cap + ' 条 · 主线程按 20 ms 采样，约每分钟重置'
    : '';
  if (!live) return;
  for (const [key, title] of [['intake', '处理中入站'], ['slots', '使用中槽位'], ['heavy', '图片回合'], ['lanes', '活跃会话'], ['mux', '待处理帧']]) {
    const card = document.createElement('div');
    card.style.cssText = 'padding:10px;border-radius:10px;background:rgba(128,128,128,.09)';
    const number = document.createElement('strong');
    number.style.cssText = 'display:block;font-size:1.4em;font-variant-numeric:tabular-nums';
    number.textContent = live[key];
    const hint = document.createElement('div');
    hint.className = 'meta';
    hint.textContent = '峰值 ' + peak[key];
    card.append(title, number, hint);
    el('ovLoadCards').append(card);
  }
  function row(id, values) {
    const tr = document.createElement('tr');
    values.forEach((value, i) => {
      const td = document.createElement('td');
      if (!i) td.style.textAlign = 'left';
      td.textContent = value ?? '—';
      tr.append(td);
    });
    el(id).append(tr);
  }
  for (const [key, title] of [['voiceMs', '语音转写'], ['intakeQueueMs', '入站保序'], ['muxQueueMs', '事件排队'],
    ['slotWaitMs', '等待模型槽位'], ['textSlotWaitMs', '文字等槽'], ['imageSlotWaitMs', '图片等槽'],
    ['longSlotWaitMs', '长上下文等槽'], ['backgroundSlotWaitMs', '后台等槽'], ['slotHeldMs', '槽位占用'], ['requestToReadyMs', '请求至首条就绪'],
    ['trajectoryBytes', '轨迹大小'], ['trajectoryParseMs', '轨迹解析']]) {
    const stats = stages[key] ?? perf?.stages?.[key];
    const fmt = n => key === 'trajectoryBytes' ? (n / 1024).toFixed(1) + ' KiB' : n + ' ms';
    row('ovLoadStages', [title, stats && fmt(stats.p50), stats && fmt(stats.p95), stats?.n ?? 0]);
  }
  if (!top.length) row('ovLoadGroups', ['等待首条回执', null, null, null, 0]);
  for (const group of top) row('ovLoadGroups', [group.label, group.wait?.p95, group.model?.p95, group.total.p95, group.total.n]);
}

function renderClientLsSpeedupPanel(cls, socialV2Cfg) {
  renderConcurrencyPanel(cls?.concurrency, cls?.performance);
  const badgeEl = document.getElementById('ovClsBadge');
  if (!badgeEl) return;
  const setChip = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
  };
  const perf = cls?.performance;
  const rows = document.getElementById('ovChainRows');
  if (rows) {
    const c = perf?.counts || {};
    const total = perf?.stages?.endToEndMs;
    setChip('ovChainSummary', total
      ? '全链路耗时 · 首泡确认 P50 / P95 为 ' + total.p50 + ' / ' + total.p95 + ' ms · ' + total.n + ' 条'
      : '全链路耗时 · 暂无完整回执');
    setChip('ovChainCounts', [
      ['回合', perf?.n], ['失败', c.failed], ['缺回执', c.missingReceipt], ['静默', c.silent],
      ['预热复用', c.prewarmReused], ['查询向量命中', c.embedCacheHit], ['合并请求', c.embedJoined],
      ['记忆向量复用条数', c.vectorHits], ['记忆向量读取条数', c.vectorReads],
      ['跳过向量', c.embedSkipped], ['召回超时', c.recallDeadline], ['图片超时', c.imageDeadline],
    ].map(([label, n]) => label + ' ' + (n || 0)).join(' · '));
    const labels = {
      endToEndMs: '收消息至首泡确认', intakeMs: '收消息至调度', wakeWaitMs: '调度至唤醒（含重试）',
      retryWaitMs: '重试等待', prepareMs: '唤醒至入队', sessionInitMs: '会话初始化',
      recallMs: '记忆召回（含预热）', imageMs: '图片准备（含预热）', inputWaitMs: '现场等待输入',
      promptBuildMs: '组装提示', enqueueMs: '提示完成至入队', sessionQueueMs: '会话排队',
      lookupMs: '宿主代查', continuationQueueMs: '代查续答排队',
      standbyWaitMs: '等待会话预建（未占槽）', slotWaitMs: '等待空闲槽位', backendSelectMs: '选择后端', dispatchPrepMs: '提交准备',
      submitAckMs: '提交确认', requestToTextMs: '请求至首段文本', textToReadyMs: '文本至首泡就绪',
      textToAckMs: '首段文本至首泡确认', sendQueueMs: '首泡就绪至发送',
      readyToAckMs: '首泡就绪至确认', transportMs: '发送至确认', modelMs: '模型整轮',
      archiveMs: '归档', releaseLagMs: '完成至释放', slotHeldMs: '槽位占用',
    };
    const cacheRows = [];
    for (const [gap, interval] of [['short', '不足 5 分钟'], ['long', '至少 5 分钟']]) {
      for (const [kind, label] of [['hit', '有命中'], ['miss', '零命中'], ['unknown', '未上报']]) {
        const data = perf?.cacheLatency?.[gap + '_' + kind];
        const fmt = stage => stage ? stage.p50 + ' / ' + stage.p95 : '—';
        const tr = document.createElement('tr');
        for (const value of [interval + ' · ' + label, fmt(data?.requestToTextMs), fmt(data?.endToEndMs), data?.n ?? 0]) {
          const td = document.createElement('td');
          td.textContent = String(value);
          if (!tr.firstChild) td.style.textAlign = 'left';
          tr.appendChild(td);
        }
        cacheRows.push(tr);
      }
    }
    document.getElementById('ovCacheLatency')?.replaceChildren(...cacheRows);
    const slow = perf?.slow;
    const stageName = key => labels[key] || ({
      sendQueueMs: '发送前等待', beforeLookupMs: '首轮入队至代查', untracked: '未覆盖时段合计',
    })[key] || '未分类';
    const causes = (slow?.causes || []).slice(0, 3).map(item =>
      stageName(item.stage) + ' ' + item.n + ' 条').join(' · ');
    setChip('ovSlowSummary', slow
      ? '慢回复（首条确认 ≥ ' + slow.thresholdMs + ' ms）共 ' + slow.n + ' 条'
        + (causes ? ' · 最长阶段分布前三项：' + causes + '。以下按总耗时列出最慢的 5 条以内。' : '')
      : '慢回复 · 待采样');
    document.getElementById('ovSlowRanking')?.replaceChildren(...(slow?.worst || []).map(item => {
      const li = document.createElement('li');
      li.textContent = '共 ' + item.total + ' ms · ' + stageName(item.stage) + ' ' + item.ms + ' ms';
      return li;
    }));
    rows.replaceChildren(...Object.entries(labels).map(([key, label]) => {
      const stage = perf?.stages?.[key];
      const tr = document.createElement('tr');
      for (const value of [label, stage?.p50 ?? '—', stage?.p95 ?? '—', stage?.n ?? 0]) {
        const td = document.createElement('td');
        td.textContent = String(value);
        if (value === label) td.style.textAlign = 'left';
        tr.appendChild(td);
      }
      return tr;
    }));
  }
  if (cls && typeof cls === 'object') {
    const stages = cls.stages || {};
    const fmtMs = (ms) => (Number(ms) > 0 ? formatObsMs(Number(ms)) : '—');
    setChip('ovClsRpcMs', fmtMs(stages.rpcDispatchP50Ms));
    setChip('ovClsFirstDeltaMs', fmtMs(stages.firstDeltaP50Ms));
    setChip('ovClsFirstText', stages.firstTextCount
      ? `${fmtMs(stages.firstTextP50Ms)} / ${fmtMs(stages.firstTextP95Ms)} · ${stages.firstTextCount} 轮` : '—');
    const tools = cls.tools;
    setChip('ovClsToolUsage', tools?.turns
      ? `${tools.noToolTurns} / ${tools.turns} · ${tools.steps} / ${tools.calls}` : '—');
    setChip('ovClsFirstBubbleMs', stages.firstBubbleP50Ms
      ? `${fmtMs(stages.firstBubbleP50Ms)} / ${fmtMs(stages.firstBubbleP95Ms)}` : '—');
    const d = cls.delivery;
    setChip('ovDeliveryTotal', d?.sampleCount ? `${fmtMs(d.endToEndMs.p50)} / ${fmtMs(d.endToEndMs.p95)} · ${d.sampleCount} 轮` : '—');
    const byScene = Object.entries({ private: '私聊', group: '群聊', image: '含图', text: '纯文字' })
      .filter(([key]) => d?.breakdown?.[key]?.sampleCount)
      .map(([key, label]) => {
        const row = d.breakdown[key];
        return `${label} ${fmtMs(row.p50)} / ${fmtMs(row.p95)}（${row.sampleCount}）`;
      });
    setChip('ovDeliveryBreakdown', byScene.join(' · ') || '—');
    setChip('ovDeliveryRetry', d?.retryCount
      ? `${d.retryCount} 次 · ${fmtMs(d.retryWaitMs.p50)} / ${fmtMs(d.retryWaitMs.p95)}` : '—');
    setChip('ovDeliveryParts', d?.sampleCount ? [d.intakeMs, d.debounceMs, d.prepareMs, d.queueMs].map(x => x.p50).join(' / ') + ' ms' : '—');
    setChip('ovDeliveryOutbound', d?.outboundCount
      ? [d.beforeSendMs, d.sendQueueMs, d.transportMs].map(x => `${x.p50} / ${x.p95}`).join(' · ') + ' ms' : '—');
    setChip('ovClsTotalMs', fmtMs(stages.totalTurnP50Ms));
    const savedMs = Number(cls.savedLeadMs) || 0;
    setChip('ovClsSavedMs', savedMs > 0 ? `-${formatObsMs(savedMs)}` : '—');
    const streamTurns = Number(cls.streamedFirstBubbleTurns) || 0;
    const splitTurns = Number(cls.sentenceSplitStreamTurns) || 0;
    setChip(
      'ovClsStreamRate',
      cls.streamHitRatePct != null
        ? `${cls.streamHitRatePct}% (${streamTurns}轮 / 标点${splitTurns})`
        : '—',
    );
    if (Number(stages.firstBubbleP50Ms) > 0) {
      const savedTxt = savedMs > 0 ? ` · 提前 ${formatObsMs(savedMs)}` : '';
      badgeEl.textContent = `首泡 P50 ${formatObsMs(stages.firstBubbleP50Ms)}${savedTxt}`;
    } else if (Number(stages.totalTurnP50Ms) > 0) {
      badgeEl.textContent = `整轮 P50 ${formatObsMs(stages.totalTurnP50Ms)}`;
    } else {
      badgeEl.textContent = '极速链路已就绪';
    }
  }
  const fp = socialV2Cfg && typeof socialV2Cfg === 'object' && socialV2Cfg.fastPath
    ? socialV2Cfg.fastPath
    : null;
  if (fp) {
    document.querySelectorAll('input[data-cls-fp]').forEach((chk) => {
      const key = chk.getAttribute('data-cls-fp');
      if (key && !chk.disabled) {
        chk.checked = fp[key] !== false;
      }
    });
  }
}

let __ovClsEventsBound = false;
function ensureClientLsSpeedupEventsBound() {
  if (__ovClsEventsBound) return;
  __ovClsEventsBound = true;
  document.addEventListener('change', async (ev) => {
    const chk = ev.target?.closest?.('input[data-cls-fp]');
    if (!chk) return;
    const key = chk.getAttribute('data-cls-fp');
    if (!key) return;
    const nextVal = Boolean(chk.checked);
    chk.disabled = true;
    try {
      const res = await api('/api/socialV2/config', 'POST', {
        fastPath: { [key]: nextVal },
      });
      if (!res || res.ok === false) {
        throw new Error(res?.error || '保存提速开关失败');
      }
      if (res?.config) {
        __ovLastSocialV2Config = res.config;
        renderClientLsSpeedupPanel(lastKnownStatus?.observability?.clientLsSpeedup || null, __ovLastSocialV2Config);
      }
      showConsoleToast(`已${nextVal ? '开启' : '关闭'}免 CLI 提速项：${key}`);
    } catch (err) {
      chk.checked = !nextVal;
      showConsoleToast(`保存失败：${err?.message || err}`);
    } finally {
      chk.disabled = false;
    }
  });
  const runClsBench = async (refreshMcp) => {
    const drawer = document.getElementById('ovClientLsSpeedupDrawer');
    if (drawer && !drawer.open) drawer.open = true;
    const resEl = document.getElementById('ovClsBenchResult');
    const pingBtn = document.getElementById('btnOvClsPing');
    const mcpBtn = document.getElementById('btnOvClsRefreshMcp');
    if (pingBtn) pingBtn.disabled = true;
    if (mcpBtn) mcpBtn.disabled = true;
    if (resEl) {
      resEl.hidden = false;
      resEl.textContent = refreshMcp ? '正在通知 Antigravity LS 热刷极速精简 MCP 并探测延迟…' : '正在探测本机 Antigravity LS RPC 延迟与 MCP 工具挂载数…';
    }
    try {
      const out = await api('/api/system/client-ls-speedup/bench', 'POST', { refreshMcp });
      if (!out || (out.ok === false && !out.probe)) {
        throw new Error(out?.error || '测速接口未返回有效探测结果');
      }
      const p = out?.probe || {};
      if (out?.metrics) renderClientLsSpeedupPanel(out.metrics, __ovLastSocialV2Config);
      if (!p.connected) {
        const msg = '⚠️ 未探测到运行中的 Antigravity 客户端 LS 进程（请确认客户端已打开）。';
        if (resEl) resEl.textContent = msg;
        showConsoleToast('未探测到运行中的 Antigravity 客户端 LS 进程');
        return;
      }
      if (Number.isFinite(Number(p.rpcPingMs))) {
        const rpcEl = document.getElementById('ovClsRpcMs');
        if (rpcEl && (rpcEl.textContent === '—' || String(rpcEl.textContent || '').startsWith('RTT '))) {
          rpcEl.textContent = `RTT ${p.rpcPingMs}ms`;
        }
        const badgeEl = document.getElementById('ovClsBadge');
        if (badgeEl && (badgeEl.textContent === '待采样' || String(badgeEl.textContent || '').startsWith('LS RTT '))) {
          badgeEl.textContent = `LS RTT ${p.rpcPingMs}ms`;
        }
      }
      const slimHint = p.slimActive ? ' [client_ls_slim 极速瘦身生效]' : (p.mcpToolCount > 75 ? ' [当前仍为旧全量工具，可点右侧热刷]' : '');
      const refHint = refreshMcp ? ` · 总耗时 ${p.durationMs ?? 0}ms` : '';
      if (resEl) {
        resEl.textContent = `✅ LS RPC RTT ${p.rpcPingMs ?? '—'}ms · MCP ${p.mcpReady ? 'READY' : (p.mcpStatus || '未就绪')} · OneBot 工具数 ${p.mcpToolCount ?? 0}${slimHint}${refHint}`;
      }
      if (refreshMcp) {
        showConsoleToast(p.refreshed ? `已热刷极速 MCP · RTT ${p.rpcPingMs ?? '—'}ms` : 'LS 已响应，但热刷未确认');
      } else {
        showConsoleToast(`LS RPC 测速完成：RTT ${p.rpcPingMs ?? '—'}ms · MCP 工具数 ${p.mcpToolCount ?? 0}`);
      }
    } catch (err) {
      const errText = err?.message || String(err);
      if (resEl) resEl.textContent = `❌ 测速失败：${errText}`;
      showConsoleToast(`LS RPC 测速失败：${errText}`);
    } finally {
      if (pingBtn) pingBtn.disabled = false;
      if (mcpBtn) mcpBtn.disabled = false;
    }
  };
  document.addEventListener('click', (ev) => {
    if (ev.target?.closest?.('#btnOvClsPing')) {
      ev.preventDefault();
      runClsBench(false);
    } else if (ev.target?.closest?.('#btnOvClsRefreshMcp')) {
      ev.preventDefault();
      runClsBench(true);
    }
  });
}
ensureClientLsSpeedupEventsBound();

function renderFfmpegCapabilityStatus(ff) {
  if (!ff || typeof ff !== 'object') return;
  const available = Boolean(ff.available);
  const statEl = document.getElementById('ovStatFfmpeg');
  const chipEl = document.getElementById('ovStatFfmpegChip');
  const ovNoticeEl = document.getElementById('ovFfmpegNotice');
  const stickerNoticeEl = document.getElementById('stickerFfmpegNotice');

  if (statEl) {
    statEl.textContent = available ? '多帧网格' : '首帧降级';
    statEl.className = available ? 'ok' : '';
  }
  if (chipEl) {
    chipEl.title = available
      ? `FFmpeg 已就绪（${ff.path || 'PATH'}）：QQ 动态 GIF 自动抽帧拼成多帧网格识别`
      : '未检测到本机 ffmpeg：QQ 动态 GIF 已自动启用内置首帧 PNG 解码兜底；安装 ffmpeg 加入 PATH（或在 config.json 配置 socialV2.voice.ffmpegPath）可开启多帧网格识别与语音音量调节';
  }
  const missingHtml = '💡 <strong>未检测到 FFmpeg</strong>：QQ 动态 GIF 已自动启用<strong>内置首帧 PNG 识别兜底</strong>（不会报错拒发）；如需开启 GIF 多帧网格拼图识别、动图体积压缩与语音音量处理，请安装 <code>ffmpeg</code> 加入系统 <code>PATH</code> 或在 <code>config.json</code> 配置 <code>socialV2.voice.ffmpegPath</code>。';
  if (ovNoticeEl) {
    ovNoticeEl.hidden = available;
    if (!available) ovNoticeEl.innerHTML = missingHtml;
  }
  if (stickerNoticeEl) {
    stickerNoticeEl.hidden = false;
    stickerNoticeEl.innerHTML = available
      ? `✅ <strong>FFmpeg 动图引擎已就绪</strong>${ff.path ? `（<code>${esc(ff.path)}</code>）` : ''}：支持 QQ 动态 GIF 自动抽帧拼成多帧网格供猫猫识别，并支持表情动图压缩。`
      : missingHtml;
  }
}

let __ovLivePreviewInFlight = false;
let __lastOvLivePreviewHtml = '';
let __ovExtrasFetchAt = 0;
let __ovExtrasInFlight = false;
let __ovLastSocialV2Config = null;
let __ovLastSocialV2Slang = null;
let __ovLastWakeHourly = null;
let __ovLastDouyinStatus = null;
let __ovSelectedPresetId = '';

const OV_PRESET_LABELS = Object.freeze({
  eco: '极简省流',
  balanced: '日常均衡',
  lively: '活跃群聊',
  full: '完整模式',
  custom: '自定义配置',
});

function syncOverviewPresetFromV2(activeId) {
  const id = String(activeId || '').trim();
  __ovSelectedPresetId = OV_PRESET_LABELS[id] ? id : '';
  __ovExtrasFetchAt = 0;
  const nameEl = document.getElementById('ovPresetName');
  if (nameEl && __ovSelectedPresetId) {
    nameEl.textContent = OV_PRESET_LABELS[__ovSelectedPresetId];
  }
}

function matchesOvCustomPreset(c, customPreset) {
  if (!c || !customPreset || typeof customPreset !== 'object' || !customPreset.socialV2) return false;
  const w = c.wake || {};
  const pa = c.proactive || {};
  const stk = c.sticker || {};
  const cpV2 = customPreset.socialV2 || {};
  const cpW = cpV2.wake || {};
  const cpPa = cpV2.proactive || {};
  const cpStk = cpV2.sticker || {};
  if (Math.abs(Number(w.recommendedProbability ?? 0.05) - Number(cpW.recommendedProbability ?? 0.05)) > 0.001) return false;
  if (Number(w.maxWakePerHour ?? 12) !== Number(cpW.maxWakePerHour ?? 12)) return false;
  if ((w.preSleepWaitEnabled === true) !== (cpW.preSleepWaitEnabled === true)) return false;
  if ((pa.enabled === true) !== (cpPa.enabled === true)) return false;
  if ((pa.ownerPrivateEnabled === true) !== (cpPa.ownerPrivateEnabled === true)) return false;
  if (Math.abs(Number(stk.sendProbability ?? 1) - Number(cpStk.sendProbability ?? 1)) > 0.001) return false;
  if ((w.participationHintEnabled !== false) !== (cpW.participationHintEnabled !== false)) return false;
  if ((w.proactiveHintEnabled !== false) !== (cpW.proactiveHintEnabled !== false)) return false;
  return true;
}

function detectOverviewPresetLabel(c) {
  if (c && typeof c === 'object') {
    const saved = String(c.activePreset || '').trim();
    if (saved.startsWith('custom:')) {
      const targetId = saved.slice(7);
      const list = Array.isArray(c.customPresets) ? c.customPresets : [];
      const found = list.find((p) => p && p.id === targetId);
      if (found) {
        __ovSelectedPresetId = '';
        return found.name || '自定义预设';
      }
    }
    const explicitValid = ['eco', 'balanced', 'lively', 'full'].includes(saved)
      || (saved === 'custom' && Boolean(c.customPreset));
    if (explicitValid && OV_PRESET_LABELS[saved]) {
      __ovSelectedPresetId = saved;
      return OV_PRESET_LABELS[saved];
    }
    if (Array.isArray(c.customPresets) && c.customPresets.length > 0) {
      const hitNamed = c.customPresets.find((p) => matchesOvCustomPreset(c, p));
      if (hitNamed) return hitNamed.name || '自定义预设';
    }
  }
  if (__ovSelectedPresetId && OV_PRESET_LABELS[__ovSelectedPresetId]) {
    return OV_PRESET_LABELS[__ovSelectedPresetId];
  }
  if (!c || typeof c !== 'object') return '默认配置';
  if (matchesOvCustomPreset(c, c.customPreset)) return c.customPreset?.name || '自定义配置';
  const w = c.wake || {};
  const pa = c.proactive || {};
  const curProb = Number(w.recommendedProbability ?? 0.05);
  if (curProb <= 0.001) return '极简省流';
  if (w.preSleepWaitEnabled === true || (pa.enabled === true && curProb >= 0.075)) return '完整模式';
  if (pa.enabled === true || curProb >= 0.045) return '活跃群聊';
  return '日常均衡';
}

function setOvFlag(id, label, isOn) {
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.toggle('is-on', Boolean(isOn));
  el.title = `${label}：${isOn ? '已开启' : '已关闭'}`;
}

function renderOverviewPresetTile(cfg, paused, extra = {}) {
  const nameEl = document.getElementById('ovPresetName');
  const dotEl = document.getElementById('ovPresetDot');
  const metaEl = document.getElementById('ovPresetMeta');
  const toolsEl = document.getElementById('ovPresetTools');
  const quotaTextEl = document.getElementById('ovPresetQuotaText');
  const quotaFillEl = document.getElementById('ovPresetQuotaFill');
  if (!nameEl || !dotEl || !metaEl) return;
  if (!cfg || typeof cfg !== 'object') {
    dotEl.className = paused ? 'ov-dot is-err' : 'ov-dot is-idle';
    if (paused) nameEl.textContent = '已暂停';
    return;
  }
  const w = cfg.wake || {};
  const pa = cfg.proactive || {};
  const stk = cfg.sticker || {};
  const ttsOn = cfg.voice?.tts?.enabled === true;
  const stkOn = stk.enabled !== false;
  const kmOn = cfg.kaomoji?.enabled === true;
  const paOn = pa.enabled === true;
  const waitOn = w.preSleepWaitEnabled === true;
  const slangCfg = extra.slang || __ovLastSocialV2Slang || {};
  const slangOn = Boolean(slangCfg.autoExtract || slangCfg.autoResearch);
  const probPct = Math.round(Number(w.recommendedProbability ?? 0.05) * 100);
  const hourCap = Number(w.maxWakePerHour ?? 12);
  nameEl.textContent = detectOverviewPresetLabel(cfg);
  if (paused || cfg.enabled === false) {
    dotEl.className = 'ov-dot is-err';
  } else {
    dotEl.className = 'ov-dot is-ok';
  }
  metaEl.textContent = `接话 ${probPct}% · 限 ${hourCap}次/时`;
  metaEl.title = `随机接话概率 ${probPct}%，每小时最多唤醒 ${hourCap} 次`;

  if (toolsEl) {
    const vals = (cfg.tools && typeof cfg.tools === 'object') ? Object.values(cfg.tools) : [];
    const total = vals.length;
    const onCount = vals.filter((v) => v === true).length;
    toolsEl.textContent = total > 0 ? `工具 ${onCount}/${total}` : '工具 —';
    toolsEl.title = total > 0 ? `已开启 ${onCount} / ${total} 个工具` : '';
  }

  setOvFlag('ovFlagSticker', '表情包', stkOn);
  setOvFlag('ovFlagKaomoji', '颜文字', kmOn);
  setOvFlag('ovFlagTts', '语音', ttsOn);
  setOvFlag('ovFlagProactive', '主动冒泡', paOn);
  setOvFlag('ovFlagSlang', '黑话学习', slangOn);
  setOvFlag('ovFlagWait', '5分蹲守', waitOn);

  const wh = extra.wakeHourly || __ovLastWakeHourly;
  if (quotaTextEl && quotaFillEl) {
    if (wh && typeof wh === 'object') {
      const used = Number(wh.usedMax) || 0;
      const limit = Number(wh.limit) || hourCap;
      quotaTextEl.textContent = limit > 0 ? `本小时唤醒 ${used}/${limit}` : `本小时唤醒 ${used} 次`;
      quotaTextEl.title = `单会话过去 1 小时最高 ${used} 次，全部会话共 ${Number(wh.usedTotal) || 0} 次`;
      const pct = limit > 0 ? Math.min(100, Math.max(0, Math.round((used / limit) * 100))) : 0;
      quotaFillEl.style.width = `${pct}%`;
      quotaFillEl.className = 'ov-quota-fill'
        + (limit > 0 && used >= limit ? ' is-full' : (limit > 0 && used / limit >= 0.8 ? ' is-warn' : ''));
    } else {
      quotaTextEl.textContent = hourCap > 0 ? `本小时上限 ${hourCap} 次` : '本小时唤醒 —';
      quotaFillEl.style.width = '0%';
      quotaFillEl.className = 'ov-quota-fill';
    }
  }
}

function formatOvRelativeTime(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - n) / 1000));
  if (diffSec < 60) return '刚刚有消息';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}分钟前有消息`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}小时前有消息`;
  return `${Math.floor(diffSec / 86400)}天前有消息`;
}

function setOvChannelRowState(chipId, dotId, detailId, label, text, tone) {
  const dot = document.getElementById(dotId);
  const chip = document.getElementById(chipId);
  const detail = document.getElementById(detailId);
  if (dot) dot.className = `ov-dot ${tone || 'is-idle'}`;
  if (detail) detail.textContent = String(text || '—');
  if (chip) chip.title = `${label}：${text || '—'}（点击配置）`;
}

function renderOverviewChannelsTile(status, douyinData) {
  const sumEl = document.getElementById('ovChannelsSummary');
  const st = status && typeof status === 'object' ? status : {};
  const bili = st.bilibili || {};
  let biliText = '未登录';
  let biliTone = 'is-idle';
  if (bili.loggedIn) {
    const base = bili.enabled ? '监听中' : '已连接';
    const q = bili.quota;
    biliText = (q && Number.isFinite(Number(q.commentsLimit)))
      ? `${base} · 评论 ${Number(q.commentsUsed || 0)}/${Number(q.commentsLimit)}`
      : base;
    biliTone = 'is-ok';
  }
  setOvChannelRowState('ovChBiliChip', 'ovChBiliDot', 'ovChBiliDetail', 'B站', biliText, biliTone);

  let dyText = '空闲';
  let dyTone = 'is-idle';
  if (douyinData && typeof douyinData === 'object') {
    if (douyinData.watch?.running) {
      dyText = '刷片中';
      dyTone = 'is-active is-pulse';
    } else if (douyinData.runtime?.connected) {
      const playing = douyinData.runtime?.state?.hasVideo && douyinData.runtime?.state?.paused === false;
      if (playing) {
        dyText = '播放中';
        dyTone = 'is-active is-pulse';
      } else {
        dyText = douyinData.runtime?.windowState === 'minimized' ? '后台待命' : '已就绪';
        dyTone = 'is-ok';
      }
    }
  } else {
    const navDy = document.getElementById('navDouyinBadge')?.textContent?.trim();
    if (navDy) {
      dyText = navDy;
      if (navDy === '刷片中' || navDy === '播放中') dyTone = 'is-active is-pulse';
      else if (navDy === '已就绪' || navDy === '后台待命') dyTone = 'is-ok';
    }
  }
  setOvChannelRowState('ovChDouyinChip', 'ovChDouyinDot', 'ovChDouyinDetail', '抖音', dyText, dyTone);

  const wc = st.wechat || {};
  let wcText = '去接入 →';
  let wcTone = 'is-idle';
  if (wc.enabled) {
    if (wc.connected) {
      const rel = wc.lastPacketAt > 0 ? formatOvRelativeTime(wc.lastPacketAt) : '';
      wcText = rel ? `已连接 · ${rel}` : '已连接';
      wcTone = 'is-ok';
    } else {
      wcText = '待连接';
      wcTone = 'is-idle';
    }
  }
  setOvChannelRowState('ovChWechatChip', 'ovChWechatDot', 'ovChWechatDetail', '微信', wcText, wcTone);

  const activeCount = [biliTone, dyTone, wcTone].filter((t) => t !== 'is-idle').length;
  if (sumEl) sumEl.textContent = activeCount > 0 ? `${activeCount} / 3 活跃` : '均空闲';
}

async function refreshOverviewExtras(status, { force = false } = {}) {
  const hasTiles = document.getElementById('ovPresetTile') || document.getElementById('ovChannelsTile');
  if (!hasTiles) return;
  const paused = Boolean(status?.socialV2Paused);
  if (__ovLastSocialV2Config) {
    renderOverviewPresetTile(__ovLastSocialV2Config, paused, {
      slang: __ovLastSocialV2Slang,
      wakeHourly: __ovLastWakeHourly,
    });
  }
  renderOverviewChannelsTile(status, __ovLastDouyinStatus);

  const now = Date.now();
  if (__ovExtrasInFlight || document.hidden) return;
  if (!force && __ovExtrasFetchAt > 0 && now - __ovExtrasFetchAt < 15_000) return;
  __ovExtrasFetchAt = now;
  __ovExtrasInFlight = true;
  try {
    const [cfgSettled, dySettled] = await Promise.allSettled([
      api('/api/socialV2/config'),
      api('/api/douyin/status'),
    ]);
    if (cfgSettled.status === 'fulfilled' && cfgSettled.value?.config) {
      __ovLastSocialV2Config = cfgSettled.value.config;
      if (cfgSettled.value.slang) __ovLastSocialV2Slang = cfgSettled.value.slang;
      if (cfgSettled.value.wakeHourly) __ovLastWakeHourly = cfgSettled.value.wakeHourly;
      renderOverviewPresetTile(__ovLastSocialV2Config, Boolean(lastKnownStatus?.socialV2Paused), {
        slang: __ovLastSocialV2Slang,
        wakeHourly: __ovLastWakeHourly,
      });
      renderClientLsSpeedupPanel(lastKnownStatus?.observability?.clientLsSpeedup || null, __ovLastSocialV2Config);
    }
    if (dySettled.status === 'fulfilled' && dySettled.value?.ok) {
      __ovLastDouyinStatus = dySettled.value;
      renderOverviewChannelsTile(lastKnownStatus || status, __ovLastDouyinStatus);
    }
  } finally {
    __ovExtrasInFlight = false;
  }
}

function formatOvLiveClock(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '—';
  try {
    return new Date(n).toLocaleTimeString('zh-CN', { hour12: false });
  } catch {
    return '—';
  }
}

function summarizeOvLiveSessionName(key, sessionNames) {
  const mapped = sessionNames && typeof sessionNames === 'object' ? sessionNames[key] : '';
  if (mapped) return String(mapped);
  return String(key || '未知会话').replace(/^(qq|wechat):(group|private):/, '');
}

const OV_LIVE_TOOL_LABELS = Object.freeze({
  qq_send_message: '发送消息',
  qq_send_group_message: '发送消息',
  qq_send_private_message: '发送私聊',
  qq_reply: '引用回复',
  qq_send_burst: '分段连发',
  qq_mark_read: '标记已读',
  qq_send_sticker: '表情包',
  qq_list_stickers: '挑选表情',
  qq_get_sticker_image: '查看表情',
  qq_collect_sticker: '收藏表情',
  qq_get_unread_messages: '查看未读',
  qq_get_recent_messages: '查看消息',
  qq_get_message_detail: '查看详情',
  qq_get_message_images: '看图',
  qq_get_message_video: '看视频',
  qq_get_message_audio: '听语音',
  qq_get_forward_msg: '看转发',
  qq_speak: '发送语音',
  qq_send_poke: '拍一拍',
  qq_react_emoji: '贴表情',
  qq_memory_append: '写入记忆',
  qq_memory_query: '回忆记忆',
  qq_memory_remove: '清理记忆',
  qq_shared_memory_list: '查看共享记忆',
  qq_shared_memory_add: '写入共享记忆',
  qq_search_history: '查历史',
  qq_get_history_context: '翻聊天记录',
  qq_send_self_image: '发自拍',
  qq_send_generated_image: '生成图片',
  qq_send_web_image: '搜图发送',
  qq_codex_generate_image: '绘图',
  qq_set_wake_config: '调整潜水',
  qq_social_state: '查看群态',
  qq_get_active_members: '查看活跃群友',
  qq_get_group_members: '查看群成员',
  qq_slang_query: '查黑话',
  qq_slang_submit: '记录黑话',
  qq_trpg_sheet: 'TRPG 跑团',
  qq_roll_dice: '掷骰子',
  bili_read_video: '看B站视频',
  bili_search_videos: '搜B站',
  bili_reply_comment: 'B站回复',
  bili_send_dm: 'B站私信',
  douyin_open: '看抖音',
  douyin_open_video: '刷抖音',
  douyin_observe: '看抖音画面',
  douyin_comment_video: '抖音评论',
});

const OV_LIVE_REPLY_TOOLS = new Set([
  'qq_send_message',
  'qq_send_group_message',
  'qq_send_private_message',
  'qq_reply',
  'qq_send_burst',
  'qq_send_sticker',
  'qq_speak',
  'qq_send_poke',
  'qq_react_emoji',
  'qq_send_self_image',
  'qq_send_generated_image',
  'qq_send_web_image',
]);

function normalizeOvLiveToolName(toolName) {
  const raw = String(toolName || '').trim();
  if (!raw) return '';
  const idx = raw.lastIndexOf('__');
  return idx >= 0 ? raw.slice(idx + 2) : raw;
}

function translateOvLiveTool(toolName) {
  const base = normalizeOvLiveToolName(toolName);
  if (!base) return '调用工具';
  if (OV_LIVE_TOOL_LABELS[base]) return OV_LIVE_TOOL_LABELS[base];
  if (base.startsWith('bili_')) return 'B站互动';
  if (base.startsWith('douyin_')) return '刷抖音';
  if (base.includes('memory')) return '读写记忆';
  if (base.includes('history')) return '查历史';
  if (base.includes('sticker')) return '表情包';
  if (base.includes('image')) return '处理图片';
  return '调用工具';
}

function isOvReplyTool(toolName) {
  return OV_LIVE_REPLY_TOOLS.has(normalizeOvLiveToolName(toolName));
}

function cleanOvLiveSnippet(raw, maxLen = 60) {
  let text = String(raw ?? '');
  if (!text) return '';
  // 1) 移除完整或未闭合思考块
  text = text.replace(/<think>[\s\S]*?<\/think>/gi, ' ').replace(/<think>[\s\S]*$/gi, ' ');
  // 2) CQ 码转可读标识
  text = text
    .replace(/\[CQ:image(?:,[^\]]*)?\]/gi, '[图片]')
    .replace(/\[CQ:(?:m?face|bface|sface)(?:,[^\]]*)?\]/gi, '[表情]')
    .replace(/\[CQ:record(?:,[^\]]*)?\]/gi, '[语音]')
    .replace(/\[CQ:video(?:,[^\]]*)?\]/gi, '[视频]')
    .replace(/\[CQ:at(?:,[^\]]*)?\]/gi, '@某人')
    .replace(/\[CQ:[^\]]*\]/gi, '');
  // 3) 清理 JSON 对象碎片与字面转义换行
  for (let i = 0; i < 3; i += 1) {
    const next = text.replace(/\{[^{}]*"[^"]+"\s*:[^{}]*\}/g, ' ');
    if (next === text) break;
    text = next;
  }
  text = text.replace(/\\[nrt]/g, ' ');
  // 4) 清理 Markdown 标记
  text = text
    .replace(/```[a-zA-Z0-9_-]*/g, ' ')
    .replace(/[`*_~]+/g, '')
    .replace(/^[ \t]*[#>]+/gm, ' ');
  // 5) 压缩空白并按码点安全截断（不劈开 emoji 代理对）
  text = text.replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const chars = Array.from(text);
  if (chars.length <= maxLen) return text;
  return `${chars.slice(0, maxLen).join('').trim()}…`;
}

function extractOvToolReplyText(args) {
  let obj = args;
  if (typeof obj === 'string') {
    try { obj = JSON.parse(obj); } catch { return ''; }
  }
  if (!obj || typeof obj !== 'object') return '';
  if (typeof obj.text === 'string' && obj.text.trim()) return cleanOvLiveSnippet(obj.text);
  if (typeof obj.message === 'string' && obj.message.trim()) return cleanOvLiveSnippet(obj.message);
  if (Array.isArray(obj.messages) && obj.messages.length) {
    const first = obj.messages.find((m) => typeof m === 'string' && m.trim());
    if (first) return cleanOvLiveSnippet(first);
  }
  if (typeof obj.content === 'string' && obj.content.trim()) return cleanOvLiveSnippet(obj.content);
  return '';
}

function isOvDivingReceipt(text) {
  if (!text) return true;
  return /^(?:已标记已读|标记已读|已进入?潜水|选择潜水|继续潜水|保持潜水|保持沉默|不回复|本轮潜水|潜水|silent|ok|done)[。！!.\s]*$/i.test(text);
}

async function refreshOverviewLivePreview() {
  const box = document.getElementById('overviewLivePreviewList');
  if (!box || document.hidden || currentConsolePage !== 'overview' || __ovLivePreviewInFlight) return;
  if (!box.__catOvLiveDelegated) {
    box.__catOvLiveDelegated = true;
    box.addEventListener('click', (ev) => {
      const btn = ev.target?.closest?.('.ov-live-item[data-live-key], .ov-live-item[data-live-open]');
      if (!btn) return;
      const targetKey = btn.dataset.liveKey || '';
      setConsolePage('live', { focus: true });
      const sel = document.getElementById('liveSessionFilter');
      if (sel && targetKey) {
        const hasOpt = Array.from(sel.options || []).some((opt) => opt.value === targetKey);
        if (hasOpt) {
          sel.value = targetKey;
          sel.dispatchEvent(new Event('change'));
        }
      }
    });
  }

  __ovLivePreviewInFlight = true;
  try {
    const r = await api('/api/live/status');
    if (!r || typeof r !== 'object') return;
    const sessionNames = r.sessionNames || {};
    const byTurn = new Map();
    const history = Array.isArray(r.history) ? r.history : [];
    for (const ev of history) {
      if (!ev || typeof ev !== 'object' || ev.type === 'model_changed') continue;
      const sessionKey = String(ev.key || ev.sessionId || '').trim();
      if (!sessionKey) continue;
      const turnKey = ev.turnId ? String(ev.turnId) : `${sessionKey}:turn`;
      let item = byTurn.get(turnKey);
      if (!item) {
        item = {
          turnKey,
          sessionKey,
          model: ev.model ? String(ev.model) : '',
          ts: Number(ev.ts) || 0,
          state: 'running',
          stateLabel: '思考中',
          didReply: false,
          replyPreview: '',
          replyText: '',
          displayLine: '🤔 正在思考…',
        };
        byTurn.set(turnKey, item);
      }
      if (ev.model) item.model = String(ev.model);
      const ts = Number(ev.ts) || 0;
      if (ts > item.ts) item.ts = ts;
      const type = String(ev.type || '');
      if (type === 'turn_start' || type === 'init' || type === 'thinking_delta') {
        item.state = 'running';
        item.stateLabel = '思考中';
        if (!item.replyText && !item.replyPreview) {
          item.displayLine = '🤔 正在思考…';
        }
      } else if (type === 'text_delta') {
        const delta = String(ev.delta ?? '');
        if (delta) {
          item.state = 'running';
          item.stateLabel = '回复中';
          item.replyText = (item.replyText + delta).slice(-180);
          const cleaned = cleanOvLiveSnippet(item.replyText);
          if (cleaned) item.replyPreview = cleaned;
          item.displayLine = `💬 ${cleaned || '正在组织回复…'}`;
        }
      } else if (type === 'tool_call') {
        item.state = 'running';
        const evTool = ev.toolName || ev.tool;
        const toolLabel = translateOvLiveTool(evTool);
        item.stateLabel = toolLabel;
        if (isOvReplyTool(evTool)) {
          item.didReply = true;
          const argText = extractOvToolReplyText(ev.args);
          if (argText) item.replyPreview = argText;
        }
        item.displayLine = `🛠 正在${toolLabel}…`;
      } else if (type === 'tool_result') {
        const evTool = ev.toolName || ev.tool;
        const toolLabel = translateOvLiveTool(evTool);
        if (ev.isError) {
          item.displayLine = `⚠️ ${toolLabel}出错`;
        } else if (item.state === 'running') {
          item.stateLabel = '思考中';
          item.displayLine = item.replyPreview ? `💬 ${item.replyPreview}` : '🤔 正在思考…';
        }
      } else if (type === 'turn_end') {
        item.state = 'done';
        if (ev.status === 'ABORTED') {
          item.stateLabel = '已中止';
          item.displayLine = '⏹ 本轮已中止';
        } else {
          const respClean = cleanOvLiveSnippet(ev.response);
          const candidate = item.replyPreview || cleanOvLiveSnippet(item.replyText) || respClean;
          if (item.didReply || (candidate && !isOvDivingReceipt(candidate))) {
            item.stateLabel = '已回复';
            item.displayLine = `💬 ${candidate && !isOvDivingReceipt(candidate) ? candidate : '已完成本轮回复'}`;
          } else {
            item.stateLabel = '潜水';
            item.displayLine = '🌊 本轮选择潜水';
          }
        }
      } else if (type === 'turn_error') {
        item.state = 'error';
        item.stateLabel = '出错';
        const errClean = cleanOvLiveSnippet(ev.error, 50);
        item.displayLine = `⚠️ ${errClean || '回合执行出错'}`;
      } else if (type === 'turn_aborted') {
        item.state = 'error';
        item.stateLabel = '已中止';
        item.displayLine = '⏹ 回合已被中止';
      }
    }

    const sessions = Array.isArray(r.status?.sessions) ? r.status.sessions : [];
    const runningKeys = new Set();
    for (const s of sessions) {
      if (!s || !s.running) continue;
      const sk = String(s.key || s.sessionId || '').trim();
      if (!sk) continue;
      runningKeys.add(sk);
      const hasTurn = Array.from(byTurn.values()).some((it) => it.sessionKey === sk && it.state === 'running');
      if (!hasTurn) {
        const toolLabel = s.currentTool ? translateOvLiveTool(s.currentTool) : '';
        byTurn.set(`status:${sk}`, {
          turnKey: `status:${sk}`,
          sessionKey: sk,
          model: s.model ? String(s.model) : '',
          ts: Number(s.updatedAt) || Date.now(),
          state: 'running',
          stateLabel: toolLabel || '思考中',
          didReply: false,
          replyPreview: '',
          replyText: '',
          displayLine: toolLabel ? `🛠 正在${toolLabel}…` : '🤔 正在思考…',
        });
      }
    }

    for (const it of byTurn.values()) {
      if (it.state === 'running' && !runningKeys.has(it.sessionKey)) {
        it.state = 'done';
        const candidate = it.replyPreview || cleanOvLiveSnippet(it.replyText);
        if (it.didReply || (candidate && !isOvDivingReceipt(candidate))) {
          it.stateLabel = '已回复';
          it.displayLine = `💬 ${candidate && !isOvDivingReceipt(candidate) ? candidate : '已完成本轮回复'}`;
        } else {
          it.stateLabel = '潜水';
          it.displayLine = '🌊 本轮选择潜水';
        }
      }
    }

    const items = Array.from(byTurn.values())
      .sort((a, b) => (b.ts - a.ts))
      .slice(0, 1);
    const activeCount = Number.isFinite(Number(r.status?.activeTurns))
      ? Number(r.status.activeTurns)
      : runningKeys.size;

    const headBadge = document.getElementById('ovLiveBadge');
    if (headBadge) {
      headBadge.className = activeCount > 0 ? 'pill b' : 'pill';
      headBadge.textContent = activeCount > 0 ? `思考中 (${activeCount})` : '待命中';
    }

    const nextHtml = items.length
      ? items.map((it) => {
          const name = summarizeOvLiveSessionName(it.sessionKey, sessionNames);
          const itemCls = it.state === 'running' ? ' is-running' : (it.state === 'error' ? ' is-error' : '');
          const dotCls = it.state === 'running'
            ? 'ov-dot is-active is-pulse'
            : (it.state === 'error' ? 'ov-dot is-err' : 'ov-dot is-ok');
          return `<button type="button" class="ov-live-item${itemCls}" data-live-key="${esc(it.sessionKey)}" title="点击进入实时围观（${esc(it.stateLabel)}）">`
            + `<div class="ov-tile-kicker"><span>💬 最新动态</span><span class="ov-tile-kicker-right"><span class="ov-tile-time">${esc(formatOvLiveClock(it.ts))}</span><span class="ov-tile-arrow" aria-hidden="true">↗</span></span></div>`
            + `<div class="ov-tile-main"><i class="${dotCls}"></i><span class="ov-tile-val">${esc(name)}</span><span class="ov-tile-state">${esc(it.stateLabel)}</span></div>`
            + `<div class="ov-tile-sub"><span class="ov-tile-ellipsis">${esc(it.displayLine || '—')}</span></div>`
            + `</button>`;
        }).join('')
      : '<button type="button" class="ov-live-item is-idle" data-live-open="1" title="点击进入实时围观">'
        + '<div class="ov-tile-kicker"><span>💬 最新动态</span><span class="ov-tile-kicker-right"><span class="ov-tile-time">—</span><span class="ov-tile-arrow" aria-hidden="true">↗</span></span></div>'
        + '<div class="ov-tile-main"><i class="ov-dot is-idle"></i><span class="ov-tile-val">安静待命中</span></div>'
        + '<div class="ov-tile-sub"><span class="ov-tile-ellipsis">收到消息后在此实时预览最新动态</span></div>'
        + '</button>';

    if (nextHtml !== __lastOvLivePreviewHtml) {
      __lastOvLivePreviewHtml = nextHtml;
      box.innerHTML = nextHtml;
    }
  } catch {} finally {
    __ovLivePreviewInFlight = false;
  }
}

function setSidebarMonitorRow(rowId, dotId, nameId, valId, name, state, valText) {
  const row = document.getElementById(rowId);
  const dot = document.getElementById(dotId);
  const nameEl = document.getElementById(nameId);
  const valEl = document.getElementById(valId);
  if (nameEl && name != null) nameEl.textContent = String(name);
  if (valEl && valText != null) valEl.textContent = String(valText);
  if (dot) {
    dot.className = 'sm-ico' + (state ? ' ' + state : '');
  }
  if (row) {
    row.classList.toggle('is-err', state === 'err');
    row.classList.toggle('is-warn', state === 'warn');
  }
}

let bridgeUptimeBaseSec = null;
let bridgeUptimeSyncedAtMs = 0;
let bridgeUptimeTicker = null;

function getLiveBridgeUptimeSec() {
  if (bridgeUptimeBaseSec === null) return null;
  return bridgeUptimeBaseSec + Math.max(0, Math.floor((Date.now() - bridgeUptimeSyncedAtMs) / 1000));
}

function tickBridgeUptimeDisplay() {
  if (document.hidden) return;
  const sec = getLiveBridgeUptimeSec();
  if (sec === null) return;
  const formatted = formatObsUptime(sec);
  const smVal = document.getElementById('smValBridge');
  if (smVal && smVal.textContent !== formatted) smVal.textContent = formatted;
  const obsUp = document.getElementById('obsUptimeText');
  if (obsUp && currentConsolePage === 'overview') {
    if (obsUp.textContent !== formatted) obsUp.textContent = formatted;
  }
}

function syncBridgeUptimeClock(uptimeSec) {
  if (uptimeSec == null || !Number.isFinite(Number(uptimeSec))) {
    bridgeUptimeBaseSec = null;
    if (bridgeUptimeTicker) {
      clearInterval(bridgeUptimeTicker);
      bridgeUptimeTicker = null;
    }
    return;
  }
  bridgeUptimeBaseSec = Math.max(0, Math.floor(Number(uptimeSec)));
  bridgeUptimeSyncedAtMs = Date.now();
  if (!document.hidden && !bridgeUptimeTicker) {
    bridgeUptimeTicker = setInterval(tickBridgeUptimeDisplay, 1000);
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (bridgeUptimeTicker) {
      clearInterval(bridgeUptimeTicker);
      bridgeUptimeTicker = null;
    }
  } else if (bridgeUptimeBaseSec !== null) {
    tickBridgeUptimeDisplay();
    if (!bridgeUptimeTicker) {
      bridgeUptimeTicker = setInterval(tickBridgeUptimeDisplay, 1000);
    }
  }
});

function setSidebarMonitorPill(state, text) {
  const pill = document.getElementById('smPill');
  const titleEl = document.getElementById('smTitle');
  if (pill) pill.className = 'sm-pill' + (state ? ' ' + state : '');
  if (titleEl) titleEl.textContent = text;
}

function renderSidebarServiceMonitor(status) {
  const leadDot = document.getElementById('smLeadDot');
  const titleEl = document.getElementById('smTitle');
  if (!leadDot || !titleEl) return;

  if (!status || typeof status !== 'object') {
    syncBridgeUptimeClock(null);
    setSidebarMonitorPill('err', '离线');
    setSidebarMonitorRow('smRowOnebot', 'smDotOnebot', 'smNameOnebot', 'smValOnebot', 'OneBot', 'err', '未知');
    setSidebarMonitorRow('smRowEngine', 'smDotEngine', 'smNameEngine', 'smValEngine', 'AGY 引擎', 'err', '离线');
    setSidebarMonitorRow('smRowBridge', 'smDotBridge', 'smNameBridge', 'smValBridge', 'Bridge', 'err', '已断开');
    return;
  }

  // 1. OneBot 客户端状态
  const ob = status.onebot || {};
  const obName = ob.implementation?.app_name ? String(ob.implementation.app_name) : 'OneBot';
  const obState = (ob.connected && !ob.degraded) ? 'ok' : (ob.connected && ob.degraded ? 'warn' : 'err');
  const obVal = obState === 'ok' ? '在线' : (obState === 'warn' ? '告警' : '离线');
  setSidebarMonitorRow('smRowOnebot', 'smDotOnebot', 'smNameOnebot', 'smValOnebot', obName, obState, obVal);

  // 2. 推理引擎状态
  const isAgy = (status.backend || currentBackend) === 'agy-cli';
  const agy = status.agy || {};
  const useClientLs = isAgy && agy.backend === 'client-ls';
  const ready = status.dshReady !== undefined ? Boolean(status.dshReady) : Boolean(status.dshConnected);
  const engineReady = isAgy
    ? (agy.engineReady !== undefined
      ? Boolean(agy.engineReady)
      : (useClientLs ? Boolean(agy.clientLsConnected) : (agy.binaryExists !== undefined ? Boolean(agy.binaryExists) : ready)))
    : ready;
  const activeTurns = Number.isFinite(Number(agy.activeTurns)) ? Number(agy.activeTurns) : 0;
  const engName = isAgy ? (useClientLs ? 'AGY 内置' : 'AGY CLI') : '推理引擎';
  const engState = engineReady ? 'ok' : 'err';
  const engVal = engineReady ? (activeTurns > 0 ? `思考中 (${activeTurns})` : '运行中') : '未就绪';
  setSidebarMonitorRow('smRowEngine', 'smDotEngine', 'smNameEngine', 'smValEngine', engName, engState, engVal);

  // 3. Bridge 桥接运行状态与运行时长
  const uptimeSec = status.observability?.uptimeSec;
  syncBridgeUptimeClock(uptimeSec);
  const liveSec = getLiveBridgeUptimeSec();
  const bridgeVal = liveSec != null ? formatObsUptime(liveSec) : '运行中';
  setSidebarMonitorRow('smRowBridge', 'smDotBridge', 'smNameBridge', 'smValBridge', 'Bridge', 'ok', bridgeVal);

  // 顶部总览结论
  const states = [obState, engState, 'ok'];
  if (states.includes('err')) {
    setSidebarMonitorPill('err', '异常');
  } else if (states.includes('warn')) {
    setSidebarMonitorPill('warn', '告警');
  } else {
    setSidebarMonitorPill('ok', '正常');
  }
}

document.getElementById('sidebarServiceMonitor')?.addEventListener('click', () => {
  if (typeof setConsolePage === 'function') setConsolePage('overview');
});

let lastOverviewCostFetchAt = 0;

async function refreshOverviewCostMetric({ force = false } = {}) {
  const costEl = document.getElementById('metricOverviewCost');
  const hintEl = document.getElementById('metricOverviewCostHint');
  if (!costEl || !hintEl) return;
  const now = Date.now();
  if (!force && lastOverviewCostFetchAt > 0 && now - lastOverviewCostFetchAt < 10_000) return;
  lastOverviewCostFetchAt = now;
  try {
    const [sumSettled, seriesSettled] = await Promise.allSettled([
      api('/api/tokens/summary?limit=1'),
      api('/api/tokens/series?hours=24&buckets=48'),
    ]);
    if (sumSettled.status !== 'fulfilled' || !sumSettled.value) {
      throw new Error('summary failed');
    }
    const r = sumSettled.value;
    const t = r?.totals || {};
    const sym = r?.symbol || '$';
    const totalCostText = typeof usageMoney === 'function'
      ? usageMoney(t.cost, sym)
      : `${sym}${Number(t.cost || 0).toFixed(2)}`;

    const seriesRes = seriesSettled.status === 'fulfilled' ? seriesSettled.value : null;
    let todayCost = null;
    if (seriesRes && Array.isArray(seriesRes.buckets)) {
      const startOfDay = new Date();
      startOfDay.setHours(0, 0, 0, 0);
      const todayMs = startOfDay.getTime();
      let sum = 0;
      for (const b of seriesRes.buckets) {
        const bt = Number(b?.t);
        if (Number.isFinite(bt) && bt >= todayMs) {
          sum += Number(b?.cost) || 0;
        }
      }
      todayCost = sum;
    }
    const todaySym = seriesRes?.symbol || sym;
    const todayCostText = todayCost !== null
      ? (typeof usageMoney === 'function' ? usageMoney(todayCost, todaySym) : `${todaySym}${Number(todayCost).toFixed(2)}`)
      : totalCostText;

    costEl.textContent = todayCostText;
    hintEl.textContent = `累计花费 ${totalCostText} ↗`;
  } catch {
    if (costEl.textContent === '—') hintEl.textContent = '查看用量详情 ↗';
  }
}

function updateOverview(status, modeLabel) {
  lastKnownStatus = status;
  const pv = status?.pluginVersion && typeof status.pluginVersion === 'object' ? status.pluginVersion : null;
  const dispVer = String(pv?.displayVersion || status?.version || pv?.version || '').trim();
  if (dispVer) {
    const isBetaLoc = pv?.channel === 'beta' || /-(?:beta|alpha|rc|preview)\b/i.test(String(pv?.version || dispVer));
    const verTxt = isBetaLoc && !dispVer.toLowerCase().includes('beta') ? `v${dispVer}·β` : `v${dispVer}`;
    const brandBadge = document.getElementById('brandVerBadge');
    if (brandBadge) brandBadge.textContent = verTxt;
    const footerBadge = document.getElementById('footerVerBadge');
    if (footerBadge) footerBadge.textContent = verTxt;
    const updLabel = document.getElementById('updateBtnLabel');
    const openUpdBtn = document.getElementById('openUpdaterBtn');
    if (updLabel && !openUpdBtn?.classList.contains('has-update')) {
      updLabel.textContent = `⬆ ${verTxt}`;
    }
  }
  if (status.backend) currentBackend = String(status.backend);
  const isAgy = currentBackend === 'agy-cli';
  applyBackendBranding(status);
  const connection = document.getElementById('statusText');
  const metricDsh = document.getElementById('metricDsh');
  const metricDshHint = document.getElementById('metricDshHint');
  const ready = status.dshReady !== undefined ? Boolean(status.dshReady) : Boolean(status.dshConnected);
  if (isAgy) {
    const agy = status.agy || {};
    const useClientLs = agy.backend === 'client-ls';
    const agyReady = agy.engineReady !== undefined
      ? Boolean(agy.engineReady)
      : (useClientLs ? Boolean(agy.clientLsConnected) : (agy.binaryExists !== undefined ? Boolean(agy.binaryExists) : ready));
    const activeTurns = Number.isFinite(Number(agy.activeTurns)) ? Number(agy.activeTurns) : currentActiveTurns;
    updateLiveActiveBadge(activeTurns);
    if (agy.defaultModel) updateLiveModelChip(agy.defaultModel, agy.defaultEffort);
    if (!agyReady) {
      connection.textContent = useClientLs ? '客户端引擎未连接' : 'AGY CLI 未就绪';
      connection.className = 'status-badge offline';
      if (metricDsh) { metricDsh.textContent = '未就绪'; metricDsh.className = 'err'; }
      if (metricDshHint) {
        metricDshHint.textContent = useClientLs
          ? '请保持 Google Antigravity 客户端窗口开启，或在接入页切换引擎'
          : '未检测到 agy CLI，推荐在「机器人接入」页切换为客户端内置引擎';
      }
    } else if (activeTurns > 0) {
      connection.textContent = `${useClientLs ? '客户端引擎' : 'AGY CLI'} 思考中 (${activeTurns})`;
      connection.className = 'status-badge online';
      if (metricDsh) { metricDsh.textContent = `思考中 (${activeTurns})`; metricDsh.className = 'ok'; }
      if (metricDshHint) metricDshHint.textContent = `${agy.defaultModel || currentLiveModel || 'Antigravity'} · ${activeTurns} 个活跃回合`;
    } else {
      connection.textContent = useClientLs ? '客户端引擎就绪' : 'AGY CLI (Ultra) 就绪';
      connection.className = 'status-badge online';
      if (metricDsh) { metricDsh.textContent = useClientLs ? '内置引擎就绪' : 'AGY CLI 就绪'; metricDsh.className = 'ok'; }
      if (metricDshHint) metricDshHint.textContent = `${agy.defaultModel || currentLiveModel || 'Antigravity'} · ${useClientLs ? '免 CLI 直连' : '随时响应'}`;
    }
    if (currentConsolePage === 'live' && !document.hidden && typeof ensureLiveStream === 'function') ensureLiveStream();
  } else {
    connection.textContent = ready ? '推理引擎已连接' : '推理引擎未连接';
    connection.className = 'status-badge ' + (ready ? 'online' : 'offline');
    if (metricDsh) { metricDsh.textContent = ready ? '已连接' : '未连接'; metricDsh.className = ready ? 'ok' : 'err'; }
    if (metricDshHint) metricDshHint.textContent = ready ? '桥接状态已同步' : '请检查客户端推理引擎状态';
  }
  if (typeof syncLiveInjectWhitelist === 'function') {
    syncLiveInjectWhitelist(status.allowGroups || [], status.allowPrivate || []);
  }
  const obStatus = status.onebot || status.onebot;
  renderOnebotHealth(obStatus);
  renderObservabilityCard(status.observability);
  if (status.ffmpeg && typeof status.ffmpeg === 'object') {
    renderFfmpegCapabilityStatus(status.ffmpeg);
  }
  if (typeof renderBiliNavBadge === 'function') renderBiliNavBadge(status.bilibili);
  const wxWsEl = document.getElementById('wxDualWsUrl');
  if (wxWsEl && status.wechat?.wsUrl) {
    wxWsEl.textContent = String(status.wechat.wsUrl);
  }
  if (typeof evaluateObQuotaRisk === 'function') evaluateObQuotaRisk();
  const banner = document.getElementById('onboardingQuickBanner');
  if (banner) {
    const hasAllow = ((status.allowGroups || []).length > 0) || ((status.allowPrivate || []).length > 0) || Boolean(status.ownerQQ);
    const obConn = Boolean(obStatus && obStatus.connected);
    banner.hidden = obConn && hasAllow;
    const bannerBtn = document.getElementById('onboardingBannerBtn');
    if (!obConn) {
      document.getElementById('onboardingBannerTitle').textContent = '🔌 第一步：接入你的 OneBot v11 机器人（NapCat / LLOneBot / Lagrange）';
      document.getElementById('onboardingBannerDesc').textContent = status.reverseWsUrl
        ? `推荐直接在机器人客户端添加反向 WebSocket 地址：${status.reverseWsUrl}，或点击右侧按钮进入向导配置。`
        : '点击右侧按钮打开可视化接入向导，支持反向/正向 WebSocket 热切换与一键测试。';
      if (bannerBtn) {
        bannerBtn.dataset.view = 'onboarding';
        bannerBtn.textContent = '打开接入向导 →';
      }
    } else if (!hasAllow) {
      document.getElementById('onboardingBannerTitle').textContent = '✅ OneBot 机器人已连上！还差最后一步：勾选白名单群或管理员 QQ';
      document.getElementById('onboardingBannerDesc').textContent = '为安全起见默认不响应未授权群聊，点击右侧按钮直接勾选要让猫猫进驻的 QQ 群。';
      if (bannerBtn) {
        bannerBtn.dataset.view = 'sessions';
        bannerBtn.dataset.target = 'section-sessions';
        bannerBtn.textContent = '前往勾选白名单 →';
      }
    }
  }
  const ovRole = document.getElementById('metricOverviewRole');
  const ovRoleHint = document.getElementById('metricOverviewRoleHint');
  if (ovRole) ovRole.textContent = status.role || '默认人格';
  if (ovRoleHint) {
    const stateText = status.roleMode === 'silent' ? '已静默' : '发言中';
    ovRoleHint.textContent = `${stateText} · 切换角色 ↗`;
  }
  if (currentConsolePage === 'overview' || lastOverviewCostFetchAt === 0) {
    void refreshOverviewCostMetric();
  }
  if (currentConsolePage === 'overview' || __ovExtrasFetchAt === 0) {
    void refreshOverviewExtras(status);
  }
  document.getElementById('accessSummary').textContent = '管理员 ' + (status.ownerQQ || '未设置') + ' · ' + (status.allowGroups || []).length + ' 个白名单群 · ' + (status.allowPrivate || []).length + ' 位白名单好友';
  document.getElementById('lastUpdated').textContent = '状态同步于 ' + new Date().toLocaleTimeString('zh-CN', { hour12: false });
  document.getElementById('connectionAlert').hidden = true;
  const silent = status.roleMode === 'silent';
  for (const [id, active] of [['silentOn', silent], ['silentOff', !silent]]) {
    const button = document.getElementById(id);
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  }
  renderSidebarServiceMonitor(status);
}
function setConnectionError(error) {
  document.getElementById('statusText').className = 'status-badge offline';
  const mDsh = document.getElementById('metricDsh');
  const mDshHint = document.getElementById('metricDshHint');
  if (mDsh) { mDsh.textContent = '连接中断'; mDsh.className = 'err'; }
  if (mDshHint) mDshHint.textContent = '当前状态可能已过期';
  // 上游健康也一起过期：桥接都联系不上时，别让上一次的 OneBot 网关 结论继续挂着。
  document.getElementById('metricOnebot').textContent = '未知';
  document.getElementById('metricOnebot').className = '';
  document.getElementById('metricOnebotHint').textContent = '当前状态可能已过期';
  document.getElementById('onebotWarn').style.display = 'none';
  const alert = document.getElementById('connectionAlert');
  alert.textContent = error.message === '未授权' ? '访问令牌无效或已取消输入。请使用启动日志中的控制台链接重新打开。' : '无法连接桥接服务，当前显示的是上次同步结果。请检查桥接是否运行，或刷新页面重试。';
  alert.hidden = false;
  renderSidebarServiceMonitor(null);
}
document.getElementById('refreshConsole').addEventListener('click', async function () {
  if (!(await uiConfirm('确定重启插件后台服务吗？\n白名单、角色卡与猫猫记忆均会完整保留。'))) return;
  this.disabled = true;
  if (typeof showConsoleToast === 'function') {
    showConsoleToast('🔄 正在重启插件后台…');
  }
  try {
    try {
      await api('/api/restart?recycle=1', 'POST', {});
    } catch {}
    await new Promise((r) => setTimeout(r, 1200));
    let restarted = false;
    for (let i = 0; i < 18; i += 1) {
      try {
        const st = await api('/api/status');
        if (st?.ok !== false) {
          restarted = true;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 800));
    }
    if (restarted) {
      if (typeof window.triggerPageCardCascade === 'function') {
        window.triggerPageCardCascade(currentConsolePage);
      }
      const tasks = [refresh(), refreshSessions(), refreshPending(), refreshSocialStatus(), refreshV2Activity(), refreshDshModel(false), refreshOverviewCostMetric({ force: true })];
      if (currentConsolePage === 'persona') {
        tasks.push(refreshRoles({ force: true }));
        if (typeof refreshSharedMemory === 'function') tasks.push(refreshSharedMemory({ fillForm: false }));
      }
      if (currentConsolePage === 'memory' && typeof refreshSqliteMemoryOverview === 'function') {
        tasks.push(refreshSqliteMemoryOverview());
      }
      if (currentConsolePage === 'sessions') {
        if (typeof loadOnboardingConfig === 'function') tasks.push(loadOnboardingConfig());
        if (typeof fetchContactsQuietly === 'function') tasks.push(fetchContactsQuietly({ manual: false }));
      }
      if (currentConsolePage === 'bilibili' && typeof refreshBiliAdmin === 'function') tasks.push(refreshBiliAdmin({ verify: true, fillForm: false }));
      if (currentConsolePage === 'douyin' && typeof refreshDouyinAdmin === 'function') tasks.push(refreshDouyinAdmin({ fillForm: false }));
      if (currentConsolePage === 'live' && typeof refreshLiveStatus === 'function') tasks.push(refreshLiveStatus());
      await Promise.allSettled(tasks);
      if (typeof showConsoleToast === 'function') {
        showConsoleToast('✅ 插件已重启完成');
      }
    } else if (typeof showConsoleToast === 'function') {
      showConsoleToast('⚠️ 重启指令已发送，后台仍在启动中，请稍候片刻');
    }
  } finally {
    this.disabled = false;
  }
});

// Attach real accessible names to the original form controls, including paired min/max inputs.
document.querySelectorAll('input,select,textarea').forEach(input => {
  if (input.labels?.length || input.hasAttribute('aria-label')) return;
  let label = input.previousElementSibling;
  while (label && label.tagName !== 'LABEL') label = label.previousElementSibling;
  if (label) {
    const siblings = [];
    let next = label.nextElementSibling;
    while (next && next.tagName !== 'LABEL') {
      if (next.matches('input,select,textarea')) siblings.push(next);
      next = next.nextElementSibling;
    }
    input.setAttribute('aria-label', label.textContent.trim() + (siblings.length > 1 ? (siblings.indexOf(input) === 0 ? '（下限）' : '（上限）') : ''));
  } else {
    const names = { consoleTokenInput: '新的控制台访问令牌', closedPreset: '封闭 Agent 预设', tsKind: '测试消息目标类型', sStateKey: '一代仿真会话', v2SessionSelect: '发言模式白名单会话', slangLimitCand: '候选词显示数量', slangLimitConfirmed: '已确认词显示数量', slangLimitRejected: '已拒绝词显示数量', dshModelSelect: '模型选择', dshEffortSelect: '思考强度', liveSessionFilter: '实时围观会话筛选', liveInjectSelect: '插话目标会话选择', liveInjectKey: '插话目标会话 key', liveInjectText: '管理员插话指令' };
    input.setAttribute('aria-label', names[input.id] || input.placeholder || input.closest('section')?.querySelector('h2')?.textContent || '设置');
  }
});
const primaryActions = ['roleSet','roleCreate','socialSave','v2ConfigSave','v2ConfigSaveTop','secSave','consoleTokenSave','tsSend','slangAdd','slangConfigSave','slangModalDirectConfirm','dshEffortSave','liveInjectSend'];
primaryActions.forEach(id => document.getElementById(id)?.classList.add('primary'));
document.querySelectorAll('.meta[id$="Msg"], .meta[id$="Msg2"]').forEach(el => el.setAttribute('role','status'));
document.getElementById('section-mode').querySelector('h2').dataset.note = '选择后即时生效';
document.getElementById('section-activity').querySelector('h2').dataset.note = '每 3 秒自动同步';

const searchInput = document.getElementById('consoleSearch');
const searchResults = document.getElementById('searchResults');
const featureIndex = [];
document.querySelectorAll('section[data-page]').forEach(section => {
  if (section.style.display === 'none') return;
  const page = section.dataset.page;
  const secTitle = section.querySelector('h2')?.textContent || section.querySelector('strong')?.textContent || page;
  featureIndex.push({ page, label: secTitle, target: section });
  section.querySelectorAll('details.settings-group>summary,input,textarea,select').forEach(el => {
    if (el.closest('[hidden]')) return;
    const det = el.closest('details.settings-group');
    if (det && (det.hidden || det.style.display === 'none')) return;
    let label = el.tagName === 'SUMMARY' ? el.textContent : (el.getAttribute('aria-label') || el.labels?.[0]?.textContent || el.placeholder);
    if (label) featureIndex.push({ page, label: label.trim(), target: el });
  });
});
const openUpdaterSearchBtn = document.getElementById('openUpdaterBtn');
if (openUpdaterSearchBtn) {
  featureIndex.push({
    page: 'operations',
    label: '插件版本与在线升级控制（含 Beta 尝鲜版独立开关）',
    target: openUpdaterSearchBtn,
    openUpdaterModal: true,
  });
}
function closeConsoleSearch() { searchResults.hidden = true; searchInput.setAttribute('aria-expanded','false'); }
searchInput.addEventListener('input', () => {
  const query = searchInput.value.trim().toLowerCase();
  searchResults.replaceChildren();
  if (!query) return closeConsoleSearch();
  const matches = featureIndex.filter(entry => ((consolePages[entry.page]?.[0] || entry.page) + entry.label + entry.target.id).toLowerCase().includes(query)).slice(0,12);
  if (!matches.length) { const empty = document.createElement('p'); empty.textContent = '未找到匹配功能，试试「唤醒」「白名单」或「表情」。'; searchResults.append(empty); }
  matches.forEach(entry => {
    const button = document.createElement('button');
    const title = document.createElement('span'); title.textContent = entry.label;
    const caption = document.createElement('small'); caption.textContent = entry.openUpdaterModal ? '升级控制面板' : (consolePages[entry.page]?.[0] || entry.page);
    button.append(title,caption);
    button.addEventListener('click', () => {
      if (entry.openUpdaterModal) {
        closeConsoleSearch();
        openUpdaterSearchBtn.click();
        return;
      }
      setConsolePage(entry.page);
      let ancestor = entry.target.closest('details');
      while (ancestor) { ancestor.open = true; ancestor = ancestor.parentElement.closest('details'); }
      if (entry.target.closest('.slang-panel')) {
        const panels = { slangPanelCandidate: 'candidate', slangPanelConfirmed: 'confirmed', slangPanelRejected: 'rejected' };
        setSlangTab(panels[entry.target.closest('.slang-panel').id]);
      }
      entry.target.scrollIntoView({ block:'center', behavior:'instant' });
      if (!entry.target.hasAttribute('tabindex') && !entry.target.matches('input,textarea,select,button,summary')) entry.target.tabIndex = -1;
      entry.target.focus({ preventScroll:true });
      entry.target.classList.add('search-highlight');
      setTimeout(() => entry.target.classList.remove('search-highlight'), 2000);
    });
    searchResults.append(button);
  });
  searchResults.hidden = false;
  searchInput.setAttribute('aria-expanded','true');
});
searchInput.addEventListener('keydown', event => {
  if (event.key === 'Escape') closeConsoleSearch();
  if ((event.key === 'ArrowDown' || event.key === 'Enter') && !searchResults.hidden) { event.preventDefault(); searchResults.querySelector('button')?.focus(); }
});
document.addEventListener('click', event => { if (!event.target.closest('.search-wrap')) closeConsoleSearch(); });
searchResults.addEventListener('keydown', event => { if (event.key === 'Escape') { closeConsoleSearch(); searchInput.focus(); } });

// Keyboard support for the existing editor dialog without replacing its save flow.
let modalPreviousFocus;
const slangOverlay = document.getElementById('slangModalOverlay');
new MutationObserver(() => {
  if (slangOverlay.classList.contains('open')) {
    modalPreviousFocus = document.activeElement;
    document.getElementById('slangModalMeaning').focus();
  } else modalPreviousFocus?.focus();
}).observe(slangOverlay, { attributes:true, attributeFilter:['class'] });
slangOverlay.addEventListener('keydown', event => {
  if (event.key === 'Escape') { event.preventDefault(); closeSlangModal(); }
  if (event.key === 'Tab') {
    const controls = [...slangOverlay.querySelectorAll('button,input,textarea,select')].filter(el => !el.disabled && el.getClientRects().length);
    const first = controls[0], last = controls.at(-1);
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  }
});
const tokenToggle = document.createElement('button');
tokenToggle.id = 'consoleTokenToggle'; tokenToggle.className = 'small'; tokenToggle.textContent = '显示令牌'; tokenToggle.type = 'button'; tokenToggle.setAttribute('aria-pressed','false');
tokenToggle.addEventListener('click', () => {
  const input = document.getElementById('consoleTokenInput');
  const visible = input.type === 'password';
  input.type = visible ? 'text' : 'password';
  tokenToggle.textContent = visible ? '隐藏令牌' : '显示令牌';
  tokenToggle.setAttribute('aria-pressed',String(visible));
});

document.addEventListener('click', async (event) => {
  const triggerBtn = event.target?.closest?.('[data-trigger-click]');
  if (triggerBtn) {
    const target = document.getElementById(triggerBtn.dataset.triggerClick || '');
    if (target) target.click();
    return;
  }
  const btn = event.target?.closest?.('button.console-log-copy[data-copy-pre]');
  if (!btn) return;
  const targetId = btn.dataset.copyPre || '';
  const pre = targetId ? document.getElementById(targetId) : null;
  const text = (pre?.textContent || '').trim();
  if (!text) return;
  let copied = false;
  if (typeof copyTextWithFallback === 'function') {
    copied = await copyTextWithFallback(text);
  } else if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch {}
  }
  if (copied) {
    const prev = btn.textContent;
    btn.textContent = '已复制';
    if (typeof showConsoleToast === 'function') showConsoleToast('✅ 已复制日志内容');
    setTimeout(() => {
      if (btn.textContent === '已复制') btn.textContent = prev || '复制';
    }, 1500);
  } else if (typeof showConsoleToast === 'function') {
    showConsoleToast('⚠️ 复制失败，请手动选中复制');
  }
});

// 全局快捷键：Ctrl+K / / 快速聚焦搜索；Esc 关闭抽屉或弹窗
document.addEventListener('keydown', (event) => {
  const key = String(event.key || '');
  const lowKey = key.toLowerCase();
  if ((event.ctrlKey || event.metaKey) && lowKey === 'k') {
    if (searchInput) {
      event.preventDefault();
      searchInput.focus();
      searchInput.select?.();
    }
    return;
  }
  const activeTag = document.activeElement?.tagName;
  const isEditable = activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT' || document.activeElement?.isContentEditable;
  if (key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey && !isEditable) {
    if (searchInput) {
      event.preventDefault();
      searchInput.focus();
    }
    return;
  }
  if (key === 'Escape') {
    if (searchResults && !searchResults.hidden) {
      closeConsoleSearch();
      return;
    }
    const drawer = document.getElementById('sessionDetailDrawer');
    if (drawer && drawer.classList.contains('is-open') && typeof closeSessionDetailDrawer === 'function') {
      closeSessionDetailDrawer();
      return;
    }
    const stickerOverlay = document.getElementById('stickerEditModalOverlay');
    if (stickerOverlay && stickerOverlay.classList.contains('open') && typeof closeStickerEditModal === 'function') {
      closeStickerEditModal();
      return;
    }
    for (const overlayId of ['feedbackModalOverlay', 'updateModalOverlay']) {
      const ov = document.getElementById(overlayId);
      if (ov && ov.classList.contains('open')) {
        ov.classList.remove('open');
        return;
      }
    }
  }
});

// 独立配置页表单改动微提示
function bindSectionDirtyButton(sectionId, btnId) {
  const btn = document.getElementById(btnId);
  const sec = (sectionId ? document.getElementById(sectionId) : null) || btn?.closest?.('section, [data-page]') || null;
  if (!sec || !btn || btn.__catDirtyBound) return;
  btn.__catDirtyBound = true;
  const markDirty = (ev) => {
    if (!ev.isTrusted) return;
    if (ev.target && ev.target.closest('button')) return;
    btn.classList.add('is-dirty-hint');
  };
  sec.addEventListener('input', markDirty);
  sec.addEventListener('change', markDirty);
  btn.addEventListener('click', () => btn.classList.remove('is-dirty-hint'));
}
bindSectionDirtyButton('section-bili-config', 'biliSaveConfigBtn');
bindSectionDirtyButton('section-douyin-config', 'dySaveCfgBtn');
bindSectionDirtyButton('section-ncm-config', 'ncmSaveCfgBtn');
bindSectionDirtyButton('section-shared-memory', 'smSaveCfgBtn');
bindSectionDirtyButton('section-bot-permissions', 'permSaveBtn');

document.getElementById('consoleTokenInput').after(tokenToggle);
