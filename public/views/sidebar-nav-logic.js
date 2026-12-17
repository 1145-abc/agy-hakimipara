// Pure logic for sidebar module grouping, max-5 capsule folding, drag reordering, and drawer mode.
// Designed to run both in browser classic <script defer> (attaching to globalThis.SidebarNavLogic)
// and in Node.js unit tests via vm / import.
(function (rootScope) {
  'use strict';

  var MAX_VISIBLE_CAPSULES = 5;

  var SIDEBAR_MODULES = [
    { id: 'daily', label: '日常工作台' },
    { id: 'behavior', label: '聊天行为' },
    { id: 'channels', label: '接入与频道' },
    { id: 'ops', label: '管理与运维' },
  ];

  var DEFAULT_VIEW_TO_MODULE = {
    overview: 'daily',
    live: 'daily',
    persona: 'daily',
    memory: 'daily',
    'social-v2': 'behavior',
    slang: 'behavior',
    onboarding: 'channels',
    sessions: 'channels',
    access: 'channels',
    wechat: 'channels',
    bilibili: 'channels',
    douyin: 'channels',
    ncm: 'channels',
    usage: 'ops',
    operations: 'ops',
    market: 'ops',
    reference: 'ops',
  };

  function normalizeSidebarMode(mode) {
    return mode === 'drawer' ? 'drawer' : 'list';
  }

  function normalizeModuleId(moduleId) {
    for (var i = 0; i < SIDEBAR_MODULES.length; i++) {
      if (SIDEBAR_MODULES[i].id === moduleId) return moduleId;
    }
    return SIDEBAR_MODULES[0].id;
  }

  /**
   * Merge a saved capsule order with currently existing capsule IDs in a module.
   * Preserves saved ordering for known IDs, drops removed IDs, and appends newly added (plugin) IDs.
   */
  function applyModuleOrder(currentIds, savedIds) {
    var list = Array.isArray(currentIds) ? currentIds.filter(Boolean) : [];
    var seen = new Set();
    var uniqueCurrent = [];
    for (var i = 0; i < list.length; i++) {
      var id = String(list[i]);
      if (!seen.has(id)) {
        seen.add(id);
        uniqueCurrent.push(id);
      }
    }
    if (!Array.isArray(savedIds) || savedIds.length === 0) {
      return uniqueCurrent;
    }
    var currentSet = new Set(uniqueCurrent);
    var ordered = [];
    var placed = new Set();
    for (var j = 0; j < savedIds.length; j++) {
      var sid = String(savedIds[j] || '');
      if (currentSet.has(sid) && !placed.has(sid)) {
        ordered.push(sid);
        placed.add(sid);
      }
    }
    for (var k = 0; k < uniqueCurrent.length; k++) {
      var cid = uniqueCurrent[k];
      if (!placed.has(cid)) {
        ordered.push(cid);
        placed.add(cid);
      }
    }
    return ordered;
  }

  /**
   * Reorder a single item within a list from its current position to targetIndex.
   */
  function reorderItemInList(ids, movedId, targetIndex) {
    var list = Array.isArray(ids) ? ids.slice() : [];
    var fromIndex = list.indexOf(movedId);
    if (fromIndex < 0) return list;
    var clamped = Math.max(0, Math.min(list.length - 1, Math.trunc(Number(targetIndex) || 0)));
    if (fromIndex === clamped) return list;
    list.splice(fromIndex, 1);
    list.splice(clamped, 0, movedId);
    return list;
  }

  /**
   * Determine visible and collapsed capsules for a module.
   * - In 'drawer' mode, all enabled capsules are shown (no 5-item cap).
   * - In 'list' mode, up to maxVisible (default 5) capsules are shown unless expanded.
   *   If activeId is beyond the fold while collapsed, we either expand or include it cleanly.
   */
  function computeModuleVisibility(visibleIds, options) {
    var opts = options || {};
    var ids = Array.isArray(visibleIds) ? visibleIds.slice() : [];
    var mode = normalizeSidebarMode(opts.mode);
    var maxVisible = Number.isFinite(Number(opts.maxVisible)) && Number(opts.maxVisible) > 0
      ? Math.trunc(Number(opts.maxVisible))
      : MAX_VISIBLE_CAPSULES;
    var expanded = Boolean(opts.expanded);
    var activeId = opts.activeId ? String(opts.activeId) : '';

    if (mode === 'drawer' || ids.length <= maxVisible) {
      return {
        shownIds: ids,
        hiddenIds: [],
        hasOverflow: false,
        hiddenCount: 0,
        isExpanded: expanded,
        autoExpandedForActive: false,
      };
    }

    var activeIndex = activeId ? ids.indexOf(activeId) : -1;
    var effectiveExpanded = expanded || activeIndex >= maxVisible;

    if (effectiveExpanded) {
      return {
        shownIds: ids,
        hiddenIds: [],
        hasOverflow: true,
        hiddenCount: 0,
        isExpanded: true,
        autoExpandedForActive: !expanded && activeIndex >= maxVisible,
      };
    }

    return {
      shownIds: ids.slice(0, maxVisible),
      hiddenIds: ids.slice(maxVisible),
      hasOverflow: true,
      hiddenCount: ids.length - maxVisible,
      isExpanded: false,
      autoExpandedForActive: false,
    };
  }

  /**
   * Resolve which module owns a view ID (supports custom dynamic mappings for plugin capsules).
   */
  function resolveDrawerModuleForView(viewId, dynamicViewMap) {
    var key = String(viewId || '').trim();
    if (!key) return SIDEBAR_MODULES[0].id;
    if (dynamicViewMap && typeof dynamicViewMap === 'object' && dynamicViewMap[key]) {
      return normalizeModuleId(dynamicViewMap[key]);
    }
    if (DEFAULT_VIEW_TO_MODULE[key]) {
      return DEFAULT_VIEW_TO_MODULE[key];
    }
    return SIDEBAR_MODULES[0].id;
  }

  /**
   * Partition installed extensions into per-module visible capsules and a separate hidden/disabled list.
   * Unknown module IDs default to 'ops' (管理与运维).
   */
  function partitionPluginCapsules(plugins, hiddenIds) {
    var visibleByModule = { daily: [], behavior: [], channels: [], ops: [] };
    var hiddenList = [];
    var list = Array.isArray(plugins) ? plugins : [];
    var hiddenSet = hiddenIds instanceof Set
      ? hiddenIds
      : new Set(Array.isArray(hiddenIds) ? hiddenIds.map(function (x) { return String(x || '').trim(); }).filter(Boolean) : []);

    for (var i = 0; i < list.length; i++) {
      var p = list[i];
      if (!p || typeof p !== 'object') continue;
      var pid = String(p.id || '').trim();
      if (!pid) continue;
      var rawMod = String(p.module || 'ops').trim().toLowerCase();
      var modId = (rawMod === 'daily' || rawMod === 'behavior' || rawMod === 'channels' || rawMod === 'ops')
        ? rawMod
        : 'ops';
      var isHidden = p.enabled === false || p.loadFailed === true || hiddenSet.has(pid);
      var normalized = Object.assign({}, p, {
        id: pid,
        module: modId,
        capsuleViewId: 'ext:' + pid,
        hiddenReason: p.loadFailed === true ? 'failed' : (p.enabled === false ? 'disabled' : (hiddenSet.has(pid) ? 'hidden' : '')),
      });
      if (isHidden) {
        hiddenList.push(normalized);
      } else {
        visibleByModule[modId].push(normalized);
      }
    }
    return { visibleByModule: visibleByModule, hiddenList: hiddenList };
  }

  /**
   * Compute visibility and fold state for the "已隐藏插件" section.
   * When hiddenCount <= 0, the section itself is not shown.
   */
  function computeHiddenSectionState(hiddenCount, collapsed, hasActiveHidden) {
    var count = Number.isFinite(Number(hiddenCount)) && Number(hiddenCount) > 0
      ? Math.trunc(Number(hiddenCount))
      : 0;
    if (count === 0) {
      return { showSection: false, isCollapsed: true, count: 0 };
    }
    return {
      showSection: true,
      isCollapsed: hasActiveHidden ? false : Boolean(collapsed),
      count: count,
    };
  }

  /**
   * Integrate a 1D damped harmonic spring toward target using semi-implicit Euler
   * with sub-stepping so animation remains smooth and unconditionally stable.
   */
  function stepSpring1D(value, velocity, target, dt, stiffness, damping) {
    var safeDt = Math.min(0.032, Math.max(0.001, Number(dt) || 0.016));
    var k = Number.isFinite(stiffness) ? stiffness : 520;
    var c = Number.isFinite(damping) ? damping : 38;
    var v = Number(value) || 0;
    var vel = Number(velocity) || 0;
    var tgt = Number(target) || 0;
    var subDt = safeDt * 0.5;
    for (var s = 0; s < 2; s++) {
      var force = -k * (v - tgt) - c * vel;
      vel += force * subDt;
      v += vel * subDt;
    }
    return { value: v, velocity: vel };
  }

  /**
   * Softly rubber-band horizontal pointer excursion within [-maxOffset, +maxOffset].
   */
  function computeRubberBandOffset(deltaX, maxOffset) {
    var limit = Number.isFinite(maxOffset) && maxOffset > 0 ? maxOffset : 7;
    var dx = Number(deltaX) || 0;
    if (Math.abs(dx) < 0.01) return 0;
    return Math.tanh(dx / (limit * 3.2)) * limit;
  }

  /**
   * Compute subtle tactile tilt angle (degrees) from vertical drag velocity (px/s).
   */
  function computeDragTiltDeg(velocityY, maxDeg) {
    var limit = Number.isFinite(maxDeg) && maxDeg > 0 ? maxDeg : 1.75;
    var vy = Number(velocityY) || 0;
    if (Math.abs(vy) < 8) return 0;
    return Math.tanh(vy / 720) * limit;
  }

  /**
   * Look up module metadata by ID (falling back to first module).
   */
  function getModuleMeta(moduleId) {
    var norm = normalizeModuleId(moduleId);
    for (var i = 0; i < SIDEBAR_MODULES.length; i++) {
      if (SIDEBAR_MODULES[i].id === norm) return SIDEBAR_MODULES[i];
    }
    return SIDEBAR_MODULES[0];
  }

  /**
   * Compute horizontal spatial direction (-1 left, 0 same, +1 right) when switching
   * between the 4 drawer tabs (daily -> behavior -> channels -> ops).
   */
  function resolveDrawerSwitchDirection(prevModuleId, nextModuleId) {
    var prevNorm = normalizeModuleId(prevModuleId);
    var nextNorm = normalizeModuleId(nextModuleId);
    if (prevNorm === nextNorm) return 0;
    var prevIdx = -1;
    var nextIdx = -1;
    for (var i = 0; i < SIDEBAR_MODULES.length; i++) {
      if (SIDEBAR_MODULES[i].id === prevNorm) prevIdx = i;
      if (SIDEBAR_MODULES[i].id === nextNorm) nextIdx = i;
    }
    if (prevIdx < 0 || nextIdx < 0 || prevIdx === nextIdx) return 0;
    return nextIdx > prevIdx ? 1 : -1;
  }

  // Strictly monochrome Apple SF-style vector inner paths (zero colored bitmap emojis)
  var PLUGIN_ICON_PATHS = {
    music: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
    waveform: '<path d="M4 10v4M8 7v10M12 4v16M16 8v8M20 10v4"/>',
    sparkles: '<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/><path d="M18.5 15.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z"/>',
    eye: '<path d="M2.2 12S5.8 5.5 12 5.5 21.8 12 21.8 12 18.2 18.5 12 18.5 2.2 12 2.2 12Z"/><circle cx="12" cy="12" r="3"/>',
    clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5v4.8l3.2 1.9"/>',
    dice: '<rect x="3.5" y="3.5" width="17" height="17" rx="3.5"/><circle cx="8.5" cy="8.5" r="1"/><circle cx="15.5" cy="8.5" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="8.5" cy="15.5" r="1"/><circle cx="15.5" cy="15.5" r="1"/>',
    globe: '<circle cx="12" cy="12" r="8.8"/><path d="M3.6 9h16.8M3.6 15h16.8"/><path d="M12 3.2a13.5 13.5 0 0 1 0 17.6M12 3.2a13.5 13.5 0 0 0 0 17.6"/>',
    shield: '<path d="M12 3l7.8 3v5.8c0 4.7-3.3 7.9-7.8 9-4.5-1.1-7.8-4.3-7.8-9V6z"/><path d="m9 12 2 2 4-4"/>',
    terminal: '<path d="M4 17l5.5-5L4 7"/><path d="M12.5 19H20"/>',
    puzzle: '<rect x="3.5" y="3.5" width="7" height="7" rx="1.6"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.6"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.6"/><path d="M17 14v6M14 17h6"/>',
  };

  var EXPLICIT_ICON_ALIASES = {
    music: 'music',
    'music.note': 'music',
    audio: 'music',
    midi: 'music',
    waveform: 'waveform',
    'waveform.path': 'waveform',
    voice: 'waveform',
    sparkles: 'sparkles',
    sparkle: 'sparkles',
    'wand.and.stars': 'sparkles',
    star: 'sparkles',
    eye: 'eye',
    'eye.fill': 'eye',
    rss: 'eye',
    monitor: 'eye',
    clock: 'clock',
    'clock.fill': 'clock',
    timer: 'clock',
    alarm: 'clock',
    dice: 'dice',
    'die.face.5': 'dice',
    trpg: 'dice',
    globe: 'globe',
    network: 'globe',
    web: 'globe',
    shield: 'shield',
    'shield.checkered': 'shield',
    lock: 'shield',
    terminal: 'terminal',
    'terminal.fill': 'terminal',
    code: 'terminal',
    cli: 'terminal',
    puzzle: 'puzzle',
    extension: 'puzzle',
  };

  /**
   * Resolve a monochrome semantic icon key for an installed or catalog extension.
   * Uses explicit ext.icon when declared, otherwise infers from ID, tags, commands, and title,
   * falling back to 'terminal' for uncategorized local scripts and 'puzzle' generally.
   */
  function resolvePluginIconKey(ext) {
    if (!ext || typeof ext !== 'object') return 'puzzle';
    var rawIcon = typeof ext.icon === 'string' ? ext.icon.trim().toLowerCase() : '';
    if (rawIcon && Object.prototype.hasOwnProperty.call(EXPLICIT_ICON_ALIASES, rawIcon)) {
      return EXPLICIT_ICON_ALIASES[rawIcon];
    }
    var parts = [
      ext.id,
      ext.capsuleId,
      ext.name,
      ext.capsuleLabel,
    ];
    if (Array.isArray(ext.tags)) {
      for (var i = 0; i < ext.tags.length; i++) parts.push(ext.tags[i]);
    }
    if (Array.isArray(ext.commands)) {
      for (var j = 0; j < ext.commands.length; j++) {
        var c = ext.commands[j];
        parts.push(typeof c === 'string' ? c : (c && (c.command || c.name)));
      }
    }
    var hay = parts.filter(Boolean).join(' ').toLowerCase();
    if (/(fluidsynth|composer|midi|synth|music|piano|chord|song|ncm|编曲|音乐|曲谱|和弦|合成器)/.test(hay)) return 'music';
    if (/(waveform|tts|voice|sound|audio|语音|声纹|音色)/.test(hay)) return 'waveform';
    if (/(dice|trpg|coc|dnd|roll|骰|跑团)/.test(hay)) return 'dice';
    if (/(fortune|tarot|horoscope|lucky|divin|运势|占卜|塔罗|求签|抽签|星座)/.test(hay)) return 'sparkles';
    if (/(rss|monitor|watch|feed|radar|stock|tracker|订阅|监控|盯盘|热榜|巡检)/.test(hay)) return 'eye';
    if (/(remind|timer|cron|schedul|pomodoro|alarm|checkin|提醒|定时|番茄|闹钟|打卡)/.test(hay)) return 'clock';
    if (/(guard|secur|audit|moderat|filter|拦截|风控|安全|审计)/.test(hay)) return 'shield';
    if (/(translat|webhook|weather|wiki|bridge|search|翻译|天气|百科|联网)/.test(hay)) return 'globe';
    if (/(terminal|shell|cli|devtools|exec|debug|终端|命令行|调试)/.test(hay)) return 'terminal';
    if (ext.source === 'local') return 'terminal';
    return 'puzzle';
  }

  function renderPluginIconSvg(extOrKey, className) {
    var key = typeof extOrKey === 'string'
      ? (Object.prototype.hasOwnProperty.call(PLUGIN_ICON_PATHS, extOrKey) ? extOrKey : resolvePluginIconKey({ icon: extOrKey }))
      : resolvePluginIconKey(extOrKey);
    var inner = PLUGIN_ICON_PATHS[key] || PLUGIN_ICON_PATHS.puzzle;
    var cls = className ? String(className) : 'lg-sf-ico';
    return '<svg class="' + cls + '" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' + inner + '</svg>';
  }

  var BUILTIN_SIDEBAR_ITEMS = [
    { id: 'overview', label: '运行总览', module: 'daily', featureKey: '', minimalKeep: true },
    { id: 'live', label: '实时围观', module: 'daily', featureKey: '', minimalKeep: true },
    { id: 'persona', label: '猫猫形象', module: 'daily', featureKey: '', minimalKeep: true },
    { id: 'memory', label: '长期记忆', module: 'daily', featureKey: '', minimalKeep: true },
    { id: 'social-v2', label: '发言模式', module: 'behavior', featureKey: '', minimalKeep: false },
    { id: 'slang', label: '黑话词库', module: 'behavior', featureKey: 'slang', featureHint: '停用自动学梗与查梗注入', minimalKeep: false },
    { id: 'onboarding', label: '机器人接入', module: 'channels', featureKey: '', minimalKeep: true },
    { id: 'sessions', label: '群聊与权限', module: 'channels', featureKey: '', minimalKeep: true },
    { id: 'wechat', label: '微信接入', module: 'channels', featureKey: 'wechat', featureHint: '停用微信 4.x 桥接通道', minimalKeep: false },
    { id: 'bilibili', label: 'B站接入', module: 'channels', featureKey: 'bilibili', featureHint: '停用 B 站后台动态与私信巡检', minimalKeep: false },
    { id: 'douyin', label: '刷抖音', module: 'channels', featureKey: 'douyin', featureHint: '停用抖音后台作品巡检', minimalKeep: false },
    { id: 'ncm', label: '网易云接入', module: 'channels', featureKey: 'ncm', featureHint: '停用一起听心跳与进程钩子', minimalKeep: false },
    { id: 'market', label: '插件商店', module: 'ops', featureKey: '', minimalKeep: false },
    { id: 'usage', label: '令牌与花费', module: 'ops', featureKey: '', minimalKeep: false },
    { id: 'operations', label: '设置与维护', module: 'ops', featureKey: '', minimalKeep: false },
  ];

  var MINIMAL_SIDEBAR_VISIBLE_VIEWS = BUILTIN_SIDEBAR_ITEMS
    .filter(function (item) { return item.minimalKeep; })
    .map(function (item) { return item.id; });

  /**
   * Sanitize user-hidden view IDs across all 15+ sidebar items.
   * Every single sidebar item is eligible to be hidden, subject only to keeping at least 1 item visible
   * when allCandidateIds is non-empty so the console never lands on an empty screen.
   */
  function sanitizeHiddenViews(rawHidden, allCandidateIds) {
    var list = Array.isArray(rawHidden) ? rawHidden : [];
    var seen = new Set();
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var s = String(list[i] || '').trim();
      if (!s || !/^[a-zA-Z0-9:_-]{1,64}$/.test(s) || seen.has(s)) continue;
      seen.add(s);
      out.push(s);
    }
    var candidates = Array.isArray(allCandidateIds)
      ? allCandidateIds.map(function (x) { return String(x || '').trim(); }).filter(Boolean)
      : [];
    if (candidates.length > 0) {
      var remaining = candidates.filter(function (id) { return !seen.has(id); });
      if (remaining.length === 0) {
        var keepId = candidates.indexOf('overview') >= 0 ? 'overview' : candidates[0];
        out = out.filter(function (id) { return id !== keepId; });
      }
    }
    return out;
  }

  function filterOutHiddenViews(ids, hiddenViews) {
    var src = Array.isArray(ids) ? ids : [];
    if (!Array.isArray(hiddenViews) || hiddenViews.length === 0) return src.slice();
    var hiddenSet = new Set(hiddenViews.map(function (x) { return String(x || '').trim(); }));
    return src.filter(function (id) { return !hiddenSet.has(String(id || '').trim()); });
  }

  var api = {
    MAX_VISIBLE_CAPSULES: MAX_VISIBLE_CAPSULES,
    SIDEBAR_MODULES: SIDEBAR_MODULES,
    DEFAULT_VIEW_TO_MODULE: DEFAULT_VIEW_TO_MODULE,
    BUILTIN_SIDEBAR_ITEMS: BUILTIN_SIDEBAR_ITEMS,
    MINIMAL_SIDEBAR_VISIBLE_VIEWS: MINIMAL_SIDEBAR_VISIBLE_VIEWS,
    PLUGIN_ICON_PATHS: PLUGIN_ICON_PATHS,
    normalizeSidebarMode: normalizeSidebarMode,
    normalizeModuleId: normalizeModuleId,
    getModuleMeta: getModuleMeta,
    resolveDrawerSwitchDirection: resolveDrawerSwitchDirection,
    resolvePluginIconKey: resolvePluginIconKey,
    renderPluginIconSvg: renderPluginIconSvg,
    applyModuleOrder: applyModuleOrder,
    reorderItemInList: reorderItemInList,
    computeModuleVisibility: computeModuleVisibility,
    resolveDrawerModuleForView: resolveDrawerModuleForView,
    partitionPluginCapsules: partitionPluginCapsules,
    computeHiddenSectionState: computeHiddenSectionState,
    sanitizeHiddenViews: sanitizeHiddenViews,
    filterOutHiddenViews: filterOutHiddenViews,
    stepSpring1D: stepSpring1D,
    computeRubberBandOffset: computeRubberBandOffset,
    computeDragTiltDeg: computeDragTiltDeg,
  };

  rootScope.SidebarNavLogic = api;
})(typeof globalThis !== 'undefined' ? globalThis : window);
