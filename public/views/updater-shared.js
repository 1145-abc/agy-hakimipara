function hookLgSliderReactiveProps(input) {
  if (!input || input._lgValueHooked) return;
  input._lgValueHooked = true;
  try {
    const proto = Object.getPrototypeOf(input);
    const valDesc = (proto && Object.getOwnPropertyDescriptor(proto, 'value'))
      || (typeof HTMLInputElement !== 'undefined' && Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value'));
    if (valDesc && typeof valDesc.get === 'function' && typeof valDesc.set === 'function') {
      Object.defineProperty(input, 'value', {
        configurable: true,
        enumerable: true,
        get() { return valDesc.get.call(this); },
        set(v) {
          valDesc.set.call(this, v);
          setLgSliderPct(this);
        },
      });
    }
    const disDesc = (proto && Object.getOwnPropertyDescriptor(proto, 'disabled'))
      || (typeof HTMLInputElement !== 'undefined' && Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'disabled'));
    if (disDesc && typeof disDesc.get === 'function' && typeof disDesc.set === 'function') {
      Object.defineProperty(input, 'disabled', {
        configurable: true,
        enumerable: true,
        get() { return disDesc.get.call(this); },
        set(v) {
          disDesc.set.call(this, v);
          const wrap = this.closest?.('.lg-lens-slider');
          if (wrap) wrap.classList.toggle('is-disabled', Boolean(v));
        },
      });
    }
  } catch {}
}

var lgSliderResizeObs = null;
function syncLgSliderWidth(wrap, { useRect = false } = {}) {
  if (!wrap || !wrap.style?.setProperty) return;
  let w = 0;
  if (!useRect) {
    w = Number(wrap.clientWidth) || Number(wrap.offsetWidth) || 0;
  }
  if (w <= 4 && typeof wrap.getBoundingClientRect === 'function') {
    const r = wrap.getBoundingClientRect();
    if (r && Number.isFinite(r.width) && r.width > 4) w = r.width;
  }
  if (w <= 4) w = Number(wrap.clientWidth) || Number(wrap.offsetWidth) || 0;
  if (w > 4) wrap.style.setProperty('--slider-w', w.toFixed(2) + 'px');
  else if (!wrap.style.getPropertyValue?.('--slider-w')) wrap.style.setProperty('--slider-w', '200px');
}

function observeLgSliderWidth(wrap) {
  if (!wrap || wrap._lgWidthObserved) return;
  wrap._lgWidthObserved = true;
  if (typeof ResizeObserver === 'function') {
    if (!lgSliderResizeObs) {
      lgSliderResizeObs = new ResizeObserver((entries) => {
        for (const entry of entries) {
          const cr = entry.contentRect;
          if (cr && Number.isFinite(cr.width) && cr.width > 4 && entry.target?.style?.setProperty) {
            entry.target.style.setProperty('--slider-w', cr.width.toFixed(2) + 'px');
          } else {
            syncLgSliderWidth(entry.target);
          }
        }
      });
    }
    try { lgSliderResizeObs.observe(wrap); } catch {}
  }
}

function ensureLgThumbMirror(thumb) {
  if (!thumb) return;
  const hasMirror = Array.isArray(thumb.children)
    ? thumb.children.some((c) => c?.classList?.contains?.('lg-lens-mirror'))
    : Boolean(thumb.querySelector?.('.lg-lens-mirror'));
  if (hasMirror) return;
  const mirror = document.createElement('div');
  mirror.className = 'lg-lens-mirror';
  mirror.setAttribute?.('aria-hidden', 'true');
  const mirrorFill = document.createElement('div');
  mirrorFill.className = 'lg-lens-mirror-fill';
  mirror.appendChild(mirrorFill);
  if (thumb.firstChild && typeof thumb.insertBefore === 'function') {
    thumb.insertBefore(mirror, thumb.firstChild);
  } else {
    thumb.appendChild(mirror);
  }
}

function upgradeLgGlassSliders(root = document) {
  if (!root || typeof root.querySelectorAll !== 'function') return;
  const inputs = root.querySelectorAll('input[type="range"].lg-slider');
  const layoutProps = ['width', 'minWidth', 'maxWidth', 'flex', 'flexGrow', 'flexShrink', 'flexBasis'];
  const upgradedWraps = [];
  inputs.forEach((input) => {
    hookLgSliderReactiveProps(input);
    if (input.parentElement?.classList?.contains('lg-lens-slider')) {
      const existingWrap = input.parentElement;
      existingWrap.classList.toggle('is-disabled', Boolean(input.disabled));
      let thumb = (Array.isArray(existingWrap.children) && existingWrap.children.find((c) => c?.classList?.contains?.('lg-lens-thumb')))
        || existingWrap.querySelector?.('.lg-lens-thumb');
      if (!thumb) {
        const track = document.createElement('div');
        track.className = 'lg-lens-track';
        const fill = document.createElement('div');
        fill.className = 'lg-lens-fill';
        track.appendChild(fill);
        thumb = document.createElement('div');
        thumb.className = 'lg-lens-thumb';
        ensureLgThumbMirror(thumb);
        const refract = document.createElement('div');
        refract.className = 'lg-lens-refract';
        thumb.appendChild(refract);
        existingWrap.insertBefore(track, input);
        existingWrap.insertBefore(thumb, input);
      } else {
        ensureLgThumbMirror(thumb);
      }
      setLgSliderPct(input);
      upgradedWraps.push(existingWrap);
      return;
    }
    const wrap = document.createElement('div');
    wrap.className = 'lg-lens-slider';
    if (input.style) {
      for (const prop of layoutProps) {
        const val = input.style[prop];
        if (val) {
          wrap.style[prop] = val;
          input.style[prop] = '';
        }
      }
    }
    wrap.classList.toggle('is-disabled', Boolean(input.disabled));
    const track = document.createElement('div');
    track.className = 'lg-lens-track';
    const fill = document.createElement('div');
    fill.className = 'lg-lens-fill';
    track.appendChild(fill);
    const thumb = document.createElement('div');
    thumb.className = 'lg-lens-thumb';
    ensureLgThumbMirror(thumb);
    const refract = document.createElement('div');
    refract.className = 'lg-lens-refract';
    thumb.appendChild(refract);
    input.parentNode.insertBefore(wrap, input);
    wrap.append(track, thumb, input);
    setLgSliderPct(input);
    upgradedWraps.push(wrap);
  });
  // 全部 DOM 节点批量挂载完成后再统一读取一次宽度并挂载观察器，彻底消除 26 次写-读交替强制重排
  for (const w of upgradedWraps) {
    syncLgSliderWidth(w);
    observeLgSliderWidth(w);
  }
}

function setLgSliderPct(el) {
  if (!el) return;
  const min = el.min !== '' && el.min != null ? Number(el.min) : 0;
  const max = el.max !== '' && el.max != null ? Number(el.max) : 100;
  const rawVal = Number(el.value);
  const val = Number.isFinite(rawVal) ? rawVal : 0;
  const pct = max > min ? Math.min(100, Math.max(0, ((val - min) / (max - min)) * 100)) : 0;
  const pctStr = pct.toFixed(2) + '%';
  const ratioStr = (pct / 100).toFixed(4);
  el.style?.setProperty?.('--pct', pctStr);
  el.style?.setProperty?.('--pct-ratio', ratioStr);
  const wrap = el.closest?.('.lg-lens-slider') || (el.parentElement?.classList?.contains('lg-lens-slider') ? el.parentElement : null);
  if (wrap) {
    const isDis = Boolean(el.disabled);
    if (wrap._lgLastPctStr !== pctStr) {
      wrap._lgLastPctStr = pctStr;
      wrap.style.setProperty('--pct', pctStr);
      wrap.style.setProperty('--pct-ratio', ratioStr);
    }
    if (wrap._lgLastDisabled !== isDis) {
      wrap._lgLastDisabled = isDis;
      wrap.classList.toggle('is-disabled', isDis);
    }
  }
}

// ── Apple Liquid Glass 果冻折射透镜滑块 60fps Hooke 物理引擎（v3.5.0-beta.27 P2-1: 110ms/330ms 非对称临界阻尼成形消融 + 滞后 gelSpring + 归一化动量倾斜 + 指数橡皮筋越界阻尼）──
(() => {
  const states = new WeakMap();
  const activeSet = new Set();
  const pressedSet = new Set();
  let rafId = 0;
  let lastTs = 0;
  let activeDragHost = null;
  // c = 2*sqrt(k) 严格临界阻尼：按下 ~110ms 快速隆起零缩放超调，松手 ~330ms 从容消融
  const K_SCALE = 560;
  const D_SCALE = 47.3;
  const K_PRESS_FORM = 1850;
  const D_PRESS_FORM = 86.0;
  const K_PRESS_SUB = 210;
  const D_PRESS_SUB = 29.0;
  const K_GEL = 240;
  const D_GEL = 31.0;
  const K_SKEW = 255;
  const D_SKEW = 14.8;
  const K_OVER = 360;
  const D_OVER = 23.5;
  const MAX_OVER_PX = 8.0;
  const OVER_TAU_PX = 32.0;

  function isBypassed() {
    const root = document.documentElement;
    if (!root) return false;
    if (root.classList?.contains('spring-reduced-motion')) return true;
    const variant = root.dataset ? root.dataset.themeVariant : root.getAttribute?.('data-theme-variant');
    if (typeof variant === 'string' && variant.startsWith('google-')) return true;
    if (typeof __reducedMotionQuery !== 'undefined' && __reducedMotionQuery && __reducedMotionQuery.matches) return true;
    return false;
  }

  function isNoMagnetic() {
    const root = document.documentElement;
    return Boolean(root && ((root.dataset && root.dataset.noMagnetic === '1') || root.getAttribute?.('data-no-magnetic') === '1'));
  }

  function getHost(target) {
    const input = target?.closest?.('input[type="range"].lg-slider');
    if (!input) return null;
    const wrap = input.closest?.('.lg-lens-slider') || input;
    return { input, wrap };
  }

  function getState(wrap, input) {
    let st = states.get(wrap);
    if (!st) {
      st = {
        sx: 1, sy: 1, vx: 0, vy: 0,
        tx: 1, ty: 1,
        skew: 0, vSkew: 0, tSkew: 0,
        track: 1, vTrack: 0, tTrack: 1,
        pressP: 0, vPress: 0, tPress: 0,
        gel: 0, vGel: 0, tGel: 0,
        overX: 0, vOverX: 0, tOverX: 0,
        hovered: false, active: false,
        lastVal: Number(input?.value) || 0,
        lastInputTs: 0,
        snapRect: null,
        lastSubsiding: false,
        lastVars: Object.create(null),
      };
      states.set(wrap, st);
    }
    return st;
  }

  function syncTargets(st) {
    const noMag = isNoMagnetic();
    if (st.active) {
      const overRatio = Math.min(1, Math.abs(st.tOverX) / MAX_OVER_PX);
      st.tPress = 1;
      st.tx = 1.52 + overRatio * 0.16;
      st.ty = 1.46 - overRatio * 0.18;
      st.tTrack = 1.18 - overRatio * 0.06;
      st.tSkew = noMag ? 0 : -(st.tOverX / MAX_OVER_PX) * 5.5;
    } else if (st.hovered && !noMag) {
      st.tPress = 0;
      st.tOverX = 0;
      st.tSkew = 0;
      st.tx = 1.06;
      st.ty = 1.05;
      st.tTrack = 1.08;
    } else {
      st.tPress = 0;
      st.tOverX = 0;
      st.tSkew = 0;
      st.tx = 1;
      st.ty = 1;
      st.tTrack = 1;
    }
  }

  function setWrapVar(wrap, st, prop, val) {
    if (st.lastVars[prop] === val) return;
    st.lastVars[prop] = val;
    wrap.style.setProperty(prop, val);
  }
  const qRangeScale = (v) => (Math.abs(v - 1) < 0.0015 ? '1.0000' : (Math.round(v * 500) / 500).toFixed(4));
  const qRangeUnit = (v) => (v <= 0.002 ? '0.0000' : (v >= 0.998 && v <= 1.002 ? '1.0000' : (Math.round(v * 250) / 250).toFixed(4)));
  const qRangeSkew = (v) => (Math.abs(v) < 0.04 ? '0deg' : (Math.round(v * 20) / 20).toFixed(2) + 'deg');
  const qRangePx = (v) => (Math.abs(v) < 0.02 ? '0px' : (Math.round(v * 50) / 50).toFixed(2) + 'px');

  function writeWrapVars(wrap, st) {
    const overClamped = Math.max(-12, Math.min(12, st.overX));
    const overRatio = Math.min(1, Math.abs(overClamped) / MAX_OVER_PX);
    const pr = Math.max(0, Math.min(1.02, st.pressP));
    const gelClamped = Math.max(0, Math.min(0.24, st.gel));
    const thumbChroma = Math.min(1.45, pr * 0.88 + Math.min(0.62, Math.max(Math.abs(st.skew) / 9, gelClamped * 2.8)) + overRatio * 0.25);
    setWrapVar(wrap, st, '--thumb-sx', qRangeScale(Math.max(0.76, Math.min(1.85, st.sx))));
    setWrapVar(wrap, st, '--thumb-sy', qRangeScale(Math.max(0.72, Math.min(1.68, st.sy))));
    setWrapVar(wrap, st, '--thumb-skew', qRangeSkew(Math.max(-18, Math.min(18, st.skew))));
    setWrapVar(wrap, st, '--track-sy', qRangeScale(Math.max(0.90, Math.min(1.36, st.track))));
    setWrapVar(wrap, st, '--press-p', qRangeUnit(pr));
    setWrapVar(wrap, st, '--thumb-gel', qRangeUnit(gelClamped));
    setWrapVar(wrap, st, '--thumb-chroma', thumbChroma <= 0.005 ? '0' : (Math.round(thumbChroma * 100) / 100).toFixed(2));
    if (Math.abs(st.skew) > 0.15) setWrapVar(wrap, st, '--thumb-dir', st.skew <= 0 ? '1' : '-1');
    setWrapVar(wrap, st, '--over-x', qRangePx(overClamped));
    setWrapVar(wrap, st, '--track-over-x', qRangePx(overClamped * 0.36));
    setWrapVar(wrap, st, '--track-sx', qRangeScale(1 + overRatio * 0.022));
    const nextSubsiding = Boolean(!st.active && pr > 0.015);
    if (st.lastSubsiding !== nextSubsiding) {
      st.lastSubsiding = nextSubsiding;
      wrap.classList?.toggle?.('is-subsiding', nextSubsiding);
    }
  }

  function resetWrapNeutral(wrap, st) {
    st.sx = 1; st.sy = 1; st.tx = 1; st.ty = 1; st.vx = 0; st.vy = 0;
    st.skew = 0; st.vSkew = 0; st.tSkew = 0;
    st.track = 1; st.vTrack = 0; st.tTrack = 1;
    st.pressP = 0; st.vPress = 0; st.tPress = 0;
    st.gel = 0; st.vGel = 0; st.tGel = 0;
    st.overX = 0; st.vOverX = 0; st.tOverX = 0;
    wrap.classList?.remove?.('is-subsiding');
    writeWrapVars(wrap, st);
  }

  function kick(wrap) {
    if (isBypassed()) {
      const st = states.get(wrap);
      if (st) resetWrapNeutral(wrap, st);
      return;
    }
    activeSet.add(wrap);
    if (!rafId) {
      lastTs = performance.now();
      rafId = requestAnimationFrame(step);
    }
  }

  function step(now) {
    if (isBypassed()) {
      for (const wrap of [...activeSet]) {
        const st = states.get(wrap);
        if (st && wrap.isConnected) resetWrapNeutral(wrap, st);
      }
      activeSet.clear();
      rafId = 0;
      return;
    }
    const dt = Math.min(0.032, Math.max(0.004, (now - lastTs) / 1000 || 0.016));
    const sub = dt * 0.25;
    const noMag = isNoMagnetic();
    lastTs = now;
    for (const wrap of [...activeSet]) {
      if (!wrap.isConnected) { activeSet.delete(wrap); continue; }
      const st = states.get(wrap);
      if (!st) { activeSet.delete(wrap); continue; }
      const baseSx = (st.hovered && !noMag) ? 1.06 : 1;
      const baseSy = (st.hovered && !noMag) ? 1.05 : 1;
      const baseTr = (st.hovered && !noMag) ? 1.08 : 1;
      for (let i = 0; i < 4; i += 1) {
        const kPr = st.tPress > st.pressP ? K_PRESS_FORM : K_PRESS_SUB;
        const dPr = st.tPress > st.pressP ? D_PRESS_FORM : D_PRESS_SUB;
        st.vPress += ((st.tPress - st.pressP) * kPr - st.vPress * dPr) * sub;
        st.pressP += st.vPress * sub;

        st.vGel += ((st.tGel - st.gel) * K_GEL - st.vGel * D_GEL) * sub;
        st.gel += st.vGel * sub;
        st.tGel *= Math.max(0, 1 - 14 * sub);

        st.vOverX += ((st.tOverX - st.overX) * K_OVER - st.vOverX * D_OVER) * sub;
        st.overX += st.vOverX * sub;

        const overRatio = Math.min(1, Math.abs(st.overX) / MAX_OVER_PX);
        const pr = Math.max(0, Math.min(1.02, st.pressP));
        const gelNow = noMag ? 0 : Math.max(0, Math.min(0.24, st.gel));
        const tsx = baseSx + (1.52 - baseSx) * pr + gelNow + overRatio * 0.16;
        const tsy = baseSy + (1.46 - baseSy) * pr - gelNow * 0.65 - overRatio * 0.18;
        const tTr = baseTr + (1.18 - baseTr) * pr - overRatio * 0.06;

        st.vx += ((tsx - st.sx) * K_SCALE - st.vx * D_SCALE) * sub;
        st.vy += ((tsy - st.sy) * K_SCALE - st.vy * D_SCALE) * sub;
        st.vTrack += ((tTr - st.track) * K_SCALE - st.vTrack * D_SCALE) * sub;
        st.vSkew += ((st.tSkew - st.skew) * K_SKEW - st.vSkew * D_SKEW) * sub;

        st.sx += st.vx * sub;
        st.sy += st.vy * sub;
        st.track += st.vTrack * sub;
        st.skew += st.vSkew * sub;
      }
      syncTargets(st);
      writeWrapVars(wrap, st);
      const settled = Math.abs(st.tx - st.sx) < 0.002 && Math.abs(st.vx) < 0.01
        && Math.abs(st.ty - st.sy) < 0.002 && Math.abs(st.vy) < 0.01
        && Math.abs(st.tSkew - st.skew) < 0.05 && Math.abs(st.vSkew) < 0.12
        && Math.abs(st.tTrack - st.track) < 0.002 && Math.abs(st.vTrack) < 0.01
        && Math.abs(st.tPress - st.pressP) < 0.003 && Math.abs(st.vPress) < 0.015
        && Math.abs(st.gel) < 0.002 && Math.abs(st.vGel) < 0.015
        && Math.abs(st.tOverX - st.overX) < 0.04 && Math.abs(st.vOverX) < 0.12;
      if (settled) {
        st.sx = st.tx; st.sy = st.ty; st.skew = st.tSkew; st.track = st.tTrack;
        st.pressP = st.tPress; st.gel = 0; st.tGel = 0; st.overX = st.tOverX;
        st.vx = 0; st.vy = 0; st.vSkew = 0; st.vTrack = 0; st.vPress = 0; st.vGel = 0; st.vOverX = 0;
        writeWrapVars(wrap, st);
        activeSet.delete(wrap);
      }
    }
    rafId = activeSet.size > 0 ? requestAnimationFrame(step) : 0;
  }

  document.addEventListener('mouseover', (e) => {
    const host = getHost(e.target);
    if (!host || host.input.disabled || host.wrap.contains(e.relatedTarget)) return;
    const st = getState(host.wrap, host.input);
    st.hovered = true;
    host.wrap.classList.add('is-hovered');
    if (!st.active) {
      syncTargets(st);
    }
    kick(host.wrap);
  });

  document.addEventListener('mouseout', (e) => {
    const host = getHost(e.target);
    if (!host || host.wrap.contains(e.relatedTarget)) return;
    const st = getState(host.wrap, host.input);
    st.hovered = false;
    host.wrap.classList.remove('is-hovered');
    if (!st.active) {
      syncTargets(st);
    }
    kick(host.wrap);
  });

  document.addEventListener('pointerdown', (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    const host = getHost(e.target);
    if (!host || host.input.disabled) return;
    syncLgSliderWidth(host.wrap, { useRect: true });
    const st = getState(host.wrap, host.input);
    st.snapRect = host.wrap.getBoundingClientRect?.() || null;
    activeDragHost = host;
    if (typeof window !== 'undefined') window.__lgRangeDragging = true;
    pressedSet.add(host.wrap);
    st.active = true;
    st.tOverX = 0;
    st.lastVal = Number(host.input.value) || 0;
    st.lastInputTs = performance.now();
    st.lastSubsiding = false;
    host.wrap.classList.remove('is-subsiding');
    host.wrap.classList.add('is-active');
    syncTargets(st);
    kick(host.wrap);
  });

  window.addEventListener('pointermove', (e) => {
    if (!activeDragHost) return;
    const { wrap, input } = activeDragHost;
    const st = states.get(wrap);
    if (!st || !st.active || !wrap.isConnected || input.disabled) return;
    if (isBypassed()) return;
    const rect = st.snapRect || wrap.getBoundingClientRect?.();
    if (!rect || rect.width <= 4) return;
    const relX = e.clientX - rect.left;
    let excess = 0;
    let sign = 0;
    if (relX < 0) {
      excess = -relX;
      sign = -1;
    } else if (relX > rect.width) {
      excess = relX - rect.width;
      sign = 1;
    }
    const nextOver = excess > 0
      ? sign * MAX_OVER_PX * (1 - Math.exp(-excess / OVER_TAU_PX))
      : 0;
    if (Math.abs(nextOver - st.tOverX) > 0.02) {
      st.tOverX = nextOver;
      if (sign < 0) setWrapVar(wrap, st, '--track-origin-x', '100%');
      else if (sign > 0) setWrapVar(wrap, st, '--track-origin-x', '0%');
      syncTargets(st);
      kick(wrap);
    }
  }, { passive: true });

  const releaseAllActive = () => {
    activeDragHost = null;
    if (typeof window !== 'undefined') window.__lgRangeDragging = false;
    if (pressedSet.size === 0) return;
    const list = [...pressedSet];
    pressedSet.clear();
    for (const wrap of list) {
      const st = states.get(wrap);
      wrap.classList.remove('is-active');
      if (!st) continue;
      st.active = false;
      st.snapRect = null;
      st.tOverX = 0;
      st.tGel = 0;
      syncTargets(st);
      kick(wrap);
    }
  };
  window.addEventListener('pointerup', releaseAllActive);
  window.addEventListener('pointercancel', releaseAllActive);
  window.addEventListener('blur', releaseAllActive);

  document.addEventListener('input', (e) => {
    const host = getHost(e.target);
    if (!host) return;
    setLgSliderPct(host.input);
    const st = getState(host.wrap, host.input);
    const min = Number(host.input.min);
    const max = Number(host.input.max);
    const lo = Number.isFinite(min) ? min : 0;
    const hi = Number.isFinite(max) ? max : 100;
    const span = hi > lo ? (hi - lo) : 100;
    const cur = Number(host.input.value) || 0;
    const normDelta = (cur - st.lastVal) / span;
    const absNorm = Math.abs(normDelta);
    const now = performance.now();
    const dtIn = Math.max(0.008, (now - (st.lastInputTs || now)) / 1000);
    st.lastVal = cur;
    st.lastInputTs = now;
    if (absNorm > 0.00001 && !isBypassed()) {
      const pctStep = absNorm * 100;
      const normSpeed = Math.min(6.5, absNorm / dtIn);
      const dir = normDelta > 0 ? -1 : 1;
      if (!isNoMagnetic()) {
        st.tGel = Math.min(0.22, st.tGel + 0.055 + pctStep * 0.006 + normSpeed * 0.020);
        st.vGel += Math.min(2.4, 0.42 + pctStep * 0.14 + normSpeed * 0.28);
        st.vSkew += dir * Math.min(135, 24 + pctStep * 10.5 + normSpeed * 18);
      }
      kick(host.wrap);
    }
  });

  if (typeof window !== 'undefined') {
    window.__lgSliderEngine = {
      getState: (wrap) => states.get(wrap),
      isRunning: () => rafId !== 0,
      activeCount: () => activeSet.size,
    };
  }

  upgradeLgGlassSliders(document);
})();

function syncWakeSliderLabels() {
  const probSlider = document.getElementById('v2ProbSlider');
  const probLabel = document.getElementById('v2ProbSliderVal');
  if (probSlider && probLabel) {
    setLgSliderPct(probSlider);
    const pct = Math.max(0, Math.min(30, Math.round(Number(probSlider.value) || 0)));
    probLabel.textContent = pct === 0 ? '0%（仅点名唤醒）' : `${pct}%（约每 ${Math.max(1, Math.round(100 / pct))} 句接 1 次）`;
  }
  const hourSlider = document.getElementById('v2HourLimitSlider');
  const hourLabel = document.getElementById('v2HourLimitSliderVal');
  if (hourSlider && hourLabel) {
    setLgSliderPct(hourSlider);
    const lim = Math.max(5, Math.min(60, Math.round(Number(hourSlider.value) || 12)));
    const directFloor = Math.max(lim * 3, 60);
    hourLabel.textContent = `${lim} 次/时（@ 独立保底 ${directFloor} 次）`;
  }
  const stickerSlider = document.getElementById('v2StickerProbSlider');
  const stickerLabel = document.getElementById('v2StickerProbSliderVal');
  if (stickerSlider && stickerLabel) {
    setLgSliderPct(stickerSlider);
    const pct = Math.max(0, Math.min(100, Math.round(Number(stickerSlider.value) ?? 100)));
    stickerLabel.textContent = pct === 0
      ? '0%（已硬性禁发表情包）'
      : (pct >= 100 ? '100%（不限，按语境自主发）' : `${pct}%（最多 ${pct}% 回复回合允许配表情）`);
  }
  const concSlider = document.getElementById('v2ConcurrencySlider');
  const concLabel = document.getElementById('v2ConcurrencySliderVal');
  const concNote = document.getElementById('v2ConcurrencyRiskNote');
  if (concSlider && concLabel) {
    setLgSliderPct(concSlider);
    const rawConcVal = concSlider.value === '' ? 2 : Number(concSlider.value);
    const conc = rawConcVal === 0 ? 0 : (Number.isFinite(rawConcVal) && rawConcVal > 0 ? Math.min(16, Math.max(1, Math.round(rawConcVal))) : 2);
    if (conc === 0) {
      concLabel.textContent = '0（∞ 无限制 · 高风险）';
      concLabel.style.color = '#ef4444';
      if (concNote) {
        concNote.textContent = '🚨 无限制并发（0）：所有群聊与私聊消息立即并行唤醒，极易触发上游 API 429 限流/熔断与高额度消耗！';
        concNote.style.color = '#ef4444';
      }
    } else if (conc <= 2) {
      concLabel.textContent = `${conc} 路并发（推荐默认，超限自动排队）`;
      concLabel.style.color = 'var(--accent)';
      if (concNote) {
        concNote.textContent = `默认 ${conc} 路并发最稳：多群或群聊+私聊超出时自动排队依次回复，不会丢消息。`;
        concNote.style.color = '';
      }
    } else if (conc <= 6) {
      concLabel.textContent = `${conc} 路并发（⚠️ 注意限流风险）`;
      concLabel.style.color = '#f59e0b';
      if (concNote) {
        concNote.textContent = `⚠️ 风险提示：并发调高至 ${conc} 路会加快多群响应，但会提高瞬时 Token 消耗与触发上游 429 限流的概率，建议按实际活跃群数适度设置。`;
        concNote.style.color = '#f59e0b';
      }
    } else {
      concLabel.textContent = `${conc} 路并发（🚨 高风险）`;
      concLabel.style.color = '#ef4444';
      if (concNote) {
        concNote.textContent = `🚨 高并发风险警告：同时并发 ${conc} 个会话极易触发上游 API 429 限流/熔断保护并快速消耗周额度，仅建议临时测试或高配额度下使用！`;
        concNote.style.color = '#ef4444';
      }
    }
  }
  syncSmartChimeSliderLabels();
}

function syncSmartChimeSliderLabels() {
  const pctPairs = [
    ['v2ScChimeProb', 'v2ScChimeProbVal'],
    ['v2ScPrivVoiceProb', 'v2ScPrivVoiceProbVal'],
    ['v2ScGroupVoiceProb', 'v2ScGroupVoiceProbVal'],
    ['v2ScPrivStickerProb', 'v2ScPrivStickerProbVal'],
    ['v2ScGroupStickerProb', 'v2ScGroupStickerProbVal'],
  ];
  for (const [sid, vid] of pctPairs) {
    const sEl = document.getElementById(sid);
    const vEl = document.getElementById(vid);
    if (sEl) setLgSliderPct(sEl);
    if (sEl && vEl) {
      const pct = Math.max(0, Math.min(100, Math.round(Number(sEl.value) || 0)));
      vEl.textContent = `${pct}%`;
    }
  }
  const thEl = document.getElementById('v2ScTopicThreshold');
  const thValEl = document.getElementById('v2ScTopicThresholdVal');
  if (thEl) setLgSliderPct(thEl);
  if (thEl && thValEl) {
    const th = Math.max(0, Math.min(1, Number(thEl.value) || 0));
    thValEl.textContent = th === 0 ? '0' : th.toFixed(2);
  }
}

function collectSmartChimeFormPayload() {
  const readPctProb = (id, defPct) => {
    const el = document.getElementById(id);
    const raw = (el && el.value !== '' && Number.isFinite(Number(el.value))) ? Number(el.value) : defPct;
    return Math.min(1, Math.max(0, Math.round(raw) / 100));
  };
  const readClampInt = (id, defVal, min, max) => {
    const el = document.getElementById(id);
    const raw = (el && el.value !== '' && Number.isFinite(Number(el.value))) ? Number(el.value) : defVal;
    return Math.min(max, Math.max(min, Math.round(raw)));
  };
  const thEl = document.getElementById('v2ScTopicThreshold');
  const thRaw = (thEl && thEl.value !== '' && Number.isFinite(Number(thEl.value))) ? Number(thEl.value) : 0.25;
  return {
    autoAsrEnabled: document.getElementById('v2AutoAsrEnabled')?.checked !== false,
    chimeProbability: readPctProb('v2ScChimeProb', 20),
    topicRelevanceThreshold: Math.min(1, Math.max(0, Math.round(thRaw * 100) / 100)),
    privateAutoVoiceProb: readPctProb('v2ScPrivVoiceProb', 0),
    groupAutoVoiceProb: readPctProb('v2ScGroupVoiceProb', 0),
    privateAutoStickerProb: readPctProb('v2ScPrivStickerProb', 25),
    groupAutoStickerProb: readPctProb('v2ScGroupStickerProb', 20),
    chimeCooldownSec: readClampInt('v2ScCooldownSec', 30, 0, 3600),
    nonOwnerHourlyCap: readClampInt('v2ScNonOwnerHourlyCap', 15, 0, 500),
    streakMaxReplies: readClampInt('v2ScStreakMax', 6, 0, 50),
    streakWindowSec: readClampInt('v2ScStreakWindowSec', 180, 10, 3600),
    burstMaxReplies: readClampInt('v2ScBurstMax', 10, 0, 200),
    burstWindowSec: readClampInt('v2ScBurstWindowSec', 120, 10, 3600),
    noOwnerStreakBrake: readClampInt('v2ScNoOwnerBrake', 6, 0, 200),
    autoVoiceMaxChars: readClampInt('v2ScAutoVoiceMaxChars', 60, 5, 300),
    nightQuietStartHour: readClampInt('v2ScNightStart', 1, 0, 24),
    nightQuietEndHour: readClampInt('v2ScNightEnd', 8, 0, 24),
  };
}

function fillSmartChimeForm(scRaw) {
  const sc = (scRaw && typeof scRaw === 'object') ? scRaw : {};
  const asrEl = document.getElementById('v2AutoAsrEnabled');
  if (asrEl) asrEl.checked = sc.autoAsrEnabled !== false;
  const setSliderPctVal = (id, prob, defPct) => {
    const el = document.getElementById(id);
    if (!el) return;
    const pct = Number.isFinite(Number(prob)) ? Math.round(Math.min(1, Math.max(0, Number(prob))) * 100) : defPct;
    el.value = String(pct);
  };
  setSliderPctVal('v2ScChimeProb', sc.chimeProbability, 20);
  setSliderPctVal('v2ScPrivVoiceProb', sc.privateAutoVoiceProb, 0);
  setSliderPctVal('v2ScGroupVoiceProb', sc.groupAutoVoiceProb, 0);
  setSliderPctVal('v2ScPrivStickerProb', sc.privateAutoStickerProb, 25);
  setSliderPctVal('v2ScGroupStickerProb', sc.groupAutoStickerProb, 20);
  const thEl = document.getElementById('v2ScTopicThreshold');
  if (thEl) {
    const th = Number.isFinite(Number(sc.topicRelevanceThreshold))
      ? Math.min(1, Math.max(0, Number(sc.topicRelevanceThreshold)))
      : 0.25;
    thEl.value = String(th);
  }
  const setNumVal = (id, val, defVal) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.value = String(Number.isFinite(Number(val)) ? Math.round(Number(val)) : defVal);
  };
  setNumVal('v2ScCooldownSec', sc.chimeCooldownSec, 30);
  setNumVal('v2ScNonOwnerHourlyCap', sc.nonOwnerHourlyCap, 15);
  setNumVal('v2ScStreakMax', sc.streakMaxReplies, 6);
  setNumVal('v2ScStreakWindowSec', sc.streakWindowSec, 180);
  setNumVal('v2ScBurstMax', sc.burstMaxReplies, 10);
  setNumVal('v2ScBurstWindowSec', sc.burstWindowSec, 120);
  setNumVal('v2ScNoOwnerBrake', sc.noOwnerStreakBrake, 6);
  setNumVal('v2ScAutoVoiceMaxChars', sc.autoVoiceMaxChars, 60);
  setNumVal('v2ScNightStart', sc.nightQuietStartHour, 1);
  setNumVal('v2ScNightEnd', sc.nightQuietEndHour, 8);
  syncSmartChimeSliderLabels();
}

function collectWakeSlidersPayload(forceSyncMode = true) {
  const probSlider = document.getElementById('v2ProbSlider');
  const hourSlider = document.getElementById('v2HourLimitSlider');
  const stickerSlider = document.getElementById('v2StickerProbSlider');
  const concSlider = document.getElementById('v2ConcurrencySlider');
  if (!probSlider || !hourSlider) return null;
  const prob = Number((Number(probSlider.value) / 100).toFixed(2));
  const hourLimit = Math.max(5, Math.min(60, Math.round(Number(hourSlider.value) || 12)));
  const stickerProb = stickerSlider
    ? Math.min(1, Math.max(0, Number((Number(stickerSlider.value) / 100).toFixed(2))))
    : null;
  const concVal = concSlider && concSlider.value !== ''
    ? (() => {
        const raw = Number(concSlider.value);
        if (!Number.isFinite(raw)) return 2;
        const r = Math.round(raw);
        return r <= 0 ? 0 : Math.min(16, Math.max(1, r));
      })()
    : null;
  return {
    prob,
    hourLimit,
    stickerProb,
    concVal,
    body: {
      wake: {
        recommendedProbability: prob,
        maxWakePerHour: hourLimit,
      },
      ...(stickerProb !== null ? { sticker: { sendProbability: stickerProb } } : {}),
      ...(concVal !== null ? { maxConcurrentTurns: concVal } : {}),
      activePreset: '',
      forceSyncSessions: forceSyncMode,
    },
  };
}

let __v2WakeSlidersAutoSaveTimer = null;
function scheduleWakeSlidersAutoSave() {
  if (typeof window !== 'undefined' && window.__v2HydratingForm) return;
  if (__v2WakeSlidersAutoSaveTimer) clearTimeout(__v2WakeSlidersAutoSaveTimer);
  const msgEl = document.getElementById('v2SliderMsg');
  if (msgEl) {
    msgEl.textContent = '自动保存中…';
    msgEl.className = 'meta';
  }
  __v2WakeSlidersAutoSaveTimer = setTimeout(async () => {
    __v2WakeSlidersAutoSaveTimer = null;
    const snap = collectWakeSlidersPayload(true);
    if (!snap) return;
    try {
      const r = await api('/api/socialV2/config', 'POST', snap.body);
      if (r && r.ok) {
        if (typeof markV2ManualPresetState === 'function') markV2ManualPresetState();
        else if (typeof syncV2PresetCards === 'function') syncV2PresetCards('');
        if (typeof updateV2PromptOverheadCard === 'function') updateV2PromptOverheadCard();
        if (typeof renderV2WakeMonitor === 'function') void renderV2WakeMonitor();
        if (typeof window !== 'undefined' && window.__lgAppleMotion?.showAutoSaveWhisper) {
          window.__lgAppleMotion.showAutoSaveWhisper('section-social-v2');
        }
        const stkText = snap.stickerProb !== null ? ` · 表情 ${Math.round(snap.stickerProb * 100)}%` : '';
        const concText = snap.concVal !== null ? (snap.concVal === 0 ? ' · 并发不限' : ` · 并发 ${snap.concVal} 路`) : '';
        if (msgEl) {
          msgEl.textContent = `✅ 已自动保存：接话 ${Math.round(snap.prob * 100)}% · ${snap.hourLimit} 次/时${stkText}${concText}`;
          msgEl.className = 'meta ok';
        }
      } else if (msgEl) {
        msgEl.textContent = '❌ ' + (r?.error || '自动保存失败');
        msgEl.className = 'meta err';
      }
    } catch (err) {
      if (msgEl) {
        msgEl.textContent = '❌ ' + (err?.message ?? err);
        msgEl.className = 'meta err';
      }
    }
  }, 260);
}

document.getElementById('v2ProbSlider')?.addEventListener('input', function () {
  const recInput = document.getElementById('v2RecProb');
  if (recInput) recInput.value = (Number(this.value) / 100).toFixed(2);
  syncWakeSliderLabels();
  if (typeof updateV2PromptOverheadCard === 'function') updateV2PromptOverheadCard();
});
document.getElementById('v2ProbSlider')?.addEventListener('change', scheduleWakeSlidersAutoSave);

document.getElementById('v2HourLimitSlider')?.addEventListener('input', function () {
  const hourInput = document.getElementById('v2MaxWakeHour');
  if (hourInput) hourInput.value = String(this.value);
  syncWakeSliderLabels();
  if (typeof updateV2PromptOverheadCard === 'function') updateV2PromptOverheadCard();
});
document.getElementById('v2HourLimitSlider')?.addEventListener('change', scheduleWakeSlidersAutoSave);

document.getElementById('v2StickerProbSlider')?.addEventListener('input', function () {
  const spInput = document.getElementById('v2StickerSendProb');
  if (spInput) spInput.value = (Number(this.value) / 100).toFixed(2);
  syncWakeSliderLabels();
  if (typeof updateV2PromptOverheadCard === 'function') updateV2PromptOverheadCard();
});
document.getElementById('v2StickerProbSlider')?.addEventListener('change', scheduleWakeSlidersAutoSave);

document.getElementById('v2ConcurrencySlider')?.addEventListener('input', function () {
  syncWakeSliderLabels();
});
document.getElementById('v2ConcurrencySlider')?.addEventListener('change', scheduleWakeSlidersAutoSave);

(function bindSmartChimeControls() {
  const sliderIds = [
    'v2ScChimeProb',
    'v2ScTopicThreshold',
    'v2ScPrivVoiceProb',
    'v2ScGroupVoiceProb',
    'v2ScPrivStickerProb',
    'v2ScGroupStickerProb',
  ];
  const numIds = [
    'v2ScCooldownSec',
    'v2ScNonOwnerHourlyCap',
    'v2ScStreakMax',
    'v2ScStreakWindowSec',
    'v2ScBurstMax',
    'v2ScBurstWindowSec',
    'v2ScNoOwnerBrake',
    'v2ScAutoVoiceMaxChars',
    'v2ScNightStart',
    'v2ScNightEnd',
  ];
  let saveTimer = null;
  const scheduleQuickSave = () => {
    if (typeof window !== 'undefined' && window.__v2HydratingForm) return;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      saveTimer = null;
      try {
        const scPayload = collectSmartChimeFormPayload();
        const r = await api('/api/socialV2/config', 'POST', { smartChime: scPayload, activePreset: '' });
        if (r && r.ok) {
          if (typeof markV2ManualPresetState === 'function') markV2ManualPresetState();
          else if (typeof syncV2PresetCards === 'function') syncV2PresetCards('');
          if (typeof window !== 'undefined' && window.__lgAppleMotion?.showAutoSaveWhisper) {
            window.__lgAppleMotion.showAutoSaveWhisper('section-social-v2');
          }
          const msgEl = document.getElementById('v2SliderMsg');
          if (msgEl) {
            msgEl.textContent = '✅ 智能插话与语音设置已自动保存';
            msgEl.className = 'meta ok';
          }
        }
      } catch {}
    }, 280);
  };
  for (const sid of sliderIds) {
    const el = document.getElementById(sid);
    if (!el) continue;
    el.addEventListener('input', syncSmartChimeSliderLabels);
    el.addEventListener('change', scheduleQuickSave);
  }
  for (const nid of numIds) {
    document.getElementById(nid)?.addEventListener('change', scheduleQuickSave);
  }
  document.getElementById('v2AutoAsrEnabled')?.addEventListener('change', scheduleQuickSave);
  syncSmartChimeSliderLabels();
})();

document.getElementById('v2ApplyWakeSlidersBtn')?.addEventListener('click', async function () {
  if (__v2WakeSlidersAutoSaveTimer) {
    clearTimeout(__v2WakeSlidersAutoSaveTimer);
    __v2WakeSlidersAutoSaveTimer = null;
  }
  const snap = collectWakeSlidersPayload('all');
  const msgEl = document.getElementById('v2SliderMsg');
  if (!snap) return;
  this.disabled = true;
  if (msgEl) {
    msgEl.textContent = '重置单群微调并同步全群中…';
    msgEl.className = 'meta';
  }
  try {
    const r = await api('/api/socialV2/config', 'POST', {
      ...snap.body,
      smartChime: collectSmartChimeFormPayload(),
    });
    if (r && r.ok) {
      if (typeof loadV2Config === 'function') await loadV2Config({ preserveFocused: true });
      if (typeof markV2ManualPresetState === 'function') markV2ManualPresetState();
      else if (typeof syncV2PresetCards === 'function') syncV2PresetCards('');
      if (typeof renderV2WakeMonitor === 'function') void renderV2WakeMonitor();
      const countText = r.forceSyncedCount ? `，已统一刷新 ${r.forceSyncedCount} 个存量会话（含重置单群微调）` : '';
      const stkText = snap.stickerProb !== null ? ` · 表情 ${Math.round(snap.stickerProb * 100)}%` : '';
      const concText = snap.concVal !== null ? (snap.concVal === 0 ? ' · 并发 无限制' : ` · 并发 ${snap.concVal} 路`) : '';
      const riskWarn = snap.concVal !== null && (snap.concVal === 0 || snap.concVal > 2) ? '（注意上游限流与额度消耗）' : '';
      if (msgEl) {
        msgEl.textContent = `✅ 已同步全群：${Math.round(snap.prob * 100)}% / 每小时 ${snap.hourLimit} 次${stkText}${concText}${countText}`;
        msgEl.className = 'meta ok';
      }
      showConsoleToast(`✅ 已同步到全部群会话（${Math.round(snap.prob * 100)}%，上限 ${snap.hourLimit} 次/时${stkText}${concText}）${riskWarn}`);
    } else {
      if (msgEl) {
        msgEl.textContent = '❌ ' + (r?.error || '保存失败');
        msgEl.className = 'meta err';
      }
    }
  } catch (err) {
    if (msgEl) {
      msgEl.textContent = '❌ ' + (err?.message ?? err);
      msgEl.className = 'meta err';
    }
  } finally {
    this.disabled = false;
  }
});

/**
 * 同步服务端白名单快照；若当前没有未保存草稿，则同步刷新输入框。
 */
function applySavedWhitelistSnapshot(w) {
  if (!w || typeof w !== 'object') return;
  const ownerStr = w.ownerQQ != null ? String(w.ownerQQ).trim() : '';
  const gArr = (w.allow?.groups || []).map((x) => String(x).trim()).filter(Boolean);
  const pArr = (w.allow?.private || []).map((x) => String(x).trim()).filter(Boolean);
  wlSavedState = {
    ownerQQ: ownerStr,
    groups: new Set(gArr),
    privates: new Set(pArr),
    loaded: true,
  };
  if (!wlDraftDirty) {
    const ownerEl = document.getElementById('obOwnerQQ');
    const gEl = document.getElementById('obAllowGroups');
    const pEl = document.getElementById('obAllowPrivate');
    if (ownerEl && document.activeElement !== ownerEl) ownerEl.value = ownerStr;
    if (gEl && document.activeElement !== gEl) gEl.value = gArr.join(', ');
    if (pEl && document.activeElement !== pEl) pEl.value = pArr.join(', ');
  }
}

function setsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function computeWlDirty() {
  if (!wlSavedState.loaded) return false;
  const curOwner = String(document.getElementById('obOwnerQQ')?.value || '').trim();
  const curGroups = parseCsvIdSet('obAllowGroups');
  const curPrivates = parseCsvIdSet('obAllowPrivate');
  return curOwner !== wlSavedState.ownerQQ
    || !setsEqual(curGroups, wlSavedState.groups)
    || !setsEqual(curPrivates, wlSavedState.privates);
}

function syncWlSaveBar() {
  const bar = document.getElementById('wlSaveBar');
  const hint = document.getElementById('wlDirtyHint');
  const dirty = computeWlDirty();
  wlDraftDirty = dirty;
  if (!bar) return;
  if (typeof window !== 'undefined' && typeof window.__lgAnimateSaveBarFlag === 'function') {
    window.__lgAnimateSaveBarFlag(bar, 'is-dirty', dirty);
  } else {
    bar.classList.toggle('is-dirty', dirty);
  }
  if (dirty && hint) {
    const gCnt = parseCsvIdSet('obAllowGroups').size;
    const pCnt = parseCsvIdSet('obAllowPrivate').size;
    const curOwner = String(document.getElementById('obOwnerQQ')?.value || '').trim();
    hint.textContent = `白名单有未保存修改 · 已启用 ${gCnt} 个群、${pCnt} 位好友${curOwner ? ` · 管理员 ${curOwner}` : ''}`;
  }
}

function revertWhitelistDraft() {
  const ownerEl = document.getElementById('obOwnerQQ');
  const gEl = document.getElementById('obAllowGroups');
  const pEl = document.getElementById('obAllowPrivate');
  if (ownerEl) ownerEl.value = wlSavedState.ownerQQ || '';
  if (gEl) gEl.value = [...wlSavedState.groups].join(', ');
  if (pEl) pEl.value = [...wlSavedState.privates].join(', ');
  wlDraftDirty = false;
  syncWlSaveBar();
  if (typeof evaluateObQuotaRisk === 'function') evaluateObQuotaRisk();
  if (typeof renderUnifiedSessionsTable === 'function') renderUnifiedSessionsTable();
  if (typeof syncDrawerWhitelistButton === 'function') syncDrawerWhitelistButton();
  showConsoleToast('↩ 已恢复未保存的白名单与管理员修改');
}

async function fetchContactsQuietly({ manual = false } = {}) {
  const btn = document.getElementById('obLoadContactsBtn');
  const msg = document.getElementById('obContactsMsg');
  if (manual && btn) btn.disabled = true;
  if (manual && msg) {
    msg.textContent = '正在从 OneBot 机器人读取群与好友列表…';
    msg.className = 'meta';
  }
  try {
    const r = await api('/api/onebot/contacts');
    if (!r || !r.ok) {
      if (manual && msg) {
        msg.textContent = '⚠️ ' + (r?.error || 'OneBot 尚未连接，当前仅展示已配置白名单与已有会话（也可展开下方手动输入群号）');
        msg.className = 'meta err';
      }
      return;
    }

    const namePatch = {};
    for (const g of (r.groups || [])) {
      const gid = String(g.group_id || '').trim();
      if (!gid) continue;
      const plat = g.platform === 'wechat' ? 'wechat' : 'qq';
      const metaKey = g.contactKey || `${plat}:${gid}`;
      obLoadedGroupsMeta.set(metaKey, g);
      if (g.group_name) {
        namePatch[`${plat}:group:${gid}`] = g.group_name;
        if (plat === 'qq') namePatch[`group:${gid}`] = g.group_name;
      }
    }
    for (const f of (r.friends || [])) {
      const uid = String(f.user_id || '').trim();
      if (!uid) continue;
      const plat = f.platform === 'wechat' ? 'wechat' : 'qq';
      if (plat === 'qq' && r.self && String(r.self.user_id) === uid) continue;
      if (plat === 'wechat' && r.wechatSelf && String(r.wechatSelf.user_id) === uid) continue;
      const metaKey = f.contactKey || `${plat}:${uid}`;
      obLoadedFriendsMeta.set(metaKey, f);
      const fname = f.remark || f.nickname;
      if (fname) {
        namePatch[`${plat}:private:${uid}`] = fname;
        if (plat === 'qq') namePatch[`private:${uid}`] = fname;
      }
    }
    if (typeof applyLiveSessionNames === 'function' && Object.keys(namePatch).length > 0) {
      applyLiveSessionNames(namePatch);
    }

    // 新用户尚未配置任何白名单且暂无会话时，自动切到「全部」视图方便直接拨开关勾选
    if (typeof maybeSwitchSessionsFilterForEmptySetup === 'function') {
      maybeSwitchSessionsFilterForEmptySetup();
    }
    if (typeof evaluateObQuotaRisk === 'function') evaluateObQuotaRisk();
    if (typeof renderUnifiedSessionsTable === 'function') renderUnifiedSessionsTable();

    if (manual && msg) {
      const gLen = r.groups?.length || 0;
      const fLen = r.friends?.length || 0;
      msg.textContent = `✅ 已同步 ${gLen} 个群聊、${fLen} 位好友（在下方列表切到「未启用」或「全部」即可开启新群白名单）。`;
      msg.className = 'meta ok';
    }
  } catch (err) {
    if (manual && msg) {
      msg.textContent = '❌ ' + (err?.message ?? err);
      msg.className = 'meta err';
    }
  } finally {
    if (manual && btn) btn.disabled = false;
  }
}

async function saveWhitelistChanges() {
  const saveBtn = document.getElementById('wlSaveBtn');
  const legacyBtn = document.getElementById('obSaveWhitelistBtn');
  const barMsg = document.getElementById('wlSaveMsg');
  const legacyMsg = document.getElementById('obWhitelistMsg');
  if (saveBtn) saveBtn.disabled = true;
  if (legacyBtn) legacyBtn.disabled = true;

  const splitIds = (v) => String(v || '').split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
  const ownerRaw = String(document.getElementById('obOwnerQQ')?.value || '').trim();
  const dnGroupsEl = document.getElementById('dnGroups');
  const dnPrivateEl = document.getElementById('dnPrivate');
  const groupsList = splitIds(document.getElementById('obAllowGroups')?.value);
  const privateList = splitIds(document.getElementById('obAllowPrivate')?.value);
  const payload = {
    ownerQQ: ownerRaw || null,
    allow: {
      groups: groupsList,
      private: privateList,
    },
    ...(dnGroupsEl && dnPrivateEl ? {
      deny: {
        groups: splitIds(dnGroupsEl.value),
        private: splitIds(dnPrivateEl.value),
      },
    } : {}),
  };

  try {
    const r = await api('/api/whitelist', 'POST', payload);
    if (r && r.ok) {
      wlDraftDirty = false;
      applySavedWhitelistSnapshot({
        ownerQQ: r.ownerQQ !== undefined ? r.ownerQQ : (ownerRaw || null),
        allow: r.allow || { groups: groupsList, private: privateList },
      });
      const bar = document.getElementById('wlSaveBar');
      if (bar) {
        if (typeof window !== 'undefined' && typeof window.__lgAnimateSaveBarFlag === 'function') {
          window.__lgAnimateSaveBarFlag(bar, 'is-saved', true);
        } else {
          bar.classList.add('is-saved');
        }
      }
      syncWlSaveBar();
      if (barMsg) { barMsg.textContent = '✅ 白名单与管理员已保存生效'; barMsg.className = 'meta ok'; }
      if (legacyMsg) { legacyMsg.textContent = '✅ 白名单与管理员已保存生效'; legacyMsg.className = 'meta ok'; }
      if (bar) {
        setTimeout(() => {
          if (typeof window !== 'undefined' && typeof window.__lgAnimateSaveBarFlag === 'function') {
            window.__lgAnimateSaveBarFlag(bar, 'is-saved', false);
          } else {
            bar.classList.remove('is-saved');
          }
          if (barMsg) barMsg.textContent = '';
        }, 1600);
      }
      showConsoleToast('✅ 白名单与管理员已保存');
      await refreshWhitelist();
      await refresh();
      if (typeof loadOnboardingConfig === 'function') void loadOnboardingConfig();
      if (typeof renderUnifiedSessionsTable === 'function') renderUnifiedSessionsTable();
      if (typeof syncDrawerWhitelistButton === 'function') syncDrawerWhitelistButton();
    } else {
      const errText = '❌ ' + (r?.error || '保存失败');
      if (barMsg) { barMsg.textContent = errText; barMsg.className = 'meta err'; }
      if (legacyMsg) { legacyMsg.textContent = errText; legacyMsg.className = 'meta err'; }
      showConsoleToast(errText);
    }
  } catch (err) {
    const errText = '❌ ' + (err?.message ?? err);
    if (barMsg) { barMsg.textContent = errText; barMsg.className = 'meta err'; }
    if (legacyMsg) { legacyMsg.textContent = errText; legacyMsg.className = 'meta err'; }
  } finally {
    if (saveBtn) saveBtn.disabled = false;
    if (legacyBtn) legacyBtn.disabled = false;
  }
}

document.getElementById('obLoadContactsBtn')?.addEventListener('click', () => void fetchContactsQuietly({ manual: true }));
document.getElementById('obSaveWhitelistBtn')?.addEventListener('click', () => void saveWhitelistChanges());
document.getElementById('wlSaveBtn')?.addEventListener('click', () => void saveWhitelistChanges());
document.getElementById('wlRevertBtn')?.addEventListener('click', revertWhitelistDraft);

['obOwnerQQ', 'obAllowGroups', 'obAllowPrivate'].forEach((inputId) => {
  document.getElementById(inputId)?.addEventListener('input', () => {
    syncWlSaveBar();
    if (typeof evaluateObQuotaRisk === 'function') evaluateObQuotaRisk();
    if (typeof renderUnifiedSessionsTable === 'function') renderUnifiedSessionsTable();
    if (typeof syncDrawerWhitelistButton === 'function') syncDrawerWhitelistButton();
  });
});

document.getElementById('openExternalBrowser').addEventListener('click', async function () {
  const btn = this;
  btn.disabled = true;
  const fallbackPort = Number(window.__CAT_SIDECAR__?.bridgePort) || 3120;
  const fallbackUrl = `http://127.0.0.1:${fallbackPort}/`;
  const runWithHardTimeout = (promise, ms) => new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`操作超时，请在浏览器直接访问 ${fallbackUrl}`));
    }, ms);
    Promise.resolve(promise).then(
      (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
  try {
    if (window.__CAT_MCP_APP__ && typeof window.__catMcpOpenBrowser === 'function') {
      const mcpRes = await runWithHardTimeout(window.__catMcpOpenBrowser(), 4200);
      if (!mcpRes || mcpRes.ok === false) {
        throw new Error(mcpRes?.error || `打开失败，请在浏览器访问 ${mcpRes?.fallbackUrl || fallbackUrl}`);
      }
      if (mcpRes.fallbackOpened) {
        showConsoleToast(`🌐 已尝试在系统浏览器打开 ${mcpRes.url || fallbackUrl}${mcpRes.copied ? '（地址已同步复制到剪贴板）' : ''}`);
      } else {
        showConsoleToast('🌐 已在系统默认浏览器免密打开全屏控制台');
      }
    } else {
      const r = await runWithHardTimeout(api('/api/open-browser', 'POST', {}), 5000);
      if (!r?.ok) throw new Error(r?.error || `打开失败，请在浏览器访问 ${fallbackUrl}`);
      showConsoleToast('🌐 已在系统默认浏览器免密打开全屏控制台');
    }
  } catch (err) {
    const msg = String(err?.message ?? err);
    showConsoleToast('⚠️ 打开浏览器失败：' + msg);
  } finally {
    btn.disabled = false;
  }
});

// ── 插件在线检查更新与一键无损升级交互 ──────────────────────────────────────
(function initPluginSelfUpdater() {
  const openBtn = document.getElementById('openUpdaterBtn');
  const btnLabel = document.getElementById('updateBtnLabel');
  const badgeDot = document.getElementById('updateBadgeDot');
  const overlay = document.getElementById('updateModalOverlay');
  const localVerEl = document.getElementById('updLocalVer');
  const localChannelBadgeEl = document.getElementById('updLocalChannelBadge');
  const localMetaEl = document.getElementById('updLocalMeta');
  const remoteTitleEl = document.getElementById('updRemoteBoxTitle');
  const remoteVerEl = document.getElementById('updRemoteVer');
  const remoteMetaEl = document.getElementById('updRemoteMeta');
  const betaToggleChk = document.getElementById('updBetaEnabledChk');
  const betaActiveBadgeEl = document.getElementById('updBetaActiveBadge');
  const channelBranchHintEl = document.getElementById('updChannelBranchHint');
  const betaBranchRowEl = document.getElementById('updBetaBranchRow');
  const betaBranchInputEl = document.getElementById('updBetaBranchInput');
  const saveBetaBranchBtn = document.getElementById('updSaveBetaBranchBtn');
  const dataDirEl = document.getElementById('updDataDirHint');
  const progressWrapEl = document.getElementById('updProgressWrap');
  const progressStageEl = document.getElementById('updProgressStage');
  const progressSpeedEl = document.getElementById('updProgressSpeed');
  const progressPctEl = document.getElementById('updProgressPct');
  const progressBarEl = document.getElementById('updProgressBar');
  const progressFillEl = document.getElementById('updProgressFill');
  const progressStepsEl = document.getElementById('updProgressSteps');
  const statusMsgEl = document.getElementById('updStatusMsg');
  const checkBtn = document.getElementById('updCheckBtn');
  const applyBtn = document.getElementById('updApplyBtn');
  const closeBtn = document.getElementById('updCloseBtn');
  const bannerEl = document.getElementById('updateAlertBanner');
  const bannerTitleEl = document.getElementById('updateBannerTitle');
  const bannerDescEl = document.getElementById('updateBannerDesc');
  const bannerApplyBtn = document.getElementById('updateBannerApplyBtn');
  const bannerDetailBtn = document.getElementById('updateBannerDetailBtn');
  const bannerDismissBtn = document.getElementById('updateBannerDismissBtn');
  const notifyOwnerChk = document.getElementById('updNotifyOwnerChk');

  const DISMISS_STORAGE_KEY = 'hakimi_dismissed_update_key';
  let cachedLocal = null;
  let updateInProgress = false;
  let currentRemoteUpdateKey = '';
  let lastToastedUpdateKey = '';
  let lastUpdateCheckAt = 0;
  let activeChannel = 'stable';
  let stableBranchName = 'main';
  let betaBranchName = 'beta';
  let remoteBranchAvailable = true;

  function readDismissedUpdateKey() {
    try { return String(localStorage.getItem(DISMISS_STORAGE_KEY) || ''); } catch { return ''; }
  }
  function saveDismissedUpdateKey(k) {
    try { localStorage.setItem(DISMISS_STORAGE_KEY, String(k || '')); } catch {}
  }

  function syncChannelUi(updCfg = null) {
    if (updCfg && typeof updCfg === 'object') {
      const betaOn = typeof updCfg.betaEnabled === 'boolean'
        ? updCfg.betaEnabled
        : updCfg.channel === 'beta';
      activeChannel = betaOn ? 'beta' : 'stable';
      stableBranchName = String(updCfg.branch || 'main').trim() || 'main';
      betaBranchName = String(updCfg.betaBranch || 'beta').trim() || 'beta';
      if (betaBranchInputEl && document.activeElement !== betaBranchInputEl) {
        betaBranchInputEl.value = betaBranchName;
      }
    }
    const isBeta = activeChannel === 'beta';
    const curBranch = isBeta ? betaBranchName : stableBranchName;
    if (betaToggleChk) {
      betaToggleChk.checked = isBeta;
      betaToggleChk.setAttribute('aria-checked', isBeta ? 'true' : 'false');
    }
    if (betaActiveBadgeEl) {
      betaActiveBadgeEl.hidden = !isBeta;
    }
    if (channelBranchHintEl) {
      channelBranchHintEl.innerHTML = isBeta
        ? `已开启 Beta 尝鲜版更新（当前跟踪分支：<code>${esc(curBranch)}</code>）；关闭此开关即可随时切回正式版 <code>${esc(stableBranchName)}</code>。`
        : `默认关闭（当前跟随稳定正式版 <code>${esc(curBranch)}</code>）；单独打开后将检查并升级 Beta 分支的抢先测试更新。`;
    }
    if (betaBranchRowEl) {
      betaBranchRowEl.hidden = !isBeta;
    }
    if (remoteTitleEl) {
      remoteTitleEl.textContent = isBeta
        ? `GitHub 远端最新 Beta 版 (${curBranch})`
        : `GitHub 远端最新版本 (${curBranch})`;
    }
  }

  const UPD_STEP_ORDER = ['download', 'sync', 'mcp', 'restart'];

  function mapBackendStageToStep(stage) {
    const s = String(stage || '').toLowerCase();
    if (s === 'prepare' || s === 'remote' || s === 'download') return 'download';
    if (s === 'verify' || s === 'sync' || s === 'deps' || s === 'finalize') return 'sync';
    if (s === 'mcp') return 'mcp';
    if (s === 'restart' || s === 'done') return 'restart';
    return '';
  }

  function formatUpdSpeed(bps) {
    const n = Number(bps) || 0;
    if (n <= 0) return '0 B/s';
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB/s`;
    if (n >= 1024) return `${Math.round(n / 1024)} KB/s`;
    return `${Math.round(n)} B/s`;
  }

  function formatUpdBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n <= 0) return '';
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    if (n >= 1024) return `${Math.round(n / 1024)} KB`;
    return `${Math.round(n)} B`;
  }

  // 更新液态玻璃进度条数值、实时网速、阶段文案与 4 步进度指示点
  function setUpdateProgress(percent, stageText, { state = 'running', step = '', speedText = '', stalled = false } = {}) {
    if (!progressWrapEl) return;
    const pct = Math.min(100, Math.max(0, Math.round(Number(percent) || 0)));
    progressWrapEl.hidden = false;
    if (progressStageEl && stageText) progressStageEl.textContent = stageText;
    if (progressSpeedEl) {
      if (speedText) {
        progressSpeedEl.textContent = speedText;
        progressSpeedEl.hidden = false;
        progressSpeedEl.classList.toggle('is-stalled', Boolean(stalled));
      } else {
        progressSpeedEl.textContent = '';
        progressSpeedEl.hidden = true;
        progressSpeedEl.classList.remove('is-stalled');
      }
    }
    if (progressPctEl) progressPctEl.textContent = `${pct}%`;
    if (progressBarEl) progressBarEl.setAttribute('aria-valuenow', String(pct));
    if (progressFillEl) {
      progressFillEl.style.width = `${pct}%`;
      progressFillEl.classList.toggle('is-done', state === 'done');
      progressFillEl.classList.toggle('is-error', state === 'error');
    }
    if (progressStepsEl) {
      const activeIdx = step ? UPD_STEP_ORDER.indexOf(step) : -1;
      progressStepsEl.querySelectorAll('[data-upd-step]').forEach((el) => {
        const idx = UPD_STEP_ORDER.indexOf(el.dataset.updStep);
        const isDone = state === 'done' || (activeIdx >= 0 && idx >= 0 && idx < activeIdx);
        const isActive = state === 'running' && activeIdx >= 0 && idx === activeIdx;
        el.classList.toggle('is-done', isDone);
        el.classList.toggle('is-active', isActive);
      });
    }
  }

  function resetUpdateProgress() {
    if (!progressWrapEl) return;
    progressWrapEl.hidden = true;
    if (progressStageEl) progressStageEl.textContent = '准备更新…';
    if (progressSpeedEl) {
      progressSpeedEl.textContent = '';
      progressSpeedEl.hidden = true;
      progressSpeedEl.classList.remove('is-stalled');
    }
    if (progressPctEl) progressPctEl.textContent = '0%';
    if (progressBarEl) progressBarEl.setAttribute('aria-valuenow', '0');
    if (progressFillEl) {
      progressFillEl.style.width = '0%';
      progressFillEl.classList.remove('is-done', 'is-error');
    }
  }

  function fmtVer(ver) {
    const clean = String(ver || '2.0.0').trim().replace(/^v/i, '').split('+')[0];
    if (!clean) return '2.0';
    if (clean.includes('-')) return clean;
    const parts = clean.split('.');
    return (parts.length === 3 && parts[2] === '0') ? (parts[0] + '.' + parts[1]) : (clean || '2.0');
  }

  function renderLocalInfo(info, dataDir) {
    if (!info) return;
    cachedLocal = info;
    const disp = info.displayVersion || fmtVer(info.version);
    const isLocalBeta = info.channel === 'beta' || /-(?:beta|alpha|rc|preview)\b/i.test(String(info.version || ''));
    const shaPart = info.shortSha ? ` · ${info.shortSha}` : '';
    localVerEl.textContent = `v${disp}${shaPart}`;
    if (localChannelBadgeEl) {
      localChannelBadgeEl.hidden = !isLocalBeta;
      localChannelBadgeEl.textContent = info.branch && info.branch !== 'main' ? `Beta · ${info.branch}` : 'Beta';
    }
    const brandVerTxt = isLocalBeta && !disp.toLowerCase().includes('beta') ? `v${disp}·β` : `v${disp}`;
    const brandBadge = document.getElementById('brandVerBadge');
    if (brandBadge) brandBadge.textContent = brandVerTxt;
    const footerBadge = document.getElementById('footerVerBadge');
    if (footerBadge) footerBadge.textContent = brandVerTxt;
    const msgBits = [];
    if (info.commitMessage) msgBits.push(info.commitMessage);
    if (info.commitDate) msgBits.push(new Date(info.commitDate).toLocaleString('zh-CN', { hour12: false }));
    localMetaEl.textContent = msgBits.join(' ｜ ') || (info.repo || '本地安装');
    if (dataDir) {
      dataDirEl.textContent = `📂 独立数据目录（更新期间自动保护）：${dataDir}`;
    }
    if (!openBtn.classList.contains('has-update')) {
      btnLabel.textContent = brandVerTxt;
    }
  }

  async function runUpdateCheck({ silent = false, channelOverride = '' } = {}) {
    const reqChannel = channelOverride === 'beta' || channelOverride === 'stable' ? channelOverride : '';
    if (!silent) {
      checkBtn.disabled = true;
      const chanText = (reqChannel || activeChannel) === 'beta' ? 'Beta 尝鲜通道' : '正式版通道';
      statusMsgEl.textContent = `⏳ 正在连接 GitHub 检查 ${chanText} 最新版本…`;
      statusMsgEl.className = 'meta';
    }
    try {
      const qs = reqChannel ? `?channel=${encodeURIComponent(reqChannel)}` : '';
      const r = await api(`/api/system/update-check${qs}`);
      if (!r || !r.ok) throw new Error(r?.error || '检查更新失败');
      lastUpdateCheckAt = Date.now();
      if (r.updaterConfig) {
        syncChannelUi(r.updaterConfig);
      } else if (r.channel) {
        activeChannel = r.channel === 'beta' ? 'beta' : 'stable';
        syncChannelUi();
      }
      renderLocalInfo(r.local);
      if (notifyOwnerChk) {
        notifyOwnerChk.checked = r.notifyOwnerQQ === true;
      }
      const isBetaChan = (r.channel || activeChannel) === 'beta';
      const chanPrefix = isBetaChan ? 'Beta ' : '';
      const locDisp = r.local?.displayVersion || fmtVer(r.local?.version);

      if (r.branchExists === false) {
        remoteBranchAvailable = false;
        currentRemoteUpdateKey = '';
        openBtn.classList.remove('has-update');
        badgeDot.hidden = true;
        if (bannerEl) bannerEl.hidden = true;
        remoteVerEl.textContent = '暂未发布';
        const targetBr = r.branch || betaBranchName || 'beta';
        remoteMetaEl.textContent = `远端仓库尚未推送 ${targetBr} 分支`;
        applyBtn.disabled = true;
        applyBtn.textContent = `🧪 远端暂无 ${targetBr} 分支`;
        if (!silent) {
          statusMsgEl.textContent = `🧪 远端仓库暂未开设或推送「${targetBr}」分支；后续将测试更新推送到该分支后即可在此一键尝鲜（随时可切回正式版）。`;
          statusMsgEl.className = 'meta';
        }
        return;
      }

      remoteBranchAvailable = true;
      if (!updateInProgress) applyBtn.disabled = false;
      const rem = r.remote || {};
      const remDisp = rem.displayVersion ? rem.displayVersion : (rem.version ? fmtVer(rem.version) : '');
      const remVerLabel = remDisp ? `v${remDisp}` : '未知版本';
      remoteVerEl.textContent = `${remVerLabel}${rem.shortSha ? ' · ' + rem.shortSha : ''}`;
      const remBits = [];
      if (rem.commitMessage) remBits.push(rem.commitMessage);
      if (rem.commitDate) remBits.push(new Date(rem.commitDate).toLocaleString('zh-CN', { hour12: false }));
      remoteMetaEl.textContent = remBits.join(' ｜ ') || rem.repo || '';

      if (r.hasUpdate) {
        currentRemoteUpdateKey = `${isBetaChan ? 'beta' : 'stable'}:${remDisp ? `v${remDisp}` : 'commit'}@${rem.shortSha || ''}`;
        openBtn.classList.add('has-update');
        badgeDot.hidden = false;
        btnLabel.textContent = remDisp
          ? (isBetaChan ? `发现 Beta v${remDisp}` : (r.versionBump ? `发现新版 v${remDisp}` : `发现更新 v${remDisp}`))
          : `发现${chanPrefix}更新 (${rem.shortSha || '新提交'})`;
        applyBtn.textContent = remDisp
          ? `🚀 立即升级至 ${chanPrefix}v${remDisp} 并热重启`
          : `🚀 立即升级至最新 ${chanPrefix}版本并热重启`;
        if (bannerEl) {
          const isDismissed = readDismissedUpdateKey() === currentRemoteUpdateKey;
          if (bannerTitleEl) {
            bannerTitleEl.textContent = isBetaChan
              ? `🧪 发现插件 Beta 尝鲜更新 ${remDisp ? `v${remDisp}` : ''}（${rem.shortSha || '最新测试提交'}）`
              : (remDisp
                ? (r.versionBump
                  ? `🚀 发现插件新版本 v${remDisp}（当前本机 v${locDisp}）`
                  : `🔔 发现 v${remDisp} 新补丁（${rem.shortSha || '最新提交'}）`)
                : `🔔 发现新提交（${rem.shortSha || '最新提交'}）`);
          }
          if (bannerDescEl) {
            const summary = rem.commitMessage ? `更新内容：${rem.commitMessage}` : '点击右侧按钮即可一键无损热更新';
            const datePart = rem.commitDate ? ` · ${new Date(rem.commitDate).toLocaleString('zh-CN', { hour12: false })}` : '';
            bannerDescEl.textContent = `${summary}${datePart}（独立数据目录白名单与猫猫记忆 100% 保留）`;
          }
          bannerEl.hidden = isDismissed;
          if (!isDismissed && lastToastedUpdateKey !== currentRemoteUpdateKey && typeof showConsoleToast === 'function') {
            lastToastedUpdateKey = currentRemoteUpdateKey;
            showConsoleToast(isBetaChan
              ? `🧪 发现 Beta 尝鲜版更新 ${remDisp ? `v${remDisp}` : `(${rem.shortSha || '最新'})`}，点击顶部横幅或右上角按钮即可体验！`
              : (remDisp
                ? `🚀 发现插件新版本 v${remDisp}，点击顶部横幅或右上角按钮即可一键热更新！`
                : `🚀 发现 GitHub 新提交 (${rem.shortSha || '最新'})，点击顶部横幅或右上角按钮即可一键热更新！`));
          }
        }
        if (!silent) {
          statusMsgEl.textContent = isBetaChan
            ? `🧪 发现 Beta 尝鲜更新 ${remDisp ? `v${remDisp} ` : ''}(${rem.shortSha || ''})：${rem.commitMessage || '点击下方按钮即可一键升级尝鲜'}`
            : (remDisp
              ? (r.versionBump
                ? `🔔 发现新版本 v${remDisp}：${rem.commitMessage || '点击下方按钮即可一键无损升级'}`
                : `🔔 发现 v${remDisp} 新补丁 (${rem.shortSha || ''})：${rem.commitMessage || '点击下方按钮即可一键无损升级'}`)
              : `🔔 发现新提交 (${rem.shortSha || ''})：${rem.commitMessage || '点击下方按钮即可一键无损升级'}`);
          statusMsgEl.className = 'meta ok';
        }
      } else {
        currentRemoteUpdateKey = '';
        openBtn.classList.remove('has-update');
        badgeDot.hidden = true;
        if (bannerEl) bannerEl.hidden = true;
        const isLocBeta = cachedLocal?.channel === 'beta' || /-(?:beta|alpha|rc|preview)\b/i.test(String(cachedLocal?.version || ''));
        btnLabel.textContent = isLocBeta && !locDisp.toLowerCase().includes('beta') ? `v${locDisp}·β` : `v${locDisp}`;
        if (r.canSwitchToStable) {
          applyBtn.textContent = remDisp ? `↩ 切回正式版 v${remDisp} 并热重启` : '↩ 切回正式版并热重启';
          if (!silent) {
            statusMsgEl.textContent = `↩ 当前本机运行的是 Beta 测试版（v${locDisp}），点击下方按钮可一键无损切回稳定正式版${remDisp ? ` v${remDisp}` : ''}。`;
            statusMsgEl.className = 'meta ok';
          }
        } else {
          applyBtn.textContent = isBetaChan ? '🔄 强制从 Beta 分支覆盖重装' : '🔄 强制从 GitHub 覆盖重装';
          if (!silent) {
            statusMsgEl.textContent = r.aheadOfRemote
              ? `✨ 当前本机版本 (v${locDisp}) 领先于远端 ${isBetaChan ? 'Beta' : '正式版'} 分支（本地新提交尚未推送）`
              : `✅ 当前 v${locDisp} 已是 GitHub ${isBetaChan ? 'Beta 尝鲜通道' : '正式版通道'}最新版本！`;
            statusMsgEl.className = 'meta ok';
          }
        }
      }
    } catch (err) {
      if (!silent) {
        statusMsgEl.textContent = '❌ 检查失败：' + (err?.message ?? err);
        statusMsgEl.className = 'meta err';
      }
    } finally {
      if (!silent) checkBtn.disabled = false;
    }
  }

  betaToggleChk?.addEventListener('change', async () => {
    if (updateInProgress) {
      betaToggleChk.checked = activeChannel === 'beta';
      return;
    }
    const enableBeta = Boolean(betaToggleChk.checked);
    const nextChannel = enableBeta ? 'beta' : 'stable';
    activeChannel = nextChannel;
    syncChannelUi();
    resetUpdateProgress();
    betaToggleChk.disabled = true;
    try {
      const saved = await api('/api/system/update-channel', 'POST', { betaEnabled: enableBeta });
      if (saved?.ok && saved.updaterConfig) {
        syncChannelUi(saved.updaterConfig);
        if (typeof showConsoleToast === 'function') {
          showConsoleToast(enableBeta
            ? `🧪 已开启 Beta 尝鲜版更新（跟踪分支: ${saved.updaterConfig.betaBranch}）`
            : `🛡️ 已关闭 Beta 尝鲜版开关（恢复跟随正式版: ${saved.updaterConfig.branch}）`);
        }
      }
    } catch (err) {
      if (typeof showConsoleToast === 'function') {
        showConsoleToast('⚠️ 保存 Beta 开关失败：' + (err?.message ?? err));
      }
    } finally {
      betaToggleChk.disabled = false;
    }
    void runUpdateCheck({ silent: false, channelOverride: nextChannel });
  });

  saveBetaBranchBtn?.addEventListener('click', async () => {
    if (updateInProgress) return;
    const nextBetaBranch = String(betaBranchInputEl?.value || '').trim() || 'beta';
    saveBetaBranchBtn.disabled = true;
    try {
      const r = await api('/api/system/update-channel', 'POST', {
        betaEnabled: true,
        betaBranch: nextBetaBranch,
      });
      if (!r?.ok) throw new Error(r?.error || '保存分支失败');
      syncChannelUi(r.updaterConfig);
      if (typeof showConsoleToast === 'function') {
        showConsoleToast(`🧪 Beta 跟踪分支已更新为：${r.updaterConfig?.betaBranch || nextBetaBranch}`);
      }
      void runUpdateCheck({ silent: false, channelOverride: 'beta' });
    } catch (err) {
      statusMsgEl.textContent = '❌ ' + (err?.message ?? err);
      statusMsgEl.className = 'meta err';
    } finally {
      saveBetaBranchBtn.disabled = false;
    }
  });

  openBtn.addEventListener('click', async () => {
    document.getElementById('lgVolumetric')?.classList?.remove('is-playing');
    if (!updateInProgress) resetUpdateProgress();
    if (cachedLocal) {
      renderLocalInfo(cachedLocal);
    } else if (typeof lastKnownStatus === 'object' && lastKnownStatus?.pluginVersion) {
      renderLocalInfo(lastKnownStatus.pluginVersion, lastKnownStatus.dataDir);
    }
    overlay.classList.add('open');
    if (!cachedLocal) {
      try {
        const st = await api('/api/status');
        if (st?.pluginVersion) renderLocalInfo(st.pluginVersion, st.dataDir);
      } catch {}
    }
    if (!updateInProgress) void runUpdateCheck({ silent: false });
  });

  closeBtn.addEventListener('click', () => overlay.classList.remove('open'));
  overlay.addEventListener('click', (ev) => {
    if (ev.target === overlay) overlay.classList.remove('open');
  });
  checkBtn.addEventListener('click', () => {
    if (!updateInProgress) resetUpdateProgress();
    void runUpdateCheck({ silent: false });
  });
  bannerDetailBtn?.addEventListener('click', () => openBtn.click());
  bannerApplyBtn?.addEventListener('click', () => {
    overlay.classList.add('open');
    if (!updateInProgress && remoteBranchAvailable) applyBtn.click();
  });
  bannerDismissBtn?.addEventListener('click', () => {
    if (currentRemoteUpdateKey) saveDismissedUpdateKey(currentRemoteUpdateKey);
    if (bannerEl) bannerEl.hidden = true;
    if (typeof showConsoleToast === 'function') {
      showConsoleToast('已隐藏此版本横幅（右上角更新按钮仍保留提示）');
    }
  });
  notifyOwnerChk?.addEventListener('change', async () => {
    const enabled = Boolean(notifyOwnerChk.checked);
    try {
      const r = await api('/api/system/update-notify-config', 'POST', { notifyOwnerQQ: enabled });
      if (r?.ok && typeof showConsoleToast === 'function') {
        showConsoleToast(enabled ? '📩 已开启新版本 QQ 私聊提醒' : '🔕 已关闭新版本 QQ 私聊提醒');
      }
    } catch {}
  });

  applyBtn.addEventListener('click', async () => {
    if (!remoteBranchAvailable) return;
    updateInProgress = true;
    applyBtn.disabled = true;
    checkBtn.disabled = true;
    let displayPct = 6;
    let displayStage = 'download';
    let lastSeenBytes = 0;
    let lastServerDataAt = 0;
    let lastByteChangeAt = Date.now();
    const isBetaApply = activeChannel === 'beta';
    const targetApplyBranch = isBetaApply
      ? (String(betaBranchInputEl?.value || '').trim() || betaBranchName || 'beta')
      : (stableBranchName || 'main');
    setUpdateProgress(displayPct, `正在连接更新服务（${isBetaApply ? `Beta: ${targetApplyBranch}` : `正式版: ${targetApplyBranch}`}）…`, { state: 'running', step: 'download', speedText: '连接测速中…' });
    statusMsgEl.textContent = `⏳ 正在从 GitHub (${targetApplyBranch}) 下载最新代码、校验完整性并同步插件目录（约需 5~25 秒，请勿关闭）…`;
    statusMsgEl.className = 'meta';

    let pollStopped = false;
    const progressPollTimer = setInterval(async () => {
      if (pollStopped) return;
      try {
        const pr = await api('/api/system/update-progress');
        const p = pr?.progress;
        if (!p) return;
        const now = Date.now();
        const backendPct = Number(p.percent) || 0;
        const step = mapBackendStageToStep(p.stage) || displayStage;
        displayStage = step;
        const bytesNow = Number(p.downloadedBytes) || 0;
        const srvDataAt = Number(p.lastDataAt) || 0;
        if (bytesNow > lastSeenBytes || srvDataAt > lastServerDataAt) {
          lastSeenBytes = Math.max(lastSeenBytes, bytesNow);
          lastServerDataAt = Math.max(lastServerDataAt, srvDataAt);
          lastByteChangeAt = now;
        }
        const isNetStage = p.stage === 'remote' || p.stage === 'download';
        const stallMs = now - lastByteChangeAt;
        const stalled = isNetStage && p.stage === 'download' && stallMs >= 6000;
        if (backendPct > displayPct) {
          displayPct = backendPct;
        } else if (p.stage === 'download' && !stalled && displayPct < 58 && Number(p.speedBps) > 0) {
          displayPct += 1;
        }
        let speedText = '';
        if (isNetStage) {
          if (stalled) {
            speedText = `0 B/s · 网络疑似停滞 (${Math.floor(stallMs / 1000)}s)`;
          } else if (Number(p.speedBps) > 0) {
            const dlTxt = formatUpdBytes(bytesNow);
            const totTxt = Number(p.totalBytes) > 0 ? formatUpdBytes(p.totalBytes) : '';
            const sizeTxt = dlTxt ? (totTxt ? `${dlTxt} / ${totTxt}` : dlTxt) : '';
            speedText = sizeTxt ? `${formatUpdSpeed(p.speedBps)} · ${sizeTxt}` : formatUpdSpeed(p.speedBps);
          } else {
            speedText = '连接测速中…';
          }
        }
        if (p.stage === 'error') {
          setUpdateProgress(displayPct, p.detail || '更新失败', { state: 'error', step });
        } else {
          setUpdateProgress(displayPct, p.detail || '正在处理更新…', { state: 'running', step, speedText, stalled });
        }
      } catch {}
    }, 350);

    try {
      const r = await api('/api/system/update-apply', 'POST', {
        restart: true,
        betaEnabled: activeChannel === 'beta',
        channel: activeChannel,
        branch: targetApplyBranch,
      });
      pollStopped = true;
      clearInterval(progressPollTimer);
      if (!r || !r.ok) throw new Error(r?.error || '在线更新失败');

      displayPct = Math.max(displayPct, 96);
      setUpdateProgress(displayPct, '更新写入完成，正在平滑热重启…', { state: 'running', step: 'restart' });
      statusMsgEl.textContent = `🎉 已更新至 v${r.current?.version || '2.0.0'} (${r.current?.shortSha || ''})！正在等待后台桥接平滑热重启（约 3~5 秒）…`;
      statusMsgEl.className = 'meta ok';

      // 等待旧子进程退出并由守护器拉起新版桥接进程（校验 bootId 变化）后自动刷新页面，消除前端旧缓存
      const prevBootId = String(r.previousBootId || '').trim();
      let restarted = false;
      for (let i = 0; i < 20; i += 1) {
        await new Promise((res) => setTimeout(res, 1000));
        if (displayPct < 99) {
          displayPct = Math.min(99, displayPct + 1);
          setUpdateProgress(displayPct, '等待新版桥接进程上线…', { state: 'running', step: 'restart' });
        }
        try {
          const verRes = await api('/api/system/version');
          const nextBootId = String(verRes?.bootId || '').trim();
          const isNewProcess = prevBootId && nextBootId
            ? nextBootId !== prevBootId
            : i >= 4;
          if (verRes?.ok && verRes.local && isNewProcess) {
            if (verRes.updaterConfig) syncChannelUi(verRes.updaterConfig);
            renderLocalInfo(verRes.local);
            openBtn.classList.remove('has-update');
            badgeDot.hidden = true;
            if (bannerEl) bannerEl.hidden = true;
            btnLabel.textContent = `v${verRes.local.version}${verRes.local.channel === 'beta' ? '·β' : ''}${verRes.local.shortSha ? ' (' + verRes.local.shortSha + ')' : ''}`;
            setUpdateProgress(100, `热重启完成（v${verRes.local.version}），正在刷新界面…`, { state: 'done', step: 'restart' });
            statusMsgEl.textContent = `✅ 热重启完成！当前已运行最新版 v${verRes.local.version} (${verRes.local.shortSha || ''})，正在自动刷新控制台…`;
            showConsoleToast('🎉 插件已完成在线热更新，正在自动刷新界面…');
            const canReloadInPlace = typeof window.__catMcpReloadInPlace === 'function';
            if (!canReloadInPlace) {
              await refresh();
            }
            restarted = true;
            setTimeout(() => {
              if (typeof window.__catMcpReloadInPlace === 'function') {
                Promise.resolve()
                  .then(() => window.__catMcpReloadInPlace())
                  .catch((reloadErr) => {
                    void refresh();
                    if (typeof showConsoleToast === 'function') {
                      showConsoleToast('⚠️ 内嵌界面原地刷新失败，后端已升至新版，可重开左侧控制台标签页：' + (reloadErr?.message ?? reloadErr));
                    }
                  });
                return;
              }
              if (window.__CAT_MCP_APP__) {
                void refresh();
                return;
              }
              try {
                if (/^https?:$/i.test(window.location.protocol)) {
                  const nextUrl = new URL(window.location.href);
                  nextUrl.searchParams.set('_upd', String(Date.now()));
                  window.location.replace(nextUrl.toString());
                } else {
                  window.location.reload();
                }
              } catch {
                try { window.location.reload(); } catch {}
              }
            }, 650);
            break;
          }
        } catch {}
      }
      if (!restarted) {
        setUpdateProgress(99, '新版文件已就绪，请稍候手动刷新确认状态', { state: 'running', step: 'restart' });
      }
    } catch (err) {
      pollStopped = true;
      clearInterval(progressPollTimer);
      setUpdateProgress(Math.max(10, displayPct), '更新失败：' + (err?.message ?? err), { state: 'error', step: displayStage });
      statusMsgEl.textContent = '❌ 更新失败：' + (err?.message ?? err);
      statusMsgEl.className = 'meta err';
    } finally {
      updateInProgress = false;
      applyBtn.disabled = !remoteBranchAvailable;
      checkBtn.disabled = false;
    }
  });

  // 控制台加载 2.5 秒后先展示本地版本，再静默检查一次远端是否有新提交，之后每 30 分钟定期复检
  setTimeout(async () => {
    try {
      const st = await api('/api/status');
      if (st?.pluginVersion) renderLocalInfo(st.pluginVersion, st.dataDir);
    } catch {}
    void runUpdateCheck({ silent: true });
  }, 2500);

  setInterval(() => {
    if (document.hidden || updateInProgress) return;
    void runUpdateCheck({ silent: true });
  }, 30 * 60 * 1000);

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !updateInProgress && Date.now() - lastUpdateCheckAt > 30 * 60 * 1000) {
      void runUpdateCheck({ silent: true });
    }
  });
})();

// 按钮点击跳转绑定（包含新插入的向导按钮）
document.querySelectorAll('[data-view]').forEach((button) => {
  if (button.__catViewBound) return;
  button.__catViewBound = true;
  button.addEventListener('click', () => {
    setConsolePage(button.dataset.view, { focus: true, target: button.dataset.target });
  });
});

// 首次加载时若无指定 hash 且尚未完成首次接入，自动展示「机器人接入」向导
// 注意：src/mcp-console-app.js 会将全部 /views/*.js 合并进单个经典 IIFE，跨文件/跨段落被提升函数提前访问的状态必须使用 var 提前初始化，严禁触发 let/const TDZ ReferenceError。
var biliFormLoaded = false;
var biliActiveQrId = '';
var biliQrPollTimer = null;
var pollBusy = false;
var smListReqSeq = 0;
var extExpandedIds = new Set();
var stickerMgrPage = 1;
var stickerMgrReqSeq = 0;
var stickerMgrLastData = null;
var stickerMgrSelectedIds = new Set();
var stickerMgrQueryTimer = null;
var stickerDataUrlCache = new Map();
var refImagePendingDataUrl = '';
var refImagePendingFileName = '';
var refImageCurrentFilterCat = 'all';
var refImageLastPayload = { items: [], total: 0, enabledCount: 0 };
var refOutfitSourceRefId = '';
var refOutfitPendingDataUrl = '';
var refOutfitPendingFileName = '';
var refOutfitPreviewPayload = null;
var refImageDataUrlCache = new Map();
var REF_CAT_LABEL_MAP = {
  character: '🧑 人物',
  outfit: '👗 服饰',
  scene: '🏞️ 场景',
  prop: '🎒 道具',
};

setConsolePage(location.hash.slice(1) || 'overview', { updateHash: false });
loadOnboardingConfig().then(() => {
  if (!location.hash && !obAutoRedirectDone) {
    obAutoRedirectDone = true;
    const hasOwnerOrGroup = Boolean(document.getElementById('obOwnerQQ').value.trim()) || Boolean(document.getElementById('obAllowGroups').value.trim());
    if (!hasOwnerOrGroup) {
      setConsolePage('onboarding', { updateHash: false });
    }
  }
});
async function runPeriodicConsolePoll() {
  if (document.hidden || pollBusy) return;
  pollBusy = true;
  try {
    const tasks = [refresh(), refreshSocialStatus()];
    if (currentConsolePage === 'overview' && typeof refreshOverviewLivePreview === 'function') {
      tasks.push(refreshOverviewLivePreview());
    }
    if (currentConsolePage === 'overview' || currentConsolePage === 'sessions' || currentConsolePage === 'live') {
      tasks.push(refreshSessions());
    }
    if ((currentConsolePage === 'overview' || currentConsolePage === 'sessions') && document.getElementById('pendingList')) {
      tasks.push(refreshPending());
    }
    if (currentConsolePage === 'slang' && typeof refreshSlang === 'function') {
      tasks.push(refreshSlang());
    }
    if (currentConsolePage === 'persona') tasks.push(refreshRoles());
    if (currentConsolePage === 'bilibili' && typeof refreshBiliAdmin === 'function') tasks.push(refreshBiliAdmin({ fillForm: false }));
    await Promise.allSettled(tasks);
  } finally {
    pollBusy = false;
  }
}
document.getElementById('refreshRolesBtn')?.addEventListener('click', async () => {
  await refreshRoles({ force: true });
  showConsoleToast('已刷新人格角色卡列表');
});

// ── 跨端共享记忆账本控制器 ────────────────────────────────────────────────
function fillSharedMemoryForm(cfg) {
  if (!cfg || typeof cfg !== 'object') return;
  document.getElementById('smEnabled').checked = cfg.enabled !== false;
  document.getElementById('smInjectOwner').checked = cfg.injectOwnerPrivate !== false;
  document.getElementById('smInjectGroup').checked = cfg.injectGroupPublic !== false;
  document.getElementById('smAllowCatWrite').checked = cfg.allowCatWritePublic !== false;
  document.getElementById('smInjectMax').value = String(cfg.promptInjectMax ?? 12);
  smFormInitialized = true;
}


async function refreshSharedMemory({ fillForm = false } = {}) {
  const box = document.getElementById('smEntryList');
  if (!box) return;
  const reqFilter = smCurrentFilter;
  const seq = ++smListReqSeq;
  try {
    const q = new URLSearchParams();
    if (reqFilter === 'owner' || reqFilter === 'public') q.set('visibility', reqFilter);
    else if (reqFilter === 'group_fun') q.set('category', 'group_fun');
    q.set('limit', '100');
    const r = await api('/api/shared-memory/admin/list?' + q.toString());
    if (seq !== smListReqSeq || reqFilter !== smCurrentFilter) return;
    if (!r || !r.ok) {
      box.innerHTML = `<span class="meta err">读取失败：${esc(r?.error || '未知错误')}</span>`;
      return;
    }
    if (fillForm && r.config) fillSharedMemoryForm(r.config);
    const items = Array.isArray(r.items) ? r.items : [];
    if (!items.length) {
      box.innerHTML = '<div class="empty-state"><strong>暂无匹配的跨端共享记忆</strong><p>你可以在上方手动添加，或直接在桌面客户端对 AI 说「帮我记进哈基米共享记忆：…」。</p></div>';
      return;
    }
    const catMap = {
      preference: '❤️ 偏好约定',
      event: '📅 近期动态',
      note: '📌 备忘笔记',
      group_fun: '🐾 群聊见闻',
    };
    box.replaceChildren();
    for (const it of items) {
      const row = document.createElement('div');
      row.className = 'sm-entry-item' + (it.pinned ? ' is-pinned' : '');
      const left = document.createElement('div');
      left.style.flex = '1';
      left.style.minWidth = '220px';

      const badges = document.createElement('div');
      badges.style.display = 'flex';
      badges.style.gap = '6px';
      badges.style.flexWrap = 'wrap';
      badges.style.alignItems = 'center';
      badges.style.marginBottom = '4px';

      const visPill = document.createElement('span');
      visPill.className = 'pill ' + (it.visibility === 'owner' ? 'r' : 'g');
      visPill.textContent = it.visibility === 'owner' ? '🔒 主人私密' : '🌐 公开日常';
      badges.appendChild(visPill);

      const catPill = document.createElement('span');
      catPill.className = 'pill b';
      catPill.textContent = catMap[it.category] || '📌 记忆';
      badges.appendChild(catPill);

      if (it.pinned) {
        const pinPill = document.createElement('span');
        pinPill.className = 'pill y';
        pinPill.textContent = '📌 置顶常驻';
        badges.appendChild(pinPill);
      }

      const srcMeta = document.createElement('span');
      srcMeta.className = 'meta';
      const timeStr = it.updatedAt ? new Date(it.updatedAt).toLocaleString('zh-CN', { hour12: false }) : '';
      srcMeta.textContent = `来源: ${it.source || 'desktop'}${timeStr ? ' · ' + timeStr : ''}`;
      badges.appendChild(srcMeta);

      const contentDiv = document.createElement('div');
      contentDiv.textContent = it.content;
      left.append(badges, contentDiv);

      const actions = document.createElement('div');
      actions.className = 'row';
      actions.style.gap = '6px';

      const pinBtn = document.createElement('button');
      pinBtn.type = 'button';
      pinBtn.className = 'small';
      pinBtn.textContent = it.pinned ? '取消置顶' : '置顶';
      pinBtn.addEventListener('click', async () => {
        await api('/api/shared-memory/admin/update', 'POST', { id: it.id, pinned: !it.pinned });
        await refreshSharedMemory();
      });

      const visBtn = document.createElement('button');
      visBtn.type = 'button';
      visBtn.className = 'small';
      visBtn.textContent = it.visibility === 'owner' ? '转为公开' : '设为主人私密';
      visBtn.addEventListener('click', async () => {
        const nextV = it.visibility === 'owner' ? 'public' : 'owner';
        const resUp = await api('/api/shared-memory/admin/update', 'POST', { id: it.id, visibility: nextV });
        if (!resUp.ok) showConsoleToast('❌ ' + (resUp.error || '修改失败'));
        await refreshSharedMemory();
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'small is-subtle-danger';
      delBtn.textContent = '删除';
      delBtn.addEventListener('click', async () => {
        await api('/api/shared-memory/admin/delete', 'POST', { id: it.id });
        await refreshSharedMemory();
      });

      actions.append(pinBtn, visBtn, delBtn);
      row.append(left, actions);
      box.appendChild(row);
    }
  } catch (err) {
    if (seq !== smListReqSeq || reqFilter !== smCurrentFilter) return;
    box.innerHTML = `<span class="meta err">加载失败：${esc(err?.message ?? err)}</span>`;
  }
}

document.getElementById('smSaveCfgBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  const msgEl = document.getElementById('smCfgMsg');
  msgEl.textContent = '保存中…';
  msgEl.className = 'meta';
  try {
    const payload = {
      enabled: document.getElementById('smEnabled').checked,
      injectOwnerPrivate: document.getElementById('smInjectOwner').checked,
      injectGroupPublic: document.getElementById('smInjectGroup').checked,
      allowCatWritePublic: document.getElementById('smAllowCatWrite').checked,
      promptInjectMax: Number(document.getElementById('smInjectMax').value ?? 12),
    };
    const r = await api('/api/shared-memory/admin/config', 'POST', { config: payload });
    if (r.ok) {
      fillSharedMemoryForm(r.config);
      msgEl.textContent = '✅ 已保存并立即生效';
      msgEl.className = 'meta ok';
      showConsoleToast('已保存跨端共享记忆设置');
    } else {
      msgEl.textContent = '❌ ' + (r.error || '保存失败');
      msgEl.className = 'meta err';
    }
  } finally {
    this.disabled = false;
  }
});

document.getElementById('smAddBtn')?.addEventListener('click', async function () {
  const inputEl = document.getElementById('smNewContent');
  const content = inputEl.value.trim();
  if (!content) {
    showConsoleToast('请先输入要记住的内容');
    return;
  }
  this.disabled = true;
  try {
    const r = await api('/api/shared-memory/admin/upsert', 'POST', {
      content,
      visibility: document.getElementById('smNewVis').value,
      category: document.getElementById('smNewCat').value,
      pinned: document.getElementById('smNewPinned').checked,
      source: 'console',
    });
    if (r.ok) {
      inputEl.value = '';
      document.getElementById('smNewPinned').checked = false;
      showConsoleToast(r.downgradedToOwner
        ? '⚠️ 检测到敏感路径/凭据特征，已自动保护性存入「🔒主人私密」层'
        : '✅ 已写入跨端共享记忆');
      await refreshSharedMemory();
    } else {
      showConsoleToast('❌ ' + (r.error || '写入失败'));
    }
  } finally {
    this.disabled = false;
  }
});

document.getElementById('smNewContent')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.isComposing) {
    e.preventDefault();
    document.getElementById('smAddBtn')?.click();
  }
});

document.querySelectorAll('#smFilterTabs [data-sm-filter]').forEach((btn) => {
  btn.addEventListener('click', () => {
    smCurrentFilter = btn.dataset.smFilter || 'all';
    document.querySelectorAll('#smFilterTabs [data-sm-filter]').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
    void refreshSharedMemory();
  });
});

document.getElementById('smRefreshBtn')?.addEventListener('click', () => void refreshSharedMemory({ fillForm: false }));
document.getElementById('smClearBtn')?.addEventListener('click', async () => {
  const visLabel = smCurrentFilter === 'owner'
    ? '主人私密'
    : smCurrentFilter === 'public'
      ? '公开日常'
      : smCurrentFilter === 'group_fun'
        ? '群聊见闻'
        : '全部';
  if (!(await uiConfirm(`确定要清空「${visLabel}」跨端共享记忆吗？`))) return;
  const payload = smCurrentFilter === 'group_fun'
    ? { visibility: 'all', category: 'group_fun' }
    : { visibility: (smCurrentFilter === 'owner' || smCurrentFilter === 'public') ? smCurrentFilter : 'all', category: 'all' };
  const r = await api('/api/shared-memory/admin/clear', 'POST', payload);
  if (r.ok) {
    showConsoleToast(`已清空 ${r.removedCount || 0} 条共享记忆`);
    await refreshSharedMemory();
  }
});

let __cgAutoSaveTimer = null;
async function saveContextGuardFromUi({ silentToast = false } = {}) {
  const saveBtn = document.getElementById('cgSaveBtn');
  if (saveBtn) saveBtn.disabled = true;
  const msgEl = document.getElementById('cgStatusMsg');
  if (msgEl) {
    msgEl.textContent = silentToast ? '自动保存中…' : '保存中…';
    msgEl.className = 'meta';
  }
  try {
    const rawIdle = String(document.getElementById('cgIdleMinutes')?.value ?? '').trim();
    const rawCarry = String(document.getElementById('cgCarryover')?.value ?? '').trim();
    const rawPrivCarry = String(document.getElementById('cgPrivCarryover')?.value ?? '').trim();
    const payload = {
      enabled: Boolean(document.getElementById('cgEnabled')?.checked),
      qqGroupsOnly: Boolean(document.getElementById('cgQQGroupsOnly')?.checked),
      warmGroupGrace: Boolean(document.getElementById('cgWarmGroup')?.checked),
      coldGroupRotation: Boolean(document.getElementById('cgColdGroup')?.checked),
      maxContextTokens: Number(document.getElementById('cgMaxTokens')?.value) || 80000,
      maxTurnsPerConv: Number(document.getElementById('cgMaxTurns')?.value) || 25,
      idleResetMinutes: rawIdle === '' ? 30 : Number(rawIdle),
      carryoverMessages: rawCarry === '' ? 14 : Number(rawCarry),
      privateOverride: {
        enabled: Boolean(document.getElementById('cgPrivateEnabled')?.checked),
        maxContextTokens: Number(document.getElementById('cgPrivMaxTokens')?.value) || 120000,
        maxTurnsPerConv: Number(document.getElementById('cgPrivMaxTurns')?.value) || 35,
        carryoverMessages: rawPrivCarry === '' ? 16 : Number(rawPrivCarry),
        compressMode: document.getElementById('cgPrivCompressMode')?.value || 'auto',
      },
    };
    const r = await api('/api/context-guard', 'POST', { contextGuard: payload });
    if (r && r.ok && r.contextGuard) {
      fillContextGuardForm(r.contextGuard);
      if (msgEl) {
        msgEl.textContent = `✅ 已自动保存并生效（上限 ${fmtCtxTokens(r.contextGuard.maxContextTokens)} / ${r.contextGuard.maxTurnsPerConv} 轮 / 空闲 ${r.contextGuard.idleResetMinutes}m 防暴击）`;
        msgEl.className = 'meta ok';
      }
      if (typeof window !== 'undefined' && window.__lgAppleMotion?.showAutoSaveWhisper) {
        window.__lgAppleMotion.showAutoSaveWhisper('section-social-v2');
      }
      if (!silentToast && typeof showConsoleToast === 'function') {
        showConsoleToast('已保存上下文定量换新护栏');
      }
      if (typeof refreshSessions === 'function') await refreshSessions();
    } else if (msgEl) {
      msgEl.textContent = '❌ ' + (r?.error || '保存失败');
      msgEl.className = 'meta err';
    }
  } catch (err) {
    if (msgEl) {
      msgEl.textContent = '❌ ' + (err?.message ?? err);
      msgEl.className = 'meta err';
    }
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
}

document.getElementById('cgSaveBtn')?.addEventListener('click', function () {
  if (__cgAutoSaveTimer) { clearTimeout(__cgAutoSaveTimer); __cgAutoSaveTimer = null; }
  void saveContextGuardFromUi({ silentToast: false });
});

document.getElementById('cgEditPanel')?.addEventListener('change', function (ev) {
  if (typeof window !== 'undefined' && (window.__cgHydratingForm || window.__v2HydratingForm)) return;
  const t = ev?.target;
  if (!t || !t.matches || !t.matches('input,select,textarea')) return;
  if (t.classList?.contains('cg-inline-num-input')) return;
  if (__cgAutoSaveTimer) clearTimeout(__cgAutoSaveTimer);
  __cgAutoSaveTimer = setTimeout(() => {
    __cgAutoSaveTimer = null;
    void saveContextGuardFromUi({ silentToast: true });
  }, 280);
});

document.getElementById('cgCompactAllBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  const msgEl = document.getElementById('cgStatusMsg');
  msgEl.textContent = '正在归档旧长上下文…';
  msgEl.className = 'meta';
  try {
    const r = await api('/api/context-guard/compact', 'POST', { all: true });
    if (r.ok) {
      const totalFreed = (r.compacted || []).reduce((acc, x) => acc + (Number(x.prevTokens) || 0), 0);
      msgEl.textContent = r.compactedCount > 0
        ? `🧹 已无损瘦身 ${r.compactedCount} 个会话，合计释放 ${fmtCtxTokens(totalFreed)} 历史上下文（记忆与角色卡完整保留）`
        : '✨ 所有会话当前均已是干净轻量状态，无需瘦身';
      msgEl.className = 'meta ok';
      showConsoleToast(msgEl.textContent);
      await refreshSessions();
    } else {
      msgEl.textContent = '❌ ' + (r.error || '执行失败');
      msgEl.className = 'meta err';
    }
  } catch (err) {
    msgEl.textContent = '❌ ' + (err?.message ?? err);
    msgEl.className = 'meta err';
  } finally {
    this.disabled = false;
  }
});


// ── 热插拔扩展插件 & 表情包批量运维面板（operations 页签）────────────────────

function renderExtensionDetailRow(ext) {
  const id = esc(ext.id);
  const settings = Array.isArray(ext.settings) ? ext.settings : [];
  const cfg = ext.config && typeof ext.config === 'object' ? ext.config : {};
  const secretMap = ext.secretConfigured && typeof ext.secretConfigured === 'object' ? ext.secretConfigured : {};
  const actions = Array.isArray(ext.actions) ? ext.actions : [];
  const cmds = Array.isArray(ext.commands) ? ext.commands : [];

  let settingsHtml = '';
  if (settings.length > 0) {
    const fieldsHtml = settings.map((s) => {
      const k = esc(s.key);
      const val = cfg[s.key];
      const fieldId = `ext_cfg_${id}_${k}`;
      const descHtml = s.description ? `<div class="meta" style="margin-top:2px">${esc(s.description)}</div>` : '';
      if (s.type === 'boolean') {
        return `<div class="ext-field-item is-bool" style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:4px 0">
          <div><label for="${fieldId}" style="margin:0;cursor:pointer;font-weight:500">${esc(s.label)}</label>${descHtml}</div>
          <input type="checkbox" id="${fieldId}" data-ext-field="${k}" data-ext-type="boolean" style="width:auto"${val === true ? ' checked' : ''}>
        </div>`;
      }
      if (s.type === 'select') {
        const optsHtml = (Array.isArray(s.options) ? s.options : []).map((o) => {
          const ov = String(o.value ?? '');
          return `<option value="${esc(ov)}"${String(val ?? '') === ov ? ' selected' : ''}>${esc(o.label ?? ov)}</option>`;
        }).join('');
        return `<div class="ext-field-item">
          <label for="${fieldId}" style="font-size:12px;font-weight:500">${esc(s.label)}</label>
          <select id="${fieldId}" data-ext-field="${k}" data-ext-type="select" style="margin-top:4px;width:100%">${optsHtml}</select>
          ${descHtml}
        </div>`;
      }
      if (s.type === 'textarea') {
        return `<div class="ext-field-item" style="grid-column:1 / -1">
          <label for="${fieldId}" style="font-size:12px;font-weight:500">${esc(s.label)}</label>
          <textarea id="${fieldId}" data-ext-field="${k}" data-ext-type="textarea" rows="3" placeholder="${esc(s.placeholder || '')}" style="margin-top:4px;width:100%">${esc(val ?? '')}</textarea>
          ${descHtml}
        </div>`;
      }
      if (s.type === 'number') {
        const minAttr = s.min !== undefined ? ` min="${esc(s.min)}"` : '';
        const maxAttr = s.max !== undefined ? ` max="${esc(s.max)}"` : '';
        const stepAttr = s.step !== undefined ? ` step="${esc(s.step)}"` : '';
        return `<div class="ext-field-item">
          <label for="${fieldId}" style="font-size:12px;font-weight:500">${esc(s.label)}</label>
          <input type="number" id="${fieldId}" data-ext-field="${k}" data-ext-type="number" value="${esc(val ?? 0)}"${minAttr}${maxAttr}${stepAttr} style="margin-top:4px;width:100%">
          ${descHtml}
        </div>`;
      }
      const isSecret = s.type === 'password' || s.secret === true;
      const ph = isSecret && secretMap[s.key]
        ? '已配置密钥（留空则保持不变）'
        : (s.placeholder || (isSecret ? '输入密钥/Token…' : ''));
      return `<div class="ext-field-item">
        <label for="${fieldId}" style="font-size:12px;font-weight:500">${esc(s.label)}${isSecret && secretMap[s.key] ? ' <span class="pill g" style="font-size:11px">已配</span>' : ''}</label>
        <input type="${isSecret ? 'password' : 'text'}" id="${fieldId}" data-ext-field="${k}" data-ext-type="${isSecret ? 'password' : 'text'}" value="${isSecret ? '' : esc(val ?? '')}" placeholder="${esc(ph)}" autocomplete="off" style="margin-top:4px;width:100%">
        ${descHtml}
      </div>`;
    }).join('');
    settingsHtml = `
      <div style="margin-bottom:10px">
        <div class="row" style="justify-content:space-between;align-items:center;margin-bottom:6px">
          <strong style="font-size:12.5px">插件设置（实时生效）</strong>
          <div class="row" style="gap:6px">
            <button type="button" class="small primary" data-ext-save-cfg="${id}">保存设置</button>
          </div>
        </div>
        <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(min(210px,100%),1fr));gap:10px" data-ext-form="${id}">${fieldsHtml}</div>
      </div>`;
  } else {
    const rawJsonText = JSON.stringify(cfg || {}, null, 2);
    settingsHtml = `
      <div style="margin-bottom:10px">
        <div class="row" style="justify-content:space-between;align-items:center;margin-bottom:6px">
          <strong style="font-size:12.5px">自定义 JSON 配置（该扩展未声明可视化字段，可直接编辑持久化配置）</strong>
          <button type="button" class="small primary" data-ext-save-json="${id}">保存 JSON 配置</button>
        </div>
        <textarea rows="4" data-ext-json-input="${id}" spellcheck="false" style="width:100%;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px">${esc(rawJsonText)}</textarea>
      </div>`;
  }

  const actionsHtml = actions.length > 0
    ? `<div style="margin-bottom:10px">
        <div style="font-size:12.5px;font-weight:600;margin-bottom:6px">快捷调试动作</div>
        <div class="row" style="gap:6px;flex-wrap:wrap">
          ${actions.map((a) => `<button type="button" class="small" data-ext-action="${id}" data-ext-action-id="${esc(a.id)}" title="${esc(a.description || a.id)}">${esc(a.label || a.id)}</button>`).join('')}
        </div>
      </div>`
    : '';

  const cmdHtml = cmds.length > 0
    ? `<div>
        <div style="font-size:12.5px;font-weight:600;margin-bottom:6px">试跑斜杠命令</div>
        <div class="row" style="gap:6px;flex-wrap:wrap;align-items:center">
          <input type="text" data-ext-test-input="${id}" value="${esc(cmds[0])}" placeholder="输入测试指令，例如 ${esc(cmds[0])} 参数" style="flex:1;min-width:200px">
          <button type="button" class="small" data-ext-test-run="${id}">试跑</button>
        </div>
      </div>`
    : '';

  return `<tr class="ext-detail-row" data-ext-detail="${id}">
    <td colspan="6" style="padding:12px 14px">
      ${settingsHtml}
      ${actionsHtml}
      ${cmdHtml}
      <div class="meta" data-ext-debug-out="${id}" style="margin-top:8px;white-space:pre-wrap;word-break:break-word"></div>
    </td>
  </tr>`;
}

function renderExtensionsTable(data) {
  const listEl = document.getElementById('extList');
  const dirEl = document.getElementById('extDirHint');
  if (dirEl && data?.stats?.extensionsDir) {
    const sbTag = data.stats.sandboxed
      ? ` · 无密钥子进程沙箱${data.stats.sandboxPid ? ` (PID ${data.stats.sandboxPid})` : '（按需唤醒）'}`
      : '';
    dirEl.textContent = `目录：${data.stats.extensionsDir}${sbTag}`;
  }
  if (!listEl) return;
  const list = Array.isArray(data?.extensions) ? data.extensions : [];
  if (!list.length) {
    listEl.innerHTML = '<div class="meta">当前未加载活动扩展；可在数据目录 <code>extensions/</code> 中把 <code>_example-ping.example.mjs</code> 改名为 <code>ping.mjs</code> 测试热加载。</div>';
    return;
  }
  let html = '<table><tr><th>扩展名 / ID</th><th>版本</th><th>能力</th><th>状态</th><th>统计 / 错误</th><th>操作</th></tr>';
  for (const ext of list) {
    const caps = [
      ...(ext.commands || []).map((c) => `<code>${esc(c)}</code>`),
      ...(ext.hooks || []).map((h) => `<span class="pill b">${esc(h)}</span>`),
      ...(ext.actions || []).length ? [`<span class="pill">${ext.actions.length} 动作</span>`] : [],
      ...(ext.settings || []).length ? [`<span class="pill">${ext.settings.length} 配置项</span>`] : [],
    ].join(' ') || '<span class="meta">无</span>';
    const stateBadge = ext.loadFailed
      ? '<span class="pill r">加载失败</span>'
      : (ext.enabled ? '<span class="pill g">已启用</span>' : '<span class="pill y">已停用</span>');
    const statLine = `命中 ${Number(ext.hitCount) || 0} · 异常 ${Number(ext.errorCount) || 0}`
      + (ext.lastError ? `<div class="meta err">${esc(ext.lastError)}</div>` : '');
    const expanded = extExpandedIds.has(ext.id);
    html += '<tr>'
      + `<td><b>${esc(ext.name)}</b> <code style="font-size:11px">${esc(ext.id)}</code><div class="meta">${esc(ext.description || ext.fileName || '')}</div></td>`
      + `<td>${esc(ext.version || '1.0.0')}</td>`
      + `<td>${caps}</td>`
      + `<td>${stateBadge}</td>`
      + `<td class="meta">${statLine}</td>`
      + `<td style="white-space:nowrap"><div class="row" style="gap:6px;flex-wrap:nowrap">`
      + `<button type="button" class="small${expanded ? ' primary' : ''}" data-ext-expand="${esc(ext.id)}" ${ext.loadFailed ? 'disabled' : ''}>${expanded ? '收起' : '设置/调试'}</button>`
      + `<button type="button" class="small" data-ext-toggle="${esc(ext.id)}" data-ext-next="${ext.enabled ? '0' : '1'}" ${ext.loadFailed ? 'disabled' : ''}>${ext.enabled ? '停用' : '启用'}</button>`
      + `</div></td>`
      + '</tr>';
    if (expanded && !ext.loadFailed) {
      html += renderExtensionDetailRow(ext);
    }
  }
  listEl.innerHTML = html + '</table>';

  listEl.querySelectorAll('[data-ext-expand]').forEach((btn) => btn.addEventListener('click', () => {
    const id = btn.dataset.extExpand;
    if (extExpandedIds.has(id)) extExpandedIds.delete(id);
    else extExpandedIds.add(id);
    renderExtensionsTable(data);
  }));

  listEl.querySelectorAll('[data-ext-toggle]').forEach((btn) => btn.addEventListener('click', async () => {
    const id = btn.dataset.extToggle;
    const enabled = btn.dataset.extNext === '1';
    btn.disabled = true;
    try {
      const r = await api('/api/extensions/toggle', 'POST', { id, enabled });
      if (r?.ok) {
        renderExtensionsTable(r);
        showConsoleToast(`扩展 ${id} 已${enabled ? '启用' : '停用'}`);
      } else {
        uiAlert('❌ ' + (r?.error || '操作失败'));
      }
    } finally {
      btn.disabled = false;
    }
  }));

  listEl.querySelectorAll('[data-ext-save-cfg]').forEach((btn) => btn.addEventListener('click', async () => {
    const id = btn.dataset.extSaveCfg;
    const form = listEl.querySelector(`[data-ext-form="${CSS.escape(id)}"]`);
    const outEl = listEl.querySelector(`[data-ext-debug-out="${CSS.escape(id)}"]`);
    if (!form) return;
    const patch = {};
    form.querySelectorAll('[data-ext-field]').forEach((el) => {
      const k = el.dataset.extField;
      const t = el.dataset.extType;
      if (t === 'boolean') patch[k] = Boolean(el.checked);
      else if (t === 'number') patch[k] = Number(el.value);
      else if (t === 'password') {
        const s = String(el.value || '').trim();
        if (s) patch[k] = s;
      } else {
        patch[k] = el.value;
      }
    });
    btn.disabled = true;
    try {
      const r = await api('/api/extensions/config', 'POST', { id, config: patch });
      if (r?.ok) {
        renderExtensionsTable(r);
        showConsoleToast(r.hookError ? `⚠️ 设置已保存，但回调报错：${r.hookError}` : `✅ 扩展 ${id} 设置已保存并生效`);
      } else if (outEl) {
        outEl.textContent = '❌ ' + (r?.error || '保存失败');
        outEl.className = 'meta err';
      }
    } finally {
      btn.disabled = false;
    }
  }));

  listEl.querySelectorAll('[data-ext-save-json]').forEach((btn) => btn.addEventListener('click', async () => {
    const id = btn.dataset.extSaveJson;
    const ta = listEl.querySelector(`[data-ext-json-input="${CSS.escape(id)}"]`);
    const outEl = listEl.querySelector(`[data-ext-debug-out="${CSS.escape(id)}"]`);
    if (!ta) return;
    let parsed;
    try {
      parsed = JSON.parse(ta.value || '{}');
    } catch (err) {
      if (outEl) { outEl.textContent = '❌ JSON 格式无效：' + (err?.message ?? err); outEl.className = 'meta err'; }
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      if (outEl) { outEl.textContent = '❌ 配置顶层必须是 JSON 对象 {...}'; outEl.className = 'meta err'; }
      return;
    }
    btn.disabled = true;
    try {
      const r = await api('/api/extensions/config', 'POST', { id, config: parsed, replaceAll: true });
      if (r?.ok) {
        renderExtensionsTable(r);
        showConsoleToast(`✅ 扩展 ${id} JSON 配置已保存`);
      } else if (outEl) {
        outEl.textContent = '❌ ' + (r?.error || '保存失败');
        outEl.className = 'meta err';
      }
    } finally {
      btn.disabled = false;
    }
  }));

  listEl.querySelectorAll('[data-ext-action]').forEach((btn) => btn.addEventListener('click', async () => {
    const id = btn.dataset.extAction;
    const action = btn.dataset.extActionId;
    const outEl = listEl.querySelector(`[data-ext-debug-out="${CSS.escape(id)}"]`);
    btn.disabled = true;
    if (outEl) { outEl.textContent = `正在执行 ${action}…`; outEl.className = 'meta'; }
    try {
      const r = await api('/api/extensions/action', 'POST', { id, action });
      if (outEl) {
        const resultText = typeof r?.result === 'string' ? r.result : JSON.stringify(r?.result ?? null, null, 2);
        if (r?.ok) {
          outEl.textContent = `✅ 动作「${action}」(${r.elapsedMs ?? 0}ms)：\n${resultText}`;
          outEl.className = 'meta ok';
        } else {
          outEl.textContent = `❌ 动作「${action}」失败：${r?.error || '未知错误'}`;
          outEl.className = 'meta err';
        }
      }
    } finally {
      btn.disabled = false;
    }
  }));

  listEl.querySelectorAll('[data-ext-test-run]').forEach((btn) => btn.addEventListener('click', async () => {
    const id = btn.dataset.extTestRun;
    const inp = listEl.querySelector(`[data-ext-test-input="${CSS.escape(id)}"]`);
    const outEl = listEl.querySelector(`[data-ext-debug-out="${CSS.escape(id)}"]`);
    const text = inp?.value?.trim() || '';
    if (!text) return;
    btn.disabled = true;
    if (outEl) { outEl.textContent = `正在试跑 ${text}…`; outEl.className = 'meta'; }
    try {
      const r = await api('/api/extensions/test-command', 'POST', { id, text });
      if (outEl) {
        if (r?.ok) {
          outEl.textContent = `✅ 试跑成功 (${r.elapsedMs ?? 0}ms · handled=${Boolean(r.handled)})：\n${r.reply || JSON.stringify(r.rawResult ?? null)}`;
          outEl.className = 'meta ok';
        } else {
          outEl.textContent = `❌ 试跑失败：${r?.error || '未知错误'}`;
          outEl.className = 'meta err';
        }
      }
    } finally {
      btn.disabled = false;
    }
  }));
}

async function refreshExtensionsPanel() {
  if (!document.getElementById('extList')) return;
  try {
    const r = await api('/api/extensions');
    if (r?.ok) renderExtensionsTable(r);
  } catch {}
}

document.getElementById('extReloadBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  try {
    const r = await api('/api/extensions/reload', 'POST', {});
    if (r?.ok) {
      renderExtensionsTable(r);
      showConsoleToast(`已热重载扩展目录（当前 ${r.extensions?.length || 0} 个）`);
    } else {
      uiAlert('❌ ' + (r?.error || '重载失败'));
    }
  } finally {
    this.disabled = false;
  }
});

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error(`读取 ${file.name} 失败`));
    reader.readAsDataURL(file);
  });
}

async function uploadStickerBatchFiles(fileList) {
  const outEl = document.getElementById('stickerOpsResult');
  const rawFiles = Array.from(fileList || []).filter((f) => f && f.size > 0).slice(0, 30);
  if (!rawFiles.length) return;
  const pack = (document.getElementById('stickerBatchPack')?.value || 'custom').trim() || 'custom';
  if (outEl) outEl.innerHTML = `<span class="meta">正在校验并计算 ${rawFiles.length} 张表情的 MD5 + dHash 指纹…</span>`;
  try {
    const payloadFiles = await Promise.all(rawFiles.map(async (f) => ({
      name: f.name,
      dataBase64: await readFileAsBase64(f),
    })));
    const r = await api('/api/stickers/batch-import', 'POST', { pack, files: payloadFiles });
    if (r?.ok) {
      const skippedHtml = (r.skipped || []).map((s) => `<li><code>${esc(s.name)}</code>：${esc(s.reason)}${s.duplicateOf ? ' → 重复于 ' + esc(s.duplicateOf) : ''}</li>`).join('');
      if (outEl) {
        outEl.innerHTML = `<div class="meta ok">✅ 批量入库完成（分组 <b>${esc(r.pack)}</b>）：成功 <b>${r.importedCount}</b> 张，跳过 <b>${r.skippedCount}</b> 张（总库存 ${r.total || 0} 条）</div>`
          + (skippedHtml ? `<ul style="margin:6px 0 0 18px;font-size:12px">${skippedHtml}</ul>` : '');
      }
      showConsoleToast(`成功入库 ${r.importedCount} 张表情包`);
      if (typeof loadStickerManager === 'function') void loadStickerManager({ page: 1 });
    } else if (outEl) {
      outEl.innerHTML = `<span class="meta err">❌ ${esc(r?.error || '入库失败')}</span>`;
    }
  } catch (err) {
    if (outEl) outEl.innerHTML = `<span class="meta err">❌ ${esc(err?.message ?? err)}</span>`;
  }
}

async function runStickerDedup(dryRun) {
  const outEl = document.getElementById('stickerOpsResult');
  if (!dryRun && !(await uiConfirm('确认清理检测到的 dHash/MD5 重复表情吗？仅会删除用户本地重复图片，内置表情不会被删改。'))) return;
  if (outEl) outEl.innerHTML = `<span class="meta">${dryRun ? '正在扫描表情包 MD5 与 dHash 相似度…' : '正在清理重复表情…'}</span>`;
  try {
    const r = await api('/api/stickers/dedup-scan', 'POST', { dryRun, maxDistance: 6 });
    if (!r?.ok) {
      if (outEl) outEl.innerHTML = `<span class="meta err">❌ ${esc(r?.error || '扫描失败')}</span>`;
      return;
    }
    const groupsHtml = (r.groups || []).slice(0, 12).map((g) => {
      const dups = (g.duplicates || []).map((d) => `<code>${esc(d.id)}</code>(${esc(d.reason)}, d=${d.distance})`).join('、');
      return `<li>保留 <code>${esc(g.keepId)}</code>（${esc(g.keepDesc)}） ← 重复：${dups}</li>`;
    }).join('');
    if (outEl) {
      outEl.innerHTML = `<div class="meta ok">🔍 扫描 ${r.totalScanned} 条（补算指纹 ${r.hashedCount || 0} 条），检出重复 <b>${r.totalDuplicates}</b> 条`
        + (dryRun ? '（预检模式，未删文件）' : `，已清理条目 ${r.removedCount} 条 / 本地文件 ${r.removedFiles} 个`)
        + `</div>`
        + (groupsHtml ? `<ul style="margin:6px 0 0 18px;font-size:12px">${groupsHtml}</ul>` : '');
    }
    if (!dryRun && r.removedCount > 0 && typeof loadStickerManager === 'function') void loadStickerManager();
  } catch (err) {
    if (outEl) outEl.innerHTML = `<span class="meta err">❌ ${esc(err?.message ?? err)}</span>`;
  }
}

document.getElementById('stickerBatchPickBtn')?.addEventListener('click', () => {
  document.getElementById('stickerBatchFileInput')?.click();
});
document.getElementById('stickerBatchFileInput')?.addEventListener('change', (ev) => {
  void uploadStickerBatchFiles(ev.target.files);
  ev.target.value = '';
});
(() => {
  const dz = document.getElementById('stickerDropZone');
  if (!dz) return;
  dz.addEventListener('click', () => document.getElementById('stickerBatchFileInput')?.click());
  dz.addEventListener('dragover', (ev) => { ev.preventDefault(); dz.style.borderColor = 'var(--accent)'; });
  dz.addEventListener('dragleave', () => { dz.style.borderColor = 'var(--border-subtle)'; });
  dz.addEventListener('drop', (ev) => {
    ev.preventDefault();
    dz.style.borderColor = 'var(--border-subtle)';
    if (ev.dataTransfer?.files?.length) void uploadStickerBatchFiles(ev.dataTransfer.files);
  });
})();
document.getElementById('stickerDedupScanBtn')?.addEventListener('click', () => void runStickerDedup(true));
document.getElementById('stickerDedupCleanBtn')?.addEventListener('click', () => void runStickerDedup(false));
document.getElementById('stickerAutoTagBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  const outEl = document.getElementById('stickerOpsResult');
  if (outEl) outEl.innerHTML = '<span class="meta">正在批量补全缺少备注/标签的表情…</span>';
  try {
    const r = await api('/api/stickers/auto-tag', 'POST', { limit: 30 });
    if (r?.ok) {
      const sample = (r.updated || []).slice(0, 10).map((u) => `<li><code>${esc(u.id)}</code> → [${esc((u.tags || []).join(', '))}] ${esc(u.localNote)}</li>`).join('');
      if (outEl) {
        outEl.innerHTML = `<div class="meta ok">🏷️ 扫描 ${r.scanned} 条，待补标 ${r.candidates} 条，已自动打标 <b>${r.updatedCount}</b> 条</div>`
          + (sample ? `<ul style="margin:6px 0 0 18px;font-size:12px">${sample}</ul>` : '');
      }
      showConsoleToast(`已自动打标 ${r.updatedCount} 条表情`);
      if (r.updatedCount > 0 && typeof loadStickerManager === 'function') void loadStickerManager();
    } else if (outEl) {
      outEl.innerHTML = `<span class="meta err">❌ ${esc(r?.error || '自动打标失败')}</span>`;
    }
  } finally {
    this.disabled = false;
  }
});

// ── 官方交流反馈群弹窗与一键复制群号 ────────────────────────────────────────
(function initFeedbackChannelModal() {
  const FEEDBACK_GROUP_ID = '1139415109';
  const overlay = document.getElementById('feedbackModalOverlay');
  const openModal = () => {
    if (!overlay) return;
    overlay.classList.add('open');
  };
  const closeModal = () => {
    if (!overlay) return;
    overlay.classList.remove('open');
  };
  const copyGroupId = async (btn) => {
    let copied = false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(FEEDBACK_GROUP_ID);
        copied = true;
      }
    } catch {}
    if (!copied) {
      try {
        const ta = document.createElement('textarea');
        ta.value = FEEDBACK_GROUP_ID;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        copied = document.execCommand('copy');
        ta.remove();
      } catch {}
    }
    if (typeof showConsoleToast === 'function') {
      showConsoleToast(copied ? `📋 已复制官方交流群号：${FEEDBACK_GROUP_ID}` : `请手动复制 QQ 群号：${FEEDBACK_GROUP_ID}`);
    }
    if (btn && copied) {
      const orig = btn.textContent;
      btn.textContent = '✅ 已复制群号';
      setTimeout(() => { btn.textContent = orig; }, 1800);
    }
  };

  document.getElementById('openFeedbackBtn')?.addEventListener('click', openModal);
  document.getElementById('openFeedbackFromCardBtn')?.addEventListener('click', openModal);
  document.getElementById('feedbackQrThumbBtn')?.addEventListener('click', openModal);
  document.getElementById('footerFeedbackBtn')?.addEventListener('click', openModal);
  document.getElementById('feedbackCloseBtn')?.addEventListener('click', closeModal);
  overlay?.addEventListener('click', (ev) => {
    if (ev.target === overlay) closeModal();
  });
  document.getElementById('copyFeedbackGroupCardBtn')?.addEventListener('click', function () {
    void copyGroupId(this);
  });
  document.getElementById('copyFeedbackGroupModalBtn')?.addEventListener('click', function () {
    void copyGroupId(this);
  });

  // 未重启旧后台进程时的浅色二维码热回退：若 /feedback-qq-qr-light.jpg 返回 404，按需懒加载 /views/feedback-qr-light.js
  let qrFallbackLoading = false;
  const applyLightQrFallback = () => {
    const uri = window.__FEEDBACK_QR_LIGHT_DATA_URI;
    if (!uri) return;
    document.querySelectorAll('img.feedback-qr-img.is-light').forEach((img) => {
      if (img.src !== uri) img.src = uri;
    });
  };
  const triggerLightQrFallback = () => {
    if (window.__FEEDBACK_QR_LIGHT_DATA_URI) {
      applyLightQrFallback();
      return;
    }
    if (qrFallbackLoading) return;
    qrFallbackLoading = true;
    const s = document.createElement('script');
    s.src = '/views/feedback-qr-light.js';
    s.onload = applyLightQrFallback;
    document.head.appendChild(s);
  };
  document.querySelectorAll('img.feedback-qr-img.is-light').forEach((img) => {
    img.addEventListener('error', triggerLightQrFallback, { once: true });
    if (img.complete && img.naturalWidth === 0) triggerLightQrFallback();
  });
})();

// ── 全量表情可视化管理面板 (Issue #9) ─────────────────────────────────────────

function buildStickerImageSrc(id) {
  const sidecarObj = typeof window !== 'undefined' ? (window.__CAT_SIDECAR__ || null) : null;
  const token = (sidecarObj && sidecarObj.consoleToken)
    || (typeof safeStorageGet === 'function' ? safeStorageGet('consoleToken') : '')
    || '';
  const q = new URLSearchParams({ id: String(id || '') });
  if (token) q.set('token', token);
  return `/api/stickers/image?${q.toString()}`;
}

const stickerImageInflightMap = new Map();
const refImageInflightMap = new Map();

async function fetchChunkedImageDataUrl(baseUrl, { concurrency = 3 } = {}) {
  const r = await api(baseUrl);
  if (!r || !r.ok) return r || { ok: false };
  if (typeof r.dataUrl === 'string' && r.dataUrl) return r;
  const total = Number(r.totalChunks) || 0;
  if (!r.chunked || total <= 0) return r;
  const parts = new Array(total);
  const sep = baseUrl.includes('?') ? '&' : '?';
  let nextIdx = 0;
  let failedErr = null;
  const workerCount = Math.min(Math.max(1, Number(concurrency) || 3), total);
  const runWorker = async () => {
    while (!failedErr) {
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= total) break;
      const cr = await api(`${baseUrl}${sep}chunk=${idx}`);
      if (!cr || !cr.ok || typeof cr.data !== 'string') {
        failedErr = new Error(cr?.error || `图片分块 #${idx} 拉取失败`);
        break;
      }
      parts[idx] = cr.data;
    }
  };
  const workers = [];
  for (let w = 0; w < workerCount; w += 1) workers.push(runWorker());
  await Promise.all(workers);
  if (failedErr) throw failedErr;
  const mime = r.mimeType || 'image/png';
  return {
    ...r,
    dataUrl: `data:${mime};base64,${parts.join('')}`,
  };
}
if (typeof window !== 'undefined') {
  window.__catFetchChunkedImageDataUrl = fetchChunkedImageDataUrl;
}

function attachStickerImageThumb(imgEl, id) {
  if (!imgEl || !id) return;
  imgEl.dataset.stickerId = String(id);
  imgEl.dataset.fallbackTried = '';
  const cached = stickerDataUrlCache.get(id);
  if (cached) {
    imgEl.src = cached;
    return;
  }
  const loadViaApi = () => {
    if (imgEl.dataset.fallbackTried === '1') return;
    imgEl.dataset.fallbackTried = '1';
    let task = stickerImageInflightMap.get(id);
    if (!task) {
      task = fetchChunkedImageDataUrl(`/api/stickers/image?id=${encodeURIComponent(id)}&format=json`)
        .finally(() => { stickerImageInflightMap.delete(id); });
      stickerImageInflightMap.set(id, task);
    }
    void task.then((r) => {
      if (r?.ok && r.dataUrl) {
        if (stickerDataUrlCache.size >= 200) {
          const oldestKey = stickerDataUrlCache.keys().next().value;
          if (oldestKey !== undefined) stickerDataUrlCache.delete(oldestKey);
        }
        stickerDataUrlCache.set(id, r.dataUrl);
        if (imgEl.dataset.stickerId === String(id)) {
          imgEl.src = r.dataUrl;
        }
      }
    }).catch(() => {});
  };
  if (window.__CAT_MCP_APP__ || window.__CAT_SIDECAR__?.embedded) {
    loadViaApi();
    return;
  }
  imgEl.addEventListener('error', loadViaApi, { once: true });
  imgEl.src = buildStickerImageSrc(id);
}

function updateStickerSelBadge() {
  const el = document.getElementById('stickerSelCount');
  if (el) el.textContent = `已选 ${stickerMgrSelectedIds.size} 张`;
}

function renderStickerPackChips(data) {
  const chipsEl = document.getElementById('stickerPackChips');
  const packSel = document.getElementById('stickerFilterPack');
  const packs = Array.isArray(data?.packs) ? data.packs : [];
  if (packSel) {
    const prev = packSel.value || 'all';
    packSel.innerHTML = '<option value="all">全部分组</option>'
      + packs.map((p) => `<option value="${esc(p.name)}">${esc(p.name)} (${p.enabled}/${p.total})</option>`).join('');
    if ([...packSel.options].some((o) => o.value === prev)) packSel.value = prev;
  }
  if (!chipsEl) return;
  if (!packs.length) {
    chipsEl.innerHTML = '<span class="meta">暂无分组</span>';
    return;
  }
  chipsEl.replaceChildren();
  for (const p of packs) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `small${p.packDisabled ? '' : ' primary'}`;
    btn.title = p.packDisabled ? '点击启用整个分组' : '点击禁用整个分组（不改代码目录，热更新保留）';
    btn.textContent = `${p.packDisabled ? '⏸ ' : '✅ '}${p.name} (${p.enabled}/${p.total})`;
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const r = await api('/api/stickers/batch-action', 'POST', {
          action: 'togglePack',
          pack: p.name,
          enabled: p.packDisabled,
        });
        if (r?.ok) {
          showConsoleToast(`${p.packDisabled ? '✅ 已启用' : '⏸ 已禁用'}分组「${p.name}」`);
          await loadStickerManager();
        } else {
          showConsoleToast('❌ ' + (r?.error || '切换分组失败'));
        }
      } finally {
        btn.disabled = false;
      }
    });
    chipsEl.appendChild(btn);
  }
}

function openStickerEditModal(item) {
  const overlay = document.getElementById('stickerEditModalOverlay');
  if (!overlay || !item) return;
  overlay.dataset.editId = item.id;
  overlay.dataset.origPack = item.pack || '';
  overlay.dataset.origDesc = item.desc || '';
  overlay.dataset.origLocalNote = item.localNote || '';
  overlay.dataset.origTags = Array.isArray(item.tags) ? item.tags.join(', ') : '';
  overlay.dataset.origUsage = item.usage || '';
  const img = document.getElementById('stickerEditPreview');
  if (img) attachStickerImageThumb(img, item.id);
  const meta = document.getElementById('stickerEditMeta');
  if (meta) {
    const originName = item.origin === 'builtin' ? '内置表情' : (item.origin === 'user' ? '用户导入' : 'QQ 收藏');
    meta.textContent = `${originName} · ${item.id} · 已用 ${Number(item.useCount) || 0} 次`;
  }
  const en = document.getElementById('stickerEditEnabled');
  if (en) en.checked = item.disabled !== true;
  const pk = document.getElementById('stickerEditPack');
  if (pk) pk.value = item.pack || '';
  const ds = document.getElementById('stickerEditDesc');
  if (ds) ds.value = item.desc || '';
  const ln = document.getElementById('stickerEditLocalNote');
  if (ln) ln.value = item.localNote || '';
  const tg = document.getElementById('stickerEditTags');
  if (tg) tg.value = Array.isArray(item.tags) ? item.tags.join(', ') : '';
  const us = document.getElementById('stickerEditUsage');
  if (us) us.value = item.usage || '';
  const resetBtn = document.getElementById('stickerEditResetBtn');
  if (resetBtn) resetBtn.hidden = item.origin !== 'builtin';
  overlay.classList.add('open');
}

function closeStickerEditModal() {
  const overlay = document.getElementById('stickerEditModalOverlay');
  if (!overlay) return;
  overlay.classList.remove('open');
  delete overlay.dataset.editId;
  delete overlay.dataset.origPack;
  delete overlay.dataset.origDesc;
  delete overlay.dataset.origLocalNote;
  delete overlay.dataset.origTags;
  delete overlay.dataset.origUsage;
}

var __stickerGridLastSig = '';

function syncStickerGridSelectionInPlace(grid) {
  if (!grid || typeof grid.querySelectorAll !== 'function') return;
  grid.querySelectorAll('.sticker-mgr-card').forEach((card) => {
    const sid = card.dataset?.stickerId || '';
    const on = Boolean(sid && stickerMgrSelectedIds.has(sid));
    card.classList.toggle('is-selected', on);
    const chk = card.querySelector('input.sticker-select-check');
    if (chk) chk.checked = on;
  });
}

function renderStickerManageGrid(data) {
  const grid = document.getElementById('stickerManageGrid');
  const pager = document.getElementById('stickerManagePager');
  const statsEl = document.getElementById('stickerManageStats');
  if (!grid) return;

  const st = data?.stats || {};
  if (statsEl) {
    const builtinOffHint = data?.includeBuiltinStickers === false ? ' · ⚠ 全局内置总开关当前已关闭' : '';
    statsEl.textContent = `总计 ${st.total || 0} 张（启用 ${st.enabled || 0} / 禁用 ${st.disabled || 0} · 内置 ${st.builtin || 0} / 用户 ${st.user || 0} / QQ ${st.qq || 0}）${builtinOffHint}`;
  }

  const items = Array.isArray(data?.items) ? data.items : [];
  if (!items.length) {
    __stickerGridLastSig = 'empty';
    grid.innerHTML = '<div class="meta" style="grid-column:1/-1;padding:18px 0">当前筛选条件下没有匹配的表情</div>';
  } else {
    const nextSig = JSON.stringify([
      data?.page || 1,
      data?.total || 0,
      Boolean(data?.includeBuiltinStickers),
      items.map((x) => [x.id, Boolean(x.disabled), Boolean(x.packDisabled), Boolean(x.effectiveDisabled), x.desc || '', x.pack || '', Number(x.useCount) || 0, (x.tags || []).join(',')]),
    ]);
    // 当数据与分页未变（如全选/取消选择或切回表情包标签），原地同步勾选框，绝不销毁重建 36 张图片节点引发重新解码掉帧
    if (__stickerGridLastSig === nextSig && grid.children && grid.children.length === items.length) {
      syncStickerGridSelectionInPlace(grid);
      updateStickerSelBadge();
      return;
    }
    __stickerGridLastSig = nextSig;
    const frag = typeof document.createDocumentFragment === 'function' ? document.createDocumentFragment() : grid;
    if (frag === grid) grid.replaceChildren();
    for (const item of items) {
      const card = document.createElement('div');
      const isOff = item.effectiveDisabled === true;
      const isSelected = stickerMgrSelectedIds.has(item.id);
      card.className = `sticker-mgr-card${isSelected ? ' is-selected' : ''}`;
      card.dataset.stickerId = String(item.id || '');
      card.style.cssText = `display:flex;flex-direction:column;gap:6px;padding:10px;border-radius:12px;border:1px solid var(--border-subtle);background:var(--surface-sunken);opacity:${isOff ? '0.62' : '1'}`;

      const topRow = document.createElement('div');
      topRow.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:6px';
      const chkLabel = document.createElement('label');
      chkLabel.style.cssText = 'display:inline-flex;align-items:center;gap:6px;margin:0;cursor:pointer;font-size:11.5px';
      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.className = 'sticker-select-check';
      chk.dataset.stickerSelect = '1';
      chk.title = '勾选以批量操作';
      chk.setAttribute('aria-label', `勾选表情 ${item.desc || item.id}`);
      chk.checked = isSelected;
      chk.addEventListener('change', () => {
        if (chk.checked) stickerMgrSelectedIds.add(item.id);
        else stickerMgrSelectedIds.delete(item.id);
        card.classList.toggle('is-selected', chk.checked);
        updateStickerSelBadge();
      });
      const originLabel = item.origin === 'builtin' ? '内置' : (item.origin === 'user' ? '导入' : 'QQ');
      chkLabel.append(chk, document.createTextNode(`${originLabel} · ${item.pack || '-'}`));

      const statusBadge = document.createElement('span');
      statusBadge.className = `pill ${isOff ? '' : 'g'}`;
      statusBadge.style.fontSize = '11px';
      statusBadge.textContent = item.packDisabled ? '组禁' : (item.disabled ? '已禁' : '启用');
      topRow.append(chkLabel, statusBadge);

      const imgBox = document.createElement('div');
      imgBox.style.cssText = 'height:92px;display:flex;align-items:center;justify-content:center;background:var(--surface);border-radius:8px;overflow:hidden;cursor:pointer';
      imgBox.title = '点击编辑此表情';
      imgBox.addEventListener('click', () => openStickerEditModal(item));
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.decoding = 'async';
      attachStickerImageThumb(img, item.id);
      img.alt = item.desc || item.id;
      img.style.cssText = 'max-width:100%;max-height:88px;object-fit:contain';
      imgBox.appendChild(img);

      const title = document.createElement('div');
      title.style.cssText = 'font-size:12px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
      title.title = item.desc || item.localNote || item.id;
      title.textContent = item.desc || item.localNote || item.id;

      const sub = document.createElement('div');
      sub.className = 'meta';
      sub.style.cssText = 'font-size:11px;min-height:16px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
      const tagTxt = Array.isArray(item.tags) && item.tags.length ? item.tags.slice(0, 4).join(' / ') : '无标签';
      sub.textContent = `${tagTxt} · 用${Number(item.useCount) || 0}次`;

      const ops = document.createElement('div');
      ops.className = 'row';
      ops.style.cssText = 'gap:4px;margin-top:auto';
      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'small';
      toggleBtn.textContent = item.disabled ? '▶ 启用' : '⏸ 禁用';
      toggleBtn.addEventListener('click', async () => {
        toggleBtn.disabled = true;
        try {
          const r = await api('/api/stickers/update', 'POST', { id: item.id, disabled: !item.disabled });
          if (r?.ok) void loadStickerManager();
          else showConsoleToast('❌ ' + (r?.error || '操作失败'));
        } finally {
          toggleBtn.disabled = false;
        }
      });
      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'small';
      editBtn.textContent = '✎ 编辑';
      editBtn.addEventListener('click', () => openStickerEditModal(item));

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'small is-subtle-danger';
      delBtn.textContent = item.origin === 'builtin' ? '隐藏' : '删除';
      delBtn.title = item.origin === 'builtin' ? '内置表情不可删源文件，点击转为持久化隐藏' : '删除此表情';
      delBtn.addEventListener('click', async () => {
        const msg = item.origin === 'builtin'
          ? `确定隐藏内置表情「${item.desc || item.id}」吗？可在已禁用列表随时恢复，热更新不会丢失。`
          : `确定删除表情「${item.desc || item.id}」吗？`;
        if (!(await uiConfirm(msg))) return;
        delBtn.disabled = true;
        try {
          const r = await api('/api/stickers/delete', 'POST', { id: item.id });
          if (r?.ok) {
            stickerMgrSelectedIds.delete(item.id);
            showConsoleToast(r.message || '已处理该表情');
            void loadStickerManager();
          } else {
            showConsoleToast('❌ ' + (r?.error || '删除失败'));
          }
        } finally {
          delBtn.disabled = false;
        }
      });

      ops.append(toggleBtn, editBtn, delBtn);
      card.append(topRow, imgBox, title, sub, ops);
      frag.appendChild(card);
    }
    if (frag !== grid) grid.replaceChildren(frag);
  }

  if (pager) {
    const page = Number(data?.page) || 1;
    const totalPages = Number(data?.totalPages) || 1;
    pager.innerHTML = `<span class="meta">当前筛选共 ${data?.total || 0} 条 · 第 ${page} / ${totalPages} 页</span>`
      + '<div class="row" style="gap:6px">'
      + `<button type="button" class="small" id="stickerPrevPageBtn"${page <= 1 ? ' disabled' : ''}>上一页</button>`
      + `<button type="button" class="small" id="stickerNextPageBtn"${page >= totalPages ? ' disabled' : ''}>下一页</button>`
      + '</div>';
    document.getElementById('stickerPrevPageBtn')?.addEventListener('click', () => void loadStickerManager({ page: Math.max(1, page - 1) }));
    document.getElementById('stickerNextPageBtn')?.addEventListener('click', () => void loadStickerManager({ page: Math.min(totalPages, page + 1) }));
  }
  updateStickerSelBadge();
}

let officialPacksReqSeq = 0;

function formatOfficialPackBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '';
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${Math.round(n)} B`;
}

function renderOfficialStickerPacks(data) {
  const grid = document.getElementById('officialStickerPacksGrid');
  if (!grid) return;
  const packs = Array.isArray(data?.packs) ? data.packs : [];
  const installingSet = new Set(Array.isArray(data?.installing) ? data.installing : []);
  if (!packs.length) {
    grid.innerHTML = '<div class="meta">暂无可下载的官方扩展表情包</div>';
    return;
  }
  grid.replaceChildren();
  for (const pack of packs) {
    const card = document.createElement('div');
    card.className = 'official-pack-card';
    card.style.cssText = 'display:flex;flex-direction:column;gap:8px;padding:12px;border-radius:10px;border:1px solid var(--border-subtle);background:var(--surface)';

    const top = document.createElement('div');
    top.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap';
    const titleWrap = document.createElement('div');
    titleWrap.style.cssText = 'display:flex;align-items:center;gap:6px;flex-wrap:wrap';
    const title = document.createElement('strong');
    title.style.fontSize = '13.5px';
    title.textContent = pack.name || pack.id;
    const idCode = document.createElement('code');
    idCode.style.fontSize = '11px';
    idCode.textContent = `${pack.id} · v${pack.version || '1.0.0'}`;
    titleWrap.append(title, idCode);

    const badge = document.createElement('span');
    const isBusy = installingSet.has(pack.id);
    if (isBusy) {
      badge.className = 'pill b';
      badge.textContent = '⏳ 下载中…';
    } else if (pack.installed) {
      badge.className = pack.packDisabled ? 'pill y' : 'pill g';
      badge.textContent = pack.packDisabled
        ? `⏸ 已安装 (${pack.installedCount} 张 · 组已禁)`
        : `✅ 已安装 (${pack.installedCount} 张)`;
    } else {
      badge.className = 'pill';
      badge.textContent = `未安装 · ${pack.count || 0} 张`;
    }
    top.append(titleWrap, badge);

    const desc = document.createElement('div');
    desc.className = 'meta';
    desc.style.lineHeight = '1.5';
    desc.textContent = pack.description || '';

    const metaLine = document.createElement('div');
    metaLine.className = 'meta';
    metaLine.style.fontSize = '11.5px';
    const sizeText = pack.installed && pack.bytesOnDisk > 0
      ? `本地占用 ${formatOfficialPackBytes(pack.bytesOnDisk)}`
      : (pack.archiveBytes > 0 ? `下载包约 ${formatOfficialPackBytes(pack.archiveBytes)}` : '');
    const tagPart = Array.isArray(pack.tags) && pack.tags.length ? `标签：${pack.tags.join(' / ')}` : '';
    metaLine.textContent = [sizeText, tagPart, pack.license ? `许可：${pack.license}` : ''].filter(Boolean).join(' · ');

    const actions = document.createElement('div');
    actions.className = 'row';
    actions.style.cssText = 'gap:8px;margin-top:auto;flex-wrap:wrap;align-items:center';

    const dlBtn = document.createElement('button');
    dlBtn.type = 'button';
    dlBtn.className = pack.installed && !pack.hasUpdate ? 'small' : 'small primary';
    dlBtn.disabled = isBusy;
    dlBtn.textContent = isBusy
      ? '⏳ 正在下载解压…'
      : (pack.installed
        ? (pack.hasUpdate ? `⬆ 更新至 v${pack.version}` : '🔄 重新下载覆盖')
        : `⬇ 一键下载安装 (${pack.count || 0}张)`);
    dlBtn.addEventListener('click', async () => {
      const msgEl = document.getElementById('officialStickerPacksMsg');
      dlBtn.disabled = true;
      const origText = dlBtn.textContent;
      dlBtn.textContent = '⏳ 正在从 GitHub 下载并校验解压…';
      if (msgEl) {
        msgEl.textContent = `⏳ 正在下载官方扩展表情包「${pack.name}」（约 ${formatOfficialPackBytes(pack.archiveBytes) || '数 MB'}，受系统代理自动加速），请稍候…`;
        msgEl.className = 'meta';
      }
      try {
        const r = await api('/api/stickers/official-packs/install', 'POST', { packId: pack.id });
        if (r?.ok) {
          if (msgEl) {
            msgEl.textContent = `✅ 已安装「${r.name || pack.name}」共 ${r.installedCount} 张表情（含精修情绪标签），已存入独立数据目录永久保留！`;
            msgEl.className = 'meta ok';
          }
          showConsoleToast(`🎉 已安装「${r.name || pack.name}」（${r.installedCount} 张）`);
          if (Array.isArray(r.packs)) renderOfficialStickerPacks({ packs: r.packs });
          else void loadOfficialStickerPacks();
          await loadStickerManager({ page: 1 });
        } else {
          if (msgEl) {
            msgEl.textContent = `❌ 安装「${pack.name}」失败：${r?.error || '未知错误'}`;
            msgEl.className = 'meta err';
          }
          showConsoleToast('❌ ' + (r?.error || '下载安装失败'));
          dlBtn.disabled = false;
          dlBtn.textContent = origText;
        }
      } catch (err) {
        if (msgEl) {
          msgEl.textContent = `❌ 安装「${pack.name}」失败：${err?.message ?? err}`;
          msgEl.className = 'meta err';
        }
        showConsoleToast('❌ ' + (err?.message ?? err));
        dlBtn.disabled = false;
        dlBtn.textContent = origText;
      }
    });
    actions.appendChild(dlBtn);

    if (pack.installed) {
      const filterBtn = document.createElement('button');
      filterBtn.type = 'button';
      filterBtn.className = 'small';
      filterBtn.textContent = '🔍 查看此包表情';
      filterBtn.addEventListener('click', () => {
        const packSel = document.getElementById('stickerFilterPack');
        const srcSel = document.getElementById('stickerFilterSource');
        if (srcSel) srcSel.value = 'all';
        if (packSel && [...packSel.options].some((o) => o.value === pack.id)) {
          packSel.value = pack.id;
        }
        void loadStickerManager({ page: 1 });
      });
      actions.appendChild(filterBtn);

      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'small is-subtle-danger';
      rmBtn.disabled = isBusy;
      rmBtn.textContent = '卸载扩展包';
      rmBtn.addEventListener('click', async () => {
        if (!(await uiConfirm(`确定从本地独立数据目录卸载扩展表情包「${pack.name} (${pack.installedCount} 张)」吗？卸载后随时可重新一键下载。`))) return;
        rmBtn.disabled = true;
        const msgEl = document.getElementById('officialStickerPacksMsg');
        try {
          const r = await api('/api/stickers/official-packs/uninstall', 'POST', { packId: pack.id });
          if (r?.ok) {
            const packSel = document.getElementById('stickerFilterPack');
            if (packSel && packSel.value === pack.id) packSel.value = 'all';
            if (msgEl) {
              msgEl.textContent = `🗑 已卸载「${pack.name}」，释放本地空间 ${formatOfficialPackBytes(r.freedBytes) || '0 B'}`;
              msgEl.className = 'meta ok';
            }
            showConsoleToast(`🗑 已卸载扩展包「${pack.name}」`);
            if (Array.isArray(r.packs)) renderOfficialStickerPacks({ packs: r.packs });
            else void loadOfficialStickerPacks();
            await loadStickerManager({ page: 1 });
          } else {
            if (msgEl) {
              msgEl.textContent = '❌ ' + (r?.error || '卸载失败');
              msgEl.className = 'meta err';
            }
            showConsoleToast('❌ ' + (r?.error || '卸载失败'));
          }
        } finally {
          rmBtn.disabled = false;
        }
      });
      actions.appendChild(rmBtn);
    }

    card.append(top, desc, metaLine, actions);
    grid.appendChild(card);
  }
}

async function loadOfficialStickerPacks({ refreshRemote = false } = {}) {
  const grid = document.getElementById('officialStickerPacksGrid');
  if (!grid) return;
  const seq = ++officialPacksReqSeq;
  try {
    const qs = refreshRemote ? '?refresh=1' : '';
    const r = await api(`/api/stickers/official-packs${qs}`);
    if (seq !== officialPacksReqSeq || !r?.ok) return;
    renderOfficialStickerPacks(r);
  } catch (err) {
    if (seq === officialPacksReqSeq) {
      grid.innerHTML = `<div class="meta err">读取官方表情包商店失败：${esc(err?.message ?? err)}</div>`;
    }
  }
}

document.getElementById('officialPacksRefreshBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  try {
    await loadOfficialStickerPacks({ refreshRemote: true });
    showConsoleToast('📦 已刷新官方扩展表情包商店目录');
  } finally {
    this.disabled = false;
  }
});

async function loadStickerManager({ page } = {}) {
  const grid = document.getElementById('stickerManageGrid');
  if (!grid) return;
  void loadOfficialStickerPacks({ refreshRemote: false });
  if (typeof page === 'number' && page >= 1) stickerMgrPage = page;
  const seq = ++stickerMgrReqSeq;
  const q = new URLSearchParams({
    source: document.getElementById('stickerFilterSource')?.value || 'all',
    pack: document.getElementById('stickerFilterPack')?.value || 'all',
    status: document.getElementById('stickerFilterStatus')?.value || 'all',
    query: (document.getElementById('stickerFilterQuery')?.value || '').trim(),
    page: String(stickerMgrPage),
    pageSize: '36',
  });
  try {
    const r = await api(`/api/stickers/manage?${q.toString()}`);
    if (seq !== stickerMgrReqSeq || !r?.ok) return;
    stickerMgrLastData = r;
    stickerMgrPage = r.page || 1;
    renderStickerPackChips(r);
    renderStickerManageGrid(r);
  } catch (err) {
    if (seq === stickerMgrReqSeq) {
      grid.innerHTML = `<div class="meta err">加载表情库失败：${esc(err?.message ?? err)}</div>`;
    }
  }
}

document.getElementById('stickerManageRefreshBtn')?.addEventListener('click', () => void loadStickerManager());
for (const id of ['stickerFilterSource', 'stickerFilterPack', 'stickerFilterStatus']) {
  document.getElementById(id)?.addEventListener('change', () => void loadStickerManager({ page: 1 }));
}
document.getElementById('stickerFilterQuery')?.addEventListener('input', () => {
  if (stickerMgrQueryTimer) clearTimeout(stickerMgrQueryTimer);
  stickerMgrQueryTimer = setTimeout(() => void loadStickerManager({ page: 1 }), 220);
});
document.getElementById('stickerSelectAllBtn')?.addEventListener('click', () => {
  for (const item of stickerMgrLastData?.items || []) stickerMgrSelectedIds.add(item.id);
  if (stickerMgrLastData) renderStickerManageGrid(stickerMgrLastData);
});
document.getElementById('stickerClearSelBtn')?.addEventListener('click', () => {
  stickerMgrSelectedIds.clear();
  if (stickerMgrLastData) renderStickerManageGrid(stickerMgrLastData);
});

async function runStickerBatchManage(action, extra = {}) {
  const ids = [...stickerMgrSelectedIds];
  if (!ids.length) {
    showConsoleToast('请先勾选至少一张表情');
    return;
  }
  const r = await api('/api/stickers/batch-action', 'POST', { action, ids, ...extra });
  if (r?.ok) {
    if (action === 'delete') stickerMgrSelectedIds.clear();
    showConsoleToast(`✅ 批量操作完成，共处理 ${r.changedCount || ids.length} 张`);
    await loadStickerManager();
  } else {
    showConsoleToast('❌ ' + (r?.error || '批量操作失败'));
  }
}

document.getElementById('stickerBatchEnableBtn')?.addEventListener('click', () => void runStickerBatchManage('enable'));
document.getElementById('stickerBatchDisableBtn')?.addEventListener('click', () => void runStickerBatchManage('disable'));
document.getElementById('stickerBatchPackBtn')?.addEventListener('click', async () => {
  if (!stickerMgrSelectedIds.size) { showConsoleToast('请先勾选至少一张表情'); return; }
  const pack = await uiPrompt('请输入目标分组名称（例如 custom / meme / favorite）：', 'custom');
  if (pack && pack.trim()) void runStickerBatchManage('setPack', { pack: pack.trim() });
});
document.getElementById('stickerBatchDeleteBtn')?.addEventListener('click', async () => {
  if (!stickerMgrSelectedIds.size) { showConsoleToast('请先勾选至少一张表情'); return; }
  if (!(await uiConfirm(`确定批量处理已勾选的 ${stickerMgrSelectedIds.size} 张表情吗？用户导入/QQ 收藏将移除，内置表情将自动转为持久化禁用。`))) return;
  void runStickerBatchManage('delete');
});

document.getElementById('stickerEditCancelBtn')?.addEventListener('click', closeStickerEditModal);
document.getElementById('stickerEditModalOverlay')?.addEventListener('click', (ev) => {
  if (ev.target === ev.currentTarget) closeStickerEditModal();
});
document.getElementById('stickerEditSaveBtn')?.addEventListener('click', async function () {
  const overlay = document.getElementById('stickerEditModalOverlay');
  const id = overlay?.dataset?.editId;
  if (!id) return;
  this.disabled = true;
  try {
    const patch = {
      id,
      disabled: !(document.getElementById('stickerEditEnabled')?.checked !== false),
    };
    const packVal = document.getElementById('stickerEditPack')?.value?.trim() ?? '';
    const descVal = document.getElementById('stickerEditDesc')?.value ?? '';
    const localNoteVal = document.getElementById('stickerEditLocalNote')?.value ?? '';
    const tagsVal = document.getElementById('stickerEditTags')?.value ?? '';
    const usageVal = document.getElementById('stickerEditUsage')?.value ?? '';
    if (packVal && packVal !== (overlay.dataset.origPack ?? '')) patch.pack = packVal;
    if (descVal !== (overlay.dataset.origDesc ?? '')) patch.desc = descVal;
    if (localNoteVal !== (overlay.dataset.origLocalNote ?? '')) patch.localNote = localNoteVal;
    if (tagsVal !== (overlay.dataset.origTags ?? '')) patch.tags = tagsVal;
    if (usageVal !== (overlay.dataset.origUsage ?? '')) patch.usage = usageVal;
    const r = await api('/api/stickers/update', 'POST', patch);
    if (r?.ok) {
      closeStickerEditModal();
      showConsoleToast('✅ 表情信息已更新');
      await loadStickerManager();
    } else {
      showConsoleToast('❌ ' + (r?.error || '保存失败'));
    }
  } finally {
    this.disabled = false;
  }
});
document.getElementById('stickerEditResetBtn')?.addEventListener('click', async function () {
  const overlay = document.getElementById('stickerEditModalOverlay');
  const id = overlay?.dataset?.editId;
  if (!id) return;
  this.disabled = true;
  try {
    const r = await api('/api/stickers/update', 'POST', { id, resetBuiltin: true });
    if (r?.ok) {
      closeStickerEditModal();
      showConsoleToast('↩ 已恢复该内置表情默认设定并启用');
      await loadStickerManager();
    } else {
      showConsoleToast('❌ ' + (r?.error || '恢复失败'));
    }
  } finally {
    this.disabled = false;
  }
});

// ── 颜文字发送开关与频率设置 ──────────────────────────────────────────────
function syncKaomojiProbUi(rawVal) {
  const enabled = document.getElementById('kaomojiEnabled')?.checked === true;
  const n = Number(rawVal);
  const prob = Number.isFinite(n) ? Math.min(1, Math.max(0, Math.round(n * 100) / 100)) : 0.3;
  const slider = document.getElementById('kaomojiProbSlider');
  const numInput = document.getElementById('kaomojiSendProb');
  const hint = document.getElementById('kaomojiProbHint');
  if (slider) {
    slider.value = String(Math.round(prob * 100));
    slider.disabled = !enabled;
  }
  if (numInput) {
    numInput.value = String(prob);
    numInput.disabled = !enabled;
  }
  if (hint) {
    hint.textContent = enabled ? `${Math.round(prob * 100)}%` : '已关闭 (0%)';
    hint.className = enabled ? 'pill g' : 'pill';
  }
}

async function loadKaomojiConfig() {
  const chk = document.getElementById('kaomojiEnabled');
  if (!chk) return;
  try {
    const r = await api('/api/socialV2/config');
    const km = r?.config?.kaomoji || {};
    chk.checked = km.enabled === true;
    syncKaomojiProbUi(km.sendProbability !== undefined ? km.sendProbability : 0.3);
  } catch {}
}

async function saveKaomojiConfig(btnEl = null) {
  const msgEl = document.getElementById('kaomojiSaveMsg');
  if (btnEl) btnEl.disabled = true;
  if (msgEl) { msgEl.textContent = '保存中…'; msgEl.className = 'meta'; }
  try {
    const enabled = document.getElementById('kaomojiEnabled')?.checked === true;
    const rawProb = Number(document.getElementById('kaomojiSendProb')?.value);
    const sendProbability = Number.isFinite(rawProb)
      ? Math.min(1, Math.max(0, Math.round(rawProb * 100) / 100))
      : 0.3;
    const r = await api('/api/socialV2/config', 'POST', {
      kaomoji: { enabled, sendProbability },
    });
    if (r?.ok) {
      const saved = r.config?.kaomoji || { enabled, sendProbability };
      const chk = document.getElementById('kaomojiEnabled');
      if (chk) chk.checked = saved.enabled === true;
      syncKaomojiProbUi(saved.sendProbability ?? sendProbability);
      if (msgEl) {
        msgEl.textContent = saved.enabled === true
          ? `✅ 已保存（开启 · 频率 ${Math.round((saved.sendProbability ?? sendProbability) * 100)}%）`
          : '✅ 已保存（已关闭颜文字）';
        msgEl.className = 'meta ok';
      }
      showConsoleToast('✨ 颜文字设置已保存并热生效');
    } else if (msgEl) {
      msgEl.textContent = '❌ ' + (r?.error || '保存失败');
      msgEl.className = 'meta err';
    }
  } catch (err) {
    if (msgEl) {
      msgEl.textContent = '❌ ' + (err?.message ?? err);
      msgEl.className = 'meta err';
    }
  } finally {
    if (btnEl) btnEl.disabled = false;
  }
}

document.getElementById('kaomojiEnabled')?.addEventListener('change', () => {
  syncKaomojiProbUi(document.getElementById('kaomojiSendProb')?.value);
});
document.getElementById('kaomojiProbSlider')?.addEventListener('input', function () {
  const prob = Math.min(1, Math.max(0, Number(this.value) / 100));
  syncKaomojiProbUi(prob);
});
document.getElementById('kaomojiSendProb')?.addEventListener('input', function () {
  syncKaomojiProbUi(this.value);
});
document.getElementById('kaomojiSaveBtn')?.addEventListener('click', function () {
  void saveKaomojiConfig(this);
});

// ── AGY 生图工作室：四分类参考库、主角自设图与工作室设置 ───────────────────────

function buildRefImageSrc(id) {
  const sidecarObj = typeof window !== 'undefined' ? (window.__CAT_SIDECAR__ || null) : null;
  const token = (sidecarObj && sidecarObj.consoleToken)
    || (typeof safeStorageGet === 'function' ? safeStorageGet('consoleToken') : '')
    || '';
  const q = new URLSearchParams({ id: String(id || '') });
  if (token) q.set('token', token);
  return `/api/ref-images/image?${q.toString()}`;
}

function attachRefImageThumb(imgEl, id) {
  if (!imgEl || !id) return;
  imgEl.dataset.refId = String(id);
  const cached = refImageDataUrlCache.get(id);
  if (cached) {
    imgEl.src = cached;
    return;
  }
  const loadViaApi = () => {
    if (imgEl.dataset.fallbackTried === '1') return;
    imgEl.dataset.fallbackTried = '1';
    let task = refImageInflightMap.get(id);
    if (!task) {
      task = fetchChunkedImageDataUrl(`/api/ref-images/image?id=${encodeURIComponent(id)}&format=json`)
        .finally(() => { refImageInflightMap.delete(id); });
      refImageInflightMap.set(id, task);
    }
    void task.then((r) => {
      if (r?.ok && r.dataUrl) {
        if (refImageDataUrlCache.size >= 120) {
          const oldestKey = refImageDataUrlCache.keys().next().value;
          if (oldestKey !== undefined) refImageDataUrlCache.delete(oldestKey);
        }
        refImageDataUrlCache.set(id, r.dataUrl);
        if (imgEl.dataset.refId === String(id)) {
          imgEl.src = r.dataUrl;
        }
      }
    }).catch(() => {});
  };
  if (window.__CAT_MCP_APP__) {
    loadViaApi();
    return;
  }
  imgEl.addEventListener('error', loadViaApi, { once: true });
  imgEl.src = buildRefImageSrc(id);
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('读取文件失败'));
    reader.readAsDataURL(file);
  });
}

function syncRefCatTabUi() {
  document.querySelectorAll('#refImageCatTabs [data-ref-cat]').forEach((btn) => {
    const on = btn.dataset.refCat === refImageCurrentFilterCat;
    btn.classList.toggle('primary', on);
  });
}

function renderRefImages(items, stats = {}) {
  const grid = document.getElementById('refImageGrid');
  const statsEl = document.getElementById('refImageStats');
  const allItems = Array.isArray(items) ? items : [];
  refImageLastPayload = { items: allItems, total: stats.total ?? allItems.length, enabledCount: stats.enabledCount ?? 0 };
  const selfItem = allItems.find((x) => x.isSelf === true);
  if (statsEl) {
    const total = Number(stats.total ?? allItems.length) || 0;
    const enabledCount = Number(stats.enabledCount ?? 0) || 0;
    statsEl.textContent = `共 ${total} 张 · 已启用 ${enabledCount}${selfItem ? ` · ⭐ 主角：${selfItem.name}` : ' · 主角：默认内置形象'}`;
  }
  syncRefCatTabUi();
  if (!grid) return;
  const list = refImageCurrentFilterCat === 'all'
    ? allItems
    : allItems.filter((x) => (x.category || 'character') === refImageCurrentFilterCat);
  if (!list.length) {
    grid.innerHTML = `<div class="meta" style="grid-column:1/-1;padding:10px 0">${allItems.length ? '当前分类下暂无参考图' : '暂无本地画图参考图，在上方选图并填写触发标签即可启用自动参考。'}</div>`;
    return;
  }
  grid.replaceChildren();
  for (const item of list) {
    const card = document.createElement('div');
    const isOff = item.enabled === false || item.missing === true;
    const isSelf = item.isSelf === true;
    card.style.cssText = `display:flex;flex-direction:column;gap:6px;padding:10px;border-radius:10px;border:1px solid ${isSelf ? 'var(--accent, #60a5fa)' : 'var(--border-subtle)'};background:var(--surface);opacity:${isOff ? '0.62' : '1'}`;

    const head = document.createElement('div');
    head.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:6px';
    const nameEl = document.createElement('strong');
    nameEl.style.cssText = 'font-size:12.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
    nameEl.title = item.name || item.id;
    nameEl.textContent = item.name || item.id;
    const badgeWrap = document.createElement('div');
    badgeWrap.style.cssText = 'display:inline-flex;gap:4px;align-items:center;flex-shrink:0';
    if (isSelf) {
      const selfBadge = document.createElement('span');
      selfBadge.className = 'pill b';
      selfBadge.style.fontSize = '10.5px';
      selfBadge.textContent = '⭐ 本人';
      badgeWrap.appendChild(selfBadge);
    }
    const badge = document.createElement('span');
    badge.className = `pill ${item.missing ? 'r' : (item.enabled !== false ? 'g' : '')}`;
    badge.style.fontSize = '10.5px';
    badge.textContent = item.missing ? '缺失' : (item.enabled !== false ? '启用' : '停用');
    badgeWrap.appendChild(badge);
    head.append(nameEl, badgeWrap);

    const catLine = document.createElement('div');
    catLine.className = 'meta';
    catLine.style.fontSize = '11px';
    catLine.textContent = REF_CAT_LABEL_MAP[item.category || 'character'] || '🧑 人物';

    const imgBox = document.createElement('div');
    imgBox.style.cssText = 'height:96px;display:flex;align-items:center;justify-content:center;background:var(--surface-sunken);border-radius:8px;overflow:hidden';
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.alt = item.name || item.id;
    img.style.cssText = 'max-width:100%;max-height:92px;object-fit:contain';
    attachRefImageThumb(img, item.id);
    imgBox.appendChild(img);

    const tagsEl = document.createElement('div');
    tagsEl.className = 'meta';
    tagsEl.style.cssText = 'font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
    const tagsStr = Array.isArray(item.tags) && item.tags.length ? item.tags.join(', ') : '未设触发标签';
    tagsEl.title = `标签：${tagsStr}`;
    tagsEl.textContent = `🏷️ ${tagsStr}`;

    const noteEl = document.createElement('div');
    noteEl.className = 'meta';
    noteEl.style.cssText = 'font-size:11px;min-height:16px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
    noteEl.title = item.note || '';
    noteEl.textContent = item.note ? `📝 ${item.note}` : `ID: ${item.id} · ${Math.max(1, Math.round((Number(item.bytes) || 0) / 1024))}KB`;

    const ops = document.createElement('div');
    ops.className = 'row';
    ops.style.cssText = 'gap:4px;margin-top:auto;flex-wrap:wrap';

    if ((item.category || 'character') === 'character' && !isSelf && !item.missing) {
      const selfBtn = document.createElement('button');
      selfBtn.type = 'button';
      selfBtn.className = 'small';
      selfBtn.textContent = '⭐ 设为主角';
      selfBtn.title = '设为猫猫本人主设图，看图秒认与自拍均使用此图';
      selfBtn.addEventListener('click', async () => {
        selfBtn.disabled = true;
        try {
          const r = await api('/api/ref-images/set-self', 'POST', { id: item.id });
          if (r?.ok) {
            showConsoleToast(`⭐ 已将「${item.name}」设为猫猫本人主设图`);
            void loadRefImages();
          } else {
            showConsoleToast('❌ ' + (r?.error || '设置失败'));
          }
        } finally {
          selfBtn.disabled = false;
        }
      });
      ops.appendChild(selfBtn);
    }

    if ((item.category || 'character') !== 'outfit' && !item.missing) {
      const outfitBtn = document.createElement('button');
      outfitBtn.type = 'button';
      outfitBtn.className = 'small';
      outfitBtn.textContent = '👗 扒衣';
      outfitBtn.title = '从这张图中剥离人物与背景，单独提取纯白底服饰参考图';
      outfitBtn.addEventListener('click', () => {
        refOutfitSourceRefId = item.id;
        refOutfitPendingDataUrl = '';
        refOutfitPendingFileName = '';
        const srcEl = document.getElementById('refOutfitSourceLabel');
        const clrBtn = document.getElementById('refOutfitClearSourceBtn');
        const nameEl = document.getElementById('refOutfitName');
        const tagsEl = document.getElementById('refOutfitTags');
        const detailsEl = document.getElementById('refOutfitExtractDetails');
        if (srcEl) srcEl.textContent = `📚 库内原图：${item.name || item.id}`;
        if (clrBtn) clrBtn.hidden = false;
        if (nameEl && !nameEl.value.trim()) nameEl.value = `${item.name || '同款'}·套装`;
        if (tagsEl && !tagsEl.value.trim()) tagsEl.value = Array.isArray(item.tags) && item.tags.length ? item.tags.slice(0, 3).join(', ') : '';
        if (detailsEl) {
          detailsEl.open = true;
          detailsEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      });
      ops.appendChild(outfitBtn);
    }

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'small';
    toggleBtn.textContent = item.enabled !== false ? '⏸ 停用' : '▶ 启用';
    toggleBtn.addEventListener('click', async () => {
      toggleBtn.disabled = true;
      try {
        const r = await api('/api/ref-images/update', 'POST', { id: item.id, enabled: item.enabled === false });
        if (r?.ok) void loadRefImages();
        else showConsoleToast('❌ ' + (r?.error || '操作失败'));
      } finally {
        toggleBtn.disabled = false;
      }
    });

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'small';
    editBtn.textContent = '✎ 改标签';
    editBtn.addEventListener('click', async () => {
      const nextTags = await uiPrompt(`修改「${item.name}」的触发标签（逗号或空格分隔）：`, Array.isArray(item.tags) ? item.tags.join(', ') : '');
      if (nextTags === null) return;
      const nextNote = await uiPrompt(`修改「${item.name}」的参考说明（可留空）：`, item.note || '');
      if (nextNote === null) return;
      const r = await api('/api/ref-images/update', 'POST', { id: item.id, tags: nextTags, note: nextNote });
      if (r?.ok) {
        showConsoleToast('✅ 参考图信息已更新');
        void loadRefImages();
      } else {
        showConsoleToast('❌ ' + (r?.error || '更新失败'));
      }
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'small is-subtle-danger';
    delBtn.textContent = '删除';
    delBtn.title = '删除此参考图';
    delBtn.addEventListener('click', async () => {
      if (!(await uiConfirm(`确定删除画图参考图「${item.name || item.id}」吗？`))) return;
      delBtn.disabled = true;
      try {
        const r = await api('/api/ref-images/delete', 'POST', { id: item.id });
        if (r?.ok) {
          refImageDataUrlCache.delete(item.id);
          showConsoleToast('🗑 已删除参考图');
          void loadRefImages();
        } else {
          showConsoleToast('❌ ' + (r?.error || '删除失败'));
        }
      } finally {
        delBtn.disabled = false;
      }
    });

    ops.append(toggleBtn, editBtn, delBtn);
    card.append(head, catLine, imgBox, tagsEl, noteEl, ops);
    grid.appendChild(card);
  }
}

function syncStudioProviderUi() {
  const prov = document.getElementById('studioProvider')?.value || 'agy-native';
  const row = document.getElementById('studioOpenAiFields');
  if (row) row.hidden = prov !== 'openai-compat';
  const comfyBox = document.getElementById('studioComfyUiFields');
  if (comfyBox) comfyBox.hidden = prov !== 'comfyui';
}

async function loadAgyStudioConfig() {
  const autoSelfEl = document.getElementById('studioAutoSelfRef');
  if (!autoSelfEl) return;
  try {
    const r = await api('/api/ref-images/studio-config');
    if (!r?.ok || !r.config) return;
    const c = r.config;
    autoSelfEl.checked = c.autoSelfRefInImages !== false;
    const provEl = document.getElementById('studioProvider');
    if (provEl) provEl.value = c.provider || 'agy-native';
    syncStudioProviderUi();
    const stratEl = document.getElementById('studioProactiveStrategy');
    if (stratEl) stratEl.value = c.proactiveStrategy || 'on_request';
    const baseEl = document.getElementById('studioApiBaseUrl');
    if (baseEl) baseEl.value = c.apiBaseUrl || '';
    const modelEl = document.getElementById('studioModel');
    if (modelEl) modelEl.value = c.model || 'gpt-image-1';
    const keyEl = document.getElementById('studioApiKey');
    if (keyEl) {
      keyEl.value = '';
      keyEl.placeholder = c.hasApiKey ? '已配置密钥（留空保持不变）' : '输入 OpenAI 兼容接口密钥…';
    }
    const comfyUrlEl = document.getElementById('studioComfyBaseUrl');
    if (comfyUrlEl) comfyUrlEl.value = c.comfyuiBaseUrl || 'http://127.0.0.1:8188';
    const comfyCkptEl = document.getElementById('studioComfyCheckpoint');
    if (comfyCkptEl) comfyCkptEl.value = c.comfyuiCheckpoint || '';
    const comfyStepsEl = document.getElementById('studioComfySteps');
    if (comfyStepsEl) comfyStepsEl.value = String(c.comfyuiSteps ?? 20);
    const comfyCfgEl = document.getElementById('studioComfyCfg');
    if (comfyCfgEl) comfyCfgEl.value = String(c.comfyuiCfg ?? 7);
    const comfyNegEl = document.getElementById('studioComfyNegPrompt');
    if (comfyNegEl) comfyNegEl.value = c.comfyuiNegativePrompt ?? '';
    const comfyWfEl = document.getElementById('studioComfyWorkflowJson');
    if (comfyWfEl) comfyWfEl.value = c.comfyuiWorkflowJson || '';
  } catch {}
}

document.getElementById('studioProvider')?.addEventListener('change', syncStudioProviderUi);
document.getElementById('studioOpenAiModelSelect')?.addEventListener('change', function () {
  const val = String(this.value || '').trim();
  const modelEl = document.getElementById('studioModel');
  if (val && modelEl) modelEl.value = val;
});
document.getElementById('studioOpenAiModelsBtn')?.addEventListener('click', async function () {
  const msgEl = document.getElementById('studioOpenAiModelsMsg');
  const selEl = document.getElementById('studioOpenAiModelSelect');
  const dlEl = document.getElementById('studioOpenAiModelsList');
  const modelEl = document.getElementById('studioModel');
  const apiBaseUrl = document.getElementById('studioApiBaseUrl')?.value?.trim() || '';
  const keyInput = document.getElementById('studioApiKey')?.value?.trim() || '';
  this.disabled = true;
  if (msgEl) { msgEl.textContent = '读取模型列表…'; msgEl.className = 'meta'; }
  try {
    const payload = { apiBaseUrl };
    if (keyInput) payload.apiKey = keyInput;
    const r = await api('/api/ref-images/openai-models', 'POST', payload);
    if (!r?.ok) {
      if (msgEl) { msgEl.textContent = '❌ ' + (r?.error || '读取失败'); msgEl.className = 'meta err'; }
      return;
    }
    const models = Array.isArray(r.models) ? r.models : [];
    if (dlEl && models.length > 0) {
      dlEl.replaceChildren(...models.map((m) => {
        const opt = document.createElement('option');
        opt.value = m.id;
        return opt;
      }));
    }
    if (selEl) {
      if (models.length > 0) {
        const ph = document.createElement('option');
        ph.value = '';
        ph.textContent = `选择模型（共 ${models.length} 个）…`;
        const opts = models.map((m) => {
          const opt = document.createElement('option');
          opt.value = m.id;
          opt.textContent = m.isImage ? `🎨 ${m.id}` : m.id;
          return opt;
        });
        selEl.replaceChildren(ph, ...opts);
        const curModel = modelEl?.value?.trim() || '';
        if (curModel && models.some((m) => m.id === curModel)) {
          selEl.value = curModel;
        }
        selEl.hidden = false;
      } else {
        selEl.hidden = true;
      }
    }
    if (msgEl) {
      msgEl.textContent = models.length > 0
        ? `✅ 已读取 ${models.length} 个模型${r.imageCount ? `（含 ${r.imageCount} 个生图模型）` : ''}`
        : '⚠️ 接口返回空模型列表，请手动填写';
      msgEl.className = models.length > 0 ? 'meta ok' : 'meta';
    }
  } catch (err) {
    if (msgEl) { msgEl.textContent = '❌ ' + (err?.message ?? err); msgEl.className = 'meta err'; }
  } finally {
    this.disabled = false;
  }
});
document.getElementById('studioComfyTestBtn')?.addEventListener('click', async function () {
  const msgEl = document.getElementById('studioComfyTestMsg');
  const dl = document.getElementById('studioComfyCheckpointsList');
  const baseUrl = document.getElementById('studioComfyBaseUrl')?.value?.trim() || 'http://127.0.0.1:8188';
  this.disabled = true;
  if (msgEl) { msgEl.textContent = '探测本机 ComfyUI 中…'; msgEl.className = 'meta'; }
  try {
    const r = await api('/api/ref-images/comfyui-test', 'POST', { comfyuiBaseUrl: baseUrl });
    if (!r?.ok) {
      if (msgEl) { msgEl.textContent = '❌ ' + (r?.error || '连接失败'); msgEl.className = 'meta err'; }
      return;
    }
    const ckpts = Array.isArray(r.checkpoints) ? r.checkpoints : [];
    if (dl) {
      dl.replaceChildren(...ckpts.map((name) => {
        const opt = document.createElement('option');
        opt.value = name;
        return opt;
      }));
    }
    const verTxt = r.version ? `v${r.version}` : '在线';
    if (msgEl) {
      msgEl.textContent = `✅ 已连接（${verTxt} · 找到 ${ckpts.length} 个模型${ckpts[0] ? `，默认将用 ${ckpts[0]}` : ''}）`;
      msgEl.className = 'meta ok';
    }
  } catch (err) {
    if (msgEl) { msgEl.textContent = '❌ ' + (err?.message ?? err); msgEl.className = 'meta err'; }
  } finally {
    this.disabled = false;
  }
});

async function loadRefImages() {
  const grid = document.getElementById('refImageGrid');
  if (!grid) return;
  void loadAgyStudioConfig();
  try {
    const r = await api('/api/ref-images');
    if (r?.ok) {
      renderRefImages(r.items, { total: r.total, enabledCount: r.enabledCount });
    } else {
      grid.innerHTML = `<div class="meta err">加载参考图失败：${esc(r?.error || '未知错误')}</div>`;
    }
  } catch (err) {
    grid.innerHTML = `<div class="meta err">加载参考图失败：${esc(err?.message ?? err)}</div>`;
  }
}

document.getElementById('refImageCatTabs')?.addEventListener('click', (ev) => {
  const btn = ev.target?.closest?.('[data-ref-cat]');
  if (!btn) return;
  refImageCurrentFilterCat = btn.dataset.refCat || 'all';
  renderRefImages(refImageLastPayload.items, refImageLastPayload);
});
document.getElementById('refImageResetSelfBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  try {
    const r = await api('/api/ref-images/set-self', 'POST', { id: '' });
    if (r?.ok) {
      showConsoleToast('✅ 已恢复插件内置默认猫猫形象');
      await loadRefImages();
    } else {
      showConsoleToast('❌ ' + (r?.error || '恢复失败'));
    }
  } finally {
    this.disabled = false;
  }
});
document.getElementById('studioSaveCfgBtn')?.addEventListener('click', async function () {
  const msgEl = document.getElementById('studioCfgMsg');
  this.disabled = true;
  if (msgEl) { msgEl.textContent = '保存中…'; msgEl.className = 'meta'; }
  try {
    const body = {
      autoSelfRefInImages: document.getElementById('studioAutoSelfRef')?.checked !== false,
      provider: document.getElementById('studioProvider')?.value || 'agy-native',
      proactiveStrategy: document.getElementById('studioProactiveStrategy')?.value || 'on_request',
      apiBaseUrl: document.getElementById('studioApiBaseUrl')?.value?.trim() || '',
      model: document.getElementById('studioModel')?.value?.trim() || 'gpt-image-1',
      comfyuiBaseUrl: document.getElementById('studioComfyBaseUrl')?.value?.trim() || 'http://127.0.0.1:8188',
      comfyuiCheckpoint: document.getElementById('studioComfyCheckpoint')?.value?.trim() || '',
      comfyuiSteps: Number(document.getElementById('studioComfySteps')?.value || 20),
      comfyuiCfg: Number(document.getElementById('studioComfyCfg')?.value || 7),
      comfyuiNegativePrompt: document.getElementById('studioComfyNegPrompt')?.value?.trim() ?? '',
      comfyuiWorkflowJson: document.getElementById('studioComfyWorkflowJson')?.value?.trim() || '',
    };
    const keyInput = document.getElementById('studioApiKey')?.value?.trim() || '';
    if (keyInput) body.apiKey = keyInput;
    const r = await api('/api/ref-images/studio-config', 'POST', body);
    if (r?.ok) {
      if (msgEl) { msgEl.textContent = '✅ 工作室设置已保存并生效'; msgEl.className = 'meta ok'; }
      showConsoleToast('✅ AGY 生图工作室设置已保存');
      await loadAgyStudioConfig();
    } else if (msgEl) {
      msgEl.textContent = '❌ ' + (r?.error || '保存失败');
      msgEl.className = 'meta err';
    }
  } finally {
    this.disabled = false;
  }
});

document.getElementById('refImageRefreshBtn')?.addEventListener('click', () => void loadRefImages());
document.getElementById('refImagePickBtn')?.addEventListener('click', () => {
  document.getElementById('refImageFileInput')?.click();
});
document.getElementById('refImageFileInput')?.addEventListener('change', async (ev) => {
  const file = ev.target?.files?.[0];
  if (!file) return;
  const msgEl = document.getElementById('refImageMsg');
  const pickedEl = document.getElementById('refImagePickedName');
  try {
    if (file.size > 8 * 1024 * 1024) {
      if (msgEl) { msgEl.textContent = '❌ 单张参考图不能超过 8MB'; msgEl.className = 'meta err'; }
      return;
    }
    refImagePendingDataUrl = await readFileAsDataUrl(file);
    refImagePendingFileName = file.name || 'ref.png';
    if (pickedEl) pickedEl.textContent = `${refImagePendingFileName} (${Math.max(1, Math.round(file.size / 1024))}KB)`;
    const nameInput = document.getElementById('refImageName');
    if (nameInput && !nameInput.value.trim()) {
      nameInput.value = refImagePendingFileName.replace(/\.[^.]+$/, '').slice(0, 40);
    }
    if (msgEl) { msgEl.textContent = ''; msgEl.className = 'meta'; }
  } catch (err) {
    if (msgEl) { msgEl.textContent = '❌ 读取图片失败：' + (err?.message ?? err); msgEl.className = 'meta err'; }
  }
});

document.getElementById('refImageAddBtn')?.addEventListener('click', async function () {
  const msgEl = document.getElementById('refImageMsg');
  const nameEl = document.getElementById('refImageName');
  const tagsEl = document.getElementById('refImageTags');
  const noteEl = document.getElementById('refImageNote');
  const catEl = document.getElementById('refImageCategory');
  const selfEl = document.getElementById('refImageIsSelf');
  const pickedEl = document.getElementById('refImagePickedName');
  const fileEl = document.getElementById('refImageFileInput');
  if (!refImagePendingDataUrl) {
    if (msgEl) { msgEl.textContent = '⚠ 请先点击「选择图片」选一张 PNG/JPG/WEBP 参考图'; msgEl.className = 'meta err'; }
    return;
  }
  const tags = tagsEl?.value?.trim() || '';
  const name = nameEl?.value?.trim() || '';
  if (!tags && !name) {
    if (msgEl) { msgEl.textContent = '⚠ 请至少填写名称或一个触发标签'; msgEl.className = 'meta err'; }
    return;
  }
  this.disabled = true;
  if (msgEl) { msgEl.textContent = '上传中…'; msgEl.className = 'meta'; }
  try {
    const r = await api('/api/ref-images', 'POST', {
      name,
      category: catEl?.value || 'character',
      isSelf: selfEl?.checked === true,
      tags,
      note: noteEl?.value?.trim() || '',
      dataBase64: refImagePendingDataUrl,
      fileName: refImagePendingFileName,
    });
    if (r?.ok) {
      refImagePendingDataUrl = '';
      refImagePendingFileName = '';
      if (fileEl) fileEl.value = '';
      if (pickedEl) pickedEl.textContent = '未选文件';
      if (nameEl) nameEl.value = '';
      if (tagsEl) tagsEl.value = '';
      if (noteEl) noteEl.value = '';
      if (selfEl) selfEl.checked = false;
      if (msgEl) { msgEl.textContent = `✅ 已添加参考图「${r.item?.name || ''}」`; msgEl.className = 'meta ok'; }
      showConsoleToast('🎨 已添加到 AGY 生图工作室');
      await loadRefImages();
    } else if (msgEl) {
      msgEl.textContent = '❌ ' + (r?.error || '上传失败');
      msgEl.className = 'meta err';
    }
  } catch (err) {
    if (msgEl) { msgEl.textContent = '❌ ' + (err?.message ?? err); msgEl.className = 'meta err'; }
  } finally {
    this.disabled = false;
  }
});

document.getElementById('refImageTestBtn')?.addEventListener('click', async function () {
  const input = document.getElementById('refImageTestInput')?.value?.trim() || '';
  const out = document.getElementById('refImageTestResult');
  if (!input) {
    if (out) out.textContent = '请输入测试描述词';
    return;
  }
  this.disabled = true;
  try {
    const r = await api('/api/ref-images/test-match', 'POST', { text: input });
    if (r?.ok) {
      const hits = Array.isArray(r.items) ? r.items : [];
      if (out) {
        out.textContent = hits.length
          ? '✅ 将自动参考：' + hits.map((h) => `${h.name}(${(h.matchedTags || []).join('/')})`).join('、')
          : '未命中任何已启用的参考图';
      }
    } else if (out) {
      out.textContent = '❌ ' + (r?.error || '试测失败');
    }
  } finally {
    this.disabled = false;
  }
});

function clearRefOutfitSourceSelection() {
  refOutfitSourceRefId = '';
  refOutfitPendingDataUrl = '';
  refOutfitPendingFileName = '';
  const fEl = document.getElementById('refOutfitFileInput');
  const lbl = document.getElementById('refOutfitSourceLabel');
  const clr = document.getElementById('refOutfitClearSourceBtn');
  if (fEl) fEl.value = '';
  if (lbl) lbl.textContent = '未选择源图';
  if (clr) clr.hidden = true;
}

document.getElementById('refOutfitPickBtn')?.addEventListener('click', () => {
  document.getElementById('refOutfitFileInput')?.click();
});
document.getElementById('refOutfitClearSourceBtn')?.addEventListener('click', clearRefOutfitSourceSelection);
document.getElementById('refOutfitFileInput')?.addEventListener('change', async (ev) => {
  const file = ev.target?.files?.[0];
  if (!file) return;
  const msgEl = document.getElementById('refOutfitMsg');
  const lblEl = document.getElementById('refOutfitSourceLabel');
  const clrBtn = document.getElementById('refOutfitClearSourceBtn');
  try {
    if (file.size > 10 * 1024 * 1024) {
      if (msgEl) { msgEl.textContent = '❌ 原图不能超过 10MB'; msgEl.className = 'meta err'; }
      return;
    }
    refOutfitPendingDataUrl = await readFileAsDataUrl(file);
    refOutfitPendingFileName = file.name || 'outfit-src.png';
    refOutfitSourceRefId = '';
    if (lblEl) lblEl.textContent = `${refOutfitPendingFileName} (${Math.max(1, Math.round(file.size / 1024))}KB)`;
    if (clrBtn) clrBtn.hidden = false;
    const nameEl = document.getElementById('refOutfitName');
    if (nameEl && !nameEl.value.trim()) {
      nameEl.value = `${refOutfitPendingFileName.replace(/\.[^.]+$/, '').slice(0, 32)}·套装`;
    }
    if (msgEl) { msgEl.textContent = ''; msgEl.className = 'meta'; }
  } catch (err) {
    if (msgEl) { msgEl.textContent = '❌ 读取图片失败：' + (err?.message ?? err); msgEl.className = 'meta err'; }
  }
});

document.getElementById('refOutfitExtractBtn')?.addEventListener('click', async function () {
  const msgEl = document.getElementById('refOutfitMsg');
  const wrapEl = document.getElementById('refOutfitResultWrap');
  const prevImg = document.getElementById('refOutfitPreviewImg');
  const infoEl = document.getElementById('refOutfitResultInfo');
  const saveBtn = document.getElementById('refOutfitSaveBtn');
  if (!refOutfitSourceRefId && !refOutfitPendingDataUrl) {
    if (msgEl) { msgEl.textContent = '⚠ 请先选择一张人物穿搭图，或点击下方卡片上的「👗 扒衣」'; msgEl.className = 'meta err'; }
    return;
  }
  const style = document.getElementById('refOutfitStyle')?.value || 'flatlay';
  const name = document.getElementById('refOutfitName')?.value?.trim() || '';
  const tags = document.getElementById('refOutfitTags')?.value?.trim() || '';
  const extraHint = document.getElementById('refOutfitExtraHint')?.value?.trim() || '';
  const includeAccessories = document.getElementById('refOutfitIncludeAcc')?.checked !== false;
  const autoSave = document.getElementById('refOutfitAutoSave')?.checked !== false;

  this.disabled = true;
  if (msgEl) { msgEl.textContent = '⏳ 正在剥离人物背景并生成纯白底服饰参考图…'; msgEl.className = 'meta'; }
  try {
    const r = await api('/api/ref-images/extract-outfit', 'POST', {
      ...(refOutfitSourceRefId ? { sourceRefId: refOutfitSourceRefId } : { dataBase64: refOutfitPendingDataUrl, fileName: refOutfitPendingFileName }),
      style,
      name,
      tags,
      extraHint,
      includeAccessories,
      autoSave,
      omitLargeInlinePreview: Boolean(window.__CAT_MCP_APP__ && autoSave),
    });
    if (!r?.ok) {
      if (msgEl) { msgEl.textContent = '❌ ' + (r?.error || '提取失败'); msgEl.className = 'meta err'; }
      return;
    }
    if (wrapEl) wrapEl.hidden = false;
    if (prevImg) {
      if (r.previewDataUrl) {
        prevImg.src = r.previewDataUrl;
      } else if (r.item?.id) {
        prevImg.dataset.fallbackTried = '';
        attachRefImageThumb(prevImg, r.item.id);
      }
    }
    if (r.saved) {
      refOutfitPreviewPayload = null;
      if (saveBtn) saveBtn.hidden = true;
      const savedTags = Array.isArray(r.item?.tags) ? r.item.tags.join(', ') : '';
      if (infoEl) infoEl.textContent = `✅ 已存进「👗 服饰」库：${r.item?.name || ''} · 触发标签：${savedTags || '无'} · 引擎：${r.engineLabel || ''}`;
      if (msgEl) { msgEl.textContent = `✅ 提取并入库完成（${r.engineLabel || ''}），生图时提到标签即可直接换装调用！`; msgEl.className = 'meta ok'; }
      showConsoleToast('👗 服饰提取完成并已入库');
      clearRefOutfitSourceSelection();
      await loadRefImages();
    } else {
      refOutfitPreviewPayload = {
        dataBase64: r.previewDataUrl,
        name: r.suggestedName || name || '提取服饰',
        tags: Array.isArray(r.suggestedTags) ? r.suggestedTags.join(', ') : tags,
        note: r.suggestedNote || '',
      };
      if (saveBtn) saveBtn.hidden = false;
      if (infoEl) infoEl.textContent = `已生成纯白底服饰预览（引擎：${r.engineLabel || ''}），确认无误可点右侧按钮存进「👗 服饰」库。`;
      if (msgEl) { msgEl.textContent = '✅ 预览已生成，可检查效果后点击保存入库'; msgEl.className = 'meta ok'; }
    }
  } catch (err) {
    if (msgEl) { msgEl.textContent = '❌ ' + (err?.message ?? err); msgEl.className = 'meta err'; }
  } finally {
    this.disabled = false;
  }
});

document.getElementById('refOutfitSaveBtn')?.addEventListener('click', async function () {
  if (!refOutfitPreviewPayload?.dataBase64) return;
  const msgEl = document.getElementById('refOutfitMsg');
  const infoEl = document.getElementById('refOutfitResultInfo');
  const name = document.getElementById('refOutfitName')?.value?.trim() || refOutfitPreviewPayload.name;
  const tags = document.getElementById('refOutfitTags')?.value?.trim() || refOutfitPreviewPayload.tags;
  this.disabled = true;
  try {
    const r = await api('/api/ref-images', 'POST', {
      name,
      category: 'outfit',
      isSelf: false,
      tags,
      note: refOutfitPreviewPayload.note,
      dataBase64: refOutfitPreviewPayload.dataBase64,
      fileName: 'outfit-extracted.png',
    });
    if (r?.ok) {
      refOutfitPreviewPayload = null;
      this.hidden = true;
      if (infoEl) infoEl.textContent = `✅ 已保存为「👗 服饰」：${r.item?.name || ''}`;
      if (msgEl) { msgEl.textContent = '✅ 已存入「👗 服饰」库，后续生图提到对应标签即可调用'; msgEl.className = 'meta ok'; }
      showConsoleToast('👗 已存入服饰库');
      clearRefOutfitSourceSelection();
      await loadRefImages();
    } else if (msgEl) {
      msgEl.textContent = '❌ ' + (r?.error || '保存失败');
      msgEl.className = 'meta err';
    }
  } finally {
    this.disabled = false;
  }
});
