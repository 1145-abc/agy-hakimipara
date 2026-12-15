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

  const isManualTuning = normActive === '';
  const customCardEl = document.getElementById('v2CustomPresetCard');
  if (customCardEl) {
    const customBadgeEl = document.getElementById('v2CustomPresetBadge');
    const customDescEl = document.getElementById('v2CustomPresetDesc');
    const customCapEl = document.getElementById('v2CustomPresetCap');
    if (isManualTuning) {
      customCardEl.hidden = false;
      customCardEl.dataset.manualTuning = '1';
      if (customBadgeEl) customBadgeEl.textContent = '手动微调';
      if (customDescEl) {
        customDescEl.textContent = v2CustomPresetsCache.length > 0
          ? '当前微调已热生效 · 未覆盖已存预设'
          : '当前微调已热生效 · 点此可另存为预设';
      }
      if (customCapEl) customCapEl.textContent = '✓ 生效中';
    } else {
      delete customCardEl.dataset.manualTuning;
      if (v2CustomPresetsCache.length === 0) {
        customCardEl.hidden = false;
        if (customBadgeEl) customBadgeEl.textContent = '未存';
        if (customDescEl) customDescEl.textContent = '支持保存多套 · 不会被覆盖';
        if (customCapEl) customCapEl.textContent = '点此新建';
      } else {
        customCardEl.hidden = true;
      }
    }
  }

  document.querySelectorAll('[data-v2-eco-preset]').forEach((btn) => {
    if (btn.hidden) {
      btn.classList.remove('primary', 'is-active');
      return;
    }
    const isCustomBtn = btn.dataset.v2EcoPreset === 'custom';
    const isCustomEmpty = isCustomBtn && v2CustomPresetsCache.length === 0;
    const on = isCustomBtn
      ? (isManualTuning || (!isCustomEmpty && normActive === 'custom'))
      : (btn.dataset.v2EcoPreset === normActive);
    btn.classList.toggle('primary', on);
    btn.classList.toggle('is-active', on);
    const act = btn.querySelector('.v2-preset-action');
    if (act) {
      act.textContent = isCustomBtn
        ? (isManualTuning ? '另存预设' : (isCustomEmpty ? '新建' : (on ? '✓ 生效中' : '切换')))
        : (on ? '✓ 生效中' : '切换');
    }
    if (on && !isManualTuning) {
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
    const isActivelyDraggingSlider = (el) => Boolean(el && typeof window !== 'undefined' && window.__lgRangeDragging && document.activeElement === el);
    if (probSlider && !isActivelyDraggingSlider(probSlider)) probSlider.value = String(Math.min(30, Math.max(0, Math.round(Number(w.recommendedProbability ?? 0.05) * 100))));
    if (hourSlider && !isActivelyDraggingSlider(hourSlider)) hourSlider.value = String(Math.min(60, Math.max(5, Math.round(Number(w.maxWakePerHour ?? 12)))));
    if (concSlider && !isActivelyDraggingSlider(concSlider)) {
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
      const resolvedPreset = typeof r?.config?.activePreset === 'string' ? r.config.activePreset : '';
      if (!preserveActivePreset) syncV2PresetCards(resolvedPreset);
      updateV2PromptOverheadCard();
      renderV2FeatureHub();
      if (typeof syncWakeSliderLabels === 'function') syncWakeSliderLabels();
      if (typeof renderV2WakeMonitor === 'function') void renderV2WakeMonitor();
      if (typeof window !== 'undefined' && window.__lgAppleMotion?.showAutoSaveWhisper) {
        window.__lgAppleMotion.showAutoSaveWhisper('section-social-v2');
      }
    } else {
      await loadV2Config({ preserveFocused: true });
      const resolvedPreset = typeof r?.config?.activePreset === 'string' ? r.config.activePreset : '';
      if (!preserveActivePreset) syncV2PresetCards(resolvedPreset);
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
  if (!list.length) { patchHtmlIfChanged(box, renderAppleEmptyState({ icon: 'tray', title: '暂无工具调用记录' })); return; }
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
function cancelScopedV2AutoSave() {
  if (__v2ScopedAutoSaveTimer) {
    clearTimeout(__v2ScopedAutoSaveTimer);
    __v2ScopedAutoSaveTimer = null;
  }
}
if (typeof window !== 'undefined') window.__cancelScopedV2AutoSave = cancelScopedV2AutoSave;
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
    let presetRes = null;
    if (hasV2) {
      const r = await api('/api/socialV2/config', 'POST', v2Patch);
      if (!r || !r.ok) throw new Error(r?.error || '功能开关批量保存失败');
      presetRes = r;
    } else if (hasSlang) {
      try { presetRes = await api('/api/socialV2/config', 'POST', { activePreset: '' }); } catch {}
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
    syncV2PresetCards(typeof presetRes?.config?.activePreset === 'string' ? presetRes.config.activePreset : '');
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
    let presetRes = null;
    if (f.slang) {
      r = await api('/api/slang/config', 'POST', { [f.slang]: on });
      try { presetRes = await api('/api/socialV2/config', 'POST', { activePreset: '' }); } catch {}
    } else {
      r = await api('/api/socialV2/config', 'POST', { ...f.body(on), activePreset: '' });
      presetRes = r;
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
    syncV2PresetCards(typeof presetRes?.config?.activePreset === 'string' ? presetRes.config.activePreset : '');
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

