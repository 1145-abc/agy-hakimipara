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

    const onAnimEnd = (ev) => {
      if (ev && ev.target !== el) return;
      cleanup();
    };
    const cleanup = () => {
      const t = __staggerTimers.get(el);
      if (t) {
        clearTimeout(t);
        __staggerTimers.delete(el);
      }
      el.removeEventListener?.('animationend', onAnimEnd);
      el.classList.remove('is-stagger-pop');
      el.style.removeProperty('--stagger-delay');
      el.style.removeProperty('--lg-page-shift-y');
    };
    el.addEventListener('animationend', onAnimEnd);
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
  const onDoneAnimEnd = (ev) => {
    if (ev && ev.target !== el) return;
    done();
  };
  const done = () => {
    const t = __subPanelTimers.get(el);
    if (t) {
      clearTimeout(t);
      __subPanelTimers.delete(el);
    }
    el.removeEventListener?.('animationend', onDoneAnimEnd);
    el.classList.remove('is-subpanel-pop');
  };
  el.addEventListener('animationend', onDoneAnimEnd);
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
    const tabletop = document.getElementById('section-v2-tabletop');
    if (isSubTabElVisible(fact)) inner.push(fact);
    if (isSubTabElVisible(qzone)) inner.push(qzone);
    if (isSubTabElVisible(trpg)) inner.push(trpg);
    if (isSubTabElVisible(tabletop)) inner.push(tabletop);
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
  v1: 'social-v2',
  bili: 'bilibili',
  wx: 'wechat',
  weixin: 'wechat',
  dy: 'douyin',
  music: 'ncm',
  netease: 'ncm',
  settings: 'operations',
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
  const rawPage = normalizeConsolePage(page);
  if (rawPage === 'access' && !target) target = 'section-remote-task';
  page = rawPage === 'access' ? 'sessions' : rawPage;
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
  } else if (page === 'wechat') {
    if (typeof loadWechatDualPanel === 'function') void loadWechatDualPanel({ fillForm: true });
  } else if (page === 'ncm') {
    if (typeof refreshNcmAdmin === 'function') void refreshNcmAdmin({ fillForm: true });
  } else if (page === 'sessions') {
    if (typeof refreshSessions === 'function') void refreshSessions();
    if (typeof loadSecurity === 'function') void loadSecurity();
    if (typeof loadRemoteTaskPanel === 'function') void loadRemoteTaskPanel({ fillForm: true });
    if (typeof loadJoinRequestsPanel === 'function') void loadJoinRequestsPanel({ fillForm: true });
  } else if (page === 'social-v2') {
    if (typeof loadV2Config === 'function') void loadV2Config();
    if (typeof refreshV2Activity === 'function') void refreshV2Activity();
    if (typeof loadV2ToolLog === 'function') void loadV2ToolLog();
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
  const rawPage = normalizeConsolePage(page);
  if (rawPage === 'access' && !target) target = 'section-remote-task';
  page = rawPage === 'access' ? 'sessions' : rawPage;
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
    if (target === 'section-v2-factcheck' || target === 'section-v2-trpg' || target === 'section-v2-tabletop' || target === 'section-v2-qzone') {
      if (typeof setV2AddonTab === 'function') setV2AddonTab(target, { animate: false });
      setV2MainTab('addons', { animate: false });
    } else {
      setV2MainTab(typeof currentV2MainTab === 'string' ? currentV2MainTab : 'wake', { animate: false });
    }
  } else {
    const addonsNav = document.getElementById('v2AddonsSubTabs');
    const factSec = document.getElementById('section-v2-factcheck');
    const trpgSec = document.getElementById('section-v2-trpg');
    const tabletopSec = document.getElementById('section-v2-tabletop');
    const qzoneSec = document.getElementById('section-v2-qzone');
    if (addonsNav) addonsNav.hidden = true;
    if (factSec) factSec.hidden = true;
    if (trpgSec) trpgSec.hidden = true;
    if (tabletopSec) tabletopSec.hidden = true;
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
  if (target && (page === 'sessions' || page === 'access' || page === 'operations' || page === 'onboarding')) {
    const jumpId = page === 'sessions' ? 'sessionsJumpNav' : (page === 'access' ? 'accessJumpNav' : (page === 'operations' ? 'opsJumpNav' : 'obJumpNav'));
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
const __origSetConsolePage = setConsolePage;
setConsolePage = function wrappedSetConsolePage(page, opts) {
  const res = __origSetConsolePage(page, opts);
  try { window.HakimiPollScheduler?.notifyPageChange?.(currentConsolePage); } catch {}
  return res;
};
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
    const provEl = document.getElementById('dshProviderText');
    if (provEl) provEl.textContent = activeEngineShort;
    if (!agyReady) {
      connection.textContent = isOpenAi
        ? 'OpenAI API 未配置'
        : (isGeminiApi
          ? 'Gemini API 未配置'
          : (useClientLs ? '客户端引擎未连接' : 'AGY CLI 未就绪'));
      connection.className = 'status-badge offline';
    } else if (activeTurns > 0) {
      connection.textContent = `${activeEngineShort} 思考中 (${activeTurns})`;
      connection.className = 'status-badge online';
    } else {
      connection.textContent = isOpenAi
        ? 'OpenAI 兼容 API 就绪'
        : (isGeminiApi
          ? 'Gemini 官方 API 就绪'
          : (quotaFallback
            ? '额度兜底 API 接管中'
            : (useClientLs ? '客户端引擎就绪' : 'AGY CLI (Ultra) 就绪')));
      connection.className = 'status-badge online';
    }
    if (currentConsolePage === 'live' && !document.hidden && typeof ensureLiveStream === 'function') ensureLiveStream();
  } else {
    connection.textContent = ready ? '推理引擎已连接' : '推理引擎未连接';
    connection.className = 'status-badge ' + (ready ? 'online' : 'offline');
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
  const silentToggle = document.getElementById('silentToggle');
  if (silentToggle) silentToggle.checked = silent;
  const silentSeg = document.getElementById('ovSilentSeg');
  if (silentSeg) {
    const mode = silent ? 'silent' : 'active';
    silentSeg.querySelectorAll('[data-silent-mode]').forEach((btn) => {
      const on = btn.getAttribute('data-silent-mode') === mode;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    if (typeof window.mountLiquidSegmented === 'function' && !silentSeg.__lgSeg) {
      window.mountLiquidSegmented(silentSeg, {
        itemSelector: '[data-silent-mode]',
        activeClass: 'is-active',
        onPick: (btn) => { if (btn && !btn.classList.contains('is-active')) btn.click(); },
      });
    }
    silentSeg.__lgSeg?.sync?.();
  }
  const silentStateText = document.getElementById('silentStateText');
  if (silentStateText) {
    silentStateText.textContent = silent ? '已静默' : '正常接话';
    silentStateText.classList.toggle('is-silent', silent);
  }
  renderSidebarServiceMonitor(status);
}
function setConnectionError(error) {
  document.getElementById('statusText').className = 'status-badge offline';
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
    let prevBootId = '';
    try {
      const r = await api('/api/restart?recycle=1', 'POST', {});
      prevBootId = String(r?.previousBootId || '');
    } catch {}
    await new Promise((r) => setTimeout(r, 750));
    let restarted = false;
    for (let i = 0; i < 20; i += 1) {
      try {
        const [st, ver] = await Promise.all([
          api('/api/status'),
          prevBootId ? api('/api/system/version').catch(() => null) : Promise.resolve(null),
        ]);
        const rotated = !prevBootId || !ver?.bootId || (ver.bootId !== prevBootId && !ver.restarting);
        if (st?.ok !== false && rotated) {
          restarted = true;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 700));
    }
    if (restarted) {
      if (typeof window.triggerPageCardCascade === 'function') {
        window.triggerPageCardCascade(currentConsolePage);
      }
      const tasks = [refresh(), refreshSessions(), refreshV2Activity(), refreshDshModel(false), refreshOverviewCostMetric({ force: true })];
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
    const names = { consoleTokenInput: '新的控制台访问令牌', tsKind: '测试消息目标类型', slangLimitCand: '候选词显示数量', slangLimitConfirmed: '已确认词显示数量', slangLimitRejected: '已拒绝词显示数量', dshModelSelect: '模型选择', dshEffortSelect: '思考强度', liveSessionFilter: '实时围观会话筛选', liveInjectSelect: '插话目标会话选择', liveInjectKey: '插话目标会话 key', liveInjectText: '管理员插话指令' };
    input.setAttribute('aria-label', names[input.id] || input.placeholder || input.closest('section')?.querySelector('h2')?.textContent || '设置');
  }
});
const primaryActions = ['roleSet','roleCreate','v2ConfigSave','v2ConfigSaveTop','secSave','consoleTokenSave','tsSend','slangAdd','slangConfigSave','slangModalDirectConfirm','liveInjectSend'];
primaryActions.forEach(id => document.getElementById(id)?.classList.add('primary'));
document.querySelectorAll('.meta[id$="Msg"], .meta[id$="Msg2"]').forEach(el => el.setAttribute('role','status'));
document.getElementById('section-activity').querySelector('h2').dataset.note = '每 3 秒自动同步';

const CON_SEARCH_SYNONYMS = [
  ['表情', '贴图 sticker emoji 斗图'],
  ['颜文字', 'kaomoji 表情符号'],
  ['静默', '静音 闭嘴 暂停 勿扰 silent'],
  ['微信', 'wechat wx 并发通道'],
  ['b站', 'bilibili 哔哩哔哩 b站视频'],
  ['抖音', 'douyin 短视频 刷抖音'],
  ['网易云', 'ncm 音乐 听歌 歌单'],
  ['语音', 'tts asr sensevoice 声音 说话'],
  ['生图', '画图 codex imagegen 绘图 形象'],
  ['冒泡', '主动 插话 暖场 proactive'],
  ['黑话', 'slang 梗 词库'],
  ['白名单', '群聊 准入 好友 会话'],
  ['模型', '思考 effort gemini claude'],
  ['开发者', '调试 webhook 令牌 token 测试发送 dev'],
];
function buildSearchSynonyms(text) {
  const low = String(text || '').toLowerCase();
  if (!low) return '';
  const extra = [];
  for (const [k, syn] of CON_SEARCH_SYNONYMS) {
    if (low.includes(k)) extra.push(syn);
  }
  return extra.join(' ');
}
function isDevModeActive() {
  return document.documentElement?.dataset?.devMode === '1';
}
window.setConsoleDevMode = function setConsoleDevMode(enabled, opts = {}) {
  const on = Boolean(enabled);
  try { localStorage.setItem('hakimi_dev_mode', on ? '1' : '0'); } catch {}
  if (document.documentElement) document.documentElement.dataset.devMode = on ? '1' : '0';
  const toggleEl = document.getElementById('devModeToggle');
  if (toggleEl && toggleEl.checked !== on) {
    toggleEl.checked = on;
    toggleEl.setAttribute('aria-checked', String(on));
    window.__lgToggleEngine?.syncInput?.(toggleEl);
  }
  if (!on && typeof currentConsolePage === 'string') {
    if (currentConsolePage === 'social-v2' && typeof currentV2MainTab === 'string' && currentV2MainTab === 'advanced' && typeof setV2MainTab === 'function') {
      setV2MainTab('wake', { animate: false });
    }
    const jumpMap = {
      access: ['accessJumpNav', 'section-remote-task'],
      operations: ['opsJumpNav', 'section-doctor'],
      sessions: ['sessionsJumpNav', 'section-sessions'],
    };
    const jumpEntry = jumpMap[currentConsolePage];
    if (jumpEntry) {
      const jumpNav = document.getElementById(jumpEntry[0]);
      const activeBtn = jumpNav?.querySelector('.v2-main-tab.is-active');
      if (activeBtn && activeBtn.dataset?.devOnly === '1') {
        if (typeof window.revealSectionInSubTabs === 'function') window.revealSectionInSubTabs(currentConsolePage, jumpEntry[1]);
      }
      jumpNav?.__lgSeg?.sync?.({ immediate: true });
    }
  } else if (on && typeof currentConsolePage === 'string') {
    const jumpId = currentConsolePage === 'access' ? 'accessJumpNav' : (currentConsolePage === 'operations' ? 'opsJumpNav' : (currentConsolePage === 'sessions' ? 'sessionsJumpNav' : ''));
    if (jumpId) document.getElementById(jumpId)?.__lgSeg?.sync?.({ immediate: true });
  }
  if (typeof currentConsolePage === 'string' && currentConsolePage === 'social-v2') {
    document.getElementById('v2MainTabs')?.__lgSeg?.sync?.({ immediate: true });
  }
  if (!opts.silent && typeof showConsoleToast === 'function') {
    showConsoleToast(on ? '🔧 已开启开发者模式（已显示底层调试与参数）' : '已关闭开发者模式');
  }
  return on;
};
(function initConsoleDevMode() {
  let saved = false;
  try { saved = localStorage.getItem('hakimi_dev_mode') === '1'; } catch {}
  if (document.documentElement) document.documentElement.dataset.devMode = saved ? '1' : '0';
  const toggleEl = document.getElementById('devModeToggle');
  if (toggleEl) {
    toggleEl.checked = saved;
    toggleEl.setAttribute('aria-checked', String(saved));
    toggleEl.addEventListener('change', function () {
      window.setConsoleDevMode(this.checked);
    });
  }
})();

const searchInput = document.getElementById('consoleSearch');
const searchResults = document.getElementById('searchResults');
const featureIndex = [];
document.querySelectorAll('section[data-page]').forEach(section => {
  if (section.style.display === 'none') return;
  const page = section.dataset.page;
  const secTitle = section.querySelector('h2')?.textContent || section.querySelector('strong')?.textContent || page;
  const secDevOnly = Boolean(section.closest('[data-dev-only="1"]'));
  featureIndex.push({
    page,
    label: secTitle,
    target: section,
    devOnly: secDevOnly,
    synonyms: buildSearchSynonyms(secTitle),
  });
  section.querySelectorAll('details.settings-group>summary,input,textarea,select').forEach(el => {
    const hid = el.closest('[hidden]');
    if (hid && hid !== section && !hid.hasAttribute('data-v2-panel') && !hid.classList.contains('mem-panel')) return;
    const det = el.closest('details.settings-group');
    if (det && (det.hidden || det.style.display === 'none')) return;
    let label = el.tagName === 'SUMMARY' ? el.textContent : (el.getAttribute('aria-label') || el.labels?.[0]?.textContent || el.placeholder);
    if (!label) return;
    const cleanLabel = label.trim();
    const rawGroup = el.tagName !== 'SUMMARY' ? det?.querySelector(':scope > summary')?.textContent : '';
    const groupLabel = rawGroup ? rawGroup.replace(/（[^）]*）/g, '').trim() : '';
    const devOnly = Boolean(el.closest('[data-dev-only="1"], #v2PanelAdvanced'));
    featureIndex.push({
      page,
      label: cleanLabel,
      groupLabel,
      devOnly,
      synonyms: buildSearchSynonyms(`${cleanLabel} ${groupLabel} ${secTitle}`),
      target: el,
    });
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
  const staticHits = featureIndex.filter(entry => {
    const pageTitle = consolePages[entry.page]?.[0] || entry.page;
    const hay = `${pageTitle} ${entry.groupLabel || ''} ${entry.label} ${entry.synonyms || ''} ${entry.target?.id || ''}`.toLowerCase();
    return hay.includes(query);
  });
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
  const devOn = isDevModeActive();
  matches.forEach((entry, idx) => {
    const button = document.createElement('button');
    button.type = 'button';
    if (idx === 0) button.classList.add('is-search-active');
    const title = document.createElement('span'); title.textContent = entry.label;
    const caption = document.createElement('small');
    const baseCap = entry.caption || (entry.openUpdaterModal ? '升级控制面板' : (consolePages[entry.page]?.[0] || entry.page));
    const withGroup = entry.groupLabel && !entry.caption ? `${baseCap} · ${entry.groupLabel}` : baseCap;
    caption.textContent = (entry.devOnly && !devOn) ? `${withGroup} · 需开启开发者模式` : withGroup;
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
      if (entry.devOnly && !isDevModeActive() && typeof window.setConsoleDevMode === 'function') {
        window.setConsoleDevMode(true);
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
      } else if ((hostSec?.id === 'section-v2-factcheck' || hostSec?.id === 'section-v2-trpg' || hostSec?.id === 'section-v2-tabletop' || hostSec?.id === 'section-v2-qzone') && typeof setV2MainTab === 'function') {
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
      const highlightEl = entry.target.closest('.setting-row, .wake-slider-item, .sc-slider-cell, .ov-cap-row, .lg-inset-row, .row') || entry.target;
      highlightEl.scrollIntoView({ block:'center', behavior:'instant' });
      if (!entry.target.hasAttribute('tabindex') && !entry.target.matches('input,textarea,select,button,summary')) entry.target.tabIndex = -1;
      entry.target.focus({ preventScroll:true });
      highlightEl.classList.remove('search-highlight');
      void highlightEl.offsetWidth;
      highlightEl.classList.add('search-highlight');
      setTimeout(() => highlightEl.classList.remove('search-highlight'), 2000);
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

if (typeof window !== 'undefined' && window.HakimiViews && typeof window.HakimiViews.register === 'function') {
  window.HakimiViews.register('router', {
    loadedAt: Date.now(),
  }, { allowOverride: true });
}
