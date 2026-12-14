// ── 第二批 UI 控制逻辑：三维权限矩阵 / 沉默轮判官 / SQLite 分层记忆 ────────────
const PERM_UI_ACTIONS = [
  ['sendText', '发送文本消息', false],
  ['atMention', '@ 提及群友', false],
  ['sendSticker', '发送收藏表情', false],
  ['sendImage', '发送 / 生成图片', false],
  ['sendPoke', '发送 QQ 拍一拍', false],
  ['emojiLike', '消息贴表情回应', false],
  ['deleteMsg', '撤回自发消息', false],
  ['sendForward', '打包合并转发', false],
  ['webSearch', '只读联网搜索', false],
  ['sendVoice', '发送 TTS / 语音条', false],
  ['shareMusic', '点歌 / 分享音乐卡片', false],
  ['collectSticker', '偷图收藏群表情', false],
  ['fetchExternalMedia', '抓取外链媒体（防 SSRF）', false],
  ['readBilibili', '解析 B 站视频 / 分镜', false],
  ['trpgRoll', 'TRPG 跑团投骰', false],
  ['manageReminders', '创建 / 管理持久化提醒', false],
  ['atAll', '@ 全体成员', true],
  ['kickMember', '踢出群成员', true],
  ['muteMember', '禁言群成员', true],
  ['setGroupCard', '修改群名片 / 头衔', true],
  ['approveGroupJoin', '自动审批入群请求', true],
  ['approveFriendAdd', '自动审批好友申请', true],
  ['postQzone', '发布 / 互动 QQ 空间说说', true],
];
let botPermCache = null;

/**
 * 判断某项 QQ 动作是否已在「发言模式」中被全局关闭，用于矩阵中提示跨页工具状态。
 */
function isPermActionDisabledInSocialV2(act, v2Cfg) {
  if (!v2Cfg || typeof v2Cfg !== 'object') return false;
  const tools = v2Cfg.tools && typeof v2Cfg.tools === 'object' ? v2Cfg.tools : null;
  switch (act) {
    case 'sendText':
      return Boolean(tools
        && tools.sendMessage === false
        && tools.sendGroup === false
        && tools.sendPrivate === false
        && tools.reply === false
        && tools.sendBurst === false);
    case 'sendSticker':
      return Boolean(((v2Cfg.sticker ?? v2Cfg.stickers)?.enabled === false) || (tools && tools.sendSticker === false));
    case 'sendPoke':
      return Boolean(tools && tools.sendPoke === false);
    case 'emojiLike':
      return Boolean(tools && tools.reactEmoji === false);
    case 'deleteMsg':
      return Boolean(tools && tools.recallMessage === false);
    case 'sendForward':
      return Boolean((v2Cfg.longForward ?? v2Cfg.longReplyForward)?.enabled === false);
    case 'sendVoice':
      return Boolean(tools && tools.sendVoice === false);
    default:
      return false;
  }
}

function renderPermGroupOverrides(groupsObj = {}) {
  const listEl = document.getElementById('permGroupOverridesList');
  if (!listEl) return;
  const entries = Object.entries(groupsObj || {});
  if (!entries.length) {
    listEl.textContent = '当前未设置单群独立覆写（所有白名单群均遵循上方全局 22 项细粒度权限表）。';
    return;
  }
  listEl.innerHTML = '已配置单群覆写：'
    + entries.map(([gid, map]) => {
      const summary = Object.entries(map || {})
        .map(([k, v]) => `${k}=${v ? '开' : '关'}`)
        .join(', ');
      return `<span class="pill" style="margin:2px 4px">群 ${esc(gid)}（${esc(summary)}）<button type="button" class="text-button" data-perm-rm-group="${esc(gid)}" style="margin-left:4px;padding:0">×</button></span>`;
    }).join('');
  listEl.querySelectorAll('[data-perm-rm-group]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const rmGid = btn.dataset.permRmGroup;
      const nextGroups = { ...(botPermCache?.groups || {}) };
      delete nextGroups[rmGid];
      const r = await api('/api/permissions', 'POST', { replaceGroups: true, groups: nextGroups });
      if (r?.ok) {
        showConsoleToast(`已移除群 ${rmGid} 的独立权限覆写`);
        void loadBotPermissions();
      }
    });
  });
}

async function loadBotPermissions() {
  const box = document.getElementById('permMatrixTable');
  if (!box) return;
  try {
    const [r, v2Res] = await Promise.all([
      api('/api/permissions'),
      api('/api/socialV2/config').catch(() => null),
    ]);
    if (!r || !r.ok || !r.config) return;
    botPermCache = r.config;
    const lim = r.config.limits || {};
    document.getElementById('permLimitImages').value = lim.maxImagesPerTurn ?? 2;
    document.getElementById('permLimitAts').value = lim.maxAtsPerMessage ?? 3;
    document.getElementById('permLimitPokeSec').value = lim.pokeCooldownSec ?? 60;

    const v2Cfg = v2Res && v2Res.config ? v2Res.config : null;
    const g = r.config.global || {};
    const autoCfg = r.config.roles?.autonomous || {};
    const ownerCfg = r.config.roles?.owner || {};
    const memberCfg = r.config.roles?.member || {};
    const rowsHtml = PERM_UI_ACTIONS.map(([act, label, isHighRisk]) => {
      const defaultBool = !isHighRisk;
      const gVal = typeof g[act] === 'boolean' ? g[act] : defaultBool;
      const autoVal = typeof autoCfg[act] === 'boolean' ? autoCfg[act] : gVal;
      const allowed = isHighRisk ? (gVal === true && autoVal === true) : (gVal !== false && autoVal !== false);
      const checked = allowed ? 'checked' : '';
      const toolOff = isPermActionDisabledInSocialV2(act, v2Cfg);
      const riskBadge = isHighRisk
        ? ' <span class="pill r" style="margin-left:6px;font-size:11px">高危默认关</span>'
        : '';
      const badgeHtml = toolOff
        ? ' <span class="pill" style="margin-left:6px;opacity:.78;font-size:11px;font-weight:500" title="已在「发言模式 → 功能与工具开关」中关闭">工具已关闭</span>'
        : '';
      const roleInfo = isHighRisk
        ? `<span class="meta">主人:${ownerCfg[act] === true ? '放行' : '锁死'} · 群友:${memberCfg[act] === true ? '放行' : '锁死'}</span>`
        : `<span class="meta">常规交互动作</span>`;
      return `<tr${toolOff ? ' style="opacity:.72"' : ''}>`
        + `<td><b>${esc(label)}</b> <code style="font-size:11px">${esc(act)}</code>${riskBadge}${badgeHtml}</td>`
        + `<td>${roleInfo}</td>`
        + `<td><label><input type="checkbox" data-perm-global="${esc(act)}" data-perm-risk="${isHighRisk ? '1' : '0'}" ${checked}> ${isHighRisk ? '允许执行（谨慎）' : '网关放行'}</label></td>`
        + `</tr>`;
    }).join('');
    box.innerHTML = `<table class="table"><thead><tr><th>动作项（共 ${PERM_UI_ACTIONS.length} 项细粒度开关）</th><th>分级策略</th><th>网关总闸（热生效）</th></tr></thead><tbody>${rowsHtml}</tbody></table>`;
    renderPermGroupOverrides(r.config.groups || {});
  } catch {}
}

document.getElementById('permSaveBtn')?.addEventListener('click', async () => {
  const msgEl = document.getElementById('permSaveMsg');
  const globalPatch = {};
  const autoPatch = {};
  const ownerPatch = {};
  const memberPatch = {};
  document.querySelectorAll('[data-perm-global]').forEach((el) => {
    const act = el.dataset.permGlobal;
    const isRisk = el.dataset.permRisk === '1';
    globalPatch[act] = el.checked;
    autoPatch[act] = el.checked;
    if (isRisk) {
      ownerPatch[act] = el.checked;
      memberPatch[act] = false; // 高危动作对普通群友触发恒保持锁死防注入越权
    }
  });
  const gid = document.getElementById('permGroupOverrideId')?.value?.replace(/\D/g, '') || '';
  const groupsPatch = {};
  if (gid) {
    groupsPatch[gid] = {
      sendImage: document.getElementById('permGroupSendImage')?.checked !== false,
      sendPoke: document.getElementById('permGroupSendPoke')?.checked !== false,
      atAll: document.getElementById('permGroupAtAll')?.checked === true,
      muteMember: document.getElementById('permGroupMuteMember')?.checked === true,
      kickMember: document.getElementById('permGroupKickMember')?.checked === true,
    };
  }
  const r = await api('/api/permissions', 'POST', {
    global: globalPatch,
    roles: { owner: ownerPatch, member: memberPatch, autonomous: autoPatch },
    groups: groupsPatch,
    limits: {
      maxImagesPerTurn: Math.max(0, Number(document.getElementById('permLimitImages')?.value) || 0),
      maxAtsPerMessage: Math.max(0, Number(document.getElementById('permLimitAts')?.value) || 0),
      pokeCooldownSec: Math.max(0, Number(document.getElementById('permLimitPokeSec')?.value) || 0),
    },
  });
  if (r && r.ok) {
    if (msgEl) { msgEl.textContent = gid ? `✅ 已保存 22 项权限表并覆写群 ${gid}` : '✅ 22 项三维权限矩阵已保存生效'; msgEl.className = 'meta ok'; }
    showConsoleToast('✅ 22 项细粒度动作权限表已保存');
    void loadBotPermissions();
  } else if (msgEl) {
    msgEl.textContent = '❌ ' + (r?.error || '保存失败'); msgEl.className = 'meta err';
  }
});

function resolveAffectionStageUi(rawScore) {
  const s = Math.min(100, Math.max(-20, Math.round((Number(rawScore) || 0) * 10) / 10));
  if (s < 0) return AFF_UI_STAGES[0];
  if (s < 20) return AFF_UI_STAGES[1];
  if (s < 40) return AFF_UI_STAGES[2];
  if (s < 60) return AFF_UI_STAGES[3];
  if (s < 80) return AFF_UI_STAGES[4];
  return AFF_UI_STAGES[5];
}

function computeAffBarPctUi(rawScore) {
  const s = Math.min(100, Math.max(-20, Number(rawScore) || 0));
  return Math.min(100, Math.max(0, Math.round(((s + 20) / 120) * 1000) / 10));
}

function renderAffectionBadgeHtml(rawScore, locked = false, showScore = true) {
  const s = Math.min(100, Math.max(-20, Math.round((Number(rawScore) || 0) * 10) / 10));
  const st = resolveAffectionStageUi(s);
  const lockStr = locked ? ' 🔒' : '';
  const scoreStr = showScore ? ` ${s}` : '';
  return `<span style="display:inline-flex;align-items:center;gap:3px;padding:1px 8px;border-radius:999px;font-size:11.5px;font-weight:600;white-space:nowrap;flex-shrink:0;line-height:1.35;background:${st.color}20;color:${st.color};border:1px solid ${st.color}48">${st.icon} ${esc(st.label)}${esc(scoreStr)}${lockStr}</span>`;
}

const memUiState = {
  topTab: 'starmap',
  filter: 'all',
  search: '',
  groupId: '',
  sort: 'affinity',
  selectedKey: '',
  innerTab: 'profile',
  tracesSubTab: 'recall',
  previewMode: 'both',
  factsQuery: '',
  factsCat: '',
  selectedGroupScope: 'global',
  eventsGroup: '',
  affStageFilter: '',
  affLockedOnly: false,
  affGroupId: '',
  affSearch: '',
  affData: null,
  draftTags: [],
  draftAliases: [],
  draftJokes: [],
  draftArchivedJokes: [],
  memberDetail: null,
  groupDetail: null,
  conflicts: [],
  overview: null,
  animateNextDetail: false,
  animateSubOnly: false,
  animateNextGroup: false,
  detailReqSeq: 0,
  groupReqSeq: 0,
};

function animateMemPane(paneEl, subOnly = false) {
  if (!paneEl || typeof staggerRevealCards !== 'function') return;
  const subCards = Array.from(paneEl.querySelectorAll('.mem-sub-section, .mem-glass-card'));
  const targets = subOnly ? subCards : [paneEl, ...subCards];
  staggerRevealCards(targets, { baseDelay: 0, stepMs: 50, maxDelay: 250, sortVisual: false });
}

const memAvatarDataUriCache = new Map();

function loadAvatarViaMcpProxy(img, uid) {
  if (!uid || !img || !img.isConnected) return;
  const cached = memAvatarDataUriCache.get(uid);
  if (cached) {
    if (cached === 'ERR') {
      img.style.display = 'none';
      if (img.nextElementSibling) img.nextElementSibling.style.display = '';
    } else {
      img.src = cached;
      img.style.display = 'block';
      if (img.nextElementSibling) img.nextElementSibling.style.display = 'none';
    }
    return;
  }
  api(`/api/memory-v2/avatar?uid=${encodeURIComponent(uid)}&format=json`)
    .then((r) => {
      if (r?.ok && r.dataUri) {
        memAvatarDataUriCache.set(uid, r.dataUri);
        if (img.isConnected) {
          img.src = r.dataUri;
          img.style.display = 'block';
          if (img.nextElementSibling) img.nextElementSibling.style.display = 'none';
        }
      } else {
        memAvatarDataUriCache.set(uid, 'ERR');
        if (img.isConnected) {
          img.style.display = 'none';
          if (img.nextElementSibling) img.nextElementSibling.style.display = '';
        }
      }
    })
    .catch(() => {
      memAvatarDataUriCache.set(uid, 'ERR');
      if (img.isConnected) {
        img.style.display = 'none';
        if (img.nextElementSibling) img.nextElementSibling.style.display = '';
      }
    });
}

function bindAvatarFallbacks(root) {
  if (!root) return;
  const isMcp = Boolean(window.__CAT_SIDECAR__?.mcpApp);
  root.querySelectorAll('img[data-avatar-fb]').forEach((img) => {
    const uid = String(img.dataset.avatarUid || '').trim();
    if (isMcp && uid) {
      loadAvatarViaMcpProxy(img, uid);
      return;
    }
    img.addEventListener('error', () => {
      if (uid && !img.dataset.mcpTried) {
        img.dataset.mcpTried = '1';
        loadAvatarViaMcpProxy(img, uid);
        return;
      }
      img.style.display = 'none';
      if (img.nextElementSibling) img.nextElementSibling.style.display = '';
    });
  });
}

function renderMemAvatarHtml(uid, nickname, large = false) {
  const initial = String(nickname || uid || '?').trim().slice(0, 1).toUpperCase() || '?';
  const rawUid = String(uid || '').trim();
  const cls = large ? 'mem-avatar-wrap is-lg' : 'mem-avatar-wrap';
  if (/^\d{5,12}$/.test(rawUid)) {
    const cached = memAvatarDataUriCache.get(rawUid);
    if (cached && cached !== 'ERR') {
      return `<div class="${cls}"><img class="mem-avatar-img" src="${cached}" alt="" data-avatar-fb data-avatar-uid="${esc(rawUid)}"><span style="display:none">${esc(initial)}</span></div>`;
    }
    if (window.__CAT_SIDECAR__?.mcpApp) {
      return `<div class="${cls}"><img class="mem-avatar-img" src="" alt="" data-avatar-fb data-avatar-uid="${esc(rawUid)}" style="display:none"><span>${esc(initial)}</span></div>`;
    }
    const src = `/api/memory-v2/avatar?uid=${encodeURIComponent(rawUid)}`;
    return `<div class="${cls}"><img class="mem-avatar-img" src="${src}" alt="" data-avatar-fb data-avatar-uid="${esc(rawUid)}"><span style="display:none">${esc(initial)}</span></div>`;
  }
  return `<div class="${cls}"><span>${esc(initial)}</span></div>`;
}

function cleanDisplayName(s) {
  return String(s || '')
    .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\uFFFD]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanRealNick(s) {
  const c = cleanDisplayName(s);
  return c === '私聊' ? '' : c;
}

function memDisplayTitle(p) {
  return cleanDisplayName(p?.remark) || cleanRealNick(p?.nickname) || cleanRealNick(p?.qqNickname) || String(p?.userId || '').trim();
}

function memScopeKey(p) {
  const gid = String(p?.groupId || '');
  if (gid === 'wechat:private') return `wechat:private:${p.userId}`;
  if (gid === 'private') return `private:${p.userId}`;
  if (gid.toLowerCase().startsWith('wechat:')) return `wechat:group:${gid.slice('wechat:'.length)}`;
  return `group:${gid}`;
}

function memScopeLabel(p) {
  if (p?._mergedScopeLabel) return p._mergedScopeLabel;
  if (p?.groupId === 'wechat:private') return '微信私聊';
  if (p?.groupId === 'private') return '私聊好友';
  return p?.groupName ? `${p.groupName} (${p.groupId})` : `群 ${p?.groupId || ''}`;
}

function formatMemTime(ms) {
  const n = Number(ms) || 0;
  if (!n) return '未知';
  try {
    return new Date(n).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  } catch {
    return '未知';
  }
}

function profileKey(p) {
  return `${String(p?.groupId || '')}:${String(p?.userId || '')}`;
}

function mergeProfilesByUser(rows) {
  const groupsMap = new Map();
  for (const p of rows) {
    const rawUid = String(p?.userId || '').trim();
    const isWc = String(p?.groupId || '').toLowerCase().startsWith('wechat:');
    const lnk = p?.linkedIdentity;
    const uidKey = lnk
      ? `link:${lnk.qq}:${lnk.wechat}`
      : (rawUid ? `${isWc ? 'wc' : 'qq'}:${rawUid}` : profileKey(p));
    if (!groupsMap.has(uidKey)) groupsMap.set(uidKey, []);
    groupsMap.get(uidKey).push(p);
  }
  const merged = [];
  for (const arr of groupsMap.values()) {
    if (arr.length === 1) {
      merged.push(arr[0]);
      continue;
    }
    const isPrivGid = (gid) => gid === 'private' || gid === 'wechat:private';
    // 选择主记录：优先非私聊且有摘要的群档案，其次活跃度最高的群档案，避免点开详情时与列表摘要不一致或跨群混合污染
    const primary = [...arr].sort((a, b) => {
      const aPriv = isPrivGid(a.groupId) ? 1 : 0;
      const bPriv = isPrivGid(b.groupId) ? 1 : 0;
      if (aPriv !== bPriv) return aPriv - bPriv;
      const aHasSum = String(a.summary || '').trim() ? 1 : 0;
      const bHasSum = String(b.summary || '').trim() ? 1 : 0;
      if (aHasSum !== bHasSum) return bHasSum - aHasSum;
      return (Number(b.msgCount) || 0) - (Number(a.msgCount) || 0);
    })[0];
    const privItem = arr.find((x) => isPrivGid(x.groupId)) || null;
    const hasPriv = Boolean(privItem);
    const groupRows = arr.filter((x) => x.groupId && !isPrivGid(x.groupId));
    const hasDualPlatform = arr.some((x) => String(x.groupId || '').toLowerCase().startsWith('wechat:'))
      && arr.some((x) => !String(x.groupId || '').toLowerCase().startsWith('wechat:'));
    const dualPrefix = hasDualPlatform ? 'QQ+微信互通 · ' : '';
    let scopeSummary = '';
    if (hasPriv && groupRows.length > 0) {
      scopeSummary = dualPrefix + (groupRows.length === 1
        ? `私聊 + ${groupRows[0].groupName || ('群 ' + groupRows[0].groupId)}`
        : `私聊 + ${groupRows.length} 个群`);
    } else if (groupRows.length > 1) {
      scopeSummary = dualPrefix + `${groupRows[0].groupName || ('群 ' + groupRows[0].groupId)} 等 ${groupRows.length} 个群`;
    } else if (hasDualPlatform) {
      scopeSummary = 'QQ + 微信双端互通';
    }
    const pickFirst = (fn) => {
      for (const x of arr) {
        const v = fn(x);
        if (v) return v;
      }
      return '';
    };
    merged.push({
      ...primary,
      nickname: cleanRealNick(primary.nickname) || pickFirst((x) => cleanRealNick(x.nickname)) || pickFirst((x) => cleanRealNick(x.qqNickname)) || primary.userId,
      qqNickname: pickFirst((x) => cleanRealNick(x.qqNickname)) || primary.qqNickname || '',
      remark: pickFirst((x) => cleanDisplayName(x.remark)) || '',
      // 严格保持 primary 单一作用域自身的公开摘要/关系/标签/梗与好感，绝不把私聊梗或其他群标签混入主群对象导致保存污染
      summary: String(primary.summary || '').trim(),
      relation: String(primary.relation || '').trim(),
      tags: Array.isArray(primary.tags) ? [...primary.tags] : [],
      aliases: Array.isArray(primary.aliases) ? [...primary.aliases] : [],
      jokes: Array.isArray(primary.jokes) ? [...primary.jokes] : [],
      archivedJokes: Array.isArray(primary.archivedJokes) ? [...primary.archivedJokes] : [],
      dmNickname: cleanRealNick(privItem?.dmNickname) || pickFirst((x) => cleanRealNick(x.dmNickname)),
      dmRelation: String(privItem?.dmRelation || '').trim() || pickFirst((x) => String(x.dmRelation || '').trim()),
      dmSummary: String(privItem?.dmSummary || '').trim() || pickFirst((x) => String(x.dmSummary || '').trim()),
      isFriend: arr.some((x) => x.isFriend),
      hasDm: arr.some((x) => x.hasDm),
      factCount: arr.reduce((mx, x) => Math.max(mx, Number(x.factCount) || 0), 0),
      msgCount: arr.reduce((sum, x) => sum + (Number(x.msgCount) || 0), 0),
      interactionCount: arr.reduce((sum, x) => sum + (Number(x.interactionCount) || 0), 0),
      affinity: Number(primary.affinity) || 0,
      affinityLocked: Boolean(primary.affinityLocked),
      lastSeenAt: arr.reduce((mx, x) => Math.max(mx, Number(x.lastSeenAt) || 0), 0),
      updatedAt: arr.reduce((mx, x) => Math.max(mx, Number(x.updatedAt) || 0), 0),
      _mergedScopeLabel: scopeSummary,
      _scopes: arr.map((x) => ({ groupId: x.groupId, groupName: x.groupName || '' })),
    });
  }
  return merged;
}

function getFilteredMemProfiles() {
  const rawProfs = Array.isArray(memUiState.overview?.profiles) ? [...memUiState.overview.profiles] : [];
  const baseList = memUiState.groupId ? rawProfs : mergeProfilesByUser(rawProfs);
  const q = memUiState.search.trim().toLowerCase();
  const filtered = baseList.filter((p) => {
    if (memUiState.groupId && String(p.groupId) !== memUiState.groupId) return false;
    if (memUiState.filter === 'friends' && !(p.isFriend || p.groupId === 'private')) return false;
    if (memUiState.filter === 'summary' && !String(p.summary || '').trim()) return false;
    if (memUiState.filter === 'dm' && !p.hasDm) return false;
    if (memUiState.filter === 'tags' && !(Array.isArray(p.tags) && p.tags.length > 0)) return false;
    if (q) {
      const hay = `${p.remark || ''} ${p.nickname || ''} ${p.qqNickname || ''} ${p.userId || ''} ${p.groupId || ''} ${p.groupName || ''} ${p._mergedScopeLabel || ''} ${p.summary || ''} ${(p.tags || []).join(' ')} ${(p.aliases || []).join(' ')}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  filtered.sort((a, b) => {
    if (memUiState.sort === 'recent') return (Number(b.lastSeenAt) || 0) - (Number(a.lastSeenAt) || 0);
    if (memUiState.sort === 'messages') return (Number(b.msgCount) || 0) - (Number(a.msgCount) || 0);
    return (Number(b.affinity) || 0) - (Number(a.affinity) || 0) || (Number(b.msgCount) || 0) - (Number(a.msgCount) || 0);
  });
  return filtered;
}

var __memTabFetchAt = {};
var __memTabHydrateTimer = 0;
var __memSearchDebounceTimer = 0;
var __affSearchDebounceTimer = 0;

function runMemTopTabLoader(tab) {
  __memTabFetchAt[tab] = Date.now();
  if (tab === 'affection') void loadMemAffectionTab();
  else if (tab === 'groups') void loadMemGroupTab();
  else if (tab === 'conflicts') void loadMemConflictsTab();
  else if (tab === 'events') void loadRawEventsTimeline();
  else if (tab === 'recalls') void loadMemRecallsTab();
  else if (tab === 'starmap') void loadMemStarmapTab();
  else if (tab === 'v20' && typeof loadMemV20Tab === 'function') void loadMemV20Tab();
  else if (tab === 'wiki') void loadMemWikiTab();
  else if (tab === 'dlq') void loadMemDlqTab();
}

// ── 长期记忆 Dock：主栏保留 5 个高频视图，排障与透视类工具收进「更多」液态玻璃弹出菜单 ──
var MEM_MORE_TABS = new Set(['conflicts', 'recalls', 'wiki', 'events', 'dlq']);

/** 根据当前视图同步「更多」按钮的选中态与标签文案 */
function syncMemMoreTabState(tab) {
  const moreBtn = document.getElementById('memTabMore');
  const label = document.getElementById('memTabMoreLabel');
  if (!moreBtn) return;
  const inMore = MEM_MORE_TABS.has(tab);
  moreBtn.classList.toggle('is-active', inMore);
  moreBtn.setAttribute('aria-selected', inMore ? 'true' : 'false');
  if (label) {
    const item = inMore ? document.querySelector(`#memMoreMenu [data-mem-top="${tab}"], [data-mem-top="${tab}"].mem-more-item`) : null;
    const text = item ? Array.from(item.childNodes || []).filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim() : '';
    label.textContent = text || '更多';
  }
}

/** 「更多」按钮角标：冲突或死信积压时亮起琥珀小圆点 */
function syncMemMoreBadge() {
  const dot = document.getElementById('memTabMoreDot');
  if (!dot) return;
  const num = (id) => Number(String(document.getElementById(id)?.textContent || '0').replace(/[^\d]/g, '')) || 0;
  dot.hidden = !(num('memTabConflictsCnt') > 0 || num('memTabDlqCnt') > 0);
}

/** 展开 / 收起「更多」弹出菜单，锚定在按钮正上方（Dock 在底部）或正下方 */
function toggleMemMoreMenu(force) {
  const menu = document.getElementById('memMoreMenu');
  const moreBtn = document.getElementById('memTabMore');
  if (!menu || !moreBtn) return;
  const open = typeof force === 'boolean' ? force : menu.hidden;
  if (!open) {
    if (menu.hidden) return;
    menu.classList.remove('is-open');
    moreBtn.setAttribute('aria-expanded', 'false');
    menu.hidden = true;
    return;
  }
  if (menu.parentElement !== document.body) document.body.appendChild(menu);
  syncMemMoreBadge();
  menu.hidden = false;
  const r = moreBtn.getBoundingClientRect();
  const mw = menu.offsetWidth || 220;
  const mh = menu.offsetHeight || 240;
  const vw = window.innerWidth || document.documentElement.clientWidth;
  const vh = window.innerHeight || document.documentElement.clientHeight;
  const left = Math.max(8, Math.min(vw - mw - 8, r.left + r.width / 2 - mw / 2));
  const placeAbove = r.top - mh - 12 > 8 && r.top > vh / 2;
  const top = placeAbove ? r.top - mh - 12 : Math.min(vh - mh - 8, r.bottom + 10);
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
  menu.dataset.side = placeAbove ? 'above' : 'below';
  menu.style.setProperty('--mem-more-origin-x', `${Math.round(r.left + r.width / 2 - left)}px`);
  moreBtn.setAttribute('aria-expanded', 'true');
  requestAnimationFrame(() => menu.classList.add('is-open'));
  const active = menu.querySelector('.mem-more-item.is-active') || menu.querySelector('.mem-more-item');
  active?.focus?.({ preventScroll: true });
}
window.toggleMemMoreMenu = toggleMemMoreMenu;

(function initMemMoreMenu() {
  const moreBtn = document.getElementById('memTabMore');
  const menu = document.getElementById('memMoreMenu');
  if (!moreBtn || !menu) return;
  moreBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    toggleMemMoreMenu();
  });
  document.addEventListener('pointerdown', (ev) => {
    if (menu.hidden) return;
    if (menu.contains(ev.target) || moreBtn.contains(ev.target)) return;
    toggleMemMoreMenu(false);
  }, true);
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && !menu.hidden) {
      toggleMemMoreMenu(false);
      moreBtn.focus?.();
    }
  });
  window.addEventListener('resize', () => toggleMemMoreMenu(false));
  document.addEventListener('scroll', (ev) => {
    if (menu.hidden || menu.contains(ev.target)) return;
    toggleMemMoreMenu(false);
  }, { passive: true, capture: true });
  menu.addEventListener('keydown', (ev) => {
    if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp') return;
    const list = Array.from(menu.querySelectorAll('.mem-more-item'));
    const idx = list.indexOf(document.activeElement);
    const next = list[(idx + (ev.key === 'ArrowDown' ? 1 : list.length - 1)) % list.length];
    ev.preventDefault();
    next?.focus?.();
  });
  if (typeof MutationObserver === 'function') {
    new MutationObserver(syncMemMoreBadge).observe(menu, { subtree: true, childList: true, characterData: true });
  }
  syncMemMoreBadge();
  syncMemMoreTabState(memUiState.topTab || 'starmap');
})();

function setMemTopTab(tab, { animate = true, forceRefresh = false } = {}) {
  const prevTab = memUiState.topTab || 'starmap';
  memUiState.topTab = tab;
  document.querySelectorAll('[data-mem-top]').forEach((btn) => {
    const active = btn.dataset.memTop === tab;
    btn.classList.toggle('is-active', active);
    if (btn.classList.contains('mem-more-item')) btn.setAttribute('aria-checked', active ? 'true' : 'false');
    else btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  syncMemMoreTabState(tab);
  toggleMemMoreMenu(false);
  document.getElementById('memMainTabs')?.__lgSeg?.sync();
  const panes = {
    starmap: 'memPaneStarmap',
    users: 'memPaneUsers',
    affection: 'memPaneAffection',
    groups: 'memPaneGroups',
    conflicts: 'memPaneConflicts',
    events: 'memPaneEvents',
    v20: 'memPaneV20',
    recalls: 'memPaneRecalls',
    wiki: 'memPaneWiki',
    dlq: 'memPaneDlq',
  };
  const tabKeys = Object.keys(panes);
  const motion = typeof window.resolveTabDirection === 'function'
    ? window.resolveTabDirection(tabKeys, prevTab, tab)
    : { dir: 1, span: 1, changed: prevTab !== tab };
  const prevEls = Object.values(panes)
    .map((id) => document.getElementById(id))
    .filter((el) => el && !el.hidden);
  let activePaneEl = null;
  const applyDom = () => {
    for (const [k, id] of Object.entries(panes)) {
      const el = document.getElementById(id);
      if (!el) continue;
      el.hidden = k !== tab;
      if (k === tab) activePaneEl = el;
    }
  };
  const onMemPage = typeof currentConsolePage === 'string' && currentConsolePage === 'memory';
  const hostSec = document.getElementById('section-sqlite-memory');
  const didAnimate = Boolean(animate && onMemPage && motion.changed && hostSec && !hostSec.hidden && typeof window.transitionSubTabPanels === 'function');
  if (didAnimate) {
    window.transitionSubTabPanels({
      prevEls,
      nextEls: () => [activePaneEl].filter(Boolean),
      dir: motion.dir,
      span: motion.span,
      hostCard: null,
      animate: true,
      applyVisibility: applyDom,
    });
  } else {
    applyDom();
  }
  if (tab !== 'starmap' && typeof pauseMemStarmapLoop === 'function') pauseMemStarmapLoop();
  if (__memTabHydrateTimer) {
    clearTimeout(__memTabHydrateTimer);
    __memTabHydrateTimer = 0;
  }
  if (tab !== 'users') {
    const lastAt = Number(__memTabFetchAt[tab]) || 0;
    const isFresh = !forceRefresh && lastAt > 0 && (Date.now() - lastAt) < 30000;
    if (!isFresh) {
      if (didAnimate && typeof setTimeout === 'function') {
        __memTabHydrateTimer = setTimeout(() => {
          __memTabHydrateTimer = 0;
          if (memUiState.topTab === tab) runMemTopTabLoader(tab);
        }, 300);
      } else {
        runMemTopTabLoader(tab);
      }
    }
  }
}

function renderRecallExplainBoxHtml(title, exp, openByDefault = true) {
  if (!exp || !exp.ok) return '';
  const selected = Array.isArray(exp.selected) ? exp.selected : [];
  const rejected = Array.isArray(exp.rejected) ? exp.rejected : [];
  const allRows = [...selected, ...rejected];
  const gatePill = !exp.query
    ? '<span class="meta">🕒 无关键词默认预览（按重要度与新鲜度排序）</span>'
    : (exp.gatedByChitchat
        ? '<span class="mem-explain-pill is-sup">⚡ 闲聊门控短路（仅保留 ★5 置顶核心）</span>'
        : `<span class="meta">证据门槛 C ≥ ${exp.thresholdC ?? 0.25}</span>`);
  if (!allRows.length) {
    return `<details class="mem-explain-details"${openByDefault ? ' open' : ''}><summary><span>🔍 ${esc(title)}</span> ${gatePill} <span class="meta">（候选池为空）</span></summary><div class="meta" style="margin-top:6px">当前作用域尚无候选 L1 记忆事实。</div></details>`;
  }
  const pillForRow = (row) => {
    if (row.status === 'selected') {
      if (row.reasonCode === 'pinned_core') return '<span class="mem-explain-pill is-pin">📌 核心入选</span>';
      if (row.reasonCode === 'default_recency') return '<span class="mem-explain-pill is-pin">🕒 默认入选</span>';
      return '<span class="mem-explain-pill is-hit">✅ 证据入选</span>';
    }
    if (row.reasonCode === 'dm_isolated' || row.reasonCode === 'other_group_isolated') {
      return '<span class="mem-explain-pill is-iso">🔒 隔离拦截</span>';
    }
    if (row.reasonCode === 'superseded') {
      return '<span class="mem-explain-pill is-sup">♻️ 已被取代</span>';
    }
    return '<span class="mem-explain-pill is-skip">⏭ 未入选</span>';
  };
  const trs = allRows.slice(0, 18).map((row) => {
    const keyTag = row.factKey ? ` <code style="font-size:11px">${esc(row.factKey)}</code>` : '';
    const clarityBadges = formatMemClarityBadgeHtml(row);
    const hitsNote = (Number(row.hits) || 1) > 1 ? ` <span class="meta" title="累计印证/回想升温次数">×${Number(row.hits)}</span>` : '';
    const retVal = Number(row.retentionScore ?? row.decay ?? 1);
    const termsStr = Array.isArray(row.matchedTerms) && row.matchedTerms.length
      ? ` · 词:${esc(row.matchedTerms.slice(0, 4).join('/'))}`
      : '';
    return `<tr>`
      + `<td>${pillForRow(row)}</td>`
      + `<td style="white-space:nowrap"><b>#${row.id}</b> ★${row.importance || 3}${hitsNote}</td>`
      + `<td><span class="mem-cat-pill">${esc(row.category || '其他')}</span> ${clarityBadges}${keyTag} ${esc(String(row.content || '').slice(0, 68))}</td>`
      + `<td style="white-space:nowrap;font-variant-numeric:tabular-nums" title="时间衰减=${Number(row.decay ?? 1).toFixed(2)} · 综合保留度=${retVal.toFixed(2)}">C=<b>${Number(row.evidenceC || 0).toFixed(2)}</b> · 保=${retVal.toFixed(2)}</td>`
      + `<td class="meta">${esc(row.reason || '')}${termsStr}</td>`
      + `</tr>`;
  }).join('');
  return `<details class="mem-explain-details"${openByDefault ? ' open' : ''}>`
    + `<summary><span>🔍 ${esc(title)}（入选 ${selected.length} / 排除 ${rejected.length}）</span> ${gatePill}</summary>`
    + `<div class="mem-explain-table-wrap"><table class="mem-explain-table"><thead><tr><th>裁决</th><th>ID/权重</th><th>记忆内容与清晰度</th><th>证据 C / 保留度</th><th>白盒入选与落选原因</th></tr></thead><tbody>${trs}</tbody></table></div>`
    + `</details>`;
}

async function runSelectedMemberPreview(p) {
  const wrap = document.getElementById('memPreviewResultBox');
  const qEl = document.getElementById('memPreviewQuery');
  if (!wrap || !p) return;
  const targetKey = profileKey(p);
  const seq = ++memPreviewReqSeq;
  wrap.innerHTML = '<div class="mem-empty-hint">正在执行双通道召回预览与白盒诊断…</div>';
  try {
    const qs = new URLSearchParams({
      scope: memScopeKey(p),
      speakerId: p.userId,
      query: qEl?.value?.trim() || '',
      mode: memUiState.previewMode,
    });
    const r = await api('/api/memory-v2/preview?' + qs.toString());
    if (seq !== memPreviewReqSeq || memUiState.selectedKey !== targetKey) return;
    const liveWrap = document.getElementById('memPreviewResultBox');
    if (!liveWrap) return;
    const emptyTip = '（当前未命中高于证据门槛且可注入的记忆，闲聊短句将自动短路省 Token）';
    if (memUiState.previewMode === 'both') {
      liveWrap.innerHTML = `<div class="mem-preview-dual">
        <div><div class="meta" style="margin-bottom:6px">👥 群聊上下文注入预览（严格屏蔽私聊记忆）</div><pre class="mem-preview-pre">${esc(r?.groupPrompt || emptyTip)}</pre></div>
        <div><div class="meta" style="margin-bottom:6px">🔒 私聊上下文注入预览（含私聊专属与公开记忆）</div><pre class="mem-preview-pre">${esc(r?.dmPrompt || emptyTip)}</pre></div>
      </div>`
        + renderRecallExplainBoxHtml('群聊白盒召回诊断（为何想起 / 为何落选）', r?.groupExplain, true)
        + renderRecallExplainBoxHtml('私聊白盒召回诊断（含私聊专属记忆）', r?.dmExplain, false);
    } else if (memUiState.previewMode === 'dm') {
      liveWrap.innerHTML = `<pre class="mem-preview-pre">${esc(r?.dmPrompt || emptyTip)}</pre>`
        + renderRecallExplainBoxHtml('私聊白盒召回诊断（为何想起 / 为何落选）', r?.dmExplain || r?.explain, true);
    } else {
      liveWrap.innerHTML = `<pre class="mem-preview-pre">${esc(r?.groupPrompt || emptyTip)}</pre>`
        + renderRecallExplainBoxHtml('群聊白盒召回诊断（为何想起 / 为何落选）', r?.groupExplain || r?.explain, true);
    }
  } catch {
    if (seq !== memPreviewReqSeq || memUiState.selectedKey !== targetKey) return;
    const liveWrap = document.getElementById('memPreviewResultBox');
    if (liveWrap) liveWrap.innerHTML = '<div class="mem-empty-hint">预览失败，请检查桥接连接。</div>';
  }
}

function renderMemDetailPane(overrideProfile = null, fetchDetail = true, preserveDrafts = false) {
  const pane = document.getElementById('memDetailPane');
  if (!pane) return;
  const allProfs = getFilteredMemProfiles();
  const p = overrideProfile || allProfs.find((item) => profileKey(item) === memUiState.selectedKey);
  if (!p) {
    pane.innerHTML = `<div class="mem-empty-detail"><div class="mem-empty-orb" aria-hidden="true">🧠</div><div class="mem-empty-title">在左侧选择一位群友或 QQ 好友</div><div class="meta">查看与编辑群聊公开档案、私聊隔离记忆、人物关系图谱、历史归档、召回与变更审计及双栏注入预览。</div></div>`;
    return;
  }

  const det = memUiState.memberDetail;
  const detMatches = det && det.profile
    ? (String(det.profile.groupId) === String(p.groupId) && String(det.profile.userId) === String(p.userId))
    : false;
  const prof = detMatches
    ? {
        ...p,
        ...det.profile,
        nickname: cleanRealNick(det.profile.nickname) || cleanRealNick(p.nickname) || p.qqNickname || p.userId,
        msgCount: Math.max(Number(p.msgCount) || 0, Number(det.profile.msgCount) || 0),
        interactionCount: Math.max(Number(p.interactionCount) || 0, Number(det.profile.interactionCount) || 0),
        affinity: Number.isFinite(Number(det.profile.affinity)) ? Number(det.profile.affinity) : (Number(p.affinity) || 0),
        affinityLocked: Boolean(det.profile.affinityLocked),
        affinityNote: det.profile.affinityNote || '',
        lastSeenAt: Math.max(Number(p.lastSeenAt) || 0, Number(det.profile.lastSeenAt) || 0),
      }
    : p;
  const affectionLogs = detMatches && Array.isArray(det.affectionLogs) ? det.affectionLogs : [];
  const publicFacts = detMatches && Array.isArray(det.publicFacts) ? det.publicFacts : [];
  const dmFacts = detMatches && Array.isArray(det.dmFacts) ? det.dmFacts : [];
  const archivedFacts = detMatches && Array.isArray(det.archivedFacts) ? det.archivedFacts : [];
  const relations = detMatches && Array.isArray(det.relations) ? det.relations : [];
  const recalls = detMatches && Array.isArray(det.recalls) ? det.recalls : [];
  const audits = detMatches && Array.isArray(det.audits) ? det.audits : [];
  const events = detMatches && Array.isArray(det.events) ? det.events : [];

  if (!preserveDrafts) {
    memUiState.draftTags = Array.isArray(prof.tags) ? [...prof.tags] : [];
    memUiState.draftAliases = Array.isArray(prof.aliases) ? [...prof.aliases] : [];
    memUiState.draftJokes = Array.isArray(prof.jokes) ? [...prof.jokes] : [];
    memUiState.draftArchivedJokes = Array.isArray(prof.archivedJokes) ? [...prof.archivedJokes] : [];
  }

  const uidDisplay = String(prof.userId || '').startsWith('name:') ? '仅昵称索引' : prof.userId;
  const scopeKey = memScopeKey(prof);
  const scopeLabel = memScopeLabel(prof);
  const titleName = memDisplayTitle(prof);
  const origNick = cleanDisplayName(prof.qqNickname) || cleanDisplayName(prof.nickname);
  const showOrigNick = Boolean(cleanDisplayName(prof.remark) && origNick && cleanDisplayName(prof.remark) !== origNick);

  let innerHtml = '';
  if (memUiState.innerTab === 'profile') {
    const bs = detMatches && det?.behaviorStats && Number(det.behaviorStats.sampleCount) > 0 ? det.behaviorStats : null;
    const slotHtml = bs ? ['凌晨', '上午', '下午', '晚间', '深夜'].map((sl) => {
      const pct = Number(bs.slotPercents?.[sl]) || 0;
      return `<div class="mem-slot-seg"><div class="mem-slot-track"><span class="mem-slot-fill" style="width:${Math.max(pct > 0 ? 10 : 0, pct)}%"></span></div><span>${sl}</span></div>`;
    }).join('') : '';
    const behaviorHtml = bs ? `
      <div class="mem-behavior-strip" aria-label="成员行为画像概览">
        <div class="mem-behavior-card">
          <span class="mem-behavior-label">🕒 活跃时段节律</span>
          <span class="mem-behavior-val">${bs.peakSlot ? `${esc(bs.peakSlot)}活跃型` : '样本积累中'}${bs.peakHour !== null && bs.peakHour !== undefined ? ` · ${String(bs.peakHour).padStart(2, '0')}:00 峰值` : ''}</span>
          <div class="mem-slot-bars">${slotHtml}</div>
        </div>
        <div class="mem-behavior-card">
          <span class="mem-behavior-label">💬 发言与媒体习惯</span>
          <span class="mem-behavior-val">${esc(bs.styleLabel || '自然交流')}</span>
          <span class="meta">均长 ${bs.avgLength || 0} 字 · 图影表情占比 ${bs.mediaRatio || 0}% · 近期 ${bs.activeDays || 1} 天有发言</span>
        </div>
        <div class="mem-behavior-card">
          <span class="mem-behavior-label">🤝 社交与提及热度</span>
          <span class="mem-behavior-val">群友提及 ${bs.mentionedByOthersCount || 0} 次 · 呼唤猫猫 ${bs.atBotCount || 0} 次</span>
          <span class="meta">近 ${bs.sampleCount} 条样本统计 · 关系边 ${relations.length} 条</span>
        </div>
      </div>` : '';

    const pubFactRows = publicFacts.length
      ? publicFacts.map((f) => renderFactRowHtml(f)).join('')
      : '<div class="meta">暂无公开事实条目，可点击右上角「⚡ 整理画像」自动提炼或在下方添加。</div>';
    const dmFactRows = dmFacts.length
      ? dmFacts.map((f) => renderFactRowHtml(f)).join('')
      : '<div class="meta">暂无私聊专属事实，仅私聊场景会写入与召回。</div>';
    const jokeRows = renderJokeRowsHtml(memUiState.draftJokes);

    const affScoreVal = Math.min(100, Math.max(-20, Math.round((Number(prof.affinity) || 0) * 10) / 10));
    const affTrustVal = Math.min(100, Math.max(0, Math.round((Number(prof.trust) || 0) * 10) / 10));
    const affIntimacyVal = Math.min(100, Math.max(0, Math.round((Number(prof.intimacy) || 0) * 10) / 10));
    const affStageObj = resolveAffectionStageUi(affScoreVal);
    const affComp = prof.compositeProfile && prof.compositeProfile.label ? prof.compositeProfile : null;
    const affBarPct = computeAffBarPctUi(affScoreVal);
    const affImprint = prof.activeImprint && prof.activeImprint.label ? prof.activeImprint : null;
    const affMilestones = Array.isArray(prof.milestones) ? prof.milestones : [];
    const affLogRowsHtml = affectionLogs.length
      ? affectionLogs.slice(0, 6).map((lg) => {
        const sign = lg.appliedDelta > 0 ? '+' : '';
        const dampBadge = lg.damped && lg.damperNote ? `<span class="mem-cat-pill apple-badge-emerald">🛡️ ${esc(lg.damperNote)}</span> ` : '';
        return `<div style="font-size:12px;padding:4px 0;border-bottom:0.5px solid rgba(148,163,184,0.18)">`
          + `<b>${lg.beforeScore} → ${lg.afterScore}</b> (${sign}${lg.appliedDelta}${lg.damped ? `，原始 ${lg.rawDelta > 0 ? '+' : ''}${lg.rawDelta}` : ''}) · `
          + `${dampBadge}${esc(lg.reason || lg.source)} <span class="meta">· ${formatMemTime(lg.createdAt)}</span></div>`;
      }).join('')
      : '<div class="meta">暂无好感度变动记录</div>';
    const affMilestoneHtml = affMilestones.length
      ? `<details style="margin-top:6px"><summary class="meta" style="cursor:pointer">🏁 关系里程碑 (${affMilestones.length})</summary><div style="margin-top:4px;display:flex;flex-direction:column;gap:3px">${affMilestones.slice().reverse().map((m) => `<div style="font-size:12px">• <b>${esc(m.text || '')}</b> <span class="meta">[${esc(m.stage || '')}] · ${formatMemTime(m.createdAt)}</span></div>`).join('')}</div></details>`
      : '';

    const affectionControlHtml = `
      <div class="mem-sub-section" style="border:1px solid ${affStageObj.color}38;background:linear-gradient(135deg,${affStageObj.color}0d,transparent)">
        <div class="mem-card-head" style="flex-wrap:wrap;gap:8px">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <strong>💗 三维好感度与关系态度</strong>
            <span id="memDetailAffBadge">${renderAffectionBadgeHtml(affScoreVal, Boolean(prof.affinityLocked), true)}</span>
            ${affComp ? `<span class="mem-cat-pill apple-badge-violet" title="${esc(affComp.hint || '')}">${affComp.icon || '✨'} ${esc(affComp.label)}</span>` : ''}
            ${prof.isOwnerMerged ? '<span class="mem-cat-pill apple-badge-amber" title="管理员私聊与所有群聊好感度已自动合并同步">👑 私聊/群聊合并</span>' : (prof.isAffectionMerged ? '<span class="mem-cat-pill apple-badge-blue" title="该成员私聊与各群好感度已按账号合并互通">🔗 跨群/私聊互通</span>' : '')}
            ${Number(prof.streakDays) >= 2 ? `<span class="mem-cat-pill apple-badge-orange">🔥 连续 ${Number(prof.streakDays)} 天</span>` : ''}
            <span class="meta" id="memDetailAffHint">${esc(affComp?.hint || affStageObj.hint)}</span>
          </div>
          <div class="row" style="gap:6px;flex-wrap:wrap">
            <label class="meta" style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-weight:600">
              <input type="checkbox" id="memEditAffLocked" ${prof.affinityLocked ? 'checked' : ''}> 🔒 锁定好感（防 AI 改分）
            </label>
            <button type="button" class="small" id="memEvalAffBtn" title="由 AI 结合近期聊天上下文动态评估好感度加减">✨ AI 评估</button>
            <button type="button" class="small primary" id="memSaveAffQuickBtn">💾 保存好感</button>
          </div>
        </div>
        <div class="row" style="gap:10px;align-items:center;margin-top:8px;flex-wrap:wrap">
          <span class="meta" style="min-width:28px">-20</span>
          <input type="range" class="lg-slider" id="memEditAffSlider" min="-20" max="100" step="0.5" value="${affScoreVal}" style="flex:1;min-width:160px">
          <span class="meta" style="min-width:28px">100</span>
          <input type="number" id="memEditAffInput" min="-20" max="100" step="0.5" value="${affScoreVal}" style="width:76px">
          <label class="meta" style="display:inline-flex;align-items:center;gap:4px">🛡️ 信任 <input type="number" id="memEditTrustInput" min="0" max="100" step="0.5" value="${affTrustVal}" style="width:64px"></label>
          <label class="meta" style="display:inline-flex;align-items:center;gap:4px">💞 亲密 <input type="number" id="memEditIntimacyInput" min="0" max="100" step="0.5" value="${affIntimacyVal}" style="width:64px"></label>
          <input type="text" id="memEditAffNote" value="${esc(prof.affinityNote || '')}" placeholder="锁定/改分备注（可选）" style="width:160px">
        </div>
        <div style="height:6px;border-radius:999px;background:rgba(148,163,184,0.2);overflow:hidden;margin-top:6px">
          <div id="memDetailAffBarFill" style="height:100%;width:${affBarPct}%;background:${affStageObj.color};transition:width .25s ease,background .25s ease"></div>
        </div>
        ${affImprint ? `<div class="row" style="gap:8px;align-items:center;margin-top:6px;flex-wrap:wrap"><span class="mem-cat-pill apple-badge-pink">🫧 情绪烙印：${esc(affImprint.label)}（强度 ${Math.round((Number(affImprint.strength) || 0) * 100)}%）</span><button type="button" class="small" id="memClearImprintBtn">🧹 清除烙印</button></div>` : ''}
        ${affMilestoneHtml}
        <details style="margin-top:8px">
          <summary class="meta" style="cursor:pointer">查看最近好感度变动与阻尼记录 (${affectionLogs.length})</summary>
          <div style="margin-top:6px">${affLogRowsHtml}</div>
        </details>
      </div>`;

    innerHtml = `
      ${affectionControlHtml}
      ${behaviorHtml}
      <div class="mem-sub-section mem-public-section">
        <div class="mem-card-head">
          <strong>👥 群聊公开记忆 <span id="memPubSecBadge" class="mem-sec-badge" data-fact-count="${publicFacts.length}">${publicFacts.length} 条事实 · ${memUiState.draftJokes.length} 个梗</span></strong>
        </div>
        <div class="mem-field-grid">
          <div class="mem-field">
            <label for="memEditNickname">公开昵称</label>
            <input type="text" id="memEditNickname" value="${esc(cleanRealNick(prof.nickname) || cleanRealNick(prof.qqNickname))}" placeholder="输入公开昵称">
          </div>
          <div class="mem-field">
            <label for="memEditRelation">与哈基米的关系</label>
            <input type="text" id="memEditRelation" value="${esc(prof.relation || '')}" placeholder="如：熟识群友 / 经常斗嘴损友">
          </div>
        </div>
        <div class="mem-field-grid">
          <div class="mem-field">
            <label>公开称呼 / 别名（回车添加）</label>
            <div class="mem-tag-editor" id="memAliasEditor"></div>
          </div>
          <div class="mem-field">
            <label>兴趣标签（回车添加）</label>
            <div class="mem-tag-editor" id="memTagEditor"></div>
          </div>
        </div>
        <div class="mem-field">
          <label for="memEditSummary">一句话公开画像摘要</label>
          <textarea id="memEditSummary" rows="2" placeholder="如：群里常聊后端与游戏的朋友，习惯晚上写代码…">${esc(prof.summary || '')}</textarea>
        </div>
        <div>
          <strong style="font-size:12.5px">📌 客观事实与偏好（点「元信息」可编辑分类/属性键/日期或归档）</strong>
          <div class="mem-fact-compose" style="margin:8px 0">
            <select id="memPubFactCat" style="max-width:95px">${MEM_CATS.slice(0, 8).map((c) => `<option value="${c}">${c}</option>`).join('')}</select>
            <input type="text" id="memQuickGroupFactInput" placeholder="为 TA 添加公开事实条目…" style="flex:1;min-width:180px">
            <button type="button" class="small primary" id="memQuickGroupFactBtn">➕ 添加</button>
          </div>
          <div class="mem-fact-list" style="max-height:240px">${pubFactRows}</div>
        </div>
        <div>
          <strong style="font-size:12.5px">🤣 共同梗 / 笑点</strong>
          <div class="mem-fact-compose" style="margin:8px 0">
            <input type="text" id="memNewJokeInput" placeholder="输入一起玩过的梗或黑话…" style="flex:1;min-width:180px">
            <button type="button" class="small" id="memAddJokeBtn">➕ 添加梗</button>
          </div>
          <div id="memJokesList" class="mem-fact-list" style="max-height:140px">${jokeRows}</div>
        </div>
      </div>

      <div class="mem-sub-section mem-dm-section">
        <div class="mem-card-head">
          <strong>🔒 私聊专属记忆 <span class="mem-sec-badge">仅私聊可见 · 绝不泄露至群聊</span></strong>
        </div>
        <div class="mem-field-grid">
          <div class="mem-field">
            <label for="memEditDmNickname">私聊称呼</label>
            <input type="text" id="memEditDmNickname" value="${esc(prof.dmNickname || '')}" placeholder="私下里的独特称呼（可选）">
          </div>
          <div class="mem-field">
            <label for="memEditDmRelation">私聊关系定位</label>
            <input type="text" id="memEditDmRelation" value="${esc(prof.dmRelation || '')}" placeholder="如：深夜树洞朋友 / 专属搭子">
          </div>
        </div>
        <div class="mem-field">
          <label for="memEditDmSummary">私聊专属摘要</label>
          <textarea id="memEditDmSummary" rows="2" placeholder="仅在私聊对话中才会读取的个人背景或偏好…">${esc(prof.dmSummary || '')}</textarea>
        </div>
        <div class="mem-fact-compose">
          <input type="text" id="memDmFactInput" placeholder="添加私聊专属事实条目 (visibility=dm)…" style="flex:1;min-width:200px">
          <button type="button" class="small primary" id="memAddDmFactBtn">🔒 添加私聊事实</button>
        </div>
        <div class="mem-fact-list" style="max-height:180px">${dmFactRows}</div>
      </div>

      <div class="row" style="justify-content:flex-end;gap:10px">
        <button type="button" class="primary" id="memSaveProfileBtn">💾 保存画像全部修改</button>
      </div>`;
  } else if (memUiState.innerTab === 'archive') {
    const relRows = relations.length
      ? relations.map((r) => `<div class="mem-joke-row"><div style="min-width:0"><b>${esc(r.relation)}</b> → ${esc(r.target_name || r.target_uid)} ${r.target_uid ? `<span class="meta">(${esc(r.target_uid)})</span>` : ''}${r.note ? `<div class="meta">${esc(r.note)}</div>` : ''}</div><button type="button" class="small is-subtle-danger" data-rel-del="${r.id}" style="white-space:nowrap;flex-shrink:0">删除</button></div>`).join('')
      : '<div class="meta">暂无人物关系图谱记录，可在上方添加 TA 与其他群友的关系。</div>';
    const archRows = archivedFacts.length
      ? archivedFacts.map((f) => renderArchivedFactRowHtml(f)).join('')
      : '<div class="meta">暂无已归档历史条目。</div>';

    innerHtml = `
      <div class="mem-sub-section">
        <strong>🕸️ 人物关系图谱（${relations.length} 条）</strong>
        <div class="mem-fact-compose">
          <input type="text" id="memRelType" placeholder="关系（如：室友/师徒/队友）" style="max-width:150px">
          <input type="text" id="memRelTargetName" placeholder="对方昵称" style="max-width:130px">
          <input type="text" id="memRelTargetUid" placeholder="对方 QQ(可选)" style="max-width:130px">
          <input type="text" id="memRelNote" placeholder="补充说明(可选)" style="flex:1;min-width:140px">
          <button type="button" class="small primary" id="memRelAddBtn">➕ 添加关系</button>
        </div>
        <div class="mem-fact-list" style="max-height:200px">${relRows}</div>
      </div>
      <div class="mem-sub-section">
        <strong>📦 记忆历史与归档（${archivedFacts.length} 条）</strong>
        <div class="mem-fact-list" style="max-height:240px">${archRows}</div>
      </div>
      <div class="mem-sub-section">
        <strong id="memArchJokeSecTitle">🤣 已归档共同梗（${(memUiState.draftArchivedJokes || []).length} 个）</strong>
        <div id="memArchivedJokesList" class="mem-fact-list" style="max-height:180px">${renderArchivedJokeRowsHtml(memUiState.draftArchivedJokes || [])}</div>
      </div>`;
  } else if (memUiState.innerTab === 'traces') {
    const recallRows = recalls.length
      ? recalls.map((rc) => `<div class="mem-event-row"><div style="flex:1;min-width:0"><div><b>命中 ${rc.hit_count} 条</b> · 触发词：${esc(rc.query || '（无关键词）')}</div><div class="meta">${formatMemTime(rc.created_at)} · ${esc(rc.scope)}</div><div class="meta" style="margin-top:4px;white-space:pre-wrap">${esc(rc.preview)}</div></div></div>`).join('')
      : '<div class="mem-empty-hint">暂无召回轨迹，对话触发一次记忆注入后自动记录。</div>';
    const auditRows = audits.length
      ? audits.map((au) => `<div class="mem-event-row"><div style="flex:1;min-width:0"><div><span class="mem-cat-pill">${esc(au.action)}</span> <b>${esc(au.target_type)}</b> · ${esc(au.detail)}</div><div class="meta">${formatMemTime(au.created_at)} · ${esc(au.scope)}</div></div></div>`).join('')
      : '<div class="mem-empty-hint">暂无变更审计日志。</div>';
    const rawRows = events.length
      ? events.map((ev) => `<div class="mem-event-row${ev.isSelf ? ' is-self' : ''}"><div style="flex:1;min-width:0"><div>${esc(ev.text)}</div><div class="meta">${formatMemTime(ev.createdAt)} · ${esc(ev.scope)}</div></div></div>`).join('')
      : '<div class="mem-empty-hint">暂无近期 L0 原始消息记录。</div>';
    const activeBox = memUiState.tracesSubTab === 'audit' ? auditRows : (memUiState.tracesSubTab === 'raw' ? rawRows : recallRows);
    innerHtml = `
      <div class="mem-sub-section">
        <div class="mem-card-head">
          <div class="mem-sub-tabs">
            <button type="button" class="mem-sub-tab${memUiState.tracesSubTab === 'recall' ? ' is-active' : ''}" data-trace-sub="recall">召回轨迹 (${recalls.length})</button>
            <button type="button" class="mem-sub-tab${memUiState.tracesSubTab === 'audit' ? ' is-active' : ''}" data-trace-sub="audit">变更审计 (${audits.length})</button>
            <button type="button" class="mem-sub-tab${memUiState.tracesSubTab === 'raw' ? ' is-active' : ''}" data-trace-sub="raw">近期发言 (${events.length})</button>
          </div>
          <button type="button" class="small" id="memRefreshDetailBtn">↻ 刷新记录</button>
        </div>
        <div class="mem-event-timeline" style="max-height:380px">${activeBox}</div>
      </div>`;
  } else {
    innerHtml = `
      <div class="mem-sub-section">
        <div class="mem-card-head">
          <div>
            <strong>🧪 群聊 / 私聊注入隔离对比预览</strong>
            <div class="meta">左侧验证群聊发言时绝对屏蔽私聊记忆；右侧验证私聊时同时融合公开与私聊专属记忆。</div>
          </div>
          <div class="mem-sub-tabs">
            <button type="button" class="mem-sub-tab${memUiState.previewMode === 'both' ? ' is-active' : ''}" data-prev-mode="both">双栏对比</button>
            <button type="button" class="mem-sub-tab${memUiState.previewMode === 'group' ? ' is-active' : ''}" data-prev-mode="group">仅群聊</button>
            <button type="button" class="mem-sub-tab${memUiState.previewMode === 'dm' ? ' is-active' : ''}" data-prev-mode="dm">仅私聊</button>
          </div>
        </div>
        <div class="mem-fact-compose">
          <input type="text" id="memPreviewQuery" placeholder="输入测试话题词（如：咖啡、游戏、加班…）" style="flex:1;min-width:220px">
          <button type="button" class="small primary" id="memPreviewRunBtn">⚡ 运行召回预览</button>
        </div>
        <div id="memPreviewResultBox"><div class="mem-empty-hint">点击「运行召回预览」查看注入结果…</div></div>
      </div>`;
  }

  pane.innerHTML = `
    <div class="mem-detail-header">
      <div class="mem-detail-ident">
        ${renderMemAvatarHtml(prof.userId, titleName, true)}
        <div style="min-width:0">
          <div class="mem-detail-title-row">
            <h3>${esc(titleName)}</h3>
            ${prof.remark ? '<span class="mem-remark-badge">QQ 备注</span>' : ''}
            ${prof.isFriend ? '<span class="mem-friend-badge">QQ 好友</span>' : ''}
            <span class="mem-detail-uid">${showOrigNick ? `QQ 昵称: ${esc(origNick)} · ` : ''}${esc(uidDisplay)} · ${esc(scopeLabel)}</span>
          </div>
          <div class="meta">累计 ${prof.msgCount || 0} 消息 · 互动 ${prof.interactionCount || 0} 次 · ${renderAffectionBadgeHtml(prof.affinity, Boolean(prof.affinityLocked), true)} · 最近活跃 ${formatMemTime(prof.lastSeenAt)}</div>
        </div>
      </div>
      <div class="row" style="gap:6px">
        <button type="button" class="small primary" id="memConsolidateBtn" title="结合本人发言与群友互动上下文深度提炼外号、画像、事实与关系网（按住 Shift 点击可强制重写手写关系/摘要）">⚡ 整理画像</button>
        <button type="button" class="small danger" id="memDeleteProfileBtn">🗑 删除档案</button>
      </div>
    </div>
    <div class="mem-sub-tabs" role="tablist">
      <button type="button" class="mem-sub-tab${memUiState.innerTab === 'profile' ? ' is-active' : ''}" data-mem-inner="profile">记忆档案</button>
      <button type="button" class="mem-sub-tab${memUiState.innerTab === 'archive' ? ' is-active' : ''}" data-mem-inner="archive" data-base-arch-count="${relations.length + archivedFacts.length}">关系与归档 (${relations.length + archivedFacts.length + (memUiState.draftArchivedJokes || []).length})</button>
      <button type="button" class="mem-sub-tab${memUiState.innerTab === 'traces' ? ' is-active' : ''}" data-mem-inner="traces">召回与审计 (${recalls.length + audits.length})</button>
      <button type="button" class="mem-sub-tab${memUiState.innerTab === 'preview' ? ' is-active' : ''}" data-mem-inner="preview">注入预览</button>
    </div>
    ${innerHtml}`;

  bindAvatarFallbacks(pane);
  if (typeof upgradeLgGlassSliders === 'function') upgradeLgGlassSliders(pane);
  pane.querySelectorAll('[data-mem-inner]').forEach((btn) => {
    btn.addEventListener('click', () => {
      memUiState.innerTab = btn.dataset.memInner;
      memUiState.animateNextDetail = true;
      memUiState.animateSubOnly = true;
      renderMemDetailPane(prof, false);
    });
  });
  if (memUiState.animateNextDetail) {
    const subOnly = Boolean(memUiState.animateSubOnly);
    memUiState.animateNextDetail = false;
    memUiState.animateSubOnly = false;
    animateMemPane(pane, subOnly);
  }

  const consBtn = document.getElementById('memConsolidateBtn');
  consBtn?.addEventListener('click', async (ev) => {
    if (consBtn.disabled) return;
    const prevText = consBtn.textContent;
    consBtn.disabled = true;
    consBtn.textContent = 'AI 深度整理中…';
    try {
      const r = await api('/api/memory-v2/member-consolidate', 'POST', {
        groupId: prof.groupId,
        userId: prof.userId,
        forceOverwrite: Boolean(ev?.shiftKey),
      });
      if (r?.ok) {
        const parts = [];
        if (r.relationUpdated) parts.push('关系已更新');
        if (r.summaryUpdated) parts.push('摘要已更新');
        if (r.aliasesAdded) parts.push(`别名 +${r.aliasesAdded}`);
        if (r.tagsAdded) parts.push(`标签 +${r.tagsAdded}`);
        if (r.dirtyTagsRemoved) parts.push(`清脏词 -${r.dirtyTagsRemoved}`);
        if (r.factsAdded) parts.push(`事实 +${r.factsAdded}`);
        if (r.jokesAdded) parts.push(`梗 +${r.jokesAdded}`);
        if (r.relationsAdded) parts.push(`关系网 +${r.relationsAdded}`);
        const modeLabel = r.mode === 'llm' ? 'AI 深度归纳' : '本地增强规则';
        const detail = parts.length ? parts.join(' · ') : '画像已是最新';
        const fallbackTip = r.llmFallbackReason ? `（AI 通道暂不可用，已回退规则：${r.llmFallbackReason.slice(0, 42)}）` : '';
        showConsoleToast(`⚡ 画像整理完成（${modeLabel}）：${detail}${fallbackTip}`);
        memUiState.memberDetail = null;
        await refreshSqliteMemoryOverview();
        if (typeof fetchSelectedMemberDetail === 'function') {
          await fetchSelectedMemberDetail(prof);
        }
      } else {
        showConsoleToast('⚠️ 请先保存一次该成员档案后再执行整理');
      }
    } finally {
      if (consBtn.isConnected) {
        consBtn.disabled = false;
        consBtn.textContent = prevText;
      }
    }
  });

  const delBtn = document.getElementById('memDeleteProfileBtn');
  delBtn?.addEventListener('click', async () => {
    if (delBtn.dataset.armed !== '1') {
      delBtn.dataset.armed = '1';
      delBtn.textContent = '⚠ 再次点击确认删除';
      setTimeout(() => {
        if (delBtn.isConnected) {
          delBtn.dataset.armed = '';
          delBtn.textContent = '🗑 删除档案';
        }
      }, 3000);
      return;
    }
    const r = await api('/api/memory-v2/profile-delete', 'POST', { groupId: prof.groupId, userId: prof.userId });
    if (r?.ok) {
      showConsoleToast('🗑 已删除该群友画像档案');
      memUiState.selectedKey = '';
      memUiState.memberDetail = null;
      void refreshSqliteMemoryOverview();
    } else {
      showConsoleToast('⚠️ 删除未生效或档案已不存在');
    }
  });

  const reloadMember = ({ preserveDrafts = true } = {}) => {
    void fetchSelectedMemberDetail(prof, { preserveDrafts });
    void refreshSqliteMemoryOverview({ skipDetailRender: true });
  };

  const autoSaveProfilePartial = async (patch, toastMsg = '') => {
    const r = await api('/api/memory-v2/profile', 'POST', {
      groupId: prof.groupId,
      userId: prof.userId,
      ...patch,
    });
    if (!r?.ok) {
      showConsoleToast('⚠️ 自动保存失败');
      return false;
    }
    Object.assign(prof, patch);
    if (memUiState.memberDetail?.profile
      && String(memUiState.memberDetail.profile.groupId) === String(prof.groupId)
      && String(memUiState.memberDetail.profile.userId) === String(prof.userId)) {
      Object.assign(memUiState.memberDetail.profile, patch);
    }
    if (Array.isArray(memUiState.overview?.profiles)) {
      const targetProf = memUiState.overview.profiles.find(
        (item) => String(item.groupId) === String(prof.groupId) && String(item.userId) === String(prof.userId),
      );
      if (targetProf) Object.assign(targetProf, patch);
    }
    if (toastMsg) showConsoleToast(toastMsg);
    void refreshSqliteMemoryOverview({ skipDetailRender: true });
    return true;
  };

  if (memUiState.innerTab === 'profile') {
    renderChipEditor('memAliasEditor', memUiState.draftAliases, '添加称呼后回车…', () => {
      void autoSaveProfilePartial({ aliases: [...memUiState.draftAliases] }, '✅ 已自动保存公开称呼');
    });
    renderChipEditor('memTagEditor', memUiState.draftTags, '输入兴趣标签后回车…', () => {
      void autoSaveProfilePartial({ tags: [...memUiState.draftTags] }, '✅ 已自动保存兴趣标签');
    });
    const bindInputAutoSave = (inputId, fieldKey, labelText) => {
      const el = document.getElementById(inputId);
      el?.addEventListener('change', () => {
        const nextVal = el.value.trim();
        if (String(prof[fieldKey] || '').trim() === nextVal) return;
        void autoSaveProfilePartial({ [fieldKey]: nextVal }, `✅ 已自动保存${labelText}`);
      });
    };
    bindInputAutoSave('memEditNickname', 'nickname', '公开昵称');
    bindInputAutoSave('memEditRelation', 'relation', '关系描述');
    bindInputAutoSave('memEditSummary', 'summary', '公开画像摘要');
    bindInputAutoSave('memEditDmNickname', 'dmNickname', '私聊称呼');
    bindInputAutoSave('memEditDmRelation', 'dmRelation', '私聊关系定位');
    bindInputAutoSave('memEditDmSummary', 'dmSummary', '私聊专属摘要');
    bindFactRowActions(pane, reloadMember);

    const affSl = document.getElementById('memEditAffSlider');
    const affIn = document.getElementById('memEditAffInput');
    const affLk = document.getElementById('memEditAffLocked');
    const syncDetailAffPreview = (val) => {
      const num = Math.min(100, Math.max(-20, Math.round((Number(val) || 0) * 10) / 10));
      const stObj = resolveAffectionStageUi(num);
      const badgeEl = document.getElementById('memDetailAffBadge');
      const hintEl = document.getElementById('memDetailAffHint');
      const fillEl = document.getElementById('memDetailAffBarFill');
      if (badgeEl) badgeEl.innerHTML = renderAffectionBadgeHtml(num, Boolean(affLk?.checked), true);
      if (hintEl) hintEl.textContent = stObj.hint;
      if (fillEl) {
        fillEl.style.width = `${computeAffBarPctUi(num)}%`;
        fillEl.style.background = stObj.color;
      }
    };
    affSl?.addEventListener('input', () => {
      if (affIn) affIn.value = affSl.value;
      syncDetailAffPreview(affSl.value);
    });
    affIn?.addEventListener('input', () => {
      if (affSl) affSl.value = affIn.value;
      syncDetailAffPreview(affIn.value);
    });
    affLk?.addEventListener('change', () => {
      syncDetailAffPreview(affIn ? affIn.value : prof.affinity);
    });
    document.getElementById('memSaveAffQuickBtn')?.addEventListener('click', async function () {
      this.disabled = true;
      try {
        const score = Number(document.getElementById('memEditAffInput')?.value ?? prof.affinity);
        const trustVal = Number(document.getElementById('memEditTrustInput')?.value ?? prof.trust ?? 0);
        const intimacyVal = Number(document.getElementById('memEditIntimacyInput')?.value ?? prof.intimacy ?? 0);
        const locked = Boolean(document.getElementById('memEditAffLocked')?.checked);
        const note = document.getElementById('memEditAffNote')?.value?.trim() || '';
        const r = await api('/api/memory-v2/affection/set', 'POST', {
          groupId: prof.groupId,
          userId: prof.userId,
          nickname: prof.nickname,
          affinity: score,
          trust: trustVal,
          intimacy: intimacyVal,
          locked,
          note,
          reason: note || '画像页手动调整好感',
        });
        if (r?.ok) {
          showConsoleToast(`💗 已更新好感度为 ${r.afterScore}（信任 ${r.trust ?? trustVal} / 亲密 ${r.intimacy ?? intimacyVal}）【${r.stage?.label || ''}】${r.locked ? ' 🔒已锁定' : ''}`);
          reloadMember();
        } else {
          showConsoleToast('❌ ' + (r?.error || '保存好感度失败'));
        }
      } finally {
        this.disabled = false;
      }
    });
    document.getElementById('memClearImprintBtn')?.addEventListener('click', async function () {
      this.disabled = true;
      try {
        const r = await api('/api/memory-v2/affection/set', 'POST', {
          groupId: prof.groupId,
          userId: prof.userId,
          nickname: prof.nickname,
          clearImprint: true,
          reason: '控制台手动清除情绪烙印',
        });
        if (r?.ok) {
          showConsoleToast('🧹 已清除当前短时情绪烙印');
          reloadMember();
        } else {
          showConsoleToast('❌ ' + (r?.error || '清除失败'));
        }
      } finally {
        this.disabled = false;
      }
    });
    document.getElementById('memEvalAffBtn')?.addEventListener('click', async function () {
      this.disabled = true;
      const orig = this.textContent;
      this.textContent = '⏳ 评估中…';
      try {
        const r = await api('/api/memory-v2/affection/eval', 'POST', {
          groupId: prof.groupId,
          userId: prof.userId,
        });
        if (r?.ok && r.result) {
          const sign = (r.result.appliedDelta || 0) > 0 ? '+' : '';
          const dampTip = r.result.damped && r.result.damperNote ? `（${r.result.damperNote}）` : '';
          showConsoleToast(`✨ AI 评估完成：${r.result.beforeScore} → ${r.result.afterScore} (${sign}${r.result.appliedDelta || 0})${dampTip} · ${r.evaluation?.reason || ''}`);
          reloadMember();
        } else {
          showConsoleToast('⚠️ ' + (r?.error || '评估未完成'));
        }
      } finally {
        this.disabled = false;
        this.textContent = orig;
      }
    });

    document.getElementById('memJokesList')?.addEventListener('click', async (ev) => {
      const btn = ev.target?.closest?.('[data-joke-archive], [data-joke-rm]');
      if (!btn || btn.disabled) return;
      const idx = Number(btn.dataset.jokeArchive ?? btn.dataset.jokeRm);
      if (!Number.isInteger(idx) || idx < 0 || idx >= memUiState.draftJokes.length) return;
      btn.disabled = true;
      const archivedItem = memUiState.draftJokes[idx];
      const nextJokes = memUiState.draftJokes.filter((_, i) => i !== idx);
      const curArch = Array.isArray(memUiState.draftArchivedJokes) ? memUiState.draftArchivedJokes : [];
      const nextArchived = [archivedItem, ...curArch.filter((x) => x !== archivedItem)];
      try {
        await persistDraftJokesAndRefresh(prof, nextJokes, '📦 已归档共同梗，可在「关系与归档」中恢复', nextArchived);
      } finally {
        if (btn.isConnected) btn.disabled = false;
      }
    });
    const addJokeFromInput = async () => {
      const inp = document.getElementById('memNewJokeInput');
      const addBtn = document.getElementById('memAddJokeBtn');
      const v = inp?.value?.trim().slice(0, 60);
      if (!v) return;
      if (memUiState.draftJokes.includes(v)) {
        if (inp) inp.value = '';
        return;
      }
      if (addBtn) addBtn.disabled = true;
      try {
        const nextJokes = [...memUiState.draftJokes, v];
        const curArch = Array.isArray(memUiState.draftArchivedJokes) ? memUiState.draftArchivedJokes : [];
        const nextArchived = curArch.includes(v) ? curArch.filter((x) => x !== v) : undefined;
        const ok = await persistDraftJokesAndRefresh(prof, nextJokes, '已添加共同梗并保存', nextArchived);
        if (ok && inp) inp.value = '';
      } finally {
        if (addBtn) addBtn.disabled = false;
      }
    };
    document.getElementById('memAddJokeBtn')?.addEventListener('click', () => { void addJokeFromInput(); });
    document.getElementById('memNewJokeInput')?.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        void addJokeFromInput();
      }
    });
    document.getElementById('memSaveProfileBtn')?.addEventListener('click', async () => {
      const r = await api('/api/memory-v2/profile', 'POST', {
        groupId: prof.groupId,
        userId: prof.userId,
        nickname: document.getElementById('memEditNickname')?.value?.trim() || prof.nickname,
        relation: document.getElementById('memEditRelation')?.value?.trim() || '',
        summary: document.getElementById('memEditSummary')?.value?.trim() || '',
        aliases: memUiState.draftAliases,
        tags: memUiState.draftTags,
        jokes: memUiState.draftJokes,
        dmNickname: document.getElementById('memEditDmNickname')?.value?.trim() || '',
        dmRelation: document.getElementById('memEditDmRelation')?.value?.trim() || '',
        dmSummary: document.getElementById('memEditDmSummary')?.value?.trim() || '',
        affinity: document.getElementById('memEditAffInput') ? Number(document.getElementById('memEditAffInput').value) : undefined,
        affinityLocked: document.getElementById('memEditAffLocked') ? Boolean(document.getElementById('memEditAffLocked').checked) : undefined,
        affinityNote: document.getElementById('memEditAffNote') ? document.getElementById('memEditAffNote').value.trim() : undefined,
      });
      if (r?.ok) {
        showConsoleToast('✅ 已保存公开与私聊立体画像档案');
        reloadMember({ preserveDrafts: false });
      } else {
        showConsoleToast('⚠️ 保存失败');
      }
    });
    document.getElementById('memQuickGroupFactBtn')?.addEventListener('click', async () => {
      const inp = document.getElementById('memQuickGroupFactInput');
      const content = inp?.value?.trim() || '';
      const category = document.getElementById('memPubFactCat')?.value || '其他';
      if (!content) return;
      const r = await api('/api/memory-v2/fact', 'POST', {
        scope: scopeKey,
        category,
        ownerUid: prof.userId,
        visibility: 'public',
        content,
        importance: 4,
      });
      if (r?.ok) {
        inp.value = '';
        showConsoleToast(r.conflictCreated ? '⚠ 已写入公开事实（检测到潜在冲突，请到冲突裁决查看）' : '✅ 已写入公开事实');
        reloadMember();
      } else {
        showConsoleToast('⚠️ 未写入：' + (r?.reason || '未通过质量门控（4~500 字）'));
      }
    });
    document.getElementById('memAddDmFactBtn')?.addEventListener('click', async () => {
      const inp = document.getElementById('memDmFactInput');
      const content = inp?.value?.trim() || '';
      if (!content) return;
      const r = await api('/api/memory-v2/fact', 'POST', {
        scope: `private:${prof.userId}`,
        category: '隐私',
        ownerUid: prof.userId,
        visibility: 'dm',
        content,
        importance: 4,
      });
      if (r?.ok) {
        inp.value = '';
        showConsoleToast('🔒 已写入私聊专属事实（群聊严格不可见）');
        reloadMember();
      } else {
        showConsoleToast('⚠️ 未写入：' + (r?.reason || '未通过质量门控（4~500 字）'));
      }
    });
  } else if (memUiState.innerTab === 'archive') {
    bindFactRowActions(pane, reloadMember);
    document.getElementById('memArchivedJokesList')?.addEventListener('click', async (ev) => {
      const restoreBtn = ev.target?.closest?.('[data-arch-joke-restore]');
      const delBtn = ev.target?.closest?.('[data-arch-joke-del]');
      const btn = restoreBtn || delBtn;
      if (!btn || btn.disabled) return;
      const curArch = Array.isArray(memUiState.draftArchivedJokes) ? memUiState.draftArchivedJokes : [];
      const idx = Number(restoreBtn ? restoreBtn.dataset.archJokeRestore : delBtn.dataset.archJokeDel);
      if (!Number.isInteger(idx) || idx < 0 || idx >= curArch.length) return;
      btn.disabled = true;
      const targetJoke = curArch[idx];
      const nextArchived = curArch.filter((_, i) => i !== idx);
      const nextJokes = restoreBtn
        ? (memUiState.draftJokes.includes(targetJoke) ? [...memUiState.draftJokes] : [...memUiState.draftJokes, targetJoke])
        : [...memUiState.draftJokes];
      try {
        await persistDraftJokesAndRefresh(
          prof,
          nextJokes,
          restoreBtn ? '↺ 已恢复共同梗' : '🗑 已彻底删除共同梗',
          nextArchived,
        );
      } finally {
        if (btn.isConnected) btn.disabled = false;
      }
    });
    document.getElementById('memRelAddBtn')?.addEventListener('click', async () => {
      const relation = document.getElementById('memRelType')?.value?.trim() || '';
      const targetName = document.getElementById('memRelTargetName')?.value?.trim() || '';
      const targetUid = document.getElementById('memRelTargetUid')?.value?.trim() || '';
      const note = document.getElementById('memRelNote')?.value?.trim() || '';
      if (!relation || (!targetName && !targetUid)) {
        showConsoleToast('⚠️ 请填写关系类型和对方昵称/QQ号');
        return;
      }
      const r = await api('/api/memory-v2/relation', 'POST', { scope: scopeKey, ownerUid: prof.userId, targetUid, targetName, relation, note });
      if (r?.ok) {
        showConsoleToast('✅ 已添加人物关系边');
        void fetchSelectedMemberDetail(prof);
      }
    });
    pane.querySelectorAll('[data-rel-del]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await api('/api/memory-v2/relation-delete', 'POST', { id: Number(btn.dataset.relDel) });
        showConsoleToast('🗑 已移除关系');
        void fetchSelectedMemberDetail(prof);
      });
    });
  } else if (memUiState.innerTab === 'traces') {
    pane.querySelectorAll('[data-trace-sub]').forEach((btn) => {
      btn.addEventListener('click', () => {
        memUiState.tracesSubTab = btn.dataset.traceSub;
        renderMemDetailPane(prof, false);
      });
    });
    document.getElementById('memRefreshDetailBtn')?.addEventListener('click', () => void fetchSelectedMemberDetail(prof));
  } else {
    pane.querySelectorAll('[data-prev-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        memUiState.previewMode = btn.dataset.prevMode;
        renderMemDetailPane(prof, false);
      });
    });
    document.getElementById('memPreviewRunBtn')?.addEventListener('click', () => void runSelectedMemberPreview(prof));
    void runSelectedMemberPreview(prof);
  }

  if (fetchDetail && !detMatches) {
    void fetchSelectedMemberDetail(prof);
  }
}

function ensureMemProfileListDelegation(profList) {
  if (!profList || profList.__memSelectDelegated) return;
  profList.__memSelectDelegated = true;
  profList.addEventListener('click', (ev) => {
    const btn = ev.target?.closest?.('[data-mem-select]');
    if (!btn || !profList.contains(btn)) return;
    const nextKey = btn.dataset.memSelect;
    if (!nextKey) return;
    memUiState.selectedKey = nextKey;
    memUiState.memberDetail = null;
    memUiState.animateNextDetail = true;
    memUiState.animateSubOnly = false;
    profList.querySelectorAll('[data-mem-select]').forEach((itemBtn) => {
      itemBtn.classList.toggle('is-selected', itemBtn.dataset.memSelect === nextKey);
    });
    const visibleProfs = getFilteredMemProfiles();
    const targetProf = visibleProfs.find((item) => profileKey(item) === nextKey);
    if (targetProf) {
      void fetchSelectedMemberDetail(targetProf);
    } else {
      renderMemDetailPane(null, false);
    }
  });
}

function renderMemMemberList({ skipDetailRender = false } = {}) {
  const profList = document.getElementById('memV2ProfileList');
  if (!profList) return;
  ensureMemProfileListDelegation(profList);
  const visible = getFilteredMemProfiles();
  if (!visible.length) {
    profList.__memRenderedSig = '';
    profList.innerHTML = '<div class="mem-empty-hint">当前筛选条件下暂无匹配的群友画像。</div>';
    renderMemDetailPane(null, false);
    return;
  }
  if (!visible.some((p) => profileKey(p) === memUiState.selectedKey)) {
    memUiState.selectedKey = profileKey(visible[0]);
    memUiState.memberDetail = null;
  }
  const nextSig = visible.map((p) => {
    const key = profileKey(p);
    const tagStr = p.tags?.length ? p.tags.slice(0, 3).join(',') : '';
    return `${key}:${memDisplayTitle(p)}:${p.msgCount || 0}:${p.affinity ?? ''}:${p.affinityLocked ? 1 : 0}:${p.factCount || 0}:${p.remark || ''}:${p.isFriend ? 1 : 0}:${p.hasDm ? 1 : 0}:${p.isOwnerMerged ? 1 : 0}:${p.isAffectionMerged ? 1 : 0}:${tagStr}:${(p.summary || '').slice(0, 24)}`;
  }).join('|');
  if (profList.__memRenderedSig === nextSig && profList.children && profList.children.length === visible.length) {
    profList.querySelectorAll('[data-mem-select]').forEach((itemBtn) => {
      itemBtn.classList.toggle('is-selected', itemBtn.dataset.memSelect === memUiState.selectedKey);
    });
    if (!skipDetailRender) renderMemDetailPane(null, true);
    return;
  }
  const prevScrollTop = profList.scrollTop;
  profList.__memRenderedSig = nextSig;
  profList.innerHTML = visible.map((p) => {
    const key = profileKey(p);
    const active = key === memUiState.selectedKey;
    const titleName = memDisplayTitle(p);
    const origNick = cleanRealNick(p.qqNickname) || cleanRealNick(p.nickname);
    const uidText = String(p.userId || '').startsWith('name:') ? '仅昵称' : p.userId;
    const tagStr = p.tags?.length ? p.tags.slice(0, 3).map((t) => `#${t}`).join(' ') : '';
    const snippet = p.summary || tagStr || (p.isFriend && !p.msgCount ? 'QQ 好友（可点击补充公开/私聊印象）' : '暂无摘要与标签，点击右侧可编辑');
    const subParts = [
      p.remark && origNick && p.remark !== origNick ? `昵称:${origNick}` : '',
      uidText,
      memScopeLabel(p),
      p.factCount ? `${p.factCount} 事实` : '',
    ].filter(Boolean);
    return `<button type="button" class="mem-member-item${active ? ' is-selected' : ''}" data-mem-select="${esc(key)}">
      ${renderMemAvatarHtml(p.userId, titleName, false)}
      <div class="mem-member-body">
        <div class="mem-member-top">
          <div class="mem-member-name-row">
            <span class="mem-member-name">${esc(titleName)}</span>
          </div>
          <span class="mem-member-msgcnt">${p.msgCount || 0} 条</span>
        </div>
        <div class="mem-member-badges" style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;margin-top:4px">
          ${renderAffectionBadgeHtml(p.affinity, Boolean(p.affinityLocked), true)}
          ${p.isOwnerMerged ? '<span class="mem-cat-pill apple-badge-amber">👑 互通</span>' : (p.isAffectionMerged ? '<span class="mem-cat-pill apple-badge-blue">🔗 互通</span>' : '')}
          ${p.remark ? '<span class="mem-remark-badge">备注</span>' : ''}
          ${p.isFriend && !p.remark ? '<span class="mem-friend-badge">好友</span>' : ''}
          ${p.hasDm ? '<span class="mem-remark-badge">私聊</span>' : ''}
        </div>
        <div class="mem-member-sub">${esc(subParts.join(' · '))}</div>
        <div class="mem-member-snippet">${esc(snippet)}</div>
      </div>
    </button>`;
  }).join('');
  bindAvatarFallbacks(profList);
  profList.scrollTop = prevScrollTop;
  if (!skipDetailRender) renderMemDetailPane(null, true);
}

function syncMemGroupDropdowns(r) {
  const groupNames = r?.groupNames || {};
  const groupSet = new Set();
  for (const g of (Array.isArray(r?.groups) ? r.groups : [])) {
    const clean = String(g || '').replace(/\D/g, '');
    if (clean) groupSet.add(clean);
  }
  for (const p of (Array.isArray(r?.profiles) ? r.profiles : [])) {
    if (p?.groupId) groupSet.add(String(p.groupId));
  }
  const groups = [...groupSet];
  const labelForGroup = (g) => {
    if (g === 'private') return '私聊好友';
    return groupNames[g] ? `${groupNames[g]} (${g})` : `群 ${g}`;
  };

  const gSel = document.getElementById('memGroupFilter');
  const groupSig = groups.map((g) => `${g}:${labelForGroup(g)}`).join('|');
  if (gSel) {
    const cur = memUiState.groupId;
    if (gSel.__memOptsSig !== groupSig) {
      gSel.__memOptsSig = groupSig;
      gSel.innerHTML = `<option value="">全部范围 (${groups.length})</option>` + groups.map((g) => `<option value="${esc(g)}">${esc(labelForGroup(g))}</option>`).join('');
    }
    gSel.value = groups.includes(cur) ? cur : '';
    memUiState.groupId = gSel.value;
  }

  const eSel = document.getElementById('memEventsGroupFilter');
  if (eSel) {
    const curE = memUiState.eventsGroup;
    if (eSel.__memOptsSig !== groupSig) {
      eSel.__memOptsSig = groupSig;
      eSel.innerHTML = `<option value="">全部范围</option>` + groups.map((g) => `<option value="${esc(g)}">${esc(labelForGroup(g))}</option>`).join('');
    }
    eSel.value = groups.includes(curE) ? curE : '';
    memUiState.eventsGroup = eSel.value;
  }
}

async function refreshSqliteMemoryOverview({ skipDetailRender = false } = {}) {
  if (typeof loadSemanticAuxPanel === 'function') void loadSemanticAuxPanel();
  if (typeof loadMemIdentityLinksPanel === 'function') void loadMemIdentityLinksPanel();
  const profList = document.getElementById('memV2ProfileList');
  const factList = document.getElementById('memV2FactList');
  if (!profList && !factList) return;
  try {
    const qs = new URLSearchParams();
    if (memUiState.factsQuery) {
      qs.set('q', memUiState.factsQuery);
      if (memUiState.selectedGroupScope) qs.set('scope', memUiState.selectedGroupScope);
    }
    const url = '/api/memory-v2/overview' + (qs.toString() ? `?${qs.toString()}` : '');
    const r = await api(url);
    if (!r || !r.ok) return;
    memUiState.overview = r;
    const c = r.counts || {};
    const rawList = Array.isArray(r.profiles) ? r.profiles : [];
    const totalVisibleProfiles = rawList.length ? mergeProfilesByUser(rawList).length : (c.l2 || 0);
    const setBold = (id, label, val) => {
      const el = document.getElementById(id);
      if (el) el.innerHTML = `${label} <b>${val}</b>`;
    };
    setBold('memV2CountL0', '事件', c.l0 || 0);
    setBold('memV2CountL1', '事实', c.l1 || 0);
    setBold('memV2CountL2', '画像', c.l2 || 0);
    setBold('memV2CountDm', '私聊', c.dmProfiles || 0);
    setBold('memV2CountArch', '归档', c.archived || 0);

    const navCnt = document.getElementById('navMemoryCount');
    if (navCnt) navCnt.textContent = String(totalVisibleProfiles);
    const uCnt = document.getElementById('memTabUsersCnt');
    const aCnt = document.getElementById('memTabAffectionCnt');
    const fCnt = document.getElementById('memTabFactsCnt');
    const cCnt = document.getElementById('memTabConflictsCnt');
    const eCnt = document.getElementById('memTabEventsCnt');
    const sCnt = document.getElementById('memTabStarmapCnt');
    const v20Cnt = document.getElementById('memTabV20Cnt');
    const wCnt = document.getElementById('memTabWikiCnt');
    const dCnt = document.getElementById('memTabDlqCnt');
    if (uCnt) uCnt.textContent = String(totalVisibleProfiles);
    if (aCnt) aCnt.textContent = String(c.l2 || totalVisibleProfiles);
    if (fCnt) fCnt.textContent = String(c.l1 || 0);
    if (cCnt) {
      cCnt.textContent = String(c.conflicts || 0);
      cCnt.classList.toggle('is-warn', (c.conflicts || 0) > 0);
    }
    if (eCnt) eCnt.textContent = String(c.l0 || 0);
    if (sCnt) sCnt.textContent = String((totalVisibleProfiles || 0) + (c.l1 || 0));
    if (v20Cnt) {
      const totalV20 = c.v20Total ?? ((Number(c.selfFacts) || 0) + (Number(c.openPromises) || 0) + (Number(c.specialDays) || 0));
      v20Cnt.textContent = String(totalV20);
    }
    if (wCnt && c.wikiPages !== undefined) wCnt.textContent = String(c.wikiPages || 0);
    if (dCnt && c.dlqPending !== undefined) {
      dCnt.textContent = String(c.dlqPending || 0);
      dCnt.classList.toggle('is-warn', (c.dlqPending || 0) > 0);
    }

    const perf = document.getElementById('memRecallPerf');
    const stats = r.recallPerformance;
    if (perf && stats) {
      const rate = stats.embedQueries ? Math.round(100*stats.cacheHits/stats.embedQueries)+'%' : '—';
      perf.textContent = `异步召回（含向量等待，最近 ${stats.samples} 次）P50 ${stats.p50} ms · P95 ${stats.p95} ms`
        + ` ｜ 本次启动以来 · 查询缓存命中 ${rate} · 向量超时 ${stats.expired} · 历史候选 ${stats.historical} · 扫描降级 ${stats.scanFallbacks}`
        + ` · 注入 ${stats.delivered} 条（含原话 ${stats.quoted}）· 重复抑制 ${stats.suppressed} · 日志丢弃 ${stats.traceDrops}`;
    }
    const sleepEl = document.getElementById('memV2SleepInfo');
    if (sleepEl) {
      const wmTip = c.watermarks ? ` · 增量水位会话 ${c.watermarks}` : '';
      const supTip = c.superseded ? ` · 已取代旧条 ${c.superseded}` : '';
      sleepEl.textContent = r.lastSleep
        ? `上次 Sleep 整理：${new Date(r.lastSleep.ran_at).toLocaleString('zh-CN', { hour12: false })}（合并 ${r.lastSleep.merged_facts} · 清理 ${r.lastSleep.pruned_facts} · 画像 ${r.lastSleep.updated_profiles}${wmTip}${supTip}）`
        : '尚未运行过夜间整理（默认凌晨 03:30 按水位增量整理并生成日常纪要）';
    }
    syncMemGroupDropdowns(r);
    renderMemMemberList({ skipDetailRender });
    if (memUiState.topTab === 'affection') void loadMemAffectionTab();
    if (memUiState.topTab === 'groups') void loadMemGroupTab();
    if (memUiState.topTab === 'conflicts') void loadMemConflictsTab();
    if (memUiState.topTab === 'events') void loadRawEventsTimeline();
    if (memUiState.topTab === 'starmap') {
      const sinceStarMs = Date.now() - (Number(memStarmapState.lastLoadedAt) || 0);
      if (!memStarmapState.inFlight && (!memStarmapState.nodes.length || sinceStarMs >= 1800)) {
        void loadMemStarmapTab({ softRefresh: memStarmapState.nodes.length > 0 });
      }
    }
    if (memUiState.topTab === 'v20' && typeof loadMemV20Tab === 'function') void loadMemV20Tab();
    if (memUiState.topTab === 'wiki') void loadMemWikiTab();
    if (memUiState.topTab === 'dlq') void loadMemDlqTab();
  } catch {}
}

async function loadMemAffectionTab({ fillConfig = false } = {}) {
  const wrap = document.getElementById('affTableWrap');
  if (!wrap) return;
  const seq = ++memAffReqSeq;
  try {
    const qs = new URLSearchParams();
    if (memUiState.affGroupId) qs.set('groupId', memUiState.affGroupId);
    if (memUiState.affStageFilter) qs.set('stage', memUiState.affStageFilter);
    if (memUiState.affLockedOnly) qs.set('locked', '1');
    if (memUiState.affSearch.trim()) qs.set('q', memUiState.affSearch.trim());
    const r = await api('/api/memory-v2/affection' + (qs.toString() ? `?${qs.toString()}` : ''));
    if (seq !== memAffReqSeq || !r?.ok) return;
    memUiState.affData = r;

    // 同步群下拉框
    const gSel = document.getElementById('affGroupFilter');
    if (gSel) {
      const gNames = r.groupNames || {};
      const groups = [...new Set(['private', ...(Array.isArray(r.groups) ? r.groups.map(String) : [])])];
      gSel.innerHTML = '<option value="">全部范围</option>' + groups.map((g) => {
        const lbl = g === 'private' ? '私聊好友' : (gNames[g] ? `${gNames[g]} (${g})` : `群 ${g}`);
        return `<option value="${esc(g)}">${esc(lbl)}</option>`;
      }).join('');
      gSel.value = groups.includes(memUiState.affGroupId) ? memUiState.affGroupId : '';
    }

    // 仅首次或显式刷新时填充阻尼参数表单，防止搜索/切群冲掉用户未保存的编辑
    if (fillConfig || !memAffConfigLoaded) {
      const ac = r.config || {};
      const setChk = (id, v) => { const el = document.getElementById(id); if (el) el.checked = Boolean(v); };
      const setVal = (id, v) => { const el = document.getElementById(id); if (el && v !== undefined) el.value = String(v); };
      setChk('affCfgEnabled', ac.enabled !== false);
      setChk('affCfgLlmEval', ac.llmEvalEnabled !== false);
      setChk('affCfgInjectStyle', ac.injectPromptStyle !== false);
      setChk('affCfgAutoBg', ac.autoBackgroundEval === true);
      setChk('affCfgMergeOwner', ac.mergeOwnerAffection !== false);
      setChk('affCfgMergeAllUsers', ac.mergeAllUserAffection !== false);
      setChk('affCfgMoodLink', ac.moodLinkEnabled !== false);
      setChk('affCfgAntiSpam', ac.antiSpamDiminish !== false);
      setChk('affCfgDecayEnabled', ac.decayEnabled !== false);
      setVal('affCfgHighThreshold', ac.highDamperThreshold ?? 40);
      setVal('affCfgHighMultiplier', ac.highDamperMultiplier ?? 0.5);
      setVal('affCfgSpiralLimit', ac.negativeSpiralLimit ?? 2);
      setVal('affCfgDailyMaxDrop', ac.dailyMaxDrop ?? 12);
      setVal('affCfgWarmupCap', ac.passiveWarmupCap ?? 24);
      setVal('affCfgDecayGraceDays', ac.decayGraceDays ?? 7);
      setVal('affCfgDecayDailyRate', ac.decayDailyRate ?? 0.35);
      setVal('affCfgDecayFloor', ac.decayFloor ?? 20);
      memAffConfigLoaded = true;
    }

    // 渲染六级关系分布筛选条
    const sc = r.stageCounts || {};
    const stageBar = document.getElementById('affStageBar');
    if (stageBar) {
      const allActive = !memUiState.affStageFilter && !memUiState.affLockedOnly;
      const pills = [
        `<button type="button" class="mem-filter-pill${allActive ? ' is-active' : ''}" data-aff-stage="">全部 (${sc.total || 0})</button>`,
        ...AFF_UI_STAGES.map((st) => {
          const isAct = memUiState.affStageFilter === st.key && !memUiState.affLockedOnly;
          return `<button type="button" class="mem-filter-pill${isAct ? ' is-active' : ''}" data-aff-stage="${st.key}" title="${esc(st.range)}：${esc(st.hint)}">${st.icon} ${esc(st.label)} (${sc[st.key] || 0})</button>`;
        }),
        `<button type="button" class="mem-filter-pill${memUiState.affLockedOnly ? ' is-active' : ''}" data-aff-locked="1">🔒 已锁定 (${sc.locked || 0})</button>`,
      ];
      if (patchHtmlIfChanged(stageBar, pills.join(''))) {
        stageBar.querySelectorAll('[data-aff-stage]').forEach((btn) => {
          btn.addEventListener('click', () => {
            memUiState.affLockedOnly = false;
            memUiState.affStageFilter = btn.dataset.affStage || '';
            void loadMemAffectionTab();
          });
        });
        stageBar.querySelector('[data-aff-locked]')?.addEventListener('click', () => {
          memUiState.affLockedOnly = !memUiState.affLockedOnly;
          if (memUiState.affLockedOnly) memUiState.affStageFilter = '';
          void loadMemAffectionTab();
        });
      }
    }

    // 渲染 MaiBot 风格好感度管理表格
    const profs = Array.isArray(r.profiles) ? r.profiles : [];
    if (!profs.length) {
      patchHtmlIfChanged(wrap, '<div class="mem-empty-hint">当前筛选条件下暂无成员好感度条目。</div>');
    } else {
      const rowsHtml = profs.map((p, idx) => {
        const title = memDisplayTitle(p);
        let scopeText = memScopeLabel(p);
        let scopeTitle = '';
        if (Array.isArray(p.mergedScopes) && p.mergedScopes.length > 1) {
          const hasPrivate = p.mergedScopes.some((s) => s.groupId === 'private');
          const groupCnt = p.mergedScopes.filter((s) => s.groupId !== 'private').length;
          if (hasPrivate && groupCnt > 0) {
            scopeText = `私聊 + ${groupCnt}个群`;
          } else if (groupCnt > 1) {
            scopeText = `${groupCnt}个群互通`;
          }
          scopeTitle = p.mergedScopes.map((s) => (s.groupId === 'private' ? '私聊好友' : `${s.name} (${s.groupId})`)).join('、');
        }
        const score = Math.min(100, Math.max(-20, Math.round((Number(p.affinity) || 0) * 10) / 10));
        const trustScore = Math.min(100, Math.max(0, Math.round((Number(p.trust) || 0) * 10) / 10));
        const intimacyScore = Math.min(100, Math.max(0, Math.round((Number(p.intimacy) || 0) * 10) / 10));
        const comp = p.compositeProfile && p.compositeProfile.label ? p.compositeProfile : null;
        const stObj = resolveAffectionStageUi(score);
        const barPct = computeAffBarPctUi(score);
        const rowId = `affRow_${idx}`;
        const impTag = p.activeImprint && p.activeImprint.label
          ? `<span class="mem-cat-pill apple-badge-pink">🫧 ${esc(p.activeImprint.label)}</span>`
          : '';
        return `<tr data-aff-gid="${esc(p.groupId)}" data-aff-uid="${esc(p.userId)}" data-aff-nick="${esc(title)}" id="${rowId}">
          <td style="min-width:170px">
            <div style="display:flex;align-items:center;gap:8px">
              ${renderMemAvatarHtml(p.userId, title, false)}
              <div style="min-width:0">
                <div style="font-weight:600;display:flex;align-items:center;gap:4px;flex-wrap:wrap">${esc(title)}${p.isOwnerMerged ? '<span class="mem-cat-pill apple-badge-amber">👑 合并互通</span>' : (p.isAffectionMerged ? '<span class="mem-cat-pill apple-badge-blue">🔗 跨群互通</span>' : '')}</div>
                <div class="meta"${scopeTitle ? ` title="已合并作用域：${esc(scopeTitle)}"` : ''}>${esc(p.userId)} · ${esc(scopeText)}${Number(p.streakDays) >= 2 ? ` · 🔥${Number(p.streakDays)}天` : ''}</div>
                ${impTag ? `<div style="margin-top:2px">${impTag}</div>` : ''}
              </div>
            </div>
          </td>
          <td style="min-width:135px" data-aff-cell-badge>
            <div>${renderAffectionBadgeHtml(score, Boolean(p.affinityLocked), true)}</div>
            <div class="meta" style="margin-top:3px">${comp ? `${comp.icon || ''} ${esc(comp.label)} · ` : ''}信任 ${trustScore} · 亲密 ${intimacyScore}</div>
          </td>
          <td style="min-width:265px">
            <div style="display:flex;align-items:center;gap:6px">
              <input type="range" class="lg-slider" min="-20" max="100" step="0.5" value="${score}" data-aff-slider style="flex:1;min-width:100px">
              <input type="number" min="-20" max="100" step="0.5" value="${score}" data-aff-num style="width:66px">
            </div>
            <div style="display:flex;align-items:center;gap:6px;margin-top:4px;flex-wrap:wrap">
              <label class="meta">信任 <input type="number" min="0" max="100" step="0.5" value="${trustScore}" data-aff-trust style="width:54px"></label>
              <label class="meta">亲密 <input type="number" min="0" max="100" step="0.5" value="${intimacyScore}" data-aff-intimacy style="width:54px"></label>
            </div>
            <div style="height:5px;border-radius:999px;background:rgba(148,163,184,0.2);overflow:hidden;margin-top:4px">
              <div data-aff-bar style="height:100%;width:${barPct}%;background:${stObj.color}"></div>
            </div>
          </td>
          <td style="min-width:130px">
            <input type="text" value="${esc(p.affinityNote || '')}" data-aff-note placeholder="备注/原因(可选)" style="width:100%">
          </td>
          <td style="white-space:nowrap">
            <div class="row" style="gap:4px;flex-wrap:nowrap">
              <button type="button" class="small" data-aff-lock-btn data-locked="${p.affinityLocked ? '1' : '0'}" title="锁定后跳过一切 AI 自动加减分">${p.affinityLocked ? '🔒 已锁' : '🔓 锁定'}</button>
              <button type="button" class="small primary" data-aff-save-btn>💾 保存</button>
              <button type="button" class="small" data-aff-eval-btn title="由 AI 结合近期聊天记录评估好感">✨ AI评估</button>
              <button type="button" class="small" data-aff-jump-btn title="跳转到该成员完整记忆档案">📂</button>
            </div>
          </td>
        </tr>`;
      }).join('');
      const nextTableHtml = `<table class="table"><thead><tr><th>成员 / 作用域</th><th>三维关系画像</th><th>好感 / 信任 / 亲密调整</th><th>备注</th><th>锁定与操作</th></tr></thead><tbody>${rowsHtml}</tbody></table>`;
      if (patchHtmlIfChanged(wrap, nextTableHtml)) {
        bindAvatarFallbacks(wrap);
        if (typeof upgradeLgGlassSliders === 'function') upgradeLgGlassSliders(wrap);

        wrap.querySelectorAll('tr[data-aff-uid]').forEach((tr) => {
        const gid = tr.dataset.affGid;
        const uid = tr.dataset.affUid;
        const nick = tr.dataset.affNick;
        const sl = tr.querySelector('[data-aff-slider]');
        const num = tr.querySelector('[data-aff-num]');
        const trustInp = tr.querySelector('[data-aff-trust]');
        const intInp = tr.querySelector('[data-aff-intimacy]');
        const noteInp = tr.querySelector('[data-aff-note]');
        const badgeCell = tr.querySelector('[data-aff-cell-badge]');
        const barEl = tr.querySelector('[data-aff-bar]');
        const lockBtn = tr.querySelector('[data-aff-lock-btn]');

        const syncRowVisual = (val) => {
          const s = Math.min(100, Math.max(-20, Math.round((Number(val) || 0) * 10) / 10));
          const st = resolveAffectionStageUi(s);
          const lockedNow = lockBtn?.dataset.locked === '1';
          if (badgeCell) {
            const firstDiv = badgeCell.querySelector('div');
            if (firstDiv) firstDiv.innerHTML = renderAffectionBadgeHtml(s, lockedNow, true);
          }
          if (barEl) {
            barEl.style.width = `${computeAffBarPctUi(s)}%`;
            barEl.style.background = st.color;
          }
        };
        sl?.addEventListener('input', () => { if (num) num.value = sl.value; syncRowVisual(sl.value); });
        num?.addEventListener('input', () => { if (sl) sl.value = num.value; syncRowVisual(num.value); });

        lockBtn?.addEventListener('click', async () => {
          lockBtn.disabled = true;
          const nextLocked = lockBtn.dataset.locked !== '1';
          try {
            const resp = await api('/api/memory-v2/affection/set', 'POST', {
              groupId: gid,
              userId: uid,
              nickname: nick,
              locked: nextLocked,
              note: noteInp?.value?.trim(),
              reason: nextLocked ? '好感度面板一键锁定' : '好感度面板解除锁定',
            });
            if (resp?.ok) {
              showConsoleToast(nextLocked ? `🔒 已锁定「${nick}」的好感度条目` : `🔓 已解锁「${nick}」的好感度条目`);
              await loadMemAffectionTab();
              void refreshSqliteMemoryOverview();
            }
          } finally {
            lockBtn.disabled = false;
          }
        });

        tr.querySelector('[data-aff-save-btn]')?.addEventListener('click', async function () {
          this.disabled = true;
          try {
            const scoreVal = Number(num?.value ?? 0);
            const trustVal = Number(trustInp?.value ?? 0);
            const intimacyVal = Number(intInp?.value ?? 0);
            const noteVal = noteInp?.value?.trim() || '';
            const resp = await api('/api/memory-v2/affection/set', 'POST', {
              groupId: gid,
              userId: uid,
              nickname: nick,
              affinity: scoreVal,
              trust: trustVal,
              intimacy: intimacyVal,
              note: noteVal,
              reason: noteVal || '好感度表格手动改分',
            });
            if (resp?.ok) {
              showConsoleToast(`💗 已保存「${nick}」好感度：${resp.afterScore}【${resp.stage?.label || ''}】`);
              await loadMemAffectionTab();
              void refreshSqliteMemoryOverview();
            } else {
              showConsoleToast('❌ ' + (resp?.error || '保存失败'));
            }
          } finally {
            this.disabled = false;
          }
        });

        tr.querySelector('[data-aff-eval-btn]')?.addEventListener('click', async function () {
          this.disabled = true;
          const orig = this.textContent;
          this.textContent = '⏳…';
          try {
            const resp = await api('/api/memory-v2/affection/eval', 'POST', { groupId: gid, userId: uid });
            if (resp?.ok && resp.result) {
              const sign = (resp.result.appliedDelta || 0) > 0 ? '+' : '';
              const damp = resp.result.damped && resp.result.damperNote ? ` [${resp.result.damperNote}]` : '';
              showConsoleToast(`✨ ${nick}: ${resp.result.beforeScore} → ${resp.result.afterScore} (${sign}${resp.result.appliedDelta || 0})${damp} · ${resp.evaluation?.reason || ''}`);
              await loadMemAffectionTab();
              void refreshSqliteMemoryOverview();
            } else {
              showConsoleToast('⚠️ ' + (resp?.error || 'AI 评估未完成'));
            }
          } finally {
            this.disabled = false;
            this.textContent = orig;
          }
        });

        tr.querySelector('[data-aff-jump-btn]')?.addEventListener('click', () => {
          const targetGid = String(gid || '');
          memUiState.groupId = targetGid;
          const gSel = document.getElementById('memGroupFilter');
          if (gSel) gSel.value = targetGid;
          memUiState.filter = 'all';
          memUiState.selectedKey = `${targetGid}:${uid}`;
          memUiState.memberDetail = null;
          setMemTopTab('users');
          renderMemMemberList();
        });
        });
      }
    }

    // 渲染最近好感度变动与阻尼防崩日志
    const logsBox = document.getElementById('affRecentLogsList');
    const logs = Array.isArray(r.recentLogs) ? r.recentLogs : [];
    if (logsBox) {
      patchHtmlIfChanged(logsBox, logs.length
        ? logs.map((lg) => {
          const sign = lg.appliedDelta > 0 ? '+' : '';
          const rawDiff = lg.damped ? ` <span class="meta">（原始 ${lg.rawDelta > 0 ? '+' : ''}${lg.rawDelta}）</span>` : '';
          const dampPill = lg.damped && lg.damperNote
            ? `<span class="mem-cat-pill apple-badge-emerald">🛡️ ${esc(lg.damperNote)}</span> `
            : (lg.damperNote ? `<span class="mem-cat-pill">${esc(lg.damperNote)}</span> ` : '');
          return `<div class="mem-event-row">
            <div style="flex:1;min-width:0">
              <div><b>${esc(lg.nickname || lg.userId)}</b> · ${renderAffectionBadgeHtml(lg.afterScore, false, false)} <b>${lg.beforeScore} → ${lg.afterScore}</b> (${sign}${lg.appliedDelta})${rawDiff} ${dampPill}</div>
              <div class="meta">${formatMemTime(lg.createdAt)} · 来源:${esc(lg.source)} · ${esc(lg.scope)} · ${esc(lg.reason || '—')}</div>
            </div>
          </div>`;
        }).join('')
        : '<div class="mem-empty-hint">暂无好感度变动记录，对话触发动态评分或手动改分后将在此显示。</div>');
    }
  } catch {}
}

// ── 猫的记忆 · 喵星羁绊与记忆图谱（零依赖 Canvas · 分群扇区防缠绕 · 闲时 0% CPU） ──
const memStarmapState = {
  reqSeq: 0,
  targetValue: '',
  search: '',
  layers: {
    peopleOnly: false,
    coreFactsOnly: false,
    hideResonance: false,
  },
  avatarImgs: new Map(),
  nodes: [],
  edges: [],
  nodeById: new Map(),
  neighborsById: new Map(),
  bgStars: [],
  nebulae: [],
  panX: 0,
  panY: 0,
  scale: 0.65,
  camMode: 'idle',
  targetScale: 0.65,
  logScaleVel: 0,
  zoomAnchorSx: 0,
  zoomAnchorSy: 0,
  zoomAnchorWx: 0,
  zoomAnchorWy: 0,
  targetPanX: 0,
  targetPanY: 0,
  panVelX: 0,
  panVelY: 0,
  scaleVel: 0,
  width: 720,
  height: 500,
  hoveredId: '',
  selectedId: '',
  pressedId: '',
  activeFocusId: '',
  focusMix: 0,
  inspectorModeSig: '',
  lastGraphSig: '',
  lastLoadedAt: 0,
  inFlight: false,
  ripples: [],
  meteors: [],
  nextMeteorAt: 0,
  lastAmbientDrawMs: 0,
  edgePulseOriginId: '',
  edgePulseAt: 0,
  lastTickMs: 0,
  dragNode: null,
  panning: false,
  dragStartX: 0,
  dragStartY: 0,
  movedDuringDrag: false,
  rafId: 0,
  simStepsLeft: 0,
  boundEvents: false,
};

function formatMemClarityBadgeHtml(item) {
  if (!item || typeof item !== 'object') return '';
  const tier = String(item.clarityTier || '').toLowerCase();
  const retPct = Number.isFinite(Number(item.retentionScore))
    ? Math.round(Number(item.retentionScore) * 100)
    : null;
  const pctTip = retPct !== null ? `（保留度 ${retPct}%）` : '';
  const pills = [];
  if (tier === 'vivid') {
    pills.push(`<span class="mem-clarity-pill is-vivid" title="鲜明记忆${pctTip}：提示词完整无损注入">✨ 鲜明</span>`);
  } else if (tier === 'clear') {
    pills.push(`<span class="mem-clarity-pill is-clear" title="清晰记忆${pctTip}：提示词完整无损注入">💎 清晰</span>`);
  } else if (tier === 'fuzzy') {
    pills.push(`<span class="mem-clarity-pill is-fuzzy" title="模糊印象${pctTip}：折叠末尾细节，猫猫主动 lookup 回想命中后恢复鲜明">🌫️ 模糊</span>`);
  } else if (tier === 'trace') {
    pills.push(`<span class="mem-clarity-pill is-trace" title="记忆残影${pctTip}：仅留主题线索，猫猫主动 lookup 回想命中后恢复鲜明">🕯️ 残影</span>`);
  }
  if (item.firstEraProtected) {
    pills.push('<span class="mem-clarity-pill is-first-era" title="主人初遇 30 天纪念保护：免于夜间 Sleep 降权与清理">🌱 初遇保护</span>');
  }
  return pills.join(' ');
}

function pauseMemStarmapLoop() {
  if (memStarmapState.rafId) {
    cancelAnimationFrame(memStarmapState.rafId);
    memStarmapState.rafId = 0;
  }
  memStarmapState.simStepsLeft = 0;
  memStarmapState.camMode = 'idle';
  memStarmapState.logScaleVel = 0;
  memStarmapState.panVelX = 0;
  memStarmapState.panVelY = 0;
  memStarmapState.scaleVel = 0;
  memStarmapState.lastTickMs = 0;
}

function starmapNowMs() {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return typeof Date !== 'undefined' ? Date.now() : 0;
}

function syncStarmapZoomReadout() {
  const btn = document.getElementById('memStarmapZoomReadout');
  if (btn) {
    const nextText = `${Math.round((Number(memStarmapState.scale) || 1) * 100)}%`;
    if (btn.textContent !== nextText) btn.textContent = nextText;
  }
}

function readMemStarmapCanvasCssSize(canvas, fallbackW = 720, fallbackH = 500) {
  const cw = Number(canvas?.clientWidth) || 0;
  const ch = Number(canvas?.clientHeight) || 0;
  if (cw > 0 && ch > 0) {
    return { w: Math.round(cw), h: Math.round(ch) };
  }
  const rect = typeof canvas?.getBoundingClientRect === 'function'
    ? canvas.getBoundingClientRect()
    : { width: fallbackW, height: fallbackH };
  return {
    w: Math.round(rect.width || fallbackW),
    h: Math.round(rect.height || fallbackH),
  };
}

function isStarmapNodeVisible(nd) {
  if (!nd) return false;
  if (memStarmapState.layers.peopleOnly && (nd.type === 'fact' || nd.type === 'wiki')) return false;
  if (memStarmapState.layers.coreFactsOnly && nd.type === 'fact') {
    if ((Number(nd.importance) || 3) < 4 && !nd.noInject) return false;
  }
  return true;
}

function isStarmapEdgeVisible(e) {
  if (!e) return false;
  if (memStarmapState.layers.hideResonance && e.kind === 'shared_topic') return false;
  const s = memStarmapState.nodeById.get(e.source);
  const t = memStarmapState.nodeById.get(e.target);
  return isStarmapNodeVisible(s) && isStarmapNodeVisible(t);
}

function ensureStarmapAvatarImage(uid) {
  const rawUid = String(uid || '').trim();
  if (!/^\d{5,12}$/.test(rawUid)) return null;
  const cur = memStarmapState.avatarImgs.get(rawUid);
  if (cur === 'LOADING' || cur === 'ERR') return null;
  if (cur && cur.complete && cur.naturalWidth > 0) return cur;

  const dataUri = memAvatarDataUriCache.get(rawUid);
  if (dataUri === 'ERR') {
    memStarmapState.avatarImgs.set(rawUid, 'ERR');
    return null;
  }
  if (window.__CAT_SIDECAR__?.mcpApp && !dataUri) return null;

  memStarmapState.avatarImgs.set(rawUid, 'LOADING');
  const img = new Image();
  img.decoding = 'async';
  img.onload = () => {
    memStarmapState.avatarImgs.set(rawUid, img);
    if (memUiState.topTab === 'starmap') drawMemStarmapFrame();
  };
  img.onerror = () => {
    memStarmapState.avatarImgs.set(rawUid, 'ERR');
  };
  img.src = dataUri || `/api/memory-v2/avatar?uid=${encodeURIComponent(rawUid)}`;
  return null;
}

function buildMemStarmapBgStars(w, h) {
  const count = Math.min(78, Math.max(44, Math.round((w * h) / 6400)));
  const stars = [];
  let seed = 0x51f15e;
  const nextRand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0xffffffff;
  };
  const paletteDark = [
    '248, 250, 252',
    '186, 230, 253',
    '233, 213, 255',
    '253, 230, 138',
    '199, 210, 254',
  ];
  const paletteLight = [
    '37, 99, 235',
    '124, 58, 237',
    '2, 132, 199',
    '217, 119, 6',
    '219, 39, 119',
  ];
  for (let i = 0; i < count; i += 1) {
    const tierRoll = nextRand();
    const depth = tierRoll < 0.54 ? 0.05 : (tierRoll < 0.86 ? 0.13 : 0.24);
    const bright = tierRoll >= 0.955;
    const pIdx = Math.floor(nextRand() * paletteDark.length);
    const rgbDark = paletteDark[pIdx] || paletteDark[0];
    const rgbLight = paletteLight[pIdx] || paletteLight[0];
    const driftSpeed = (2.1 + nextRand() * 3.2) * (0.32 + depth * 1.8);
    const driftAng = -0.34 + (nextRand() - 0.5) * 0.22;
    stars.push({
      x: nextRand() * w,
      y: nextRand() * h,
      r: bright ? (1.42 + nextRand() * 0.78) : (0.72 + nextRand() * (depth > 0.12 ? 0.92 : 0.62)),
      a: bright ? (0.74 + nextRand() * 0.20) : (0.24 + nextRand() * 0.44),
      depth,
      bright,
      rgb: rgbDark,
      rgbLight,
      vx: Math.cos(driftAng) * driftSpeed,
      vy: Math.sin(driftAng) * driftSpeed,
      swayAmp: 0.75 + nextRand() * 1.5,
      phase: nextRand() * Math.PI * 2,
      speed: 0.42 + nextRand() * 0.72,
    });
  }
  memStarmapState.bgStars = stars;
  memStarmapState.nebulae = [
    {
      rx: 0.22, ry: 0.26, rad: 0.48, freq: 0.21, phase: 0.4,
      c0: 'rgba(56, 189, 248, 0.15)', c1: 'rgba(30, 64, 175, 0.05)',
      l0: 'rgba(56, 189, 248, 0.20)', l1: 'rgba(99, 102, 241, 0.06)',
    },
    {
      rx: 0.78, ry: 0.34, rad: 0.52, freq: 0.17, phase: 2.3,
      c0: 'rgba(139, 92, 246, 0.18)', c1: 'rgba(88, 28, 135, 0.05)',
      l0: 'rgba(168, 85, 247, 0.17)', l1: 'rgba(139, 92, 246, 0.05)',
    },
    {
      rx: 0.48, ry: 0.80, rad: 0.44, freq: 0.25, phase: 4.2,
      c0: 'rgba(236, 72, 153, 0.10)', c1: 'rgba(245, 158, 11, 0.03)',
      l0: 'rgba(244, 114, 182, 0.14)', l1: 'rgba(251, 191, 36, 0.04)',
    },
  ];
}

function resolveNodeHomeGroupId(nd) {
  if (nd.groupId) return String(nd.groupId);
  const sc = String(nd.scope || '');
  if (sc === 'global') return 'global';
  const gm = /^(?:(?:qq|wechat):)?group:(\d+)/i.exec(sc);
  if (gm) return sc.toLowerCase().startsWith('wechat:') ? `wechat:${gm[1]}` : gm[1];
  if (/^(?:(?:qq|wechat):)?private:/i.test(sc)) return sc.toLowerCase().startsWith('wechat:') ? 'wechat:private' : 'private';
  return '';
}

function computeStarmapGroupOrbitRadius(memberCount) {
  return Math.min(270, Math.max(115, Math.ceil((Math.max(1, Number(memberCount) || 1) * 40) / (Math.PI * 2))));
}

function computeMemStarmapFitBox(padding = 44) {
  const w = memStarmapState.width || 720;
  const h = memStarmapState.height || 500;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let count = 0;
  for (const nd of memStarmapState.nodes) {
    if (!isStarmapNodeVisible(nd)) continue;
    const r = Number(nd.radius) || 6;
    minX = Math.min(minX, nd.x - r - 18);
    minY = Math.min(minY, nd.y - r - 18);
    maxX = Math.max(maxX, nd.x + r + 18);
    maxY = Math.max(maxY, nd.y + r + 22);
    count += 1;
  }
  if (!count || !Number.isFinite(minX)) {
    return { scale: 0.65, panX: 0, panY: 0 };
  }
  const boxW = Math.max(120, maxX - minX);
  const boxH = Math.max(120, maxY - minY);
  const fitScale = Math.min(0.65, Math.max(0.36, Math.min((w - padding * 2) / boxW, (h - padding * 2) / boxH)));
  return {
    scale: fitScale,
    panX: w * 0.5 - ((minX + maxX) * 0.5) * fitScale,
    panY: h * 0.5 - ((minY + maxY) * 0.5) * fitScale,
  };
}

function fitMemStarmapToView(padding = 44) {
  const fit = computeMemStarmapFitBox(padding);
  memStarmapState.scale = fit.scale;
  memStarmapState.panX = fit.panX;
  memStarmapState.panY = fit.panY;
  memStarmapState.targetScale = fit.scale;
  memStarmapState.targetPanX = fit.panX;
  memStarmapState.targetPanY = fit.panY;
  memStarmapState.camMode = 'idle';
  memStarmapState.logScaleVel = 0;
  memStarmapState.panVelX = 0;
  memStarmapState.panVelY = 0;
  memStarmapState.scaleVel = 0;
  syncStarmapZoomReadout();
}

function stepMemStarmapPhysics(alpha = 0.25) {
  const nodes = memStarmapState.nodes;
  const edges = memStarmapState.edges;
  const nLen = nodes.length;
  if (nLen <= 1) return;
  const cx = memStarmapState.width * 0.5;
  const cy = memStarmapState.height * 0.5;

  const relDeg = new Map();
  for (const e of edges) {
    if (e.kind !== 'relation' || !isStarmapEdgeVisible(e)) continue;
    relDeg.set(e.source, (relDeg.get(e.source) || 0) + 1);
    relDeg.set(e.target, (relDeg.get(e.target) || 0) + 1);
  }

  // 1. 分层径向与锚点约束（防止关系线或外围毛球把成员拉向中心塌缩）
  for (let i = 0; i < nLen; i += 1) {
    const a = nodes[i];
    if (a === memStarmapState.dragNode || !isStarmapNodeVisible(a)) continue;
    if (a.type === 'group') {
      const ax = Number.isFinite(a.anchorX) ? a.anchorX : cx;
      const ay = Number.isFinite(a.anchorY) ? a.anchorY : cy;
      a.vx += (ax - a.x) * 0.08 * alpha;
      a.vy += (ay - a.y) * 0.08 * alpha;
    } else if (a.type === 'member') {
      const homeHub = a.homeHubId ? memStarmapState.nodeById.get(a.homeHubId) : null;
      const hx = homeHub ? homeHub.x : (Number.isFinite(a.anchorX) ? a.anchorX : cx);
      const hy = homeHub ? homeHub.y : (Number.isFinite(a.anchorY) ? a.anchorY : cy);
      const targetR = homeHub?.orbitRadius || 115;
      let dx = a.x - hx;
      let dy = a.y - hy;
      let r = Math.hypot(dx, dy);
      if (r < 0.5) {
        const ang = i * 2.39996;
        dx = Math.cos(ang);
        dy = Math.sin(ang);
        r = 1;
      }
      const minR = Math.max(66, targetR * 0.68);
      const maxR = targetR * 1.32;
      if (r < minR) {
        const push = (minR - r) * 0.16 * alpha;
        a.vx += (dx / r) * push;
        a.vy += (dy / r) * push;
      } else if (r > maxR) {
        const pull = (r - maxR) * 0.05 * alpha;
        a.vx -= (dx / r) * pull;
        a.vy -= (dy / r) * pull;
      }
    } else {
      const homeHub = a.homeHubId ? memStarmapState.nodeById.get(a.homeHubId) : null;
      if (homeHub) {
        let dx = a.x - homeHub.x;
        let dy = a.y - homeHub.y;
        let r = Math.hypot(dx, dy);
        if (r < 0.5) {
          const ang = i * 2.39996;
          dx = Math.cos(ang);
          dy = Math.sin(ang);
          r = 1;
        }
        const minFactR = (homeHub.orbitRadius || 115) + 42;
        if (r < minFactR) {
          const push = (minFactR - r) * 0.06 * alpha;
          a.vx += (dx / r) * push;
          a.vy += (dy / r) * push;
        }
      }
    }
  }

  // 2. 分类型非对称斥力（外围毛球不得把内圈成员压回中心）
  for (let i = 0; i < nLen; i += 1) {
    const a = nodes[i];
    if (!isStarmapNodeVisible(a)) continue;
    for (let j = i + 1; j < nLen; j += 1) {
      const b = nodes[j];
      if (!isStarmapNodeVisible(b)) continue;
      let dx = b.x - a.x;
      let dy = b.y - a.y;
      let distSq = dx * dx + dy * dy;
      if (distSq < 1) {
        dx = (i % 2 === 0 ? 1 : -1) * 0.8;
        dy = (j % 2 === 0 ? 1 : -1) * 0.8;
        distSq = 1.28;
      }
      if (distSq > 160000) continue;
      const dist = Math.sqrt(distSq);
      const bothGroups = a.type === 'group' && b.type === 'group';
      const eitherGroup = a.type === 'group' || b.type === 'group';
      const bothMembers = a.type === 'member' && b.type === 'member';
      const memberAndShell = (a.type === 'member' && (b.type === 'fact' || b.type === 'wiki'))
        || (b.type === 'member' && (a.type === 'fact' || a.type === 'wiki'));
      let baseRep = 560;
      let wA = 1;
      let wB = 1;
      if (bothGroups) {
        baseRep = 4200;
      } else if (eitherGroup) {
        baseRep = 1800;
        wA = a.type === 'group' ? 0.1 : 1;
        wB = b.type === 'group' ? 0.1 : 1;
      } else if (bothMembers) {
        baseRep = 1450;
      } else if (memberAndShell) {
        baseRep = 800;
        wA = a.type === 'member' ? 0.18 : 1;
        wB = b.type === 'member' ? 0.18 : 1;
      }
      const rep = baseRep * alpha / distSq;
      const fx = (dx / dist) * rep;
      const fy = (dy / dist) * rep;
      if (a !== memStarmapState.dragNode) { a.vx -= fx * wA; a.vy -= fy * wA; }
      if (b !== memStarmapState.dragNode) { b.vx += fx * wB; b.vy += fy * wB; }
    }
  }

  // 3. 刚度解耦弹簧力（hub 强径向定轨；relation/shared_topic 弱切向聚拢 + 度数归一化）
  for (const e of edges) {
    if (!isStarmapEdgeVisible(e)) continue;
    const s = memStarmapState.nodeById.get(e.source);
    const t = memStarmapState.nodeById.get(e.target);
    if (!s || !t) continue;
    const dx = t.x - s.x;
    const dy = t.y - s.y;
    const dist = Math.max(1, Math.hypot(dx, dy));
    let ideal = 140;
    let k = 0.0035 * alpha;
    let wS = 1;
    let wT = 1;
    if (e.kind === 'hub') {
      ideal = s.orbitRadius || t.orbitRadius || 115;
      k = 0.085 * alpha;
      wS = s.type === 'group' ? 0.08 : 1;
      wT = t.type === 'group' ? 0.08 : 1;
    } else if (e.kind === 'ownership') {
      ideal = 56;
      k = 0.045 * alpha;
      wS = s.type === 'fact' ? 0.85 : 0.15;
      wT = t.type === 'fact' ? 0.85 : 0.15;
    } else if (e.kind === 'diary') {
      ideal = (s.orbitRadius || t.orbitRadius || 115) + 74;
      k = 0.035 * alpha;
      wS = s.type === 'group' ? 0.1 : 0.9;
      wT = t.type === 'group' ? 0.1 : 0.9;
    } else if (e.kind === 'relation') {
      const sHub = s.homeHubId ? memStarmapState.nodeById.get(s.homeHubId) : null;
      const tHub = t.homeHubId ? memStarmapState.nodeById.get(t.homeHubId) : null;
      const homeHubR = Math.max(sHub?.orbitRadius || 0, tHub?.orbitRadius || 0, 115);
      ideal = Math.max(76, Math.min(132, homeHubR * 0.72));
      const degNorm = Math.sqrt(Math.max(1, Math.min(relDeg.get(s.id) || 1, relDeg.get(t.id) || 1)));
      k = (0.009 / degNorm) * alpha;
    }
    const force = (dist - ideal) * k;
    const fx = (dx / dist) * force;
    const fy = (dy / dist) * force;
    if (s !== memStarmapState.dragNode) { s.vx += fx * wS; s.vy += fy * wS; }
    if (t !== memStarmapState.dragNode) { t.vx -= fx * wT; t.vy -= fy * wT; }
  }

  for (const nd of nodes) {
    if (nd === memStarmapState.dragNode) {
      nd.vx = 0;
      nd.vy = 0;
      continue;
    }
    nd.vx *= 0.78;
    nd.vy *= 0.78;
    nd.x += Math.max(-14, Math.min(14, nd.vx));
    nd.y += Math.max(-14, Math.min(14, nd.vy));
  }

  // 4. 硬碰撞分离通道（2 次迭代，彻底杜绝头像之间或头像与猫窝中心重叠）
  for (let pass = 0; pass < 2; pass += 1) {
    for (let i = 0; i < nLen; i += 1) {
      const a = nodes[i];
      if (!isStarmapNodeVisible(a)) continue;
      for (let j = i + 1; j < nLen; j += 1) {
        const b = nodes[j];
        if (!isStarmapNodeVisible(b)) continue;
        const rA = Number(a.radius) || 6;
        const rB = Number(b.radius) || 6;
        let minDist = rA + rB + 10;
        let wA = 0.5;
        let wB = 0.5;
        if (a.type === 'group' && b.type === 'group') {
          minDist = (a.orbitRadius || 115) + (b.orbitRadius || 115) + 80;
        } else if (a.type === 'group' || b.type === 'group') {
          const grp = a.type === 'group' ? a : b;
          const other = a.type === 'group' ? b : a;
          minDist = other.type === 'member'
            ? Math.max(rA + rB + 28, (grp.orbitRadius || 115) * 0.55)
            : (rA + rB + 24);
          wA = a.type === 'group' ? 0 : 1;
          wB = b.type === 'group' ? 0 : 1;
        } else if (a.type === 'member' && b.type === 'member') {
          minDist = rA + rB + 16;
        } else if ((a.type === 'member' && (b.type === 'fact' || b.type === 'wiki'))
          || (b.type === 'member' && (a.type === 'fact' || a.type === 'wiki'))) {
          minDist = rA + rB + 14;
          wA = a.type === 'member' ? 0.15 : 0.85;
          wB = b.type === 'member' ? 0.15 : 0.85;
        }
        if (a === memStarmapState.dragNode) {
          wA = 0;
          wB = 1;
        } else if (b === memStarmapState.dragNode) {
          wB = 0;
          wA = 1;
        }
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let dist = Math.hypot(dx, dy);
        if (dist < minDist) {
          if (dist < 0.01) {
            const ang = (i * 1.7 + j * 2.39996);
            dx = Math.cos(ang);
            dy = Math.sin(ang);
            dist = 1;
          }
          const overlap = (minDist - dist) * 0.85;
          const nx = dx / dist;
          const ny = dy / dist;
          if (wA > 0) { a.x -= nx * overlap * wA; a.y -= ny * overlap * wA; }
          if (wB > 0) { b.x += nx * overlap * wB; b.y += ny * overlap * wB; }
        }
      }
    }
  }
}

function nodeMatchesStarmapSearch(nd, qLow) {
  if (!qLow) return true;
  const hay = `${nd.label || ''} ${nd.content || ''} ${nd.summary || ''} ${nd.factKey || ''} ${nd.category || ''} ${nd.userId || ''} ${(nd.tags || []).join(' ')} ${(nd.aliases || []).join(' ')}`.toLowerCase();
  return hay.includes(qLow);
}

function starmapNodeColor(nd, isDark = true) {
  if (nd.type === 'group') return isDark ? '#fbbf24' : '#d97706';
  if (nd.type === 'wiki') return isDark ? '#e879f9' : '#c026d3';
  if (nd.type === 'fact') {
    if ((Number(nd.importance) || 3) >= 5) return isDark ? '#fbbf24' : '#d97706';
    if (nd.noInject) return isDark ? '#818cf8' : '#4f46e5';
    if (nd.clarityTier === 'trace') return isDark ? '#94a3b8' : '#64748b';
    if (nd.clarityTier === 'fuzzy') return isDark ? '#f59e0b' : '#d97706';
    return isDark ? '#c084fc' : '#8b5cf6';
  }
  if (nd.isOwner) return '#f59e0b';
  const aff = Number(nd.affinity) || 0;
  if (aff >= 65) return isDark ? '#f472b6' : '#db2777';
  if (aff >= 35) return isDark ? '#34d399' : '#059669';
  if (aff >= 10) return isDark ? '#38bdf8' : '#0284c7';
  if (aff < 0) return isDark ? '#fb7185' : '#e11d48';
  return isDark ? '#94a3b8' : '#64748b';
}

function drawStarmapDiamond(ctx, x, y, r) {
  ctx.beginPath();
  ctx.moveTo(x, y - r * 1.22);
  ctx.lineTo(x + r * 1.05, y);
  ctx.lineTo(x, y + r * 1.22);
  ctx.lineTo(x - r * 1.05, y);
  ctx.closePath();
}

function isMemStarmapAmbientEligible() {
  if (typeof window === 'undefined' || typeof window.AnimationEvent !== 'function') return false;
  if (typeof document !== 'undefined') {
    if (document.hidden) return false;
    if (document.documentElement?.classList?.contains('spring-reduced-motion')) return false;
  }
  if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    return false;
  }
  if (typeof currentConsolePage === 'string' && currentConsolePage !== 'memory') return false;
  if (memUiState.topTab !== 'starmap') return false;
  const cv = document.getElementById('memStarmapCanvas');
  if (!cv || cv.offsetParent === null) return false;
  return true;
}

const MEM_STARMAP_METEOR_MAX = 8;
const MEM_STARMAP_METEOR_TONES_DARK = [
  '186, 230, 253',
  '233, 213, 255',
  '253, 230, 138',
  '167, 243, 208',
  '251, 207, 232',
];
const MEM_STARMAP_METEOR_TONES_LIGHT = [
  '37, 99, 235',
  '124, 58, 237',
  '217, 119, 6',
  '13, 148, 136',
  '219, 39, 119',
];

function createMemStarmapMeteor(w, h, bornAt, opts = {}) {
  const tierRoll = Number.isFinite(opts.tierRoll) ? opts.tierRoll : Math.random();
  const tier = tierRoll < 0.34 ? 'far' : (tierRoll < 0.80 ? 'mid' : 'bright');
  const baseAng = Number.isFinite(opts.baseAng) ? opts.baseAng : (0.34 + Math.random() * 0.38);
  const ang = baseAng + (Math.random() - 0.5) * 0.06;
  const speed = tier === 'bright'
    ? (360 + Math.random() * 165)
    : (tier === 'mid' ? (290 + Math.random() * 145) : (215 + Math.random() * 110));
  const lifeMs = tier === 'bright'
    ? (960 + Math.random() * 440)
    : (tier === 'mid' ? (840 + Math.random() * 380) : (720 + Math.random() * 320));
  const tailLen = tier === 'bright'
    ? (122 + Math.random() * 66)
    : (tier === 'mid' ? (80 + Math.random() * 52) : (48 + Math.random() * 34));
  const tIdx = Number.isInteger(opts.toneIdx)
    ? (opts.toneIdx % MEM_STARMAP_METEOR_TONES_DARK.length)
    : Math.floor(Math.random() * MEM_STARMAP_METEOR_TONES_DARK.length);
  const x0 = Number.isFinite(opts.x0) ? opts.x0 : w * (-0.06 + Math.random() * 0.90);
  const y0 = Number.isFinite(opts.y0) ? opts.y0 : h * (-0.05 + Math.random() * 0.68);
  return {
    tier,
    bolide: tier === 'bright',
    depth: tier === 'bright' ? 0.19 : (tier === 'mid' ? 0.11 : 0.045),
    widthScale: tier === 'bright' ? 1.32 : (tier === 'mid' ? 1.0 : 0.72),
    alphaScale: tier === 'bright' ? 1.08 : (tier === 'mid' ? 0.94 : 0.64),
    headR: tier === 'bright' ? 2.15 : (tier === 'mid' ? 1.65 : 1.15),
    x0,
    y0,
    vx: Math.cos(ang) * speed,
    vy: Math.sin(ang) * speed,
    tailLen,
    bornAt,
    lifeMs,
    rgbDark: MEM_STARMAP_METEOR_TONES_DARK[tIdx],
    rgbLight: MEM_STARMAP_METEOR_TONES_LIGHT[tIdx],
  };
}

function stepMemStarmapMeteors(nowMs, w, h) {
  if (!Array.isArray(memStarmapState.meteors)) memStarmapState.meteors = [];
  memStarmapState.meteors = memStarmapState.meteors.filter((m) => (nowMs - m.bornAt) <= m.lifeMs);
  if (!memStarmapState.nextMeteorAt) {
    const seedAng = 0.42 + Math.random() * 0.24;
    const seedTone = Math.floor(Math.random() * MEM_STARMAP_METEOR_TONES_DARK.length);
    const primary = createMemStarmapMeteor(w, h, nowMs - 140, {
      baseAng: seedAng,
      toneIdx: seedTone,
      tierRoll: 0.58,
    });
    const companion = createMemStarmapMeteor(w, h, nowMs + 150, {
      baseAng: seedAng,
      toneIdx: (seedTone + 1) % MEM_STARMAP_METEOR_TONES_DARK.length,
      tierRoll: 0.86,
      x0: primary.x0 + w * (0.08 + Math.random() * 0.14),
      y0: primary.y0 + h * (-0.04 + Math.random() * 0.12),
    });
    memStarmapState.meteors.push(primary, companion);
    memStarmapState.nextMeteorAt = nowMs + 480 + Math.random() * 540;
    return;
  }
  const avail = MEM_STARMAP_METEOR_MAX - memStarmapState.meteors.length;
  if (nowMs >= memStarmapState.nextMeteorAt && avail > 0) {
    const burstRoll = Math.random();
    const wantCount = Math.min(avail, burstRoll < 0.14 ? 3 : (burstRoll < 0.50 ? 2 : 1));
    const waveAng = 0.34 + Math.random() * 0.38;
    const baseTone = Math.floor(Math.random() * MEM_STARMAP_METEOR_TONES_DARK.length);
    const lead = createMemStarmapMeteor(w, h, nowMs, {
      baseAng: waveAng,
      toneIdx: baseTone,
    });
    memStarmapState.meteors.push(lead);
    for (let i = 1; i < wantCount; i += 1) {
      const delayMs = i * (115 + Math.random() * 125);
      const offsetSign = i % 2 === 1 ? 1 : -1;
      memStarmapState.meteors.push(createMemStarmapMeteor(w, h, nowMs + delayMs, {
        baseAng: waveAng,
        toneIdx: baseTone + (i % 2),
        x0: lead.x0 + offsetSign * w * (0.05 + Math.random() * 0.11),
        y0: lead.y0 + h * (-0.05 + Math.random() * 0.13),
      }));
    }
    memStarmapState.nextMeteorAt = nowMs + 520 + Math.random() * 820;
  }
}

function drawMemStarmapFrame() {
  const canvas = document.getElementById('memStarmapCanvas');
  if (!canvas) return;
  const docEl = typeof document !== 'undefined' ? document.documentElement : null;
  const isDark = (typeof docEl?.getAttribute === 'function' && docEl.getAttribute('data-theme') === 'dark')
    || docEl?.dataset?.theme === 'dark';
  const nowMs = starmapNowMs();
  const tSec = nowMs * 0.001;
  const cssSize = readMemStarmapCanvasCssSize(canvas, 720, 500);
  const w = Math.max(300, cssSize.w);
  const h = Math.max(320, cssSize.h);
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const targetCw = Math.round(w * dpr);
  const targetCh = Math.round(h * dpr);
  if (canvas.width !== targetCw || canvas.height !== targetCh) {
    const prevW = memStarmapState.width || 0;
    const prevH = memStarmapState.height || 0;
    canvas.width = targetCw;
    canvas.height = targetCh;
    memStarmapState.width = w;
    memStarmapState.height = h;
    if (!memStarmapState.bgStars.length || Math.abs(w - prevW) > 4 || Math.abs(h - prevH) > 4) {
      buildMemStarmapBgStars(w, h);
    }
  } else if (!memStarmapState.bgStars.length) {
    buildMemStarmapBgStars(w, h);
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.save();
  ctx.scale(dpr, dpr);

  // 1. 深色《群星》深空宇宙 vs 浅色「水晶拂晓星穹（Opaline Dawn Cosmos）」双模式不透明底图（避免 clearRect 透明空窗闪烁）
  const bgCore = ctx.createRadialGradient(w * 0.5, h * 0.44, 16, w * 0.5, h * 0.5, Math.max(w, h) * 0.78);
  if (isDark) {
    bgCore.addColorStop(0, '#10193b');
    bgCore.addColorStop(0.56, '#080d22');
    bgCore.addColorStop(1, '#040611');
  } else {
    bgCore.addColorStop(0, '#f3f8ff');
    bgCore.addColorStop(0.58, '#e3edfe');
    bgCore.addColorStop(1, '#d8e2fc');
  }
  ctx.fillStyle = bgCore;
  ctx.fillRect(0, 0, w, h);

  const nebList = Array.isArray(memStarmapState.nebulae) ? memStarmapState.nebulae : [];
  const maxDim = Math.max(w, h);
  for (const nb of nebList) {
    const driftX = Math.cos(tSec * (nb.freq || 0.2) + (nb.phase || 0)) * 22;
    const driftY = Math.sin(tSec * ((nb.freq || 0.2) * 0.82) + (nb.phase || 0)) * 18;
    const nx = nb.rx * w + driftX + (memStarmapState.panX - w * 0.5) * 0.055;
    const ny = nb.ry * h + driftY + (memStarmapState.panY - h * 0.5) * 0.055;
    const nr = nb.rad * maxDim;
    const ng = ctx.createRadialGradient(nx, ny, nr * 0.05, nx, ny, nr);
    ng.addColorStop(0, isDark ? nb.c0 : (nb.l0 || nb.c0));
    ng.addColorStop(0.55, isDark ? nb.c1 : (nb.l1 || nb.c1));
    ng.addColorStop(1, isDark ? 'rgba(4, 6, 17, 0)' : 'rgba(224, 235, 254, 0)');
    ctx.fillStyle = ng;
    ctx.beginPath();
    ctx.arc(nx, ny, nr, 0, Math.PI * 2);
    ctx.fill();
  }

  // 1.1 天文星盘赤纬极坐标环（外圈缓慢自转）与十字刻度
  ctx.save();
  const astroCx = w * 0.5 + (memStarmapState.panX - w * 0.5) * 0.08;
  const astroCy = h * 0.5 + (memStarmapState.panY - h * 0.5) * 0.08;
  const minDim = Math.min(w, h);
  ctx.strokeStyle = isDark ? 'rgba(148, 163, 184, 0.065)' : 'rgba(71, 85, 105, 0.105)';
  ctx.lineWidth = 1;
  for (const ringRatio of [0.24, 0.44]) {
    ctx.beginPath();
    ctx.arc(astroCx, astroCy, minDim * ringRatio, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.save();
  ctx.translate(astroCx, astroCy);
  ctx.rotate((tSec * 0.022) % (Math.PI * 2));
  ctx.setLineDash([6, 10]);
  ctx.strokeStyle = isDark ? 'rgba(167, 139, 250, 0.085)' : 'rgba(99, 102, 241, 0.135)';
  ctx.beginPath();
  ctx.arc(0, 0, minDim * 0.64, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();

  ctx.setLineDash([3, 9]);
  ctx.strokeStyle = isDark ? 'rgba(125, 211, 252, 0.055)' : 'rgba(37, 99, 235, 0.095)';
  ctx.beginPath();
  ctx.moveTo(0, astroCy);
  ctx.lineTo(w, astroCy);
  ctx.moveTo(astroCx, 0);
  ctx.lineTo(astroCx, h);
  ctx.stroke();
  ctx.restore();

  // 1.2 动态三层视差漫游群星 + 呼吸闪烁四芒衍射亮星
  const scaleShift = (memStarmapState.scale - 1) * 38;
  for (const st of memStarmapState.bgStars) {
    const dep = st.depth || 0.12;
    const sway = Math.sin(tSec * 0.65 + (st.phase || 0)) * (st.swayAmp || 2);
    const driftX = (st.vx || 0) * tSec + sway;
    const driftY = (st.vy || 0) * tSec + sway * 0.6;
    const rawX = st.x + driftX + memStarmapState.panX * dep + (st.x - w * 0.5) * dep * scaleShift * 0.015;
    const rawY = st.y + driftY + memStarmapState.panY * dep + (st.y - h * 0.5) * dep * scaleShift * 0.015;
    const sx = ((rawX % w) + w) % w;
    const sy = ((rawY % h) + h) % h;
    const wave = 0.5 + 0.5 * Math.sin(tSec * (st.speed || 0.7) + (st.phase || 0));
    const tw = 0.76 + 0.24 * wave;
    const baseAlpha = isDark ? st.a : Math.min(0.92, st.a * 0.84 + 0.06);
    const alpha = Math.min(1, baseAlpha * tw);
    const rgb = isDark ? (st.rgb || '233, 213, 255') : (st.rgbLight || '59, 130, 246');
    if (st.bright) {
      const haloR = st.r * (3.6 + 1.2 * wave);
      const halo = ctx.createRadialGradient(sx, sy, 0.2, sx, sy, haloR);
      halo.addColorStop(0, `rgba(${rgb}, ${alpha * (isDark ? 0.55 : 0.36)})`);
      halo.addColorStop(1, `rgba(${rgb}, 0)`);
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(sx, sy, haloR, 0, Math.PI * 2);
      ctx.fill();

      const spike = st.r * (2.8 + 1.6 * wave);
      ctx.strokeStyle = `rgba(${rgb}, ${alpha * (isDark ? 0.64 : 0.56)})`;
      ctx.lineWidth = isDark ? 0.85 : 0.95;
      ctx.beginPath();
      ctx.moveTo(sx - spike, sy);
      ctx.lineTo(sx + spike, sy);
      ctx.moveTo(sx, sy - spike);
      ctx.lineTo(sx, sy + spike);
      ctx.stroke();
    }
    ctx.fillStyle = `rgba(${rgb}, ${alpha})`;
    ctx.beginPath();
    ctx.arc(sx, sy, st.r, 0, Math.PI * 2);
    ctx.fill();
    if (!isDark && st.bright) {
      ctx.fillStyle = `rgba(255, 255, 255, ${Math.min(1, alpha * 0.95)})`;
      ctx.beginPath();
      ctx.arc(sx, sy, st.r * 0.52, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // 1.3 多层视差流星雨（远景微星 / 中景柔光流星 / 近景璀璨火流星与双子伴星）
  stepMemStarmapMeteors(nowMs, w, h);
  if (Array.isArray(memStarmapState.meteors) && memStarmapState.meteors.length) {
    for (const mt of memStarmapState.meteors) {
      const age = nowMs - mt.bornAt;
      if (age < 0 || age > mt.lifeMs) continue;
      const p = age / mt.lifeMs;
      const env = Math.sin(p * Math.PI);
      const ageSec = age * 0.001;
      const dep = mt.depth || 0.1;
      const pxOff = (memStarmapState.panX - w * 0.5) * dep;
      const pyOff = (memStarmapState.panY - h * 0.5) * dep;
      const hx = mt.x0 + mt.vx * ageSec + pxOff;
      const hy = mt.y0 + mt.vy * ageSec + pyOff;
      const vLen = Math.hypot(mt.vx, mt.vy) || 1;
      const ux = mt.vx / vLen;
      const uy = mt.vy / vLen;
      const curTail = mt.tailLen * (0.42 + 0.58 * env);
      const tx = hx - ux * curTail;
      const ty = hy - uy * curTail;
      const mRgb = isDark ? mt.rgbDark : mt.rgbLight;
      const aScale = (mt.alphaScale || 1) * env;
      const wScale = mt.widthScale || 1;
      const headR = mt.headR || 1.65;

      ctx.save();
      const tg = typeof ctx.createLinearGradient === 'function'
        ? ctx.createLinearGradient(tx, ty, hx, hy)
        : null;
      if (tg && typeof tg.addColorStop === 'function') {
        tg.addColorStop(0, `rgba(${mRgb}, 0)`);
        tg.addColorStop(0.46, `rgba(${mRgb}, ${Math.min(1, (isDark ? 0.18 : 0.15) * aScale)})`);
        tg.addColorStop(0.82, `rgba(${mRgb}, ${Math.min(1, (isDark ? 0.52 : 0.44) * aScale)})`);
        tg.addColorStop(1, isDark
          ? `rgba(255, 255, 255, ${Math.min(1, 0.92 * aScale)})`
          : `rgba(${mRgb}, ${Math.min(1, 0.86 * aScale)})`);
        ctx.strokeStyle = tg;
      } else {
        ctx.strokeStyle = `rgba(${mRgb}, ${Math.min(1, 0.55 * aScale)})`;
      }
      ctx.lineWidth = (isDark ? 1.55 : 1.7) * wScale;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(tx, ty);
      ctx.lineTo(hx, hy);
      ctx.stroke();

      if (mt.bolide) {
        const glowR = headR * (3.8 + 1.1 * env);
        const hg = ctx.createRadialGradient(hx, hy, 0.2, hx, hy, glowR);
        hg.addColorStop(0, `rgba(${mRgb}, ${Math.min(1, (isDark ? 0.46 : 0.32) * aScale)})`);
        hg.addColorStop(1, `rgba(${mRgb}, 0)`);
        ctx.fillStyle = hg;
        ctx.beginPath();
        ctx.arc(hx, hy, glowR, 0, Math.PI * 2);
        ctx.fill();

        const glint = headR * (2.2 + 0.9 * env);
        ctx.strokeStyle = isDark
          ? `rgba(255, 255, 255, ${Math.min(1, 0.56 * aScale)})`
          : `rgba(${mRgb}, ${Math.min(1, 0.48 * aScale)})`;
        ctx.lineWidth = 0.85;
        ctx.beginPath();
        ctx.moveTo(hx - glint, hy);
        ctx.lineTo(hx + glint, hy);
        ctx.moveTo(hx, hy - glint);
        ctx.lineTo(hx, hy + glint);
        ctx.stroke();
      }

      ctx.fillStyle = isDark
        ? `rgba(255, 255, 255, ${Math.min(1, 0.94 * aScale)})`
        : `rgba(${mRgb}, ${Math.min(1, 0.90 * aScale)})`;
      ctx.beginPath();
      ctx.arc(hx, hy, headR, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  ctx.translate(memStarmapState.panX, memStarmapState.panY);
  ctx.scale(memStarmapState.scale, memStarmapState.scale);

  // 1.5 多猫窝双层群星星轨圈
  for (const nd of memStarmapState.nodes) {
    if (nd.type !== 'group' || !isStarmapNodeVisible(nd)) continue;
    const orbR = nd.orbitRadius || 115;
    ctx.save();
    const hubGlow = ctx.createRadialGradient(nd.x, nd.y, orbR * 0.08, nd.x, nd.y, orbR * 1.18);
    hubGlow.addColorStop(0, isDark ? 'rgba(251, 191, 36, 0.075)' : 'rgba(245, 158, 11, 0.09)');
    hubGlow.addColorStop(0.65, isDark ? 'rgba(56, 189, 248, 0.035)' : 'rgba(59, 130, 246, 0.045)');
    hubGlow.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = hubGlow;
    ctx.beginPath();
    ctx.arc(nd.x, nd.y, orbR * 1.18, 0, Math.PI * 2);
    ctx.fill();

    ctx.setLineDash([5, 6]);
    ctx.strokeStyle = isDark ? 'rgba(251, 191, 36, 0.22)' : 'rgba(217, 119, 6, 0.30)';
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    ctx.arc(nd.x, nd.y, orbR, 0, Math.PI * 2);
    ctx.stroke();

    ctx.setLineDash([2, 8]);
    ctx.strokeStyle = isDark ? 'rgba(125, 211, 252, 0.12)' : 'rgba(37, 99, 235, 0.16)';
    ctx.lineWidth = 0.85;
    ctx.beginPath();
    ctx.arc(nd.x, nd.y, orbR + 44, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  const liveFocusId = memStarmapState.hoveredId || memStarmapState.selectedId;
  if (liveFocusId) {
    memStarmapState.activeFocusId = liveFocusId;
    if (!memStarmapState.rafId && memStarmapState.focusMix <= 0) {
      memStarmapState.focusMix = 1;
    }
  }
  const focusMix = liveFocusId
    ? Math.max(0.001, Number(memStarmapState.focusMix) || 0)
    : (Number(memStarmapState.focusMix) || 0);
  const focusId = focusMix > 0.01 ? (liveFocusId || memStarmapState.activeFocusId) : '';
  const focusNeighbors = focusId ? (memStarmapState.neighborsById.get(focusId) || new Set()) : null;
  const qLow = memStarmapState.search.trim().toLowerCase();
  const matchedIds = new Set();
  if (qLow) {
    for (const nd of memStarmapState.nodes) {
      if (!isStarmapNodeVisible(nd)) continue;
      if (nodeMatchesStarmapSearch(nd, qLow)) {
        matchedIds.add(nd.id);
        const nbs = memStarmapState.neighborsById.get(nd.id);
        if (nbs) for (const nb of nbs) matchedIds.add(nb);
      }
    }
  }

  const pulseOrigin = memStarmapState.edgePulseOriginId;
  const pulseElapsed = pulseOrigin && memStarmapState.edgePulseAt > 0
    ? (nowMs - memStarmapState.edgePulseAt)
    : 9999;
  const pulseProgress = (pulseElapsed >= 0 && pulseElapsed <= 640) ? (pulseElapsed / 640) : -1;

  // 2. 羁绊与共鸣星轨连线 + 点击发射的星光光子流光脉冲
  const edgeLabelCandidates = [];
  for (const e of memStarmapState.edges) {
    if (!isStarmapEdgeVisible(e)) continue;
    const s = memStarmapState.nodeById.get(e.source);
    const t = memStarmapState.nodeById.get(e.target);
    if (!s || !t) continue;
    const isFocusEdge = Boolean(liveFocusId && (e.source === liveFocusId || e.target === liveFocusId));
    const isSoftFocusEdge = Boolean(focusId && (e.source === focusId || e.target === focusId));
    const searchDim = Boolean(qLow && (!matchedIds.has(s.id) || !matchedIds.has(t.id)));
    const focusDimFactor = (!isSoftFocusEdge && focusId) ? focusMix : 0;
    const lerpAlpha = (normalA, dimA) => (searchDim ? dimA : (normalA - (normalA - dimA) * focusDimFactor));

    ctx.save();
    let pulseRgb = isDark ? '125, 211, 252' : '37, 99, 235';
    if (e.kind === 'shared_topic') {
      pulseRgb = isDark ? '192, 132, 252' : '124, 58, 237';
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = isFocusEdge
        ? (isDark ? 'rgba(216, 180, 254, 0.96)' : 'rgba(124, 58, 237, 0.90)')
        : `rgba(${isDark ? '167, 139, 250' : '124, 58, 237'}, ${lerpAlpha(isDark ? 0.38 : 0.34, 0.08).toFixed(3)})`;
      ctx.lineWidth = isFocusEdge ? 1.95 : 1.05;
    } else if (e.kind === 'relation') {
      pulseRgb = isDark ? '244, 114, 182' : '219, 39, 119';
      ctx.strokeStyle = isFocusEdge
        ? (isDark ? 'rgba(249, 168, 212, 0.98)' : 'rgba(219, 39, 119, 0.92)')
        : `rgba(${isDark ? '244, 114, 182' : '219, 39, 119'}, ${lerpAlpha(isDark ? 0.62 : 0.52, 0.10).toFixed(3)})`;
      ctx.lineWidth = isFocusEdge ? 2.3 : 1.45;
    } else if (e.kind === 'diary') {
      pulseRgb = isDark ? '232, 121, 249' : '192, 38, 211';
      ctx.setLineDash([2, 3]);
      ctx.strokeStyle = `rgba(${isDark ? '232, 121, 249' : '192, 38, 211'}, ${(isFocusEdge ? 0.86 : lerpAlpha(0.32, 0.07)).toFixed(3)})`;
      ctx.lineWidth = 1.05;
    } else {
      pulseRgb = isDark ? '56, 189, 248' : '37, 99, 235';
      ctx.strokeStyle = isFocusEdge
        ? (isDark ? 'rgba(110, 231, 183, 0.84)' : 'rgba(5, 150, 105, 0.80)')
        : `rgba(${isDark ? '148, 163, 184' : '100, 116, 139'}, ${lerpAlpha(0.25, 0.06).toFixed(3)})`;
      ctx.lineWidth = isFocusEdge ? 1.55 : 0.9;
    }
    const isDimmed = searchDim || focusDimFactor > 0.5;
    ctx.beginPath();
    ctx.moveTo(s.x, s.y);
    ctx.lineTo(t.x, t.y);
    ctx.stroke();
    ctx.restore();

    // 点击节点后沿所有相连星轨发射的光子流光波
    if (pulseProgress >= 0 && (e.source === pulseOrigin || e.target === pulseOrigin)) {
      const fromNd = e.source === pulseOrigin ? s : t;
      const toNd = e.source === pulseOrigin ? t : s;
      const easeP = 1 - Math.pow(1 - pulseProgress, 2.4);
      const tailP = Math.max(0, easeP - 0.24);
      const hx = fromNd.x + (toNd.x - fromNd.x) * easeP;
      const hy = fromNd.y + (toNd.y - fromNd.y) * easeP;
      const tx = fromNd.x + (toNd.x - fromNd.x) * tailP;
      const ty = fromNd.y + (toNd.y - fromNd.y) * tailP;
      const fade = (1 - pulseProgress) * 0.95;

      ctx.save();
      ctx.strokeStyle = `rgba(${pulseRgb}, ${fade})`;
      ctx.lineWidth = 2.6;
      ctx.beginPath();
      ctx.moveTo(tx, ty);
      ctx.lineTo(hx, hy);
      ctx.stroke();

      const pg = ctx.createRadialGradient(hx, hy, 0.4, hx, hy, 7.5);
      pg.addColorStop(0, `rgba(255, 255, 255, ${fade})`);
      pg.addColorStop(0.45, `rgba(${pulseRgb}, ${fade * 0.85})`);
      pg.addColorStop(1, `rgba(${pulseRgb}, 0)`);
      ctx.fillStyle = pg;
      ctx.beginPath();
      ctx.arc(hx, hy, 7.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    if (e.label && (isFocusEdge || (e.kind === 'relation' && memStarmapState.scale >= 1.55 && !isDimmed))) {
      edgeLabelCandidates.push({
        label: e.label,
        kind: e.kind,
        mx: (s.x + t.x) * 0.5,
        my: (s.y + t.y) * 0.5,
        isFocusEdge,
      });
    }
  }

  // 2.5 点击节点的双层星环冲击波涟漪与星尘迸发
  if (Array.isArray(memStarmapState.ripples) && memStarmapState.ripples.length) {
    for (const rp of memStarmapState.ripples) {
      const age = nowMs - rp.bornAt;
      if (age < 0 || age > 720) continue;
      const p = age / 720;
      const easeOut = 1 - Math.pow(1 - p, 3);
      const fade = Math.pow(1 - p, 1.65);
      const outerR = rp.baseR + easeOut * (rp.baseR * 2.9 + 28);
      const innerR = rp.baseR * 0.9 + Math.min(1, p * 1.45) * (rp.baseR * 1.65 + 14);

      ctx.save();
      ctx.strokeStyle = rp.color || '#38bdf8';
      ctx.globalAlpha = fade * 0.82;
      ctx.lineWidth = Math.max(0.8, 2.5 * (1 - p));
      ctx.beginPath();
      ctx.arc(rp.x, rp.y, outerR, 0, Math.PI * 2);
      ctx.stroke();

      if (p < 0.72) {
        ctx.strokeStyle = isDark ? '#ffffff' : (rp.color || '#2563eb');
        ctx.globalAlpha = (1 - p / 0.72) * 0.65;
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.arc(rp.x, rp.y, innerR, 0, Math.PI * 2);
        ctx.stroke();
      }

      if (Array.isArray(rp.sparks)) {
        for (const sp of rp.sparks) {
          const dist = rp.baseR * 0.8 + easeOut * sp.dist;
          const sx = rp.x + Math.cos(sp.ang) * dist;
          const sy = rp.y + Math.sin(sp.ang) * dist;
          ctx.fillStyle = sp.white ? (isDark ? '#ffffff' : '#3b82f6') : (rp.color || '#38bdf8');
          ctx.globalAlpha = fade * 0.9;
          ctx.beginPath();
          ctx.arc(sx, sy, sp.r * (1 - p * 0.55), 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.restore();
    }
  }

  // 3. 节点渲染（Z-Order：毛球/手账 -> 群友头像 -> 猫窝中心 -> 聚焦高亮）
  const scale = memStarmapState.scale;
  const nodeDrawList = [];
  for (const nd of memStarmapState.nodes) {
    if (!isStarmapNodeVisible(nd)) continue;
    const isHovered = nd.id === memStarmapState.hoveredId;
    const isSelected = nd.id === memStarmapState.selectedId;
    const isFocusTarget = nd.id === focusId;
    const isNeighbor = Boolean(focusNeighbors && focusNeighbors.has(nd.id));
    const isSearchHit = Boolean(qLow && nodeMatchesStarmapSearch(nd, qLow));
    const searchDimNode = Boolean(qLow && !matchedIds.has(nd.id));
    const focusDimNode = (focusId && !isHovered && !isSelected && !isFocusTarget && !isNeighbor) ? focusMix : 0;
    const dimWeight = searchDimNode ? 1 : focusDimNode;
    const dimmed = dimWeight > 0.55;
    const zPrio = (isHovered || isSelected || isSearchHit)
      ? 3
      : (nd.type === 'group' ? 2 : (nd.type === 'member' ? 1 : 0));
    nodeDrawList.push({ nd, isHovered, isSelected, isSearchHit, dimmed, dimWeight, zPrio });
  }
  nodeDrawList.sort((a, b) => a.zPrio - b.zPrio);

  for (const item of nodeDrawList) {
    const { nd, isHovered, isSelected, isSearchHit, dimmed, dimWeight } = item;
    const baseColor = starmapNodeColor(nd, isDark);
    const fullAlpha = Math.min(1, Math.max(0.48, Number(nd.brightness) || 0.88));
    const alpha = fullAlpha - (fullAlpha - 0.18) * (dimWeight || 0);
    const restMult = isSelected ? 1.26 : (isHovered ? 1.16 : 1);
    const springMult = Number.isFinite(nd._renderScale) ? nd._renderScale : restMult;
    const r = Math.max(2.5, (Number(nd.radius) || 6) * springMult);

    ctx.save();
    ctx.globalAlpha = alpha;

    // 柔和恒星光晕
    if (!dimmed || isSearchHit) {
      const glowR = r * (nd.type === 'group' ? 2.85 : (nd.isOwner ? 2.75 : (isSelected ? 2.6 : 2.25)));
      const grad = ctx.createRadialGradient(nd.x, nd.y, r * 0.22, nd.x, nd.y, glowR);
      grad.addColorStop(0, baseColor);
      grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.save();
      ctx.globalAlpha = alpha * (isSelected || isHovered ? 0.62 : 0.46);
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(nd.x, nd.y, glowR, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    if (nd.type === 'member') {
      const avatarImg = (r * scale >= 6.2) ? ensureStarmapAvatarImage(nd.userId) : null;
      if (avatarImg) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(nd.x, nd.y, r, 0, Math.PI * 2);
        ctx.closePath();
        ctx.clip();
        ctx.drawImage(avatarImg, nd.x - r, nd.y - r, r * 2, r * 2);
        ctx.restore();
      } else {
        ctx.fillStyle = baseColor;
        ctx.beginPath();
        ctx.arc(nd.x, nd.y, r, 0, Math.PI * 2);
        ctx.fill();
        if (r >= 7.5) {
          const initChar = String(nd.label || nd.userId || '?').trim().slice(0, 1).toUpperCase();
          ctx.font = `600 ${Math.round(r * 0.92)}px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillStyle = '#ffffff';
          ctx.fillText(initChar, nd.x, nd.y + 0.5);
        }
      }
      // 六阶好感度外环 + 主人双金环
      ctx.lineWidth = nd.isOwner ? 2.6 : 2.05;
      ctx.strokeStyle = baseColor;
      ctx.beginPath();
      ctx.arc(nd.x, nd.y, r + 0.8, 0, Math.PI * 2);
      ctx.stroke();
      if (nd.isOwner) {
        ctx.save();
        ctx.setLineDash([3, 2.5]);
        ctx.lineWidth = 1.3;
        ctx.strokeStyle = '#fde68a';
        ctx.beginPath();
        ctx.arc(nd.x, nd.y, r + 4.2, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
        ctx.font = '11px -apple-system, BlinkMacSystemFont, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('👑', nd.x, nd.y - r - 4);
      }
    } else if (nd.type === 'group') {
      ctx.fillStyle = baseColor;
      ctx.beginPath();
      ctx.arc(nd.x, nd.y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.lineWidth = 2.1;
      ctx.strokeStyle = '#fef3c7';
      ctx.stroke();
      ctx.font = `${Math.max(11, Math.round(r * 0.88))}px -apple-system, BlinkMacSystemFont, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(nd.groupId === 'global' ? '🌐' : '🐾', nd.x, nd.y + 0.5);
    } else if (nd.type === 'fact' && (Number(nd.importance) || 3) >= 5) {
      ctx.fillStyle = baseColor;
      drawStarmapDiamond(ctx, nd.x, nd.y, r);
      ctx.fill();
    } else if (nd.type === 'wiki') {
      ctx.fillStyle = baseColor;
      const s = r * 1.65;
      ctx.beginPath();
      if (typeof ctx.roundRect === 'function') {
        ctx.roundRect(nd.x - s * 0.5, nd.y - s * 0.5, s, s, 3.5);
      } else {
        ctx.rect(nd.x - s * 0.5, nd.y - s * 0.5, s, s);
      }
      ctx.fill();
    } else {
      ctx.fillStyle = baseColor;
      ctx.beginPath();
      ctx.arc(nd.x, nd.y, r, 0, Math.PI * 2);
      ctx.fill();
      if (nd.noInject) {
        ctx.lineWidth = 1.4;
        ctx.strokeStyle = '#e0e7ff';
        ctx.stroke();
      }
    }

    if (isSelected || isHovered || isSearchHit) {
      const selR = r + (nd.isOwner ? 6.2 : 3.8);
      ctx.lineWidth = isSelected ? 2.2 : 1.6;
      ctx.strokeStyle = isSearchHit ? '#f59e0b' : (isDark ? '#ffffff' : '#2563eb');
      ctx.beginPath();
      ctx.arc(nd.x, nd.y, selR, 0, Math.PI * 2);
      ctx.stroke();

      if (isSelected) {
        ctx.save();
        const rot = (nowMs * 0.0012) % (Math.PI * 2);
        ctx.translate(nd.x, nd.y);
        ctx.rotate(rot);
        ctx.setLineDash([4.5, 4.5]);
        ctx.lineWidth = 1.25;
        ctx.strokeStyle = baseColor;
        ctx.beginPath();
        ctx.arc(0, 0, selR + 4.2, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
    }
    ctx.restore();
  }

  // 4. 独立标签碰撞避让层（深空高对比星辰白字 + 宇宙墨蓝描边）
  const placedLabelBoxes = [];
  const tryReserveLabelBox = (cx, bottomY, textW, textH, force = false) => {
    const padX = 4 / Math.max(0.4, scale);
    const padY = 2.5 / Math.max(0.4, scale);
    const box = {
      x1: cx - textW * 0.5 - padX,
      y1: bottomY - textH - padY,
      x2: cx + textW * 0.5 + padX,
      y2: bottomY + padY,
    };
    if (!force) {
      for (const prev of placedLabelBoxes) {
        if (box.x1 < prev.x2 && box.x2 > prev.x1 && box.y1 < prev.y2 && box.y2 > prev.y1) {
          return false;
        }
      }
    }
    placedLabelBoxes.push(box);
    return true;
  };

  const nodeLabelCandidates = [];
  for (const item of nodeDrawList) {
    const { nd, isHovered, isSelected, isSearchHit, dimmed } = item;
    if (!nd.label) continue;
    const isCoreMember = nd.type === 'member' && (nd.isOwner || (Number(nd.affinity) || 0) >= 35 || (Number(nd.msgCount) || 0) >= 12);
    const showLabel = nd.type === 'group'
      || isHovered
      || isSelected
      || isSearchHit
      || isCoreMember
      || (nd.type === 'member' && scale >= 0.84)
      || ((nd.type === 'fact' || nd.type === 'wiki') && scale >= 1.35 && !dimmed);
    if (!showLabel) continue;
    const isFocused = isHovered || isSelected || isSearchHit;
    const prio = isFocused
      ? 4000
      : (nd.type === 'group'
          ? 3000
          : (nd.type === 'member'
              ? ((nd.isOwner ? 2000 : 1000) + Math.max(0, Number(nd.affinity) || 0) * 5 + Math.min(200, Number(nd.msgCount) || 0))
              : 100));
    const baseR = Number(nd.radius) || 6;
    const curMult = Number.isFinite(nd._renderScale) ? nd._renderScale : (isHovered || isSelected ? 1.22 : 1);
    nodeLabelCandidates.push({
      nd,
      isFocused,
      dimmed,
      prio,
      baseR,
      r: baseR * curMult,
    });
  }
  nodeLabelCandidates.sort((a, b) => b.prio - a.prio);

  for (const item of nodeLabelCandidates) {
    const { nd, isFocused, dimmed, baseR, r } = item;
    ctx.save();
    ctx.font = `${nd.type === 'group' ? '600 12px' : (isFocused ? '600 11.5px' : '500 11px')} -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    const lbl = nd.label.length > 16 ? `${nd.label.slice(0, 15)}…` : nd.label;
    const reserveTy = nd.y + baseR + 13.5;
    const ty = nd.y + r + 13.5;
    const tw = ctx.measureText(lbl).width;
    const th = nd.type === 'group' ? 12 : 11;
    if (!tryReserveLabelBox(nd.x, reserveTy, tw, th, isFocused || nd.type === 'group')) {
      ctx.restore();
      continue;
    }
    ctx.lineWidth = 3.1;
    ctx.lineJoin = 'round';
    ctx.strokeStyle = isDark ? 'rgba(4, 7, 20, 0.92)' : 'rgba(255, 255, 255, 0.94)';
    ctx.strokeText(lbl, nd.x, ty);
    ctx.fillStyle = dimmed
      ? (isDark ? 'rgba(148, 163, 184, 0.42)' : 'rgba(100, 116, 139, 0.45)')
      : (isDark
          ? (isFocused ? '#ffffff' : (nd.type === 'group' ? '#fef3c7' : '#f1f5f9'))
          : (isFocused ? '#020617' : (nd.type === 'group' ? '#92400e' : '#0f172a')));
    ctx.fillText(lbl, nd.x, ty);
    ctx.restore();
  }

  edgeLabelCandidates.sort((a, b) => Number(b.isFocusEdge) - Number(a.isFocusEdge));
  for (const el of edgeLabelCandidates) {
    ctx.save();
    ctx.font = '10.5px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    const ty = el.my - 4;
    const tw = ctx.measureText(el.label).width;
    if (!tryReserveLabelBox(el.mx, ty, tw, 11, false)) {
      ctx.restore();
      continue;
    }
    ctx.lineWidth = 2.8;
    ctx.lineJoin = 'round';
    ctx.strokeStyle = isDark ? 'rgba(4, 7, 20, 0.92)' : 'rgba(255, 255, 255, 0.94)';
    ctx.strokeText(el.label, el.mx, ty);
    ctx.fillStyle = isDark
      ? (el.kind === 'shared_topic' ? '#e9d5ff' : '#fbcfe8')
      : (el.kind === 'shared_topic' ? '#6d28d9' : '#be185d');
    ctx.fillText(el.label, el.mx, ty);
    ctx.restore();
  }

  ctx.restore();
  syncStarmapZoomReadout();
}

function stepMemStarmapVisualSprings(dtSec, nowMs) {
  let active = false;
  const dt = Math.min(0.034, Math.max(0.004, dtSec));

  // 1) 相机弹簧（连续缩放采用 Apple .snappy 近临界紧致阻尼 zeta≈0.83，点击飞行对焦采用 .smooth 临界阻尼 zeta≈0.96 零晃动）
  if (memStarmapState.camMode === 'zoom') {
    const curLog = Math.log(Math.max(0.2, memStarmapState.scale));
    const tgtLog = Math.log(Math.max(0.2, memStarmapState.targetScale));
    const diff = tgtLog - curLog;
    memStarmapState.logScaleVel += (diff * 300 - memStarmapState.logScaleVel * 28.8) * dt;
    const nextLog = curLog + memStarmapState.logScaleVel * dt;
    const nextScale = Math.min(3.8, Math.max(0.28, Math.exp(nextLog)));
    memStarmapState.scale = nextScale;
    memStarmapState.panX = memStarmapState.zoomAnchorSx - memStarmapState.zoomAnchorWx * nextScale;
    memStarmapState.panY = memStarmapState.zoomAnchorSy - memStarmapState.zoomAnchorWy * nextScale;
    memStarmapState.targetPanX = memStarmapState.panX;
    memStarmapState.targetPanY = memStarmapState.panY;
    if (Math.abs(diff) > 0.0006 || Math.abs(memStarmapState.logScaleVel) > 0.004) {
      active = true;
    } else {
      memStarmapState.scale = memStarmapState.targetScale;
      memStarmapState.panX = memStarmapState.zoomAnchorSx - memStarmapState.zoomAnchorWx * memStarmapState.scale;
      memStarmapState.panY = memStarmapState.zoomAnchorSy - memStarmapState.zoomAnchorWy * memStarmapState.scale;
      memStarmapState.logScaleVel = 0;
      memStarmapState.camMode = 'idle';
    }
  } else if (memStarmapState.camMode === 'fly') {
    const dx = memStarmapState.targetPanX - memStarmapState.panX;
    const dy = memStarmapState.targetPanY - memStarmapState.panY;
    const ds = memStarmapState.targetScale - memStarmapState.scale;
    const k = 260;
    const d = 30.8;
    memStarmapState.panVelX += (dx * k - memStarmapState.panVelX * d) * dt;
    memStarmapState.panVelY += (dy * k - memStarmapState.panVelY * d) * dt;
    memStarmapState.scaleVel += (ds * 270 - memStarmapState.scaleVel * 31.2) * dt;
    memStarmapState.panX += memStarmapState.panVelX * dt;
    memStarmapState.panY += memStarmapState.panVelY * dt;
    memStarmapState.scale = Math.min(3.8, Math.max(0.28, memStarmapState.scale + memStarmapState.scaleVel * dt));
    if (
      Math.hypot(dx, dy) > 0.35
      || Math.hypot(memStarmapState.panVelX, memStarmapState.panVelY) > 2.2
      || Math.abs(ds) > 0.0008
      || Math.abs(memStarmapState.scaleVel) > 0.005
    ) {
      active = true;
    } else {
      memStarmapState.panX = memStarmapState.targetPanX;
      memStarmapState.panY = memStarmapState.targetPanY;
      memStarmapState.scale = memStarmapState.targetScale;
      memStarmapState.panVelX = 0;
      memStarmapState.panVelY = 0;
      memStarmapState.scaleVel = 0;
      memStarmapState.camMode = 'idle';
    }
  }

  // 2) 节点个体弹性按压 / 悬停 / 点击 Q 弹绽放
  const qLow = memStarmapState.search.trim().toLowerCase();
  for (const nd of memStarmapState.nodes) {
    if (!isStarmapNodeVisible(nd)) continue;
    const isPressed = nd.id === memStarmapState.pressedId;
    const isSelected = nd.id === memStarmapState.selectedId;
    const isHovered = nd.id === memStarmapState.hoveredId;
    const isHit = Boolean(qLow && nodeMatchesStarmapSearch(nd, qLow));
    const targetMult = isPressed
      ? 0.86
      : (isSelected ? 1.28 : (isHovered ? 1.16 : (isHit ? 1.12 : 1)));
    const cur = Number.isFinite(nd._renderScale) ? nd._renderScale : targetMult;
    let vel = Number.isFinite(nd._scaleVel) ? nd._scaleVel : 0;
    const diff = targetMult - cur;
    if (Math.abs(diff) > 0.002 || Math.abs(vel) > 0.012) {
      vel += (diff * 340 - vel * 18.5) * dt;
      nd._renderScale = Math.max(0.45, Math.min(1.85, cur + vel * dt));
      nd._scaleVel = vel;
      active = true;
    } else {
      nd._renderScale = targetMult;
      nd._scaleVel = 0;
    }
  }

  // 3) 点击冲击波涟漪、相连星轨光子流光生命周期与聚焦遮罩平滑插值
  const wantFocusMix = (memStarmapState.hoveredId || memStarmapState.selectedId) ? 1 : 0;
  if (memStarmapState.hoveredId || memStarmapState.selectedId) {
    memStarmapState.activeFocusId = memStarmapState.hoveredId || memStarmapState.selectedId;
  }
  const curFocusMix = Number(memStarmapState.focusMix) || 0;
  if (Math.abs(wantFocusMix - curFocusMix) > 0.006) {
    const blend = 1 - Math.exp(-dt * 18);
    memStarmapState.focusMix = curFocusMix + (wantFocusMix - curFocusMix) * blend;
    active = true;
  } else {
    memStarmapState.focusMix = wantFocusMix;
    if (wantFocusMix === 0) memStarmapState.activeFocusId = '';
  }

  if (Array.isArray(memStarmapState.ripples) && memStarmapState.ripples.length) {
    memStarmapState.ripples = memStarmapState.ripples.filter((rp) => (nowMs - rp.bornAt) <= 720);
    if (memStarmapState.ripples.length > 0) active = true;
  }
  if (memStarmapState.edgePulseOriginId && (nowMs - memStarmapState.edgePulseAt) <= 660) {
    active = true;
  } else if (memStarmapState.edgePulseOriginId) {
    memStarmapState.edgePulseOriginId = '';
  }

  return active;
}

function ensureMemStarmapAnimLoop() {
  if (memStarmapState.rafId) return;
  memStarmapState.lastTickMs = starmapNowMs();
  const tick = () => {
    memStarmapState.rafId = 0;
    if (memUiState.topTab !== 'starmap') {
      memStarmapState.simStepsLeft = 0;
      return;
    }
    const nowMs = starmapNowMs();
    const dtSec = memStarmapState.lastTickMs > 0 ? (nowMs - memStarmapState.lastTickMs) / 1000 : 0.016;
    memStarmapState.lastTickMs = nowMs;

    if (memStarmapState.simStepsLeft > 0) {
      stepMemStarmapPhysics(0.24);
      memStarmapState.simStepsLeft -= 1;
    }
    const visualBusy = stepMemStarmapVisualSprings(dtSec, nowMs);
    const highRate = Boolean(memStarmapState.simStepsLeft > 0 || memStarmapState.dragNode || memStarmapState.panning || visualBusy);
    const ambientOk = isMemStarmapAmbientEligible();

    if (highRate || (nowMs - (memStarmapState.lastAmbientDrawMs || 0)) >= 15.5) {
      memStarmapState.lastAmbientDrawMs = nowMs;
      drawMemStarmapFrame();
    }
    if (highRate || ambientOk) {
      memStarmapState.rafId = requestAnimationFrame(tick);
    } else {
      memStarmapState.lastTickMs = 0;
    }
  };
  memStarmapState.rafId = requestAnimationFrame(tick);
}
window.ensureMemStarmapAnimLoop = ensureMemStarmapAnimLoop;

function scheduleMemStarmapSettle(steps = 42) {
  memStarmapState.simStepsLeft = Math.max(memStarmapState.simStepsLeft, steps);
  ensureMemStarmapAnimLoop();
}

function zoomMemStarmapAt(factor, anchorSx, anchorSy) {
  const sx = Number.isFinite(anchorSx) ? anchorSx : (memStarmapState.width || 720) * 0.5;
  const sy = Number.isFinite(anchorSy) ? anchorSy : (memStarmapState.height || 500) * 0.5;
  const keepAnchor = memStarmapState.camMode === 'zoom'
    && Math.hypot(sx - memStarmapState.zoomAnchorSx, sy - memStarmapState.zoomAnchorSy) < 22;
  if (!keepAnchor) {
    memStarmapState.zoomAnchorSx = sx;
    memStarmapState.zoomAnchorSy = sy;
    memStarmapState.zoomAnchorWx = (sx - memStarmapState.panX) / memStarmapState.scale;
    memStarmapState.zoomAnchorWy = (sy - memStarmapState.panY) / memStarmapState.scale;
    memStarmapState.targetScale = memStarmapState.scale;
  }
  const baseTarget = memStarmapState.camMode === 'zoom' ? memStarmapState.targetScale : memStarmapState.scale;
  const nextTarget = Math.min(3.2, Math.max(0.35, baseTarget * factor));
  // 触及上下边界时注入轻微橡皮筋回弹速度，正常区间平滑累积弹簧势能
  if ((factor > 1 && baseTarget >= 3.19) || (factor < 1 && baseTarget <= 0.351)) {
    memStarmapState.logScaleVel += (factor > 1 ? 0.45 : -0.45);
  }
  memStarmapState.targetScale = nextTarget;
  memStarmapState.camMode = 'zoom';
  ensureMemStarmapAnimLoop();
}

function flyMemStarmapCameraTo(targetPanX, targetPanY, targetScale) {
  memStarmapState.targetScale = Math.min(3.2, Math.max(0.35, Number(targetScale) || memStarmapState.scale));
  memStarmapState.targetPanX = Number(targetPanX) || 0;
  memStarmapState.targetPanY = Number(targetPanY) || 0;
  memStarmapState.camMode = 'fly';
  ensureMemStarmapAnimLoop();
}

function animateMemStarmapToFit(padding = 44) {
  const fit = computeMemStarmapFitBox(padding);
  flyMemStarmapCameraTo(fit.panX, fit.panY, fit.scale);
}

function triggerMemStarmapNodeClickFx(nd, { focusCamera = 'edge', zoomIn = false } = {}) {
  if (!nd) return;
  const nowMs = starmapNowMs();
  const baseColor = starmapNodeColor(nd, true);
  const baseR = Number(nd.radius) || 8;

  // 1) 主节点 Q 弹绽放脉冲 + 一跳邻居节点微弹共鸣
  nd._scaleVel = (Number(nd._scaleVel) || 0) + 6.4;
  const nbs = memStarmapState.neighborsById.get(nd.id);
  if (nbs) {
    for (const nbId of nbs) {
      const nb = memStarmapState.nodeById.get(nbId);
      if (nb && isStarmapNodeVisible(nb)) {
        nb._scaleVel = (Number(nb._scaleVel) || 0) + 2.3;
      }
    }
  }

  // 2) 双层星环冲击波涟漪 + 8 颗飞散星尘
  const sparks = [];
  for (let i = 0; i < 8; i += 1) {
    const ang = (i * Math.PI * 2) / 8 + (nowMs % 17) * 0.04;
    sparks.push({
      ang,
      dist: baseR * 1.8 + 18 + (i % 3) * 10,
      r: 1.4 + (i % 2) * 0.8,
      white: i % 2 === 0,
    });
  }
  memStarmapState.ripples.push({
    x: nd.x,
    y: nd.y,
    baseR,
    color: baseColor,
    bornAt: nowMs,
    sparks,
  });
  if (memStarmapState.ripples.length > 6) {
    memStarmapState.ripples.shift();
  }

  // 3) 沿所有相连羁绊星轨发射光子流光脉冲
  memStarmapState.edgePulseOriginId = nd.id;
  memStarmapState.edgePulseAt = nowMs;

  // 4) 镜头弹性联动对焦
  const w = memStarmapState.width || 720;
  const h = memStarmapState.height || 500;
  if (zoomIn || focusCamera === 'center') {
    const nextScale = zoomIn
      ? Math.min(2.2, Math.max(memStarmapState.scale * 1.28, 1.32))
      : memStarmapState.scale;
    flyMemStarmapCameraTo(
      w * 0.5 - nd.x * nextScale,
      h * 0.5 - nd.y * nextScale,
      nextScale,
    );
  } else if (focusCamera === 'edge') {
    const sx = nd.x * memStarmapState.scale + memStarmapState.panX;
    const sy = nd.y * memStarmapState.scale + memStarmapState.panY;
    const marginX = w * 0.20;
    const marginY = h * 0.20;
    const nearEdge = sx < marginX || sx > (w - marginX) || sy < marginY || sy > (h - marginY);
    const pullRatio = nearEdge ? 0.72 : 0.16;
    const idealPanX = w * 0.5 - nd.x * memStarmapState.scale;
    const idealPanY = h * 0.5 - nd.y * memStarmapState.scale;
    flyMemStarmapCameraTo(
      memStarmapState.panX + (idealPanX - memStarmapState.panX) * pullRatio,
      memStarmapState.panY + (idealPanY - memStarmapState.panY) * pullRatio,
      memStarmapState.scale,
    );
  } else {
    ensureMemStarmapAnimLoop();
  }
}

function pulseMemStarmapInspector(box) {
  if (!box || !box.classList) return;
  box.classList.remove('is-inspector-pop');
  if (typeof box.offsetWidth === 'number') void box.offsetWidth;
  box.classList.add('is-inspector-pop');
}

function pickMemStarmapNodeAt(clientX, clientY) {
  const canvas = document.getElementById('memStarmapCanvas');
  if (!canvas) return null;
  const rect = canvas.getBoundingClientRect();
  const sx = clientX - rect.left;
  const sy = clientY - rect.top;
  const wx = (sx - memStarmapState.panX) / memStarmapState.scale;
  const wy = (sy - memStarmapState.panY) / memStarmapState.scale;
  let best = null;
  let bestPrio = -1;
  let bestDist = Infinity;
  for (let i = memStarmapState.nodes.length - 1; i >= 0; i -= 1) {
    const nd = memStarmapState.nodes[i];
    if (!isStarmapNodeVisible(nd)) continue;
    const mult = Math.max(1, Number(nd._renderScale) || 1);
    const hitR = Math.max(10, (Number(nd.radius) || 6) * mult + 5);
    const d = Math.hypot(wx - nd.x, wy - nd.y);
    if (d > hitR) continue;
    const prio = nd.type === 'group' ? 2 : (nd.type === 'member' ? 1 : 0);
    if (prio > bestPrio || (prio === bestPrio && d < bestDist)) {
      best = nd;
      bestPrio = prio;
      bestDist = d;
    }
  }
  return best;
}

function renderMemStarmapInspector(nd, { animate = true } = {}) {
  const box = document.getElementById('memStarmapInspector');
  if (!box) return;
  if (!nd || !isStarmapNodeVisible(nd)) {
    const wasEmpty = memStarmapState.inspectorModeSig === '__empty__' && box.children && box.children.length > 0;
    memStarmapState.inspectorModeSig = '__empty__';
    if (!wasEmpty) {
      box.innerHTML = '<div class="mem-empty-hint">🐾 点击图谱中任意头像或记忆毛球，查看好感羁绊、近期原话，或直接在侧栏置顶 ★5 核心记忆与永久卡。</div>';
      if (animate) pulseMemStarmapInspector(box);
    }
    return;
  }
  const nextSig = String(nd.id || '');
  const changedNode = memStarmapState.inspectorModeSig !== nextSig;
  memStarmapState.inspectorModeSig = nextSig;
  if (animate && changedNode) pulseMemStarmapInspector(box);
  const connEdges = memStarmapState.edges.filter((e) => isStarmapEdgeVisible(e) && (e.source === nd.id || e.target === nd.id));
  const neighborPills = connEdges.slice(0, 12).map((e) => {
    const otherId = e.source === nd.id ? e.target : e.source;
    const other = memStarmapState.nodeById.get(otherId);
    if (!other) return '';
    const kindIcon = e.kind === 'shared_topic' ? '🟣' : (e.kind === 'relation' ? '💗' : '🧶');
    return `<button type="button" class="mem-filter-pill" data-star-focus="${esc(other.id)}" style="font-size:11px;margin:2px">${kindIcon} ${esc(e.label ? `${e.label}: ` : '')}${esc(String(other.label || '').slice(0, 16))}</button>`;
  }).join('');

  if (nd.type === 'member') {
    const tagsHtml = Array.isArray(nd.tags) && nd.tags.length
      ? nd.tags.map((t) => `<span class="mem-cat-pill">#${esc(t)}</span>`).join(' ')
      : '<span class="meta">暂无兴趣标签</span>';
    const quotesHtml = Array.isArray(nd.recentQuotes) && nd.recentQuotes.length
      ? nd.recentQuotes.map((q) => `<div style="font-size:12px;padding:5px 8px;border-radius:8px;background:rgba(148,163,184,0.08)">“${esc(q.text)}” <span class="meta">· ${formatMemTime(q.createdAt)}</span></div>`).join('')
      : '<div class="meta">暂无近期原话快照</div>';
    const ownerPill = nd.isOwner ? '<span class="pill y" style="margin-left:4px">👑 主人</span>' : '';
    box.innerHTML = `
      <div style="display:flex;align-items:center;gap:10px">
        ${renderMemAvatarHtml(nd.userId, nd.label, false)}
        <div style="min-width:0">
          <div style="font-weight:700;font-size:14px">${esc(nd.label)}${ownerPill}</div>
          <div class="meta">QQ ${esc(nd.userId)} · 发言 ${nd.msgCount || 0} 条</div>
        </div>
      </div>
      <div>${renderAffectionBadgeHtml(nd.affinity, false, true)} <span class="meta">信任 ${nd.trust ?? 0} · 亲密 ${nd.intimacy ?? 0}</span></div>
      ${nd.relation ? `<div style="font-size:12.5px"><b>羁绊定位：</b>${esc(nd.relation)}</div>` : ''}
      ${nd.summary ? `<div style="font-size:12.5px;line-height:1.55">${esc(nd.summary)}</div>` : ''}
      <div>${tagsHtml}</div>
      <div><strong style="font-size:12px">💬 近期原话回响</strong><div style="display:flex;flex-direction:column;gap:5px;margin-top:5px">${quotesHtml}</div></div>
      ${neighborPills ? `<div><strong style="font-size:12px">🐾 相连羁绊与记忆 (${connEdges.length})</strong><div style="margin-top:4px">${neighborPills}</div></div>` : ''}
      <button type="button" class="small primary" id="memStarmapOpenMemberBtn">📂 打开完整记忆档案</button>`;
    bindAvatarFallbacks(box);
    document.getElementById('memStarmapOpenMemberBtn')?.addEventListener('click', () => {
      memUiState.groupId = String(nd.groupId || '');
      const gSel = document.getElementById('memGroupFilter');
      if (gSel) gSel.value = memUiState.groupId;
      memUiState.filter = 'all';
      memUiState.selectedKey = `${nd.groupId}:${nd.userId}`;
      memUiState.memberDetail = null;
      setMemTopTab('users');
      renderMemMemberList();
    });
  } else if (nd.type === 'fact') {
    const isStar5 = (Number(nd.importance) || 3) >= 5;
    const clarityBadges = formatMemClarityBadgeHtml(nd);
    const retPct = Number.isFinite(Number(nd.retentionScore)) ? Math.round(Number(nd.retentionScore) * 100) : 100;
    const degradedHint = (nd.clarityTier === 'fuzzy' || nd.clarityTier === 'trace')
      ? `<div class="meta" style="padding:6px 8px;border-radius:8px;background:rgba(245,158,11,0.09)">💡 此记忆当前处于「${esc(nd.clarityLabel || nd.clarityTier)}」降级态，猫猫主动通过 lookup 回想命中后将自动升温回鲜明。</div>`
      : '';
    box.innerHTML = `
      <div style="display:flex;flex-wrap:wrap;align-items:center;gap:4px"><span class="mem-cat-pill">${esc(nd.category || '事实')}</span> ${clarityBadges} ${isStar5 ? '<span class="mem-kind-pill apple-badge-amber">★5 核心</span>' : ''} ${nd.noInject ? '<span class="mem-kind-pill apple-badge-indigo">📌 永久卡</span>' : ''} <b>#${nd.factId}</b></div>
      <div style="font-size:13px;line-height:1.6;font-weight:500">${esc(nd.content || nd.label)}</div>
      <div><div class="meta">保留度 ${retPct}% · 重要度 ★${nd.importance || 3} · 印证 ×${nd.hits || 1}${nd.factKey ? ` · 属性键: ${esc(nd.factKey)}` : ''}</div><div class="mem-retention-meter" aria-hidden="true"><i style="width:${Math.max(8, Math.min(100, retPct))}%"></i></div></div>
      ${degradedHint}
      <div class="meta">作用域：${esc(nd.scope || 'global')} · 更新 ${formatMemTime(nd.updatedAt)}</div>
      <div class="row" style="gap:6px;flex-wrap:wrap;margin-top:2px">
        <button type="button" class="small${isStar5 ? '' : ' primary'}" id="memStarFactToggleStar5Btn">${isStar5 ? '☆ 取消 ★5 核心' : '⭐ 设为 ★5 核心'}</button>
        <button type="button" class="small" id="memStarFactTogglePinBtn">${nd.noInject ? '📤 恢复自动注入' : '📌 设为永久卡'}</button>
        <button type="button" class="small" id="memStarFactEditToggleBtn">✏️ 编辑</button>
        <button type="button" class="small is-subtle-danger" id="memStarFactArchiveBtn">归档</button>
      </div>
      <div id="memStarFactEditBox" hidden style="display:flex;flex-direction:column;gap:6px;padding:8px;border-radius:10px;background:rgba(148,163,184,0.09)">
        <input type="text" id="memStarFactKeyInp" value="${esc(nd.factKey || '')}" placeholder="属性键（可选，如 居住城市）">
        <textarea id="memStarFactContentInp" rows="3" placeholder="记忆正文（4~500 字）" style="width:100%;resize:vertical">${esc(nd.content || nd.label || '')}</textarea>
        <button type="button" class="small primary" id="memStarFactSaveBtn">💾 保存修改</button>
      </div>
      ${neighborPills ? `<div><strong style="font-size:12px">🐾 关联人物与同好共鸣</strong><div style="margin-top:4px">${neighborPills}</div></div>` : ''}`;

    const editBox = document.getElementById('memStarFactEditBox');
    if (editBox) editBox.style.display = 'none';
    document.getElementById('memStarFactEditToggleBtn')?.addEventListener('click', () => {
      if (!editBox) return;
      const nextHidden = !editBox.hidden;
      editBox.hidden = nextHidden;
      editBox.style.display = nextHidden ? 'none' : 'flex';
    });
    document.getElementById('memStarFactToggleStar5Btn')?.addEventListener('click', async function () {
      this.disabled = true;
      try {
        const nextImp = isStar5 ? 3 : 5;
        const res = await api('/api/memory-v2/fact-update', 'POST', { id: nd.factId, importance: nextImp });
        if (res?.ok) {
          nd.importance = nextImp;
          nd.radius = Math.round((3.4 + nextImp * 0.65 + (nd.noInject ? 0.8 : 0)) * 10) / 10;
          showConsoleToast(nextImp >= 5 ? '⭐ 已升级为 ★5 核心置顶记忆' : '已恢复为 ★3 普通记忆');
          renderMemStarmapInspector(nd);
          drawMemStarmapFrame();
          void refreshSqliteMemoryOverview();
        }
      } finally {
        this.disabled = false;
      }
    });
    document.getElementById('memStarFactTogglePinBtn')?.addEventListener('click', async function () {
      this.disabled = true;
      try {
        const nextPin = !nd.noInject;
        const res = await api('/api/memory-v2/fact-update', 'POST', { id: nd.factId, noInject: nextPin });
        if (res?.ok) {
          nd.noInject = nextPin;
          showConsoleToast(nextPin ? '📌 已设为永久记忆卡（0 自动注入且永不清理）' : '📤 已恢复按需自动注入');
          renderMemStarmapInspector(nd);
          drawMemStarmapFrame();
        }
      } finally {
        this.disabled = false;
      }
    });
    document.getElementById('memStarFactSaveBtn')?.addEventListener('click', async function () {
      const nextKey = document.getElementById('memStarFactKeyInp')?.value?.trim() || '';
      const nextContent = document.getElementById('memStarFactContentInp')?.value?.trim() || '';
      this.disabled = true;
      try {
        const res = await api('/api/memory-v2/fact-update', 'POST', {
          id: nd.factId,
          factKey: nextKey,
          content: nextContent,
        });
        if (res?.ok) {
          nd.factKey = nextKey;
          nd.content = nextContent;
          nd.label = nextContent.slice(0, 26);
          showConsoleToast('✅ 已在图谱中更新记忆内容');
          renderMemStarmapInspector(nd);
          drawMemStarmapFrame();
          void refreshSqliteMemoryOverview();
        } else {
          showConsoleToast('⚠️ 更新失败：请确认字数在 4~500 字之间');
        }
      } finally {
        this.disabled = false;
      }
    });
    document.getElementById('memStarFactArchiveBtn')?.addEventListener('click', async function () {
      this.disabled = true;
      try {
        const res = await api('/api/memory-v2/fact-archive', 'POST', { id: nd.factId });
        if (res?.ok !== false) {
          memStarmapState.nodes = memStarmapState.nodes.filter((x) => x.id !== nd.id);
          memStarmapState.edges = memStarmapState.edges.filter((e) => e.source !== nd.id && e.target !== nd.id);
          memStarmapState.nodeById.delete(nd.id);
          memStarmapState.selectedId = '';
          showConsoleToast('📦 已归档该记忆毛球');
          renderMemStarmapInspector(null);
          drawMemStarmapFrame();
          void refreshSqliteMemoryOverview();
        }
      } finally {
        this.disabled = false;
      }
    });
  } else if (nd.type === 'wiki') {
    box.innerHTML = `
      <div><span class="pill y">📔 猫猫每日手账</span></div>
      <div style="font-weight:700;font-size:13.5px">${esc(nd.label)}</div>
      <pre style="margin:0;padding:8px 10px;border-radius:8px;background:rgba(148,163,184,0.12);white-space:pre-wrap;font-size:12px;line-height:1.55">${esc(nd.summary || '（点击下方在 Wiki 页签查看全文）')}</pre>
      <button type="button" class="small primary" id="memStarmapOpenWikiBtn">📚 在 Wiki 页签阅读全文</button>`;
    document.getElementById('memStarmapOpenWikiBtn')?.addEventListener('click', () => {
      memWikiSelectedKey = nd.wikiKey || '';
      setMemTopTab('wiki');
    });
  } else {
    box.innerHTML = `
      <div><span class="pill g">🐾 猫窝中心</span></div>
      <div style="font-weight:700;font-size:14px">${esc(nd.label)}</div>
      <div style="font-size:12.5px;line-height:1.55">${esc(nd.summary || '该猫窝暂未填写群氛围摘要，可在「群共享记忆」页补充或运行夜间 Sleep 自动生成。')}</div>
      ${neighborPills ? `<div><strong style="font-size:12px">🐾 猫窝成员与记忆 (${connEdges.length})</strong><div style="margin-top:4px">${neighborPills}</div></div>` : ''}`;
  }

  box.querySelectorAll('[data-star-focus]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = memStarmapState.nodeById.get(btn.dataset.starFocus);
      if (!target) return;
      memStarmapState.selectedId = target.id;
      renderMemStarmapInspector(target);
      triggerMemStarmapNodeClickFx(target, { focusCamera: 'center', zoomIn: false });
    });
  });
}

function bindMemStarmapCanvasEvents() {
  if (memStarmapState.boundEvents) return;
  const canvas = document.getElementById('memStarmapCanvas');
  const tooltip = document.getElementById('memStarmapTooltip');
  if (!canvas) return;
  memStarmapState.boundEvents = true;

  canvas.addEventListener('pointerdown', (ev) => {
    if (ev.button !== undefined && ev.button !== 0) return;
    ev.preventDefault();
    const hit = pickMemStarmapNodeAt(ev.clientX, ev.clientY);
    memStarmapState.movedDuringDrag = false;
    memStarmapState.dragStartX = ev.clientX;
    memStarmapState.dragStartY = ev.clientY;
    canvas.setPointerCapture?.(ev.pointerId);
    canvas.classList.add('is-dragging');
    if (hit) {
      memStarmapState.dragNode = hit;
      memStarmapState.pressedId = hit.id;
      scheduleMemStarmapSettle(18);
    } else {
      memStarmapState.camMode = 'idle';
      memStarmapState.targetScale = memStarmapState.scale;
      memStarmapState.targetPanX = memStarmapState.panX;
      memStarmapState.targetPanY = memStarmapState.panY;
      memStarmapState.logScaleVel = 0;
      memStarmapState.scaleVel = 0;
      memStarmapState.panVelX = 0;
      memStarmapState.panVelY = 0;
      memStarmapState.panning = true;
    }
  });

  canvas.addEventListener('pointermove', (ev) => {
    const rect = canvas.getBoundingClientRect();
    if (memStarmapState.dragNode) {
      const dx = ev.clientX - memStarmapState.dragStartX;
      const dy = ev.clientY - memStarmapState.dragStartY;
      if (Math.hypot(dx, dy) > 3) {
        memStarmapState.movedDuringDrag = true;
        memStarmapState.pressedId = '';
      }
      memStarmapState.dragNode.x = (ev.clientX - rect.left - memStarmapState.panX) / memStarmapState.scale;
      memStarmapState.dragNode.y = (ev.clientY - rect.top - memStarmapState.panY) / memStarmapState.scale;
      scheduleMemStarmapSettle(10);
      return;
    }
    if (memStarmapState.panning) {
      const dx = ev.clientX - memStarmapState.dragStartX;
      const dy = ev.clientY - memStarmapState.dragStartY;
      if (Math.hypot(dx, dy) > 3) memStarmapState.movedDuringDrag = true;
      memStarmapState.panX += dx;
      memStarmapState.panY += dy;
      memStarmapState.targetPanX = memStarmapState.panX;
      memStarmapState.targetPanY = memStarmapState.panY;
      memStarmapState.dragStartX = ev.clientX;
      memStarmapState.dragStartY = ev.clientY;
      drawMemStarmapFrame();
      return;
    }
    const hit = pickMemStarmapNodeAt(ev.clientX, ev.clientY);
    const nextHover = hit ? hit.id : '';
    if (nextHover !== memStarmapState.hoveredId) {
      memStarmapState.hoveredId = nextHover;
      canvas.style.cursor = hit ? 'pointer' : 'grab';
      ensureMemStarmapAnimLoop();
    }
    if (tooltip) {
      if (hit) {
        const factClaritySuffix = hit.type === 'fact' && hit.clarityLabel
          ? `(${hit.clarityLabel}${hit.firstEraProtected ? '·🌱初遇' : ''})`
          : '';
        const typeTag = hit.type === 'member'
          ? (hit.isOwner ? '👑 主人' : `🐾 群友${hit.stageLabel ? `(${hit.stageLabel})` : ''}`)
          : (hit.type === 'fact' ? `🧶 记忆${factClaritySuffix}` : (hit.type === 'wiki' ? '📔 手账' : '🐾 猫窝'));
        const desc = hit.content || hit.summary || hit.relation || '';
        tooltip.innerHTML = `<b>${esc(typeTag)} · ${esc(hit.label)}</b>${desc ? `<div style="margin-top:2px;opacity:.86">${esc(String(desc).slice(0, 72))}</div>` : ''}`;
        tooltip.style.left = `${Math.min(rect.width - 250, Math.max(8, ev.clientX - rect.left + 14))}px`;
        tooltip.style.top = `${Math.min(rect.height - 70, Math.max(8, ev.clientY - rect.top + 14))}px`;
        tooltip.hidden = false;
      } else {
        tooltip.hidden = true;
      }
    }
  });

  const finishPointer = (ev) => {
    canvas.classList.remove('is-dragging');
    const wasNode = memStarmapState.dragNode;
    const moved = memStarmapState.movedDuringDrag;
    memStarmapState.pressedId = '';
    memStarmapState.dragNode = null;
    memStarmapState.panning = false;
    if (!moved && ev.type === 'pointerup') {
      const hit = wasNode || pickMemStarmapNodeAt(ev.clientX, ev.clientY);
      const prevSelectedId = memStarmapState.selectedId;
      const nextSelectedId = hit ? hit.id : '';
      memStarmapState.selectedId = nextSelectedId;
      if (hit) {
        renderMemStarmapInspector(hit, { animate: prevSelectedId !== nextSelectedId });
        triggerMemStarmapNodeClickFx(hit, { focusCamera: 'edge', zoomIn: false });
      } else if (prevSelectedId) {
        renderMemStarmapInspector(null, { animate: false });
        ensureMemStarmapAnimLoop();
      } else {
        ensureMemStarmapAnimLoop();
      }
    } else {
      ensureMemStarmapAnimLoop();
    }
  };
  canvas.addEventListener('pointerup', finishPointer);
  canvas.addEventListener('pointercancel', finishPointer);
  canvas.addEventListener('pointerleave', () => {
    if (tooltip) tooltip.hidden = true;
    memStarmapState.pressedId = '';
    if (!memStarmapState.dragNode && !memStarmapState.panning && memStarmapState.hoveredId) {
      memStarmapState.hoveredId = '';
      ensureMemStarmapAnimLoop();
    }
  });

  canvas.addEventListener('dblclick', (ev) => {
    ev.preventDefault();
    const hit = pickMemStarmapNodeAt(ev.clientX, ev.clientY);
    if (hit) {
      memStarmapState.selectedId = hit.id;
      renderMemStarmapInspector(hit);
      triggerMemStarmapNodeClickFx(hit, { focusCamera: 'center', zoomIn: true });
    } else {
      animateMemStarmapToFit();
    }
  });

  canvas.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const mx = ev.clientX - rect.left;
    const my = ev.clientY - rect.top;
    const rawDelta = Math.max(-160, Math.min(160, Number(ev.deltaY) || 0));
    const factor = rawDelta === 0
      ? 1
      : (Math.abs(rawDelta) < 48 ? Math.exp(-rawDelta * 0.0042) : (rawDelta < 0 ? 1.18 : 0.847));
    zoomMemStarmapAt(factor, mx, my);
  }, { passive: false });

  if (typeof ResizeObserver === 'function') {
    const roTarget = canvas.parentElement || canvas;
    const ro = new ResizeObserver(() => {
      if (memUiState.topTab !== 'starmap') return;
      const cssSize = readMemStarmapCanvasCssSize(canvas, 720, 490);
      const nextW = Math.max(300, cssSize.w);
      const nextH = Math.max(320, cssSize.h);
      const prevW = memStarmapState.width;
      const prevH = memStarmapState.height;
      if (prevW > 0 && prevH > 0 && (Math.abs(nextW - prevW) >= 2 || Math.abs(nextH - prevH) >= 2)) {
        const shiftX = (nextW - prevW) * 0.5;
        const shiftY = (nextH - prevH) * 0.5;
        for (const nd of memStarmapState.nodes) {
          nd.x += shiftX;
          nd.y += shiftY;
        }
        drawMemStarmapFrame();
      }
    });
    ro.observe(roTarget);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      pauseMemStarmapLoop();
    } else if (isMemStarmapAmbientEligible()) {
      ensureMemStarmapAnimLoop();
    }
  });

  if (typeof MutationObserver === 'function') {
    const themeMo = new MutationObserver(() => {
      if (memUiState.topTab === 'starmap') {
        drawMemStarmapFrame();
        if (isMemStarmapAmbientEligible()) ensureMemStarmapAnimLoop();
      }
    });
    themeMo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }

  document.querySelectorAll('[data-starmap-layer]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.starmapLayer;
      if (!key || !(key in memStarmapState.layers)) return;
      memStarmapState.layers[key] = !memStarmapState.layers[key];
      if (key === 'peopleOnly' && memStarmapState.layers.peopleOnly) {
        memStarmapState.layers.coreFactsOnly = false;
      } else if (key === 'coreFactsOnly' && memStarmapState.layers.coreFactsOnly) {
        memStarmapState.layers.peopleOnly = false;
      }
      document.querySelectorAll('[data-starmap-layer]').forEach((b) => {
        const k = b.dataset.starmapLayer;
        b.classList.toggle('is-active', Boolean(memStarmapState.layers[k]));
      });
      const sel = memStarmapState.selectedId ? memStarmapState.nodeById.get(memStarmapState.selectedId) : null;
      renderMemStarmapInspector(sel || null);
      scheduleMemStarmapSettle(48);
    });
  });
}

async function loadMemStarmapTab({ softRefresh = false } = {}) {
  const canvas = document.getElementById('memStarmapCanvas');
  const metaEl = document.getElementById('memStarmapMetaText');
  if (!canvas) return;
  bindMemStarmapCanvasEvents();
  const seq = ++memStarmapState.reqSeq;
  memStarmapState.inFlight = true;
  if (metaEl && (!softRefresh || !memStarmapState.nodes.length)) {
    metaEl.textContent = '正在展开喵星羁绊图谱…';
  }
  try {
    const qs = new URLSearchParams({ limitNodes: '140' });
    const tv = String(memStarmapState.targetValue || '').trim();
    if (tv.startsWith('scope:')) {
      qs.set('scope', tv.slice(6));
    } else if (tv) {
      qs.set('groupId', tv);
    }
    const r = await api('/api/memory-v2/starmap?' + qs.toString());
    if (seq !== memStarmapState.reqSeq || !r?.ok) return;
    const loadedTs = typeof Date !== 'undefined' ? Date.now() : starmapNowMs();
    memStarmapState.lastLoadedAt = loadedTs;
    if (typeof __memTabFetchAt !== 'undefined' && __memTabFetchAt) {
      __memTabFetchAt.starmap = loadedTs;
    }

    const gSel = document.getElementById('memStarmapGroupFilter');
    if (gSel) {
      const gNames = r.groupNames || {};
      const groups = [...new Set((Array.isArray(r.groups) ? r.groups : []).map((g) => String(g || '').replace(/\D/g, '')).filter(Boolean))];
      const privContacts = Array.isArray(r.privateContacts) ? r.privateContacts : [];
      const validVals = new Set(['']);
      const pubOpts = groups.map((g) => {
        validVals.add(g);
        const lbl = gNames[g] ? `🐾 ${gNames[g]} (${g})` : `🐾 群 ${g}`;
        return `<option value="${esc(g)}">${esc(lbl)}</option>`;
      }).join('');
      const privOpts = privContacts.map((c) => {
        const val = `scope:private:${c.uid}`;
        validVals.add(val);
        const prefix = c.isOwner ? '👑 ' : '🔒 ';
        return `<option value="${esc(val)}">${prefix}${esc(c.label)} (${esc(c.uid)})</option>`;
      }).join('');
      const nextSelHtml = '<option value="">🌐 全部公开猫窝</option>'
        + (pubOpts ? `<optgroup label="🐾 公开群聊猫窝">${pubOpts}</optgroup>` : '')
        + (privOpts ? `<optgroup label="🔒 单好友私聊猫窝（严格物理隔离）">${privOpts}</optgroup>` : '');
      if (gSel.innerHTML !== nextSelHtml) {
        gSel.innerHTML = nextSelHtml;
      }
      gSel.value = validVals.has(tv) ? tv : '';
    }

    const cssSize = readMemStarmapCanvasCssSize(canvas, 720, 500);
    const w = Math.max(360, cssSize.w);
    const h = Math.max(340, cssSize.h);
    const sizeChanged = Math.abs(w - (memStarmapState.width || 0)) > 4 || Math.abs(h - (memStarmapState.height || 0)) > 4;
    memStarmapState.width = w;
    memStarmapState.height = h;
    if (!memStarmapState.bgStars.length || sizeChanged) {
      buildMemStarmapBgStars(w, h);
    }

    const rawNodes = Array.isArray(r.nodes) ? r.nodes : [];
    const rawEdges = Array.isArray(r.edges) ? r.edges : [];
    const graphSig = `${tv}|${rawNodes.map((n) => `${n.id}:${n.importance || ''}:${n.affinity || ''}:${n.noInject ? 1 : 0}`).join(',')}|${rawEdges.length}`;
    if (softRefresh && memStarmapState.nodes.length > 0 && memStarmapState.lastGraphSig === graphSig) {
      const st = r.stats || {};
      if (metaEl) {
        const modeLabel = tv.startsWith('scope:private:') ? '🔒 单好友私聊视图 · ' : '';
        metaEl.textContent = `${modeLabel}节点 ${st.totalNodes || memStarmapState.nodes.length}（群友 ${st.members || 0} · 毛球 ${st.facts || 0} · 手账 ${st.wikis || 0}）· 连线 ${st.totalEdges || rawEdges.length}（羁绊 ${st.relationEdges || 0} · 同好 ${st.sharedTopicEdges || 0}）`;
      }
      ensureMemStarmapAnimLoop();
      return;
    }
    memStarmapState.lastGraphSig = graphSig;
    const cx = w * 0.5;
    const cy = h * 0.5;

    // 按各群成员规模动态扩展轨道半径 + 多群无重叠分区坐标
    const memberCountByGid = new Map();
    for (const nd of rawNodes) {
      if (nd.type === 'member') {
        const gid = resolveNodeHomeGroupId(nd);
        memberCountByGid.set(gid, (memberCountByGid.get(gid) || 0) + 1);
      }
    }
    const groupHubs = rawNodes.filter((n) => n.type === 'group');
    for (const hub of groupHubs) {
      const cnt = memberCountByGid.get(String(hub.groupId || '')) || 1;
      hub.orbitRadius = computeStarmapGroupOrbitRadius(cnt);
    }
    const maxOrbitR = Math.max(115, ...groupHubs.map((g) => g.orbitRadius || 115));

    const hubAnchorByGid = new Map();
    const nonGlobalHubs = groupHubs.filter((n) => n.groupId !== 'global');
    if (groupHubs.length <= 1) {
      if (groupHubs[0]) hubAnchorByGid.set(String(groupHubs[0].groupId || ''), { x: cx, y: cy, id: groupHubs[0].id });
    } else {
      const globalHub = groupHubs.find((n) => n.groupId === 'global');
      const useCenterGlobal = Boolean(globalHub && nonGlobalHubs.length >= 2);
      if (useCenterGlobal) {
        hubAnchorByGid.set('global', { x: cx, y: cy, id: globalHub.id });
      }
      const ringList = useCenterGlobal ? nonGlobalHubs : groupHubs;
      if (ringList.length === 2 && !useCenterGlobal) {
        const sep = maxOrbitR + 135;
        hubAnchorByGid.set(String(ringList[0].groupId || ''), { x: cx - sep, y: cy, id: ringList[0].id });
        hubAnchorByGid.set(String(ringList[1].groupId || ''), { x: cx + sep, y: cy, id: ringList[1].id });
      } else {
        const minArcSep = maxOrbitR * 2 + 120;
        const ringR = Math.max(maxOrbitR + 145, minArcSep / (2 * Math.sin(Math.PI / Math.max(2, ringList.length))));
        const orbitRx = ringR * 1.15;
        const orbitRy = ringR * 0.92;
        ringList.forEach((hub, i) => {
          const theta = -Math.PI * 0.5 + (i * Math.PI * 2) / Math.max(1, ringList.length);
          hubAnchorByGid.set(String(hub.groupId || ''), {
            x: cx + Math.cos(theta) * orbitRx,
            y: cy + Math.sin(theta) * orbitRy,
            id: hub.id,
          });
        });
      }
    }

    // 按类型分层径向初值：先放猫窝中心 -> 群友均布在动态轨道环 -> 毛球放所属群友外侧扇区
    const ownerMemberIdByFactId = new Map();
    const factTotalByOwner = new Map();
    for (const e of rawEdges) {
      if (e.kind === 'ownership' && String(e.source || '').startsWith('member:') && String(e.target || '').startsWith('fact:')) {
        ownerMemberIdByFactId.set(e.target, e.source);
        factTotalByOwner.set(e.source, (factTotalByOwner.get(e.source) || 0) + 1);
      }
    }

    const orbitRadiusByGid = new Map(groupHubs.map((g) => [String(g.groupId || ''), g.orbitRadius || 115]));
    const memberSlotByGid = new Map();
    const memberInitPos = new Map();
    const outerSlotByGid = new Map();
    const ownerFactSlot = new Map();
    const initializedById = new Map();

    for (const nd of rawNodes) {
      if (nd.type !== 'group') continue;
      const homeGid = resolveNodeHomeGroupId(nd);
      const anc = hubAnchorByGid.get(homeGid) || { x: cx, y: cy, id: nd.id };
      initializedById.set(nd.id, {
        ...nd,
        anchorX: anc.x,
        anchorY: anc.y,
        homeHubId: '',
        x: anc.x,
        y: anc.y,
        vx: 0,
        vy: 0,
      });
    }

    for (const nd of rawNodes) {
      if (nd.type !== 'member') continue;
      const homeGid = resolveNodeHomeGroupId(nd);
      const anc = hubAnchorByGid.get(homeGid) || { x: cx, y: cy, id: '' };
      const k = memberSlotByGid.get(homeGid) || 0;
      memberSlotByGid.set(homeGid, k + 1);
      const total = Math.max(1, memberCountByGid.get(homeGid) || 1);
      const baseR = orbitRadiusByGid.get(homeGid) || 115;
      const r = baseR + (k % 2 === 0 ? 4 : -4);
      const ang = -Math.PI * 0.5 + (k * Math.PI * 2) / total;
      const mx = anc.x + Math.cos(ang) * r;
      const my = anc.y + Math.sin(ang) * r;
      memberInitPos.set(nd.id, { x: mx, y: my, ang, hx: anc.x, hy: anc.y });
      initializedById.set(nd.id, {
        ...nd,
        anchorX: anc.x,
        anchorY: anc.y,
        homeHubId: anc.id,
        x: mx,
        y: my,
        vx: 0,
        vy: 0,
      });
    }

    for (let idx = 0; idx < rawNodes.length; idx += 1) {
      const nd = rawNodes[idx];
      if (nd.type === 'group' || nd.type === 'member') continue;
      const homeGid = resolveNodeHomeGroupId(nd);
      const anc = hubAnchorByGid.get(homeGid) || { x: cx, y: cy, id: '' };
      const ownerId = ownerMemberIdByFactId.get(nd.id) || '';
      const ownerPos = ownerId ? memberInitPos.get(ownerId) : null;
      let nx;
      let ny;
      if (ownerPos) {
        const slot = ownerFactSlot.get(ownerId) || 0;
        ownerFactSlot.set(ownerId, slot + 1);
        const totalForOwner = factTotalByOwner.get(ownerId) || 1;
        const fanAng = ownerPos.ang + (slot - (totalForOwner - 1) * 0.5) * 0.28;
        const distFromMember = 58 + (slot % 3) * 18;
        nx = ownerPos.x + Math.cos(fanAng) * distFromMember;
        ny = ownerPos.y + Math.sin(fanAng) * distFromMember;
      } else {
        const k = outerSlotByGid.get(homeGid) || 0;
        outerSlotByGid.set(homeGid, k + 1);
        const baseR = (orbitRadiusByGid.get(homeGid) || 115) + 72 + (idx % 2) * 20;
        const ang = -Math.PI * 0.5 + k * (Math.PI * (3 - Math.sqrt(5)));
        nx = anc.x + Math.cos(ang) * baseR;
        ny = anc.y + Math.sin(ang) * baseR;
      }
      initializedById.set(nd.id, {
        ...nd,
        ownerNodeId: ownerId,
        anchorX: anc.x,
        anchorY: anc.y,
        homeHubId: anc.id,
        x: nx,
        y: ny,
        vx: 0,
        vy: 0,
      });
    }

    memStarmapState.nodes = rawNodes.map((nd) => initializedById.get(nd.id));
    memStarmapState.edges = rawEdges;
    memStarmapState.nodeById = new Map(memStarmapState.nodes.map((n) => [n.id, n]));
    const nbMap = new Map();
    for (const n of memStarmapState.nodes) nbMap.set(n.id, new Set());
    for (const e of rawEdges) {
      nbMap.get(e.source)?.add(e.target);
      nbMap.get(e.target)?.add(e.source);
    }
    memStarmapState.neighborsById = nbMap;

    // 同步预热 95 步消除初始抖动，自动适配画布视口后触发群星点亮绽放与 ~36 帧平滑收敛（闲时 0% CPU）
    for (let s = 0; s < 95; s += 1) stepMemStarmapPhysics(0.32);
    fitMemStarmapToView();
    for (let idx = 0; idx < memStarmapState.nodes.length; idx += 1) {
      const nd = memStarmapState.nodes[idx];
      if (!nd) continue;
      if (softRefresh) {
        nd._renderScale = 1;
        nd._scaleVel = 0;
      } else {
        nd._renderScale = nd.type === 'group' ? 0.68 : 0.74;
        nd._scaleVel = 2.8 + (idx % 5) * 0.45;
      }
    }
    const st = r.stats || {};
    if (metaEl) {
      const modeLabel = tv.startsWith('scope:private:') ? '🔒 单好友私聊视图 · ' : '';
      metaEl.textContent = `${modeLabel}节点 ${st.totalNodes || memStarmapState.nodes.length}（群友 ${st.members || 0} · 毛球 ${st.facts || 0} · 手账 ${st.wikis || 0}）· 连线 ${st.totalEdges || rawEdges.length}（羁绊 ${st.relationEdges || 0} · 同好 ${st.sharedTopicEdges || 0}）`;
    }
    const selNode = memStarmapState.selectedId ? memStarmapState.nodeById.get(memStarmapState.selectedId) : null;
    renderMemStarmapInspector(selNode || null, { animate: false });
    scheduleMemStarmapSettle(softRefresh ? 12 : 36);
  } catch (err) {
    if (metaEl) metaEl.textContent = '图谱加载失败：' + (err?.message ?? err);
  } finally {
    if (seq === memStarmapState.reqSeq) memStarmapState.inFlight = false;
  }
}

document.getElementById('memStarmapGroupFilter')?.addEventListener('change', (ev) => {
  memStarmapState.targetValue = ev.target.value || '';
  memStarmapState.selectedId = '';
  void loadMemStarmapTab();
});
document.getElementById('memStarmapSearchInput')?.addEventListener('input', (ev) => {
  memStarmapState.search = ev.target.value || '';
  ensureMemStarmapAnimLoop();
});
document.getElementById('memStarmapResetViewBtn')?.addEventListener('click', () => {
  animateMemStarmapToFit();
});
document.getElementById('memStarmapZoomReadout')?.addEventListener('click', () => {
  animateMemStarmapToFit();
});
document.getElementById('memStarmapZoomInBtn')?.addEventListener('click', () => {
  zoomMemStarmapAt(1.26);
});
document.getElementById('memStarmapZoomOutBtn')?.addEventListener('click', () => {
  zoomMemStarmapAt(1 / 1.26);
});
document.getElementById('memStarmapRefreshBtn')?.addEventListener('click', () => void loadMemStarmapTab());
