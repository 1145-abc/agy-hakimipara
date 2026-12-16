// ── Liquid Glass 独立交互增强层（自定义下拉、滚动边缘光罩、浮层圆角追踪、自动保存反馈、Apple 视图过渡）──
// ── Auroraqua-UI 冰态果冻自定义下拉升级引擎 (无侵入兼容所有动态/静态 <select>) ──
(function () {
  var activeMenu = null;
  var activeTrigger = null;
  var activeSelect = null;
  var selectValueDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');

  function closeAuroraSelectMenu(opts) {
    var closingMenu = activeMenu;
    var closingTrigger = activeTrigger;
    activeMenu = null;
    activeTrigger = null;
    activeSelect = null;
    if (closingTrigger) {
      closingTrigger.classList.remove('is-open');
      closingTrigger.setAttribute('aria-expanded', 'false');
    }
    if (closingMenu) {
      var popCtrl = window.__lgPopover;
      if (popCtrl && typeof popCtrl.close === 'function') {
        popCtrl.close(closingMenu, closingTrigger, {
          removeOnFinish: true,
          immediate: Boolean(opts && opts.immediate)
        });
      } else if (closingMenu.parentNode) {
        closingMenu.parentNode.removeChild(closingMenu);
      }
    }
  }

  function syncTriggerFromSelect(selectEl, wrapper, trigger, labelEl) {
    if (!selectEl || !wrapper || !trigger || !labelEl) return;
    var idx = selectEl.selectedIndex;
    var opts = selectEl.options || []; var opt = (idx >= 0 && opts[idx]) ? opts[idx] : (opts[0] || null);
    labelEl.textContent = opt ? opt.textContent : '请选择…';
    trigger.disabled = Boolean(selectEl.disabled);
    wrapper.hidden = Boolean(selectEl.hidden);
    wrapper.style.display = selectEl.style.display === 'none' ? 'none' : '';
  }

  function positionMenu(trigger, menu) {
    var r = trigger.getBoundingClientRect();
    var vw = window.innerWidth;
    var vh = window.innerHeight;
    var w = Math.max(r.width, 164);
    if (w > vw - 16) w = vw - 16;
    var left = Math.min(Math.max(8, r.left), Math.max(8, vw - w - 8));
    menu.style.width = Math.round(w) + 'px';
    menu.style.left = Math.round(left) + 'px';
    var spaceBelow = vh - r.bottom - 10;
    var spaceAbove = r.top - 10;
    var menuH = Math.min(276, menu.scrollHeight || 200);
    if (spaceBelow < Math.min(menuH, 170) && spaceAbove > spaceBelow) {
      menu.style.maxHeight = Math.max(120, Math.min(276, spaceAbove)) + 'px';
      menu.style.top = 'auto';
      menu.style.bottom = Math.round(vh - r.top + 6) + 'px';
      menu.style.transformOrigin = 'bottom center';
    } else {
      menu.style.maxHeight = Math.max(120, Math.min(276, spaceBelow)) + 'px';
      menu.style.bottom = 'auto';
      menu.style.top = Math.round(r.bottom + 6) + 'px';
      menu.style.transformOrigin = 'top center';
    }
  }

  function openAuroraSelectMenu(selectEl, trigger, labelEl, wrapper) {
    if (activeTrigger === trigger) {
      closeAuroraSelectMenu();
      return;
    }
    closeAuroraSelectMenu({ immediate: true });
    if (selectEl.disabled) return;

    var menu = document.createElement('div');
    menu.className = 'aq-select-menu';
    menu.setAttribute('role', 'listbox');

    function appendOptionBtn(opt) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'aq-select-option' + (opt.selected ? ' is-selected' : '');
      b.disabled = Boolean(opt.disabled);
      b.setAttribute('role', 'option');
      b.setAttribute('aria-selected', opt.selected ? 'true' : 'false');
      b.dataset.optIdx = String(opt.index);
      var txt = document.createElement('span');
      txt.textContent = opt.textContent;
      b.appendChild(txt);
      if (opt.selected) {
        b.insertAdjacentHTML('beforeend', '<svg class="aq-select-check" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 8.5L6.5 11.5L12.5 4.5"/></svg>');
      }
      b.addEventListener('click', function () {
        if (opt.disabled) return;
        selectEl.selectedIndex = opt.index;
        syncTriggerFromSelect(selectEl, wrapper, trigger, labelEl);
        closeAuroraSelectMenu();
        selectEl.dispatchEvent(new Event('input', { bubbles: true }));
        selectEl.dispatchEvent(new Event('change', { bubbles: true }));
        trigger.focus();
      });
      menu.appendChild(b);
    }

    Array.from(selectEl.children).forEach(function (child) {
      if (child.tagName === 'OPTGROUP') {
        var gl = document.createElement('div');
        gl.className = 'aq-select-group-label';
        gl.textContent = child.label || '';
        menu.appendChild(gl);
        Array.from(child.children).forEach(function (sub) {
          if (sub.tagName === 'OPTION') appendOptionBtn(sub);
        });
      } else if (child.tagName === 'OPTION') {
        appendOptionBtn(child);
      }
    });

    document.body.appendChild(menu);
    positionMenu(trigger, menu);
    trigger.classList.add('is-open');
    trigger.setAttribute('aria-expanded', 'true');
    activeMenu = menu;
    activeTrigger = trigger;
    activeSelect = selectEl;

    var selBtn = menu.querySelector('.aq-select-option.is-selected');
    if (selBtn && selBtn.scrollIntoView) selBtn.scrollIntoView({ block: 'nearest' });
  }

  function upgradeAuroraSelect(selectEl) {
    if (!selectEl || selectEl.tagName !== 'SELECT' || selectEl.multiple || selectEl.dataset.aqSkip === '1') return;
    if (selectEl.dataset.aqUpgraded === '1') {
      if (typeof selectEl.__aqSync === 'function') selectEl.__aqSync();
      return;
    }
    if (!selectEl.parentNode) return;
    selectEl.dataset.aqUpgraded = '1';

    var wrapper = document.createElement('div');
    wrapper.className = 'aq-select';
    ['u-flex-1', 'u-flex-1-min180', 'u-flex-1-min220', 'u-flex-2', 'u-w-auto'].forEach(function (cls) {
      if (selectEl.classList && selectEl.classList.contains(cls)) {
        wrapper.classList.add(cls);
      }
    });
    ['width', 'minWidth', 'maxWidth', 'flex', 'flexGrow', 'flexShrink', 'flexBasis'].forEach(function (k) {
      if (selectEl.style[k]) wrapper.style[k] = selectEl.style[k];
    });
    if (selectEl.style.fontSize) {
      // keep trigger readable
    }

    var trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'aq-select-trigger';
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    var ariaLbl = selectEl.getAttribute('aria-label');
    if (ariaLbl) trigger.setAttribute('aria-label', ariaLbl);

    var labelEl = document.createElement('span');
    labelEl.className = 'aq-select-label';
    trigger.appendChild(labelEl);
    if (typeof trigger.insertAdjacentHTML === 'function') {
      trigger.insertAdjacentHTML('beforeend', '<svg class="aq-select-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6l4 4 4-4"/></svg>');
    } else {
      var chev = document.createElement('svg');
      chev.className = 'aq-select-chevron';
      trigger.appendChild(chev);
    }

    if (typeof selectEl.parentNode.insertBefore === 'function') {
      selectEl.parentNode.insertBefore(wrapper, selectEl);
    } else if (typeof selectEl.parentNode.prepend === 'function') {
      selectEl.parentNode.prepend(wrapper);
    } else {
      selectEl.parentNode.appendChild(wrapper);
    }
    wrapper.appendChild(trigger);
    wrapper.appendChild(selectEl);
    selectEl.classList.add('aq-native-select');
    selectEl.tabIndex = -1;

    var syncFn = function () {
      wrapper.hidden = Boolean(selectEl.hidden);
      syncTriggerFromSelect(selectEl, wrapper, trigger, labelEl);
    };
    selectEl.__aqSync = syncFn;
    syncFn();

    if (selectValueDesc && selectValueDesc.configurable) {
      try {
        Object.defineProperty(selectEl, 'value', {
          configurable: true,
          get: function () { return selectValueDesc.get.call(this); },
          set: function (v) {
            selectValueDesc.set.call(this, v);
            syncFn();
          },
        });
      } catch {}
    }

    selectEl.addEventListener('change', syncFn);
    trigger.addEventListener('click', function (ev) {
      ev.stopPropagation();
      openAuroraSelectMenu(selectEl, trigger, labelEl, wrapper);
    });
    trigger.addEventListener('keydown', function (ev) {
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp' || ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        if (activeTrigger !== trigger) openAuroraSelectMenu(selectEl, trigger, labelEl, wrapper);
        else if (activeMenu) {
          var first = activeMenu.querySelector('.aq-select-option:not(:disabled)');
          if (first) first.focus();
        }
      }
    });

    var selObs = new MutationObserver(function () {
      syncFn();
      if (activeSelect === selectEl && activeMenu) closeAuroraSelectMenu();
    });
    selObs.observe(selectEl, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled', 'hidden', 'style'] });
  }

  function scanAuroraSelects(root) {
    var scope = root || document;
    if (!scope.querySelectorAll) return;
    scope.querySelectorAll('select').forEach(upgradeAuroraSelect);
  }

  document.addEventListener('pointerdown', function (ev) {
    if (!activeMenu) return;
    if (activeMenu.contains(ev.target) || (activeTrigger && activeTrigger.contains(ev.target))) return;
    closeAuroraSelectMenu();
  });
  document.addEventListener('keydown', function (ev) {
    if (ev.key === 'Escape' && activeMenu) {
      var tr = activeTrigger;
      closeAuroraSelectMenu();
      if (tr) tr.focus();
    }
  });
  window.addEventListener('resize', function () {
    closeAuroraSelectMenu({ immediate: true });
  }, { passive: true });
  document.addEventListener('scroll', function (ev) {
    if (!activeMenu) return;
    if (ev.target && activeMenu.contains(ev.target)) return;
    closeAuroraSelectMenu({ immediate: true });
  }, { capture: true, passive: true });

  scanAuroraSelects(document);
  var scanRaf = 0;
  var rootObs = new MutationObserver(function (mutations) {
    if (scanRaf) return;
    var hasSelect = false;
    for (var i = 0; i < mutations.length && !hasSelect; i++) {
      var added = mutations[i].addedNodes;
      if (!added) continue;
      for (var j = 0; j < added.length; j++) {
        var n = added[j];
        if (n && n.nodeType === 1) {
          if (n.tagName === 'SELECT' || (n.querySelector && n.querySelector('select'))) {
            hasSelect = true;
            break;
          }
        }
      }
    }
    if (!hasSelect) return;
    scanRaf = requestAnimationFrame(function () {
      scanRaf = 0;
      scanAuroraSelects(document);
    });
  });
  if (document.body) {
    rootObs.observe(document.body, { childList: true, subtree: true });
  }
  window.upgradeAuroraSelect = upgradeAuroraSelect;
  window.scanAuroraSelects = scanAuroraSelects;
})();
// ── Apple WWDC25 / shayann07 ScrollEdge 35px 滚动边缘渐进模糊与亮度溶解观察器（零闲置 rAF · 零 DOM 布局回流）──
(function initLiquidScrollEdge() {
  var SCROLL_RAMP_PX = 35;
  var SCROLL_START_PX = 2;
  var lastProgress = -1;
  var lastScrolled = false;

  function readWindowScrollY() {
    if (typeof window.scrollY === 'number' && Number.isFinite(window.scrollY)) return window.scrollY;
    if (typeof window.pageYOffset === 'number' && Number.isFinite(window.pageYOffset)) return window.pageYOffset;
    var de = document.documentElement;
    return (de && Number.isFinite(de.scrollTop)) ? de.scrollTop : 0;
  }

  function syncScrollEdge(explicitY) {
    var rawY = explicitY !== undefined ? Number(explicitY) : readWindowScrollY();
    var y = Number.isFinite(rawY) ? Math.max(0, rawY) : 0;
    var p = Math.max(0, Math.min(1, (y - SCROLL_START_PX) / SCROLL_RAMP_PX));
    var qp = Math.round(p * 1000) / 1000;
    var scrolled = qp > 0.02;
    if (qp === lastProgress && scrolled === lastScrolled) return qp;
    lastProgress = qp;
    lastScrolled = scrolled;

    var root = document.documentElement;
    if (root && root.style && typeof root.style.setProperty === 'function') {
      root.style.setProperty('--lg-scroll-edge-o', qp.toFixed(3));
    }
    var veil = document.getElementById('lgScrollEdgeTop');
    if (veil) {
      if (veil.style && typeof veil.style.setProperty === 'function') {
        veil.style.setProperty('--lg-scroll-edge-o', qp.toFixed(3));
      }
      if (veil.classList && typeof veil.classList.toggle === 'function') {
        veil.classList.toggle('is-scrolled', scrolled);
      }
    }
    var topbar = document.querySelector ? document.querySelector('.topbar') : null;
    if (topbar && topbar.classList && typeof topbar.classList.toggle === 'function') {
      topbar.classList.toggle('is-scrolled', scrolled);
    }
    return qp;
  }

  window.addEventListener('scroll', function () { syncScrollEdge(); }, { passive: true });
  window.addEventListener('resize', function () { syncScrollEdge(); }, { passive: true });
  syncScrollEdge();

  window.__lgScrollEdge = {
    sync: syncScrollEdge,
    getProgress: function () { return lastProgress < 0 ? 0 : lastProgress; },
    isScrolled: function () { return lastScrolled; },
    rampPx: SCROLL_RAMP_PX
  };
})();

// ── Apple WWDC25 P2-2 & P2-5：触发源锚定 145ms Popover 收缩溶解、顶栏胶囊簇共享流体高光水滴、内部长滚动列表 16px 渐隐边缘 ──
(function initLiquidP2Enhancements() {
  var POPOVER_CLOSE_MS = 145;
  var closeTimers = new WeakMap();

  function isSimpleOrReducedMode(onlySimple) {
    var root = document.documentElement;
    if (!root) return false;
    var variant = (root.dataset && root.dataset.themeVariant) || (root.getAttribute && root.getAttribute('data-theme-variant')) || '';
    if (variant === 'google-dark' || variant === 'google-light') return true;
    if (!onlySimple && root.classList && root.classList.contains('spring-reduced-motion')) return true;
    return false;
  }

  // 1) P2-2a: 触发源锚定 145ms Popover 收缩溶解控制器
  function cancelPopoverClose(popEl) {
    if (!popEl) return;
    var entry = closeTimers.get(popEl);
    if (entry) {
      clearTimeout(entry.tid);
      closeTimers.delete(popEl);
    }
    if (popEl.classList) popEl.classList.remove('is-pop-closing');
  }

  function anchorPopoverOrigin(popEl, triggerEl, useCached) {
    if (!popEl || !triggerEl || !popEl.style) return;
    if (useCached && popEl.__lgCachedOrigin && popEl.__lgOriginTrigger === triggerEl) {
      if (popEl.style.transformOrigin !== popEl.__lgCachedOrigin) {
        popEl.style.transformOrigin = popEl.__lgCachedOrigin;
      }
      return;
    }
    if (typeof popEl.getBoundingClientRect !== 'function' || typeof triggerEl.getBoundingClientRect !== 'function') return;
    var pr = popEl.getBoundingClientRect();
    var tr = triggerEl.getBoundingClientRect();
    if (!(pr && tr && pr.width > 0 && pr.height > 0 && tr.width > 0 && tr.height > 0)) return;
    var tx = (tr.left + tr.width * 0.5) - pr.left;
    var ty = (tr.top + tr.height * 0.5) - pr.top;
    var ox = Math.max(-48, Math.min(pr.width + 48, tx));
    var oy = Math.max(-48, Math.min(pr.height + 48, ty));
    var originStr = ox.toFixed(1) + 'px ' + oy.toFixed(1) + 'px';
    popEl.__lgCachedOrigin = originStr;
    popEl.__lgOriginTrigger = triggerEl;
    popEl.style.transformOrigin = originStr;
  }

  var activeExclusivePopovers = new Map();
  var popoverOpenTimestamps = new WeakMap();
  var popoverWaapiMap = new WeakMap();

  function clearPopoverWaapi(popEl) {
    if (!popEl) return;
    var anim = popoverWaapiMap.get(popEl);
    if (anim) {
      try { anim.cancel(); } catch (_) {}
      popoverWaapiMap.delete(popEl);
    }
    if (popEl.style && popEl.style.animation === 'none') {
      popEl.style.animation = '';
    }
  }

  function isPopoverOpen(popEl) {
    return Boolean(popEl && !popEl.hidden && !(popEl.classList && popEl.classList.contains('is-pop-closing')));
  }

  function openPopover(popEl, triggerEl, opts) {
    if (!popEl) return;
    var options = opts || {};
    var group = options.exclusiveGroup || '';
    if (group) {
      activeExclusivePopovers.forEach(function (meta, otherEl) {
        if (otherEl !== popEl && meta && meta.group === group && isPopoverOpen(otherEl)) {
          closePopover(otherEl, meta.triggerEl, { onClosed: meta.onClosed });
          if (typeof meta.onClosed === 'function') meta.onClosed();
        }
      });
      activeExclusivePopovers.set(popEl, {
        group: group,
        triggerEl: triggerEl || null,
        onClosed: typeof options.onClosed === 'function' ? options.onClosed : null
      });
    }
    var wasClosingMidFlight = Boolean(!popEl.hidden && popEl.classList && popEl.classList.contains('is-pop-closing'));
    var snapOp = '';
    var snapTf = '';
    if (wasClosingMidFlight && typeof window.getComputedStyle === 'function') {
      var cs = window.getComputedStyle(popEl);
      snapOp = cs && cs.opacity ? String(cs.opacity) : '';
      snapTf = cs && cs.transform && cs.transform !== 'none' ? String(cs.transform) : '';
    }
    clearPopoverWaapi(popEl);
    cancelPopoverClose(popEl);
    popoverOpenTimestamps.set(popEl, Date.now());
    if (!isSimpleOrReducedMode(false) && typeof window.__lgYieldWebglForTransition === 'function') {
      window.__lgYieldWebglForTransition(390);
    }
    if (wasClosingMidFlight && !isSimpleOrReducedMode(false) && snapTf && typeof popEl.animate === 'function') {
      popEl.hidden = false;
      anchorPopoverOrigin(popEl, triggerEl, true);
      if (popEl.style) popEl.style.animation = 'none';
      var anim = popEl.animate([
        { opacity: snapOp || '0.4', transform: snapTf },
        { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' }
      ], { duration: 195, easing: 'cubic-bezier(0.22, 1.02, 0.36, 1)' });
      popoverWaapiMap.set(popEl, anim);
      anim.onfinish = function () {
        if (popoverWaapiMap.get(popEl) === anim) clearPopoverWaapi(popEl);
      };
      return;
    }
    if (popEl.style) popEl.style.animationName = 'none';
    popEl.hidden = false;
    anchorPopoverOrigin(popEl, triggerEl, false);
    if (popEl.style) {
      void popEl.offsetWidth;
      popEl.style.animationName = '';
    }
  }

  function closePopover(popEl, triggerEl, opts) {
    if (!popEl) return;
    var options = opts || {};
    var removeOnFinish = Boolean(options.removeOnFinish);
    var onClosed = typeof options.onClosed === 'function' ? options.onClosed : null;
    var immediate = Boolean(options.immediate) || isSimpleOrReducedMode(false);

    if (immediate) {
      clearPopoverWaapi(popEl);
      cancelPopoverClose(popEl);
      if (removeOnFinish) {
        if (popEl.parentNode) popEl.parentNode.removeChild(popEl);
      } else {
        popEl.hidden = true;
      }
      if (onClosed) onClosed();
      return;
    }

    if (popEl.hidden && !removeOnFinish) {
      clearPopoverWaapi(popEl);
      cancelPopoverClose(popEl);
      if (onClosed) onClosed();
      return;
    }

    // 若已在收缩关闭途中，合并回调避免重复重置动画
    var existing = closeTimers.get(popEl);
    if (existing && popEl.classList && popEl.classList.contains('is-pop-closing')) {
      if (onClosed) existing.callbacks.push(onClosed);
      if (removeOnFinish) existing.removeOnFinish = true;
      return;
    }

    var openedAt = popoverOpenTimestamps.get(popEl) || 0;
    var wasOpeningMidFlight = (Date.now() - openedAt) < 220;
    var snapOp = '';
    var snapTf = '';
    if (wasOpeningMidFlight && typeof window.getComputedStyle === 'function') {
      var csClose = window.getComputedStyle(popEl);
      snapOp = csClose && csClose.opacity ? String(csClose.opacity) : '';
      snapTf = csClose && csClose.transform && csClose.transform !== 'none' ? String(csClose.transform) : '';
    }
    clearPopoverWaapi(popEl);

    if (typeof window.__lgYieldWebglForTransition === 'function') {
      window.__lgYieldWebglForTransition(155);
    }
    anchorPopoverOrigin(popEl, triggerEl, true);
    if (popEl.classList) popEl.classList.add('is-pop-closing');
    if (wasOpeningMidFlight && snapTf && typeof popEl.animate === 'function') {
      if (popEl.style) popEl.style.animation = 'none';
      var cAnim = popEl.animate([
        { opacity: snapOp || '0.8', transform: snapTf },
        { opacity: 0, transform: 'translate3d(0, -4px, 0) scale(0.95)' }
      ], { duration: POPOVER_CLOSE_MS, easing: 'cubic-bezier(0.32, 0, 0.67, 0)' });
      popoverWaapiMap.set(popEl, cAnim);
    }
    var state = {
      removeOnFinish: removeOnFinish,
      callbacks: onClosed ? [onClosed] : [],
      tid: 0
    };
    state.tid = setTimeout(function () {
      closeTimers.delete(popEl);
      clearPopoverWaapi(popEl);
      if (popEl.classList) popEl.classList.remove('is-pop-closing');
      if (state.removeOnFinish) {
        if (popEl.parentNode) popEl.parentNode.removeChild(popEl);
      } else {
        popEl.hidden = true;
      }
      for (var i = 0; i < state.callbacks.length; i++) {
        state.callbacks[i]();
      }
    }, POPOVER_CLOSE_MS);
    closeTimers.set(popEl, state);
  }

  window.__lgPopover = {
    closeMs: POPOVER_CLOSE_MS,
    isOpen: isPopoverOpen,
    open: openPopover,
    close: closePopover,
    cancelClose: cancelPopoverClose,
    anchorOrigin: anchorPopoverOrigin
  };

  // 2) P2-2b: 顶栏 .lg-capsule-group 胶囊簇内部共享流体悬浮高光水滴
  var capsuleBound = new WeakSet();
  var capsuleActiveBtn = new WeakMap();

  function ensureCapsuleHoverPill(group) {
    if (!group || !group.children) return null;
    for (var i = 0; i < group.children.length; i++) {
      var ch = group.children[i];
      if (ch && ch.classList && ch.classList.contains('lg-capsule-hover')) return ch;
    }
    var pill = document.createElement('span');
    pill.className = 'lg-capsule-hover';
    pill.setAttribute('aria-hidden', 'true');
    if (typeof group.prepend === 'function') group.prepend(pill);
    else if (group.firstChild) group.insertBefore(pill, group.firstChild);
    else group.appendChild(pill);
    return pill;
  }

  function resolveCapsuleButton(group, target) {
    if (!group || !target) return null;
    var cur = target;
    while (cur && cur !== group) {
      if (cur.parentElement === group && cur.matches && cur.matches('.btn, button, a.btn')) {
        if (cur.hidden || cur.disabled) return null;
        return cur;
      }
      cur = cur.parentElement;
    }
    return null;
  }

  function syncCapsuleHoverButton(group, btn) {
    if (!group) return null;
    var pill = ensureCapsuleHoverPill(group);
    if (!pill) return null;
    if (!btn || isSimpleOrReducedMode(true)) {
      pill.classList.remove('is-active', 'is-snap');
      if (group.classList) group.classList.remove('is-capsule-hover');
      capsuleActiveBtn.delete(group);
      return pill;
    }
    var w = Number(btn.offsetWidth) || 0;
    var h = Number(btn.offsetHeight) || 0;
    var x = Number(btn.offsetLeft) || 0;
    var y = Number(btn.offsetTop) || 0;
    if ((w <= 0 || h <= 0) && typeof btn.getBoundingClientRect === 'function' && typeof group.getBoundingClientRect === 'function') {
      var br = btn.getBoundingClientRect();
      var gr = group.getBoundingClientRect();
      if (br.width > 0 && br.height > 0) {
        w = br.width;
        h = br.height;
        x = br.left - gr.left;
        y = br.top - gr.top;
      }
    }
    if (w <= 0 || h <= 0) return pill;

    var wasActive = pill.classList.contains('is-active');
    var prevBtn = capsuleActiveBtn.get(group) || null;
    if (!wasActive) {
      pill.classList.add('is-snap');
    } else if (prevBtn !== btn) {
      pill.classList.remove('is-snap');
    }
    capsuleActiveBtn.set(group, btn);
    pill.style.width = Math.round(w) + 'px';
    pill.style.height = Math.round(h) + 'px';
    pill.style.transform = 'translate3d(' + Math.round(x) + 'px, ' + Math.round(y) + 'px, 0)';
    pill.classList.add('is-active');
    if (group.classList) group.classList.add('is-capsule-hover');
    return pill;
  }

  function clearCapsuleHoverGroup(group) {
    if (!group) return;
    var pill = ensureCapsuleHoverPill(group);
    if (pill) pill.classList.remove('is-active', 'is-snap');
    if (group.classList) group.classList.remove('is-capsule-hover');
    capsuleActiveBtn.delete(group);
  }

  function initCapsuleGroup(group) {
    if (!group || capsuleBound.has(group)) return;
    capsuleBound.add(group);
    if (group.classList) group.classList.add('has-lg-capsule-hover');
    ensureCapsuleHoverPill(group);
    var onMoveIn = function (ev) {
      var btn = resolveCapsuleButton(group, ev.target);
      if (btn) syncCapsuleHoverButton(group, btn);
    };
    group.addEventListener('pointerover', onMoveIn, { passive: true });
    group.addEventListener('mouseover', onMoveIn, { passive: true });
    group.addEventListener('focusin', onMoveIn);
    group.addEventListener('pointerleave', function () { clearCapsuleHoverGroup(group); }, { passive: true });
    group.addEventListener('mouseleave', function () { clearCapsuleHoverGroup(group); }, { passive: true });
    group.addEventListener('focusout', function (ev) {
      if (ev && ev.relatedTarget && group.contains && group.contains(ev.relatedTarget)) return;
      clearCapsuleHoverGroup(group);
    });
  }

  function scanCapsuleGroups(root) {
    var scope = root || document;
    if (!scope || typeof scope.querySelectorAll !== 'function') return;
    var groups = scope.querySelectorAll('.lg-capsule-group');
    for (var i = 0; i < groups.length; i++) initCapsuleGroup(groups[i]);
  }
  scanCapsuleGroups(document);

  window.__lgCapsuleHover = {
    initGroup: initCapsuleGroup,
    scan: scanCapsuleGroups,
    syncButton: syncCapsuleHoverButton,
    clearGroup: clearCapsuleHoverGroup,
    getSpringProfile: function (el) { return typeof window.__lgGetSpringProfile === "function" ? window.__lgGetSpringProfile(el) : null; }
  };

  // 3) P2-5 & P3-1: 内部可滚动长列表与悬浮会话抽屉体上下缘 16px 渐隐溶解遮罩（严格排除 #mainNav 侧边栏防裁切 outerContour 透镜）
  var INTERNAL_SCROLL_SELECTOR = '#memV2ProfileList, #memGroupScopeList, #memWikiList, .mem-fact-list, .mem-event-timeline, #liveTimeline, .sess-drawer-body';

  function clearScrollMaskAttr(el) {
    if (!el) return '';
    if (typeof el.removeAttribute === 'function') el.removeAttribute('data-lg-scroll-mask');
    if (el.dataset && 'lgScrollMask' in el.dataset) delete el.dataset.lgScrollMask;
    return '';
  }

  function syncInternalScrollElement(el) {
    if (!el || el.id === 'mainNav' || (el.classList && el.classList.contains('nav'))) {
      return clearScrollMaskAttr(el);
    }
    if (isSimpleOrReducedMode(true)) {
      return clearScrollMaskAttr(el);
    }
    var sh = Number(el.scrollHeight) || 0;
    var ch = Number(el.clientHeight) || 0;
    var overflow = sh - ch;
    if (!(overflow > 6)) {
      return clearScrollMaskAttr(el);
    }
    var st = Math.max(0, Number(el.scrollTop) || 0);
    var hasTop = st > 3;
    var hasBottom = (overflow - st) > 3;
    var maskState = (hasTop && hasBottom) ? 'both' : (hasTop ? 'top' : (hasBottom ? 'bottom' : ''));
    if (!maskState) return clearScrollMaskAttr(el);
    if (typeof el.setAttribute === 'function') el.setAttribute('data-lg-scroll-mask', maskState);
    if (el.dataset) el.dataset.lgScrollMask = maskState;
    return maskState;
  }

  function scanInternalScrollMasks(root) {
    var scope = root || document;
    if (!scope || typeof scope.querySelectorAll !== 'function') return;
    var list = scope.querySelectorAll(INTERNAL_SCROLL_SELECTOR);
    for (var i = 0; i < list.length; i++) {
      syncInternalScrollElement(list[i]);
    }
  }

  document.addEventListener('scroll', function (ev) {
    var t = ev && ev.target;
    if (!t || t === document || t === document.documentElement || t === document.body) return;
    if (t.matches && t.matches(HSCROLL_SELECTOR)) {
      syncHorizontalScrollElement(t);
    }
    if (t.id === 'mainNav' || (t.classList && t.classList.contains('nav'))) return;
    if (t.matches && t.matches(INTERNAL_SCROLL_SELECTOR)) {
      syncInternalScrollElement(t);
    }
  }, { capture: true, passive: true });

  // 4) P4-2: 窄窗口/内嵌侧边面板 (<=860px) 横向一级导航 #mainNav 与 (<=560px) 横向分段轨左右 14px 渐隐遮罩
  //    桌面端 (>860px) 严格清除 #mainNav 水平遮罩，确保纵向一级导航水滴透镜 outerContour 零裁切
  var HSCROLL_SELECTOR = '#mainNav, .v2-main-tabs, .page-jump-nav, .sess-filter-tabs';

  function clearHScrollMaskAttr(el) {
    if (!el) return '';
    if (typeof el.removeAttribute === 'function') el.removeAttribute('data-lg-hscroll-mask');
    if (el.dataset && 'lgHscrollMask' in el.dataset) delete el.dataset.lgHscrollMask;
    return '';
  }

  function isHorizontalCompactEligible(el) {
    if (!el || isSimpleOrReducedMode(true)) return false;
    if (el.classList && el.classList.contains('lg-bottom-dock')) {
      return true;
    }
    var vw = Number(window.innerWidth) || 1280;
    if (el.id === 'mainNav' || (el.classList && el.classList.contains('nav'))) {
      return vw <= 860;
    }
    return vw <= 560;
  }

  function syncHorizontalScrollElement(el) {
    if (!isHorizontalCompactEligible(el)) {
      return clearHScrollMaskAttr(el);
    }
    var sw = Number(el.scrollWidth) || 0;
    var cw = Number(el.clientWidth) || 0;
    var overflow = sw - cw;
    if (!(overflow > 6)) {
      return clearHScrollMaskAttr(el);
    }
    var sl = Math.max(0, Number(el.scrollLeft) || 0);
    var hasLeft = sl > 3;
    var hasRight = (overflow - sl) > 3;
    var maskState = (hasLeft && hasRight) ? 'both' : (hasLeft ? 'left' : (hasRight ? 'right' : ''));
    if (!maskState) return clearHScrollMaskAttr(el);
    if (typeof el.setAttribute === 'function') el.setAttribute('data-lg-hscroll-mask', maskState);
    if (el.dataset) el.dataset.lgHscrollMask = maskState;
    return maskState;
  }

  function scanHorizontalScrollMasks(root) {
    var scope = root || document;
    if (!scope || typeof scope.querySelectorAll !== 'function') return;
    var list = scope.querySelectorAll(HSCROLL_SELECTOR);
    for (var i = 0; i < list.length; i++) {
      syncHorizontalScrollElement(list[i]);
    }
  }

  window.addEventListener('resize', function () {
    scanInternalScrollMasks(document);
    scanHorizontalScrollMasks(document);
  }, { passive: true });
  scanInternalScrollMasks(document);
  scanHorizontalScrollMasks(document);

  window.__lgInternalScrollMask = {
    selector: INTERNAL_SCROLL_SELECTOR,
    syncElement: syncInternalScrollElement,
    scanAll: scanInternalScrollMasks
  };
  window.__lgHorizontalScrollMask = {
    selector: HSCROLL_SELECTOR,
    syncElement: syncHorizontalScrollElement,
    scanAll: scanHorizontalScrollMasks
  };

  // 5) v3.5.0-beta.41: macOS Tahoe 无槽悬浮滚动条活动显影与 650ms 静默自动隐匿（零 rAF · 零 DOM 布局读取）
  var lgScrollHideTimer = 0;
  function pulseOverlayScrollbarActivity() {
    var root = document.documentElement;
    if (!root || !root.classList || isSimpleOrReducedMode(true)) return;
    if (!root.classList.contains('is-lg-scrolling')) {
      root.classList.add('is-lg-scrolling');
    }
    if (lgScrollHideTimer) clearTimeout(lgScrollHideTimer);
    lgScrollHideTimer = setTimeout(function () {
      lgScrollHideTimer = 0;
      if (root.classList) root.classList.remove('is-lg-scrolling');
    }, 650);
  }
  window.addEventListener('scroll', pulseOverlayScrollbarActivity, { passive: true });
  document.addEventListener('scroll', pulseOverlayScrollbarActivity, { capture: true, passive: true });

  // 6) v3.5.0-beta.43: 子页面动态渲染按钮与状态徽标单色 SF 矢量图标 + 光学导光状态珠实时归一化引擎
  //    将 JS 动态刷新的 🟢/🟡/🔴 状态球与 ✅/❌/⚠️/🧹/🔄/📂/💾 等功能图标自动提升为 .lg-status-dot 导光珠与 .lg-sf-ico 矢量节点，
  //    保留角色拟人情绪（😌/🤩/😪 等）、记忆清晰度徽章与省电扁平模式原始文案。
  var SF_DYNAMIC_PATHS = {
    '🔕': '<path d="M18 8A6 6 0 0 0 6.3 6.3M6 8c0 7-3 9-3 9h14M13.73 21a2 2 0 0 1-3.46 0"/><path d="m2 2 20 20"/>',
    '🌱': '<path d="M12 22v-9"/><path d="M7 13c-3.5 0-5-2.5-5-6 3.5 0 6 1.5 7 5"/><path d="M17 11c3.5 0 5-2.5 5-6-3.5 0-6 1.5-7 5"/>',
    '⚖': '<path d="M12 3v18M5 7h14M8 21h8"/><path d="m5 7-3 6h6l-3-6ZM19 7l-3 6h6l-3-6Z"/>',
    '🔥': '<path d="M12 2.5c1.8 3.2 5.5 5.4 5.5 10a5.5 5.5 0 1 1-11 0c0-2.3 1.1-4.3 2.6-5.8.2 1.6 1.1 2.6 2.2 2.8-.4-2.3.3-4.9.7-7Z"/>',
    '🎭': '<circle cx="12" cy="12" r="9"/><circle cx="9" cy="10" r="1"/><circle cx="15" cy="10" r="1"/><path d="M8.5 15c1 .9 2.2 1.4 3.5 1.4s2.5-.5 3.5-1.4"/>',
    '📔': '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2Z"/>',
    '🏁': '<path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><path d="M4 22v-7"/>',
    '⏭': '<polygon points="5 4 15 12 5 20 5 4"/><line x1="19" y1="5" x2="19" y2="19"/>',
    '✨': '<path d="m12 3 1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9L12 3Z"/><path d="M19 16v4M17 18h4"/>',
    '🤩': '<path d="m12 3 1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9L12 3Z"/><path d="M19 16v4M17 18h4"/>',
    '😌': '<circle cx="12" cy="12" r="4"/><path d="M12 2v2.2M12 19.8V22M4.9 4.9l1.6 1.6M17.5 17.5l1.6 1.6M2 12h2.2M19.8 12H22M4.9 19.1l1.6-1.6M17.5 6.5l1.6-1.6"/>',
    '☀': '<circle cx="12" cy="12" r="4"/><path d="M12 2v2.2M12 19.8V22M4.9 4.9l1.6 1.6M17.5 17.5l1.6 1.6M2 12h2.2M19.8 12H22M4.9 19.1l1.6-1.6M17.5 6.5l1.6-1.6"/>',
    '😪': '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/>',
    '💤': '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/>',
    '😤': '<path d="M13 2 4 14h7l-1 8 9-12h-7l1-8z"/>',
    '💢': '<path d="M12 2.5c1.8 3.2 5.5 5.4 5.5 10a5.5 5.5 0 1 1-11 0c0-2.3 1.1-4.3 2.6-5.8.2 1.6 1.1 2.6 2.2 2.8-.4-2.3.3-4.9.7-7Z"/>',
    '🧳': '<rect x="4" y="7" width="16" height="13" rx="2.4"/><path d="M9 7V5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2M4 12h16"/>',
    '🍌': '<path d="M12 3a9 9 0 1 0 0 18c1.5 0 2.5-1 2.5-2.2 0-.6-.2-1.1-.6-1.5-.4-.4-.6-.9-.6-1.5 0-1.2 1-2.3 2.3-2.3H17a4 4 0 0 0 4-4c0-3.6-4-6.5-9-6.5Z"/><circle cx="8" cy="10" r="1"/><circle cx="12" cy="7.5" r="1"/><circle cx="16" cy="10" r="1"/>',
    '💭': '<path d="M21 11.5a8.4 8.4 0 0 1-8.5 8.5c-1.5 0-2.9-.4-4.1-1L3 20.5l1.6-5.2A8.4 8.4 0 1 1 21 11.5Z"/>',
    '💬': '<path d="M21 11.5a8.4 8.4 0 0 1-8.5 8.5c-1.5 0-2.9-.4-4.1-1L3 20.5l1.6-5.2A8.4 8.4 0 1 1 21 11.5Z"/>',
    '🫳': '<path d="M18 11V6a1.5 1.5 0 0 0-3 0v4M15 10V4.5a1.5 1.5 0 0 0-3 0V10M12 10V5.5a1.5 1.5 0 0 0-3 0V12l-1.9-1.9a1.5 1.5 0 0 0-2.1 2.1l4.4 4.8A6 6 0 0 0 13.8 19H15a5 5 0 0 0 5-5v-3a1.5 1.5 0 0 0-3 0"/>',
    '➕': '<circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/>',
    '✂': '<circle cx="6" cy="6" r="2.6"/><circle cx="6" cy="18" r="2.6"/><path d="M20 4 8.2 15.8M14.5 14.5 20 20M8.2 8.2 12 12"/>',
    '♻': '<path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/>',
    '✅': '<circle cx="12" cy="12" r="9"/><path d="m8.5 12.3 2.4 2.4 4.8-5"/>',
    '❌': '<circle cx="12" cy="12" r="9"/><path d="m15 9-6 6M9 9l6 6"/>',
    '⚠': '<path d="m10.3 3.9-8.1 14a2 2 0 0 0 1.7 3h16.2a2 2 0 0 0 1.7-3l-8.1-14a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4.5M12 17h.01"/>',
    '🧹': '<path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/>',
    '🗑': '<path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/>',
    '🔄': '<path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/>',
    '📂': '<path d="M3 7.5a2 2 0 0 1 2-2h4.2l2 2.2H19a2 2 0 0 1 2 2v7.8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>',
    '💾': '<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2Z"/><path d="M17 21v-7H7v7M7 3v5h8"/>',
    '📤': '<path d="M12 15V3m0 0-4 4m4-4 4 4"/><path d="M4 15v3.5A2.5 2.5 0 0 0 6.5 21h11a2.5 2.5 0 0 0 2.5-2.5V15"/>',
    '📥': '<path d="M12 3v12m0 0-4-4m4 4 4-4"/><path d="M4 15v3.5A2.5 2.5 0 0 0 6.5 21h11a2.5 2.5 0 0 0 2.5-2.5V15"/>',
    '🔑': '<circle cx="8" cy="15" r="4"/><path d="m10.9 12.1 9.1-9.1M17 6l2.5 2.5M14.5 8.5 17 11"/>',
    '🛡': '<path d="M12 2.8 19.5 6v5.7c0 4.9-3.2 8.7-7.5 10.1-4.3-1.4-7.5-5.2-7.5-10.1V6L12 2.8Z"/>',
    '🛠': '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76Z"/>',
    '📡': '<path d="M4.9 19.1C1 15.2 1 8.8 4.9 4.9M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.5"/><circle cx="12" cy="12" r="2"/><path d="M16.2 7.8c2.3 2.3 2.3 6.1 0 8.5M19.1 4.9C23 8.8 23 15.2 19.1 19.1"/>',
    '📋': '<rect x="6" y="4.5" width="12" height="16" rx="2.2"/><path d="M9 4.5V3.4h6v1.1M9 10h6M9 14h4"/>',
    '🚀': '<path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09Z"/><path d="m12 15-3-3a22 22 0 0 1 3.8-9.4A12.9 12.9 0 0 1 21 3a12.9 12.9 0 0 1-.4 8.2A22 22 0 0 1 12 15Z"/>',
    '⚡': '<path d="M13 2 4 14h7l-1 8 9-12h-7l1-8z"/>',
    '⚙': '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M2 12h3M19 12h3M4.9 19.1 7 17M17 7l2.1-2.1"/>',
    '🔍': '<circle cx="11" cy="11" r="6.8"/><path d="m20 20-3.6-3.6"/>',
    '📌': '<path d="m15 4 5 5-3.5 2.2-.8 4.3L12 11.8 6.5 17.3M9.5 8.3l3.3-1.1L15 4"/>',
    '🔒': '<rect x="4.5" y="11" width="15" height="10" rx="2.2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
    '🔓': '<rect x="4.5" y="11" width="15" height="10" rx="2.2"/><path d="M8 11V7a4 4 0 0 1 7.6-1.7"/>',
    '💡': '<path d="M9 18h6M10 22h4"/><path d="M15.09 14c.18-.98.65-1.74 1.41-2.5A4.65 4.65 0 0 0 18 8 6 6 0 0 0 6 8c0 1 .23 2.23 1.5 3.5A4.61 4.61 0 0 1 8.91 14"/>',
    '📺': '<rect x="3" y="6.5" width="18" height="13" rx="2.4"/><path d="m8 2.8 4 3.7 4-3.7"/>',
    '📱': '<rect x="6" y="2.5" width="12" height="19" rx="2.6"/><path d="M10.5 18.2h3"/>',
    '🎵': '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
    '🌐': '<circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8M3.6 15h16.8"/><path d="M12 3a13.5 13.5 0 0 1 0 18M12 3a13.5 13.5 0 0 0 0 18"/>',
    '🪟': '<rect x="3" y="4" width="18" height="14" rx="2.4"/><path d="M3 8.5h18"/>',
    '🔗': '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
    '✨': '<path d="m12 3 1.9 4.8L18.8 9.7l-4.9 1.9L12 16.5l-1.9-4.9L5.2 9.7l4.9-1.9Z"/><path d="M18.5 16.5v3.5M16.8 18.2h3.5"/>',
    '📦': '<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Z"/><path d="m4 7.5 8 4.5 8-4.5M12 12v9"/>',
    '🔔': '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>',
    '🔕': '<path d="M8.7 3A6 6 0 0 1 18 8a21.3 21.3 0 0 0 .6 5M17 17H3s3-2 3-9a4.67 4.67 0 0 1 .3-1.7M10.3 21a1.94 1.94 0 0 0 3.4 0M2 2l20 20"/>',
    '⏳': '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    '⏰': '<circle cx="12" cy="13" r="7.5"/><path d="M12 9.5V13l2.4 1.5M5 4.5 3 6.5M19 4.5l2 2"/>',
    '⏸': '<rect x="6.5" y="5" width="4" height="14" rx="1"/><rect x="13.5" y="5" width="4" height="14" rx="1"/>',
    '⏹': '<rect x="6" y="6" width="12" height="12" rx="2"/>',
    '👗': '<path d="M9 4 7 8l3 3-3.5 9h11L14 11l3-3-2-4-3 1.5Z"/>',
    '🎨': '<path d="M12 3a9 9 0 1 0 0 18c1.5 0 2.5-1 2.5-2.2 0-.6-.2-1.1-.6-1.5-.4-.4-.6-.9-.6-1.5 0-1.2 1-2.3 2.3-2.3H17a4 4 0 0 0 4-4c0-3.6-4-6.5-9-6.5Z"/><circle cx="8" cy="10" r="1"/><circle cx="12" cy="7.5" r="1"/><circle cx="16" cy="10" r="1"/>',
    '👑': '<path d="m3 18 2-10 4.5 4L12 5l2.5 7 4.5-4 2 10H3Z"/>',
    '🐾': '<circle cx="11" cy="5.5" r="1.8"/><circle cx="16.5" cy="7.5" r="1.8"/><circle cx="6" cy="8.5" r="1.8"/><path d="M8 16.5c0-2.4 2-4.5 4.3-4.5s4.2 2.1 4.2 4.5c0 1.8-1.4 2.8-3 2.5-.8-.2-1.7-.2-2.5 0-1.6.3-3-.7-3-2.5Z"/>',
    '📷': '<path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3Z"/><circle cx="12" cy="13" r="3"/>',
    '⬜': '<rect x="4" y="4" width="16" height="16" rx="3"/>'
  };
  var STATUS_DOT_MAP = { '🟢': 'is-ok', '🟡': 'is-warn', '🔴': 'is-err', '⚪': 'is-idle', '⚫': 'is-idle' };
  var LEAD_TOKEN_RE = /^\s*(🟢|🟡|🔴|⚪|⚫|✅|❌|⚠|🧹|🗑|🔄|📂|💾|📤|📥|🔑|🛡|🛠|📡|📋|🚀|⚡|⚙|🔍|📌|🔒|🔓|💡|📺|📱|🎵|🌐|🪟|🔗|✨|📦|🔔|🔕|⏳|⏰|⏸|⏹|👗|🎨|👑|🐾|📷|💤|⬜)\uFE0F?\s*/u;
  var DYNAMIC_TARGET_SEL = 'button, .pill, .badge, .tag, .status-pill, .role-filter-head > span, .ob-check-item, summary, #obCheckAgyTitle, #obCheckMcpTitle, #obCheckWhitelistTitle, #petMasterEnableTitle, #dyLiveOverlayPill, .lg-callout-banner, .meta.ok, .meta.err, .mem-filter-pill';
  var EXEMPT_IDS = { statusText: 1, connectionAlert: 1, compMoodBadge: 1, petMcpInlineEmotion: 1, v2OpNextEventBadge: 1, v2OpRecentEventTrail: 1 };

  function isExemptFromMonochrome(el) {
    if (!el || !el.classList) return true;
    if (el.id && EXEMPT_IDS[el.id]) return true;
    if (el.dataset && (el.dataset.compPreset || el.dataset.mcpPose || el.dataset.keepEmoji)) return true;
    if (el.classList.contains('mem-clarity-pill')) return true;
    if (typeof el.closest === 'function' && el.closest('.live-turn-card, #v2OpRecentEventTrail')) return true;
    return false;
  }

  function isGoogleVariantMode() {
    var tv = (document.documentElement && document.documentElement.dataset && document.documentElement.dataset.themeVariant) || '';
    return String(tv).indexOf('google-') === 0;
  }

  function normalizeElementLeadingGlyph(el) {
    if (!el || isGoogleVariantMode() || isExemptFromMonochrome(el)) return false;
    if (el.querySelector && el.querySelector('.lg-sf-ico, .lg-status-dot')) return false;
    var first = el.firstChild || null;
    if (!first || first.nodeType !== 3) {
      if (el.children && el.children.length > 0) return false;
      var rawTxt = typeof el.textContent === 'string' ? el.textContent : '';
      var mTxt = LEAD_TOKEN_RE.exec(rawTxt);
      if (!mTxt || !el.appendChild || typeof document.createElement !== 'function') return false;
      var tok0 = mTxt[1];
      var rest0 = rawTxt.slice(mTxt[0].length);
      if (!rest0) return false;
      el.textContent = rest0;
      if (STATUS_DOT_MAP[tok0]) {
        var dot0 = document.createElement('span');
        dot0.className = 'lg-status-dot ' + STATUS_DOT_MAP[tok0];
        if (dot0.setAttribute) dot0.setAttribute('aria-hidden', 'true');
        if (typeof el.prepend === 'function') el.prepend(dot0);
        else el.appendChild(dot0);
        return true;
      } else if (SF_DYNAMIC_PATHS[tok0]) {
        var svg0 = typeof document.createElementNS === 'function'
          ? document.createElementNS('http://www.w3.org/2000/svg', 'svg')
          : document.createElement('svg');
        if (svg0.setAttribute) {
          svg0.setAttribute('class', 'lg-sf-ico');
          svg0.setAttribute('viewBox', '0 0 24 24');
          svg0.setAttribute('aria-hidden', 'true');
          svg0.setAttribute('fill', 'none');
          svg0.setAttribute('stroke', 'currentColor');
          svg0.setAttribute('stroke-width', '1.8');
          svg0.setAttribute('stroke-linecap', 'round');
          svg0.setAttribute('stroke-linejoin', 'round');
        }
        if (svg0.classList && typeof svg0.classList.add === 'function') {
          svg0.classList.add('lg-sf-ico');
        } else if (typeof svg0.className === 'string') {
          svg0.className = 'lg-sf-ico';
        }
        svg0.innerHTML = SF_DYNAMIC_PATHS[tok0];
        if (typeof el.prepend === 'function') el.prepend(svg0);
        else el.appendChild(svg0);
        return true;
      }
      return false;
    }
    if (typeof first.nodeValue !== 'string') return false;
    var m = LEAD_TOKEN_RE.exec(first.nodeValue);
    if (!m) return false;
    var tok = m[1];
    var rest = first.nodeValue.slice(m[0].length);
    if (!rest && (!el.childNodes || el.childNodes.length <= 1)) return false;
    first.nodeValue = rest;
    if (STATUS_DOT_MAP[tok]) {
      var dot = document.createElement('span');
      dot.className = 'lg-status-dot ' + STATUS_DOT_MAP[tok];
      dot.setAttribute('aria-hidden', 'true');
      el.insertBefore(dot, first);
      return true;
    }
    var svgPath = SF_DYNAMIC_PATHS[tok];
    if (!svgPath) return false;
    var tmp = document.createElement('span');
    tmp.innerHTML = '<svg class="lg-sf-ico" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + svgPath + '</svg>';
    if (tmp.firstChild) el.insertBefore(tmp.firstChild, first);
    return true;
  }

  function normalizeSubtreeMonochromeIcons(root) {
    if (!root || isGoogleVariantMode()) return 0;
    var count = 0;
    if (root.matches && root.matches(DYNAMIC_TARGET_SEL)) {
      if (normalizeElementLeadingGlyph(root)) count += 1;
    }
    if (typeof root.querySelectorAll === 'function') {
      var list = root.querySelectorAll(DYNAMIC_TARGET_SEL);
      for (var i = 0; i < list.length; i++) {
        if (normalizeElementLeadingGlyph(list[i])) count += 1;
      }
    }
    return count;
  }

  if (typeof MutationObserver === 'function' && document.body) {
    var pendingMonoRoots = new Set();
    var monoRaf = 0;
    var flushMono = function () {
      monoRaf = 0;
      if (isGoogleVariantMode()) { pendingMonoRoots.clear(); return; }
      pendingMonoRoots.forEach(function (n) { normalizeSubtreeMonochromeIcons(n); });
      pendingMonoRoots.clear();
    };
    var monoObs = new MutationObserver(function (records) {
      if (isGoogleVariantMode()) return;
      for (var r = 0; r < records.length; r++) {
        var t = records[r].target;
        if (!t) continue;
        var el = t.nodeType === 1 ? t : t.parentElement;
        if (!el) continue;
        // 液态滑块 thumb / 折射透镜 / 悬停胶囊的高频 DOM 更新绝不触发下一帧全子树图标扫描
        if (el.classList && (
          el.classList.contains('lg-droplet-lens') ||
          el.classList.contains('lg-droplet-scene') ||
          el.classList.contains('lg-seg-thumb') ||
          el.classList.contains('ms-lg-thumb') ||
          el.classList.contains('lg-nav-thumb') ||
          el.classList.contains('lg-capsule-hover')
        )) continue;
        if (el.closest && el.closest('.lg-droplet-lens, .lg-seg-thumb, .ms-lg-thumb, .lg-nav-thumb')) continue;
        pendingMonoRoots.add(el);
      }
      if (pendingMonoRoots.size && !monoRaf && typeof requestAnimationFrame === 'function') {
        monoRaf = requestAnimationFrame(flushMono);
      }
    });
    monoObs.observe(document.body, { childList: true, characterData: true, subtree: true });
    normalizeSubtreeMonochromeIcons(document.body);
  }

  window.__lgMonochromeIcons = {
    normalizeElement: normalizeElementLeadingGlyph,
    normalizeSubtree: normalizeSubtreeMonochromeIcons,
    paths: SF_DYNAMIC_PATHS
  };

  // 7) v3.5.0-beta.45: macOS 原生快捷键符号自适应与普通偏好即时自动落盘引擎
  function detectApplePlatform() {
    var nav = (typeof navigator !== "undefined" && navigator) ? navigator : {};
    var plat = String(nav.platform || nav.userAgent || "");
    return /Mac|iPhone|iPod|iPad/i.test(plat);
  }

  function applyPlatformShortcutGlyphs(forceMac) {
    var isMac = typeof forceMac === "boolean" ? forceMac : detectApplePlatform();
    if (typeof document.querySelectorAll === "function") {
      var kbds = document.querySelectorAll(".topbar kbd, .topbar span, .search-kbd, #searchKbdHint");
      for (var i = 0; i < kbds.length; i++) {
        var k = kbds[i];
        if (k && k.children && k.children.length > 0) continue;
        var txt = String((k && k.textContent) || "").trim();
        if (/^(?:Ctrl\s*\+?\s*K|⌘\s*K)$/i.test(txt)) {
          k.textContent = isMac ? "⌘K" : "Ctrl K";
        }
      }
    }
    var searchInp = document.getElementById("consoleSearch");
    if (searchInp && typeof searchInp.placeholder === "string") {
      searchInp.placeholder = isMac
        ? searchInp.placeholder.replace(/Ctrl\s*\+?\s*K/gi, "⌘K")
        : searchInp.placeholder.replace(/⌘\s*K/g, "Ctrl K");
    }
    var petSc = document.getElementById("petShortcutBadge");
    if (petSc && typeof petSc.textContent === "string") {
      var rawSc = petSc.textContent;
      if (/Ctrl\+Alt\+H|⌃⌥H/i.test(rawSc)) {
        petSc.textContent = isMac ? "⌃⌥H" : "Ctrl+Alt+H";
      }
    }
    return isMac;
  }
  applyPlatformShortcutGlyphs();

  // 普通偏好分区「拨动即自动防抖落盘（Instant Auto-Apply v2 · 18 分区全覆盖与精准路由）」
  var AUTO_SAVE_SECTIONS = [
    { sectionId: "section-security", saveBtnIds: ["secSave"] },
    { sectionId: "section-desktop-pet", saveBtnIds: ["petSaveConfigBtn"], textChangeIds: ["petCustomNameInput"] },
    { sectionId: "section-companion-state", saveBtnIds: ["compSaveCfgBtn", "agySchSaveCfgBtn"] },
    { sectionId: "section-group-styles", saveBtnIds: ["gsSaveCfgBtn"], allowIds: ["gsEnabled"] },
    { sectionId: "section-sticker-ops", saveBtnIds: ["kaomojiSaveBtn"], allowPrefix: "kaomoji" },
    { sectionId: "section-shared-memory", saveBtnIds: ["smSaveCfgBtn"], allowIds: ["smEnabled", "smInjectOwner", "smInjectGroup", "smAllowCatWrite"] },
    { sectionId: "section-sqlite-memory", saveBtnIds: ["affCfgSaveBtn"], allowPrefix: "affCfg" },
    { sectionId: "section-social-v2", saveBtnIds: ["v2ConfigSaveTop", "v2ConfigSave", "cgSaveBtn"] },
    { sectionId: "section-v2-factcheck", saveBtnIds: ["v2FcSaveBtn"] },
    { sectionId: "section-v2-trpg", saveBtnIds: ["v2TrpgSaveBtn"] },
    { sectionId: "section-v2-tabletop", saveBtnIds: ["v2TabletopSaveBtn"] },
    { sectionId: "section-v2-qzone", saveBtnIds: ["qzSaveConfigBtn"] },
    { sectionId: "section-slang", saveBtnIds: ["slangConfigSave"], allowIds: ["slangEnabled", "slangAutoExtract", "slangAutoResearch", "slangAutoConfirm", "slangOnlineLookup"] },
    { sectionId: "section-remote-task", saveBtnIds: ["rtSaveBtn"], denyIds: ["rtEnabled"] },
    { sectionId: "section-join-requests", saveBtnIds: ["jrSaveBtn"], denyPrefix: "jrFilter" },
    { sectionId: "section-bot-permissions", saveBtnIds: ["permSaveBtn"], denyPrefix: "permGroup" },
    { sectionId: "section-bili-config", saveBtnIds: ["biliSaveConfigBtn"] },
    { sectionId: "section-bili-roam", saveBtnIds: ["biliSaveRoamBtn"], denyIds: ["biliRoamTargetPicker"] },
    { sectionId: "section-douyin-config", saveBtnIds: ["dySaveCfgBtn"] },
    { sectionId: "section-ncm-config", saveBtnIds: ["ncmSaveCfgBtn"] }
  ];
  var autoSaveTimers = new Map();

  function resolveAutoSaveButtonId(spec, targetEl) {
    var cid = String((targetEl && targetEl.id) || "");
    if (spec.allowIds && spec.allowIds.indexOf(cid) < 0) return "";
    if (spec.denyIds && spec.denyIds.indexOf(cid) >= 0) return "";
    if (spec.allowPrefix && cid.indexOf(spec.allowPrefix) !== 0) return "";
    if (spec.denyPrefix && cid.indexOf(spec.denyPrefix) === 0) return "";

    if (spec.sectionId === "section-companion-state") {
      return cid.indexOf("comp") === 0 ? "compSaveCfgBtn" : "agySchSaveCfgBtn";
    }
    if (spec.sectionId === "section-social-v2") {
      if (cid.indexOf("cg") === 0) return "cgSaveBtn";
      return document.getElementById("v2ConfigSaveTop") ? "v2ConfigSaveTop" : "v2ConfigSave";
    }
    for (var i = 0; i < spec.saveBtnIds.length; i++) {
      if (document.getElementById(spec.saveBtnIds[i])) return spec.saveBtnIds[i];
    }
    return spec.saveBtnIds[0] || "";
  }

  function scheduleSectionAutoSave(sectionId, saveBtnId, delayMs) {
    if (!saveBtnId) return false;
    var btn = document.getElementById(saveBtnId);
    if (!btn || btn.disabled) return false;
    var setTimer = (typeof window !== "undefined" && typeof window.__lgSetTimeout === "function")
      ? window.__lgSetTimeout
      : setTimeout;
    var clearTimer = (typeof window !== "undefined" && typeof window.__lgClearTimeout === "function")
      ? window.__lgClearTimeout
      : clearTimeout;
    var prev = autoSaveTimers.get(saveBtnId);
    if (prev) clearTimer(prev);
    var wait = typeof delayMs === "number" ? delayMs : 320;
    var timer = setTimer(function () {
      autoSaveTimers.delete(saveBtnId);
      var liveBtn = document.getElementById(saveBtnId);
      if (liveBtn && !liveBtn.disabled && typeof liveBtn.click === "function") {
        window.__lgSilentAutoSaveCtx = { sectionId: sectionId, saveBtnId: saveBtnId, expiresAt: Date.now() + 2200 };
        liveBtn.click();
        if (window.__lgAppleMotion && typeof window.__lgAppleMotion.showAutoSaveWhisper === "function") {
          window.__lgAppleMotion.showAutoSaveWhisper(sectionId);
        }
      }
    }, wait);
    autoSaveTimers.set(saveBtnId, timer);
    return true;
  }

  for (var si = 0; si < AUTO_SAVE_SECTIONS.length; si++) {
    (function (spec) {
      var sec = document.getElementById(spec.sectionId);
      for (var bi = 0; bi < spec.saveBtnIds.length; bi++) {
        var sBtn = document.getElementById(spec.saveBtnIds[bi]);
        if (sBtn && sBtn.classList) sBtn.classList.add("is-lg-autosave-managed");
      }
      if (!sec || typeof sec.addEventListener !== "function") return;
      sec.addEventListener("change", function (ev) {
        if (ev && ev.__v2AutoSaveHandled) return;
        var t = ev && ev.target;
        if (!t || !t.tagName) return;
        var tag = String(t.tagName).toUpperCase();
        var type = String(t.type || "").toLowerCase();
        var isTrackedText = tag === "INPUT" && type === "text" && spec.textChangeIds && spec.textChangeIds.indexOf(String(t.id || "")) >= 0;
        if (tag === "SELECT" || isTrackedText || (tag === "INPUT" && (type === "checkbox" || type === "range"))) {
          if (t.dataset && t.dataset.noAutosave === "1") return;
          var targetBtnId = resolveAutoSaveButtonId(spec, t);
          if (targetBtnId) scheduleSectionAutoSave(spec.sectionId, targetBtnId, 320);
        }
      });
    })(AUTO_SAVE_SECTIONS[si]);
  }

  window.__lgAppleHig = {
    applyPlatformShortcutGlyphs: applyPlatformShortcutGlyphs,
    scheduleSectionAutoSave: scheduleSectionAutoSave,
    resolveAutoSaveButtonId: resolveAutoSaveButtonId,
    autoSaveSections: AUTO_SAVE_SECTIONS
  };

  // 8) v3.5.0-beta.48: 五项苹果流体动效控制器
  var whisperTimers = new Map();

  function showAutoSaveWhisper(sectionId) {
    if (!sectionId) return false;
    var sec = document.getElementById(sectionId);
    if (!sec || typeof sec.querySelector !== "function") return false;
    var host = sec.querySelector("h2, h3, .card-head-unified h2, summary") || sec;
    var badge = sec.querySelector(".lg-autosave-whisper");
    if (!badge && typeof document.createElement === "function") {
      badge = document.createElement("span");
      badge.className = "lg-autosave-whisper";
      badge.setAttribute("role", "status");
      badge.setAttribute("aria-live", "polite");
      badge.innerHTML = '<svg class="lg-sf-ico" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.2 4.2L19 7"/></svg><span>已保存</span>';
      if (host && typeof host.appendChild === "function") {
        host.appendChild(badge);
      }
    }
    if (!badge) return false;
    if (badge.classList) badge.classList.remove("is-fading");

    var prev = whisperTimers.get(sectionId);
    var setTimer = (typeof window !== "undefined" && typeof window.__lgSetTimeout === "function") ? window.__lgSetTimeout : setTimeout;
    var clearTimer = (typeof window !== "undefined" && typeof window.__lgClearTimeout === "function") ? window.__lgClearTimeout : clearTimeout;
    if (prev) {
      if (prev.fadeId) clearTimer(prev.fadeId);
      if (prev.removeId) clearTimer(prev.removeId);
    }
    var fadeId = setTimer(function () {
      if (badge && badge.classList) badge.classList.add("is-fading");
    }, 1050);
    var removeId = setTimer(function () {
      whisperTimers.delete(sectionId);
      if (badge && badge.parentNode && typeof badge.parentNode.removeChild === "function") {
        badge.parentNode.removeChild(badge);
      }
    }, 1280);
    whisperTimers.set(sectionId, { fadeId: fadeId, removeId: removeId });
    return true;
  }

  function runThemeViewTransition(mutatorFn) {
    if (typeof mutatorFn !== "function") return false;
    var rootEl = document.documentElement;
    var reduced = Boolean(rootEl && rootEl.classList && rootEl.classList.contains("spring-reduced-motion"));
    var vtFn = (!reduced && typeof document.startViewTransition === "function")
      ? document.startViewTransition.bind(document)
      : null;
    if (!vtFn) {
      mutatorFn();
      return false;
    }
    if (rootEl && rootEl.classList) rootEl.classList.add("is-lg-view-transition");
    var cleanUp = function () {
      if (rootEl && rootEl.classList) rootEl.classList.remove("is-lg-view-transition");
    };
    try {
      var vt = vtFn(function () {
        mutatorFn();
      });
      if (vt && vt.finished && typeof vt.finished.then === "function") {
        vt.finished.then(cleanUp, cleanUp);
      } else {
        setTimeout(cleanUp, 180);
      }
      return true;
    } catch (_) {
      cleanUp();
      mutatorFn();
      return false;
    }
  }

  if (typeof document.addEventListener === "function") {
    document.addEventListener("click", function (ev) {
      if (!ev || !ev.isTrusted || ev.__lgVtWrapped) return;
      if (typeof document.startViewTransition !== "function") return;
      var t = ev.target && typeof ev.target.closest === "function"
        ? ev.target.closest("#themeToggle, #bgModeLight, #bgModeDark, [data-bg-variant], [data-lg-preset]")
        : null;
      if (!t) return;
      var rootEl = document.documentElement;
      if (rootEl && rootEl.classList && rootEl.classList.contains("spring-reduced-motion")) return;
      ev.stopImmediatePropagation();
      ev.preventDefault();
      runThemeViewTransition(function () {
        if (typeof MouseEvent === "function" && typeof t.dispatchEvent === "function") {
          var synth = new MouseEvent("click", { bubbles: true, cancelable: true, view: window });
          synth.__lgVtWrapped = true;
          t.dispatchEvent(synth);
        } else if (typeof t.click === "function") {
          t.click();
        }
      });
    }, true);
  }

  var activePageEnterTimer = null;
  var lastEnteredPrimaryPage = "";

  function triggerPrimaryPageFocalEntrance(pageKey) {
    if (isGoogleVariantMode() || !pageKey || pageKey === lastEnteredPrimaryPage) return 0;
    var rootEl = document.documentElement;
    if (rootEl && rootEl.classList && rootEl.classList.contains("spring-reduced-motion")) return 0;
    lastEnteredPrimaryPage = String(pageKey);

    var setTimer = (typeof window !== "undefined" && typeof window.__lgSetTimeout === "function") ? window.__lgSetTimeout : setTimeout;
    var clearTimer = (typeof window !== "undefined" && typeof window.__lgClearTimeout === "function") ? window.__lgClearTimeout : clearTimeout;
    if (activePageEnterTimer) {
      clearTimer(activePageEnterTimer);
      activePageEnterTimer = null;
    }
    if (typeof document.querySelectorAll !== "function") return 0;
    var prevNodes = document.querySelectorAll(".is-lg-page-entering");
    for (var p = 0; p < prevNodes.length; p++) {
      if (prevNodes[p].classList) prevNodes[p].classList.remove("is-lg-page-entering");
    }

    var allCards = document.querySelectorAll('section, .card, [data-page]');
    var cards = [];
    for (var ci = 0; ci < allCards.length; ci++) {
      var cand = allCards[ci];
      var dp = (cand && cand.dataset && cand.dataset.page) || (cand && typeof cand.getAttribute === "function" && cand.getAttribute("data-page")) || "";
      if (dp === pageKey) cards.push(cand);
    }
    var count = 0;
    for (var i = 0; i < cards.length; i++) {
      var c = cards[i];
      if (!c || c.hidden) continue;
      if (c.classList && !c.classList.contains("is-stagger-pop")) {
        c.classList.add("is-lg-page-entering");
        count += 1;
      }
    }
    if (count > 0) {
      activePageEnterTimer = setTimer(function () {
        activePageEnterTimer = null;
        var liveNodes = document.querySelectorAll(".is-lg-page-entering");
        for (var j = 0; j < liveNodes.length; j++) {
          if (liveNodes[j].classList) liveNodes[j].classList.remove("is-lg-page-entering");
        }
      }, 150);
    }
    return count;
  }

  if (typeof document.addEventListener === "function") {
    if (typeof document.querySelector === "function") {
      var initNav = document.querySelector(".sidebar [data-view].active, .nav-item[data-view].active, .sidebar [data-page].active, .nav-item[data-page].active");
      var initPage = initNav && initNav.dataset ? (initNav.dataset.view || initNav.dataset.page || "") : "";
      if (initPage) {
        lastEnteredPrimaryPage = initPage;
      }
    }
    document.addEventListener("click", function (ev) {
      var navBtn = ev && ev.target && typeof ev.target.closest === "function"
        ? ev.target.closest(".sidebar [data-view], .nav-item[data-view], .sidebar [data-page], .nav-item[data-page]")
        : null;
      var targetPage = navBtn && navBtn.dataset ? (navBtn.dataset.view || navBtn.dataset.page || "") : "";
      if (!targetPage || targetPage === lastEnteredPrimaryPage) return;
      Promise.resolve().then(function () {
        triggerPrimaryPageFocalEntrance(targetPage);
      });
    });
  }

  window.__lgAppleMotion = {
    showAutoSaveWhisper: showAutoSaveWhisper,
    runThemeViewTransition: runThemeViewTransition,
    triggerPrimaryPageFocalEntrance: triggerPrimaryPageFocalEntrance
  };
})();
