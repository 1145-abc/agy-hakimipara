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
const memAvatarInFlightMap = new Map();

function fetchMemAvatarDataUriMcp(uid) {
  const cleanUid = String(uid || '').trim();
  if (!cleanUid) return Promise.resolve('ERR');
  const cached = memAvatarDataUriCache.get(cleanUid);
  if (cached) return Promise.resolve(cached);
  const existing = memAvatarInFlightMap.get(cleanUid);
  if (existing) return existing;
  const p = api(`/api/memory-v2/avatar?uid=${encodeURIComponent(cleanUid)}&format=json`)
    .then((r) => {
      const val = (r?.ok && r.dataUri) ? r.dataUri : 'ERR';
      memAvatarDataUriCache.set(cleanUid, val);
      return val;
    })
    .catch(() => {
      memAvatarDataUriCache.set(cleanUid, 'ERR');
      return 'ERR';
    })
    .finally(() => {
      memAvatarInFlightMap.delete(cleanUid);
    });
  memAvatarInFlightMap.set(cleanUid, p);
  return p;
}

function applyResolvedAvatarToImg(img, val) {
  if (!img || !img.isConnected) return;
  if (!val || val === 'ERR') {
    img.style.display = 'none';
    if (img.nextElementSibling) img.nextElementSibling.style.display = '';
  } else {
    img.src = val;
    img.style.display = 'block';
    if (img.nextElementSibling) img.nextElementSibling.style.display = 'none';
  }
}

function loadAvatarViaMcpProxy(img, uid) {
  if (!uid || !img || !img.isConnected) return;
  const cached = memAvatarDataUriCache.get(uid);
  if (cached) {
    applyResolvedAvatarToImg(img, cached);
    return;
  }
  void fetchMemAvatarDataUriMcp(uid).then((val) => {
    applyResolvedAvatarToImg(img, val);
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
  if (tab === 'users') {
    const profList = document.getElementById('memV2ProfileList');
    if (profList?.__memAvatarsDeferred) {
      profList.__memAvatarsDeferred = false;
      bindAvatarFallbacks(profList);
    }
    if (profList?.__memDetailDeferred) {
      profList.__memDetailDeferred = false;
      renderMemDetailPane(null, true);
    }
  } else {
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
          <div id="memPubFactList" class="mem-fact-list" style="max-height:240px">${pubFactRows}</div>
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
        <div id="memDmFactList" class="mem-fact-list" style="max-height:180px">${dmFactRows}</div>
      </div>

      <div class="row" style="justify-content:flex-end;gap:10px">
        <button type="button" class="primary" id="memSaveProfileBtn">💾 保存画像全部修改</button>
      </div>`;
  } else if (memUiState.innerTab === 'archive') {
    const relRows = relations.length
      ? relations.map((r) => `<div class="mem-joke-row" data-rel-id="${r.id}"><div style="min-width:0"><b>${esc(r.relation)}</b> → ${esc(r.target_name || r.target_uid)} ${r.target_uid ? `<span class="meta">(${esc(r.target_uid)})</span>` : ''}${r.note ? `<div class="meta">${esc(r.note)}</div>` : ''}</div><button type="button" class="small is-subtle-danger" data-rel-del="${r.id}" style="white-space:nowrap;flex-shrink:0">删除</button></div>`).join('')
      : '<div class="meta">暂无人物关系图谱记录，可在上方添加 TA 与其他群友的关系。</div>';
    const archRows = archivedFacts.length
      ? archivedFacts.map((f) => renderArchivedFactRowHtml(f)).join('')
      : '<div class="meta">暂无已归档历史条目。</div>';

    innerHtml = `
      <div class="mem-sub-section">
        <strong id="memRelSecTitle">🕸️ 人物关系图谱（${relations.length} 条）</strong>
        <div class="mem-fact-compose">
          <input type="text" id="memRelType" placeholder="关系（如：室友/师徒/队友）" style="max-width:150px">
          <input type="text" id="memRelTargetName" placeholder="对方昵称" style="max-width:130px">
          <input type="text" id="memRelTargetUid" placeholder="对方 QQ(可选)" style="max-width:130px">
          <input type="text" id="memRelNote" placeholder="补充说明(可选)" style="flex:1;min-width:140px">
          <button type="button" class="small primary" id="memRelAddBtn">➕ 添加关系</button>
        </div>
        <div id="memRelList" class="mem-fact-list" style="max-height:200px">${relRows}</div>
      </div>
      <div class="mem-sub-section">
        <strong id="memArchFactSecTitle">📦 记忆历史与归档（${archivedFacts.length} 条）</strong>
        <div id="memArchivedFactsList" class="mem-fact-list" style="max-height:240px">${archRows}</div>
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

  const curRenderKey = `${prof.groupId}|${prof.userId}|${memUiState.innerTab}`;
  const isSameRenderedView = pane.dataset.renderedKey === curRenderKey;
  const savedListScrolls = new Map();
  if (isSameRenderedView) {
    for (const lid of ['memPubFactList', 'memJokesList', 'memDmFactList', 'memRelList', 'memArchivedFactsList', 'memArchivedJokesList']) {
      const lEl = document.getElementById(lid);
      if (lEl && lEl.scrollTop > 0) savedListScrolls.set(lid, lEl.scrollTop);
    }
  }
  const prevWinX = isSameRenderedView && typeof window !== 'undefined' ? (Number(window.scrollX ?? window.pageXOffset) || 0) : 0;
  const prevWinY = isSameRenderedView && typeof window !== 'undefined' ? (Number(window.scrollY ?? window.pageYOffset) || 0) : 0;

  pane.dataset.renderedKey = curRenderKey;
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
  if (typeof window.scanAuroraSelects === 'function') window.scanAuroraSelects(pane);
  if (typeof window.__lgMonochromeIcons?.normalizeSubtree === 'function') window.__lgMonochromeIcons.normalizeSubtree(pane);
  if (isSameRenderedView) {
    for (const [lid, top] of savedListScrolls.entries()) {
      const lEl = document.getElementById(lid);
      if (lEl) lEl.scrollTop = top;
    }
    if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
      const curY = Number(window.scrollY ?? window.pageYOffset) || 0;
      if (Math.abs(curY - prevWinY) > 1) {
        try { window.scrollTo(prevWinX, prevWinY); } catch {}
      }
    }
  }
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

  const syncDetailCountBadgesInPlace = () => {
    const detCur = memUiState.memberDetail;
    const pubCnt = Array.isArray(detCur?.publicFacts) ? detCur.publicFacts.length : publicFacts.length;
    const relCnt = Array.isArray(detCur?.relations) ? detCur.relations.length : relations.length;
    const archFactCnt = Array.isArray(detCur?.archivedFacts) ? detCur.archivedFacts.length : archivedFacts.length;
    const archJokeCnt = Array.isArray(memUiState.draftArchivedJokes) ? memUiState.draftArchivedJokes.length : 0;
    const pubBadge = document.getElementById('memPubSecBadge');
    if (pubBadge) {
      pubBadge.dataset.factCount = String(pubCnt);
      pubBadge.textContent = `${pubCnt} 条事实 · ${memUiState.draftJokes.length} 个梗`;
    }
    const relTitle = document.getElementById('memRelSecTitle');
    if (relTitle) relTitle.textContent = `🕸️ 人物关系图谱（${relCnt} 条）`;
    const archTitle = document.getElementById('memArchFactSecTitle');
    if (archTitle) archTitle.textContent = `📦 记忆历史与归档（${archFactCnt} 条）`;
    const archTab = pane.querySelector('[data-mem-inner="archive"]');
    if (archTab) {
      const baseCnt = relCnt + archFactCnt;
      archTab.dataset.baseArchCount = String(baseCnt);
      archTab.textContent = `关系与归档 (${baseCnt + archJokeCnt})`;
    }
  };

  const handleDetailFactAction = (info) => {
    const detCur = memUiState.memberDetail;
    const fid = Number(info?.id) || 0;
    if (!detCur || !detCur.profile
      || String(detCur.profile.groupId) !== String(prof.groupId)
      || String(detCur.profile.userId) !== String(prof.userId)
      || !fid || !info?.action) {
      reloadMember();
      return;
    }
    const pubArr = Array.isArray(detCur.publicFacts) ? detCur.publicFacts : (detCur.publicFacts = []);
    const dmArr = Array.isArray(detCur.dmFacts) ? detCur.dmFacts : (detCur.dmFacts = []);
    const archArr = Array.isArray(detCur.archivedFacts) ? detCur.archivedFacts : (detCur.archivedFacts = []);

    const removeRowInPlace = (listId, emptyHtml) => {
      const listEl = document.getElementById(listId);
      const rowEl = info.rowEl?.isConnected ? info.rowEl : listEl?.querySelector?.(`[data-fact-id="${fid}"]`);
      withPreservedScroll(listEl, () => {
        if (rowEl && rowEl.parentNode) rowEl.remove();
        if (listEl && !listEl.querySelector('.mem-fact-item')) {
          listEl.innerHTML = emptyHtml;
        }
      });
    };

    if (info.action === 'archive') {
      const fromPub = pubArr.find((x) => Number(x.id) === fid);
      const fromDm = fromPub ? null : dmArr.find((x) => Number(x.id) === fid);
      const hit = fromPub || fromDm;
      if (fromPub) detCur.publicFacts = pubArr.filter((x) => Number(x.id) !== fid);
      if (fromDm) detCur.dmFacts = dmArr.filter((x) => Number(x.id) !== fid);
      if (hit) detCur.archivedFacts = [{ ...hit, archived: 1, updated_at: Date.now() }, ...archArr.filter((x) => Number(x.id) !== fid)];
      removeRowInPlace(
        fromDm ? 'memDmFactList' : 'memPubFactList',
        fromDm
          ? '<div class="meta">暂无私聊专属事实，仅私聊场景会写入与召回。</div>'
          : '<div class="meta">暂无公开事实条目，可点击右上角「⚡ 整理画像」自动提炼或在下方添加。</div>',
      );
      syncDetailCountBadgesInPlace();
      void refreshSqliteMemoryOverview({ skipDetailRender: true });
      return;
    }

    if (info.action === 'restore' || info.action === 'delete' || info.action === 'undo-supersede') {
      const hit = archArr.find((x) => Number(x.id) === fid);
      detCur.archivedFacts = archArr.filter((x) => Number(x.id) !== fid);
      if (info.action === 'restore' || info.action === 'undo-supersede') {
        if (hit) {
          const restored = { ...hit, archived: 0, superseded_by: 0, updated_at: Date.now() };
          if (restored.visibility === 'dm') {
            detCur.dmFacts = [restored, ...dmArr.filter((x) => Number(x.id) !== fid)];
          } else {
            detCur.publicFacts = [restored, ...pubArr.filter((x) => Number(x.id) !== fid)];
          }
        }
        let archivedSucc = null;
        const succId = Number(info.response?.archivedSuccessorId) || 0;
        if (succId > 0) {
          const succ = pubArr.find((x) => Number(x.id) === succId) || dmArr.find((x) => Number(x.id) === succId);
          detCur.publicFacts = detCur.publicFacts.filter((x) => Number(x.id) !== succId);
          detCur.dmFacts = detCur.dmFacts.filter((x) => Number(x.id) !== succId);
          if (succ) {
            archivedSucc = { ...succ, archived: 1, updated_at: Date.now() };
            detCur.archivedFacts = [archivedSucc, ...detCur.archivedFacts];
          }
        }
        if (archivedSucc) {
          const archListEl = document.getElementById('memArchivedFactsList');
          withPreservedScroll(archListEl, () => {
            if (archListEl) {
              archListEl.innerHTML = detCur.archivedFacts.map((f) => renderArchivedFactRowHtml(f)).join('');
              bindFactRowActions(archListEl, handleDetailFactAction);
            }
          });
          syncDetailCountBadgesInPlace();
          void refreshSqliteMemoryOverview({ skipDetailRender: true });
          return;
        }
      }
      removeRowInPlace('memArchivedFactsList', '<div class="meta">暂无已归档历史条目。</div>');
      syncDetailCountBadgesInPlace();
      void refreshSqliteMemoryOverview({ skipDetailRender: true });
      return;
    }

    if (info.action === 'noinject' || info.action === 'update') {
      const target = pubArr.find((x) => Number(x.id) === fid) || dmArr.find((x) => Number(x.id) === fid);
      const rowEl = info.rowEl?.isConnected ? info.rowEl : pane.querySelector(`[data-fact-id="${fid}"]`);
      if (target && rowEl && rowEl.parentElement) {
        if (info.action === 'noinject') {
          target.noInject = Boolean(info.noInject);
          target.no_inject = info.noInject ? 1 : 0;
        } else if (info.patch) {
          target.category = info.patch.category || target.category;
          target.kind = info.patch.kind || target.kind;
          target.importance = info.patch.importance || target.importance;
          target.fact_key = info.patch.factKey ?? target.fact_key;
          target.event_date = info.patch.eventDate ?? target.event_date;
          target.content = info.patch.content || target.content;
          target.noInject = Boolean(info.patch.noInject);
          target.no_inject = info.patch.noInject ? 1 : 0;
        }
        target.updated_at = Date.now();
        const listEl = rowEl.parentElement;
        withPreservedScroll(listEl, () => {
          const tpl = document.createElement('div');
          tpl.innerHTML = renderFactRowHtml(target);
          const nextRow = tpl.firstElementChild;
          if (nextRow) {
            rowEl.replaceWith(nextRow);
            bindFactRowActions(nextRow, handleDetailFactAction);
            if (typeof window.scanAuroraSelects === 'function') window.scanAuroraSelects(nextRow);
            if (typeof window.__lgMonochromeIcons?.normalizeSubtree === 'function') window.__lgMonochromeIcons.normalizeSubtree(nextRow);
          }
        });
        void refreshSqliteMemoryOverview({ skipDetailRender: true });
        return;
      }
    }

    reloadMember();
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
    bindFactRowActions(pane, handleDetailFactAction);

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
    bindFactRowActions(pane, handleDetailFactAction);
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
        if (btn.disabled) return;
        const relId = Number(btn.dataset.relDel);
        btn.disabled = true;
        try {
          const r = await api('/api/memory-v2/relation-delete', 'POST', { id: relId });
          if (r?.ok === false) {
            showConsoleToast('⚠️ 移除关系失败');
            return;
          }
          showConsoleToast('🗑 已移除关系');
          const detCur = memUiState.memberDetail;
          if (detCur && Array.isArray(detCur.relations)) {
            detCur.relations = detCur.relations.filter((x) => Number(x.id) !== relId);
          }
          const relList = document.getElementById('memRelList');
          const rowEl = btn.closest?.('.mem-joke-row');
          withPreservedScroll(relList, () => {
            if (rowEl && rowEl.parentNode) rowEl.remove();
            if (relList && !relList.querySelector('.mem-joke-row')) {
              relList.innerHTML = '<div class="meta">暂无人物关系图谱记录，可在上方添加 TA 与其他群友的关系。</div>';
            }
          });
          syncDetailCountBadgesInPlace();
          void refreshSqliteMemoryOverview({ skipDetailRender: true });
        } finally {
          if (btn.isConnected) btn.disabled = false;
        }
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
  const usersTabVisible = memUiState.topTab === 'users';
  if (usersTabVisible || !window.__CAT_SIDECAR__?.mcpApp) {
    profList.__memAvatarsDeferred = false;
    bindAvatarFallbacks(profList);
  } else {
    profList.__memAvatarsDeferred = true;
  }
  profList.scrollTop = prevScrollTop;
  if (!skipDetailRender) {
    if (usersTabVisible) {
      profList.__memDetailDeferred = false;
      renderMemDetailPane(null, true);
    } else {
      profList.__memDetailDeferred = true;
    }
  }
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

var __memOverviewInFlightPromise = null;
var __memOverviewInFlightAt = 0;
var __memOverviewRetryTimer = 0;
var __memOverviewRetryCount = 0;

function applySqliteMemoryOverviewData(r, { skipDetailRender = false, loadActiveSubTab = true, isOptimisticWarm = false } = {}) {
  if (!r || !r.ok) return;
  if (!isOptimisticWarm || !memUiState.overview) {
    memUiState.overview = r;
  }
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
  if (!loadActiveSubTab) return;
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
}

async function refreshSqliteMemoryOverview({ skipDetailRender = false } = {}) {
  const semSec = document.getElementById('section-semantic-aux');
  if (semSec && !semSec.hidden && typeof loadSemanticAuxPanel === 'function') void loadSemanticAuxPanel();
  if (memUiState.topTab === 'users' && typeof loadMemIdentityLinksPanel === 'function') void loadMemIdentityLinksPanel();
  const profList = document.getElementById('memV2ProfileList');
  const factList = document.getElementById('memV2FactList');
  if (!profList && !factList) return;
  if (
    memUiState.topTab === 'starmap'
    && typeof memStarmapState !== 'undefined'
    && typeof loadMemStarmapTab === 'function'
    && !memStarmapState.nodes.length
    && !memStarmapState.inFlight
  ) {
    void loadMemStarmapTab({ softRefresh: false });
  }
  if (!memUiState.overview && typeof __ovLastMemOverview === 'object' && __ovLastMemOverview?.ok) {
    try {
      applySqliteMemoryOverviewData(__ovLastMemOverview, { skipDetailRender: true, loadActiveSubTab: false, isOptimisticWarm: true });
    } catch {}
  }
  if (__memOverviewInFlightPromise && (Date.now() - __memOverviewInFlightAt) < 600) {
    return __memOverviewInFlightPromise;
  }
  if (__memOverviewRetryTimer) {
    clearTimeout(__memOverviewRetryTimer);
    __memOverviewRetryTimer = 0;
  }
  __memOverviewInFlightAt = Date.now();
  const task = (async () => {
    try {
      const qs = new URLSearchParams();
      if (memUiState.factsQuery) {
        qs.set('q', memUiState.factsQuery);
        if (memUiState.selectedGroupScope) qs.set('scope', memUiState.selectedGroupScope);
      }
      const url = '/api/memory-v2/overview' + (qs.toString() ? `?${qs.toString()}` : '');
      const r = await api(url);
      if (!r || !r.ok) {
        if (!memUiState.overview && __memOverviewRetryCount < 1 && typeof currentConsolePage === 'string' && currentConsolePage === 'memory') {
          __memOverviewRetryCount += 1;
          __memOverviewRetryTimer = setTimeout(() => {
            __memOverviewRetryTimer = 0;
            if (currentConsolePage === 'memory') void refreshSqliteMemoryOverview({ skipDetailRender });
          }, 1200);
        }
        return;
      }
      __memOverviewRetryCount = 0;
      applySqliteMemoryOverviewData(r, { skipDetailRender, loadActiveSubTab: true });
    } catch {
      if (!memUiState.overview && __memOverviewRetryCount < 1 && typeof currentConsolePage === 'string' && currentConsolePage === 'memory') {
        __memOverviewRetryCount += 1;
        __memOverviewRetryTimer = setTimeout(() => {
          __memOverviewRetryTimer = 0;
          if (currentConsolePage === 'memory') void refreshSqliteMemoryOverview({ skipDetailRender });
        }, 1200);
      }
    } finally {
      if (__memOverviewInFlightPromise === task) {
        __memOverviewInFlightPromise = null;
      }
    }
  })();
  __memOverviewInFlightPromise = task;
  return task;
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
