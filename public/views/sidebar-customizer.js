// 左侧功能栏全项自定义管理器 (public/views/sidebar-customizer.js)
// 支持全部 15 个内置功能项及已安装扩展插件自由选择「显示 / 仅隐藏 / 关闭并隐藏」，含极简纯聊预设与隐藏页顶部快捷恢复条。
(function initSidebarCustomizer() {
  'use strict';

  var logic = globalThis.SidebarNavLogic;
  if (!logic) return;

  function getPrefsApi() {
    return window.__catSidebarPrefs || null;
  }

  function escHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function collectAllManageableItems() {
    var builtinMap = Object.create(null);
    (logic.BUILTIN_SIDEBAR_ITEMS || []).forEach(function (item) {
      builtinMap[item.id] = item;
    });

    var items = [];
    var seen = Object.create(null);
    var navEl = document.getElementById('mainNav');
    if (navEl) {
      Array.from(navEl.querySelectorAll('.nav-module-group[data-nav-module]')).forEach(function (groupEl) {
        var modId = groupEl.dataset.navModule || 'daily';
        var listEl = groupEl.querySelector('.nav-module-items');
        if (!listEl) return;
        Array.from(listEl.children).forEach(function (btn) {
          if (!btn || !btn.classList || !btn.classList.contains('nav-item')) return;
          if (btn.dataset.sidebarBaseHidden === '1' || (btn.style && btn.style.display === 'none' && btn.dataset.sidebarFolded !== '1' && btn.dataset.sidebarUserHidden !== '1')) {
            return;
          }
          var vid = String(btn.dataset.view || '').trim();
          if (!vid || seen[vid]) return;
          seen[vid] = true;
          var meta = builtinMap[vid];
          var isPlugin = vid.indexOf('ext:') === 0 || btn.dataset.pluginCapsule === '1';
          var rawLabel = meta ? meta.label : '';
          if (!rawLabel) {
            var clone = btn.cloneNode(true);
            Array.from(clone.querySelectorAll('.nav-icon, .nav-count, .nav-note, .nav-drag-handle')).forEach(function (n) {
              if (n.parentNode) n.parentNode.removeChild(n);
            });
            rawLabel = String(clone.textContent || vid).trim();
          }
          items.push({
            id: vid,
            label: rawLabel || vid,
            module: meta ? meta.module : modId,
            isPlugin: isPlugin,
            featureKey: meta ? (meta.featureKey || '') : '',
            featureHint: meta ? (meta.featureHint || '') : (isPlugin ? '插件扩展页面' : ''),
          });
        });
      });
    }

    // Include hidden plugins sitting in #navHiddenPluginsList
    var hiddenPluginsList = document.getElementById('navHiddenPluginsList');
    if (hiddenPluginsList) {
      Array.from(hiddenPluginsList.querySelectorAll('.nav-item[data-view]')).forEach(function (btn) {
        var vid = String(btn.dataset.view || '').trim();
        if (!vid || seen[vid]) return;
        seen[vid] = true;
        var clone = btn.cloneNode(true);
        Array.from(clone.querySelectorAll('.nav-icon, .nav-count, .nav-note')).forEach(function (n) {
          if (n.parentNode) n.parentNode.removeChild(n);
        });
        items.push({
          id: vid,
          label: String(clone.textContent || vid).trim() || vid,
          module: logic.resolveDrawerModuleForView(vid, {}),
          isPlugin: true,
          featureKey: '',
          featureHint: '已安装插件页面',
        });
      });
    }

    if (!items.length) {
      (logic.BUILTIN_SIDEBAR_ITEMS || []).forEach(function (m) {
        items.push({
          id: m.id,
          label: m.label,
          module: m.module,
          isPlugin: false,
          featureKey: m.featureKey || '',
          featureHint: m.featureHint || '',
        });
      });
    }
    return items;
  }

  function ensureSidebarFooterButton() {
    var sidebarEl = document.querySelector('.sidebar');
    var monitorEl = document.getElementById('sidebarServiceMonitor');
    if (!sidebarEl || !monitorEl) return null;
    var existing = document.getElementById('sidebarCustomizeBar');
    if (existing) return existing;

    var bar = document.createElement('div');
    bar.id = 'sidebarCustomizeBar';
    bar.className = 'sbc-footer-bar';
    bar.innerHTML =
      '<button type="button" class="sbc-trigger-btn" id="openSidebarCustomizerBtn" title="自由隐藏或关闭左侧任意功能项">' +
        '<span class="sbc-trigger-left">' +
          '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg>' +
          '<span>自定义侧栏</span>' +
        '</span>' +
        '<span class="sbc-hidden-pill" id="sbcHiddenCountPill" hidden>已藏 0</span>' +
      '</button>';
    sidebarEl.insertBefore(bar, monitorEl);
    var btn = document.getElementById('openSidebarCustomizerBtn');
    if (btn) btn.addEventListener('click', openCustomizerModal);

    // 同步在右上角「外观控制中心」侧栏模式卡片旁挂一个快捷入口
    var ccTile = document.getElementById('ccSidebarModeTile');
    if (ccTile && !document.getElementById('ccOpenSidebarCustomizerBtn')) {
      var qBtn = document.createElement('button');
      qBtn.type = 'button';
      qBtn.id = 'ccOpenSidebarCustomizerBtn';
      qBtn.className = 'cc-quick-btn';
      qBtn.title = '自定义显示、隐藏或关闭左侧功能栏项目';
      qBtn.innerHTML =
        '<svg class="lg-sf-ico" viewBox="0 0 24 24" aria-hidden="true" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg>' +
        '<span>显隐</span>';
      qBtn.addEventListener('click', function () {
        var pop = document.getElementById('bgSettingsPopover');
        if (pop) pop.hidden = true;
        openCustomizerModal();
      });
      ccTile.appendChild(qBtn);
    }

    return bar;
  }

  function ensureHiddenPageRestoreBanner() {
    var mainEl = document.getElementById('mainContent');
    if (!mainEl) return null;
    var bar = document.getElementById('sbcHiddenPageBanner');
    if (bar) return bar;
    bar = document.createElement('div');
    bar.id = 'sbcHiddenPageBanner';
    bar.className = 'sbc-hidden-page-banner';
    bar.hidden = true;
    bar.innerHTML =
      '<span id="sbcHiddenPageBannerText">当前功能页已在左侧栏隐藏</span>' +
      '<div class="sbc-banner-actions">' +
        '<button type="button" class="small primary" id="sbcRestoreCurrentViewBtn">恢复侧栏显示</button>' +
        '<button type="button" class="small" id="sbcManageFromBannerBtn">管理侧栏</button>' +
      '</div>';
    var heading = mainEl.querySelector('.page-heading');
    if (heading && heading.nextSibling) {
      mainEl.insertBefore(bar, heading.nextSibling);
    } else {
      mainEl.insertBefore(bar, mainEl.firstChild);
    }
    document.getElementById('sbcRestoreCurrentViewBtn')?.addEventListener('click', function () {
      var prefsApi = getPrefsApi();
      if (!prefsApi) return;
      var snap = prefsApi.get();
      var active = prefsApi.getActiveView();
      if (!active) return;
      var nextHidden = (snap.hiddenViews || []).filter(function (id) { return id !== active; });
      var nextDisabled = (snap.disabledFeatures || []).filter(function (id) { return id !== active; });
      var item = (logic.BUILTIN_SIDEBAR_ITEMS || []).find(function (x) { return x.id === active; });
      var toggles = {};
      if (item && item.featureKey && (snap.disabledFeatures || []).indexOf(active) !== -1) {
        toggles[item.featureKey] = true;
      }
      prefsApi.setHiddenAndDisabled(nextHidden, nextDisabled, toggles);
      if (typeof showConsoleToast === 'function') showConsoleToast('✅ 已恢复在左侧功能栏显示');
    });
    document.getElementById('sbcManageFromBannerBtn')?.addEventListener('click', openCustomizerModal);
    return bar;
  }

  function syncSidebarCustomizerBadges() {
    ensureSidebarFooterButton();
    var banner = ensureHiddenPageRestoreBanner();
    var prefsApi = getPrefsApi();
    if (!prefsApi) return;
    var snap = prefsApi.get();
    var hiddenViews = Array.isArray(snap.hiddenViews) ? snap.hiddenViews : [];
    var hiddenPlugins = Array.isArray(snap.hiddenPlugins) ? snap.hiddenPlugins : [];
    var totalHidden = hiddenViews.length + hiddenPlugins.length;
    var pill = document.getElementById('sbcHiddenCountPill');
    if (pill) {
      pill.hidden = totalHidden === 0;
      pill.textContent = '已藏 ' + totalHidden;
    }
    if (banner) {
      var active = prefsApi.getActiveView();
      var isHiddenActive = Boolean(active && hiddenViews.indexOf(active) !== -1);
      banner.hidden = !isHiddenActive;
    }
  }

  function ensureModalDom() {
    var modal = document.getElementById('sidebarCustomizerModal');
    if (modal) return modal;
    modal = document.createElement('div');
    modal.id = 'sidebarCustomizerModal';
    modal.className = 'sbc-modal-backdrop';
    modal.hidden = true;
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-label', '自定义左侧功能栏');
    modal.innerHTML =
      '<div class="sbc-modal-card">' +
        '<div class="sbc-modal-head">' +
          '<div>' +
            '<h3 class="u-m-0">自定义左侧功能栏</h3>' +
            '<div class="meta">全部功能项均可自由隐藏（至少保留 1 项可见）；带后台轮询的模块还支持一键「关闭并隐藏」。</div>' +
          '</div>' +
          '<button type="button" class="icon-button" id="sbcCloseBtn" aria-label="关闭"><svg class="lg-sf-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"/></svg></button>' +
        '</div>' +
        '<div class="sbc-preset-bar">' +
          '<div class="sbc-preset-btns">' +
            '<button type="button" class="small" id="sbcPresetMinimalBtn">✨ 极简纯聊预设（仅留 6 项核心）</button>' +
            '<button type="button" class="small" id="sbcPresetShowAllBtn">全部恢复显示</button>' +
          '</div>' +
          '<span class="meta" id="sbcSummaryMeta">可见 0 / 0 项</span>' +
        '</div>' +
        '<div class="sbc-modal-body" id="sbcModuleListWrap"></div>' +
      '</div>';
    document.body.appendChild(modal);

    modal.addEventListener('click', function (ev) {
      if (ev.target === modal) closeCustomizerModal();
    });
    document.getElementById('sbcCloseBtn')?.addEventListener('click', closeCustomizerModal);
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && !modal.hidden) closeCustomizerModal();
    });

    document.getElementById('sbcPresetMinimalBtn')?.addEventListener('click', function () {
      var prefsApi = getPrefsApi();
      if (!prefsApi) return;
      var items = collectAllManageableItems();
      var keepSet = new Set(logic.MINIMAL_SIDEBAR_VISIBLE_VIEWS || ['overview', 'live', 'persona', 'memory', 'onboarding', 'sessions']);
      var nextHidden = items
        .filter(function (it) { return !keepSet.has(it.id); })
        .map(function (it) { return it.id; });
      var snap = prefsApi.get();
      prefsApi.setHiddenAndDisabled(nextHidden, snap.disabledFeatures || [], null);
      renderModalItems();
      if (typeof showConsoleToast === 'function') showConsoleToast('✨ 已切换为极简纯聊侧栏（已隐藏项后台设置保持不变）');
    });

    document.getElementById('sbcPresetShowAllBtn')?.addEventListener('click', function () {
      var prefsApi = getPrefsApi();
      if (!prefsApi) return;
      var snap = prefsApi.get();
      var prevDisabled = Array.isArray(snap.disabledFeatures) ? snap.disabledFeatures : [];
      var toggles = {};
      (logic.BUILTIN_SIDEBAR_ITEMS || []).forEach(function (it) {
        if (it.featureKey && prevDisabled.indexOf(it.id) !== -1) {
          toggles[it.featureKey] = true;
        }
      });
      if (typeof window.writeHiddenPluginIds === 'function') {
        try { window.writeHiddenPluginIds([]); } catch (_) {}
      }
      prefsApi.setHiddenAndDisabled([], [], toggles);
      renderModalItems();
      if (typeof showConsoleToast === 'function') showConsoleToast('✅ 已恢复显示全部左侧功能栏项目');
    });

    return modal;
  }

  function applySingleItemMode(item, targetMode) {
    var prefsApi = getPrefsApi();
    if (!prefsApi) return;
    var snap = prefsApi.get();
    var allItems = collectAllManageableItems();
    var allIds = allItems.map(function (x) { return x.id; });
    var hiddenSet = new Set(snap.hiddenViews || []);
    var disabledSet = new Set(snap.disabledFeatures || []);
    var toggles = {};

    if (targetMode === 'show') {
      hiddenSet.delete(item.id);
      if (disabledSet.has(item.id)) {
        disabledSet.delete(item.id);
        if (item.featureKey) toggles[item.featureKey] = true;
      }
    } else if (targetMode === 'hide') {
      var visibleLeft = allIds.filter(function (id) { return id !== item.id && !hiddenSet.has(id); });
      if (visibleLeft.length === 0) {
        if (typeof showConsoleToast === 'function') {
          showConsoleToast('⚠️ 至少需要保留 1 个可见功能页，请先显示其他项再隐藏此项');
        }
        return;
      }
      hiddenSet.add(item.id);
      if (disabledSet.has(item.id)) {
        disabledSet.delete(item.id);
        if (item.featureKey) toggles[item.featureKey] = true;
      }
    } else if (targetMode === 'disable') {
      var visibleLeft2 = allIds.filter(function (id) { return id !== item.id && !hiddenSet.has(id); });
      if (visibleLeft2.length === 0) {
        if (typeof showConsoleToast === 'function') {
          showConsoleToast('⚠️ 至少需要保留 1 个可见功能页');
        }
        return;
      }
      hiddenSet.add(item.id);
      disabledSet.add(item.id);
      if (item.featureKey) toggles[item.featureKey] = false;
    }

    prefsApi.setHiddenAndDisabled(Array.from(hiddenSet), Array.from(disabledSet), toggles);
    renderModalItems();
  }

  function renderModalItems() {
    var wrap = document.getElementById('sbcModuleListWrap');
    var summaryEl = document.getElementById('sbcSummaryMeta');
    var prefsApi = getPrefsApi();
    if (!wrap || !prefsApi) return;

    var snap = prefsApi.get();
    var hiddenSet = new Set(snap.hiddenViews || []);
    var disabledSet = new Set(snap.disabledFeatures || []);
    var items = collectAllManageableItems();
    var visibleCount = items.filter(function (it) { return !hiddenSet.has(it.id); }).length;
    if (summaryEl) {
      summaryEl.textContent = '当前显示 ' + visibleCount + ' / ' + items.length + ' 项';
    }

    var groupsHtml = [];
    (logic.SIDEBAR_MODULES || []).forEach(function (mod) {
      var modItems = items.filter(function (it) { return it.module === mod.id; });
      if (!modItems.length) return;
      var rowsHtml = modItems.map(function (it) {
        var isHidden = hiddenSet.has(it.id);
        var isDisabled = isHidden && disabledSet.has(it.id);
        var curMode = !isHidden ? 'show' : (isDisabled ? 'disable' : 'hide');
        var hintHtml = it.featureHint
          ? '<span class="sbc-item-hint">' + escHtml(it.featureHint) + '</span>'
          : '';
        var disableBtnHtml = it.featureKey
          ? '<button type="button" class="sbc-seg-btn' + (curMode === 'disable' ? ' is-active is-danger' : '') + '" data-sbc-id="' + escHtml(it.id) + '" data-sbc-mode="disable" title="隐藏侧栏入口并同步停用该模块后台开关">' +
              '关闭并隐藏' +
            '</button>'
          : '';
        return (
          '<div class="sbc-item-row' + (isHidden ? ' is-item-hidden' : '') + '">' +
            '<div class="sbc-item-info">' +
              '<span class="sbc-item-title">' + escHtml(it.label) + '</span>' +
              hintHtml +
            '</div>' +
            '<div class="sbc-seg-group" role="group" aria-label="' + escHtml(it.label) + '显示状态">' +
              '<button type="button" class="sbc-seg-btn' + (curMode === 'show' ? ' is-active' : '') + '" data-sbc-id="' + escHtml(it.id) + '" data-sbc-mode="show">显示</button>' +
              '<button type="button" class="sbc-seg-btn' + (curMode === 'hide' ? ' is-active' : '') + '" data-sbc-id="' + escHtml(it.id) + '" data-sbc-mode="hide" title="仅收起左侧菜单，后台功能继续运行">仅隐藏</button>' +
              disableBtnHtml +
            '</div>' +
          '</div>'
        );
      }).join('');

      groupsHtml.push(
        '<div class="sbc-mod-section">' +
          '<div class="sbc-mod-title">' + escHtml(mod.label) + '</div>' +
          '<div class="sbc-mod-rows">' + rowsHtml + '</div>' +
        '</div>'
      );
    });

    wrap.innerHTML = groupsHtml.join('');
    var itemById = Object.create(null);
    items.forEach(function (it) { itemById[it.id] = it; });

    wrap.querySelectorAll('[data-sbc-id][data-sbc-mode]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.getAttribute('data-sbc-id');
        var mode = btn.getAttribute('data-sbc-mode');
        if (id && itemById[id]) applySingleItemMode(itemById[id], mode);
      });
    });
  }

  function openCustomizerModal() {
    var modal = ensureModalDom();
    renderModalItems();
    modal.hidden = false;
  }

  function closeCustomizerModal() {
    var modal = document.getElementById('sidebarCustomizerModal');
    if (modal) modal.hidden = true;
  }

  window.openSidebarCustomizerModal = openCustomizerModal;
  window.addEventListener('cat:sidebar-visibility-changed', syncSidebarCustomizerBadges);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', syncSidebarCustomizerBadges);
  } else {
    syncSidebarCustomizerBadges();
  }
})();
