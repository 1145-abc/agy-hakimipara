// 只在页面加载/保存成功后填充输入框（避免自动刷新覆盖用户正在编辑的值）
async function loadSocialForm() {
  try {
    const s = await api('/api/social');
    const c = s.config;
    document.getElementById('sTrigger').value = c.triggerProbability;
    document.getElementById('sCheckMin').value = Math.round((c.activeCheckMinMs || 0) / 1000);
    document.getElementById('sCheckMax').value = Math.round((c.activeCheckMaxMs || 0) / 1000);
    document.getElementById('sActiveDelayMin').value = Math.round((c.activeReplyDelayMinMs || 0) / 1000);
    document.getElementById('sActiveDelayMax').value = Math.round((c.activeReplyDelayMaxMs || 0) / 1000);
    document.getElementById('sActiveDurationEnabled').checked = c.activeDurationEnabled !== false;
    document.getElementById('sActiveDurationMin').value = Math.round((c.activeDurationMinMs || 0) / 60000);
    document.getElementById('sActiveDurationMax').value = Math.round((c.activeDurationMaxMs || 0) / 60000);
    document.getElementById('sIdleWindow').value = Math.round((c.idleWindowMs || 0) / 60000);
    document.getElementById('sIdleRetry').value = c.idleRetryProbability;
    document.getElementById('sIdleWait').value = Math.round((c.idleRetryWaitMs || 0) / 60000);
    document.getElementById('sSkipProb').value = c.skipProbability ?? 0.15;
    document.getElementById('sSurrenderProb').value = c.surrenderProbability ?? 0.08;
    document.getElementById('sContextWindow').value = c.contextWindow;
    document.getElementById('sMaxChars').value = c.maxReplyChars ?? 500;
    document.getElementById('sBurstEnabled').checked = c.burstEnabled !== false;
    document.getElementById('sBurstIntervalMin').value = c.burstIntervalMinMs ?? 1000;
    document.getElementById('sBurstIntervalMax').value = c.burstIntervalMaxMs ?? 3000;
    document.getElementById('sLongGapProb').value = c.longGapProbability ?? 0.1;
    document.getElementById('sLongGapMin').value = c.longGapMinMs ?? 2500;
    document.getElementById('sLongGapMax').value = c.longGapMaxMs ?? 5000;
    document.getElementById('sKeywords').value = (c.mustReplyKeywords || []).join(', ');
    document.getElementById('sProactiveEnabled').checked = c.proactiveEnabled === true;
    document.getElementById('sProactiveIdle').value = Math.round((c.proactiveIdleThresholdMs || 0) / 60000);
    document.getElementById('sProactiveCheckMin').value = Math.round((c.proactiveCheckMinMs || 0) / 60000);
    document.getElementById('sProactiveCheckMax').value = Math.round((c.proactiveCheckMaxMs || 0) / 60000);
    document.getElementById('sProactiveProb').value = c.proactiveProbability;
  } catch {}
}

// 每 3 秒只刷新状态徽章/摘要缓冲，不碰输入框
async function refreshSocialStatus() {
  try {
    const s = await api('/api/social');
    const buff = Object.entries(s.pendingSummaries || {}).map(([k, n]) => k + ':' + n).join('  ') || '无';
    const phaseLabel = { idle: '观望', active: '活跃', probing: '试探', exiting: '退场中' };
    const phaseClass = { idle: 'pill g', active: 'pill b', probing: 'pill r', exiting: 'pill' };
    const stateEntries = Object.entries(s.states || {});
    const sel = document.getElementById('sStateKey');
    const nextSig = stateEntries.map(([k]) => k).join('\n');
    if (sel && sel.dataset.optSig !== nextSig) {
      const prevSel = sel.value;
      sel.innerHTML = '<option value="">选择会话</option>';
      for (const [k] of stateEntries) {
        const opt = document.createElement('option');
        opt.value = k;
        opt.textContent = k;
        sel.appendChild(opt);
      }
      sel.dataset.optSig = nextSig;
      if (prevSel && [...sel.options].some(o => o.value === prevSel)) sel.value = prevSel;
    }
    let html = '摘要缓冲: ' + esc(buff) + '<br>状态:';
    if (!stateEntries.length) html += ' 暂无（发过消息的群会显示状态）';
    for (const [k, v] of stateEntries) {
      html += ` <span class="${phaseClass[v.phase] || 'pill'}">${esc(k)} · ${phaseLabel[v.phase] || esc(v.phase)}</span>`;
    }
    document.getElementById('socialStatus').innerHTML = html;
  } catch {}
}

document.getElementById('socialSave').addEventListener('click', async () => {
  const n = (id) => Number(document.getElementById(id).value);
  const r = await api('/api/social', 'POST', {
    triggerProbability: Math.min(1, Math.max(0, n('sTrigger'))),
    activeCheckMinMs: Math.max(5, n('sCheckMin')) * 1000,
    activeCheckMaxMs: Math.max(5, n('sCheckMax')) * 1000,
    activeReplyDelayMinMs: Math.max(0, n('sActiveDelayMin')) * 1000,
    activeReplyDelayMaxMs: Math.max(0, n('sActiveDelayMax')) * 1000,
    activeDurationEnabled: document.getElementById('sActiveDurationEnabled').checked,
    activeDurationMinMs: Math.max(1, n('sActiveDurationMin')) * 60000,
    activeDurationMaxMs: Math.max(1, n('sActiveDurationMax')) * 60000,
    idleWindowMs: Math.max(1, n('sIdleWindow')) * 60000,
    idleRetryProbability: Math.min(1, Math.max(0, n('sIdleRetry'))),
    idleRetryWaitMs: Math.max(1, n('sIdleWait')) * 60000,
    skipProbability: Math.min(1, Math.max(0, n('sSkipProb'))),
    surrenderProbability: Math.min(1, Math.max(0, n('sSurrenderProb'))),
    contextWindow: Math.min(100, Math.max(1, n('sContextWindow'))),
    maxReplyChars: Math.max(1, n('sMaxChars')),
    burstEnabled: document.getElementById('sBurstEnabled').checked,
    burstIntervalMinMs: Math.max(0, n('sBurstIntervalMin')),
    burstIntervalMaxMs: Math.max(0, n('sBurstIntervalMax')),
    longGapProbability: Math.min(1, Math.max(0, n('sLongGapProb'))),
    longGapMinMs: Math.max(0, n('sLongGapMin')),
    longGapMaxMs: Math.max(0, n('sLongGapMax')),
    mustReplyKeywords: document.getElementById('sKeywords').value.split(/[,，]/).map(x => x.trim()).filter(Boolean),
    proactiveEnabled: document.getElementById('sProactiveEnabled').checked,
    proactiveIdleThresholdMs: Math.max(1, n('sProactiveIdle')) * 60000,
    proactiveCheckMinMs: Math.max(1, n('sProactiveCheckMin')) * 60000,
    proactiveCheckMaxMs: Math.max(1, n('sProactiveCheckMax')) * 60000,
    proactiveProbability: Math.min(1, Math.max(0, n('sProactiveProb')))
  });
  document.getElementById('socialMsg').textContent = r.ok ? '✅ 已保存' : ('❌ ' + (r.error || '失败'));
  document.getElementById('socialMsg').className = r.ok ? 'meta ok' : 'meta err';
  if (r.ok) { loadSocialForm(); refreshSocialStatus(); }
});
document.getElementById('socialFlush').addEventListener('click', async () => {
  const r = await api('/api/social/flush', 'POST', {});
  document.getElementById('socialMsg').textContent = r.ok ? '✅ 已触发摘要投喂' : ('❌ ' + (r.error || '失败'));
  document.getElementById('socialMsg').className = r.ok ? 'meta ok' : 'meta err';
});
async function setSocialPhase(phase) {
  const key = document.getElementById('sStateKey').value;
  if (!key) { uiAlert('请先选择会话'); return; }
  const r = await api('/api/social/state', 'POST', { key, phase });
  document.getElementById('socialMsg').textContent = r.ok ? ('✅ 已设为' + (phase === 'active' ? '活跃' : '观望')) : ('❌ ' + (r.error || '失败'));
  document.getElementById('socialMsg').className = r.ok ? 'meta ok' : 'meta err';
  refreshSocialStatus();
}
document.getElementById('sStateActive').addEventListener('click', () => setSocialPhase('active'));
document.getElementById('sStateIdle').addEventListener('click', () => setSocialPhase('idle'));

let slangEntriesCache = [];
let slangSelected = new Set();
let slangActiveTab = 'candidate';
let slangModalId = null;
let slangModalMode = 'confirm'; // confirm | edit

function slangStatusLabel(status) {
  return { candidate: '候选', confirmed: '已确认', rejected: '已拒绝' }[status] || esc(status);
}
function slangStatusClass(status) {
  return { candidate: 'pill b', confirmed: 'pill g', rejected: 'pill r' }[status] || 'pill';
}
function slangSourceLabel(e) {
  if (e.source === 'manual') return '手动';
  if (Array.isArray(e.evidence) && e.evidence.some((ev) => ev.sender === 'AI提交')) return 'AI提交';
  return '自动提取';
}
function slangEvidenceHtml(e) {
  return Array.isArray(e.evidence) && e.evidence.length
    ? e.evidence.slice(-2).map((ev) => `<span class="meta">${esc(String(ev.sender || '未知'))}：${esc(String(ev.text || '').slice(0, 30))}</span>`).join('<br>')
    : '<span class="meta">—</span>';
}
function slangSourcesHtml(e) {
  return Array.isArray(e.sources) && e.sources.length
    ? e.sources.slice(0, 5).map((s) => `<span class="meta">🔗 ${esc(s)}</span>`).join('<br>')
    : '';
}
function slangSearchFields(e) {
  return [e.content, e.meaning, e.usage, e.example, e.risk, Array.isArray(e.sources) ? e.sources.join(' ') : '', Array.isArray(e.evidence) ? e.evidence.map((x) => x.text || '').join(' ') : ''].join(' ').toLowerCase();
}
function getSlangLimit() {
  const id = slangActiveTab === 'candidate' ? 'slangLimitCand' : slangActiveTab === 'confirmed' ? 'slangLimitConfirmed' : 'slangLimitRejected';
  return Math.max(10, Number(document.getElementById(id)?.value) || 100);
}
function getSlangSearch() {
  const id = slangActiveTab === 'candidate' ? 'slangSearchCand' : slangActiveTab === 'confirmed' ? 'slangSearchConfirmed' : 'slangSearchRejected';
  return String(document.getElementById(id)?.value || '').trim().toLowerCase();
}
function selectedIdsForStatus(status) {
  return [...slangSelected].filter((id) => slangEntriesCache.some((e) => e.id === id && e.status === status));
}
function setSlangMsg(text, ok = true) {
  const msg = document.getElementById('slangMsg');
  if (!msg) return;
  msg.textContent = text;
  msg.className = ok ? 'meta ok' : 'meta err';
}
function syncSlangTabIndicator() {
  const bar = document.querySelector('.slang-tabs');
  if (!bar) return;
  if (bar.__lgSeg) {
    bar.__lgSeg.sync();
    return;
  }
  const activeBtn = bar.querySelector('.slang-tab.active');
  if (!activeBtn || activeBtn.offsetParent === null) return;
  bar.classList.add('has-slider');
  bar.style.setProperty('--slang-x', `${activeBtn.offsetLeft}px`);
  bar.style.setProperty('--slang-w', `${activeBtn.offsetWidth}px`);
}
var __slangTabDeferTimer = 0;
function setSlangTab(tab, { animate = true } = {}) {
  const prevTab = slangActiveTab || 'candidate';
  slangActiveTab = tab;
  if (__slangTabDeferTimer) {
    clearTimeout(__slangTabDeferTimer);
    __slangTabDeferTimer = 0;
  }
  const motion = typeof window.resolveTabDirection === 'function'
    ? window.resolveTabDirection(['candidate', 'confirmed', 'rejected'], prevTab, tab)
    : { dir: 1, span: 1, changed: prevTab !== tab };
  document.querySelectorAll('.slang-tab').forEach((btn) => {
    const on = btn.dataset.slangTab === tab;
    btn.classList.toggle('active', on);
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-selected', String(on));
  });
  // Read-Before-Write：先在面板切换前读取标签布局启动滑块
  syncSlangTabIndicator();
  const allPanels = Array.from(document.querySelectorAll('.slang-panel'));
  const prevPanels = allPanels.filter((p) => p.classList.contains('active'));
  let activePanel = null;
  const onSlangPage = typeof currentConsolePage === 'string' && currentConsolePage === 'slang';
  const shouldAnim = Boolean(animate && onSlangPage && motion.changed && typeof window.transitionSubTabPanels === 'function');
  const applyDom = () => {
    const activeId = 'slangPanel' + tab[0].toUpperCase() + tab.slice(1);
    allPanels.forEach((panel) => {
      const on = panel.id === activeId;
      panel.classList.toggle('active', on);
      if (on) activePanel = panel;
    });
    const q = getSlangSearch();
    const limit = getSlangLimit();
    const sig = `${__slangCacheEpoch}|${tab}|${q}|${limit}|${slangEntriesCache.length}`;
    if (shouldAnim && __slangRenderedSig[tab] !== sig && slangEntriesCache.length > 24) {
      __slangTabDeferTimer = setTimeout(() => {
        __slangTabDeferTimer = 0;
        if (slangActiveTab === tab) renderSlangPanel();
      }, 165);
    } else {
      renderSlangPanel();
    }
  };
  if (shouldAnim) {
    window.transitionSubTabPanels({
      prevEls: prevPanels,
      nextEls: () => [activePanel].filter(Boolean),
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
function syncSlangBatchBar(status) {
  const barId = status === 'candidate' ? 'slangCandBatchBar' : status === 'confirmed' ? 'slangConfirmedBatchBar' : 'slangRejectedBatchBar';
  const countId = status === 'candidate' ? 'slangCandSelCount' : status === 'confirmed' ? 'slangConfirmedSelCount' : 'slangRejectedSelCount';
  const bar = document.getElementById(barId);
  const cntEl = document.getElementById(countId);
  const selCount = selectedIdsForStatus(status).length;
  if (cntEl) cntEl.textContent = `已选 ${selCount} 项`;
  if (bar) bar.hidden = selCount === 0;
}

function updateSlangSelectAll(status) {
  const id = status === 'candidate' ? 'slangCandidateSelectAll' : status === 'confirmed' ? 'slangConfirmedSelectAll' : 'slangRejectedSelectAll';
  const el = document.getElementById(id);
  const list = slangEntriesCache.filter((e) => e.status === status);
  const q = getSlangSearch();
  const filtered = q ? list.filter((e) => slangSearchFields(e).includes(q)) : list;
  if (el) {
    el.checked = filtered.length > 0 && filtered.every((e) => slangSelected.has(e.id));
    el.indeterminate = filtered.some((e) => slangSelected.has(e.id)) && !el.checked;
  }
  syncSlangBatchBar(status);
}

function ensureSlangListDelegation(box) {
  if (!box || box.__catSlangDelegated) return;
  box.__catSlangDelegated = true;

  box.addEventListener('change', (ev) => {
    const cb = ev.target?.closest?.('[data-slang-select]');
    if (!cb) return;
    const id = cb.dataset.slangSelect;
    if (cb.checked) slangSelected.add(id);
    else slangSelected.delete(id);
    updateSlangSelectAll(box.dataset.slangStatus || slangActiveTab);
  });

  box.addEventListener('click', async (ev) => {
    const confirmBtn = ev.target?.closest?.('[data-slang-confirm]');
    if (confirmBtn) {
      openSlangModal(confirmBtn.dataset.slangConfirm, 'confirm');
      return;
    }
    const editBtn = ev.target?.closest?.('[data-slang-edit]');
    if (editBtn) {
      openSlangModal(editBtn.dataset.slangEdit, 'edit');
      return;
    }
    const rejectBtn = ev.target?.closest?.('[data-slang-reject]');
    if (rejectBtn) {
      const r2 = await api('/api/slang/' + rejectBtn.dataset.slangReject + '/reject', 'POST', {});
      if (!r2.ok) uiAlert(r2.error || '拒绝失败');
      setSlangMsg(r2.ok ? '✅ 已拒绝' : ('❌ ' + (r2.error || '失败')), r2.ok);
      refreshSlang();
      return;
    }
    const restoreBtn = ev.target?.closest?.('[data-slang-restore]');
    if (restoreBtn) {
      const e = slangEntriesCache.find((x) => x.id === restoreBtn.dataset.slangRestore);
      if (!e) return;
      const r2 = await api('/api/slang/' + e.id, 'PATCH', { status: 'candidate' });
      if (!r2.ok) uiAlert(r2.error || '恢复失败');
      setSlangMsg(r2.ok ? '✅ 已恢复为候选' : ('❌ ' + (r2.error || '失败')), r2.ok);
      refreshSlang();
      return;
    }
    const delBtn = ev.target?.closest?.('[data-slang-del]');
    if (delBtn) {
      if (!(await uiConfirm('确定删除该黑话？'))) return;
      const id = delBtn.dataset.slangDel;
      const r2 = await api('/api/slang/' + id, 'DELETE', {});
      if (!r2.ok) uiAlert(r2.error || '删除失败');
      setSlangMsg(r2.ok ? '✅ 已删除' : ('❌ ' + (r2.error || '失败')), r2.ok);
      slangSelected.delete(id);
      refreshSlang();
    }
  });
}

var __slangCacheEpoch = 1;
var __slangRenderedSig = { candidate: '', confirmed: '', rejected: '' };
var __slangSearchTimer = 0;

function syncSlangRenderedCheckboxes(box) {
  if (!box || typeof box.querySelectorAll !== 'function') return;
  box.querySelectorAll('input[data-slang-select]').forEach((cb) => {
    cb.checked = slangSelected.has(cb.dataset.slangSelect);
  });
}

function renderSlangPanel(opts) {
  const force = Boolean(opts && typeof opts === 'object' && !('target' in opts) && opts.force);
  const status = slangActiveTab;
  const containerId = status === 'candidate' ? 'slangCandidateList' : status === 'confirmed' ? 'slangConfirmedList' : 'slangRejectedList';
  const countMetaId = status === 'candidate' ? 'slangCandCountMeta' : status === 'confirmed' ? 'slangConfirmedCountMeta' : 'slangRejectedCountMeta';
  const countMetaEl = document.getElementById(countMetaId);
  const box = document.getElementById(containerId);
  if (!box) return;
  box.dataset.slangStatus = status;
  ensureSlangListDelegation(box);
  const q = getSlangSearch();
  const limit = getSlangLimit();
  const sig = `${__slangCacheEpoch}|${status}|${q}|${limit}|${slangEntriesCache.length}`;
  // 切换标签或点击全选时若该分栏词条表格未发生任何增删改或搜索变化，仅原地同步勾选态，跳过数千节点 innerHTML 重建（<0.05ms 零掉帧）
  if (!force && __slangRenderedSig[status] === sig && box.querySelector?.('.slang-table, .empty-state')) {
    syncSlangRenderedCheckboxes(box);
    updateSlangSelectAll(status);
    return;
  }
  __slangRenderedSig[status] = sig;
  const list = slangEntriesCache.filter((e) => e.status === status);
  const filtered = q ? list.filter((e) => slangSearchFields(e).includes(q)) : list;
  if (!filtered.length) {
    if (countMetaEl) countMetaEl.textContent = '共 0 条';
    const emptyTitle = list.length
      ? '没有符合条件的词条'
      : (status === 'candidate' ? '暂无候选黑话' : (status === 'confirmed' ? '暂无已确认黑话' : '暂无已拒绝词条'));
    const emptyDesc = list.length
      ? '试试清空搜索关键词或切换到其他状态页签。'
      : (status === 'candidate' ? '等待自动提取、AI 提交，或在下方手动添加黑话词条。' : '当前分类还没有记录。');
    const sfBook = '<svg class="lg-sf-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2Z"/></svg>';
    box.innerHTML = `<div class="empty-state is-compact"><div class="empty-state-icon">${sfBook}</div><strong>${esc(emptyTitle)}</strong><div class="empty-state-desc">${esc(emptyDesc)}</div></div>`;
    updateSlangSelectAll(status);
    return;
  }
  const shown = filtered.slice(0, limit);
  if (countMetaEl) {
    countMetaEl.textContent = filtered.length > shown.length
      ? `显示 ${shown.length} / ${filtered.length} 条`
      : `共 ${filtered.length} 条`;
  }
  let html = '<table class="slang-table"><thead><tr>'
    + '<th class="slang-col-sel">选择</th>'
    + '<th class="slang-col-term">词条</th>'
    + '<th class="slang-col-count">次数</th>'
    + '<th class="slang-col-source">来源</th>'
    + '<th class="slang-col-meaning">含义 / 用法</th>'
    + '<th class="slang-col-evidence">语境证据</th>'
    + '<th class="slang-col-actions">操作</th>'
    + '</tr></thead><tbody>';
  for (const e of shown) {
    const meaning = e.meaning ? esc(e.meaning) : (status === 'candidate' ? '<span class="meta">待研究</span>' : '<span class="meta">无</span>');
    const checked = slangSelected.has(e.id) ? ' checked' : '';
    const srcHtml = slangSourcesHtml(e);
    const actions = [];
    if (status === 'candidate') {
      actions.push(`<button type="button" class="small slang-confirm-pill" data-slang-confirm="${esc(e.id)}">确认</button>`);
      actions.push(`<button type="button" class="small" data-slang-edit="${esc(e.id)}">编辑</button>`);
      actions.push(`<button type="button" class="small" data-slang-reject="${esc(e.id)}">拒绝</button>`);
    } else if (status === 'confirmed') {
      actions.push(`<button type="button" class="small" data-slang-edit="${esc(e.id)}">编辑</button>`);
    } else {
      actions.push(`<button type="button" class="small" data-slang-restore="${esc(e.id)}">恢复候选</button>`);
    }
    actions.push(`<button type="button" class="small is-subtle-danger" data-slang-del="${esc(e.id)}">删</button>`);
    const goodCnt = Number(e.goodCount) || 0;
    const coldCnt = Number(e.coldCount) || 0;
    const isColdDemoted = (goodCnt + coldCnt) >= 2 && coldCnt >= goodCnt * 1.5 + 1.5;
    const reactionHtml = (goodCnt + coldCnt) > 0
      ? `<br><span class="meta">接梗 +${goodCnt} / 冷场 ${coldCnt}</span>${isColdDemoted ? ' <span class="pill y" title="连续冷场后日常自动隐藏不硬刷，仅对方主动提起时带出释义">冷场降权</span>' : ''}`
      : '';
    html += `<tr>
      <td class="slang-col-sel"><input type="checkbox" data-slang-select="${esc(e.id)}"${checked}></td>
      <td class="slang-col-term"><b>${esc(e.content)}</b><br><span class="${slangStatusClass(status)}">${slangStatusLabel(status)}</span>${reactionHtml}</td>
      <td class="slang-col-count">${esc(e.count)}</td>
      <td class="slang-col-source">${esc(slangSourceLabel(e))}</td>
      <td class="slang-col-meaning">${meaning}${e.usage ? '<br><span class="meta">用法：' + esc(e.usage) + '</span>' : ''}${e.example ? '<br><span class="meta">例：' + esc(e.example) + '</span>' : ''}${e.risk ? '<br><span class="meta">风险：' + esc(e.risk) + '</span>' : ''}${srcHtml ? '<br>' + srcHtml : ''}</td>
      <td class="slang-col-evidence">${slangEvidenceHtml(e)}</td>
      <td class="slang-col-actions"><div class="slang-actions">${actions.join('')}</div></td>
    </tr>`;
  }
  box.innerHTML = html + '</tbody></table>';
  updateSlangSelectAll(status);
}

var slangPacksCache = [];

function renderSlangBuiltinPacks() {
  const row = document.getElementById('slangBuiltinPackRow');
  if (!row) return;
  if (!Array.isArray(slangPacksCache) || !slangPacksCache.length) {
    row.innerHTML = '<span class="meta">内置精选梗库加载中…</span>';
    return;
  }
  const packIcon = '<svg class="lg-sf-ico" style="width:13px;height:13px;vertical-align:-2px;margin-right:4px" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg>';
  row.innerHTML = slangPacksCache.map((p) => {
    const installed = Number(p.installedCount) || 0;
    const total = Number(p.count) || 0;
    const allIn = total > 0 && installed >= total;
    const badge = allIn ? `已入库 ${total}` : `${installed}/${total} 条`;
    return `<button type="button" class="small" data-slang-pack-id="${esc(p.id)}" title="${esc(p.description || '')}（示例：${esc((p.sampleTerms || []).join('、'))}）">${packIcon}${esc(p.name)} <span class="meta">(${esc(badge)})</span></button>`;
  }).join('');
}

async function refreshSlang() {
  try {
    const r = await api('/api/slang');
    slangEntriesCache = r.entries || [];
    if (Array.isArray(r.packs)) slangPacksCache = r.packs;
    __slangCacheEpoch += 1;
    __slangRenderedSig = { candidate: '', confirmed: '', rejected: '' };
    renderSlangBuiltinPacks();
    renderSlangPanel({ force: true });
  } catch (e) {
    const box = document.getElementById('slangCandidateList');
    if (box) box.innerHTML = '<span class="meta">加载失败</span>';
  }
}

function openSlangModal(id, mode) {
  const e = slangEntriesCache.find((x) => x.id === id);
  if (!e) return;
  slangModalId = id;
  slangModalMode = mode;
  document.getElementById('slangModalTitle').textContent = mode === 'confirm' ? `确认黑话：${e.content}` : `编辑黑话：${e.content}`;
  document.getElementById('slangModalContent').textContent = mode === 'confirm'
    ? '你可以直接填写含义/用法并转正，也可以先交由 AI 深度联网考证，考证结果返回后在此处删改再确认。'
    : '修改后保存；候选不会转正，已确认仍保持已确认。';
  document.getElementById('slangModalMeaning').value = e.meaning || '';
  document.getElementById('slangModalUsage').value = e.usage || '';
  document.getElementById('slangModalExample').value = e.example || '';
  document.getElementById('slangModalRisk').value = e.risk || '';
  document.getElementById('slangModalSources').value = Array.isArray(e.sources) ? e.sources.join('\n') : '';
  document.getElementById('slangModalDirectConfirm').textContent = mode === 'confirm' ? '直接确认（转正）' : '保存修改';
  document.getElementById('slangModalSendResearch').style.display = mode === 'confirm' && e.status === 'candidate' ? '' : 'none';
  document.getElementById('slangModalOverlay').classList.add('open');
}
function closeSlangModal() {
  document.getElementById('slangModalOverlay').classList.remove('open');
  slangModalId = null;
}
function readSlangModalPayload() {
  return {
    meaning: document.getElementById('slangModalMeaning').value.trim(),
    usage: document.getElementById('slangModalUsage').value.trim(),
    example: document.getElementById('slangModalExample').value.trim(),
    risk: document.getElementById('slangModalRisk').value.trim(),
    sources: document.getElementById('slangModalSources').value.split(/\n/).map((s) => s.trim()).filter(Boolean)
  };
}

document.querySelectorAll('.slang-tab').forEach((btn) => btn.addEventListener('click', () => setSlangTab(btn.dataset.slangTab)));
function scheduleDebouncedSlangSearch() {
  if (__slangSearchTimer) clearTimeout(__slangSearchTimer);
  __slangSearchTimer = setTimeout(() => {
    __slangSearchTimer = 0;
    renderSlangPanel();
  }, 110);
}
document.getElementById('slangSearchCand').addEventListener('input', scheduleDebouncedSlangSearch);
document.getElementById('slangSearchConfirmed').addEventListener('input', scheduleDebouncedSlangSearch);
document.getElementById('slangSearchRejected').addEventListener('input', scheduleDebouncedSlangSearch);
document.getElementById('slangLimitCand').addEventListener('change', renderSlangPanel);
document.getElementById('slangLimitConfirmed').addEventListener('change', renderSlangPanel);
document.getElementById('slangLimitRejected').addEventListener('change', renderSlangPanel);
document.getElementById('slangCandidateSelectAll').addEventListener('change', (e) => {
  const list = slangEntriesCache.filter((x) => x.status === 'candidate');
  const q = getSlangSearch();
  const filtered = q ? list.filter((x) => slangSearchFields(x).includes(q)) : list;
  for (const x of filtered) { if (e.target.checked) slangSelected.add(x.id); else slangSelected.delete(x.id); }
  renderSlangPanel();
});
document.getElementById('slangConfirmedSelectAll').addEventListener('change', (e) => {
  const list = slangEntriesCache.filter((x) => x.status === 'confirmed');
  const q = getSlangSearch();
  const filtered = q ? list.filter((x) => slangSearchFields(x).includes(q)) : list;
  for (const x of filtered) { if (e.target.checked) slangSelected.add(x.id); else slangSelected.delete(x.id); }
  renderSlangPanel();
});
document.getElementById('slangRejectedSelectAll').addEventListener('change', (e) => {
  const list = slangEntriesCache.filter((x) => x.status === 'rejected');
  const q = getSlangSearch();
  const filtered = q ? list.filter((x) => slangSearchFields(x).includes(q)) : list;
  for (const x of filtered) { if (e.target.checked) slangSelected.add(x.id); else slangSelected.delete(x.id); }
  renderSlangPanel();
});
document.getElementById('slangBatchResearch').addEventListener('click', async () => {
  const ids = selectedIdsForStatus('candidate');
  if (!ids.length) { uiAlert('请先勾选要研究的候选词'); return; }
  const r = await api('/api/slang/research', 'POST', { ids });
  setSlangMsg(r.ok ? `✅ 已提交 ${r.count} 条候选进行 AI 深度联网考证，完成后刷新查看结果` : ('❌ ' + (r.error || '失败')), r.ok);
  if (r.ok) refreshSlang();
});
document.getElementById('slangBatchConfirm').addEventListener('click', async () => {
  const ids = selectedIdsForStatus('candidate');
  if (!ids.length) { uiAlert('请先勾选要确认的候选词'); return; }
  if (!(await uiConfirm(`确定批量确认 ${ids.length} 条候选？缺少含义的会被跳过。`))) return;
  const r = await api('/api/slang/batch-confirm', 'POST', { ids });
  setSlangMsg(r.ok ? `✅ 已确认 ${r.confirmedCount} 条，跳过 ${r.skippedCount} 条` : ('❌ ' + (r.error || '失败')), r.ok);
  if (r.ok) { slangSelected.clear(); refreshSlang(); }
});
document.getElementById('slangBatchReject').addEventListener('click', async () => {
  const ids = selectedIdsForStatus('candidate');
  if (!ids.length) { uiAlert('请先勾选要拒绝的候选词'); return; }
  if (!(await uiConfirm(`确定拒绝 ${ids.length} 条候选？`))) return;
  const r = await api('/api/slang/batch-reject', 'POST', { ids });
  setSlangMsg(r.ok ? `✅ 已拒绝 ${r.rejectedCount} 条` : ('❌ ' + (r.error || '失败')), r.ok);
  if (r.ok) { slangSelected.clear(); refreshSlang(); }
});
document.getElementById('slangBatchDeleteCand').addEventListener('click', async () => {
  const ids = selectedIdsForStatus('candidate');
  if (!ids.length) { uiAlert('请先勾选要删除的候选词'); return; }
  if (!(await uiConfirm(`确定删除 ${ids.length} 条候选？此操作不可恢复！`))) return;
  const r = await api('/api/slang/batch-delete', 'POST', { ids });
  setSlangMsg(r.ok ? `✅ 已删除 ${r.removedCount} 条候选` : ('❌ ' + (r.error || '失败')), r.ok);
  if (r.ok) { slangSelected.clear(); refreshSlang(); }
});
document.getElementById('slangBatchDeleteConfirmed').addEventListener('click', async () => {
  const ids = selectedIdsForStatus('confirmed');
  if (!ids.length) { uiAlert('请先勾选要删除的已确认词条'); return; }
  if (!(await uiConfirm(`确定删除 ${ids.length} 条已确认黑话？此操作不可恢复！`))) return;
  const r = await api('/api/slang/batch-delete', 'POST', { ids });
  setSlangMsg(r.ok ? `✅ 已删除 ${r.removedCount} 条已确认` : ('❌ ' + (r.error || '失败')), r.ok);
  if (r.ok) { slangSelected.clear(); refreshSlang(); }
});
document.getElementById('slangBatchDeleteRejected').addEventListener('click', async () => {
  const ids = selectedIdsForStatus('rejected');
  if (!ids.length) { uiAlert('请先勾选要删除的已拒绝词条'); return; }
  if (!(await uiConfirm(`确定删除 ${ids.length} 条已拒绝词条？此操作不可恢复！`))) return;
  const r = await api('/api/slang/batch-delete', 'POST', { ids });
  setSlangMsg(r.ok ? `✅ 已删除 ${r.removedCount} 条已拒绝` : ('❌ ' + (r.error || '失败')), r.ok);
  if (r.ok) { slangSelected.clear(); refreshSlang(); }
});
document.getElementById('slangBatchRestore').addEventListener('click', async () => {
  const ids = selectedIdsForStatus('rejected');
  if (!ids.length) { uiAlert('请先勾选要恢复的已拒绝词条'); return; }
  let okCount = 0;
  for (const id of ids) {
    const r = await api('/api/slang/' + id, 'PATCH', { status: 'candidate' });
    if (r.ok) okCount++;
  }
  setSlangMsg(`✅ 已恢复 ${okCount}/${ids.length} 条为候选`);
  if (okCount) { slangSelected.clear(); refreshSlang(); }
});
document.getElementById('slangModalDirectConfirm').addEventListener('click', async () => {
  if (!slangModalId) return;
  const payload = readSlangModalPayload();
  if (!payload.meaning) { uiAlert('请先填写含义，确认后才会注入 AI 上下文'); return; }
  const e = slangEntriesCache.find((x) => x.id === slangModalId);
  if (!e) return;
  const path = slangModalMode === 'confirm' ? `/api/slang/${e.id}/confirm` : `/api/slang/${e.id}`;
  const r2 = await api(path, slangModalMode === 'confirm' ? 'POST' : 'PATCH', payload);
  if (!r2.ok) uiAlert(r2.error || '保存失败');
  setSlangMsg(r2.ok ? (slangModalMode === 'confirm' ? '✅ 已确认转正' : '✅ 已保存') : ('❌ ' + (r2.error || '失败')), r2.ok);
  closeSlangModal();
  refreshSlang();
});
document.getElementById('slangModalSendResearch').addEventListener('click', async () => {
  if (!slangModalId) return;
  const r = await api('/api/slang/research', 'POST', { ids: [slangModalId] });
  setSlangMsg(r.ok ? `✅ 已送「${slangEntriesCache.find((x) => x.id === slangModalId)?.content || ''}」到 AGY 深度联网研究，稍后刷新查看结果` : ('❌ ' + (r.error || '失败')), r.ok);
  closeSlangModal();
  refreshSlang();
});
document.getElementById('slangModalCancel').addEventListener('click', closeSlangModal);
document.getElementById('slangModalOverlay').addEventListener('click', (e) => { if (e.target.id === 'slangModalOverlay') closeSlangModal(); });

document.getElementById('slangAdd').addEventListener('click', async () => {
  const content = document.getElementById('slangContent').value.trim();
  const meaning = document.getElementById('slangMeaning').value.trim();
  const usage = document.getElementById('slangUsage').value.trim();
  const example = document.getElementById('slangExample').value.trim();
  if (!content) { uiAlert('词条不能为空'); return; }
  const r = await api('/api/slang', 'POST', { content, meaning, usage, example });
  document.getElementById('slangMsg').textContent = r.ok ? '✅ 已添加' : ('❌ ' + (r.error || '失败'));
  document.getElementById('slangMsg').className = r.ok ? 'meta ok' : 'meta err';
  if (r.ok) {
    document.getElementById('slangContent').value = '';
    document.getElementById('slangMeaning').value = '';
    document.getElementById('slangUsage').value = '';
    document.getElementById('slangExample').value = '';
    refreshSlang();
  }
});
document.getElementById('slangExtract').addEventListener('click', async () => {
  const r = await api('/api/slang/extract', 'POST', {});
  setSlangMsg(r.ok ? '✅ 已触发提取' : ('❌ ' + (r.error || '失败')), r.ok);
});
document.getElementById('slangResearch').addEventListener('click', async () => {
  const r = await api('/api/slang/research', 'POST', {});
  setSlangMsg(r.ok ? ('✅ 已触发研究 ' + r.count + ' 条') : ('❌ ' + (r.error || '失败')), r.ok);
});
function loadSlangConfig() {
  api('/api/slang').then(r => {
    const c = r.config || {};
    if (Array.isArray(r.packs)) {
      slangPacksCache = r.packs;
      renderSlangBuiltinPacks();
    }
    document.getElementById('slangEnabled').checked = c.enabled === true;
    const autoExtEl = document.getElementById('slangAutoExtract');
    if (autoExtEl) autoExtEl.checked = c.autoExtract === true;
    document.getElementById('slangExtractMin').value = c.extractMinMessages ?? 30;
    document.getElementById('slangCooldown').value = c.extractCooldownMs ?? 1800000;
    document.getElementById('slangThresholds').value = (c.inferenceThresholds || [3, 6, 12]).join(', ');
    document.getElementById('slangInjectMax').value = c.injectMax ?? 8;
    document.getElementById('slangLearnerPreset').value = c.learnerPreset || 'qq-chat';
    document.getElementById('slangWorkspaceTitle').value = c.workspaceTitle || 'QQ 黑话学习';
    document.getElementById('slangAutoResearch').checked = c.autoResearch === true;
    const autoConfirmEl = document.getElementById('slangAutoConfirm');
    if (autoConfirmEl) autoConfirmEl.checked = c.autoConfirm === true;
    const onlineLookupEl = document.getElementById('slangOnlineLookup');
    if (onlineLookupEl) onlineLookupEl.checked = c.onlineLookup !== false;
    if (typeof window.syncV2HubSlangCfg === 'function') window.syncV2HubSlangCfg(c);
    else if (typeof v2HubSlangCfg !== 'undefined') {
      v2HubSlangCfg = c;
      if (typeof renderV2FeatureHub === 'function') renderV2FeatureHub();
      else if (typeof renderSlangQuickSwitches === 'function') renderSlangQuickSwitches();
    }
  }).catch(() => {});
}
document.getElementById('slangConfigSave').addEventListener('click', async () => {
  const r = await api('/api/slang/config', 'POST', {
    enabled: document.getElementById('slangEnabled').checked,
    autoExtract: document.getElementById('slangAutoExtract')?.checked === true,
    extractMinMessages: Number(document.getElementById('slangExtractMin').value) || 30,
    extractCooldownMs: Number(document.getElementById('slangCooldown').value) || 1800000,
    inferenceThresholds: document.getElementById('slangThresholds').value.split(/[,，\s]+/).map(Number).filter(Boolean),
    injectMax: Number(document.getElementById('slangInjectMax').value) || 8,
    learnerPreset: document.getElementById('slangLearnerPreset').value.trim(),
    workspaceTitle: document.getElementById('slangWorkspaceTitle').value.trim(),
    autoResearch: document.getElementById('slangAutoResearch').checked,
    autoConfirm: document.getElementById('slangAutoConfirm')?.checked === true,
    onlineLookup: document.getElementById('slangOnlineLookup') ? document.getElementById('slangOnlineLookup').checked : true,
  });
  const msg = document.getElementById('slangConfigMsg');
  msg.textContent = r.ok ? '已保存黑话参数' : ('保存失败：' + (r.error || '未知错误'));
  msg.className = r.ok ? 'meta ok' : 'meta err';
  if (r.ok) loadSlangConfig();
});

async function runSlangPackImport(packId, btn) {
  if (btn) btn.disabled = true;
  try {
    const r = await api('/api/slang/import', 'POST', { packId, autoEnableSlang: true });
    if (!r || !r.ok) {
      setSlangMsg('导入失败：' + (r?.error || '请稍后重试'), false);
      return;
    }
    if (Array.isArray(r.packs)) slangPacksCache = r.packs;
    const autoNote = r.autoEnabled ? '（已自动开启黑话注入）' : '';
    setSlangMsg(`已导入${r.source || '精选梗库'}：新增 ${r.added || 0} 条，更新 ${r.updated || 0} 条，跳过已有 ${r.skippedDuplicate || 0} 条${autoNote}`, true);
    setSlangTab('confirmed', { animate: false });
    loadSlangConfig();
    refreshSlang();
  } finally {
    if (btn) btn.disabled = false;
  }
}

document.getElementById('slangBuiltinPackRow')?.addEventListener('click', (ev) => {
  const btn = ev.target?.closest?.('[data-slang-pack-id]');
  if (!btn) return;
  runSlangPackImport(btn.dataset.slangPackId, btn);
});

document.getElementById('slangImportAllPacksBtn')?.addEventListener('click', (ev) => {
  runSlangPackImport('all', ev.currentTarget);
});

document.getElementById('slangEnableFullAutoBtn')?.addEventListener('click', async (ev) => {
  const btn = ev.currentTarget;
  if (btn) btn.disabled = true;
  try {
    const r = await api('/api/slang/config', 'POST', {
      enabled: true,
      autoExtract: true,
      autoResearch: true,
      autoConfirm: true,
      onlineLookup: true,
      inferenceThresholds: [1, 3, 6],
    });
    setSlangMsg(r?.ok ? '已开启全自动学梗免审批 + 遇陌生梗自动联网秒查模式' : ('开启失败：' + (r?.error || '未知错误')), Boolean(r?.ok));
    if (r?.ok) loadSlangConfig();
  } finally {
    if (btn) btn.disabled = false;
  }
});

async function handleOnlineSlangQuickLookup(saveDirectly, btn) {
  const input = document.getElementById('slangOnlineLookupTerm');
  const term = String(input?.value || '').trim();
  if (!term) {
    uiAlert('请先输入要联网查询的新梗或黑话词条');
    return;
  }
  if (btn) btn.disabled = true;
  setSlangMsg(`正在联网检索「${term}」的梗释义…`, true);
  try {
    const r = await api('/api/slang/lookup-online', 'POST', { term, save: saveDirectly });
    if (!r || !r.ok) {
      setSlangMsg(r?.error || '暂未检索到明确梗释义，可在下方手动添加', false);
      return;
    }
    if (saveDirectly && r.saved) {
      if (input) input.value = '';
      setSlangMsg(`联网查梗成功：「${r.term}」已直接免审入库（${(r.suggestedMeaning || '').slice(0, 60)}）`, true);
      setSlangTab('confirmed', { animate: false });
      loadSlangConfig();
      refreshSlang();
    } else {
      const cEl = document.getElementById('slangContent');
      const mEl = document.getElementById('slangMeaning');
      if (cEl) cEl.value = r.term || term;
      if (mEl) mEl.value = r.suggestedMeaning || '';
      setSlangMsg(`已检索到「${r.term}」参考释义并填入下方表单，可核对微调后点添加入库`, true);
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

document.getElementById('slangOnlineLookupSaveBtn')?.addEventListener('click', (ev) => {
  handleOnlineSlangQuickLookup(true, ev.currentTarget);
});
document.getElementById('slangOnlineLookupPreviewBtn')?.addEventListener('click', (ev) => {
  handleOnlineSlangQuickLookup(false, ev.currentTarget);
});

document.getElementById('slangBatchImportFile')?.addEventListener('change', (ev) => {
  const file = ev.target?.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    const area = document.getElementById('slangBatchImportText');
    if (area) area.value = String(reader.result || '');
  };
  reader.readAsText(file, 'utf-8');
});

document.getElementById('slangBatchImportSubmitBtn')?.addEventListener('click', async (ev) => {
  const area = document.getElementById('slangBatchImportText');
  const rawText = String(area?.value || '').trim();
  if (!rawText) {
    uiAlert('请先粘贴或选择要导入的梗库文本 / JSON 内容');
    return;
  }
  const overwrite = document.getElementById('slangBatchImportOverwrite')?.checked === true;
  const btn = ev.currentTarget;
  if (btn) btn.disabled = true;
  try {
    const r = await api('/api/slang/import', 'POST', { rawText, overwrite, autoEnableSlang: true });
    if (!r || !r.ok) {
      setSlangMsg('批量导入失败：' + (r?.error || '未解析出有效词条'), false);
      return;
    }
    if (area) area.value = '';
    setSlangMsg(`批量导入完成：新增 ${r.added || 0} 条，更新 ${r.updated || 0} 条，跳过重复 ${r.skippedDuplicate || 0} 条`, true);
    setSlangTab('confirmed', { animate: false });
    loadSlangConfig();
    refreshSlang();
  } finally {
    if (btn) btn.disabled = false;
  }
});

document.getElementById('slangExportJsonBtn')?.addEventListener('click', async () => {
  const r = await api('/api/slang/export?status=confirmed');
  if (!r || !r.ok) {
    setSlangMsg('导出失败：' + (r?.error || '未知错误'), false);
    return;
  }
  const blob = new Blob([JSON.stringify({ entries: r.entries || [] }, null, 2)], { type: 'application/json;charset=utf-8' });
  const dlUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = dlUrl;
  a.download = `hakimi-slang-pack-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(dlUrl), 1500);
  setSlangMsg(`已导出 ${r.count || 0} 条已确认梗词条 JSON`, true);
});

function loadSecurity() {
  api('/api/security').then(r => {
    document.getElementById('secInterceptNotify').checked = r.security?.interceptNotify !== false;
    const ownerNotifyEl = document.getElementById('secInterceptNotifyOwner');
    if (ownerNotifyEl) ownerNotifyEl.checked = r.security?.interceptNotifyOwner !== false;
    const polSel = document.getElementById('secNormalSessionPolicy');
    if (polSel) {
      polSel.value = r.security?.normalSessionPolicy === 'conservative' ? 'conservative' : 'permissive';
    }
    // state/ 的 ACL 是否收紧（Windows 上需要管理员权限，未提权时会失败）。
    // 明确警示 + 给出可复制的命令，而不是让用户以为已经安全。
    const warn = document.getElementById('stateDirWarn');
    const hardened = r.stateDir?.hardened;
    if (hardened === false) {
      document.getElementById('stateDirPath').textContent = r.stateDir?.path || 'state/';
      document.getElementById('stateDirCmd').textContent = r.stateDir?.manualCommand || '';
      warn.style.display = '';
    } else {
      warn.style.display = 'none';
    }
  }).catch(() => {});
}
document.getElementById('secSave').addEventListener('click', async () => {
  const polSel = document.getElementById('secNormalSessionPolicy');
  const ownerNotifyEl = document.getElementById('secInterceptNotifyOwner');
  const r = await api('/api/security', 'POST', {
    interceptNotify: document.getElementById('secInterceptNotify').checked,
    ...(ownerNotifyEl ? { interceptNotifyOwner: ownerNotifyEl.checked } : {}),
    ...(polSel ? { normalSessionPolicy: polSel.value } : {}),
  });
  const msg = document.getElementById('secMsg');
  msg.textContent = r.ok ? '✅ 已保存' : ('❌ ' + (r.error || '失败'));
  msg.className = r.ok ? 'meta ok' : 'meta err';
  if (r.ok) loadSecurity();
});
document.getElementById('stateDirReharden').addEventListener('click', async () => {
  const msg = document.getElementById('stateDirMsg');
  msg.textContent = '检测中…';
  const r = await api('/api/security', 'POST', { rehardenStateDir: true });
  msg.textContent = r.hardened === true ? '✅ 权限已收紧' : '❌ 仍未收紧（改 ACL 需要管理员权限；请按上面两种做法之一操作后复检）';
  msg.className = r.hardened === true ? 'meta ok' : 'meta err';
  loadSecurity();
});

async function changeConsoleToken(generate) {
  const input = document.getElementById('consoleTokenInput');
  const msg = document.getElementById('consoleTokenMsg');
  const token = generate ? '' : input.value.trim();
  if (!generate && token && token.length < 16) {
    msg.textContent = '❌ 令牌至少需要 16 位';
    msg.className = 'meta err';
    return;
  }
  const r = await api('/api/console/token', 'POST', { token });
  if (!r.ok) {
    msg.textContent = '❌ ' + (r.error || '修改失败');
    msg.className = 'meta err';
    return;
  }
  // 保存到安全存储，当前页面继续使用新令牌并同步 401 登录页缓存键
  safeStorageSet('consoleToken', r.token);
  safeStorageSet('qq_bridge_console_token', r.token);
  input.value = r.token;
  msg.textContent = r.generated ? '已生成随机令牌，当前页面已自动使用。可点击显示后复制。' : '已保存新令牌';
  msg.className = 'meta ok';
  if (typeof reconnectLiveStreamNow === 'function') reconnectLiveStreamNow();
}
document.getElementById('consoleTokenSave').addEventListener('click', () => changeConsoleToken(false));
document.getElementById('consoleTokenRandom').addEventListener('click', () => changeConsoleToken(true));

function renderRemoteTaskStatus(cfg, st) {
  const badge = document.getElementById('rtStatusBadge');
  const bodyWrap = document.getElementById('rtConfigBody');
  const listEl = document.getElementById('rtTaskList');
  const prewarmBtn = document.getElementById('rtPrewarmBtn');
  if (!badge || !listEl) return;

  const enabled = cfg?.enabled === true;
  if (bodyWrap) bodyWrap.style.opacity = enabled ? '1' : '0.62';
  if (prewarmBtn) prewarmBtn.disabled = !enabled;

  const readyModels = Array.isArray(st?.standbyModelsReady) ? st.standbyModelsReady : [];
  const tasks = Array.isArray(st?.tasks) ? st.tasks : [];
  const pendingDecs = Array.isArray(st?.pendingDecisions) ? st.pendingDecisions : [];
  const runningCnt = tasks.filter((t) => t && t.status === 'running').length;

  if (!enabled) {
    badge.textContent = '物理已断电 · MCP 已卸载';
    badge.className = 'pill b';
  } else if (runningCnt > 0) {
    badge.textContent = `运行中 ${runningCnt} · 待拍板 ${pendingDecs.length}`;
    badge.className = 'pill g';
  } else {
    badge.textContent = readyModels.length > 0
      ? `已开启 · 预热池就绪 (${readyModels.join(',')})`
      : `已开启 · 默认 ${cfg?.model || 'pro'}`;
    badge.className = 'pill g';
  }

  if (!enabled && tasks.length === 0) {
    listEl.textContent = '当前处于物理关闭状态（入站 /agy · #agy 不拦截，备用池 0 占用，qq_remote_task 工具已从 MCP 卸载）。';
    return;
  }
  if (tasks.length === 0) {
    listEl.textContent = `暂无近期远程任务记录。主人在 QQ 发「/agy 任务」${cfg?.allowWechat ? '或在微信发「#agy 任务」' : ''}即可派单。`;
    return;
  }

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const rowsHtml = tasks.slice(0, 8).map((t) => {
    const taintHtml = t.tainted
      ? `<span class="pill y" style="font-size:11px;padding:1px 6px" title="${esc((t.taintReasons || []).join(', '))}">污染保护 (${esc((t.taintReasons || []).slice(0, 2).join(','))})</span>`
      : '<span class="meta">纯净私聊</span>';
    const stPill = t.status === 'running'
      ? '<span class="pill b" style="font-size:11px;padding:1px 6px">执行中</span>'
      : (t.status === 'completed'
        ? '<span class="pill g" style="font-size:11px;padding:1px 6px">已完成</span>'
        : (t.status === 'cancelled'
          ? '<span class="pill" style="font-size:11px;padding:1px 6px">已中止</span>'
          : '<span class="pill r" style="font-size:11px;padding:1px 6px">失败</span>'));
    const stopBtn = t.status === 'running'
      ? ` <button type="button" class="small is-subtle-danger" data-rt-cancel="${esc(t.taskId)}" style="padding:1px 7px;font-size:11.5px">中止</button>`
      : '';
    return `<div class="rt-task-row">`
      + `<span style="display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap"><b>${esc(t.taskId)}</b> <span class="meta">[${esc(t.model)}]</span> <code>${esc(t.originKey)}</code> ${stPill} ${taintHtml}</span>`
      + `<span>预热:${esc(t.standbySource || '—')}${stopBtn}</span>`
      + `</div>`;
  }).join('');
  listEl.innerHTML = rowsHtml;

  listEl.querySelectorAll('[data-rt-cancel]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const tid = btn.getAttribute('data-rt-cancel');
      if (!tid) return;
      btn.disabled = true;
      const r = await api('/api/remote-task/cancel', 'POST', { taskId: tid });
      const msg = document.getElementById('rtSaveMsg');
      if (msg) {
        msg.textContent = r.ok ? `已中止 ${tid}` : (r.error || '中止失败');
        msg.className = r.ok ? 'meta ok' : 'meta err';
      }
      void loadRemoteTaskPanel({ fillForm: false });
    });
  });
}

async function loadRemoteTaskPanel({ fillForm = true } = {}) {
  const enabledEl = document.getElementById('rtEnabled');
  if (!enabledEl) return;
  try {
    const r = await api('/api/remote-task/config');
    if (!r || !r.ok) return;
    const cfg = r.config || {};
    if (fillForm) {
      enabledEl.checked = cfg.enabled === true;
      const modelEl = document.getElementById('rtModel');
      if (modelEl) modelEl.value = ['pro', 'flash', 'flash_lite'].includes(cfg.model) ? cfg.model : 'pro';
      const extraEl = document.getElementById('rtExtraAllowedIds');
      if (extraEl) extraEl.value = cfg.extraAllowedIds || '';
      const ackEl = document.getElementById('rtAckText');
      if (ackEl) ackEl.value = cfg.ackText || '';
      const wxEl = document.getElementById('rtAllowWechat');
      if (wxEl) wxEl.checked = cfg.allowWechat === true;
      const streamEl = document.getElementById('rtStreamFirstBubble');
      if (streamEl) streamEl.checked = cfg.streamFirstBubble !== false;
      const prewarmEl = document.getElementById('rtBootPrewarm');
      if (prewarmEl) prewarmEl.checked = cfg.bootPrewarm !== false;
    }
    renderRemoteTaskStatus(cfg, r.status || {});
  } catch {}
}
window.loadRemoteTaskPanel = loadRemoteTaskPanel;

async function saveRemoteTaskConfig({ fromToggle = false } = {}) {
  const enabledEl = document.getElementById('rtEnabled');
  if (!enabledEl) return;
  const msg = document.getElementById('rtSaveMsg');
  if (msg) {
    msg.textContent = fromToggle
      ? (enabledEl.checked ? '正在开启并热挂载 MCP…' : '正在物理断电并卸载 MCP…')
      : '保存中…';
    msg.className = 'meta';
  }
  const payload = {
    enabled: enabledEl.checked,
    model: document.getElementById('rtModel')?.value || 'pro',
    extraAllowedIds: (document.getElementById('rtExtraAllowedIds')?.value || '').trim(),
    ackText: (document.getElementById('rtAckText')?.value || '').trim(),
    allowWechat: document.getElementById('rtAllowWechat')?.checked === true,
    streamFirstBubble: document.getElementById('rtStreamFirstBubble')?.checked !== false,
    bootPrewarm: document.getElementById('rtBootPrewarm')?.checked !== false,
  };
  const r = await api('/api/remote-task/config', 'POST', payload);
  if (msg) {
    if (r.ok) {
      msg.textContent = r.config?.enabled
        ? `✅ 已开启远程派活${r.mcpRefreshed ? '（客户端 MCP 已热挂载）' : ''}`
        : `✅ 已物理关闭并断电清理${r.mcpRefreshed ? '（客户端 MCP 已热卸载）' : ''}`;
      msg.className = 'meta ok';
    } else {
      msg.textContent = '❌ ' + (r.error || '保存失败');
      msg.className = 'meta err';
    }
  }
  if (r.ok) {
    renderRemoteTaskStatus(r.config, r.status || {});
  }
}

document.getElementById('rtEnabled')?.addEventListener('change', () => {
  void saveRemoteTaskConfig({ fromToggle: true });
});
document.getElementById('rtSaveBtn')?.addEventListener('click', () => {
  void saveRemoteTaskConfig({ fromToggle: false });
});
document.getElementById('rtRefreshBtn')?.addEventListener('click', () => {
  void loadRemoteTaskPanel({ fillForm: false });
});
document.getElementById('rtPrewarmBtn')?.addEventListener('click', async () => {
  const msg = document.getElementById('rtSaveMsg');
  if (msg) { msg.textContent = '正在预热备用任务会话…'; msg.className = 'meta'; }
  const model = document.getElementById('rtModel')?.value || 'pro';
  const r = await api('/api/remote-task/prewarm', 'POST', { model });
  if (msg) {
    msg.textContent = r.ok ? `🔥 预热就绪 (${r.cascadeId?.slice(0, 12) || model})` : ('⚠️ ' + (r.error || '未检测到运行中的桌面客户端 LS'));
    msg.className = r.ok ? 'meta ok' : 'meta err';
  }
  void loadRemoteTaskPanel({ fillForm: false });
});

let __jrCachedItems = [];
let __jrCachedConfig = null;

function formatJrTime(ms) {
  const n = Number(ms) || 0;
  if (!n) return '—';
  try {
    return new Date(n).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  } catch {
    return '—';
  }
}

function renderJoinRequestsBadge(cfg, counts = {}) {
  const badge = document.getElementById('jrStatusBadge');
  const bodyWrap = document.getElementById('jrConfigBody');
  const syncBtn = document.getElementById('jrSyncBtn');
  if (!badge) return;
  const enabled = cfg?.enabled === true;
  if (bodyWrap) bodyWrap.style.opacity = enabled ? '1' : '0.64';
  if (syncBtn) syncBtn.disabled = !enabled;
  const pendingCnt = Number(counts?.pending) || 0;
  if (!enabled) {
    badge.textContent = '物理已断电 · 0 拦截';
    badge.className = 'pill b';
  } else if (pendingCnt > 0) {
    badge.textContent = `待审批 ${pendingCnt} 条`;
    badge.className = 'pill r';
  } else {
    badge.textContent = `监听就绪 · 已处理 ${(Number(counts?.approved) || 0) + (Number(counts?.rejected) || 0)}`;
    badge.className = 'pill g';
  }
}

function renderJoinRequestsTable(items = [], enabled = false) {
  const box = document.getElementById('jrListContainer');
  if (!box) return;
  __jrCachedItems = Array.isArray(items) ? items : [];
  if (!enabled && __jrCachedItems.length === 0) {
    box.textContent = '当前处于物理关闭状态（OneBot request 事件零拦截，无后台轮询开销）。';
    return;
  }
  if (__jrCachedItems.length === 0) {
    box.textContent = '当前筛选条件下暂无入群 / 邀群 / 好友验证申请。';
    return;
  }
  const kindMap = {
    group_add: ['加群', 'pill b'],
    group_invite: ['邀群', 'pill'],
    friend_add: ['好友', 'pill g'],
  };
  const statusMap = {
    pending: ['待审批', 'pill b'],
    processing: ['处理中', 'pill'],
    approved: ['已同意', 'pill g'],
    rejected: ['已拒绝', 'pill r'],
    failed: ['失败可重试', 'pill r'],
    expired: ['已失效', 'pill'],
  };
  const srcLabel = {
    auto_rule: '规则自动',
    console: '控制台',
    console_batch: '控制台批量',
    owner_cmd: '私聊指令',
    external: '手机端收敛',
    sync: '离线同步',
  };
  const rowsHtml = __jrCachedItems.map((it) => {
    const [kText, kCls] = kindMap[it.reqKind] || [it.reqKind, 'pill'];
    const [sText, sCls] = statusMap[it.status] || [it.status, 'pill'];
    const targetLabel = it.reqKind === 'friend_add'
      ? '添加机器人为好友'
      : `${it.groupName ? `${esc(it.groupName)} ` : ''}(${esc(it.groupId || '—')})`;
    const qqLvl = it.qqLevel ?? it.userLevel;
    const lvlBadge = Number(qqLvl) > 0 ? ` <span class="meta">Lv.${Number(qqLvl)}</span>` : '';
    const invId = it.invitorId || it.inviterId || '';
    const inviterLine = invId ? `<div class="meta">邀请人: <code>${esc(invId)}</code></div>` : '';
    const detailNote = it.rejectReason || it.friendRemark || it.errorMsg || '';
    const decInfo = (it.decisionSource || detailNote)
      ? `<div class="meta">${esc(srcLabel[it.decisionSource] || it.decisionSource || '')}${detailNote ? `${it.decisionSource ? ' · ' : ''}${esc(detailNote)}` : ''}</div>`
      : '';
    const actBtns = (it.status === 'pending' || it.status === 'failed')
      ? `<div class="row" style="gap:5px;flex-wrap:nowrap">`
        + `<button type="button" class="small primary" data-jr-approve="${Number(it.id)}" ${enabled ? '' : 'disabled'}>同意</button>`
        + `<button type="button" class="small is-subtle-danger" data-jr-reject="${Number(it.id)}" ${enabled ? '' : 'disabled'}>拒绝</button>`
        + `</div>`
      : '<span class="meta">—</span>';
    return `<tr>`
      + `<td style="white-space:nowrap"><b>#${esc(it.shortCode || `J${it.id}`)}</b><div class="meta">${esc(formatJrTime(it.createdAt))}</div></td>`
      + `<td style="white-space:nowrap"><span class="${kCls}">${esc(kText)}</span></td>`
      + `<td><b>${esc(it.userName || it.nickname || it.userId)}</b>${lvlBadge}<div class="meta"><code>${esc(it.userId)}</code></div>${inviterLine}</td>`
      + `<td>${targetLabel}</td>`
      + `<td style="max-width:280px;white-space:pre-wrap;word-break:break-word">${it.comment ? esc(it.comment) : '<span class="meta">（无验证留言）</span>'}</td>`
      + `<td style="white-space:nowrap"><span class="${sCls}">${esc(sText)}</span>${decInfo}</td>`
      + `<td style="white-space:nowrap">${actBtns}</td>`
      + `</tr>`;
  }).join('');

  box.innerHTML = `<table class="table"><thead><tr><th>编号 / 时间</th><th>类型</th><th>申请人</th><th>目标群 / 好友</th><th>验证留言（纯文本隔离）</th><th>状态</th><th>操作</th></tr></thead><tbody>${rowsHtml}</tbody></table>`;

  box.querySelectorAll('[data-jr-approve]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = Number(btn.getAttribute('data-jr-approve'));
      if (!id) return;
      btn.disabled = true;
      const r = await api('/api/join-requests/decide', 'POST', { id, approve: true });
      const msg = document.getElementById('jrSaveMsg');
      if (msg) {
        msg.textContent = r.ok ? `✅ 已同意 #J${id}` : ('⚠️ ' + (r.error || '操作失败'));
        msg.className = r.ok ? 'meta ok' : 'meta err';
      }
      void loadJoinRequestsList();
    });
  });

  box.querySelectorAll('[data-jr-reject]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = Number(btn.getAttribute('data-jr-reject'));
      if (!id) return;
      const defReason = document.getElementById('jrDefaultRejectReason')?.value?.trim() || '';
      btn.disabled = true;
      const r = await api('/api/join-requests/decide', 'POST', { id, approve: false, reason: defReason });
      const msg = document.getElementById('jrSaveMsg');
      if (msg) {
        msg.textContent = r.ok ? `❌ 已拒绝 #J${id}` : ('⚠️ ' + (r.error || '操作失败'));
        msg.className = r.ok ? 'meta ok' : 'meta err';
      }
      void loadJoinRequestsList();
    });
  });
}

async function loadJoinRequestsList() {
  if (!document.getElementById('jrListContainer')) return;
  try {
    const qs = new URLSearchParams({ limit: '50' });
    const st = document.getElementById('jrFilterStatus')?.value ?? 'pending';
    const kd = document.getElementById('jrFilterKind')?.value ?? '';
    const q = document.getElementById('jrFilterSearch')?.value?.trim() ?? '';
    if (st) qs.set('status', st);
    if (kd) qs.set('reqKind', kd);
    if (q) qs.set('q', q);
    const r = await api('/api/join-requests/list?' + qs.toString());
    if (!r || !r.ok) return;
    renderJoinRequestsBadge(__jrCachedConfig || { enabled: r.enabled }, r.counts || {});
    renderJoinRequestsTable(r.items || [], Boolean(r.enabled));
  } catch {}
}

async function loadJoinRequestsPanel({ fillForm = true } = {}) {
  const enabledEl = document.getElementById('jrEnabled');
  if (!enabledEl) return;
  try {
    const r = await api('/api/join-requests/config');
    if (r && r.ok) {
      const cfg = r.config || {};
      __jrCachedConfig = cfg;
      if (fillForm) {
        enabledEl.checked = cfg.enabled === true;
        const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
        setVal('jrGroupMode', cfg.groupMode || 'manual');
        setVal('jrInviteMode', cfg.inviteMode || 'manual');
        setVal('jrFriendMode', cfg.friendMode || 'manual');
        setVal('jrMinQqLevel', String(cfg.minQqLevel ?? 0));
        setVal('jrApproveKeywords', Array.isArray(cfg.approveKeywords) ? cfg.approveKeywords.join(', ') : '');
        setVal('jrRejectKeywords', Array.isArray(cfg.rejectKeywords) ? cfg.rejectKeywords.join(', ') : '');
        setVal('jrDefaultRejectReason', cfg.defaultRejectReason || '');
        setVal('jrFriendRemarkTemplate', cfg.friendRemarkTemplate || '');
        const notifyEl = document.getElementById('jrNotifyOwner');
        if (notifyEl) notifyEl.checked = cfg.notifyOwnerDm !== false;
        const syncEl = document.getElementById('jrSyncOnConnect');
        if (syncEl) syncEl.checked = cfg.syncOnConnect !== false;
      }
      renderJoinRequestsBadge(cfg, r.counts || {});
    }
    await loadJoinRequestsList();
  } catch {}
}
window.loadJoinRequestsPanel = loadJoinRequestsPanel;

async function saveJoinRequestsConfig({ fromToggle = false } = {}) {
  const enabledEl = document.getElementById('jrEnabled');
  if (!enabledEl) return;
  const msg = document.getElementById('jrSaveMsg');
  if (msg) {
    msg.textContent = fromToggle ? (enabledEl.checked ? '正在开启审批监控…' : '正在物理关闭审批监控…') : '保存中…';
    msg.className = 'meta';
  }
  const splitKw = (id) => (document.getElementById(id)?.value || '')
    .split(/[,，\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const payload = {
    enabled: enabledEl.checked,
    groupMode: document.getElementById('jrGroupMode')?.value || 'manual',
    inviteMode: document.getElementById('jrInviteMode')?.value || 'manual',
    friendMode: document.getElementById('jrFriendMode')?.value || 'manual',
    minQqLevel: Math.max(0, Number(document.getElementById('jrMinQqLevel')?.value) || 0),
    approveKeywords: splitKw('jrApproveKeywords'),
    rejectKeywords: splitKw('jrRejectKeywords'),
    defaultRejectReason: (document.getElementById('jrDefaultRejectReason')?.value || '').trim(),
    friendRemarkTemplate: (document.getElementById('jrFriendRemarkTemplate')?.value || '').trim(),
    notifyOwnerDm: document.getElementById('jrNotifyOwner')?.checked !== false,
    syncOnConnect: document.getElementById('jrSyncOnConnect')?.checked !== false,
  };
  const r = await api('/api/join-requests/config', 'POST', payload);
  if (msg) {
    msg.textContent = r.ok
      ? (r.config?.enabled ? '✅ 已开启入群与好友审批监控' : '✅ 已物理关闭入群与好友审批监控')
      : ('❌ ' + (r.error || '保存失败'));
    msg.className = r.ok ? 'meta ok' : 'meta err';
  }
  if (r.ok) {
    __jrCachedConfig = r.config;
    renderJoinRequestsBadge(r.config, r.counts || {});
    void loadJoinRequestsList();
  }
}

document.getElementById('jrEnabled')?.addEventListener('change', () => {
  void saveJoinRequestsConfig({ fromToggle: true });
});
document.getElementById('jrSaveBtn')?.addEventListener('click', () => {
  void saveJoinRequestsConfig({ fromToggle: false });
});
document.getElementById('jrRefreshBtn')?.addEventListener('click', () => {
  void loadJoinRequestsList();
});
document.getElementById('jrSyncBtn')?.addEventListener('click', async () => {
  const msg = document.getElementById('jrSaveMsg');
  if (msg) { msg.textContent = '正在向 OneBot 拉取离线系统申请…'; msg.className = 'meta'; }
  const r = await api('/api/join-requests/sync', 'POST', {});
  if (msg) {
    msg.textContent = r.ok
      ? `🔄 对账完成：拉取 ${r.pulled ?? 0} 条，新增入库 ${r.added ?? 0} 条`
      : ('⚠️ ' + (r.error || '同步失败'));
    msg.className = r.ok ? 'meta ok' : 'meta err';
  }
  void loadJoinRequestsList();
});
document.getElementById('jrFilterStatus')?.addEventListener('change', () => void loadJoinRequestsList());
document.getElementById('jrFilterKind')?.addEventListener('change', () => void loadJoinRequestsList());
document.getElementById('jrFilterSearch')?.addEventListener('input', () => void loadJoinRequestsList());
document.getElementById('jrBatchApproveBtn')?.addEventListener('click', async () => {
  const pendingIds = __jrCachedItems.filter((it) => it.status === 'pending').map((it) => it.id);
  if (!pendingIds.length) { uiAlert('当前列表中没有待审批的申请'); return; }
  if (!(await uiConfirm(`确定批量同意当前列表中的 ${pendingIds.length} 条待审申请吗？`))) return;
  const r = await api('/api/join-requests/batch', 'POST', { ids: pendingIds, approve: true });
  const msg = document.getElementById('jrSaveMsg');
  if (msg) {
    msg.textContent = r.ok ? `✅ 批量同意完成：成功 ${r.succeeded}/${r.total}` : ('❌ ' + (r.error || '批量操作失败'));
    msg.className = r.ok ? 'meta ok' : 'meta err';
  }
  void loadJoinRequestsList();
});
document.getElementById('jrBatchRejectBtn')?.addEventListener('click', async () => {
  const pendingIds = __jrCachedItems.filter((it) => it.status === 'pending').map((it) => it.id);
  if (!pendingIds.length) { uiAlert('当前列表中没有待审批的申请'); return; }
  if (!(await uiConfirm(`确定批量拒绝当前列表中的 ${pendingIds.length} 条待审申请吗？`))) return;
  const defReason = document.getElementById('jrDefaultRejectReason')?.value?.trim() || '';
  const r = await api('/api/join-requests/batch', 'POST', { ids: pendingIds, approve: false, reason: defReason });
  const msg = document.getElementById('jrSaveMsg');
  if (msg) {
    msg.textContent = r.ok ? `❌ 批量拒绝完成：成功 ${r.succeeded}/${r.total}` : ('❌ ' + (r.error || '批量操作失败'));
    msg.className = r.ok ? 'meta ok' : 'meta err';
  }
  void loadJoinRequestsList();
});
document.getElementById('jrClearHandledBtn')?.addEventListener('click', async () => {
  const r = await api('/api/join-requests/clear', 'POST', { beforeDays: 0 });
  const msg = document.getElementById('jrSaveMsg');
  if (msg && r.ok) {
    msg.textContent = `🧹 已清理 ${r.deleted ?? 0} 条已处理历史记录`;
    msg.className = 'meta ok';
  }
  void loadJoinRequestsList();
});

// Presentation layer: keep every existing control mounted so drafts and API contracts survive navigation.
const consolePages = {
  onboarding: ['机器人接入', '三步接入 OneBot，在反重力里开始养猫。', '配置 OneBot v11 连接方式与推理引擎。'],
  bilibili: ['B站接入', '扫码连上哔哩哔哩，陪你一起看片聊天。', '扫码绑定 B 站账号，开启视频读取与私信评论。'],
  douyin: ['刷抖音', '在专用浏览器里自己刷抖音、看画面、写日报。', '打开专用浏览器自主浏览，并生成兴趣与日报。'],
  ncm: ['网易云接入', '独立小号扫码一起听歌，高潮试听按 Song ID 零重耗缓存。', '扫码绑定网易云小号，同步一起听房间、滚动歌词与听感卡片。'],
  overview: ['运行总览', '让每一次连接，都自然发生。', '实时查看 OneBot 网关、推理引擎与会话状态。'],
  live: ['实时围观', '所思所行，尽收眼底。', '实时查看模型思考流、工具调用，支持随时插话。'],
  sessions: ['群聊与白名单', '一处管理允许发言的群/好友与实时对话上下文。', '管理允许发言的群和好友，查看上下文水位。'],
  persona: ['猫猫形象', '赋予伙伴独特灵魂与声音。', '配置猫猫的角色设定、语音声线、表情包颜文字，日常心情作息及各群说话画风。'],
  memory: ['长期记忆', '记住每一份默契，也守住边界。', '查看群友画像、事实偏好记录与离线睡眠整理。'],
  'social-v2': ['发言模式', '自主参与，恰到好处。', '一键切换聊天节奏预设，按需开关触发与工具。'],
  'social-v1': ['一代仿真', '为自然对话，设定合适的节奏。', '调整一代仿真参与概率、周期与分条发送。'],
  slang: ['黑话词库', '读懂群聊里的，言外之意。', '审核与维护群聊黑话，控制候选词自动学习。'],
  usage: ['令牌与花费', '每一次思考，都算得清楚。', '按会话与单轮统计 Token 消耗及估算花费。'],
  access: ['访问与安全', '明确边界，安心连接。', '管理允许对话范围、管理员 QQ 与访问令牌。'],
  operations: ['调试与运维', '让桥接，始终井然有序。', '发送测试消息、管理扩展插件与桥接维护。'],
  market: ['插件商店', '按需扩展，即装即用。', '浏览并一键安装热插拔扩展插件，管理插件胶囊与索引源。'],
  reference: ['工具参考', '每一种能力，都清晰可见。', '查看提供给猫猫的全部内置工具与用途说明。']
};
