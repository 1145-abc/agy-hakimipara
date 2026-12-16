// ── 人格管理 ────────────────────────────────────────────────────────────────
// 人格提示词 = roles/<名称>.md，桥接每条消息注入，保存即生效。
let roleEditorState = { mode: 'new', name: '' };
let roleCache = [];
let roleInjectMax = 6000;

function setRoleMsg(text, ok) {
  const el = document.getElementById('roleCreateMsg');
  el.textContent = text;
  el.className = ok === undefined ? 'meta' : (ok ? 'meta ok' : 'meta err');
}

function renderRoleEditor() {
  const editing = roleEditorState.mode === 'edit';
  document.getElementById('roleEditorMeta').textContent = editing
    ? `正在编辑「${roleEditorState.name}」：改完点「保存修改」；改名字会同时重命名文件。`
    : '当前是「新建」模式：填好名称与内容后点「新建人格」；名称与已有的人格同名则会改为保存修改。';
  document.getElementById('roleCreate').textContent = editing ? '保存修改' : '新建人格';
}

const ROLE_MODE_TAG_V2_RE = /[\[〔（(]\s*(?:二代|2\s*代|v2|reserved2)\s*[\]〕）)]/gi;
const ROLE_MODE_TAG_V1_RE = /[\[〔（(]\s*(?:一代|1\s*代|v1|reserved)\s*[\]〕）)]/gi;
const GEN1_ROLE_MATCH_RE = /\[SILENT\]|空格分隔|按空格|用空格|空格分句|空格代表|自动转发|回复会自动|输出\s*\[SILENT\]/gi;

function detectRoleHeadingModeClient(heading) {
  ROLE_MODE_TAG_V2_RE.lastIndex = 0;
  if (ROLE_MODE_TAG_V2_RE.test(heading)) return 'v2';
  ROLE_MODE_TAG_V1_RE.lastIndex = 0;
  if (ROLE_MODE_TAG_V1_RE.test(heading)) return 'v1';
  return 'all';
}

function stripRoleHeadingTagsClient(heading) {
  return String(heading)
    .replace(ROLE_MODE_TAG_V2_RE, '')
    .replace(ROLE_MODE_TAG_V1_RE, '')
    .replace(/[ \t]+$/, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function detectLeadingFrontmatterEndClient(rawLines) {
  if (!Array.isArray(rawLines) || rawLines.length < 3 || rawLines[0].trim() !== '---') return -1;
  let hasKey = false;
  for (let i = 1; i < Math.min(rawLines.length, 65); i += 1) {
    const t = rawLines[i].trim();
    if (t === '---') return hasKey ? i : -1;
    if (!t || t.startsWith('#')) continue;
    if (/^[A-Za-z_][A-Za-z0-9_-]*\s*:/.test(t)) {
      hasKey = true;
      continue;
    }
    if (/^-\s+/.test(t) && hasKey) continue;
    return -1;
  }
  return -1;
}

function inspectRoleV2FilterClient(text, maxChars) {
  const normalized = String(text ?? '').replace(/\r\n?/g, '\n');
  const rawLines = normalized.split('\n');
  const limit = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0 ? Number(maxChars) : Infinity;
  const fmEndIdx = detectLeadingFrontmatterEndClient(rawLines);

  let currentMode = 'all';
  let currentHeading = '(开头部分)';
  let inExampleSection = false;
  let keptChars = 0;
  let offset = 0;

  const lines = [];
  const filteredLines = [];
  let gen1DirectiveCount = 0;
  let v1SectionLineCount = 0;
  let overLimitLineCount = 0;

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    const lineStart = offset;
    const lineEnd = offset + line.length;
    offset = lineEnd + 1;
    const lineNumber = i + 1;

    if (fmEndIdx >= 0 && i <= fmEndIdx) {
      lines.push({ lineNumber, line, lineStart, lineEnd, status: 'frontmatter', matches: [], sectionHeading: '(YAML Frontmatter)' });
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      currentMode = detectRoleHeadingModeClient(heading[2]);
      currentHeading = stripRoleHeadingTagsClient(heading[2]) || '(未命名小节)';
      if (currentMode === 'v1') {
        inExampleSection = false;
      } else if (/^##\s*.*回复示例/.test(`${heading[1]} ${currentHeading}`)) {
        inExampleSection = true;
      } else if (inExampleSection && /^#{1,2}\s/.test(line)) {
        inExampleSection = false;
      }
    }

    if (currentMode === 'v1') {
      const entry = { lineNumber, line, lineStart, lineEnd, status: 'v1_section', matches: [], sectionHeading: currentHeading };
      lines.push(entry);
      if (line.trim()) {
        v1SectionLineCount += 1;
        filteredLines.push(entry);
      }
      continue;
    }

    const effectiveLine = heading ? `${heading[1]} ${currentHeading}` : line;
    const nextChars = keptChars + effectiveLine.length + (keptChars > 0 ? 1 : 0);
    if (keptChars >= limit) {
      const entry = { lineNumber, line, lineStart, lineEnd, status: 'over_limit', matches: [], sectionHeading: currentHeading };
      lines.push(entry);
      if (line.trim()) {
        overLimitLineCount += 1;
        filteredLines.push(entry);
      }
      continue;
    }

    const matches = !inExampleSection ? [...line.matchAll(GEN1_ROLE_MATCH_RE)].map((m) => m[0]) : [];
    if (matches.length > 0) {
      const entry = { lineNumber, line, lineStart, lineEnd, status: 'gen1_directive', matches, sectionHeading: currentHeading };
      lines.push(entry);
      gen1DirectiveCount += 1;
      filteredLines.push(entry);
      keptChars = nextChars;
      continue;
    }

    keptChars = nextChars;
    lines.push({ lineNumber, line, lineStart, lineEnd, status: 'keep', matches: [], sectionHeading: currentHeading });
  }

  return { lines, filteredLines, gen1DirectiveCount, v1SectionLineCount, overLimitLineCount, keptChars };
}

function highlightRoleLineMatchesHtml(line, cls) {
  const src = String(line ?? '');
  let out = '';
  let last = 0;
  GEN1_ROLE_MATCH_RE.lastIndex = 0;
  for (const m of src.matchAll(GEN1_ROLE_MATCH_RE)) {
    const idx = m.index ?? 0;
    if (idx > last) out += esc(src.slice(last, idx));
    out += `<span class="${cls}">${esc(m[0])}</span>`;
    last = idx + m[0].length;
  }
  if (last < src.length) out += esc(src.slice(last));
  return out;
}

function syncRoleEditorBackdropScroll() {
  const ta = document.getElementById('newRoleContent');
  const bd = document.getElementById('newRoleBackdrop');
  if (!ta || !bd) return;
  bd.scrollTop = ta.scrollTop;
  bd.scrollLeft = ta.scrollLeft;
}

function jumpToRoleEditorLine(lineStart, lineEnd) {
  const ta = document.getElementById('newRoleContent');
  if (!ta) return;
  ta.focus({ preventScroll: false });
  ta.setSelectionRange(lineStart, lineEnd);
  const beforeText = ta.value.slice(0, lineStart);
  const lineIndex = beforeText.split('\n').length - 1;
  const approxLineHeight = parseFloat(getComputedStyle(ta).lineHeight) || 21.25;
  ta.scrollTop = Math.max(0, lineIndex * approxLineHeight - ta.clientHeight * 0.35);
  syncRoleEditorBackdropScroll();
}

function renderRoleEditorBackdrop(report) {
  const bd = document.getElementById('newRoleBackdrop');
  if (!bd) return;
  const html = report.lines.map((item) => {
    if (item.status === 'frontmatter') {
      return item.line ? `<span class="role-hl-frontmatter">${esc(item.line)}</span>` : '';
    }
    if (item.status === 'gen1_directive') {
      return `<span class="role-hl-filtered">${highlightRoleLineMatchesHtml(item.line, 'role-hl-match')}</span>`;
    }
    if (item.status === 'v1_section') {
      return item.line ? `<span class="role-hl-v1sec">${esc(item.line)}</span>` : '';
    }
    if (item.status === 'over_limit') {
      return item.line ? `<span class="role-hl-overlimit">${esc(item.line)}</span>` : '';
    }
    return esc(item.line);
  }).join('\n') + '\n';
  bd.innerHTML = html;
  syncRoleEditorBackdropScroll();
}

function renderRoleFilterDetail(report) {
  const panel = document.getElementById('roleFilterDetail');
  if (!panel) return;
  if (!report.filteredLines.length) {
    panel.hidden = true;
    panel.className = 'role-filter-panel';
    panel.innerHTML = '';
    return;
  }
  panel.hidden = false;
  const legacyCount = report.gen1DirectiveCount + report.v1SectionLineCount;
  const hasOverLimit = report.overLimitLineCount > 0;
  panel.className = hasOverLimit ? 'role-filter-panel' : 'role-filter-panel is-info';

  const summaryParts = [];
  if (report.v1SectionLineCount) summaryParts.push(`${report.v1SectionLineCount} 行旧版小节`);
  if (report.gen1DirectiveCount) summaryParts.push(`${report.gen1DirectiveCount} 行旧版指令`);
  if (report.overLimitLineCount) summaryParts.push(`${report.overLimitLineCount} 行超出上限被截断`);

  const removeBtnHtml = legacyCount
    ? `<button type="button" class="small ${hasOverLimit ? 'danger' : 'primary'}" id="roleRemoveGen1LinesBtn">🧹 一键清理 ${legacyCount} 行旧版遗留内容</button>`
    : '';

  const listHtml = report.filteredLines.map((item) => {
    let badgeText = '旧版指令（已跳过）';
    let badgeCls = '';
    let contentHtml = highlightRoleLineMatchesHtml(item.line.trim(), 'role-filter-kw');
    if (item.status === 'v1_section') {
      badgeText = '旧版小节（已跳过）';
      badgeCls = ' v1sec';
      contentHtml = esc(item.line.trim());
    } else if (item.status === 'over_limit') {
      badgeText = '超上限截断';
      badgeCls = ' overlimit';
      contentHtml = esc(item.line.trim());
    }
    return `<button type="button" class="role-filter-item" data-line-start="${item.lineStart}" data-line-end="${item.lineEnd}">`
      + `<span class="role-filter-lineno">第 ${item.lineNumber} 行</span>`
      + `<span class="role-filter-badge${badgeCls}">${badgeText}</span>`
      + `<span class="role-filter-text">${contentHtml}</span>`
      + `</button>`;
  }).join('');

  const headText = hasOverLimit
    ? `🔴 存在不生效/被截断内容（${summaryParts.join('，')}）——点击任意条目可定位修改`
    : `💡 检测到旧版遗留配置（${summaryParts.join('，')}，运行时已自动忽略）——点击可定位或点右侧一键清理`;

  panel.innerHTML = `<div class="role-filter-head">`
    + `<span>${esc(headText)}</span>`
    + removeBtnHtml
    + `</div><div class="role-filter-list">${listHtml}</div>`;

  panel.querySelectorAll('.role-filter-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      jumpToRoleEditorLine(Number(btn.dataset.lineStart) || 0, Number(btn.dataset.lineEnd) || 0);
    });
  });

  const removeBtn = document.getElementById('roleRemoveGen1LinesBtn');
  if (removeBtn) {
    removeBtn.addEventListener('click', () => {
      const ta = document.getElementById('newRoleContent');
      if (!ta) return;
      const latest = inspectRoleV2FilterClient(ta.value, roleInjectMax);
      const removedCount = latest.gen1DirectiveCount + latest.v1SectionLineCount;
      const nextText = latest.lines
        .filter((item) => item.status !== 'gen1_directive' && item.status !== 'v1_section')
        .map((item) => {
          const hm = /^(#{1,6})\s+(.*)$/.exec(item.line);
          if (!hm) return item.line;
          const cleanHead = stripRoleHeadingTagsClient(hm[2]);
          return cleanHead ? `${hm[1]} ${cleanHead}` : item.line;
        })
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trimEnd() + '\n';
      ta.value = nextText;
      updateRoleEditorWarnings();
      setRoleMsg(`🧹 已清理 ${removedCount} 行旧版遗留内容，点击「保存修改」或「保存并设为当前人格」生效`, true);
    });
  }
}

function roleEditorWarnings(text, report) {
  const value = String(text ?? '');
  const effectiveReport = report || inspectRoleV2FilterClient(value, Infinity);
  const bodyLen = effectiveReport.lines
    .filter((item) => item.status !== 'frontmatter' && item.status !== 'v1_section')
    .map((item) => item.line)
    .join('\n')
    .trim().length;
  const warns = [];
  if (bodyLen > roleInjectMax) {
    warns.push(`超出注入上限：有效正文 ${bodyLen} 字符，只有前 ${roleInjectMax} 字符会进入提示词（多余 ${bodyLen - roleInjectMax} 字符不会生效）`);
  }
  return warns;
}

function updateRoleEditorWarnings() {
  const ta = document.getElementById('newRoleContent');
  if (!ta) return;
  const report = inspectRoleV2FilterClient(ta.value, roleInjectMax);
  const warns = roleEditorWarnings(ta.value, report);
  document.getElementById('roleEditorWarnings').textContent = warns.length ? '⚠️ ' + warns.join('；') : '';
  renderRoleEditorBackdrop(report);
  renderRoleFilterDetail(report);
}

let roleEditReqSeq = 0;

async function openRoleForEdit(name, { scrollToEditor = false } = {}) {
  const seq = ++roleEditReqSeq;
  setRoleMsg('读取中…');
  try {
    const res = await api('/api/roles/content?name=' + encodeURIComponent(name));
    if (seq !== roleEditReqSeq) return;
    if (!res.ok) { setRoleMsg(res.error || '读取失败', false); return; }
    document.getElementById('newRoleName').value = name;
    document.getElementById('newRoleContent').value = res.content;
    const roleInp = document.getElementById('roleInput');
    if (roleInp) roleInp.value = name;
    roleEditorState = { mode: 'edit', name, sha256: res.sha256 || '' };
    renderRoleEditor();
    syncQuickMetaFromEditorText(res.content);
    updateRoleEditorWarnings();
    const details = document.getElementById('roleEditorDetails');
    if (details) details.open = true;
    document.querySelectorAll('#roleList .persona-item').forEach((el) => {
      el.classList.toggle('editing', el.dataset.roleName === name);
    });
    setRoleMsg(`已载入「${name}」（${res.chars} 字符），修改后点左侧按钮保存`, true);
    refreshRoleEditorAvatarBar(name);
    refreshRoleTrialSessionBar(name);
    const shareDrawer = document.getElementById('roleShareDrawerBox');
    if (shareDrawer && !shareDrawer.hidden) void runRoleShareInspect();
    void loadRoleSnapshots(name, seq);
    void loadRoleBondDiary(name, seq);
    void loadRoleLorebook(name, seq);
    if (scrollToEditor && details) {
      details.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      document.getElementById('newRoleContent').focus({ preventScroll: true });
    }
  } catch (err) {
    if (seq !== roleEditReqSeq) return;
    setRoleMsg('读取失败：' + (err?.message ?? err), false);
  }
}

async function applyActiveRole(name) {
  try {
    const r = await api('/api/role', 'POST', { role: name || null });
    if (!r.ok) {
      setRoleMsg('❌ ' + (r.error || '切换人格失败'), false);
      showConsoleToast('❌ ' + (r.error || '切换人格失败'));
      return false;
    }
    const msg = name ? `✅ 已启用人格「${name}」（下一条消息生效）` : '✅ 已停用角色扮演';
    setRoleMsg(msg, true);
    showConsoleToast(msg);
    await Promise.all([refreshRoles(), refresh()]);
    return true;
  } catch (err) {
    setRoleMsg('❌ ' + (err?.message ?? err), false);
    return false;
  }
}

function resetRoleForm() {
  roleEditReqSeq += 1;
  document.getElementById('newRoleName').value = '';
  document.getElementById('newRoleContent').value = '';
  roleEditorState = { mode: 'new', name: '', sha256: '' };
  const details = document.getElementById('roleEditorDetails');
  if (details) details.open = true;
  document.querySelectorAll('#roleList .persona-item').forEach((el) => el.classList.remove('editing'));
  renderRoleEditor();
  syncQuickMetaFromEditorText('');
  updateRoleEditorWarnings();
  refreshRoleEditorAvatarBar('');
  refreshRoleTrialSessionBar('');
  const shareDrawer = document.getElementById('roleShareDrawerBox');
  if (shareDrawer) shareDrawer.hidden = true;
  clearRoleSnapshotsView('选择编辑某个人格后查看历史版本（每次保存前自动留档，最多保留 20 份）。');
  clearRoleBondDiaryView('选择编辑某个人格后查看专属第一人称手账。');
  clearRoleLorebookView('选择编辑某个人格后查看专属世界书词条。');
  setRoleMsg('已切回新建人格模式');
}

const SNAPSHOT_REASON_LABELS = {
  before_update: '保存前留档',
  before_delete: '删除前留档',
  before_rollback: '回滚前留档',
  before_cocreate: 'AI 共创前留档',
  before_cli_edit: 'IDE 共创前留档',
  before_force_overwrite: '冲突覆盖前留档',
  before_soul_market_overwrite: '集市重领前留档',
};

function clearRoleSnapshotsView(hint = '') {
  const cnt = document.getElementById('roleSnapshotsCount');
  const box = document.getElementById('roleSnapshotsList');
  if (cnt) cnt.textContent = '';
  if (box) box.innerHTML = `<span class="meta">${esc(hint || '暂无历史快照')}</span>`;
}

async function loadRoleSnapshots(name, expectedSeq = roleEditReqSeq) {
  const cnt = document.getElementById('roleSnapshotsCount');
  const box = document.getElementById('roleSnapshotsList');
  if (!box || !name) return;
  try {
    const r = await api('/api/roles/snapshots?name=' + encodeURIComponent(name));
    if (expectedSeq !== roleEditReqSeq || (roleEditorState.mode === 'edit' && roleEditorState.name !== name)) return;
    if (!r?.ok) {
      clearRoleSnapshotsView('读取历史快照失败');
      return;
    }
    const list = Array.isArray(r.snapshots) ? r.snapshots : [];
    if (cnt) cnt.textContent = list.length ? `（${list.length} 份）` : '（暂无）';
    if (!list.length) {
      clearRoleSnapshotsView(`「${name}」暂无历史快照；后续每次保存或修改前会自动留档一份。`);
      return;
    }
    box.replaceChildren();
    for (const snap of list) {
      const row = document.createElement('div');
      row.className = 'sm-entry-item';
      const left = document.createElement('div');
      left.style.flex = '1';
      left.style.minWidth = '200px';
      const timeStr = snap.savedAt ? new Date(snap.savedAt).toLocaleString('zh-CN', { hour12: false }) : '未知时间';
      const reasonStr = SNAPSHOT_REASON_LABELS[snap.reason] || snap.reason || '留档';
      const head = document.createElement('div');
      head.style.display = 'flex';
      head.style.gap = '6px';
      head.style.flexWrap = 'wrap';
      head.style.alignItems = 'center';
      head.style.marginBottom = '3px';
      head.innerHTML = `<span class="pill b">${esc(reasonStr)}</span><span class="meta">${esc(timeStr)} · ${esc(snap.chars)} 字符</span>`;
      const prev = document.createElement('div');
      prev.className = 'meta';
      prev.textContent = snap.preview || '(空)';
      left.append(head, prev);

      const btnWrap = document.createElement('div');
      btnWrap.className = 'row';
      btnWrap.style.gap = '6px';

      const pvBtn = document.createElement('button');
      pvBtn.type = 'button';
      pvBtn.className = 'small';
      pvBtn.textContent = '预览载入对比';
      pvBtn.title = '将该历史快照全文载入编辑器预览，不会立即覆盖磁盘，点保存才正式生效';
      pvBtn.addEventListener('click', async () => {
        const sr = await api(`/api/roles/snapshot-content?name=${encodeURIComponent(name)}&snapshotId=${encodeURIComponent(snap.id)}`);
        if (!sr?.ok || !sr.snapshot) {
          showConsoleToast(sr?.error || '读取历史快照内容失败');
          return;
        }
        const ta = document.getElementById('newRoleContent');
        if (ta) {
          ta.value = sr.snapshot.content || '';
          syncQuickMetaFromEditorText(ta.value);
          updateRoleEditorWarnings();
          ta.focus();
        }
        setRoleMsg(`已载入 ${timeStr} 的历史快照到编辑器预览（尚未覆盖磁盘，点「保存」生效）`, true);
        showConsoleToast('已载入历史快照至编辑器预览');
      });

      const rbBtn = document.createElement('button');
      rbBtn.type = 'button';
      rbBtn.className = 'small';
      rbBtn.textContent = '↩ 恢复此版本';
      rbBtn.addEventListener('click', async () => {
        if (!(await uiConfirm(`确定将「${name}」回滚至 ${timeStr} 的历史快照（当前版本会先自动备份，且保留现有绑定头像）？`))) return;
        const rr = await api('/api/roles/rollback', 'POST', { name, snapshotId: snap.id });
        if (!rr?.ok) {
          showConsoleToast('❌ ' + (rr?.error || '回滚失败'));
          return;
        }
        if (roleEditorState.mode === 'edit' && roleEditorState.name === name) {
          roleEditorState.sha256 = rr.sha256 || roleEditorState.sha256 || '';
          const ta = document.getElementById('newRoleContent');
          if (ta) ta.value = rr.content || '';
          syncQuickMetaFromEditorText(rr.content || '');
          updateRoleEditorWarnings();
          setRoleMsg(`✅ 已将「${name}」恢复到 ${timeStr} 的快照（保留当前绑定头像）`, true);
          void loadRoleSnapshots(name, roleEditReqSeq);
        }
        showConsoleToast(`✅ 已回滚「${name}」至历史快照`);
        if (typeof refreshRoles === 'function') void refreshRoles({ force: true });
      });

      btnWrap.append(pvBtn, rbBtn);
      row.append(left, btnWrap);
      box.appendChild(row);
    }
  } catch {
    clearRoleSnapshotsView('读取历史快照失败');
  }
}

let roleLorebookEntries = [];
let roleLorebookEditingUid = null;

const LORE_LOGIC_LABELS = {
  0: '全部包含',
  1: '不全包含',
  2: '全部排除',
  3: '任一包含',
};

function clearRoleLorebookView(hint = '') {
  roleLorebookEntries = [];
  roleLorebookEditingUid = null;
  const cnt = document.getElementById('roleLorebookCount');
  const box = document.getElementById('roleLorebookList');
  const msg = document.getElementById('loreStatusMsg');
  if (cnt) cnt.textContent = '';
  if (msg) msg.textContent = '选择或保存角色后即可管理专属世界书';
  if (box) box.innerHTML = `<span class="meta">${esc(hint || '暂无世界书词条')}</span>`;
}

function resolveCurrentLoreRoleName() {
  return (roleEditorState.mode === 'edit' && roleEditorState.name)
    ? roleEditorState.name
    : (document.getElementById('newRoleName')?.value?.trim() || '');
}

function renderRoleLorebookList(roleName) {
  const cnt = document.getElementById('roleLorebookCount');
  const box = document.getElementById('roleLorebookList');
  if (!box) return;
  const list = Array.isArray(roleLorebookEntries) ? roleLorebookEntries : [];
  const enabledCnt = list.filter((e) => e.enabled !== false).length;
  if (cnt) cnt.textContent = list.length ? `（${enabledCnt}/${list.length} 条启用）` : '（暂无）';
  if (!list.length) {
    box.innerHTML = `<span class="meta">「${esc(roleName)}」暂无专属世界书词条；可在上方添加关键词按需唤醒设定，或直接导入带世界书的 SillyTavern 角色卡。</span>`;
    return;
  }
  withPreservedScroll(box, () => {
    box.innerHTML = list.map((ent, idx) => {
      const keys = Array.isArray(ent.key) ? ent.key.join(', ') : String(ent.key || '');
      const secKeys = Array.isArray(ent.keysecondary) && ent.keysecondary.length
        ? ` · 条件(${LORE_LOGIC_LABELS[ent.selectiveLogic] || '全部包含'}): ${ent.keysecondary.join(', ')}`
        : '';
      const sticky = Number(ent.sticky) >= 0 ? Number(ent.sticky) : 2;
      const on = ent.enabled !== false;
      const stPill = on ? '<span class="pill g">启用</span>' : '<span class="pill">已停用</span>';
      return `<div class="v20-row-item" data-lore-idx="${idx}">`
        + `<div style="flex:1;min-width:200px">`
        + `<div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">${stPill}<strong>${esc(keys || '未填关键词')}</strong><span class="meta">余温 ${sticky} 轮${esc(secKeys)}</span></div>`
        + `<div class="meta" style="margin-top:3px;white-space:pre-wrap;overflow-wrap:anywhere">${esc(String(ent.content || '').slice(0, 180))}</div>`
        + `</div>`
        + `<div class="row" style="gap:6px;flex-shrink:0">`
        + `<button type="button" class="small" data-lore-act="edit" data-lore-idx="${idx}">编辑</button>`
        + `<button type="button" class="small" data-lore-act="toggle" data-lore-idx="${idx}">${on ? '停用' : '启用'}</button>`
        + `<button type="button" class="small is-subtle-danger" data-lore-act="delete" data-lore-idx="${idx}">移除</button>`
        + `</div></div>`;
    }).join('');
  });
}

async function persistRoleLorebook(roleName, nextEntries, toastMsg = '') {
  const msg = document.getElementById('loreStatusMsg');
  const r = await api('/api/roles/lorebook', 'POST', { role: roleName, entries: nextEntries });
  if (!r?.ok) {
    if (msg) { msg.textContent = r?.error || '保存世界书失败'; msg.className = 'meta err'; }
    showConsoleToast(r?.error || '保存世界书失败');
    return false;
  }
  roleLorebookEntries = Array.isArray(r.entries) ? r.entries : nextEntries;
  renderRoleLorebookList(roleName);
  if (msg) { msg.textContent = `已保存「${roleName}」世界书（共 ${roleLorebookEntries.length} 条）`; msg.className = 'meta ok'; }
  if (toastMsg) showConsoleToast(toastMsg);
  return true;
}

async function loadRoleLorebook(name, expectedSeq = roleEditReqSeq) {
  if (!document.getElementById('roleLorebookList') || !name) return;
  try {
    const r = await api('/api/roles/lorebook?role=' + encodeURIComponent(name));
    if (expectedSeq !== roleEditReqSeq || (roleEditorState.mode === 'edit' && roleEditorState.name !== name)) return;
    if (!r?.ok) {
      clearRoleLorebookView('读取世界书失败');
      return;
    }
    roleLorebookEntries = Array.isArray(r.entries) ? r.entries : [];
    roleLorebookEditingUid = null;
    const msg = document.getElementById('loreStatusMsg');
    if (msg) { msg.textContent = `当前管理角色：${name}`; msg.className = 'meta'; }
    renderRoleLorebookList(name);
  } catch {
    clearRoleLorebookView('读取世界书失败');
  }
}

document.getElementById('loreAddEntryBtn')?.addEventListener('click', async function () {
  const roleName = resolveCurrentLoreRoleName();
  if (!roleName) {
    showConsoleToast('请先选择或填写人格名后再添加世界书词条');
    return;
  }
  const rawKeys = document.getElementById('loreKeyInput')?.value?.trim() || '';
  const rawSec = document.getElementById('loreSecKeyInput')?.value?.trim() || '';
  const content = document.getElementById('loreContentInput')?.value?.trim() || '';
  const selectiveLogic = Number(document.getElementById('loreLogicSelect')?.value) || 0;
  const sticky = Math.max(0, Math.min(12, Number(document.getElementById('loreStickyInput')?.value ?? 2)));
  const keys = rawKeys.split(/[,，]+/).map((s) => s.trim()).filter(Boolean);
  const keysecondary = rawSec ? rawSec.split(/[,，]+/).map((s) => s.trim()).filter(Boolean) : [];
  if (!keys.length || !content) {
    showConsoleToast('请填写触发关键词与唤醒设定正文');
    return;
  }
  this.disabled = true;
  try {
    const next = [...roleLorebookEntries];
    const newItem = {
      uid: roleLorebookEditingUid ?? (Date.now() % 1000000),
      key: keys,
      keysecondary,
      selectiveLogic,
      sticky,
      content,
      enabled: true,
      insertion_order: next.length * 10 + 10,
    };
    const existIdx = roleLorebookEditingUid != null
      ? next.findIndex((x) => x.uid === roleLorebookEditingUid)
      : -1;
    if (existIdx >= 0) next[existIdx] = { ...next[existIdx], ...newItem };
    else next.push(newItem);
    const ok = await persistRoleLorebook(roleName, next, existIdx >= 0 ? '已更新世界书词条' : '已添加世界书词条');
    if (ok) {
      roleLorebookEditingUid = null;
      document.getElementById('loreKeyInput').value = '';
      document.getElementById('loreSecKeyInput').value = '';
      document.getElementById('loreContentInput').value = '';
    }
  } finally {
    this.disabled = false;
  }
});

document.getElementById('roleLorebookList')?.addEventListener('click', async (ev) => {
  const btn = ev.target.closest('[data-lore-act]');
  if (!btn) return;
  const roleName = resolveCurrentLoreRoleName();
  if (!roleName) return;
  const idx = Number(btn.dataset.loreIdx);
  const ent = roleLorebookEntries[idx];
  if (!ent) return;
  const act = btn.dataset.loreAct;
  if (act === 'edit') {
    roleLorebookEditingUid = ent.uid;
    document.getElementById('loreKeyInput').value = Array.isArray(ent.key) ? ent.key.join(', ') : String(ent.key || '');
    document.getElementById('loreSecKeyInput').value = Array.isArray(ent.keysecondary) ? ent.keysecondary.join(', ') : '';
    document.getElementById('loreLogicSelect').value = String(ent.selectiveLogic ?? 0);
    document.getElementById('loreStickyInput').value = String(ent.sticky ?? 2);
    document.getElementById('loreContentInput').value = ent.content || '';
    document.getElementById('loreContentInput')?.focus();
    return;
  }
  if (act === 'toggle') {
    const next = roleLorebookEntries.map((item, i) => (i === idx ? { ...item, enabled: item.enabled === false } : item));
    await persistRoleLorebook(roleName, next, '已切换世界书词条状态');
    return;
  }
  if (act === 'delete') {
    const next = roleLorebookEntries.filter((_, i) => i !== idx);
    await persistRoleLorebook(roleName, next, '已移除该世界书词条');
  }
});

const roleAvatarDataUrlCache = new Map();
const roleAvatarInflightMap = new Map();
let roleAvatarCacheBust = 0;

function invalidateRoleAvatarCache(roleName = '') {
  roleAvatarCacheBust += 1;
  if (!roleName) {
    roleAvatarDataUrlCache.clear();
    return;
  }
  for (const k of Array.from(roleAvatarDataUrlCache.keys())) {
    if (k === roleName || k.startsWith(roleName + '::')) {
      roleAvatarDataUrlCache.delete(k);
    }
  }
}

function buildRoleAvatarSrc(roleName, avatarVer = '') {
  const sidecarObj = typeof window !== 'undefined' ? (window.__CAT_SIDECAR__ || null) : null;
  const token = (sidecarObj && sidecarObj.consoleToken)
    || (typeof safeStorageGet === 'function' ? safeStorageGet('consoleToken') : '')
    || '';
  const q = new URLSearchParams({ name: String(roleName || '') });
  if (avatarVer) q.set('v', String(avatarVer));
  if (token) q.set('token', token);
  return '/api/roles/avatar?' + q.toString();
}

function roleAvatarInitial(label) {
  const clean = String(label || '').trim();
  if (!clean) return '卡';
  const cp = Array.from(clean)[0];
  return (cp || '卡').toUpperCase();
}

function bindRoleAvatarImg(imgEl, fallbackEl, roleName, avatarFile = '') {
  if (!imgEl || !roleName || !avatarFile) {
    if (imgEl) { imgEl.hidden = true; imgEl.removeAttribute('src'); }
    if (fallbackEl) { fallbackEl.hidden = false; fallbackEl.textContent = roleAvatarInitial(roleName); }
    return;
  }
  const cacheKey = `${roleName}::${avatarFile}::${roleAvatarCacheBust}`;
  imgEl.dataset.roleAvatarKey = cacheKey;
  const showLoaded = (srcUrl) => {
    if (imgEl.dataset.roleAvatarKey !== cacheKey) return;
    imgEl.src = srcUrl;
    imgEl.hidden = false;
    if (fallbackEl) fallbackEl.hidden = true;
  };
  const showFallback = () => {
    if (imgEl.dataset.roleAvatarKey !== cacheKey) return;
    imgEl.hidden = true;
    if (fallbackEl) {
      fallbackEl.hidden = false;
      fallbackEl.textContent = roleAvatarInitial(roleName);
    }
  };
  const cached = roleAvatarDataUrlCache.get(cacheKey);
  if (cached) {
    showLoaded(cached);
    return;
  }
  const loadViaJsonApi = () => {
    if (imgEl.dataset.fallbackTried === cacheKey) {
      showFallback();
      return;
    }
    imgEl.dataset.fallbackTried = cacheKey;
    const chunkFetcher = (typeof window !== 'undefined' && window.__catFetchChunkedImageDataUrl)
      || (typeof fetchChunkedImageDataUrl === 'function' ? fetchChunkedImageDataUrl : null);
    const jsonUrl = `/api/roles/avatar?name=${encodeURIComponent(roleName)}&format=json`;
    let task = roleAvatarInflightMap.get(cacheKey);
    if (!task) {
      task = (chunkFetcher ? chunkFetcher(jsonUrl) : api(jsonUrl))
        .finally(() => { roleAvatarInflightMap.delete(cacheKey); });
      roleAvatarInflightMap.set(cacheKey, task);
    }
    void task.then((r) => {
      if (r?.ok && r.dataUrl) {
        if (roleAvatarDataUrlCache.size >= 80) {
          const oldest = roleAvatarDataUrlCache.keys().next().value;
          if (oldest !== undefined) roleAvatarDataUrlCache.delete(oldest);
        }
        roleAvatarDataUrlCache.set(cacheKey, r.dataUrl);
        showLoaded(r.dataUrl);
      } else {
        showFallback();
      }
    }).catch(() => {
      showFallback();
    });
  };

  if (typeof window !== 'undefined' && window.__CAT_SIDECAR__) {
    loadViaJsonApi();
    return;
  }
  imgEl.onerror = () => loadViaJsonApi();
  imgEl.onload = () => {
    if (imgEl.dataset.roleAvatarKey === cacheKey) {
      imgEl.hidden = false;
      if (fallbackEl) fallbackEl.hidden = true;
    }
  };
  imgEl.src = buildRoleAvatarSrc(roleName, `${avatarFile}-${roleAvatarCacheBust}`);
}

function notifySelfRefSynced() {
  if (typeof __personaTabFetchAt === 'object' && __personaTabFetchAt) {
    __personaTabFetchAt.studio = 0;
  }
  if (typeof loadRefImages === 'function') {
    void loadRefImages();
  }
}

async function syncRoleAvatarToSelfRefAction(roleName) {
  if (!roleName) return;
  try {
    const r = await api('/api/roles/sync-self-ref', 'POST', { name: roleName });
    if (!r?.ok) {
      showConsoleToast(r?.error || '同步角色头像失败');
      return;
    }
    notifySelfRefSynced();
    const msg = r.reused
      ? `已将「${roleName}」头像设为生图工作室「本人」主设参考图`
      : `已同步「${roleName}」头像至生图工作室「本人」主设参考图`;
    setRoleMsg(msg, true);
    showConsoleToast(msg);
  } catch (err) {
    showConsoleToast('同步失败：' + (err?.message ?? err));
  }
}

function refreshRoleEditorAvatarBar(roleName) {
  const bar = document.getElementById('roleEditorAvatarBar');
  if (!bar) return;
  if (!roleName || roleEditorState.mode !== 'edit') {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  const info = roleCache.find((it) => it.name === roleName) || null;
  const imgEl = document.getElementById('roleEditorAvatarImg');
  const fbEl = document.getElementById('roleEditorAvatarFallback');
  const titleEl = document.getElementById('roleEditorAvatarTitle');
  const metaEl = document.getElementById('roleEditorAvatarMeta');
  const syncBtn = document.getElementById('roleSyncSelfRefBtn');
  const hasAv = Boolean(info?.hasAvatar && info?.avatar);
  const isSvg = /\.svg$/i.test(String(info?.avatar || ''));

  if (titleEl) {
    titleEl.textContent = info?.displayName && info.displayName !== roleName
      ? `${roleName}（${info.displayName}）专属头像`
      : `「${roleName}」专属头像`;
  }
  if (metaEl) {
    if (hasAv) {
      const creditPart = info?.avatarCredit ? ` · ${info.avatarCredit}` : '';
      const syncHint = isSvg ? '（SVG 矢量头像仅用于界面展示，上传位图可同步至生图本人）' : ' · 可一键同步为生图工作室「本人」参考图';
      metaEl.textContent = `已绑定 ${info.avatar}${creditPart}${syncHint}`;
    } else {
      metaEl.textContent = '尚未绑定头像，可上传 PNG / JPG / WebP / SVG 并自动写入 YAML Frontmatter。';
    }
  }
  if (syncBtn) {
    syncBtn.hidden = !(hasAv && !isSvg);
  }
  bindRoleAvatarImg(imgEl, fbEl, roleName, hasAv ? info.avatar : '');
}

document.getElementById('roleUploadAvatarBtn')?.addEventListener('click', () => {
  if (roleEditorState.mode !== 'edit' || !roleEditorState.name) {
    showConsoleToast('请先保存或选择要绑定头像的人格');
    return;
  }
  document.getElementById('roleAvatarUploadInput')?.click();
});

document.getElementById('roleSyncSelfRefBtn')?.addEventListener('click', () => {
  if (roleEditorState.mode === 'edit' && roleEditorState.name) {
    void syncRoleAvatarToSelfRefAction(roleEditorState.name);
  }
});

document.getElementById('roleAvatarUploadInput')?.addEventListener('change', async function () {
  const file = this.files && this.files[0];
  this.value = '';
  if (!file || roleEditorState.mode !== 'edit' || !roleEditorState.name) return;
  if (file.size > 3 * 1024 * 1024) {
    showConsoleToast('角色头像文件过大（上限 3MB）');
    return;
  }
  const roleName = roleEditorState.name;
  const uploadBtn = document.getElementById('roleUploadAvatarBtn');
  if (uploadBtn) uploadBtn.disabled = true;
  try {
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('读取头像文件失败'));
      reader.readAsDataURL(file);
    });
    const isRaster = !/\.svg$/i.test(file.name) && file.type !== 'image/svg+xml';
    const r = await api('/api/roles/avatar', 'POST', {
      name: roleName,
      fileName: file.name,
      data: dataUrl,
      syncSelfRef: isRaster,
    });
    if (!r?.ok) {
      showConsoleToast(r?.error || '上传角色头像失败');
      return;
    }
    invalidateRoleAvatarCache(roleName);
    if (r.selfRefSync?.synced) notifySelfRefSynced();
    await refreshRoles({ force: true });
    await openRoleForEdit(roleName, { scrollToEditor: false });
    showConsoleToast(
      r.selfRefSync?.synced
        ? `已更新「${roleName}」头像并同步为生图工作室「本人」参考图`
        : `已更新「${roleName}」专属头像`
    );
  } catch (err) {
    showConsoleToast('上传头像失败：' + (err?.message ?? err));
  } finally {
    if (uploadBtn) uploadBtn.disabled = false;
  }
});

function extractYamlNameFromMarkdownClient(mdText, fallbackStem) {
  const norm = String(mdText ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = norm.split('\n');
  const endIdx = detectLeadingFrontmatterEndClient(lines);
  if (endIdx > 0) {
    for (let i = 1; i < endIdx; i += 1) {
      const m = /^name\s*:\s*(.+)$/.exec(lines[i].trim());
      if (m) {
        const rawVal = m[1].trim().replace(/^["']|["']$/g, '').trim();
        if (rawVal) return rawVal;
      }
    }
  }
  return fallbackStem || '导入角色';
}

document.getElementById('roleImportCardBtn')?.addEventListener('click', () => {
  document.getElementById('roleImportCardInput')?.click();
});

document.getElementById('roleImportCardInput')?.addEventListener('change', async function () {
  const file = this.files && this.files[0];
  this.value = '';
  if (!file) return;
  if (file.size > 12 * 1024 * 1024) {
    showConsoleToast('角色卡文件过大（上限 12MB）');
    return;
  }
  const btn = document.getElementById('roleImportCardBtn');
  if (btn) btn.disabled = true;
  setRoleMsg(`正在解析角色卡「${file.name}」…`);
  try {
    if (/\.(md|markdown)$/i.test(file.name) || file.type === 'text/markdown') {
      const text = await file.text();
      const stem = file.name.replace(/\.(md|markdown)$/i, '').replace(/^card\.[A-Za-z0-9-]+$/i, '');
      const rawName = extractYamlNameFromMarkdownClient(text, stem);
      const safeName = String(rawName || '导入角色')
        .trim()
        .replace(/[^\p{L}\p{N}_-]+/gu, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 40) || '导入角色';
      const r = await api('/api/roles', 'POST', { name: safeName, content: text });
      if (!r?.ok) {
        setRoleMsg(r?.error || '导入 Markdown 角色卡失败', false);
        showConsoleToast(r?.error || '导入 Markdown 角色卡失败');
        return;
      }
      showConsoleToast(`已导入 YAML/Markdown 角色卡「${safeName}」`);
      await refreshRoles({ force: true });
      await openRoleForEdit(safeName, { scrollToEditor: true });
      return;
    }
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('读取文件失败'));
      reader.readAsDataURL(file);
    });
    const r = await api('/api/roles/import-card', 'POST', { data: dataUrl, overwrite: true });
    if (!r?.ok) {
      setRoleMsg(r?.error || '导入角色卡失败', false);
      showConsoleToast(r?.error || '导入角色卡失败');
      return;
    }
    invalidateRoleAvatarCache(r.role);
    if (r.selfRefSync?.synced) notifySelfRefSynced();
    const loreTip = r.loreEntriesSaved > 0 ? `（含内嵌世界书 ${r.loreEntriesSaved} 条）` : '';
    showConsoleToast(`已导入角色卡「${r.role}」${loreTip}`);
    await refreshRoles({ force: true });
    await openRoleForEdit(r.role, { scrollToEditor: true });
    if (r.loreEntriesSaved > 0) {
      const loreDet = document.getElementById('roleLorebookDetails');
      if (loreDet) loreDet.open = true;
    }
  } catch (err) {
    setRoleMsg('导入失败：' + (err?.message ?? err), false);
    showConsoleToast('导入失败：' + (err?.message ?? err));
  } finally {
    if (btn) btn.disabled = false;
  }
});

let lastRolesRenderSig = '';
async function refreshRoles({ force = false } = {}) {
  if (typeof refreshCompanionState === 'function') {
    void refreshCompanionState({ fillForm: !compFormLoaded });
  }
  if (typeof refreshGroupStyles === 'function') {
    void refreshGroupStyles();
  }
  try {
    const r = await api('/api/roles');
    if (r.limits?.injectMaxChars) {
      roleInjectMax = Number(r.limits.injectMaxChars) || roleInjectMax;
      const input = document.getElementById('roleInjectMax');
      if (input && document.activeElement !== input) input.value = String(roleInjectMax);
    }
    const names = Array.isArray(r.roles) ? r.roles : [];
    if (r.overrides && typeof r.overrides === 'object' && typeof sessionRoleOverridesCache !== 'undefined') {
      sessionRoleOverridesCache = r.overrides;
    }
    const activeOverrides = (r.overrides && typeof r.overrides === 'object') ? r.overrides : {};
    roleCache = Array.isArray(r.summaries) && r.summaries.length === names.length
      ? r.summaries
      : names.map((name) => ({ name, chars: 0, bytes: 0, excerpt: '', truncated: false }));
    if (roleEditorState.mode === 'edit' && roleEditorState.name) {
      refreshRoleEditorAvatarBar(roleEditorState.name);
    }
    refreshRoleTrialSessionBar(roleEditorState.mode === 'edit' ? roleEditorState.name : '');
    const nextSig = JSON.stringify({
      current: r.current || '',
      overrides: activeOverrides,
      editMode: roleEditorState.mode,
      editName: roleEditorState.name || '',
      injectMax: roleInjectMax,
      avatarBust: roleAvatarCacheBust,
      items: roleCache.map((it) => [
        it.name, it.chars, it.bytes, it.excerpt, it.truncated, it.hasModeTags,
        it.injectedV1, it.injectedV2, it.avatar || '', Boolean(it.hasAvatar),
        it.tagline || '', it.version || '', Array.isArray(it.tags) ? it.tags.join(',') : '',
      ]),
    });
    const box = document.getElementById('roleList');
    const pillEl = document.getElementById('personaActiveRolePill');
    if (pillEl) {
      pillEl.textContent = r.current ? `当前：${r.current}` : '当前：未启用角色';
      pillEl.className = r.current ? 'pill g' : 'pill';
    }
    if (!force && nextSig === lastRolesRenderSig && box && box.children.length > 0) {
      const hint = document.getElementById('roleListHint');
      if (hint) hint.textContent = roleCache.length ? `共 ${roleCache.length} 个 · 当前启用：${r.current || '无'}` : '';
      return;
    }
    lastRolesRenderSig = nextSig;
    box.replaceChildren();
    if (!roleCache.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.innerHTML = '<strong>还没有人格</strong><p>可打开「人格集市 (agy-soul)」一键领养官方/社区角色卡，或在下方新建人格。</p>';
      box.appendChild(empty);
    }
    for (const role of roleCache) {
      const isCurrent = role.name === r.current;
      const isEditing = roleEditorState.mode === 'edit' && roleEditorState.name === role.name;
      const item = document.createElement('div');
      item.className = 'persona-item' + (isCurrent ? ' active' : '') + (isEditing ? ' editing' : '');
      item.dataset.roleName = role.name;

      const topRow = document.createElement('div');
      topRow.className = 'persona-card-top';
      const avWrap = document.createElement('div');
      avWrap.className = 'persona-avatar-wrap';
      const avImg = document.createElement('img');
      avImg.className = 'persona-avatar-thumb';
      avImg.alt = `${role.name} 头像`;
      avImg.hidden = true;
      const avFallback = document.createElement('span');
      avFallback.className = 'persona-avatar-fallback';
      avFallback.textContent = roleAvatarInitial(role.displayName || role.name);
      avWrap.append(avImg, avFallback);
      if (role.hasAvatar && role.avatar) {
        bindRoleAvatarImg(avImg, avFallback, role.name, role.avatar);
      }

      const headWrap = document.createElement('div');
      headWrap.style.minWidth = '0';
      headWrap.style.flex = '1';
      const head = document.createElement('span');
      head.className = 'persona-item-head';
      const title = document.createElement('strong');
      title.textContent = role.name;
      head.appendChild(title);
      if (isCurrent) {
        const badge = document.createElement('span');
        badge.className = 'persona-badge';
        badge.textContent = '✓ 当前启用中';
        head.appendChild(badge);
      }
      if (role.version) {
        const vBadge = document.createElement('span');
        vBadge.className = 'pill';
        vBadge.style.fontSize = '11px';
        vBadge.textContent = `v${role.version}`;
        head.appendChild(vBadge);
      }
      const boundKeysForCard = Object.entries(activeOverrides).filter(([, rn]) => rn === role.name).map(([k]) => k);
      if (boundKeysForCard.length > 0) {
        const sBadge = document.createElement('span');
        sBadge.className = 'pill b';
        sBadge.style.fontSize = '11px';
        sBadge.title = '专属试聊会话：' + boundKeysForCard.join(', ');
        sBadge.textContent = `试聊绑定 ${boundKeysForCard.length}`;
        head.appendChild(sBadge);
      }
      if (role.truncated) {
        const badge = document.createElement('span');
        badge.className = 'persona-badge warn';
        badge.textContent = '超出上限';
        badge.title = `有效内容 ${role.charsV2 ?? role.chars} 字符，超出上限 ${roleInjectMax}`;
        head.appendChild(badge);
      }
      headWrap.appendChild(head);
      if (Array.isArray(role.tags) && role.tags.length > 0) {
        const tagRow = document.createElement('div');
        tagRow.className = 'persona-tag-row';
        for (const t of role.tags.slice(0, 4)) {
          const chip = document.createElement('span');
          chip.className = 'persona-tag-chip';
          chip.textContent = t;
          tagRow.appendChild(chip);
        }
        headWrap.appendChild(tagRow);
      }
      topRow.append(avWrap, headWrap);

      const meta = document.createElement('small');
      const injection = `注入 ${role.injectedV2 ?? role.chars} 字符`;
      const descLine = role.tagline || role.excerpt || '';
      meta.textContent = `共 ${role.chars} 字符 · ${injection}${descLine ? ' · ' + descLine : ''}`;

      const actions = document.createElement('div');
      actions.className = 'persona-item-actions';
      const applyBtn = document.createElement('button');
      applyBtn.type = 'button';
      applyBtn.className = isCurrent ? 'small' : 'small primary';
      applyBtn.textContent = isCurrent ? '停用此人格' : '启用此人格';
      applyBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        applyActiveRole(isCurrent ? null : role.name);
      });

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'small';
      editBtn.textContent = '✎\uFE0E 编辑内容';
      editBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        openRoleForEdit(role.name, { scrollToEditor: true });
      });

      actions.append(applyBtn, editBtn);
      if (role.hasAvatar && role.avatar && !/\.svg$/i.test(String(role.avatar))) {
        const syncSelfBtn = document.createElement('button');
        syncSelfBtn.type = 'button';
        syncSelfBtn.className = 'small';
        syncSelfBtn.title = '将此角色卡绑定的头像一键设为 AGY 生图工作室「本人」主设参考图';
        syncSelfBtn.textContent = '同步生图本人';
        syncSelfBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          void syncRoleAvatarToSelfRefAction(role.name);
        });
        actions.appendChild(syncSelfBtn);
      }

      item.append(topRow, meta, actions);
      item.addEventListener('click', () => openRoleForEdit(role.name, { scrollToEditor: true }));
      box.appendChild(item);
    }
    if (!window.__rolesInitialStaggered && currentConsolePage === 'persona' && typeof window.staggerRevealCards === 'function') {
      window.__rolesInitialStaggered = true;
      window.staggerRevealCards(box.querySelectorAll('.persona-item'), { baseDelay: 40, stepMs: 42 });
    }
    const hint = document.getElementById('roleListHint');
    if (hint) hint.textContent = roleCache.length ? `共 ${roleCache.length} 个 · 当前启用：${r.current || '无'}` : '';
    renderRoleEditor();
    // 仅在首次进入页面时默认预载当前启用角色到编辑器；手动点击清空/新建后不被 4 秒轮询覆盖
    if (!window.__initialRolePreloaded && roleEditorState.mode === 'new' && !document.getElementById('newRoleName').value && r.current && names.includes(r.current)) {
      window.__initialRolePreloaded = true;
      void openRoleForEdit(r.current, { scrollToEditor: false });
    } else if (names.length > 0) {
      window.__initialRolePreloaded = true;
    }
  } catch (error) {
    document.getElementById('roleList').textContent = '加载失败：' + (error?.message ?? error);
  }
}

// ── 人格集市 (Soul Market · 兼容 SparkBubble/agy-soul-cards 与 GitHub 角色卡) ──
const SOUL_LANG_LABELS = {
  'zh-CN': '简体中文',
  en: 'English',
  ja: '日本語',
};

let soulMarketLoadedOnce = false;
let soulMarketReqSeq = 0;
let soulMarketCardsCache = [];
let soulMarketCurrentPreview = null;
let soulMarketImeComposing = false;
let soulMarketSearchTimer = 0;

function setSoulMarketStatus(text, ok) {
  const el = document.getElementById('soulMarketStatusMsg');
  if (!el) return;
  el.textContent = text;
  el.className = ok === undefined ? 'meta u-mt-6' : (ok ? 'meta ok u-mt-6' : 'meta err u-mt-6');
}

function renderSoulMarketGrid(cards = soulMarketCardsCache) {
  const grid = document.getElementById('soulMarketGrid');
  if (!grid) return;
  grid.replaceChildren();
  if (!Array.isArray(cards) || !cards.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.style.gridColumn = '1 / -1';
    empty.innerHTML = '<strong>没有匹配的集市角色卡</strong><p>可切换语言为「全部语言」、清空搜索关键词，或直接粘贴 GitHub 角色卡链接预览领养。</p>';
    grid.appendChild(empty);
    return;
  }
  const selectedId = soulMarketCurrentPreview?.sourceType === 'catalog' ? soulMarketCurrentPreview.id : '';
  for (const item of cards) {
    const cardEl = document.createElement('div');
    cardEl.className = 'soul-market-card' + (selectedId && selectedId === item.id ? ' is-selected' : '');
    cardEl.dataset.soulCardId = item.id;

    const head = document.createElement('div');
    head.className = 'soul-market-card-head';

    const avWrap = document.createElement('div');
    avWrap.className = 'persona-avatar-wrap';
    const avFallback = document.createElement('span');
    avFallback.className = 'persona-avatar-fallback';
    avFallback.textContent = roleAvatarInitial(item.name || item.id);
    if (item.avatarPreviewUrl) {
      const avImg = document.createElement('img');
      avImg.className = 'persona-avatar-thumb';
      avImg.loading = 'lazy';
      avImg.alt = `${item.name} 头像`;
      avImg.hidden = true;
      avImg.onload = () => { avImg.hidden = false; avFallback.hidden = true; };
      avImg.onerror = () => { avImg.hidden = true; avFallback.hidden = false; };
      avImg.src = item.avatarPreviewUrl;
      avWrap.append(avImg, avFallback);
    } else {
      avWrap.appendChild(avFallback);
    }

    const titleBox = document.createElement('div');
    titleBox.className = 'soul-market-card-title-box';
    const titleRow = document.createElement('div');
    titleRow.className = 'soul-market-card-title-row';
    const nameStrong = document.createElement('strong');
    nameStrong.textContent = item.name || item.id;
    titleRow.appendChild(nameStrong);

    const tierPill = document.createElement('span');
    tierPill.className = item.tier === 'official' ? 'pill b' : 'pill';
    tierPill.style.fontSize = '11px';
    tierPill.textContent = item.tier === 'official' ? '官方' : '社区';
    titleRow.appendChild(tierPill);

    if (item.adoption?.installed) {
      const adPill = document.createElement('span');
      adPill.className = item.adoption.hasUpdate ? 'pill' : 'pill g';
      adPill.style.fontSize = '11px';
      adPill.textContent = item.adoption.hasUpdate ? '可更新' : '已领养';
      titleRow.appendChild(adPill);
    }

    const subMeta = document.createElement('div');
    subMeta.className = 'meta';
    const langText = Array.isArray(item.languages) ? item.languages.join(' / ') : item.displayLang;
    const authorText = item.author?.name ? `作者 ${item.author.name}` : '';
    const tokenText = item.estimatedTokens ? `约 ${item.estimatedTokens} tok` : `${item.chars || 0} 字`;
    subMeta.textContent = [authorText, langText, tokenText].filter(Boolean).join(' · ');

    titleBox.append(titleRow, subMeta);
    head.append(avWrap, titleBox);

    const summary = document.createElement('div');
    summary.className = 'soul-market-card-summary';
    summary.textContent = item.summary || item.tagline || '点击预览完整角色设定与灵魂锚点。';

    const tagWrap = document.createElement('div');
    tagWrap.className = 'persona-tag-row';
    for (const tag of (Array.isArray(item.tags) ? item.tags.slice(0, 4) : [])) {
      const chip = document.createElement('span');
      chip.className = 'persona-tag-chip';
      chip.textContent = tag;
      tagWrap.appendChild(chip);
    }

    const foot = document.createElement('div');
    foot.className = 'soul-market-card-foot';
    const footLeft = document.createElement('span');
    footLeft.className = 'meta';
    const likes = Number(item.stats?.likes) || 0;
    footLeft.textContent = `v${item.version || '1.0.0'}${likes > 0 ? ` · 热度 ${likes}` : ''}${item.license ? ` · ${item.license}` : ''}`;

    const prevBtn = document.createElement('button');
    prevBtn.type = 'button';
    prevBtn.className = 'small primary';
    prevBtn.textContent = item.adoption?.installed ? '预览 / 重领' : '预览与领养';
    prevBtn.addEventListener('click', () => {
      const prefLang = document.getElementById('soulMarketLangSelect')?.value || item.displayLang || 'zh-CN';
      void openSoulMarketCardPreview(item.id, prefLang === 'all' ? (item.displayLang || 'zh-CN') : prefLang);
    });

    foot.append(footLeft, prevBtn);
    cardEl.append(head, summary);
    if (tagWrap.children.length > 0) cardEl.appendChild(tagWrap);
    cardEl.appendChild(foot);
    grid.appendChild(cardEl);
  }
}

async function loadSoulMarketCatalog({ forceRefresh = false } = {}) {
  const seq = ++soulMarketReqSeq;
  const lang = document.getElementById('soulMarketLangSelect')?.value || 'zh-CN';
  const category = document.getElementById('soulMarketCategorySelect')?.value || 'all';
  const sort = document.getElementById('soulMarketSortSelect')?.value || 'recommended';
  const q = document.getElementById('soulMarketSearchInput')?.value?.trim() || '';
  const refreshBtn = document.getElementById('soulMarketRefreshBtn');
  if (refreshBtn) refreshBtn.disabled = true;
  setSoulMarketStatus('正在同步 agy-soul-cards 人格集市目录…');
  try {
    const params = new URLSearchParams({ lang, category, sort });
    if (q) params.set('q', q);
    if (forceRefresh) params.set('refresh', '1');
    const r = await api('/api/roles/soul-market/catalog?' + params.toString());
    if (seq !== soulMarketReqSeq) return;
    if (!r?.ok) {
      setSoulMarketStatus(r?.error || '加载人格集市失败', false);
      return;
    }
    soulMarketLoadedOnce = true;
    soulMarketCardsCache = Array.isArray(r.cards) ? r.cards : [];
    const cntMeta = document.getElementById('soulMarketCountMeta');
    if (cntMeta) cntMeta.textContent = `（${r.filteredCount ?? soulMarketCardsCache.length}/${r.totalCount ?? soulMarketCardsCache.length} 张）`;
    const channelNote = r.stale && r.warning
      ? r.warning
      : `已同步集市（通道：${r.channelId || 'cdn'} · 共 ${r.filteredCount ?? soulMarketCardsCache.length} 张匹配角色卡）`;
    setSoulMarketStatus(channelNote, !r.stale);
    renderSoulMarketGrid(soulMarketCardsCache);
  } catch (err) {
    if (seq !== soulMarketReqSeq) return;
    setSoulMarketStatus('加载人格集市失败：' + (err?.message ?? err), false);
  } finally {
    if (refreshBtn) refreshBtn.disabled = false;
  }
}

function renderSoulMarketPreviewDrawer(data) {
  const box = document.getElementById('soulMarketPreviewBox');
  if (!box) return;
  if (!data) {
    soulMarketCurrentPreview = null;
    box.hidden = true;
    box.replaceChildren();
    renderSoulMarketGrid(soulMarketCardsCache);
    return;
  }
  soulMarketCurrentPreview = data;
  box.hidden = false;
  renderSoulMarketGrid(soulMarketCardsCache);

  const langs = Array.isArray(data.languages) && data.languages.length > 0 ? data.languages : [data.lang || 'zh-CN'];
  const langPillsHtml = langs.length > 1
    ? `<div class="soul-market-lang-pills"><span class="meta">语言版本：</span>${langs.map((l) => (
      `<button type="button" class="small ${l === data.lang ? 'primary' : ''}" data-soul-preview-lang="${esc(l)}">${esc(SOUL_LANG_LABELS[l] || l)}</button>`
    )).join('')}</div>`
    : '';

  const creditParts = [
    data.author ? `作者：${data.author}` : '',
    data.license ? `协议：${data.license}` : '',
    data.avatarCredit ? `头像署名：${data.avatarCredit}` : '',
    data.avatarCreditNote ? `(${data.avatarCreditNote})` : '',
  ].filter(Boolean).join(' · ');

  const anchorHtml = data.anchor
    ? `<div class="meta"><strong>灵魂锚点：</strong>${esc(data.anchor)}</div>`
    : '';

  const canSyncSelf = Boolean(data.avatarIsRaster && data.avatarDataUrl);
  const syncLabelText = canSyncSelf
    ? '同步角色头像至生图工作室「本人」主设参考图'
    : '同步头像至生图工作室「本人」参考图（当前卡片无位图头像）';

  box.innerHTML = `
    <div class="row" style="justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap">
      <div class="row" style="gap:12px;align-items:center;min-width:0;flex:1">
        <div class="persona-avatar-wrap is-lg">
          ${data.avatarDataUrl
            ? `<img class="persona-avatar-thumb" src="${esc(data.avatarDataUrl)}" alt="${esc(data.name)} 头像">`
            : `<span class="persona-avatar-fallback">${esc(roleAvatarInitial(data.name))}</span>`}
        </div>
        <div style="min-width:0;flex:1;display:flex;flex-direction:column;gap:4px">
          <div class="row" style="gap:6px;align-items:center;flex-wrap:wrap">
            <strong style="font-size:15px">${esc(data.name)}</strong>
            <span class="pill ${data.tier === 'official' ? 'b' : ''}">${data.tier === 'official' ? '官方角色卡' : (data.sourceType === 'github_url' ? 'GitHub 链接' : '社区角色卡')}</span>
            <span class="pill">v${esc(data.version || '1.0.0')}</span>
            <span class="meta">${esc(data.chars || 0)} 字符 · 约 ${esc(data.estimatedTokens || 0)} tokens</span>
          </div>
          ${data.tagline ? `<div style="font-size:12.5px;color:var(--text)">${esc(data.tagline)}</div>` : ''}
          ${creditParts ? `<div class="meta">${esc(creditParts)}</div>` : ''}
          ${(/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/discussions\/\d+/.test(String(data.stats?.discussionUrl || '')))
            ? `<div class="meta"><a href="${esc(data.stats.discussionUrl)}" target="_blank" rel="noopener noreferrer">参与 GitHub Discussions 社区点赞与讨论（${esc(data.stats.likes || 0)} 赞 · ${esc(data.stats.comments || 0)} 评论）</a></div>`
            : ''}
        </div>
      </div>
      ${langPillsHtml}
    </div>
    ${anchorHtml}
    <pre class="soul-market-md-preview">${esc(data.body || data.rawMarkdown || '')}</pre>
    <div class="row" style="gap:10px;align-items:center;flex-wrap:wrap">
      <div style="display:flex;align-items:center;gap:6px;min-width:210px">
        <label class="meta u-m-0" for="soulMarketTargetRoleInput" style="white-space:nowrap">保存名称：</label>
        <input type="text" id="soulMarketTargetRoleInput" data-no-autosave="1" value="${esc(data.suggestedRoleName || data.name || '')}" style="width:155px">
      </div>
      <label class="inline-check-label" style="display:inline-flex;align-items:center;gap:5px;margin:0;width:auto;cursor:pointer">
        <input type="checkbox" id="soulMarketApplyNowChk" data-no-autosave="1" checked style="width:auto">
        <span>领养后立即启用为当前人格</span>
      </label>
      <label class="inline-check-label" style="display:inline-flex;align-items:center;gap:5px;margin:0;width:auto;cursor:pointer">
        <input type="checkbox" id="soulMarketSyncSelfChk" data-no-autosave="1" ${canSyncSelf ? 'checked' : 'disabled'} style="width:auto">
        <span>${esc(syncLabelText)}</span>
      </label>
      <div class="row" style="gap:6px;margin-left:auto">
        <button type="button" class="small primary" id="soulMarketAdoptBtn">领养此角色卡</button>
        <button type="button" class="small" id="soulMarketClosePreviewBtn">收起预览</button>
      </div>
    </div>
    <div id="soulMarketConflictBox" class="soul-market-conflict-bar" hidden></div>
  `;

  box.querySelectorAll('[data-soul-preview-lang]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetLang = btn.dataset.soulPreviewLang;
      if (!targetLang || targetLang === data.lang) return;
      if (data.sourceType === 'github_url' && data.sourceUrl) {
        void previewSoulMarketGitHubUrl(data.sourceUrl, targetLang);
      } else {
        void openSoulMarketCardPreview(data.id, targetLang);
      }
    });
  });

  document.getElementById('soulMarketClosePreviewBtn')?.addEventListener('click', () => {
    renderSoulMarketPreviewDrawer(null);
  });

  document.getElementById('soulMarketAdoptBtn')?.addEventListener('click', () => {
    void adoptCurrentSoulMarketCard('');
  });
}

async function openSoulMarketCardPreview(cardId, lang = 'zh-CN') {
  if (!cardId) return;
  setSoulMarketStatus(`正在读取角色卡「${cardId}」(${lang}) 预览与头像…`);
  try {
    const r = await api(`/api/roles/soul-market/preview?id=${encodeURIComponent(cardId)}&lang=${encodeURIComponent(lang)}`);
    if (!r?.ok) {
      setSoulMarketStatus(r?.error || '读取角色卡预览失败', false);
      showConsoleToast(r?.error || '读取角色卡预览失败');
      return;
    }
    setSoulMarketStatus(`已载入「${r.name}」(${r.lang}) 预览，确认选项后点「领养此角色卡」即可落盘。`, true);
    renderSoulMarketPreviewDrawer(r);
    document.getElementById('soulMarketPreviewBox')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (err) {
    setSoulMarketStatus('读取预览失败：' + (err?.message ?? err), false);
  }
}

async function previewSoulMarketGitHubUrl(rawUrl, lang = '') {
  const urlVal = String(rawUrl ?? document.getElementById('soulMarketUrlInput')?.value ?? '').trim();
  if (!urlVal) {
    showConsoleToast('请先粘贴 GitHub 角色卡 .md 文件或目录链接');
    return;
  }
  const chosenLang = lang || document.getElementById('soulMarketLangSelect')?.value || 'zh-CN';
  const btn = document.getElementById('soulMarketUrlPreviewBtn');
  if (btn) btn.disabled = true;
  setSoulMarketStatus('正在从 GitHub 解析角色卡与头像资源…');
  try {
    const r = await api('/api/roles/soul-market/import-url', 'POST', {
      url: urlVal,
      lang: chosenLang === 'all' ? 'zh-CN' : chosenLang,
    });
    if (!r?.ok) {
      setSoulMarketStatus(r?.error || '解析 GitHub 角色卡链接失败', false);
      showConsoleToast(r?.error || '解析 GitHub 角色卡链接失败');
      return;
    }
    r.sourceUrl = urlVal;
    setSoulMarketStatus(`已解析 GitHub 角色卡「${r.name}」，确认后可一键领养。`, true);
    renderSoulMarketPreviewDrawer(r);
  } catch (err) {
    setSoulMarketStatus('解析链接失败：' + (err?.message ?? err), false);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function adoptCurrentSoulMarketCard(strategy = '') {
  const data = soulMarketCurrentPreview;
  if (!data) return;
  const roleName = document.getElementById('soulMarketTargetRoleInput')?.value?.trim() || data.suggestedRoleName || data.name;
  const applyNow = Boolean(document.getElementById('soulMarketApplyNowChk')?.checked);
  const syncSelfRef = Boolean(document.getElementById('soulMarketSyncSelfChk')?.checked && !document.getElementById('soulMarketSyncSelfChk')?.disabled);
  const adoptBtn = document.getElementById('soulMarketAdoptBtn');
  const conflictBox = document.getElementById('soulMarketConflictBox');
  if (adoptBtn) adoptBtn.disabled = true;
  try {
    const payload = {
      roleName,
      lang: data.lang || 'zh-CN',
      applyNow,
      syncSelfRef,
      ...(strategy ? { strategy } : {}),
    };
    if (data.sourceType === 'github_url') {
      payload.url = data.sourceUrl || document.getElementById('soulMarketUrlInput')?.value?.trim() || '';
    } else {
      payload.id = data.id;
    }
    const r = await api('/api/roles/soul-market/adopt', 'POST', payload);
    if (!r?.ok && r?.conflict) {
      if (conflictBox) {
        conflictBox.hidden = false;
        conflictBox.innerHTML = `
          <span style="font-size:12px;color:var(--text-strong)">${esc(r.message || `本地已存在同名人格「${roleName}」且有本地修改。`)}</span>
          <div class="row" style="gap:6px">
            <button type="button" class="small primary" id="soulConflictBackupOverwriteBtn">备份旧版并覆盖</button>
            <button type="button" class="small" id="soulConflictSaveCopyBtn">另存为新副本</button>
          </div>
        `;
        document.getElementById('soulConflictBackupOverwriteBtn')?.addEventListener('click', () => {
          void adoptCurrentSoulMarketCard('backup_overwrite');
        });
        document.getElementById('soulConflictSaveCopyBtn')?.addEventListener('click', () => {
          void adoptCurrentSoulMarketCard('save_copy');
        });
      }
      setSoulMarketStatus(r.message || '检测到同名角色冲突，请选择覆盖或另存为副本', false);
      return;
    }
    if (!r?.ok) {
      setSoulMarketStatus(r?.error || '领养角色卡失败', false);
      showConsoleToast(r?.error || '领养角色卡失败');
      return;
    }
    if (conflictBox) { conflictBox.hidden = true; conflictBox.replaceChildren(); }
    invalidateRoleAvatarCache(r.role);
    if (r.selfRefSync?.synced) notifySelfRefSynced();
    const tips = [];
    if (r.appliedGlobal) tips.push('已设为当前人格');
    if (r.selfRefSync?.synced) tips.push('头像已设为生图本人主设');
    const summaryMsg = `已领养角色卡「${r.role}」${tips.length ? '（' + tips.join(' · ') + '）' : ''}`;
    setSoulMarketStatus(summaryMsg, true);
    setRoleMsg(summaryMsg, true);
    showConsoleToast(summaryMsg);
    await Promise.all([
      refreshRoles({ force: true }),
      r.appliedGlobal && typeof refresh === 'function' ? refresh() : Promise.resolve(),
      soulMarketLoadedOnce ? loadSoulMarketCatalog({ forceRefresh: false }) : Promise.resolve(),
    ]);
    await openRoleForEdit(r.role, { scrollToEditor: false });
  } catch (err) {
    setSoulMarketStatus('领养失败：' + (err?.message ?? err), false);
    showConsoleToast('领养失败：' + (err?.message ?? err));
  } finally {
    if (adoptBtn) adoptBtn.disabled = false;
  }
}

document.getElementById('openSoulMarketBtn')?.addEventListener('click', () => {
  const det = document.getElementById('soulMarketDetails');
  if (!det) return;
  det.open = true;
  det.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  if (!soulMarketLoadedOnce) void loadSoulMarketCatalog({ forceRefresh: false });
});

document.getElementById('soulMarketDetails')?.addEventListener('toggle', function () {
  if (this.open && !soulMarketLoadedOnce) {
    void loadSoulMarketCatalog({ forceRefresh: false });
  }
});

['soulMarketLangSelect', 'soulMarketCategorySelect', 'soulMarketSortSelect'].forEach((selId) => {
  document.getElementById(selId)?.addEventListener('change', () => {
    void loadSoulMarketCatalog({ forceRefresh: false });
  });
});

document.getElementById('soulMarketRefreshBtn')?.addEventListener('click', () => {
  void loadSoulMarketCatalog({ forceRefresh: true });
});

document.getElementById('soulMarketSearchInput')?.addEventListener('compositionstart', () => {
  soulMarketImeComposing = true;
});
document.getElementById('soulMarketSearchInput')?.addEventListener('compositionend', () => {
  soulMarketImeComposing = false;
  if (soulMarketSearchTimer) clearTimeout(soulMarketSearchTimer);
  soulMarketSearchTimer = setTimeout(() => { void loadSoulMarketCatalog({ forceRefresh: false }); }, 180);
});
document.getElementById('soulMarketSearchInput')?.addEventListener('input', () => {
  if (soulMarketImeComposing) return;
  if (soulMarketSearchTimer) clearTimeout(soulMarketSearchTimer);
  soulMarketSearchTimer = setTimeout(() => { void loadSoulMarketCatalog({ forceRefresh: false }); }, 220);
});

document.getElementById('soulMarketUrlPreviewBtn')?.addEventListener('click', () => {
  void previewSoulMarketGitHubUrl();
});
document.getElementById('soulMarketUrlInput')?.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') {
    ev.preventDefault();
    void previewSoulMarketGitHubUrl();
  }
});

// ── 结构化灵魂锚点 (anchor) 快捷栏与 YAML Frontmatter 双向同步 ──────────────────
function parseRoleYamlQuickFieldsClient(rawMd) {
  const norm = String(rawMd ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = norm.split('\n');
  const endIdx = detectLeadingFrontmatterEndClient(lines);
  const out = {
    hasFrontmatter: endIdx > 0,
    endIdx,
    lines,
    fields: { anchor: '', tagline: '', tags: '', author: '', license: '', avatarCredit: '' },
    rawKeys: [],
    extraMap: {},
  };
  if (endIdx <= 0) return out;
  for (let i = 1; i < endIdx; i += 1) {
    const line = lines[i];
    const m = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1];
    let val = m[2].trim();
    if (!val) {
      const listItems = [];
      let j = i + 1;
      while (j < endIdx && /^\s*-\s+/.test(lines[j])) {
        listItems.push(lines[j].replace(/^\s*-\s+/, '').trim().replace(/^["']|["']$/g, ''));
        j += 1;
      }
      if (listItems.length) {
        val = listItems.join(', ');
        i = j - 1;
      }
    } else if (val.startsWith('[') && val.endsWith(']')) {
      val = val.slice(1, -1).split(',').map((x) => x.trim().replace(/^["']|["']$/g, '')).filter(Boolean).join(', ');
    } else if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      try {
        val = val.startsWith('"') ? JSON.parse(val) : val.slice(1, -1).replace(/''/g, "'");
      } catch {
        val = val.slice(1, -1);
      }
    }
    out.rawKeys.push(key);
    out.extraMap[key] = val;
    if (Object.hasOwn(out.fields, key)) {
      out.fields[key] = String(val ?? '');
    }
  }
  return out;
}

function formatYamlScalarClient(val) {
  const s = String(val ?? '').trim();
  if (!s) return '""';
  if (/[:#\[\]{}&*!|>'"%@`]|^[-?]|\n/.test(s) || /^\s|\s$/.test(s)) {
    return JSON.stringify(s);
  }
  return s;
}

function syncQuickMetaFromEditorText(mdText) {
  const parsed = parseRoleYamlQuickFieldsClient(mdText);
  const map = {
    roleQuickAnchorInput: parsed.fields.anchor,
    roleQuickTaglineInput: parsed.fields.tagline,
    roleQuickTagsInput: parsed.fields.tags,
    roleQuickAuthorInput: parsed.fields.author,
    roleQuickLicenseInput: parsed.fields.license,
    roleQuickAvatarCreditInput: parsed.fields.avatarCredit,
  };
  for (const [id, val] of Object.entries(map)) {
    const el = document.getElementById(id);
    if (el && document.activeElement !== el) el.value = val || '';
  }
}

function collectQuickMetaInputsClient() {
  return {
    anchor: document.getElementById('roleQuickAnchorInput')?.value?.trim() || '',
    tagline: document.getElementById('roleQuickTaglineInput')?.value?.trim() || '',
    tags: document.getElementById('roleQuickTagsInput')?.value?.trim() || '',
    author: document.getElementById('roleQuickAuthorInput')?.value?.trim() || '',
    license: document.getElementById('roleQuickLicenseInput')?.value?.trim() || '',
    avatarCredit: document.getElementById('roleQuickAvatarCreditInput')?.value?.trim() || '',
  };
}

function applyQuickMetaToEditorText() {
  const ta = document.getElementById('newRoleContent');
  if (!ta) return;
  const quick = collectQuickMetaInputsClient();
  const roleName = document.getElementById('newRoleName')?.value?.trim() || roleEditorState.name || '自定义角色';
  const parsed = parseRoleYamlQuickFieldsClient(ta.value);
  const bodyLines = parsed.hasFrontmatter ? parsed.lines.slice(parsed.endIdx + 1) : parsed.lines;
  const bodyText = bodyLines.join('\n').replace(/^\n+/, '');

  const merged = { ...(parsed.hasFrontmatter ? parsed.extraMap : {}) };
  if (!merged.schemaVersion) merged.schemaVersion = '1';
  if (!merged.kind) merged.kind = 'character';
  if (!merged.name) merged.name = roleName;
  for (const k of ['tagline', 'anchor', 'author', 'license', 'avatarCredit']) {
    if (quick[k]) merged[k] = quick[k];
    else delete merged[k];
  }
  const tagArr = quick.tags.split(/[,，]+/).map((t) => t.trim()).filter(Boolean);
  if (tagArr.length) merged.tags = `[${tagArr.map((t) => formatYamlScalarClient(t)).join(', ')}]`;
  else delete merged.tags;

  const preferredOrder = [
    'schemaVersion', 'id', 'kind', 'name', 'tagline', 'avatar', 'avatarCredit',
    'avatarCreditNote', 'author', 'license', 'defaultMode', 'anchor', 'tags',
    'source', 'version', 'createdAt', 'updatedAt',
  ];
  const seen = new Set();
  const yamlLines = ['---'];
  const emitKey = (k) => {
    if (seen.has(k) || merged[k] === undefined || merged[k] === '') return;
    seen.add(k);
    if (k === 'schemaVersion' && /^\d+$/.test(String(merged[k]))) {
      yamlLines.push(`schemaVersion: ${merged[k]}`);
    } else if (k === 'tags' && String(merged[k]).startsWith('[')) {
      yamlLines.push(`tags: ${merged[k]}`);
    } else {
      yamlLines.push(`${k}: ${formatYamlScalarClient(merged[k])}`);
    }
  };
  preferredOrder.forEach(emitKey);
  Object.keys(merged).forEach(emitKey);
  yamlLines.push('---');

  ta.value = `${yamlLines.join('\n')}\n\n${bodyText}`;
  updateRoleEditorWarnings();
  setRoleMsg('已将灵魂锚点与署名元数据写入 YAML 头部，点「保存」落盘生效', true);
  showConsoleToast('已同步至 YAML Frontmatter');
}

document.getElementById('roleQuickApplyMetaBtn')?.addEventListener('click', () => {
  applyQuickMetaToEditorText();
});

document.getElementById('newRoleContent')?.addEventListener('change', function () {
  syncQuickMetaFromEditorText(this.value);
});

// ── 指定会话试聊预选绑定（不改动全局默认人格） ─────────────────────────────────
function resolveSelectedTrialSessionKey() {
  const sel = document.getElementById('roleTrialSessionSelect');
  if (!sel) return '';
  if (sel.value === '__custom__') {
    return document.getElementById('roleTrialCustomKeyInput')?.value?.trim() || '';
  }
  return String(sel.value || '').trim();
}

function refreshRoleTrialSessionBar(activeRoleName = '') {
  const sel = document.getElementById('roleTrialSessionSelect');
  const metaEl = document.getElementById('roleTrialBoundMeta');
  if (!sel) return;
  const prevVal = sel.value || 'desktop:pet';
  const overrides = (typeof sessionRoleOverridesCache === 'object' && sessionRoleOverridesCache) ? sessionRoleOverridesCache : {};
  const sessions = (typeof sessionListCache !== 'undefined' && Array.isArray(sessionListCache)) ? sessionListCache : [];

  const optionMap = new Map();
  const petBound = overrides['desktop:pet'] ? ` [当前绑定: ${overrides['desktop:pet']}]` : '';
  optionMap.set('desktop:pet', `桌面萌宠 (desktop:pet)${petBound}`);

  for (const row of sessions.slice(0, 40)) {
    const k = String(row?.key || '').trim();
    if (!k || optionMap.has(k)) continue;
    const title = String(row?.displayTitle || row?.name || k).trim();
    const bound = overrides[k] ? ` [当前绑定: ${overrides[k]}]` : '';
    optionMap.set(k, `${title} (${k})${bound}`);
  }
  for (const [k, rn] of Object.entries(overrides)) {
    if (!optionMap.has(k)) {
      optionMap.set(k, `${k} [当前绑定: ${rn}]`);
    }
  }

  sel.replaceChildren();
  for (const [val, label] of optionMap.entries()) {
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = label;
    sel.appendChild(opt);
  }
  const customOpt = document.createElement('option');
  customOpt.value = '__custom__';
  customOpt.textContent = '手动输入会话 Key…';
  sel.appendChild(customOpt);

  if (optionMap.has(prevVal) || prevVal === '__custom__') {
    sel.value = prevVal;
  } else {
    sel.value = 'desktop:pet';
  }
  const customInput = document.getElementById('roleTrialCustomKeyInput');
  if (customInput) customInput.hidden = sel.value !== '__custom__';

  if (metaEl) {
    const targetRole = activeRoleName || document.getElementById('newRoleName')?.value?.trim() || '';
    const boundHere = targetRole
      ? Object.entries(overrides).filter(([, rn]) => rn === targetRole).map(([k]) => k)
      : [];
    metaEl.textContent = boundHere.length
      ? `「${targetRole}」当前已专属绑定试聊：${boundHere.join('、')}`
      : '可将当前编辑角色单独绑定到桌宠或指定私聊/群聊试聊，不影响全局人格';
  }
}

document.getElementById('roleTrialSessionSelect')?.addEventListener('change', function () {
  const customInput = document.getElementById('roleTrialCustomKeyInput');
  if (customInput) {
    customInput.hidden = this.value !== '__custom__';
    if (!customInput.hidden) customInput.focus();
  }
});

document.getElementById('roleTrialBindBtn')?.addEventListener('click', async function () {
  const roleName = (roleEditorState.mode === 'edit' && roleEditorState.name)
    ? roleEditorState.name
    : (document.getElementById('newRoleName')?.value?.trim() || '');
  if (!roleName || !roleCache.some((it) => it.name === roleName)) {
    showConsoleToast('请先保存当前角色卡，再绑定到指定会话试聊');
    return;
  }
  const key = resolveSelectedTrialSessionKey();
  if (!key) {
    showConsoleToast('请选择或输入要试聊的会话 Key（如 desktop:pet 或 private:QQ号）');
    return;
  }
  this.disabled = true;
  try {
    const r = await api('/api/roles/session', 'POST', { key, role: roleName });
    if (!r?.ok) {
      showConsoleToast(r?.error || '绑定试聊会话失败');
      return;
    }
    if (r.overrides && typeof r.overrides === 'object' && typeof sessionRoleOverridesCache !== 'undefined') {
      sessionRoleOverridesCache = r.overrides;
    }
    const msg = `已将会话 ${r.key || key} 专属绑定为「${roleName}」（下轮试聊立即生效，不影响全局人格）`;
    setRoleMsg(msg, true);
    showConsoleToast(msg);
    await refreshRoles({ force: true });
    if (typeof renderUnifiedSessionsTable === 'function') renderUnifiedSessionsTable();
  } catch (err) {
    showConsoleToast('绑定失败：' + (err?.message ?? err));
  } finally {
    this.disabled = false;
  }
});

document.getElementById('roleTrialUnbindBtn')?.addEventListener('click', async function () {
  const key = resolveSelectedTrialSessionKey();
  if (!key) {
    showConsoleToast('请先选择要解除绑定的会话');
    return;
  }
  this.disabled = true;
  try {
    const r = await api('/api/roles/session', 'POST', { key, role: '' });
    if (!r?.ok) {
      showConsoleToast(r?.error || '恢复默认失败');
      return;
    }
    if (r.overrides && typeof r.overrides === 'object' && typeof sessionRoleOverridesCache !== 'undefined') {
      sessionRoleOverridesCache = r.overrides;
    }
    const msg = `会话 ${r.key || key} 已恢复跟随全局默认人格`;
    setRoleMsg(msg, true);
    showConsoleToast(msg);
    await refreshRoles({ force: true });
    if (typeof renderUnifiedSessionsTable === 'function') renderUnifiedSessionsTable();
  } catch (err) {
    showConsoleToast('操作失败：' + (err?.message ?? err));
  } finally {
    this.disabled = false;
  }
});

// ── AI 多模态共创写卡 / 改卡工作室 ──────────────────────────────────────────────
let coCreatePendingImage = null; // { dataUrl, fileName }

function setCoCreateStatus(text, ok) {
  const el = document.getElementById('coCreateStatusMsg');
  if (!el) return;
  el.textContent = text;
  el.className = ok === undefined ? 'meta u-mt-6' : (ok ? 'meta ok u-mt-6' : 'meta err u-mt-6');
}

function clearCoCreatePickedImage() {
  coCreatePendingImage = null;
  const inp = document.getElementById('coCreateImageInput');
  const wrap = document.getElementById('coCreateImgThumbWrap');
  const img = document.getElementById('coCreateImgThumb');
  const meta = document.getElementById('coCreateImgNameMeta');
  const clearBtn = document.getElementById('coCreateClearImgBtn');
  if (inp) inp.value = '';
  if (img) img.removeAttribute('src');
  if (wrap) wrap.hidden = true;
  if (clearBtn) clearBtn.hidden = true;
  if (meta) meta.textContent = '未选择图片（上传后 AI 会观察发色、瞳色、穿搭气质融入设定，并自动绑定为角色头像）';
}

document.getElementById('openRoleCoCreateBtn')?.addEventListener('click', () => {
  const det = document.getElementById('roleCoCreateDetails');
  if (!det) return;
  det.open = true;
  if (roleEditorState.mode === 'edit' && roleEditorState.name) {
    const nameInp = document.getElementById('coCreateRoleNameInput');
    if (nameInp && !nameInp.value.trim()) nameInp.value = roleEditorState.name;
  }
  det.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  document.getElementById('coCreatePromptInput')?.focus({ preventScroll: true });
});

document.getElementById('coCreateModeSelect')?.addEventListener('change', function () {
  const btn = document.getElementById('coCreateRunBtn');
  if (btn) btn.textContent = this.value === 'revise' ? '开始 AI 共创改卡' : '开始 AI 共创写卡';
  if (this.value === 'revise' && roleEditorState.mode === 'edit' && roleEditorState.name) {
    const nameInp = document.getElementById('coCreateRoleNameInput');
    if (nameInp) nameInp.value = roleEditorState.name;
  }
});

document.getElementById('coCreatePickImgBtn')?.addEventListener('click', () => {
  document.getElementById('coCreateImageInput')?.click();
});

document.getElementById('coCreateClearImgBtn')?.addEventListener('click', () => {
  clearCoCreatePickedImage();
});

document.getElementById('coCreateImageInput')?.addEventListener('change', async function () {
  const file = this.files && this.files[0];
  this.value = '';
  if (!file) return;
  if (file.size > 3 * 1024 * 1024) {
    showConsoleToast('共创参考图大小上限为 3MB');
    return;
  }
  try {
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('读取参考图失败'));
      reader.readAsDataURL(file);
    });
    coCreatePendingImage = { dataUrl, fileName: file.name };
    const wrap = document.getElementById('coCreateImgThumbWrap');
    const img = document.getElementById('coCreateImgThumb');
    const meta = document.getElementById('coCreateImgNameMeta');
    const clearBtn = document.getElementById('coCreateClearImgBtn');
    if (img) img.src = dataUrl;
    if (wrap) wrap.hidden = false;
    if (clearBtn) clearBtn.hidden = false;
    if (meta) meta.textContent = `已就绪：${file.name} (${Math.max(1, Math.round(file.size / 1024))} KB) · 将用于视觉共创并绑定为角色头像`;
  } catch (err) {
    showConsoleToast('读取图片失败：' + (err?.message ?? err));
  }
});

document.getElementById('coCreateCopyCliPromptBtn')?.addEventListener('click', async () => {
  const mode = document.getElementById('coCreateModeSelect')?.value || 'create';
  const roleName = document.getElementById('coCreateRoleNameInput')?.value?.trim()
    || (mode === 'revise' ? roleEditorState.name : '')
    || '';
  const prompt = document.getElementById('coCreatePromptInput')?.value?.trim() || '帮我设计一位有反差萌、说话自然的猫系终端搭档';
  const cliInstruction = mode === 'revise' && roleName
    ? `请使用 soul-card-studio 技能帮我修改角色卡「${roleName}」：先运行 inspect 读取最新内容和 sha256，按以下要求改卡并用乐观锁安全写回（保留现头像）：\n${prompt}`
    : `请使用 soul-card-studio 技能与我共创一张新的 agy-soul 角色卡${roleName ? `「${roleName}」` : ''}（采用薄专业面具范式，附一句话 anchor 灵魂锚点与 3 组对话示例，若我附了图请绑定为头像并同步本人参考图）：\n${prompt}`;
  try {
    await navigator.clipboard.writeText(cliInstruction);
    setCoCreateStatus('已复制 IDE 共创口令：回到 Antigravity 主聊天粘贴（可顺手拖入角色图片）即可边聊边改卡', true);
    showConsoleToast('已复制 IDE 共创口令');
  } catch {
    setCoCreateStatus('复制失败，请手动复制提示词发给 Antigravity Agent', false);
  }
});

document.getElementById('coCreateRunBtn')?.addEventListener('click', async function () {
  const mode = document.getElementById('coCreateModeSelect')?.value === 'revise' ? 'revise' : 'create';
  const paradigm = document.getElementById('coCreateParadigmSelect')?.value || 'gemineko_thin_mask';
  const roleName = document.getElementById('coCreateRoleNameInput')?.value?.trim()
    || (mode === 'revise' ? (document.getElementById('newRoleName')?.value?.trim() || roleEditorState.name || '') : '');
  const prompt = document.getElementById('coCreatePromptInput')?.value?.trim() || '';
  const saveNow = Boolean(document.getElementById('coCreateSaveNowChk')?.checked);
  const syncSelfRef = Boolean(document.getElementById('coCreateSyncSelfChk')?.checked);

  if (!prompt && !coCreatePendingImage) {
    setCoCreateStatus('请填写一句话设定灵感/改卡要求，或先选择一张角色参考图', false);
    showConsoleToast('请填写设定灵感或选择一张参考图');
    return;
  }
  const existingContent = mode === 'revise'
    ? (document.getElementById('newRoleContent')?.value || '')
    : '';

  this.disabled = true;
  setCoCreateStatus(coCreatePendingImage ? 'AI 正在观察参考图并撰写角色卡与灵魂锚点…' : 'AI 正在共创撰写角色卡与灵魂锚点…');
  try {
    const payload = {
      mode,
      paradigm,
      roleName,
      prompt,
      existingContent,
      saveNow,
      syncSelfRef,
      ...(coCreatePendingImage ? {
        imageDataUrl: coCreatePendingImage.dataUrl,
        fileName: coCreatePendingImage.fileName,
      } : {}),
      ...(saveNow && mode === 'revise' && roleEditorState.name === roleName && roleEditorState.sha256
        ? { expectedSha256: roleEditorState.sha256 }
        : {}),
    };
    let r = await api('/api/roles/co-create', 'POST', payload);
    if (!r?.ok && r?.conflict && r?.code === 'ERR_ROLE_SHA256_MISMATCH') {
      const okForce = await uiConfirm('该角色卡在外部已被修改。是否先自动备份外部版本到历史快照，再应用本次 AI 共创结果？');
      if (!okForce) {
        setCoCreateStatus('已取消覆盖外部修改版本', false);
        return;
      }
      r = await api('/api/roles/co-create', 'POST', { ...payload, forceOverwrite: true });
    }
    if (!r?.ok) {
      setCoCreateStatus(r?.error || 'AI 共创生成失败', false);
      showConsoleToast(r?.error || 'AI 共创生成失败');
      return;
    }

    const finalRole = r.role || roleName || '共创角色';
    const nameInput = document.getElementById('newRoleName');
    const contentTa = document.getElementById('newRoleContent');
    if (nameInput) nameInput.value = finalRole;
    if (contentTa) contentTa.value = r.content || '';
    syncQuickMetaFromEditorText(r.content || '');
    updateRoleEditorWarnings();

    const editorDet = document.getElementById('roleEditorDetails');
    if (editorDet) editorDet.open = true;

    if (r.saved) {
      invalidateRoleAvatarCache(finalRole);
      if (r.selfRefSync?.synced) notifySelfRefSynced();
      roleEditorState = { mode: 'edit', name: finalRole, sha256: r.sha256 || '' };
      renderRoleEditor();
      await refreshRoles({ force: true });
      refreshRoleEditorAvatarBar(finalRole);
      refreshRoleTrialSessionBar(finalRole);
      void loadRoleSnapshots(finalRole, roleEditReqSeq);
      const engineTip = r.usedFallback ? '本地离线模板' : r.engine;
      const doneMsg = `已完成共创并保存「${finalRole}」（引擎：${engineTip}${r.selfRefSync?.synced ? ' · 已同步生图本人主设' : ''}）`;
      setCoCreateStatus(doneMsg, true);
      setRoleMsg(doneMsg, true);
      showConsoleToast(doneMsg);
    } else {
      setCoCreateStatus(`已生成草稿「${finalRole}」到下方编辑器，检查无误后点「保存」即可落盘生效`, true);
      setRoleMsg(`AI 共创草稿「${finalRole}」已载入编辑器，请审阅后保存`, true);
      showConsoleToast('共创草稿已载入编辑器');
    }
  } catch (err) {
    setCoCreateStatus('共创请求异常：' + (err?.message ?? err), false);
    showConsoleToast('共创失败：' + (err?.message ?? err));
  } finally {
    this.disabled = false;
  }
});

// ── 分享 Markdown 与 agy-soul-cards 投稿包隐私 / 画师署名自检面板 ─────────────
let lastShareAuditCache = null;

function buildSharePatchMetaFromQuickBar() {
  const quick = collectQuickMetaInputsClient();
  const patch = {};
  for (const [k, v] of Object.entries(quick)) {
    if (v) patch[k] = v;
  }
  return patch;
}

function renderRoleShareAuditResult(audit) {
  lastShareAuditCache = audit || null;
  const summaryEl = document.getElementById('roleShareAuditSummary');
  const listEl = document.getElementById('roleShareAuditList');
  if (!summaryEl || !listEl) return;
  listEl.replaceChildren();
  if (!audit) {
    summaryEl.textContent = '尚未执行自检';
    summaryEl.className = 'meta u-mt-4';
    return;
  }
  const blockers = Array.isArray(audit.blockers) ? audit.blockers : [];
  const warnings = Array.isArray(audit.warnings) ? audit.warnings : [];

  if (blockers.length > 0) {
    summaryEl.textContent = `检出 ${blockers.length} 项高危隐私或密钥风险（勾选「自动脱敏」或手动清理后再公开分享）`;
    summaryEl.className = 'meta err u-mt-4';
  } else if (audit.readyForPr) {
    summaryEl.textContent = `自检通过（slug: ${audit.slug}）：未发现隐私泄露，且作者署名、协议与素材来源齐全，可直接复制分享或下载投稿包`;
    summaryEl.className = 'meta ok u-mt-4';
  } else {
    summaryEl.textContent = `隐私扫描通过（slug: ${audit.slug}），另有 ${warnings.length} 项投稿建议可按需在上方元数据快捷栏补充`;
    summaryEl.className = 'meta u-mt-4';
  }

  for (const b of blockers) {
    const row = document.createElement('div');
    row.className = 'soul-audit-item is-blocker';
    row.innerHTML = `<span class="pill">阻断项</span><span>${esc(b.message)}</span>`;
    listEl.appendChild(row);
  }
  for (const w of warnings) {
    const row = document.createElement('div');
    row.className = 'soul-audit-item' + (w.severity === 'info' ? '' : ' is-warn');
    row.innerHTML = `<span class="pill ${w.severity === 'info' ? 'g' : ''}">${w.severity === 'info' ? '已脱敏' : '提示'}</span><span>${esc(w.message)}</span>`;
    listEl.appendChild(row);
  }
}

async function runRoleShareInspect() {
  const roleName = document.getElementById('newRoleName')?.value?.trim() || roleEditorState.name || '未命名角色';
  const content = document.getElementById('newRoleContent')?.value || '';
  if (!content.trim()) {
    showConsoleToast('编辑器中还没有角色卡内容');
    return null;
  }
  const autoRedact = Boolean(document.getElementById('roleShareAutoRedactChk')?.checked);
  const r = await api('/api/roles/share-inspect', 'POST', {
    name: roleName,
    content,
    patchMeta: buildSharePatchMetaFromQuickBar(),
    autoRedact,
  });
  if (!r?.ok) {
    showConsoleToast(r?.error || '隐私自检失败');
    return null;
  }
  renderRoleShareAuditResult(r);
  return r;
}

document.getElementById('roleOpenShareBtn')?.addEventListener('click', () => {
  const box = document.getElementById('roleShareDrawerBox');
  if (!box) return;
  box.hidden = !box.hidden;
  if (!box.hidden) {
    box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    void runRoleShareInspect();
  }
});

document.getElementById('roleCloseShareBoxBtn')?.addEventListener('click', () => {
  const box = document.getElementById('roleShareDrawerBox');
  if (box) box.hidden = true;
});

document.getElementById('roleShareInspectBtn')?.addEventListener('click', () => {
  void runRoleShareInspect();
});

document.getElementById('roleShareAutoRedactChk')?.addEventListener('change', () => {
  void runRoleShareInspect();
});

document.getElementById('roleCopyShareMdBtn')?.addEventListener('click', async () => {
  const audit = await runRoleShareInspect();
  if (!audit) return;
  if (audit.blockers?.length > 0) {
    const proceed = await uiConfirm(`当前卡片仍存在 ${audit.blockers.length} 项隐私/密钥风险，确定仍要复制 Markdown 吗？`);
    if (!proceed) return;
  }
  try {
    await navigator.clipboard.writeText(audit.shareMarkdown || '');
    showConsoleToast(`已复制「${audit.displayName}」纯净分享 Markdown`);
  } catch {
    showConsoleToast('复制到剪贴板失败');
  }
});

document.getElementById('roleExportPackZipBtn')?.addEventListener('click', async function () {
  const roleName = document.getElementById('newRoleName')?.value?.trim() || roleEditorState.name || '未命名角色';
  const content = document.getElementById('newRoleContent')?.value || '';
  if (!content.trim()) {
    showConsoleToast('请先填写或载入角色卡内容');
    return;
  }
  const lang = document.getElementById('roleShareLangSelect')?.value || 'zh-CN';
  const category = document.getElementById('roleShareCategorySelect')?.value || 'companion';
  const githubHandle = document.getElementById('roleShareGithubInput')?.value?.trim() || '';
  const autoRedact = Boolean(document.getElementById('roleShareAutoRedactChk')?.checked);

  this.disabled = true;
  try {
    const r = await api('/api/roles/export-submission-pack', 'POST', {
      name: roleName,
      content,
      lang,
      category,
      githubHandle,
      patchMeta: buildSharePatchMetaFromQuickBar(),
      autoRedact,
    });
    if (r?.audit) renderRoleShareAuditResult(r.audit);
    if (!r?.ok) {
      showConsoleToast(r?.error || '导出投稿包失败');
      return;
    }
    const binStr = atob(r.zipBase64);
    const bytes = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i += 1) bytes[i] = binStr.charCodeAt(i);
    const blob = new Blob([bytes], { type: 'application/zip' });
    const dlUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = dlUrl;
    a.download = r.fileName || `agy-soul-card-${r.slug}.zip`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(dlUrl), 3000);
    showConsoleToast(`已导出投稿包 ${r.fileName}（含 ${r.files?.length || 3} 个标准文件）`);
  } catch (err) {
    showConsoleToast('导出失败：' + (err?.message ?? err));
  } finally {
    this.disabled = false;
  }
});


// ── 角色专属羁绊印象与第一人称手账（按角色 × 对话伙伴隔离 · 猫的记忆） ──────────
function clearRoleBondDiaryView(hint = '') {
  const cnt = document.getElementById('roleBondDiaryCount');
  const box = document.getElementById('roleDiaryList');
  const msg = document.getElementById('roleBondStatusMsg');
  const nickInp = document.getElementById('roleBondNicknameInput');
  const impInp = document.getElementById('roleBondImpressionInput');
  if (cnt) cnt.textContent = '';
  if (nickInp) nickInp.value = '';
  if (impInp) impInp.value = '';
  if (msg) msg.textContent = '选择或保存角色后即可查看/编辑专属羁绊手账';
  if (box) box.innerHTML = `<span class="meta">${esc(hint || '暂无专属手账')}</span>`;
}

function renderRoleDiaryListDom(roleName, diaries = []) {
  const box = document.getElementById('roleDiaryList');
  const cnt = document.getElementById('roleBondDiaryCount');
  if (!box) return;
  const list = Array.isArray(diaries) ? diaries : [];
  if (cnt) cnt.textContent = list.length ? `（${list.length} 篇手账）` : '（暂无手账）';
  if (!list.length) {
    box.innerHTML = `<span class="meta">「${esc(roleName)}」还没有写下与该伙伴的第一人称手账；可在上方手动记一笔，或在聊天满 10 轮后由角色自动记录。</span>`;
    return;
  }
  const frag = typeof document.createDocumentFragment === 'function' ? document.createDocumentFragment() : box;
  if (frag === box) box.replaceChildren();
  for (const item of list) {
    const row = document.createElement('div');
    row.className = 'sm-entry-item';
    const left = document.createElement('div');
    left.style.flex = '1';
    left.style.minWidth = '200px';
    const timeStr = item.createdAt ? new Date(item.createdAt).toLocaleString('zh-CN', { hour12: false }) : '';
    const srcLabel = item.source === 'console' ? '控制台手记' : (item.source === 'cli' ? 'IDE 共创手记' : '对话自发手记');
    const head = document.createElement('div');
    head.className = 'row';
    head.style.gap = '6px';
    head.style.marginBottom = '3px';
    head.innerHTML = `<span class="pill">${esc(srcLabel)}</span>${item.mood ? `<span class="pill b">${esc(item.mood)}</span>` : ''}<span class="meta">${esc(timeStr)}</span>`;
    const body = document.createElement('div');
    body.style.fontSize = '12.5px';
    body.style.color = 'var(--text)';
    body.textContent = item.entry || '';
    left.append(head, body);

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'small is-subtle-danger';
    delBtn.textContent = '移除';
    delBtn.addEventListener('click', async () => {
      const peerKey = document.getElementById('roleBondPeerSelect')?.value || 'owner';
      const r = await api('/api/roles/bond-diary', 'POST', {
        action: 'delete_diary',
        name: roleName,
        peerKey,
        id: item.id,
      });
      if (!r?.ok) {
        showConsoleToast(r?.error || '移除手账失败');
        return;
      }
      renderRoleDiaryListDom(roleName, r.diaries || []);
      showConsoleToast('已移除该条手账');
    });
    row.append(left, delBtn);
    frag.appendChild(row);
  }
  if (frag !== box) {
    withPreservedScroll(box, () => {
      box.replaceChildren(frag);
    });
  }
}

async function loadRoleBondDiary(name, expectedSeq = roleEditReqSeq, explicitPeer = '') {
  if (!name) return;
  const peerSel = document.getElementById('roleBondPeerSelect');
  const peerKey = explicitPeer || peerSel?.value || 'owner';
  try {
    const r = await api(`/api/roles/bond-diary?name=${encodeURIComponent(name)}&peerKey=${encodeURIComponent(peerKey)}`);
    if (expectedSeq !== roleEditReqSeq || (roleEditorState.mode === 'edit' && roleEditorState.name !== name)) return;
    if (!r?.ok) {
      clearRoleBondDiaryView(r?.error || '读取羁绊手账失败');
      return;
    }
    if (peerSel) {
      const known = new Map([['owner', '主人（QQ / 微信 / 桌宠互通）']]);
      for (const b of (Array.isArray(r.bonds) ? r.bonds : [])) {
        if (b?.peerKey && !known.has(b.peerKey)) {
          known.set(b.peerKey, b.peerName ? `${b.peerName} (${b.peerKey})` : b.peerKey);
        }
      }
      peerSel.replaceChildren();
      for (const [k, label] of known.entries()) {
        const opt = document.createElement('option');
        opt.value = k;
        opt.textContent = label;
        peerSel.appendChild(opt);
      }
      peerSel.value = known.has(peerKey) ? peerKey : 'owner';
    }
    const nickInp = document.getElementById('roleBondNicknameInput');
    const impInp = document.getElementById('roleBondImpressionInput');
    const msg = document.getElementById('roleBondStatusMsg');
    if (nickInp) nickInp.value = r.bond?.sharedNickname || '';
    if (impInp) impInp.value = r.bond?.impression || '';
    if (msg) {
      const turns = Number(r.bond?.turnCount) || 0;
      msg.textContent = turns > 0
        ? `已以「${name}」身份与该伙伴互动 ${turns} 轮`
        : `「${name}」与该伙伴的独立羁绊档案已就绪`;
    }
    renderRoleDiaryListDom(name, r.diaries || []);
  } catch {
    clearRoleBondDiaryView('读取专属羁绊手账失败');
  }
}

document.getElementById('roleBondPeerSelect')?.addEventListener('change', function () {
  const roleName = (roleEditorState.mode === 'edit' && roleEditorState.name) ? roleEditorState.name : '';
  if (roleName) void loadRoleBondDiary(roleName, roleEditReqSeq, this.value);
});

document.getElementById('roleBondSaveBtn')?.addEventListener('click', async function () {
  const roleName = (roleEditorState.mode === 'edit' && roleEditorState.name)
    ? roleEditorState.name
    : (document.getElementById('newRoleName')?.value?.trim() || '');
  if (!roleName || !roleCache.some((it) => it.name === roleName)) {
    showConsoleToast('请先保存当前角色卡，再记录专属羁绊印象');
    return;
  }
  const peerKey = document.getElementById('roleBondPeerSelect')?.value || 'owner';
  const sharedNickname = document.getElementById('roleBondNicknameInput')?.value?.trim() || '';
  const impression = document.getElementById('roleBondImpressionInput')?.value?.trim() || '';
  this.disabled = true;
  try {
    const r = await api('/api/roles/bond-diary', 'POST', {
      action: 'save_bond',
      name: roleName,
      peerKey,
      sharedNickname,
      impression,
    });
    if (!r?.ok) {
      showConsoleToast(r?.error || '保存羁绊印象失败');
      return;
    }
    const msg = document.getElementById('roleBondStatusMsg');
    if (msg) msg.textContent = '已保存该角色的专属羁绊印象（下轮对话自动生效）';
    showConsoleToast(`已保存「${roleName}」的专属羁绊印象`);
  } finally {
    this.disabled = false;
  }
});

document.getElementById('roleDiaryAddBtn')?.addEventListener('click', async function () {
  const roleName = (roleEditorState.mode === 'edit' && roleEditorState.name)
    ? roleEditorState.name
    : (document.getElementById('newRoleName')?.value?.trim() || '');
  if (!roleName || !roleCache.some((it) => it.name === roleName)) {
    showConsoleToast('请先保存当前角色卡，再添加专属手账');
    return;
  }
  const inp = document.getElementById('roleDiaryEntryInput');
  const entry = inp?.value?.trim() || '';
  if (!entry) {
    showConsoleToast('请先输入第一人称手账内容');
    return;
  }
  const peerKey = document.getElementById('roleBondPeerSelect')?.value || 'owner';
  this.disabled = true;
  try {
    const r = await api('/api/roles/bond-diary', 'POST', {
      action: 'add_diary',
      name: roleName,
      peerKey,
      entry,
    });
    if (!r?.ok) {
      showConsoleToast(r?.error || '添加手账失败');
      return;
    }
    if (inp) inp.value = '';
    renderRoleDiaryListDom(roleName, r.diaries || []);
    showConsoleToast(`已为「${roleName}」记下一笔专属手账`);
  } finally {
    this.disabled = false;
  }
});

// ── 仿真提示词管理 ──────────────────────────────────────────────────────────
let simPromptOriginal = '';
let simPromptPreset = 'qq-chat-v2';

function setSimMsg(text, ok) {
  const el = document.getElementById('simPromptMsg');
  el.textContent = text;
  el.className = ok === undefined ? 'meta' : (ok ? 'meta ok' : 'meta err');
}

function setSimEditing(editing) {
  const area = document.getElementById('simPromptText');
  area.readOnly = !editing;
  area.classList.toggle('editing', editing);
  document.getElementById('simPromptEdit').disabled = editing;
  document.getElementById('simPromptSave').disabled = !editing;
  document.getElementById('simPromptCancel').disabled = !editing;
}

let simPromptReqSeq = 0;

async function refreshSimPrompt() {
  const reqPreset = document.getElementById('simPromptPreset').value || 'qq-chat-v2';
  simPromptPreset = reqPreset;
  const seq = ++simPromptReqSeq;
  setSimMsg('读取中…');
  try {
    const r = await api('/api/preset/sim-prompt?preset=' + encodeURIComponent(reqPreset));
    if (seq !== simPromptReqSeq || (document.getElementById('simPromptPreset')?.value || 'qq-chat-v2') !== reqPreset) return;
    const area = document.getElementById('simPromptText');
    if (!r.ok) {
      area.value = '';
      setSimMsg(r.error || '读取失败', false);
      document.getElementById('simPromptStatus').textContent = '不可用';
      return;
    }
    simPromptOriginal = r.content;
    area.value = r.content;
    setSimEditing(false);
    setSimMsg('');
    const status = r.status || {};
    document.getElementById('simPromptStatus').textContent =
      `${status.label || simPromptPreset} · ${r.chars} 字符${status.installed ? ' · 已同步生效' : ' · 待同步'}`;
    document.getElementById('simPromptWarnings').textContent = (r.warnings || []).length
      ? '⚠️ ' + r.warnings.join('；') : '';
    document.getElementById('simPromptRestart').textContent =
      '改动保存后自动同步至隔离工作区提示词；新建会话立即采用新版，正在进行的 QQ 会话重置上下文后即可生效。';
  } catch (error) {
    setSimMsg('读取失败：' + (error?.message ?? error), false);
  }
}

// ── 动态二维心情与每日生活日程 ──────────────────────────────────────────────
let compFormLoaded = false;

function renderCompanionState(data, { fillForm = false } = {}) {
  const mood = data?.mood || {};
  const cfg = data?.config || {};
  const sch = data?.schedule || {};

  const badge = document.getElementById('compMoodBadge');
  if (badge) {
    badge.textContent = `${mood.icon || '😌'} ${mood.label || '平静自然'}${mood.isLateNight ? ' · 🌙深夜时段' : ''}`;
    if (mood.color) badge.style.borderColor = mood.color;
  }
  const reasonEl = document.getElementById('compMoodReason');
  if (reasonEl) {
    const tonePart = mood.toneHint ? `语气倾向：${mood.toneHint}` : '';
    const srcPart = mood.lastReason ? `最近波动原因：${mood.lastReason}` : '';
    reasonEl.textContent = [tonePart, srcPart].filter(Boolean).join(' ｜ ') || '按日常节奏运转中';
  }

  const v = Number.isFinite(Number(mood.valence)) ? Number(mood.valence) : 12;
  const a = Number.isFinite(Number(mood.arousal)) ? Number(mood.arousal) : 48;
  const vVal = document.getElementById('compValenceVal');
  const vBar = document.getElementById('compValenceBar');
  const aVal = document.getElementById('compArousalVal');
  const aBar = document.getElementById('compArousalBar');
  if (vVal) vVal.textContent = v >= 0 ? `+${v}` : String(v);
  if (vBar) vBar.style.width = `${Math.min(100, Math.max(0, Math.round(((v + 100) / 200) * 100)))}%`;
  if (aVal) aVal.textContent = String(a);
  if (aBar) aBar.style.width = `${Math.min(100, Math.max(0, Math.round(a)))}%`;

  if (fillForm || !compFormLoaded) {
    compFormLoaded = true;
    const setChk = (id, flag) => { const el = document.getElementById(id); if (el) el.checked = Boolean(flag); };
    setChk('compMoodEnabled', cfg.moodEnabled !== false);
    setChk('compScheduleEnabled', cfg.scheduleEnabled !== false);
    setChk('compInjectPrompt', cfg.injectPrompt !== false);
  }

  const dateEl = document.getElementById('compScheduleDate');
  if (dateEl) dateEl.textContent = sch.dateStr || '--';
  const realEl = document.getElementById('compRealActNote');
  if (realEl) {
    realEl.textContent = sch.realActivityActive && sch.realActivity?.activity
      ? `🔥 实时动态覆盖中：${sch.realActivity.activity}`
      : '';
  }

  const listEl = document.getElementById('compScheduleList');
  if (listEl) {
    const slots = Array.isArray(sch.slots) ? sch.slots : [];
    const curIdx = Number.isInteger(sch.currentSlotIndex) ? sch.currentSlotIndex : -1;
    listEl.innerHTML = slots.length
      ? slots.map((s, idx) => {
        const isCur = idx === curIdx;
        const border = isCur ? '1.5px solid rgba(16,185,129,0.72)' : '1px solid rgba(148,163,184,0.18)';
        const bg = isCur ? 'rgba(16,185,129,0.10)' : 'rgba(148,163,184,0.06)';
        return (
          `<div style="padding:8px 10px;border-radius:10px;border:${border};background:${bg}">` +
          `<div style="font-size:12px;font-weight:600">${isCur ? '🟢 此刻 · ' : ''}${esc(s.label)} <span class="meta">(${esc(s.rangeText)})</span></div>` +
          `<div class="meta" style="margin-top:4px">${esc(s.activity)}</div>` +
          `</div>`
        );
      }).join('')
      : '<span class="meta">暂无今日日程</span>';
  }

  const previewEl = document.getElementById('compPromptPreview');
  if (previewEl) {
    previewEl.textContent = data?.promptPreview
      ? `唤醒实际注入预览：${data.promptPreview}`
      : '当前已关闭唤醒注入，不会向对话追加心情与日常行。';
  }
}

async function refreshCompanionState({ fillForm = false } = {}) {
  if (typeof loadAgySchedule === 'function') void loadAgySchedule({ fillForm });
  try {
    const r = await api('/api/companion/status');
    if (r?.ok) renderCompanionState(r, { fillForm });
  } catch {}
}

document.querySelectorAll('[data-comp-preset]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const preset = btn.dataset.compPreset || 'calm';
    btn.disabled = true;
    try {
      const r = await api('/api/companion/mood', 'POST', { preset });
      if (r?.ok) {
        renderCompanionState(r, { fillForm: false });
        showConsoleToast(`已调整心情为「${r.mood?.label || preset}」`);
      }
    } finally {
      btn.disabled = false;
    }
  });
});

document.getElementById('compSaveCfgBtn')?.addEventListener('click', async function () {
  const msgEl = document.getElementById('compCfgMsg');
  this.disabled = true;
  if (msgEl) { msgEl.textContent = '保存中…'; msgEl.className = 'meta'; }
  try {
    const payload = {
      moodEnabled: Boolean(document.getElementById('compMoodEnabled')?.checked),
      scheduleEnabled: Boolean(document.getElementById('compScheduleEnabled')?.checked),
      injectPrompt: Boolean(document.getElementById('compInjectPrompt')?.checked),
    };
    const r = await api('/api/companion/config', 'POST', { config: payload });
    if (r?.ok) {
      renderCompanionState(r, { fillForm: true });
      if (msgEl) { msgEl.textContent = '✅ 已保存并立即生效'; msgEl.className = 'meta ok'; }
      showConsoleToast('✅ 已保存心情与日程开关');
    } else if (msgEl) {
      msgEl.textContent = '❌ ' + (r?.error || '保存失败');
      msgEl.className = 'meta err';
    }
  } finally {
    this.disabled = false;
  }
});

document.getElementById('compRegenScheduleBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  try {
    const r = await api('/api/companion/schedule/regenerate', 'POST', {});
    if (r?.ok) {
      renderCompanionState(r, { fillForm: false });
      showConsoleToast('📅 已重新生成今日生活日程');
    }
  } finally {
    this.disabled = false;
  }
});

// ── AGY 每日日程（全天时间线 · 联动 AGY 生图工作室穿搭/场景） ─────────────────
let agySchActiveDay = 'today';
let agySchLastStatus = null;
let agySchCfgLoaded = false;

function renderAgySchedule(data, { fillForm = false } = {}) {
  if (data) agySchLastStatus = data;
  const st = agySchLastStatus;
  if (!st) return;

  const cfg = st.config || {};
  if (fillForm || !agySchCfgLoaded) {
    agySchCfgLoaded = true;
    const enEl = document.getElementById('agySchEnabled');
    if (enEl) enEl.checked = cfg.enabled !== false;
    const linkEl = document.getElementById('agySchLinkStudio');
    if (linkEl) linkEl.checked = cfg.linkImageStudio !== false;
    const hourEl = document.getElementById('agySchGenHour');
    if (hourEl) hourEl.value = String(cfg.generateHour ?? 22);
    const bgEl = document.getElementById('agySchFixedBg');
    if (bgEl && document.activeElement !== bgEl) bgEl.value = cfg.fixedBackground || '';
  }

  document.getElementById('agySchTodayBtn')?.classList.toggle('primary', agySchActiveDay === 'today');
  document.getElementById('agySchTomorrowBtn')?.classList.toggle('primary', agySchActiveDay === 'tomorrow');

  const dayObj = agySchActiveDay === 'tomorrow' ? st.tomorrow : st.today;
  const badgeEl = document.getElementById('agySchDayTypeBadge');
  if (badgeEl) {
    if (dayObj) {
      badgeEl.textContent = `${dayObj.date} ${dayObj.weekday || ''} · ${dayObj.dayTypeName || '日常'} (${dayObj.source === 'llm' ? 'AI生成' : '本地生成'})`;
    } else {
      badgeEl.textContent = agySchActiveDay === 'tomorrow' ? '明日日程尚未生成（可点击重新生成）' : '暂无日程';
    }
  }

  const timelineEl = document.getElementById('agySchTimeline');
  if (!timelineEl) return;
  const slots = Array.isArray(dayObj?.slots) ? dayObj.slots : [];
  if (!slots.length) {
    timelineEl.innerHTML = `<div class="meta" style="grid-column:1/-1;padding:8px 0">${agySchActiveDay === 'tomorrow' ? '明天日程尚未自动生成（每晚定时生成，或直接点上方「✨ 重新生成当前页日程」）。' : '暂无今天日程记录。'}</div>`;
    return;
  }

  const curStart = agySchActiveDay === 'today' ? st.currentSlot?.start : '';
  const escHtml = typeof esc === 'function' ? esc : (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  timelineEl.innerHTML = slots.map((s) => {
    const isNow = Boolean(curStart && s.start === curStart);
    const outfitLine = [s.outfit, s.outfitNote].filter(Boolean).join(' · ');
    return `<div style="padding:10px;border-radius:10px;border:1px solid ${isNow ? 'var(--accent, #60a5fa)' : 'var(--border-subtle)'};background:var(--surface)">
      <div class="row" style="justify-content:space-between;align-items:center;gap:6px">
        <strong style="font-size:12px">${escHtml(s.start)} ~ ${escHtml(s.end)}</strong>
        <div class="row" style="gap:4px">
          ${isNow ? '<span class="pill g" style="font-size:11px">此刻</span>' : ''}
          ${s.adjusted ? '<span class="pill b" style="font-size:11px">已微调</span>' : ''}
          ${s.mood ? `<span class="pill" style="font-size:11px">${escHtml(s.mood)}</span>` : ''}
        </div>
      </div>
      <div style="font-size:12.5px;margin-top:6px;font-weight:500">${escHtml(s.activity)}</div>
      ${s.scene ? `<div class="meta" style="font-size:11px;margin-top:4px">📍 场景：${escHtml(s.scene)}</div>` : ''}
      ${outfitLine ? `<div class="meta" style="font-size:11px">👗 穿搭：${escHtml(outfitLine)}</div>` : ''}
      ${s.props ? `<div class="meta" style="font-size:11px">🎒 手边：${escHtml(s.props)}</div>` : ''}
      ${s.withWhom ? `<div class="meta" style="font-size:11px">👥 同伴：${escHtml(s.withWhom)}</div>` : ''}
    </div>`;
  }).join('');
}

async function loadAgySchedule({ fillForm = false } = {}) {
  if (!document.getElementById('agySchTimeline')) return;
  try {
    const r = await api('/api/agy-schedule/status');
    if (r?.ok) renderAgySchedule(r, { fillForm });
  } catch {}
}

document.getElementById('agySchTodayBtn')?.addEventListener('click', () => {
  agySchActiveDay = 'today';
  renderAgySchedule(null);
});
document.getElementById('agySchTomorrowBtn')?.addEventListener('click', () => {
  agySchActiveDay = 'tomorrow';
  renderAgySchedule(null);
});
document.getElementById('agySchSaveCfgBtn')?.addEventListener('click', async function () {
  const msgEl = document.getElementById('agySchMsg');
  this.disabled = true;
  if (msgEl) { msgEl.textContent = '保存中…'; msgEl.className = 'meta'; }
  try {
    const payload = {
      enabled: document.getElementById('agySchEnabled')?.checked !== false,
      linkImageStudio: document.getElementById('agySchLinkStudio')?.checked !== false,
      generateHour: Number(document.getElementById('agySchGenHour')?.value ?? 22),
      fixedBackground: document.getElementById('agySchFixedBg')?.value?.trim() || '',
    };
    const r = await api('/api/agy-schedule/config', 'POST', { config: payload });
    if (r?.ok) {
      if (msgEl) { msgEl.textContent = '✅ 已保存'; msgEl.className = 'meta ok'; }
      showConsoleToast('✅ AGY 每日日程配置已保存');
      await loadAgySchedule({ fillForm: true });
    } else if (msgEl) {
      msgEl.textContent = '❌ ' + (r?.error || '保存失败');
      msgEl.className = 'meta err';
    }
  } finally {
    this.disabled = false;
  }
});
document.getElementById('agySchRegenBtn')?.addEventListener('click', async function () {
  const msgEl = document.getElementById('agySchMsg');
  this.disabled = true;
  if (msgEl) { msgEl.textContent = '生成中…'; msgEl.className = 'meta'; }
  try {
    const reqText = document.getElementById('agySchSpecialReq')?.value?.trim() || '';
    const r = await api('/api/agy-schedule/generate', 'POST', {
      day: agySchActiveDay,
      specialRequest: reqText,
    });
    if (r?.ok) {
      if (msgEl) { msgEl.textContent = `✅ 已生成 ${r.date} 日程`; msgEl.className = 'meta ok'; }
      showConsoleToast(`🗓️ 已生成 ${r.date} 日程`);
      await loadAgySchedule();
    } else if (msgEl) {
      msgEl.textContent = '❌ ' + (r?.error || '生成失败');
      msgEl.className = 'meta err';
    }
  } finally {
    this.disabled = false;
  }
});

// ── 按群说话风格学习与审核流 ──────────────────────────────────────────────────
const gsUiState = { status: '', scope: '', cfgLoaded: false };

function renderGroupStyles(data) {
  const cfg = data?.config || {};
  const stats = data?.stats || {};
  const items = Array.isArray(data?.items) ? data.items : [];
  const groups = Array.isArray(data?.groups) ? data.groups : [];

  const pendingBadge = document.getElementById('gsPendingBadge');
  if (pendingBadge) {
    const pCnt = Number(stats.pending) || 0;
    const aCnt = Number(stats.approved) || 0;
    pendingBadge.textContent = `待审 ${pCnt} · 已启用 ${aCnt}`;
    pendingBadge.className = pCnt > 0 ? 'pill y' : 'pill g';
  }
  if (!gsUiState.cfgLoaded) {
    gsUiState.cfgLoaded = true;
    const chk = document.getElementById('gsEnabled');
    if (chk) chk.checked = cfg.enabled !== false;
  }

  const sel = document.getElementById('gsGroupSelect');
  if (sel && groups.length) {
    const prev = sel.value;
    const opts = ['<option value="">全部白名单群</option>'];
    for (const g of groups) {
      opts.push(`<option value="${esc(g.key)}">${esc(g.label || g.key)}</option>`);
    }
    sel.innerHTML = opts.join('');
    if (prev && [...sel.options].some((o) => o.value === prev)) {
      sel.value = prev;
    } else if (!gsUiState.scope && groups[0]?.key) {
      sel.value = groups[0].key;
      gsUiState.scope = groups[0].key;
    }
  }

  const box = document.getElementById('gsList');
  if (!box) return;
  if (!items.length) {
    box.innerHTML = '<span class="meta">当前筛选条件下暂无群聊画风条目；可选中一个群点击「✨ 从本群近期聊天学习画风」或手动添加。</span>';
    return;
  }
  withPreservedScroll(box, () => {
    box.innerHTML = items.map((it) => {
      const statusPill = it.status === 'approved'
        ? '<span class="pill g">已批准</span>'
        : (it.status === 'rejected' ? '<span class="pill r">已拒绝</span>' : '<span class="pill y">待审核</span>');
      const btns = [];
      if (it.status !== 'approved') btns.push(`<button type="button" class="small primary" data-gs-act="approve" data-gs-id="${esc(it.id)}">批准</button>`);
      if (it.status !== 'rejected') btns.push(`<button type="button" class="small" data-gs-act="reject" data-gs-id="${esc(it.id)}">拒绝</button>`);
      if (it.status !== 'pending') btns.push(`<button type="button" class="small" data-gs-act="pending" data-gs-id="${esc(it.id)}">撤回待审</button>`);
      btns.push(`<button type="button" class="small is-subtle-danger" data-gs-act="delete" data-gs-id="${esc(it.id)}">删除</button>`);
      return (
        `<div class="lg-inset-box" style="padding:10px 12px;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:center">` +
        `<div style="flex:1;min-width:min(220px,100%)">` +
        `<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">${statusPill}<code>${esc(it.scope)}</code><strong>${esc(it.situation)}</strong> → <span>${esc(it.expression)}</span></div>` +
        (it.sample ? `<div class="meta" style="margin-top:4px">群友原话参考：${esc(it.sample)}</div>` : '') +
        `</div>` +
        `<div style="display:flex;gap:6px;flex-wrap:wrap">${btns.join('')}</div>` +
        `</div>`
      );
    }).join('');
  });

  box.querySelectorAll('[data-gs-act]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.gsId || '';
      const action = btn.dataset.gsAct || '';
      btn.disabled = true;
      try {
        const r = await api('/api/group-styles/review', 'POST', { id, action });
        if (r?.ok) {
          showConsoleToast(action === 'approve' ? '✅ 已批准并生效于对应群聊' : '已更新审核状态');
          await refreshGroupStyles();
        }
      } finally {
        btn.disabled = false;
      }
    });
  });
}

let gsListReqSeq = 0;

async function refreshGroupStyles() {
  const seq = ++gsListReqSeq;
  const reqScope = gsUiState.scope;
  const reqStatus = gsUiState.status;
  try {
    const q = new URLSearchParams();
    if (reqScope) q.set('scope', reqScope);
    if (reqStatus) q.set('status', reqStatus);
    const r = await api(`/api/group-styles?${q.toString()}`);
    if (seq !== gsListReqSeq || reqScope !== gsUiState.scope || reqStatus !== gsUiState.status) return;
    if (r?.ok) renderGroupStyles(r);
  } catch {}
}

document.getElementById('gsGroupSelect')?.addEventListener('change', (ev) => {
  gsUiState.scope = ev.target.value || '';
  void refreshGroupStyles();
});
document.querySelectorAll('[data-gs-status]').forEach((btn) => {
  btn.addEventListener('click', () => {
    gsUiState.status = btn.dataset.gsStatus || '';
    document.querySelectorAll('[data-gs-status]').forEach((b) => b.classList.toggle('is-active', b === btn));
    void refreshGroupStyles();
  });
});
document.getElementById('gsRefreshBtn')?.addEventListener('click', () => void refreshGroupStyles());
document.getElementById('gsSaveCfgBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  try {
    const enabled = Boolean(document.getElementById('gsEnabled')?.checked);
    const r = await api('/api/group-styles/config', 'POST', { enabled });
    if (r?.ok) {
      showConsoleToast(enabled ? '✅ 已启用按群画风注入' : '已暂停按群画风注入');
      await refreshGroupStyles();
    }
  } finally {
    this.disabled = false;
  }
});
document.getElementById('gsLearnBtn')?.addEventListener('click', async function () {
  const scope = document.getElementById('gsGroupSelect')?.value || '';
  const msg = document.getElementById('gsLearnMsg');
  if (!scope) {
    showConsoleToast('请先在下拉框选择一个具体 QQ 群');
    return;
  }
  this.disabled = true;
  if (msg) { msg.textContent = '⏳ 正在分析本群近期聊天…'; msg.className = 'meta'; }
  try {
    const r = await api('/api/group-styles/learn', 'POST', { scope });
    if (r?.ok) {
      const cnt = Array.isArray(r.added) ? r.added.length : 0;
      if (msg) { msg.textContent = `✅ 从 ${r.sampledCount || 0} 条聊天提炼了 ${cnt} 条待审画风`; msg.className = 'meta ok'; }
      showConsoleToast(`✨ 提炼 ${cnt} 条待审群画风`);
      await refreshGroupStyles();
    } else {
      if (msg) { msg.textContent = '❌ ' + (r?.error || '提取失败'); msg.className = 'meta err'; }
      showConsoleToast('❌ ' + (r?.error || '提取失败'));
    }
  } finally {
    this.disabled = false;
  }
});

async function submitManualGroupStyle(autoApprove) {
  const scope = document.getElementById('gsGroupSelect')?.value || '';
  const sitEl = document.getElementById('gsAddSit');
  const expEl = document.getElementById('gsAddExp');
  const situation = sitEl?.value?.trim() || '';
  const expression = expEl?.value?.trim() || '';
  if (!scope) { showConsoleToast('请先选择一个具体 QQ 群'); return; }
  if (!situation || !expression) { showConsoleToast('请填写情境和表达风格'); return; }
  const r = await api('/api/group-styles/add', 'POST', { scope, situation, expression, autoApprove });
  if (r?.ok) {
    if (sitEl) sitEl.value = '';
    if (expEl) expEl.value = '';
    showConsoleToast(autoApprove ? '⚡ 已添加并批准启用' : '➕ 已加入待审列表');
    await refreshGroupStyles();
  } else {
    showConsoleToast('❌ ' + (r?.error || '添加失败'));
  }
}
document.getElementById('gsAddBtn')?.addEventListener('click', () => void submitManualGroupStyle(false));
document.getElementById('gsAddApprovedBtn')?.addEventListener('click', () => void submitManualGroupStyle(true));

// ── 「人设与声线」顶部液态分段导航切换与记忆 ────────────────────────────────
const PERSONA_TAB_KEY = 'hakimi_persona_tab';
let currentPersonaTab = 'role';
try {
  const savedTab = localStorage.getItem(PERSONA_TAB_KEY);
  if (['role', 'studio', 'voice', 'mood', 'style', 'stickers', 'pet'].includes(savedTab)) currentPersonaTab = savedTab;
} catch {}

var __personaLazyTimer = 0;
var __personaTabFetchAt = { studio: 0, mood: 0, stickers: 0, pet: 0 };

function buildPetEmbedOrPopupUrl(mode = 'embed') {
  if (window.__CAT_MCP_APP__ || !/^https?:$/i.test(window.location.protocol || '')) {
    return '';
  }
  try {
    const u = new URL('/pet', window.location.origin);
    const sidecarBoot = window.__CAT_SIDECAR__ || null;
    const qs = new URLSearchParams(window.location.search);
    const consoleTok = (sidecarBoot && sidecarBoot.consoleToken)
      || (typeof safeStorageGet === 'function' ? (safeStorageGet('consoleToken') || safeStorageGet('qq_bridge_console_token')) : '')
      || (!sidecarBoot?.embedded ? qs.get('token') : '')
      || '';
    const sidecarTok = (sidecarBoot && sidecarBoot.sidecarToken)
      || qs.get('sidecarToken')
      || (sidecarBoot?.embedded ? qs.get('token') : '')
      || '';
    if (consoleTok) u.searchParams.set('token', consoleTok);
    if (sidecarTok) u.searchParams.set('sidecarToken', sidecarTok);
    u.searchParams.set('mode', mode);
    return u.toString();
  } catch {
    return '';
  }
}

let petFloatPollTimer = null;
const petCrossPetDataUrlCache = new Map();

async function loadMcpCrossPetPose(poseName = 'idle') {
  const img = document.getElementById('petMcpCrossPetImg');
  if (!img) return;
  const file = `${poseName}.webp`;
  img.dataset.pose = poseName;
  if (petCrossPetDataUrlCache.has(file)) {
    img.hidden = false;
    img.src = petCrossPetDataUrlCache.get(file);
    return;
  }
  try {
    const loader = typeof window.__catFetchChunkedImageDataUrl === 'function'
      ? window.__catFetchChunkedImageDataUrl
      : (u) => api(u);
    const r = await loader(`/api/pet/crosspet-art?name=${encodeURIComponent(file)}&format=json`);
    if (r?.ok && r.dataUrl) {
      petCrossPetDataUrlCache.set(file, r.dataUrl);
      if (img.dataset.pose === poseName) {
        img.hidden = false;
        img.src = r.dataUrl;
      }
    } else if (r?.notInstalled) {
      img.hidden = true;
    }
  } catch {}
}

function setPetElTextKeepSvg(el, text) {
  if (!el) return;
  const svg = el.querySelector('svg.lg-sf-ico');
  if (svg) {
    const clone = svg.cloneNode(true);
    el.textContent = '';
    el.append(clone, document.createTextNode(text));
  } else {
    el.textContent = text;
  }
}

function isEmbeddedConsoleFrame() {
  try {
    if (typeof window === 'undefined') return false;
    if (window.__CAT_SIDECAR__ || window.__CAT_MCP_APP__) return true;
    if (window.top && window.self !== window.top) return true;
    if (typeof navigator !== 'undefined' && /Electron/i.test(navigator.userAgent || '')) return true;
    return false;
  } catch {
    return true;
  }
}

function syncPetOverlayCompositorGuard() {
  const root = typeof document !== 'undefined' ? document.documentElement : null;
  if (!root?.dataset) return;
  // 凡运行于 Antigravity 客户端内嵌环境（cat_studio Electron <webview>、MCP App <iframe> 或客户端主窗口），
  // 无论内置桌宠或外部独立 hagemi-pet 插件是否开启，统一保持合成防线常驻，仅在外部系统浏览器全屏打开时放开原生 backdrop-filter
  root.dataset.petOverlay = isEmbeddedConsoleFrame() ? '1' : '0';
}

function renderPetFloatStatus(fl) {
  if (!fl?.ok) return;
  const masterChkEl = document.getElementById('petMasterEnableCheckbox');
  syncPetOverlayCompositorGuard(masterChkEl ? masterChkEl.checked : true, fl);
  const pill = document.getElementById('petFloatRuntimePill');
  const head = document.getElementById('petFloatHeadline');
  const desc = document.getElementById('petFloatDesc');
  const primaryBtn = document.getElementById('petFloatPrimaryBtn');
  const mirrorBtn = document.getElementById('petFloatMirrorSetupBtn');
  const pauseBtn = document.getElementById('petFloatPauseBtn');
  const scBadge = document.getElementById('petShortcutBadge');

  const artPill = document.getElementById('petArtPackPill');
  const artDesc = document.getElementById('petArtPackDesc');
  const artInstallBtn = document.getElementById('petArtInstallBtn');
  const artMirrorBtn = document.getElementById('petArtMirrorBtn');
  const artUninstallBtn = document.getElementById('petArtUninstallBtn');
  const art = fl.artPack || {};
  const artInstalled = Boolean(fl.artInstalled || art.installed);

  if (artPill) {
    if (fl.artInstalling) {
      artPill.textContent = '正在下载立绘包…';
      artPill.className = 'pill y';
    } else if (artInstalled) {
      const mb = art.bytesOnDisk ? `${(art.bytesOnDisk / 1024 / 1024).toFixed(1)}MB` : '6.4MB';
      artPill.textContent = art.source === 'shared-local'
        ? `已就绪（复用本机缓存 · ${art.installedWebpCount || 238} 张）`
        : `已安装 (${art.installedWebpCount || 238} 张 · ${mb})`;
      artPill.className = 'pill g';
    } else {
      artPill.textContent = '未下载（当前内置轻量矢量兜底）';
      artPill.className = 'pill';
    }
  }
  if (artDesc) {
    artDesc.textContent = artInstalled
      ? 'CrossPet 分层立绘包已保存在本地独立数据目录，后续插件在线热更新无需重复下载。'
      : '主更新包仅含轻量代码（确保日常在线升级秒级完成）；首次使用桌宠可在此单独下载 CrossPet 分层立绘包（约 6.4MB，SHA-256 校验，随时可卸载）。';
  }
  if (artInstallBtn) artInstallBtn.hidden = artInstalled || Boolean(fl.artInstalling);
  if (artMirrorBtn) artMirrorBtn.hidden = artInstalled || Boolean(fl.artInstalling);
  if (artUninstallBtn) artUninstallBtn.hidden = !art.canUninstall || Boolean(fl.artInstalling);

  if (scBadge && fl.shortcutHint) scBadge.textContent = fl.shortcutHint;
  const desk = fl.sidecar?.desktop || {};
  const installed = Boolean(fl.electronInstalled || desk.installed);
  const installing = Boolean(desk.installing);
  const floating = Boolean(desk.running && fl.sidecar?.where === 'desktop') || Boolean(desk.running);
  const curSize = fl.sidecar?.settings?.size || 'm';

  document.querySelectorAll('#petFloatSizeGroup [data-pet-size]').forEach((b) => {
    const on = b.dataset.petSize === curSize;
    b.classList.toggle('primary', on);
    b.classList.toggle('is-active', on);
  });
  document.getElementById('petFloatSizeGroup')?.__lgSeg?.sync?.({ immediate: true });

  if (installing) {
    const prog = desk.progress || {};
    const pct = prog.total > 0 ? Math.min(99, Math.round((prog.received / prog.total) * 100)) : 0;
    const phaseMap = { download: `正在下载悬浮运行时 ${pct}%`, verify: '正在校验 SHA-256…', unpack: '正在解压安装…' };
    const label = phaseMap[prog.phase] || '正在安装悬浮运行时…';
    if (pill) { setPetElTextKeepSvg(pill, label); pill.className = 'pill y'; }
    if (head) setPetElTextKeepSvg(head, label);
    if (primaryBtn) { primaryBtn.disabled = true; setPetElTextKeepSvg(primaryBtn, label); }
    if (mirrorBtn) mirrorBtn.hidden = true;
    if (pauseBtn) pauseBtn.hidden = true;
    if (!petFloatPollTimer) {
      let __catPetFloatPollBusy = false;
      petFloatPollTimer = setInterval(() => {
        if (currentPersonaTab !== 'pet' || (typeof currentConsolePage !== 'undefined' && currentConsolePage !== 'persona')) { clearInterval(petFloatPollTimer); petFloatPollTimer = null; return; }
        if (document.hidden || __catPetFloatPollBusy) return;
        __catPetFloatPollBusy = true;
        void api('/api/pet/float-status').then((res) => {
          renderPetFloatStatus(res);
          if (!res?.sidecar?.desktop?.installing && petFloatPollTimer) {
            clearInterval(petFloatPollTimer);
            petFloatPollTimer = null;
          }
        }).catch(() => {}).finally(() => { __catPetFloatPollBusy = false; });
      }, 1500);
    }
    return;
  }

  if (primaryBtn) primaryBtn.disabled = false;
  if (floating) {
    if (pill) { setPetElTextKeepSvg(pill, '已飘在桌面上'); pill.className = 'pill g'; }
    if (head) setPetElTextKeepSvg(head, `哈基米正在桌面上飘着陪你（按 ${fl.shortcutHint || 'Ctrl+Alt+H'} 一键隐藏/唤出）`);
    if (desc) desc.textContent = '鼠标穿过空白区域直达下层窗口；拖她会飘、甩她会反弹、塞到屏幕边缘会探头；右键她或点右侧按钮即可和她聊天或打开设置分页。';
    if (primaryBtn) setPetElTextKeepSvg(primaryBtn, '重新唤到最前');
    if (mirrorBtn) mirrorBtn.hidden = true;
    if (pauseBtn) pauseBtn.hidden = false;
  } else if (installed) {
    if (pill) {
      setPetElTextKeepSvg(pill, artInstalled ? '悬浮就绪（侧栏待命）' : '待下载立绘包 (~6.4MB)');
      pill.className = 'pill';
    }
    if (head) setPetElTextKeepSvg(head, '桌面透明置顶悬浮运行时已就绪');
    if (desc) {
      desc.textContent = artInstalled
        ? `点击右侧「让她飘到桌面上」即可跳出窗口浮在所有应用之上，支持 ${fl.shortcutHint || 'Ctrl+Alt+H'} 一键隐藏与截图看屏幕。`
        : 'Electron 悬浮引擎已就绪；点击右侧「下载立绘并飘到桌面上」自动补齐 6.4MB 立绘包即可跳到桌面！';
    }
    if (primaryBtn) setPetElTextKeepSvg(primaryBtn, artInstalled ? '让她飘到桌面上' : '下载立绘并飘到桌面上');
    if (mirrorBtn) mirrorBtn.hidden = artInstalled;
    if (pauseBtn) pauseBtn.hidden = true;
  } else {
    if (pill) { setPetElTextKeepSvg(pill, '待安装桌面悬浮 (~110MB)'); pill.className = 'pill'; }
    if (head) setPetElTextKeepSvg(head, '让她直接飘到桌面上（浮在所有应用之上）');
    if (primaryBtn) setPetElTextKeepSvg(primaryBtn, artInstalled ? '安装并飘到桌面上' : '一键下载全部并飘到桌面');
    if (mirrorBtn) mirrorBtn.hidden = false;
    if (pauseBtn) pauseBtn.hidden = true;
  }
}

const DEFAULT_HAGEMI_UPSTREAM_URL = ['https:/', 'github.com', 'KCFindstr', 'hagemi-pet-agy'].join('/');

function applyPetMasterSwitchDomState(isEnabled, snap = null, floatSnap = null) {
  syncPetOverlayCompositorGuard(Boolean(isEnabled), floatSnap);
  const masterChk = document.getElementById('petMasterEnableCheckbox');
  const masterTitle = document.getElementById('petMasterEnableTitle');
  const masterBar = document.getElementById('petMasterBar');
  const workspace = document.getElementById('petActiveWorkspace');
  const disabledNotice = document.getElementById('petDisabledNotice');
  const frame = document.getElementById('petPreviewFrame');
  const mcpInline = document.getElementById('petMcpInlineStage');
  const runtimePill = document.getElementById('petFloatRuntimePill');
  const statusPill = document.getElementById('petConsoleStatusPill');
  const repoLink = document.getElementById('petOpenUpstreamRepoLink');
  if (repoLink && !repoLink.getAttribute('href')) {
    repoLink.setAttribute('href', floatSnap?.upstreamRepoUrl || DEFAULT_HAGEMI_UPSTREAM_URL);
  }
  if (masterChk) masterChk.checked = Boolean(isEnabled);
  if (masterTitle) {
    masterTitle.innerHTML = isEnabled
      ? '<span class="lg-status-dot is-ok" aria-hidden="true"></span>启用哈基米悬浮桌宠（总开关）'
      : '<span class="lg-status-dot is-idle" aria-hidden="true"></span>哈基米悬浮桌宠已关闭（开启后立即唤醒）';
  }
  if (masterBar) {
    masterBar.classList.toggle('is-dormant', !isEnabled);
  }
  if (!isEnabled) {
    if (petFloatPollTimer) { clearInterval(petFloatPollTimer); petFloatPollTimer = null; }
    if (workspace) workspace.hidden = true;
    if (disabledNotice) disabledNotice.hidden = false;
    if (frame) {
      if (frame.getAttribute('src') && frame.getAttribute('src') !== 'about:blank') {
        frame.setAttribute('src', 'about:blank');
      }
      frame.hidden = true;
      frame.style.display = 'none';
    }
    if (mcpInline) { mcpInline.hidden = true; mcpInline.style.display = 'none'; }
    if (runtimePill) { setPetElTextKeepSvg(runtimePill, '桌宠总开关已关闭'); runtimePill.className = 'pill'; }
    if (statusPill) { setPetElTextKeepSvg(statusPill, '已休眠关闭'); statusPill.className = 'pill'; }
    return;
  }
  if (workspace) workspace.hidden = false;
  if (disabledNotice) disabledNotice.hidden = true;
  const embedUrl = buildPetEmbedOrPopupUrl('embed');
  if (embedUrl) {
    if (mcpInline) { mcpInline.hidden = true; mcpInline.style.display = 'none'; }
    if (frame) {
      frame.hidden = false;
      frame.style.display = 'block';
      if (frame.getAttribute('src') !== embedUrl) {
        frame.setAttribute('src', embedUrl);
      }
    }
  } else {
    if (frame) { frame.hidden = true; frame.style.display = 'none'; }
    if (mcpInline) { mcpInline.hidden = false; mcpInline.style.display = 'flex'; }
    void loadMcpCrossPetPose('idle');
  }
  void snap;
}

async function loadDesktopPetConsolePanel() {
  const repoLink = document.getElementById('petOpenUpstreamRepoLink');
  if (repoLink && !repoLink.getAttribute('href')) {
    repoLink.setAttribute('href', DEFAULT_HAGEMI_UPSTREAM_URL);
  }
  try {
    const [snap, floatSnap] = await Promise.all([
      api('/api/pet/status'),
      api('/api/pet/float-status').catch(() => null),
    ]);
    if (!snap?.ok) return;
    const cfg = snap.config || {};
    const isEnabled = cfg.enabled !== false;
    if (floatSnap?.upstreamRepoUrl && repoLink) {
      repoLink.setAttribute('href', floatSnap.upstreamRepoUrl);
    }
    if (floatSnap?.upstreamBaselineVersion) {
      const upPill = document.getElementById('petUpstreamVersionPill');
      if (upPill && !upPill.dataset.checked) {
        upPill.textContent = `上游基线 Hagemi v${floatSnap.upstreamBaselineVersion}`;
      }
    }
    applyPetMasterSwitchDomState(isEnabled, snap, floatSnap);
    if (isEnabled && floatSnap?.ok) renderPetFloatStatus(floatSnap);

    const setVal = (id, v) => { const el = document.getElementById(id); if (el && v !== undefined) el.value = String(v); };
    const setChk = (id, v) => { const el = document.getElementById(id); if (el) el.checked = Boolean(v); };
    setVal('petSkinSelect', cfg.skin || 'crosspet-hagemi');
    setVal('petCustomNameInput', cfg.petName || '');
    setVal('petFpsInput', cfg.fps || 12);
    setVal('petScaleInput', cfg.scale || 1);
    const fpsLbl = document.getElementById('petFpsVal');
    if (fpsLbl) fpsLbl.textContent = String(cfg.fps || 12);
    const scaleLbl = document.getElementById('petScaleVal');
    if (scaleLbl) scaleLbl.textContent = Number(cfg.scale || 1).toFixed(2).replace(/\.00$/, '.0');
    setChk('petFocusCheckbox', cfg.focusMode === true);
    setChk('petVoiceCheckbox', cfg.voiceEnabled === true);
    setChk('petSyncMemoryCheckbox', cfg.syncMemoryWithChat !== false);
    setChk('petMirrorBubbleCheckbox', cfg.mirrorCrossChannelBubble !== false);

    const mcpTitle = document.getElementById('petMcpInlineTitle');
    if (mcpTitle) mcpTitle.textContent = `${snap.displayName || '哈基米猫娘'}（CrossPet 立绘舞台）`;
    const mcpEmo = document.getElementById('petMcpInlineEmotion');
    if (mcpEmo) mcpEmo.textContent = `${snap.emotion || 'confident'}`;
    if (snap.lastBubble?.text) {
      const mcpBub = document.getElementById('petMcpInlineBubble');
      if (mcpBub) mcpBub.textContent = snap.lastBubble.text;
    }

    const statusPill = document.getElementById('petConsoleStatusPill');
    if (statusPill && isEnabled) {
      statusPill.className = 'pill g';
      setPetElTextKeepSvg(
        statusPill,
        cfg.focusMode ? '专注免打扰中' : `${snap.displayName || '哈基米'} · ${snap.workStatus || 'idle'}`
      );
    }
    const interopPill = document.getElementById('petConsoleInteropPill');
    if (interopPill && snap.interop) {
      const ch = ['桌面桌宠'];
      if (snap.interop.ownerQqConfigured) ch.push(`QQ(${snap.interop.ownerQq})`);
      if (snap.interop.ownerWechatConfigured) ch.push(`微信(${snap.interop.ownerWechatId})`);
      setPetElTextKeepSvg(
        interopPill,
        snap.interop.syncEnabled ? `猫的记忆互通：${ch.join(' ↔ ')}` : '桌宠独立记忆'
      );
      interopPill.className = snap.interop.syncEnabled ? 'pill g' : 'pill';
    }
  } catch {}
}

(function initDesktopPetConsoleActions() {
  document.getElementById('petFpsInput')?.addEventListener('input', function () {
    const el = document.getElementById('petFpsVal');
    if (el) el.textContent = this.value;
  });
  document.getElementById('petScaleInput')?.addEventListener('input', function () {
    const el = document.getElementById('petScaleVal');
    if (el) el.textContent = Number(this.value).toFixed(2).replace(/\.00$/, '.0');
  });

  const handleArtPackDownload = async (useMirror = false) => {
    const msg = document.getElementById('petConsoleMsg');
    const btn1 = document.getElementById('petArtInstallBtn');
    const btn2 = document.getElementById('petArtMirrorBtn');
    const pill = document.getElementById('petArtPackPill');
    if (btn1) btn1.disabled = true;
    if (btn2) btn2.disabled = true;
    if (pill) { pill.textContent = '⏳ 正在下载校验立绘包…'; pill.className = 'pill y'; }
    if (msg) {
      msg.textContent = useMirror
        ? '⚡ 正在通过 CDN 加速按需拉取 CrossPet 分层立绘包 (~6.4MB)…'
        : '⏳ 正在从 sticker-packs 分支按需下载并校验 CrossPet 分层立绘包 (~6.4MB)…';
      msg.className = 'meta';
    }
    try {
      const r = await api('/api/pet/art-pack/install', 'POST', { useMirror });
      if (r?.ok) {
        petCrossPetDataUrlCache.clear();
        if (msg) {
          msg.textContent = `✅ CrossPet 分层立绘包已安装就绪（共 ${r.installedWebpCount || 238} 张 WebP，SHA-256 校验通过）！`;
          msg.className = 'meta ok';
        }
        await loadDesktopPetConsolePanel();
        void loadMcpCrossPetPose('idle');
      } else if (msg) {
        msg.textContent = `❌ 下载立绘包失败：${r?.error || '未知错误'}`;
        msg.className = 'meta err';
      }
    } catch (err) {
      if (msg) {
        msg.textContent = `❌ 下载立绘包失败：${err?.message ?? err}`;
        msg.className = 'meta err';
      }
    } finally {
      if (btn1) btn1.disabled = false;
      if (btn2) btn2.disabled = false;
      const fl = await api('/api/pet/float-status').catch(() => null);
      if (fl?.ok) renderPetFloatStatus(fl);
    }
  };

  document.getElementById('petArtInstallBtn')?.addEventListener('click', () => {
    void handleArtPackDownload(false);
  });
  document.getElementById('petArtMirrorBtn')?.addEventListener('click', () => {
    void handleArtPackDownload(true);
  });
  document.getElementById('petArtUninstallBtn')?.addEventListener('click', async function () {
    const msg = document.getElementById('petConsoleMsg');
    this.disabled = true;
    try {
      const r = await api('/api/pet/art-pack/uninstall', 'POST', {});
      if (r?.ok) {
        petCrossPetDataUrlCache.clear();
        const freedMb = ((r.freedBytes || 0) / 1024 / 1024).toFixed(1);
        if (msg) {
          msg.textContent = `🗑 已卸载 CrossPet 立绘包（释放 ${freedMb}MB 空间），预览舞台已平滑切回内置轻量矢量外观。`;
          msg.className = 'meta ok';
        }
        await loadDesktopPetConsolePanel();
      } else if (msg) {
        msg.textContent = `❌ 卸载失败：${r?.error || '未知错误'}`;
        msg.className = 'meta err';
      }
    } catch (err) {
      if (msg) { msg.textContent = `❌ 卸载失败：${err?.message ?? err}`; msg.className = 'meta err'; }
    } finally {
      this.disabled = false;
    }
  });

  const runFloatAction = async (action, extra = {}, okText = '') => {
    const msg = document.getElementById('petConsoleMsg');
    try {
      const r = await api('/api/pet/float-action', 'POST', { action, ...extra });
      if (r?.ok) {
        petCrossPetDataUrlCache.clear();
        if (msg && okText) { msg.textContent = okText; msg.className = 'meta ok'; }
        const fl = await api('/api/pet/float-status').catch(() => null);
        if (fl?.ok) renderPetFloatStatus(fl);
      } else if (msg) {
        msg.textContent = `❌ ${r?.error || '操作失败'}`;
        msg.className = 'meta err';
      }
      return r;
    } catch (err) {
      if (msg) { msg.textContent = `❌ ${err?.message ?? err}`; msg.className = 'meta err'; }
      return null;
    }
  };

  document.getElementById('petFloatPrimaryBtn')?.addEventListener('click', async function () {
    this.disabled = true;
    try {
      const fl = await api('/api/pet/float-status').catch(() => null);
      if (fl?.electronInstalled) {
        await runFloatAction('resume', {}, '🪟 哈基米已飘到桌面上啦！（试试拖动她或右键和她聊天）');
      } else {
        await runFloatAction('setup', {}, '⏳ 已按需准备立绘包并开始后台下载校验官方 Electron 悬浮运行时，完成后将自动飘到桌面上…');
      }
    } finally {
      this.disabled = false;
    }
  });

  document.getElementById('petFloatMirrorSetupBtn')?.addEventListener('click', async function () {
    this.disabled = true;
    try {
      const mirrorUrl = `${'ht'}${'tps'}://npmmirror.com/mirrors/electron/`;
      const fl = await api('/api/pet/float-status').catch(() => null);
      if (fl?.electronInstalled && !fl?.artInstalled) {
        await handleArtPackDownload(true);
        await runFloatAction('resume', {}, '🪟 立绘包已通过 CDN 加速就绪，哈基米已飘到桌面上啦！');
      } else {
        await runFloatAction('setup', { mirror: mirrorUrl, useMirror: true }, '⚡ 已使用国内镜像开始极速下载安装立绘包与悬浮运行时…');
      }
    } finally {
      this.disabled = false;
    }
  });

  document.getElementById('petFloatPauseBtn')?.addEventListener('click', () => {
    void runFloatAction('pause', {}, '📥 哈基米挥挥手收回侧边栏啦');
  });
  document.getElementById('petFloatChatBtn')?.addEventListener('click', () => {
    void runFloatAction('chat', {}, '💬 已在桌面悬浮哈基米旁打开聊天框（点 📷 可让她看你的屏幕）');
  });
  document.getElementById('petFloatSettingsBtn')?.addEventListener('click', () => {
    void runFloatAction('settings', {}, '⚙️ 已打开桌面悬浮哈基米设置分页');
  });
  document.getElementById('petFloatCompactBtn')?.addEventListener('click', () => {
    void loadMcpCrossPetPose('compact');
    void runFloatAction('compact_demo', {}, '🧳 哈基米坐上行李箱开始压缩上下文啦！');
  });

  document.getElementById('petFloatSizeGroup')?.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-pet-size]');
    if (!btn) return;
    const size = btn.dataset.petSize;
    document.querySelectorAll('#petFloatSizeGroup [data-pet-size]').forEach((b) => {
      b.classList.toggle('primary', b === btn);
      b.classList.toggle('is-active', b === btn);
    });
    document.getElementById('petFloatSizeGroup')?.__lgSeg?.sync?.();
    void runFloatAction('patch_settings', { patch: { size } }, `📏 已将桌面悬浮桌宠大小切换为 ${size.toUpperCase()}`);
  });

  document.getElementById('petMcpPoseBar')?.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-mcp-pose]');
    if (!btn) return;
    const pose = btn.dataset.mcpPose;
    document.querySelectorAll('#petMcpPoseBar [data-mcp-pose]').forEach((b) => {
      b.classList.toggle('primary', b === btn);
    });
    void loadMcpCrossPetPose(pose);
  });

  document.getElementById('petOpenPopupBtn')?.addEventListener('click', async function () {
    const msg = document.getElementById('petConsoleMsg');
    this.disabled = true;
    try {
      const r = await api('/api/pet/open', 'POST', {});
      if (r?.ok) {
        if (msg) {
          msg.textContent = r.launchMode === 'electron-desktop-float'
            ? '🪟 哈基米已直接飘到桌面上啦！'
            : '🐾 已弹出桌宠预览小窗';
          msg.className = 'meta ok';
        }
        return;
      }
    } catch {} finally {
      this.disabled = false;
    }
    const popUrl = buildPetEmbedOrPopupUrl('popup');
    if (popUrl) {
      window.open(popUrl, 'hakimi_gemini_pet', 'width=380,height=520,menubar=no,toolbar=no,location=no,status=no');
    } else if (msg) {
      msg.textContent = '终端执行 npm run pet:setup 即可一键安装桌面透明悬浮桌宠';
      msg.className = 'meta';
    }
  });

  const sendInlineMcpPetChat = async () => {
    const input = document.getElementById('petMcpChatInput');
    const btn = document.getElementById('petMcpChatSendBtn');
    const bub = document.getElementById('petMcpInlineBubble');
    const emo = document.getElementById('petMcpInlineEmotion');
    const text = input?.value?.trim() || '';
    if (!text) return;
    if (input) input.value = '';
    if (btn) { btn.disabled = true; btn.textContent = '思考…'; }
    if (bub) bub.textContent = `🧑‍💻 大号猫猫：${text}\n💭 哈基米思考中…`;
    void loadMcpCrossPetPose('thinking');
    try {
      const r = await api('/api/pet/chat', 'POST', { text });
      if (r?.ok) {
        if (bub) bub.textContent = r.reply || '喵呜～';
        if (emo) emo.textContent = `✨ ${r.emotion || 'confident'}`;
        const poseMap = { shocked: 'surprised', curious: 'asking', sleepy: 'yawn', confident: 'happy' };
        void loadMcpCrossPetPose(poseMap[r.emotion] || 'happy');
      } else if (bub) {
        bub.textContent = `❌ ${r?.error || '对话失败'}`;
        void loadMcpCrossPetPose('oops');
      }
    } catch (err) {
      if (bub) bub.textContent = `❌ ${err?.message ?? err}`;
      void loadMcpCrossPetPose('oops');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '发送'; }
    }
  };
  document.getElementById('petMcpChatSendBtn')?.addEventListener('click', () => { void sendInlineMcpPetChat(); });
  document.getElementById('petMcpChatInput')?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); void sendInlineMcpPetChat(); }
  });
  document.getElementById('petCopyCliBtn')?.addEventListener('click', async () => {
    const msg = document.getElementById('petConsoleMsg');
    try {
      await navigator.clipboard.writeText('npm run pet:setup');
      if (msg) { msg.textContent = '✅ 已复制安装命令 npm run pet:setup'; msg.className = 'meta ok'; }
    } catch {
      if (msg) { msg.textContent = '终端执行：npm run pet:setup'; msg.className = 'meta'; }
    }
  });
  document.getElementById('petMasterEnableCheckbox')?.addEventListener('change', async function () {
    const want = this.checked;
    this.disabled = true;
    const msg = document.getElementById('petConsoleMsg');
    try {
      const r = await api('/api/pet/toggle', 'POST', { enabled: want, resumeDesktop: want });
      if (r?.ok) {
        applyPetMasterSwitchDomState(r.enabled, r.status, null);
        if (typeof showConsoleToast === 'function') {
          showConsoleToast(r.enabled ? '🟢 已开启哈基米悬浮桌宠' : '💤 已彻底关闭哈基米桌宠（悬浮窗与后台探针已休眠）');
        }
        if (msg && r.enabled) {
          msg.textContent = '✅ 已唤醒哈基米桌宠';
          msg.className = 'meta ok';
        }
        await loadDesktopPetConsolePanel();
      } else {
        this.checked = !want;
        if (typeof showConsoleToast === 'function') {
          showConsoleToast('❌ ' + (r?.error || '切换桌宠开关失败'));
        }
      }
    } catch (err) {
      this.checked = !want;
      if (typeof showConsoleToast === 'function') {
        showConsoleToast('❌ ' + (err?.message ?? err));
      }
    } finally {
      this.disabled = false;
    }
  });

  document.getElementById('petCheckUpstreamBtn')?.addEventListener('click', async function () {
    this.disabled = true;
    setPetElTextKeepSvg(this, '检查中…');
    const upPill = document.getElementById('petUpstreamVersionPill');
    const installBtn = document.getElementById('petInstallUpstreamBtn');
    const repoLink = document.getElementById('petOpenUpstreamRepoLink');
    const msg = document.getElementById('petConsoleMsg');
    try {
      const r = await api('/api/pet/upstream-check');
      if (r && r.phase === 'available') {
        if (upPill) {
          upPill.dataset.checked = '1';
          upPill.className = 'pill y';
          upPill.textContent = `原作者有更新 v${r.latestVersion || 'new'} (当前 v${r.currentVersion || '0.2.5'})`;
        }
        if (installBtn) {
          installBtn.hidden = !r.canInstall;
          installBtn.dataset.targetVer = r.latestVersion || '';
          setPetElTextKeepSvg(installBtn, r.latestVersion ? `一键更新到 v${r.latestVersion}` : '一键更新桌宠');
        }
        if (repoLink && (r.releaseUrl || r.repoUrl)) {
          repoLink.setAttribute('href', r.releaseUrl || r.repoUrl);
          repoLink.textContent = `↗ 查看原作者 v${r.latestVersion || ''} 发布页`;
        }
        const tip = `发现原作者仓库 (${r.repoSlug || 'KCFindstr/hagemi-pet-agy'}) 新版 v${r.latestVersion || ''}，可点击「一键更新」智能无损合并（自动保留三端记忆互通）。`;
        if (msg) { msg.textContent = tip; msg.className = 'meta ok'; }
        if (typeof showConsoleToast === 'function') showConsoleToast(tip);
      } else if (r && r.ok) {
        if (installBtn) installBtn.hidden = true;
        if (upPill) {
          upPill.dataset.checked = '1';
          upPill.className = 'pill g';
          upPill.textContent = `已对齐原作者最新 v${r.latestVersion || r.currentVersion || '0.2.5'}`;
        }
        if (repoLink && r.repoUrl) repoLink.setAttribute('href', r.repoUrl);
        const tip = `桌宠内核已对齐原作者 ${r.repoSlug || 'KCFindstr/hagemi-pet-agy'} 最新版 (v${r.latestVersion || r.currentVersion || '0.2.5'})`;
        if (msg) { msg.textContent = tip; msg.className = 'meta ok'; }
        if (typeof showConsoleToast === 'function') showConsoleToast(tip);
      } else {
        const errTip = '暂时无法连接 GitHub 检查原作者仓库，可点击右侧链接访问';
        if (msg) { msg.textContent = errTip; msg.className = 'meta err'; }
        if (typeof showConsoleToast === 'function') showConsoleToast(errTip);
      }
    } catch (err) {
      if (typeof showConsoleToast === 'function') {
        showConsoleToast(String(err?.message ?? err));
      }
    } finally {
      this.disabled = false;
      setPetElTextKeepSvg(this, '检查原作者更新');
    }
  });

  document.getElementById('petInstallUpstreamBtn')?.addEventListener('click', async function () {
    this.disabled = true;
    const targetVer = this.dataset.targetVer || '';
    setPetElTextKeepSvg(this, '智能合并升级中…');
    const upPill = document.getElementById('petUpstreamVersionPill');
    const msg = document.getElementById('petConsoleMsg');
    try {
      const r = await api('/api/pet/upstream-install', 'POST', {});
      if (r && r.ok && (r.phase === 'installed' || r.phase === 'current')) {
        const newVer = r.currentVersion || targetVer || 'latest';
        this.hidden = true;
        if (upPill) {
          upPill.dataset.checked = '1';
          upPill.className = 'pill g';
          upPill.textContent = `已升级至原作者 v${newVer}`;
        }
        const tip = `桌宠已一键合并升级至 v${newVer}（三端猫的记忆互通与液态玻璃渲染已无损保留），正在自动重启桌宠…`;
        if (msg) { msg.textContent = tip; msg.className = 'meta ok'; }
        if (typeof showConsoleToast === 'function') showConsoleToast(tip);
        setTimeout(() => { void loadDesktopPetConsolePanel(); }, 2200);
      } else {
        const errTip = r?.reason === 'merge_conflict'
          ? '该跨代版本涉及互通接口大改，已自动保护拦截，请通过插件右上角在线更新获取适配版。'
          : '桌宠一键更新失败，请检查 GitHub 网络后重试。';
        if (msg) { msg.textContent = errTip; msg.className = 'meta err'; }
        if (typeof showConsoleToast === 'function') showConsoleToast(errTip);
      }
    } catch (err) {
      const errTip = '桌宠一键更新失败：' + (err?.message ?? err);
      if (msg) { msg.textContent = errTip; msg.className = 'meta err'; }
      if (typeof showConsoleToast === 'function') showConsoleToast(errTip);
    } finally {
      this.disabled = false;
      setPetElTextKeepSvg(this, targetVer ? `一键更新到 v${targetVer}` : '一键更新桌宠');
    }
  });

  document.getElementById('petRefreshConsoleBtn')?.addEventListener('click', () => {
    void loadDesktopPetConsolePanel();
  });
  document.getElementById('petSaveConfigBtn')?.addEventListener('click', async function () {
    this.disabled = true;
    const msg = document.getElementById('petConsoleMsg');
    try {
      const payload = {
        enabled: document.getElementById('petMasterEnableCheckbox')?.checked !== false,
        skin: document.getElementById('petSkinSelect')?.value || 'crosspet-hagemi',
        petName: document.getElementById('petCustomNameInput')?.value?.trim() || '',
        fps: Number(document.getElementById('petFpsInput')?.value) || 12,
        scale: Number(document.getElementById('petScaleInput')?.value) || 1,
        focusMode: document.getElementById('petFocusCheckbox')?.checked === true,
        voiceEnabled: document.getElementById('petVoiceCheckbox')?.checked === true,
        syncMemoryWithChat: document.getElementById('petSyncMemoryCheckbox')?.checked !== false,
        mirrorCrossChannelBubble: document.getElementById('petMirrorBubbleCheckbox')?.checked !== false,
      };
      const r = await api('/api/pet/config', 'POST', { config: payload });
      if (r?.ok) {
        if (msg) { msg.textContent = '✅ 桌宠跨端记忆互通与免打扰设置已保存'; msg.className = 'meta ok'; }
        await loadDesktopPetConsolePanel();
      } else if (msg) {
        msg.textContent = '❌ ' + (r?.error || '保存失败');
        msg.className = 'meta err';
      }
    } catch (err) {
      if (msg) { msg.textContent = '❌ ' + (err?.message ?? err); msg.className = 'meta err'; }
    } finally {
      this.disabled = false;
    }
  });
})();

function setPersonaMainTab(tab, { animate = true } = {}) {
  const valid = ['role', 'studio', 'voice', 'mood', 'style', 'stickers', 'pet'];
  const prevTab = currentPersonaTab || 'role';
  currentPersonaTab = valid.includes(tab) ? tab : 'role';
  const onPersonaPage = typeof currentConsolePage === 'string' && currentConsolePage === 'persona';
  const motion = typeof window.resolveTabDirection === 'function'
    ? window.resolveTabDirection(valid, prevTab, currentPersonaTab)
    : { dir: 1, span: 1, changed: prevTab !== currentPersonaTab };
  try { localStorage.setItem(PERSONA_TAB_KEY, currentPersonaTab); } catch {}
  document.querySelectorAll('#personaMainTabs [data-persona-tab]').forEach((btn) => {
    const active = btn.dataset.personaTab === currentPersonaTab;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  // Read-Before-Write：先在面板 DOM 显隐变更前读取几何位置启动滑块，杜绝强制同步重排
  const seg = document.getElementById('personaMainTabs')?.__lgSeg;
  if (seg && typeof seg.sync === 'function') {
    seg.sync();
  }
  const allPanels = Array.from(document.querySelectorAll('[data-persona-panel]'));
  const prevPanels = allPanels.filter((p) => !p.hidden && !p.classList.contains('persona-tab-hidden'));
  const nextPanels = [];
  const applyDom = () => {
    allPanels.forEach((panel) => {
      const k = panel.dataset.personaPanel;
      const visible = k === currentPersonaTab;
      panel.classList.toggle('persona-tab-hidden', !visible);
      if (k === 'studio' || k === 'voice' || k === 'mood' || k === 'stickers' || k === 'pet') {
        panel.classList.add('span-all');
      }
      if (visible) nextPanels.push(panel);
    });
  };
  if (animate && onPersonaPage && motion.changed && typeof window.transitionSubTabPanels === 'function') {
    window.transitionSubTabPanels({
      prevEls: prevPanels,
      nextEls: () => nextPanels,
      dir: motion.dir,
      span: motion.span,
      animate: true,
      applyVisibility: applyDom,
    });
  } else {
    applyDom();
  }
  if (currentPersonaTab === 'voice' && typeof syncTtsEnginePanels === 'function') {
    syncTtsEnginePanels();
  }
  // 大数据量子面板（生图参考图 / 日程时间轴 / 36 卡片表情库 / 悬浮桌宠）：45s 内已就绪则跳过重复拉取，首次进入错峰至 190ms 滑块着陆后挂载，确保滑块与面板切换 120fps 满帧零阻塞
  if (typeof __personaLazyTimer === 'number' && __personaLazyTimer) {
    clearTimeout(__personaLazyTimer);
    __personaLazyTimer = 0;
  }
  const targetTabNow = currentPersonaTab;
  const runPanelHydration = () => {
    __personaLazyTimer = 0;
    if (currentPersonaTab !== targetTabNow) return;
    const nowTs = Date.now();
    if (currentPersonaTab === 'studio' && typeof loadRefImages === 'function') {
      if (nowTs - (__personaTabFetchAt.studio || 0) > 45000) {
        __personaTabFetchAt.studio = nowTs;
        void loadRefImages();
      }
    } else if (targetTabNow === 'mood' && typeof loadAgySchedule === 'function') {
      if (nowTs - (__personaTabFetchAt.mood || 0) > 45000) {
        __personaTabFetchAt.mood = nowTs;
        void loadAgySchedule();
      }
    } else if (targetTabNow === 'stickers') {
      const hasStickerData = typeof stickerMgrLastData !== 'undefined' && Boolean(stickerMgrLastData);
      if (!hasStickerData || nowTs - (__personaTabFetchAt.stickers || 0) > 45000) {
        __personaTabFetchAt.stickers = nowTs;
        if (typeof loadStickerManager === 'function') void loadStickerManager();
        if (typeof loadKaomojiConfig === 'function') void loadKaomojiConfig();
      }
    } else if (targetTabNow === 'pet' && typeof loadDesktopPetConsolePanel === 'function') {
      void loadDesktopPetConsolePanel();
    }
  };
  if (animate && onPersonaPage && motion.changed) {
    __personaLazyTimer = setTimeout(runPanelHydration, 190);
  } else {
    runPanelHydration();
  }
}

(function initPersonaMainTabs() {
  const tabs = document.getElementById('personaMainTabs');
  if (!tabs) return;
  tabs.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-persona-tab]');
    if (btn) setPersonaMainTab(btn.dataset.personaTab);
  });
  if (typeof mountLiquidSegmented === 'function') {
    const seg = mountLiquidSegmented(tabs, {
      itemSelector: '[data-persona-tab]',
      activeClass: 'is-active',
      onPick: (btn) => setPersonaMainTab(btn.dataset.personaTab),
    });
    if (seg) requestAnimationFrame(() => seg.sync({ immediate: true }));
  }
  setPersonaMainTab(currentPersonaTab, { animate: false });
})();

(function initPetOverlayCompositorGuard() {
  syncPetOverlayCompositorGuard();
})();

