import fs from 'node:fs';
import path from 'node:path';
import { unwrap } from '../turn-collector.js';
import { truncateText } from '../md-to-plain.js';
import {
  saveSlang,
  upsertSlangEntry,
  applySlangReactionFeedback,
  buildSlangContext,
  selectConfirmedSlangForPrompt,
  buildExtractionPrompt,
  normalizeSlangExtractMinMessages,
  parseExtractionJson,
  normalizeSlangScope,
  slangScopeVisible,
  SLANG_STATUS,
  SLANG_MAX_ENTRIES,
} from '../slang-learner.js';
import { evaluateSlangReaction } from '../turn-micro-tactics.js';

export function createSlangRuntime({
  STATE_DIR,
  SLANG_FILE,
  SLANG_SESSION_FILE,
  getCfg,
  getApi,
  getIsAgyBackend,
  getDshReady,
  getCurrentMode,
  getSlangEntries,
  setSlangEntries,
  getSlangStoreWritable,
  getSlangLearnerSessionId,
  setSlangLearnerSessionId,
  slangWindows,
  slangExtractionCooldowns,
  slangSubmitTimes,
  learnerSessions,
  learnerCollectors,
  learnerWaiters,
  getModelAppliedSessions,
  resolvePresetName,
  stopRetiredSessionWork,
  ensureChatModel,
  canonicalV2Key,
  getSocialV2State,
  maybeQueueSlangResearch,
  readJsonSafe,
  atomicWriteJson,
  log,
}) {
  let slangTaskChain = Promise.resolve();
  let nextLearnerWaiterId = 0;

  function saveSlangStore() {
    if (!getSlangStoreWritable()) {
      log('⚠️ 黑话库处于只读降级状态（启动时加载失败），本次改动不落盘');
      return;
    }
    try {
      const result = saveSlang(SLANG_FILE, getSlangEntries());
      if (result?.dropped > 0) {
        setSlangEntries(result.entries);
        log(`黑话库超过 ${SLANG_MAX_ENTRIES} 条上限，已按「已确认优先」丢弃 ${result.dropped} 条最不活跃的词条`);
      }
    } catch (error) {
      log('保存黑话库失败:', error?.message ?? error);
    }
  }

  function queueSlangTask(fn) {
    slangTaskChain = slangTaskChain.then(fn).catch((error) => log('黑话学习任务异常:', error?.message ?? error));
    return slangTaskChain;
  }

  function invalidateSlangLearnerSession() {
    const api = getApi();
    const oldId = getSlangLearnerSessionId();
    setSlangLearnerSessionId(null);
    if (oldId && !learnerWaiters.has(oldId) && !learnerCollectors.has(oldId)) {
      learnerSessions.delete(oldId);
      api?.events?.forget?.(oldId);
      getModelAppliedSessions()?.delete(oldId);
    }
    try { fs.unlinkSync(SLANG_SESSION_FILE); } catch {}
  }

  async function ensureSlangLearnerSession(scope = 'global') {
    const cfg = getCfg();
    const api = getApi();
    const isAgyBackend = getIsAgyBackend();
    const learnerScope = normalizeSlangScope(scope);
    const preset = resolvePresetName(cfg.slang?.learnerPreset || cfg.agentPreset, { strict: true });
    if (!preset) throw new Error('黑话学习缺少已验证的安全 preset，拒绝创建或复用会话');
    const saved = readJsonSafe(SLANG_SESSION_FILE, null);
    if (saved?.preset !== preset || saved?.scope !== learnerScope) {
      const oldId = getSlangLearnerSessionId() || saved?.sessionId;
      invalidateSlangLearnerSession();
      if (oldId) {
        if (!learnerWaiters.has(oldId) && !learnerCollectors.has(oldId)) api.events.forget?.(String(oldId));
        stopRetiredSessionWork(String(oldId), 'slang');
      }
    }
    const currentId = getSlangLearnerSessionId();
    if (currentId) {
      learnerSessions.add(currentId);
      api.events.follow(currentId);
      if (isAgyBackend) {
        try { api.rotateSessionConversation?.(currentId, 'slang_stateless_reset'); } catch {}
      }
      return currentId;
    }
    if (saved?.sessionId && saved.preset === preset && saved.scope === learnerScope) {
      const restoredId = String(saved.sessionId);
      setSlangLearnerSessionId(restoredId);
      learnerSessions.add(restoredId);
      api.events.follow(restoredId);
      if (isAgyBackend) {
        try { api.rotateSessionConversation?.(restoredId, 'slang_stateless_reset'); } catch {}
      }
      await ensureChatModel(restoredId);
      return restoredId;
    }
    const dir = path.join(STATE_DIR, 'slang-agent');
    fs.mkdirSync(dir, { recursive: true });
    const wsValue = unwrap(await api.workspace.create({ path: dir }), 'slang workspace.create');
    const workspaceTitle = cfg.slang?.workspaceTitle || 'QQ 黑话学习';
    if (wsValue.created && workspaceTitle) {
      try { await api.workspace.rename({ workspaceId: wsValue.workspace.workspaceId, title: workspaceTitle }); } catch {}
    }
    const params = { workspaceId: wsValue.workspace.workspaceId, agentPreset: preset };
    const value = unwrap(await api.sessions.create(params), 'slang session.create');
    const createdId = value.sessionId;
    setSlangLearnerSessionId(createdId);
    learnerSessions.add(createdId);
    api.events.follow(createdId);
    await ensureChatModel(createdId);
    fs.mkdirSync(STATE_DIR, { recursive: true });
    atomicWriteJson(SLANG_SESSION_FILE, { sessionId: createdId, preset, scope: learnerScope });
    log(`黑话学习会话已创建：${createdId}`);
    return createdId;
  }

  function waitLearnerTurn(sessionId, timeoutMs = 120000, opts = undefined) {
    let cancelFn = () => {};
    const waiterId = ++nextLearnerWaiterId;
    const onDelta = typeof opts?.onDelta === 'function' ? opts.onDelta : null;
    const promise = new Promise((resolve, reject) => {
      const removeWaiter = (targetId) => {
        const arr = learnerWaiters.get(sessionId) ?? [];
        const idx = arr.findIndex((w) => w.waiterId === targetId);
        if (idx >= 0) arr.splice(idx, 1);
        if (arr.length === 0) learnerWaiters.delete(sessionId);
      };
      const timer = setTimeout(() => {
        removeWaiter(waiterId);
        reject(new Error(`等待学习会话 turn 超时(${timeoutMs}ms)`));
      }, timeoutMs);
      const waiter = { waiterId, resolve, reject, timer, onDelta, _accumText: '' };
      const arr = learnerWaiters.get(sessionId) ?? [];
      arr.push(waiter);
      learnerWaiters.set(sessionId, arr);
      cancelFn = (reason = 'cancelled') => {
        clearTimeout(timer);
        removeWaiter(waiterId);
        reject(new Error(reason));
      };
    });
    return Object.assign(promise, { cancel: cancelFn, waiterId });
  }

  function discardExtractedSlangMessages(key, messages) {
    const win = slangWindows.get(key) ?? [];
    const cutoff = win.indexOf(messages.at(-1));
    // The rolling window may already have evicted this batch while the model ran.
    // In that case all remaining messages are newer; don't remove any of them.
    if (cutoff >= 0) slangWindows.set(key, win.slice(cutoff + 1));
  }

  async function runSlangExtraction(key) {
    const cfg = getCfg();
    const api = getApi();
    const isAgyBackend = getIsAgyBackend();
    if (cfg.slang?.enabled === false) return;
    if (!getDshReady()) return;
    const min = normalizeSlangExtractMinMessages(cfg.slang?.extractMinMessages);
    const win = slangWindows.get(key) ?? [];
    if (win.length < min) return;
    const messages = win.slice(-Math.max(80, min));

    let sessionId;
    try {
      sessionId = await ensureSlangLearnerSession(key);
    } catch (error) {
      log(`黑话学习会话创建失败 (${key}):`, error?.message ?? error);
      return;
    }

    const promptText = buildExtractionPrompt(messages);
    try {
      const accepted = await api.sessions.prompt({
        sessionId, mode: 'queue', content: [{ type: 'text', text: promptText }],
        ...(isAgyBackend ? { priority: 'background' } : {}),
      });
      if (!accepted.result.ok) {
        log(`黑话提取被拒 (${key}): ${accepted.result.error.code}: ${accepted.result.error.message}`);
        return;
      }
      const output = await waitLearnerTurn(sessionId);
      const items = parseExtractionJson(output);
      if (!items.length) {
        log(`黑话提取：${key} 未发现候选`);
        discardExtractedSlangMessages(key, messages);
        return;
      }
      let added = 0;
      let updated = 0;
      const researchCandidates = [];
      const thresholds = Array.isArray(cfg.slang?.inferenceThresholds) ? cfg.slang.inferenceThresholds.map(Number).filter(Boolean) : [2, 4, 8];
      const minThreshold = cfg.slang?.autoConfirm === true ? 1 : (thresholds.length ? Math.min(...thresholds) : 2);
      const seenContents = new Set();
      const slangEntries = getSlangEntries();
      for (const item of items) {
        if (seenContents.has(item.content)) continue;
        seenContents.add(item.content);
        const idx = Number(item.source_id) - 1;
        const src = Number.isInteger(idx) && idx >= 0 && idx < messages.length ? messages[idx] : null;
        const evidence = src ? [{ key, sender: src.sender, text: src.text, time: src.time }] : [];
        const result = upsertSlangEntry(slangEntries, item.content, { evidence, countIncrement: 1, scope: canonicalV2Key(key) || 'global' });
        if (result.created) added += 1; else updated += 1;
        const noMeaningYet = !String(result.entry?.meaning || '').trim();
        if (
          result.entry
          && result.entry.status === SLANG_STATUS.CANDIDATE
          && noMeaningYet
          && result.entry.count >= minThreshold
          && result.entry.count > result.entry.lastInferenceCount
        ) {
          researchCandidates.push(result.entry);
        }
      }
      discardExtractedSlangMessages(key, messages);
      saveSlangStore();
      log(`黑话提取：${key} 新增 ${added} 条，更新 ${updated} 条`);
      if (researchCandidates.length) {
        maybeQueueSlangResearch(researchCandidates);
      }
    } catch (error) {
      const errMsg = String(error?.message ?? error);
      if (/turn 超时|timeout/i.test(errMsg)) {
        try { await api.stopSessionWork?.(sessionId); } catch {}
      } else if (/会话不存在|session.*not found|unknown session|404/i.test(errMsg)) {
        invalidateSlangLearnerSession();
      }
      log(`黑话提取失败 (${key}):`, errMsg);
    } finally {
      if (isAgyBackend && sessionId) {
        try { api.rotateSessionConversation?.(sessionId, 'slang_stateless_reset'); } catch {}
      }
    }
  }

  function maybeQueueSlangExtraction(key) {
    const cfg = getCfg();
    if (cfg.slang?.enabled !== true || cfg.slang?.autoExtract !== true) return;
    if (!getDshReady()) return;
    const cooldown = Number(cfg.slang?.extractCooldownMs ?? 1_800_000);
    const last = slangExtractionCooldowns.get(key) ?? 0;
    if (Date.now() - last < cooldown) return;
    const messages = slangWindows.get(key) ?? [];
    const min = normalizeSlangExtractMinMessages(cfg.slang?.extractMinMessages);
    if (messages.length < min) return;
    slangExtractionCooldowns.set(key, Date.now());
    queueSlangTask(() => runSlangExtraction(key));
  }

  function feedSlangWindow(key, sender, plainContent) {
    const cfg = getCfg();
    if (cfg.slang?.enabled === false) return;
    if (!key || !plainContent || typeof plainContent !== 'string') return;
    const text = plainContent.trim();
    if (!text || text.startsWith('/')) return;
    if (/进入角色扮演|退出角色扮演|切换角色|设置角色|改角色|换角色|关闭角色扮演|开启角色扮演/.test(text)) return;
    if (!slangWindows.has(key)) slangWindows.set(key, []);
    const win = slangWindows.get(key);
    win.push({ sender: String(sender || '未知'), text: truncateText(text, 200), time: Date.now() });
    const limit = Math.max(80, normalizeSlangExtractMinMessages(cfg.slang?.extractMinMessages));
    if (win.length > limit) win.splice(0, win.length - limit);
    maybeQueueSlangExtraction(key);
  }

  function allowSlangSubmit(key) {
    const now = Date.now();
    const arr = (slangSubmitTimes.get(key) ?? []).filter((t) => now - t < 60 * 60 * 1000);
    const recentMinute = arr.filter((t) => now - t < 60 * 1000).length;
    const MAX_PER_MINUTE = 2;
    const MAX_PER_HOUR = 10;
    if (recentMinute >= MAX_PER_MINUTE || arr.length >= MAX_PER_HOUR) return false;
    arr.push(now);
    slangSubmitTimes.set(key, arr);
    return true;
  }

  function publicSlangEntry(e) {
    return {
      id: e?.id ?? '',
      content: e?.content ?? '',
      meaning: e?.meaning ?? '',
      usage: e?.usage ?? '',
      example: e?.example ?? '',
      risk: e?.risk ?? '',
      status: e?.status ?? SLANG_STATUS.CANDIDATE,
      source: e?.source ?? 'ai',
      count: Number(e?.count) || 0,
      goodCount: Number(e?.goodCount) || 0,
      coldCount: Number(e?.coldCount) || 0,
      updatedAt: e?.updatedAt ?? '',
    };
  }

  function recordSlangUsedOnSendV2(key, st, sentList) {
    const cfg = getCfg();
    if (cfg.slang?.enabled === false || !st || !Array.isArray(sentList) || !sentList.length) return 0;
    const joined = sentList.map((x) => String(x ?? '')).join('\n').toLowerCase();
    if (!joined.trim()) return 0;
    const matchedIds = [];
    for (const e of getSlangEntries() || []) {
      if (!e || e.status !== SLANG_STATUS.CONFIRMED) continue;
      const term = String(e.content ?? '').trim().toLowerCase();
      if (term.length < 2 || !slangScopeVisible(e.scope, key)) continue;
      if (joined.includes(term)) {
        matchedIds.push(e.id || e.content);
        if (matchedIds.length >= 6) break;
      }
    }
    if (matchedIds.length > 0) {
      st.lastUsedSlang = { ids: matchedIds, at: Date.now() };
    }
    return matchedIds.length;
  }

  function observeIncomingSlangReactionV2(key, st, incomingText) {
    const cfg = getCfg();
    if (cfg.slang?.enabled === false || !st?.lastUsedSlang) return '';
    const prev = st.lastUsedSlang;
    st.lastUsedSlang = null;
    if (!Array.isArray(prev.ids) || !prev.ids.length) return '';
    if (Date.now() - (Number(prev.at) || 0) > 10 * 60_000) return '';
    const reaction = evaluateSlangReaction(incomingText);
    if ((reaction === 'good' || reaction === 'cold') && applySlangReactionFeedback(getSlangEntries(), prev.ids, reaction) > 0) {
      saveSlangStore();
      log(`[slang-feedback] ${key} 黑话接梗反馈=${reaction} (ids=${prev.ids.join(',')})`);
    }
    return reaction;
  }

  function scoreSlangQueryMatch(entry, q) {
    if (!q) return 1;
    const content = String(entry?.content ?? '').toLowerCase();
    const meaning = String(entry?.meaning ?? '').toLowerCase();
    const usage = String(entry?.usage ?? '').toLowerCase();
    const example = String(entry?.example ?? '').toLowerCase();
    if (content === q) return 5;
    if (content.startsWith(q)) return 4;
    if (content.includes(q)) return 3;
    if (content.length >= 2 && q.includes(content)) return 2;
    if (meaning.includes(q) || usage.includes(q) || example.includes(q)) return 1;
    return 0;
  }

  function confirmedSlangListV2(currentKey, opts = undefined) {
    const cfg = getCfg();
    const isExplicitSearch = Boolean(
      opts && typeof opts === 'object'
      && (Object.prototype.hasOwnProperty.call(opts, 'query') || Object.prototype.hasOwnProperty.call(opts, 'limit')),
    );
    if (isExplicitSearch) {
      const q = String(opts.query ?? '').trim().toLowerCase();
      const max = Math.max(1, Math.min(500, Number(opts.limit) || 200));
      return getSlangEntries()
        .map((e, idx) => ({ e, idx, score: scoreSlangQueryMatch(e, q) }))
        .filter(({ e, score }) => e && e.status === SLANG_STATUS.CONFIRMED && e.content && e.meaning && slangScopeVisible(e.scope, currentKey) && score > 0)
        .sort((a, b) => b.score - a.score
          || (Number(b.e.count) || 0) - (Number(a.e.count) || 0)
          || String(b.e.updatedAt ?? '').localeCompare(String(a.e.updatedAt ?? ''))
          || b.idx - a.idx)
        .slice(0, max)
        .map(({ e }) => publicSlangEntry(e));
    }
    const injectMax = Math.max(1, Math.min(30, Number(cfg.slang?.injectMax) || 8));
    const promptOpts = opts && typeof opts === 'object' ? opts : {};
    return selectConfirmedSlangForPrompt(getSlangEntries(), injectMax, currentKey, promptOpts)
      .map((e) => publicSlangEntry(e));
  }

  function withSlangContext(promptText, currentKey = '', opts = undefined) {
    const cfg = getCfg();
    const currentMode = getCurrentMode();
    const now = new Date();
    const timeLine = `【当前时间】${now.toLocaleString('zh-CN', { hour12: false })}（${Intl.DateTimeFormat().resolvedOptions().timeZone}）`;
    const parts = [timeLine];
    if (currentMode === 'closed-agent' && currentKey === `private:${String(cfg.ownerQQ ?? '')}`) {
      const st = getSocialV2State(currentKey);
      parts.push(`【私聊媒体工具】key="${currentKey}"；【会话令牌】${st.agentToken}。查看或发送收藏表情时必须带上此 key 和 token；仅限当前管理员私聊。`);
    }
    if (cfg.slang?.enabled !== false) {
      const hasExplicitCtx = Boolean(opts && typeof opts === 'object' && Object.prototype.hasOwnProperty.call(opts, 'contextQuery'));
      const contextQuery = hasExplicitCtx ? String(opts.contextQuery ?? '') : String(promptText ?? '');
      const block = buildSlangContext(getSlangEntries(), cfg.slang?.injectMax ?? 8, currentKey, {
        contextQuery,
        ...(opts && typeof opts === 'object' && typeof opts.rng === 'function' ? { rng: opts.rng } : {}),
        ...(opts && typeof opts === 'object' && opts.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
      });
      if (block) parts.push(block);
    }
    return parts.join('\n\n') + '\n\n' + promptText;
  }

  return {
    saveSlangStore,
    queueSlangTask,
    ensureSlangLearnerSession,
    invalidateSlangLearnerSession,
    waitLearnerTurn,
    runSlangExtraction,
    maybeQueueSlangExtraction,
    feedSlangWindow,
    allowSlangSubmit,
    publicSlangEntry,
    confirmedSlangListV2,
    withSlangContext,
    recordSlangUsedOnSendV2,
    observeIncomingSlangReactionV2,
  };
}
