function fmtCtxTokens(n) {
  const v = Number(n) || 0;
  if (v <= 0) return '0 (新会话)';
  if (v >= 1000) return (v / 1000).toFixed(1) + 'k';
  return String(v);
}

let sessionListCache = [];
let sessionWakeMapCache = new Map();
let sessionRoleOverridesCache = {};
let sessionWakeOverridesCache = {};
let allRoleNamesCache = [];
let globalRoleNameCache = '';
let globalPromptHintsCache = { participationHintEnabled: true, proactiveHintEnabled: true };
let sessionHintOverridesCache = {};
let lastContextGuardCache = { maxContextTokens: 80000, maxTurnsPerConv: 25, idleResetMinutes: 30, carryoverMessages: 14, enabled: true };
let activeSessionDrawerKey = '';
let sessUiFilter = 'enabled';
let sessFilterUserTouched = false;
let sessSearchQuery = '';
let sessUiKind = 'group';
let sessKindUserTouched = false;

window.openSessionsForWechatWhitelist = function openSessionsForWechatWhitelist() {
  sessUiFilter = 'all';
  sessFilterUserTouched = true;
  document.querySelectorAll('#sessFilterTabs button[data-sess-filter]').forEach((b) => {
    const on = b.dataset.sessFilter === 'all';
    b.classList.toggle('is-active', on);
    b.setAttribute('aria-selected', String(on));
  });
  document.getElementById('sessFilterTabs')?.__lgSeg?.sync?.();
  if (typeof loadObContacts === 'function') void loadObContacts(false);
  if (typeof renderUnifiedSessionsTable === 'function') renderUnifiedSessionsTable();
};

function rowMatchesKind(row, kind) {
  return kind === 'group' ? row.kind === 'group' : row.kind !== 'group';
}

/**
 * 用已拉取的好友列表填充管理员下拉框，并与手填输入框保持同步。
 */
function renderOwnerPicker() {
  const wrap = document.getElementById('obOwnerPickerWrap');
  const sel = document.getElementById('obOwnerPicker');
  if (!wrap || !sel) return;
  const friends = typeof obLoadedFriendsMeta !== 'undefined' && obLoadedFriendsMeta instanceof Map
    ? [...obLoadedFriendsMeta.values()].filter((f) => f && f.platform !== 'wechat')
    : [];
  if (!friends.length) {
    wrap.hidden = true;
    return;
  }
  const cur = String(document.getElementById('obOwnerQQ')?.value || '').trim();
  const nameOf = (f) => String(f.remark || f.nickname || '').trim();
  friends.sort((a, b) => nameOf(a).localeCompare(nameOf(b), 'zh-CN'));
  const opts = ['<option value="">从好友中选择管理员…</option>'];
  let found = false;
  for (const f of friends) {
    const uid = String(f.user_id || '').trim();
    if (!uid) continue;
    if (uid === cur) found = true;
    const label = f.remark && f.nickname && f.remark !== f.nickname
      ? `${f.remark}（${f.nickname}）`
      : (nameOf(f) || '好友');
    opts.push(`<option value="${esc(uid)}">${esc(label)} · ${esc(uid)}</option>`);
  }
  if (cur && !found) opts.splice(1, 0, `<option value="${esc(cur)}">当前：${esc(cur)}（不在好友列表）</option>`);
  const sig = opts.join('');
  if (sel.dataset.sig !== sig) {
    sel.innerHTML = sig;
    sel.dataset.sig = sig;
  }
  if (sel.value !== cur) sel.value = cur;
  wrap.hidden = false;
}

function applyOwnerFromPicker(uid) {
  if (!/^\d+$/.test(uid)) return;
  const ownerEl = document.getElementById('obOwnerQQ');
  if (ownerEl) ownerEl.value = uid;
  const pSet = readDraftIdSetSafe('obAllowPrivate');
  pSet.add(uid);
  writeDraftIdSetSafe('obAllowPrivate', pSet);
  if (typeof syncWlSaveBar === 'function') syncWlSaveBar();
  if (typeof evaluateObQuotaRisk === 'function') evaluateObQuotaRisk();
  renderUnifiedSessionsTable();
  syncDrawerWhitelistButton();
  showConsoleToast(`已将 ${uid} 设为管理员并加入私聊白名单，请点击底部「保存白名单」生效`);
}

document.getElementById('obOwnerPicker')?.addEventListener('change', function () {
  if (this.value) applyOwnerFromPicker(this.value);
});

function parseWhitelistDraftToken(rawToken, defaultKind) {
  const s = String(rawToken || '').trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) {
    return { platform: 'any', kind: defaultKind || '', rawId: s, token: s };
  }
  const m = /^(qq|wechat):(?:(group|private):)?(\d+)$/i.exec(s);
  if (!m) return null;
  const platform = m[1].toLowerCase();
  const explicitKind = m[2] ? m[2].toLowerCase() : '';
  const rawId = m[3];
  const token = explicitKind ? `${platform}:${explicitKind}:${rawId}` : `${platform}:${rawId}`;
  return { platform, kind: explicitKind || defaultKind || '', explicitKind, rawId, token };
}

function readDraftIdSetSafe(inputId) {
  if (typeof parseCsvIdSet === 'function') return parseCsvIdSet(inputId);
  const el = document.getElementById(inputId);
  const out = new Set();
  for (const part of String(el?.value || '').split(/[,，\s]+/)) {
    const p = parseWhitelistDraftToken(part);
    if (p) out.add(p.token);
  }
  return out;
}

function writeDraftIdSetSafe(inputId, idSet) {
  if (typeof writeCsvIdSet === 'function') {
    writeCsvIdSet(inputId, idSet);
    return;
  }
  const el = document.getElementById(inputId);
  if (el) el.value = [...idSet].join(', ');
}

function parseUnifiedSessionKey(rawKey) {
  const k = String(rawKey || '').trim();
  if (!k) return null;
  if (k.startsWith('bili-')) {
    return { isBili: true, platform: 'bili', kind: 'bili', rawId: k, key: k, mapKey: k, hasPlatformPrefix: true };
  }
  const mPlat = /^(qq|wechat):(group|private):(\S+)$/i.exec(k);
  if (mPlat) {
    const platform = mPlat[1].toLowerCase();
    const kind = mPlat[2].toLowerCase();
    const rawId = mPlat[3];
    const normKey = `${platform}:${kind}:${rawId}`;
    return { isBili: false, platform, kind, rawId, key: normKey, mapKey: normKey, hasPlatformPrefix: true };
  }
  const mBare = /^(group|private):(\S+)$/i.exec(k);
  if (mBare) {
    const kind = mBare[1].toLowerCase();
    const rawId = mBare[2];
    const normKey = `${kind}:${rawId}`;
    return { isBili: false, platform: 'qq', kind, rawId, key: normKey, mapKey: `qq:${kind}:${rawId}`, hasPlatformPrefix: false };
  }
  return { isBili: false, platform: 'qq', kind: 'group', rawId: k, key: k, mapKey: k, hasPlatformPrefix: false };
}

function hasPeerPlatformEntity(platform, kind, rawId) {
  const peer = platform === 'wechat' ? 'qq' : 'wechat';
  const peerMapKey = `${peer}:${kind}:${rawId}`;
  for (const s of sessionListCache) {
    if (parseUnifiedSessionKey(s?.key)?.mapKey === peerMapKey) return true;
  }
  if (kind === 'group' && typeof obLoadedGroupsMeta !== 'undefined' && obLoadedGroupsMeta instanceof Map) {
    if (obLoadedGroupsMeta.has(`${peer}:${rawId}`) || obLoadedGroupsMeta.has(`${peer}:group:${rawId}`)) return true;
    if (peer === 'qq' && obLoadedGroupsMeta.has(rawId)) return true;
  }
  if (kind === 'private' && typeof obLoadedFriendsMeta !== 'undefined' && obLoadedFriendsMeta instanceof Map) {
    if (obLoadedFriendsMeta.has(`${peer}:${rawId}`) || obLoadedFriendsMeta.has(`${peer}:private:${rawId}`)) return true;
    if (peer === 'qq' && obLoadedFriendsMeta.has(rawId)) return true;
  }
  return false;
}

function draftSetHasSessionTarget(set, platform, kind, rawId) {
  if (!(set instanceof Set) || !rawId) return false;
  const normPlat = platform === 'wechat' ? 'wechat' : 'qq';
  for (const raw of set) {
    const tok = parseWhitelistDraftToken(raw, kind);
    if (!tok || tok.rawId !== rawId) continue;
    if (tok.explicitKind && tok.explicitKind !== kind) continue;
    if (tok.platform === 'any' || tok.platform === normPlat) return true;
  }
  return false;
}

function toggleKeyInWhitelistDraft(key, nextChecked) {
  const parsed = parseUnifiedSessionKey(key);
  if (!parsed || parsed.isBili || (parsed.kind !== 'group' && parsed.kind !== 'private')) return;
  if (parsed.platform !== 'qq' && parsed.platform !== 'wechat') return;
  const rawId = parsed.rawId;
  if (!/^\d+$/.test(rawId)) return;
  const inputId = parsed.kind === 'group' ? 'obAllowGroups' : 'obAllowPrivate';
  const set = readDraftIdSetSafe(inputId);
  const currentlyOn = draftSetHasSessionTarget(set, parsed.platform, parsed.kind, rawId);
  const enable = typeof nextChecked === 'boolean' ? nextChecked : !currentlyOn;
  if (enable) {
    if (parsed.platform === 'wechat') {
      set.add(`wechat:${parsed.kind}:${rawId}`);
    } else if (hasPeerPlatformEntity('qq', parsed.kind, rawId)) {
      set.add(`qq:${parsed.kind}:${rawId}`);
    } else {
      set.add(rawId);
    }
  } else {
    let removedBare = false;
    for (const entry of [...set]) {
      const tok = parseWhitelistDraftToken(entry, parsed.kind);
      if (!tok || tok.rawId !== rawId) continue;
      if (tok.explicitKind && tok.explicitKind !== parsed.kind) continue;
      if (tok.platform === parsed.platform) {
        set.delete(entry);
      } else if (tok.platform === 'any') {
        set.delete(entry);
        removedBare = true;
      }
    }
    if (removedBare && hasPeerPlatformEntity(parsed.platform, parsed.kind, rawId)) {
      const peer = parsed.platform === 'wechat' ? 'qq' : 'wechat';
      set.add(`${peer}:${parsed.kind}:${rawId}`);
    }
  }
  writeDraftIdSetSafe(inputId, set);
  if (typeof syncWlSaveBar === 'function') syncWlSaveBar();
  if (typeof evaluateObQuotaRisk === 'function') evaluateObQuotaRisk();
  if (!patchUnifiedSessionRowToggleInPlace(key, enable)) {
    renderUnifiedSessionsTable();
  }
  syncDrawerWhitelistButton();
}

function patchUnifiedSessionRowToggleInPlace(key, enable) {
  if (sessUiFilter !== 'all') return false;
  const box = document.getElementById('sessionList');
  if (!box) return false;
  const rows = Array.from(box.querySelectorAll('tr.sess-row[data-session-key]'));
  const tr = rows.find((el) => el.dataset.sessionKey === key);
  if (!tr) return false;
  const everyRow = buildUnifiedTargetRows();
  const target = everyRow.find((r) => r.key === key);
  if (!target || target.session) return false;
  const kindCounts = {
    group: everyRow.filter((r) => rowMatchesKind(r, 'group')).length,
    private: everyRow.filter((r) => rowMatchesKind(r, 'private')).length,
  };
  const allRows = everyRow.filter((r) => rowMatchesKind(r, sessUiKind));
  const enabledCount = allRows.filter((r) => r.inEnabledBucket).length;
  syncSessFilterTabsUi({ enabled: enabledCount, disabled: allRows.length - enabledCount, all: allRows.length }, kindCounts);
  tr.classList.toggle('is-disabled', !enable);
  const sw = tr.querySelector('label.v2-switch');
  if (sw) sw.title = enable ? '白名单已开启（点击关闭）' : '未加入白名单（点击开启）';
  const inp = tr.querySelector('[data-wl-toggle-key]');
  if (inp) {
    if (inp.checked !== enable) inp.checked = enable;
    inp.setAttribute('aria-checked', enable ? 'true' : 'false');
  }
  const tds = tr.querySelectorAll('td');
  if (tds[2]) {
    tds[2].innerHTML = enable
      ? '<span class="meta">未激活（收到首条消息后建立）</span>'
      : '<span class="meta">未启用</span>';
  }
  if (tds[3] && !target.v2State) {
    tds[3].innerHTML = enable
      ? '<span class="pill b">待激活</span>'
      : '<span class="pill" style="opacity:.68">未启用</span>';
  }
  __lastUnifiedSessionsHtml = '';
  return true;
}

function maybeSwitchSessionsFilterForEmptySetup() {
  if (sessFilterUserTouched) return;
  const gSet = readDraftIdSetSafe('obAllowGroups');
  const pSet = readDraftIdSetSafe('obAllowPrivate');
  const hasAnyEnabled = gSet.size > 0 || pSet.size > 0 || sessionListCache.length > 0;
  const hasContacts = (obLoadedGroupsMeta && obLoadedGroupsMeta.size > 0)
    || (typeof obLoadedFriendsMeta !== 'undefined' && obLoadedFriendsMeta.size > 0);
  if (!hasAnyEnabled && hasContacts) {
    sessUiFilter = 'all';
  }
}

/**
 * 合并活跃会话、草稿白名单与机器人拉取的群/好友元数据为统一列表项。
 */
function buildUnifiedTargetRows() {
  const draftGroups = readDraftIdSetSafe('obAllowGroups');
  const draftPrivate = readDraftIdSetSafe('obAllowPrivate');
  const draftOwner = String(document.getElementById('obOwnerQQ')?.value || '').trim();
  const map = new Map();

  const ensureRow = (rawKey) => {
    const parsed = parseUnifiedSessionKey(rawKey);
    if (!parsed) return null;
    let row = map.get(parsed.mapKey);
    if (!row) {
      row = {
        key: parsed.key,
        platform: parsed.platform,
        kind: parsed.kind,
        rawId: parsed.rawId,
        isBili: parsed.isBili,
        hasPlatformPrefix: parsed.hasPlatformPrefix,
        session: null,
        groupMeta: null,
        friendMeta: null,
      };
      map.set(parsed.mapKey, row);
    } else if (parsed.hasPlatformPrefix && !row.hasPlatformPrefix) {
      // 裸 key 与带平台前缀的 qq: key 合并时，优先升级为带平台的规范 key
      row.key = parsed.key;
      row.hasPlatformPrefix = true;
    }
    return { row, parsed };
  };

  for (const s of sessionListCache) {
    if (!s || !s.key) continue;
    const res = ensureRow(s.key);
    if (!res) continue;
    const { row, parsed } = res;
    if (s.bili) row.isBili = true;
    const prevAt = Number(row.session?.context?.lastTurnEndedAt || row.session?.updatedAt || 0);
    const nextAt = Number(s?.context?.lastTurnEndedAt || s?.updatedAt || 0);
    const prevHasPrefix = Boolean(parseUnifiedSessionKey(row.session?.key)?.hasPlatformPrefix);
    if (!row.session || nextAt > prevAt || (nextAt === prevAt && parsed.hasPlatformPrefix && !prevHasPrefix)) {
      row.session = s;
    }
  }
  for (const gid of draftGroups) {
    const tok = parseWhitelistDraftToken(gid, 'group');
    if (!tok || (tok.explicitKind && tok.explicitKind !== 'group')) continue;
    const plat = tok.platform === 'wechat' ? 'wechat' : 'qq';
    ensureRow(`${plat}:group:${tok.rawId}`);
  }
  for (const uid of draftPrivate) {
    const tok = parseWhitelistDraftToken(uid, 'private');
    if (!tok || (tok.explicitKind && tok.explicitKind !== 'private')) continue;
    const plat = tok.platform === 'wechat' ? 'wechat' : 'qq';
    ensureRow(`${plat}:private:${tok.rawId}`);
  }
  if (obLoadedGroupsMeta instanceof Map) {
    for (const [gid, g] of obLoadedGroupsMeta.entries()) {
      const gidStr = String(gid || '').trim();
      const plat = (g?.platform === 'wechat' || gidStr.startsWith('wechat:')) ? 'wechat' : 'qq';
      const cleanId = gidStr.replace(/^(?:qq|wechat):(?:group:)?/i, '');
      const res = ensureRow(`${plat}:group:${cleanId}`);
      if (res) res.row.groupMeta = g;
    }
  }
  if (typeof obLoadedFriendsMeta !== 'undefined' && obLoadedFriendsMeta instanceof Map) {
    for (const [uid, f] of obLoadedFriendsMeta.entries()) {
      const uidStr = String(uid || '').trim();
      const plat = (f?.platform === 'wechat' || uidStr.startsWith('wechat:')) ? 'wechat' : 'qq';
      const cleanId = uidStr.replace(/^(?:qq|wechat):(?:private:)?/i, '');
      const res = ensureRow(`${plat}:private:${cleanId}`);
      if (res) res.row.friendMeta = f;
    }
  }

  const rows = [];
  for (const row of map.values()) {
    const s = row.session;
    const g = row.groupMeta;
    const f = row.friendMeta;
    const whitelisted = row.isBili
      ? true
      : draftSetHasSessionTarget(row.kind === 'group' ? draftGroups : draftPrivate, row.platform, row.kind, row.rawId);
    const inEnabledBucket = whitelisted || Boolean(s);
    const isOwner = (row.kind === 'private' && row.platform !== 'wechat' && Boolean(draftOwner) && row.rawId === draftOwner) || Boolean(s?.owner);

    let displayName = String(s?.displayName || '').trim();
    if (!displayName && row.kind === 'group' && g?.group_name) displayName = String(g.group_name).trim();
    if (!displayName && row.kind === 'private' && f) displayName = String(f.remark || f.nickname || '').trim();
    if (!displayName && typeof getLiveSessionDisplayName === 'function') {
      displayName = String(getLiveSessionDisplayName(row.key) || (!row.isBili ? getLiveSessionDisplayName(`${row.kind}:${row.rawId}`) : '') || '').trim();
    }

    const nickname = String(s?.nickname || f?.nickname || '').trim();
    const remark = String(s?.remark || f?.remark || '').trim();
    const memberCount = Number(g?.member_count) || 0;
    const v2State = sessionWakeMapCache.get(row.key) || (!row.isBili ? sessionWakeMapCache.get(`${row.kind}:${row.rawId}`) : null);
    const lastSpokeAt = Number(v2State?.lastAiReplyAt) || Number(s?.context?.lastTurnEndedAt) || 0;

    rows.push({
      ...row,
      whitelisted,
      inEnabledBucket,
      isOwner,
      displayName,
      nickname,
      remark,
      memberCount,
      v2State,
      lastSpokeAt,
    });
  }

  rows.sort((a, b) => {
    if (a.inEnabledBucket !== b.inEnabledBucket) return a.inEnabledBucket ? -1 : 1;
    if (a.whitelisted !== b.whitelisted) return a.whitelisted ? -1 : 1;
    if (a.isOwner !== b.isOwner) return a.isOwner ? -1 : 1;
    if (Boolean(a.session) !== Boolean(b.session)) return a.session ? -1 : 1;
    if (a.lastSpokeAt !== b.lastSpokeAt) return b.lastSpokeAt - a.lastSpokeAt;
    if (a.kind !== b.kind) {
      const order = { group: 0, private: 1, bili: 2 };
      return (order[a.kind] ?? 9) - (order[b.kind] ?? 9);
    }
    if (a.memberCount !== b.memberCount) return b.memberCount - a.memberCount;
    return (a.displayName || a.rawId).localeCompare(b.displayName || b.rawId, 'zh-CN');
  });

  return rows;
}

function updateContextGuardSummary(cg) {
  const el = document.getElementById('cgSummaryText');
  if (!el || !cg || typeof cg !== 'object') return;
  if (cg.enabled === false) {
    el.textContent = '已关闭（持久会话将持续累积历史上下文）';
    return;
  }
  const idleMin = Number(cg.idleResetMinutes ?? 30);
  const idleText = idleMin > 0 ? ` · 空闲 ${idleMin} 分钟换新` : '';
  const priv = cg.privateOverride;
  const privText = (priv && priv.enabled)
    ? ` · 私聊独立 ${fmtCtxTokens(priv.maxContextTokens || 120000)}/${Number(priv.maxTurnsPerConv) || 35}轮`
    : '';
  el.textContent = `上限 ${fmtCtxTokens(cg.maxContextTokens || 80000)} · ${Number(cg.maxTurnsPerConv) || 25} 轮${idleText} · 接力 ${Number(cg.carryoverMessages ?? 14)} 条${privText}`;
}

/**
 * 同步上下文瘦身护栏各液态玻璃滑动条的读数标签与进度位置。
 */
function syncContextGuardSlidersUi() {
  const fmt = (id, labelId, formatFn) => {
    const el = document.getElementById(id);
    const lbl = document.getElementById(labelId);
    if (!el) return;
    const val = Number(el.value) || 0;
    if (lbl) lbl.textContent = formatFn(val);
    if (typeof setLgSliderPct === 'function') setLgSliderPct(el);
  };
  fmt('cgMaxTokens', 'cgMaxTokensVal', (v) => fmtCtxTokens(v));
  fmt('cgMaxTurns', 'cgMaxTurnsVal', (v) => `${v} 轮`);
  fmt('cgIdleMinutes', 'cgIdleMinutesVal', (v) => (v <= 0 ? '关闭' : `${v} 分钟`));
  fmt('cgCarryover', 'cgCarryoverVal', (v) => (v <= 0 ? '不接力' : `${v} 条`));
  fmt('cgPrivMaxTokens', 'cgPrivMaxTokensVal', (v) => fmtCtxTokens(v));
  fmt('cgPrivMaxTurns', 'cgPrivMaxTurnsVal', (v) => `${v} 轮`);
  fmt('cgPrivCarryover', 'cgPrivCarryoverVal', (v) => (v <= 0 ? '不接力' : `${v} 条`));

  const privEnabled = Boolean(document.getElementById('cgPrivateEnabled')?.checked);
  const privFields = document.getElementById('cgPrivateOverrideFields');
  if (privFields) {
    privFields.hidden = !privEnabled;
    privFields.querySelectorAll('input, select').forEach((inp) => {
      inp.disabled = !privEnabled;
    });
  }
}

['cgMaxTokens', 'cgMaxTurns', 'cgIdleMinutes', 'cgCarryover', 'cgPrivMaxTokens', 'cgPrivMaxTurns', 'cgPrivCarryover'].forEach((id) => {
  document.getElementById(id)?.addEventListener('input', syncContextGuardSlidersUi);
});
document.getElementById('cgPrivateEnabled')?.addEventListener('change', syncContextGuardSlidersUi);

/**
 * 为护栏滑块读数绑定点击/回车原地数字输入，提交后自动夹逼并同步滑块推杆。
 */
function bindContextGuardEditableValues() {
  const pairs = [
    ['cgMaxTokens', 'cgMaxTokensVal', true],
    ['cgMaxTurns', 'cgMaxTurnsVal', false],
    ['cgIdleMinutes', 'cgIdleMinutesVal', false],
    ['cgCarryover', 'cgCarryoverVal', false],
    ['cgPrivMaxTokens', 'cgPrivMaxTokensVal', true],
    ['cgPrivMaxTurns', 'cgPrivMaxTurnsVal', false],
    ['cgPrivCarryover', 'cgPrivCarryoverVal', false],
  ];
  const parseInputNum = (raw, allowK) => {
    const s = String(raw || '').trim();
    if (!s) return NaN;
    if (allowK && /k$/i.test(s)) {
      const base = Number(s.slice(0, -1).trim());
      return Number.isFinite(base) ? base * 1000 : NaN;
    }
    return Number(s);
  };
  for (const [sliderId, labelId, allowK] of pairs) {
    const label = document.getElementById(labelId);
    if (!label || label.dataset.cgEditableBound === '1') continue;
    label.dataset.cgEditableBound = '1';
    const openEditor = () => {
      const slider = document.getElementById(sliderId);
      if (!slider || label.hidden) return;
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'cg-inline-num-input';
      input.setAttribute('inputmode', allowK ? 'decimal' : 'numeric');
      input.setAttribute('aria-label', `${sliderId} 数值输入`);
      input.value = String(slider.value || '');
      label.hidden = true;
      label.parentNode?.insertBefore(input, label.nextSibling);
      input.focus();
      input.select();

      let done = false;
      const finish = (commit) => {
        if (done) return;
        done = true;
        if (commit) {
          const parsed = parseInputNum(input.value, allowK);
          if (Number.isFinite(parsed)) {
            const prevVal = String(slider.value || '');
            const minV = slider.min !== '' ? Number(slider.min) : -Infinity;
            const maxV = slider.max !== '' ? Number(slider.max) : Infinity;
            const clamped = Math.round(Math.min(maxV, Math.max(minV, parsed)));
            slider.value = String(clamped);
            syncContextGuardSlidersUi();
            if (String(clamped) !== prevVal) {
              slider.dispatchEvent(new Event('change', { bubbles: true }));
            }
          }
        }
        input.remove();
        label.hidden = false;
      };
      input.addEventListener('blur', () => finish(true));
      input.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
        else if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
      });
    };
    label.addEventListener('click', openEditor);
    label.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); openEditor(); }
    });
  }
}

syncContextGuardSlidersUi();
bindContextGuardEditableValues();

function fillContextGuardForm(cg) {
  if (!cg || typeof cg !== 'object') return;
  if (typeof window !== 'undefined') window.__cgHydratingForm = true;
  try {
    lastContextGuardCache = cg;
    const cold = document.getElementById('cgColdGroup');
    if (cold && document.activeElement !== cold) cold.checked = cg.coldGroupRotation === true;
    const warm = document.getElementById('cgWarmGroup');
    const groupsOnly = document.getElementById('cgQQGroupsOnly');
    if (groupsOnly && document.activeElement !== groupsOnly) groupsOnly.checked = cg.qqGroupsOnly === true;
    if (warm && document.activeElement !== warm) warm.checked = cg.warmGroupGrace === true;
    const elEn = document.getElementById('cgEnabled');
    if (elEn && document.activeElement !== elEn) elEn.checked = cg.enabled !== false;
    const setNum = (id, val) => {
      const el = document.getElementById(id);
      if (!el || document.activeElement === el) return;
      const num = Number(val);
      if (Number.isFinite(num)) {
        if (el.max !== '' && num > Number(el.max)) el.max = String(num);
        if (el.min !== '' && num < Number(el.min)) el.min = String(num);
        el.value = String(num);
      }
    };
    setNum('cgMaxTokens', cg.maxContextTokens || 80000);
    setNum('cgMaxTurns', cg.maxTurnsPerConv || 25);
    setNum('cgIdleMinutes', cg.idleResetMinutes ?? 30);
    setNum('cgCarryover', cg.carryoverMessages ?? 14);
    const priv = (cg.privateOverride && typeof cg.privateOverride === 'object') ? cg.privateOverride : {};
    const privEn = document.getElementById('cgPrivateEnabled');
    if (privEn && document.activeElement !== privEn) privEn.checked = Boolean(priv.enabled);
    setNum('cgPrivMaxTokens', priv.maxContextTokens || 120000);
    setNum('cgPrivMaxTurns', priv.maxTurnsPerConv || 35);
    setNum('cgPrivCarryover', priv.carryoverMessages ?? 16);
    const privMode = document.getElementById('cgPrivCompressMode');
    if (privMode && document.activeElement !== privMode) {
      privMode.value = (priv.compressMode === 'zero_token' || priv.compressMode === 'auto') ? priv.compressMode : 'auto';
    }
    cgFormInitialized = true;
    updateContextGuardSummary(cg);
    syncContextGuardSlidersUi();
  } finally {
    if (typeof window !== 'undefined') window.__cgHydratingForm = false;
  }
}

function fmtRelativeTs(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '—';
  const ago = Math.max(0, Date.now() - n);
  if (typeof fmtAgoMs === 'function') return fmtAgoMs(ago) + '前';
  const min = Math.round(ago / 60000);
  return min < 1 ? '刚刚' : `${min} 分钟前`;
}

function renderSessionWakeCell(st) {
  if (!st || typeof st !== 'object') return '<span class="meta">—</span>';
  const wc = st.wakeConfig || {};
  const tr = wc.triggers || {};
  const isActiveAll = wc.mode === 'active' || tr.anyMessage === true;
  let pill = isActiveAll ? '<span class="pill r">活跃</span>' : '<span class="pill g">潜水</span>';
  let sub = '';
  if (!isActiveAll && wc.sleepUntil) {
    const remain = new Date(wc.sleepUntil).getTime() - Date.now();
    if (Number.isFinite(remain) && remain > 0) {
      const sec = Math.max(1, Math.round(remain / 1000));
      sub = sec >= 60 ? `${Math.round(sec / 60)}m 倒计时` : `${sec}s 倒计时`;
    }
  }
  const hrCnt = Number(st.wakesLastHour) || 0;
  const subParts = [sub, hrCnt > 0 ? `本小时 ${hrCnt} 次` : ''].filter(Boolean);
  return pill + (subParts.length ? `<div class="meta" style="font-size:11px;margin-top:2px">${esc(subParts.join(' · '))}</div>` : '');
}

function syncSessFilterTabsUi(counts, kindCounts) {
  const kindWrap = document.getElementById('sessKindTabs');
  if (kindWrap && kindCounts) {
    const kindLabels = { group: `群聊 ${kindCounts.group}`, private: `好友 ${kindCounts.private}` };
    kindWrap.querySelectorAll('[data-sess-kind]').forEach((btn) => {
      const k = btn.dataset.sessKind;
      const active = k === sessUiKind;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', String(active));
      if (kindLabels[k]) btn.textContent = kindLabels[k];
    });
  }
  const searchEl = document.getElementById('sessSearchInput');
  if (searchEl) searchEl.placeholder = sessUiKind === 'group' ? '搜索群名或群号…' : '搜索好友备注、昵称或 QQ 号…';
  const wrap = document.getElementById('sessFilterTabs');
  if (!wrap) return;
  const labels = {
    enabled: `已启用 ${counts.enabled}`,
    disabled: `未启用 ${counts.disabled}`,
    all: `全部 ${counts.all}`,
  };
  wrap.querySelectorAll('[data-sess-filter]').forEach((btn) => {
    const key = btn.dataset.sessFilter;
    const active = key === sessUiFilter;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
    if (labels[key]) btn.textContent = labels[key];
  });
  syncSessTabIndicators();
}

function renderUnifiedSessionsTable() {
  renderUnifiedSessionsTableCore();
  if (sessAnimateNextRender) {
    sessAnimateNextRender = false;
    const box = document.getElementById('sessionList');
    if (box) animateSessListEnter(box);
  }
}

let sessAnimateNextRender = false;

var sessTransitionDir = 1;

/**
 * 切换分类/筛选后按水滴滑块移动方向执行空间同向凝结滑入，避免整表瞬间替换的生硬感。
 */
function animateSessListEnter(box) {
  const dir = sessTransitionDir < 0 ? -1 : 1;
  box.classList.remove('is-lg-tab-enter');
  void box.offsetWidth;
  box.style.setProperty('--lg-tab-shift', `${dir * 13}px`);
  box.style.setProperty('--lg-tab-dir', String(dir));
  box.classList.add('is-lg-tab-enter');
  box.addEventListener('animationend', () => {
    box.classList.remove('is-lg-tab-enter');
    box.style.removeProperty('--lg-tab-shift');
    box.style.removeProperty('--lg-tab-dir');
  }, { once: true });
}

/**
 * 复用液态玻璃分段滑块组件（mountLiquidSegmented），为「群聊 / 好友」与「已启用 / 未启用 / 全部」
 * 提供弹簧水滴透镜与拖拽切换体验。
 */
function ensureSessLiquidTabs() {
  if (typeof mountLiquidSegmented !== 'function') return;
  const kindBar = document.getElementById('sessKindTabs');
  if (kindBar && !kindBar.__lgSeg) {
    mountLiquidSegmented(kindBar, {
      itemSelector: '[data-sess-kind]',
      activeClass: 'is-active',
      onPick: (btn) => {
        const nextKind = btn.dataset.sessKind === 'private' ? 'private' : 'group';
        if (typeof window.resolveTabDirection === 'function') {
          sessTransitionDir = window.resolveTabDirection(['group', 'private'], sessUiKind, nextKind).dir;
        }
        sessUiKind = nextKind;
        sessKindUserTouched = true;
        sessAnimateNextRender = true;
        renderUnifiedSessionsTable();
      },
    });
  }
  const filterBar = document.getElementById('sessFilterTabs');
  if (filterBar && !filterBar.__lgSeg) {
    mountLiquidSegmented(filterBar, {
      itemSelector: '[data-sess-filter]',
      activeClass: 'is-active',
      onPick: (btn) => {
        const nextFilter = btn.dataset.sessFilter || 'enabled';
        if (typeof window.resolveTabDirection === 'function') {
          sessTransitionDir = window.resolveTabDirection(['enabled', 'disabled', 'all'], sessUiFilter, nextFilter).dir;
        }
        sessUiFilter = nextFilter;
        sessFilterUserTouched = true;
        sessAnimateNextRender = true;
      },
    });
  }
}
window.ensureSessLiquidTabs = ensureSessLiquidTabs;

function syncSessTabIndicators({ immediate = false } = {}) {
  ensureSessLiquidTabs();
  ['sessKindTabs', 'sessFilterTabs'].forEach((id) => {
    const bar = document.getElementById(id);
    if (bar?.__lgSeg) bar.__lgSeg.sync({ immediate });
  });
}
window.addEventListener('resize', () => syncSessTabIndicators({ immediate: true }));

let __lastUnifiedSessionsHtml = '';

function ensureSessionListDelegation(box) {
  if (!box || box.__catSessDelegated) return;
  box.__catSessDelegated = true;

  box.addEventListener('change', (ev) => {
    const input = ev.target?.closest?.('[data-wl-toggle-key]');
    if (!input) return;
    input.setAttribute('aria-checked', String(input.checked));
    toggleKeyInWhitelistDraft(input.dataset.wlToggleKey, input.checked);
  });

  box.addEventListener('click', async (ev) => {
    const showAllBtn = ev.target?.closest?.('#sessEmptyShowAllBtn');
    if (showAllBtn) {
      sessUiFilter = 'all';
      sessFilterUserTouched = true;
      sessAnimateNextRender = true;
      renderUnifiedSessionsTable();
      return;
    }

    const ownerBtn = ev.target?.closest?.('[data-set-owner]');
    if (ownerBtn) {
      const uid = ownerBtn.dataset.setOwner;
      if (!uid) return;
      const ownerEl = document.getElementById('obOwnerQQ');
      if (ownerEl) ownerEl.value = uid;
      const pSet = readDraftIdSetSafe('obAllowPrivate');
      pSet.add(uid);
      writeDraftIdSetSafe('obAllowPrivate', pSet);
      if (typeof syncWlSaveBar === 'function') syncWlSaveBar();
      if (typeof evaluateObQuotaRisk === 'function') evaluateObQuotaRisk();
      renderUnifiedSessionsTable();
      syncDrawerWhitelistButton();
      showConsoleToast(`已将 ${uid} 设为管理员并加入私聊白名单，请点击底部「保存白名单」生效`);
      return;
    }

    const detailBtn = ev.target?.closest?.('[data-detail-key]');
    if (detailBtn) {
      const k = detailBtn.dataset.detailKey;
      if (k) void openSessionDetailDrawer(k);
      return;
    }

    const compactBtn = ev.target?.closest?.('[data-compact-key]');
    if (compactBtn) {
      const key = compactBtn.dataset.compactKey;
      const label = compactBtn.dataset.compactLabel || key;
      compactBtn.disabled = true;
      try {
        const r = await api('/api/context-guard/compact', 'POST', { key });
        if (r.ok) {
          const item = (r.compacted || [])[0];
          showConsoleToast(item
            ? `🧹 ${label} 已无损瘦身（释放 ${fmtCtxTokens(item.prevTokens)} 上下文，记忆已保留）`
            : `✨ ${label} 当前已是干净新会话，无需瘦身`);
          await refreshSessions();
          if (activeSessionDrawerKey === key) void loadSessionDrawerData(key);
        } else {
          uiAlert('❌ ' + (r.error || '瘦身失败'));
        }
      } finally {
        compactBtn.disabled = false;
      }
      return;
    }

    if (ev.target?.closest?.('button, label.v2-switch, input')) return;
    const tr = ev.target?.closest?.('tr.sess-row');
    if (tr?.dataset.sessionKey) void openSessionDetailDrawer(tr.dataset.sessionKey);
  });
}

function renderUnifiedSessionsTableCore() {
  const box = document.getElementById('sessionList');
  if (!box) return;
  ensureSessionListDelegation(box);
  const cg = lastContextGuardCache || { maxContextTokens: 80000, maxTurnsPerConv: 25 };
  renderOwnerPicker();
  const everyRow = buildUnifiedTargetRows();
  const kindCounts = {
    group: everyRow.filter((r) => rowMatchesKind(r, 'group')).length,
    private: everyRow.filter((r) => rowMatchesKind(r, 'private')).length,
  };
  if (!sessKindUserTouched && kindCounts[sessUiKind] === 0) {
    const other = sessUiKind === 'group' ? 'private' : 'group';
    if (kindCounts[other] > 0) sessUiKind = other;
  }
  const allRows = everyRow.filter((r) => rowMatchesKind(r, sessUiKind));
  const enabledCount = allRows.filter((r) => r.inEnabledBucket).length;
  const disabledCount = allRows.length - enabledCount;
  syncSessFilterTabsUi({ enabled: enabledCount, disabled: disabledCount, all: allRows.length }, kindCounts);
  const kindName = sessUiKind === 'group' ? '群聊' : '好友';

  const q = sessSearchQuery.trim().toLowerCase();
  const filtered = allRows.filter((r) => {
    if (sessUiFilter === 'enabled' && !r.inEnabledBucket) return false;
    if (sessUiFilter === 'disabled' && r.inEnabledBucket) return false;
    if (!q) return true;
    const hay = `${r.displayName} ${r.nickname} ${r.remark} ${r.rawId} ${r.key}`.toLowerCase();
    return hay.includes(q);
  });

  let nextHtml = '';
  const sfUsers = '<svg class="lg-sf-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>';
  const sfLock = '<svg class="lg-sf-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="11" width="16" height="10" rx="2.5"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>';
  const sfSearch = '<svg class="lg-sf-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.8-3.8"/></svg>';
  if (!allRows.length) {
    nextHtml = `<div class="empty-state"><div class="empty-state-icon">${sfUsers}</div><strong>暂无${kindName}数据</strong><div class="empty-state-desc">从机器人一键拉取群聊与好友列表，或展开下方手动填入群号 / 私聊 QQ 号。</div><div class="empty-state-actions"><button type="button" class="small primary" data-trigger-click="obLoadContactsBtn">从机器人拉取群与好友</button></div></div>`;
  } else if (!filtered.length) {
    if (!q && sessUiFilter === 'enabled' && disabledCount > 0) {
      nextHtml = `<div class="empty-state"><div class="empty-state-icon">${sfLock}</div><strong>当前尚未启用任何${kindName}白名单</strong><div class="empty-state-desc">已同步到 ${disabledCount} 个${kindName}，开启行首开关并保存即可生效。</div><div class="empty-state-actions"><button type="button" class="small primary" id="sessEmptyShowAllBtn">查看全部 ${allRows.length} 个${kindName} →</button></div></div>`;
    } else {
      nextHtml = `<div class="empty-state"><div class="empty-state-icon">${sfSearch}</div><strong>没有匹配的条目</strong><div class="empty-state-desc">试试切换上方「已启用 / 未启用 / 全部」筛选或清空搜索关键词。</div></div>`;
    }
  }

  if (nextHtml) {
    if (__lastUnifiedSessionsHtml !== nextHtml) {
      __lastUnifiedSessionsHtml = nextHtml;
      box.innerHTML = nextHtml;
    }
    return;
  }

  let html = '<table><tr><th style="width:68px">白名单</th><th>会话 / 名称</th><th>上下文水位</th><th>唤醒状态</th><th>最近发言</th><th>操作</th></tr>';
  for (const x of filtered) {
    const s = x.session;
    const typeTag = x.isBili
      ? '<span class="pill b">B站</span>'
      : (x.kind === 'private' ? '<span class="pill b">私聊</span>' : '<span class="pill g">群</span>');
    const ownerTag = x.isOwner ? ' <span class="pill r">管理员</span>' : '';
    const customRole = sessionRoleOverridesCache[x.key] || '';
    const roleTag = customRole ? ` <span class="pill b" style="font-size:11px;padding:1px 6px" title="本会话专属人设">${esc(customRole)}</span>` : '';
    const wakeOv = x.kind === 'group' ? resolveWakeOverrideEntry(x.key) : null;
    const wakeBadgeMap = {
      at_only: '<span class="pill y" style="font-size:11px;padding:1px 6px" title="本群已锁定：仅@唤醒">仅@</span>',
      eco: '<span class="pill" style="font-size:11px;padding:1px 6px" title="本群活跃度：极简省流">省流</span>',
      balanced: '<span class="pill g" style="font-size:11px;padding:1px 6px" title="本群活跃度：日常均衡">均衡</span>',
      lively: '<span class="pill r" style="font-size:11px;padding:1px 6px" title="本群活跃度：活跃群聊">活跃</span>',
    };
    const wakeOvTag = wakeOv?.preset && wakeBadgeMap[wakeOv.preset] ? ` ${wakeBadgeMap[wakeOv.preset]}` : '';
    const countNote = (x.kind === 'group' && x.memberCount > 0)
      ? ` <span class="meta" style="font-size:12px">(${x.memberCount}人)</span>`
      : '';
    const nickNote = (x.kind === 'private' && x.remark && x.nickname && x.remark !== x.nickname)
      ? ` <span class="meta" style="font-size:12px">(${esc(x.nickname)})</span>`
      : '';
    const mainTitle = x.displayName
      ? `<strong>${esc(x.displayName)}</strong>${countNote}${nickNote} ${typeTag}${ownerTag}${roleTag}${wakeOvTag}`
      : `<strong>${esc(x.rawId)}</strong>${countNote} ${typeTag}${ownerTag}${roleTag}${wakeOvTag}`;
    const subParts = [esc(x.key)];
    if (s?.sessionId) subParts.push(`<code>${esc(s.sessionId)}</code>`);
    const subHtml = subParts.join(' · ');
    const compactLabel = x.displayName ? `${x.displayName} (${x.key})` : x.key;

    const wlCell = x.isBili
      ? '<span class="pill b" title="B 站通道独立管理">B站</span>'
      : `<label class="v2-switch" title="${x.whitelisted ? '白名单已开启（点击关闭）' : '未加入白名单（点击开启）'}"><input type="checkbox" role="switch" aria-checked="${x.whitelisted ? 'true' : 'false'}" data-wl-toggle-key="${esc(x.key)}"${x.whitelisted ? ' checked' : ''} aria-label="切换 ${esc(compactLabel)} 白名单"><span></span></label>`;

    let ctxCell = '';
    if (s) {
      const ctx = s.context || {};
      const tok = Number(ctx.lastPromptTokens) || 0;
      const maxTok = Number(cg.maxContextTokens) || 80000;
      const pct = maxTok > 0 ? Math.min(100, Math.round((tok / maxTok) * 100)) : 0;
      const overTok = maxTok > 0 && tok >= maxTok;
      const warnTok = !overTok && maxTok > 0 && tok >= maxTok * 0.75;
      const meterCls = overTok ? ' over' : (warnTok ? ' warn' : '');
      const offNote = !x.whitelisted ? ' <span class="pill" style="font-size:11px;opacity:.8">白名单已关</span>' : '';
      const overBadge = overTok ? ' <span class="pill r" style="font-size:11px;padding:1px 6px">超限</span>' : '';
      const tokLine = `<span>${esc(fmtCtxTokens(tok))} / ${esc(fmtCtxTokens(maxTok))}${overBadge}</span>`
        + `<span class="meta" style="margin-left:6px">第 ${Number(ctx.convTurns) || 0}/${Number(cg.maxTurnsPerConv) || 25} 轮`
        + (ctx.rotationCount ? ` · 换新 ${Number(ctx.rotationCount)} 次` : '') + '</span>' + offNote;
      ctxCell = `<div>${tokLine}</div><div class="sess-meter"><div class="sess-meter-fill${meterCls}" style="width:${pct}%"></div></div>`;
    } else if (x.whitelisted) {
      ctxCell = '<span class="meta">未激活（收到首条消息后建立）</span>';
    } else {
      ctxCell = '<span class="meta">未启用</span>';
    }

    let wakeCell = '';
    if (x.v2State) {
      wakeCell = renderSessionWakeCell(x.v2State);
    } else if (s) {
      wakeCell = '<span class="meta">—</span>';
    } else if (x.whitelisted) {
      wakeCell = '<span class="pill b">待激活</span>';
    } else {
      wakeCell = '<span class="pill" style="opacity:.68">未启用</span>';
    }

    const actionBtns = [];
    if (x.kind === 'private' && x.platform !== 'wechat' && !x.isOwner && /^\d+$/.test(x.rawId)) {
      actionBtns.push(`<button type="button" class="small" data-set-owner="${esc(x.rawId)}" title="设为管理员 QQ 并加入私聊白名单">设为管理员</button>`);
    }
    if (s) {
      actionBtns.push(`<button type="button" class="small" data-compact-key="${esc(x.key)}" data-compact-label="${esc(compactLabel)}" title="归档旧长上下文，保留猫猫记忆、角色卡与近期前情">瘦身</button>`);
    }
    actionBtns.push(`<button type="button" class="small sess-detail-chevron" data-detail-key="${esc(x.key)}" aria-label="打开会话详情" title="查看并配置此会话详情"><span aria-hidden="true">›</span></button>`);

    const rowCls = [
      'sess-row',
      activeSessionDrawerKey === x.key ? 'is-active' : '',
      !x.whitelisted && !s ? 'is-disabled' : '',
    ].filter(Boolean).join(' ');

    html += `<tr class="${rowCls}" data-session-key="${esc(x.key)}">`
      + `<td>${wlCell}</td>`
      + `<td>${mainTitle}<div class="meta" style="font-size:11px">${subHtml}</div></td>`
      + `<td>${ctxCell}</td>`
      + `<td>${wakeCell}</td>`
      + `<td><span class="meta">${esc(fmtRelativeTs(x.lastSpokeAt))}</span></td>`
      + `<td style="white-space:nowrap">${actionBtns.join(' ')}</td>`
      + '</tr>';
  }
  const finalTableHtml = html + '</table>';
  if (__lastUnifiedSessionsHtml !== finalTableHtml) {
    __lastUnifiedSessionsHtml = finalTableHtml;
    box.innerHTML = finalTableHtml;
  }
}

async function refreshSessions() {
  try {
    const [sessRes, wakeRes, roleRes, cfgRes] = await Promise.allSettled([
      api('/api/sessions'),
      api('/api/socialV2/states'),
      api('/api/roles'),
      api('/api/socialV2/config'),
    ]);
    if (roleRes.status === 'fulfilled' && roleRes.value) {
      allRoleNamesCache = Array.isArray(roleRes.value.roles) ? roleRes.value.roles : [];
      globalRoleNameCache = String(roleRes.value.current || '');
      sessionRoleOverridesCache = (roleRes.value.overrides && typeof roleRes.value.overrides === 'object') ? roleRes.value.overrides : {};
    }
    if (cfgRes.status === 'fulfilled' && cfgRes.value?.config?.wake) {
      const w = cfgRes.value.config.wake;
      sessionWakeOverridesCache = (w.sessionWakeOverrides && typeof w.sessionWakeOverrides === 'object') ? w.sessionWakeOverrides : {};
    }
    if (sessRes.status !== 'fulfilled' || !sessRes.value) return;
    const s = sessRes.value;
    if (wakeRes.status === 'fulfilled' && Array.isArray(wakeRes.value?.conversations)) {
      const nextMap = new Map();
      for (const c of wakeRes.value.conversations) {
        if (c?.key) nextMap.set(c.key, c);
      }
      sessionWakeMapCache = nextMap;
    }

    if (typeof applyLiveSessionNames === 'function' && Array.isArray(s?.sessions)) {
      const namePatch = {};
      for (const x of s.sessions) {
        if (x?.key && x?.displayName) namePatch[x.key] = x.displayName;
      }
      applyLiveSessionNames(namePatch);
    }
    sessionListCache = Array.isArray(s.sessions) ? s.sessions : [];
    const cg = s.contextGuard || { maxContextTokens: 80000, maxTurnsPerConv: 25 };
    lastContextGuardCache = cg;
    if (!cgFormInitialized && s.contextGuard) fillContextGuardForm(s.contextGuard);
    else updateContextGuardSummary(cg);

    const metricEl = document.getElementById('metricSessions');
    if (metricEl) metricEl.textContent = sessionListCache.length;
    maybeSwitchSessionsFilterForEmptySetup();
    renderUnifiedSessionsTable();
    if (typeof syncReminderKeyPicker === 'function') syncReminderKeyPicker();
    if (typeof refreshReminders === 'function') void refreshReminders();
  } catch {}
}

document.getElementById('sessionsRefreshBtn')?.addEventListener('click', () => {
  void refreshSessions();
  if (typeof fetchContactsQuietly === 'function') void fetchContactsQuietly({ manual: false });
});

document.getElementById('sessionsCompactAllBtn')?.addEventListener('click', () => {
  document.getElementById('cgCompactAllBtn')?.click();
});

document.getElementById('sessKindTabs')?.addEventListener('click', (ev) => {
  const btn = ev.target.closest('[data-sess-kind]');
  if (!btn) return;
  sessUiKind = btn.dataset.sessKind === 'private' ? 'private' : 'group';
  sessKindUserTouched = true;
  sessAnimateNextRender = true;
  renderUnifiedSessionsTable();
});

document.getElementById('sessFilterTabs')?.addEventListener('click', (ev) => {
  const btn = ev.target.closest('[data-sess-filter]');
  if (!btn) return;
  sessUiFilter = btn.dataset.sessFilter || 'enabled';
  sessFilterUserTouched = true;
  sessAnimateNextRender = true;
  renderUnifiedSessionsTable();
});

document.getElementById('sessSearchInput')?.addEventListener('input', function () {
  sessSearchQuery = this.value || '';
  renderUnifiedSessionsTable();
});

let sessionDrawerHideTimer = 0;
function closeSessionDetailDrawer() {
  activeSessionDrawerKey = '';
  const drawer = document.getElementById('sessionDetailDrawer');
  const backdrop = document.getElementById('sessionDrawerBackdrop');
  backdrop?.classList.remove('is-open');
  if (drawer) {
    clearTimeout(sessionDrawerHideTimer);
    drawer.classList.remove('is-open');
    const root = document.documentElement;
    const variant = root?.dataset?.themeVariant || '';
    const immediate = Boolean(root?.classList?.contains('spring-reduced-motion') || variant === 'google-dark' || variant === 'google-light');
    if (immediate) {
      drawer.hidden = true;
    } else {
      if (typeof window.__lgYieldWebglForTransition === 'function') window.__lgYieldWebglForTransition(265);
      sessionDrawerHideTimer = setTimeout(() => {
        if (!activeSessionDrawerKey) drawer.hidden = true;
      }, 280);
    }
  }
  document.querySelectorAll('#sessionList tr.sess-row').forEach((tr) => tr.classList.remove('is-active'));
}

function syncDrawerWhitelistButton() {
  const btn = document.getElementById('sdToggleWlBtn');
  const key = activeSessionDrawerKey;
  if (!btn || !key) return;
  if (key.startsWith('bili-')) {
    btn.hidden = true;
    return;
  }
  const parsed = parseUnifiedSessionKey(key);
  if (!parsed || parsed.isBili || (parsed.platform !== 'qq' && parsed.platform !== 'wechat') || !/^\d+$/.test(parsed.rawId)) {
    btn.hidden = true;
    return;
  }
  btn.hidden = false;
  const isGroup = parsed.kind === 'group';
  const rawId = parsed.rawId;
  const set = readDraftIdSetSafe(isGroup ? 'obAllowGroups' : 'obAllowPrivate');
  const on = draftSetHasSessionTarget(set, parsed.platform, parsed.kind, rawId);
  btn.textContent = on ? '移出白名单' : '+ 加入白名单';
  btn.classList.toggle('primary', !on);
}

function renderDrawerContextInfo(key) {
  const targetParsed = parseUnifiedSessionKey(key);
  const item = sessionListCache.find((x) => x.key === key)
    || (targetParsed ? sessionListCache.find((x) => parseUnifiedSessionKey(x?.key)?.mapKey === targetParsed.mapKey) : null);
  const detailEl = document.getElementById('sdCtxDetail');
  const meterEl = document.getElementById('sdCtxMeter');
  const rotEl = document.getElementById('sdRotationNote');
  const compactBtn = document.getElementById('sdCompactBtn');
  const resetBtn = document.getElementById('sdResetBtn');

  if (compactBtn) compactBtn.disabled = !item;
  if (resetBtn) resetBtn.disabled = !item;

  if (!item) {
    if (detailEl) detailEl.textContent = '未激活会话（收到首条消息或点击上方「立即唤醒」后建立；下方初始提示词可提前预设）';
    if (meterEl) { meterEl.style.width = '0%'; meterEl.className = 'sess-meter-fill'; }
    if (rotEl) rotEl.textContent = '最近换新原因：尚未建立会话';
    return;
  }

  const ctx = item.context || {};
  const cg = lastContextGuardCache || { maxContextTokens: 80000, maxTurnsPerConv: 25 };
  const tok = Number(ctx.lastPromptTokens) || 0;
  const maxTok = Number(cg.maxContextTokens) || 80000;
  const pct = maxTok > 0 ? Math.min(100, Math.round((tok / maxTok) * 100)) : 0;
  const overTok = maxTok > 0 && tok >= maxTok;
  const warnTok = !overTok && maxTok > 0 && tok >= maxTok * 0.75;

  if (detailEl) {
    detailEl.textContent = `当前 ${fmtCtxTokens(tok)} / 上限 ${fmtCtxTokens(maxTok)}（${pct}%） · 第 ${Number(ctx.convTurns) || 0}/${Number(cg.maxTurnsPerConv) || 25} 轮 · 累计换新 ${Number(ctx.rotationCount) || 0} 次`;
  }
  if (meterEl) {
    meterEl.style.width = `${pct}%`;
    meterEl.className = 'sess-meter-fill' + (overTok ? ' over' : (warnTok ? ' warn' : ''));
  }
  if (rotEl) {
    rotEl.textContent = ctx.lastRotationReason
      ? `最近换新原因：${ctx.lastRotationReason}`
      : '最近换新原因：尚无换新记录';
  }
}

function renderDrawerToolLogs(key, entries) {
  const box = document.getElementById('sdToolLogBody');
  if (!box) return;
  const filtered = (Array.isArray(entries) ? entries : [])
    .filter((e) => String(e?.key || '') === key)
    .slice(0, 40);
  if (!filtered.length) {
    box.innerHTML = '<div class="empty-state is-compact"><div class="empty-state-icon"><svg class="lg-sf-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18v3h3l6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.5-.5-.5-2.5z"/></svg></div><strong>暂无工具调用记录</strong><div class="empty-state-desc">该会话触发 AI 调用工具后将在此展示轨迹。</div></div>';
    return;
  }
  const statusFn = typeof v2ToolLogStatus === 'function'
    ? v2ToolLogStatus
    : (e) => (e.type === 'result' ? (e.ok !== false ? '<span class="pill g">成功</span>' : '<span class="pill r">失败</span>') : '<span class="pill b">调用</span>');
  const cellFn = typeof v2ToolLogCell === 'function'
    ? v2ToolLogCell
    : (val) => `<span class="meta">${esc(String(val ?? '-').slice(0, 80))}</span>`;

  let html = '<table><tr><th>时间</th><th>工具</th><th>状态</th><th>参数 / 报错</th></tr>';
  for (const e of filtered) {
    const time = e.time ? new Date(e.time).toLocaleTimeString('zh-CN', { hour12: false }) : '-';
    const detail = e.type === 'call' ? cellFn(e.args, e.tool) : cellFn(e.error);
    html += `<tr><td>${esc(time)}</td><td><code>${esc(e.tool || '-')}</code></td><td>${statusFn(e)}</td><td>${detail}</td></tr>`;
  }
  box.innerHTML = html + '</table>';
}

function resolveWakeOverrideEntry(key) {
  const k = String(key || '').trim();
  if (!k || !sessionWakeOverridesCache || typeof sessionWakeOverridesCache !== 'object') return null;
  if (sessionWakeOverridesCache[k]) return sessionWakeOverridesCache[k];
  if (!k.includes(':', k.indexOf(':') + 1)) {
    const qqKey = `qq:${k}`;
    if (sessionWakeOverridesCache[qqKey]) return sessionWakeOverridesCache[qqKey];
  }
  return null;
}

function syncDrawerWakePresetSelect(key) {
  const wrap = document.getElementById('sdWakePresetWrap');
  const sel = document.getElementById('sdWakePresetSelect');
  const isGroup = /^(?:(?:qq|wechat):)?group:/i.test(String(key || ''));
  if (wrap) wrap.hidden = !isGroup;
  if (!sel || !isGroup) return;
  const ov = resolveWakeOverrideEntry(key);
  sel.value = ov?.preset || 'inherit';
}

function syncDrawerHintSelects(key) {
  const ov = (sessionHintOverridesCache && typeof sessionHintOverridesCache === 'object' && sessionHintOverridesCache[key]) || {};
  const defs = [
    ['sdParticipationHintSelect', 'participationHintEnabled'],
    ['sdProactiveHintSelect', 'proactiveHintEnabled'],
  ];
  for (const [elId, field] of defs) {
    const sel = document.getElementById(elId);
    if (!sel) continue;
    const globalOn = globalPromptHintsCache[field] !== false;
    const inheritOpt = sel.querySelector('option[value="inherit"]');
    if (inheritOpt) inheritOpt.textContent = `跟随全局（当前：${globalOn ? '开启' : '关闭'}）`;
    if (ov[field] === true) sel.value = 'on';
    else if (ov[field] === false) sel.value = 'off';
    else sel.value = 'inherit';
  }
}

let sessionDrawerLoadSeq = 0;

function setDrawerFormControlsDisabled(disabled) {
  for (const id of ['sdWakePresetSelect', 'sdRoleSelect', 'sdParticipationHintSelect', 'sdProactiveHintSelect', 'sdInitPromptText', 'sdInitPromptSave', 'sdInitPromptClear']) {
    const el = document.getElementById(id);
    if (el) el.disabled = Boolean(disabled);
  }
}

async function loadSessionDrawerData(key) {
  if (activeSessionDrawerKey !== key) return;
  const seq = ++sessionDrawerLoadSeq;
  renderDrawerContextInfo(key);
  syncDrawerWhitelistButton();
  const wakeBox = document.getElementById('sdWakeBody');
  const roleSel = document.getElementById('sdRoleSelect');
  const roleMsg = document.getElementById('sdRoleMsg');
  const wakePresetMsg = document.getElementById('sdWakePresetMsg');
  const hintMsg = document.getElementById('sdHintMsg');
  const promptEl = document.getElementById('sdInitPromptText');
  const promptMsg = document.getElementById('sdInitPromptMsg');
  const logBox = document.getElementById('sdToolLogBody');
  if (wakeBox) wakeBox.textContent = '读取唤醒状态中…';
  if (logBox) logBox.textContent = '读取日志中…';
  if (roleMsg) { roleMsg.textContent = ''; roleMsg.className = 'meta'; }
  if (wakePresetMsg) { wakePresetMsg.textContent = ''; wakePresetMsg.className = 'meta'; }
  if (hintMsg) { hintMsg.textContent = ''; hintMsg.className = 'meta'; }
  if (promptMsg) { promptMsg.textContent = ''; promptMsg.className = 'meta'; }
  setDrawerFormControlsDisabled(true);

  const [stRes, prRes, logRes, roleRes, cfgRes] = await Promise.allSettled([
    api('/api/socialV2/state?key=' + encodeURIComponent(key)),
    api('/api/socialV2/initial-prompt?key=' + encodeURIComponent(key)),
    api('/api/socialV2/tool-log?limit=200'),
    api('/api/roles'),
    api('/api/socialV2/config'),
  ]);
  if (activeSessionDrawerKey !== key || seq !== sessionDrawerLoadSeq) return;
  setDrawerFormControlsDisabled(false);
  if (roleRes.status === 'fulfilled' && roleRes.value) {
    allRoleNamesCache = Array.isArray(roleRes.value.roles) ? roleRes.value.roles : [];
    globalRoleNameCache = String(roleRes.value.current || '');
    sessionRoleOverridesCache = (roleRes.value.overrides && typeof roleRes.value.overrides === 'object') ? roleRes.value.overrides : {};
  }
  if (cfgRes.status === 'fulfilled' && cfgRes.value?.config?.wake) {
    const w = cfgRes.value.config.wake;
    globalPromptHintsCache = {
      participationHintEnabled: w.participationHintEnabled !== false,
      proactiveHintEnabled: w.proactiveHintEnabled !== false,
    };
    sessionHintOverridesCache = (w.sessionHintOverrides && typeof w.sessionHintOverrides === 'object') ? w.sessionHintOverrides : {};
    sessionWakeOverridesCache = (w.sessionWakeOverrides && typeof w.sessionWakeOverrides === 'object') ? w.sessionWakeOverrides : {};
  }
  syncDrawerWakePresetSelect(key);
  syncDrawerHintSelects(key);
  if (roleSel) {
    roleSel.replaceChildren();
    const defOpt = document.createElement('option');
    defOpt.value = '';
    defOpt.textContent = `跟随全局默认${globalRoleNameCache ? ` (${globalRoleNameCache})` : ' (未设)'}`;
    roleSel.appendChild(defOpt);
    for (const rn of allRoleNamesCache) {
      const opt = document.createElement('option');
      opt.value = rn;
      opt.textContent = rn;
      roleSel.appendChild(opt);
    }
    const curOv = sessionRoleOverridesCache[key] || '';
    roleSel.value = (curOv && allRoleNamesCache.includes(curOv)) ? curOv : '';
  }

  if (wakeBox) {
    if (stRes.status === 'fulfilled' && stRes.value?.ok) {
      wakeBox.innerHTML = typeof formatWakeStatus === 'function'
        ? formatWakeStatus(stRes.value)
        : `<pre>${esc(JSON.stringify(stRes.value.wakeConfig || {}, null, 2))}</pre>`;
    } else {
      wakeBox.innerHTML = '<span class="meta">该会话尚无二代唤醒配置记录（收到首条消息或主动唤醒后生成）。</span>';
    }
  }
  if (promptEl) {
    if (prRes.status === 'fulfilled' && prRes.value?.ok) {
      promptEl.value = prRes.value.text || '';
      if (prRes.value.maxChars) promptEl.maxLength = Number(prRes.value.maxChars) || 2000;
    } else {
      promptEl.value = '';
    }
  }
  if (logRes.status === 'fulfilled') {
    renderDrawerToolLogs(key, logRes.value?.entries || []);
  } else if (logBox) {
    logBox.innerHTML = '<span class="meta err">读取工具日志失败</span>';
  }
}

async function openSessionDetailDrawer(key) {
  activeSessionDrawerKey = key;
  const promptEl = document.getElementById('sdInitPromptText');
  if (promptEl) promptEl.value = '';
  setDrawerFormControlsDisabled(true);
  const rows = buildUnifiedTargetRows();
  const row = rows.find((x) => x.key === key);
  const item = row?.session;
  const titleEl = document.getElementById('sdTitle');
  const subEl = document.getElementById('sdSub');
  const msgEl = document.getElementById('sdActionMsg');
  if (titleEl) titleEl.textContent = row?.displayName ? row.displayName : key;
  if (subEl) subEl.textContent = item?.sessionId ? `${key} · ${item.sessionId}` : key;
  if (msgEl) { msgEl.textContent = ''; msgEl.className = 'meta'; }
  syncDrawerWhitelistButton();

  document.querySelectorAll('#sessionList tr.sess-row').forEach((tr) => {
    tr.classList.toggle('is-active', tr.dataset.sessionKey === key);
  });

  const drawer = document.getElementById('sessionDetailDrawer');
  const backdrop = document.getElementById('sessionDrawerBackdrop');
  const drawerBody = drawer?.querySelector?.('.sess-drawer-body') || null;
  if (drawer) {
    clearTimeout(sessionDrawerHideTimer);
    if (typeof window.__lgYieldWebglForTransition === 'function') window.__lgYieldWebglForTransition(265);
    drawer.hidden = false;
    requestAnimationFrame(() => {
      drawer.classList.add('is-open');
      backdrop?.classList.add('is-open');
      if (drawerBody && window.__lgInternalScrollMask?.syncElement) {
        window.__lgInternalScrollMask.syncElement(drawerBody);
      }
    });
  }
  await loadSessionDrawerData(key);
  if (drawerBody && window.__lgInternalScrollMask?.syncElement) {
    window.__lgInternalScrollMask.syncElement(drawerBody);
  }
}

document.getElementById('sdToggleWlBtn')?.addEventListener('click', () => {
  const key = activeSessionDrawerKey;
  if (!key || key.startsWith('bili-')) return;
  toggleKeyInWhitelistDraft(key);
  const msgEl = document.getElementById('sdActionMsg');
  if (msgEl) {
    msgEl.textContent = '已更新白名单状态，请点击页面底部「保存白名单」生效';
    msgEl.className = 'meta';
  }
});

document.getElementById('sdCloseBtn')?.addEventListener('click', closeSessionDetailDrawer);
document.getElementById('sessionDrawerBackdrop')?.addEventListener('click', closeSessionDetailDrawer);
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && activeSessionDrawerKey) closeSessionDetailDrawer();
});

document.getElementById('sdToolLogBody')?.addEventListener('click', (ev) => {
  const cell = ev.target.closest('.tool-log-cell');
  if (!cell) return;
  if (cell.classList.contains('expanded')) {
    cell.classList.remove('expanded');
    cell.textContent = cell.dataset.short || '';
  } else {
    cell.classList.add('expanded');
    cell.textContent = cell.dataset.full || '';
  }
});

document.getElementById('sdToolLogRefresh')?.addEventListener('click', () => {
  if (activeSessionDrawerKey) void loadSessionDrawerData(activeSessionDrawerKey);
});

document.getElementById('sdCompactBtn')?.addEventListener('click', async function () {
  const key = activeSessionDrawerKey;
  if (!key) return;
  this.disabled = true;
  const msgEl = document.getElementById('sdActionMsg');
  try {
    const r = await api('/api/context-guard/compact', 'POST', { key });
    if (r.ok) {
      const item = (r.compacted || [])[0];
      const text = item ? `✅ 已无损瘦身（释放 ${fmtCtxTokens(item.prevTokens)}）` : '✨ 当前已是干净新会话';
      showConsoleToast(text);
      await refreshSessions();
      if (activeSessionDrawerKey === key) {
        if (msgEl) { msgEl.textContent = text; msgEl.className = 'meta ok'; }
        await loadSessionDrawerData(key);
      }
    } else if (activeSessionDrawerKey === key && msgEl) {
      msgEl.textContent = '❌ ' + (r.error || '压缩失败');
      msgEl.className = 'meta err';
    }
  } finally {
    this.disabled = false;
  }
});

document.getElementById('sdWakeBtn')?.addEventListener('click', async function () {
  const key = activeSessionDrawerKey;
  if (!key) return;
  this.disabled = true;
  const msgEl = document.getElementById('sdActionMsg');
  try {
    const r = await api('/api/socialV2/wake', 'POST', { key, reason: 'admin' });
    const text = r.ok ? '✅ 已触发立即唤醒' : ('❌ ' + (r.error || '唤醒失败'));
    if (activeSessionDrawerKey === key && msgEl) { msgEl.textContent = text; msgEl.className = 'meta ' + (r.ok ? 'ok' : 'err'); }
    showConsoleToast(text);
    if (r.ok) {
      await refreshSessions();
      if (activeSessionDrawerKey === key) await loadSessionDrawerData(key);
    }
  } finally {
    this.disabled = false;
  }
});

document.getElementById('sdResetBtn')?.addEventListener('click', async function () {
  const key = activeSessionDrawerKey;
  if (!key) return;
  if (!(await uiConfirm(`确定彻底重置 ${key} 的会话映射？若只想清理膨胀上下文并保留衔接，请点「🧹 压缩上下文」。`))) return;
  this.disabled = true;
  try {
    const r = await api('/api/session/reset', 'POST', { key });
    showConsoleToast(r.ok ? '✅ 已重置会话' : ('❌ ' + (r.error || '重置失败')));
    if (r.ok) {
      closeSessionDetailDrawer();
      await refreshSessions();
    }
  } finally {
    this.disabled = false;
  }
});

document.getElementById('sdRoleSelect')?.addEventListener('change', async function () {
  const key = activeSessionDrawerKey;
  const msgEl = document.getElementById('sdRoleMsg');
  if (!key) return;
  const chosen = String(this.value || '').trim();
  this.disabled = true;
  try {
    const r = await api('/api/roles/session', 'POST', { key, role: chosen });
    if (r?.ok) {
      if (r.overrides && typeof r.overrides === 'object') sessionRoleOverridesCache = r.overrides;
      const tip = r.role ? `✅ 本会话已专属绑定「${r.role}」（下轮生效）` : '✅ 已恢复跟随全局默认角色';
      if (activeSessionDrawerKey === key && msgEl) { msgEl.textContent = tip; msgEl.className = 'meta ok'; }
      showConsoleToast(tip);
      renderUnifiedSessionsTable();
    } else if (activeSessionDrawerKey === key && msgEl) {
      msgEl.textContent = '❌ ' + (r?.error || '设置失败');
      msgEl.className = 'meta err';
    }
  } catch (err) {
    if (activeSessionDrawerKey === key && msgEl) {
      msgEl.textContent = '❌ ' + (err?.message ?? err);
      msgEl.className = 'meta err';
    }
  } finally {
    this.disabled = false;
  }
});

function bindSessionHintSelectChange(elId, fieldKey, labelText) {
  document.getElementById(elId)?.addEventListener('change', async function () {
    const key = activeSessionDrawerKey;
    const msgEl = document.getElementById('sdHintMsg');
    if (!key) return;
    const rawVal = this.value;
    const mapped = rawVal === 'on' ? true : (rawVal === 'off' ? false : null);
    this.disabled = true;
    try {
      const r = await api('/api/socialV2/session-hints', 'POST', { key, [fieldKey]: mapped });
      if (r?.ok) {
        if (r.overrides && typeof r.overrides === 'object') sessionHintOverridesCache = r.overrides;
        if (r.global && typeof r.global === 'object') globalPromptHintsCache = r.global;
        const effText = r.effective?.[fieldKey] !== false ? '开启' : '关闭';
        const tip = rawVal === 'inherit'
          ? `✅ ${labelText}已恢复跟随全局（当前：${effText}）`
          : `✅ 本会话「${labelText}」已设为${effText}（下轮生效）`;
        if (activeSessionDrawerKey === key) {
          syncDrawerHintSelects(key);
          if (msgEl) { msgEl.textContent = tip; msgEl.className = 'meta ok'; }
        }
        showConsoleToast(tip);
      } else if (activeSessionDrawerKey === key && msgEl) {
        msgEl.textContent = '❌ ' + (r?.error || '设置失败');
        msgEl.className = 'meta err';
      }
    } catch (err) {
      if (activeSessionDrawerKey === key && msgEl) {
        msgEl.textContent = '❌ ' + (err?.message ?? err);
        msgEl.className = 'meta err';
      }
    } finally {
      this.disabled = false;
    }
  });
}

bindSessionHintSelectChange('sdParticipationHintSelect', 'participationHintEnabled', '参与度劝退');
bindSessionHintSelectChange('sdProactiveHintSelect', 'proactiveHintEnabled', '积极性潜水引导');

document.getElementById('sdWakePresetSelect')?.addEventListener('change', async function () {
  const key = activeSessionDrawerKey;
  const msgEl = document.getElementById('sdWakePresetMsg');
  if (!key) return;
  const preset = this.value || 'inherit';
  this.disabled = true;
  try {
    const r = await api('/api/socialV2/session-wake', 'POST', { key, preset });
    if (r?.ok) {
      if (r.overrides && typeof r.overrides === 'object') sessionWakeOverridesCache = r.overrides;
      const tip = preset === 'inherit'
        ? '✅ 已恢复本群跟随全局活跃度'
        : `✅ 本群活跃度已设为「${this.options[this.selectedIndex]?.textContent?.split('（')[0] || preset}」并立即生效`;
      if (activeSessionDrawerKey === key && msgEl) {
        msgEl.textContent = tip;
        msgEl.className = 'meta ok';
      }
      showConsoleToast(tip);
      await refreshSessions();
      if (activeSessionDrawerKey === key) void loadSessionDrawerData(key);
    } else if (activeSessionDrawerKey === key && msgEl) {
      msgEl.textContent = '❌ ' + (r?.error || '保存失败');
      msgEl.className = 'meta err';
    }
  } catch (err) {
    if (activeSessionDrawerKey === key && msgEl) {
      msgEl.textContent = '❌ ' + (err?.message ?? err);
      msgEl.className = 'meta err';
    }
  } finally {
    this.disabled = false;
  }
});

document.getElementById('sdInitPromptSave')?.addEventListener('click', async function () {
  const key = activeSessionDrawerKey;
  const promptEl = document.getElementById('sdInitPromptText');
  const msgEl = document.getElementById('sdInitPromptMsg');
  if (!key || !promptEl) return;
  this.disabled = true;
  try {
    const textVal = promptEl.value;
    const r = await api('/api/socialV2/initial-prompt', 'POST', { key, text: textVal });
    if (activeSessionDrawerKey === key && msgEl) {
      msgEl.textContent = r.ok ? (r.deleted ? '✅ 已清空' : `✅ 已保存 (${r.chars} 字)`) : ('❌ ' + (r.error || '保存失败'));
      msgEl.className = 'meta ' + (r.ok ? 'ok' : 'err');
    }
    if (r.ok) showConsoleToast(r.deleted ? '已清空初始提示词' : '✅ 初始提示词已保存');
  } finally {
    this.disabled = false;
  }
});

document.getElementById('sdInitPromptClear')?.addEventListener('click', async function () {
  const key = activeSessionDrawerKey;
  const promptEl = document.getElementById('sdInitPromptText');
  const msgEl = document.getElementById('sdInitPromptMsg');
  if (!key || !promptEl) return;
  if (!(await uiConfirm(`确定清空 ${key} 的初始提示词？`))) return;
  this.disabled = true;
  try {
    const r = await api('/api/socialV2/initial-prompt', 'POST', { key, delete: true });
    if (r.ok) {
      if (activeSessionDrawerKey === key) {
        promptEl.value = '';
        if (msgEl) { msgEl.textContent = '✅ 已清空'; msgEl.className = 'meta ok'; }
      }
      showConsoleToast('已清空初始提示词');
    } else if (activeSessionDrawerKey === key && msgEl) {
      msgEl.textContent = '❌ ' + (r.error || '清空失败');
      msgEl.className = 'meta err';
    }
  } finally {
    this.disabled = false;
  }
});

document.getElementById('roleSet').addEventListener('click', async () => {
  await applyActiveRole(document.getElementById('roleInput').value.trim());
});
document.getElementById('roleClear').addEventListener('click', async () => {
  await applyActiveRole(null);
});

async function saveRoleEditorForm({ applyAfterSave = false, forceOverwrite = false } = {}) {
  const name = document.getElementById('newRoleName').value.trim();
  const content = document.getElementById('newRoleContent').value.trim();
  if (!name) { setRoleMsg('请先填人格名', false); return; }
  const editing = roleEditorState.mode === 'edit';
  const exists = roleCache.some((role) => role.name === name);
  const sameEditedTarget = editing && roleEditorState.name === name;
  if (editing && roleEditorState.name !== name) {
    const renamed = await api('/api/roles/rename', 'POST', { from: roleEditorState.name, to: name });
    if (!renamed.ok) { setRoleMsg('❌ ' + (renamed.error || '重命名失败'), false); return; }
  }
  const endpoint = editing || exists ? '/api/roles/update' : '/api/roles/create';
  const payload = { name, content };
  if (endpoint === '/api/roles/update' && sameEditedTarget && roleEditorState.sha256) {
    payload.expectedSha256 = roleEditorState.sha256;
    if (forceOverwrite) payload.forceOverwrite = true;
  }
  const r = await api(endpoint, 'POST', payload);
  if (!r.ok && r.conflict && r.code === 'ERR_ROLE_SHA256_MISMATCH') {
    const confirmForce = await uiConfirm(
      `检测到人格「${name}」在外部（如 IDE CLI 或其他窗口）已被修改。\n\n`
      + '点击「确定」将先自动备份磁盘上的外部版本到历史快照，再保存当前编辑器内容；\n'
      + '点击「取消」则暂不覆盖（您可另存为副本或重新点击角色卡片载入磁盘最新版）。',
    );
    if (confirmForce) {
      await saveRoleEditorForm({ applyAfterSave, forceOverwrite: true });
    } else {
      setRoleMsg('已取消覆盖：该角色在磁盘上有外部新版本，可另存为副本或重新点击卡片载入最新版', false);
    }
    return;
  }
  if (!r.ok) {
    setRoleMsg('❌ ' + (r.error || '保存失败'), false);
    showConsoleToast('❌ ' + (r.error || '保存失败'));
    return;
  }
  roleEditorState = { mode: 'edit', name, sha256: r.sha256 || '' };
  updateRoleEditorWarnings();
  if ((r.warnings || []).length) {
    const warnEl = document.getElementById('roleEditorWarnings');
    if (warnEl && !warnEl.textContent) warnEl.textContent = '⚠️ ' + r.warnings.join('；');
  }
  if (applyAfterSave) {
    await applyActiveRole(name);
    setRoleMsg(`✅ 已保存并启用「${name}」`, true);
  } else {
    setRoleMsg(`✅ 已保存「${name}」`, true);
    showConsoleToast(`✅ 已保存人格「${name}」`);
    await refreshRoles();
  }
  if (typeof loadRoleSnapshots === 'function') void loadRoleSnapshots(name);
}

document.getElementById('roleCreate').addEventListener('click', () => saveRoleEditorForm({ applyAfterSave: false }));
document.getElementById('roleSaveAndApply').addEventListener('click', () => saveRoleEditorForm({ applyAfterSave: true }));
document.getElementById('roleDuplicate').addEventListener('click', async () => {
  const source = document.getElementById('newRoleName').value.trim();
  const content = document.getElementById('newRoleContent').value.trim();
  const rawTarget = await uiPrompt('把当前内容另存为新的人格，请输入名称：', source ? source + '-副本' : '');
  const target = (rawTarget || '').trim();
  if (!target) return;
  const r = await api('/api/roles/create', 'POST', { name: target, content });
  if (!r.ok) { setRoleMsg('❌ ' + (r.error || '另存失败'), false); return; }
  document.getElementById('newRoleName').value = target;
  roleEditorState = { mode: 'edit', name: target, sha256: r.sha256 || '' };
  renderRoleEditor();
  setRoleMsg(`✅ 已另存为「${target}」`, true);
  showConsoleToast(`✅ 已另存为「${target}」`);
  refreshRoles();
});
document.getElementById('roleDelete').addEventListener('click', async () => {
  const name = document.getElementById('newRoleName').value.trim();
  if (!name) { setRoleMsg('请先选择或填写要删除的人格名', false); return; }
  if (!(await uiConfirm(`确定删除人格「${name}」？该操作不可撤销（roles/${name}.md）。`))) return;
  const r = await api('/api/roles/delete', 'POST', { name });
  if (!r.ok) { setRoleMsg('❌ ' + (r.error || '删除失败'), false); return; }
  resetRoleForm();
  const msg = r.clearedCurrent ? `已删除「${name}」，并停用了该人格` : `已删除「${name}」`;
  setRoleMsg(msg, true);
  showConsoleToast(msg);
  refreshRoles();
  refresh();
});
document.getElementById('roleFormReset').addEventListener('click', () => resetRoleForm());
document.getElementById('newRoleContent').addEventListener('input', updateRoleEditorWarnings);
document.getElementById('newRoleContent').addEventListener('scroll', syncRoleEditorBackdropScroll);

// ── 仿真提示词 ──────────────────────────────────────────────────────────────
document.getElementById('simPromptEdit').addEventListener('click', () => {
  setSimEditing(true);
  setSimMsg('编辑中：改完点「保存沙箱提示词」。保存前会自动备份到 state/preset-backups/。');
});
document.getElementById('simPromptCancel').addEventListener('click', () => {
  document.getElementById('simPromptText').value = simPromptOriginal;
  setSimEditing(false);
  setSimMsg('已放弃修改');
});
document.getElementById('simPromptPreset').addEventListener('change', async () => {
  await refreshSimPrompt();
  if (typeof window.animateSubPanel === 'function') {
    window.animateSubPanel(document.getElementById('simPromptText'));
  }
});
document.getElementById('simPromptSave').addEventListener('click', async () => {
  const content = document.getElementById('simPromptText').value;
  if (!(await uiConfirm('确定保存猫猫沙箱提示词（cat-workspace/AGENTS.md）？保存前会自动备份原文件，下一轮对话即生效。'))) return;
  setSimMsg('保存中…');
  const r = await api('/api/preset/sim-prompt', 'POST', { preset: simPromptPreset, content });
  if (!r.ok) { setSimMsg('❌ ' + (r.error || '保存失败'), false); return; }
  if (r.unchanged) {
    simPromptOriginal = content;
    setSimEditing(false);
    setSimMsg('内容没有变化，未重复写入文件', true);
    return;
  }
  simPromptOriginal = content;
  setSimEditing(false);
  setSimMsg('✅ 已保存猫猫沙箱提示词（下一轮生效）', true);
  showConsoleToast('✅ 沙箱提示词已保存');
  document.getElementById('simPromptWarnings').textContent = (r.warnings || []).length ? '⚠️ ' + r.warnings.join('；') : '';
  document.getElementById('simPromptStatus').textContent = `${r.status?.label || simPromptPreset} · ${content.length} 字符 · 已保存`;
});
document.getElementById('simPromptRestore').addEventListener('click', async () => {
  if (!(await uiConfirm('确定还原到上一次保存前的备份？当前改动会先自动备份。'))) return;
  const r = await api('/api/preset/sim-prompt/restore', 'POST', { preset: simPromptPreset });
  if (!r.ok) { setSimMsg('❌ ' + (r.error || '还原失败'), false); return; }
  setSimMsg(`✅ 已还原（${r.restoredFrom}）`, true);
  showConsoleToast('✅ 已还原上次备份');
  refreshSimPrompt();
});

// ── 人格注入上限 ────────────────────────────────────────────────────────────
document.getElementById('roleInjectMaxSave').addEventListener('click', async () => {
  const msg = document.getElementById('roleInjectMaxMsg');
  const value = Number(document.getElementById('roleInjectMax').value);
  if (!Number.isFinite(value) || value < 1000 || value > 20000) { msg.textContent = '请输入 1000~20000 之间的整数'; msg.className = 'meta err'; return; }
  const r = await api('/api/roles/limit', 'POST', { maxInjectChars: value });
  msg.textContent = r.ok ? `✅ 已设为 ${r.maxInjectChars} 字符，下一条消息生效` : ('❌ ' + (r.error || '保存失败'));
  msg.className = r.ok ? 'meta ok' : 'meta err';
  if (r.ok) {
    roleInjectMax = r.maxInjectChars;
    updateRoleEditorWarnings();
    refreshRoles();
  }
});

// ── 模型与思考强度保存 / 刷新 ───────────────────────────────────────────────
document.getElementById('dshModelRefresh').addEventListener('click', async function () {
  const msg = document.getElementById('dshEffortMsg');
  this.disabled = true;
  msg.textContent = '正在刷新模型列表…';
  msg.className = 'meta';
  try {
    const r = await refreshDshModel(true);
    if (typeof window.staggerRevealCards === 'function') {
      window.staggerRevealCards(
        document.querySelectorAll('#msModelGrid .ms-model-card, #msEffortTrack'),
        { baseDelay: 0, stepMs: 36, maxDelay: 380 }
      );
    }
    if (r && typeof showConsoleToast === 'function') {
      showConsoleToast(`已刷新模型列表（共 ${(r.models || []).length} 个）`);
    }
  } finally {
    this.disabled = false;
  }
});
let __msAutoSaveTimer = 0;
let __msSaveSeq = 0;
async function saveModelAndEffortNow() {
  const modelSel = document.getElementById('dshModelSelect');
  const model = modelSel ? modelSel.value.trim() : '';
  const effort = document.getElementById('dshEffortSelect')?.value || 'medium';
  const msg = document.getElementById('dshEffortMsg');
  const scopeKey = typeof msSelectedScopeKey === 'string' ? msSelectedScopeKey.trim() : '';
  const seq = ++__msSaveSeq;
  if (msg) {
    msg.textContent = '自动保存中…';
    msg.className = 'meta';
  }
  try {
    if (scopeKey && typeof saveSessionModelOverride === 'function') {
      const r = await saveSessionModelOverride(scopeKey, { model, effort });
      if (seq !== __msSaveSeq) return;
      const savedModel = r.model || model || '-';
      const savedEffort = r.reasoningEffort === 'none' ? '不指定（跟随模型）' : (r.reasoningEffort || effort);
      const info = typeof resolveChatTargetMetaInfo === 'function' ? resolveChatTargetMetaInfo(scopeKey) : { displayName: scopeKey };
      if (msg) {
        msg.textContent = `已自动保存 · 「${info.displayName}」${savedModel} (${savedEffort})`;
        msg.className = 'meta ok';
      }
      if (typeof showConsoleToast === 'function') showConsoleToast(`已为 ${info.displayName} 切换为 ${savedModel}`);
      await refreshDshModel(false, { keepMsg: true });
      pulseElementClass(document.getElementById('dshModelText'), 'is-ms-chip-pulse', 600);
      pulseElementClass(document.getElementById('msActiveEffortChip'), 'is-ms-chip-pulse', 600);
      if (typeof renderV2WakeMonitor === 'function') void renderV2WakeMonitor();
      refresh();
      return;
    }

    const payload = { reasoningEffort: effort };
    if (model) payload.model = model;
    const r = await api('/api/engine/model', 'POST', payload);
    if (seq !== __msSaveSeq) return;
    const savedModel = r.model || model || '-';
    const savedEffort = r.reasoningEffort === 'none' ? '不指定（跟随模型）' : (r.reasoningEffort || effort);
    if (r.ok) {
      if (msg) {
        msg.textContent = '已自动保存 · 下一条消息生效';
        msg.className = 'meta ok';
      }
      updateLiveModelChip(savedModel, r.reasoningEffort || effort);
      if (typeof showConsoleToast === 'function') showConsoleToast(`全局模型已自动保存为 ${savedModel}`);
      await refreshDshModel(false, { keepMsg: true });
      pulseElementClass(document.getElementById('dshModelText'), 'is-ms-chip-pulse', 600);
      pulseElementClass(document.getElementById('msActiveEffortChip'), 'is-ms-chip-pulse', 600);
      if (typeof renderV2WakeMonitor === 'function') void renderV2WakeMonitor();
      refresh();
    } else if (msg) {
      msg.textContent = '保存失败：' + (r.error || '未知错误');
      msg.className = 'meta err';
    }
  } catch (error) {
    if (seq === __msSaveSeq && msg) {
      msg.textContent = '保存失败：' + (error?.message ?? error);
      msg.className = 'meta err';
    }
  }
}
window.autoSaveModelSelection = function autoSaveModelSelection({ delayMs = 160 } = {}) {
  if (__msAutoSaveTimer) clearTimeout(__msAutoSaveTimer);
  const msg = document.getElementById('dshEffortMsg');
  if (msg) {
    msg.textContent = '即将自动保存…';
    msg.className = 'meta';
  }
  __msAutoSaveTimer = setTimeout(() => {
    __msAutoSaveTimer = 0;
    void saveModelAndEffortNow();
  }, Math.max(0, Number(delayMs) || 0));
};
const __ovSilentSeg = document.getElementById('ovSilentSeg');
async function setOverviewSilentMode(next) {
  const mode = next === 'silent' ? 'silent' : 'active';
  const toggle = document.getElementById('silentToggle');
  if (toggle) {
    toggle.checked = mode === 'silent';
    toggle.disabled = true;
  }
  if (__ovSilentSeg) {
    __ovSilentSeg.classList.add('is-busy');
    __ovSilentSeg.querySelectorAll('[data-silent-mode]').forEach((btn) => {
      const on = btn.getAttribute('data-silent-mode') === mode;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    __ovSilentSeg.__lgSeg?.sync?.();
  }
  try {
    await api('/api/role-mode', 'POST', { mode });
    await refresh();
  } finally {
    if (toggle) toggle.disabled = false;
    if (__ovSilentSeg) __ovSilentSeg.classList.remove('is-busy');
  }
}
if (__ovSilentSeg) {
  if (typeof window.mountLiquidSegmented === 'function' && !__ovSilentSeg.__lgSeg) {
    window.mountLiquidSegmented(__ovSilentSeg, {
      itemSelector: '[data-silent-mode]',
      activeClass: 'is-active',
      onPick: (btn) => { if (btn && !btn.classList.contains('is-active')) btn.click(); },
    });
  }
  __ovSilentSeg.addEventListener('click', (e) => {
    const btn = e.target?.closest?.('[data-silent-mode]');
    if (!btn || btn.classList.contains('is-active')) return;
    void setOverviewSilentMode(btn.getAttribute('data-silent-mode'));
  });
}
document.getElementById('silentToggle')?.addEventListener('change', function () {
  void setOverviewSilentMode(this.checked ? 'silent' : 'active');
});
document.getElementById('tsSend').addEventListener('click', async () => {
  const r = await api('/api/test-send', 'POST', {
    kind: document.getElementById('tsKind').value,
    id: document.getElementById('tsId').value.trim(),
    message: document.getElementById('tsMsg').value
  });
  document.getElementById('tsMsg2').textContent = r.ok ? ('✅ 已发送 message_id=' + r.message_id) : ('❌ ' + (r.error || '失败'));
  document.getElementById('tsMsg2').className = r.ok ? 'meta ok' : 'meta err';
});
document.getElementById('restartBtn').addEventListener('click', async () => {
  if (!(await uiConfirm('确定重启桥接？'))) return;
  const msgEl = document.getElementById('restartMsg');
  let prevBootId = '';
  try {
    const r = await api('/api/restart?recycle=1', 'POST', {});
    prevBootId = String(r?.previousBootId || '');
    msgEl.textContent = r?.message || '正在重启…';
  } catch {
    msgEl.textContent = '正在重启…';
  }
  await new Promise((resolve) => setTimeout(resolve, 750));
  for (let i = 0; i < 20; i += 1) {
    try {
      const [st, ver] = await Promise.all([
        api('/api/status'),
        prevBootId ? api('/api/system/version').catch(() => null) : Promise.resolve(null),
      ]);
      const rotated = !prevBootId || !ver?.bootId || (ver.bootId !== prevBootId && !ver.restarting);
      if (st && st.mode && rotated) {
        if (window.__CAT_MCP_APP__) {
          msgEl.textContent = '桥接已重启完成';
          if (typeof refresh === 'function') await refresh();
          if (typeof showConsoleToast === 'function') showConsoleToast('桥接后台已重启完成');
          return;
        }
        try {
          window.location.reload();
        } catch {
          if (typeof showUiStaleBanner === 'function') showUiStaleBanner();
        }
        return;
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 750));
  }
});
document.getElementById('clearWsBtn').addEventListener('click', async () => {
  if (!(await uiConfirm('确定清空整个「QQ 聊天」工作区？\n将归档全部 QQ 会话、清除所有上下文映射、清空活动日志。\n此操作不可撤销。'))) return;
  const r = await api('/api/workspace/reset', 'POST', {});
  document.getElementById('clearWsMsg').textContent = r.ok ? (`✅ 已归档 ${r.archivedCount} 个会话，工作区已清空`) : ('❌ ' + (r.error || '失败'));
  document.getElementById('clearWsMsg').className = r.ok ? 'meta ok' : 'meta err';
  refreshSessions(); refresh();
});

// ── 语音库与语音发送（调试面板） ───────────────────────────────────────────
// 试发走 /api/voice/send（操作者通道，凭控制台令牌），与 CLI 同一条路径 ——
// 所以这里能验证「白名单 / 时长体积上限 / 限流 / 文件名审计」是不是真的生效。
let voiceEntries = [];
let voiceLibraryLoaded = false;
// 只在首次进入/手动刷新时拉取：语音库会逐个 ffprobe 探测时长，放进 3 秒轮询会白白压网关。
async function loadVoiceLibrary(force) {
  if (voiceLibraryLoaded && force !== true) return;
  const box = document.getElementById('voiceList');
  const msg = document.getElementById('voiceMsg');
  try {
    const r = await api('/api/voice/list?probe=1');
    voiceEntries = Array.isArray(r.voices) ? r.voices : [];
    voiceLibraryLoaded = true;
    if (!voiceEntries.length) {
      box.innerHTML = '语音库是空的：把音频文件放进 <code>audio/</code> 后点「刷新语音库」。';
      return;
    }
    const limits = r.limits || {};
    box.innerHTML = '共 ' + voiceEntries.length + ' 个（上限：' + (limits.maxSeconds || '?') + ' 秒 / '
      + Math.round((limits.maxBytes || 0) / 1024 / 1024) + ' MiB / ' + (limits.maxPerMinute || '?') + ' 每分钟）：<br>'
      + voiceEntries.map((v, i) => {
        const bad = v.ok === false;
        // v.name / v.error / v.detail 来自语音库的文件名与探测结果，属于**外部数据**：
        // 语音库目录里放一个名为 `x<img src=x onerror=...>.mp3` 的文件即可注入脚本
        // （CSP 允许 unsafe-inline，拦不住内联事件处理器）。所有插值都必须过 esc()。
        return '<label style="display:block;margin:2px 0">'
          + '<input type="radio" name="voicePick" value="' + i + '"' + (i === 0 ? ' checked' : '') + '> '
          + '<code>' + esc(v.name) + '</code> ' + (bad ? '❌ ' + esc(v.error || '不可用') : esc(v.detail || ''))
          + '</label>';
      }).join('');
  } catch (error) {
    box.textContent = '加载失败：' + (error && error.message ? error.message : error);
  }
  if (msg) msg.textContent = '';
}

async function sendVoiceFromConsole() {
  const msg = document.getElementById('voiceMsg');
  const target = document.getElementById('voiceSendTarget').value.trim();
  const dryRun = document.getElementById('voiceSendDryRun').checked;
  const pick = document.querySelector('input[name="voicePick"]:checked');
  if (!target) { msg.textContent = '❌ 请填发送目标（如 group:100005）'; msg.className = 'meta err'; return; }
  if (!pick) { msg.textContent = '❌ 先刷新语音库并选中一个音频'; msg.className = 'meta err'; return; }
  const entry = voiceEntries[Number(pick.value)];
  msg.textContent = '发送中…'; msg.className = 'meta';
  try {
    const r = await api('/api/voice/send', 'POST', { target, file: entry.name, dryRun });
    if (r.dryRun) {
      msg.textContent = '✅ 校验通过（未发送）：' + (r.detail || '');
      msg.className = 'meta ok';
    } else if (r.ok) {
      msg.textContent = '✅ 已发出 messageId=' + (r.messageId ?? '?')
        + (r.detail ? '（' + r.detail + '）' : '')
        + (r.verified ? '，已回读校验为语音段' : '，未能回读校验');
      msg.className = 'meta ok';
    } else {
      msg.textContent = '❌ ' + (r.error || '失败');
      msg.className = 'meta err';
    }
  } catch (error) {
    msg.textContent = '❌ ' + (error && error.message ? error.message : error);
    msg.className = 'meta err';
  }
}

// ── 持久化每日闹钟与定时提醒管理 ─────────────────────────────────────────────
let remindersCache = [];
let remReqSeq = 0;

function syncReminderKeyPicker() {
  const picker = document.getElementById('remKeyPicker');
  const keyInput = document.getElementById('remKeyInput');
  if (!picker) return;
  const rows = typeof buildUnifiedTargetRows === 'function' ? buildUnifiedTargetRows() : [];
  const prev = picker.value;
  picker.replaceChildren();
  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = '-- 快捷选择群聊或好友 --';
  picker.appendChild(placeholder);
  for (const r of rows) {
    if (!r?.key || r.key.startsWith('bili-')) continue;
    const opt = document.createElement('option');
    opt.value = r.key;
    opt.textContent = `${r.displayName ? `${r.displayName} (${r.key})` : r.key}${r.whitelisted ? '' : ' [未入白名单]'}`;
    picker.appendChild(opt);
  }
  if (prev && rows.some((r) => r.key === prev)) picker.value = prev;
  if (keyInput && !keyInput.value.trim()) {
    const firstPriv = rows.find((r) => r.whitelisted && parseUnifiedSessionKey(r.key)?.kind === 'private');
    if (firstPriv) keyInput.value = firstPriv.key;
  }
}

function renderRemindersList() {
  const badge = document.getElementById('v2RemCountBadge');
  if (badge) badge.textContent = remindersCache.length ? `· 共 ${remindersCache.length} 条` : '· 暂无';
  const box = document.getElementById('remListBody');
  if (!box) return;
  if (!remindersCache.length) {
    box.innerHTML = '<div class="meta">当前尚未设置任何持久化闹钟；在 QQ 聊天中直接告诉哈基米“每天 07:30 叫我起床”即可自动写入，也可在下方展开手动补录。</div>';
    return;
  }
  const typeLabels = { daily: '每天', weekdays: '工作日', once: '单次' };
  box.replaceChildren();
  for (const rem of remindersCache) {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;padding:10px 12px;border-radius:10px;border:1px solid var(--border-subtle);background:var(--surface-sunken);margin-bottom:8px';

    const left = document.createElement('div');
    left.style.cssText = 'flex:1;min-width:min(220px,100%)';
    const targetName = typeof getLiveSessionDisplayName === 'function' ? getLiveSessionDisplayName(rem.key) : '';
    const titleLine = document.createElement('div');
    titleLine.style.cssText = 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:4px';
    const schedBadge = rem.scheduleType === 'once' && rem.date
      ? `${typeLabels.once} ${rem.date} ${rem.time}`
      : `${typeLabels[rem.scheduleType] || rem.scheduleType} ${rem.time}`;
    titleLine.innerHTML = `<span class="pill ${rem.enabled ? 'g' : ''}">${rem.enabled ? '✅ 启用中' : '⏸ 已暂停'}</span>`
      + `<b>${esc(schedBadge)}</b>`
      + `<code>${esc(targetName ? `${targetName} (${rem.key})` : rem.key)}</code>`
      + (rem.speakVoice ? '<span class="pill b">🎙️ 语音</span>' : '')
      + `<span class="meta">来源:${rem.createdBy === 'agent' ? '对话创建' : '控制台'} · 已触发 ${Number(rem.triggerCount) || 0} 次</span>`;

    const msgDiv = document.createElement('div');
    msgDiv.textContent = rem.message;
    left.append(titleLine, msgDiv);

    const actions = document.createElement('div');
    actions.className = 'row';
    actions.style.gap = '6px';

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'small';
    toggleBtn.textContent = rem.enabled ? '⏸ 暂停' : '▶ 启用';
    toggleBtn.addEventListener('click', async () => {
      toggleBtn.disabled = true;
      try {
        const r = await api('/api/reminders/toggle', 'POST', { id: rem.id, enabled: !rem.enabled });
        if (r?.ok) {
          remindersCache = Array.isArray(r.reminders) ? r.reminders : remindersCache;
          renderRemindersList();
        }
      } finally {
        toggleBtn.disabled = false;
      }
    });

    const testBtn = document.createElement('button');
    testBtn.type = 'button';
    testBtn.className = 'small';
    testBtn.textContent = '🔔 测试触发';
    testBtn.addEventListener('click', async () => {
      testBtn.disabled = true;
      try {
        const r = await api('/api/reminders/trigger', 'POST', { id: rem.id });
        const okMsg = r?.deliveryState === 'queued_in_bridge'
          ? '⏳ 闹钟已暂存到桥接离线队列（等待引擎就绪）'
          : '✅ 闹钟已由 AI 引擎接单执行（QQ 实际送达以会话消息为准）';
        showConsoleToast(r?.ok ? okMsg : ('❌ ' + (r?.error || r?.reason || '触发失败')));
      } finally {
        testBtn.disabled = false;
      }
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'small is-subtle-danger';
    delBtn.textContent = '删除';
    delBtn.addEventListener('click', async () => {
      delBtn.disabled = true;
      try {
        const r = await api('/api/reminders/delete', 'POST', { id: rem.id });
        if (r?.ok) {
          remindersCache = Array.isArray(r.reminders) ? r.reminders : remindersCache.filter((x) => x.id !== rem.id);
          renderRemindersList();
          showConsoleToast('🗑 已删除该闹钟');
        }
      } finally {
        delBtn.disabled = false;
      }
    });

    actions.append(toggleBtn, testBtn, delBtn);
    row.append(left, actions);
    box.appendChild(row);
  }
}

async function refreshReminders() {
  const box = document.getElementById('remListBody');
  if (!box) return;
  const seq = ++remReqSeq;
  try {
    const r = await api('/api/reminders');
    if (seq !== remReqSeq || !r?.ok) return;
    remindersCache = Array.isArray(r.reminders) ? r.reminders : [];
    renderRemindersList();
  } catch {}
}

document.getElementById('remRefreshBtn')?.addEventListener('click', () => void refreshReminders());
document.getElementById('remKeyPicker')?.addEventListener('change', function () {
  const keyInput = document.getElementById('remKeyInput');
  if (keyInput && this.value) keyInput.value = this.value;
});
document.getElementById('remScheduleType')?.addEventListener('change', function () {
  const dateEl = document.getElementById('remDateInput');
  if (dateEl) dateEl.hidden = this.value !== 'once';
});
document.getElementById('remAddBtn')?.addEventListener('click', async function () {
  const msgEl = document.getElementById('remMsg');
  const key = document.getElementById('remKeyInput')?.value?.trim() || '';
  const scheduleType = document.getElementById('remScheduleType')?.value || 'daily';
  const time = document.getElementById('remTimeInput')?.value || '';
  const date = scheduleType === 'once' ? (document.getElementById('remDateInput')?.value || '') : '';
  const message = document.getElementById('remMessageInput')?.value?.trim() || '';
  const speakVoice = Boolean(document.getElementById('remSpeakVoice')?.checked);
  if (!key || !time || !message) {
    if (msgEl) { msgEl.textContent = '❌ 请填写目标会话、时间与提醒内容'; msgEl.className = 'meta err'; }
    return;
  }
  this.disabled = true;
  try {
    const r = await api('/api/reminders/add', 'POST', { key, scheduleType, time, date, message, speakVoice });
    if (r?.ok) {
      remindersCache = Array.isArray(r.reminders) ? r.reminders : remindersCache;
      renderRemindersList();
      const inp = document.getElementById('remMessageInput');
      if (inp) inp.value = '';
      if (msgEl) { msgEl.textContent = '✅ 已保存持久化闹钟（重启不丢失）'; msgEl.className = 'meta ok'; }
      showConsoleToast('✅ 闹钟已保存');
    } else if (msgEl) {
      msgEl.textContent = '❌ ' + (r?.error || '添加失败');
      msgEl.className = 'meta err';
    }
  } finally {
    this.disabled = false;
  }
});

