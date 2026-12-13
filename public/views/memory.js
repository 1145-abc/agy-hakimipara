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

async function loadSilenceJudge() {
  try {
    const r = await api('/api/silence-judge');
    if (!r || !r.ok) return;
    const cfg = r.config || {};
    const st = r.stats || {};
    const sel = document.getElementById('sjModeSelect');
    const sl = document.getElementById('sjThresholdSlider');
    const lbl = document.getElementById('sjThresholdVal');
    const sum = document.getElementById('sjStatsSummary');
    if (sel) sel.value = cfg.mode || 'shadow';
    if (sl) {
      sl.value = String(Math.round((Number(cfg.threshold) || 0.45) * 100));
      if (typeof setLgSliderPct === 'function') setLgSliderPct(sl);
    }
    if (lbl) lbl.textContent = (Number(cfg.threshold) || 0.45).toFixed(2);
    if (sum) {
      sum.textContent = `已预审 ${st.totalEvaluated || 0} 次 · 建议跳过 ${st.wouldSkip || 0} 次 (${st.skipRatePct || 0}%) · 实际拦截 ${st.actuallyBlocked || 0} 次（约省 ${(Math.round((st.estimatedSavedTokens || 0) / 1000))}k tokens）`;
    }
  } catch {}
}

document.getElementById('sjThresholdSlider')?.addEventListener('input', function () {
  const lbl = document.getElementById('sjThresholdVal');
  if (lbl) lbl.textContent = (Number(this.value) / 100).toFixed(2);
  if (typeof setLgSliderPct === 'function') setLgSliderPct(this);
});
document.getElementById('sjModeSelect')?.addEventListener('change', async function () {
  const th = Number(document.getElementById('sjThresholdSlider')?.value || 45) / 100;
  const r = await api('/api/silence-judge', 'POST', { mode: this.value, threshold: th });
  if (r && r.ok) {
    showConsoleToast(`⚖️ 沉默轮判官已切换为「${this.value}」`);
    void loadSilenceJudge();
  }
});
document.getElementById('sjThresholdSlider')?.addEventListener('change', async function () {
  const mode = document.getElementById('sjModeSelect')?.value || 'shadow';
  const r = await api('/api/silence-judge', 'POST', { mode, threshold: Number(this.value) / 100 });
  if (r && r.ok) void loadSilenceJudge();
});
document.getElementById('sjResetStatsBtn')?.addEventListener('click', async () => {
  await api('/api/silence-judge', 'POST', { resetStats: true });
  showConsoleToast('已清空沉默轮判官统计');
  void loadSilenceJudge();
});

const MEM_CATS = ['喜好', '生活', '事件', '性格', '技术', '身份', '称呼', '关系', '共识', '群规', '梗', '其他'];

const AFF_UI_STAGES = [
  { key: 'dislike', label: '不喜', icon: '💢', color: '#ef4444', range: '-20~-1', hint: '冷淡克制、保持明显距离感，不迎合讨好' },
  { key: 'normal', label: '正常', icon: '🙂', color: '#64748b', range: '0~19', hint: '普通群友社交距离，自然随性接话' },
  { key: 'familiar', label: '熟悉', icon: '😊', color: '#0ea5e9', range: '20~39', hint: '混熟的朋友，放松接梗与日常吐槽' },
  { key: 'close', label: '亲近', icon: '💚', color: '#10b981', range: '40~59', hint: '亲近好友，热络主动、偏心帮腔与开玩笑' },
  { key: 'intimate', label: '亲密', icon: '💜', color: '#8b5cf6', range: '60~79', hint: '亲密信赖挚友，主动关心、损友互怼或撒娇' },
  { key: 'yearning', label: '思慕', icon: '💗', color: '#ec4899', range: '80~100', hint: '满心偏爱与思慕，温柔护短、偶有拌嘴也很快心软' },
];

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
  else if (tab === 'wiki') void loadMemWikiTab();
  else if (tab === 'dlq') void loadMemDlqTab();
}

function setMemTopTab(tab, { animate = true, forceRefresh = false } = {}) {
  const prevTab = memUiState.topTab || 'starmap';
  memUiState.topTab = tab;
  document.querySelectorAll('[data-mem-top]').forEach((btn) => {
    const active = btn.dataset.memTop === tab;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  document.getElementById('memMainTabs')?.__lgSeg?.sync();
  const panes = {
    starmap: 'memPaneStarmap',
    users: 'memPaneUsers',
    affection: 'memPaneAffection',
    groups: 'memPaneGroups',
    conflicts: 'memPaneConflicts',
    events: 'memPaneEvents',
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
        }, 190);
      } else {
        runMemTopTabLoader(tab);
      }
    }
  }
}

function renderChipEditor(editorId, arr, placeholder, onChange) {
  const editor = document.getElementById(editorId);
  if (!editor) return;
  const chips = arr.map((val, idx) =>
    `<span class="mem-tag-chip">${esc(val)}<button type="button" data-chip-rm="${idx}" aria-label="移除 ${esc(val)}">×</button></span>`,
  ).join('');
  editor.innerHTML = `${chips}<input type="text" class="mem-tag-input" placeholder="${esc(placeholder)}" maxlength="24">`;
  editor.querySelectorAll('[data-chip-rm]').forEach((btn) => {
    btn.addEventListener('click', () => {
      arr.splice(Number(btn.dataset.chipRm), 1);
      renderChipEditor(editorId, arr, placeholder, onChange);
      onChange?.();
    });
  });
  const inp = editor.querySelector('.mem-tag-input');
  inp?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      const v = inp.value.trim().slice(0, 24);
      if (v && !arr.includes(v) && arr.length < 8) {
        arr.push(v);
        renderChipEditor(editorId, arr, placeholder, onChange);
        editor.querySelector('.mem-tag-input')?.focus();
        onChange?.();
      } else {
        inp.value = '';
      }
    }
  });
}

function renderFactRowHtml(f, { allowArchive = true } = {}) {
  const catOpts = MEM_CATS.map((c) => `<option value="${esc(c)}"${(f.category || '其他') === c ? ' selected' : ''}>${esc(c)}</option>`).join('');
  const impOpts = [5, 4, 3, 2, 1].map((n) => `<option value="${n}"${Number(f.importance) === n ? ' selected' : ''}>★${n}</option>`).join('');
  const isEpisodic = String(f.kind || '').toLowerCase() === 'episodic';
  const isNoInject = Boolean(f.noInject || f.no_inject);
  const kindPill = `<span class="mem-kind-pill${isEpisodic ? ' is-episodic' : ''}">${isEpisodic ? '短期事件' : '长期特征'}</span>`;
  const noInjectPill = isNoInject
    ? '<span class="mem-kind-pill" style="background:rgba(99,102,241,0.16);color:#818cf8" title="永久保留、永不自动清理，且绝不自动注入对话上下文（0 Token）">📌 永久不注入</span>'
    : '';
  return `<div class="mem-fact-item" data-fact-id="${f.id}">
    <div class="mem-fact-main">
      <div style="flex:1;min-width:0">
        <div><span class="mem-cat-pill">${esc(f.category || '其他')}</span>${kindPill}${noInjectPill}${f.visibility === 'dm' ? '<span class="mem-remark-badge">私聊</span> ' : ''}${esc(f.content)}</div>
        <div class="meta">★${f.importance || 3} · 印证 ×${f.hits || 1}${f.fact_key ? ` · 键:${esc(f.fact_key)}` : ''}${f.event_date ? ` · 日期:${esc(f.event_date)}` : ''} · 更新 ${formatMemTime(f.updated_at)}</div>
      </div>
      <div class="row" style="gap:4px;flex-shrink:0">
        <button type="button" class="small" data-fact-noinject="${f.id}" data-noinject="${isNoInject ? '1' : '0'}" title="${isNoInject ? '恢复允许按相关度自动注入上下文' : '设为永久记忆卡：永不清理且绝不自动注入（0 Token）'}">${isNoInject ? '📤 恢复注入' : '📌 不注入'}</button>
        <button type="button" class="small" data-fact-meta-toggle="${f.id}">元信息</button>
        ${allowArchive ? `<button type="button" class="small is-subtle-danger" data-fact-archive="${f.id}">归档</button>` : ''}
      </div>
    </div>
    <div class="mem-fact-meta-box" data-fact-meta-box="${f.id}" hidden>
      <select data-fedit-cat="${f.id}" aria-label="分类">${catOpts}</select>
      <select data-fedit-kind="${f.id}" aria-label="时效类型">
        <option value="fact"${!isEpisodic ? ' selected' : ''}>长期特征</option>
        <option value="episodic"${isEpisodic ? ' selected' : ''}>短期事件</option>
      </select>
      <select data-fedit-imp="${f.id}" aria-label="重要度">${impOpts}</select>
      <input type="text" data-fedit-key="${f.id}" value="${esc(f.fact_key || '')}" placeholder="属性键 (如 情感.状态)">
      <input type="text" data-fedit-date="${f.id}" value="${esc(f.event_date || '')}" placeholder="发生日期 (YYYY-MM-DD)">
      <input type="text" data-fedit-content="${f.id}" value="${esc(f.content)}" style="grid-column:span 2">
      <label style="display:inline-flex;align-items:center;gap:4px;font-size:12px;cursor:pointer;grid-column:span 2"><input type="checkbox" data-fedit-noinject="${f.id}"${isNoInject ? ' checked' : ''} style="width:auto"> 📌 永久不注入（仅按需检索可见，0 自动注入且永不清理）</label>
      <button type="button" class="small primary" data-fact-save="${f.id}">保存条目</button>
    </div>
  </div>`;
}

function bindFactRowActions(root, onReload) {
  if (!root) return;
  root.querySelectorAll('[data-fact-noinject]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const fid = Number(btn.dataset.factNoinject);
      const nextNoInject = btn.dataset.noinject !== '1';
      btn.disabled = true;
      try {
        const r = await api('/api/memory-v2/fact-update', 'POST', { id: fid, noInject: nextNoInject });
        if (r?.ok) {
          showConsoleToast(nextNoInject ? '📌 已设为永久记忆卡（0 自动注入且永不清理）' : '📤 已恢复自动按需注入');
          onReload?.();
        } else {
          showConsoleToast('⚠️ 操作失败');
        }
      } finally {
        btn.disabled = false;
      }
    });
  });
  root.querySelectorAll('[data-fact-meta-toggle]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const box = root.querySelector(`[data-fact-meta-box="${btn.dataset.factMetaToggle}"]`);
      if (box) box.hidden = !box.hidden;
    });
  });
  root.querySelectorAll('[data-fact-save]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const fid = Number(btn.dataset.factSave);
      const r = await api('/api/memory-v2/fact-update', 'POST', {
        id: fid,
        category: root.querySelector(`[data-fedit-cat="${fid}"]`)?.value,
        kind: root.querySelector(`[data-fedit-kind="${fid}"]`)?.value || 'fact',
        importance: Number(root.querySelector(`[data-fedit-imp="${fid}"]`)?.value) || 3,
        factKey: root.querySelector(`[data-fedit-key="${fid}"]`)?.value?.trim() || '',
        eventDate: root.querySelector(`[data-fedit-date="${fid}"]`)?.value?.trim() || '',
        content: root.querySelector(`[data-fedit-content="${fid}"]`)?.value?.trim() || '',
        noInject: Boolean(root.querySelector(`[data-fedit-noinject="${fid}"]`)?.checked),
      });
      if (r?.ok) {
        showConsoleToast('✅ 已更新记忆条目');
        onReload?.();
      } else {
        showConsoleToast('⚠️ 更新失败：请检查内容长度 (4~500 字)');
      }
    });
  });
  root.querySelectorAll('[data-fact-archive]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api('/api/memory-v2/fact-archive', 'POST', { id: Number(btn.dataset.factArchive) });
      showConsoleToast('📦 已归档，可在「关系与归档 / 历史归档」中恢复');
      onReload?.();
    });
  });
  root.querySelectorAll('[data-fact-undo-supersede]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const r = await api('/api/memory-v2/fact-undo-supersede', 'POST', { id: Number(btn.dataset.factUndoSupersede) });
        if (r?.ok) {
          const succTip = r.archivedSuccessorId ? `，并归档新条目 #${r.archivedSuccessorId}` : '';
          showConsoleToast(`⏪ 已撤销取代：恢复旧记忆 #${r.restoredId || btn.dataset.factUndoSupersede}${succTip}`);
          onReload?.();
        } else {
          showConsoleToast('⚠️ 撤销取代失败：' + (r?.reason || '未知原因'));
        }
      } finally {
        btn.disabled = false;
      }
    });
  });
  root.querySelectorAll('[data-fact-restore]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api('/api/memory-v2/fact-restore', 'POST', { id: Number(btn.dataset.factRestore) });
      showConsoleToast('↺ 已恢复记忆条目');
      onReload?.();
    });
  });
  root.querySelectorAll('[data-mem-del-fact]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api('/api/memory-v2/fact-delete', 'POST', { id: Number(btn.dataset.memDelFact) });
      showConsoleToast('🗑 已永久删除');
      onReload?.();
    });
  });
}

async function fetchSelectedMemberDetail(p) {
  if (!p) return;
  const seq = ++memUiState.detailReqSeq;
  try {
    const qs = new URLSearchParams({ groupId: p.groupId, userId: p.userId });
    const r = await api('/api/memory-v2/member-detail?' + qs.toString());
    if (seq !== memUiState.detailReqSeq) return;
    if (r?.ok) memUiState.memberDetail = r;
  } catch {}
  if (seq === memUiState.detailReqSeq) {
    renderMemDetailPane(p, false);
  }
}

let memPreviewReqSeq = 0;
let memRawEventsReqSeq = 0;
let memAffReqSeq = 0;
let memAffConfigLoaded = false;
let memRecallsReqSeq = 0;

function renderArchivedFactRowHtml(f) {
  const supId = Number(f?.superseded_by) || 0;
  const supBadge = supId > 0
    ? `<span class="mem-supersede-badge" title="同属性键新替旧自动归档">♻️ 已被 #${supId} 取代</span>`
    : '';
  const keyMeta = f?.fact_key ? ` · 键:${esc(f.fact_key)}` : '';
  const undoBtn = supId > 0
    ? `<button type="button" class="small primary" data-fact-undo-supersede="${f.id}" title="恢复此旧记忆，并自动归档取代它的新记忆 #${supId}">⏪ 撤销取代</button>`
    : '';
  return `<div class="mem-fact-item"><div class="mem-fact-main"><div style="flex:1;min-width:0"><div><span class="mem-cat-pill">${esc(f.category || '其他')}</span>${supBadge}${esc(f.content)}</div><div class="meta">#${f.id} 已归档${keyMeta} · 更新于 ${formatMemTime(f.updated_at)}</div></div><div class="row" style="gap:4px;flex-shrink:0">${undoBtn}<button type="button" class="small" data-fact-restore="${f.id}">↺ 恢复</button><button type="button" class="small is-subtle-danger" data-mem-del-fact="${f.id}">彻底删除</button></div></div></div>`;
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

function renderJokeRowsHtml(jokes = []) {
  return Array.isArray(jokes) && jokes.length
    ? jokes.map((j, idx) => `<div class="mem-joke-row"><span>${esc(j)}</span><button type="button" class="small is-subtle-danger" data-joke-rm="${idx}" style="white-space:nowrap;flex-shrink:0">移除</button></div>`).join('')
    : '<div class="meta">暂无共同梗记录</div>';
}

async function persistDraftJokesAndRefresh(prof, nextJokes, toastText) {
  const cleanJokes = Array.isArray(nextJokes) ? nextJokes.map((x) => String(x || '').trim()).filter(Boolean) : [];
  const nickVal = document.getElementById('memEditNickname')?.value?.trim() || prof.nickname || '';
  const sumInput = document.getElementById('memEditSummary');
  const sumVal = sumInput ? sumInput.value.trim() : (prof.summary || '');
  const r = await api('/api/memory-v2/profile', 'POST', {
    groupId: prof.groupId,
    userId: prof.userId,
    nickname: nickVal,
    summary: sumVal,
    jokes: cleanJokes,
  });
  if (!r?.ok) {
    showConsoleToast('⚠️ 共同梗保存失败');
    return false;
  }
  memUiState.draftJokes = [...cleanJokes];
  prof.jokes = [...cleanJokes];
  if (memUiState.memberDetail?.profile
    && String(memUiState.memberDetail.profile.groupId) === String(prof.groupId)
    && String(memUiState.memberDetail.profile.userId) === String(prof.userId)) {
    memUiState.memberDetail.profile.jokes = [...cleanJokes];
  }
  if (Array.isArray(memUiState.overview?.profiles)) {
    const targetProf = memUiState.overview.profiles.find(
      (item) => String(item.groupId) === String(prof.groupId) && String(item.userId) === String(prof.userId),
    );
    if (targetProf) targetProf.jokes = [...cleanJokes];
  }
  const listEl = document.getElementById('memJokesList');
  if (listEl) listEl.innerHTML = renderJokeRowsHtml(cleanJokes);
  const badgeEl = document.getElementById('memPubSecBadge');
  if (badgeEl) {
    const factCnt = Number(badgeEl.dataset.factCount) || 0;
    badgeEl.textContent = `${factCnt} 条事实 · ${cleanJokes.length} 个梗`;
  }
  if (toastText) showConsoleToast(toastText);
  return true;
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
        const dampBadge = lg.damped && lg.damperNote ? `<span class="mem-cat-pill" style="background:rgba(16,185,129,0.16);color:#10b981">🛡️ ${esc(lg.damperNote)}</span> ` : '';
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
            ${affComp ? `<span class="mem-cat-pill" style="background:rgba(139,92,246,0.16);color:#a78bfa" title="${esc(affComp.hint || '')}">${affComp.icon || '✨'} ${esc(affComp.label)}</span>` : ''}
            ${prof.isOwnerMerged ? '<span class="mem-cat-pill" style="background:rgba(245,158,11,0.16);color:#f59e0b" title="管理员私聊与所有群聊好感度已自动合并同步">👑 私聊/群聊合并</span>' : (prof.isAffectionMerged ? '<span class="mem-cat-pill" style="background:rgba(59,130,246,0.16);color:#60a5fa" title="该成员私聊与各群好感度已按账号合并互通">🔗 跨群/私聊互通</span>' : '')}
            ${Number(prof.streakDays) >= 2 ? `<span class="mem-cat-pill" style="background:rgba(249,115,22,0.16);color:#fb923c">🔥 连续 ${Number(prof.streakDays)} 天</span>` : ''}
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
        ${affImprint ? `<div class="row" style="gap:8px;align-items:center;margin-top:6px;flex-wrap:wrap"><span class="mem-cat-pill" style="background:rgba(236,72,153,0.14);color:#f472b6">🫧 情绪烙印：${esc(affImprint.label)}（强度 ${Math.round((Number(affImprint.strength) || 0) * 100)}%）</span><button type="button" class="small" id="memClearImprintBtn">🧹 清除烙印</button></div>` : ''}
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
      <button type="button" class="mem-sub-tab${memUiState.innerTab === 'archive' ? ' is-active' : ''}" data-mem-inner="archive">关系与归档 (${relations.length + archivedFacts.length})</button>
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

  const reloadMember = () => {
    void fetchSelectedMemberDetail(prof);
    void refreshSqliteMemoryOverview();
  };

  if (memUiState.innerTab === 'profile') {
    renderChipEditor('memAliasEditor', memUiState.draftAliases, '添加称呼后回车…');
    renderChipEditor('memTagEditor', memUiState.draftTags, '输入兴趣标签后回车…');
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
      const btn = ev.target?.closest?.('[data-joke-rm]');
      if (!btn || btn.disabled) return;
      const idx = Number(btn.dataset.jokeRm);
      if (!Number.isInteger(idx) || idx < 0 || idx >= memUiState.draftJokes.length) return;
      btn.disabled = true;
      const nextJokes = memUiState.draftJokes.filter((_, i) => i !== idx);
      try {
        await persistDraftJokesAndRefresh(prof, nextJokes, '已移除共同梗并保存');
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
        const ok = await persistDraftJokesAndRefresh(prof, nextJokes, '已添加共同梗并保存');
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
        reloadMember();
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

function renderMemMemberList() {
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
    renderMemDetailPane(null, true);
    return;
  }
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
          ${p.isOwnerMerged ? '<span class="mem-cat-pill" style="background:rgba(245,158,11,0.16);color:#f59e0b">👑 互通</span>' : (p.isAffectionMerged ? '<span class="mem-cat-pill" style="background:rgba(59,130,246,0.16);color:#60a5fa">🔗 互通</span>' : '')}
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
  renderMemDetailPane(null, true);
}

async function loadMemGroupTab() {
  const scopeListEl = document.getElementById('memGroupScopeList');
  if (!scopeListEl) return;
  const r = memUiState.overview;
  const groupNames = r?.groupNames || {};
  const scopeSet = new Set(['global']);
  for (const g of (Array.isArray(r?.groups) ? r.groups : [])) {
    const clean = String(g || '').replace(/\D/g, '');
    if (clean) scopeSet.add(`group:${clean}`);
  }
  for (const p of (Array.isArray(r?.profiles) ? r.profiles : [])) {
    if (p?.groupId && p.groupId !== 'private') scopeSet.add(`group:${p.groupId}`);
  }
  for (const f of (Array.isArray(r?.facts) ? r.facts : [])) {
    const rawSc = String(f?.scope || '').replace(/^qq:(?=(?:group|private):)/i, '');
    if (rawSc && !rawSc.startsWith('private:') && !rawSc.includes(':private:')) scopeSet.add(rawSc);
  }
  const scopes = [...scopeSet];
  if (!scopes.includes(memUiState.selectedGroupScope)) memUiState.selectedGroupScope = 'global';
  scopeListEl.innerHTML = scopes.map((sc) => {
    const gid = sc.startsWith('group:') ? sc.slice(6) : '';
    const title = sc === 'global' ? '全局共享记忆' : (groupNames[gid] || `群 ${gid}`);
    const active = sc === memUiState.selectedGroupScope;
    return `<button type="button" class="mem-member-item${active ? ' is-selected' : ''}" data-gscope-select="${esc(sc)}">
      <div class="mem-avatar-wrap"><span>${sc === 'global' ? '🌐' : '群'}</span></div>
      <div class="mem-member-body">
        <div class="mem-member-name">${esc(title)}</div>
        <div class="mem-member-sub">${esc(sc)}</div>
      </div>
    </button>`;
  }).join('');
  scopeListEl.querySelectorAll('[data-gscope-select]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextScope = btn.dataset.gscopeSelect;
      memUiState.selectedGroupScope = nextScope;
      memUiState.animateNextGroup = true;
      scopeListEl.querySelectorAll('[data-gscope-select]').forEach((b) => {
        b.classList.toggle('is-selected', b.dataset.gscopeSelect === nextScope);
      });
      const scopeInp = document.getElementById('memV2FactScope');
      if (scopeInp) scopeInp.value = nextScope;
      void fetchMemGroupDetail(nextScope);
      if (memUiState.factsQuery) void refreshSqliteMemoryOverview();
    });
  });
  await fetchMemGroupDetail(memUiState.selectedGroupScope);
}

let episodeReq = 0;
async function loadEpisodes(scope, offset = 0, query = '') {
  const seq = ++episodeReq;
  const pane = document.getElementById('groupEpisodes');
  if (!pane) return;
  pane.hidden = !/^(?:qq:)?group:\d+$/.test(scope);
  if (pane.hidden) return;
  const el = id => document.getElementById('episode' + id);
  const rows = el('Rows'), stats = el('Stats');
  rows.replaceChildren();
  stats.textContent = '正在整理本群记录…';
  el('Query').value = query;
  el('Search').onclick = () => loadEpisodes(scope, 0, el('Query').value);
  el('Query').onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) el('Search').click(); };
  el('Prev').disabled = el('Next').disabled = true;
  const url = '/api/memory-v2/episodes';
  try {
    const r = await api(url + '?' + new URLSearchParams({scope, offset, q:query}));
    if (seq !== episodeReq) return;
    if (!r.ok) throw Error(r.error);
    const total = r.input + r.cached, st = r.stats || {};
    stats.textContent = (r.enabled ? '本群回忆' : '自动回忆已关闭') + ' · 累计注入 ' + (st.calls || 0)
      + ' 次 · 有摘录 ' + (st.hits || 0) + ' 次 · ' + (st.chars || 0) + ' 字符'
      + ' ｜ 今日输入 ' + total.toLocaleString() + ' Token · 缓存 ' + (total ? (r.cached*100/total).toFixed(1)+'%' : '—')
      + (st.last_ids ? ' ｜ 上次引用 ' + (JSON.parse(st.last_ids).map(x=>'#'+x).join(' ') || '无') : '');
    el('Prev').disabled = offset === 0;
    el('Next').disabled = !r.more;
    el('Prev').onclick = () => loadEpisodes(scope, Math.max(0,offset-20), query);
    el('Next').onclick = () => loadEpisodes(scope, offset+20, query);
    if (!r.items.length) rows.textContent = '没有符合条件的回忆';
    for (const ep of r.items) {
      const card = document.createElement('article');
      card.className = 'mem-fact-item';
      const text = ep.note || ep.excerpts.map(x=>x.who+' · '+x.text).join(' / ').slice(0,160);
      card.innerHTML = '<div class="mem-card-head"><strong>'+esc(ep.start)+' – '+esc(ep.end.slice(-5))+'</strong>'
        + '<span class="meta">'+Number(ep.count)+' 条'+(ep.pinned?' · 已固定':'')+(ep.hidden?' · 已停用':'')+(ep.note?' · 已更正':'')+'</span></div>'
        + '<div style="overflow-wrap:anywhere;margin:6px 0">'+esc(text || '无可展示摘录')+'</div>'
        + '<div class="row" style="gap:6px;flex-wrap:wrap"></div><div class="meta" style="white-space:pre-wrap;overflow-wrap:anywhere"></div>';
      const actions = card.querySelector('.row'), detail = card.lastElementChild;
      for (const [action,label] of [['source','原文'],['edit','更正'],['pin',ep.pinned?'取消固定':'固定'],['hide',ep.hidden?'恢复':'停用']]) {
        const button = document.createElement('button');
        button.type='button'; button.className='small'; button.textContent=label;
        button.onclick = async () => {
          if (action === 'source' && detail.textContent) { detail.replaceChildren(); return; }
          const submit = async note => {
            button.disabled=true;
            try {
              const ret = await api(url,'POST',{scope,id:ep.id,action,note});
              if (seq !== episodeReq) return;
              if (!ret.ok) throw Error(ret.error);
              if (action === 'source') {
                detail.textContent = ret.items.map(x=>'#'+x.id+' '+new Date(x.at).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'})+' '+x.who+' · '+x.text).join('\n') || '原文已裁剪或含敏感内容';
              } else await loadEpisodes(scope,offset,query);
            } catch(e) { detail.textContent = e.message; }
            finally { button.disabled=false; }
          };
          if (action !== 'edit') return submit();
          const input=document.createElement('textarea'), save=document.createElement('button');
          input.value=ep.note; input.maxLength=220; input.placeholder='更正后仅召回这段说明，留空恢复原摘录';
          save.type='button'; save.className='small primary'; save.textContent='保存更正';
          save.onclick=()=>submit(input.value);
          detail.replaceChildren(input,save); input.focus();
        };
        actions.append(button);
      }
      rows.append(card);
    }
    if (typeof animateMemPane === 'function') animateMemPane(rows,false);
  } catch(e) { if (seq === episodeReq) stats.textContent = e.message; }
}

async function fetchMemGroupDetail(targetScope) {
  void loadEpisodes(targetScope);
  const seq = ++memUiState.groupReqSeq;
  const r = memUiState.overview;
  const groupNames = r?.groupNames || {};
  const scopeInp = document.getElementById('memV2FactScope');
  if (scopeInp) scopeInp.value = targetScope;
  const gid = targetScope.startsWith('group:') ? targetScope.slice(6) : '';
  const titleLabel = document.getElementById('memGroupTitleLabel');
  if (titleLabel) {
    titleLabel.textContent = targetScope === 'global'
      ? '🌐 全局共享记忆 (global)'
      : `👥 ${groupNames[gid] ? `${groupNames[gid]} (${gid})` : `群 ${gid}`}`;
  }
  try {
    const det = await api('/api/memory-v2/group-detail?scope=' + encodeURIComponent(targetScope));
    if (seq !== memUiState.groupReqSeq) return;
    if (det?.ok) {
      memUiState.groupDetail = det;
      const sumEl = document.getElementById('memGroupSummaryInput');
      if (sumEl) sumEl.value = det.summary || '';
      renderMemFactsList();
    }
  } catch {}
  if (seq === memUiState.groupReqSeq && memUiState.animateNextGroup) {
    memUiState.animateNextGroup = false;
    animateMemPane(document.getElementById('memGroupDetailPane'), false);
  }
}

function renderMemFactsList() {
  const factList = document.getElementById('memV2FactList');
  const archList = document.getElementById('memGroupArchivedList');
  const archCnt = document.getElementById('memGroupArchCnt');
  if (!factList) return;
  const det = memUiState.groupDetail;
  const canonScope = (s) => String(s || '').replace(/^qq:(?=(?:group|private):)/i, '');
  let facts = Array.isArray(det?.facts) && !memUiState.factsQuery
    ? det.facts
    : (Array.isArray(memUiState.overview?.facts) ? memUiState.overview.facts : []).filter(
        (f) => f
          && f.visibility !== 'dm'
          && !canonScope(f.scope).startsWith('private:')
          && !canonScope(f.scope).includes(':private:')
          && (!memUiState.selectedGroupScope || canonScope(f.scope) === canonScope(memUiState.selectedGroupScope)),
      );
  if (memUiState.factsCat) {
    facts = facts.filter((f) => (f.category || '其他') === memUiState.factsCat);
  }
  factList.innerHTML = facts.length
    ? facts.map((f) => renderFactRowHtml(f)).join('')
    : '<div class="mem-empty-hint">该作用域暂无匹配事实条目，可在上方写入或取消筛选查看。</div>';
  bindFactRowActions(factList, () => {
    void loadMemGroupTab();
    void refreshSqliteMemoryOverview();
  });

  if (archList) {
    const arch = Array.isArray(det?.archivedFacts) ? det.archivedFacts : [];
    if (archCnt) archCnt.textContent = `${arch.length} 条`;
    archList.innerHTML = arch.length
      ? arch.map((f) => renderArchivedFactRowHtml(f)).join('')
      : '<div class="meta">该作用域暂无历史归档记录。</div>';
    bindFactRowActions(archList, () => {
      void loadMemGroupTab();
      void refreshSqliteMemoryOverview();
    });
  }
}

async function loadMemConflictsTab() {
  const listEl = document.getElementById('memConflictsList');
  if (!listEl) return;
  if (!listEl.children.length || listEl.querySelector?.('.mem-empty-hint')) {
    listEl.innerHTML = '<div class="mem-empty-hint">加载冲突队列中…</div>';
  }
  try {
    const r = await api('/api/memory-v2/conflicts?status=pending');
    const items = Array.isArray(r?.conflicts) ? r.conflicts : [];
    memUiState.conflicts = items;
    if (!items.length) {
      listEl.innerHTML = '<div class="mem-empty-hint">✅ 当前暂无待裁决的记忆冲突。</div>';
      return;
    }
    listEl.innerHTML = items.map((c) => {
      const L = c.leftFact;
      const R = c.rightFact;
      return `<div class="mem-conflict-card">
        <div class="mem-card-head">
          <div><b>[${esc(c.scope)}]</b> ${esc(c.reason)} ${c.factKey ? `<span class="mem-cat-pill">键:${esc(c.factKey)}</span>` : ''}</div>
          <span class="meta">发现于 ${formatMemTime(c.createdAt)}</span>
        </div>
        <div class="mem-conflict-grid">
          <div class="mem-conflict-side">
            <div class="meta">左侧条目 #${L?.id || '?'} · ★${L?.importance || 3} · 印证×${L?.hits || 1}</div>
            <div style="margin-top:4px">${esc(L?.content || '（已删除）')}</div>
          </div>
          <div class="mem-conflict-side">
            <div class="meta">右侧条目 #${R?.id || '?'} · ★${R?.importance || 3} · 印证×${R?.hits || 1}</div>
            <div style="margin-top:4px">${esc(R?.content || '（已删除）')}</div>
          </div>
        </div>
        <div class="row" style="justify-content:flex-end;gap:8px;flex-wrap:wrap">
          <button type="button" class="small" data-conf-id="${c.id}" data-conf-res="keep_left">保留左侧</button>
          <button type="button" class="small" data-conf-id="${c.id}" data-conf-res="keep_right">保留右侧</button>
          <button type="button" class="small primary" data-conf-id="${c.id}" data-conf-res="keep_both">两者并存</button>
          <button type="button" class="small is-subtle-danger" data-conf-id="${c.id}" data-conf-res="archive_both">全部归档</button>
        </div>
      </div>`;
    }).join('');
    listEl.querySelectorAll('[data-conf-id]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const res = await api('/api/memory-v2/conflict-resolve', 'POST', {
          id: Number(btn.dataset.confId),
          resolution: btn.dataset.confRes,
        });
        if (res?.ok) {
          showConsoleToast('✅ 已完成冲突裁决');
          void loadMemConflictsTab();
          void refreshSqliteMemoryOverview();
        }
      });
    });
  } catch {
    listEl.innerHTML = '<div class="mem-empty-hint">加载冲突队列失败。</div>';
  }
}

async function loadRawEventsTimeline() {
  const listEl = document.getElementById('memRawEventsList');
  if (!listEl) return;
  const seq = ++memRawEventsReqSeq;
  const reqGroup = memUiState.eventsGroup;
  if (!listEl.children.length || listEl.querySelector?.('.mem-empty-hint')) {
    listEl.innerHTML = '<div class="mem-empty-hint">加载 L0 原始消息流中…</div>';
  }
  try {
    const qs = new URLSearchParams({ limit: '50' });
    if (reqGroup) qs.set('groupId', reqGroup);
    const r = await api('/api/memory-v2/events?' + qs.toString());
    if (seq !== memRawEventsReqSeq || reqGroup !== memUiState.eventsGroup) return;
    const rows = Array.isArray(r?.events) ? r.events : [];
    listEl.innerHTML = rows.length
      ? rows.map((ev) => `<div class="mem-event-row${ev.isSelf ? ' is-self' : ''}"><div style="flex:1;min-width:0"><div><b>${esc(ev.nickname || ev.userId || '未知')}</b> <span class="meta">(${esc(ev.scope)})</span>：${esc(ev.text)}</div><div class="meta">${formatMemTime(ev.createdAt)}</div></div></div>`).join('')
      : '<div class="mem-empty-hint">当前筛选条件下暂无 L0 原始消息记录。</div>';
  } catch {
    if (seq !== memRawEventsReqSeq) return;
    listEl.innerHTML = '<div class="mem-empty-hint">加载 L0 消息流失败。</div>';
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
  if (gSel) {
    const cur = memUiState.groupId;
    gSel.innerHTML = `<option value="">全部范围 (${groups.length})</option>` + groups.map((g) => `<option value="${esc(g)}">${esc(labelForGroup(g))}</option>`).join('');
    gSel.value = groups.includes(cur) ? cur : '';
    memUiState.groupId = gSel.value;
  }

  const eSel = document.getElementById('memEventsGroupFilter');
  if (eSel) {
    const curE = memUiState.eventsGroup;
    eSel.innerHTML = `<option value="">全部范围</option>` + groups.map((g) => `<option value="${esc(g)}">${esc(labelForGroup(g))}</option>`).join('');
    eSel.value = groups.includes(curE) ? curE : '';
    memUiState.eventsGroup = eSel.value;
  }
}

async function refreshSqliteMemoryOverview() {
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
    if (wCnt && c.wikiPages !== undefined) wCnt.textContent = String(c.wikiPages || 0);
    if (dCnt && c.dlqPending !== undefined) {
      dCnt.textContent = String(c.dlqPending || 0);
      dCnt.classList.toggle('is-warn', (c.dlqPending || 0) > 0);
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
    renderMemMemberList();
    if (memUiState.topTab === 'affection') void loadMemAffectionTab();
    if (memUiState.topTab === 'groups') void loadMemGroupTab();
    if (memUiState.topTab === 'conflicts') void loadMemConflictsTab();
    if (memUiState.topTab === 'events') void loadRawEventsTimeline();
    if (memUiState.topTab === 'starmap') void loadMemStarmapTab();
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
      stageBar.innerHTML = pills.join('');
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

    // 渲染 MaiBot 风格好感度管理表格
    const profs = Array.isArray(r.profiles) ? r.profiles : [];
    if (!profs.length) {
      wrap.innerHTML = '<div class="mem-empty-hint">当前筛选条件下暂无成员好感度条目。</div>';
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
          ? `<span class="mem-cat-pill" style="background:rgba(236,72,153,0.14);color:#f472b6">🫧 ${esc(p.activeImprint.label)}</span>`
          : '';
        return `<tr data-aff-gid="${esc(p.groupId)}" data-aff-uid="${esc(p.userId)}" data-aff-nick="${esc(title)}" id="${rowId}">
          <td style="min-width:170px">
            <div style="display:flex;align-items:center;gap:8px">
              ${renderMemAvatarHtml(p.userId, title, false)}
              <div style="min-width:0">
                <div style="font-weight:600;display:flex;align-items:center;gap:4px;flex-wrap:wrap">${esc(title)}${p.isOwnerMerged ? '<span class="mem-cat-pill" style="background:rgba(245,158,11,0.16);color:#f59e0b">👑 合并互通</span>' : (p.isAffectionMerged ? '<span class="mem-cat-pill" style="background:rgba(59,130,246,0.16);color:#60a5fa">🔗 跨群互通</span>' : '')}</div>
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
      wrap.innerHTML = `<table class="table"><thead><tr><th>成员 / 作用域</th><th>三维关系画像</th><th>好感 / 信任 / 亲密调整</th><th>备注</th><th>锁定与操作</th></tr></thead><tbody>${rowsHtml}</tbody></table>`;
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

    // 渲染最近好感度变动与阻尼防崩日志
    const logsBox = document.getElementById('affRecentLogsList');
    const logs = Array.isArray(r.recentLogs) ? r.recentLogs : [];
    if (logsBox) {
      logsBox.innerHTML = logs.length
        ? logs.map((lg) => {
          const sign = lg.appliedDelta > 0 ? '+' : '';
          const rawDiff = lg.damped ? ` <span class="meta">（原始 ${lg.rawDelta > 0 ? '+' : ''}${lg.rawDelta}）</span>` : '';
          const dampPill = lg.damped && lg.damperNote
            ? `<span class="mem-cat-pill" style="background:rgba(16,185,129,0.16);color:#10b981">🛡️ ${esc(lg.damperNote)}</span> `
            : (lg.damperNote ? `<span class="mem-cat-pill">${esc(lg.damperNote)}</span> ` : '');
          return `<div class="mem-event-row">
            <div style="flex:1;min-width:0">
              <div><b>${esc(lg.nickname || lg.userId)}</b> · ${renderAffectionBadgeHtml(lg.afterScore, false, false)} <b>${lg.beforeScore} → ${lg.afterScore}</b> (${sign}${lg.appliedDelta})${rawDiff} ${dampPill}</div>
              <div class="meta">${formatMemTime(lg.createdAt)} · 来源:${esc(lg.source)} · ${esc(lg.scope)} · ${esc(lg.reason || '—')}</div>
            </div>
          </div>`;
        }).join('')
        : '<div class="mem-empty-hint">暂无好感度变动记录，对话触发动态评分或手动改分后将在此显示。</div>';
    }
  } catch {}
}

document.querySelectorAll('[data-mem-top]').forEach((btn) => {
  btn.addEventListener('click', () => setMemTopTab(btn.dataset.memTop));
});
document.getElementById('memSearchInput')?.addEventListener('input', (ev) => {
  memUiState.search = ev.target.value || '';
  if (__memSearchDebounceTimer) clearTimeout(__memSearchDebounceTimer);
  __memSearchDebounceTimer = setTimeout(() => {
    __memSearchDebounceTimer = 0;
    renderMemMemberList();
  }, 100);
});
document.querySelectorAll('[data-mem-filter]').forEach((btn) => {
  btn.addEventListener('click', () => {
    memUiState.filter = btn.dataset.memFilter;
    document.querySelectorAll('[data-mem-filter]').forEach((b) => b.classList.toggle('is-active', b === btn));
    renderMemMemberList();
  });
});
document.getElementById('memGroupFilter')?.addEventListener('change', (ev) => {
  memUiState.groupId = ev.target.value || '';
  renderMemMemberList();
});
document.getElementById('memSortOrder')?.addEventListener('change', (ev) => {
  memUiState.sort = ev.target.value || 'affinity';
  renderMemMemberList();
});
document.getElementById('affGroupFilter')?.addEventListener('change', (ev) => {
  memUiState.affGroupId = ev.target.value || '';
  void loadMemAffectionTab();
});
document.getElementById('affSearchInput')?.addEventListener('input', (ev) => {
  memUiState.affSearch = ev.target.value || '';
  if (__affSearchDebounceTimer) clearTimeout(__affSearchDebounceTimer);
  __affSearchDebounceTimer = setTimeout(() => {
    __affSearchDebounceTimer = 0;
    void loadMemAffectionTab();
  }, 160);
});
document.getElementById('affRefreshBtn')?.addEventListener('click', () => {
  void loadMemAffectionTab({ fillConfig: true });
});
document.getElementById('affCfgSaveBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  try {
    const body = {
      enabled: Boolean(document.getElementById('affCfgEnabled')?.checked),
      llmEvalEnabled: Boolean(document.getElementById('affCfgLlmEval')?.checked),
      injectPromptStyle: Boolean(document.getElementById('affCfgInjectStyle')?.checked),
      autoBackgroundEval: Boolean(document.getElementById('affCfgAutoBg')?.checked),
      mergeOwnerAffection: Boolean(document.getElementById('affCfgMergeOwner')?.checked),
      mergeAllUserAffection: Boolean(document.getElementById('affCfgMergeAllUsers')?.checked),
      moodLinkEnabled: Boolean(document.getElementById('affCfgMoodLink')?.checked),
      antiSpamDiminish: Boolean(document.getElementById('affCfgAntiSpam')?.checked),
      decayEnabled: Boolean(document.getElementById('affCfgDecayEnabled')?.checked),
      highDamperThreshold: Number(document.getElementById('affCfgHighThreshold')?.value ?? 40),
      highDamperMultiplier: Number(document.getElementById('affCfgHighMultiplier')?.value ?? 0.5),
      negativeSpiralLimit: Number(document.getElementById('affCfgSpiralLimit')?.value ?? 2),
      dailyMaxDrop: Number(document.getElementById('affCfgDailyMaxDrop')?.value ?? 12),
      passiveWarmupCap: Number(document.getElementById('affCfgWarmupCap')?.value ?? 24),
      decayGraceDays: Number(document.getElementById('affCfgDecayGraceDays')?.value ?? 7),
      decayDailyRate: Number(document.getElementById('affCfgDecayDailyRate')?.value ?? 0.35),
      decayFloor: Number(document.getElementById('affCfgDecayFloor')?.value ?? 20),
    };
    const r = await api('/api/memory-v2/affection/config', 'POST', body);
    if (r?.ok) {
      showConsoleToast('✅ 六级好感度与阻尼防崩参数已保存并热生效');
      void loadMemAffectionTab();
    } else {
      showConsoleToast('❌ ' + (r?.error || '保存失败'));
    }
  } finally {
    this.disabled = false;
  }
});
document.getElementById('memFactCatFilter')?.addEventListener('change', (ev) => {
  memUiState.factsCat = ev.target.value || '';
  renderMemFactsList();
});
document.getElementById('memFactSearchBtn')?.addEventListener('click', () => {
  memUiState.factsQuery = document.getElementById('memFactQueryInput')?.value?.trim() || '';
  void refreshSqliteMemoryOverview();
});
document.getElementById('memFactQueryInput')?.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') {
    ev.preventDefault();
    memUiState.factsQuery = ev.target.value?.trim() || '';
    void refreshSqliteMemoryOverview();
  }
});
document.getElementById('memGroupsRefreshBtn')?.addEventListener('click', () => void loadMemGroupTab());
document.getElementById('memSaveGroupSumBtn')?.addEventListener('click', async () => {
  const summary = document.getElementById('memGroupSummaryInput')?.value?.trim() || '';
  const r = await api('/api/memory-v2/group-summary', 'POST', { scope: memUiState.selectedGroupScope, summary });
  if (r?.ok) {
    showConsoleToast('✅ 已保存群画像摘要');
    void loadMemGroupTab();
  }
});
document.getElementById('memConflictsReloadBtn')?.addEventListener('click', () => void loadMemConflictsTab());
document.getElementById('memEventsGroupFilter')?.addEventListener('change', (ev) => {
  memUiState.eventsGroup = ev.target.value || '';
  void loadRawEventsTimeline();
});
document.getElementById('memEventsRefreshBtn')?.addEventListener('click', () => void loadRawEventsTimeline());
document.getElementById('memV2RefreshBtn')?.addEventListener('click', () => void refreshSqliteMemoryOverview());
document.getElementById('memV2AddFactBtn')?.addEventListener('click', async () => {
  const scope = document.getElementById('memV2FactScope')?.value?.trim() || 'global';
  const category = document.getElementById('memV2FactCat')?.value || '其他';
  const importance = Number(document.getElementById('memV2FactImportance')?.value) || 4;
  const factKey = document.getElementById('memV2FactKey')?.value?.trim() || '';
  const content = document.getElementById('memV2FactContent')?.value?.trim() || '';
  const noInject = Boolean(document.getElementById('memV2FactNoInject')?.checked);
  const autoSupEl = document.getElementById('memV2FactAutoSupersede');
  const autoSupersede = autoSupEl ? Boolean(autoSupEl.checked) : false;
  if (!content) return;
  const r = await api('/api/memory-v2/fact', 'POST', { scope, category, factKey, content, importance, noInject, autoSupersede });
  if (r && r.ok) {
    document.getElementById('memV2FactContent').value = '';
    const keyEl = document.getElementById('memV2FactKey');
    if (keyEl) keyEl.value = '';
    const noInjEl = document.getElementById('memV2FactNoInject');
    if (noInjEl) noInjEl.checked = false;
    const supCnt = Array.isArray(r.supersededIds) ? r.supersededIds.length : 0;
    showConsoleToast(
      supCnt > 0
        ? `♻️ 已写入新事实，并当场取代归档 ${supCnt} 条同键旧记忆（可在历史归档一键撤销）`
        : (r.conflictCreated
            ? '⚠ 已写入事实（检测到疑似冲突，已加入冲突裁决队列）'
            : (r.merged ? '✅ 已与相似事实自动合并去重' : (noInject ? '📌 已写入永久不注入记忆卡' : '✅ 已写入客观事实库'))),
    );
    void refreshSqliteMemoryOverview();
    if (memUiState.topTab === 'groups') void loadMemGroupTab();
  } else {
    showConsoleToast('⚠️ 未写入：' + (r?.reason || '未通过质量门控（请写 4~500 字有效内容）'));
  }
});
document.getElementById('memV2FlushBtn')?.addEventListener('click', async () => {
  const btn = document.getElementById('memV2FlushBtn');
  if (btn) btn.disabled = true;
  try {
    const r = await api('/api/memory-v2/flush', 'POST', {});
    if (r?.ok) {
      showConsoleToast(`⚡ 消化积压完成：更新画像 ${r.sleep?.updatedProfiles || 0} 位，新发现冲突 ${r.newConflicts || 0} 条`);
      void refreshSqliteMemoryOverview();
    }
  } finally {
    if (btn) btn.disabled = false;
  }
});
document.getElementById('memV2SleepNowBtn')?.addEventListener('click', async () => {
  const btn = document.getElementById('memV2SleepNowBtn');
  if (btn) btn.disabled = true;
  try {
    const r = await api('/api/memory-v2/sleep', 'POST', {});
    if (r && r.ok) {
      const res = r.result || {};
      showConsoleToast(`🌙 Sleep 整理完成：合并 ${res.mergedFacts || 0} 条，更新画像 ${res.updatedProfiles || 0} 位`);
      void refreshSqliteMemoryOverview();
    }
  } finally {
    if (btn) btn.disabled = false;
  }
});

document.getElementById('v2WakeMonitorRefresh')?.addEventListener('click', () => void renderV2WakeMonitor());
document.getElementById('v2LockAgentWakeOverride')?.addEventListener('change', async function () {
  const locked = this.checked;
  const r = await api('/api/socialV2/config', 'POST', { wake: { lockAgentWakeOverride: locked } });
  if (r && r.ok) {
    showConsoleToast(locked ? '🔒 已锁定控制台档位：禁止猫自行切活跃或调高概率' : '🔓 已解除档位锁定：允许猫自主调整唤醒模式');
    void renderV2WakeMonitor();
  }
});


// ── 可选语义增强配置面板（双后端：Antigravity 轻量模型 / OpenAI 兼容 & Ollama）──
function syncSemanticAuxVisibility() {
  const backend = document.getElementById('semAuxBackend')?.value || 'antigravity';
  const embedBackend = document.getElementById('semAuxEmbedBackend')?.value || 'local-hash';
  const openaiBox = document.getElementById('semAuxOpenaiFields');
  const embedBox = document.getElementById('semAuxEmbedRemoteFields');
  if (openaiBox) openaiBox.hidden = backend !== 'openai-compatible';
  if (embedBox) embedBox.hidden = embedBackend !== 'openai-compatible';
}

function renderSemanticAuxStatus(r) {
  const msg = document.getElementById('semAuxStatusMsg');
  if (!msg) return;
  const es = r?.embeddingStats || {};
  const ss = r?.silenceStats || {};
  const total = Number(es.totalFacts) || 0;
  const emb = Number(es.embeddedFacts) || 0;
  const mismatch = Number(es.mismatchedFacts) || 0;
  const modelTags = Array.isArray(es.models) && es.models.length
    ? ` [${es.models.map((m) => `${m.model || '未知'}:${m.dim}维${m.count ? `×${m.count}` : ''}`).join(', ')}]`
    : '';
  const mismatchTip = mismatch > 0
    ? `（⚠️ 含 ${mismatch} 条旧模型异构向量，点「补全缺失向量索引」可自动升级为 ${es.targetModel || '当前模型'}）`
    : '';
  const cov = total > 0 ? `${emb}/${total} 条事实已建向量${modelTags}${mismatchTip}` : '暂无事实向量';
  const llmTxt = Number(ss.llmEvaluated) > 0
    ? ` · 判官二审 ${ss.llmEvaluated} 次（改判 ${ss.llmOverrides || 0} / 回退 ${ss.llmFallbacks || 0}）`
    : '';
  msg.textContent = `向量覆盖：${cov}${llmTxt}`;
  msg.className = 'meta';
}

async function loadSemanticAuxPanel() {
  if (!document.getElementById('section-semantic-aux')) return;
  try {
    const r = await api('/api/semantic-aux');
    if (!r?.ok || !r.config) return;
    const c = r.config;
    const setChk = (id, v) => {
      const el = document.getElementById(id);
      if (el && document.activeElement !== el) el.checked = Boolean(v);
    };
    const setVal = (id, v) => {
      const el = document.getElementById(id);
      if (el && document.activeElement !== el) el.value = String(v ?? '');
    };
    setChk('semAuxEnabled', c.enabled);
    setChk('semAuxSilenceLlm', c.llmSilenceJudgeEnabled);
    setChk('semAuxSleepLlm', c.sleepLlmEnabled);
    setChk('semAuxEmbedEnabled', c.embeddingEnabled);
    setVal('semAuxBackend', c.backend || 'antigravity');
    setVal('semAuxAgyModel', c.antigravityModel || 'gemini-4-hydrogen-low');
    setVal('semAuxOpenaiUrl', c.openaiBaseUrl || '');
    setVal('semAuxOpenaiModel', c.openaiChatModel || '');
    setVal('semAuxEmbedBackend', c.embeddingBackend || 'local-hash');
    setVal('semAuxEmbedUrl', c.embeddingBaseUrl || '');
    setVal('semAuxEmbedModel', c.embeddingModel || '');
    const okEl = document.getElementById('semAuxOpenaiKey');
    if (okEl) okEl.placeholder = c.hasOpenaiApiKey ? '已保存密钥（留空保持不变）' : 'sk-... 或留空';
    const ekEl = document.getElementById('semAuxEmbedKey');
    if (ekEl) ekEl.placeholder = c.hasEmbeddingApiKey ? '已保存密钥（留空保持不变）' : '留空则复用或保持已存';
    syncSemanticAuxVisibility();
    renderSemanticAuxStatus(r);
  } catch {}
}

document.getElementById('semAuxBackend')?.addEventListener('change', syncSemanticAuxVisibility);
document.getElementById('semAuxEmbedBackend')?.addEventListener('change', syncSemanticAuxVisibility);

function collectSemanticAuxFormPayload() {
  const kOpenai = document.getElementById('semAuxOpenaiKey')?.value?.trim() || '';
  const kEmbed = document.getElementById('semAuxEmbedKey')?.value?.trim() || '';
  return {
    enabled: Boolean(document.getElementById('semAuxEnabled')?.checked),
    llmSilenceJudgeEnabled: Boolean(document.getElementById('semAuxSilenceLlm')?.checked),
    sleepLlmEnabled: Boolean(document.getElementById('semAuxSleepLlm')?.checked),
    embeddingEnabled: Boolean(document.getElementById('semAuxEmbedEnabled')?.checked),
    backend: document.getElementById('semAuxBackend')?.value || 'antigravity',
    antigravityModel: document.getElementById('semAuxAgyModel')?.value?.trim() || 'gemini-4-hydrogen-low',
    openaiBaseUrl: document.getElementById('semAuxOpenaiUrl')?.value?.trim() || '',
    openaiApiKey: kOpenai,
    openaiChatModel: document.getElementById('semAuxOpenaiModel')?.value?.trim() || '',
    embeddingBackend: document.getElementById('semAuxEmbedBackend')?.value || 'local-hash',
    embeddingBaseUrl: document.getElementById('semAuxEmbedUrl')?.value?.trim() || '',
    embeddingApiKey: kEmbed,
    embeddingModel: document.getElementById('semAuxEmbedModel')?.value?.trim() || '',
  };
}

document.getElementById('semAuxSaveBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  const msg = document.getElementById('semAuxStatusMsg');
  try {
    const payload = collectSemanticAuxFormPayload();
    const r = await api('/api/semantic-aux', 'POST', payload);
    if (r?.ok) {
      if (document.getElementById('semAuxOpenaiKey')) document.getElementById('semAuxOpenaiKey').value = '';
      if (document.getElementById('semAuxEmbedKey')) document.getElementById('semAuxEmbedKey').value = '';
      renderSemanticAuxStatus(r);
      const syncedTip = r.autoSynced?.embedded ? `（已自动补全 ${r.autoSynced.embedded} 条本地向量）` : '';
      showConsoleToast(`✅ 已保存语义增强配置${syncedTip}`);
      await loadSemanticAuxPanel();
    } else if (msg) {
      msg.textContent = '❌ ' + (r?.error || '保存失败');
      msg.className = 'meta err';
    }
  } finally {
    this.disabled = false;
  }
});

document.getElementById('semAuxTestBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  const msg = document.getElementById('semAuxStatusMsg');
  if (msg) { msg.textContent = '正在按当前表单配置测试模型与 Embedding 连通性…'; msg.className = 'meta'; }
  try {
    const r = await api('/api/semantic-aux/test', 'POST', collectSemanticAuxFormPayload());
    const chatPart = r?.chat?.ok ? `对话连通(${r.chat.model}, ${r.chat.latencyMs}ms)` : `对话失败(${r?.chat?.error || 'err'})`;
    const embPart = r?.embedding
      ? (r.embedding.ok ? ` · 向量连通(${r.embedding.dim}维, ${r.embedding.latencyMs}ms)` : ` · 向量失败(${r.embedding.error})`)
      : '';
    if (msg) {
      msg.textContent = (r?.ok ? '✅ ' : '❌ ') + chatPart + embPart;
      msg.className = r?.ok ? 'meta ok' : 'meta err';
    }
  } catch (err) {
    if (msg) { msg.textContent = '❌ ' + (err?.message ?? err); msg.className = 'meta err'; }
  } finally {
    this.disabled = false;
  }
});

async function runSemanticEmbeddingSync(btn, { rebuild = false } = {}) {
  if (!btn) return;
  btn.disabled = true;
  const msg = document.getElementById('semAuxStatusMsg');
  if (msg) {
    msg.textContent = rebuild ? '正在全量重新生成全部事实向量…' : '正在批量补全缺失与异构旧模型向量…';
    msg.className = 'meta';
  }
  try {
    const r = await api('/api/semantic-aux/sync-embeddings', 'POST', {
      limit: rebuild ? 500 : 200,
      rebuild,
    });
    if (r?.ok) {
      renderSemanticAuxStatus(r);
      const upgTip = r.upgraded ? `（含升级旧向量 ${r.upgraded} 条）` : '';
      if (r.failed > 0 && r.lastError && msg) {
        msg.textContent = `⚠️ 已处理 ${r.processed || 0} 条，成功 ${r.embedded || 0} 条，失败 ${r.failed} 条：${r.lastError}`;
        msg.className = 'meta err';
      }
      showConsoleToast(
        r.failed > 0
          ? `⚠️ 成功 ${r.embedded || 0} 条，失败 ${r.failed} 条${r.lastError ? `：${r.lastError.slice(0, 60)}` : ''}`
          : `⚡ ${rebuild ? '全量重建' : '补全对齐'}完成：成功 ${r.embedded || 0} 条${upgTip}`,
      );
    } else if (msg) {
      msg.textContent = '❌ ' + (r?.error || '向量同步失败');
      msg.className = 'meta err';
    }
  } finally {
    btn.disabled = false;
  }
}

document.getElementById('semAuxSyncEmbedBtn')?.addEventListener('click', function () {
  void runSemanticEmbeddingSync(this, { rebuild: false });
});
document.getElementById('semAuxRebuildEmbedBtn')?.addEventListener('click', function () {
  void runSemanticEmbeddingSync(this, { rebuild: true });
});

// ── 唤醒注入透视（RRF / MMR / TTL 实际送模记忆排查） ─────────────────────────
async function loadMemRecallsTab() {
  const listEl = document.getElementById('memRecallsList');
  const cntBadge = document.getElementById('memTabRecallsCnt');
  const scope = document.getElementById('memRecallsScopeInput')?.value?.trim() || '';
  const seq = ++memRecallsReqSeq;
  if (listEl && (!listEl.children.length || listEl.querySelector?.('.mem-empty-hint'))) {
    listEl.innerHTML = '<div class="mem-empty-hint">正在加载最近唤醒记忆注入日志…</div>';
  }
  try {
    const q = new URLSearchParams({ limit: '40' });
    if (scope) q.set('scope', scope);
    const r = await api(`/api/memory-v2/recalls?${q.toString()}`);
    if (seq !== memRecallsReqSeq) return;
    const recalls = Array.isArray(r?.recalls) ? r.recalls : [];
    if (cntBadge) cntBadge.textContent = String(recalls.length);
    if (!listEl) return;
    if (!recalls.length) {
      listEl.innerHTML = '<div class="mem-empty-hint">暂无唤醒记忆注入记录（在发言模式下触发 QQ 回复并命长期记忆后自动写入）。</div>';
      return;
    }
    listEl.innerHTML = recalls.map((rec) => {
      const timeStr = rec.createdAt ? new Date(rec.createdAt).toLocaleString('zh-CN', { hour12: false }) : '--';
      return (
        `<div style="padding:10px 12px;border-radius:10px;border:1px solid rgba(148,163,184,0.18);background:rgba(148,163,184,0.06);margin-bottom:8px">` +
        `<div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;font-size:12px">` +
        `<div><code>${esc(rec.scope || 'global')}</code>${rec.speakerId ? ` · 发言者 <code>${esc(rec.speakerId)}</code>` : ''} · <b>命中 ${rec.hitCount || 0} 项</b></div>` +
        `<span class="meta">${esc(timeStr)}</span>` +
        `</div>` +
        (rec.query ? `<div class="meta" style="margin-top:4px">触发查询词：${esc(rec.query)}</div>` : '') +
        `<pre style="margin:6px 0 0;padding:8px 10px;border-radius:8px;background:rgba(15,23,42,0.35);white-space:pre-wrap;font-size:12px;line-height:1.5">${esc(rec.preview || '')}</pre>` +
        `</div>`
      );
    }).join('');
  } catch (err) {
    if (listEl) listEl.innerHTML = `<div class="mem-empty-hint">加载失败：${esc(err?.message ?? err)}</div>`;
  }
}

document.getElementById('memRecallsRefreshBtn')?.addEventListener('click', () => void loadMemRecallsTab());
document.getElementById('memRecallsScopeInput')?.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') {
    ev.preventDefault();
    void loadMemRecallsTab();
  }
});

// ── 4 阶段 Sleep 结构化 Wiki 知识页查看器 ───────────────────────────────────
let memWikiSelectedKey = '';
let memWikiPagesCache = [];

function renderMemWikiDetail(page) {
  const detailEl = document.getElementById('memWikiDetail');
  if (!detailEl) return;
  if (!page) {
    detailEl.innerHTML = '<div class="mem-empty-hint">点击左侧任意人物或群组 Wiki 查看完整结构化 Markdown 知识页</div>';
    return;
  }
  const updatedStr = page.updatedAt ? new Date(page.updatedAt).toLocaleString('zh-CN', { hour12: false }) : '--';
  const kindPill = page.kind === 'group'
    ? '<span class="pill g">群组知识页</span>'
    : (page.kind === 'diary' ? '<span class="pill y">📔 每日纪要</span>' : '<span class="pill b">人物档案页</span>');
  detailEl.innerHTML = `<div style="padding:10px 12px">`
    + `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px">`
    + `<div><strong>${esc(page.title || page.wikiKey)}</strong> ${kindPill} <code style="font-size:11px">${esc(page.scope || '')}</code></div>`
    + `<span class="meta">事实 ${Number(page.factCount) || 0} 条 · 更新于 ${esc(updatedStr)}</span>`
    + `</div>`
    + `<pre style="margin:0;padding:12px 14px;border-radius:10px;background:var(--surface-sunken,rgba(15,23,42,0.28));white-space:pre-wrap;word-break:break-word;font-size:12.5px;line-height:1.62">${esc(page.markdown || '（暂无正文）')}</pre>`
    + `</div>`;
}

async function loadMemWikiTab({ rebuild = false } = {}) {
  const listEl = document.getElementById('memWikiList');
  const cntBadge = document.getElementById('memTabWikiCnt');
  const wmBar = document.getElementById('memWikiWatermarksBar');
  const kind = document.getElementById('memWikiKindSelect')?.value?.trim() || '';
  const scopeFilter = document.getElementById('memWikiScopeInput')?.value?.trim() || '';
  if (listEl && (rebuild || !listEl.children.length || listEl.querySelector?.('.mem-empty-hint'))) {
    listEl.innerHTML = `<div class="mem-empty-hint">${rebuild ? '🔨 正在重跑 Wiki 汇编并加载…' : '正在加载结构化 Wiki 知识页…'}</div>`;
  }
  try {
    const q = new URLSearchParams({ limit: '80' });
    if (kind) q.set('kind', kind);
    if (rebuild) q.set('rebuild', '1');
    const r = await api(`/api/memory-v2/wiki?${q.toString()}`);
    let pages = Array.isArray(r?.pages) ? r.pages : [];
    const wms = Array.isArray(r?.watermarks) ? r.watermarks : [];
    if (wmBar) {
      wmBar.innerHTML = wms.length
        ? '🌊 Sleep 增量水位游标：' + wms.slice(0, 6).map((w) => `<span class="pill" style="margin:1px 3px;font-size:11px">${esc(w.scope)} → #${w.lastEventId}${w.pendingEvents > 0 ? ` (待消化 ${w.pendingEvents})` : ''}</span>`).join('')
        : '🌊 Sleep 增量水位游标：尚未生成（执行一次带语义模型的夜间 Sleep 后自动记录各群/私聊已归纳水位）';
    }
    if (cntBadge && !kind && !scopeFilter) cntBadge.textContent = String(pages.length);
    if (scopeFilter) {
      const kw = scopeFilter.toLowerCase();
      pages = pages.filter((p) =>
        String(p.title || '').toLowerCase().includes(kw)
        || String(p.scope || '').toLowerCase().includes(kw)
        || String(p.markdown || '').toLowerCase().includes(kw)
        || String(p.wikiKey || '').toLowerCase().includes(kw),
      );
    }
    memWikiPagesCache = pages;
    if (!listEl) return;
    if (!pages.length) {
      listEl.innerHTML = '<div class="mem-empty-hint">暂无 Wiki 知识页，点击右上角「🔨 立即重建 Wiki」或「🌙 Sleep 整理」即可从现有记忆自动汇编生成。</div>';
      renderMemWikiDetail(null);
      return;
    }
    if (!pages.some((p) => p.wikiKey === memWikiSelectedKey)) {
      memWikiSelectedKey = pages[0].wikiKey;
    }
    listEl.innerHTML = pages.map((p) => {
      const active = p.wikiKey === memWikiSelectedKey;
      const badge = p.kind === 'group' ? '群组' : (p.kind === 'diary' ? '📔 日记' : '人物');
      const tStr = p.updatedAt ? new Date(p.updatedAt).toLocaleDateString('zh-CN') : '';
      return `<button type="button" class="mem-member-item${active ? ' is-active' : ''}" data-wiki-key="${esc(p.wikiKey)}" style="text-align:left;width:100%">`
        + `<div style="flex:1;min-width:0">`
        + `<div style="display:flex;justify-content:space-between;gap:6px;align-items:center"><strong>${esc(p.title || p.wikiKey)}</strong><span class="pill" style="font-size:11px">${badge}</span></div>`
        + `<div class="meta" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(p.scope || '')} · ${Number(p.factCount) || 0} 条事实 · ${esc(tStr)}</div>`
        + `</div></button>`;
    }).join('');
    listEl.querySelectorAll('[data-wiki-key]').forEach((btn) => {
      btn.addEventListener('click', () => {
        memWikiSelectedKey = btn.dataset.wikiKey;
        listEl.querySelectorAll('[data-wiki-key]').forEach((b) => b.classList.toggle('is-active', b.dataset.wikiKey === memWikiSelectedKey));
        const chosen = memWikiPagesCache.find((x) => x.wikiKey === memWikiSelectedKey) || null;
        renderMemWikiDetail(chosen);
      });
    });
    renderMemWikiDetail(pages.find((x) => x.wikiKey === memWikiSelectedKey) || pages[0]);
    if (rebuild) showConsoleToast(`📚 已完成结构化 Wiki 重建（共 ${pages.length} 页）`);
  } catch (err) {
    if (listEl) listEl.innerHTML = `<div class="mem-empty-hint">Wiki 加载失败：${esc(err?.message ?? err)}</div>`;
  }
}

document.getElementById('memWikiRefreshBtn')?.addEventListener('click', () => void loadMemWikiTab({ rebuild: false }));
document.getElementById('memWikiRebuildBtn')?.addEventListener('click', () => void loadMemWikiTab({ rebuild: true }));
document.getElementById('memWikiKindSelect')?.addEventListener('change', () => void loadMemWikiTab({ rebuild: false }));
document.getElementById('memWikiScopeInput')?.addEventListener('input', () => void loadMemWikiTab({ rebuild: false }));

// ── 记忆提炼死信队列（DLQ 可视化重放与丢弃） ─────────────────────────────────
async function loadMemDlqTab() {
  const listEl = document.getElementById('memDlqList');
  const sumEl = document.getElementById('memDlqStatsSummary');
  const cntBadge = document.getElementById('memTabDlqCnt');
  const status = document.getElementById('memDlqStatusSelect')?.value || 'pending';
  if (listEl && (!listEl.children.length || listEl.querySelector?.('.mem-empty-hint'))) {
    listEl.innerHTML = '<div class="mem-empty-hint">正在加载记忆死信队列…</div>';
  }
  try {
    const r = await api(`/api/memory-v2/dlq?status=${encodeURIComponent(status)}&limit=60`);
    const stats = r?.stats || {};
    const items = Array.isArray(r?.items) ? r.items : [];
    const pendingNum = Number(stats.pending) || 0;
    if (cntBadge) {
      cntBadge.textContent = String(pendingNum);
      cntBadge.classList.toggle('is-warn', pendingNum > 0);
    }
    if (sumEl) {
      sumEl.textContent = `待重放 ${pendingNum} · 已恢复 ${Number(stats.replayed) || 0} · 超限 ${Number(stats.failed) || 0} · 已丢弃 ${Number(stats.discarded) || 0}`;
    }
    const replayAllBtn = document.getElementById('memDlqReplayAllBtn');
    if (replayAllBtn) replayAllBtn.disabled = pendingNum === 0;
    if (!listEl) return;
    if (!items.length) {
      listEl.innerHTML = `<div class="mem-empty-hint">当前筛选状态（${esc(status)}）下没有死信记录，记忆提炼链路健康无积压。</div>`;
      return;
    }
    listEl.innerHTML = items.map((it) => {
      const cTime = it.createdAt ? new Date(it.createdAt).toLocaleString('zh-CN', { hour12: false }) : '--';
      const evCount = Array.isArray(it.payload?.events) ? it.payload.events.length : 0;
      const pillCls = it.status === 'replayed' ? 'g' : (it.status === 'pending' ? 'b' : 'r');
      const canReplay = it.status === 'pending' || it.status === 'failed';
      const canDiscard = it.status === 'pending' || it.status === 'failed';
      return `<div style="padding:10px 12px;border-radius:10px;border:1px solid rgba(148,163,184,0.2);background:rgba(148,163,184,0.06);margin-bottom:8px">`
        + `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">`
        + `<div><strong>#${Number(it.id) || 0}</strong> <code>${esc(it.taskType || '')}</code> · 作用域 <code>${esc(it.scope || 'global')}</code>${evCount ? ` · 含 ${evCount} 条事件上下文` : ''} <span class="pill ${pillCls}">${esc(it.status)}</span></div>`
        + `<div class="row" style="gap:6px;align-items:center">`
        + `<span class="meta">重试 ${Number(it.retryCount) || 0}/${Number(it.maxRetries) || 3} · ${esc(cTime)}</span>`
        + (canReplay ? `<button type="button" class="small primary" data-dlq-replay="${Number(it.id)}">▶ 重放</button>` : '')
        + (canDiscard ? `<button type="button" class="small" data-dlq-discard="${Number(it.id)}">丢弃</button>` : '')
        + `</div></div>`
        + (it.errorMessage ? `<div class="meta err" style="margin-top:5px">失败原因：${esc(it.errorMessage)}</div>` : '')
        + `</div>`;
    }).join('');

    listEl.querySelectorAll('[data-dlq-replay]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = Number(btn.dataset.dlqReplay);
        btn.disabled = true;
        btn.textContent = '重放中…';
        try {
          const res = await api('/api/memory-v2/dlq-replay', 'POST', { id });
          if (res?.ok) {
            showConsoleToast(`✅ 死信任务 #${id} 已成功重放并写回记忆库`);
            void loadMemDlqTab();
            void refreshSqliteMemoryOverview();
          } else {
            showConsoleToast('❌ 重放失败：' + (res?.error || '上游仍不可用'));
            void loadMemDlqTab();
          }
        } finally {
          btn.disabled = false;
        }
      });
    });

    listEl.querySelectorAll('[data-dlq-discard]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = Number(btn.dataset.dlqDiscard);
        btn.disabled = true;
        try {
          const res = await api('/api/memory-v2/dlq-discard', 'POST', { id });
          if (res?.ok) {
            showConsoleToast(`🗑️ 已丢弃死信记录 #${id}`);
            void loadMemDlqTab();
            void refreshSqliteMemoryOverview();
          }
        } finally {
          btn.disabled = false;
        }
      });
    });
  } catch (err) {
    if (listEl) listEl.innerHTML = `<div class="mem-empty-hint">死信队列加载失败：${esc(err?.message ?? err)}</div>`;
  }
}

document.getElementById('memDlqRefreshBtn')?.addEventListener('click', () => void loadMemDlqTab());
document.getElementById('memDlqStatusSelect')?.addEventListener('change', () => void loadMemDlqTab());
document.getElementById('memDlqReplayAllBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  const orig = this.textContent;
  this.textContent = '⚡ 正在批量重放…';
  try {
    const r = await api('/api/memory-v2/dlq-replay', 'POST', { all: true });
    if (r?.ok) {
      showConsoleToast(`✅ 批量重放完成：恢复 ${r.replayed || 0} 条${r.failed ? `，仍有 ${r.failed} 条失败` : ''}`);
      await loadMemDlqTab();
      void refreshSqliteMemoryOverview();
    } else {
      showConsoleToast('❌ 批量重放失败：' + (r?.error || '未知错误'));
    }
  } finally {
    this.textContent = orig;
    this.disabled = false;
  }
});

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
  scale: 1,
  camMode: 'idle',
  targetScale: 1,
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
  ripples: [],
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
    btn.textContent = `${Math.round((Number(memStarmapState.scale) || 1) * 100)}%`;
  }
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
  const count = Math.min(230, Math.max(135, Math.round((w * h) / 2200)));
  const stars = [];
  let seed = 0x51f15e;
  const nextRand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0xffffffff;
  };
  const palette = [
    '248, 250, 252',
    '186, 230, 253',
    '233, 213, 255',
    '253, 230, 138',
    '199, 210, 254',
  ];
  for (let i = 0; i < count; i += 1) {
    const tierRoll = nextRand();
    const depth = tierRoll < 0.52 ? 0.055 : (tierRoll < 0.84 ? 0.145 : 0.27);
    const bright = tierRoll >= 0.925;
    const rgb = palette[Math.floor(nextRand() * palette.length)] || palette[0];
    stars.push({
      x: nextRand() * w,
      y: nextRand() * h,
      r: bright ? (1.45 + nextRand() * 0.95) : (0.45 + nextRand() * (depth > 0.14 ? 1.15 : 0.75)),
      a: bright ? (0.72 + nextRand() * 0.26) : (0.18 + nextRand() * 0.54),
      depth,
      bright,
      rgb,
      phase: nextRand() * Math.PI * 2,
      speed: 1.4 + nextRand() * 2.4,
    });
  }
  memStarmapState.bgStars = stars;
  memStarmapState.nebulae = [
    { rx: 0.22, ry: 0.26, rad: 0.48, c0: 'rgba(56, 189, 248, 0.15)', c1: 'rgba(30, 64, 175, 0.05)' },
    { rx: 0.78, ry: 0.34, rad: 0.52, c0: 'rgba(139, 92, 246, 0.18)', c1: 'rgba(88, 28, 135, 0.05)' },
    { rx: 0.48, ry: 0.80, rad: 0.44, c0: 'rgba(236, 72, 153, 0.10)', c1: 'rgba(245, 158, 11, 0.03)' },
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
    return { scale: 1, panX: 0, panY: 0 };
  }
  const boxW = Math.max(120, maxX - minX);
  const boxH = Math.max(120, maxY - minY);
  const fitScale = Math.min(1.12, Math.max(0.36, Math.min((w - padding * 2) / boxW, (h - padding * 2) / boxH)));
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

function drawMemStarmapFrame() {
  const canvas = document.getElementById('memStarmapCanvas');
  if (!canvas) return;
  // 喵星图谱统一采用深空群星宇宙视窗，深浅主题下皆保持高对比璀璨星空可读性
  const isDark = true;
  const nowMs = starmapNowMs();
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(300, Math.round(rect.width || 720));
  const h = Math.max(320, Math.round(rect.height || 500));
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    memStarmapState.width = w;
    memStarmapState.height = h;
    buildMemStarmapBgStars(w, h);
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, h);

  // 1. 《群星》深空宇宙星云与天文星盘底图
  const bgCore = ctx.createRadialGradient(w * 0.5, h * 0.44, 16, w * 0.5, h * 0.5, Math.max(w, h) * 0.78);
  bgCore.addColorStop(0, '#10193b');
  bgCore.addColorStop(0.56, '#080d22');
  bgCore.addColorStop(1, '#040611');
  ctx.fillStyle = bgCore;
  ctx.fillRect(0, 0, w, h);

  const nebList = Array.isArray(memStarmapState.nebulae) ? memStarmapState.nebulae : [];
  const maxDim = Math.max(w, h);
  for (const nb of nebList) {
    const nx = nb.rx * w + (memStarmapState.panX - w * 0.5) * 0.055;
    const ny = nb.ry * h + (memStarmapState.panY - h * 0.5) * 0.055;
    const nr = nb.rad * maxDim;
    const ng = ctx.createRadialGradient(nx, ny, nr * 0.05, nx, ny, nr);
    ng.addColorStop(0, nb.c0);
    ng.addColorStop(0.55, nb.c1);
    ng.addColorStop(1, 'rgba(4, 6, 17, 0)');
    ctx.fillStyle = ng;
    ctx.beginPath();
    ctx.arc(nx, ny, nr, 0, Math.PI * 2);
    ctx.fill();
  }

  // 1.1 天文星盘赤纬极坐标暗环与十字刻度
  ctx.save();
  const astroCx = w * 0.5 + (memStarmapState.panX - w * 0.5) * 0.08;
  const astroCy = h * 0.5 + (memStarmapState.panY - h * 0.5) * 0.08;
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.065)';
  ctx.lineWidth = 1;
  for (const ringRatio of [0.24, 0.44, 0.66]) {
    ctx.beginPath();
    ctx.arc(astroCx, astroCy, Math.min(w, h) * ringRatio, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.setLineDash([3, 9]);
  ctx.strokeStyle = 'rgba(125, 211, 252, 0.055)';
  ctx.beginPath();
  ctx.moveTo(0, astroCy);
  ctx.lineTo(w, astroCy);
  ctx.moveTo(astroCx, 0);
  ctx.lineTo(astroCx, h);
  ctx.stroke();
  ctx.restore();

  // 1.2 三层无缝视差群星 + 四芒衍射亮星呼吸闪烁
  const scaleShift = (memStarmapState.scale - 1) * 38;
  for (const st of memStarmapState.bgStars) {
    const dep = st.depth || 0.12;
    const rawX = st.x + memStarmapState.panX * dep + (st.x - w * 0.5) * dep * scaleShift * 0.015;
    const rawY = st.y + memStarmapState.panY * dep + (st.y - h * 0.5) * dep * scaleShift * 0.015;
    const sx = ((rawX % w) + w) % w;
    const sy = ((rawY % h) + h) % h;
    const tw = 0.82 + 0.18 * Math.sin((nowMs * 0.001) * (st.speed || 1.8) + (st.phase || 0));
    const alpha = Math.min(1, st.a * tw);
    const rgb = st.rgb || '233, 213, 255';
    if (st.bright) {
      const halo = ctx.createRadialGradient(sx, sy, 0.2, sx, sy, st.r * 4.2);
      halo.addColorStop(0, `rgba(${rgb}, ${alpha * 0.55})`);
      halo.addColorStop(1, `rgba(${rgb}, 0)`);
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(sx, sy, st.r * 4.2, 0, Math.PI * 2);
      ctx.fill();

      const spike = st.r * 3.6;
      ctx.strokeStyle = `rgba(${rgb}, ${alpha * 0.62})`;
      ctx.lineWidth = 0.85;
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
  }

  ctx.translate(memStarmapState.panX, memStarmapState.panY);
  ctx.scale(memStarmapState.scale, memStarmapState.scale);

  // 1.5 多猫窝双层群星星轨圈
  for (const nd of memStarmapState.nodes) {
    if (nd.type !== 'group' || !isStarmapNodeVisible(nd)) continue;
    const orbR = nd.orbitRadius || 115;
    ctx.save();
    const hubGlow = ctx.createRadialGradient(nd.x, nd.y, orbR * 0.08, nd.x, nd.y, orbR * 1.18);
    hubGlow.addColorStop(0, 'rgba(251, 191, 36, 0.075)');
    hubGlow.addColorStop(0.65, 'rgba(56, 189, 248, 0.035)');
    hubGlow.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = hubGlow;
    ctx.beginPath();
    ctx.arc(nd.x, nd.y, orbR * 1.18, 0, Math.PI * 2);
    ctx.fill();

    ctx.setLineDash([5, 6]);
    ctx.strokeStyle = 'rgba(251, 191, 36, 0.22)';
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    ctx.arc(nd.x, nd.y, orbR, 0, Math.PI * 2);
    ctx.stroke();

    ctx.setLineDash([2, 8]);
    ctx.strokeStyle = 'rgba(125, 211, 252, 0.12)';
    ctx.lineWidth = 0.85;
    ctx.beginPath();
    ctx.arc(nd.x, nd.y, orbR + 44, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  const focusId = memStarmapState.hoveredId || memStarmapState.selectedId;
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
    const isFocusEdge = Boolean(focusId && (e.source === focusId || e.target === focusId));
    const isDimmed = (focusId && !isFocusEdge) || (qLow && (!matchedIds.has(s.id) || !matchedIds.has(t.id)));

    ctx.save();
    let pulseRgb = '125, 211, 252';
    if (e.kind === 'shared_topic') {
      pulseRgb = '192, 132, 252';
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = isFocusEdge
        ? 'rgba(216, 180, 254, 0.96)'
        : `rgba(167, 139, 250, ${isDimmed ? 0.08 : 0.38})`;
      ctx.lineWidth = isFocusEdge ? 1.95 : 1.05;
    } else if (e.kind === 'relation') {
      pulseRgb = '244, 114, 182';
      ctx.strokeStyle = isFocusEdge
        ? 'rgba(249, 168, 212, 0.98)'
        : `rgba(244, 114, 182, ${isDimmed ? 0.10 : 0.62})`;
      ctx.lineWidth = isFocusEdge ? 2.3 : 1.45;
    } else if (e.kind === 'diary') {
      pulseRgb = '232, 121, 249';
      ctx.setLineDash([2, 3]);
      ctx.strokeStyle = `rgba(232, 121, 249, ${isDimmed ? 0.07 : (isFocusEdge ? 0.86 : 0.34)})`;
      ctx.lineWidth = 1.05;
    } else {
      pulseRgb = '56, 189, 248';
      ctx.strokeStyle = isFocusEdge
        ? 'rgba(110, 231, 183, 0.84)'
        : `rgba(148, 163, 184, ${isDimmed ? 0.06 : 0.25})`;
      ctx.lineWidth = isFocusEdge ? 1.55 : 0.9;
    }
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
        ctx.strokeStyle = '#ffffff';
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
          ctx.fillStyle = sp.white ? '#ffffff' : (rp.color || '#bae6fd');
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
    const isNeighbor = Boolean(focusNeighbors && focusNeighbors.has(nd.id));
    const isSearchHit = Boolean(qLow && nodeMatchesStarmapSearch(nd, qLow));
    const dimmed = (focusId && !isHovered && !isSelected && !isNeighbor)
      || (qLow && !matchedIds.has(nd.id));
    const zPrio = (isHovered || isSelected || isSearchHit)
      ? 3
      : (nd.type === 'group' ? 2 : (nd.type === 'member' ? 1 : 0));
    nodeDrawList.push({ nd, isHovered, isSelected, isSearchHit, dimmed, zPrio });
  }
  nodeDrawList.sort((a, b) => a.zPrio - b.zPrio);

  for (const item of nodeDrawList) {
    const { nd, isHovered, isSelected, isSearchHit, dimmed } = item;
    const baseColor = starmapNodeColor(nd, true);
    const alpha = dimmed ? 0.18 : Math.min(1, Math.max(0.48, Number(nd.brightness) || 0.88));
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
      ctx.strokeStyle = isSearchHit ? '#f59e0b' : '#ffffff';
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
    const curMult = Number.isFinite(nd._renderScale) ? nd._renderScale : (isHovered || isSelected ? 1.22 : 1);
    nodeLabelCandidates.push({
      nd,
      isFocused,
      dimmed,
      prio,
      r: (Number(nd.radius) || 6) * curMult,
    });
  }
  nodeLabelCandidates.sort((a, b) => b.prio - a.prio);

  for (const item of nodeLabelCandidates) {
    const { nd, isFocused, dimmed, r } = item;
    ctx.save();
    ctx.font = `${nd.type === 'group' ? '600 12px' : (isFocused ? '600 11.5px' : '500 11px')} -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    const lbl = nd.label.length > 16 ? `${nd.label.slice(0, 15)}…` : nd.label;
    const ty = nd.y + r + 13.5;
    const tw = ctx.measureText(lbl).width;
    const th = nd.type === 'group' ? 12 : 11;
    if (!tryReserveLabelBox(nd.x, ty, tw, th, isFocused || nd.type === 'group')) {
      ctx.restore();
      continue;
    }
    ctx.lineWidth = 3.1;
    ctx.lineJoin = 'round';
    ctx.strokeStyle = 'rgba(4, 7, 20, 0.92)';
    ctx.strokeText(lbl, nd.x, ty);
    ctx.fillStyle = dimmed
      ? 'rgba(148, 163, 184, 0.42)'
      : (isFocused ? '#ffffff' : (nd.type === 'group' ? '#fef3c7' : '#f1f5f9'));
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
    ctx.strokeStyle = 'rgba(4, 7, 20, 0.92)';
    ctx.strokeText(el.label, el.mx, ty);
    ctx.fillStyle = el.kind === 'shared_topic' ? '#e9d5ff' : '#fbcfe8';
    ctx.fillText(el.label, el.mx, ty);
    ctx.restore();
  }

  ctx.restore();
  syncStarmapZoomReadout();
}

function stepMemStarmapVisualSprings(dtSec, nowMs) {
  let active = false;
  const dt = Math.min(0.034, Math.max(0.004, dtSec));

  // 1) 相机弹簧（锚点锁死对数缩放弹簧 vs 空间平滑飞行对焦弹簧）
  if (memStarmapState.camMode === 'zoom') {
    const curLog = Math.log(Math.max(0.2, memStarmapState.scale));
    const tgtLog = Math.log(Math.max(0.2, memStarmapState.targetScale));
    const diff = tgtLog - curLog;
    // 苹果欠阻尼弹性缩放 (stiffness=285, damping=22.5, zeta≈0.67)
    memStarmapState.logScaleVel += (diff * 285 - memStarmapState.logScaleVel * 22.5) * dt;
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
    const k = 225;
    const d = 21;
    memStarmapState.panVelX += (dx * k - memStarmapState.panVelX * d) * dt;
    memStarmapState.panVelY += (dy * k - memStarmapState.panVelY * d) * dt;
    memStarmapState.scaleVel += (ds * 245 - memStarmapState.scaleVel * 21.5) * dt;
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

  // 3) 点击冲击波涟漪与相连星轨光子流光生命周期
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
    drawMemStarmapFrame();
    if (memStarmapState.simStepsLeft > 0 || memStarmapState.dragNode || visualBusy) {
      memStarmapState.rafId = requestAnimationFrame(tick);
    } else {
      memStarmapState.lastTickMs = 0;
    }
  };
  memStarmapState.rafId = requestAnimationFrame(tick);
}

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

function renderMemStarmapInspector(nd) {
  const box = document.getElementById('memStarmapInspector');
  if (!box) return;
  if (!nd || !isStarmapNodeVisible(nd)) {
    box.innerHTML = '<div class="mem-empty-hint">🐾 点击图谱中任意头像或记忆毛球，查看好感羁绊、近期原话，或直接在侧栏置顶 ★5 核心记忆与永久卡。</div>';
    pulseMemStarmapInspector(box);
    return;
  }
  pulseMemStarmapInspector(box);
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
      <div style="display:flex;flex-wrap:wrap;align-items:center;gap:4px"><span class="mem-cat-pill">${esc(nd.category || '事实')}</span> ${clarityBadges} ${isStar5 ? '<span class="mem-kind-pill" style="background:rgba(245,158,11,0.18);color:#d97706">★5 核心</span>' : ''} ${nd.noInject ? '<span class="mem-kind-pill" style="background:rgba(99,102,241,0.18);color:#6366f1">📌 永久卡</span>' : ''} <b>#${nd.factId}</b></div>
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
      memStarmapState.logScaleVel = 0;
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
      memStarmapState.selectedId = hit ? hit.id : '';
      renderMemStarmapInspector(hit);
      if (hit) {
        triggerMemStarmapNodeClickFx(hit, { focusCamera: 'edge', zoomIn: false });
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
      const rect = canvas.getBoundingClientRect();
      const nextW = Math.max(300, Math.round(rect.width || 720));
      const nextH = Math.max(320, Math.round(rect.height || 490));
      const prevW = memStarmapState.width;
      const prevH = memStarmapState.height;
      if (prevW > 0 && prevH > 0 && (nextW !== prevW || nextH !== prevH)) {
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
    }
  });

  if (typeof MutationObserver === 'function') {
    const themeMo = new MutationObserver(() => {
      if (memUiState.topTab === 'starmap') drawMemStarmapFrame();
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

async function loadMemStarmapTab() {
  const canvas = document.getElementById('memStarmapCanvas');
  const metaEl = document.getElementById('memStarmapMetaText');
  if (!canvas) return;
  bindMemStarmapCanvasEvents();
  const seq = ++memStarmapState.reqSeq;
  if (metaEl) metaEl.textContent = '正在展开喵星羁绊图谱…';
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
      gSel.innerHTML = '<option value="">🌐 全部公开猫窝</option>'
        + (pubOpts ? `<optgroup label="🐾 公开群聊猫窝">${pubOpts}</optgroup>` : '')
        + (privOpts ? `<optgroup label="🔒 单好友私聊猫窝（严格物理隔离）">${privOpts}</optgroup>` : '');
      gSel.value = validVals.has(tv) ? tv : '';
    }

    const rect = canvas.getBoundingClientRect();
    const w = Math.max(360, Math.round(rect.width || 720));
    const h = Math.max(340, Math.round(rect.height || 500));
    memStarmapState.width = w;
    memStarmapState.height = h;
    buildMemStarmapBgStars(w, h);

    const rawNodes = Array.isArray(r.nodes) ? r.nodes : [];
    const rawEdges = Array.isArray(r.edges) ? r.edges : [];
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
      nd._renderScale = nd.type === 'group' ? 0.68 : 0.74;
      nd._scaleVel = 2.8 + (idx % 5) * 0.45;
    }
    const st = r.stats || {};
    if (metaEl) {
      const modeLabel = tv.startsWith('scope:private:') ? '🔒 单好友私聊视图 · ' : '';
      metaEl.textContent = `${modeLabel}节点 ${st.totalNodes || memStarmapState.nodes.length}（群友 ${st.members || 0} · 毛球 ${st.facts || 0} · 手账 ${st.wikis || 0}）· 连线 ${st.totalEdges || rawEdges.length}（羁绊 ${st.relationEdges || 0} · 同好 ${st.sharedTopicEdges || 0}）`;
    }
    const selNode = memStarmapState.selectedId ? memStarmapState.nodeById.get(memStarmapState.selectedId) : null;
    renderMemStarmapInspector(selNode || null);
    scheduleMemStarmapSettle(36);
  } catch (err) {
    if (metaEl) metaEl.textContent = '图谱加载失败：' + (err?.message ?? err);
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

let memIdentityLinksCache = { ownerPair: null, links: [], resolvedLinks: [] };

function renderMemIdentityLinksPanel(data = memIdentityLinksCache) {
  const bannerEl = document.getElementById('memIdLinksOwnerBanner');
  const summaryMetaEl = document.getElementById('memIdLinksSummaryMeta');
  const listEl = document.getElementById('memIdLinkList');
  if (!bannerEl || !listEl) return;
  const op = data?.ownerPair || {};
  const links = Array.isArray(data?.links) ? data.links : [];
  const resolvedMap = new Map(
    (Array.isArray(data?.resolvedLinks) ? data.resolvedLinks : [])
      .filter((x) => x && !x.isOwner)
      .map((x) => [x.id, x]),
  );
  if (summaryMetaEl) {
    const activeCnt = links.filter((x) => x.enabled !== false).length;
    summaryMetaEl.textContent = op.dualConfigured
      ? `主人双端已自动互通 · 自定义绑定 ${activeCnt} 组`
      : `自定义绑定 ${activeCnt} 组`;
  }
  if (op.dualConfigured) {
    const resolvedSuffix = op.resolvedOwnerWechatUid && op.resolvedOwnerWechatUid !== op.ownerWechatId
      ? ` -> 会话ID ${op.resolvedOwnerWechatUid}`
      : '';
    bannerEl.textContent = `主人双端已自动绑定互通：QQ ${op.ownerQQ} <-> 微信 ${op.ownerWechatId}${resolvedSuffix}（自动共享好感度、人物档案、长期记忆与私密共享账本）。下方可额外绑定同时使用 QQ 与微信的好友或群友，群聊场景依然严格隔离私聊隐私。`;
  } else {
    bannerEl.textContent = `提示：在「基础设置」配置管理员 QQ 并在「微信桥接」配置主人微信 ID 后，主人双端将自动互通（当前 QQ: ${op.ownerQQ || '未填'} · 微信: ${op.ownerWechatId || '未填'}）。下方可绑定其他双平台好友或群友。`;
  }
  if (!links.length) {
    listEl.innerHTML = '<div class="mem-empty-hint">暂无自定义跨平台好友绑定。填写好友的 QQ 号与微信会话 ID（或微信备注）即可合并其好感度、人物画像与长期记忆。</div>';
    return;
  }
  listEl.innerHTML = links.map((item) => {
    const res = resolvedMap.get(item.id);
    const resolvedUid = res?.wechat || res?.wechatUid || '';
    const wxInfo = resolvedUid && resolvedUid !== item.wechat
      ? `${esc(item.wechat)} (已解析 ${esc(resolvedUid)})`
      : (resolvedUid ? esc(item.wechat) : `${esc(item.wechat)} (待首次微信会话自动解析)`);
    const titleLabel = item.label ? `<b>${esc(item.label)}</b> · ` : '';
    return `<div class="row" data-id-link-row="${esc(item.id)}" style="justify-content:space-between;align-items:center;padding:8px 10px;border-radius:10px;background:var(--surface-2,rgba(128,128,128,0.08));gap:10px;flex-wrap:wrap;font-size:12px">`
      + `<div style="min-width:200px;flex:1">${titleLabel}QQ <code>${esc(item.qq)}</code> &lt;-&gt; 微信 <code>${wxInfo}</code></div>`
      + `<div class="row" style="gap:6px;flex:0 0 auto">`
      + `<button type="button" class="small" data-id-link-edit="${esc(item.id)}">填入编辑</button>`
      + `<button type="button" class="small is-subtle-danger" data-id-link-del="${esc(item.id)}">解除绑定</button>`
      + `</div>`
      + `</div>`;
  }).join('');
}

async function loadMemIdentityLinksPanel() {
  if (!document.getElementById('memIdLinkList')) return;
  try {
    const r = await api('/api/memory-v2/identity-links');
    if (!r?.ok) return;
    memIdentityLinksCache = r;
    renderMemIdentityLinksPanel(r);
  } catch {}
}

document.getElementById('memIdLinkAddBtn')?.addEventListener('click', async () => {
  const qqEl = document.getElementById('memIdLinkQqInput');
  const wxEl = document.getElementById('memIdLinkWxInput');
  const lblEl = document.getElementById('memIdLinkLabelInput');
  const msgEl = document.getElementById('memIdLinkStatusMsg');
  const qq = String(qqEl?.value || '').trim();
  const wechat = String(wxEl?.value || '').trim();
  const label = String(lblEl?.value || '').trim();
  if (!qq || !wechat) {
    if (msgEl) msgEl.textContent = '请同时填写 QQ 号与微信会话 ID / 备注';
    return;
  }
  try {
    const r = await api('/api/memory-v2/identity-links', 'POST', {
      action: 'upsert',
      item: { qq, wechat, label, enabled: true },
    });
    if (!r?.ok) throw new Error(r?.error || '保存失败');
    memIdentityLinksCache = r;
    renderMemIdentityLinksPanel(r);
    if (qqEl) qqEl.value = '';
    if (wxEl) wxEl.value = '';
    if (lblEl) lblEl.value = '';
    if (msgEl) msgEl.textContent = '已保存跨平台绑定并完成好感度双向同步';
    void refreshSqliteMemoryOverview();
  } catch (err) {
    if (msgEl) msgEl.textContent = '保存失败：' + (err?.message ?? err);
  }
});

document.getElementById('memIdLinkList')?.addEventListener('click', async (ev) => {
  const editBtn = ev.target.closest('[data-id-link-edit]');
  if (editBtn) {
    const id = editBtn.getAttribute('data-id-link-edit');
    const found = (memIdentityLinksCache.links || []).find((x) => x.id === id);
    if (found) {
      const qqEl = document.getElementById('memIdLinkQqInput');
      const wxEl = document.getElementById('memIdLinkWxInput');
      const lblEl = document.getElementById('memIdLinkLabelInput');
      if (qqEl) qqEl.value = found.qq || '';
      if (wxEl) wxEl.value = found.wechat || '';
      if (lblEl) lblEl.value = found.label || '';
    }
    return;
  }
  const delBtn = ev.target.closest('[data-id-link-del]');
  if (delBtn) {
    const id = delBtn.getAttribute('data-id-link-del');
    const msgEl = document.getElementById('memIdLinkStatusMsg');
    try {
      const r = await api('/api/memory-v2/identity-links', 'POST', { action: 'delete', id });
      if (!r?.ok) throw new Error(r?.error || '解除失败');
      memIdentityLinksCache = r;
      renderMemIdentityLinksPanel(r);
      if (msgEl) msgEl.textContent = '已解除该跨平台绑定';
      void refreshSqliteMemoryOverview();
    } catch (err) {
      if (msgEl) msgEl.textContent = '解除失败：' + (err?.message ?? err);
    }
  }
});
