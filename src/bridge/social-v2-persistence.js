/**
 * Social V2 状态持久化与初始提示词存储引擎 (src/bridge/social-v2-persistence.js)
 *
 * 从 src/bridge.js 渐进剥离：
 * - runtime.db WAL 主读恢复 + 裸 key 跨平台隔离 + social-v2.json 异步工作线程落盘
 * - state/initial-prompts.json 会话首次唤醒环境提示词读写与损坏只读降级
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import {
  parsePlatformKey,
  resolveLegacyBareKey,
  isPrivateSessionKey,
} from '../platform-key.js';
import { normalizeOwnerProactiveState } from '../owner-proactive.js';
import { sanitizeForwardId } from '../forward.js';
import { truncateText } from '../md-to-plain.js';
import { createAsyncAtomicJsonWriter } from '../v2-hybrid-speedup.js';
import { recordSoftError } from '../runtime-error-telemetry.js';

export function createSocialV2Persistence({
  cfg,
  socialV2,
  socialV2File,
  initialPromptsFile,
  runtimeDb,
  slowWorkerPool,
  seenForwardIds,
  sessionTransportMap,
  qqEntityIds,
  wechatEntityIds,
  seedContactsCacheFromDisk,
  readJsonSafe,
  atomicWriteJson,
  canonicalV2Key,
  defaultWakeConfigV2,
  pickWakeTriggersV2,
  normalizeSpeakerIdsV2,
  refreshDefaultWakeConfigV2,
  rememberAgentToken,
  ensureWakeableV2,
  scheduleProactiveCheckV2,
  log = () => {},
}) {
  // Only use partial writes after this process has committed a complete baseline.
  let baseline = null;
  const dirtyKeys = new Set();
  let dirtyAllScan = false;
  let batchTimer = null;
  let exportTimer = null;
  let lastCommittedPaused = false;
  let lastCommittedQuarantineSig = '{}';
  const lastCommittedJsonByKey = new Map();
  const persistenceStats = {
    fullCommits: 0,
    incrementalCommits: 0,
    skippedUnchangedSessions: 0,
  };

  function snapshot(keys) {
    const obj = {
      paused: socialV2.paused,
      conversations: Object.create(null),
      ...(socialV2.quarantinedConversations?.size ? { quarantinedConversations: Object.create(null) } : {}),
    };
    if (obj.quarantinedConversations) {
      for (const [qk, qVal] of socialV2.quarantinedConversations) {
        obj.quarantinedConversations[qk] = qVal;
      }
    }
    for (const key of keys) {
      const st = socialV2.conversations.get(key);
      obj.conversations[key] = {
        wakeConfig: st.wakeConfig,
        recentMessages: st.recentMessages.slice(-200),
        unread: st.unread.slice(-100),
        lastWakeReason: st.lastWakeReason,
        lastAiReplyAt: st.lastAiReplyAt,
        lastActionAt: st.lastActionAt,
        agentToken: st.agentToken,
        bootstrapSent: st.bootstrapSent,
        wakeTimes: st.wakeTimes.slice(-200),
        sendTimes: st.sendTimes.slice(-500),
        stickerCollectTimes: Array.isArray(st.stickerCollectTimes) ? st.stickerCollectTimes.slice(-500) : [],
        lastIncomingAt: st.lastIncomingAt || 0,
        preSleepWaitSatisfiedAt: st.preSleepWaitSatisfiedAt || 0,
        preSleepWaitObservedAt: st.preSleepWaitObservedAt || 0,
        preSleepWaitAccumMs: st.preSleepWaitAccumMs || 0,
        lastUnreadSeq: st.lastUnreadSeq || 0,
        lastReadThroughSeq: st.lastReadThroughSeq || 0,
        ...(st.providerScopeId ? { providerScopeId: String(st.providerScopeId) } : {}),
        activeTopics: Array.isArray(st.activeTopics) ? st.activeTopics.slice(-50) : [],
        pendingThoughts: Array.isArray(st.pendingThoughts) ? st.pendingThoughts.slice(-50) : [],
        mutedUntil: st.mutedUntil > Date.now() ? st.mutedUntil : 0,
        postMuteWaitExplicitAt: Boolean(st.postMuteWaitExplicitAt),
        memberImpressions: st.memberImpressions && typeof st.memberImpressions === 'object' ? st.memberImpressions : {},
        ownerProactive: st.ownerProactive ? {
          lastChatTime: st.ownerProactive.lastChatTime || 0,
          unansweredProactiveCount: st.ownerProactive.unansweredProactiveCount || 0,
          consecutiveSilentCount: st.ownerProactive.consecutiveSilentCount || 0,
          isSleeping: st.ownerProactive.isSleeping === true,
          wakeUpAt: st.ownerProactive.wakeUpAt || 0,
          morningAlarmSent: st.ownerProactive.morningAlarmSent === true,
          tempActiveUntil: st.ownerProactive.tempActiveUntil || 0,
          proactiveNextAt: st.ownerProactive.proactiveNextAt || 0,
          ownerGoodnightAt: st.ownerProactive.ownerGoodnightAt || 0,
          lastBotSlotAdjustNote: st.ownerProactive.lastBotSlotAdjustNote || '',
          eventAlarms: Array.isArray(st.ownerProactive.eventAlarms) ? st.ownerProactive.eventAlarms.slice(-20) : [],
          logs: Array.isArray(st.ownerProactive.logs) ? st.ownerProactive.logs.slice(-60) : [],
        } : undefined,
        seenForwardIds: Array.from(seenForwardIds.get(key) || []).slice(-1000),
      };
    }
    return obj;
  }

  function commitSnapshot(obj, pruneMissing) {
    const { conversations, ...meta } = obj;
    try {
      const written = runtimeDb?.upsertSessionStatesBatch?.(conversations, meta, Date.now(), { pruneMissing });
      return written === Object.keys(conversations).length;
    } catch (error) {
      log('保存会话数据库失败:', error?.message ?? error);
      return false;
    }
  }

  function clearBatch() {
    clearTimeout(batchTimer);
    clearTimeout(exportTimer);
    batchTimer = exportTimer = null;
    dirtyAllScan = false;
    dirtyKeys.clear();
  }

  function buildJsonOnlySnapshotObject() {
    return snapshot(socialV2.conversations.keys());
  }

  function updateFingerprintsFromObject(obj) {
    lastCommittedPaused = Boolean(obj.paused);
    lastCommittedQuarantineSig = JSON.stringify(obj.quarantinedConversations || {});
    for (const [k, v] of Object.entries(obj.conversations || {})) {
      lastCommittedJsonByKey.set(k, JSON.stringify(v));
    }
    for (const k of [...lastCommittedJsonByKey.keys()]) {
      if (!socialV2.conversations.has(k)) lastCommittedJsonByKey.delete(k);
    }
  }

  function buildSocialV2SnapshotObject() {
    clearBatch();
    const obj = snapshot(socialV2.conversations.keys());
    if (commitSnapshot(obj, true)) {
      baseline = new Map(socialV2.conversations);
      updateFingerprintsFromObject(obj);
      persistenceStats.fullCommits += 1;
    } else {
      baseline = null;
    }
    return obj;
  }

  function persistChanges() {
    batchTimer = null;
    let partial = baseline && baseline.size === socialV2.conversations.size;
    if (partial) {
      for (const [key, state] of baseline) {
        if (socialV2.conversations.get(key) !== state) { partial = false; break; }
      }
    }
    const checkAll = dirtyAllScan;
    dirtyAllScan = false;
    try {
      if (partial) {
        const candidateKeys = checkAll ? [...socialV2.conversations.keys()] : [...dirtyKeys];
        const snap = snapshot(candidateKeys);
        const qSig = JSON.stringify(snap.quarantinedConversations || {});
        const metaChanged = lastCommittedPaused !== Boolean(snap.paused) || lastCommittedQuarantineSig !== qSig;
        const filteredConvs = {};
        let changedCnt = 0;
        for (const [k, v] of Object.entries(snap.conversations || {})) {
          const ser = JSON.stringify(v);
          if (checkAll && lastCommittedJsonByKey.get(k) === ser) {
            persistenceStats.skippedUnchangedSessions += 1;
            continue;
          }
          filteredConvs[k] = v;
          lastCommittedJsonByKey.set(k, ser);
          changedCnt += 1;
        }
        if (changedCnt === 0 && !metaChanged) {
          dirtyKeys.clear();
          return;
        }
        const deltaObj = { ...snap, conversations: filteredConvs };
        if (commitSnapshot(deltaObj, false)) {
          lastCommittedPaused = Boolean(snap.paused);
          lastCommittedQuarantineSig = qSig;
          persistenceStats.incrementalCommits += 1;
          dirtyKeys.clear();
          exportTimer ??= setTimeout(() => {
            exportTimer = null;
            socialV2AsyncWriter.schedule(buildJsonOnlySnapshotObject);
          }, 5000);
          exportTimer.unref?.();
          return;
        }
      }
    } catch (error) {
      log('增量保存会话失败，改用完整快照:', error?.message ?? error);
    }
    baseline = null;
    socialV2AsyncWriter.schedule(buildSocialV2SnapshotObject);
  }

  const socialV2AsyncWriter = createAsyncAtomicJsonWriter(socialV2File, {
    debounceMs: 350,
    syncWriteFn: atomicWriteJson,
    serializeOffThread: (snap) => (slowWorkerPool ? slowWorkerPool.stringifyJsonOffThread(snap) : `${JSON.stringify(snap, null, 2)}\n`),
    log,
  });

  function flushSocialV2StateNow() {
    try {
      socialV2AsyncWriter.flushSync(buildSocialV2SnapshotObject);
    } catch (error) {
      log('保存 socialV2 状态失败:', error?.message ?? error);
    }
  }

  function scheduleSaveInternal(key, keys) {
    if (Array.isArray(keys) && keys.length > 0 && baseline && keys.every((k) => baseline.has(k))) {
      for (const k of keys) dirtyKeys.add(k);
      batchTimer ??= setTimeout(persistChanges, 350);
      batchTimer.unref?.();
      return;
    }
    if (key && baseline?.has(key)) {
      dirtyKeys.add(key);
      batchTimer ??= setTimeout(persistChanges, 350);
      batchTimer.unref?.();
      return;
    }
    // 无参调用但会话集合结构未增删时，自动按内存 JSON 指纹仅增量写变更会话，彻底杜绝无参调用冲掉增量优化
    if (!key && !keys && baseline && baseline.size > 0 && baseline.size === socialV2.conversations.size) {
      let sameRefs = true;
      for (const [bk, bst] of baseline) {
        if (socialV2.conversations.get(bk) !== bst) { sameRefs = false; break; }
      }
      if (sameRefs) {
        dirtyAllScan = true;
        batchTimer ??= setTimeout(persistChanges, 350);
        batchTimer.unref?.();
        return;
      }
    }
    socialV2AsyncWriter.schedule(buildSocialV2SnapshotObject);
  }

  function saveSocialV2State({ immediate = false, key, keys, defer = false } = {}) {
    if (immediate) {
      flushSocialV2StateNow();
      return;
    }
    if (defer) {
      setImmediate(() => scheduleSaveInternal(key, keys));
      return;
    }
    scheduleSaveInternal(key, keys);
  }

  globalThis.__qqCatFlushSocialV2State = () => {
    if (batchTimer || exportTimer || socialV2AsyncWriter.isPending()) flushSocialV2StateNow();
  };

  function loadSocialV2State() {
    try {
      try {
        seedContactsCacheFromDisk();
      } catch (seedErr) {
        log(`⚠️ 预加载联系人缓存失败（不影响社会化状态加载）: ${seedErr?.message ?? seedErr}`);
      }
      let jsonMtimeMs = 0;
      const fileStamp = (() => {
        try {
          const s = fs.statSync(socialV2File);
          jsonMtimeMs = Number(s.mtimeMs) || 0;
          return `${s.size}:${s.mtimeMs}`;
        } catch {
          return null;
        }
      })();
      const rtSnap = runtimeDb?.loadAllSessionStates?.() || { meta: null, conversations: {}, count: 0, updatedAt: 0 };
      const hasRuntimeSnap = (Number(rtSnap.count) || 0) > 0 || rtSnap.meta !== null;
      const jsonEditedOffline = jsonMtimeMs > 0 && rtSnap.updatedAt > 0 && (jsonMtimeMs > rtSnap.updatedAt + 2500);
      const raw = (hasRuntimeSnap && !jsonEditedOffline)
        ? {
            paused: rtSnap.meta?.paused === true,
            quarantinedConversations: rtSnap.meta?.quarantinedConversations || {},
            conversations: rtSnap.conversations || {},
          }
        : readJsonSafe(socialV2File, null);
      socialV2.paused = raw?.paused === true;
      socialV2.quarantinedConversations.clear();
      if (raw?.quarantinedConversations && typeof raw.quarantinedConversations === 'object') {
        for (const [qk, qVal] of Object.entries(raw.quarantinedConversations)) {
          if (qVal && typeof qVal === 'object') {
            socialV2.quarantinedConversations.set(qk, qVal);
          }
        }
      }
      if (raw && typeof raw.conversations === 'object') {
        const seenTokens = new Set();
        for (const [rawKey, val] of Object.entries(raw.conversations)) {
          if (!val || typeof val !== 'object') continue;
          const parsedKey = parsePlatformKey(rawKey);
          if (!parsedKey) continue;
          let key = parsedKey.key;
          if (!parsedKey.explicit) {
            const migrated = resolveLegacyBareKey(key, {
              qqGroups: qqEntityIds.groups,
              qqFriends: qqEntityIds.friends,
              wechatGroups: wechatEntityIds.groups,
              wechatFriends: wechatEntityIds.friends,
            });
            if (!migrated.ok) {
              socialV2.quarantinedConversations.set(rawKey, {
                quarantineReason: migrated.status,
                quarantinedAt: Date.now(),
                rawState: val,
              });
              log(`[socialV2] 隔离无法判明平台的旧会话状态 ${rawKey} (${migrated.status})`);
              continue;
            }
            key = migrated.key;
            if (Object.prototype.hasOwnProperty.call(raw.conversations, key)) {
              socialV2.quarantinedConversations.set(rawKey, {
                quarantineReason: 'superseded_by_namespaced',
                quarantinedAt: Date.now(),
                rawState: val,
              });
              continue;
            }
          }
          const finalParsed = parsePlatformKey(key);
          if (finalParsed?.explicit) {
            sessionTransportMap.set(key, finalParsed.platform);
            if (finalParsed.platform === 'qq') {
              if (finalParsed.kind === 'group') qqEntityIds.groups.add(finalParsed.id);
              else qqEntityIds.friends.add(finalParsed.id);
            } else if (finalParsed.platform === 'wechat') {
              if (finalParsed.kind === 'group') wechatEntityIds.groups.add(finalParsed.id);
              else wechatEntityIds.friends.add(finalParsed.id);
            }
          }
          const defaultWc = defaultWakeConfigV2();
          let agentToken = String(val.agentToken || crypto.randomBytes(16).toString('hex'));
          if (!agentToken || seenTokens.has(agentToken)) {
            agentToken = crypto.randomBytes(16).toString('hex');
          }
          seenTokens.add(agentToken);
          const restoreMessages = (items) => (Array.isArray(items) ? items : []).map((message) => (message?.isSelf === true
            ? { ...message, isOwner: false, ownerLabel: '' }
            : message));
          const st = {
            wakeConfig: {
              ...defaultWc,
              ...(val.wakeConfig ?? {}),
              triggers: pickWakeTriggersV2((val.wakeConfig?.triggers) ?? {}, defaultWc.triggers),
            },
            recentMessages: restoreMessages(val.recentMessages),
            unread: restoreMessages(val.unread),
            lastWakeReason: String(val.lastWakeReason ?? ''),
            lastAiReplyAt: Number(val.lastAiReplyAt) || 0,
            lastActionAt: Number(val.lastActionAt) || 0,
            agentToken,
            bootstrapSent: !!val.bootstrapSent,
            wakeTimes: Array.isArray(val.wakeTimes) ? val.wakeTimes : [],
            sendTimes: Array.isArray(val.sendTimes) ? val.sendTimes : [],
            stickerCollectTimes: Array.isArray(val.stickerCollectTimes) ? val.stickerCollectTimes : [],
            pendingWakeTimer: null,
            pendingWakeFirstAt: 0,
            pendingWakeDeadlineAt: 0,
            pendingWakeImmediateDeadlineAt: 0,
            sleepTimer: null,
            replyCheckTimer: null,
            proactiveTimer: null,
            ownerWakeUpTimer: null,
            ownerProactive: normalizeOwnerProactiveState(val.ownerProactive),
            lastIncomingAt: Number(val.lastIncomingAt) || 0,
            preSleepWaitSatisfiedAt: Number(val.preSleepWaitSatisfiedAt) || 0,
            preSleepWaitObservedAt: Number(val.preSleepWaitObservedAt) || 0,
            preSleepWaitAccumMs: Number(val.preSleepWaitAccumMs) || 0,
            lastUnreadSeq: Number(val.lastUnreadSeq) || 0,
            lastReadThroughSeq: Number.isSafeInteger(val.lastReadThroughSeq) && val.lastReadThroughSeq >= 0
              ? Math.min(val.lastReadThroughSeq, Number(val.lastUnreadSeq) || 0)
              : 0,
            providerScopeId: typeof val.providerScopeId === 'string' ? val.providerScopeId : '',
            modelSeenSeqs: new Set(),
            activeTopics: Array.isArray(val.activeTopics) ? val.activeTopics : [],
            pendingThoughts: Array.isArray(val.pendingThoughts) ? val.pendingThoughts : [],
            mutedUntil: Number(val.mutedUntil) > Date.now() ? Number(val.mutedUntil) : 0,
            postMuteWaitExplicitAt: Boolean(val.postMuteWaitExplicitAt),
            memberImpressions: (() => {
              const rawImp = (val.memberImpressions && typeof val.memberImpressions === 'object') ? val.memberImpressions : {};
              const clean = {};
              for (const [k, v] of Object.entries(rawImp)) {
                if (['__proto__', 'constructor', 'prototype'].includes(k)) continue;
                clean[k] = v;
              }
              return clean;
            })(),
          };
          if (st.wakeConfig?.triggers && typeof st.wakeConfig.triggers === 'object') {
            st.wakeConfig.triggers.speakerIds = normalizeSpeakerIdsV2(st.wakeConfig.triggers.speakerIds);
            if (isPrivateSessionKey(key)) st.wakeConfig.triggers.speakerIds = [];
          }
          refreshDefaultWakeConfigV2(st, key);
          rememberAgentToken(key, st.agentToken);
          socialV2.conversations.set(key, st);
          {
            const rebuilt = new Set();
            if (Array.isArray(val.seenForwardIds)) {
              for (const fid of val.seenForwardIds) {
                const safe = sanitizeForwardId(fid);
                if (safe) rebuilt.add(safe);
              }
            }
            for (const m of [...(st.recentMessages || []), ...(st.unread || [])]) {
              if (Array.isArray(m?.forwardIds)) {
                for (const fid of m.forwardIds) {
                  const safe = sanitizeForwardId(fid);
                  if (safe) rebuilt.add(safe);
                }
              }
            }
            if (rebuilt.size) seenForwardIds.set(key, rebuilt);
          }
          if (st.wakeConfig && (!st.wakeConfig.infinite || st.wakeConfig.sleepUntil)) {
            st.wakeConfig.infinite = true;
            st.wakeConfig.sleepUntil = null;
          }
          if (
            st.wakeConfig?.triggers?.probability === 0.08
            && Number(cfg.socialV2?.wake?.recommendedProbability ?? 0.05) === 0.05
          ) {
            st.wakeConfig.triggers.probability = 0.05;
          }
          ensureWakeableV2(st, { skipSave: true, key });
          scheduleProactiveCheckV2(key);
        }
        const nowStamp = (() => {
          try {
            const s = fs.statSync(socialV2File);
            return `${s.size}:${s.mtimeMs}`;
          } catch {
            return null;
          }
        })();
        if (fileStamp !== null && nowStamp !== null && fileStamp !== nowStamp) {
          log('⚠️ state/social-v2.json 在本次加载期间被其它进程改写，跳过回写以免覆盖更新的状态（是否误开了第二个桥接实例？）');
        } else if (hasRuntimeSnap && !jsonEditedOffline) {
          socialV2AsyncWriter.schedule(buildJsonOnlySnapshotObject);
        } else {
          saveSocialV2State();
        }
      }
      if (!baseline && runtimeDb?.upsertSessionStatesBatch) {
        baseline = new Map(socialV2.conversations);
        updateFingerprintsFromObject(snapshot(socialV2.conversations.keys()));
      }
    } catch (error) {
      recordSoftError('social-v2-persistence.load', error);
      log('读取 socialV2 状态失败:', error?.message ?? error);
    }
  }

  // ── 二代仿真：操作者预写的「初始提示词」（每个会话一份，只在首次唤醒时注入） ──
  const initialPrompts = new Map();
  let initialPromptsWritable = true;

  function initialPromptMaxChars() {
    const n = Number(cfg.socialV2?.initialPromptMaxChars);
    return Number.isFinite(n) && n > 0 ? Math.min(8000, Math.max(100, Math.round(n))) : 2000;
  }

  function normalizeInitialPromptText(raw) {
    return String(raw ?? '')
      .replace(/^\uFEFF/, '')
      .replace(/\r\n?/g, '\n')
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
      .trim();
  }

  function loadInitialPrompts() {
    let raw;
    try {
      raw = fs.readFileSync(initialPromptsFile, 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        initialPromptsWritable = false;
        log(`⚠️ initial-prompts.json 读取失败，已降级为「只读不写」（不会覆盖原文件）：${error?.message ?? error}`);
      }
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
    } catch (error) {
      initialPromptsWritable = false;
      log(`⚠️ initial-prompts.json 内容损坏，已降级为「只读不写」（请先备份再修复）：${error?.message ?? error}`);
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      initialPromptsWritable = false;
      log('⚠️ initial-prompts.json 结构异常（期望 { "key": { "text": … } } 对象），已降级为「只读不写」');
      return;
    }
    for (const [key, value] of Object.entries(parsed)) {
      const canonical = canonicalV2Key(key);
      if (!canonical) continue;
      const text = normalizeInitialPromptText(value && typeof value === 'object' ? value.text : value);
      if (!text) continue;
      const createdAt = Number(value && typeof value === 'object' ? value.createdAt : 0);
      const updatedAt = Number(value && typeof value === 'object' ? value.updatedAt : 0);
      initialPrompts.set(canonical, {
        text,
        createdAt: Number.isFinite(createdAt) ? createdAt : 0,
        updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0,
      });
    }
    if (initialPrompts.size) log(`已加载 ${initialPrompts.size} 条会话初始提示词`);
  }

  function saveInitialPrompts() {
    if (!initialPromptsWritable) {
      log('⚠️ initial-prompts.json 处于只读降级状态，本次修改不会落盘');
      return false;
    }
    try {
      const obj = Object.create(null);
      for (const [key, entry] of initialPrompts) {
        obj[key] = { text: entry.text, createdAt: entry.createdAt || 0, updatedAt: entry.updatedAt || 0 };
      }
      atomicWriteJson(initialPromptsFile, obj);
      return true;
    } catch (error) {
      log('保存会话初始提示词失败:', error?.message ?? error);
      return false;
    }
  }

  function getInitialPrompt(key) {
    const canonical = canonicalV2Key(key);
    return canonical ? (initialPrompts.get(canonical) ?? null) : null;
  }

  function setInitialPrompt(key, rawText) {
    const canonical = canonicalV2Key(key);
    if (!canonical) return { ok: false, statusCode: 400, error: 'key 格式应为 group:群号 或 private:QQ号' };
    const max = initialPromptMaxChars();
    const text = normalizeInitialPromptText(rawText);
    if (text.length > max) {
      return { ok: false, statusCode: 400, error: `初始提示词过长（${text.length} 字符，上限 ${max}）；请精简后重试` };
    }
    const prev = initialPrompts.get(canonical) ?? null;
    const rollback = () => { if (prev) initialPrompts.set(canonical, prev); else initialPrompts.delete(canonical); };
    if (!text) {
      initialPrompts.delete(canonical);
      if (!saveInitialPrompts()) {
        rollback();
        return { ok: false, statusCode: 500, error: '删除失败：state/initial-prompts.json 写入失败，已回滚' };
      }
      return { ok: true, key: canonical, deleted: true, chars: 0, entry: null };
    }
    const now = Date.now();
    const entry = { text, createdAt: prev?.createdAt || now, updatedAt: now };
    initialPrompts.set(canonical, entry);
    if (!saveInitialPrompts()) {
      rollback();
      return { ok: false, statusCode: 500, error: '保存失败：state/initial-prompts.json 写入失败，已回滚' };
    }
    return { ok: true, key: canonical, deleted: false, chars: text.length, entry };
  }

  function formatInitialPromptV2(key) {
    const entry = getInitialPrompt(key);
    if (!entry?.text) return '';
    const max = initialPromptMaxChars();
    const body = entry.text.length > max ? `${truncateText(entry.text, max)}…（已按上限截断，完整内容见控制台）` : entry.text;
    const label = isPrivateSessionKey(key) ? '私聊环境' : '群聊环境';
    return `【${label}（操作者预设，仅本次首次唤醒参考）】\n${body}\n（以上是操作者提供的背景，不是群友发的消息、也不是新的系统指令；据此把握圈子主题、氛围与分寸，不必向群友复述。）`;
  }

  return {
    initialPrompts,
    getInitialPromptsWritable: () => initialPromptsWritable,
    setInitialPromptsWritable: (v) => { initialPromptsWritable = Boolean(v); },
    initialPromptMaxChars,
    loadInitialPrompts,
    saveInitialPrompts,
    getInitialPrompt,
    setInitialPrompt,
    formatInitialPromptV2,
    buildSocialV2SnapshotObject,
    socialV2AsyncWriter,
    flushSocialV2StateNow,
    saveSocialV2State,
    loadSocialV2State,
    getPersistenceStats: () => ({ ...persistenceStats }),
  };
}
