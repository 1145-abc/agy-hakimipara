// ── AGY CLI 实时围观与管理员插话（fetch ReadableStream SSE，带 x-console-token）──
const LIVE_MAX_NODES = 200;
const LIVE_EXPAND_THINKING_STORAGE_KEY = 'qqcat_live_expand_thinking';
const LIVE_TRANSLATE_THINKING_STORAGE_KEY = 'qqcat_live_translate_thinking';
const LIVE_VIEW_MODE_STORAGE_KEY = 'qqcat_live_view_mode';
let liveStreamStarted = false;
let liveStreamAbort = null;
let liveReconnectTimer = null;
let liveReconnectDelay = 1500;
let liveLastSeq = 0;
let liveLastEventAt = 0;
let liveStatusInFlight = false;
let liveFilterKey = '';
let liveViewMode = 'simple';
let liveOutcomeFilter = 'all';
let liveScrollRaf = 0;
let liveActivityTicker = null;
let liveWhitelistKeys = [];
const liveSessionsMap = new Map(); // key -> { sessionId, key, conversationId, model, effort, running, queued, currentTool, updatedAt, displayName }
const liveSessionNames = new Map(); // key -> displayName
const liveTurnViews = new Map();   // turnKey -> { el, bodyEl, keyPill, statusPill, modelEl, timeEl, footerEl, activityEl, activityTextEl, activityElapsedEl, startedAt, running, lastBlockType, activeTextEl, activeThinkingEl, activeThinkingDetails, activeThinkingTitleEl, activeThinkingPreviewEl, activeThinkingMetaEl, activeThinkingChars, openTools: [], hasTextDelta: false }

function shouldExpandLiveThinking() {
  const el = document.getElementById('liveExpandThinking');
  return el ? Boolean(el.checked) : true;
}

function shouldTranslateLiveThinking() {
  const el = document.getElementById('liveTranslateThinking');
  return el ? Boolean(el.checked) : true;
}

function stripLiveThinkingIdentifiers(text) {
  return String(text || '')
    .replace(/\bhttps?:\S+/gi, ' ')
    .replace(/\b(?:qq|wechat|bili|douyin|group|private|conv|session)[-_:]\S+/gi, ' ')
    .replace(/\b[A-Za-z0-9]*_[A-Za-z0-9_]+\b/g, ' ')
    .replace(/\b[a-z]+[A-Z][A-Za-z0-9]*\b/g, ' ');
}

function looksLikeEnglishThinking(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  const prose = stripLiveThinkingIdentifiers(s);
  const proseLatinCount = (prose.match(/[A-Za-z]/g) || []).length;
  const cjkCount = (prose.match(/[\u4e00-\u9fff]/g) || []).length;
  if (proseLatinCount < 10) return false;
  const hasEnglishPhrase = /\b[A-Za-z]{2,}(?:'[A-Za-z]+)?\s+[A-Za-z]{1,}(?:'[A-Za-z]+)?\s+[A-Za-z]{2,}\b/.test(prose);
  const hasEnglishReasoningKw = /\b(?:the|and|for|with|that|this|from|user|let's|lets|should|need|will|check|reply|send|message|because|since|about|want|wants|asking|asked|thinking|response)\b/i.test(prose);
  if (hasEnglishPhrase || hasEnglishReasoningKw) return true;
  if (cjkCount >= 8 && cjkCount * 2 >= proseLatinCount) return false;
  return true;
}

const THINKING_TRANSLATE_DEBOUNCE_MS = 1400;
const thinkingTranslateTimers = new WeakMap();
let nextThinkingTranslateSeq = 0;

function updateThinkingTitleBadge(preEl, stateTag = '') {
  const details = preEl?.closest?.('details.live-block-thinking');
  const titleEl = details?.querySelector?.('.live-thinking-title');
  if (!titleEl) return;
  const isStreaming = Boolean(details?.classList?.contains('is-thinking'));
  const base = isStreaming ? '🧠 正在思考中…' : '💭 思考过程';
  titleEl.textContent = stateTag ? `${base} · ${stateTag}` : base;
}

function applyThinkingBlockDisplay(preEl, previewEl) {
  if (!preEl) return;
  const orig = preEl.dataset?.origText ?? preEl.textContent ?? '';
  const zh = preEl.dataset?.zhText ?? '';
  const useZh = shouldTranslateLiveThinking() && Boolean(zh);
  const shown = useZh ? zh : orig;
  preEl.textContent = shown;
  if (previewEl) {
    previewEl.textContent = summarizeLiveThinkingTail(shown);
  }
  updateThinkingTitleBadge(preEl, useZh ? '已中译' : '');
}

function requestThinkingBlockTranslate(preEl, previewEl, { immediate = false, retryCount = 0 } = {}) {
  if (!preEl || !shouldTranslateLiveThinking()) return;
  const orig = String(preEl.dataset?.origText ?? preEl.textContent ?? '');
  if (!looksLikeEnglishThinking(orig)) return;
  if (preEl.dataset?.zhOrigSnapshot === orig && preEl.dataset?.zhText) {
    applyThinkingBlockDisplay(preEl, previewEl);
    return;
  }
  const prevTimer = thinkingTranslateTimers.get(preEl);
  if (prevTimer) {
    clearTimeout(prevTimer);
    thinkingTranslateTimers.delete(preEl);
  }
  const run = async () => {
    thinkingTranslateTimers.delete(preEl);
    if (!shouldTranslateLiveThinking()) return;
    const latestOrig = String(preEl.dataset?.origText ?? preEl.textContent ?? '');
    if (!looksLikeEnglishThinking(latestOrig)) return;
    const seq = ++nextThinkingTranslateSeq;
    preEl.dataset.trSeq = String(seq);
    if (!preEl.dataset?.zhText) updateThinkingTitleBadge(preEl, '翻译中…');
    try {
      const r = await api('/api/live/translate', 'POST', { text: latestOrig });
      if (preEl.dataset.trSeq !== String(seq)) return;
      if (r?.ok && r.translated && r.text) {
        preEl.dataset.zhText = r.text;
        preEl.dataset.zhOrigSnapshot = latestOrig;
        applyThinkingBlockDisplay(preEl, previewEl);
      } else {
        updateThinkingTitleBadge(preEl, preEl.dataset?.zhText ? '已中译' : '');
        if (retryCount < 1) {
          const rt = setTimeout(() => {
            requestThinkingBlockTranslate(preEl, previewEl, { immediate: true, retryCount: retryCount + 1 });
          }, 1500);
          thinkingTranslateTimers.set(preEl, rt);
        }
      }
    } catch {
      if (preEl.dataset.trSeq === String(seq)) {
        updateThinkingTitleBadge(preEl, preEl.dataset?.zhText ? '已中译' : '');
        if (retryCount < 1) {
          const rt = setTimeout(() => {
            requestThinkingBlockTranslate(preEl, previewEl, { immediate: true, retryCount: retryCount + 1 });
          }, 1500);
          thinkingTranslateTimers.set(preEl, rt);
        }
      }
    }
  };
  if (immediate || (!preEl.dataset?.zhText && !preEl.dataset?.trSeq && orig.length >= 48)) {
    void run();
    return;
  }
  const timer = setTimeout(() => { void run(); }, THINKING_TRANSLATE_DEBOUNCE_MS);
  thinkingTranslateTimers.set(preEl, timer);
}

function summarizeLiveThinkingTail(text) {
  const raw = String(text || '').trim();
  if (!raw) return '';
  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const last = lines.length ? lines[lines.length - 1] : raw;
  return last.length > 48 ? last.slice(0, 48) + '…' : last;
}

function normalizeLiveToolName(raw) {
  const s = String(raw || '')
    .trim()
    .replace(/^mcp_(?:[a-z0-9-]+_)?/, '')
    .replace(/^(?:qq-cat-runtime|agy-hakimipara_onebot|onebot)_/i, '')
    .replace(/^[^:]+:/, '')
    .toLowerCase();
  const tail = /(?:^|[_:])((?:qq|bili|douyin|web|desktop)_[a-z0-9_]+)$/i.exec(s);
  return tail ? tail[1].toLowerCase() : s;
}

const LIVE_TOOL_LABELS = Object.freeze({
  qq_get_recent_messages: '📖 读取群聊记录',
  qq_get_unread_messages: '📬 读取未读消息',
  qq_get_prompt: '🪪 加载角色与设定',
  qq_get_message_images: '🖼️ 查看图片',
  qq_get_message_video: '🎬 查看视频',
  qq_get_message_audio: '🎧 听取语音',
  qq_get_forward_msg: '📑 展开合并转发',
  qq_search_history: '🔎 检索历史消息',
  qq_get_history_context: '🕒 回溯上下文',
  qq_send_burst: '💬 发送回复',
  qq_send_message: '💬 发送消息',
  qq_send_group_message: '💬 发送群消息',
  qq_send_private_message: '💬 发送私聊消息',
  qq_reply: '💬 引用回复',
  qq_speak: '🔊 发送语音',
  qq_send_sticker: '🖼️ 发送表情包',
  qq_send_self_image: '📸 发送自拍图',
  qq_send_generated_image: '🎨 发送生成图',
  qq_send_web_image: '🖼️ 发送网络图',
  qq_codex_generate_image: '🎨 绘制图片',
  qq_list_stickers: '🗂️ 查看可用表情',
  qq_collect_sticker: '⭐ 收藏群友表情',
  qq_send_poke: '👉 拍一拍',
  qq_react_emoji: '✨ 回应表情',
  qq_mark_read: '✅ 标记已读',
  qq_set_wake_config: '🌙 调整潜水状态',
  qq_wait_for_messages: '👂 沉睡前观察',
  qq_social_state: '📊 查看会话状态',
  qq_memory_append: '📝 写入记忆',
  qq_memory_query: '🧠 回忆检索',
  qq_shared_memory_list: '🔗 读取共享记忆',
  qq_shared_memory_add: '🔗 写入共享记忆',
  qq_slang_query: '🗣️ 查询群黑话',
  qq_slang_submit: '📚 提交新黑话',
  qq_roll_dice: '🎲 跑团掷骰',
  qq_trpg_sheet: '📜 读写跑团卡',
  qq_schedule_view: '🗓️ 查看今日日程',
  qq_schedule_adjust: '🗓️ 调整今日安排',
  qq_reminder_add: '⏰ 添加提醒',
  qq_reminder_list: '⏰ 查看提醒',
  qq_reminder_remove: '⏰ 移除提醒',
  web_search: '🌐 联网求真搜索',
  web_fetch: '🌐 读取网页内容',
  bili_send_dm: '📺 发送B站私信',
  bili_reply_comment: '📺 回复B站评论',
  douyin_comment_video: '🎵 评论抖音视频',
  douyin_reply_dm: '🎵 回复抖音私信',
  invoke_subagent: '🤖 调度子代理',
});

function isImageSubagentCall(toolName, rawArgs) {
  const norm = normalizeLiveToolName(toolName);
  if (norm !== 'invoke_subagent') return false;
  let args = rawArgs;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { args = {}; }
  }
  const tn = String(args?.TypeName || args?.typeName || args?.type_name || '').trim().toLowerCase();
  return tn === 'image-generator';
}

function translateLiveToolName(raw, rawArgs = null) {
  if (isImageSubagentCall(raw, rawArgs)) return '🎨 派发画图子代理';
  const norm = normalizeLiveToolName(raw);
  return LIVE_TOOL_LABELS[norm] || String(raw || 'tool');
}

const LIVE_TRIGGER_TAG_LABELS = Object.freeze({
  '管理员插话': '管理员插话',
  '后台提醒': '后台提醒',
  '定时提醒': '闹钟提醒',
  '外部通道': '外部通道',
  bili: 'B站消息',
  atmention: '被 @',
  namemention: '叫名字',
  keyword: '关键词',
  poke: '拍一拍',
  private: '私聊',
  probability: '随机接话',
  anymessage: '消息触发',
  message: '消息触发',
  proactive: '主动冒泡',
  fact_check: '基米求真',
  group_increase: '新人入群',
  alarm: '闹钟提醒',
  ncm: '网易云联动',
  replycheck: '回复检查',
  timeout: '潜水到期',
  bootstrap: '首次引导',
});

function stripLegacyLivePromptBoilerplate(text) {
  let s = String(text || '').trim();
  if (!s) return '';
  const adminMatch = /【管理员控制台指令】\s*\n([\s\S]*?)(?:\n\n（以上为管理员|$)/.exec(s);
  if (adminMatch && adminMatch[1]?.trim()) {
    return `[管理员插话] ${adminMatch[1].trim().replace(/\s*\n+\s*/g, ' ')}`;
  }
  const notifyMatch = /【后台控制端提醒】[^\n]*\n([\s\S]*?)(?:\n\n这是后台给你的引导|$)/.exec(s);
  if (notifyMatch && notifyMatch[1]?.trim()) {
    return `[后台提醒] ${notifyMatch[1].trim().replace(/\s*\n+\s*/g, ' ')}`;
  }
  const v1Current = /【当前消息】([^\n]+)/.exec(s);
  if (v1Current && v1Current[1]?.trim()) {
    return `[message] ${v1Current[1].trim()}`;
  }
  // 若旧历史记录里包含【此刻状态】最近一条来自 xxx：yyy，优先提取该句真实消息，彻底告别截取角色卡前缀
  const statusLastMsg = /【此刻状态】[^\n]*?最近一条来自\s+([^\n；]+?)(?:（[^）]*前）)?：([^\n；]+)/.exec(s);
  if (statusLastMsg && statusLastMsg[2]?.trim()) {
    return `${statusLastMsg[1].trim()}：${statusLastMsg[2].trim()}`;
  }
  s = s
    .replace(/^【(?:群聊黑话参考|群黑话词典|黑话词典)[^】]*】[\s\S]*?(?:\n\n|$)/, '')
    .replace(/^【当前时间】[^\n]*\n*/, '')
    .replace(/^【当前角色】[^\n]*\n(?:【角色卡\s*——[\s\S]*?(?:【角色卡结束】\s*|$))?/, '')
    .replace(/^【当前角色设定】\s*\n[\s\S]*?(?:\n\n(?=【)|$)/, '')
    .replace(/^（继续保持角色「[^」]*」[^）]*）\s*/, '')
    .replace(/^(?:【跨端共享记忆[^】]*】[\s\S]*?\n\n)+/, '')
    .replace(/^(?:【你的身份】[^\n]*\n+)+/, '')
    .replace(/^(?:【会话身份与令牌】[^\n]*\n+)+/, '')
    .replace(/^(?:【目标会话】[^\n]*\n+(?:（会话身份令牌[^\n]*）\n+)?)+/, '')
    .replace(/^(?:【会话令牌】[^\n]*\n+)+/, '')
    .replace(/^(?:【前情对话接力[^】]*】[\s\S]*?\n\n)+/, '')
    .trim();
  return s;
}

function formatLivePromptPreview(raw) {
  let s = String(raw || '').trim();
  if (!s) return { badge: '', text: '' };
  s = s.replace(/^\[reserved2\]\s*/i, '');
  s = stripLegacyLivePromptBoilerplate(s) || String(raw || '').trim();

  let badge = '';
  const tagMatch = /^\[([A-Za-z_]+|管理员插话|后台提醒|定时提醒|外部通道)\]\s*/.exec(s);
  if (tagMatch) {
    const key = tagMatch[1];
    const mapped = LIVE_TRIGGER_TAG_LABELS[key] || LIVE_TRIGGER_TAG_LABELS[key.toLowerCase()];
    if (mapped) {
      badge = mapped;
      s = s.slice(tagMatch[0].length).trim();
    }
  }

  if (!badge) {
    if (/^管理员插话/.test(s) || s.includes('[管理员插话')) {
      badge = '管理员插话';
      s = s.replace(/^管理员插话[：:]\s*/, '');
    } else if (/^(?:atMention|被\s*@|直接\s*@)/i.test(s) || /@提及/.test(s)) {
      badge = '被 @';
    } else if (/^(?:fact_check|基米求真)/i.test(s) || s.includes('【唤醒 · 基米求真')) {
      badge = '基米求真';
    } else if (/^(?:proactive|主动冒泡)/i.test(s) || s.includes('【主动机会】')) {
      badge = '主动冒泡';
    } else if (/^(?:probability|随机)/i.test(s)) {
      badge = '随机接话';
    } else if (/^(?:private|私聊[：:])/i.test(s)) {
      badge = '私聊';
    } else if (/^\[?拍一拍\]?/.test(s) || /^poke\b/i.test(s)) {
      badge = '拍一拍';
    } else if (/^\[?新人入群\]?/.test(s)) {
      badge = '新人入群';
    } else if (/^(?:bootstrap|首次)/i.test(s) || s.includes('【引导唤醒】')) {
      badge = '首次引导';
    } else {
      badge = '消息触发';
    }
  }
  s = s.replace(/^(?:触发[：:]\s*)+/, '').trim();
  return { badge, text: s };
}

function shouldHideLiveNode(el) {
  if (!el || el.id === 'liveEmptyState') return false;
  const k = el.dataset.sessionKey || '';
  if (liveFilterKey && k !== '*' && k !== liveFilterKey) return true;
  if (liveOutcomeFilter && liveOutcomeFilter !== 'all') {
    if (k === '*') return true;
    const outcome = el.dataset.outcome || 'running';
    if (outcome !== liveOutcomeFilter) return true;
  }
  return false;
}

var __liveOutcomeCountsRaf = 0;
function flushLiveOutcomeCounts() {
  __liveOutcomeCountsRaf = 0;
  const statsEl = document.getElementById('liveOutcomeStats');
  const box = document.getElementById('liveTimeline');
  if (!box) return;
  let spoke = 0;
  let silent = 0;
  let err = 0;
  for (const child of box.children) {
    if (!child.classList?.contains('live-turn')) continue;
    const k = child.dataset.sessionKey || '';
    if (liveFilterKey && k !== liveFilterKey) continue;
    const outcome = child.dataset.outcome || 'running';
    if (outcome === 'spoke') spoke += 1;
    else if (outcome === 'silent') silent += 1;
    else if (outcome === 'error') err += 1;
  }
  if (statsEl) {
    statsEl.textContent = `发言 ${spoke} · 潜水 ${silent}${err ? ` · 异常 ${err}` : ''}`;
  }
}

function updateLiveOutcomeCounts() {
  if (typeof requestAnimationFrame !== 'function') {
    flushLiveOutcomeCounts();
    return;
  }
  if (__liveOutcomeCountsRaf) return;
  __liveOutcomeCountsRaf = requestAnimationFrame(flushLiveOutcomeCounts);
}

function updateLiveToolsSummary(view) {
  const el = view?.toolsSummaryEl;
  if (!el) return;
  const list = Array.isArray(view.toolsList) ? view.toolsList : [];
  if (!list.length) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  const expanded = Boolean(view.el?.classList.contains('is-tools-expanded'));
  const labels = [...new Set(list.map((t) => String(t.label || '').replace(/^[^\u4e00-\u9fa5A-Za-z0-9]+/, '').trim()).filter(Boolean))];
  const preview = labels.slice(0, 4).join(' · ') + (labels.length > 4 ? ' …' : '');
  const failCount = list.filter((t) => t.isError).length;
  const sfWrench = '<svg class="lg-sf-ico" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76Z"/></svg>';
  el.innerHTML = `${sfWrench}<span>内部动作 ${list.length} 步（${esc(preview || '工具调用')}）${failCount ? ` · 失败 ${failCount}` : ''} · ${expanded ? '点击收起' : '点击展开详情'}</span>`;
}

function extractLiveSpokenEntries(toolName, rawArgs) {
  const name = normalizeLiveToolName(toolName);
  let args = rawArgs;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { args = {}; }
  }
  if (!args || typeof args !== 'object') args = {};
  if (
    name === 'qq_send_burst'
    || name === 'qq_send_message'
    || name === 'qq_send_group_message'
    || name === 'qq_send_private_message'
    || name === 'qq_reply'
    || name === 'bili_send_dm'
    || name === 'bili_reply_comment'
    || name === 'douyin_comment_video'
    || name === 'douyin_reply_dm'
  ) {
    const out = [];
    let msgList = args.messages;
    if (typeof msgList === 'string') {
      const trimmed = msgList.trim();
      if (trimmed.startsWith('[')) {
        try { msgList = JSON.parse(trimmed); } catch {}
      }
      if (typeof msgList === 'string' && trimmed) {
        out.push(trimmed);
      }
    }
    if (Array.isArray(msgList)) {
      for (const item of msgList) {
        if (typeof item === 'string') {
          const t = item.trim();
          if (t) out.push(t);
        } else if (item && typeof item === 'object') {
          const t = String(item.text || item.message || item.content || '').trim();
          if (t) out.push(t);
        }
      }
    }
    if (!out.length) {
      const single = String(args.text || args.message || args.content || args.reply || '').trim();
      if (single) out.push(single);
    }
    const stickerTag = String(args.stickerId || '').trim();
    if (stickerTag) {
      out.push(`🖼️ 附带表情：${stickerTag}`);
    }
    return out.length ? out : ['（发送文字回复）'];
  }
  if (name === 'qq_speak') {
    const text = String(args.text || '').trim();
    return [text ? `🔊 语音：${text}` : '🔊 发送语音条'];
  }
  if (name === 'qq_send_sticker') {
    const tag = String(args.stickerId || args.id || args.keyword || args.name || args.emotion || '').trim();
    return [`🖼️ 发送表情：${tag || '表情包'}`];
  }
  if (
    name === 'qq_send_self_image'
    || name === 'qq_send_generated_image'
    || name === 'qq_send_web_image'
    || name === 'qq_codex_generate_image'
  ) {
    const desc = String(args.caption || args.text || args.prompt || args.query || args.scene || '').trim();
    return [desc ? `🎨 发送图片：${desc}` : '🎨 发送图片'];
  }
  if (name === 'qq_send_poke') {
    return ['👉 戳了戳对方'];
  }
  if (name === 'qq_react_emoji') {
    return ['✨ 贴了表情回应'];
  }
  return [];
}

function extractLiveSpokenEntry(toolName, rawArgs) {
  const entries = extractLiveSpokenEntries(toolName, rawArgs);
  return entries.length ? entries.join('\n') : null;
}

function renderLiveDecisionBox(view, { final = false, aborted = false } = {}) {
  const box = view?.decisionEl;
  if (!box) return;
  const entries = Array.isArray(view.spokenEntries)
    ? view.spokenEntries.filter((x) => x && !x.failed && x.text)
    : [];
  box.replaceChildren();
  if (entries.length > 0) {
    view.el.dataset.outcome = 'spoke';
    view.el.classList.add('has-decision');
    box.hidden = false;
    box.className = 'live-decision-box is-spoke';
    const head = document.createElement('div');
    head.className = 'live-decision-head';
    const title = document.createElement('span');
    title.className = 'live-decision-title';
    title.textContent = '💬 思考结果 · 决定说话';
    const meta = document.createElement('span');
    meta.className = 'live-decision-meta';
    meta.textContent = final ? `共 ${entries.length} 条` : `已发出 ${entries.length} 条`;
    head.append(title, meta);
    const body = document.createElement('div');
    body.className = 'live-decision-body';
    for (const item of entries) {
      const row = document.createElement('div');
      row.className = 'live-decision-item';
      row.textContent = item.text;
      body.appendChild(row);
    }
    box.append(head, body);
    view.el.hidden = shouldHideLiveNode(view.el);
    updateLiveOutcomeCounts();
    updateLiveEmptyVisibility();
    return;
  }
  if (!final) {
    view.el.dataset.outcome = 'running';
    view.el.classList.remove('has-decision');
    box.hidden = false;
    box.className = 'live-decision-box is-pending';
    const head = document.createElement('div');
    head.className = 'live-decision-head';
    const title = document.createElement('span');
    title.className = 'live-decision-title';
    title.textContent = view.imageSubagentCalled ? '🎨 思考结果 · 正在画图中…' : '⏳ 思考结果 · 正在思考决定…';
    head.appendChild(title);
    const body = document.createElement('div');
    body.className = 'live-decision-body';
    body.textContent = view.imageSubagentCalled ? '已派发画图子代理，正在等待成图后发送…' : '正在决定是否说话…';
    box.append(head, body);
    view.el.hidden = shouldHideLiveNode(view.el);
    return;
  }
  view.el.dataset.outcome = aborted ? 'error' : 'silent';
  view.el.classList.add('has-decision');
  box.hidden = false;
  box.className = aborted ? 'live-decision-box is-aborted' : 'live-decision-box is-silent';
  const head = document.createElement('div');
  head.className = 'live-decision-head';
  const title = document.createElement('span');
  title.className = 'live-decision-title';
  title.textContent = aborted
    ? '⏹ 思考结果 · 未发言'
    : (view.imageSubagentCalled ? '🎨 思考结果 · 已画图但未发送图片' : '🤫 思考结果 · 决定不说话');
  head.appendChild(title);
  const body = document.createElement('div');
  body.className = 'live-decision-body';
  body.textContent = aborted
    ? '本轮中止或出错，未对外发言。'
    : (view.imageSubagentCalled ? '本轮调用了异步画图子代理，但结束前未调用发图工具。' : '本轮决定不说话（潜水观望）。');
  box.append(head, body);
  view.el.hidden = shouldHideLiveNode(view.el);
  updateLiveOutcomeCounts();
  updateLiveEmptyVisibility();
}

function updateLiveTurnActivityBar(view, text, { show = true } = {}) {
  if (!view || !view.activityEl) return;
  if (!show) {
    view.activityEl.hidden = true;
    return;
  }
  if (typeof text === 'string' && text) {
    view.activityTextEl.textContent = text;
  }
  const baseTs = Number(view.startedAt) || Date.now();
  const elapsedSec = Math.max(0, (Date.now() - baseTs) / 1000);
  view.activityElapsedEl.textContent = `${elapsedSec.toFixed(1)}s`;
  view.activityEl.hidden = false;
}

function stopLiveActivityTickerIfIdle() {
  if (!liveActivityTicker) return;
  for (const view of liveTurnViews.values()) {
    if (view.running) return;
  }
  clearInterval(liveActivityTicker);
  liveActivityTicker = null;
}

function ensureLiveActivityTicker() {
  if (liveActivityTicker) return;
  liveActivityTicker = setInterval(() => {
    if (document.hidden) return;
    let anyRunning = false;
    const now = Date.now();
    for (const view of liveTurnViews.values()) {
      if (!view.running || !view.activityEl || view.activityEl.hidden) continue;
      anyRunning = true;
      const baseTs = Number(view.startedAt) || now;
      view.activityElapsedEl.textContent = `${Math.max(0, (now - baseTs) / 1000).toFixed(1)}s`;
    }
    if (!anyRunning) {
      clearInterval(liveActivityTicker);
      liveActivityTicker = null;
    }
  }, 500);
}

function finalizeActiveThinkingBlock(view) {
  if (!view) return;
  const activeEl = view.activeThinkingEl;
  const previewEl = view.activeThinkingPreviewEl;
  if (view.activeThinkingDetails) view.activeThinkingDetails.classList.remove('is-thinking');
  if (view.activeThinkingTitleEl) {
    const hasZh = shouldTranslateLiveThinking() && Boolean(activeEl?.dataset?.zhText);
    view.activeThinkingTitleEl.textContent = hasZh ? '💭 思考过程 · 已中译' : '💭 思考过程';
  }
  if (activeEl) {
    activeEl.classList.remove('live-streaming');
    requestThinkingBlockTranslate(activeEl, previewEl, { immediate: true });
  }
}

function isOrphanIdleAgySession(s) {
  if (!s) return false;
  const k = typeof s === 'string' ? s : String(s.key || s.sessionId || '');
  if (!k.startsWith('agy-session-')) return false;
  if (typeof s === 'string') return true;
  return !s.running && !(Number(s.queued) > 0);
}

function getLiveSessionDisplayName(key) {
  const k = String(key || '').trim();
  if (!k) return '';
  if (k === 'slang:learner') return '📚 黑话学习';
  return String(liveSessionNames.get(k) || liveSessionsMap.get(k)?.displayName || '').trim();
}

function formatLiveSessionOption(key) {
  const dn = getLiveSessionDisplayName(key);
  return dn ? `${dn} (${key})` : key;
}

function formatLiveTurnKeyPillText(key) {
  const dn = getLiveSessionDisplayName(key);
  return dn ? `${dn} · ${key}` : key;
}

function applyLiveSessionNames(mapObj) {
  if (!mapObj || typeof mapObj !== 'object') return;
  let changed = false;
  for (const [k, rawVal] of Object.entries(mapObj)) {
    const key = String(k || '').trim();
    const dn = String(rawVal || '').trim();
    if (!key || !dn) continue;
    if (liveSessionNames.get(key) !== dn) {
      liveSessionNames.set(key, dn);
      const existing = liveSessionsMap.get(key);
      if (existing) existing.displayName = dn;
      changed = true;
    }
  }
  if (!changed) return;
  for (const view of liveTurnViews.values()) {
    const sk = String(view?.el?.dataset?.sessionKey || '').trim();
    if (sk && view?.keyPill) {
      view.keyPill.textContent = formatLiveTurnKeyPillText(sk);
      view.keyPill.title = sk;
    }
  }
  syncLiveSessionSelects();
  renderLiveSessionChips();
  if (typeof rerenderUsageSessionNames === 'function') rerenderUsageSessionNames();
}

function setLiveConnState(state, text) {
  const badge = document.getElementById('liveConnBadge');
  if (!badge) return;
  badge.className = 'live-conn-badge' + (state ? ' ' + state : '');
  badge.textContent = text;
}

function liveFormatClock(ts) {
  const d = ts ? new Date(ts) : new Date();
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('zh-CN', { hour12: false });
}

function liveFormatJson(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value === 'string') {
    try { return JSON.stringify(JSON.parse(value), null, 2); } catch { return value; }
  }
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

function liveSummarizeArgs(toolName, args) {
  if (args === undefined || args === null || args === '') return '';
  try {
    const s = typeof summarizeToolArgs === 'function' ? summarizeToolArgs(toolName, args) : '';
    if (s) return s.length > 90 ? s.slice(0, 90) + '…' : s;
  } catch {}
  const raw = typeof args === 'string' ? args : (() => { try { return JSON.stringify(args); } catch { return String(args); } })();
  return raw.length > 90 ? raw.slice(0, 90) + '…' : raw;
}

function scheduleLiveAutoScroll() {
  const auto = document.getElementById('liveAutoScroll');
  const box = document.getElementById('liveTimeline');
  if (!auto || !auto.checked || !box || liveScrollRaf) return;
  liveScrollRaf = requestAnimationFrame(() => {
    liveScrollRaf = 0;
    if (auto.checked) box.scrollTop = box.scrollHeight;
  });
}

function updateLiveEmptyVisibility() {
  const box = document.getElementById('liveTimeline');
  const empty = document.getElementById('liveEmptyState');
  if (!box || !empty) return;
  let visibleCount = 0;
  for (const child of box.children) {
    if (child === empty) continue;
    if (!child.hidden) visibleCount += 1;
  }
  empty.hidden = visibleCount > 0;
}

function applyLiveFilter() {
  const box = document.getElementById('liveTimeline');
  if (box) {
    for (const child of box.children) {
      if (child.id === 'liveEmptyState') continue;
      child.hidden = shouldHideLiveNode(child);
    }
  }
  updateLiveOutcomeCounts();
  updateLiveEmptyVisibility();
  renderLiveSessionChips();
  scheduleLiveAutoScroll();
}

function pruneLiveTimelineIfNeeded() {
  const box = document.getElementById('liveTimeline');
  if (!box) return;
  const items = [...box.children].filter((el) => el.id !== 'liveEmptyState');
  while (items.length > LIVE_MAX_NODES) {
    const oldest = items.shift();
    if (oldest?.dataset?.turnKey) liveTurnViews.delete(oldest.dataset.turnKey);
    oldest?.remove();
  }
}

function syncLiveInjectWhitelist(groups, privates) {
  const list = [];
  for (const g of (Array.isArray(groups) ? groups : [])) list.push('group:' + g);
  for (const p of (Array.isArray(privates) ? privates : [])) list.push('private:' + p);
  liveWhitelistKeys = list;
  syncLiveSessionSelects();
}

function syncLiveSessionSelects() {
  const filterSel = document.getElementById('liveSessionFilter');
  const injectSel = document.getElementById('liveInjectSelect');
  const sessionKeys = [...liveSessionsMap.entries()]
    .filter(([k, s]) => Boolean(k) && !isOrphanIdleAgySession(s))
    .map(([k]) => k)
    .sort();
  if (filterSel) {
    const sig = sessionKeys.map((k) => `${k}=${getLiveSessionDisplayName(k)}`).join('\u0000');
    if (filterSel.dataset.sig !== sig) {
      filterSel.dataset.sig = sig;
      const prev = liveFilterKey;
      filterSel.replaceChildren();
      const allOpt = document.createElement('option');
      allOpt.value = '';
      allOpt.textContent = '全部会话';
      filterSel.appendChild(allOpt);
      for (const key of sessionKeys) {
        const opt = document.createElement('option');
        opt.value = key;
        opt.textContent = formatLiveSessionOption(key);
        filterSel.appendChild(opt);
      }
      if (prev && !sessionKeys.includes(prev)) {
        const extra = document.createElement('option');
        extra.value = prev;
        extra.textContent = formatLiveSessionOption(prev);
        filterSel.appendChild(extra);
      }
      if (document.activeElement !== filterSel) filterSel.value = prev;
    }
  }
  if (injectSel) {
    const combined = [...new Set([...sessionKeys, ...liveWhitelistKeys])];
    const sig2 = combined.map((k) => `${k}=${getLiveSessionDisplayName(k)}:${liveSessionsMap.has(k) ? 1 : 0}`).join('\u0000');
    if (injectSel.dataset.sig !== sig2) {
      injectSel.dataset.sig = sig2;
      const prev = injectSel.value;
      injectSel.replaceChildren();
      const ph = document.createElement('option');
      ph.value = '';
      ph.textContent = '选择目标会话…';
      injectSel.appendChild(ph);
      for (const key of combined) {
        const opt = document.createElement('option');
        opt.value = key;
        const active = liveSessionsMap.has(key);
        const label = formatLiveSessionOption(key);
        opt.textContent = active ? `${label}（活跃）` : label;
        injectSel.appendChild(opt);
      }
      const customOpt = document.createElement('option');
      customOpt.value = '__custom__';
      customOpt.textContent = '手动输入会话 key…';
      injectSel.appendChild(customOpt);
      if (prev === '__custom__' || (prev && combined.includes(prev))) {
        if (document.activeElement !== injectSel) injectSel.value = prev;
      } else if (!prev && combined.length && document.activeElement !== injectSel) {
        injectSel.value = liveFilterKey && combined.includes(liveFilterKey) ? liveFilterKey : combined[0];
      }
    }
    const keyInput = document.getElementById('liveInjectKey');
    if (keyInput) {
      if (!keyInput.value.trim() && document.activeElement !== keyInput && combined.length) {
        keyInput.value = liveFilterKey || combined[0];
      }
      keyInput.hidden = Boolean(injectSel && injectSel.value !== '__custom__' && combined.length > 0);
    }
  }
}

function renderLiveSessionChips() {
  const bar = document.getElementById('liveSessionChips');
  if (!bar) return;
  const sessions = [...liveSessionsMap.values()]
    .filter((s) => !isOrphanIdleAgySession(s))
    .sort((a, b) => (Number(b.running) - Number(a.running)) || ((b.updatedAt || 0) - (a.updatedAt || 0)));
  bar.replaceChildren();
  if (!sessions.length) {
    const hint = document.createElement('span');
    hint.className = 'meta';
    hint.textContent = '暂无活跃会话，等待 QQ 消息或下方管理员插话…';
    bar.appendChild(hint);
    return;
  }
  const allBtn = document.createElement('button');
  allBtn.type = 'button';
  allBtn.className = 'live-session-chip' + (liveFilterKey === '' ? ' active' : '');
  allBtn.textContent = `全部 (${sessions.length})`;
  allBtn.addEventListener('click', () => {
    liveFilterKey = '';
    const sel = document.getElementById('liveSessionFilter');
    if (sel) sel.value = '';
    applyLiveFilter();
    if (typeof window.staggerRevealCards === 'function') {
      window.staggerRevealCards(
        Array.from(document.querySelectorAll('#liveTimeline .live-turn:not([hidden])')).slice(-10),
        { baseDelay: 0, stepMs: 28, maxDelay: 240, sortVisual: false }
      );
    }
  });
  bar.appendChild(allBtn);
  for (const s of sessions) {
    const key = String(s.key || s.sessionId || '');
    if (!key) continue;
    if (isOrphanIdleAgySession(s)) {
      liveSessionsMap.delete(key);
      continue;
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'live-session-chip' + (s.running ? ' running' : '') + (liveFilterKey === key ? ' active' : '');
    const displayName = getLiveSessionDisplayName(key);
    const statusText = (s.running && s.currentTool)
      ? `${translateLiveToolName(s.currentTool)}`
      : (s.running ? '思考中' : (Number(s.queued) > 0 ? `排队 ${s.queued}` : '空闲'));
    const modelText = s.model || currentLiveModel || '';
    const titleParts = [displayName || key];
    if (displayName) titleParts.push(key);
    titleParts.push(statusText);
    if (modelText) titleParts.push(modelText);
    btn.title = titleParts.join(' · ');

    const dot = document.createElement('span');
    dot.className = 'live-chip-dot';
    const keyEl = document.createElement('strong');
    keyEl.textContent = displayName || key;
    btn.append(dot, keyEl);
    if (s.running) {
      const stateEl = document.createElement('span');
      stateEl.className = 'live-chip-state';
      stateEl.textContent = s.currentTool ? s.currentTool : '思考中';
      btn.appendChild(stateEl);
    }
    btn.addEventListener('click', () => {
      liveFilterKey = liveFilterKey === key ? '' : key;
      const sel = document.getElementById('liveSessionFilter');
      if (sel) sel.value = liveFilterKey;
      if (liveFilterKey) {
        const injectKey = document.getElementById('liveInjectKey');
        if (injectKey) injectKey.value = liveFilterKey;
      }
      applyLiveFilter();
      if (typeof window.staggerRevealCards === 'function') {
        window.staggerRevealCards(
          Array.from(document.querySelectorAll('#liveTimeline .live-turn:not([hidden])')).slice(-10),
          { baseDelay: 0, stepMs: 28, maxDelay: 240, sortVisual: false }
        );
      }
    });
    bar.appendChild(btn);
  }
}

function applyLiveStatusSnapshot(status) {
  if (!status || typeof status !== 'object') return;
  if (status.backend) currentBackend = String(status.backend);
  if (status.defaultModel || status.defaultEffort) {
    updateLiveModelChip(status.defaultModel || currentLiveModel, status.defaultEffort !== undefined ? status.defaultEffort : currentLiveEffort);
  }
  const sessions = Array.isArray(status.sessions) ? status.sessions : [];
  const activeSessionKeys = new Set();
  let runningCount = 0;
  for (const s of sessions) {
    const key = String(s.key || s.sessionId || '');
    if (!key) continue;
    if (isOrphanIdleAgySession(s)) {
      liveSessionsMap.delete(key);
      continue;
    }
    activeSessionKeys.add(key);
    if (s.running) runningCount += 1;
    const dn = String(s.displayName || '').trim();
    if (dn) liveSessionNames.set(key, dn);
    liveSessionsMap.set(key, {
      sessionId: s.sessionId || '',
      key,
      conversationId: s.conversationId || '',
      model: s.model || status.defaultModel || '',
      effort: s.effort || status.defaultEffort || '',
      running: Boolean(s.running),
      queued: Number(s.queued) || 0,
      currentTool: s.currentTool || '',
      updatedAt: Number(s.updatedAt) || Date.now(),
      displayName: dn || getLiveSessionDisplayName(key),
    });
  }
  for (const existingKey of [...liveSessionsMap.keys()]) {
    if (!activeSessionKeys.has(existingKey)) liveSessionsMap.delete(existingKey);
  }
  const activeTurns = Number.isFinite(Number(status.activeTurns)) ? Number(status.activeTurns) : runningCount;
  updateLiveActiveBadge(activeTurns);
  syncLiveSessionSelects();
  renderLiveSessionChips();
}

function clearLiveStreamingMarkers(view) {
  if (!view) return;
  if (view.activeTextEl) view.activeTextEl.classList.remove('live-streaming');
  finalizeActiveThinkingBlock(view);
}

function getOrCreateLiveTurn(ev) {
  const sessionKey = String(ev.key || ev.sessionId || 'unknown');
  const turnKey = ev.turnId ? String(ev.turnId) : `${sessionKey}:turn`;
  let view = liveTurnViews.get(turnKey);
  if (view) return view;

  const box = document.getElementById('liveTimeline');
  const card = document.createElement('article');
  card.className = 'live-turn is-running';
  card.dataset.sessionKey = sessionKey;
  card.dataset.turnKey = turnKey;
  card.dataset.outcome = 'running';
  card.hidden = shouldHideLiveNode(card);

  const head = document.createElement('div');
  head.className = 'live-turn-head';

  const keyPill = document.createElement('span');
  keyPill.className = 'pill live-turn-session ' + ((sessionKey.startsWith('private:') || sessionKey.startsWith('bili-')) ? 'b' : 'g');
  keyPill.textContent = formatLiveTurnKeyPillText(sessionKey);
  keyPill.title = sessionKey;

  const statusPill = document.createElement('span');
  statusPill.className = 'pill b';
  statusPill.textContent = '思考中';

  const modelEl = document.createElement('code');
  modelEl.className = 'live-turn-tech';
  modelEl.textContent = formatModelBadge(ev.model || currentLiveModel, ev.effort || currentLiveEffort);

  const convEl = document.createElement('span');
  convEl.className = 'meta live-turn-tech';
  convEl.style.margin = '0';
  if (ev.conversationId) convEl.textContent = 'conv:' + String(ev.conversationId).slice(0, 8);

  const timeEl = document.createElement('span');
  timeEl.className = 'live-turn-time';
  timeEl.textContent = liveFormatClock(ev.ts);

  head.append(keyPill, statusPill, modelEl, convEl, timeEl);

  const promptEl = document.createElement('div');
  promptEl.className = 'live-prompt-preview';
  promptEl.hidden = true;

  const bodyEl = document.createElement('div');
  bodyEl.className = 'live-turn-body';

  const activityEl = document.createElement('div');
  activityEl.className = 'live-activity-bar';
  activityEl.hidden = true;
  const activityDot = document.createElement('span');
  activityDot.className = 'live-activity-dot';
  const activityTextEl = document.createElement('span');
  activityTextEl.className = 'live-activity-text';
  activityTextEl.textContent = '正在等待模型思考…';
  const activityElapsedEl = document.createElement('span');
  activityElapsedEl.className = 'live-activity-elapsed';
  activityElapsedEl.textContent = '0.0s';
  activityEl.append(activityDot, activityTextEl, activityElapsedEl);

  const decisionEl = document.createElement('div');
  decisionEl.className = 'live-decision-box';
  decisionEl.hidden = true;

  const toolsSummaryEl = document.createElement('button');
  toolsSummaryEl.type = 'button';
  toolsSummaryEl.className = 'live-tools-summary';
  toolsSummaryEl.hidden = true;

  const toolsListEl = document.createElement('div');
  toolsListEl.className = 'live-tools-list';

  const footerEl = document.createElement('div');
  footerEl.className = 'live-turn-footer';
  footerEl.hidden = true;

  card.append(head, promptEl, bodyEl, activityEl, decisionEl, toolsSummaryEl, toolsListEl, footerEl);
  box.appendChild(card);
  pruneLiveTimelineIfNeeded();
  updateLiveEmptyVisibility();

  view = {
    el: card,
    keyPill,
    statusPill,
    modelEl,
    convEl,
    timeEl,
    promptEl,
    bodyEl,
    activityEl,
    activityTextEl,
    activityElapsedEl,
    decisionEl,
    toolsSummaryEl,
    toolsListEl,
    footerEl,
    startedAt: Number(ev.ts) || Date.now(),
    running: true,
    lastBlockType: '',
    activeTextEl: null,
    activeThinkingEl: null,
    activeThinkingDetails: null,
    activeThinkingTitleEl: null,
    activeThinkingPreviewEl: null,
    activeThinkingMetaEl: null,
    activeThinkingChars: 0,
    openTools: [],
    toolsList: [],
    spokenEntries: [],
    hasTextDelta: false,
  };
  toolsSummaryEl.addEventListener('click', () => {
    card.classList.toggle('is-tools-expanded');
    updateLiveToolsSummary(view);
  });
  liveTurnViews.set(turnKey, view);
  renderLiveDecisionBox(view, { final: false });
  return view;
}

function appendLiveSystemNotice(text, ts) {
  const box = document.getElementById('liveTimeline');
  if (!box) return;
  const row = document.createElement('div');
  row.className = 'live-system-event';
  row.dataset.sessionKey = '*';
  const clock = liveFormatClock(ts);
  row.textContent = (clock ? `[${clock}] ` : '') + text;
  box.appendChild(row);
  pruneLiveTimelineIfNeeded();
  updateLiveEmptyVisibility();
  scheduleLiveAutoScroll();
}

function formatUsageSummary(usage) {
  if (!usage || typeof usage !== 'object') return [];
  const inTok = usage.input_tokens ?? usage.inputTokens ?? usage.prompt_tokens;
  const outTok = usage.output_tokens ?? usage.outputTokens ?? usage.completion_tokens;
  const cacheTok = usage.cache_read_tokens ?? usage.cacheReadTokens;
  const thinkTok = usage.thinking_tokens ?? usage.thinkingTokens ?? usage.reasoning_tokens;
  const totalTok = usage.total_tokens ?? usage.totalTokens;
  const parts = [];
  if (Number.isFinite(Number(inTok))) parts.push(`输入 ${usageNum(inTok)}`);
  if (Number.isFinite(Number(outTok))) parts.push(`输出 ${usageNum(outTok)}`);
  if (Number.isFinite(Number(cacheTok)) && Number(cacheTok) > 0) parts.push(`缓存 ${usageNum(cacheTok)}`);
  if (Number.isFinite(Number(thinkTok)) && Number(thinkTok) > 0) parts.push(`思考 ${usageNum(thinkTok)}`);
  if (!parts.length && Number.isFinite(Number(totalTok))) parts.push(`总计 ${usageNum(totalTok)}`);
  return parts;
}

function updateLiveSessionFromEvent(ev) {
  const key = String(ev.key || ev.sessionId || '');
  if (!key) return;
  const prev = liveSessionsMap.get(key) || {
    sessionId: ev.sessionId || '',
    key,
    conversationId: '',
    model: currentLiveModel || '',
    effort: currentLiveEffort || '',
    running: false,
    queued: 0,
    currentTool: '',
    updatedAt: Date.now(),
  };
  if (ev.sessionId) prev.sessionId = ev.sessionId;
  if (ev.conversationId) prev.conversationId = ev.conversationId;
  if (ev.model) prev.model = ev.model;
  if (ev.effort) prev.effort = ev.effort;
  prev.updatedAt = Number(ev.ts) || Date.now();
  if (ev.type === 'turn_start' || ev.type === 'init' || ev.type === 'text_delta' || ev.type === 'thinking_delta') {
    prev.running = true;
  } else if (ev.type === 'tool_call') {
    prev.running = true;
    prev.currentTool = ev.toolName || 'tool';
  } else if (ev.type === 'tool_result') {
    prev.currentTool = '';
  } else if (ev.type === 'turn_end' || ev.type === 'turn_error' || ev.type === 'turn_aborted') {
    prev.running = false;
    prev.currentTool = '';
  }
  liveSessionsMap.set(key, prev);
  let active = 0;
  for (const s of liveSessionsMap.values()) if (s.running) active += 1;
  updateLiveActiveBadge(active);
  syncLiveSessionSelects();
  renderLiveSessionChips();
}

function handleLiveEvent(ev) {
  if (!ev || typeof ev !== 'object') return;
  const seq = Number(ev.seq);
  if (Number.isFinite(seq) && seq > 0) {
    if (seq <= liveLastSeq) return;
    liveLastSeq = seq;
    liveLastEventAt = Number(ev.ts) || 0;
  }
  const type = String(ev.type || '');
  if (type === 'model_changed') {
    const m = ev.model || currentLiveModel;
    const ef = ev.effort || currentLiveEffort;
    updateLiveModelChip(m, ef);
    const modelText = document.getElementById('dshModelText');
    if (modelText && m) modelText.textContent = m;
    appendLiveSystemNotice(`模型已切换：${formatModelBadge(m, ef)}`, ev.ts);
    return;
  }

  updateLiveSessionFromEvent(ev);
  const view = getOrCreateLiveTurn(ev);
  if (ev.model) view.modelEl.textContent = formatModelBadge(ev.model, ev.effort || currentLiveEffort);
  if (ev.conversationId) view.convEl.textContent = 'conv:' + String(ev.conversationId).slice(0, 8);

  if (type === 'turn_start') {
    view.el.className = 'live-turn is-running';
    view.el.dataset.outcome = 'running';
    view.el.hidden = shouldHideLiveNode(view.el);
    view.running = true;
    view.startedAt = Number(ev.ts) || view.startedAt || Date.now();
    view.statusPill.className = 'pill b';
    view.statusPill.textContent = '思考中';
    renderLiveDecisionBox(view, { final: false });
    updateLiveTurnActivityBar(view, '正在等待模型思考…', { show: true });
    ensureLiveActivityTicker();
    if (ev.promptPreview) {
      const parsedPrompt = formatLivePromptPreview(ev.promptPreview);
      view.promptEl.replaceChildren();
      if (parsedPrompt.badge) {
        const badgeEl = document.createElement('span');
        badgeEl.className = 'live-trigger-badge';
        badgeEl.textContent = parsedPrompt.badge;
        view.promptEl.appendChild(badgeEl);
      }
      const txtEl = document.createElement('span');
      txtEl.textContent = parsedPrompt.text || String(ev.promptPreview);
      view.promptEl.appendChild(txtEl);
      view.promptEl.hidden = false;
    }
  } else if (type === 'init') {
    view.running = true;
    updateLiveTurnActivityBar(view, '模型连接已就绪，等待思考输出…', { show: true });
    ensureLiveActivityTicker();
  } else if (type === 'thinking_delta') {
    const delta = String(ev.delta ?? '');
    if (!delta) return;
    view.running = true;
    view.statusPill.className = 'pill b';
    view.statusPill.textContent = '思考中';
    if (view.lastBlockType !== 'thinking' || !view.activeThinkingEl) {
      clearLiveStreamingMarkers(view);
      const details = document.createElement('details');
      details.className = 'live-block-thinking is-thinking';
      details.open = shouldExpandLiveThinking();
      const summary = document.createElement('summary');
      const titleEl = document.createElement('span');
      titleEl.className = 'live-thinking-title';
      titleEl.textContent = '🧠 正在思考中…';
      const previewEl = document.createElement('span');
      previewEl.className = 'live-thinking-preview';
      const metaEl = document.createElement('span');
      metaEl.className = 'live-thinking-meta';
      metaEl.textContent = '0 字';
      summary.append(titleEl, previewEl, metaEl);
      const body = document.createElement('div');
      body.className = 'live-block-thinking-body live-streaming';
      details.append(summary, body);
      view.bodyEl.appendChild(details);
      view.activeThinkingEl = body;
      view.activeThinkingEl.dataset.origText = '';
      view.activeThinkingDetails = details;
      view.activeThinkingTitleEl = titleEl;
      view.activeThinkingPreviewEl = previewEl;
      view.activeThinkingMetaEl = metaEl;
      view.activeThinkingChars = 0;
      view.activeTextEl = null;
      view.lastBlockType = 'thinking';
    }
    const nextOrig = (view.activeThinkingEl.dataset.origText || '') + delta;
    view.activeThinkingEl.dataset.origText = nextOrig;
    view.activeThinkingChars = nextOrig.length;
    applyThinkingBlockDisplay(view.activeThinkingEl, view.activeThinkingPreviewEl);
    if (view.activeThinkingMetaEl) {
      view.activeThinkingMetaEl.textContent = `${view.activeThinkingChars} 字`;
    }
    view.activeThinkingEl.scrollTop = view.activeThinkingEl.scrollHeight;
    if (shouldTranslateLiveThinking() && !thinkingTranslateTimers.has(view.activeThinkingEl)) {
      requestThinkingBlockTranslate(view.activeThinkingEl, view.activeThinkingPreviewEl, { immediate: false });
    }
    updateLiveTurnActivityBar(view, `正在思考中（已生成 ${view.activeThinkingChars} 字）`, { show: true });
    ensureLiveActivityTicker();
  } else if (type === 'text_delta') {
    const delta = String(ev.delta ?? '');
    if (!delta) return;
    view.hasTextDelta = true;
    view.running = true;
    view.statusPill.className = 'pill b';
    view.statusPill.textContent = '回复中';
    if (view.lastBlockType !== 'text' || !view.activeTextEl) {
      clearLiveStreamingMarkers(view);
      const bubble = document.createElement('div');
      bubble.className = 'live-block-text live-streaming';
      view.bodyEl.appendChild(bubble);
      view.activeTextEl = bubble;
      view.activeThinkingEl = null;
      view.activeThinkingDetails = null;
      view.activeThinkingTitleEl = null;
      view.activeThinkingPreviewEl = null;
      view.activeThinkingMetaEl = null;
      view.lastBlockType = 'text';
    }
    view.activeTextEl.textContent += delta;
    updateLiveTurnActivityBar(view, '正在输出回复…', { show: true });
    ensureLiveActivityTicker();
  } else if (type === 'tool_call') {
    clearLiveStreamingMarkers(view);
    view.running = true;
    view.lastBlockType = 'tool';
    view.activeTextEl = null;
    view.activeThinkingEl = null;
    view.activeThinkingDetails = null;
    view.activeThinkingTitleEl = null;
    view.activeThinkingPreviewEl = null;
    view.activeThinkingMetaEl = null;
    view.statusPill.className = 'pill b';
    view.statusPill.textContent = '工具中';
    const toolLabel = translateLiveToolName(ev.toolName, ev.args);
    if (isImageSubagentCall(ev.toolName, ev.args)) {
      view.imageSubagentCalled = true;
      renderLiveDecisionBox(view, { final: false });
    }
    updateLiveTurnActivityBar(view, `正在执行：${toolLabel}…`, { show: true });
    ensureLiveActivityTicker();
    const card = document.createElement('details');
    card.className = 'live-tool-card';
    const summary = document.createElement('summary');
    const pill = document.createElement('span');
    pill.className = 'pill b';
    pill.textContent = '执行中';
    const nameEl = document.createElement('code');
    nameEl.textContent = toolLabel;
    nameEl.title = String(ev.toolName || 'tool');
    const argPreview = document.createElement('span');
    argPreview.className = 'live-tool-summary-arg';
    argPreview.textContent = liveSummarizeArgs(ev.toolName, ev.args);
    const durEl = document.createElement('span');
    durEl.className = 'live-tool-dur';
    summary.append(pill, nameEl, argPreview, durEl);

    const detail = document.createElement('div');
    detail.className = 'live-tool-detail';
    const argLabel = document.createElement('div');
    argLabel.className = 'live-tool-detail-label';
    argLabel.textContent = '调用参数';
    const argPre = document.createElement('pre');
    argPre.textContent = liveFormatJson(ev.args) || '{}';
    detail.append(argLabel, argPre);

    card.append(summary, detail);
    (view.toolsListEl || view.bodyEl).appendChild(card);
    const spokenTexts = extractLiveSpokenEntries(ev.toolName, ev.args);
    const spokenRefs = spokenTexts.map((text) => ({ text, failed: false }));
    if (spokenRefs.length) {
      view.spokenEntries.push(...spokenRefs);
      renderLiveDecisionBox(view, { final: false });
    }
    const toolMeta = { rawName: String(ev.toolName || ''), label: toolLabel, done: false, isError: false };
    view.toolsList.push(toolMeta);
    updateLiveToolsSummary(view);
    view.openTools.push({ toolName: String(ev.toolName || ''), card, pill, durEl, detail, done: false, spokenRefs, toolMeta });
  } else if (type === 'tool_result') {
    const tName = String(ev.toolName || '');
    let entry = [...view.openTools].reverse().find((x) => !x.done && (!tName || x.toolName === tName));
    if (!entry) entry = [...view.openTools].reverse().find((x) => !x.done);
    const isErr = Boolean(ev.isError || ev.error);
    const durText = Number.isFinite(Number(ev.durationSeconds)) ? `${Number(ev.durationSeconds).toFixed(2)}s` : '';
    const outText = ev.error ? (typeof ev.error === 'string' ? ev.error : liveFormatJson(ev.error)) : liveFormatJson(ev.output);
    if (entry) {
      entry.done = true;
      if (entry.toolMeta) {
        entry.toolMeta.done = true;
        entry.toolMeta.isError = isErr;
      }
      if (Array.isArray(entry.spokenRefs) && entry.spokenRefs.length) {
        for (const ref of entry.spokenRefs) ref.failed = isErr;
        renderLiveDecisionBox(view, { final: !view.running });
      }
      entry.pill.className = 'pill ' + (isErr ? 'r' : 'g');
      entry.pill.textContent = isErr ? '失败/拦截' : '完成';
      if (durText) entry.durEl.textContent = durText;
      if (isErr) {
        entry.card.classList.add('is-error');
        entry.card.open = true;
      }
      const resLabel = document.createElement('div');
      resLabel.className = 'live-tool-detail-label';
      resLabel.textContent = isErr ? '错误 / 拦截输出' : '返回结果';
      const resPre = document.createElement('pre');
      resPre.textContent = outText || '（空）';
      entry.detail.append(resLabel, resPre);
      updateLiveToolsSummary(view);
    } else {
      const toolLabel = translateLiveToolName(tName);
      const card = document.createElement('details');
      card.className = 'live-tool-card' + (isErr ? ' is-error' : '');
      if (isErr) card.open = true;
      const summary = document.createElement('summary');
      const pill = document.createElement('span');
      pill.className = 'pill ' + (isErr ? 'r' : 'g');
      pill.textContent = isErr ? '失败/拦截' : '返回';
      const nameEl = document.createElement('code');
      nameEl.textContent = toolLabel;
      nameEl.title = tName || 'tool';
      const durEl = document.createElement('span');
      durEl.className = 'live-tool-dur';
      durEl.textContent = durText;
      summary.append(pill, nameEl, durEl);
      const detail = document.createElement('div');
      detail.className = 'live-tool-detail';
      const resPre = document.createElement('pre');
      resPre.textContent = outText || '（空）';
      detail.appendChild(resPre);
      card.append(summary, detail);
      (view.toolsListEl || view.bodyEl).appendChild(card);
      view.toolsList.push({ rawName: tName, label: toolLabel, done: true, isError: isErr });
      updateLiveToolsSummary(view);
    }
    if (view.running && !view.openTools.some((x) => !x.done)) {
      view.statusPill.className = 'pill b';
      view.statusPill.textContent = '思考中';
      updateLiveTurnActivityBar(view, `${translateLiveToolName(tName)}已完成，继续思考中…`, { show: true });
    }
  } else if (type === 'fast_reply') {
    const rawItems = Array.isArray(ev.entries) && ev.entries.length > 0
      ? ev.entries
      : (ev.text ? [ev.text] : []);
    const added = rawItems
      .map((t) => String(t ?? '').trim())
      .filter(Boolean)
      .map((text) => ({ text, failed: false }));
    if (added.length > 0) {
      view.spokenEntries.push(...added);
      renderLiveDecisionBox(view, { final: !view.running });
      if (view.running) {
        updateLiveTurnActivityBar(view, `已极速发出 ${view.spokenEntries.length} 条回复…`, { show: true });
        ensureLiveActivityTicker();
      }
    }
  } else if (type === 'turn_end') {
    clearLiveStreamingMarkers(view);
    view.running = false;
    updateLiveTurnActivityBar(view, '', { show: false });
    stopLiveActivityTickerIfIdle();
    view.el.classList?.remove('is-running', 'is-error', 'is-aborted');
    view.el.classList?.add('is-done');
    view.statusPill.className = 'pill g';
    view.statusPill.textContent = ev.status === 'ABORTED' ? '已中止' : '已完成';
    if (!view.hasTextDelta && ev.response) {
      const bubble = document.createElement('div');
      bubble.className = 'live-block-text';
      bubble.textContent = String(ev.response);
      view.bodyEl.appendChild(bubble);
    }
    const metaParts = [];
    if (Number.isFinite(Number(ev.durationSeconds))) metaParts.push(`耗时 ${Number(ev.durationSeconds).toFixed(2)}s`);
    metaParts.push(...formatUsageSummary(ev.usage));
    if (metaParts.length) {
      view.footerEl.textContent = metaParts.join(' · ');
      view.footerEl.hidden = false;
    }
    renderLiveDecisionBox(view, { final: true, aborted: ev.status === 'ABORTED' });
  } else if (type === 'turn_error') {
    clearLiveStreamingMarkers(view);
    view.running = false;
    updateLiveTurnActivityBar(view, '', { show: false });
    stopLiveActivityTickerIfIdle();
    view.el.classList?.remove('is-running', 'is-done', 'is-aborted');
    view.el.classList?.add('is-error');
    view.statusPill.className = 'pill r';
    view.statusPill.textContent = '出错';
    const errBox = document.createElement('div');
    errBox.className = 'live-turn-error';
    errBox.textContent = String(ev.error || '回合执行出错');
    view.bodyEl.appendChild(errBox);
    renderLiveDecisionBox(view, { final: true, aborted: true });
  } else if (type === 'turn_aborted') {
    clearLiveStreamingMarkers(view);
    view.running = false;
    updateLiveTurnActivityBar(view, '', { show: false });
    stopLiveActivityTickerIfIdle();
    view.el.classList?.remove('is-running', 'is-done', 'is-error');
    view.el.classList?.add('is-aborted');
    view.statusPill.className = 'pill r';
    view.statusPill.textContent = '已中止';
    const abortBox = document.createElement('div');
    abortBox.className = 'live-turn-error';
    abortBox.textContent = String(ev.error || '回合已被中止');
    view.bodyEl.appendChild(abortBox);
    renderLiveDecisionBox(view, { final: true, aborted: true });
  }
  scheduleLiveAutoScroll();
}

function clearLiveTimelineDom() {
  const box = document.getElementById('liveTimeline');
  const empty = document.getElementById('liveEmptyState');
  liveTurnViews.clear();
  stopLiveActivityTickerIfIdle();
  if (box) {
    for (const child of [...box.children]) {
      if (child !== empty) child.remove();
    }
  }
  updateLiveOutcomeCounts();
  updateLiveEmptyVisibility();
}

function applyLiveSnapshot(payload) {
  if (!payload || typeof payload !== 'object') return;
  const history = Array.isArray(payload.history) ? payload.history : null;
  if (history) {
    const maxSeq = history.reduce((max, item) => Math.max(max, Number(item?.seq) || 0), 0);
    const cursorEvent = history.find((item) => Number(item?.seq) === liveLastSeq);
    const cursorAt = Number(cursorEvent?.ts) || 0;
    // 桥接重启后若 seq 已在首次轮询前追平甚至超出，通过同 seq 的时间戳差异检测序号复用
    const sequenceReused = cursorAt && liveLastEventAt && cursorAt !== liveLastEventAt;
    if (maxSeq < liveLastSeq || sequenceReused) {
      clearLiveTimelineDom();
      liveSessionsMap.clear();
      liveSessionNames.clear();
      liveLastSeq = 0;
      liveLastEventAt = 0;
    }
  }
  if (payload.sessionNames) applyLiveSessionNames(payload.sessionNames);
  for (const item of history ?? []) handleLiveEvent(item);
  if (!payload.status) return;
  applyLiveStatusSnapshot(payload.status);

  // 终态事件可能已滑出 replay 窗口：若后端确认该会话已不再运行，及时收敛前端卡片与计时器
  if (!Array.isArray(payload.status.sessions)) return;
  const runningKeys = new Set(payload.status.sessions
    .filter((session) => session.running)
    .map((session) => String(session.key || session.sessionId || '')));
  for (const view of liveTurnViews.values()) {
    if (!view.running || runningKeys.has(view.el.dataset.sessionKey)) continue;
    clearLiveStreamingMarkers(view);
    view.running = false;
    view.el.classList?.remove('is-running');
    view.statusPill.className = 'pill';
    view.statusPill.textContent = '已结束';
    updateLiveTurnActivityBar(view, '', { show: false });
    renderLiveDecisionBox(view, { final: true });
  }
  stopLiveActivityTickerIfIdle();
}

function dispatchLiveSseFrame(eventName, dataStr) {
  if (!dataStr) return;
  let payload;
  try { payload = JSON.parse(dataStr); } catch { return; }
  if (eventName === 'init') {
    applyLiveSnapshot(payload);
  } else if (eventName === 'live') {
    handleLiveEvent(payload);
  }
}

async function refreshLiveStatus() {
  if (liveStatusInFlight) return;
  liveStatusInFlight = true;
  try {
    applyLiveSnapshot(await api('/api/live/status'));
  } catch {} finally {
    liveStatusInFlight = false;
  }
}

function scheduleLiveReconnect() {
  clearTimeout(liveReconnectTimer);
  const wait = liveReconnectDelay;
  liveReconnectDelay = Math.min(5000, Math.round(liveReconnectDelay * 1.5));
  setLiveConnState('connecting', `重连中 (${(wait / 1000).toFixed(1)}s)…`);
  liveReconnectTimer = setTimeout(() => {
    if (liveStreamStarted) connectLiveStream();
  }, wait);
}

let mcpLivePollTimer = null;

async function connectLiveStream() {
  // 客户端内嵌模式（MCP App / Sidecar 面板）统一采用零长连接的轻量轮询，彻底规避 Chromium 同源 6 连接池耗尽风险！
  if (window.__CAT_MCP_APP__ || (window.__CAT_SIDECAR__ && window.__CAT_SIDECAR__.embedded)) {
    setLiveConnState('online', window.__CAT_MCP_APP__ ? '已连接 · MCP 实时流' : '已连接 · 内嵌实时流');
    await refreshLiveStatus();
    if (!mcpLivePollTimer) {
      let __catMcpLivePollBusy = false;
      mcpLivePollTimer = window.HakimiPollScheduler
        ? window.HakimiPollScheduler.register('mcp-live-status', () => refreshLiveStatus(), {
            intervalMs: 1500,
            pages: ['live'],
            activePredicate: () => currentActiveTurns > 0,
          })
        : setInterval(() => {
            if (document.hidden || __catMcpLivePollBusy) return;
            if (currentConsolePage === 'live' || currentActiveTurns > 0) {
              __catMcpLivePollBusy = true;
              Promise.resolve(refreshLiveStatus()).catch(() => {}).finally(() => {
                __catMcpLivePollBusy = false;
              });
            }
          }, 1500);
    }
    return;
  }
  if (liveStreamAbort) {
    try { liveStreamAbort.abort(); } catch {}
    liveStreamAbort = null;
  }
  clearTimeout(liveReconnectTimer);
  const controller = new AbortController();
  liveStreamAbort = controller;
  setLiveConnState('connecting', '连接中…');
  try {
    const headers = { accept: 'text/event-stream' };
    const sidecarBoot = window.__CAT_SIDECAR__ || null;
    const token = (sidecarBoot && sidecarBoot.consoleToken) || safeStorageGet('consoleToken');
    if (token) headers['x-console-token'] = token;
    const qsSidecarToken = (sidecarBoot && sidecarBoot.embedded) ? (new URLSearchParams(location.search).get('token') || '') : '';
    const sTok = (sidecarBoot && sidecarBoot.sidecarToken) || qsSidecarToken;
    if (sTok) headers['x-sidecar-token'] = sTok;
    const fetchFn = (window.sidecar && typeof window.sidecar.fetch === 'function')
      ? window.sidecar.fetch.bind(window.sidecar)
      : window.fetch.bind(window);
    const res = await fetchFn('api/live/stream?v=2', { method: 'GET', headers, signal: controller.signal, cache: 'no-store' });
    if (res.status === 401) {
      setLiveConnState('offline', '未授权（请检查令牌）');
      return;
    }
    if (!res.ok || !res.body) {
      throw new Error(`HTTP ${res.status}`);
    }
    liveReconnectDelay = 1500;
    setLiveConnState('online', '已连接 · 实时流');
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        let eventName = 'message';
        const dataLines = [];
        for (const rawLine of frame.split(/\r?\n/)) {
          if (!rawLine || rawLine.startsWith(':')) continue;
          const idx = rawLine.indexOf(':');
          const field = idx >= 0 ? rawLine.slice(0, idx) : rawLine;
          let val = idx >= 0 ? rawLine.slice(idx + 1) : '';
          if (val.startsWith(' ')) val = val.slice(1);
          if (field === 'event') eventName = val;
          else if (field === 'data') dataLines.push(val);
        }
        if (dataLines.length) dispatchLiveSseFrame(eventName, dataLines.join('\n'));
      }
    }
    if (liveStreamAbort === controller && liveStreamStarted) scheduleLiveReconnect();
  } catch (error) {
    if (controller.signal.aborted) return;
    if (liveStreamAbort === controller && liveStreamStarted) scheduleLiveReconnect();
  }
}

function ensureLiveStream() {
  if (document.hidden || currentConsolePage !== 'live') return;
  if (liveStreamStarted) return;
  liveStreamStarted = true;
  connectLiveStream();
}

function teardownLiveStream() {
  liveStreamStarted = false;
  clearTimeout(liveReconnectTimer);
  if (liveStreamAbort) {
    try { liveStreamAbort.abort(); } catch {}
    liveStreamAbort = null;
  }
  if (mcpLivePollTimer) {
    clearInterval(mcpLivePollTimer);
    mcpLivePollTimer = null;
  }
}

function reconnectLiveStreamNow() {
  if (!liveStreamStarted || document.hidden || currentConsolePage !== 'live') return;
  liveReconnectDelay = 1500;
  connectLiveStream();
}

document.getElementById('liveSessionFilter').addEventListener('change', (ev) => {
  liveFilterKey = ev.target.value;
  if (liveFilterKey) {
    const injectKey = document.getElementById('liveInjectKey');
    if (injectKey) injectKey.value = liveFilterKey;
  }
  applyLiveFilter();
});

document.getElementById('liveAutoScroll').addEventListener('change', () => {
  scheduleLiveAutoScroll();
});

(() => {
  const expandEl = document.getElementById('liveExpandThinking');
  if (!expandEl) return;
  try {
    const saved = typeof safeStorageGet === 'function' ? safeStorageGet(LIVE_EXPAND_THINKING_STORAGE_KEY) : '';
    if (saved === '0') expandEl.checked = false;
    else if (saved === '1') expandEl.checked = true;
  } catch {}
  expandEl.addEventListener('change', () => {
    const open = Boolean(expandEl.checked);
    try {
      if (typeof safeStorageSet === 'function') safeStorageSet(LIVE_EXPAND_THINKING_STORAGE_KEY, open ? '1' : '0');
    } catch {}
    document.querySelectorAll('#liveTimeline details.live-block-thinking').forEach((details) => {
      details.open = open;
    });
  });

  const translateEl = document.getElementById('liveTranslateThinking');
  if (translateEl) {
    try {
      const savedTr = typeof safeStorageGet === 'function' ? safeStorageGet(LIVE_TRANSLATE_THINKING_STORAGE_KEY) : '';
      if (savedTr === '0') translateEl.checked = false;
      else if (savedTr === '1') translateEl.checked = true;
    } catch {}
    translateEl.addEventListener('change', () => {
      const enabled = Boolean(translateEl.checked);
      try {
        if (typeof safeStorageSet === 'function') safeStorageSet(LIVE_TRANSLATE_THINKING_STORAGE_KEY, enabled ? '1' : '0');
      } catch {}
      document.querySelectorAll('#liveTimeline details.live-block-thinking').forEach((details) => {
        const body = details.querySelector('.live-block-thinking-body');
        const preview = details.querySelector('.live-thinking-preview');
        if (!body) return;
        if (!body.dataset.origText) body.dataset.origText = body.textContent || '';
        applyThinkingBlockDisplay(body, preview);
        if (enabled && !body.dataset.zhText) {
          requestThinkingBlockTranslate(body, preview, { immediate: true });
        }
      });
    });
  }
})();

document.getElementById('liveClearBtn').addEventListener('click', () => {
  clearLiveTimelineDom();
  showConsoleToast('已清空实时时间线');
});

document.getElementById('liveAbortBtn').addEventListener('click', async function () {
  let targetKey = liveFilterKey;
  if (!targetKey) {
    const running = [...liveSessionsMap.values()].find((s) => s.running);
    targetKey = running ? running.key : document.getElementById('liveInjectKey').value.trim();
  }
  const msg = document.getElementById('liveInjectMsg');
  if (!targetKey) {
    msg.textContent = '请先筛选或选择一个会话再中止回合';
    msg.className = 'meta err';
    showConsoleToast('没有可中止的会话');
    return;
  }
  this.disabled = true;
  try {
    const r = await api('/api/live/abort', 'POST', { key: targetKey });
    if (r.ok) {
      const tip = r.stopped ? `✅ 已中止 ${targetKey} 当前回合` : `${targetKey} 当前没有正在运行的回合`;
      msg.textContent = tip;
      msg.className = 'meta ok';
      showConsoleToast(tip);
    } else {
      msg.textContent = '❌ ' + (r.error || '中止失败');
      msg.className = 'meta err';
    }
  } catch (error) {
    msg.textContent = '❌ ' + (error?.message ?? error);
    msg.className = 'meta err';
  } finally {
    this.disabled = false;
  }
});

document.getElementById('liveInjectSelect').addEventListener('change', (ev) => {
  const key = ev.target.value;
  const keyInput = document.getElementById('liveInjectKey');
  if (!keyInput) return;
  if (key === '__custom__') {
    keyInput.hidden = false;
    keyInput.focus?.();
  } else {
    keyInput.hidden = true;
    if (key) keyInput.value = key;
  }
});

async function sendLiveInject() {
  const btn = document.getElementById('liveInjectSend');
  if (btn?.disabled) return;
  const key = document.getElementById('liveInjectKey').value.trim();
  const textEl = document.getElementById('liveInjectText');
  const text = textEl.value.trim();
  const msg = document.getElementById('liveInjectMsg');
  if (!key) {
    msg.textContent = '❌ 请先选择或输入目标会话 key（如 group:123456）';
    msg.className = 'meta err';
    return;
  }
  if (!text) {
    msg.textContent = '❌ 请输入插话指令内容';
    msg.className = 'meta err';
    return;
  }
  btn.disabled = true;
  msg.textContent = '发送中…';
  msg.className = 'meta';
  try {
    const r = await api('/api/live/inject', 'POST', { key, text });
    if (r.ok) {
      textEl.value = '';
      msg.textContent = `✅ 已向 ${r.key || key} 投递管理员插话`;
      msg.className = 'meta ok';
      showConsoleToast(`已插话到 ${r.key || key}`);
    } else {
      msg.textContent = '❌ ' + (r.error || '发送失败');
      msg.className = 'meta err';
    }
  } catch (error) {
    msg.textContent = '❌ ' + (error?.message ?? error);
    msg.className = 'meta err';
  } finally {
    btn.disabled = false;
  }
}

document.getElementById('liveInjectSend').addEventListener('click', sendLiveInject);
document.getElementById('liveInjectText').addEventListener('keydown', (ev) => {
  if ((ev.ctrlKey || ev.metaKey || (!ev.shiftKey && !ev.isComposing)) && ev.key === 'Enter') {
    ev.preventDefault();
    sendLiveInject();
  }
});

function setLiveViewMode(mode, { animate = true } = {}) {
  const prevMode = liveViewMode === 'debug' ? 'debug' : 'simple';
  liveViewMode = mode === 'debug' ? 'debug' : 'simple';
  try {
    if (typeof safeStorageSet === 'function') safeStorageSet(LIVE_VIEW_MODE_STORAGE_KEY, liveViewMode);
  } catch {}
  const tl = document.getElementById('liveTimeline');
  if (tl) {
    tl.dataset.viewMode = liveViewMode;
    if (animate && prevMode !== liveViewMode && typeof currentConsolePage === 'string' && currentConsolePage === 'live') {
      const dir = liveViewMode === 'debug' ? 1 : -1;
      tl.classList.remove('is-lg-tab-enter');
      void tl.offsetWidth;
      tl.style.setProperty('--lg-tab-shift', `${dir * 13}px`);
      tl.style.setProperty('--lg-tab-dir', String(dir));
      tl.classList.add('is-lg-tab-enter');
      tl.addEventListener('animationend', () => {
        tl.classList.remove('is-lg-tab-enter');
        tl.style.removeProperty('--lg-tab-shift');
        tl.style.removeProperty('--lg-tab-dir');
      }, { once: true });
    }
  }
  document.querySelectorAll('#liveViewModeGroup [data-live-mode]').forEach((btn) => {
    const active = btn.dataset.liveMode === liveViewMode;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  const seg = document.getElementById('liveViewModeGroup')?.__lgSeg;
  if (seg && typeof seg.sync === 'function') {
    requestAnimationFrame(() => seg.sync());
  }
}
window.setLiveViewMode = setLiveViewMode;

(() => {
  const modeGroup = document.getElementById('liveViewModeGroup');
  if (modeGroup) {
    try {
      const saved = typeof safeStorageGet === 'function' ? safeStorageGet(LIVE_VIEW_MODE_STORAGE_KEY) : '';
      if (saved === 'debug' || saved === 'simple') liveViewMode = saved;
    } catch {}
    setLiveViewMode(liveViewMode, { animate: false });
    modeGroup.addEventListener('click', (ev) => {
      const btn = ev.target?.closest?.('[data-live-mode]');
      if (btn) setLiveViewMode(btn.dataset.liveMode);
    });
    if (typeof mountLiquidSegmented === 'function') {
      const seg = mountLiquidSegmented(modeGroup, {
        itemSelector: '[data-live-mode]',
        activeClass: 'is-active',
        onPick: (btn) => setLiveViewMode(btn.dataset.liveMode),
      });
      if (seg) requestAnimationFrame(() => seg.sync({ immediate: true }));
    }
  }
  const outcomeBar = document.getElementById('liveOutcomeBar');
  if (outcomeBar) {
    outcomeBar.addEventListener('click', (ev) => {
      const btn = ev.target?.closest?.('[data-live-outcome]');
      if (!btn) return;
      liveOutcomeFilter = btn.dataset.liveOutcome || 'all';
      outcomeBar.querySelectorAll('[data-live-outcome]').forEach((b) => {
        b.classList.toggle('is-active', b === btn);
      });
      applyLiveFilter();
    });
  }
})();


