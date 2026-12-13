// ── 发言模式（reserved2）配置 ─────────────────────────────────────────
if (typeof window !== 'undefined') {
  window.__v2UnifiedAutoSaveActive = true;
}
let v2MeasuredInitTokens = null;
let v2CustomPresetCache = null;
let v2CustomPresetsCache = [];
let v2ConfigLoadedOnce = false;
let v2LastActiveCustomPresetId = '';
let v2AutoSaveInFlight = false;
let v2AutoSaveFailed = false;

function formatCustomPresetSavedAt(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n);
  const pad = (x) => String(x).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function summarizeV2CustomPreset(preset) {
  const cpV2 = preset?.socialV2 || {};
  const cpW = cpV2.wake || {};
  const cpPa = cpV2.proactive || {};
  const cpSlang = preset?.slang || {};
  const probPct = Math.round(Number(cpW.recommendedProbability ?? 0.05) * 100);
  const hourCap = Number(cpW.maxWakePerHour ?? 12);
  const paText = cpPa.enabled === true ? `冒泡${Math.round(Number(cpPa.probability ?? 0.2) * 100)}%` : '冒泡关';
  const waitText = cpW.preSleepWaitEnabled === true ? '蹲守开' : '蹲守关';
  const slangText = cpSlang.autoExtract === true || cpSlang.autoResearch === true ? '黑话开' : '黑话关';
  const savedTime = formatCustomPresetSavedAt(preset?.savedAt);
  return {
    hourCap,
    shortDesc: `${probPct}% 接话 · ${paText} · ${slangText}`,
    fullDetail: `${probPct}% 随机接话、${paText}、${waitText}、${slangText}（每小时最多 ${hourCap} 次${savedTime ? `，保存于 ${savedTime}` : ''}）。`,
  };
}

function renderV2CustomPresetsList(customPresets, fallbackSinglePreset = null) {
  const list = [];
  if (Array.isArray(customPresets)) {
    for (let i = 0; i < customPresets.length; i += 1) {
      const item = customPresets[i];
      if (!item || typeof item !== 'object' || !item.socialV2) continue;
      list.push({
        ...item,
        id: String(item.id || `preset_${i + 1}`),
        name: String(item.name || (item.id === 'default' ? '自定义' : `预设 ${list.length + 1}`)),
      });
    }
  }
  if (list.length === 0 && fallbackSinglePreset && typeof fallbackSinglePreset === 'object' && fallbackSinglePreset.socialV2) {
    list.push({
      ...fallbackSinglePreset,
      id: String(fallbackSinglePreset.id || 'default'),
      name: String(fallbackSinglePreset.name || '自定义'),
    });
  }
  v2CustomPresetsCache = list;
  v2CustomPresetCache = list[0] || null;

  const listContainer = document.getElementById('v2CustomPresetsList');
  const cardEl = document.getElementById('v2CustomPresetCard');
  const badgeEl = document.getElementById('v2CustomPresetBadge');
  const descEl = document.getElementById('v2CustomPresetDesc');
  const capEl = document.getElementById('v2CustomPresetCap');

  if (listContainer) listContainer.replaceChildren();

  if (list.length === 0) {
    const emptyDetail = '保存多套你微调好的唤醒频率、功能开关、黑话与主动冒泡设置（存于数据目录，插件更新不丢失，日常改设置也不会自动覆盖）。';
    if (cardEl) {
      cardEl.hidden = false;
      cardEl.dataset.fullDesc = emptyDetail;
      cardEl.title = emptyDetail;
    }
    if (badgeEl) badgeEl.textContent = '未存';
    if (descEl) descEl.textContent = '支持保存多套 · 不会被覆盖';
    if (capEl) capEl.textContent = '点此新建';
    return;
  }

  if (cardEl) cardEl.hidden = true;
  if (!listContainer) return;

  for (const preset of list) {
    const info = summarizeV2CustomPreset(preset);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'v2-preset-card';
    btn.dataset.v2CustomId = preset.id;
    btn.dataset.presetName = preset.name;
    btn.dataset.fullDesc = info.fullDetail;
    btn.title = `${preset.name}：${info.fullDetail}（点击卡片一键切换；点下方「更新」用当前设置覆盖此预设）`;
    btn.innerHTML = `<div class="v2-preset-top"><strong>${esc(preset.name)}</strong><span class="v2-preset-badge v2-preset-status-badge">自定义</span></div>`
      + `<small class="v2-preset-desc">${esc(info.shortDesc)}</small>`
      + `<div class="v2-preset-foot"><span class="v2-preset-cap">≤ ${esc(String(info.hourCap))} 次/时</span>`
      + `<span class="v2-preset-mini-actions">`
      + `<span role="button" tabindex="0" class="v2-preset-mini-act" data-v2-custom-act="overwrite" data-id="${esc(preset.id)}" title="将当前页面的设置覆盖保存到「${esc(preset.name)}」">更新</span>`
      + `<span role="button" tabindex="0" class="v2-preset-mini-act" data-v2-custom-act="rename" data-id="${esc(preset.id)}" title="重命名「${esc(preset.name)}」">改名</span>`
      + `<span role="button" tabindex="0" class="v2-preset-mini-act is-del" data-v2-custom-act="delete" data-id="${esc(preset.id)}" title="删除「${esc(preset.name)}」">×</span>`
      + `</span></div>`;
    listContainer.appendChild(btn);
  }
}

function renderV2CustomPresetCard(customPreset, customPresets = undefined) {
  if (Array.isArray(customPresets)) {
    renderV2CustomPresetsList(customPresets, customPreset);
    return;
  }
  if (!customPreset) {
    renderV2CustomPresetsList([], null);
    return;
  }
  const targetId = String(customPreset.id || 'default');
  const nextList = Array.isArray(v2CustomPresetsCache) ? [...v2CustomPresetsCache] : [];
  const idx = nextList.findIndex((p) => p.id === targetId);
  if (idx >= 0) nextList[idx] = { ...nextList[idx], ...customPreset, id: targetId };
  else nextList.unshift({ ...customPreset, id: targetId, name: String(customPreset.name || '自定义') });
  renderV2CustomPresetsList(nextList, customPreset);
}

function matchesV2CustomPreset(c, customPreset) {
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
  if (cpV2.smartChime && typeof cpV2.smartChime === 'object' && cpV2.smartChime.chimeProbability !== undefined) {
    if (Math.abs(Number(c.smartChime?.chimeProbability ?? 0.2) - Number(cpV2.smartChime.chimeProbability)) > 0.001) return false;
  }
  if (cpV2.kaomoji && typeof cpV2.kaomoji === 'object' && cpV2.kaomoji.enabled !== undefined) {
    if ((c.kaomoji?.enabled === true) !== (cpV2.kaomoji.enabled === true)) return false;
  }
  if (cpV2.repeatChain && typeof cpV2.repeatChain === 'object' && cpV2.repeatChain.enabled !== undefined) {
    if ((c.repeatChain?.enabled !== false) !== (cpV2.repeatChain.enabled !== false)) return false;
  }
  if (cpV2.longForward && typeof cpV2.longForward === 'object' && cpV2.longForward.enabled !== undefined) {
    if ((c.longForward?.enabled !== false) !== (cpV2.longForward.enabled !== false)) return false;
  }
  if (cpV2.groupWelcome && typeof cpV2.groupWelcome === 'object' && cpV2.groupWelcome.enabled !== undefined) {
    if ((c.groupWelcome?.enabled === true) !== (cpV2.groupWelcome.enabled === true)) return false;
  }
  return true;
}

function syncV2PresetCards(activeId) {
  let activeTitle = '';
  let activeDetail = '';
  const normActive = String(activeId || '').trim();
  let activeCustomId = '';
  if (normActive.startsWith('custom:')) {
    activeCustomId = normActive.slice(7);
  } else if (normActive === 'custom' && v2CustomPresetsCache.length > 0) {
    activeCustomId = (v2CustomPresetsCache.find((p) => p.id === 'default') || v2CustomPresetsCache[0]).id;
  }
  if (activeCustomId) {
    v2LastActiveCustomPresetId = activeCustomId;
  } else if (['eco', 'balanced', 'lively', 'full'].includes(normActive)) {
    v2LastActiveCustomPresetId = '';
  }

  document.querySelectorAll('[data-v2-eco-preset]').forEach((btn) => {
    if (btn.hidden) {
      btn.classList.remove('primary', 'is-active');
      return;
    }
    const isCustomEmpty = btn.dataset.v2EcoPreset === 'custom' && v2CustomPresetsCache.length === 0;
    const on = !isCustomEmpty && btn.dataset.v2EcoPreset === normActive;
    btn.classList.toggle('primary', on);
    btn.classList.toggle('is-active', on);
    const act = btn.querySelector('.v2-preset-action');
    if (act) act.textContent = isCustomEmpty ? '新建' : (on ? '✓ 生效中' : '切换');
    if (on) {
      activeTitle = btn.querySelector('.v2-preset-top strong')?.textContent || '';
      activeDetail = btn.dataset.fullDesc || btn.title || '';
    }
  });

  document.querySelectorAll('[data-v2-custom-id]').forEach((btn) => {
    const on = Boolean(activeCustomId) && btn.dataset.v2CustomId === activeCustomId;
    btn.classList.toggle('primary', on);
    btn.classList.toggle('is-active', on);
    const badge = btn.querySelector('.v2-preset-status-badge');
    if (badge) badge.textContent = on ? '✓ 生效中' : '自定义';
    if (on) {
      activeTitle = btn.dataset.presetName || btn.querySelector('.v2-preset-top strong')?.textContent || '';
      activeDetail = btn.dataset.fullDesc || '';
    }
  });

  const noteEl = document.getElementById('v2ActivePresetNote');
  if (noteEl) {
    if (activeDetail) {
      noteEl.textContent = `当前档位（${activeTitle}）：${activeDetail}`;
    } else {
      const lastCustom = v2LastActiveCustomPresetId
        ? (Array.isArray(v2CustomPresetsCache) ? v2CustomPresetsCache : []).find((p) => p.id === v2LastActiveCustomPresetId)
        : null;
      if (lastCustom) {
        noteEl.innerHTML = `当前为手动微调状态（已自动保存并热生效，未改动原预设「${esc(lastCustom.name)}」）。`
          + `<button type="button" class="small" data-v2-overwrite-last-custom="${esc(lastCustom.id)}" style="margin-left:8px;padding:2px 8px;font-size:11.5px">将当前修改同步到「${esc(lastCustom.name)}」</button>`;
      } else {
        noteEl.textContent = '当前为手动微调状态（所有修改已自动保存并热生效，不会覆盖已存预设；如需存档可点「+ 另存当前为预设」或预设卡上的「更新」）。';
      }
    }
  }
  if (typeof syncOverviewPresetFromV2 === 'function') {
    syncOverviewPresetFromV2(activeCustomId ? `custom:${activeCustomId}` : normActive);
  }
}

function markV2ManualPresetState() {
  syncV2PresetCards('');
}

document.getElementById('v2ActivePresetNote')?.addEventListener('click', (ev) => {
  const btn = ev.target?.closest?.('[data-v2-overwrite-last-custom]');
  if (!btn) return;
  const id = btn.dataset.v2OverwriteLastCustom || '';
  const found = (Array.isArray(v2CustomPresetsCache) ? v2CustomPresetsCache : []).find((p) => p.id === id);
  if (found && typeof saveV2CustomPreset === 'function') {
    void saveV2CustomPreset({ silent: false, id: found.id, name: found.name, createNew: false, setActive: true });
  }
});

function updateV2PromptOverheadCard() {
  const tokEl = document.getElementById('v2OhTokens');
  if (!tokEl) return;
  const toolEls = Array.from(document.querySelectorAll('[data-v2-tool]'));
  const toolsAll = toolEls.length;
  const toolsOn = toolEls.filter((el) => el.checked).length;
  const schemaTok = toolsOn * 72;
  const schemaFull = toolsAll * 72;

  const readV2Int = (id, fallback, min, max) => {
    const raw = document.getElementById(id)?.value;
    const n = (raw !== '' && raw != null && Number.isFinite(Number(raw))) ? Number(raw) : fallback;
    return Math.min(max, Math.max(min, n));
  };
  const unreadLimit = readV2Int('v2ContextUnreadLimit', 30, 0, 60);
  const stickerEnabled = document.getElementById('v2StickerEnabled')?.checked !== false;
  const stickerInclude = document.getElementById('v2StickerIncludePrompt')?.checked !== false;
  const stickerMax = readV2Int('v2StickerPromptMax', 8, 0, 30);
  const rawStickerProb = document.getElementById('v2StickerSendProb')?.value;
  const stickerSendProb = (rawStickerProb !== '' && rawStickerProb != null && Number.isFinite(Number(rawStickerProb)))
    ? Math.min(1, Math.max(0, Number(rawStickerProb)))
    : 1;
  const recOn = document.getElementById('v2ProvideRecommendations')?.checked !== false;
  const preSleepOn = document.getElementById('v2PreSleepWaitEnabled')?.checked === true;
  const proactiveOn = document.getElementById('v2ProactiveEnabled')?.checked === true;

  const baseTok = 680;
  const curTok = baseTok
    + schemaTok
    + unreadLimit * 28
    + (stickerEnabled && stickerInclude ? Math.round(stickerMax * 24 * stickerSendProb) : 0)
    + (recOn ? 160 : 0)
    + (preSleepOn ? 110 : 0)
    + (proactiveOn ? 120 : 0);
  const fullTok = baseTok + schemaFull + 30 * 28 + 8 * 24 + 160 + 110 + 120;
  const curPct = fullTok > 0 ? Math.min(100, Math.max(1, Math.round((curTok / fullTok) * 100))) : 100;
  const savedPct = Math.max(0, 100 - curPct);
  const fmt = (n) => Math.round(n).toLocaleString('zh-CN');

  tokEl.textContent = fmt(curTok);
  const tagEl = document.getElementById('v2OhTag');
  if (tagEl) tagEl.textContent = savedPct <= 2 ? '满配，未裁剪' : `已精简 ${savedPct}%`;
  const fillEl = document.getElementById('v2OhFill');
  if (fillEl) fillEl.style.width = `${curPct}%`;
  const curPctEl = document.getElementById('v2OhCurPct');
  if (curPctEl) curPctEl.textContent = `${curPct}%`;
  const savedPctEl = document.getElementById('v2OhSavedPct');
  if (savedPctEl) savedPctEl.textContent = `${savedPct}%`;
  const fullTokEl = document.getElementById('v2OhFullTok');
  if (fullTokEl) fullTokEl.textContent = fmt(fullTok);

  const allFeatures = typeof v2HubAllFeatures === 'function' ? v2HubAllFeatures() : [];
  const featuresAll = allFeatures.length || toolsAll;
  const featuresOn = allFeatures.length ? allFeatures.filter(v2HubIsOn).length : toolsOn;
  const toolsOnEl = document.getElementById('v2OhToolsOn');
  if (toolsOnEl) toolsOnEl.textContent = String(featuresOn);
  const toolsAllEl = document.getElementById('v2OhToolsAll');
  if (toolsAllEl) toolsAllEl.textContent = String(featuresAll);
  const schemaTokEl = document.getElementById('v2OhSchemaTok');
  if (schemaTokEl) schemaTokEl.textContent = fmt(schemaTok);
  const schemaFullEl = document.getElementById('v2OhSchemaFull');
  if (schemaFullEl) schemaFullEl.textContent = fmt(schemaFull);
  const initTokEl = document.getElementById('v2OhInitTok');
  if (initTokEl) initTokEl.textContent = fmt(v2MeasuredInitTokens > 0 ? v2MeasuredInitTokens : curTok);

  const probPct = Math.round((Number(document.getElementById('v2RecProb')?.value) || 0) * 100);
  const maxHour = Number(document.getElementById('v2MaxWakeHour')?.value) || 0;
  const wakeCapEl = document.getElementById('v2OhWakeCap');
  if (wakeCapEl) wakeCapEl.textContent = maxHour > 0 ? `${maxHour} 次/时 · ${probPct}%` : `${probPct}%`;

  const liveEl = document.getElementById('v2OhLiveState');
  if (liveEl) {
    if (v2AutoSaveInFlight) {
      liveEl.textContent = '自动保存中…';
      liveEl.classList.remove('is-dirty');
    } else if (v2AutoSaveFailed) {
      liveEl.textContent = '自动保存失败';
      liveEl.classList.add('is-dirty');
    } else {
      liveEl.textContent = '自动保存 · 已热生效';
      liveEl.classList.remove('is-dirty');
    }
  }
}

async function fetchV2MeasuredPromptAudit() {
  try {
    const r = await api('/api/usage/prompt-audit?limit=1');
    const tok = Number(r?.latest?.totalTokens) || 0;
    if (tok > 0) {
      v2MeasuredInitTokens = tok;
      updateV2PromptOverheadCard();
    }
  } catch {}
}

async function loadV2Config(options = {}) {
  const preserveFocused = options?.preserveFocused === true;
  const isFocusedInV2 = (el) => Boolean(preserveFocused && el && document.activeElement === el);
  try {
    const r = await api('/api/socialV2/config');
    const c = r.config || {};
    if (typeof window !== 'undefined') window.__v2HydratingForm = true;
    try {
    document.getElementById('v2Enabled').checked = c.enabled !== false;
    const presetInp = document.getElementById('v2AgentPreset');
    if (presetInp && !isFocusedInV2(presetInp)) presetInp.value = c.agentPreset || '';
    document.getElementById('v2ProvideRecommendations').checked = c.provideRecommendations !== false;
    document.querySelectorAll('[data-v2-tool]').forEach(el => {
      el.checked = (c.tools && c.tools[el.dataset.v2Tool] !== false);
    });
    const remEl = document.getElementById('v2RemindersEnabled');
    if (remEl) remEl.checked = c.tools?.reminders !== false;
    const musicEl = document.getElementById('v2MusicEnabled');
    if (musicEl) musicEl.checked = c.tools?.music !== false;
    const w = c.wake || {};
    document.getElementById('v2WakeDefaultMode').value = w.defaultMode === 'active' ? 'active' : 'diving';
    document.getElementById('v2RecDefaultInfinite').checked = w.recommendedDefaultInfinite !== false;
    document.getElementById('v2RecSleepMin').value = Math.round((w.recommendedSleepMinMs ?? 300000) / 60000);
    document.getElementById('v2RecSleepMax').value = Math.round((w.recommendedSleepMaxMs ?? 7200000) / 60000);
    document.getElementById('v2RecProb').value = w.recommendedProbability ?? 0.05;
    document.getElementById('v2RecKeywords').value = (w.recommendedKeywords || []).join(', ');
    document.getElementById('v2RecAt').checked = w.recommendedAtMention !== false;
    document.getElementById('v2RecName').checked = w.recommendedNameMention !== false;
    document.getElementById('v2RecQuestion').checked = w.recommendedQuestion !== false;
    document.getElementById('v2RecPoke').checked = w.recommendedPoke !== false;
    document.getElementById('v2WakeHint').value = w.recommendedHint || '';
    document.getElementById('v2SleepMinMs').value = Math.round((w.sleepMinMs ?? 60000) / 1000);
    document.getElementById('v2SleepMaxMs').value = Math.round((w.sleepMaxMs ?? 0) / 1000);
    document.getElementById('v2MaxWakeMin').value = w.maxWakePerMinute ?? 1;
    document.getElementById('v2MaxWakeHour').value = w.maxWakePerHour ?? 12;
    document.getElementById('v2BatchWindowMs').value = w.batchWindowMs ?? 8000;
    document.getElementById('v2NoActionLimit').value = w.noActionLimit ?? 3;
    document.getElementById('v2MaxWakeConfigReminders').value = w.maxWakeConfigReminders ?? 2;
    document.getElementById('v2PreSleepWaitEnabled').checked = w.preSleepWaitEnabled === true;
    const preSleepMinVal = Number.isFinite(Number(w.preSleepWaitMs)) && Number(w.preSleepWaitMs) > 0
      ? Math.min(30, Math.max(0.5, Math.round((Number(w.preSleepWaitMs) / 60000) * 10) / 10))
      : 5;
    document.getElementById('v2PreSleepWaitMin').value = String(preSleepMinVal);
    syncPreSleepWaitUi(preSleepMinVal);
    document.getElementById('v2LockAgentWakeOverride').checked = w.lockAgentWakeOverride !== false;
    const pHintEl = document.getElementById('v2ParticipationHintEnabled');
    if (pHintEl) pHintEl.checked = w.participationHintEnabled !== false;
    const prHintEl = document.getElementById('v2ProactiveHintEnabled');
    if (prHintEl) prHintEl.checked = w.proactiveHintEnabled !== false;
    const cnThinkEl = document.getElementById('v2ChineseThinkingEnabled');
    if (cnThinkEl) cnThinkEl.checked = w.chineseThinkingEnabled !== false;
    const mmEl = document.getElementById('v2MessageMergeEnabled');
    if (mmEl) mmEl.checked = w.messageMergeEnabled !== false;
    const mmWaitEl = document.getElementById('v2MessageMergeWaitSec');
    if (mmWaitEl) mmWaitEl.value = String(Math.round(((Number(w.messageMergeWaitMs) || 2000) / 1000) * 10) / 10);
    const pmWaitEl = document.getElementById('v2PrivateMergeWaitSec');
    if (pmWaitEl) pmWaitEl.value = String(Math.round(((Number.isFinite(Number(w.privateMessageMergeWaitMs)) ? Number(w.privateMessageMergeWaitMs) : 600) / 1000) * 10) / 10);
    const mmMaxEl = document.getElementById('v2MessageMergeMaxWaitSec');
    if (mmMaxEl) mmMaxEl.value = String(Math.round(((Number(w.messageMergeMaxWaitMs) || 10000) / 1000) * 10) / 10);
    const probSlider = document.getElementById('v2ProbSlider');
    const hourSlider = document.getElementById('v2HourLimitSlider');
    const concSlider = document.getElementById('v2ConcurrencySlider');
    if (probSlider) probSlider.value = String(Math.min(30, Math.max(0, Math.round(Number(w.recommendedProbability ?? 0.05) * 100))));
    if (hourSlider) hourSlider.value = String(Math.min(60, Math.max(5, Math.round(Number(w.maxWakePerHour ?? 12)))));
    if (concSlider) {
      const rawC = r.maxConcurrentTurns;
      const cVal = rawC === 0 ? 0 : (Number.isFinite(Number(rawC)) && Number(rawC) > 0 ? Math.min(16, Math.max(1, Math.round(Number(rawC)))) : 2);
      concSlider.value = String(cVal);
    }
    if (typeof syncWakeSliderLabels === 'function') syncWakeSliderLabels();
    const s = c.send || {};
    document.getElementById('v2BurstEnabled').checked = s.burstEnabled !== false;
    const fastRetEl = document.getElementById('v2FastReturnAfterFirst');
    if (fastRetEl) fastRetEl.checked = s.fastReturnAfterFirst !== false;
    document.getElementById('v2BurstMax').value = s.burstMaxMessages ?? 8;
    document.getElementById('v2BurstMin').value = s.burstIntervalMinMs ?? 350;
    document.getElementById('v2BurstMaxMs').value = s.burstIntervalMaxMs ?? 750;
    const stkGapEl = document.getElementById('v2StickerGapMs');
    if (stkGapEl) stkGapEl.value = s.stickerGapMs ?? 240;
    document.getElementById('v2LongGapProb').value = s.longGapProbability ?? 0;
    document.getElementById('v2LongGapMin').value = s.longGapMinMs ?? 5000;
    document.getElementById('v2LongGapMax').value = s.longGapMaxMs ?? 10000;
    document.getElementById('v2MaxSendMin').value = s.maxSendPerMinute ?? 20;
    document.getElementById('v2MaxSendHour').value = s.maxSendPerHour ?? 150;
    document.getElementById('v2MaxMsgChars').value = s.maxMessageChars ?? 500;
    document.getElementById('v2MaxGapMs').value = s.maxGapMs ?? 10000;
    document.getElementById('v2GapBaseMs').value = s.gapBaseMs ?? 350;
    document.getElementById('v2GapPerCharMs').value = s.gapPerCharMs ?? 12;
    document.getElementById('v2SendHint').value = s.recommendedHint || '';
    if (typeof syncV2ReplySpeedPills === 'function') syncV2ReplySpeedPills(w, s);
    const wt = c.wait || {};
    document.getElementById('v2WaitDefaultMs').value = wt.defaultMs ?? 30000;
    document.getElementById('v2WaitMinMs').value = wt.minMs ?? 5000;
    document.getElementById('v2WaitMaxMs').value = wt.maxMs ?? 600000;
    document.getElementById('v2WaitDefaultQuietMs').value = wt.defaultQuietMs ?? 8000;
    document.getElementById('v2MinQuietAfterNewMs').value = wt.minQuietAfterNewMs ?? 10000;
    document.getElementById('v2AutoReplyCheckSec').value = Math.round((c.autoReplyCheckMs ?? 30000) / 1000);
    const pa = c.proactive || {};
    document.getElementById('v2ProactiveEnabled').checked = pa.enabled === true;
    const paOwnerEl = document.getElementById('v2ProactiveOwnerPrivate');
    if (paOwnerEl) paOwnerEl.checked = pa.ownerPrivateEnabled === true;
    document.getElementById('v2ProactiveIntervalMin').value = Math.round((pa.checkIntervalMinMs ?? 1800000) / 60000);
    document.getElementById('v2ProactiveIntervalMax').value = Math.round((pa.checkIntervalMaxMs ?? 5400000) / 60000);
    document.getElementById('v2ProactiveIdleThreshold').value = Math.round((pa.idleThresholdMs ?? 900000) / 60000);
    document.getElementById('v2ProactiveProbability').value = pa.probability ?? 0.3;
    renderV2CustomPresetsList(c.customPresets, c.customPreset || null);
    const curProb = Number(w.recommendedProbability ?? 0.05);
    const savedPreset = String(c.activePreset || '').trim();
    const customIdFromSaved = savedPreset.startsWith('custom:') ? savedPreset.slice(7) : '';
    const hasExplicitPreset = ['eco', 'balanced', 'lively', 'full'].includes(savedPreset)
      || (savedPreset === 'custom' && v2CustomPresetsCache.length > 0)
      || (Boolean(customIdFromSaved) && v2CustomPresetsCache.some((p) => p.id === customIdFromSaved));
    let activeEcoPreset = '';
    if (hasExplicitPreset) {
      activeEcoPreset = savedPreset;
    } else if (c.activePreset === '') {
      activeEcoPreset = '';
    } else {
      const matchedNamed = v2CustomPresetsCache.find((p) => matchesV2CustomPreset(c, p));
      if (matchedNamed) {
        activeEcoPreset = `custom:${matchedNamed.id}`;
      } else {
        activeEcoPreset = curProb <= 0.001
          ? 'eco'
          : ((w.preSleepWaitEnabled === true || (pa.enabled === true && curProb >= 0.075))
            ? 'full'
            : (pa.enabled === true || curProb >= 0.045 ? 'lively' : 'balanced'));
      }
    }
    syncV2PresetCards(activeEcoPreset);
    const stk = c.sticker || {};
    document.getElementById('v2StickerEnabled').checked = stk.enabled !== false;
    document.getElementById('v2StickerSyncTtlSec').value = Math.round((stk.syncTtlMs ?? 60000) / 1000);
    document.getElementById('v2StickerMaxList').value = stk.maxListCount ?? 100;
    document.getElementById('v2StickerPromptMax').value = stk.promptMaxStickers ?? 8;
    document.getElementById('v2StickerIncludePrompt').checked = stk.includeInPrompt !== false;
    const stkBuiltinEl = document.getElementById('v2StickerIncludeBuiltin');
    if (stkBuiltinEl) stkBuiltinEl.checked = stk.includeBuiltinStickers !== false;
    const stkProb = stk.sendProbability !== undefined && Number.isFinite(Number(stk.sendProbability))
      ? Math.min(1, Math.max(0, Number(stk.sendProbability)))
      : 1;
    const stkProbInput = document.getElementById('v2StickerSendProb');
    if (stkProbInput) stkProbInput.value = stkProb;
    const stkProbSlider = document.getElementById('v2StickerProbSlider');
    if (stkProbSlider) stkProbSlider.value = String(Math.round(stkProb * 100));
    if (typeof syncWakeSliderLabels === 'function') syncWakeSliderLabels();
    const stkCollect = stk.collect || {};
    document.getElementById('v2StickerCollectEnabled').checked = stkCollect.enabled !== false;
    document.getElementById('v2StickerCollectPerMin').value = stkCollect.maxPerMinute ?? 2;
    document.getElementById('v2StickerCollectPerHour').value = stkCollect.maxPerHour ?? 10;
    document.getElementById('v2StickerCollectRemarkMax').value = stkCollect.maxRemarkChars ?? 20;
    const ctx = c.context || {};
    document.getElementById('v2ContextRecentLimit').value = ctx.recentLimit ?? 100;
    document.getElementById('v2ContextUnreadLimit').value = ctx.unreadLimit ?? 30;
    document.getElementById('v2ContextWindow').value = ctx.contextWindow ?? 20;
    const fb = c.feedback || {};
    document.getElementById('v2FeedbackMaxLength').value = fb.maxLength ?? 500;
    document.getElementById('v2FeedbackNotifyOwner').checked = fb.notifyOwnerOnError === true;
    const ttsEl = document.getElementById('v2TtsEnabled');
  if (ttsEl) ttsEl.checked = c.voice?.tts?.enabled === true;
  if (typeof fillTtsConfigForm === 'function' && c.voice?.tts) {
    fillTtsConfigForm(c.voice.tts);
  }
  if (typeof fillTrpgConfigForm === 'function' && c.trpg) {
    fillTrpgConfigForm(c.trpg);
  }
  if (typeof fillFactCheckConfigForm === 'function' && c.factCheck) {
    fillFactCheckConfigForm(c.factCheck);
  }
  if (typeof loadQzoneStatus === 'function') {
    void loadQzoneStatus({ fillForm: true });
  }
  const kmEl = document.getElementById('kaomojiEnabled');
  const kmCfg = c.kaomoji || {};
  if (kmEl) kmEl.checked = kmCfg.enabled === true;
  if (typeof syncKaomojiProbUi === 'function') {
    syncKaomojiProbUi(kmCfg.sendProbability !== undefined ? kmCfg.sendProbability : 0.3);
  }
  const kmMsgEl = document.getElementById('kaomojiSaveMsg');
  if (kmMsgEl) kmMsgEl.textContent = '';
  if (typeof fillSmartChimeForm === 'function') {
    fillSmartChimeForm(c.smartChime);
  }
  const rc = c.repeatChain || {};
    const lf = c.longForward || {};
    const gw = c.groupWelcome || {};
    const rcEl = document.getElementById('v2RepeatChainEnabled');
    const lfEl = document.getElementById('v2LongForwardEnabled');
    const gwEl = document.getElementById('v2GroupWelcomeEnabled');
    const gwModeEl = document.getElementById('v2GroupWelcomeMode');
    const gwTplEl = document.getElementById('v2GroupWelcomeTemplate');
    if (rcEl) rcEl.checked = rc.enabled !== false;
    if (lfEl) lfEl.checked = lf.enabled !== false;
    if (gwEl) gwEl.checked = gw.enabled === true;
    if (gwModeEl) gwModeEl.value = gw.mode === 'ai' ? 'ai' : 'template';
    if (gwTplEl) gwTplEl.value = gw.template || '欢迎 {name} 进群玩呀~';
    } finally {
      if (typeof window !== 'undefined') window.__v2HydratingForm = false;
    }
    updateV2PromptOverheadCard();
    void fetchV2MeasuredPromptAudit();
    renderV2FeatureHub();
    void refreshV2HubSlangCfg();
    if (typeof refreshReminders === 'function') void refreshReminders();
    v2ConfigLoadedOnce = true;
  } catch {
    if (typeof window !== 'undefined') window.__v2HydratingForm = false;
  }
}

async function saveV2Config(options = {}) {
  const preserveActivePreset = options?.preserveActivePreset === true;
  const silentAutoSave = options?.silentAutoSave === true;
  const tools = {};
  document.querySelectorAll('[data-v2-tool]').forEach(el => { tools[el.dataset.v2Tool] = el.checked; });
  const remEl = document.getElementById('v2RemindersEnabled');
  if (remEl) tools.reminders = remEl.checked;
  const musicEl = document.getElementById('v2MusicEnabled');
  if (musicEl) tools.music = musicEl.checked;
  const concEl = document.getElementById('v2ConcurrencySlider');
  const maxConcurrentTurns = (concEl && concEl.value !== '')
    ? (() => {
        const raw = Number(concEl.value);
        if (!Number.isFinite(raw)) return 2;
        const n = Math.round(raw);
        return n <= 0 ? 0 : Math.min(16, Math.max(1, n));
      })()
    : undefined;
  const body = {
    ...(maxConcurrentTurns !== undefined ? { maxConcurrentTurns } : {}),
    enabled: document.getElementById('v2Enabled').checked,
    agentPreset: document.getElementById('v2AgentPreset').value.trim(),
    provideRecommendations: document.getElementById('v2ProvideRecommendations').checked,
    autoReplyCheckMs: Math.round(Number(document.getElementById('v2AutoReplyCheckSec').value) || 30) * 1000,
    tools,
    wake: {
      defaultMode: document.getElementById('v2WakeDefaultMode').value,
      recommendedDefaultInfinite: document.getElementById('v2RecDefaultInfinite').checked,
      preSleepWaitEnabled: document.getElementById('v2PreSleepWaitEnabled').checked,
      preSleepWaitMs: (() => {
        const raw = Number(document.getElementById('v2PreSleepWaitMin').value);
        const minVal = Number.isFinite(raw) && raw > 0 ? Math.min(30, Math.max(0.5, Math.round(raw * 10) / 10)) : 5;
        return Math.round(minVal * 60000);
      })(),
      recommendedSleepMinMs: (Math.round(Number(document.getElementById('v2RecSleepMin').value) || 5)) * 60000,
      recommendedSleepMaxMs: (Math.round(Number(document.getElementById('v2RecSleepMax').value) || 120)) * 60000,
      recommendedProbability: Number(document.getElementById('v2RecProb').value) || 0,
      recommendedKeywords: document.getElementById('v2RecKeywords').value.split(/[,，]/).map(s => s.trim()).filter(Boolean),
      recommendedAtMention: document.getElementById('v2RecAt').checked,
      recommendedNameMention: document.getElementById('v2RecName').checked,
      recommendedQuestion: document.getElementById('v2RecQuestion').checked,
      recommendedPoke: document.getElementById('v2RecPoke').checked,
      recommendedHint: document.getElementById('v2WakeHint').value,
      sleepMinMs: (Math.round(Number(document.getElementById('v2SleepMinMs').value) || 0)) * 1000,
      sleepMaxMs: (Math.round(Number(document.getElementById('v2SleepMaxMs').value) || 0)) * 1000,
      maxWakePerMinute: Math.round(Number(document.getElementById('v2MaxWakeMin').value) || 0),
      maxWakePerHour: Math.round(Number(document.getElementById('v2MaxWakeHour').value) || 0),
      batchWindowMs: Math.round(Number(document.getElementById('v2BatchWindowMs').value) || 8000),
      noActionLimit: Math.round(Number(document.getElementById('v2NoActionLimit').value) || 3),
      maxWakeConfigReminders: Math.round(Number(document.getElementById('v2MaxWakeConfigReminders').value) || 2),
      lockAgentWakeOverride: document.getElementById('v2LockAgentWakeOverride').checked,
      participationHintEnabled: document.getElementById('v2ParticipationHintEnabled')?.checked !== false,
      proactiveHintEnabled: document.getElementById('v2ProactiveHintEnabled')?.checked !== false,
      chineseThinkingEnabled: document.getElementById('v2ChineseThinkingEnabled')?.checked !== false,
      messageMergeEnabled: document.getElementById('v2MessageMergeEnabled')?.checked !== false,
      messageMergeWaitMs: Math.min(30000, Math.max(500, Math.round((Number(document.getElementById('v2MessageMergeWaitSec')?.value) || 2) * 1000))),
      privateMessageMergeWaitMs: Math.min(30000, Math.max(200, Math.round((Number(document.getElementById('v2PrivateMergeWaitSec')?.value) || 0.6) * 1000))),
      messageMergeMaxWaitMs: Math.min(60000, Math.max(1000, Math.round((Number(document.getElementById('v2MessageMergeMaxWaitSec')?.value) || 10) * 1000)))
    },
    send: {
      burstEnabled: document.getElementById('v2BurstEnabled').checked,
      fastReturnAfterFirst: document.getElementById('v2FastReturnAfterFirst')?.checked !== false,
      burstMaxMessages: Math.round(Number(document.getElementById('v2BurstMax').value) || 8),
      burstIntervalMinMs: Number.isFinite(Number(document.getElementById('v2BurstMin').value)) && document.getElementById('v2BurstMin').value !== '' ? Math.max(0, Math.round(Number(document.getElementById('v2BurstMin').value))) : 350,
      burstIntervalMaxMs: Number.isFinite(Number(document.getElementById('v2BurstMaxMs').value)) && document.getElementById('v2BurstMaxMs').value !== '' ? Math.max(0, Math.round(Number(document.getElementById('v2BurstMaxMs').value))) : 750,
      stickerGapMs: Number.isFinite(Number(document.getElementById('v2StickerGapMs')?.value)) && document.getElementById('v2StickerGapMs')?.value !== '' ? Math.min(3000, Math.max(0, Math.round(Number(document.getElementById('v2StickerGapMs').value)))) : 240,
      longGapProbability: Number.isFinite(Number(document.getElementById('v2LongGapProb').value)) ? Math.min(1, Math.max(0, Number(document.getElementById('v2LongGapProb').value))) : 0,
      longGapMinMs: Math.round(Number(document.getElementById('v2LongGapMin').value) || 5000),
      longGapMaxMs: Math.round(Number(document.getElementById('v2LongGapMax').value) || 10000),
      maxSendPerMinute: Math.round(Number(document.getElementById('v2MaxSendMin').value) || 0),
      maxSendPerHour: Math.round(Number(document.getElementById('v2MaxSendHour').value) || 0),
      maxMessageChars: Math.round(Number(document.getElementById('v2MaxMsgChars').value) || 500),
      maxGapMs: Math.round(Number(document.getElementById('v2MaxGapMs').value) || 10000),
      gapBaseMs: Number.isFinite(Number(document.getElementById('v2GapBaseMs').value)) && document.getElementById('v2GapBaseMs').value !== '' ? Math.max(0, Math.round(Number(document.getElementById('v2GapBaseMs').value))) : 350,
      gapPerCharMs: Number.isFinite(Number(document.getElementById('v2GapPerCharMs').value)) && document.getElementById('v2GapPerCharMs').value !== '' ? Math.max(0, Math.round(Number(document.getElementById('v2GapPerCharMs').value))) : 12,
      recommendedHint: document.getElementById('v2SendHint').value
    },
    wait: {
      defaultMs: Math.round(Number(document.getElementById('v2WaitDefaultMs').value) || 5000),
      minMs: Math.round(Number(document.getElementById('v2WaitMinMs').value) || 1000),
      maxMs: Math.round(Number(document.getElementById('v2WaitMaxMs').value) || 10000),
      defaultQuietMs: Number.isFinite(Number(document.getElementById('v2WaitDefaultQuietMs').value)) ? Math.max(0, Math.round(Number(document.getElementById('v2WaitDefaultQuietMs').value))) : 8000,
      minQuietAfterNewMs: Number.isFinite(Number(document.getElementById('v2MinQuietAfterNewMs').value)) ? Math.max(0, Math.round(Number(document.getElementById('v2MinQuietAfterNewMs').value))) : 10000
    },
    proactive: {
      enabled: document.getElementById('v2ProactiveEnabled').checked,
      ownerPrivateEnabled: document.getElementById('v2ProactiveOwnerPrivate')?.checked === true,
      checkIntervalMinMs: Math.round(Number(document.getElementById('v2ProactiveIntervalMin').value) || 30) * 60000,
      checkIntervalMaxMs: Math.round(Number(document.getElementById('v2ProactiveIntervalMax').value) || 90) * 60000,
      idleThresholdMs: Math.round(Number(document.getElementById('v2ProactiveIdleThreshold').value) || 15) * 60000,
      probability: Number(document.getElementById('v2ProactiveProbability').value) || 0
    },
    sticker: {
      enabled: document.getElementById('v2StickerEnabled').checked,
      syncTtlMs: Math.max(1000, Math.round(Number(document.getElementById('v2StickerSyncTtlSec').value) || 60) * 1000),
      maxListCount: Math.min(500, Math.max(1, Math.round(Number(document.getElementById('v2StickerMaxList').value) || 100))),
      includeInPrompt: document.getElementById('v2StickerIncludePrompt').checked,
      includeBuiltinStickers: document.getElementById('v2StickerIncludeBuiltin')?.checked !== false,
      promptMaxStickers: Math.min(30, Math.max(1, Math.round(Number(document.getElementById('v2StickerPromptMax').value) || 8))),
      sendProbability: (() => {
        const raw = document.getElementById('v2StickerSendProb')?.value;
        const n = (raw !== '' && raw != null && Number.isFinite(Number(raw))) ? Number(raw) : 1;
        return Math.min(1, Math.max(0, Number(n.toFixed(4))));
      })(),
      collect: {
        enabled: document.getElementById('v2StickerCollectEnabled').checked,
        maxPerMinute: Math.max(0, Math.round(Number(document.getElementById('v2StickerCollectPerMin').value) || 0)),
        maxPerHour: Math.max(0, Math.round(Number(document.getElementById('v2StickerCollectPerHour').value) || 0)),
        maxRemarkChars: Math.min(50, Math.max(1, Math.round(Number(document.getElementById('v2StickerCollectRemarkMax').value) || 20)))
      }
    },
    context: {
      recentLimit: Math.round(Number(document.getElementById('v2ContextRecentLimit').value) || 100),
      unreadLimit: Math.round(Number(document.getElementById('v2ContextUnreadLimit').value) || 30),
      contextWindow: Math.round(Number(document.getElementById('v2ContextWindow').value) || 20)
    },
    feedback: {
      maxLength: Math.round(Number(document.getElementById('v2FeedbackMaxLength').value) || 500),
      notifyOwnerOnError: document.getElementById('v2FeedbackNotifyOwner').checked
    },
    repeatChain: {
      enabled: document.getElementById('v2RepeatChainEnabled')?.checked !== false
    },
    longForward: {
      enabled: document.getElementById('v2LongForwardEnabled')?.checked !== false
    },
    groupWelcome: {
      enabled: document.getElementById('v2GroupWelcomeEnabled')?.checked === true,
      mode: document.getElementById('v2GroupWelcomeMode')?.value === 'ai' ? 'ai' : 'template',
      template: (document.getElementById('v2GroupWelcomeTemplate')?.value || '').trim() || '欢迎 {name} 进群玩呀~'
    },
    ...(preserveActivePreset ? {} : { activePreset: '' }),
    ...(typeof collectSmartChimeFormPayload === 'function' ? { smartChime: collectSmartChimeFormPayload() } : {})
  };
  v2AutoSaveInFlight = true;
  updateV2PromptOverheadCard();
  let r;
  try {
    r = await api('/api/socialV2/config', 'POST', body);
  } catch (err) {
    r = { ok: false, error: err?.message ?? String(err) };
  } finally {
    v2AutoSaveInFlight = false;
  }
  const msg = document.getElementById('v2ConfigMsg');
  if (msg) {
    msg.textContent = r && r.ok
      ? '✅ 已自动保存当前设置（未覆盖已存预设）'
      : ('❌ ' + (r?.error || '保存失败'));
    msg.className = r && r.ok ? 'meta ok' : 'meta err';
  }
  if (r && r.ok) {
    v2AutoSaveFailed = false;
    if (silentAutoSave) {
      if (!preserveActivePreset) syncV2PresetCards('');
      updateV2PromptOverheadCard();
      renderV2FeatureHub();
      if (typeof syncWakeSliderLabels === 'function') syncWakeSliderLabels();
      if (typeof renderV2WakeMonitor === 'function') void renderV2WakeMonitor();
      if (typeof window !== 'undefined' && window.__lgAppleMotion?.showAutoSaveWhisper) {
        window.__lgAppleMotion.showAutoSaveWhisper('section-social-v2');
      }
    } else {
      await loadV2Config({ preserveFocused: true });
      if (!preserveActivePreset) syncV2PresetCards('');
    }
  } else {
    v2AutoSaveFailed = true;
    updateV2PromptOverheadCard();
  }
  return Boolean(r && r.ok);
}

async function viewV2State() {
  const key = document.getElementById('v2StateKey')?.value.trim() || '';
  if (!key) { uiAlert('请输入会话 key'); return; }
  const r = await api('/api/socialV2/state?key=' + encodeURIComponent(key));
  const out = document.getElementById('v2StateOutput');
  if (out) out.textContent = JSON.stringify(r, null, 2);
}

function v2ToolLogStatus(entry) {
  if (entry.type === 'result') {
    const ok = entry.ok !== false;
    return `<span class="pill ${ok ? 'g' : 'r'}">${ok ? '成功' : '失败'}</span>`;
  }
  return '<span class="pill b">调用</span>';
}
function summarizeToolArgs(tool, args) {
  let obj = args;
  if (typeof args === 'string') {
    try { obj = JSON.parse(args); } catch { return args || ''; }
  }
  if (!obj || typeof obj !== 'object') return String(obj ?? '');
  const parts = [];
  const push = (k, v) => {
    if (v === undefined || v === null || v === '') return;
    parts.push(`${k}=${v}`);
  };
  const t = String(tool || '');
  if (t.includes('qq_set_wake_config')) {
    const cfg = (obj.config && typeof obj.config === 'object') ? obj.config : obj;
    push('mode', cfg.mode);
    push('infinite', cfg.infinite);
    const sleepUntil = cfg.sleepUntil || obj.sleepUntil;
    const sleepMs = cfg.sleepMs !== undefined ? cfg.sleepMs : obj.sleepMs;
    if (sleepUntil) push('sleepUntil', sleepUntil);
    else if (sleepMs !== undefined) push('sleepMs', sleepMs + 'ms');
    else push('sleep', '未设置时间');
    const tr = (cfg.triggers && typeof cfg.triggers === 'object') ? cfg.triggers : {};
    const trigs = [];
    if (tr.atMention) trigs.push('@');
    if (tr.nameMention) trigs.push('名字');
    if (tr.question) trigs.push('提问');
    if (tr.poke) trigs.push('拍一拍');
    if (Array.isArray(tr.keywords) && tr.keywords.length) trigs.push('关键词:' + tr.keywords.join(','));
    if (Array.isArray(tr.speakerIds) && tr.speakerIds.length) trigs.push('指定成员:' + tr.speakerIds.join(','));
    if (tr.anyMessage) trigs.push('anyMessage');
    if (Number(tr.probability) > 0) trigs.push('概率:' + tr.probability);
    if (trigs.length) push('triggers', trigs.join('|'));
  } else if (t.includes('qq_wait_for_messages')) {
    push('timeoutMs', obj.timeoutMs != null ? obj.timeoutMs : '默认30000');
    push('minNewMessages', obj.minNewMessages != null ? obj.minNewMessages : 1);
    push('quietMs', obj.quietMs != null ? obj.quietMs : '默认8000');
  } else if (t.includes('qq_send_message')) {
    const msgs = Array.isArray(obj.messages) ? obj.messages : (obj.messages != null ? [obj.messages] : []);
    push('条数', msgs.length);
    if (msgs.length) push('首条', String(msgs[0]).slice(0, 30));
    push('gapMode', obj.gapMode || 'auto');
    if (obj.gapMs != null) push('gapMs', obj.gapMs);
    if (Array.isArray(obj.gaps) && obj.gaps.length) push('gaps', obj.gaps.join(','));
    if (obj.replyToMessageId != null && obj.replyToMessageId !== '') push('引用id', obj.replyToMessageId);
  } else if (t.includes('qq_send_burst')) {
    const msgs = Array.isArray(obj.messages) ? obj.messages : [];
    push('条数', msgs.length);
    if (msgs.length) push('首条', String(msgs[0]).slice(0, 30));
  } else if (t.includes('qq_send_poke')) {
    push('key', obj.key);
    if (obj.targetUserId != null && obj.targetUserId !== '') push('target', obj.targetUserId);
  } else if (t.includes('qq_get_forward_msg')) {
    push('key', obj.key);
    if (obj.id != null && obj.id !== '') push('id', String(obj.id).slice(0, 40));
  } else if (t.includes('qq_mark_read')) {
    push('key', obj.key);
  } else if (t.includes('qq_get_prompt') || t.includes('qq_get_unread_messages') || t.includes('qq_get_recent_messages') || t.includes('qq_social_state') || t.includes('qq_get_my_recent_messages') || t.includes('qq_get_message_detail') || t.includes('qq_get_active_members')) {
    push('key', obj.key);
    if (obj.messageId != null) push('messageId', obj.messageId);
    if (obj.limit != null) push('limit', obj.limit);
  } else {
    push('key', obj.key);
  }
  return parts.join(' | ') || JSON.stringify(obj);
}
function v2ToolLogCell(value, tool) {
  const text = value == null ? '' : String(value);
  if (!text) return '<span class="meta">-</span>';
  const summary = tool ? summarizeToolArgs(tool, text) : text;
  const short = summary.length > 100 ? summary.slice(0, 100) + '…' : summary;
  return `<span class="tool-log-cell" data-full="${esc(text)}" data-short="${esc(short)}" title="点击查看完整 JSON">${esc(short)}</span>`;
}
function renderV2ToolLog(entries) {
  const box = document.getElementById('v2ToolLogOutput');
  const list = entries || [];
  if (!list.length) { box.innerHTML = '<span class="meta">（空）</span>'; return; }
  let html = '<table><tr><th>时间</th><th>会话 key</th><th>工具名</th><th>状态</th><th>参数</th><th>错误信息</th></tr>';
  for (const e of list) {
    const time = e.time ? new Date(e.time).toLocaleString() : '-';
    const key = esc(e.key || '');
    const tool = esc(e.tool || '-');
    const status = v2ToolLogStatus(e);
    const params = e.type === 'call' ? v2ToolLogCell(e.args, e.tool) : '<span class="meta">-</span>';
    const error = e.type === 'result' ? v2ToolLogCell(e.error) : '<span class="meta">-</span>';
    html += `<tr><td>${esc(time)}</td><td>${key}</td><td>${tool}</td><td>${status}</td><td>${params}</td><td>${error}</td></tr>`;
  }
  html += '</table>';
  box.innerHTML = html;
}
function loadV2ToolLog() {
  return api('/api/socialV2/tool-log?limit=200')
    .then(r => { renderV2ToolLog(r.entries || []); })
    .catch(() => { renderV2ToolLog([]); });
}
document.getElementById('v2ToolLogOutput').addEventListener('click', (ev) => {
  const cell = ev.target.closest('.tool-log-cell');
  if (!cell) return;
  const full = cell.dataset.full;
  const short = cell.dataset.short;
  if (cell.classList.contains('expanded')) {
    cell.classList.remove('expanded');
    cell.textContent = short;
  } else {
    cell.classList.add('expanded');
    cell.textContent = full;
  }
});

function renderV2Memory() {}
function loadV2Memory() {}

function formatWakeStatus(r) {
  if (!r || !r.ok) return '<span class="meta">加载失败</span>';
  const wc = r.wakeConfig || {};
  const lines = [];
  const mode = wc.mode === 'active' ? '活跃（任何消息都会唤醒）' : (wc.mode === 'diving' ? '潜水' : (wc.mode || '未知'));
  lines.push(`<div><b>模式：</b>${esc(mode)}</div>`);
  lines.push(`<div><b>无限期：</b>${wc.infinite ? '是' : '否'}</div>`);
  const safety = r.wakeSafety || {};
  const badge = safety.guaranteed ? '🟢 已保证' : '🔴 无保证';
  lines.push(`<div><b>唤醒保证：</b>${badge}${safety.stale ? '（配置较旧，未确认）' : ''}</div>`);
  let next = '';
  if (wc.mode === 'active' || wc.triggers?.anyMessage) {
    next = '任何新消息都会唤醒';
  } else if (wc.sleepUntil) {
    const until = new Date(wc.sleepUntil).getTime();
    const remain = until - Date.now();
    if (!Number.isFinite(remain)) next = '时间格式无效';
    else if (remain > 0) next = `约 ${Math.max(1, Math.round(remain / 1000))} 秒后（${new Date(wc.sleepUntil).toLocaleString()}）`;
    else next = '已到期，等待下一次唤醒';
  } else if (wc.infinite) {
    next = '无限期潜水，等待指定条件';
  } else {
    next = '未设置时间';
  }
  lines.push(`<div><b>下次唤醒：</b>${esc(next)}</div>`);
  const tr = wc.triggers || {};
  const conds = [];
  if (tr.atMention) conds.push('@');
  if (tr.nameMention) conds.push('名字');
  if (Array.isArray(tr.keywords) && tr.keywords.length) conds.push('关键词：' + tr.keywords.join('、'));
  if (Array.isArray(tr.speakerIds) && tr.speakerIds.length) conds.push('指定成员：' + tr.speakerIds.join('、'));
  if (tr.question) conds.push('提问');
  if (tr.poke) conds.push('拍一拍');
  if (tr.anyMessage) conds.push('任何消息');
  if (Number(tr.probability) > 0) conds.push('普通消息概率 ' + Number(tr.probability));
  lines.push(`<div><b>提前唤醒条件：</b>${conds.length ? esc(conds.join('；')) : '（无）'}</div>`);
  lines.push(`<div><b>最近唤醒原因：</b>${esc(r.lastWakeReason || '-')}</div>`);
  lines.push(`<div><b>唤醒次数：</b>${Number(wc.wakeCount) || 0}</div>`);
  if (wc.confirmedAt) {
    const ago = Math.max(0, Math.round((Date.now() - wc.confirmedAt) / 60000));
    lines.push(`<div><b>配置确认：</b>${ago} 分钟前（${esc(wc.confirmedBy || 'unknown')}）</div>`);
  }
  if (r.lastAiReplyAt) {
    const ago = Math.max(0, Math.round((Date.now() - r.lastAiReplyAt) / 60000));
    lines.push(`<div><b>上次发言：</b>${ago} 分钟前</div>`);
  }
  lines.push(`<div><b>未读：</b>${Number(r.unreadCount) || 0} 条</div>`);
  return '<div style="padding:8px">' + lines.join('') + '</div>';
}
let v2WakeStatusReqSeq = 0;
let v2InitPromptReqSeq = 0;

function loadV2WakeStatus() {
  const keyEl = document.getElementById('v2WakeKey');
  const msg = document.getElementById('v2WakeStatusMsg');
  const out = document.getElementById('v2WakeStatusOutput');
  if (!keyEl || !msg || !out) return;
  const key = keyEl.value.trim();
  if (!key) { msg.textContent = '请输入会话 key'; msg.className = 'meta err'; return; }
  const seq = ++v2WakeStatusReqSeq;
  msg.textContent = '加载中…';
  msg.className = 'meta';
  return api('/api/socialV2/state?key=' + encodeURIComponent(key))
    .then(r => {
      if (seq !== v2WakeStatusReqSeq || keyEl.value.trim() !== key) return;
      out.innerHTML = formatWakeStatus(r);
      msg.textContent = r.ok ? '✅ 已加载' : ('❌ ' + (r.error || '失败'));
      msg.className = r.ok ? 'meta ok' : 'meta err';
    })
    .catch(e => {
      if (seq !== v2WakeStatusReqSeq || keyEl.value.trim() !== key) return;
      msg.textContent = '❌ ' + (e.message || e);
      msg.className = 'meta err';
    });
}
document.getElementById('v2WakeStatusLoad')?.addEventListener('click', loadV2WakeStatus);

// ── 初始提示词（每个会话一份，只在 AI 首次唤醒时注入一次；单群编辑已集成至详情抽屉） ────────────────────
const v2InitPromptTextEl = document.getElementById('v2InitPromptText');
function v2InitPromptKeyValue() { return document.getElementById('v2InitPromptKey')?.value.trim() || ''; }
function setV2InitPromptMsg(text, kind) {
  const msg = document.getElementById('v2InitPromptMsg');
  if (!msg) return;
  msg.textContent = text;
  msg.className = 'meta' + (kind ? ' ' + kind : '');
}
function updateV2InitPromptCount() {
  const cnt = document.getElementById('v2InitPromptCount');
  if (cnt && v2InitPromptTextEl) cnt.textContent = String(v2InitPromptTextEl.value.length);
}
function applyV2InitPromptMax(maxChars) {
  const max = Math.round(Number(maxChars));
  if (!Number.isFinite(max) || max <= 0) return;
  const maxEl = document.getElementById('v2InitPromptMax');
  if (maxEl) maxEl.textContent = String(max);
  if (v2InitPromptTextEl) v2InitPromptTextEl.maxLength = max;
}
function renderV2InitPromptEntries(entries) {
  const box = document.getElementById('v2InitPromptList');
  if (!box) return;
  if (!Array.isArray(entries) || !entries.length) { box.textContent = '（还没有任何会话设置初始提示词）'; return; }
  box.innerHTML = entries.map((e) => {
    const when = Number(e.updatedAt) > 0 ? new Date(Number(e.updatedAt)).toLocaleString() : '未知时间';
    return `<div style="margin:3px 0"><code>${esc(e.key)}</code> · ${Number(e.chars) || 0} 字符 · ${esc(when)} <button class="small" data-init-prompt-key="${esc(e.key)}">编辑</button></div>`;
  }).join('');
}
async function loadV2InitialPrompt() {
  if (!v2InitPromptTextEl) return;
  const key = v2InitPromptKeyValue();
  const seq = ++v2InitPromptReqSeq;
  setV2InitPromptMsg('加载中…');
  try {
    const r = await api('/api/socialV2/initial-prompt' + (key ? '?key=' + encodeURIComponent(key) : ''));
    if (seq !== v2InitPromptReqSeq || v2InitPromptKeyValue() !== key) return;
    if (!r.ok) { setV2InitPromptMsg('❌ ' + (r.error || '失败'), 'err'); return; }
    applyV2InitPromptMax(r.maxChars);
    const readOnly = r.writable === false;
    if (!key) {
      renderV2InitPromptEntries(r.entries);
      setV2InitPromptMsg(readOnly ? '⚠️ 文件不可写（只读降级），只显示已有内容' : `✅ 共 ${(r.entries || []).length} 条`, readOnly ? 'err' : 'ok');
      return;
    }
    v2InitPromptTextEl.value = r.text || '';
    updateV2InitPromptCount();
    const listEl = document.getElementById('v2InitPromptList');
    if (listEl) {
      listEl.textContent = r.exists
        ? '该会话已设置初始提示词；再点「保存」会覆盖。'
        : '该会话还没有设置初始提示词；填写后点「保存」新建。';
    }
    if (readOnly) setV2InitPromptMsg('⚠️ 文件不可写（只读降级）：能看不能存', 'err');
    else setV2InitPromptMsg(r.exists ? '✅ 已加载' : '（空）', r.exists ? 'ok' : '');
  } catch (e) {
    if (seq !== v2InitPromptReqSeq || v2InitPromptKeyValue() !== key) return;
    setV2InitPromptMsg('❌ ' + (e.message || e), 'err');
  }
}
async function saveV2InitialPrompt() {
  if (!v2InitPromptTextEl) return;
  const key = v2InitPromptKeyValue();
  if (!key) { setV2InitPromptMsg('请输入会话 key（group:群号 或 private:QQ号）', 'err'); return; }
  setV2InitPromptMsg('保存中…');
  try {
    const r = await api('/api/socialV2/initial-prompt', 'POST', { key, text: v2InitPromptTextEl.value });
    if (!r.ok) { setV2InitPromptMsg('❌ ' + (r.error || '失败'), 'err'); return; }
    applyV2InitPromptMax(r.maxChars);
    if (r.deleted) {
      v2InitPromptTextEl.value = '';
      updateV2InitPromptCount();
      setV2InitPromptMsg('✅ 内容为空，已删除该会话的初始提示词', 'ok');
    } else {
      setV2InitPromptMsg(`✅ 已保存（${r.chars} 字符），该会话下一次首次唤醒时注入`, 'ok');
    }
  } catch (e) {
    setV2InitPromptMsg('❌ ' + (e.message || e), 'err');
  }
}
document.getElementById('v2InitPromptLoad')?.addEventListener('click', loadV2InitialPrompt);
document.getElementById('v2InitPromptSave')?.addEventListener('click', saveV2InitialPrompt);
document.getElementById('v2InitPromptClear')?.addEventListener('click', async () => {
  const key = v2InitPromptKeyValue();
  if (!key) { setV2InitPromptMsg('请输入会话 key', 'err'); return; }
  if (!(await uiConfirm(`确定删除 ${key} 的初始提示词？`))) return;
  try {
    const r = await api('/api/socialV2/initial-prompt', 'POST', { key, delete: true });
    if (!r.ok) { setV2InitPromptMsg('❌ ' + (r.error || '失败'), 'err'); return; }
    if (v2InitPromptTextEl) v2InitPromptTextEl.value = '';
    updateV2InitPromptCount();
    setV2InitPromptMsg('✅ 已删除', 'ok');
  } catch (e) {
    setV2InitPromptMsg('❌ ' + (e.message || e), 'err');
  }
});
v2InitPromptTextEl?.addEventListener('input', updateV2InitPromptCount);
document.getElementById('v2InitPromptList')?.addEventListener('click', (ev) => {
  const btn = ev.target.closest('button[data-init-prompt-key]');
  if (!btn) return;
  const kEl = document.getElementById('v2InitPromptKey');
  if (kEl) kEl.value = btn.dataset.initPromptKey || '';
  loadV2InitialPrompt();
});

async function loadV2SessionOptions() {
  const sel = document.getElementById('v2SessionSelect');
  if (!sel) return;
  const prev = sel.value;
  try {
    const r = await api('/api/status');
    const groups = Array.isArray(r.allowGroups) ? r.allowGroups : [];
    const privates = Array.isArray(r.allowPrivate) ? r.allowPrivate : [];
    const options = [{ value: '', label: '选择白名单群/私聊…' }];
    const getName = (k) => (typeof getLiveSessionDisplayName === 'function' ? getLiveSessionDisplayName(k) : '');
    for (const g of groups) {
      const k = 'group:' + g;
      const dn = getName(k);
      options.push({ value: k, label: dn ? `群 ${dn} (${g})` : `群 ${g}` });
    }
    for (const p of privates) {
      const k = 'private:' + p;
      const dn = getName(k);
      options.push({ value: k, label: dn ? `私聊 ${dn} (${p})` : `私聊 ${p}` });
    }
    sel.innerHTML = options.map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('');
    if (prev && options.some((o) => o.value === prev)) sel.value = prev;
  } catch (e) {
    sel.innerHTML = '<option value="">无法加载白名单</option>';
  }
}
document.getElementById('v2SessionRefresh')?.addEventListener('click', loadV2SessionOptions);
document.getElementById('v2SessionSelect')?.addEventListener('change', (ev) => {
  const key = ev.target.value;
  if (!key) return;
  const stEl = document.getElementById('v2StateKey');
  if (stEl) stEl.value = key;
  const v2MemKeyEl = document.getElementById('v2MemoryKey');
  if (v2MemKeyEl) v2MemKeyEl.value = key;
  const wkEl = document.getElementById('v2WakeKey');
  if (wkEl) wkEl.value = key;
  const ipEl = document.getElementById('v2InitPromptKey');
  if (ipEl) ipEl.value = key;
});

// 发言模式保存栏：仅在 data-v2-config-scope 范围内有未保存修改时浮出
function animateSaveBarFlag(bar, cls, on) {
  if (!bar || !bar.classList) return;
  const wasVisible = bar.classList.contains('is-dirty') || bar.classList.contains('is-saved');
  if (on) {
    if (bar.__lgCloseTimer) {
      clearTimeout(bar.__lgCloseTimer);
      bar.__lgCloseTimer = 0;
    }
    bar.classList.remove('is-closing');
    bar.classList.add(cls);
    return;
  }
  bar.classList.remove(cls);
  const stillVisible = bar.classList.contains('is-dirty') || bar.classList.contains('is-saved');
  if (wasVisible && !stillVisible) {
    const root = document.documentElement;
    const variant = root?.dataset?.themeVariant || '';
    const skipAnim = Boolean(root?.classList?.contains('spring-reduced-motion') || variant === 'google-dark' || variant === 'google-light');
    if (skipAnim) {
      bar.classList.remove('is-closing');
      return;
    }
    bar.classList.add('is-closing');
    if (bar.__lgCloseTimer) clearTimeout(bar.__lgCloseTimer);
    bar.__lgCloseTimer = setTimeout(() => {
      bar.__lgCloseTimer = 0;
      bar.classList.remove('is-closing');
    }, 185);
  }
}
if (typeof window !== 'undefined') {
  window.__lgAnimateSaveBarFlag = animateSaveBarFlag;
}

const v2Dirty = new Set();
const V2_SELF_SAVING_CONTROL_IDS = new Set([
  'v2PreSleepWaitCardMin',
  'v2PreSleepWaitMin',
  'v2MessageMergeWaitSec',
  'v2MessageMergeMaxWaitSec',
  'v2GroupWelcomeMode',
  'v2GroupWelcomeTemplate',
  'v2LockAgentWakeOverride',
]);
let __v2ScopedAutoSaveTimer = null;
function syncV2SaveBar() {
  const bar = document.getElementById('v2SaveBar');
  const hint = document.getElementById('v2DirtyHint');
  if (!bar) return;
  const showFailureBar = v2AutoSaveFailed && v2Dirty.size > 0;
  animateSaveBarFlag(bar, 'is-dirty', showFailureBar);
  if (hint) {
    hint.textContent = showFailureBar ? `自动保存失败（${v2Dirty.size} 项待重试）` : '';
  }
  updateV2PromptOverheadCard();
}
function scheduleScopedV2AutoSave(delayMs = 300) {
  if (__v2ScopedAutoSaveTimer) clearTimeout(__v2ScopedAutoSaveTimer);
  __v2ScopedAutoSaveTimer = setTimeout(async () => {
    __v2ScopedAutoSaveTimer = null;
    const ok = await saveV2Config({ silentAutoSave: true });
    if (ok) {
      v2Dirty.clear();
    }
    syncV2SaveBar();
  }, delayMs);
}
function onV2ConfigEdit(ev) {
  if (ev && ev.type === 'change') ev.__v2AutoSaveHandled = true;
  if (typeof window !== 'undefined' && (window.__v2HydratingForm || window.__cgHydratingForm)) return;
  const el = ev.target;
  if (!el || !el.closest || !el.closest('#section-social-v2')) return;
  if (!el.matches('input,select,textarea')) return;
  if (el.dataset?.noAutosave === '1') return;
  if (V2_SELF_SAVING_CONTROL_IDS.has(el.id)) {
    updateV2PromptOverheadCard();
    return;
  }
  if (el.closest('#cgEditPanel, .wake-slider-bar, #v2SmartChimeSection, #v2FeatureHub, #v2GroupProactivePage, #v2OwnerProactivePage, #v2MusicConfigPage, #v2PresetEditorBar')) {
    updateV2PromptOverheadCard();
    return;
  }
  if (el.closest('[data-v2-config-scope]')) {
    if (el.id === 'v2RecProb') {
      const ps = document.getElementById('v2ProbSlider');
      if (ps) ps.value = String(Math.min(30, Math.max(0, Math.round((Number(el.value) || 0) * 100))));
    } else if (el.id === 'v2MaxWakeHour') {
      const hs = document.getElementById('v2HourLimitSlider');
      if (hs) hs.value = String(Math.min(60, Math.max(5, Math.round(Number(el.value) || 12))));
    } else if (el.id === 'v2StickerSendProb') {
      const ss = document.getElementById('v2StickerProbSlider');
      if (ss) ss.value = String(Math.min(100, Math.max(0, Math.round((Number(el.value) || 0) * 100))));
    }
    v2Dirty.add(el.id || el.dataset.v2Tool || el.name || 'v2');
    updateV2PromptOverheadCard();
    const type = String(el.type || '').toLowerCase();
    const isImmediateControl = el.tagName === 'SELECT' || type === 'checkbox' || type === 'radio' || type === 'range';
    if (ev.type === 'input' && isImmediateControl) return;
    scheduleScopedV2AutoSave(ev.type === 'input' ? 550 : 280);
  } else {
    updateV2PromptOverheadCard();
  }
}
document.getElementById('section-social-v2')?.addEventListener('input', onV2ConfigEdit);
document.getElementById('section-social-v2')?.addEventListener('change', onV2ConfigEdit);
async function saveV2ConfigAndClear() {
  if (__v2ScopedAutoSaveTimer) {
    clearTimeout(__v2ScopedAutoSaveTimer);
    __v2ScopedAutoSaveTimer = null;
  }
  const ok = await saveV2Config();
  if (ok) {
    v2Dirty.clear();
    v2AutoSaveFailed = false;
    const bar = document.getElementById('v2SaveBar');
    animateSaveBarFlag(bar, 'is-saved', true);
    syncV2SaveBar();
    setTimeout(() => {
      animateSaveBarFlag(bar, 'is-saved', false);
      const msg = document.getElementById('v2ConfigMsg');
      if (msg) msg.textContent = '';
    }, 1600);
  } else {
    syncV2SaveBar();
  }
}

document.getElementById('v2ConfigSave').addEventListener('click', saveV2ConfigAndClear);
document.getElementById('v2ConfigSaveTop').addEventListener('click', saveV2ConfigAndClear);
document.getElementById('v2ConfigRevert')?.addEventListener('click', async () => {
  if (__v2ScopedAutoSaveTimer) {
    clearTimeout(__v2ScopedAutoSaveTimer);
    __v2ScopedAutoSaveTimer = null;
  }
  v2Dirty.clear();
  v2AutoSaveFailed = false;
  await loadV2Config();
  syncV2SaveBar();
  showConsoleToast('↩ 已重新读取并恢复已保存参数');
});
document.getElementById('voiceRefreshBtn').addEventListener('click', () => loadVoiceLibrary(true));
document.getElementById('voiceSendBtn').addEventListener('click', sendVoiceFromConsole);
async function refreshV2Activity() {
  try {
    const r = await api('/api/socialV2/activity');
    const el = document.getElementById('v2ActivityStatus');
    el.textContent = r.paused ? '已暂停' : '运行中';
    el.className = 'v2-run-pill ' + (r.paused ? 'err' : 'ok');
    const pauseBtn = document.getElementById('v2PauseBtn');
    const resumeBtn = document.getElementById('v2ResumeBtn');
    if (pauseBtn) pauseBtn.hidden = !!r.paused;
    if (resumeBtn) resumeBtn.hidden = !r.paused;
  } catch {}
}
document.getElementById('v2PauseBtn').addEventListener('click', async () => {
  await api('/api/socialV2/activity', 'POST', { paused: true });
  refreshV2Activity();
});
document.getElementById('v2ResumeBtn').addEventListener('click', async () => {
  await api('/api/socialV2/activity', 'POST', { paused: false });
  refreshV2Activity();
});
document.getElementById('v2ResetBtn')?.addEventListener('click', async () => {
  if (!(await uiConfirm('确定重置二代 AI 状态？\n将清空所有二代会话、唤醒配置、未读消息和定时器；工具调用日志会保留。'))) return;
  const r = await api('/api/socialV2/reset', 'POST', {});
  const msg = document.getElementById('v2ConfigMsg');
  const txt = r.ok ? '✅ 已重置二代状态' : ('❌ ' + (r.error || '失败'));
  if (msg) {
    msg.textContent = txt;
    msg.className = r.ok ? 'meta ok' : 'meta err';
  }
  if (typeof showConsoleToast === 'function') showConsoleToast(txt);
  refreshV2Activity();
  if (typeof refreshSessions === 'function') void refreshSessions();
  const allOut = document.getElementById('v2AllStatesOutput');
  if (allOut) allOut.textContent = '（全部会话状态：空）';
  const stOut = document.getElementById('v2StateOutput');
  if (stOut) stOut.textContent = '（空）';
});
document.getElementById('v2StateView')?.addEventListener('click', viewV2State);
document.getElementById('v2ForceWake')?.addEventListener('click', async () => {
  const key = document.getElementById('v2StateKey')?.value.trim() || '';
  if (!key) { uiAlert('请输入会话 key'); return; }
  const r = await api('/api/socialV2/wake', 'POST', { key, reason: 'admin' });
  const msg = document.getElementById('v2ConfigMsg');
  const txt = r.ok ? '✅ 已发送唤醒' : ('❌ ' + (r.error || '失败'));
  if (msg) {
    msg.textContent = txt;
    msg.className = r.ok ? 'meta ok' : 'meta err';
  }
  if (typeof showConsoleToast === 'function') showConsoleToast(txt);
});
document.getElementById('v2StatesList')?.addEventListener('click', async () => {
  const r = await api('/api/socialV2/states');
  const allOut = document.getElementById('v2AllStatesOutput');
  if (allOut) allOut.textContent = JSON.stringify(r.conversations || [], null, 2);
});
document.getElementById('v2FeedbackLoad').addEventListener('click', async () => {
  const r = await api('/api/socialV2/feedback');
  document.getElementById('v2FeedbackOutput').textContent = JSON.stringify(r.entries || [], null, 2);
});
document.getElementById('v2FeedbackClear').addEventListener('click', async () => {
  if (!(await uiConfirm('确定清空全部 AI 反馈？'))) return;
  const r = await api('/api/socialV2/feedback-clear', 'POST', {});
  const msg = document.getElementById('v2FeedbackMsg');
  msg.textContent = r.ok ? '✅ 已清空' : ('❌ ' + (r.error || '失败'));
  msg.className = r.ok ? 'meta ok' : 'meta err';
  if (r.ok) document.getElementById('v2FeedbackOutput').textContent = '（空）';
});
document.getElementById('v2ToolLogLoad').addEventListener('click', async () => {
  const msg = document.getElementById('v2ToolLogMsg');
  msg.textContent = '';
  await loadV2ToolLog();
});
document.getElementById('v2ToolLogClear').addEventListener('click', async () => {
  if (!(await uiConfirm('确定清空全部工具调用日志？'))) return;
  const r = await api('/api/socialV2/tool-log/clear', 'POST', {});
  const msg = document.getElementById('v2ToolLogMsg');
  msg.textContent = r.ok ? '✅ 已清空' : ('❌ ' + (r.error || '失败'));
  msg.className = r.ok ? 'meta ok' : 'meta err';
  renderV2ToolLog([]);
});


// ── 发言模式：全部功能开关面板（拨动即保存、分类/状态筛选与搜索） ──────────────
const V2_HUB_CATS = [
  { id: 'trigger', name: '群聊触发与互动', desc: '主动冒泡、蹲守、复读与入群欢迎。', icon: '<path d="M21 14.5a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>' },
  { id: 'memory', name: '记忆与黑话', desc: '黑话词库注入与唤醒参数引导。', icon: '<ellipse cx="12" cy="5.5" rx="8" ry="2.8"/><path d="M4 5.5v6c0 1.6 3.6 2.8 8 2.8s8-1.2 8-2.8v-6"/><path d="M4 11.5v6c0 1.6 3.6 2.8 8 2.8s8-1.2 8-2.8v-6"/>' },
  { id: 'media', name: '表情与多媒体', desc: '收藏表情、语音条与求真跑团。', icon: '<circle cx="12" cy="12" r="9"/><path d="M8.5 14.5a4.5 4.5 0 0 0 7 0M9 9.5h.01M15 9.5h.01"/>' },
  { id: 'tools', name: 'AI 工具', desc: '关闭可省 Token，重启 AGY 生效。', icon: '<path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18v3h3l6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.5-.5-.5-2.5z"/>' },
];
const V2_HUB_COST_LABEL = { high: '高耗', mid: '中耗', low: '低耗', zero: '0 Token' };
const V2_HUB_FEATURES = [
  { id: 'proactive', cat: 'trigger', name: '群聊主动冒泡', cost: 'high', short: '在已开启的群里按概率主动开话题', desc: '在已开启的群里，冷场一段时间后按概率主动开话题。点右侧齿轮按白名单群独立开关。', el: 'v2ProactiveEnabled', body: (on) => ({ proactive: { enabled: on } }) },
  { id: 'proactiveOwner', cat: 'trigger', name: '管理员私聊主动搭话', cost: 'mid', short: '私聊冷场后主动找你搭话', desc: '仅在你（ownerQQ）的 QQ 私聊冷场一段时间后主动找你聊天或问候近况，不打扰其他好友，可独立于群聊冒泡开启。', el: 'v2ProactiveOwnerPrivate', body: (on) => ({ proactive: { ownerPrivateEnabled: on } }) },
  { id: 'preSleep', cat: 'trigger', name: '结束前蹲守', cost: 'high', short: '回合结束前等一下续话', desc: '回合结束前多等一会儿看有没有人接话，对话更连贯但会拉长占用。', el: 'v2PreSleepWaitEnabled', body: (on) => ({ wake: { preSleepWaitEnabled: on } }), extra: 'preSleep' },
  { id: 'recQuestion', cat: 'trigger', name: '提问唤醒', cost: 'mid', short: '群里有人提问时主动唤醒', desc: '群里出现疑似提问时也唤醒猫猫回答。', el: 'v2RecQuestion', body: (on) => ({ wake: { recommendedQuestion: on } }) },
  { id: 'recPoke', cat: 'trigger', name: '拍一拍唤醒', cost: 'low', short: '被拍一拍时唤醒回应', desc: '有人拍一拍猫猫时唤醒回应。', el: 'v2RecPoke', body: (on) => ({ wake: { recommendedPoke: on } }) },
  { id: 'burst', cat: 'trigger', name: '多条连发', cost: 'low', short: '一次回复按间隔分条发出', desc: '允许一次回复拆成多条，带真人化间隔依次发出。', el: 'v2BurstEnabled', body: (on) => ({ send: { burstEnabled: on } }) },
  { id: 'repeat', cat: 'trigger', name: '跟风复读', cost: 'zero', short: '多人同句时零耗时跟风复读', desc: '3 位以上群友连发相同短句时由网关直接复读一句，单群 3 分钟冷却。', el: 'v2RepeatChainEnabled', body: (on) => ({ repeatChain: { enabled: on } }) },
  { id: 'welcome', cat: 'trigger', name: '新人入群欢迎', cost: 'zero', short: '新群友进群时自动欢迎', desc: '自动欢迎新群友，单群 60 秒冷却；可选 0 Token 模板或 AI 人设欢迎。', el: 'v2GroupWelcomeEnabled', body: (on) => ({ groupWelcome: { enabled: on } }), extra: 'welcome' },
  { id: 'longForward', cat: 'trigger', name: '长回复合并转发', cost: 'zero', short: '长文本自动打包合并转发', desc: '回复超过 280 字或 8 行时打包成合并转发卡片，避免刷屏。', el: 'v2LongForwardEnabled', body: (on) => ({ longForward: { enabled: on } }) },
  { id: 'reminders', cat: 'trigger', name: '持久化每日闹钟与定时提醒', cost: 'zero', short: '聊天一句话设跨重启定时提醒', desc: '直接对猫猫说「每天 7:30 叫我起床」即可写入本地持久化闹钟，跨会话/重启不掉，平时 0 Token 消耗，到点自动唤醒。', el: 'v2RemindersEnabled', body: (on) => ({ tools: { reminders: on } }) },
  { id: 'messageMerge', cat: 'trigger', name: '对话合并（防抖等待）', cost: 'zero', short: '防抖合并连发消息再回复', desc: '收到消息后先等待几秒，期间连发的多条消息会自动顺延并一并交给猫猫，避免拆开刷屏并节省额度。', el: 'v2MessageMergeEnabled', body: (on) => ({ wake: { messageMergeEnabled: on } }), extra: 'messageMerge' },
  { id: 'slangInject', cat: 'memory', name: '黑话词库注入', cost: 'mid', short: '将已确认群黑话注入上下文', desc: '把已确认的群黑话注入聊天上下文，让猫猫听得懂梗。', slang: 'enabled' },
  { id: 'slangExtract', cat: 'memory', name: '后台自动学黑话', cost: 'high', short: '定期从群聊提取候选黑话', desc: '定时开后台学习会话，从群聊里提取疑似黑话候选。', slang: 'autoExtract' },
  { id: 'slangResearch', cat: 'memory', name: '黑话自动联网研究', cost: 'high', short: '自动联网查释义供你确认', desc: '候选词达到阈值后自动联网查含义，结果回到黑话词库待你确认。', slang: 'autoResearch' },
  { id: 'slangAutoConfirm', cat: 'memory', name: '黑话自动确认入库', cost: 'mid', short: '研究确认后自动生效注入聊天', desc: '自动联网研究确认有明确释义且非高风险词条后，自动置为已确认并生效（完整模式默认开启）。', slang: 'autoConfirm' },
  { id: 'recs', cat: 'memory', name: '唤醒推荐值引导', cost: 'mid', short: '在提示词附带潜水与唤醒参考', desc: '在提示词里附带推荐的潜水/唤醒参数；关闭后猫猫完全自主判断。', el: 'v2ProvideRecommendations', body: (on) => ({ provideRecommendations: on }) },
  { id: 'sticker', cat: 'media', name: '表情包体系', cost: 'mid', short: '识别并发送群聊表情包', desc: '同步 QQ 收藏表情，让猫猫能看懂并发送表情包。', el: 'v2StickerEnabled', body: (on) => ({ sticker: { enabled: on } }) },
  { id: 'stickerBuiltin', cat: 'media', name: '启用内置表情包', cost: 'low', short: '附带插件内置三套表情包', desc: '启用插件自带内置表情（哈基米 / Gemini猫娘 / Flash）；关闭后仅用自定义目录与 QQ 收藏。', el: 'v2StickerIncludeBuiltin', body: (on) => ({ sticker: { includeBuiltinStickers: on } }) },
  { id: 'voiceTts', cat: 'media', name: 'AI 语音条合成 (TTS)', cost: 'low', short: '把回复合成为 QQ 语音条', desc: '默认内置免费 Edge-TTS，让猫猫把口语念成 QQ 语音条发出（支持豆包 / Fish Audio Drama 3 / Gemini / BreezeBlue / GPT-SoVITS）。', el: 'v2TtsEnabled', body: (on) => ({ voice: { tts: { enabled: on } } }) },
  { id: 'music', cat: 'media', name: '网易云 / QQ 音乐听歌与点歌', cost: 'low', short: '原生听歌识旋律歌词，也能搜歌发音乐卡片', desc: '解析网易云音乐与 QQ 音乐长短链/分享卡片，截取精华音轨供猫猫原生多模态收听旋律唱腔（附双语歌词与热评），同时支持猫猫主动搜歌发音乐卡片。点右侧齿轮配置试听参数与可选 VIP Cookie。', el: 'v2MusicEnabled', body: (on) => ({ tools: { music: on } }) },
  { id: 'factCheck', cat: 'media', name: '基米求真（辟谣检测）', cost: 'low', short: '联网核验消息/图片真伪', desc: '引用消息/图片/合并转发说「基米求真」自动联网核验辟谣，支持可选自动嗅探与 24h 零 Token 缓存。', el: 'v2FcEnabled', body: (on) => ({ factCheck: { enabled: on } }) },
  { id: 'trpgDice', cat: 'media', name: 'TRPG 跑团骰娘 & AI KP', cost: 'low', short: '支持骰点指令与 AI 带团', desc: '零 Token 真随机指令（.r/.ra/.sc/.st/.coc/.dnd/.jrrp）+ 大成功/大失败人设吐槽 + AI 带团工具。', el: 'v2TrpgEnabled', body: (on) => ({ trpg: { enabled: on } }) },
  { id: 'stickerPrompt', cat: 'media', name: '表情摘要注入提示词', cost: 'mid', short: '附带常用表情摘要提高命中率', desc: '每次唤醒附带常用表情摘要，发表情更准但会增加提示词体积。', el: 'v2StickerIncludePrompt', body: (on) => ({ sticker: { includeInPrompt: on } }) },
  { id: 'stickerCollect', cat: 'media', name: 'AI 收藏表情', cost: 'low', short: '自动收藏群友常用表情', desc: '猫猫偶尔收藏群友发的表情并写简短备注。', el: 'v2StickerCollectEnabled', body: (on) => ({ sticker: { collect: { enabled: on } } }) },
];
let v2HubTab = 'trigger';
let v2HubFilter = 'all';
let v2HubQuery = '';
let v2HubSlangCfg = null;

function v2HubToolFeatures() {
  return Array.from(document.querySelectorAll('#section-social-v2 [data-v2-tool]')).map((input) => {
    const label = input.closest('label');
    const key = input.dataset.v2Tool;
    return {
      id: 'tool:' + key,
      cat: 'tools',
      tool: true,
      name: label?.querySelector('b')?.textContent?.trim() || key,
      cost: key === 'setStickerRemark' ? 'high' : 'low',
      desc: label?.querySelector('.meta')?.textContent?.trim() || '',
      input,
      body: (on) => ({ tools: { [key]: on } }),
    };
  });
}

function v2HubAllFeatures() {
  return [...V2_HUB_FEATURES, ...v2HubToolFeatures()];
}

function v2HubIsOn(f) {
  if (f.slang) return v2HubSlangCfg ? v2HubSlangCfg[f.slang] === true : false;
  const el = f.input || document.getElementById(f.el);
  return Boolean(el && el.checked);
}

function v2HubMatches(f) {
  if (!v2HubQuery && v2HubTab && v2HubTab !== 'all' && f.cat !== v2HubTab) return false;
  const on = v2HubIsOn(f);
  if (v2HubFilter === 'high' && f.cost !== 'high') return false;
  if (v2HubFilter === 'on' && !on) return false;
  if (v2HubFilter === 'off' && on) return false;
  if (v2HubQuery) {
    const hay = `${f.name} ${f.desc} ${f.id}`.toLowerCase();
    if (!hay.includes(v2HubQuery)) return false;
  }
  return true;
}

let __v2HubLastTabsHtml = '';
let __v2HubLastFiltersHtml = '';
let __v2HubLastBodySig = '';
let __v2HubLastSlangHtml = '';

function v2HubMergeConfigPatch(target, src) {
  for (const [k, v] of Object.entries(src || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      if (!target[k] || typeof target[k] !== 'object' || Array.isArray(target[k])) target[k] = {};
      v2HubMergeConfigPatch(target[k], v);
    } else {
      target[k] = v;
    }
  }
  return target;
}

function v2HubCardHtml(f) {
  const on = v2HubIsOn(f);
  const title = f.tool ? `<code>${esc(f.name)}</code>` : `<strong>${esc(f.name)}</strong>`;
  const descStr = String(f.desc || '').trim();
  const shortStr = String(f.short || descStr).trim();
  const needInfo = descStr.length > shortStr.length || descStr.length > 20;
  const infoTag = needInfo
    ? `<span class="v2-feat-info" tabindex="0" title="${esc(descStr)}" aria-label="${esc(descStr)}">ⓘ</span>`
    : '';
  return `<div class="v2-feat${on ? '' : ' is-off'}" data-feat-id="${esc(f.id)}">`
    + `<div class="v2-feat-main"><div class="v2-feat-top">${title}<span class="v2-feat-cost ${f.cost}">${V2_HUB_COST_LABEL[f.cost] || ''}</span></div>`
    + `<div class="v2-feat-desc-row"><div class="v2-feat-desc" title="${esc(descStr)}">${esc(shortStr)}</div>${infoTag}</div><div class="v2-feat-extra"></div></div>`
    + (f.id === 'proactive' ? '<button type="button" class="v2-group-gear" data-open-proactive-groups aria-label="分群主动冒泡设置" title="按群独立设置主动冒泡" aria-controls="v2GroupProactivePage"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" aria-hidden="true"><path d="m10 2-.5 2.4-2 .9-2.2-.8-2 3.5L5 9.6v2.8L3.3 14l2 3.5 2.2-.8 2 .9.5 2.4h4l.5-2.4 2-.9 2.2.8 2-3.5-1.7-1.6V9.6L20.7 8l-2-3.5-2.2.8-2-.9L14 2z"/><circle cx="12" cy="11" r="3"/></svg></button>' : '')
    + (f.id === 'proactiveOwner' ? '<button type="button" class="v2-group-gear" data-open-proactive-owner aria-label="管理员私聊主动搭话调试" title="打开作息权重与事件闹钟调试页" aria-controls="v2OwnerProactivePage"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" aria-hidden="true"><path d="m10 2-.5 2.4-2 .9-2.2-.8-2 3.5L5 9.6v2.8L3.3 14l2 3.5 2.2-.8 2 .9.5 2.4h4l.5-2.4 2-.9 2.2.8 2-3.5-1.7-1.6V9.6L20.7 8l-2-3.5-2.2.8-2-.9L14 2z"/><circle cx="12" cy="11" r="3"/></svg></button>' : '')
    + (f.id === 'music' ? '<button type="button" class="v2-group-gear" data-open-music-config aria-label="网易云与 QQ 音乐设置" title="配置试听截取时长、可选 VIP Cookie 与链接测试" aria-controls="v2MusicConfigPage"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" aria-hidden="true"><path d="m10 2-.5 2.4-2 .9-2.2-.8-2 3.5L5 9.6v2.8L3.3 14l2 3.5 2.2-.8 2 .9.5 2.4h4l.5-2.4 2-.9 2.2.8 2-3.5-1.7-1.6V9.6L20.7 8l-2-3.5-2.2.8-2-.9L14 2z"/><circle cx="12" cy="11" r="3"/></svg></button>' : '')
    + `<label class="v2-switch" title="${on ? '点击关闭' : '点击开启'}"><input type="checkbox" role="switch" aria-checked="${on ? 'true' : 'false'}" data-feat-toggle="${esc(f.id)}"${on ? ' checked' : ''} aria-label="${esc(f.name)}"><span></span></label>`
    + '</div>';
}

function v2HubMountWelcomeExtra(container) {
  const slot = container.querySelector('[data-feat-id="welcome"] .v2-feat-extra');
  const modeEl = document.getElementById('v2GroupWelcomeMode');
  const tplEl = document.getElementById('v2GroupWelcomeTemplate');
  if (!slot || !modeEl || !tplEl) return;
  modeEl.style.minWidth = '150px';
  tplEl.style.minWidth = '160px';
  tplEl.style.flex = '1';
  slot.append(modeEl, tplEl);
}

function v2HubBindToggles(container) {
  if (!container || container.__v2HubDelegated) return;
  container.__v2HubDelegated = true;
  container.addEventListener('change', (ev) => {
    const input = ev.target?.closest?.('[data-feat-toggle]');
    if (!input) return;
    input.setAttribute('aria-checked', String(input.checked));
    const id = input.dataset.featToggle;
    const f = v2HubAllFeatures().find((item) => item.id === id);
    if (f) void v2HubToggle(f, input);
  });
  container.addEventListener('click', (ev) => {
    const groupBtn = ev.target?.closest?.('[data-hub-group-toggle]');
    if (!groupBtn) return;
    const catId = groupBtn.dataset.hubGroupToggle;
    if (catId) void v2HubToggleGroup(catId, groupBtn);
  });
}

let v2HubWelcomeStash = null;
let v2HubMessageMergeStash = null;
let v2HubPreSleepStash = null;

function formatPreSleepHintText(minVal) {
  const secs = Math.round(minVal * 60);
  return minVal < 1 ? `${secs}秒` : `${minVal}分钟 (${secs}秒)`;
}

function syncPreSleepWaitUi(minVal) {
  const advEl = document.getElementById('v2PreSleepWaitMin');
  const cardEl = document.getElementById('v2PreSleepWaitCardMin');
  const hintEl = document.getElementById('v2PreSleepWaitCardHint');
  if (advEl) advEl.value = String(minVal);
  if (cardEl) cardEl.value = String(minVal);
  if (hintEl) hintEl.textContent = formatPreSleepHintText(minVal);
}

// 重绘前把欢迎模式/模板控件收回原位，避免 innerHTML 重写时把带事件的原始控件一起销毁。
function v2HubStashWelcomeExtra() {
  const modeEl = document.getElementById('v2GroupWelcomeMode');
  const tplEl = document.getElementById('v2GroupWelcomeTemplate');
  if (!modeEl || !tplEl) return;
  if (!v2HubWelcomeStash) v2HubWelcomeStash = modeEl.parentElement;
  if (v2HubWelcomeStash && modeEl.parentElement !== v2HubWelcomeStash) v2HubWelcomeStash.append(modeEl, tplEl);
}

// 重绘前把对话合并的等待秒数控件收回原位并隐藏，避免被 innerHTML 销毁。
function v2HubStashMessageMergeExtra() {
  const wrap = document.getElementById('v2MessageMergeExtraWrap');
  if (!wrap) return;
  if (!v2HubMessageMergeStash) v2HubMessageMergeStash = wrap.parentElement;
  wrap.hidden = true;
  if (v2HubMessageMergeStash && wrap.parentElement !== v2HubMessageMergeStash) v2HubMessageMergeStash.append(wrap);
}

function v2HubMountMessageMergeExtra(container) {
  const slot = container.querySelector('[data-feat-id="messageMerge"] .v2-feat-extra');
  const wrap = document.getElementById('v2MessageMergeExtraWrap');
  if (!slot || !wrap) return;
  wrap.hidden = false;
  slot.append(wrap);
}

// 重绘前把结束前蹲守的时长控件收回原位并隐藏，避免被 innerHTML 销毁。
function v2HubStashPreSleepExtra() {
  const wrap = document.getElementById('v2PreSleepExtraWrap');
  if (!wrap) return;
  if (!v2HubPreSleepStash) v2HubPreSleepStash = wrap.parentElement;
  wrap.hidden = true;
  if (v2HubPreSleepStash && wrap.parentElement !== v2HubPreSleepStash) v2HubPreSleepStash.append(wrap);
}

function v2HubMountPreSleepExtra(container) {
  const slot = container.querySelector('[data-feat-id="preSleep"] .v2-feat-extra');
  const wrap = document.getElementById('v2PreSleepExtraWrap');
  if (!slot || !wrap) return;
  wrap.hidden = false;
  slot.append(wrap);
}

let __v2HubLastStructSig = '';

function v2HubSyncCardNodeState(card, f) {
  if (!card || !f) return;
  const on = v2HubIsOn(f);
  card.classList.toggle('is-off', !on);
  const sw = card.querySelector('label.v2-switch');
  if (sw) sw.title = on ? '点击关闭' : '点击开启';
  const inp = card.querySelector('[data-feat-toggle]');
  if (inp) {
    if (inp.checked !== on) inp.checked = on;
    inp.setAttribute('aria-checked', on ? 'true' : 'false');
  }
}

function v2HubPatchFeatListInPlace(gridEl, feats) {
  if (!gridEl || !Array.isArray(feats)) return false;
  const cards = Array.from(gridEl.children).filter((el) => el && el.classList && el.classList.contains('v2-feat'));
  if (cards.length !== feats.length) return false;
  for (let i = 0; i < feats.length; i += 1) {
    if (cards[i].dataset.featId !== feats[i].id) return false;
  }
  for (let i = 0; i < feats.length; i += 1) {
    v2HubSyncCardNodeState(cards[i], feats[i]);
  }
  return true;
}

function renderV2FeatureHub({ animate = false, force = false } = {}) {
  const body = document.getElementById('v2HubBody');
  if (!body) {
    renderSlangQuickSwitches();
    return;
  }
  v2HubBindToggles(body);
  const all = v2HubAllFeatures();
  const totalEl = document.getElementById('v2HubTotal');
  if (totalEl) totalEl.textContent = String(all.length);

  if (!V2_HUB_CATS.some((c) => c.id === v2HubTab)) {
    v2HubTab = V2_HUB_CATS[0].id;
  }
  const tabsEl = document.getElementById('v2HubTabs');
  if (tabsEl) {
    const catSig = V2_HUB_CATS.map((t) => t.id).join(',');
    if (tabsEl.dataset.hubCatSig !== catSig || !tabsEl.querySelector('[data-hub-tab]')) {
      tabsEl.dataset.hubCatSig = catSig;
      tabsEl.innerHTML = V2_HUB_CATS.map((t) => (
        `<button type="button" role="tab" data-hub-tab="${t.id}" class="v2-hub-tab${v2HubTab === t.id ? ' is-active' : ''}" aria-selected="${v2HubTab === t.id}">`
        + `<svg class="lg-sf-ico" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${t.icon}</svg>`
        + `<span>${esc(t.name)}</span></button>`
      )).join('');
      if (typeof mountLiquidSegmented === 'function' && !tabsEl.__lgSeg) {
        mountLiquidSegmented(tabsEl, {
          itemSelector: '[data-hub-tab]',
          activeClass: 'is-active',
          onPick: (btn) => {
            const nextId = btn?.dataset?.hubTab;
            if (!nextId || nextId === v2HubTab) return;
            v2HubTab = nextId;
            renderV2FeatureHub({ animate: true });
          },
        });
      }
    } else {
      tabsEl.querySelectorAll('[data-hub-tab]').forEach((btn) => {
        const active = btn.dataset.hubTab === v2HubTab;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-selected', String(active));
      });
    }
    tabsEl.__lgSeg?.sync?.();
  }
  const filtersEl = document.getElementById('v2HubFilters');
  if (filtersEl) {
    const onCount = all.filter(v2HubIsOn).length;
    const filters = [
      { id: 'all', name: '全部状态' },
      { id: 'high', name: `高耗 ${all.filter((f) => f.cost === 'high').length}` },
      { id: 'on', name: `已启用 ${onCount}` },
      { id: 'off', name: `已关闭 ${all.length - onCount}` },
    ];
    const nextFiltersHtml = filters.map((x) => `<button type="button" data-hub-filter="${x.id}" class="${v2HubFilter === x.id ? 'is-active' : ''}">${esc(x.name)}</button>`).join('');
    if (nextFiltersHtml !== __v2HubLastFiltersHtml) {
      __v2HubLastFiltersHtml = nextFiltersHtml;
      filtersEl.innerHTML = nextFiltersHtml;
    }
  }

  const nextBodySig = JSON.stringify([v2HubTab, v2HubFilter, v2HubQuery, all.map((f) => [f.id, v2HubIsOn(f)])]);
  if (!animate && !force && nextBodySig === __v2HubLastBodySig && body.children.length > 0) {
    renderSlangQuickSwitches();
    return;
  }

  const visibleGroups = V2_HUB_CATS.map((cat) => {
    const inCat = all.filter((f) => f.cat === cat.id);
    const shown = inCat.filter(v2HubMatches);
    return { cat, inCat, shown };
  }).filter((g) => g.shown.length > 0);

  const nextStructSig = JSON.stringify(visibleGroups.map((g) => [g.cat.id, g.shown.map((f) => f.id)]));
  if (!animate && !force && visibleGroups.length > 0 && nextStructSig === __v2HubLastStructSig) {
    const groupNodes = Array.from(body.querySelectorAll('.v2-hub-group'));
    if (groupNodes.length === visibleGroups.length) {
      let patchedAll = true;
      for (let i = 0; i < visibleGroups.length; i += 1) {
        const g = visibleGroups[i];
        const gNode = groupNodes[i];
        const gridEl = gNode.querySelector('.v2-hub-grid');
        if (!v2HubPatchFeatListInPlace(gridEl, g.shown)) {
          patchedAll = false;
          break;
        }
        const countBtn = gNode.querySelector('.v2-hub-group-count');
        if (countBtn) {
          const onInCat = g.inCat.filter(v2HubIsOn).length;
          const allOn = onInCat === g.inCat.length;
          countBtn.textContent = `${onInCat} / ${g.inCat.length} 已启用`;
          countBtn.title = `点击一键${allOn ? '关闭' : '开启'}本组全部 ${g.inCat.length} 项功能`;
        }
      }
      if (patchedAll) {
        __v2HubLastBodySig = nextBodySig;
        renderSlangQuickSwitches();
        return;
      }
    }
  }

  __v2HubLastBodySig = nextBodySig;
  __v2HubLastStructSig = nextStructSig;

  v2HubStashWelcomeExtra();
  v2HubStashMessageMergeExtra();
  v2HubStashPreSleepExtra();

  const groups = visibleGroups.map(({ cat, inCat, shown }) => {
    const onInCat = inCat.filter(v2HubIsOn).length;
    const allOn = onInCat === inCat.length;
    return `<div class="v2-hub-group"><div class="v2-hub-group-head"><div>`
      + `<div class="v2-hub-group-title"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${cat.icon}</svg>${esc(cat.name)}</div>`
      + `<div class="v2-hub-group-desc">${esc(cat.desc)}</div></div>`
      + `<button type="button" class="v2-hub-group-count" data-hub-group-toggle="${esc(cat.id)}" title="点击一键${allOn ? '关闭' : '开启'}本组全部 ${inCat.length} 项功能">${onInCat} / ${inCat.length} 已启用</button></div>`
      + `<div class="v2-hub-grid">${shown.map(v2HubCardHtml).join('')}</div></div>`;
  }).join('');
  body.innerHTML = groups || '<div class="v2-hub-empty">没有符合条件的功能</div>';
  v2HubMountWelcomeExtra(body);
  v2HubMountMessageMergeExtra(body);
  v2HubMountPreSleepExtra(body);
  renderSlangQuickSwitches();
  if (animate) {
    const nodes = Array.from(body.querySelectorAll('.v2-hub-group-head, .v2-feat')).slice(0, 24);
    if (nodes.length > 0 && typeof window.staggerRevealCards === 'function') {
      window.staggerRevealCards(nodes, { baseDelay: 12, stepMs: 24, maxDelay: 280, sortVisual: false });
    } else if (typeof window.animateSubPanel === 'function') {
      window.animateSubPanel(body);
    }
  }
}

function renderSlangQuickSwitches() {
  const box = document.getElementById('slangQuickSwitches');
  if (!box) return;
  v2HubBindToggles(box);
  const feats = V2_HUB_FEATURES.filter((f) => f.slang);
  if (v2HubPatchFeatListInPlace(box, feats)) {
    __v2HubLastSlangHtml = feats.map(v2HubCardHtml).join('');
    return;
  }
  const nextHtml = feats.map(v2HubCardHtml).join('');
  if (nextHtml === __v2HubLastSlangHtml && box.children.length > 0) return;
  __v2HubLastSlangHtml = nextHtml;
  box.innerHTML = nextHtml;
}
window.renderSlangQuickSwitches = renderSlangQuickSwitches;
window.syncV2HubSlangCfg = function syncV2HubSlangCfg(nextCfg) {
  v2HubSlangCfg = nextCfg && typeof nextCfg === 'object' ? { ...nextCfg } : {};
  renderV2FeatureHub();
};
renderSlangQuickSwitches();

async function v2HubToggleGroup(catId, btn) {
  const cat = V2_HUB_CATS.find((c) => c.id === catId);
  const all = v2HubAllFeatures();
  const inCat = all.filter((f) => f.cat === catId);
  if (!inCat.length) return;
  const nextOn = inCat.some((f) => !v2HubIsOn(f));
  const targets = inCat.filter((f) => v2HubIsOn(f) !== nextOn);
  if (!targets.length) return;
  if (btn) btn.disabled = true;
  try {
    const slangPatch = {};
    const v2Patch = {};
    let hasSlang = false;
    let hasV2 = false;
    for (const f of targets) {
      if (f.slang) {
        slangPatch[f.slang] = nextOn;
        hasSlang = true;
      } else {
        v2HubMergeConfigPatch(v2Patch, f.body(nextOn));
        hasV2 = true;
      }
    }
    if (hasSlang) {
      const r = await api('/api/slang/config', 'POST', slangPatch);
      if (!r || !r.ok) throw new Error(r?.error || '黑话配置保存失败');
    }
    v2Patch.activePreset = '';
    if (hasV2) {
      const r = await api('/api/socialV2/config', 'POST', v2Patch);
      if (!r || !r.ok) throw new Error(r?.error || '功能开关批量保存失败');
    } else if (hasSlang) {
      try { await api('/api/socialV2/config', 'POST', { activePreset: '' }); } catch {}
    }
    for (const f of targets) {
      if (f.slang) {
        v2HubSlangCfg = { ...(v2HubSlangCfg || {}), [f.slang]: nextOn };
        const pageEl = document.getElementById({ enabled: 'slangEnabled', autoExtract: 'slangAutoExtract', autoResearch: 'slangAutoResearch', autoConfirm: 'slangAutoConfirm' }[f.slang]);
        if (pageEl) pageEl.checked = nextOn;
      } else {
        const src = f.input || document.getElementById(f.el);
        if (src) src.checked = nextOn;
      }
    }
    updateV2PromptOverheadCard();
    renderV2FeatureHub({ force: true });
    syncV2PresetCards('');
    showConsoleToast(`${nextOn ? '✅ 已整组开启' : '⏸ 已整组关闭'}「${cat?.name || catId}」(${targets.length} 项)${catId === 'tools' ? '（重启 AGY 后生效）' : ''}`);
  } catch (err) {
    showConsoleToast('❌ 整组切换失败：' + (err?.message ?? err));
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function refreshV2HubSlangCfg() {
  try {
    const r = await api('/api/slang');
    v2HubSlangCfg = r?.config || {};
  } catch {
    v2HubSlangCfg = v2HubSlangCfg || {};
  }
  renderV2FeatureHub();
  updateV2PromptOverheadCard();
}

async function v2HubToggle(f, input) {
  if (input.__lgSaving) return;
  const on = input.checked;
  input.__lgSaving = true;
  const swWrap = input.closest('label.v2-switch');
  const cardEl = input.closest('.v2-feat');
  swWrap?.classList.add('is-toggle-saving');
  if (swWrap) swWrap.title = on ? '点击关闭' : '点击开启';
  cardEl?.classList.toggle('is-off', !on);
  input.setAttribute('aria-checked', String(on));
  try {
    let r;
    if (f.slang) {
      r = await api('/api/slang/config', 'POST', { [f.slang]: on });
      try { await api('/api/socialV2/config', 'POST', { activePreset: '' }); } catch {}
    } else {
      r = await api('/api/socialV2/config', 'POST', { ...f.body(on), activePreset: '' });
    }
    if (!r || !r.ok) throw new Error(r?.error || '保存失败');
    if (f.slang) {
      v2HubSlangCfg = { ...(v2HubSlangCfg || {}), [f.slang]: on };
      const pageEl = document.getElementById({ enabled: 'slangEnabled', autoExtract: 'slangAutoExtract', autoResearch: 'slangAutoResearch', autoConfirm: 'slangAutoConfirm' }[f.slang]);
      if (pageEl) pageEl.checked = on;
    } else {
      const src = f.input || document.getElementById(f.el);
      if (src) src.checked = on;
    }
    updateV2PromptOverheadCard();
    renderV2FeatureHub();
    syncV2PresetCards('');
    showConsoleToast(`${on ? '✅ 已开启' : '⏸ 已关闭'}「${f.name}」${f.tool ? '（重启 AGY 后从工具清单生效）' : ''}`);
  } catch (err) {
    input.checked = !on;
    input.setAttribute('aria-checked', String(!on));
    if (swWrap) swWrap.title = !on ? '点击关闭' : '点击开启';
    cardEl?.classList.toggle('is-off', on);
    window.__lgToggleEngine?.syncInput?.(input);
    showConsoleToast('❌ 切换失败：' + (err?.message ?? err));
  } finally {
    input.__lgSaving = false;
    swWrap?.classList.remove('is-toggle-saving');
  }
}

document.getElementById('v2HubTabs')?.addEventListener('click', (ev) => {
  const btn = ev.target.closest('[data-hub-tab]');
  if (!btn || btn.dataset.hubTab === v2HubTab) return;
  v2HubTab = btn.dataset.hubTab;
  renderV2FeatureHub({ animate: true });
});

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
  if (ev.target.closest('[data-open-music-config]')) void openMusicConfigPage();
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
    if (!alarms.length) {
      alarmListEl.innerHTML = '<div class="meta">暂无进行中的事件闹钟（在私聊中让 Bot 提醒/催促某事、约定稍后陪它、或互道晚安后会自动创建）</div>';
    } else {
      const tierBadge = (t) => (t === 'high'
        ? '<span class="v2-op-badge is-high">高档</span>'
        : (t === 'mid' ? '<span class="v2-op-badge is-mid">中档</span>' : '<span class="v2-op-badge is-low">低档</span>'));
      alarmListEl.innerHTML = alarms.map((a) => {
        const remainText = a.nextFireAt > now ? `${formatOpRemain(a.nextFireAt - now)} 后（${formatOpBjClock(a.nextFireAt)}）` : '即将触发';
        return `<div class="v2-op-alarm-row">`
          + `<div class="v2-op-alarm-main">`
          + `<div class="v2-op-alarm-top">${tierBadge(a.tier)}<strong>${esc(a.title)}</strong><span class="meta">已催 ${a.nagCount || 0}/${a.maxNagCount || 3} 次 · 每 ${a.repeatMin || 20} 分追催</span></div>`
          + `<div class="meta">下次提醒：${remainText}</div>`
          + `</div>`
          + `<button type="button" class="small" data-op-cancel-alarm="${esc(a.id)}">完成/取消</button>`
          + `</div>`;
      }).join('');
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
  ownerProactiveTickTimer = setInterval(() => {
    if (ownerProactiveLastStatus && !page.hidden) renderOwnerProactiveLiveCards(ownerProactiveLastStatus);
  }, 1000);
  ownerProactivePollTimer = setInterval(() => {
    if (!page.hidden) void fetchOwnerProactiveStatus({ hydrateForm: false, version }).catch(() => {});
  }, 5000);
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
    markV2ManualPresetState();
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
// 对话合并等待期与最长等待秒数：边界修正后单独即时保存。
for (const id of ['v2MessageMergeWaitSec', 'v2MessageMergeMaxWaitSec']) {
  document.getElementById(id)?.addEventListener('change', async () => {
    if (typeof window !== 'undefined' && window.__v2HydratingForm) return;
    const waitEl = document.getElementById('v2MessageMergeWaitSec');
    const maxEl = document.getElementById('v2MessageMergeMaxWaitSec');
    if (!waitEl || !maxEl) return;
    let waitSec = Number(waitEl.value);
    if (!Number.isFinite(waitSec)) waitSec = 2;
    waitSec = Math.min(30, Math.max(0.5, Math.round(waitSec * 10) / 10));
    let maxSec = Number(maxEl.value);
    if (!Number.isFinite(maxSec)) maxSec = 10;
    maxSec = Math.min(60, Math.max(Math.max(waitSec, 1), Math.round(maxSec)));
    waitEl.value = String(waitSec);
    maxEl.value = String(maxSec);
    try {
      const r = await api('/api/socialV2/config', 'POST', {
        wake: {
          messageMergeWaitMs: Math.round(waitSec * 1000),
          messageMergeMaxWaitMs: Math.round(maxSec * 1000),
        },
        activePreset: '',
      });
      if (r?.ok) markV2ManualPresetState();
      showConsoleToast(r?.ok ? `✅ 对话合并窗口已自动保存（等待 ${waitSec}s / 最长 ${maxSec}s）` : ('❌ 保存失败：' + (r?.error || '未知错误')));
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
// ── 网易云 / QQ 音乐听歌与点歌 · 独立二级设置页 ─────────────────────────────
function renderMusicConfigStatus(data) {
  if (!data) return;
  if (typeof window !== 'undefined') window.__musicHydratingForm = true;
  try {
  const enabled = data.enabled !== false;
  const masterSw = document.getElementById('v2MusicMasterSwitch');
  const srcEl = document.getElementById('v2MusicEnabled');
  const badge = document.getElementById('v2MusicStatusBadge');
  if (masterSw) {
    masterSw.checked = enabled;
    masterSw.setAttribute('aria-checked', String(enabled));
  }
  if (srcEl) srcEl.checked = enabled;
  if (badge) {
    badge.textContent = enabled ? '已开启' : '已关闭';
    badge.className = 'v2-op-badge' + (enabled ? ' is-mid' : '');
  }
  const cfg = data.config || {};
  const clipEl = document.getElementById('v2MusicClipSec');
  const platEl = document.getElementById('v2MusicPreferPlatform');
  const covEl = document.getElementById('v2MusicIncludeCover');
  const cmEl = document.getElementById('v2MusicIncludeComments');
  if (clipEl) clipEl.value = String(cfg.defaultClipSec ?? 60);
  if (platEl) platEl.value = cfg.preferPlatform || 'auto';
  if (covEl) covEl.checked = cfg.includeCover !== false;
  if (cmEl) cmEl.checked = cfg.includeComments !== false;

  const cred = data.credentials || {};
  const neMask = document.getElementById('v2MusicNeMask');
  const qqMask = document.getElementById('v2MusicQqMask');
  if (neMask) {
    neMask.textContent = cred.hasNeteaseCookie ? `已配置 (${cred.neteaseMasked || 'MUSIC_U=***'})` : '未配置（免登录模式）';
    neMask.className = 'v2-op-badge' + (cred.hasNeteaseCookie ? ' is-high' : '');
  }
  if (qqMask) {
    qqMask.textContent = cred.hasQqMusicCookie ? `已配置 (${cred.qqMasked || '***'})` : '未配置（免登录模式）';
    qqMask.className = 'v2-op-badge' + (cred.hasQqMusicCookie ? ' is-high' : '');
  }
  } finally {
    if (typeof window !== 'undefined') window.__musicHydratingForm = false;
  }
}

async function fetchMusicConfigStatus() {
  const r = await api('/api/music/status');
  if (!r?.ok) throw new Error(r?.error || '读取音乐配置失败');
  renderMusicConfigStatus(r);
  return r;
}

async function openMusicConfigPage() {
  const hub = document.getElementById('v2FeatureHub');
  const gpPage = document.getElementById('v2GroupProactivePage');
  const opPage = document.getElementById('v2OwnerProactivePage');
  const page = document.getElementById('v2MusicConfigPage');
  if (!hub || !page) return;
  if (gpPage) gpPage.hidden = true;
  if (opPage) { stopOwnerProactiveTimers(); opPage.hidden = true; }
  hub.hidden = true;
  page.hidden = false;
  document.getElementById('v2MusicConfigBack')?.focus({ preventScroll: true });
  window.animateSubPanel?.(page);
  try {
    await fetchMusicConfigStatus();
  } catch (err) {
    showConsoleToast('❌ 读取音乐配置失败：' + (err?.message ?? err));
  }
}

function closeMusicConfigPage(restoreFocus = true) {
  const page = document.getElementById('v2MusicConfigPage');
  const hub = document.getElementById('v2FeatureHub');
  if (page) page.hidden = true;
  if (hub) hub.hidden = false;
  if (restoreFocus && hub) {
    renderV2FeatureHub();
    window.animateSubPanel?.(hub);
    hub.querySelector('[data-open-music-config]')?.focus({ preventScroll: true });
  }
}

document.getElementById('v2MusicConfigBack')?.addEventListener('click', () => closeMusicConfigPage());
document.getElementById('v2MusicMasterSwitch')?.addEventListener('change', async (ev) => {
  const input = ev.target;
  if (input.__lgSaving) return;
  const on = input.checked;
  input.__lgSaving = true;
  const swWrap = input.closest('label.v2-switch');
  swWrap?.classList.add('is-toggle-saving');
  try {
    const r = await api('/api/music/config', 'POST', { enabled: on });
    if (!r?.ok) throw new Error(r?.error || '保存失败');
    renderMusicConfigStatus(r);
    showConsoleToast(on ? '✅ 已开启网易云 / QQ 音乐功能' : '⏸ 已关闭网易云 / QQ 音乐功能');
  } catch (err) {
    input.checked = !on;
    window.__lgToggleEngine?.syncInput?.(input);
    showConsoleToast('❌ 保存失败：' + (err?.message ?? err));
  } finally {
    input.__lgSaving = false;
    swWrap?.classList.remove('is-toggle-saving');
  }
});
let __musicCfgAutoSaveTimer = null;
async function saveMusicConfigFromUi({ silentToast = false } = {}) {
  const msg = document.getElementById('v2MusicSaveMsg');
  if (msg) msg.textContent = silentToast ? '自动保存中…' : '保存中…';
  try {
    const clipVal = Math.min(120, Math.max(15, Math.round(Number(document.getElementById('v2MusicClipSec')?.value) || 60)));
    const r = await api('/api/music/config', 'POST', {
      config: {
        defaultClipSec: clipVal,
        preferPlatform: document.getElementById('v2MusicPreferPlatform')?.value || 'auto',
        includeCover: document.getElementById('v2MusicIncludeCover')?.checked !== false,
        includeComments: document.getElementById('v2MusicIncludeComments')?.checked !== false,
      },
    });
    if (!r?.ok) throw new Error(r?.error || '保存失败');
    renderMusicConfigStatus(r);
    if (msg) msg.textContent = '✅ 已自动保存并立即生效';
    if (typeof window !== 'undefined' && window.__lgAppleMotion?.showAutoSaveWhisper) {
      window.__lgAppleMotion.showAutoSaveWhisper('section-social-v2');
    }
    if (!silentToast) showConsoleToast('✅ 音乐试听与点歌参数已保存');
  } catch (err) {
    if (msg) msg.textContent = '❌ ' + (err?.message ?? err);
    showConsoleToast('❌ 保存失败：' + (err?.message ?? err));
  }
}
document.getElementById('v2MusicSaveConfigBtn')?.addEventListener('click', () => {
  if (__musicCfgAutoSaveTimer) { clearTimeout(__musicCfgAutoSaveTimer); __musicCfgAutoSaveTimer = null; }
  void saveMusicConfigFromUi({ silentToast: false });
});
for (const id of ['v2MusicClipSec', 'v2MusicPreferPlatform', 'v2MusicIncludeCover', 'v2MusicIncludeComments']) {
  document.getElementById(id)?.addEventListener('change', () => {
    if (typeof window !== 'undefined' && (window.__musicHydratingForm || window.__v2HydratingForm)) return;
    if (__musicCfgAutoSaveTimer) clearTimeout(__musicCfgAutoSaveTimer);
    __musicCfgAutoSaveTimer = setTimeout(() => {
      __musicCfgAutoSaveTimer = null;
      void saveMusicConfigFromUi({ silentToast: true });
    }, 300);
  });
}
document.getElementById('v2MusicSaveNeBtn')?.addEventListener('click', async () => {
  const inp = document.getElementById('v2MusicNeCookie');
  const val = String(inp?.value || '').trim();
  if (!val) { showConsoleToast('⚠️ 请先粘贴网易云 MUSIC_U 或 Cookie'); return; }
  try {
    const r = await api('/api/music/config', 'POST', { neteaseCookie: val });
    if (!r?.ok) throw new Error(r?.error || '保存失败');
    if (inp) inp.value = '';
    renderMusicConfigStatus(r);
    showConsoleToast('✅ 网易云音乐 VIP 凭据已加密保存');
  } catch (err) {
    showConsoleToast('❌ 保存失败：' + (err?.message ?? err));
  }
});
document.getElementById('v2MusicClearNeBtn')?.addEventListener('click', async () => {
  try {
    const r = await api('/api/music/config', 'POST', { neteaseCookie: '' });
    if (!r?.ok) throw new Error(r?.error || '清空失败');
    renderMusicConfigStatus(r);
    showConsoleToast('✅ 已清空网易云音乐凭据');
  } catch (err) {
    showConsoleToast('❌ 清空失败：' + (err?.message ?? err));
  }
});
document.getElementById('v2MusicSaveQqBtn')?.addEventListener('click', async () => {
  const inp = document.getElementById('v2MusicQqCookie');
  const val = String(inp?.value || '').trim();
  if (!val) { showConsoleToast('⚠️ 请先粘贴 QQ 音乐 Cookie'); return; }
  try {
    const r = await api('/api/music/config', 'POST', { qqMusicCookie: val });
    if (!r?.ok) throw new Error(r?.error || '保存失败');
    if (inp) inp.value = '';
    renderMusicConfigStatus(r);
    showConsoleToast('✅ QQ 音乐 VIP 凭据已加密保存');
  } catch (err) {
    showConsoleToast('❌ 保存失败：' + (err?.message ?? err));
  }
});
document.getElementById('v2MusicClearQqBtn')?.addEventListener('click', async () => {
  try {
    const r = await api('/api/music/config', 'POST', { qqMusicCookie: '' });
    if (!r?.ok) throw new Error(r?.error || '清空失败');
    renderMusicConfigStatus(r);
    showConsoleToast('✅ 已清空 QQ 音乐凭据');
  } catch (err) {
    showConsoleToast('❌ 清空失败：' + (err?.message ?? err));
  }
});
document.getElementById('v2MusicTestBtn')?.addEventListener('click', async (ev) => {
  const inp = document.getElementById('v2MusicTestInput');
  const out = document.getElementById('v2MusicTestResult');
  const target = String(inp?.value || '').trim();
  if (!target) { showConsoleToast('⚠️ 请输入要测试的歌曲链接或关键词'); return; }
  const btn = ev.currentTarget;
  btn.disabled = true;
  if (out) out.textContent = '正在解析歌曲详情、歌词与截取试听音轨…';
  try {
    const r = await api('/api/music/test', 'POST', { target });
    if (!r?.ok) throw new Error(r?.error || '测试失败');
    const s = r.song || {};
    const a = r.audio || {};
    const lines = [
      `🎵 [${s.platformName || s.platform}] 《${s.title}》 - ${s.artists}${s.album ? `（专辑：${s.album}）` : ''} [${s.durationFormatted || '--'}]${s.isVip ? ' [VIP曲目]' : ' [免费曲目]'}`,
      `🔗 链接：${s.shareUrl || '--'}`,
      `🎧 音轨状态：${a.available ? `✅ 已生成原生试听 MP3（${Math.round((a.bytes || 0) / 1024)}KB，从 ${a.startSec || 0}s 截取 ${a.clipSec || 0}s${a.isTrialClip ? ' · 官方试听段' : ''}）` : `⚠️ 无可播音轨（${a.status}）`}`,
      `📝 双语歌词：${r.lyricsPreview?.length ? `已获取（含翻译：${r.hasTranslation ? '是' : '否'}）` : '纯音乐或暂无歌词'} ｜ 热评：${r.hotCommentsCount || 0} 条`,
      ...(r.lyricsPreview?.length ? ['--- 歌词前几行预览 ---', ...r.lyricsPreview] : []),
    ];
    if (out) out.textContent = lines.join('\n');
  } catch (err) {
    if (out) out.textContent = '❌ 解析失败：' + (err?.message ?? err);
  } finally {
    btn.disabled = false;
  }
});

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
  if (mcPage && !mcPage.hidden) closeMusicConfigPage(false);
  document.querySelectorAll('#v2MainTabs [data-v2-main-tab]').forEach((b) => {
    const active = b.dataset.v2MainTab === nextTab;
    b.classList.toggle('is-active', active);
    b.setAttribute('aria-selected', String(active));
  });
  // Read-Before-Write：在下方切换面板 hidden 之前先行读取标签几何信息启动滑块，消除强制同步重排
  document.getElementById('v2MainTabs')?.__lgSeg?.sync();
  const v2Sec = document.getElementById('section-social-v2');
  const factSec = document.getElementById('section-v2-factcheck');
  const trpgSec = document.getElementById('section-v2-trpg');
  const qzoneSec = document.getElementById('section-v2-qzone');
  const prevPanels = [];
  document.querySelectorAll('#section-social-v2 [data-v2-panel]').forEach((p) => {
    if (!p.hidden) prevPanels.push(p);
  });
  if (factSec && !factSec.hidden) prevPanels.push(factSec);
  if (trpgSec && !trpgSec.hidden) prevPanels.push(trpgSec);
  if (qzoneSec && !qzoneSec.hidden) prevPanels.push(qzoneSec);

  let shownPanel = null;
  const showAddons = onV2Page && nextTab === 'addons';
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
    if (factSec) factSec.hidden = !showAddons;
    if (trpgSec) trpgSec.hidden = !showAddons;
    if (qzoneSec) qzoneSec.hidden = !showAddons;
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
      nextEls: () => (showAddons ? [factSec, trpgSec, qzoneSec].filter(Boolean) : [shownPanel].filter(Boolean)),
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
    // 点选飞行进入目标 2.2px 着陆区内（曲边已完全越过相邻标签文字）即提前卸载软件 SVG feDisplacementMap 透镜，保留 CSS 玻璃高光消融
    const liveTextLens = Boolean(st.pressed || st.dragging || distRem > 2.2);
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
        const stillTextLens = Boolean(st.pressed || st.dragging);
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
      const targetLeft = Math.max(0, Math.round(st.tx + st.tw * 0.5 - (Number(track.clientWidth) || 0) * 0.5));
      if (Math.abs((Number(track.scrollLeft) || 0) - targetLeft) > 4) {
        if (!immediate && !isBypassed() && typeof track.scrollTo === 'function') {
          track.scrollTo({ left: targetLeft, behavior: 'smooth' });
        } else {
          track.scrollLeft = targetLeft;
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
    new ResizeObserver(() => { if (!st.dragging) sync({ immediate: true }); }).observe(track);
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
      'section-sessions-v2-tools': ['section-sessions-v2-tools'],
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
    if (sectionOrTargetId === 'section-v2-factcheck' || sectionOrTargetId === 'section-v2-trpg' || sectionOrTargetId === 'section-v2-qzone') {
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
    itemSelector: '[data-mem-top]',
    activeClass: 'is-active',
    onPick: (btn) => {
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

// ── TRPG 跑团骰娘 & AI KP 配置管理 ──────────────────────────────────────────
function fillTrpgConfigForm(cfg = {}) {
  if (typeof window !== 'undefined') window.__trpgHydratingForm = true;
  try {
    const enabled = cfg.enabled === true;
    const setChk = (id, v) => { const el = document.getElementById(id); if (el) el.checked = Boolean(v); };
    setChk('v2TrpgEnabled', enabled);
    setChk('v2TrpgRoast', cfg.personaRoastOnCrit !== false);
    setChk('v2TrpgAiTools', cfg.allowAiTools !== false);
    const ruleEl = document.getElementById('v2TrpgRuleSet');
    if (ruleEl) ruleEl.value = cfg.ruleSet || 'coc7';
    const groupsEl = document.getElementById('v2TrpgAllowGroups');
    if (groupsEl) groupsEl.value = Array.isArray(cfg.allowGroups) ? cfg.allowGroups.join(', ') : '';
    const pill = document.getElementById('v2TrpgStatusPill');
    if (pill) {
      pill.textContent = enabled ? '🟢 已启用' : '⏸ 未启用';
      pill.className = enabled ? 'pill g' : 'pill';
    }
  } finally {
    if (typeof window !== 'undefined') window.__trpgHydratingForm = false;
  }
}

async function loadTrpgConfig() {
  try {
    const r = await api('/api/trpg/config');
    if (r?.ok && r.config) fillTrpgConfigForm(r.config);
  } catch {}
}

async function refreshTrpgSheets() {
  const box = document.getElementById('v2TrpgSheetsList');
  if (!box) return;
  try {
    const r = await api('/api/trpg/sheets');
    const items = Array.isArray(r?.items) ? r.items : [];
    if (!items.length) {
      box.innerHTML = '<span class="meta">暂无已录入的人物卡（群友发送 <code>.st 侦查70 hp12 san60</code> 即可录入）。</span>';
      return;
    }
    box.replaceChildren();
    for (const s of items) {
      const row = document.createElement('div');
      row.className = 'wake-monitor-item';
      const top = document.createElement('div');
      top.className = 'wake-monitor-top';
      const title = document.createElement('strong');
      title.textContent = `${s.name || s.userId} (${s.sessionKey})`;
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'small is-subtle-danger';
      delBtn.textContent = '删除';
      delBtn.addEventListener('click', async () => {
        await api('/api/trpg/sheets/delete', 'POST', { sessionKey: s.sessionKey, userId: s.userId });
        void refreshTrpgSheets();
      });
      top.append(title, delBtn);
      const attrs = document.createElement('div');
      attrs.className = 'meta';
      attrs.textContent = Object.entries(s.attrs || {}).map(([k, v]) => `${k}:${v}`).join(' · ') || '（空卡）';
      row.append(top, attrs);
      box.appendChild(row);
    }
  } catch {}
}

document.getElementById('v2TrpgEnabled')?.addEventListener('change', function () {
  const pill = document.getElementById('v2TrpgStatusPill');
  if (pill) {
    pill.textContent = this.checked ? '🟢 已启用' : '⏸ 未启用';
    pill.className = this.checked ? 'pill g' : 'pill';
  }
});

let __trpgAutoSaveTimer = null;
async function saveTrpgConfigFromUi({ silentToast = false } = {}) {
  const saveBtn = document.getElementById('v2TrpgSaveBtn');
  if (saveBtn) saveBtn.disabled = true;
  const msgEl = document.getElementById('v2TrpgMsg');
  try {
    const payload = {
      enabled: Boolean(document.getElementById('v2TrpgEnabled')?.checked),
      personaRoastOnCrit: Boolean(document.getElementById('v2TrpgRoast')?.checked),
      allowAiTools: Boolean(document.getElementById('v2TrpgAiTools')?.checked),
      ruleSet: document.getElementById('v2TrpgRuleSet')?.value || 'coc7',
      allowGroups: document.getElementById('v2TrpgAllowGroups')?.value || '',
    };
    const r = await api('/api/trpg/config', 'POST', { config: payload });
    if (r?.ok && r.config) {
      fillTrpgConfigForm(r.config);
      if (typeof renderV2FeatureHub === 'function') renderV2FeatureHub();
      if (msgEl) { msgEl.textContent = '✅ 跑团骰娘设置已自动保存并热生效'; msgEl.className = 'meta ok'; }
      if (typeof window !== 'undefined' && window.__lgAppleMotion?.showAutoSaveWhisper) {
        window.__lgAppleMotion.showAutoSaveWhisper('section-v2-trpg');
      }
      if (!silentToast) showConsoleToast('✅ 跑团骰娘设置已保存');
    } else {
      if (msgEl) { msgEl.textContent = '❌ ' + (r?.error || '保存失败'); msgEl.className = 'meta err'; }
    }
  } catch (err) {
    if (msgEl) { msgEl.textContent = '❌ ' + (err?.message ?? err); msgEl.className = 'meta err'; }
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
}
document.getElementById('v2TrpgSaveBtn')?.addEventListener('click', function () {
  if (__trpgAutoSaveTimer) { clearTimeout(__trpgAutoSaveTimer); __trpgAutoSaveTimer = null; }
  void saveTrpgConfigFromUi({ silentToast: false });
});
for (const id of ['v2TrpgEnabled', 'v2TrpgRoast', 'v2TrpgAiTools', 'v2TrpgRuleSet', 'v2TrpgAllowGroups']) {
  document.getElementById(id)?.addEventListener('change', (ev) => {
    if (ev) ev.__v2AutoSaveHandled = true;
    if (typeof window !== 'undefined' && (window.__trpgHydratingForm || window.__v2HydratingForm)) return;
    if (__trpgAutoSaveTimer) clearTimeout(__trpgAutoSaveTimer);
    __trpgAutoSaveTimer = setTimeout(() => {
      __trpgAutoSaveTimer = null;
      void saveTrpgConfigFromUi({ silentToast: true });
    }, 280);
  });
}

document.getElementById('v2TrpgTestBtn')?.addEventListener('click', async function () {
  const expr = document.getElementById('v2TrpgTestInput')?.value?.trim() || '1d100';
  const msgEl = document.getElementById('v2TrpgMsg');
  try {
    const r = await api('/api/trpg/test-roll', 'POST', { expr });
    if (r?.ok) {
      const detail = r.repeat === 1
        ? `${r.results?.[0]?.detail || ''} = ${r.total}`
        : (r.results || []).map((x, i) => `#${i + 1}: ${x.total}`).join(' | ');
      if (msgEl) { msgEl.textContent = `🎲 ${expr} → ${detail}`; msgEl.className = 'meta ok'; }
    } else {
      if (msgEl) { msgEl.textContent = '❌ ' + (r?.error || '试掷失败'); msgEl.className = 'meta err'; }
    }
  } catch (err) {
    if (msgEl) { msgEl.textContent = '❌ ' + (err?.message ?? err); msgEl.className = 'meta err'; }
  }
});

document.getElementById('v2TrpgRefreshSheetsBtn')?.addEventListener('click', () => void refreshTrpgSheets());
void loadTrpgConfig();
void refreshTrpgSheets();

// ── 🔍 基米求真（群聊辟谣检测）配置与记录管理 ─────────────────────────────
function fillFactCheckConfigForm(cfg = {}) {
  if (typeof window !== 'undefined') window.__fcHydratingForm = true;
  try {
    const enabled = cfg.enabled === true;
    const setChk = (id, v) => { const el = document.getElementById(id); if (el) el.checked = Boolean(v); };
    const setVal = (id, v) => { const el = document.getElementById(id); if (el && v !== undefined) el.value = String(v); };
    setChk('v2FcEnabled', enabled);
    setChk('v2FcAutoSniff', cfg.autoSniff === true);
    setVal('v2FcKeywords', Array.isArray(cfg.triggerKeywords) ? cfg.triggerKeywords.join(', ') : '基米求真, 求真, 查真假, 帮查真假, 这是真的吗, 真的假的');
    setVal('v2FcCooldown', cfg.cooldownSeconds ?? 300);
    setVal('v2FcCacheHours', cfg.cacheHours ?? 24);
    setVal('v2FcAllowGroups', Array.isArray(cfg.allowGroups) ? cfg.allowGroups.join(', ') : '');
    const pill = document.getElementById('v2FcStatusPill');
    if (pill) {
      pill.textContent = enabled ? (cfg.autoSniff ? '🟢 已启用 · 自动嗅探' : '🟢 已启用 · 主动召唤') : '⏸ 未启用';
      pill.className = enabled ? 'pill g' : 'pill';
    }
  } finally {
    if (typeof window !== 'undefined') window.__fcHydratingForm = false;
  }
}

async function loadFactCheckConfig() {
  try {
    const r = await api('/api/fact-check/config');
    if (r?.ok && r.config) fillFactCheckConfigForm(r.config);
  } catch {}
}

async function refreshFactCheckRecords() {
  const box = document.getElementById('v2FcRecordsList');
  if (!box) return;
  try {
    const r = await api('/api/fact-check/records');
    const items = Array.isArray(r?.items) ? r.items : [];
    if (!items.length) {
      box.innerHTML = '<span class="meta">暂无辟谣记录。</span>';
      return;
    }
    const labelMap = { rumor: '❌ 谣言', outdated: '🕒 旧闻翻炒', exaggerated: '⚠️ 夸大/断章', true: '✅ 属实', uncertain: '❓ 无定论' };
    box.replaceChildren();
    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'wake-monitor-item';
      const top = document.createElement('div');
      top.className = 'wake-monitor-top';
      const title = document.createElement('strong');
      title.textContent = `${labelMap[item.verdict] || item.verdict} · ${item.sessionKey || '-'}`;
      const ts = document.createElement('span');
      ts.className = 'meta';
      ts.textContent = item.ts ? new Date(item.ts).toLocaleString('zh-CN', { hour12: false }) : '';
      top.append(title, ts);
      const body = document.createElement('div');
      body.className = 'meta';
      body.style.whiteSpace = 'pre-wrap';
      body.textContent = item.reply || item.preview || '';
      row.append(top, body);
      box.appendChild(row);
    }
  } catch {}
}

function syncFcStatusPill() {
  const pill = document.getElementById('v2FcStatusPill');
  const on = Boolean(document.getElementById('v2FcEnabled')?.checked);
  const auto = Boolean(document.getElementById('v2FcAutoSniff')?.checked);
  if (pill) {
    pill.textContent = on ? (auto ? '🟢 已启用 · 自动嗅探' : '🟢 已启用 · 主动召唤') : '⏸ 未启用';
    pill.className = on ? 'pill g' : 'pill';
  }
}

document.getElementById('v2FcEnabled')?.addEventListener('change', syncFcStatusPill);
document.getElementById('v2FcAutoSniff')?.addEventListener('change', syncFcStatusPill);

let __fcAutoSaveTimer = null;
async function saveFactCheckConfigFromUi({ silentToast = false } = {}) {
  const saveBtn = document.getElementById('v2FcSaveBtn');
  if (saveBtn) saveBtn.disabled = true;
  const msgEl = document.getElementById('v2FcMsg');
  try {
    const payload = {
      enabled: Boolean(document.getElementById('v2FcEnabled')?.checked),
      autoSniff: Boolean(document.getElementById('v2FcAutoSniff')?.checked),
      triggerKeywords: document.getElementById('v2FcKeywords')?.value || '',
      cooldownSeconds: Number(document.getElementById('v2FcCooldown')?.value) || 300,
      cacheHours: Number(document.getElementById('v2FcCacheHours')?.value) || 24,
      allowGroups: document.getElementById('v2FcAllowGroups')?.value || '',
    };
    const r = await api('/api/fact-check/config', 'POST', { config: payload });
    if (r?.ok && r.config) {
      fillFactCheckConfigForm(r.config);
      if (typeof renderV2FeatureHub === 'function') renderV2FeatureHub();
      if (msgEl) { msgEl.textContent = '✅ 基米求真设置已自动保存并热生效'; msgEl.className = 'meta ok'; }
      if (typeof window !== 'undefined' && window.__lgAppleMotion?.showAutoSaveWhisper) {
        window.__lgAppleMotion.showAutoSaveWhisper('section-v2-factcheck');
      }
      if (!silentToast) showConsoleToast('✅ 基米求真设置已保存');
    } else {
      if (msgEl) { msgEl.textContent = '❌ ' + (r?.error || '保存失败'); msgEl.className = 'meta err'; }
    }
  } catch (err) {
    if (msgEl) { msgEl.textContent = '❌ ' + (err?.message ?? err); msgEl.className = 'meta err'; }
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
}
document.getElementById('v2FcSaveBtn')?.addEventListener('click', function () {
  if (__fcAutoSaveTimer) { clearTimeout(__fcAutoSaveTimer); __fcAutoSaveTimer = null; }
  void saveFactCheckConfigFromUi({ silentToast: false });
});
for (const id of ['v2FcEnabled', 'v2FcAutoSniff', 'v2FcKeywords', 'v2FcCooldown', 'v2FcCacheHours', 'v2FcAllowGroups']) {
  document.getElementById(id)?.addEventListener('change', (ev) => {
    if (ev) ev.__v2AutoSaveHandled = true;
    if (typeof window !== 'undefined' && (window.__fcHydratingForm || window.__v2HydratingForm)) return;
    if (__fcAutoSaveTimer) clearTimeout(__fcAutoSaveTimer);
    __fcAutoSaveTimer = setTimeout(() => {
      __fcAutoSaveTimer = null;
      void saveFactCheckConfigFromUi({ silentToast: true });
    }, 280);
  });
}

document.getElementById('v2FcTestBtn')?.addEventListener('click', async function () {
  const text = document.getElementById('v2FcTestInput')?.value?.trim() || '';
  const msgEl = document.getElementById('v2FcMsg');
  try {
    const r = await api('/api/fact-check/test-detect', 'POST', { text, hasForward: false, hasMedia: false });
    if (r?.ok) {
      const sigs = Array.isArray(r.matchedSignals) && r.matchedSignals.length ? r.matchedSignals.join(' + ') : '无命中特征';
      const cacheNote = r.cached ? ' · 命中24h缓存!' : '';
      if (msgEl) {
        msgEl.textContent = `${r.triggered ? '✅ 会触发求真' : '⏸ 不会触发'} (${r.mode || r.reason || '-'}, 疑似分=${r.score ?? 0}, ${sigs}${cacheNote})`;
        msgEl.className = r.triggered ? 'meta ok' : 'meta';
      }
    } else if (msgEl) {
      msgEl.textContent = '❌ ' + (r?.error || '试测失败');
      msgEl.className = 'meta err';
    }
  } catch (err) {
    if (msgEl) { msgEl.textContent = '❌ ' + (err?.message ?? err); msgEl.className = 'meta err'; }
  }
});

document.getElementById('v2FcRefreshBtn')?.addEventListener('click', () => void refreshFactCheckRecords());
document.getElementById('v2FcClearBtn')?.addEventListener('click', async () => {
  await api('/api/fact-check/records/clear', 'POST', {});
  await refreshFactCheckRecords();
  showConsoleToast('🧹 已清空辟谣缓存记录');
});
void loadFactCheckConfig();
void refreshFactCheckRecords();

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
    btn.setAttribute('aria-pressed', String(on));
  });
  const noteEl = document.getElementById('v2ReplySpeedNote');
  if (noteEl && activeKey && V2_REPLY_SPEED_PRESETS[activeKey]) {
    noteEl.textContent = `当前生效：${V2_REPLY_SPEED_PRESETS[activeKey].summary}`;
  }
}

let v2SpeedPresetApplying = false;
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
    el.setAttribute('aria-pressed', String(on));
  });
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

// ── QQ 空间物理级分组热插拔面板控制 ──────────────────────────────────────────
function renderQzoneSnapshot(data = {}, { fillForm = false } = {}) {
  const cfg = data.config || {};
  const cred = data.credential || {};
  const ledger = data.ledger || {};
  const mcpBadge = document.getElementById('qzMcpBadge');
  if (mcpBadge) {
    const active = Boolean(data.mcpToolActive ?? cfg.enabled);
    mcpBadge.textContent = active ? '🟢 MCP：已挂载 qq_qzone' : '⏸ MCP：物理卸载 (0 Schema)';
    mcpBadge.className = active ? 'pill g' : 'pill';
  }
  const authBadge = document.getElementById('qzAuthBadge');
  if (authBadge) {
    authBadge.textContent = cred.ready ? `🔑 凭据就绪 (${cred.uin || cred.mode || 'ok'})` : `凭据通道：${cfg.cookieMode || 'onebot'}`;
    authBadge.className = cred.ready ? 'pill g' : 'pill';
  }
  const clearBtn = document.getElementById('qzClearPauseBtn');
  if (clearBtn) clearBtn.hidden = !ledger.pausedReason;
  const sumEl = document.getElementById('qzLedgerSummary');
  if (sumEl) {
    const pausePart = ledger.pausedReason ? ` · ⚠️ 熔断：${ledger.pausedReason}` : '';
    sumEl.textContent = `今日账本 (${ledger.dateStr || '-'})：说说 ${ledger.posts ?? 0}/${cfg.dailyPostLimit ?? 3} · 互动 ${ledger.interactions ?? 0}/${cfg.dailyInteractLimit ?? 20} · 日程定时已发：${ledger.autoPostedToday ? '是' : '否'}${pausePart}`;
  }
  if (fillForm) {
    if (typeof window !== 'undefined') window.__qzHydratingForm = true;
    try {
      const setChk = (id, v) => { const el = document.getElementById(id); if (el) el.checked = Boolean(v); };
      const setVal = (id, v) => { const el = document.getElementById(id); if (el && v !== undefined) el.value = String(v); };
      setChk('qzEnabled', cfg.enabled === true);
      setChk('qzAllowAutoSchedulePost', cfg.allowAutoSchedulePost === true);
      setChk('qzLinkStudioSelfie', cfg.linkStudioSelfie !== false);
      setVal('qzCookieMode', cfg.cookieMode || 'onebot');
      setVal('qzDailyPostLimit', cfg.dailyPostLimit ?? 3);
      setVal('qzMinPostIntervalMin', cfg.minPostIntervalMin ?? 30);
      setVal('qzDailyInteractLimit', cfg.dailyInteractLimit ?? 20);
      setVal('qzAutoPostHour', cfg.autoPostHour ?? 20);
      setVal('qzManualCookie', cfg.manualCookie || '');
      setVal('qzWebhookUrl', cfg.webhookUrl || '');
    } finally {
      if (typeof window !== 'undefined') window.__qzHydratingForm = false;
    }
  }
}

async function loadQzoneStatus({ fillForm = false, verify = false } = {}) {
  try {
    const r = await api('/api/qzone/status' + (verify ? '?verify=1' : ''));
    if (r?.ok) renderQzoneSnapshot(r, { fillForm });
  } catch {}
}

let __qzAutoSaveTimer = null;
async function saveQzoneConfigFromUi({ silentToast = false } = {}) {
  const saveBtn = document.getElementById('qzSaveConfigBtn');
  if (saveBtn) saveBtn.disabled = true;
  const msgEl = document.getElementById('qzStatusMsg');
  try {
    const payload = {
      enabled: Boolean(document.getElementById('qzEnabled')?.checked),
      allowAutoSchedulePost: Boolean(document.getElementById('qzAllowAutoSchedulePost')?.checked),
      linkStudioSelfie: Boolean(document.getElementById('qzLinkStudioSelfie')?.checked),
      cookieMode: document.getElementById('qzCookieMode')?.value || 'onebot',
      dailyPostLimit: Number(document.getElementById('qzDailyPostLimit')?.value ?? 3),
      minPostIntervalMin: Number(document.getElementById('qzMinPostIntervalMin')?.value ?? 30),
      dailyInteractLimit: Number(document.getElementById('qzDailyInteractLimit')?.value ?? 20),
      autoPostHour: Number(document.getElementById('qzAutoPostHour')?.value ?? 20),
      manualCookie: document.getElementById('qzManualCookie')?.value ?? '',
      webhookUrl: document.getElementById('qzWebhookUrl')?.value?.trim() || '',
    };
    const r = await api('/api/qzone/config', 'POST', { config: payload });
    if (!r?.ok) throw new Error(r?.error || '保存失败');
    renderQzoneSnapshot(r, { fillForm: true });
    const refreshNote = r.mcpRefreshed ? '（MCP 热插拔已刷新）' : '';
    if (msgEl) { msgEl.textContent = `✅ 已自动保存${refreshNote}`; msgEl.className = 'meta ok'; }
    if (typeof window !== 'undefined' && window.__lgAppleMotion?.showAutoSaveWhisper) {
      window.__lgAppleMotion.showAutoSaveWhisper('section-v2-qzone');
    }
    if (!silentToast || r.mcpRefreshed) showConsoleToast(`✅ QQ 空间配置已保存${refreshNote}`);
  } catch (err) {
    if (msgEl) { msgEl.textContent = '❌ ' + (err?.message ?? err); msgEl.className = 'meta err'; }
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
}
document.getElementById('qzSaveConfigBtn')?.addEventListener('click', function () {
  if (__qzAutoSaveTimer) { clearTimeout(__qzAutoSaveTimer); __qzAutoSaveTimer = null; }
  void saveQzoneConfigFromUi({ silentToast: false });
});
for (const id of ['qzEnabled', 'qzAllowAutoSchedulePost', 'qzLinkStudioSelfie', 'qzCookieMode', 'qzDailyPostLimit', 'qzMinPostIntervalMin', 'qzDailyInteractLimit', 'qzAutoPostHour', 'qzManualCookie', 'qzWebhookUrl']) {
  document.getElementById(id)?.addEventListener('change', (ev) => {
    if (ev) ev.__v2AutoSaveHandled = true;
    if (typeof window !== 'undefined' && (window.__qzHydratingForm || window.__v2HydratingForm)) return;
    if (__qzAutoSaveTimer) clearTimeout(__qzAutoSaveTimer);
    __qzAutoSaveTimer = setTimeout(() => {
      __qzAutoSaveTimer = null;
      void saveQzoneConfigFromUi({ silentToast: true });
    }, 300);
  });
}

document.getElementById('qzTestCookieBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  const msgEl = document.getElementById('qzStatusMsg');
  try {
    const r = await api('/api/qzone/test-cookie', 'POST', {});
    if (!r?.ok) throw new Error(r?.error || '获取 Cookie 失败');
    if (msgEl) { msgEl.textContent = `✅ Cookie 有效 (QQ=${r.uin}, 来源=${r.source || r.mode})`; msgEl.className = 'meta ok'; }
    await loadQzoneStatus({ fillForm: false });
  } catch (err) {
    if (msgEl) { msgEl.textContent = '❌ ' + (err?.message ?? err); msgEl.className = 'meta err'; }
  } finally {
    this.disabled = false;
  }
});

document.getElementById('qzListFeedsBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  const msgEl = document.getElementById('qzStatusMsg');
  try {
    const r = await api('/api/qzone/action', 'POST', { action: 'list_feeds', count: 3 });
    if (!r?.ok) throw new Error(r?.error || '读取说说失败');
    const first = Array.isArray(r.feeds) && r.feeds[0] ? `最新：${r.feeds[0].content.slice(0, 32)}` : '暂无说说';
    if (msgEl) { msgEl.textContent = `✅ 读取到 ${r.feeds?.length ?? 0} 条说说（${first}）`; msgEl.className = 'meta ok'; }
  } catch (err) {
    if (msgEl) { msgEl.textContent = '❌ ' + (err?.message ?? err); msgEl.className = 'meta err'; }
  } finally {
    this.disabled = false;
  }
});

document.getElementById('qzClearPauseBtn')?.addEventListener('click', async function () {
  await api('/api/qzone/clear-pause', 'POST', {});
  await loadQzoneStatus({ fillForm: false });
  showConsoleToast('🔓 已解除空间风控熔断');
});

document.getElementById('qzQuickPostBtn')?.addEventListener('click', async function () {
  const input = document.getElementById('qzQuickPostInput');
  const content = String(input?.value || '').trim();
  if (!content) { showConsoleToast('请先输入说说内容'); return; }
  this.disabled = true;
  const msgEl = document.getElementById('qzStatusMsg');
  try {
    const r = await api('/api/qzone/action', 'POST', { action: 'publish', content });
    if (!r?.ok) throw new Error(r?.error || '发布失败');
    if (input) input.value = '';
    if (msgEl) { msgEl.textContent = `✅ 已发布说说 (tid=${r.tid || 'ok'})`; msgEl.className = 'meta ok'; }
    await loadQzoneStatus({ fillForm: false });
  } catch (err) {
    if (msgEl) { msgEl.textContent = '❌ ' + (err?.message ?? err); msgEl.className = 'meta err'; }
  } finally {
    this.disabled = false;
  }
});

document.getElementById('qzAutoPostNowBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  const msgEl = document.getElementById('qzStatusMsg');
  try {
    const r = await api('/api/qzone/action', 'POST', { action: 'auto_post_now' });
    if (!r?.ok) throw new Error(r?.error || '试发日程说说失败');
    if (msgEl) { msgEl.textContent = `✅ 已发日程说说：${String(r.content || '').slice(0, 36)}`; msgEl.className = 'meta ok'; }
    await loadQzoneStatus({ fillForm: false });
  } catch (err) {
    if (msgEl) { msgEl.textContent = '❌ ' + (err?.message ?? err); msgEl.className = 'meta err'; }
  } finally {
    this.disabled = false;
  }
});
