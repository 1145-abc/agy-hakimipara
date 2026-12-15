// ── 网易云接入 · 动态黑胶播放器、同步歌词、小号扫码与一起听面板 ────────────────
(function () {
  window.__ncmFormLoaded = false;
  let ncmLastSnap = null;
  let ncmQrPollTimer = null;
  let ncmActiveUnikey = '';
  let ncmTickTimer = null;

  function fmtMmSs(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const m = Math.floor(s / 60);
    return `${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }

  function stopNcmQrPoll() {
    if (ncmQrPollTimer) { clearInterval(ncmQrPollTimer); ncmQrPollTimer = null; }
  }

  function renderNcmStage(snap) {
    if (!snap) return;
    const navBadge = document.getElementById('navNcmBadge');
    const stageBadge = document.getElementById('ncmStageBadge');
    const hookBadge = document.getElementById('ncmClientHookBadge');
    const vinyl = document.getElementById('ncmVinylDisc');
    const coverImg = document.getElementById('ncmCoverImg');
    const fallback = document.getElementById('ncmVinylFallback');
    const titleEl = document.getElementById('ncmTrackTitle');
    const artistEl = document.getElementById('ncmTrackArtist');
    const fillEl = document.getElementById('ncmProgressFill');
    const curEl = document.getElementById('ncmTimeCur');
    const durEl = document.getElementById('ncmTimeDur');
    const pillsEl = document.getElementById('ncmTrackCardPills');
    const lyricsEl = document.getElementById('ncmLyricsBox');

    const room = snap.room;
    const inRoom = Boolean(room && room.active);
    const playing = Boolean(inRoom && room.playing);

    if (navBadge) {
      if (!snap.loggedIn) navBadge.textContent = '扫码';
      else if (playing) navBadge.textContent = '听歌中';
      else if (inRoom) navBadge.textContent = '在房';
      else navBadge.textContent = '空闲';
    }
    if (stageBadge) {
      stageBadge.textContent = playing ? '一起听 · 播放中' : (inRoom ? '一起听 · 已暂停' : (snap.clientRunning ? '本机网易云运行中' : '未在房间'));
      stageBadge.className = 'v2-op-badge' + (playing ? ' is-high' : (inRoom ? ' is-mid' : ''));
    }
    if (hookBadge) {
      hookBadge.textContent = snap.clientRunning
        ? '本机网易云运行中（10s 监控）'
        : (snap.config?.processHookEnabled ? '进程钩子静默待命' : '进程钩子已关');
      hookBadge.className = 'v2-op-badge' + (snap.clientRunning ? ' is-mid' : '');
    }

    if (vinyl) vinyl.classList.toggle('is-playing', playing || Boolean(snap.localTrack?.playing));

    const showTitle = (inRoom && room.name) || snap.localTrack?.title || '暂未播放歌曲';
    const showArtist = (inRoom && room.artist)
      ? `${room.artist}${room.album ? ` · ${room.album}` : ''}`
      : (snap.localTrack?.artist || '开启一起听或在 QQ 发送网易云链接后，这里会实时展示歌曲与滚动歌词');

    if (titleEl) titleEl.textContent = showTitle;
    if (artistEl) artistEl.textContent = showArtist;

    if (coverImg && fallback) {
      const dataUrl = inRoom ? String(room.coverDataUrl || '') : '';
      if (dataUrl) {
        if (coverImg.getAttribute('data-sid') !== String(room.songId || '')) {
          coverImg.setAttribute('data-sid', String(room.songId || ''));
          coverImg.src = dataUrl;
        }
        coverImg.hidden = false;
        fallback.hidden = true;
      } else {
        coverImg.hidden = true;
        fallback.hidden = false;
      }
    }

    const dur = Number(room?.durationSec || 0);
    let pos = Number(room?.positionSec || 0);
    if (playing && room?.positionSyncedAt) {
      pos += (Date.now() - room.positionSyncedAt) / 1000;
      if (dur > 0) pos = Math.min(dur, pos);
    }
    if (curEl) curEl.textContent = fmtMmSs(pos);
    if (durEl) durEl.textContent = fmtMmSs(dur);
    if (fillEl) fillEl.style.width = dur > 0 ? `${Math.min(100, Math.max(0, (pos / dur) * 100)).toFixed(1)}%` : '0%';

    if (pillsEl) {
      const card = room?.cachedCard;
      if (card) {
        pillsEl.innerHTML = [
          '<span class="v2-op-badge is-mid">已缓存 Song ID · 0 音频消耗</span>',
          card.style ? `<span class="v2-op-badge">${esc(card.style)}</span>` : '',
          card.mood ? `<span class="v2-op-badge is-high">${esc(card.mood)}</span>` : '',
        ].join('');
      } else if (inRoom && room.songId) {
        pillsEl.innerHTML = '<span class="v2-op-badge">未缓存听感卡片</span>';
      } else {
        pillsEl.innerHTML = '';
      }
    }

    if (lyricsEl) {
      const win = Array.isArray(snap.lyrics?.window) ? snap.lyrics.window : [];
      if (win.length) {
        lyricsEl.innerHTML = win.map((l) => `<div class="ncm-lyric-line${l.isCurrent ? ' is-current' : ''}">${esc(l.text)}</div>`).join('');
      } else {
        lyricsEl.innerHTML = '<div class="ncm-lyric-line is-empty">等待同步播放进度与逐字歌词…</div>';
      }
    }

    const accEl = document.getElementById('ncmAccountStatus');
    const accSec = document.getElementById('section-ncm-account');
    const qrStage = document.getElementById('ncmQrStage');
    const logoutBtn = document.getElementById('ncmLogoutBtn');
    const leaveBtn = document.getElementById('ncmRoomLeaveBtn');
    const inviteEl = document.getElementById('ncmRoomInviteRow');
    if (accEl) {
      accEl.textContent = snap.loggedIn
        ? `已登录小号：${snap.account?.nickname || '网易云用户'}（UID ${snap.account?.userId || ''} · ${snap.account?.vipType ? 'VIP' : '非 VIP'}）`
        : '尚未登录网易云小号（请使用独立小号扫码，避免主号风控）。';
    }
    if (accSec) accSec.classList.toggle('is-connected-compact', Boolean(snap.loggedIn));
    if (qrStage && snap.loggedIn && !ncmActiveUnikey) qrStage.hidden = true;
    if (logoutBtn) logoutBtn.hidden = !snap.loggedIn;
    if (leaveBtn) leaveBtn.hidden = !inRoom;
    if (inviteEl) {
      if (inRoom && room.inviteUrl) {
        inviteEl.hidden = false;
        inviteEl.innerHTML = `当前房间：<code>${esc(room.roomId)}</code> · 邀请链接：<code>${esc(room.inviteUrl)}</code>`;
      } else {
        inviteEl.hidden = true;
      }
    }
    if (typeof currentConsolePage === 'string' && currentConsolePage === 'ncm' && typeof window.syncActivePageSubTabs === 'function') {
      window.syncActivePageSubTabs('ncm');
    }

    const cardsGrid = document.getElementById('ncmCardsGrid');
    if (cardsGrid) {
      const list = Array.isArray(snap.recentCards) ? snap.recentCards : [];
      if (!list.length) {
        cardsGrid.innerHTML = '<div class="meta">暂无已缓存的听感卡片（听过的 Song ID 会自动永久保存在这里）</div>';
      } else {
        cardsGrid.innerHTML = list.map((c) => `<div class="ncm-song-card">`
          + `<strong>${esc(c.name || ('Song ' + c.songId))}</strong>`
          + `<div class="meta">${esc(c.artist || '')} · ID ${esc(c.songId)}</div>`
          + `<div class="meta">${esc([c.style, c.mood, c.rhythm].filter(Boolean).join(' / ') || '已缓存')}</div>`
          + (c.summary ? `<div style="font-size:12px;color:var(--text-secondary)">${esc(c.summary)}</div>` : '')
          + `</div>`).join('');
      }
    }

    const logsBox = document.getElementById('ncmLogsBox');
    if (logsBox) {
      const logs = Array.isArray(snap.logs) ? snap.logs : [];
      logsBox.textContent = logs.length ? logs.map((x) => x.text || x).join('\n') : '暂无运行日志';
    }
  }

  function hydrateNcmForm(cfg) {
    if (!cfg) return;
    const setCk = (id, v) => { const el = document.getElementById(id); if (el) el.checked = Boolean(v); };
    const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = String(v); };
    setCk('ncmCfgEnabled', cfg.enabled);
    setCk('ncmCfgHook', cfg.processHookEnabled);
    setCk('ncmCfgSoloOpen', cfg.notifyOnSoloOpen);
    setCk('ncmCfgAutoStop', cfg.autoStopOnClientExit);
    setCk('ncmCfgAutoLink', cfg.autoReactOnLink);
    setVal('ncmCfgClientPath', cfg.clientPath || '');
    setVal('ncmCfgSoloCdMin', cfg.soloOpenCooldownMin ?? 30);
    setVal('ncmCfgDebounceSec', cfg.trackChangeDebounceSec ?? 15);
    setVal('ncmCfgListenClipSec', cfg.listenClipSec ?? 0);
  }

  async function refreshNcmAdmin({ fillForm = false } = {}) {
    try {
      const r = await api('/api/ncm/status');
      if (!r?.ok) return;
      ncmLastSnap = r;
      renderNcmStage(r);
      if (fillForm || !window.__ncmFormLoaded) {
        hydrateNcmForm(r.config);
        window.__ncmFormLoaded = true;
      }
    } catch {}
  }
  window.refreshNcmAdmin = refreshNcmAdmin;

  // 本地平滑进度条推进（仅在 ncm 页可见时）
  ncmTickTimer = setInterval(() => {
    if (!document.hidden && typeof currentConsolePage !== 'undefined' && currentConsolePage === 'ncm' && ncmLastSnap?.room?.playing) {
      renderNcmStage(ncmLastSnap);
    }
  }, 1000);

  document.getElementById('ncmRefreshBtn')?.addEventListener('click', () => {
    void refreshNcmAdmin({ fillForm: true });
    showConsoleToast('✅ 已刷新网易云状态');
  });

  document.getElementById('ncmQrStartBtn')?.addEventListener('click', async () => {
    const stage = document.getElementById('ncmQrStage');
    const img = document.getElementById('ncmQrImg');
    const title = document.getElementById('ncmQrTitle');
    const hint = document.getElementById('ncmQrHint');
    stopNcmQrPoll();
    try {
      const r = await api('/api/ncm/qr/create', 'POST', {});
      if (!r?.ok || !r.unikey) throw new Error(r?.error || '生成二维码失败');
      ncmActiveUnikey = r.unikey;
      if (img && r.image) img.src = r.image;
      if (title) title.textContent = '请使用网易云小号手机 App 扫码';
      if (hint) hint.textContent = '扫码后在手机点击确认，页面会自动完成绑定。';
      if (stage) stage.hidden = false;
      ncmQrPollTimer = setInterval(async () => {
        if (!ncmActiveUnikey) return;
        try {
          const p = await api('/api/ncm/qr/check', 'POST', { unikey: ncmActiveUnikey });
          if (p?.loggedIn) {
            stopNcmQrPoll();
            ncmActiveUnikey = '';
            if (stage) stage.hidden = true;
            showConsoleToast('✅ 网易云小号登录成功');
            void refreshNcmAdmin({ fillForm: false });
          } else if (p?.code === 800) {
            stopNcmQrPoll();
            if (title) title.textContent = '二维码已过期，请重新点击生成';
          } else if (p?.code === 802 && title) {
            title.textContent = '已扫码，请在手机端点击确认登录…';
          }
        } catch {}
      }, 2500);
    } catch (err) {
      showConsoleToast('❌ 生成扫码二维码失败：' + (err?.message ?? err));
    }
  });

  document.getElementById('ncmLogoutBtn')?.addEventListener('click', async () => {
    if (!(await uiConfirm('确定退出网易云小号登录？'))) return;
    const r = await api('/api/ncm/logout', 'POST', {});
    if (r?.status) { ncmLastSnap = r.status; renderNcmStage(r.status); }
    showConsoleToast('✅ 已退出网易云小号');
  });

  document.getElementById('ncmRoomJoinBtn')?.addEventListener('click', async () => {
    const input = document.getElementById('ncmRoomInput')?.value || '';
    const msg = document.getElementById('ncmActionMsg');
    if (msg) msg.textContent = '正在连接一起听房间…';
    try {
      const r = await api('/api/ncm/room/join', 'POST', { input });
      if (!r?.ok) throw new Error(r?.error || '操作失败');
      if (r.status) { ncmLastSnap = r.status; renderNcmStage(r.status); }
      if (msg) msg.textContent = r.inviteUrl ? `✅ 已进入房间，邀请链接已显示在上方` : '✅ 已进入一起听房间';
      showConsoleToast('✅ 已进入网易云一起听房间');
    } catch (err) {
      if (msg) msg.textContent = '❌ ' + (err?.message ?? err);
      showConsoleToast('❌ ' + (err?.message ?? err));
    }
  });

  document.getElementById('ncmRoomLeaveBtn')?.addEventListener('click', async () => {
    const r = await api('/api/ncm/room/leave', 'POST', {});
    if (r?.status) { ncmLastSnap = r.status; renderNcmStage(r.status); }
    showConsoleToast('✅ 已退出一起听房间');
  });

  document.getElementById('ncmQueueAddBtn')?.addEventListener('click', async () => {
    const query = document.getElementById('ncmQueueInput')?.value?.trim() || '';
    if (!query) return showConsoleToast('请先输入歌名或歌手');
    const r = await api('/api/ncm/queue', 'POST', { action: 'add', query });
    if (r?.ok) {
      if (r.status) { ncmLastSnap = r.status; renderNcmStage(r.status); }
      showConsoleToast(`✅ 已推歌：${r.song?.name || query}`);
    } else {
      showConsoleToast('❌ 推歌失败：' + (r?.error || '未知错误'));
    }
  });

  document.getElementById('ncmQueueNextBtn')?.addEventListener('click', async () => {
    const r = await api('/api/ncm/queue', 'POST', { action: 'next' });
    if (r?.ok) showConsoleToast('⏭ 已发送切歌指令');
    else showConsoleToast('❌ 切歌失败：' + (r?.error || '未知错误'));
  });

  document.getElementById('ncmLinkTestBtn')?.addEventListener('click', async () => {
    const text = document.getElementById('ncmLinkTestInput')?.value?.trim() || '';
    const msg = document.getElementById('ncmActionMsg');
    if (!text) return showConsoleToast('请粘贴网易云歌曲链接');
    if (msg) msg.textContent = '正在解析歌曲与歌词…';
    try {
      const r = await api('/api/ncm/link/preview', 'POST', { text });
      if (!r?.ok) throw new Error(r?.error || '解析失败');
      if (msg) {
        msg.textContent = `✅ 《${r.detail?.name}》- ${r.detail?.artist}（${r.cached ? '命中 Song ID 缓存 · 0 音频消耗' : (r.audioNote || r.mode)}，歌词 ${r.lyricsCount} 行）`;
      }
      void refreshNcmAdmin({ fillForm: false });
    } catch (err) {
      if (msg) msg.textContent = '❌ ' + (err?.message ?? err);
    }
  });

  document.getElementById('ncmSaveCfgBtn')?.addEventListener('click', async () => {
    const msg = document.getElementById('ncmSaveCfgMsg');
    if (msg) msg.textContent = '保存中…';
    try {
      const payload = {
        enabled: document.getElementById('ncmCfgEnabled')?.checked === true,
        clientPath: document.getElementById('ncmCfgClientPath')?.value?.trim() || '',
        processHookEnabled: document.getElementById('ncmCfgHook')?.checked === true,
        notifyOnSoloOpen: document.getElementById('ncmCfgSoloOpen')?.checked === true,
        autoStopOnClientExit: document.getElementById('ncmCfgAutoStop')?.checked === true,
        autoReactOnLink: document.getElementById('ncmCfgAutoLink')?.checked === true,
        soloOpenCooldownMin: Number(document.getElementById('ncmCfgSoloCdMin')?.value) || 30,
        trackChangeDebounceSec: Number(document.getElementById('ncmCfgDebounceSec')?.value) || 15,
        listenClipSec: String(document.getElementById('ncmCfgListenClipSec')?.value ?? '').trim() === ''
          ? 0
          : Number(document.getElementById('ncmCfgListenClipSec')?.value),
      };
      const r = await api('/api/ncm/config', 'POST', payload);
      if (!r?.ok) throw new Error(r?.error || '保存失败');
      if (r.status) { ncmLastSnap = r.status; renderNcmStage(r.status); }
      if (msg) msg.textContent = '✅ 已保存并同步进程事件钩子';
      showConsoleToast('✅ 网易云设置已保存');
    } catch (err) {
      if (msg) msg.textContent = '❌ ' + (err?.message ?? err);
    }
  });

  document.getElementById('ncmClearLogsBtn')?.addEventListener('click', async () => {
    const r = await api('/api/ncm/logs/clear', 'POST', {});
    if (r?.status) { ncmLastSnap = r.status; renderNcmStage(r.status); }
    showConsoleToast('✅ 已清空网易云运行日志');
  });

  // 启动时轻量拉取一次以更新左侧导航角标
  setTimeout(() => { void refreshNcmAdmin({ fillForm: false }); }, 1500);
})();
