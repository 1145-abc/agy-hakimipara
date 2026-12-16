/**
 * 控制台总览页可观测性仪表盘、并发监控与实时动态预览子视图 (public/views/overview-dashboard.js)
 *
 * 从 `public/views/router.js` 拆出并注册至 `window.HakimiViews`。
 */
function formatObsMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '—';
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 1 : 2)}s` : `${Math.round(n)}ms`;
}
function formatObsUptime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}h ${m}m ${r}s`;
  if (m > 0) return `${m}m ${r}s`;
  return `${r}s`;
}
function renderObservabilityCard(obs) {
  if (!obs || typeof obs !== 'object') return;
  const upEl = document.getElementById('obsUptimeText');
  if (upEl) upEl.textContent = formatObsUptime(obs.uptimeSec);
  const t = obs.turns || {};
  const lat = obs.latency || {};
  const mem = obs.memory || {};

  const statMemEl = document.getElementById('ovStatMem');
  if (statMemEl) {
    statMemEl.textContent = Number.isFinite(Number(mem.rssMb)) && Number(mem.rssMb) > 0
      ? `${Number(mem.rssMb).toFixed(0)}MB`
      : '—';
  }
  const statTurnsEl = document.getElementById('ovStatTurns');
  if (statTurnsEl) {
    statTurnsEl.textContent = `${t.replied || 0} / ${t.silent || 0}`;
  }
  const statRateEl = document.getElementById('ovStatRate');
  if (statRateEl) {
    const hasRate = t.replyRatePct != null;
    statRateEl.textContent = hasRate ? `${t.replyRatePct}%` : '—';
    const rateChip = statRateEl.closest('.ov-stat-chip');
    if (rateChip) rateChip.hidden = !hasRate;
  }
  const statLatEl = document.getElementById('ovStatLat');
  if (statLatEl) {
    const hasLat = lat.sampleCount > 0;
    statLatEl.textContent = hasLat ? formatObsMs(lat.avgMs) : '—';
    const latChip = statLatEl.closest('.ov-stat-chip');
    if (latChip) latChip.hidden = !hasLat;
  }
  const ffMod = (Array.isArray(obs.modules) ? obs.modules : []).find((m) => m && m.id === 'ffmpeg');
  if (ffMod) {
    renderFfmpegCapabilityStatus({ available: Boolean(ffMod.ok), detail: ffMod.detail || '' });
  }
  renderClientLsSpeedupPanel(obs.clientLsSpeedup || null, __ovLastSocialV2Config);
}

function renderConcurrencyPanel(data, perf) {
  const el = id => document.getElementById(id);
  if (!el('ovLoadTitle')) return;
  const { live, peak, stages, top } = data || {};
  const loop = data?.loop == null ? '待采样' : data.loop + ' ms';
  el('ovLoadTitle').textContent = live
    ? '多群并发 · ' + live.lanes + ' 个活跃会话 · ' + live.mux + ' 帧排队 · 主线程延迟 P95 ' + loop
    : '多群并发 · 暂无监控数据';
  for (const id of ['ovLoadCards', 'ovLoadStages', 'ovLoadGroups']) el(id).replaceChildren();
  el('ovLoadInfo').textContent = live
    ? '本次运行累计合并 ' + data.merged + ' 帧 · 暂停读取 ' + data.pauses + ' 次 · 文字优先调度 ' + (data.promotions ?? 0) + ' 次 · 轨迹复用 '
      + (data.trajectoryHits ?? 0) + ' / ' + (data.trajectoryReads ?? 0) + ' 次 · 并发指标各保留最近 ' + data.cap + ' 条 · 主线程按 20 ms 采样，约每分钟重置'
    : '';
  if (!live) return;
  for (const [key, title] of [['intake', '处理中入站'], ['slots', '使用中槽位'], ['heavy', '图片回合'], ['lanes', '活跃会话'], ['mux', '待处理帧']]) {
    const card = document.createElement('div');
    card.className = 'lg-inset-box';
    card.style.cssText = 'padding:10px;border-radius:10px';
    const number = document.createElement('strong');
    number.style.cssText = 'display:block;font-size:1.4em;font-variant-numeric:tabular-nums';
    number.textContent = live[key];
    const hint = document.createElement('div');
    hint.className = 'meta';
    hint.textContent = '峰值 ' + peak[key];
    card.append(title, number, hint);
    el('ovLoadCards').append(card);
  }
  function row(id, values) {
    const tr = document.createElement('tr');
    values.forEach((value, i) => {
      const td = document.createElement('td');
      if (!i) td.style.textAlign = 'left';
      td.textContent = value ?? '—';
      tr.append(td);
    });
    el(id).append(tr);
  }
  for (const [key, title] of [['voiceMs', '语音转写'], ['intakeQueueMs', '入站保序'], ['muxQueueMs', '事件排队'],
    ['slotWaitMs', '等待模型槽位'], ['textSlotWaitMs', '文字等槽'], ['imageSlotWaitMs', '图片等槽'],
    ['longSlotWaitMs', '长上下文等槽'], ['backgroundSlotWaitMs', '后台等槽'], ['slotHeldMs', '槽位占用'], ['requestToReadyMs', '请求至首条就绪'],
    ['trajectoryBytes', '轨迹大小'], ['trajectoryParseMs', '轨迹解析']]) {
    const stats = stages[key] ?? perf?.stages?.[key];
    const fmt = n => key === 'trajectoryBytes' ? (n / 1024).toFixed(1) + ' KiB' : n + ' ms';
    row('ovLoadStages', [title, stats && fmt(stats.p50), stats && fmt(stats.p95), stats?.n ?? 0]);
  }
  if (!top.length) row('ovLoadGroups', ['等待首条回执', null, null, null, 0]);
  for (const group of top) row('ovLoadGroups', [group.label, group.wait?.p95, group.model?.p95, group.total.p95, group.total.n]);
}

function renderQqFirstReply(cohorts) {
  const target = document.getElementById('ovQqFirstReply');
  if (!target) return;
  if (!cohorts?.length) {
    target.textContent = '暂无可比较的首条回复回执。';
    return;
  }
  const sections = [];
  for (const [backend, mode] of [['agy-cli', 'CLI'], ['client-ls', '免 CLI']]) {
    for (const [conversation, kind] of [['first', '新会话'], ['continued', '续聊'], ['unknown', '会话状态未知']]) {
      const cohort = cohorts.find(item => item.backend === backend && item.conversation === conversation);
      if (!cohort) continue;
      const block = document.createElement('details');
      const heading = document.createElement('summary');
      heading.textContent = mode + ' · ' + kind + ' · ' + cohort.n + ' 条' + (cohort.n < 20 ? '（样本少）' : '');
      const table = document.createElement('table');
      table.style.cssText = 'width:100%;text-align:right;font-variant-numeric:tabular-nums';
      function appendRow(parent, cells, tag) {
        const tr = document.createElement('tr');
        for (const value of cells) {
          const cell = document.createElement(tag);
          if (!tr.firstChild) cell.style.textAlign = 'left';
          cell.textContent = value;
          tr.append(cell);
        }
        parent.append(tr);
      }
      const header = document.createElement('thead');
      appendRow(header, ['阶段', 'P50', 'P95', '样本'], 'th');
      const body = document.createElement('tbody');
      for (const [key, name] of [
        ['inboundMs', '接收至调度'], ['mergeMs', '合并等待'], ['wakeToRequestMs', '唤醒至请求'],
        ['firstTextMs', '请求至首段文本'], ['textToReadyMs', '首段文本至回复就绪'],
        ['sendQueueMs', '就绪至发送'], ['oneBotMs', 'OneBot 发送至确认'], ['totalMs', '收到至确认'],
      ]) {
        const stat = cohort.stages?.[key];
        appendRow(body, [name, stat?.p50 ?? '—', stat?.p95 ?? '—', stat?.n ?? 0], 'td');
      }
      table.append(header, body);
      block.append(heading, table);
      sections.push(block);
    }
  }
  const open = [...target.children].filter(el => el.open).map(el => el.firstChild.textContent.split(' · ').slice(0, 2).join(' · '));
  for (const section of sections) {
    section.open = open.includes(section.firstChild.textContent.split(' · ').slice(0, 2).join(' · '));
  }
  target.replaceChildren(...sections);
}

function renderClientLsSpeedupPanel(cls, socialV2Cfg) {
  renderConcurrencyPanel(cls?.concurrency, cls?.performance);
  const badgeEl = document.getElementById('ovClsBadge');
  if (!badgeEl) return;
  const setChip = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
  };
  const perf = cls?.performance;
  renderQqFirstReply(perf?.qqFirstReply);
  const rows = document.getElementById('ovChainRows');
  if (rows) {
    const c = perf?.counts || {};
    const total = perf?.stages?.endToEndMs;
    setChip('ovChainSummary', total
      ? '全链路耗时 · 首泡确认 P50 / P95 为 ' + total.p50 + ' / ' + total.p95 + ' ms · ' + total.n + ' 条'
      : '全链路耗时 · 暂无完整回执');
    setChip('ovChainCounts', [
      ['回合', perf?.n], ['失败', c.failed], ['缺回执', c.missingReceipt], ['静默', c.silent],
      ['预热复用', c.prewarmReused], ['查询向量命中', c.embedCacheHit], ['合并请求', c.embedJoined],
      ['记忆向量复用条数', c.vectorHits], ['记忆向量读取条数', c.vectorReads],
      ['跳过向量', c.embedSkipped], ['召回超时', c.recallDeadline], ['图片超时', c.imageDeadline],
    ].map(([label, n]) => label + ' ' + (n || 0)).join(' · '));
    const labels = {
      endToEndMs: '收消息至首泡确认', intakeMs: '收消息至调度', wakeWaitMs: '调度至唤醒（含重试）',
      retryWaitMs: '重试等待', prepareMs: '唤醒至入队', sessionInitMs: '会话初始化',
      recallMs: '记忆召回（含预热）', imageMs: '图片准备（含预热）', inputWaitMs: '现场等待输入',
      promptBuildMs: '组装提示', enqueueMs: '提示完成至入队', sessionQueueMs: '会话排队',
      lookupMs: '宿主代查', continuationQueueMs: '代查续答排队',
      standbyWaitMs: '等待会话预建（未占槽）', slotWaitMs: '等待空闲槽位', backendSelectMs: '选择后端', dispatchPrepMs: '提交准备',
      submitAckMs: '提交确认', requestToTextMs: '请求至首段文本', textToReadyMs: '文本至首泡就绪',
      textToAckMs: '首段文本至首泡确认', sendQueueMs: '首泡就绪至发送',
      readyToAckMs: '首泡就绪至确认', transportMs: '发送至确认', modelMs: '模型整轮',
      archiveMs: '归档', releaseLagMs: '完成至释放', slotHeldMs: '槽位占用',
    };
    const cacheRows = [];
    for (const [gap, interval] of [['short', '不足 5 分钟'], ['long', '至少 5 分钟']]) {
      for (const [kind, label] of [['hit', '有命中'], ['miss', '零命中'], ['unknown', '未上报']]) {
        const data = perf?.cacheLatency?.[gap + '_' + kind];
        const fmt = stage => stage ? stage.p50 + ' / ' + stage.p95 : '—';
        const tr = document.createElement('tr');
        for (const value of [interval + ' · ' + label, fmt(data?.requestToTextMs), fmt(data?.endToEndMs), data?.n ?? 0]) {
          const td = document.createElement('td');
          td.textContent = String(value);
          if (!tr.firstChild) td.style.textAlign = 'left';
          tr.appendChild(td);
        }
        cacheRows.push(tr);
      }
    }
    document.getElementById('ovCacheLatency')?.replaceChildren(...cacheRows);
    const slow = perf?.slow;
    const stageName = key => labels[key] || ({
      sendQueueMs: '发送前等待', beforeLookupMs: '首轮入队至代查', untracked: '未覆盖时段合计',
    })[key] || '未分类';
    const causes = (slow?.causes || []).slice(0, 3).map(item =>
      stageName(item.stage) + ' ' + item.n + ' 条').join(' · ');
    setChip('ovSlowSummary', slow
      ? '慢回复（首条确认 ≥ ' + slow.thresholdMs + ' ms）共 ' + slow.n + ' 条'
        + (causes ? ' · 最长阶段分布前三项：' + causes + '。以下按总耗时列出最慢的 5 条以内。' : '')
      : '慢回复 · 待采样');
    document.getElementById('ovSlowRanking')?.replaceChildren(...(slow?.worst || []).map(item => {
      const li = document.createElement('li');
      li.textContent = '共 ' + item.total + ' ms · ' + stageName(item.stage) + ' ' + item.ms + ' ms';
      return li;
    }));
    rows.replaceChildren(...Object.entries(labels).map(([key, label]) => {
      const stage = perf?.stages?.[key];
      const tr = document.createElement('tr');
      for (const value of [label, stage?.p50 ?? '—', stage?.p95 ?? '—', stage?.n ?? 0]) {
        const td = document.createElement('td');
        td.textContent = String(value);
        if (value === label) td.style.textAlign = 'left';
        tr.appendChild(td);
      }
      return tr;
    }));
  }
  const transcript = cls?.transcriptSource;
  setChip('ovClsTranscriptSource', transcript?.samples
    ? '日志 ' + transcript.disk + ' · RPC ' + transcript.trajectory + ' · 无正文 ' + transcript.noText + ' · 监听报错 ' + transcript.watchErrorTurns
    : '—');
  if (cls && typeof cls === 'object') {
    const stages = cls.stages || {};
    const fmtMs = (ms) => (Number(ms) > 0 ? formatObsMs(Number(ms)) : '—');
    setChip('ovClsRpcMs', fmtMs(stages.rpcDispatchP50Ms));
    setChip('ovClsFirstDeltaMs', fmtMs(stages.firstDeltaP50Ms));
    setChip('ovClsFirstText', stages.firstTextCount
      ? `${fmtMs(stages.firstTextP50Ms)} / ${fmtMs(stages.firstTextP95Ms)} · ${stages.firstTextCount} 轮` : '—');
    const tools = cls.tools;
    setChip('ovClsToolUsage', tools?.turns
      ? `${tools.noToolTurns} / ${tools.turns} · ${tools.steps} / ${tools.calls}` : '—');
    setChip('ovClsFirstBubbleMs', stages.firstBubbleP50Ms
      ? `${fmtMs(stages.firstBubbleP50Ms)} / ${fmtMs(stages.firstBubbleP95Ms)}` : '—');
    const d = cls.delivery;
    setChip('ovDeliveryTotal', d?.sampleCount ? `${fmtMs(d.endToEndMs.p50)} / ${fmtMs(d.endToEndMs.p95)} · ${d.sampleCount} 轮` : '—');
    const byScene = Object.entries({ private: '私聊', group: '群聊', image: '含图', text: '纯文字' })
      .filter(([key]) => d?.breakdown?.[key]?.sampleCount)
      .map(([key, label]) => {
        const row = d.breakdown[key];
        return `${label} ${fmtMs(row.p50)} / ${fmtMs(row.p95)}（${row.sampleCount}）`;
      });
    setChip('ovDeliveryBreakdown', byScene.join(' · ') || '—');
    setChip('ovDeliveryRetry', d?.retryCount
      ? `${d.retryCount} 次 · ${fmtMs(d.retryWaitMs.p50)} / ${fmtMs(d.retryWaitMs.p95)}` : '—');
    setChip('ovDeliveryParts', d?.sampleCount ? [d.intakeMs, d.debounceMs, d.prepareMs, d.queueMs].map(x => x.p50).join(' / ') + ' ms' : '—');
    setChip('ovDeliveryOutbound', d?.outboundCount
      ? [d.beforeSendMs, d.sendQueueMs, d.transportMs].map(x => `${x.p50} / ${x.p95}`).join(' · ') + ' ms' : '—');
    setChip('ovClsTotalMs', fmtMs(stages.totalTurnP50Ms));
    const savedMs = Number(cls.savedLeadMs) || 0;
    setChip('ovClsSavedMs', savedMs > 0 ? `-${formatObsMs(savedMs)}` : '—');
    const streamTurns = Number(cls.streamedFirstBubbleTurns) || 0;
    const splitTurns = Number(cls.sentenceSplitStreamTurns) || 0;
    setChip(
      'ovClsStreamRate',
      cls.streamHitRatePct != null
        ? `${cls.streamHitRatePct}% (${streamTurns}轮 / 标点${splitTurns})`
        : '—',
    );
    if (Number(stages.firstBubbleP50Ms) > 0) {
      const savedTxt = savedMs > 0 ? ` · 提前 ${formatObsMs(savedMs)}` : '';
      badgeEl.textContent = `首泡 P50 ${formatObsMs(stages.firstBubbleP50Ms)}${savedTxt}`;
    } else if (Number(stages.totalTurnP50Ms) > 0) {
      badgeEl.textContent = `整轮 P50 ${formatObsMs(stages.totalTurnP50Ms)}`;
    } else {
      badgeEl.textContent = '极速链路已就绪';
    }
  }
  const fp = socialV2Cfg && typeof socialV2Cfg === 'object' && socialV2Cfg.fastPath
    ? socialV2Cfg.fastPath
    : null;
  setChip('ovClsCompactStatus', fp?.simpleQuestionCompact !== false && (fp?.enabled === false || fp?.promptDiet === false)
    ? '暂未生效，需开启极速链路和同会话增量瘦身。' : '');
  document.querySelectorAll('input[data-cls-fp]').forEach((chk) => {
    const key = chk.getAttribute('data-cls-fp');
    if (!key || chk.disabled) return;
    if (fp) chk.checked = fp[key] !== false;
  });
}

let __ovClsEventsBound = false;
function ensureClientLsSpeedupEventsBound() {
  if (__ovClsEventsBound) return;
  __ovClsEventsBound = true;
  document.addEventListener('change', async (ev) => {
    const chk = ev.target?.closest?.('input[data-cls-fp]');
    if (!chk) return;
    const key = chk.getAttribute('data-cls-fp');
    if (!key) return;
    const nextVal = Boolean(chk.checked);
    chk.disabled = true;
    try {
      const res = await api('/api/socialV2/config', 'POST', {
        fastPath: { [key]: nextVal },
      });
      if (!res || res.ok === false) {
        throw new Error(res?.error || '保存提速开关失败');
      }
      const compact = key === 'simpleQuestionCompact';
      const fp = res.config?.fastPath;
      if (compact && fp?.simpleQuestionCompact !== nextVal) {
        throw new Error('当前后端未确认 QQ 简单问句设置');
      }
      if (res?.config) {
        __ovLastSocialV2Config = res.config;
        renderClientLsSpeedupPanel(lastKnownStatus?.observability?.clientLsSpeedup || null, __ovLastSocialV2Config);
      }
      if (key === 'directAtTurbo' && nextVal && res?.config?.fastPath?.directAtTurbo !== true) {
        throw new Error('当前后端未确认开启群聊直接 @ 加速');
      }
      const label = compact ? 'QQ 简单问句精简上下文'
        : key === 'directAtTurbo' ? '群聊直接 @ 加速' : `免 CLI 提速项：${key}`;
      if (compact && nextVal && (fp.enabled === false || fp.promptDiet === false)) {
        showConsoleToast('已保存，暂未生效。请开启极速链路和同会话增量瘦身。');
      } else {
        showConsoleToast(`已${nextVal ? '开启' : '关闭'}${label}`);
      }
    } catch (err) {
      chk.checked = !nextVal;
      showConsoleToast(`保存失败：${err?.message || err}`);
    } finally {
      chk.disabled = false;
    }
  });
  const runClsBench = async (refreshMcp) => {
    const drawer = document.getElementById('ovClientLsSpeedupDrawer');
    if (drawer && !drawer.open) drawer.open = true;
    const resEl = document.getElementById('ovClsBenchResult');
    const pingBtn = document.getElementById('btnOvClsPing');
    const mcpBtn = document.getElementById('btnOvClsRefreshMcp');
    if (pingBtn) pingBtn.disabled = true;
    if (mcpBtn) mcpBtn.disabled = true;
    if (resEl) {
      resEl.hidden = false;
      resEl.textContent = refreshMcp ? '正在通知 Antigravity LS 热刷极速精简 MCP 并探测延迟…' : '正在探测本机 Antigravity LS RPC 延迟与 MCP 工具挂载数…';
    }
    try {
      const out = await api('/api/system/client-ls-speedup/bench', 'POST', { refreshMcp });
      if (!out || (out.ok === false && !out.probe)) {
        throw new Error(out?.error || '测速接口未返回有效探测结果');
      }
      const p = out?.probe || {};
      if (out?.metrics) renderClientLsSpeedupPanel(out.metrics, __ovLastSocialV2Config);
      if (!p.connected) {
        const msg = '⚠️ 未探测到运行中的 Antigravity 客户端 LS 进程（请确认客户端已打开）。';
        if (resEl) resEl.textContent = msg;
        showConsoleToast('未探测到运行中的 Antigravity 客户端 LS 进程');
        return;
      }
      if (Number.isFinite(Number(p.rpcPingMs))) {
        const rpcEl = document.getElementById('ovClsRpcMs');
        if (rpcEl && (rpcEl.textContent === '—' || String(rpcEl.textContent || '').startsWith('RTT '))) {
          rpcEl.textContent = `RTT ${p.rpcPingMs}ms`;
        }
        const badgeEl = document.getElementById('ovClsBadge');
        if (badgeEl && (badgeEl.textContent === '待采样' || String(badgeEl.textContent || '').startsWith('LS RTT '))) {
          badgeEl.textContent = `LS RTT ${p.rpcPingMs}ms`;
        }
      }
      const slimHint = p.slimActive ? ' [client_ls_slim 极速瘦身生效]' : (p.mcpToolCount > 75 ? ' [当前仍为旧全量工具，可点右侧热刷]' : '');
      const refHint = refreshMcp ? ` · 总耗时 ${p.durationMs ?? 0}ms` : '';
      if (resEl) {
        resEl.textContent = `✅ LS RPC RTT ${p.rpcPingMs ?? '—'}ms · MCP ${p.mcpReady ? 'READY' : (p.mcpStatus || '未就绪')} · OneBot 工具数 ${p.mcpToolCount ?? 0}${slimHint}${refHint}`;
      }
      if (refreshMcp) {
        showConsoleToast(p.refreshed ? `已热刷极速 MCP · RTT ${p.rpcPingMs ?? '—'}ms` : 'LS 已响应，但热刷未确认');
      } else {
        showConsoleToast(`LS RPC 测速完成：RTT ${p.rpcPingMs ?? '—'}ms · MCP 工具数 ${p.mcpToolCount ?? 0}`);
      }
    } catch (err) {
      const errText = err?.message || String(err);
      if (resEl) resEl.textContent = `❌ 测速失败：${errText}`;
      showConsoleToast(`LS RPC 测速失败：${errText}`);
    } finally {
      if (pingBtn) pingBtn.disabled = false;
      if (mcpBtn) mcpBtn.disabled = false;
    }
  };
  document.addEventListener('click', (ev) => {
    if (ev.target?.closest?.('#btnOvClsPing')) {
      ev.preventDefault();
      runClsBench(false);
    } else if (ev.target?.closest?.('#btnOvClsRefreshMcp')) {
      ev.preventDefault();
      runClsBench(true);
    }
  });
}
ensureClientLsSpeedupEventsBound();

function renderFfmpegCapabilityStatus(ff) {
  if (!ff || typeof ff !== 'object') return;
  const available = Boolean(ff.available);
  const statEl = document.getElementById('ovStatFfmpeg');
  const chipEl = document.getElementById('ovStatFfmpegChip');
  const ovNoticeEl = document.getElementById('ovFfmpegNotice');
  const stickerNoticeEl = document.getElementById('stickerFfmpegNotice');

  if (statEl) {
    statEl.textContent = available ? '多帧网格' : '首帧降级';
    statEl.className = available ? 'ok' : '';
  }
  if (chipEl) {
    chipEl.hidden = available;
    chipEl.title = available
      ? `FFmpeg 已就绪（${ff.path || 'PATH'}）：QQ 动态 GIF 自动抽帧拼成多帧网格识别`
      : '未检测到本机 ffmpeg：QQ 动态 GIF 已自动启用内置首帧 PNG 解码兜底；安装 ffmpeg 加入 PATH（或在 config.json 配置 socialV2.voice.ffmpegPath）可开启多帧网格识别与语音音量调节';
  }
  const missingHtml = '💡 <strong>未检测到 FFmpeg</strong>：QQ 动态 GIF 已自动启用<strong>内置首帧 PNG 识别兜底</strong>（不会报错拒发）；如需开启 GIF 多帧网格拼图识别、动图体积压缩与语音音量处理，请安装 <code>ffmpeg</code> 加入系统 <code>PATH</code> 或在 <code>config.json</code> 配置 <code>socialV2.voice.ffmpegPath</code>。';
  if (ovNoticeEl) {
    ovNoticeEl.hidden = available;
    if (!available) ovNoticeEl.innerHTML = missingHtml;
  }
  if (stickerNoticeEl) {
    stickerNoticeEl.hidden = false;
    stickerNoticeEl.innerHTML = available
      ? `✅ <strong>FFmpeg 动图引擎已就绪</strong>${ff.path ? `（<code>${esc(ff.path)}</code>）` : ''}：支持 QQ 动态 GIF 自动抽帧拼成多帧网格供猫猫识别，并支持表情动图压缩。`
      : missingHtml;
  }
}

let __ovLivePreviewInFlight = false;
let __lastOvLivePreviewHtml = '';
let __ovExtrasFetchAt = 0;
let __ovExtrasInFlight = false;
let __ovLastSocialV2Config = null;
let __ovLastSocialV2Slang = null;
let __ovLastWakeHourly = null;
let __ovLastDouyinStatus = null;
let __ovLastNcmStatus = null;
let __ovLastMemOverview = null;
let __ovSelectedPresetId = '';

const OV_PRESET_LABELS = Object.freeze({
  eco: '极简省流',
  balanced: '日常均衡',
  lively: '活跃群聊',
  full: '完整模式',
  custom: '自定义配置',
});

function syncOverviewPresetFromV2(activeId) {
  const id = String(activeId ?? '').trim();
  __ovSelectedPresetId = OV_PRESET_LABELS[id] ? id : '';
  __ovExtrasFetchAt = 0;
  const nameEl = document.getElementById('ovPresetName');
  if (!nameEl) return;
  if (__ovSelectedPresetId) {
    nameEl.textContent = OV_PRESET_LABELS[__ovSelectedPresetId];
  } else if (id.startsWith('custom:')) {
    const targetId = id.slice(7);
    const list = typeof v2CustomPresetsCache !== 'undefined' && Array.isArray(v2CustomPresetsCache) ? v2CustomPresetsCache : [];
    const found = list.find((p) => p && p.id === targetId);
    nameEl.textContent = found?.name || '自定义预设';
  } else if (id === '') {
    nameEl.textContent = '手动微调';
  }
}

function matchesOvCustomPreset(c, customPreset) {
  if (!c || !customPreset || typeof customPreset !== 'object' || !customPreset.socialV2) return false;
  const w = c.wake || {};
  const pa = c.proactive || {};
  const stk = c.sticker || {};
  const cpV2 = customPreset.socialV2 || {};
  const cpW = cpV2.wake || {};
  const cpPa = cpV2.proactive || {};
  const cpStk = cpV2.sticker || {};
  if (Math.abs(Number(w.recommendedProbability ?? 0.05) - Number(cpW.recommendedProbability ?? 0.05)) > 0.001) return false;
  if (Number(w.maxWakePerHour ?? 12) !== Number(cpW.maxWakePerHour ?? 12)) return false;
  if ((w.preSleepWaitEnabled === true) !== (cpW.preSleepWaitEnabled === true)) return false;
  if ((pa.enabled === true) !== (cpPa.enabled === true)) return false;
  if ((pa.ownerPrivateEnabled === true) !== (cpPa.ownerPrivateEnabled === true)) return false;
  if (Math.abs(Number(stk.sendProbability ?? 1) - Number(cpStk.sendProbability ?? 1)) > 0.001) return false;
  if ((w.participationHintEnabled !== false) !== (cpW.participationHintEnabled !== false)) return false;
  if ((w.proactiveHintEnabled !== false) !== (cpW.proactiveHintEnabled !== false)) return false;
  return true;
}

function detectOverviewPresetLabel(c) {
  if (c && typeof c === 'object') {
    if (c.activePreset === '') {
      __ovSelectedPresetId = '';
      return '手动微调';
    }
    const saved = String(c.activePreset || '').trim();
    if (saved.startsWith('custom:')) {
      const targetId = saved.slice(7);
      const list = Array.isArray(c.customPresets) ? c.customPresets : [];
      const found = list.find((p) => p && p.id === targetId);
      if (found) {
        __ovSelectedPresetId = '';
        return found.name || '自定义预设';
      }
    }
    const explicitValid = ['eco', 'balanced', 'lively', 'full'].includes(saved)
      || (saved === 'custom' && Boolean(c.customPreset));
    if (explicitValid && OV_PRESET_LABELS[saved]) {
      __ovSelectedPresetId = saved;
      return OV_PRESET_LABELS[saved];
    }
    if (Array.isArray(c.customPresets) && c.customPresets.length > 0) {
      const hitNamed = c.customPresets.find((p) => matchesOvCustomPreset(c, p));
      if (hitNamed) return hitNamed.name || '自定义预设';
    }
  }
  if (__ovSelectedPresetId && OV_PRESET_LABELS[__ovSelectedPresetId]) {
    return OV_PRESET_LABELS[__ovSelectedPresetId];
  }
  if (!c || typeof c !== 'object') return '默认配置';
  if (matchesOvCustomPreset(c, c.customPreset)) return c.customPreset?.name || '自定义配置';
  const w = c.wake || {};
  const pa = c.proactive || {};
  const curProb = Number(w.recommendedProbability ?? 0.05);
  if (curProb <= 0.001) return '极简省流';
  if (w.preSleepWaitEnabled === true || (pa.enabled === true && curProb >= 0.075)) return '完整模式';
  if (pa.enabled === true || curProb >= 0.045) return '活跃群聊';
  return '日常均衡';
}

function renderOverviewPresetTile(cfg, paused, extra = {}) {
  const nameEl = document.getElementById('ovPresetName');
  const dotEl = document.getElementById('ovPresetDot');
  const metaEl = document.getElementById('ovPresetMeta');
  const toolsEl = document.getElementById('ovPresetTools');
  const quotaTextEl = document.getElementById('ovPresetQuotaText');
  const quotaFillEl = document.getElementById('ovPresetQuotaFill');
  if (!nameEl || !dotEl || !metaEl) return;
  if (!cfg || typeof cfg !== 'object') {
    dotEl.className = paused ? 'ov-dot is-err' : 'ov-dot is-idle';
    if (paused) nameEl.textContent = '已暂停';
    return;
  }
  const w = cfg.wake || {};
  const pa = cfg.proactive || {};
  const stk = cfg.sticker || {};
  const ttsOn = cfg.voice?.tts?.enabled === true;
  const stkOn = stk.enabled !== false;
  const kmOn = cfg.kaomoji?.enabled === true;
  const paOn = pa.enabled === true;
  const waitOn = w.preSleepWaitEnabled === true;
  const slangCfg = extra.slang || __ovLastSocialV2Slang || {};
  const slangOn = Boolean(slangCfg.autoExtract || slangCfg.autoResearch);
  const probPct = Math.round(Number(w.recommendedProbability ?? 0.05) * 100);
  const hourCap = Number(w.maxWakePerHour ?? 12);
  nameEl.textContent = detectOverviewPresetLabel(cfg);
  if (paused || cfg.enabled === false) {
    dotEl.className = 'ov-dot is-err';
  } else {
    dotEl.className = 'ov-dot is-ok';
  }
  metaEl.textContent = `接话 ${probPct}% · 限 ${hourCap}次/时`;
  metaEl.title = `随机接话概率 ${probPct}%，每小时最多唤醒 ${hourCap} 次`;

  if (toolsEl) {
    const vals = (cfg.tools && typeof cfg.tools === 'object') ? Object.values(cfg.tools) : [];
    const total = vals.length;
    const onCount = vals.filter((v) => v === true).length;
    toolsEl.textContent = total > 0 ? `工具 ${onCount}/${total}` : '工具 —';
    toolsEl.title = total > 0 ? `已开启 ${onCount} / ${total} 个工具` : '';
  }

  const capPairs = [
    ['表情包', stkOn],
    ['颜文字', kmOn],
    ['语音', ttsOn],
    ['冒泡', paOn],
    ['黑话', slangOn],
    ['蹲守', waitOn],
  ];
  const onCaps = capPairs.filter(([, on]) => on).map(([label]) => label);
  const sumCapEl = document.getElementById('ovPresetSummary');
  if (sumCapEl) {
    sumCapEl.textContent = `已开 ${onCaps.length} 项能力`;
    sumCapEl.title = onCaps.length ? `已开启：${onCaps.join('、')}` : '未开启附加表达能力';
  }

  const wh = extra.wakeHourly || __ovLastWakeHourly;
  if (quotaTextEl && quotaFillEl) {
    if (wh && typeof wh === 'object') {
      const used = Number(wh.usedMax) || 0;
      const limit = Number(wh.limit) || hourCap;
      quotaTextEl.textContent = limit > 0 ? `本小时唤醒 ${used}/${limit}` : `本小时唤醒 ${used} 次`;
      quotaTextEl.title = `单会话过去 1 小时最高 ${used} 次，全部会话共 ${Number(wh.usedTotal) || 0} 次`;
      const pct = limit > 0 ? Math.min(100, Math.max(0, Math.round((used / limit) * 100))) : 0;
      quotaFillEl.style.width = `${pct}%`;
      quotaFillEl.className = 'ov-quota-fill'
        + (limit > 0 && used >= limit ? ' is-full' : (limit > 0 && used / limit >= 0.8 ? ' is-warn' : ''));
    } else {
      quotaTextEl.textContent = hourCap > 0 ? `本小时上限 ${hourCap} 次` : '本小时唤醒 —';
      quotaFillEl.style.width = '0%';
      quotaFillEl.className = 'ov-quota-fill';
    }
  }
}

function formatOvRelativeTime(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - n) / 1000));
  if (diffSec < 60) return '刚刚有消息';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}分钟前有消息`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}小时前有消息`;
  return `${Math.floor(diffSec / 86400)}天前有消息`;
}

function setOvChannelRowState(chipId, dotId, detailId, label, text, tone, fullTip = '') {
  const dot = document.getElementById(dotId);
  const chip = document.getElementById(chipId);
  const detail = document.getElementById(detailId);
  if (dot) dot.className = `ov-dot ${tone || 'is-idle'}`;
  if (detail) detail.textContent = String(text || '—');
  if (chip) chip.title = `${label}：${fullTip || text || '—'}（点击配置）`;
}

function renderOverviewMemoryTile(memOv) {
  const mainEl = document.getElementById('ovMemoryMain');
  const metaEl = document.getElementById('ovMemoryMeta');
  const stateEl = document.getElementById('ovMemoryState');
  const dotEl = document.getElementById('ovMemoryDot');
  const fFacts = document.getElementById('ovMemFlagFacts');
  const fWiki = document.getElementById('ovMemFlagWiki');
  const fEvents = document.getElementById('ovMemFlagEvents');
  if (!mainEl) return;

  const ov = (memOv && typeof memOv === 'object')
    ? memOv
    : (typeof memUiState !== 'undefined' && memUiState?.overview ? memUiState.overview : null);
  if (!ov || typeof ov !== 'object') return;

  const c = ov.counts || {};
  const rawList = Array.isArray(ov.profiles) ? ov.profiles : [];
  let profilesCount = Number(c.l2 || 0);
  if (rawList.length) {
    profilesCount = typeof mergeProfilesByUser === 'function'
      ? mergeProfilesByUser(rawList).length
      : rawList.length;
  }
  const factsCount = Number(c.l1 || 0);
  const wikiCount = Number(c.wikiPages || 0);
  const eventsCount = Number(c.l0 || 0);
  const dmCount = Number(c.dmProfiles || 0);
  const conflictsCount = Number(c.conflicts || 0);
  const dlqCount = Number(c.dlqPending || 0);

  mainEl.textContent = `${profilesCount} 画像`;
  if (stateEl) {
    stateEl.textContent = conflictsCount > 0
      ? `待裁决 ${conflictsCount}`
      : `星图 ${profilesCount + factsCount}`;
  }
  if (metaEl) {
    metaEl.textContent = dlqCount > 0 ? `待重试 ${dlqCount}` : `私聊 ${dmCount}`;
  }
  if (dotEl) {
    dotEl.className = dlqCount > 0 ? 'ov-dot is-err' : (conflictsCount > 0 ? 'ov-dot is-active' : 'ov-dot is-ok');
  }
  if (fFacts) {
    fFacts.textContent = `事实 ${factsCount}`;
    fFacts.classList.toggle('is-on', factsCount > 0);
  }
  if (fWiki) {
    fWiki.textContent = `Wiki ${wikiCount}`;
    fWiki.classList.toggle('is-on', wikiCount > 0);
  }
  if (fEvents) {
    const evShort = eventsCount >= 10000 ? `${(eventsCount / 1000).toFixed(1)}k` : String(eventsCount);
    fEvents.textContent = `事件 ${evShort}`;
    fEvents.classList.toggle('is-on', eventsCount > 0);
  }
  const navCnt = document.getElementById('navMemoryCount');
  if (navCnt && (navCnt.textContent === '—' || !navCnt.textContent)) {
    navCnt.textContent = String(profilesCount);
  }
}

function renderOverviewChannelsTile(status, douyinData, ncmData) {
  const sumEl = document.getElementById('ovChannelsSummary');
  const st = status && typeof status === 'object' ? status : {};
  const bili = st.bilibili || {};
  let biliText = '未登录';
  let biliTip = '未登录';
  let biliTone = 'is-idle';
  if (bili.loggedIn) {
    const base = bili.enabled ? '监听中' : '已连接';
    const q = bili.quota;
    biliText = base;
    biliTip = (q && Number.isFinite(Number(q.commentsLimit)))
      ? `${base} · 评论 ${Number(q.commentsUsed || 0)}/${Number(q.commentsLimit)}`
      : base;
    biliTone = 'is-ok';
  }
  setOvChannelRowState('ovChBiliChip', 'ovChBiliDot', 'ovChBiliDetail', 'B站', biliText, biliTone, biliTip);

  let dyText = '空闲';
  let dyTone = 'is-idle';
  if (douyinData && typeof douyinData === 'object') {
    if (douyinData.watch?.running) {
      dyText = '刷片中';
      dyTone = 'is-active is-pulse';
    } else if (douyinData.runtime?.connected) {
      const playing = douyinData.runtime?.state?.hasVideo && douyinData.runtime?.state?.paused === false;
      if (playing) {
        dyText = '播放中';
        dyTone = 'is-active is-pulse';
      } else {
        dyText = douyinData.runtime?.windowState === 'minimized' ? '待命' : '已就绪';
        dyTone = 'is-ok';
      }
    }
  } else {
    const navDy = document.getElementById('navDouyinBadge')?.textContent?.trim();
    if (navDy) {
      dyText = navDy === '后台待命' ? '待命' : navDy;
      if (navDy === '刷片中' || navDy === '播放中') dyTone = 'is-active is-pulse';
      else if (navDy === '已就绪' || navDy === '后台待命') dyTone = 'is-ok';
    }
  }
  setOvChannelRowState('ovChDouyinChip', 'ovChDouyinDot', 'ovChDouyinDetail', '抖音', dyText, dyTone);

  const wc = st.wechat || {};
  let wcText = '去接入';
  let wcTip = '去接入 →';
  let wcTone = 'is-idle';
  if (wc.enabled) {
    if (wc.connected) {
      const rel = wc.lastPacketAt > 0 ? formatOvRelativeTime(wc.lastPacketAt) : '';
      wcText = '已连接';
      wcTip = rel ? `已连接 · ${rel}` : '已连接';
      wcTone = 'is-ok';
    } else {
      wcText = '待连接';
      wcTip = '待连接';
      wcTone = 'is-idle';
    }
  }
  setOvChannelRowState('ovChWechatChip', 'ovChWechatDot', 'ovChWechatDetail', '微信', wcText, wcTone, wcTip);
  const navWx = document.getElementById('navWechatBadge');
  if (navWx) {
    navWx.textContent = wc.enabled ? (wc.connected ? '已连' : '待连') : '未连';
  }

  let ncmText = '未登录';
  let ncmTip = '未扫码登录';
  let ncmTone = 'is-idle';
  if (ncmData && typeof ncmData === 'object') {
    const room = ncmData.room;
    const inRoom = Boolean(room && room.active);
    const playing = Boolean(inRoom && room.playing);
    const trackName = room?.track?.name ? String(room.track.name) : '';
    if (ncmData.loggedIn) {
      if (playing) {
        ncmText = '听歌中';
        ncmTip = trackName ? `听歌中 · ${trackName}` : '一起听播放中';
        ncmTone = 'is-active is-pulse';
      } else if (inRoom) {
        ncmText = '在房';
        ncmTip = trackName ? `在房待命 · ${trackName}` : '一起听房间待命';
        ncmTone = 'is-ok';
      } else {
        ncmText = '已登录';
        ncmTip = ncmData.profile?.nickname ? `已登录 · ${ncmData.profile.nickname}` : '已登录空闲';
        ncmTone = 'is-ok';
      }
    }
    const navNcm = document.getElementById('navNcmBadge');
    if (navNcm) {
      navNcm.textContent = !ncmData.loggedIn ? '扫码' : (playing ? '听歌中' : (inRoom ? '在房' : '空闲'));
    }
  } else {
    const navNcmText = document.getElementById('navNcmBadge')?.textContent?.trim();
    if (navNcmText && navNcmText !== '扫码') {
      ncmText = navNcmText === '空闲' ? '已登录' : navNcmText;
      ncmTip = ncmText;
      ncmTone = navNcmText === '听歌中' ? 'is-active is-pulse' : 'is-ok';
    }
  }
  setOvChannelRowState('ovChNcmChip', 'ovChNcmDot', 'ovChNcmDetail', '网易云', ncmText, ncmTone, ncmTip);

  const activeCount = [biliTone, dyTone, wcTone, ncmTone].filter((t) => t !== 'is-idle').length;
  if (sumEl) sumEl.textContent = activeCount > 0 ? `${activeCount} / 4 活跃` : '均空闲';
}

function setOvCapSwitch(id, checked) {
  const el = document.getElementById(id);
  if (!el || el.__ovSaving) return;
  const next = Boolean(checked);
  if (el.checked !== next) {
    el.checked = next;
    el.setAttribute('aria-checked', String(next));
    window.__lgToggleEngine?.syncInput?.(el);
  }
}

function renderOverviewCapabilitiesCard(cfg, slangCfg) {
  if (!document.getElementById('ovCapabilitiesGrid')) return;
  const c = (cfg && typeof cfg === 'object') ? cfg : {};
  const sc = (slangCfg && typeof slangCfg === 'object') ? slangCfg : {};
  const stkOn = c.sticker?.enabled !== false;
  const stkPct = Math.round(Math.min(1, Math.max(0, Number(c.sticker?.sendProbability ?? 1))) * 100);
  setOvCapSwitch('ovCapToggleSticker', stkOn);
  const stkSub = document.getElementById('ovCapSubSticker');
  if (stkSub) stkSub.textContent = stkOn ? `已开启 · 频率 ${stkPct}%` : '已关闭';

  const kmOn = c.kaomoji?.enabled === true;
  const kmPct = Math.round(Math.min(1, Math.max(0, Number(c.kaomoji?.sendProbability ?? 0.3))) * 100);
  setOvCapSwitch('ovCapToggleKaomoji', kmOn);
  const kmSub = document.getElementById('ovCapSubKaomoji');
  if (kmSub) kmSub.textContent = kmOn ? `已开启 · 频率 ${kmPct}%` : '已关闭';

  const ttsOn = c.voice?.tts?.enabled === true;
  const ttsEngine = String(c.voice?.tts?.engine || 'edge');
  setOvCapSwitch('ovCapToggleTts', ttsOn);
  const ttsSub = document.getElementById('ovCapSubTts');
  if (ttsSub) ttsSub.textContent = ttsOn ? `已开启 · ${ttsEngine}` : '已关闭';

  const paOn = c.proactive?.enabled === true;
  const paMin = Math.max(1, Math.round((Number(c.proactive?.checkIntervalMinMs) || 1800000) / 60000));
  const paMax = Math.max(paMin, Math.round((Number(c.proactive?.checkIntervalMaxMs) || 5400000) / 60000));
  setOvCapSwitch('ovCapToggleProactive', paOn);
  const paSub = document.getElementById('ovCapSubProactive');
  if (paSub) paSub.textContent = paOn ? `已开启 · 每 ${paMin}~${paMax} 分` : '已关闭';

  const slangOn = Boolean(sc.enabled !== false && (sc.autoExtract || sc.autoResearch));
  setOvCapSwitch('ovCapToggleSlang', slangOn);
  const slangSub = document.getElementById('ovCapSubSlang');
  if (slangSub) slangSub.textContent = slangOn ? '已开启 · 自动学习群聊黑话' : '已关闭';

  const ownerPaOn = c.proactive?.ownerPrivateEnabled === true;
  setOvCapSwitch('ovCapToggleProactiveOwner', ownerPaOn);
  const ownerPaSub = document.getElementById('ovCapSubProactiveOwner');
  if (ownerPaSub) ownerPaSub.textContent = ownerPaOn ? '已开启 · 主人私聊冷场搭话' : '已关闭';

  const fcOn = c.factCheck?.enabled === true;
  setOvCapSwitch('ovCapToggleFactCheck', fcOn);
  const fcSub = document.getElementById('ovCapSubFactCheck');
  if (fcSub) fcSub.textContent = fcOn ? '已开启 · 联网核验辟谣' : '已关闭';

  const burstOn = c.send?.burstEnabled === true;
  setOvCapSwitch('ovCapToggleBurst', burstOn);
  const burstSub = document.getElementById('ovCapSubBurst');
  if (burstSub) burstSub.textContent = burstOn ? '已开启 · 拟人分条发送' : '已关闭';
}

(function bindOverviewCapabilitiesToggles() {
  const specs = [
    { id: 'ovCapToggleSticker', label: '表情包', syncEl: 'v2StickerEnabled', makeBody: (on) => ({ sticker: { enabled: on }, activePreset: '' }) },
    { id: 'ovCapToggleKaomoji', label: '颜文字', syncEl: 'kaomojiEnabled', makeBody: (on) => ({ kaomoji: { enabled: on }, activePreset: '' }) },
    { id: 'ovCapToggleTts', label: '语音合成', syncEl: 'v2TtsEnabled', makeBody: (on) => ({ voice: { tts: { enabled: on } }, activePreset: '' }) },
    { id: 'ovCapToggleProactive', label: '群聊冒泡', syncEl: 'v2ProactiveEnabled', makeBody: (on) => ({ proactive: { enabled: on }, activePreset: '' }) },
    { id: 'ovCapToggleProactiveOwner', label: '私聊主动搭话', syncEl: 'v2ProactiveOwnerPrivate', makeBody: (on) => ({ proactive: { ownerPrivateEnabled: on }, activePreset: '' }) },
    { id: 'ovCapToggleFactCheck', label: '基米求真', syncEl: 'v2FcEnabled', makeBody: (on) => ({ factCheck: { enabled: on }, activePreset: '' }) },
    { id: 'ovCapToggleBurst', label: '多条连发', syncEl: 'v2BurstEnabled', makeBody: (on) => ({ send: { burstEnabled: on }, activePreset: '' }) },
  ];
  for (const s of specs) {
    const el = document.getElementById(s.id);
    if (!el || el.__ovBound) continue;
    el.__ovBound = true;
    el.addEventListener('change', async function () {
      const on = Boolean(this.checked);
      this.__ovSaving = true;
      this.disabled = true;
      try {
        const r = await api('/api/socialV2/config', 'POST', s.makeBody(on));
        if (!r || !r.ok) throw new Error(r?.error || '保存失败');
        if (r.config) __ovLastSocialV2Config = r.config;
        const formEl = document.getElementById(s.syncEl);
        if (formEl) formEl.checked = on;
        renderOverviewPresetTile(__ovLastSocialV2Config, Boolean(lastKnownStatus?.socialV2Paused), {
          slang: __ovLastSocialV2Slang,
          wakeHourly: __ovLastWakeHourly,
        });
        renderOverviewCapabilitiesCard(__ovLastSocialV2Config, __ovLastSocialV2Slang);
        if (typeof renderV2FeatureHub === 'function') renderV2FeatureHub();
        if (typeof showConsoleToast === 'function') {
          showConsoleToast(`${on ? '✅ 已开启' : '⏸ 已关闭'}「${s.label}」`);
        }
      } catch (err) {
        this.checked = !on;
        this.setAttribute('aria-checked', String(!on));
        window.__lgToggleEngine?.syncInput?.(this);
        if (typeof showConsoleToast === 'function') {
          showConsoleToast('❌ 切换失败：' + (err?.message ?? err));
        }
      } finally {
        this.__ovSaving = false;
        this.disabled = false;
      }
    });
  }
  const slangEl = document.getElementById('ovCapToggleSlang');
  if (slangEl && !slangEl.__ovBound) {
    slangEl.__ovBound = true;
    slangEl.addEventListener('change', async function () {
      const on = Boolean(this.checked);
      this.__ovSaving = true;
      this.disabled = true;
      try {
        const r = await api('/api/slang/config', 'POST', { enabled: on, autoExtract: on, autoResearch: on });
        if (!r || !r.ok) throw new Error(r?.error || '保存失败');
        __ovLastSocialV2Slang = { ...(__ovLastSocialV2Slang || {}), ...(r.config || { enabled: on, autoExtract: on, autoResearch: on }) };
        for (const [fid, val] of [['slangEnabled', on], ['slangAutoExtract', on], ['slangAutoResearch', on]]) {
          const fe = document.getElementById(fid);
          if (fe) fe.checked = val;
        }
        if (typeof window.syncV2HubSlangCfg === 'function') window.syncV2HubSlangCfg(__ovLastSocialV2Slang);
        renderOverviewPresetTile(__ovLastSocialV2Config, Boolean(lastKnownStatus?.socialV2Paused), {
          slang: __ovLastSocialV2Slang,
          wakeHourly: __ovLastWakeHourly,
        });
        renderOverviewCapabilitiesCard(__ovLastSocialV2Config, __ovLastSocialV2Slang);
        if (typeof showConsoleToast === 'function') {
          showConsoleToast(`${on ? '✅ 已开启' : '⏸ 已关闭'}「黑话学习」`);
        }
      } catch (err) {
        this.checked = !on;
        this.setAttribute('aria-checked', String(!on));
        window.__lgToggleEngine?.syncInput?.(this);
        if (typeof showConsoleToast === 'function') {
          showConsoleToast('❌ 切换失败：' + (err?.message ?? err));
        }
      } finally {
        this.__ovSaving = false;
        this.disabled = false;
      }
    });
  }
})();

async function refreshOverviewExtras(status, { force = false } = {}) {
  const hasTiles = document.getElementById('ovPresetTile') || document.getElementById('ovChannelsTile') || document.getElementById('ovMemoryTile') || document.getElementById('ovCapabilitiesGrid');
  if (!hasTiles) return;
  const paused = Boolean(status?.socialV2Paused);
  if (__ovLastSocialV2Config) {
    renderOverviewPresetTile(__ovLastSocialV2Config, paused, {
      slang: __ovLastSocialV2Slang,
      wakeHourly: __ovLastWakeHourly,
    });
    renderOverviewCapabilitiesCard(__ovLastSocialV2Config, __ovLastSocialV2Slang);
  }
  renderOverviewMemoryTile(__ovLastMemOverview);
  renderOverviewChannelsTile(status, __ovLastDouyinStatus, __ovLastNcmStatus);

  const now = Date.now();
  if (__ovExtrasInFlight || document.hidden) return;
  if (!force && __ovExtrasFetchAt > 0 && now - __ovExtrasFetchAt < 15_000) return;
  __ovExtrasFetchAt = now;
  __ovExtrasInFlight = true;
  try {
    const [cfgSettled, dySettled, ncmSettled, memSettled] = await Promise.allSettled([
      api('/api/socialV2/config'),
      api('/api/douyin/status'),
      api('/api/ncm/status'),
      api('/api/memory-v2/overview'),
    ]);
    if (cfgSettled.status === 'fulfilled' && cfgSettled.value?.config) {
      __ovLastSocialV2Config = cfgSettled.value.config;
      if (cfgSettled.value.slang) __ovLastSocialV2Slang = cfgSettled.value.slang;
      if (cfgSettled.value.wakeHourly) __ovLastWakeHourly = cfgSettled.value.wakeHourly;
      renderOverviewPresetTile(__ovLastSocialV2Config, Boolean(lastKnownStatus?.socialV2Paused), {
        slang: __ovLastSocialV2Slang,
        wakeHourly: __ovLastWakeHourly,
      });
      renderOverviewCapabilitiesCard(__ovLastSocialV2Config, __ovLastSocialV2Slang);
      renderClientLsSpeedupPanel(lastKnownStatus?.observability?.clientLsSpeedup || null, __ovLastSocialV2Config);
    }
    if (dySettled.status === 'fulfilled' && dySettled.value?.ok) {
      __ovLastDouyinStatus = dySettled.value;
    }
    if (ncmSettled.status === 'fulfilled' && ncmSettled.value?.ok) {
      __ovLastNcmStatus = ncmSettled.value;
    }
    if (memSettled.status === 'fulfilled' && memSettled.value?.ok) {
      __ovLastMemOverview = memSettled.value;
      renderOverviewMemoryTile(__ovLastMemOverview);
    }
    renderOverviewChannelsTile(lastKnownStatus || status, __ovLastDouyinStatus, __ovLastNcmStatus);
  } finally {
    __ovExtrasInFlight = false;
  }
}

function formatOvLiveClock(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '—';
  try {
    return new Date(n).toLocaleTimeString('zh-CN', { hour12: false });
  } catch {
    return '—';
  }
}

function summarizeOvLiveSessionName(key, sessionNames) {
  const k = String(key || '').trim();
  if (k === 'slang:learner') return '黑话学习';
  const mapped = sessionNames && typeof sessionNames === 'object' ? sessionNames[k] : '';
  if (mapped) return String(mapped);
  return (k || '未知会话').replace(/^(qq|wechat):(group|private):/, '');
}

const OV_LIVE_TOOL_LABELS = Object.freeze({
  qq_send_message: '发送消息',
  qq_send_group_message: '发送消息',
  qq_send_private_message: '发送私聊',
  qq_reply: '引用回复',
  qq_send_burst: '分段连发',
  qq_mark_read: '标记已读',
  qq_send_sticker: '表情包',
  qq_list_stickers: '挑选表情',
  qq_get_sticker_image: '查看表情',
  qq_collect_sticker: '收藏表情',
  qq_get_unread_messages: '查看未读',
  qq_get_recent_messages: '查看消息',
  qq_get_message_detail: '查看详情',
  qq_get_message_images: '看图',
  qq_get_message_video: '看视频',
  qq_get_message_audio: '听语音',
  qq_get_forward_msg: '看转发',
  qq_speak: '发送语音',
  qq_send_poke: '拍一拍',
  qq_react_emoji: '贴表情',
  qq_memory_append: '写入记忆',
  qq_memory_query: '回忆记忆',
  qq_memory_remove: '清理记忆',
  qq_shared_memory_list: '查看共享记忆',
  qq_shared_memory_add: '写入共享记忆',
  qq_search_history: '查历史',
  qq_get_history_context: '翻聊天记录',
  qq_send_self_image: '发自拍',
  qq_send_generated_image: '生成图片',
  qq_send_web_image: '搜图发送',
  qq_codex_generate_image: '绘图',
  qq_set_wake_config: '调整潜水',
  qq_social_state: '查看群态',
  qq_get_active_members: '查看活跃群友',
  qq_get_group_members: '查看群成员',
  qq_slang_query: '查黑话',
  qq_slang_submit: '记录黑话',
  qq_trpg_sheet: 'TRPG 跑团',
  qq_roll_dice: '掷骰子',
  bili_read_video: '看B站视频',
  bili_search_videos: '搜B站',
  bili_reply_comment: 'B站回复',
  bili_send_dm: 'B站私信',
  douyin_open: '看抖音',
  douyin_open_video: '刷抖音',
  douyin_observe: '看抖音画面',
  douyin_comment_video: '抖音评论',
});

const OV_LIVE_REPLY_TOOLS = new Set([
  'qq_send_message',
  'qq_send_group_message',
  'qq_send_private_message',
  'qq_reply',
  'qq_send_burst',
  'qq_send_sticker',
  'qq_speak',
  'qq_send_poke',
  'qq_react_emoji',
  'qq_send_self_image',
  'qq_send_generated_image',
  'qq_send_web_image',
]);

function normalizeOvLiveToolName(toolName) {
  const raw = String(toolName || '').trim();
  if (!raw) return '';
  const idx = raw.lastIndexOf('__');
  return idx >= 0 ? raw.slice(idx + 2) : raw;
}

function translateOvLiveTool(toolName) {
  const base = normalizeOvLiveToolName(toolName);
  if (!base) return '调用工具';
  if (OV_LIVE_TOOL_LABELS[base]) return OV_LIVE_TOOL_LABELS[base];
  if (base.startsWith('bili_')) return 'B站互动';
  if (base.startsWith('douyin_')) return '刷抖音';
  if (base.includes('memory')) return '读写记忆';
  if (base.includes('history')) return '查历史';
  if (base.includes('sticker')) return '表情包';
  if (base.includes('image')) return '处理图片';
  return '调用工具';
}

function isOvReplyTool(toolName) {
  return OV_LIVE_REPLY_TOOLS.has(normalizeOvLiveToolName(toolName));
}

function cleanOvLiveSnippet(raw, maxLen = 140) {
  let text = String(raw ?? '');
  if (!text) return '';
  // 1) 移除完整或未闭合思考块与内部猫猫协议标签（<cat-reply> / <cat-silent> / || 分段符等）
  text = text
    .replace(/<think>[\s\S]*?<\/think>/gi, ' ')
    .replace(/<think>[\s\S]*$/gi, ' ')
    .replace(/<cat-(?:silent|meta|thought|debug)(?:\s[^>]*)?>[\s\S]*?<\/cat-(?:silent|meta|thought|debug)>/gi, ' ')
    .replace(/<\/?cat-[a-z0-9_-]+(?:\s[^>]*)?>/gi, ' ')
    .replace(/<cat-[a-z0-9_-]+(?:\s[^>]*)?$/gi, ' ')
    .replace(/\s*\|\|\s*/g, ' ');
  // 2) CQ 码转可读标识
  text = text
    .replace(/\[CQ:image(?:,[^\]]*)?\]/gi, '[图片]')
    .replace(/\[CQ:(?:m?face|bface|sface)(?:,[^\]]*)?\]/gi, '[表情]')
    .replace(/\[CQ:record(?:,[^\]]*)?\]/gi, '[语音]')
    .replace(/\[CQ:video(?:,[^\]]*)?\]/gi, '[视频]')
    .replace(/\[CQ:at(?:,[^\]]*)?\]/gi, '@某人')
    .replace(/\[CQ:[^\]]*\]/gi, '');
  // 3) 清理完整/残缺 JSON 碎片（如 slice 截断后的 eid": "13"),,,,]）、函数尾括号与字面转义换行
  for (let i = 0; i < 3; i += 1) {
    const next = text.replace(/\{[^{}]*"[^"]+"\s*:[^{}]*\}/g, ' ');
    if (next === text) break;
    text = next;
  }
  text = text
    .replace(/[a-zA-Z0-9_]+"\s*:\s*(?:"[^"]*"|true|false|null|\d+|\[|\{)?[)\]\},\s]*/g, ' ')
    .replace(/"[^"\r\n]{1,40}"\s*:\s*(?:"[^"\r\n]*"|true|false|null|\d+)?[)\]\},\s]*/g, ' ')
    .replace(/\\[nrt]/g, ' ');
  // 4) 清理 Markdown 标记
  text = text
    .replace(/```[a-zA-Z0-9_-]*/g, ' ')
    .replace(/[`*_~]+/g, '')
    .replace(/^[ \t]*[#>]+/gm, ' ');
  // 5) 压缩空白；若只剩标点、括号或 JSON 残渣则清空
  text = text.replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (/^[\s,\[\]{}()"':;.\-_/\\]+$/.test(text) || /[,\]\)}]{3,}/.test(text)) return '';
  const stripped = text.replace(/[\s,\[\]{}()"':;.\-_/\\0-9a-zA-Z]+/g, '');
  if (!stripped && (/":/.test(text) || /[\]\)}]+\s*$/.test(text))) return '';
  const chars = Array.from(text);
  if (chars.length <= maxLen) return text;
  return `${chars.slice(0, maxLen).join('').trim()}…`;
}

function extractOvToolReplyText(args) {
  let obj = args;
  if (typeof obj === 'string') {
    try { obj = JSON.parse(obj); } catch { return ''; }
  }
  if (!obj || typeof obj !== 'object') return '';
  if (typeof obj.text === 'string' && obj.text.trim()) return cleanOvLiveSnippet(obj.text);
  if (typeof obj.message === 'string' && obj.message.trim()) return cleanOvLiveSnippet(obj.message);
  if (Array.isArray(obj.messages) && obj.messages.length) {
    const first = obj.messages.find((m) => typeof m === 'string' && m.trim());
    if (first) return cleanOvLiveSnippet(first);
  }
  if (typeof obj.content === 'string' && obj.content.trim()) return cleanOvLiveSnippet(obj.content);
  return '';
}

function isOvDivingReceipt(text) {
  if (!text) return true;
  return /^(?:已标记已读|标记已读|已进入?潜水|选择潜水|继续潜水|保持潜水|保持沉默|不回复|本轮潜水|潜水|silent|ok|done)[。！!.\s]*$/i.test(text);
}

async function refreshOverviewLivePreview() {
  const box = document.getElementById('overviewLivePreviewList');
  if (!box || document.hidden || currentConsolePage !== 'overview' || __ovLivePreviewInFlight) return;
  if (!box.__catOvLiveDelegated) {
    box.__catOvLiveDelegated = true;
    box.addEventListener('click', (ev) => {
      const btn = ev.target?.closest?.('.ov-live-item[data-live-key], .ov-live-item[data-live-open]');
      if (!btn) return;
      const targetKey = btn.dataset.liveKey || '';
      setConsolePage('live', { focus: true });
      const sel = document.getElementById('liveSessionFilter');
      if (sel && targetKey) {
        const hasOpt = Array.from(sel.options || []).some((opt) => opt.value === targetKey);
        if (hasOpt) {
          sel.value = targetKey;
          sel.dispatchEvent(new Event('change'));
        }
      }
    });
  }

  __ovLivePreviewInFlight = true;
  try {
    const r = await api('/api/live/status');
    if (!r || typeof r !== 'object') return;
    const sessionNames = r.sessionNames || {};
    const byTurn = new Map();
    const history = Array.isArray(r.history) ? r.history : [];
    for (const ev of history) {
      if (!ev || typeof ev !== 'object' || ev.type === 'model_changed') continue;
      const sessionKey = String(ev.key || ev.sessionId || '').trim();
      if (!sessionKey) continue;
      const turnKey = ev.turnId ? String(ev.turnId) : `${sessionKey}:turn`;
      let item = byTurn.get(turnKey);
      if (!item) {
        item = {
          turnKey,
          sessionKey,
          model: ev.model ? String(ev.model) : '',
          ts: Number(ev.ts) || 0,
          state: 'running',
          stateLabel: '思考中',
          didReply: false,
          replyPreview: '',
          replyText: '',
          displayLine: '正在思考…',
        };
        byTurn.set(turnKey, item);
      }
      if (ev.model) item.model = String(ev.model);
      const ts = Number(ev.ts) || 0;
      if (ts > item.ts) item.ts = ts;
      const type = String(ev.type || '');
      if (type === 'turn_start' || type === 'init' || type === 'thinking_delta') {
        item.state = 'running';
        item.stateLabel = '思考中';
        if (!item.replyText && !item.replyPreview) {
          item.displayLine = '正在思考…';
        }
      } else if (type === 'text_delta') {
        const delta = String(ev.delta ?? '');
        if (delta) {
          item.state = 'running';
          item.stateLabel = '回复中';
          item.replyText = (item.replyText + delta).slice(-180);
          const cleaned = cleanOvLiveSnippet(item.replyText);
          if (cleaned) item.replyPreview = cleaned;
          item.displayLine = cleaned || '正在组织回复…';
        }
      } else if (type === 'tool_call') {
        item.state = 'running';
        const evTool = ev.toolName || ev.tool;
        const toolLabel = translateOvLiveTool(evTool);
        item.stateLabel = toolLabel;
        if (isOvReplyTool(evTool)) {
          item.didReply = true;
          const argText = extractOvToolReplyText(ev.args);
          if (argText) item.replyPreview = argText;
        }
        item.displayLine = `正在${toolLabel}…`;
      } else if (type === 'tool_result') {
        const evTool = ev.toolName || ev.tool;
        const toolLabel = translateOvLiveTool(evTool);
        if (ev.isError) {
          item.displayLine = `${toolLabel}出错`;
        } else if (item.state === 'running') {
          item.stateLabel = '思考中';
          item.displayLine = item.replyPreview ? item.replyPreview : '正在思考…';
        }
      } else if (type === 'turn_end') {
        item.state = 'done';
        if (ev.status === 'ABORTED') {
          item.stateLabel = '已中止';
          item.displayLine = '本轮已中止';
        } else {
          const respClean = cleanOvLiveSnippet(ev.response);
          const candidate = item.replyPreview || cleanOvLiveSnippet(item.replyText) || respClean;
          if (item.didReply || (candidate && !isOvDivingReceipt(candidate))) {
            item.stateLabel = item.sessionKey === 'slang:learner' ? '已完成' : '已回复';
            item.displayLine = candidate && !isOvDivingReceipt(candidate)
              ? candidate
              : (item.sessionKey === 'slang:learner' ? '已完成黑话学习' : '已完成本轮回复');
          } else {
            item.stateLabel = item.sessionKey === 'slang:learner' ? '已完成' : '潜水';
            item.displayLine = item.sessionKey === 'slang:learner' ? '已完成黑话学习' : '本轮选择潜水';
          }
        }
      } else if (type === 'turn_error') {
        item.state = 'error';
        item.stateLabel = '出错';
        const errClean = cleanOvLiveSnippet(ev.error, 140);
        item.displayLine = errClean || '回合执行出错';
      } else if (type === 'turn_aborted') {
        item.state = 'error';
        item.stateLabel = '已中止';
        item.displayLine = '回合已被中止';
      }
    }

    const sessions = Array.isArray(r.status?.sessions) ? r.status.sessions : [];
    const runningKeys = new Set();
    for (const s of sessions) {
      if (!s || !s.running) continue;
      const sk = String(s.key || s.sessionId || '').trim();
      if (!sk) continue;
      runningKeys.add(sk);
      const hasTurn = Array.from(byTurn.values()).some((it) => it.sessionKey === sk && it.state === 'running');
      if (!hasTurn) {
        const toolLabel = s.currentTool ? translateOvLiveTool(s.currentTool) : '';
        byTurn.set(`status:${sk}`, {
          turnKey: `status:${sk}`,
          sessionKey: sk,
          model: s.model ? String(s.model) : '',
          ts: Number(s.updatedAt) || Date.now(),
          state: 'running',
          stateLabel: toolLabel || '思考中',
          didReply: false,
          replyPreview: '',
          replyText: '',
          displayLine: toolLabel ? `正在${toolLabel}…` : '正在思考…',
        });
      }
    }

    for (const it of byTurn.values()) {
      if (it.state === 'running' && !runningKeys.has(it.sessionKey)) {
        it.state = 'done';
        const candidate = it.replyPreview || cleanOvLiveSnippet(it.replyText);
        if (it.didReply || (candidate && !isOvDivingReceipt(candidate))) {
          it.stateLabel = it.sessionKey === 'slang:learner' ? '已完成' : '已回复';
          it.displayLine = candidate && !isOvDivingReceipt(candidate)
            ? candidate
            : (it.sessionKey === 'slang:learner' ? '已完成黑话学习' : '已完成本轮回复');
        } else {
          it.stateLabel = it.sessionKey === 'slang:learner' ? '已完成' : '潜水';
          it.displayLine = it.sessionKey === 'slang:learner' ? '已完成黑话学习' : '本轮选择潜水';
        }
      }
    }

    const items = Array.from(byTurn.values())
      .sort((a, b) => (b.ts - a.ts))
      .slice(0, 1);
    const activeCount = Number.isFinite(Number(r.status?.activeTurns))
      ? Number(r.status.activeTurns)
      : runningKeys.size;

    const headBadge = document.getElementById('ovLiveBadge');
    if (headBadge) {
      headBadge.className = activeCount > 0 ? 'pill b' : 'pill';
      headBadge.textContent = activeCount > 0 ? `思考中 (${activeCount})` : '待命中';
    }

    const liveKickerIcon = '<svg class="lg-sf-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.6 3.5h10.8a1.4 1.4 0 0 1 1.4 1.4v5.4a1.4 1.4 0 0 1-1.4 1.4H6.2L3.1 14v-2.3H2.6a1.4 1.4 0 0 1-1.4-1.4V4.9a1.4 1.4 0 0 1 1.4-1.4Z"/></svg>';
    const nextHtml = items.length
      ? items.map((it) => {
          const name = summarizeOvLiveSessionName(it.sessionKey, sessionNames);
          const itemCls = it.state === 'running' ? ' is-running' : (it.state === 'error' ? ' is-error' : '');
          const dotCls = it.state === 'running'
            ? 'ov-dot is-active is-pulse'
            : (it.state === 'error' ? 'ov-dot is-err' : 'ov-dot is-ok');
          return `<button type="button" class="ov-live-item${itemCls}" data-live-key="${esc(it.sessionKey)}" title="点击进入实时围观（${esc(it.stateLabel)}）">`
            + `<div class="ov-tile-kicker"><span>${liveKickerIcon} 最新动态</span><span class="ov-tile-kicker-right"><span class="ov-tile-time">${esc(formatOvLiveClock(it.ts))}</span><span class="ov-tile-arrow" aria-hidden="true">↗</span></span></div>`
            + `<div class="ov-tile-main"><i class="${dotCls}"></i><span class="ov-tile-val">${esc(name)}</span><span class="ov-tile-state">${esc(it.stateLabel)}</span></div>`
            + `<div class="ov-tile-sub"><span class="ov-tile-ellipsis" title="${esc(it.displayLine || '')}">${esc(it.displayLine || '—')}</span></div>`
            + `</button>`;
        }).join('')
      : '<button type="button" class="ov-live-item is-idle" data-live-open="1" title="点击进入实时围观">'
        + `<div class="ov-tile-kicker"><span>${liveKickerIcon} 最新动态</span><span class="ov-tile-kicker-right"><span class="ov-tile-time">—</span><span class="ov-tile-arrow" aria-hidden="true">↗</span></span></div>`
        + '<div class="ov-tile-main"><i class="ov-dot is-idle"></i><span class="ov-tile-val">安静待命中</span></div>'
        + '<div class="ov-tile-sub"><span class="ov-tile-ellipsis">收到消息后在此实时预览最新动态</span></div>'
        + '</button>';

    if (nextHtml !== __lastOvLivePreviewHtml) {
      __lastOvLivePreviewHtml = nextHtml;
      box.innerHTML = nextHtml;
    }
  } catch {} finally {
    __ovLivePreviewInFlight = false;
  }
}

if (typeof window !== 'undefined' && window.HakimiViews && typeof window.HakimiViews.register === 'function') {
  try {
    window.HakimiViews.register('overviewDashboard', {
      renderObservabilityCard,
      renderConcurrencyPanel,
      renderClientLsSpeedupPanel,
      renderFfmpegCapabilityStatus,
      renderOverviewPresetTile,
      renderOverviewCapabilitiesCard,
      renderOverviewMemoryTile,
      renderOverviewChannelsTile,
      refreshOverviewExtras,
      refreshOverviewLivePreview,
    });
  } catch {}
}
