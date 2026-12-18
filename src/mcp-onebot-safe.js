import { registerBiliAndDouyinMcpTools, registerOneBotReadAndHistoryTools } from './onebot-mcp/read-and-history-tools.js';
// 安全版 QQ OneBot MCP server（stdio）。由 Antigravity CLI 隔离沙箱加载。
//
// 安全设计：
// - 只暴露聊天所需的**安全动作子集**（查状态/查群/查消息/发消息），
//   不暴露任何管理类动作（禁言、踢人、改群设置、文件上传下载等）。
// - 发送类工具强制校验白名单：目标群/私聊必须命中 config.json 的
//   allow.groups / allow.private，否则拒绝 —— agent 只能往被允许的地方发消息。
// - 所有调用走 OneBot HTTP API（httpUrl + accessToken）。
import { registerExtendedMediaTools, registerScheduleNcmAndAdminTools } from './onebot-mcp/extended-agent-tools.js';
import { createMcpRuntimeHttp, errorText } from './onebot-mcp/runtime-config-and-http.js';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
// 出站文本的敏感信息拦截**统一由桥接负责**（bridge.js 的 auditAndSend / 各发送端点的
// SENSITIVE_RE 校验）：所有 QQ 发送都经由桥接 HTTP API，因此 MCP 侧不再重复实现一遍。
// 这里 import 只用于「出站审计口径一致」的说明，不在 MCP 内做拦截——
// 在 MCP 里拦会连「安全拒绝理由」都拿不到，反而让模型无法把话说清楚。
import { SENSITIVE_RE } from './sensitive.js';
import { serializeModelData } from './qq-model-view.js';
import { resolveDataDir } from './runtime-paths.js';

const ROOT = resolveDataDir();

// ── 会话绑定（SELF_KEY）──────────────────────────────────────────────────────
//
// 桥接为每个 QQ 会话派生一个 MCP 进程，spawn 时注入 `QQ_BRIDGE_SELF_KEY=<该会话 key>`。
// 这个值**不由模型决定**（模型既看不到也改不了），因此可以当作可信身份。
//
// 为什么必须有这道门：MCP 协议里没有「这次调用来自哪个会话」的字段，所有带 `key`
// 参数的工具本来只能按**模型给的 key** 去解析会话令牌 —— 模型（或被注入的群友文本）
// 只要把 key 换成别的群号，就能读到那个群的会话状态。有了 SELF_KEY，凡带 key 的调用
// 都先与它比对，不一致一律拒绝。
//
// 未注入 SELF_KEY 时（例如手动直跑本文件调试）**保持既有行为**，不因为缺少这个
// 环境变量而把整个 MCP 变成不可用 —— 那样会让部署升级变成一次硬故障。
const RAW_SELF_KEY_ENV = String(process.env.QQ_BRIDGE_SELF_KEY ?? '').trim();
const BOUND_AGENT_TOKEN_ENV = String(process.env.QQ_BRIDGE_AGENT_TOKEN ?? '').trim();
const RAW_MCP_PROFILE_ENV = String(process.env.QQ_MCP_PROFILE ?? '').trim().toLowerCase();
const RAW_MCP_CATEGORIES_ENV = String(process.env.QQ_MCP_ALLOWED_CATEGORIES ?? '').trim();
const RAW_MCP_HOST_ENV = String(process.env.QQ_MCP_HOST ?? '').trim().toLowerCase();
const SELF_KEY = canonicalKey(RAW_SELF_KEY_ENV) || '';
/** 所有「非当前会话」的拒绝共用同一句文案：不可区分，避免群号枚举 oracle。 */
const SELF_KEY_DENIAL = '该会话不可用';

/** 归一化会话 key（支持 qq:group / qq:private / bare group|private 与 wechat:group|private）。 */
function canonicalKey(value) {
  const s = String(value ?? '').trim();
  const qqMatch = /^(?:qq:)?(group|private):(\d{1,20})$/i.exec(s);
  if (qqMatch) {
    const id = Number(qqMatch[2]);
    if (!Number.isSafeInteger(id) || id <= 0) return '';
    return `${qqMatch[1].toLowerCase()}:${id}`;
  }
  const wxMatch = /^wechat:(group|private):(\d{1,20})$/i.exec(s);
  if (wxMatch) {
    const id = Number(wxMatch[2]);
    if (!Number.isSafeInteger(id) || id <= 0) return '';
    return `wechat:${wxMatch[1].toLowerCase()}:${id}`;
  }
  return '';
}

/**
 * 规范化发往桥接的会话 key，但完整保留 `qq:` / `wechat:` 平台前缀
 * （避免剥离 `qq:` 后导致桥接按 key 查不到带前缀会话或校验 agentToken 失败）。
 */
function preservePlatformKey(value) {
  const s = String(value ?? '').trim();
  const explicit = /^(qq|wechat):(group|private):(\d{1,20})$/i.exec(s);
  if (explicit) {
    const id = Number(explicit[3]);
    if (!Number.isSafeInteger(id) || id <= 0) return '';
    return `${explicit[1].toLowerCase()}:${explicit[2].toLowerCase()}:${id}`;
  }
  const bare = /^(group|private):(\d{1,20})$/i.exec(s);
  if (bare) {
    const id = Number(bare[2]);
    if (!Number.isSafeInteger(id) || id <= 0) return '';
    return `${bare[1].toLowerCase()}:${id}`;
  }
  const mBili = /^bili-dm:(\d{1,20})$/i.exec(s);
  if (mBili) return `bili-dm:${mBili[1]}`;
  return '';
}

const SELF_KEY_PRESERVED = preservePlatformKey(RAW_SELF_KEY_ENV) || '';

/**
 * 将合法会话 key 对齐到当前已绑定的 SELF_KEY 形态（例如在 qq:private:<id> 会话里
 * 模型若传了裸 private:<id>，自动补齐为 qq:private:<id> 再发往桥接，防止 403）。
 */
function resolveBoundKey(value) {
  const preserved = preservePlatformKey(value);
  if (!preserved) return '';
  if (SELF_KEY_PRESERVED && SELF_KEY && canonicalKey(preserved) === SELF_KEY) {
    return SELF_KEY_PRESERVED;
  }
  return preserved;
}

/**
 * 校验一次带 key 的调用是否指向当前会话。
 * 若显式注入了非 QQ 会话身份（如 B站唤醒会话 bili-dm:*），fail-closed 拦截所有 QQ 会话工具以防串台。
 * @returns {string} 拒绝理由；空串表示放行。
 */
function selfKeyGuard(key) {
  if (!RAW_SELF_KEY_ENV) return '';
  if (!SELF_KEY) return SELF_KEY_DENIAL;
  const canonical = canonicalKey(key);
  if (!canonical || canonical !== SELF_KEY) return SELF_KEY_DENIAL;
  return '';
}

function canonicalSharedMemoryKey(value) {
  const s = String(value ?? '').trim();
  const qq = canonicalKey(s);
  if (qq) return qq;
  const mBili = /^bili-dm:(\d{1,20})$/.exec(s);
  if (mBili) return `bili-dm:${mBili[1]}`;
  return '';
}

function sharedMemoryKeyGuard(key) {
  const target = canonicalSharedMemoryKey(key);
  if (!target) return SELF_KEY_DENIAL;
  if (!RAW_SELF_KEY_ENV) return '';
  const bound = canonicalSharedMemoryKey(RAW_SELF_KEY_ENV);
  if (!bound || bound !== target) return SELF_KEY_DENIAL;
  return '';
}

const mcpRuntimeHttp = createMcpRuntimeHttp({
  rootDir: ROOT,
  rawSelfKeyEnv: RAW_SELF_KEY_ENV,
  boundAgentTokenEnv: BOUND_AGENT_TOKEN_ENV,
});
const {
  getConfig,
  resolveOwnerWechatUidForMcp,
  getAccess,
  getOneBotConfig,
  agentApiBase,
  readConsoleToken,
  readDesktopOwnerToken,
  desktopOwnerHeaders,
  agentHeaders,
  agentApi,
  agentApiLongPoll,
  onebot,
} = mcpRuntimeHttp;
const cfg = getConfig();

// 与 bridge.allowed 保持一致：allow 列表为空时按 allowAllWhenEmpty 放行
function isAllowed(allowList, denyList, id, allowAllWhenEmpty) {
  const s = String(id);
  if (denyList.includes(s)) return false;
  if (allowList.length > 0) return allowList.includes(s);
  return allowAllWhenEmpty;
}

function unquoteJsonString(value) {
  if (typeof value !== 'string') return value;
  const t = value.trim();
  if (t.startsWith('"')) {
    try {
      const parsed = JSON.parse(t);
      if (typeof parsed === 'string') return parsed;
    } catch {}
  }
  return value;
}

async function authorizeRead(key) {
  // 会话令牌必须显式携带：桥接已把空令牌的请求一律拒绝（避免把该端点变成免鉴权入口）。
  // 旧只读工具没有令牌，因此它们改由 legacyReadToolAllowed() 做模式判定，不再调用本函数。
  throw new Error('旧只读工具没有会话令牌；请使用带会话令牌的 v2 读工具');
}

// 旧只读工具（qq_status 之外的 qq_list_groups / qq_get_group_members / qq_get_group_history）
// 没有会话令牌，因此**只能在封闭 agent（管理员私聊）里使用**。
//
// 这里用「确认是 closed-agent 才放行」的白名单写法，而不是「看到 reserved2 就拒绝」的黑名单写法：
// 桥接的 /api/status 在「带 agent 令牌」时返回的是最小状态对象（不含 mode 字段），
// 用 `status?.mode === 'reserved2'` 判断会得到 undefined ⇒ 黑名单判定为假 ⇒ 旧工具被放行，
// 等于在二代仿真模式下把白名单群名、群成员名单注入模型上下文。
async function legacyReadToolAllowed() {
  const status = await agentApi('/api/status');
  return String(status?.mode ?? '') === 'closed-agent';
}

const server = new McpServer({ name: 'onebot-safe', version: '4.1.11' });

// ── 工具开关必须在**注册期**生效，而不是只在校验期 ──────────────────────────
//
// 为什么：每个工具的描述 + 参数 schema 都会随 system prompt 在**每一次**请求里重发
// （实测 41 个工具约 8.8k token）。只在校验时 403 的话，被关掉的工具依然占着上下文、
// 依然会让模型看见并调用它（然后拿到一个错误），等于「关了个寂寞」。
//
// 这里用一个注册过滤器统一处理：开关关闭 ⇒ 该工具根本不注册 ⇒ 既省 token 又不给模型误调的机会。
// DSH 在启动时读取工具清单，所以关掉/打开后需要重启 DSH 才会刷新（控制台面板已注明）。
//
// 只列**各模式共用的工具不在其中**：qq_send_group_message / qq_send_private_message / qq_reply
// 同时服务 chat / reserved / closed-agent 模式，用 v2 的开关去决定它们是否注册会误伤其它模式，
// 所以这三个仍然只在调用时由桥接校验。
const TOOL_CONFIG_FLAGS = {
  qq_get_prompt: 'getPrompt',
  qq_get_unread_messages: 'getUnread',
  qq_get_recent_messages: 'getRecent',
  qq_social_state: 'socialState',
  qq_mark_read: 'markRead',
  qq_set_wake_config: 'setWakeConfig',
  qq_send_burst: 'sendBurst',
  qq_send_message: 'sendMessage',
  qq_wait_for_messages: 'waitMessages',
  qq_report_feedback: 'feedback',
  qq_get_my_recent_messages: 'getMyRecent',
  qq_get_message_detail: 'getMessageDetail',
  qq_get_active_members: 'getActiveMembers',
  qq_get_group_members: 'getGroupMembers',
  qq_memory_append: 'memory',
  qq_memory_query: 'memory',
  qq_memory_remove: 'memory',
  qq_memory_clear: 'memory',
  qq_slang_query: 'slangQuery',
  qq_slang_submit: 'slangSubmit',
  qq_send_voice: 'sendVoice',
  qq_list_voices: 'sendVoice',
  qq_speak: 'sendVoice',
  // 下面这些曾经漏登记。漏一个不是"多注册一个工具"那么轻：桥接那边按 `v2ToolEnabled(flag)`
  // 在**调用期**一律 403，而这里不登记就等于"控制台显示已关闭、模型每次请求仍收到它的完整
  // 描述与参数 schema，然后调用它、再拿到 403"——既白烧 token（本文件开头 176 行起就是为省这份
  // token 才改注册期过滤的），又诱导模型误调。`qq_set_sticker_remark` 默认就是 `false`
  // （见 bridge.js 的 socialV2.tools 默认表），所以此前它一直是"默认关闭却仍然可见"。
  qq_send_poke: 'sendPoke',
  qq_react_emoji: 'reactEmoji',
  qq_recall_message: 'recallMessage',
  qq_get_message_images: 'getImages',
  qq_get_forward_msg: 'getForwardMsg',
  qq_list_stickers: 'listStickers',
  qq_get_sticker_image: 'getStickerImage',
  qq_send_sticker: 'sendSticker',
  qq_collect_sticker: 'collectSticker',
  qq_get_self_image: 'getSelfImage',
  qq_send_self_image: 'sendSelfImage',
  qq_send_generated_image: 'sendGeneratedImage',
  qq_send_web_image: 'sendWebImage',
  qq_sticker_note: 'stickerNote',
  qq_set_sticker_remark: 'setStickerRemark',
  qq_roll_dice: 'trpgDice',
  qq_trpg_sheet: 'trpgDice',
  qq_reminder_add: 'reminders',
  qq_reminder_list: 'reminders',
  qq_reminder_remove: 'reminders',
  music_listen: 'music',
  music_search: 'music',
  qq_share_music: 'music',
  qq_compose_music: 'composeMusic',
  bili_read_video: 'biliReadVideo',
  bili_search_videos: 'biliSearchVideos',
  wechat_pat: 'sendPoke',
  wechat_send_file: 'sendGeneratedImage',
};
const disabledTools = [];
// 别名必须同时出现在 schema 与规范化入口中，否则 Zod 会先把它丢弃。
// 只兼容已有的等价参数，不把消息里的空格解释成分条。
const TOOL_ARGUMENT_ALIASES = {
  qq_send_message: {
    key: ['target'],
    messages: ['message', 'text', 'content'],
    throughSeq: ['readThroughSeq'],
    replyToMessageId: ['replyTo'],
  },
  qq_get_message_detail: { key: ['target'], messageId: ['id', 'msgId', 'seq'] },
  qq_get_forward_msg: { key: ['target'], id: ['forwardId', 'messageId', 'msgId'] },
  qq_get_message_images: { key: ['target'], messageId: ['id', 'msgId', 'seq'], imageIndex: ['index'] },
  wechat_pat: { key: ['target'], targetUserId: ['targetName', 'userId', 'uid', 'to'], throughSeq: ['readThroughSeq', 'seq'] },
  wechat_send_file: { key: ['target'], filePath: ['path', 'file'], throughSeq: ['readThroughSeq', 'seq'] },
  qq_get_message_video: { key: ['target'], messageId: ['id', 'msgId', 'seq'] },
  qq_get_message_audio: { key: ['target'], messageId: ['id', 'msgId', 'seq'] },
  qq_react_emoji: { key: ['target'], messageId: ['id', 'msgId', 'seq'] },
  qq_recall_message: { key: ['target'], messageId: ['id', 'msgId', 'seq'] },
  qq_send_poke: { key: ['target'], targetUserId: ['userId', 'qq', 'uid', 'to'], throughSeq: ['readThroughSeq', 'seq'] },
  qq_send_sticker: { key: ['target'], stickerId: ['id', 'emojiId'], replyToMessageId: ['replyTo'] },
  qq_mark_read: { key: ['target'], throughSeq: ['readThroughSeq', 'seq'] },
  qq_compose_music: { key: ['target'], replyText: ['comment', 'message', 'text'], throughSeq: ['readThroughSeq', 'seq'] },
};

function foldArgumentAliases(args, aliases, required = new Set()) {
  const next = { ...args };
  for (const [canonical, alternatives] of Object.entries(aliases)) {
    const supplied = [canonical, ...alternatives].filter((field) => args[field] !== undefined);
    if (!supplied.length) {
      if (required.has(canonical)) throw new Error(`缺少参数 ${canonical}（也可使用 ${alternatives.join('/')}）`);
      continue;
    }
    const comparable = (value) => canonical === 'key' ? (canonicalKey(value) || String(value)) : JSON.stringify(value);
    if (supplied.some((field) => comparable(args[field]) !== comparable(args[supplied[0]]))) {
      throw new Error(`参数 ${canonical} 与其别名 ${alternatives.join('/')} 冲突，请只传一种写法`);
    }
    next[canonical] = canonical === 'key' ? (resolveBoundKey(args[supplied[0]]) || args[supplied[0]]) : args[supplied[0]];
    for (const field of alternatives) delete next[field];
  }
  return next;
}

function normalizeWakeArguments(config) {
  const next = { ...config };
  if (next.mode !== undefined) {
    const mode = String(next.mode).trim().toLowerCase();
    if (['diving', 'silent', 'quiet', 'sleep', 'normal', '潜水', '安静', '正常'].includes(mode)) next.mode = 'diving';
    else if (['active', 'chat', 'talking', '活跃'].includes(mode)) next.mode = 'active';
    else throw new Error('mode 无效：请使用 diving（潜水/安静）或 active（活跃）');
  }
  if (next.triggers) {
    const triggers = { ...next.triggers };
    for (const field of ['keywords', 'keyword']) {
      if (triggers[field] === undefined) continue;
      if (typeof triggers[field] === 'boolean') {
        throw new Error('keyword/keywords 需要关键词字符串或数组；不能用布尔值开启，保留原关键词时请省略该字段');
      }
      triggers[field] = (Array.isArray(triggers[field]) ? triggers[field] : triggers[field].split(/[,，、\s]+/))
        .map((value) => String(value).trim()).filter(Boolean);
    }
    next.triggers = foldArgumentAliases(triggers, {
      atMention: ['at'], nameMention: ['name'], keywords: ['keyword'], probability: ['prob']
    });
  }
  return next;
}

const SHARED_MEMORY_KEY_TOOLS = new Set(['qq_shared_memory_list', 'qq_shared_memory_add']);
const RAW_OWNER_QQ_FOR_MCP = cfg.ownerQQ != null && String(cfg.ownerQQ).trim() !== '' ? String(cfg.ownerQQ).trim() : '';
const RAW_OWNER_WX_FOR_MCP = resolveOwnerWechatUidForMcp(cfg);
const RAW_OWNER_BILI_MID = cfg.bilibili?.ownerMid != null && String(cfg.bilibili.ownerMid).trim() !== '' ? String(cfg.bilibili.ownerMid).trim() : '';
function isOwnerChatSelfKeyForMcp() {
  if (RAW_OWNER_QQ_FOR_MCP && SELF_KEY === `private:${RAW_OWNER_QQ_FOR_MCP}`) return true;
  const wxUid = RAW_OWNER_WX_FOR_MCP || resolveOwnerWechatUidForMcp(getConfig());
  return Boolean(wxUid && SELF_KEY === `wechat:private:${wxUid}`);
}
const PRIVATE_BILI_DOUYIN_TOOL_NAMES = new Set([
  'bili_get_inbox',
  'bili_get_dm_messages',
  'bili_send_dm',
  'bili_reply_comment',
  'ncm_room_join',
  'ncm_queue_control',
]);
function isPrivateBiliDouyinTool(name) {
  return PRIVATE_BILI_DOUYIN_TOOL_NAMES.has(name) || String(name || '').startsWith('douyin_');
}

function isPrivateBiliDouyinToolAllowedForSelfEnv(name) {
  if (!isPrivateBiliDouyinTool(name)) return true;
  if (!RAW_SELF_KEY_ENV) return true;
  const isOwnerChat = isOwnerChatSelfKeyForMcp();
  const isOwnerBili = Boolean(RAW_OWNER_BILI_MID) && RAW_SELF_KEY_ENV === `bili-dm:${RAW_OWNER_BILI_MID}`;
  if (isOwnerChat || isOwnerBili) return true;
  if (RAW_SELF_KEY_ENV === 'douyin-watch' || RAW_SELF_KEY_ENV.startsWith('douyin-')) {
    return String(name || '').startsWith('douyin_');
  }
  if (/^bili-dm:\d{1,20}$/.test(RAW_SELF_KEY_ENV)) {
    return name === 'bili_get_dm_messages' || name === 'bili_send_dm';
  }
  const inboxMatch = /^bili-inbox:(\d{1,20})$/.exec(RAW_SELF_KEY_ENV);
  if (inboxMatch) {
    if (name === 'bili_reply_comment') return true;
    if (name === 'bili_send_dm' && RAW_OWNER_BILI_MID && inboxMatch[1] === RAW_OWNER_BILI_MID) return true;
    return false;
  }
  if (RAW_SELF_KEY_ENV === 'bili-roam' || RAW_SELF_KEY_ENV === 'bili-roam-comment') {
    return name === 'bili_reply_comment' || name === 'bili_send_dm';
  }
  return false;
}

function isOwnerProactiveToolAllowedForSelfEnv(name) {
  if (name !== 'qq_owner_proactive_control') return true;
  const hasAnyOwner = Boolean(RAW_OWNER_QQ_FOR_MCP || RAW_OWNER_WX_FOR_MCP || String(cfg.wechat?.ownerWechatId ?? '').trim());
  if (!hasAnyOwner) return false;
  if (!RAW_SELF_KEY_ENV) return true;
  return isOwnerChatSelfKeyForMcp();
}

function enforcePrivateBiliDouyinSelfScope(name, canonicalArgs) {
  if (!RAW_SELF_KEY_ENV || !isPrivateBiliDouyinTool(name)) return null;
  const isOwnerChat = isOwnerChatSelfKeyForMcp();
  const isOwnerBili = Boolean(RAW_OWNER_BILI_MID) && RAW_SELF_KEY_ENV === `bili-dm:${RAW_OWNER_BILI_MID}`;
  if (isOwnerChat || isOwnerBili) return null;
  const dmMatch = /^bili-dm:(\d{1,20})$/.exec(RAW_SELF_KEY_ENV);
  if (dmMatch) {
    const friendMid = dmMatch[1];
    if (name === 'bili_get_dm_messages') {
      const reqMid = String(canonicalArgs?.mid ?? '').trim();
      if (reqMid && reqMid !== friendMid) {
        return `会话越权拒绝：当前会话仅绑定 B 站好友 UID:${friendMid}，不能读取 UID:${reqMid} 的私信记录`;
      }
      if (canonicalArgs && !reqMid) canonicalArgs.mid = friendMid;
      return null;
    }
    if (name === 'bili_send_dm') {
      const toMid = String(canonicalArgs?.toMid ?? '').trim();
      if (toMid && toMid !== friendMid) {
        return `会话越权拒绝：当前会话仅绑定 B 站好友 UID:${friendMid}，不能向 UID:${toMid} 发送私信`;
      }
      if (canonicalArgs && !toMid) canonicalArgs.toMid = friendMid;
      return null;
    }
  }
  const inboxMatch = /^bili-inbox:(\d{1,20})$/.exec(RAW_SELF_KEY_ENV);
  if (inboxMatch && name === 'bili_send_dm') {
    const inboxMid = inboxMatch[1];
    if (!RAW_OWNER_BILI_MID || inboxMid !== RAW_OWNER_BILI_MID) {
      return '会话越权拒绝：非主人评论通知会话禁止发送 B 站私信';
    }
    const toMid = String(canonicalArgs?.toMid ?? '').trim();
    if (toMid && toMid !== RAW_OWNER_BILI_MID) {
      return '会话越权拒绝：评论通知会话仅允许向主人 UID 发送私信';
    }
    if (canonicalArgs && !toMid) canonicalArgs.toMid = RAW_OWNER_BILI_MID;
  }
  return null;
}

const GROUP_FORBIDDEN_TOOLS = new Set([
  'qq_send_private_message',
  'qq_list_groups',
  'qq_get_group_history',
  'qq_remote_task',
]);

const GROUP_READONLY_WRITE_TEXT_TOOLS = new Set([
  'qq_send_message',
  'qq_send_burst',
  'qq_send_group_message',
  'qq_reply',
]);

const GROUP_ACTION_TOOL_CATEGORY = new Map([
  ['qq_speak', 'voice'],
  ['qq_send_voice', 'voice'],
  ['qq_list_voices', 'voice'],
  ['qq_send_self_image', 'imageGen'],
  ['qq_send_generated_image', 'imageGen'],
  ['qq_send_web_image', 'imageGen'],
  ['qq_codex_generate_image', 'imageGen'],
  ['qq_share_music', 'music'],
  ['qq_compose_music', 'music'],
  ['music_listen', 'music'],
  ['music_search', 'music'],
  ['ncm_analyze_track', 'music'],
  ['qq_reminder_add', 'reminder'],
  ['qq_reminder_list', 'reminder'],
  ['qq_reminder_remove', 'reminder'],
  ['qq_send_poke', 'poke'],
  ['wechat_pat', 'poke'],
  ['wechat_send_file', 'imageGen'],
  ['qq_collect_sticker', 'stickerOp'],
  ['qq_sticker_note', 'stickerOp'],
  ['qq_set_sticker_remark', 'stickerOp'],
  ['qq_react_emoji', 'reactionOrRecall'],
  ['qq_recall_message', 'reactionOrRecall'],
  ['qq_schedule_adjust', 'scheduleAdjust'],
  ['qq_qzone', 'qzone'],
  ['qq_roll_dice', 'trpgDice'],
  ['qq_trpg_sheet', 'trpgDice'],
]);

const CLIENT_LS_SLIM_REDUNDANT_TOOLS = new Set([
  // 已被统一 qq_send_message 100% 覆盖的旧版/重复发送工具
  'qq_send_group_message',
  'qq_send_private_message',
  'qq_reply',
  'qq_send_burst',
  // 旧版无令牌/低频诊断工具
  'qq_list_groups',
  'qq_get_group_history',
  'qq_status',
  'qq_social_state',
  'qq_report_feedback',
  'qq_get_my_recent_messages',
  'qq_get_active_members',
  // 旧版预录音频库工具（已被 qq_speak TTS 语音取代）
  'qq_send_voice',
  'qq_list_voices',
  // 旧版 JSON 轻量记忆增删工具（已被 SQLite L0/L1/L2 自动记忆 + <lookup/> + 跨端共享记忆取代）
  'qq_memory_append',
  'qq_memory_query',
  'qq_memory_remove',
  'qq_memory_clear',
  // 低频管理/候选提交类重复工具
  'qq_set_sticker_remark',
  'qq_sticker_note',
  'qq_slang_submit',
  'qq_get_self_image',
]);

const CLIENT_LS_SLIM_TOOL_DESCRIPTIONS = Object.freeze({
  qq_get_prompt: '按分块(role/config/memory/all)读取当前会话角色卡或配置（只读）。',
  qq_send_message: '发送一条或多条文字消息，可选顺带配表情包(stickerId)、引用(replyToMessageId)、点名(atUserId)、加减好感(affectionDelta)及标已读(throughSeq)一步收尾。',
  qq_mark_read: '将当前会话未读消息标记为已读（建议传 throughSeq=readThroughSeq）。',
  qq_set_wake_config: '调整当前会话潜水/活跃唤醒条件（triggers），传 throughSeq 可顺带标已读。',
  qq_get_unread_messages: '分页读取当前会话未读消息（不自动标已读）。',
  qq_get_recent_messages: '读取当前会话最近消息上下文（支持 offset 向前翻看）。',
  qq_search_history: '在当前会话历史聊天记录中按关键词、发言人或时间检索。',
  qq_get_history_context: '按 QQ 快照 messageId 或历史 eventId 查看前后对话，或按 beforeId 向前翻页。',
  qq_get_message_detail: '按 messageId 或 seq 查看单条消息的发送者、引用与正文摘要。',
  qq_get_group_members: '查询当前群成员列表（userId、昵称、群名片）。',
  qq_get_message_images: '查看消息中的图片或表情（多图自动总体积预算压缩防落盘；可选传 imageIndex=1..N 单张放大高清细看）。',
  wechat_pat: '在微信 4.x 会话发送拍一拍（群聊可传 targetUserId 填昵称，传 throughSeq 一步收尾）。',
  wechat_send_file: '向微信 4.x 会话发送 cat-workspace/ 或生图目录下的本地文件/图片（支持 caption 与 throughSeq）。',
  qq_get_message_video: '提取消息短视频（默认返回受控 mp4 filePath 供 read_file 原生观看，或 mode="grid" 看九宫格）。',
  qq_get_message_audio: '提取消息语音转写及受控音频 filePath（供 read_file 原生收听）。',
  qq_get_forward_msg: '读取合并转发聊天记录及其中包含的图片与短视频（视频返回受控 mp4 filePath 供 read_file 原生观看）。',
  qq_list_stickers: '搜索或按分组查看可用表情包列表（返回 id 与备注）。',
  qq_get_sticker_image: '查看指定收藏表情的原图画面。',
  qq_send_sticker: '单独发送一张表情包（stickerId 来自可用表情列表）。',
  qq_collect_sticker: '将群友消息图片(messageId)或网图(imageUrl)收藏入表情库。',
  qq_speak: '将自然口语短句合成为 QQ 语音条发出（支持 BreezeBlue / Fish Audio Drama 3 的 instructions 语气与 throughSeq 一步收尾）。',
  qq_send_self_image: '发送猫猫自己的形象照（仅在对方明确要看自拍/长相时调用）。',
  qq_send_generated_image: '将刚刚生成的本地图片绝对路径发到当前会话。',
  qq_send_web_image: '将公网 http(s) 图片链接发到当前会话（支持 fallbackUrl 与 caption）。',
  qq_codex_generate_image: '调用本机 Codex image_gen 生图或参考群消息改图并一步发到当前会话。',
  qq_send_poke: '发送 QQ 拍一拍（群聊传 targetUserId 填群友 QQ 号或群昵称，刚被拍也可省略回拍；传 throughSeq 可一步标已读收尾）。',
  qq_react_emoji: '对指定消息贴表情回应（如 76 赞、66 爱心、128077 👍）。',
  qq_recall_message: '撤回机器人自己刚发出的消息。',
  qq_adjust_affection: '独立调整会话成员好感度（不发文字仅潜水加减分时用）。',
  qq_slang_query: '查询当前群聊黑话与网络梗词典。',
  qq_shared_memory_list: '聊天会话专用（含主人私聊/群聊）：查询跨端共享记忆账本。',
  qq_shared_memory_add: '聊天会话专用（含主人私聊/群聊）：向跨端共享记忆写入主人事项或群聊趣事。',
  qq_reminder_add: '设置持久化定时闹钟或每日提醒（daily/weekdays/once）。',
  qq_reminder_list: '查询当前会话已保存的定时闹钟列表。',
  qq_reminder_remove: '按 id 删除一条定时闹钟。',
  qq_schedule_view: '查看猫猫今日/明日/昨日的完整生活日程与穿搭安排。',
  qq_schedule_adjust: '临时调整猫猫今日/明日日程或穿搭。',
  qq_owner_proactive_control: '主人私聊专用：管理主动关怀与休眠。',
  bili_read_video: '解析 B 站视频（BV/av/bilibili.com/b23.tv/bili2233.cn）标题、UP主、字幕、热评与 3×3 九宫格画面或封面。',
  bili_search_videos: '按关键词搜索 B 站视频列表。',
  music_listen: '解析歌曲，必要时用 read_file 读取返回的音频。',
  music_search: '搜索歌曲。',
  qq_share_music: '搜歌并向当前会话发送可播放音乐分享卡片（支持 comment 与 throughSeq）。',
  qq_compose_music: '向 AI 编曲工坊提交结构化乐谱 JSON 后台编译 MIDI 并渲染音频发回当前会话（免角色卡、防聊天刷屏截断）。',
  desktop_hakimi_memory_list: '【仅限IDE编程窗口·聊天会话禁调】无会话key时读共享记忆（聊天请调qq_shared_memory_list）。',
  desktop_hakimi_memory_add: '【仅限IDE编程窗口·聊天会话禁调】无会话key时写共享记忆（聊天请调qq_shared_memory_add）。',
  desktop_hakimi_memory_delete: '【仅限IDE编程窗口·聊天会话禁调】按id删除跨端共享记忆。',
  qq_remote_task: '【/agy 远程任务专用】凭 taskToken 向管理员手机发起秒级拍板(ask_owner)、跨会话查消息或通知。',
  qq_group_admin: '执行受限群管动作（mute=禁言/unmute=解禁/kick=踢人/set_card=改群名片，受三维权限矩阵与主人保护硬门控）。',
  qq_roll_dice: '调用跑团真随机掷骰引擎（1d100/3d6+2/b1/p1），支持 CoC7 成功等级判定、暗骰(hidden)与公屏广播(announce)。',
  qq_trpg_sheet: '管理当前群聊跑团人物卡、战斗先攻顺位推进(init_next)与海豹牌堆抽取(draw_deck)。',
});

const CLIENT_LS_SLIM_HIDDEN_OPTIONAL_FIELDS = Object.freeze({
  qq_send_message: new Set([
    'gapMode',
    'gapMs',
    'gaps',
    'affectionEmotionTag',
    'affectionEmotionLabel',
    'affectionMilestone',
  ]),
  qq_adjust_affection: new Set([
    'emotionTag',
    'emotionLabel',
    'milestone',
  ]),
});

function compactFieldSchemaForClientLsSlim(toolName, fieldName, zodField) {
  if (!zodField || typeof zodField.describe !== 'function') return zodField;
  if (fieldName === 'key') return zodField.describe('会话 key');
  if (fieldName === 'token') return zodField.describe('会话令牌');
  if (toolName === 'qq_set_wake_config' && fieldName === 'config') {
    return z.object({
      mode: z.string().optional().describe('diving=潜水，active=活跃'),
      triggers: z.object({
        atMention: z.boolean().optional(),
        nameMention: z.boolean().optional(),
        speakerIds: z.array(z.union([z.number(), z.string()])).max(20).optional(),
        keywords: z.union([z.array(z.union([z.string(), z.number()])), z.string()]).optional(),
        question: z.boolean().optional(),
        poke: z.boolean().optional(),
        anyMessage: z.boolean().optional(),
        probability: z.number().optional(),
      }).passthrough().optional(),
    }).passthrough().describe('唤醒触发配置');
  }
  const rawDesc = typeof zodField.description === 'string' ? zodField.description : '';
  if (!rawDesc || rawDesc.length <= 28) return zodField;
  const stripped = rawDesc
    .replace(/（[^）]{10,}）/g, '')
    .replace(/\([^)]{14,}\)/g, '')
    .split(/[；;。]/)[0]
    .trim();
  return stripped && stripped.length < rawDesc.length
    ? zodField.describe(stripped.slice(0, 48))
    : zodField.describe(rawDesc.slice(0, 48));
}

const CLIENT_LS_SLIM_BILI_AUTH_TOOLS = new Set([
  'bili_status',
  'bili_get_inbox',
  'bili_get_dm_messages',
  'bili_send_dm',
  'bili_reply_comment',
]);

function detectDefaultDouyinActive(c = cfg) {
  if (c?.douyin?.enabled === false) return false;
  if (c?.douyin?.exposeInClientLs === true) return true;
  if (Array.isArray(c?.douyin?.allowedFriends) && c.douyin.allowedFriends.length > 0) return true;
  try {
    return fs.existsSync(path.join(ROOT, 'state', 'douyin-state.json'));
  } catch {
    return false;
  }
}

function detectDefaultBiliAuthActive(c = cfg) {
  if (c?.bilibili?.enabled === false) return false;
  if (c?.bilibili?.ownerMid && String(c.bilibili.ownerMid).trim()) return true;
  try {
    return fs.existsSync(path.join(ROOT, 'state', 'bili-credentials.json'))
      || fs.existsSync(path.join(ROOT, 'state', 'bili-auth.json'))
      || fs.existsSync(path.join(ROOT, 'state', 'bili-cookies.json'));
  } catch {
    return false;
  }
}

export function detectDefaultNcmActive(c = cfg, root = ROOT) {
  if (c?.ncm?.enabled === false) return false;
  if (c?.ncm?.exposeInClientLs === true) return true;
  try {
    // 日志、听感缓存或历史房间落盘不代表当前已登录。
    const saved = JSON.parse(fs.readFileSync(path.join(root, 'state', 'ncm-together.json'), 'utf8'));
    return Boolean(String(saved?.cookie || '').trim() && saved?.account && typeof saved.account === 'object');
  } catch {
    return false;
  }
}

function detectDefaultRemoteTaskActive(c = cfg) {
  return c?.remoteTask?.enabled === true;
}

const GROUP_ADMIN_PERM_KEYS = ['kickMember', 'muteMember', 'setGroupCard'];
function detectDefaultGroupAdminActive() {
  try {
    let raw = fs.readFileSync(path.join(ROOT, 'state', 'bot-permissions.json'), 'utf8');
    if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return false;
    for (const act of GROUP_ADMIN_PERM_KEYS) {
      if (parsed.global?.[act] === true) return true;
      if (parsed.roles?.owner?.[act] === true || parsed.roles?.autonomous?.[act] === true) return true;
    }
    if (parsed.groups && typeof parsed.groups === 'object') {
      for (const gMap of Object.values(parsed.groups)) {
        if (!gMap || typeof gMap !== 'object') continue;
        for (const act of GROUP_ADMIN_PERM_KEYS) {
          if (gMap[act] === true) return true;
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}

function detectDefaultComposerActive() {
  try {
    const extDir = path.join(ROOT, 'extensions', 'fluidsynth-composer');
    if (!fs.existsSync(extDir)) return false;
    const statePath = path.join(ROOT, 'state', 'extensions-state.json');
    if (fs.existsSync(statePath)) {
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8').replace(/^\uFEFF/, ''));
      const disabled = Array.isArray(parsed?.disabled) ? parsed.disabled : [];
      if (disabled.includes('fluidsynth-composer')) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function detectDefaultQzoneActive(c = cfg) {
  return c?.qzone?.enabled === true;
}

const BOOT_DOUYIN_ACTIVE = detectDefaultDouyinActive(cfg);
const BOOT_BILI_AUTH_ACTIVE = detectDefaultBiliAuthActive(cfg);
const BOOT_NCM_ACTIVE = detectDefaultNcmActive(cfg);
const BOOT_REMOTE_TASK_ACTIVE = detectDefaultRemoteTaskActive(cfg);
const BOOT_GROUP_ADMIN_ACTIVE = detectDefaultGroupAdminActive();
const BOOT_QZONE_ACTIVE = detectDefaultQzoneActive(cfg);
const BOOT_COMPOSER_ACTIVE = detectDefaultComposerActive();
const BOOT_WHALE_WECHAT_ACTIVE = Boolean(cfg?.wechat?.whaleWebhook?.enabled === true);

export function resolveMcpToolRegistrationPolicy(name, {
  selfKey = SELF_KEY,
  mcpProfile = RAW_MCP_PROFILE_ENV,
  mcpHost = RAW_MCP_HOST_ENV,
  allowedCategories = RAW_MCP_CATEGORIES_ENV,
  scopedReadOnlyMcp = cfg.socialV2?.fastPath?.scopedReadOnlyMcp,
  clientLsSlimMcp = cfg.socialV2?.fastPath?.clientLsSlimMcp,
  preSleepWaitEnabled = cfg.socialV2?.wake?.preSleepWaitEnabled === true,
  trpgEnabled = cfg.socialV2?.trpg?.enabled === true,
  douyinActive = BOOT_DOUYIN_ACTIVE,
  biliEnabled = cfg.bilibili?.enabled !== false,
  biliAuthActive = BOOT_BILI_AUTH_ACTIVE,
  ncmEnabled = cfg.ncm?.enabled !== false,
  ncmActive = BOOT_NCM_ACTIVE,
  remoteTaskActive = BOOT_REMOTE_TASK_ACTIVE,
  groupAdminActive = BOOT_GROUP_ADMIN_ACTIVE,
  qzoneActive = BOOT_QZONE_ACTIVE,
  composerActive = BOOT_COMPOSER_ACTIVE,
  whaleWechatActive = BOOT_WHALE_WECHAT_ACTIVE,
} = {}) {
  const normSelf = canonicalKey(selfKey) || String(selfKey || '').trim().toLowerCase();
  const normProfile = String(mcpProfile || '').trim().toLowerCase();
  const normHost = String(mcpHost || '').trim().toLowerCase();
  const isGroupSelf = /^(?:wechat:)?group:\d+$/.test(normSelf);
  const forceGroupProfile = normProfile === 'group_scoped' || normProfile === 'group_readonly';

  let effectiveProfile = 'full';
  if (normProfile === 'full') {
    effectiveProfile = 'full';
  } else if (normProfile === 'client_ls_slim') {
    effectiveProfile = 'client_ls_slim';
  } else if (normProfile === 'group_readonly') {
    effectiveProfile = 'group_readonly';
  } else if (normProfile === 'group_scoped') {
    effectiveProfile = 'group_scoped';
  } else if (isGroupSelf) {
    effectiveProfile = scopedReadOnlyMcp === true ? 'group_readonly' : 'group_scoped';
  } else if (!normSelf && clientLsSlimMcp !== false && normHost === 'client-ls') {
    effectiveProfile = 'client_ls_slim';
  }

  if (String(name || '').startsWith('ncm_') && !ncmEnabled) {
    return { allowed: false, reason: 'ncmPhysicalOff', profile: effectiveProfile };
  }
  if (name === 'qq_remote_task' && !remoteTaskActive) {
    return { allowed: false, reason: 'remoteTaskPhysicalOff', profile: effectiveProfile };
  }
  if (name === 'qq_group_admin' && !groupAdminActive) {
    return { allowed: false, reason: 'groupAdminPhysicalOff', profile: effectiveProfile };
  }
  if (name === 'qq_qzone' && !qzoneActive) {
    return { allowed: false, reason: 'qzonePhysicalOff', profile: effectiveProfile };
  }
  if (name === 'qq_compose_music' && !composerActive) {
    return { allowed: false, reason: 'composerPhysicalOff', profile: effectiveProfile };
  }
  if (String(name || '').startsWith('wechat_')) {
    if (normSelf && !normSelf.startsWith('wechat:')) {
      return { allowed: false, reason: 'wechatOnlySession', profile: effectiveProfile };
    }
    if (effectiveProfile === 'client_ls_slim' && !normSelf && !whaleWechatActive) {
      return { allowed: false, reason: 'clientLsSlimWechatIdle', profile: effectiveProfile };
    }
  }

  if ((isGroupSelf || forceGroupProfile) && effectiveProfile !== 'full') {
    if (GROUP_FORBIDDEN_TOOLS.has(name)) {
      return { allowed: false, reason: 'groupForbidden', profile: effectiveProfile };
    }
  }

  if (effectiveProfile === 'client_ls_slim') {
    if (CLIENT_LS_SLIM_REDUNDANT_TOOLS.has(name)) {
      return { allowed: false, reason: 'clientLsSlimRedundant', profile: effectiveProfile };
    }
    if (name === 'qq_wait_for_messages' && !preSleepWaitEnabled) {
      return { allowed: false, reason: 'clientLsSlimNoPreSleep', profile: effectiveProfile };
    }
    if ((name === 'qq_roll_dice' || name === 'qq_trpg_sheet') && !trpgEnabled) {
      return { allowed: false, reason: 'clientLsSlimTrpgOff', profile: effectiveProfile };
    }
    if (String(name || '').startsWith('douyin_') && !douyinActive) {
      return { allowed: false, reason: 'clientLsSlimDouyinIdle', profile: effectiveProfile };
    }
    if (CLIENT_LS_SLIM_BILI_AUTH_TOOLS.has(name) && !biliEnabled) {
      return { allowed: false, reason: 'clientLsSlimBiliOff', profile: effectiveProfile };
    }
    if (CLIENT_LS_SLIM_BILI_AUTH_TOOLS.has(name) && !biliAuthActive) {
      return { allowed: false, reason: 'clientLsSlimBiliUnauthed', profile: effectiveProfile };
    }
    if (String(name || '').startsWith('ncm_') && !ncmActive) {
      return { allowed: false, reason: 'clientLsSlimNcmIdle', profile: effectiveProfile };
    }
  }

  if (effectiveProfile === 'group_readonly') {
    if (GROUP_READONLY_WRITE_TEXT_TOOLS.has(name)) {
      return { allowed: false, reason: 'scopedReadOnlyTextWrite', profile: effectiveProfile };
    }
    const rawCats = String(allowedCategories || '').trim();
    if (rawCats && rawCats !== '*' && GROUP_ACTION_TOOL_CATEGORY.has(name)) {
      const allowedSet = rawCats.toLowerCase() === 'none'
        ? new Set()
        : new Set(rawCats.split(',').map((item) => item.trim()).filter(Boolean));
      const toolCat = GROUP_ACTION_TOOL_CATEGORY.get(name);
      if (!allowedSet.has(toolCat)) {
        return { allowed: false, reason: `scopedCategory:${toolCat}`, profile: effectiveProfile };
      }
    }
  }

  return { allowed: true, reason: '', profile: effectiveProfile };
}

export const registeredTools = new Map();

{
  const registerTool = server.registerTool.bind(server);
  server.tool = (name, ...rest) => {
    const flag = TOOL_CONFIG_FLAGS[name];
    if (flag && cfg.socialV2?.tools?.[flag] === false) {
      disabledTools.push(`${name}(${flag})`);
      return undefined;
    }
    if (!isPrivateBiliDouyinToolAllowedForSelfEnv(name) || !isOwnerProactiveToolAllowedForSelfEnv(name)) {
      disabledTools.push(`${name}(roleRestricted)`);
      return undefined;
    }
    const scopePolicy = resolveMcpToolRegistrationPolicy(name);
    if (!scopePolicy.allowed) {
      disabledTools.push(`${name}(${scopePolicy.reason})`);
      return undefined;
    }
    // ── 会话绑定闸门（SELF_KEY）──────────────────────────────────────────────
    //
    // 在**统一注册点**包一层，而不是逐个改 31 个带 key 的工具 —— 逐改容易漏
    // （新增工具时忘了加），而这里是所有工具必经之路。
    //
    // 判据是「参数表里**声明**了 key」，不是「运行时 arguments 里有没有 key」：
    // 声明才是工具的身份，运行时 arguments 是模型可控的 —— 用它来判断
    // 「该不该校验」等于让攻击者自己选考卷。
    const declared = rest.length >= 2 ? rest[rest.length - 2] : undefined;
    // MCP SDK 先校验入参，再进入 guarded。只为有确定会话目标的工具按进程绑定调整
    // 输入契约，不能用 .default(令牌)，否则 tools/list 会暴露它。无 key 的群管工具不适用。
    const sessionTokenRequired = (name.startsWith('qq_') || name.startsWith('wechat_')) && declared?.token && !declared.token.isOptional()
      && ((declared.key && !declared.key.isOptional())
        || (name === 'qq_send_burst' && declared.groupId && !declared.groupId.isOptional()));
    const boundTargetKey = SHARED_MEMORY_KEY_TOOLS.has(name)
      ? canonicalSharedMemoryKey(RAW_SELF_KEY_ENV)
      : SELF_KEY;
    const canUseBinding = Boolean(sessionTokenRequired && boundTargetKey && BOUND_AGENT_TOKEN_ENV
      && (name !== 'qq_send_burst' || SELF_KEY.startsWith('group:')));
    const schema = canUseBinding
      ? { ...declared, token: declared.token.optional().describe('可省略，使用当前会话绑定的令牌') }
      : declared;
    const handler = rest[rest.length - 1];
    const isClientLsSlim = scopePolicy.profile === 'client_ls_slim';
    const aliases = TOOL_ARGUMENT_ALIASES[name] || {};
    const required = new Set();
    for (const [canonical] of Object.entries(aliases)) {
      if (!schema[canonical].isOptional()) required.add(canonical);
    }
    const shape = {};
    if (isClientLsSlim) {
      const hiddenSet = CLIENT_LS_SLIM_HIDDEN_OPTIONAL_FIELDS[name] || null;
      for (const [fieldKey, fieldSchema] of Object.entries(schema || {})) {
        if (hiddenSet && hiddenSet.has(fieldKey) && fieldSchema?.isOptional?.()) continue;
        const compacted = compactFieldSchemaForClientLsSlim(name, fieldKey, fieldSchema);
        shape[fieldKey] = Object.prototype.hasOwnProperty.call(aliases, fieldKey)
          ? compacted.optional()
          : compacted;
      }
    } else {
      Object.assign(shape, schema);
      for (const [canonical, alternatives] of Object.entries(aliases)) {
        shape[canonical] = schema[canonical].optional();
        for (const alias of alternatives) shape[alias] = schema[canonical].optional().describe(`${canonical} 的别名；请只使用一种写法`);
      }
    }
    const strictCanonicalValidator = isClientLsSlim ? z.object(schema || {}).strict() : null;
    const guarded = async (args, ...tail) => {
      let canonicalArgs;
      try {
        canonicalArgs = foldArgumentAliases(args, aliases, required);
        if (strictCanonicalValidator) {
          const parsedStrict = strictCanonicalValidator.safeParse(canonicalArgs);
          if (!parsedStrict.success) {
            const msg = parsedStrict.error?.issues?.map((i) => `${i.path.join('.') || 'args'}: ${i.message}`).join('; ') || '参数校验失败';
            return { content: [{ type: 'text', text: `参数错误：${msg}` }], isError: true };
          }
          canonicalArgs = parsedStrict.data;
        }
      }
      catch (error) { return { content: [{ type: 'text', text: `参数错误：${error.message}` }], isError: true }; }
      if (SHARED_MEMORY_KEY_TOOLS.has(name)) {
        const denial = sharedMemoryKeyGuard(canonicalArgs?.key);
        if (denial) return { content: [{ type: 'text', text: denial }], isError: true };
      } else if (Object.prototype.hasOwnProperty.call(schema, 'key')) {
        const denial = selfKeyGuard(canonicalArgs?.key);
        if (denial) {
          return { content: [{ type: 'text', text: denial }], isError: true };
        }
      } else if (Object.prototype.hasOwnProperty.call(schema, 'groupId')) {
        const denial = selfKeyGuard(`group:${canonicalArgs?.groupId ?? ''}`);
        if (denial) return { content: [{ type: 'text', text: denial }], isError: true };
      } else if (name === 'qq_send_private_message' && Object.prototype.hasOwnProperty.call(schema, 'userId')) {
        const denial = selfKeyGuard(`private:${canonicalArgs?.userId ?? ''}`);
        if (denial) return { content: [{ type: 'text', text: denial }], isError: true };
      }
      const biliScopeDenial = enforcePrivateBiliDouyinSelfScope(name, canonicalArgs);
      if (biliScopeDenial) {
        return { content: [{ type: 'text', text: biliScopeDenial }], isError: true };
      }
      // 别名、精简模式二次校验和当前会话校验均已通过。显式非空令牌仍由桥接鉴权，
      // 不用绑定值覆盖错误或过期的令牌，也不修改模型传来的原始参数。
      if (sessionTokenRequired) {
        const supplied = canonicalArgs.token;
        if (supplied !== undefined && typeof supplied !== 'string') {
          return { content: [{ type: 'text', text: '会话令牌格式无效' }], isError: true };
        }
        const token = supplied?.trim() || (canUseBinding ? BOUND_AGENT_TOKEN_ENV : '');
        if (!token) return { content: [{ type: 'text', text: '缺少当前会话令牌' }], isError: true };
        canonicalArgs.token = token;
        if (canUseBinding && declared.key && SELF_KEY_PRESERVED) canonicalArgs.key = SELF_KEY_PRESERVED;
      }
      return handler(canonicalArgs, ...tail);
    };
    // 旧 tool(rawShape) 的默认策略是 strip；改用公开注册接口保留 strict，未知键明确失败。
    registeredTools.set(name, guarded);
    const effectiveDesc = (isClientLsSlim && CLIENT_LS_SLIM_TOOL_DESCRIPTIONS[name])
      ? CLIENT_LS_SLIM_TOOL_DESCRIPTIONS[name]
      : rest[0];
    const effectiveInputSchema = isClientLsSlim
      ? z.object(shape).passthrough()
      : z.object(shape).strict();
    return registerTool(name, { description: effectiveDesc, inputSchema: effectiveInputSchema }, guarded);
  };
}

registerOneBotReadAndHistoryTools({
  server,
  ROOT,
  getAccess,
  agentApi,
  agentApiLongPoll,
  onebot,
  isAllowed,
  unquoteJsonString,
  legacyReadToolAllowed,
  serializeModelData,
  errorText,
  TOOL_CONFIG_FLAGS,
});
server.tool(
  'qq_mark_read',
  '将指定会话已查看的未读消息标记为已读。throughSeq 使用最近读取结果的 readThroughSeq，避免清除读取后才到达的新消息；省略 throughSeq 会按旧行为清空当前全部未读，因此推荐始终带上水位。注意：每次设置潜水/下一次唤醒前，桥接要求先用 qq_wait_for_messages(timeoutMs=300000) 完成一次沉睡前观察：5 分钟内没人说话可 mark_read 收尾沉睡；期间有人发新消息则先查看 newMessages，判断不需要你参与也可直接 mark_read 收尾；若你参与了回复，则下次想睡需重新等待观察窗口。',
  {
    key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    throughSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('本次确认已读的消息水位，使用已查看结果中的 readThroughSeq；不会清除更晚到达的消息')
  },
  async ({ key, token, throughSeq }) => {
    try {
      const data = await agentApi('/api/socialV2/mark-read', { method: 'POST', body: JSON.stringify({ key, throughSeq }), headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `标记已读失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_set_wake_config',
  '设置指定会话的二代唤醒条件（仅支持无限潜水 + 条件触发，已移除有限定时自唤醒闹钟）：可配置 mode（diving/active）与触发条件（@、名字、关键词、提问、拍一拍、概率、anyMessage、指定成员 speakerIds）。若同时传入 throughSeq 可一步完成标已读收尾；普通回复优先直接用 qq_send_message(throughSeq=...) 一步收尾，无需额外调用本工具。',
  {
    key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    throughSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('可同时确认已读：使用已查看结果中的 readThroughSeq，省去额外 qq_mark_read；不传则只设置唤醒配置。若 markRead 工具被关闭，该水位会被忽略，本工具只设置唤醒配置'),
    config: z.object({
      mode: z.string().optional().describe('diving=潜水，active=活跃；兼容 silent/quiet/sleep/normal/潜水/安静/正常 表示 diving'),
      infinite: z.boolean().optional().describe('保留兼容字段，桥接统一按 true（无限期条件触发）处理'),
      sleepMs: z.number().optional().describe('已废弃兼容字段，忽略'),
      sleepUntil: z.string().optional().describe('已废弃兼容字段，忽略'),
      triggers: z.object({
        atMention: z.boolean().optional().describe('被 @ 或引用自己时唤醒'),
        nameMention: z.boolean().optional().describe('被叫名字/昵称时唤醒'),
        speakerIds: z.array(z.union([z.number(), z.string()])).max(20).optional().describe('指定群友 QQ 号数组：这些群友中任意一位发言时唤醒（可选，最多 20 个，不设置则不启用；私聊不适用，设置会被桥接清除；可从 qq_get_active_members / qq_get_group_members / qq_get_message_detail 的 userId/user_id 获取）'),
        keywords: z.union([z.array(z.union([z.string(), z.number()])), z.string()]).optional().describe('出现任意关键词时唤醒；可传数组或逗号/顿号/空白分隔的字符串'),
        question: z.boolean().optional().describe('被直接提问/点名挑战时唤醒'),
        poke: z.boolean().optional().describe('有人拍一拍时唤醒（群聊包括拍你和拍别人，私聊为对方拍你）'),
        anyMessage: z.boolean().optional().describe('任意新消息都唤醒（活跃模式）'),
        probability: z.number().optional().describe('普通消息按该概率随机唤醒（0~1）'),
        at: z.boolean().optional().describe('atMention 的别名'),
        name: z.boolean().optional().describe('nameMention 的别名'),
        keyword: z.union([z.array(z.union([z.string(), z.number()])), z.string(), z.boolean()]).optional().describe('keywords 的别名，需要具体关键词；布尔值会明确拒绝'),
        prob: z.number().optional().describe('probability 的别名')
      }).strict().optional(),
      batchWindowMs: z.number().optional().describe('多条消息合并唤醒窗口（毫秒，>=1000）')
    }).strict().describe('要设置的唤醒配置，缺省字段保留原值；未知字段会明确报错')
  },
  async ({ key, token, config, throughSeq }) => {
    try {
      const canonicalConfig = normalizeWakeArguments(config);
      const data = await agentApi('/api/socialV2/wake-config', { method: 'POST', body: JSON.stringify({ key, config: canonicalConfig, throughSeq }), headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `设置唤醒配置失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_send_burst',
  '在指定 QQ 群分多条发送消息（二代仿真模式专用），桥接会按真人化随机间隔发送。暂不支持引用，需要引用请用 qq_reply。注意：数组里的每个字符串就是一条 QQ 消息，字符串内部不要用空格分隔中文短句，需要多条请用数组元素；每条消息要读起来完整，不要把同一句话拆到两条里。',
  {
    groupId: z.union([z.number(), z.string()]).describe('群号（必须在白名单内）'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    messages: z.union([z.array(z.string()).min(1), z.string()]).describe('要发送的消息数组，每条为纯文本；也兼容传入 JSON 数组字符串')
  },
  async ({ groupId, token, messages }) => {
    try {
      const key = `group:${groupId}`;
      let finalMessages = messages;
      if (typeof finalMessages === 'string') {
        const trimmed = finalMessages.trim();
        // 兼容模型把数组序列化成 JSON 字符串传入的情况，例如 "[...]"。
        if (trimmed.startsWith('[')) {
          try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) finalMessages = parsed.map(String);
          } catch {}
        } else if (trimmed.startsWith('"')) {
          // 兼容模型把单条消息序列化成 JSON 字符串的情况，例如 "\"你好\"" → "你好"。
          try {
            const parsed = JSON.parse(trimmed);
            if (typeof parsed === 'string') finalMessages = parsed;
            else if (Array.isArray(parsed)) finalMessages = parsed.map(String);
          } catch {}
        }
      }
      const data = await agentApi('/api/socialV2/send-burst', {
        method: 'POST',
        body: JSON.stringify({ key, messages: finalMessages }),
        headers: { 'x-agent-token': token },
        timeoutMs: 300000
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `分条发送失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_send_message',
  '统一发送工具（强烈推荐一步到位用法）：可发一条或多条文字，同时可顺带传 stickerId 配发一张独立气泡表情包，并传 throughSeq（快照里的 readThroughSeq）一步完成已读收尾（无需再额外调用 qq_send_sticker 与 qq_mark_read，大幅节省回合步数）。二代仿真模式专用。注意：字符串=一条消息，数组=多条消息；每个字符串内部不要用空格分隔中文短句；只有指向非最新消息时才需传 replyToMessageId 引用。',
  {
    key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    messages: z.union([z.string(), z.array(z.string()).min(1)]).describe('要发送的内容：字符串=一条；数组=分多条'),
    throughSeq: z.union([z.number(), z.string()]).optional().describe('推荐必传：顺带确认已读的水位 readThroughSeq（见唤醒快照），发完即自动完成本轮已读收尾，免去再调 qq_mark_read'),
    stickerId: z.string().optional().describe('可选：发完文字后顺带作为单独气泡发出的表情包 ID（见唤醒提示中的常用表情列表），免去再调 qq_send_sticker'),
    kaomoji: z.string().optional().describe('可选：在文字回复末尾点缀一个颜文字（可填 48 类情绪/场景词如 开心/猫猫/傲娇/贴贴/吃瓜/摸鱼/敲代码/打游戏/晚安 或 happy/cat/shy/shrug 等，也可直接在正文中写 {{k:开心}} 自动替换不重样颜文字；受控制台颜文字开关与发送频率控制）'),
    replyToMessageId: z.union([z.number(), z.string()]).optional().describe('要引用/回复的消息 id（非零整数，可为负数，可选）'),
    atUserId: z.union([z.number(), z.string()]).optional().describe('要 @ 的群成员 QQ 号（群聊中用于点名某个人；与引用二选一即可，不要滥用）'),
    gapMode: z.enum(['auto', 'fixed', 'byLength']).optional().describe('auto=桥接随机；fixed=固定间隔；byLength=按字数计算'),
    gapMs: z.number().optional().describe('fixed 模式下的统一间隔（毫秒）'),
    gaps: z.array(z.number()).optional().describe('fixed 模式下逐条间隔（长度=条数-1）'),
    affectionDelta: z.number().min(-10).max(10).optional().describe('可选：根据本轮互动质量对目标发言人动态加减好感度（-8~+6，普通日常不传或填0；暖心投缘+1~+5；熟人善意斗嘴0~-1；冒犯惹厌/骚扰-2~-8；后端自带高好感阻尼防崩）'),
    affectionTrustDelta: z.number().min(-10).max(10).optional().describe('可选：信任度变动（护短撑腰/靠谱守信/真心倾诉 +0.5~+3；背刺爽约/欺骗 -2~-5；不传时随正向好感平滑联动）'),
    affectionIntimacyDelta: z.number().min(-10).max(10).optional().describe('可选：亲密度变动（深度交心/专属默契 +0.5~+3；冷漠划清界限 -1~-4；不传时随正向好感平滑联动）'),
    affectionReason: z.string().max(100).optional().describe('可选：好感度变动简短原因（如“老大护短安慰”“熟人互损斗嘴”“故意挑衅”）'),
    affectionTarget: z.string().max(48).optional().describe('群聊强烈推荐必传：指定本次加减好感的目标群友昵称或 QQ 号，严防多人插话时加错对象（私聊自动识别）'),
    affectionFriendlyBanter: z.boolean().optional().describe('可选：若属于熟人之间善意玩梗/傲娇斗嘴设为 true，触发熟人斗嘴免伤保护'),
    affectionEmotionTag: z.string().max(32).optional().describe('可选：情绪烙印标签（如 warm / happy / annoyed / touched）'),
    affectionEmotionLabel: z.string().max(40).optional().describe('可选：短时情绪烙印描述（如“因为被贴心记挂而心情变暖”）'),
    affectionMilestone: z.string().max(60).optional().describe('可选：若本轮达成了显著关系里程碑事件，记录简短一句话'),
  },
  async ({ key, token, messages, throughSeq, stickerId, kaomoji, replyToMessageId, atUserId, gapMode, gapMs, gaps, affectionDelta, affectionTrustDelta, affectionIntimacyDelta, affectionReason, affectionTarget, affectionFriendlyBanter, affectionEmotionTag, affectionEmotionLabel, affectionMilestone }) => {
    try {
      let finalMessages = messages;
      if (typeof finalMessages === 'string') {
        const trimmed = finalMessages.trim();
        // 兼容模型把数组序列化成 JSON 字符串传入的情况，例如 "[...]"。
        if (trimmed.startsWith('[')) {
          try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) finalMessages = parsed.map(String);
          } catch {}
        } else if (trimmed.startsWith('"')) {
          // 兼容模型把单条消息序列化成 JSON 字符串的情况，例如 "\"你好\"" → "你好"。
          try {
            const parsed = JSON.parse(trimmed);
            if (typeof parsed === 'string') finalMessages = parsed;
            else if (Array.isArray(parsed)) finalMessages = parsed.map(String);
          } catch {}
        }
      }
      const data = await agentApi('/api/socialV2/send-message', {
        method: 'POST',
        body: JSON.stringify({
          key,
          messages: finalMessages,
          ...(throughSeq !== undefined && throughSeq !== null && String(throughSeq).trim() !== ''
            ? { throughSeq: Number.isFinite(Number(throughSeq)) ? Number(throughSeq) : throughSeq }
            : {}),
          ...(stickerId ? { stickerId: String(stickerId).trim() } : {}),
          ...(kaomoji ? { kaomoji: String(kaomoji).trim() } : {}),
          replyToMessageId,
          atUserId: atUserId ?? null,
          gapMode,
          gapMs,
          gaps,
          ...(affectionDelta !== undefined ? { affectionDelta } : {}),
          ...(affectionTrustDelta !== undefined ? { affectionTrustDelta } : {}),
          ...(affectionIntimacyDelta !== undefined ? { affectionIntimacyDelta } : {}),
          ...(affectionReason ? { affectionReason: String(affectionReason).trim() } : {}),
          ...(affectionTarget ? { affectionTarget: String(affectionTarget).trim() } : {}),
          ...(affectionFriendlyBanter !== undefined ? { affectionFriendlyBanter: Boolean(affectionFriendlyBanter) } : {}),
          ...(affectionEmotionTag ? { affectionEmotionTag: String(affectionEmotionTag).trim() } : {}),
          ...(affectionEmotionLabel ? { affectionEmotionLabel: String(affectionEmotionLabel).trim() } : {}),
          ...(affectionMilestone ? { affectionMilestone: String(affectionMilestone).trim() } : {}),
        }),
        headers: { 'x-agent-token': token },
        timeoutMs: 300000
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `发送失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_adjust_affection',
  '独立调整指定会话目标成员的六级好感度（-20~100：不喜/正常/熟悉/亲近/亲密/思慕）。平时若发文字回复，优先直接在 qq_send_message 中顺带传 affectionDelta 一步完成；仅在不回文字直接潜水扣分、只发表情包/拍一拍或需对多位群友分别评估时调用本工具。后端自带高好感阻尼防崩与条目锁定保护。',
  {
    key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    delta: z.number().min(-10).max(10).describe('好感度变动值（推荐 -8 ~ +6，支持 0.5 步进）'),
    trustDelta: z.number().min(-10).max(10).optional().describe('可选：信任度变动（-5 ~ +5；护短守信/靠谱倾诉可传 +0.5~+3，不传时按好感变化自动联动）'),
    intimacyDelta: z.number().min(-10).max(10).optional().describe('可选：亲密度变动（-5 ~ +5；不传时按好感变化自动联动）'),
    reason: z.string().min(1).max(100).describe('好感度变动简短原因（如“真诚帮忙解答”“无礼刷屏挑衅”“熟人玩梗斗嘴”）'),
    target: z.string().max(48).optional().describe('群聊强烈推荐必传：目标群友昵称或 QQ 号，防止多人发言时加错对象（私聊无需传）'),
    isFriendlyBanter: z.boolean().optional().describe('是否为熟人之间的善意玩梗/日常斗嘴（true 时触发斗嘴免伤保护）'),
    emotionTag: z.string().max(32).optional().describe('可选：情绪烙印标签'),
    emotionLabel: z.string().max(40).optional().describe('可选：短时情绪烙印描述'),
    milestone: z.string().max(60).optional().describe('可选：关系里程碑事件简述'),
  },
  async ({ key, token, delta, trustDelta, intimacyDelta, reason, target, isFriendlyBanter, emotionTag, emotionLabel, milestone }) => {
    try {
      const data = await agentApi('/api/socialV2/affection-adjust', {
        method: 'POST',
        body: JSON.stringify({
          key,
          delta,
          ...(trustDelta !== undefined ? { trustDelta } : {}),
          ...(intimacyDelta !== undefined ? { intimacyDelta } : {}),
          reason: String(reason || '').trim(),
          ...(target ? { target: String(target).trim() } : {}),
          isFriendlyBanter: Boolean(isFriendlyBanter),
          ...(emotionTag ? { emotionTag: String(emotionTag).trim() } : {}),
          ...(emotionLabel ? { emotionLabel: String(emotionLabel).trim() } : {}),
          ...(milestone ? { milestone: String(milestone).trim() } : {}),
        }),
        headers: { 'x-agent-token': token },
        timeoutMs: 15000,
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `调整好感度失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

if (cfg.socialV2?.tools?.sendPoke !== false) {
  server.tool(
    'qq_send_poke',
    '发送 QQ 拍一拍（群聊/私聊）。适合用“戳一下”代替一句废话、提醒对方、自然回应别人的拍一拍，或偶尔主动戳一下正在聊的人/熟人——这样更拟真；但别频繁，真人不会一直戳人。群聊可传 targetUserId（填群友 QQ 号或群内昵称，刚被某人拍了也可省略自动回拍；不确定 QQ 号也可调 qq_get_group_members）；私聊可不传 targetUserId。单拍不说话时可顺带传 throughSeq（快照 readThroughSeq）一步完成已读收尾。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号 或 qq:private:QQ号（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      targetUserId: z.union([z.number(), z.string()]).optional().describe('要拍的群友 QQ 号或群昵称（群聊刚被拍时省略则自动回拍；私聊可选）'),
      throughSeq: z.union([z.number(), z.string()]).optional().describe('可选：顺带确认已读的水位 readThroughSeq，单拍不说话时一步完成已读收尾'),
    },
    async ({ key, token, targetUserId, throughSeq }) => {
      try {
        const data = await agentApi('/api/socialV2/send-poke', {
          method: 'POST',
          body: JSON.stringify({
            key,
            targetUserId: targetUserId != null ? String(targetUserId) : '',
            ...(throughSeq !== undefined && throughSeq !== null && String(throughSeq).trim() !== ''
              ? { throughSeq: Number.isFinite(Number(throughSeq)) ? Number(throughSeq) : throughSeq }
              : {}),
          }),
          headers: { 'x-agent-token': token },
          timeoutMs: 60000,
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `拍一拍失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.tools?.reactEmoji !== false) {
  server.tool(
    'qq_react_emoji',
    '对指定 QQ 消息贴表情回应（类似点赞/哈哈/吃瓜，不发送新消息，也不打断群聊）。适合不想发言时随手互动，或认同群友发言。messageId 支持真实 QQ message_id 或最近消息里的 seq；常见表情 ID 示例：76(赞)、66(爱心)、14(微笑)、5(流泪)、176(点赞)、128077(👍)、128514(😂)。需协议端支持（如 NapCat / LLOneBot）。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      messageId: z.union([z.number(), z.string()]).describe('目标消息 ID（真实 messageId 或消息序号 seq）'),
      emojiId: z.union([z.number(), z.string()]).describe('QQ 表情 ID 或 Unicode 码点数字（如 76、66、128077、128514）'),
      set: z.boolean().optional().describe('true=贴上表情（默认），false=取消已贴表情')
    },
    async ({ key, token, messageId, emojiId, set }) => {
      try {
        const data = await agentApi('/api/socialV2/react-emoji', {
          method: 'POST',
          body: JSON.stringify({
            key,
            messageId: String(messageId),
            emojiId: String(emojiId),
            set: set !== false,
          }),
          headers: { 'x-agent-token': token },
          timeoutMs: 30000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `贴表情失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.tools?.recallMessage !== false) {
  server.tool(
    'qq_recall_message',
    '撤回机器人自己近期发出的 QQ 消息。安全限制：仅允许撤回你自己刚刚发出的消息（从 qq_get_my_recent_messages / 返回的 messageIds 获取），严禁尝试撤回群友消息。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      messageId: z.union([z.number(), z.string()]).describe('要撤回的自己刚发出的消息 messageId 或序号 seq')
    },
    async ({ key, token, messageId }) => {
      try {
        const data = await agentApi('/api/socialV2/recall-message', {
          method: 'POST',
          body: JSON.stringify({
            key,
            messageId: String(messageId),
          }),
          headers: { 'x-agent-token': token },
          timeoutMs: 30000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `撤回消息失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

// qq_wait_for_messages..qq_slang_submit moved to registerOneBotReadAndHistoryTools
// ── 图片/表情查看工具（一代/二代仿真共用） ─────────────────────────────────
if (cfg.socialV2?.tools?.getImages !== false) {
  server.tool(
    'qq_get_message_images',
    '获取指定消息中的图片/表情，并直接以图像内容返回给模型（视觉模型可“看懂”）。当消息文本里出现 [图片]、[表情] 或 hasMedia=true 时调用。支持一条消息里的多张图片/表情（多图会自动按总体积预算紧凑压缩，防止客户端响应过大被截断落盘；若多图中某张小字细节需放大细看，可传 imageIndex=1..N 单独高清查看第 N 张）；二代模式下必须携带会话令牌。**动图（GIF/动态表情）会被桥接抽帧拼成多格图再给你**：说明里会写「动图 N 帧/…s，已抽 X 帧拼成 A×B 网格，行优先 左上→右下」——按格子顺序理解动作即可，不要把它当成一张九宫格照片。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      messageId: z.union([z.number(), z.string()]).describe('要查看的消息 id（QQ 消息 id 可为负数；二代也可用本地 seq）'),
      imageIndex: z.number().int().min(0).max(20).optional().describe('可选：当一条消息含多张图且某张细节字太小时，传 1..N 单独放大查看第 N 张高清图；不传默认一次返回全部图片'),
      token: z.string().optional().describe('二代会话令牌（reserved2 下必填，见唤醒提示中的【会话令牌】）')
    },
    async ({ key, messageId, imageIndex, token }) => {
      try {
        const q = new URLSearchParams({ key, messageId: String(messageId) });
        if (imageIndex !== undefined && imageIndex !== null) q.set('imageIndex', String(imageIndex));
        const data = await agentApi(`/api/images/message?${q.toString()}`, {
          headers: token ? { 'x-agent-token': token } : {},
          timeoutMs: 180000
        });
        const images = Array.isArray(data?.images) ? data.images : [];
        if (!images.length) {
          return { content: [{ type: 'text', text: `消息 ${messageId} 没有可返回的图片/表情：${data?.note || '未找到'}` }] };
        }
        const content = [];
        const textParts = [];
        for (const img of images) {
          if (img?.data && img?.mimeType) {
            textParts.push(`[${img.kind === 'face' ? '表情' : '图片'}${img.index ?? ''}${img.text ? ' ' + img.text : ''}]`);
            content.push({ type: 'image', mimeType: img.mimeType, data: img.data });
          } else {
            textParts.push(`[${img.kind === 'face' ? '表情' : '图片'}${img.index ?? ''}${img.text ? ' ' + img.text : '（获取失败）'}]`);
          }
        }
        if (data?.selfReferenceImage?.data && data?.selfReferenceImage?.mimeType) {
          content.push({
            type: 'image',
            mimeType: data.selfReferenceImage.mimeType,
            data: data.selfReferenceImage.data,
          });
        }
        if (textParts.length) {
          const validImageCount = images.filter((img) => img?.data && img?.mimeType).length;
          const zoomNote = (Number(data?.totalImages) > 1 && !data?.selectedIndex)
            ? `\n（注：本条共 ${data.totalImages} 张图，已按内联防落盘预算紧凑压缩；若某张图中文字细节看不清，可单独调 qq_get_message_images 传 imageIndex=1..${data.totalImages} 放大重看该张）`
            : '';
          let headerText = `消息 ${messageId} 的媒体内容（${images.length}${Number(data?.totalImages) > images.length ? '/' + data.totalImages : ''} 项）：\n${textParts.join('\n')}${zoomNote}`;
          if (data?.selfReferenceImage?.data) {
            const idxHint = validImageCount > 0
              ? `（若宿主落盘为 media_*，前 ${validImageCount} 张 media_0${validImageCount > 1 ? `..media_${validImageCount - 1}` : ''} 为消息图，最后一张 media_${validImageCount} 是你本人对照图）`
              : '';
            headerText += `\n\n【本人设定对照】最后一张是你本人的形象设定图（本会话仅附带一次，零重复消耗）${idxHint}，若群友发的图与你高度相似请直接自然认出。`;
          }
          if (validImageCount > 0) {
            headerText += '\n\n【读图必检】若本工具返回末尾出现 `[Resource offloaded to .../media_*]`，说明客户端已将图片暂存至当前会话 brain 目录、你此刻尚未看到任何画面像素——该会话内 `media_*` 路径已由安全守卫免弹窗预授权（不属于越权读取本机文件），请立即对消息图片的 `media_*` 路径调用 `read_file` 看图（多图也可改调 `qq_get_message_images` 传 `imageIndex=1..N` 逐张单图内联查看）；严禁因顾虑文件规则而放弃看图或凭历史记忆盲猜画面！';
          }
          if (Array.isArray(data?.latestUnread) && data.latestUnread.length > 0) {
            const unreadLines = data.latestUnread
              .map((u) => `[seq=${u.seq ?? '?'}] ${u.sender || '群友'}: ${u.text || ''}`)
              .join('\n');
            headerText += `\n\n【顺带最新未读 (${data.unreadCount ?? data.latestUnread.length} 条, readThroughSeq=${data.readThroughSeq ?? '?'})】\n${unreadLines}\n看完图后可直接调 qq_send_message(key, token, messages, throughSeq=${data.readThroughSeq ?? '?'}) 一步回复收尾，无需再调 qq_get_unread_messages。`;
          }
          content.unshift({ type: 'text', text: headerText });
        }
        return { content };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取图片失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );

  server.tool(
    'qq_get_message_video',
    '获取指定 QQ 消息中的短视频。默认 mode="native" 将视频压缩到受控大小后落盘到安全缓存目录并返回 filePath，拿到 filePath 后请立即调用内置 read_file(Path=filePath) 原生观看连续画面并听音轨；若处于不支持原生视频的环境或需省流总览，可传 mode="grid" 直接返回 3×3 九宫格画面。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      messageId: z.union([z.number(), z.string()]).describe('要查看的视频消息 id（或二代本地 seq）'),
      token: z.string().optional().describe('二代会话令牌（reserved2 下必填）'),
      mode: z.enum(['native', 'grid']).optional().describe('native=返回受控 mp4 路径供 read_file 原生读取（默认）；grid=返回 3×3 抽帧拼图'),
    },
    async ({ key, messageId, token, mode }) => {
      try {
        const q = new URLSearchParams({ key, messageId: String(messageId), mode: mode || 'native' });
        const data = await agentApi(`/api/images/video?${q.toString()}`, {
          headers: token ? { 'x-agent-token': token } : {},
          timeoutMs: 180000,
        });
        const videos = Array.isArray(data?.videos) ? data.videos : [];
        if (!videos.length) {
          return { content: [{ type: 'text', text: `消息 ${messageId} 没有可读取的视频：${data?.note || '未找到'}` }] };
        }
        const content = [];
        const notes = [];
        for (const v of videos) {
          if (v?.ok && v.mode === 'grid' && v.data && v.mimeType) {
            notes.push(`[视频${v.index} 九宫格画面 (${Math.round((v.bytes || 0) / 1024)}KB)]`);
            content.push({ type: 'image', mimeType: v.mimeType, data: v.data });
          } else if (v?.ok && v.filePath) {
            notes.push(`[视频${v.index} 已就绪 (${v.mimeType}, ${Math.round((v.bytes || 0) / 1024)}KB)] 请立即调用 read_file(Path=${JSON.stringify(v.filePath)}) 原生观看视频画面与声音。`);
          } else {
            notes.push(`[视频${v.index} 获取失败：${v?.error || '未知原因'}]`);
          }
        }
        content.unshift({ type: 'text', text: notes.join('\n') });
        return { content };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取视频失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );

  server.tool(
    'qq_get_message_audio',
    '获取指定 QQ 消息中的语音或音频文件。会同时尝试返回 QQ 语音转文字（若有）及经压缩落盘的受控音频 filePath；当需要听出唱歌、语气情绪、BGM 或原声细节（或网关无转写）时，直接调用内置 read_file(Path=filePath) 原生收听音频。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      messageId: z.union([z.number(), z.string()]).describe('要收听的语音/音频消息 id（或二代本地 seq）'),
      token: z.string().optional().describe('二代会话令牌（reserved2 下必填）'),
    },
    async ({ key, messageId, token }) => {
      try {
        const q = new URLSearchParams({ key, messageId: String(messageId) });
        const data = await agentApi(`/api/images/audio?${q.toString()}`, {
          headers: token ? { 'x-agent-token': token } : {},
          timeoutMs: 120000,
        });
        const audios = Array.isArray(data?.audios) ? data.audios : [];
        const lines = [];
        if (data?.transcript) lines.push(`【QQ 语音转文字】${data.transcript}`);
        if (!audios.length) {
          lines.push(`消息 ${messageId} 没有可读取的音频文件：${data?.note || '未找到'}`);
          return { content: [{ type: 'text', text: lines.join('\n') }] };
        }
        for (const a of audios) {
          if (a?.ok && a.filePath) {
            lines.push(`[音频${a.index} 已就绪 (${a.mimeType}, ${Math.round((a.bytes || 0) / 1024)}KB)] 如需听原声/唱歌/语气，请直接调用 read_file(Path=${JSON.stringify(a.filePath)})。`);
          } else {
            lines.push(`[音频${a.index} 获取失败：${a?.error || '未知原因'}]`);
          }
        }
        return { content: [{ type: 'text', text: lines.join('\n') }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取音频失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

// ── 表情包体系工具（二代仿真模式） ─────────────────────────────────────────
if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.listStickers !== false) {
  server.tool(
    'qq_list_stickers',
    '查看可用表情包列表（开箱内置 206 张贴图：Gemini猫娘 54 张 + 哈基米 64 张 + Gemini Flash 配字表情 88 张，并自动合并 QQ 账号收藏表情）：返回精简字段（id、pack、desc、localNote、tags、usage）及各分组数量 packs，避免响应过长被宿主截断。可通过 query 按情绪/场景/角色搜索，或传 pack 按分组筛选（如 qq / gemini-neko / hakimi / gemini-flash / collected / custom）；直接将返回的 id传给 qq_send_sticker 即可发出。无备注的 QQ 收藏表情可先调用 qq_get_sticker_image 看图理解，再用 qq_sticker_note 记下含义。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      query: z.string().optional().describe('可选搜索词，按情绪/场景/备注/标签过滤（如 开心 / 无语 / 震惊 / 猫娘 / 哈基米）'),
      pack: z.string().optional().describe('可选分组筛选，如 qq / gemini-neko / hakimi / gemini-flash / collected / custom'),
      count: z.number().optional().describe('最多返回条数，默认 20（带搜索词时 15），单次最多 40（精简防截断）'),
      limit: z.number().optional().describe('count 的兼容别名，最多返回条数'),
      refresh: z.boolean().optional().describe('是否强制从 QQ 重新同步收藏表情，默认 false（走缓存）')
    },
    async ({ key, token, query, pack, count, limit, refresh }) => {
      try {
        // 强制同步走 POST：GET 上的 refresh 参数会让「读接口」产生写副作用
        // （真的去问 OneBot 拉收藏表情并落盘 state/stickers.json），
        // 从而绕开控制台对所有非 GET 请求的 CSRF 防护（一个 <img src=...> 就能触发）。
        const effectiveCount = count ?? limit ?? (query ? 15 : 20);
        const data = await agentApi('/api/socialV2/sticker-list', {
          method: 'POST',
          headers: { 'x-agent-token': token },
          body: JSON.stringify({
            key,
            query: query ? String(query) : '',
            pack: pack ? String(pack).trim() : '',
            count: effectiveCount,
            compact: true,
            refresh: refresh === true,
            token
          })
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取表情列表失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.getStickerImage !== false) {
  server.tool(
    'qq_get_sticker_image',
    '获取指定收藏表情的图片内容并直接以图像返回给模型（视觉模型可“看懂”）。当 qq_list_stickers 返回的表情 desc/localNote 为空、或你想确认表情实际长什么样时调用。stickerId 可用 qq_list_stickers 返回的 id / md5 / url。动图表情会被抽帧拼成多格图（行优先：左上→右下），说明里会写帧数与网格尺寸；体积过大时会自动缩放，说明里会给出原始尺寸。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      stickerId: z.string().describe('表情标识：emoji_id / md5 / 图片 URL（来自 qq_list_stickers）')
    },
    async ({ key, token, stickerId }) => {
      try {
        const q = new URLSearchParams({ key, stickerId: String(stickerId) });
        const data = await agentApi(`/api/socialV2/sticker-image?${q.toString()}`, { headers: { 'x-agent-token': token }, timeoutMs: 180000 });
        if (!data?.image?.data || !data?.image?.mimeType) {
          return { content: [{ type: 'text', text: `表情没有可返回的图片：${errorText(data?.error, '未知')}` }], isError: true };
        }
        const content = [
          { type: 'text', text: `表情 ${data.sticker?.id || stickerId}${data.sticker?.desc ? '（备注：' + data.sticker.desc + '）' : ''} 的图片内容：${data.note ? '（' + data.note + '）' : ''}` },
          { type: 'image', mimeType: data.image.mimeType, data: data.image.data }
        ];
        return { content };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取表情图片失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.sendSticker !== false) {
  server.tool(
    'qq_send_sticker',
    '在指定会话发送一张表情包（支持内置 local:gemini-neko/...、local:hakimi/...、local:gemini-flash/... 共 206 张贴图，以及 QQ 收藏表情）。stickerId 直接传 qq_list_stickers 或唤醒提示【可用表情包】里的 id。注意：一条消息只能是一张表情，不能在同一气泡里附带文字；想说的话请先用 qq_send_message / qq_reply 作为单独气泡发送，再单独发这张表情。需要引用/点名时可用 replyToMessageId / atUserId（群聊）。真人偶尔用表情包很自然，但别刷屏。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      stickerId: z.string().describe('表情标识：emoji_id / md5 / 图片 URL（来自 qq_list_stickers）'),
      replyToMessageId: z.union([z.number(), z.string()]).optional().describe('要引用/回复的消息 id（非零整数，可为负数，可选）'),
      atUserId: z.union([z.number(), z.string()]).optional().describe('要 @ 的群成员 QQ 号（群聊中可选，私聊不可用）')
    },
    async ({ key, token, stickerId, replyToMessageId, atUserId }) => {
      try {
        const data = await agentApi('/api/socialV2/send-sticker', {
          method: 'POST',
          body: JSON.stringify({ key, stickerId: String(stickerId), replyToMessageId, atUserId: atUserId ?? null }),
          headers: { 'x-agent-token': token },
          timeoutMs: 300000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `发送表情失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.collectSticker !== false) {
  server.tool(
    'qq_collect_sticker',
    '收藏表情/大图/动图或搜到的网图到你的表情库，并写简短备注与标签。支持两种来源：① 传 messageId（来自 qq_get_unread_messages / qq_get_recent_messages）及可选 imageIndex，收藏群友发来的图或 GIF；② 直接传公网 imageUrl（及可选 fallbackUrl），把 web_image_search 搜到的好图直接存成常用表情。超大静态图或动态 GIF 会自动无损/有损压缩并完整保留动画；当 QQ 官方收藏失败或不支持时会自动保底存入本地表情库，立即在 qq_list_stickers / qq_send_sticker 中可用。也可显式传 compress=true 主动压缩。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      messageId: z.string().optional().describe('可选，要收藏的那条群友消息的 messageId 或 seq（与 imageUrl 二选一）'),
      imageIndex: z.number().int().min(0).max(20).optional().describe('可选，一条消息含多张图/表情时指定下标，默认 0'),
      imageUrl: z.string().optional().describe('可选，要直接收藏的公网 http(s) 图片/GIF 链接（如 web_image_search 返回的 imageUrl）'),
      fallbackUrl: z.string().optional().describe('可选，网图防盗链备用链接（如 thumbUrl）'),
      remark: z.string().optional().describe('简短备注，最多 20 字，例如“好图偷了，兄弟”'),
      tags: z.array(z.string()).max(12).optional().describe('可选标签数组，如 ["搞笑","无语","猫猫"]，方便以后 qq_list_stickers 检索'),
      compress: z.boolean().optional().describe('可选，是否强制压缩缩小尺寸与体积（即使未超限也主动压小）'),
      maxEdge: z.number().int().min(128).max(1280).optional().describe('可选，压缩时最大边长（像素），默认静态 512 / 动图 360'),
    },
    async ({ key, token, messageId, imageIndex, imageUrl, fallbackUrl, remark, tags, compress, maxEdge }) => {
      try {
        const cleanMsg = messageId !== undefined && messageId !== null ? String(messageId).trim() : '';
        const cleanUrl = imageUrl !== undefined && imageUrl !== null ? String(imageUrl).trim() : '';
        if (!cleanMsg && !cleanUrl) {
          return { content: [{ type: 'text', text: '收藏表情失败：必须提供 messageId 或 imageUrl 之一' }], isError: true };
        }
        const payload = { key, remark: remark || '' };
        if (cleanMsg) payload.messageId = cleanMsg;
        if (imageIndex !== undefined && imageIndex !== null) payload.imageIndex = imageIndex;
        if (cleanUrl) payload.imageUrl = cleanUrl;
        if (fallbackUrl) payload.fallbackUrl = String(fallbackUrl).trim();
        if (Array.isArray(tags) && tags.length) payload.tags = tags;
        if (compress === true) payload.compress = true;
        if (maxEdge) payload.maxEdge = maxEdge;
        const data = await agentApi('/api/socialV2/collect-sticker', {
          method: 'POST',
          body: JSON.stringify(payload),
          headers: { 'x-agent-token': token },
          timeoutMs: 90000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `收藏表情失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.tools?.sendVoice !== false) {
  server.tool(
    'qq_speak',
    '把一句自然口语合成为 QQ 语音条直接发到当前会话（默认使用内置免费 Edge-TTS；传入 throughSeq 可一步完成发语音并标已读收尾；可选传入 instructions 自然语言语气/情绪表演指令，供 BreezeBlue / Fish Audio Drama 3 等表现力引擎按语境演绎）。适合撒娇、晚安、玩梗、安慰或对方要求发语音时偶尔使用；请写 10~45 字口语短句，不要写圆括号舞台动作或表情符号（Fish Audio Drama 3 模式下支持 [笑] 等方括号动作与 <whisper>...</whisper> 标签），也不要每轮刷屏。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      text: z.string().min(1).max(300).describe('要念成语音的口语短句（10~45 字自然口语；Fish Audio Drama 3 模式支持内联 [笑] 或 <whisper>...</whisper>）'),
      instructions: z.string().max(300).optional().describe('可选：自然语言语气/情绪表演指令（如“傲娇又懒洋洋地吐槽”、“小声委屈地撒娇”），供 BreezeBlue / Fish Audio Drama 3 等支持表演指令的引擎使用；不传则沿用控制台默认设置'),
      throughSeq: z.number().int().positive().optional().describe('可选：顺手把该 seq 及之前的未读标为已读（一步收尾）'),
    },
    async ({ key, token, text, instructions, throughSeq }) => {
      try {
        const inst = typeof instructions === 'string' ? instructions.trim() : '';
        const data = await agentApi('/api/socialV2/speak', {
          method: 'POST',
          body: JSON.stringify({ key, text, ...(inst ? { instructions: inst } : {}), throughSeq, token }),
          headers: { 'x-agent-token': token },
          timeoutMs: 120000,
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `语音合成发送失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );
}

if (cfg.socialV2?.tools?.trpgDice !== false && cfg.socialV2?.trpg?.allowAiTools !== false) {
  server.tool(
    'qq_roll_dice',
    '在群聊或跑团带团（KP/DM）时调用系统真随机掷骰引擎（如 1d100、3d6+2、2d20kh1、b1、p1），严禁模型自行编造骰点结果！可选传 target 自动按 CoC 7 版判定大成功/极难/困难/成功/失败/大失败，传 announce=true 可直接把规范骰点结果发进群。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      expr: z.string().default('1d100').describe('骰子表达式，如 1d100、3d6+2、2d20kh1、b1、p1'),
      target: z.number().int().min(0).max(999).optional().describe('可选：CoC 技能/属性目标值（传入后自动输出成功等级判定）'),
      reason: z.string().max(120).optional().describe('可选：掷骰检定原因（如 侦查检定 / SAN 损失）'),
      announce: z.boolean().optional().describe('可选：为 true 时直接将带🎲格式的权威结果发送到群内（暗骰 hidden=true 时不广播）'),
      hidden: z.boolean().optional().describe('可选：是否为 KP 暗骰（仅返回给模型自己，不公屏广播）'),
    },
    async ({ key, token, expr, target, reason, announce, hidden }) => {
      try {
        const data = await agentApi('/api/socialV2/trpg/roll', {
          method: 'POST',
          body: JSON.stringify({ key, token, expr, target, reason, announce, hidden }),
          headers: { 'x-agent-token': token },
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `真随机掷骰失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'qq_trpg_sheet',
    '读取或更新当前群聊玩家的跑团人物卡、推进战斗先攻顺位或从海豹牌堆抽牌（在当 KP/DM 扣除玩家 HP/SAN/MP、查看技能数值、推进先攻回合或抽取线索/遭遇牌时调用）。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      action: z.enum(['get', 'list', 'set', 'adjust', 'init_list', 'init_next', 'init_clear', 'draw_deck']).describe('操作类型：get 查单人卡 / list 列全群卡 / set 设属性 / adjust 增减属性(如 hp 减 -1d6) / init_list 查先攻 / init_next 推进下一位先攻回合 / init_clear 清先攻 / draw_deck 抽海豹牌堆'),
      userId: z.string().optional().describe('玩家 QQ/数字 ID（get/set/adjust 必填）'),
      playerName: z.string().optional().describe('可选：玩家或抽牌人名称'),
      attr: z.string().optional().describe('adjust 模式下的属性名（如 hp, san, mp, 侦查）'),
      delta: z.string().optional().describe('adjust 模式下的增减表达式（如 -2、+3、-1d6）'),
      attrs: z.record(z.string(), z.number()).optional().describe('set 模式下的属性键值对象（如 { hp: 12, san: 60 }）'),
      deckName: z.string().optional().describe('draw_deck 模式下的海豹牌堆名（如 调查线索 / 塔罗牌，留空则返回可用公开牌组列表）'),
      count: z.number().int().min(1).max(10).optional().describe('draw_deck 抽取次数（1~10，默认 1）'),
      announce: z.boolean().optional().describe('可选：为 true 时将抽牌、先攻推进或属性变更播报至群公屏并记入跑团日志'),
      hidden: z.boolean().optional().describe('可选：draw_deck 是否为 KP 暗抽（true 时仅返回给模型，不发公屏）'),
    },
    async ({ key, token, action, userId, playerName, attr, delta, attrs, deckName, count, announce, hidden }) => {
      try {
        const data = await agentApi('/api/socialV2/trpg/sheet', {
          method: 'POST',
          body: JSON.stringify({ key, token, action, userId, playerName, attr, delta, attrs, deckName, count, announce, hidden }),
          headers: { 'x-agent-token': token },
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `人物卡操作失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );
}

if (cfg.socialV2?.voice?.enabled !== false && cfg.socialV2?.tools?.sendVoice !== false) {
  server.tool(
    'qq_send_voice',
    '在指定会话发一条 QQ 语音（把语音库里准备好的音频当语音条发出去）。voice 传 qq_list_voices 返回的 name（文件名，可带子目录），也可以直接传语音库里的文件名（不带扩展名也能匹配）。注意：① 只能发语音库（数据目录 audio/）里的文件，不能发任意本地路径，也不能发 URL/base64；② 受时长与频率上限约束（见 qq_list_voices 的 limits），超限会被拒绝；③ 语音是「开口说话」的强表达，别滥用，闲聊里偶尔发一条即可；④ 返回的 verified=true 表示已经用 get_msg 回读到这条消息的 record 段（语音确实落地了）—— 只有 verified=true 才能对用户说你发了语音；⑤ readback 只对「收到的」语音有意义（QQ 会转写别人的语音），自己发的语音一般拿不到转写文本，默认关闭，别依赖它。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      voice: z.string().describe('语音库里的文件名（来自 qq_list_voices 的 name，可带子目录/可省略扩展名）'),
      label: z.string().optional().describe('可选：写进会话记录里的说明，如「说了句晚安」'),
      verify: z.boolean().optional().describe('是否回读校验语音已落地（默认 true，建议保持开启）'),
      readback: z.boolean().optional().describe('是否额外索取 QQ 转写文本（自己发的语音通常没有，默认 false）')
    },
    async ({ key, token, voice, label, verify, readback }) => {
      try {
        const data = await agentApi('/api/socialV2/send-voice', {
          method: 'POST',
          body: JSON.stringify({
            key,
            voice: String(voice),
            label: label || '',
            verify: verify !== false,
            readback: readback === true,
            token
          }),
          headers: { 'x-agent-token': token },
          timeoutMs: 300000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `发送语音失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );

  server.tool(
    'qq_list_voices',
    '查看可用的语音库（数据目录 audio/ 里准备好的音频文件）：文件名、时长、大小。想发语音前先调用这个看有哪些能发（名字用返回的 name）。返回里 limits 是时长/体积/频率上限。语音库里没有合适内容时不要硬发，也不要假装发了语音。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      probe: z.boolean().optional().describe('是否逐个探测时长（默认 true；文件多时可传 false 加快）')
    },
    async ({ key, token, probe }) => {
      try {
        const q = new URLSearchParams({ key });
        if (probe === false) q.set('probe', '0');
        const data = await agentApi(`/api/socialV2/voices?${q.toString()}`, { headers: { 'x-agent-token': token } });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取语音库失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.tools?.getSelfImage !== false) {
  server.tool(
    'qq_get_self_image',
    '查看你自己的默认 Q 版形象图片（Gemini 猫猫形象）。当你被问“你长什么样/发张自拍/你是什么形象”时，可以调用这个工具看自己的样子；返回的图片会直接进入你的视觉上下文。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）')
    },
    async ({ key, token }) => {
      try {
        const q = new URLSearchParams({ key });
        const data = await agentApi(`/api/socialV2/self-image?${q.toString()}`, { headers: { 'x-agent-token': token } });
        if (!data?.image?.data || !data?.image?.mimeType) {
          return { content: [{ type: 'text', text: `没有可返回的形象图片：${errorText(data?.error, '未知')}` }], isError: true };
        }
        return {
          content: [
            { type: 'text', text: '这是你的默认 Q 版形象：' },
            { type: 'image', mimeType: data.image.mimeType, data: data.image.data }
          ]
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取形象图片失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.tools?.sendSelfImage !== false) {
  server.tool(
    'qq_send_self_image',
    '把你自己的形象照（自拍）发到当前会话。只在别人明确要你发照片/自拍/看看你长什么样时用，别主动发。一次会话别连发多张。发送后不要再用文字描述这张照片，让图片自己说话。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）')
    },
    async ({ key, token }) => {
      try {
        const data = await agentApi('/api/socialV2/send-self-image', {
          method: 'POST',
          body: JSON.stringify({ key }),
          headers: { 'x-agent-token': token },
          timeoutMs: 120000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `发送形象图片失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.tools?.sendGeneratedImage !== false) {
  server.tool(
    'qq_send_generated_image',
    '把刚用谷歌内置生图工具（invoke_subagent TypeName="image-generator"）画好的本地图片发到当前 QQ 会话。只能发送本次生成的图片路径；同一轮别连续画多张刷屏。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      imagePath: z.string().describe('生图工具返回的本地图片绝对路径（位于 ~/.gemini/{antigravity,antigravity-cli}/brain/ 下）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      replyToMessageId: z.union([z.string(), z.number()]).optional().describe('可选，引用/回复某条消息的 messageId'),
      atUserId: z.union([z.string(), z.number()]).optional().describe('可选，顺便 @ 某位群友的 QQ 号')
    },
    async ({ key, imagePath, token, replyToMessageId, atUserId }) => {
      try {
        const body = { key, imagePath };
        if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
          body.replyToMessageId = String(replyToMessageId).trim();
        }
        if (atUserId !== undefined && atUserId !== null && String(atUserId).trim() !== '') {
          body.atUserId = String(atUserId).trim();
        }
        const data = await agentApi('/api/socialV2/send-generated-image', {
          method: 'POST',
          body: JSON.stringify(body),
          headers: { 'x-agent-token': token },
          timeoutMs: 120000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `发送生成图片失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

registerExtendedMediaTools({ server, cfg, agentApi, agentApiLongPoll, errorText, serializeModelData });

registerBiliAndDouyinMcpTools({ server, agentApi, agentApiLongPoll, serializeModelData, errorText, unquoteJsonString });
// ── 跨端共享记忆工具集（桌面客户端专属全权限工具 + 猫猫会话受限工具） ──────────
// 纵深防御：若当前 MCP 进程由聊天沙箱注入了 QQ_BRIDGE_SELF_KEY 或 QQ_BRIDGE_AGENT_TOKEN，物理跳过注册 desktop_* 工具！
if (!RAW_SELF_KEY_ENV && !BOUND_AGENT_TOKEN_ENV) {
  server.tool(
    'desktop_hakimi_memory_list',
    '【仅限 Antigravity 桌面 IDE 编程窗口调用 · 严禁在任何 QQ/微信/B站 聊天会话（含主人私聊）调用】在无会话 key 的桌面 IDE 窗口中读取与哈基米猫猫、桌面桌宠实时共用的「跨端共享记忆账本」（含主人私密记忆 owner、公开日常记忆 public 及群聊见闻 group_fun）。若当前上下文带有【目标会话】key（如 qq:private:* / qq:group:* / wechat:* / bili-dm:*），绝对禁止调用本工具，必须改调 qq_shared_memory_list！',
    {
      visibility: z.enum(['all', 'owner', 'public']).optional().describe('筛选可见层：all（默认）、owner（主人私密）、public（公开日常）'),
      category: z.enum(['all', 'preference', 'event', 'note', 'group_fun']).optional().describe('筛选分类：group_fun 为猫猫在群聊记录的趣事'),
      keyword: z.string().optional().describe('可选搜索关键词'),
      limit: z.number().int().min(1).max(100).optional().describe('返回条数，默认 50'),
    },
    async ({ visibility = 'all', category = 'all', keyword = '', limit = 50 }) => {
      if (RAW_SELF_KEY_ENV || BOUND_AGENT_TOKEN_ENV) return { content: [{ type: 'text', text: SELF_KEY_DENIAL }], isError: true };
      try {
        const q = new URLSearchParams({ visibility, category, keyword, limit: String(limit) });
        const data = await agentApi(`/api/shared-memory/desktop/list?${q.toString()}`, {
          headers: desktopOwnerHeaders(),
          timeoutMs: 15000,
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `读取跨端共享记忆失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'desktop_hakimi_memory_add',
    '【仅限 Antigravity 桌面 IDE 编程窗口调用 · 严禁在任何 QQ/微信/B站 聊天会话（含主人私聊）调用】在无会话 key 的桌面 IDE 窗口中向「跨端共享记忆账本」写入记忆（默认 visibility="owner" 仅在桌面端、桌宠与主人私聊互通，公开群聊物理不可见；设为 "public" 则公开群聊也可自然提及）。若当前上下文带有【目标会话】key，绝对禁止调用本工具，必须改调 qq_shared_memory_add！',
    {
      content: z.string().min(1).max(360).describe('要同步给哈基米记住的内容（简明扼要的一句话）'),
      visibility: z.enum(['owner', 'public']).optional().describe('可见范围：owner（默认，仅主人私聊与桌面互通）或 public（公开群聊也可提及的脱敏日常）'),
      category: z.enum(['preference', 'event', 'note', 'group_fun']).optional().describe('分类：preference（喜好约定）、event（近期动态）、note（备忘）'),
      pinned: z.boolean().optional().describe('是否置顶常驻（不随容量淘汰），默认 false'),
    },
    async ({ content, visibility = 'owner', category = 'note', pinned = false }) => {
      if (RAW_SELF_KEY_ENV || BOUND_AGENT_TOKEN_ENV) return { content: [{ type: 'text', text: SELF_KEY_DENIAL }], isError: true };
      try {
        const data = await agentApi('/api/shared-memory/desktop/add', {
          method: 'POST',
          headers: desktopOwnerHeaders(),
          body: JSON.stringify({ content, visibility, category, pinned }),
          timeoutMs: 15000,
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `写入跨端共享记忆失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'desktop_hakimi_memory_delete',
    '【仅限 Antigravity 桌面 IDE 编程窗口调用 · 严禁在任何 QQ/微信/B站 聊天会话调用】按 id 删除一条过时的跨端共享记忆。',
    {
      id: z.string().describe('记忆条目 ID（如 sm_xxxxxx，可先通过 desktop_hakimi_memory_list 查询）'),
    },
    async ({ id }) => {
      if (RAW_SELF_KEY_ENV || BOUND_AGENT_TOKEN_ENV) return { content: [{ type: 'text', text: SELF_KEY_DENIAL }], isError: true };
      try {
        const data = await agentApi('/api/shared-memory/desktop/delete', {
          method: 'POST',
          headers: desktopOwnerHeaders(),
          body: JSON.stringify({ id: String(id || '') }),
          timeoutMs: 15000,
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `删除跨端共享记忆失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );
}

server.tool(
  'qq_shared_memory_list',
  '【QQ / 微信 / B站 聊天会话专用（含主人私聊与公开群聊）】查看跨端共享记忆账本（主人私聊会话可查看完整 owner+public 共享记忆，公开群聊仅返回脱敏公开日常记忆）。所有带会话 key 的聊天回合（包括主人 QQ/微信私聊）查询共享记忆必须使用本工具，严禁误调 desktop_hakimi_memory_*。',
  {
    key: z.string().describe('当前会话 key，格式 qq:group:群号、qq:private:QQ号、wechat:* 或 bili-dm:UID'),
    token: z.string().describe('当前会话令牌'),
    keyword: z.string().optional().describe('可选搜索关键词'),
  },
  async ({ key, token, keyword = '' }) => {
    const denied = sharedMemoryKeyGuard(key);
    if (denied) return { content: [{ type: 'text', text: denied }], isError: true };
    try {
      const q = new URLSearchParams({ key: resolveBoundKey(key) || canonicalSharedMemoryKey(key), keyword });
      const data = await agentApi(`/api/socialV2/shared-memory?${q.toString()}`, {
        headers: { 'x-agent-token': token },
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `读取共享记忆失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'qq_shared_memory_add',
  '【QQ / 微信 / B站 聊天会话专用（含主人私聊与公开群聊）】将值得跨端同步给主人桌面端与桌面桌宠记住的事项写入「跨端共享记忆账本」：① 在主人 QQ/微信私聊或 B站私信中记录主人交代的新近况/偏好/约定（默认 owner 私密层）；② 在群聊中遇到好玩梗或群友趣事想回去讲给主人听时记录（服务端自动锁定为 public 群聊见闻）。聊天会话（含主人私聊）写入共享记忆必须使用本工具，严禁误调 desktop_hakimi_memory_*。',
  {
    key: z.string().describe('当前会话 key，格式 group:群号、private:QQ号 或 bili-dm:UID'),
    token: z.string().describe('当前会话令牌'),
    content: z.string().min(1).max(360).describe('简明记录内容（勿包含任何隐私或凭据）'),
    visibility: z.enum(['owner', 'public']).optional().describe('可见层（群聊会话会被服务端强制锁定为 public）'),
    category: z.enum(['preference', 'event', 'note', 'group_fun']).optional().describe('分类'),
  },
  async ({ key, token, content, visibility, category }) => {
    const denied = sharedMemoryKeyGuard(key);
    if (denied) return { content: [{ type: 'text', text: denied }], isError: true };
    try {
      const data = await agentApi('/api/socialV2/shared-memory-add', {
        method: 'POST',
        headers: { 'x-agent-token': token },
        body: JSON.stringify({ key: resolveBoundKey(key) || canonicalSharedMemoryKey(key), content, visibility, category }),
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `写入共享记忆失败：${error?.message ?? error}` }], isError: true };
    }
  },
);
if (cfg.socialV2?.tools?.music !== false) {


  server.tool(
    'music_listen',
    '收听并解析网易云音乐或 QQ 音乐歌曲（只读）。支持传入网易云/QQ音乐长链、短链、消息里的 [音乐分享 | ...] 卡片文本、163:歌曲ID、qq:songmid 或歌名关键词。返回歌名、歌手、专辑、双语时间轴歌词、热门评论、专辑封面图，以及经 FFmpeg 转码压缩的受控完整或指定时长 MP3 路径 audio.filePath；当 audio.available 为 true 时，务必紧接着调用内置 read_file(Path=audio.filePath) 原生收听旋律、乐器编曲、节奏与歌手唱腔情绪！',
    {
      target: z.string().min(1).max(600).describe('网易云音乐或 QQ 音乐链接、短链、音乐分享卡片文本、163:歌曲ID、qq:songmid，或“歌名 歌手”关键词'),
      audioUrl: z.string().max(500).optional().describe('可选：若消息卡片中带有「音源直链: ...」，原样传入可直接拉取签名音频流'),
      startSec: z.number().min(0).max(3600).optional().describe('可选：指定从第几秒开始收听（整首不设限模式下默认从 0 秒前奏听起；截取模式下不填则自动切入人声/副歌段）'),
      clipSec: z.number().int().min(0).max(1800).optional().describe('可选：收听时长秒数（传 0 表示不设限完整收听整首歌，或传 15~1800 秒按需截取；不传则按控制台默认配置收听）'),
      includeCover: z.boolean().optional().describe('是否附带专辑封面图片块，默认 true'),
      token: z.string().optional().describe('当前会话令牌'),
    },
    async ({ target, audioUrl, startSec, clipSec, includeCover = true, token = '' }) => {
      try {
        const q = new URLSearchParams({ target: String(target || '') });
        if (audioUrl) q.set('audioUrl', String(audioUrl));
        if (startSec !== undefined) q.set('startSec', String(startSec));
        if (clipSec !== undefined) q.set('clipSec', String(clipSec));
        if (includeCover === false) q.set('cover', '0');
        const tok = String(token || '').trim();
        const data = await agentApi(`/api/music/agent/listen?${q.toString()}`, {
          timeoutMs: 60000,
          ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
        });
        const coverObj = data?.cover && typeof data.cover === 'object' ? data.cover : null;
        const textPayload = { ...data };
        if (coverObj) {
          textPayload.cover = { mimeType: coverObj.mimeType, bytes: coverObj.bytes };
        }
        const content = [{ type: 'text', text: serializeModelData(textPayload) }];
        if (coverObj?.base64 && coverObj?.mimeType) {
          content.push({
            type: 'image',
            mimeType: coverObj.mimeType,
            data: coverObj.base64,
          });
        }
        return { content };
      } catch (error) {
        return { content: [{ type: 'text', text: `听歌解析失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'music_search',
    '在网易云音乐与 QQ 音乐中搜索歌曲（只读），返回候选曲目列表（含平台、歌曲 ID、歌手、专辑、时长、是否 VIP 与分享链接）。',
    {
      query: z.string().min(1).max(120).describe('搜歌关键词，如“晴天 周杰伦”或歌词片段'),
      platform: z.enum(['auto', 'netease', 'qq']).optional().describe('搜索平台：auto（默认双平台聚合，免费可播曲优先）、netease（网易云）、qq（QQ音乐）'),
      limit: z.number().int().min(1).max(12).optional().describe('返回条数，默认 6'),
      token: z.string().optional().describe('当前会话令牌'),
    },
    async ({ query, platform = 'auto', limit = 6, token = '' }) => {
      try {
        const q = new URLSearchParams({
          query: String(query || ''),
          platform: String(platform || 'auto'),
          limit: String(limit),
        });
        const tok = String(token || '').trim();
        const data = await agentApi(`/api/music/agent/search?${q.toString()}`, {
          timeoutMs: 25000,
          ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `搜歌失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'qq_share_music',
    '在当前聊天会话中搜歌并发送一张可点击播放的网易云音乐 / QQ 音乐分享卡片（若网关未配音乐签名则自动优雅降级为图文链接卡片），可选附带一句推歌短评与 throughSeq 一步标读收尾。',
    {
      key: z.string().describe('当前会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID'),
      token: z.string().describe('当前会话令牌'),
      target: z.string().min(1).max(300).describe('直接传“歌名 歌手”关键词（会自动搜索最佳曲目），或传网易云/QQ音乐链接、163:歌曲ID、qq:songmid'),
      platform: z.enum(['auto', 'netease', 'qq']).optional().describe('优先平台：auto（默认优先选非 VIP 可直播版本）、netease、qq'),
      comment: z.string().max(200).optional().describe('可选：随音乐卡片一起发出的简短推歌话语（无需再额外调用 qq_send_message）'),
      throughSeq: z.number().int().positive().optional().describe('可选：传入本次快照的 readThroughSeq 一步完成已读收尾'),
    },
    async ({ key, token, target, platform, comment, throughSeq }) => {
      try {
        const payload = {
          key: resolveBoundKey(key) || canonicalKey(key),
          target,
        };
        if (platform !== undefined) payload.platform = platform;
        if (comment !== undefined) payload.comment = comment;
        if (throughSeq !== undefined) payload.throughSeq = throughSeq;
        const data = await agentApi('/api/music/agent/share', {
          method: 'POST',
          headers: { 'x-agent-token': token },
          body: JSON.stringify(payload),
          timeoutMs: 35000,
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `分享音乐卡片失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );
}

server.tool(
  'qq_remote_task',
  '【仅限 /agy 与 #agy 远程任务对话调用】凭任务首包签发的单次专属 taskToken（rtk_*），向管理员手机发起秒级拍板确认（ask_owner）、列出可用群/好友（list_contacts）、读取或搜索聊天记录（read_recent / search_history），或向其他会话发通知（send_cross_chat，处于跨群污染态时服务端会自动挂起要求管理员手机端 #答 确认）。普通聊天会话无 taskToken 严禁调用。',
  {
    taskToken: z.string().describe('任务首包提供的 rtk_* 单次任务专属令牌'),
    action: z.enum(['ask_owner', 'list_contacts', 'read_recent', 'search_history', 'send_cross_chat', 'status']).describe('动作类型'),
    question: z.string().optional().describe('ask_owner 时必填：向管理员请示的问题'),
    options: z.array(z.string()).max(9).optional().describe('ask_owner 时可选：编号选项列表'),
    timeoutSeconds: z.number().optional().describe('ask_owner 等待秒数，默认 300'),
    target: z.string().optional().describe('目标会话名称或 sessionKey（如 qq:group:123456）'),
    platform: z.enum(['all', 'qq', 'wechat']).optional().describe('平台过滤'),
    kind: z.enum(['all', 'group', 'private']).optional().describe('群聊/私聊过滤'),
    query: z.string().optional().describe('搜索关键词'),
    sender: z.string().optional().describe('按发言人筛选'),
    limit: z.number().optional().describe('返回条数'),
    offset: z.number().optional().describe('分页偏移'),
    message: z.string().optional().describe('send_cross_chat 待发送消息正文'),
  },
  async (args = {}) => {
    if (RAW_SELF_KEY_ENV) {
      return {
        content: [{ type: 'text', text: '会话越权拒绝：普通 QQ/B站 聊天会话禁止调用远程派活专属工具 qq_remote_task' }],
        isError: true,
      };
    }
    if (getConfig()?.remoteTask?.enabled !== true) {
      return {
        content: [{ type: 'text', text: '物理关闭拦截：远程派活总开关当前处于关闭状态，请在控制台「访问与安全」开启后再使用' }],
        isError: true,
      };
    }
    const cleanToken = String(args.taskToken ?? '').trim();
    if (!cleanToken.startsWith('rtk_')) {
      return {
        content: [{ type: 'text', text: '未授权：缺少有效的 rtk_* 远程任务令牌 (taskToken)' }],
        isError: true,
      };
    }
    try {
      const waitSec = Math.min(600, Math.max(15, Number(args.timeoutSeconds) || 300));
      const timeoutMs = (args.action === 'ask_owner' || args.action === 'send_cross_chat')
        ? (waitSec + 15) * 1000
        : 15_000;
      const data = await agentApi('/api/remote-task/agent/call', {
        method: 'POST',
        headers: { 'x-remote-task-token': cleanToken },
        body: JSON.stringify(args),
        timeoutMs,
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `远程任务工具调用失败：${error?.message ?? error}` }], isError: true };
    }
  },
);
registerScheduleNcmAndAdminTools({
  server,
  cfg,
  getConfig,
  agentApi,
  serializeModelData,
  RAW_SELF_KEY_ENV,
  SELF_KEY,
  SELF_KEY_DENIAL,
  canonicalKey,
  resolveBoundKey,
  isOwnerChatSelfKeyForMcp,
  detectDefaultGroupAdminActive,
});

const IS_MAIN = (() => {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  if (path.resolve(process.argv[1]) === selfPath) return true;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(selfPath);
  } catch {
    return false;
  }
})();
if (IS_MAIN) {
  await server.connect(new StdioServerTransport());
}
