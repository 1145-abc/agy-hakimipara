#!/usr/bin/env node
/**
 * Antigravity 客户端插件级条件安全守卫 (hooks/client-guard.mjs)
 *
 * 作用范围：
 * - 猫猫会话（conversationId 登记在 state/client-ls-registry.json 或 state/agy-sessions.json，
 *   或本轮输入携带 <!-- qq-cat-sandbox --> 标记，或工作目录位于 cat-workspace）：
 *   强制执行严格的 PreToolUse 白名单沙箱（拦截 run_command、本机文件读写、外部 MCP 等一切越权调用）；
 * - 非猫猫会话（用户日常对话）：
 *   PreToolUse 协议要求返回合法 decision（不能返回 `{}`）。默认采用 permissive 无感策略：
 *   无感放行文件读写、常规 MCP 工具、子代理与规划/任务工具，不打断日常编码；命令执行与删文件仍返回 ask 交由客户端自身权限与 Always Allow 缓存裁决；
 *   可在 config.json 的 security.normalSessionPolicy 或控制台「拦截与钩子策略」中切换为 conservative（严格询问）。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decide } from '../cat-workspace/.agents/plugins/qq-cat-runtime/guard-hook.mjs';
import { resolveDataDir } from '../src/runtime-paths.js';

export const SANDBOX_PROMPT_MARKER = '<!-- qq-cat-sandbox -->';
export const NORMAL_SESSION_POLICIES = Object.freeze(['conservative', 'permissive']);

// 保守策略（默认）：普通日常对话仅无感放行无副作用的只读检索与 UI 进度汇报工具，其余（含写文件、MCP、子代理、命令执行）均返回 ask 交由客户端自身权限裁决
export const CONSERVATIVE_AUTO_ALLOW_TOOLS = new Set([
  'read_file',
  'view_file',
  'list_dir',
  'find_by_name',
  'grep_search',
  'ask_question',
  'update_focus',
  'update_steps',
]);

// 宽松无感策略（默认）：在非猫猫的日常对话中无感放行文件读写、MCP、子代理与规划/任务工具，避免弹窗打断日常开发；命令执行与删文件仍返回 ask
export const PERMISSIVE_AUTO_ALLOW_TOOLS = new Set([
  ...CONSERVATIVE_AUTO_ALLOW_TOOLS,
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'call_mcp_tool',
  'list_resources',
  'read_resource',
  'list_plugin_accounts',
  'search_marketplace',
  'search_web',
  'manage_task',
  'manage_subagents',
  'send_message',
  'invoke_subagent',
  'define_subagent',
  'generate_image',
  'enter_plan_mode',
  'exit_plan_mode',
  'run_workflow',
  'schedule',
  'swarm',
  'read_board',
  'post_message',
  'swarm_wait',
]);

function getCandidateDataDirs() {
  const dirs = [];
  if (process.env.QQ_CAT_DATA_DIR) dirs.push(path.resolve(process.env.QQ_CAT_DATA_DIR));
  if (process.env.PLUGIN_DATA) dirs.push(path.resolve(process.env.PLUGIN_DATA));
  try {
    const resolved = resolveDataDir();
    if (resolved) dirs.push(resolved);
  } catch {}
  dirs.push(path.join(os.homedir(), '.gemini', 'agy-hakimipara'));
  return [...new Set(dirs)];
}

/**
 * 读取非猫猫日常对话的权限放行策略（默认 permissive，避免打断日常开发）。
 * 优先按首个存在的 config.json 解析，配置异常或缺失时返回 permissive。
 */
export function resolveNormalSessionPolicy(extraDataDirs = []) {
  const dirs = Array.isArray(extraDataDirs) && extraDataDirs.length > 0
    ? extraDataDirs
    : getCandidateDataDirs();
  for (const dir of dirs) {
    const cfgFile = path.join(dir, 'config.json');
    try {
      if (!fs.existsSync(cfgFile)) continue;
      const raw = fs.readFileSync(cfgFile, 'utf8').replace(/^\uFEFF/, '');
      const cfg = JSON.parse(raw);
      return cfg?.security?.normalSessionPolicy === 'conservative' ? 'conservative' : 'permissive';
    } catch {
      return 'permissive';
    }
  }
  return 'permissive';
}

const PRIVATE_BILI_DOUYIN_TOOL_RE = /(?:^|[_/])(bili_get_inbox|bili_get_dm_messages|bili_send_dm|bili_reply_comment|douyin_[a-z0-9_]+|ncm_room_join|ncm_queue_control)$/i;

export function resolveCatConversationSession(conversationId, extraDataDirs = []) {
  const cid = String(conversationId || '').trim();
  const dirs = [...extraDataDirs, ...getCandidateDataDirs()];
  let ownerQQ = '';
  let ownerMid = '';
  for (const dir of dirs) {
    if (!ownerQQ || !ownerMid) {
      const cfgFile = path.join(dir, 'config.json');
      try {
        if (fs.existsSync(cfgFile)) {
          const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8').replace(/^\uFEFF/, ''));
          if (!ownerQQ && cfg?.ownerQQ != null && String(cfg.ownerQQ).trim() !== '') {
            ownerQQ = String(cfg.ownerQQ).trim();
          }
          if (!ownerMid && cfg?.bilibili?.ownerMid != null && String(cfg.bilibili.ownerMid).trim() !== '') {
            ownerMid = String(cfg.bilibili.ownerMid).trim();
          }
        }
      } catch {}
    }
    if (!cid) continue;
    const sessFile = path.join(dir, 'state', 'agy-sessions.json');
    try {
      if (fs.existsSync(sessFile)) {
        const sess = JSON.parse(fs.readFileSync(sessFile, 'utf8'));
        const map = sess?.sessions && typeof sess.sessions === 'object' ? sess.sessions : {};
        for (const [sessId, item] of Object.entries(map)) {
          if (item && item.conversationId === cid) {
            return { sessionKey: String(item.sessionKey || item.key || sessId || '').trim(), ownerQQ, ownerMid };
          }
        }
      }
    } catch {}
  }
  return { sessionKey: '', ownerQQ, ownerMid };
}

function parseHookArgsObject(raw) {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof raw === 'object' ? raw : {};
}

function extractCalledToolInfo(payload) {
  const tc = payload?.toolCall && typeof payload.toolCall === 'object' ? payload.toolCall : {};
  const rawName = String(tc.name || payload?.tool_name || payload?.name || '').trim();
  const outerArgs = parseHookArgsObject(tc.args ?? tc.arguments ?? tc.parameters ?? tc.input ?? payload?.tool_input ?? payload?.arguments ?? payload?.args);
  if (rawName === 'call_mcp_tool') {
    const innerName = String(outerArgs.ToolName || outerArgs.toolName || outerArgs.tool_name || '').trim();
    const innerArgs = parseHookArgsObject(outerArgs.Arguments ?? outerArgs.arguments ?? outerArgs.args ?? outerArgs.input);
    return { name: innerName, args: innerArgs };
  }
  return { name: rawName, args: outerArgs };
}

function normalizeBarePrivateToolName(toolName) {
  const m = PRIVATE_BILI_DOUYIN_TOOL_RE.exec(String(toolName || '').trim());
  return m ? m[1].toLowerCase() : '';
}

function evaluatePrivateBiliDouyinHookAccess(bareTool, ctx, args = {}) {
  const sk = String(ctx?.sessionKey || '').trim();
  const ownerQQ = String(ctx?.ownerQQ || '').trim();
  const ownerMid = String(ctx?.ownerMid || '').trim();
  const ownerRe = ownerQQ ? new RegExp(`^qqb-p-${ownerQQ.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-[0-9a-f]{8,}$`, 'i') : null;
  const isOwnerSession = Boolean(
    (ownerQQ && (sk === `private:${ownerQQ}` || sk === `qq:private:${ownerQQ}` || (ownerRe && ownerRe.test(sk))))
    || (ownerMid && sk === `bili-dm:${ownerMid}`)
  );
  if (isOwnerSession) return null;

  if (sk === 'douyin-watch' || sk.startsWith('douyin-')) {
    if (bareTool.startsWith('douyin_')) return null;
    return '安全边界：抖音观看会话禁止访问 B 站私信/收件箱/发评工具。';
  }

  const dmMatch = /^bili-dm:(\d{1,20})$/.exec(sk);
  if (dmMatch) {
    const friendMid = dmMatch[1];
    if (bareTool === 'bili_get_dm_messages') {
      const reqMid = args?.mid != null ? String(args.mid).trim() : '';
      const hasTok = Boolean(args?.token && String(args.token).trim());
      if (reqMid && reqMid !== friendMid) {
        return `安全边界：B站好友私信会话 (UID:${friendMid}) 仅可读取当前好友私信，禁止访问其他 UID。`;
      }
      if (!reqMid && !hasTok && ownerMid && ownerMid !== friendMid) {
        return `安全边界：B站好友私信会话调用 bili_get_dm_messages 必须显式传入 mid="${friendMid}" 或会话 token。`;
      }
      return null;
    }
    if (bareTool === 'bili_send_dm') {
      const toMid = args?.toMid != null ? String(args.toMid).trim() : '';
      const hasTok = Boolean(args?.token && String(args.token).trim());
      if (toMid && toMid !== friendMid) {
        return `安全边界：B站好友私信会话 (UID:${friendMid}) 仅可回复当前好友，禁止向其他 UID 发私信。`;
      }
      if (!toMid && !hasTok && ownerMid && ownerMid !== friendMid) {
        return `安全边界：B站好友私信会话调用 bili_send_dm 必须显式传入 toMid="${friendMid}" 或会话 token。`;
      }
      return null;
    }
    return '安全边界：B站白名单好友私信会话仅允许处理当前好友私信，禁止读取账号级收件箱、发表公开评论或操控抖音工具。';
  }

  const inboxMatch = /^bili-inbox:(\d{1,20})$/.exec(sk);
  if (inboxMatch) {
    const inboxMid = inboxMatch[1];
    if (bareTool === 'bili_reply_comment') return null;
    if (bareTool === 'bili_send_dm' && ownerMid && inboxMid === ownerMid) {
      const toMid = args?.toMid != null ? String(args.toMid).trim() : '';
      if (!toMid || toMid === ownerMid) return null;
    }
    return '安全边界：B站评论通知会话仅允许回复对应评论（或向主人私信回报），禁止访问账号级收件箱、私信历史或抖音工具。';
  }

  if (sk === 'bili-roam' || sk === 'bili-roam-comment') {
    if (bareTool === 'bili_reply_comment' || bareTool === 'bili_send_dm') return null;
    return '安全边界：B站漫游会话禁止访问账号级收件箱、私信历史或抖音工具。';
  }

  return '安全边界：B站私信/收件箱/发评与抖音浏览器操控工具仅限对应授权会话使用，群聊及非主人会话禁止越权访问。';
}

export function isRegisteredCatConversation(conversationId, extraDataDirs = []) {
  const cid = String(conversationId || '').trim();
  if (!cid) return false;
  const dirs = [...extraDataDirs, ...getCandidateDataDirs()];
  for (const dir of dirs) {
    const regFile = path.join(dir, 'state', 'client-ls-registry.json');
    try {
      if (fs.existsSync(regFile)) {
        const reg = JSON.parse(fs.readFileSync(regFile, 'utf8'));
        if (Array.isArray(reg?.conversationIds) && reg.conversationIds.includes(cid)) return true;
      }
    } catch {}

    const sessFile = path.join(dir, 'state', 'agy-sessions.json');
    try {
      if (fs.existsSync(sessFile)) {
        const sess = JSON.parse(fs.readFileSync(sessFile, 'utf8'));
        const map = sess?.sessions && typeof sess.sessions === 'object' ? sess.sessions : {};
        for (const item of Object.values(map)) {
          if (item && item.conversationId === cid) return true;
        }
      }
    } catch {}
  }
  return false;
}

export function evaluateClientHook(payload, extraDataDirs = [], options = {}) {
  const convId = String(payload?.conversationId || '').trim();
  const lastInput = String(payload?.lastUserInput || '');
  const cwd = String(payload?.cwd || '').replace(/\\/g, '/').toLowerCase();
  const wsPaths = Array.isArray(payload?.workspacePaths)
    ? payload.workspacePaths.map((p) => String(p || '').replace(/\\/g, '/').toLowerCase())
    : [];

  const isCatSession = lastInput.trimStart().startsWith(SANDBOX_PROMPT_MARKER)
    || cwd.endsWith('/cat-workspace')
    || wsPaths.some((p) => p.endsWith('/cat-workspace'))
    || isRegisteredCatConversation(convId, extraDataDirs);

  if (!isCatSession) {
    // 非猫猫会话：PreToolUse 协议要求必填 decision 字段（返回空对象 {} 会被宿主当作空 decision 拒绝）
    const toolName = String(payload?.toolCall?.name || '').trim();
    const rawPolicy = options?.normalSessionPolicy || resolveNormalSessionPolicy(extraDataDirs);
    const policy = rawPolicy === 'conservative' ? 'conservative' : 'permissive';
    const decision = policy === 'permissive'
      ? ((PERMISSIVE_AUTO_ALLOW_TOOLS.has(toolName) || toolName.startsWith('mcp_') || toolName.startsWith('browser_')) ? 'allow' : 'ask')
      : (CONSERVATIVE_AUTO_ALLOW_TOOLS.has(toolName) ? 'allow' : 'ask');
    return { decision };
  }

  const out = decide(payload);
  if (out?.decision === 'allow') {
    const info = extractCalledToolInfo(payload);
    const bareTool = normalizeBarePrivateToolName(info.name);
    if (bareTool) {
      const ctx = resolveCatConversationSession(convId, extraDataDirs);
      const denyReason = evaluatePrivateBiliDouyinHookAccess(bareTool, ctx, info.args);
      if (denyReason) {
        return {
          decision: 'deny',
          reason: denyReason,
        };
      }
    }
  }
  return out;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).endsWith('client-guard.mjs');

if (isMain) {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { raw += chunk; });
  process.stdin.on('end', () => {
    try {
      const payload = raw.trim() ? JSON.parse(raw) : {};
      const out = evaluateClientHook(payload);
      process.stdout.write(JSON.stringify(out));
    } catch {
      if (raw.includes(SANDBOX_PROMPT_MARKER)) {
        process.stdout.write(JSON.stringify({ decision: 'deny', reason: '安全守卫解析异常，按 fail-closed 拦截' }));
      } else {
        process.stdout.write('{"decision":"ask"}');
      }
    }
  });
}
