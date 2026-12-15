// ── 消耗走势图（Apple 电池用量风格手写 SVG + 1:1 滑动检视） ───────────────────
// 为什么不用图表库：控制台 CSP 是 default-src 'self'，不能引外部脚本；
// 而 SVG 用 document.createElementNS 生成既没有 innerHTML 转义风险，
// 也能直接用 CSS 变量跟随深浅主题。
let usageChartHours = 24;
let usageChartMetric = 'cost';
let usageChartData = null;
let usageScrubHoverTs = null;
let usageScrubPinnedTs = null;
let usageChartRuntime = null;

const SVG_NS = 'http://www.w3.org/2000/svg';
function svgEl(name, attrs = {}) {
  const node = document.createElementNS(SVG_NS, name);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}
function usageBucketValue(b, metric) {
  return metric === 'tokens' ? (Number(b.tokens) || 0) : (Number(b.cost) || 0);
}
function usageMetricLabel(metric) {
  return metric === 'tokens' ? 'Token' : '花费';
}
function usageAxisValue(v, metric, sym) {
  if (metric === 'tokens') return usageNum(v);
  if (v === 0) return sym + '0';
  return v < 0.01 ? sym + v.toFixed(4) : sym + v.toFixed(2);
}
function usageBucketClock(ms, bucketMs) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  if (bucketMs >= 24 * 3600 * 1000) return `${d.getMonth() + 1}/${d.getDate()}`;
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function usageSlotTickLabel(ms, bucketMs, prevMs) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  if (bucketMs >= 24 * 3600 * 1000) return `${d.getMonth() + 1}/${d.getDate()}`;
  const prevD = prevMs != null ? new Date(prevMs) : null;
  const crossedDay = !prevD || prevD.getDate() !== d.getDate() || prevD.getMonth() !== d.getMonth();
  if (usageChartHours <= 24) {
    return crossedDay ? `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}` : `${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  return crossedDay ? `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}时` : `${p(d.getHours())}:00`;
}
function usageBucketRangeText(ms, bucketMs) {
  const d0 = new Date(ms);
  const d1 = new Date(ms + (Number(bucketMs) || 1800000));
  const p = (n) => String(n).padStart(2, '0');
  if (bucketMs >= 24 * 3600 * 1000) {
    return `${d0.getMonth() + 1}月${d0.getDate()}日`;
  }
  const sameDay = d0.getDate() === d1.getDate() && d0.getMonth() === d1.getMonth();
  const endStr = sameDay ? `${p(d1.getHours())}:${p(d1.getMinutes())}` : `${d1.getMonth() + 1}/${d1.getDate()} ${p(d1.getHours())}:${p(d1.getMinutes())}`;
  return `${d0.getMonth() + 1}/${d0.getDate()} ${p(d0.getHours())}:${p(d0.getMinutes())} – ${endStr}`;
}
function usageWindowTitle(hours) {
  const h = Number(hours) || 24;
  if (h <= 24) return '过去 24 小时合计';
  if (h <= 72) return '过去 3 天合计';
  if (h <= 168) return '过去 7 天合计';
  return `过去 ${Math.round(h / 24)} 天合计`;
}
function usageBucketActiveShare(b, metric) {
  const out = Math.max(0, Number(b.output) || 0);
  const miss = Math.max(0, (Number(b.cacheMiss) || 0) + (Number(b.cacheWrite) || 0));
  const hit = Math.max(0, Number(b.cacheHit) || 0);
  const totTok = out + miss + hit;
  if (totTok <= 0) return 1;
  if (metric === 'tokens') {
    return Math.max(0, Math.min(1, (out + miss) / totTok));
  }
  // 花费视角按典型推理输出与未命中输入相对缓存读取（~0.1x）的成本权重拆分视觉层次
  const wActive = out * 5 + miss * 1;
  const wCache = hit * 0.1;
  const wSum = wActive + wCache;
  return wSum > 0 ? Math.max(0.08, Math.min(1, wActive / wSum)) : 1;
}
function syncUsageLegendDom() {
  const legend = document.getElementById('usageLegend');
  if (!legend) return;
  legend.innerHTML = usageIsFlatPricing
    ? '<span><i class="off"></i>主动生成与新输入</span><span><i class="cache"></i>上下文缓存复用</span><span><i class="avg"></i>窗口均值线</span>'
    : '<span><i class="off"></i>空闲时段</span><span><i class="peak"></i>高峰时段（单价 ×2）</span><span><i class="mixed"></i>跨时段</span><span><i class="avg"></i>窗口均值线</span>';
}

function applyUsageScrubState() {
  if (!usageChartRuntime) return;
  const {
    series, buckets, values, sym, metric, windowTotal, avgPerBucket,
    barGroups, scrubGroup, scrubLine, scrubDot, W, padL, step, barW, padT, plotH, scaleMax,
  } = usageChartRuntime;
  const eyebrowEl = document.getElementById('usageChartEyebrow');
  const totalEl = document.getElementById('usageChartTotal');
  const hintEl = document.getElementById('usageChartHint');
  const resetBtn = document.getElementById('usageScrubReset');
  const calloutEl = document.getElementById('usageScrubCallout');
  const svg = usageChartRuntime.svg;

  const targetTs = usageScrubPinnedTs != null ? usageScrubPinnedTs : usageScrubHoverTs;
  let activeIdx = -1;
  if (targetTs != null) {
    activeIdx = buckets.findIndex((b) => b.t === targetTs);
  }
  if (activeIdx < 0 && usageScrubPinnedTs != null) {
    usageScrubPinnedTs = null;
  }
  if (resetBtn) resetBtn.hidden = usageScrubPinnedTs == null;

  if (activeIdx < 0) {
    svg.classList.remove('is-scrubbing');
    barGroups.forEach((g) => g.classList.remove('is-focus'));
    scrubGroup.setAttribute('opacity', '0');
    if (calloutEl) calloutEl.hidden = true;
    if (eyebrowEl) eyebrowEl.textContent = usageWindowTitle(series.hours || usageChartHours);
    if (totalEl) {
      totalEl.textContent = metric === 'tokens' ? `${usageNum(windowTotal)} Token` : usageMoney(windowTotal, sym);
    }
    if (hintEl) {
      const bucketLabel = series.bucketMs >= 3600000
        ? (series.bucketMs >= 86400000 ? `${Math.round(series.bucketMs / 86400000)} 天` : `${Math.round(series.bucketMs / 3600000)} 小时`)
        : `${Math.round(series.bucketMs / 60000)} 分钟`;
      const busiest = series.busiest;
      const peakPart = busiest && (metric === 'cost' ? busiest.cost > 0 : busiest.tokens > 0)
        ? ` · 峰值 ${usageBucketClock(busiest.t, series.bucketMs)}（${metric === 'tokens' ? usageNum(busiest.tokens) : usageMoney(busiest.cost, sym)}）`
        : '';
      const avgPart = windowTotal > 0
        ? ` · 格均 ${metric === 'tokens' ? usageNum(avgPerBucket) : usageMoney(avgPerBucket, sym)}`
        : '';
      hintEl.textContent = `每格 ${bucketLabel}${avgPart}${peakPart}${series.estimated ? ' · 含兜底估算模型' : ''}`;
    }
    return;
  }

  const b = buckets[activeIdx];
  const v = values[activeIdx];
  svg.classList.add('is-scrubbing');
  barGroups.forEach((g, idx) => g.classList.toggle('is-focus', idx === activeIdx));

  const cx = padL + activeIdx * step + step / 2;
  const h = v > 0 ? Math.max(3.5, (v / scaleMax) * plotH) : 0;
  const topY = v > 0 ? (padT + plotH - h) : (padT + plotH - 2);
  scrubLine.setAttribute('x1', String(cx));
  scrubLine.setAttribute('x2', String(cx));
  scrubDot.setAttribute('cx', String(cx));
  scrubDot.setAttribute('cy', String(Math.max(padT + 3, topY)));
  scrubGroup.setAttribute('opacity', '1');

  const rangeStr = usageBucketRangeText(b.t, series.bucketMs);
  const turnsStr = b.turns > 0 ? `${usageNum(b.turns)} 轮 (${usageNum(b.steps)} 步)` : '无调用';
  if (eyebrowEl) {
    eyebrowEl.textContent = `${rangeStr} · ${turnsStr}${usageScrubPinnedTs != null ? ' · 已锁定' : ''}`;
  }
  if (totalEl) {
    totalEl.textContent = metric === 'tokens' ? `${usageNum(v)} Token` : usageMoney(v, sym);
  }
  const newIn = (Number(b.cacheMiss) || 0) + (Number(b.cacheWrite) || 0);
  const hitIn = Number(b.cacheHit) || 0;
  const outTok = Number(b.output) || 0;
  const sessionNames = Array.isArray(b.keys) && b.keys.length
    ? b.keys.slice(0, 3).map((k) => usageSessionLabel(k)).join('、') + (b.keys.length > 3 ? ` 等${b.keys.length}个` : '')
    : '';
  if (hintEl) {
    hintEl.textContent = v > 0
      ? `输出 ${usageNum(outTok)} · 新输入 ${usageNum(newIn)} · 缓存复用 ${usageNum(hitIn)}${sessionNames ? ' · ' + sessionNames : ''}`
      : (!usageIsFlatPricing ? `该时段无调用（${b.tier === 'peak' ? '高峰时段' : '空闲时段'}）` : '该时段无调用记录');
  }

  if (calloutEl) {
    const valStr = metric === 'tokens' ? `${usageNum(v)} Token` : usageMoney(v, sym);
    const subStr = v > 0
      ? (metric === 'tokens' ? `折算 ${usageMoney(b.cost, sym)} · ${turnsStr}` : `共 ${usageNum(b.tokens)} Token · ${turnsStr}`)
      : '0 消耗';
    calloutEl.innerHTML = `<div class="usc-time">${esc(rangeStr)}</div><div class="usc-val">${esc(valStr)}</div><div class="usc-sub">${esc(subStr)}</div>`;
    calloutEl.hidden = false;
    const pctX = Math.max(10, Math.min(90, (cx / W) * 100));
    calloutEl.style.left = `${pctX.toFixed(2)}%`;
  }
}

function renderUsageChart(series) {
  const box = document.getElementById('usageChart');
  const eyebrowEl = document.getElementById('usageChartEyebrow');
  const totalEl = document.getElementById('usageChartTotal');
  const hintEl = document.getElementById('usageChartHint');
  const noteEl = document.getElementById('usageChartNote');
  const kpisEl = document.getElementById('usageChartKpis');
  const calloutEl = document.getElementById('usageScrubCallout');
  usageChartData = series;
  syncUsageLegendDom();
  const sym = series?.symbol || '¥';
  const buckets = Array.isArray(series?.buckets) ? series.buckets : [];
  if (!buckets.length) {
    usageChartRuntime = null;
    box.innerHTML = '';
    box.textContent = '暂无数据';
    if (eyebrowEl) eyebrowEl.textContent = usageWindowTitle(usageChartHours);
    totalEl.textContent = '—';
    hintEl.textContent = '还没有用量记录';
    noteEl.textContent = '';
    if (kpisEl) kpisEl.innerHTML = '';
    if (calloutEl) calloutEl.hidden = true;
    return;
  }
  const metric = usageChartMetric;
  const values = buckets.map((b) => usageBucketValue(b, metric));
  const max = Math.max(...values, 0);
  const scaleMax = max > 0 ? max : 1;
  const windowTotal = values.reduce((sum, v) => sum + v, 0);
  const activeBucketCount = values.filter((v) => v > 0).length;
  const avgPerBucket = buckets.length > 0 ? windowTotal / buckets.length : 0;

  // 右侧电池健康式双色构成条（主动输出+新输入 vs 缓存复用）
  if (kpisEl) {
    let sumOutMiss = 0;
    let sumCacheHit = 0;
    let sumTurns = 0;
    for (const b of buckets) {
      sumOutMiss += (Number(b.output) || 0) + (Number(b.cacheMiss) || 0) + (Number(b.cacheWrite) || 0);
      sumCacheHit += Number(b.cacheHit) || 0;
      sumTurns += Number(b.turns) || 0;
    }
    const sumAllTok = sumOutMiss + sumCacheHit;
    const cacheSharePct = sumAllTok > 0 ? Math.round((sumCacheHit / sumAllTok) * 100) : 0;
    const genSharePct = sumAllTok > 0 ? Math.max(0, 100 - cacheSharePct) : 0;
    const dispTurns = Number(series?.totals?.turns) || sumTurns;
    kpisEl.innerHTML =
      `<div class="ub-kpi-item">`
      + `<span class="ub-kpi-label">活跃度</span>`
      + `<strong class="ub-kpi-val">${activeBucketCount}<small>/${buckets.length} 格</small> · ${usageNum(dispTurns)} 轮</strong>`
      + `</div>`
      + `<div class="ub-kpi-item ub-kpi-split">`
      + `<div class="ub-kpi-split-head"><span>生成/新输入 <b>${genSharePct}%</b></span><span>缓存复用 <b>${cacheSharePct}%</b></span></div>`
      + `<div class="ub-battery-meter"><i class="ub-meter-gen" style="width:${genSharePct}%"></i><i class="ub-meter-cache" style="width:${cacheSharePct}%"></i></div>`
      + `</div>`;
  }

  // Apple Battery 坐标系：左侧与上方大数字严格左对齐，右侧放置纵轴刻度
  const W = 960;
  const H = 224;
  const padL = 6;
  const padR = 66;
  const padT = 14;
  const padB = 30;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const step = plotW / buckets.length;
  const barW = Math.min(20, Math.max(3.5, step * 0.62));
  const barRx = Math.min(5, Math.max(1.8, barW * 0.42));

  const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `${usageMetricLabel(metric)}随时间的走势图` });
  const defs = svgEl('defs');
  const makeGrad = (id, topColor, botColor) => {
    const g = svgEl('linearGradient', { id, x1: '0', y1: '0', x2: '0', y2: '1' });
    g.appendChild(svgEl('stop', { offset: '0%', 'stop-color': topColor }));
    g.appendChild(svgEl('stop', { offset: '100%', 'stop-color': botColor }));
    return g;
  };
  defs.appendChild(makeGrad('ubGradBlue', '#1A8CFF', '#0066EB'));
  defs.appendChild(makeGrad('ubGradCyan', '#70D7FF', '#38BDF8'));
  defs.appendChild(makeGrad('ubGradPeak', '#FFAA1D', '#F57C00'));
  defs.appendChild(makeGrad('ubGradMixed', '#7C7AFF', '#5856D6'));
  svg.appendChild(defs);

  // 1) 水平参考线 + 右侧纵轴刻度（0 / 50% / 100%）
  for (let i = 0; i <= 2; i += 1) {
    const y = padT + plotH - (plotH * i) / 2;
    svg.appendChild(svgEl('line', {
      class: i === 0 ? 'usage-grid is-baseline' : 'usage-grid is-subgrid',
      x1: padL,
      y1: y,
      x2: W - padR,
      y2: y,
    }));
    const label = svgEl('text', {
      class: 'usage-axis is-y',
      x: W - padR + 10,
      y: y + 3.5,
      'text-anchor': 'start',
    });
    label.textContent = usageAxisValue(max > 0 ? (scaleMax * i) / 2 : 0, metric, sym);
    svg.appendChild(label);
  }

  // 2) Apple 垂直时段区间分割虚线 + 左对齐区间时刻标签
  const targetSlots = buckets.length >= 36 ? 6 : Math.min(6, Math.max(3, buckets.length));
  const tickEvery = Math.max(1, Math.round(buckets.length / targetSlots));
  let prevTickTs = null;
  for (let i = 0; i < buckets.length; i += tickEvery) {
    const vx = padL + i * step;
    svg.appendChild(svgEl('line', {
      class: 'usage-vgrid',
      x1: vx,
      y1: padT,
      x2: vx,
      y2: padT + plotH + 14,
    }));
    if (W - padR - vx >= 44) {
      const label = svgEl('text', {
        class: 'usage-axis is-x',
        x: vx + 5,
        y: padT + plotH + 16,
        'text-anchor': 'start',
      });
      label.textContent = usageSlotTickLabel(buckets[i].t, series.bucketMs, prevTickTs);
      prevTickTs = buckets[i].t;
      svg.appendChild(label);
    }
  }
  // 右端闭合时段边界细线
  svg.appendChild(svgEl('line', {
    class: 'usage-vgrid',
    x1: W - padR,
    y1: padT,
    x2: W - padR,
    y2: padT + plotH + 14,
  }));

  // 3) 窗口均值水平虚线（Apple Screen Time / Battery Average Line）
  if (max > 0 && avgPerBucket > 0) {
    const yAvg = padT + plotH - Math.min(plotH, (avgPerBucket / scaleMax) * plotH);
    svg.appendChild(svgEl('line', {
      class: 'usage-avg-line',
      x1: padL,
      y1: yAvg,
      x2: W - padR,
      y2: yAvg,
    }));
    // 若与 0 / 50% / 100% 三条刻度距离 ≥ 13px，则在右侧标出「均」字微签
    const distToTicks = [0, 0.5, 1].map((r) => Math.abs(yAvg - (padT + plotH - plotH * r)));
    if (Math.min(...distToTicks) >= 13) {
      const avgTag = svgEl('text', {
        class: 'usage-axis is-avg-tag',
        x: W - padR + 10,
        y: yAvg + 3.5,
        'text-anchor': 'start',
      });
      avgTag.textContent = '均值';
      svg.appendChild(avgTag);
    }
  }

  // 4) 双层堆叠圆顶胶囊柱 + 空桶微底座
  const barsLayer = svgEl('g', { class: 'usage-bars-layer' });
  const barGroups = [];
  for (let i = 0; i < buckets.length; i += 1) {
    const b = buckets[i];
    const v = values[i];
    const x = padL + i * step + (step - barW) / 2;
    const g = svgEl('g', { class: 'usage-bar-group', 'data-idx': i });

    if (v <= 0) {
      g.appendChild(svgEl('rect', {
        x,
        y: padT + plotH - 2,
        width: barW,
        height: 2,
        rx: 1,
        class: 'usage-bar-stub',
      }));
    } else {
      const h = Math.max(3.5, (v / scaleMax) * plotH);
      const yTop = padT + plotH - h;
      const clipId = `ubBarClip_${i}`;
      const cp = svgEl('clipPath', { id: clipId });
      // 上端完整胶囊圆角、下端平齐贴合 0 基线（通过高度多延 3px 再被基线截齐实现上圆下平）
      const clipRect = svgEl('rect', {
        x,
        y: yTop,
        width: barW,
        height: h + barRx,
        rx: barRx,
        ry: barRx,
      });
      cp.appendChild(clipRect);
      defs.appendChild(cp);

      const inner = svgEl('g', { 'clip-path': `url(#${clipId})` });
      if (usageIsFlatPricing) {
        const activeRatio = usageBucketActiveShare(b, metric);
        const activeH = Math.max(h > 4 ? 2 : h, h * activeRatio);
        const cacheH = Math.max(0, h - activeH);
        if (cacheH > 0.4) {
          inner.appendChild(svgEl('rect', {
            x,
            y: yTop,
            width: barW,
            height: cacheH + 0.6,
            class: 'usage-bar-cache',
            fill: 'url(#ubGradCyan)',
          }));
        }
        inner.appendChild(svgEl('rect', {
          x,
          y: yTop + cacheH,
          width: barW,
          height: activeH,
          class: 'usage-bar-off',
          fill: 'url(#ubGradBlue)',
        }));
      } else {
        const tierKey = b.tier === 'peak' ? 'peak' : (b.tier === 'mixed' ? 'mixed' : 'off');
        const fillUrl = tierKey === 'peak' ? 'url(#ubGradPeak)' : (tierKey === 'mixed' ? 'url(#ubGradMixed)' : 'url(#ubGradBlue)');
        inner.appendChild(svgEl('rect', {
          x,
          y: yTop,
          width: barW,
          height: h,
          class: `usage-bar-${tierKey}`,
          fill: fillUrl,
        }));
      }
      g.appendChild(inner);
    }
    barGroups.push(g);
    barsLayer.appendChild(g);
  }
  svg.appendChild(barsLayer);

  // 5) Apple Scrubber 垂直细指示针 + 柱顶圆点
  const scrubGroup = svgEl('g', { class: 'usage-scrubber', opacity: '0', 'pointer-events': 'none' });
  const scrubLine = svgEl('line', { class: 'usage-scrub-line', x1: padL, y1: padT - 4, x2: padL, y2: padT + plotH });
  const scrubDot = svgEl('circle', { class: 'usage-scrub-dot', cx: padL, cy: padT + plotH, r: '3.4' });
  scrubGroup.append(scrubLine, scrubDot);
  svg.appendChild(scrubGroup);

  // 6) 1:1 Pointer 滑动检视与点击锁定
  const resolveBucketIdxFromEvent = (ev) => {
    const rect = svg.getBoundingClientRect();
    if (!rect || rect.width <= 0) return -1;
    const svgX = ((ev.clientX - rect.left) / rect.width) * W;
    if (svgX < padL - 6 || svgX > W - padR + 6) return -1;
    return Math.max(0, Math.min(buckets.length - 1, Math.floor((svgX - padL) / step)));
  };
  svg.addEventListener('pointermove', (ev) => {
    if (usageScrubPinnedTs != null && ev.buttons === 0) return;
    const idx = resolveBucketIdxFromEvent(ev);
    if (idx < 0) return;
    const ts = buckets[idx].t;
    if (ev.buttons === 1 && usageScrubPinnedTs != null) {
      usageScrubPinnedTs = ts;
    }
    if (usageScrubHoverTs !== ts) {
      usageScrubHoverTs = ts;
      applyUsageScrubState();
    }
  });
  svg.addEventListener('pointerleave', () => {
    if (usageScrubHoverTs != null) {
      usageScrubHoverTs = null;
      applyUsageScrubState();
    }
  });
  svg.addEventListener('click', (ev) => {
    const idx = resolveBucketIdxFromEvent(ev);
    if (idx < 0) return;
    const ts = buckets[idx].t;
    usageScrubPinnedTs = usageScrubPinnedTs === ts ? null : ts;
    usageScrubHoverTs = ts;
    applyUsageScrubState();
  });

  box.innerHTML = '';
  box.appendChild(svg);

  usageChartRuntime = {
    svg, series, buckets, values, sym, metric, windowTotal, avgPerBucket,
    barGroups, scrubGroup, scrubLine, scrubDot, W, padL, step, barW, padT, plotH, scaleMax,
  };
  applyUsageScrubState();

  // 图上一定要能看出"还有多少没画进来"：投影基线覆盖的更早历史没有逐时明细。
  const notes = [];
  if (Number(series.offChartCost) > 0.0001) {
    notes.push(`另有 ${usageMoney(series.offChartCost, sym)}（约 ${usageNum(series.offChartTokens)} token）属于更早的历史，只有累计值、没有逐时明细，因此不在上图里；所以本图合计会小于「总花费」。`);
  }
  if (series.countedSamples === 0) {
    notes.push('所选时间窗内没有采样：要么这段时间真的没调用，要么逐轮明细已被容量上限淘汰（累计总量仍然准确）。');
  }
  noteEl.textContent = notes.join(' ');
}

document.getElementById('usageScrubReset')?.addEventListener('click', () => {
  usageScrubPinnedTs = null;
  usageScrubHoverTs = null;
  applyUsageScrubState();
});

let usageChartReqSeq = 0;
let usageTurnsReqSeq = 0;

async function refreshUsageChart() {
  const reqHours = usageChartHours;
  const seq = ++usageChartReqSeq;
  try {
    const r = await api(`/api/tokens/series?hours=${reqHours}`);
    if (seq !== usageChartReqSeq || reqHours !== usageChartHours) return;
    renderUsageChart(r);
  } catch (error) {
    if (seq !== usageChartReqSeq || reqHours !== usageChartHours) return;
    document.getElementById('usageChart').textContent = `走势读取失败：${error?.message || '未知错误'}`;
  }
}

document.getElementById('usageChartControls').addEventListener('click', async (ev) => {
  const hoursBtn = ev.target.closest('[data-usage-hours]');
  const metricBtn = ev.target.closest('[data-usage-metric]');
  if (hoursBtn) {
    usageChartHours = Number(hoursBtn.dataset.usageHours) || 24;
    usageScrubPinnedTs = null;
    usageScrubHoverTs = null;
    document.querySelectorAll('#usageChartControls [data-usage-hours]').forEach((b) => b.classList.toggle('active', b === hoursBtn));
    hoursBtn.closest('.lg-tag-seg')?.__lgSeg?.sync?.();
    await refreshUsageChart();
    if (typeof window.animateSubPanel === 'function') {
      window.animateSubPanel(document.getElementById('usageChart'));
    }
  } else if (metricBtn) {
    usageChartMetric = metricBtn.dataset.usageMetric === 'tokens' ? 'tokens' : 'cost';
    document.querySelectorAll('#usageChartControls [data-usage-metric]').forEach((b) => b.classList.toggle('active', b === metricBtn));
    metricBtn.closest('.lg-tag-seg')?.__lgSeg?.sync?.();
    // 只换纵轴：不重新请求，直接重画现有数据。
    if (usageChartData) renderUsageChart(usageChartData);
    if (typeof window.animateSubPanel === 'function') {
      window.animateSubPanel(document.getElementById('usageChart'));
    }
  }
});

// ── 令牌与花费 ───────────────────────────────────────────────────────────
// 数据分三层：累计总量 → 按会话归并 → 逐轮明细。
// 金额一律在渲染时算，价目表改了不需要重算历史。
let usageSelectedKey = '';
let usageConversationsCache = [];
let usageLastSummary = null;

function usageSessionDisplayName(key) {
  const k = String(key || '').trim();
  if (!k) return '';
  return typeof getLiveSessionDisplayName === 'function' ? String(getLiveSessionDisplayName(k) || '').trim() : '';
}
function usageSessionLabel(key) {
  const k = String(key || '').trim();
  if (!k) return '未归属';
  return usageSessionDisplayName(k) || k;
}
function usageSessionOptionText(key) {
  const k = String(key || '').trim();
  if (!k) return '未归属';
  const dn = usageSessionDisplayName(k);
  return dn ? `${dn} (${k})` : k;
}

function usageNum(n) {
  const v = Number(n) || 0;
  if (v >= 1e8) return (v / 1e8).toFixed(2) + ' 亿';
  if (v >= 1e5) return (v / 1e4).toFixed(0) + ' 万';
  if (v >= 1e4) return (v / 1e4).toFixed(1) + ' 万';
  return String(Math.round(v)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}
function usageMoney(n, sym) {
  const s = sym || '¥';
  const v = Number(n) || 0;
  if (v === 0) return s + '0';
  if (v < 0.01) return s + v.toFixed(4);
  return s + v.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}
function usagePct(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  return (v * 100).toFixed(1) + '%';
}
function usageRate(buckets) {
  const b = buckets || {};
  const input = (b.cacheMiss || 0) + (b.cacheHit || 0) + (b.cacheWrite || 0);
  return input > 0 ? (b.cacheHit || 0) / input : 0;
}
function usageTime(ms) {
  if (!ms) return '—';
  try { return new Date(ms).toLocaleString('zh-CN', { hour12: false }); } catch (error) { return '—'; }
}
function usageBar(share) {
  const ratio = Math.max(0, Math.min(1, Number(share) || 0));
  const width = Math.max(2, Math.round(ratio * 100));
  return `<span class="usage-bar-wrap"><span class="usage-bar-track"><span class="usage-bar-fill" style="width:${width}%"></span></span><span class="meta">${(ratio * 100).toFixed(1)}%</span></span>`;
}
function usageTierTag(tier) {
  if (usageIsFlatPricing) return '<span class="pill g usage-tier">统一价</span>';
  if (tier === 'peak') return '<span class="pill r usage-tier">高峰</span>';
  if (tier === 'off') return '<span class="pill g usage-tier">空闲</span>';
  if (tier === 'mixed') return '<span class="pill b usage-tier">跨时段</span>';
  return '<span class="meta">—</span>';
}

function syncUsageKeySelect(keys) {
  const sel = document.getElementById('usageKeySelect');
  if (!sel) return;
  if (!keys.includes(usageSelectedKey)) usageSelectedKey = keys[0] || '';
  const signature = keys.map(k => `${k}\u0001${usageSessionDisplayName(k)}`).join('\u0000');
  if (sel.dataset.signature !== signature) {
    sel.dataset.signature = signature;
    sel.innerHTML = keys.length
      ? keys.map(k => `<option value="${esc(k)}">${esc(usageSessionOptionText(k))}</option>`).join('')
      : '<option value="">（暂无会话）</option>';
  }
  // 每 3 秒的轮询不得覆盖用户正在操作的控件。
  if (document.activeElement !== sel) sel.value = usageSelectedKey;
}

function renderUsageConversations(r) {
  usageLastSummary = r;
  const box = document.getElementById('usageConversations');
  const list = r.conversations || [];
  const sym = r.symbol || '¥';
  usageConversationsCache = list;
  if (!list.length) {
    patchHtmlIfChanged(box, '<div class="empty-state"><strong>还没有用量记录</strong><p>QQ 会话产生一次 LLM 调用后，这里会按群 / 好友列出 token 与花费。新账本从桥接重启后开始记账。</p></div>');
    return;
  }
  const maxCost = Math.max(...list.map(x => Number(x.cost) || 0), 0);
  let html = '<table><tr><th>会话</th><th class="usage-share-col">占比</th><th class="num">花费</th><th>类型</th><th class="num">轮数</th><th class="num">步数</th><th class="num">未命中输入</th><th class="num">命中输入</th><th class="num">命中率</th><th class="num">输出</th></tr>';
  for (const c of list) {
    const key = String(c.key ?? '');
    const isInternal = key.startsWith('internal:');
    const type = isInternal ? '<span class="pill b">内部</span>'
      : (/^(?:(?:qq|wechat):)?private:/i.test(key) ? '<span class="pill b">私聊</span>' : '<span class="pill g">群</span>');
    const b = c.buckets || {};
    const dn = usageSessionDisplayName(key);
    const label = dn || key;
    const tip = dn ? `${dn} (${key})` : key;
    html += '<tr>'
      + `<td class="usage-key"><button class="usage-key-button" data-usage-key="${esc(key)}" title="${esc(tip)}" aria-pressed="${key === usageSelectedKey}">${esc(label)}</button></td>`
      + `<td class="usage-share-cell">${usageBar(maxCost > 0 ? (Number(c.cost) || 0) / maxCost : 0)}</td>`
      + `<td class="num">${usageMoney(c.cost, sym)}</td>`
      + `<td>${type}</td>`
      + `<td class="num">${usageNum(c.turns)}</td>`
      + `<td class="num">${usageNum(c.steps)}</td>`
      + `<td class="num">${usageNum(b.cacheMiss)}</td>`
      + `<td class="num">${usageNum(b.cacheHit)}</td>`
      + `<td class="num">${usagePct(usageRate(b))}</td>`
      + `<td class="num">${usageNum(b.output)}</td>`
      + '</tr>';
  }
  html += '</table>';
  const totals = r.totals || {};
  if (Number(totals.unattributedCost) > 0) {
    html += `<div class="meta" style="padding:8px 10px">其中 ${usageMoney(totals.unattributedCost, sym)} 来自更早的回合：它们只剩累计值（在逐轮快照窗口之外），无法再拆到具体某一轮。</div>`;
  }
  if (totals.estimated) {
    const fallback = r.priceTable?.fallbackModel || '兜底模型';
    html += `<div class="meta" style="padding:8px 10px">⚠️ 有模型未登记在价目表里，这部分按 <code>${esc(fallback)}</code> 兜底价估算，可在 <code>config.json</code> 的 <code>pricing.models</code> 补充。</div>`;
  }
  if (patchHtmlIfChanged(box, html)) {
    box.querySelectorAll('[data-usage-key]').forEach(btn => btn.addEventListener('click', () => {
      usageSelectedKey = btn.dataset.usageKey;
      box.querySelectorAll('[data-usage-key]').forEach(x => x.setAttribute('aria-pressed', String(x.dataset.usageKey === usageSelectedKey)));
      const sel = document.getElementById('usageKeySelect');
      if (sel) sel.value = usageSelectedKey;
      refreshUsageTurns({ animate: true });
    }));
  }
}

function rerenderUsageSessionNames() {
  if (!usageLastSummary) return;
  renderUsageConversations(usageLastSummary);
  syncUsageKeySelect((usageLastSummary.conversations || []).map(c => String(c.key ?? '')));
}

function renderUsageTurns(r, { animate = false } = {}) {
  const box = document.getElementById('usageTurns');
  const scope = document.getElementById('usageTurnScope');
  const rows = r.turns || [];
  const sym = r.symbol || '¥';
  if (scope) {
    scope.textContent = `${usageSessionOptionText(r.key || '')} ｜ 共 ${rows.length} 轮可追溯 ｜ 已归属 ${usageMoney(r.attributedCost, sym)}`
      + (Number(r.unattributedCost) > 0 ? ` ｜ 未逐轮归属 ${usageMoney(r.unattributedCost, sym)}` : '');
  }
  if (!rows.length) {
    patchHtmlIfChanged(box, renderAppleEmptyState({ icon: 'clock', title: '该会话尚无逐轮明细', hint: '仅保留历史累计值，新唤醒后自动记录逐轮消耗' }));
  } else {
    let html = '<table><tr><th class="num">轮次</th><th>结束时间</th><th class="num">步数</th><th class="num">未命中输入</th><th class="num">命中输入</th><th class="num">命中率</th><th class="num">输出</th><th class="num">花费</th><th>时段</th></tr>';
    for (const t of rows) {
      const b = t.buckets || {};
      html += '<tr>'
        + `<td class="num">#${esc(t.turn)}</td>`
        + `<td>${esc(usageTime(t.endedAt))}</td>`
        + `<td class="num">${usageNum(t.steps)}</td>`
        + `<td class="num">${usageNum(b.cacheMiss)}</td>`
        + `<td class="num">${usageNum(b.cacheHit)}</td>`
        + `<td class="num">${usagePct(usageRate(b))}</td>`
        + `<td class="num">${usageNum(b.output)}</td>`
        + `<td class="num">${usageMoney(t.cost, sym)}</td>`
        + `<td>${usageTierTag(t.tier)}</td>`
        + '</tr>';
    }
    patchHtmlIfChanged(box, html + '</table>');
  }
  if (animate) {
    if (typeof window.staggerRevealCards === 'function') {
      window.staggerRevealCards([scope, box].filter(Boolean), {
        baseDelay: 10,
        stepMs: 45,
        sortVisual: false,
      });
    } else if (typeof window.animateSubPanel === 'function') {
      if (scope) window.animateSubPanel(scope);
      window.animateSubPanel(box);
    }
  }
}

function renderUsageRecent(r) {
  const box = document.getElementById('usageRecent');
  const list = r.entries || [];
  const sym = r.symbol || '¥';
  if (!list.length) { patchHtmlIfChanged(box, renderAppleEmptyState({ icon: 'clock', title: '暂无最近调用流水' })); return; }
  let html = '<table><tr><th>时间</th><th>会话</th><th class="num">轮</th><th class="num">步</th><th class="num">未命中</th><th class="num">命中</th><th class="num">输出</th><th class="num">花费</th><th>时段</th></tr>';
  for (const e of list) {
    html += '<tr>'
      + `<td>${esc(usageTime(e.time))}</td>`
      + `<td title="${esc(e.key || '未归属')}">${esc(usageSessionLabel(e.key))}</td>`
      + `<td class="num">#${esc(e.turn)}</td>`
      + `<td class="num">${esc(e.step)}</td>`
      + `<td class="num">${usageNum(e.cacheMiss)}</td>`
      + `<td class="num">${usageNum(e.cacheHit)}</td>`
      + `<td class="num">${usageNum(e.output)}</td>`
      + `<td class="num">${usageMoney(e.cost, sym)}</td>`
      + `<td>${usageTierTag(e.tier)}</td>`
      + '</tr>';
  }
  patchHtmlIfChanged(box, html + '</table>');
}

function renderUsagePrices(pt) {
  const box = document.getElementById('usagePrices');
  if (!pt || !pt.models) { box.textContent = '（价目表不可用）'; return; }
  const sym = pt.symbol || '¥';
  const tier = pt.nowTier;
  const isFlat = Number(pt.peakMultiplier) === 1 || !(pt.peakWindows && pt.peakWindows.length);
  const unitLabel = pt.currency === 'USD'
    ? '美元 / 百万 token'
    : (pt.currency === 'CNY' || sym === '¥' ? '元 / 百万 token' : `${pt.currency || sym} / 百万 token`);
  let html = isFlat
    ? `<div style="margin-bottom:6px">价目表版本 <code>${esc(pt.version)}</code> ｜ 官方 USD 价目表（全天统一单价，同模型不同思考程度同价，输出含思考 token）</div>`
    : `<div style="margin-bottom:6px">价目表版本 <code>${esc(pt.version)}</code> ｜ 高峰时段为北京时间的 ${esc(pt.peakMultiplier || 2)} 倍价（周一至周五 9:00-12:00、14:00-18:00，法定节假日除外，已内置 ${esc(pt.holidayCount)} 天假期）</div>`;
  html += '<table><tr><th>模型</th><th class="num">缓存命中</th><th class="num">缓存未命中</th><th class="num">输出</th></tr>';
  for (const [name, m] of Object.entries(pt.models)) {
    // 单价与货币符号都可能来自 config.json 的 pricing 覆盖项（运维可写），
    // 不能直接拼进 innerHTML：这里统一走 esc() （数字原样显示仍然是数字）。
    const price = (v) => esc(sym + (Number.isFinite(Number(v)) ? Number(v) : (v ?? '')));
    const hasCustomWrite = Number.isFinite(Number(m.off?.cacheWrite)) && Number(m.off?.cacheWrite) !== Number(m.off?.cacheMiss);
    const subLabel = hasCustomWrite ? `${m.label || name} · 缓存写入 ${sym}${Number(m.off.cacheWrite)}/M` : (m.label || name);
    html += `<tr><td><code>${esc(name)}</code><div class="meta">${esc(subLabel)}</div></td>`
      + `<td class="num">${price(m.off?.cacheHit)}</td>`
      + `<td class="num">${price(m.off?.cacheMiss)}</td>`
      + `<td class="num">${price(m.off?.output)}</td></tr>`;
  }
  html += '</table>';
  html += isFlat
    ? `<div class="meta" style="padding:8px 10px">上表为<b>官方统一单价</b>（${esc(unitLabel)}）。当前时刻属于 <b>${tier ? esc(tier.tierLabel) : '统一价'}</b>${tier?.estimated ? '，且价目表里没有 <code>' + esc(tier.model) + '</code>，按兜底价估算' : ''}。</div>`
    : `<div class="meta" style="padding:8px 10px">上表为<b>空闲时段</b>单价（${esc(unitLabel)}）。当前时刻属于 <b>${tier ? esc(tier.tierLabel) : '—'}</b>${tier?.estimated ? '，且价目表里没有 <code>' + esc(tier.model) + '</code>，按兜底价估算' : ''}。</div>`;
  patchHtmlIfChanged(box, html);
}

async function refreshUsage() {
  const msg = document.getElementById('usageMsg');
  try {
    const r = await api('/api/tokens/summary?limit=200');
    const t = r.totals || {};
    const b = t.buckets || {};
    const sym = r.symbol || '¥';
    const pt = r.priceTable || {};
    const prevFlat = usageIsFlatPricing;
    usageIsFlatPricing = Number(pt.peakMultiplier) === 1 || !(pt.peakWindows && pt.peakWindows.length);
    const desc = document.getElementById('usagePricingDesc');
    if (desc) {
      desc.innerHTML = usageIsFlatPricing
        ? '数据来源是会话事件里的 provider usage。金额按 <b>官方最新 USD 价目表</b>（24 小时统一单价、同模型不区分思考程度）折算；输出单价含思考（thinking/reasoning）token。'
        : `数据来源是会话事件里的实时 Token 用量统计，包含累计总量、各群/私聊分项归属与逐轮调用明细（时段倍乘系数 ${esc(pt.peakMultiplier || 1)}x）。`;
    }
    syncUsageLegendDom();
    if (prevFlat !== usageIsFlatPricing && usageChartData) {
      renderUsageChart(usageChartData);
    }
    document.getElementById('metricUsageCost').textContent = usageMoney(t.cost, sym);
    document.getElementById('metricUsageCostHint').textContent = usageIsFlatPricing
      ? `全天统一单价（${pt.currency || 'USD'}）`
      : `高峰 ${usageMoney(t.byTier?.peak, sym)} ｜ 空闲 ${usageMoney(t.byTier?.off, sym)}`;
    // 仅统计「今日」视图由 refreshOverviewCostMetric() 负责更新 #metricOverviewCost，避免历史累计值覆写总览页「今日花费」
    document.getElementById('metricUsageTokens').textContent = usageNum(t.totalTokens);
    document.getElementById('metricUsageTokensHint').textContent =
      `输入 ${usageNum(t.inputTokens)} ｜ 输出 ${usageNum(b.output)}`;
    document.getElementById('metricUsageHitRate').textContent = usagePct(t.cacheHitRate);
    document.getElementById('metricUsageHitHint').textContent =
      `命中 ${usageNum(b.cacheHit)} ｜ 未命中 ${usageNum(b.cacheMiss)}`;
    document.getElementById('metricUsagePerTurn').textContent = usageMoney(t.avgCostPerTurn, sym);
    document.getElementById('metricUsagePerTurnHint').textContent = usageIsFlatPricing
      ? `${usageNum(t.turns)} 轮 ｜ ${usageNum(t.steps)} 步 ｜ 统一价`
      : `${usageNum(t.turns)} 轮 ｜ ${usageNum(t.steps)} 步 ｜ 当前${r.nowTier?.tier === 'peak' ? '高峰' : '空闲'}时段`;
    renderUsageConversations(r);
    renderUsagePrices(r.priceTable ? { ...r.priceTable, nowTier: r.nowTier } : null);
    syncUsageKeySelect((r.conversations || []).map(c => String(c.key ?? '')));
    if (!document.getElementById('usageTurns').dataset.loaded && usageSelectedKey) refreshUsageTurns();
    void refreshUsageDailyBill();
    void refreshPromptAudit();
    msg.textContent = `✅ 已同步于 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`;
    msg.className = 'meta ok';
  } catch (error) {
    msg.textContent = `❌ 读取失败：${error?.message || '未知错误'}`;
    msg.className = 'meta err';
  }
}

async function refreshUsageTurns({ animate = false } = {}) {
  const box = document.getElementById('usageTurns');
  if (!usageSelectedKey) {
    usageTurnsReqSeq += 1;
    box.innerHTML = '<span class="meta">选择一个会话后加载逐轮明细…</span>';
    box.dataset.loaded = '';
    return;
  }
  const reqKey = usageSelectedKey;
  const seq = ++usageTurnsReqSeq;
  try {
    const r = await api('/api/tokens/turns?key=' + encodeURIComponent(reqKey) + '&limit=200');
    if (seq !== usageTurnsReqSeq || reqKey !== usageSelectedKey) return;
    renderUsageTurns(r, { animate });
    box.dataset.loaded = '1';
  } catch (error) {
    if (seq !== usageTurnsReqSeq || reqKey !== usageSelectedKey) return;
    box.innerHTML = `<span class="meta err">读取失败：${esc(error?.message || '未知错误')}</span>`;
    box.dataset.loaded = '';
  }
}

async function refreshUsageRecent() {
  try {
    renderUsageRecent(await api('/api/tokens/recent?limit=40'));
  } catch (error) {
    document.getElementById('usageRecent').innerHTML = '<span class="meta">（读取失败）</span>';
  }
}

function renderPromptAudit(data) {
  const box = document.getElementById('usagePromptAudit');
  if (!box) return;
  const count = Number(data?.count) || 0;
  const avg = Array.isArray(data?.averageBreakdown) ? data.averageBreakdown : [];
  const latest = data?.latest || null;
  if (!count || !latest) {
    patchHtmlIfChanged(box, renderAppleEmptyState({ icon: 'chart', title: '尚无唤醒 Prompt 采样', hint: '下次群聊或私聊唤醒后自动拆解各模块 Token 占比' }));
    return;
  }
  const latestById = new Map((latest.breakdown || []).map((b) => [b.id, b]));
  const topText = latest.topSection
    ? `最大头：<b>${esc(latest.topSection.label)}</b>（${esc(latest.topSection.pct)}%，约 ${usageNum(latest.topSection.tokens)} tokens）`
    : '';
  let html = `<div class="meta" style="margin-bottom:8px">已统计最近 <b>${count}</b> 轮唤醒 · 最新一轮（<code>${esc(latest.key || '-')}</code> / ${esc(latest.reason || '-')}）估算总计 <b>${usageNum(latest.totalTokens)}</b> tokens（${usageNum(latest.totalChars)} 字符）${topText ? ' · ' + topText : ''}</div>`;
  html += '<table><tr><th>模块组成</th><th class="num">最近一轮估算</th><th class="num">字符数</th><th class="num">多轮平均占比</th></tr>';
  for (const row of avg) {
    const cur = latestById.get(row.id) || { tokens: 0, chars: 0, pct: 0 };
    const pct = Math.max(0, Math.min(100, Number(row.avgPct) || 0));
    html += '<tr>'
      + `<td><b>${esc(row.label)}</b></td>`
      + `<td class="num">${usageNum(cur.tokens)} <span class="meta">(${esc(cur.pct)}%)</span></td>`
      + `<td class="num">${usageNum(cur.chars)}</td>`
      + `<td class="num"><div class="usage-bar-wrap"><span class="usage-bar-track"><span class="usage-bar-fill" style="width:${pct}%"></span></span><span>${esc(pct)}%</span></div></td>`
      + '</tr>';
  }
  patchHtmlIfChanged(box, html + '</table>');
}

function renderSavingsEstimate(est) {
  const box = document.getElementById('usageSavingsEstimate');
  if (!box) return;
  const items = Array.isArray(est?.items) ? est.items : [];
  if (!items.length) {
    patchHtmlIfChanged(box, renderAppleEmptyState({ icon: 'sparkle', title: '暂无省流预估数据' }));
    return;
  }
  const sym = est.currencySymbol || '¥';
  const summaryLine = `<div class="meta" style="margin-bottom:8px">`
    + `基准：按 <b>${usageNum(est.dailyTurnsBasis)}</b> 轮/天 × 单轮均值 <b>${usageNum(est.avgTurnTokens)}</b> tokens 估算`
    + ` · 当前已开策略日均已省约 <b>${usageNum(est.alreadySavedDailyTokens)}</b> tokens（约 <b>${usageMoney(est.alreadySavedDailyCost, sym)}/天</b>）`
    + ` · 还可再省约 <b>${usageNum(est.totalPotentialDailyTokens)}</b> tokens（约 <b>${usageMoney(est.totalPotentialDailyCost, sym)}/天</b>）</div>`;
  let html = '<table><tr><th>省流开关 / 策略</th><th>当前状态</th><th class="num">单次可省</th><th class="num">日均已省 / 可再省</th><th>建议</th></tr>';
  for (const it of items) {
    const badge = it.enabled
      ? `<span class="pill g">${esc(it.currentState)}</span>`
      : `<span class="pill y">${esc(it.currentState)}</span>`;
    const dailyCell = it.potentialDailyTokens > 0
      ? `<span class="ok">可再省 ${usageNum(it.potentialDailyTokens)}</span> <span class="meta">(${usageMoney(it.potentialDailyCost, sym)})</span>`
        + (it.savedDailyTokens > 0 ? `<div class="meta">已省 ${usageNum(it.savedDailyTokens)}</div>` : '')
      : `<span class="meta">已省 ${usageNum(it.savedDailyTokens)} (${usageMoney(it.savedDailyCost, sym)})</span>`;
    html += '<tr>'
      + `<td><b>${esc(it.label)}</b></td>`
      + `<td>${badge}</td>`
      + `<td class="num">${usageNum(it.perTriggerTokens)} tok</td>`
      + `<td class="num">${dailyCell}</td>`
      + `<td class="meta">${esc(it.recommendation || '')}</td>`
      + '</tr>';
  }
  patchHtmlIfChanged(box, summaryLine + html + '</table>');
}

async function refreshSavingsEstimate() {
  const box = document.getElementById('usageSavingsEstimate');
  if (!box) return;
  try {
    const sel = document.getElementById('usageSavingsDailyTurns');
    const dailyTurns = Number(sel?.value) || 60;
    const r = await api(`/api/usage/savings-estimate?dailyTurns=${encodeURIComponent(dailyTurns)}`);
    if (r?.ok) renderSavingsEstimate(r);
  } catch {
    box.innerHTML = '<span class="meta">（事前省流预估读取失败）</span>';
  }
}

async function refreshPromptAudit() {
  const box = document.getElementById('usagePromptAudit');
  if (!box) return;
  try {
    const r = await api('/api/usage/prompt-audit?limit=20');
    if (r?.ok) renderPromptAudit(r);
    const sel = document.getElementById('usageSavingsDailyTurns');
    if (r?.ok && r.savingsEstimate && (!sel || Number(sel.value) === 60)) {
      renderSavingsEstimate(r.savingsEstimate);
    } else {
      void refreshSavingsEstimate();
    }
  } catch {
    box.innerHTML = '<span class="meta">（Prompt 构成读取失败）</span>';
  }
}

function renderUsageDailyBill(data) {
  const box = document.getElementById('usageDailyBillBox');
  const strip = document.getElementById('usageDailySummaryStrip');
  if (!box) return;
  const sym = data?.symbol || '¥';
  const days = Array.isArray(data?.days) ? data.days : [];
  const bySession = Array.isArray(data?.bySession) ? data.bySession : [];
  const tot = data?.totals || {};
  if (strip) {
    strip.textContent = days.length
      ? `合计 ${usageNum(tot.turns)} 轮 · 缓存命中率 ${Number(tot.cacheHitRatePct || 0).toFixed(1)}% · 预估 ${usageMoney(tot.estimatedCost, sym)}`
      : '尚无按日聚合账单';
  }
  if (!days.length) {
    patchHtmlIfChanged(box, renderAppleEmptyState({ icon: 'chart', title: '所选时间窗内尚无按日账单', hint: '产生对话回复后自动按日与会话写入本地账本' }));
    return;
  }
  let html = '<table><tr><th>日期 (北京时间)</th><th class="num">对话轮数</th><th class="num">未命中输入</th><th class="num">缓存命中</th><th class="num">缓存命中率</th><th class="num">输出</th><th class="num">思考 Token</th><th class="num">当日预估花费</th></tr>';
  for (const d of days) {
    const inTok = Number(d.inputTokens) || 0;
    const hitTok = Number(d.cacheReadTokens) || 0;
    const writeTok = Number(d.cacheWriteTokens) || 0;
    const totIn = inTok + hitTok + writeTok;
    const hitPct = totIn > 0 ? `${((hitTok / totIn) * 100).toFixed(1)}%` : '—';
    html += '<tr>'
      + `<td><b>${esc(d.day)}</b></td>`
      + `<td class="num">${usageNum(d.turns)}</td>`
      + `<td class="num">${usageNum(inTok)}</td>`
      + `<td class="num">${usageNum(hitTok)}</td>`
      + `<td class="num">${esc(hitPct)}</td>`
      + `<td class="num">${usageNum(d.outputTokens)}</td>`
      + `<td class="num">${usageNum(d.reasoningTokens)}</td>`
      + `<td class="num"><b>${usageMoney(d.estimatedCost, sym)}</b></td>`
      + '</tr>';
  }
  html += '</table>';
  if (bySession.length > 0) {
    const topChips = bySession.slice(0, 6).map((s) => {
      const sIn = (Number(s.inputTokens) || 0) + (Number(s.cacheReadTokens) || 0);
      const sHit = sIn > 0 ? `${(((Number(s.cacheReadTokens) || 0) / sIn) * 100).toFixed(0)}%命中` : '';
      return `<span class="pill" style="margin:2px 4px">${esc(usageSessionLabel(s.sessionKey))}：${usageNum(s.turns)}轮 · ${usageMoney(s.estimatedCost, sym)}${sHit ? ` (${esc(sHit)})` : ''}</span>`;
    }).join('');
    html += `<div class="meta" style="padding:8px 10px">窗口内活跃会话消耗 Top：${topChips}</div>`;
  }
  patchHtmlIfChanged(box, html);
}

async function refreshUsageDailyBill() {
  const box = document.getElementById('usageDailyBillBox');
  if (!box) return;
  try {
    const sel = document.getElementById('usageDailyDaysSelect');
    const days = Math.min(365, Math.max(1, Number(sel?.value) || 14));
    const r = await api(`/api/tokens/daily-bill?days=${encodeURIComponent(days)}`);
    if (r?.ok) renderUsageDailyBill(r);
  } catch (err) {
    box.innerHTML = `<span class="meta err">按日账单读取失败：${esc(err?.message ?? err)}</span>`;
  }
}

document.getElementById('usageDailyDaysSelect')?.addEventListener('change', () => {
  void refreshUsageDailyBill();
});

document.getElementById('usageSavingsDailyTurns')?.addEventListener('change', () => {
  void refreshSavingsEstimate();
});

document.getElementById('usageRefresh').addEventListener('click', () => {
  refreshUsage();
  refreshUsageDailyBill();
  refreshUsageChart();
  refreshUsageTurns();
  refreshUsageRecent();
  refreshPromptAudit();
  refreshSavingsEstimate();
  showConsoleToast('用量已刷新');
});
document.getElementById('usageTurnsLoad').addEventListener('click', () => refreshUsageTurns({ animate: true }));
document.getElementById('usageKeySelect').addEventListener('change', (ev) => {
  usageSelectedKey = ev.target.value;
  refreshUsageTurns({ animate: true });
});
document.getElementById('usageClear').addEventListener('click', async () => {
  if (!(await uiConfirm('确定清空 token 用量账本？累计花费与逐轮明细都会被重置清空。'))) return;
  const msg = document.getElementById('usageMsg');
  try {
    const r = await api('/api/tokens/reset', 'POST', {});
    msg.textContent = r.ok ? '✅ 账本已清空' : ('❌ ' + (r.error || '失败'));
    msg.className = r.ok ? 'meta ok' : 'meta err';
  } catch (error) {
    msg.textContent = '❌ ' + (error?.message || '失败');
    msg.className = 'meta err';
  }
  usageSelectedKey = '';
  document.getElementById('usageTurnScope').textContent = '—';
  document.getElementById('usageTurns').dataset.loaded = '';
  refreshUsage();
  refreshUsageDailyBill();
  refreshUsageRecent();
});

