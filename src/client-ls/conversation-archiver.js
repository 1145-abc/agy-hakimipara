/**
 * Antigravity 客户端会话归档、Token 尾探针与 MCP 错误分类器 (src/client-ls/conversation-archiver.js)
 *
 * 从 src/client-ls-runner.js 抽离的会话后置生命周期与轻量诊断工具：
 * - probeTranscriptLastPromptTokens：24KB 尾部极速探针读取最后一步上下文 Token
 * - createClientConversationArchiver：三级降级静默归档/取消归档（ConversationService -> UpdateConversationAnnotations -> DeleteCascadeTrajectory）
 * - shouldRefreshMcpOnToolError：精准区分 MCP 传输断连与正常业务拒绝
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { archiveWriter } from '../client-ls-maintenance.js';
import {
  DAEMON_PRODUCT_DIRS,
  resolveGeminiRootDirs,
  UNSUPPORTED_CONV_SERVICE_ADDRS,
  isUnsupportedConvServiceError,
} from './transcript-and-trajectory.js';

/**
 * 极轻量探测客户端已有会话当前最后一步的真实上下文体积（input_tokens + cache_read_tokens）。
 * 仅读取 transcript.jsonl 尾部最多 24KB，耗时 < 0.5ms，用于启动恢复与控制台实时展示。
 */
export function probeTranscriptLastPromptTokens(conversationId, homeDir = os.homedir()) {
  const cid = String(conversationId || '').trim();
  if (!cid || /[/\\]/.test(cid)) return 0;
  for (const geminiRoot of resolveGeminiRootDirs(homeDir)) {
    for (const prod of DAEMON_PRODUCT_DIRS) {
      const fp = path.join(geminiRoot, prod, 'brain', cid, '.system_generated', 'logs', 'transcript.jsonl');
      try {
        if (!fs.existsSync(fp)) continue;
        const st = fs.statSync(fp);
        if (!st.isFile() || st.size === 0) continue;
        const readLen = Math.min(st.size, 24 * 1024);
        const startPos = Math.max(0, st.size - readLen);
        const fd = fs.openSync(fp, 'r');
        let chunk = '';
        try {
          const buf = Buffer.alloc(readLen);
          const bytesRead = fs.readSync(fd, buf, 0, readLen, startPos);
          chunk = buf.subarray(0, bytesRead).toString('utf8');
        } finally {
          fs.closeSync(fd);
        }
        const lines = chunk.split(/\r?\n/);
        for (let i = lines.length - 1; i >= 0; i -= 1) {
          const line = lines[i].trim();
          if (!line.startsWith('{') || !line.includes('"PLANNER_RESPONSE"')) continue;
          try {
            const obj = JSON.parse(line);
            if (obj?.type === 'PLANNER_RESPONSE') {
              const total = (Number(obj.input_tokens) || 0) + (Number(obj.cache_read_tokens) || 0);
              if (total > 0) return total;
            }
          } catch {}
        }
      } catch {}
    }
  }
  return 0;
}

/**
 * 判断一次 call_mcp_tool 的报错是否属于真正的 MCP 服务缺失或连接/传输故障，
 * 避免工具正常的业务规则拒绝（如 qq_mark_read 沉睡前观察窗口拒绝、钩子拦截、未开启工具等）误触发客户端全量刷新 MCP。
 */
export function shouldRefreshMcpOnToolError(outputText = '') {
  const txt = String(outputText || '').trim();
  if (!txt) return false;
  if (/blocked by hook|permission_denied|标记已读失败|不能通过\s*qq_mark_read|agent token 无效|工具未启用|不在当前模式允许范围|参数错误|不能为空|过于频繁|已达.*上限/i.test(txt)) {
    return false;
  }
  return /(?:mcp\s+)?server\b.*not found|unknown\s+(?:mcp\s+)?server|tool\b.*not found|unknown\s+tool|client\s+closed|connection\s+closed|transport\s+closed|not\s+connected|not\s+initialized|failed\s+to\s+(?:connect|start|initialize)|econnrefused|econnreset|socket\s+hang\s+up|broken\s+pipe|\beof\b|spawn\b.*\benoent\b/i.test(txt);
}

export function createClientConversationArchiver({
  callClientLsRpc,
  discoverClientLanguageServer,
} = {}) {
  async function writeConversationAnnotations(
    endpoint,
    conversationId,
    archived = true,
    { title = '', tags = ['qq-cat'], fetchImpl = fetch, log = () => {} } = {},
    valid = () => true,
  ) {
    const cid = String(conversationId || '').trim();
    if (!cid || !endpoint) return { ok: false, method: 'none', error: 'missing endpoint or conversationId' };

    const annotations = {
      archived: Boolean(archived),
      ...(title ? { title } : {}),
      tags: Array.isArray(tags) && tags.length > 0 ? tags : ['qq-cat'],
    };
    let lastErr = '';

    if (!UNSUPPORTED_CONV_SERVICE_ADDRS.has(endpoint.address)) {
      try {
        const updRes = await callClientLsRpc(
          endpoint,
          'product.v1.ConversationService/UpdateConversation',
          { conversationId: cid, annotations },
          6000,
          fetchImpl,
        );
        if (updRes && typeof updRes === 'object' && Object.keys(updRes).length > 0) {
          return { ok: true, method: 'ConversationService/UpdateConversation' };
        }
        lastErr = 'UpdateConversation returned empty response';
      } catch (err) {
        if (isUnsupportedConvServiceError(err)) {
          UNSUPPORTED_CONV_SERVICE_ADDRS.add(endpoint.address);
        }
        lastErr = String(err?.message || err || '').slice(0, 160);
      }
    }

    if (!valid()) return { ok: false, superseded: true };
    try {
      await callClientLsRpc(
        endpoint,
        'exa.language_server_pb.LanguageServerService/UpdateConversationAnnotations',
        { cascadeId: cid, annotations, mergeAnnotations: true },
        6000,
        fetchImpl,
      );
      return { ok: true, method: 'LanguageServerService/UpdateConversationAnnotations' };
    } catch (err) {
      lastErr = String(err?.message || err || '').slice(0, 160);
    }

    log(`[client-ls] 更新会话归档态 (${cid}, archived=${Boolean(archived)}) 失败: ${lastErr || 'unknown error'}`);
    return { ok: false, method: 'none', error: lastErr || 'unknown error' };
  }

  async function setClientConversationArchived(endpoint, conversationId, archived = true, options = {}) {
    const writer = archiveWriter(writeConversationAnnotations);
    try {
      if (!endpoint || !conversationId) return { ok: false, method: 'none', error: 'missing endpoint or conversationId' };
      return await writer.update(endpoint, String(conversationId).trim(), archived, options);
    } finally {
      writer.release();
    }
  }

  async function archiveClientConversationOnEndpoint(
    endpoint,
    conversationId,
    { title = '', tags = ['qq-cat'], allowDeleteFallback = false, fetchImpl = fetch, log = () => {} } = {},
  ) {
    const cid = String(conversationId || '').trim();
    if (!cid || !endpoint) return { ok: false, method: 'none', error: 'missing endpoint or conversationId' };

    const first = await setClientConversationArchived(endpoint, cid, true, { title, tags, fetchImpl, log });
    if (first.superseded) return first;
    if (first.ok) return first;

    let lastErr = first.error || '';
    if (allowDeleteFallback) {
      try {
        await callClientLsRpc(
          endpoint,
          'exa.language_server_pb.LanguageServerService/DeleteCascadeTrajectory',
          { cascadeId: cid },
          6000,
          fetchImpl,
        );
        return { ok: true, method: 'LanguageServerService/DeleteCascadeTrajectory' };
      } catch (err) {
        lastErr = String(err?.message || err || '').slice(0, 160);
      }
    }

    log(`[client-ls] 静默归档会话失败 (${cid}): ${lastErr || 'unknown error'}`);
    return { ok: false, method: 'none', error: lastErr || 'unknown error' };
  }

  async function archiveClientConversationQuietly(
    conversationId,
    { fetchImpl = fetch, homeDir = os.homedir(), allowDeleteFallback = true, tags = ['qq-cat', 'rotated'], log = () => {} } = {},
  ) {
    const cid = String(conversationId || '').trim();
    if (!cid) return false;
    try {
      const ep = await discoverClientLanguageServer({ force: false, fetchImpl, homeDir });
      if (!ep) return false;
      const res = await archiveClientConversationOnEndpoint(ep, cid, {
        tags,
        allowDeleteFallback,
        fetchImpl,
        log,
      });
      return Boolean(res?.ok);
    } catch {
      return false;
    }
  }

  return {
    writeConversationAnnotations,
    setClientConversationArchived,
    archiveClientConversationOnEndpoint,
    archiveClientConversationQuietly,
  };
}
