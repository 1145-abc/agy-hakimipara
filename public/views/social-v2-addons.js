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
