// ── Liquid Glass 纯函数 SDF 折射位移贴图生成器与 WebGL 真光路 GLSL 着色器源 (public/views/liquid-glass-optics.js) ──
(function () {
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

  function compileShader(glCtx, type, src) {
    var s = glCtx.createShader(type);
    glCtx.shaderSource(s, src);
    glCtx.compileShader(s);
    if (!glCtx.getShaderParameter(s, glCtx.COMPILE_STATUS)) {
      glCtx.deleteShader(s);
      return null;
    }
    return s;
  }
  function createProg(glCtx, vsSrc, fsSrc) {
    var vs = compileShader(glCtx, glCtx.VERTEX_SHADER, vsSrc);
    var fs = compileShader(glCtx, glCtx.FRAGMENT_SHADER, fsSrc);
    if (!vs || !fs) return null;
    var p = glCtx.createProgram();
    glCtx.attachShader(p, vs);
    glCtx.attachShader(p, fs);
    glCtx.bindAttribLocation(p, 0, 'aPos');
    glCtx.linkProgram(p);
    if (!glCtx.getProgramParameter(p, glCtx.LINK_STATUS)) return null;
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

  window.__lgOpticsMath = {
    encodeAspectIsotropicRgba: encodeAspectIsotropicRgba,
    generateSliderDropletMapUrl: generateSliderDropletMapUrl,
    generateAnalyticalSdfMapUrl: generateAnalyticalSdfMapUrl,
    generateCapsuleSnellMapUrl: generateCapsuleSnellMapUrl,
    generateSegmentedDropletMapUrl: generateSegmentedDropletMapUrl,
    generateDropletSquircleRimMapUrl: generateDropletSquircleRimMapUrl,
    compileShader: compileShader,
    createProg: createProg,
    VS_FULL: VS_FULL,
    FS_AURORA: FS_AURORA,
    VS_LENS: VS_LENS,
    FS_LENS: FS_LENS,
    FS_WALLPAPER: FS_WALLPAPER,
  };
})();
