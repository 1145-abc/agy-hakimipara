// ── GitHub MOD 仓库可视化打包、免安装直投、静态审计与零冲突 PR 发布台 (public/views/market-publish.js) ──

function ensureModPublishState() {
  ensureMarketVarsInit();
  if (!modPublishState || typeof modPublishState !== 'object') {
    modPublishState = { currentId: '', rawInput: null, rawLabel: '', lastInspected: null, busy: false };
  }
  if (modPublishState.rawInput === undefined) modPublishState.rawInput = null;
  if (modPublishState.rawLabel === undefined) modPublishState.rawLabel = '';
  return modPublishState;
}

function downloadBase64Zip(fileName, zipBase64) {
  const cleanName = String(fileName || 'plugin-package.zip').trim();
  const b64 = String(zipBase64 || '').trim();
  if (!b64 || typeof document?.createElement !== 'function') return false;
  const link = document.createElement('a');
  let objectUrl = '';
  try {
    if (typeof atob === 'function' && typeof Blob === 'function' && typeof URL?.createObjectURL === 'function') {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      const blob = new Blob([bytes], { type: 'application/zip' });
      objectUrl = URL.createObjectURL(blob);
      link.href = objectUrl;
    } else {
      link.href = `data:application/zip;base64,${b64}`;
    }
    link.download = cleanName;
    link.style.display = 'none';
    document.body?.appendChild?.(link);
    link.click?.();
    link.remove?.();
    if (objectUrl) setTimeout(() => { try { URL.revokeObjectURL(objectUrl); } catch {} }, 10_000);
    return true;
  } catch {
    return false;
  }
}

function updateModPublishRawBadge() {
  const st = ensureModPublishState();
  const badge = document.getElementById('modPubRawBadge');
  const clearBtn = document.getElementById('modPubRawClearBtn');
  const sel = document.getElementById('modPubPluginSelect');
  const hasRaw = Boolean(st.rawInput);
  if (badge) {
    badge.hidden = !hasRaw;
    badge.textContent = hasRaw ? `免安装直投包：${st.rawLabel || st.currentId || '已载入'}` : '';
  }
  if (clearBtn) clearBtn.hidden = !hasRaw;
  if (sel) sel.disabled = hasRaw;
}

function updateModPublishAuthUi(cfg, verifiedUser = null) {
  const badge = document.getElementById('modPubAuthBadge');
  const clearBtn = document.getElementById('modPubClearTokenBtn');
  const repoInput = document.getElementById('modPubRepo');
  const modeSelect = document.getElementById('modPubMode');
  const hintEl = document.getElementById('modPubAuthHint');
  const tokLink = document.getElementById('modPubCreateTokenLink');

  if (tokLink && cfg?.tokenCreateUrl) {
    tokLink.setAttribute?.('href', cfg.tokenCreateUrl);
  }
  if (repoInput && cfg?.repo && !repoInput.dataset.userEdited) {
    repoInput.value = cfg.repo;
  }
  if (clearBtn) {
    clearBtn.hidden = !cfg?.hasSavedToken;
  }
  if (!badge) return;

  if (verifiedUser?.ok) {
    badge.className = 'pill g';
    badge.textContent = `@${verifiedUser.login}${verifiedUser.canDirectPush ? ' · 可直推维护者' : ' · 零冲突 PR 模式'}`;
    if (modeSelect && verifiedUser.canDirectPush && !modeSelect.dataset.userEdited) {
      modeSelect.value = 'direct';
      upgradeMarketDynamicControls(modeSelect.parentElement || modeSelect);
    }
    if (hintEl) {
      hintEl.textContent = verifiedUser.canDirectPush
        ? `已认证 @${verifiedUser.login}：拥有 ${verifiedUser.repo} 推送权限，可直接推送到 ${verifiedUser.branch || 'mods-registry'} 立即上架，也可发起纯源码 PR。`
        : `已认证 @${verifiedUser.login}：将自动同步 Fork 并向 ${verifiedUser.repo} (${verifiedUser.branch || 'mods-registry'}) 发起零冲突纯源码 PR，合并后由 GitHub Actions 自动打包上架。`;
    }
    return;
  }

  const srcMap = {
    saved: `已保存 Token (${cfg?.maskedToken || '已就绪'})`,
    'gh-cli': '已自动识别本机 gh CLI 登录态',
    env: `已识别环境变量 Token (${cfg?.maskedToken || '已就绪'})`,
    input: '使用当前输入 Token',
  };
  if (cfg?.authConfigured) {
    badge.className = 'pill g';
    badge.textContent = srcMap[cfg.authSource] || 'GitHub 凭据已就绪';
  } else {
    badge.className = 'pill y';
    badge.textContent = '未配置 Token（可一键生成或用免 Token 网页投稿）';
  }
}

function collectModPublishFormPatch() {
  const name = document.getElementById('modPubName')?.value?.trim() || '';
  const version = document.getElementById('modPubVersion')?.value?.trim() || '';
  const module = document.getElementById('modPubModule')?.value || 'ops';
  const capsuleLabel = document.getElementById('modPubCapsuleLabel')?.value?.trim() || '';
  const author = document.getElementById('modPubAuthor')?.value?.trim() || '';
  const license = document.getElementById('modPubLicense')?.value?.trim() || 'MIT';
  const tagsRaw = document.getElementById('modPubTags')?.value?.trim() || '';
  const description = document.getElementById('modPubDesc')?.value?.trim() || '';
  const tags = tagsRaw
    ? tagsRaw.split(/[,，]+/).map((t) => t.trim()).filter(Boolean)
    : [];
  return {
    ...(name ? { name } : {}),
    ...(version ? { version } : {}),
    module,
    ...(capsuleLabel ? { capsuleLabel } : {}),
    ...(author ? { author } : {}),
    ...(license ? { license } : {}),
    tags,
    ...(description ? { description } : {}),
  };
}

function populateModPublishForm(entry) {
  if (!entry) return;
  const setVal = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.value = String(val ?? '');
  };
  setVal('modPubName', entry.name || entry.id || '');
  setVal('modPubVersion', entry.version || '1.0.0');
  setVal('modPubModule', entry.module || 'ops');
  setVal('modPubCapsuleLabel', entry.capsuleLabel || entry.name || entry.id || '');
  setVal('modPubAuthor', entry.author || '');
  setVal('modPubLicense', entry.license || 'MIT');
  setVal('modPubTags', Array.isArray(entry.tags) ? entry.tags.join(', ') : '');
  setVal('modPubDesc', entry.description || '');
  const modSel = document.getElementById('modPubModule');
  if (modSel) upgradeMarketDynamicControls(modSel.parentElement || modSel);
}

function renderModPublishAuditResult(data) {
  const box = document.getElementById('modPubAuditBox');
  const fixBtn = document.getElementById('modPubAutoFixBtn');
  if (!box) return;
  if (!data?.ok) {
    box.className = 'mod-audit-box is-warn u-mt-8';
    box.innerHTML = `<strong>读取插件信息失败：</strong>${esc(data?.error || '未知错误')}`;
    if (fixBtn) fixBtn.hidden = true;
    return;
  }
  const audit = data.audit || { ok: false, errors: [], warnings: [] };
  const needFix = Boolean(!audit.ok || audit.canAutoFix || data.wasSingleFile);
  if (fixBtn) {
    fixBtn.hidden = !needFix;
  }
  const sizeKb = ((Number(data.sizeBytes) || 0) / 1024).toFixed(1);
  const caps = Array.isArray(data.registryEntry?.capabilities) && data.registryEntry.capabilities.length
    ? data.registryEntry.capabilities.map((c) => `<code>${esc(c)}</code>`).join(' ')
    : '<span class="pill g">无敏感权限</span>';

  if (audit.ok && !data.wasSingleFile) {
    const warnHtml = Array.isArray(audit.warnings) && audit.warnings.length
      ? `<div class="meta u-mt-4">提示：${audit.warnings.map((w) => esc(w)).join('；')}</div>`
      : '';
    box.className = 'mod-audit-box is-ok u-mt-8';
    box.innerHTML = `<div class="row" style="justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
        <strong>静态安全与 MOD 仓库规范检查已通过</strong>
        <span class="meta">包名 <code>${esc(data.zipFileName)}</code> (${sizeKb} KB · ${Array.isArray(data.fileList) ? data.fileList.length : 0} 个文件)</span>
      </div>
      <div class="meta u-mt-4">权限声明：${caps} · SHA-256：<code>${esc(String(data.sha256 || '').slice(0, 16))}…</code></div>
      ${warnHtml}`;
  } else {
    const errs = [...(audit.errors || [])];
    if (data.wasSingleFile) {
      errs.unshift('当前为单文件 .mjs 脚本，点击右上角「一键补齐规范清单」即可自动升级为包含 extension.json / README.md / LICENSE 的标准目录包');
    }
    box.className = 'mod-audit-box is-warn u-mt-8';
    box.innerHTML = `<strong>待补齐或修复以下项目（提交或导出时勾选自动补齐也可一键处理）：</strong>
      <ul>${errs.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>`;
  }
}

function showModPublishResultBanner(html, isErr = false) {
  const box = document.getElementById('modPubResultBox');
  if (!box) return;
  box.hidden = false;
  box.className = isErr ? 'mod-pub-result is-err u-mt-10' : 'mod-pub-result u-mt-10';
  box.innerHTML = html;
  box.querySelector?.('[data-mod-pub-refresh-mkt]')?.addEventListener?.('click', () => {
    closeModPublishModal();
    void openExtensionMarket({ tab: 'browse' });
    void refreshExtensionMarket({ force: true });
  });
}

function hideModPublishResultBanner() {
  const box = document.getElementById('modPubResultBox');
  if (box) {
    box.hidden = true;
    box.innerHTML = '';
  }
}

async function inspectModForPublish(extId, { autoFix = false, persistChanges = false, useFormPatch = false, rawInput = undefined } = {}) {
  const st = ensureModPublishState();
  const activeRaw = rawInput !== undefined ? rawInput : st.rawInput;
  const clean = String(extId || st.currentId || '').trim();
  if (!clean && !activeRaw) return null;
  if (clean) st.currentId = clean;
  hideModPublishResultBanner();
  const auditBox = document.getElementById('modPubAuditBox');
  if (auditBox) {
    auditBox.className = 'mod-audit-box u-mt-8';
    auditBox.innerHTML = '<span class="meta">正在对插件执行静态权限、敏感凭据与打包规范检查…</span>';
  }
  const patch = useFormPatch ? collectModPublishFormPatch() : null;
  const r = await api('/api/extensions/market/publish-inspect', 'POST', {
    id: clean,
    patch,
    autoFix,
    persistChanges: activeRaw ? false : persistChanges,
    ...(activeRaw ? { rawInput: activeRaw } : {}),
  });
  if (r?.ok) {
    st.lastInspected = r;
    if (r.id) st.currentId = r.id;
    updateModPublishRawBadge();
    if (!useFormPatch || autoFix) {
      populateModPublishForm(r.registryEntry);
    }
    if (r.publishConfig) {
      updateModPublishAuthUi(r.publishConfig);
    }
    if (r.diskChanged) {
      await refreshAfterMarketChange(r, [r.id || clean]);
    }
  }
  renderModPublishAuditResult(r);
  return r;
}

function getPublishableInstalledPlugins() {
  const all = [...(window.__installedExtensionsMap instanceof Map ? window.__installedExtensionsMap.values() : [])]
    .filter((ext) => isPublishablePluginItem(ext));
  all.sort((a, b) => {
    const aLocal = a.source !== 'market' ? 0 : 1;
    const bLocal = b.source !== 'market' ? 0 : 1;
    if (aLocal !== bLocal) return aLocal - bLocal;
    return String(a.id).localeCompare(String(b.id));
  });
  return all;
}

async function openModPublishModal(preferredId = '') {
  const st = ensureModPublishState();
  st.rawInput = null;
  st.rawLabel = '';
  updateModPublishRawBadge();

  if (window.__installedExtensionsMap.size === 0) {
    await refreshExtensionMarket({ force: false });
  }
  const candidates = getPublishableInstalledPlugins();
  const targetId = candidates.some((c) => c.id === preferredId)
    ? preferredId
    : (candidates[0]?.id || '');

  const sel = document.getElementById('modPubPluginSelect');
  if (sel) {
    if (candidates.length > 0) {
      sel.innerHTML = candidates.map((ext) => {
        const tag = ext.source === 'market' ? '商店已装' : '本地扩展';
        return `<option value="${esc(ext.id)}"${ext.id === targetId ? ' selected' : ''}>[${tag}] ${esc(ext.name || ext.id)} (${esc(ext.id)} · v${esc(ext.version || '1.0.0')})</option>`;
      }).join('');
    } else {
      sel.innerHTML = '<option value="">（当前未安装本地插件 — 可直接点击右侧「免安装选包直投」）</option>';
    }
  }

  const ov = document.getElementById('modPublishModalOverlay');
  if (ov) {
    upgradeMarketDynamicControls(ov);
    ov.classList.add('open');
  }
  if (targetId) {
    await inspectModForPublish(targetId, { autoFix: false, persistChanges: false, useFormPatch: false });
  } else {
    st.currentId = '';
    const auditBox = document.getElementById('modPubAuditBox');
    if (auditBox) {
      auditBox.className = 'mod-audit-box u-mt-8';
      auditBox.innerHTML = '<span class="meta">无需先把插件安装进运行态：点击上方「免安装选 .zip / .mjs」或「选插件文件夹」即可直接体检并投稿到商店。</span>';
    }
    try {
      const cfg = await api('/api/extensions/market/publish-config');
      if (cfg?.ok) updateModPublishAuthUi(cfg);
    } catch {}
  }
}

function closeModPublishModal() {
  document.getElementById('modPublishModalOverlay')?.classList?.remove('open');
}

async function handleRawPublishFileSelection(fileRecords) {
  const st = ensureModPublishState();
  if (!Array.isArray(fileRecords) || !fileRecords.length) return;
  try {
    const payload = await buildPayloadFromBrowserFiles(fileRecords);
    const firstRel = String(fileRecords[0]?.relPath || fileRecords[0]?.file?.name || '本地包');
    const topName = firstRel.includes('/') ? firstRel.split('/')[0] : firstRel;
    st.rawInput = payload;
    st.rawLabel = topName;
    st.currentId = '';
    updateModPublishRawBadge();
    await inspectModForPublish('', { autoFix: false, persistChanges: false, useFormPatch: false, rawInput: payload });
  } catch (err) {
    await uiAlert(err?.message || String(err));
  }
}

function clearRawPublishSelection() {
  const st = ensureModPublishState();
  st.rawInput = null;
  st.rawLabel = '';
  updateModPublishRawBadge();
  const selId = document.getElementById('modPubPluginSelect')?.value || '';
  if (selId) {
    void inspectModForPublish(selId, { autoFix: false, persistChanges: false, useFormPatch: false });
  }
}

async function exportModZipPackage({ openIssuePage = false } = {}) {
  const st = ensureModPublishState();
  const hasRaw = Boolean(st.rawInput);
  const id = hasRaw ? (st.currentId || '') : (document.getElementById('modPubPluginSelect')?.value || st.currentId);
  if ((!id && !hasRaw) || st.busy) return null;
  st.busy = true;
  const btn = document.getElementById(openIssuePage ? 'modPubWebIssueBtn' : 'modPubExportZipBtn');
  if (btn) btn.disabled = true;
  try {
    const patch = collectModPublishFormPatch();
    const r = await api('/api/extensions/market/export', 'POST', {
      id,
      patch,
      autoFix: true,
      persistChanges: !hasRaw,
      ...(hasRaw ? { rawInput: st.rawInput } : {}),
    });
    if (!r?.ok) {
      await uiAlert(r?.error || '导出安装包失败');
      return null;
    }
    renderModPublishAuditResult({
      ok: true,
      zipFileName: r.fileName,
      sizeBytes: r.sizeBytes,
      sha256: r.sha256,
      fileList: st.lastInspected?.fileList || [],
      registryEntry: r.registryEntry,
      audit: r.audit,
    });
    if (r.audit && !r.audit.ok) {
      await uiAlert(`导出前静态安全检查存在未通过项：\n• ${r.audit.errors.join('\n• ')}`);
      return r;
    }
    downloadBase64Zip(r.fileName, r.zipBase64);
    if (openIssuePage && r.issueFallbackUrl) {
      try {
        window.open?.(r.issueFallbackUrl, '_blank', 'noopener,noreferrer');
      } catch {}
      showModPublishResultBanner(
        `已导出标准包 <code>${esc(r.fileName)}</code>，请在新打开的 GitHub 投稿页面将 <code>.zip</code> 拖入正文中提交（机器人会自动体检，维护者回复 <code>/publish</code> 即自动上架）：<a href="${esc(r.issueFallbackUrl)}" target="_blank" rel="noopener noreferrer" style="font-weight:600;margin-left:6px">点此打开 GitHub 投稿页 ↗</a>`,
      );
    } else {
      showConsoleToast(`已导出标准插件包 ${r.fileName}`);
    }
    await refreshExtensionMarket({ force: false });
    return r;
  } finally {
    st.busy = false;
    if (btn) btn.disabled = false;
  }
}

async function verifyModGithubAuth() {
  const btn = document.getElementById('modPubVerifyBtn');
  const githubToken = document.getElementById('modPubTokenInput')?.value?.trim() || '';
  const repo = document.getElementById('modPubRepo')?.value?.trim() || '';
  const remember = Boolean(document.getElementById('modPubRememberToken')?.checked);
  if (btn) btn.disabled = true;
  try {
    const r = await api('/api/extensions/market/publish-verify', 'POST', { githubToken, repo });
    if (!r?.ok) {
      await uiAlert(r?.error || 'GitHub 认证校验失败');
      return r;
    }
    if (remember && githubToken) {
      const savedCfg = await api('/api/extensions/market/publish-config', 'POST', { repo, githubToken });
      updateModPublishAuthUi(savedCfg, r);
      const tokenEl = document.getElementById('modPubTokenInput');
      if (tokenEl) tokenEl.value = '';
    } else {
      updateModPublishAuthUi(null, r);
    }
    return r;
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function submitModToGithub({ allowVersionBumpPrompt = true } = {}) {
  const st = ensureModPublishState();
  const hasRaw = Boolean(st.rawInput);
  const id = hasRaw ? (st.currentId || '') : (document.getElementById('modPubPluginSelect')?.value || st.currentId);
  if ((!id && !hasRaw) || st.busy) return null;
  st.busy = true;
  const submitBtn = document.getElementById('modPubSubmitBtn');
  if (submitBtn) submitBtn.disabled = true;
  hideModPublishResultBanner();

  try {
    const mode = document.getElementById('modPubMode')?.value === 'direct' ? 'direct' : 'pr';
    const repo = document.getElementById('modPubRepo')?.value?.trim() || '';
    const githubToken = document.getElementById('modPubTokenInput')?.value?.trim() || '';
    const rememberToken = Boolean(document.getElementById('modPubRememberToken')?.checked);
    const patch = collectModPublishFormPatch();

    const r = await api('/api/extensions/market/publish-github', 'POST', {
      id,
      mode,
      repo,
      patch,
      autoFix: true,
      githubToken,
      rememberToken,
      ...(hasRaw ? { rawInput: st.rawInput } : {}),
    });

    if (r?.needVersionBump && r?.suggestedVersion && allowVersionBumpPrompt) {
      const okBump = await uiConfirm(
        `${r.error}\n\n是否自动将版本号升级为 v${r.suggestedVersion} 并立即提交？`,
      );
      if (okBump) {
        const verInput = document.getElementById('modPubVersion');
        if (verInput) verInput.value = r.suggestedVersion;
        st.busy = false;
        if (submitBtn) submitBtn.disabled = false;
        return submitModToGithub({ allowVersionBumpPrompt: false });
      }
    }

    if (!r?.ok) {
      if (r?.audit) {
        renderModPublishAuditResult({
          ok: true,
          zipFileName: `${id || 'mod'}-v${patch.version || '1.0.0'}.zip`,
          sizeBytes: 0,
          sha256: '',
          fileList: [],
          registryEntry: patch,
          audit: r.audit,
        });
      }
      showModPublishResultBanner(`<strong>提交未成功：</strong>${esc(r?.error || '未知错误')}`, true);
      return r;
    }

    if (rememberToken && githubToken) {
      const tokenEl = document.getElementById('modPubTokenInput');
      if (tokenEl) tokenEl.value = '';
    }

    const finalId = r.id || id;
    await refreshAfterMarketChange(r, finalId ? [finalId] : [], { force: r.mode === 'direct' });
    await inspectModForPublish(finalId, { autoFix: false, persistChanges: false, useFormPatch: false });

    if (r.mode === 'direct') {
      showModPublishResultBanner(
        `<strong>已直接发布上架至 <code>${esc(r.repo)}@${esc(r.branch)}</code>！</strong><br>`
        + `提交记录：<a href="${esc(r.commitUrl)}" target="_blank" rel="noopener noreferrer" style="font-weight:600">${esc(String(r.commitSha || '').slice(0, 7))} ↗</a>`
        + ` · <button type="button" class="small primary" data-mod-pub-refresh-mkt="1" style="margin-left:6px">立即回商店查看</button>`,
      );
    } else {
      const trialHint = r.prNumber ? `（其他用户可在本地安装输入 <code>pr:${esc(r.prNumber)}</code> 抢先一键试装）` : '';
      showModPublishResultBanner(
        `<strong>${esc(r.message || '已发起零冲突纯源码 MOD 投稿 Pull Request！')}</strong>${trialHint}<br>`
        + `PR 地址：<a href="${esc(r.prUrl)}" target="_blank" rel="noopener noreferrer" style="font-weight:600">点击在 GitHub 查看 PR #${esc(r.prNumber)} ↗</a>`,
      );
    }
    showConsoleToast(r.message || `已提交 ${finalId} 到 GitHub MOD 仓库`);
    return r;
  } catch (err) {
    showModPublishResultBanner(`<strong>提交异常：</strong>${esc(err?.message || String(err))}`, true);
    return null;
  } finally {
    st.busy = false;
    if (submitBtn) submitBtn.disabled = false;
  }
}

window.openModPublishModal = openModPublishModal;
window.closeModPublishModal = closeModPublishModal;
window.inspectModForPublish = inspectModForPublish;
window.exportModZipPackage = exportModZipPackage;
window.submitModToGithub = submitModToGithub;
window.handleRawPublishFileSelection = handleRawPublishFileSelection;

document.getElementById('modPubCloseTopBtn')?.addEventListener?.('click', closeModPublishModal);
document.getElementById('modPubCancelBtn')?.addEventListener?.('click', closeModPublishModal);
document.getElementById('modPublishModalOverlay')?.addEventListener?.('click', (ev) => {
  if (ev.target?.id === 'modPublishModalOverlay') closeModPublishModal();
});
document.getElementById('modPubPluginSelect')?.addEventListener?.('change', (ev) => {
  const nextId = ev.target?.value || '';
  if (nextId) {
    ensureModPublishState().rawInput = null;
    ensureModPublishState().rawLabel = '';
    updateModPublishRawBadge();
    void inspectModForPublish(nextId, { autoFix: false, persistChanges: false, useFormPatch: false });
  }
});
document.getElementById('modPubRawPickFileBtn')?.addEventListener?.('click', () => {
  const inp = document.getElementById('modPubRawFileInput');
  if (inp) { inp.value = ''; inp.click(); }
});
document.getElementById('modPubRawPickDirBtn')?.addEventListener?.('click', () => {
  const inp = document.getElementById('modPubRawDirInput');
  if (inp) { inp.value = ''; inp.click(); }
});
document.getElementById('modPubRawFileInput')?.addEventListener?.('change', (ev) => {
  const files = Array.from(ev.target?.files || []);
  if (files.length) void handleRawPublishFileSelection(files.map((file) => ({ relPath: file.name, file })));
});
document.getElementById('modPubRawDirInput')?.addEventListener?.('change', (ev) => {
  const files = Array.from(ev.target?.files || []);
  if (files.length) void handleRawPublishFileSelection(files.map((file) => ({ relPath: file.webkitRelativePath || file.name, file })));
});
document.getElementById('modPubRawClearBtn')?.addEventListener?.('click', clearRawPublishSelection);
document.getElementById('modPubReinspectBtn')?.addEventListener?.('click', () => {
  const st = ensureModPublishState();
  const curId = st.rawInput ? (st.currentId || '') : (document.getElementById('modPubPluginSelect')?.value || st.currentId || '');
  if (curId || st.rawInput) void inspectModForPublish(curId, { autoFix: false, persistChanges: false, useFormPatch: true });
});
document.getElementById('modPubAutoFixBtn')?.addEventListener?.('click', async () => {
  const st = ensureModPublishState();
  const curId = st.rawInput ? (st.currentId || '') : (document.getElementById('modPubPluginSelect')?.value || st.currentId || '');
  if (!curId && !st.rawInput) return;
  const r = await inspectModForPublish(curId, { autoFix: true, persistChanges: !st.rawInput, useFormPatch: true });
  if (r?.ok) {
    showConsoleToast(`已为 ${r.id || curId || '所选插件包'} 自动补齐标准目录清单与权限声明`);
  }
});
document.getElementById('modPubRepo')?.addEventListener?.('input', (ev) => {
  if (ev.target?.dataset) ev.target.dataset.userEdited = '1';
});
document.getElementById('modPubMode')?.addEventListener?.('change', (ev) => {
  if (ev.target?.dataset) ev.target.dataset.userEdited = '1';
});
document.getElementById('modPubVerifyBtn')?.addEventListener?.('click', () => {
  void verifyModGithubAuth();
});
document.getElementById('modPubClearTokenBtn')?.addEventListener?.('click', async () => {
  const r = await api('/api/extensions/market/publish-config', 'POST', { clearToken: true });
  if (r?.ok) {
    updateModPublishAuthUi(r);
    showConsoleToast('已清除本机保存的 GitHub Token');
  }
});
document.getElementById('modPubExportZipBtn')?.addEventListener?.('click', () => {
  void exportModZipPackage({ openIssuePage: false });
});
document.getElementById('modPubWebIssueBtn')?.addEventListener?.('click', () => {
  void exportModZipPackage({ openIssuePage: true });
});
document.getElementById('modPubSubmitBtn')?.addEventListener?.('click', () => {
  void submitModToGithub({ allowVersionBumpPrompt: true });
});
