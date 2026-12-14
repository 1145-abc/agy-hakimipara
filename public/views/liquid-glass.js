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
  var DEFAULT_OPTICS = { refract: 1.20, disp: 0.32, rim: 0.82, mag: 0.28, svgScale: 22, curvature: 1.00, vibrancy: 1.35, frost: 8 };
  var opts = { refract: 1.20, disp: 0.32, rim: 0.82, mag: 0.28, svgScale: 22, curvature: 1.00, vibrancy: 1.35, frost: 8 };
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
    if (src.frost !== undefined) {
      opts.frost = clampOptFloat(src.frost, 0, 16, 1, opts.frost);
    } else if (src.refract !== undefined && Number.isFinite(Number(src.refract))) {
      var rInfer = Number(src.refract);
      opts.frost = rInfer < 1.33 ? 8 : (rInfer < 1.58 ? 5 : 3);
    }
  }
  function getOpticsSnapshot() {
    return {
      refract: opts.refract,
      disp: opts.disp,
      rim: opts.rim,
      svgScale: opts.svgScale,
      curvature: opts.curvature,
      vibrancy: opts.vibrancy,
      frost: opts.frost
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
  function encodeAspectIsotropicRgba(data, rawDx, rawDy, w, h, maxAbs) {
    var norm = Math.max(0.001, maxAbs);
    for (var i = 0; i < w * h; i++) {
      var rCh = Math.round(Math.max(0, Math.min(1, (rawDx[i] / norm) * 0.5 + 0.5)) * 255);
      var gCh = Math.round(Math.max(0, Math.min(1, (rawDy[i] / norm) * 0.5 + 0.5)) * 255);
      var p = i * 4;
      data[p] = rCh;
      data[p + 1] = gCh;
      data[p + 2] = 128;
      data[p + 3] = 255;
    }
  }
  // Apple iOS 26 滑块专属连续 3D 胶囊凸水滴透镜贴图：中心平滑放大底层轨道 (~1.55x) + 边缘球面弯月折射收束
  function generateSliderDropletMapUrl(w, h, curvScale) {
    var cvs = document.createElement('canvas');
    cvs.width = w; cvs.height = h;
    var ctx = cvs.getContext('2d');
    if (!ctx) return '';
    var imgData = ctx.createImageData(w, h);
    var curv = Math.max(0.4, Math.min(1.8, Number(curvScale) || 1.0));
    var bx = w * 0.5;
    var by = h * 0.5;
    var inset = 1.2;
    var r = Math.max(2.0, Math.min(bx, by) - inset);
    var hx = Math.max(0, (bx - inset) - r);
    var curvExp = 1.0 / curv;
    var rawDx = new Float32Array(w * h);
    var rawDy = new Float32Array(w * h);
    var maxAbs = 0.001;
    for (var y = 0; y < h; y++) {
      var py = (y + 0.5) - by;
      for (var x = 0; x < w; x++) {
        var px = (x + 0.5) - bx;
        var cx = Math.max(-hx, Math.min(hx, px));
        var dx0 = px - cx;
        var dy0 = py;
        var dist = Math.hypot(dx0, dy0);
        var d = dist - r;
        var nx = dist > 0.0001 ? (dx0 / dist) : 0;
        var ny = dist > 0.0001 ? (dy0 / dist) : (py >= 0 ? 1 : -1);
        var u = Math.max(0, Math.min(1, dist / r));
        var uEdge = Math.pow(u, curvExp);
        var meniscus = 1 - Math.sqrt(Math.max(0, 1 - uEdge * uEdge));
        var domeProfile = 0.36 * u + 0.64 * meniscus;
        var feather = 1;
        if (d > 0) {
          var ft = Math.max(0, Math.min(1, 1 - d / 1.5));
          feather = ft * ft * (3 - 2 * ft);
        }
        var mag = domeProfile * feather;
        var dx = -nx * mag;
        var dy = -ny * mag;
        var idx = y * w + x;
        rawDx[idx] = dx;
        rawDy[idx] = dy;
        var m = Math.max(Math.abs(dx), Math.abs(dy));
        if (m > maxAbs) maxAbs = m;
      }
    }
    encodeAspectIsotropicRgba(imgData.data, rawDx, rawDy, w, h, maxAbs);
    ctx.putImageData(imgData, 0, 0);
    return cvs.toDataURL('image/png');
  }
  function generateAnalyticalSdfMapUrl(w, h, rRatio, depthMix, curvScale) {
    var cvs = document.createElement('canvas');
    cvs.width = w; cvs.height = h;
    var ctx = cvs.getContext('2d');
    if (!ctx) return '';
    var imgData = ctx.createImageData(w, h);
    var curv = Math.max(0.4, Math.min(1.8, Number(curvScale) || 1.0));
    var bx = w * 0.5;
    var by = h * 0.5;
    var minHalf = Math.min(bx, by);
    var inset = Math.max(1.5, minHalf * 0.05);
    var innerMin = Math.max(2.0, minHalf - inset);
    var r = Math.max(1.5, Math.min(innerMin, innerMin * rRatio));
    var hx = (bx - inset) - r;
    var hy = (by - inset) - r;
    // v3.5.0-beta.32: 收紧超椭圆曲面边缘折射带，中心 ~70% 保持 0 畸变清透水晶，圆角边缘呈现锐利斯涅尔弯曲
    var band = Math.max(3.2, innerMin * 0.36 * curv);
    var curvExp = 1.0 / curv;
    var rawDx = new Float32Array(w * h);
    var rawDy = new Float32Array(w * h);
    var maxAbs = 0.001;
    for (var y = 0; y < h; y++) {
      var py = (y + 0.5) - by;
      var sy = py >= 0 ? 1 : -1;
      var qy = Math.abs(py) - hy;
      for (var x = 0; x < w; x++) {
        var px = (x + 0.5) - bx;
        var sx = px >= 0 ? 1 : -1;
        var qx = Math.abs(px) - hx;
        var mx = qx > 0 ? qx : 0;
        var my = qy > 0 ? qy : 0;
        var outL = Math.hypot(mx, my);
        var inMax = Math.min(Math.max(qx, qy), 0);
        var d = outL + inMax - r;
        var gx = 0, gy = 0;
        if (outL > 0.0001) {
          gx = sx * (mx / outL);
          gy = sy * (my / outL);
        } else if (qx > qy) {
          gx = sx;
        } else {
          gy = sy;
        }
        var u = Math.max(0, Math.min(1, 1 + d / band));
        var uCurv = u > 0 ? Math.pow(u, curvExp) : 0;
        var circleFactor = 1 - Math.sqrt(Math.max(0, 1 - uCurv * uCurv));
        var feather = 1;
        if (d > 0) {
          var ft = Math.max(0, Math.min(1, 1 - d / Math.max(inset, 1)));
          feather = ft * ft * (3 - 2 * ft);
        }
        var mag = circleFactor * feather;
        var rx = px / Math.max(bx, 1);
        var ry = py / Math.max(by, 1);
        var dx = -((1 - depthMix) * gx + depthMix * rx) * mag;
        var dy = -((1 - depthMix) * gy + depthMix * ry) * mag;
        var idx = y * w + x;
        rawDx[idx] = dx;
        rawDy[idx] = dy;
        var m = Math.max(Math.abs(dx), Math.abs(dy));
        if (m > maxAbs) maxAbs = m;
      }
    }
    encodeAspectIsotropicRgba(imgData.data, rawDx, rawDy, w, h, maxAbs);
    ctx.putImageData(imgData, 0, 0);
    return cvs.toDataURL('image/png');
  }
  // v3.5.0-beta.72: 顶底胶囊专属零横向越界纯纵向弯月面位移贴图（rawDx 恒为 0 且左右两端圆头平滑余弦归零，彻底根除点击局部脏矩形重绘时的左端黑斑与 qx=0 竖直割线）
  function generateCapsuleSnellMapUrl(w, h, curvScale) {
    var cvs = document.createElement('canvas');
    cvs.width = w; cvs.height = h;
    var ctx = cvs.getContext('2d');
    if (!ctx) return '';
    var imgData = ctx.createImageData(w, h);
    var curv = Math.max(0.4, Math.min(1.8, Number(curvScale) || 1.0));
    var by = h * 0.5;
    var insetY = 1.5;
    var bandY = Math.max(3.5, (by - insetY) * 0.42 * curv);
    var curvExp = 1.0 / curv;
    var rawDx = new Float32Array(w * h);
    var rawDy = new Float32Array(w * h);
    var maxAbs = 0.001;
    var capFadeSpan = Math.max(8, w * 0.14);
    for (var y = 0; y < h; y++) {
      var py = (y + 0.5) - by;
      var sy = py >= 0 ? 1 : -1;
      var distFromEdgeY = (by - insetY) - Math.abs(py);
      var uY = Math.max(0, Math.min(1, 1 - distFromEdgeY / bandY));
      var uCurv = uY > 0 ? Math.pow(uY, curvExp) : 0;
      var meniscusY = 1 - Math.sqrt(Math.max(0, 1 - uCurv * uCurv));
      var featherY = 1;
      if (distFromEdgeY < 0) {
        var ft = Math.max(0, Math.min(1, 1 + distFromEdgeY / insetY));
        featherY = ft * ft * (3 - 2 * ft);
      }
      var baseDy = -sy * meniscusY * featherY;
      for (var x = 0; x < w; x++) {
        var edgeDistX = Math.min(x + 0.5, w - (x + 0.5));
        var ux = Math.max(0, Math.min(1, (edgeDistX - 1.5) / capFadeSpan));
        var capTaper = ux * ux * (3 - 2 * ux);
        var dy = baseDy * capTaper;
        var idx = y * w + x;
        rawDx[idx] = 0;
        rawDy[idx] = dy;
        var m = Math.abs(dy);
        if (m > maxAbs) maxAbs = m;
      }
    }
    encodeAspectIsotropicRgba(imgData.data, rawDx, rawDy, w, h, maxAbs);
    ctx.putImageData(imgData, 0, 0);
    return cvs.toDataURL('image/png');
  }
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
    regular: { refract: 1.20, disp: 0.32, rim: 0.82, svgScale: 22, curvature: 1.00, vibrancy: 1.35, frost: 8 },
    clear:   { refract: 1.45, disp: 0.46, rim: 0.98, svgScale: 28, curvature: 1.18, vibrancy: 1.52, frost: 5 },
    prism:   { refract: 1.72, disp: 0.64, rim: 1.16, svgScale: 34, curvature: 1.38, vibrancy: 1.72, frost: 3 }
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
        Math.abs(opts.vibrancy - p.vibrancy) <= 0.025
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
    var rimSig = curvStr + '|' + dispStr + '|' + String(opts.svgScale);
    if (lastRimFilterSig !== rimSig) {
      lastRimFilterSig = rimSig;
      refreshDropletRimFilterScales();
    }
  }
  // Apple iOS 26 分段选项卡 (.ms-lg-thumb / .lg-seg-thumb) 专属连续凸水滴贴图：中心平滑放大途经文字 (~1.15x) + 四周圆角边缘球面弯月折射与 RGB 色散
  function generateSegmentedDropletMapUrl(w, h, rRatio, curvScale) {
    var cvs = document.createElement('canvas');
    cvs.width = w; cvs.height = h;
    var ctx = cvs.getContext('2d');
    if (!ctx) return '';
    var imgData = ctx.createImageData(w, h);
    var curv = Math.max(0.4, Math.min(1.8, Number(curvScale) || 1.0));
    var bx = w * 0.5;
    var by = h * 0.5;
    var minHalf = Math.min(bx, by);
    var inset = Math.max(1.4, minHalf * 0.045);
    var innerMin = Math.max(2.0, minHalf - inset);
    var r = Math.max(2.0, Math.min(innerMin, innerMin * rRatio));
    var hx = Math.max(0, (bx - inset) - r);
    var hy = Math.max(0, (by - inset) - r);
    var band = Math.max(4.5, innerMin * 0.88 * curv);
    var curvExp = 1.0 / curv;
    var rawDx = new Float32Array(w * h);
    var rawDy = new Float32Array(w * h);
    var maxAbs = 0.001;
    for (var y = 0; y < h; y++) {
      var py = (y + 0.5) - by;
      var sy = py >= 0 ? 1 : -1;
      var qy = Math.abs(py) - hy;
      for (var x = 0; x < w; x++) {
        var px = (x + 0.5) - bx;
        var sx = px >= 0 ? 1 : -1;
        var qx = Math.abs(px) - hx;
        var mx = qx > 0 ? qx : 0;
        var my = qy > 0 ? qy : 0;
        var outL = Math.hypot(mx, my);
        var inMax = Math.min(Math.max(qx, qy), 0);
        var d = outL + inMax - r;
        var gx = 0, gy = 0;
        if (outL > 0.0001) {
          gx = sx * (mx / outL);
          gy = sy * (my / outL);
        } else if (qx > qy) {
          gx = sx;
        } else {
          gy = sy;
        }
        var u = Math.max(0, Math.min(1, 1 + d / band));
        var uCurv = u > 0 ? Math.pow(u, curvExp) : 0;
        var meniscus = 1 - Math.sqrt(Math.max(0, 1 - uCurv * uCurv));
        var feather = 1;
        if (d > 0) {
          var ft = Math.max(0, Math.min(1, 1 - d / Math.max(inset, 1.2)));
          feather = ft * ft * (3 - 2 * ft);
        }
        var rx = px / Math.max(bx, 1);
        var ry = py / Math.max(by, 1);
        var centerZoom = 0.22 * (1 - meniscus * 0.45);
        var edgeBend = 0.84 * meniscus;
        var dx = -(rx * centerZoom + (0.76 * gx + 0.24 * rx) * edgeBend) * feather;
        var dy = -(ry * centerZoom + (0.76 * gy + 0.24 * ry) * edgeBend) * feather;
        var idx = y * w + x;
        rawDx[idx] = dx;
        rawDy[idx] = dy;
        var m = Math.max(Math.abs(dx), Math.abs(dy));
        if (m > maxAbs) maxAbs = m;
      }
    }
    encodeAspectIsotropicRgba(imgData.data, rawDx, rawDy, w, h, maxAbs);
    ctx.putImageData(imgData, 0, 0);
    return cvs.toDataURL('image/png');
  }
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

  function generateDropletSquircleRimMapUrl(w, h, rPx, curvScale) {
    if (typeof document.createElement !== 'function') return '';
    var cvs = document.createElement('canvas');
    if (!cvs || typeof cvs.getContext !== 'function') return '';
    cvs.width = w;
    cvs.height = h;
    var ctx = cvs.getContext('2d');
    if (!ctx || typeof ctx.createImageData !== 'function') return '';
    var imgData = ctx.createImageData(w, h);
    var data = imgData.data;
    var curv = Math.max(0.4, Math.min(1.8, Number(curvScale) || 1.0));
    var bx = w * 0.5;
    var by = h * 0.5;
    var r = Math.max(4, Math.min(Math.min(bx, by) - 0.5, Number(rPx) || 12));
    var hx = Math.max(0, bx - r);
    var hy = Math.max(0, by - r);
    var bezel = Math.max(8.5, Math.min(15.0, Math.min(w, h) * 0.44 * (0.78 + curv * 0.22)));
    for (var y = 0; y < h; y++) {
      var py = (y + 0.5) - by;
      var sy = py >= 0 ? 1 : -1;
      var qy = Math.abs(py) - hy;
      for (var x = 0; x < w; x++) {
        var px = (x + 0.5) - bx;
        var sx = px >= 0 ? 1 : -1;
        var qx = Math.abs(px) - hx;
        var mx = qx > 0 ? qx : 0;
        var my = qy > 0 ? qy : 0;
        var outL = Math.hypot(mx, my);
        var inMax = Math.min(Math.max(qx, qy), 0);
        var d = outL + inMax - r;
        var p = (y * w + x) * 4;
        var distInside = -d;
        if (distInside >= bezel || distInside <= -1.6) {
          data[p] = 128;
          data[p + 1] = 128;
          data[p + 2] = 128;
          data[p + 3] = 255;
          continue;
        }
        var gx = 0, gy = 0;
        if (outL > 0.0001) {
          gx = sx * (mx / outL);
          gy = sy * (my / outL);
        } else if (qx > qy) {
          gx = sx;
        } else {
          gy = sy;
        }
        var t = Math.max(0, Math.min(1, distInside / bezel));
        var u = 1 - t;
        // Apple 凸超椭圆弧面剖面 h(t) = (1 - (1 - t)^4)^(1/4)：平坦内区 C^1 平滑归零，仅在弯曲边框带拉伸并色散文字笔画
        var rimSlope = u * u * (0.36 + 0.64 * u);
        var edgeFeather = 1;
        if (d > -1.2) {
          var ft = Math.max(0, Math.min(1, (1.6 - Math.max(-1.2, d)) / 2.8));
          edgeFeather = ft * ft * (3 - 2 * ft);
        }
        var dx = -gx * rimSlope * edgeFeather;
        var dy = -gy * rimSlope * edgeFeather;
        data[p] = Math.max(0, Math.min(255, Math.round(128 + dx * 127)));
        data[p + 1] = Math.max(0, Math.min(255, Math.round(128 + dy * 127)));
        data[p + 2] = 128;
        data[p + 3] = 255;
      }
    }
    ctx.putImageData(imgData, 0, 0);
    return typeof cvs.toDataURL === 'function' ? cvs.toDataURL('image/png') : '';
  }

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
        hitCard.style.setProperty('--lx', Math.round(ev.clientX - hcr.left) + 'px');
        hitCard.style.setProperty('--ly', Math.round(ev.clientY - hcr.top) + 'px');
        var isMetricCard = hitCard.matches && hitCard.matches('.overview-summary .metric');
        hitCard.style.setProperty('--lit-o', isMetricCard ? '0.56' : '0.32');
        hitCard.setAttribute('data-card-pressed', '1');
        pressedCardGlowEl = hitCard;
        var releaseCardGlow = function () {
          window.removeEventListener('pointerup', releaseCardGlow, true);
          window.removeEventListener('pointercancel', releaseCardGlow, true);
          hitCard.removeAttribute('data-card-pressed');
          if (pressedCardGlowEl === hitCard) pressedCardGlowEl = null;
          var stillHover = (isMetricCard && lastLitMetric === hitCard) || (!isMetricCard && lastLitCard === hitCard);
          hitCard.style.setProperty('--lit-o', stillHover ? (isMetricCard ? '0.36' : '0.18') : '0');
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
      lastLitMetric.style.setProperty('--lit-o', '0');
      lastLitMetric = null;
    }
    if (lastLitCard) {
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
    if (!reducedMotion && !isMagneticDisabled() && hoveredSpringEl && hoveredSpringEl.isConnected) {
      var hst = springStates.get(hoveredSpringEl);
      if (hst && hst.hovered && (hst.prof.hover.magX || hst.prof.hover.magY)) {
        var hr = hoveredSpringEl.getBoundingClientRect();
        if (hr.width > 0 && hr.height > 0) {
          var nx = Math.max(-1, Math.min(1, ((ev.clientX - hr.left) / hr.width - 0.5) * 2));
          var ny = Math.max(-1, Math.min(1, ((ev.clientY - hr.top) / hr.height - 0.5) * 2));
          hst.magOx = nx * hst.prof.hover.magX;
          hst.magOy = ny * hst.prof.hover.magY;
          hoveredSpringEl.style.setProperty('--mx', Math.round(ev.clientX - hr.left) + 'px');
          hoveredSpringEl.style.setProperty('--my', Math.round(ev.clientY - hr.top) + 'px');
          hoveredSpringEl.style.setProperty('--hover-lit', '1');
          syncSpringTarget(hst);
          wakeSpring(hst);
        }
      }
    }
    if (reducedMotion || moveRaf) return;
    moveRaf = requestAnimationFrame(function () {
      moveRaf = 0;
      var curMetric = ptrTarget && ptrTarget.closest ? ptrTarget.closest('.overview-summary .metric') : null;
      if (lastLitMetric && lastLitMetric !== curMetric && lastLitMetric !== pressedCardGlowEl) {
        lastLitMetric.style.setProperty('--lit-o', '0');
      }
      if (curMetric) {
        var mr = curMetric.getBoundingClientRect();
        curMetric.style.setProperty('--lx', Math.round(ptrClient.x - mr.left) + 'px');
        curMetric.style.setProperty('--ly', Math.round(ptrClient.y - mr.top) + 'px');
        curMetric.style.setProperty('--lit-o', curMetric === pressedCardGlowEl ? '0.56' : '0.36');
        lastLitMetric = curMetric;
      } else {
        lastLitMetric = null;
      }

      var inStarmapStage = Boolean(ptrTarget && ptrTarget.closest && ptrTarget.closest('.mem-starmap-canvas-wrap'));
      var curCard = (!curMetric && !inStarmapStage && ptrTarget && ptrTarget.closest) ? ptrTarget.closest('.card') : null;
      if (lastLitCard && lastLitCard !== curCard && lastLitCard !== pressedCardGlowEl) {
        lastLitCard.style.setProperty('--lit-o', '0');
      }
      if (curCard) {
        var cr = curCard.getBoundingClientRect();
        curCard.style.setProperty('--lx', Math.round(ptrClient.x - cr.left) + 'px');
        curCard.style.setProperty('--ly', Math.round(ptrClient.y - cr.top) + 'px');
        curCard.style.setProperty('--lit-o', curCard === pressedCardGlowEl ? '0.32' : '0.18');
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

  var inFrost = document.getElementById('lgInFrost');
  var inRim = document.getElementById('lgInRim');
  var inVib = document.getElementById('lgInVib');
  var presetWrap = document.getElementById('lgTunerPresets');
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
    if (inFrost && inFrost !== skipInput) inFrost.value = String(opts.frost);
    if (inRim && inRim !== skipInput) inRim.value = String(opts.rim);
    if (inVib && inVib !== skipInput) inVib.value = String(opts.vibrancy);
    setLabelIfChanged(vFrost, (Math.round(opts.frost * 10) / 10) + 'px');
    setLabelIfChanged(vRim, opts.rim.toFixed(2));
    setLabelIfChanged(vVib, opts.vibrancy.toFixed(2));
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
  bindCcOpticInput(inFrost, function (val) {
    assignNormalizedOptics({ frost: val });
  });
  bindCcOpticInput(inRim, function (val) {
    var r = clampOptFloat(val, 0, 1.5, 2, 0.82);
    var linkedDisp = clampOptFloat(r * 0.48, 0, 0.85, 2, 0.32);
    assignNormalizedOptics({ rim: r, disp: linkedDisp });
  });
  bindCcOpticInput(inVib, function (val) {
    assignNormalizedOptics({ vibrancy: val });
  });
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

  // 遵守 Cyt-56 必踩坑铁律：不用 GLSL 保留字 half/filter/input/output，不用逆序 smoothstep，每面板独立 draw call，翻转纹理 Y 轴
  var VS_FULL = 'attribute vec2 aPos; varying vec2 vUv; void main(){ vUv = aPos*0.5+0.5; gl_Position = vec4(aPos,0.0,1.0); }';
  var FS_AURORA = [
    'precision highp float;',
    'varying vec2 vUv;',
    'uniform float uTime;',
    'uniform float uDark;',
    'uniform vec2 uRes;',
    'void main(){',
    '  vec2 uv = vUv;',
    '  float asp = uRes.x / max(uRes.y, 1.0);',
    '  vec2 p = vec2((uv.x - 0.5)*asp, uv.y - 0.5);',
    '  float t = uTime * 0.22;',
    // 三层有机冰岛极光丝绸流体波 + WWDC25 高对比焦散镜面光脉（Caustic Ribbons，令玻璃边缘弯曲折射与通透光带一眼可见）
    '  float w1 = sin(p.x*3.4 + t*1.3 + cos(p.y*2.8 - t*0.9)*1.4);',
    '  float w2 = cos(p.y*3.8 - t*1.1 + sin(p.x*2.6 + t*0.8)*1.5);',
    '  float ribbon = smoothstep(-0.35, 0.85, sin(p.x*4.6 + p.y*3.2 + w1*0.9 - t*1.4));',
    '  float frost  = smoothstep(-0.20, 0.90, cos(p.x*2.9 - p.y*4.4 + w2*0.8 + t*1.1));',
    '  float causticA = pow(max(0.0, 1.0 - abs(sin(p.x*5.2 - p.y*3.7 + w1*0.85 - t*1.15))), 4.8);',
    '  float causticB = pow(max(0.0, 1.0 - abs(cos(p.x*3.6 + p.y*4.9 + w2*0.80 + t*0.95))), 5.4);',
    // Light (v3.5.0-beta.68: Apple Tahoe High-Chroma Silk Ribbons — 四色丝绸光带贯穿卡片与三坞折射，同时守住 >=66% 明度保底维持 >8.8:1 AAA 深色墨字对比度)
    '  float silkWave = smoothstep(-0.18, 0.88, sin(p.x*3.1 - p.y*2.7 - w1*0.65 + w2*0.75 + t*0.95));',
    '  float aquaFold = smoothstep(0.04, 0.92, cos(p.x*4.1 + p.y*1.9 - w2*0.70 - t*0.85));',
    '  float lCausticA = pow(max(0.0, 1.0 - abs(sin(p.x*5.2 - p.y*3.7 + w1*0.85 - t*1.15))), 2.4);',
    '  float lCausticB = pow(max(0.0, 1.0 - abs(cos(p.x*3.6 + p.y*4.9 + w2*0.80 + t*0.95))), 2.6);',
    '  vec3 lBase = mix(vec3(0.895, 0.935, 0.996), vec3(0.985, 0.915, 0.955), uv.x*0.58 + uv.y*0.42);',
    '  lBase = mix(lBase, vec3(0.455, 0.735, 0.995), ribbon * 0.68);',
    '  lBase = mix(lBase, vec3(0.655, 0.635, 0.988), frost * 0.58);',
    '  lBase = mix(lBase, vec3(0.992, 0.665, 0.805), silkWave * 0.52);',
    '  lBase = mix(lBase, vec3(0.495, 0.885, 0.865), aquaFold * 0.44);',
    '  lBase += vec3(0.14, 0.34, 0.68) * lCausticA * 0.11 + vec3(0.42, 0.22, 0.66) * lCausticB * 0.09;',
    '  lBase = clamp(max(lBase, vec3(0.66, 0.72, 0.84)), 0.0, 1.0);',
    // Dark (v3.5.0-beta.68: Apple macOS Tahoe Midnight Silk Aurora — 高色度深蓝宝石/紫罗兰/青碧丝带并封顶峰值亮度保障冷银白字高对比)
    '  float dCausticA = pow(max(0.0, 1.0 - abs(sin(p.x*5.2 - p.y*3.7 + w1*0.85 - t*1.15))), 2.2);',
    '  float dCausticB = pow(max(0.0, 1.0 - abs(cos(p.x*3.6 + p.y*4.9 + w2*0.80 + t*0.95))), 2.4);',
    '  vec3 dBase = mix(vec3(0.016, 0.024, 0.056), vec3(0.038, 0.026, 0.088), uv.y);',
    '  dBase = mix(dBase, vec3(0.055, 0.235, 0.500), ribbon * 0.60);',
    '  dBase = mix(dBase, vec3(0.225, 0.105, 0.425), frost * 0.52);',
    '  dBase = mix(dBase, vec3(0.350, 0.095, 0.285), silkWave * 0.36);',
    '  dBase = mix(dBase, vec3(0.045, 0.280, 0.360), aquaFold * 0.34);',
    '  dBase += vec3(0.06, 0.22, 0.38) * dCausticA * 0.15 + vec3(0.24, 0.11, 0.38) * dCausticB * 0.13;',
    '  dBase = clamp(min(dBase, vec3(0.26, 0.31, 0.48)), 0.0, 1.0);',
    '  vec3 col = mix(lBase, dBase, uDark);',
    '  gl_FragColor = vec4(col, 1.0);',
    '}'
  ].join('\n');

  var VS_LENS = [
    'attribute vec2 aPos;',
    'uniform vec2 uC, uH, uRes;',
    'void main(){',
    '  vec2 cN = (uC / uRes) * 2.0 - 1.0;',
    '  cN.y = -cN.y;',
    '  vec2 hN = ((uH + vec2(4.0)) / uRes) * 2.0;',
    '  gl_Position = vec4(cN + vec2(aPos.x, -aPos.y) * hN, 0.0, 1.0);',
    '}'
  ].join('\n');

  var FS_LENS = [
    'precision highp float;',
    'uniform sampler2D uTex;',
    'uniform vec2 uRes, uC, uH, uPtr;',
    'uniform float uRad, uRefract, uDisp, uRim, uMag, uDark, uCurvature, uVibrancy;',
    'float sdRoundBox(vec2 p, vec2 b, float r){',
    '  vec2 q = abs(p) - b + vec2(r);',
    '  return length(max(q, vec2(0.0))) + min(max(q.x, q.y), 0.0) - r;',
    '}',
    // Kyant0 解析圆角矩形 SDF 梯度法线：消除狭长面板直边对角扭曲
    'vec2 sdRoundBoxGrad(vec2 p, vec2 b, float r){',
    '  vec2 q = abs(p) - b + vec2(r);',
    '  vec2 s = vec2(p.x >= 0.0 ? 1.0 : -1.0, p.y >= 0.0 ? 1.0 : -1.0);',
    '  vec2 mq = max(q, vec2(0.0));',
    '  float outL = length(mq);',
    '  if (outL > 0.0001) return s * (mq / outL);',
    '  return (q.x > q.y) ? vec2(s.x, 0.0) : vec2(0.0, s.y);',
    '}',
    'float circleMap(float u){',
    '  float c = clamp(u, 0.0, 1.0);',
    '  return 1.0 - sqrt(max(0.0, 1.0 - c * c));',
    '}',
    'float Hfun(float x){',
    '  float v = 1.0 - clamp(x, 0.0, 1.0);',
    '  return sqrt(max(0.0, 1.0 - v*v));',
    '}',
    'float Hder(float x){',
    '  float v = clamp(1.0 - x, 0.02, 0.9995);',
    '  return v / sqrt(max(0.0025, 1.0 - v*v));',
    '}',
    'float fres(float cosI, float n){',
    '  float st2 = (1.0 - cosI*cosI) / (n*n);',
    '  float ct = sqrt(max(0.0, 1.0 - st2));',
    '  float rs = (cosI - n*ct) / (cosI + n*ct);',
    '  float rp = (n*cosI - ct) / (n*cosI + ct);',
    '  return 0.5 * (rs*rs + rp*rp);',
    '}',
    'void main(){',
    '  vec2 px = vec2(gl_FragCoord.x, uRes.y - gl_FragCoord.y);',
    '  vec2 rel = px - uC;',
    '  float rad = clamp(uRad, 0.0, min(uH.x, uH.y));',
    '  float d = sdRoundBox(rel, uH, rad);',
    '  float aa = smoothstep(-1.0, 1.2, d);',
    '  if (aa > 0.995) discard;',
    '  float mdim = min(uH.x, uH.y);',
    '  float curv = clamp(uCurvature, 0.40, 1.80);',
    '  float band = max(6.0, mdim * 0.34 * curv);',
    '  float x = clamp(-d / band, 0.0, 1.0);',
    '  float uEdge = pow(clamp(1.0 - x, 0.0, 1.0), 1.0 / curv);',
    '  vec2 q = rel / max(uH, vec2(1.0));',
    '  vec2 grad = sdRoundBoxGrad(rel, uH, rad);',
    '  vec2 radDir = q / max(length(q), 0.001);',
    '  vec2 refractDir = normalize(mix(grad, radDir, 0.22));',
    '  float Hd = Hder(x);',
    '  float sinI = min(Hd / sqrt(1.0 + Hd*Hd), 0.64);',
    '  float thI = asin(sinI);',
    '  float nGlass = 1.5168;',
    '  float thT = asin(clamp(sinI / nGlass, 0.0, 0.995));',
    '  float cosI = 1.0 / sqrt(1.0 + Hd*Hd);',
    '  float R = fres(cosI, nGlass);',
    '  float Tf = 1.0 - R;',
    '  float cProf = circleMap(uEdge);',
    '  float vg = 1.0 + 0.18 * (1.0 - smoothstep(-0.85, 0.35, q.y));',
    '  float tpx = mdim * (0.06 + 0.28 * Hfun(x)) * vg;',
    '  vec2 off = -refractDir * (tan(max(thI - thT, 0.0)) * tpx * Tf + band * 0.26 * cProf) * uRefract;',
    '  off = clamp(off, vec2(-18.0), vec2(18.0));',
    '  float cW = smoothstep(0.12, 0.90, x);',
    '  float eW = 1.0 - smoothstep(0.0, 0.64, x);',
    '  float focal = uMag * (0.42 * cW - 0.32 * eW);',
    '  vec2 sp = clamp(uC + rel * (1.0 - focal) - off, vec2(1.0), uRes - vec2(1.0));',
    '  vec2 sc = refractDir * uDisp * (5.2 * cProf + 3.4 * eW * eW);',
    '  vec2 uv0 = vec2(sp.x / uRes.x, 1.0 - sp.y / uRes.y);',
    '  vec2 duv = vec2(sc.x / uRes.x, -sc.y / uRes.y);',
    '  vec3 bg = vec3(0.0);',
    '  bg += texture2D(uTex, clamp(uv0 - duv * 1.000, vec2(0.0), vec2(1.0))).rgb * vec3(0.42, 0.00, 0.00);',
    '  bg += texture2D(uTex, clamp(uv0 - duv * 0.667, vec2(0.0), vec2(1.0))).rgb * vec3(0.34, 0.12, 0.00);',
    '  bg += texture2D(uTex, clamp(uv0 - duv * 0.333, vec2(0.0), vec2(1.0))).rgb * vec3(0.20, 0.30, 0.00);',
    '  bg += texture2D(uTex, uv0).rgb * vec3(0.04, 0.42, 0.06);',
    '  bg += texture2D(uTex, clamp(uv0 + duv * 0.333, vec2(0.0), vec2(1.0))).rgb * vec3(0.00, 0.14, 0.26);',
    '  bg += texture2D(uTex, clamp(uv0 + duv * 0.667, vec2(0.0), vec2(1.0))).rgb * vec3(0.00, 0.02, 0.40);',
    '  bg += texture2D(uTex, clamp(uv0 + duv * 1.000, vec2(0.0), vec2(1.0))).rgb * vec3(0.00, 0.00, 0.28);',
    '  float luma = dot(bg, vec3(0.2126, 0.7152, 0.0722));',
    '  float vib = clamp(uVibrancy, 0.80, 2.20) * mix(0.96, 0.88, uDark);',
    '  bg = clamp(mix(vec3(luma), bg, vib), 0.0, 1.0);',
    '  bg *= mix(1.0, 0.78, uDark);',
    '  bg = mix(bg, mix(vec3(0.98, 0.99, 1.0), vec3(0.05, 0.08, 0.16), uDark), 0.13);',
    // Step 9: Kyant Highlight.Default 方向性 SDF 法线夹角高光 + InteractiveHighlight 指针感应
    '  vec2 lightDir = normalize(vec2(-0.62, -0.78));',
    '  float dirSpec = pow(abs(dot(grad, lightDir)), 2.2);',
    '  float bevelDecay = exp(-max(0.0, -d) * 0.34);',
    '  float rimBand = 1.0 - smoothstep(0.0, 0.40, x);',
    '  float botW = smoothstep(0.25, 0.95, q.y);',
    '  float ptrDist = distance(px, uPtr);',
    '  float ptrGlow = 1.0 - smoothstep(0.0, 320.0, ptrDist);',
    '  vec3 rimCol = vec3(1.0) * (bevelDecay * (0.26 + 0.68 * dirSpec) + rimBand * R * 0.45) * uRim * mix(0.18, 0.24, uDark);',
    '  rimCol += mix(vec3(1.0), vec3(0.42, 0.68, 0.96), uDark) * botW * bevelDecay * 0.12 * uRim * mix(0.30, 0.58, uDark);',
    '  vec3 gcol = bg + rimCol + vec3(1.0) * ptrGlow * (bevelDecay * 0.30 + rimBand * 0.14) * uRim * mix(1.0, 0.52, uDark);',
    '  gl_FragColor = vec4(gcol, 1.0 - aa);',
    '}'
  ].join('\n');

  function compileShader(type, src) {
    var s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      gl.deleteShader(s);
      return null;
    }
    return s;
  }
  function createProg(vsSrc, fsSrc) {
    var vs = compileShader(gl.VERTEX_SHADER, vsSrc);
    var fs = compileShader(gl.FRAGMENT_SHADER, fsSrc);
    if (!vs || !fs) return null;
    var p = gl.createProgram();
    gl.attachShader(p, vs);
    gl.attachShader(p, fs);
    gl.bindAttribLocation(p, 0, 'aPos');
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) return null;
    return p;
  }

  var FS_WALLPAPER = [
    'precision highp float;',
    'varying vec2 vUv;',
    'uniform sampler2D uWpTex;',
    'uniform vec2 uRes, uWpSize;',
    'uniform float uFitContain, uScrim, uDark;',
    'void main(){',
    '  float scrAsp = uRes.x / max(uRes.y, 1.0);',
    '  float imgAsp = uWpSize.x / max(uWpSize.y, 1.0);',
    '  vec2 scale = vec2(1.0);',
    '  if (uFitContain < 0.5) {',
    '    scale = (scrAsp > imgAsp) ? vec2(1.0, imgAsp / scrAsp) : vec2(scrAsp / imgAsp, 1.0);',
    '  } else {',
    '    scale = (scrAsp > imgAsp) ? vec2(scrAsp / imgAsp, 1.0) : vec2(1.0, imgAsp / scrAsp);',
    '  }',
    '  vec2 wUv = (vUv - 0.5) * scale + 0.5;',
    '  vec3 baseFill = mix(vec3(0.95, 0.96, 0.98), vec3(0.03, 0.04, 0.08), uDark);',
    '  float inside = step(0.0, wUv.x) * step(wUv.x, 1.0) * step(0.0, wUv.y) * step(wUv.y, 1.0);',
    '  vec3 texCol = texture2D(uWpTex, clamp(wUv, 0.0, 1.0)).rgb;',
    '  vec3 col = mix(baseFill, texCol, inside);',
    '  vec3 scrimTint = mix(vec3(0.965, 0.976, 1.0), vec3(0.047, 0.063, 0.094), uDark);',
    '  col = mix(col, scrimTint, clamp(uScrim, 0.0, 0.88));',
    '  gl_FragColor = vec4(col, 1.0);',
    '}'
  ].join('\n');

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
    var bgImg = document.getElementById('customBgImg');
    var src = bgImg ? String(bgImg.currentSrc || (bgImg.getAttribute && bgImg.getAttribute('src')) || bgImg.src || '') : '';
    if (!bgImg || !src || !bgImg.complete || !(bgImg.naturalWidth > 0) || !(bgImg.naturalHeight > 0)) {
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

  function drawWebglFrame(now) {
    lastGlDraw = now;
    syncCanvasSize();

    var isDark = document.documentElement.dataset.theme === 'dark' ? 1.0 : 0.0;
    var elapsed = reducedMotion ? 2.5 : (now - startT) * 0.001;

    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    var useCustomWp = syncCustomWallpaperTexture();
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
      drawCustomWpLensNow(false);
    }
    if (wasFrozen) {
      syncEngineWithThemeVariant();
    }
  }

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
        var svg0 = document.createElement('svg');
        svg0.className = 'lg-sf-ico';
        if (svg0.setAttribute) {
          svg0.setAttribute('viewBox', '0 0 24 24');
          svg0.setAttribute('aria-hidden', 'true');
          svg0.setAttribute('fill', 'none');
          svg0.setAttribute('stroke', 'currentColor');
          svg0.setAttribute('stroke-width', '1.8');
          svg0.setAttribute('stroke-linecap', 'round');
          svg0.setAttribute('stroke-linejoin', 'round');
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
    var searchInp = document.getElementById("consoleSearch") || document.getElementById("consoleSearchInput");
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
    { sectionId: "section-v2-qzone", saveBtnIds: ["qzSaveConfigBtn"] },
    { sectionId: "section-slang", saveBtnIds: ["slangConfigSave"], allowIds: ["slangEnabled", "slangAutoExtract", "slangAutoResearch", "slangAutoConfirm"] },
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
    if (isGoogleVariantMode() || !saveBtnId) return false;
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
        if (isGoogleVariantMode()) return;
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
    if (isGoogleVariantMode() || !sectionId) return false;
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
      if (c.classList) {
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
      var initNav = document.querySelector(".sidebar [data-page].active, .nav-item[data-page].active");
      if (initNav && initNav.dataset && initNav.dataset.page) {
        lastEnteredPrimaryPage = initNav.dataset.page;
      }
    }
    document.addEventListener("click", function (ev) {
      var navBtn = ev && ev.target && typeof ev.target.closest === "function"
        ? ev.target.closest(".sidebar [data-page], .nav-item[data-page]")
        : null;
      if (!navBtn || !navBtn.dataset || !navBtn.dataset.page) return;
      var targetPage = navBtn.dataset.page;
      if (targetPage === lastEnteredPrimaryPage) return;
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
