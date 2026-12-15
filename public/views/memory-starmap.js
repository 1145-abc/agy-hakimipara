/**
 * 猫的记忆 — 2D 物理星图渲染、相机飞跃与节点检视器子视图 (public/views/memory-starmap.js)
 *
 * 从 `public/views/memory.js` 拆出并注册至 `window.HakimiViews`。
 */
const memStarmapState = {
  reqSeq: 0,
  targetValue: '',
  search: '',
  layers: {
    peopleOnly: false,
    coreFactsOnly: false,
    hideResonance: false,
  },
  avatarImgs: new Map(),
  nodes: [],
  edges: [],
  nodeById: new Map(),
  neighborsById: new Map(),
  bgStars: [],
  nebulae: [],
  panX: 0,
  panY: 0,
  scale: 0.65,
  camMode: 'idle',
  targetScale: 0.65,
  logScaleVel: 0,
  zoomAnchorSx: 0,
  zoomAnchorSy: 0,
  zoomAnchorWx: 0,
  zoomAnchorWy: 0,
  targetPanX: 0,
  targetPanY: 0,
  panVelX: 0,
  panVelY: 0,
  scaleVel: 0,
  width: 720,
  height: 500,
  hoveredId: '',
  selectedId: '',
  pressedId: '',
  activeFocusId: '',
  focusMix: 0,
  inspectorModeSig: '',
  lastGraphSig: '',
  lastLoadedAt: 0,
  inFlight: false,
  ripples: [],
  meteors: [],
  nextMeteorAt: 0,
  lastAmbientDrawMs: 0,
  edgePulseOriginId: '',
  edgePulseAt: 0,
  lastTickMs: 0,
  dragNode: null,
  panning: false,
  dragStartX: 0,
  dragStartY: 0,
  movedDuringDrag: false,
  rafId: 0,
  simStepsLeft: 0,
  boundEvents: false,
};

function formatMemClarityBadgeHtml(item) {
  if (!item || typeof item !== 'object') return '';
  const tier = String(item.clarityTier || '').toLowerCase();
  const retPct = Number.isFinite(Number(item.retentionScore))
    ? Math.round(Number(item.retentionScore) * 100)
    : null;
  const pctTip = retPct !== null ? `（保留度 ${retPct}%）` : '';
  const pills = [];
  if (tier === 'vivid') {
    pills.push(`<span class="mem-clarity-pill is-vivid" title="鲜明记忆${pctTip}：提示词完整无损注入">✨ 鲜明</span>`);
  } else if (tier === 'clear') {
    pills.push(`<span class="mem-clarity-pill is-clear" title="清晰记忆${pctTip}：提示词完整无损注入">💎 清晰</span>`);
  } else if (tier === 'fuzzy') {
    pills.push(`<span class="mem-clarity-pill is-fuzzy" title="模糊印象${pctTip}：折叠末尾细节，猫猫主动 lookup 回想命中后恢复鲜明">🌫️ 模糊</span>`);
  } else if (tier === 'trace') {
    pills.push(`<span class="mem-clarity-pill is-trace" title="记忆残影${pctTip}：仅留主题线索，猫猫主动 lookup 回想命中后恢复鲜明">🕯️ 残影</span>`);
  }
  if (item.firstEraProtected) {
    pills.push('<span class="mem-clarity-pill is-first-era" title="主人初遇 30 天纪念保护：免于夜间 Sleep 降权与清理">🌱 初遇保护</span>');
  }
  return pills.join(' ');
}

function pauseMemStarmapLoop() {
  if (memStarmapState.rafId) {
    cancelAnimationFrame(memStarmapState.rafId);
    memStarmapState.rafId = 0;
  }
  memStarmapState.simStepsLeft = 0;
  memStarmapState.camMode = 'idle';
  memStarmapState.logScaleVel = 0;
  memStarmapState.panVelX = 0;
  memStarmapState.panVelY = 0;
  memStarmapState.scaleVel = 0;
  memStarmapState.lastTickMs = 0;
}

function starmapNowMs() {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return typeof Date !== 'undefined' ? Date.now() : 0;
}

function syncStarmapZoomReadout() {
  const btn = document.getElementById('memStarmapZoomReadout');
  if (btn) {
    const nextText = `${Math.round((Number(memStarmapState.scale) || 1) * 100)}%`;
    if (btn.textContent !== nextText) btn.textContent = nextText;
  }
}

function readMemStarmapCanvasCssSize(canvas, fallbackW = 720, fallbackH = 500) {
  const cw = Number(canvas?.clientWidth) || 0;
  const ch = Number(canvas?.clientHeight) || 0;
  if (cw > 0 && ch > 0) {
    return { w: Math.round(cw), h: Math.round(ch) };
  }
  const rect = typeof canvas?.getBoundingClientRect === 'function'
    ? canvas.getBoundingClientRect()
    : { width: fallbackW, height: fallbackH };
  return {
    w: Math.round(rect.width || fallbackW),
    h: Math.round(rect.height || fallbackH),
  };
}

function isStarmapNodeVisible(nd) {
  if (!nd) return false;
  if (memStarmapState.layers.peopleOnly && (nd.type === 'fact' || nd.type === 'wiki')) return false;
  if (memStarmapState.layers.coreFactsOnly && nd.type === 'fact') {
    if ((Number(nd.importance) || 3) < 4 && !nd.noInject) return false;
  }
  return true;
}

function isStarmapEdgeVisible(e) {
  if (!e) return false;
  if (memStarmapState.layers.hideResonance && e.kind === 'shared_topic') return false;
  const s = memStarmapState.nodeById.get(e.source);
  const t = memStarmapState.nodeById.get(e.target);
  return isStarmapNodeVisible(s) && isStarmapNodeVisible(t);
}

function ensureStarmapAvatarImage(uid) {
  const rawUid = String(uid || '').trim();
  if (!/^\d{5,12}$/.test(rawUid)) return null;
  const cur = memStarmapState.avatarImgs.get(rawUid);
  if (cur === 'LOADING' || cur === 'ERR') return null;
  if (cur && cur.complete && cur.naturalWidth > 0) return cur;

  const dataUri = memAvatarDataUriCache.get(rawUid);
  if (dataUri === 'ERR') {
    memStarmapState.avatarImgs.set(rawUid, 'ERR');
    return null;
  }
  if (window.__CAT_SIDECAR__?.mcpApp && !dataUri) {
    if (typeof fetchMemAvatarDataUriMcp === 'function') {
      memStarmapState.avatarImgs.set(rawUid, 'LOADING');
      void fetchMemAvatarDataUriMcp(rawUid).then((uri) => {
        if (!uri || uri === 'ERR') {
          memStarmapState.avatarImgs.set(rawUid, 'ERR');
          return;
        }
        const mcpImg = new Image();
        mcpImg.decoding = 'async';
        mcpImg.onload = () => {
          memStarmapState.avatarImgs.set(rawUid, mcpImg);
          if (memUiState.topTab === 'starmap') drawMemStarmapFrame();
        };
        mcpImg.onerror = () => {
          memStarmapState.avatarImgs.set(rawUid, 'ERR');
        };
        mcpImg.src = uri;
      });
    }
    return null;
  }

  memStarmapState.avatarImgs.set(rawUid, 'LOADING');
  const img = new Image();
  img.decoding = 'async';
  img.onload = () => {
    memStarmapState.avatarImgs.set(rawUid, img);
    if (memUiState.topTab === 'starmap') drawMemStarmapFrame();
  };
  img.onerror = () => {
    memStarmapState.avatarImgs.set(rawUid, 'ERR');
  };
  img.src = dataUri || `/api/memory-v2/avatar?uid=${encodeURIComponent(rawUid)}`;
  return null;
}

function buildMemStarmapBgStars(w, h) {
  const count = Math.min(78, Math.max(44, Math.round((w * h) / 6400)));
  const stars = [];
  let seed = 0x51f15e;
  const nextRand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0xffffffff;
  };
  const paletteDark = [
    '248, 250, 252',
    '186, 230, 253',
    '233, 213, 255',
    '253, 230, 138',
    '199, 210, 254',
  ];
  const paletteLight = [
    '37, 99, 235',
    '124, 58, 237',
    '2, 132, 199',
    '217, 119, 6',
    '219, 39, 119',
  ];
  for (let i = 0; i < count; i += 1) {
    const tierRoll = nextRand();
    const depth = tierRoll < 0.54 ? 0.05 : (tierRoll < 0.86 ? 0.13 : 0.24);
    const bright = tierRoll >= 0.955;
    const pIdx = Math.floor(nextRand() * paletteDark.length);
    const rgbDark = paletteDark[pIdx] || paletteDark[0];
    const rgbLight = paletteLight[pIdx] || paletteLight[0];
    const driftSpeed = (2.1 + nextRand() * 3.2) * (0.32 + depth * 1.8);
    const driftAng = -0.34 + (nextRand() - 0.5) * 0.22;
    stars.push({
      x: nextRand() * w,
      y: nextRand() * h,
      r: bright ? (1.42 + nextRand() * 0.78) : (0.72 + nextRand() * (depth > 0.12 ? 0.92 : 0.62)),
      a: bright ? (0.74 + nextRand() * 0.20) : (0.24 + nextRand() * 0.44),
      depth,
      bright,
      rgb: rgbDark,
      rgbLight,
      vx: Math.cos(driftAng) * driftSpeed,
      vy: Math.sin(driftAng) * driftSpeed,
      swayAmp: 0.75 + nextRand() * 1.5,
      phase: nextRand() * Math.PI * 2,
      speed: 0.42 + nextRand() * 0.72,
    });
  }
  memStarmapState.bgStars = stars;
  memStarmapState.nebulae = [
    {
      rx: 0.22, ry: 0.26, rad: 0.48, freq: 0.21, phase: 0.4,
      c0: 'rgba(56, 189, 248, 0.15)', c1: 'rgba(30, 64, 175, 0.05)',
      l0: 'rgba(56, 189, 248, 0.20)', l1: 'rgba(99, 102, 241, 0.06)',
    },
    {
      rx: 0.78, ry: 0.34, rad: 0.52, freq: 0.17, phase: 2.3,
      c0: 'rgba(139, 92, 246, 0.18)', c1: 'rgba(88, 28, 135, 0.05)',
      l0: 'rgba(168, 85, 247, 0.17)', l1: 'rgba(139, 92, 246, 0.05)',
    },
    {
      rx: 0.48, ry: 0.80, rad: 0.44, freq: 0.25, phase: 4.2,
      c0: 'rgba(236, 72, 153, 0.10)', c1: 'rgba(245, 158, 11, 0.03)',
      l0: 'rgba(244, 114, 182, 0.14)', l1: 'rgba(251, 191, 36, 0.04)',
    },
  ];
}

function resolveNodeHomeGroupId(nd) {
  if (nd.groupId) return String(nd.groupId);
  const sc = String(nd.scope || '');
  if (sc === 'global') return 'global';
  const gm = /^(?:(?:qq|wechat):)?group:(\d+)/i.exec(sc);
  if (gm) return sc.toLowerCase().startsWith('wechat:') ? `wechat:${gm[1]}` : gm[1];
  if (/^(?:(?:qq|wechat):)?private:/i.test(sc)) return sc.toLowerCase().startsWith('wechat:') ? 'wechat:private' : 'private';
  return '';
}

function computeStarmapGroupOrbitRadius(memberCount) {
  return Math.min(270, Math.max(115, Math.ceil((Math.max(1, Number(memberCount) || 1) * 40) / (Math.PI * 2))));
}

function computeMemStarmapFitBox(padding = 44) {
  const w = memStarmapState.width || 720;
  const h = memStarmapState.height || 500;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let count = 0;
  for (const nd of memStarmapState.nodes) {
    if (!isStarmapNodeVisible(nd)) continue;
    const r = Number(nd.radius) || 6;
    minX = Math.min(minX, nd.x - r - 18);
    minY = Math.min(minY, nd.y - r - 18);
    maxX = Math.max(maxX, nd.x + r + 18);
    maxY = Math.max(maxY, nd.y + r + 22);
    count += 1;
  }
  if (!count || !Number.isFinite(minX)) {
    return { scale: 0.65, panX: 0, panY: 0 };
  }
  const boxW = Math.max(120, maxX - minX);
  const boxH = Math.max(120, maxY - minY);
  const fitScale = Math.min(0.65, Math.max(0.36, Math.min((w - padding * 2) / boxW, (h - padding * 2) / boxH)));
  return {
    scale: fitScale,
    panX: w * 0.5 - ((minX + maxX) * 0.5) * fitScale,
    panY: h * 0.5 - ((minY + maxY) * 0.5) * fitScale,
  };
}

function fitMemStarmapToView(padding = 44) {
  const fit = computeMemStarmapFitBox(padding);
  memStarmapState.scale = fit.scale;
  memStarmapState.panX = fit.panX;
  memStarmapState.panY = fit.panY;
  memStarmapState.targetScale = fit.scale;
  memStarmapState.targetPanX = fit.panX;
  memStarmapState.targetPanY = fit.panY;
  memStarmapState.camMode = 'idle';
  memStarmapState.logScaleVel = 0;
  memStarmapState.panVelX = 0;
  memStarmapState.panVelY = 0;
  memStarmapState.scaleVel = 0;
  syncStarmapZoomReadout();
}

function stepMemStarmapPhysics(alpha = 0.25) {
  const nodes = memStarmapState.nodes;
  const edges = memStarmapState.edges;
  const nLen = nodes.length;
  if (nLen <= 1) return;
  const cx = memStarmapState.width * 0.5;
  const cy = memStarmapState.height * 0.5;

  const relDeg = new Map();
  for (const e of edges) {
    if (e.kind !== 'relation' || !isStarmapEdgeVisible(e)) continue;
    relDeg.set(e.source, (relDeg.get(e.source) || 0) + 1);
    relDeg.set(e.target, (relDeg.get(e.target) || 0) + 1);
  }

  // 1. 分层径向与锚点约束（防止关系线或外围毛球把成员拉向中心塌缩）
  for (let i = 0; i < nLen; i += 1) {
    const a = nodes[i];
    if (a === memStarmapState.dragNode || !isStarmapNodeVisible(a)) continue;
    if (a.type === 'group') {
      const ax = Number.isFinite(a.anchorX) ? a.anchorX : cx;
      const ay = Number.isFinite(a.anchorY) ? a.anchorY : cy;
      a.vx += (ax - a.x) * 0.08 * alpha;
      a.vy += (ay - a.y) * 0.08 * alpha;
    } else if (a.type === 'member') {
      const homeHub = a.homeHubId ? memStarmapState.nodeById.get(a.homeHubId) : null;
      const hx = homeHub ? homeHub.x : (Number.isFinite(a.anchorX) ? a.anchorX : cx);
      const hy = homeHub ? homeHub.y : (Number.isFinite(a.anchorY) ? a.anchorY : cy);
      const targetR = homeHub?.orbitRadius || 115;
      let dx = a.x - hx;
      let dy = a.y - hy;
      let r = Math.hypot(dx, dy);
      if (r < 0.5) {
        const ang = i * 2.39996;
        dx = Math.cos(ang);
        dy = Math.sin(ang);
        r = 1;
      }
      const minR = Math.max(66, targetR * 0.68);
      const maxR = targetR * 1.32;
      if (r < minR) {
        const push = (minR - r) * 0.16 * alpha;
        a.vx += (dx / r) * push;
        a.vy += (dy / r) * push;
      } else if (r > maxR) {
        const pull = (r - maxR) * 0.05 * alpha;
        a.vx -= (dx / r) * pull;
        a.vy -= (dy / r) * pull;
      }
    } else {
      const homeHub = a.homeHubId ? memStarmapState.nodeById.get(a.homeHubId) : null;
      if (homeHub) {
        let dx = a.x - homeHub.x;
        let dy = a.y - homeHub.y;
        let r = Math.hypot(dx, dy);
        if (r < 0.5) {
          const ang = i * 2.39996;
          dx = Math.cos(ang);
          dy = Math.sin(ang);
          r = 1;
        }
        const minFactR = (homeHub.orbitRadius || 115) + 42;
        if (r < minFactR) {
          const push = (minFactR - r) * 0.06 * alpha;
          a.vx += (dx / r) * push;
          a.vy += (dy / r) * push;
        }
      }
    }
  }

  // 2. 分类型非对称斥力（外围毛球不得把内圈成员压回中心）
  for (let i = 0; i < nLen; i += 1) {
    const a = nodes[i];
    if (!isStarmapNodeVisible(a)) continue;
    for (let j = i + 1; j < nLen; j += 1) {
      const b = nodes[j];
      if (!isStarmapNodeVisible(b)) continue;
      let dx = b.x - a.x;
      let dy = b.y - a.y;
      let distSq = dx * dx + dy * dy;
      if (distSq < 1) {
        dx = (i % 2 === 0 ? 1 : -1) * 0.8;
        dy = (j % 2 === 0 ? 1 : -1) * 0.8;
        distSq = 1.28;
      }
      if (distSq > 160000) continue;
      const dist = Math.sqrt(distSq);
      const bothGroups = a.type === 'group' && b.type === 'group';
      const eitherGroup = a.type === 'group' || b.type === 'group';
      const bothMembers = a.type === 'member' && b.type === 'member';
      const memberAndShell = (a.type === 'member' && (b.type === 'fact' || b.type === 'wiki'))
        || (b.type === 'member' && (a.type === 'fact' || a.type === 'wiki'));
      let baseRep = 560;
      let wA = 1;
      let wB = 1;
      if (bothGroups) {
        baseRep = 4200;
      } else if (eitherGroup) {
        baseRep = 1800;
        wA = a.type === 'group' ? 0.1 : 1;
        wB = b.type === 'group' ? 0.1 : 1;
      } else if (bothMembers) {
        baseRep = 1450;
      } else if (memberAndShell) {
        baseRep = 800;
        wA = a.type === 'member' ? 0.18 : 1;
        wB = b.type === 'member' ? 0.18 : 1;
      }
      const rep = baseRep * alpha / distSq;
      const fx = (dx / dist) * rep;
      const fy = (dy / dist) * rep;
      if (a !== memStarmapState.dragNode) { a.vx -= fx * wA; a.vy -= fy * wA; }
      if (b !== memStarmapState.dragNode) { b.vx += fx * wB; b.vy += fy * wB; }
    }
  }

  // 3. 刚度解耦弹簧力（hub 强径向定轨；relation/shared_topic 弱切向聚拢 + 度数归一化）
  for (const e of edges) {
    if (!isStarmapEdgeVisible(e)) continue;
    const s = memStarmapState.nodeById.get(e.source);
    const t = memStarmapState.nodeById.get(e.target);
    if (!s || !t) continue;
    const dx = t.x - s.x;
    const dy = t.y - s.y;
    const dist = Math.max(1, Math.hypot(dx, dy));
    let ideal = 140;
    let k = 0.0035 * alpha;
    let wS = 1;
    let wT = 1;
    if (e.kind === 'hub') {
      ideal = s.orbitRadius || t.orbitRadius || 115;
      k = 0.085 * alpha;
      wS = s.type === 'group' ? 0.08 : 1;
      wT = t.type === 'group' ? 0.08 : 1;
    } else if (e.kind === 'ownership') {
      ideal = 56;
      k = 0.045 * alpha;
      wS = s.type === 'fact' ? 0.85 : 0.15;
      wT = t.type === 'fact' ? 0.85 : 0.15;
    } else if (e.kind === 'diary') {
      ideal = (s.orbitRadius || t.orbitRadius || 115) + 74;
      k = 0.035 * alpha;
      wS = s.type === 'group' ? 0.1 : 0.9;
      wT = t.type === 'group' ? 0.1 : 0.9;
    } else if (e.kind === 'relation') {
      const sHub = s.homeHubId ? memStarmapState.nodeById.get(s.homeHubId) : null;
      const tHub = t.homeHubId ? memStarmapState.nodeById.get(t.homeHubId) : null;
      const homeHubR = Math.max(sHub?.orbitRadius || 0, tHub?.orbitRadius || 0, 115);
      ideal = Math.max(76, Math.min(132, homeHubR * 0.72));
      const degNorm = Math.sqrt(Math.max(1, Math.min(relDeg.get(s.id) || 1, relDeg.get(t.id) || 1)));
      k = (0.009 / degNorm) * alpha;
    }
    const force = (dist - ideal) * k;
    const fx = (dx / dist) * force;
    const fy = (dy / dist) * force;
    if (s !== memStarmapState.dragNode) { s.vx += fx * wS; s.vy += fy * wS; }
    if (t !== memStarmapState.dragNode) { t.vx -= fx * wT; t.vy -= fy * wT; }
  }

  for (const nd of nodes) {
    if (nd === memStarmapState.dragNode) {
      nd.vx = 0;
      nd.vy = 0;
      continue;
    }
    nd.vx *= 0.78;
    nd.vy *= 0.78;
    nd.x += Math.max(-14, Math.min(14, nd.vx));
    nd.y += Math.max(-14, Math.min(14, nd.vy));
  }

  // 4. 硬碰撞分离通道（2 次迭代，彻底杜绝头像之间或头像与猫窝中心重叠）
  for (let pass = 0; pass < 2; pass += 1) {
    for (let i = 0; i < nLen; i += 1) {
      const a = nodes[i];
      if (!isStarmapNodeVisible(a)) continue;
      for (let j = i + 1; j < nLen; j += 1) {
        const b = nodes[j];
        if (!isStarmapNodeVisible(b)) continue;
        const rA = Number(a.radius) || 6;
        const rB = Number(b.radius) || 6;
        let minDist = rA + rB + 10;
        let wA = 0.5;
        let wB = 0.5;
        if (a.type === 'group' && b.type === 'group') {
          minDist = (a.orbitRadius || 115) + (b.orbitRadius || 115) + 80;
        } else if (a.type === 'group' || b.type === 'group') {
          const grp = a.type === 'group' ? a : b;
          const other = a.type === 'group' ? b : a;
          minDist = other.type === 'member'
            ? Math.max(rA + rB + 28, (grp.orbitRadius || 115) * 0.55)
            : (rA + rB + 24);
          wA = a.type === 'group' ? 0 : 1;
          wB = b.type === 'group' ? 0 : 1;
        } else if (a.type === 'member' && b.type === 'member') {
          minDist = rA + rB + 16;
        } else if ((a.type === 'member' && (b.type === 'fact' || b.type === 'wiki'))
          || (b.type === 'member' && (a.type === 'fact' || a.type === 'wiki'))) {
          minDist = rA + rB + 14;
          wA = a.type === 'member' ? 0.15 : 0.85;
          wB = b.type === 'member' ? 0.15 : 0.85;
        }
        if (a === memStarmapState.dragNode) {
          wA = 0;
          wB = 1;
        } else if (b === memStarmapState.dragNode) {
          wB = 0;
          wA = 1;
        }
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let dist = Math.hypot(dx, dy);
        if (dist < minDist) {
          if (dist < 0.01) {
            const ang = (i * 1.7 + j * 2.39996);
            dx = Math.cos(ang);
            dy = Math.sin(ang);
            dist = 1;
          }
          const overlap = (minDist - dist) * 0.85;
          const nx = dx / dist;
          const ny = dy / dist;
          if (wA > 0) { a.x -= nx * overlap * wA; a.y -= ny * overlap * wA; }
          if (wB > 0) { b.x += nx * overlap * wB; b.y += ny * overlap * wB; }
        }
      }
    }
  }
}

function nodeMatchesStarmapSearch(nd, qLow) {
  if (!qLow) return true;
  const hay = `${nd.label || ''} ${nd.content || ''} ${nd.summary || ''} ${nd.factKey || ''} ${nd.category || ''} ${nd.userId || ''} ${(nd.tags || []).join(' ')} ${(nd.aliases || []).join(' ')}`.toLowerCase();
  return hay.includes(qLow);
}

function starmapNodeColor(nd, isDark = true) {
  if (nd.type === 'group') return isDark ? '#fbbf24' : '#d97706';
  if (nd.type === 'wiki') return isDark ? '#e879f9' : '#c026d3';
  if (nd.type === 'fact') {
    if ((Number(nd.importance) || 3) >= 5) return isDark ? '#fbbf24' : '#d97706';
    if (nd.noInject) return isDark ? '#818cf8' : '#4f46e5';
    if (nd.clarityTier === 'trace') return isDark ? '#94a3b8' : '#64748b';
    if (nd.clarityTier === 'fuzzy') return isDark ? '#f59e0b' : '#d97706';
    return isDark ? '#c084fc' : '#8b5cf6';
  }
  if (nd.isOwner) return '#f59e0b';
  const aff = Number(nd.affinity) || 0;
  if (aff >= 65) return isDark ? '#f472b6' : '#db2777';
  if (aff >= 35) return isDark ? '#34d399' : '#059669';
  if (aff >= 10) return isDark ? '#38bdf8' : '#0284c7';
  if (aff < 0) return isDark ? '#fb7185' : '#e11d48';
  return isDark ? '#94a3b8' : '#64748b';
}

function drawStarmapDiamond(ctx, x, y, r) {
  ctx.beginPath();
  ctx.moveTo(x, y - r * 1.22);
  ctx.lineTo(x + r * 1.05, y);
  ctx.lineTo(x, y + r * 1.22);
  ctx.lineTo(x - r * 1.05, y);
  ctx.closePath();
}

function isMemStarmapAmbientEligible() {
  if (typeof window === 'undefined' || typeof window.AnimationEvent !== 'function') return false;
  if (typeof document !== 'undefined') {
    if (document.hidden) return false;
    if (document.documentElement?.classList?.contains('spring-reduced-motion')) return false;
  }
  if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    return false;
  }
  if (typeof currentConsolePage === 'string' && currentConsolePage !== 'memory') return false;
  if (memUiState.topTab !== 'starmap') return false;
  const cv = document.getElementById('memStarmapCanvas');
  if (!cv || cv.offsetParent === null) return false;
  return true;
}

const MEM_STARMAP_METEOR_MAX = 8;
const MEM_STARMAP_METEOR_TONES_DARK = [
  '186, 230, 253',
  '233, 213, 255',
  '253, 230, 138',
  '167, 243, 208',
  '251, 207, 232',
];
const MEM_STARMAP_METEOR_TONES_LIGHT = [
  '37, 99, 235',
  '124, 58, 237',
  '217, 119, 6',
  '13, 148, 136',
  '219, 39, 119',
];

function createMemStarmapMeteor(w, h, bornAt, opts = {}) {
  const tierRoll = Number.isFinite(opts.tierRoll) ? opts.tierRoll : Math.random();
  const tier = tierRoll < 0.34 ? 'far' : (tierRoll < 0.80 ? 'mid' : 'bright');
  const baseAng = Number.isFinite(opts.baseAng) ? opts.baseAng : (0.34 + Math.random() * 0.38);
  const ang = baseAng + (Math.random() - 0.5) * 0.06;
  const speed = tier === 'bright'
    ? (360 + Math.random() * 165)
    : (tier === 'mid' ? (290 + Math.random() * 145) : (215 + Math.random() * 110));
  const lifeMs = tier === 'bright'
    ? (960 + Math.random() * 440)
    : (tier === 'mid' ? (840 + Math.random() * 380) : (720 + Math.random() * 320));
  const tailLen = tier === 'bright'
    ? (122 + Math.random() * 66)
    : (tier === 'mid' ? (80 + Math.random() * 52) : (48 + Math.random() * 34));
  const tIdx = Number.isInteger(opts.toneIdx)
    ? (opts.toneIdx % MEM_STARMAP_METEOR_TONES_DARK.length)
    : Math.floor(Math.random() * MEM_STARMAP_METEOR_TONES_DARK.length);
  const x0 = Number.isFinite(opts.x0) ? opts.x0 : w * (-0.06 + Math.random() * 0.90);
  const y0 = Number.isFinite(opts.y0) ? opts.y0 : h * (-0.05 + Math.random() * 0.68);
  return {
    tier,
    bolide: tier === 'bright',
    depth: tier === 'bright' ? 0.19 : (tier === 'mid' ? 0.11 : 0.045),
    widthScale: tier === 'bright' ? 1.32 : (tier === 'mid' ? 1.0 : 0.72),
    alphaScale: tier === 'bright' ? 1.08 : (tier === 'mid' ? 0.94 : 0.64),
    headR: tier === 'bright' ? 2.15 : (tier === 'mid' ? 1.65 : 1.15),
    x0,
    y0,
    vx: Math.cos(ang) * speed,
    vy: Math.sin(ang) * speed,
    tailLen,
    bornAt,
    lifeMs,
    rgbDark: MEM_STARMAP_METEOR_TONES_DARK[tIdx],
    rgbLight: MEM_STARMAP_METEOR_TONES_LIGHT[tIdx],
  };
}

function stepMemStarmapMeteors(nowMs, w, h) {
  if (!Array.isArray(memStarmapState.meteors)) memStarmapState.meteors = [];
  memStarmapState.meteors = memStarmapState.meteors.filter((m) => (nowMs - m.bornAt) <= m.lifeMs);
  if (!memStarmapState.nextMeteorAt) {
    const seedAng = 0.42 + Math.random() * 0.24;
    const seedTone = Math.floor(Math.random() * MEM_STARMAP_METEOR_TONES_DARK.length);
    const primary = createMemStarmapMeteor(w, h, nowMs - 140, {
      baseAng: seedAng,
      toneIdx: seedTone,
      tierRoll: 0.58,
    });
    const companion = createMemStarmapMeteor(w, h, nowMs + 150, {
      baseAng: seedAng,
      toneIdx: (seedTone + 1) % MEM_STARMAP_METEOR_TONES_DARK.length,
      tierRoll: 0.86,
      x0: primary.x0 + w * (0.08 + Math.random() * 0.14),
      y0: primary.y0 + h * (-0.04 + Math.random() * 0.12),
    });
    memStarmapState.meteors.push(primary, companion);
    memStarmapState.nextMeteorAt = nowMs + 480 + Math.random() * 540;
    return;
  }
  const avail = MEM_STARMAP_METEOR_MAX - memStarmapState.meteors.length;
  if (nowMs >= memStarmapState.nextMeteorAt && avail > 0) {
    const burstRoll = Math.random();
    const wantCount = Math.min(avail, burstRoll < 0.14 ? 3 : (burstRoll < 0.50 ? 2 : 1));
    const waveAng = 0.34 + Math.random() * 0.38;
    const baseTone = Math.floor(Math.random() * MEM_STARMAP_METEOR_TONES_DARK.length);
    const lead = createMemStarmapMeteor(w, h, nowMs, {
      baseAng: waveAng,
      toneIdx: baseTone,
    });
    memStarmapState.meteors.push(lead);
    for (let i = 1; i < wantCount; i += 1) {
      const delayMs = i * (115 + Math.random() * 125);
      const offsetSign = i % 2 === 1 ? 1 : -1;
      memStarmapState.meteors.push(createMemStarmapMeteor(w, h, nowMs + delayMs, {
        baseAng: waveAng,
        toneIdx: baseTone + (i % 2),
        x0: lead.x0 + offsetSign * w * (0.05 + Math.random() * 0.11),
        y0: lead.y0 + h * (-0.05 + Math.random() * 0.13),
      }));
    }
    memStarmapState.nextMeteorAt = nowMs + 520 + Math.random() * 820;
  }
}

function drawMemStarmapFrame() {
  const canvas = document.getElementById('memStarmapCanvas');
  if (!canvas) return;
  const docEl = typeof document !== 'undefined' ? document.documentElement : null;
  const isDark = (typeof docEl?.getAttribute === 'function' && docEl.getAttribute('data-theme') === 'dark')
    || docEl?.dataset?.theme === 'dark';
  const nowMs = starmapNowMs();
  const tSec = nowMs * 0.001;
  const cssSize = readMemStarmapCanvasCssSize(canvas, 720, 500);
  const w = Math.max(300, cssSize.w);
  const h = Math.max(320, cssSize.h);
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const targetCw = Math.round(w * dpr);
  const targetCh = Math.round(h * dpr);
  if (canvas.width !== targetCw || canvas.height !== targetCh) {
    const prevW = memStarmapState.width || 0;
    const prevH = memStarmapState.height || 0;
    canvas.width = targetCw;
    canvas.height = targetCh;
    memStarmapState.width = w;
    memStarmapState.height = h;
    if (!memStarmapState.bgStars.length || Math.abs(w - prevW) > 4 || Math.abs(h - prevH) > 4) {
      buildMemStarmapBgStars(w, h);
    }
  } else if (!memStarmapState.bgStars.length) {
    buildMemStarmapBgStars(w, h);
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.save();
  ctx.scale(dpr, dpr);

  // 1. 深色《群星》深空宇宙 vs 浅色「水晶拂晓星穹（Opaline Dawn Cosmos）」双模式不透明底图（避免 clearRect 透明空窗闪烁）
  const bgCore = ctx.createRadialGradient(w * 0.5, h * 0.44, 16, w * 0.5, h * 0.5, Math.max(w, h) * 0.78);
  if (isDark) {
    bgCore.addColorStop(0, '#10193b');
    bgCore.addColorStop(0.56, '#080d22');
    bgCore.addColorStop(1, '#040611');
  } else {
    bgCore.addColorStop(0, '#f3f8ff');
    bgCore.addColorStop(0.58, '#e3edfe');
    bgCore.addColorStop(1, '#d8e2fc');
  }
  ctx.fillStyle = bgCore;
  ctx.fillRect(0, 0, w, h);

  const nebList = Array.isArray(memStarmapState.nebulae) ? memStarmapState.nebulae : [];
  const maxDim = Math.max(w, h);
  for (const nb of nebList) {
    const driftX = Math.cos(tSec * (nb.freq || 0.2) + (nb.phase || 0)) * 22;
    const driftY = Math.sin(tSec * ((nb.freq || 0.2) * 0.82) + (nb.phase || 0)) * 18;
    const nx = nb.rx * w + driftX + (memStarmapState.panX - w * 0.5) * 0.055;
    const ny = nb.ry * h + driftY + (memStarmapState.panY - h * 0.5) * 0.055;
    const nr = nb.rad * maxDim;
    const ng = ctx.createRadialGradient(nx, ny, nr * 0.05, nx, ny, nr);
    ng.addColorStop(0, isDark ? nb.c0 : (nb.l0 || nb.c0));
    ng.addColorStop(0.55, isDark ? nb.c1 : (nb.l1 || nb.c1));
    ng.addColorStop(1, isDark ? 'rgba(4, 6, 17, 0)' : 'rgba(224, 235, 254, 0)');
    ctx.fillStyle = ng;
    ctx.beginPath();
    ctx.arc(nx, ny, nr, 0, Math.PI * 2);
    ctx.fill();
  }

  // 1.1 天文星盘赤纬极坐标环（外圈缓慢自转）与十字刻度
  ctx.save();
  const astroCx = w * 0.5 + (memStarmapState.panX - w * 0.5) * 0.08;
  const astroCy = h * 0.5 + (memStarmapState.panY - h * 0.5) * 0.08;
  const minDim = Math.min(w, h);
  ctx.strokeStyle = isDark ? 'rgba(148, 163, 184, 0.065)' : 'rgba(71, 85, 105, 0.105)';
  ctx.lineWidth = 1;
  for (const ringRatio of [0.24, 0.44]) {
    ctx.beginPath();
    ctx.arc(astroCx, astroCy, minDim * ringRatio, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.save();
  ctx.translate(astroCx, astroCy);
  ctx.rotate((tSec * 0.022) % (Math.PI * 2));
  ctx.setLineDash([6, 10]);
  ctx.strokeStyle = isDark ? 'rgba(167, 139, 250, 0.085)' : 'rgba(99, 102, 241, 0.135)';
  ctx.beginPath();
  ctx.arc(0, 0, minDim * 0.64, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();

  ctx.setLineDash([3, 9]);
  ctx.strokeStyle = isDark ? 'rgba(125, 211, 252, 0.055)' : 'rgba(37, 99, 235, 0.095)';
  ctx.beginPath();
  ctx.moveTo(0, astroCy);
  ctx.lineTo(w, astroCy);
  ctx.moveTo(astroCx, 0);
  ctx.lineTo(astroCx, h);
  ctx.stroke();
  ctx.restore();

  // 1.2 动态三层视差漫游群星 + 呼吸闪烁四芒衍射亮星
  const scaleShift = (memStarmapState.scale - 1) * 38;
  for (const st of memStarmapState.bgStars) {
    const dep = st.depth || 0.12;
    const sway = Math.sin(tSec * 0.65 + (st.phase || 0)) * (st.swayAmp || 2);
    const driftX = (st.vx || 0) * tSec + sway;
    const driftY = (st.vy || 0) * tSec + sway * 0.6;
    const rawX = st.x + driftX + memStarmapState.panX * dep + (st.x - w * 0.5) * dep * scaleShift * 0.015;
    const rawY = st.y + driftY + memStarmapState.panY * dep + (st.y - h * 0.5) * dep * scaleShift * 0.015;
    const sx = ((rawX % w) + w) % w;
    const sy = ((rawY % h) + h) % h;
    const wave = 0.5 + 0.5 * Math.sin(tSec * (st.speed || 0.7) + (st.phase || 0));
    const tw = 0.76 + 0.24 * wave;
    const baseAlpha = isDark ? st.a : Math.min(0.92, st.a * 0.84 + 0.06);
    const alpha = Math.min(1, baseAlpha * tw);
    const rgb = isDark ? (st.rgb || '233, 213, 255') : (st.rgbLight || '59, 130, 246');
    if (st.bright) {
      const haloR = st.r * (3.6 + 1.2 * wave);
      const halo = ctx.createRadialGradient(sx, sy, 0.2, sx, sy, haloR);
      halo.addColorStop(0, `rgba(${rgb}, ${alpha * (isDark ? 0.55 : 0.36)})`);
      halo.addColorStop(1, `rgba(${rgb}, 0)`);
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(sx, sy, haloR, 0, Math.PI * 2);
      ctx.fill();

      const spike = st.r * (2.8 + 1.6 * wave);
      ctx.strokeStyle = `rgba(${rgb}, ${alpha * (isDark ? 0.64 : 0.56)})`;
      ctx.lineWidth = isDark ? 0.85 : 0.95;
      ctx.beginPath();
      ctx.moveTo(sx - spike, sy);
      ctx.lineTo(sx + spike, sy);
      ctx.moveTo(sx, sy - spike);
      ctx.lineTo(sx, sy + spike);
      ctx.stroke();
    }
    ctx.fillStyle = `rgba(${rgb}, ${alpha})`;
    ctx.beginPath();
    ctx.arc(sx, sy, st.r, 0, Math.PI * 2);
    ctx.fill();
    if (!isDark && st.bright) {
      ctx.fillStyle = `rgba(255, 255, 255, ${Math.min(1, alpha * 0.95)})`;
      ctx.beginPath();
      ctx.arc(sx, sy, st.r * 0.52, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // 1.3 多层视差流星雨（远景微星 / 中景柔光流星 / 近景璀璨火流星与双子伴星）
  stepMemStarmapMeteors(nowMs, w, h);
  if (Array.isArray(memStarmapState.meteors) && memStarmapState.meteors.length) {
    for (const mt of memStarmapState.meteors) {
      const age = nowMs - mt.bornAt;
      if (age < 0 || age > mt.lifeMs) continue;
      const p = age / mt.lifeMs;
      const env = Math.sin(p * Math.PI);
      const ageSec = age * 0.001;
      const dep = mt.depth || 0.1;
      const pxOff = (memStarmapState.panX - w * 0.5) * dep;
      const pyOff = (memStarmapState.panY - h * 0.5) * dep;
      const hx = mt.x0 + mt.vx * ageSec + pxOff;
      const hy = mt.y0 + mt.vy * ageSec + pyOff;
      const vLen = Math.hypot(mt.vx, mt.vy) || 1;
      const ux = mt.vx / vLen;
      const uy = mt.vy / vLen;
      const curTail = mt.tailLen * (0.42 + 0.58 * env);
      const tx = hx - ux * curTail;
      const ty = hy - uy * curTail;
      const mRgb = isDark ? mt.rgbDark : mt.rgbLight;
      const aScale = (mt.alphaScale || 1) * env;
      const wScale = mt.widthScale || 1;
      const headR = mt.headR || 1.65;

      ctx.save();
      const tg = typeof ctx.createLinearGradient === 'function'
        ? ctx.createLinearGradient(tx, ty, hx, hy)
        : null;
      if (tg && typeof tg.addColorStop === 'function') {
        tg.addColorStop(0, `rgba(${mRgb}, 0)`);
        tg.addColorStop(0.46, `rgba(${mRgb}, ${Math.min(1, (isDark ? 0.18 : 0.15) * aScale)})`);
        tg.addColorStop(0.82, `rgba(${mRgb}, ${Math.min(1, (isDark ? 0.52 : 0.44) * aScale)})`);
        tg.addColorStop(1, isDark
          ? `rgba(255, 255, 255, ${Math.min(1, 0.92 * aScale)})`
          : `rgba(${mRgb}, ${Math.min(1, 0.86 * aScale)})`);
        ctx.strokeStyle = tg;
      } else {
        ctx.strokeStyle = `rgba(${mRgb}, ${Math.min(1, 0.55 * aScale)})`;
      }
      ctx.lineWidth = (isDark ? 1.55 : 1.7) * wScale;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(tx, ty);
      ctx.lineTo(hx, hy);
      ctx.stroke();

      if (mt.bolide) {
        const glowR = headR * (3.8 + 1.1 * env);
        const hg = ctx.createRadialGradient(hx, hy, 0.2, hx, hy, glowR);
        hg.addColorStop(0, `rgba(${mRgb}, ${Math.min(1, (isDark ? 0.46 : 0.32) * aScale)})`);
        hg.addColorStop(1, `rgba(${mRgb}, 0)`);
        ctx.fillStyle = hg;
        ctx.beginPath();
        ctx.arc(hx, hy, glowR, 0, Math.PI * 2);
        ctx.fill();

        const glint = headR * (2.2 + 0.9 * env);
        ctx.strokeStyle = isDark
          ? `rgba(255, 255, 255, ${Math.min(1, 0.56 * aScale)})`
          : `rgba(${mRgb}, ${Math.min(1, 0.48 * aScale)})`;
        ctx.lineWidth = 0.85;
        ctx.beginPath();
        ctx.moveTo(hx - glint, hy);
        ctx.lineTo(hx + glint, hy);
        ctx.moveTo(hx, hy - glint);
        ctx.lineTo(hx, hy + glint);
        ctx.stroke();
      }

      ctx.fillStyle = isDark
        ? `rgba(255, 255, 255, ${Math.min(1, 0.94 * aScale)})`
        : `rgba(${mRgb}, ${Math.min(1, 0.90 * aScale)})`;
      ctx.beginPath();
      ctx.arc(hx, hy, headR, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  ctx.translate(memStarmapState.panX, memStarmapState.panY);
  ctx.scale(memStarmapState.scale, memStarmapState.scale);

  // 1.5 多猫窝双层群星星轨圈
  for (const nd of memStarmapState.nodes) {
    if (nd.type !== 'group' || !isStarmapNodeVisible(nd)) continue;
    const orbR = nd.orbitRadius || 115;
    ctx.save();
    const hubGlow = ctx.createRadialGradient(nd.x, nd.y, orbR * 0.08, nd.x, nd.y, orbR * 1.18);
    hubGlow.addColorStop(0, isDark ? 'rgba(251, 191, 36, 0.075)' : 'rgba(245, 158, 11, 0.09)');
    hubGlow.addColorStop(0.65, isDark ? 'rgba(56, 189, 248, 0.035)' : 'rgba(59, 130, 246, 0.045)');
    hubGlow.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = hubGlow;
    ctx.beginPath();
    ctx.arc(nd.x, nd.y, orbR * 1.18, 0, Math.PI * 2);
    ctx.fill();

    ctx.setLineDash([5, 6]);
    ctx.strokeStyle = isDark ? 'rgba(251, 191, 36, 0.22)' : 'rgba(217, 119, 6, 0.30)';
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    ctx.arc(nd.x, nd.y, orbR, 0, Math.PI * 2);
    ctx.stroke();

    ctx.setLineDash([2, 8]);
    ctx.strokeStyle = isDark ? 'rgba(125, 211, 252, 0.12)' : 'rgba(37, 99, 235, 0.16)';
    ctx.lineWidth = 0.85;
    ctx.beginPath();
    ctx.arc(nd.x, nd.y, orbR + 44, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  const liveFocusId = memStarmapState.hoveredId || memStarmapState.selectedId;
  if (liveFocusId) {
    memStarmapState.activeFocusId = liveFocusId;
    if (!memStarmapState.rafId && memStarmapState.focusMix <= 0) {
      memStarmapState.focusMix = 1;
    }
  }
  const focusMix = liveFocusId
    ? Math.max(0.001, Number(memStarmapState.focusMix) || 0)
    : (Number(memStarmapState.focusMix) || 0);
  const focusId = focusMix > 0.01 ? (liveFocusId || memStarmapState.activeFocusId) : '';
  const focusNeighbors = focusId ? (memStarmapState.neighborsById.get(focusId) || new Set()) : null;
  const qLow = memStarmapState.search.trim().toLowerCase();
  const matchedIds = new Set();
  if (qLow) {
    for (const nd of memStarmapState.nodes) {
      if (!isStarmapNodeVisible(nd)) continue;
      if (nodeMatchesStarmapSearch(nd, qLow)) {
        matchedIds.add(nd.id);
        const nbs = memStarmapState.neighborsById.get(nd.id);
        if (nbs) for (const nb of nbs) matchedIds.add(nb);
      }
    }
  }

  const pulseOrigin = memStarmapState.edgePulseOriginId;
  const pulseElapsed = pulseOrigin && memStarmapState.edgePulseAt > 0
    ? (nowMs - memStarmapState.edgePulseAt)
    : 9999;
  const pulseProgress = (pulseElapsed >= 0 && pulseElapsed <= 640) ? (pulseElapsed / 640) : -1;

  // 2. 羁绊与共鸣星轨连线 + 点击发射的星光光子流光脉冲
  const edgeLabelCandidates = [];
  for (const e of memStarmapState.edges) {
    if (!isStarmapEdgeVisible(e)) continue;
    const s = memStarmapState.nodeById.get(e.source);
    const t = memStarmapState.nodeById.get(e.target);
    if (!s || !t) continue;
    const isFocusEdge = Boolean(liveFocusId && (e.source === liveFocusId || e.target === liveFocusId));
    const isSoftFocusEdge = Boolean(focusId && (e.source === focusId || e.target === focusId));
    const searchDim = Boolean(qLow && (!matchedIds.has(s.id) || !matchedIds.has(t.id)));
    const focusDimFactor = (!isSoftFocusEdge && focusId) ? focusMix : 0;
    const lerpAlpha = (normalA, dimA) => (searchDim ? dimA : (normalA - (normalA - dimA) * focusDimFactor));

    ctx.save();
    let pulseRgb = isDark ? '125, 211, 252' : '37, 99, 235';
    if (e.kind === 'shared_topic') {
      pulseRgb = isDark ? '192, 132, 252' : '124, 58, 237';
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = isFocusEdge
        ? (isDark ? 'rgba(216, 180, 254, 0.96)' : 'rgba(124, 58, 237, 0.90)')
        : `rgba(${isDark ? '167, 139, 250' : '124, 58, 237'}, ${lerpAlpha(isDark ? 0.38 : 0.34, 0.08).toFixed(3)})`;
      ctx.lineWidth = isFocusEdge ? 1.95 : 1.05;
    } else if (e.kind === 'relation') {
      pulseRgb = isDark ? '244, 114, 182' : '219, 39, 119';
      ctx.strokeStyle = isFocusEdge
        ? (isDark ? 'rgba(249, 168, 212, 0.98)' : 'rgba(219, 39, 119, 0.92)')
        : `rgba(${isDark ? '244, 114, 182' : '219, 39, 119'}, ${lerpAlpha(isDark ? 0.62 : 0.52, 0.10).toFixed(3)})`;
      ctx.lineWidth = isFocusEdge ? 2.3 : 1.45;
    } else if (e.kind === 'diary') {
      pulseRgb = isDark ? '232, 121, 249' : '192, 38, 211';
      ctx.setLineDash([2, 3]);
      ctx.strokeStyle = `rgba(${isDark ? '232, 121, 249' : '192, 38, 211'}, ${(isFocusEdge ? 0.86 : lerpAlpha(0.32, 0.07)).toFixed(3)})`;
      ctx.lineWidth = 1.05;
    } else {
      pulseRgb = isDark ? '56, 189, 248' : '37, 99, 235';
      ctx.strokeStyle = isFocusEdge
        ? (isDark ? 'rgba(110, 231, 183, 0.84)' : 'rgba(5, 150, 105, 0.80)')
        : `rgba(${isDark ? '148, 163, 184' : '100, 116, 139'}, ${lerpAlpha(0.25, 0.06).toFixed(3)})`;
      ctx.lineWidth = isFocusEdge ? 1.55 : 0.9;
    }
    const isDimmed = searchDim || focusDimFactor > 0.5;
    ctx.beginPath();
    ctx.moveTo(s.x, s.y);
    ctx.lineTo(t.x, t.y);
    ctx.stroke();
    ctx.restore();

    // 点击节点后沿所有相连星轨发射的光子流光波
    if (pulseProgress >= 0 && (e.source === pulseOrigin || e.target === pulseOrigin)) {
      const fromNd = e.source === pulseOrigin ? s : t;
      const toNd = e.source === pulseOrigin ? t : s;
      const easeP = 1 - Math.pow(1 - pulseProgress, 2.4);
      const tailP = Math.max(0, easeP - 0.24);
      const hx = fromNd.x + (toNd.x - fromNd.x) * easeP;
      const hy = fromNd.y + (toNd.y - fromNd.y) * easeP;
      const tx = fromNd.x + (toNd.x - fromNd.x) * tailP;
      const ty = fromNd.y + (toNd.y - fromNd.y) * tailP;
      const fade = (1 - pulseProgress) * 0.95;

      ctx.save();
      ctx.strokeStyle = `rgba(${pulseRgb}, ${fade})`;
      ctx.lineWidth = 2.6;
      ctx.beginPath();
      ctx.moveTo(tx, ty);
      ctx.lineTo(hx, hy);
      ctx.stroke();

      const pg = ctx.createRadialGradient(hx, hy, 0.4, hx, hy, 7.5);
      pg.addColorStop(0, `rgba(255, 255, 255, ${fade})`);
      pg.addColorStop(0.45, `rgba(${pulseRgb}, ${fade * 0.85})`);
      pg.addColorStop(1, `rgba(${pulseRgb}, 0)`);
      ctx.fillStyle = pg;
      ctx.beginPath();
      ctx.arc(hx, hy, 7.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    if (e.label && (isFocusEdge || (e.kind === 'relation' && memStarmapState.scale >= 1.55 && !isDimmed))) {
      edgeLabelCandidates.push({
        label: e.label,
        kind: e.kind,
        mx: (s.x + t.x) * 0.5,
        my: (s.y + t.y) * 0.5,
        isFocusEdge,
      });
    }
  }

  // 2.5 点击节点的双层星环冲击波涟漪与星尘迸发
  if (Array.isArray(memStarmapState.ripples) && memStarmapState.ripples.length) {
    for (const rp of memStarmapState.ripples) {
      const age = nowMs - rp.bornAt;
      if (age < 0 || age > 720) continue;
      const p = age / 720;
      const easeOut = 1 - Math.pow(1 - p, 3);
      const fade = Math.pow(1 - p, 1.65);
      const outerR = rp.baseR + easeOut * (rp.baseR * 2.9 + 28);
      const innerR = rp.baseR * 0.9 + Math.min(1, p * 1.45) * (rp.baseR * 1.65 + 14);

      ctx.save();
      ctx.strokeStyle = rp.color || '#38bdf8';
      ctx.globalAlpha = fade * 0.82;
      ctx.lineWidth = Math.max(0.8, 2.5 * (1 - p));
      ctx.beginPath();
      ctx.arc(rp.x, rp.y, outerR, 0, Math.PI * 2);
      ctx.stroke();

      if (p < 0.72) {
        ctx.strokeStyle = isDark ? '#ffffff' : (rp.color || '#2563eb');
        ctx.globalAlpha = (1 - p / 0.72) * 0.65;
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.arc(rp.x, rp.y, innerR, 0, Math.PI * 2);
        ctx.stroke();
      }

      if (Array.isArray(rp.sparks)) {
        for (const sp of rp.sparks) {
          const dist = rp.baseR * 0.8 + easeOut * sp.dist;
          const sx = rp.x + Math.cos(sp.ang) * dist;
          const sy = rp.y + Math.sin(sp.ang) * dist;
          ctx.fillStyle = sp.white ? (isDark ? '#ffffff' : '#3b82f6') : (rp.color || '#38bdf8');
          ctx.globalAlpha = fade * 0.9;
          ctx.beginPath();
          ctx.arc(sx, sy, sp.r * (1 - p * 0.55), 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.restore();
    }
  }

  // 3. 节点渲染（Z-Order：毛球/手账 -> 群友头像 -> 猫窝中心 -> 聚焦高亮）
  const scale = memStarmapState.scale;
  const nodeDrawList = [];
  for (const nd of memStarmapState.nodes) {
    if (!isStarmapNodeVisible(nd)) continue;
    const isHovered = nd.id === memStarmapState.hoveredId;
    const isSelected = nd.id === memStarmapState.selectedId;
    const isFocusTarget = nd.id === focusId;
    const isNeighbor = Boolean(focusNeighbors && focusNeighbors.has(nd.id));
    const isSearchHit = Boolean(qLow && nodeMatchesStarmapSearch(nd, qLow));
    const searchDimNode = Boolean(qLow && !matchedIds.has(nd.id));
    const focusDimNode = (focusId && !isHovered && !isSelected && !isFocusTarget && !isNeighbor) ? focusMix : 0;
    const dimWeight = searchDimNode ? 1 : focusDimNode;
    const dimmed = dimWeight > 0.55;
    const zPrio = (isHovered || isSelected || isSearchHit)
      ? 3
      : (nd.type === 'group' ? 2 : (nd.type === 'member' ? 1 : 0));
    nodeDrawList.push({ nd, isHovered, isSelected, isSearchHit, dimmed, dimWeight, zPrio });
  }
  nodeDrawList.sort((a, b) => a.zPrio - b.zPrio);

  for (const item of nodeDrawList) {
    const { nd, isHovered, isSelected, isSearchHit, dimmed, dimWeight } = item;
    const baseColor = starmapNodeColor(nd, isDark);
    const fullAlpha = Math.min(1, Math.max(0.48, Number(nd.brightness) || 0.88));
    const alpha = fullAlpha - (fullAlpha - 0.18) * (dimWeight || 0);
    const restMult = isSelected ? 1.26 : (isHovered ? 1.16 : 1);
    const springMult = Number.isFinite(nd._renderScale) ? nd._renderScale : restMult;
    const r = Math.max(2.5, (Number(nd.radius) || 6) * springMult);

    ctx.save();
    ctx.globalAlpha = alpha;

    // 柔和恒星光晕
    if (!dimmed || isSearchHit) {
      const glowR = r * (nd.type === 'group' ? 2.85 : (nd.isOwner ? 2.75 : (isSelected ? 2.6 : 2.25)));
      const grad = ctx.createRadialGradient(nd.x, nd.y, r * 0.22, nd.x, nd.y, glowR);
      grad.addColorStop(0, baseColor);
      grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.save();
      ctx.globalAlpha = alpha * (isSelected || isHovered ? 0.62 : 0.46);
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(nd.x, nd.y, glowR, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    if (nd.type === 'member') {
      const avatarImg = (r * scale >= 6.2) ? ensureStarmapAvatarImage(nd.userId) : null;
      if (avatarImg) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(nd.x, nd.y, r, 0, Math.PI * 2);
        ctx.closePath();
        ctx.clip();
        ctx.drawImage(avatarImg, nd.x - r, nd.y - r, r * 2, r * 2);
        ctx.restore();
      } else {
        ctx.fillStyle = baseColor;
        ctx.beginPath();
        ctx.arc(nd.x, nd.y, r, 0, Math.PI * 2);
        ctx.fill();
        if (r >= 7.5) {
          const initChar = String(nd.label || nd.userId || '?').trim().slice(0, 1).toUpperCase();
          ctx.font = `600 ${Math.round(r * 0.92)}px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillStyle = '#ffffff';
          ctx.fillText(initChar, nd.x, nd.y + 0.5);
        }
      }
      // 六阶好感度外环 + 主人双金环
      ctx.lineWidth = nd.isOwner ? 2.6 : 2.05;
      ctx.strokeStyle = baseColor;
      ctx.beginPath();
      ctx.arc(nd.x, nd.y, r + 0.8, 0, Math.PI * 2);
      ctx.stroke();
      if (nd.isOwner) {
        ctx.save();
        ctx.setLineDash([3, 2.5]);
        ctx.lineWidth = 1.3;
        ctx.strokeStyle = '#fde68a';
        ctx.beginPath();
        ctx.arc(nd.x, nd.y, r + 4.2, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
        ctx.font = '11px -apple-system, BlinkMacSystemFont, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('👑', nd.x, nd.y - r - 4);
      }
    } else if (nd.type === 'group') {
      ctx.fillStyle = baseColor;
      ctx.beginPath();
      ctx.arc(nd.x, nd.y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.lineWidth = 2.1;
      ctx.strokeStyle = '#fef3c7';
      ctx.stroke();
      ctx.font = `${Math.max(11, Math.round(r * 0.88))}px -apple-system, BlinkMacSystemFont, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(nd.groupId === 'global' ? '🌐' : '🐾', nd.x, nd.y + 0.5);
    } else if (nd.type === 'fact' && (Number(nd.importance) || 3) >= 5) {
      ctx.fillStyle = baseColor;
      drawStarmapDiamond(ctx, nd.x, nd.y, r);
      ctx.fill();
    } else if (nd.type === 'wiki') {
      ctx.fillStyle = baseColor;
      const s = r * 1.65;
      ctx.beginPath();
      if (typeof ctx.roundRect === 'function') {
        ctx.roundRect(nd.x - s * 0.5, nd.y - s * 0.5, s, s, 3.5);
      } else {
        ctx.rect(nd.x - s * 0.5, nd.y - s * 0.5, s, s);
      }
      ctx.fill();
    } else {
      ctx.fillStyle = baseColor;
      ctx.beginPath();
      ctx.arc(nd.x, nd.y, r, 0, Math.PI * 2);
      ctx.fill();
      if (nd.noInject) {
        ctx.lineWidth = 1.4;
        ctx.strokeStyle = '#e0e7ff';
        ctx.stroke();
      }
    }

    if (isSelected || isHovered || isSearchHit) {
      const selR = r + (nd.isOwner ? 6.2 : 3.8);
      ctx.lineWidth = isSelected ? 2.2 : 1.6;
      ctx.strokeStyle = isSearchHit ? '#f59e0b' : (isDark ? '#ffffff' : '#2563eb');
      ctx.beginPath();
      ctx.arc(nd.x, nd.y, selR, 0, Math.PI * 2);
      ctx.stroke();

      if (isSelected) {
        ctx.save();
        const rot = (nowMs * 0.0012) % (Math.PI * 2);
        ctx.translate(nd.x, nd.y);
        ctx.rotate(rot);
        ctx.setLineDash([4.5, 4.5]);
        ctx.lineWidth = 1.25;
        ctx.strokeStyle = baseColor;
        ctx.beginPath();
        ctx.arc(0, 0, selR + 4.2, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
    }
    ctx.restore();
  }

  // 4. 独立标签碰撞避让层（深空高对比星辰白字 + 宇宙墨蓝描边）
  const placedLabelBoxes = [];
  const tryReserveLabelBox = (cx, bottomY, textW, textH, force = false) => {
    const padX = 4 / Math.max(0.4, scale);
    const padY = 2.5 / Math.max(0.4, scale);
    const box = {
      x1: cx - textW * 0.5 - padX,
      y1: bottomY - textH - padY,
      x2: cx + textW * 0.5 + padX,
      y2: bottomY + padY,
    };
    if (!force) {
      for (const prev of placedLabelBoxes) {
        if (box.x1 < prev.x2 && box.x2 > prev.x1 && box.y1 < prev.y2 && box.y2 > prev.y1) {
          return false;
        }
      }
    }
    placedLabelBoxes.push(box);
    return true;
  };

  const nodeLabelCandidates = [];
  for (const item of nodeDrawList) {
    const { nd, isHovered, isSelected, isSearchHit, dimmed } = item;
    if (!nd.label) continue;
    const isCoreMember = nd.type === 'member' && (nd.isOwner || (Number(nd.affinity) || 0) >= 35 || (Number(nd.msgCount) || 0) >= 12);
    const showLabel = nd.type === 'group'
      || isHovered
      || isSelected
      || isSearchHit
      || isCoreMember
      || (nd.type === 'member' && scale >= 0.84)
      || ((nd.type === 'fact' || nd.type === 'wiki') && scale >= 1.35 && !dimmed);
    if (!showLabel) continue;
    const isFocused = isHovered || isSelected || isSearchHit;
    const prio = isFocused
      ? 4000
      : (nd.type === 'group'
          ? 3000
          : (nd.type === 'member'
              ? ((nd.isOwner ? 2000 : 1000) + Math.max(0, Number(nd.affinity) || 0) * 5 + Math.min(200, Number(nd.msgCount) || 0))
              : 100));
    const baseR = Number(nd.radius) || 6;
    const curMult = Number.isFinite(nd._renderScale) ? nd._renderScale : (isHovered || isSelected ? 1.22 : 1);
    nodeLabelCandidates.push({
      nd,
      isFocused,
      dimmed,
      prio,
      baseR,
      r: baseR * curMult,
    });
  }
  nodeLabelCandidates.sort((a, b) => b.prio - a.prio);

  for (const item of nodeLabelCandidates) {
    const { nd, isFocused, dimmed, baseR, r } = item;
    ctx.save();
    ctx.font = `${nd.type === 'group' ? '600 12px' : (isFocused ? '600 11.5px' : '500 11px')} -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    const lbl = nd.label.length > 16 ? `${nd.label.slice(0, 15)}…` : nd.label;
    const reserveTy = nd.y + baseR + 13.5;
    const ty = nd.y + r + 13.5;
    const tw = ctx.measureText(lbl).width;
    const th = nd.type === 'group' ? 12 : 11;
    if (!tryReserveLabelBox(nd.x, reserveTy, tw, th, isFocused || nd.type === 'group')) {
      ctx.restore();
      continue;
    }
    ctx.lineWidth = 3.1;
    ctx.lineJoin = 'round';
    ctx.strokeStyle = isDark ? 'rgba(4, 7, 20, 0.92)' : 'rgba(255, 255, 255, 0.94)';
    ctx.strokeText(lbl, nd.x, ty);
    ctx.fillStyle = dimmed
      ? (isDark ? 'rgba(148, 163, 184, 0.42)' : 'rgba(100, 116, 139, 0.45)')
      : (isDark
          ? (isFocused ? '#ffffff' : (nd.type === 'group' ? '#fef3c7' : '#f1f5f9'))
          : (isFocused ? '#020617' : (nd.type === 'group' ? '#92400e' : '#0f172a')));
    ctx.fillText(lbl, nd.x, ty);
    ctx.restore();
  }

  edgeLabelCandidates.sort((a, b) => Number(b.isFocusEdge) - Number(a.isFocusEdge));
  for (const el of edgeLabelCandidates) {
    ctx.save();
    ctx.font = '10.5px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    const ty = el.my - 4;
    const tw = ctx.measureText(el.label).width;
    if (!tryReserveLabelBox(el.mx, ty, tw, 11, false)) {
      ctx.restore();
      continue;
    }
    ctx.lineWidth = 2.8;
    ctx.lineJoin = 'round';
    ctx.strokeStyle = isDark ? 'rgba(4, 7, 20, 0.92)' : 'rgba(255, 255, 255, 0.94)';
    ctx.strokeText(el.label, el.mx, ty);
    ctx.fillStyle = isDark
      ? (el.kind === 'shared_topic' ? '#e9d5ff' : '#fbcfe8')
      : (el.kind === 'shared_topic' ? '#6d28d9' : '#be185d');
    ctx.fillText(el.label, el.mx, ty);
    ctx.restore();
  }

  ctx.restore();
  syncStarmapZoomReadout();
}

function stepMemStarmapVisualSprings(dtSec, nowMs) {
  let active = false;
  const dt = Math.min(0.034, Math.max(0.004, dtSec));

  // 1) 相机弹簧（连续缩放采用 Apple .snappy 近临界紧致阻尼 zeta≈0.83，点击飞行对焦采用 .smooth 临界阻尼 zeta≈0.96 零晃动）
  if (memStarmapState.camMode === 'zoom') {
    const curLog = Math.log(Math.max(0.2, memStarmapState.scale));
    const tgtLog = Math.log(Math.max(0.2, memStarmapState.targetScale));
    const diff = tgtLog - curLog;
    memStarmapState.logScaleVel += (diff * 300 - memStarmapState.logScaleVel * 28.8) * dt;
    const nextLog = curLog + memStarmapState.logScaleVel * dt;
    const nextScale = Math.min(3.8, Math.max(0.28, Math.exp(nextLog)));
    memStarmapState.scale = nextScale;
    memStarmapState.panX = memStarmapState.zoomAnchorSx - memStarmapState.zoomAnchorWx * nextScale;
    memStarmapState.panY = memStarmapState.zoomAnchorSy - memStarmapState.zoomAnchorWy * nextScale;
    memStarmapState.targetPanX = memStarmapState.panX;
    memStarmapState.targetPanY = memStarmapState.panY;
    if (Math.abs(diff) > 0.0006 || Math.abs(memStarmapState.logScaleVel) > 0.004) {
      active = true;
    } else {
      memStarmapState.scale = memStarmapState.targetScale;
      memStarmapState.panX = memStarmapState.zoomAnchorSx - memStarmapState.zoomAnchorWx * memStarmapState.scale;
      memStarmapState.panY = memStarmapState.zoomAnchorSy - memStarmapState.zoomAnchorWy * memStarmapState.scale;
      memStarmapState.logScaleVel = 0;
      memStarmapState.camMode = 'idle';
    }
  } else if (memStarmapState.camMode === 'fly') {
    const dx = memStarmapState.targetPanX - memStarmapState.panX;
    const dy = memStarmapState.targetPanY - memStarmapState.panY;
    const ds = memStarmapState.targetScale - memStarmapState.scale;
    const k = 260;
    const d = 30.8;
    memStarmapState.panVelX += (dx * k - memStarmapState.panVelX * d) * dt;
    memStarmapState.panVelY += (dy * k - memStarmapState.panVelY * d) * dt;
    memStarmapState.scaleVel += (ds * 270 - memStarmapState.scaleVel * 31.2) * dt;
    memStarmapState.panX += memStarmapState.panVelX * dt;
    memStarmapState.panY += memStarmapState.panVelY * dt;
    memStarmapState.scale = Math.min(3.8, Math.max(0.28, memStarmapState.scale + memStarmapState.scaleVel * dt));
    if (
      Math.hypot(dx, dy) > 0.35
      || Math.hypot(memStarmapState.panVelX, memStarmapState.panVelY) > 2.2
      || Math.abs(ds) > 0.0008
      || Math.abs(memStarmapState.scaleVel) > 0.005
    ) {
      active = true;
    } else {
      memStarmapState.panX = memStarmapState.targetPanX;
      memStarmapState.panY = memStarmapState.targetPanY;
      memStarmapState.scale = memStarmapState.targetScale;
      memStarmapState.panVelX = 0;
      memStarmapState.panVelY = 0;
      memStarmapState.scaleVel = 0;
      memStarmapState.camMode = 'idle';
    }
  }

  // 2) 节点个体弹性按压 / 悬停 / 点击 Q 弹绽放
  const qLow = memStarmapState.search.trim().toLowerCase();
  for (const nd of memStarmapState.nodes) {
    if (!isStarmapNodeVisible(nd)) continue;
    const isPressed = nd.id === memStarmapState.pressedId;
    const isSelected = nd.id === memStarmapState.selectedId;
    const isHovered = nd.id === memStarmapState.hoveredId;
    const isHit = Boolean(qLow && nodeMatchesStarmapSearch(nd, qLow));
    const targetMult = isPressed
      ? 0.86
      : (isSelected ? 1.28 : (isHovered ? 1.16 : (isHit ? 1.12 : 1)));
    const cur = Number.isFinite(nd._renderScale) ? nd._renderScale : targetMult;
    let vel = Number.isFinite(nd._scaleVel) ? nd._scaleVel : 0;
    const diff = targetMult - cur;
    if (Math.abs(diff) > 0.002 || Math.abs(vel) > 0.012) {
      vel += (diff * 340 - vel * 18.5) * dt;
      nd._renderScale = Math.max(0.45, Math.min(1.85, cur + vel * dt));
      nd._scaleVel = vel;
      active = true;
    } else {
      nd._renderScale = targetMult;
      nd._scaleVel = 0;
    }
  }

  // 3) 点击冲击波涟漪、相连星轨光子流光生命周期与聚焦遮罩平滑插值
  const wantFocusMix = (memStarmapState.hoveredId || memStarmapState.selectedId) ? 1 : 0;
  if (memStarmapState.hoveredId || memStarmapState.selectedId) {
    memStarmapState.activeFocusId = memStarmapState.hoveredId || memStarmapState.selectedId;
  }
  const curFocusMix = Number(memStarmapState.focusMix) || 0;
  if (Math.abs(wantFocusMix - curFocusMix) > 0.006) {
    const blend = 1 - Math.exp(-dt * 18);
    memStarmapState.focusMix = curFocusMix + (wantFocusMix - curFocusMix) * blend;
    active = true;
  } else {
    memStarmapState.focusMix = wantFocusMix;
    if (wantFocusMix === 0) memStarmapState.activeFocusId = '';
  }

  if (Array.isArray(memStarmapState.ripples) && memStarmapState.ripples.length) {
    memStarmapState.ripples = memStarmapState.ripples.filter((rp) => (nowMs - rp.bornAt) <= 720);
    if (memStarmapState.ripples.length > 0) active = true;
  }
  if (memStarmapState.edgePulseOriginId && (nowMs - memStarmapState.edgePulseAt) <= 660) {
    active = true;
  } else if (memStarmapState.edgePulseOriginId) {
    memStarmapState.edgePulseOriginId = '';
  }

  return active;
}

function ensureMemStarmapAnimLoop() {
  if (memStarmapState.rafId) return;
  memStarmapState.lastTickMs = starmapNowMs();
  const tick = () => {
    memStarmapState.rafId = 0;
    if (memUiState.topTab !== 'starmap') {
      memStarmapState.simStepsLeft = 0;
      return;
    }
    const nowMs = starmapNowMs();
    const dtSec = memStarmapState.lastTickMs > 0 ? (nowMs - memStarmapState.lastTickMs) / 1000 : 0.016;
    memStarmapState.lastTickMs = nowMs;

    if (memStarmapState.simStepsLeft > 0) {
      stepMemStarmapPhysics(0.24);
      memStarmapState.simStepsLeft -= 1;
    }
    const visualBusy = stepMemStarmapVisualSprings(dtSec, nowMs);
    const highRate = Boolean(memStarmapState.simStepsLeft > 0 || memStarmapState.dragNode || memStarmapState.panning || visualBusy);
    const ambientOk = isMemStarmapAmbientEligible();

    if (highRate || (nowMs - (memStarmapState.lastAmbientDrawMs || 0)) >= 15.5) {
      memStarmapState.lastAmbientDrawMs = nowMs;
      drawMemStarmapFrame();
    }
    if (highRate || ambientOk) {
      memStarmapState.rafId = requestAnimationFrame(tick);
    } else {
      memStarmapState.lastTickMs = 0;
    }
  };
  memStarmapState.rafId = requestAnimationFrame(tick);
}
window.ensureMemStarmapAnimLoop = ensureMemStarmapAnimLoop;

function scheduleMemStarmapSettle(steps = 42) {
  memStarmapState.simStepsLeft = Math.max(memStarmapState.simStepsLeft, steps);
  ensureMemStarmapAnimLoop();
}

function zoomMemStarmapAt(factor, anchorSx, anchorSy) {
  const sx = Number.isFinite(anchorSx) ? anchorSx : (memStarmapState.width || 720) * 0.5;
  const sy = Number.isFinite(anchorSy) ? anchorSy : (memStarmapState.height || 500) * 0.5;
  const keepAnchor = memStarmapState.camMode === 'zoom'
    && Math.hypot(sx - memStarmapState.zoomAnchorSx, sy - memStarmapState.zoomAnchorSy) < 22;
  if (!keepAnchor) {
    memStarmapState.zoomAnchorSx = sx;
    memStarmapState.zoomAnchorSy = sy;
    memStarmapState.zoomAnchorWx = (sx - memStarmapState.panX) / memStarmapState.scale;
    memStarmapState.zoomAnchorWy = (sy - memStarmapState.panY) / memStarmapState.scale;
    memStarmapState.targetScale = memStarmapState.scale;
  }
  const baseTarget = memStarmapState.camMode === 'zoom' ? memStarmapState.targetScale : memStarmapState.scale;
  const nextTarget = Math.min(3.2, Math.max(0.35, baseTarget * factor));
  // 触及上下边界时注入轻微橡皮筋回弹速度，正常区间平滑累积弹簧势能
  if ((factor > 1 && baseTarget >= 3.19) || (factor < 1 && baseTarget <= 0.351)) {
    memStarmapState.logScaleVel += (factor > 1 ? 0.45 : -0.45);
  }
  memStarmapState.targetScale = nextTarget;
  memStarmapState.camMode = 'zoom';
  ensureMemStarmapAnimLoop();
}

function flyMemStarmapCameraTo(targetPanX, targetPanY, targetScale) {
  memStarmapState.targetScale = Math.min(3.2, Math.max(0.35, Number(targetScale) || memStarmapState.scale));
  memStarmapState.targetPanX = Number(targetPanX) || 0;
  memStarmapState.targetPanY = Number(targetPanY) || 0;
  memStarmapState.camMode = 'fly';
  ensureMemStarmapAnimLoop();
}

function animateMemStarmapToFit(padding = 44) {
  const fit = computeMemStarmapFitBox(padding);
  flyMemStarmapCameraTo(fit.panX, fit.panY, fit.scale);
}

function triggerMemStarmapNodeClickFx(nd, { focusCamera = 'edge', zoomIn = false } = {}) {
  if (!nd) return;
  const nowMs = starmapNowMs();
  const baseColor = starmapNodeColor(nd, true);
  const baseR = Number(nd.radius) || 8;

  // 1) 主节点 Q 弹绽放脉冲 + 一跳邻居节点微弹共鸣
  nd._scaleVel = (Number(nd._scaleVel) || 0) + 6.4;
  const nbs = memStarmapState.neighborsById.get(nd.id);
  if (nbs) {
    for (const nbId of nbs) {
      const nb = memStarmapState.nodeById.get(nbId);
      if (nb && isStarmapNodeVisible(nb)) {
        nb._scaleVel = (Number(nb._scaleVel) || 0) + 2.3;
      }
    }
  }

  // 2) 双层星环冲击波涟漪 + 8 颗飞散星尘
  const sparks = [];
  for (let i = 0; i < 8; i += 1) {
    const ang = (i * Math.PI * 2) / 8 + (nowMs % 17) * 0.04;
    sparks.push({
      ang,
      dist: baseR * 1.8 + 18 + (i % 3) * 10,
      r: 1.4 + (i % 2) * 0.8,
      white: i % 2 === 0,
    });
  }
  memStarmapState.ripples.push({
    x: nd.x,
    y: nd.y,
    baseR,
    color: baseColor,
    bornAt: nowMs,
    sparks,
  });
  if (memStarmapState.ripples.length > 6) {
    memStarmapState.ripples.shift();
  }

  // 3) 沿所有相连羁绊星轨发射光子流光脉冲
  memStarmapState.edgePulseOriginId = nd.id;
  memStarmapState.edgePulseAt = nowMs;

  // 4) 镜头弹性联动对焦
  const w = memStarmapState.width || 720;
  const h = memStarmapState.height || 500;
  if (zoomIn || focusCamera === 'center') {
    const nextScale = zoomIn
      ? Math.min(2.2, Math.max(memStarmapState.scale * 1.28, 1.32))
      : memStarmapState.scale;
    flyMemStarmapCameraTo(
      w * 0.5 - nd.x * nextScale,
      h * 0.5 - nd.y * nextScale,
      nextScale,
    );
  } else if (focusCamera === 'edge') {
    const sx = nd.x * memStarmapState.scale + memStarmapState.panX;
    const sy = nd.y * memStarmapState.scale + memStarmapState.panY;
    const marginX = w * 0.20;
    const marginY = h * 0.20;
    const nearEdge = sx < marginX || sx > (w - marginX) || sy < marginY || sy > (h - marginY);
    const pullRatio = nearEdge ? 0.72 : 0.16;
    const idealPanX = w * 0.5 - nd.x * memStarmapState.scale;
    const idealPanY = h * 0.5 - nd.y * memStarmapState.scale;
    flyMemStarmapCameraTo(
      memStarmapState.panX + (idealPanX - memStarmapState.panX) * pullRatio,
      memStarmapState.panY + (idealPanY - memStarmapState.panY) * pullRatio,
      memStarmapState.scale,
    );
  } else {
    ensureMemStarmapAnimLoop();
  }
}

function pulseMemStarmapInspector(box) {
  if (!box || !box.classList) return;
  box.classList.remove('is-inspector-pop');
  if (typeof box.offsetWidth === 'number') void box.offsetWidth;
  box.classList.add('is-inspector-pop');
}

function pickMemStarmapNodeAt(clientX, clientY) {
  const canvas = document.getElementById('memStarmapCanvas');
  if (!canvas) return null;
  const rect = canvas.getBoundingClientRect();
  const sx = clientX - rect.left;
  const sy = clientY - rect.top;
  const wx = (sx - memStarmapState.panX) / memStarmapState.scale;
  const wy = (sy - memStarmapState.panY) / memStarmapState.scale;
  let best = null;
  let bestPrio = -1;
  let bestDist = Infinity;
  for (let i = memStarmapState.nodes.length - 1; i >= 0; i -= 1) {
    const nd = memStarmapState.nodes[i];
    if (!isStarmapNodeVisible(nd)) continue;
    const mult = Math.max(1, Number(nd._renderScale) || 1);
    const hitR = Math.max(10, (Number(nd.radius) || 6) * mult + 5);
    const d = Math.hypot(wx - nd.x, wy - nd.y);
    if (d > hitR) continue;
    const prio = nd.type === 'group' ? 2 : (nd.type === 'member' ? 1 : 0);
    if (prio > bestPrio || (prio === bestPrio && d < bestDist)) {
      best = nd;
      bestPrio = prio;
      bestDist = d;
    }
  }
  return best;
}

function renderMemStarmapInspector(nd, { animate = true } = {}) {
  const box = document.getElementById('memStarmapInspector');
  if (!box) return;
  if (!nd || !isStarmapNodeVisible(nd)) {
    const wasEmpty = memStarmapState.inspectorModeSig === '__empty__' && box.children && box.children.length > 0;
    memStarmapState.inspectorModeSig = '__empty__';
    if (!wasEmpty) {
      box.innerHTML = '<div class="mem-empty-hint">🐾 点击图谱中任意头像或记忆毛球，查看好感羁绊、近期原话，或直接在侧栏置顶 ★5 核心记忆与永久卡。</div>';
      if (animate) pulseMemStarmapInspector(box);
    }
    return;
  }
  const nextSig = String(nd.id || '');
  const changedNode = memStarmapState.inspectorModeSig !== nextSig;
  memStarmapState.inspectorModeSig = nextSig;
  if (animate && changedNode) pulseMemStarmapInspector(box);
  const connEdges = memStarmapState.edges.filter((e) => isStarmapEdgeVisible(e) && (e.source === nd.id || e.target === nd.id));
  const neighborPills = connEdges.slice(0, 12).map((e) => {
    const otherId = e.source === nd.id ? e.target : e.source;
    const other = memStarmapState.nodeById.get(otherId);
    if (!other) return '';
    const kindIcon = e.kind === 'shared_topic' ? '🟣' : (e.kind === 'relation' ? '💗' : '🧶');
    return `<button type="button" class="mem-filter-pill" data-star-focus="${esc(other.id)}" style="font-size:11px;margin:2px">${kindIcon} ${esc(e.label ? `${e.label}: ` : '')}${esc(String(other.label || '').slice(0, 16))}</button>`;
  }).join('');

  if (nd.type === 'member') {
    const tagsHtml = Array.isArray(nd.tags) && nd.tags.length
      ? nd.tags.map((t) => `<span class="mem-cat-pill">#${esc(t)}</span>`).join(' ')
      : '<span class="meta">暂无兴趣标签</span>';
    const quotesHtml = Array.isArray(nd.recentQuotes) && nd.recentQuotes.length
      ? nd.recentQuotes.map((q) => `<div style="font-size:12px;padding:5px 8px;border-radius:8px;background:rgba(148,163,184,0.08)">“${esc(q.text)}” <span class="meta">· ${formatMemTime(q.createdAt)}</span></div>`).join('')
      : '<div class="meta">暂无近期原话快照</div>';
    const ownerPill = nd.isOwner ? '<span class="pill y" style="margin-left:4px">👑 主人</span>' : '';
    box.innerHTML = `
      <div style="display:flex;align-items:center;gap:10px">
        ${renderMemAvatarHtml(nd.userId, nd.label, false)}
        <div style="min-width:0">
          <div style="font-weight:700;font-size:14px">${esc(nd.label)}${ownerPill}</div>
          <div class="meta">QQ ${esc(nd.userId)} · 发言 ${nd.msgCount || 0} 条</div>
        </div>
      </div>
      <div>${renderAffectionBadgeHtml(nd.affinity, false, true)} <span class="meta">信任 ${nd.trust ?? 0} · 亲密 ${nd.intimacy ?? 0}</span></div>
      ${nd.relation ? `<div style="font-size:12.5px"><b>羁绊定位：</b>${esc(nd.relation)}</div>` : ''}
      ${nd.summary ? `<div style="font-size:12.5px;line-height:1.55">${esc(nd.summary)}</div>` : ''}
      <div>${tagsHtml}</div>
      <div><strong style="font-size:12px">💬 近期原话回响</strong><div style="display:flex;flex-direction:column;gap:5px;margin-top:5px">${quotesHtml}</div></div>
      ${neighborPills ? `<div><strong style="font-size:12px">🐾 相连羁绊与记忆 (${connEdges.length})</strong><div style="margin-top:4px">${neighborPills}</div></div>` : ''}
      <button type="button" class="small primary" id="memStarmapOpenMemberBtn">📂 打开完整记忆档案</button>`;
    bindAvatarFallbacks(box);
    document.getElementById('memStarmapOpenMemberBtn')?.addEventListener('click', () => {
      memUiState.groupId = String(nd.groupId || '');
      const gSel = document.getElementById('memGroupFilter');
      if (gSel) gSel.value = memUiState.groupId;
      memUiState.filter = 'all';
      memUiState.selectedKey = `${nd.groupId}:${nd.userId}`;
      memUiState.memberDetail = null;
      setMemTopTab('users');
      renderMemMemberList();
    });
  } else if (nd.type === 'fact') {
    const isStar5 = (Number(nd.importance) || 3) >= 5;
    const clarityBadges = formatMemClarityBadgeHtml(nd);
    const retPct = Number.isFinite(Number(nd.retentionScore)) ? Math.round(Number(nd.retentionScore) * 100) : 100;
    const degradedHint = (nd.clarityTier === 'fuzzy' || nd.clarityTier === 'trace')
      ? `<div class="meta" style="padding:6px 8px;border-radius:8px;background:rgba(245,158,11,0.09)">💡 此记忆当前处于「${esc(nd.clarityLabel || nd.clarityTier)}」降级态，猫猫主动通过 lookup 回想命中后将自动升温回鲜明。</div>`
      : '';
    box.innerHTML = `
      <div style="display:flex;flex-wrap:wrap;align-items:center;gap:4px"><span class="mem-cat-pill">${esc(nd.category || '事实')}</span> ${clarityBadges} ${isStar5 ? '<span class="mem-kind-pill apple-badge-amber">★5 核心</span>' : ''} ${nd.noInject ? '<span class="mem-kind-pill apple-badge-indigo">📌 永久卡</span>' : ''} <b>#${nd.factId}</b></div>
      <div style="font-size:13px;line-height:1.6;font-weight:500">${esc(nd.content || nd.label)}</div>
      <div><div class="meta">保留度 ${retPct}% · 重要度 ★${nd.importance || 3} · 印证 ×${nd.hits || 1}${nd.factKey ? ` · 属性键: ${esc(nd.factKey)}` : ''}</div><div class="mem-retention-meter" aria-hidden="true"><i style="width:${Math.max(8, Math.min(100, retPct))}%"></i></div></div>
      ${degradedHint}
      <div class="meta">作用域：${esc(nd.scope || 'global')} · 更新 ${formatMemTime(nd.updatedAt)}</div>
      <div class="row" style="gap:6px;flex-wrap:wrap;margin-top:2px">
        <button type="button" class="small${isStar5 ? '' : ' primary'}" id="memStarFactToggleStar5Btn">${isStar5 ? '☆ 取消 ★5 核心' : '⭐ 设为 ★5 核心'}</button>
        <button type="button" class="small" id="memStarFactTogglePinBtn">${nd.noInject ? '📤 恢复自动注入' : '📌 设为永久卡'}</button>
        <button type="button" class="small" id="memStarFactEditToggleBtn">✏️ 编辑</button>
        <button type="button" class="small is-subtle-danger" id="memStarFactArchiveBtn">归档</button>
      </div>
      <div id="memStarFactEditBox" hidden style="display:flex;flex-direction:column;gap:6px;padding:8px;border-radius:10px;background:rgba(148,163,184,0.09)">
        <input type="text" id="memStarFactKeyInp" value="${esc(nd.factKey || '')}" placeholder="属性键（可选，如 居住城市）">
        <textarea id="memStarFactContentInp" rows="3" placeholder="记忆正文（4~500 字）" style="width:100%;resize:vertical">${esc(nd.content || nd.label || '')}</textarea>
        <button type="button" class="small primary" id="memStarFactSaveBtn">💾 保存修改</button>
      </div>
      ${neighborPills ? `<div><strong style="font-size:12px">🐾 关联人物与同好共鸣</strong><div style="margin-top:4px">${neighborPills}</div></div>` : ''}`;

    const editBox = document.getElementById('memStarFactEditBox');
    if (editBox) editBox.style.display = 'none';
    document.getElementById('memStarFactEditToggleBtn')?.addEventListener('click', () => {
      if (!editBox) return;
      const nextHidden = !editBox.hidden;
      editBox.hidden = nextHidden;
      editBox.style.display = nextHidden ? 'none' : 'flex';
    });
    document.getElementById('memStarFactToggleStar5Btn')?.addEventListener('click', async function () {
      this.disabled = true;
      try {
        const nextImp = isStar5 ? 3 : 5;
        const res = await api('/api/memory-v2/fact-update', 'POST', { id: nd.factId, importance: nextImp });
        if (res?.ok) {
          nd.importance = nextImp;
          nd.radius = Math.round((3.4 + nextImp * 0.65 + (nd.noInject ? 0.8 : 0)) * 10) / 10;
          showConsoleToast(nextImp >= 5 ? '⭐ 已升级为 ★5 核心置顶记忆' : '已恢复为 ★3 普通记忆');
          renderMemStarmapInspector(nd);
          drawMemStarmapFrame();
          void refreshSqliteMemoryOverview();
        }
      } finally {
        this.disabled = false;
      }
    });
    document.getElementById('memStarFactTogglePinBtn')?.addEventListener('click', async function () {
      this.disabled = true;
      try {
        const nextPin = !nd.noInject;
        const res = await api('/api/memory-v2/fact-update', 'POST', { id: nd.factId, noInject: nextPin });
        if (res?.ok) {
          nd.noInject = nextPin;
          showConsoleToast(nextPin ? '📌 已设为永久记忆卡（0 自动注入且永不清理）' : '📤 已恢复按需自动注入');
          renderMemStarmapInspector(nd);
          drawMemStarmapFrame();
        }
      } finally {
        this.disabled = false;
      }
    });
    document.getElementById('memStarFactSaveBtn')?.addEventListener('click', async function () {
      const nextKey = document.getElementById('memStarFactKeyInp')?.value?.trim() || '';
      const nextContent = document.getElementById('memStarFactContentInp')?.value?.trim() || '';
      this.disabled = true;
      try {
        const res = await api('/api/memory-v2/fact-update', 'POST', {
          id: nd.factId,
          factKey: nextKey,
          content: nextContent,
        });
        if (res?.ok) {
          nd.factKey = nextKey;
          nd.content = nextContent;
          nd.label = nextContent.slice(0, 26);
          showConsoleToast('✅ 已在图谱中更新记忆内容');
          renderMemStarmapInspector(nd);
          drawMemStarmapFrame();
          void refreshSqliteMemoryOverview();
        } else {
          showConsoleToast('⚠️ 更新失败：请确认字数在 4~500 字之间');
        }
      } finally {
        this.disabled = false;
      }
    });
    document.getElementById('memStarFactArchiveBtn')?.addEventListener('click', async function () {
      this.disabled = true;
      try {
        const res = await api('/api/memory-v2/fact-archive', 'POST', { id: nd.factId });
        if (res?.ok !== false) {
          memStarmapState.nodes = memStarmapState.nodes.filter((x) => x.id !== nd.id);
          memStarmapState.edges = memStarmapState.edges.filter((e) => e.source !== nd.id && e.target !== nd.id);
          memStarmapState.nodeById.delete(nd.id);
          memStarmapState.selectedId = '';
          showConsoleToast('📦 已归档该记忆毛球');
          renderMemStarmapInspector(null);
          drawMemStarmapFrame();
          void refreshSqliteMemoryOverview();
        }
      } finally {
        this.disabled = false;
      }
    });
  } else if (nd.type === 'wiki') {
    box.innerHTML = `
      <div><span class="pill y">📔 猫猫每日手账</span></div>
      <div style="font-weight:700;font-size:13.5px">${esc(nd.label)}</div>
      <pre style="margin:0;padding:8px 10px;border-radius:8px;background:rgba(148,163,184,0.12);white-space:pre-wrap;font-size:12px;line-height:1.55">${esc(nd.summary || '（点击下方在 Wiki 页签查看全文）')}</pre>
      <button type="button" class="small primary" id="memStarmapOpenWikiBtn">📚 在 Wiki 页签阅读全文</button>`;
    document.getElementById('memStarmapOpenWikiBtn')?.addEventListener('click', () => {
      memWikiSelectedKey = nd.wikiKey || '';
      setMemTopTab('wiki');
    });
  } else {
    box.innerHTML = `
      <div><span class="pill g">🐾 猫窝中心</span></div>
      <div style="font-weight:700;font-size:14px">${esc(nd.label)}</div>
      <div style="font-size:12.5px;line-height:1.55">${esc(nd.summary || '该猫窝暂未填写群氛围摘要，可在「群共享记忆」页补充或运行夜间 Sleep 自动生成。')}</div>
      ${neighborPills ? `<div><strong style="font-size:12px">🐾 猫窝成员与记忆 (${connEdges.length})</strong><div style="margin-top:4px">${neighborPills}</div></div>` : ''}`;
  }

  box.querySelectorAll('[data-star-focus]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = memStarmapState.nodeById.get(btn.dataset.starFocus);
      if (!target) return;
      memStarmapState.selectedId = target.id;
      renderMemStarmapInspector(target);
      triggerMemStarmapNodeClickFx(target, { focusCamera: 'center', zoomIn: false });
    });
  });
}

function bindMemStarmapCanvasEvents() {
  if (memStarmapState.boundEvents) return;
  const canvas = document.getElementById('memStarmapCanvas');
  const tooltip = document.getElementById('memStarmapTooltip');
  if (!canvas) return;
  memStarmapState.boundEvents = true;

  canvas.addEventListener('pointerdown', (ev) => {
    if (ev.button !== undefined && ev.button !== 0) return;
    ev.preventDefault();
    const hit = pickMemStarmapNodeAt(ev.clientX, ev.clientY);
    memStarmapState.movedDuringDrag = false;
    memStarmapState.dragStartX = ev.clientX;
    memStarmapState.dragStartY = ev.clientY;
    canvas.setPointerCapture?.(ev.pointerId);
    canvas.classList.add('is-dragging');
    if (hit) {
      memStarmapState.dragNode = hit;
      memStarmapState.pressedId = hit.id;
      scheduleMemStarmapSettle(18);
    } else {
      memStarmapState.camMode = 'idle';
      memStarmapState.targetScale = memStarmapState.scale;
      memStarmapState.targetPanX = memStarmapState.panX;
      memStarmapState.targetPanY = memStarmapState.panY;
      memStarmapState.logScaleVel = 0;
      memStarmapState.scaleVel = 0;
      memStarmapState.panVelX = 0;
      memStarmapState.panVelY = 0;
      memStarmapState.panning = true;
    }
  });

  canvas.addEventListener('pointermove', (ev) => {
    const rect = canvas.getBoundingClientRect();
    if (memStarmapState.dragNode) {
      const dx = ev.clientX - memStarmapState.dragStartX;
      const dy = ev.clientY - memStarmapState.dragStartY;
      if (Math.hypot(dx, dy) > 3) {
        memStarmapState.movedDuringDrag = true;
        memStarmapState.pressedId = '';
      }
      memStarmapState.dragNode.x = (ev.clientX - rect.left - memStarmapState.panX) / memStarmapState.scale;
      memStarmapState.dragNode.y = (ev.clientY - rect.top - memStarmapState.panY) / memStarmapState.scale;
      scheduleMemStarmapSettle(10);
      return;
    }
    if (memStarmapState.panning) {
      const dx = ev.clientX - memStarmapState.dragStartX;
      const dy = ev.clientY - memStarmapState.dragStartY;
      if (Math.hypot(dx, dy) > 3) memStarmapState.movedDuringDrag = true;
      memStarmapState.panX += dx;
      memStarmapState.panY += dy;
      memStarmapState.targetPanX = memStarmapState.panX;
      memStarmapState.targetPanY = memStarmapState.panY;
      memStarmapState.dragStartX = ev.clientX;
      memStarmapState.dragStartY = ev.clientY;
      drawMemStarmapFrame();
      return;
    }
    const hit = pickMemStarmapNodeAt(ev.clientX, ev.clientY);
    const nextHover = hit ? hit.id : '';
    if (nextHover !== memStarmapState.hoveredId) {
      memStarmapState.hoveredId = nextHover;
      canvas.style.cursor = hit ? 'pointer' : 'grab';
      ensureMemStarmapAnimLoop();
    }
    if (tooltip) {
      if (hit) {
        const factClaritySuffix = hit.type === 'fact' && hit.clarityLabel
          ? `(${hit.clarityLabel}${hit.firstEraProtected ? '·🌱初遇' : ''})`
          : '';
        const typeTag = hit.type === 'member'
          ? (hit.isOwner ? '👑 主人' : `🐾 群友${hit.stageLabel ? `(${hit.stageLabel})` : ''}`)
          : (hit.type === 'fact' ? `🧶 记忆${factClaritySuffix}` : (hit.type === 'wiki' ? '📔 手账' : '🐾 猫窝'));
        const desc = hit.content || hit.summary || hit.relation || '';
        tooltip.innerHTML = `<b>${esc(typeTag)} · ${esc(hit.label)}</b>${desc ? `<div style="margin-top:2px;opacity:.86">${esc(String(desc).slice(0, 72))}</div>` : ''}`;
        tooltip.style.left = `${Math.min(rect.width - 250, Math.max(8, ev.clientX - rect.left + 14))}px`;
        tooltip.style.top = `${Math.min(rect.height - 70, Math.max(8, ev.clientY - rect.top + 14))}px`;
        tooltip.hidden = false;
      } else {
        tooltip.hidden = true;
      }
    }
  });

  const finishPointer = (ev) => {
    canvas.classList.remove('is-dragging');
    const wasNode = memStarmapState.dragNode;
    const moved = memStarmapState.movedDuringDrag;
    memStarmapState.pressedId = '';
    memStarmapState.dragNode = null;
    memStarmapState.panning = false;
    if (!moved && ev.type === 'pointerup') {
      const hit = wasNode || pickMemStarmapNodeAt(ev.clientX, ev.clientY);
      const prevSelectedId = memStarmapState.selectedId;
      const nextSelectedId = hit ? hit.id : '';
      memStarmapState.selectedId = nextSelectedId;
      if (hit) {
        renderMemStarmapInspector(hit, { animate: prevSelectedId !== nextSelectedId });
        triggerMemStarmapNodeClickFx(hit, { focusCamera: 'edge', zoomIn: false });
      } else if (prevSelectedId) {
        renderMemStarmapInspector(null, { animate: false });
        ensureMemStarmapAnimLoop();
      } else {
        ensureMemStarmapAnimLoop();
      }
    } else {
      ensureMemStarmapAnimLoop();
    }
  };
  canvas.addEventListener('pointerup', finishPointer);
  canvas.addEventListener('pointercancel', finishPointer);
  canvas.addEventListener('pointerleave', () => {
    if (tooltip) tooltip.hidden = true;
    memStarmapState.pressedId = '';
    if (!memStarmapState.dragNode && !memStarmapState.panning && memStarmapState.hoveredId) {
      memStarmapState.hoveredId = '';
      ensureMemStarmapAnimLoop();
    }
  });

  canvas.addEventListener('dblclick', (ev) => {
    ev.preventDefault();
    const hit = pickMemStarmapNodeAt(ev.clientX, ev.clientY);
    if (hit) {
      memStarmapState.selectedId = hit.id;
      renderMemStarmapInspector(hit);
      triggerMemStarmapNodeClickFx(hit, { focusCamera: 'center', zoomIn: true });
    } else {
      animateMemStarmapToFit();
    }
  });

  canvas.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const mx = ev.clientX - rect.left;
    const my = ev.clientY - rect.top;
    const rawDelta = Math.max(-160, Math.min(160, Number(ev.deltaY) || 0));
    const factor = rawDelta === 0
      ? 1
      : (Math.abs(rawDelta) < 48 ? Math.exp(-rawDelta * 0.0042) : (rawDelta < 0 ? 1.18 : 0.847));
    zoomMemStarmapAt(factor, mx, my);
  }, { passive: false });

  if (typeof ResizeObserver === 'function') {
    const roTarget = canvas.parentElement || canvas;
    const ro = new ResizeObserver(() => {
      if (memUiState.topTab !== 'starmap') return;
      const cssSize = readMemStarmapCanvasCssSize(canvas, 720, 490);
      const nextW = Math.max(300, cssSize.w);
      const nextH = Math.max(320, cssSize.h);
      const prevW = memStarmapState.width;
      const prevH = memStarmapState.height;
      if (prevW > 0 && prevH > 0 && (Math.abs(nextW - prevW) >= 2 || Math.abs(nextH - prevH) >= 2)) {
        const shiftX = (nextW - prevW) * 0.5;
        const shiftY = (nextH - prevH) * 0.5;
        for (const nd of memStarmapState.nodes) {
          nd.x += shiftX;
          nd.y += shiftY;
        }
        drawMemStarmapFrame();
      }
    });
    ro.observe(roTarget);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      pauseMemStarmapLoop();
    } else if (isMemStarmapAmbientEligible()) {
      ensureMemStarmapAnimLoop();
    }
  });

  if (typeof MutationObserver === 'function') {
    const themeMo = new MutationObserver(() => {
      if (memUiState.topTab === 'starmap') {
        drawMemStarmapFrame();
        if (isMemStarmapAmbientEligible()) ensureMemStarmapAnimLoop();
      }
    });
    themeMo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }

  document.querySelectorAll('[data-starmap-layer]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.starmapLayer;
      if (!key || !(key in memStarmapState.layers)) return;
      memStarmapState.layers[key] = !memStarmapState.layers[key];
      if (key === 'peopleOnly' && memStarmapState.layers.peopleOnly) {
        memStarmapState.layers.coreFactsOnly = false;
      } else if (key === 'coreFactsOnly' && memStarmapState.layers.coreFactsOnly) {
        memStarmapState.layers.peopleOnly = false;
      }
      document.querySelectorAll('[data-starmap-layer]').forEach((b) => {
        const k = b.dataset.starmapLayer;
        b.classList.toggle('is-active', Boolean(memStarmapState.layers[k]));
      });
      const sel = memStarmapState.selectedId ? memStarmapState.nodeById.get(memStarmapState.selectedId) : null;
      renderMemStarmapInspector(sel || null);
      scheduleMemStarmapSettle(48);
    });
  });
}

async function loadMemStarmapTab({ softRefresh = false } = {}) {
  const canvas = document.getElementById('memStarmapCanvas');
  const metaEl = document.getElementById('memStarmapMetaText');
  if (!canvas) return;
  bindMemStarmapCanvasEvents();
  const seq = ++memStarmapState.reqSeq;
  memStarmapState.inFlight = true;
  if (metaEl && (!softRefresh || !memStarmapState.nodes.length)) {
    metaEl.textContent = '正在展开喵星羁绊图谱…';
  }
  try {
    const qs = new URLSearchParams({ limitNodes: '140' });
    const tv = String(memStarmapState.targetValue || '').trim();
    if (tv.startsWith('scope:')) {
      qs.set('scope', tv.slice(6));
    } else if (tv) {
      qs.set('groupId', tv);
    }
    const r = await api('/api/memory-v2/starmap?' + qs.toString());
    if (seq !== memStarmapState.reqSeq) return;
    if (!r?.ok) {
      if (metaEl && !memStarmapState.nodes.length) {
        metaEl.textContent = '图谱加载失败：' + (r?.error || '服务暂未响应，点击刷新重试');
      }
      if (!softRefresh && !memStarmapState.nodes.length && !memStarmapState._autoRetried) {
        memStarmapState._autoRetried = true;
        setTimeout(() => {
          if (typeof currentConsolePage === 'string' && currentConsolePage === 'memory' && typeof memUiState !== 'undefined' && memUiState.topTab === 'starmap' && !memStarmapState.nodes.length) {
            void loadMemStarmapTab();
          }
        }, 1200);
      }
      return;
    }
    memStarmapState._autoRetried = false;
    const loadedTs = typeof Date !== 'undefined' ? Date.now() : starmapNowMs();
    memStarmapState.lastLoadedAt = loadedTs;
    if (typeof __memTabFetchAt !== 'undefined' && __memTabFetchAt) {
      __memTabFetchAt.starmap = loadedTs;
    }

    const gSel = document.getElementById('memStarmapGroupFilter');
    if (gSel) {
      const gNames = r.groupNames || {};
      const groups = [...new Set((Array.isArray(r.groups) ? r.groups : []).map((g) => String(g || '').replace(/\D/g, '')).filter(Boolean))];
      const privContacts = Array.isArray(r.privateContacts) ? r.privateContacts : [];
      const validVals = new Set(['']);
      const pubOpts = groups.map((g) => {
        validVals.add(g);
        const lbl = gNames[g] ? `🐾 ${gNames[g]} (${g})` : `🐾 群 ${g}`;
        return `<option value="${esc(g)}">${esc(lbl)}</option>`;
      }).join('');
      const privOpts = privContacts.map((c) => {
        const val = `scope:private:${c.uid}`;
        validVals.add(val);
        const prefix = c.isOwner ? '👑 ' : '🔒 ';
        return `<option value="${esc(val)}">${prefix}${esc(c.label)} (${esc(c.uid)})</option>`;
      }).join('');
      const nextSelHtml = '<option value="">🌐 全部公开猫窝</option>'
        + (pubOpts ? `<optgroup label="🐾 公开群聊猫窝">${pubOpts}</optgroup>` : '')
        + (privOpts ? `<optgroup label="🔒 单好友私聊猫窝（严格物理隔离）">${privOpts}</optgroup>` : '');
      if (gSel.innerHTML !== nextSelHtml) {
        gSel.innerHTML = nextSelHtml;
      }
      gSel.value = validVals.has(tv) ? tv : '';
    }

    const cssSize = readMemStarmapCanvasCssSize(canvas, 720, 500);
    const w = Math.max(360, cssSize.w);
    const h = Math.max(340, cssSize.h);
    const sizeChanged = Math.abs(w - (memStarmapState.width || 0)) > 4 || Math.abs(h - (memStarmapState.height || 0)) > 4;
    memStarmapState.width = w;
    memStarmapState.height = h;
    if (!memStarmapState.bgStars.length || sizeChanged) {
      buildMemStarmapBgStars(w, h);
    }

    const rawNodes = Array.isArray(r.nodes) ? r.nodes : [];
    const rawEdges = Array.isArray(r.edges) ? r.edges : [];
    const graphSig = `${tv}|${rawNodes.map((n) => `${n.id}:${n.importance || ''}:${n.affinity || ''}:${n.noInject ? 1 : 0}`).join(',')}|${rawEdges.length}`;
    if (softRefresh && memStarmapState.nodes.length > 0 && memStarmapState.lastGraphSig === graphSig) {
      const st = r.stats || {};
      if (metaEl) {
        const modeLabel = tv.startsWith('scope:private:') ? '🔒 单好友私聊视图 · ' : '';
        metaEl.textContent = `${modeLabel}节点 ${st.totalNodes || memStarmapState.nodes.length}（群友 ${st.members || 0} · 毛球 ${st.facts || 0} · 手账 ${st.wikis || 0}）· 连线 ${st.totalEdges || rawEdges.length}（羁绊 ${st.relationEdges || 0} · 同好 ${st.sharedTopicEdges || 0}）`;
      }
      ensureMemStarmapAnimLoop();
      return;
    }
    memStarmapState.lastGraphSig = graphSig;
    const cx = w * 0.5;
    const cy = h * 0.5;

    // 按各群成员规模动态扩展轨道半径 + 多群无重叠分区坐标
    const memberCountByGid = new Map();
    for (const nd of rawNodes) {
      if (nd.type === 'member') {
        const gid = resolveNodeHomeGroupId(nd);
        memberCountByGid.set(gid, (memberCountByGid.get(gid) || 0) + 1);
      }
    }
    const groupHubs = rawNodes.filter((n) => n.type === 'group');
    for (const hub of groupHubs) {
      const cnt = memberCountByGid.get(String(hub.groupId || '')) || 1;
      hub.orbitRadius = computeStarmapGroupOrbitRadius(cnt);
    }
    const maxOrbitR = Math.max(115, ...groupHubs.map((g) => g.orbitRadius || 115));

    const hubAnchorByGid = new Map();
    const nonGlobalHubs = groupHubs.filter((n) => n.groupId !== 'global');
    if (groupHubs.length <= 1) {
      if (groupHubs[0]) hubAnchorByGid.set(String(groupHubs[0].groupId || ''), { x: cx, y: cy, id: groupHubs[0].id });
    } else {
      const globalHub = groupHubs.find((n) => n.groupId === 'global');
      const useCenterGlobal = Boolean(globalHub && nonGlobalHubs.length >= 2);
      if (useCenterGlobal) {
        hubAnchorByGid.set('global', { x: cx, y: cy, id: globalHub.id });
      }
      const ringList = useCenterGlobal ? nonGlobalHubs : groupHubs;
      if (ringList.length === 2 && !useCenterGlobal) {
        const sep = maxOrbitR + 135;
        hubAnchorByGid.set(String(ringList[0].groupId || ''), { x: cx - sep, y: cy, id: ringList[0].id });
        hubAnchorByGid.set(String(ringList[1].groupId || ''), { x: cx + sep, y: cy, id: ringList[1].id });
      } else {
        const minArcSep = maxOrbitR * 2 + 120;
        const ringR = Math.max(maxOrbitR + 145, minArcSep / (2 * Math.sin(Math.PI / Math.max(2, ringList.length))));
        const orbitRx = ringR * 1.15;
        const orbitRy = ringR * 0.92;
        ringList.forEach((hub, i) => {
          const theta = -Math.PI * 0.5 + (i * Math.PI * 2) / Math.max(1, ringList.length);
          hubAnchorByGid.set(String(hub.groupId || ''), {
            x: cx + Math.cos(theta) * orbitRx,
            y: cy + Math.sin(theta) * orbitRy,
            id: hub.id,
          });
        });
      }
    }

    // 按类型分层径向初值：先放猫窝中心 -> 群友均布在动态轨道环 -> 毛球放所属群友外侧扇区
    const ownerMemberIdByFactId = new Map();
    const factTotalByOwner = new Map();
    for (const e of rawEdges) {
      if (e.kind === 'ownership' && String(e.source || '').startsWith('member:') && String(e.target || '').startsWith('fact:')) {
        ownerMemberIdByFactId.set(e.target, e.source);
        factTotalByOwner.set(e.source, (factTotalByOwner.get(e.source) || 0) + 1);
      }
    }

    const orbitRadiusByGid = new Map(groupHubs.map((g) => [String(g.groupId || ''), g.orbitRadius || 115]));
    const memberSlotByGid = new Map();
    const memberInitPos = new Map();
    const outerSlotByGid = new Map();
    const ownerFactSlot = new Map();
    const initializedById = new Map();

    for (const nd of rawNodes) {
      if (nd.type !== 'group') continue;
      const homeGid = resolveNodeHomeGroupId(nd);
      const anc = hubAnchorByGid.get(homeGid) || { x: cx, y: cy, id: nd.id };
      initializedById.set(nd.id, {
        ...nd,
        anchorX: anc.x,
        anchorY: anc.y,
        homeHubId: '',
        x: anc.x,
        y: anc.y,
        vx: 0,
        vy: 0,
      });
    }

    for (const nd of rawNodes) {
      if (nd.type !== 'member') continue;
      const homeGid = resolveNodeHomeGroupId(nd);
      const anc = hubAnchorByGid.get(homeGid) || { x: cx, y: cy, id: '' };
      const k = memberSlotByGid.get(homeGid) || 0;
      memberSlotByGid.set(homeGid, k + 1);
      const total = Math.max(1, memberCountByGid.get(homeGid) || 1);
      const baseR = orbitRadiusByGid.get(homeGid) || 115;
      const r = baseR + (k % 2 === 0 ? 4 : -4);
      const ang = -Math.PI * 0.5 + (k * Math.PI * 2) / total;
      const mx = anc.x + Math.cos(ang) * r;
      const my = anc.y + Math.sin(ang) * r;
      memberInitPos.set(nd.id, { x: mx, y: my, ang, hx: anc.x, hy: anc.y });
      initializedById.set(nd.id, {
        ...nd,
        anchorX: anc.x,
        anchorY: anc.y,
        homeHubId: anc.id,
        x: mx,
        y: my,
        vx: 0,
        vy: 0,
      });
    }

    for (let idx = 0; idx < rawNodes.length; idx += 1) {
      const nd = rawNodes[idx];
      if (nd.type === 'group' || nd.type === 'member') continue;
      const homeGid = resolveNodeHomeGroupId(nd);
      const anc = hubAnchorByGid.get(homeGid) || { x: cx, y: cy, id: '' };
      const ownerId = ownerMemberIdByFactId.get(nd.id) || '';
      const ownerPos = ownerId ? memberInitPos.get(ownerId) : null;
      let nx;
      let ny;
      if (ownerPos) {
        const slot = ownerFactSlot.get(ownerId) || 0;
        ownerFactSlot.set(ownerId, slot + 1);
        const totalForOwner = factTotalByOwner.get(ownerId) || 1;
        const fanAng = ownerPos.ang + (slot - (totalForOwner - 1) * 0.5) * 0.28;
        const distFromMember = 58 + (slot % 3) * 18;
        nx = ownerPos.x + Math.cos(fanAng) * distFromMember;
        ny = ownerPos.y + Math.sin(fanAng) * distFromMember;
      } else {
        const k = outerSlotByGid.get(homeGid) || 0;
        outerSlotByGid.set(homeGid, k + 1);
        const baseR = (orbitRadiusByGid.get(homeGid) || 115) + 72 + (idx % 2) * 20;
        const ang = -Math.PI * 0.5 + k * (Math.PI * (3 - Math.sqrt(5)));
        nx = anc.x + Math.cos(ang) * baseR;
        ny = anc.y + Math.sin(ang) * baseR;
      }
      initializedById.set(nd.id, {
        ...nd,
        ownerNodeId: ownerId,
        anchorX: anc.x,
        anchorY: anc.y,
        homeHubId: anc.id,
        x: nx,
        y: ny,
        vx: 0,
        vy: 0,
      });
    }

    memStarmapState.nodes = rawNodes.map((nd) => initializedById.get(nd.id));
    memStarmapState.edges = rawEdges;
    memStarmapState.nodeById = new Map(memStarmapState.nodes.map((n) => [n.id, n]));
    const nbMap = new Map();
    for (const n of memStarmapState.nodes) nbMap.set(n.id, new Set());
    for (const e of rawEdges) {
      nbMap.get(e.source)?.add(e.target);
      nbMap.get(e.target)?.add(e.source);
    }
    memStarmapState.neighborsById = nbMap;

    // 同步预热 95 步消除初始抖动，自动适配画布视口后触发群星点亮绽放与 ~36 帧平滑收敛（闲时 0% CPU）
    for (let s = 0; s < 95; s += 1) stepMemStarmapPhysics(0.32);
    fitMemStarmapToView();
    for (let idx = 0; idx < memStarmapState.nodes.length; idx += 1) {
      const nd = memStarmapState.nodes[idx];
      if (!nd) continue;
      if (softRefresh) {
        nd._renderScale = 1;
        nd._scaleVel = 0;
      } else {
        nd._renderScale = nd.type === 'group' ? 0.68 : 0.74;
        nd._scaleVel = 2.8 + (idx % 5) * 0.45;
      }
    }
    const st = r.stats || {};
    if (metaEl) {
      const modeLabel = tv.startsWith('scope:private:') ? '🔒 单好友私聊视图 · ' : '';
      metaEl.textContent = `${modeLabel}节点 ${st.totalNodes || memStarmapState.nodes.length}（群友 ${st.members || 0} · 毛球 ${st.facts || 0} · 手账 ${st.wikis || 0}）· 连线 ${st.totalEdges || rawEdges.length}（羁绊 ${st.relationEdges || 0} · 同好 ${st.sharedTopicEdges || 0}）`;
    }
    const selNode = memStarmapState.selectedId ? memStarmapState.nodeById.get(memStarmapState.selectedId) : null;
    renderMemStarmapInspector(selNode || null, { animate: false });
    scheduleMemStarmapSettle(softRefresh ? 12 : 36);
  } catch (err) {
    if (metaEl && !memStarmapState.nodes.length) {
      metaEl.textContent = '图谱加载失败：' + (err?.message ?? err);
    }
    if (!softRefresh && !memStarmapState.nodes.length && !memStarmapState._autoRetried) {
      memStarmapState._autoRetried = true;
      setTimeout(() => {
        if (typeof currentConsolePage === 'string' && currentConsolePage === 'memory' && typeof memUiState !== 'undefined' && memUiState.topTab === 'starmap' && !memStarmapState.nodes.length) {
          void loadMemStarmapTab();
        }
      }, 1200);
    }
  } finally {
    if (seq === memStarmapState.reqSeq) memStarmapState.inFlight = false;
  }
}

document.getElementById('memStarmapGroupFilter')?.addEventListener('change', (ev) => {
  memStarmapState.targetValue = ev.target.value || '';
  memStarmapState.selectedId = '';
  void loadMemStarmapTab();
});
document.getElementById('memStarmapSearchInput')?.addEventListener('input', (ev) => {
  memStarmapState.search = ev.target.value || '';
  ensureMemStarmapAnimLoop();
});
document.getElementById('memStarmapResetViewBtn')?.addEventListener('click', () => {
  animateMemStarmapToFit();
});
document.getElementById('memStarmapZoomReadout')?.addEventListener('click', () => {
  animateMemStarmapToFit();
});
document.getElementById('memStarmapZoomInBtn')?.addEventListener('click', () => {
  zoomMemStarmapAt(1.26);
});
document.getElementById('memStarmapZoomOutBtn')?.addEventListener('click', () => {
  zoomMemStarmapAt(1 / 1.26);
});
document.getElementById('memStarmapRefreshBtn')?.addEventListener('click', () => void loadMemStarmapTab());

if (typeof window !== 'undefined' && window.HakimiViews && typeof window.HakimiViews.register === 'function') {
  try {
    window.HakimiViews.register('memoryStarmap', {
      state: memStarmapState,
      loadMemStarmapTab,
      drawMemStarmapFrame,
      fitMemStarmapToView,
    });
  } catch {}
}
