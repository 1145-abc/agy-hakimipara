/**
 * 双平台主人身份收敛与跨平台同人身份绑定解析器 (src/identity-links.js)
 *
 * 职责：
 * 1. 统一收敛 QQ (`ownerQQ`) 与微信 (`wechat.ownerWechatId`) 双平台主人身份判定：
 *    `isOwnerUser(uid, platform)`、`isOwnerQqSessionKey(key)`、`isOwnerWechatSessionKey(key)`、
 *    `isOwnerChatSessionKey(key)`、`isOwnerPrivateSessionKey(key)`；
 * 2. 支持 `ownerWechatId` 与 `identityLinks[].wechat` 填写桥接数字 ID（如 `800000001`）、
 *    `wechat:private:800000001`、`wxid_*` 或已缓存的微信好友备注/昵称，实时从 `contacts-cache`
 *    与 `wechat-id-map.json` 解析出规范数字 UID；
 * 3. 管理跨平台同人身份绑定 (`cfg.socialV2.identityLinks`: `qq:<uid> <-> wechat:<wid>`)，
 *    自动合并双端主人身份，并严格拦截任何试图把非主人账号绑定到主人 QQ/微信的提权配置。
 */
import { DESKTOP_PET_SESSION_KEY } from './desktop-pet.js';
import { parsePlatformKey } from './platform-key.js';

export const MAX_IDENTITY_LINKS = 200;

export function cleanQqAccountRef(raw) {
  const s = String(raw ?? '')
    .trim()
    .replace(/^qq:(?:private:)?/i, '')
    .replace(/^private:/i, '')
    .trim();
  return /^\d{4,20}$/.test(s) ? s : '';
}

export function cleanWechatAccountRef(raw) {
  const s = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .replace(/^wechat:(?:private:)?/i, '')
    .replace(/^private:/i, '')
    .trim();
  if (!s || s.length > 80) return '';
  return s;
}

export function normalizeIdentityLinkItem(raw, index = 0) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const qq = cleanQqAccountRef(raw.qq ?? raw.qqId ?? raw.qqUid ?? '');
  const wechat = cleanWechatAccountRef(raw.wechat ?? raw.wechatId ?? raw.wx ?? raw.wxId ?? '');
  if (!qq || !wechat) return null;
  const rawId = String(raw.id ?? '').trim().replace(/[^a-zA-Z0-9_:-]/g, '').slice(0, 48);
  const id = rawId || `link_${qq}_${index + 1}`;
  const label = String(raw.label ?? raw.name ?? raw.remark ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 40);
  const enabled = raw.enabled !== false;
  return { id, label, qq, wechat, enabled };
}

export function normalizeIdentityLinks(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seenQq = new Set();
  const seenWxLower = new Set();
  const seenIds = new Set();
  for (let i = 0; i < rawList.length; i += 1) {
    if (out.length >= MAX_IDENTITY_LINKS) break;
    const item = normalizeIdentityLinkItem(rawList[i], i);
    if (!item) continue;
    const wxKey = item.wechat.toLowerCase();
    if (seenQq.has(item.qq) || seenWxLower.has(wxKey)) continue;
    seenQq.add(item.qq);
    seenWxLower.add(wxKey);
    let finalId = item.id;
    if (seenIds.has(finalId)) finalId = `${finalId}_${i + 1}`.slice(0, 48);
    seenIds.add(finalId);
    out.push({ ...item, id: finalId });
  }
  return out;
}

export function resolveWechatUidFromSources(rawRef, {
  friends = null,
  idMapEntries = null,
} = {}) {
  const clean = cleanWechatAccountRef(rawRef);
  if (!clean) return '';
  if (/^\d+$/.test(clean)) return clean;

  if (Array.isArray(friends)) {
    const hit = friends.find((f) => {
      if (!f || (f.platform && f.platform !== 'wechat')) return false;
      const uid = String(f.id ?? f.user_id ?? '').trim();
      return (
        f.rawId === clean
        || f.wxid === clean
        || uid === clean
        || f.remark === clean
        || f.nickname === clean
      );
    });
    const mapped = hit ? String(hit.id ?? hit.user_id ?? '').trim() : '';
    if (/^\d+$/.test(mapped)) return mapped;
  }

  if (idMapEntries && typeof idMapEntries === 'object' && !Array.isArray(idMapEntries)) {
    const directCandidates = [clean, `p:${clean}`, `u:${clean}`];
    for (const dk of directCandidates) {
      const entry = idMapEntries[dk];
      if (entry && typeof entry === 'object' && entry.is_group !== true && !dk.startsWith('g:')) {
        const num = String(entry.id ?? '').trim();
        if (/^\d+$/.test(num)) return num;
      }
    }
    for (const [k, entry] of Object.entries(idMapEntries)) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.is_group === true || String(k).startsWith('g:')) continue;
      const num = String(entry.id ?? '').trim();
      if (!/^\d+$/.test(num)) continue;
      if (
        entry.key === clean
        || entry.wxid === clean
        || entry.wechatId === clean
        || entry.remark === clean
        || entry.raw_id === clean
        || entry.rawId === clean
        || entry.name === clean
      ) {
        return num;
      }
    }
  }

  return '';
}

export function createIdentityResolver({
  getCfg = () => ({}),
  getWechatFriends = () => [],
  getWechatIdMap = () => null,
  getWechatEntityIds = () => null,
} = {}) {
  function resolveOwnerQqUid() {
    const cfg = getCfg() || {};
    const raw = cfg.ownerQQ != null ? String(cfg.ownerQQ).trim() : '';
    return /^\d+$/.test(raw) ? raw : '';
  }

  function resolveWechatUid(rawRef, idMapEntries) {
    return resolveWechatUidFromSources(rawRef, {
      friends: typeof getWechatFriends === 'function' ? getWechatFriends() : [],
      idMapEntries: idMapEntries === undefined ? (typeof getWechatIdMap === 'function' ? getWechatIdMap() : null) : idMapEntries,
    });
  }

  function resolveOwnerWechatUid(idMapEntries) {
    const cfg = getCfg() || {};
    return resolveWechatUid(cfg.wechat?.ownerWechatId ?? '', idMapEntries);
  }

  function isOwnerQqSessionKey(key) {
    const owner = resolveOwnerQqUid();
    if (!owner) return false;
    const parsed = parsePlatformKey(key);
    if (!parsed || parsed.kind !== 'private' || parsed.id !== owner) return false;
    if (parsed.explicit) return parsed.platform === 'qq';
    const wxIds = typeof getWechatEntityIds === 'function' ? getWechatEntityIds() : null;
    if (wxIds && wxIds.friends?.has?.(owner)) return false;
    return true;
  }

  function isOwnerWechatSessionKey(key) {
    const ownerWx = resolveOwnerWechatUid();
    if (!ownerWx) return false;
    const parsed = parsePlatformKey(key);
    if (!parsed || parsed.kind !== 'private' || parsed.id !== ownerWx) return false;
    if (parsed.explicit) return parsed.platform === 'wechat';
    const wxIds = typeof getWechatEntityIds === 'function' ? getWechatEntityIds() : null;
    return Boolean(wxIds && wxIds.friends?.has?.(ownerWx));
  }

  function isOwnerChatSessionKey(key) {
    return isOwnerQqSessionKey(key) || isOwnerWechatSessionKey(key);
  }

  function isOwnerPrivateSessionKey(key) {
    if (String(key ?? '').trim().toLowerCase() === DESKTOP_PET_SESSION_KEY) return true;
    return isOwnerChatSessionKey(key);
  }

  function isOwnerUser(userId, platform = 'qq') {
    const uid = String(userId ?? '').trim();
    if (!uid) return false;
    const normPlat = String(platform ?? '').trim().toLowerCase();
    if (normPlat === 'wechat') {
      const ownerWx = resolveOwnerWechatUid();
      if (ownerWx && uid === ownerWx) return true;
      const resolvedInput = resolveWechatUid(uid);
      return Boolean(ownerWx && resolvedInput && resolvedInput === ownerWx);
    }
    const ownerQq = resolveOwnerQqUid();
    return Boolean(ownerQq && cleanQqAccountRef(uid) === ownerQq);
  }

  function getOwnerInteropContext() {
    const cfg = getCfg() || {};
    return {
      syncEnabled: cfg.desktopPet?.syncMemoryWithChat !== false,
      ownerQq: resolveOwnerQqUid(),
      ownerWechatId: resolveOwnerWechatUid(),
    };
  }

  /**
   * 返回当前所有生效的跨平台同人绑定对（包含自动绑定的主人双端，且物理阻断非主人对主人账号的越权绑定）。
   */
  function getResolvedIdentityLinks({ includeUnresolved = false } = {}) {
    const cfg = getCfg() || {};
    const ownerQq = resolveOwnerQqUid();
    const ownerWx = resolveOwnerWechatUid();
    const ownerWxRaw = cleanWechatAccountRef(cfg.wechat?.ownerWechatId ?? '');
    const rawList = normalizeIdentityLinks(cfg.socialV2?.identityLinks);

    const out = [];
    const usedQq = new Set();
    const usedWx = new Set();

    if (ownerQq && (ownerWx || (includeUnresolved && ownerWxRaw))) {
      usedQq.add(ownerQq);
      if (ownerWx) usedWx.add(ownerWx);
      out.push({
        id: '__owner__',
        label: '主人',
        qq: ownerQq,
        wechat: ownerWx,
        wechatRaw: ownerWxRaw || ownerWx,
        enabled: true,
        resolved: Boolean(ownerWx),
        isOwner: true,
      });
    }

    for (const item of rawList) {
      const resolvedWx = resolveWechatUid(item.wechat);
      const isExactOwnerPair = Boolean(ownerQq && ownerWx && item.qq === ownerQq && resolvedWx === ownerWx);
      if (isExactOwnerPair) continue;
      // 严禁把普通好友账号绑定到主人 QQ 或主人微信（防越权污染主人记忆/好感）
      if ((ownerQq && item.qq === ownerQq) || (ownerWx && resolvedWx && resolvedWx === ownerWx)) {
        continue;
      }
      if (ownerWxRaw && item.wechat.toLowerCase() === ownerWxRaw.toLowerCase() && (!ownerQq || item.qq !== ownerQq)) {
        continue;
      }
      if (!item.enabled && !includeUnresolved) continue;
      if (!resolvedWx && !includeUnresolved) continue;
      if (usedQq.has(item.qq) || (resolvedWx && usedWx.has(resolvedWx))) continue;
      usedQq.add(item.qq);
      if (resolvedWx) usedWx.add(resolvedWx);
      out.push({
        id: item.id,
        label: item.label || '',
        qq: item.qq,
        wechat: resolvedWx,
        wechatRaw: item.wechat,
        enabled: item.enabled !== false,
        resolved: Boolean(resolvedWx),
        isOwner: false,
      });
    }

    return out;
  }

  function resolveLinkedPeer(userId, platform = 'qq') {
    const uid = String(userId ?? '').trim();
    if (!uid) return null;
    const normPlat = String(platform ?? '').trim().toLowerCase() === 'wechat' ? 'wechat' : 'qq';
    const links = getResolvedIdentityLinks({ includeUnresolved: false });
    for (const link of links) {
      if (!link.enabled || !link.qq || !link.wechat) continue;
      if (normPlat === 'qq' && link.qq === uid) {
        return {
          id: link.id,
          label: link.label,
          qq: link.qq,
          wechat: link.wechat,
          peerUid: link.wechat,
          peerPlatform: 'wechat',
          peerKey: `wechat:private:${link.wechat}`,
          isOwner: Boolean(link.isOwner),
        };
      }
      if (normPlat === 'wechat' && link.wechat === uid) {
        return {
          id: link.id,
          label: link.label,
          qq: link.qq,
          wechat: link.wechat,
          peerUid: link.qq,
          peerPlatform: 'qq',
          peerKey: `qq:private:${link.qq}`,
          isOwner: Boolean(link.isOwner),
        };
      }
    }
    return null;
  }

  return {
    resolveOwnerQqUid,
    resolveWechatUid,
    resolveOwnerWechatUid,
    isOwnerQqSessionKey,
    isOwnerWechatSessionKey,
    isOwnerChatSessionKey,
    isOwnerPrivateSessionKey,
    isOwnerUser,
    getOwnerInteropContext,
    getResolvedIdentityLinks,
    resolveLinkedPeer,
  };
}
