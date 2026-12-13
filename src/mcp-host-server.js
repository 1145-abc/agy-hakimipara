// OneBot 网关状态查询 MCP server（stdio）。
//
// 工具：
//   onebot_status —— 检查当前 OneBot 机器人连接是否在线（只读：经本地桥接代理或 HTTP get_login_info）与账号/协议信息。
import fs from 'node:fs';
import path from 'node:path';
import { resolveDataDir } from './runtime-paths.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const ROOT = resolveDataDir();

function loadConfig() {
  try {
    let text = fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return {};
  }
}

function readConsoleToken(cfg) {
  try {
    const configured = String(cfg?.consoleToken ?? '').trim();
    if (/^[A-Za-z0-9_-]{16,128}$/.test(configured)) return configured;
  } catch {}
  try {
    return fs.readFileSync(path.join(ROOT, 'state', 'console-token'), 'utf8').trim();
  } catch {
    return '';
  }
}

async function queryViaBridge(cfg) {
  const port = Number(cfg?.consolePort) || 3120;
  const token = readConsoleToken(cfg);
  if (!token) return null;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/onebot/proxy`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-console-token': token,
      },
      body: JSON.stringify({ action: 'get_login_info', params: {} }),
      signal: AbortSignal.timeout(5000),
    });
    const body = await res.json().catch(() => null);
    if (res.ok && body?.ok) {
      return {
        reachable: true,
        online: true,
        mode: body.mode || null,
        implementation: body.implementation || null,
        user_id: body.data?.user_id,
        nickname: body.data?.nickname,
      };
    }
    if (body?.error) {
      return { reachable: false, error: String(body.error) };
    }
  } catch {}
  return null;
}

async function gatewayInfo() {
  const cfg = loadConfig();
  const viaBridge = await queryViaBridge(cfg);
  if (viaBridge) return viaBridge;

  const ob = cfg.onebot ?? {};
  const httpUrl = String(ob.httpUrl ?? '').trim().replace(/\/+$/, '');
  const token = String(ob.accessToken ?? '').trim();
  if (!httpUrl) {
    return {
      reachable: false,
      hint: '桥接服务尚未连接 OneBot 机器人。请打开本地控制台 http://127.0.0.1:3120/#onboarding 配置 NapCat / Lagrange / LLOneBot 等 OneBot v11 客户端。',
    };
  }
  try {
    const res = await fetch(`${httpUrl}/get_login_info`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: '{}',
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      return { reachable: false, httpStatus: res.status };
    }
    const body = await res.json();
    if (body?.status === 'ok' && body?.retcode === 0) {
      return { reachable: true, online: true, user_id: body.data?.user_id, nickname: body.data?.nickname };
    }
    return { reachable: true, online: false, retcode: body?.retcode, wording: body?.wording };
  } catch (error) {
    return { reachable: false, error: String(error?.message ?? error) };
  }
}

const server = new McpServer({ name: 'onebot-host', version: '3.5.0-beta.75' });

server.registerTool(
  'onebot_status',
  {
    description: '检查 OneBot v11 机器人网关是否在线（只读探活 get_login_info）。返回连接状态、QQ 在线状态与账号信息。',
    inputSchema: z.object({}).strict(),
  },
  async () => {
    const info = await gatewayInfo();
    const payload = { ...info };
    if (info.reachable === false && !payload.hint) {
      payload.hint = 'OneBot 机器人尚未连接。请前往本地控制台「机器人接入」页面检查 WebSocket / HTTP 配置与登录状态。';
    }
    return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
  }
);

await server.connect(new StdioServerTransport());
