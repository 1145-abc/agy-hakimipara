// ── 跨端共享记忆账本、上下文定量守卫、扩展状态表、分片图片拉取与 AGY 自拍画室控制器 (public/views/studio-and-shared-ops.js) ──
// ── 跨端共享记忆账本控制器 ────────────────────────────────────────────────
function fillSharedMemoryForm(cfg) {
  if (!cfg || typeof cfg !== 'object') return;
  document.getElementById('smEnabled').checked = cfg.enabled !== false;
  document.getElementById('smInjectOwner').checked = cfg.injectOwnerPrivate !== false;
  document.getElementById('smInjectGroup').checked = cfg.injectGroupPublic !== false;
  document.getElementById('smAllowCatWrite').checked = cfg.allowCatWritePublic !== false;
  document.getElementById('smInjectMax').value = String(cfg.promptInjectMax ?? 12);
  smFormInitialized = true;
}

async function refreshSharedMemory({ fillForm = false } = {}) {
  const box = document.getElementById('smEntryList');
  if (!box) return;
  const reqFilter = smCurrentFilter;
  const seq = ++smListReqSeq;
  try {
    const q = new URLSearchParams();
    if (reqFilter === 'owner' || reqFilter === 'public') q.set('visibility', reqFilter);
    else if (reqFilter === 'group_fun') q.set('category', 'group_fun');
    q.set('limit', '100');
    const r = await api('/api/shared-memory/admin/list?' + q.toString());
    if (seq !== smListReqSeq || reqFilter !== smCurrentFilter) return;
    if (!r || !r.ok) {
      box.innerHTML = `<span class="meta err">读取失败：${esc(r?.error || '未知错误')}</span>`;
      return;
    }
    if (fillForm && r.config) fillSharedMemoryForm(r.config);
    const items = Array.isArray(r.items) ? r.items : [];
    if (!items.length) {
      box.innerHTML = '<div class="empty-state"><strong>暂无匹配的跨端共享记忆</strong><p>你可以在上方手动添加，或直接在桌面客户端对 AI 说「帮我记进哈基米共享记忆：…」。</p></div>';
      return;
    }
    const catMap = {
      preference: '❤️ 偏好约定',
      event: '📅 近期动态',
      note: '📌 备忘笔记',
      group_fun: '🐾 群聊见闻',
    };
    const frag = typeof document.createDocumentFragment === 'function' ? document.createDocumentFragment() : box;
    if (frag === box) box.replaceChildren();
    for (const it of items) {
      const row = document.createElement('div');
      row.className = 'sm-entry-item' + (it.pinned ? ' is-pinned' : '');
      const left = document.createElement('div');
      left.style.flex = '1';
      left.style.minWidth = '220px';

      const badges = document.createElement('div');
      badges.style.display = 'flex';
      badges.style.gap = '6px';
      badges.style.flexWrap = 'wrap';
      badges.style.alignItems = 'center';
      badges.style.marginBottom = '4px';

      const visPill = document.createElement('span');
      visPill.className = 'pill ' + (it.visibility === 'owner' ? 'r' : 'g');
      visPill.textContent = it.visibility === 'owner' ? '🔒 主人私密' : '🌐 公开日常';
      badges.appendChild(visPill);

      const catPill = document.createElement('span');
      catPill.className = 'pill b';
      catPill.textContent = catMap[it.category] || '📌 记忆';
      badges.appendChild(catPill);

      if (it.pinned) {
        const pinPill = document.createElement('span');
        pinPill.className = 'pill y';
        pinPill.textContent = '📌 置顶常驻';
        badges.appendChild(pinPill);
      }

      const srcMeta = document.createElement('span');
      srcMeta.className = 'meta';
      const timeStr = it.updatedAt ? new Date(it.updatedAt).toLocaleString('zh-CN', { hour12: false }) : '';
      srcMeta.textContent = `来源: ${it.source || 'desktop'}${timeStr ? ' · ' + timeStr : ''}`;
      badges.appendChild(srcMeta);

      const contentDiv = document.createElement('div');
      contentDiv.textContent = it.content;
      left.append(badges, contentDiv);

      const actions = document.createElement('div');
      actions.className = 'row';
      actions.style.gap = '6px';

      const pinBtn = document.createElement('button');
      pinBtn.type = 'button';
      pinBtn.className = 'small';
      pinBtn.textContent = it.pinned ? '取消置顶' : '置顶';
      pinBtn.addEventListener('click', async () => {
        await api('/api/shared-memory/admin/update', 'POST', { id: it.id, pinned: !it.pinned });
        await refreshSharedMemory();
      });

      const visBtn = document.createElement('button');
      visBtn.type = 'button';
      visBtn.className = 'small';
      visBtn.textContent = it.visibility === 'owner' ? '转为公开' : '设为主人私密';
      visBtn.addEventListener('click', async () => {
        const nextV = it.visibility === 'owner' ? 'public' : 'owner';
        const resUp = await api('/api/shared-memory/admin/update', 'POST', { id: it.id, visibility: nextV });
        if (!resUp.ok) showConsoleToast('❌ ' + (resUp.error || '修改失败'));
        await refreshSharedMemory();
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'small is-subtle-danger';
      delBtn.textContent = '删除';
      delBtn.addEventListener('click', async () => {
        await api('/api/shared-memory/admin/delete', 'POST', { id: it.id });
        await refreshSharedMemory();
      });

      actions.append(pinBtn, visBtn, delBtn);
      row.append(left, actions);
      frag.appendChild(row);
    }
    if (frag !== box) {
      withPreservedScroll(box, () => {
        box.replaceChildren(frag);
      });
    }
  } catch (err) {
    if (seq !== smListReqSeq || reqFilter !== smCurrentFilter) return;
    box.innerHTML = `<span class="meta err">加载失败：${esc(err?.message ?? err)}</span>`;
  }
}

document.getElementById('smSaveCfgBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  const msgEl = document.getElementById('smCfgMsg');
  msgEl.textContent = '保存中…';
  msgEl.className = 'meta';
  try {
    const payload = {
      enabled: document.getElementById('smEnabled').checked,
      injectOwnerPrivate: document.getElementById('smInjectOwner').checked,
      injectGroupPublic: document.getElementById('smInjectGroup').checked,
      allowCatWritePublic: document.getElementById('smAllowCatWrite').checked,
      promptInjectMax: Number(document.getElementById('smInjectMax').value ?? 12),
    };
    const r = await api('/api/shared-memory/admin/config', 'POST', { config: payload });
    if (r.ok) {
      fillSharedMemoryForm(r.config);
      msgEl.textContent = '✅ 已保存并立即生效';
      msgEl.className = 'meta ok';
      showConsoleToast('已保存跨端共享记忆设置');
    } else {
      msgEl.textContent = '❌ ' + (r.error || '保存失败');
      msgEl.className = 'meta err';
    }
  } finally {
    this.disabled = false;
  }
});

document.getElementById('smAddBtn')?.addEventListener('click', async function () {
  const inputEl = document.getElementById('smNewContent');
  const content = inputEl.value.trim();
  if (!content) {
    showConsoleToast('请先输入要记住的内容');
    return;
  }
  this.disabled = true;
  try {
    const r = await api('/api/shared-memory/admin/upsert', 'POST', {
      content,
      visibility: document.getElementById('smNewVis').value,
      category: document.getElementById('smNewCat').value,
      pinned: document.getElementById('smNewPinned').checked,
      source: 'console',
    });
    if (r.ok) {
      inputEl.value = '';
      document.getElementById('smNewPinned').checked = false;
      showConsoleToast(r.downgradedToOwner
        ? '⚠️ 检测到敏感路径/凭据特征，已自动保护性存入「🔒主人私密」层'
        : '✅ 已写入跨端共享记忆');
      await refreshSharedMemory();
    } else {
      showConsoleToast('❌ ' + (r.error || '写入失败'));
    }
  } finally {
    this.disabled = false;
  }
});

document.getElementById('smNewContent')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.isComposing) {
    e.preventDefault();
    document.getElementById('smAddBtn')?.click();
  }
});

document.querySelectorAll('#smFilterTabs [data-sm-filter]').forEach((btn) => {
  btn.addEventListener('click', () => {
    smCurrentFilter = btn.dataset.smFilter || 'all';
    document.querySelectorAll('#smFilterTabs [data-sm-filter]').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
    void refreshSharedMemory();
  });
});

document.getElementById('smRefreshBtn')?.addEventListener('click', () => void refreshSharedMemory({ fillForm: false }));
document.getElementById('smClearBtn')?.addEventListener('click', async () => {
  const visLabel = smCurrentFilter === 'owner'
    ? '主人私密'
    : smCurrentFilter === 'public'
      ? '公开日常'
      : smCurrentFilter === 'group_fun'
        ? '群聊见闻'
        : '全部';
  if (!(await uiConfirm(`确定要清空「${visLabel}」跨端共享记忆吗？`))) return;
  const payload = smCurrentFilter === 'group_fun'
    ? { visibility: 'all', category: 'group_fun' }
    : { visibility: (smCurrentFilter === 'owner' || smCurrentFilter === 'public') ? smCurrentFilter : 'all', category: 'all' };
  const r = await api('/api/shared-memory/admin/clear', 'POST', payload);
  if (r.ok) {
    showConsoleToast(`已清空 ${r.removedCount || 0} 条共享记忆`);
    await refreshSharedMemory();
  }
});

let __cgAutoSaveTimer = null;
async function saveContextGuardFromUi({ silentToast = false } = {}) {
  const saveBtn = document.getElementById('cgSaveBtn');
  if (saveBtn) saveBtn.disabled = true;
  const msgEl = document.getElementById('cgStatusMsg');
  if (msgEl) {
    msgEl.textContent = silentToast ? '自动保存中…' : '保存中…';
    msgEl.className = 'meta';
  }
  try {
    const rawIdle = String(document.getElementById('cgIdleMinutes')?.value ?? '').trim();
    const rawCarry = String(document.getElementById('cgCarryover')?.value ?? '').trim();
    const rawPrivCarry = String(document.getElementById('cgPrivCarryover')?.value ?? '').trim();
    const payload = {
      enabled: Boolean(document.getElementById('cgEnabled')?.checked),
      qqGroupsOnly: Boolean(document.getElementById('cgQQGroupsOnly')?.checked),
      warmGroupGrace: Boolean(document.getElementById('cgWarmGroup')?.checked),
      coldGroupRotation: Boolean(document.getElementById('cgColdGroup')?.checked),
      maxContextTokens: Number(document.getElementById('cgMaxTokens')?.value) || 80000,
      maxTurnsPerConv: Number(document.getElementById('cgMaxTurns')?.value) || 25,
      idleResetMinutes: rawIdle === '' ? 30 : Number(rawIdle),
      carryoverMessages: rawCarry === '' ? 14 : Number(rawCarry),
      privateOverride: {
        enabled: Boolean(document.getElementById('cgPrivateEnabled')?.checked),
        maxContextTokens: Number(document.getElementById('cgPrivMaxTokens')?.value) || 120000,
        maxTurnsPerConv: Number(document.getElementById('cgPrivMaxTurns')?.value) || 35,
        carryoverMessages: rawPrivCarry === '' ? 16 : Number(rawPrivCarry),
        compressMode: document.getElementById('cgPrivCompressMode')?.value || 'auto',
      },
    };
    const r = await api('/api/context-guard', 'POST', { contextGuard: payload });
    if (r && r.ok && r.contextGuard) {
      fillContextGuardForm(r.contextGuard);
      if (msgEl) {
        msgEl.textContent = `✅ 已自动保存并生效（上限 ${fmtCtxTokens(r.contextGuard.maxContextTokens)} / ${r.contextGuard.maxTurnsPerConv} 轮 / 空闲 ${r.contextGuard.idleResetMinutes}m 防暴击）`;
        msgEl.className = 'meta ok';
      }
      if (typeof window !== 'undefined' && window.__lgAppleMotion?.showAutoSaveWhisper) {
        window.__lgAppleMotion.showAutoSaveWhisper('section-social-v2');
      }
      if (!silentToast && typeof showConsoleToast === 'function') {
        showConsoleToast('已保存上下文定量换新护栏');
      }
      if (typeof refreshSessions === 'function') await refreshSessions();
    } else if (msgEl) {
      msgEl.textContent = '❌ ' + (r?.error || '保存失败');
      msgEl.className = 'meta err';
    }
  } catch (err) {
    if (msgEl) {
      msgEl.textContent = '❌ ' + (err?.message ?? err);
      msgEl.className = 'meta err';
    }
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
}

document.getElementById('cgSaveBtn')?.addEventListener('click', function () {
  if (__cgAutoSaveTimer) { clearTimeout(__cgAutoSaveTimer); __cgAutoSaveTimer = null; }
  void saveContextGuardFromUi({ silentToast: false });
});

document.getElementById('cgEditPanel')?.addEventListener('change', function (ev) {
  if (typeof window !== 'undefined' && (window.__cgHydratingForm || window.__v2HydratingForm)) return;
  const t = ev?.target;
  if (!t || !t.matches || !t.matches('input,select,textarea')) return;
  if (t.classList?.contains('cg-inline-num-input')) return;
  if (__cgAutoSaveTimer) clearTimeout(__cgAutoSaveTimer);
  __cgAutoSaveTimer = setTimeout(() => {
    __cgAutoSaveTimer = null;
    void saveContextGuardFromUi({ silentToast: true });
  }, 280);
});

document.getElementById('cgCompactAllBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  const msgEl = document.getElementById('cgStatusMsg');
  msgEl.textContent = '正在归档旧长上下文…';
  msgEl.className = 'meta';
  try {
    const r = await api('/api/context-guard/compact', 'POST', { all: true });
    if (r.ok) {
      const totalFreed = (r.compacted || []).reduce((acc, x) => acc + (Number(x.prevTokens) || 0), 0);
      msgEl.textContent = r.compactedCount > 0
        ? `🧹 已无损瘦身 ${r.compactedCount} 个会话，合计释放 ${fmtCtxTokens(totalFreed)} 历史上下文（记忆与角色卡完整保留）`
        : '✨ 所有会话当前均已是干净轻量状态，无需瘦身';
      msgEl.className = 'meta ok';
      showConsoleToast(msgEl.textContent);
      await refreshSessions();
    } else {
      msgEl.textContent = '❌ ' + (r.error || '执行失败');
      msgEl.className = 'meta err';
    }
  } catch (err) {
    msgEl.textContent = '❌ ' + (err?.message ?? err);
    msgEl.className = 'meta err';
  } finally {
    this.disabled = false;
  }
});

// ── 热插拔扩展插件 & 表情包批量运维面板（operations 页签 · 设置/调试统一收口至 ext:<id> 专属胶囊页）──

function renderExtensionsTable(data) {
  window.syncInstalledExtensionsData?.(data);
  const listEl = document.getElementById('extList');
  const dirEl = document.getElementById('extDirHint');
  if (dirEl && data?.stats?.extensionsDir) {
    const sbTag = data.stats.sandboxed
      ? ` · 无密钥子进程沙箱${data.stats.sandboxPid ? ` (PID ${data.stats.sandboxPid})` : '（按需唤醒）'}`
      : '';
    dirEl.textContent = `目录：${data.stats.extensionsDir}${sbTag}`;
  }
  if (!listEl) return;
  const list = Array.isArray(data?.extensions) ? data.extensions : [];
  if (!list.length) {
    listEl.innerHTML = '<div class="meta">当前未加载活动扩展；可在「插件商店」一键获取，或在数据目录 <code>extensions/</code> 放入 <code>.mjs</code> 扩展热加载。</div>';
    return;
  }
  const hiddenSet = typeof window.readHiddenPluginIds === 'function' ? window.readHiddenPluginIds() : new Set();
  let html = '<table><tr><th>扩展名 / ID</th><th>归属模块</th><th>版本</th><th>能力</th><th>状态</th><th>统计 / 错误</th><th>操作</th></tr>';
  for (const ext of list) {
    const caps = [
      ...(ext.commands || []).map((c) => `<code>${esc(c)}</code>`),
      ...(ext.hooks || []).map((h) => `<span class="pill b">${esc(h)}</span>`),
      ...(ext.actions || []).length ? [`<span class="pill">${ext.actions.length} 动作</span>`] : [],
      ...(ext.settings || []).length ? [`<span class="pill">${ext.settings.length} 配置项</span>`] : [],
      ...(ext.hasSetupGuide ? ['<span class="pill g">交互引导</span>'] : []),
    ].join(' ') || '<span class="meta">无</span>';
    const isManualHidden = hiddenSet.has(ext.id);
    const stateBadge = ext.loadFailed
      ? '<span class="pill r">加载失败</span>'
      : (ext.enabled
          ? `<span class="pill g">已启用</span>${isManualHidden ? ' <span class="pill y">已隐藏</span>' : ''}`
          : '<span class="pill y">已停用</span>');
    const sourceBadge = ext.source === 'market'
      ? '<span class="pill b">商店</span>'
      : '<span class="pill">本地</span>';
    const modBadge = `<span class="pill">${esc(ext.moduleLabel || '管理与运维')}</span>`;
    const statLine = `命中 ${Number(ext.hitCount) || 0} · 异常 ${Number(ext.errorCount) || 0}`
      + (ext.lastError ? `<div class="meta err">${esc(ext.lastError)}</div>` : '');
    const isTestPlaceholder = Boolean(ext.placeholder || String(ext.id || '').startsWith('test-'));
    const publishBtn = !isTestPlaceholder
      ? `<button type="button" class="small" data-ext-publish="${esc(ext.id)}" title="打包并提交到 GitHub MOD 仓库">提交 MOD</button>`
      : '';
    const uninstallBtn = `<button type="button" class="small is-subtle-danger" data-ext-remove="${esc(ext.id)}" data-ext-local="${ext.source === 'market' ? '0' : '1'}">卸载</button>`;
    html += '<tr>'
      + `<td><b>${esc(ext.name)}</b> <code class="u-fs-11">${esc(ext.id)}</code> ${sourceBadge}<div class="meta">${esc(ext.description || ext.fileName || '')}</div></td>`
      + `<td>${modBadge}</td>`
      + `<td>${esc(ext.version || '1.0.0')}</td>`
      + `<td>${caps}</td>`
      + `<td>${stateBadge}</td>`
      + `<td class="meta">${statLine}</td>`
      + `<td class="u-nowrap"><div class="row" style="gap:6px;flex-wrap:nowrap">`
      + `<button type="button" class="small" data-ext-open-cap="${esc(ext.id)}" title="打开专属插件胶囊页进行设置、环境引导与动作调试">设置 / 调试</button>`
      + publishBtn
      + `<button type="button" class="small" data-ext-hide="${esc(ext.id)}" data-next-hidden="${isManualHidden ? '0' : '1'}" title="${isManualHidden ? '恢复到所属模块显示' : '移入左侧已隐藏插件折叠栏'}">${isManualHidden ? '显示' : '隐藏'}</button>`
      + `<button type="button" class="small" data-ext-toggle="${esc(ext.id)}" data-ext-next="${ext.enabled ? '0' : '1'}" ${ext.loadFailed ? 'disabled' : ''}>${ext.enabled ? '停用' : '启用'}</button>`
      + uninstallBtn
      + `</div></td>`
      + '</tr>';
  }
  listEl.innerHTML = html + '</table>';

  listEl.querySelectorAll('[data-ext-open-cap]').forEach((btn) => btn.addEventListener('click', () => {
    const id = btn.dataset.extOpenCap;
    if (id && typeof setConsolePage === 'function') {
      setConsolePage(`ext:${id}`, { focus: true });
    }
  }));

  listEl.querySelectorAll('[data-ext-publish]').forEach((btn) => btn.addEventListener('click', () => {
    const id = btn.dataset.extPublish;
    if (id && typeof window.openModPublishModal === 'function') {
      void window.openModPublishModal(id);
    }
  }));

  listEl.querySelectorAll('[data-ext-hide]').forEach((btn) => btn.addEventListener('click', () => {
    window.setPluginCapsuleHidden?.(btn.dataset.extHide, btn.dataset.nextHidden === '1');
  }));

  listEl.querySelectorAll('[data-ext-toggle]').forEach((btn) => btn.addEventListener('click', async () => {
    const id = btn.dataset.extToggle;
    const enabled = btn.dataset.extNext === '1';
    btn.disabled = true;
    try {
      const r = await api('/api/extensions/toggle', 'POST', { id, enabled });
      if (r?.ok) {
        renderExtensionsTable(r);
        if (typeof window.refreshExtensionMarket === 'function') void window.refreshExtensionMarket({ force: false });
        showConsoleToast(`扩展 ${id} 已${enabled ? '启用' : '停用'}`);
      } else {
        uiAlert(r?.error || '操作失败');
      }
    } finally {
      btn.disabled = false;
    }
  }));

  listEl.querySelectorAll('[data-ext-remove]').forEach((btn) => btn.addEventListener('click', async () => {
    const id = btn.dataset.extRemove;
    const allowLocal = btn.dataset.extLocal === '1';
    if (id && typeof window.uninstallMarketExtension === 'function') {
      await window.uninstallMarketExtension(id, { allowLocal });
    }
  }));
}

async function refreshExtensionsPanel() {
  try {
    const r = await api('/api/extensions');
    if (r?.ok) renderExtensionsTable(r);
    return r;
  } catch {
    return null;
  }
}

window.openExtensionSettingsInOps = function openExtensionSettingsInOps(id) {
  const clean = String(id || '').trim();
  if (clean && typeof setConsolePage === 'function' && window.__installedExtensionsMap instanceof Map && window.__installedExtensionsMap.has(clean)) {
    setConsolePage(`ext:${clean}`, { focus: true });
    return;
  }
  if (typeof setConsolePage === 'function') {
    setConsolePage('operations', { focus: true, target: 'section-extensions' });
  }
  void refreshExtensionsPanel();
};

document.getElementById('extReloadBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  try {
    const r = await api('/api/extensions/reload', 'POST', {});
    if (r?.ok) {
      renderExtensionsTable(r);
      showConsoleToast(`已热重载扩展目录（当前 ${r.extensions?.length || 0} 个）`);
    } else {
      uiAlert('❌ ' + (r?.error || '重载失败'));
    }
  } finally {
    this.disabled = false;
  }
});

// ── 官方交流反馈群弹窗与一键复制群号 ────────────────────────────────────────
(function initFeedbackChannelModal() {
  const FEEDBACK_GROUP_ID = '1139415109';
  const overlay = document.getElementById('feedbackModalOverlay');
  const openModal = () => {
    if (!overlay) return;
    overlay.classList.add('open');
  };
  const closeModal = () => {
    if (!overlay) return;
    overlay.classList.remove('open');
  };
  const copyGroupId = async (btn) => {
    let copied = false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(FEEDBACK_GROUP_ID);
        copied = true;
      }
    } catch {}
    if (!copied) {
      try {
        const ta = document.createElement('textarea');
        ta.value = FEEDBACK_GROUP_ID;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        copied = document.execCommand('copy');
        ta.remove();
      } catch {}
    }
    if (typeof showConsoleToast === 'function') {
      showConsoleToast(copied ? `📋 已复制官方交流群号：${FEEDBACK_GROUP_ID}` : `请手动复制 QQ 群号：${FEEDBACK_GROUP_ID}`);
    }
    if (btn && copied) {
      const orig = btn.textContent;
      btn.textContent = '✅ 已复制群号';
      setTimeout(() => { btn.textContent = orig; }, 1800);
    }
  };

  document.getElementById('openFeedbackBtn')?.addEventListener('click', openModal);
  document.getElementById('openFeedbackFromCardBtn')?.addEventListener('click', openModal);
  document.getElementById('feedbackQrThumbBtn')?.addEventListener('click', openModal);
  document.getElementById('footerFeedbackBtn')?.addEventListener('click', openModal);
  document.getElementById('feedbackCloseBtn')?.addEventListener('click', closeModal);
  overlay?.addEventListener('click', (ev) => {
    if (ev.target === overlay) closeModal();
  });
  document.getElementById('copyFeedbackGroupCardBtn')?.addEventListener('click', function () {
    void copyGroupId(this);
  });
  document.getElementById('copyFeedbackGroupModalBtn')?.addEventListener('click', function () {
    void copyGroupId(this);
  });

  // 未重启旧后台进程时的浅色二维码热回退：若 /feedback-qq-qr-light.jpg 返回 404，按需懒加载 /views/feedback-qr-light.js
  let qrFallbackLoading = false;
  const applyLightQrFallback = () => {
    const uri = window.__FEEDBACK_QR_LIGHT_DATA_URI;
    if (!uri) return;
    document.querySelectorAll('img.feedback-qr-img.is-light').forEach((img) => {
      if (img.src !== uri) img.src = uri;
    });
  };
  const triggerLightQrFallback = () => {
    if (window.__FEEDBACK_QR_LIGHT_DATA_URI) {
      applyLightQrFallback();
      return;
    }
    if (qrFallbackLoading) return;
    qrFallbackLoading = true;
    const s = document.createElement('script');
    s.src = '/views/feedback-qr-light.js';
    s.onload = applyLightQrFallback;
    document.head.appendChild(s);
  };
  document.querySelectorAll('img.feedback-qr-img.is-light').forEach((img) => {
    img.addEventListener('error', triggerLightQrFallback, { once: true });
    if (img.complete && img.naturalWidth === 0) triggerLightQrFallback();
  });
})();

// ── 全量表情可视化管理面板 (Issue #9) ─────────────────────────────────────────

function buildStickerImageSrc(id) {
  const sidecarObj = typeof window !== 'undefined' ? (window.__CAT_SIDECAR__ || null) : null;
  const token = (sidecarObj && sidecarObj.consoleToken)
    || (typeof safeStorageGet === 'function' ? safeStorageGet('consoleToken') : '')
    || '';
  const q = new URLSearchParams({ id: String(id || '') });
  if (token) q.set('token', token);
  return `/api/stickers/image?${q.toString()}`;
}

const stickerImageInflightMap = new Map();
const refImageInflightMap = new Map();

async function fetchChunkedImageDataUrl(baseUrl, { concurrency = 3 } = {}) {
  const r = await api(baseUrl);
  if (!r || !r.ok) return r || { ok: false };
  if (typeof r.dataUrl === 'string' && r.dataUrl) return r;
  const total = Number(r.totalChunks) || 0;
  if (!r.chunked || total <= 0) return r;
  const parts = new Array(total);
  const sep = baseUrl.includes('?') ? '&' : '?';
  let nextIdx = 0;
  let failedErr = null;
  const workerCount = Math.min(Math.max(1, Number(concurrency) || 3), total);
  const runWorker = async () => {
    while (!failedErr) {
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= total) break;
      const cr = await api(`${baseUrl}${sep}chunk=${idx}`);
      if (!cr || !cr.ok || typeof cr.data !== 'string') {
        failedErr = new Error(cr?.error || `图片分块 #${idx} 拉取失败`);
        break;
      }
      parts[idx] = cr.data;
    }
  };
  const workers = [];
  for (let w = 0; w < workerCount; w += 1) workers.push(runWorker());
  await Promise.all(workers);
  if (failedErr) throw failedErr;
  const mime = r.mimeType || 'image/png';
  return {
    ...r,
    dataUrl: `data:${mime};base64,${parts.join('')}`,
  };
}
if (typeof window !== 'undefined') {
  window.__catFetchChunkedImageDataUrl = fetchChunkedImageDataUrl;
}

// ── AGY 生图工作室：四分类参考库、主角自设图与工作室设置 ───────────────────────

function buildRefImageSrc(id) {
  const sidecarObj = typeof window !== 'undefined' ? (window.__CAT_SIDECAR__ || null) : null;
  const token = (sidecarObj && sidecarObj.consoleToken)
    || (typeof safeStorageGet === 'function' ? safeStorageGet('consoleToken') : '')
    || '';
  const q = new URLSearchParams({ id: String(id || '') });
  if (token) q.set('token', token);
  return `/api/ref-images/image?${q.toString()}`;
}

function attachRefImageThumb(imgEl, id) {
  if (!imgEl || !id) return;
  imgEl.dataset.refId = String(id);
  const cached = refImageDataUrlCache.get(id);
  if (cached) {
    imgEl.src = cached;
    return;
  }
  const loadViaApi = () => {
    if (imgEl.dataset.fallbackTried === '1') return;
    imgEl.dataset.fallbackTried = '1';
    let task = refImageInflightMap.get(id);
    if (!task) {
      task = fetchChunkedImageDataUrl(`/api/ref-images/image?id=${encodeURIComponent(id)}&format=json`)
        .finally(() => { refImageInflightMap.delete(id); });
      refImageInflightMap.set(id, task);
    }
    void task.then((r) => {
      if (r?.ok && r.dataUrl) {
        if (refImageDataUrlCache.size >= 120) {
          const oldestKey = refImageDataUrlCache.keys().next().value;
          if (oldestKey !== undefined) refImageDataUrlCache.delete(oldestKey);
        }
        refImageDataUrlCache.set(id, r.dataUrl);
        if (imgEl.dataset.refId === String(id)) {
          imgEl.src = r.dataUrl;
        }
      }
    }).catch(() => {});
  };
  if (window.__CAT_MCP_APP__) {
    loadViaApi();
    return;
  }
  imgEl.addEventListener('error', loadViaApi, { once: true });
  imgEl.src = buildRefImageSrc(id);
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('读取文件失败'));
    reader.readAsDataURL(file);
  });
}

function syncRefCatTabUi() {
  document.querySelectorAll('#refImageCatTabs [data-ref-cat]').forEach((btn) => {
    const on = btn.dataset.refCat === refImageCurrentFilterCat;
    btn.classList.toggle('primary', on);
  });
}

function renderRefImages(items, stats = {}) {
  const grid = document.getElementById('refImageGrid');
  const statsEl = document.getElementById('refImageStats');
  const allItems = Array.isArray(items) ? items : [];
  refImageLastPayload = { items: allItems, total: stats.total ?? allItems.length, enabledCount: stats.enabledCount ?? 0 };
  const selfItem = allItems.find((x) => x.isSelf === true);
  if (statsEl) {
    const total = Number(stats.total ?? allItems.length) || 0;
    const enabledCount = Number(stats.enabledCount ?? 0) || 0;
    statsEl.textContent = `共 ${total} 张 · 已启用 ${enabledCount}${selfItem ? ` · ⭐ 主角：${selfItem.name}` : ' · 主角：默认内置形象'}`;
  }
  syncRefCatTabUi();
  if (!grid) return;
  const list = refImageCurrentFilterCat === 'all'
    ? allItems
    : allItems.filter((x) => (x.category || 'character') === refImageCurrentFilterCat);
  if (!list.length) {
    grid.__refGridSig = '';
    patchHtmlIfChanged(grid, `<div class="ref-img-empty-span">${renderAppleEmptyState({ icon: 'photo', title: allItems.length ? '当前分类下暂无参考图' : '暂无本地画图参考图', hint: allItems.length ? '' : '在上方选图并填写触发标签即可启用自动参考', compact: false })}</div>`);
    return;
  }
  const nextSig = `${refImageCurrentFilterCat}::` + list.map((x) => [
    x.id, x.name, x.category, x.enabled !== false ? 1 : 0, x.missing ? 1 : 0, x.isSelf ? 1 : 0,
    Array.isArray(x.tags) ? x.tags.join('|') : '', x.note || '', x.bytes || 0,
  ].join('\x1f')).join('\x1e');
  if (grid.__refGridSig === nextSig && grid.children.length === list.length) return;
  const prevTop = grid.scrollTop;
  const frag = document.createDocumentFragment();
  for (const item of list) {
    const card = document.createElement('div');
    const isOff = item.enabled === false || item.missing === true;
    const isSelf = item.isSelf === true;
    card.className = `ref-img-card${isSelf ? ' is-self' : ''}${isOff ? ' is-off' : ''}`;

    const head = document.createElement('div');
    head.className = 'ref-img-head';
    const nameEl = document.createElement('strong');
    nameEl.className = 'ref-img-title';
    nameEl.title = item.name || item.id;
    nameEl.textContent = item.name || item.id;
    const badgeWrap = document.createElement('div');
    badgeWrap.className = 'ref-img-badges';
    if (isSelf) {
      const selfBadge = document.createElement('span');
      selfBadge.className = 'pill b ref-img-pill';
      selfBadge.textContent = '⭐ 本人';
      badgeWrap.appendChild(selfBadge);
    }
    const badge = document.createElement('span');
    badge.className = `pill ref-img-pill ${item.missing ? 'r' : (item.enabled !== false ? 'g' : '')}`.trim();
    badge.textContent = item.missing ? '缺失' : (item.enabled !== false ? '启用' : '停用');
    badgeWrap.appendChild(badge);
    head.append(nameEl, badgeWrap);

    const catLine = document.createElement('div');
    catLine.className = 'meta ref-img-cat';
    catLine.textContent = REF_CAT_LABEL_MAP[item.category || 'character'] || '🧑 人物';

    const imgBox = document.createElement('div');
    imgBox.className = 'ref-img-thumb-well';
    const img = document.createElement('img');
    img.className = 'ref-img-thumb';
    img.loading = 'lazy';
    img.alt = item.name || item.id;
    attachRefImageThumb(img, item.id);
    imgBox.appendChild(img);

    const tagsEl = document.createElement('div');
    tagsEl.className = 'meta ref-img-tags';
    const tagsStr = Array.isArray(item.tags) && item.tags.length ? item.tags.join(', ') : '未设触发标签';
    tagsEl.title = `标签：${tagsStr}`;
    tagsEl.textContent = `🏷️ ${tagsStr}`;

    const noteEl = document.createElement('div');
    noteEl.className = 'meta ref-img-note';
    noteEl.title = item.note || '';
    noteEl.textContent = item.note ? `📝 ${item.note}` : `ID: ${item.id} · ${Math.max(1, Math.round((Number(item.bytes) || 0) / 1024))}KB`;

    const ops = document.createElement('div');
    ops.className = 'row ref-img-ops';

    if ((item.category || 'character') === 'character' && !isSelf && !item.missing) {
      const selfBtn = document.createElement('button');
      selfBtn.type = 'button';
      selfBtn.className = 'small';
      selfBtn.textContent = '⭐ 设为主角';
      selfBtn.title = '设为猫猫本人主设图，看图秒认与自拍均使用此图';
      selfBtn.addEventListener('click', async () => {
        selfBtn.disabled = true;
        try {
          const r = await api('/api/ref-images/set-self', 'POST', { id: item.id });
          if (r?.ok) {
            showConsoleToast(`⭐ 已将「${item.name}」设为猫猫本人主设图`);
            void loadRefImages();
          } else {
            showConsoleToast('❌ ' + (r?.error || '设置失败'));
          }
        } finally {
          selfBtn.disabled = false;
        }
      });
      ops.appendChild(selfBtn);
    }

    if ((item.category || 'character') !== 'outfit' && !item.missing) {
      const outfitBtn = document.createElement('button');
      outfitBtn.type = 'button';
      outfitBtn.className = 'small';
      outfitBtn.textContent = '👗 扒衣';
      outfitBtn.title = '从这张图中剥离人物与背景，单独提取纯白底服饰参考图';
      outfitBtn.addEventListener('click', () => {
        refOutfitSourceRefId = item.id;
        refOutfitPendingDataUrl = '';
        refOutfitPendingFileName = '';
        const srcEl = document.getElementById('refOutfitSourceLabel');
        const clrBtn = document.getElementById('refOutfitClearSourceBtn');
        const nameEl = document.getElementById('refOutfitName');
        const tagsEl = document.getElementById('refOutfitTags');
        const detailsEl = document.getElementById('refOutfitExtractDetails');
        if (srcEl) srcEl.textContent = `📚 库内原图：${item.name || item.id}`;
        if (clrBtn) clrBtn.hidden = false;
        if (nameEl && !nameEl.value.trim()) nameEl.value = `${item.name || '同款'}·套装`;
        if (tagsEl && !tagsEl.value.trim()) tagsEl.value = Array.isArray(item.tags) && item.tags.length ? item.tags.slice(0, 3).join(', ') : '';
        if (detailsEl) {
          detailsEl.open = true;
          detailsEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      });
      ops.appendChild(outfitBtn);
    }

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'small';
    toggleBtn.textContent = item.enabled !== false ? '⏸ 停用' : '▶ 启用';
    toggleBtn.addEventListener('click', async () => {
      toggleBtn.disabled = true;
      try {
        const r = await api('/api/ref-images/update', 'POST', { id: item.id, enabled: item.enabled === false });
        if (r?.ok) void loadRefImages();
        else showConsoleToast('❌ ' + (r?.error || '操作失败'));
      } finally {
        toggleBtn.disabled = false;
      }
    });

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'small';
    editBtn.textContent = '✎ 改标签';
    editBtn.addEventListener('click', async () => {
      const nextTags = await uiPrompt(`修改「${item.name}」的触发标签（逗号或空格分隔）：`, Array.isArray(item.tags) ? item.tags.join(', ') : '');
      if (nextTags === null) return;
      const nextNote = await uiPrompt(`修改「${item.name}」的参考说明（可留空）：`, item.note || '');
      if (nextNote === null) return;
      const r = await api('/api/ref-images/update', 'POST', { id: item.id, tags: nextTags, note: nextNote });
      if (r?.ok) {
        showConsoleToast('✅ 参考图信息已更新');
        void loadRefImages();
      } else {
        showConsoleToast('❌ ' + (r?.error || '更新失败'));
      }
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'small is-subtle-danger';
    delBtn.textContent = '删除';
    delBtn.title = '删除此参考图';
    delBtn.addEventListener('click', async () => {
      if (!(await uiConfirm(`确定删除画图参考图「${item.name || item.id}」吗？`))) return;
      delBtn.disabled = true;
      try {
        const r = await api('/api/ref-images/delete', 'POST', { id: item.id });
        if (r?.ok) {
          refImageDataUrlCache.delete(item.id);
          showConsoleToast('🗑 已删除参考图');
          void loadRefImages();
        } else {
          showConsoleToast('❌ ' + (r?.error || '删除失败'));
        }
      } finally {
        delBtn.disabled = false;
      }
    });

    ops.append(toggleBtn, editBtn, delBtn);
    card.append(head, catLine, imgBox, tagsEl, noteEl, ops);
    frag.appendChild(card);
  }
  grid.__appleHtmlSig = '';
  grid.__refGridSig = nextSig;
  withPreservedScroll(grid, () => {
    grid.replaceChildren(frag);
  });
  if (prevTop > 0 && grid.scrollTop !== prevTop) grid.scrollTop = prevTop;
}

function syncStudioProviderUi() {
  const prov = document.getElementById('studioProvider')?.value || 'agy-native';
  const row = document.getElementById('studioOpenAiFields');
  if (row) row.hidden = prov !== 'openai-compat';
  const comfyBox = document.getElementById('studioComfyUiFields');
  if (comfyBox) comfyBox.hidden = prov !== 'comfyui';
}

async function loadAgyStudioConfig() {
  const autoSelfEl = document.getElementById('studioAutoSelfRef');
  if (!autoSelfEl) return;
  try {
    const r = await api('/api/ref-images/studio-config');
    if (!r?.ok || !r.config) return;
    const c = r.config;
    autoSelfEl.checked = c.autoSelfRefInImages !== false;
    const provEl = document.getElementById('studioProvider');
    if (provEl) provEl.value = c.provider || 'agy-native';
    syncStudioProviderUi();
    const stratEl = document.getElementById('studioProactiveStrategy');
    if (stratEl) stratEl.value = c.proactiveStrategy || 'on_request';
    const baseEl = document.getElementById('studioApiBaseUrl');
    if (baseEl) baseEl.value = c.apiBaseUrl || '';
    const modelEl = document.getElementById('studioModel');
    if (modelEl) modelEl.value = c.model || 'gpt-image-2.6-flare';
    const keyEl = document.getElementById('studioApiKey');
    if (keyEl) {
      keyEl.value = '';
      keyEl.placeholder = c.hasApiKey ? '已配置密钥（留空保持不变）' : '输入 OpenAI 兼容接口密钥…';
    }
    const comfyUrlEl = document.getElementById('studioComfyBaseUrl');
    if (comfyUrlEl) comfyUrlEl.value = c.comfyuiBaseUrl || 'http://127.0.0.1:8188';
    const comfyCkptEl = document.getElementById('studioComfyCheckpoint');
    if (comfyCkptEl) comfyCkptEl.value = c.comfyuiCheckpoint || '';
    const comfyStepsEl = document.getElementById('studioComfySteps');
    if (comfyStepsEl) comfyStepsEl.value = String(c.comfyuiSteps ?? 20);
    const comfyCfgEl = document.getElementById('studioComfyCfg');
    if (comfyCfgEl) comfyCfgEl.value = String(c.comfyuiCfg ?? 7);
    const comfyNegEl = document.getElementById('studioComfyNegPrompt');
    if (comfyNegEl) comfyNegEl.value = c.comfyuiNegativePrompt ?? '';
    const comfyWfEl = document.getElementById('studioComfyWorkflowJson');
    if (comfyWfEl) comfyWfEl.value = c.comfyuiWorkflowJson || '';
  } catch {}
}

document.getElementById('studioProvider')?.addEventListener('change', syncStudioProviderUi);
document.getElementById('studioOpenAiModelSelect')?.addEventListener('change', function () {
  const val = String(this.value || '').trim();
  const modelEl = document.getElementById('studioModel');
  if (val && modelEl) modelEl.value = val;
});
document.getElementById('studioOpenAiModelsBtn')?.addEventListener('click', async function () {
  const msgEl = document.getElementById('studioOpenAiModelsMsg');
  const selEl = document.getElementById('studioOpenAiModelSelect');
  const dlEl = document.getElementById('studioOpenAiModelsList');
  const modelEl = document.getElementById('studioModel');
  const apiBaseUrl = document.getElementById('studioApiBaseUrl')?.value?.trim() || '';
  const keyInput = document.getElementById('studioApiKey')?.value?.trim() || '';
  this.disabled = true;
  if (msgEl) { msgEl.textContent = '读取模型列表…'; msgEl.className = 'meta'; }
  try {
    const payload = { apiBaseUrl };
    if (keyInput) payload.apiKey = keyInput;
    const r = await api('/api/ref-images/openai-models', 'POST', payload);
    if (!r?.ok) {
      if (msgEl) { msgEl.textContent = '❌ ' + (r?.error || '读取失败'); msgEl.className = 'meta err'; }
      return;
    }
    const models = Array.isArray(r.models) ? r.models : [];
    if (dlEl && models.length > 0) {
      dlEl.replaceChildren(...models.map((m) => {
        const opt = document.createElement('option');
        opt.value = m.id;
        return opt;
      }));
    }
    if (selEl) {
      if (models.length > 0) {
        const ph = document.createElement('option');
        ph.value = '';
        ph.textContent = `选择模型（共 ${models.length} 个）…`;
        const opts = models.map((m) => {
          const opt = document.createElement('option');
          opt.value = m.id;
          opt.textContent = m.isImage ? `🎨 ${m.id}` : m.id;
          return opt;
        });
        selEl.replaceChildren(ph, ...opts);
        const curModel = modelEl?.value?.trim() || '';
        if (curModel && models.some((m) => m.id === curModel)) {
          selEl.value = curModel;
        }
        selEl.hidden = false;
      } else {
        selEl.hidden = true;
      }
    }
    if (msgEl) {
      msgEl.textContent = models.length > 0
        ? `✅ 已读取 ${models.length} 个模型${r.imageCount ? `（含 ${r.imageCount} 个生图模型）` : ''}`
        : '⚠️ 接口返回空模型列表，请手动填写';
      msgEl.className = models.length > 0 ? 'meta ok' : 'meta';
    }
  } catch (err) {
    if (msgEl) { msgEl.textContent = '❌ ' + (err?.message ?? err); msgEl.className = 'meta err'; }
  } finally {
    this.disabled = false;
  }
});
document.getElementById('studioComfyTestBtn')?.addEventListener('click', async function () {
  const msgEl = document.getElementById('studioComfyTestMsg');
  const dl = document.getElementById('studioComfyCheckpointsList');
  const baseUrl = document.getElementById('studioComfyBaseUrl')?.value?.trim() || 'http://127.0.0.1:8188';
  this.disabled = true;
  if (msgEl) { msgEl.textContent = '探测本机 ComfyUI 中…'; msgEl.className = 'meta'; }
  try {
    const r = await api('/api/ref-images/comfyui-test', 'POST', { comfyuiBaseUrl: baseUrl });
    if (!r?.ok) {
      if (msgEl) { msgEl.textContent = '❌ ' + (r?.error || '连接失败'); msgEl.className = 'meta err'; }
      return;
    }
    const ckpts = Array.isArray(r.checkpoints) ? r.checkpoints : [];
    if (dl) {
      dl.replaceChildren(...ckpts.map((name) => {
        const opt = document.createElement('option');
        opt.value = name;
        return opt;
      }));
    }
    const verTxt = r.version ? `v${r.version}` : '在线';
    if (msgEl) {
      msgEl.textContent = `✅ 已连接（${verTxt} · 找到 ${ckpts.length} 个模型${ckpts[0] ? `，默认将用 ${ckpts[0]}` : ''}）`;
      msgEl.className = 'meta ok';
    }
  } catch (err) {
    if (msgEl) { msgEl.textContent = '❌ ' + (err?.message ?? err); msgEl.className = 'meta err'; }
  } finally {
    this.disabled = false;
  }
});

async function loadRefImages() {
  const grid = document.getElementById('refImageGrid');
  if (!grid) return;
  void loadAgyStudioConfig();
  try {
    const r = await api('/api/ref-images');
    if (r?.ok) {
      renderRefImages(r.items, { total: r.total, enabledCount: r.enabledCount });
    } else {
      grid.innerHTML = `<div class="meta err">加载参考图失败：${esc(r?.error || '未知错误')}</div>`;
    }
  } catch (err) {
    grid.innerHTML = `<div class="meta err">加载参考图失败：${esc(err?.message ?? err)}</div>`;
  }
}

document.getElementById('refImageCatTabs')?.addEventListener('click', (ev) => {
  const btn = ev.target?.closest?.('[data-ref-cat]');
  if (!btn) return;
  refImageCurrentFilterCat = btn.dataset.refCat || 'all';
  renderRefImages(refImageLastPayload.items, refImageLastPayload);
});
document.getElementById('refImageResetSelfBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  try {
    const r = await api('/api/ref-images/set-self', 'POST', { id: '' });
    if (r?.ok) {
      showConsoleToast('✅ 已恢复插件内置默认猫猫形象');
      await loadRefImages();
    } else {
      showConsoleToast('❌ ' + (r?.error || '恢复失败'));
    }
  } finally {
    this.disabled = false;
  }
});
document.getElementById('studioSaveCfgBtn')?.addEventListener('click', async function () {
  const msgEl = document.getElementById('studioCfgMsg');
  this.disabled = true;
  if (msgEl) { msgEl.textContent = '保存中…'; msgEl.className = 'meta'; }
  try {
    const body = {
      autoSelfRefInImages: document.getElementById('studioAutoSelfRef')?.checked !== false,
      provider: document.getElementById('studioProvider')?.value || 'agy-native',
      proactiveStrategy: document.getElementById('studioProactiveStrategy')?.value || 'on_request',
      apiBaseUrl: document.getElementById('studioApiBaseUrl')?.value?.trim() || '',
      model: document.getElementById('studioModel')?.value?.trim() || 'gpt-image-2.6-flare',
      comfyuiBaseUrl: document.getElementById('studioComfyBaseUrl')?.value?.trim() || 'http://127.0.0.1:8188',
      comfyuiCheckpoint: document.getElementById('studioComfyCheckpoint')?.value?.trim() || '',
      comfyuiSteps: Number(document.getElementById('studioComfySteps')?.value || 20),
      comfyuiCfg: Number(document.getElementById('studioComfyCfg')?.value || 7),
      comfyuiNegativePrompt: document.getElementById('studioComfyNegPrompt')?.value?.trim() ?? '',
      comfyuiWorkflowJson: document.getElementById('studioComfyWorkflowJson')?.value?.trim() || '',
    };
    const keyInput = document.getElementById('studioApiKey')?.value?.trim() || '';
    if (keyInput) body.apiKey = keyInput;
    const r = await api('/api/ref-images/studio-config', 'POST', body);
    if (r?.ok) {
      if (msgEl) { msgEl.textContent = '✅ 工作室设置已保存并生效'; msgEl.className = 'meta ok'; }
      showConsoleToast('✅ AGY 生图工作室设置已保存');
      await loadAgyStudioConfig();
    } else if (msgEl) {
      msgEl.textContent = '❌ ' + (r?.error || '保存失败');
      msgEl.className = 'meta err';
    }
  } finally {
    this.disabled = false;
  }
});

document.getElementById('refImageRefreshBtn')?.addEventListener('click', () => void loadRefImages());
document.getElementById('refImagePickBtn')?.addEventListener('click', () => {
  document.getElementById('refImageFileInput')?.click();
});
document.getElementById('refImageFileInput')?.addEventListener('change', async (ev) => {
  const file = ev.target?.files?.[0];
  if (!file) return;
  const msgEl = document.getElementById('refImageMsg');
  const pickedEl = document.getElementById('refImagePickedName');
  try {
    if (file.size > 8 * 1024 * 1024) {
      if (msgEl) { msgEl.textContent = '❌ 单张参考图不能超过 8MB'; msgEl.className = 'meta err'; }
      return;
    }
    refImagePendingDataUrl = await readFileAsDataUrl(file);
    refImagePendingFileName = file.name || 'ref.png';
    if (pickedEl) pickedEl.textContent = `${refImagePendingFileName} (${Math.max(1, Math.round(file.size / 1024))}KB)`;
    const nameInput = document.getElementById('refImageName');
    if (nameInput && !nameInput.value.trim()) {
      nameInput.value = refImagePendingFileName.replace(/\.[^.]+$/, '').slice(0, 40);
    }
    if (msgEl) { msgEl.textContent = ''; msgEl.className = 'meta'; }
  } catch (err) {
    if (msgEl) { msgEl.textContent = '❌ 读取图片失败：' + (err?.message ?? err); msgEl.className = 'meta err'; }
  }
});

document.getElementById('refImageAddBtn')?.addEventListener('click', async function () {
  const msgEl = document.getElementById('refImageMsg');
  const nameEl = document.getElementById('refImageName');
  const tagsEl = document.getElementById('refImageTags');
  const noteEl = document.getElementById('refImageNote');
  const catEl = document.getElementById('refImageCategory');
  const selfEl = document.getElementById('refImageIsSelf');
  const pickedEl = document.getElementById('refImagePickedName');
  const fileEl = document.getElementById('refImageFileInput');
  if (!refImagePendingDataUrl) {
    if (msgEl) { msgEl.textContent = '⚠ 请先点击「选择图片」选一张 PNG/JPG/WEBP 参考图'; msgEl.className = 'meta err'; }
    return;
  }
  const tags = tagsEl?.value?.trim() || '';
  const name = nameEl?.value?.trim() || '';
  if (!tags && !name) {
    if (msgEl) { msgEl.textContent = '⚠ 请至少填写名称或一个触发标签'; msgEl.className = 'meta err'; }
    return;
  }
  this.disabled = true;
  if (msgEl) { msgEl.textContent = '上传中…'; msgEl.className = 'meta'; }
  try {
    const r = await api('/api/ref-images', 'POST', {
      name,
      category: catEl?.value || 'character',
      isSelf: selfEl?.checked === true,
      tags,
      note: noteEl?.value?.trim() || '',
      dataBase64: refImagePendingDataUrl,
      fileName: refImagePendingFileName,
    });
    if (r?.ok) {
      refImagePendingDataUrl = '';
      refImagePendingFileName = '';
      if (fileEl) fileEl.value = '';
      if (pickedEl) pickedEl.textContent = '未选文件';
      if (nameEl) nameEl.value = '';
      if (tagsEl) tagsEl.value = '';
      if (noteEl) noteEl.value = '';
      if (selfEl) selfEl.checked = false;
      if (msgEl) { msgEl.textContent = `✅ 已添加参考图「${r.item?.name || ''}」`; msgEl.className = 'meta ok'; }
      showConsoleToast('🎨 已添加到 AGY 生图工作室');
      await loadRefImages();
    } else if (msgEl) {
      msgEl.textContent = '❌ ' + (r?.error || '上传失败');
      msgEl.className = 'meta err';
    }
  } catch (err) {
    if (msgEl) { msgEl.textContent = '❌ ' + (err?.message ?? err); msgEl.className = 'meta err'; }
  } finally {
    this.disabled = false;
  }
});

document.getElementById('refImageTestBtn')?.addEventListener('click', async function () {
  const input = document.getElementById('refImageTestInput')?.value?.trim() || '';
  const out = document.getElementById('refImageTestResult');
  if (!input) {
    if (out) out.textContent = '请输入测试描述词';
    return;
  }
  this.disabled = true;
  try {
    const r = await api('/api/ref-images/test-match', 'POST', { text: input });
    if (r?.ok) {
      const hits = Array.isArray(r.items) ? r.items : [];
      if (out) {
        out.textContent = hits.length
          ? '✅ 将自动参考：' + hits.map((h) => `${h.name}(${(h.matchedTags || []).join('/')})`).join('、')
          : '未命中任何已启用的参考图';
      }
    } else if (out) {
      out.textContent = '❌ ' + (r?.error || '试测失败');
    }
  } finally {
    this.disabled = false;
  }
});

function clearRefOutfitSourceSelection() {
  refOutfitSourceRefId = '';
  refOutfitPendingDataUrl = '';
  refOutfitPendingFileName = '';
  const fEl = document.getElementById('refOutfitFileInput');
  const lbl = document.getElementById('refOutfitSourceLabel');
  const clr = document.getElementById('refOutfitClearSourceBtn');
  if (fEl) fEl.value = '';
  if (lbl) lbl.textContent = '未选择源图';
  if (clr) clr.hidden = true;
}

document.getElementById('refOutfitPickBtn')?.addEventListener('click', () => {
  document.getElementById('refOutfitFileInput')?.click();
});
document.getElementById('refOutfitClearSourceBtn')?.addEventListener('click', clearRefOutfitSourceSelection);
document.getElementById('refOutfitFileInput')?.addEventListener('change', async (ev) => {
  const file = ev.target?.files?.[0];
  if (!file) return;
  const msgEl = document.getElementById('refOutfitMsg');
  const lblEl = document.getElementById('refOutfitSourceLabel');
  const clrBtn = document.getElementById('refOutfitClearSourceBtn');
  try {
    if (file.size > 10 * 1024 * 1024) {
      if (msgEl) { msgEl.textContent = '❌ 原图不能超过 10MB'; msgEl.className = 'meta err'; }
      return;
    }
    refOutfitPendingDataUrl = await readFileAsDataUrl(file);
    refOutfitPendingFileName = file.name || 'outfit-src.png';
    refOutfitSourceRefId = '';
    if (lblEl) lblEl.textContent = `${refOutfitPendingFileName} (${Math.max(1, Math.round(file.size / 1024))}KB)`;
    if (clrBtn) clrBtn.hidden = false;
    const nameEl = document.getElementById('refOutfitName');
    if (nameEl && !nameEl.value.trim()) {
      nameEl.value = `${refOutfitPendingFileName.replace(/\.[^.]+$/, '').slice(0, 32)}·套装`;
    }
    if (msgEl) { msgEl.textContent = ''; msgEl.className = 'meta'; }
  } catch (err) {
    if (msgEl) { msgEl.textContent = '❌ 读取图片失败：' + (err?.message ?? err); msgEl.className = 'meta err'; }
  }
});

document.getElementById('refOutfitExtractBtn')?.addEventListener('click', async function () {
  const msgEl = document.getElementById('refOutfitMsg');
  const wrapEl = document.getElementById('refOutfitResultWrap');
  const prevImg = document.getElementById('refOutfitPreviewImg');
  const infoEl = document.getElementById('refOutfitResultInfo');
  const saveBtn = document.getElementById('refOutfitSaveBtn');
  if (!refOutfitSourceRefId && !refOutfitPendingDataUrl) {
    if (msgEl) { msgEl.textContent = '⚠ 请先选择一张人物穿搭图，或点击下方卡片上的「👗 扒衣」'; msgEl.className = 'meta err'; }
    return;
  }
  const style = document.getElementById('refOutfitStyle')?.value || 'flatlay';
  const name = document.getElementById('refOutfitName')?.value?.trim() || '';
  const tags = document.getElementById('refOutfitTags')?.value?.trim() || '';
  const extraHint = document.getElementById('refOutfitExtraHint')?.value?.trim() || '';
  const includeAccessories = document.getElementById('refOutfitIncludeAcc')?.checked !== false;
  const autoSave = document.getElementById('refOutfitAutoSave')?.checked !== false;

  this.disabled = true;
  if (msgEl) { msgEl.textContent = '⏳ 正在剥离人物背景并生成纯白底服饰参考图…'; msgEl.className = 'meta'; }
  try {
    const r = await api('/api/ref-images/extract-outfit', 'POST', {
      ...(refOutfitSourceRefId ? { sourceRefId: refOutfitSourceRefId } : { dataBase64: refOutfitPendingDataUrl, fileName: refOutfitPendingFileName }),
      style,
      name,
      tags,
      extraHint,
      includeAccessories,
      autoSave,
      omitLargeInlinePreview: Boolean(window.__CAT_MCP_APP__ && autoSave),
    });
    if (!r?.ok) {
      if (msgEl) { msgEl.textContent = '❌ ' + (r?.error || '提取失败'); msgEl.className = 'meta err'; }
      return;
    }
    if (wrapEl) wrapEl.hidden = false;
    if (prevImg) {
      if (r.previewDataUrl) {
        prevImg.src = r.previewDataUrl;
      } else if (r.item?.id) {
        prevImg.dataset.fallbackTried = '';
        attachRefImageThumb(prevImg, r.item.id);
      }
    }
    if (r.saved) {
      refOutfitPreviewPayload = null;
      if (saveBtn) saveBtn.hidden = true;
      const savedTags = Array.isArray(r.item?.tags) ? r.item.tags.join(', ') : '';
      if (infoEl) infoEl.textContent = `✅ 已存进「👗 服饰」库：${r.item?.name || ''} · 触发标签：${savedTags || '无'} · 引擎：${r.engineLabel || ''}`;
      if (msgEl) { msgEl.textContent = `✅ 提取并入库完成（${r.engineLabel || ''}），生图时提到标签即可直接换装调用！`; msgEl.className = 'meta ok'; }
      showConsoleToast('👗 服饰提取完成并已入库');
      clearRefOutfitSourceSelection();
      await loadRefImages();
    } else {
      refOutfitPreviewPayload = {
        dataBase64: r.previewDataUrl,
        name: r.suggestedName || name || '提取服饰',
        tags: Array.isArray(r.suggestedTags) ? r.suggestedTags.join(', ') : tags,
        note: r.suggestedNote || '',
      };
      if (saveBtn) saveBtn.hidden = false;
      if (infoEl) infoEl.textContent = `已生成纯白底服饰预览（引擎：${r.engineLabel || ''}），确认无误可点右侧按钮存进「👗 服饰」库。`;
      if (msgEl) { msgEl.textContent = '✅ 预览已生成，可检查效果后点击保存入库'; msgEl.className = 'meta ok'; }
    }
  } catch (err) {
    if (msgEl) { msgEl.textContent = '❌ ' + (err?.message ?? err); msgEl.className = 'meta err'; }
  } finally {
    this.disabled = false;
  }
});

document.getElementById('refOutfitSaveBtn')?.addEventListener('click', async function () {
  if (!refOutfitPreviewPayload?.dataBase64) return;
  const msgEl = document.getElementById('refOutfitMsg');
  const infoEl = document.getElementById('refOutfitResultInfo');
  const name = document.getElementById('refOutfitName')?.value?.trim() || refOutfitPreviewPayload.name;
  const tags = document.getElementById('refOutfitTags')?.value?.trim() || refOutfitPreviewPayload.tags;
  this.disabled = true;
  try {
    const r = await api('/api/ref-images', 'POST', {
      name,
      category: 'outfit',
      isSelf: false,
      tags,
      note: refOutfitPreviewPayload.note,
      dataBase64: refOutfitPreviewPayload.dataBase64,
      fileName: 'outfit-extracted.png',
    });
    if (r?.ok) {
      refOutfitPreviewPayload = null;
      this.hidden = true;
      if (infoEl) infoEl.textContent = `✅ 已保存为「👗 服饰」：${r.item?.name || ''}`;
      if (msgEl) { msgEl.textContent = '✅ 已存入「👗 服饰」库，后续生图提到对应标签即可调用'; msgEl.className = 'meta ok'; }
      showConsoleToast('👗 已存入服饰库');
      clearRefOutfitSourceSelection();
      await loadRefImages();
    } else if (msgEl) {
      msgEl.textContent = '❌ ' + (r?.error || '保存失败');
      msgEl.className = 'meta err';
    }
  } finally {
    this.disabled = false;
  }
});
