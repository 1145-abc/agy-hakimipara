// ── 发言模式扩展二级页与玩法插件（音乐点歌 / TRPG 骰娘 / 基米求真 / QQ 空间，自 social-v2.js 拆分解耦） ──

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
  if (clipEl) clipEl.value = String(cfg.defaultClipSec ?? 0);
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
    const rawClipStr = String(document.getElementById('v2MusicClipSec')?.value ?? '').trim();
    const parsedClip = rawClipStr === '' ? 0 : Math.round(Number(rawClipStr));
    const clipVal = (!Number.isFinite(parsedClip) || parsedClip <= 0)
      ? 0
      : Math.min(1800, Math.max(15, parsedClip));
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
      `🎧 音轨状态：${a.available ? `✅ 已生成原生收听 MP3（${Math.round((a.bytes || 0) / 1024)}KB，${a.fullTrack ? '整首完整音轨' : `从 ${a.startSec || 0}s 截取 ${a.clipSec || 0}s`}${a.isTrialClip ? ' · 官方试听段' : ''}）` : `⚠️ 无可播音轨（${a.status}）`}`,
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

// ── TRPG 跑团骰娘 & 海豹核心（规则词典 / 牌堆 / 跨群角色卡 / 跑团日志）管理 ────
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
    const copyEl = document.getElementById('v2TrpgCopyPreset');
    if (copyEl) copyEl.value = cfg.copyPreset || 'standard';
    const groupsEl = document.getElementById('v2TrpgAllowGroups');
    if (groupsEl) groupsEl.value = Array.isArray(cfg.allowGroups) ? cfg.allowGroups.join(', ') : '';
    const pill = document.getElementById('v2TrpgStatusPill');
    if (pill) {
      pill.textContent = enabled ? '已启用' : '未启用';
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

function formatSheetAttrSummary(card = {}) {
  const attrPairs = Object.entries(card.attrs || {}).map(([k, v]) => `${k}:${v}`);
  const macroPairs = Object.entries(card.macros || {}).map(([k, v]) => `&${k}=${v}`);
  const merged = [...attrPairs, ...macroPairs];
  return merged.length ? merged.join(' · ') : '（空卡）';
}

async function refreshTrpgSheets() {
  const box = document.getElementById('v2TrpgSheetsList');
  if (!box) return;
  try {
    const r = await api('/api/trpg/sheets');
    const items = Array.isArray(r?.items) ? r.items : [];
    const pcCards = Array.isArray(r?.pcCards) ? r.pcCards : [];
    if (!items.length && !pcCards.length) {
      box.innerHTML = '<span class="meta">暂无已录入的人物卡（群友发送 <code>.st 侦查70 hp12 san60</code>、<code>.pc new 角色名</code> 或用上方网页导卡器粘贴即可录入）。</span>';
      return;
    }
    box.replaceChildren();
    for (const c of pcCards) {
      const row = document.createElement('div');
      row.className = 'wake-monitor-item';
      const top = document.createElement('div');
      top.className = 'wake-monitor-top';
      const title = document.createElement('strong');
      const bindNote = Array.isArray(c.boundSessions) && c.boundSessions.length
        ? ` · 已绑 ${c.boundSessions.length} 群`
        : '';
      title.textContent = `[跨群卡] ${c.name} (QQ ${c.userId}${bindNote})`;
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'small is-subtle-danger';
      delBtn.textContent = '删除跨群卡';
      delBtn.addEventListener('click', async () => {
        await api('/api/trpg/pcs/delete', 'POST', { userId: c.userId, name: c.name });
        void refreshTrpgSheets();
      });
      top.append(title, delBtn);
      const attrs = document.createElement('div');
      attrs.className = 'meta';
      attrs.textContent = formatSheetAttrSummary(c);
      row.append(top, attrs);
      box.appendChild(row);
    }
    for (const s of items) {
      const row = document.createElement('div');
      row.className = 'wake-monitor-item';
      const top = document.createElement('div');
      top.className = 'wake-monitor-top';
      const title = document.createElement('strong');
      const boundLabel = s.boundPcName ? ` [绑定跨群卡:${s.boundPcName}]` : '';
      title.textContent = `${s.name || s.userId}${boundLabel} (${s.sessionKey})`;
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'small is-subtle-danger';
      delBtn.textContent = s.boundPcName ? '解绑本群' : '删除';
      delBtn.addEventListener('click', async () => {
        await api('/api/trpg/sheets/delete', 'POST', { sessionKey: s.sessionKey, userId: s.userId });
        void refreshTrpgSheets();
      });
      top.append(title, delBtn);
      const attrs = document.createElement('div');
      attrs.className = 'meta';
      attrs.textContent = formatSheetAttrSummary(s);
      row.append(top, attrs);
      box.appendChild(row);
    }
  } catch {}
}

function renderTrpgDocsState(data = {}) {
  const packs = Array.isArray(data.packs) ? data.packs : [];
  const totalEntries = Number(data.totalEntries) || packs.reduce((acc, p) => acc + (p.entryCount || 0), 0);
  const msgEl = document.getElementById('v2TrpgDocMsg');
  if (msgEl && totalEntries > 0) {
    msgEl.textContent = `当前已装载 ${packs.length} 个词库 · 共 ${totalEntries} 条规则词条`;
  }
  const box = document.getElementById('v2TrpgDocsList');
  if (!box) return;
  if (!packs.length) {
    box.innerHTML = '<span class="meta">暂无已装载规则词典。</span>';
    return;
  }
  box.replaceChildren();
  for (const p of packs) {
    const row = document.createElement('div');
    row.className = 'wake-monitor-item';
    const top = document.createElement('div');
    top.className = 'wake-monitor-top';
    const title = document.createElement('strong');
    title.textContent = `${p.title || p.fileName} (${p.fileName}${p.builtin ? ' · 内置词库' : ''})`;
    top.appendChild(title);
    if (!p.builtin) {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'small is-subtle-danger';
      delBtn.textContent = '移除词包';
      delBtn.addEventListener('click', async () => {
        const r = await api('/api/trpg/docs/delete', 'POST', { id: p.id });
        if (r?.ok) renderTrpgDocsState(r);
      });
      top.appendChild(delBtn);
    }
    const desc = document.createElement('div');
    desc.className = 'meta';
    desc.textContent = `规则分组：${(p.group || 'custom').toUpperCase()} · 词条数：${p.entryCount || 0} 条`;
    row.append(top, desc);
    box.appendChild(row);
  }
}

async function refreshTrpgDocs() {
  try {
    const r = await api('/api/trpg/docs');
    if (r?.ok) renderTrpgDocsState(r);
  } catch {}
}

async function runTrpgDocSearchFromUi() {
  const q = document.getElementById('v2TrpgDocSearchInput')?.value?.trim() || '';
  const out = document.getElementById('v2TrpgDocSearchResult');
  if (!out) return;
  if (!q) {
    out.hidden = true;
    return;
  }
  out.hidden = false;
  out.textContent = '检索中…';
  try {
    const r = await api(`/api/trpg/docs/search?q=${encodeURIComponent(q)}&limit=5`);
    if (!r?.ok) throw new Error(r?.error || '检索失败');
    const hits = Array.isArray(r.hits) ? r.hits : [];
    if (!hits.length) {
      out.textContent = `未找到与「${q}」匹配的词条（共 ${r.totalDocs || 0} 条词库）。`;
      return;
    }
    out.textContent = hits
      .map((h, i) => `#${i + 1} [${(h.group || '').toUpperCase()}] ${h.title}${h.aliases?.length ? ` (${h.aliases.slice(0, 3).join('/')})` : ''}\n${h.content}`)
      .join('\n\n');
  } catch (err) {
    out.textContent = '检索失败：' + (err?.message ?? err);
  }
}

function renderTrpgDecksState(data = {}) {
  const decks = Array.isArray(data.decks) ? data.decks : [];
  const publicKeys = Array.isArray(data.publicKeys) ? data.publicKeys : [];
  const sel = document.getElementById('v2TrpgDeckKeySelect');
  if (sel && publicKeys.length) {
    const prev = sel.value;
    sel.replaceChildren();
    for (const k of publicKeys) {
      const opt = document.createElement('option');
      opt.value = k;
      opt.textContent = k;
      sel.appendChild(opt);
    }
    if (prev && publicKeys.includes(prev)) sel.value = prev;
  }
  const box = document.getElementById('v2TrpgDecksList');
  if (!box) return;
  if (!decks.length) {
    box.innerHTML = '<span class="meta">暂无已装载牌堆。</span>';
    return;
  }
  box.replaceChildren();
  for (const d of decks) {
    const row = document.createElement('div');
    row.className = 'wake-monitor-item';
    const top = document.createElement('div');
    top.className = 'wake-monitor-top';
    const title = document.createElement('strong');
    title.textContent = `${d.title || d.fileName} (${d.fileName}${d.builtin ? ' · 内置底座' : ''})`;
    top.appendChild(title);
    if (!d.builtin) {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'small is-subtle-danger';
      delBtn.textContent = '移除牌堆';
      delBtn.addEventListener('click', async () => {
        const r = await api('/api/trpg/decks/delete', 'POST', { id: d.id });
        if (r?.ok) renderTrpgDecksState(r);
      });
      top.appendChild(delBtn);
    }
    const desc = document.createElement('div');
    desc.className = 'meta';
    const keysPreview = (d.publicKeys || []).slice(0, 12).join('、');
    const more = (d.publicKeys?.length || 0) > 12 ? ` 等 ${d.publicKeys.length} 组` : '';
    desc.textContent = `公开可抽牌组：${keysPreview || '无'}${more}${d.hiddenKeyCount ? `（含 ${d.hiddenKeyCount} 个内部引用子牌组）` : ''}`;
    row.append(top, desc);
    box.appendChild(row);
  }
}

async function refreshTrpgDecks() {
  try {
    const r = await api('/api/trpg/decks');
    if (r?.ok) renderTrpgDecksState(r);
  } catch {}
}

const TRPG_SPEAKER_PALETTE = ['#2563eb', '#059669', '#d97706', '#7c3aed', '#db2777', '#0891b2', '#4f46e5', '#b45309'];
function pickTrpgSpeakerColor(name = '') {
  let h = 0;
  const s = String(name || '');
  for (let i = 0; i < s.length; i += 1) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return TRPG_SPEAKER_PALETTE[Math.abs(h) % TRPG_SPEAKER_PALETTE.length];
}

async function previewTrpgLogInline(logId, logName = '') {
  const box = document.getElementById('v2TrpgLogPreviewBox');
  if (!box) return;
  const includeOoc = document.getElementById('v2TrpgLogIncludeOoc')?.checked ? '1' : '0';
  box.hidden = false;
  box.textContent = '正在渲染染色剧本预览…';
  try {
    const r = await api(`/api/trpg/logs/export?id=${encodeURIComponent(logId)}&format=json&includeOoc=${includeOoc}`);
    if (!r?.ok || typeof r.content !== 'string') throw new Error(r?.error || '读取日志失败');
    const parsed = JSON.parse(r.content);
    const items = Array.isArray(parsed?.items) ? parsed.items : [];
    box.replaceChildren();
    const head = document.createElement('div');
    head.style.display = 'flex';
    head.style.justifyContent = 'space-between';
    head.style.alignItems = 'center';
    head.style.marginBottom = '6px';
    const hTitle = document.createElement('strong');
    hTitle.textContent = `染色剧本预览：${logName || logId}（共 ${items.length} 行）`;
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'small';
    closeBtn.textContent = '收起预览';
    closeBtn.addEventListener('click', () => { box.hidden = true; });
    head.append(hTitle, closeBtn);
    box.appendChild(head);
    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'meta';
      empty.textContent = '该日志暂无可展示的剧本行。';
      box.appendChild(empty);
      return;
    }
    for (const ln of items) {
      const p = document.createElement('div');
      p.style.padding = '2px 0';
      if (ln.isDice) {
        p.style.opacity = '0.92';
        p.style.fontFamily = 'var(--font-mono, monospace)';
      }
      const sp = document.createElement('strong');
      sp.style.color = pickTrpgSpeakerColor(ln.nickname || ln.IMUserId);
      sp.textContent = `<${ln.nickname || ln.IMUserId || '未知'}> `;
      const msg = document.createElement('span');
      msg.textContent = String(ln.message || '');
      p.append(sp, msg);
      box.appendChild(p);
    }
  } catch (err) {
    box.textContent = '预览失败：' + (err?.message ?? err);
  }
}

async function downloadTrpgLogFile(logId, format) {
  const includeOoc = document.getElementById('v2TrpgLogIncludeOoc')?.checked ? '1' : '0';
  const r = await api(`/api/trpg/logs/export?id=${encodeURIComponent(logId)}&format=${encodeURIComponent(format)}&includeOoc=${includeOoc}`);
  if (!r?.ok || typeof r.content !== 'string') {
    showConsoleToast('导出失败：' + (r?.error || '未知错误'));
    return;
  }
  const blob = new Blob([r.content], { type: r.mimeType || 'text/plain;charset=utf-8' });
  const objUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objUrl;
  a.download = r.fileName || `${logId}.${format}`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(objUrl), 1500);
}

async function refreshTrpgLogs() {
  const box = document.getElementById('v2TrpgLogsList');
  if (!box) return;
  try {
    const r = await api('/api/trpg/logs');
    const items = Array.isArray(r?.items) ? r.items : [];
    if (!items.length) {
      box.innerHTML = '<span class="meta">暂无跑团日志记录（群内发送 <code>.log new</code> 即可开启录制）。</span>';
      return;
    }
    box.replaceChildren();
    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'wake-monitor-item';
      const top = document.createElement('div');
      top.className = 'wake-monitor-top';
      const title = document.createElement('strong');
      const stLabel = item.status === 'recording' ? '录制中' : (item.status === 'paused' ? '已暂停' : '已完结');
      title.textContent = `[${stLabel}] ${item.name} (${item.sessionKey})`;
      const btnBar = document.createElement('div');
      btnBar.style.display = 'inline-flex';
      btnBar.style.gap = '6px';
      btnBar.style.flexWrap = 'wrap';
      const prevBtn = document.createElement('button');
      prevBtn.type = 'button';
      prevBtn.className = 'small primary';
      prevBtn.textContent = '在线染色预览';
      prevBtn.addEventListener('click', () => void previewTrpgLogInline(item.id, item.name));
      btnBar.appendChild(prevBtn);
      for (const [fmt, label] of [['txt', '导出 TXT'], ['json', '海豹染色 JSON'], ['html', '染色 HTML']]) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'small';
        b.textContent = label;
        b.addEventListener('click', () => void downloadTrpgLogFile(item.id, fmt));
        btnBar.appendChild(b);
      }
      if (item.status !== 'recording') {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'small is-subtle-danger';
        delBtn.textContent = '删除';
        delBtn.addEventListener('click', async () => {
          const delRes = await api('/api/trpg/logs/delete', 'POST', { id: item.id, sessionKey: item.sessionKey });
          if (!delRes?.ok) {
            showConsoleToast('删除失败：' + (delRes?.error || '未知错误'));
            return;
          }
          void refreshTrpgLogs();
        });
        btnBar.appendChild(delBtn);
      }
      top.append(title, btnBar);
      const info = document.createElement('div');
      info.className = 'meta';
      const actors = Array.isArray(item.participants) && item.participants.length ? item.participants.join('、') : '暂无';
      info.textContent = `共 ${item.lineCount || 0} 行（掷骰 ${item.diceCount || 0} 次 · 场外括号 ${item.oocCount || 0} 行）· 参与者：${actors}`;
      row.append(top, info);
      box.appendChild(row);
    }
  } catch {}
}

document.getElementById('v2TrpgEnabled')?.addEventListener('change', function () {
  const pill = document.getElementById('v2TrpgStatusPill');
  if (pill) {
    pill.textContent = this.checked ? '已启用' : '未启用';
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
      copyPreset: document.getElementById('v2TrpgCopyPreset')?.value || 'standard',
      allowGroups: document.getElementById('v2TrpgAllowGroups')?.value || '',
    };
    const r = await api('/api/trpg/config', 'POST', { config: payload });
    if (r?.ok && r.config) {
      fillTrpgConfigForm(r.config);
      if (typeof renderV2FeatureHub === 'function') renderV2FeatureHub();
      if (msgEl) { msgEl.textContent = '已自动保存并热生效'; msgEl.className = 'meta ok'; }
      if (typeof window !== 'undefined' && window.__lgAppleMotion?.showAutoSaveWhisper) {
        window.__lgAppleMotion.showAutoSaveWhisper('section-v2-trpg');
      }
      if (!silentToast) showConsoleToast('跑团骰娘设置已保存');
    } else {
      if (msgEl) { msgEl.textContent = r?.error || '保存失败'; msgEl.className = 'meta err'; }
    }
  } catch (err) {
    if (msgEl) { msgEl.textContent = String(err?.message ?? err); msgEl.className = 'meta err'; }
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
}
document.getElementById('v2TrpgSaveBtn')?.addEventListener('click', function () {
  if (__trpgAutoSaveTimer) { clearTimeout(__trpgAutoSaveTimer); __trpgAutoSaveTimer = null; }
  void saveTrpgConfigFromUi({ silentToast: false });
});
for (const id of ['v2TrpgEnabled', 'v2TrpgRoast', 'v2TrpgAiTools', 'v2TrpgRuleSet', 'v2TrpgCopyPreset', 'v2TrpgAllowGroups']) {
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
      if (msgEl) { msgEl.textContent = `${expr} -> ${detail}`; msgEl.className = 'meta ok'; }
    } else {
      if (msgEl) { msgEl.textContent = r?.error || '试掷失败'; msgEl.className = 'meta err'; }
    }
  } catch (err) {
    if (msgEl) { msgEl.textContent = String(err?.message ?? err); msgEl.className = 'meta err'; }
  }
});

document.getElementById('v2TrpgDocPickBtn')?.addEventListener('click', () => {
  document.getElementById('v2TrpgDocFileInput')?.click();
});
document.getElementById('v2TrpgDocFileInput')?.addEventListener('change', async (ev) => {
  const file = ev.target?.files?.[0];
  if (!file) return;
  const msgEl = document.getElementById('v2TrpgDocMsg');
  try {
    const content = await file.text();
    const r = await api('/api/trpg/docs/upload', 'POST', { fileName: file.name, content });
    if (!r?.ok) throw new Error(r?.error || '导入规则词包失败');
    renderTrpgDocsState(r);
    if (msgEl) { msgEl.textContent = `已导入规则词包 ${r.pack?.title || file.name}（${r.pack?.entryCount || 0} 条）`; msgEl.className = 'meta ok'; }
  } catch (err) {
    if (msgEl) { msgEl.textContent = String(err?.message ?? err); msgEl.className = 'meta err'; }
  } finally {
    ev.target.value = '';
  }
});
document.getElementById('v2TrpgDocPasteSaveBtn')?.addEventListener('click', async () => {
  const fileName = document.getElementById('v2TrpgDocNameInput')?.value?.trim() || 'custom-docs.json';
  const content = document.getElementById('v2TrpgDocContentInput')?.value || '';
  const msgEl = document.getElementById('v2TrpgDocMsg');
  try {
    const r = await api('/api/trpg/docs/upload', 'POST', { fileName, content });
    if (!r?.ok) throw new Error(r?.error || '保存词典失败');
    renderTrpgDocsState(r);
    const contentEl = document.getElementById('v2TrpgDocContentInput');
    if (contentEl) contentEl.value = '';
    if (msgEl) { msgEl.textContent = `已保存规则词包 ${r.pack?.fileName}（${r.pack?.entryCount || 0} 条）`; msgEl.className = 'meta ok'; }
  } catch (err) {
    if (msgEl) { msgEl.textContent = String(err?.message ?? err); msgEl.className = 'meta err'; }
  }
});
document.getElementById('v2TrpgDocSearchBtn')?.addEventListener('click', () => void runTrpgDocSearchFromUi());
document.getElementById('v2TrpgDocSearchInput')?.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') { ev.preventDefault(); void runTrpgDocSearchFromUi(); }
});
document.getElementById('v2TrpgRefreshDocsBtn')?.addEventListener('click', () => void refreshTrpgDocs());

document.getElementById('v2TrpgImportBtn')?.addEventListener('click', async () => {
  const sessionKey = document.getElementById('v2TrpgImportSessionInput')?.value?.trim() || '';
  const userId = document.getElementById('v2TrpgImportUserInput')?.value?.trim() || '';
  const playerName = document.getElementById('v2TrpgImportNameInput')?.value?.trim() || '';
  const asPcCard = Boolean(document.getElementById('v2TrpgImportAsPc')?.checked);
  const content = document.getElementById('v2TrpgImportContentInput')?.value?.trim() || '';
  const msgEl = document.getElementById('v2TrpgImportMsg');
  try {
    const r = await api('/api/trpg/sheets/import', 'POST', { sessionKey, userId, playerName, asPcCard, content });
    if (!r?.ok) throw new Error(r?.error || '导入人物卡失败');
    const contentEl = document.getElementById('v2TrpgImportContentInput');
    if (contentEl) contentEl.value = '';
    if (msgEl) {
      msgEl.textContent = `已导入 ${r.sheet?.name || userId}（属性 ${r.importedAttrCount || 0} 项 · 宏 ${r.importedMacroCount || 0} 项）`;
      msgEl.className = 'meta ok';
    }
    void refreshTrpgSheets();
  } catch (err) {
    if (msgEl) { msgEl.textContent = String(err?.message ?? err); msgEl.className = 'meta err'; }
  }
});

document.getElementById('v2TrpgDeckPickBtn')?.addEventListener('click', () => {
  document.getElementById('v2TrpgDeckFileInput')?.click();
});
document.getElementById('v2TrpgDeckFileInput')?.addEventListener('change', async (ev) => {
  const file = ev.target?.files?.[0];
  if (!file) return;
  const msgEl = document.getElementById('v2TrpgDeckMsg');
  try {
    const content = await file.text();
    const r = await api('/api/trpg/decks/upload', 'POST', { fileName: file.name, content });
    if (!r?.ok) throw new Error(r?.error || '导入牌堆失败');
    renderTrpgDecksState(r);
    if (msgEl) { msgEl.textContent = `已导入牌堆 ${r.deck?.title || file.name}（公开牌组 ${r.deck?.publicKeys?.length || 0} 个）`; msgEl.className = 'meta ok'; }
  } catch (err) {
    if (msgEl) { msgEl.textContent = String(err?.message ?? err); msgEl.className = 'meta err'; }
  } finally {
    ev.target.value = '';
  }
});
document.getElementById('v2TrpgDeckPasteSaveBtn')?.addEventListener('click', async () => {
  const fileName = document.getElementById('v2TrpgDeckNameInput')?.value?.trim() || 'custom-deck.json';
  const content = document.getElementById('v2TrpgDeckContentInput')?.value || '';
  const msgEl = document.getElementById('v2TrpgDeckMsg');
  try {
    const r = await api('/api/trpg/decks/upload', 'POST', { fileName, content });
    if (!r?.ok) throw new Error(r?.error || '保存牌堆失败');
    renderTrpgDecksState(r);
    const contentEl = document.getElementById('v2TrpgDeckContentInput');
    if (contentEl) contentEl.value = '';
    if (msgEl) { msgEl.textContent = `已保存牌堆 ${r.deck?.fileName}`; msgEl.className = 'meta ok'; }
  } catch (err) {
    if (msgEl) { msgEl.textContent = String(err?.message ?? err); msgEl.className = 'meta err'; }
  }
});
document.getElementById('v2TrpgDeckDrawBtn')?.addEventListener('click', async () => {
  const key = document.getElementById('v2TrpgDeckKeySelect')?.value || '今日运势';
  const msgEl = document.getElementById('v2TrpgDeckMsg');
  try {
    const r = await api('/api/trpg/decks/test-draw', 'POST', { key, count: 1, playerName: '测试调查员' });
    if (!r?.ok) throw new Error(r?.error || '试抽失败');
    if (msgEl) { msgEl.textContent = `[${r.deckKey || r.key}] ${r.results?.[0] || ''}`; msgEl.className = 'meta ok'; }
  } catch (err) {
    if (msgEl) { msgEl.textContent = String(err?.message ?? err); msgEl.className = 'meta err'; }
  }
});

document.getElementById('v2TrpgRefreshDecksBtn')?.addEventListener('click', () => void refreshTrpgDecks());
document.getElementById('v2TrpgRefreshLogsBtn')?.addEventListener('click', () => void refreshTrpgLogs());
document.getElementById('v2TrpgRefreshSheetsBtn')?.addEventListener('click', () => {
  void refreshTrpgSheets();
  void refreshTrpgDocs();
  void refreshTrpgDecks();
  void refreshTrpgLogs();
});
void loadTrpgConfig();
void refreshTrpgSheets();
void refreshTrpgDocs();
void refreshTrpgDecks();
void refreshTrpgLogs();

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
      patchHtmlIfChanged(box, renderAppleEmptyState({ icon: 'shield', title: '暂无核查辟谣记录' }));
      return;
    }
    box.__appleHtmlSig = '';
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

// ── 短局桌游（海龟汤 & 谁是卧底）状态机与本地题库管理 ─────────────────────────
function fillTabletopConfigForm(cfg = {}) {
  if (typeof window !== 'undefined') window.__tabletopHydratingForm = true;
  try {
    const enabled = cfg.enabled === true;
    const setChk = (id, v) => { const el = document.getElementById(id); if (el) el.checked = Boolean(v); };
    setChk('v2TabletopEnabled', enabled);
    setChk('v2TabletopAiHost', cfg.aiHost !== false);
    const idleEl = document.getElementById('v2TabletopIdleMin');
    if (idleEl) idleEl.value = String(cfg.idleTimeoutMinutes ?? 15);
    const groupsEl = document.getElementById('v2TabletopAllowGroups');
    if (groupsEl) groupsEl.value = Array.isArray(cfg.allowGroups) ? cfg.allowGroups.join(', ') : '';
    const pill = document.getElementById('v2TabletopStatusPill');
    if (pill) {
      pill.textContent = enabled ? '已启用' : '未启用';
      pill.className = enabled ? 'pill g' : 'pill';
    }
  } finally {
    if (typeof window !== 'undefined') window.__tabletopHydratingForm = false;
  }
}

async function loadTabletopConfig() {
  try {
    const r = await api('/api/tabletop/config');
    if (r?.ok && r.config) fillTabletopConfigForm(r.config);
  } catch {}
}

function renderTabletopStatus(data = {}) {
  const tables = Array.isArray(data.activeTables) ? data.activeTables : [];
  const packs = Array.isArray(data.packs) ? data.packs : [];
  const bank = data.bank || data.totals || {};
  const soupTotal = bank.soupCount ?? bank.turtleSoups ?? 0;
  const pairTotal = bank.pairCount ?? bank.undercoverPairs ?? 0;

  const packMsg = document.getElementById('v2TabletopPackMsg');
  if (packMsg && (soupTotal || pairTotal)) {
    packMsg.textContent = `当前题库共 ${soupTotal} 碗海龟汤 · ${pairTotal} 组谁是卧底词对`;
  }

  const tablesBox = document.getElementById('v2TabletopActiveTablesList');
  if (tablesBox) {
    if (!tables.length) {
      tablesBox.innerHTML = '<span class="meta">当前暂无进行中的桌游桌局（群内发送 <code>.海龟汤</code>、<code>.谁是卧底</code> 或 <code>.数字炸弹</code> 即可开桌）。</span>';
    } else {
      tablesBox.replaceChildren();
      for (const t of tables) {
        const gType = t.gameType || t.game || '';
        const row = document.createElement('div');
        row.className = 'wake-monitor-item';
        const top = document.createElement('div');
        top.className = 'wake-monitor-top';
        const title = document.createElement('strong');
        const gameLabel = t.gameLabel || (gType === 'turtle_soup' ? '海龟汤' : (gType === 'number_bomb' ? '数字炸弹' : '谁是卧底'));
        const remainMin = Math.max(1, Math.ceil(Math.max(0, (Number(t.expiresAt) || 0) - Date.now()) / 60000));
        title.textContent = `[${gameLabel}] ${t.sessionKey} · 入座 ${t.playerCount || 0} 人 · 距自动散桌约 ${remainMin} 分钟`;
        const disbandBtn = document.createElement('button');
        disbandBtn.type = 'button';
        disbandBtn.className = 'small is-subtle-danger';
        disbandBtn.textContent = '强制散桌';
        disbandBtn.addEventListener('click', async () => {
          const r = await api('/api/tabletop/tables/disband', 'POST', { sessionKey: t.sessionKey });
          if (r?.ok) void refreshTabletopStatus();
        });
        top.append(title, disbandBtn);
        const desc = document.createElement('div');
        desc.className = 'meta';
        const names = Array.isArray(t.players) ? t.players.map((p) => `${p.seatNo}号 ${p.name}`).join('、') : '';
        const detail = gType === 'turtle_soup'
          ? `题目：《${t.title || t.puzzleTitle || '-'}》 · 已提问 ${t.questionCount || 0} 次 · 线索 ${t.hintsUsed || 0}/3`
          : (gType === 'number_bomb'
            ? `当前区间：${t.range || '-'} · 第 ${t.round || 1} 轮`
            : `阶段：${t.phase === 'lobby' ? '等待入座' : (t.phase === 'describe' ? `第 ${t.round} 轮发言` : `第 ${t.round} 轮投票`)}`);
        desc.textContent = `${detail}${names ? ` · 座位：${names}` : ''}`;
        row.append(top, desc);
        tablesBox.appendChild(row);
      }
    }
  }

  const packsBox = document.getElementById('v2TabletopPacksList');
  if (packsBox) {
    if (!packs.length) {
      packsBox.innerHTML = '<span class="meta">暂无已装载题包。</span>';
    } else {
      packsBox.replaceChildren();
      for (const p of packs) {
        const row = document.createElement('div');
        row.className = 'wake-monitor-item';
        const top = document.createElement('div');
        top.className = 'wake-monitor-top';
        const title = document.createElement('strong');
        title.textContent = `${p.title || p.name || p.fileName} (${p.fileName}${p.builtin ? ' · 内置题库' : ''})`;
        top.appendChild(title);
        if (!p.builtin) {
          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'small is-subtle-danger';
          delBtn.textContent = '移除题包';
          delBtn.addEventListener('click', async () => {
            const r = await api('/api/tabletop/packs/delete', 'POST', { id: p.id });
            if (r?.ok) renderTabletopStatus(r);
          });
          top.appendChild(delBtn);
        }
        const desc = document.createElement('div');
        desc.className = 'meta';
        desc.textContent = `海龟汤 ${p.soupCount || 0} 题 · 谁是卧底词对 ${p.pairCount ?? p.undercoverCount ?? 0} 组`;
        row.append(top, desc);
        packsBox.appendChild(row);
      }
    }
  }
}

async function refreshTabletopStatus() {
  try {
    const r = await api('/api/tabletop/status');
    if (r?.ok) renderTabletopStatus(r);
  } catch {}
}

document.getElementById('v2TabletopEnabled')?.addEventListener('change', function () {
  const pill = document.getElementById('v2TabletopStatusPill');
  if (pill) {
    pill.textContent = this.checked ? '已启用' : '未启用';
    pill.className = this.checked ? 'pill g' : 'pill';
  }
});

let __tabletopAutoSaveTimer = null;
async function saveTabletopConfigFromUi({ silentToast = false } = {}) {
  const saveBtn = document.getElementById('v2TabletopSaveBtn');
  if (saveBtn) saveBtn.disabled = true;
  const msgEl = document.getElementById('v2TabletopMsg');
  try {
    const payload = {
      enabled: Boolean(document.getElementById('v2TabletopEnabled')?.checked),
      aiHost: Boolean(document.getElementById('v2TabletopAiHost')?.checked),
      idleTimeoutMinutes: Number(document.getElementById('v2TabletopIdleMin')?.value) || 15,
      allowGroups: document.getElementById('v2TabletopAllowGroups')?.value || '',
    };
    const r = await api('/api/tabletop/config', 'POST', { config: payload });
    if (r?.ok && r.config) {
      fillTabletopConfigForm(r.config);
      if (typeof renderV2FeatureHub === 'function') renderV2FeatureHub();
      if (msgEl) { msgEl.textContent = '已自动保存并热生效'; msgEl.className = 'meta ok'; }
      if (typeof window !== 'undefined' && window.__lgAppleMotion?.showAutoSaveWhisper) {
        window.__lgAppleMotion.showAutoSaveWhisper('section-v2-tabletop');
      }
      if (!silentToast) showConsoleToast('短局桌游设置已保存');
    } else if (msgEl) {
      msgEl.textContent = r?.error || '保存失败';
      msgEl.className = 'meta err';
    }
  } catch (err) {
    if (msgEl) { msgEl.textContent = String(err?.message ?? err); msgEl.className = 'meta err'; }
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
}

document.getElementById('v2TabletopSaveBtn')?.addEventListener('click', function () {
  if (__tabletopAutoSaveTimer) { clearTimeout(__tabletopAutoSaveTimer); __tabletopAutoSaveTimer = null; }
  void saveTabletopConfigFromUi({ silentToast: false });
});
for (const id of ['v2TabletopEnabled', 'v2TabletopAiHost', 'v2TabletopIdleMin', 'v2TabletopAllowGroups']) {
  document.getElementById(id)?.addEventListener('change', (ev) => {
    if (ev) ev.__v2AutoSaveHandled = true;
    if (typeof window !== 'undefined' && (window.__tabletopHydratingForm || window.__v2HydratingForm)) return;
    if (__tabletopAutoSaveTimer) clearTimeout(__tabletopAutoSaveTimer);
    __tabletopAutoSaveTimer = setTimeout(() => {
      __tabletopAutoSaveTimer = null;
      void saveTabletopConfigFromUi({ silentToast: true });
    }, 280);
  });
}

document.getElementById('v2TabletopPackPickBtn')?.addEventListener('click', () => {
  document.getElementById('v2TabletopPackFileInput')?.click();
});
document.getElementById('v2TabletopPackFileInput')?.addEventListener('change', async (ev) => {
  const file = ev.target?.files?.[0];
  if (!file) return;
  const msgEl = document.getElementById('v2TabletopPackMsg');
  try {
    const content = await file.text();
    const r = await api('/api/tabletop/packs/upload', 'POST', { fileName: file.name, content });
    if (!r?.ok) throw new Error(r?.error || '导入题包失败');
    renderTabletopStatus(r);
    if (msgEl) {
      msgEl.textContent = `已导入题包 ${r.pack?.name || file.name}（海龟汤 ${r.pack?.soupCount || 0} · 卧底词 ${r.pack?.undercoverCount || 0}）`;
      msgEl.className = 'meta ok';
    }
  } catch (err) {
    if (msgEl) { msgEl.textContent = String(err?.message ?? err); msgEl.className = 'meta err'; }
  } finally {
    ev.target.value = '';
  }
});
document.getElementById('v2TabletopPackPasteSaveBtn')?.addEventListener('click', async () => {
  const fileName = document.getElementById('v2TabletopPackNameInput')?.value?.trim() || 'custom-tabletop.json';
  const content = document.getElementById('v2TabletopPackContentInput')?.value || '';
  const msgEl = document.getElementById('v2TabletopPackMsg');
  try {
    const r = await api('/api/tabletop/packs/upload', 'POST', { fileName, content });
    if (!r?.ok) throw new Error(r?.error || '保存题包失败');
    renderTabletopStatus(r);
    const contentEl = document.getElementById('v2TabletopPackContentInput');
    if (contentEl) contentEl.value = '';
    if (msgEl) { msgEl.textContent = `已保存题包 ${r.pack?.fileName}`; msgEl.className = 'meta ok'; }
  } catch (err) {
    if (msgEl) { msgEl.textContent = String(err?.message ?? err); msgEl.className = 'meta err'; }
  }
});
document.getElementById('v2TabletopRefreshBtn')?.addEventListener('click', () => {
  void loadTabletopConfig();
  void refreshTabletopStatus();
});

void loadTabletopConfig();
void refreshTabletopStatus();
