/**
 * 原生极速入群/邀群/好友验证申请监控审批与 0-Token 群管执行引擎 (src/join-requests.js)
 *
 * 设计要点：
 * 1. 物理级总开关（默认 `enabled: false`）：关闭态零事件拦截、零后台对账、零 MCP 工具膨胀；
 * 2. 复用 `runtime.db` SQLite WAL 一表统管 `group_add`（申请入群）、`group_invite`（邀机器人入群）、`friend_add`（加好友验证）；
 * 3. `flag` 幂等去重 + `processing` 60 秒租约 + 单调递增 `updated_at` 乐观锁（Fencing Token）防三端并发撞车；
 * 4. `group_increase` 外部收敛：其他群管在手机 QQ 客户端同意后自动收敛待审单；OneBot WS `open`/重连时精准对账一次 `get_group_system_msg`；
 * 5. 纯确定性规则秒批（防伪造 `答案：` 提取 + 拒绝黑名单词全文优先 + 最低 QQ 等级门槛）；
 * 6. 主人 `0-Token` 进程内极速指令（`<30ms`，申请人留言 100% 物理不接触大模型）：
 *    - 审批：`#准 [J1|QQ号] [备注]` / `#拒 [J1|QQ号] [理由]` / `#待审`（均兼容 `/` 前缀）
 *    - 群管：`#禁言 <@或QQ> [10m/2h/1d]` / `#解禁 <@或QQ>` / `#踢 <@或QQ> [拉黑]` / `#改名片 <@或QQ> <名片>`（严格受 `botPermissions` 三维矩阵门控）。
 */
import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';

const PROCESSING_TIMEOUT_MS = 60_000;
const VALID_GROUP_MODES = new Set(['manual', 'keyword', 'auto_all', 'auto_reject']);
const VALID_INVITE_MODES = new Set(['manual', 'auto_all', 'auto_reject']);
const VALID_FRIEND_MODES = new Set(['manual', 'keyword', 'auto_all', 'auto_reject']);

export const DEFAULT_JOIN_REQUESTS_CONFIG = Object.freeze({
  enabled: false,
  notifyOwnerDm: true,
  syncOnConnect: true,
  groupMode: 'manual',
  inviteMode: 'manual',
  friendMode: 'manual',
  approveKeywords: [],
  rejectKeywords: [],
  minQqLevel: 0,
  defaultRejectReason: '',
  friendRemarkTemplate: '',
  groupOverrides: {},
});

function parseKeywordList(raw) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map((s) => String(s ?? '').trim()).filter(Boolean))].slice(0, 60);
  }
  return [...new Set(
    String(raw ?? '')
      .split(/[,，;\n]+/)
      .map((s) => s.trim())
      .filter(Boolean),
  )].slice(0, 60);
}

export function normalizeJoinRequestsConfig(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const groupMode = VALID_GROUP_MODES.has(src.groupMode) ? src.groupMode : 'manual';
  const inviteMode = VALID_INVITE_MODES.has(src.inviteMode) ? src.inviteMode : 'manual';
  const friendMode = VALID_FRIEND_MODES.has(src.friendMode) ? src.friendMode : 'manual';
  const rawLvl = Number(src.minQqLevel);
  const minQqLevel = Number.isFinite(rawLvl) && rawLvl > 0 ? Math.min(256, Math.round(rawLvl)) : 0;

  const groupOverrides = {};
  if (src.groupOverrides && typeof src.groupOverrides === 'object' && !Array.isArray(src.groupOverrides)) {
    for (const [gid, ov] of Object.entries(src.groupOverrides)) {
      const cleanGid = String(gid ?? '').replace(/\D/g, '');
      if (!cleanGid || !ov || typeof ov !== 'object') continue;
      groupOverrides[cleanGid] = {
        ...(VALID_GROUP_MODES.has(ov.mode) ? { mode: ov.mode } : {}),
        ...(ov.approveKeywords !== undefined ? { approveKeywords: parseKeywordList(ov.approveKeywords) } : {}),
        ...(ov.rejectKeywords !== undefined ? { rejectKeywords: parseKeywordList(ov.rejectKeywords) } : {}),
        ...(Number.isFinite(Number(ov.minQqLevel)) ? { minQqLevel: Math.max(0, Math.min(256, Math.round(Number(ov.minQqLevel)))) } : {}),
        ...(typeof ov.defaultRejectReason === 'string' ? { defaultRejectReason: ov.defaultRejectReason.trim().slice(0, 120) } : {}),
      };
    }
  }

  const rawNotify = typeof src.notifyOwnerDm === 'boolean'
    ? src.notifyOwnerDm
    : (typeof src.notifyOwner === 'boolean' ? src.notifyOwner : true);

  return {
    enabled: src.enabled === true,
    notifyOwnerDm: rawNotify,
    syncOnConnect: src.syncOnConnect !== false,
    groupMode,
    inviteMode,
    friendMode,
    approveKeywords: parseKeywordList(src.approveKeywords),
    rejectKeywords: parseKeywordList(src.rejectKeywords),
    minQqLevel,
    defaultRejectReason: String(src.defaultRejectReason ?? '').trim().slice(0, 120),
    friendRemarkTemplate: String(src.friendRemarkTemplate ?? '').trim().slice(0, 64),
    groupOverrides,
  };
}

/**
 * 防伪造提取入群问答中的「答案：」文本用于放行关键词匹配。
 * 仅当原始 comment 以 `问题[0-9]*：` 开头时按行提取 `答案：` 段；
 * 拒绝黑名单词始终扫描完整原始 comment，防止申请人在自造 `\n答案：` 前夹带黑名单词绕过。
 */
export function extractAnswerForMatching(rawComment) {
  const text = String(rawComment ?? '').replace(/\r\n?/g, '\n').trim();
  if (!text) return '';
  if (!/^\s*问题\d*[：:]/u.test(text)) {
    return text;
  }
  const lines = text.split('\n');
  const answers = [];
  let inAnswer = false;
  for (const line of lines) {
    if (/^\s*问题\d*[：:]/u.test(line)) {
      inAnswer = false;
      continue;
    }
    const ansMatch = /^\s*答案[：:]\s*(.*)$/u.exec(line);
    if (ansMatch) {
      inAnswer = true;
      if (ansMatch[1].trim()) answers.push(ansMatch[1].trim());
      continue;
    }
    if (inAnswer && line.trim()) {
      answers.push(line.trim());
    }
  }
  return answers.join('\n').trim();
}

export function evaluateJoinRequestPolicy({
  reqKind = 'group_add',
  groupId = '',
  comment = '',
  qqLevel = null,
  policy = DEFAULT_JOIN_REQUESTS_CONFIG,
} = {}) {
  const norm = normalizeJoinRequestsConfig(policy);
  const cleanGid = String(groupId ?? '').replace(/\D/g, '');
  const ov = (reqKind === 'group_add' && cleanGid && norm.groupOverrides[cleanGid])
    ? norm.groupOverrides[cleanGid]
    : null;

  const effMode = reqKind === 'group_invite'
    ? norm.inviteMode
    : (reqKind === 'friend_add'
      ? norm.friendMode
      : (ov?.mode || norm.groupMode));
  const rejectKeywords = ov?.rejectKeywords ?? norm.rejectKeywords;
  const approveKeywords = ov?.approveKeywords ?? norm.approveKeywords;
  const minQqLevel = ov?.minQqLevel ?? norm.minQqLevel;
  const defaultRejectReason = ov?.defaultRejectReason ?? norm.defaultRejectReason;

  const rawLower = String(comment ?? '').toLowerCase();
  const ansLower = extractAnswerForMatching(comment).toLowerCase();

  // 1. 拒绝关键词全文优先（仅对带留言的加群/加好友生效）
  if (reqKind !== 'group_invite' && rejectKeywords.length > 0 && rawLower) {
    for (const kw of rejectKeywords) {
      const k = kw.toLowerCase();
      if (k && (rawLower.includes(k) || ansLower.includes(k))) {
        return {
          decision: 'reject',
          reason: defaultRejectReason || '未通过验证信息审核',
          matchedRule: `reject_keyword:${kw}`,
        };
      }
    }
  }

  // 2. 自动拒绝模式
  if (effMode === 'auto_reject') {
    return {
      decision: 'reject',
      reason: defaultRejectReason || '',
      matchedRule: 'auto_reject',
    };
  }

  // 3. 人工模式
  if (effMode === 'manual') {
    return { decision: 'manual', reason: '', matchedRule: 'manual' };
  }

  // 4. QQ 等级门槛（未满足最低等级、等级为 0 或未探测到等级时一律转人工待审，严防 0 级新号/隐藏等级绕过自动秒过）
  if (reqKind !== 'group_invite' && minQqLevel > 0) {
    const hasValidLevel = qqLevel !== null
      && qqLevel !== undefined
      && qqLevel !== ''
      && Number.isFinite(Number(qqLevel))
      && Number(qqLevel) >= 0;
    const numericLevel = hasValidLevel ? Number(qqLevel) : null;
    if (numericLevel === null || numericLevel < minQqLevel) {
      return {
        decision: 'manual',
        reason: numericLevel === null
          ? `未获取到有效QQ等级，需人工复核（门槛 ${minQqLevel}）`
          : `QQ等级(${numericLevel})低于自动放行门槛(${minQqLevel})`,
        matchedRule: 'below_min_level',
      };
    }
  }

  // 5. 全部自动放行
  if (effMode === 'auto_all') {
    return { decision: 'approve', reason: '', matchedRule: 'auto_all' };
  }

  // 6. 关键词放行（仅匹配防伪造提取后的真实答案段）
  if (effMode === 'keyword') {
    if (approveKeywords.length > 0 && ansLower) {
      for (const kw of approveKeywords) {
        const k = kw.toLowerCase();
        if (k && ansLower.includes(k)) {
          return {
            decision: 'approve',
            reason: '',
            matchedRule: `approve_keyword:${kw}`,
          };
        }
      }
    }
    return { decision: 'manual', reason: '', matchedRule: 'keyword_unmatched' };
  }

  return { decision: 'manual', reason: '', matchedRule: 'manual' };
}

export function parseDurationToSeconds(rawInput, defaultSec = 600) {
  const s = String(rawInput ?? '').trim().toLowerCase();
  if (!s) return defaultSec;
  const m = /^(\d+(?:\.\d+)?)\s*(s|sec|秒|m|min|分|分钟|h|hr|小时|时|d|day|天)?$/i.exec(s);
  if (!m) return null;
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val < 0) return null;
  if (val === 0) return 0;
  const unit = (m[2] || 'm').toLowerCase();
  let sec = val;
  if (['m', 'min', '分', '分钟'].includes(unit)) sec = val * 60;
  else if (['h', 'hr', '小时', '时'].includes(unit)) sec = val * 3600;
  else if (['d', 'day', '天'].includes(unit)) sec = val * 86400;
  return Math.max(1, Math.min(30 * 86400, Math.round(sec)));
}

/**
 * 解析主人 0-Token 审批与群管指令。
 */
export function parseOwnerModerationCommand(rawText, messageSegments = []) {
  const raw = String(rawText ?? '').trim();
  if (!raw) return null;

  // 1. 查看待审列表：#待审 / /待审 / #申请列表 / /申请列表
  if (/^(?:\/|#|!|！)\s*(?:待审|申请列表|入群申请)\s*$/i.test(raw)) {
    return { category: 'requests', action: 'list' };
  }

  // 2. 批准申请：#准 [J1|QQ] [备注] / /准 ... / #同意 ...
  const approveMatch = /^(?:\/|#|!|！)\s*(?:准|批准|同意)(?:\s+([\s\S]*)|$)/i.exec(raw);
  if (approveMatch) {
    const rest = String(approveMatch[1] ?? '').trim();
    if (!rest) return { category: 'requests', action: 'approve', target: '', remark: '' };
    const parts = rest.split(/\s+/);
    const first = parts[0].replace(/^#/, '');
    if (/^(?:J\d{1,7}|\d{5,15})$/i.test(first)) {
      return {
        category: 'requests',
        action: 'approve',
        target: first.toUpperCase(),
        remark: parts.slice(1).join(' ').trim(),
      };
    }
    return { category: 'requests', action: 'approve', target: '', remark: rest };
  }

  // 3. 拒绝申请：#拒 [J1|QQ] [理由] / /拒 ... / #拒绝 ...
  const rejectMatch = /^(?:\/|#|!|！)\s*(?:拒|拒绝|驳回)(?:\s+([\s\S]*)|$)/i.exec(raw);
  if (rejectMatch) {
    const rest = String(rejectMatch[1] ?? '').trim();
    if (!rest) return { category: 'requests', action: 'reject', target: '', reason: '' };
    const parts = rest.split(/\s+/);
    const first = parts[0].replace(/^#/, '');
    if (/^(?:J\d{1,7}|\d{5,15})$/i.test(first)) {
      return {
        category: 'requests',
        action: 'reject',
        target: first.toUpperCase(),
        reason: parts.slice(1).join(' ').trim(),
      };
    }
    return { category: 'requests', action: 'reject', target: '', reason: rest };
  }

  // 提取首个 @ 的 QQ 号作为辅助目标
  const firstAtQq = Array.isArray(messageSegments)
    ? (() => {
        const hit = messageSegments.find((seg) => seg?.type === 'at' && /^\d{5,15}$/.test(String(seg?.data?.qq ?? '').trim()));
        return hit ? String(hit.data.qq).trim() : '';
      })()
    : '';

  // 4. 禁言：#禁言 [@某人 或 QQ号] [10m]
  const muteMatch = /^(?:\/|#|!|！)\s*禁言(?:\s+([\s\S]*)|$)/i.exec(raw);
  if (muteMatch) {
    const tokens = String(muteMatch[1] ?? '').trim().split(/\s+/).filter(Boolean);
    let targetQq = firstAtQq;
    let durationRaw = '';
    for (const tok of tokens) {
      const cleanQq = tok.replace(/^@/, '');
      if (!targetQq && /^\d{5,15}$/.test(cleanQq)) {
        targetQq = cleanQq;
      } else if (!durationRaw && /^\d+(?:\.\d+)?\s*(?:s|sec|秒|m|min|分|分钟|h|hr|小时|时|d|day|天)?$/i.test(tok)) {
        durationRaw = tok;
      }
    }
    return { category: 'group_admin', action: 'mute', targetQq, durationRaw };
  }

  // 5. 解禁：#解禁 [@某人 或 QQ号]
  const unmuteMatch = /^(?:\/|#|!|！)\s*解禁(?:\s+([\s\S]*)|$)/i.exec(raw);
  if (unmuteMatch) {
    const tokens = String(unmuteMatch[1] ?? '').trim().split(/\s+/).filter(Boolean);
    let targetQq = firstAtQq;
    if (!targetQq) {
      const hit = tokens.find((t) => /^\d{5,15}$/.test(t.replace(/^@/, '')));
      if (hit) targetQq = hit.replace(/^@/, '');
    }
    return { category: 'group_admin', action: 'unmute', targetQq };
  }

  // 6. 踢人：#踢 [@某人 或 QQ号] [拉黑]
  const kickMatch = /^(?:\/|#|!|！)\s*(?:踢|踢出)(?:\s+([\s\S]*)|$)/i.exec(raw);
  if (kickMatch) {
    const rest = String(kickMatch[1] ?? '').trim();
    const tokens = rest.split(/\s+/).filter(Boolean);
    let targetQq = firstAtQq;
    if (!targetQq) {
      const hit = tokens.find((t) => /^\d{5,15}$/.test(t.replace(/^@/, '')));
      if (hit) targetQq = hit.replace(/^@/, '');
    }
    const rejectAgain = /(?:拉黑|永不|拒绝再加|block|ban)/i.test(rest);
    return { category: 'group_admin', action: 'kick', targetQq, rejectAgain };
  }

  // 7. 改名片：#改名片 <@某人 或 QQ号> <新名片>
  const cardMatch = /^(?:\/|#|!|！)\s*改名片(?:\s+([\s\S]*)|$)/i.exec(raw);
  if (cardMatch) {
    const rest = String(cardMatch[1] ?? '').trim();
    let targetQq = firstAtQq;
    let card = '';
    if (firstAtQq) {
      // 去掉开头的 @昵称 token
      const stripped = rest.replace(/^@\S+\s*/, '').trim();
      card = stripped;
    } else {
      const m = /^@?(\d{5,15})(?:\s+([\s\S]*))?$/.exec(rest);
      if (m) {
        targetQq = m[1];
        card = String(m[2] ?? '').trim();
      }
    }
    return { category: 'group_admin', action: 'set_card', targetQq, card };
  }

  return null;
}

export function createJoinRequestManager({
  runtimeDb = null,
  dbPath = ':memory:',
  getCfg = () => ({}),
  getBot = () => null,
  botPermissions = null,
  allowedGroupCheck = null,
  isOwnerUser = null,
  sendToQQ = async () => true,
  getSelfUserId = () => '',
  appendActivity = () => {},
  log = () => {},
} = {}) {
  const sharedDb = runtimeDb?.getRawDb?.() || null;
  const ownDb = sharedDb ? null : new DatabaseSync(dbPath || ':memory:');
  const db = sharedDb || ownDb;
  const bus = new EventEmitter();

  db.exec(`
    CREATE TABLE IF NOT EXISTS join_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      short_code TEXT NOT NULL DEFAULT '',
      flag TEXT NOT NULL UNIQUE,
      req_kind TEXT NOT NULL DEFAULT 'group_add',
      sub_type TEXT NOT NULL DEFAULT 'add',
      group_id TEXT NOT NULL DEFAULT '',
      group_name TEXT NOT NULL DEFAULT '',
      user_id TEXT NOT NULL,
      user_name TEXT NOT NULL DEFAULT '',
      invitor_id TEXT NOT NULL DEFAULT '',
      invitor_name TEXT NOT NULL DEFAULT '',
      comment TEXT NOT NULL DEFAULT '',
      qq_level INTEGER DEFAULT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      decision_source TEXT NOT NULL DEFAULT '',
      operator_id TEXT NOT NULL DEFAULT '',
      reject_reason TEXT NOT NULL DEFAULT '',
      friend_remark TEXT NOT NULL DEFAULT '',
      error_msg TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'ws',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      handled_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_join_req_status_time ON join_requests(status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_join_req_group_user ON join_requests(group_id, user_id, status);
    CREATE INDEX IF NOT EXISTS idx_join_req_code ON join_requests(short_code);
  `);

  function isEnabled() {
    return getCfg()?.joinRequests?.enabled === true;
  }

  function getPolicy() {
    return normalizeJoinRequestsConfig(getCfg()?.joinRequests);
  }

  function isGroupAllowed(groupId) {
    const gid = String(groupId ?? '').replace(/\D/g, '');
    if (!gid) return false;
    if (typeof allowedGroupCheck === 'function') {
      return Boolean(allowedGroupCheck(gid, getCfg()));
    }
    const cfg = getCfg();
    const deny = (cfg?.deny?.groups || []).map(String);
    if (deny.includes(gid) || deny.includes(`qq:${gid}`)) return false;
    const allow = (cfg?.allow?.groups || []).map(String);
    if (allow.length > 0) {
      return allow.includes(gid) || allow.includes(`qq:${gid}`) || allow.includes(`qq:group:${gid}`);
    }
    return cfg?.allowAllWhenEmpty === true;
  }

  function formatRow(r) {
    if (!r) return null;
    return {
      id: Number(r.id),
      shortCode: String(r.short_code || `J${r.id}`),
      flag: String(r.flag),
      reqKind: String(r.req_kind),
      subType: String(r.sub_type),
      groupId: String(r.group_id || ''),
      groupName: String(r.group_name || ''),
      userId: String(r.user_id || ''),
      userName: String(r.user_name || ''),
      invitorId: String(r.invitor_id || ''),
      invitorName: String(r.invitor_name || ''),
      comment: String(r.comment || ''),
      qqLevel: r.qq_level == null ? null : Number(r.qq_level),
      status: String(r.status),
      decisionSource: String(r.decision_source || ''),
      operatorId: String(r.operator_id || ''),
      rejectReason: String(r.reject_reason || ''),
      friendRemark: String(r.friend_remark || ''),
      errorMsg: String(r.error_msg || ''),
      source: String(r.source || 'ws'),
      createdAt: Number(r.created_at) || 0,
      updatedAt: Number(r.updated_at) || 0,
      handledAt: Number(r.handled_at) || 0,
    };
  }

  async function enrichMetadataFromOneBot({ reqKind, groupId, userId, groupName = '', userName = '', qqLevel = null }) {
    let gName = String(groupName || '').trim();
    let uName = String(userName || '').trim();
    let lvl = qqLevel != null && Number.isFinite(Number(qqLevel)) ? Number(qqLevel) : null;
    const bot = getBot?.();
    if (!bot || typeof bot.call !== 'function') {
      return { groupName: gName, userName: uName, qqLevel: lvl };
    }
    const tasks = [];
    if (reqKind !== 'friend_add' && groupId && !gName) {
      tasks.push(
        bot.call('get_group_info', { group_id: Number(groupId) }, { timeoutMs: 3000 })
          .then((info) => { if (info?.group_name) gName = String(info.group_name).trim(); })
          .catch(() => {}),
      );
    }
    if (userId && (!uName || lvl == null)) {
      tasks.push(
        bot.call('get_stranger_info', { user_id: Number(userId) }, { timeoutMs: 3000 })
          .then((info) => {
            if (!uName && info?.nickname) uName = String(info.nickname).trim();
            const rawL = info?.qqLevel ?? info?.level;
            if (lvl == null && rawL != null && Number.isFinite(Number(rawL))) lvl = Number(rawL);
          })
          .catch(() => {}),
      );
    }
    if (tasks.length > 0) await Promise.all(tasks);
    return { groupName: gName, userName: uName, qqLevel: lvl };
  }

  function upsertRequestRecord({
    flag,
    reqKind = 'group_add',
    subType = 'add',
    groupId = '',
    groupName = '',
    userId = '',
    userName = '',
    invitorId = '',
    invitorName = '',
    comment = '',
    qqLevel = null,
    source = 'ws',
  }) {
    const cleanFlag = String(flag ?? '').trim();
    const cleanUid = String(userId ?? '').trim();
    if (!cleanFlag || !cleanUid) {
      throw new Error('申请记录缺少有效的 flag 或 user_id');
    }
    const cleanGid = String(groupId ?? '').replace(/\D/g, '');
    const cleanComment = String(comment ?? '').trim().slice(0, 1000);
    const now = Date.now();

    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = db.prepare('SELECT * FROM join_requests WHERE flag = ?').get(cleanFlag);
      if (existing) {
        const mergedGName = groupName || existing.group_name || '';
        const mergedUName = userName || existing.user_name || '';
        const mergedInv = invitorId || existing.invitor_id || '';
        const mergedInvName = invitorName || existing.invitor_name || '';
        const mergedComment = cleanComment || existing.comment || '';
        const mergedLvl = qqLevel != null ? Number(qqLevel) : existing.qq_level;
        db.prepare(`
          UPDATE join_requests
          SET group_name = ?, user_name = ?, invitor_id = ?, invitor_name = ?, comment = ?, qq_level = ?, updated_at = ?
          WHERE id = ?
        `).run(mergedGName, mergedUName, mergedInv, mergedInvName, mergedComment, mergedLvl, now, existing.id);
        const updated = db.prepare('SELECT * FROM join_requests WHERE id = ?').get(existing.id);
        db.exec('COMMIT');
        return { item: formatRow(updated), isNew: false };
      }

      const ins = db.prepare(`
        INSERT INTO join_requests (
          short_code, flag, req_kind, sub_type, group_id, group_name,
          user_id, user_name, invitor_id, invitor_name, comment, qq_level,
          status, source, created_at, updated_at
        ) VALUES ('', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
      `).run(
        cleanFlag,
        reqKind,
        subType,
        cleanGid,
        String(groupName || '').slice(0, 80),
        cleanUid,
        String(userName || '').slice(0, 80),
        String(invitorId || '').slice(0, 32),
        String(invitorName || '').slice(0, 80),
        cleanComment,
        qqLevel != null && Number.isFinite(Number(qqLevel)) ? Number(qqLevel) : null,
        source,
        now,
        now,
      );
      const rowId = Number(ins.lastInsertRowid);
      const shortCode = `J${rowId}`;
      db.prepare('UPDATE join_requests SET short_code = ? WHERE id = ?').run(shortCode, rowId);
      const created = db.prepare('SELECT * FROM join_requests WHERE id = ?').get(rowId);
      db.exec('COMMIT');
      return { item: formatRow(created), isNew: true };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  function locateRequest(identifier, { statusFilter = '', groupId = '' } = {}) {
    const raw = String(identifier ?? '').trim().replace(/^#/, '');
    if (!raw) {
      const where = [];
      const args = [];
      if (statusFilter) { where.push('status = ?'); args.push(statusFilter); }
      if (groupId) { where.push('group_id = ?'); args.push(String(groupId)); }
      const sql = `SELECT * FROM join_requests ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT 5`;
      const rows = db.prepare(sql).all(...args).map(formatRow);
      if (rows.length === 1) return { item: rows[0] };
      if (rows.length > 1) return { ambiguous: rows };
      return { item: null };
    }

    if (/^J\d{1,8}$/i.test(raw)) {
      const row = db.prepare('SELECT * FROM join_requests WHERE short_code = ?').get(raw.toUpperCase());
      return { item: formatRow(row) };
    }
    if (/^\d{1,4}$/.test(raw)) {
      const row = db.prepare('SELECT * FROM join_requests WHERE id = ?').get(Number(raw));
      if (row) return { item: formatRow(row) };
    }
    const byFlag = db.prepare('SELECT * FROM join_requests WHERE flag = ?').get(raw);
    if (byFlag) return { item: formatRow(byFlag) };

    if (/^\d{5,15}$/.test(raw)) {
      const where = ['user_id = ?'];
      const args = [raw];
      if (statusFilter) { where.push('status = ?'); args.push(statusFilter); }
      if (groupId) { where.push('group_id = ?'); args.push(String(groupId)); }
      const row = db.prepare(`SELECT * FROM join_requests WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT 1`).get(...args);
      return { item: formatRow(row) };
    }
    return { item: null };
  }

  function renderFriendRemark(template, item, explicitRemark = '') {
    const direct = String(explicitRemark ?? '').trim();
    if (direct) return direct.slice(0, 64);
    const tpl = String(template ?? '').trim();
    if (!tpl) return '';
    return tpl
      .replace(/\{nickname\}/gi, item.userName || item.userId)
      .replace(/\{qq\}/gi, item.userId)
      .trim()
      .slice(0, 64);
  }

  async function executeDecision(targetIdentifier, {
    approve = true,
    reason = '',
    remark = '',
    decisionSource = 'console',
    operatorId = '',
    groupIdScope = '',
  } = {}) {
    const located = locateRequest(targetIdentifier, {
      statusFilter: !targetIdentifier ? 'pending' : '',
      groupId: groupIdScope,
    });
    if (located.ambiguous) {
      return {
        ok: false,
        ambiguous: located.ambiguous,
        statusCode: 409,
        error: `当前有 ${located.ambiguous.length} 条待审申请，请指定编号（例如：#准 ${located.ambiguous[0].shortCode}）`,
      };
    }
    const target = located.item;
    if (!target) {
      return { ok: false, statusCode: 404, error: '未找到匹配的待处理申请记录' };
    }
    if (groupIdScope && target.reqKind !== 'friend_add' && target.groupId !== String(groupIdScope)) {
      return { ok: false, statusCode: 403, error: '安全拦截：群聊内禁止跨群审批其他群的入群申请' };
    }

    // 1. BEGIN IMMEDIATE 原子抢占 + 单调递增 Fencing Token
    let claimToken = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      const fresh = db.prepare('SELECT * FROM join_requests WHERE id = ?').get(target.id);
      if (!fresh) {
        db.exec('ROLLBACK');
        return { ok: false, statusCode: 404, error: '申请记录不存在' };
      }
      if (fresh.status === 'approved' || fresh.status === 'rejected') {
        db.exec('ROLLBACK');
        return {
          ok: false,
          conflict: true,
          statusCode: 409,
          error: `该申请 [${fresh.short_code}] 已被处理（状态：${fresh.status}，来源：${fresh.decision_source || '未知'}）`,
          item: formatRow(fresh),
        };
      }
      const now = Date.now();
      if (fresh.status === 'processing' && (now - Number(fresh.updated_at)) < PROCESSING_TIMEOUT_MS) {
        db.exec('ROLLBACK');
        return {
          ok: false,
          conflict: true,
          statusCode: 409,
          error: `该申请 [${fresh.short_code}] 正在处理中，请勿重复提交`,
          item: formatRow(fresh),
        };
      }
      claimToken = Math.max(now, Number(fresh.updated_at || 0) + 1);
      db.prepare(`UPDATE join_requests SET status = 'processing', updated_at = ? WHERE id = ?`).run(claimToken, fresh.id);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }

    const policy = getPolicy();
    const cleanReason = (!approve ? (String(reason ?? '').trim() || policy.defaultRejectReason) : '').slice(0, 120);
    const cleanRemark = (approve && target.reqKind === 'friend_add')
      ? renderFriendRemark(policy.friendRemarkTemplate, target, remark)
      : '';

    const bot = getBot?.();
    if (!bot) {
      const finTs = Math.max(Date.now(), claimToken + 1);
      db.prepare(`
        UPDATE join_requests
        SET status = 'failed', error_msg = 'OneBot 尚未连接', updated_at = ?
        WHERE id = ? AND status = 'processing' AND updated_at = ?
      `).run(finTs, target.id, claimToken);
      return { ok: false, statusCode: 503, error: 'OneBot 尚未连接，无法下发审批结果' };
    }

    try {
      if (target.reqKind === 'friend_add') {
        if (typeof bot.setFriendAddRequest === 'function') {
          await bot.setFriendAddRequest(target.flag, Boolean(approve), cleanRemark, { timeoutMs: 8000 });
        } else {
          await bot.call('set_friend_add_request', {
            flag: target.flag,
            approve: Boolean(approve),
            ...(approve && cleanRemark ? { remark: cleanRemark } : {}),
          }, { timeoutMs: 8000 });
        }
      } else {
        const sub = target.subType === 'invite' ? 'invite' : 'add';
        if (typeof bot.setGroupAddRequest === 'function') {
          await bot.setGroupAddRequest(target.flag, sub, Boolean(approve), cleanReason, { timeoutMs: 8000 });
        } else {
          await bot.call('set_group_add_request', {
            flag: target.flag,
            sub_type: sub,
            approve: Boolean(approve),
            ...(!approve && cleanReason ? { reason: cleanReason } : {}),
          }, { timeoutMs: 8000 });
        }
      }

      const finTs = Math.max(Date.now(), claimToken + 1);
      const nextStatus = approve ? 'approved' : 'rejected';
      const res = db.prepare(`
        UPDATE join_requests
        SET status = ?, decision_source = ?, operator_id = ?, reject_reason = ?, friend_remark = ?, error_msg = '', handled_at = ?, updated_at = ?
        WHERE id = ? AND status = 'processing' AND updated_at = ?
      `).run(
        nextStatus,
        String(decisionSource || 'console'),
        String(operatorId || ''),
        cleanReason,
        cleanRemark,
        finTs,
        finTs,
        target.id,
        claimToken,
      );
      const finalRow = formatRow(db.prepare('SELECT * FROM join_requests WHERE id = ?').get(target.id));
      if (res.changes === 0) {
        return {
          ok: false,
          conflict: true,
          statusCode: 409,
          error: '审批状态已被并发更新覆盖',
          item: finalRow,
        };
      }
      bus.emit('change', { type: 'handled', item: finalRow });
      appendActivity(`申请审批 [${finalRow.shortCode}] ${nextStatus === 'approved' ? '通过' : '拒绝'} (${finalRow.reqKind}, user=${finalRow.userId}, source=${decisionSource})`);
      return { ok: true, item: finalRow };
    } catch (err) {
      const errMsg = String(err?.message ?? err).slice(0, 240);
      const finTs = Math.max(Date.now(), claimToken + 1);
      db.prepare(`
        UPDATE join_requests
        SET status = 'failed', error_msg = ?, updated_at = ?
        WHERE id = ? AND status = 'processing' AND updated_at = ?
      `).run(errMsg, finTs, target.id, claimToken);
      const failedRow = formatRow(db.prepare('SELECT * FROM join_requests WHERE id = ?').get(target.id));
      bus.emit('change', { type: 'failed', item: failedRow });
      return { ok: false, statusCode: 502, error: errMsg, item: failedRow };
    }
  }

  function formatOwnerDmNotice(item, autoOutcome = null) {
    const kindLabel = item.reqKind === 'friend_add'
      ? '好友申请'
      : (item.reqKind === 'group_invite' ? '邀群申请' : '入群申请');
    const who = `${item.userName ? `${item.userName}(${item.userId})` : item.userId}${item.qqLevel != null ? ` · Lv.${item.qqLevel}` : ''}`;
    const lines = [`【${kindLabel} #${item.shortCode}】`];
    if (item.reqKind !== 'friend_add') {
      lines.push(`群聊：${item.groupName ? `${item.groupName}(${item.groupId})` : item.groupId}`);
    }
    lines.push(`申请人：${who}`);
    if (item.comment) {
      lines.push(`验证信息：${item.comment.replace(/\s+/g, ' ').slice(0, 140)}`);
    }
    if (autoOutcome?.handled) {
      lines.push(`自动结果：已${autoOutcome.item?.status === 'approved' ? '自动通过' : '自动拒绝'}（规则：${autoOutcome.matchedRule}）`);
    } else {
      lines.push(`快捷审批：回复「#准 ${item.shortCode}」秒过，或「#拒 ${item.shortCode} 理由」秒拒（单条待审可直接回 #准 / #拒）。`);
    }
    return lines.join('\n');
  }

  /**
   * OneBot `post_type === 'request'` 旁路摄取入口（0 大模型唤醒）。
   */
  async function handleOneBotRequestEvent(event) {
    if (!isEnabled()) return { handled: false, reason: 'disabled' };
    if (!event || event.post_type !== 'request') return { handled: false, reason: 'not_request' };

    const rType = String(event.request_type ?? '').trim().toLowerCase();
    const flag = String(event.flag ?? event.request_id ?? '').trim();
    const userId = String(event.user_id ?? '').trim();
    if (!flag || !userId) return { handled: false, reason: 'missing_flag_or_uid' };

    let reqKind = 'group_add';
    let subType = 'add';
    let groupId = '';
    if (rType === 'friend') {
      reqKind = 'friend_add';
      subType = 'friend';
    } else if (rType === 'group') {
      groupId = String(event.group_id ?? '').replace(/\D/g, '');
      if (!groupId || !isGroupAllowed(groupId)) {
        return { handled: false, reason: 'group_not_whitelisted' };
      }
      const rawSub = String(event.sub_type ?? 'add').toLowerCase();
      subType = rawSub.includes('invite') ? 'invite' : 'add';
      reqKind = subType === 'invite' ? 'group_invite' : 'group_add';
    } else {
      return { handled: false, reason: 'unsupported_request_type' };
    }

    const enriched = await enrichMetadataFromOneBot({
      reqKind,
      groupId,
      userId,
      groupName: event.group_name || '',
      userName: event.nickname || '',
      qqLevel: event.qq_level ?? event.level ?? null,
    });

    const { item, isNew } = upsertRequestRecord({
      flag,
      reqKind,
      subType,
      groupId,
      groupName: enriched.groupName,
      userId,
      userName: enriched.userName,
      invitorId: event.invitor_id != null ? String(event.invitor_id) : '',
      comment: event.comment || '',
      qqLevel: enriched.qqLevel,
      source: 'ws',
    });

    if (isNew) {
      bus.emit('change', { type: 'new', item });
    }

    const policy = getPolicy();
    let autoOutcome = null;
    if (item.status === 'pending') {
      const evalRes = evaluateJoinRequestPolicy({
        reqKind,
        groupId,
        comment: item.comment,
        qqLevel: item.qqLevel,
        policy,
      });
      if (evalRes.decision === 'approve' || evalRes.decision === 'reject') {
        const execRes = await executeDecision(item.shortCode, {
          approve: evalRes.decision === 'approve',
          reason: evalRes.reason,
          decisionSource: 'auto_rule',
          operatorId: evalRes.matchedRule,
        });
        if (execRes.ok) {
          autoOutcome = { handled: true, matchedRule: evalRes.matchedRule, item: execRes.item };
        }
      }
    }

    const ownerQQ = String(getCfg()?.ownerQQ ?? '').trim();
    if (policy.notifyOwnerDm && ownerQQ && (isNew || autoOutcome?.handled)) {
      const latestItem = autoOutcome?.item || item;
      const dmKey = `qq:private:${ownerQQ}`;
      void sendToQQ(dmKey, formatOwnerDmNotice(latestItem, autoOutcome), { ai: false }).catch(() => {});
    }

    return { handled: true, isNew, item: autoOutcome?.item || item, autoOutcome };
  }

  /**
   * 群成员增加外部收敛：其他管理员在手机 QQ 客户端直接同意入群后，自动将对应 pending 单标记为 approved(external)。
   */
  function markExternalGroupIncrease(groupId, userId, operatorId = '') {
    if (!isEnabled()) return 0;
    const cleanGid = String(groupId ?? '').replace(/\D/g, '');
    const cleanUid = String(userId ?? '').trim();
    if (!cleanGid || !cleanUid) return 0;
    const now = Date.now();
    const res = db.prepare(`
      UPDATE join_requests
      SET status = 'approved', decision_source = 'external', operator_id = ?, handled_at = ?, updated_at = ?
      WHERE req_kind = 'group_add' AND group_id = ? AND user_id = ? AND status IN ('pending', 'failed')
    `).run(String(operatorId ?? ''), now, now, cleanGid, cleanUid);
    if (res.changes > 0) {
      bus.emit('change', { type: 'external', groupId: cleanGid, userId: cleanUid, count: res.changes });
    }
    return Number(res.changes) || 0;
  }

  /**
   * OneBot WS 连接/重连成功（或控制台点「同步系统消息」）时对账离线未处理入群/邀群请求。
   */
  async function syncFromOneBot() {
    if (!isEnabled()) return { ok: false, error: '入群与好友审批物理总开关未开启', added: 0 };
    const bot = getBot?.();
    if (!bot) return { ok: false, error: 'OneBot 尚未连接', added: 0 };

    const sys = typeof bot.getGroupSystemMsg === 'function'
      ? await bot.getGroupSystemMsg({ timeoutMs: 8000 })
      : await bot.call('get_group_system_msg', {}, { timeoutMs: 8000 });

    const joinList = Array.isArray(sys?.join_requests) ? sys.join_requests : [];
    const inviteList = Array.isArray(sys?.invited_requests)
      ? sys.invited_requests
      : (Array.isArray(sys?.InvitedRequest) ? sys.InvitedRequest : []);

    let added = 0;
    const processRaw = async (entry, isInvite) => {
      if (!entry || entry.checked === true) return;
      const flag = String(entry.request_id ?? entry.flag ?? '').trim();
      const gid = String(entry.group_id ?? '').replace(/\D/g, '');
      const uid = String((isInvite ? (entry.invitor_uin ?? entry.user_id) : (entry.requester_uin ?? entry.user_id)) ?? '').trim();
      if (!flag || !gid || !uid || !isGroupAllowed(gid)) return;
      const uName = String(entry.requester_nick ?? entry.invitor_nick ?? entry.nickname ?? '').trim();
      const gName = String(entry.group_name ?? '').trim();
      const comment = String(entry.message ?? entry.comment ?? '').trim();
      const { isNew } = upsertRequestRecord({
        flag,
        reqKind: isInvite ? 'group_invite' : 'group_add',
        subType: isInvite ? 'invite' : 'add',
        groupId: gid,
        groupName: gName,
        userId: uid,
        userName: uName,
        invitorId: isInvite ? uid : String(entry.invitor_uin ?? ''),
        comment,
        source: 'sync',
      });
      if (isNew) added += 1;
    };

    for (const r of joinList) await processRaw(r, false);
    for (const r of inviteList) await processRaw(r, true);
    const pulled = joinList.length + inviteList.length;
    if (added > 0) bus.emit('change', { type: 'synced', pulled, added });
    return { ok: true, pulled, added };
  }

  function listRequests({ status = '', reqKind = '', groupId = '', query = '', limit = 50, offset = 0 } = {}) {
    const where = [];
    const args = [];
    if (status && status !== 'all') {
      where.push('status = ?');
      args.push(String(status));
    }
    if (reqKind && reqKind !== 'all') {
      where.push('req_kind = ?');
      args.push(String(reqKind));
    }
    if (groupId) {
      where.push('group_id = ?');
      args.push(String(groupId).replace(/\D/g, ''));
    }
    const q = String(query ?? '').trim();
    if (q) {
      const like = `%${q}%`;
      where.push('(short_code LIKE ? OR user_id LIKE ? OR user_name LIKE ? OR group_id LIKE ? OR group_name LIKE ? OR comment LIKE ?)');
      args.push(like, like, like, like, like, like);
    }
    const lim = Math.min(200, Math.max(1, Number(limit) || 50));
    const off = Math.max(0, Number(offset) || 0);
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const rows = db.prepare(`SELECT * FROM join_requests ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...args, lim, off);
    const countsRaw = db.prepare(`SELECT status, COUNT(*) AS cnt FROM join_requests GROUP BY status`).all();
    const counts = { pending: 0, processing: 0, approved: 0, rejected: 0, failed: 0, total: 0 };
    for (const c of countsRaw) {
      const n = Number(c.cnt) || 0;
      if (Object.prototype.hasOwnProperty.call(counts, c.status)) counts[c.status] = n;
      counts.total += n;
    }
    return {
      items: rows.map(formatRow),
      counts,
    };
  }

  async function batchDecide({ ids = [], approve = true, reason = '', operatorId = 'console' } = {}) {
    const targets = Array.isArray(ids) ? ids.slice(0, 50) : [];
    const results = [];
    for (const tid of targets) {
      const r = await executeDecision(tid, {
        approve,
        reason,
        decisionSource: 'console_batch',
        operatorId,
      });
      results.push({ target: tid, ok: r.ok, statusCode: r.statusCode || 200, error: r.error || '' });
    }
    return {
      ok: true,
      total: results.length,
      succeeded: results.filter((x) => x.ok).length,
      results,
    };
  }

  function clearHandledRequests({ beforeDays = 0 } = {}) {
    const days = Number(beforeDays) > 0 ? Number(beforeDays) : 0;
    if (days > 0) {
      const cutoff = Date.now() - days * 86_400_000;
      const res = db.prepare(`DELETE FROM join_requests WHERE status NOT IN ('pending', 'processing') AND updated_at < ?`).run(cutoff);
      return Number(res.changes) || 0;
    }
    const res = db.prepare(`DELETE FROM join_requests WHERE status NOT IN ('pending', 'processing')`).run();
    return Number(res.changes) || 0;
  }

  /**
   * 主动群管动作统一执行器（供主人 0-Token 指令与按需暴露的 qq_group_admin MCP 工具共用）。
   * 强制执行 `botPermissions.evaluate` 三维权限矩阵校验与防踢/禁言主人及机器人自身保护。
   */
  async function executeGroupAdminAction({
    groupId,
    targetUserId,
    action, // 'mute' | 'unmute' | 'kick' | 'set_card'
    durationSec = 600,
    rejectAddRequest = false,
    card = '',
    actorRole = 'owner',
    sessionKey = '',
  } = {}) {
    const cleanGid = String(groupId ?? '').replace(/\D/g, '');
    const cleanUid = String(targetUserId ?? '').replace(/\D/g, '');
    if (!cleanGid || !cleanUid) {
      return { ok: false, statusCode: 400, error: '缺少有效的群号 groupId 或目标成员 QQ 号' };
    }
    if (!isGroupAllowed(cleanGid)) {
      return { ok: false, statusCode: 403, error: `群聊 ${cleanGid} 不在当前白名单允许范围内` };
    }

    const ownerQQ = String(getCfg()?.ownerQQ ?? '').trim();
    const selfUid = String(getSelfUserId?.() ?? '').trim();
    const isTargetOwner = cleanUid === ownerQQ || Boolean(typeof isOwnerUser === 'function' && isOwnerUser(cleanUid, 'qq'));
    if ((action === 'mute' || action === 'kick') && (isTargetOwner || (selfUid && cleanUid === selfUid))) {
      return { ok: false, statusCode: 403, error: '安全护栏：严禁对主人账号或机器人自身执行禁言/踢出操作' };
    }

    const permKeyMap = {
      mute: 'muteMember',
      unmute: 'muteMember',
      kick: 'kickMember',
      set_card: 'setGroupCard',
    };
    const permAction = permKeyMap[action];
    if (!permAction) {
      return { ok: false, statusCode: 400, error: `未知的群管动作: ${action}` };
    }

    if (botPermissions && typeof botPermissions.evaluate === 'function') {
      const check = botPermissions.evaluate({
        action: permAction,
        actorRole,
        groupId: cleanGid,
        sessionKey: sessionKey || `qq:group:${cleanGid}`,
      });
      if (!check.allowed) {
        return {
          ok: false,
          statusCode: 403,
          permissionBlocked: true,
          error: `${check.reason}（可在控制台「访问与安全 → 22 项细粒度动作权限表」中为 ${actorRole === 'owner' ? '管理员' : '对应角色'} 或单群开启）`,
        };
      }
    }

    const bot = getBot?.();
    if (!bot) {
      return { ok: false, statusCode: 503, error: 'OneBot 尚未连接' };
    }

    try {
      if (action === 'mute') {
        let rawSec = 600;
        if (typeof durationSec === 'number' && Number.isFinite(durationSec)) {
          rawSec = durationSec > 0 ? durationSec : 600;
        } else if (typeof durationSec === 'string') {
          const trimmed = durationSec.trim();
          if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
            const n = Number(trimmed);
            rawSec = n > 0 ? n : 600;
          } else if (trimmed) {
            const parsedSec = parseDurationToSeconds(trimmed, 600);
            rawSec = parsedSec && parsedSec > 0 ? parsedSec : 600;
          }
        }
        const dur = Math.max(60, Math.min(30 * 86400, Math.round(rawSec)));
        if (typeof bot.setGroupBan === 'function') await bot.setGroupBan(cleanGid, cleanUid, dur, { timeoutMs: 8000 });
        else await bot.call('set_group_ban', { group_id: Number(cleanGid), user_id: Number(cleanUid), duration: dur }, { timeoutMs: 8000 });
        appendActivity(`群管动作: 群 ${cleanGid} 禁言 ${cleanUid} (${dur}s, role=${actorRole})`);
        return { ok: true, action: 'mute', groupId: cleanGid, targetUserId: cleanUid, durationSec: dur };
      }
      if (action === 'unmute') {
        if (typeof bot.setGroupBan === 'function') await bot.setGroupBan(cleanGid, cleanUid, 0, { timeoutMs: 8000 });
        else await bot.call('set_group_ban', { group_id: Number(cleanGid), user_id: Number(cleanUid), duration: 0 }, { timeoutMs: 8000 });
        appendActivity(`群管动作: 群 ${cleanGid} 解禁 ${cleanUid} (role=${actorRole})`);
        return { ok: true, action: 'unmute', groupId: cleanGid, targetUserId: cleanUid };
      }
      if (action === 'kick') {
        if (typeof bot.setGroupKick === 'function') await bot.setGroupKick(cleanGid, cleanUid, Boolean(rejectAddRequest), { timeoutMs: 8000 });
        else await bot.call('set_group_kick', { group_id: Number(cleanGid), user_id: Number(cleanUid), reject_add_request: Boolean(rejectAddRequest) }, { timeoutMs: 8000 });
        appendActivity(`群管动作: 群 ${cleanGid} 踢出 ${cleanUid} (rejectAgain=${Boolean(rejectAddRequest)}, role=${actorRole})`);
        return { ok: true, action: 'kick', groupId: cleanGid, targetUserId: cleanUid, rejectAddRequest: Boolean(rejectAddRequest) };
      }
      if (action === 'set_card') {
        const cleanCard = String(card ?? '').trim().slice(0, 60);
        if (typeof bot.setGroupCard === 'function') await bot.setGroupCard(cleanGid, cleanUid, cleanCard, { timeoutMs: 8000 });
        else await bot.call('set_group_card', { group_id: Number(cleanGid), user_id: Number(cleanUid), card: cleanCard }, { timeoutMs: 8000 });
        appendActivity(`群管动作: 群 ${cleanGid} 修改 ${cleanUid} 群名片为 "${cleanCard}" (role=${actorRole})`);
        return { ok: true, action: 'set_card', groupId: cleanGid, targetUserId: cleanUid, card: cleanCard };
      }
      return { ok: false, statusCode: 400, error: '不支持的动作' };
    } catch (err) {
      return { ok: false, statusCode: 502, error: `OneBot 执行群管动作失败：${err?.message ?? err}` };
    }
  }

  /**
   * 进程内主人 0-Token 极速拦截（`#准` / `#拒` / `#待审` + `#禁言` / `#解禁` / `#踢` / `#改名片`）。
   */
  async function tryHandleIncomingOwnerCommand({
    key,
    kind,
    id,
    incomingChannel = 'qq',
    userId,
    plainContent,
    rawSegments = [],
    isOwner = false,
  } = {}) {
    if (incomingChannel !== 'qq' || !isOwner) return { handled: false };
    const parsed = parseOwnerModerationCommand(plainContent, rawSegments);
    if (!parsed) return { handled: false };

    if (parsed.category === 'requests') {
      if (!isEnabled()) {
        await sendToQQ(key, '⚠️ 入群与好友审批当前处于物理关闭状态，请先在控制台「访问与安全 → 入群与好友审批」中开启总开关。', { ai: false });
        return { handled: true };
      }
      const groupScope = kind === 'group' ? String(id) : '';
      if (parsed.action === 'list') {
        const { items, counts } = listRequests({ status: 'pending', groupId: groupScope, limit: 10 });
        if (items.length === 0) {
          await sendToQQ(key, '✅ 当前没有待处理的入群或好友验证申请。', { ai: false });
          return { handled: true };
        }
        const lines = [`📋 当前待审申请（共 ${counts.pending} 条）：`];
        for (const it of items) {
          const tag = it.reqKind === 'friend_add' ? '好友' : (it.reqKind === 'group_invite' ? '邀群' : `群${it.groupId}`);
          const msg = it.comment ? ` · 验证:${it.comment.replace(/\s+/g, ' ').slice(0, 36)}` : '';
          lines.push(`- #${it.shortCode} [${tag}] ${it.userName || it.userId}(${it.userId})${msg}`);
        }
        lines.push('回复「#准 J编号」通过，或「#拒 J编号 理由」拒绝。');
        await sendToQQ(key, lines.join('\n'), { ai: false });
        return { handled: true };
      }

      const approve = parsed.action === 'approve';
      const execRes = await executeDecision(parsed.target, {
        approve,
        reason: parsed.reason || '',
        remark: parsed.remark || '',
        decisionSource: 'owner_cmd',
        operatorId: String(userId || 'owner'),
        groupIdScope: groupScope,
      });
      if (!execRes.ok) {
        await sendToQQ(key, `⚠️ 审批未完成：${execRes.error}`, { ai: false });
        return { handled: true };
      }
      const it = execRes.item;
      await sendToQQ(
        key,
        approve
          ? `✅ 已通过 [#${it.shortCode}] ${it.userName || it.userId}(${it.userId}) 的${it.reqKind === 'friend_add' ? '好友' : '入群'}申请${it.friendRemark ? `（备注：${it.friendRemark}）` : ''}。`
          : `🛑 已拒绝 [#${it.shortCode}] ${it.userName || it.userId}(${it.userId}) 的申请${it.rejectReason ? `（理由：${it.rejectReason}）` : ''}。`,
        { ai: false },
      );
      return { handled: true };
    }

    if (parsed.category === 'group_admin') {
      if (kind !== 'group') {
        await sendToQQ(key, '用法提示：请在目标群聊内使用 #禁言 / #解禁 / #踢 / #改名片 指令（支持直接 @目标成员）。', { ai: false });
        return { handled: true };
      }
      if (!parsed.targetQq) {
        await sendToQQ(key, `用法：#${parsed.action === 'mute' ? '禁言 @成员 10m' : (parsed.action === 'unmute' ? '解禁 @成员' : (parsed.action === 'kick' ? '踢 @成员 [拉黑]' : '改名片 @成员 新名片'))}`, { ai: false });
        return { handled: true };
      }
      let durationSec = 600;
      if (parsed.action === 'mute' && parsed.durationRaw) {
        const d = parseDurationToSeconds(parsed.durationRaw, 600);
        if (d == null) {
          await sendToQQ(key, '时长格式无效，示例：10m、2h、1d、300s', { ai: false });
          return { handled: true };
        }
        durationSec = d;
      }
      const modRes = await executeGroupAdminAction({
        groupId: id,
        targetUserId: parsed.targetQq,
        action: parsed.action,
        durationSec,
        rejectAddRequest: parsed.rejectAgain,
        card: parsed.card,
        actorRole: 'owner',
        sessionKey: key,
      });
      if (!modRes.ok) {
        await sendToQQ(key, `⚠️ ${modRes.error}`, { ai: false });
        return { handled: true };
      }
      const replyMap = {
        mute: `🔇 已将 ${parsed.targetQq} 禁言 ${Math.round(modRes.durationSec / 60) || 1} 分钟。`,
        unmute: `🔊 已解除 ${parsed.targetQq} 的禁言。`,
        kick: `👢 已将 ${parsed.targetQq} 移出本群${modRes.rejectAddRequest ? '（并拒绝再次申请）' : ''}。`,
        set_card: `🏷️ 已将 ${parsed.targetQq} 的群名片更新为「${modRes.card || '（已清空）'}」。`,
      };
      await sendToQQ(key, replyMap[parsed.action] || '✅ 操作成功', { ai: false });
      return { handled: true };
    }

    return { handled: false };
  }

  function close() {
    if (ownDb) {
      try { ownDb.close(); } catch {}
    }
  }

  return {
    isEnabled,
    getPolicy,
    upsertRequestRecord,
    handleOneBotRequestEvent,
    executeDecision,
    batchDecide,
    markExternalGroupIncrease,
    syncFromOneBot,
    listRequests,
    clearHandledRequests,
    executeGroupAdminAction,
    tryHandleIncomingOwnerCommand,
    onChange: (fn) => { bus.on('change', fn); return () => bus.off('change', fn); },
    close,
  };
}
