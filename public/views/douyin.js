// ── 刷抖音（专用 Edge/Chrome CDP + 实时监视画面 + 故事板/听对白 + 静默最小化 + 站内受控社交） ──
var dyFormLoaded = Boolean(dyFormLoaded);
var dyLastConnected = Boolean(dyLastConnected);
var dyLastPaused = dyLastPaused !== undefined ? dyLastPaused : true;
var dyLastMuted = Boolean(dyLastMuted);
var dyHasPreviewFrame = Boolean(dyHasPreviewFrame);
var dyFrameBusy = Boolean(dyFrameBusy);
var dyActionBusy = Boolean(dyActionBusy);
var dyCenterFlashTimer = dyCenterFlashTimer || null;

function formatDouyinSec(sec) {
  const n = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(n / 60);
  const s = n % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function nowTimeStr() {
  return new Date().toLocaleTimeString('zh-CN', { hour12: false });
}

function setDouyinFeedback(tone, text) {
  const bar = document.getElementById('dyActionFeedback');
  if (!bar) return;
  bar.textContent = text;
  if (tone === 'pending') {
    bar.style.background = 'rgba(59,130,246,0.14)';
    bar.style.borderColor = 'rgba(59,130,246,0.38)';
    bar.style.color = '#3b82f6';
  } else if (tone === 'ok') {
    bar.style.background = 'rgba(16,185,129,0.14)';
    bar.style.borderColor = 'rgba(16,185,129,0.38)';
    bar.style.color = '#10b981';
  } else if (tone === 'warn') {
    bar.style.background = 'rgba(245,158,11,0.14)';
    bar.style.borderColor = 'rgba(245,158,11,0.38)';
    bar.style.color = '#d97706';
  } else if (tone === 'err') {
    bar.style.background = 'rgba(239,68,68,0.14)';
    bar.style.borderColor = 'rgba(239,68,68,0.38)';
    bar.style.color = '#ef4444';
  } else {
    bar.style.background = 'rgba(148,163,184,0.12)';
    bar.style.borderColor = 'rgba(148,163,184,0.22)';
    bar.style.color = '';
  }
}

function flashMonitorCenterIcon(symbol) {
  const wrap = document.getElementById('dyLiveCenterFlash');
  const icon = document.getElementById('dyLiveCenterIcon');
  if (!wrap || !icon) return;
  icon.textContent = symbol;
  wrap.style.opacity = '1';
  clearTimeout(dyCenterFlashTimer);
  dyCenterFlashTimer = setTimeout(() => {
    wrap.style.opacity = '0';
  }, 520);
}

function renderDouyinPreviewFrame(base64, mimeType = 'image/jpeg', { flash = true } = {}) {
  if (!base64) return;
  const img = document.getElementById('dyLiveFrameImg');
  const ph = document.getElementById('dyLivePlaceholder');
  const tsEl = document.getElementById('dyLiveFrameTime');
  const monitor = document.getElementById('dyLiveMonitor');
  if (img) {
    img.src = `data:${mimeType || 'image/jpeg'};base64,${base64}`;
    img.hidden = false;
  }
  if (ph) ph.hidden = true;
  if (tsEl) {
    tsEl.textContent = `画面 ${nowTimeStr()}`;
    tsEl.hidden = false;
  }
  if (monitor && flash) {
    monitor.style.borderColor = 'rgba(16,185,129,0.65)';
    monitor.style.boxShadow = '0 0 0 2px rgba(16,185,129,0.18)';
    setTimeout(() => {
      monitor.style.borderColor = 'rgba(148,163,184,0.24)';
      monitor.style.boxShadow = 'none';
    }, 320);
  }
  dyHasPreviewFrame = true;
}

function updateDouyinRemoteButtonStates(rt, st) {
  const playBtn = document.getElementById('dyPlayBtn');
  const pauseBtn = document.getElementById('dyPauseBtn');
  const muteBtn = document.getElementById('dyMuteToggleBtn');
  const minBtn = document.getElementById('dyMinimizeBtn');
  const connected = Boolean(rt?.connected);
  const hasVid = Boolean(st?.hasVideo);
  const paused = st?.paused !== false;
  const muted = Boolean(st?.muted);

  dyLastConnected = connected;
  dyLastPaused = paused;
  dyLastMuted = muted;

  const setBtnLabelKeepSvg = (btn, text) => {
    if (!btn) return;
    const svg = btn.querySelector('svg.lg-sf-ico');
    if (svg) {
      const clone = svg.cloneNode(true);
      btn.textContent = '';
      btn.append(clone, document.createTextNode(text));
    } else {
      btn.textContent = text;
    }
  };

  if (playBtn) {
    const isPlaying = Boolean(connected && hasVid && !paused);
    setBtnLabelKeepSvg(playBtn, isPlaying ? '播放中' : '播放');
    playBtn.classList.toggle('is-active', isPlaying);
    playBtn.style.borderColor = '';
    playBtn.style.background = '';
  }
  if (pauseBtn) {
    const isPausedState = Boolean(connected && hasVid && paused);
    setBtnLabelKeepSvg(pauseBtn, isPausedState ? '已暂停' : '暂停');
    pauseBtn.classList.toggle('is-active', isPausedState);
    pauseBtn.style.borderColor = '';
    pauseBtn.style.background = '';
  }
  if (muteBtn) {
    setBtnLabelKeepSvg(muteBtn, muted ? '已静音' : '静音切换');
    muteBtn.classList.toggle('is-active', muted);
  }
  if (minBtn) {
    minBtn.textContent = rt?.windowState === 'minimized' ? '已最小化' : '静默最小化';
  }

  const pill = document.getElementById('dyLiveOverlayPill');
  if (pill) {
    if (!connected) {
      pill.textContent = '浏览器未启动';
      pill.style.color = '#cbd5e1';
    } else if (st?.isLive) {
      const livePlatformLabel = st.livePlatform === 'bilibili' ? 'B站直播' : '抖音直播';
      pill.textContent = `LIVE · ${livePlatformLabel} · ${paused ? '已暂停' : '直播中'}${muted ? ' · 静音' : ''}`;
      pill.style.color = paused ? '#fde68a' : '#fda4af';
    } else if (!hasVid) {
      pill.textContent = '页面已连接（等待视频）';
      pill.style.color = '#93c5fd';
    } else if (!paused) {
      pill.textContent = `播放中${muted ? ' · 静音' : ''} · ${formatDouyinSec(st.currentTime)} / ${formatDouyinSec(st.duration)}`;
      pill.style.color = '#6ee7b7';
    } else {
      pill.textContent = `已暂停${muted ? ' · 静音' : ''} · ${formatDouyinSec(st.currentTime)} / ${formatDouyinSec(st.duration)}`;
      pill.style.color = '#fde68a';
    }
  }

  const progWrap = document.getElementById('dyProgressWrap');
  const progFill = document.getElementById('dyProgressFill');
  const curEl = document.getElementById('dyTimeCurrent');
  const durEl = document.getElementById('dyTimeDuration');
  if (progWrap) {
    if (connected && hasVid && !st?.isLive) {
      progWrap.hidden = false;
      const cur = Number(st.currentTime) || 0;
      const dur = Number(st.duration) || 0;
      const pct = dur > 0 ? Math.min(100, Math.max(0, (cur / dur) * 100)) : 0;
      if (progFill) progFill.style.width = `${pct.toFixed(1)}%`;
      if (curEl) curEl.textContent = formatDouyinSec(cur);
      if (durEl) durEl.textContent = formatDouyinSec(dur);
    } else {
      progWrap.hidden = true;
    }
  }

  if (!connected) {
    dyHasPreviewFrame = false;
    const img = document.getElementById('dyLiveFrameImg');
    const ph = document.getElementById('dyLivePlaceholder');
    const tsEl = document.getElementById('dyLiveFrameTime');
    if (img) img.hidden = true;
    if (ph) ph.hidden = false;
    if (tsEl) tsEl.hidden = true;
  }
}

function renderDouyinNavBadge(data) {
  const badge = document.getElementById('navDouyinBadge');
  if (!badge) return;
  if (data?.watch?.running) {
    badge.textContent = '刷片中';
  } else if (data?.runtime?.connected) {
    const playing = data?.runtime?.state?.hasVideo && data?.runtime?.state?.paused === false;
    if (playing) badge.textContent = '播放中';
    else badge.textContent = data?.runtime?.windowState === 'minimized' ? '后台待命' : '已就绪';
  } else {
    badge.textContent = '空闲';
  }
}

function renderDouyinAudioResult(audio) {
  const box = document.getElementById('dyAudioResultBox');
  if (!box) return;
  if (!audio || !audio.filePath) {
    box.hidden = true;
    return;
  }
  const kb = Math.max(1, Math.round((Number(audio.bytes) || 0) / 1024));
  box.innerHTML = [
    `<div><b>🔊 最近录制音轨：</b>${esc(audio.durationSec || 8)} 秒 (${esc(kb)} KB) · <code>${esc(audio.filePath)}</code></div>`,
    '<div class="meta">对话中的 Gemini 可直接通过 <code>read_file</code> 原生收听此音轨的人物对白、语调与背景音。</div>',
  ].join('');
  box.hidden = false;
}

function buildDouyinMediaInfoParts(st) {
  const parts = [];
  if (st.isLive) {
    const platName = st.livePlatform === 'bilibili' ? 'B站直播' : '抖音直播';
    const roomPart = st.liveRoomId ? ` · 房间 #${esc(st.liveRoomId)}` : '';
    const liveStatus = st.liveEnded
      ? '<span style="color:#94a3b8;font-weight:600">⏹ 暂未开播/已下播</span>'
      : (st.paused ? '<span style="color:#d97706;font-weight:600">⏸ 已暂停</span>' : '<span style="color:#ef4444;font-weight:600">🔴 直播中</span>');
    parts.push(`<div><span class="pill" style="background:rgba(239,68,68,0.14);color:#ef4444;border:1px solid rgba(239,68,68,0.3)">🔴 ${platName}</span> <span class="pill" style="background:rgba(16,185,129,0.12);color:#10b981">🛡️ 只读</span>${roomPart}</div>`);
    parts.push(`<div><b>标题：</b>${esc(st.title || st.pageTitle || '未知直播间')}</div>`);
    parts.push(`<div><b>主播：</b>${esc(st.author || '未知主播')} · <b>状态：</b>${liveStatus}${st.muted ? '（静音）' : ''}</div>`);
  } else {
    parts.push(`<div><b>标题：</b>${esc(st.title || st.pageTitle || '未知标题')}</div>`);
    parts.push(`<div><b>作者：</b>${esc(st.author || '未知')} · <b>播放：</b>${st.paused ? '<span style="color:#d97706;font-weight:600">⏸ 已暂停</span>' : '<span style="color:#10b981;font-weight:600">▶ 播放中</span>'}${st.muted ? '（静音）' : ''} · ${formatDouyinSec(st.currentTime)} / ${formatDouyinSec(st.duration)}</div>`);
  }
  if (st.canonicalUrl) parts.push(`<div><b>链接：</b>${esc(st.canonicalUrl)}</div>`);
  if (Array.isArray(st.danmaku) && st.danmaku.length) {
    const danmakuLabel = st.isLive ? '最新公屏弹幕' : '可见弹幕';
    parts.push(`<div><b>${danmakuLabel}：</b>${esc(st.danmaku.slice(0, st.isLive ? 8 : 6).join(' / '))}</div>`);
  }
  if (st.captchaDetected) parts.push('<div style="color:#f59e0b">⚠️ 检测到安全验证弹窗，请在专用浏览器手动完成后继续</div>');
  if (st.loginRequired) parts.push('<div style="color:#f59e0b">⚠️ 检测到登录提示，请在专用浏览器手动扫码登录</div>');
  return parts;
}

function applyDouyinLiveStateOnly(st) {
  if (!st || typeof st !== 'object') return;
  updateDouyinRemoteButtonStates({ connected: true, windowState: dyLastWindowState }, st);
  const vidEl = document.getElementById('dyCurrentVideoInfo');
  if (vidEl && (st.url || st.title)) {
    vidEl.innerHTML = buildDouyinMediaInfoParts(st).join('');
  }
}

var dyLastWindowState = dyLastWindowState || 'normal';

function renderDouyinStatus(data, { fillForm = false } = {}) {
  renderDouyinNavBadge(data);
  const cfg = data?.config || {};
  const rt = data?.runtime || {};
  const watch = data?.watch || {};
  const st = rt.state || watch.lastState || null;
  const ledger = watch.ledger || {};
  dyLastWindowState = rt.windowState || 'normal';

  updateDouyinRemoteButtonStates(rt, st);

  const browserSec = document.getElementById('section-douyin-browser');
  if (browserSec) browserSec.classList.toggle('is-connected-compact', Boolean(rt.connected));
  const connBadge = document.getElementById('dyConnBadge');
  if (connBadge) {
    if (rt.connected) {
      const winText = rt.windowState === 'minimized' ? ' · 已最小化' : '';
      connBadge.textContent = `已连接 (${rt.browserName || 'Edge/Chrome'} :${rt.debugPort || 9322}${winText})`;
      connBadge.className = 'pill g';
    } else {
      connBadge.textContent = '未启动';
      connBadge.className = 'pill';
    }
  }

  const metaEl = document.getElementById('dyBrowserMeta');
  if (metaEl) {
    const avail = rt.browserAvailable
      ? `本机可用浏览器：${rt.browserName}`
      : '未自动探测到 Edge/Chrome，请在下方手动指定路径';
    const errPart = rt.lastError ? ` · 上次提示：${rt.lastError}` : '';
    metaEl.textContent = `${avail} · 独立资料目录已启用${errPart}`;
  }

  const watchBadge = document.getElementById('dyWatchBadge');
  if (watchBadge) {
    if (watch.running) {
      const min = Math.floor((watch.remainSec || 0) / 60);
      const sec = (watch.remainSec || 0) % 60;
      watchBadge.textContent = `自主观看中 · 剩余 ${min}分${String(sec).padStart(2, '0')}秒`;
      watchBadge.className = 'pill g';
    } else if (watch.stopReason) {
      watchBadge.textContent = '已停止';
      watchBadge.className = 'pill y';
    } else {
      watchBadge.textContent = '空闲';
      watchBadge.className = 'pill';
    }
  }

  const winBadge = document.getElementById('dyWindowBadge');
  if (winBadge) {
    winBadge.textContent = watch.withinBeijingWindow
      ? `当前在允许时段内 (${cfg.allowedStartHour ?? 8}:00~${cfg.allowedEndHour ?? 23}:59)`
      : `当前不在允许时段内 (${cfg.allowedStartHour ?? 8}:00~${cfg.allowedEndHour ?? 23}:59)`;
    winBadge.className = watch.withinBeijingWindow ? 'pill g' : 'pill y';
  }

  const chatPollerBadge = document.getElementById('dyChatPollerBadge');
  if (chatPollerBadge) {
    const cp = watch.chatPoller || {};
    if (cfg.enabled && cfg.allowAutoReply && cp.running) {
      chatPollerBadge.textContent = `🟢 私信聊天监听中 (${cfg.replyPollIntervalSec ?? 25}s)`;
      chatPollerBadge.className = 'pill g';
    } else if (cfg.allowAutoReply && ledger.pausedReason) {
      chatPollerBadge.textContent = '⚠️ 私信监听已熔断';
      chatPollerBadge.className = 'pill y';
    } else if (cfg.allowAutoReply) {
      chatPollerBadge.textContent = '⏸ 私信监听待命中（请填白名单）';
      chatPollerBadge.className = 'pill y';
    } else {
      chatPollerBadge.textContent = '⏹ 私信监听：已关闭';
      chatPollerBadge.className = 'pill';
    }
  }

  const pauseBadge = document.getElementById('dySocialPauseBadge');
  const clearPauseBtn = document.getElementById('dyClearPauseBtn');
  if (pauseBadge) {
    if (ledger.pausedReason) {
      pauseBadge.textContent = '⚠️ 已熔断暂停';
      pauseBadge.className = 'pill y';
    } else {
      pauseBadge.textContent = '账本正常';
      pauseBadge.className = 'pill g';
    }
  }
  if (clearPauseBtn) {
    clearPauseBtn.hidden = !ledger.pausedReason;
  }

  const ledgerBox = document.getElementById('dyLedgerSummary');
  if (ledgerBox) {
    const lines = [
      `<b>今日账本 (${esc(ledger.dateStr || '--')})：</b>`
      + `转发 ${ledger.forwards || 0}/${cfg.dailyForwardLimit ?? 3} · `
      + `续火花 ${ledger.sparks || 0}/${cfg.dailySparkLimit ?? 2} · `
      + `私信回复 ${ledger.replies || 0}/${cfg.dailyReplyLimit ?? 20} · `
      + `公开评论 ${ledger.comments || 0}/${cfg.dailyCommentLimit ?? 5}（累计已评 ${ledger.commentedCount || 0} 条视频）`,
    ];
    if (ledger.pausedReason) {
      lines.push(`<div style="color:#f59e0b">⚠️ 熔断原因：${esc(ledger.pausedReason)}</div>`);
    }
    const recs = Array.isArray(ledger.records) ? ledger.records.slice(0, 5) : [];
    if (recs.length) {
      lines.push('<div class="meta">最近外发：' + recs.map((r) => {
        const who = r.recipient || r.videoId || '';
        return `${esc(r.type)}:${esc(who)}`;
      }).join(' | ') + '</div>');
    }
    ledgerBox.innerHTML = lines.join('');
  }

  const vidEl = document.getElementById('dyCurrentVideoInfo');
  if (vidEl) {
    if (st && (st.url || st.title)) {
      const parts = buildDouyinMediaInfoParts(st);
      if (watch.lastDecision?.comment) {
        parts.push(`<div><b>猫猫点评：</b>${esc(watch.lastDecision.comment)}</div>`);
      }
      vidEl.innerHTML = parts.join('');
    } else {
      vidEl.textContent = watch.stopReason
        ? `当前未连接视频页（上次停止原因：${watch.stopReason}）`
        : '尚未连接到抖音页面。点击「打开专用抖音浏览器」即可读取实时标题、作者与可见弹幕。';
    }
  }

  const sbWrap = document.getElementById('dyStoryboardWrap');
  const sbImg = document.getElementById('dyStoryboardImg');
  const sbCap = document.getElementById('dyStoryboardCaption');
  if (sbWrap && sbImg) {
    const b64 = watch.lastStoryboardBase64;
    if (b64) {
      sbImg.src = `data:image/jpeg;base64,${b64}`;
      if (sbCap) sbCap.textContent = `6 格故事板快照 · 步骤 #${watch.stepsDone || 0}`;
      sbWrap.hidden = false;
    } else {
      sbWrap.hidden = true;
    }
  }

  renderDouyinAudioResult(watch.lastAudio);

  // 若已连接页面且尚未拉过首帧实时画面，自动静默拉取一帧显示在监视屏中
  if (rt.connected && st?.hasVideo && !dyHasPreviewFrame && !dyFrameBusy) {
    void pullDouyinLiveFrame({ silent: true });
  }

  const intBox = document.getElementById('dyInterestsBox');
  if (intBox) {
    const interests = Array.isArray(watch.interests) ? watch.interests : [];
    intBox.innerHTML = interests.length
      ? `<b>兴趣画像：</b>${interests.map((it) => `<span class="mem-tag-chip">${esc(it.topic)} (${it.score})</span>`).join(' ')}`
      : '暂无积累兴趣标签，观看后自动根据停留与点评沉淀。';
  }

  const histBox = document.getElementById('dyHistoryList');
  if (histBox) {
    const hist = Array.isArray(watch.history) ? watch.history : [];
    histBox.innerHTML = hist.length
      ? hist.map((h) => {
        const t = h.ts ? new Date(h.ts).toLocaleTimeString('zh-CN', { hour12: false }) : '';
        const sig = h.signal === 'like' ? '👍' : (h.signal === 'dislike' ? '⏭️' : '👀');
        return `<div style="padding:6px 0;border-bottom:1px solid rgba(148,163,184,0.16)"><div>${sig} <b>${esc(h.title)}</b>${h.author ? ` · ${esc(h.author)}` : ''} <span class="meta">${esc(t)}</span></div>${h.comment ? `<div class="meta">感想：${esc(h.comment)}</div>` : ''}${h.url ? `<div class="meta">${esc(h.url)}</div>` : ''}</div>`;
      }).join('')
      : '<span class="meta">暂无观看记录</span>';
  }

  if (fillForm || !dyFormLoaded) {
    dyFormLoaded = true;
    const setChk = (id, v) => { const el = document.getElementById(id); if (el) el.checked = Boolean(v); };
    const setVal = (id, v) => { const el = document.getElementById(id); if (el && v !== undefined) el.value = String(v); };
    setChk('dyEnabled', cfg.enabled !== false);
    setChk('dyMuteOnLaunch', cfg.muteOnLaunch !== false);
    setChk('dySilentMinimize', cfg.silentMinimize === true);
    setChk('dyAudioEnabled', cfg.audioEnabled !== false);
    setChk('dySyncSharedMem', cfg.syncToSharedMemory !== false);
    setVal('dyAllowedStartHour', cfg.allowedStartHour ?? 8);
    setVal('dyAllowedEndHour', cfg.allowedEndHour ?? 23);
    setVal('dySessionMinutes', cfg.sessionMinutes ?? 10);
    setVal('dyStepIntervalSec', cfg.stepIntervalSec ?? 18);
    setVal('dyDebugPort', cfg.debugPort ?? 9322);
    setVal('dyBrowserPath', cfg.browserPath || '');

    setVal('dyAllowedFriends', Array.isArray(cfg.allowedFriends) ? cfg.allowedFriends.join(', ') : '');
    setVal('dyOwnerSecUid', cfg.ownerSecUid || '');
    setChk('dyGroupAtOnly', cfg.groupAtOnly !== false);
    setChk('dyAutoWatchSharedVideo', cfg.autoWatchSharedVideo !== false);
    setChk('dyAllowForwardVideo', cfg.allowForwardVideo === true);
    setVal('dyDailyForwardLimit', cfg.dailyForwardLimit ?? 3);
    setChk('dyAllowSparkGreeting', cfg.allowSparkGreeting === true);
    setVal('dyDailySparkLimit', cfg.dailySparkLimit ?? 2);
    setChk('dyAllowAutoReply', cfg.allowAutoReply === true);
    setVal('dyDailyReplyLimit', cfg.dailyReplyLimit ?? 20);
    setVal('dyReplyPollIntervalSec', cfg.replyPollIntervalSec ?? 25);
    setChk('dyAllowPublicComment', cfg.allowPublicComment === true);
    setVal('dyDailyCommentLimit', cfg.dailyCommentLimit ?? 5);
  }
}

async function pullDouyinLiveFrame({ silent = true, lite = false } = {}) {
  if (dyFrameBusy) return;
  dyFrameBusy = true;
  const btn = document.getElementById('dySnapFrameBtn');
  if (!silent && btn) {
    btn.disabled = true;
    btn.textContent = '⏳ 抓帧中…';
  }
  try {
    const r = await api('/api/douyin/action', 'POST', {
      action: 'frame',
      lite,
      maxWidth: lite ? 440 : 560,
    });
    if (r?.ok && r.result) {
      if (r.result.previewBase64) {
        renderDouyinPreviewFrame(r.result.previewBase64, r.result.mimeType, { flash: !lite });
      }
      if (r.result.state) {
        applyDouyinLiveStateOnly(r.result.state);
      }
      if (!silent) {
        setDouyinFeedback('ok', `✅ ${nowTimeStr()} 已刷新当前实时画面`);
        showConsoleToast('📺 已刷新插件内实时预览画面');
      }
    } else if (!silent) {
      setDouyinFeedback('err', `❌ ${nowTimeStr()} 刷新画面失败：${r?.error || '未连接浏览器'}`);
      showConsoleToast('❌ ' + (r?.error || '刷新画面失败'));
    }
  } catch (err) {
    if (!silent) {
      setDouyinFeedback('err', `❌ ${nowTimeStr()} 刷新画面异常：${err?.message ?? err}`);
    }
  } finally {
    dyFrameBusy = false;
    if (!silent && btn) {
      btn.disabled = false;
      btn.textContent = '🔄 刷新画面';
    }
  }
}

async function refreshDouyinAdmin({ fillForm = false } = {}) {
  try {
    const r = await api('/api/douyin/status');
    if (r && r.ok) renderDouyinStatus(r, { fillForm });
  } catch {}
}

async function saveDouyinConfig(triggerBtn) {
  if (triggerBtn) triggerBtn.disabled = true;
  const msgEl = document.getElementById('dyConfigMsg');
  try {
    const body = {
      enabled: Boolean(document.getElementById('dyEnabled')?.checked),
      muteOnLaunch: Boolean(document.getElementById('dyMuteOnLaunch')?.checked),
      silentMinimize: Boolean(document.getElementById('dySilentMinimize')?.checked),
      audioEnabled: Boolean(document.getElementById('dyAudioEnabled')?.checked),
      syncToSharedMemory: Boolean(document.getElementById('dySyncSharedMem')?.checked),
      allowedStartHour: Number(document.getElementById('dyAllowedStartHour')?.value ?? 8),
      allowedEndHour: Number(document.getElementById('dyAllowedEndHour')?.value ?? 23),
      sessionMinutes: Number(document.getElementById('dySessionMinutes')?.value ?? 10),
      stepIntervalSec: Number(document.getElementById('dyStepIntervalSec')?.value ?? 18),
      debugPort: Number(document.getElementById('dyDebugPort')?.value ?? 9322),
      browserPath: document.getElementById('dyBrowserPath')?.value?.trim() || '',
      allowedFriends: document.getElementById('dyAllowedFriends')?.value || '',
      ownerSecUid: document.getElementById('dyOwnerSecUid')?.value?.trim() || '',
      groupAtOnly: Boolean(document.getElementById('dyGroupAtOnly')?.checked),
      autoWatchSharedVideo: Boolean(document.getElementById('dyAutoWatchSharedVideo')?.checked),
      allowForwardVideo: Boolean(document.getElementById('dyAllowForwardVideo')?.checked),
      dailyForwardLimit: Number(document.getElementById('dyDailyForwardLimit')?.value ?? 3),
      allowSparkGreeting: Boolean(document.getElementById('dyAllowSparkGreeting')?.checked),
      dailySparkLimit: Number(document.getElementById('dyDailySparkLimit')?.value ?? 2),
      allowAutoReply: Boolean(document.getElementById('dyAllowAutoReply')?.checked),
      dailyReplyLimit: Number(document.getElementById('dyDailyReplyLimit')?.value ?? 20),
      replyPollIntervalSec: Number(document.getElementById('dyReplyPollIntervalSec')?.value ?? 25),
      allowPublicComment: Boolean(document.getElementById('dyAllowPublicComment')?.checked),
      dailyCommentLimit: Number(document.getElementById('dyDailyCommentLimit')?.value ?? 5),
    };
    const r = await api('/api/douyin/config', 'POST', body);
    if (r?.ok) {
      renderDouyinStatus(r, { fillForm: true });
      if (msgEl) { msgEl.textContent = '✅ 已保存'; msgEl.className = 'meta ok'; }
      setDouyinFeedback('ok', `✅ ${nowTimeStr()} 刷抖音设置已保存`);
      showConsoleToast('✅ 刷抖音设置已保存');
    } else {
      if (msgEl) { msgEl.textContent = '❌ ' + (r?.error || '保存失败'); msgEl.className = 'meta err'; }
      setDouyinFeedback('err', `❌ ${nowTimeStr()} 保存失败：${r?.error || '未知错误'}`);
      showConsoleToast('❌ ' + (r?.error || '保存失败'));
    }
  } finally {
    if (triggerBtn) triggerBtn.disabled = false;
  }
}

var DOUYIN_ACTION_LABELS = {
  play: '▶ 播放视频',
  pause: '⏸ 暂停视频',
  previous: '⏮ 切换上一条',
  next: '⏭ 切换下一条',
  mute: '🔇 设为静音',
  unmute: '🔊 取消静音',
  observe: '📸 抓取 6 格故事板（采样 3 秒）',
  listen: '🔊 录制 8 秒视频原声对白',
  minimize: '🔽 静默最小化窗口',
  restore: '🔼 还原浏览器窗口',
  search: '🔎 搜索抖音视频',
  open_video: '🎬 打开指定视频',
  open_live: '📡 只读进入直播间',
  contacts: '📋 读取可见私信联系人',
  forward: '📤 转发当前视频',
  spark: '✨ 发送续火花问候',
  comment: '💬 发表公开评论',
  reply_dm: '💬 发送抖音私信回复',
  poll_chat: '🔎 巡检白名单未读私信',
  clear_pause: '🔓 解除外发熔断暂停',
};

async function runDouyinAction(action, extra = {}, triggerBtn = null) {
  if (dyActionBusy && ['play', 'pause', 'next', 'previous', 'observe', 'listen'].includes(action)) {
    return null;
  }
  dyActionBusy = true;
  const label = DOUYIN_ACTION_LABELS[action] || action;
  const prevBtnText = triggerBtn ? triggerBtn.textContent : '';
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.textContent = `⏳ ${label.replace(/^[^\s]+\s*/, '')}…`;
  }
  setDouyinFeedback('pending', `⏳ ${nowTimeStr()} 正在执行「${label}」…`);

  try {
    const r = await api('/api/douyin/action', 'POST', { action, ...extra });
    if (r && r.ok) {
      const res = r.result || {};
      if (res.previewBase64) {
        renderDouyinPreviewFrame(res.previewBase64, res.mimeType);
      }
      const shortTitle = String(res.title || res.state?.title || '').trim().slice(0, 28);
      const titleSuffix = shortTitle ? ` · 《${shortTitle}》` : '';
      const timeSuffix = (res.duration || res.state?.duration)
        ? ` (${formatDouyinSec(res.currentTime ?? res.state?.currentTime)} / ${formatDouyinSec(res.duration ?? res.state?.duration)})`
        : '';

      if (action === 'play') {
        const actuallyPlaying = res.paused === false;
        flashMonitorCenterIcon('▶');
        const msg = actuallyPlaying
          ? `🟢 ${nowTimeStr()} 已开始播放${titleSuffix}${timeSuffix}`
          : `⚠️ ${nowTimeStr()} 已发送播放指令，但页面仍处于暂停态（请检查是否有弹窗拦截）`;
        setDouyinFeedback(actuallyPlaying ? 'ok' : 'warn', msg);
        showConsoleToast(actuallyPlaying ? `▶ 开始播放${titleSuffix}` : '⚠️ 页面视频仍处于暂停态，请检查浏览器弹窗');
        if (actuallyPlaying) {
          dyLastConnected = true;
          dyLastPaused = false;
          setTimeout(() => { kickDouyinLiveSync(); }, 80);
        }
      } else if (action === 'pause') {
        flashMonitorCenterIcon('⏸');
        setDouyinFeedback('warn', `🟡 ${nowTimeStr()} 已暂停播放${titleSuffix}${timeSuffix}`);
        showConsoleToast(`⏸ 已暂停播放${timeSuffix}`);
      } else if (action === 'next') {
        flashMonitorCenterIcon('⏭');
        setDouyinFeedback('ok', `⏭ ${nowTimeStr()} 已切换到下一条${titleSuffix}${timeSuffix}`);
        showConsoleToast(`⏭ 已切到下一条${titleSuffix}`);
      } else if (action === 'previous') {
        flashMonitorCenterIcon('⏮');
        setDouyinFeedback('ok', `⏮ ${nowTimeStr()} 已切换到上一条${titleSuffix}${timeSuffix}`);
        showConsoleToast(`⏮ 已切回上一条${titleSuffix}`);
      } else if (action === 'mute' || action === 'unmute') {
        const isMuted = action === 'mute';
        flashMonitorCenterIcon(isMuted ? '🔇' : '🔊');
        setDouyinFeedback('ok', `${isMuted ? '🔇' : '🔊'} ${nowTimeStr()} ${isMuted ? '已将视频静音' : '已恢复视频声音'}${titleSuffix}`);
        showConsoleToast(isMuted ? '🔇 已静音' : '🔊 已取消静音');
      } else if (action === 'observe' && res.storyboardBase64) {
        const sbWrap = document.getElementById('dyStoryboardWrap');
        const sbImg = document.getElementById('dyStoryboardImg');
        const sbCap = document.getElementById('dyStoryboardCaption');
        if (sbWrap && sbImg) {
          sbImg.src = `data:${res.mimeType || 'image/jpeg'};base64,${res.storyboardBase64}`;
          if (sbCap) sbCap.textContent = `${nowTimeStr()} 抓取 ${res.frameCount || 1} 格${res.fallbackScreenshot ? '（页面截图兜底）' : '（视频故事板）'}`;
          sbWrap.hidden = false;
        }
        renderDouyinPreviewFrame(res.storyboardBase64, res.mimeType);
        setDouyinFeedback('ok', `📸 ${nowTimeStr()} 已抓取 ${res.frameCount || 1} 格故事板画面${titleSuffix}`);
        showConsoleToast(`📸 已抓取 ${res.frameCount || 1} 格故事板`);
      } else if (action === 'listen') {
        renderDouyinAudioResult(res);
        setDouyinFeedback('ok', `🔊 ${nowTimeStr()} 已录制 ${res.durationSec || 8} 秒原声音轨落盘 (${Math.max(1, Math.round((res.bytes || 0) / 1024))} KB)`);
        showConsoleToast('🔊 音轨已录制落盘，可供 Gemini 原生收听');
      } else if (action === 'minimize') {
        setDouyinFeedback('ok', `🔽 ${nowTimeStr()} 专用浏览器已静默最小化（仍可在右侧实时画面中监看）`);
        showConsoleToast('🔽 已静默最小化专用浏览器窗口');
      } else if (action === 'restore') {
        setDouyinFeedback('ok', `🔼 ${nowTimeStr()} 已还原专用浏览器窗口到桌面`);
        showConsoleToast('🔼 已还原专用浏览器窗口');
      } else if (action === 'contacts') {
        const hint = document.getElementById('dyContactsHint');
        const contacts = Array.isArray(res.contacts) ? res.contacts : [];
        if (hint) {
          hint.innerHTML = contacts.length
            ? '<b>可见联系人（点击添加到白名单）：</b>' + contacts.map((name) => `<button type="button" class="small" style="margin:2px 4px 2px 0" data-dy-add-friend="${esc(name)}">+ ${esc(name)}</button>`).join('')
            : '未在当前页面读到私信联系人，请先在专用浏览器中登录并打开私信列表。';
          hint.querySelectorAll('[data-dy-add-friend]').forEach((btn) => {
            btn.addEventListener('click', () => {
              const input = document.getElementById('dyAllowedFriends');
              if (!input) return;
              const cur = String(input.value || '').split(/[,，\n]+/).map((s) => s.trim()).filter(Boolean);
              const name = btn.dataset.dyAddFriend || '';
              if (name && !cur.includes(name) && cur.length < 10) {
                cur.push(name);
                input.value = cur.join(', ');
              }
            });
          });
        }
        setDouyinFeedback('ok', `📋 ${nowTimeStr()} 读取到 ${contacts.length} 位可见联系人`);
        showConsoleToast(`📋 读取到 ${contacts.length} 位可见联系人`);
      } else if (action === 'search' && res.results) {
        const box = document.getElementById('dySearchResults');
        const list = res.results;
        if (box) {
          box.innerHTML = list.length
            ? list.slice(0, 6).map((item) => `<div style="margin-top:4px"><button type="button" class="small" data-dy-open-idx="${item.index}">打开</button> ${esc(item.title)}</div>`).join('')
            : '未找到可见视频结果，请确认专用浏览器已完成抖音登录/验证。';
          box.querySelectorAll('[data-dy-open-idx]').forEach((btn) => {
            btn.addEventListener('click', () => void runDouyinAction('open_video', { index: Number(btn.dataset.dyOpenIdx) }, btn));
          });
        }
        setDouyinFeedback('ok', `🔎 ${nowTimeStr()} 搜索完成，找到 ${list.length} 条可见视频`);
        showConsoleToast(`🔎 找到 ${list.length} 条视频`);
      } else if (action === 'open_live') {
        const platText = (res.platform || res.state?.livePlatform) === 'bilibili' ? 'B站直播' : '抖音直播';
        const roomSuffix = (res.roomId || res.state?.liveRoomId) ? ` #${res.roomId || res.state?.liveRoomId}` : '';
        setDouyinFeedback('ok', `📡 ${nowTimeStr()} 已只读进入${platText}${roomSuffix}${titleSuffix}`);
        showConsoleToast(`📡 已只读进入${platText}${roomSuffix}`);
        dyLastConnected = true;
        dyLastPaused = res.state?.paused !== false;
        setTimeout(() => { kickDouyinLiveSync(); }, 80);
      } else if (action === 'poll_chat') {
        const msg = res.connected === false
          ? `ℹ️ ${nowTimeStr()} 专用浏览器尚未连接，跳过本次私信巡检`
          : `🔎 ${nowTimeStr()} 巡检完成：命中 ${res.scanned || 0} 条未读，触发回复 ${res.handled || 0} 条`;
        setDouyinFeedback('ok', msg);
        showConsoleToast(res.connected === false ? '专用浏览器未开启' : `🔎 命中 ${res.scanned || 0} 条未读 / 回复 ${res.handled || 0} 条`);
      } else {
        setDouyinFeedback('ok', `✅ ${nowTimeStr()} 「${label}」执行成功`);
        showConsoleToast(`✅ ${label}完成`);
      }

      await refreshDouyinAdmin({ fillForm: false });
      return r;
    }

    const errMsg = r?.error || '未知错误（请先点击“打开专用抖音浏览器”）';
    setDouyinFeedback('err', `❌ ${nowTimeStr()} 「${label}」失败：${errMsg}`);
    showConsoleToast('❌ 操作失败：' + errMsg);
    await refreshDouyinAdmin({ fillForm: false });
    return null;
  } catch (err) {
    const errMsg = err?.message ?? String(err);
    setDouyinFeedback('err', `❌ ${nowTimeStr()} 「${label}」异常：${errMsg}`);
    showConsoleToast('❌ ' + errMsg);
    await refreshDouyinAdmin({ fillForm: false }).catch(() => {});
    return null;
  } finally {
    dyActionBusy = false;
    if (triggerBtn) {
      triggerBtn.disabled = false;
      triggerBtn.textContent = prevBtnText;
    }
  }
}

document.getElementById('dyOpenBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  const orig = this.textContent;
  this.textContent = '⏳ 正在启动浏览器…';
  setDouyinFeedback('pending', `⏳ ${nowTimeStr()} 正在拉起专用抖音浏览器…`);
  try {
    const r = await api('/api/douyin/open', 'POST', { pauseOnOpen: true });
    if (r?.ok) {
      if (r.previewBase64) renderDouyinPreviewFrame(r.previewBase64, r.mimeType);
      setDouyinFeedback('ok', `🌐 ${nowTimeStr()} 已打开专用抖音浏览器（入口视频默认暂停）`);
      showConsoleToast('🌐 已打开专用抖音浏览器（入口视频默认暂停，请按需扫码登录）');
      await refreshDouyinAdmin({ fillForm: false });
    } else {
      setDouyinFeedback('err', `❌ ${nowTimeStr()} 打开失败：${r?.error || '未知错误'}`);
      showConsoleToast('❌ ' + (r?.error || '打开失败'));
    }
  } catch (err) {
    setDouyinFeedback('err', `❌ ${nowTimeStr()} 打开异常：${err?.message ?? err}`);
    showConsoleToast('❌ ' + (err?.message ?? err));
  } finally {
    this.disabled = false;
    this.textContent = orig;
  }
});

document.getElementById('dyRefreshBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  try {
    await refreshDouyinAdmin({ fillForm: false });
    if (dyLastConnected) {
      await pullDouyinLiveFrame({ silent: true });
    }
    setDouyinFeedback('ok', `🔄 ${nowTimeStr()} 已刷新浏览器连接与视频状态`);
    showConsoleToast('🔄 状态与画面已刷新');
  } finally {
    this.disabled = false;
  }
});

document.getElementById('dyCloseBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  try {
    await api('/api/douyin/close', 'POST', {});
    setDouyinFeedback('warn', `⏹ ${nowTimeStr()} 已关闭专用抖音浏览器`);
    showConsoleToast('⏹ 已关闭专用抖音浏览器');
    await refreshDouyinAdmin({ fillForm: false });
  } finally {
    this.disabled = false;
  }
});

document.getElementById('dyPrevBtn')?.addEventListener('click', function () { void runDouyinAction('previous', {}, this); });
document.getElementById('dyPlayBtn')?.addEventListener('click', function () { void runDouyinAction('play', {}, this); });
document.getElementById('dyPauseBtn')?.addEventListener('click', function () { void runDouyinAction('pause', {}, this); });
document.getElementById('dyNextBtn')?.addEventListener('click', function () { void runDouyinAction('next', {}, this); });
document.getElementById('dyMuteToggleBtn')?.addEventListener('click', function () {
  void runDouyinAction(dyLastMuted ? 'unmute' : 'mute', {}, this);
});
document.getElementById('dyObserveBtn')?.addEventListener('click', function () { void runDouyinAction('observe', { seconds: 3, frames: 6 }, this); });
document.getElementById('dyListenBtn')?.addEventListener('click', function () { void runDouyinAction('listen', { seconds: 8 }, this); });
document.getElementById('dyMinimizeBtn')?.addEventListener('click', function () { void runDouyinAction('minimize', {}, this); });
document.getElementById('dyRestoreBtn')?.addEventListener('click', function () { void runDouyinAction('restore', {}, this); });
document.getElementById('dySnapFrameBtn')?.addEventListener('click', () => void pullDouyinLiveFrame({ silent: false }));

// 点击插件内的实时视频监视屏本身，即可像真实播放器一样快捷切换 播放 / 暂停
document.getElementById('dyLiveMonitor')?.addEventListener('click', () => {
  if (!dyLastConnected) {
    showConsoleToast('请先点击「🌐 打开专用抖音浏览器」');
    return;
  }
  void runDouyinAction(dyLastPaused ? 'play' : 'pause');
});

document.getElementById('dySearchBtn')?.addEventListener('click', function () {
  const q = document.getElementById('dySearchInput')?.value?.trim() || '';
  if (!q) { showConsoleToast('请输入搜索关键词'); return; }
  void runDouyinAction('search', { query: q }, this);
});
document.getElementById('dyOpenLiveBtn')?.addEventListener('click', function () {
  const url = document.getElementById('dyLiveUrlInput')?.value?.trim() || '';
  if (!url) { showConsoleToast('请先粘贴抖音或 B 站直播间链接'); return; }
  void runDouyinAction('open_live', { url }, this);
});
document.getElementById('dyLiveUrlInput')?.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') {
    ev.preventDefault();
    document.getElementById('dyOpenLiveBtn')?.click();
  }
});

document.getElementById('dySaveCfgBtn')?.addEventListener('click', function () {
  void saveDouyinConfig(this);
});
document.getElementById('dySaveSocialBtn')?.addEventListener('click', function () {
  void saveDouyinConfig(this);
});
document.getElementById('dyLoadContactsBtn')?.addEventListener('click', function () { void runDouyinAction('contacts', {}, this); });
document.getElementById('dyPollChatBtn')?.addEventListener('click', function () { void runDouyinAction('poll_chat', {}, this); });
document.getElementById('dyClearPauseBtn')?.addEventListener('click', async function () {
  await runDouyinAction('clear_pause', {}, this);
});
document.getElementById('dyTestForwardBtn')?.addEventListener('click', function () {
  const recipientName = document.getElementById('dyTestFriendInput')?.value?.trim() || '';
  if (!recipientName) { showConsoleToast('请先填写白名单好友昵称'); return; }
  void runDouyinAction('forward', { recipientName }, this);
});
document.getElementById('dyTestSparkBtn')?.addEventListener('click', function () {
  const recipientName = document.getElementById('dyTestFriendInput')?.value?.trim() || '';
  const text = document.getElementById('dyTestSparkText')?.value?.trim() || '';
  if (!recipientName) { showConsoleToast('请先填写白名单好友昵称'); return; }
  void runDouyinAction('spark', { recipientName, text }, this);
});
document.getElementById('dyTestCommentBtn')?.addEventListener('click', function () {
  const text = document.getElementById('dyTestCommentInput')?.value?.trim() || '';
  if (!text) { showConsoleToast('请先填写公开评论内容'); return; }
  void runDouyinAction('comment', { text }, this);
});

document.getElementById('dyStartWatchBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  try {
    const r = await api('/api/douyin/watch/start', 'POST', {});
    if (r?.ok) {
      setDouyinFeedback('ok', `▶ ${nowTimeStr()} 已启动有限自主刷抖音`);
      showConsoleToast('▶ 已开始有限自主刷抖音');
      await refreshDouyinAdmin({ fillForm: false });
    } else {
      setDouyinFeedback('err', `❌ ${nowTimeStr()} 启动自主观看失败：${r?.error || '未知错误'}`);
      showConsoleToast('❌ ' + (r?.error || '启动失败'));
    }
  } catch (err) {
    showConsoleToast('❌ ' + (err?.message ?? err));
  } finally {
    this.disabled = false;
  }
});

document.getElementById('dyStopWatchBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  try {
    await api('/api/douyin/watch/stop', 'POST', {});
    setDouyinFeedback('warn', `⏹ ${nowTimeStr()} 已停止自主刷抖音并暂停视频`);
    showConsoleToast('⏹ 已停止自主刷抖音');
    await refreshDouyinAdmin({ fillForm: false });
  } finally {
    this.disabled = false;
  }
});

document.getElementById('dyReportBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  try {
    const r = await api('/api/douyin/report/generate', 'POST', {});
    const box = document.getElementById('dyReportBox');
    if (r?.ok && r.report && box) {
      box.textContent = r.report.markdown || '';
      box.hidden = false;
      setDouyinFeedback('ok', `📝 ${nowTimeStr()} 已生成今日观看日报（共 ${r.report.count || 0} 条记录）`);
      showConsoleToast(`📝 已生成今日观看日报（共 ${r.report.count || 0} 条记录）`);
    }
  } finally {
    this.disabled = false;
  }
});

// 自适应高频串行实时画面同步循环（仅停留在「刷抖音」页且视频正在播放时高速拉帧，暂停或切页时零请求退避）
var dyLiveSyncTimer = dyLiveSyncTimer || null;

function shouldSyncDouyinLive() {
  if (document.visibilityState === 'hidden') return false;
  if (typeof currentConsolePage !== 'undefined' && currentConsolePage !== 'douyin') return false;
  const autoChk = document.getElementById('dyAutoLiveFrame');
  if (autoChk && !autoChk.checked) return false;
  return Boolean(dyLastConnected && !dyLastPaused);
}

function scheduleDouyinLiveSync(delayMs = 140) {
  if (dyLiveSyncTimer) clearTimeout(dyLiveSyncTimer);
  dyLiveSyncTimer = setTimeout(() => {
    void runDouyinLiveSyncTick();
  }, Math.max(0, Number(delayMs) || 0));
}

function kickDouyinLiveSync() {
  if (shouldSyncDouyinLive()) {
    scheduleDouyinLiveSync(40);
  }
}

async function runDouyinLiveSyncTick() {
  dyLiveSyncTimer = null;
  if (!shouldSyncDouyinLive()) {
    scheduleDouyinLiveSync(900);
    return;
  }
  if (dyFrameBusy || dyActionBusy) {
    scheduleDouyinLiveSync(160);
    return;
  }
  await pullDouyinLiveFrame({ silent: true, lite: true });
  const nextInterval = window.__CAT_MCP_APP__ ? 350 : 140;
  scheduleDouyinLiveSync(shouldSyncDouyinLive() ? nextInterval : 900);
}

document.getElementById('dyAutoLiveFrame')?.addEventListener('change', () => {
  kickDouyinLiveSync();
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') kickDouyinLiveSync();
});
scheduleDouyinLiveSync(400);
