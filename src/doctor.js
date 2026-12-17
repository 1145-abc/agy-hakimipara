/**
 * 一键环境与架构运行态体检引擎 (src/doctor.js)
 *
 * 对标 `qq-bot-hakimi` `bot_runner.py doctor` 并结合 `agy-hakimipara` 桌面双模架构，统一覆盖 10 项深度体检：
 * 1. Node.js (`>= 22.13.0`)、原生 `node:sqlite`、数据目录读写权限与单实例 `bridge.lock` 锁校验；
 * 2. 控制台与反向 WS 端口冲突检测（识别端口占用回退、外部进程抢占与本机回环延迟）；
 * 3. OneBot / NapCat 协议端连通性、账号在线态、实现版本与鉴权令牌状态；
 * 4. 白名单与管理员（主人 QQ）安全边界检查；
 * 5. Antigravity 客户端内置 Language Server (`client-ls`) 版本兼容性、`agy` CLI 与独立目录隔离凭据；
 * 6. 客户端 OneBot MCP 就绪态 (`GetMcpServerStates`)、作用域只读锁与 `reply_guard` 出站防泄露守卫；
 * 7. FFmpeg 音视频转码与 B 站无字幕 3×3 九宫格雪碧图工具链版本检测；
 * 8. IP 固定防 SSRF 媒体下载器、22 项不可变细粒度动作权限态势与无密钥独立子进程扩展沙箱；
 * 9. 统一 `runtime.db` WAL 主读源、`worker_threads` 慢通道队列、Wiki 知识页与记忆死信队列 (DLQ)；
 * 10. 第 20 轮预洗白弹性会话轮转 (`K=5` 群池) 与二代仿真省流护栏。
 */
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { discoverClientLanguageServer, callClientLsRpc } from './client-ls-runner.js';
import { resolveAgyBinary, resolveEffectiveBotAgyHome, inspectBotAgyHomeCredentials } from './agy-client.js';
import { isExternalChatBackendMode, maskExternalApiConfig } from './external-chat-backend.js';
import { createPinnedLookup, isPrivateIp } from './safe-fetch.js';
import { HIGH_RISK_PERMISSION_ACTIONS, PERMISSION_ACTIONS } from './bot-permissions.js';
import { probeFfmpegExecutable } from './voice-core.js';

function parseSemver(verStr) {
  const m = /v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(verStr || '').trim());
  if (!m) return [0, 0, 0];
  return [Number(m[1]), Number(m[2]), Number(m[3] || 0)];
}

function compareSemver(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function probeTcpEndpoint(host, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = new net.Socket();
    let settled = false;
    const finish = (ok, detail = '') => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch {}
      resolve({ ok, latencyMs: Date.now() - started, detail });
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true, 'TCP reachable'));
    socket.once('timeout', () => finish(false, `timeout (${timeoutMs}ms)`));
    socket.once('error', (err) => finish(false, err?.code || err?.message || 'connect_error'));
    try {
      socket.connect(port, host);
    } catch (err) {
      finish(false, err?.message || 'connect_throw');
    }
  });
}

function probeBinaryVersion(bin, args = ['-version'], timeoutMs = 2500) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        resolve({ ok: false, version: '', error: err?.code || err?.message || 'not_found' });
        return;
      }
      const firstLine = String(stdout || stderr || '').split(/\r?\n/).find(Boolean) || '';
      resolve({ ok: true, version: firstLine.trim().slice(0, 120), error: '' });
    });
  });
}

function pushCheck(checks, { id, title, status, detail, advice = '', quickAction = null, latencyMs = undefined }) {
  const entry = {
    id,
    title,
    name: title,
    status,
    detail,
    summary: detail,
    advice: advice || '',
  };
  if (quickAction) entry.quickAction = quickAction;
  if (Number.isFinite(latencyMs)) entry.latencyMs = latencyMs;
  checks.push(entry);
}

export async function runSystemDoctor({
  rootDir = process.cwd(),
  cfg = null,
  sqliteMemory = null,
  runtimeDb = null,
  slowWorkerPool = null,
  elasticRollover = null,
  extensionManager = null,
  botPermissions = null,
  autoHealStatus = null,
  onebotConnected = null,
  onebotHealth = null,
  selfUserId = '',
  boundBridgePort = 0,
  stateWritable = null,
  agyLiveStatus = null,
  engineReadyOverride = null,
  homeDir = os.homedir(),
  fetchImpl = fetch,
  ffmpegBin = '',
  skipNetworkProbes = false,
} = {}) {
  const startedAt = Date.now();
  const resolvedRoot = path.resolve(String(rootDir || process.cwd()));
  const stateDir = path.join(resolvedRoot, 'state');

  let effectiveCfg = cfg;
  const cfgPath = path.join(resolvedRoot, 'config.json');
  const hasConfigFile = fs.existsSync(cfgPath);
  if (!effectiveCfg && hasConfigFile) {
    try {
      effectiveCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, ''));
    } catch {}
  }
  effectiveCfg = effectiveCfg && typeof effectiveCfg === 'object' ? effectiveCfg : {};

  const checks = [];

  // 1. Node.js 版本、原生 SQLite 与状态目录锁
  {
    const curVer = parseSemver(process.version);
    const verOk = compareSemver(curVer, [22, 13, 0]) >= 0;
    let sqliteVer = '';
    try {
      const { DatabaseSync } = await import('node:sqlite');
      const mem = new DatabaseSync(':memory:');
      const row = mem.prepare('SELECT sqlite_version() AS v').get();
      sqliteVer = String(row?.v || '');
      mem.close();
    } catch {}
    const sqliteOk = Boolean(sqliteVer);

    let rwOk = typeof stateWritable === 'boolean' ? stateWritable : false;
    let lockDetail = '无锁文件';
    let lockConflict = false;
    try {
      if (typeof stateWritable !== 'boolean') {
        fs.mkdirSync(stateDir, { recursive: true });
        const probeFile = path.join(stateDir, `.doctor-probe-${process.pid}.tmp`);
        fs.writeFileSync(probeFile, 'ok', { encoding: 'utf8', mode: 0o600 });
        fs.unlinkSync(probeFile);
        rwOk = true;
      }
      const lockFile = path.join(stateDir, 'bridge.lock');
      if (fs.existsSync(lockFile)) {
        const pidStr = fs.readFileSync(lockFile, 'utf8').trim();
        const lockPid = Number(pidStr) || 0;
        if (lockPid === process.pid) {
          lockDetail = `当前进程持有锁 (PID=${lockPid})`;
        } else if (lockPid > 0 && isPidAlive(lockPid)) {
          lockDetail = `桥接实例运行中 (PID=${lockPid})`;
          if (boundBridgePort > 0) lockConflict = true;
        } else {
          lockDetail = `残留旧锁文件 (PID=${pidStr || 'empty'})`;
        }
      }
    } catch (err) {
      lockDetail = err?.message || 'write_failed';
    }

    const allOk = verOk && sqliteOk && rwOk && !lockConflict;
    pushCheck(checks, {
      id: 'node_sqlite',
      title: 'Node.js 运行时、SQLite 与目录权限',
      status: (!verOk || !sqliteOk || !rwOk) ? 'fail' : (lockConflict ? 'warn' : 'ok'),
      detail: `Node ${process.version}${sqliteOk ? ` · SQLite ${sqliteVer}` : ' · node:sqlite 缺失'} · state/${rwOk ? '可读写' : '只读异常'} · ${lockDetail}`,
      advice: allOk
        ? ''
        : (!verOk || !sqliteOk
            ? '请升级至 Node.js >= 22.13.0 以启用内置 node:sqlite WAL 高性能引擎。'
            : (!rwOk ? '请检查数据目录 state/ 的读写权限与磁盘剩余空间。' : '检测到另一桥接 PID 持有锁文件，请确认未重复启动双实例。')),
    });
  }

  // 2. 控制台与反向 WS 端口冲突检测
  {
    const configuredPort = Number(effectiveCfg.consolePort) || 3120;
    const activePort = Number(boundBridgePort) || 0;
    const portShifted = activePort > 0 && activePort !== configuredPort;
    const targetPort = activePort || configuredPort;
    const probe = skipNetworkProbes
      ? { ok: true, latencyMs: 0, detail: 'skipped_in_offline_test' }
      : await probeTcpEndpoint('127.0.0.1', targetPort, 1000);

    let foreignOccupied = false;
    if (!skipNetworkProbes && activePort === 0 && probe.ok) {
      const lockFile = path.join(stateDir, 'bridge.lock');
      let bridgeAlive = false;
      try {
        if (fs.existsSync(lockFile)) {
          bridgeAlive = isPidAlive(Number(fs.readFileSync(lockFile, 'utf8').trim()));
        }
      } catch {}
      if (!bridgeAlive) foreignOccupied = true;
    }

    const status = foreignOccupied ? 'fail' : (portShifted ? 'warn' : 'ok');
    const detail = portShifted
      ? `配置端口 ${configuredPort} 被占用，已自动回退绑定至 127.0.0.1:${activePort} (${probe.latencyMs}ms)`
      : (foreignOccupied
          ? `127.0.0.1:${targetPort} 已被其它非桥接程序占用 (${probe.latencyMs}ms)`
          : `127.0.0.1:${targetPort} (${probe.ok ? `监听正常 · ${probe.latencyMs}ms` : '端口空闲无冲突'})`);

    pushCheck(checks, {
      id: 'console_port',
      title: '端口占用与冲突检测',
      status,
      latencyMs: probe.latencyMs,
      detail,
      advice: foreignOccupied
        ? `端口 ${targetPort} 已被其它程序占用，请在 config.json 修改 consolePort 或释放该端口。`
        : (portShifted ? `原端口 ${configuredPort} 冲突导致回退到 ${activePort}，请同步更新 NapCat 反向 WS 端口或释放 ${configuredPort}。` : ''),
    });
  }

  // 3. OneBot / NapCat 连通性体检
  {
    const ob = effectiveCfg.onebot && typeof effectiveCfg.onebot === 'object' ? effectiveCfg.onebot : {};
    const mode = String(ob.mode || 'ws-reverse');
    const wsUrl = String(ob.wsUrl || '').trim();
    const httpUrl = String(ob.httpUrl || '').trim();
    const hasToken = Boolean(String(ob.token || ob.accessToken || '').trim());
    const revPort = Number(boundBridgePort) || Number(effectiveCfg.consolePort) || 3120;
    const revPath = ob.reversePath || '/onebot/v11/ws';

    const liveConnected = typeof onebotConnected === 'boolean'
      ? onebotConnected
      : (typeof onebotHealth?.connected === 'boolean' ? onebotHealth.connected : null);

    if (typeof liveConnected === 'boolean') {
      const acctOnline = onebotHealth?.accountOnline !== false;
      const implName = onebotHealth?.appName
        ? `${onebotHealth.appName}${onebotHealth.appVersion ? ` ${onebotHealth.appVersion}` : ''}`
        : '';
      const uidLabel = selfUserId || onebotHealth?.selfId || '';
      pushCheck(checks, {
        id: 'onebot_napcat',
        title: 'NapCat / OneBot 协议端连通性',
        status: liveConnected ? (acctOnline && hasToken ? 'ok' : (acctOnline ? 'ok' : 'warn')) : (boundBridgePort > 0 ? 'fail' : 'warn'),
        detail: liveConnected
          ? `在线（${mode}${implName ? ` · ${implName}` : ''}${uidLabel ? ` · QQ=${uidLabel}` : ''} · 账号${acctOnline ? '在线' : '离线'} · Token=${hasToken ? '已启用' : '未设'}）`
          : `未连接（模式=${mode} · 等待连入 ws://127.0.0.1:${revPort}${revPath} · Token=${hasToken ? '已设' : '未设'}）`,
        advice: !liveConnected
          ? `请在 NapCat 网络配置中添加反向 WebSocket：ws://127.0.0.1:${revPort}${revPath} 并保持 Token 一致。`
          : (!acctOnline ? '协议端已连入但 QQ 账号处于离线态，请检查 NapCat 登录状态。' : (!hasToken ? '建议设置 OneBot Access Token 增强本地鉴权。' : '')),
        quickAction: !liveConnected
          ? { type: 'jump', page: 'onboarding', target: 'section-onboarding-step2', label: '🔌 连接配置' }
          : null,
      });
    } else if (!skipNetworkProbes && (wsUrl || httpUrl)) {
      let targetHost = '127.0.0.1';
      let targetPort = 3001;
      try {
        const parsed = new URL(wsUrl || httpUrl);
        targetHost = parsed.hostname || '127.0.0.1';
        targetPort = Number(parsed.port) || (parsed.protocol === 'https:' || parsed.protocol === 'wss:' ? 443 : 80);
      } catch {}
      const probe = await probeTcpEndpoint(targetHost, targetPort, 1200);
      pushCheck(checks, {
        id: 'onebot_napcat',
        title: 'NapCat / OneBot 协议端连通性',
        status: probe.ok ? 'ok' : 'warn',
        latencyMs: probe.latencyMs,
        detail: `${targetHost}:${targetPort} (${probe.ok ? `可达 · ${probe.latencyMs}ms` : `未响应: ${probe.detail}`}) · Token=${hasToken ? '已配置' : '未设'}`,
        advice: probe.ok ? '' : '请确认 NapCat 已启动且正向 WS / HTTP 端口配置一致。',
      });
    } else {
      pushCheck(checks, {
        id: 'onebot_napcat',
        title: 'NapCat / OneBot 协议端连通性',
        status: mode === 'ws-reverse' ? 'ok' : 'warn',
        detail: `模式=${mode}（反向 WS 端点 ws://127.0.0.1:${revPort}${revPath}） · Token=${hasToken ? '已配置' : '未设'}`,
        advice: hasToken ? '' : '建议在控制台配置 OneBot Access Token 防止未授权接入。',
      });
    }
  }

  // 4. 白名单与主人账号安全边界
  {
    const gCnt = Array.isArray(effectiveCfg.allow?.groups) ? effectiveCfg.allow.groups.length : 0;
    const pCnt = Array.isArray(effectiveCfg.allow?.private) ? effectiveCfg.allow.private.length : 0;
    const ownerQq = String(effectiveCfg.ownerQQ || '').trim();
    const hasAnyTarget = gCnt > 0 || pCnt > 0;
    pushCheck(checks, {
      id: 'whitelist_guard',
      title: '白名单与主人账号护栏',
      status: hasAnyTarget ? 'ok' : (skipNetworkProbes ? 'ok' : 'warn'),
      detail: `主人QQ=${ownerQq || '未设'} · 白名单群聊 ${gCnt} 个 · 私聊好友 ${pCnt} 位`,
      advice: !hasAnyTarget
        ? '当前白名单为空（默认安全拦截所有未授权会话），请前往「群与白名单」至少勾选 1 个群或好友。'
        : (!ownerQq ? '建议填写主人 QQ 号，以便区分管理员指令与私聊跨会话特权防护。' : ''),
      quickAction: !hasAnyTarget
        ? { type: 'jump', page: 'whitelist', label: '🛡️ 配置白名单' }
        : null,
    });
  }

  // 5. Antigravity 客户端版本兼容性与多推理引擎（含 OpenAI 兼容 / Google Gemini API）
  let discoveredLsEndpoint = null;
  const configuredBackendMode = String(agyLiveStatus?.backendMode || effectiveCfg?.agy?.backendMode || 'auto').trim();
  const extInfo = agyLiveStatus?.externalApi || maskExternalApiConfig(effectiveCfg?.agy?.externalApi);
  {
    if (!skipNetworkProbes && !isExternalChatBackendMode(configuredBackendMode)) {
      try {
        discoveredLsEndpoint = await discoverClientLanguageServer({ force: false, fetchImpl, homeDir });
      } catch {}
    }
    const agyBin = resolveAgyBinary(effectiveCfg?.agy?.binaryPath || '', { dataDir: resolvedRoot });
    let agyBinExists = false;
    try { agyBinExists = Boolean(agyBin && fs.existsSync(agyBin) && fs.statSync(agyBin).isFile()); } catch {}

    if (isExternalChatBackendMode(configuredBackendMode)) {
      const isGem = configuredBackendMode === 'gemini-api';
      const extReady = isGem ? Boolean(extInfo?.geminiReady) : Boolean(extInfo?.openaiReady);
      const engineReady = typeof engineReadyOverride === 'boolean'
        ? engineReadyOverride
        : Boolean(extReady || skipNetworkProbes);
      pushCheck(checks, {
        id: 'antigravity_engine',
        title: 'AI 推理引擎与外部 API 连通配置',
        status: engineReady ? 'ok' : (boundBridgePort > 0 ? 'fail' : 'warn'),
        detail: isGem
          ? `Google Gemini 官方 API 直连 · 模型=${extInfo?.geminiModel || 'gemini-2.5-flash'} · API Key=${extInfo?.hasGeminiApiKey ? `已配置(${extInfo.geminiApiKeyPreview})` : '未配置'}`
          : `OpenAI 兼容 API 直连 (${extInfo?.openaiBaseUrl || '未填 Base URL'}) · 模型=${extInfo?.openaiModel || '未填'} · API Key=${extInfo?.hasOpenaiApiKey ? `已配置(${extInfo.openaiApiKeyPreview})` : (extReady ? '本地免密端点' : '未配置')}`,
        advice: engineReady
          ? ''
          : '请前往「模型与思考 -> AI 推理引擎」填写完整的 Base URL、API Key 与模型名称。',
        quickAction: !engineReady
          ? { type: 'jump', page: 'models', label: '🧠 配置 API' }
          : null,
      });
    } else {
      const lsVerRaw = String(discoveredLsEndpoint?.lsVersion || agyLiveStatus?.clientLsVersion || '').trim();
      const lsSemver = lsVerRaw ? parseSemver(lsVerRaw) : null;
      const lsVerCompat = !lsSemver || lsSemver[0] === 0 || compareSemver(lsSemver, [1, 15, 0]) >= 0;

      const cbOpen = Boolean(agyLiveStatus?.circuitBreaker?.open);
      const quotaFallbackOn = Boolean(agyLiveStatus?.quotaFallbackActive || extInfo?.fallbackReady);
      const isoNow = resolveEffectiveBotAgyHome(effectiveCfg.agy || {}, { dataDir: resolvedRoot });
      const isoCreds = isoNow.enabled ? inspectBotAgyHomeCredentials(isoNow.effectiveHome) : null;
      const backendMode = agyLiveStatus?.backend || configuredBackendMode || 'auto';
      const isoMissingCliAuth = Boolean(isoNow.enabled && backendMode === 'agy-cli' && !isoCreds?.hasCredentials);

      const engineReady = typeof engineReadyOverride === 'boolean'
        ? engineReadyOverride
        : Boolean(discoveredLsEndpoint || agyBinExists || extInfo?.fallbackReady || skipNetworkProbes);

      pushCheck(checks, {
        id: 'antigravity_engine',
        title: 'Antigravity 客户端版本兼容性与推理引擎',
        status: !engineReady
          ? (boundBridgePort > 0 ? 'fail' : 'warn')
          : ((!lsVerCompat || (cbOpen && !quotaFallbackOn) || isoMissingCliAuth) ? 'warn' : 'ok'),
        detail: [
          discoveredLsEndpoint
            ? `Client LS 在线 (${discoveredLsEndpoint.address}${lsVerRaw ? ` · v${lsVerRaw}${lsVerCompat ? ' 兼容' : ' 版本偏旧'}` : ''})`
            : (agyLiveStatus?.backend === 'client-ls' && engineReady ? 'Client LS 内置通道已连接' : '桌面 Client LS 未检出'),
          agyBinExists ? `agy CLI 就绪` : '独立 CLI 免装模式',
          isoNow.enabled ? `目录隔离(${isoCreds?.hasCredentials ? '凭据就绪' : '待同步凭据'})` : '',
          extInfo?.autoFallbackOnQuota
            ? `429备用API(${extInfo.fallbackReady ? `${extInfo.effectiveFallbackProvider}就绪` : '待配Key'})`
            : '',
          cbOpen ? (quotaFallbackOn ? '⚡ 429 冷却期间已由备用 API 无感接管' : '⚠️ 429 熔断冷却中') : '',
        ].filter(Boolean).join(' · '),
        advice: !engineReady
          ? '请保持 Google Antigravity 桌面客户端开启，或前往「模型与思考」配置独立 agy CLI / OpenAI 兼容与 Gemini API。'
          : (!lsVerCompat
              ? `检测到客户端 LS 版本 v${lsVerRaw} 偏旧，建议更新 Antigravity 客户端以获得稳定的连接池与 MCP 兼容性。`
              : (isoMissingCliAuth
                  ? '已开启独立 botAgyHome 隔离目录但缺少 CLI 登录凭据，请点击「同步桌面端登录凭据」。'
                  : (cbOpen && !quotaFallbackOn ? '上游触发 429 限流保护，可开启「额度耗尽自动切换备用 API」实现零中断续聊。' : ''))),
        quickAction: (!engineReady || isoMissingCliAuth)
          ? { type: 'jump', page: 'models', label: '🧠 引擎设置' }
          : null,
      });
    }
  }

  // 6. 客户端 OneBot MCP 就绪态 + 只读域限 & 出站防泄露守卫
  {
    const fastCfg = effectiveCfg.socialV2?.fastPath || {};
    const replyGuardOn = fastCfg.replyGuard !== false;
    const slimMcpOn = fastCfg.clientLsSlimMcp !== false;
    const rawRoMode = fastCfg.scopedReadOnlyMcp ?? 'auto';
    const roLabel = rawRoMode === true ? '严格只读' : (rawRoMode === false ? '会话锁死' : '群聊动态零写工具(auto)');
    const guardSuffix = `reply_guard=${replyGuardOn ? '开启' : '关闭'} · 域限MCP=${roLabel} · 免CLI瘦身=${slimMcpOn ? '开启' : '关闭'}`;

    if (skipNetworkProbes) {
      pushCheck(checks, {
        id: 'client_mcp_guard',
        title: 'OneBot MCP 服务与出站防泄露守卫',
        status: replyGuardOn ? 'ok' : 'warn',
        detail: `离线模式跳过 LS RPC · ${guardSuffix}`,
        advice: replyGuardOn ? '' : '建议保持 socialV2.fastPath.replyGuard 开启以拦截密钥/路径回显泄露。',
      });
    } else if (discoveredLsEndpoint) {
      let mcpStatus = 'warn';
      let mcpDetail = `尚未读取到客户端 MCP 列表 · ${guardSuffix}`;
      let mcpAdvice = '如群聊提示 MCP 工具不可用，可点击右侧「一键刷新 MCP」重新挂载。';
      let mcpFix = { type: 'fix', fixAction: 'refresh_mcp', label: '🔄 一键刷新 MCP' };
      try {
        const statesRes = await callClientLsRpc(
          discoveredLsEndpoint,
          'exa.language_server_pb.LanguageServerService/GetMcpServerStates',
          {},
          3500,
        );
        const list = Array.isArray(statesRes?.states) ? statesRes.states : [];
        const onebotMcp = list.find(
          (s) => String(s?.spec?.originalServerName || '').toLowerCase() === 'onebot'
            || /(?:^|[_:/-])onebot$/i.test(String(s?.spec?.serverName || '')),
        );
        const toolCnt = Array.isArray(onebotMcp?.tools) ? onebotMcp.tools.length : 0;
        if (onebotMcp && onebotMcp.status === 'MCP_SERVER_STATUS_READY' && toolCnt > 0) {
          mcpStatus = replyGuardOn ? 'ok' : 'warn';
          const slimTag = toolCnt <= 55 ? ' [client_ls_slim 极速瘦身]' : '';
          mcpDetail = `${onebotMcp.spec.serverName} READY (${toolCnt} 个工具${slimTag}) · ${guardSuffix}`;
          mcpAdvice = !replyGuardOn
            ? '建议开启 reply_guard 出站防泄露守卫。'
            : (slimMcpOn && toolCnt > 75 ? '检测到客户端仍缓存旧版全量 MCP 定义，可在总览极速面板点击「热刷极速 MCP」立即减负 66%+。' : '');
          mcpFix = (slimMcpOn && toolCnt > 75) ? { type: 'fix', fixAction: 'refresh_mcp', label: '🔄 切换极速瘦身 MCP' } : null;
        } else {
          mcpStatus = boundBridgePort > 0 ? 'fail' : 'warn';
          mcpDetail = `${onebotMcp?.spec?.serverName || 'onebot'} 未就绪 (status=${onebotMcp?.status || 'missing'}, tools=${toolCnt}) · ${guardSuffix}`;
          mcpAdvice = '可点击「一键刷新 MCP」自动通知 Antigravity 重新拉起 OneBot MCP 服务。';
        }
      } catch {}
      pushCheck(checks, {
        id: 'client_mcp_guard',
        title: 'OneBot MCP 服务与出站防泄露守卫',
        status: mcpStatus,
        detail: mcpDetail,
        advice: mcpAdvice,
        quickAction: mcpFix,
      });
    } else if (isExternalChatBackendMode(configuredBackendMode)) {
      pushCheck(checks, {
        id: 'client_mcp_guard',
        title: '纯 API 单轮信封协议与出站防泄露守卫',
        status: replyGuardOn ? 'ok' : 'warn',
        detail: `外部纯 API 模式（宿主原生接管 <cat-reply>/<lookup/> 协议与预缓存看图，免挂载 MCP） · ${guardSuffix}`,
        advice: replyGuardOn ? '' : '建议保持 socialV2.fastPath.replyGuard 开启以拦截密钥/路径回显泄露。',
      });
    } else {
      pushCheck(checks, {
        id: 'client_mcp_guard',
        title: 'OneBot MCP 服务与出站防泄露守卫',
        status: 'warn',
        detail: `客户端 LS 未连接，暂无法探测 MCP 状态 · ${guardSuffix}`,
        advice: '启动 Antigravity 桌面客户端后可实时探测并一键热刷新 OneBot MCP。',
      });
    }
  }

  // 7. FFmpeg 媒体与雪碧图工具链
  {
    const autoFf = probeFfmpegExecutable({
      ffmpegPath: ffmpegBin || effectiveCfg?.socialV2?.voice?.ffmpegPath || null,
      extraRoots: [effectiveCfg?.wechat?.whaleWebhook?.managedLauncher?.installDir || ''],
    });
    const candidateFfmpeg = autoFf.available
      ? autoFf.path
      : String(ffmpegBin || effectiveCfg?.socialV2?.voice?.ffmpegPath || process.env.FFMPEG_PATH || 'ffmpeg').trim();
    const ffProbe = await probeBinaryVersion(candidateFfmpeg, ['-version'], 2000);
    const viaHint = ffProbe.ok && autoFf.available && autoFf.via && autoFf.via !== 'PATH'
      ? ` [${autoFf.via}]`
      : '';
    pushCheck(checks, {
      id: 'ffmpeg_media',
      title: 'FFmpeg 语音转码与分镜雪碧图工具链',
      status: ffProbe.ok ? 'ok' : 'warn',
      detail: ffProbe.ok
        ? `${ffProbe.version}${viaHint}`
        : `未检出 ffmpeg (${ffProbe.error} · GIF 动图已自动启用纯 JS 首帧 PNG 识别兜底)`,
      advice: ffProbe.ok
        ? ''
        : '安装 FFmpeg 加入系统 PATH（或启动内置 whale-girl 运行时）后可解锁 QQ 语音收发转码、GIF 多帧网格与 B 站 3×3 九宫格分镜看片。',
    });
  }

  // 8. IP 固定防 SSRF、22 项动作权限与无密钥子进程沙箱
  {
    let ssrfGuardOk = false;
    try {
      const blockedLoopback = isPrivateIp('127.0.0.1') && isPrivateIp('::ffff:127.0.0.1');
      let threwOnLoopback = false;
      try { createPinnedLookup('127.0.0.1'); } catch { threwOnLoopback = true; }
      ssrfGuardOk = blockedLoopback && threwOnLoopback;
    } catch {}

    const permSnap = botPermissions?.getConfig?.() || null;
    const unlockedRisks = permSnap?.global
      ? HIGH_RISK_PERMISSION_ACTIONS.filter((act) => permSnap.global[act] === true)
      : [];

    const extStats = extensionManager?.getStats?.() || null;
    const sandboxOk = extStats ? extStats.sandboxed !== false : true;
    const extErrs = Number(extStats?.errorTotal) || 0;

    const status = !ssrfGuardOk ? 'fail' : ((!sandboxOk || extErrs > 0 || unlockedRisks.length > 0) ? 'warn' : 'ok');
    pushCheck(checks, {
      id: 'security_sandbox_ssrf',
      title: `防 SSRF 固定 IP、${PERMISSION_ACTIONS.length} 项细粒度权限与插件沙箱`,
      status,
      detail: [
        `防SSRF=${ssrfGuardOk ? 'IP固定校验正常' : '异常'}`,
        `权限表=${PERMISSION_ACTIONS.length}项不可变(${unlockedRisks.length ? `已放开高危:${unlockedRisks.join(',')}` : `${HIGH_RISK_PERMISSION_ACTIONS.length}项高危默认锁死`})`,
        extStats
          ? `扩展沙箱=${sandboxOk ? '无密钥子进程' : '主进程'}(启用=${extStats.enabledCount}/${extStats.total}${extErrs ? `, 异常=${extErrs}` : ''})`
          : '扩展沙箱=无密钥子进程就绪',
      ].join(' · '),
      advice: unlockedRisks.length > 0
        ? `当前全局放开了高危群管动作 (${unlockedRisks.join(' / ')})，建议仅在受信任单群覆写开启。`
        : (extErrs > 0 ? '部分热插拔扩展存在运行报错，可前往「扩展插件」面板查看详细错误日志。' : ''),
      quickAction: unlockedRisks.length > 0
        ? { type: 'jump', page: 'memory', target: 'section-bot-permissions', label: '🔒 检查权限表' }
        : (extErrs > 0 ? { type: 'jump', page: 'operations', target: 'section-extensions', label: '🧩 排查扩展' } : null),
    });
  }

  // 9. 统一 runtime.db WAL、worker_threads 慢通道与记忆 DLQ
  {
    let dlqPending = 0;
    let dlqFailed = 0;
    let wikiCount = 0;
    let runtimeStats = null;
    try {
      if (sqliteMemory && typeof sqliteMemory.getDlqStats === 'function') {
        const ds = sqliteMemory.getDlqStats();
        dlqPending = Number(ds?.pending) || 0;
        dlqFailed = Number(ds?.failed) || 0;
        wikiCount = Number(ds?.wikiPages) || 0;
      }
      if (runtimeDb && typeof runtimeDb.getQueueStats === 'function') {
        runtimeStats = runtimeDb.getQueueStats();
      }
    } catch {}
    const walOk = !runtimeStats || runtimeStats.journalMode === 'wal' || runtimeStats.journalMode === 'memory';
    const slowPending = Number(runtimeStats?.slow?.pending) || 0;
    const slowFailed = Number(runtimeStats?.slow?.failed) || 0;
    const workerEnabled = slowWorkerPool ? true : (effectiveCfg.socialV2?.fastPath?.workerOffload !== false);

    let quickAction = null;
    if (dlqPending > 0) {
      quickAction = { type: 'fix', fixAction: 'replay_dlq', label: `📮 重放 DLQ (${dlqPending})` };
    } else if (slowFailed > 0 || (Number(runtimeStats?.slow?.running) || 0) > 0) {
      quickAction = { type: 'fix', fixAction: 'recover_tasks', label: '🔧 恢复慢队列' };
    }

    const autoHealEnabled = autoHealStatus ? autoHealStatus.running !== false : true;
    const autoHealRepairs = Number(autoHealStatus?.totalRepairs) || 0;

    pushCheck(checks, {
      id: 'sqlite_wal_health',
      title: 'SQLite WAL 统一运行时库、慢线程与记忆 DLQ',
      status: !walOk ? 'fail' : ((dlqPending > 0 || slowFailed > 0) ? 'warn' : 'ok'),
      detail: [
        runtimeStats
          ? `runtime.db (${runtimeStats.journalMode.toUpperCase()}, 会话=${runtimeStats.sessionRows}, 慢队列待处理=${slowPending}${slowFailed ? `, 失败=${slowFailed}` : ''})`
          : 'runtime.db WAL 主读源就绪',
        `worker_threads=${workerEnabled ? '开启' : '关闭'}`,
        `静默自愈=${autoHealEnabled ? `开启(10min${autoHealRepairs ? `·已修复${autoHealRepairs}次` : ''})` : '关闭'}`,
        `Wiki页=${wikiCount}`,
        `记忆DLQ待重放=${dlqPending}${dlqFailed ? ` (超限=${dlqFailed})` : ''}`,
      ].join(' · '),
      advice: dlqPending > 0
        ? `检测到 ${dlqPending} 条记忆提炼失败任务暂存于死信队列，点击「重放 DLQ」或前往记忆页即可零丢失恢复。`
        : (slowFailed > 0 ? '存在执行超限的后台慢任务，可点击「恢复慢队列」重置并清理。' : ''),
      quickAction,
    });
  }

  // 10. 第 20 轮预洗白弹性会话轮转与省流护栏
  {
    const fastOn = effectiveCfg.socialV2?.fastPath?.enabled !== false;
    const lazyOn = effectiveCfg.socialV2?.fastPath?.lazyPrompt !== false;
    const maxTurns = Number(effectiveCfg.agy?.contextGuard?.maxTurnsPerConv) || 20;
    const leadTurns = Number(effectiveCfg.agy?.contextGuard?.preWashLeadTurns) || 4;
    const poolCap = Number(effectiveCfg.agy?.contextGuard?.maxActiveGroupPool) || 5;
    const poolStats = elasticRollover?.getPoolStats?.() || null;
    const lockWake = effectiveCfg.socialV2?.wake?.lockAgentWakeOverride !== false;
    const preWait = effectiveCfg.socialV2?.wake?.preSleepWaitEnabled === true;

    pushCheck(checks, {
      id: 'elastic_rollover_eco',
      title: '预洗白弹性轮转与极速省流护栏',
      status: (!preWait && lockWake && fastOn) ? 'ok' : 'warn',
      detail: [
        `单轮信封=${fastOn ? '开' : '关'}`,
        `懒加载指南=${lazyOn ? '开' : '关'}`,
        `弹性轮转=第${Math.max(1, maxTurns - leadTurns)}轮预洗白/第${maxTurns}轮无感接力`,
        `活跃群池=${poolStats ? `${poolStats.activeGroups?.length || 0}/${poolStats.maxActiveGroupPool || poolCap}` : `上限K=${poolCap}`}`,
        `5分钟蹲守=${preWait ? '开(耗额)' : '关'}`,
      ].join(' · '),
      advice: preWait
        ? '建议在「二代仿真」关闭沉睡前 5 分钟强制蹲守，可节省 40% 以上无效唤醒步数。'
        : (!fastOn ? '建议开启 socialV2.fastPath 单轮出站信封，免去每次发言的 MCP 工具往返延迟。' : ''),
      quickAction: preWait
        ? { type: 'jump', page: 'v2', label: '⚡ 优化省流设置' }
        : null,
    });
  }

  const failCount = checks.filter((c) => c.status === 'fail').length;
  const warnCount = checks.filter((c) => c.status === 'warn').length;
  const okCount = checks.filter((c) => c.status === 'ok').length;
  const status = failCount > 0 ? 'unhealthy' : (warnCount > 0 ? 'degraded' : 'healthy');
  const score = Math.max(0, Math.round(((okCount + warnCount * 0.6) / Math.max(1, checks.length)) * 100));

  return {
    ok: failCount === 0,
    status,
    score,
    counts: { total: checks.length, ok: okCount, warn: warnCount, fail: failCount },
    summary: `通过 ${okCount}/${checks.length} 项检查${warnCount ? `，${warnCount} 项建议关注` : ''}${failCount ? `，${failCount} 项异常` : ''}`,
    durationMs: Date.now() - startedAt,
    checkedAt: new Date().toISOString(),
    nodeVersion: process.version,
    dataDir: resolvedRoot,
    autoHeal: autoHealStatus || null,
    checks,
  };
}
