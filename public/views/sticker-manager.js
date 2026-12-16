// ── 表情包可视化管理、官方表情包商店与颜文字设置（自 updater-shared.js 拆分解耦） ──

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error(`读取 ${file.name} 失败`));
    reader.readAsDataURL(file);
  });
}

async function uploadStickerBatchFiles(fileList) {
  const outEl = document.getElementById('stickerOpsResult');
  const rawFiles = Array.from(fileList || []).filter((f) => f && f.size > 0).slice(0, 30);
  if (!rawFiles.length) return;
  const pack = (document.getElementById('stickerBatchPack')?.value || 'custom').trim() || 'custom';
  if (outEl) outEl.innerHTML = `<span class="meta">正在校验并计算 ${rawFiles.length} 张表情的 MD5 + dHash 指纹…</span>`;
  try {
    const payloadFiles = await Promise.all(rawFiles.map(async (f) => ({
      name: f.name,
      dataBase64: await readFileAsBase64(f),
    })));
    const r = await api('/api/stickers/batch-import', 'POST', { pack, files: payloadFiles });
    if (r?.ok) {
      const skippedHtml = (r.skipped || []).map((s) => `<li><code>${esc(s.name)}</code>：${esc(s.reason)}${s.duplicateOf ? ' → 重复于 ' + esc(s.duplicateOf) : ''}</li>`).join('');
      if (outEl) {
        outEl.innerHTML = `<div class="meta ok">✅ 批量入库完成（分组 <b>${esc(r.pack)}</b>）：成功 <b>${r.importedCount}</b> 张，跳过 <b>${r.skippedCount}</b> 张（总库存 ${r.total || 0} 条）</div>`
          + (skippedHtml ? `<ul style="margin:6px 0 0 18px;font-size:12px">${skippedHtml}</ul>` : '');
      }
      showConsoleToast(`成功入库 ${r.importedCount} 张表情包`);
      if (typeof loadStickerManager === 'function') void loadStickerManager({ page: 1 });
    } else if (outEl) {
      outEl.innerHTML = `<span class="meta err">❌ ${esc(r?.error || '入库失败')}</span>`;
    }
  } catch (err) {
    if (outEl) outEl.innerHTML = `<span class="meta err">❌ ${esc(err?.message ?? err)}</span>`;
  }
}

async function runStickerDedup(dryRun) {
  const outEl = document.getElementById('stickerOpsResult');
  if (!dryRun && !(await uiConfirm('确认清理检测到的 dHash/MD5 重复表情吗？仅会删除用户本地重复图片，内置表情不会被删改。'))) return;
  if (outEl) outEl.innerHTML = `<span class="meta">${dryRun ? '正在扫描表情包 MD5 与 dHash 相似度…' : '正在清理重复表情…'}</span>`;
  try {
    const r = await api('/api/stickers/dedup-scan', 'POST', { dryRun, maxDistance: 6 });
    if (!r?.ok) {
      if (outEl) outEl.innerHTML = `<span class="meta err">❌ ${esc(r?.error || '扫描失败')}</span>`;
      return;
    }
    const groupsHtml = (r.groups || []).slice(0, 12).map((g) => {
      const dups = (g.duplicates || []).map((d) => `<code>${esc(d.id)}</code>(${esc(d.reason)}, d=${d.distance})`).join('、');
      return `<li>保留 <code>${esc(g.keepId)}</code>（${esc(g.keepDesc)}） ← 重复：${dups}</li>`;
    }).join('');
    if (outEl) {
      outEl.innerHTML = `<div class="meta ok">🔍 扫描 ${r.totalScanned} 条（补算指纹 ${r.hashedCount || 0} 条），检出重复 <b>${r.totalDuplicates}</b> 条`
        + (dryRun ? '（预检模式，未删文件）' : `，已清理条目 ${r.removedCount} 条 / 本地文件 ${r.removedFiles} 个`)
        + `</div>`
        + (groupsHtml ? `<ul style="margin:6px 0 0 18px;font-size:12px">${groupsHtml}</ul>` : '');
    }
    if (!dryRun && r.removedCount > 0 && typeof loadStickerManager === 'function') void loadStickerManager();
  } catch (err) {
    if (outEl) outEl.innerHTML = `<span class="meta err">❌ ${esc(err?.message ?? err)}</span>`;
  }
}

document.getElementById('stickerBatchPickBtn')?.addEventListener('click', () => {
  document.getElementById('stickerBatchFileInput')?.click();
});
document.getElementById('stickerBatchFileInput')?.addEventListener('change', (ev) => {
  void uploadStickerBatchFiles(ev.target.files);
  ev.target.value = '';
});
(() => {
  const dz = document.getElementById('stickerDropZone');
  if (!dz) return;
  dz.addEventListener('click', () => document.getElementById('stickerBatchFileInput')?.click());
  dz.addEventListener('dragover', (ev) => { ev.preventDefault(); dz.style.borderColor = 'var(--accent)'; });
  dz.addEventListener('dragleave', () => { dz.style.borderColor = 'var(--border-subtle)'; });
  dz.addEventListener('drop', (ev) => {
    ev.preventDefault();
    dz.style.borderColor = 'var(--border-subtle)';
    if (ev.dataTransfer?.files?.length) void uploadStickerBatchFiles(ev.dataTransfer.files);
  });
})();
document.getElementById('stickerDedupScanBtn')?.addEventListener('click', () => void runStickerDedup(true));
document.getElementById('stickerDedupCleanBtn')?.addEventListener('click', () => void runStickerDedup(false));
document.getElementById('stickerAutoTagBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  const outEl = document.getElementById('stickerOpsResult');
  if (outEl) outEl.innerHTML = '<span class="meta">正在批量补全缺少备注/标签的表情…</span>';
  try {
    const r = await api('/api/stickers/auto-tag', 'POST', { limit: 30 });
    if (r?.ok) {
      const sample = (r.updated || []).slice(0, 10).map((u) => `<li><code>${esc(u.id)}</code> → [${esc((u.tags || []).join(', '))}] ${esc(u.localNote)}</li>`).join('');
      if (outEl) {
        outEl.innerHTML = `<div class="meta ok">🏷️ 扫描 ${r.scanned} 条，待补标 ${r.candidates} 条，已自动打标 <b>${r.updatedCount}</b> 条</div>`
          + (sample ? `<ul style="margin:6px 0 0 18px;font-size:12px">${sample}</ul>` : '');
      }
      showConsoleToast(`已自动打标 ${r.updatedCount} 条表情`);
      if (r.updatedCount > 0 && typeof loadStickerManager === 'function') void loadStickerManager();
    } else if (outEl) {
      outEl.innerHTML = `<span class="meta err">❌ ${esc(r?.error || '自动打标失败')}</span>`;
    }
  } finally {
    this.disabled = false;
  }
});

function attachStickerImageThumb(imgEl, id) {
  if (!imgEl || !id) return;
  imgEl.dataset.stickerId = String(id);
  imgEl.dataset.fallbackTried = '';
  const cached = stickerDataUrlCache.get(id);
  if (cached) {
    imgEl.src = cached;
    return;
  }
  const loadViaApi = () => {
    if (imgEl.dataset.fallbackTried === '1') return;
    imgEl.dataset.fallbackTried = '1';
    let task = stickerImageInflightMap.get(id);
    if (!task) {
      task = fetchChunkedImageDataUrl(`/api/stickers/image?id=${encodeURIComponent(id)}&format=json`)
        .finally(() => { stickerImageInflightMap.delete(id); });
      stickerImageInflightMap.set(id, task);
    }
    void task.then((r) => {
      if (r?.ok && r.dataUrl) {
        if (stickerDataUrlCache.size >= 200) {
          const oldestKey = stickerDataUrlCache.keys().next().value;
          if (oldestKey !== undefined) stickerDataUrlCache.delete(oldestKey);
        }
        stickerDataUrlCache.set(id, r.dataUrl);
        if (imgEl.dataset.stickerId === String(id)) {
          imgEl.src = r.dataUrl;
        }
      }
    }).catch(() => {});
  };
  if (window.__CAT_MCP_APP__ || window.__CAT_SIDECAR__?.embedded) {
    loadViaApi();
    return;
  }
  imgEl.addEventListener('error', loadViaApi, { once: true });
  imgEl.src = buildStickerImageSrc(id);
}

function updateStickerSelBadge() {
  const el = document.getElementById('stickerSelCount');
  if (el) el.textContent = `已选 ${stickerMgrSelectedIds.size} 张`;
}

function renderStickerPackChips(data) {
  const chipsEl = document.getElementById('stickerPackChips');
  const packSel = document.getElementById('stickerFilterPack');
  const packs = Array.isArray(data?.packs) ? data.packs : [];
  if (packSel) {
    const prev = packSel.value || 'all';
    packSel.innerHTML = '<option value="all">全部分组</option>'
      + packs.map((p) => `<option value="${esc(p.name)}">${esc(p.name)} (${p.enabled}/${p.total})</option>`).join('');
    if ([...packSel.options].some((o) => o.value === prev)) packSel.value = prev;
  }
  if (!chipsEl) return;
  if (!packs.length) {
    chipsEl.innerHTML = '<span class="meta">暂无分组</span>';
    return;
  }
  chipsEl.replaceChildren();
  for (const p of packs) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `small${p.packDisabled ? '' : ' primary'}`;
    btn.title = p.packDisabled ? '点击启用整个分组' : '点击禁用整个分组（不改代码目录，热更新保留）';
    btn.textContent = `${p.packDisabled ? '⏸ ' : '✅ '}${p.name} (${p.enabled}/${p.total})`;
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const r = await api('/api/stickers/batch-action', 'POST', {
          action: 'togglePack',
          pack: p.name,
          enabled: p.packDisabled,
        });
        if (r?.ok) {
          showConsoleToast(`${p.packDisabled ? '✅ 已启用' : '⏸ 已禁用'}分组「${p.name}」`);
          await loadStickerManager();
        } else {
          showConsoleToast('❌ ' + (r?.error || '切换分组失败'));
        }
      } finally {
        btn.disabled = false;
      }
    });
    chipsEl.appendChild(btn);
  }
}

function openStickerEditModal(item) {
  const overlay = document.getElementById('stickerEditModalOverlay');
  if (!overlay || !item) return;
  overlay.dataset.editId = item.id;
  overlay.dataset.origPack = item.pack || '';
  overlay.dataset.origDesc = item.desc || '';
  overlay.dataset.origLocalNote = item.localNote || '';
  overlay.dataset.origTags = Array.isArray(item.tags) ? item.tags.join(', ') : '';
  overlay.dataset.origUsage = item.usage || '';
  const img = document.getElementById('stickerEditPreview');
  if (img) attachStickerImageThumb(img, item.id);
  const meta = document.getElementById('stickerEditMeta');
  if (meta) {
    const originName = item.origin === 'builtin' ? '内置表情' : (item.origin === 'user' ? '用户导入' : 'QQ 收藏');
    meta.textContent = `${originName} · ${item.id} · 已用 ${Number(item.useCount) || 0} 次`;
  }
  const en = document.getElementById('stickerEditEnabled');
  if (en) en.checked = item.disabled !== true;
  const pk = document.getElementById('stickerEditPack');
  if (pk) pk.value = item.pack || '';
  const ds = document.getElementById('stickerEditDesc');
  if (ds) ds.value = item.desc || '';
  const ln = document.getElementById('stickerEditLocalNote');
  if (ln) ln.value = item.localNote || '';
  const tg = document.getElementById('stickerEditTags');
  if (tg) tg.value = Array.isArray(item.tags) ? item.tags.join(', ') : '';
  const us = document.getElementById('stickerEditUsage');
  if (us) us.value = item.usage || '';
  const resetBtn = document.getElementById('stickerEditResetBtn');
  if (resetBtn) resetBtn.hidden = item.origin !== 'builtin';
  overlay.classList.add('open');
}

function closeStickerEditModal() {
  const overlay = document.getElementById('stickerEditModalOverlay');
  if (!overlay) return;
  overlay.classList.remove('open');
  delete overlay.dataset.editId;
  delete overlay.dataset.origPack;
  delete overlay.dataset.origDesc;
  delete overlay.dataset.origLocalNote;
  delete overlay.dataset.origTags;
  delete overlay.dataset.origUsage;
}

var __stickerGridLastSig = '';

function syncStickerGridSelectionInPlace(grid) {
  if (!grid || typeof grid.querySelectorAll !== 'function') return;
  grid.querySelectorAll('.sticker-mgr-card').forEach((card) => {
    const sid = card.dataset?.stickerId || '';
    const on = Boolean(sid && stickerMgrSelectedIds.has(sid));
    card.classList.toggle('is-selected', on);
    const chk = card.querySelector('input.sticker-select-check');
    if (chk) chk.checked = on;
  });
}

function renderStickerManageGrid(data) {
  const grid = document.getElementById('stickerManageGrid');
  const pager = document.getElementById('stickerManagePager');
  const statsEl = document.getElementById('stickerManageStats');
  if (!grid) return;

  const st = data?.stats || {};
  if (statsEl) {
    const builtinOffHint = data?.includeBuiltinStickers === false ? ' · ⚠ 全局内置总开关当前已关闭' : '';
    statsEl.textContent = `总计 ${st.total || 0} 张（启用 ${st.enabled || 0} / 禁用 ${st.disabled || 0} · 内置 ${st.builtin || 0} / 用户 ${st.user || 0} / QQ ${st.qq || 0}）${builtinOffHint}`;
  }

  const items = Array.isArray(data?.items) ? data.items : [];
  if (!items.length) {
    __stickerGridLastSig = 'empty';
    grid.innerHTML = `<div style="grid-column:1/-1">${renderAppleEmptyState({ icon: 'photo', title: '当前筛选条件下没有匹配的表情', compact: false })}</div>`;
  } else {
    const nextSig = JSON.stringify([
      data?.page || 1,
      data?.total || 0,
      Boolean(data?.includeBuiltinStickers),
      items.map((x) => [x.id, Boolean(x.disabled), Boolean(x.packDisabled), Boolean(x.effectiveDisabled), x.desc || '', x.pack || '', Number(x.useCount) || 0, (x.tags || []).join(',')]),
    ]);
    // 当数据与分页未变（如全选/取消选择或切回表情包标签），原地同步勾选框，绝不销毁重建 36 张图片节点引发重新解码掉帧
    if (__stickerGridLastSig === nextSig && grid.children && grid.children.length === items.length) {
      syncStickerGridSelectionInPlace(grid);
      updateStickerSelBadge();
      return;
    }
    __stickerGridLastSig = nextSig;
    const frag = typeof document.createDocumentFragment === 'function' ? document.createDocumentFragment() : grid;
    if (frag === grid) grid.replaceChildren();
    for (const item of items) {
      const card = document.createElement('div');
      const isOff = item.effectiveDisabled === true;
      const isSelected = stickerMgrSelectedIds.has(item.id);
      card.className = `sticker-mgr-card${isSelected ? ' is-selected' : ''}`;
      card.dataset.stickerId = String(item.id || '');
      card.style.cssText = `display:flex;flex-direction:column;gap:6px;padding:10px;border-radius:12px;border:1px solid var(--border-subtle);background:var(--surface-sunken);opacity:${isOff ? '0.62' : '1'}`;

      const topRow = document.createElement('div');
      topRow.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:6px';
      const chkLabel = document.createElement('label');
      chkLabel.style.cssText = 'display:inline-flex;align-items:center;gap:6px;margin:0;cursor:pointer;font-size:11.5px';
      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.className = 'sticker-select-check';
      chk.dataset.stickerSelect = '1';
      chk.title = '勾选以批量操作';
      chk.setAttribute('aria-label', `勾选表情 ${item.desc || item.id}`);
      chk.checked = isSelected;
      chk.addEventListener('change', () => {
        if (chk.checked) stickerMgrSelectedIds.add(item.id);
        else stickerMgrSelectedIds.delete(item.id);
        card.classList.toggle('is-selected', chk.checked);
        updateStickerSelBadge();
      });
      const originLabel = item.origin === 'builtin' ? '内置' : (item.origin === 'user' ? '导入' : 'QQ');
      chkLabel.append(chk, document.createTextNode(`${originLabel} · ${item.pack || '-'}`));

      const statusBadge = document.createElement('span');
      statusBadge.className = `pill ${isOff ? '' : 'g'}`;
      statusBadge.style.fontSize = '11px';
      statusBadge.textContent = item.packDisabled ? '组禁' : (item.disabled ? '已禁' : '启用');
      topRow.append(chkLabel, statusBadge);

      const imgBox = document.createElement('div');
      imgBox.style.cssText = 'height:92px;display:flex;align-items:center;justify-content:center;background:var(--surface);border-radius:8px;overflow:hidden;cursor:pointer';
      imgBox.title = '点击编辑此表情';
      imgBox.addEventListener('click', () => openStickerEditModal(item));
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.decoding = 'async';
      attachStickerImageThumb(img, item.id);
      img.alt = item.desc || item.id;
      img.style.cssText = 'max-width:100%;max-height:88px;object-fit:contain';
      imgBox.appendChild(img);

      const title = document.createElement('div');
      title.style.cssText = 'font-size:12px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
      title.title = item.desc || item.localNote || item.id;
      title.textContent = item.desc || item.localNote || item.id;

      const sub = document.createElement('div');
      sub.className = 'meta';
      sub.style.cssText = 'font-size:11px;min-height:16px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
      const tagTxt = Array.isArray(item.tags) && item.tags.length ? item.tags.slice(0, 4).join(' / ') : '无标签';
      sub.textContent = `${tagTxt} · 用${Number(item.useCount) || 0}次`;

      const ops = document.createElement('div');
      ops.className = 'row';
      ops.style.cssText = 'gap:4px;margin-top:auto';
      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'small';
      toggleBtn.textContent = item.disabled ? '▶ 启用' : '⏸ 禁用';
      toggleBtn.addEventListener('click', async () => {
        toggleBtn.disabled = true;
        try {
          const r = await api('/api/stickers/update', 'POST', { id: item.id, disabled: !item.disabled });
          if (r?.ok) void loadStickerManager();
          else showConsoleToast('❌ ' + (r?.error || '操作失败'));
        } finally {
          toggleBtn.disabled = false;
        }
      });
      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'small';
      editBtn.textContent = '✎ 编辑';
      editBtn.addEventListener('click', () => openStickerEditModal(item));

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'small is-subtle-danger';
      delBtn.textContent = item.origin === 'builtin' ? '隐藏' : '删除';
      delBtn.title = item.origin === 'builtin' ? '内置表情不可删源文件，点击转为持久化隐藏' : '删除此表情';
      delBtn.addEventListener('click', async () => {
        const msg = item.origin === 'builtin'
          ? `确定隐藏内置表情「${item.desc || item.id}」吗？可在已禁用列表随时恢复，热更新不会丢失。`
          : `确定删除表情「${item.desc || item.id}」吗？`;
        if (!(await uiConfirm(msg))) return;
        delBtn.disabled = true;
        try {
          const r = await api('/api/stickers/delete', 'POST', { id: item.id });
          if (r?.ok) {
            stickerMgrSelectedIds.delete(item.id);
            showConsoleToast(r.message || '已处理该表情');
            void loadStickerManager();
          } else {
            showConsoleToast('❌ ' + (r?.error || '删除失败'));
          }
        } finally {
          delBtn.disabled = false;
        }
      });

      ops.append(toggleBtn, editBtn, delBtn);
      card.append(topRow, imgBox, title, sub, ops);
      frag.appendChild(card);
    }
    if (frag !== grid) {
      withPreservedScroll(grid, () => {
        grid.replaceChildren(frag);
      });
    }
  }

  if (pager) {
    const page = Number(data?.page) || 1;
    const totalPages = Number(data?.totalPages) || 1;
    pager.innerHTML = `<span class="meta">当前筛选共 ${data?.total || 0} 条 · 第 ${page} / ${totalPages} 页</span>`
      + '<div class="row" style="gap:6px">'
      + `<button type="button" class="small" id="stickerPrevPageBtn"${page <= 1 ? ' disabled' : ''}>上一页</button>`
      + `<button type="button" class="small" id="stickerNextPageBtn"${page >= totalPages ? ' disabled' : ''}>下一页</button>`
      + '</div>';
    document.getElementById('stickerPrevPageBtn')?.addEventListener('click', () => void loadStickerManager({ page: Math.max(1, page - 1) }));
    document.getElementById('stickerNextPageBtn')?.addEventListener('click', () => void loadStickerManager({ page: Math.min(totalPages, page + 1) }));
  }
  updateStickerSelBadge();
}

let officialPacksReqSeq = 0;

function formatOfficialPackBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '';
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${Math.round(n)} B`;
}

function renderOfficialStickerPacks(data) {
  const grid = document.getElementById('officialStickerPacksGrid');
  if (!grid) return;
  const packs = Array.isArray(data?.packs) ? data.packs : [];
  const installingSet = new Set(Array.isArray(data?.installing) ? data.installing : []);
  if (!packs.length) {
    grid.innerHTML = '<div class="meta">暂无可下载的官方扩展表情包</div>';
    return;
  }
  grid.replaceChildren();
  for (const pack of packs) {
    const card = document.createElement('div');
    card.className = 'official-pack-card';
    card.style.cssText = 'display:flex;flex-direction:column;gap:8px;padding:12px;border-radius:10px;border:1px solid var(--border-subtle);background:var(--surface)';

    const top = document.createElement('div');
    top.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap';
    const titleWrap = document.createElement('div');
    titleWrap.style.cssText = 'display:flex;align-items:center;gap:6px;flex-wrap:wrap';
    const title = document.createElement('strong');
    title.style.fontSize = '13.5px';
    title.textContent = pack.name || pack.id;
    const idCode = document.createElement('code');
    idCode.style.fontSize = '11px';
    idCode.textContent = `${pack.id} · v${pack.version || '1.0.0'}`;
    titleWrap.append(title, idCode);

    const badge = document.createElement('span');
    const isBusy = installingSet.has(pack.id);
    if (isBusy) {
      badge.className = 'pill b';
      badge.textContent = '⏳ 下载中…';
    } else if (pack.installed) {
      badge.className = pack.packDisabled ? 'pill y' : 'pill g';
      badge.textContent = pack.packDisabled
        ? `⏸ 已安装 (${pack.installedCount} 张 · 组已禁)`
        : `✅ 已安装 (${pack.installedCount} 张)`;
    } else {
      badge.className = 'pill';
      badge.textContent = `未安装 · ${pack.count || 0} 张`;
    }
    top.append(titleWrap, badge);

    const desc = document.createElement('div');
    desc.className = 'meta';
    desc.style.lineHeight = '1.5';
    desc.textContent = pack.description || '';

    const metaLine = document.createElement('div');
    metaLine.className = 'meta';
    metaLine.style.fontSize = '11.5px';
    const sizeText = pack.installed && pack.bytesOnDisk > 0
      ? `本地占用 ${formatOfficialPackBytes(pack.bytesOnDisk)}`
      : (pack.archiveBytes > 0 ? `下载包约 ${formatOfficialPackBytes(pack.archiveBytes)}` : '');
    const tagPart = Array.isArray(pack.tags) && pack.tags.length ? `标签：${pack.tags.join(' / ')}` : '';
    metaLine.textContent = [sizeText, tagPart, pack.license ? `许可：${pack.license}` : ''].filter(Boolean).join(' · ');

    const actions = document.createElement('div');
    actions.className = 'row';
    actions.style.cssText = 'gap:8px;margin-top:auto;flex-wrap:wrap;align-items:center';

    const dlBtn = document.createElement('button');
    dlBtn.type = 'button';
    dlBtn.className = pack.installed && !pack.hasUpdate ? 'small' : 'small primary';
    dlBtn.disabled = isBusy;
    dlBtn.textContent = isBusy
      ? '⏳ 正在下载解压…'
      : (pack.installed
        ? (pack.hasUpdate ? `⬆ 更新至 v${pack.version}` : '🔄 重新下载覆盖')
        : `⬇ 一键下载安装 (${pack.count || 0}张)`);
    dlBtn.addEventListener('click', async () => {
      const msgEl = document.getElementById('officialStickerPacksMsg');
      dlBtn.disabled = true;
      const origText = dlBtn.textContent;
      dlBtn.textContent = '⏳ 正在从 GitHub 下载并校验解压…';
      if (msgEl) {
        msgEl.textContent = `⏳ 正在下载官方扩展表情包「${pack.name}」（约 ${formatOfficialPackBytes(pack.archiveBytes) || '数 MB'}，受系统代理自动加速），请稍候…`;
        msgEl.className = 'meta';
      }
      try {
        const r = await api('/api/stickers/official-packs/install', 'POST', { packId: pack.id });
        if (r?.ok) {
          if (msgEl) {
            msgEl.textContent = `✅ 已安装「${r.name || pack.name}」共 ${r.installedCount} 张表情（含精修情绪标签），已存入独立数据目录永久保留！`;
            msgEl.className = 'meta ok';
          }
          showConsoleToast(`🎉 已安装「${r.name || pack.name}」（${r.installedCount} 张）`);
          if (Array.isArray(r.packs)) renderOfficialStickerPacks({ packs: r.packs });
          else void loadOfficialStickerPacks();
          await loadStickerManager({ page: 1 });
        } else {
          if (msgEl) {
            msgEl.textContent = `❌ 安装「${pack.name}」失败：${r?.error || '未知错误'}`;
            msgEl.className = 'meta err';
          }
          showConsoleToast('❌ ' + (r?.error || '下载安装失败'));
          dlBtn.disabled = false;
          dlBtn.textContent = origText;
        }
      } catch (err) {
        if (msgEl) {
          msgEl.textContent = `❌ 安装「${pack.name}」失败：${err?.message ?? err}`;
          msgEl.className = 'meta err';
        }
        showConsoleToast('❌ ' + (err?.message ?? err));
        dlBtn.disabled = false;
        dlBtn.textContent = origText;
      }
    });
    actions.appendChild(dlBtn);

    if (pack.installed) {
      const filterBtn = document.createElement('button');
      filterBtn.type = 'button';
      filterBtn.className = 'small';
      filterBtn.textContent = '🔍 查看此包表情';
      filterBtn.addEventListener('click', () => {
        const packSel = document.getElementById('stickerFilterPack');
        const srcSel = document.getElementById('stickerFilterSource');
        if (srcSel) srcSel.value = 'all';
        if (packSel && [...packSel.options].some((o) => o.value === pack.id)) {
          packSel.value = pack.id;
        }
        void loadStickerManager({ page: 1 });
      });
      actions.appendChild(filterBtn);

      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'small is-subtle-danger';
      rmBtn.disabled = isBusy;
      rmBtn.textContent = '卸载扩展包';
      rmBtn.addEventListener('click', async () => {
        if (!(await uiConfirm(`确定从本地独立数据目录卸载扩展表情包「${pack.name} (${pack.installedCount} 张)」吗？卸载后随时可重新一键下载。`))) return;
        rmBtn.disabled = true;
        const msgEl = document.getElementById('officialStickerPacksMsg');
        try {
          const r = await api('/api/stickers/official-packs/uninstall', 'POST', { packId: pack.id });
          if (r?.ok) {
            const packSel = document.getElementById('stickerFilterPack');
            if (packSel && packSel.value === pack.id) packSel.value = 'all';
            if (msgEl) {
              msgEl.textContent = `🗑 已卸载「${pack.name}」，释放本地空间 ${formatOfficialPackBytes(r.freedBytes) || '0 B'}`;
              msgEl.className = 'meta ok';
            }
            showConsoleToast(`🗑 已卸载扩展包「${pack.name}」`);
            if (Array.isArray(r.packs)) renderOfficialStickerPacks({ packs: r.packs });
            else void loadOfficialStickerPacks();
            await loadStickerManager({ page: 1 });
          } else {
            if (msgEl) {
              msgEl.textContent = '❌ ' + (r?.error || '卸载失败');
              msgEl.className = 'meta err';
            }
            showConsoleToast('❌ ' + (r?.error || '卸载失败'));
          }
        } finally {
          rmBtn.disabled = false;
        }
      });
      actions.appendChild(rmBtn);
    }

    card.append(top, desc, metaLine, actions);
    grid.appendChild(card);
  }
}

async function loadOfficialStickerPacks({ refreshRemote = false } = {}) {
  const grid = document.getElementById('officialStickerPacksGrid');
  if (!grid) return;
  const seq = ++officialPacksReqSeq;
  try {
    const qs = refreshRemote ? '?refresh=1' : '';
    const r = await api(`/api/stickers/official-packs${qs}`);
    if (seq !== officialPacksReqSeq || !r?.ok) return;
    renderOfficialStickerPacks(r);
  } catch (err) {
    if (seq === officialPacksReqSeq) {
      grid.innerHTML = `<div class="meta err">读取官方表情包商店失败：${esc(err?.message ?? err)}</div>`;
    }
  }
}

document.getElementById('officialPacksRefreshBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  try {
    await loadOfficialStickerPacks({ refreshRemote: true });
    showConsoleToast('📦 已刷新官方扩展表情包商店目录');
  } finally {
    this.disabled = false;
  }
});

async function loadStickerManager({ page } = {}) {
  const grid = document.getElementById('stickerManageGrid');
  if (!grid) return;
  void loadOfficialStickerPacks({ refreshRemote: false });
  if (typeof page === 'number' && page >= 1) stickerMgrPage = page;
  const seq = ++stickerMgrReqSeq;
  const q = new URLSearchParams({
    source: document.getElementById('stickerFilterSource')?.value || 'all',
    pack: document.getElementById('stickerFilterPack')?.value || 'all',
    status: document.getElementById('stickerFilterStatus')?.value || 'all',
    query: (document.getElementById('stickerFilterQuery')?.value || '').trim(),
    page: String(stickerMgrPage),
    pageSize: '36',
  });
  try {
    const r = await api(`/api/stickers/manage?${q.toString()}`);
    if (seq !== stickerMgrReqSeq || !r?.ok) return;
    stickerMgrLastData = r;
    stickerMgrPage = r.page || 1;
    renderStickerPackChips(r);
    renderStickerManageGrid(r);
  } catch (err) {
    if (seq === stickerMgrReqSeq) {
      grid.innerHTML = `<div class="meta err">加载表情库失败：${esc(err?.message ?? err)}</div>`;
    }
  }
}

document.getElementById('stickerManageRefreshBtn')?.addEventListener('click', () => void loadStickerManager());
for (const id of ['stickerFilterSource', 'stickerFilterPack', 'stickerFilterStatus']) {
  document.getElementById(id)?.addEventListener('change', () => void loadStickerManager({ page: 1 }));
}
document.getElementById('stickerFilterQuery')?.addEventListener('input', () => {
  if (stickerMgrQueryTimer) clearTimeout(stickerMgrQueryTimer);
  stickerMgrQueryTimer = setTimeout(() => void loadStickerManager({ page: 1 }), 220);
});
document.getElementById('stickerSelectAllBtn')?.addEventListener('click', () => {
  for (const item of stickerMgrLastData?.items || []) stickerMgrSelectedIds.add(item.id);
  if (stickerMgrLastData) renderStickerManageGrid(stickerMgrLastData);
});
document.getElementById('stickerClearSelBtn')?.addEventListener('click', () => {
  stickerMgrSelectedIds.clear();
  if (stickerMgrLastData) renderStickerManageGrid(stickerMgrLastData);
});

async function runStickerBatchManage(action, extra = {}) {
  const ids = [...stickerMgrSelectedIds];
  if (!ids.length) {
    showConsoleToast('请先勾选至少一张表情');
    return;
  }
  const r = await api('/api/stickers/batch-action', 'POST', { action, ids, ...extra });
  if (r?.ok) {
    if (action === 'delete') stickerMgrSelectedIds.clear();
    showConsoleToast(`✅ 批量操作完成，共处理 ${r.changedCount || ids.length} 张`);
    await loadStickerManager();
  } else {
    showConsoleToast('❌ ' + (r?.error || '批量操作失败'));
  }
}

document.getElementById('stickerBatchEnableBtn')?.addEventListener('click', () => void runStickerBatchManage('enable'));
document.getElementById('stickerBatchDisableBtn')?.addEventListener('click', () => void runStickerBatchManage('disable'));
document.getElementById('stickerBatchPackBtn')?.addEventListener('click', async () => {
  if (!stickerMgrSelectedIds.size) { showConsoleToast('请先勾选至少一张表情'); return; }
  const pack = await uiPrompt('请输入目标分组名称（例如 custom / meme / favorite）：', 'custom');
  if (pack && pack.trim()) void runStickerBatchManage('setPack', { pack: pack.trim() });
});
document.getElementById('stickerBatchDeleteBtn')?.addEventListener('click', async () => {
  if (!stickerMgrSelectedIds.size) { showConsoleToast('请先勾选至少一张表情'); return; }
  if (!(await uiConfirm(`确定批量处理已勾选的 ${stickerMgrSelectedIds.size} 张表情吗？用户导入/QQ 收藏将移除，内置表情将自动转为持久化禁用。`))) return;
  void runStickerBatchManage('delete');
});

document.getElementById('stickerEditCancelBtn')?.addEventListener('click', closeStickerEditModal);
document.getElementById('stickerEditModalOverlay')?.addEventListener('click', (ev) => {
  if (ev.target === ev.currentTarget) closeStickerEditModal();
});
document.getElementById('stickerEditSaveBtn')?.addEventListener('click', async function () {
  const overlay = document.getElementById('stickerEditModalOverlay');
  const id = overlay?.dataset?.editId;
  if (!id) return;
  this.disabled = true;
  try {
    const patch = {
      id,
      disabled: !(document.getElementById('stickerEditEnabled')?.checked !== false),
    };
    const packVal = document.getElementById('stickerEditPack')?.value?.trim() ?? '';
    const descVal = document.getElementById('stickerEditDesc')?.value ?? '';
    const localNoteVal = document.getElementById('stickerEditLocalNote')?.value ?? '';
    const tagsVal = document.getElementById('stickerEditTags')?.value ?? '';
    const usageVal = document.getElementById('stickerEditUsage')?.value ?? '';
    if (packVal && packVal !== (overlay.dataset.origPack ?? '')) patch.pack = packVal;
    if (descVal !== (overlay.dataset.origDesc ?? '')) patch.desc = descVal;
    if (localNoteVal !== (overlay.dataset.origLocalNote ?? '')) patch.localNote = localNoteVal;
    if (tagsVal !== (overlay.dataset.origTags ?? '')) patch.tags = tagsVal;
    if (usageVal !== (overlay.dataset.origUsage ?? '')) patch.usage = usageVal;
    const r = await api('/api/stickers/update', 'POST', patch);
    if (r?.ok) {
      closeStickerEditModal();
      showConsoleToast('✅ 表情信息已更新');
      await loadStickerManager();
    } else {
      showConsoleToast('❌ ' + (r?.error || '保存失败'));
    }
  } finally {
    this.disabled = false;
  }
});
document.getElementById('stickerEditResetBtn')?.addEventListener('click', async function () {
  const overlay = document.getElementById('stickerEditModalOverlay');
  const id = overlay?.dataset?.editId;
  if (!id) return;
  this.disabled = true;
  try {
    const r = await api('/api/stickers/update', 'POST', { id, resetBuiltin: true });
    if (r?.ok) {
      closeStickerEditModal();
      showConsoleToast('↩ 已恢复该内置表情默认设定并启用');
      await loadStickerManager();
    } else {
      showConsoleToast('❌ ' + (r?.error || '恢复失败'));
    }
  } finally {
    this.disabled = false;
  }
});

// ── 颜文字发送开关与频率设置 ──────────────────────────────────────────────
function syncKaomojiProbUi(rawVal) {
  const enabled = document.getElementById('kaomojiEnabled')?.checked === true;
  const n = Number(rawVal);
  const prob = Number.isFinite(n) ? Math.min(1, Math.max(0, Math.round(n * 100) / 100)) : 0.3;
  const slider = document.getElementById('kaomojiProbSlider');
  const numInput = document.getElementById('kaomojiSendProb');
  const hint = document.getElementById('kaomojiProbHint');
  if (slider) {
    slider.value = String(Math.round(prob * 100));
    slider.disabled = !enabled;
  }
  if (numInput) {
    numInput.value = String(prob);
    numInput.disabled = !enabled;
  }
  if (hint) {
    hint.textContent = enabled ? `${Math.round(prob * 100)}%` : '已关闭 (0%)';
    hint.className = enabled ? 'pill g' : 'pill';
  }
}

async function loadKaomojiConfig() {
  const chk = document.getElementById('kaomojiEnabled');
  if (!chk) return;
  try {
    const r = await api('/api/socialV2/config');
    const km = r?.config?.kaomoji || {};
    chk.checked = km.enabled === true;
    syncKaomojiProbUi(km.sendProbability !== undefined ? km.sendProbability : 0.3);
  } catch {}
}

async function saveKaomojiConfig(btnEl = null) {
  const msgEl = document.getElementById('kaomojiSaveMsg');
  if (btnEl) btnEl.disabled = true;
  if (msgEl) { msgEl.textContent = '保存中…'; msgEl.className = 'meta'; }
  try {
    const enabled = document.getElementById('kaomojiEnabled')?.checked === true;
    const rawProb = Number(document.getElementById('kaomojiSendProb')?.value);
    const sendProbability = Number.isFinite(rawProb)
      ? Math.min(1, Math.max(0, Math.round(rawProb * 100) / 100))
      : 0.3;
    const r = await api('/api/socialV2/config', 'POST', {
      kaomoji: { enabled, sendProbability },
    });
    if (r?.ok) {
      const saved = r.config?.kaomoji || { enabled, sendProbability };
      const chk = document.getElementById('kaomojiEnabled');
      if (chk) chk.checked = saved.enabled === true;
      syncKaomojiProbUi(saved.sendProbability ?? sendProbability);
      if (msgEl) {
        msgEl.textContent = saved.enabled === true
          ? `✅ 已保存（开启 · 频率 ${Math.round((saved.sendProbability ?? sendProbability) * 100)}%）`
          : '✅ 已保存（已关闭颜文字）';
        msgEl.className = 'meta ok';
      }
      showConsoleToast('✨ 颜文字设置已保存并热生效');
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
    if (btnEl) btnEl.disabled = false;
  }
}

document.getElementById('kaomojiEnabled')?.addEventListener('change', () => {
  syncKaomojiProbUi(document.getElementById('kaomojiSendProb')?.value);
});
document.getElementById('kaomojiProbSlider')?.addEventListener('input', function () {
  const prob = Math.min(1, Math.max(0, Number(this.value) / 100));
  syncKaomojiProbUi(prob);
});
document.getElementById('kaomojiSendProb')?.addEventListener('input', function () {
  syncKaomojiProbUi(this.value);
});
document.getElementById('kaomojiSaveBtn')?.addEventListener('click', function () {
  void saveKaomojiConfig(this);
});
