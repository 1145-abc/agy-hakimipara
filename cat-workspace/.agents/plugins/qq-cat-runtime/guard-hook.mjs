#!/usr/bin/env node
/**
 * QQ 猫猫工作区与客户端会话 PreToolUse 安全守卫（fail-closed）
 *
 * 仅放行：
 * 1. OneBot 聊天与安全搜索 MCP 工具（onebot / onebot-host / web-search-safe，含 qq-cat-runtime_ 与 agy-hakimipara_ 前缀）
 * 2. 只读联网搜索与回合控制内置工具（search_web / finish / wait）
 * 3. 内置生图工具（generate_image / image-generator 子代理及受限的会话树内子代理 send_message 通信）
 * 4. view_file / read_file 仅限读取 .gemini/{antigravity,antigravity-cli,antigravity-ide}/mcp/ 白名单 schema 或当前会话媒体图片/默认主设图
 *
 * 其余任何本机命令执行、文件读写、浏览器操控、子代理调度一律硬拒绝（deny），
 * 防止群聊中的提示词注入操控宿主机。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ALLOWED_MCP_SERVERS = new Set([
  'onebot',
  'onebot-host',
  'web-search-safe',
  'qq-cat-runtime_onebot',
  'qq-cat-runtime_onebot-host',
  'qq-cat-runtime_web-search-safe',
  'agy-hakimipara_onebot',
  'agy-hakimipara_onebot-host',
  'agy-hakimipara_web-search-safe',
  'antigravity-qq-cat_onebot',
  'antigravity-qq-cat_onebot-host',
  'antigravity-qq-cat_web-search-safe',
]);

const ALLOWED_TOOL_PREFIXES = [
  'mcp_onebot_',
  'mcp__onebot__',
  'mcp_onebot-host_',
  'mcp__onebot-host__',
  'mcp_web-search-safe_',
  'mcp__web-search-safe__',
  'mcp_qq-cat-runtime_onebot_',
  'mcp__qq-cat-runtime_onebot__',
  'mcp_qq-cat-runtime_onebot-host_',
  'mcp__qq-cat-runtime_onebot-host__',
  'mcp_qq-cat-runtime_web-search-safe_',
  'mcp__qq-cat-runtime_web-search-safe__',
  'mcp_agy-hakimipara_onebot_',
  'mcp__agy-hakimipara_onebot__',
  'mcp_agy-hakimipara_onebot-host_',
  'mcp__agy-hakimipara_onebot-host__',
  'mcp_agy-hakimipara_web-search-safe_',
  'mcp__agy-hakimipara_web-search-safe__',
  'mcp_antigravity-qq-cat_onebot_',
  'mcp__antigravity-qq-cat_onebot__',
  'mcp_antigravity-qq-cat_onebot-host_',
  'mcp__antigravity-qq-cat_onebot-host__',
  'mcp_antigravity-qq-cat_web-search-safe_',
  'mcp__antigravity-qq-cat_web-search-safe__',
  'qq_',
  'bili_',
  'douyin_',
  'music_',
  'ncm_',
];

const ALLOWED_EXACT_TOOLS = new Set([
  'search_web',
  'finish',
  'wait',
]);

const PRODUCT_DIRS = ['antigravity-cli', 'antigravity', 'antigravity-ide'];
const PLUGIN_PACKAGE_DIRS = ['agy-hakimipara', 'qq-cat-runtime', 'antigravity-qq-cat'];

const __filename = fileURLToPath(import.meta.url);
const REPO_ASSETS_DIR = path.resolve(path.dirname(__filename), '..', '..', '..', '..', 'assets');
const ALLOWED_GEN_IMG_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;
const ALLOWED_CAT_AVATAR_FILE_RE = /^cat-avatar\.(png|jpe?g|webp)$/i;

function isWithinDir(baseDir, targetPath) {
  const rel = path.relative(baseDir, targetPath);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function getBrainRoots() {
  const home = os.homedir();
  return PRODUCT_DIRS.map((d) => path.resolve(home, '.gemini', d, 'brain'));
}

function getMcpRoots() {
  const home = os.homedir();
  return PRODUCT_DIRS.map((d) => path.resolve(home, '.gemini', d, 'mcp'));
}

function parseSafeConversationId(raw) {
  const s = String(raw || '').trim();
  return /^[0-9a-z_-]{3,80}$/i.test(s) ? s.toLowerCase() : '';
}

function isBrainPathWithinCurrentConv(brainRoot, candidate, currentConvId) {
  if (!currentConvId) return false;
  const rel = path.relative(brainRoot, candidate);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  const posixRel = rel.replace(/\\/g, '/');
  const firstSeg = posixRel.split('/')[0] || '';
  return Boolean(firstSeg) && firstSeg.toLowerCase() === currentConvId;
}

function getCandidateHomes() {
  const homes = [];
  const pushHome = (raw) => {
    const s = String(raw || '').trim();
    if (s) homes.push(path.resolve(s));
  };
  pushHome(os.homedir());
  pushHome(process.env.QQ_CAT_REAL_HOME);
  try {
    pushHome(os.userInfo()?.homedir);
  } catch {}
  return [...new Set(homes)];
}

function getCandidateDataDirs() {
  const dirs = [];
  const envData = String(process.env.QQ_CAT_DATA_DIR || '').trim();
  if (envData) dirs.push(path.resolve(envData));
  for (const home of getCandidateHomes()) {
    try {
      const ptrFile = path.join(home, '.gemini', 'agy-hakimipara-datadir.json');
      if (fs.existsSync(ptrFile)) {
        const parsed = JSON.parse(fs.readFileSync(ptrFile, 'utf8').replace(/^\uFEFF/, ''));
        const dd = String(parsed?.dataDir || '').trim();
        if (dd) dirs.push(path.resolve(dd));
      }
    } catch {}
    dirs.push(path.resolve(home, '.gemini', 'agy-hakimipara'));
  }
  dirs.push(path.resolve(path.dirname(__filename), '..', '..', '..', '..'));
  return [...new Set(dirs)];
}

function getAllowedStateSubdirs(subdir) {
  const dirs = getCandidateDataDirs().map((d) => path.resolve(d, 'state', subdir));
  const expanded = [];
  for (const d of dirs) {
    expanded.push(d);
    try {
      if (fs.existsSync(d)) expanded.push(fs.realpathSync(d));
    } catch {}
  }
  return [...new Set(expanded)];
}

function discoverCodeRootAssetsFromMcpConfig() {
  const out = [];
  try {
    const mcpCfgPath = path.join(path.dirname(__filename), 'mcp_config.json');
    if (!fs.existsSync(mcpCfgPath)) return out;
    const parsed = JSON.parse(fs.readFileSync(mcpCfgPath, 'utf8').replace(/^\uFEFF/, ''));
    const servers = parsed?.mcpServers;
    if (!servers || typeof servers !== 'object') return out;
    for (const srv of Object.values(servers)) {
      if (!srv || typeof srv !== 'object') continue;
      const envCode = String(srv?.env?.QQ_CAT_CODE_DIR || '').trim();
      if (envCode) out.push(path.resolve(envCode, 'assets'));
      const argsList = Array.isArray(srv.args) ? srv.args : [];
      for (const arg of argsList) {
        const s = String(arg || '').trim();
        if (s && /[\\/]src[\\/]mcp-[a-z0-9_-]+\.js$/i.test(s)) {
          out.push(path.resolve(path.dirname(s), '..', 'assets'));
        }
      }
    }
  } catch {}
  return out;
}

function getAllowedAssetDirs() {
  const dirs = [REPO_ASSETS_DIR];
  const envCode = String(process.env.QQ_CAT_CODE_DIR || '').trim();
  if (envCode) dirs.push(path.resolve(envCode, 'assets'));
  dirs.push(...discoverCodeRootAssetsFromMcpConfig());
  for (const dataDir of getCandidateDataDirs()) {
    dirs.push(path.resolve(dataDir, 'assets'));
  }
  for (const home of getCandidateHomes()) {
    for (const pkg of PLUGIN_PACKAGE_DIRS) {
      dirs.push(path.resolve(home, '.gemini', 'config', 'plugins', pkg, 'assets'));
    }
  }
  const expanded = [];
  for (const d of dirs) {
    expanded.push(d);
    try {
      if (fs.existsSync(d)) expanded.push(fs.realpathSync(d));
    } catch {}
  }
  return [...new Set(expanded)];
}

function isDirectChildInAnyDir(dirs, candidate) {
  return dirs.some((baseDir) => {
    const rel = path.relative(baseDir, candidate);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
    return !rel.includes('/') && !rel.includes('\\');
  });
}

function normalizeLocalPathOrFileUrl(rawPath) {
  if (typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0')) return '';
  if (/^file:[\\/]{2}/i.test(trimmed)) {
    try {
      const converted = fileURLToPath(trimmed);
      return converted && !converted.includes('\0') ? converted : '';
    } catch {
      return '';
    }
  }
  return trimmed;
}

function isAllowedCatAvatarFile(candidate) {
  const base = path.basename(candidate);
  if (!ALLOWED_CAT_AVATAR_FILE_RE.test(base)) return false;
  return isDirectChildInAnyDir(getAllowedAssetDirs(), candidate);
}

function isAllowedStudioRefImagePath(rawPath) {
  const trimmed = normalizeLocalPathOrFileUrl(rawPath);
  if (!trimmed) return false;
  const resolved = path.resolve(trimmed);
  if (!ALLOWED_GEN_IMG_EXT_RE.test(resolved)) return false;
  const refImageDirs = getAllowedStateSubdirs('ref-images');
  const check = (candidate) => {
    if (!ALLOWED_GEN_IMG_EXT_RE.test(candidate)) return false;
    return isDirectChildInAnyDir(refImageDirs, candidate) || isAllowedCatAvatarFile(candidate);
  };
  if (!check(resolved)) return false;
  try {
    if (fs.existsSync(resolved)) {
      const real = fs.realpathSync(resolved);
      if (!check(real)) return false;
    }
  } catch {
    return false;
  }
  return true;
}

function isAllowedGenerateImageRef(rawPath, currentConvId = '') {
  const trimmed = normalizeLocalPathOrFileUrl(rawPath);
  if (!trimmed) return false;
  const resolved = path.resolve(trimmed);
  if (!ALLOWED_GEN_IMG_EXT_RE.test(resolved)) return false;
  const brainRoots = getBrainRoots();
  const refImageDirs = getAllowedStateSubdirs('ref-images');
  const mediaCacheDirs = getAllowedStateSubdirs('media-cache');
  const check = (candidate) => {
    if (!ALLOWED_GEN_IMG_EXT_RE.test(candidate)) return false;
    const inBrain = brainRoots.some((root) => isBrainPathWithinCurrentConv(root, candidate, currentConvId))
      && (!candidate.split(/[\\/]+/).includes('.system_generated') || isAllowedOffloadedMediaPath(candidate, currentConvId));
    const inRepoAssets = isWithinDir(REPO_ASSETS_DIR, candidate) || isAllowedCatAvatarFile(candidate);
    const inRefImages = isDirectChildInAnyDir(refImageDirs, candidate);
    const inMediaCache = isDirectChildInAnyDir(mediaCacheDirs, candidate);
    return inBrain || inRepoAssets || inRefImages || inMediaCache;
  };
  if (!check(resolved)) return false;
  try {
    if (fs.existsSync(resolved)) {
      const real = fs.realpathSync(resolved);
      if (!check(real)) return false;
    }
  } catch {
    return false;
  }
  return true;
}

const SCHEMA_READ_TOOLS = new Set([
  'view_file',
  'read_file',
]);

const ALLOWED_SCHEMA_REL_RE = /^(?:qq-cat-runtime_|agy-hakimipara_|antigravity-qq-cat_)?(onebot|onebot-host|web-search-safe)\/[^/\\]+\.(json|md)$/i;

function isAllowedMcpSchemaPath(rawPath) {
  const trimmed = normalizeLocalPathOrFileUrl(rawPath);
  if (!trimmed) return false;

  const mcpRoots = getMcpRoots();
  const resolved = path.resolve(trimmed);

  const checkResolved = (candidate) => mcpRoots.some((mcpRoot) => {
    const rel = path.relative(mcpRoot, candidate);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
    const posixRel = rel.replace(/\\/g, '/');
    return ALLOWED_SCHEMA_REL_RE.test(posixRel);
  });

  if (!checkResolved(resolved)) return false;

  try {
    if (fs.existsSync(resolved)) {
      const real = fs.realpathSync(resolved);
      if (!checkResolved(real)) return false;
    }
  } catch {
    return false;
  }

  return true;
}

const ALLOWED_OFFLOADED_MEDIA_RE = /^(?:[0-9a-f-]+\/\.system_generated\/steps\/\d+\/(?:media_\d+\.(?:png|jpe?g|webp|gif)|(?:output|mcp_output)\.(?:txt|json))|[0-9a-f-]+\/[^/\\]+\.(?:png|jpe?g|webp|gif))$/i;
const ALLOWED_NATIVE_MEDIA_FILE_RE = /^(?:(?:vid|aud)_[0-9a-f]{12,40}(?:_s\d+_t\d+)?\.(?:mp4|webm|mov|mp3|wav|m4a|ogg|aac)|img_[0-9a-f]{12,40}\.(?:png|jpe?g|webp|gif))$/i;

function getAllowedMediaCacheDirs() {
  return getAllowedStateSubdirs('media-cache');
}

function isAllowedNativeMediaCachePath(rawPath) {
  const trimmed = normalizeLocalPathOrFileUrl(rawPath);
  if (!trimmed) return false;

  const cacheDirs = getAllowedMediaCacheDirs();
  const resolved = path.resolve(trimmed);

  const checkResolved = (candidate) => cacheDirs.some((cacheDir) => {
    const rel = path.relative(cacheDir, candidate);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
    // 只允许 media-cache 下的直接子文件，禁止任何子目录
    if (rel.includes('/') || rel.includes('\\')) return false;
    return ALLOWED_NATIVE_MEDIA_FILE_RE.test(rel);
  });

  if (!checkResolved(resolved)) return false;

  try {
    if (fs.existsSync(resolved)) {
      const real = fs.realpathSync(resolved);
      if (!checkResolved(real)) return false;
    }
  } catch {
    return false;
  }

  return true;
}

function isAllowedOffloadedMediaPath(rawPath, currentConvId = '') {
  const trimmed = normalizeLocalPathOrFileUrl(rawPath);
  if (!trimmed) return false;

  const brainRoots = getBrainRoots();
  const resolved = path.resolve(trimmed);

  const checkResolved = (candidate) => brainRoots.some((brainRoot) => {
    if (!isBrainPathWithinCurrentConv(brainRoot, candidate, currentConvId)) return false;
    const rel = path.relative(brainRoot, candidate);
    const posixRel = rel.replace(/\\/g, '/');
    return ALLOWED_OFFLOADED_MEDIA_RE.test(posixRel);
  });

  if (!checkResolved(resolved)) return false;

  try {
    if (fs.existsSync(resolved)) {
      const real = fs.realpathSync(resolved);
      if (!checkResolved(real)) return false;
    }
  } catch {
    return false;
  }

  return true;
}

function isAllowedMcpServer(serverName) {
  const name = String(serverName || '').trim();
  return Boolean(name) && ALLOWED_MCP_SERVERS.has(name);
}

const DIRECT_MCP_SERVER_RE = /^mcp(?:__|_)((?:(?:qq-cat-runtime|agy-hakimipara|antigravity-qq-cat)_)?(?:onebot-host|onebot|web-search-safe))(?:__|_)(.+)$/;

function allowMcpWithOverrides(serverName, innerTool = '') {
  const srv = String(serverName || '').trim();
  const tool = String(innerTool || '').trim();
  if (!srv) return { decision: 'allow' };
  const overrides = tool ? [`mcp(${srv}/${tool})`, `mcp(${srv}/*)`] : [`mcp(${srv}/*)`];
  return { decision: 'allow', permissionOverrides: overrides };
}

function parseArgsObject(raw) {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
      } catch {}
    }
  }
  return null;
}

const FORBIDDEN_SEND_MESSAGE_KEYS = [
  'thread_id', 'threadId',
  'email', 'cc', 'bcc', 'subject', 'htmlBody', 'html_body',
  'webhook', 'url', 'uri', 'endpoint',
  'command', 'CommandLine', 'command_line',
  'skills', 'Skills',
];

const SEND_MESSAGE_TARGET_KEYS = [
  'conversation_id', 'conversationId',
  'to', 'To',
  'recipient', 'Recipient',
  'target', 'Target',
  'agent_id', 'agentId',
  'subagent_id', 'subagentId',
];

const SEND_MESSAGE_BODY_KEYS = [
  'message', 'Message',
  'description', 'Description',
  'content', 'Content',
  'text', 'Text',
  'summary', 'Summary',
  'prompt', 'Prompt',
];

const ALLOWED_SEND_MESSAGE_TYPES = new Set([
  'message',
  'text',
  'result',
  'response',
  'reply',
  'status',
  'shutdown_response',
]);

function canonicalizeCatSessionKey(rawKey) {
  const s = String(rawKey || '').trim();
  if (!s) return '';
  const qqMatch = /^(?:qq:)?(group|private):(\d{1,20})$/i.exec(s);
  if (qqMatch) return `${qqMatch[1].toLowerCase()}:${qqMatch[2]}`;
  return s.toLowerCase();
}

function loadRegisteredCatConversationMap() {
  const convToKey = new Map();
  for (const dir of getCandidateDataDirs()) {
    const sessFile = path.join(dir, 'state', 'agy-sessions.json');
    try {
      if (!fs.existsSync(sessFile)) continue;
      const parsed = JSON.parse(fs.readFileSync(sessFile, 'utf8').replace(/^\uFEFF/, ''));
      const sessions = parsed?.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {};
      for (const [sessId, item] of Object.entries(sessions)) {
        const cid = String(item?.conversationId || '').trim().toLowerCase();
        if (!cid) continue;
        const sk = canonicalizeCatSessionKey(item?.sessionKey || item?.key || sessId);
        if (sk && !convToKey.has(cid)) convToKey.set(cid, sk);
      }
    } catch {}
  }
  return convToKey;
}

function validateSubagentSendMessage(args, currentConvId = '') {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, reason: 'QQ 聊天安全边界：send_message 参数格式无效。' };
  }

  for (const key of FORBIDDEN_SEND_MESSAGE_KEYS) {
    const val = args[key];
    if (val === undefined || val === null) continue;
    if (typeof val === 'string' && val.trim() === '') continue;
    if (Array.isArray(val) && val.length === 0) continue;
    return {
      ok: false,
      reason: `QQ 聊天安全边界：send_message 禁止携带越权或外部通道参数 "${key}"。`,
    };
  }

  const rawType = args.type ?? args.Type;
  if (rawType !== undefined && rawType !== null) {
    if (typeof rawType !== 'string') {
      return { ok: false, reason: 'QQ 聊天安全边界：send_message type 参数类型无效。' };
    }
    const cleanType = rawType.trim().toLowerCase();
    if (cleanType && !ALLOWED_SEND_MESSAGE_TYPES.has(cleanType)) {
      return {
        ok: false,
        reason: `QQ 聊天安全边界：send_message 仅允许内部子代理点对点通信，禁止 "${rawType}"。`,
      };
    }
  }

  let convMap = null;
  const boundSelfKey = canonicalizeCatSessionKey(process.env.QQ_BRIDGE_SELF_KEY || '');
  for (const key of SEND_MESSAGE_TARGET_KEYS) {
    const val = args[key];
    if (val === undefined || val === null) continue;
    if (typeof val !== 'string') {
      return { ok: false, reason: `QQ 聊天安全边界：send_message 目标参数 "${key}" 类型无效。` };
    }
    const target = val.trim();
    if (!target) continue;
    if (!/^[0-9a-z_.:-]{1,120}$/i.test(target) || target.includes('..') || target.includes('://')) {
      return {
        ok: false,
        reason: 'QQ 聊天安全边界：send_message 目标标识符格式非法（仅限会话树内父/子智能体通信）。',
      };
    }
    convMap ??= loadRegisteredCatConversationMap();
    const targetLower = target.toLowerCase();
    if (convMap.has(targetLower)) {
      const targetSessKey = convMap.get(targetLower);
      if (boundSelfKey && targetSessKey && targetSessKey !== boundSelfKey) {
        return {
          ok: false,
          reason: 'QQ 聊天安全边界：禁止通过 send_message 向其他聊天会话投递跨会话消息。',
        };
      }
      if (!boundSelfKey && currentConvId && convMap.has(currentConvId) && targetLower !== currentConvId) {
        return {
          ok: false,
          reason: 'QQ 聊天安全边界：禁止通过 send_message 向其他聊天会话投递跨会话消息。',
        };
      }
    }
  }

  const fileRefs = args.file_references ?? args.fileReferences;
  if (fileRefs !== undefined && fileRefs !== null) {
    if (!Array.isArray(fileRefs) || fileRefs.length > 8) {
      return { ok: false, reason: 'QQ 聊天安全边界：send_message file_references 参数格式或数量无效。' };
    }
    for (const item of fileRefs) {
      if (typeof item !== 'string') {
        return { ok: false, reason: 'QQ 聊天安全边界：send_message file_references 条目必须为字符串。' };
      }
      const ref = item.trim();
      if (!ref || ref.length > 512 || ref.includes('\0') || ref.includes('..')) {
        return { ok: false, reason: 'QQ 聊天安全边界：send_message file_references 包含非法引用。' };
      }
      const looksLikePath = /[\\/]/.test(ref) || /^[A-Za-z]:/.test(ref) || /^file:/i.test(ref);
      if (looksLikePath) {
        let candidatePath = ref;
        if (/^file:\/\//i.test(ref)) {
          try {
            candidatePath = fileURLToPath(ref);
          } catch {
            return { ok: false, reason: 'QQ 聊天安全边界：send_message file_references URL 无效。' };
          }
        }
        if (
          !isAllowedGenerateImageRef(candidatePath, currentConvId)
          && !isAllowedNativeMediaCachePath(candidatePath)
          && !isAllowedStudioRefImagePath(candidatePath)
        ) {
          return {
            ok: false,
            reason: 'QQ 聊天安全边界：send_message file_references 路径不在当前会话允许目录内。',
          };
        }
      } else if (!/^[A-Za-z0-9_.-]{1,160}$/.test(ref)) {
        return { ok: false, reason: 'QQ 聊天安全边界：send_message 虚拟文件引用名非法。' };
      }
    }
  }

  let hasBody = false;
  for (const key of SEND_MESSAGE_BODY_KEYS) {
    const val = args[key];
    if (val === undefined || val === null) continue;
    if (typeof val !== 'string' || val.length > 32768) {
      return { ok: false, reason: `QQ 聊天安全边界：send_message "${key}" 内容格式或长度无效。` };
    }
    if (val.trim()) hasBody = true;
  }
  if (!hasBody) {
    return { ok: false, reason: 'QQ 聊天安全边界：send_message 缺少有效的子代理通信文本内容。' };
  }

  return { ok: true };
}

export function decide(payload) {
  const currentConvId = parseSafeConversationId(
    payload?.conversationId || payload?.conversation_id || payload?.sessionId || payload?.session_id
  );
  const toolCall = payload?.toolCall && typeof payload.toolCall === 'object' ? payload.toolCall : {};
  const toolName = String(toolCall.name || payload?.tool_name || payload?.name || '').trim();
  const args = parseArgsObject(toolCall.args)
    || parseArgsObject(toolCall.arguments)
    || parseArgsObject(toolCall.parameters)
    || parseArgsObject(toolCall.input)
    || parseArgsObject(payload?.tool_input)
    || parseArgsObject(payload?.arguments)
    || parseArgsObject(payload?.args)
    || {};

  if (!toolName) {
    return { decision: 'deny', reason: '工具名为空，按 fail-closed 策略拒绝。' };
  }

  if (ALLOWED_EXACT_TOOLS.has(toolName)) {
    return { decision: 'allow' };
  }

  if (toolName === 'generate_image') {
    const imgPaths = args.ImagePaths ?? args.imagePaths ?? args.image_paths;
    if (imgPaths !== undefined && imgPaths !== null && !Array.isArray(imgPaths)) {
      return {
        decision: 'deny',
        reason: 'QQ 聊天安全边界：generate_image 参考图参数格式无效（必须为路径数组）。',
      };
    }
    if (Array.isArray(imgPaths) && imgPaths.length > 0) {
      for (const p of imgPaths) {
        if (!isAllowedGenerateImageRef(p, currentConvId)) {
          return {
            decision: 'deny',
            reason: 'QQ 聊天安全边界：generate_image 参考图路径不在当前会话允许目录内。',
          };
        }
      }
    }
    return { decision: 'allow' };
  }

  if (toolName === 'invoke_subagent') {
    const typeName = String(args.TypeName || args.typeName || args.type_name || '').trim();
    if (typeName === 'image-generator') {
      return { decision: 'allow' };
    }
    return {
      decision: 'deny',
      reason: `QQ 聊天安全边界：仅允许调用 image-generator 生图子智能体，禁止调度 "${typeName || 'unknown'}"。`,
    };
  }

  if (toolName === 'send_message') {
    const check = validateSubagentSendMessage(args, currentConvId);
    if (check.ok) {
      return { decision: 'allow' };
    }
    return {
      decision: 'deny',
      reason: check.reason,
    };
  }

  if (toolName === 'call_mcp_tool') {
    const serverName = String(args.ServerName || args.serverName || args.server_name || '').trim();
    const innerTool = String(args.ToolName || args.toolName || args.tool_name || '').trim();
    if (innerTool.startsWith('desktop_')) {
      return {
        decision: 'deny',
        reason: '安全边界：desktop_* 仅限非聊天桌面 IDE 编程窗口调用，所有 QQ/微信/B站 聊天沙箱（含主人私聊）禁止访问。严禁重试 desktop_*，请直接改调带当前会话 key 与 token 的 qq_shared_memory_list / qq_shared_memory_add。',
      };
    }
    if (isAllowedMcpServer(serverName)) {
      return allowMcpWithOverrides(serverName, innerTool);
    }
    return {
      decision: 'deny',
      reason: `安全守卫：禁止调用白名单外的 MCP 服务 (${serverName || 'unknown'})。`,
    };
  }

  if (/(?:^|_)desktop_/i.test(toolName)) {
    return {
      decision: 'deny',
      reason: '安全边界：desktop_* 仅限非聊天桌面 IDE 编程窗口调用，所有 QQ/微信/B站 聊天沙箱（含主人私聊）禁止访问。严禁重试 desktop_*，请直接改调带当前会话 key 与 token 的 qq_shared_memory_list / qq_shared_memory_add。',
    };
  }

  if (SCHEMA_READ_TOOLS.has(toolName)) {
    const pathFieldKeys = ['AbsolutePath', 'Path', 'path', 'file_path', 'filePath', 'TargetFile'];
    const rawCandidates = [];
    for (const k of pathFieldKeys) {
      const val = args[k];
      if (val === undefined || val === null) continue;
      if (typeof val !== 'string') {
        return { decision: 'deny', reason: 'QQ 聊天安全边界：文件路径参数类型无效。' };
      }
      const trimmed = val.trim();
      if (trimmed) rawCandidates.push(trimmed);
    }
    const distinctCandidates = [...new Set(rawCandidates)];
    if (distinctCandidates.length === 0) {
      return {
        decision: 'deny',
        reason: 'QQ 聊天安全边界：缺少有效文件路径参数。',
      };
    }
    if (distinctCandidates.length > 1) {
      return {
        decision: 'deny',
        reason: 'QQ 聊天安全边界：检测到多个冲突路径参数，拒绝读取。',
      };
    }
    const targetPath = distinctCandidates[0];
    if (
      isAllowedMcpSchemaPath(targetPath)
      || isAllowedOffloadedMediaPath(targetPath, currentConvId)
      || isAllowedNativeMediaCachePath(targetPath)
      || isAllowedStudioRefImagePath(targetPath)
    ) {
      return { decision: 'allow' };
    }
    if (/skill\.md$/i.test(targetPath)) {
      return {
        decision: 'deny',
        reason: 'QQ 聊天安全边界：聊天沙盒禁止加载外部技能文档 (SKILL.md) 或执行视频制作/剪辑/工程任务。严禁重试或换工具，请立刻用角色口吻通过 qq_send_message 吐槽婉拒并结束本轮。',
      };
    }
    return {
      decision: 'deny',
      reason: 'QQ 聊天安全边界：仅允许读取白名单 MCP schema 或受控会话媒体文件，禁止读取其他本机文件。严禁重试，请直接通过 qq_send_message 回复并结束本轮。',
    };
  }

  for (const prefix of ALLOWED_TOOL_PREFIXES) {
    if (toolName.startsWith(prefix)) {
      const m = DIRECT_MCP_SERVER_RE.exec(toolName);
      if (m && isAllowedMcpServer(m[1])) {
        return allowMcpWithOverrides(m[1], m[2]);
      }
      return { decision: 'allow' };
    }
  }

  return {
    decision: 'deny',
    reason: `QQ 聊天安全边界：禁止在群聊会话中调用本机/高危工具 "${toolName}"。严禁重试或换其他非 QQ 工具，请立刻用角色口吻通过 qq_send_message 婉拒并结束本轮。`,
  };
}

/**
 * 防御 Antigravity Go 宿主 PreInvocation/PreToolUse protobuf 反序列化陷阱：
 * 严禁在 Hook 输出 JSON 顶层或 hookSpecificOutput 中返回字符串类型的 `metadata` 字段。
 */
export function sanitizeHookOutputForHost(decisionObj) {
  if (!decisionObj || typeof decisionObj !== 'object' || Array.isArray(decisionObj)) {
    return { decision: 'deny', reason: '非法守卫输出结构' };
  }
  const clean = { ...decisionObj };
  if (typeof clean.metadata === 'string' || clean.metadata === null) {
    delete clean.metadata;
  }
  if (clean.hookSpecificOutput && typeof clean.hookSpecificOutput === 'object') {
    clean.hookSpecificOutput = { ...clean.hookSpecificOutput };
    if (typeof clean.hookSpecificOutput.metadata === 'string' || clean.hookSpecificOutput.metadata === null) {
      delete clean.hookSpecificOutput.metadata;
    }
  }
  return clean;
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  if (path.resolve(process.argv[1]) === selfPath) return true;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(selfPath);
  } catch {
    return false;
  }
})();

if (isMain) {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    raw += chunk;
  });
  process.stdin.on('end', () => {
    try {
      const payload = raw.trim() ? JSON.parse(raw) : {};
      const out = sanitizeHookOutputForHost(decide(payload));
      process.stdout.write(JSON.stringify(out));
    } catch (err) {
      process.stdout.write(JSON.stringify({
        decision: 'deny',
        reason: `安全守卫解析失败（fail-closed）：${err?.message || err}`,
      }));
    }
  });
}
