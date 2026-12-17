// ── 猫的记忆 · 群共享记忆、冲突裁决、原始消息流、语义增强、唤醒透视、Sleep Wiki、死信队列与跨平台身份绑定（自 memory.js 拆分解耦） ──

async function loadSilenceJudge() {
  try {
    const r = await api('/api/silence-judge');
    if (!r || !r.ok) return;
    const cfg = r.config || {};
    const st = r.stats || {};
    const sel = document.getElementById('sjModeSelect');
    const sl = document.getElementById('sjThresholdSlider');
    const lbl = document.getElementById('sjThresholdVal');
    const sum = document.getElementById('sjStatsSummary');
    if (sel) sel.value = cfg.mode || 'shadow';
    if (sl) {
      sl.value = String(Math.round((Number(cfg.threshold) || 0.45) * 100));
      if (typeof setLgSliderPct === 'function') setLgSliderPct(sl);
    }
    if (lbl) lbl.textContent = (Number(cfg.threshold) || 0.45).toFixed(2);
    if (sum) {
      sum.textContent = `已预审 ${st.totalEvaluated || 0} 次 · 建议跳过 ${st.wouldSkip || 0} 次 (${st.skipRatePct || 0}%) · 实际拦截 ${st.actuallyBlocked || 0} 次（约省 ${(Math.round((st.estimatedSavedTokens || 0) / 1000))}k tokens）`;
    }
  } catch {}
}

document.getElementById('sjThresholdSlider')?.addEventListener('input', function () {
  const lbl = document.getElementById('sjThresholdVal');
  if (lbl) lbl.textContent = (Number(this.value) / 100).toFixed(2);
  if (typeof setLgSliderPct === 'function') setLgSliderPct(this);
});
document.getElementById('sjModeSelect')?.addEventListener('change', async function () {
  const th = Number(document.getElementById('sjThresholdSlider')?.value || 45) / 100;
  const r = await api('/api/silence-judge', 'POST', { mode: this.value, threshold: th });
  if (r && r.ok) {
    showConsoleToast(`⚖️ 沉默轮判官已切换为「${this.value}」`);
    void loadSilenceJudge();
  }
});
document.getElementById('sjThresholdSlider')?.addEventListener('change', async function () {
  const mode = document.getElementById('sjModeSelect')?.value || 'shadow';
  const r = await api('/api/silence-judge', 'POST', { mode, threshold: Number(this.value) / 100 });
  if (r && r.ok) void loadSilenceJudge();
});
document.getElementById('sjResetStatsBtn')?.addEventListener('click', async () => {
  await api('/api/silence-judge', 'POST', { resetStats: true });
  showConsoleToast('已清空沉默轮判官统计');
  void loadSilenceJudge();
});

const MEM_CATS = ['喜好', '生活', '事件', '性格', '技术', '身份', '称呼', '关系', '共识', '群规', '梗', '其他'];

const AFF_UI_STAGES = [
  { key: 'dislike', label: '不喜', icon: '💢', color: '#ef4444', range: '-20~-1', hint: '冷淡克制、保持明显距离感，不迎合讨好' },
  { key: 'normal', label: '正常', icon: '🙂', color: '#64748b', range: '0~19', hint: '普通群友社交距离，自然随性接话' },
  { key: 'familiar', label: '熟悉', icon: '😊', color: '#0ea5e9', range: '20~39', hint: '混熟的朋友，放松接梗与日常吐槽' },
  { key: 'close', label: '亲近', icon: '💚', color: '#10b981', range: '40~59', hint: '亲近好友，热络主动、偏心帮腔与开玩笑' },
  { key: 'intimate', label: '亲密', icon: '💜', color: '#8b5cf6', range: '60~79', hint: '亲密信赖挚友，主动关心、损友互怼或撒娇' },
  { key: 'yearning', label: '思慕', icon: '💗', color: '#ec4899', range: '80~100', hint: '满心偏爱与思慕，温柔护短、偶有拌嘴也很快心软' },
];

function renderChipEditor(editorId, arr, placeholder, onChange) {
  const editor = document.getElementById(editorId);
  if (!editor) return;
  const chips = arr.map((val, idx) =>
    `<span class="mem-tag-chip">${esc(val)}<button type="button" data-chip-rm="${idx}" aria-label="移除 ${esc(val)}">×</button></span>`,
  ).join('');
  editor.innerHTML = `${chips}<input type="text" class="mem-tag-input" placeholder="${esc(placeholder)}" maxlength="24">`;
  editor.querySelectorAll('[data-chip-rm]').forEach((btn) => {
    btn.addEventListener('click', () => {
      arr.splice(Number(btn.dataset.chipRm), 1);
      renderChipEditor(editorId, arr, placeholder, onChange);
      onChange?.();
    });
  });
  const inp = editor.querySelector('.mem-tag-input');
  inp?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      const v = inp.value.trim().slice(0, 24);
      if (v && !arr.includes(v) && arr.length < 8) {
        arr.push(v);
        renderChipEditor(editorId, arr, placeholder, onChange);
        editor.querySelector('.mem-tag-input')?.focus();
        onChange?.();
      } else {
        inp.value = '';
      }
    }
  });
}

function renderFactRowHtml(f, { allowArchive = true } = {}) {
  const catOpts = MEM_CATS.map((c) => `<option value="${esc(c)}"${(f.category || '其他') === c ? ' selected' : ''}>${esc(c)}</option>`).join('');
  const impOpts = [5, 4, 3, 2, 1].map((n) => `<option value="${n}"${Number(f.importance) === n ? ' selected' : ''}>★${n}</option>`).join('');
  const isEpisodic = String(f.kind || '').toLowerCase() === 'episodic';
  const isNoInject = Boolean(f.noInject || f.no_inject);
  const kindPill = `<span class="mem-kind-pill${isEpisodic ? ' is-episodic' : ''}">${isEpisodic ? '短期事件' : '长期特征'}</span>`;
  const noInjectPill = isNoInject
    ? '<span class="mem-kind-pill apple-badge-indigo" title="永久保留、永不自动清理，且绝不自动注入对话上下文（0 Token）">📌 永久不注入</span>'
    : '';
  return `<div class="mem-fact-item" data-fact-id="${f.id}">
    <div class="mem-fact-main">
      <div style="flex:1;min-width:0">
        <div><span class="mem-cat-pill">${esc(f.category || '其他')}</span>${kindPill}${noInjectPill}${f.visibility === 'dm' ? '<span class="mem-remark-badge">私聊</span> ' : ''}${esc(f.content)}</div>
        ${f.quote ? `<details class="meta"><summary>查看来源原话</summary>${esc(f.quote)}</details>` : ''}
        <div class="meta">★${f.importance || 3} · 印证 ×${f.hits || 1}${f.fact_key ? ` · 键:${esc(f.fact_key)}` : ''}${f.event_date ? ` · 日期:${esc(f.event_date)}` : ''} · 更新 ${formatMemTime(f.updated_at)}</div>
      </div>
      <div class="row" style="gap:4px;flex-shrink:0">
        <button type="button" class="small" data-fact-noinject="${f.id}" data-noinject="${isNoInject ? '1' : '0'}" title="${isNoInject ? '恢复允许按相关度自动注入上下文' : '设为永久记忆卡：永不清理且绝不自动注入（0 Token）'}">${isNoInject ? '📤 恢复注入' : '📌 不注入'}</button>
        <button type="button" class="small" data-fact-meta-toggle="${f.id}">元信息</button>
        ${allowArchive ? `<button type="button" class="small is-subtle-danger" data-fact-archive="${f.id}">归档</button>` : ''}
      </div>
    </div>
    <div class="mem-fact-meta-box" data-fact-meta-box="${f.id}" hidden>
      <select data-fedit-cat="${f.id}" aria-label="分类">${catOpts}</select>
      <select data-fedit-kind="${f.id}" aria-label="时效类型">
        <option value="fact"${!isEpisodic ? ' selected' : ''}>长期特征</option>
        <option value="episodic"${isEpisodic ? ' selected' : ''}>短期事件</option>
      </select>
      <select data-fedit-imp="${f.id}" aria-label="重要度">${impOpts}</select>
      <input type="text" data-fedit-key="${f.id}" value="${esc(f.fact_key || '')}" placeholder="属性键 (如 情感.状态)">
      <input type="text" data-fedit-date="${f.id}" value="${esc(f.event_date || '')}" placeholder="发生日期 (YYYY-MM-DD)">
      <input type="text" data-fedit-content="${f.id}" value="${esc(f.content)}" style="grid-column:span 2">
      <label style="display:inline-flex;align-items:center;gap:4px;font-size:12px;cursor:pointer;grid-column:span 2"><input type="checkbox" data-fedit-noinject="${f.id}"${isNoInject ? ' checked' : ''} style="width:auto"> 📌 永久不注入（仅按需检索可见，0 自动注入且永不清理）</label>
      <button type="button" class="small primary" data-fact-save="${f.id}">保存条目</button>
    </div>
  </div>`;
}

function bindFactRowActions(root, onReload) {
  if (!root) return;
  const invokeReload = (info) => onReload?.(info);
  root.querySelectorAll('[data-fact-noinject]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const fid = Number(btn.dataset.factNoinject);
      const nextNoInject = btn.dataset.noinject !== '1';
      btn.disabled = true;
      try {
        const r = await api('/api/memory-v2/fact-update', 'POST', { id: fid, noInject: nextNoInject });
        if (r?.ok) {
          showConsoleToast(nextNoInject ? '📌 已设为永久记忆卡（0 自动注入且永不清理）' : '📤 已恢复自动按需注入');
          invokeReload({ action: 'noinject', id: fid, noInject: nextNoInject, rowEl: btn.closest?.('.mem-fact-item'), response: r });
        } else {
          showConsoleToast('⚠️ 操作失败');
        }
      } finally {
        if (btn.isConnected) btn.disabled = false;
      }
    });
  });
  root.querySelectorAll('[data-fact-meta-toggle]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const box = root.querySelector(`[data-fact-meta-box="${btn.dataset.factMetaToggle}"]`);
      if (box) box.hidden = !box.hidden;
    });
  });
  root.querySelectorAll('[data-fact-save]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const fid = Number(btn.dataset.factSave);
      const patch = {
        category: root.querySelector(`[data-fedit-cat="${fid}"]`)?.value,
        kind: root.querySelector(`[data-fedit-kind="${fid}"]`)?.value || 'fact',
        importance: Number(root.querySelector(`[data-fedit-imp="${fid}"]`)?.value) || 3,
        factKey: root.querySelector(`[data-fedit-key="${fid}"]`)?.value?.trim() || '',
        eventDate: root.querySelector(`[data-fedit-date="${fid}"]`)?.value?.trim() || '',
        content: root.querySelector(`[data-fedit-content="${fid}"]`)?.value?.trim() || '',
        noInject: Boolean(root.querySelector(`[data-fedit-noinject="${fid}"]`)?.checked),
      };
      const r = await api('/api/memory-v2/fact-update', 'POST', { id: fid, ...patch });
      if (r?.ok) {
        showConsoleToast('✅ 已更新记忆条目');
        invokeReload({ action: 'update', id: fid, patch, rowEl: btn.closest?.('.mem-fact-item'), response: r });
      } else {
        showConsoleToast('⚠️ 更新失败：请检查内容长度 (4~500 字)');
      }
    });
  });
  root.querySelectorAll('[data-fact-archive]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      const fid = Number(btn.dataset.factArchive);
      btn.disabled = true;
      try {
        const r = await api('/api/memory-v2/fact-archive', 'POST', { id: fid });
        if (r?.ok === false) {
          showConsoleToast('⚠️ 归档失败');
          return;
        }
        showConsoleToast('📦 已归档，可在「关系与归档 / 历史归档」中恢复');
        invokeReload({ action: 'archive', id: fid, rowEl: btn.closest?.('.mem-fact-item'), response: r });
      } finally {
        if (btn.isConnected) btn.disabled = false;
      }
    });
  });
  root.querySelectorAll('[data-fact-undo-supersede]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const fid = Number(btn.dataset.factUndoSupersede);
      btn.disabled = true;
      try {
        const r = await api('/api/memory-v2/fact-undo-supersede', 'POST', { id: fid });
        if (r?.ok) {
          const succTip = r.archivedSuccessorId ? `，并归档新条目 #${r.archivedSuccessorId}` : '';
          showConsoleToast(`⏪ 已撤销取代：恢复旧记忆 #${r.restoredId || fid}${succTip}`);
          invokeReload({ action: 'undo-supersede', id: fid, rowEl: btn.closest?.('.mem-fact-item'), response: r });
        } else {
          showConsoleToast('⚠️ 撤销取代失败：' + (r?.reason || '未知原因'));
        }
      } finally {
        if (btn.isConnected) btn.disabled = false;
      }
    });
  });
  root.querySelectorAll('[data-fact-restore]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      const fid = Number(btn.dataset.factRestore);
      btn.disabled = true;
      try {
        const r = await api('/api/memory-v2/fact-restore', 'POST', { id: fid });
        if (r?.ok === false) {
          showConsoleToast('⚠️ 恢复失败');
          return;
        }
        showConsoleToast('↺ 已恢复记忆条目');
        invokeReload({ action: 'restore', id: fid, rowEl: btn.closest?.('.mem-fact-item'), response: r });
      } finally {
        if (btn.isConnected) btn.disabled = false;
      }
    });
  });
  root.querySelectorAll('[data-mem-del-fact]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      const fid = Number(btn.dataset.memDelFact);
      btn.disabled = true;
      try {
        const r = await api('/api/memory-v2/fact-delete', 'POST', { id: fid });
        if (r?.ok === false) {
          showConsoleToast('⚠️ 删除失败');
          return;
        }
        showConsoleToast('🗑 已永久删除');
        invokeReload({ action: 'delete', id: fid, rowEl: btn.closest?.('.mem-fact-item'), response: r });
      } finally {
        if (btn.isConnected) btn.disabled = false;
      }
    });
  });
}

const MEM_DRAFT_INPUT_IDS = [
  'memEditNickname',
  'memEditRelation',
  'memEditSummary',
  'memEditDmNickname',
  'memEditDmRelation',
  'memEditDmSummary',
  'memNewJokeInput',
  'memQuickGroupFactInput',
  'memDmFactInput',
];

async function fetchSelectedMemberDetail(p, { preserveDrafts = false } = {}) {
  if (!p) return;
  const seq = ++memUiState.detailReqSeq;
  try {
    const qs = new URLSearchParams({ groupId: p.groupId, userId: p.userId });
    const r = await api('/api/memory-v2/member-detail?' + qs.toString());
    if (seq !== memUiState.detailReqSeq) return;
    if (r?.ok) memUiState.memberDetail = r;
  } catch {}
  if (seq === memUiState.detailReqSeq) {
    const draftValues = {};
    if (preserveDrafts && memUiState.innerTab === 'profile') {
      for (const id of MEM_DRAFT_INPUT_IDS) {
        const el = document.getElementById(id);
        if (el && typeof el.value === 'string') draftValues[id] = el.value;
      }
    }
    renderMemDetailPane(p, false, preserveDrafts);
    if (preserveDrafts && memUiState.innerTab === 'profile') {
      for (const [id, val] of Object.entries(draftValues)) {
        const el = document.getElementById(id);
        if (el) el.value = val;
      }
    }
  }
}

let memPreviewReqSeq = 0;
let memRawEventsReqSeq = 0;
let memAffReqSeq = 0;
let memAffConfigLoaded = false;
let memRecallsReqSeq = 0;

function renderArchivedFactRowHtml(f) {
  const supId = Number(f?.superseded_by) || 0;
  const supBadge = supId > 0
    ? `<span class="mem-supersede-badge" title="同属性键新替旧自动归档">♻️ 已被 #${supId} 取代</span>`
    : '';
  const keyMeta = f?.fact_key ? ` · 键:${esc(f.fact_key)}` : '';
  const undoBtn = supId > 0
    ? `<button type="button" class="small primary" data-fact-undo-supersede="${f.id}" title="恢复此旧记忆，并自动归档取代它的新记忆 #${supId}">⏪ 撤销取代</button>`
    : '';
  return `<div class="mem-fact-item" data-fact-id="${f.id}"><div class="mem-fact-main"><div style="flex:1;min-width:0"><div><span class="mem-cat-pill">${esc(f.category || '其他')}</span>${supBadge}${esc(f.content)}</div><div class="meta">#${f.id} 已归档${keyMeta} · 更新于 ${formatMemTime(f.updated_at)}</div></div><div class="row" style="gap:4px;flex-shrink:0">${undoBtn}<button type="button" class="small" data-fact-restore="${f.id}">↺ 恢复</button><button type="button" class="small is-subtle-danger" data-mem-del-fact="${f.id}">彻底删除</button></div></div></div>`;
}

function renderJokeRowsHtml(jokes = []) {
  return Array.isArray(jokes) && jokes.length
    ? jokes.map((j, idx) => `<div class="mem-joke-row"><span style="flex:1;min-width:0">${esc(j)}</span><button type="button" class="small is-subtle-danger" data-joke-archive="${idx}" data-joke-rm="${idx}" style="white-space:nowrap;flex-shrink:0" title="归档后可在「关系与归档」中恢复或彻底删除">归档</button></div>`).join('')
    : '<div class="meta">暂无共同梗记录</div>';
}

function renderArchivedJokeRowsHtml(archivedJokes = []) {
  return Array.isArray(archivedJokes) && archivedJokes.length
    ? archivedJokes.map((j, idx) => `<div class="mem-joke-row"><span style="flex:1;min-width:0">${esc(j)}</span><div class="row" style="gap:4px;flex-shrink:0"><button type="button" class="small" data-arch-joke-restore="${idx}">↺ 恢复</button><button type="button" class="small is-subtle-danger" data-arch-joke-del="${idx}">彻底删除</button></div></div>`).join('')
    : '<div class="meta">暂无已归档共同梗。</div>';
}

async function persistDraftJokesAndRefresh(prof, nextJokes, toastText, nextArchivedJokes = undefined) {
  const cleanJokes = Array.isArray(nextJokes) ? nextJokes.map((x) => String(x || '').trim()).filter(Boolean) : [];
  const hasArchivedPatch = Array.isArray(nextArchivedJokes);
  const cleanArchived = hasArchivedPatch
    ? nextArchivedJokes.map((x) => String(x || '').trim()).filter(Boolean)
    : undefined;
  const payload = {
    groupId: prof.groupId,
    userId: prof.userId,
    jokes: cleanJokes,
  };
  if (hasArchivedPatch) payload.archivedJokes = cleanArchived;
  const r = await api('/api/memory-v2/profile', 'POST', payload);
  if (!r?.ok) {
    showConsoleToast('⚠️ 共同梗保存失败');
    return false;
  }
  memUiState.draftJokes = [...cleanJokes];
  prof.jokes = [...cleanJokes];
  if (hasArchivedPatch) {
    memUiState.draftArchivedJokes = [...cleanArchived];
    prof.archivedJokes = [...cleanArchived];
  }
  if (memUiState.memberDetail?.profile
    && String(memUiState.memberDetail.profile.groupId) === String(prof.groupId)
    && String(memUiState.memberDetail.profile.userId) === String(prof.userId)) {
    memUiState.memberDetail.profile.jokes = [...cleanJokes];
    if (hasArchivedPatch) memUiState.memberDetail.profile.archivedJokes = [...cleanArchived];
  }
  if (Array.isArray(memUiState.overview?.profiles)) {
    const targetProf = memUiState.overview.profiles.find(
      (item) => String(item.groupId) === String(prof.groupId) && String(item.userId) === String(prof.userId),
    );
    if (targetProf) {
      targetProf.jokes = [...cleanJokes];
      if (hasArchivedPatch) targetProf.archivedJokes = [...cleanArchived];
    }
  }
  const listEl = document.getElementById('memJokesList');
  const archListEl = document.getElementById('memArchivedJokesList');
  withPreservedScroll([listEl, archListEl], () => {
    if (listEl) listEl.innerHTML = renderJokeRowsHtml(cleanJokes);
    if (archListEl && hasArchivedPatch) archListEl.innerHTML = renderArchivedJokeRowsHtml(cleanArchived);
  });
  const archSecTitle = document.getElementById('memArchJokeSecTitle');
  if (archSecTitle && hasArchivedPatch) archSecTitle.textContent = `🤣 已归档共同梗（${cleanArchived.length} 个）`;
  const archTabBtn = document.querySelector('#memDetailPane [data-mem-inner="archive"]');
  if (archTabBtn) {
    const baseCnt = Number(archTabBtn.dataset.baseArchCount) || 0;
    const archJokeCnt = Array.isArray(memUiState.draftArchivedJokes) ? memUiState.draftArchivedJokes.length : 0;
    archTabBtn.textContent = `关系与归档 (${baseCnt + archJokeCnt})`;
  }
  const badgeEl = document.getElementById('memPubSecBadge');
  if (badgeEl) {
    const factCnt = Number(badgeEl.dataset.factCount) || 0;
    badgeEl.textContent = `${factCnt} 条事实 · ${cleanJokes.length} 个梗`;
  }
  if (toastText) showConsoleToast(toastText);
  return true;
}

async function loadMemGroupTab() {
  const scopeListEl = document.getElementById('memGroupScopeList');
  if (!scopeListEl) return;
  const r = memUiState.overview;
  const groupNames = r?.groupNames || {};
  const scopeSet = new Set(['global']);
  for (const g of (Array.isArray(r?.groups) ? r.groups : [])) {
    const clean = String(g || '').replace(/\D/g, '');
    if (clean) scopeSet.add(`group:${clean}`);
  }
  for (const p of (Array.isArray(r?.profiles) ? r.profiles : [])) {
    if (p?.groupId && p.groupId !== 'private') scopeSet.add(`group:${p.groupId}`);
  }
  for (const f of (Array.isArray(r?.facts) ? r.facts : [])) {
    const rawSc = String(f?.scope || '').replace(/^qq:(?=(?:group|private):)/i, '');
    if (rawSc && !rawSc.startsWith('private:') && !rawSc.includes(':private:')) scopeSet.add(rawSc);
  }
  const scopes = [...scopeSet];
  if (!scopes.includes(memUiState.selectedGroupScope)) memUiState.selectedGroupScope = 'global';
  scopeListEl.innerHTML = scopes.map((sc) => {
    const gid = sc.startsWith('group:') ? sc.slice(6) : '';
    const title = sc === 'global' ? '全局共享记忆' : (groupNames[gid] || `群 ${gid}`);
    const active = sc === memUiState.selectedGroupScope;
    return `<button type="button" class="mem-member-item${active ? ' is-selected' : ''}" data-gscope-select="${esc(sc)}">
      <div class="mem-avatar-wrap"><span>${sc === 'global' ? '🌐' : '群'}</span></div>
      <div class="mem-member-body">
        <div class="mem-member-name">${esc(title)}</div>
        <div class="mem-member-sub">${esc(sc)}</div>
      </div>
    </button>`;
  }).join('');
  scopeListEl.querySelectorAll('[data-gscope-select]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextScope = btn.dataset.gscopeSelect;
      memUiState.selectedGroupScope = nextScope;
      memUiState.animateNextGroup = true;
      scopeListEl.querySelectorAll('[data-gscope-select]').forEach((b) => {
        b.classList.toggle('is-selected', b.dataset.gscopeSelect === nextScope);
      });
      const scopeInp = document.getElementById('memV2FactScope');
      if (scopeInp) scopeInp.value = nextScope;
      void fetchMemGroupDetail(nextScope);
      if (memUiState.factsQuery) void refreshSqliteMemoryOverview();
    });
  });
  await fetchMemGroupDetail(memUiState.selectedGroupScope);
}

let episodeReq = 0;
async function loadEpisodes(scope, offset = 0, query = '', { keepPosition = false } = {}) {
  const seq = ++episodeReq;
  const pane = document.getElementById('groupEpisodes');
  if (!pane) return;
  pane.hidden = !/^(?:qq:)?group:\d+$/.test(scope);
  if (pane.hidden) return;
  const el = id => document.getElementById('episode' + id);
  const rows = el('Rows'), stats = el('Stats');
  if (!keepPosition) {
    rows.replaceChildren();
    stats.textContent = '正在整理本群记录…';
  }
  el('Query').value = query;
  el('Search').onclick = () => loadEpisodes(scope, 0, el('Query').value);
  el('Query').onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) el('Search').click(); };
  el('Prev').disabled = el('Next').disabled = true;
  const url = '/api/memory-v2/episodes';
  try {
    const r = await api(url + '?' + new URLSearchParams({scope, offset, q:query}));
    if (seq !== episodeReq) return;
    if (!r.ok) throw Error(r.error);
    const total = r.input + r.cached, st = r.stats || {};
    stats.textContent = (r.enabled ? '本群回忆' : '自动回忆已关闭') + ' · 累计注入 ' + (st.calls || 0)
      + ' 次 · 有摘录 ' + (st.hits || 0) + ' 次 · ' + (st.chars || 0) + ' 字符'
      + ' ｜ 今日输入 ' + total.toLocaleString() + ' Token · 缓存 ' + (total ? (r.cached*100/total).toFixed(1)+'%' : '—')
      + (st.last_ids ? ' ｜ 上次引用 ' + (JSON.parse(st.last_ids).map(x=>'#'+x).join(' ') || '无') : '');
    el('Prev').disabled = offset === 0;
    el('Next').disabled = !r.more;
    el('Prev').onclick = () => loadEpisodes(scope, Math.max(0,offset-20), query);
    el('Next').onclick = () => loadEpisodes(scope, offset+20, query);
    const frag = document.createDocumentFragment();
    if (!r.items.length) {
      frag.append(document.createTextNode('没有符合条件的回忆'));
    }
    for (const ep of r.items) {
      const card = document.createElement('article');
      card.className = 'mem-fact-item';
      const text = ep.note || ep.excerpts.map(x=>x.who+' · '+x.text).join(' / ').slice(0,160);
      card.innerHTML = '<div class="mem-card-head"><strong>'+esc(ep.start)+' – '+esc(ep.end.slice(-5))+'</strong>'
        + '<span class="meta">'+Number(ep.count)+' 条'+(ep.pinned?' · 已固定':'')+(ep.hidden?' · 已停用':'')+(ep.note?' · 已更正':'')+'</span></div>'
        + '<div style="overflow-wrap:anywhere;margin:6px 0">'+esc(text || '无可展示摘录')+'</div>'
        + '<div class="row" style="gap:6px;flex-wrap:wrap"></div><div class="meta" style="white-space:pre-wrap;overflow-wrap:anywhere"></div>';
      const actions = card.querySelector('.row'), detail = card.lastElementChild;
      for (const [action,label] of [['source','原文'],['edit','更正'],['pin',ep.pinned?'取消固定':'固定'],['hide',ep.hidden?'恢复':'停用']]) {
        const button = document.createElement('button');
        button.type='button'; button.className='small'; button.textContent=label;
        button.onclick = async () => {
          if (action === 'source' && detail.textContent) { detail.replaceChildren(); return; }
          const submit = async note => {
            button.disabled=true;
            try {
              const ret = await api(url,'POST',{scope,id:ep.id,action,note});
              if (seq !== episodeReq) return;
              if (!ret.ok) throw Error(ret.error);
              if (action === 'source') {
                detail.textContent = ret.items.map(x=>'#'+x.id+' '+new Date(x.at).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'})+' '+x.who+' · '+x.text).join('\n') || '原文已裁剪或含敏感内容';
              } else await loadEpisodes(scope,offset,query,{ keepPosition: true });
            } catch(e) { detail.textContent = e.message; }
            finally { button.disabled=false; }
          };
          if (action !== 'edit') return submit();
          const input=document.createElement('textarea'), save=document.createElement('button');
          input.value=ep.note; input.maxLength=220; input.placeholder='更正后仅召回这段说明，留空恢复原摘录';
          save.type='button'; save.className='small primary'; save.textContent='保存更正';
          save.onclick=()=>submit(input.value);
          detail.replaceChildren(input,save); input.focus();
        };
        actions.append(button);
      }
      frag.append(card);
    }
    withPreservedScroll(rows, () => {
      rows.replaceChildren(frag);
    });
    if (!keepPosition && typeof animateMemPane === 'function') animateMemPane(rows,false);
  } catch(e) { if (seq === episodeReq) stats.textContent = e.message; }
}

async function fetchMemGroupDetail(targetScope) {
  void loadEpisodes(targetScope);
  const seq = ++memUiState.groupReqSeq;
  const r = memUiState.overview;
  const groupNames = r?.groupNames || {};
  const scopeInp = document.getElementById('memV2FactScope');
  if (scopeInp) scopeInp.value = targetScope;
  const gid = targetScope.startsWith('group:') ? targetScope.slice(6) : '';
  const titleLabel = document.getElementById('memGroupTitleLabel');
  if (titleLabel) {
    titleLabel.textContent = targetScope === 'global'
      ? '🌐 全局共享记忆 (global)'
      : `👥 ${groupNames[gid] ? `${groupNames[gid]} (${gid})` : `群 ${gid}`}`;
  }
  try {
    const det = await api('/api/memory-v2/group-detail?scope=' + encodeURIComponent(targetScope));
    if (seq !== memUiState.groupReqSeq) return;
    if (det?.ok) {
      memUiState.groupDetail = det;
      const sumEl = document.getElementById('memGroupSummaryInput');
      if (sumEl) sumEl.value = det.summary || '';
      renderMemFactsList();
    }
  } catch {}
  if (seq === memUiState.groupReqSeq && memUiState.animateNextGroup) {
    memUiState.animateNextGroup = false;
    animateMemPane(document.getElementById('memGroupDetailPane'), false);
  }
}

function renderMemFactsList() {
  const factList = document.getElementById('memV2FactList');
  const archList = document.getElementById('memGroupArchivedList');
  const archCnt = document.getElementById('memGroupArchCnt');
  if (!factList) return;
  const det = memUiState.groupDetail;
  const canonScope = (s) => String(s || '').replace(/^qq:(?=(?:group|private):)/i, '');
  let facts = Array.isArray(det?.facts) && !memUiState.factsQuery
    ? det.facts
    : (Array.isArray(memUiState.overview?.facts) ? memUiState.overview.facts : []).filter(
        (f) => f
          && f.visibility !== 'dm'
          && !canonScope(f.scope).startsWith('private:')
          && !canonScope(f.scope).includes(':private:')
          && (!memUiState.selectedGroupScope || canonScope(f.scope) === canonScope(memUiState.selectedGroupScope)),
      );
  if (memUiState.factsCat) {
    facts = facts.filter((f) => (f.category || '其他') === memUiState.factsCat);
  }
  const onGroupFactAction = (info) => {
    const detNow = memUiState.groupDetail;
    const fid = Number(info?.id) || 0;
    if (detNow && fid > 0 && info?.action) {
      const curFacts = Array.isArray(detNow.facts) ? detNow.facts : [];
      const curArch = Array.isArray(detNow.archivedFacts) ? detNow.archivedFacts : [];
      if (info.action === 'archive') {
        const hit = curFacts.find((x) => Number(x.id) === fid);
        detNow.facts = curFacts.filter((x) => Number(x.id) !== fid);
        if (hit) detNow.archivedFacts = [{ ...hit, archived: 1, updated_at: Date.now() }, ...curArch.filter((x) => Number(x.id) !== fid)];
        renderMemFactsList();
        void refreshSqliteMemoryOverview({ skipDetailRender: true });
        return;
      }
      if (info.action === 'restore') {
        const hit = curArch.find((x) => Number(x.id) === fid);
        detNow.archivedFacts = curArch.filter((x) => Number(x.id) !== fid);
        if (hit) detNow.facts = [{ ...hit, archived: 0, superseded_by: 0, updated_at: Date.now() }, ...curFacts.filter((x) => Number(x.id) !== fid)];
        renderMemFactsList();
        void refreshSqliteMemoryOverview({ skipDetailRender: true });
        return;
      }
      if (info.action === 'delete') {
        detNow.facts = curFacts.filter((x) => Number(x.id) !== fid);
        detNow.archivedFacts = curArch.filter((x) => Number(x.id) !== fid);
        renderMemFactsList();
        void refreshSqliteMemoryOverview({ skipDetailRender: true });
        return;
      }
    }
    void loadMemGroupTab();
    void refreshSqliteMemoryOverview({ skipDetailRender: true });
  };
  withPreservedScroll([factList, archList], () => {
    factList.innerHTML = facts.length
      ? facts.map((f) => renderFactRowHtml(f)).join('')
      : '<div class="mem-empty-hint">该作用域暂无匹配事实条目，可在上方写入或取消筛选查看。</div>';
    bindFactRowActions(factList, onGroupFactAction);
    if (typeof window.scanAuroraSelects === 'function') window.scanAuroraSelects(factList);

    if (archList) {
      const arch = Array.isArray(det?.archivedFacts) ? det.archivedFacts : [];
      if (archCnt) archCnt.textContent = `${arch.length} 条`;
      archList.innerHTML = arch.length
        ? arch.map((f) => renderArchivedFactRowHtml(f)).join('')
        : '<div class="meta">该作用域暂无历史归档记录。</div>';
      bindFactRowActions(archList, onGroupFactAction);
    }
  });
}

async function loadMemConflictsTab() {
  const listEl = document.getElementById('memConflictsList');
  if (!listEl) return;
  if (!listEl.children.length || listEl.querySelector?.('.mem-empty-hint')) {
    listEl.innerHTML = '<div class="mem-empty-hint">加载冲突队列中…</div>';
  }
  try {
    const r = await api('/api/memory-v2/conflicts?status=pending');
    const items = Array.isArray(r?.conflicts) ? r.conflicts : [];
    memUiState.conflicts = items;
    if (!items.length) {
      listEl.innerHTML = '<div class="mem-empty-hint">✅ 当前暂无待裁决的记忆冲突。</div>';
      return;
    }
    withPreservedScroll(listEl, () => {
      listEl.innerHTML = items.map((c) => {
        const L = c.leftFact;
        const R = c.rightFact;
        return `<div class="mem-conflict-card">
          <div class="mem-card-head">
            <div><b>[${esc(c.scope)}]</b> ${esc(c.reason)} ${c.factKey ? `<span class="mem-cat-pill">键:${esc(c.factKey)}</span>` : ''}</div>
            <span class="meta">发现于 ${formatMemTime(c.createdAt)}</span>
          </div>
          <div class="mem-conflict-grid">
            <div class="mem-conflict-side">
              <div class="meta">左侧条目 #${L?.id || '?'} · ★${L?.importance || 3} · 印证×${L?.hits || 1}</div>
              <div style="margin-top:4px">${esc(L?.content || '（已删除）')}</div>
            </div>
            <div class="mem-conflict-side">
              <div class="meta">右侧条目 #${R?.id || '?'} · ★${R?.importance || 3} · 印证×${R?.hits || 1}</div>
              <div style="margin-top:4px">${esc(R?.content || '（已删除）')}</div>
            </div>
          </div>
          <div class="row" style="justify-content:flex-end;gap:8px;flex-wrap:wrap">
            <button type="button" class="small" data-conf-id="${c.id}" data-conf-res="keep_left">保留左侧</button>
            <button type="button" class="small" data-conf-id="${c.id}" data-conf-res="keep_right">保留右侧</button>
            <button type="button" class="small primary" data-conf-id="${c.id}" data-conf-res="keep_both">两者并存</button>
            <button type="button" class="small is-subtle-danger" data-conf-id="${c.id}" data-conf-res="archive_both">全部归档</button>
          </div>
        </div>`;
      }).join('');
    });
    listEl.querySelectorAll('[data-conf-id]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const res = await api('/api/memory-v2/conflict-resolve', 'POST', {
          id: Number(btn.dataset.confId),
          resolution: btn.dataset.confRes,
        });
        if (res?.ok) {
          showConsoleToast('✅ 已完成冲突裁决');
          void loadMemConflictsTab();
          void refreshSqliteMemoryOverview();
        }
      });
    });
  } catch {
    listEl.innerHTML = '<div class="mem-empty-hint">加载冲突队列失败。</div>';
  }
}

async function loadRawEventsTimeline() {
  const listEl = document.getElementById('memRawEventsList');
  if (!listEl) return;
  const seq = ++memRawEventsReqSeq;
  const reqGroup = memUiState.eventsGroup;
  if (!listEl.children.length || listEl.querySelector?.('.mem-empty-hint')) {
    listEl.innerHTML = '<div class="mem-empty-hint">加载 L0 原始消息流中…</div>';
  }
  try {
    const qs = new URLSearchParams({ limit: '50' });
    if (reqGroup) qs.set('groupId', reqGroup);
    const r = await api('/api/memory-v2/events?' + qs.toString());
    if (seq !== memRawEventsReqSeq || reqGroup !== memUiState.eventsGroup) return;
    const rows = Array.isArray(r?.events) ? r.events : [];
    patchHtmlIfChanged(listEl, rows.length
      ? rows.map((ev) => `<div class="mem-event-row${ev.isSelf ? ' is-self' : ''}"><div style="flex:1;min-width:0"><div><b>${esc(ev.nickname || ev.userId || '未知')}</b> <span class="meta">(${esc(ev.scope)})</span>：${esc(ev.text)}</div><div class="meta">${formatMemTime(ev.createdAt)}</div></div></div>`).join('')
      : '<div class="mem-empty-hint">当前筛选条件下暂无 L0 原始消息记录。</div>');
  } catch {
    if (seq !== memRawEventsReqSeq) return;
    listEl.innerHTML = '<div class="mem-empty-hint">加载 L0 消息流失败。</div>';
  }
}

document.querySelectorAll('[data-mem-top]').forEach((btn) => {
  btn.addEventListener('click', () => setMemTopTab(btn.dataset.memTop));
});
document.getElementById('memSearchInput')?.addEventListener('input', (ev) => {
  memUiState.search = ev.target.value || '';
  if (__memSearchDebounceTimer) clearTimeout(__memSearchDebounceTimer);
  __memSearchDebounceTimer = setTimeout(() => {
    __memSearchDebounceTimer = 0;
    renderMemMemberList();
  }, 100);
});
document.querySelectorAll('[data-mem-filter]').forEach((btn) => {
  btn.addEventListener('click', () => {
    memUiState.filter = btn.dataset.memFilter;
    document.querySelectorAll('[data-mem-filter]').forEach((b) => b.classList.toggle('is-active', b === btn));
    renderMemMemberList();
  });
});
document.getElementById('memGroupFilter')?.addEventListener('change', (ev) => {
  memUiState.groupId = ev.target.value || '';
  renderMemMemberList();
});
document.getElementById('memSortOrder')?.addEventListener('change', (ev) => {
  memUiState.sort = ev.target.value || 'affinity';
  renderMemMemberList();
});
document.getElementById('affGroupFilter')?.addEventListener('change', (ev) => {
  memUiState.affGroupId = ev.target.value || '';
  void loadMemAffectionTab();
});
document.getElementById('affSearchInput')?.addEventListener('input', (ev) => {
  memUiState.affSearch = ev.target.value || '';
  if (__affSearchDebounceTimer) clearTimeout(__affSearchDebounceTimer);
  __affSearchDebounceTimer = setTimeout(() => {
    __affSearchDebounceTimer = 0;
    void loadMemAffectionTab();
  }, 160);
});
document.getElementById('affRefreshBtn')?.addEventListener('click', () => {
  void loadMemAffectionTab({ fillConfig: true });
});
document.getElementById('affCfgSaveBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  try {
    const body = {
      enabled: Boolean(document.getElementById('affCfgEnabled')?.checked),
      llmEvalEnabled: Boolean(document.getElementById('affCfgLlmEval')?.checked),
      injectPromptStyle: Boolean(document.getElementById('affCfgInjectStyle')?.checked),
      autoBackgroundEval: Boolean(document.getElementById('affCfgAutoBg')?.checked),
      mergeOwnerAffection: Boolean(document.getElementById('affCfgMergeOwner')?.checked),
      mergeAllUserAffection: Boolean(document.getElementById('affCfgMergeAllUsers')?.checked),
      moodLinkEnabled: Boolean(document.getElementById('affCfgMoodLink')?.checked),
      antiSpamDiminish: Boolean(document.getElementById('affCfgAntiSpam')?.checked),
      decayEnabled: Boolean(document.getElementById('affCfgDecayEnabled')?.checked),
      highDamperThreshold: Number(document.getElementById('affCfgHighThreshold')?.value ?? 40),
      highDamperMultiplier: Number(document.getElementById('affCfgHighMultiplier')?.value ?? 0.5),
      negativeSpiralLimit: Number(document.getElementById('affCfgSpiralLimit')?.value ?? 2),
      dailyMaxDrop: Number(document.getElementById('affCfgDailyMaxDrop')?.value ?? 12),
      passiveWarmupCap: Number(document.getElementById('affCfgWarmupCap')?.value ?? 24),
      decayGraceDays: Number(document.getElementById('affCfgDecayGraceDays')?.value ?? 7),
      decayDailyRate: Number(document.getElementById('affCfgDecayDailyRate')?.value ?? 0.35),
      decayFloor: Number(document.getElementById('affCfgDecayFloor')?.value ?? 20),
    };
    const r = await api('/api/memory-v2/affection/config', 'POST', body);
    if (r?.ok) {
      showConsoleToast('✅ 六级好感度与阻尼防崩参数已保存并热生效');
      void loadMemAffectionTab();
    } else {
      showConsoleToast('❌ ' + (r?.error || '保存失败'));
    }
  } finally {
    this.disabled = false;
  }
});
document.getElementById('memFactCatFilter')?.addEventListener('change', (ev) => {
  memUiState.factsCat = ev.target.value || '';
  renderMemFactsList();
});
document.getElementById('memFactSearchBtn')?.addEventListener('click', () => {
  memUiState.factsQuery = document.getElementById('memFactQueryInput')?.value?.trim() || '';
  void refreshSqliteMemoryOverview();
});
document.getElementById('memFactQueryInput')?.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') {
    ev.preventDefault();
    memUiState.factsQuery = ev.target.value?.trim() || '';
    void refreshSqliteMemoryOverview();
  }
});
document.getElementById('memGroupsRefreshBtn')?.addEventListener('click', () => void loadMemGroupTab());
document.getElementById('memSaveGroupSumBtn')?.addEventListener('click', async () => {
  const summary = document.getElementById('memGroupSummaryInput')?.value?.trim() || '';
  const r = await api('/api/memory-v2/group-summary', 'POST', { scope: memUiState.selectedGroupScope, summary });
  if (r?.ok) {
    showConsoleToast('✅ 已保存群画像摘要');
    void loadMemGroupTab();
  }
});
document.getElementById('memConflictsReloadBtn')?.addEventListener('click', () => void loadMemConflictsTab());
document.getElementById('memEventsGroupFilter')?.addEventListener('change', (ev) => {
  memUiState.eventsGroup = ev.target.value || '';
  void loadRawEventsTimeline();
});
document.getElementById('memEventsRefreshBtn')?.addEventListener('click', () => void loadRawEventsTimeline());
document.getElementById('memV2RefreshBtn')?.addEventListener('click', () => void refreshSqliteMemoryOverview());
document.getElementById('memV2AddFactBtn')?.addEventListener('click', async () => {
  const scope = document.getElementById('memV2FactScope')?.value?.trim() || 'global';
  const category = document.getElementById('memV2FactCat')?.value || '其他';
  const importance = Number(document.getElementById('memV2FactImportance')?.value) || 4;
  const factKey = document.getElementById('memV2FactKey')?.value?.trim() || '';
  const content = document.getElementById('memV2FactContent')?.value?.trim() || '';
  const noInject = Boolean(document.getElementById('memV2FactNoInject')?.checked);
  const autoSupEl = document.getElementById('memV2FactAutoSupersede');
  const autoSupersede = autoSupEl ? Boolean(autoSupEl.checked) : false;
  if (!content) return;
  const r = await api('/api/memory-v2/fact', 'POST', { scope, category, factKey, content, importance, noInject, autoSupersede });
  if (r && r.ok) {
    document.getElementById('memV2FactContent').value = '';
    const keyEl = document.getElementById('memV2FactKey');
    if (keyEl) keyEl.value = '';
    const noInjEl = document.getElementById('memV2FactNoInject');
    if (noInjEl) noInjEl.checked = false;
    const supCnt = Array.isArray(r.supersededIds) ? r.supersededIds.length : 0;
    showConsoleToast(
      supCnt > 0
        ? `♻️ 已写入新事实，并当场取代归档 ${supCnt} 条同键旧记忆（可在历史归档一键撤销）`
        : (r.conflictCreated
            ? '⚠ 已写入事实（检测到疑似冲突，已加入冲突裁决队列）'
            : (r.merged ? '✅ 已与相似事实自动合并去重' : (noInject ? '📌 已写入永久不注入记忆卡' : '✅ 已写入客观事实库'))),
    );
    void refreshSqliteMemoryOverview();
    if (memUiState.topTab === 'groups') void loadMemGroupTab();
  } else {
    showConsoleToast('⚠️ 未写入：' + (r?.reason || '未通过质量门控（请写 4~500 字有效内容）'));
  }
});
document.getElementById('memV2FlushBtn')?.addEventListener('click', async () => {
  const btn = document.getElementById('memV2FlushBtn');
  if (btn) btn.disabled = true;
  try {
    const r = await api('/api/memory-v2/flush', 'POST', {});
    if (r?.ok) {
      showConsoleToast(`⚡ 消化积压完成：更新画像 ${r.sleep?.updatedProfiles || 0} 位，新发现冲突 ${r.newConflicts || 0} 条`);
      void refreshSqliteMemoryOverview();
    }
  } finally {
    if (btn) btn.disabled = false;
  }
});
document.getElementById('memV2SleepNowBtn')?.addEventListener('click', async () => {
  const btn = document.getElementById('memV2SleepNowBtn');
  if (btn) btn.disabled = true;
  try {
    const r = await api('/api/memory-v2/sleep', 'POST', {});
    if (r && r.ok) {
      const res = r.result || {};
      showConsoleToast(`🌙 Sleep 整理完成：合并 ${res.mergedFacts || 0} 条，更新画像 ${res.updatedProfiles || 0} 位`);
      void refreshSqliteMemoryOverview();
    }
  } finally {
    if (btn) btn.disabled = false;
  }
});

document.getElementById('v2WakeMonitorRefresh')?.addEventListener('click', () => void renderV2WakeMonitor());
document.getElementById('v2LockAgentWakeOverride')?.addEventListener('change', async function () {
  const locked = this.checked;
  const r = await api('/api/socialV2/config', 'POST', { wake: { lockAgentWakeOverride: locked } });
  if (r && r.ok) {
    showConsoleToast(locked ? '🔒 已锁定控制台档位：禁止猫自行切活跃或调高概率' : '🔓 已解除档位锁定：允许猫自主调整唤醒模式');
    void renderV2WakeMonitor();
  }
});


// ── 可选语义增强配置面板（双后端：Antigravity 轻量模型 / OpenAI 兼容 & Ollama）──
function syncSemanticAuxVisibility() {
  const backend = document.getElementById('semAuxBackend')?.value || 'antigravity';
  const embedBackend = document.getElementById('semAuxEmbedBackend')?.value || 'local-hash';
  const openaiBox = document.getElementById('semAuxOpenaiFields');
  const embedBox = document.getElementById('semAuxEmbedRemoteFields');
  if (openaiBox) openaiBox.hidden = backend !== 'openai-compatible';
  if (embedBox) embedBox.hidden = embedBackend !== 'openai-compatible';
}

function renderSemanticAuxStatus(r) {
  const msg = document.getElementById('semAuxStatusMsg');
  if (!msg) return;
  const es = r?.embeddingStats || {};
  const ss = r?.silenceStats || {};
  const total = Number(es.totalFacts) || 0;
  const emb = Number(es.embeddedFacts) || 0;
  const mismatch = Number(es.mismatchedFacts) || 0;
  const modelTags = Array.isArray(es.models) && es.models.length
    ? ` [${es.models.map((m) => `${m.model || '未知'}:${m.dim}维${m.count ? `×${m.count}` : ''}`).join(', ')}]`
    : '';
  const mismatchTip = mismatch > 0
    ? `（⚠️ 含 ${mismatch} 条旧模型异构向量，点「补全缺失向量索引」可自动升级为 ${es.targetModel || '当前模型'}）`
    : '';
  const cov = total > 0 ? `${emb}/${total} 条事实已建向量${modelTags}${mismatchTip}` : '暂无事实向量';
  const llmTxt = Number(ss.llmEvaluated) > 0
    ? ` · 判官二审 ${ss.llmEvaluated} 次（改判 ${ss.llmOverrides || 0} / 回退 ${ss.llmFallbacks || 0}）`
    : '';
  msg.textContent = `向量覆盖：${cov}${llmTxt}`;
  msg.className = 'meta';
}

async function loadSemanticAuxPanel() {
  if (!document.getElementById('section-semantic-aux')) return;
  try {
    const r = await api('/api/semantic-aux');
    if (!r?.ok || !r.config) return;
    const c = r.config;
    const setChk = (id, v) => {
      const el = document.getElementById(id);
      if (el && document.activeElement !== el) el.checked = Boolean(v);
    };
    const setVal = (id, v) => {
      const el = document.getElementById(id);
      if (el && document.activeElement !== el) el.value = String(v ?? '');
    };
    setChk('semAuxEnabled', c.enabled);
    setChk('semAuxSilenceLlm', c.llmSilenceJudgeEnabled);
    setChk('semAuxSleepLlm', c.sleepLlmEnabled);
    setChk('semAuxEmbedEnabled', c.embeddingEnabled);
    setVal('semAuxBackend', c.backend || 'antigravity');
    setVal('semAuxAgyModel', c.antigravityModel || 'gemini-4-hydrogen-low');
    setVal('semAuxOpenaiUrl', c.openaiBaseUrl || '');
    setVal('semAuxOpenaiModel', c.openaiChatModel || '');
    setVal('semAuxEmbedBackend', c.embeddingBackend || 'local-hash');
    setVal('semAuxEmbedUrl', c.embeddingBaseUrl || '');
    setVal('semAuxEmbedModel', c.embeddingModel || '');
    const okEl = document.getElementById('semAuxOpenaiKey');
    if (okEl) okEl.placeholder = c.hasOpenaiApiKey ? '已保存密钥（留空保持不变）' : 'sk-... 或留空';
    const ekEl = document.getElementById('semAuxEmbedKey');
    if (ekEl) ekEl.placeholder = c.hasEmbeddingApiKey ? '已保存密钥（留空保持不变）' : '留空则复用或保持已存';
    syncSemanticAuxVisibility();
    renderSemanticAuxStatus(r);
  } catch {}
}

document.getElementById('semAuxBackend')?.addEventListener('change', syncSemanticAuxVisibility);
document.getElementById('semAuxEmbedBackend')?.addEventListener('change', syncSemanticAuxVisibility);

function collectSemanticAuxFormPayload() {
  const kOpenai = document.getElementById('semAuxOpenaiKey')?.value?.trim() || '';
  const kEmbed = document.getElementById('semAuxEmbedKey')?.value?.trim() || '';
  const embedEnabled = Boolean(document.getElementById('semAuxEmbedEnabled')?.checked);
  return {
    enabled: Boolean(document.getElementById('semAuxEnabled')?.checked || embedEnabled),
    llmSilenceJudgeEnabled: Boolean(document.getElementById('semAuxSilenceLlm')?.checked),
    sleepLlmEnabled: Boolean(document.getElementById('semAuxSleepLlm')?.checked),
    embeddingEnabled: embedEnabled,
    backend: document.getElementById('semAuxBackend')?.value || 'antigravity',
    antigravityModel: document.getElementById('semAuxAgyModel')?.value?.trim() || 'gemini-4-hydrogen-low',
    openaiBaseUrl: document.getElementById('semAuxOpenaiUrl')?.value?.trim() || '',
    openaiApiKey: kOpenai,
    openaiChatModel: document.getElementById('semAuxOpenaiModel')?.value?.trim() || '',
    embeddingBackend: document.getElementById('semAuxEmbedBackend')?.value || 'local-hash',
    embeddingBaseUrl: document.getElementById('semAuxEmbedUrl')?.value?.trim() || '',
    embeddingApiKey: kEmbed,
    embeddingModel: document.getElementById('semAuxEmbedModel')?.value?.trim() || '',
  };
}

document.getElementById('semAuxSaveBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  const msg = document.getElementById('semAuxStatusMsg');
  try {
    const payload = collectSemanticAuxFormPayload();
    const r = await api('/api/semantic-aux', 'POST', payload);
    if (r?.ok) {
      if (document.getElementById('semAuxOpenaiKey')) document.getElementById('semAuxOpenaiKey').value = '';
      if (document.getElementById('semAuxEmbedKey')) document.getElementById('semAuxEmbedKey').value = '';
      renderSemanticAuxStatus(r);
      const syncedTip = r.autoSynced?.embedded ? `（已自动补全 ${r.autoSynced.embedded} 条本地向量）` : '';
      showConsoleToast(`✅ 已保存语义增强配置${syncedTip}`);
      await loadSemanticAuxPanel();
    } else if (msg) {
      msg.textContent = '❌ ' + (r?.error || '保存失败');
      msg.className = 'meta err';
    }
  } finally {
    this.disabled = false;
  }
});

document.getElementById('semAuxTestBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  const msg = document.getElementById('semAuxStatusMsg');
  if (msg) { msg.textContent = '正在按当前表单配置测试模型与 Embedding 连通性…'; msg.className = 'meta'; }
  try {
    const r = await api('/api/semantic-aux/test', 'POST', collectSemanticAuxFormPayload());
    const chatPart = r?.chat?.ok ? `对话连通(${r.chat.model}, ${r.chat.latencyMs}ms)` : `对话失败(${r?.chat?.error || 'err'})`;
    const embPart = r?.embedding
      ? (r.embedding.ok ? ` · 向量连通(${r.embedding.dim}维, ${r.embedding.latencyMs}ms)` : ` · 向量失败(${r.embedding.error})`)
      : '';
    if (msg) {
      msg.textContent = (r?.ok ? '✅ ' : '❌ ') + chatPart + embPart;
      msg.className = r?.ok ? 'meta ok' : 'meta err';
    }
  } catch (err) {
    if (msg) { msg.textContent = '❌ ' + (err?.message ?? err); msg.className = 'meta err'; }
  } finally {
    this.disabled = false;
  }
});

async function runSemanticEmbeddingSync(btn, { rebuild = false } = {}) {
  if (!btn) return;
  btn.disabled = true;
  const msg = document.getElementById('semAuxStatusMsg');
  if (msg) {
    msg.textContent = rebuild ? '正在全量重新生成全部事实向量…' : '正在批量补全缺失与异构旧模型向量…';
    msg.className = 'meta';
  }
  try {
    const r = await api('/api/semantic-aux/sync-embeddings', 'POST', {
      limit: rebuild ? 500 : 200,
      rebuild,
    });
    if (r?.ok) {
      renderSemanticAuxStatus(r);
      const upgTip = r.upgraded ? `（含升级旧向量 ${r.upgraded} 条）` : '';
      if (r.failed > 0 && r.lastError && msg) {
        msg.textContent = `⚠️ 已处理 ${r.processed || 0} 条，成功 ${r.embedded || 0} 条，失败 ${r.failed} 条：${r.lastError}`;
        msg.className = 'meta err';
      }
      showConsoleToast(
        r.failed > 0
          ? `⚠️ 成功 ${r.embedded || 0} 条，失败 ${r.failed} 条${r.lastError ? `：${r.lastError.slice(0, 60)}` : ''}`
          : `⚡ ${rebuild ? '全量重建' : '补全对齐'}完成：成功 ${r.embedded || 0} 条${upgTip}`,
      );
    } else if (msg) {
      msg.textContent = '❌ ' + (r?.error || '向量同步失败');
      msg.className = 'meta err';
    }
  } finally {
    btn.disabled = false;
  }
}

document.getElementById('semAuxSyncEmbedBtn')?.addEventListener('click', function () {
  void runSemanticEmbeddingSync(this, { rebuild: false });
});
document.getElementById('semAuxRebuildEmbedBtn')?.addEventListener('click', function () {
  void runSemanticEmbeddingSync(this, { rebuild: true });
});

// ── 唤醒注入透视（RRF / MMR / TTL 实际送模记忆排查） ─────────────────────────
async function loadMemRecallsTab() {
  const listEl = document.getElementById('memRecallsList');
  const cntBadge = document.getElementById('memTabRecallsCnt');
  const scope = document.getElementById('memRecallsScopeInput')?.value?.trim() || '';
  const seq = ++memRecallsReqSeq;
  if (listEl && (!listEl.children.length || listEl.querySelector?.('.mem-empty-hint'))) {
    listEl.innerHTML = '<div class="mem-empty-hint">正在加载最近唤醒记忆注入日志…</div>';
  }
  try {
    const q = new URLSearchParams({ limit: '40' });
    if (scope) q.set('scope', scope);
    const r = await api(`/api/memory-v2/recalls?${q.toString()}`);
    if (seq !== memRecallsReqSeq) return;
    const recalls = Array.isArray(r?.recalls) ? r.recalls : [];
    if (cntBadge) cntBadge.textContent = String(recalls.length);
    if (!listEl) return;
    if (!recalls.length) {
      patchHtmlIfChanged(listEl, '<div class="mem-empty-hint">暂无唤醒记忆注入记录（在发言模式下触发 QQ 回复并命长期记忆后自动写入）。</div>');
      return;
    }
    patchHtmlIfChanged(listEl, recalls.map((rec) => {
      const timeStr = rec.createdAt ? new Date(rec.createdAt).toLocaleString('zh-CN', { hour12: false }) : '--';
      return (
        `<div style="padding:10px 12px;border-radius:10px;border:1px solid rgba(148,163,184,0.18);background:rgba(148,163,184,0.06);margin-bottom:8px">` +
        `<div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;font-size:12px">` +
        `<div><code>${esc(rec.scope || 'global')}</code>${rec.speakerId ? ` · 发言者 <code>${esc(rec.speakerId)}</code>` : ''} · <b>命中 ${rec.hitCount || 0} 项</b></div>` +
        `<span class="meta">${esc(timeStr)}</span>` +
        `</div>` +
        (rec.query ? `<div class="meta" style="margin-top:4px">触发查询词：${esc(rec.query)}</div>` : '') +
        `<pre style="margin:6px 0 0;padding:8px 10px;border-radius:8px;background:rgba(15,23,42,0.35);white-space:pre-wrap;font-size:12px;line-height:1.5">${esc(rec.preview || '')}</pre>` +
        `</div>`
      );
    }).join(''));
  } catch (err) {
    if (listEl) listEl.innerHTML = `<div class="mem-empty-hint">加载失败：${esc(err?.message ?? err)}</div>`;
  }
}

document.getElementById('memRecallsRefreshBtn')?.addEventListener('click', () => void loadMemRecallsTab());
document.getElementById('memRecallsScopeInput')?.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') {
    ev.preventDefault();
    void loadMemRecallsTab();
  }
});

// ── 4 阶段 Sleep 结构化 Wiki 知识页查看器 ───────────────────────────────────
let memWikiSelectedKey = '';
let memWikiPagesCache = [];

function renderMemWikiDetail(page) {
  const detailEl = document.getElementById('memWikiDetail');
  if (!detailEl) return;
  if (!page) {
    detailEl.innerHTML = '<div class="mem-empty-hint">点击左侧任意人物或群组 Wiki 查看完整结构化 Markdown 知识页</div>';
    return;
  }
  const updatedStr = page.updatedAt ? new Date(page.updatedAt).toLocaleString('zh-CN', { hour12: false }) : '--';
  const kindPill = page.kind === 'group'
    ? '<span class="pill g">群组知识页</span>'
    : (page.kind === 'diary' ? '<span class="pill y">📔 每日纪要</span>' : '<span class="pill b">人物档案页</span>');
  detailEl.innerHTML = `<div style="padding:10px 12px">`
    + `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px">`
    + `<div><strong>${esc(page.title || page.wikiKey)}</strong> ${kindPill} <code style="font-size:11px">${esc(page.scope || '')}</code></div>`
    + `<span class="meta">事实 ${Number(page.factCount) || 0} 条 · 更新于 ${esc(updatedStr)}</span>`
    + `</div>`
    + `<pre style="margin:0;padding:12px 14px;border-radius:10px;background:var(--surface-sunken,rgba(15,23,42,0.28));white-space:pre-wrap;word-break:break-word;font-size:12.5px;line-height:1.62">${esc(page.markdown || '（暂无正文）')}</pre>`
    + `</div>`;
}

async function loadMemWikiTab({ rebuild = false } = {}) {
  const listEl = document.getElementById('memWikiList');
  const cntBadge = document.getElementById('memTabWikiCnt');
  const wmBar = document.getElementById('memWikiWatermarksBar');
  const kind = document.getElementById('memWikiKindSelect')?.value?.trim() || '';
  const scopeFilter = document.getElementById('memWikiScopeInput')?.value?.trim() || '';
  if (listEl && (rebuild || !listEl.children.length || listEl.querySelector?.('.mem-empty-hint'))) {
    listEl.innerHTML = `<div class="mem-empty-hint">${rebuild ? '🔨 正在重跑 Wiki 汇编并加载…' : '正在加载结构化 Wiki 知识页…'}</div>`;
  }
  try {
    const q = new URLSearchParams({ limit: '80' });
    if (kind) q.set('kind', kind);
    if (rebuild) q.set('rebuild', '1');
    const r = await api(`/api/memory-v2/wiki?${q.toString()}`);
    let pages = Array.isArray(r?.pages) ? r.pages : [];
    const wms = Array.isArray(r?.watermarks) ? r.watermarks : [];
    if (wmBar) {
      wmBar.innerHTML = wms.length
        ? '🌊 Sleep 增量水位游标：' + wms.slice(0, 6).map((w) => `<span class="pill" style="margin:1px 3px;font-size:11px">${esc(w.scope)} → #${w.lastEventId}${w.pendingEvents > 0 ? ` (待消化 ${w.pendingEvents})` : ''}</span>`).join('')
        : '🌊 Sleep 增量水位游标：尚未生成（执行一次带语义模型的夜间 Sleep 后自动记录各群/私聊已归纳水位）';
    }
    if (cntBadge && !kind && !scopeFilter) cntBadge.textContent = String(pages.length);
    if (scopeFilter) {
      const kw = scopeFilter.toLowerCase();
      pages = pages.filter((p) =>
        String(p.title || '').toLowerCase().includes(kw)
        || String(p.scope || '').toLowerCase().includes(kw)
        || String(p.markdown || '').toLowerCase().includes(kw)
        || String(p.wikiKey || '').toLowerCase().includes(kw),
      );
    }
    memWikiPagesCache = pages;
    if (!listEl) return;
    if (!pages.length) {
      listEl.innerHTML = '<div class="mem-empty-hint">暂无 Wiki 知识页，点击右上角「🔨 立即重建 Wiki」或「🌙 Sleep 整理」即可从现有记忆自动汇编生成。</div>';
      renderMemWikiDetail(null);
      return;
    }
    if (!pages.some((p) => p.wikiKey === memWikiSelectedKey)) {
      memWikiSelectedKey = pages[0].wikiKey;
    }
    listEl.innerHTML = pages.map((p) => {
      const active = p.wikiKey === memWikiSelectedKey;
      const badge = p.kind === 'group' ? '群组' : (p.kind === 'diary' ? '📔 日记' : '人物');
      const tStr = p.updatedAt ? new Date(p.updatedAt).toLocaleDateString('zh-CN') : '';
      return `<button type="button" class="mem-member-item${active ? ' is-active' : ''}" data-wiki-key="${esc(p.wikiKey)}" style="text-align:left;width:100%">`
        + `<div style="flex:1;min-width:0">`
        + `<div style="display:flex;justify-content:space-between;gap:6px;align-items:center"><strong>${esc(p.title || p.wikiKey)}</strong><span class="pill" style="font-size:11px">${badge}</span></div>`
        + `<div class="meta" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(p.scope || '')} · ${Number(p.factCount) || 0} 条事实 · ${esc(tStr)}</div>`
        + `</div></button>`;
    }).join('');
    listEl.querySelectorAll('[data-wiki-key]').forEach((btn) => {
      btn.addEventListener('click', () => {
        memWikiSelectedKey = btn.dataset.wikiKey;
        listEl.querySelectorAll('[data-wiki-key]').forEach((b) => b.classList.toggle('is-active', b.dataset.wikiKey === memWikiSelectedKey));
        const chosen = memWikiPagesCache.find((x) => x.wikiKey === memWikiSelectedKey) || null;
        renderMemWikiDetail(chosen);
      });
    });
    renderMemWikiDetail(pages.find((x) => x.wikiKey === memWikiSelectedKey) || pages[0]);
    if (rebuild) showConsoleToast(`📚 已完成结构化 Wiki 重建（共 ${pages.length} 页）`);
  } catch (err) {
    if (listEl) listEl.innerHTML = `<div class="mem-empty-hint">Wiki 加载失败：${esc(err?.message ?? err)}</div>`;
  }
}

document.getElementById('memWikiRefreshBtn')?.addEventListener('click', () => void loadMemWikiTab({ rebuild: false }));
document.getElementById('memWikiRebuildBtn')?.addEventListener('click', () => void loadMemWikiTab({ rebuild: true }));
document.getElementById('memWikiKindSelect')?.addEventListener('change', () => void loadMemWikiTab({ rebuild: false }));
document.getElementById('memWikiScopeInput')?.addEventListener('input', () => void loadMemWikiTab({ rebuild: false }));

// ── 记忆提炼死信队列（DLQ 可视化重放与丢弃） ─────────────────────────────────
async function loadMemDlqTab() {
  const listEl = document.getElementById('memDlqList');
  const sumEl = document.getElementById('memDlqStatsSummary');
  const cntBadge = document.getElementById('memTabDlqCnt');
  const status = document.getElementById('memDlqStatusSelect')?.value || 'pending';
  if (listEl && (!listEl.children.length || listEl.querySelector?.('.mem-empty-hint'))) {
    listEl.innerHTML = '<div class="mem-empty-hint">正在加载记忆死信队列…</div>';
  }
  try {
    const r = await api(`/api/memory-v2/dlq?status=${encodeURIComponent(status)}&limit=60`);
    const stats = r?.stats || {};
    const items = Array.isArray(r?.items) ? r.items : [];
    const pendingNum = Number(stats.pending) || 0;
    if (cntBadge) {
      cntBadge.textContent = String(pendingNum);
      cntBadge.classList.toggle('is-warn', pendingNum > 0);
    }
    if (sumEl) {
      sumEl.textContent = `待重放 ${pendingNum} · 已恢复 ${Number(stats.replayed) || 0} · 超限 ${Number(stats.failed) || 0} · 已丢弃 ${Number(stats.discarded) || 0}`;
    }
    const replayAllBtn = document.getElementById('memDlqReplayAllBtn');
    if (replayAllBtn) replayAllBtn.disabled = pendingNum === 0;
    if (!listEl) return;
    if (!items.length) {
      listEl.innerHTML = `<div class="mem-empty-hint">当前筛选状态（${esc(status)}）下没有死信记录，记忆提炼链路健康无积压。</div>`;
      return;
    }
    withPreservedScroll(listEl, () => {
      listEl.innerHTML = items.map((it) => {
        const cTime = it.createdAt ? new Date(it.createdAt).toLocaleString('zh-CN', { hour12: false }) : '--';
        const evCount = Array.isArray(it.payload?.events) ? it.payload.events.length : 0;
        const pillCls = it.status === 'replayed' ? 'g' : (it.status === 'pending' ? 'b' : 'r');
        const canReplay = it.status === 'pending' || it.status === 'failed';
        const canDiscard = it.status === 'pending' || it.status === 'failed';
        return `<div style="padding:10px 12px;border-radius:10px;border:1px solid rgba(148,163,184,0.2);background:rgba(148,163,184,0.06);margin-bottom:8px">`
          + `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">`
          + `<div><strong>#${Number(it.id) || 0}</strong> <code>${esc(it.taskType || '')}</code> · 作用域 <code>${esc(it.scope || 'global')}</code>${evCount ? ` · 含 ${evCount} 条事件上下文` : ''} <span class="pill ${pillCls}">${esc(it.status)}</span></div>`
          + `<div class="row" style="gap:6px;align-items:center">`
          + `<span class="meta">重试 ${Number(it.retryCount) || 0}/${Number(it.maxRetries) || 3} · ${esc(cTime)}</span>`
          + (canReplay ? `<button type="button" class="small primary" data-dlq-replay="${Number(it.id)}">▶ 重放</button>` : '')
          + (canDiscard ? `<button type="button" class="small" data-dlq-discard="${Number(it.id)}">丢弃</button>` : '')
          + `</div></div>`
          + (it.errorMessage ? `<div class="meta err" style="margin-top:5px">失败原因：${esc(it.errorMessage)}</div>` : '')
          + `</div>`;
      }).join('');
    });

    listEl.querySelectorAll('[data-dlq-replay]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = Number(btn.dataset.dlqReplay);
        btn.disabled = true;
        btn.textContent = '重放中…';
        try {
          const res = await api('/api/memory-v2/dlq-replay', 'POST', { id });
          if (res?.ok) {
            showConsoleToast(`✅ 死信任务 #${id} 已成功重放并写回记忆库`);
            void loadMemDlqTab();
            void refreshSqliteMemoryOverview();
          } else {
            showConsoleToast('❌ 重放失败：' + (res?.error || '上游仍不可用'));
            void loadMemDlqTab();
          }
        } finally {
          btn.disabled = false;
        }
      });
    });

    listEl.querySelectorAll('[data-dlq-discard]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = Number(btn.dataset.dlqDiscard);
        btn.disabled = true;
        try {
          const res = await api('/api/memory-v2/dlq-discard', 'POST', { id });
          if (res?.ok) {
            showConsoleToast(`🗑️ 已丢弃死信记录 #${id}`);
            void loadMemDlqTab();
            void refreshSqliteMemoryOverview();
          }
        } finally {
          btn.disabled = false;
        }
      });
    });
  } catch (err) {
    if (listEl) listEl.innerHTML = `<div class="mem-empty-hint">死信队列加载失败：${esc(err?.message ?? err)}</div>`;
  }
}

document.getElementById('memDlqRefreshBtn')?.addEventListener('click', () => void loadMemDlqTab());
document.getElementById('memDlqStatusSelect')?.addEventListener('change', () => void loadMemDlqTab());
document.getElementById('memDlqReplayAllBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  const orig = this.textContent;
  this.textContent = '⚡ 正在批量重放…';
  try {
    const r = await api('/api/memory-v2/dlq-replay', 'POST', { all: true });
    if (r?.ok) {
      showConsoleToast(`✅ 批量重放完成：恢复 ${r.replayed || 0} 条${r.failed ? `，仍有 ${r.failed} 条失败` : ''}`);
      await loadMemDlqTab();
      void refreshSqliteMemoryOverview();
    } else {
      showConsoleToast('❌ 批量重放失败：' + (r?.error || '未知错误'));
    }
  } finally {
    this.textContent = orig;
    this.disabled = false;
  }
});

let memIdentityLinksCache = { ownerPair: null, links: [], resolvedLinks: [] };

function renderMemIdentityLinksPanel(data = memIdentityLinksCache) {
  const bannerEl = document.getElementById('memIdLinksOwnerBanner');
  const summaryMetaEl = document.getElementById('memIdLinksSummaryMeta');
  const listEl = document.getElementById('memIdLinkList');
  if (!bannerEl || !listEl) return;
  const op = data?.ownerPair || {};
  const links = Array.isArray(data?.links) ? data.links : [];
  const resolvedMap = new Map(
    (Array.isArray(data?.resolvedLinks) ? data.resolvedLinks : [])
      .filter((x) => x && !x.isOwner)
      .map((x) => [x.id, x]),
  );
  if (summaryMetaEl) {
    const activeCnt = links.filter((x) => x.enabled !== false).length;
    summaryMetaEl.textContent = op.dualConfigured
      ? `主人双端已自动互通 · 自定义绑定 ${activeCnt} 组`
      : `自定义绑定 ${activeCnt} 组`;
  }
  if (op.dualConfigured) {
    const resolvedSuffix = op.resolvedOwnerWechatUid && op.resolvedOwnerWechatUid !== op.ownerWechatId
      ? ` -> 会话ID ${op.resolvedOwnerWechatUid}`
      : '';
    bannerEl.textContent = `主人双端已自动绑定互通：QQ ${op.ownerQQ} <-> 微信 ${op.ownerWechatId}${resolvedSuffix}（自动共享好感度、人物档案、长期记忆与私密共享账本）。下方可额外绑定同时使用 QQ 与微信的好友或群友，群聊场景依然严格隔离私聊隐私。`;
  } else {
    bannerEl.textContent = `提示：在「基础设置」配置管理员 QQ 并在「微信桥接」配置主人微信 ID 后，主人双端将自动互通（当前 QQ: ${op.ownerQQ || '未填'} · 微信: ${op.ownerWechatId || '未填'}）。下方可绑定其他双平台好友或群友。`;
  }
  if (!links.length) {
    listEl.innerHTML = '<div class="mem-empty-hint">暂无自定义跨平台好友绑定。填写好友的 QQ 号与微信会话 ID（或微信备注）即可合并其好感度、人物画像与长期记忆。</div>';
    return;
  }
  withPreservedScroll(listEl, () => {
    listEl.innerHTML = links.map((item) => {
      const res = resolvedMap.get(item.id);
      const resolvedUid = res?.wechat || res?.wechatUid || '';
      const wxInfo = resolvedUid && resolvedUid !== item.wechat
        ? `${esc(item.wechat)} (已解析 ${esc(resolvedUid)})`
        : (resolvedUid ? esc(item.wechat) : `${esc(item.wechat)} (待首次微信会话自动解析)`);
      const titleLabel = item.label ? `<b>${esc(item.label)}</b> · ` : '';
      return `<div class="row" data-id-link-row="${esc(item.id)}" style="justify-content:space-between;align-items:center;padding:8px 10px;border-radius:10px;background:var(--surface-2,rgba(128,128,128,0.08));gap:10px;flex-wrap:wrap;font-size:12px">`
        + `<div style="min-width:200px;flex:1">${titleLabel}QQ <code>${esc(item.qq)}</code> &lt;-&gt; 微信 <code>${wxInfo}</code></div>`
        + `<div class="row" style="gap:6px;flex:0 0 auto">`
        + `<button type="button" class="small" data-id-link-edit="${esc(item.id)}">填入编辑</button>`
        + `<button type="button" class="small is-subtle-danger" data-id-link-del="${esc(item.id)}">解除绑定</button>`
        + `</div>`
        + `</div>`;
    }).join('');
  });
}

async function loadMemIdentityLinksPanel() {
  if (!document.getElementById('memIdLinkList')) return;
  try {
    const r = await api('/api/memory-v2/identity-links');
    if (!r?.ok) return;
    memIdentityLinksCache = r;
    renderMemIdentityLinksPanel(r);
  } catch {}
}

document.getElementById('memIdLinkAddBtn')?.addEventListener('click', async () => {
  const qqEl = document.getElementById('memIdLinkQqInput');
  const wxEl = document.getElementById('memIdLinkWxInput');
  const lblEl = document.getElementById('memIdLinkLabelInput');
  const msgEl = document.getElementById('memIdLinkStatusMsg');
  const qq = String(qqEl?.value || '').trim();
  const wechat = String(wxEl?.value || '').trim();
  const label = String(lblEl?.value || '').trim();
  if (!qq || !wechat) {
    if (msgEl) msgEl.textContent = '请同时填写 QQ 号与微信会话 ID / 备注';
    return;
  }
  try {
    const r = await api('/api/memory-v2/identity-links', 'POST', {
      action: 'upsert',
      item: { qq, wechat, label, enabled: true },
    });
    if (!r?.ok) throw new Error(r?.error || '保存失败');
    memIdentityLinksCache = r;
    renderMemIdentityLinksPanel(r);
    if (qqEl) qqEl.value = '';
    if (wxEl) wxEl.value = '';
    if (lblEl) lblEl.value = '';
    if (msgEl) msgEl.textContent = '已保存跨平台绑定并完成好感度双向同步';
    void refreshSqliteMemoryOverview();
  } catch (err) {
    if (msgEl) msgEl.textContent = '保存失败：' + (err?.message ?? err);
  }
});

document.getElementById('memIdLinkList')?.addEventListener('click', async (ev) => {
  const editBtn = ev.target.closest('[data-id-link-edit]');
  if (editBtn) {
    const id = editBtn.getAttribute('data-id-link-edit');
    const found = (memIdentityLinksCache.links || []).find((x) => x.id === id);
    if (found) {
      const qqEl = document.getElementById('memIdLinkQqInput');
      const wxEl = document.getElementById('memIdLinkWxInput');
      const lblEl = document.getElementById('memIdLinkLabelInput');
      if (qqEl) qqEl.value = found.qq || '';
      if (wxEl) wxEl.value = found.wechat || '';
      if (lblEl) lblEl.value = found.label || '';
    }
    return;
  }
  const delBtn = ev.target.closest('[data-id-link-del]');
  if (delBtn) {
    const id = delBtn.getAttribute('data-id-link-del');
    const msgEl = document.getElementById('memIdLinkStatusMsg');
    try {
      const r = await api('/api/memory-v2/identity-links', 'POST', { action: 'delete', id });
      if (!r?.ok) throw new Error(r?.error || '解除失败');
      memIdentityLinksCache = r;
      renderMemIdentityLinksPanel(r);
      if (msgEl) msgEl.textContent = '已解除该跨平台绑定';
      void refreshSqliteMemoryOverview();
    } catch (err) {
      if (msgEl) msgEl.textContent = '解除失败：' + (err?.message ?? err);
    }
  }
});

// ── 猫的记忆 v20：天文农历与重要日子 / 未了约定账本 / 猫猫自述设定 / 跨天关联词图 ──
const SELF_FACT_CAT_LABELS = {
  like: '喜欢',
  dislike: '讨厌',
  habit: '习惯',
  origin: '身世设定',
};

function renderMemV20WordGraph(wg) {
  const pill = document.getElementById('memV20WgStatsPill');
  const expBox = document.getElementById('memV20WgExpandedBox');
  const edgesEl = document.getElementById('memV20WgEdgesList');
  if (!edgesEl) return;
  if (!wg || !wg.scope) {
    if (pill) { pill.textContent = '待选会话'; pill.className = 'pill'; }
    if (expBox) expBox.textContent = '';
    edgesEl.innerHTML = '<span class="meta">在上方输入具体会话作用域（如 group:123456 或 private:10001），点击「构建词图」或「实测联想」。</span>';
    return;
  }
  if (!wg.hasGraph) {
    if (pill) { pill.textContent = '暂无词图'; pill.className = 'pill'; }
    if (expBox) expBox.textContent = '';
    edgesEl.innerHTML = `<span class="meta">会话 ${esc(wg.scope)} 尚未生成关联词图（累计 ≥6 条非自身聊天后，夜间 Sleep 自动构建，也可点「构建词图」立即生成）。</span>`;
    return;
  }
  if (pill) {
    pill.textContent = `${wg.wordCount || 0} 词 · ${wg.edgeCount || 0} 关联边`;
    pill.className = 'pill g';
  }
  if (expBox) {
    const q = document.getElementById('memV20WgQueryInput')?.value?.trim() || '';
    if (q) {
      const exp = Array.isArray(wg.expanded) ? wg.expanded : [];
      expBox.innerHTML = exp.length
        ? `二跳联想命中：${exp.map((x) => `<span class="pill b" style="margin-right:4px">${esc(x.word)} (${Number(x.weight).toFixed(2)})</span>`).join('')}`
        : '该句子未触发额外二跳关联词（无高置信共现邻边）。';
    } else {
      expBox.textContent = '';
    }
  }
  const topEdges = Array.isArray(wg.topEdges) ? wg.topEdges : [];
  edgesEl.innerHTML = topEdges.length
    ? topEdges.map((e) => `<span class="v20-wg-chip" title="共现 ${e.co} 次 · 跨 ${e.dayCount || 1} 天 · 权重 ${Number(e.weight).toFixed(3)}"><b>${esc(e.a)}</b> ↔ <b>${esc(e.b)}</b> <span class="meta">${Number(e.weight).toFixed(2)}</span></span>`).join('')
    : '<span class="meta">语料规模较小，暂未发现过槛的跨天高凝聚度共现词对。</span>';
}

let memV20ReqSeq = 0;

async function loadMemV20Tab() {
  if (!document.getElementById('memPaneV20')) return;
  const seq = ++memV20ReqSeq;
  const scope = document.getElementById('memV20ScopeInput')?.value?.trim() || '';
  const wgInput = document.getElementById('memV20WgScopeInput');
  if (wgInput && !wgInput.value.trim()) {
    const fallbackSc = scope
      || (memUiState?.selectedGroupScope && memUiState.selectedGroupScope !== 'global' ? memUiState.selectedGroupScope : '')
      || (Array.isArray(memUiState?.overview?.groups) && memUiState.overview.groups[0] ? `group:${String(memUiState.overview.groups[0]).replace(/\D/g, '')}` : '');
    if (fallbackSc) wgInput.value = fallbackSc;
  }
  const wgScope = wgInput?.value?.trim() || scope;
  const wgQuery = document.getElementById('memV20WgQueryInput')?.value?.trim() || '';
  try {
    const qs = new URLSearchParams();
    if (scope) qs.set('scope', scope);
    if (wgScope) qs.set('wgScope', wgScope);
    if (wgQuery) qs.set('wgQuery', wgQuery);
    const r = await api('/api/memory-v2/v20-hub?' + qs.toString());
    if (seq !== memV20ReqSeq || !r?.ok) return;

    const banner = document.getElementById('memV20CalendarBanner');
    if (banner) {
      const festTip = r.upcomingFestival?.label ? ` ｜ 近期节令：${r.upcomingFestival.label}` : '';
      banner.textContent = `今日东八区：${r.todaySolar || '--'}（${r.todayLunar || '农历就绪'}）${festTip} ｜ 平时 0 字不占上下文`;
    }

    const days = Array.isArray(r.specialDays) ? r.specialDays : [];
    const promises = Array.isArray(r.promises) ? r.promises : [];
    const selfFacts = Array.isArray(r.selfFacts) ? r.selfFacts : [];
    const openPromCnt = promises.filter((p) => p.status === 'open').length;

    const tabCnt = document.getElementById('memTabV20Cnt');
    if (tabCnt && !scope) tabCnt.textContent = String(days.length + openPromCnt + selfFacts.length);

    const daysPill = document.getElementById('memV20DaysCountPill');
    if (daysPill) daysPill.textContent = `${days.length} 项`;
    const daysList = document.getElementById('memV20DaysList');
    const promPill = document.getElementById('memV20PromisesCountPill');
    if (promPill) {
      promPill.textContent = `${openPromCnt} 项待办`;
      promPill.className = openPromCnt > 0 ? 'pill y' : 'pill g';
    }
    const promList = document.getElementById('memV20PromisesList');
    const sfPill = document.getElementById('memV20SelfFactsCountPill');
    if (sfPill) sfPill.textContent = `${selfFacts.length} 条`;
    const sfList = document.getElementById('memV20SelfFactsList');
    withPreservedScroll([daysList, promList, sfList], () => {
      if (daysList) {
        daysList.innerHTML = days.length
          ? days.map((d) => {
              const urgentCls = d.daysUntil === 0 ? 'pill g' : (d.daysUntil <= 3 ? 'pill y' : 'pill');
              const cdBadge = d.daysUntil === 0 ? '就在今天' : `${d.daysUntil} 天后`;
              return `<div class="v20-row-item">`
                + `<div style="flex:1;min-width:180px">`
                + `<div><span class="${urgentCls}" style="margin-right:6px">${esc(cdBadge)}</span><strong>${esc(d.title)}</strong> <span class="meta">(${esc(d.dateLabel)})</span></div>`
                + `<div class="meta">${esc(d.countdownText)} · <code>${esc(d.scope || 'global')}</code></div>`
                + `</div>`
                + `<button type="button" class="small is-subtle-danger" data-v20-day-del="${Number(d.id)}">移除</button>`
                + `</div>`;
            }).join('')
          : '<span class="meta">暂无已登记生日或纪念日。聊天自然提及或上方手动登记后自动追踪公历/农历倒计时。</span>';
      }
      if (promList) {
        promList.innerHTML = promises.length
          ? promises.map((p) => {
              const isOpen = p.status === 'open';
              const actorTag = p.actor === 'bot' ? '<span class="pill b">猫猫答应</span>' : '<span class="pill">对方约好</span>';
              const stTag = isOpen
                ? (Number(p.due_at) > 0 && Number(p.due_at) <= Date.now()
                    ? '<span class="pill y">已到点待兑现</span>'
                    : '<span class="pill g">进行中</span>')
                : (p.status === 'done' ? '<span class="pill">已核销</span>' : '<span class="pill">已取消</span>');
              const dueTxt = Number(p.due_at) > 0
                ? ` · 约定时间 ${new Date(Number(p.due_at)).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })}`
                : '';
              const btns = isOpen
                ? `<div class="row" style="gap:4px"><button type="button" class="small primary" data-v20-promise-act="complete" data-v20-promise-id="${Number(p.id)}">核销</button><button type="button" class="small is-subtle-danger" data-v20-promise-act="cancel" data-v20-promise-id="${Number(p.id)}">取消</button></div>`
                : '';
              return `<div class="v20-row-item">`
                + `<div style="flex:1;min-width:180px">`
                + `<div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">${actorTag}${stTag}<span>${esc(p.content)}</span></div>`
                + `<div class="meta"><code>${esc(p.scope || 'global')}</code>${esc(dueTxt)}</div>`
                + `</div>${btns}</div>`;
            }).join('')
          : '<span class="meta">暂无约定记录。日常聊到「明早叫我」「回头给你发」会自动登记。</span>';
      }
      if (sfList) {
        sfList.innerHTML = selfFacts.length
          ? selfFacts.map((sf) => {
              const catLbl = SELF_FACT_CAT_LABELS[sf.category] || sf.category || '设定';
              const wasBadge = sf.was_value ? ` <span class="pill y">曾说：${esc(sf.was_value)}</span>` : '';
              return `<div class="v20-row-item">`
                + `<div style="flex:1;min-width:180px">`
                + `<div><span class="pill b" style="margin-right:6px">${esc(catLbl)}</span><strong>${esc(sf.statement || sf.value)}</strong>${wasBadge}</div>`
                + `<div class="meta">印证 ×${Number(sf.hits) || 1} · <code>${esc(sf.scope || 'global')}</code></div>`
                + `</div>`
                + `<button type="button" class="small is-subtle-danger" data-v20-selffact-del="${Number(sf.id)}">移除</button>`
                + `</div>`;
            }).join('')
          : '<span class="meta">暂无猫猫口头自述补充设定。猫猫在聊天中自称喜欢/讨厌/习惯的事会自动记录防吃书。</span>';
      }
    });

    renderMemV20WordGraph(r.wordGraph);
  } catch {}
}

document.getElementById('memV20RefreshBtn')?.addEventListener('click', () => void loadMemV20Tab());
document.getElementById('memV20ScopeInput')?.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') { ev.preventDefault(); void loadMemV20Tab(); }
});

document.getElementById('memV20DayAddBtn')?.addEventListener('click', async function () {
  const title = document.getElementById('memV20DayTitle')?.value?.trim() || '';
  const kind = document.getElementById('memV20DayKind')?.value || '生日';
  const calendar = document.getElementById('memV20DayCal')?.value || 'solar';
  const year = Number(document.getElementById('memV20DayYear')?.value) || 0;
  const month = Number(document.getElementById('memV20DayMonth')?.value) || 0;
  const day = Number(document.getElementById('memV20DayDay')?.value) || 0;
  const isLeap = Boolean(document.getElementById('memV20DayLeap')?.checked);
  const scope = document.getElementById('memV20ScopeInput')?.value?.trim() || 'global';
  if (!title || month < 1 || day < 1) {
    showConsoleToast('请填写重要日子名称与有效月/日');
    return;
  }
  this.disabled = true;
  try {
    const r = await api('/api/memory-v2/special-day', 'POST', { action: 'add', scope, title, kind, calendar, year, month, day, isLeap });
    if (r?.ok) {
      document.getElementById('memV20DayTitle').value = '';
      showConsoleToast('已登记重要日子并启用倒计时追踪');
      await loadMemV20Tab();
      void refreshSqliteMemoryOverview();
    } else {
      showConsoleToast(r?.error || '登记失败');
    }
  } finally {
    this.disabled = false;
  }
});

document.getElementById('memV20PromiseAddBtn')?.addEventListener('click', async function () {
  const actor = document.getElementById('memV20PromiseActor')?.value || 'bot';
  const content = document.getElementById('memV20PromiseContent')?.value?.trim() || '';
  const dueMin = Number(document.getElementById('memV20PromiseDueMin')?.value) || 0;
  const scope = document.getElementById('memV20ScopeInput')?.value?.trim() || 'global';
  if (!content) {
    showConsoleToast('请填写约定内容');
    return;
  }
  this.disabled = true;
  try {
    const r = await api('/api/memory-v2/promise', 'POST', { action: 'add', scope, actor, content, dueMin });
    if (r?.ok) {
      document.getElementById('memV20PromiseContent').value = '';
      document.getElementById('memV20PromiseDueMin').value = '';
      showConsoleToast('已记入未了约定账本');
      await loadMemV20Tab();
      void refreshSqliteMemoryOverview();
    } else {
      showConsoleToast('添加失败：内容过短或未过门控');
    }
  } finally {
    this.disabled = false;
  }
});

document.getElementById('memV20WgTestBtn')?.addEventListener('click', () => void loadMemV20Tab());
document.getElementById('memV20WgQueryInput')?.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') { ev.preventDefault(); void loadMemV20Tab(); }
});
document.getElementById('memV20WgRebuildBtn')?.addEventListener('click', async function () {
  const scope = document.getElementById('memV20WgScopeInput')?.value?.trim()
    || document.getElementById('memV20ScopeInput')?.value?.trim()
    || '';
  if (!scope) {
    showConsoleToast('请先填写会话作用域（如 group:123456）');
    return;
  }
  this.disabled = true;
  try {
    const wgQuery = document.getElementById('memV20WgQueryInput')?.value?.trim() || '';
    const r = await api('/api/memory-v2/word-graph-rebuild', 'POST', { scope, wgQuery });
    if (r?.ok) {
      renderMemV20WordGraph(r.wordGraph);
      showConsoleToast(`已完成 ${scope} 跨天关联词图构建（${r.wordGraph?.edgeCount || 0} 条关联边）`);
    } else {
      showConsoleToast(r?.error || '构建词图失败');
    }
  } finally {
    this.disabled = false;
  }
});

document.getElementById('memPaneV20')?.addEventListener('click', async (ev) => {
  const dayDel = ev.target.closest('[data-v20-day-del]');
  if (dayDel) {
    dayDel.disabled = true;
    await api('/api/memory-v2/special-day', 'POST', { action: 'delete', id: Number(dayDel.dataset.v20DayDel) });
    showConsoleToast('已移除该重要日子');
    void loadMemV20Tab();
    void refreshSqliteMemoryOverview();
    return;
  }
  const promBtn = ev.target.closest('[data-v20-promise-act]');
  if (promBtn) {
    promBtn.disabled = true;
    const action = promBtn.dataset.v20PromiseAct;
    await api('/api/memory-v2/promise', 'POST', { action, id: Number(promBtn.dataset.v20PromiseId) });
    showConsoleToast(action === 'complete' ? '已标记约定兑现核销' : '已取消该约定');
    void loadMemV20Tab();
    void refreshSqliteMemoryOverview();
    return;
  }
  const sfDel = ev.target.closest('[data-v20-selffact-del]');
  if (sfDel) {
    sfDel.disabled = true;
    await api('/api/memory-v2/self-fact-delete', 'POST', { id: Number(sfDel.dataset.v20SelffactDel) });
    showConsoleToast('已移除该条猫猫自述设定');
    void loadMemV20Tab();
    void refreshSqliteMemoryOverview();
  }
});

