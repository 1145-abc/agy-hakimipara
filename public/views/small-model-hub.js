// 小模型与唤醒预判统一中枢 (public/views/small-model-hub.js)
// 将原分散在「猫猫记忆 -> 语义增强」「发言模式 -> 水话过滤」「好感/换窗压缩」的小模型配置收拢至运行总览「模型与思考强度」主卡下方。
(function initSmallModelHub() {
  'use strict';

  var hubState = {
    loaded: false,
    saving: false,
    semanticAux: null,
    silenceJudge: { mode: 'shadow', threshold: 0.45, judgeDriver: 'hybrid' },
    silenceStats: null,
    tasks: {
      sleepLlmEnabled: false,
      rolloverAutoSummary: true,
      affectionAutoBg: false,
    },
  };

  var RECOMMENDED_LIGHT_MODELS = [
    { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash · 极速轻量（推荐）' },
    { id: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low) · 均衡省流' },
  ];

  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function collectCatalogLightModels() {
    var seen = Object.create(null);
    var out = [];
    RECOMMENDED_LIGHT_MODELS.forEach(function (m) {
      seen[m.id] = true;
      out.push({ id: m.id, label: m.label });
    });
    try {
      if (typeof msFamilies !== 'undefined' && Array.isArray(msFamilies)) {
        msFamilies.forEach(function (fam) {
          var bid = String((fam && fam.baseId) || '').trim();
          if (!bid) return;
          var clean = String(fam.cleanName || bid).trim();
          var variants = /hydrogen|neon|carbon|argon/i.test(bid) && !/-(?:low|medium|high|max)$/i.test(bid)
            ? [bid + '-low', bid]
            : [bid];
          variants.forEach(function (vid) {
            if (seen[vid]) return;
            seen[vid] = true;
            var tag = /flash|low|haiku|mini|lite/i.test(vid) ? ' · 轻量' : '';
            out.push({ id: vid, label: (vid.endsWith('-low') ? clean + ' (Low)' : clean) + tag + ' · ' + vid });
          });
        });
      }
    } catch (_) {}
    return out;
  }

  function encodeModelOptionValue(sem) {
    if (!sem || !sem.enabled) return 'off';
    if (sem.backend === 'openai-compatible') return 'custom-openai';
    var m = String(sem.antigravityModel || 'gemini-4-hydrogen-low').trim() || 'gemini-4-hydrogen-low';
    return 'agy:' + m;
  }

  function encodeStrategyValue(sj, sem) {
    var mode = (sj && sj.mode) || 'shadow';
    if (mode === 'off') return 'off';
    if (mode === 'shadow') return 'shadow';
    var driver = (sj && sj.judgeDriver) || 'hybrid';
    var hasSmallModel = Boolean(sem && sem.enabled);
    if (!hasSmallModel || driver === 'rule-only' || (!sem.llmSilenceJudgeEnabled && driver !== 'llm-all')) {
      return 'rule_active';
    }
    if (driver === 'llm-all') return 'llm_all_active';
    return 'hybrid_active';
  }

  function populateModelDropdown(currentSem) {
    var sel = document.getElementById('smhModelSelect');
    if (!sel) return;
    var curVal = encodeModelOptionValue(currentSem);
    var catalog = collectCatalogLightModels();
    var hasCurAgy = false;
    if (curVal.indexOf('agy:') === 0) {
      var targetId = curVal.slice(4);
      hasCurAgy = catalog.some(function (x) { return x.id === targetId; });
      if (!hasCurAgy && targetId) {
        catalog.unshift({ id: targetId, label: targetId + '（当前已配）' });
      }
    }

    var optsHtml = [];
    optsHtml.push('<option value="off">不使用小模型（纯 0-Token 本地规则）</option>');
    optsHtml.push('<optgroup label="客户端内置轻量模型（免填 Key）">');
    catalog.forEach(function (m) {
      optsHtml.push('<option value="agy:' + esc(m.id) + '">' + esc(m.label) + '</option>');
    });
    optsHtml.push('</optgroup>');
    optsHtml.push('<optgroup label="外部 / 免费 Flash API 或本地 Ollama">');
    optsHtml.push('<option value="custom-openai">自定义 OpenAI 兼容 API / 免费 Flash 渠道…</option>');
    optsHtml.push('</optgroup>');

    sel.innerHTML = optsHtml.join('');
    sel.value = curVal;
    if (sel.value !== curVal) sel.value = 'off';
  }

  function syncCustomOpenaiVisibility() {
    var sel = document.getElementById('smhModelSelect');
    var box = document.getElementById('smhOpenaiBox');
    if (!sel || !box) return;
    box.hidden = sel.value !== 'custom-openai';
  }

  function renderStatsLine(stats) {
    var el = document.getElementById('smhStatsSummary');
    if (!el) return;
    if (!stats || typeof stats !== 'object') {
      el.textContent = '暂无预判统计';
      return;
    }
    var savedK = Math.round(((Number(stats.estimatedSavedTokens) || 0) / 1000) * 10) / 10;
    var parts = [
      '软触发评估 ' + (Number(stats.totalEvaluated) || 0) + ' 次',
      '硬触发直放 ' + (Number(stats.directBypassed) || 0) + ' 次',
      '已拦水话 ' + (Number(stats.actuallyBlocked) || 0) + ' 次（约省 ' + savedK + 'k Token）',
    ];
    if (Number(stats.llmEvaluated) > 0) {
      parts.push('小模型精判 ' + stats.llmEvaluated + ' 次（纠偏 ' + (Number(stats.llmOverrides) || 0) + ' 次）');
    }
    el.textContent = parts.join(' · ');
  }

  function syncLegacyMirrorInputs(data) {
    if (!data) return;
    var sem = data.semanticAux || {};
    var sj = data.silenceJudge || {};
    var setChk = function (id, val) {
      var n = document.getElementById(id);
      if (n) n.checked = Boolean(val);
    };
    var setVal = function (id, val) {
      var n = document.getElementById(id);
      if (n && document.activeElement !== n) n.value = String(val == null ? '' : val);
    };
    setChk('semAuxEnabled', sem.enabled);
    setChk('semAuxSilenceLlm', sem.llmSilenceJudgeEnabled);
    setChk('semAuxSleepLlm', sem.sleepLlmEnabled);
    setVal('semAuxBackend', sem.backend || 'antigravity');
    setVal('semAuxAgyModel', sem.antigravityModel || 'gemini-4-hydrogen-low');
    setVal('semAuxOpenaiUrl', sem.openaiBaseUrl || '');
    setVal('semAuxOpenaiModel', sem.openaiChatModel || '');

    // 同步发言模式页的水话过滤只读/镜像控件
    setVal('sjModeSelect', sj.mode || 'shadow');
    var pct = Math.round((Number(sj.threshold) || 0.45) * 100);
    setVal('sjThresholdSlider', pct);
    var sjVal = document.getElementById('sjThresholdVal');
    if (sjVal) sjVal.textContent = (pct / 100).toFixed(2);
  }

  function applyHubSnapshotToDom(data) {
    if (!data || !data.ok) return;
    hubState.loaded = true;
    hubState.semanticAux = data.semanticAux || {};
    hubState.silenceJudge = data.silenceJudge || { mode: 'shadow', threshold: 0.45, judgeDriver: 'hybrid' };
    hubState.silenceStats = data.silenceStats || null;
    hubState.tasks = Object.assign({}, hubState.tasks, data.tasks || {});

    populateModelDropdown(hubState.semanticAux);
    syncCustomOpenaiVisibility();

    var stratEl = document.getElementById('smhStrategySelect');
    if (stratEl) {
      stratEl.value = encodeStrategyValue(hubState.silenceJudge, hubState.semanticAux);
    }

    var urlEl = document.getElementById('smhOpenaiUrl');
    if (urlEl && document.activeElement !== urlEl) urlEl.value = hubState.semanticAux.openaiBaseUrl || '';
    var modEl = document.getElementById('smhOpenaiModel');
    if (modEl && document.activeElement !== modEl) modEl.value = hubState.semanticAux.openaiChatModel || '';
    var keyEl = document.getElementById('smhOpenaiKey');
    if (keyEl) {
      keyEl.placeholder = hubState.semanticAux.hasOpenaiApiKey
        ? '已保存密钥（留空保持不变，不填则自动复用主 API Key）'
        : '留空可自动复用主聊天 API Key';
    }

    var thPct = Math.round((Number(hubState.silenceJudge.threshold) || 0.45) * 100);
    var thSlider = document.getElementById('smhThresholdSlider');
    var thLabel = document.getElementById('smhThresholdVal');
    if (thSlider && document.activeElement !== thSlider) thSlider.value = String(thPct);
    if (thLabel) thLabel.textContent = (thPct / 100).toFixed(2);

    var chkSleep = document.getElementById('smhTaskSleepChk');
    if (chkSleep) chkSleep.checked = Boolean(hubState.tasks.sleepLlmEnabled);
    var chkRoll = document.getElementById('smhTaskRolloverChk');
    if (chkRoll) chkRoll.checked = Boolean(hubState.tasks.rolloverAutoSummary);
    var chkAff = document.getElementById('smhTaskAffectionChk');
    if (chkAff) chkAff.checked = Boolean(hubState.tasks.affectionAutoBg);

    var hintEl = document.getElementById('smhCurrentModelHint');
    if (hintEl) {
      if (!hubState.semanticAux.enabled) {
        hintEl.textContent = '当前：未启用小模型（零额外 Token 开销，水话过滤走纯本地规则打分）。';
      } else if (hubState.semanticAux.backend === 'openai-compatible') {
        hintEl.textContent = '当前：外部小模型 ' + (hubState.semanticAux.openaiChatModel || 'gpt-4o-mini') + ' · 仅输出极短 JSON / YES-NO，实测约 100 Token/次。';
      } else {
        hintEl.textContent = '当前：内置 ' + (hubState.semanticAux.antigravityModel || 'gemini-4-hydrogen-low') + ' · 免配 Key，单次预判仅约 100 Token。';
      }
    }

    renderStatsLine(hubState.silenceStats);
    syncLegacyMirrorInputs(data);
  }

  async function refreshSmallModelHub() {
    if (typeof api !== 'function') return;
    try {
      var res = await api('/api/small-model-hub');
      if (res && res.ok) applyHubSnapshotToDom(res);
    } catch (_) {}
  }

  function buildSavePayloadFromDom() {
    var modelVal = document.getElementById('smhModelSelect')?.value || 'off';
    var stratVal = document.getElementById('smhStrategySelect')?.value || 'hybrid_active';
    var thPct = Number(document.getElementById('smhThresholdSlider')?.value || 45);
    var threshold = Math.min(0.85, Math.max(0.15, Number((thPct / 100).toFixed(2))));

    var semEnabled = modelVal !== 'off';
    var backend = modelVal === 'custom-openai' ? 'openai-compatible' : 'antigravity';
    var agyModel = modelVal.indexOf('agy:') === 0
      ? modelVal.slice(4)
      : ((hubState.semanticAux && hubState.semanticAux.antigravityModel) || 'gemini-4-hydrogen-low');

    // 如果用户选了需要小模型的预判策略，但小模型选在 off，自动帮他切到默认推荐轻量模型！
    if (!semEnabled && (stratVal === 'hybrid_active' || stratVal === 'llm_all_active')) {
      semEnabled = true;
      backend = 'antigravity';
      agyModel = 'gemini-3.8-flash';
    }

    var sjMode = 'active';
    var judgeDriver = 'hybrid';
    var llmSilenceJudgeEnabled = false;

    if (stratVal === 'off') {
      sjMode = 'off';
      judgeDriver = semEnabled ? 'hybrid' : 'rule-only';
      llmSilenceJudgeEnabled = false;
    } else if (stratVal === 'shadow') {
      sjMode = 'shadow';
      judgeDriver = semEnabled ? 'hybrid' : 'rule-only';
      llmSilenceJudgeEnabled = semEnabled;
    } else if (stratVal === 'rule_active') {
      sjMode = 'active';
      judgeDriver = 'rule-only';
      llmSilenceJudgeEnabled = false;
    } else if (stratVal === 'llm_all_active') {
      sjMode = 'active';
      judgeDriver = 'llm-all';
      llmSilenceJudgeEnabled = true;
    } else {
      sjMode = 'active';
      judgeDriver = 'hybrid';
      llmSilenceJudgeEnabled = true;
    }

    var sleepChk = Boolean(document.getElementById('smhTaskSleepChk')?.checked);
    var rollChk = Boolean(document.getElementById('smhTaskRolloverChk')?.checked);
    var affChk = Boolean(document.getElementById('smhTaskAffectionChk')?.checked);

    var semPatch = {
      enabled: semEnabled,
      backend: backend,
      antigravityModel: agyModel,
      llmSilenceJudgeEnabled: llmSilenceJudgeEnabled,
      sleepLlmEnabled: sleepChk,
    };
    if (backend === 'openai-compatible') {
      semPatch.openaiBaseUrl = document.getElementById('smhOpenaiUrl')?.value?.trim() || '';
      semPatch.openaiChatModel = document.getElementById('smhOpenaiModel')?.value?.trim() || '';
      var k = document.getElementById('smhOpenaiKey')?.value?.trim() || '';
      if (k) semPatch.openaiApiKey = k;
    }

    return {
      silenceJudge: {
        mode: sjMode,
        threshold: threshold,
        judgeDriver: judgeDriver,
      },
      semanticAux: semPatch,
      tasks: {
        sleepLlmEnabled: sleepChk,
        rolloverAutoSummary: rollChk,
        affectionAutoBg: affChk,
      },
    };
  }

  async function saveSmallModelHub(toastText) {
    if (typeof api !== 'function' || hubState.saving) return;
    hubState.saving = true;
    var statusMsg = document.getElementById('smhSaveStatus');
    if (statusMsg) statusMsg.textContent = '保存中…';
    try {
      var payload = buildSavePayloadFromDom();
      var res = await api('/api/small-model-hub', 'POST', payload);
      var keyEl = document.getElementById('smhOpenaiKey');
      if (keyEl) keyEl.value = '';
      if (res && res.ok) {
        applyHubSnapshotToDom(res);
        if (statusMsg) statusMsg.textContent = '已生效';
        if (toastText && typeof showConsoleToast === 'function') showConsoleToast(toastText);
      }
    } catch (err) {
      if (statusMsg) statusMsg.textContent = '保存失败：' + (err?.message || err);
      if (typeof showConsoleToast === 'function') showConsoleToast('❌ 小模型配置保存失败：' + (err?.message || err));
    } finally {
      hubState.saving = false;
    }
  }

  function bindSmallModelHubEvents() {
    var panel = document.getElementById('smallModelHubPanel');
    if (!panel || panel.dataset.smhBound === '1') return;
    panel.dataset.smhBound = '1';

    document.getElementById('smhModelSelect')?.addEventListener('change', function () {
      syncCustomOpenaiVisibility();
      var val = this.value;
      var stratEl = document.getElementById('smhStrategySelect');
      // 选了具体小模型且原先在纯规则档时，顺手切到省流推荐档；选了不使用小模型且原先在小模型档时，回退纯规则档
      if (val !== 'off' && stratEl && stratEl.value === 'rule_active') {
        stratEl.value = 'hybrid_active';
      } else if (val === 'off' && stratEl && (stratEl.value === 'hybrid_active' || stratEl.value === 'llm_all_active')) {
        stratEl.value = 'rule_active';
      }
      if (val !== 'custom-openai') {
        void saveSmallModelHub('✅ 小模型与唤醒预判已即时生效');
      }
    });

    document.getElementById('smhStrategySelect')?.addEventListener('change', function () {
      void saveSmallModelHub('✅ 唤醒预判范围已更新');
    });

    document.getElementById('smhThresholdSlider')?.addEventListener('input', function () {
      var lbl = document.getElementById('smhThresholdVal');
      if (lbl) lbl.textContent = (Number(this.value || 45) / 100).toFixed(2);
    });
    document.getElementById('smhThresholdSlider')?.addEventListener('change', function () {
      void saveSmallModelHub('✅ 预判严格度已更新');
    });

    ['smhTaskSleepChk', 'smhTaskRolloverChk', 'smhTaskAffectionChk'].forEach(function (cid) {
      document.getElementById(cid)?.addEventListener('change', function () {
        void saveSmallModelHub('✅ 小模型后台任务开关已同步');
      });
    });

    document.getElementById('smhOpenaiSaveBtn')?.addEventListener('click', function () {
      void saveSmallModelHub('✅ 自定义小模型 API 已保存生效');
    });

    document.getElementById('smhTestBtn')?.addEventListener('click', async function () {
      if (typeof api !== 'function') return;
      var statusMsg = document.getElementById('smhSaveStatus');
      if (statusMsg) statusMsg.textContent = '测速中…';
      try {
        await saveSmallModelHub('');
        var r = await api('/api/semantic-aux/test', 'POST', {});
        if (r && r.chat && r.chat.ok) {
          var txt = '连通正常 (' + r.chat.model + ' · ' + r.chat.latencyMs + 'ms)';
          if (statusMsg) statusMsg.textContent = txt;
          if (typeof showConsoleToast === 'function') showConsoleToast('✅ 小模型' + txt);
        } else {
          var errTxt = (r && r.chat && r.chat.error) || (r && r.error) || '未连通';
          if (statusMsg) statusMsg.textContent = '测试失败：' + errTxt;
          if (typeof showConsoleToast === 'function') showConsoleToast('❌ 小模型连通失败：' + errTxt);
        }
      } catch (err) {
        if (statusMsg) statusMsg.textContent = '测试失败：' + (err?.message || err);
      }
    });

    document.getElementById('smhResetStatsBtn')?.addEventListener('click', async function () {
      if (typeof api !== 'function') return;
      try {
        var r = await api('/api/small-model-hub', 'POST', { resetStats: true });
        if (r && r.ok) {
          applyHubSnapshotToDom(r);
          if (typeof showConsoleToast === 'function') showConsoleToast('✅ 已清空唤醒预判统计');
        }
      } catch (_) {}
    });

    // 跨页面「去总览配置小模型」快捷跳转按钮
    document.querySelectorAll('[data-jump-small-model-hub]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var ovBtn = document.querySelector('#mainNav .nav-item[data-view="overview"]');
        if (ovBtn && typeof ovBtn.click === 'function') ovBtn.click();
        setTimeout(function () {
          var target = document.getElementById('smallModelHubPanel');
          if (target && typeof target.scrollIntoView === 'function') {
            target.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }
        }, 120);
      });
    });
  }

  window.refreshSmallModelHub = refreshSmallModelHub;

  function boot() {
    bindSmallModelHubEvents();
    void refreshSmallModelHub();
    // 当主模型目录异步加载完后，补刷一次下拉列表以收录全部客户端轻量模型
    setTimeout(function () {
      if (hubState.loaded) populateModelDropdown(hubState.semanticAux);
    }, 1600);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
