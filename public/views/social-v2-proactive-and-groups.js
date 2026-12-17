// ── 二代社交主动群聊选择、主人主动关怀日程、分段滑块、TTS 声线配置与回复节奏预设控制器 ──
const proactiveGroupsApi = '/api/whitelist/proactive-groups';
const proactiveGroupWrites = new Set();
let proactiveGroupPageVersion = 0;

async function openProactiveGroups() {
  const version = ++proactiveGroupPageVersion;
  const hub = document.getElementById('v2FeatureHub');
  const page = document.getElementById('v2GroupProactivePage');
  const status = document.getElementById('v2GroupProactiveStatus');
  const list = document.getElementById('v2GroupProactiveList');
  const opPage = document.getElementById('v2OwnerProactivePage');
  const mcPage = document.getElementById('v2MusicConfigPage');
  if (!hub || !page || !status || !list) return;
  if (opPage) { stopOwnerProactiveTimers(); opPage.hidden = true; }
  if (mcPage) mcPage.hidden = true;
  hub.hidden = true;
  page.hidden = false;
  list.replaceChildren();
  status.textContent = '正在读取群白名单…';
  document.getElementById('v2GroupProactiveBack')?.focus({ preventScroll: true });
  window.animateSubPanel?.(page);
  try {
    await Promise.allSettled([...proactiveGroupWrites]);
    const r = await api(proactiveGroupsApi);
    if (version !== proactiveGroupPageVersion) return;
    if (!r?.ok) throw new Error(r?.error || '读取失败');
    if (!Array.isArray(r.groups) || !r.groups.length) {
      status.textContent = '群白名单为空。请先到「群聊与好友」添加白名单群聊。';
      return;
    }
    status.textContent = r.masterEnabled
      ? '只在下方已开启的群里主动冒泡（即时保存生效）。'
      : '总开关已关闭。可预先选群，打开「群聊主动冒泡」总开关后生效。';
    list.innerHTML = r.groups.map(({ id, name, enabled }) =>
      `<div class="v2-feat${enabled ? '' : ' is-off'}"><div class="v2-feat-main"><strong>${esc(name || ('群 ' + id))}</strong>`
      + `<div class="v2-feat-desc">${esc(name ? `群号 ${id}` : id)}</div>`
      + `</div><label class="v2-switch" title="${enabled ? '点击关闭' : '点击开启'}"><input type="checkbox" role="switch" aria-checked="${enabled ? 'true' : 'false'}" data-proactive-group="${esc(id)}" aria-label="${esc((name || '群') + ' ' + id + ' 主动冒泡')}"${enabled ? ' checked' : ''}><span></span></label></div>`
    ).join('');
    window.staggerRevealCards?.(Array.from(list.children).slice(0, 24), { baseDelay: 0, stepMs: 20, maxDelay: 180 });
  } catch (err) {
    if (version === proactiveGroupPageVersion) status.textContent = '读取群白名单失败：' + (err?.message ?? err);
  }
}

function closeProactiveGroups(restoreFocus = true) {
  ++proactiveGroupPageVersion;
  const page = document.getElementById('v2GroupProactivePage');
  const hub = document.getElementById('v2FeatureHub');
  if (page) page.hidden = true;
  if (hub) hub.hidden = false;
  if (restoreFocus && hub) {
    window.animateSubPanel?.(hub);
    hub.querySelector('[data-open-proactive-groups]')?.focus({ preventScroll: true });
  }
}

async function saveProactiveGroup(input) {
  if (input.__lgSaving) return;
  const enabled = input.checked;
  input.__lgSaving = true;
  const swWrap = input.closest('label.v2-switch');
  swWrap?.classList.add('is-toggle-saving');
  if (swWrap) swWrap.title = enabled ? '点击关闭' : '点击开启';
  input.setAttribute('aria-checked', String(enabled));
  input.closest('.v2-feat')?.classList.toggle('is-off', !enabled);
  try {
    const r = await api(proactiveGroupsApi, 'POST', { groupId: input.dataset.proactiveGroup, enabled });
    if (!r?.ok) throw new Error(r?.error || '保存失败');
    showConsoleToast(enabled ? '✅ 已开启该群主动冒泡' : '⏸ 已关闭该群主动冒泡');
  } catch (err) {
    input.checked = !enabled;
    input.setAttribute('aria-checked', String(!enabled));
    if (swWrap) swWrap.title = !enabled ? '点击关闭' : '点击开启';
    input.closest('.v2-feat')?.classList.toggle('is-off', enabled);
    window.__lgToggleEngine?.syncInput?.(input);
    showConsoleToast('❌ 分群主动冒泡保存失败：' + (err?.message ?? err));
  } finally {
    input.__lgSaving = false;
    swWrap?.classList.remove('is-toggle-saving');
  }
}

document.getElementById('v2HubBody')?.addEventListener('click', (ev) => {
  if (ev.target.closest('[data-open-proactive-groups]')) void openProactiveGroups();
  if (ev.target.closest('[data-open-proactive-owner]')) void openOwnerProactivePage();
  if (ev.target.closest('[data-open-music-config]') && typeof openMusicConfigPage === 'function') void openMusicConfigPage();
});
document.getElementById('v2GroupProactiveBack')?.addEventListener('click', () => closeProactiveGroups());

// ── 管理员私聊主动搭话 · 独立二级调试页 ─────────────────────────────────────
const ownerProactiveStatusApi = '/api/socialV2/owner-proactive/status';
const ownerProactiveActionApi = '/api/socialV2/owner-proactive/action';
let ownerProactivePageVersion = 0;
let ownerProactiveLastStatus = null;
let ownerProactiveTickTimer = null;
let ownerProactivePollTimer = null;
let ownerProactiveFormHydrated = false;

function formatOpRemain(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h} 小时 ${m} 分 ${s} 秒`;
  if (m > 0) return `${m} 分 ${s} 秒`;
  return `${s} 秒`;
}

function formatOpBjClock(ts) {
  if (!ts) return '--';
  const d = new Date(Number(ts) + 8 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

function renderOwnerProactiveLiveCards(st) {
  if (!st) return;
  const now = Date.now();
  const badge = document.getElementById('v2OpModeBadge');
  const hint = document.getElementById('v2OpStatusHint');
  const masterSw = document.getElementById('v2OpMasterSwitch');
  const nextCd = document.getElementById('v2OpNextCountdown');
  const nextClk = document.getElementById('v2OpNextClock');
  const nowPeriod = document.getElementById('v2OpNowPeriod');
  const nowClk = document.getElementById('v2OpNowClock');
  const alarmCountEl = document.getElementById('v2OpAlarmCount');
  const nextAlarmHint = document.getElementById('v2OpNextAlarmHint');
  const unans = document.getElementById('v2OpUnanswered');
  const cdHint = document.getElementById('v2OpCooldownHint');
  const botNote = document.getElementById('v2OpBotAdjustNote');
  const alarmListEl = document.getElementById('v2OpAlarmList');
  const logsEl = document.getElementById('v2OpLogs');

  if (masterSw) {
    masterSw.checked = st.enabled === true;
    masterSw.setAttribute('aria-checked', String(st.enabled === true));
  }
  const modeMap = {
    disabled: ['已关闭', ''],
    sleeping: ['休眠中', 'is-sleep'],
    paused_unanswered: ['读空气已暂停', 'is-paused'],
    slot_sleep: ['休眠时段', 'is-sleep'],
    temp_active: [`临时活跃(${st.effectiveTierLabel || '中档'})`, 'is-mid'],
    active: [`${st.effectiveTierLabel || '活跃'}运行中`, st.effectiveTierKey === 'high' ? 'is-high' : (st.effectiveTierKey === 'low' ? 'is-low' : 'is-mid')],
  };
  const [badgeText, badgeCls] = modeMap[st.statusMode] || ['运行中', ''];
  if (badge) {
    badge.textContent = badgeText;
    badge.className = 'v2-op-badge' + (badgeCls ? ' ' + badgeCls : '');
  }
  const ownerChannelsDesc = [
    st.ownerQQ ? `QQ(${st.ownerQQ}${st.qqOnline ? '·在线' : ''})` : '',
    st.ownerWechatId ? `微信(${st.ownerWechatRaw || st.ownerWechatId}${st.wechatOnline ? '·在线' : ''})` : '',
  ].filter(Boolean).join(' + ') || '未配置';
  const activeTargetLabel = st.activePlatform === 'wechat' ? '微信私聊' : 'QQ 私聊';
  const platHintEl = document.getElementById('v2OpPlatformLiveHint');
  if (platHintEl) {
    platHintEl.textContent = st.configured
      ? `已绑定主人通道：${ownerChannelsDesc} · 当前下一轮投递目标：${activeTargetLabel}（目标端离线时自动回退另一在线端）。`
      : '请先在「基础设置」配置管理员 QQ 或在「微信桥接」配置主人微信 ID。';
  }
  if (hint) {
    if (!st.configured) {
      hint.textContent = '尚未配置管理员 QQ（ownerQQ）或主人微信 ID（wechat.ownerWechatId），请先配置至少一端。';
    } else if (!st.enabled) {
      hint.textContent = `总开关已关闭（${ownerChannelsDesc}）。可先调好首选平台、6 时段作息与闹钟参数，打开右上角开关立即生效。`;
    } else if (st.statusMode === 'sleeping') {
      hint.textContent = `当前处于休眠模式（当前目标：${activeTargetLabel}），早安催醒闹钟会按设定档位提醒与追催；若你在任意端表达不想睡了，模型会自主取消休眠。`;
    } else if (st.statusMode === 'paused_unanswered') {
      hint.textContent = `连续 ${st.unansweredProactiveCount} 条主动消息未获回复，已自动闭嘴防打扰，你在 QQ 或微信私聊任意开口就会立即恢复。`;
    } else if (st.statusMode === 'temp_active' && st.tempActiveUntil > now) {
      hint.textContent = `休眠时段开口已解锁临时活跃模式（当前目标：${activeTargetLabel}），剩余 ${formatOpRemain(st.tempActiveUntil - now)}。`;
    } else {
      hint.textContent = `主人通道：${ownerChannelsDesc} · 当前目标：${activeTargetLabel} · 到点结合北京时间、猫的记忆与双端近期对话自主决定是否搭话。`;
    }
  }

  if (nextCd && nextClk) {
    if (!st.enabled) {
      nextCd.textContent = '未开启';
      nextClk.textContent = '打开右上角开关后自动排期';
    } else if (st.statusMode === 'sleeping') {
      nextCd.textContent = st.wakeUpAt > now ? formatOpRemain(st.wakeUpAt - now) : '等待早安唤醒';
      nextClk.textContent = st.wakeUpAt > 0 ? `早安闹钟：北京时间 ${formatOpBjClock(st.wakeUpAt)}` : '休眠中';
    } else if (st.statusMode === 'paused_unanswered') {
      nextCd.textContent = '等待回复解锁';
      nextClk.textContent = '你发送任意私聊消息后立即恢复循环';
    } else if (st.nextCheckAt > now) {
      nextCd.textContent = formatOpRemain(st.nextCheckAt - now);
      nextClk.textContent = `预计北京时间 ${formatOpBjClock(st.nextCheckAt)}${st.statusMode === 'slot_sleep' ? ' 结束休眠时段' : ' 唤醒思考'}`;
    } else {
      nextCd.textContent = '即将检查';
      nextClk.textContent = '等待下一轮排期…';
    }
  }

  if (nowPeriod && nowClk) {
    const slotName = st.currentSlot?.name || '未知时段';
    nowPeriod.textContent = st.isTempActive ? `${slotName} · 临时活跃` : `${slotName}（${st.effectiveTierLabel || '--'}）`;
    nowClk.textContent = `北京时间 ${formatOpBjClock(now)}`;
  }

  const alarms = Array.isArray(st.eventAlarms) ? st.eventAlarms : [];
  const tabAlarmBadge = document.getElementById('v2OpTabAlarmBadge');
  if (tabAlarmBadge) {
    tabAlarmBadge.textContent = String(alarms.length);
    tabAlarmBadge.hidden = alarms.length === 0;
  }
  if (alarmCountEl && nextAlarmHint) {
    alarmCountEl.textContent = `${alarms.length} 个`;
    if (alarms.length > 0) {
      const sorted = [...alarms].sort((a, b) => (a.nextFireAt || 0) - (b.nextFireAt || 0));
      const soon = sorted[0];
      nextAlarmHint.textContent = soon.nextFireAt > now
        ? `最近：「${soon.title}」${formatOpRemain(soon.nextFireAt - now)}后`
        : `最近：「${soon.title}」即将触发`;
    } else {
      nextAlarmHint.textContent = '暂无待触发闹钟';
    }
  }

  if (unans && cdHint) {
    const silentTxt = (st.consecutiveSilentCount || 0) > 0 ? ` · 连续沉默 ${st.consecutiveSilentCount} 次` : '';
    unans.textContent = `未回复 ${st.unansweredProactiveCount ?? 0} / ${st.maxUnanswered ?? 2}${silentTxt}`;
    if (st.cooldownUntil > now) {
      cdHint.textContent = `冷却中：剩余 ${formatOpRemain(st.cooldownUntil - now)}`;
    } else if (st.lastChatTime > 0) {
      cdHint.textContent = `上次聊天 ${formatOpBjClock(st.lastChatTime)}（已过 ${Math.floor((now - st.lastChatTime) / 60000)} 分钟）`;
    } else {
      cdHint.textContent = '已过冷却期，可正常唤醒';
    }
  }

  const circBadge = document.getElementById('v2OpCircadianBadge');
  const circBar = document.getElementById('v2OpCircadianBar');
  const circHint = document.getElementById('v2OpCircadianHint');
  if (circBadge && circBar && circHint) {
    const circ = st.circadian || {};
    const phase = String(circ.phase || 'awake');
    const wakePct = Math.round((Number(circ.wakeProgress ?? 1) || 0) * 100);
    const drowsyPct = Math.round((Number(circ.drowsiness ?? 0) || 0) * 100);
    if (phase === 'waking') {
      circBadge.className = 'mem-clarity-pill is-fuzzy';
      circBadge.textContent = `🌅 ${circ.label || '刚醒迷糊'} · 清醒 ${wakePct}%`;
      circBar.style.width = `${Math.max(8, Math.min(100, wakePct))}%`;
      circHint.textContent = circ.promptHint || '刚起床正慢慢醒神，字句软糯慢半拍';
    } else if (phase === 'drowsy') {
      circBadge.className = 'mem-clarity-pill is-fuzzy';
      circBadge.textContent = `🌙 ${circ.label || '睡前犯困'} · 困意 ${drowsyPct}%`;
      circBar.style.width = `${Math.max(8, Math.min(100, 100 - drowsyPct))}%`;
      circHint.textContent = circ.promptHint || '夜深泛起困意，精力回落说话轻软简短';
    } else if (phase === 'sleeping') {
      circBadge.className = 'mem-clarity-pill is-trace';
      circBadge.textContent = `💤 ${circ.label || '半梦半醒'}`;
      circBar.style.width = '10%';
      circHint.textContent = circ.promptHint || '正处于休息熟睡状态，被叫醒时迷糊软糯';
    } else {
      circBadge.className = 'mem-clarity-pill is-clear';
      circBadge.textContent = `☀️ ${circ.label || '清醒在线'}`;
      circBar.style.width = '100%';
      circHint.textContent = '白昼清醒常态（唤醒度 100%），不附加多余作息提示词';
    }
  }

  const nextEvBadge = document.getElementById('v2OpNextEventBadge');
  const nextEvSum = document.getElementById('v2OpNextEventSummary');
  const recentEvTrail = document.getElementById('v2OpRecentEventTrail');
  if (nextEvBadge && nextEvSum && recentEvTrail) {
    const ev = st.nextCandidateEvent || null;
    const evIcons = {
      due_promise: '⏰',
      special_day: '🎂',
      busy_guard: '🛡️',
      follow_up: '💬',
      circadian_care: '🍵',
      life_share: '📱',
      memory_echo: '🧶',
      long_absence_miss: '💗',
    };
    if (ev && ev.category) {
      const icon = evIcons[ev.category] || '✨';
      nextEvBadge.className = ev.recommendSilence
        ? 'mem-clarity-pill is-fuzzy'
        : 'mem-clarity-pill is-vivid';
      nextEvBadge.textContent = `${icon} ${ev.label || ev.category}${ev.recommendSilence ? '（建议静默）' : ''}`;
      nextEvSum.textContent = ev.summary || '结合上下文与时间差自动评估主动切口';
    } else {
      nextEvBadge.className = 'mem-clarity-pill is-trace';
      nextEvBadge.textContent = '💬 待配置管理员';
      nextEvSum.textContent = '配置管理员 QQ 后将实时展示下一轮主动关怀事件分类';
    }
    const recentEvs = Array.isArray(st.recentProactiveEvents) ? st.recentProactiveEvents : [];
    if (recentEvs.length > 0) {
      const trailStr = recentEvs
        .slice(-3)
        .map((e) => `${evIcons[e.category] || '·'}${e.label || e.category}`)
        .join(' → ');
      recentEvTrail.textContent = `近期已用切口：${trailStr}（自动降权轮换防套路）`;
    } else {
      recentEvTrail.textContent = '近期已用切口：暂无已发送主动记录（自动防复读轮换）';
    }
  }

  const gateBadge = document.getElementById('v2OpGateBadge');
  const gateSum = document.getElementById('v2OpGateSummary');
  const transHint = document.getElementById('v2OpTransientHint');
  if (gateBadge && gateSum && transHint) {
    const lg = st.localGate || null;
    if (!st.configured) {
      gateBadge.className = 'mem-clarity-pill is-trace';
      gateBadge.textContent = '待配置';
      gateSum.textContent = '配置管理员账号后，忙碌、道别 8h 静默与低精力均在本地 0 Token 短路拦截';
    } else if (lg && lg.allowWake === false) {
      const gateMap = { busy_guard: '忙碌免打扰拦截', bye_quiet: '道别 8h 静默中', low_social_energy: '社交精力休整中' };
      gateBadge.className = 'mem-clarity-pill is-fuzzy';
      gateBadge.textContent = gateMap[lg.gate] || '0-Token 静默拦截';
      gateSum.textContent = lg.reason || '本地门卫已短路拦截本轮唤醒（0 LLM Token 消耗）';
    } else {
      gateBadge.className = 'mem-clarity-pill is-clear';
      gateBadge.textContent = (Number(st.duePromisesCount) || 0) > 0 ? '到期约定优先放行' : '放行就绪 (0 空转)';
      gateSum.textContent = lg?.reason || '当前无忙碌/道别静默阻断，到达排期时间点才会按需唤醒';
    }
    const tsState = st.transientUserState;
    const tsLabel = tsState?.label ? `${tsState.label}（2h 镜像生效中）` : '暂无';
    transHint.textContent = `瞬时状态镜像：${tsLabel} · 到期约定：${Number(st.duePromisesCount) || 0} 项`;
  }

  const recBadge = document.getElementById('v2OpReceptivityBadge');
  const socBar = document.getElementById('v2OpSocialEnergyBar');
  const recHint = document.getElementById('v2OpReceptivityHint');
  if (recBadge && socBar && recHint) {
    const rec = st.receptivity || {};
    const recPct = Math.round((Number(rec.score ?? 0.58) || 0) * 100);
    const mult = Number(rec.intervalMultiplier ?? 1).toFixed(2).replace(/\.00$/, '.0');
    const socPct = Math.round(Math.max(0, Math.min(1, Number(st.socialEnergy ?? 0.88))) * 100);
    const outboxList = Array.isArray(st.thoughtOutbox) ? st.thoughtOutbox : [];
    const pendingThoughts = outboxList.filter((t) => t && (t.state === 'thought' || t.state === 'attempted')).length;
    recBadge.className = recPct >= 50 ? 'mem-clarity-pill is-vivid' : 'mem-clarity-pill is-fuzzy';
    recBadge.textContent = `买账度 ${recPct}% · 间隔 ×${mult}`;
    socBar.style.width = `${Math.max(8, socPct)}%`;
    recHint.textContent = `社交精力 ${socPct}% · 动态未回上限 ${rec.effectiveMaxUnanswered ?? st.maxUnanswered ?? 2} 条 · 念头队列 ${pendingThoughts} 项`;
  }

  const covWarn = document.getElementById('v2OpCoverageWarn');
  if (covWarn) {
    const cov = st.coverage;
    if (cov && !cov.ok) {
      const parts = [];
      if (cov.missingHours?.length) parts.push(`漏配小时：${cov.missingHours.map((h) => `${h}:00`).join('、')}`);
      if (cov.overlapHours?.length) parts.push(`重叠小时：${cov.overlapHours.map((h) => `${h}:00`).join('、')}`);
      covWarn.textContent = `⚠️ 24 小时时段未完整无缝覆盖（${parts.join('；')}）`;
      covWarn.hidden = false;
    } else {
      covWarn.hidden = true;
    }
  }

  if (botNote) {
    botNote.textContent = st.lastBotSlotAdjustNote
      ? `最近 Bot 自动调整：${st.lastBotSlotAdjustNote}`
      : '开启后，Bot 会在聊天中了解你的作息变化时自动微调对应时段权重。';
  }

  if (alarmListEl) {
    const setAlarmHtml = (html) => (typeof patchHtmlIfChanged === 'function' ? patchHtmlIfChanged(alarmListEl, html) : (alarmListEl.innerHTML = html));
    if (!alarms.length) {
      const emptyHtml = typeof renderAppleEmptyState === 'function'
        ? renderAppleEmptyState({ icon: 'clock', title: '暂无进行中的事件闹钟', hint: '私聊约定提醒或互道晚安后自动创建' })
        : '<div class="meta">暂无进行中的事件闹钟</div>';
      setAlarmHtml(emptyHtml);
    } else {
      const tierBadge = (t) => (t === 'high'
        ? '<span class="v2-op-badge is-high">高档</span>'
        : (t === 'mid' ? '<span class="v2-op-badge is-mid">中档</span>' : '<span class="v2-op-badge is-low">低档</span>'));
      setAlarmHtml(alarms.map((a) => {
        const remainText = a.nextFireAt > now ? `${formatOpRemain(a.nextFireAt - now)} 后（${formatOpBjClock(a.nextFireAt)}）` : '即将触发';
        return `<div class="v2-op-alarm-row">`
          + `<div class="v2-op-alarm-main">`
          + `<div class="v2-op-alarm-top">${tierBadge(a.tier)}<strong>${esc(a.title)}</strong><span class="meta">已催 ${a.nagCount || 0}/${a.maxNagCount || 3} 次 · 每 ${a.repeatMin || 20} 分追催</span></div>`
          + `<div class="meta">下次提醒：${remainText}</div>`
          + `</div>`
          + `<button type="button" class="small" data-op-cancel-alarm="${esc(a.id)}">完成/取消</button>`
          + `</div>`;
      }).join(''));
    }
  }

  if (logsEl) {
    const logs = Array.isArray(st.logs) ? st.logs : [];
    logsEl.textContent = logs.length
      ? logs.map((item) => (typeof item === 'string' ? item : item.text)).join('\n')
      : '暂无大白话运行日志（开启开关或点击上方调试按钮后会实时记录）';
  }
}

function hydrateOwnerProactiveForm(sched) {
  if (!sched) return;
  if (typeof window !== 'undefined') window.__opHydratingForm = true;
  try {
  const tierList = document.getElementById('v2OpTierList');
  const slotList = document.getElementById('v2OpSlotList');
  if (tierList) {
    const keys = [
      ['high', '高档'],
      ['mid', '中档'],
      ['low', '低档'],
    ];
    tierList.innerHTML = keys.map(([k, defLabel]) => {
      const t = sched.tiers?.[k] || {};
      const minM = Math.max(1, Math.round((Number(t.minMs) || 60000) / 60000));
      const maxM = Math.max(minM, Math.round((Number(t.maxMs) || minM * 60000) / 60000));
      return `<div class="v2-op-tier-row" data-op-tier="${k}">`
        + `<strong>${esc(t.label || defLabel)}</strong>`
        + `<label class="v2-op-inline-field"><span>最小间隔(分)</span><input type="number" data-tier-field="minMin" min="1" max="720" value="${minM}"></label>`
        + `<label class="v2-op-inline-field"><span>最大间隔(分)</span><input type="number" data-tier-field="maxMin" min="1" max="720" value="${maxM}"></label>`
        + `</div>`;
    }).join('');
  }
  if (slotList) {
    const slots = Array.isArray(sched.slots) ? sched.slots : [];
    slotList.innerHTML = slots.map((s, idx) => {
      const opts = [
        ['sleep', '休眠'],
        ['low', '低档'],
        ['mid', '中档'],
        ['high', '高档'],
      ].map(([v, label]) => `<option value="${v}"${s.tier === v ? ' selected' : ''}>${label}</option>`).join('');
      return `<div class="v2-op-slot-row" data-op-slot="${idx}">`
        + `<label class="v2-op-inline-field"><span>时段 ${idx + 1} 名称</span><input type="text" data-slot-field="name" value="${esc(s.name || '')}"></label>`
        + `<label class="v2-op-inline-field"><span>开始(时)</span><input type="number" data-slot-field="startHour" min="0" max="23" value="${Number(s.startHour) || 0}"></label>`
        + `<label class="v2-op-inline-field"><span>结束(时)</span><input type="number" data-slot-field="endHour" min="0" max="24" value="${Number(s.endHour) || 0}"></label>`
        + `<label class="v2-op-inline-field"><span>权重档位</span><select data-slot-field="tier">${opts}</select></label>`
        + `</div>`;
    }).join('');
  }
  const allowBotEl = document.getElementById('v2OpAllowBotAdjust');
  if (allowBotEl) allowBotEl.checked = sched.allowBotAdjustSlots !== false;
  const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = String(v); };
  setVal('v2OpPreferredPlatform', sched.preferredPlatform || 'last_active');
  setVal('v2OpAlarmLowRepeatMin', sched.alarms?.lowRepeatMin ?? 20);
  setVal('v2OpAlarmMidRepeatMin', sched.alarms?.midRepeatMin ?? 15);
  setVal('v2OpAlarmHighDelayMin', sched.alarms?.highDelayMin ?? 30);
  setVal('v2OpAlarmHighRepeatMin', sched.alarms?.highRepeatMin ?? 10);
  setVal('v2OpAlarmMaxNag', sched.alarms?.maxNagCount ?? 3);
  setVal('v2OpCooldownMin', Math.round((Number(sched.cooldownMs) || 0) / 60000));
  setVal('v2OpSleepAlarmHours', sched.sleepAlarmHours ?? 6);
  setVal('v2OpDaytimeUnlockHours', sched.daytimeUnlockHours ?? 2);
  setVal('v2OpDaytimeUnlockTier', sched.daytimeUnlockTier || 'low');
  setVal('v2OpMaxUnanswered', sched.maxUnanswered ?? 2);
  } finally {
    if (typeof window !== 'undefined') window.__opHydratingForm = false;
  }
}

function collectOwnerProactiveScheduleFromForm() {
  const prev = ownerProactiveLastStatus?.schedule || {};
  const tiers = { ...(prev.tiers || {}), sleep: { label: '休眠', minMs: 0, maxMs: 0 } };
  document.querySelectorAll('#v2OpTierList [data-op-tier]').forEach((row) => {
    const k = row.dataset.opTier;
    const defMin = k === 'high' ? 75 : (k === 'low' ? 180 : 120);
    const minM = Math.max(1, Number(row.querySelector('[data-tier-field="minMin"]')?.value) || defMin);
    const maxM = Math.max(minM, Number(row.querySelector('[data-tier-field="maxMin"]')?.value) || minM);
    tiers[k] = {
      label: prev.tiers?.[k]?.label || (k === 'high' ? '高档' : (k === 'low' ? '低档' : '中档')),
      minMs: Math.round(minM * 60000),
      maxMs: Math.round(maxM * 60000),
    };
  });
  const slots = [];
  document.querySelectorAll('#v2OpSlotList [data-op-slot]').forEach((row) => {
    slots.push({
      name: String(row.querySelector('[data-slot-field="name"]')?.value || '').trim() || '自定义时段',
      startHour: Math.min(23, Math.max(0, Math.round(Number(row.querySelector('[data-slot-field="startHour"]')?.value) || 0))),
      endHour: Math.min(24, Math.max(0, Math.round(Number(row.querySelector('[data-slot-field="endHour"]')?.value) || 0))),
      tier: row.querySelector('[data-slot-field="tier"]')?.value || 'mid',
    });
  });
  return {
    preferredPlatform: document.getElementById('v2OpPreferredPlatform')?.value || prev.preferredPlatform || 'last_active',
    allowBotAdjustSlots: document.getElementById('v2OpAllowBotAdjust')?.checked !== false,
    cooldownMs: Math.max(0, Math.round((Number(document.getElementById('v2OpCooldownMin')?.value) || 0) * 60000)),
    sleepAlarmHours: Math.max(0.5, Number(document.getElementById('v2OpSleepAlarmHours')?.value) || 6),
    daytimeUnlockHours: Math.max(0.5, Number(document.getElementById('v2OpDaytimeUnlockHours')?.value) || 2),
    daytimeUnlockTier: document.getElementById('v2OpDaytimeUnlockTier')?.value || 'low',
    maxUnanswered: Math.max(1, Math.round(Number(document.getElementById('v2OpMaxUnanswered')?.value) || 2)),
    goodnightKeywords: prev.goodnightKeywords,
    alarms: {
      lowRepeatMin: Math.max(1, Math.round(Number(document.getElementById('v2OpAlarmLowRepeatMin')?.value) || 20)),
      midRepeatMin: Math.max(1, Math.round(Number(document.getElementById('v2OpAlarmMidRepeatMin')?.value) || 15)),
      highDelayMin: Math.max(1, Math.round(Number(document.getElementById('v2OpAlarmHighDelayMin')?.value) || 30)),
      highRepeatMin: Math.max(1, Math.round(Number(document.getElementById('v2OpAlarmHighRepeatMin')?.value) || 10)),
      maxNagCount: Math.max(1, Math.round(Number(document.getElementById('v2OpAlarmMaxNag')?.value) || 3)),
    },
    tiers,
    slots,
  };
}

function stopOwnerProactiveTimers() {
  if (ownerProactiveTickTimer) { clearInterval(ownerProactiveTickTimer); ownerProactiveTickTimer = null; }
  if (window.HakimiPollScheduler && typeof window.HakimiPollScheduler.unregister === 'function') {
    window.HakimiPollScheduler.unregister('owner-proactive-status');
  }
  if (ownerProactivePollTimer) { clearInterval(ownerProactivePollTimer); ownerProactivePollTimer = null; }
}

async function fetchOwnerProactiveStatus({ hydrateForm = false, version = ownerProactivePageVersion } = {}) {
  const r = await api(ownerProactiveStatusApi);
  if (version !== ownerProactivePageVersion) return null;
  if (!r?.ok) throw new Error(r?.error || '读取状态失败');
  ownerProactiveLastStatus = r;
  renderOwnerProactiveLiveCards(r);
  if (hydrateForm || !ownerProactiveFormHydrated) {
    hydrateOwnerProactiveForm(r.schedule);
    ownerProactiveFormHydrated = true;
  }
  return r;
}

async function openOwnerProactivePage() {
  const version = ++ownerProactivePageVersion;
  ownerProactiveFormHydrated = false;
  const hub = document.getElementById('v2FeatureHub');
  const gpPage = document.getElementById('v2GroupProactivePage');
  const mcPage = document.getElementById('v2MusicConfigPage');
  const page = document.getElementById('v2OwnerProactivePage');
  if (!hub || !page) return;
  if (gpPage) gpPage.hidden = true;
  if (mcPage) mcPage.hidden = true;
  hub.hidden = true;
  page.hidden = false;
  document.getElementById('v2OwnerProactiveBack')?.focus({ preventScroll: true });
  window.animateSubPanel?.(page);
  stopOwnerProactiveTimers();
  try {
    await fetchOwnerProactiveStatus({ hydrateForm: true, version });
  } catch (err) {
    const hint = document.getElementById('v2OpStatusHint');
    if (hint) hint.textContent = '读取状态失败：' + (err?.message ?? err);
  }
  if (version !== ownerProactivePageVersion) return;
  let __catOwnerProactivePollBusy = false;
  const isOwnerProactiveVisible = () => !document.hidden && !page.hidden && (typeof currentConsolePage === 'undefined' || currentConsolePage === 'social-v2' || currentConsolePage === 'v2');
  ownerProactiveTickTimer = setInterval(() => {
    if (ownerProactiveLastStatus && isOwnerProactiveVisible()) renderOwnerProactiveLiveCards(ownerProactiveLastStatus);
  }, 1000);
  const runOwnerProactivePollTick = () => {
    if (!isOwnerProactiveVisible() || __catOwnerProactivePollBusy) return;
    __catOwnerProactivePollBusy = true;
    return Promise.resolve(fetchOwnerProactiveStatus({ hydrateForm: false, version })).catch(() => {}).finally(() => {
      __catOwnerProactivePollBusy = false;
    });
  };
  if (window.HakimiPollScheduler && typeof window.HakimiPollScheduler.register === 'function') {
    window.HakimiPollScheduler.register('owner-proactive-status', runOwnerProactivePollTick, {
      intervalMs: 5000,
      pages: ['social-v2', 'v2'],
      immediate: false,
    });
  } else {
    ownerProactivePollTimer = setInterval(runOwnerProactivePollTick, 5000);
  }
}

function closeOwnerProactivePage(restoreFocus = true) {
  ++ownerProactivePageVersion;
  stopOwnerProactiveTimers();
  const page = document.getElementById('v2OwnerProactivePage');
  const hub = document.getElementById('v2FeatureHub');
  if (page) page.hidden = true;
  if (hub) hub.hidden = false;
  if (restoreFocus && hub) {
    renderV2FeatureHub();
    window.animateSubPanel?.(hub);
    hub.querySelector('[data-open-proactive-owner]')?.focus({ preventScroll: true });
  }
}

document.getElementById('v2OwnerProactiveBack')?.addEventListener('click', () => closeOwnerProactivePage());
document.getElementById('v2OpRefreshBtn')?.addEventListener('click', async () => {
  try {
    await fetchOwnerProactiveStatus({ hydrateForm: true });
    showConsoleToast('✅ 已刷新作息与闹钟状态');
  } catch (err) {
    showConsoleToast('❌ 刷新失败：' + (err?.message ?? err));
  }
});
document.getElementById('v2OpMasterSwitch')?.addEventListener('change', async (ev) => {
  const input = ev.target;
  if (input.__lgSaving) return;
  const on = input.checked;
  input.__lgSaving = true;
  const swWrap = input.closest('label.v2-switch');
  swWrap?.classList.add('is-toggle-saving');
  try {
    const r = await api('/api/socialV2/config', 'POST', { proactive: { ownerPrivateEnabled: on }, activePreset: '' });
    if (!r?.ok) throw new Error(r?.error || '保存失败');
    const srcEl = document.getElementById('v2ProactiveOwnerPrivate');
    if (srcEl) srcEl.checked = on;
    const resolvedPreset = typeof r?.config?.activePreset === 'string' ? r.config.activePreset : '';
    if (typeof syncV2PresetCards === 'function') syncV2PresetCards(resolvedPreset);
    else markV2ManualPresetState();
    await fetchOwnerProactiveStatus({ hydrateForm: false });
    showConsoleToast(on ? '✅ 已开启管理员私聊主动搭话' : '⏸ 已关闭管理员私聊主动搭话');
  } catch (err) {
    input.checked = !on;
    window.__lgToggleEngine?.syncInput?.(input);
    showConsoleToast('❌ 开关保存失败：' + (err?.message ?? err));
  } finally {
    input.__lgSaving = false;
    swWrap?.classList.remove('is-toggle-saving');
  }
});
document.getElementById('v2OpPreferredPlatform')?.addEventListener('change', async (ev) => {
  const preferredPlatform = ev.target.value || 'last_active';
  try {
    const r = await api('/api/socialV2/config', 'POST', { proactive: { ownerSchedule: { preferredPlatform } } });
    if (!r?.ok) throw new Error(r?.error || '保存失败');
    await fetchOwnerProactiveStatus({ hydrateForm: false });
    showConsoleToast('已更新主动关怀首选平台');
  } catch (err) {
    showConsoleToast('首选平台保存失败：' + (err?.message ?? err));
  }
});
function setOwnerProactiveSubTab(tabName) {
  document.querySelectorAll('#v2OpTabs [data-op-tab]').forEach((b) => {
    const active = b.dataset.opTab === tabName;
    b.classList.toggle('is-active', active);
    b.setAttribute('aria-selected', String(active));
  });
  document.querySelectorAll('#v2OwnerProactivePage [data-op-panel]').forEach((p) => {
    p.hidden = p.dataset.opPanel !== tabName;
  });
  document.getElementById('v2OpTabs')?.__lgSeg?.sync?.();
}

document.getElementById('v2OpTabs')?.addEventListener('click', (ev) => {
  const btn = ev.target?.closest?.('[data-op-tab]');
  if (!btn) return;
  setOwnerProactiveSubTab(btn.dataset.opTab);
});

let __opAutoSaveTimer = null;
async function saveOwnerProactiveScheduleFromUi({ silentToast = false } = {}) {
  const msg1 = document.getElementById('v2OpSaveMsg');
  const msg2 = document.getElementById('v2OpAlarmSaveMsg');
  const pendingTxt = silentToast ? '自动保存中…' : '保存中…';
  if (msg1) msg1.textContent = pendingTxt;
  if (msg2) msg2.textContent = pendingTxt;
  try {
    const ownerSchedule = collectOwnerProactiveScheduleFromForm();
    const r = await api('/api/socialV2/config', 'POST', { proactive: { ownerSchedule } });
    if (!r?.ok) throw new Error(r?.error || '保存失败');
    const st = await fetchOwnerProactiveStatus({ hydrateForm: !silentToast });
    const covWarnTxt = st?.coverage && !st.coverage.ok ? '（注意：24小时时段存在漏配或重叠，请查看上方黄字提示）' : '';
    const doneTxt = `✅ 已自动保存并立即重排${covWarnTxt}`;
    if (msg1) msg1.textContent = doneTxt;
    if (msg2) msg2.textContent = doneTxt;
    if (typeof window !== 'undefined' && window.__lgAppleMotion?.showAutoSaveWhisper) {
      window.__lgAppleMotion.showAutoSaveWhisper('section-social-v2');
    }
    if (!silentToast || covWarnTxt) {
      showConsoleToast(covWarnTxt ? '⚠️ 已保存，但 6 时段存在漏配或重叠' : '✅ 配置已保存并立即生效');
    }
  } catch (err) {
    const errTxt = '❌ 保存失败：' + (err?.message ?? err);
    if (msg1) msg1.textContent = errTxt;
    if (msg2) msg2.textContent = errTxt;
    showConsoleToast(errTxt);
  }
}

document.getElementById('v2OwnerProactivePage')?.addEventListener('change', (ev) => {
  if (typeof window !== 'undefined' && (window.__opHydratingForm || window.__v2HydratingForm)) return;
  const t = ev?.target;
  if (!t || !t.matches || !t.matches('input,select,textarea')) return;
  if (t.id === 'v2OpMasterSwitch' || t.id === 'v2OpPreferredPlatform') return;
  if (__opAutoSaveTimer) clearTimeout(__opAutoSaveTimer);
  __opAutoSaveTimer = setTimeout(() => {
    __opAutoSaveTimer = null;
    void saveOwnerProactiveScheduleFromUi({ silentToast: true });
  }, 360);
});

document.getElementById('v2OpResetDefaultBtn')?.addEventListener('click', async () => {
  if (!(await uiConfirm('确定恢复默认 6 时段作息权重与三档闹钟设置？'))) return;
  try {
    const r = await api(ownerProactiveActionApi, 'POST', { action: 'reset_default_schedule' });
    if (!r?.ok) throw new Error(r?.error || '恢复失败');
    if (r.status) {
      ownerProactiveLastStatus = r.status;
      renderOwnerProactiveLiveCards(r.status);
      hydrateOwnerProactiveForm(r.status.schedule);
    } else {
      await fetchOwnerProactiveStatus({ hydrateForm: true });
    }
    showConsoleToast('✅ 已恢复默认作息与闹钟设置');
  } catch (err) {
    showConsoleToast('❌ 恢复默认失败：' + (err?.message ?? err));
  }
});
document.getElementById('v2OwnerProactivePage')?.addEventListener('click', async (ev) => {
  if (ev.target?.closest?.('[data-op-save]')) {
    void saveOwnerProactiveScheduleFromUi();
    return;
  }
  const cancelBtn = ev.target?.closest?.('[data-op-cancel-alarm]');
  if (cancelBtn) {
    const alarmId = cancelBtn.dataset.opCancelAlarm;
    cancelBtn.disabled = true;
    try {
      const r = await api(ownerProactiveActionApi, 'POST', { action: 'cancel_alarm', alarmId });
      if (!r?.ok) throw new Error(r?.error || '取消失败');
      if (r.status) {
        ownerProactiveLastStatus = r.status;
        renderOwnerProactiveLiveCards(r.status);
      } else {
        await fetchOwnerProactiveStatus({ hydrateForm: false });
      }
      showConsoleToast('✅ 已结束该事件闹钟');
    } catch (err) {
      showConsoleToast('❌ 结束闹钟失败：' + (err?.message ?? err));
    } finally {
      cancelBtn.disabled = false;
    }
    return;
  }
  const btn = ev.target?.closest?.('[data-op-action]');
  if (!btn) return;
  const action = btn.dataset.opAction;
  const msg = document.getElementById('v2OpActionMsg');
  btn.disabled = true;
  if (msg) msg.textContent = '执行中…';
  try {
    const r = await api(ownerProactiveActionApi, 'POST', { action });
    if (!r?.ok) throw new Error(r?.error || r?.reason || '执行失败');
    if (r.status) {
      ownerProactiveLastStatus = r.status;
      renderOwnerProactiveLiveCards(r.status);
    } else {
      await fetchOwnerProactiveStatus({ hydrateForm: false });
    }
    const labels = {
      reschedule: '已重新随机排期',
      run_check_now: r.triggered ? '已唤醒模型自主思考' : `本次未唤醒（${r.reason || '不满足条件'}）`,
      force_trigger: '已强制唤醒模型思考',
      enter_sleep: '已开启休眠并设早安催醒闹钟',
      cancel_sleep: '已取消休眠并恢复 6 时段循环',
      wake_reset: '已重置全部状态并重新排期',
      clear_logs: '已清空运行日志',
    };
    const text = labels[action] || '执行成功';
    if (msg) msg.textContent = '✅ ' + text;
    showConsoleToast('✅ ' + text);
  } catch (err) {
    if (msg) msg.textContent = '❌ ' + (err?.message ?? err);
    showConsoleToast('❌ ' + (err?.message ?? err));
  } finally {
    btn.disabled = false;
  }
});
document.getElementById('v2GroupProactiveList')?.addEventListener('change', (ev) => {
  const input = ev.target.closest('[data-proactive-group]');
  if (!input) return;
  const write = saveProactiveGroup(input);
  proactiveGroupWrites.add(write);
  void write.finally(() => proactiveGroupWrites.delete(write));
});
document.getElementById('v2HubFilters')?.addEventListener('click', (ev) => {
  const btn = ev.target.closest('[data-hub-filter]');
  if (!btn) return;
  v2HubFilter = btn.dataset.hubFilter;
  renderV2FeatureHub({ animate: true });
});
document.getElementById('v2HubSearch')?.addEventListener('input', (ev) => {
  v2HubQuery = String(ev.target.value || '').trim().toLowerCase();
  renderV2FeatureHub();
});
document.getElementById('v2RemindersDetails')?.addEventListener('toggle', function () {
  if (this.open && typeof refreshReminders === 'function') void refreshReminders();
});
// 新人欢迎的模式与模板已移入功能卡片：修改后单独即时保存。
for (const id of ['v2GroupWelcomeMode', 'v2GroupWelcomeTemplate']) {
  document.getElementById(id)?.addEventListener('change', async () => {
    if (typeof window !== 'undefined' && window.__v2HydratingForm) return;
    try {
      const r = await api('/api/socialV2/config', 'POST', {
        groupWelcome: {
          mode: document.getElementById('v2GroupWelcomeMode')?.value === 'ai' ? 'ai' : 'template',
          template: (document.getElementById('v2GroupWelcomeTemplate')?.value || '').trim() || '欢迎 {name} 进群玩呀~',
        },
        activePreset: '',
      });
      if (r?.ok) markV2ManualPresetState();
      showConsoleToast(r?.ok ? '✅ 新人欢迎设置已自动保存' : ('❌ 保存失败：' + (r?.error || '未知错误')));
    } catch (err) {
      showConsoleToast('❌ 保存失败：' + (err?.message ?? err));
    }
  });
}
// 对话合并等待期、独立私聊防抢话等待期与最长等待秒数：边界修正后单独即时保存，卡片框与高级设置框双向联动。
for (const id of ['v2MessageMergeWaitSec', 'v2PrivateMergeWaitCardSec', 'v2PrivateMergeWaitSec', 'v2MessageMergeMaxWaitSec']) {
  document.getElementById(id)?.addEventListener('change', async (ev) => {
    if (typeof window !== 'undefined' && window.__v2HydratingForm) return;
    const waitEl = document.getElementById('v2MessageMergeWaitSec');
    const privCardEl = document.getElementById('v2PrivateMergeWaitCardSec');
    const privAdvEl = document.getElementById('v2PrivateMergeWaitSec');
    const maxEl = document.getElementById('v2MessageMergeMaxWaitSec');
    if (!waitEl || !maxEl) return;
    let waitSec = Number(waitEl.value);
    if (!Number.isFinite(waitSec)) waitSec = 2;
    waitSec = Math.min(30, Math.max(0.5, Math.round(waitSec * 10) / 10));
    const privSrcEl = ev?.target?.id === 'v2PrivateMergeWaitSec' ? privAdvEl : (privCardEl || privAdvEl);
    let privSec = Number(privSrcEl?.value);
    if (!Number.isFinite(privSec) || privSec <= 0) privSec = 0.6;
    privSec = Math.min(30, Math.max(0.2, Math.round(privSec * 10) / 10));
    let maxSec = Number(maxEl.value);
    if (!Number.isFinite(maxSec)) maxSec = 10;
    maxSec = Math.min(60, Math.max(Math.max(waitSec, 1), Math.round(maxSec)));
    waitEl.value = String(waitSec);
    if (privCardEl) privCardEl.value = String(privSec);
    if (privAdvEl) privAdvEl.value = String(privSec);
    maxEl.value = String(maxSec);
    try {
      const r = await api('/api/socialV2/config', 'POST', {
        wake: {
          messageMergeWaitMs: Math.round(waitSec * 1000),
          privateMessageMergeWaitMs: Math.round(privSec * 1000),
          messageMergeMaxWaitMs: Math.round(maxSec * 1000),
        },
        activePreset: '',
      });
      if (r?.ok) markV2ManualPresetState();
      showConsoleToast(r?.ok ? `✅ 合并与防抢话已自动保存（群聊 ${waitSec}s / 私聊 ${privSec}s / 最长 ${maxSec}s）` : ('❌ 保存失败：' + (r?.error || '未知错误')));
    } catch (err) {
      showConsoleToast('❌ 保存失败：' + (err?.message ?? err));
    }
  });
}
// 结束前蹲守观察时长：边界修正后单独即时保存，卡片框与高级设置框双向联动。
for (const id of ['v2PreSleepWaitCardMin', 'v2PreSleepWaitMin']) {
  document.getElementById(id)?.addEventListener('change', async (ev) => {
    if (typeof window !== 'undefined' && window.__v2HydratingForm) return;
    let minVal = Number(ev.target?.value);
    if (!Number.isFinite(minVal) || minVal <= 0) minVal = 5;
    minVal = Math.min(30, Math.max(0.5, Math.round(minVal * 10) / 10));
    syncPreSleepWaitUi(minVal);
    try {
      const r = await api('/api/socialV2/config', 'POST', {
        wake: { preSleepWaitMs: Math.round(minVal * 60000) },
        activePreset: '',
      });
      if (r?.ok) markV2ManualPresetState();
      showConsoleToast(r?.ok ? `✅ 结束前蹲守时长已设为 ${formatPreSleepHintText(minVal)}` : ('❌ 保存失败：' + (r?.error || '未知错误')));
    } catch (err) {
      showConsoleToast('❌ 保存失败：' + (err?.message ?? err));
    }
  });
}
// 高级参数里直接改源开关时，同步刷新功能卡片状态。
document.getElementById('section-social-v2')?.addEventListener('change', (ev) => {
  if (ev.target?.closest?.('#v2FeatureHub, #v2GroupProactivePage, #v2OwnerProactivePage, #v2MusicConfigPage')) return;
  if (ev.target?.type === 'checkbox') renderV2FeatureHub();
});

// 一级 4 标签切换（唤醒与频率 / 功能与工具开关 / 高级行为参数 / 求真与骰娘）
var currentV2MainTab = currentV2MainTab || 'wake';
var __v2FeatureHubDeferTimer = 0;
function setV2MainTab(targetTab, { animate = true } = {}) {
  const validTabs = ['wake', 'features', 'advanced', 'addons'];
  const prevTab = currentV2MainTab || 'wake';
  const nextTab = validTabs.includes(targetTab) ? targetTab : 'wake';
  const onV2Page = typeof currentConsolePage === 'string' && currentConsolePage === 'social-v2';
  const motion = typeof window.resolveTabDirection === 'function'
    ? window.resolveTabDirection(validTabs, prevTab, nextTab)
    : { dir: 1, span: 1, changed: prevTab !== nextTab };
  currentV2MainTab = nextTab;
  if (__v2FeatureHubDeferTimer) {
    clearTimeout(__v2FeatureHubDeferTimer);
    __v2FeatureHubDeferTimer = 0;
  }
  const gpPage = document.getElementById('v2GroupProactivePage');
  if (gpPage && !gpPage.hidden) closeProactiveGroups(false);
  const opPage = document.getElementById('v2OwnerProactivePage');
  if (opPage && !opPage.hidden) closeOwnerProactivePage(false);
  const mcPage = document.getElementById('v2MusicConfigPage');
  if (mcPage && !mcPage.hidden) {
    if (typeof closeMusicConfigPage === 'function') closeMusicConfigPage(false);
    else mcPage.hidden = true;
  }
  document.querySelectorAll('#v2MainTabs [data-v2-main-tab]').forEach((b) => {
    const active = b.dataset.v2MainTab === nextTab;
    b.classList.toggle('is-active', active);
    b.setAttribute('aria-selected', String(active));
  });
  // Read-Before-Write：在下方切换面板 hidden 之前先行读取标签几何信息启动滑块，消除强制同步重排
  document.getElementById('v2MainTabs')?.__lgSeg?.sync();
  const v2Sec = document.getElementById('section-social-v2');
  const addonsNav = document.getElementById('v2AddonsSubTabs');
  const factSec = document.getElementById('section-v2-factcheck');
  const trpgSec = document.getElementById('section-v2-trpg');
  const tabletopSec = document.getElementById('section-v2-tabletop');
  const qzoneSec = document.getElementById('section-v2-qzone');
  const prevPanels = [];
  document.querySelectorAll('#section-social-v2 [data-v2-panel]').forEach((p) => {
    if (!p.hidden) prevPanels.push(p);
  });
  if (factSec && !factSec.hidden) prevPanels.push(factSec);
  if (trpgSec && !trpgSec.hidden) prevPanels.push(trpgSec);
  if (tabletopSec && !tabletopSec.hidden) prevPanels.push(tabletopSec);
  if (qzoneSec && !qzoneSec.hidden) prevPanels.push(qzoneSec);

  let shownPanel = null;
  const showAddons = onV2Page && nextTab === 'addons';
  const activeAddon = typeof currentV2AddonTab === 'string' && currentV2AddonTab ? currentV2AddonTab : 'section-v2-factcheck';
  const shouldAnim = Boolean(animate && onV2Page && motion.changed && typeof window.transitionSubTabPanels === 'function');
  const applyDom = () => {
    if (v2Sec) {
      v2Sec.dataset.activeV2Tab = nextTab;
      v2Sec.classList.toggle('is-addons-only', nextTab === 'addons');
    }
    document.querySelectorAll('#section-social-v2 [data-v2-panel]').forEach((panel) => {
      const match = panel.dataset.v2Panel === nextTab;
      panel.hidden = !match;
      if (match) shownPanel = panel;
    });
    if (addonsNav) {
      addonsNav.hidden = !showAddons;
      if (showAddons) {
        addonsNav.querySelectorAll('[data-v2-addon-tab]').forEach((b) => {
          const on = b.dataset.v2AddonTab === activeAddon;
          b.classList.toggle('is-active', on);
          b.setAttribute('aria-selected', String(on));
        });
        if (!addonsNav.__lgSeg && typeof mountLiquidSegmented === 'function') {
          mountLiquidSegmented(addonsNav, {
            itemSelector: '[data-v2-addon-tab]',
            activeClass: 'is-active',
            onPick: (btn) => { if (btn?.dataset?.v2AddonTab) setV2AddonTab(btn.dataset.v2AddonTab); },
          });
        }
        addonsNav.__lgSeg?.sync?.({ immediate: true });
      }
    }
    if (factSec) factSec.hidden = !(showAddons && activeAddon === 'section-v2-factcheck');
    if (trpgSec) trpgSec.hidden = !(showAddons && activeAddon === 'section-v2-trpg');
    if (tabletopSec) tabletopSec.hidden = !(showAddons && activeAddon === 'section-v2-tabletop');
    if (qzoneSec) qzoneSec.hidden = !(showAddons && activeAddon === 'section-v2-qzone');
    if (nextTab === 'features') {
      const hubBody = document.getElementById('v2HubBody');
      const hasExistingCards = Boolean(hubBody && hubBody.children && hubBody.children.length > 0);
      if (shouldAnim && hasExistingCards) {
        __v2FeatureHubDeferTimer = setTimeout(() => {
          __v2FeatureHubDeferTimer = 0;
          if (currentV2MainTab === 'features') renderV2FeatureHub({ animate: false });
        }, 165);
      } else {
        renderV2FeatureHub({ animate: false });
      }
      requestAnimationFrame(() => {
        document.getElementById('v2HubTabs')?.__lgSeg?.sync?.({ immediate: true });
      });
    }
  };

  if (shouldAnim) {
    window.transitionSubTabPanels({
      prevEls: prevPanels,
      nextEls: () => (showAddons ? [factSec, qzoneSec, trpgSec, tabletopSec].filter(Boolean) : [shownPanel].filter(Boolean)),
      dir: motion.dir,
      span: motion.span,
      hostCard: null,
      animate: true,
      applyVisibility: applyDom,
    });
  } else {
    applyDom();
  }
}

/**
 * 通用液态玻璃分段滑块（Kyant0 LiquidBottomTabs 物理模型）：
 * 二阶弹簧驱动水滴透镜 thumb，支持连续 pressProgress 按压鼓起、动量速度倾斜与指数橡皮筋边界阻尼。
 * @param {HTMLElement} track 分段容器
 * @param {{ itemSelector: string, activeClass: string, onPick: (item: HTMLElement) => void }} opts
 */
function mountLiquidSegmented(track, { itemSelector, activeClass, onPick }) {
  if (!track || track.__lgSeg) return null;
  const thumb = document.createElement('span');
  thumb.className = 'ms-lg-thumb lg-seg-thumb';
  thumb.setAttribute('aria-hidden', 'true');
  track.prepend(thumb);

  const MAX_OVER_PX = 9.5;
  const OVER_TAU_PX = 38.0;
  const st = {
    x: 0, y: 0, w: 0, h: 0,
    tx: 0, ty: 0, tw: 0, th: 0,
    vx: 0, vy: 0, vw: 0, vh: 0,
    pressP: 0, vPress: 0,
    gelX: 0, vGelX: 0, gelY: 0, vGelY: 0,
    skew: 0, vSkew: 0,
    overRatio: 0,
    raf: 0, lastT: 0,
    pressed: false, dragging: false, ready: false,
  };
  const isBypassed = () => {
    if (Boolean(typeof __reducedMotionQuery !== 'undefined' && __reducedMotionQuery && __reducedMotionQuery.matches)) return true;
    const root = document.documentElement;
    if (!root) return false;
    if (root.classList?.contains('spring-reduced-motion')) return true;
    const variant = root.dataset ? root.dataset.themeVariant : root.getAttribute?.('data-theme-variant');
    return typeof variant === 'string' && variant.startsWith('google-');
  };
  const isNoMag = () => {
    const root = document.documentElement;
    return Boolean(root && ((root.dataset && root.dataset.noMagnetic === '1') || root.getAttribute?.('data-no-magnetic') === '1'));
  };
  let cachedItems = null;
  let cachedChildCount = -1;
  const items = (force = false) => {
    const len = track.children ? track.children.length : 0;
    if (force || !cachedItems || len !== cachedChildCount) {
      cachedItems = Array.from(track.querySelectorAll(itemSelector));
      cachedChildCount = track.children ? track.children.length : 0;
    }
    return cachedItems;
  };
  const resolveCapRadius = (hPx) => (
    (track.classList?.contains?.('lg-bottom-dock') || track.id === 'memoryJumpNav' || track.id === 'v2HubTabs' || track.classList?.contains?.('v2-hub-tabs'))
      ? hPx * 0.5
      : (track.classList?.contains?.('v2-main-tabs')
        ? 14
        : (track.classList?.contains?.('sess-filter-tabs')
          ? 11
          : (track.classList?.contains?.('v2-op-tabs') ? 9 : Math.min(16, hPx * 0.5))))
  );

  // v3.5.0-beta.40: 飞行/拖拽途中将 thumb.style.width/height 锁定为恒定基准尺寸，通过 GPU compositor scale 承载变宽插值，实现动画帧内 0 次 DOM Layout Reflow
  let liveBaseW = 0;
  let liveBaseH = 0;
  let lastPaintW = -1;
  let lastPaintH = -1;
  let lastBorderRadius = '';
  let lastThumbTf = '';
  let pendingFollowFn = null;
  let pendingTugDelta = 0;
  let hasPendingTug = false;
  let lastLiveClass = false;
  const lastVars = Object.create(null);
  const setThumbTf = (tf) => {
    if (lastThumbTf === tf) return;
    lastThumbTf = tf;
    thumb.style.transform = tf;
  };
  const setTrackVar = (prop, val) => {
    if (lastVars[prop] === val) return;
    lastVars[prop] = val;
    track.style?.setProperty?.(prop, val);
  };
  const qSegPress = (v) => (v <= 0.004 ? '0' : (v >= 0.985 ? '1' : (Math.round(v * 40) / 40).toFixed(3)));
  const qSegGel = (v) => (v <= 0.003 ? '0' : (Math.round(v * 60) / 60).toFixed(3));
  const qSegChroma = (v) => (v <= 0.01 ? '0' : (Math.round(v * 32) / 32).toFixed(3));
  const qSegSkew = (v) => (Math.abs(v) < 0.12 ? '0deg' : `${(Math.round(v * 4) / 4).toFixed(2)}deg`);

  const paint = (sx, sy, liftY = 0, skewDeg = 0, liveLens = false, liveTextLens = liveLens) => {
    const curW = Math.max(20, st.w);
    const curH = Math.max(20, st.h);
    const curY = st.y + liftY;
    const capRadius = Math.min(resolveCapRadius(curH), curH * 0.5);
    if (!liveLens) {
      liveBaseW = curW;
      liveBaseH = curH;
      if (Math.abs(curW - lastPaintW) >= 0.05) {
        thumb.style.width = `${curW.toFixed(2)}px`;
        lastPaintW = curW;
      }
      if (Math.abs(curH - lastPaintH) >= 0.05) {
        thumb.style.height = `${curH.toFixed(2)}px`;
        lastPaintH = curH;
      }
      if (lastBorderRadius !== '') {
        thumb.style.borderRadius = '';
        lastBorderRadius = '';
      }
      if (Math.abs(skewDeg) < 0.01 && Math.abs(liftY) < 0.01 && Math.abs(sx - 1) < 0.0005 && Math.abs(sy - 1) < 0.0005) {
        setThumbTf(`translate3d(${st.x.toFixed(2)}px, ${st.y.toFixed(2)}px, 0) scale(1, 1)`);
      } else {
        setThumbTf(`translate3d(${st.x.toFixed(2)}px, ${curY.toFixed(2)}px, 0) scale(${sx.toFixed(4)}, ${sy.toFixed(4)}) skewX(${skewDeg.toFixed(2)}deg)`);
      }
    } else {
      if (liveBaseW <= 0) liveBaseW = curW;
      if (liveBaseH <= 0) liveBaseH = curH;
      if (lastPaintW < 0) {
        thumb.style.width = `${liveBaseW.toFixed(2)}px`;
        lastPaintW = liveBaseW;
      }
      if (lastPaintH < 0) {
        thumb.style.height = `${liveBaseH.toFixed(2)}px`;
        lastPaintH = liveBaseH;
      }
      const ratioX = curW / liveBaseW;
      const ratioY = curH / liveBaseH;
      const effSx = sx * ratioX;
      const effSy = sy * ratioY;
      const tx = st.x + (curW - liveBaseW) * 0.5;
      const ty = curY + (curH - liveBaseH) * 0.5;
      if (Math.abs(ratioX - 1) > 0.025 || Math.abs(ratioY - 1) > 0.025) {
        const br = `${(capRadius / Math.max(0.2, ratioX)).toFixed(1)}px / ${(capRadius / Math.max(0.2, ratioY)).toFixed(1)}px`;
        if (lastBorderRadius !== br) {
          thumb.style.borderRadius = br;
          lastBorderRadius = br;
        }
      } else if (lastBorderRadius !== '') {
        thumb.style.borderRadius = '';
        lastBorderRadius = '';
      }
      setThumbTf(`translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${effSx.toFixed(4)}, ${effSy.toFixed(4)}) skewX(${skewDeg.toFixed(2)}deg)`);
    }
    if (typeof window.__lgSyncDropletLens === 'function') {
      const lensOn = Boolean(liveTextLens && !isBypassed());
      window.__lgSyncDropletLens(track, {
        active: lensOn,
        items: lensOn ? items() : null,
        x: st.x,
        y: curY,
        w: curW,
        h: curH,
        filterW: curW,
        filterH: curH,
        sx,
        sy,
        skewDeg,
        radiusPx: capRadius,
      });
    }
  };
  const snap = () => {
    st.x = st.tx; st.y = st.ty; st.w = st.tw; st.h = st.th;
    st.vx = 0; st.vy = 0; st.vw = 0; st.vh = 0;
    st.pressP = 0; st.vPress = 0;
    st.gelX = 0; st.vGelX = 0; st.gelY = 0; st.vGelY = 0;
    st.skew = 0; st.vSkew = 0; st.overRatio = 0;
    hasPendingTug = false;
    lastPaintW = -1; lastPaintH = -1;
    if (lastLiveClass) {
      lastLiveClass = false;
      track.classList?.remove?.('is-droplet-live');
    } else {
      track.classList?.remove?.('is-droplet-live');
    }
    setTrackVar('--seg-press-p', '0');
    setTrackVar('--seg-gel', '0');
    setTrackVar('--seg-skew', '0deg');
    setTrackVar('--seg-chroma', '0');
    paint(1, 1, 0, 0, false, false);
  };

  const step = (now) => {
    if (typeof pendingFollowFn === 'function') {
      const fn = pendingFollowFn;
      pendingFollowFn = null;
      fn();
    }
    if (track.offsetParent === null) { st.raf = 0; return; }
    if (isBypassed()) { lastThumbTf = ''; snap(); st.raf = 0; return; }
    if (hasPendingTug) {
      hasPendingTug = false;
      if (st.dragging && typeof window.applySubTabDragTug === 'function') {
        window.applySubTabDragTug(track, pendingTugDelta, true, false);
      }
    }
    const dt = Math.min(0.032, Math.max(0.001, (now - st.lastT) / 1000 || 0.016));
    st.lastT = now;
    const sub = dt * 0.25;
    // v3.5.0-beta.54: 点选飞行升级为近似临界阻尼弹簧 (k=465, c=37.5, zeta=0.87)，~24 帧干脆落位零尾端回弹拖泥带水
    const k = st.dragging ? 780 : 465;
    const c = st.dragging ? 42 : 37.5;
    const glideSpan = Math.max(28, (st.tw || st.w || 80) * 0.52);
    const glideP = Math.min(0.92, Math.hypot(st.x - st.tx, st.y - st.ty) / glideSpan);
    const tPress = (st.pressed || st.dragging) ? 1 : (glideP > 0.06 ? glideP : 0);
    const noMag = isNoMag();
    // shayann07/liquidglass 非对称成形/消融临界阻尼弹簧 (~110ms form / ~330ms subside, 零 scale-bounce) + 滞后 gelSpring
    for (let i = 0; i < 4; i += 1) {
      st.vx += (-k * (st.x - st.tx) - c * st.vx) * sub; st.x += st.vx * sub;
      st.vy += (-k * (st.y - st.ty) - c * st.vy) * sub; st.y += st.vy * sub;
      st.vw += (-k * (st.w - st.tw) - c * st.vw) * sub; st.w += st.vw * sub;
      st.vh += (-k * (st.h - st.th) - c * st.vh) * sub; st.h += st.vh * sub;
      const kPress = tPress > st.pressP ? 1850 : 210;
      const cPress = tPress > st.pressP ? 86.0 : 29.0;
      st.vPress += (-kPress * (st.pressP - tPress) - cPress * st.vPress) * sub;
      st.pressP += st.vPress * sub;
      const tGelX = noMag ? 0 : Math.min(0.145, Math.abs(st.vx) * 0.000125);
      const tGelY = noMag ? 0 : Math.min(0.095, Math.abs(st.vy) * 0.000095);
      st.vGelX += (-240 * (st.gelX - tGelX) - 31.0 * st.vGelX) * sub;
      st.gelX += st.vGelX * sub;
      st.vGelY += (-240 * (st.gelY - tGelY) - 31.0 * st.vGelY) * sub;
      st.gelY += st.vGelY * sub;
      const tSkew = noMag ? 0 : Math.max(-9.5, Math.min(9.5, -st.vx * 0.0062 - st.overRatio * 4.2));
      st.vSkew += (-340 * (st.skew - tSkew) - 21 * st.vSkew) * sub; st.skew += st.vSkew * sub;
    }
    const spX = Math.abs(st.vx);
    const spY = Math.abs(st.vy);
    const pClamped = Math.max(0, Math.min(1.02, st.pressP));
    const gelXClamped = Math.max(0, Math.min(0.16, st.gelX));
    const gelYClamped = Math.max(0, Math.min(0.11, st.gelY));
    const absOver = Math.min(1, Math.abs(st.overRatio));
    const pressSx = 1 + 0.088 * pClamped + absOver * 0.075;
    const pressSy = 1 + 0.165 * pClamped - absOver * 0.062;
    const velSx = noMag ? 1 : (1 + gelXClamped - gelYClamped * 0.52);
    const velSy = noMag ? 1 : (1 - gelXClamped * 0.56 + gelYClamped);
    const sx = Math.max(0.82, Math.min(1.44, velSx * pressSx));
    const sy = Math.max(0.80, Math.min(1.38, velSy * pressSy));
    const liftY = -1.55 * pClamped;
    const skewDeg = Math.max(-12, Math.min(12, st.skew));
    const segGel = Math.min(0.25, gelXClamped + gelYClamped);
    const segChroma = Math.min(1.45, pClamped * 0.86 + Math.min(0.68, Math.max(spX / 320, gelXClamped * 4.6)));
    const distRem = Math.hypot(st.x - st.tx, st.y - st.ty) + Math.abs(st.w - st.tw) * 0.5;
    const isLive = Boolean(distRem > 0.65 || pClamped > 0.08 || segChroma > 0.08 || segGel > 0.008 || st.pressed || st.dragging);
    const isBottomDock = Boolean(track.classList?.contains?.('lg-bottom-dock'));
    // 点选飞行进入目标 2.2px 着陆区内即提前卸载软件 SVG feDisplacementMap 透镜；底部胶囊 Dock 仅在主动拖拽时启用曲边文字透镜，普通点击走纯 GPU 合成零卡顿
    const liveTextLens = isBottomDock
      ? Boolean(st.dragging)
      : Boolean(st.pressed || st.dragging || distRem > 2.2);
    if (lastLiveClass !== isLive) {
      lastLiveClass = isLive;
      track.classList?.toggle?.('is-droplet-live', isLive);
    }
    setTrackVar('--seg-press-p', qSegPress(pClamped));
    setTrackVar('--seg-gel', qSegGel(segGel));
    setTrackVar('--seg-skew', qSegSkew(skewDeg));
    setTrackVar('--seg-chroma', qSegChroma(segChroma));
    if (spX > 4) setTrackVar('--seg-dir', st.vx >= 0 ? '1' : '-1');
    paint(sx, sy, liftY, skewDeg, isLive, liveTextLens);

    const targetSkewNow = noMag ? 0 : Math.max(-9.5, Math.min(9.5, -st.vx * 0.0062 - st.overRatio * 4.2));
    const settled = Math.abs(st.x - st.tx) < 0.15 && Math.abs(st.y - st.ty) < 0.15
      && Math.abs(st.w - st.tw) < 0.15 && Math.abs(st.h - st.th) < 0.15
      && spX < 0.8 && spY < 0.8
      && Math.abs(st.pressP - tPress) < 0.004 && Math.abs(st.vPress) < 0.025
      && Math.abs(st.gelX) < 0.0025 && Math.abs(st.vGelX) < 0.018
      && Math.abs(st.gelY) < 0.0025 && Math.abs(st.vGelY) < 0.018
      && Math.abs(st.skew - targetSkewNow) < 0.06 && Math.abs(st.vSkew) < 0.16;
    if (settled) {
      if (tPress === 0 && Math.abs(targetSkewNow) < 0.01) {
        snap();
      } else {
        st.x = st.tx; st.y = st.ty; st.w = st.tw; st.h = st.th;
        st.vx = 0; st.vy = 0; st.vw = 0; st.vh = 0;
        st.pressP = tPress; st.vPress = 0;
        st.gelX = 0; st.vGelX = 0; st.gelY = 0; st.vGelY = 0;
        st.skew = targetSkewNow; st.vSkew = 0;
        const stillLive = Boolean(tPress > 0.08 || st.pressed || st.dragging);
        const stillTextLens = isBottomDock ? Boolean(st.dragging) : Boolean(st.pressed || st.dragging);
        lastLiveClass = stillLive;
        track.classList?.toggle?.('is-droplet-live', stillLive);
        setTrackVar('--seg-press-p', qSegPress(tPress));
        setTrackVar('--seg-gel', '0');
        setTrackVar('--seg-skew', qSegSkew(targetSkewNow));
        setTrackVar('--seg-chroma', qSegChroma(tPress * 0.86));
        paint(sx, sy, liftY, targetSkewNow, stillLive, stillTextLens);
      }
      st.raf = 0;
    } else {
      st.raf = requestAnimationFrame(step);
    }
  };
  const wake = () => {
    if (isBypassed()) return;
    if (!st.raf) { st.lastT = performance.now(); st.raf = requestAnimationFrame(step); }
  };

  const sync = ({ immediate = false } = {}) => {
    const active = items(true).find((el) => el.classList.contains(activeClass));
    if (!active || track.offsetParent === null || active.offsetWidth === 0) return;
    st.tx = active.offsetLeft; st.ty = active.offsetTop; st.tw = active.offsetWidth; st.th = active.offsetHeight;
    if (track.classList?.contains('lg-bottom-dock') && (Number(track.scrollWidth) || 0) > (Number(track.clientWidth) || 0) + 6) {
      const cw = Number(track.clientWidth) || 0;
      const curSl = Number(track.scrollLeft) || 0;
      const edgePad = 16;
      if (st.tx < curSl + edgePad || (st.tx + st.tw) > curSl + cw - edgePad) {
        const targetLeft = Math.max(0, Math.round(st.tx + st.tw * 0.5 - cw * 0.5));
        if (Math.abs(curSl - targetLeft) > 4) {
          if (!immediate && !isBypassed() && typeof track.scrollTo === 'function') {
            track.scrollTo({ left: targetLeft, behavior: 'smooth' });
          } else {
            track.scrollLeft = targetLeft;
          }
        }
      }
      window.__lgHorizontalScrollMask?.syncElement?.(track);
    }
    if (immediate || !st.ready || isBypassed()) {
      st.ready = true;
      track.classList.add('has-lg-thumb');
      snap();
      return;
    }
    if (!st.dragging && Math.hypot(st.tx - st.x, st.ty - st.y) > 8) {
      st.vPress = Math.max(st.vPress, 3.5);
    }
    wake();
  };

  if (typeof ResizeObserver === 'function') {
    let lastObsW = -1;
    let lastObsH = -1;
    new ResizeObserver(() => {
      const cw = Number(track.offsetWidth) || 0;
      const ch = Number(track.offsetHeight) || 0;
      if (cw === lastObsW && ch === lastObsH) return;
      lastObsW = cw;
      lastObsH = ch;
      if (st.dragging || st.pressed) return;
      // 飞行途中因下方内容增减触发滚动条显隐微调宽度时，仅更新目标终点，严禁 immediate:true 掐断弹簧动画
      sync({ immediate: !st.raf });
    }).observe(track);
  }

  let suppressClick = false;
  track.addEventListener('click', (ev) => {
    if (suppressClick) { suppressClick = false; ev.stopImmediatePropagation(); ev.preventDefault(); }
  }, true);

  track.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0 || !st.ready) return;
    const list = items(true).filter((el) => !el.disabled);
    if (!list.length) return;
    const clickedItem = ev.target?.closest?.(itemSelector);
    if (clickedItem && clickedItem.disabled) return;
    const startX = ev.clientX;
    const startY = ev.clientY;
    let lastX = ev.clientX;
    let lastY = ev.clientY;
    let lastTs = performance.now();
    let gestureVx = 0;
    let moved = false;
    let nearest = null;

    // 起拖瞬间一次性快照轨道与各标签几何尺寸，240Hz pointermove 全程零 DOM Layout 读取（彻底杜绝强制同步重排掉帧）
    const snapRect = track.getBoundingClientRect();
    const snapScaleX = track.offsetWidth > 0 ? (snapRect.width / track.offsetWidth) : 1;
    const snapScaleY = track.offsetHeight > 0 ? (snapRect.height / track.offsetHeight) : 1;
    const snapScrollLeft = Number(track.scrollLeft) || 0;
    const itemBoxes = list.map((it) => ({
      el: it,
      left: it.offsetLeft,
      top: it.offsetTop,
      width: it.offsetWidth,
      height: it.offsetHeight,
    }));
    const startActiveBox = itemBoxes.find((b) => b.el.classList.contains(activeClass)) || itemBoxes[0];
    const startActiveCenter = startActiveBox ? (startActiveBox.left + startActiveBox.width * 0.5) : 0;

    if (typeof window !== 'undefined') window.__lgSegDragging = true;
    lastThumbTf = '';
    if (!isBypassed()) {
      st.pressed = true;
      st.overRatio = 0;
      track.classList.add('is-pressing');
      wake();
    }

    const follow = (clientX, clientY) => {
      const relX = (clientX - snapRect.left) / (snapScaleX || 1) + snapScrollLeft;
      const relY = (clientY - snapRect.top) / (snapScaleY || 1);
      let rowTop = itemBoxes[0].top;
      let bestDy = Infinity;
      for (const b of itemBoxes) {
        const dy = Math.abs(relY - (b.top + b.height / 2));
        if (dy < bestDy) { bestDy = dy; rowTop = b.top; }
      }
      const row = itemBoxes.filter((b) => Math.abs(b.top - rowTop) <= 10);
      let bestDx = Infinity;
      let minL = Infinity;
      let maxR = -Infinity;
      let nearestBox = row[0] || itemBoxes[0];
      for (const b of row) {
        const dx = Math.abs(relX - (b.left + b.width / 2));
        if (dx < bestDx) { bestDx = dx; nearestBox = b; nearest = b.el; }
        minL = Math.min(minL, b.left);
        maxR = Math.max(maxR, b.left + b.width);
      }
      const w = nearestBox.width;
      const rawLeft = relX - w / 2;
      const maxLeft = Math.max(minL, maxR - w);
      let left = rawLeft;
      if (rawLeft < minL) {
        const excess = minL - rawLeft;
        const over = -MAX_OVER_PX * (1 - Math.exp(-excess / OVER_TAU_PX));
        left = minL + over;
        st.overRatio = over / MAX_OVER_PX;
      } else if (rawLeft > maxLeft) {
        const excess = rawLeft - maxLeft;
        const over = MAX_OVER_PX * (1 - Math.exp(-excess / OVER_TAU_PX));
        left = maxLeft + over;
        st.overRatio = over / MAX_OVER_PX;
      } else {
        st.overRatio = 0;
      }
      st.tx = left;
      st.ty = nearestBox.top;
      st.tw = w;
      st.th = nearestBox.height;
      // 合并高频 240Hz~1000Hz pointermove 面板橡皮筋拖拽位移至 rAF 帧内单次提交
      if (st.dragging && !isBypassed()) {
        pendingTugDelta = (left + w * 0.5) - startActiveCenter;
        hasPendingTug = true;
      }
      if (isBypassed()) snap(); else wake();
    };
    const onMove = (mv) => {
      const nowTs = performance.now();
      const dt = Math.max(0.004, (nowTs - lastTs) / 1000);
      gestureVx = gestureVx * 0.45 + ((mv.clientX - lastX) / dt) * 0.55;
      lastX = mv.clientX;
      lastY = mv.clientY;
      lastTs = nowTs;
      if (!moved && Math.hypot(mv.clientX - startX, mv.clientY - startY) > 4) {
        moved = true;
        st.dragging = true;
        track.classList.add('is-dragging');
        try { track.setPointerCapture(ev.pointerId); } catch {}
      }
      if (moved) {
        if (isBypassed()) {
          pendingFollowFn = null;
          follow(mv.clientX, mv.clientY);
        } else {
          const fx = mv.clientX;
          const fy = mv.clientY;
          pendingFollowFn = () => follow(fx, fy);
          wake();
        }
      }
    };
    const onUp = (upEv) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      if (typeof window !== 'undefined') window.__lgSegDragging = false;
      if (typeof pendingFollowFn === 'function') {
        const fn = pendingFollowFn;
        pendingFollowFn = null;
        fn();
      }
      st.pressed = false;
      st.overRatio = 0;
      track.classList.remove('is-pressing');
      if (!moved) {
        if (!isBypassed()) wake();
        return;
      }
      st.dragging = false;
      hasPendingTug = false;
      track.classList.remove('is-dragging');
      suppressClick = true;
      setTimeout(() => { suppressClick = false; }, 0);
      // Emil apple-design / gestures: 轻拂动量前向投射（88ms 惯性视野）并将释放速度无缝移交着陆弹簧
      const freshVx = (!upEv || upEv.type !== 'pointercancel') && (performance.now() - lastTs) < 90 ? gestureVx : 0;
      if (Math.abs(freshVx) > 140) {
        follow(lastX + freshVx * 0.088, lastY);
        if (!isBypassed() && !isNoMag()) {
          st.vx += Math.max(-1400, Math.min(1400, freshVx * 0.36));
        }
      }
      hasPendingTug = false;
      const willSwitch = Boolean(nearest && !nearest.classList.contains(activeClass));
      if (typeof window.applySubTabDragTug === 'function') {
        window.applySubTabDragTug(track, 0, false, willSwitch);
      }
      if (willSwitch) onPick(nearest);
      sync();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  });

  track.addEventListener('keydown', (ev) => {
    const key = ev.key;
    if (key !== 'ArrowRight' && key !== 'ArrowLeft' && key !== 'Home' && key !== 'End') return;
    const list = items(true).filter((el) => !el.disabled && el.offsetParent !== null);
    if (list.length < 2) return;
    const focusedIdx = list.indexOf(document.activeElement);
    const activeIdx = list.findIndex((el) => el.classList.contains(activeClass));
    const curIdx = focusedIdx >= 0 ? focusedIdx : (activeIdx >= 0 ? activeIdx : 0);
    let nextIdx = curIdx;
    if (key === 'ArrowRight') nextIdx = (curIdx + 1) % list.length;
    else if (key === 'ArrowLeft') nextIdx = (curIdx - 1 + list.length) % list.length;
    else if (key === 'Home') nextIdx = 0;
    else if (key === 'End') nextIdx = list.length - 1;
    const next = list[nextIdx];
    if (!next) return;
    ev.preventDefault();
    next.focus();
    onPick(next);
    sync();
  });

  track.__lgSeg = { sync, _state: st };
  return track.__lgSeg;
}

(function initV2MainTabs() {
  const tabs = document.getElementById('v2MainTabs');
  if (!tabs) return;
  tabs.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-v2-main-tab]');
    if (btn) setV2MainTab(btn.dataset.v2MainTab);
  });
  const seg = mountLiquidSegmented(tabs, {
    itemSelector: '[data-v2-main-tab]',
    activeClass: 'is-active',
    onPick: (btn) => setV2MainTab(btn.dataset.v2MainTab),
  });
  setV2MainTab(currentV2MainTab || 'wake', { animate: false });
  // 页面从隐藏切到可见时由 ResizeObserver 校准；这里补一次首帧定位
  if (seg) requestAnimationFrame(() => seg.sync({ immediate: true }));
})();

(function mountPersonaLiquidTabs() {
  const tabs = document.getElementById('personaMainTabs');
  if (!tabs || tabs.__lgSeg) return;
  const seg = mountLiquidSegmented(tabs, {
    itemSelector: '[data-persona-tab]',
    activeClass: 'is-active',
    onPick: (btn) => {
      if (typeof setPersonaMainTab === 'function') setPersonaMainTab(btn.dataset.personaTab);
    },
  });
  if (seg) requestAnimationFrame(() => seg.sync({ immediate: true }));
})();

(function mountSlangLiquidTabs() {
  const tabs = document.getElementById('slangMainTabs');
  if (!tabs || tabs.__lgSeg) return;
  const seg = mountLiquidSegmented(tabs, {
    itemSelector: '[data-slang-tab]',
    activeClass: 'is-active',
    onPick: (btn) => {
      if (typeof setSlangTab === 'function') setSlangTab(btn.dataset.slangTab);
    },
  });
  if (seg) requestAnimationFrame(() => seg.sync({ immediate: true }));
})();

var pageSubTabState = pageSubTabState || {};
var PAGE_SUBTAB_GROUPS = {
  sessions: {
    navId: 'sessionsJumpNav',
    defaultTab: 'section-sessions',
    tabs: {
      'section-sessions': ['section-whitelist-hub', 'section-sessions'],
      'section-remote-task': ['section-remote-task'],
      'section-join-requests': ['section-join-requests'],
      'section-bot-permissions': ['section-bot-permissions'],
      'section-security': ['section-security'],
      'section-sessions-v2-tools': ['section-sessions-v2-tools'],
      'section-token': ['section-token'],
      'section-generic-channel': ['section-generic-channel'],
    },
  },
  bilibili: {
    navId: 'biliJumpNav',
    defaultTab: 'section-bili-config',
    tabs: {
      'section-bili-config': ['section-bili-auth', 'section-bili-config'],
      'section-bili-roam': ['section-bili-roam'],
      'section-bili-test-dm': ['section-bili-test-dm', 'section-bili-test-video'],
    },
  },
  douyin: {
    navId: 'douyinJumpNav',
    defaultTab: 'section-douyin-now',
    tabs: {
      'section-douyin-now': ['section-douyin-browser', 'section-douyin-now', 'section-douyin-config'],
      'section-douyin-social': ['section-douyin-social'],
      'section-douyin-report': ['section-douyin-report'],
    },
  },
  ncm: {
    navId: 'ncmJumpNav',
    defaultTab: 'section-ncm-stage',
    tabs: {
      'section-ncm-stage': ['section-ncm-stage', 'section-ncm-account', 'section-ncm-room'],
      'section-ncm-config': ['section-ncm-config'],
      'section-ncm-cards': ['section-ncm-cards'],
    },
  },
  memory: {
    navId: 'memoryJumpNav',
    defaultTab: 'section-sqlite-memory',
    tabs: {
      'section-sqlite-memory': ['section-sqlite-memory'],
      'section-shared-memory': ['section-shared-memory'],
      'section-semantic-aux': ['section-semantic-aux'],
    },
  },
  operations: {
    navId: 'opsJumpNav',
    defaultTab: 'section-doctor',
    tabs: {
      'section-doctor': ['section-doctor'],
      'section-test-send': ['section-test-send'],
      'section-maintenance': ['section-maintenance'],
      'section-extensions': ['section-extensions'],
      'section-sidebar-customizer': ['section-sidebar-customizer'],
    },
  },
  access: {
    navId: 'accessJumpNav',
    defaultTab: 'section-remote-task',
    tabs: {
      'section-remote-task': ['section-remote-task'],
      'section-join-requests': ['section-join-requests'],
      'section-bot-permissions': ['section-bot-permissions'],
      'section-security': ['section-security'],
      'section-token': ['section-token'],
      'section-generic-channel': ['section-generic-channel'],
    },
  },
};

function applyPageSubTab(page, targetId, { animate = false } = {}) {
  if (page === 'onboarding') {
    if (targetId && typeof window.setOnboardingSubTab === 'function') {
      window.setOnboardingSubTab(targetId);
    } else if (typeof window.syncOnboardingSectionVisibility === 'function') {
      window.syncOnboardingSectionVisibility();
    }
    return;
  }
  const spec = PAGE_SUBTAB_GROUPS[page];
  if (!spec) return;
  const allIds = Array.from(new Set(Object.values(spec.tabs).flat()));
  const onPage = typeof currentConsolePage === 'string' && currentConsolePage === page;
  const nav = document.getElementById(spec.navId);
  if (!onPage) {
    if (nav) nav.hidden = true;
    for (const id of allIds) {
      const el = document.getElementById(id);
      if (el) el.hidden = true;
    }
    if (page === 'sessions') {
      const saveBar = document.getElementById('wlSaveBar');
      if (saveBar) saveBar.hidden = true;
    }
    return;
  }
  const prevTab = pageSubTabState[page] || spec.defaultTab;
  const activeTab = (targetId && Object.hasOwn(spec.tabs, targetId))
    ? targetId
    : (pageSubTabState[page] && Object.hasOwn(spec.tabs, pageSubTabState[page]) ? pageSubTabState[page] : spec.defaultTab);
  const tabKeys = Object.keys(spec.tabs);
  const motion = typeof window.resolveTabDirection === 'function'
    ? window.resolveTabDirection(tabKeys, prevTab, activeTab)
    : { dir: 1, span: 1, changed: prevTab !== activeTab };
  pageSubTabState[page] = activeTab;
  const visibleSet = new Set(spec.tabs[activeTab] || []);
  if (nav) {
    nav.hidden = false;
    nav.querySelectorAll('[data-jump-target]').forEach((b) => {
      const on = b.dataset.jumpTarget === activeTab;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-selected', String(on));
    });
    nav.__lgSeg?.sync?.();
  }
  const prevShownEls = allIds
    .map((id) => document.getElementById(id))
    .filter((el) => el && !el.hidden && (!el.dataset?.page || el.dataset.page === page));
  const shownEls = [];
  const applyDom = () => {
    for (const id of allIds) {
      const el = document.getElementById(id);
      if (!el || (el.dataset?.page && el.dataset.page !== page)) continue;
      const show = visibleSet.has(id);
      el.hidden = !show;
      if (show) shownEls.push(el);
    }
    if (page === 'sessions') {
      const saveBar = document.getElementById('wlSaveBar');
      if (saveBar) saveBar.hidden = activeTab !== 'section-sessions';
      if (activeTab === 'section-sessions-v2-tools') {
        const det = document.querySelector('#section-sessions-v2-tools details');
        if (det) det.open = true;
      }
    }
  };
  if (animate && motion.changed && typeof window.transitionSubTabPanels === 'function') {
    window.transitionSubTabPanels({
      prevEls: prevShownEls,
      nextEls: () => shownEls,
      dir: motion.dir,
      span: motion.span,
      animate: true,
      applyVisibility: applyDom,
    });
  } else {
    applyDom();
  }
  if (typeof window.syncLiquidBottomDock === 'function') {
    window.syncLiquidBottomDock(typeof currentConsolePage === 'string' ? currentConsolePage : page);
  }
  if (page === 'memory') {
    if (activeTab === 'section-semantic-aux' && typeof loadSemanticAuxPanel === 'function') {
      void loadSemanticAuxPanel();
    } else if (activeTab === 'section-sqlite-memory') {
      requestAnimationFrame(() => {
        document.getElementById('memMainTabs')?.__lgSeg?.sync?.({ immediate: true });
        if (typeof memUiState !== 'undefined' && memUiState.topTab === 'starmap' && typeof loadMemStarmapTab === 'function') {
          const cv = document.getElementById('memStarmapCanvas');
          if (cv && typeof memStarmapState !== 'undefined' && !memStarmapState.nodes.length && !memStarmapState.reqSeq) {
            void loadMemStarmapTab();
          } else if (typeof window.ensureMemStarmapAnimLoop === 'function') {
            drawMemStarmapFrame();
            window.ensureMemStarmapAnimLoop();
          } else if (typeof drawMemStarmapFrame === 'function') {
            drawMemStarmapFrame();
          }
        }
      });
    }
  }
}

window.syncActivePageSubTabs = function (page) {
  if (typeof window.syncOnboardingSectionVisibility === 'function') {
    window.syncOnboardingSectionVisibility();
  }
  if (page && page !== 'onboarding') {
    applyPageSubTab(page, pageSubTabState[page] || '', { animate: false });
  }
};

window.revealSectionInSubTabs = function (page, sectionOrTargetId) {
  if (!page || !sectionOrTargetId) {
    window.syncActivePageSubTabs?.(page);
    return;
  }
  if (page === 'onboarding') {
    const validOb = new Set([
      'section-onboarding-status',
      'section-onboarding-step2',
      'section-onboarding-launcher',
      'section-onboarding-wechat-dual',
      'section-onboarding-checklist',
    ]);
    const obTab = validOb.has(sectionOrTargetId) ? sectionOrTargetId : 'section-onboarding-status';
    if (typeof window.setOnboardingSubTab === 'function') window.setOnboardingSubTab(obTab, { animate: false });
    return;
  }
  if (page === 'social-v2') {
    if (sectionOrTargetId === 'section-v2-factcheck' || sectionOrTargetId === 'section-v2-trpg' || sectionOrTargetId === 'section-v2-tabletop' || sectionOrTargetId === 'section-v2-qzone') {
      currentV2AddonTab = sectionOrTargetId;
      setV2MainTab('addons', { animate: false });
    }
    return;
  }
  const spec = PAGE_SUBTAB_GROUPS[page];
  if (!spec) return;
  let matchedTab = Object.hasOwn(spec.tabs, sectionOrTargetId) ? sectionOrTargetId : '';
  if (!matchedTab) {
    for (const [tabKey, ids] of Object.entries(spec.tabs)) {
      if (ids.includes(sectionOrTargetId)) {
        matchedTab = tabKey;
        break;
      }
    }
  }
  applyPageSubTab(page, matchedTab || spec.defaultTab, { animate: false });
};
window.applyPageSubTab = applyPageSubTab;
window.setV2MainTab = setV2MainTab;

var currentV2AddonTab = currentV2AddonTab || 'section-v2-factcheck';
function setV2AddonTab(targetId, { animate = true } = {}) {
  const valid = ['section-v2-factcheck', 'section-v2-qzone', 'section-v2-trpg', 'section-v2-tabletop'];
  const next = valid.includes(targetId) ? targetId : 'section-v2-factcheck';
  currentV2AddonTab = next;
  const bar = document.getElementById('v2AddonsSubTabs');
  if (bar) {
    bar.querySelectorAll('[data-v2-addon-tab]').forEach((b) => {
      const on = b.dataset.v2AddonTab === next;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-selected', String(on));
    });
    bar.__lgSeg?.sync?.({ immediate: !animate });
  }
  const onAddons = (typeof currentConsolePage === 'string' && currentConsolePage === 'social-v2') && currentV2MainTab === 'addons';
  for (const id of valid) {
    const el = document.getElementById(id);
    if (el) el.hidden = !(onAddons && id === next);
  }
}
window.setV2AddonTab = setV2AddonTab;
document.getElementById('v2AddonsSubTabs')?.addEventListener('click', (ev) => {
  const btn = ev.target?.closest?.('[data-v2-addon-tab]');
  if (!btn) return;
  setV2AddonTab(btn.dataset.v2AddonTab);
});

(function mountPageJumpNavs() {
  document.querySelectorAll('.page-jump-nav').forEach((nav) => {
    if (!nav || nav.__lgSeg) return;
    const page = nav.dataset.page || '';
    const activateJump = (btn, { animate = true } = {}) => {
      const targetId = btn?.dataset?.jumpTarget || '';
      if (!targetId) return;
      if (page === 'onboarding') {
        if (typeof window.setOnboardingSubTab === 'function') window.setOnboardingSubTab(targetId);
        return;
      }
      applyPageSubTab(page, targetId, { animate });
    };
    nav.addEventListener('click', (ev) => {
      const btn = ev.target?.closest?.('[data-jump-target]');
      if (btn) activateJump(btn, { animate: true });
    });
    const seg = mountLiquidSegmented(nav, {
      itemSelector: '[data-jump-target]',
      activeClass: 'is-active',
      onPick: (btn) => activateJump(btn, { animate: true }),
    });
    if (seg) requestAnimationFrame(() => seg.sync({ immediate: true }));
  });
})();

(function mountMemoryLiquidTabs() {
  const tabs = document.getElementById('memMainTabs');
  if (!tabs || tabs.__lgSeg) return;
  const seg = mountLiquidSegmented(tabs, {
    itemSelector: ':scope > [data-mem-top], :scope > [data-mem-more]',
    activeClass: 'is-active',
    onPick: (btn) => {
      if (btn?.dataset?.memMore) {
        if (typeof window.toggleMemMoreMenu === 'function') window.toggleMemMoreMenu(true);
        return;
      }
      if (typeof setMemTopTab === 'function') setMemTopTab(btn.dataset.memTop);
    },
  });
  if (seg) requestAnimationFrame(() => seg.sync({ immediate: true }));
})();

window.mountLiquidSegmented = mountLiquidSegmented;

(function mountOnboardingModeTabs() {
  const tabs = document.getElementById('obModeTabs');
  if (!tabs || tabs.__lgSeg) return;
  const seg = mountLiquidSegmented(tabs, {
    itemSelector: '[data-ob-mode]',
    activeClass: 'is-active',
    onPick: (btn) => {
      if (typeof syncObModeVisibility === 'function') {
        syncObModeVisibility(btn.dataset.obMode, { animate: true });
      }
    },
  });
  if (seg) requestAnimationFrame(() => seg.sync({ immediate: true }));
})();

(function mountDeferredSecondaryLiquidTabs() {
  const liveGroup = document.getElementById('liveViewModeGroup');
  if (liveGroup && !liveGroup.__lgSeg) {
    const seg = mountLiquidSegmented(liveGroup, {
      itemSelector: '[data-live-mode]',
      activeClass: 'is-active',
      onPick: (btn) => {
        if (typeof window.setLiveViewMode === 'function') window.setLiveViewMode(btn.dataset.liveMode);
      },
    });
    if (seg) requestAnimationFrame(() => seg.sync({ immediate: true }));
  }
  const opTabs = document.getElementById('v2OpTabs');
  if (opTabs && !opTabs.__lgSeg) {
    const seg = mountLiquidSegmented(opTabs, {
      itemSelector: '[data-op-tab]',
      activeClass: 'is-active',
      onPick: (btn) => setOwnerProactiveSubTab(btn.dataset.opTab),
    });
    if (seg) requestAnimationFrame(() => seg.sync({ immediate: true }));
  }
  if (typeof window.ensureSessLiquidTabs === 'function') {
    window.ensureSessLiquidTabs();
  }
  document.querySelectorAll('#usageChartControls .lg-tag-seg').forEach((segBar) => {
    if (!segBar || segBar.__lgSeg) return;
    const seg = mountLiquidSegmented(segBar, {
      itemSelector: '.tag',
      activeClass: 'active',
      onPick: (btn) => {
        if (btn && !btn.classList.contains('active')) btn.click();
      },
    });
    if (seg) requestAnimationFrame(() => seg.sync({ immediate: true }));
  });
  const petSizeBar = document.getElementById('petFloatSizeGroup');
  if (petSizeBar && !petSizeBar.__lgSeg) {
    const seg = mountLiquidSegmented(petSizeBar, {
      itemSelector: '[data-pet-size]',
      activeClass: 'is-active',
      onPick: (btn) => {
        if (btn && !btn.classList.contains('is-active')) btn.click();
      },
    });
    if (seg) requestAnimationFrame(() => seg.sync({ immediate: true }));
  }
  const wpKindBar = document.getElementById('wpKindTabs');
  if (wpKindBar && !wpKindBar.__lgSeg) {
    const seg = mountLiquidSegmented(wpKindBar, {
      itemSelector: '[data-wp-kind]',
      activeClass: 'is-active',
      onPick: (btn) => {
        if (btn && !btn.classList.contains('is-active')) btn.click();
      },
    });
    if (seg) requestAnimationFrame(() => seg.sync({ immediate: true }));
  }
})();

document.getElementById('v2StickerSendProb')?.addEventListener('input', function () {
  const n = Number(this.value);
  const clamped = Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 1;
  const slider = document.getElementById('v2StickerProbSlider');
  if (slider) slider.value = String(Math.round(clamped * 100));
  if (typeof syncWakeSliderLabels === 'function') syncWakeSliderLabels();
  if (typeof updateV2PromptOverheadCard === 'function') updateV2PromptOverheadCard();
});

// ── AI 语音条合成 (TTS) 设置与网页一键试听 ─────────────────────────────────
function syncTtsEnginePanels() {
  const engine = document.getElementById('v2TtsEngine')?.value || 'edge';
  const show = (id, on) => { const el = document.getElementById(id); if (el) el.hidden = !on; };
  show('v2TtsEdgePanel', engine === 'edge');
  show('v2TtsDoubaoPanel', engine === 'doubao');
  show('v2TtsGeminiPanel', engine === 'gemini');
  show('v2TtsGoogleCloudPanel', engine === 'googlecloud');
  show('v2TtsBreezePanel', engine === 'breeze');
  show('v2TtsFishPanel', engine === 'fish');
  show('v2TtsOpenaiPanel', engine === 'openai');
  show('v2TtsGptPanel', engine === 'gptsovits');
  const pill = document.getElementById('v2TtsStatusPill');
  if (pill) {
    const enabled = document.getElementById('v2TtsEnabled')?.checked === true;
    const names = { edge: 'Edge-TTS', doubao: '豆包语音', system: '系统语音', gemini: 'Gemini TTS', googlecloud: 'Google Cloud TTS', breeze: 'BreezeBlue 云端语音', fish: 'Fish Audio · Drama 3', openai: 'OpenAI 兼容', gptsovits: 'GPT-SoVITS' };
    pill.textContent = `${enabled ? '🟢 已启用' : '⏸ 未启用'} · ${names[engine] || engine}`;
    pill.className = enabled ? 'pill g' : 'pill';
  }
}

function parseTtsSliderInt(raw, def = 0, min = -50, max = 100) {
  const m = /-?\d+/.exec(String(raw ?? ''));
  if (!m) return def;
  const n = Number(m[0]);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : def;
}

function formatTtsRate(val) {
  const n = parseTtsSliderInt(val, 0, -50, 100);
  return `${n >= 0 ? '+' : ''}${n}%`;
}

function formatTtsPitch(val) {
  const n = parseTtsSliderInt(val, 0, -50, 50);
  return `${n >= 0 ? '+' : ''}${n}Hz`;
}

function syncTtsSliderLabels() {
  const rateEl = document.getElementById('v2TtsRate');
  const rateVal = document.getElementById('v2TtsRateVal');
  if (rateEl) {
    if (rateVal) rateVal.textContent = formatTtsRate(rateEl.value);
    if (typeof setLgSliderPct === 'function') setLgSliderPct(rateEl);
  }
  const pitchEl = document.getElementById('v2TtsPitch');
  const pitchVal = document.getElementById('v2TtsPitchVal');
  if (pitchEl) {
    if (pitchVal) pitchVal.textContent = formatTtsPitch(pitchEl.value);
    if (typeof setLgSliderPct === 'function') setLgSliderPct(pitchEl);
  }
}

let v2TtsRoleVoicesState = {};

function renderTtsRoleBindingsList() {
  const box = document.getElementById('v2TtsRoleBindList');
  if (!box) return;
  const entries = Object.entries(v2TtsRoleVoicesState || {});
  if (entries.length === 0) {
    box.textContent = '当前尚未配置角色专属声线绑定。';
    return;
  }
  box.innerHTML = entries.map(([roleName, item]) => {
    const summary = [
      item.engine ? `引擎:${item.engine}` : '跟随全局引擎',
      item.voice || item.doubaoVoice || item.geminiVoice || item.googlecloudVoice || item.breezeVoiceId || item.fishVoiceId || item.openaiVoice || '',
      item.gptsovitsRefAudio ? `参考音频:${item.gptsovitsRefAudio}` : '',
    ].filter(Boolean).join(' · ');
    return `<span class="pill" style="margin:2px 6px 2px 0;display:inline-flex;align-items:center;gap:6px">🎭 <b>${esc(roleName)}</b>（${esc(summary || '默认参数')}）<button type="button" class="small" data-tts-unbind-role="${esc(roleName)}" style="padding:0 6px;min-height:20px">移除</button></span>`;
  }).join('');
}

function collectTtsConfigFromForm() {
  const readTrim = (id) => document.getElementById(id)?.value?.trim() || '';
  return {
    enabled: document.getElementById('v2TtsEnabled')?.checked === true,
    engine: document.getElementById('v2TtsEngine')?.value || 'edge',
    voice: document.getElementById('v2TtsEdgeVoice')?.value || 'zh-CN-XiaoyiNeural',
    rate: formatTtsRate(document.getElementById('v2TtsRate')?.value),
    pitch: formatTtsPitch(document.getElementById('v2TtsPitch')?.value),
    fallbackToSystem: document.getElementById('v2TtsFallbackSystem')?.checked !== false,
    fallbackToText: document.getElementById('v2TtsFallbackText')?.checked !== false,
    strictRoleVoice: document.getElementById('v2TtsStrictRoleVoice')?.checked === true,
    roleVoices: { ...v2TtsRoleVoicesState },
    doubaoApiKey: readTrim('v2TtsDoubaoKey'),
    doubaoVoice: readTrim('v2TtsDoubaoVoice') || 'zh_female_vv_uranus_bigtts',
    doubaoResourceId: readTrim('v2TtsDoubaoResourceId'),
    doubaoSpeedRatio: Number(document.getElementById('v2TtsDoubaoSpeed')?.value ?? 1) || 1,
    geminiApiKey: readTrim('v2TtsGeminiKey'),
    geminiBaseUrl: readTrim('v2TtsGeminiBaseUrl'),
    geminiModel: readTrim('v2TtsGeminiModel') || 'gemini-3.8-flash-lite-tts',
    geminiVoice: readTrim('v2TtsGeminiVoice') || 'Kore',
    googlecloudApiKey: readTrim('v2TtsGcKey'),
    googlecloudBaseUrl: readTrim('v2TtsGcBaseUrl'),
    googlecloudVoice: readTrim('v2TtsGcVoice') || 'cmn-CN-Wavenet-A',
    googlecloudLanguageCode: readTrim('v2TtsGcLang') || 'cmn-CN',
    googlecloudSpeakingRate: Number(document.getElementById('v2TtsGcRate')?.value ?? 1) || 1,
    googlecloudPitch: Number.isFinite(Number(document.getElementById('v2TtsGcPitch')?.value)) ? Number(document.getElementById('v2TtsGcPitch').value) : 0,
    googlecloudVolumeGainDb: Number.isFinite(Number(document.getElementById('v2TtsGcVolumeGain')?.value)) ? Number(document.getElementById('v2TtsGcVolumeGain').value) : 0,
    googlecloudEffectsProfile: document.getElementById('v2TtsGcEffectsProfile')?.value || '',
    breezeApiKey: readTrim('v2TtsBreezeApiKey'),
    breezeBaseUrl: readTrim('v2TtsBreezeBaseUrl'),
    breezeVoiceId: readTrim('v2TtsBreezeVoiceId'),
    breezeModelId: readTrim('v2TtsBreezeModelId') || 'breeze-tts-2',
    breezeOutputFormat: document.getElementById('v2TtsBreezeOutputFormat')?.value === 'wav' ? 'wav' : 'mp3',
    breezeInstructions: readTrim('v2TtsBreezeInstructions'),
    breezeGuidanceScale: Number.isFinite(Number(document.getElementById('v2TtsBreezeGuidanceScale')?.value)) ? Number(document.getElementById('v2TtsBreezeGuidanceScale').value) : 1,
    breezeSpeakerBoost: document.getElementById('v2TtsBreezeSpeakerBoost')?.checked !== false,
    fishApiKey: readTrim('v2TtsFishKey'),
    fishVoiceId: readTrim('v2TtsFishVoice'),
    fishInstructions: readTrim('v2TtsFishInstructions'),
    openaiBaseUrl: readTrim('v2TtsOpenaiBaseUrl'),
    openaiApiKey: readTrim('v2TtsOpenaiKey'),
    openaiModel: readTrim('v2TtsOpenaiModel') || 'tts-1',
    openaiVoice: readTrim('v2TtsOpenaiVoice') || 'alloy',
    gptsovitsUrl: readTrim('v2TtsGptUrl') || 'http://127.0.0.1:9880/tts',
    gptsovitsRefAudio: readTrim('v2TtsGptRefAudio'),
    gptsovitsPromptText: readTrim('v2TtsGptPromptText'),
    gptsovitsSplitMethod: document.getElementById('v2TtsGptSplitMethod')?.value || 'cut0',
  };
}

function fillTtsConfigForm(cfg) {
  if (!cfg || typeof cfg !== 'object') return;
  const setVal = (id, v) => { const el = document.getElementById(id); if (el && v !== undefined) el.value = String(v); };
  const setChk = (id, v) => { const el = document.getElementById(id); if (el) el.checked = Boolean(v); };
  setChk('v2TtsEnabled', cfg.enabled === true);
  setVal('v2TtsEngine', cfg.engine || 'edge');
  setVal('v2TtsEdgeVoice', cfg.voice || 'zh-CN-XiaoyiNeural');
  setVal('v2TtsRate', parseTtsSliderInt(cfg.rate, 0, -50, 100));
  setVal('v2TtsPitch', parseTtsSliderInt(cfg.pitch, 0, -50, 50));
  syncTtsSliderLabels();
  setChk('v2TtsFallbackSystem', cfg.fallbackToSystem !== false);
  setChk('v2TtsFallbackText', cfg.fallbackToText !== false);
  setVal('v2TtsDoubaoVoice', cfg.doubaoVoice || 'zh_female_vv_uranus_bigtts');
  const dbPreset = document.getElementById('v2TtsDoubaoVoicePreset');
  if (dbPreset) {
    const matched = Array.from(dbPreset.options).some((o) => o.value === cfg.doubaoVoice);
    if (matched) dbPreset.value = cfg.doubaoVoice;
  }
  setVal('v2TtsDoubaoResourceId', cfg.doubaoResourceId || '');
  setVal('v2TtsDoubaoSpeed', cfg.doubaoSpeedRatio ?? 1);
  const dbKeyEl = document.getElementById('v2TtsDoubaoKey');
  if (dbKeyEl) dbKeyEl.placeholder = cfg.hasDoubaoApiKey ? '已保存 Key（留空保持不变）' : '语音技术 → 设置 → API Key（与方舟 Key 不通用）';
  setVal('v2TtsGeminiBaseUrl', cfg.geminiBaseUrl || '');
  const gmSel = document.getElementById('v2TtsGeminiModel');
  const targetGm = cfg.geminiModel || 'gemini-3.8-flash-lite-tts';
  if (gmSel) {
    if (!Array.from(gmSel.options).some((o) => o.value === targetGm)) {
      const opt = document.createElement('option');
      opt.value = targetGm;
      opt.textContent = targetGm;
      gmSel.appendChild(opt);
    }
    gmSel.value = targetGm;
  }
  const targetGv = cfg.geminiVoice || 'Kore';
  setVal('v2TtsGeminiVoice', targetGv);
  const gvPreset = document.getElementById('v2TtsGeminiVoicePreset');
  if (gvPreset) {
    const matched = Array.from(gvPreset.options).some((o) => o.value === targetGv);
    if (matched) gvPreset.value = targetGv;
  }
  const gk = document.getElementById('v2TtsGeminiKey');
  if (gk) gk.placeholder = cfg.hasGeminiApiKey ? '已保存 Key（留空保持不变）' : '输入 Gemini API Key';
  setVal('v2TtsGcBaseUrl', cfg.googlecloudBaseUrl || '');
  const targetGcVoice = cfg.googlecloudVoice || 'cmn-CN-Wavenet-A';
  setVal('v2TtsGcVoice', targetGcVoice);
  setVal('v2TtsGcLang', cfg.googlecloudLanguageCode || 'cmn-CN');
  const gcPreset = document.getElementById('v2TtsGcVoicePreset');
  if (gcPreset) {
    const matched = Array.from(gcPreset.options).some((o) => o.value === targetGcVoice);
    if (matched) gcPreset.value = targetGcVoice;
  }
  setVal('v2TtsGcRate', cfg.googlecloudSpeakingRate ?? 1);
  setVal('v2TtsGcPitch', cfg.googlecloudPitch ?? 0);
  setVal('v2TtsGcVolumeGain', cfg.googlecloudVolumeGainDb ?? 0);
  setVal('v2TtsGcEffectsProfile', cfg.googlecloudEffectsProfile || '');
  const gcKeyEl = document.getElementById('v2TtsGcKey');
  if (gcKeyEl) gcKeyEl.placeholder = cfg.hasGooglecloudApiKey ? '已保存 Key（留空保持不变）' : '输入 Google Cloud Text-to-Speech API Key';
  setVal('v2TtsBreezeBaseUrl', cfg.breezeBaseUrl || '');
  setVal('v2TtsBreezeVoiceId', cfg.breezeVoiceId || '');
  setVal('v2TtsBreezeModelId', cfg.breezeModelId || 'breeze-tts-2');
  setVal('v2TtsBreezeOutputFormat', cfg.breezeOutputFormat === 'wav' ? 'wav' : 'mp3');
  setVal('v2TtsBreezeGuidanceScale', cfg.breezeGuidanceScale ?? 1);
  setChk('v2TtsBreezeSpeakerBoost', cfg.breezeSpeakerBoost !== false);
  setVal('v2TtsBreezeInstructions', cfg.breezeInstructions || '');
  const brzKeyEl = document.getElementById('v2TtsBreezeApiKey');
  if (brzKeyEl) brzKeyEl.placeholder = cfg.hasBreezeApiKey ? '已保存 Key（留空保持不变）' : '输入 brz_...（留空保持已存 Key）';
  setVal('v2TtsFishVoice', cfg.fishVoiceId || '');
  setVal('v2TtsFishInstructions', cfg.fishInstructions || '');
  const fishKeyEl = document.getElementById('v2TtsFishKey');
  if (fishKeyEl) fishKeyEl.placeholder = cfg.hasFishApiKey ? '已保存 Key（留空保持不变）' : '输入 Fish Audio Bearer API Key（留空保持已存 Key）';
  setVal('v2TtsOpenaiBaseUrl', cfg.openaiBaseUrl || '');
  setVal('v2TtsOpenaiModel', cfg.openaiModel || 'tts-1');
  setVal('v2TtsOpenaiVoice', cfg.openaiVoice || 'alloy');
  const okEl = document.getElementById('v2TtsOpenaiKey');
  if (okEl) okEl.placeholder = cfg.hasOpenaiApiKey ? '已保存 Key（留空保持不变）' : '输入 Bearer Key';
  setVal('v2TtsGptUrl', cfg.gptsovitsUrl || 'http://127.0.0.1:9880/tts');
  setVal('v2TtsGptRefAudio', cfg.gptsovitsRefAudio || '');
  setVal('v2TtsGptPromptText', cfg.gptsovitsPromptText || '');
  setVal('v2TtsGptSplitMethod', cfg.gptsovitsSplitMethod || 'cut0');
  setChk('v2TtsStrictRoleVoice', cfg.strictRoleVoice === true);
  v2TtsRoleVoicesState = (cfg.roleVoices && typeof cfg.roleVoices === 'object' && !Array.isArray(cfg.roleVoices))
    ? JSON.parse(JSON.stringify(cfg.roleVoices))
    : {};
  renderTtsRoleBindingsList();
  syncTtsEnginePanels();
}

async function loadTtsConfig() {
  try {
    const r = await api('/api/voice/tts/config');
    if (r?.ok && r.config) fillTtsConfigForm(r.config);
  } catch {}
}

document.getElementById('v2TtsEnabled')?.addEventListener('change', syncTtsEnginePanels);
document.getElementById('v2TtsEngine')?.addEventListener('change', syncTtsEnginePanels);
document.getElementById('v2TtsRate')?.addEventListener('input', syncTtsSliderLabels);
document.getElementById('v2TtsPitch')?.addEventListener('input', syncTtsSliderLabels);
if (typeof upgradeLgGlassSliders === 'function') upgradeLgGlassSliders();
syncTtsSliderLabels();
document.getElementById('v2TtsDoubaoVoicePreset')?.addEventListener('change', function () {
  const input = document.getElementById('v2TtsDoubaoVoice');
  if (input && this.value) input.value = this.value;
});
document.getElementById('v2TtsGeminiVoicePreset')?.addEventListener('change', function () {
  const input = document.getElementById('v2TtsGeminiVoice');
  if (input && this.value) input.value = this.value;
});
document.getElementById('v2TtsGcVoicePreset')?.addEventListener('change', function () {
  const voiceEl = document.getElementById('v2TtsGcVoice');
  const langEl = document.getElementById('v2TtsGcLang');
  if (voiceEl && this.value) voiceEl.value = this.value;
  const opt = this.options?.[this.selectedIndex];
  const lang = opt?.dataset?.lang || /^([a-z]{2,3}-[A-Z]{2})(?:-|$)/.exec(this.value || '')?.[1];
  if (langEl && lang) langEl.value = lang;
});

document.getElementById('v2TtsRoleBindAddBtn')?.addEventListener('click', () => {
  const roleName = document.getElementById('v2TtsRoleBindName')?.value?.trim() || '';
  const msgEl = document.getElementById('v2TtsMsg');
  if (!roleName) {
    if (msgEl) { msgEl.textContent = '⚠️ 请先输入要绑定的角色卡名称'; msgEl.className = 'meta err'; }
    return;
  }
  const eng = document.getElementById('v2TtsRoleBindEngine')?.value?.trim() || '';
  const voiceId = document.getElementById('v2TtsRoleBindVoice')?.value?.trim() || '';
  const gptRef = document.getElementById('v2TtsRoleBindGptRef')?.value?.trim() || '';
  const gptPrompt = document.getElementById('v2TtsRoleBindGptPrompt')?.value?.trim() || '';
  const entry = {};
  if (eng) entry.engine = eng;
  if (voiceId) {
    const targetEng = eng || (document.getElementById('v2TtsEngine')?.value || 'edge');
    if (targetEng === 'doubao') entry.doubaoVoice = voiceId;
    else if (targetEng === 'gemini') entry.geminiVoice = voiceId;
    else if (targetEng === 'googlecloud') entry.googlecloudVoice = voiceId;
    else if (targetEng === 'breeze') entry.breezeVoiceId = voiceId;
    else if (targetEng === 'fish') entry.fishVoiceId = voiceId;
    else if (targetEng === 'openai') entry.openaiVoice = voiceId;
    else entry.voice = voiceId;
  }
  if (gptRef) entry.gptsovitsRefAudio = gptRef;
  if (gptPrompt) entry.gptsovitsPromptText = gptPrompt;
  if (Object.keys(entry).length === 0) {
    if (msgEl) { msgEl.textContent = '⚠️ 请至少选择专属引擎、音色 ID 或参考音频中的一项'; msgEl.className = 'meta err'; }
    return;
  }
  v2TtsRoleVoicesState[roleName] = entry;
  renderTtsRoleBindingsList();
  if (msgEl) { msgEl.textContent = `🎭 已暂存角色「${roleName}」专属声线，点击「保存语音设置」后正式生效`; msgEl.className = 'meta ok'; }
});

document.getElementById('v2TtsRoleBindList')?.addEventListener('click', (ev) => {
  const btn = ev.target.closest('[data-tts-unbind-role]');
  if (!btn) return;
  const roleName = btn.getAttribute('data-tts-unbind-role');
  if (roleName && Object.prototype.hasOwnProperty.call(v2TtsRoleVoicesState, roleName)) {
    delete v2TtsRoleVoicesState[roleName];
    renderTtsRoleBindingsList();
  }
});

document.getElementById('v2TtsPreviewBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  const orig = this.textContent;
  this.textContent = '⏳ 合成试听中…';
  const msgEl = document.getElementById('v2TtsMsg');
  const audioEl = document.getElementById('v2TtsPreviewAudio');
  if (msgEl) { msgEl.textContent = '⏳ 正在合成试听音频…'; msgEl.className = 'meta'; }
  try {
    const text = document.getElementById('v2TtsPreviewText')?.value?.trim() || '主人好呀，这是一条测试语音，听起来自然吗？';
    const previewRoleName = document.getElementById('v2TtsRoleBindName')?.value?.trim() || '';
    const r = await api('/api/voice/tts/preview', 'POST', {
      text,
      roleName: previewRoleName,
      config: collectTtsConfigFromForm(),
    });
    if (r?.ok && r.audioBase64) {
      if (audioEl) {
        audioEl.src = `data:${r.mimeType || 'audio/mpeg'};base64,${r.audioBase64}`;
        audioEl.hidden = false;
        audioEl.play?.().catch(() => {});
      }
      const kb = Math.max(1, Math.round((r.bytes || 0) / 1024));
      const roleTag = r.hasRoleBinding ? ` · 角色声线:${r.roleName}` : '';
      if (msgEl) { msgEl.textContent = `✅ 试听就绪（引擎：${r.engineUsed}${roleTag} · ${kb} KB）`; msgEl.className = 'meta ok'; }
    } else {
      if (msgEl) { msgEl.textContent = '❌ ' + (r?.error || '试听失败'); msgEl.className = 'meta err'; }
    }
  } catch (err) {
    if (msgEl) { msgEl.textContent = '❌ ' + (err?.message ?? err); msgEl.className = 'meta err'; }
  } finally {
    this.disabled = false;
    this.textContent = orig;
  }
});

document.getElementById('v2TtsSaveBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  const msgEl = document.getElementById('v2TtsMsg');
  try {
    const r = await api('/api/voice/tts/config', 'POST', { config: collectTtsConfigFromForm() });
    if (r?.ok && r.config) {
      for (const kid of ['v2TtsDoubaoKey', 'v2TtsGeminiKey', 'v2TtsGcKey', 'v2TtsBreezeApiKey', 'v2TtsFishKey', 'v2TtsOpenaiKey']) {
        const kel = document.getElementById(kid);
        if (kel) kel.value = '';
      }
      fillTtsConfigForm(r.config);
      if (typeof renderV2FeatureHub === 'function') renderV2FeatureHub();
      if (msgEl) { msgEl.textContent = '✅ 语音合成设置已保存并热生效'; msgEl.className = 'meta ok'; }
      showConsoleToast('✅ 语音合成设置已保存');
    } else {
      if (msgEl) { msgEl.textContent = '❌ ' + (r?.error || '保存失败'); msgEl.className = 'meta err'; }
    }
  } catch (err) {
    if (msgEl) { msgEl.textContent = '❌ ' + (err?.message ?? err); msgEl.className = 'meta err'; }
  } finally {
    this.disabled = false;
  }
});

syncTtsEnginePanels();
void loadTtsConfig();

// ── 一键回复速度档位（⚡ 极速秒回 / 💬 轻快自然 / 🐢 拟真慢打）──────────────────
const V2_REPLY_SPEED_PRESETS = {
  instant: {
    label: '⚡ 极速秒回',
    summary: '私聊合并 0.5s / 群聊 0.8s · 条间 0.35~0.75s · 0 长停顿 · 首条即返',
    wake: { messageMergeWaitMs: 800, privateMessageMergeWaitMs: 500 },
    send: {
      burstIntervalMinMs: 350,
      burstIntervalMaxMs: 750,
      longGapProbability: 0,
      gapBaseMs: 300,
      gapPerCharMs: 10,
      stickerGapMs: 200,
      fastReturnAfterFirst: true,
    },
  },
  snappy: {
    label: '💬 轻快自然',
    summary: '私聊合并 0.6s / 群聊 1.2s · 条间 0.4~0.9s · 0 长停顿 · 首条即返',
    wake: { messageMergeWaitMs: 1200, privateMessageMergeWaitMs: 600 },
    send: {
      burstIntervalMinMs: 400,
      burstIntervalMaxMs: 900,
      longGapProbability: 0,
      gapBaseMs: 380,
      gapPerCharMs: 12,
      stickerGapMs: 240,
      fastReturnAfterFirst: true,
    },
  },
  realistic: {
    label: '🐢 拟真慢打',
    summary: '合并 2.0s · 条间 1.0~2.8s · 15% 长停顿 · 全发完返回',
    wake: { messageMergeWaitMs: 2000, privateMessageMergeWaitMs: 1500 },
    send: {
      burstIntervalMinMs: 1000,
      burstIntervalMaxMs: 2800,
      longGapProbability: 0.15,
      gapBaseMs: 800,
      gapPerCharMs: 20,
      stickerGapMs: 800,
      fastReturnAfterFirst: false,
    },
  },
};

function ensureV2SpeedPillsSegmented() {
  const bar = document.getElementById('v2SpeedPills');
  if (!bar) return null;
  if (!bar.__lgSeg && typeof mountLiquidSegmented === 'function') {
    mountLiquidSegmented(bar, {
      itemSelector: '[data-v2-speed-preset]',
      activeClass: 'is-active',
      onPick: (btn) => {
        if (btn && !btn.classList.contains('is-active')) btn.click();
      },
    });
  }
  return bar;
}

function syncV2ReplySpeedPills(wakeCfg = {}, sendCfg = {}) {
  const longProb = Number(sendCfg.longGapProbability ?? 0);
  const maxGap = Number(sendCfg.burstIntervalMaxMs ?? 750);
  const mergeWait = Number(wakeCfg.messageMergeWaitMs ?? 2000);
  let activeKey = '';
  if (longProb <= 0.01 && maxGap <= 780 && mergeWait <= 900) activeKey = 'instant';
  else if (longProb <= 0.01 && maxGap <= 1000) activeKey = 'snappy';
  else if (longProb >= 0.1 || maxGap >= 2000) activeKey = 'realistic';
  document.querySelectorAll('[data-v2-speed-preset]').forEach((btn) => {
    const on = btn.dataset.v2SpeedPreset === activeKey;
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-selected', String(on));
    btn.setAttribute('aria-pressed', String(on));
  });
  const noteEl = document.getElementById('v2ReplySpeedNote');
  if (noteEl && activeKey && V2_REPLY_SPEED_PRESETS[activeKey]) {
    noteEl.textContent = `当前生效：${V2_REPLY_SPEED_PRESETS[activeKey].summary}`;
  }
  const segBar = ensureV2SpeedPillsSegmented();
  if (segBar?.__lgSeg) {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => segBar.__lgSeg?.sync?.({ immediate: false }));
    } else {
      segBar.__lgSeg.sync({ immediate: false });
    }
  }
}

let v2SpeedPresetApplying = false;
ensureV2SpeedPillsSegmented();
document.getElementById('v2ReplySpeedBar')?.addEventListener('click', async (ev) => {
  const btn = ev.target?.closest?.('[data-v2-speed-preset]');
  if (!btn || v2SpeedPresetApplying) return;
  const speedKey = btn.dataset.v2SpeedPreset;
  const preset = V2_REPLY_SPEED_PRESETS[speedKey];
  if (!preset) return;
  v2SpeedPresetApplying = true;
  document.querySelectorAll('[data-v2-speed-preset]').forEach((el) => {
    const on = el === btn;
    el.classList.toggle('is-active', on);
    el.setAttribute('aria-selected', String(on));
    el.setAttribute('aria-pressed', String(on));
  });
  ensureV2SpeedPillsSegmented()?.__lgSeg?.sync?.();
  const noteEl = document.getElementById('v2ReplySpeedNote');
  if (noteEl) noteEl.textContent = `当前生效：${preset.summary}`;
  try {
    const r = await api('/api/socialV2/config', 'POST', {
      wake: preset.wake,
      send: preset.send,
    });
    if (!r?.ok) throw new Error(r?.error || '保存失败');
    await loadV2Config({ preserveFocused: true });
    showConsoleToast(`✅ 已切换至「${preset.label}」：${preset.summary}`);
  } catch (err) {
    await loadV2Config({ preserveFocused: true });
    showConsoleToast('❌ 切换速度档位失败：' + (err?.message ?? err));
  } finally {
    v2SpeedPresetApplying = false;
  }
});
