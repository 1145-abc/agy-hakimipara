// Sidebar Navigation Controller:
// 1. Per-module max 5 visible capsules + expand/collapse toggle (plugin-market ready)
// 2. Long-press (~320ms) drag-and-drop capsule reordering with persistence (works in both modes)
// 3. Drawer mode ("抽屉模式") with top 4 module icons revealing all capsules of the selected module below
(function initSidebarNavController() {
  'use strict';

  var logic = globalThis.SidebarNavLogic;
  if (!logic) return;

  var STORAGE_MODE_KEY = 'agy-hakimipara-sidebar-mode';
  var STORAGE_ORDER_KEY = 'agy-hakimipara-sidebar-order';
  var STORAGE_EXPANDED_KEY = 'agy-hakimipara-sidebar-expanded';
  var STORAGE_DRAWER_MOD_KEY = 'agy-hakimipara-sidebar-drawer-module';
  var STORAGE_HIDDEN_COLLAPSED_KEY = 'agy-hakimipara-hidden-plugins-collapsed';
  var STORAGE_HIDDEN_PLUGINS_KEY = 'agy-hakimipara-hidden-plugins';
  var STORAGE_HIDDEN_VIEWS_KEY = 'agy-hakimipara-hidden-views';
  var STORAGE_DISABLED_FEATURES_KEY = 'agy-hakimipara-disabled-features';
  var LONG_PRESS_MS = 320;
  var MOVE_CANCEL_PX = 8;
  var sidebarEditGen = 0;
  var sidebarSyncTimer = 0;

  function readStorage(key) {
    if (typeof safeStorageGet === 'function') return safeStorageGet(key);
    try { return window.localStorage.getItem(key); } catch (_) { return null; }
  }
  function writeStorage(key, val) {
    if (typeof safeStorageSet === 'function') { safeStorageSet(key, val); return; }
    try { window.localStorage.setItem(key, String(val ?? '')); } catch (_) {}
  }
  function readJsonStorage(key, fallback) {
    var raw = readStorage(key);
    if (!raw) return fallback;
    try {
      var parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : fallback;
    } catch (_) {
      return fallback;
    }
  }

  var state = {
    mode: logic.normalizeSidebarMode(readStorage(STORAGE_MODE_KEY) || document.documentElement.dataset.sidebarMode),
    orderByModule: readJsonStorage(STORAGE_ORDER_KEY, {}),
    expandedByModule: Object.assign({ channels: true }, readJsonStorage(STORAGE_EXPANDED_KEY, {})),
    activeDrawerModule: logic.normalizeModuleId(readStorage(STORAGE_DRAWER_MOD_KEY) || 'daily'),
    hiddenPluginsCollapsed: readStorage(STORAGE_HIDDEN_COLLAPSED_KEY) !== '0',
    hiddenViews: Array.isArray(readJsonStorage(STORAGE_HIDDEN_VIEWS_KEY, [])) ? readJsonStorage(STORAGE_HIDDEN_VIEWS_KEY, []) : [],
    disabledFeatures: Array.isArray(readJsonStorage(STORAGE_DISABLED_FEATURES_KEY, [])) ? readJsonStorage(STORAGE_DISABLED_FEATURES_KEY, []) : [],
    activeView: '',
    dynamicViewToModule: {},
    suppressNextClickUntil: 0,
    drag: null,
  };

  var sidebarEl = document.querySelector('.sidebar');
  var navEl = document.getElementById('mainNav');
  var drawerBarEl = document.getElementById('sidebarDrawerBar');
  var drawerHeaderEl = document.getElementById('sidebarDrawerHeader');
  var drawerTitleEl = document.getElementById('sidebarDrawerTitle');
  var drawerCountEl = document.getElementById('sidebarDrawerCount');
  var hiddenGroupEl = document.getElementById('navHiddenPluginsGroup');
  var hiddenToggleEl = document.getElementById('navHiddenPluginsToggle');
  var hiddenListEl = document.getElementById('navHiddenPluginsList');
  var hiddenCountEl = document.getElementById('navHiddenPluginsCount');
  if (!sidebarEl || !navEl) return;

  function getCapsuleId(btn) {
    if (!btn) return '';
    return String(btn.dataset.view || btn.dataset.capsuleId || btn.id || '').trim();
  }

  function isBaseHiddenCapsule(btn) {
    if (!btn) return true;
    if (btn.dataset.sidebarBaseHidden === '1') return true;
    if (btn.style && btn.style.display === 'none' && btn.dataset.sidebarFolded !== '1') {
      btn.dataset.sidebarBaseHidden = '1';
      return true;
    }
    return false;
  }

  function getModuleGroups() {
    return Array.from(navEl.querySelectorAll('.nav-module-group[data-nav-module]'));
  }

  function getGroupById(moduleId) {
    return navEl.querySelector('.nav-module-group[data-nav-module="' + moduleId + '"]');
  }

  function getGroupListEl(groupEl) {
    return groupEl ? groupEl.querySelector('.nav-module-items') : null;
  }

  function getGroupCapsules(groupEl) {
    var listEl = getGroupListEl(groupEl);
    if (!listEl) return [];
    return Array.from(listEl.children).filter(function (el) {
      return el && el.classList && el.classList.contains('nav-item');
    });
  }

  function clonePlainMap(obj) {
    var out = {};
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
    Object.keys(obj).forEach(function (k) {
      var v = obj[k];
      out[k] = Array.isArray(v) ? v.slice() : v;
    });
    return out;
  }

  function readHiddenPluginsArray() {
    if (typeof window.readHiddenPluginIds === 'function') {
      try {
        return Array.from(window.readHiddenPluginIds()).map(function (x) { return String(x || '').trim(); }).filter(Boolean);
      } catch (_) {}
    }
    var parsed = readJsonStorage(STORAGE_HIDDEN_PLUGINS_KEY, []);
    return Array.isArray(parsed)
      ? parsed.map(function (x) { return String(x || '').trim(); }).filter(Boolean)
      : [];
  }

  function collectAllCandidateViewIds() {
    var ids = [];
    getModuleGroups().forEach(function (g) {
      getGroupCapsules(g).forEach(function (btn) {
        if (!isBaseHiddenCapsule(btn)) {
          var cid = getCapsuleId(btn);
          if (cid && ids.indexOf(cid) === -1) ids.push(cid);
        }
      });
    });
    return ids;
  }

  function getSidebarPrefsSnapshot() {
    return {
      mode: state.mode === 'drawer' ? 'drawer' : 'list',
      activeDrawerModule: logic.normalizeModuleId(state.activeDrawerModule || 'daily'),
      hiddenPluginsCollapsed: Boolean(state.hiddenPluginsCollapsed),
      orderByModule: clonePlainMap(state.orderByModule),
      expandedByModule: clonePlainMap(state.expandedByModule),
      hiddenPlugins: readHiddenPluginsArray(),
      hiddenViews: logic.sanitizeHiddenViews(state.hiddenViews, collectAllCandidateViewIds()),
      disabledFeatures: Array.isArray(state.disabledFeatures) ? state.disabledFeatures.slice() : [],
    };
  }

  function syncSidebarPrefsToBackendNow() {
    if (sidebarSyncTimer) {
      clearTimeout(sidebarSyncTimer);
      sidebarSyncTimer = 0;
    }
    if (typeof api !== 'function') return Promise.resolve(null);
    return api('/api/ui-prefs', 'POST', { sidebar: getSidebarPrefsSnapshot() }).catch(function () {
      return null;
    });
  }

  function scheduleSidebarPrefsSync(delayMs) {
    sidebarEditGen += 1;
    if (sidebarSyncTimer) {
      clearTimeout(sidebarSyncTimer);
      sidebarSyncTimer = 0;
    }
    var waitMs = (typeof delayMs === 'number' && Number.isFinite(delayMs)) ? delayMs : 180;
    if (waitMs <= 0) {
      void syncSidebarPrefsToBackendNow();
      return;
    }
    sidebarSyncTimer = setTimeout(function () {
      sidebarSyncTimer = 0;
      void syncSidebarPrefsToBackendNow();
    }, waitMs);
  }

  function persistState(opts) {
    writeStorage(STORAGE_MODE_KEY, state.mode);
    writeStorage(STORAGE_DRAWER_MOD_KEY, state.activeDrawerModule);
    writeStorage(STORAGE_HIDDEN_COLLAPSED_KEY, state.hiddenPluginsCollapsed ? '1' : '0');
    try { writeStorage(STORAGE_ORDER_KEY, JSON.stringify(state.orderByModule)); } catch (_) {}
    try { writeStorage(STORAGE_EXPANDED_KEY, JSON.stringify(state.expandedByModule)); } catch (_) {}
    try { writeStorage(STORAGE_HIDDEN_VIEWS_KEY, JSON.stringify(state.hiddenViews || [])); } catch (_) {}
    try { writeStorage(STORAGE_DISABLED_FEATURES_KEY, JSON.stringify(state.disabledFeatures || [])); } catch (_) {}
    if (!opts || !opts.skipRemoteSync) {
      scheduleSidebarPrefsSync(opts && typeof opts.syncDelayMs === 'number' ? opts.syncDelayMs : 180);
    }
  }

  function syncModeButtons() {
    document.documentElement.dataset.sidebarMode = state.mode;
    sidebarEl.dataset.sidebarMode = state.mode;
    document.querySelectorAll('[data-sidebar-mode-btn]').forEach(function (btn) {
      var targetMode = btn.dataset.sidebarModeBtn === 'drawer' ? 'drawer' : 'list';
      var isActive = targetMode === state.mode;
      btn.classList.toggle('is-active', isActive);
      btn.setAttribute('aria-pressed', String(isActive));
    });
    if (drawerBarEl) {
      drawerBarEl.hidden = state.mode !== 'drawer';
    }
    if (drawerHeaderEl) {
      drawerHeaderEl.hidden = state.mode !== 'drawer';
    }
  }

  function ensureDrawerBarSegmented() {
    if (!drawerBarEl || drawerBarEl.__lgSeg || typeof window.mountLiquidSegmented !== 'function') return drawerBarEl;
    window.mountLiquidSegmented(drawerBarEl, {
      itemSelector: '.sidebar-drawer-tab',
      activeClass: 'is-active',
      onPick: function (tab) {
        var modId = tab && (tab.dataset ? tab.dataset.drawerModule : tab.getAttribute('data-drawer-module'));
        if (modId) setDrawerModule(modId);
      },
    });
    return drawerBarEl;
  }

  function syncDrawerBar(opts) {
    if (!drawerBarEl) return;
    var wasMounted = Boolean(drawerBarEl.__lgSeg);
    ensureDrawerBarSegmented();
    var activePageModule = state.activeView
      ? logic.resolveDrawerModuleForView(state.activeView, state.dynamicViewToModule)
      : '';
    drawerBarEl.querySelectorAll('.sidebar-drawer-tab[data-drawer-module]').forEach(function (tab) {
      var modId = tab.dataset.drawerModule;
      var selected = modId === state.activeDrawerModule;
      tab.classList.toggle('is-active', selected);
      tab.classList.toggle('has-active-page', Boolean(activePageModule && modId === activePageModule));
      tab.setAttribute('aria-selected', String(selected));
      tab.setAttribute('tabindex', selected ? '0' : '-1');
    });
    if (state.mode === 'drawer' && drawerBarEl.__lgSeg && typeof drawerBarEl.__lgSeg.sync === 'function') {
      drawerBarEl.__lgSeg.sync({ immediate: Boolean(!wasMounted || (opts && opts.immediate)) });
    }

    if (drawerTitleEl || drawerCountEl) {
      var modMeta = logic.SIDEBAR_MODULES.find(function (m) { return m.id === state.activeDrawerModule; }) || logic.SIDEBAR_MODULES[0];
      var activeGroup = getGroupById(state.activeDrawerModule);
      var visibleCount = activeGroup
        ? getGroupCapsules(activeGroup).filter(function (c) { return !isBaseHiddenCapsule(c); }).length
        : 0;
      if (drawerTitleEl) drawerTitleEl.textContent = modMeta.label;
      if (drawerCountEl) drawerCountEl.textContent = visibleCount + ' 项';
    }
  }

  function applyOrderToGroupDom(groupEl) {
    var modId = groupEl.dataset.navModule;
    var listEl = getGroupListEl(groupEl);
    if (!listEl) return;
    var capsules = getGroupCapsules(groupEl);
    var idToEl = new Map();
    var currentIds = [];
    capsules.forEach(function (btn) {
      var id = getCapsuleId(btn);
      if (!id) return;
      state.dynamicViewToModule[id] = modId;
      idToEl.set(id, btn);
      currentIds.push(id);
    });
    var orderedIds = logic.applyModuleOrder(currentIds, state.orderByModule[modId]);
    // Only touch DOM order if it actually differs
    var needsReorder = false;
    for (var i = 0; i < orderedIds.length; i++) {
      if (capsules[i] !== idToEl.get(orderedIds[i])) {
        needsReorder = true;
        break;
      }
    }
    if (needsReorder) {
      orderedIds.forEach(function (id) {
        var el = idToEl.get(id);
        if (el) listEl.appendChild(el);
      });
    }
  }

  function ensureExpandButton(groupEl) {
    var btn = groupEl.querySelector('.nav-module-expand-btn');
    if (btn) return btn;
    btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'nav-module-expand-btn';
    btn.setAttribute('aria-expanded', 'false');
    btn.innerHTML =
      '<span class="nav-expand-label">展开更多</span>' +
      '<svg class="nav-expand-chevron" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>';
    btn.addEventListener('click', function () {
      var modId = groupEl.dataset.navModule;
      state.expandedByModule[modId] = !Boolean(state.expandedByModule[modId]);
      persistState();
      renderSidebar();
    });
    groupEl.appendChild(btn);
    return btn;
  }

  function stripLegacyDragHandle(btn) {
    if (!btn || typeof btn.querySelector !== 'function') return;
    var staleHandle = btn.querySelector('.nav-drag-handle');
    if (staleHandle && staleHandle.parentNode) {
      staleHandle.parentNode.removeChild(staleHandle);
    }
  }

  function isPrimaryNavThumbBusy() {
    var navSt = navEl && navEl.__lgNav && navEl.__lgNav._state;
    return Boolean(navSt && (navSt.raf || navSt.pressing || navSt.dragging));
  }

  function renderSidebar(opts) {
    syncModeButtons();
    try { delete document.documentElement.dataset.prehideSidebar; } catch (_) {}
    var groups = getModuleGroups();
    var candidateIds = collectAllCandidateViewIds();
    var sanitizedHidden = logic.sanitizeHiddenViews(state.hiddenViews, candidateIds);
    var userHiddenSet = new Set(sanitizedHidden);

    groups.forEach(function (groupEl) {
      var modId = groupEl.dataset.navModule;
      applyOrderToGroupDom(groupEl);

      var allCapsules = getGroupCapsules(groupEl);
      var enabledCapsules = [];
      allCapsules.forEach(function (btn) {
        if (isBaseHiddenCapsule(btn)) return;
        var cid = getCapsuleId(btn);
        if (userHiddenSet.has(cid)) {
          btn.dataset.sidebarUserHidden = '1';
          btn.dataset.sidebarFolded = '1';
          btn.hidden = true;
          btn.setAttribute('data-nav-draggable', '0');
          return;
        }
        btn.dataset.sidebarUserHidden = '0';
        enabledCapsules.push(btn);
      });

      var enabledIds = enabledCapsules.map(getCapsuleId);
      var vis = logic.computeModuleVisibility(enabledIds, {
        mode: state.mode,
        maxVisible: 99,
        expanded: true,
        activeId: state.activeView,
      });

      var shownSet = new Set(vis.shownIds);
      var canReorder = vis.shownIds.length >= 2;
      enabledCapsules.forEach(function (btn) {
        var id = getCapsuleId(btn);
        var isFolded = !shownSet.has(id);
        btn.dataset.sidebarFolded = isFolded ? '1' : '0';
        btn.hidden = isFolded;
        btn.setAttribute('data-nav-draggable', canReorder ? '1' : '0');
        stripLegacyDragHandle(btn);
      });

      var expandBtn = ensureExpandButton(groupEl);
      if (expandBtn) expandBtn.hidden = true;

      if (state.mode === 'drawer') {
        var isCurrentDrawer = modId === state.activeDrawerModule;
        groupEl.hidden = !isCurrentDrawer;
        groupEl.classList.toggle('is-drawer-open', isCurrentDrawer);
      } else {
        groupEl.hidden = enabledCapsules.length === 0;
        groupEl.classList.remove('is-drawer-open');
      }

      var countBadge = groupEl.querySelector('.nav-label-count');
      if (countBadge) {
        countBadge.textContent = String(enabledCapsules.length);
        countBadge.hidden = true;
      }
    });

    syncDrawerBar();
    renderHiddenPluginsSection();
    try {
      window.dispatchEvent(new CustomEvent('cat:sidebar-visibility-changed', {
        detail: {
          hiddenViews: sanitizedHidden,
          disabledFeatures: Array.isArray(state.disabledFeatures) ? state.disabledFeatures.slice() : [],
          activeView: state.activeView,
        },
      }));
    } catch (_) {}
    if (!(opts && opts.skipThumbSync) && typeof window.syncPrimaryNavThumb === 'function') {
      var wantAnim = Boolean(opts && opts.animateThumb);
      requestAnimationFrame(function () {
        var keepFlight = wantAnim || isPrimaryNavThumbBusy();
        window.syncPrimaryNavThumb({ immediate: !keepFlight });
      });
    }
  }

  function renderHiddenPluginsSection() {
    if (!hiddenGroupEl || !hiddenListEl) return;
    var items = Array.from(hiddenListEl.querySelectorAll('.nav-item[data-plugin-capsule="1"]'));
    var hasActiveHidden = false;
    items.forEach(function (btn) {
      var selected = Boolean(state.activeView && btn.dataset.view === state.activeView);
      btn.classList.toggle('active', selected);
      if (selected) {
        btn.setAttribute('aria-current', 'page');
        hasActiveHidden = true;
      } else {
        btn.removeAttribute('aria-current');
      }
    });
    if (hasActiveHidden && state.hiddenPluginsCollapsed) {
      state.hiddenPluginsCollapsed = false;
    }
    var vis = logic.computeHiddenSectionState(items.length, state.hiddenPluginsCollapsed, hasActiveHidden);
    hiddenGroupEl.hidden = !vis.showSection;
    if (hiddenCountEl) {
      hiddenCountEl.textContent = String(vis.count);
    }
    if (!vis.showSection) {
      hiddenListEl.hidden = true;
      if (hiddenToggleEl) {
        hiddenToggleEl.setAttribute('aria-expanded', 'false');
        hiddenToggleEl.classList.remove('is-expanded');
      }
      return;
    }
    hiddenListEl.hidden = vis.isCollapsed;
    if (hiddenToggleEl) {
      var expanded = !vis.isCollapsed;
      hiddenToggleEl.setAttribute('aria-expanded', String(expanded));
      hiddenToggleEl.classList.toggle('is-expanded', expanded);
    }
  }

  function setSidebarMode(nextMode, opts) {
    var normalized = logic.normalizeSidebarMode(nextMode);
    var changed = normalized !== state.mode;
    state.mode = normalized;
    if (normalized === 'drawer' && state.activeView) {
      state.activeDrawerModule = logic.resolveDrawerModuleForView(state.activeView, state.dynamicViewToModule);
    }
    persistState();
    renderSidebar();
    if (normalized === 'drawer' && drawerBarEl && typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(function () {
        ensureDrawerBarSegmented();
        if (drawerBarEl.__lgSeg && typeof drawerBarEl.__lgSeg.sync === 'function') {
          drawerBarEl.__lgSeg.sync({ immediate: true });
        }
      });
    }
    if (changed && !(opts && opts.silent) && typeof showConsoleToast === 'function') {
      showConsoleToast(normalized === 'drawer' ? '已切换至抽屉模式：点击或轻拂顶部滑块切换模块' : '已切换至列表模式：每模块最多显示 5 个胶囊');
    }
  }

  function setDrawerModule(moduleId, opts) {
    var prevMod = state.activeDrawerModule;
    var normalized = logic.normalizeModuleId(moduleId);
    var dirX = typeof logic.resolveDrawerSwitchDirection === 'function'
      ? logic.resolveDrawerSwitchDirection(prevMod, normalized)
      : 0;
    state.activeDrawerModule = normalized;
    persistState();
    renderSidebar();
    if (state.mode === 'drawer') {
      navEl.scrollTop = 0;
      var groupEl = getGroupById(normalized);
      if (groupEl && dirX !== 0 && !prefersReducedMotion() && !(opts && opts.noAnim)) {
        groupEl.style.setProperty('--drawer-slide-x', dirX > 0 ? '14px' : '-14px');
        groupEl.dataset.drawerDir = dirX > 0 ? '1' : '-1';
        groupEl.classList.remove('is-drawer-entering');
        void groupEl.offsetWidth;
        groupEl.classList.add('is-drawer-entering');
        groupEl.addEventListener('animationend', function onEnd() {
          groupEl.classList.remove('is-drawer-entering');
        }, { once: true });
      }
    }
  }

  // ── Silky Spring Drag Reorder Engine (Instant Grip Handle + Long-Press + Interruptible Spring FLIP) ──
  var HYSTERESIS_PX = 4;
  var AUTO_SCROLL_ZONE_PX = 44;
  var AUTO_SCROLL_MAX_STEP = 9;
  var LIFT_SCALE_TARGET = 1.03;
  var RUBBER_X_MAX = 6.5;
  var TILT_MAX_DEG = 1.65;
  var SETTLE_MAX_MS = 320;
  var activeSettleCleanup = null;

  var siblingSprings = new Map();
  var siblingRafId = 0;
  var siblingLastNow = 0;

  function prefersReducedMotion() {
    return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  function stopAllSiblingSprings() {
    if (siblingRafId) {
      cancelAnimationFrame(siblingRafId);
      siblingRafId = 0;
    }
    siblingSprings.forEach(function (_, el) {
      el.classList.remove('is-drag-shifting');
      el.style.transform = '';
      el.style.transition = '';
    });
    siblingSprings.clear();
  }

  function stepSiblingSprings(now) {
    var dt = siblingLastNow ? (now - siblingLastNow) / 1000 : 0.016;
    siblingLastNow = now;
    var reduced = prefersReducedMotion();

    siblingSprings.forEach(function (st, el) {
      if (!el || !el.isConnected) {
        siblingSprings.delete(el);
        return;
      }
      if (reduced) {
        el.classList.remove('is-drag-shifting');
        el.style.transform = '';
        siblingSprings.delete(el);
        return;
      }
      var next = logic.stepSpring1D(st.y, st.vy, 0, dt, 340, 29);
      st.y = next.value;
      st.vy = next.velocity;
      if (Math.abs(st.y) < 0.12 && Math.abs(st.vy) < 1.2) {
        el.classList.remove('is-drag-shifting');
        el.style.transform = '';
        siblingSprings.delete(el);
      } else {
        el.style.transform = 'translate3d(0,' + st.y.toFixed(2) + 'px,0)';
      }
    });

    if (siblingSprings.size > 0) {
      siblingRafId = requestAnimationFrame(stepSiblingSprings);
    } else {
      siblingRafId = 0;
      siblingLastNow = 0;
    }
  }

  function wakeSiblingSprings() {
    if (siblingRafId || siblingSprings.size === 0) return;
    siblingLastNow = performance.now();
    siblingRafId = requestAnimationFrame(stepSiblingSprings);
  }

  function resetFloatingStyles(el) {
    if (!el) return;
    el.style.position = '';
    el.style.left = '';
    el.style.top = '';
    el.style.width = '';
    el.style.height = '';
    el.style.margin = '';
    el.style.zIndex = '';
    el.style.pointerEvents = '';
    el.style.transform = '';
    el.style.transition = '';
    el.style.willChange = '';
    el.style.removeProperty('--drag-offset-y');
    el.classList.remove('is-drag-holding', 'is-dragging', 'is-drag-settling', 'is-drag-shifting');
  }

  function clearDragVisuals() {
    stopAllSiblingSprings();
    document.documentElement.removeAttribute('data-sidebar-dragging');
    sidebarEl.classList.remove('is-reordering');
    navEl.querySelectorAll('.nav-drag-placeholder').forEach(function (ph) {
      if (ph.parentNode) ph.parentNode.removeChild(ph);
    });
    navEl.querySelectorAll('.nav-item').forEach(function (el) {
      resetFloatingStyles(el);
    });
  }

  function triggerLandedPulse(btn) {
    if (!btn || prefersReducedMotion()) return;
    btn.classList.remove('is-drag-landed');
    void btn.offsetWidth;
    btn.classList.add('is-drag-landed');
    setTimeout(function () {
      btn.classList.remove('is-drag-landed');
    }, 260);
  }

  function commitGroupOrder(groupEl, movedId) {
    var modId = groupEl.dataset.navModule;
    var orderedIds = getGroupCapsules(groupEl).map(getCapsuleId).filter(Boolean);
    state.orderByModule[modId] = orderedIds;
    persistState();
    renderSidebar();
    if (movedId && typeof showConsoleToast === 'function') {
      showConsoleToast('已更新胶囊顺序');
    }
  }

  function getDragSiblings(dragCtx) {
    return getGroupCapsules(dragCtx.groupEl).filter(function (el) {
      return el !== dragCtx.btn && !isBaseHiddenCapsule(el) && !el.hidden;
    });
  }

  function animateSiblingSpringFlip(siblings, beforeVisualTops) {
    var reduced = prefersReducedMotion();
    var anyMoved = false;

    // Clear transforms briefly to measure exact target layout tops in one batch
    for (var i = 0; i < siblings.length; i++) {
      siblings[i].style.transition = 'none';
      siblings[i].style.transform = '';
    }
    var afterLayoutTops = new Map();
    for (var j = 0; j < siblings.length; j++) {
      afterLayoutTops.set(siblings[j], siblings[j].getBoundingClientRect().top);
    }

    for (var k = 0; k < siblings.length; k++) {
      var sib = siblings[k];
      var prevVisualTop = beforeVisualTops.get(sib);
      var nextLayoutTop = afterLayoutTops.get(sib);
      if (prevVisualTop === undefined || nextLayoutTop === undefined) continue;
      var delta = prevVisualTop - nextLayoutTop;
      if (!reduced && Math.abs(delta) > 0.5) {
        var existing = siblingSprings.get(sib);
        var carryVel = existing ? existing.vy : 0;
        siblingSprings.set(sib, { y: delta, vy: carryVel });
        sib.classList.add('is-drag-shifting');
        sib.style.transform = 'translate3d(0,' + delta.toFixed(2) + 'px,0)';
        anyMoved = true;
      } else if (siblingSprings.has(sib)) {
        // Restore ongoing spring offset if this sibling did not change slot
        var st = siblingSprings.get(sib);
        sib.style.transform = 'translate3d(0,' + st.y.toFixed(2) + 'px,0)';
      }
    }

    if (anyMoved) {
      wakeSiblingSprings();
    }
  }

  function applyFloatingTransform(btn, x, y, scale, tiltDeg) {
    btn.style.transform =
      'translate3d(' + x.toFixed(2) + 'px,' + y.toFixed(2) + 'px,0) ' +
      'rotate(' + tiltDeg.toFixed(3) + 'deg) ' +
      'scale(' + scale.toFixed(4) + ')';
  }

  function stepDragFrame(dragCtx, now) {
    if (!dragCtx || state.drag !== dragCtx || !dragCtx.active) return;

    var frameNow = typeof now === 'number' ? now : performance.now();
    var dt = dragCtx.lastFrameNow ? (frameNow - dragCtx.lastFrameNow) / 1000 : 0.016;
    dragCtx.lastFrameNow = frameNow;
    var reduced = prefersReducedMotion();

    // Gentle auto-scroll when dragging near top/bottom edge of #mainNav
    if (navEl.scrollHeight > navEl.clientHeight + 2) {
      var navRect = navEl.getBoundingClientRect();
      var scrollDelta = 0;
      if (dragCtx.pointerY < navRect.top + AUTO_SCROLL_ZONE_PX) {
        var topRatio = Math.max(0, Math.min(1, (navRect.top + AUTO_SCROLL_ZONE_PX - dragCtx.pointerY) / AUTO_SCROLL_ZONE_PX));
        scrollDelta = -Math.ceil(topRatio * AUTO_SCROLL_MAX_STEP);
      } else if (dragCtx.pointerY > navRect.bottom - AUTO_SCROLL_ZONE_PX) {
        var botRatio = Math.max(0, Math.min(1, (dragCtx.pointerY - (navRect.bottom - AUTO_SCROLL_ZONE_PX)) / AUTO_SCROLL_ZONE_PX));
        scrollDelta = Math.ceil(botRatio * AUTO_SCROLL_MAX_STEP);
      }
      if (scrollDelta !== 0) {
        navEl.scrollTop += scrollDelta;
      }
    }

    var listRect = dragCtx.listEl.getBoundingClientRect();
    var navViewport = navEl.getBoundingClientRect();
    var minTop = Math.max(navViewport.top - 10, listRect.top - 14);
    var maxTop = Math.min(navViewport.bottom - dragCtx.itemHeight + 10, listRect.bottom - dragCtx.itemHeight + 14);
    if (maxTop < minTop) {
      minTop = listRect.top - 10;
      maxTop = Math.max(minTop, listRect.bottom - dragCtx.itemHeight + 10);
    }

    var desiredTop = dragCtx.pointerY - dragCtx.grabOffsetY;
    var clampedTop = Math.max(minTop, Math.min(maxTop, desiredTop));
    var targetDy = clampedTop - dragCtx.originTop;
    var targetDx = reduced ? 0 : logic.computeRubberBandOffset(dragCtx.pointerX - dragCtx.startX, RUBBER_X_MAX);

    if (reduced) {
      dragCtx.springY = targetDy;
      dragCtx.velY = 0;
      dragCtx.springX = 0;
      dragCtx.velX = 0;
      dragCtx.springScale = 1.015;
      dragCtx.velScale = 0;
      dragCtx.springTilt = 0;
      dragCtx.velTilt = 0;
    } else {
      // High-stiffness silky vertical follow (tight 1:1 tracking with micro-jitter smoothing)
      var nextY = logic.stepSpring1D(dragCtx.springY, dragCtx.velY, targetDy, dt, 1080, 62);
      dragCtx.springY = nextY.value;
      dragCtx.velY = nextY.velocity;

      // Soft horizontal rubber-band excursion
      var nextX = logic.stepSpring1D(dragCtx.springX, dragCtx.velX, targetDx, dt, 420, 32);
      dragCtx.springX = nextX.value;
      dragCtx.velX = nextX.velocity;

      // Organic lift scale pop
      var nextScale = logic.stepSpring1D(dragCtx.springScale, dragCtx.velScale, LIFT_SCALE_TARGET, dt, 460, 24);
      dragCtx.springScale = nextScale.value;
      dragCtx.velScale = nextScale.velocity;

      // Subtle velocity-reactive tilt that gracefully returns to 0deg at rest
      var targetTilt = logic.computeDragTiltDeg(dragCtx.velY, TILT_MAX_DEG);
      var nextTilt = logic.stepSpring1D(dragCtx.springTilt, dragCtx.velTilt, targetTilt, dt, 240, 22);
      dragCtx.springTilt = nextTilt.value;
      dragCtx.velTilt = nextTilt.velocity;
    }

    dragCtx.currentDy = dragCtx.springY;
    applyFloatingTransform(dragCtx.btn, dragCtx.springX, dragCtx.springY, dragCtx.springScale, dragCtx.springTilt);

    // Determine target placeholder slot among visible siblings using midpoint + hysteresis
    var dragCenterY = (dragCtx.originTop + dragCtx.springY) + dragCtx.itemHeight * 0.5;
    var siblings = getDragSiblings(dragCtx);
    var ph = dragCtx.placeholder;
    var children = Array.from(dragCtx.listEl.children);
    var phDomIdx = children.indexOf(ph);

    var targetInsertBefore = null;
    var shouldMove = false;
    for (var i = 0; i < siblings.length; i++) {
      var sib = siblings[i];
      var sibDomIdx = children.indexOf(sib);
      var r = sib.getBoundingClientRect();
      var mid = r.top + r.height * 0.5;
      if (sibDomIdx < phDomIdx) {
        if (dragCenterY < mid - HYSTERESIS_PX) {
          targetInsertBefore = sib;
          shouldMove = true;
          break;
        }
      } else {
        if (dragCenterY > mid + HYSTERESIS_PX) {
          targetInsertBefore = sib.nextSibling;
          shouldMove = true;
        } else {
          break;
        }
      }
    }

    if (shouldMove) {
      var prevSibling = ph.previousElementSibling;
      var nextSibling = ph.nextElementSibling;
      var canSwap =
        (targetInsertBefore !== ph && targetInsertBefore !== nextSibling && !(targetInsertBefore === null && !nextSibling)) ||
        (prevSibling && targetInsertBefore === prevSibling);
      if (canSwap) {
        var beforeTops = new Map();
        for (var s = 0; s < siblings.length; s++) {
          beforeTops.set(siblings[s], siblings[s].getBoundingClientRect().top);
        }
        dragCtx.listEl.insertBefore(ph, targetInsertBefore);
        dragCtx.changed = true;
        animateSiblingSpringFlip(siblings, beforeTops);
      }
    }

    dragCtx.rafId = requestAnimationFrame(function (ts) {
      stepDragFrame(dragCtx, ts);
    });
  }

  function activateDrag(dragCtx) {
    if (!dragCtx || state.drag !== dragCtx || dragCtx.active) return;
    var btn = dragCtx.btn;
    var listEl = dragCtx.listEl;

    if (typeof window.__lgCancelSpringFor === 'function') {
      window.__lgCancelSpringFor(btn);
    }

    // Clear any residual transform before measuring anchor geometry
    btn.classList.remove('is-drag-holding', 'is-drag-landed');
    btn.style.transition = 'none';
    btn.style.transform = '';
    var rect = btn.getBoundingClientRect();
    var cs = window.getComputedStyle(btn);

    var ph = document.createElement('div');
    ph.className = 'nav-drag-placeholder';
    ph.setAttribute('aria-hidden', 'true');
    ph.style.height = rect.height.toFixed(2) + 'px';
    ph.style.marginTop = cs.marginTop;
    ph.style.marginBottom = cs.marginBottom;

    listEl.insertBefore(ph, btn);

    dragCtx.placeholder = ph;
    dragCtx.originLeft = rect.left;
    dragCtx.originTop = rect.top;
    dragCtx.itemHeight = rect.height;
    dragCtx.grabOffsetY = dragCtx.pointerY - rect.top;
    dragCtx.currentDy = 0;
    dragCtx.springX = 0;
    dragCtx.velX = 0;
    dragCtx.springY = 0;
    dragCtx.velY = 0;
    dragCtx.springScale = 1;
    dragCtx.velScale = 0.65;
    dragCtx.springTilt = 0;
    dragCtx.velTilt = 0;
    dragCtx.lastFrameNow = performance.now();
    dragCtx.active = true;

    document.documentElement.dataset.sidebarDragging = '1';
    sidebarEl.classList.add('is-reordering');

    btn.style.position = 'fixed';
    btn.style.left = rect.left.toFixed(2) + 'px';
    btn.style.top = rect.top.toFixed(2) + 'px';
    btn.style.width = rect.width.toFixed(2) + 'px';
    btn.style.height = rect.height.toFixed(2) + 'px';
    btn.style.margin = '0';
    btn.style.zIndex = '9999';
    btn.style.pointerEvents = 'none';
    btn.style.willChange = 'transform';
    btn.style.transition = 'none';
    btn.style.transform = 'none';
    // Compensate when an ancestor (.sidebar with backdrop-filter) creates a fixed containing block
    var placedRect = btn.getBoundingClientRect();
    var cbLeft = placedRect.left - rect.left;
    var cbTop = placedRect.top - rect.top;
    if (Math.abs(cbLeft) > 0.25 || Math.abs(cbTop) > 0.25) {
      btn.style.left = (rect.left - cbLeft).toFixed(2) + 'px';
      btn.style.top = (rect.top - cbTop).toFixed(2) + 'px';
    }
    applyFloatingTransform(btn, 0, 0, 1, 0);
    btn.classList.add('is-dragging');

    try { btn.setPointerCapture(dragCtx.pointerId); } catch (_) {}
    if (navigator.vibrate) {
      try { navigator.vibrate(10); } catch (_) {}
    }

    dragCtx.rafId = requestAnimationFrame(function (ts) {
      stepDragFrame(dragCtx, ts);
    });
  }

  function handlePointerDown(ev) {
    if (ev.button !== 0 && ev.pointerType === 'mouse') return;
    if (window.matchMedia && window.matchMedia('(max-width: 860px)').matches) return;
    if (typeof activeSettleCleanup === 'function') {
      activeSettleCleanup();
      activeSettleCleanup = null;
    }
    var btn = ev.target && ev.target.closest ? ev.target.closest('#mainNav .nav-item') : null;
    if (!btn) return;
    var groupEl = btn.closest('.nav-module-group[data-nav-module]');
    var listEl = getGroupListEl(groupEl);
    if (!groupEl || !listEl) return;

    var visibleSiblings = getGroupCapsules(groupEl).filter(function (el) {
      return !isBaseHiddenCapsule(el) && !el.hidden;
    });
    if (visibleSiblings.length < 2) return;

    var isHandle = Boolean(ev.target && ev.target.closest && ev.target.closest('.nav-drag-handle'));
    var startX = ev.clientX;
    var startY = ev.clientY;
    var pointerId = ev.pointerId;
    var initialOrder = getGroupCapsules(groupEl).map(getCapsuleId);

    var dragCtx = {
      btn: btn,
      groupEl: groupEl,
      listEl: listEl,
      modId: groupEl.dataset.navModule,
      movedId: getCapsuleId(btn),
      viaHandle: isHandle,
      startX: startX,
      startY: startY,
      pointerX: startX,
      pointerY: startY,
      pointerId: pointerId,
      originLeft: 0,
      originTop: 0,
      itemHeight: 0,
      grabOffsetY: 0,
      currentDy: 0,
      springX: 0,
      velX: 0,
      springY: 0,
      velY: 0,
      springScale: 1,
      velScale: 0,
      springTilt: 0,
      velTilt: 0,
      lastFrameNow: 0,
      placeholder: null,
      rafId: 0,
      active: false,
      changed: false,
      initialOrder: initialOrder,
      timer: null,
    };

    state.drag = dragCtx;

    if (isHandle) {
      ev.preventDefault();
      activateDrag(dragCtx);
      return;
    }

    dragCtx.timer = setTimeout(function () {
      activateDrag(dragCtx);
    }, LONG_PRESS_MS);
  }

  function handlePointerMove(ev) {
    var dragCtx = state.drag;
    if (!dragCtx) return;

    dragCtx.pointerX = ev.clientX;
    dragCtx.pointerY = ev.clientY;

    if (!dragCtx.active) {
      var dist = Math.hypot(ev.clientX - dragCtx.startX, ev.clientY - dragCtx.startY);
      if (dist > MOVE_CANCEL_PX) {
        clearTimeout(dragCtx.timer);
        dragCtx.btn.classList.remove('is-drag-holding');
        state.drag = null;
      }
      return;
    }

    ev.preventDefault();
  }

  function finishDrag(ev) {
    var dragCtx = state.drag;
    if (!dragCtx) return;
    clearTimeout(dragCtx.timer);
    if (dragCtx.rafId) {
      cancelAnimationFrame(dragCtx.rafId);
      dragCtx.rafId = 0;
    }
    state.drag = null;

    var wasActive = dragCtx.active;
    var didChange = dragCtx.changed;
    var groupEl = dragCtx.groupEl;
    var listEl = dragCtx.listEl;
    var btn = dragCtx.btn;
    var ph = dragCtx.placeholder;
    var movedId = dragCtx.movedId;

    if (wasActive && ev && ev.pointerId !== undefined) {
      try { btn.releasePointerCapture(ev.pointerId); } catch (_) {}
    }

    if (!wasActive) {
      clearDragVisuals();
      return;
    }

    state.suppressNextClickUntil = Date.now() + 420;

    var settled = false;
    var settleRaf = 0;
    var settleFallbackTimer = 0;

    var finalize = function () {
      if (settled) return;
      settled = true;
      if (settleRaf) {
        cancelAnimationFrame(settleRaf);
        settleRaf = 0;
      }
      if (settleFallbackTimer) {
        clearTimeout(settleFallbackTimer);
        settleFallbackTimer = 0;
      }
      activeSettleCleanup = null;
      if (ph && ph.parentNode === listEl) {
        listEl.insertBefore(btn, ph);
        listEl.removeChild(ph);
      }
      clearDragVisuals();
      var nextOrder = getGroupCapsules(groupEl).map(getCapsuleId);
      var actuallyChanged = didChange && nextOrder.join('|') !== dragCtx.initialOrder.join('|');
      if (actuallyChanged) {
        commitGroupOrder(groupEl, movedId);
        triggerLandedPulse(btn);
      }
    };

    if (!ph || !ph.isConnected || prefersReducedMotion()) {
      finalize();
      return;
    }

    // Spring-powered drop settle: carries release velocity smoothly into the live placeholder slot
    btn.classList.remove('is-dragging');
    btn.classList.add('is-drag-settling');
    btn.style.transition = 'box-shadow 180ms ease, background 180ms ease';

    var sx = dragCtx.springX;
    var vx = dragCtx.velX * 0.4;
    var sy = dragCtx.springY;
    var vy = Math.max(-900, Math.min(900, dragCtx.velY * 0.45));
    var sc = dragCtx.springScale;
    var vsc = dragCtx.velScale * 0.35;
    var tl = dragCtx.springTilt;
    var vtl = dragCtx.velTilt * 0.35;
    var startSettle = performance.now();
    var lastSettle = startSettle;

    var stepSettle = function (now) {
      if (settled) return;
      if (!ph.isConnected) {
        finalize();
        return;
      }
      var currentNow = performance.now();
      var dt = (currentNow - lastSettle) / 1000;
      lastSettle = currentNow;
      var targetDy = ph.getBoundingClientRect().top - dragCtx.originTop;

      var nx = logic.stepSpring1D(sx, vx, 0, dt, 540, 38);
      sx = nx.value; vx = nx.velocity;
      var ny = logic.stepSpring1D(sy, vy, targetDy, dt, 580, 40);
      sy = ny.value; vy = ny.velocity;
      var nsc = logic.stepSpring1D(sc, vsc, 1, dt, 520, 34);
      sc = nsc.value; vsc = nsc.velocity;
      var ntl = logic.stepSpring1D(tl, vtl, 0, dt, 480, 34);
      tl = ntl.value; vtl = ntl.velocity;

      applyFloatingTransform(btn, sx, sy, sc, tl);

      var elapsed = currentNow - startSettle;
      var donePos = Math.abs(sy - targetDy) < 0.35 && Math.abs(vy) < 4 && Math.abs(sx) < 0.25;
      var doneShape = Math.abs(sc - 1) < 0.002 && Math.abs(tl) < 0.05;
      if ((donePos && doneShape) || elapsed >= SETTLE_MAX_MS) {
        finalize();
        return;
      }
      settleRaf = requestAnimationFrame(stepSettle);
    };

    settleFallbackTimer = setTimeout(finalize, SETTLE_MAX_MS + 35);
    settleRaf = requestAnimationFrame(stepSettle);
    activeSettleCleanup = finalize;
  }

  // Suppress click navigation on drag-handle taps or right after a drag completes
  navEl.addEventListener('click', function (ev) {
    var onHandle = Boolean(ev.target && ev.target.closest && ev.target.closest('.nav-drag-handle'));
    if (onHandle || Date.now() < state.suppressNextClickUntil) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
    }
  }, true);

  navEl.addEventListener('pointerdown', handlePointerDown);
  window.addEventListener('pointermove', handlePointerMove, { passive: false });
  window.addEventListener('pointerup', finishDrag);
  window.addEventListener('pointercancel', finishDrag);

  // Keyboard accessibility: Alt + ArrowUp / ArrowDown reorders focused capsule within its module
  navEl.addEventListener('keydown', function (ev) {
    if (!ev.altKey || (ev.key !== 'ArrowUp' && ev.key !== 'ArrowDown')) return;
    var btn = ev.target && ev.target.closest ? ev.target.closest('#mainNav .nav-item') : null;
    if (!btn) return;
    var groupEl = btn.closest('.nav-module-group[data-nav-module]');
    if (!groupEl) return;
    ev.preventDefault();

    var modId = groupEl.dataset.navModule;
    var allCapsules = getGroupCapsules(groupEl);
    var visibleCapsules = allCapsules.filter(function (el) { return !isBaseHiddenCapsule(el) && !el.hidden; });
    var visIdx = visibleCapsules.indexOf(btn);
    if (visIdx < 0) return;
    var nextVisIdx = ev.key === 'ArrowUp' ? Math.max(0, visIdx - 1) : Math.min(visibleCapsules.length - 1, visIdx + 1);
    if (nextVisIdx === visIdx) return;

    var allIds = allCapsules.map(getCapsuleId);
    var movedId = getCapsuleId(btn);
    var targetId = getCapsuleId(visibleCapsules[nextVisIdx]);
    var targetAllIdx = allIds.indexOf(targetId);
    var reordered = logic.reorderItemInList(allIds, movedId, targetAllIdx);
    state.orderByModule[modId] = reordered;
    persistState();
    renderSidebar();
    btn.focus();
  });

  // Wire mode toggle buttons (both inside sidebar and inside theme popover)
  document.querySelectorAll('[data-sidebar-mode-btn]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      setSidebarMode(btn.dataset.sidebarModeBtn);
    });
  });

  // Wire drawer top 4 module icon buttons
  if (drawerBarEl) {
    drawerBarEl.querySelectorAll('.sidebar-drawer-tab[data-drawer-module]').forEach(function (tab) {
      tab.addEventListener('click', function () {
        setDrawerModule(tab.dataset.drawerModule);
      });
    });
    drawerBarEl.addEventListener('keydown', function (ev) {
      if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
      var tabs = Array.from(drawerBarEl.querySelectorAll('.sidebar-drawer-tab[data-drawer-module]'));
      var cur = tabs.indexOf(document.activeElement);
      if (cur < 0) return;
      ev.preventDefault();
      var next = ev.key === 'ArrowRight' ? (cur + 1) % tabs.length : (cur - 1 + tabs.length) % tabs.length;
      tabs[next].focus();
      setDrawerModule(tabs[next].dataset.drawerModule);
    });
  }

  // Observe dynamic plugin capsules added directly into any module list
  var navObserver = new MutationObserver(function (mutations) {
    if (state.drag && state.drag.active) return;
    var relevant = mutations.some(function (m) {
      return m.type === 'childList' && (m.addedNodes.length > 0 || m.removedNodes.length > 0);
    });
    if (relevant) renderSidebar();
  });
  function observeAllModuleLists() {
    getModuleGroups().forEach(function (g) {
      var listEl = getGroupListEl(g);
      if (listEl) navObserver.observe(listEl, { childList: true });
    });
  }
  observeAllModuleLists();

  if (hiddenToggleEl) {
    hiddenToggleEl.addEventListener('click', function () {
      state.hiddenPluginsCollapsed = !Boolean(state.hiddenPluginsCollapsed);
      persistState();
      renderHiddenPluginsSection();
    });
  }

  function createPluginCapsuleButton(ext, opts) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'nav-item';
    var viewId = 'ext:' + ext.id;
    var labelText = String(ext.capsuleLabel || ext.name || ext.id).trim();
    var iconKey = typeof logic.resolvePluginIconKey === 'function'
      ? logic.resolvePluginIconKey(ext)
      : 'puzzle';
    btn.dataset.view = viewId;
    btn.dataset.capsuleId = ext.id;
    btn.dataset.pluginCapsule = '1';
    btn.dataset.extId = ext.id;
    btn.dataset.extModule = ext.module;
    btn.dataset.extIcon = iconKey;
    btn.title = ext.description ? (labelText + ' — ' + ext.description) : labelText;

    var ico = document.createElement('span');
    ico.className = 'nav-icon';
    ico.setAttribute('aria-hidden', 'true');
    ico.innerHTML = typeof logic.renderPluginIconSvg === 'function'
      ? logic.renderPluginIconSvg(iconKey, 'lg-sf-ico')
      : '<svg class="lg-sf-ico" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><rect x="3.5" y="3.5" width="7" height="7" rx="1.6"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.6"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.6"/><path d="M17 14v6M14 17h6"/></svg>';
    btn.appendChild(ico);

    var textSpan = document.createElement('span');
    textSpan.className = 'nav-plugin-label';
    textSpan.textContent = labelText;
    btn.appendChild(textSpan);

    var badgeText = '';
    if (ext.loadFailed) badgeText = '异常';
    else if (ext.enabled === false) badgeText = '停用';
    else if (opts && opts.inHiddenSection) badgeText = '隐藏';
    if (badgeText) {
      var note = document.createElement('span');
      note.className = 'nav-note';
      note.textContent = badgeText;
      btn.appendChild(note);
    }

    if (state.activeView && state.activeView === viewId) {
      btn.classList.add('active');
      btn.setAttribute('aria-current', 'page');
    }

    btn.addEventListener('click', function () {
      if (typeof window.setConsolePage === 'function') {
        window.setConsolePage(viewId, { focus: true });
      }
    });
    return btn;
  }

  window.syncSidebarPluginCapsules = function syncSidebarPluginCapsules(extensionsList, hiddenIds) {
    navObserver.disconnect();
    try {
      navEl.querySelectorAll('.nav-item[data-plugin-capsule="1"]').forEach(function (el) {
        if (el.parentNode) el.parentNode.removeChild(el);
      });
      Object.keys(state.dynamicViewToModule).forEach(function (k) {
        if (k.startsWith('ext:')) delete state.dynamicViewToModule[k];
      });

      var parted = logic.partitionPluginCapsules(extensionsList, hiddenIds);
      Object.keys(parted.visibleByModule).forEach(function (modId) {
        var groupEl = getGroupById(modId);
        var listEl = getGroupListEl(groupEl);
        if (!listEl) return;
        parted.visibleByModule[modId].forEach(function (ext) {
          state.dynamicViewToModule['ext:' + ext.id] = modId;
          listEl.appendChild(createPluginCapsuleButton(ext, { inHiddenSection: false }));
        });
      });

      if (hiddenListEl) {
        parted.hiddenList.forEach(function (ext) {
          state.dynamicViewToModule['ext:' + ext.id] = ext.module;
          hiddenListEl.appendChild(createPluginCapsuleButton(ext, { inHiddenSection: true }));
        });
      }
    } finally {
      observeAllModuleLists();
    }
    renderSidebar();
  };

  // Public hooks for router.js and future plugin market extensions
  window.onConsolePageChangedForSidebar = function onConsolePageChangedForSidebar(page) {
    var nextView = String(page || '');
    state.activeView = nextView;
    var ownerMod = logic.resolveDrawerModuleForView(state.activeView, state.dynamicViewToModule);
    if (state.mode === 'drawer' && ownerMod) {
      if (state.activeDrawerModule !== ownerMod) {
        state.activeDrawerModule = ownerMod;
        renderSidebar({ skipThumbSync: true });
      }
      return;
    }
    // list 模式快路径：若目标胶囊已在可见侧栏中（未折叠且不在隐藏插件组），跳过全量 renderSidebar 遍历与 DOM 重写
    if (state.mode === 'list' && navEl && typeof navEl.querySelector === 'function') {
      var targetBtn = null;
      var btns = navEl.querySelectorAll('.nav-item[data-view]');
      for (var i = 0; i < btns.length; i += 1) {
        if (btns[i].dataset && btns[i].dataset.view === nextView) {
          targetBtn = btns[i];
          break;
        }
      }
      if (
        targetBtn &&
        !targetBtn.hidden &&
        (!targetBtn.dataset || targetBtn.dataset.sidebarFolded !== '1') &&
        !(hiddenListEl && typeof hiddenListEl.contains === 'function' && hiddenListEl.contains(targetBtn))
      ) {
        return;
      }
    }
    renderSidebar({ skipThumbSync: true });
  };

  window.registerSidebarNavCapsule = function registerSidebarNavCapsule(moduleId, buttonEl) {
    var modId = logic.normalizeModuleId(moduleId);
    var groupEl = getGroupById(modId);
    var listEl = getGroupListEl(groupEl);
    if (!listEl || !buttonEl) return false;
    buttonEl.classList.add('nav-item');
    var cid = getCapsuleId(buttonEl);
    if (cid) state.dynamicViewToModule[cid] = modId;
    listEl.appendChild(buttonEl);
    renderSidebar();
    return true;
  };

  function applySidebarPrefsFromRemote(remote) {
    if (!remote || typeof remote !== 'object' || Array.isArray(remote)) return;
    if (remote.mode === 'drawer' || remote.mode === 'list') {
      state.mode = remote.mode;
    }
    if (typeof remote.activeDrawerModule === 'string' && remote.activeDrawerModule.trim()) {
      state.activeDrawerModule = logic.normalizeModuleId(remote.activeDrawerModule.trim());
    }
    if (typeof remote.hiddenPluginsCollapsed === 'boolean') {
      state.hiddenPluginsCollapsed = remote.hiddenPluginsCollapsed;
    }
    if (remote.orderByModule && typeof remote.orderByModule === 'object' && !Array.isArray(remote.orderByModule)) {
      var nextOrder = {};
      logic.SIDEBAR_MODULES.forEach(function (mod) {
        var arr = remote.orderByModule[mod.id];
        if (Array.isArray(arr)) {
          var clean = arr.map(function (x) { return String(x || '').trim(); }).filter(Boolean);
          if (clean.length) nextOrder[mod.id] = clean;
        }
      });
      state.orderByModule = nextOrder;
    }
    if (remote.expandedByModule && typeof remote.expandedByModule === 'object' && !Array.isArray(remote.expandedByModule)) {
      var nextExpanded = {};
      logic.SIDEBAR_MODULES.forEach(function (mod) {
        if (typeof remote.expandedByModule[mod.id] === 'boolean') {
          nextExpanded[mod.id] = remote.expandedByModule[mod.id];
        }
      });
      state.expandedByModule = nextExpanded;
    }
    if (Array.isArray(remote.hiddenViews)) {
      state.hiddenViews = logic.sanitizeHiddenViews(remote.hiddenViews, collectAllCandidateViewIds());
    }
    if (Array.isArray(remote.disabledFeatures)) {
      state.disabledFeatures = remote.disabledFeatures.map(function (x) { return String(x || '').trim(); }).filter(Boolean);
    }
    var prevHiddenStr = JSON.stringify(readHiddenPluginsArray());
    var hiddenChanged = false;
    if (Array.isArray(remote.hiddenPlugins)) {
      var cleanHidden = [];
      var seenHidden = Object.create(null);
      remote.hiddenPlugins.forEach(function (id) {
        var s = String(id || '').trim();
        if (!s || seenHidden[s]) return;
        seenHidden[s] = true;
        cleanHidden.push(s);
      });
      var nextHiddenStr = JSON.stringify(cleanHidden);
      if (nextHiddenStr !== prevHiddenStr) {
        hiddenChanged = true;
        try { writeStorage(STORAGE_HIDDEN_PLUGINS_KEY, nextHiddenStr); } catch (_) {}
      }
    }
    persistState({ skipRemoteSync: true });
    if (hiddenChanged && typeof window.syncInstalledExtensionsData === 'function') {
      window.syncInstalledExtensionsData();
      if (typeof currentConsolePage === 'string' && currentConsolePage.indexOf('ext:') === 0 && typeof window.renderExtensionCapsulePage === 'function') {
        window.renderExtensionCapsulePage(currentConsolePage.slice(4));
      }
    } else {
      renderSidebar();
    }
  }

  function setSidebarHiddenAndDisabled(nextHiddenViews, nextDisabledFeatures, featureToggles) {
    var candidates = collectAllCandidateViewIds();
    state.hiddenViews = logic.sanitizeHiddenViews(nextHiddenViews, candidates);
    if (Array.isArray(nextDisabledFeatures)) {
      state.disabledFeatures = nextDisabledFeatures.map(function (x) { return String(x || '').trim(); }).filter(Boolean);
    }
    persistState({ skipRemoteSync: true });
    renderSidebar();
    if (state.activeView && state.hiddenViews.indexOf(state.activeView) !== -1) {
      var firstVisible = candidates.find(function (id) { return state.hiddenViews.indexOf(id) === -1; });
      if (firstVisible && typeof window.setConsolePage === 'function') {
        window.setConsolePage(firstVisible);
      } else if (firstVisible) {
        var btn = navEl.querySelector('.nav-item[data-view="' + firstVisible + '"]');
        if (btn && typeof btn.click === 'function') btn.click();
      }
    }
    sidebarEditGen += 1;
    if (typeof api === 'function') {
      var payload = { sidebar: getSidebarPrefsSnapshot() };
      if (featureToggles && typeof featureToggles === 'object' && Object.keys(featureToggles).length > 0) {
        payload.featureToggles = featureToggles;
      }
      return api('/api/ui-prefs', 'POST', payload).catch(function () { return null; });
    }
    return Promise.resolve(null);
  }

  window.__catSidebarPrefs = {
    get: getSidebarPrefsSnapshot,
    applyFromRemote: applySidebarPrefsFromRemote,
    scheduleSync: scheduleSidebarPrefsSync,
    syncNow: syncSidebarPrefsToBackendNow,
    getEditGen: function () { return sidebarEditGen; },
    getCandidateViewIds: collectAllCandidateViewIds,
    getActiveView: function () { return state.activeView; },
    setHiddenAndDisabled: setSidebarHiddenAndDisabled,
  };

  window.setSidebarLayoutMode = setSidebarMode;
  window.setSidebarDrawerModule = setDrawerModule;
  window.syncSidebarNav = renderSidebar;

  // Initial sync based on whichever nav-item is currently active
  var initialActive = navEl.querySelector('.nav-item.active');
  if (initialActive) {
    state.activeView = getCapsuleId(initialActive);
    if (state.mode === 'drawer' && !readStorage(STORAGE_DRAWER_MOD_KEY)) {
      state.activeDrawerModule = logic.resolveDrawerModuleForView(state.activeView, state.dynamicViewToModule);
    }
  }
  renderSidebar();
  if (window.__hydratedUiSidebar && typeof window.__hydratedUiSidebar === 'object' && sidebarEditGen === 0) {
    applySidebarPrefsFromRemote(window.__hydratedUiSidebar);
  }
})();
