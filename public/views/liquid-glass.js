// ================= True Optical Liquid Glass Engine (WebGL Snell + BK7 Dispersion + SVG SDF Displacement + Jelly Spring) =================
(function initTrueLiquidGlassEngine() {
  var reducedMotionMql = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  var reducedMotion = Boolean(reducedMotionMql && reducedMotionMql.matches);
  var reducedTransparencyMql = window.matchMedia ? window.matchMedia('(prefers-reduced-transparency: reduce)') : null;
  var reducedTransparency = Boolean(reducedTransparencyMql && reducedTransparencyMql.matches);
  if (reducedTransparency) document.documentElement.classList.add('lg-reduced-transparency');
  function isReducedTransparencyActive() {
    return Boolean(reducedTransparency || document.documentElement.dataset.reducedTransparency === '1');
  }
  function isGoogleDarkTheme() {
    var v = document.documentElement.dataset.themeVariant;
    return typeof v === 'string' && v.startsWith('google-');
  }
  function hasCustomBgEnabled() {
    return document.documentElement.dataset.hasCustomBg === '1';
  }
  function isMagneticDisabled() {
    return isGoogleDarkTheme() || document.documentElement.dataset.noMagnetic === '1';
  }
  function isEmbeddedClientPanel() {
    return Boolean(window.__CAT_MCP_APP__ || (window.__CAT_SIDECAR__ && window.__CAT_SIDECAR__.embedded));
  }
  var DEFAULT_OPTICS = { refract: 1.20, disp: 0.32, rim: 0.82, mag: 0.28, svgScale: 22, curvature: 1.00, vibrancy: 1.35, frost: 8, cardOpacity: 64 };
  var opts = { refract: 1.20, disp: 0.32, rim: 0.82, mag: 0.28, svgScale: 22, curvature: 1.00, vibrancy: 1.35, frost: 8, cardOpacity: 64 };
  var opticsUserEdited = false;
  var opticsRemoteTimer = 0;
  var sdfCurvRebuildTimer = 0;
  function clampOptFloat(v, lo, hi, digits, fb) {
    var n = Number(v);
    if (!Number.isFinite(n)) return fb;
    var c = Math.max(lo, Math.min(hi, n));
    var f = Math.pow(10, digits);
    return Math.round(c * f) / f;
  }
  function assignNormalizedOptics(src) {
    if (!src || typeof src !== 'object') return;
    if (src.refract !== undefined) opts.refract = clampOptFloat(src.refract, 0, 2.2, 2, opts.refract);
    if (src.disp !== undefined) opts.disp = clampOptFloat(src.disp, 0, 1.0, 2, opts.disp);
    if (src.rim !== undefined) opts.rim = clampOptFloat(src.rim, 0.0, 1.5, 2, opts.rim);
    if (src.svgScale !== undefined && Number.isFinite(Number(src.svgScale))) {
      opts.svgScale = Math.max(0, Math.min(48, Math.round(Number(src.svgScale))));
    }
    if (src.curvature !== undefined) opts.curvature = clampOptFloat(src.curvature, 0.4, 1.8, 2, opts.curvature);
    if (src.vibrancy !== undefined) opts.vibrancy = clampOptFloat(src.vibrancy, 0.8, 2.2, 2, opts.vibrancy);
    var rInfer = Number(src.refract);
    if (src.frost !== undefined) opts.frost = clampOptFloat(src.frost, 0, 16, 1, opts.frost);
    else if (src.refract !== undefined && Number.isFinite(rInfer)) opts.frost = rInfer < 1.33 ? 8 : (rInfer < 1.58 ? 5 : 3);
    if (src.cardOpacity !== undefined && Number.isFinite(Number(src.cardOpacity))) {
      opts.cardOpacity = Math.max(10, Math.min(92, Math.round(Number(src.cardOpacity))));
    } else if (src.refract !== undefined && Number.isFinite(rInfer)) {
      opts.cardOpacity = rInfer < 1.33 ? 64 : (rInfer < 1.58 ? 38 : 22);
    }
  }
  function getOpticsSnapshot() {
    return {
      refract: opts.refract, disp: opts.disp, rim: opts.rim, svgScale: opts.svgScale,
      curvature: opts.curvature, vibrancy: opts.vibrancy, frost: opts.frost, cardOpacity: opts.cardOpacity
    };
  }
  try {
    var savedOpts = JSON.parse(localStorage.getItem('agy-hakimi-optics') || 'null');
    if (savedOpts && typeof savedOpts === 'object') assignNormalizedOptics(savedOpts);
  } catch (e) {}
  if (window.__hydratedUiOptics && typeof window.__hydratedUiOptics === 'object') {
    assignNormalizedOptics(window.__hydratedUiOptics);
  }

  // ── 1. 多比例各向同性解析圆角矩形与 Apple iOS 26 凸水滴 SDF 位移贴图 + objectBoundingBox Retina 自适应 RGB 色散管线 ──
  var cachedSdfMaps = null;
  var cachedSdfCurvature = 1.00;
  var __lgSdf = window.__lgOpticsMath || {};
  var encodeAspectIsotropicRgba = __lgSdf.encodeAspectIsotropicRgba;
  var generateSliderDropletMapUrl = __lgSdf.generateSliderDropletMapUrl;
  var generateAnalyticalSdfMapUrl = __lgSdf.generateAnalyticalSdfMapUrl;
  var generateCapsuleSnellMapUrl = __lgSdf.generateCapsuleSnellMapUrl;
  function setFeImageHref(id, url) {
    if (!url) return;
    var el = document.getElementById(id);
    if (!el) return;
    el.setAttribute('href', url);
    el.setAttributeNS('http://www.w3.org/1999/xlink', 'href', url);
  }
  var feScaleNodeCache = Object.create(null);
  var lastTripletScales = Object.create(null);
  function setFeNodeScaleCached(id, valStr) {
    if (lastTripletScales[id] === valStr) return;
    var el = feScaleNodeCache[id];
    if (!el || !el.isConnected) {
      el = document.getElementById(id);
      if (el) feScaleNodeCache[id] = el;
    }
    if (el) {
      lastTripletScales[id] = valStr;
      el.setAttribute('scale', valStr);
    }
  }
  function setChromaticTripletScale(idR, idG, idB, baseScale, chroma) {
    var gVal = Math.max(0, baseScale);
    var rVal = Math.max(0, gVal * (1 - chroma));
    var bVal = Math.max(0, gVal * (1 + chroma));
    setFeNodeScaleCached(idR, rVal.toFixed(3));
    setFeNodeScaleCached(idG, gVal.toFixed(3));
    setFeNodeScaleCached(idB, bVal.toFixed(3));
  }
  // 三档实用液态玻璃阶梯（1. 标准 regular -> 2. 清透 clear -> 3. 棱镜 prism；移除不实用的全透 crystal 档，历史 crystal 自动平滑迁移至 prism）
  var OPTICS_PRESETS = {
    regular: { refract: 1.20, disp: 0.32, rim: 0.82, svgScale: 22, curvature: 1.00, vibrancy: 1.35, frost: 8, cardOpacity: 64 },
    clear:   { refract: 1.45, disp: 0.46, rim: 0.98, svgScale: 28, curvature: 1.18, vibrancy: 1.52, frost: 5, cardOpacity: 38 },
    prism:   { refract: 1.72, disp: 0.64, rim: 1.16, svgScale: 34, curvature: 1.38, vibrancy: 1.72, frost: 3, cardOpacity: 22 }
  };
  var activeMaterialTier = 'regular';
  var lastOpticsBaseAttr = null;
  function detectActiveOpticsPreset() {
    var keys = ['regular', 'clear', 'prism'];
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      var p = OPTICS_PRESETS[k];
      if (
        Math.abs(opts.frost - p.frost) <= 0.25 &&
        Math.abs(opts.rim - p.rim) <= 0.025 &&
        Math.abs(opts.vibrancy - p.vibrancy) <= 0.025 &&
        Math.abs(opts.cardOpacity - p.cardOpacity) <= 1
      ) {
        return k;
      }
    }
    return '';
  }
  var refreshDropletRimFilterScales = function () {};
  var lastRootOpticsVars = Object.create(null);
  var lastOpticsPresetAttr = null;
  var lastRimFilterSig = '';
  var cachedBackdropSvgSupport = null;
  function setRootOpticVar(rootStyle, prop, val) {
    if (!rootStyle || lastRootOpticsVars[prop] === val) return false;
    lastRootOpticsVars[prop] = val;
    rootStyle.setProperty(prop, val);
    return true;
  }
  function syncRootOpticalCssVars() {
    var rootEl = document.documentElement;
    var rootStyle = rootEl && rootEl.style;
    if (!rootStyle) return;
    var presetKey = detectActiveOpticsPreset();
    if (presetKey) activeMaterialTier = presetKey;
    var nextAttr = presetKey || 'custom';
    if (rootEl.dataset && lastOpticsPresetAttr !== nextAttr) {
      lastOpticsPresetAttr = nextAttr;
      rootEl.dataset.opticsPreset = nextAttr;
    }
    if (rootEl.dataset && lastOpticsBaseAttr !== activeMaterialTier) {
      lastOpticsBaseAttr = activeMaterialTier;
      rootEl.dataset.opticsBase = activeMaterialTier;
    }
    var curvStr = opts.curvature.toFixed(2);
    var vibStr = opts.vibrancy.toFixed(2);
    var dispStr = opts.disp.toFixed(3);
    setRootOpticVar(rootStyle, '--lg-curvature', curvStr);
    setRootOpticVar(rootStyle, '--lg-vibrancy', vibStr);
    setRootOpticVar(rootStyle, '--lg-disp', dispStr);
    setRootOpticVar(rootStyle, '--lg-disp-gain', (opts.disp / 0.42).toFixed(3));
    setRootOpticVar(rootStyle, '--lg-rim-gain', (opts.rim / 0.82).toFixed(3));
    var surfAlpha = Math.max(0.10, Math.min(0.92, (Number(opts.cardOpacity) || 64) / 100));
    setRootOpticVar(rootStyle, '--lg-surface-alpha', surfAlpha.toFixed(3));
    setRootOpticVar(rootStyle, '--lg-surface-alpha-hi', Math.min(0.95, surfAlpha + 0.04).toFixed(3));
    setRootOpticVar(rootStyle, '--lg-surface-alpha-lo', Math.max(0.06, surfAlpha - 0.04).toFixed(3));
    setRootOpticVar(rootStyle, '--lg-surface-nested-alpha', Math.max(0.08, Math.min(0.62, surfAlpha * 0.56)).toFixed(3));
    setRootOpticVar(rootStyle, '--lg-popover-alpha', Math.max(0.28, Math.min(0.94, surfAlpha + 0.10)).toFixed(3));
    var rimSig = curvStr + '|' + dispStr + '|' + String(opts.svgScale);
    if (lastRimFilterSig !== rimSig) {
      lastRimFilterSig = rimSig;
      refreshDropletRimFilterScales();
    }
  }
  var generateSegmentedDropletMapUrl = (window.__lgOpticsMath && window.__lgOpticsMath.generateSegmentedDropletMapUrl);
  function buildCapsuleDisplacementMap(scaleOverride, rebuildMaps) {
    try {
      syncRootOpticalCssVars();
      var embeddedPanel = isEmbeddedClientPanel();
      var presetKey = detectActiveOpticsPreset();
      var baseScale = Number(scaleOverride !== undefined ? scaleOverride : opts.svgScale);
      if (!Number.isFinite(baseScale)) baseScale = 22;
      var vibRatio = Math.max(0.55, Math.min(1.75, opts.vibrancy / 1.35));
      var satThumb = (2.05 * vibRatio).toFixed(2);
      var satSegDrop = (1.92 * vibRatio).toFixed(2);
      var satCap = (1.68 * vibRatio).toFixed(2);
      var satPill = (1.72 * vibRatio).toFixed(2);
      var satBar = (1.72 * vibRatio).toFixed(2);
      var satCard = (1.75 * vibRatio).toFixed(2);
      var satFallback = Math.round(192 * vibRatio) + '%';

      // 三档材质 + 实时用户雾度滑块（opts.frost 0~16px 直接驱动全站卡片、顶栏、侧边栏与底部 Dock 的模糊半径与饱和度）
      var tierKey = presetKey || activeMaterialTier || 'regular';
      if (tierKey === 'crystal') tierKey = 'prism';
      var frostPx = Math.max(0, Math.min(16, Number.isFinite(Number(opts.frost)) ? Number(opts.frost) : (tierKey === 'prism' ? 3 : (tierKey === 'clear' ? 5 : 8))));
      var cardBlurPx = Math.round(frostPx);
      var barBlurPx = Math.round(Math.max(2, frostPx * 1.75));
      var dockBlurPx = Math.round(Math.max(1.5, frostPx * 0.75) * 10) / 10;
      var satDock = (1.96 * vibRatio).toFixed(2);
      var pillBlurPx = Math.round(Math.max(2, frostPx));
      var capBlurPx = Math.round(Math.max(4, frostPx * 1.6));
      var rootStyleLive = document.documentElement && document.documentElement.style;
      if (rootStyleLive) {
        setRootOpticVar(rootStyleLive, '--lg-card-blur', cardBlurPx + 'px');
        setRootOpticVar(rootStyleLive, '--lg-bar-blur', barBlurPx + 'px');
        setRootOpticVar(rootStyleLive, '--lg-sidebar-blur', Math.round(Math.max(2, frostPx * 1.55) * 10) / 10 + 'px');
        setRootOpticVar(rootStyleLive, '--lg-dock-blur', dockBlurPx + 'px');
        setRootOpticVar(rootStyleLive, '--lg-bar-sat', Math.round(145 * vibRatio) + '%');
        setRootOpticVar(rootStyleLive, '--lg-sidebar-sat', Math.round(168 * vibRatio) + '%');
        setRootOpticVar(rootStyleLive, '--lg-dock-sat', Math.round(210 * vibRatio) + '%');
      }

      var curvBoost = 0.72 + opts.curvature * 0.28;
      var effScale = baseScale * curvBoost;
      var edgeBoost = tierKey === 'crystal' ? 1.64 : (tierKey === 'prism' ? 1.46 : (tierKey === 'clear' ? 1.30 : 1.14));
      var chroma = Math.max(0, Math.min(0.68, opts.disp * 0.78));
      var snellDockNode = document.getElementById('lgDispImgSnellDock');
      if (snellDockNode) {
        if (!cachedSdfMaps || !cachedSdfMaps.snellDock || rebuildMaps) {
          cachedSdfCurvature = opts.curvature;
          if (!cachedSdfMaps) cachedSdfMaps = {};
          cachedSdfMaps.snellDock = generateCapsuleSnellMapUrl(160, 44, opts.curvature);
          setFeImageHref('lgDispImgSnellDock', cachedSdfMaps.snellDock);
        }
        setChromaticTripletScale('lgDispSnellDockR', 'lgDispSnellDockG', 'lgDispSnellDockB', (effScale * edgeBoost) / 360, 0);
      }
      if (cachedBackdropSvgSupport === null) {
        cachedBackdropSvgSupport = Boolean(window.CSS && CSS.supports && CSS.supports('backdrop-filter', 'url(#lg-disp-capsule) blur(4px)'));
      }
      // v3.5.0-beta.73: 严禁在顶栏/底栏大胶囊 backdrop-filter 中挂载含 <feImage> 的 url(#lg-capsule-snell)（Chromium Skia 合成线程在输入框光标闪烁或点击局部重绘时会输出全黑底纹理导致胶囊变灰黑）；统一采用 100% 纯硬件 GPU Dual-Kawase + ::after 弧面折光环 + WebGL 7 波长折射
      var dockBaseChain = 'blur(' + dockBlurPx + 'px) saturate(' + (baseScale > 0 ? satDock : satFallback) + ')';
      var dockSnellChain = dockBaseChain;

      if (embeddedPanel) {
        var embRoot = document.documentElement && document.documentElement.style;
        if (embRoot) {
          var embActive = baseScale > 0;
          setRootOpticVar(embRoot, '--lg-thumb-filter', embActive ? 'contrast(1.10) brightness(1.05) saturate(' + satThumb + ')' : 'saturate(' + satFallback + ')');
          setRootOpticVar(embRoot, '--lg-seg-droplet-filter', embActive ? 'contrast(1.09) brightness(1.06) saturate(' + satSegDrop + ')' : 'saturate(' + satFallback + ')');
          setRootOpticVar(embRoot, '--lg-capsule-filter', 'blur(' + capBlurPx + 'px) saturate(' + (embActive ? satCap : satFallback) + ')');
          setRootOpticVar(embRoot, '--lg-pill-filter', 'blur(' + pillBlurPx + 'px) saturate(' + (embActive ? satPill : satFallback) + ')');
          setRootOpticVar(embRoot, '--lg-bar-filter', 'blur(' + barBlurPx + 'px) saturate(' + (embActive ? satBar : satFallback) + ')');
          setRootOpticVar(embRoot, '--lg-dock-filter', dockBaseChain);
          setRootOpticVar(embRoot, '--lg-snell-dock-filter', dockSnellChain);
          setRootOpticVar(embRoot, '--lg-card-filter', 'blur(' + cardBlurPx + 'px) saturate(' + (embActive ? satCard : satFallback) + ')');
        }
        return;
      }

      var imgEl = document.getElementById('lgDispImg');
      var dispEl = document.getElementById('lgDispNode');
      if (!imgEl || !dispEl) return;
      if (!cachedSdfMaps || !cachedSdfMaps.thumb || rebuildMaps) {
        cachedSdfCurvature = opts.curvature;
        cachedSdfMaps = {
          thumb: generateSliderDropletMapUrl(64, 40, opts.curvature),
          pill: generateSegmentedDropletMapUrl(96, 48, 0.82, opts.curvature),
          bar: generateAnalyticalSdfMapUrl(128, 32, 0.94, 0.06, opts.curvature),
          card: generateAnalyticalSdfMapUrl(112, 72, 0.24, 0.08, opts.curvature),
          snellDock: (cachedSdfMaps && cachedSdfMaps.snellDock) || generateAnalyticalSdfMapUrl(160, 40, 0.96, 0.04, opts.curvature)
        };
        setFeImageHref('lgDispImgThumb', cachedSdfMaps.thumb);
        setFeImageHref('lgDispImg', cachedSdfMaps.pill);
        setFeImageHref('lgDispImgBar', cachedSdfMaps.bar);
        setFeImageHref('lgDispImgCard', cachedSdfMaps.card);
        setFeImageHref('lgDispImgSnellDock', cachedSdfMaps.snellDock);
      }
      setChromaticTripletScale('lgDispThumbR', 'lgDispThumbG', 'lgDispThumbB', (effScale * 0.72) / 32, Math.min(0.72, chroma * 1.15));
      setChromaticTripletScale('lgDispNodeR', 'lgDispNode', 'lgDispNodeB', (effScale * 0.96) / 118, Math.min(0.72, chroma * 1.12));
      setChromaticTripletScale('lgDispBarR', 'lgDispBarG', 'lgDispBarB', (effScale * edgeBoost) / 560, 0);
      setChromaticTripletScale('lgDispCardR', 'lgDispCardG', 'lgDispCardB', (effScale * 0.92 * edgeBoost) / 420, 0);
      if (cachedBackdropSvgSupport) {
        var rootStyle = document.documentElement.style;
        var active = baseScale > 0;
        setRootOpticVar(
          rootStyle,
          '--lg-thumb-filter',
          active
            ? 'url(#lg-lens-thumb-filter) contrast(1.14) brightness(1.05) saturate(' + satThumb + ')'
            : 'contrast(1.08) brightness(1.04) saturate(' + satFallback + ')'
        );
        setRootOpticVar(
          rootStyle,
          '--lg-seg-droplet-filter',
          active
            ? 'contrast(1.09) brightness(1.06) saturate(' + satSegDrop + ')'
            : 'saturate(' + satFallback + ')'
        );
        setRootOpticVar(rootStyle, '--lg-capsule-filter', 'blur(' + capBlurPx + 'px) saturate(' + (active ? satCap : satFallback) + ')');
        setRootOpticVar(rootStyle, '--lg-pill-filter', 'blur(' + pillBlurPx + 'px) saturate(' + (active ? satPill : satFallback) + ')');
        setRootOpticVar(rootStyle, '--lg-bar-filter', 'blur(' + barBlurPx + 'px) saturate(' + (active ? satBar : satFallback) + ')');
        setRootOpticVar(rootStyle, '--lg-dock-filter', dockBaseChain);
        setRootOpticVar(rootStyle, '--lg-snell-dock-filter', dockSnellChain);
        setRootOpticVar(rootStyle, '--lg-card-filter', 'blur(' + cardBlurPx + 'px) saturate(' + (active ? satCard : satFallback) + ')');
      }
    } catch (e) {}
  }
  // ── 1b. Apple iOS 26 滑动水滴曲边标题透镜折射与 RGB 光谱色散引擎 (Takramer Cloned Inset Lens + Squircle Snell Bezel 3-Pass feDisplacementMap) ──
  // 仅在滑块按压/拖拽/飞跃跨档期间激活：中心平坦区 0px 位移零色散清晰放大 (1.042x)，四周 ~12px 凸超椭圆弧边对途经标题字形执行真实斯涅尔曲边拉伸与红/青光谱分离，静止态 0% GPU 开销。
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var dropletRimMapCache = new Map();
  var dropletRimFilterCache = new Map();
  var dropletCutoutSvgCache = new Map();
  var dropletTrackLensMap = new WeakMap();
  var dropletTrackFilterSeq = 0;

  function computeDropletRimTripletScales() {
    if (opts.svgScale <= 0) return { r: 0, g: 0, b: 0, delta: 0 };
    var dispGain = Math.max(0, opts.disp / 0.32);
    var base = (10.6 + opts.refract * 5.0) * (0.74 + opts.curvature * 0.26);
    var delta = Math.min(14.6, 6.1 * dispGain);
    return {
      r: Math.max(0, base - delta),
      g: Math.max(0, base),
      b: Math.max(0, base + delta),
      delta: delta
    };
  }

  refreshDropletRimFilterScales = function () {
    var sc = computeDropletRimTripletScales();
    dropletRimFilterCache.forEach(function (entry) {
      if (entry.elR) entry.elR.setAttribute('scale', sc.r.toFixed(2));
      if (entry.elG) entry.elG.setAttribute('scale', sc.g.toFixed(2));
      if (entry.elB) entry.elB.setAttribute('scale', sc.b.toFixed(2));
    });
  };

  var generateDropletSquircleRimMapUrl = (window.__lgOpticsMath && window.__lgOpticsMath.generateDropletSquircleRimMapUrl);

  function ensureDropletSvgDefsHost() {
    var svg = document.getElementById('lgSvgDefs');
    if (!svg || typeof document.createElementNS !== 'function') return null;
    var defs = svg.querySelector ? svg.querySelector('defs') : null;
    if (!defs || (defs.tagName && String(defs.tagName).toLowerCase() !== 'defs')) {
      defs = document.createElementNS(SVG_NS, 'defs');
      if (svg.appendChild) svg.appendChild(defs);
    }
    return defs;
  }

  function ensureDropletRimMap(w, h, rPx) {
    // 按 24px × 8px 分桶预热缓存位移贴图 PNG（滑行途中 0ms 零 Canvas toDataURL 编码开销）
    var qw = Math.max(48, Math.min(720, Math.round((Number(w) || 96) / 24) * 24));
    var qh = Math.max(24, Math.min(160, Math.round((Number(h) || 32) / 8) * 8));
    var qr = Math.max(6, Math.min(Math.floor(Math.min(qw, qh) * 0.5), Math.round((Number(rPx) || 14) / 4) * 4));
    var cKey = Math.round(opts.curvature * 20);
    var key = qw + 'x' + qh + 'r' + qr + 'c' + cKey;
    var hit = dropletRimMapCache.get(key);
    if (hit) return hit;
    var mapUrl = generateDropletSquircleRimMapUrl(qw, qh, qr, opts.curvature);
    if (!mapUrl) return null;
    if (dropletRimMapCache.size >= 48) {
      dropletRimMapCache.delete(dropletRimMapCache.keys().next().value);
    }
    var entry = { key: key, url: mapUrl, qw: qw, qh: qh, qr: qr };
    dropletRimMapCache.set(key, entry);
    return entry;
  }

  function createDropletPrismFilterNode(fid, pw, ph, mapUrl) {
    var defs = ensureDropletSvgDefsHost();
    if (!defs || typeof document.createElementNS !== 'function') return null;
    var sc = computeDropletRimTripletScales();
    var mk = function (tag, attrs) {
      var n = document.createElementNS(SVG_NS, tag);
      for (var k in attrs) {
        if (Object.prototype.hasOwnProperty.call(attrs, k)) n.setAttribute(k, String(attrs[k]));
      }
      return n;
    };
    // 严格采用像素级 userSpaceOnUse 显式宽高（规避 1×1 #lgSvgDefs 视口下 feImage width="100%" 坍缩为 1px 的浏览器规范陷阱）
    var flt = mk('filter', {
      id: fid,
      x: '0',
      y: '0',
      width: String(pw),
      height: String(ph),
      filterUnits: 'userSpaceOnUse',
      primitiveUnits: 'userSpaceOnUse',
      'color-interpolation-filters': 'sRGB'
    });
    var feImg = mk('feImage', { x: '0', y: '0', width: String(pw), height: String(ph), preserveAspectRatio: 'none', result: 'dispMap' });
    feImg.setAttribute('href', mapUrl);
    if (typeof feImg.setAttributeNS === 'function') feImg.setAttributeNS('http://www.w3.org/1999/xlink', 'href', mapUrl);
    var elR = mk('feDisplacementMap', { in: 'SourceGraphic', in2: 'dispMap', xChannelSelector: 'R', yChannelSelector: 'G', scale: sc.r.toFixed(2), result: 'dispR' });
    var elG = mk('feDisplacementMap', { in: 'SourceGraphic', in2: 'dispMap', xChannelSelector: 'R', yChannelSelector: 'G', scale: sc.g.toFixed(2), result: 'dispG' });
    var elB = mk('feDisplacementMap', { in: 'SourceGraphic', in2: 'dispMap', xChannelSelector: 'R', yChannelSelector: 'G', scale: sc.b.toFixed(2), result: 'dispB' });
    var onlyR = mk('feComposite', { in: 'dispR', in2: 'dispB', operator: 'out', result: 'onlyR' });
    var fringeR = mk('feColorMatrix', {
      in: 'onlyR',
      type: 'matrix',
      values: '0 0 0 0 1  0 0 0 0 0.22  0 0 0 0 0.34  0 0 0 0.96 0',
      result: 'fringeR'
    });
    var onlyB = mk('feComposite', { in: 'dispB', in2: 'dispR', operator: 'out', result: 'onlyB' });
    var fringeB = mk('feColorMatrix', {
      in: 'onlyB',
      type: 'matrix',
      values: '0 0 0 0 0.02  0 0 0 0 0.82  0 0 0 0 1  0 0 0 0.96 0',
      result: 'fringeB'
    });
    var merge = mk('feMerge', {});
    merge.appendChild(mk('feMergeNode', { in: 'fringeR' }));
    merge.appendChild(mk('feMergeNode', { in: 'fringeB' }));
    merge.appendChild(mk('feMergeNode', { in: 'dispG' }));
    flt.appendChild(feImg);
    flt.appendChild(elR);
    flt.appendChild(elG);
    flt.appendChild(elB);
    flt.appendChild(onlyR);
    flt.appendChild(fringeR);
    flt.appendChild(onlyB);
    flt.appendChild(fringeB);
    flt.appendChild(merge);
    defs.appendChild(flt);
    return { id: fid, filterEl: flt, feImg: feImg, elR: elR, elG: elG, elB: elB, pw: pw, ph: ph, mapKey: '' };
  }

  function ensureDropletRimFilter(w, h, rPx, trackRec) {
    var pw = Math.max(16, Math.round(Number(w) || 96));
    var ph = Math.max(14, Math.round(Number(h) || 32));
    var mapInfo = ensureDropletRimMap(pw, ph, rPx);
    if (!mapInfo || !mapInfo.url) return '';
    // v3.5.0-beta.40: 按 24px × 8px 分桶锁定 SVG <filter>/<feImage> 像素尺寸，彻底根除变宽二级滑块每帧销毁重建 8 节点 CPU 滤镜图
    var bw = mapInfo.qw;
    var bh = mapInfo.qh;
    if (trackRec && typeof trackRec === 'object') {
      var tf = trackRec.trackFilter;
      if (!tf) {
        var trackFid = 'lg-droplet-prism-track-' + (++dropletTrackFilterSeq);
        tf = createDropletPrismFilterNode(trackFid, bw, bh, mapInfo.url);
        if (!tf) return '';
        tf.mapKey = mapInfo.key;
        trackRec.trackFilter = tf;
        dropletRimFilterCache.set(trackFid, tf);
      } else {
        if (tf.pw !== bw || tf.ph !== bh) {
          tf.filterEl.setAttribute('width', String(bw));
          tf.filterEl.setAttribute('height', String(bh));
          tf.feImg.setAttribute('width', String(bw));
          tf.feImg.setAttribute('height', String(bh));
          tf.pw = bw;
          tf.ph = bh;
        }
        if (tf.mapKey !== mapInfo.key) {
          tf.feImg.setAttribute('href', mapInfo.url);
          if (typeof tf.feImg.setAttributeNS === 'function') tf.feImg.setAttributeNS('http://www.w3.org/1999/xlink', 'href', mapInfo.url);
          tf.mapKey = mapInfo.key;
        }
      }
      return tf.id;
    }
    var cached = dropletRimFilterCache.get(mapInfo.key);
    if (cached) return cached.id;
    var fid = 'lg-droplet-prism-' + mapInfo.key;
    var created = createDropletPrismFilterNode(fid, bw, bh, mapInfo.url);
    if (!created) return '';
    created.mapKey = mapInfo.key;
    dropletRimFilterCache.set(mapInfo.key, created);
    return fid;
  }

  function getDropletCutoutSvgVar(w, h, rPx) {
    // 16px × 8px 分桶缓存，彻底避免弹簧形变每帧解码新的 SVG mask 纹理
    var qw = Math.max(32, Math.round((Number(w) || 96) / 16) * 16);
    var qh = Math.max(24, Math.round((Number(h) || 32) / 8) * 8);
    var qr = Math.max(6, Math.min(Math.floor(Math.min(qw, qh) * 0.5), Math.round((Number(rPx) || 14) / 2) * 2));
    var key = qw + 'x' + qh + 'r' + qr;
    var hit = dropletCutoutSvgCache.get(key);
    if (hit) return hit;
    if (dropletCutoutSvgCache.size >= 40) {
      dropletCutoutSvgCache.delete(dropletCutoutSvgCache.keys().next().value);
    }
    var svgStr = '<svg xmlns="http://www.w3.org/2000/svg" width="' + qw + '" height="' + qh + '" viewBox="0 0 ' + qw + ' ' + qh + '"><rect width="' + qw + '" height="' + qh + '" rx="' + qr + '" ry="' + qr + '" fill="#000"/></svg>';
    var val = 'url("data:image/svg+xml,' + encodeURIComponent(svgStr) + '")';
    dropletCutoutSvgCache.set(key, val);
    return val;
  }

  var SAFE_VISUAL_CHILD_CLASSES = ['nav-icon', 'nav-count', 'nav-note', 'ms-effort-head', 'ms-effort-badge', 'ob-mode-head', 'lg-sf-ico', 'mem-tab-badge', 'v2-op-tab-pill', 'pill', 'meta'];
  function cloneDropletVisualSubtree(node) {
    if (!node) return null;
    if (node.nodeType === 3) {
      return typeof document.createTextNode === 'function' ? document.createTextNode(node.textContent || '') : null;
    }
    if (node.nodeType && node.nodeType !== 1) return null;
    var rawTag = String(node.tagName || '').toLowerCase();
    if (!rawTag) return null;
    if (rawTag === 'svg' || node.namespaceURI === SVG_NS) {
      if (typeof node.cloneNode !== 'function') return null;
      try {
        var svgClone = node.cloneNode(true);
        if (svgClone && typeof svgClone.removeAttribute === 'function') svgClone.removeAttribute('id');
        if (svgClone && typeof svgClone.querySelectorAll === 'function') {
          svgClone.querySelectorAll('[id]').forEach(function (n) { n.removeAttribute('id'); });
        }
        return svgClone;
      } catch (e) { return null; }
    }
    if (node.classList && node.classList.contains && (node.classList.contains('ms-check-dot') || node.classList.contains('sidebar-drawer-dot'))) return null;
    var outTag = (rawTag === 'strong' || rawTag === 'small' || rawTag === 'em' || rawTag === 'b' || rawTag === 'div') ? rawTag : 'span';
    var el = document.createElement(outTag);
    if (node.classList && node.classList.contains) {
      for (var ci = 0; ci < SAFE_VISUAL_CHILD_CLASSES.length; ci++) {
        var sc = SAFE_VISUAL_CHILD_CLASSES[ci];
        if (node.classList.contains(sc)) el.classList.add(sc);
      }
    }
    var cNodes = node.childNodes;
    if (cNodes && cNodes.length > 0) {
      for (var i = 0; i < cNodes.length; i++) {
        var sub = cloneDropletVisualSubtree(cNodes[i]);
        if (sub && el.appendChild) el.appendChild(sub);
      }
    } else if (node.children && node.children.length > 0) {
      for (var j = 0; j < node.children.length; j++) {
        var subEl = cloneDropletVisualSubtree(node.children[j]);
        if (subEl && el.appendChild) el.appendChild(subEl);
      }
    } else if (node.textContent) {
      el.textContent = node.textContent;
    }
    return el;
  }

  function resolveOffsetWithinTrack(el, track) {
    var x = 0;
    var y = 0;
    var cur = el;
    var guard = 0;
    while (cur && cur !== track && guard < 8) {
      x += Number(cur.offsetLeft) || 0;
      y += Number(cur.offsetTop) || 0;
      var nextParent = cur.offsetParent;
      if (!nextParent || !track || (typeof track.contains === 'function' && nextParent !== track && !track.contains(nextParent))) {
        break;
      }
      cur = nextParent;
      guard += 1;
    }
    return { x: x, y: y };
  }

  function measureAndRebuildDropletScene(scene, items, track) {
    if (!scene) return { count: 0, boxes: [] };
    if (typeof scene.replaceChildren === 'function') scene.replaceChildren();
    else scene.innerHTML = '';
    var boxes = [];
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (!it || it.hidden || (it.style && it.style.display === 'none')) continue;
      var relPos = resolveOffsetWithinTrack(it, track);
      var ix = relPos.x;
      var iy = relPos.y;
      var iw = Number(it.offsetWidth) || 0;
      var ih = Number(it.offsetHeight) || 0;
      if (iw <= 0 || ih <= 0) continue;
      boxes.push({ el: it, x: ix, y: iy, w: iw, h: ih, cx: '', cy: '', cw: '', ch: '' });
      var clone = document.createElement('span');
      clone.className = 'lg-droplet-item';
      if (it.classList && it.classList.contains) {
        if (it.classList.contains('nav-item')) clone.classList.add('lg-di-nav');
        else if (it.classList.contains('nav-label')) clone.classList.add('lg-di-nav-label');
        else if (it.classList.contains('ms-effort-pill')) clone.classList.add('lg-di-effort');
        else if (it.classList.contains('sidebar-drawer-tab')) clone.classList.add('lg-di-drawer');
        else if (it.classList.contains('sess-filter-tab') || it.classList.contains('v2-op-tab')) { clone.classList.add('lg-di-seg'); clone.classList.add('lg-di-sess'); }
        else if ((it.dataset && it.dataset.obMode) || (typeof it.hasAttribute === 'function' && it.hasAttribute('data-ob-mode'))) { clone.classList.add('lg-di-seg'); clone.classList.add('lg-di-ob'); }
        else clone.classList.add('lg-di-seg');
      }
      clone.style.left = ix + 'px';
      clone.style.top = iy + 'px';
      clone.style.width = iw + 'px';
      clone.style.height = ih + 'px';
      var cNodes = it.childNodes;
      var appended = false;
      if (cNodes && cNodes.length > 0) {
        for (var k = 0; k < cNodes.length; k++) {
          var ch = cloneDropletVisualSubtree(cNodes[k]);
          if (ch && clone.appendChild) { clone.appendChild(ch); appended = true; }
        }
      } else if (it.children && it.children.length > 0) {
        for (var m = 0; m < it.children.length; m++) {
          var ch2 = cloneDropletVisualSubtree(it.children[m]);
          if (ch2 && clone.appendChild) { clone.appendChild(ch2); appended = true; }
        }
      }
      if (!appended && it.textContent) {
        clone.textContent = it.textContent;
      }
      scene.appendChild(clone);
    }
    return { count: boxes.length, boxes: boxes };
  }

  function clearTrackCutouts(rec) {
    if (!rec) return;
    if (rec.itemBoxes && rec.itemBoxes.length) {
      for (var bi = 0; bi < rec.itemBoxes.length; bi++) {
        var bx = rec.itemBoxes[bi];
        bx.cx = ''; bx.cy = ''; bx.cw = ''; bx.ch = '';
      }
    }
    if (!rec.maskedItems || !rec.maskedItems.size) return;
    rec.maskedItems.forEach(function (it) {
      if (!it) return;
      if (it.classList && it.classList.remove) it.classList.remove('is-lg-under-droplet');
      if (it.style && it.style.removeProperty) {
        it.style.removeProperty('--cut-x');
        it.style.removeProperty('--cut-y');
        it.style.removeProperty('--cut-w');
        it.style.removeProperty('--cut-h');
      }
    });
    rec.maskedItems.clear();
  }

  function syncDropletTextLens(track, cfg) {
    if (!track || typeof document.createElement !== 'function') return;
    var active = Boolean(cfg && cfg.active && !reducedMotion && !isGoogleDarkTheme());
    var rec = dropletTrackLensMap.get(track);
    if (!active) {
      if (rec) {
        rec.wasActive = false;
        if (rec.isLiveClass) {
          rec.isLiveClass = false;
          if (rec.lens && rec.lens.classList) rec.lens.classList.remove('is-live');
          if (track.classList && track.classList.remove) track.classList.remove('is-rim-lens-active');
        }
        clearTrackCutouts(rec);
      }
      return;
    }
    var w = Number(cfg.w) || 0;
    var h = Number(cfg.h) || 0;
    if (w < 16 || h < 14) return;
    var x = Number(cfg.x) || 0;
    var y = Number(cfg.y) || 0;
    var sx = Math.max(0.6, Number(cfg.sx) || 1);
    var sy = Math.max(0.6, Number(cfg.sy) || 1);
    var skewDeg = Number(cfg.skewDeg) || 0;
    var radiusPx = Math.max(6, Math.min(Math.min(w, h) * 0.5, Number(cfg.radiusPx) || 16));
    var filterW = Number(cfg.filterW) || w;
    var filterH = Number(cfg.filterH) || h;
    var items = (cfg.items && cfg.items.length) ? cfg.items : [];

    if (!rec) {
      var lens = document.createElement('span');
      lens.className = 'lg-droplet-lens';
      if (lens.setAttribute) lens.setAttribute('aria-hidden', 'true');
      var viewport = document.createElement('span');
      viewport.className = 'lg-droplet-viewport';
      var scene = document.createElement('span');
      scene.className = 'lg-droplet-scene';
      viewport.appendChild(scene);
      lens.appendChild(viewport);
      rec = {
        lens: lens,
        viewport: viewport,
        scene: scene,
        filterId: '',
        cutoutVar: '',
        wasActive: false,
        layoutSig: '',
        trackW: 0,
        trackH: 0,
        lastW: -1,
        lastH: -1,
        lastR: '',
        lastLensTf: '',
        lastSceneTf: '',
        isLiveClass: false,
        itemCount: 0,
        itemBoxes: [],
        maskedItems: new Set()
      };
      dropletTrackLensMap.set(track, rec);
    }
    if (rec.lens.parentElement !== track && typeof track.appendChild === 'function') {
      track.appendChild(rec.lens);
    }
    // 仅在单次手势/弹簧滑行首帧测量一次轨道几何，动画帧内 0 次 offsetLeft/offsetWidth 读取（彻底消灭 Forced Synchronous Reflow）
    if (!rec.wasActive) {
      var tw = Number(track.offsetWidth) || w;
      var th = Number(track.offsetHeight) || h;
      var firstTxt = items[0] ? String(items[0].textContent || '').slice(0, 12) : '';
      var lastTxt = items.length > 1 ? String(items[items.length - 1].textContent || '').slice(0, 12) : '';
      var sig = items.length + ':' + tw + 'x' + th + ':' + firstTxt + ':' + lastTxt;
      if (rec.layoutSig !== sig || !rec.itemBoxes.length) {
        rec.scene.style.width = tw + 'px';
        rec.scene.style.height = th + 'px';
        var built = measureAndRebuildDropletScene(rec.scene, items, track);
        rec.itemCount = built.count;
        rec.itemBoxes = built.boxes;
        rec.trackW = tw;
        rec.trackH = th;
        rec.layoutSig = sig;
      }
      rec.wasActive = true;
    }
    if (rec.itemCount <= 0) {
      rec.isLiveClass = false;
      rec.lens.classList.remove('is-live');
      clearTrackCutouts(rec);
      return;
    }

    // v3.5.0-beta.40: 将 .lg-droplet-lens 布局宽高与 <feImage> 严格同步锁定在 24px × 8px 分桶尺寸，
    // 桶内亚像素插值全量折叠进 GPU compositor scale(effSx, effSy)，既保持左右双侧斯涅尔弧边 1:1 像素对齐，又实现桶内 0 次 layout/filter 变更
    var mapInfo = ensureDropletRimMap(filterW, filterH, radiusPx);
    var bw = mapInfo ? mapInfo.qw : Math.max(16, Math.round(w));
    var bh = mapInfo ? mapInfo.qh : Math.max(14, Math.round(h));
    if (rec.lastW !== bw) { rec.lens.style.width = bw + 'px'; rec.lastW = bw; }
    if (rec.lastH !== bh) { rec.lens.style.height = bh + 'px'; rec.lastH = bh; }
    var brx = (radiusPx * bw) / Math.max(1, w);
    var bry = (radiusPx * bh) / Math.max(1, h);
    var rKey = Math.round(brx * 5) + ':' + Math.round(bry * 5);
    if (rec.lastR !== rKey) {
      rec.lens.style.borderRadius = brx.toFixed(1) + 'px / ' + bry.toFixed(1) + 'px';
      rec.lastR = rKey;
    }

    var fid = ensureDropletRimFilter(bw, bh, radiusPx, rec);
    if (fid) {
      if (rec.filterId !== fid) {
        rec.viewport.style.filter = 'url(#' + fid + ')';
        rec.viewport.classList.remove('is-css-prism-fallback');
        rec.filterId = fid;
      }
    } else {
      if (rec.filterId !== 'css-fallback') {
        rec.viewport.style.filter = '';
        rec.viewport.classList.add('is-css-prism-fallback');
        rec.filterId = 'css-fallback';
      }
    }
    var cx = x + w * 0.5;
    var cy = y + h * 0.5;
    var effSx = (w * sx) / bw;
    var effSy = (h * sy) / bh;
    var lx = cx - bw * 0.5;
    var ly = cy - bh * 0.5;
    var nextLensTf = 'translate3d(' + lx.toFixed(2) + 'px,' + ly.toFixed(2) + 'px,0) scale(' + effSx.toFixed(4) + ',' + effSy.toFixed(4) + ')' + (Math.abs(skewDeg) >= 0.02 ? (' skewX(' + skewDeg.toFixed(2) + 'deg)') : '');
    if (rec.lastLensTf !== nextLensTf) {
      rec.lastLensTf = nextLensTf;
      rec.lens.style.transform = nextLensTf;
    }

    // 中心锚定等比凸透镜微放大 (1.042x) 并精确抵消桶缩放与果冻弹性形变/倾角
    var mag = 1.042;
    var invSx = mag / effSx;
    var invSy = mag / effSy;
    var txScene = bw * 0.5 - invSx * cx;
    var tyScene = bh * 0.5 - invSy * cy;
    var nextSceneTf = (Math.abs(skewDeg) >= 0.02 ? ('skewX(' + (-skewDeg).toFixed(2) + 'deg) ') : '') +
      'translate3d(' + txScene.toFixed(2) + 'px,' + tyScene.toFixed(2) + 'px,0) scale(' + invSx.toFixed(4) + ',' + invSy.toFixed(4) + ')';
    if (rec.lastSceneTf !== nextSceneTf) {
      rec.lastSceneTf = nextSceneTf;
      rec.scene.style.transform = nextSceneTf;
    }

    if (!rec.isLiveClass) {
      rec.isLiveClass = true;
      rec.lens.classList.add('is-live');
      if (track.classList && track.classList.add) track.classList.add('is-rim-lens-active');
    }

    // 纯内存 AABB 碰撞检测（0 DOM layout 读取）更新胶囊圆角 XOR 镂空坐标
    var visW = w * sx;
    var visH = h * sy;
    var visX = cx - visW * 0.5;
    var visY = cy - visH * 0.5;
    var visR = radiusPx * Math.min(sx, sy);
    var cutVar = getDropletCutoutSvgVar(visW, visH, visR);
    if (rec.cutoutVar !== cutVar && track.style && track.style.setProperty) {
      track.style.setProperty('--lg-cutout-svg', cutVar);
      rec.cutoutVar = cutVar;
    }
    var nextMasked = new Set();
    var boxes = rec.itemBoxes;
    var cutWStr = Math.round(visW) + 'px';
    var cutHStr = Math.round(visH) + 'px';
    for (var ii = 0; ii < boxes.length; ii++) {
      var b = boxes[ii];
      var item = b.el;
      var overlaps = (b.x < visX + visW - 0.5) && (b.x + b.w > visX + 0.5) && (b.y < visY + visH - 0.5) && (b.y + b.h > visY + 0.5);
      if (overlaps) {
        nextMasked.add(item);
        if (!rec.maskedItems.has(item)) {
          rec.maskedItems.add(item);
          if (item.classList && item.classList.add) item.classList.add('is-lg-under-droplet');
        }
        if (item.style && item.style.setProperty) {
          var cutXStr = Math.round(visX - b.x) + 'px';
          var cutYStr = Math.round(visY - b.y) + 'px';
          if (b.cx !== cutXStr) { item.style.setProperty('--cut-x', cutXStr); b.cx = cutXStr; }
          if (b.cy !== cutYStr) { item.style.setProperty('--cut-y', cutYStr); b.cy = cutYStr; }
          if (b.cw !== cutWStr) { item.style.setProperty('--cut-w', cutWStr); b.cw = cutWStr; }
          if (b.ch !== cutHStr) { item.style.setProperty('--cut-h', cutHStr); b.ch = cutHStr; }
        }
      } else if (b.cx) {
        b.cx = ''; b.cy = ''; b.cw = ''; b.ch = '';
      }
    }
    rec.maskedItems.forEach(function (oldIt) {
      if (!nextMasked.has(oldIt)) {
        if (oldIt.classList && oldIt.classList.remove) oldIt.classList.remove('is-lg-under-droplet');
        if (oldIt.style && oldIt.style.removeProperty) {
          oldIt.style.removeProperty('--cut-x');
          oldIt.style.removeProperty('--cut-y');
          oldIt.style.removeProperty('--cut-w');
          oldIt.style.removeProperty('--cut-h');
        }
        rec.maskedItems.delete(oldIt);
      }
    });
  }

  // 空闲时间片分批预热二级菜单全宽分段桶（96px ~ 480px）与侧边栏尺寸桶，确保任意二级标签首次滑动 0ms 零贴图编码卡顿
  if (typeof setTimeout === 'function' && !isGoogleDarkTheme() && !reducedMotion) {
    var PREWARM_BUCKETS = [
      [96, 32, 16], [120, 32, 16], [144, 32, 16], [216, 32, 12],
      [168, 32, 16], [192, 32, 16], [216, 32, 16], [240, 32, 16],
      [288, 32, 16], [336, 32, 16], [384, 32, 16], [480, 32, 16]
    ];
    var prewarmIdx = 0;
    var pumpPrewarmSlice = function () {
      try {
        if (isGoogleDarkTheme() || reducedMotion) return;
        var end = Math.min(PREWARM_BUCKETS.length, prewarmIdx + 3);
        for (; prewarmIdx < end; prewarmIdx++) {
          var bk = PREWARM_BUCKETS[prewarmIdx];
          ensureDropletRimMap(bk[0], bk[1], bk[2]);
        }
        if (prewarmIdx < PREWARM_BUCKETS.length) {
          setTimeout(pumpPrewarmSlice, 22);
        }
      } catch (e) {}
    };
    setTimeout(pumpPrewarmSlice, 120);
  }

  window.__lgSyncDropletLens = syncDropletTextLens;
  window.__lgDropletTextOptics = {
    sync: syncDropletTextLens,
    ensureFilter: ensureDropletRimFilter,
    computeScales: computeDropletRimTripletScales,
    generateRimMapUrl: generateDropletSquircleRimMapUrl,
    getTrackRecord: function (track) { return dropletTrackLensMap.get(track) || null; }
  };

  buildCapsuleDisplacementMap(opts.svgScale, false);

  // ── 2. 轮廓体积光（Volumetric Light）+ 真二阶胡克定律弹簧引擎（2nd-Order Hooke's Law Spring）+ 邻板互照 ──
  if (reducedMotion) {
    document.documentElement.classList.add('spring-reduced-motion');
  }
  var vlWrap = document.getElementById('lgVolumetric');
  function emitVolumetricLight(btn) {
    if (reducedMotion || isGoogleDarkTheme() || !vlWrap || !btn || !btn.getBoundingClientRect) return;
    if (document.querySelector && document.querySelector('.modal-overlay.open, .cat-modal-backdrop:not([hidden])')) return;
    var r = btn.getBoundingClientRect();
    if (r.width < 10 || r.height < 10) return;
    vlWrap.style.left = Math.round(r.left + r.width / 2) + 'px';
    vlWrap.style.top = Math.round(r.top + r.height / 2) + 'px';
    var sx = Math.max(0.18, (r.width * 2.6) / 900).toFixed(3);
    var sy = Math.max(0.14, (r.height * 2.6) / 900).toFixed(3);
    vlWrap.style.transform = 'scale(' + sx + ',' + sy + ')';
    vlWrap.classList.remove('is-playing');
    void vlWrap.offsetWidth;
    vlWrap.classList.add('is-playing');
  }

  // 二阶欠阻尼胡克弹簧求解器：统一赋能右侧全部独立按钮、模式选择卡、基座模型卡、指标链接卡、预设卡与人格项
  // （已挂载液态玻璃滑动胶囊的 #mainNav.has-lg-nav-thumb 与 .has-lg-thumb 轨道内选项不再叠加按钮框按压底影，严格遵循 Apple 无底框水滴滑轨规范）
  var SPRING_SEL = 'button:not(:disabled):not(.ms-effort-pill):not(.live-tools-summary), .metric-link, .persona-item, .v2-preset-card, .tag';
  var SPRING_CARD_BTN_SEL = '.mode-row > button, .ms-model-card, .ms-scope-item, .ov-live-item, .metric-link, .ob-preset-card, .v2-preset-card, .ob-mode-tabs > button, .persona-item';
  var CARD_EASE_OUT_SEL = '.card, .ms-effort-pill, .v2-tool-item';
  function isSliderTrackManagedButton(el) {
    var p = el && el.parentElement;
    var depth = 0;
    while (p && depth < 4) {
      if (p.classList && typeof p.classList.contains === 'function') {
        if (p.classList.contains('has-lg-nav-thumb') || p.classList.contains('has-lg-thumb')) return true;
      }
      p = p.parentElement;
      depth += 1;
    }
    return false;
  }
  function isCardEaseElement(el) {
    return Boolean((el && el.matches && el.matches(CARD_EASE_OUT_SEL)) || isSliderTrackManagedButton(el));
  }
  var springStates = new WeakMap();
  var activeSprings = new Set();
  var springRaf = 0;
  var springLastT = 0;
  var hoveredSpringEl = null;
  var pressedSpringEl = null;
  var pressedCardGlowEl = null;

  var PRESS_AFTERGLOW_MS = 240;
  var pressAfterglowTimers = new WeakMap();
  var capsuleGlowTimers = new WeakMap();

  var CONCENTRIC_INLINE_BTN_SEL = '.mem-sub-tab, .v2-hub-tabs > button, .v2-hub-filters > button, .mem-filter-pill, .live-outcome-chip, .mem-star-zoom-btn, .mem-star-zoom-readout, .mem-tag-chip > button, .bg-tone-tab, .bg-fit-tab, .text-button, .bg-slider-inline-reset, .lg-media-capsule > button, .lg-seg-pills > button, .lg-tag-seg > button, .sess-detail-chevron, .sess-drawer-close';

  function resolveParentCapsuleGroup(el) {
    var p = el && el.parentElement;
    if (!p || !p.classList || typeof p.classList.contains !== 'function') return null;
    if (p.classList.contains('lg-capsule-group') || p.classList.contains('lg-media-capsule') || p.classList.contains('lg-seg-pills') || p.classList.contains('lg-tag-seg')) {
      return p;
    }
    return null;
  }

  function isConcentricInlineControl(el) {
    if (!el) return false;
    if (resolveParentCapsuleGroup(el)) return true;
    return Boolean(el.matches && el.matches(CONCENTRIC_INLINE_BTN_SEL));
  }

  function setPressSpecularCoords(el, clientX, clientY) {
    if (!el || !el.getBoundingClientRect || !el.style) return;
    var prevTid = pressAfterglowTimers.get(el);
    if (prevTid) {
      clearTimeout(prevTid);
      pressAfterglowTimers.delete(el);
    }
    if (el.classList) el.classList.remove('is-press-afterglow');
    var r = el.getBoundingClientRect();
    if (!r || r.width <= 0 || r.height <= 0) return;
    var px = Math.max(0, Math.min(100, ((clientX - r.left) / r.width) * 100));
    var py = Math.max(0, Math.min(100, ((clientY - r.top) / r.height) * 100));
    el.style.setProperty('--press-x', px.toFixed(1) + '%');
    el.style.setProperty('--press-y', py.toFixed(1) + '%');
    el.style.setProperty('--press-boost', '1');
    var capGroup = resolveParentCapsuleGroup(el);
    if (capGroup && capGroup.getBoundingClientRect && capGroup.style) {
      var prevCapTid = capsuleGlowTimers.get(capGroup);
      if (prevCapTid) {
        clearTimeout(prevCapTid);
        capsuleGlowTimers.delete(capGroup);
      }
      var gr = capGroup.getBoundingClientRect();
      if (gr && gr.width > 0 && gr.height > 0) {
        var gx = Math.max(0, Math.min(100, ((clientX - gr.left) / gr.width) * 100));
        var gy = Math.max(0, Math.min(100, ((clientY - gr.top) / gr.height) * 100));
        capGroup.style.setProperty('--cap-press-x', gx.toFixed(1) + '%');
        capGroup.style.setProperty('--cap-press-y', gy.toFixed(1) + '%');
      }
      capGroup.classList.remove('is-capsule-afterglow');
      capGroup.classList.add('is-capsule-pressing');
    }
  }
  function clearPressSpecularCoords(el) {
    if (!el || !el.style) return;
    el.style.removeProperty('--press-boost');
    var prevTid = pressAfterglowTimers.get(el);
    if (prevTid) {
      clearTimeout(prevTid);
      pressAfterglowTimers.delete(el);
    }
    var capGroup = resolveParentCapsuleGroup(el);
    if (reducedMotion || isGoogleDarkTheme()) {
      if (el.classList) el.classList.remove('is-press-afterglow');
      el.style.removeProperty('--press-x');
      el.style.removeProperty('--press-y');
      if (capGroup) {
        capGroup.classList.remove('is-capsule-pressing', 'is-capsule-afterglow');
        if (capGroup.style) {
          capGroup.style.removeProperty('--cap-press-x');
          capGroup.style.removeProperty('--cap-press-y');
        }
      }
      return;
    }
    if (el.classList) el.classList.add('is-press-afterglow');
    var tid = setTimeout(function () {
      pressAfterglowTimers.delete(el);
      if (el.classList) el.classList.remove('is-press-afterglow');
      el.style.removeProperty('--press-x');
      el.style.removeProperty('--press-y');
    }, PRESS_AFTERGLOW_MS);
    pressAfterglowTimers.set(el, tid);
    if (capGroup) {
      var prevCapTid = capsuleGlowTimers.get(capGroup);
      if (prevCapTid) clearTimeout(prevCapTid);
      capGroup.classList.remove('is-capsule-pressing');
      capGroup.classList.add('is-capsule-afterglow');
      var ctid = setTimeout(function () {
        capsuleGlowTimers.delete(capGroup);
        capGroup.classList.remove('is-capsule-afterglow');
        if (capGroup.style) {
          capGroup.style.removeProperty('--cap-press-x');
          capGroup.style.removeProperty('--cap-press-y');
        }
      }, PRESS_AFTERGLOW_MS);
      capsuleGlowTimers.set(capGroup, ctid);
    }
  }

  function getSpringProfile(el) {
    if (isConcentricInlineControl(el)) {
      return {
        k: 580, c: 42.0,
        hover: { tx: 0, ty: 0, sx: 1.0, sy: 1.0, magX: 0, magY: 0 },
        hoverKick: { vy: 0, vsx: 0, vsy: 0 },
        press: { tx: 0, ty: 0, sx: 0.94, sy: 0.94 },
        downVel: { vx: 0, vy: 0, vsx: -0.36, vsy: -0.36 },
        upVel: { vx: 0, vy: 0, vsx: 0.42, vsy: 0.42 }
      };
    }
    if (el.classList && el.classList.contains('nav-item')) {
      return {
        k: 480, c: 17.8,
        hover: { tx: 4.5, ty: 0, sx: 1.025, sy: 1.025, magX: 2.2, magY: 1.4 },
        hoverKick: { vy: -16, vsx: 0.24, vsy: 0.24 },
        press: { tx: 2.0, ty: 1.0, sx: 0.962, sy: 0.930 },
        downVel: { vx: -22, vy: 26, vsx: -0.95, vsy: -1.35 },
        upVel: { vx: 78, vy: -28, vsx: 1.65, vsy: 2.05 }
      };
    }
    if (el.classList && el.classList.contains('aq-select-option')) {
      return {
        k: 520, c: 14.8,
        hover: { tx: 2.0, ty: -0.6, sx: 1.022, sy: 1.036, magX: 1.4, magY: 1.2 },
        hoverKick: { vy: -18, vsx: 0.24, vsy: 0.38 },
        press: { tx: 1.0, ty: 1.4, sx: 1.032, sy: 0.925 },
        downVel: { vx: 0, vy: 46, vsx: 0.72, vsy: -1.95 },
        upVel: { vx: 24, vy: -96, vsx: -0.82, vsy: 2.75 }
      };
    }
    if (el.classList && el.classList.contains('aq-select-trigger')) {
      return {
        k: 540, c: 28.0,
        hover: { tx: 0, ty: -0.6, sx: 1.008, sy: 1.010, magX: 0.4, magY: 0.3 },
        hoverKick: { vy: -8, vsx: 0.08, vsy: 0.10 },
        press: { tx: 0, ty: 0.8, sx: 0.985, sy: 0.976 },
        downVel: { vx: 0, vy: 28, vsx: -0.32, vsy: -0.55 },
        upVel: { vx: 0, vy: -48, vsx: 0.42, vsy: 0.68 }
      };
    }
    if (el.classList && el.classList.contains('mem-member-item')) {
      return {
        k: 520, c: 26.5,
        hover: { tx: 0, ty: -1.0, sx: 1.010, sy: 1.012, magX: 0.6, magY: 0.5 },
        hoverKick: { vy: -12, vsx: 0.10, vsy: 0.14 },
        press: { tx: 0, ty: 1.0, sx: 0.984, sy: 0.974 },
        downVel: { vx: 0, vy: 32, vsx: -0.35, vsy: -0.65 },
        upVel: { vx: 0, vy: -56, vsx: 0.45, vsy: 0.78 }
      };
    }
    if (el.tagName === 'BUTTON' && el.closest && el.closest('.search-results')) {
      return {
        k: 540, c: 28.0,
        hover: { tx: 0, ty: -1.0, sx: 1.010, sy: 1.012, magX: 0.5, magY: 0.4 },
        hoverKick: { vy: -12, vsx: 0.10, vsy: 0.14 },
        press: { tx: 0, ty: 1.0, sx: 0.985, sy: 0.985 },
        downVel: { vx: 0, vy: 32, vsx: -0.38, vsy: -0.38 },
        upVel: { vx: 0, vy: -58, vsx: 0.44, vsy: 0.44 }
      };
    }
    if (el.classList && el.classList.contains('ov-ch-row')) {
      return {
        k: 520, c: 24.5,
        hover: { tx: 0, ty: -1.4, sx: 1.018, sy: 1.022, magX: 1.8, magY: 1.2 },
        hoverKick: { vy: -18, vsx: 0.18, vsy: 0.22 },
        press: { tx: 0, ty: 1.2, sx: 0.978, sy: 0.962 },
        downVel: { vx: 0, vy: 38, vsx: -0.45, vsy: -0.95 },
        upVel: { vx: 0, vy: -76, vsx: 0.58, vsy: 1.15 }
      };
    }
    if (el.matches && el.matches(SPRING_CARD_BTN_SEL)) {
      return {
        k: 490, c: 23.5,
        hover: { tx: 0, ty: -2.4, sx: 1.020, sy: 1.020, magX: 2.8, magY: 1.8 },
        hoverKick: { vy: -22, vsx: 0.24, vsy: 0.24 },
        press: { tx: 0, ty: 1.6, sx: 0.982, sy: 0.968 },
        downVel: { vx: 0, vy: 44, vsx: -0.48, vsy: -0.95 },
        upVel: { vx: 0, vy: -88, vsx: 0.62, vsy: 1.18 }
      };
    }
    return {
      k: 500, c: 16.5,
      hover: { tx: 0, ty: -2.2, sx: 1.048, sy: 1.048, magX: 4.0, magY: 2.6 },
      hoverKick: { vy: -28, vsx: 0.36, vsy: 0.36 },
      press: { tx: 0, ty: 2.2, sx: 1.075, sy: 0.885 },
      downVel: { vx: 0, vy: 68, vsx: 1.35, vsy: -2.15 },
      upVel: { vx: 0, vy: -128, vsx: -1.85, vsy: 2.95 }
    };
  }

  window.__lgGetSpringProfile = getSpringProfile;
  function ensureSpring(el) {
    var st = springStates.get(el);
    if (!st) {
      st = {
        el: el,
        prof: getSpringProfile(el),
        tx: 0, ty: 0, sx: 1, sy: 1,
        vx: 0, vy: 0, vsx: 0, vsy: 0,
        ttx: 0, tty: 0, tsx: 1, tsy: 1,
        magOx: 0, magOy: 0,
        hovered: false,
        pressed: false
      };
      springStates.set(el, st);
    } else {
      st.prof = getSpringProfile(el);
    }
    return st;
  }

  function syncSpringTarget(st) {
    var p = st.prof;
    if (st.pressed) {
      st.ttx = p.press.tx + st.magOx * 0.35;
      st.tty = p.press.ty + st.magOy * 0.35;
      st.tsx = p.press.sx;
      st.tsy = p.press.sy;
    } else if (st.hovered) {
      st.ttx = p.hover.tx + st.magOx;
      st.tty = p.hover.ty + st.magOy;
      st.tsx = p.hover.sx;
      st.tsy = p.hover.sy;
    } else {
      st.ttx = 0;
      st.tty = 0;
      st.tsx = 1;
      st.tsy = 1;
    }
  }

  function wakeSpring(st) {
    if (reducedMotion || isMagneticDisabled() || !st || !st.el) return;
    activeSprings.add(st);
    if (!springRaf) {
      springLastT = performance.now();
      springRaf = requestAnimationFrame(stepSprings);
    }
  }

  function resetAllSprings() {
    if (springRaf) {
      cancelAnimationFrame(springRaf);
      springRaf = 0;
    }
    hoveredSpringEl = null;
    pressedSpringEl = null;
    if (pressedCardGlowEl) {
      pressedCardGlowEl.removeAttribute('data-card-pressed');
      pressedCardGlowEl.__lgLastLitO = '0';
      pressedCardGlowEl.style.setProperty('--lit-o', '0');
      pressedCardGlowEl = null;
    }
    activeSprings.forEach(function (st) {
      if (st.el) {
        st.el.style.transform = '';
        st.el.removeAttribute('data-spring-pressed');
        clearPressSpecularCoords(st.el);
      }
      st.tx = 0; st.ty = 0; st.sx = 1; st.sy = 1;
      st.vx = 0; st.vy = 0; st.vsx = 0; st.vsy = 0;
      st.magOx = 0; st.magOy = 0;
      st.hovered = false;
      st.pressed = false;
    });
    activeSprings.clear();
  }

  function stepSprings(now) {
    var rawDt = (now - springLastT) / 1000;
    springLastT = now;
    var dt = Math.min(0.032, Math.max(0.001, rawDt || 0.016));
    var subDt = dt * 0.5;

    activeSprings.forEach(function (st) {
      var el = st.el;
      if (!el || !el.isConnected || el.disabled) {
        if (el) {
          el.style.transform = '';
          el.removeAttribute('data-spring-pressed');
        }
        st.hovered = false;
        st.pressed = false;
        activeSprings.delete(st);
        return;
      }
      var k = st.prof.k;
      var c = st.prof.c;
      for (var step = 0; step < 2; step++) {
        st.vx += (-k * (st.tx - st.ttx) - c * st.vx) * subDt;
        st.tx += st.vx * subDt;
        st.vy += (-k * (st.ty - st.tty) - c * st.vy) * subDt;
        st.ty += st.vy * subDt;
        st.vsx += (-k * (st.sx - st.tsx) - c * st.vsx) * subDt;
        st.sx += st.vsx * subDt;
        st.vsy += (-k * (st.sy - st.tsy) - c * st.vsy) * subDt;
        st.sy += st.vsy * subDt;
      }

      var sxClamped = Math.max(0.72, Math.min(1.28, st.sx));
      var syClamped = Math.max(0.72, Math.min(1.28, st.sy));
      var atRest =
        !st.hovered &&
        !st.pressed &&
        Math.abs(st.tx) < 0.06 &&
        Math.abs(st.ty) < 0.06 &&
        Math.abs(st.sx - 1) < 0.0008 &&
        Math.abs(st.sy - 1) < 0.0008 &&
        Math.abs(st.vx) < 0.4 &&
        Math.abs(st.vy) < 0.4 &&
        Math.abs(st.vsx) < 0.005 &&
        Math.abs(st.vsy) < 0.005;

      if (atRest) {
        st.tx = 0; st.ty = 0; st.sx = 1; st.sy = 1;
        st.vx = 0; st.vy = 0; st.vsx = 0; st.vsy = 0;
        el.style.transform = '';
        activeSprings.delete(st);
      } else {
        el.style.transform =
          'translate3d(' + st.tx.toFixed(2) + 'px,' + st.ty.toFixed(2) + 'px,0) ' +
          'scale(' + sxClamped.toFixed(4) + ',' + syClamped.toFixed(4) + ')';
      }
    });

    if (activeSprings.size > 0) {
      springRaf = requestAnimationFrame(stepSprings);
    } else {
      springRaf = 0;
    }
  }

  document.addEventListener('pointerover', function (ev) {
    if (reducedMotion || isMagneticDisabled() || ev.pointerType === 'touch' || !ev.target || !ev.target.closest) return;
    var btn = ev.target.closest(SPRING_SEL);
    if (!btn || isCardEaseElement(btn) || isConcentricInlineControl(btn)) return;
    if (ev.relatedTarget && btn.contains(ev.relatedTarget)) return;
    hoveredSpringEl = btn;
    btn.classList.remove('is-stagger-pop');
    var st = ensureSpring(btn);
    if (!st.hovered) {
      st.hovered = true;
      // 轻巧悬停果冻起跳微脉冲（按控件各自 profile 注入欠阻尼初速度）
      var hk = st.prof.hoverKick || { vy: -22, vsx: 0.28, vsy: 0.28 };
      st.vy += hk.vy;
      st.vsx += hk.vsx;
      st.vsy += hk.vsy;
    }
    syncSpringTarget(st);
    wakeSpring(st);
  }, { passive: true });

  document.addEventListener('pointerout', function (ev) {
    if (reducedMotion || isMagneticDisabled() || !ev.target || !ev.target.closest) return;
    var btn = ev.target.closest(SPRING_SEL);
    if (!btn || isCardEaseElement(btn)) return;
    if (ev.relatedTarget && btn.contains(ev.relatedTarget)) return;
    if (hoveredSpringEl === btn) hoveredSpringEl = null;
    var st = springStates.get(btn);
    if (!st) return;
    st.hovered = false;
    st.magOx = 0;
    st.magOy = 0;
    btn.style.removeProperty('--hover-lit');
    syncSpringTarget(st);
    wakeSpring(st);
  }, { passive: true });

  document.addEventListener('pointerdown', function (ev) {
    if (isGoogleDarkTheme() || ev.button !== 0 || !ev.target || !ev.target.closest) return;
    var inStarmapCanvas = Boolean(ev.target.closest('.mem-starmap-canvas-wrap'));
    var hitCard = inStarmapCanvas ? null : ev.target.closest('.overview-summary .metric, .card');
    if (hitCard && !reducedMotion) {
      var hcr = hitCard.getBoundingClientRect();
      if (hcr && hcr.width > 0 && hcr.height > 0) {
        var pressLx = Math.round(ev.clientX - hcr.left) + 'px';
        var pressLy = Math.round(ev.clientY - hcr.top) + 'px';
        hitCard.__lgLastLx = pressLx;
        hitCard.__lgLastLy = pressLy;
        hitCard.style.setProperty('--lx', pressLx);
        hitCard.style.setProperty('--ly', pressLy);
        var isMetricCard = hitCard.matches && hitCard.matches('.overview-summary .metric');
        var pressLit = isMetricCard ? '0.56' : '0.32';
        hitCard.__lgLastLitO = pressLit;
        hitCard.style.setProperty('--lit-o', pressLit);
        hitCard.setAttribute('data-card-pressed', '1');
        pressedCardGlowEl = hitCard;
        var releaseCardGlow = function () {
          window.removeEventListener('pointerup', releaseCardGlow, true);
          window.removeEventListener('pointercancel', releaseCardGlow, true);
          hitCard.removeAttribute('data-card-pressed');
          if (pressedCardGlowEl === hitCard) pressedCardGlowEl = null;
          var stillHover = (isMetricCard && lastLitMetric === hitCard) || (!isMetricCard && lastLitCard === hitCard);
          var nextLit = stillHover ? (isMetricCard ? '0.36' : '0.18') : '0';
          hitCard.__lgLastLitO = nextLit;
          hitCard.style.setProperty('--lit-o', nextLit);
        };
        window.addEventListener('pointerup', releaseCardGlow, true);
        window.addEventListener('pointercancel', releaseCardGlow, true);
      }
    }

    var btn = ev.target.closest(SPRING_SEL);
    if (!btn || isCardEaseElement(btn)) return;
    var opensUpdaterModal = btn.id === 'openUpdaterBtn' || Boolean(btn.dataset && btn.dataset.triggerClick === 'openUpdaterBtn');
    if (
      !opensUpdaterModal &&
      (btn.classList.contains('primary')
      || (btn.matches && btn.matches('.mode-row > button, .ms-model-card, .ob-preset-card, .v2-preset-card')))
    ) {
      emitVolumetricLight(btn);
    }
    if (!btn.classList || !btn.classList.contains('nav-item')) {
      setPressSpecularCoords(btn, ev.clientX, ev.clientY);
    }
    if (reducedMotion || isMagneticDisabled()) {
      btn.setAttribute('data-spring-pressed', '1');
      var simpleRel = function () {
        window.removeEventListener('pointerup', simpleRel, true);
        window.removeEventListener('pointercancel', simpleRel, true);
        btn.removeAttribute('data-spring-pressed');
        clearPressSpecularCoords(btn);
      };
      window.addEventListener('pointerup', simpleRel, true);
      window.addEventListener('pointercancel', simpleRel, true);
      return;
    }

    btn.classList.remove('is-stagger-pop');
    var st = ensureSpring(btn);
    st.pressed = true;
    pressedSpringEl = btn;
    btn.setAttribute('data-spring-pressed', '1');
    st.vx += st.prof.downVel.vx;
    st.vy += st.prof.downVel.vy;
    st.vsx += st.prof.downVel.vsx;
    st.vsy += st.prof.downVel.vsy;
    syncSpringTarget(st);
    wakeSpring(st);

    var release = function (upEv) {
      window.removeEventListener('pointerup', release, true);
      window.removeEventListener('pointercancel', release, true);
      btn.removeAttribute('data-spring-pressed');
      clearPressSpecularCoords(btn);
      if (pressedSpringEl === btn) pressedSpringEl = null;
      if (!st.pressed) return;
      st.pressed = false;
      if (upEv && upEv.type === 'pointercancel') {
        st.hovered = false;
        st.magOx = 0;
        st.magOy = 0;
      } else {
        st.vx += st.prof.upVel.vx;
        st.vy += st.prof.upVel.vy;
        st.vsx += st.prof.upVel.vsx;
        st.vsy += st.prof.upVel.vsy;
      }
      syncSpringTarget(st);
      wakeSpring(st);
    };
    window.addEventListener('pointerup', release, true);
    window.addEventListener('pointercancel', release, true);
  }, { passive: true });

  // 键盘 Space / Enter 操作按钮时同步触发弹簧按压与回弹
  document.addEventListener('keydown', function (ev) {
    if (reducedMotion || isMagneticDisabled() || ev.repeat || (ev.key !== 'Enter' && ev.key !== ' ')) return;
    var el = document.activeElement;
    if (!el || !el.matches || !el.matches(SPRING_SEL)) return;
    var st = ensureSpring(el);
    st.pressed = true;
    el.setAttribute('data-spring-pressed', '1');
    if (el.style) {
      el.style.setProperty('--press-x', '50%');
      el.style.setProperty('--press-y', '20%');
      el.style.setProperty('--press-boost', '1');
    }
    st.vy += st.prof.downVel.vy * 0.8;
    st.vsx += st.prof.downVel.vsx * 0.8;
    st.vsy += st.prof.downVel.vsy * 0.8;
    syncSpringTarget(st);
    wakeSpring(st);
  });
  document.addEventListener('keyup', function (ev) {
    if (reducedMotion || isMagneticDisabled() || (ev.key !== 'Enter' && ev.key !== ' ')) return;
    var el = document.activeElement;
    if (!el || !el.matches || !el.matches(SPRING_SEL)) return;
    var st = springStates.get(el);
    if (!st || !st.pressed) return;
    st.pressed = false;
    el.removeAttribute('data-spring-pressed');
    clearPressSpecularCoords(el);
    st.vy += st.prof.upVel.vy * 0.85;
    st.vsx += st.prof.upVel.vsx * 0.85;
    st.vsy += st.prof.upVel.vsy * 0.85;
    syncSpringTarget(st);
    wakeSpring(st);
  });

  // ── 2b. Apple iOS 26 / Kyant0 LiquidToggle 液滴拨杆开关物理引擎（110ms/330ms 非对称临界阻尼弹簧 + 1.68×1.52 扁椭球放大 + 滞后 gelSpring + 内部轨道折射）──
  (function initLiquidToggleEngine() {
    var EXCLUDED_CHK_SEL = '[data-slang-select], [data-sticker-select], #slangCandidateSelectAll, #slangConfirmedSelectAll, #slangRejectedSelectAll, .sticker-select-check';
    var toggleStates = new WeakMap();
    var activeToggles = new Set();
    var toggleRaf = 0;
    var toggleLastT = 0;
    var activeDrag = null;
    var suppressedClickInput = null;
    var suppressedClickUntil = 0;
    var K_POS = 430;
    var D_POS = 23.5;
    var K_DRAG = 820;
    var D_DRAG = 44.0;
    // shayann07/liquidglass: 按下 ~110ms 快速成形为 HeldLens (c=2*sqrt(k) 临界阻尼零缩放过冲)，松手 ~330ms 从容消融回停驻态
    var K_PRESS_FORM = 1850;
    var D_PRESS_FORM = 86.0;
    var K_PRESS_SUB = 210;
    var D_PRESS_SUB = 29.0;
    var K_GEL = 240;
    var D_GEL = 31.0;
    var K_SCALE = 560;
    var D_SCALE = 47.3;
    var K_SKEW = 330;
    var D_SKEW = 20.5;
    var MAX_OVER_P = 0.20;
    var OVER_TAU_PX = 22.0;

    function isToggleBypassed() {
      if (reducedMotion || isGoogleDarkTheme()) return true;
      var root = document.documentElement;
      return Boolean(root && root.classList && root.classList.contains('spring-reduced-motion'));
    }
    function isNoMag() {
      return Boolean(document.documentElement && document.documentElement.dataset && document.documentElement.dataset.noMagnetic === '1');
    }
    function resolveToggleTarget(target, allowDisabled) {
      if (!target || !target.closest) return null;
      var v2Wrap = target.closest('label.v2-switch');
      if (v2Wrap) {
        var v2In = v2Wrap.querySelector('input[type="checkbox"]');
        if (!v2In || (!allowDisabled && v2In.disabled)) return null;
        return { input: v2In, wrap: v2Wrap, kind: 'v2', travelPx: 18, viaLabelText: false };
      }
      var chk = target.closest('input[type="checkbox"]');
      if (chk) {
        if (!allowDisabled && chk.disabled) return null;
        if (chk.matches && chk.matches(EXCLUDED_CHK_SEL)) return null;
        if (chk.closest('.ob-contact-item')) return null;
        var isChip = Boolean(chk.closest('.apple-check-chip'));
        return { input: chk, wrap: chk, kind: 'pill', travelPx: isChip ? 12 : 16, viaLabelText: false };
      }
      // 支持点击包裹式 <label> 文字（如「展开思考 / 思考中译 / 锁定底部 / 芯片开关」）同步触发液滴按压与顺滑滑行
      var wrapLbl = target.closest('label');
      if (wrapLbl && !wrapLbl.closest('.ob-contact-item') && !target.closest('a, button, select, textarea, input:not([type="checkbox"])')) {
        var lblChk = wrapLbl.querySelector('input[type="checkbox"]');
        if (lblChk && (allowDisabled || !lblChk.disabled) && !(lblChk.matches && lblChk.matches(EXCLUDED_CHK_SEL))) {
          var lblIsChip = Boolean(wrapLbl.classList && wrapLbl.classList.contains('apple-check-chip'));
          return { input: lblChk, wrap: lblChk, kind: 'pill', travelPx: lblIsChip ? 12 : 16, viaLabelText: true };
        }
      }
      return null;
    }
    function ensureToggleLensDom(host, st) {
      if (!host || host.kind !== 'v2' || !host.wrap) return;
      if (typeof document.createElement !== 'function' || typeof host.wrap.appendChild !== 'function') return;
      if (st.lensEl && st.lensEl.parentElement === host.wrap) return;
      var existing = typeof host.wrap.querySelector === 'function' ? host.wrap.querySelector('.lg-toggle-lens') : null;
      if (existing && existing.tagName && existing.parentElement === host.wrap) {
        st.lensEl = existing;
        return;
      }
      var lens = document.createElement('i');
      if (!lens) return;
      lens.className = 'lg-toggle-lens';
      if (typeof lens.setAttribute === 'function') lens.setAttribute('aria-hidden', 'true');
      var mirror = document.createElement('i');
      mirror.className = 'lg-toggle-mirror';
      var fill = document.createElement('i');
      fill.className = 'lg-toggle-mirror-fill';
      if (typeof mirror.appendChild === 'function') mirror.appendChild(fill);
      if (typeof lens.appendChild === 'function') lens.appendChild(mirror);
      // 严格追加在 input + span 之后，100% 保持 .v2-switch input:checked + span 相邻兄弟选择器契约
      host.wrap.appendChild(lens);
      st.lensEl = lens;
    }
    function ensureToggleState(host) {
      var st = toggleStates.get(host.wrap);
      var initP = host.input.checked ? 1 : 0;
      if (!st) {
        st = {
          input: host.input,
          wrap: host.wrap,
          kind: host.kind,
          travelPx: host.travelPx,
          p: initP, tp: initP, vp: 0,
          pressP: 0, tPress: 0, vPress: 0,
          gel: 0, vGel: 0,
          sx: 1, sy: 1, vsx: 0, vsy: 0,
          skew: 0, vSkew: 0,
          overRatio: 0,
          pressed: false,
          dragging: false,
          lensEl: null
        };
        toggleStates.set(host.wrap, st);
      } else {
        st.input = host.input;
        st.kind = host.kind;
        st.travelPx = host.travelPx;
      }
      ensureToggleLensDom(host, st);
      return st;
    }
    function writeToggleVars(st) {
      var w = st.wrap;
      if (!w || !w.style) return;
      w.classList.add('lg-toggle-live');
      var pClamped = Math.max(-0.28, Math.min(1.28, st.p));
      var fillPct = Math.max(0, Math.min(100, pClamped * 100));
      var prClamped = Math.max(0, Math.min(1.02, st.pressP));
      var gelClamped = Math.max(0, Math.min(0.24, st.gel));
      var tgChroma = Math.min(1.45, prClamped * 0.85 + Math.min(0.65, Math.max(Math.abs(st.vp) * 0.14, gelClamped * 3.2)));
      w.style.setProperty('--tg-p', pClamped.toFixed(4));
      w.style.setProperty('--tg-fill-pct', fillPct.toFixed(1) + '%');
      w.style.setProperty('--tg-press', prClamped.toFixed(4));
      w.style.setProperty('--tg-gel', gelClamped.toFixed(4));
      w.style.setProperty('--tg-sx', Math.max(0.78, Math.min(1.92, st.sx)).toFixed(4));
      w.style.setProperty('--tg-sy', Math.max(0.76, Math.min(1.76, st.sy)).toFixed(4));
      w.style.setProperty('--tg-skew', Math.max(-14, Math.min(14, st.skew)).toFixed(2) + 'deg');
      w.style.setProperty('--tg-chroma', tgChroma.toFixed(3));
      if (Math.abs(st.vp) > 0.04) w.style.setProperty('--tg-dir', st.vp >= 0 ? '1' : '-1');
    }
    function clearToggleVars(st) {
      var w = st.wrap;
      if (!w) return;
      w.classList.remove('lg-toggle-live', 'is-toggle-pressing', 'is-toggle-dragging');
      if (w.style) {
        w.style.removeProperty('--tg-p');
        w.style.removeProperty('--tg-fill-pct');
        w.style.removeProperty('--tg-press');
        w.style.removeProperty('--tg-gel');
        w.style.removeProperty('--tg-sx');
        w.style.removeProperty('--tg-sy');
        w.style.removeProperty('--tg-skew');
        w.style.removeProperty('--tg-chroma');
        w.style.removeProperty('--tg-dir');
      }
    }
    function stepToggles(now) {
      if (isToggleBypassed()) {
        activeToggles.forEach(function (st) {
          st.pressed = false; st.dragging = false;
          st.p = st.input.checked ? 1 : 0; st.tp = st.p;
          st.vp = 0; st.pressP = 0; st.tPress = 0; st.vPress = 0;
          st.gel = 0; st.vGel = 0;
          st.sx = 1; st.sy = 1; st.vsx = 0; st.vsy = 0; st.skew = 0; st.vSkew = 0;
          clearToggleVars(st);
        });
        activeToggles.clear();
        toggleRaf = 0;
        return;
      }
      var dt = Math.min(0.032, Math.max(0.002, (now - toggleLastT) / 1000 || 0.016));
      toggleLastT = now;
      var sub = dt * 0.25;
      var noMag = isNoMag();

      activeToggles.forEach(function (st) {
        if (!st.wrap || !st.wrap.isConnected) {
          clearToggleVars(st);
          activeToggles.delete(st);
          return;
        }
        var kPos = st.dragging ? K_DRAG : K_POS;
        var dPos = st.dragging ? D_DRAG : D_POS;
        st.tPress = (st.pressed || st.dragging) ? 1 : 0;
        for (var i = 0; i < 4; i++) {
          st.vp += ((st.tp - st.p) * kPos - st.vp * dPos) * sub;
          st.p += st.vp * sub;

          var kPr = st.tPress > st.pressP ? K_PRESS_FORM : K_PRESS_SUB;
          var dPr = st.tPress > st.pressP ? D_PRESS_FORM : D_PRESS_SUB;
          st.vPress += ((st.tPress - st.pressP) * kPr - st.vPress * dPr) * sub;
          st.pressP += st.vPress * sub;

          var tGel = noMag ? 0 : Math.min(0.20, Math.abs(st.vp) * 0.024);
          st.vGel += ((tGel - st.gel) * K_GEL - st.vGel * D_GEL) * sub;
          st.gel += st.vGel * sub;

          var absOver = Math.min(1, Math.abs(st.overRatio));
          var pr = Math.max(0, Math.min(1.02, st.pressP));
          var gelNow = Math.max(0, Math.min(0.24, st.gel));
          // iOS 26 Switch 扁椭球凸透镜放大 (1.68 × 1.52)：纵向略高于轨道，结合滞后 gelSpring 沿滑行轴顺滑拉伸
          var tsx = 1 + 0.68 * pr + gelNow + absOver * 0.14;
          var tsy = 1 + 0.52 * pr - gelNow * 0.65 - absOver * 0.11;
          st.vsx += ((tsx - st.sx) * K_SCALE - st.vsx * D_SCALE) * sub;
          st.sx += st.vsx * sub;
          st.vsy += ((tsy - st.sy) * K_SCALE - st.vsy * D_SCALE) * sub;
          st.sy += st.vsy * sub;

          var tSkew = noMag ? 0 : Math.max(-10, Math.min(10, -st.vp * 0.75 - st.overRatio * 4.5));
          st.vSkew += ((tSkew - st.skew) * K_SKEW - st.vSkew * D_SKEW) * sub;
          st.skew += st.vSkew * sub;
        }
        writeToggleVars(st);

        var targetSx = 1 + 0.68 * st.tPress + Math.min(1, Math.abs(st.overRatio)) * 0.14;
        var targetSy = 1 + 0.52 * st.tPress - Math.min(1, Math.abs(st.overRatio)) * 0.11;
        var targetSkew = noMag ? 0 : Math.max(-10, Math.min(10, -st.overRatio * 4.5));
        var settled = Math.abs(st.tp - st.p) < 0.003 && Math.abs(st.vp) < 0.02
          && Math.abs(st.tPress - st.pressP) < 0.003 && Math.abs(st.vPress) < 0.02
          && Math.abs(st.gel) < 0.002 && Math.abs(st.vGel) < 0.015
          && Math.abs(targetSx - st.sx) < 0.003 && Math.abs(st.vsx) < 0.02
          && Math.abs(targetSy - st.sy) < 0.003 && Math.abs(st.vsy) < 0.02
          && Math.abs(targetSkew - st.skew) < 0.06 && Math.abs(st.vSkew) < 0.15;
        if (settled) {
          st.p = st.tp; st.vp = 0;
          st.pressP = st.tPress; st.vPress = 0;
          st.gel = 0; st.vGel = 0;
          st.sx = targetSx; st.sy = targetSy; st.vsx = 0; st.vsy = 0;
          st.skew = targetSkew; st.vSkew = 0;
          if (!st.pressed && !st.dragging && (st.tp === 0 || st.tp === 1)) {
            clearToggleVars(st);
          } else {
            writeToggleVars(st);
          }
          activeToggles.delete(st);
        }
      });
      toggleRaf = activeToggles.size > 0 ? requestAnimationFrame(stepToggles) : 0;
    }
    function kickToggle(st) {
      if (isToggleBypassed()) {
        clearToggleVars(st);
        return;
      }
      activeToggles.add(st);
      if (!toggleRaf) {
        toggleLastT = performance.now();
        toggleRaf = requestAnimationFrame(stepToggles);
      }
    }

    document.addEventListener('click', function (ev) {
      if (!suppressedClickInput) return;
      if (performance.now() <= suppressedClickUntil) {
        var host = resolveToggleTarget(ev.target, true);
        if (host && host.input === suppressedClickInput) {
          suppressedClickInput = null;
          ev.preventDefault();
          ev.stopPropagation();
          return;
        }
      }
      suppressedClickInput = null;
    }, true);

    document.addEventListener('pointerdown', function (ev) {
      if (ev.button !== undefined && ev.button !== 0) return;
      if (isToggleBypassed()) return;
      var host = resolveToggleTarget(ev.target, false);
      if (!host || host.input.__lgSaving) return;
      var st = ensureToggleState(host);
      if (!activeToggles.has(st)) {
        st.p = host.input.checked ? 1 : 0;
        st.tp = st.p;
      }
      st.pressed = true;
      st.dragging = false;
      st.overRatio = 0;
      st.tPress = 1;
      host.wrap.classList.add('lg-toggle-live', 'is-toggle-pressing');
      var nowTs = performance.now();
      activeDrag = {
        host: host,
        st: st,
        snapRect: host.wrap.getBoundingClientRect ? host.wrap.getBoundingClientRect() : null,
        startX: ev.clientX,
        startY: ev.clientY,
        lastX: ev.clientX,
        downTs: nowTs,
        lastTs: nowTs,
        maxAbsDx: 0,
        maxAbsDy: 0,
        vx: 0,
        span: Math.max(12, Number(host.travelPx) || 18),
        moved: false
      };
      window.__lgToggleDragging = true;
      kickToggle(st);
    }, { passive: true });

    window.addEventListener('pointermove', function (ev) {
      if (!activeDrag) return;
      var d = activeDrag;
      if (d.host && d.host.viaLabelText) return;
      var st = d.st;
      if (!st.wrap.isConnected || st.input.disabled || st.input.__lgSaving || isToggleBypassed()) return;
      var nowTs = performance.now();
      var dtMove = Math.max(0.004, (nowTs - d.lastTs) / 1000);
      var instVx = (ev.clientX - d.lastX) / dtMove;
      d.vx = d.vx * 0.45 + instVx * 0.55;
      d.lastX = ev.clientX;
      d.lastTs = nowTs;
      var absDx = Math.abs(ev.clientX - d.startX);
      var absDy = Math.abs(ev.clientY - d.startY);
      if (absDx > d.maxAbsDx) d.maxAbsDx = absDx;
      if (absDy > d.maxAbsDy) d.maxAbsDy = absDy;
      if (!d.moved && absDx > 6.5 && absDx >= absDy * 0.72) {
        d.moved = true;
        st.dragging = true;
        st.wrap.classList.add('is-toggle-dragging');
      }
      if (!d.moved) return;
      var r = d.snapRect || (st.wrap.getBoundingClientRect ? st.wrap.getBoundingClientRect() : null);
      if (!r || r.width <= 8) return;
      var pad = Math.max(8, Math.min(13, r.width * 0.25));
      var span = Math.max(8, r.width - pad * 2);
      d.span = span;
      var rawX = ev.clientX - (r.left + pad);
      var nextTp;
      if (rawX < 0) {
        var overL = -MAX_OVER_P * (1 - Math.exp(rawX / OVER_TAU_PX));
        nextTp = overL;
        st.overRatio = overL / MAX_OVER_P;
      } else if (rawX > span) {
        var overR = MAX_OVER_P * (1 - Math.exp(-(rawX - span) / OVER_TAU_PX));
        nextTp = 1 + overR;
        st.overRatio = overR / MAX_OVER_P;
      } else {
        nextTp = rawX / span;
        st.overRatio = 0;
      }
      st.tp = nextTp;
      kickToggle(st);
    }, { passive: true });

    function releaseActiveToggle(ev) {
      if (!activeDrag) return;
      var d = activeDrag;
      activeDrag = null;
      window.__lgToggleDragging = false;
      var st = d.st;
      var input = d.host.input;
      st.pressed = false;
      st.tPress = 0;
      st.overRatio = 0;
      st.wrap.classList.remove('is-toggle-pressing', 'is-toggle-dragging');
      if (d.moved && st.dragging) {
        st.dragging = false;
        var nowTs = performance.now();
        var canceled = Boolean(ev && ev.type === 'pointercancel');
        var freshFlick = (nowTs - d.lastTs) < 90 ? d.vx : 0;
        var normVel = freshFlick / Math.max(12, d.span || 18);
        var projectedTp = st.tp + normVel * 0.095;
        var wantChecked = canceled ? Boolean(input.checked) : (projectedTp >= 0.5);
        // 快速轻点伴随轻微手抖 (6.5px < dx < 48% 行程 且 < 260ms)：自动识别为点击切换而非拖拽取消，根除轻点吞 click 的无响应现象
        if (!canceled && Boolean(input.checked) === wantChecked
            && (nowTs - d.downTs) < 260
            && d.maxAbsDx < Math.max(10.5, (d.span || 18) * 0.48)) {
          wantChecked = !Boolean(input.checked);
        }
        st.tp = wantChecked ? 1 : 0;
        if (!canceled && !isNoMag()) {
          st.vp += Math.max(-14, Math.min(14, normVel * 0.36));
        }
        suppressedClickInput = input;
        suppressedClickUntil = nowTs + 360;
        if (!canceled && Boolean(input.checked) !== wantChecked) {
          input.checked = wantChecked;
          if (input.hasAttribute && input.hasAttribute('aria-checked')) {
            input.setAttribute('aria-checked', wantChecked ? 'true' : 'false');
          }
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }
      kickToggle(st);
    }
    window.addEventListener('pointerup', releaseActiveToggle, true);
    window.addEventListener('pointercancel', releaseActiveToggle, true);
    window.addEventListener('blur', releaseActiveToggle);

    function animateToggleInputSync(targetEl, fromChangeEvent) {
      if (isToggleBypassed()) return null;
      var host = resolveToggleTarget(targetEl, true);
      if (!host) return null;
      var hadState = toggleStates.has(host.wrap);
      var st = ensureToggleState(host);
      var nextP = host.input.checked ? 1 : 0;
      if (fromChangeEvent && !hadState) {
        st.p = nextP ? 0 : 1;
      }
      var dir = nextP > st.p ? 1 : (nextP < st.p ? -1 : (nextP ? 1 : -1));
      st.tp = nextP;
      st.overRatio = 0;
      host.wrap.classList.add('lg-toggle-live');
      if (!isNoMag()) {
        if (fromChangeEvent && st.pressP < 0.28) {
          st.vPress = Math.max(st.vPress, 8.2);
        }
        if (st.sx < 1.15) {
          st.vsx += 3.2;
          st.vsy -= 1.8;
        }
        st.vSkew += -dir * 42;
      }
      kickToggle(st);
      return st;
    }

    // 捕获阶段监听 change：保证即使业务层在冒泡回调中同步锁住 input，滑块弹簧与轨道液态填充也能第一时间完整起跳
    document.addEventListener('change', function (ev) {
      animateToggleInputSync(ev.target, true);
    }, true);

    window.__lgToggleEngine = {
      getState: function (el) {
        var host = resolveToggleTarget(el, true);
        return host ? toggleStates.get(host.wrap) || ensureToggleState(host) : null;
      },
      syncInput: animateToggleInputSync,
      isRunning: function () { return toggleRaf !== 0; },
      activeCount: function () { return activeToggles.size; },
      resolveHost: resolveToggleTarget
    };
  })();

  var ptrClient = { x: window.innerWidth * 0.4, y: window.innerHeight * 0.3, active: 0 };
  var ptrTarget = null;
  var lastLitMetric = null;
  var lastLitCard = null;
  var moveRaf = 0;
  function clearLitHighlights() {
    if (lastLitMetric) {
      lastLitMetric.__lgLastLitO = '0';
      lastLitMetric.style.setProperty('--lit-o', '0');
      lastLitMetric = null;
    }
    if (lastLitCard) {
      lastLitCard.__lgLastLitO = '0';
      lastLitCard.style.setProperty('--lit-o', '0');
      lastLitCard = null;
    }
  }
  document.addEventListener('pointerleave', clearLitHighlights);
  window.addEventListener('blur', function () {
    clearLitHighlights();
    if (hoveredSpringEl || pressedSpringEl || activeSprings.size > 0) {
      resetAllSprings();
    }
  });
  function isAnyControlDragging() {
    return Boolean(
      window.__lgToggleDragging ||
      window.__lgRangeDragging ||
      window.__lgEffortDragging ||
      window.__lgSegDragging ||
      window.__lgNavDragging
    );
  }
  window.__lgIsControlDragging = isAnyControlDragging;
  function setCardSpotlightIfChanged(el, lx, ly, litO) {
    if (!el || !el.style) return;
    var qx = (Math.round(lx / 6) * 6) + 'px';
    var qy = (Math.round(ly / 6) * 6) + 'px';
    if (el.__lgLastLx !== qx) {
      el.__lgLastLx = qx;
      el.style.setProperty('--lx', qx);
    }
    if (el.__lgLastLy !== qy) {
      el.__lgLastLy = qy;
      el.style.setProperty('--ly', qy);
    }
    if (el.__lgLastLitO !== litO) {
      el.__lgLastLitO = litO;
      el.style.setProperty('--lit-o', litO);
    }
  }
  document.addEventListener('pointermove', function (ev) {
    if (isGoogleDarkTheme()) return;
    ptrClient.x = ev.clientX;
    ptrClient.y = ev.clientY;
    ptrClient.active = 1;
    ptrTarget = ev.target;
    if (isAnyControlDragging()) return;
    if (pressedSpringEl && pressedSpringEl.isConnected) {
      setPressSpecularCoords(pressedSpringEl, ev.clientX, ev.clientY);
    }
    if (reducedMotion || moveRaf) return;
    moveRaf = requestAnimationFrame(function () {
      moveRaf = 0;
      if (isGoogleDarkTheme() || isAnyControlDragging()) return;
      if (!isMagneticDisabled() && hoveredSpringEl && hoveredSpringEl.isConnected) {
        var hst = springStates.get(hoveredSpringEl);
        if (hst && hst.hovered && (hst.prof.hover.magX || hst.prof.hover.magY)) {
          var hr = hoveredSpringEl.getBoundingClientRect();
          if (hr.width > 0 && hr.height > 0) {
            var nx = Math.max(-1, Math.min(1, ((ptrClient.x - hr.left) / hr.width - 0.5) * 2));
            var ny = Math.max(-1, Math.min(1, ((ptrClient.y - hr.top) / hr.height - 0.5) * 2));
            hst.magOx = nx * hst.prof.hover.magX;
            hst.magOy = ny * hst.prof.hover.magY;
            hoveredSpringEl.style.setProperty('--mx', Math.round(ptrClient.x - hr.left) + 'px');
            hoveredSpringEl.style.setProperty('--my', Math.round(ptrClient.y - hr.top) + 'px');
            hoveredSpringEl.style.setProperty('--hover-lit', '1');
            syncSpringTarget(hst);
            wakeSpring(hst);
          }
        }
      }
      if (reducedMotion || (document.documentElement.classList && document.documentElement.classList.contains('is-lg-scrolling'))) return;
      var curMetric = ptrTarget && ptrTarget.closest ? ptrTarget.closest('.overview-summary .metric') : null;
      if (lastLitMetric && lastLitMetric !== curMetric && lastLitMetric !== pressedCardGlowEl) {
        lastLitMetric.__lgLastLitO = '0';
        lastLitMetric.style.setProperty('--lit-o', '0');
      }
      if (curMetric) {
        var mr = curMetric.getBoundingClientRect();
        setCardSpotlightIfChanged(curMetric, ptrClient.x - mr.left, ptrClient.y - mr.top, curMetric === pressedCardGlowEl ? '0.56' : '0.36');
        lastLitMetric = curMetric;
      } else {
        lastLitMetric = null;
      }

      var inStarmapStage = Boolean(ptrTarget && ptrTarget.closest && ptrTarget.closest('.mem-starmap-canvas-wrap'));
      var curCard = (!curMetric && !inStarmapStage && ptrTarget && ptrTarget.closest) ? ptrTarget.closest('.card') : null;
      if (lastLitCard && lastLitCard !== curCard && lastLitCard !== pressedCardGlowEl) {
        lastLitCard.__lgLastLitO = '0';
        lastLitCard.style.setProperty('--lit-o', '0');
      }
      if (curCard) {
        var cr = curCard.getBoundingClientRect();
        setCardSpotlightIfChanged(curCard, ptrClient.x - cr.left, ptrClient.y - cr.top, curCard === pressedCardGlowEl ? '0.32' : '0.18');
        lastLitCard = curCard;
      } else {
        lastLitCard = null;
      }
    });
  }, { passive: true });

  // ── 3. 顶栏光学实验室面板交互 + /api/ui-prefs 跨端持久化同步 ──
  var tunerBtn = document.getElementById('lgTunerBtn');
  var tunerPop = document.getElementById('lgTunerPop');
  var syncTunerUiFn = function () {};
  function scheduleRemoteOpticsSync(delayMs) {
    if (opticsRemoteTimer) {
      clearTimeout(opticsRemoteTimer);
      opticsRemoteTimer = 0;
    }
    if (typeof api !== 'function') return;
    var sendNow = function () {
      opticsRemoteTimer = 0;
      api('/api/ui-prefs', 'POST', { optics: getOpticsSnapshot() }).catch(function () {});
    };
    if (!delayMs || delayMs <= 0) {
      sendNow();
    } else {
      opticsRemoteTimer = setTimeout(sendNow, delayMs);
    }
  }
  function scheduleCurvatureMapRebuild() {
    if (sdfCurvRebuildTimer) clearTimeout(sdfCurvRebuildTimer);
    sdfCurvRebuildTimer = setTimeout(function () {
      sdfCurvRebuildTimer = 0;
      if (Math.abs(cachedSdfCurvature - opts.curvature) > 0.005) {
        buildCapsuleDisplacementMap(opts.svgScale, true);
      }
    }, 90);
  }
  var opticsInteractiveRaf = 0;
  var opticsLocalPersistTimer = 0;
  function flushOpticsLocalPersist() {
    if (opticsLocalPersistTimer) {
      clearTimeout(opticsLocalPersistTimer);
      opticsLocalPersistTimer = 0;
    }
    try { localStorage.setItem('agy-hakimi-optics', JSON.stringify(getOpticsSnapshot())); } catch (e) {}
  }
  function scheduleOpticsLocalPersist(delayMs) {
    if (opticsLocalPersistTimer) clearTimeout(opticsLocalPersistTimer);
    opticsLocalPersistTimer = setTimeout(function () {
      opticsLocalPersistTimer = 0;
      try { localStorage.setItem('agy-hakimi-optics', JSON.stringify(getOpticsSnapshot())); } catch (e) {}
    }, delayMs || 180);
  }
  function persistAndRefreshOptics(optsCfg) {
    var cfg = optsCfg || {};
    if (cfg.interactiveInput) {
      buildCapsuleDisplacementMap(opts.svgScale, false);
      syncTunerUiFn(cfg.skipInput || null);
      if (cfg.debounceCurvMap) scheduleCurvatureMapRebuild();
      if (cfg.persistLocal !== false) scheduleOpticsLocalPersist(180);
      if (!cfg.skipRemote) scheduleRemoteOpticsSync(220);
      if (!opticsInteractiveRaf) {
        opticsInteractiveRaf = requestAnimationFrame(function () {
          opticsInteractiveRaf = 0;
          if (typeof window.__lgWakeWebglOnce === 'function') window.__lgWakeWebglOnce();
          else if (typeof window.__lgRenderNow === 'function') window.__lgRenderNow();
        });
      }
      return;
    }
    if (opticsInteractiveRaf) {
      cancelAnimationFrame(opticsInteractiveRaf);
      opticsInteractiveRaf = 0;
    }
    if (cfg.persistLocal !== false) {
      flushOpticsLocalPersist();
    }
    buildCapsuleDisplacementMap(opts.svgScale, Boolean(cfg.rebuildMaps));
    if (cfg.debounceCurvMap) scheduleCurvatureMapRebuild();
    syncTunerUiFn(cfg.skipInput || null);
    if (typeof window.__lgRenderNow === 'function') window.__lgRenderNow();
    if (!cfg.skipRemote) {
      scheduleRemoteOpticsSync(cfg.immediateRemote ? 0 : 220);
    }
  }
  window.__lgOptics = {
    presets: OPTICS_PRESETS,
    get: getOpticsSnapshot,
    getActivePreset: detectActiveOpticsPreset,
    apply: function (nextObj, cfg) {
      assignNormalizedOptics(nextObj);
      var rebuild = Boolean(cachedSdfMaps && Math.abs(cachedSdfCurvature - opts.curvature) > 0.005);
      persistAndRefreshOptics({
        persistLocal: !cfg || cfg.persistLocal !== false,
        skipRemote: Boolean(cfg && cfg.skipRemote),
        immediateRemote: Boolean(cfg && cfg.immediateRemote),
        rebuildMaps: rebuild
      });
    },
    applyPreset: function (presetKey, cfg) {
      var normKey = String(presetKey || '').toLowerCase();
      if (normKey === 'crystal') normKey = 'prism';
      var p = OPTICS_PRESETS[normKey];
      if (!p) return false;
      activeMaterialTier = normKey;
      opticsUserEdited = true;
      window.__lgOptics.apply(p, {
        persistLocal: !cfg || cfg.persistLocal !== false,
        skipRemote: Boolean(cfg && cfg.skipRemote),
        immediateRemote: !cfg || cfg.immediateRemote !== false
      });
      return true;
    },
    applyFromRemote: function (remoteObj) {
      if (opticsUserEdited || !remoteObj || typeof remoteObj !== 'object') return;
      var rNum = Number(remoteObj.refract);
      if (Number.isFinite(rNum)) {
        activeMaterialTier = rNum < 1.33 ? 'regular' : (rNum < 1.58 ? 'clear' : 'prism');
      }
      window.__lgOptics.apply(remoteObj, { skipRemote: true, persistLocal: true });
    },
    reset: function (cfg) {
      activeMaterialTier = 'regular';
      assignNormalizedOptics(DEFAULT_OPTICS);
      persistAndRefreshOptics({
        persistLocal: true,
        skipRemote: Boolean(cfg && cfg.skipRemote),
        immediateRemote: true,
        rebuildMaps: Boolean(cachedSdfMaps && Math.abs(cachedSdfCurvature - opts.curvature) > 0.005)
      });
    }
  };
  // ── 控制中心竖向粗胶囊滑块（.cc-vslider）1:1 跟手拖拽与数值柱高同步 ──
  function syncCcVSliderVisual(input) {
    if (!input) return;
    var wrap = input.closest ? input.closest('.cc-vslider') : null;
    if (!wrap) return;
    var min = Number(input.min); if (!Number.isFinite(min)) min = 0;
    var max = Number(input.max); if (!Number.isFinite(max) || max <= min) max = 100;
    var val = Number(input.value); if (!Number.isFinite(val)) val = min;
    var pct = Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100));
    if (wrap.style && wrap.style.setProperty) {
      wrap.style.setProperty('--cc-pct', pct.toFixed(2) + '%');
    }
    if (wrap.classList) wrap.classList.toggle('is-disabled', Boolean(input.disabled));
  }
  function initCcVerticalSliders() {
    if (!document.querySelectorAll) return;
    var nodes = document.querySelectorAll('.cc-vslider');
    for (var ci = 0; ci < nodes.length; ci++) {
      (function (wrap) {
        if (!wrap || wrap.__ccSliderBound) return;
        wrap.__ccSliderBound = true;
        var track = wrap.querySelector('.cc-vslider-track');
        var input = wrap.querySelector('input[type="range"]');
        if (!track || !input) return;
        try {
          var proto = Object.getPrototypeOf(input);
          var valDesc = (proto && Object.getOwnPropertyDescriptor(proto, 'value'))
            || (typeof HTMLInputElement !== 'undefined' && Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value'));
          if (valDesc && typeof valDesc.get === 'function' && typeof valDesc.set === 'function') {
            Object.defineProperty(input, 'value', {
              configurable: true,
              enumerable: true,
              get: function () { return valDesc.get.call(this); },
              set: function (v) { valDesc.set.call(this, v); syncCcVSliderVisual(this); }
            });
          }
          var disDesc = (proto && Object.getOwnPropertyDescriptor(proto, 'disabled'))
            || (typeof HTMLInputElement !== 'undefined' && Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'disabled'));
          if (disDesc && typeof disDesc.get === 'function' && typeof disDesc.set === 'function') {
            Object.defineProperty(input, 'disabled', {
              configurable: true,
              enumerable: true,
              get: function () { return disDesc.get.call(this); },
              set: function (v) { disDesc.set.call(this, v); syncCcVSliderVisual(this); }
            });
          }
        } catch (e) {}
        syncCcVSliderVisual(input);
        input.addEventListener('input', function () { syncCcVSliderVisual(input); });
        input.addEventListener('change', function () { syncCcVSliderVisual(input); });

        var dragging = false;
        function applyClientY(clientY) {
          if (input.disabled) return;
          var r = track.getBoundingClientRect();
          if (!r || r.height <= 4) return;
          var ratio = Math.max(0, Math.min(1, (r.bottom - clientY) / r.height));
          var min = Number(input.min); if (!Number.isFinite(min)) min = 0;
          var max = Number(input.max); if (!Number.isFinite(max) || max <= min) max = 100;
          var step = Number(input.step); if (!Number.isFinite(step) || step <= 0) step = 1;
          var raw = min + ratio * (max - min);
          var stepped = Math.round((raw - min) / step) * step + min;
          var decimals = (String(step).split('.')[1] || '').length;
          var clamped = Math.max(min, Math.min(max, Number(stepped.toFixed(decimals))));
          if (String(clamped) !== String(input.value)) {
            input.value = String(clamped);
            input.dispatchEvent(new Event('input', { bubbles: true }));
          } else {
            syncCcVSliderVisual(input);
          }
        }
        track.addEventListener('pointerdown', function (ev) {
          if (input.disabled || ev.button === 2) return;
          dragging = true;
          window.__lgRangeDragging = true;
          if (wrap.classList) wrap.classList.add('is-dragging');
          if (track.setPointerCapture && ev.pointerId !== undefined) {
            try { track.setPointerCapture(ev.pointerId); } catch (e) {}
          }
          applyClientY(ev.clientY);
          ev.preventDefault();
        });
        track.addEventListener('pointermove', function (ev) {
          if (!dragging) return;
          applyClientY(ev.clientY);
          ev.preventDefault();
        });
        function endDrag(ev) {
          if (!dragging) return;
          dragging = false;
          window.__lgRangeDragging = false;
          if (wrap.classList) wrap.classList.remove('is-dragging');
          if (track.releasePointerCapture && ev && ev.pointerId !== undefined) {
            try { track.releasePointerCapture(ev.pointerId); } catch (e) {}
          }
          input.dispatchEvent(new Event('change', { bubbles: true }));
        }
        track.addEventListener('pointerup', endDrag);
        track.addEventListener('pointercancel', endDrag);
      })(nodes[ci]);
    }
  }
  initCcVerticalSliders();

  var inOpacity = document.getElementById('lgInOpacity');
  var inFrost = document.getElementById('lgInFrost');
  var inRim = document.getElementById('lgInRim');
  var inVib = document.getElementById('lgInVib');
  var presetWrap = document.getElementById('lgTunerPresets');
  var vOpacity = document.getElementById('lgValOpacity');
  var vFrost = document.getElementById('lgValFrost');
  var vRim = document.getElementById('lgValRim');
  var vVib = document.getElementById('lgValVib');
  var lastUiPreset = null;
  function setLabelIfChanged(el, txt) {
    if (el && el.__lastOptTxt !== txt) {
      el.__lastOptTxt = txt;
      el.textContent = txt;
    }
  }
  syncTunerUiFn = function (skipInput) {
    if (inOpacity && inOpacity !== skipInput) inOpacity.value = String(opts.cardOpacity);
    if (inFrost && inFrost !== skipInput) inFrost.value = String(opts.frost);
    if (inRim && inRim !== skipInput) inRim.value = String(opts.rim);
    if (inVib && inVib !== skipInput) inVib.value = String(opts.vibrancy);
    setLabelIfChanged(vOpacity, Math.round(opts.cardOpacity) + '%');
    setLabelIfChanged(vFrost, (Math.round(opts.frost * 10) / 10) + 'px');
    setLabelIfChanged(vRim, opts.rim.toFixed(2));
    setLabelIfChanged(vVib, opts.vibrancy.toFixed(2));
    syncCcVSliderVisual(inOpacity);
    syncCcVSliderVisual(inFrost);
    syncCcVSliderVisual(inRim);
    syncCcVSliderVisual(inVib);
    var activePreset = detectActiveOpticsPreset();
    var displayPreset = activePreset || 'custom';
    if (lastUiPreset !== displayPreset && presetWrap && presetWrap.children) {
      lastUiPreset = displayPreset;
      for (var pi = 0; pi < presetWrap.children.length; pi++) {
        var pb = presetWrap.children[pi];
        if (!pb || !pb.dataset) continue;
        var pk = pb.dataset.opticsPreset || (pb.getAttribute && pb.getAttribute('data-optics-preset')) || '';
        if (!pk) continue;
        var matched = pk === displayPreset;
        if (pb.classList) pb.classList.toggle('is-active', matched);
        if (pb.setAttribute) pb.setAttribute('aria-pressed', matched ? 'true' : 'false');
      }
      if (presetWrap.__lgSeg && typeof presetWrap.__lgSeg.sync === 'function') {
        presetWrap.__lgSeg.sync({ immediate: false });
      }
    }
  };
  syncTunerUiFn();
  if (presetWrap) {
    var handlePresetSelect = function (btn) {
      if (!btn) return;
      var pk = (btn.dataset && btn.dataset.opticsPreset) || (btn.getAttribute && btn.getAttribute('data-optics-preset')) || '';
      if (!pk) return;
      if (pk === 'custom') {
        lastUiPreset = 'custom';
        var kids = presetWrap.querySelectorAll ? presetWrap.querySelectorAll('.lg-tuner-preset') : [];
        for (var ci = 0; ci < kids.length; ci++) {
          var on = kids[ci] === btn;
          if (kids[ci].classList) kids[ci].classList.toggle('is-active', on);
          if (kids[ci].setAttribute) kids[ci].setAttribute('aria-pressed', on ? 'true' : 'false');
        }
        if (presetWrap.__lgSeg && typeof presetWrap.__lgSeg.sync === 'function') {
          presetWrap.__lgSeg.sync({ immediate: false });
        }
        return;
      }
      window.__lgOptics.applyPreset(pk, { immediateRemote: true });
    };
    presetWrap.addEventListener('click', function (ev) {
      var t = ev && ev.target;
      var btn = (t && t.closest) ? t.closest('.lg-tuner-preset') : t;
      handlePresetSelect(btn);
    });
    if (typeof window.mountLiquidSegmented === 'function' && !presetWrap.__lgSeg) {
      window.mountLiquidSegmented(presetWrap, {
        itemSelector: '.lg-tuner-preset',
        activeClass: 'is-active',
        onPick: handlePresetSelect
      });
    }
  }
  var ccFitTabs = document.getElementById('customBgFitTabs');
  if (ccFitTabs && typeof window.mountLiquidSegmented === 'function' && !ccFitTabs.__lgSeg) {
    window.mountLiquidSegmented(ccFitTabs, {
      itemSelector: '.bg-fit-tab',
      activeClass: 'is-active',
      onPick: function (btn) {
        if (btn && typeof btn.click === 'function') btn.click();
      }
    });
    ccFitTabs.addEventListener('click', function () {
      if (ccFitTabs.__lgSeg && typeof ccFitTabs.__lgSeg.sync === 'function') {
        requestAnimationFrame(function () { ccFitTabs.__lgSeg.sync({ immediate: false }); });
      }
    });
  }
  var ccPopEl = document.getElementById('bgSettingsPopover');
  if (ccPopEl && typeof MutationObserver === 'function') {
    new MutationObserver(function () {
      if (!ccPopEl.hidden) {
        requestAnimationFrame(function () {
          if (presetWrap && presetWrap.__lgSeg && typeof presetWrap.__lgSeg.sync === 'function') {
            presetWrap.__lgSeg.sync({ immediate: true });
          }
          if (ccFitTabs && ccFitTabs.__lgSeg && typeof ccFitTabs.__lgSeg.sync === 'function') {
            ccFitTabs.__lgSeg.sync({ immediate: true });
          }
        });
      }
    }).observe(ccPopEl, { attributes: true, attributeFilter: ['hidden'] });
  }
  function bindCcOpticInput(el, handler) {
    if (!el) return;
    el.addEventListener('input', function () {
      opticsUserEdited = true;
      handler(this.value);
      persistAndRefreshOptics({ interactiveInput: true, skipInput: this });
    });
    el.addEventListener('change', function () {
      flushOpticsLocalPersist();
    });
  }
  bindCcOpticInput(inOpacity, function (val) { assignNormalizedOptics({ cardOpacity: val }); });
  bindCcOpticInput(inFrost, function (val) { assignNormalizedOptics({ frost: val }); });
  bindCcOpticInput(inRim, function (val) {
    var r = clampOptFloat(val, 0, 1.5, 2, 0.82);
    assignNormalizedOptics({ rim: r, disp: clampOptFloat(r * 0.48, 0, 0.85, 2, 0.32) });
  });
  bindCcOpticInput(inVib, function (val) { assignNormalizedOptics({ vibrancy: val }); });
  var resetBtn = document.getElementById('lgTunerReset');
  if (resetBtn) resetBtn.addEventListener('click', function () {
    opticsUserEdited = true;
    window.__lgOptics.reset({ skipRemote: false });
  });

  // ── 4. WebGL 真光路七步渲染器（Auroraqua 极光流体 FBO + Cyt-56 Snell 折射 & BK7 色散）──
  var canvas = document.getElementById('lgWebglCanvas');
  if (!canvas) return;
  var gl = canvas.getContext('webgl', { alpha: true, premultipliedAlpha: false, antialias: false, depth: false, stencil: false, powerPreference: 'low-power' });
  if (!gl) return;
  canvas.addEventListener('webglcontextlost', function (ev) {
    ev.preventDefault();
    document.documentElement.classList.remove('lg-webgl-on');
  }, false);

  var __lgShaders = window.__lgOpticsMath || {};
  var VS_FULL = __lgShaders.VS_FULL;
  var FS_AURORA = __lgShaders.FS_AURORA;
  var VS_LENS = __lgShaders.VS_LENS;
  var FS_LENS = __lgShaders.FS_LENS;
  var FS_WALLPAPER = __lgShaders.FS_WALLPAPER;
  var createProg = function (vsSrc, fsSrc) { return __lgShaders.createProg ? __lgShaders.createProg(gl, vsSrc, fsSrc) : null; };

  var progBg = createProg(VS_FULL, FS_AURORA);
  var progWp = createProg(VS_FULL, FS_WALLPAPER);
  var progLens = createProg(VS_LENS, FS_LENS);
  if (!progBg || !progLens) return;

  document.documentElement.classList.add('lg-webgl-on');

  var quadBuf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 1,-1, -1,1, -1,1, 1,-1, 1,1]), gl.STATIC_DRAW);

  var bgTex = gl.createTexture();
  var wpTex = gl.createTexture();
  var bgFbo = gl.createFramebuffer();
  var fboW = 0, fboH = 0, cssW = 0, cssH = 0, dpr = 1;
  var wpLoadedSrc = '';
  var wpNatW = 0, wpNatH = 0, wpTexReady = false;
  var uWpTex = progWp ? gl.getUniformLocation(progWp, 'uWpTex') : null;
  var uWpRes = progWp ? gl.getUniformLocation(progWp, 'uRes') : null;
  var uWpSize = progWp ? gl.getUniformLocation(progWp, 'uWpSize') : null;
  var uWpFitContain = progWp ? gl.getUniformLocation(progWp, 'uFitContain') : null;
  var uWpScrim = progWp ? gl.getUniformLocation(progWp, 'uScrim') : null;
  var uWpDark = progWp ? gl.getUniformLocation(progWp, 'uDark') : null;

  function syncCustomWallpaperTexture() {
    var rootEl = document.documentElement;
    if (!progWp || !hasCustomBgEnabled() || isGoogleDarkTheme() || isReducedTransparencyActive()) {
      if (rootEl && rootEl.dataset && rootEl.dataset.lgWebglWp) delete rootEl.dataset.lgWebglWp;
      return false;
    }
    var bgVideo = document.getElementById('customBgVideo');
    var bgWeb = document.getElementById('customBgWebFrame');
    if ((bgVideo && !bgVideo.hidden) || (bgWeb && !bgWeb.hidden)) {
      wpTexReady = false;
      wpLoadedSrc = '';
      if (rootEl && rootEl.dataset && rootEl.dataset.lgWebglWp) delete rootEl.dataset.lgWebglWp;
      return false;
    }
    var bgImg = document.getElementById('customBgImg');
    var src = bgImg ? String(bgImg.currentSrc || (bgImg.getAttribute && bgImg.getAttribute('src')) || bgImg.src || '') : '';
    if (!bgImg || bgImg.hidden || !src || !bgImg.complete || !(bgImg.naturalWidth > 0) || !(bgImg.naturalHeight > 0)) {
      if (rootEl && rootEl.dataset && rootEl.dataset.lgWebglWp) delete rootEl.dataset.lgWebglWp;
      return false;
    }
    if (src !== wpLoadedSrc || !wpTexReady) {
      try {
        gl.bindTexture(gl.TEXTURE_2D, wpTex);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bgImg);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        wpLoadedSrc = src;
        wpNatW = bgImg.naturalWidth;
        wpNatH = bgImg.naturalHeight;
        wpTexReady = true;
      } catch (_wpErr) {
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        wpTexReady = false;
        if (rootEl && rootEl.dataset && rootEl.dataset.lgWebglWp) delete rootEl.dataset.lgWebglWp;
        return false;
      }
    }
    if (rootEl && rootEl.dataset && rootEl.dataset.lgWebglWp !== '1') {
      rootEl.dataset.lgWebglWp = '1';
    }
    return true;
  }

  var GL_FRAME_INTERVAL_MS = 42;
  var GL_IDLE_FREEZE_MS = 12000;

  function syncCanvasSize() {
    dpr = Math.min(window.devicePixelRatio || 1, 1.0);
    var nw = Math.max(1, window.innerWidth);
    var nh = Math.max(1, window.innerHeight);
    var pw = Math.round(nw * dpr);
    var ph = Math.round(nh * dpr);
    if (pw === fboW && ph === fboH) return;
    cssW = nw; cssH = nh; fboW = pw; fboH = ph;
    wpCanvasCleared = false;
    canvas.width = pw; canvas.height = ph;
    gl.bindTexture(gl.TEXTURE_2D, bgTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, pw, ph, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, bgFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, bgTex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }
  syncCanvasSize();
  window.addEventListener('resize', syncCanvasSize, { passive: true });

  var uBgTime = gl.getUniformLocation(progBg, 'uTime');
  var uBgDark = gl.getUniformLocation(progBg, 'uDark');
  var uBgRes  = gl.getUniformLocation(progBg, 'uRes');

  var uLnTex     = gl.getUniformLocation(progLens, 'uTex');
  var uLnRes     = gl.getUniformLocation(progLens, 'uRes');
  var uLnC       = gl.getUniformLocation(progLens, 'uC');
  var uLnH       = gl.getUniformLocation(progLens, 'uH');
  var uLnPtr     = gl.getUniformLocation(progLens, 'uPtr');
  var uLnRad     = gl.getUniformLocation(progLens, 'uRad');
  var uLnRefract = gl.getUniformLocation(progLens, 'uRefract');
  var uLnDisp    = gl.getUniformLocation(progLens, 'uDisp');
  var uLnRim     = gl.getUniformLocation(progLens, 'uRim');
  var uLnMag     = gl.getUniformLocation(progLens, 'uMag');
  var uLnDark    = gl.getUniformLocation(progLens, 'uDark');
  var uLnCurv    = gl.getUniformLocation(progLens, 'uCurvature');
  var uLnVib     = gl.getUniformLocation(progLens, 'uVibrancy');

  var startT = performance.now();
  var lastGlDraw = 0;
  var glRaf = 0;
  var wpCanvasCleared = false;

  function drawWebglFrame(now) {
    lastGlDraw = now;
    syncCanvasSize();

    var isDark = document.documentElement.dataset.theme === 'dark' ? 1.0 : 0.0;
    var elapsed = reducedMotion ? 2.5 : (now - startT) * 0.001;

    var useCustomWp = syncCustomWallpaperTexture();
    var panels = [];
    // 仅对 position: fixed 且不随页面滚动的面板（侧边坞与显式标记 .lg-fixed-lens 的固定浮层，上限 4 块）在底层 WebGL 画布绘制 7 波长光谱折射透镜；
    // sticky 顶栏/底栏与滚动卡片走 Chromium SVG RGB 色散 backdrop-filter，保证滚动零拖影。
    var sb = document.querySelector('.sidebar');
    var extraFixed = document.querySelectorAll ? document.querySelectorAll('.lg-fixed-lens') : [];
    for (var fi = 0; fi < extraFixed.length && panels.length < 4; fi++) {
      var fxEl = extraFixed[fi];
      if (fxEl && fxEl !== sb && !fxEl.hidden && window.getComputedStyle(fxEl).position === 'fixed' && fxEl.getClientRects().length > 0) {
        var fxRad = parseFloat(window.getComputedStyle(fxEl).borderTopLeftRadius) || 24;
        panels.push({ el: fxEl, rad: Math.min(48, Math.max(12, fxRad)), mag: 0.14 });
      }
    }
    if (useCustomWp && panels.length === 0) {
      if (!wpCanvasCleared) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, fboW, fboH);
        gl.clearColor(0.0, 0.0, 0.0, 0.0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        wpCanvasCleared = true;
      }
      return;
    }
    wpCanvasCleared = false;

    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    // Pass 1: 默认渲染 Tahoe 高色度丝绸极光至 bgFbo 与屏幕；自定义壁纸模式下将 #customBgImg 按 cover/contain + scrim 采样进 bgFbo，主屏清空为全透明透出底层高清壁纸
    gl.disable(gl.BLEND);
    if (useCustomWp) {
      var rootDs = document.documentElement.dataset || {};
      var fitContain = rootDs.customBgFit === 'contain' ? 1.0 : 0.0;
      var rawScrim = parseFloat(
        (document.documentElement.style && document.documentElement.style.getPropertyValue('--custom-bg-scrim-alpha')) ||
        (window.getComputedStyle ? window.getComputedStyle(document.documentElement).getPropertyValue('--custom-bg-scrim-alpha') : '')
      );
      var scrimVal = Number.isFinite(rawScrim) ? rawScrim : 0.28;
      gl.useProgram(progWp);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, wpTex);
      gl.uniform1i(uWpTex, 0);
      gl.uniform2f(uWpRes, fboW, fboH);
      gl.uniform2f(uWpSize, wpNatW, wpNatH);
      gl.uniform1f(uWpFitContain, fitContain);
      gl.uniform1f(uWpScrim, scrimVal);
      gl.uniform1f(uWpDark, isDark);
      gl.bindFramebuffer(gl.FRAMEBUFFER, bgFbo);
      gl.viewport(0, 0, fboW, fboH);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, fboW, fboH);
      gl.clearColor(0.0, 0.0, 0.0, 0.0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    } else {
      gl.useProgram(progBg);
      gl.uniform1f(uBgTime, elapsed);
      gl.uniform1f(uBgDark, isDark);
      gl.uniform2f(uBgRes, fboW, fboH);
      gl.bindFramebuffer(gl.FRAMEBUFFER, bgFbo);
      gl.viewport(0, 0, fboW, fboH);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, fboW, fboH);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }

    if (panels.length === 0) return;
    // Pass 2: 采集关键导航与指标透镜面板（最多 8 块，严格守住 60fps 预算），逐块执行 Snell 折射 + BK7 色散绘制
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(progLens);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, bgTex);
    gl.uniform1i(uLnTex, 0);
    gl.uniform2f(uLnRes, fboW, fboH);
    gl.uniform2f(uLnPtr, ptrClient.x * dpr, ptrClient.y * dpr);
    gl.uniform1f(uLnRefract, opts.refract);
    gl.uniform1f(uLnDisp, 0.0);
    gl.uniform1f(uLnRim, opts.rim);
    gl.uniform1f(uLnDark, isDark);
    gl.uniform1f(uLnCurv, opts.curvature);
    gl.uniform1f(uLnVib, opts.vibrancy);

    for (var j = 0; j < panels.length; j++) {
      var item = panels[j];
      var rect = item.el.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > cssH || rect.right < 0 || rect.left > cssW || rect.width < 12) continue;
      var cx = (rect.left + rect.width * 0.5) * dpr;
      var cy = (rect.top + rect.height * 0.5) * dpr;
      var hx = rect.width * 0.5 * dpr;
      var hy = rect.height * 0.5 * dpr;
      gl.uniform1f(uLnRefract, opts.refract * (item.refractGain || 1.0));
      gl.uniform1f(uLnDisp, 0.0);
      gl.uniform2f(uLnC, cx, cy);
      gl.uniform2f(uLnH, hx, hy);
      gl.uniform1f(uLnRad, item.rad * dpr);
      gl.uniform1f(uLnMag, item.mag);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }
  }

  var isWindowFocused = typeof document.hasFocus === 'function' ? Boolean(document.hasFocus()) : true;
  var isContentSkipped = false;
  var isIdleFrozen = false;
  var idleFreezeTimer = 0;
  var hasStaticFrameDrawn = false;
  var lastStaticTheme = '';

  function syncIdleHtmlClass() {
    var shouldMarkIdle = Boolean(document.hidden || !isWindowFocused || isIdleFrozen);
    document.documentElement.classList.toggle('cat-window-idle', shouldMarkIdle);
  }

  function clearIdleFreezeTimer() {
    if (idleFreezeTimer) {
      clearTimeout(idleFreezeTimer);
      idleFreezeTimer = 0;
    }
  }

  function armIdleFreezeTimer() {
    clearIdleFreezeTimer();
    if (document.hidden || !isWindowFocused || isGoogleDarkTheme() || hasCustomBgEnabled() || isReducedTransparencyActive() || reducedMotion) {
      return;
    }
    idleFreezeTimer = setTimeout(function () {
      idleFreezeTimer = 0;
      isIdleFrozen = true;
      syncEngineWithThemeVariant();
    }, GL_IDLE_FREEZE_MS);
  }

  function isWebglSurfaceHidden() {
    if (isGoogleDarkTheme() || document.hidden || isReducedTransparencyActive() || isContentSkipped) return true;
    if (hasCustomBgEnabled()) {
      return !syncCustomWallpaperTexture();
    }
    if (document.documentElement.dataset && document.documentElement.dataset.lgWebglWp) {
      delete document.documentElement.dataset.lgWebglWp;
    }
    return false;
  }

  function shouldPauseWebglLoop() {
    // 自定义静态壁纸无需 24fps 持续时间循环（空闲 rAF 严格为 0），仅在图片加载/窗口缩放/指针掠过玻璃坞/参数变更时单帧同步重绘
    return Boolean(isWebglSurfaceHidden() || hasCustomBgEnabled() || !isWindowFocused || isIdleFrozen || reducedMotion);
  }

  var lastCustomWpDrawTs = 0;
  function drawCustomWpLensNow(force) {
    if (!hasCustomBgEnabled() || isWebglSurfaceHidden()) return;
    var nowTs = performance.now();
    if (!force && lastCustomWpDrawTs > 0 && (nowTs - lastCustomWpDrawTs) < 28) return;
    lastCustomWpDrawTs = nowTs;
    drawWebglFrame(nowTs);
    hasStaticFrameDrawn = true;
    lastStaticTheme = String(document.documentElement.dataset.theme || 'light') + '|wp:' + wpLoadedSrc;
  }

  function ensureStaticFrameIfNeeded() {
    if (isWebglSurfaceHidden()) return;
    if (hasCustomBgEnabled()) {
      drawCustomWpLensNow(true);
      return;
    }
    var curTheme = String(document.documentElement.dataset.theme || 'light');
    if (!hasStaticFrameDrawn || lastStaticTheme !== curTheme) {
      drawWebglFrame(performance.now());
      hasStaticFrameDrawn = true;
      lastStaticTheme = curTheme;
    }
  }

  var webglYieldUntil = 0;
  window.__lgYieldWebglForTransition = function (ms) {
    var dur = Math.max(0, Math.min(600, Number(ms) || 210));
    var nowTs = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
    var until = nowTs + dur;
    if (until > webglYieldUntil) webglYieldUntil = until;
  };

  function renderFrame(now) {
    if (isGoogleDarkTheme() || document.hidden) {
      glRaf = 0;
      return;
    }
    if (shouldPauseWebglLoop()) {
      glRaf = 0;
      return;
    }
    glRaf = requestAnimationFrame(renderFrame);
    if (webglYieldUntil > 0 && now < webglYieldUntil) return;
    if (lastGlDraw > 0 && (now - lastGlDraw) < GL_FRAME_INTERVAL_MS) return;
    drawWebglFrame(now);
    hasStaticFrameDrawn = true;
    lastStaticTheme = String(document.documentElement.dataset.theme || 'light');
  }

  window.__lgRenderNow = function () {
    if (isWebglSurfaceHidden()) return;
    drawWebglFrame(performance.now());
    hasStaticFrameDrawn = true;
    lastStaticTheme = String(document.documentElement.dataset.theme || 'light');
  };
  window.__lgWakeWebglOnce = function () {
    if (isWebglSurfaceHidden() || isGoogleDarkTheme() || document.hidden) return;
    if (hasCustomBgEnabled()) {
      drawCustomWpLensNow(true);
      return;
    }
    lastGlDraw = 0;
    if (!glRaf) glRaf = requestAnimationFrame(renderFrame);
  };

  function syncEngineWithThemeVariant() {
    if (isMagneticDisabled()) {
      resetAllSprings();
    }
    syncIdleHtmlClass();
    if (shouldPauseWebglLoop()) {
      if (document.hidden || !isWindowFocused || isGoogleDarkTheme()) {
        clearLitHighlights();
      }
      if (glRaf) {
        cancelAnimationFrame(glRaf);
        glRaf = 0;
      }
      clearIdleFreezeTimer();
      ensureStaticFrameIfNeeded();
    } else {
      if (!idleFreezeTimer) armIdleFreezeTimer();
      if (!glRaf) {
        glRaf = requestAnimationFrame(renderFrame);
      }
    }
  }

  function onUserInteraction(ev) {
    var evtType = ev && ev.type ? String(ev.type) : '';
    if (!isWindowFocused && (evtType === 'pointermove' || evtType === 'wheel' || evtType === 'scroll')) {
      return;
    }
    if (!isWindowFocused && (evtType === 'pointerdown' || evtType === 'keydown' || evtType === 'touchstart')) {
      isWindowFocused = true;
    }
    if (!isWindowFocused || document.hidden) return;
    var wasFrozen = isIdleFrozen;
    isIdleFrozen = false;
    armIdleFreezeTimer();
    if (hasCustomBgEnabled() && evtType === 'pointermove') {
      if (document.querySelector && document.querySelector('.lg-fixed-lens')) {
        drawCustomWpLensNow(false);
      }
    }
    if (wasFrozen) {
      syncEngineWithThemeVariant();
    }
  }
  window.__lgSyncWallpaperSurface = syncEngineWithThemeVariant;

  window.addEventListener('focus', function () {
    isWindowFocused = true;
    isIdleFrozen = false;
    armIdleFreezeTimer();
    syncEngineWithThemeVariant();
  });
  window.addEventListener('blur', function () {
    isWindowFocused = false;
    if (hoveredSpringEl || pressedSpringEl || activeSprings.size > 0) {
      resetAllSprings();
    }
    syncEngineWithThemeVariant();
  });
  ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'].forEach(function (evt) {
    window.addEventListener(evt, onUserInteraction, { passive: true });
  });
  if (canvas && typeof canvas.addEventListener === 'function') {
    canvas.addEventListener('contentvisibilityautostatechange', function (ev) {
      isContentSkipped = Boolean(ev && ev.skipped);
      syncEngineWithThemeVariant();
    });
  }
  if (reducedMotionMql) {
    var onMotionPrefChange = function (e) {
      reducedMotion = Boolean(e && e.matches);
      document.documentElement.classList.toggle('spring-reduced-motion', reducedMotion);
      syncEngineWithThemeVariant();
    };
    if (typeof reducedMotionMql.addEventListener === 'function') {
      reducedMotionMql.addEventListener('change', onMotionPrefChange);
    } else if (typeof reducedMotionMql.addListener === 'function') {
      reducedMotionMql.addListener(onMotionPrefChange);
    }
  }
  if (reducedTransparencyMql) {
    var onTransPrefChange = function (e) {
      reducedTransparency = Boolean(e && e.matches);
      document.documentElement.classList.toggle('lg-reduced-transparency', reducedTransparency);
      syncEngineWithThemeVariant();
    };
    if (typeof reducedTransparencyMql.addEventListener === 'function') {
      reducedTransparencyMql.addEventListener('change', onTransPrefChange);
    } else if (typeof reducedTransparencyMql.addListener === 'function') {
      reducedTransparencyMql.addListener(onTransPrefChange);
    }
  }

  armIdleFreezeTimer();
  syncEngineWithThemeVariant();
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && isWindowFocused) {
      isIdleFrozen = false;
      armIdleFreezeTimer();
    }
    syncEngineWithThemeVariant();
  });
  var customBgImgNode = document.getElementById('customBgImg');
  if (customBgImgNode && typeof customBgImgNode.addEventListener === 'function') {
    customBgImgNode.addEventListener('load', function () {
      wpLoadedSrc = '';
      syncEngineWithThemeVariant();
      drawCustomWpLensNow(true);
    });
  }
  window.addEventListener('resize', function () {
    if (hasCustomBgEnabled()) drawCustomWpLensNow(true);
  }, { passive: true });
  if (typeof MutationObserver === 'function') {
    new MutationObserver(syncEngineWithThemeVariant).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme-variant', 'data-no-magnetic', 'data-has-custom-bg', 'data-custom-bg-fit', 'data-reduced-transparency', 'data-theme'],
    });
  }
})();
