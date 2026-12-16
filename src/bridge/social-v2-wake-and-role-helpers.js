import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { expandRoleMacros, extractRoleMetadata, synthesizeFallbackRoleAnchor } from '../role-card.js';

const WAKE_TRIGGER_KEYS = Object.freeze([
  'atMention',
  'nameMention',
  'speakerIds',
  'keywords',
  'question',
  'poke',
  'anyMessage',
  'probability',
]);

const EXPLICIT_END_RE = /(?:不聊了|不说了|晚安|睡了|先睡了|下了|先下了|拜拜|再见|走了|先走|撤了|去忙|忙了|下次再聊|下次聊|散了吧|结束|就到这|先这样|就这样吧|886|88|睡觉了|下班了|去洗澡|去吃饭了)/i;

export function createWakeAndRoleHelpers({
  ROLES_DIR,
  ROLE_STATE_FILE,
  ROLE_INJECT_FILE,
  SESSION_WAKE_PRESETS,
  getCfg,
  getSocialV2,
  seenForwardIds,
  forwardMediaRefs,
  getRoleInjectMaxChars,
  sanitizeForwardId,
  canonicalV2Key,
  parsePlatformKey,
  resolveSessionPlatform,
  normalizeOwnerProactiveState,
  rememberAgentToken,
  saveSocialV2State,
  cancelReplyCheckV2,
  cancelProactiveCheckV2,
  scheduleProactiveCheckV2,
  setupSleepTimerV2,
  selectHybridMemories,
  sanitizeUntrustedText,
  readRoleState,
  resolveSessionRole,
  sanitizeRoleName,
  selectRoleText,
  truncateText,
  atomicWriteJson,
}) {
  const FORWARD_MEDIA_TTL_MS = 10 * 60 * 1000;
  const MAX_FORWARD_MEDIA_REFS = 1000;

  function rememberSeenForwardIds(key, forwardIds) {
    const safeForwardIds = (Array.isArray(forwardIds) ? forwardIds : []).map(sanitizeForwardId).filter(Boolean);
    if (!safeForwardIds.length || !key) return safeForwardIds;
    let set = seenForwardIds.get(key);
    if (!set) {
      set = new Set();
      seenForwardIds.set(key, set);
    }
    for (const fid of safeForwardIds) set.add(fid);
    if (set.size > 1000) {
      for (const old of set) {
        set.delete(old);
        if (set.size <= 1000) break;
      }
    }
    return safeForwardIds;
  }

  const ALLOWED_FORWARD_MEDIA_KINDS = new Set(['image', 'face', 'sticker', 'video', 'audio']);
  function normalizeForwardMediaKind(rawKind) {
    const k = String(rawKind ?? '').trim().toLowerCase();
    return ALLOWED_FORWARD_MEDIA_KINDS.has(k) ? k : 'image';
  }

  function forwardMediaKey(item) {
    if (!item || typeof item !== 'object') return '';
    const kind = normalizeForwardMediaKind(item.kind);
    const values = ['file', 'url', 'faceId', 'fileId'].map((name) => (item[name] == null ? '' : String(item[name])));
    if (!values.some(Boolean)) return '';
    if (values.some((v) => v.length > 8192)) return '';
    return JSON.stringify([kind, ...values]);
  }

  function rememberForwardMedia(key, messages) {
    const canonical = canonicalV2Key(key);
    if (!canonical) return;
    const now = Date.now();
    for (const [owner, refs] of forwardMediaRefs) {
      for (const [ref, record] of refs) if (record.until <= now) refs.delete(ref);
      if (!refs.size) forwardMediaRefs.delete(owner);
    }
    const refs = forwardMediaRefs.get(canonical) ?? new Map();
    for (const message of Array.isArray(messages) ? messages : []) {
      for (const item of message?.media ?? []) {
        const ref = forwardMediaKey(item);
        if (!ref) continue;
        const media = { kind: normalizeForwardMediaKind(item.kind) };
        for (const name of ['file', 'url', 'faceId', 'fileId', 'emojiId', 'summary']) {
          if (item[name] != null && String(item[name]) !== '') media[name] = String(item[name]);
        }
        refs.set(ref, { media, until: now + FORWARD_MEDIA_TTL_MS });
      }
    }
    while (refs.size > MAX_FORWARD_MEDIA_REFS) refs.delete(refs.keys().next().value);
    forwardMediaRefs.set(canonical, refs);
  }

  function normalizeSpeakerIdsV2(value) {
    if (value === undefined || value === null) return [];
    const rawList = Array.isArray(value) ? value : String(value).split(/[,，\s]+/);
    const seen = new Set();
    const clean = [];
    for (const v of rawList) {
      const s = String(v ?? '').trim();
      if (!/^[1-9]\d*$/.test(s)) continue;
      if (seen.has(s)) continue;
      seen.add(s);
      clean.push(s);
      if (clean.length >= 20) break;
    }
    return clean;
  }

  function pickWakeTriggersV2(source, fallback = {}) {
    const out = {};
    const src = source && typeof source === 'object' ? source : {};
    const fb = fallback && typeof fallback === 'object' ? fallback : {};
    for (const name of WAKE_TRIGGER_KEYS) {
      const value = Object.prototype.hasOwnProperty.call(src, name) ? src[name] : fb[name];
      if (value !== undefined) out[name] = value;
    }
    return out;
  }

  function findRawSessionWakeEntryV2(key) {
    const canonical = canonicalV2Key(key) || String(key ?? '').trim();
    if (!canonical) return null;
    const rawMap = getCfg().socialV2?.wake?.sessionWakeOverrides;
    if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return null;
    if (rawMap[canonical]) return rawMap[canonical];
    for (const [k, v] of Object.entries(rawMap)) {
      if ((canonicalV2Key(k) || k) === canonical) return v;
    }
    return null;
  }

  function resolveSessionWakeOverrideV2(key) {
    const rawEntry = findRawSessionWakeEntryV2(key);
    if (!rawEntry) return null;
    const preset = typeof rawEntry === 'string'
      ? rawEntry.trim()
      : String(rawEntry?.preset || '').trim();
    if (!preset || !Object.hasOwn(SESSION_WAKE_PRESETS, preset)) return null;
    return { preset, ...SESSION_WAKE_PRESETS[preset] };
  }

  function applySessionWakePresetToConfig(baseWake, ovSpec, globalWake = {}) {
    if (!ovSpec) return baseWake;
    const globalKw = Array.isArray(globalWake.recommendedKeywords) ? globalWake.recommendedKeywords.map(String) : [];
    return {
      ...baseWake,
      mode: ovSpec.mode === 'active' ? 'active' : 'diving',
      infinite: true,
      sleepUntil: null,
      triggers: {
        ...(baseWake.triggers || {}),
        atMention: ovSpec.atMention === true,
        nameMention: ovSpec.nameMention === true,
        speakerIds: Array.isArray(baseWake.triggers?.speakerIds) ? baseWake.triggers.speakerIds : [],
        keywords: ovSpec.keywordsFromGlobal ? globalKw : [],
        question: ovSpec.question === true,
        poke: ovSpec.poke === true,
        anyMessage: ovSpec.anyMessage === true,
        probability: Math.min(1, Math.max(0, Number(ovSpec.probability) || 0)),
      },
      confirmedBy: 'session_preset_admin',
      presetLocked: ovSpec.preset,
    };
  }

  function defaultWakeConfigV2(key = '') {
    const w = getCfg().socialV2?.wake ?? {};
    const defaultMode = w.defaultMode === 'active' ? 'active' : 'diving';
    const base = {
      mode: defaultMode,
      infinite: true,
      sleepUntil: null,
      triggers: {
        atMention: w.recommendedAtMention !== false,
        nameMention: w.recommendedNameMention !== false,
        speakerIds: [],
        keywords: Array.isArray(w.recommendedKeywords) ? w.recommendedKeywords.map(String) : [],
        question: w.recommendedQuestion !== false,
        poke: w.recommendedPoke !== false,
        anyMessage: defaultMode === 'active',
        probability: Math.min(1, Math.max(0, Number(w.recommendedProbability) || 0)),
      },
      batchWindowMs: Math.max(1000, Number(w.batchWindowMs) || 8000),
      directBatchWindowMs: Math.max(300, Math.min(8000, Number(w.directBatchWindowMs) || 1500)),
      lastWakeAt: 0,
      wakeCount: 0,
      noActionCount: 0,
      confirmedAt: 0,
      confirmedBy: 'default',
    };
    const ov = key ? resolveSessionWakeOverrideV2(key) : null;
    return ov ? applySessionWakePresetToConfig(base, ov, w) : base;
  }

  const RUNTIME_AUTO_CONFIRMED_BY = new Set([
    '',
    'default',
    'mark_read',
    'send_message_through_seq',
    'send_poke_through_seq',
    'speak_through_seq',
    'send_message_hidden_tag_skip',
  ]);

  function isFollowingGlobalWakeDefaultV2(wc) {
    if (!wc || typeof wc !== 'object') return true;
    const by = String(wc.confirmedBy || 'default').trim();
    if (RUNTIME_AUTO_CONFIRMED_BY.has(by)) return true;
    // 无独立 sessionWakeOverrides 残留的旧锁定标记应自动回归全局默认
    if (by === 'session_preset_admin') return true;
    // 开启「锁定档位」时，AI 回合末调用的 set_wake_config 同样应跟随控制台全局唤醒参数同步
    if (by === 'set_wake_config' && getCfg().socialV2?.wake?.lockAgentWakeOverride !== false) return true;
    return false;
  }

  function refreshDefaultWakeConfigV2(st, key = '') {
    if (!st || !st.wakeConfig) return false;
    const old = st.wakeConfig;
    const keptMaxWakePerHour = Number(old.maxWakePerHour) > 0
      ? Math.min(200, Math.round(Number(old.maxWakePerHour)))
      : 0;
    const ov = key ? resolveSessionWakeOverrideV2(key) : null;
    if (ov) {
      const defOv = defaultWakeConfigV2(key);
      st.wakeConfig = {
        ...defOv,
        ...(keptMaxWakePerHour > 0 ? { maxWakePerHour: keptMaxWakePerHour } : {}),
        lastWakeAt: old.lastWakeAt || 0,
        wakeCount: old.wakeCount || 0,
        noActionCount: old.noActionCount || 0,
        confirmedAt: old.confirmedAt || Date.now(),
      };
      return true;
    }
    if (!isFollowingGlobalWakeDefaultV2(old)) {
      const w = getCfg().socialV2?.wake ?? {};
      old.batchWindowMs = Math.max(1000, Number(w.batchWindowMs) || 8000);
      old.directBatchWindowMs = Math.max(300, Math.min(8000, Number(w.directBatchWindowMs) || 1500));
      return false;
    }
    const def = defaultWakeConfigV2();
    st.wakeConfig = {
      ...def,
      ...(keptMaxWakePerHour > 0 ? { maxWakePerHour: keptMaxWakePerHour } : {}),
      lastWakeAt: old.lastWakeAt || 0,
      wakeCount: old.wakeCount || 0,
      noActionCount: old.noActionCount || 0,
      confirmedAt: old.confirmedAt || 0,
      confirmedBy: 'default',
    };
    return true;
  }

  function refreshAllDefaultWakeConfigsV2() {
    let changed = false;
    for (const [key, st] of getSocialV2().conversations.entries()) {
      if (refreshDefaultWakeConfigV2(st, key)) changed = true;
    }
    if (changed) saveSocialV2State();
    return changed;
  }

  function applySessionWakeOverrideNowV2(key) {
    const canonical = canonicalV2Key(key);
    if (!canonical) return false;
    const st = getSocialV2().conversations.get(canonical);
    if (!st) return false;
    const ov = resolveSessionWakeOverrideV2(canonical);
    const old = st.wakeConfig || {};
    const keptMaxWakePerHour = ov && Number(old.maxWakePerHour) > 0
      ? Math.min(200, Math.round(Number(old.maxWakePerHour)))
      : 0;
    st.wakeConfig = {
      ...defaultWakeConfigV2(canonical),
      ...(keptMaxWakePerHour > 0 ? { maxWakePerHour: keptMaxWakePerHour } : {}),
      lastWakeAt: old.lastWakeAt || 0,
      wakeCount: old.wakeCount || 0,
      noActionCount: 0,
      confirmedAt: Date.now(),
    };
    if (ov?.preset === 'at_only') {
      if (st.sleepTimer) {
        clearTimeout(st.sleepTimer);
        st.sleepTimer = null;
      }
      cancelReplyCheckV2(canonical);
      cancelProactiveCheckV2(canonical);
      if (Array.isArray(st.pendingWakeReasons)) {
        st.pendingWakeReasons = st.pendingWakeReasons.filter((e) => e?.reason === 'atMention' || e?.reason === 'fact_check');
        if (st.pendingWakeReasons.length === 0 && st.pendingWakeTimer) {
          clearTimeout(st.pendingWakeTimer);
          st.pendingWakeTimer = null;
        }
      }
    }
    if (ov?.proactiveDisabled && st.proactiveTimer) {
      clearTimeout(st.proactiveTimer);
      st.proactiveTimer = null;
    } else if (!ov?.proactiveDisabled) {
      scheduleProactiveCheckV2(canonical);
    }
    saveSocialV2State();
    return true;
  }

  function hasExplicitEndV2(st) {
    const recent = Array.isArray(st?.recentMessages) ? st.recentMessages : [];
    const last = [...recent].reverse().find((m) => m && !m.isSelf);
    if (!last) return false;
    return EXPLICIT_END_RE.test(String(last.tail || last.plain || last.text || ''));
  }

  function isSleepingConfigV2(wc) {
    if (!wc) return false;
    if (wc.mode === 'active' || wc.triggers?.anyMessage) return false;
    return true;
  }

  function computeWakeSafetyV2(wc) {
    const tr = wc?.triggers || {};
    const hard = wc?.mode === 'active' || tr.anyMessage || tr.atMention || tr.nameMention || tr.question || tr.poke ||
      (Array.isArray(tr.keywords) && tr.keywords.length > 0) ||
      normalizeSpeakerIdsV2(tr.speakerIds).length > 0;
    const timed = !wc?.infinite && wc?.sleepUntil && Date.parse(wc.sleepUntil) > Date.now();
    const soft = Number(tr.probability) > 0;
    const guaranteed = hard || timed || soft;
    const confirmedNum = Number(wc?.confirmedAt);
    const stale = !wc?.confirmedAt || !Number.isFinite(confirmedNum) || Date.now() - confirmedNum > 24 * 60 * 60 * 1000;
    return { hard, timed, soft, guaranteed, stale };
  }

  function findSocialV2StateReadOnly(rawKey) {
    const socialV2 = getSocialV2();
    const canonical = canonicalV2Key(rawKey);
    if (!canonical) return null;
    if (canonical === 'desktop:pet') return socialV2.conversations.get('desktop:pet') || null;
    const parsed = parsePlatformKey(canonical);
    if (!parsed) return socialV2.conversations.get(canonical) || null;
    const bareKey = `${parsed.kind}:${parsed.id}`;
    if (parsed.explicit) {
      const exact = socialV2.conversations.get(canonical);
      if (exact) return exact;
      if (parsed.platform === 'qq' && !socialV2.conversations.has(`wechat:${bareKey}`)) {
        const resolved = resolveSessionPlatform(bareKey);
        if (!resolved?.ambiguous && (!resolved?.ok || resolved.platform === 'qq')) {
          return socialV2.conversations.get(bareKey) || null;
        }
      }
      return null;
    }
    const resolved = resolveSessionPlatform(bareKey);
    if (resolved?.ambiguous) return null;
    if (resolved?.ok && resolved.key) {
      const hit = socialV2.conversations.get(resolved.key);
      if (hit) return hit;
      if (resolved.platform === 'qq') return socialV2.conversations.get(bareKey) || null;
      return null;
    }
    const hasQq = socialV2.conversations.has(`qq:${bareKey}`);
    const hasWx = socialV2.conversations.has(`wechat:${bareKey}`);
    if (hasQq && hasWx) return null;
    if (hasQq) return socialV2.conversations.get(`qq:${bareKey}`) || null;
    if (hasWx) return null;
    return socialV2.conversations.get(bareKey) || null;
  }

  function getSocialV2State(key) {
    const socialV2 = getSocialV2();
    const canonical = canonicalV2Key(key);
    if (!canonical) {
      const err = new Error(`无效的会话 key：${String(key ?? '')}`);
      err.statusCode = 400;
      throw err;
    }
    key = canonical;
    const parsedStKey = parsePlatformKey(key);
    if (parsedStKey && !parsedStKey.explicit) {
      const resolvedPlat = resolveSessionPlatform(key);
      if (resolvedPlat?.ok && resolvedPlat.key) {
        key = resolvedPlat.key;
      } else if (socialV2.conversations.has(`qq:${key}`) && !socialV2.conversations.has(`wechat:${key}`)) {
        key = `qq:${key}`;
      }
    }
    let st = socialV2.conversations.get(key);
    if (!st) {
      st = {
        wakeConfig: defaultWakeConfigV2(key),
        recentMessages: [],
        unread: [],
        lastWakeReason: '',
        lastAiReplyAt: 0,
        lastActionAt: 0,
        agentToken: crypto.randomBytes(16).toString('hex'),
        bootstrapSent: false,
        wakeTimes: [],
        sendTimes: [],
        stickerCollectTimes: [],
        pendingWakeTimer: null,
        pendingWakeFirstAt: 0,
        pendingWakeDeadlineAt: 0,
        pendingWakeImmediateDeadlineAt: 0,
        sleepTimer: null,
        replyCheckTimer: null,
        proactiveTimer: null,
        ownerWakeUpTimer: null,
        ownerProactive: normalizeOwnerProactiveState(),
        rateLimitRetryTimer: null,
        lastIncomingAt: 0,
        preSleepWaitSatisfiedAt: 0,
        preSleepWaitObservedAt: 0,
        preSleepWaitAccumMs: 0,
        lastUnreadSeq: 0,
        lastReadThroughSeq: 0,
        modelSeenSeqs: new Set(),
        activeTopics: [],
        pendingThoughts: [],
        memberImpressions: {},
        mutedUntil: 0,
        postMuteWaitExplicitAt: false,
      };
      rememberAgentToken(key, st.agentToken);
      socialV2.conversations.set(key, st);
      scheduleProactiveCheckV2(key);
      setupSleepTimerV2(key);
    }
    return st;
  }

  function extractContextQueryV2(st) {
    if (!st) return '';
    const unreadTexts = (Array.isArray(st.unread) ? st.unread : [])
      .slice(-8)
      .map((m) => `${m?.sender || ''} ${m?.plain || m?.text || ''}`);
    const recentTexts = (Array.isArray(st.recentMessages) ? st.recentMessages : [])
      .slice(-4)
      .map((m) => `${m?.sender || ''} ${m?.plain || m?.text || ''}`);
    return [...unreadTexts, ...recentTexts].join(' ').slice(0, 600);
  }

  function formatMemoryV2(st, contextQuery = '', shortHistory = null) {
    if (!st) return '';
    const queryStr = String(contextQuery || extractContextQueryV2(st) || '').trim();
    const lines = [];
    // 先沿用原来的筛选、排序和净化；仅裁掉排序靠后的非置顶历史，保留整行。
    const omit = shortHistory ? new Set() : null;
    const topics = Array.isArray(st.activeTopics) ? st.activeTopics.filter((t) => t && t.text) : [];
    if (topics.length) {
      const pickedTopics = selectHybridMemories(topics, {
        queryText: queryStr,
        limit: 8,
        getText: (t) => `${t.text} ${t.pendingQuestion || ''}`,
        isPinned: () => false,
        getTime: (t) => Number(t.lastMentionAt) || 0,
      });
      lines.push('【进行中的话题】');
      let staleCount = 0;
      for (const t of pickedTopics) {
        const ago = t.lastMentionAt ? Math.round((Date.now() - t.lastMentionAt) / 60000) : 0;
        const stale = t.lastMentionAt && Date.now() - Number(t.lastMentionAt) > 2 * 60 * 60 * 1000 ? '（已搁置）' : '';
        if (omit && stale && !t.pendingQuestion && !t.pinned && ++staleCount > 1) omit.add(lines.length);
        lines.push(`- ${sanitizeUntrustedText(t.text)}${stale}（${ago > 0 ? ago + '分钟前' : '刚刚'}）${t.pendingQuestion ? `；待追问：${sanitizeUntrustedText(t.pendingQuestion)}` : ''}`);
      }
    }
    const thoughts = Array.isArray(st.pendingThoughts) ? st.pendingThoughts.filter((t) => t && t.text && (!t.expiresAt || Date.now() < t.expiresAt)) : [];
    if (thoughts.length) {
      const pickedThoughts = selectHybridMemories(thoughts, {
        queryText: queryStr,
        limit: 8,
        getText: (t) => `${t.text} ${t.motivation || ''}`,
        isPinned: () => false,
        getTime: (t) => Number(t.createdAt || 0),
      });
      lines.push('【你想说但还没说的】');
      for (const t of pickedThoughts) {
        lines.push(`- ${sanitizeUntrustedText(t.text)}${t.motivation ? `（${sanitizeUntrustedText(t.motivation)}）` : ''}`);
      }
    }
    const impressions = st.memberImpressions && typeof st.memberImpressions === 'object' ? st.memberImpressions : {};
    const names = Object.keys(impressions);
    if (names.length) {
      const activeSenders = new Set(
        [...(Array.isArray(st.unread) ? st.unread : []), ...(Array.isArray(st.recentMessages) ? st.recentMessages.slice(-6) : [])]
          .map((m) => String(m?.sender || '').trim())
          .filter(Boolean),
      );
      const impItems = names.map((name) => {
        const im = impressions[name] || {};
        const traits = Array.isArray(im.traits) ? im.traits : [];
        return {
          name,
          im,
          traits,
          activeNow: activeSenders.has(name),
          updatedAt: Number(im.updatedAt || im.interactionCount || 0),
        };
      });
      const pickedImps = selectHybridMemories(impItems, {
        queryText: queryStr,
        limit: 10,
        getText: (it) => `${it.name} ${it.traits.join(' ')}`,
        isPinned: (it) => it.activeNow,
        getTime: (it) => it.updatedAt,
      });
      lines.push('【对群友的印象】');
      let inactiveCount = 0;
      const currentUid = shortHistory ? String(st.unread?.[0]?.userId || '') : '';
      for (const it of pickedImps) {
        if (omit && !it.activeNow && !it.im.pinned && !it.im.isOwner && it.name !== currentUid
            && String(it.im.userId ?? '') !== currentUid && ++inactiveCount > 1) omit.add(lines.length);
        lines.push(`- ${sanitizeUntrustedText(it.name)}：${it.traits.length ? sanitizeUntrustedText(it.traits.join('、')) : '暂无记录'}（互动 ${Number(it.im.interactionCount) || 0} 次）`);
      }
    }
    if (omit?.size) shortHistory.text = lines.filter((_, i) => !omit.has(i)).join('\n');
    return lines.join('\n');
  }

  let roleHintCache = { key: '', raw: '' };

  function roleRawContent(roleNameOverride = undefined) {
    try {
      const targetRole = roleNameOverride !== undefined ? roleNameOverride : readRoleState().role;
      if (!targetRole) return '';
      const safeName = sanitizeRoleName(targetRole);
      if (!safeName || safeName.includes('..')) return '';
      const roleFile = path.join(ROLES_DIR, safeName + '.md');
      const resolved = path.resolve(roleFile);
      if (!resolved.startsWith(path.resolve(ROLES_DIR) + path.sep)) return '';
      if (!fs.existsSync(resolved)) return '';
      const stateStat = fs.existsSync(ROLE_STATE_FILE) ? fs.statSync(ROLE_STATE_FILE) : { mtimeMs: 0, size: 0 };
      const roleStat = fs.statSync(roleFile);
      const cacheKey = `${safeName}:${stateStat.mtimeMs}:${stateStat.size}:${roleStat.mtimeMs}:${roleStat.size}`;
      if (roleHintCache.key === cacheKey) return roleHintCache.raw;
      const raw = fs.readFileSync(roleFile, 'utf8');
      roleHintCache = { key: cacheKey, raw };
      return raw;
    } catch {
      return '';
    }
  }

  function resolveRoleMacroVars(sessionKey = null, targetRole = '', rawContent = '') {
    const meta = extractRoleMetadata(rawContent, targetRole);
    const charName = meta.name || targetRole || '猫猫';
    const cfgObj = typeof getCfg === 'function' ? getCfg() : {};
    const explicitUser = String(cfgObj?.role?.userName || '').trim();
    if (explicitUser) return { charName, userName: explicitUser, meta };
    let userName = '';
    if (sessionKey) {
      const st = findSocialV2StateReadOnly(sessionKey);
      const pool = [
        ...(Array.isArray(st?.unread) ? st.unread : []),
        ...(Array.isArray(st?.recentMessages) ? st.recentMessages.slice(-6) : []),
      ];
      for (let i = pool.length - 1; i >= 0; i -= 1) {
        const m = pool[i];
        if (!m || m.isSelf) continue;
        const sName = String(m.sender || '').trim();
        if (sName && !/^\d{4,}$/.test(sName)) {
          userName = sName;
          break;
        }
      }
      if (!userName) {
        userName = String(sessionKey).includes('private:') ? '主人' : '你';
      }
    } else {
      userName = '主人';
    }
    return { charName, userName, meta };
  }

  function roleHintForMode(mode, roleNameOverride = undefined, sessionKey = null) {
    const targetRole = roleNameOverride !== undefined ? roleNameOverride : readRoleState().role;
    const raw = roleRawContent(roleNameOverride);
    if (!raw) return '';
    const { charName, userName } = resolveRoleMacroVars(sessionKey, String(targetRole || ''), raw);
    const selected = selectRoleText(raw, mode, { charName, userName });
    if (!selected) return '';
    const maxChars = getRoleInjectMaxChars();
    return selected.length > maxChars ? truncateText(selected, maxChars) : selected;
  }

  function resolveRoleAnchorText(roleNameOverride = undefined, sessionKey = null) {
    const targetRole = roleNameOverride !== undefined ? roleNameOverride : readRoleState().role;
    const raw = roleRawContent(roleNameOverride);
    if (!raw) return '';
    const { charName, userName, meta } = resolveRoleMacroVars(sessionKey, String(targetRole || ''), raw);
    const baseAnchor = meta.anchor || synthesizeFallbackRoleAnchor(raw, String(targetRole || ''));
    if (!baseAnchor) return '';
    return expandRoleMacros(baseAnchor, { charName, userName });
  }

  function currentRoleHint(key = null) {
    const targetRole = key ? resolveSessionRole(key) : readRoleState().role;
    return roleHintForMode('v1', targetRole, key);
  }

  function isCjkLikeChar(ch) {
    if (!ch) return false;
    const code = ch.codePointAt(0);
    return (
      (code >= 0x4E00 && code <= 0x9FFF) ||
      (code >= 0x3400 && code <= 0x4DBF) ||
      (code >= 0xF900 && code <= 0xFAFF) ||
      (code >= 0x3000 && code <= 0x303F)
    );
  }

  function convertExampleSpacesToComma(line) {
    const chars = Array.from(String(line ?? ''));
    const NO_REPLACE = new Set(['/', '\\', '(', ')', '[', ']', '{', '}', '"', "'", '<', '>', '|', '&', '=', ':', ';', ',', '.', '。', '，', '、']);
    let out = '';
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      if (ch === ' ' || ch === '\t') {
        const prev = chars[i - 1];
        const next = chars[i + 1];
        const prevCjk = !!prev && isCjkLikeChar(prev);
        const nextCjk = !!next && isCjkLikeChar(next);
        const prevBlocked = !!prev && NO_REPLACE.has(prev);
        const nextBlocked = !!next && NO_REPLACE.has(next);
        if ((prevCjk || nextCjk) && !prevBlocked && !nextBlocked) {
          out += '，';
          continue;
        }
      }
      out += ch;
    }
    return out;
  }

  function findCjkSpaceWarning(messages) {
    const bad = [];
    for (let i = 0; i < (messages || []).length; i++) {
      const chars = Array.from(String(messages[i] ?? ''));
      for (let j = 0; j < chars.length; j++) {
        const ch = chars[j];
        if (ch !== ' ' && ch !== '\t') continue;
        const prev = chars[j - 1];
        const next = chars[j + 1];
        if (prev && next && isCjkLikeChar(prev) && isCjkLikeChar(next)) {
          bad.push(i + 1);
          break;
        }
      }
    }
    if (!bad.length) return null;
    const list = [...new Set(bad)];
    const label = list.length === 1 ? `第 ${list[0]} 条` : `第 ${list.join('、')} 条`;
    return `${label}消息内部有中文空格，真人一般不这么打；可删掉空格用标点，或拆成数组多条。`;
  }

  function findSplitBoundaryWarning(messages) {
    if (!Array.isArray(messages) || messages.length <= 1) return null;
    const INCOMPLETE_TAIL_RE = /(?:的|了|吗|呢|吧|啊|呀|嘛|是|在|把|被|让|给|从|对|向|和|与|或|而|但|然|就|都|还|又|也|很|太|最|更|不|没|有|这|那|哪|啥|什么|怎么|为什么|因为|所以|但是|然后|我|你|他|她|它)$/;
    const COMPLETE_SHORT = new Set(['好的', '行了', '算了', '知道了', '可以了', '没事了', '走了', '睡了', '来了', '懂了', '明白了', '抱歉', '没事', '好吧', '行吧', '算了吧', '好', '行', '嗯', '哦']);
    const bad = [];
    for (let i = 0; i < messages.length - 1; i++) {
      const prev = String(messages[i] ?? '').trim();
      const next = String(messages[i + 1] ?? '').trim();
      if (!prev || !next || COMPLETE_SHORT.has(prev)) continue;
      const nextStartsCjk = isCjkLikeChar(Array.from(next)[0]);
      const nonTerminalPunct = /[,，、；;:：]$/.test(prev);
      const incompleteTail = nextStartsCjk && prev.length >= 3 && INCOMPLETE_TAIL_RE.test(prev);
      if (nonTerminalPunct || incompleteTail) {
        bad.push(`${i + 1}、${i + 2}`);
      }
    }
    if (!bad.length) return null;
    return `第 ${bad.join('，')} 条之间像是把同一句话拆开了；如果两条拼起来才完整，请合并成一条，或把断点移到完整句子的边界。`;
  }

  function roleCardSignature(roleNameOverride = undefined) {
    const targetRole = roleNameOverride !== undefined ? roleNameOverride : readRoleState().role;
    if (!targetRole) return '';
    const safeName = sanitizeRoleName(targetRole);
    if (!safeName) return '';
    try {
      const st = fs.statSync(path.join(ROLES_DIR, safeName + '.md'));
      return `${safeName}:${Math.round(st.mtimeMs)}:${st.size}`;
    } catch {
      return `${safeName}:missing`;
    }
  }

  let roleInjectMap = null;
  function roleInjectStore() {
    if (roleInjectMap) return roleInjectMap;
    try { roleInjectMap = JSON.parse(fs.readFileSync(ROLE_INJECT_FILE, 'utf8')) || {}; }
    catch { roleInjectMap = {}; }
    return roleInjectMap;
  }

  let roleInjectSaveTimer = null;
  function flushRoleInjectStoreSync() {
    if (roleInjectSaveTimer) {
      clearTimeout(roleInjectSaveTimer);
      roleInjectSaveTimer = null;
    }
    try {
      atomicWriteJson(ROLE_INJECT_FILE, roleInjectMap ?? {});
    } catch {}
  }

  function saveRoleInjectStore({ immediate = false } = {}) {
    if (immediate) {
      flushRoleInjectStoreSync();
      return;
    }
    if (roleInjectSaveTimer) return;
    roleInjectSaveTimer = setTimeout(() => {
      roleInjectSaveTimer = null;
      flushRoleInjectStoreSync();
    }, 250);
    roleInjectSaveTimer.unref?.();
  }

  globalThis.__qqCatFlushRoleInjectStore = () => {
    if (roleInjectSaveTimer) flushRoleInjectStoreSync();
  };

  return {
    WAKE_TRIGGER_KEYS,
    rememberSeenForwardIds,
    forwardMediaKey,
    rememberForwardMedia,
    normalizeSpeakerIdsV2,
    pickWakeTriggersV2,
    findRawSessionWakeEntryV2,
    resolveSessionWakeOverrideV2,
    applySessionWakePresetToConfig,
    defaultWakeConfigV2,
    refreshDefaultWakeConfigV2,
    refreshAllDefaultWakeConfigsV2,
    applySessionWakeOverrideNowV2,
    hasExplicitEndV2,
    isSleepingConfigV2,
    computeWakeSafetyV2,
    findSocialV2StateReadOnly,
    getSocialV2State,
    extractContextQueryV2,
    formatMemoryV2,
    roleRawContent,
    roleHintForMode,
    resolveRoleAnchorText,
    currentRoleHint,
    isCjkLikeChar,
    convertExampleSpacesToComma,
    findCjkSpaceWarning,
    findSplitBoundaryWarning,
    roleCardSignature,
    roleInjectStore,
    saveRoleInjectStore,
  };
}
