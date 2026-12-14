let toastTimer;
let toastHideTimer;
function inferConsoleToastKind(msg) {
  const s = String(msg || '').trim();
  if (/^(?:✅|🟢)/.test(s) || s.includes('成功') || s.includes('已保存') || s.includes('已复制') || s.includes('已完成')) return 'ok';
  if (s.startsWith('❌') || s.includes('失败') || s.includes('错误')) return 'err';
  if (/^(?:⚠️|⚠|🟡)/.test(s) || s.includes('警告')) return 'warn';
  return 'info';
}
function stripLeadingToastEmoji(msg) {
  const raw = String(msg ?? '');
  const root = typeof document !== 'undefined' ? document.documentElement : null;
  const variant = root?.dataset?.themeVariant || '';
  if (variant === 'google-dark' || variant === 'google-light') return raw;
  const cleaned = raw.replace(/^(?:[✅❌⚠ℹ🔔💡✨🎉🟢🟡🔴⚪⚫💤⏸⏹⏳⏰🔄🎨👗🔍📌🎵📺📱🚀⚡🧹🗑📂💾🔑🛡🐾👑🌐🔗📦])\uFE0F?\s*/u, '');
  return cleaned || raw;
}
function showConsoleToast(message) {
  const toast = document.getElementById('consoleToast');
  if (!toast) return;
  const wasOpen = !toast.hidden && !toast.classList.contains('is-toast-closing');
  clearTimeout(toastTimer);
  clearTimeout(toastHideTimer);
  toast.classList.remove('is-toast-closing');
  const kind = inferConsoleToastKind(message);
  const __lgAutoCtx = typeof window !== 'undefined' && window.__lgSilentAutoSaveCtx;
  if (__lgAutoCtx && Date.now() < __lgAutoCtx.expiresAt && kind !== 'error' && kind !== 'warn') {
    if (window.__lgAppleMotion && typeof window.__lgAppleMotion.showAutoSaveWhisper === 'function') {
      window.__lgAppleMotion.showAutoSaveWhisper(__lgAutoCtx.sectionId);
      return;
    }
  }
  if (toast.dataset) toast.dataset.toastKind = kind;
  toast.textContent = stripLeadingToastEmoji(message);
  toast.hidden = false;
  if (wasOpen) {
    toast.classList.remove('is-toast-bump');
    void toast.offsetWidth;
    toast.classList.add('is-toast-bump');
  } else {
    toast.classList.remove('is-toast-bump');
  }
  toastTimer = setTimeout(() => {
    const root = document.documentElement;
    const variant = root?.dataset?.themeVariant || '';
    const skipAnim = Boolean(root?.classList?.contains('spring-reduced-motion') || variant === 'google-dark' || variant === 'google-light');
    if (skipAnim) {
      toast.classList.remove('is-toast-closing', 'is-toast-bump');
      toast.hidden = true;
      return;
    }
    toast.classList.remove('is-toast-bump');
    toast.classList.add('is-toast-closing');
    toastHideTimer = setTimeout(() => {
      toast.classList.remove('is-toast-closing');
      toast.hidden = true;
    }, 185);
  }, 4000);
}
// ── 全局界面卡片交错缓出级联弹出引擎（Staggered Card Cascade Engine）──────────────
const __staggerTimers = new WeakMap();
const isStreamlinedMotionTheme = () => {
  const v = document.documentElement.dataset.themeVariant;
  return typeof v === 'string' && v.startsWith('google-');
};

var PRIMARY_NAV_ORDER_FALLBACK = [
  'overview', 'live', 'persona', 'memory',
  'social-v2', 'slang',
  'onboarding', 'sessions', 'bilibili', 'douyin', 'ncm',
  'usage', 'access', 'operations',
];
var __lgPageStageGhosts = __lgPageStageGhosts || new WeakMap();

function resolvePrimaryNavDirection(prevPage, nextPage) {
  let order = [];
  const mainNavRoot = document.getElementById('mainNav');
  const hiddenNavRoot = document.getElementById('navHiddenPluginsList');
  const navBtns = [
    ...(mainNavRoot && typeof mainNavRoot.querySelectorAll === 'function' ? mainNavRoot.querySelectorAll('[data-view]') : []),
    ...(hiddenNavRoot && typeof hiddenNavRoot.querySelectorAll === 'function' ? hiddenNavRoot.querySelectorAll('[data-view]') : []),
  ];
  if (navBtns.length) {
    order = Array.from(navBtns)
      .filter((b) => b && b.style?.display !== 'none' && !b.hidden)
      .map((b) => b.dataset?.view)
      .filter(Boolean);
  }
  if (!order.length) order = PRIMARY_NAV_ORDER_FALLBACK;
  const prevIdx = order.indexOf(prevPage);
  const nextIdx = order.indexOf(nextPage);
  if (prevIdx < 0 || nextIdx < 0 || prevIdx === nextIdx) {
    return { dirY: 1, span: 1, changed: Boolean(prevPage && nextPage && prevPage !== nextPage) };
  }
  return {
    dirY: nextIdx > prevIdx ? 1 : -1,
    span: Math.max(1, Math.abs(nextIdx - prevIdx)),
    changed: true,
  };
}
window.resolvePrimaryNavDirection = resolvePrimaryNavDirection;

function spawnOutgoingPageGhosts(prevPage, dirY = 1, span = 1) {
  const reduced = Boolean((__reducedMotionQuery && __reducedMotionQuery.matches) || document.documentElement?.classList?.contains('spring-reduced-motion'));
  if (reduced || !prevPage) return;
  const sign = dirY < 0 ? -1 : 1;
  const shiftAbs = Math.min(38, 26 + Math.max(0, (Number(span) || 1) - 1) * 2.2);
  const exitY = -sign * Math.round(shiftAbs * 0.78);
  const candidates = Array.from(document.querySelectorAll(`section.card[data-page="${prevPage}"]:not([hidden])`))
    .filter((el) => {
      if (!el || el.classList?.contains('persona-tab-hidden') || el.offsetWidth <= 0 || el.offsetHeight <= 0) return false;
      // 重型大数据量卡片（如 500 词条黑话表 / 36 缩略图表情库 / 多控件表单卡）跳过整树克隆，保持 120fps 纯合成器切页
      if (el.offsetHeight > 560) return false;
      if (typeof el.querySelectorAll === 'function' && el.querySelectorAll('*').length > 110) return false;
      return true;
    })
    .slice(0, 2);
  if (!candidates.length) return;
  const maxGhostH = Math.max(480, (typeof window.innerHeight === 'number' && window.innerHeight > 0) ? window.innerHeight - 90 : 720);
  const prepared = [];
  for (const el of candidates) {
    const stage = el.offsetParent || el.parentElement;
    if (!stage || typeof el.cloneNode !== 'function' || typeof stage.appendChild !== 'function') continue;
    try {
      const ghost = el.cloneNode(true);
      if (!ghost || !ghost.style) continue;
      ghost.removeAttribute?.('id');
      ghost.removeAttribute?.('data-page');
      ghost.removeAttribute?.('data-persona-panel');
      ghost.querySelectorAll?.('[id],[name],[for]').forEach((n) => {
        n.removeAttribute('id');
        n.removeAttribute('name');
        n.removeAttribute('for');
      });
      ghost.hidden = false;
      ghost.inert = true;
      ghost.tabIndex = -1;
      ghost.setAttribute?.('aria-hidden', 'true');
      ghost.classList?.remove('is-stagger-pop', 'is-lg-tab-enter', 'is-subpanel-pop');
      ghost.classList?.add('lg-page-exit-ghost');
      prepared.push({
        ghost,
        stage,
        left: el.offsetLeft || 0,
        top: el.offsetTop || 0,
        width: el.offsetWidth,
        height: Math.min(el.offsetHeight, maxGhostH),
      });
    } catch {}
  }
  const stages = new Set(prepared.map((p) => p.stage));
  for (const stage of stages) {
    const old = __lgPageStageGhosts.get(stage);
    if (old) {
      clearTimeout(old.timer);
      old.nodes.forEach((n) => { try { n.remove(); } catch {} });
      if (old.addedRel) stage.classList?.remove('lg-tab-stage-rel');
      __lgPageStageGhosts.delete(stage);
    }
    let addedRel = false;
    try {
      const pos = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(stage)?.position : '';
      if (!pos || pos === 'static') {
        stage.classList?.add('lg-tab-stage-rel');
        addedRel = true;
      }
    } catch {}
    const nodes = [];
    for (const p of prepared) {
      if (p.stage !== stage) continue;
      p.ghost.style.position = 'absolute';
      p.ghost.style.left = `${p.left}px`;
      p.ghost.style.top = `${p.top}px`;
      p.ghost.style.width = `${p.width}px`;
      p.ghost.style.maxHeight = `${p.height}px`;
      p.ghost.style.overflow = 'hidden';
      p.ghost.style.pointerEvents = 'none';
      p.ghost.style.margin = '0';
      p.ghost.style.zIndex = '2';
      p.ghost.style.setProperty('--lg-page-exit-y', `${exitY}px`);
      stage.appendChild(p.ghost);
      nodes.push(p.ghost);
    }
    if (nodes.length) {
      const timer = setTimeout(() => {
        nodes.forEach((n) => { try { n.remove(); } catch {} });
        if (addedRel) stage.classList?.remove('lg-tab-stage-rel');
        __lgPageStageGhosts.delete(stage);
      }, 235);
      __lgPageStageGhosts.set(stage, { nodes, timer, addedRel });
    } else if (addedRel) {
      stage.classList?.remove('lg-tab-stage-rel');
    }
  }
}

function staggerRevealCards(nodeList, { baseDelay = 0, stepMs = 26, maxDelay = 160, sortVisual = true, shiftY = null } = {}) {
  if (__reducedMotionQuery && __reducedMotionQuery.matches) return;
  if (!nodeList) return;
  const hasNativeCssAnim = typeof window !== 'undefined' && typeof window.AnimationEvent === 'function';
  stepMs = Math.min(stepMs, 36);
  maxDelay = Math.min(maxDelay, hasNativeCssAnim ? 185 : 110);
  baseDelay = Math.min(baseDelay, 80);
  let items = Array.from(nodeList).filter((el) => el && !el.hidden && !el.classList?.contains('persona-tab-hidden') && el.offsetParent !== null);
  if (!items.length) return;

  if (sortVisual && items.length > 1) {
    const measured = items.map((el) => {
      const r = el.getBoundingClientRect();
      return { el, row: Math.round(r.top / 24), left: r.left };
    });
    measured.sort((a, b) => (a.row !== b.row ? a.row - b.row : a.left - b.left));
    items = measured.map((m) => m.el);
  }

  const interruptedSnaps = new Map();
  let hadActiveAnim = false;
  for (const el of items) {
    const prevTimer = __staggerTimers.get(el);
    if (prevTimer) clearTimeout(prevTimer);
    const wasRunning = el.classList.contains('is-stagger-pop') || Boolean(el.__appleSmoothWaapi);
    if (wasRunning && hasNativeCssAnim && typeof window.getComputedStyle === 'function' && typeof el.animate === 'function') {
      try {
        const cs = window.getComputedStyle(el);
        const tf = cs.transform;
        const op = parseFloat(cs.opacity);
        if (tf && tf !== 'none') {
          interruptedSnaps.set(el, {
            transform: tf,
            opacity: Number.isFinite(op) ? Math.max(0.18, Math.min(1, op)) : 0.85,
          });
        }
      } catch {}
    }
    if (el.__appleSmoothWaapi) {
      try { el.__appleSmoothWaapi.cancel(); } catch {}
      el.__appleSmoothWaapi = null;
    }
    if (el.classList.contains('is-stagger-pop')) {
      hadActiveAnim = true;
      el.classList.remove('is-stagger-pop');
    }
    el.style.removeProperty('--stagger-delay');
    el.style.removeProperty('--lg-page-shift-y');
  }
  // 仅当打断正在播出的级联动画且无 WAAPI 连续接管时才按需局部重排
  if (hadActiveAnim && interruptedSnaps.size === 0) {
    void document.body.offsetWidth;
  }

  const hasCustomY = Number.isFinite(shiftY);
  items.forEach((el, idx) => {
    const delay = Math.min(maxDelay, baseDelay + idx * stepMs);
    const snap = interruptedSnaps.get(el);
    if (snap && typeof el.animate === 'function') {
      if (hasCustomY) el.style.setProperty('--lg-page-shift-y', `${Math.round(shiftY)}px`);
      const waapi = el.animate(
        [
          { opacity: snap.opacity, transform: snap.transform },
          { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
        ],
        { duration: 260, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'forwards' }
      );
      el.__appleSmoothWaapi = waapi;
      const clearWaapi = () => {
        if (el.__appleSmoothWaapi === waapi) {
          try { waapi.cancel(); } catch {}
          el.__appleSmoothWaapi = null;
        }
        el.style.removeProperty('--lg-page-shift-y');
      };
      waapi.onfinish = clearWaapi;
      waapi.oncancel = clearWaapi;
      return;
    }

    el.style.setProperty('--stagger-delay', `${delay}ms`);
    if (hasCustomY) el.style.setProperty('--lg-page-shift-y', `${Math.round(shiftY)}px`);
    el.classList.add('is-stagger-pop');

    const cleanup = () => {
      const t = __staggerTimers.get(el);
      if (t) {
        clearTimeout(t);
        __staggerTimers.delete(el);
      }
      el.classList.remove('is-stagger-pop');
      el.style.removeProperty('--stagger-delay');
      el.style.removeProperty('--lg-page-shift-y');
    };
    el.addEventListener('animationend', cleanup, { once: true });
    const fallbackMs = hasNativeCssAnim ? (delay + 390) : Math.min(285, delay + 205);
    __staggerTimers.set(el, setTimeout(cleanup, fallbackMs));
  });
}
window.staggerRevealCards = staggerRevealCards;

var __dockPopTimer = 0;
function collectPageInnerCascadeItems(page, visibleSections) {
  if (!Array.isArray(visibleSections) || !visibleSections.length) return [];
  const collected = [];
  const seen = new Set(visibleSections);
  const pushValid = (el, cap = 10) => {
    if (!el || seen.has(el) || collected.length >= cap) return;
    if (el.hidden || el.offsetParent === null) return;
    if (el.classList?.contains('has-lg-thumb') || el.classList?.contains('ms-effort-track') || el.classList?.contains('lg-bottom-dock')) return;
    seen.add(el);
    collected.push(el);
  };

  if (page === 'overview') {
    document.querySelectorAll('#section-observability:not([hidden]) .ov-live-item').forEach((el) => pushValid(el, 12));
    document.querySelectorAll('#section-engine:not([hidden]) #msModelGrid > .ms-model-card, #section-engine:not([hidden]) .ms-scope-sidebar').forEach((el) => pushValid(el, 12));
    return collected;
  }

  const PRIMARY_INNER_SEL = [
    '.metrics:not([hidden]) > .metric',
    '.usage-ab-card',
    '#usageChartWrap',
    '.v2-preset-card',
    '#v2ReplySpeedBar',
    '.wake-monitor-item',
    '.sc-asr-card',
    '.sc-sliders-card',
    '.sc-rhythm-card',
    '.v2-feat',
    '.v2-tool-group',
    '.persona-item',
    '#petMasterBar',
    '.lg-pet-hero-card',
    '.official-pack-card',
    '.mem-topbar',
    '#memPanelStarmap',
    '.mem-sidebar-pane',
    '.mem-detail-pane',
    '.mem-sub-section',
    '.ob-status-card',
    '.ob-preset-card',
    '.bili-account-card',
    '.market-toolbar',
    '.market-card',
    '.market-dev-card',
    '.ext-subpanel',
    '.ext-guide-card',
  ].join(', ');

  for (const sec of visibleSections) {
    if (!sec || typeof sec.querySelectorAll !== 'function') continue;
    const beforeCount = collected.length;
    sec.querySelectorAll(PRIMARY_INNER_SEL).forEach((el) => pushValid(el, 10));
    if (collected.length === beforeCount) {
      sec.querySelectorAll(':scope > .setting-list, :scope > .bili-switch-grid, :scope > .lg-inset-group, :scope > details.settings-group, :scope > .tool-log-table, #liveToolbar, #liveSplitLayout > *').forEach((el) => pushValid(el, 8));
    }
    if (collected.length >= 10) break;
  }
  return collected;
}

function triggerPageCardCascade(page, { dirY = 1, span = 1 } = {}) {
  if (__reducedMotionQuery && __reducedMotionQuery.matches) return;
  const streamlined = isStreamlinedMotionTheme();
  const sign = dirY < 0 ? -1 : 1;
  const shiftY = Math.round(sign * Math.min(26, 18 + Math.max(0, (Number(span) || 1) - 1) * 1.3));
  const heading = document.querySelector('.page-heading');
  const dockHost = document.getElementById('lgBottomDockHost');
  const showDockPop = Boolean(dockHost && !dockHost.hidden && !streamlined);

  const topCards = [];
  const visibleSections = [];
  const jumpNav = document.querySelector(`.page-jump-nav[data-page="${page}"]:not([hidden])`);
  if (jumpNav && !jumpNav.classList?.contains('lg-bottom-dock')) topCards.push(jumpNav);
  if (page === 'persona') {
    const pWrap = document.getElementById('personaSubNavWrap');
    if (pWrap && !pWrap.hidden && !pWrap.classList?.contains('is-dock-emptied')) topCards.push(pWrap);
  }
  if (page === 'overview') {
    const banner = document.getElementById('onboardingQuickBanner');
    if (banner && !banner.hidden) topCards.push(banner);
    document.querySelectorAll('#overviewSummary:not([hidden]) > .metric').forEach((m) => topCards.push(m));
  }
  document.querySelectorAll(`section.card[data-page="${page}"]:not([hidden])`).forEach((sec) => {
    if (!sec.classList?.contains('persona-tab-hidden')) {
      topCards.push(sec);
      visibleSections.push(sec);
    }
  });

  // FastDOM 读写分离：先一次性批量读取所有主卡与子卡的几何位置（仅 1 次布局计算），再统一写入样式与动画重置
  const measuredTop = topCards
    .filter((el) => el.offsetParent !== null)
    .map((el) => {
      const r = el.getBoundingClientRect();
      return { el, row: Math.round(r.top / 24), left: r.left };
    })
    .sort((a, b) => (a.row !== b.row ? a.row - b.row : a.left - b.left));

  const rawInnerItems = collectPageInnerCascadeItems(page, visibleSections);
  const measuredInner = rawInnerItems.length > 1
    ? rawInnerItems
      .map((el) => {
        const r = el.getBoundingClientRect();
        return { el, row: Math.round(r.top / 24), left: r.left };
      })
      .sort((a, b) => (a.row !== b.row ? a.row - b.row : a.left - b.left))
      .map((x) => x.el)
    : rawInnerItems;

  // 批量清理上一轮残留类名后再做单次重排刷新
  if (heading) {
    heading.style.setProperty('--lg-page-shift-y', `${Math.round(sign * 12)}px`);
    heading.style.animation = 'none';
  }
  if (showDockPop) {
    if (__dockPopTimer) clearTimeout(__dockPopTimer);
    dockHost.classList.remove('is-dock-page-pop');
  }
  if (heading || showDockPop) {
    void (heading || dockHost).offsetWidth;
  }
  if (heading) {
    heading.style.animation = '';
  }

  staggerRevealCards(
    measuredTop.map((x) => x.el),
    streamlined
      ? { baseDelay: 0, stepMs: 22, maxDelay: 120, sortVisual: false, shiftY }
      : { baseDelay: 0, stepMs: 28, maxDelay: 175, sortVisual: false, shiftY }
  );

  if (measuredInner.length) {
    const innerShiftY = Math.round(sign * Math.min(20, 14 + Math.max(0, (Number(span) || 1) - 1) * 1.1));
    staggerRevealCards(
      measuredInner,
      streamlined
        ? { baseDelay: 16, stepMs: 18, maxDelay: 110, sortVisual: false, shiftY: innerShiftY }
        : { baseDelay: 20, stepMs: 24, maxDelay: 165, sortVisual: false, shiftY: innerShiftY }
    );
  }

  if (showDockPop) {
    dockHost.classList.add('is-dock-page-pop');
    __dockPopTimer = setTimeout(() => {
      __dockPopTimer = 0;
      dockHost.classList.remove('is-dock-page-pop');
    }, 560);
  }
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
  __subPanelTimers.set(el, setTimeout(done, 360));
}
window.animateSubPanel = animateSubPanel;

// ── Apple iOS 26 / Emil Kowalski 液态玻璃二级分段空间同向衔接引擎 ──────────────
// 1) 空间矢量同频 (Spatial Vector Coupling)：面板滑入/滑出方向与上方液态水滴滑块移动方向严格一致，跨多档时位移按跨度自适应；
// 2) 双面板交叠溶解 (Outgoing Ghost Cross-Dissolve)：真实 DOM 同步切换 hidden（零逻辑竞态），离场残影以 0.32,0.72,0,1 曲线反向微移消融；
// 3) 液态焦平面凝结 (Optical Focal Condensation)：入场内容由 2.5px 光学微焦模糊在 170ms 内凝结对焦（避开 backdrop-filter 根节点以防闪烁）；
// 4) 外层玻璃卡高度弹性包络 (Liquid Platter Height Morph)：同卡内切换子标签时平滑过渡卡片外框高度，消除底部硬跳变。
var __lgSubTabStageGhosts = __lgSubTabStageGhosts || new WeakMap();
var __lgSubTabEnterTimers = __lgSubTabEnterTimers || new WeakMap();
var __lgHostMorphState = __lgHostMorphState || new WeakMap();
var __lgActivePopExits = __lgActivePopExits || new Map();
var __lgDragTugState = { els: [], track: null, active: false, tugPx: 0, writtenTugPx: 0, reboundTimers: new WeakMap() };
var __lgHandedOffTugPx = 0;

function finalizeSubTabPopExit(el) {
  const rec = __lgActivePopExits.get(el);
  if (!rec) return;
  __lgActivePopExits.delete(el);
  if (rec.timer) clearTimeout(rec.timer);
  el.classList?.remove('lg-tab-pop-exit');
  if (rec.prevInert !== undefined) {
    try { el.inert = rec.prevInert; } catch {}
  }
  if (el.style) {
    el.style.left = '';
    el.style.top = '';
    el.style.width = '';
    el.style.maxHeight = '';
    el.style.removeProperty?.('--lg-pop-display');
    el.style.removeProperty?.('--lg-tab-exit-start');
    el.style.removeProperty?.('--lg-tab-exit-glide');
  }
  if (rec.stage) {
    let stageStillUsed = false;
    __lgActivePopExits.forEach((other) => {
      if (other.stage === rec.stage) stageStillUsed = true;
    });
    if (!stageStillUsed) {
      if (rec.addedRel) rec.stage.classList?.remove('lg-tab-stage-rel');
      rec.stage.classList?.remove('lg-tab-stage-clip');
    }
  }
}

function flushActiveSubTabExits() {
  if (!__lgActivePopExits.size) return;
  for (const el of [...__lgActivePopExits.keys()]) {
    finalizeSubTabPopExit(el);
  }
}
window.flushActiveSubTabExits = flushActiveSubTabExits;

function resolveTabDirection(orderOrTrack, prevKey, nextKey, dataProp = '') {
  let keys = [];
  if (Array.isArray(orderOrTrack)) {
    keys = orderOrTrack;
  } else if (orderOrTrack && typeof orderOrTrack.querySelectorAll === 'function' && dataProp) {
    keys = Array.from(orderOrTrack.querySelectorAll('button,[role="tab"]'))
      .map((b) => b?.dataset?.[dataProp])
      .filter(Boolean);
  }
  const prevIdx = keys.indexOf(prevKey);
  const nextIdx = keys.indexOf(nextKey);
  if (prevIdx < 0 || nextIdx < 0 || prevIdx === nextIdx) {
    return { dir: 1, span: 1, changed: prevKey !== nextKey };
  }
  return {
    dir: nextIdx > prevIdx ? 1 : -1,
    span: Math.max(1, Math.abs(nextIdx - prevIdx)),
    changed: true,
  };
}
window.resolveTabDirection = resolveTabDirection;

function isSubTabElVisible(el) {
  return Boolean(
    el
    && !el.hidden
    && !el.classList?.contains('lg-tab-pop-exit')
    && !el.classList?.contains('persona-tab-hidden')
    && (!el.classList?.contains('slang-panel') || el.classList.contains('active'))
  );
}

function resolveActivePanelsForSubTabTrack(track) {
  if (!track) return [];
  const id = track.id || '';
  if (id === 'personaMainTabs') {
    return Array.from(document.querySelectorAll('[data-persona-panel]')).filter(isSubTabElVisible);
  }
  if (id === 'memMainTabs') {
    return Array.from(document.querySelectorAll('#section-sqlite-memory .mem-panel')).filter(isSubTabElVisible);
  }
  if (id === 'v2MainTabs') {
    const inner = Array.from(document.querySelectorAll('#section-social-v2 [data-v2-panel]')).filter(isSubTabElVisible);
    const fact = document.getElementById('section-v2-factcheck');
    const qzone = document.getElementById('section-v2-qzone');
    const trpg = document.getElementById('section-v2-trpg');
    if (isSubTabElVisible(fact)) inner.push(fact);
    if (isSubTabElVisible(qzone)) inner.push(qzone);
    if (isSubTabElVisible(trpg)) inner.push(trpg);
    return inner;
  }
  if (id === 'slangMainTabs') {
    return Array.from(document.querySelectorAll('#section-slang .slang-panel')).filter(isSubTabElVisible);
  }
  if (id === 'v2OpTabs') {
    return Array.from(document.querySelectorAll('#v2OwnerProactivePage [data-op-panel]')).filter(isSubTabElVisible);
  }
  if (id === 'marketMainTabs') {
    return Array.from(document.querySelectorAll('#marketBody [data-market-panel]')).filter(isSubTabElVisible);
  }
  if (track.classList?.contains('page-jump-nav')) {
    const page = track.dataset?.page || '';
    if (page) {
      return Array.from(document.querySelectorAll(`section.card[data-page="${page}"]`)).filter(isSubTabElVisible);
    }
  }
  return [];
}

function applySubTabDragTug(track, dragDeltaPx = 0, active = false, willSwitch = false) {
  const reduced = Boolean((__reducedMotionQuery && __reducedMotionQuery.matches) || document.documentElement?.classList?.contains('spring-reduced-motion'));
  if (reduced) return;
  if (active) {
    if (!__lgDragTugState.active || __lgDragTugState.track !== track) {
      // v3.5.0-beta.40: 单次手势仅在起拖首帧解析面板，并跳过 >260 节点的超重巨型表格/60卡片墙层提升，消除首帧大纹理上传卡顿
      const candidates = resolveActivePanelsForSubTabTrack(track).filter((el) => {
        if (!el) return false;
        if (typeof el.querySelectorAll === 'function' && el.querySelectorAll('*').length > 260) return false;
        return true;
      });
      __lgDragTugState.els = candidates;
      __lgDragTugState.track = track;
      __lgDragTugState.active = true;
      __lgDragTugState.writtenTugPx = NaN;
      for (const el of candidates) {
        const rt = __lgDragTugState.reboundTimers.get(el);
        if (rt) { clearTimeout(rt); __lgDragTugState.reboundTimers.delete(el); }
        el.classList?.remove('is-lg-drag-rebound');
        el.classList?.add('is-lg-drag-tug');
      }
    }
    if (!__lgDragTugState.els.length) return;
    const sgn = dragDeltaPx >= 0 ? 1 : -1;
    const tugPx = -sgn * 22 * (1 - Math.exp(-Math.abs(dragDeltaPx) / 92));
    __lgDragTugState.tugPx = tugPx;
    if (!Number.isFinite(__lgDragTugState.writtenTugPx) || Math.abs(tugPx - __lgDragTugState.writtenTugPx) >= 0.15) {
      __lgDragTugState.writtenTugPx = tugPx;
      const val = `${tugPx.toFixed(2)}px`;
      for (const el of __lgDragTugState.els) {
        el.style?.setProperty('--lg-drag-tug-x', val);
      }
    }
    return;
  }
  const prevEls = __lgDragTugState.els;
  const lastTug = __lgDragTugState.tugPx || 0;
  __lgDragTugState.els = [];
  __lgDragTugState.track = null;
  __lgDragTugState.active = false;
  __lgDragTugState.tugPx = 0;
  __lgDragTugState.writtenTugPx = 0;
  if (!prevEls.length) return;
  if (willSwitch) {
    __lgHandedOffTugPx = lastTug;
    for (const el of prevEls) {
      el.classList?.remove('is-lg-drag-tug', 'is-lg-drag-rebound');
      el.style?.removeProperty('--lg-drag-tug-x');
    }
  } else {
    for (const el of prevEls) {
      el.classList?.remove('is-lg-drag-tug');
      el.classList?.add('is-lg-drag-rebound');
      el.style?.setProperty('--lg-drag-tug-x', '0px');
      const t = setTimeout(() => {
        el.classList?.remove('is-lg-drag-rebound');
        el.style?.removeProperty('--lg-drag-tug-x');
        __lgDragTugState.reboundTimers.delete(el);
      }, 300);
      __lgDragTugState.reboundTimers.set(el, t);
    }
  }
}
window.applySubTabDragTug = applySubTabDragTug;

function transitionSubTabPanels({ prevEls = [], nextEls = [], dir = 1, span = 1, hostCard = null, animate = true, applyVisibility } = {}) {
  if (typeof applyVisibility !== 'function') return;
  const startTugPx = __lgHandedOffTugPx || 0;
  __lgHandedOffTugPx = 0;
  const reduced = Boolean((__reducedMotionQuery && __reducedMotionQuery.matches) || document.documentElement?.classList?.contains('spring-reduced-motion'));
  if (!animate || reduced) {
    flushActiveSubTabExits();
    applyVisibility();
    return;
  }

  const sign = dir < 0 ? -1 : 1;
  const shiftPx = Math.min(22, 14 + Math.max(0, (Number(span) || 1) - 1) * 3);
  const glideInPx = Math.min(88, 54 + Math.max(0, (Number(span) || 1) - 1) * 11);
  const exitGlidePx = -sign * Math.round(glideInPx * 0.86);

  if (hostCard) {
    const activeMorph = __lgHostMorphState.get(hostCard);
    if (activeMorph) {
      clearTimeout(activeMorph.timer);
      __lgHostMorphState.delete(hostCard);
      hostCard.style.transition = '';
      hostCard.style.height = '';
      hostCard.style.overflow = '';
    }
  }

  if (window.__allViewsBootstrapped && typeof window.__lgYieldWebglForTransition === 'function') {
    window.__lgYieldWebglForTransition(380);
  }

  // 1) 零克隆 popLayout 真实图层测量：所有 DOM 读取集中在写操作之前一次性完成，杜绝写后读导致的强制同步重排
  flushActiveSubTabExits();
  const nextCandidateSet = new Set(Array.isArray(nextEls) ? nextEls : []);
  const snapshots = [];
  const livePrev = Array.from(prevEls || []).filter((el) => isSubTabElVisible(el) && !nextCandidateSet.has(el) && el.offsetWidth > 0 && el.offsetHeight > 0);
  for (const el of livePrev.slice(0, 2)) {
    const stage = el.offsetParent || el.parentElement;
    if (!stage) continue;
    let disp = 'block';
    if (!el.classList?.contains('card') && el.tagName !== 'SECTION') {
      try {
        const cs = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(el) : null;
        if (cs && cs.display && cs.display !== 'none') disp = cs.display;
      } catch {}
    }
    let stageNeedsRel = false;
    if (!stage.classList?.contains('card') && !stage.classList?.contains('lg-tab-stage-rel')) {
      try {
        const pos = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(stage)?.position : '';
        if (!pos || pos === 'static') stageNeedsRel = true;
      } catch {}
    }
    snapshots.push({
      el,
      stage,
      stageNeedsRel,
      left: el.offsetLeft || 0,
      top: el.offsetTop || 0,
      width: el.offsetWidth,
      height: el.offsetHeight,
      disp,
      startX: startTugPx,
    });
  }

  // 2) 同步执行真实 DOM 显隐切换（保证单元测试与业务状态零延迟同步）
  applyVisibility();

  const resolvedNext = (typeof nextEls === 'function' ? nextEls() : nextEls) || [];
  const liveNext = Array.from(resolvedNext).filter((el) => isSubTabElVisible(el));
  const finalNextSet = new Set(liveNext);

  // 3) 将真实离场面板原地脱流 (.lg-tab-pop-exit) 复用既有 GPU 纹理向行进方向平滑滑出消融（写后 0 次 offsetHeight/getComputedStyle 读取）
  const viewportCapH = Math.max(520, (typeof window.innerHeight === 'number' && window.innerHeight > 0) ? window.innerHeight - 96 : 760);
  for (const snap of snapshots) {
    const el = snap.el;
    if (!el || finalNextSet.has(el) || !el.style) continue;
    const stage = snap.stage;
    let addedRel = false;
    if (snap.stageNeedsRel && !stage.classList?.contains('lg-tab-stage-rel')) {
      stage.classList?.add('lg-tab-stage-rel');
      addedRel = true;
    }
    stage.classList?.add('lg-tab-stage-clip');
    const prevEnterT = __lgSubTabEnterTimers.get(el);
    if (prevEnterT) {
      clearTimeout(prevEnterT);
      __lgSubTabEnterTimers.delete(el);
    }
    el.classList?.remove('is-lg-tab-enter', 'is-stagger-pop', 'is-subpanel-pop', 'is-lg-drag-tug', 'is-lg-drag-rebound');
    const clipH = Math.min(snap.height, viewportCapH);
    const prevInert = el.inert;
    try { el.inert = true; } catch {}
    el.style.left = `${snap.left}px`;
    el.style.top = `${snap.top}px`;
    el.style.width = `${snap.width}px`;
    el.style.maxHeight = `${clipH}px`;
    el.style.setProperty('--lg-pop-display', snap.disp);
    el.style.setProperty('--lg-tab-exit-start', `${snap.startX.toFixed(2)}px`);
    el.style.setProperty('--lg-tab-exit-glide', `${exitGlidePx}px`);
    el.classList?.add('lg-tab-pop-exit');
    const timer = setTimeout(() => finalizeSubTabPopExit(el), 235);
    __lgActivePopExits.set(el, { stage, addedRel, timer, prevInert });
  }

  // 4) 入场面板以与顶部水滴滑块同频的 270ms Apple 临界阻尼弹簧曲线 (--lg-ios-pager-spring) 丝滑滑入并带动内部双层微级联
  const needRestartEls = [];
  for (const el of liveNext) {
    const prevT = __lgSubTabEnterTimers.get(el);
    if (prevT) clearTimeout(prevT);
    finalizeSubTabPopExit(el);
    const hadEnter = Boolean(el.classList?.contains('is-lg-tab-enter'));
    el.classList?.remove('is-lg-tab-enter', 'is-stagger-pop', 'is-subpanel-pop', 'is-lg-drag-tug', 'is-lg-drag-rebound');
    if (hadEnter) needRestartEls.push(el);
  }
  if (liveNext.length) {
    // 仅在打断尚未播完的同一入场面板时对该节点做局部重排，彻底省去常规切页时的全页 document.body.offsetWidth 强制同步重排
    for (const el of needRestartEls) {
      void el.offsetWidth;
    }
    liveNext.forEach((el, idx) => {
      const delay = Math.min(36, idx * 18);
      el.style?.setProperty('--lg-tab-shift', `${sign * shiftPx}px`);
      el.style?.setProperty('--lg-tab-glide', `${sign * glideInPx}px`);
      el.style?.setProperty('--lg-tab-dir', String(sign));
      el.style?.setProperty('--lg-tab-delay', `${delay}ms`);
      el.classList?.add('is-lg-tab-enter');
      const cleanup = (ev) => {
        if (ev && ev.target && ev.target !== el) return;
        const t = __lgSubTabEnterTimers.get(el);
        if (t) {
          clearTimeout(t);
          __lgSubTabEnterTimers.delete(el);
        }
        el.removeEventListener?.('animationend', cleanup);
        el.classList?.remove('is-lg-tab-enter');
        el.style?.removeProperty('--lg-tab-shift');
        el.style?.removeProperty('--lg-tab-glide');
        el.style?.removeProperty('--lg-tab-dir');
        el.style?.removeProperty('--lg-tab-delay');
      };
      el.addEventListener?.('animationend', cleanup);
      __lgSubTabEnterTimers.set(el, setTimeout(() => cleanup(null), 380 + delay));
    });
    const subCascade = collectPageInnerCascadeItems(
      typeof currentConsolePage === 'string' ? currentConsolePage : '',
      liveNext
    );
    if (subCascade.length) {
      staggerRevealCards(subCascade, { baseDelay: 14, stepMs: 22, maxDelay: 145, sortVisual: true, shiftY: 14 });
    }
  }
}
window.transitionSubTabPanels = transitionSubTabPanels;

function resolveDetailsBodyContainer(det) {
  let content = det.querySelector?.(':scope > .settings-content, :scope > .live-block-thinking-body, :scope > .live-tool-detail, :scope > .lg-details-body');
  if (content) return content;
  const kids = Array.from(det.children || []).filter((c) => c.tagName !== 'SUMMARY');
  if (kids.length === 1 && kids[0].tagName === 'DIV') return kids[0];
  if (kids.length > 0 && typeof document.createElement === 'function') {
    const wrap = document.createElement('div');
    wrap.className = 'lg-details-body';
    kids.forEach((k) => wrap.appendChild(k));
    det.appendChild(wrap);
    return wrap;
  }
  return null;
}

document.addEventListener('click', (ev) => {
  if ((__reducedMotionQuery && __reducedMotionQuery.matches) || document.documentElement?.classList?.contains('spring-reduced-motion')) return;
  const summary = ev.target && ev.target.closest ? ev.target.closest('details > summary') : null;
  if (!summary) return;
  const det = summary.parentElement;
  if (!det || det.tagName !== 'DETAILS') return;
  const content = resolveDetailsBodyContainer(det);
  if (!content) return;

  ev.preventDefault();
  const prev = __detailsState.get(det);
  const wasInFlight = Boolean(prev && prev.timer);
  if (prev && prev.timer) clearTimeout(prev.timer);

  const isClosing = det.open && !det.classList.contains('is-closing');
  const clearInline = () => {
    content.style.transition = '';
    content.style.height = '';
    content.style.opacity = '';
    content.style.transform = '';
    content.style.overflow = '';
    det.classList.remove('is-drawer-opening');
  };

  let liveOpacity = '';
  let liveTransform = '';
  if (wasInFlight && typeof window.getComputedStyle === 'function') {
    const cs = window.getComputedStyle(content);
    liveOpacity = cs && cs.opacity ? String(cs.opacity) : '';
    liveTransform = cs && cs.transform && cs.transform !== 'none' ? String(cs.transform) : '';
  }

  const fastMotion = isStreamlinedMotionTheme();
  if (isClosing) {
    const startH = content.offsetHeight;
    det.classList.remove('is-drawer-opening');
    det.classList.add('is-closing');
    content.style.overflow = 'hidden';
    content.style.transition = 'none';
    content.style.height = `${startH}px`;
    content.style.opacity = liveOpacity || '1';
    content.style.transform = liveTransform || 'translate3d(0, 0, 0)';
    void content.offsetHeight;
    const dur = fastMotion ? 115 : 170;
    content.style.transition = fastMotion
      ? `height ${dur}ms cubic-bezier(0.2, 0, 0, 1), opacity ${dur}ms ease`
      : 'height 0.17s cubic-bezier(0.32, 0.72, 0, 1), opacity 0.15s ease, transform 0.17s cubic-bezier(0.32, 0.72, 0, 1)';
    content.style.height = '0px';
    content.style.opacity = '0';
    if (!fastMotion) content.style.transform = 'translate3d(0, -5px, 0)';

    const timer = setTimeout(() => {
      det.open = false;
      det.classList.remove('is-closing');
      clearInline();
      __detailsState.delete(det);
    }, dur + 14);
    __detailsState.set(det, { timer });
  } else {
    const curH = det.open ? content.offsetHeight : 0;
    det.classList.remove('is-closing');
    det.classList.add('is-drawer-opening');
    det.open = true;
    content.style.transition = 'none';
    content.style.height = 'auto';
    const endH = content.scrollHeight;
    content.style.overflow = 'hidden';
    content.style.height = `${curH}px`;
    content.style.opacity = liveOpacity || (curH > 0 ? '0.78' : '0');
    if (!fastMotion) {
      content.style.transform = liveTransform || (curH > 0 ? 'translate3d(0, -2px, 0)' : 'translate3d(0, -6px, 0)');
    }
    void content.offsetHeight;
    const dur = fastMotion ? 130 : 230;
    content.style.transition = fastMotion
      ? `height ${dur}ms cubic-bezier(0.2, 0, 0, 1), opacity ${dur}ms ease`
      : 'height 0.23s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.19s ease, transform 0.23s cubic-bezier(0.22, 1, 0.36, 1)';
    content.style.height = `${endH}px`;
    content.style.opacity = '1';
    content.style.transform = 'translate3d(0, 0, 0)';

    const timer = setTimeout(() => {
      clearInline();
      __detailsState.delete(det);
    }, dur + 16);
    __detailsState.set(det, { timer });

    if (!fastMotion && !wasInFlight) {
      const innerCards = det.querySelectorAll('.v2-tool-item');
      if (innerCards.length > 0) {
        staggerRevealCards(Array.from(innerCards).slice(0, 32), { baseDelay: 8, stepMs: 14, maxDelay: 84, sortVisual: true });
      } else if (det.classList.contains('settings-group')) {
        const rows = det.querySelectorAll(':scope > .settings-content > .row, :scope > .settings-content > pre, :scope > .settings-content > .tool-log-table');
        staggerRevealCards(Array.from(rows).slice(0, 14), { baseDelay: 8, stepMs: 16, maxDelay: 84, sortVisual: false });
      }
    }
  }
});

// ── 全站模态弹窗 (.modal-overlay) 触发点锚定苹果弹簧绽放与可打断速度继承离场引擎 ─────────
(function mountAppleModalChoreography() {
  if (typeof MutationObserver !== 'function') return;
  let lastTriggerX = 0;
  let lastTriggerY = 0;
  let lastTriggerAt = 0;
  document.addEventListener?.('pointerdown', (ev) => {
    if (typeof ev?.clientX === 'number' && typeof ev?.clientY === 'number') {
      lastTriggerX = ev.clientX;
      lastTriggerY = ev.clientY;
      lastTriggerAt = Date.now();
    }
  }, { passive: true, capture: true });

  const modalCloseTimers = new WeakMap();
  const modalOpenTimestamps = new WeakMap();
  const modalWaapiMap = new WeakMap();

  document.querySelectorAll('.modal-overlay').forEach((overlay) => {
    if (!overlay || overlay.classList?.contains('lg-modal-bound')) return;
    overlay.classList?.add('lg-modal-bound');
    let wasOpen = overlay.classList.contains('open');
    new MutationObserver(() => {
      const isOpen = overlay.classList.contains('open');
      if (isOpen === wasOpen) return;
      wasOpen = isOpen;

      const modalEl = overlay.querySelector?.(':scope > .modal') || null;
      const prevTimer = modalCloseTimers.get(overlay);
      const wasClosingMidFlight = Boolean(prevTimer);
      const openedAt = modalOpenTimestamps.get(overlay) || 0;
      const wasOpeningMidFlight = !isOpen && (Date.now() - openedAt) < 250;

      let snapOp = '';
      let snapTf = '';
      if (modalEl && (wasClosingMidFlight || wasOpeningMidFlight) && typeof window.getComputedStyle === 'function') {
        const cs = window.getComputedStyle(modalEl);
        snapOp = cs && cs.opacity ? String(cs.opacity) : '';
        snapTf = cs && cs.transform && cs.transform !== 'none' ? String(cs.transform) : '';
      }
      const prevAnim = modalEl ? modalWaapiMap.get(modalEl) : null;
      if (prevAnim) {
        try { prevAnim.cancel(); } catch (_) {}
        modalWaapiMap.delete(modalEl);
        if (modalEl && modalEl.style) modalEl.style.animation = '';
      }

      if (prevTimer) {
        clearTimeout(prevTimer);
        modalCloseTimers.delete(overlay);
      }
      const reduced = Boolean((__reducedMotionQuery && __reducedMotionQuery.matches) || document.documentElement?.classList?.contains('spring-reduced-motion'));
      if (!reduced && typeof window.__lgYieldWebglForTransition === 'function') {
        window.__lgYieldWebglForTransition(isOpen ? 245 : 175);
      }
      if (isOpen) {
        modalOpenTimestamps.set(overlay, Date.now());
        document.getElementById('lgVolumetric')?.classList?.remove('is-playing');
        overlay.classList.remove('is-closing');
        if (!reduced && (Date.now() - lastTriggerAt) < 900 && window.innerWidth > 0 && window.innerHeight > 0) {
          const dx = Math.max(-44, Math.min(44, (lastTriggerX - window.innerWidth * 0.5) * 0.12));
          const dy = Math.max(-32, Math.min(32, (lastTriggerY - window.innerHeight * 0.5) * 0.12));
          overlay.style?.setProperty('--modal-ox', `${Math.round(dx)}px`);
          overlay.style?.setProperty('--modal-oy', `${Math.round(dy)}px`);
        } else {
          overlay.style?.setProperty('--modal-ox', '0px');
          overlay.style?.setProperty('--modal-oy', '12px');
        }
        if (!reduced && wasClosingMidFlight && modalEl && snapTf && typeof modalEl.animate === 'function') {
          modalEl.style.animation = 'none';
          const anim = modalEl.animate([
            { opacity: snapOp || '0.5', transform: snapTf },
            { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
          ], { duration: 210, easing: 'cubic-bezier(0.22, 1.02, 0.36, 1)' });
          modalWaapiMap.set(modalEl, anim);
          anim.onfinish = () => {
            if (modalWaapiMap.get(modalEl) === anim) {
              modalWaapiMap.delete(modalEl);
              modalEl.style.animation = '';
            }
          };
        }
      } else if (!reduced) {
        overlay.classList.add('is-closing');
        if (wasOpeningMidFlight && modalEl && snapTf && typeof modalEl.animate === 'function') {
          modalEl.style.animation = 'none';
          const anim = modalEl.animate([
            { opacity: snapOp || '0.85', transform: snapTf },
            { opacity: 0, transform: 'translate3d(0, 6px, 0) scale(0.96)' },
          ], { duration: 155, easing: 'cubic-bezier(0.32, 0, 0.67, 0)' });
          modalWaapiMap.set(modalEl, anim);
        }
        const t = setTimeout(() => {
          overlay.classList.remove('is-closing');
          modalCloseTimers.delete(overlay);
          if (modalEl) {
            const curA = modalWaapiMap.get(modalEl);
            if (curA) { try { curA.cancel(); } catch (_) {} modalWaapiMap.delete(modalEl); }
            if (modalEl.style) modalEl.style.animation = '';
          }
        }, 172);
        modalCloseTimers.set(overlay, t);
      }
    }).observe(overlay, { attributes: true, attributeFilter: ['class'] });
  });

  // ── Apple macOS 模态层与抽屉焦点闭环管理（Focus Trap + inert 背景隔离 + 触发源焦点归还）──
  const FOCUSABLE_SEL = 'a[href], button:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';
  const activeDialogStack = [];
  const returnFocusMap = new WeakMap();
  let lastFocusedTrigger = null;

  document.addEventListener?.('pointerdown', (ev) => {
    const btn = ev?.target?.closest?.('button, a[href], summary, [role="button"], [tabindex]');
    if (btn) lastFocusedTrigger = btn;
  }, { passive: true, capture: true });

  function getBackgroundShellNodes() {
    return [
      document.querySelector?.('.sidebar'),
      document.querySelector?.('.workspace'),
      document.getElementById?.('lgBottomDockHost'),
    ].filter(Boolean);
  }

  function syncBackgroundInertState() {
    const shouldInert = activeDialogStack.length > 0;
    for (const node of getBackgroundShellNodes()) {
      if (shouldInert) {
        node.inert = true;
        node.setAttribute?.('aria-hidden', 'true');
      } else {
        node.inert = false;
        node.removeAttribute?.('aria-hidden');
      }
    }
  }

  function isElementVisibleForFocus(el) {
    if (!el || el.hidden || el.disabled) return false;
    if (typeof el.closest === 'function' && el.closest('[hidden]')) return false;
    if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) return false;
    return true;
  }

  function getFocusableWithin(container) {
    if (!container || typeof container.querySelectorAll !== 'function') return [];
    return Array.from(container.querySelectorAll(FOCUSABLE_SEL)).filter(isElementVisibleForFocus);
  }

  function pushActiveDialog(hostEl, dialogContainer) {
    if (!hostEl) return;
    const prevIdx = activeDialogStack.findIndex((x) => x.host === hostEl);
    if (prevIdx !== -1) activeDialogStack.splice(prevIdx, 1);
    const activeEl = document.activeElement;
    const opener = (activeEl && activeEl !== document.body && activeEl !== document.documentElement && !hostEl.contains?.(activeEl))
      ? activeEl
      : lastFocusedTrigger;
    if (opener) returnFocusMap.set(hostEl, opener);
    activeDialogStack.push({ host: hostEl, container: dialogContainer || hostEl });
    syncBackgroundInertState();
    setTimeout(() => {
      if (!activeDialogStack.some((x) => x.host === hostEl)) return;
      const box = dialogContainer || hostEl;
      if (document.activeElement && box.contains?.(document.activeElement)) return;
      const focusables = getFocusableWithin(box);
      const preferred = box.querySelector?.('[autofocus]') || focusables[0] || box;
      if (preferred && typeof preferred.focus === 'function') {
        try { preferred.focus({ preventScroll: true }); } catch { preferred.focus(); }
      }
    }, 18);
  }

  function popActiveDialog(hostEl) {
    if (!hostEl) return;
    const idx = activeDialogStack.findIndex((x) => x.host === hostEl);
    if (idx === -1) return;
    activeDialogStack.splice(idx, 1);
    syncBackgroundInertState();
    const opener = returnFocusMap.get(hostEl);
    returnFocusMap.delete(hostEl);
    if (activeDialogStack.length === 0 && opener && opener.isConnected && typeof opener.focus === 'function') {
      setTimeout(() => {
        if (activeDialogStack.length > 0) return;
        try { opener.focus({ preventScroll: true }); } catch { opener.focus(); }
      }, 16);
    }
  }

  document.querySelectorAll('.modal-overlay').forEach((overlay) => {
    const dialogBox = overlay.querySelector?.(':scope > .modal') || overlay;
    let openState = overlay.classList.contains('open');
    if (openState) pushActiveDialog(overlay, dialogBox);
    new MutationObserver(() => {
      const nextOpen = overlay.classList.contains('open') && !overlay.classList.contains('is-closing');
      if (nextOpen === openState) return;
      openState = nextOpen;
      if (nextOpen) pushActiveDialog(overlay, dialogBox);
      else popActiveDialog(overlay);
    }).observe(overlay, { attributes: true, attributeFilter: ['class'] });
  });

  for (const extraId of ['sessionDetailDrawer', 'wpGalleryModal']) {
    const extraEl = document.getElementById(extraId);
    if (!extraEl) continue;
    let extraOpen = !extraEl.hidden && !extraEl.classList.contains('is-closing');
    if (extraOpen) pushActiveDialog(extraEl, extraEl);
    new MutationObserver(() => {
      const nextOpen = !extraEl.hidden && !extraEl.classList.contains('is-closing');
      if (nextOpen === extraOpen) return;
      extraOpen = nextOpen;
      if (nextOpen) pushActiveDialog(extraEl, extraEl);
      else popActiveDialog(extraEl);
    }).observe(extraEl, { attributes: true, attributeFilter: ['hidden', 'class'] });
  }

  document.addEventListener?.('keydown', (ev) => {
    if (activeDialogStack.length === 0) return;
    const top = activeDialogStack[activeDialogStack.length - 1];
    if (!top || !top.container) return;

    if (ev.key === 'Escape') {
      if (top.host.id === 'sessionDetailDrawer') {
        const closeBtn = document.getElementById('sdCloseBtn');
        if (closeBtn) { ev.preventDefault(); closeBtn.click(); }
      } else if (top.host.classList?.contains('modal-overlay')) {
        const closeTrigger = top.container.querySelector?.('[id$="CloseBtn"], [id$="Cancel"], .modal-close, button[aria-label*="关闭"]');
        ev.preventDefault();
        if (closeTrigger) closeTrigger.click();
        else top.host.classList.remove('open');
      }
      return;
    }

    if (ev.key !== 'Tab') return;
    const list = getFocusableWithin(top.container);
    if (list.length === 0) {
      ev.preventDefault();
      if (typeof top.container.focus === 'function') top.container.focus();
      return;
    }
    const first = list[0];
    const last = list[list.length - 1];
    const cur = document.activeElement;
    if (ev.shiftKey) {
      if (cur === first || !top.container.contains?.(cur)) {
        ev.preventDefault();
        last.focus();
      }
    } else if (cur === last || !top.container.contains?.(cur)) {
      ev.preventDefault();
      first.focus();
    }
  }, true);

  window.__appleModalFocusController = {
    getStackSize: () => activeDialogStack.length,
    getFocusableWithin,
  };
})();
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
  store: 'market',
  plugins: 'market',
};
function normalizeConsolePage(page) {
  const raw = String(page || '').trim();
  if (raw.startsWith('ext:')) {
    const extId = raw.slice(4).trim();
    if (extId && window.__installedExtensionsMap instanceof Map && window.__installedExtensionsMap.has(extId)) {
      return `ext:${extId}`;
    }
    return 'overview';
  }
  const extAliasMap = window.__extCapsuleAliases;
  if (extAliasMap && Object.hasOwn(extAliasMap, raw)) {
    const extView = String(extAliasMap[raw] || '');
    const extId = extView.startsWith('ext:') ? extView.slice(4) : '';
    if (extId && window.__installedExtensionsMap instanceof Map && window.__installedExtensionsMap.has(extId)) {
      return `ext:${extId}`;
    }
  }
  const mapped = Object.hasOwn(consolePageAliases, raw) ? consolePageAliases[raw] : raw;
  return Object.hasOwn(consolePages, mapped) ? mapped : 'overview';
}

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

var __pageSwitchHydrateTimer = 0;
var __pageSliderSyncRaf = 0;

var LG_BOTTOM_DOCK_SPECS = [
  { id: 'personaMainTabs', page: 'persona' },
  {
    id: 'memMainTabs',
    page: 'memory',
    isVisible: () => {
      const sec = document.getElementById('section-sqlite-memory');
      return Boolean(!sec || !sec.hidden);
    },
  },
  { id: 'v2MainTabs', page: 'social-v2' },
  { id: 'slangMainTabs', page: 'slang' },
  { id: 'obJumpNav', page: 'onboarding' },
  { id: 'sessionsJumpNav', page: 'sessions' },
  { id: 'biliJumpNav', page: 'bilibili' },
  { id: 'douyinJumpNav', page: 'douyin' },
  { id: 'ncmJumpNav', page: 'ncm' },
  { id: 'accessJumpNav', page: 'access' },
  { id: 'opsJumpNav', page: 'operations' },
  { id: 'marketMainTabs', page: 'market' },
];

function syncLiquidBottomDock(page) {
  const host = document.getElementById('lgBottomDockHost');
  if (!host) return null;
  const activePage = normalizeConsolePage(page || (typeof currentConsolePage === 'string' ? currentConsolePage : 'overview'));
  const useBottomDock = !isStreamlinedMotionTheme();

  if (!host.__lgWheelBound && typeof host.addEventListener === 'function') {
    host.__lgWheelBound = true;
    host.addEventListener('wheel', (ev) => {
      const bar = ev.target?.closest?.('.lg-bottom-dock');
      if (!bar || (Number(bar.scrollWidth) || 0) <= (Number(bar.clientWidth) || 0) + 4) return;
      if (Math.abs(ev.deltaY) > Math.abs(ev.deltaX) && ev.deltaY !== 0) {
        bar.scrollLeft += ev.deltaY;
        window.__lgHorizontalScrollMask?.syncElement?.(bar);
        ev.preventDefault?.();
      }
    }, { passive: false });
  }
  if (!window.__lgBottomDockThemeObsBound && typeof MutationObserver === 'function' && document.documentElement) {
    window.__lgBottomDockThemeObsBound = true;
    new MutationObserver(() => {
      const cur = typeof currentConsolePage === 'string' ? currentConsolePage : 'overview';
      const bar = syncLiquidBottomDock(cur);
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          if (bar) bar.__lgSeg?.sync?.({ immediate: true });
          document.querySelectorAll('.v2-main-tabs.has-lg-thumb').forEach((el) => el?.__lgSeg?.sync?.({ immediate: true }));
        });
      }
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme-variant'] });
  }

  const pWrap = document.getElementById('personaSubNavWrap');
  if (pWrap) pWrap.classList?.toggle('is-dock-emptied', useBottomDock);

  let activeDockBar = null;
  if (useBottomDock) {
    for (const spec of LG_BOTTOM_DOCK_SPECS) {
      const bar = document.getElementById(spec.id);
      if (!bar) continue;
      if (!bar.__lgDockHomeAnchor && bar.parentNode && bar.parentNode !== host && typeof document.createComment === 'function') {
        const anchor = document.createComment('lg-dock-home:' + spec.id);
        bar.parentNode.insertBefore(anchor, bar);
        bar.__lgDockHomeAnchor = anchor;
      }
      if (bar.parentNode !== host) {
        host.appendChild(bar);
      }
      bar.classList?.add('lg-bottom-dock');
      const show = spec.page === activePage && (typeof spec.isVisible === 'function' ? spec.isVisible() : true);
      bar.hidden = !show;
      bar.classList?.toggle('is-dock-active', show);
      if (show) activeDockBar = bar;
    }
    host.hidden = !activeDockBar;
    if (document.documentElement?.dataset) {
      document.documentElement.dataset.lgHasBottomDock = activeDockBar ? '1' : '0';
    }
    if (activeDockBar) {
      window.__lgHorizontalScrollMask?.syncElement?.(activeDockBar);
    }
  } else {
    for (const spec of LG_BOTTOM_DOCK_SPECS) {
      const bar = document.getElementById(spec.id);
      if (!bar) continue;
      bar.classList?.remove('lg-bottom-dock', 'is-dock-active');
      if (bar.__lgDockHomeAnchor && bar.__lgDockHomeAnchor.parentNode && bar.parentNode === host) {
        bar.__lgDockHomeAnchor.parentNode.insertBefore(bar, bar.__lgDockHomeAnchor.nextSibling);
      }
      if (bar.dataset?.page) {
        bar.hidden = bar.dataset.page !== activePage;
      } else {
        bar.hidden = false;
      }
      window.__lgHorizontalScrollMask?.syncElement?.(bar);
    }
    host.hidden = true;
    if (document.documentElement?.dataset) {
      document.documentElement.dataset.lgHasBottomDock = '0';
    }
  }
  return activeDockBar;
}
window.syncLiquidBottomDock = syncLiquidBottomDock;

function setConsolePage(page, { updateHash = true, focus = false, target = '' } = {}) {
  flushActiveSubTabExits();
  if (__pageSwitchHydrateTimer) {
    clearTimeout(__pageSwitchHydrateTimer);
    __pageSwitchHydrateTimer = 0;
  }
  page = normalizeConsolePage(page);
  const prevPage = typeof currentConsolePage === 'string' ? currentConsolePage : '';
  const navMotion = resolvePrimaryNavDirection(prevPage, page);
  const isInteractiveSwitch = Boolean(window.__allViewsBootstrapped && navMotion.changed);
  if (isInteractiveSwitch && typeof window.__lgYieldWebglForTransition === 'function') {
    window.__lgYieldWebglForTransition(380);
  }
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
  if (isInteractiveSwitch) {
    // 清理可能残留的旧页克隆层，保持与切入第一页一致的清透无重影级联弹簧入场
    document.querySelectorAll?.('.lg-page-exit-ghost')?.forEach((n) => {
      try { n.remove(); } catch {}
    });
  }
  currentConsolePage = page;
  const isExtPage = page.startsWith('ext:');
  const activeExtId = isExtPage ? page.slice(4) : '';
  const activeExt = isExtPage && window.__installedExtensionsMap instanceof Map
    ? window.__installedExtensionsMap.get(activeExtId)
    : null;
  const extPageEl = document.getElementById('extCapsulePage');
  if (extPageEl && isExtPage) {
    extPageEl.dataset.page = page;
  }
  ensurePageBootLoaded(page);
  document.querySelectorAll('[data-page]').forEach((el) => {
    if (el.id === 'onboardingQuickBanner') {
      el.hidden = page !== 'overview' || el.dataset?.shouldShow !== '1';
      return;
    }
    el.hidden = isExtPage ? el.id !== 'extCapsulePage' : el.dataset.page !== page;
  });
  // 紧跟在全局 [data-page] 切换后同步二级单焦点分栏与已连接自动收起状态，杜绝跨页泄漏与整页长墙堆叠
  if (typeof window.syncOnboardingSectionVisibility === 'function') {
    window.syncOnboardingSectionVisibility();
  }
  if (page === 'social-v2' && typeof setV2MainTab === 'function') {
    if (target === 'section-v2-factcheck' || target === 'section-v2-trpg' || target === 'section-v2-qzone') {
      setV2MainTab('addons', { animate: false });
    } else {
      setV2MainTab(typeof currentV2MainTab === 'string' ? currentV2MainTab : 'wake', { animate: false });
    }
  } else {
    const factSec = document.getElementById('section-v2-factcheck');
    const trpgSec = document.getElementById('section-v2-trpg');
    const qzoneSec = document.getElementById('section-v2-qzone');
    if (factSec) factSec.hidden = true;
    if (trpgSec) trpgSec.hidden = true;
    if (qzoneSec) qzoneSec.hidden = true;
  }
  if (page === 'persona' && typeof setPersonaMainTab === 'function') {
    const targetPersonaPanel = target ? document.getElementById(target)?.dataset?.personaPanel : '';
    setPersonaMainTab(targetPersonaPanel || (typeof currentPersonaTab === 'string' ? currentPersonaTab : 'role'), { animate: false });
  }
  if (target && typeof window.revealSectionInSubTabs === 'function') {
    window.revealSectionInSubTabs(page, target);
  } else if (typeof window.syncActivePageSubTabs === 'function') {
    window.syncActivePageSubTabs(page);
  }
  if (target && (page === 'access' || page === 'operations' || page === 'onboarding')) {
    const jumpId = page === 'access' ? 'accessJumpNav' : (page === 'operations' ? 'opsJumpNav' : 'obJumpNav');
    const jumpNavEl = document.getElementById(jumpId);
    if (jumpNavEl) {
      jumpNavEl.querySelectorAll('[data-jump-target]').forEach((b) => {
        const on = b.dataset.jumpTarget === target;
        b.classList.toggle('is-active', on);
        b.setAttribute('aria-selected', String(on));
      });
    }
  }
  syncLiquidBottomDock(page);
  let activePrimaryNavBtn = null;
  const primaryNavRoot = document.getElementById('mainNav');
  (primaryNavRoot && typeof primaryNavRoot.querySelectorAll === 'function' ? primaryNavRoot.querySelectorAll('[data-view]') : []).forEach(button => {
    const selected = button.dataset.view === page;
    button.classList.toggle('active', selected);
    if (selected) {
      button.setAttribute('aria-current', 'page');
      activePrimaryNavBtn = button;
    } else {
      button.removeAttribute('aria-current');
    }
  });
  if (activePrimaryNavBtn && typeof window !== 'undefined' && Number(window.innerWidth) > 0 && window.innerWidth <= 860) {
    const navEl = document.getElementById('mainNav');
    if (navEl && (Number(navEl.scrollWidth) || 0) > (Number(navEl.clientWidth) || 0) + 4) {
      const targetLeft = Math.max(
        0,
        Math.round((Number(activePrimaryNavBtn.offsetLeft) || 0) + (Number(activePrimaryNavBtn.offsetWidth) || 0) * 0.5 - (Number(navEl.clientWidth) || 0) * 0.5)
      );
      const reduced = Boolean((__reducedMotionQuery && __reducedMotionQuery.matches) || document.documentElement?.classList?.contains('spring-reduced-motion'));
      if (typeof navEl.scrollTo === 'function' && window.__allViewsBootstrapped && !reduced) {
        navEl.scrollTo({ left: targetLeft, behavior: 'smooth' });
      } else {
        navEl.scrollLeft = targetLeft;
      }
      if (window.__lgHorizontalScrollMask?.syncElement) {
        window.__lgHorizontalScrollMask.syncElement(navEl);
      }
    }
  }
  if (typeof window.onConsolePageChangedForSidebar === 'function') {
    window.onConsolePageChangedForSidebar(page);
  }
  const bc = document.getElementById('breadcrumbPage');
  const pageTitleText = isExtPage
    ? (activeExt?.capsuleLabel || activeExt?.name || activeExtId || '扩展插件')
    : consolePages[page][0];
  const pageDescText = isExtPage
    ? (activeExt?.description || `扩展插件 ${activeExtId}`)
    : consolePages[page][2];
  if (bc) bc.textContent = pageTitleText;
  document.getElementById('pageTitle').textContent = pageTitleText;
  document.getElementById('pageDescription').textContent = pageDescText;
  document.title = pageTitleText + ' · AGY哈基米控制台';
  if (isExtPage && typeof window.renderExtensionCapsulePage === 'function') {
    window.renderExtensionCapsulePage(activeExtId);
  }
  if (updateHash && location.hash !== '#' + page) history.pushState({}, '', '#' + page);
  closeConsoleSearch();
  // 所有文本与显隐 DOM 写入已全部完成，集中读取侧栏与主画布几何尺寸（全局单次布局计算）
  if (typeof window.syncPrimaryNavThumb === 'function') {
    window.syncPrimaryNavThumb({ immediate: !window.__allViewsBootstrapped });
  }
  // 触发当前页面所有顶层卡片按侧边栏相对上下方向执行纵向空间同频滑移与焦平面凝结
  triggerPageCardCascade(page, { dirY: navMotion.dirY, span: navMotion.span });

  // 单帧合并全页所有液态滑块校准回调，杜绝分散多组 rAF 反复读写布局
  if (__pageSliderSyncRaf && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(__pageSliderSyncRaf);
    __pageSliderSyncRaf = 0;
  }
  __pageSliderSyncRaf = requestAnimationFrame(() => {
    __pageSliderSyncRaf = 0;
    if (currentConsolePage !== page) return;
    document.querySelector(`.page-jump-nav[data-page="${page}"]`)?.__lgSeg?.sync?.({ immediate: true });
    document.querySelectorAll(`[data-page="${page}"].has-lg-thumb, [data-page="${page}"] .has-lg-thumb, [data-page="${page}"] .v2-main-tabs, [data-page="${page}"] .sess-filter-tabs, #lgBottomDockHost .lg-bottom-dock:not([hidden])`).forEach((bar) => {
      bar?.__lgSeg?.sync?.({ immediate: true });
    });
    if (page === 'overview' && typeof syncLiquidEffortThumb === 'function') syncLiquidEffortThumb({ immediate: true });
    if (page === 'slang' && typeof syncSlangTabIndicator === 'function') syncSlangTabIndicator();
    if (page === 'sessions' && typeof syncSessTabIndicators === 'function') syncSessTabIndicators({ immediate: true });
  });

  if (page === 'overview') tickBridgeUptimeDisplay();
  if (page !== 'bilibili' && typeof stopBiliQrPollLoop === 'function') stopBiliQrPollLoop();

  const runPageHydration = () => {
    __pageSwitchHydrateTimer = 0;
    if (currentConsolePage !== page) return;
    if (page === 'overview') {
      if (typeof loadOnboardingConfig === 'function') void loadOnboardingConfig();
      void refreshOverviewCostMetric();
      void refreshOverviewLivePreview();
      void refreshOverviewExtras(lastKnownStatus, { force: true });
    } else if (page === 'slang') {
      if (typeof refreshSlang === 'function') void refreshSlang();
    } else if (page === 'persona') {
      if (typeof refreshRoles === 'function') void refreshRoles({ force: true });
      if (typeof currentPersonaTab === 'string' && currentPersonaTab === 'studio') {
        if (typeof loadRefImages === 'function') void loadRefImages();
      }
      if (typeof currentPersonaTab === 'string' && currentPersonaTab === 'stickers') {
        if (typeof loadStickerManager === 'function') void loadStickerManager();
        if (typeof loadKaomojiConfig === 'function') void loadKaomojiConfig();
      }
    } else if (page === 'memory') {
      if (typeof refreshSqliteMemoryOverview === 'function') void refreshSqliteMemoryOverview();
      if (typeof refreshSharedMemory === 'function') void refreshSharedMemory({ fillForm: !smFormInitialized });
    } else if (page === 'access') {
      if (typeof loadBotPermissions === 'function') void loadBotPermissions();
      if (typeof loadGenericChannelConfig === 'function') void loadGenericChannelConfig();
      if (typeof loadRemoteTaskPanel === 'function') void loadRemoteTaskPanel({ fillForm: false });
      if (typeof loadJoinRequestsPanel === 'function') void loadJoinRequestsPanel({ fillForm: false });
    } else if (page === 'operations') {
      if (typeof refreshExtensionsPanel === 'function') void refreshExtensionsPanel();
    } else if (page === 'market') {
      if (typeof renderMarketPage === 'function') renderMarketPage();
      if (typeof refreshExtensionMarket === 'function') void refreshExtensionMarket({ force: false });
    } else if (page === 'bilibili') {
      if (typeof refreshBiliAdmin === 'function') void refreshBiliAdmin({ fillForm: !biliFormLoaded });
    } else if (page === 'douyin') {
      if (typeof refreshDouyinAdmin === 'function') void refreshDouyinAdmin({ fillForm: !dyFormLoaded });
    } else if (page === 'ncm') {
      if (typeof refreshNcmAdmin === 'function') void refreshNcmAdmin({ fillForm: !window.__ncmFormLoaded });
    } else if (page === 'sessions') {
      if (typeof loadOnboardingConfig === 'function') void loadOnboardingConfig();
      if (typeof refreshSessions === 'function') void refreshSessions();
      if (!wlContactsAutoFetched && typeof fetchContactsQuietly === 'function') {
        wlContactsAutoFetched = true;
        void fetchContactsQuietly({ manual: false });
      }
    } else if (page === 'social-v2') {
      if (typeof loadVoiceLibrary === 'function') loadVoiceLibrary();
      if (typeof renderV2WakeMonitor === 'function') void renderV2WakeMonitor();
      if (typeof loadSilenceJudge === 'function') void loadSilenceJudge();
      if (!cgFormInitialized && typeof refreshSessions === 'function') void refreshSessions();
    } else if (page === 'onboarding') {
      if (typeof loadOnboardingConfig === 'function') loadOnboardingConfig();
    }
  };

  if (page === 'market' && typeof renderMarketPage === 'function') {
    renderMarketPage();
  }

  // 用户主动交互切页期间：
  // 1) 将后台 API 拉取推迟至 340ms（等主卡片弹簧与侧栏水滴完全落稳后再静默执行，彻底消除 155ms 撞在动画半山腰的二次掉帧）；
  // 2) 20 秒热缓存：刚访问过的页面来回切换时 0 请求、0 列表重建，秒切满帧；首屏引导与无哈希程序跳转则同步直发。
  window.__pageLastHydratedAt = window.__pageLastHydratedAt || Object.create(null);
  if (isInteractiveSwitch && (updateHash || focus)) {
    const lastAt = Number(window.__pageLastHydratedAt[page]) || 0;
    const isFresh = lastAt > 0 && (Date.now() - lastAt) < 20000;
    if (!isFresh) {
      __pageSwitchHydrateTimer = setTimeout(() => {
        window.__pageLastHydratedAt[page] = Date.now();
        runPageHydration();
      }, 340);
    }
  } else {
    window.__pageLastHydratedAt[page] = Date.now();
    runPageHydration();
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
window.setConsolePage = setConsolePage;

// ── 左侧一级导航坞 (#mainNav) 液态玻璃二阶弹簧纵向滑动胶囊 + 轻拂动量选页 ──────────
(function mountPrimaryNavLiquidThumb() {
  const nav = document.getElementById('mainNav');
  if (!nav || nav.classList?.contains('has-lg-nav-thumb') || typeof document.createElement !== 'function') return;
  const thumb = document.createElement('span');
  if (!thumb || !thumb.style) return;
  thumb.className = 'lg-nav-thumb';
  thumb.setAttribute?.('aria-hidden', 'true');
  nav.prepend?.(thumb);
  nav.classList?.add('has-lg-nav-thumb');

  const st = {
    x: 0, y: 0, w: 0, h: 0,
    tx: 0, ty: 0, tw: 0, th: 0,
    vx: 0, vy: 0, vw: 0, vh: 0,
    pressP: 0, vPress: 0,
    gelY: 0, vGelY: 0,
    ready: false,
    raf: 0,
    lastTs: 0,
    pressing: false,
    dragging: false,
  };

  function getActiveBtn() {
    return nav.querySelector?.('.nav-item.active') || null;
  }

  function getNavTrackItems() {
    return Array.from(nav.querySelectorAll?.('.nav-item, .nav-label') || []).filter(
      (el) => el && !el.hidden && el.style?.display !== 'none' && Number(el.offsetHeight) > 0
    );
  }

  let lastNavW = -1;
  let lastNavH = -1;
  let lastNavLive = false;
  let lastNavDrag = false;
  const lastNavVars = Object.create(null);
  const setNavVar = (prop, val) => {
    if (lastNavVars[prop] === val) return;
    lastNavVars[prop] = val;
    thumb.style.setProperty?.(prop, val);
  };
  const qNavPress = (v) => (v <= 0.004 ? '0' : (v >= 0.985 ? '1' : (Math.round(v * 40) / 40).toFixed(3)));
  const qNavGel = (v) => (v <= 0.003 ? '0' : (Math.round(v * 60) / 60).toFixed(3));
  const qNavFlight = (v) => (v <= 0.01 ? '0' : (Math.round(v * 32) / 32).toFixed(3));

  function renderThumb() {
    const speed = Math.hypot(st.vx, st.vy);
    const dist = Math.hypot(st.tx - st.x, st.ty - st.y);
    const glideP = Math.min(1, dist / 26);
    const gelClamped = Math.max(0, Math.min(0.11, st.gelY));
    const flight = Math.max(st.pressing || st.dragging ? 1 : 0, Math.min(1, Math.max(speed / 420, glideP, gelClamped * 9)));
    const pClamped = Math.max(0, Math.min(1.02, st.pressP));
    const stretchY = (1 + 0.085 * pClamped) * (1 + gelClamped);
    const stretchX = (1 + 0.028 * pClamped) / Math.sqrt(1 + gelClamped);
    const isLive = Boolean(st.pressing || st.dragging || pClamped > 0.06 || flight > 0.05 || gelClamped > 0.008);
    // 仅在按住侧栏胶囊慢速拖拽放大镜时启用三通道 SVG 位移透镜与逐项 mask-image 镂空；普通点击切页快速飞行走纯 GPU 变换，0 滤镜重算
    const liveTextLens = Boolean(st.pressing || st.dragging);
    const curW = Math.max(0, st.w);
    const curH = Math.max(0, st.h);
    if (Math.abs(curW - lastNavW) >= 0.1) {
      thumb.style.width = `${curW.toFixed(1)}px`;
      lastNavW = curW;
    }
    if (Math.abs(curH - lastNavH) >= 0.1) {
      thumb.style.height = `${curH.toFixed(1)}px`;
      lastNavH = curH;
    }
    thumb.style.transform = `translate3d(${st.x.toFixed(2)}px, ${st.y.toFixed(2)}px, 0) scale(${stretchX.toFixed(3)}, ${stretchY.toFixed(3)})`;
    setNavVar('--nav-flight', qNavFlight(flight));
    setNavVar('--nav-press-p', qNavPress(pClamped));
    setNavVar('--nav-gel', qNavGel(gelClamped));
    if (Math.abs(st.vy) > 4) setNavVar('--nav-dir', st.vy >= 0 ? '1' : '-1');
    if (lastNavLive !== isLive) {
      lastNavLive = isLive;
      nav.classList?.toggle?.('is-nav-live', isLive);
    }
    const dragNow = Boolean(st.dragging);
    if (lastNavDrag !== dragNow) {
      lastNavDrag = dragNow;
      nav.classList?.toggle?.('is-nav-dragging', dragNow);
    }
    if (typeof window.__lgSyncDropletLens === 'function') {
      const lensOn = Boolean(isLive && liveTextLens);
      window.__lgSyncDropletLens(nav, {
        active: lensOn,
        items: lensOn ? getNavTrackItems() : null,
        x: st.x,
        y: st.y,
        w: curW,
        h: curH,
        sx: stretchX,
        sy: stretchY,
        skewDeg: 0,
        radiusPx: 11,
      });
    }
  }

  function stepSpring(ts) {
    st.raf = 0;
    const dt = st.lastTs ? Math.min(0.032, Math.max(0.004, (ts - st.lastTs) / 1000)) : 0.016;
    st.lastTs = ts;
    const sub = dt * 0.25;
    const k = st.dragging ? 720 : 465;
    const c = st.dragging ? 42 : 38.5;
    const dist = Math.hypot(st.tx - st.x, st.ty - st.y);
    const tPress = (st.pressing || st.dragging) ? 1 : (dist > 4 ? Math.min(0.92, dist / 34) : 0);
    const noMag = Boolean(document.documentElement?.dataset?.noMagnetic === '1');
    // 4 子步积分：~110ms 成形 (1850/86) / ~330ms 消融 (210/29) 非对称临界阻尼弹簧 + 滞后 gelSpring (240/31)
    for (let s = 0; s < 4; s += 1) {
      for (const [p, tp, vp] of [['x', 'tx', 'vx'], ['y', 'ty', 'vy'], ['w', 'tw', 'vw'], ['h', 'th', 'vh']]) {
        const force = (st[tp] - st[p]) * k - st[vp] * c;
        st[vp] += force * sub;
        st[p] += st[vp] * sub;
      }
      const kPress = tPress > st.pressP ? 1850 : 210;
      const cPress = tPress > st.pressP ? 86.0 : 29.0;
      st.vPress += ((tPress - st.pressP) * kPress - st.vPress * cPress) * sub;
      st.pressP += st.vPress * sub;
      const tGelY = noMag ? 0 : Math.min(0.082, Math.abs(st.vy) * 0.000052);
      st.vGelY += ((tGelY - st.gelY) * 240 - st.vGelY * 31.0) * sub;
      st.gelY += st.vGelY * sub;
    }
    const err = Math.abs(st.tx - st.x) + Math.abs(st.ty - st.y) + Math.abs(st.tw - st.w) + Math.abs(st.th - st.h);
    const vel = Math.abs(st.vx) + Math.abs(st.vy) + Math.abs(st.vw) + Math.abs(st.vh);
    const pressSettled = Math.abs(st.pressP - tPress) < 0.005 && Math.abs(st.vPress) < 0.03;
    const gelSettled = Math.abs(st.gelY) < 0.0025 && Math.abs(st.vGelY) < 0.018;
    if (err < 0.25 && vel < 0.85 && pressSettled && gelSettled && !st.dragging && !st.pressing) {
      st.x = st.tx; st.y = st.ty; st.w = st.tw; st.h = st.th;
      st.vx = 0; st.vy = 0; st.vw = 0; st.vh = 0;
      st.pressP = 0; st.vPress = 0;
      st.gelY = 0; st.vGelY = 0;
      st.lastTs = 0;
      renderThumb();
      return;
    }
    renderThumb();
    if (typeof requestAnimationFrame === 'function') st.raf = requestAnimationFrame(stepSpring);
  }

  function getNavOffset(el) {
    let x = 0;
    let y = 0;
    let cur = el;
    let guard = 0;
    while (cur && cur !== nav && guard < 8) {
      x += Number(cur.offsetLeft) || 0;
      y += Number(cur.offsetTop) || 0;
      const nextParent = cur.offsetParent;
      if (!nextParent || (typeof nav.contains === 'function' && nextParent !== nav && !nav.contains(nextParent))) {
        break;
      }
      cur = nextParent;
      guard += 1;
    }
    return { x, y };
  }

  function sync({ immediate = false } = {}) {
    const btn = getActiveBtn();
    if (!btn) {
      if (st.ready && thumb.style.opacity !== '0') thumb.style.opacity = '0';
      return;
    }
    if (btn.offsetWidth <= 0 || btn.offsetHeight <= 0) return;
    if (thumb.style.opacity === '0') thumb.style.opacity = '';
    const pos = getNavOffset(btn);
    st.tx = pos.x;
    st.ty = pos.y;
    st.tw = btn.offsetWidth;
    st.th = btn.offsetHeight;
    const reduced = Boolean((__reducedMotionQuery && __reducedMotionQuery.matches) || document.documentElement?.classList?.contains('spring-reduced-motion'));
    if (!st.ready || immediate || reduced) {
      st.x = st.tx; st.y = st.ty; st.w = st.tw; st.h = st.th;
      st.vx = 0; st.vy = 0; st.vw = 0; st.vh = 0;
      st.pressP = 0; st.vPress = 0;
      st.gelY = 0; st.vGelY = 0;
      st.ready = true;
      if (st.raf && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(st.raf); st.raf = 0; }
      st.lastTs = 0;
      renderThumb();
      return;
    }
    if (!st.dragging && Math.hypot(st.tx - st.x, st.ty - st.y) > 8) {
      st.vPress = Math.max(st.vPress, 3.5);
    }
    if (!st.raf && typeof requestAnimationFrame === 'function') {
      st.lastTs = 0;
      st.raf = requestAnimationFrame(stepSpring);
    }
  }
  window.syncPrimaryNavThumb = sync;
  nav.__lgNav = { sync, _state: st, getNavOffset };

  // 支持按住当前激活导航项上下拖拽轻拂快速掠过选页（按压瞬间化为 Apple 零底影清透水晶透镜，曲边掠过标题实时折射色散）
  let dragPtrId = null;
  let startY = 0;
  let baseThumbY = 0;
  let lastMoveY = 0;
  let lastMoveT = 0;
  let dragVy = 0;
  let dragNavSnapshot = null;
  const abortThumbDragForReorder = () => {
    dragNavSnapshot = null;
    dragPtrId = null;
    window.__lgNavDragging = false;
    st.pressing = false;
    st.dragging = false;
    nav.classList?.remove?.('is-nav-pressing', 'is-nav-dragging');
    sync({ immediate: true });
  };
  nav.addEventListener?.('pointerdown', (ev) => {
    if (ev.button !== 0) return;
    if (ev.target?.closest?.('.nav-drag-handle') || document.documentElement?.dataset?.sidebarDragging === '1') return;
    const btn = ev.target?.closest?.('.nav-item.active');
    if (!btn || window.innerWidth <= 860) return;
    dragPtrId = ev.pointerId;
    startY = ev.clientY;
    baseThumbY = st.y;
    lastMoveY = ev.clientY;
    lastMoveT = Date.now();
    dragVy = 0;
    const visItems = Array.from(nav.querySelectorAll('.nav-item')).filter((b) => !b.hidden && b.offsetHeight > 0 && b.style.display !== 'none');
    const measuredBoxes = visItems.map((b) => {
      const p = getNavOffset(b);
      return { el: b, top: p.y, cy: p.y + b.offsetHeight * 0.5 };
    });
    dragNavSnapshot = measuredBoxes.length ? {
      minY: measuredBoxes[0].top,
      maxY: measuredBoxes[measuredBoxes.length - 1].top,
      boxes: measuredBoxes,
    } : null;
    window.__lgNavDragging = true;
    st.pressing = true;
    st.dragging = false;
    nav.classList?.add?.('is-nav-pressing');
    if (!st.raf && typeof requestAnimationFrame === 'function') {
      st.lastTs = 0;
      st.raf = requestAnimationFrame(stepSpring);
    }
  });
  window.addEventListener?.('pointermove', (ev) => {
    if (dragPtrId == null || (ev.pointerId != null && ev.pointerId !== dragPtrId)) return;
    if (document.documentElement?.dataset?.sidebarDragging === '1') {
      abortThumbDragForReorder();
      return;
    }
    const dy = ev.clientY - startY;
    if (!st.dragging && Math.abs(dy) < 5) return;
    st.dragging = true;
    const now = Date.now();
    const dt = Math.max(4, now - lastMoveT) / 1000;
    const instVy = (ev.clientY - lastMoveY) / dt;
    dragVy = dragVy * 0.35 + instVy * 0.65;
    lastMoveY = ev.clientY;
    lastMoveT = now;
    if (!dragNavSnapshot) return;
    const { minY, maxY } = dragNavSnapshot;
    let targetY = baseThumbY + dy;
    if (targetY < minY) targetY = minY - (1 - Math.exp(-(minY - targetY) / 28)) * 7;
    else if (targetY > maxY) targetY = maxY + (1 - Math.exp(-(targetY - maxY) / 28)) * 7;
    st.ty = targetY;
    if (!st.raf && typeof requestAnimationFrame === 'function') st.raf = requestAnimationFrame(stepSpring);
  });
  const finishDrag = (ev) => {
    if (dragPtrId == null || (ev?.pointerId != null && ev.pointerId !== dragPtrId)) return;
    if (document.documentElement?.dataset?.sidebarDragging === '1') {
      abortThumbDragForReorder();
      return;
    }
    const wasDragging = st.dragging;
    const snap = dragNavSnapshot;
    dragNavSnapshot = null;
    dragPtrId = null;
    window.__lgNavDragging = false;
    st.pressing = false;
    st.dragging = false;
    nav.classList?.remove?.('is-nav-pressing', 'is-nav-dragging');
    if (!wasDragging) {
      if (!st.raf && typeof requestAnimationFrame === 'function') {
        st.lastTs = 0;
        st.raf = requestAnimationFrame(stepSpring);
      }
      return;
    }
    const items = snap ? snap.boxes.map((x) => x.el) : Array.from(nav.querySelectorAll('.nav-item')).filter((b) => !b.hidden && b.offsetHeight > 0 && b.style.display !== 'none');
    if (!items.length) { sync(); return; }
    const projectedCenterY = st.y + st.h * 0.5 + Math.max(-180, Math.min(180, dragVy * 0.085));
    let best = items[0];
    let bestDist = Infinity;
    for (const b of items) {
      const p = getNavOffset(b);
      const cY = p.y + b.offsetHeight * 0.5;
      const d = Math.abs(cY - projectedCenterY);
      if (d < bestDist) { bestDist = d; best = b; }
    }
    st.vy += Math.max(-900, Math.min(900, dragVy * 0.42));
    if (best?.dataset?.view) {
      nav.__suppressNextClick = true;
      setTimeout(() => { nav.__suppressNextClick = false; }, 60);
      setConsolePage(best.dataset.view, { focus: false });
      sync();
    } else {
      sync();
    }
  };
  window.addEventListener?.('pointerup', finishDrag);
  window.addEventListener?.('pointercancel', finishDrag);
  window.addEventListener?.('resize', () => sync({ immediate: true }));
  if (typeof ResizeObserver === 'function') {
    try { new ResizeObserver(() => sync({ immediate: true })).observe(nav); } catch {}
  }
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => sync({ immediate: true }));
})();

document.querySelectorAll('[data-view]').forEach(button => {
  button.__catViewBound = true;
  button.addEventListener('click', (ev) => {
    const nav = document.getElementById('mainNav');
    if (nav?.__suppressNextClick && button.closest?.('#mainNav')) {
      ev.preventDefault?.();
      return;
    }
    setConsolePage(button.dataset.view, { focus: true, target: button.dataset.target });
  });
});
function decodeConsoleHashRoute(rawHash) {
  const trimmed = String(rawHash || '').replace(/^#/, '').trim();
  if (!trimmed) return '';
  try {
    return decodeURIComponent(trimmed).trim();
  } catch {
    return trimmed;
  }
}

window.addEventListener('hashchange', () => {
  const raw = decodeConsoleHashRoute(location.hash);
  if (!raw) {
    setConsolePage('overview', { updateHash: false });
    return;
  }
  if (raw.startsWith('ext:')) {
    const extId = raw.slice(4).trim();
    const isInstalled = Boolean(extId && window.__installedExtensionsMap instanceof Map && window.__installedExtensionsMap.has(extId));
    setConsolePage(isInstalled ? `ext:${extId}` : 'market', { updateHash: false });
    return;
  }
  const extAliases = window.__extCapsuleAliases;
  if (extAliases && Object.hasOwn(extAliases, raw)) {
    setConsolePage(raw, { updateHash: false });
    return;
  }
  if (Object.hasOwn(consolePages, raw) || Object.hasOwn(consolePageAliases, raw)) {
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
    card.className = 'lg-inset-box';
    card.style.cssText = 'padding:10px;border-radius:10px';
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

function renderQqFirstReply(cohorts) {
  const target = document.getElementById('ovQqFirstReply');
  if (!target) return;
  if (!cohorts?.length) {
    target.textContent = '暂无可比较的首条回复回执。';
    return;
  }
  const sections = [];
  for (const [backend, mode] of [['agy-cli', 'CLI'], ['client-ls', '免 CLI']]) {
    for (const [conversation, kind] of [['first', '新会话'], ['continued', '续聊'], ['unknown', '会话状态未知']]) {
      const cohort = cohorts.find(item => item.backend === backend && item.conversation === conversation);
      if (!cohort) continue;
      const block = document.createElement('details');
      const heading = document.createElement('summary');
      heading.textContent = mode + ' · ' + kind + ' · ' + cohort.n + ' 条' + (cohort.n < 20 ? '（样本少）' : '');
      const table = document.createElement('table');
      table.style.cssText = 'width:100%;text-align:right;font-variant-numeric:tabular-nums';
      function appendRow(parent, cells, tag) {
        const tr = document.createElement('tr');
        for (const value of cells) {
          const cell = document.createElement(tag);
          if (!tr.firstChild) cell.style.textAlign = 'left';
          cell.textContent = value;
          tr.append(cell);
        }
        parent.append(tr);
      }
      const header = document.createElement('thead');
      appendRow(header, ['阶段', 'P50', 'P95', '样本'], 'th');
      const body = document.createElement('tbody');
      for (const [key, name] of [
        ['inboundMs', '接收至调度'], ['mergeMs', '合并等待'], ['wakeToRequestMs', '唤醒至请求'],
        ['firstTextMs', '请求至首段文本'], ['textToReadyMs', '首段文本至回复就绪'],
        ['sendQueueMs', '就绪至发送'], ['oneBotMs', 'OneBot 发送至确认'], ['totalMs', '收到至确认'],
      ]) {
        const stat = cohort.stages?.[key];
        appendRow(body, [name, stat?.p50 ?? '—', stat?.p95 ?? '—', stat?.n ?? 0], 'td');
      }
      table.append(header, body);
      block.append(heading, table);
      sections.push(block);
    }
  }
  const open = [...target.children].filter(el => el.open).map(el => el.firstChild.textContent.split(' · ').slice(0, 2).join(' · '));
  for (const section of sections) {
    section.open = open.includes(section.firstChild.textContent.split(' · ').slice(0, 2).join(' · '));
  }
  target.replaceChildren(...sections);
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
  renderQqFirstReply(perf?.qqFirstReply);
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
  const transcript = cls?.transcriptSource;
  setChip('ovClsTranscriptSource', transcript?.samples
    ? '日志 ' + transcript.disk + ' · RPC ' + transcript.trajectory + ' · 无正文 ' + transcript.noText + ' · 监听报错 ' + transcript.watchErrorTurns
    : '—');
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
  setChip('ovClsCompactStatus', fp?.simpleQuestionCompact !== false && (fp?.enabled === false || fp?.promptDiet === false)
    ? '暂未生效，需开启极速链路和同会话增量瘦身。' : '');
  document.querySelectorAll('input[data-cls-fp]').forEach((chk) => {
    const key = chk.getAttribute('data-cls-fp');
    if (!key || chk.disabled) return;
    if (fp) chk.checked = fp[key] !== false;
  });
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
      const compact = key === 'simpleQuestionCompact';
      const fp = res.config?.fastPath;
      if (compact && fp?.simpleQuestionCompact !== nextVal) {
        throw new Error('当前后端未确认 QQ 简单问句设置');
      }
      if (res?.config) {
        __ovLastSocialV2Config = res.config;
        renderClientLsSpeedupPanel(lastKnownStatus?.observability?.clientLsSpeedup || null, __ovLastSocialV2Config);
      }
      if (key === 'directAtTurbo' && nextVal && res?.config?.fastPath?.directAtTurbo !== true) {
        throw new Error('当前后端未确认开启群聊直接 @ 加速');
      }
      const label = compact ? 'QQ 简单问句精简上下文'
        : key === 'directAtTurbo' ? '群聊直接 @ 加速' : `免 CLI 提速项：${key}`;
      if (compact && nextVal && (fp.enabled === false || fp.promptDiet === false)) {
        showConsoleToast('已保存，暂未生效。请开启极速链路和同会话增量瘦身。');
      } else {
        showConsoleToast(`已${nextVal ? '开启' : '关闭'}${label}`);
      }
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
let __ovLastNcmStatus = null;
let __ovLastMemOverview = null;
let __ovSelectedPresetId = '';

const OV_PRESET_LABELS = Object.freeze({
  eco: '极简省流',
  balanced: '日常均衡',
  lively: '活跃群聊',
  full: '完整模式',
  custom: '自定义配置',
});

function syncOverviewPresetFromV2(activeId) {
  const id = String(activeId ?? '').trim();
  __ovSelectedPresetId = OV_PRESET_LABELS[id] ? id : '';
  __ovExtrasFetchAt = 0;
  const nameEl = document.getElementById('ovPresetName');
  if (!nameEl) return;
  if (__ovSelectedPresetId) {
    nameEl.textContent = OV_PRESET_LABELS[__ovSelectedPresetId];
  } else if (id.startsWith('custom:')) {
    const targetId = id.slice(7);
    const list = typeof v2CustomPresetsCache !== 'undefined' && Array.isArray(v2CustomPresetsCache) ? v2CustomPresetsCache : [];
    const found = list.find((p) => p && p.id === targetId);
    nameEl.textContent = found?.name || '自定义预设';
  } else if (id === '') {
    nameEl.textContent = '手动微调';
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
    if (c.activePreset === '') {
      __ovSelectedPresetId = '';
      return '手动微调';
    }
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

function setOvChannelRowState(chipId, dotId, detailId, label, text, tone, fullTip = '') {
  const dot = document.getElementById(dotId);
  const chip = document.getElementById(chipId);
  const detail = document.getElementById(detailId);
  if (dot) dot.className = `ov-dot ${tone || 'is-idle'}`;
  if (detail) detail.textContent = String(text || '—');
  if (chip) chip.title = `${label}：${fullTip || text || '—'}（点击配置）`;
}

function renderOverviewMemoryTile(memOv) {
  const mainEl = document.getElementById('ovMemoryMain');
  const metaEl = document.getElementById('ovMemoryMeta');
  const stateEl = document.getElementById('ovMemoryState');
  const dotEl = document.getElementById('ovMemoryDot');
  const fFacts = document.getElementById('ovMemFlagFacts');
  const fWiki = document.getElementById('ovMemFlagWiki');
  const fEvents = document.getElementById('ovMemFlagEvents');
  if (!mainEl) return;

  const ov = (memOv && typeof memOv === 'object')
    ? memOv
    : (typeof memUiState !== 'undefined' && memUiState?.overview ? memUiState.overview : null);
  if (!ov || typeof ov !== 'object') return;

  const c = ov.counts || {};
  const rawList = Array.isArray(ov.profiles) ? ov.profiles : [];
  let profilesCount = Number(c.l2 || 0);
  if (rawList.length) {
    profilesCount = typeof mergeProfilesByUser === 'function'
      ? mergeProfilesByUser(rawList).length
      : rawList.length;
  }
  const factsCount = Number(c.l1 || 0);
  const wikiCount = Number(c.wikiPages || 0);
  const eventsCount = Number(c.l0 || 0);
  const dmCount = Number(c.dmProfiles || 0);
  const conflictsCount = Number(c.conflicts || 0);
  const dlqCount = Number(c.dlqPending || 0);

  mainEl.textContent = `${profilesCount} 画像`;
  if (stateEl) {
    stateEl.textContent = conflictsCount > 0
      ? `待裁决 ${conflictsCount}`
      : `星图 ${profilesCount + factsCount}`;
  }
  if (metaEl) {
    metaEl.textContent = dlqCount > 0 ? `待重试 ${dlqCount}` : `私聊 ${dmCount}`;
  }
  if (dotEl) {
    dotEl.className = dlqCount > 0 ? 'ov-dot is-err' : (conflictsCount > 0 ? 'ov-dot is-active' : 'ov-dot is-ok');
  }
  if (fFacts) {
    fFacts.textContent = `事实 ${factsCount}`;
    fFacts.classList.toggle('is-on', factsCount > 0);
  }
  if (fWiki) {
    fWiki.textContent = `Wiki ${wikiCount}`;
    fWiki.classList.toggle('is-on', wikiCount > 0);
  }
  if (fEvents) {
    const evShort = eventsCount >= 10000 ? `${(eventsCount / 1000).toFixed(1)}k` : String(eventsCount);
    fEvents.textContent = `事件 ${evShort}`;
    fEvents.classList.toggle('is-on', eventsCount > 0);
  }
  const navCnt = document.getElementById('navMemoryCount');
  if (navCnt && (navCnt.textContent === '—' || !navCnt.textContent)) {
    navCnt.textContent = String(profilesCount);
  }
}

function renderOverviewChannelsTile(status, douyinData, ncmData) {
  const sumEl = document.getElementById('ovChannelsSummary');
  const st = status && typeof status === 'object' ? status : {};
  const bili = st.bilibili || {};
  let biliText = '未登录';
  let biliTip = '未登录';
  let biliTone = 'is-idle';
  if (bili.loggedIn) {
    const base = bili.enabled ? '监听中' : '已连接';
    const q = bili.quota;
    biliText = base;
    biliTip = (q && Number.isFinite(Number(q.commentsLimit)))
      ? `${base} · 评论 ${Number(q.commentsUsed || 0)}/${Number(q.commentsLimit)}`
      : base;
    biliTone = 'is-ok';
  }
  setOvChannelRowState('ovChBiliChip', 'ovChBiliDot', 'ovChBiliDetail', 'B站', biliText, biliTone, biliTip);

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
        dyText = douyinData.runtime?.windowState === 'minimized' ? '待命' : '已就绪';
        dyTone = 'is-ok';
      }
    }
  } else {
    const navDy = document.getElementById('navDouyinBadge')?.textContent?.trim();
    if (navDy) {
      dyText = navDy === '后台待命' ? '待命' : navDy;
      if (navDy === '刷片中' || navDy === '播放中') dyTone = 'is-active is-pulse';
      else if (navDy === '已就绪' || navDy === '后台待命') dyTone = 'is-ok';
    }
  }
  setOvChannelRowState('ovChDouyinChip', 'ovChDouyinDot', 'ovChDouyinDetail', '抖音', dyText, dyTone);

  const wc = st.wechat || {};
  let wcText = '去接入';
  let wcTip = '去接入 →';
  let wcTone = 'is-idle';
  if (wc.enabled) {
    if (wc.connected) {
      const rel = wc.lastPacketAt > 0 ? formatOvRelativeTime(wc.lastPacketAt) : '';
      wcText = '已连接';
      wcTip = rel ? `已连接 · ${rel}` : '已连接';
      wcTone = 'is-ok';
    } else {
      wcText = '待连接';
      wcTip = '待连接';
      wcTone = 'is-idle';
    }
  }
  setOvChannelRowState('ovChWechatChip', 'ovChWechatDot', 'ovChWechatDetail', '微信', wcText, wcTone, wcTip);

  let ncmText = '未登录';
  let ncmTip = '未扫码登录';
  let ncmTone = 'is-idle';
  if (ncmData && typeof ncmData === 'object') {
    const room = ncmData.room;
    const inRoom = Boolean(room && room.active);
    const playing = Boolean(inRoom && room.playing);
    const trackName = room?.track?.name ? String(room.track.name) : '';
    if (ncmData.loggedIn) {
      if (playing) {
        ncmText = '听歌中';
        ncmTip = trackName ? `听歌中 · ${trackName}` : '一起听播放中';
        ncmTone = 'is-active is-pulse';
      } else if (inRoom) {
        ncmText = '在房';
        ncmTip = trackName ? `在房待命 · ${trackName}` : '一起听房间待命';
        ncmTone = 'is-ok';
      } else {
        ncmText = '已登录';
        ncmTip = ncmData.profile?.nickname ? `已登录 · ${ncmData.profile.nickname}` : '已登录空闲';
        ncmTone = 'is-ok';
      }
    }
    const navNcm = document.getElementById('navNcmBadge');
    if (navNcm) {
      navNcm.textContent = !ncmData.loggedIn ? '扫码' : (playing ? '听歌中' : (inRoom ? '在房' : '空闲'));
    }
  } else {
    const navNcmText = document.getElementById('navNcmBadge')?.textContent?.trim();
    if (navNcmText && navNcmText !== '扫码') {
      ncmText = navNcmText === '空闲' ? '已登录' : navNcmText;
      ncmTip = ncmText;
      ncmTone = navNcmText === '听歌中' ? 'is-active is-pulse' : 'is-ok';
    }
  }
  setOvChannelRowState('ovChNcmChip', 'ovChNcmDot', 'ovChNcmDetail', '网易云', ncmText, ncmTone, ncmTip);

  const activeCount = [biliTone, dyTone, wcTone, ncmTone].filter((t) => t !== 'is-idle').length;
  if (sumEl) sumEl.textContent = activeCount > 0 ? `${activeCount} / 4 活跃` : '均空闲';
}

async function refreshOverviewExtras(status, { force = false } = {}) {
  const hasTiles = document.getElementById('ovPresetTile') || document.getElementById('ovChannelsTile') || document.getElementById('ovMemoryTile');
  if (!hasTiles) return;
  const paused = Boolean(status?.socialV2Paused);
  if (__ovLastSocialV2Config) {
    renderOverviewPresetTile(__ovLastSocialV2Config, paused, {
      slang: __ovLastSocialV2Slang,
      wakeHourly: __ovLastWakeHourly,
    });
  }
  renderOverviewMemoryTile(__ovLastMemOverview);
  renderOverviewChannelsTile(status, __ovLastDouyinStatus, __ovLastNcmStatus);

  const now = Date.now();
  if (__ovExtrasInFlight || document.hidden) return;
  if (!force && __ovExtrasFetchAt > 0 && now - __ovExtrasFetchAt < 15_000) return;
  __ovExtrasFetchAt = now;
  __ovExtrasInFlight = true;
  try {
    const [cfgSettled, dySettled, ncmSettled, memSettled] = await Promise.allSettled([
      api('/api/socialV2/config'),
      api('/api/douyin/status'),
      api('/api/ncm/status'),
      api('/api/memory-v2/overview'),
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
    }
    if (ncmSettled.status === 'fulfilled' && ncmSettled.value?.ok) {
      __ovLastNcmStatus = ncmSettled.value;
    }
    if (memSettled.status === 'fulfilled' && memSettled.value?.ok) {
      __ovLastMemOverview = memSettled.value;
      renderOverviewMemoryTile(__ovLastMemOverview);
    }
    renderOverviewChannelsTile(lastKnownStatus || status, __ovLastDouyinStatus, __ovLastNcmStatus);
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
  // 1) 移除完整或未闭合思考块与内部猫猫协议标签（<cat-reply> / <cat-silent> / || 分段符等）
  text = text
    .replace(/<think>[\s\S]*?<\/think>/gi, ' ')
    .replace(/<think>[\s\S]*$/gi, ' ')
    .replace(/<cat-(?:silent|meta|thought|debug)(?:\s[^>]*)?>[\s\S]*?<\/cat-(?:silent|meta|thought|debug)>/gi, ' ')
    .replace(/<\/?cat-[a-z0-9_-]+(?:\s[^>]*)?>/gi, ' ')
    .replace(/<cat-[a-z0-9_-]+(?:\s[^>]*)?$/gi, ' ')
    .replace(/\s*\|\|\s*/g, ' ');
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
          displayLine: '正在思考…',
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
          item.displayLine = '正在思考…';
        }
      } else if (type === 'text_delta') {
        const delta = String(ev.delta ?? '');
        if (delta) {
          item.state = 'running';
          item.stateLabel = '回复中';
          item.replyText = (item.replyText + delta).slice(-180);
          const cleaned = cleanOvLiveSnippet(item.replyText);
          if (cleaned) item.replyPreview = cleaned;
          item.displayLine = cleaned || '正在组织回复…';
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
        item.displayLine = `正在${toolLabel}…`;
      } else if (type === 'tool_result') {
        const evTool = ev.toolName || ev.tool;
        const toolLabel = translateOvLiveTool(evTool);
        if (ev.isError) {
          item.displayLine = `${toolLabel}出错`;
        } else if (item.state === 'running') {
          item.stateLabel = '思考中';
          item.displayLine = item.replyPreview ? item.replyPreview : '正在思考…';
        }
      } else if (type === 'turn_end') {
        item.state = 'done';
        if (ev.status === 'ABORTED') {
          item.stateLabel = '已中止';
          item.displayLine = '本轮已中止';
        } else {
          const respClean = cleanOvLiveSnippet(ev.response);
          const candidate = item.replyPreview || cleanOvLiveSnippet(item.replyText) || respClean;
          if (item.didReply || (candidate && !isOvDivingReceipt(candidate))) {
            item.stateLabel = '已回复';
            item.displayLine = candidate && !isOvDivingReceipt(candidate) ? candidate : '已完成本轮回复';
          } else {
            item.stateLabel = '潜水';
            item.displayLine = '本轮选择潜水';
          }
        }
      } else if (type === 'turn_error') {
        item.state = 'error';
        item.stateLabel = '出错';
        const errClean = cleanOvLiveSnippet(ev.error, 50);
        item.displayLine = errClean || '回合执行出错';
      } else if (type === 'turn_aborted') {
        item.state = 'error';
        item.stateLabel = '已中止';
        item.displayLine = '回合已被中止';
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
          displayLine: toolLabel ? `正在${toolLabel}…` : '正在思考…',
        });
      }
    }

    for (const it of byTurn.values()) {
      if (it.state === 'running' && !runningKeys.has(it.sessionKey)) {
        it.state = 'done';
        const candidate = it.replyPreview || cleanOvLiveSnippet(it.replyText);
        if (it.didReply || (candidate && !isOvDivingReceipt(candidate))) {
          it.stateLabel = '已回复';
          it.displayLine = candidate && !isOvDivingReceipt(candidate) ? candidate : '已完成本轮回复';
        } else {
          it.stateLabel = '潜水';
          it.displayLine = '本轮选择潜水';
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

    const liveKickerIcon = '<svg class="lg-sf-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.6 3.5h10.8a1.4 1.4 0 0 1 1.4 1.4v5.4a1.4 1.4 0 0 1-1.4 1.4H6.2L3.1 14v-2.3H2.6a1.4 1.4 0 0 1-1.4-1.4V4.9a1.4 1.4 0 0 1 1.4-1.4Z"/></svg>';
    const nextHtml = items.length
      ? items.map((it) => {
          const name = summarizeOvLiveSessionName(it.sessionKey, sessionNames);
          const itemCls = it.state === 'running' ? ' is-running' : (it.state === 'error' ? ' is-error' : '');
          const dotCls = it.state === 'running'
            ? 'ov-dot is-active is-pulse'
            : (it.state === 'error' ? 'ov-dot is-err' : 'ov-dot is-ok');
          return `<button type="button" class="ov-live-item${itemCls}" data-live-key="${esc(it.sessionKey)}" title="点击进入实时围观（${esc(it.stateLabel)}）">`
            + `<div class="ov-tile-kicker"><span>${liveKickerIcon} 最新动态</span><span class="ov-tile-kicker-right"><span class="ov-tile-time">${esc(formatOvLiveClock(it.ts))}</span><span class="ov-tile-arrow" aria-hidden="true">↗</span></span></div>`
            + `<div class="ov-tile-main"><i class="${dotCls}"></i><span class="ov-tile-val">${esc(name)}</span><span class="ov-tile-state">${esc(it.stateLabel)}</span></div>`
            + `<div class="ov-tile-sub"><span class="ov-tile-ellipsis">${esc(it.displayLine || '—')}</span></div>`
            + `</button>`;
        }).join('')
      : '<button type="button" class="ov-live-item is-idle" data-live-open="1" title="点击进入实时围观">'
        + `<div class="ov-tile-kicker"><span>${liveKickerIcon} 最新动态</span><span class="ov-tile-kicker-right"><span class="ov-tile-time">—</span><span class="ov-tile-arrow" aria-hidden="true">↗</span></span></div>`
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
  const agyMode = String(agy.backend || '').trim();
  const isOpenAi = isAgy && agyMode === 'openai-compat';
  const isGeminiApi = isAgy && agyMode === 'gemini-api';
  const quotaFallback = Boolean(isAgy && agy.quotaFallbackActive);
  const useClientLs = isAgy && agyMode === 'client-ls';
  const ready = status.dshReady !== undefined ? Boolean(status.dshReady) : Boolean(status.dshConnected);
  const engineReady = isAgy
    ? (agy.engineReady !== undefined
      ? Boolean(agy.engineReady)
      : (isOpenAi
        ? Boolean(agy.externalApi?.openaiReady ?? agy.externalApi?.hasOpenaiApiKey)
        : (isGeminiApi
          ? Boolean(agy.externalApi?.geminiReady ?? agy.externalApi?.hasGeminiApiKey)
          : (useClientLs ? Boolean(agy.clientLsConnected) : (agy.binaryExists !== undefined ? Boolean(agy.binaryExists) : ready)))))
    : ready;
  const activeTurns = Number.isFinite(Number(agy.activeTurns)) ? Number(agy.activeTurns) : 0;
  const engName = isAgy
    ? (isOpenAi
      ? 'OpenAI API'
      : (isGeminiApi
        ? 'Gemini API'
        : (quotaFallback ? 'API 兜底' : (useClientLs ? 'AGY 内置' : 'AGY CLI'))))
    : '推理引擎';
  const engState = engineReady ? 'ok' : 'err';
  const engVal = engineReady
    ? (activeTurns > 0
      ? `${quotaFallback ? '兜底中' : '思考中'} (${activeTurns})`
      : (quotaFallback ? '429 兜底中' : '运行中'))
    : '未就绪';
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
      updLabel.textContent = verTxt;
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
    const agyMode = String(agy.backend || '').trim();
    const isOpenAi = agyMode === 'openai-compat';
    const isGeminiApi = agyMode === 'gemini-api';
    const quotaFallback = Boolean(agy.quotaFallbackActive);
    const useClientLs = agyMode === 'client-ls';
    const extCfg = agy.externalApi || {};
    const activeModelDisplay = isOpenAi
      ? (extCfg.openaiModel || agy.defaultModel || currentLiveModel || 'OpenAI API')
      : (isGeminiApi
        ? (extCfg.geminiModel || agy.defaultModel || currentLiveModel || 'Gemini API')
        : (agy.defaultModel || currentLiveModel || 'Antigravity'));
    const agyReady = agy.engineReady !== undefined
      ? Boolean(agy.engineReady)
      : (isOpenAi
        ? Boolean(extCfg.openaiReady ?? extCfg.hasOpenaiApiKey)
        : (isGeminiApi
          ? Boolean(extCfg.geminiReady ?? extCfg.hasGeminiApiKey)
          : (useClientLs ? Boolean(agy.clientLsConnected) : (agy.binaryExists !== undefined ? Boolean(agy.binaryExists) : ready))));
    const activeTurns = Number.isFinite(Number(agy.activeTurns)) ? Number(agy.activeTurns) : currentActiveTurns;
    updateLiveActiveBadge(activeTurns);
    if (activeModelDisplay) updateLiveModelChip(activeModelDisplay, (isOpenAi || isGeminiApi) ? 'none' : agy.defaultEffort);
    const activeEngineShort = isOpenAi
      ? 'OpenAI API'
      : (isGeminiApi
        ? 'Gemini API'
        : (quotaFallback ? 'API 兜底' : (useClientLs ? '客户端引擎' : 'AGY CLI')));
    if (!agyReady) {
      connection.textContent = isOpenAi
        ? 'OpenAI API 未配置'
        : (isGeminiApi
          ? 'Gemini API 未配置'
          : (useClientLs ? '客户端引擎未连接' : 'AGY CLI 未就绪'));
      connection.className = 'status-badge offline';
      if (metricDsh) { metricDsh.textContent = '未就绪'; metricDsh.className = 'err'; }
      if (metricDshHint) {
        metricDshHint.textContent = isOpenAi
          ? '请在「机器人接入」页填写 OpenAI 兼容 Base URL、API Key 与默认模型'
          : (isGeminiApi
            ? '请在「机器人接入」页填写 Google Gemini API Key 与默认模型'
            : (useClientLs
              ? '请保持 Google Antigravity 客户端窗口开启，或在接入页切换外部 API'
              : '未检测到 agy CLI，可在「机器人接入」页切换内置引擎或外部 API'));
      }
    } else if (activeTurns > 0) {
      connection.textContent = `${activeEngineShort} 思考中 (${activeTurns})`;
      connection.className = 'status-badge online';
      if (metricDsh) { metricDsh.textContent = `${quotaFallback ? '兜底思考' : '思考中'} (${activeTurns})`; metricDsh.className = 'ok'; }
      if (metricDshHint) metricDshHint.textContent = `${activeModelDisplay} · ${activeTurns} 个活跃回合`;
    } else {
      connection.textContent = isOpenAi
        ? 'OpenAI 兼容 API 就绪'
        : (isGeminiApi
          ? 'Gemini 官方 API 就绪'
          : (quotaFallback
            ? '额度兜底 API 接管中'
            : (useClientLs ? '客户端引擎就绪' : 'AGY CLI (Ultra) 就绪')));
      connection.className = 'status-badge online';
      if (metricDsh) {
        metricDsh.textContent = isOpenAi
          ? 'OpenAI API 就绪'
          : (isGeminiApi
            ? 'Gemini API 就绪'
            : (quotaFallback
              ? 'API 兜底运行中'
              : (useClientLs ? '内置引擎就绪' : 'AGY CLI 就绪')));
        metricDsh.className = 'ok';
      }
      if (metricDshHint) {
        metricDshHint.textContent = isOpenAi
          ? `${activeModelDisplay} · OpenAI 兼容直连`
          : (isGeminiApi
            ? `${activeModelDisplay} · Google 官方直连`
            : (quotaFallback
              ? 'AGY 429 冷却中 · 已自动切换外部 API 接管'
              : `${activeModelDisplay} · ${useClientLs ? '免 CLI 直连' : '随时响应'}`));
      }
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
    const needGuide = !(obConn && hasAllow);
    if (banner.dataset) banner.dataset.shouldShow = needGuide ? '1' : '0';
    banner.hidden = currentConsolePage !== 'overview' || !needGuide;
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
  // 上游健康与首屏静态占位文字同步降级，避免通道异常时界面仍停留在「读取中 / 检测中」
  const isMcpChannelErr = Boolean(window.__CAT_MCP_APP__ && (error?.isMcpChannelError || /内嵌|MCP|握手超时/i.test(String(error?.message || ''))));
  document.getElementById('metricOnebot').textContent = '未知';
  document.getElementById('metricOnebot').className = '';
  document.getElementById('metricOnebotHint').textContent = isMcpChannelErr ? '点击右上角 🌐 在浏览器打开控制台' : '当前状态可能已过期';
  const roleHint = document.getElementById('metricOverviewRoleHint');
  if (roleHint && /读取中/.test(roleHint.textContent || '')) roleHint.textContent = '等待连接恢复';
  const costHint = document.getElementById('metricOverviewCostHint');
  if (costHint && /读取中/.test(costHint.textContent || '')) costHint.textContent = '等待连接恢复';
  const ffmpegEl = document.getElementById('ovStatFfmpeg');
  if (ffmpegEl && /检测中/.test(ffmpegEl.textContent || '')) ffmpegEl.textContent = '未知';
  document.getElementById('onebotWarn').style.display = 'none';
  const alert = document.getElementById('connectionAlert');
  if (error?.message === '未授权') {
    alert.textContent = '访问令牌无效或已取消输入。请使用启动日志中的控制台链接重新打开。';
  } else if (isMcpChannelErr) {
    const port = Number(window.__CAT_SIDECAR__?.bridgePort) || 3120;
    alert.textContent = `客户端内嵌通道未响应，请点击右上角 🌐 在浏览器打开（http://127.0.0.1:${port}/），或关闭并重开左侧「AGY哈基米控制台」标签页。`;
  } else {
    alert.textContent = '无法连接桥接服务，当前显示的是上次同步结果。请检查桥接是否运行，或刷新页面重试。';
  }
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
    const hid = el.closest('[hidden]');
    if (hid && hid !== section && !hid.hasAttribute('data-v2-panel') && !hid.classList.contains('mem-panel')) return;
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
function isConsoleSearchOpen() {
  return Boolean(searchResults && !searchResults.hidden && !(searchResults.classList && searchResults.classList.contains('is-pop-closing')));
}
function syncConsoleSearchHighlight(btn, immediate = false) {
  if (!searchResults) return;
  const hl = searchResults.querySelector('.lg-search-hl');
  if (!hl) return;
  if (!btn || !searchResults.contains(btn)) {
    hl.classList.remove('is-active');
    return;
  }
  const y = Number(btn.offsetTop) || 0;
  const h = Number(btn.offsetHeight) || 36;
  if (immediate || !hl.classList.contains('is-active')) {
    hl.classList.add('is-snap');
  } else {
    hl.classList.remove('is-snap');
  }
  hl.style.height = `${h}px`;
  hl.style.transform = `translate3d(0, ${y}px, 0)`;
  hl.classList.add('is-active');
}
function closeConsoleSearch(opts) {
  if (!searchResults || !searchInput) return;
  searchInput.setAttribute('aria-expanded', 'false');
  const popCtrl = typeof window !== 'undefined' ? window.__lgPopover : null;
  if (popCtrl && typeof popCtrl.close === 'function') {
    popCtrl.close(searchResults, searchInput, { immediate: Boolean(opts && opts.immediate) });
  } else {
    searchResults.hidden = true;
  }
}
const EXT_SEARCH_MODULE_LABELS = {
  daily: '日常与人格',
  behavior: '群聊与行为',
  channels: '渠道与连接',
  ops: '管理与运维',
};

function resolveSearchModuleLabel(modId) {
  const clean = String(modId || 'ops').trim().toLowerCase();
  const fromLogic = globalThis.SidebarNavLogic?.getModuleMeta?.(clean)?.label;
  return fromLogic || EXT_SEARCH_MODULE_LABELS[clean] || '管理与运维';
}

function collectDynamicExtensionSearchMatches(query) {
  const primaryEntries = [];
  const settingEntries = [];
  const installedMap = window.__installedExtensionsMap instanceof Map ? window.__installedExtensionsMap : new Map();

  for (const ext of installedMap.values()) {
    if (!ext || !ext.id) continue;
    const extId = String(ext.id).trim();
    const titleLabel = String(ext.capsuleLabel || ext.name || extId).trim();
    const modLabel = resolveSearchModuleLabel(ext.module);
    const cmds = Array.isArray(ext.commands)
      ? ext.commands.map((c) => (typeof c === 'string' ? c : (c?.command || c?.name || ''))).map((s) => String(s || '').trim()).filter(Boolean)
      : [];
    const tags = Array.isArray(ext.tags) ? ext.tags.map((t) => String(t || '').trim()).filter(Boolean) : [];
    const hay = [
      '已装插件', '插件胶囊', modLabel,
      extId, ext.name, ext.capsuleLabel, ext.capsuleId, ext.description,
      ...cmds, ...tags,
    ].filter(Boolean).join(' ').toLowerCase();

    if (hay.includes(query)) {
      const matchedCmd = cmds.find((c) => c.toLowerCase().includes(query));
      primaryEntries.push({
        page: `ext:${extId}`,
        label: matchedCmd ? `${titleLabel} (${matchedCmd})` : titleLabel,
        caption: `已装插件 · ${modLabel}`,
        onSelect: () => {
          setConsolePage(`ext:${extId}`, { focus: true });
        },
      });
    }

    const settings = Array.isArray(ext.settings) ? ext.settings : [];
    for (const s of settings) {
      if (!s || !s.key) continue;
      const sKey = String(s.key).trim();
      const sLabel = String(s.label || sKey).trim();
      const sHay = [
        '插件设置', titleLabel, ext.name, extId,
        sKey, sLabel, s.description, s.placeholder,
      ].filter(Boolean).join(' ').toLowerCase();
      if (!sHay.includes(query)) continue;
      settingEntries.push({
        page: `ext:${extId}`,
        label: `${titleLabel} · ${sLabel}`,
        caption: '插件设置',
        onSelect: () => {
          setConsolePage(`ext:${extId}`, { focus: true });
          const fieldId = `ext_cap_cfg_${extId}_${sKey}`;
          const rawEl = document.getElementById(fieldId);
          if (!rawEl) return;
          const aqBtn = rawEl.parentElement?.querySelector?.('.aq-select-btn');
          const focusEl = (rawEl.classList?.contains('aq-native-hidden') && aqBtn) ? aqBtn : rawEl;
          const rowEl = rawEl.closest?.('.ext-field-row') || focusEl;
          rowEl.scrollIntoView?.({ block: 'center', behavior: 'instant' });
          focusEl.focus?.({ preventScroll: true });
          rowEl.classList?.add?.('search-highlight');
          setTimeout(() => rowEl.classList?.remove?.('search-highlight'), 2000);
        },
      });
    }
  }

  const marketList = typeof window.__getExtensionMarketList === 'function'
    ? window.__getExtensionMarketList()
    : [];
  if (Array.isArray(marketList)) {
    for (const item of marketList) {
      if (!item || !item.id) continue;
      const itemId = String(item.id).trim();
      if (!itemId || installedMap.has(itemId)) continue;
      const modLabel = resolveSearchModuleLabel(item.module);
      const cmds = Array.isArray(item.commands)
        ? item.commands.map((c) => (typeof c === 'string' ? c : (c?.command || c?.name || ''))).map((s) => String(s || '').trim()).filter(Boolean)
        : [];
      const tags = Array.isArray(item.tags) ? item.tags.map((t) => String(t || '').trim()).filter(Boolean) : [];
      const mktHay = [
        '插件商店', '扩展市场', modLabel,
        itemId, item.name, item.capsuleLabel, item.summary, item.description, item.author,
        ...cmds, ...tags,
      ].filter(Boolean).join(' ').toLowerCase();
      if (!mktHay.includes(query)) continue;
      const baseName = String(item.name || itemId).trim();
      primaryEntries.push({
        page: 'market',
        label: item.version ? `${baseName} (v${item.version})` : baseName,
        caption: `插件商店 · ${item.installed ? '已安装' : '可获取'}`,
        onSelect: () => {
          if (typeof window.openExtensionMarket === 'function') {
            window.openExtensionMarket({ tab: 'browse', module: '', highlightId: itemId });
          } else {
            setConsolePage('market', { focus: true });
          }
        },
      });
    }
  }

  return { primaryEntries, settingEntries };
}

searchInput.addEventListener('input', () => {
  const query = searchInput.value.trim().toLowerCase();
  if (!query) return closeConsoleSearch();
  const popCtrl = typeof window !== 'undefined' ? window.__lgPopover : null;
  if (popCtrl && typeof popCtrl.cancelClose === 'function') popCtrl.cancelClose(searchResults);
  searchResults.replaceChildren();
  const staticHits = featureIndex.filter(entry => ((consolePages[entry.page]?.[0] || entry.page) + entry.label + (entry.target?.id || '')).toLowerCase().includes(query));
  const staticSections = staticHits.filter(entry => entry.target?.tagName === 'SECTION');
  const staticControls = staticHits.filter(entry => entry.target?.tagName !== 'SECTION');
  const dynHits = collectDynamicExtensionSearchMatches(query);
  const matches = [...staticSections, ...dynHits.primaryEntries, ...dynHits.settingEntries, ...staticControls].slice(0, 12);
  if (!matches.length) {
    const empty = document.createElement('p');
    empty.textContent = '未找到匹配功能，试试「唤醒」「白名单」或「插件商店」。';
    searchResults.append(empty);
  } else {
    const hl = document.createElement('div');
    hl.className = 'lg-search-hl';
    hl.setAttribute('aria-hidden', 'true');
    searchResults.append(hl);
  }
  matches.forEach((entry, idx) => {
    const button = document.createElement('button');
    button.type = 'button';
    if (idx === 0) button.classList.add('is-search-active');
    const title = document.createElement('span'); title.textContent = entry.label;
    const caption = document.createElement('small');
    caption.textContent = entry.caption || (entry.openUpdaterModal ? '升级控制面板' : (consolePages[entry.page]?.[0] || entry.page));
    button.append(title,caption);
    button.addEventListener('click', () => {
      if (typeof entry.onSelect === 'function') {
        closeConsoleSearch();
        entry.onSelect();
        return;
      }
      if (entry.openUpdaterModal) {
        closeConsoleSearch();
        openUpdaterSearchBtn.click();
        return;
      }
      const hostSec = entry.target.closest('section[id]');
      setConsolePage(entry.page, { target: hostSec ? hostSec.id : (entry.target.id || '') });
      const personaPanel = entry.target.closest('[data-persona-panel]');
      if (personaPanel && typeof setPersonaMainTab === 'function') {
        setPersonaMainTab(personaPanel.dataset.personaPanel);
      }
      const v2Panel = entry.target.closest('[data-v2-panel]');
      if (v2Panel && typeof setV2MainTab === 'function') {
        setV2MainTab(v2Panel.dataset.v2Panel);
      } else if ((hostSec?.id === 'section-v2-factcheck' || hostSec?.id === 'section-v2-trpg' || hostSec?.id === 'section-v2-qzone') && typeof setV2MainTab === 'function') {
        setV2MainTab('addons');
      }
      if (hostSec && typeof window.revealSectionInSubTabs === 'function') {
        window.revealSectionInSubTabs(entry.page, hostSec.id);
      }
      let ancestor = entry.target.closest('details');
      while (ancestor) { ancestor.open = true; ancestor = ancestor.parentElement.closest('details'); }
      if (entry.target.closest('.slang-panel')) {
        const panels = { slangPanelCandidate: 'candidate', slangPanelConfirmed: 'confirmed', slangPanelRejected: 'rejected' };
        setSlangTab(panels[entry.target.closest('.slang-panel').id]);
      }
      closeConsoleSearch();
      entry.target.scrollIntoView({ block:'center', behavior:'instant' });
      if (!entry.target.hasAttribute('tabindex') && !entry.target.matches('input,textarea,select,button,summary')) entry.target.tabIndex = -1;
      entry.target.focus({ preventScroll:true });
      entry.target.classList.add('search-highlight');
      setTimeout(() => entry.target.classList.remove('search-highlight'), 2000);
    });
    searchResults.append(button);
  });
  if (popCtrl && typeof popCtrl.open === 'function') {
    popCtrl.open(searchResults, searchInput);
  } else {
    searchResults.hidden = false;
  }
  searchInput.setAttribute('aria-expanded','true');
  const firstBtn = searchResults.querySelector('button');
  if (firstBtn) syncConsoleSearchHighlight(firstBtn, true);
});
searchResults.addEventListener('pointerover', event => {
  const btn = event.target?.closest?.('button');
  if (!btn || !searchResults.contains(btn)) return;
  searchResults.querySelectorAll('button.is-search-active').forEach(b => b.classList.remove('is-search-active'));
  btn.classList.add('is-search-active');
  syncConsoleSearchHighlight(btn, false);
});
searchResults.addEventListener('focusin', event => {
  const btn = event.target?.closest?.('button');
  if (!btn || !searchResults.contains(btn)) return;
  searchResults.querySelectorAll('button.is-search-active').forEach(b => b.classList.remove('is-search-active'));
  btn.classList.add('is-search-active');
  syncConsoleSearchHighlight(btn, false);
});
searchInput.addEventListener('keydown', event => {
  if (event.key === 'Escape') closeConsoleSearch();
  if ((event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter') && isConsoleSearchOpen()) {
    const items = [...searchResults.querySelectorAll('button')];
    if (!items.length) return;
    event.preventDefault();
    const target = event.key === 'ArrowUp' ? items[items.length - 1] : items[0];
    target.focus();
    if (event.key === 'Enter') target.click();
  }
});
document.addEventListener('click', event => { if (!event.target.closest('.search-wrap')) closeConsoleSearch(); });
searchResults.addEventListener('keydown', event => {
  if (event.key === 'Escape') { closeConsoleSearch(); searchInput.focus(); return; }
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    const items = [...searchResults.querySelectorAll('button')];
    if (!items.length) return;
    event.preventDefault();
    const curIdx = items.indexOf(document.activeElement);
    const nextIdx = event.key === 'ArrowDown'
      ? (curIdx + 1) % items.length
      : (curIdx <= 0 ? items.length - 1 : curIdx - 1);
    items[nextIdx].focus();
  }
});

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
    for (const overlayId of ['localInstallModalOverlay', 'modPublishModalOverlay', 'feedbackModalOverlay', 'updateModalOverlay']) {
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
