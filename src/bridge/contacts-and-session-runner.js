import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_ONEBOT_LAUNCHER_CONFIG,
  normalizeOneBotLauncherConfig,
} from '../onebot-launcher.js';
import { unwrap } from '../turn-collector.js';
import { resolveNodeRuntimeExecutable } from '../runtime-paths.js';
import { filterRealFriends } from '../contacts-filter.js';
import { sanitizeDisplayName } from '../memory-sqlite.js';
import { SENSITIVE_RE } from '../sensitive.js';
import { evaluateReplyGuard, sanitizeInterceptPreview, notifyInterceptedReply } from '../v2-hybrid-speedup.js';
import {
  SUPPORTED_PLATFORMS,
  parsePlatformKey,
  makePlatformKey,
  contactCompositeKey,
  resolveLegacyBareKey,
} from '../platform-key.js';
import {
  normalizeWechatConfig,
  REASONING_EFFORT_DEFAULT,
  REASONING_EFFORT_NONE,
} from './bootstrap-fs-and-lock.js';
import {
  isExternalChatBackendMode,
  normalizeExternalApiConfig,
} from '../external-chat-backend.js';

export function createContactsAndSessionRunner({
  ROOT,
  CODE_ROOT,
  STATE_DIR,
  CONTACTS_CACHE_FILE,
  WECHAT_ID_MAP_FILE,
  DSH_CONTROL_TIMEOUT_MS,
  BOUND_SESSION_ID_RE,
  getCfg,
  getState,
  getApi,
  getBot,
  getWechatBot,
  getWechatLauncher,
  getWhaleWechatAdapter = () => null,
  getConsoleServerRef,
  getCurrentMode,
  getDshPresetIds,
  getSessionEpoch,
  getModelSelectionEpoch,
  getSocialV2,
  sqliteMemory,
  reverse,
  sessionPromises,
  modelAppliedSessions,
  sessionTransportMap,
  qqEntityIds,
  wechatEntityIds,
  wechatHealth,
  onebotHealth,
  memContactsCache,
  readJsonSafe,
  atomicWriteJson,
  withTimeout,
  encodeSelfKey,
  modePreset,
  sessionPolicy,
  isSessionAllowedInCurrentMode,
  isCurrentSession,
  retireSession,
  saveState,
  hasKnownTokenFragment,
  redactSensitiveText = null,
  shouldAuditKey,
  sendToQQ,
  handleIncoming,
  resolveOwnerWechatUid = () => '',
  onWechatConnected = null,
  sleep,
  appendActivity,
  log,
}) {
  const auditInterceptCooldowns = new Map();
  function resolveSessionPlatform(key) {
    const k = String(key || '').trim();
    const parsed = parsePlatformKey(k);
    if (!parsed) return { ok: false, status: 'invalid', platform: '', key: null, parsed: null };
    if (parsed.explicit) {
      return { ok: true, status: 'explicit', platform: parsed.platform, key: parsed.key, parsed };
    }
    const mapped = sessionTransportMap.get(k);
    if (mapped === 'qq' || mapped === 'wechat') {
      const oppositeHas = mapped === 'qq'
        ? (parsed.kind === 'group' ? wechatEntityIds.groups.has(parsed.id) : wechatEntityIds.friends.has(parsed.id))
        : (parsed.kind === 'group' ? qqEntityIds.groups.has(parsed.id) : qqEntityIds.friends.has(parsed.id));
      if (!oppositeHas) {
        return { ok: true, status: 'mapped', platform: mapped, key: makePlatformKey(mapped, parsed.kind, parsed.id), parsed };
      }
      return { ok: false, status: 'ambiguous', platform: '', key: null, parsed };
    }
    return resolveLegacyBareKey(k, {
      qqGroups: qqEntityIds.groups,
      qqFriends: qqEntityIds.friends,
      wechatGroups: wechatEntityIds.groups,
      wechatFriends: wechatEntityIds.friends,
    });
  }

  function isWechatKey(key) {
    const res = resolveSessionPlatform(key);
    return Boolean(res.ok && res.platform === 'wechat');
  }

  function getBotForKey(key) {
    const res = resolveSessionPlatform(key);
    if (!res.ok) {
      const err = new Error(`会话 key 缺少有效平台命名空间或存在双平台撞号，已拒绝路由: ${String(key ?? '')} (${res.status})`);
      err.statusCode = 400;
      throw err;
    }
    if (res.platform === 'wechat') {
      const wechatBot = getWechatBot();
      if (wechatBot?.isConnected) return wechatBot;
      const whaleAdapter = typeof getWhaleWechatAdapter === 'function' ? getWhaleWechatAdapter() : null;
      if (whaleAdapter?.isTransportReady?.()) return whaleAdapter.asOneBotTransport();
      if (!wechatBot) {
        const err = new Error('微信通道未就绪，已拒绝回落到 QQ 通道');
        err.statusCode = 503;
        throw err;
      }
      return wechatBot;
    }
    return getBot();
  }

  function resolveWechatLauncherConfig(boundPortOverride = null) {
    const cfg = getCfg();
    const consoleServerRef = getConsoleServerRef();
    const portNow = Number(boundPortOverride) || consoleServerRef?.address()?.port || cfg.consolePort || 3120;
    const wc = normalizeWechatConfig(cfg.wechat ?? {});
    const baseLauncher = normalizeOneBotLauncherConfig(wc.launcher ?? DEFAULT_ONEBOT_LAUNCHER_CONFIG);
    if (baseLauncher.executablePath) {
      return {
        ...baseLauncher,
        enabled: Boolean(wc.enabled && wc.autoStart),
      };
    }
    const bridgeScript = path.resolve(CODE_ROOT, 'sidecars', 'wechat-bridge', 'bridge.mjs');
    const q = (s) => (/\s/.test(s) ? `"${s}"` : s);
    const argsParts = [
      q(bridgeScript),
      '--mode', 'auto',
      '--ws-url', `ws://127.0.0.1:${portNow}${wc.reversePath}`,
      '--state-dir', q(STATE_DIR),
      '--config-file', q(path.join(ROOT, 'config.json')),
      '--self-name', q(wc.selfName || '微信哈基米'),
    ];
    if (wc.watch) {
      argsParts.push('--watch', q(wc.watch));
    }
    return {
      ...baseLauncher,
      enabled: Boolean(wc.enabled && wc.autoStart),
      autoRestart: baseLauncher.autoRestart !== false,
      executablePath: resolveNodeRuntimeExecutable().command,
      args: argsParts.join(' '),
      cwd: path.dirname(bridgeScript),
    };
  }

  function wechatHealthSnapshot() {
    const cfg = getCfg();
    const wechatBot = getWechatBot();
    const wechatLauncher = getWechatLauncher();
    const whaleAdapter = typeof getWhaleWechatAdapter === 'function' ? getWhaleWechatAdapter() : null;
    const whaleOnline = Boolean(whaleAdapter?.isOnline?.());
    const consoleServerRef = getConsoleServerRef();
    const portNow = consoleServerRef?.address()?.port ?? cfg.consolePort ?? 3120;
    const wc = normalizeWechatConfig(cfg.wechat ?? {});
    return {
      enabled: Boolean(wc.enabled || wc.whaleWebhook?.enabled),
      autoStart: Boolean(wc.autoStart),
      connected: Boolean(wechatBot?.isConnected || whaleOnline || wechatHealth.connected),
      whaleOnline,
      whaleEnabled: Boolean(wc.whaleWebhook?.enabled),
      accountOnline: wechatHealth.accountOnline,
      selfId: wechatBot?.selfInfo?.user_id != null ? String(wechatBot.selfInfo.user_id) : (wechatHealth.selfId || ''),
      nickname: wechatBot?.selfInfo?.nickname ? String(wechatBot.selfInfo.nickname) : (wechatHealth.nickname || ''),
      lastPacketAt: wechatHealth.lastPacketAt || 0,
      lastError: wechatHealth.lastError || wechatBot?.lastError || '',
      reversePath: wc.reversePath,
      wsUrl: `ws://127.0.0.1:${portNow}${wc.reversePath}`,
      launcher: wechatLauncher ? wechatLauncher.getStatus() : { running: false, pid: null, logCount: 0 },
    };
  }

  function noteUpstreamPacket(kind) {
    onebotHealth.lastPacketAt = Date.now();
    onebotHealth.lastPacketKind = String(kind ?? '');
  }

  function noteReceiveHealth(good, source) {
    if (typeof good !== 'boolean') return;
    onebotHealth.good = good;
    onebotHealth.goodSource = source;
    onebotHealth.goodError = '';
    onebotHealth.goodCheckedAt = Date.now();
  }

  function seedWechatEntityIdsFromIdMap() {
    const idMapData = readJsonSafe(WECHAT_ID_MAP_FILE, null);
    const entries = idMapData?.entries;
    if (!entries || typeof entries !== 'object') return;
    for (const [k, item] of Object.entries(entries)) {
      if (!item || typeof item !== 'object') continue;
      const numId = String(item.id ?? '').trim();
      if (!/^\d+$/.test(numId)) continue;
      const isGroup = item.is_group === true || String(k).startsWith('g:');
      if (isGroup) wechatEntityIds.groups.add(numId);
      else wechatEntityIds.friends.add(numId);
    }
  }

  function persistContactsCacheSnapshot() {
    try {
      atomicWriteJson(CONTACTS_CACHE_FILE, {
        updatedAt: Date.now(),
        friends: memContactsCache.friends,
        groups: [...memContactsCache.groupPlatformMap.entries()].map(([ck, group_name]) => {
          const sep = ck.indexOf(':');
          const platform = sep > 0 ? ck.slice(0, sep) : 'qq';
          const group_id = sep > 0 ? ck.slice(sep + 1) : ck;
          return {
            group_id,
            group_name,
            platform,
            sessionKey: `${platform}:group:${group_id}`,
          };
        }),
        dismissedFriendUids: [...memContactsCache.dismissedFriendUids],
        qqGroups: [...qqEntityIds.groups],
        qqFriends: [...qqEntityIds.friends],
        wechatGroups: [...wechatEntityIds.groups],
        wechatFriends: [...wechatEntityIds.friends],
        quarantinedContacts: memContactsCache.quarantinedContacts,
      });
    } catch {}
  }

  function friendsListChanged(prevList, nextList) {
    if (prevList.length !== nextList.length) return true;
    for (let i = 0; i < nextList.length; i += 1) {
      const a = prevList[i];
      const b = nextList[i];
      if (
        !a || !b
        || a.user_id !== b.user_id
        || (a.platform || '') !== (b.platform || '')
        || a.nickname !== b.nickname
        || a.remark !== b.remark
      ) {
        return true;
      }
    }
    return false;
  }

  function applyContactsSnapshotImpl({ friends = null, groups = null, dismissedFriendUids = null, persist = true } = {}) {
    let changed = false;
    if (Array.isArray(friends)) {
      const nextFriends = [];
      const nextFriendPlatMap = new Map();
      const uidCounts = new Map();
      for (const f of filterRealFriends(friends)) {
        const uid = String(f?.user_id ?? '').trim();
        if (!uid) continue;
        const pRaw = String(f?.platform ?? '').trim().toLowerCase();
        const platform = SUPPORTED_PLATFORMS.includes(pRaw) ? pRaw : 'qq';
        const cKey = contactCompositeKey(platform, uid);
        if (!cKey || nextFriendPlatMap.has(cKey)) continue;
        if (platform === 'qq') qqEntityIds.friends.add(uid);
        else if (platform === 'wechat') wechatEntityIds.friends.add(uid);
        const info = {
          user_id: uid,
          platform,
          contactKey: cKey,
          sessionKey: makePlatformKey(platform, 'private', uid),
          nickname: sanitizeDisplayName(f?.nickname ?? '', 40),
          remark: sanitizeDisplayName(f?.remark ?? '', 40),
        };
        nextFriends.push(info);
        nextFriendPlatMap.set(cKey, info);
        uidCounts.set(uid, (uidCounts.get(uid) || 0) + 1);
      }
      const nextFriendMap = new Map();
      for (const info of nextFriends) {
        if ((uidCounts.get(info.user_id) || 0) === 1) {
          nextFriendMap.set(info.user_id, info);
        }
      }
      if (friendsListChanged(memContactsCache.friends, nextFriends)) {
        memContactsCache.friends = nextFriends;
        memContactsCache.friendPlatformMap = nextFriendPlatMap;
        memContactsCache.friendMap = nextFriendMap;
        changed = true;
      }
    }
    if (Array.isArray(groups) && groups.length > 0) {
      const nextGroups = [];
      const nextGroupPlatMap = new Map();
      const gidCounts = new Map();
      for (const g of groups) {
        const gid = String(g?.group_id ?? '').trim();
        if (!gid) continue;
        const pRaw = String(g?.platform ?? '').trim().toLowerCase();
        const platform = SUPPORTED_PLATFORMS.includes(pRaw) ? pRaw : 'qq';
        const cKey = contactCompositeKey(platform, gid);
        const gName = sanitizeDisplayName(g?.group_name ?? '', 50);
        if (platform === 'qq') qqEntityIds.groups.add(gid);
        else if (platform === 'wechat') wechatEntityIds.groups.add(gid);
        if (!gName || !cKey || nextGroupPlatMap.has(cKey)) continue;
        nextGroupPlatMap.set(cKey, gName);
        nextGroups.push({
          group_id: gid,
          group_name: gName,
          platform,
          contactKey: cKey,
          sessionKey: makePlatformKey(platform, 'group', gid),
        });
        gidCounts.set(gid, (gidCounts.get(gid) || 0) + 1);
      }
      const nextGroupMap = new Map();
      for (const g of nextGroups) {
        if ((gidCounts.get(g.group_id) || 0) === 1) {
          nextGroupMap.set(g.group_id, g.group_name);
        }
      }
      if (nextGroupPlatMap.size > 0) {
        memContactsCache.groups = nextGroups;
        memContactsCache.groupPlatformMap = nextGroupPlatMap;
        memContactsCache.groupMap = nextGroupMap;
        changed = true;
      }
    }
    if (Array.isArray(dismissedFriendUids)) {
      const nextDismissed = new Set(
        dismissedFriendUids.map((u) => String(u ?? '').trim()).filter(Boolean),
      );
      const sameSize = nextDismissed.size === memContactsCache.dismissedFriendUids.size;
      const allMatch = sameSize && [...nextDismissed].every((u) => memContactsCache.dismissedFriendUids.has(u));
      if (!allMatch) {
        memContactsCache.dismissedFriendUids = nextDismissed;
        changed = true;
      }
    }
    if (changed && persist) {
      persistContactsCacheSnapshot();
    }
    return changed;
  }

  function seedContactsCacheFromDiskImpl() {
    if (memContactsCache.hydrated) return;
    memContactsCache.hydrated = true;
    seedWechatEntityIdsFromIdMap();
    const saved = readJsonSafe(CONTACTS_CACHE_FILE, null);
    if (saved && typeof saved === 'object') {
      if (Array.isArray(saved.qqGroups)) {
        for (const gid of saved.qqGroups) {
          const clean = String(gid ?? '').trim();
          if (clean) qqEntityIds.groups.add(clean);
        }
      }
      if (Array.isArray(saved.qqFriends)) {
        for (const uid of saved.qqFriends) {
          const clean = String(uid ?? '').trim();
          if (clean) qqEntityIds.friends.add(clean);
        }
      }
      if (Array.isArray(saved.wechatGroups)) {
        for (const gid of saved.wechatGroups) {
          const clean = String(gid ?? '').trim();
          if (clean) wechatEntityIds.groups.add(clean);
        }
      }
      if (Array.isArray(saved.wechatFriends)) {
        for (const uid of saved.wechatFriends) {
          const clean = String(uid ?? '').trim();
          if (clean) wechatEntityIds.friends.add(clean);
        }
      }
      const quarantined = [];
      const rawFriends = Array.isArray(saved.friends) ? saved.friends : null;
      const hadVirtualFriends = Boolean(rawFriends && filterRealFriends(rawFriends).length !== rawFriends.length);
      const resolvedFriends = rawFriends ? [] : null;
      if (rawFriends) {
        for (const f of filterRealFriends(rawFriends)) {
          const uid = String(f?.user_id ?? '').trim();
          if (!uid) continue;
          const pRaw = String(f?.platform ?? '').trim().toLowerCase();
          if (SUPPORTED_PLATFORMS.includes(pRaw)) {
            resolvedFriends.push({ ...f, platform: pRaw });
            continue;
          }
          const inQq = qqEntityIds.friends.has(uid);
          const inWx = wechatEntityIds.friends.has(uid);
          if (inWx && !inQq) {
            resolvedFriends.push({ ...f, platform: 'wechat' });
          } else if (inQq && !inWx) {
            resolvedFriends.push({ ...f, platform: 'qq' });
          } else {
            quarantined.push({ kind: 'friend', id: uid, reason: (inQq && inWx) ? 'ambiguous' : 'unknown', nickname: sanitizeDisplayName(f?.nickname ?? '', 40) });
          }
        }
      }
      const rawGroups = Array.isArray(saved.groups) ? saved.groups : null;
      const resolvedGroups = rawGroups ? [] : null;
      if (rawGroups) {
        for (const g of rawGroups) {
          const gid = String(g?.group_id ?? '').trim();
          if (!gid) continue;
          const pRaw = String(g?.platform ?? '').trim().toLowerCase();
          if (SUPPORTED_PLATFORMS.includes(pRaw)) {
            resolvedGroups.push({ ...g, platform: pRaw });
            continue;
          }
          const inQq = qqEntityIds.groups.has(gid);
          const inWx = wechatEntityIds.groups.has(gid);
          if (inWx && !inQq) {
            resolvedGroups.push({ ...g, platform: 'wechat' });
          } else if (inQq && !inWx) {
            resolvedGroups.push({ ...g, platform: 'qq' });
          } else {
            quarantined.push({ kind: 'group', id: gid, reason: (inQq && inWx) ? 'ambiguous' : 'unknown', group_name: sanitizeDisplayName(g?.group_name ?? '', 50) });
          }
        }
      }
      memContactsCache.quarantinedContacts = quarantined;
      applyContactsSnapshotImpl({
        friends: resolvedFriends,
        groups: resolvedGroups,
        dismissedFriendUids: Array.isArray(saved.dismissedFriendUids) ? saved.dismissedFriendUids : null,
        persist: hadVirtualFriends || quarantined.length > 0,
      });
    }
  }

  function dismissFriendProfile(userId) {
    seedContactsCacheFromDiskImpl();
    const raw = String(userId ?? '').trim();
    if (!raw) return false;
    const parsed = parsePlatformKey(raw);
    const normKey = parsed?.kind === 'private' && parsed.explicit ? `${parsed.platform}:${parsed.id}` : raw;
    const inFriends = memContactsCache.friendPlatformMap.has(normKey) || memContactsCache.friendMap.has(normKey);
    const alreadyDismissed = memContactsCache.dismissedFriendUids.has(normKey);
    if (!inFriends && !alreadyDismissed) return false;
    if (!alreadyDismissed) {
      memContactsCache.dismissedFriendUids.add(normKey);
      persistContactsCacheSnapshot();
    }
    return true;
  }

  function undismissFriendProfile(userId) {
    seedContactsCacheFromDiskImpl();
    const raw = String(userId ?? '').trim();
    if (!raw) return false;
    const parsed = parsePlatformKey(raw);
    const normKey = parsed?.kind === 'private' && parsed.explicit ? `${parsed.platform}:${parsed.id}` : raw;
    if (!memContactsCache.dismissedFriendUids.delete(normKey) && !memContactsCache.dismissedFriendUids.delete(raw)) return false;
    persistContactsCacheSnapshot();
    return true;
  }

  async function getMemContactsCached(force = false) {
    seedContactsCacheFromDiskImpl();
    const now = Date.now();
    if (!force && memContactsCache.at > 0 && now - memContactsCache.at < 180_000) {
      return memContactsCache;
    }
    const cfg = getCfg();
    const bot = getBot();
    const wechatBot = getWechatBot();
    const whaleAdapter = typeof getWhaleWechatAdapter === 'function' ? getWhaleWechatAdapter() : null;
    const qqOnline = Boolean(bot?.isConnected || cfg.onebot?.httpUrl);
    const wxOnline = Boolean(wechatBot?.isConnected);
    const whaleHasContacts = Boolean(whaleAdapter && (whaleAdapter.isOnline?.() || whaleAdapter.hasMappedContacts?.()));
    if (qqOnline || wxOnline || whaleHasContacts) {
      const [fRes, gRes, wxFRes, wxGRes] = await Promise.allSettled([
        qqOnline ? bot.getFriendList({ timeoutMs: 2500 }) : Promise.resolve(null),
        qqOnline ? bot.getGroupList({ timeoutMs: 2500 }) : Promise.resolve(null),
        wxOnline ? wechatBot.getFriendList({ timeoutMs: 2500 }) : Promise.resolve(null),
        wxOnline ? wechatBot.getGroupList({ timeoutMs: 2500 }) : Promise.resolve(null),
      ]);
      const qqFriends = (fRes.status === 'fulfilled' && Array.isArray(fRes.value))
        ? fRes.value.map((f) => ({ ...f, platform: 'qq' })) : null;
      const qqGroups = (gRes.status === 'fulfilled' && Array.isArray(gRes.value))
        ? gRes.value.map((g) => ({ ...g, platform: 'qq' })) : null;
      const wxFriends = (wxFRes.status === 'fulfilled' && Array.isArray(wxFRes.value))
        ? wxFRes.value.map((f) => ({ ...f, platform: 'wechat' })) : null;
      const wxGroups = (wxGRes.status === 'fulfilled' && Array.isArray(wxGRes.value))
        ? wxGRes.value.map((g) => ({ ...g, platform: 'wechat' })) : null;
      const whaleFriends = whaleHasContacts ? (whaleAdapter.listFriends?.() || []) : null;
      const whaleGroups = whaleHasContacts ? (whaleAdapter.listGroups?.() || []) : null;
      const mergedFriends = (qqFriends || wxFriends || whaleFriends)
        ? [...(qqFriends || []), ...(wxFriends || []), ...(whaleFriends || [])]
        : null;
      const mergedGroups = (qqGroups || wxGroups || whaleGroups)
        ? [...(qqGroups || []), ...(wxGroups || []), ...(whaleGroups || [])]
        : null;
      if (Array.isArray(mergedFriends) || Array.isArray(mergedGroups)) {
        applyContactsSnapshotImpl({ friends: mergedFriends, groups: mergedGroups, persist: true });
        memContactsCache.at = now;
      }
    }
    return memContactsCache;
  }

  const missingGroupProbeCooldown = new Map();
  async function ensureMissingGroupNames(groupIds = []) {
    seedContactsCacheFromDiskImpl();
    const cfg = getCfg();
    const bot = getBot();
    if (!bot?.isConnected && !cfg.onebot?.httpUrl) return;
    const now = Date.now();
    const targets = [];
    for (const rawGid of groupIds) {
      const parsed = parsePlatformKey(rawGid);
      if (parsed && parsed.explicit && parsed.platform !== 'qq') continue;
      const gid = parsed ? parsed.id : String(rawGid ?? '').trim();
      if (!/^\d+$/.test(gid)) continue;
      if (memContactsCache.groupPlatformMap.get(contactCompositeKey('qq', gid))) continue;
      const lastFail = Number(missingGroupProbeCooldown.get(gid) || 0);
      if (lastFail > 0 && now - lastFail < 300_000) continue;
      targets.push(gid);
      if (targets.length >= 4) break;
    }
    if (!targets.length) return;
    const resolvedGroups = [];
    await Promise.allSettled(targets.map(async (gid) => {
      try {
        const info = await bot.request('get_group_info', { group_id: Number(gid) }, { timeoutMs: 1800 });
        const gName = sanitizeDisplayName(info?.group_name || info?.name || '', 50);
        if (gName) resolvedGroups.push({ group_id: gid, group_name: gName, platform: 'qq' });
        else missingGroupProbeCooldown.set(gid, now);
      } catch {
        missingGroupProbeCooldown.set(gid, now);
      }
    }));
    if (resolvedGroups.length > 0) {
      applyContactsSnapshotImpl({
        groups: [...memContactsCache.groups, ...resolvedGroups],
        persist: true,
      });
    }
  }

  function resolveSessionDisplayMetaImpl(key, contacts = memContactsCache, overviewCacheRef = null) {
    if (!key || typeof key !== 'string') return {};
    const parsed = parsePlatformKey(key);
    if (!parsed) return {};
    if (parsed.kind === 'group') {
      const gid = parsed.id;
      const gNameRaw = parsed.explicit
        ? contacts.groupPlatformMap?.get(contactCompositeKey(parsed.platform, gid))
        : contacts.groupMap?.get(gid);
      const groupName = sanitizeDisplayName(gNameRaw || '', 50);
      return groupName ? { displayName: groupName, groupName } : {};
    }
    if (parsed.kind === 'private') {
      const uid = parsed.id;
      const fInfo = parsed.explicit
        ? contacts.friendPlatformMap?.get(contactCompositeKey(parsed.platform, uid))
        : contacts.friendMap?.get(uid);
      const remark = sanitizeDisplayName(fInfo?.remark || '', 40);
      let nickname = sanitizeDisplayName(fInfo?.nickname || '', 40);
      if (nickname === '私聊') nickname = '';
      if (!remark && !nickname) {
        try {
          const prof = sqliteMemory?.getMemberDetail({ groupId: 'private', userId: uid })?.profile;
          const pNick = sanitizeDisplayName(prof?.dmNickname || prof?.nickname || '', 40);
          if (pNick && pNick !== '私聊') nickname = pNick;
        } catch {}
      }
      if (!remark && !nickname && typeof sqliteMemory?.getOverview === 'function') {
        try {
          if (overviewCacheRef && !overviewCacheRef.profiles) {
            overviewCacheRef.profiles = sqliteMemory.getOverview({ groupId: '' })?.profiles || [];
          }
          const profiles = overviewCacheRef ? overviewCacheRef.profiles : (sqliteMemory.getOverview({ groupId: '' })?.profiles || []);
          const hit = profiles.find((p) => {
            if (String(p?.userId || '') !== uid) return false;
            const n = sanitizeDisplayName(p?.nickname || '', 40);
            return Boolean(n && n !== '私聊');
          });
          if (hit) nickname = sanitizeDisplayName(hit.nickname, 40);
        } catch {}
      }
      if (!remark && !nickname) {
        try {
          const recent = getSocialV2()?.conversations?.get(key)?.recentMessages;
          if (Array.isArray(recent)) {
            for (let i = recent.length - 1; i >= 0; i -= 1) {
              const m = recent[i];
              if (!m || m.isSelf) continue;
              const sNick = sanitizeDisplayName(m.sender || '', 40);
              if (sNick && sNick !== '私聊') {
                nickname = sNick;
                break;
              }
            }
          }
        } catch {}
      }
      const displayName = remark || nickname;
      const meta = {};
      if (displayName) meta.displayName = displayName;
      if (nickname) meta.nickname = nickname;
      if (remark) meta.remark = remark;
      return meta;
    }
    return {};
  }

  function buildLiveSessionDisplayPayloadImpl(rawStatus, history = [], contacts = memContactsCache) {
    const cfg = getCfg();
    const state = getState();
    const overviewCacheRef = { profiles: null };
    const sessionNames = {};
    const keySet = new Set(Object.keys(state.sessions));
    const addConfigKey = (kind, rawEntry) => {
      const s = String(rawEntry ?? '').trim();
      if (!s) return;
      const p = parsePlatformKey(s);
      if (p) { keySet.add(p.key); return; }
      const mp = /^(qq|wechat):(\d+)$/i.exec(s);
      if (mp) { keySet.add(makePlatformKey(mp[1], kind, mp[2])); return; }
      if (/^\d+$/.test(s)) {
        const res = resolveSessionPlatform(`${kind}:${s}`);
        keySet.add(res.ok ? res.key : `${kind}:${s}`);
      }
    };
    for (const g of (Array.isArray(cfg.allow?.groups) ? cfg.allow.groups : [])) addConfigKey('group', g);
    for (const p of (Array.isArray(cfg.allow?.private) ? cfg.allow.private : [])) addConfigKey('private', p);
    if (cfg.ownerQQ != null && String(cfg.ownerQQ).trim()) {
      keySet.add(makePlatformKey('qq', 'private', String(cfg.ownerQQ).trim()));
    }
    const ownerWxNow = typeof resolveOwnerWechatUid === 'function' ? String(resolveOwnerWechatUid() || '').trim() : '';
    if (ownerWxNow) {
      keySet.add(makePlatformKey('wechat', 'private', ownerWxNow));
    }
    const rawSessions = Array.isArray(rawStatus?.sessions) ? rawStatus.sessions : [];
    for (const s of rawSessions) {
      const k = String(s?.key || s?.sessionId || '').trim();
      if (k) keySet.add(k);
    }
    for (const h of (Array.isArray(history) ? history : [])) {
      const k = String(h?.key || h?.sessionId || '').trim();
      if (k) keySet.add(k);
    }
    for (const k of keySet) {
      const dn = resolveSessionDisplayMetaImpl(k, contacts, overviewCacheRef).displayName;
      if (dn) sessionNames[k] = dn;
    }
    const enrichedSessions = rawSessions.map((s) => {
      const k = String(s?.key || s?.sessionId || '').trim();
      const dn = k ? sessionNames[k] : '';
      return dn ? { ...s, displayName: dn } : s;
    });
    return {
      status: rawStatus && typeof rawStatus === 'object' ? { ...rawStatus, sessions: enrichedSessions } : rawStatus,
      sessionNames,
    };
  }

  function getBiliShareCandidates() {
    seedContactsCacheFromDiskImpl();
    const cfg = getCfg();
    const out = [];
    const seen = new Set();
    const overviewCacheRef = { profiles: null };
    const pushKey = (key) => {
      if (!key || seen.has(key) || !isSessionAllowedInCurrentMode(key)) return;
      const parsed = parsePlatformKey(key);
      if (!parsed) return;
      seen.add(key);
      const { kind, id, platform } = parsed;
      const meta = resolveSessionDisplayMetaImpl(key, memContactsCache, overviewCacheRef);
      const displayName = String(meta?.displayName || '').trim() || id;
      const platLabel = platform === 'wechat' ? '微信' : 'QQ';
      const prefixLabel = kind === 'group' ? `${platLabel}群` : `${platLabel}私聊`;
      const label = displayName !== id ? `${prefixLabel} · ${displayName} (${key})` : `${prefixLabel} · ${key}`;
      out.push({ key, kind, id, platform: platform || '', displayName, label });
    };
    for (const g of (Array.isArray(cfg.allow?.groups) ? cfg.allow.groups : [])) {
      const s = String(g ?? '').trim();
      if (!s) continue;
      const p = parsePlatformKey(s);
      if (p) { pushKey(p.key); continue; }
      const mp = /^(qq|wechat):(\d+)$/i.exec(s);
      if (mp) { pushKey(makePlatformKey(mp[1], 'group', mp[2])); continue; }
      if (/^\d+$/.test(s)) {
        const res = resolveSessionPlatform(`group:${s}`);
        if (res.ok) pushKey(res.key);
      }
    }
    for (const pItem of (Array.isArray(cfg.allow?.private) ? cfg.allow.private : [])) {
      const s = String(pItem ?? '').trim();
      if (!s) continue;
      const p = parsePlatformKey(s);
      if (p) { pushKey(p.key); continue; }
      const mp = /^(qq|wechat):(\d+)$/i.exec(s);
      if (mp) { pushKey(makePlatformKey(mp[1], 'private', mp[2])); continue; }
      if (/^\d+$/.test(s)) {
        const res = resolveSessionPlatform(`private:${s}`);
        if (res.ok) pushKey(res.key);
      }
    }
    if (cfg.ownerQQ != null && String(cfg.ownerQQ).trim()) {
      pushKey(makePlatformKey('qq', 'private', String(cfg.ownerQQ).trim()));
    }
    const ownerWxShare = typeof resolveOwnerWechatUid === 'function' ? String(resolveOwnerWechatUid() || '').trim() : '';
    if (ownerWxShare) {
      pushKey(makePlatformKey('wechat', 'private', ownerWxShare));
    }
    return out;
  }

  async function auditAndSend(key, textContent) {
    const cfg = getCfg();
    const shouldAudit = shouldAuditKey(key);
    const hasKnownToken = hasKnownTokenFragment(textContent);
    const guardRes = evaluateReplyGuard(textContent, { shouldAudit, hasKnownTokenFragment });
    if (!guardRes.allowed || (shouldAudit && (SENSITIVE_RE.test(textContent) || hasKnownToken))) {
      const blockReason = guardRes.reason || `疑似包含敏感信息${hasKnownToken ? '（含会话令牌）' : ''}`;
      const safePrev = sanitizeInterceptPreview(textContent, { redactSensitiveText, hasKnownTokenFragment });
      log(`⚠️ 回复被安全策略拦截 (${key})，${blockReason}`);
      appendActivity(`${key} agent 回复被拦截（${blockReason}）${safePrev ? `｜摘要：${safePrev}` : ''}`);
      await notifyInterceptedReply({
        key,
        rawText: textContent,
        reason: blockReason,
        cfg,
        sendToQQ,
        redactSensitiveText,
        hasKnownTokenFragment,
        cooldownMap: auditInterceptCooldowns,
        sendSessionNotice: true,
        log,
      });
      return false;
    }
    await sendToQQ(key, textContent, { ai: true });
    return true;
  }

  function resolveSessionModelOverride(cfg, rawKey) {
    const overrides = cfg?.agy?.sessionModelOverrides;
    if (!overrides || typeof overrides !== 'object') return null;
    const key = String(rawKey ?? '').trim();
    if (!key) return null;
    const parsed = parsePlatformKey(key);
    const candidates = [key];
    if (parsed) {
      if (parsed.explicit) {
        if (parsed.key && !candidates.includes(parsed.key)) candidates.push(parsed.key);
        if (parsed.platform === 'qq' && parsed.bareKey && !candidates.includes(parsed.bareKey)) {
          candidates.push(parsed.bareKey);
        }
      } else {
        const qqCanon = `qq:${parsed.bareKey}`;
        if (!candidates.includes(qqCanon)) candidates.push(qqCanon);
      }
    }
    for (const cand of candidates) {
      const entry = overrides[cand];
      if (entry && typeof entry === 'object' && typeof entry.model === 'string' && entry.model.trim()) {
        return {
          model: entry.model.trim(),
          effort: typeof entry.effort === 'string' ? entry.effort.trim().toLowerCase() : '',
        };
      }
    }
    return null;
  }

  async function ensureChatModel(sessionId, keyHint = '') {
    const cfg = getCfg();
    const api = getApi();
    const selectionEpoch = getModelSelectionEpoch();
    if (modelAppliedSessions.get(sessionId) === selectionEpoch) return 'applied';
    const key = String(keyHint || reverse.get(sessionId) || '').trim();
    const override = resolveSessionModelOverride(cfg, key);
    const isAgy = cfg.backend === 'agy-cli';
    const activeBackendMode = isAgy ? String(api?.backendMode || cfg.agy?.backendMode || 'auto') : '';
    const isExtMode = isAgy && isExternalChatBackendMode(activeBackendMode);
    const extCfgNow = isExtMode
      ? (api?.getExternalApiConfig?.({ maskSecret: false }) || normalizeExternalApiConfig(cfg.agy?.externalApi))
      : null;
    const provider = isExtMode
      ? activeBackendMode
      : (isAgy ? 'antigravity' : String(cfg.dsh?.provider || 'deepseek-official'));
    const defaultGlobalModel = isExtMode
      ? (activeBackendMode === 'gemini-api' ? extCfgNow.geminiModel : extCfgNow.openaiModel)
      : String((isAgy ? cfg.agy?.model : cfg.dsh?.model) || cfg.dsh?.model || 'deepseek-flash');
    const model = override?.model || defaultGlobalModel;
    const configuredEffort = isExtMode
      ? REASONING_EFFORT_NONE
      : (override?.effort || String((isAgy ? cfg.agy?.effort : cfg.dsh?.reasoningEffort) || REASONING_EFFORT_DEFAULT));
    const effort = configuredEffort === REASONING_EFFORT_NONE ? '' : configuredEffort;
    let lastError = null;
    const attemptPlans = effort
      ? [{ effort, label: `reasoningEffort=${effort}` }, { effort: '', label: '不带 reasoningEffort' }]
      : [{ effort: '', label: '不带 reasoningEffort' }];
    modelPlans:
    for (const plan of attemptPlans) {
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
          const payload = { sessionId, provider, model };
          if (plan.effort) payload.reasoningEffort = plan.effort;
          const result = unwrap(await api.sessions.selectModel(payload), 'session.selectModel');
          modelAppliedSessions.set(sessionId, selectionEpoch);
          log(`已设置会话模型 ${sessionId} -> ${result.selected.provider}/${result.selected.model} (${result.selected.reasoningEffort ?? '默认'})`);
          return 'applied';
        } catch (error) {
          lastError = error;
          const reason = String(error?.message ?? error);
          log(`设置会话模型失败 ${sessionId}（${plan.label}，第 ${attempt}/2 次）: ${reason}`);
          if (/not[- ]?found/i.test(reason)) break modelPlans;
          if (plan.effort && /does not support reasoning effort/i.test(reason)) break;
          if (attempt < 2) await sleep(1000);
        }
      }
    }
    const message = String(lastError?.message ?? lastError ?? '');
    if (/not[- ]?found/i.test(message)) {
      modelAppliedSessions.set(sessionId, selectionEpoch);
      return 'not-found';
    }
    return 'failed';
  }

  async function ensureSession(key) {
    const cfg = getCfg();
    const state = getState();
    const api = getApi();
    const currentMode = getCurrentMode();
    const dshPresetIds = getDshPresetIds();
    const epoch = getSessionEpoch();
    const policy = sessionPolicy(key);
    if (!isSessionAllowedInCurrentMode(key)) throw new Error(`当前模式不允许会话 ${key}`);
    let existing = state.sessions[key];
    if (existing && !BOUND_SESSION_ID_RE.test(String(existing))) {
      log(`会话 ${key} 的 id 不是执行期绑定形态（${existing}），退役并按新规则重建`);
      retireSession(key);
      existing = state.sessions[key];
    }
    if (existing) {
      if (!isCurrentSession(key, existing)) {
        retireSession(key);
      } else {
        const applied = await ensureChatModel(existing, key);
        if (applied === 'not-found') {
          log(`会话 ${key} 在推理引擎侧已不存在，退役本地映射并在本次调用中重建`);
          retireSession(key);
        } else {
          if (epoch !== getSessionEpoch() || !isCurrentSession(key, existing)) throw new Error('会话创建期间已重置或权限已变化');
          return existing;
        }
      }
    }
    if (sessionPromises.has(key)) return sessionPromises.get(key);
    const promise = (async () => {
      const dir = cfg.sessionCwd ? String(cfg.sessionCwd) : path.join(STATE_DIR, 'agents');
      fs.mkdirSync(dir, { recursive: true });
      let sessionId;
      let lastError = null;
      const modeNow = getCurrentMode();
      const preset = modePreset(key, modeNow, cfg);
      const strictPreset = modeNow !== 'closed-agent';
      if (strictPreset && !preset) {
        const wanted = modeNow === 'reserved2' ? (cfg.socialV2?.agentPreset || cfg.agentPreset) : cfg.agentPreset;
        throw new Error(`拒绝为 ${key} 创建会话：模式 ${modeNow} 需要 preset "${wanted}"，但它不在 DSH 可用清单中（${dshPresetIds.join(', ') || '未知'}）。回退到 DSH 默认 preset 会把本地工具暴露给 QQ 群；请先运行 node scripts/setup-dsh.mjs 并重启 DSH。`);
      }
      for (const withPreset of strictPreset ? [true] : [true, false]) {
        try {
          const wsValue = unwrap(await api.workspace.create({ path: dir }), 'workspace.create');
          if (wsValue.created && cfg.workspaceTitle) {
            await api.workspace.rename({ workspaceId: wsValue.workspace.workspaceId, title: cfg.workspaceTitle });
          }
          const params = { workspaceId: wsValue.workspace.workspaceId };
          if (withPreset && preset) params.agentPreset = preset;
          const boundSessionId = encodeSelfKey(key);
          if (boundSessionId) params.sessionId = boundSessionId;
          const value = unwrap(await api.sessions.create(params), 'session.create');
          sessionId = value.sessionId;
          if (withPreset && preset) {
            log(`会话 ${key} 已挂载 preset ${preset}`);
          } else if (preset) {
            log(`⚠️ 会话 ${key} 未能挂载 preset ${preset}（${lastError?.message ?? '未知原因'}），已降级为无 preset 会话；请检查 ~/.dsh/.agent-presets/${preset} 后重启 DSH`);
          }
          break;
        } catch (error) {
          lastError = error;
        }
      }
      if (!sessionId) {
        throw new Error(`无法为 ${key} 创建 DSH 会话（模式 ${modeNow}，preset ${preset ?? '无'}）：${lastError?.message ?? '未知原因'}。已拒绝退化为 DSH 默认 preset 会话——那会把本地工具暴露给 QQ 群。`);
      }
      api.events.follow(sessionId);
      if (epoch !== getSessionEpoch() || policy !== sessionPolicy(key) || !isSessionAllowedInCurrentMode(key)) {
        log(`会话创建期间发生 reset，丢弃 ${key} 的新会话（${sessionId}）`);
        try { await withTimeout(api.workspace.archiveSession({ sessionId }), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); } catch {}
        throw new Error('会话创建期间已重置，丢弃新会话');
      }
      state.sessions[key] = sessionId;
      state.sessionPolicies[key] = policy;
      reverse.set(sessionId, key);
      saveState();
      await ensureChatModel(sessionId, key);
      if (epoch !== getSessionEpoch() || !isCurrentSession(key, sessionId)) {
        if (state.sessions[key] === sessionId) retireSession(key);
        throw new Error('会话创建期间已重置或权限已变化');
      }
      log(`新会话 ${key} -> ${sessionId}（模式 ${modeNow}，preset: ${modePreset(key, modeNow, cfg) ?? '默认'}）`);
      return sessionId;
    })();
    sessionPromises.set(key, promise);
    try {
      return await promise;
    } finally {
      if (sessionPromises.get(key) === promise) sessionPromises.delete(key);
    }
  }

  function attachWechatBotDispatch(wxClient) {
    wxClient.onPrivateMessage(async (event) => {
      if (String(event?.user_id ?? '') === String(event?.self_id ?? '')) return;
      const uid = String(event?.user_id ?? '').trim();
      if (uid) {
        sessionTransportMap.set(`wechat:private:${uid}`, 'wechat');
        wechatEntityIds.friends.add(uid);
      }
      try {
        await handleIncoming('private', event.user_id, { ...event, _channel: 'wechat' }, getCfg());
      } catch (error) {
        log('[wechat] 处理私聊消息出错:', error?.message ?? error);
      }
    });

    wxClient.onGroupMessage(async (event) => {
      if (
        String(event?.sender?.user_id ?? '') === String(event?.self_id ?? '')
        || String(event?.user_id ?? '') === String(event?.self_id ?? '')
      ) {
        return;
      }
      const gid = String(event?.group_id ?? '').trim();
      if (gid) {
        sessionTransportMap.set(`wechat:group:${gid}`, 'wechat');
        wechatEntityIds.groups.add(gid);
      }
      try {
        await handleIncoming('group', event.group_id, { ...event, _channel: 'wechat' }, getCfg());
      } catch (error) {
        log('[wechat] 处理群消息出错:', error?.message ?? error);
      }
    });

    wxClient.onEvent((event) => {
      wechatHealth.lastPacketAt = Date.now();
      if (event?.self_id != null && !wechatHealth.selfId) {
        wechatHealth.selfId = String(event.self_id);
      }
      if (event?.post_type === 'meta_event' && event?.meta_event_type === 'heartbeat') {
        if (typeof event.status?.online === 'boolean') {
          wechatHealth.accountOnline = event.status.online;
        }
      }
    });

    wxClient.on('open', () => {
      wechatHealth.connected = true;
      wechatHealth.lastError = '';
      wechatHealth.accountOnline = true;
      const openEpoch = Number(wxClient._connectionEpoch ?? 0);
      wxClient.getLoginInfo().then((info) => {
        if (Number(wxClient._connectionEpoch ?? 0) !== openEpoch) return;
        if (info?.user_id != null) wechatHealth.selfId = String(info.user_id);
        if (info?.nickname) wechatHealth.nickname = String(info.nickname).trim();
        log(`[wechat] ✅ 微信独立通道已上线（${wechatHealth.nickname || '微信哈基米'}, id=${wechatHealth.selfId || '?'}），可与 QQ 同时在线`);
      }).catch(() => {});
      try { onWechatConnected?.(); } catch {}
    });

    wxClient.on('close', () => {
      wechatHealth.connected = Boolean(wxClient.isConnected);
      if (!wechatHealth.connected) {
        wechatHealth.accountOnline = false;
      }
    });

    wxClient.on('error', (err) => {
      wechatHealth.lastError = err?.message ?? String(err);
    });
  }

  return {
    resolveSessionPlatform,
    isWechatKey,
    getBotForKey,
    resolveWechatLauncherConfig,
    wechatHealthSnapshot,
    noteUpstreamPacket,
    noteReceiveHealth,
    seedWechatEntityIdsFromIdMap,
    persistContactsCacheSnapshot,
    friendsListChanged,
    applyContactsSnapshotImpl,
    seedContactsCacheFromDiskImpl,
    dismissFriendProfile,
    undismissFriendProfile,
    getMemContactsCached,
    ensureMissingGroupNames,
    resolveSessionDisplayMetaImpl,
    buildLiveSessionDisplayPayloadImpl,
    getBiliShareCandidates,
    auditAndSend,
    ensureChatModel,
    ensureSession,
    attachWechatBotDispatch,
  };
}
