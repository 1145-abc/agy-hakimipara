/**
 * 控制台接入通道（OneBot / 微信 / 启动器）、AI 推理引擎配置与角色卡快照管理路由
 * (src/routes/console-admin-transports-and-roles.js)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, spawn as spawnDetached } from 'node:child_process';
import {
  ONEBOT_PRESETS,
  ONEBOT_MODES,
  normalizeOneBotConfig,
  probeOneBotConnection,
  discoverLocalOneBotConfig,
  text,
} from '../onebot-client.js';
import {
  DEFAULT_ONEBOT_LAUNCHER_CONFIG,
  normalizeOneBotLauncherConfig,
} from '../onebot-launcher.js';
import {
  makePlatformKey,
  contactCompositeKey,
  validateRouteSessionTarget,
} from '../platform-key.js';
import {
  AGY_BACKEND_MODES,
  buildIsolatedAgyLoginCommand,
  buildWindowsDetachedLoginSpawnSpec,
  DEFAULT_AGY_MODEL,
  inspectBotAgyHomeCredentials,
  normalizeMaxConcurrentTurns,
  resolveDefaultBotAgyHome,
  resolveEffectiveBotAgyHome,
  syncBotAgyHomeCredentials,
  validateSafeAgyBinaryPath,
  validateSafeBotAgyHomePath,
} from '../agy-client.js';
import {
  isExternalChatBackendMode,
  maskExternalApiConfig,
  normalizeExternalApiConfig,
  probeExternalChatModels,
  testExternalChatConnectivity,
} from '../external-chat-backend.js';
import { resolveNodeRuntimeExecutable } from '../runtime-paths.js';
import {
  listRoleSnapshots,
  readRoleSnapshot,
  extractRoleMetadata,
  mergeSnapshotKeepingCurrentAvatar,
  roleCharStats,
  roleSectionReport,
  saveRoleSnapshot,
} from '../role-card.js';
import { computeRoleContentSha256 } from '../role-cocreate-and-share.js';
import { filterRealFriends } from '../contacts-filter.js';
import { maskWhaleWebhookConfig } from '../whale-wechat-adapter.js';

const AGY_DEFAULT_MODEL = DEFAULT_AGY_MODEL;
const AGY_DEFAULT_EFFORT = 'low';

export function createConsoleAdminTransportsAndRolesRoutes(ctx) {
  return async function handleConsoleAdminTransportsAndRoles(req, _res, url, { readBody, sendJson }) {
    const cfg = ctx.cfg;
    const ROOT = ctx.ROOT;
    const STATE_DIR = ctx.STATE_DIR;
    const api = ctx.api;
    const bot = ctx.bot;
    const isAgyBackend = Boolean(ctx.isAgyBackend);
    const readConfigObject = ctx.readConfigObject;
    const readJsonSafe = ctx.readJsonSafe;
    const atomicWriteJson = ctx.atomicWriteJson;
    const atomicWriteText = ctx.atomicWriteText;
    const unwrap = ctx.unwrap;
    const withTimeout = ctx.withTimeout;
    const DSH_CONTROL_TIMEOUT_MS = ctx.DSH_CONTROL_TIMEOUT_MS;
    const log = ctx.log;

    // ── OneBot v11 可视化接入配置、在线测试、联系人拉取与内部只读代理 ─────
    if (req.method === 'GET' && url.pathname === '/api/onebot/config') {
      const ob = normalizeOneBotConfig(cfg.onebot);
      sendJson({
        ok: true,
        onebot: {
          preset: ob.preset,
          mode: ob.mode,
          wsUrl: ob.wsUrl,
          httpUrl: ob.httpUrl,
          reversePath: ob.reversePath,
          hasToken: Boolean(ob.accessToken),
          hasHttpToken: Boolean(ob.httpAccessToken),
          tokenInQuery: ob.tokenInQuery,
          silenceWarnMs: ob.silenceWarnMs,
        },
        consolePort: ctx.boundBridgePort,
        reverseWsUrl: `ws://127.0.0.1:${ctx.boundBridgePort}${ob.reversePath}`,
        presets: ONEBOT_PRESETS.filter((p) => !p.hiddenInOnebotOnboarding),
        modes: ONEBOT_MODES,
        health: ctx.onebotHealthSnapshot(),
        self: bot?.selfInfo || (ctx.selfUserId ? { user_id: ctx.selfUserId, nickname: ctx.selfDisplayName } : null),
        implementation: bot?.peerImplementation || null,
        agy: await (async () => {
          const ls = await api.refreshClientLsStatus({ force: false });
          const live = api.getLiveStatus?.() || {};
          const iso = resolveEffectiveBotAgyHome(cfg.agy || {}, { dataDir: ROOT });
          const targetHome = iso.effectiveHome || iso.defaultHome;
          const targetCreds = inspectBotAgyHomeCredentials(targetHome);
          const desktopCreds = inspectBotAgyHomeCredentials(os.homedir());
          const loginCommand = buildIsolatedAgyLoginCommand({
            binaryPath: live.binaryPath || cfg.agy?.binaryPath || '',
            botAgyHome: targetHome,
          });
          return {
            backendMode: api.backendMode || cfg.agy?.backendMode || 'auto',
            activeBackend: live.backend || 'client-ls',
            clientLsConnected: Boolean(ls.connected),
            clientLsAddress: ls.address || '',
            binaryPath: cfg.agy?.binaryPath || '',
            resolvedBinaryPath: live.binaryPath || '',
            binaryExists: Boolean(live.binaryExists),
            model: live.defaultModel || cfg.agy?.model || AGY_DEFAULT_MODEL,
            agyModel: cfg.agy?.model || AGY_DEFAULT_MODEL,
            effort: cfg.agy?.effort || AGY_DEFAULT_EFFORT,
            externalApi: api.getExternalApiConfig?.({ maskSecret: true }) || maskExternalApiConfig(cfg.agy?.externalApi),
            quotaFallbackActive: Boolean(live.quotaFallbackActive),
            quotaFallbackBackend: live.quotaFallbackBackend || '',
            botAgyHomeEnabled: iso.enabled,
            botAgyHome: iso.effectiveHome,
            botAgyHomePath: iso.customPath,
            botAgyHomeDefault: iso.defaultHome,
            botAgyHomeStatus: {
              isolated: iso.enabled,
              effectiveHome: iso.effectiveHome,
              targetHome,
              exists: targetCreds.exists,
              hasCredentials: targetCreds.hasCredentials,
              credentialFilesCount: targetCreds.credentialFiles.length,
              credentialFiles: targetCreds.credentialFiles,
              hasThirdPartyPluginsOrHooks: targetCreds.hasThirdPartyPluginsOrHooks,
              lastSyncedAt: targetCreds.lastSyncedAt,
              desktopHasCredentials: desktopCreds.hasCredentials,
              desktopCredentialFilesCount: desktopCreds.credentialFiles.length,
              loginCommand,
            },
          };
        })(),
        dataDir: ROOT,
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/onebot/config') {
      const body = await readBody();
      const prev = normalizeOneBotConfig(cfg.onebot);
      const hasExplicitAccessToken = typeof body.accessToken === 'string' && body.accessToken.trim() !== '';
      const hasExplicitHttpToken = typeof body.httpAccessToken === 'string' && body.httpAccessToken.trim() !== '';
      let nextToken = prev.accessToken;
      let nextHttpTok = prev.httpAccessToken;
      if (body.clearToken === true) {
        nextToken = '';
        nextHttpTok = '';
      } else {
        if (hasExplicitAccessToken) {
          nextToken = body.accessToken.trim();
          nextHttpTok = hasExplicitHttpToken ? body.httpAccessToken.trim() : '';
        } else if (hasExplicitHttpToken) {
          nextHttpTok = body.httpAccessToken.trim();
        }
      }
      let nextOb = normalizeOneBotConfig({
        preset: body.preset ?? prev.preset,
        mode: body.mode ?? prev.mode,
        wsUrl: body.wsUrl !== undefined ? body.wsUrl : prev.wsUrl,
        httpUrl: body.httpUrl !== undefined ? body.httpUrl : prev.httpUrl,
        reversePath: body.reversePath !== undefined ? body.reversePath : prev.reversePath,
        accessToken: nextToken,
        httpAccessToken: nextHttpTok,
        tokenInQuery: body.tokenInQuery !== undefined ? Boolean(body.tokenInQuery) : prev.tokenInQuery,
        silenceWarnMs: body.silenceWarnMs ?? prev.silenceWarnMs,
      });
      const runReconfigure = async (targetOb) => {
        let t = null;
        try {
          return await Promise.race([
            bot.reconfigure(targetOb),
            new Promise((resolve) => {
              t = setTimeout(() => resolve({
                ...bot.activeTransportSummary,
                lastError: bot.lastError || '连接切换耗时较长，后台继续重连中',
              }), 11_000);
            }),
          ]);
        } finally {
          if (t) clearTimeout(t);
        }
      };
      let summary = await runReconfigure(nextOb);
      let autoImportedFrom = null;

      if (
        !hasExplicitAccessToken
        && !body.clearToken
        && nextOb.mode !== 'ws-reverse'
        && !bot.isConnected
        && (!nextOb.accessToken || /401|403|鉴权/.test(String(summary?.lastError || '')))
      ) {
        try {
          const autoCfg = await discoverLocalOneBotConfig('', { preferredPreset: nextOb.preset });
          if (autoCfg?.ok && autoCfg.accessToken) {
            const foundTok = autoCfg.accessToken;
            const foundHTok = autoCfg.httpAccessToken || '';
            const candidateOb = normalizeOneBotConfig({
              ...nextOb,
              wsUrl: body.wsUrl || autoCfg.wsUrl || nextOb.wsUrl,
              httpUrl: body.httpUrl !== undefined ? (body.httpUrl || autoCfg.httpUrl) : (autoCfg.httpUrl || nextOb.httpUrl),
              accessToken: foundTok,
              httpAccessToken: foundHTok,
            });
            const retrySummary = await bot.reconfigure(candidateOb);
            if (bot.isConnected) {
              nextOb = candidateOb;
              summary = retrySummary;
              autoImportedFrom = `${autoCfg.framework} (${autoCfg.fileName})`;
              log(`控制台：已自动从本机 ${autoImportedFrom} 同步令牌并成功建立连接`);
            } else {
              await bot.reconfigure(nextOb);
            }
          }
        } catch {}
      }

      const configFile = path.join(ROOT, 'config.json');
      const file = readConfigObject(configFile);
      const existingLauncher = file.onebot && typeof file.onebot === 'object' ? file.onebot.launcher : undefined;
      file.onebot = existingLauncher !== undefined ? { ...nextOb, launcher: existingLauncher } : nextOb;
      atomicWriteJson(configFile, file);
      cfg.onebot = nextOb;
      if (ctx.wechatBot && prev.accessToken !== nextOb.accessToken) {
        try {
          const { accessToken } = nextOb;
          await ctx.wechatBot.reconfigure({
            mode: 'ws-reverse',
            reversePath: cfg.wechat?.reversePath || '/onebot/v11/wechat',
            strictReversePath: true,
            accessToken,
          });
        } catch {}
      }
      ctx.onebotHealth.connected = Boolean(bot.isConnected);
      if (bot.selfInfo?.nickname) {
        ctx.selfNickname = String(bot.selfInfo.nickname).toLowerCase();
        ctx.selfDisplayName = String(bot.selfInfo.nickname).trim();
      }
      if (bot.selfInfo?.user_id != null) {
        ctx.selfUserId = String(bot.selfInfo.user_id);
      }
      log(`控制台：已更新 OneBot 接入配置（preset=${nextOb.preset}, mode=${nextOb.mode}, connected=${Boolean(bot.isConnected)}）`);
      sendJson({
        ok: true,
        autoImportedFrom,
        onebot: {
          ...nextOb,
          accessToken: undefined,
          httpAccessToken: undefined,
          hasToken: Boolean(nextOb.accessToken),
          hasHttpToken: Boolean(nextOb.httpAccessToken),
        },
        reverseWsUrl: `ws://127.0.0.1:${ctx.boundBridgePort}${nextOb.reversePath}`,
        transport: summary,
        self: bot.selfInfo || (ctx.selfUserId ? { user_id: ctx.selfUserId, nickname: ctx.selfDisplayName } : null),
        implementation: bot.peerImplementation || null,
        health: ctx.onebotHealthSnapshot(),
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/onebot/reset') {
      const prev = normalizeOneBotConfig(cfg.onebot);
      const { onebot: cleanOb, transport } = bot.resetConnection({ silenceWarnMs: prev.silenceWarnMs });

      const configFile = path.join(ROOT, 'config.json');
      const file = readConfigObject(configFile);
      const existingLauncher = file.onebot && typeof file.onebot === 'object' ? file.onebot.launcher : undefined;
      file.onebot = existingLauncher !== undefined ? { ...cleanOb, launcher: existingLauncher } : cleanOb;
      atomicWriteJson(configFile, file);
      cfg.onebot = cleanOb;

      ctx.onebotHealth.connected = false;
      ctx.onebotHealth.lastPacketAt = 0;
      ctx.onebotHealth.lastPacketKind = '';
      ctx.onebotHealth.accountOnline = null;
      ctx.onebotHealth.good = null;
      ctx.onebotHealth.goodSource = '';
      ctx.onebotHealth.goodError = '';
      ctx.onebotHealth.goodCheckedAt = 0;
      ctx.onebotHealth.degraded = false;
      ctx.onebotHealth.reason = '';
      ctx.selfUserId = '';
      ctx.selfNickname = '';
      ctx.selfDisplayName = '';

      log('控制台：已一键清理旧 OneBot 连接配置并断开现有连接');
      sendJson({
        ok: true,
        onebot: {
          ...cleanOb,
          accessToken: undefined,
          httpAccessToken: undefined,
          hasToken: false,
          hasHttpToken: false,
        },
        reverseWsUrl: `ws://127.0.0.1:${ctx.boundBridgePort}${cleanOb.reversePath}`,
        transport,
        self: null,
        implementation: null,
        health: ctx.onebotHealthSnapshot(),
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/onebot/test') {
      const body = await readBody();
      const prev = normalizeOneBotConfig(cfg.onebot);
      const hasExplicitAccessToken = typeof body.accessToken === 'string' && body.accessToken.trim() !== '';
      const hasExplicitHttpToken = typeof body.httpAccessToken === 'string' && body.httpAccessToken.trim() !== '';
      let testToken = prev.accessToken;
      let testHttpTok = prev.httpAccessToken;
      if (body.clearToken === true) {
        testToken = '';
        testHttpTok = '';
      } else {
        if (hasExplicitAccessToken) {
          testToken = body.accessToken.trim();
          testHttpTok = hasExplicitHttpToken ? body.httpAccessToken.trim() : '';
        } else if (hasExplicitHttpToken) {
          testHttpTok = body.httpAccessToken.trim();
        }
      }
      const candidate = normalizeOneBotConfig({
        preset: body.preset ?? prev.preset,
        mode: body.mode ?? prev.mode,
        wsUrl: body.wsUrl !== undefined ? body.wsUrl : prev.wsUrl,
        httpUrl: body.httpUrl !== undefined ? body.httpUrl : prev.httpUrl,
        reversePath: body.reversePath !== undefined ? body.reversePath : prev.reversePath,
        accessToken: testToken,
        httpAccessToken: testHttpTok,
        tokenInQuery: body.tokenInQuery !== undefined ? Boolean(body.tokenInQuery) : prev.tokenInQuery,
      });
      const probeRes = await probeOneBotConnection(candidate, bot);
      sendJson(probeRes);
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/onebot/import-local') {
      const body = await readBody();
      const detected = await discoverLocalOneBotConfig(body.path ?? '', { preferredPreset: body.preset ?? '' });
      sendJson(detected, detected.ok ? 200 : 404);
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/onebot/contacts') {
      const qqAvailable = Boolean(bot.isConnected || cfg.onebot?.httpUrl);
      const wxAvailable = Boolean(ctx.wechatBot?.isConnected);
      const whaleAvailable = Boolean(
        ctx.whaleWechatAdapter
        && (ctx.whaleWechatAdapter.isOnline?.() || ctx.whaleWechatAdapter.hasMappedContacts?.()),
      );
      if (!qqAvailable && !wxAvailable && !whaleAvailable) {
        sendJson({ ok: false, connected: false, error: 'QQ 与微信均尚未连接，请先完成第 2 步连接或启动微信通道后再拉取列表' });
        return true;
      }
      let groups = [];
      let friends = [];
      const [gRes, fRes, wxGRes, wxFRes] = await Promise.allSettled([
        qqAvailable ? bot.getGroupList({ timeoutMs: 5000 }) : Promise.resolve(null),
        qqAvailable ? bot.getFriendList({ timeoutMs: 5000 }) : Promise.resolve(null),
        wxAvailable ? ctx.wechatBot.getGroupList({ timeoutMs: 5000 }) : Promise.resolve(null),
        wxAvailable ? ctx.wechatBot.getFriendList({ timeoutMs: 5000 }) : Promise.resolve(null),
      ]);
      const seenGroupKeys = new Set();
      if (gRes.status === 'fulfilled' && Array.isArray(gRes.value)) {
        for (const g of gRes.value) {
          const gid = String(g.group_id ?? '').trim();
          if (!gid) continue;
          ctx.qqEntityIds?.groups?.add(gid);
          const cKey = contactCompositeKey('qq', gid);
          if (!cKey || seenGroupKeys.has(cKey)) continue;
          seenGroupKeys.add(cKey);
          groups.push({
            group_id: gid,
            group_name: String(g.group_name ?? ''),
            member_count: Number(g.member_count) || 0,
            platform: 'qq',
            contactKey: cKey,
            sessionKey: makePlatformKey('qq', 'group', gid),
          });
        }
      }
      if (wxGRes.status === 'fulfilled' && Array.isArray(wxGRes.value)) {
        for (const g of wxGRes.value) {
          const gid = String(g.group_id ?? '').trim();
          if (!gid) continue;
          ctx.wechatEntityIds?.groups?.add(gid);
          const cKey = contactCompositeKey('wechat', gid);
          if (!cKey || seenGroupKeys.has(cKey)) continue;
          seenGroupKeys.add(cKey);
          groups.push({
            group_id: gid,
            group_name: `[微信] ${String(g.group_name ?? '')}`.trim(),
            member_count: Number(g.member_count) || 0,
            platform: 'wechat',
            contactKey: cKey,
            sessionKey: makePlatformKey('wechat', 'group', gid),
          });
        }
      }
      if (whaleAvailable) {
        for (const g of (ctx.whaleWechatAdapter.listGroups?.() || [])) {
          const gid = String(g.group_id ?? '').trim();
          if (!gid) continue;
          ctx.wechatEntityIds?.groups?.add(gid);
          const cKey = contactCompositeKey('wechat', gid);
          if (!cKey || seenGroupKeys.has(cKey)) continue;
          seenGroupKeys.add(cKey);
          const rawName = String(g.group_name ?? '').trim();
          groups.push({
            group_id: gid,
            group_name: rawName.startsWith('[微信]') ? rawName : `[微信] ${rawName}`.trim(),
            member_count: Number(g.member_count) || 0,
            platform: 'wechat',
            contactKey: cKey,
            sessionKey: makePlatformKey('wechat', 'group', gid),
          });
        }
      }
      const seenFriendKeys = new Set();
      if (fRes.status === 'fulfilled' && Array.isArray(fRes.value)) {
        for (const f of filterRealFriends(
          fRes.value.map((item) => ({
            user_id: String(item.user_id ?? '').trim(),
            nickname: String(item.nickname ?? ''),
            remark: String(item.remark ?? ''),
            is_device: item.is_device,
            isDevice: item.isDevice,
            categoryId: item.categoryId,
            category_id: item.category_id,
          })).filter((item) => item.user_id),
        )) {
          ctx.qqEntityIds?.friends?.add(f.user_id);
          const cKey = contactCompositeKey('qq', f.user_id);
          if (!cKey || seenFriendKeys.has(cKey)) continue;
          seenFriendKeys.add(cKey);
          friends.push({
            ...f,
            platform: 'qq',
            contactKey: cKey,
            sessionKey: makePlatformKey('qq', 'private', f.user_id),
          });
        }
      }
      if (wxFRes.status === 'fulfilled' && Array.isArray(wxFRes.value)) {
        for (const f of wxFRes.value) {
          const uid = String(f.user_id ?? '').trim();
          if (!uid) continue;
          ctx.wechatEntityIds?.friends?.add(uid);
          const cKey = contactCompositeKey('wechat', uid);
          if (!cKey || seenFriendKeys.has(cKey)) continue;
          seenFriendKeys.add(cKey);
          friends.push({
            user_id: uid,
            nickname: `[微信] ${String(f.nickname ?? '')}`.trim(),
            remark: String(f.remark ?? ''),
            platform: 'wechat',
            contactKey: cKey,
            sessionKey: makePlatformKey('wechat', 'private', uid),
          });
        }
      }
      if (whaleAvailable) {
        for (const f of (ctx.whaleWechatAdapter.listFriends?.() || [])) {
          const uid = String(f.user_id ?? '').trim();
          if (!uid) continue;
          ctx.wechatEntityIds?.friends?.add(uid);
          const cKey = contactCompositeKey('wechat', uid);
          if (!cKey || seenFriendKeys.has(cKey)) continue;
          seenFriendKeys.add(cKey);
          const rawNick = String(f.nickname ?? '').trim();
          friends.push({
            user_id: uid,
            nickname: rawNick.startsWith('[微信]') ? rawNick : `[微信] ${rawNick}`.trim(),
            remark: String(f.remark ?? ''),
            wxid: String(f.wxid ?? ''),
            rawId: String(f.rawId ?? ''),
            platform: 'wechat',
            contactKey: cKey,
            sessionKey: makePlatformKey('wechat', 'private', uid),
          });
        }
      }
      const anyFulfilled = whaleAvailable || [gRes, fRes, wxGRes, wxFRes].some((r) => r.status === 'fulfilled' && r.value !== null);
      if (!anyFulfilled) {
        sendJson({
          ok: false,
          connected: Boolean(bot.isConnected || ctx.wechatBot?.isConnected || ctx.whaleWechatAdapter?.isOnline?.()),
          error: 'OneBot 协议端响应超时或鉴权未通过，请检查 Access Token 与连接状态',
        });
        return true;
      }
      if (anyFulfilled) {
        ctx.applyContactsSnapshot({
          friends: (whaleAvailable || fRes.status === 'fulfilled' || wxFRes.status === 'fulfilled') ? friends : null,
          groups: ((whaleAvailable || gRes.status === 'fulfilled' || wxGRes.status === 'fulfilled') && groups.length > 0) ? groups : null,
          persist: true,
        });
        ctx.memContactsCache.at = Date.now();
      }
      sendJson({
        ok: true,
        connected: true,
        qqConnected: Boolean(bot.isConnected),
        wechatConnected: Boolean(ctx.wechatBot?.isConnected || ctx.whaleWechatAdapter?.isOnline?.()),
        whaleConnected: Boolean(ctx.whaleWechatAdapter?.isOnline?.()),
        self: bot.selfInfo || (ctx.selfUserId ? { user_id: ctx.selfUserId, nickname: ctx.selfDisplayName } : null),
        wechatSelf: ctx.wechatBot?.selfInfo || null,
        groups,
        friends,
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/onebot/proxy') {
      const body = await readBody();
      const action = String(body.action ?? '').trim();
      const READONLY_PROXY_ACTIONS = new Set(['get_login_info', 'get_status', 'get_version_info', 'get_group_list', 'get_group_msg_history']);
      if (!READONLY_PROXY_ACTIONS.has(action)) {
        sendJson({ ok: false, error: `不允许通过内部代理执行动作: ${action}` }, 403);
        return true;
      }
      try {
        const data = await bot.call(action, body.params ?? {}, { timeoutMs: 12000 });
        sendJson({
          ok: true,
          mode: cfg.onebot?.mode || 'ws-reverse',
          implementation: bot.peerImplementation || null,
          data,
        });
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 502, { safeError: true });
      }
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/onebot/launcher/wechat-info') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      const routeDir = path.dirname(fileURLToPath(import.meta.url));
      const bridgeScript = path.resolve(routeDir, '..', '..', 'sidecars', 'wechat-bridge', 'bridge.mjs');
      const bridgeDir = path.dirname(bridgeScript);
      const stateDir = ctx.STATE_DIR || path.join(ROOT, 'state');
      const configFile = path.join(ROOT, 'config.json');
      const port = Number(cfg.consolePort) || 3120;
      const revPathRaw = String(cfg.onebot?.reversePath || '/onebot/v11/ws').trim();
      const revPath = (revPathRaw.startsWith('/') ? revPathRaw : `/${revPathRaw}`).replace(/\/+$/, '') || '/onebot/v11/ws';
      const wsUrl = `ws://127.0.0.1:${port}${revPath}`;

      const nodeRuntime = resolveNodeRuntimeExecutable();
      const envInfo = await new Promise((resolve) => {
        execFile(nodeRuntime.command, [bridgeScript, '--check-env'], {
          timeout: 7000,
          windowsHide: true,
          env: { ...process.env, ...nodeRuntime.env },
        }, (err, stdout) => {
          if (err || !stdout) {
            resolve(null);
            return;
          }
          try {
            const parsed = JSON.parse(String(stdout).trim());
            resolve(parsed && typeof parsed === 'object' ? parsed : null);
          } catch {
            resolve(null);
          }
        });
      });

      const executablePath = nodeRuntime.command;
      const q = (s) => (/\s/.test(s) ? `"${s}"` : s);
      const args = [
        q(bridgeScript),
        '--mode', 'auto',
        '--ws-url', wsUrl,
        '--state-dir', q(stateDir),
        '--config-file', q(configFile),
      ].join(' ');

      const dualRevRaw = String(cfg.wechat?.reversePath || '/onebot/v11/wechat').trim();
      const dualRevPath = (dualRevRaw.startsWith('/') ? dualRevRaw : `/${dualRevRaw}`).replace(/\/+$/, '') || '/onebot/v11/wechat';
      const dualWsUrl = `ws://127.0.0.1:${port}${dualRevPath}`;

      sendJson({
        ok: true,
        platform: process.platform,
        zeroDep: true,
        bridgeScript,
        executablePath,
        args,
        cwd: bridgeDir,
        wsUrl,
        dualWsUrl,
        env: envInfo || {
          ok: true,
          platform: process.platform,
          nodeVersion: process.versions.node,
          nativeEngine: process.platform === 'win32' ? 'dotnet-uia' : (process.platform === 'darwin' ? 'macos-ax' : 'none'),
          nativeReady: process.platform === 'win32' || process.platform === 'darwin',
          wechatRunning: false,
          wechatProcess: '',
        },
      });
      return true;
    }

    // ── 微信独立双通道管理 API（可与 QQ 同时登录在线） ────────────────────
    const WX_SYSTEM_CHAT_NAMES = new Set([
      '订阅号', '订阅号消息', '折叠的群聊', '折叠置顶聊天', '服务通知',
      '微信支付', '微信团队', '腾讯新闻', '文件传输助手', '公众号',
      '视频号', '看一看', '微信运动', '腾讯客服', '朋友圈',
      '新朋友', '群通知', '微信游戏',
    ]);
    const readWechatDiscoveredChats = async ({ query = '', page = 1, paged = false } = {}) => {
      const mapFile = path.join(String(ctx.STATE_DIR || path.join(ROOT, 'state')), 'wechat-id-map.json');
      const pageSize = 50;
      try {
        const raw = JSON.parse(await fs.promises.readFile(mapFile, 'utf8'));
        const entries = raw?.entries && typeof raw.entries === 'object' ? raw.entries : {};
        const out = [];
        const seen = new Set();
        for (const [scopedKey, item] of Object.entries(entries)) {
          if (!item || typeof item !== 'object') continue;
          const id = Number(item.id);
          if (!Number.isSafeInteger(id) || id <= 0) continue;
          const name = String(item.name || item.key || '').trim();
          if (!name || WX_SYSTEM_CHAT_NAMES.has(name)) continue;
          const isGroup = item.is_group === true || String(scopedKey).startsWith('g:');
          const sessionKey = String(item.sessionKey || (isGroup ? `wechat:group:${id}` : `wechat:private:${id}`));
          if (seen.has(sessionKey)) continue;
          seen.add(sessionKey);
          const idStr = String(id);
          const itemWxid = String(item.wxid || item.key || '').trim().toLowerCase();
          const itemWechatId = String(item.wechatId || '').trim().toLowerCase();
          if (query && ![idStr, name.toLowerCase(), itemWxid, itemWechatId, String(item.remark || '').toLowerCase()].some(v => v.includes(query))) continue;
          out.push({ id: idStr, sessionKey, name, isGroup });
        }
        out.sort((a, b) => Number(b.isGroup) - Number(a.isGroup) || a.name.localeCompare(b.name, 'zh-CN'));
        const total = out.length;
        page = Math.max(1, Math.min(page, Math.ceil(total / pageSize)));
        const rows = paged ? out.slice((page - 1) * pageSize, page * pageSize) : out;
        // Resolve identity from this same snapshot. Real message authorization still
        // resolves current identity normally; the snapshot is only for UI labels.
        const ownerWx = typeof ctx.resolveOwnerWechatUid === 'function'
          ? String(ctx.resolveOwnerWechatUid(entries) || '').trim()
          : '';
        const ownerSnapshot = { ownerWechatUid: ownerWx };
        const discoveredChats = rows.map(row => {
          const whitelisted = typeof ctx.allowed === 'function'
            ? Boolean(ctx.allowed(row.isGroup ? 'group' : 'private', row.id, cfg, 'wechat', ownerSnapshot))
            : false;
          // Use resolved identity, not ambiguous raw names; deny still wins.
          return { ...row, whitelisted, isOwner: !row.isGroup && row.id === ownerWx };
        });
        return { discoveredChats, total, page, pageSize };
      } catch {
        return { discoveredChats: [], total: 0, page: 1, pageSize };
      }
    };

    if (req.method === 'GET' && url.pathname === '/api/wechat/discovered-chats') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      const query = String(url.searchParams.get('q') || '').trim().toLowerCase().slice(0, 120);
      const page = Math.min(Number.MAX_SAFE_INTEGER, Math.max(1, Math.trunc(Number(url.searchParams.get('page'))) || 1));
      sendJson({ ok: true, ...await readWechatDiscoveredChats({ query, page, paged: true }) });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/wechat/status') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      let envInfo = null;
      if (url.searchParams.get('probeEnv') === '1') {
        const routeDir = path.dirname(fileURLToPath(import.meta.url));
        const bridgeScript = path.resolve(routeDir, '..', '..', 'sidecars', 'wechat-bridge', 'bridge.mjs');
        const nodeRuntime = resolveNodeRuntimeExecutable();
        envInfo = await new Promise((resolve) => {
          execFile(nodeRuntime.command, [bridgeScript, '--check-env'], {
            timeout: 7000,
            windowsHide: true,
            env: { ...process.env, ...nodeRuntime.env },
          }, (err, stdout) => {
            if (err || !stdout) { resolve(null); return; }
            try {
              const parsed = JSON.parse(String(stdout).trim());
              resolve(parsed && typeof parsed === 'object' ? parsed : null);
            } catch {
              resolve(null);
            }
          });
        });
      }
      const snap = ctx.wechatHealthSnapshot ? ctx.wechatHealthSnapshot() : { connected: false };
      const rawWxCfg = ctx.normalizeWechatConfig ? ctx.normalizeWechatConfig(cfg.wechat ?? {}) : (cfg.wechat || {});
      const safeWxCfg = { ...rawWxCfg, whaleWebhook: maskWhaleWebhookConfig(rawWxCfg.whaleWebhook) };
      const consolePort = Number(ctx.boundBridgePort) || Number(cfg.consolePort) || 3120;
      sendJson({
        ok: true,
        config: safeWxCfg,
        health: snap,
        whale: ctx.whaleWechatAdapter ? {
          ...ctx.whaleWechatAdapter.getStatus({ consolePort }),
          ...(ctx.whaleWechatAdapter.launcher ? { logs: ctx.whaleWechatAdapter.launcher.getLogs(100) } : {}),
        } : null,
        status: ctx.wechatLauncher ? ctx.wechatLauncher.getStatus() : { running: false, pid: null, logCount: 0 },
        logs: ctx.wechatLauncher ? ctx.wechatLauncher.getLogs(120) : [],
        env: envInfo,
        discoveredChats: url.searchParams.get('includeContacts') === '1' ? (await readWechatDiscoveredChats()).discoveredChats : [],
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/wechat/config') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      const body = await readBody();
      const incoming = (body && typeof body.config === 'object' && body.config) ? body.config : body;
      const prevSelfName = String(cfg.wechat?.selfName || '');
      const prevWatch = String(cfg.wechat?.watch || '');
      const next = ctx.normalizeWechatConfig
        ? ctx.normalizeWechatConfig(incoming, cfg.wechat ?? {})
        : { ...(cfg.wechat || {}), ...incoming };
      const configFile = path.join(ROOT, 'config.json');
      const file = readConfigObject(configFile);
      file.wechat = next;
      atomicWriteJson(configFile, file);
      cfg.wechat = next;
      if (ctx.wechatBot) {
        try {
          await ctx.wechatBot.reconfigure({
            mode: 'ws-reverse',
            reversePath: next.reversePath || '/onebot/v11/wechat',
            strictReversePath: true,
            accessToken: cfg.onebot?.accessToken || '',
          });
        } catch {}
      }
      let restarted = false;
      const wasRunning = Boolean(ctx.wechatLauncher?.getStatus?.()?.running);
      if (wasRunning && next.enabled === false) {
        try { await ctx.wechatLauncher.stop(); } catch {}
      } else if (wasRunning && next.enabled !== false && (String(next.selfName || '') !== prevSelfName || String(next.watch || '') !== prevWatch)) {
        try {
          await ctx.wechatLauncher.restart();
          restarted = true;
        } catch {}
      }
      log(`控制台：已更新微信双端通道配置 (enabled=${next.enabled}, autoStart=${next.autoStart}, selfName=${next.selfName}, restarted=${restarted})`);
      const safeNextCfg = { ...next, whaleWebhook: maskWhaleWebhookConfig(next.whaleWebhook) };
      const consolePort = Number(ctx.boundBridgePort) || Number(cfg.consolePort) || 3120;
      sendJson({
        ok: true,
        restarted,
        config: safeNextCfg,
        health: ctx.wechatHealthSnapshot ? ctx.wechatHealthSnapshot() : { connected: false },
        whale: ctx.whaleWechatAdapter ? ctx.whaleWechatAdapter.getStatus({ consolePort }) : null,
        status: ctx.wechatLauncher ? ctx.wechatLauncher.getStatus() : { running: false },
        logs: ctx.wechatLauncher ? ctx.wechatLauncher.getLogs(120) : [],
        discoveredChats: url.searchParams.get('includeContacts') === '1' ? (await readWechatDiscoveredChats()).discoveredChats : [],
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/wechat/action') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      if (!ctx.wechatLauncher) {
        sendJson({ ok: false, error: '微信并发通道托管器未初始化' }, 503);
        return true;
      }
      const body = await readBody();
      const action = String(body?.action || '').trim();
      try {
        if ((action === 'start' || action === 'restart') && !cfg.wechat?.enabled) {
          const next = ctx.normalizeWechatConfig
            ? ctx.normalizeWechatConfig({ ...(cfg.wechat || {}), enabled: true }, cfg.wechat ?? {})
            : { ...(cfg.wechat || {}), enabled: true };
          const configFile = path.join(ROOT, 'config.json');
          const file = readConfigObject(configFile);
          file.wechat = next;
          atomicWriteJson(configFile, file);
          cfg.wechat = next;
        }
        let res;
        if (action === 'start') res = await ctx.wechatLauncher.start({ manual: true });
        else if (action === 'stop') res = await ctx.wechatLauncher.stop();
        else if (action === 'restart') res = await ctx.wechatLauncher.restart();
        else if (action === 'clear_logs') res = ctx.wechatLauncher.clearLogs();
        else {
          sendJson({ ok: false, error: `未知微信通道动作: ${action}` }, 400);
          return true;
        }
        const rawActCfg = ctx.normalizeWechatConfig ? ctx.normalizeWechatConfig(cfg.wechat ?? {}) : (cfg.wechat || {});
        const safeActCfg = { ...rawActCfg, whaleWebhook: maskWhaleWebhookConfig(rawActCfg.whaleWebhook) };
        const consolePort = Number(ctx.boundBridgePort) || Number(cfg.consolePort) || 3120;
        sendJson({
          ok: true,
          action,
          ...(res && typeof res === 'object' ? res : {}),
          config: safeActCfg,
          health: ctx.wechatHealthSnapshot ? ctx.wechatHealthSnapshot() : { connected: false },
          whale: ctx.whaleWechatAdapter ? ctx.whaleWechatAdapter.getStatus({ consolePort }) : null,
          status: ctx.wechatLauncher.getStatus(),
          logs: ctx.wechatLauncher.getLogs(120),
          discoveredChats: url.searchParams.get('includeContacts') === '1' ? (await readWechatDiscoveredChats()).discoveredChats : [],
        });
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
      }
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/onebot/launcher') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      const launcherCfg = normalizeOneBotLauncherConfig(cfg.onebotLauncher ?? DEFAULT_ONEBOT_LAUNCHER_CONFIG);
      sendJson({
        ok: true,
        config: launcherCfg,
        status: ctx.onebotLauncher ? ctx.onebotLauncher.getStatus() : { running: false, pid: null, logCount: 0 },
        logs: ctx.onebotLauncher ? ctx.onebotLauncher.getLogs(120) : [],
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/onebot/launcher/config') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      const body = await readBody();
      const incoming = (body && typeof body.config === 'object' && body.config) ? body.config : body;
      const next = normalizeOneBotLauncherConfig(incoming, cfg.onebotLauncher ?? DEFAULT_ONEBOT_LAUNCHER_CONFIG);
      const configFile = path.join(ROOT, 'config.json');
      const file = readConfigObject(configFile);
      file.onebot = { ...(file.onebot && typeof file.onebot === 'object' ? file.onebot : {}), launcher: next };
      ctx.atomicWriteJson(configFile, file);
      cfg.onebotLauncher = next;
      log(`控制台：已保存协议端后台托管配置 (enabled=${next.enabled}, path=${next.executablePath ? path.basename(next.executablePath) : '未配置'})`);
      sendJson({
        ok: true,
        config: next,
        status: ctx.onebotLauncher ? ctx.onebotLauncher.getStatus() : { running: false },
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/onebot/launcher/action') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      if (!ctx.onebotLauncher) {
        sendJson({ ok: false, error: '协议端托管模块未初始化' }, 503);
        return true;
      }
      const body = await readBody();
      const action = String(body?.action || '').trim();
      try {
        let res;
        if (action === 'start') res = await ctx.onebotLauncher.start({ manual: true });
        else if (action === 'stop') res = await ctx.onebotLauncher.stop();
        else if (action === 'restart') res = await ctx.onebotLauncher.restart();
        else if (action === 'clear_logs') res = ctx.onebotLauncher.clearLogs();
        else {
          sendJson({ ok: false, error: `未知托管动作: ${action}` }, 400);
          return true;
        }
        sendJson({
          ok: true,
          action,
          ...(res && typeof res === 'object' ? res : {}),
          status: ctx.onebotLauncher.getStatus(),
          logs: ctx.onebotLauncher.getLogs(120),
        });
      } catch (err) {
        sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/agy/config') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      const body = await readBody();
      const rawBin = body.binaryPath !== undefined ? String(body.binaryPath ?? '').trim() : String(cfg.agy?.binaryPath ?? '').trim();
      const binCheck = validateSafeAgyBinaryPath(rawBin, { checkExists: Boolean(rawBin && /[\\/]/.test(rawBin)) });
      if (!binCheck.ok) {
        sendJson({ ok: false, error: binCheck.error }, 400);
        return true;
      }
      const prevIso = resolveEffectiveBotAgyHome(cfg.agy || {}, { dataDir: ROOT });
      const defaultIsoHome = resolveDefaultBotAgyHome(ROOT);
      let nextIsoEnabled = prevIso.enabled;
      if (body.botAgyHomeEnabled !== undefined) {
        nextIsoEnabled = Boolean(body.botAgyHomeEnabled);
      } else if (body.botAgyHome !== undefined && body.botAgyHomePath === undefined) {
        nextIsoEnabled = Boolean(String(body.botAgyHome ?? '').trim());
      }
      let rawCustomHome = prevIso.customPath;
      if (body.botAgyHomePath !== undefined) {
        rawCustomHome = String(body.botAgyHomePath ?? '').trim();
      } else if (body.botAgyHome !== undefined) {
        rawCustomHome = String(body.botAgyHome ?? '').trim();
      }
      const homeCheck = validateSafeBotAgyHomePath(rawCustomHome, {
        dataDir: ROOT,
        workspaceDir: cfg.agy?.workspaceDir || path.join(ROOT, 'cat-workspace'),
      });
      if (!homeCheck.ok) {
        sendJson({ ok: false, error: homeCheck.error }, 400);
        return true;
      }
      const normalizedCustomPath = (homeCheck.value && homeCheck.value !== defaultIsoHome) ? rawCustomHome : '';
      const effectiveBotHome = nextIsoEnabled ? (homeCheck.value || defaultIsoHome) : '';

      const validModes = AGY_BACKEND_MODES;
      const prevBackendMode = api.backendMode || cfg.agy?.backendMode || 'auto';
      const nextBackendMode = validModes.includes(String(body.backendMode || '').trim())
        ? String(body.backendMode).trim()
        : prevBackendMode;
      const prevExtCfg = api.getExternalApiConfig?.({ maskSecret: false })
        || normalizeExternalApiConfig(cfg.agy?.externalApi);
      const nextExtCfg = (body.externalApi && typeof body.externalApi === 'object' && !Array.isArray(body.externalApi))
        ? normalizeExternalApiConfig(body.externalApi, prevExtCfg)
        : prevExtCfg;
      if (nextExtCfg.openaiApiKey) ctx.rememberProtectedCredential?.(nextExtCfg.openaiApiKey);
      if (nextExtCfg.geminiApiKey) ctx.rememberProtectedCredential?.(nextExtCfg.geminiApiKey);
      const resolvedBin = ctx.safeResolveAgyBinary(rawBin);
      const configFile = path.join(ROOT, 'config.json');
      const file = readConfigObject(configFile);
      const nextAgy = {
        ...(file.agy ?? {}),
        backendMode: nextBackendMode,
        binaryPath: rawBin,
        botAgyHomeEnabled: nextIsoEnabled,
        botAgyHomePath: normalizedCustomPath,
        botAgyHome: effectiveBotHome,
        externalApi: nextExtCfg,
      };
      if (body.maxConcurrentTurns !== undefined) {
        const nextMax = normalizeMaxConcurrentTurns(body.maxConcurrentTurns, 2);
        nextAgy.maxConcurrentTurns = nextMax;
        if (!cfg.agy || typeof cfg.agy !== 'object') cfg.agy = {};
        cfg.agy.maxConcurrentTurns = nextMax;
        api.setMaxConcurrentTurns?.(nextMax);
      }
      const extModeActive = isExternalChatBackendMode(nextBackendMode);
      const activeDshProvider = extModeActive ? nextBackendMode : 'antigravity';
      const activeDshModel = nextBackendMode === 'openai-compat'
        ? nextExtCfg.openaiModel
        : (nextBackendMode === 'gemini-api' ? nextExtCfg.geminiModel : (cfg.agy?.model || DEFAULT_AGY_MODEL));
      file.agy = nextAgy;
      file.dsh = { ...(file.dsh ?? {}), provider: activeDshProvider, model: activeDshModel };
      atomicWriteJson(configFile, file);
      if (!cfg.agy || typeof cfg.agy !== 'object') cfg.agy = {};
      cfg.agy.backendMode = nextBackendMode;
      cfg.agy.binaryPath = resolvedBin;
      cfg.agy.botAgyHomeEnabled = nextIsoEnabled;
      cfg.agy.botAgyHomePath = normalizedCustomPath;
      cfg.agy.botAgyHome = effectiveBotHome;
      cfg.agy.externalApi = nextExtCfg;
      cfg.dsh = { ...(cfg.dsh ?? {}), provider: activeDshProvider, model: activeDshModel };
      api.setExternalApiConfig?.(nextExtCfg, { replace: true });
      api.setBackendMode(nextBackendMode);
      api.binaryPath = resolvedBin;
      api.setBotAgyHome?.(effectiveBotHome);
      if (
        prevBackendMode !== nextBackendMode
        || prevExtCfg.openaiModel !== nextExtCfg.openaiModel
        || prevExtCfg.geminiModel !== nextExtCfg.geminiModel
      ) {
        ctx.modelSelectionEpoch = (Number(ctx.modelSelectionEpoch) || 0) + 1;
      }

      let credentialSync = null;
      if (nextIsoEnabled && effectiveBotHome && body.autoSyncCredentials !== false) {
        const existingCreds = inspectBotAgyHomeCredentials(effectiveBotHome);
        if (!existingCreds.hasCredentials || body.syncCredentials === true) {
          const syncRes = syncBotAgyHomeCredentials({
            targetHomeDir: effectiveBotHome,
            dataDir: ROOT,
            workspaceDir: cfg.agy?.workspaceDir || path.join(ROOT, 'cat-workspace'),
          });
          if (syncRes.ok) {
            credentialSync = {
              syncedCount: syncRes.syncedCount,
              hasCredentials: syncRes.hasCredentials,
              desktopHasCredentials: syncRes.desktopHasCredentials,
              syncedAt: syncRes.syncedAt,
            };
            log(`控制台：已为独立隔离目录同步桌面端登录凭据 (synced=${syncRes.syncedCount}, hasCreds=${syncRes.hasCredentials})`);
          }
        }
      }

      const ls = await api.refreshClientLsStatus({ force: true });
      await ctx.checkDsh();
      const live = api.getLiveStatus?.() || {};
      const targetHomeForStatus = effectiveBotHome || defaultIsoHome;
      const targetCreds = inspectBotAgyHomeCredentials(targetHomeForStatus);
      const desktopCreds = inspectBotAgyHomeCredentials(os.homedir());
      const loginCommand = buildIsolatedAgyLoginCommand({
        binaryPath: resolvedBin || rawBin || '',
        botAgyHome: targetHomeForStatus,
      });
      log(`控制台：已更新 AI 推理引擎 -> mode=${nextBackendMode}, active=${live.backend}, isolatedHome=${nextIsoEnabled ? 'on' : 'off'}, clientLs=${ls.connected ? ls.address : 'offline'}, cli=${live.binaryExists ? 'ready' : 'missing'}`);
      sendJson({
        ok: true,
        backendMode: nextBackendMode,
        activeBackend: live.backend,
        clientLsConnected: Boolean(ls.connected),
        clientLsAddress: ls.address || '',
        binaryPath: resolvedBin,
        resolvedBinaryPath: live.binaryPath || resolvedBin,
        configuredPath: rawBin,
        binaryExists: Boolean(live.binaryExists),
        maxConcurrentTurns: cfg.agy.maxConcurrentTurns ?? 2,
        externalApi: maskExternalApiConfig(nextExtCfg),
        quotaFallbackActive: Boolean(live.quotaFallbackActive),
        quotaFallbackBackend: live.quotaFallbackBackend || '',
        botAgyHomeEnabled: nextIsoEnabled,
        botAgyHome: effectiveBotHome,
        botAgyHomePath: normalizedCustomPath,
        botAgyHomeDefault: defaultIsoHome,
        credentialSync,
        botAgyHomeStatus: {
          isolated: nextIsoEnabled,
          effectiveHome: effectiveBotHome,
          targetHome: targetHomeForStatus,
          exists: targetCreds.exists,
          hasCredentials: targetCreds.hasCredentials,
          credentialFilesCount: targetCreds.credentialFiles.length,
          credentialFiles: targetCreds.credentialFiles,
          hasThirdPartyPluginsOrHooks: targetCreds.hasThirdPartyPluginsOrHooks,
          lastSyncedAt: targetCreds.lastSyncedAt,
          desktopHasCredentials: desktopCreds.hasCredentials,
          desktopCredentialFilesCount: desktopCreds.credentialFiles.length,
          loginCommand,
        },
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/agy/external-test') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      const body = await readBody();
      const prevExt = api.getExternalApiConfig?.({ maskSecret: false })
        || normalizeExternalApiConfig(cfg.agy?.externalApi);
      const draftSrc = (body?.externalApi && typeof body.externalApi === 'object' && !Array.isArray(body.externalApi))
        ? body.externalApi
        : (body || {});
      const mergedExt = normalizeExternalApiConfig(draftSrc, prevExt);
      const rawProv = String(body?.provider || draftSrc?.provider || (api.backendMode === 'gemini-api' ? 'gemini-api' : 'openai-compat')).trim();
      const provider = rawProv === 'gemini-api' ? 'gemini-api' : 'openai-compat';
      const fetchFn = ctx.proxyAwareFetch || ctx.fetchImpl || fetch;
      const testRes = await testExternalChatConnectivity(mergedExt, provider, {
        fetchImpl: fetchFn,
        timeoutMs: 15_000,
      });
      let models = undefined;
      if (testRes.ok && body?.probeModels === true) {
        const probed = await probeExternalChatModels(mergedExt, provider, {
          fetchImpl: fetchFn,
          timeoutMs: 6000,
        });
        models = probed.models;
      }
      sendJson({
        ...testRes,
        ...(models ? { models } : {}),
        externalApi: maskExternalApiConfig(mergedExt),
      }, 200);
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/agy/bot-home/sync') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      const body = await readBody();
      const iso = resolveEffectiveBotAgyHome(cfg.agy || {}, { dataDir: ROOT });
      const rawTarget = body?.botAgyHomePath !== undefined
        ? String(body.botAgyHomePath ?? '').trim()
        : (iso.effectiveHome || iso.customPath || '');
      const targetCandidate = rawTarget || iso.defaultHome;
      const syncRes = syncBotAgyHomeCredentials({
        targetHomeDir: targetCandidate,
        dataDir: ROOT,
        workspaceDir: cfg.agy?.workspaceDir || path.join(ROOT, 'cat-workspace'),
      });
      if (!syncRes.ok) {
        sendJson({ ok: false, error: syncRes.error || '凭据同步失败' }, 400);
        return true;
      }
      if (api.botAgyHome && path.resolve(api.botAgyHome) === path.resolve(syncRes.targetHomeDir)) {
        api._modelsCache = null;
        api._modelsFetchedAt = 0;
        for (const [sid, entry] of [...(api._warmPool?.entries?.() || [])]) {
          if (!entry?.busy) api._closeWarmProcess?.(sid);
        }
      }
      const targetCreds = inspectBotAgyHomeCredentials(syncRes.targetHomeDir);
      const desktopCreds = inspectBotAgyHomeCredentials(os.homedir());
      const live = api.getLiveStatus?.() || {};
      const loginCommand = buildIsolatedAgyLoginCommand({
        binaryPath: live.binaryPath || cfg.agy?.binaryPath || '',
        botAgyHome: syncRes.targetHomeDir,
      });
      log(`控制台：手动同步桌面端登录凭据至 botAgyHome (files=${syncRes.syncedCount}, hasCredentials=${syncRes.hasCredentials})`);
      sendJson({
        ok: true,
        syncedCount: syncRes.syncedCount,
        syncedFiles: syncRes.syncedFiles,
        syncedAt: syncRes.syncedAt,
        hasCredentials: syncRes.hasCredentials,
        desktopHasCredentials: syncRes.desktopHasCredentials,
        botAgyHomeStatus: {
          isolated: iso.enabled,
          effectiveHome: iso.effectiveHome,
          targetHome: syncRes.targetHomeDir,
          exists: targetCreds.exists,
          hasCredentials: targetCreds.hasCredentials,
          credentialFilesCount: targetCreds.credentialFiles.length,
          credentialFiles: targetCreds.credentialFiles,
          hasThirdPartyPluginsOrHooks: targetCreds.hasThirdPartyPluginsOrHooks,
          lastSyncedAt: targetCreds.lastSyncedAt,
          desktopHasCredentials: desktopCreds.hasCredentials,
          desktopCredentialFilesCount: desktopCreds.credentialFiles.length,
          loginCommand,
        },
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/agy/bot-home/login') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      const body = await readBody();
      const iso = resolveEffectiveBotAgyHome(cfg.agy || {}, { dataDir: ROOT });
      const rawTarget = body?.botAgyHomePath !== undefined
        ? String(body.botAgyHomePath ?? '').trim()
        : (iso.effectiveHome || iso.customPath || '');
      const check = validateSafeBotAgyHomePath(rawTarget || iso.defaultHome, {
        dataDir: ROOT,
        workspaceDir: cfg.agy?.workspaceDir || path.join(ROOT, 'cat-workspace'),
      });
      if (!check.ok || !check.value) {
        sendJson({ ok: false, error: check.error || '隔离目录路径无效' }, 400);
        return true;
      }
      const targetHome = check.value;
      fs.mkdirSync(path.join(targetHome, '.gemini'), { recursive: true, mode: 0o700 });
      const live = api.getLiveStatus?.() || {};
      const binPath = live.binaryPath || cfg.agy?.binaryPath || '';
      const loginCommand = buildIsolatedAgyLoginCommand({
        binaryPath: binPath,
        botAgyHome: targetHome,
      });
      if (!live.binaryExists || !binPath) {
        sendJson({
          ok: false,
          error: '未检测到本机 agy CLI 可执行文件，请先安装 agy CLI 或在上方填写路径',
          loginCommand,
        }, 400);
        return true;
      }
      let launched = false;
      try {
        if (process.platform === 'win32') {
          const winSpec = buildWindowsDetachedLoginSpawnSpec(loginCommand);
          spawnDetached(winSpec.command, winSpec.args, winSpec.options).unref();
          launched = true;
        } else if (process.platform === 'darwin') {
          const osaScript = `tell application "Terminal"\nactivate\ndo script ${JSON.stringify(loginCommand)}\nend tell`;
          spawnDetached('osascript', ['-e', osaScript], {
            detached: true,
            stdio: 'ignore',
          }).unref();
          launched = true;
        }
      } catch {
        launched = false;
      }
      log(`控制台：请求在隔离目录拉起终端引导 agy login (launched=${launched})`);
      sendJson({
        ok: true,
        launched,
        fallbackCopy: !launched,
        targetHome,
        loginCommand,
      });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/presets') {
      let presets = [];
      try {
        const { presets: list } = unwrap(await api.agentPresets.list({}), 'agentPreset.list');
        presets = list.map((p) => ({ id: p.id, trust: p.trust ?? 'system' }));
      } catch {}
      sendJson({ presets });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/mode') {
      const body = await readBody();
      const requestedMode = ctx.normalizeModeInput(body.mode);
      if (!requestedMode) {
        sendJson({ ok: false, error: `mode 必须是 ${ctx.VALID_MODES.join(' / ')}（simulation 为 reserved2 的规范名）` }, 400);
        return true;
      }
      const existing = readJsonSafe(path.join(STATE_DIR, 'mode.json'), {});
      const next = {
        mode: requestedMode,
        ...(body.closedAgentPreset !== undefined
          ? { closedAgentPreset: String(body.closedAgentPreset ?? '') }
          : { closedAgentPreset: String(existing.closedAgentPreset ?? '') }),
      };
      atomicWriteJson(path.join(STATE_DIR, 'mode.json'), next);
      ctx.closedAgentPreset = next.closedAgentPreset;
      let dshSynced = false;
      try {
        unwrap(await api.settings.update({ ns: 'qq-mode', patch: { mode: requestedMode } }), 'settings.update');
        dshSynced = true;
      } catch (error) {
        log(`控制台：模式写穿 DSH 设置失败（${error?.message ?? error}）；本次仅写本地，下次 DSH 轮询会覆盖回滚`);
      }
      if (ctx.currentMode === 'reserved' && requestedMode !== 'reserved') {
        ctx.cleanupSocialForModeChange();
        log('控制台：模式离开一代仿真模式，清理社交状态');
      }
      if (ctx.currentMode === 'reserved2' && requestedMode !== 'reserved2') {
        ctx.clearAllSocialV2Timers();
        ctx.drainAllPromptQueues('模式切换，已取消排队中的投递');
        log('控制台：模式离开二代仿真模式，清理 reserved2 定时器与排队投递');
      }
      ctx.currentMode = requestedMode;
      ctx.lastMode = requestedMode;
      ctx.reconcileSessionPolicies();
      if (requestedMode === 'reserved2') {
        for (const key of ctx.socialV2.conversations.keys()) {
          ctx.setupSleepTimerV2(key);
        }
        ctx.syncProactiveTimersV2?.();
        log('控制台：模式进入二代仿真模式，重建有限睡眠定时器');
      }
      log(`控制台：模式已设置为 ${requestedMode}${next.closedAgentPreset ? `（closed-agent preset: ${next.closedAgentPreset}）` : ''}${dshSynced ? '' : ' [仅本地，DSH 未同步]'}`);
      sendJson({ ok: true, mode: requestedMode, closedAgentPreset: next.closedAgentPreset, dshSynced });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/role') {
      const body = await readBody();
      const rs = ctx.readRoleState();
      if (body.role && typeof body.role === 'string') {
        const name = ctx.sanitizeRoleName(body.role);
        if (!fs.existsSync(ctx.roleFilePath(name))) {
          sendJson({ ok: false, error: `角色「${name}」不存在（roles/${name}.md）` }, 400);
          return true;
        }
        ctx.writeRoleState(name, rs.mode);
        log(`控制台：角色已设置为 ${name}`);
        sendJson({ ok: true, role: name });
      } else {
        ctx.writeRoleState(null, rs.mode);
        log('控制台：角色已清除');
        sendJson({ ok: true, role: null });
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/role-mode') {
      const body = await readBody();
      const rs = ctx.readRoleState();
      const mode = body.mode === 'silent' ? 'silent' : 'active';
      ctx.writeRoleState(rs.role, mode);
      log(`控制台：静默模式 ${mode === 'silent' ? '开启' : '关闭'}`);
      sendJson({ ok: true, roleMode: mode });
      return true;
    }

    // ── 人格管理 ──────────────────────────────────────────────────────────
    if (req.method === 'GET' && url.pathname === '/api/roles') {
      const rs = ctx.readRoleState();
      const summaries = ctx.roleSummaries();
      sendJson({
        roles: summaries.map((role) => role.name),
        summaries,
        current: rs.role ?? null,
        overrides: rs.overrides || {},
        limits: { nameMax: ctx.ROLE_NAME_MAX, contentMaxBytes: ctx.ROLE_CONTENT_MAX_BYTES, injectMaxChars: ctx.roleInjectMaxChars },
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/roles/session') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      const body = await readBody();
      const key = String(body?.key || '').trim();
      if (!key) {
        sendJson({ ok: false, error: 'key 不能为空' }, 400);
        return true;
      }
      try {
        const res = ctx.setSessionRoleOverride(key, body?.role);
        log(`控制台：会话 ${res.key} 专属角色卡${res.role ? `设为「${res.role}」` : '已恢复跟随全局默认'}`);
        sendJson({ ok: true, ...res });
      } catch (error) {
        sendJson({ ok: false, error: error?.message ?? String(error) }, 400);
      }
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/roles/content') {
      let name;
      try { name = ctx.validateRoleName(url.searchParams.get('name')); } catch (error) { sendJson({ ok: false, error: error.message }, 400); return true; }
      if (!fs.existsSync(ctx.roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」不存在` }, 404); return true; }
      const content = ctx.readRoleContent(name);
      const meta = extractRoleMetadata(content, name);
      const stateDir = ctx.STATE_DIR || (ctx.ROLE_SNAPSHOTS_DIR ? path.dirname(ctx.ROLE_SNAPSHOTS_DIR) : '');
      const hasAvatar = Boolean(meta.avatar && stateDir && fs.existsSync(path.join(stateDir, 'role-avatars', meta.avatar)));
      sendJson({
        ok: true,
        name,
        content,
        sha256: computeRoleContentSha256(content),
        meta: { ...meta, body: undefined, hasAvatar },
        chars: meta.body.length,
        rawChars: content.length,
        bytes: Buffer.byteLength(content, 'utf8'),
        warnings: ctx.roleWarnings(content),
        limits: { injectMaxChars: ctx.roleInjectMaxChars },
        stats: roleCharStats(content),
        sections: { v1: roleSectionReport(content, 'v1'), v2: roleSectionReport(content, 'v2') },
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/roles/limit') {
      const body = await readBody();
      const next = ctx.applyRoleInjectLimit(body.maxInjectChars);
      const configFile = path.join(ROOT, 'config.json');
      const file = readConfigObject(configFile);
      file.role = { ...(file.role ?? {}), maxInjectChars: next };
      atomicWriteJson(configFile, file);
      cfg.role = { ...(cfg.role ?? {}), maxInjectChars: next };
      ctx.roleInjectMaxChars = next;
      log(`控制台：人格注入上限已设为 ${next} 字符（下一条消息生效）`);
      sendJson({ ok: true, maxInjectChars: next, limits: { injectMaxChars: next } });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/roles/create') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      const body = await readBody();
      let name; let content;
      try { name = ctx.validateRoleName(body.name); content = ctx.validateRoleContent(body.content); }
      catch (error) { sendJson({ ok: false, error: error.message }, 400); return true; }
      if (fs.existsSync(ctx.roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」已存在` }, 400); return true; }
      ctx.writeRoleContent(name, content);
      log(`控制台：创建人格「${name}」（${content.length} 字符）`);
      sendJson({ ok: true, role: name, sha256: computeRoleContentSha256(content), warnings: ctx.roleWarnings(content) });
      return true;
    }

    if (req.method === 'POST' && (url.pathname === '/api/roles/update' || url.pathname === '/api/roles')) {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      const body = await readBody();
      let name; let content;
      try { name = ctx.validateRoleName(body.name); content = ctx.validateRoleContent(body.content); }
      catch (error) { sendJson({ ok: false, error: error.message }, 400); return true; }
      const existsOnDisk = fs.existsSync(ctx.roleFilePath(name));
      if (!existsOnDisk && url.pathname === '/api/roles/update') {
        sendJson({ ok: false, error: `人格「${name}」不存在` }, 404);
        return true;
      }
      if (existsOnDisk) {
        const prevContent = ctx.readRoleContent(name);
        const currentSha256 = computeRoleContentSha256(prevContent);
        const expectedSha256 = String(body.expectedSha256 || '').trim().toLowerCase();
        if (expectedSha256 && expectedSha256 !== currentSha256 && body.forceOverwrite !== true) {
          sendJson({
            ok: false,
            conflict: true,
            code: 'ERR_ROLE_SHA256_MISMATCH',
            currentSha256,
            error: '该角色卡已在外部（CLI 或其他窗口）被修改，请先重新载入最新版，或选择备份磁盘版并强制保存',
          }, 409);
          return true;
        }
        try {
          if (prevContent !== content) {
            const snapReason = (expectedSha256 && expectedSha256 !== currentSha256)
              ? 'before_force_overwrite'
              : String(body.reason || 'before_update');
            saveRoleSnapshot(ctx.ROLE_SNAPSHOTS_DIR, name, prevContent, { reason: snapReason });
          }
        } catch {}
      }
      ctx.writeRoleContent(name, content);
      const nextSha256 = computeRoleContentSha256(content);
      log(`控制台：${existsOnDisk ? '更新' : '导入创建'}人格「${name}」（${content.length} 字符）`);
      sendJson({ ok: true, role: name, created: !existsOnDisk, chars: content.length, sha256: nextSha256, warnings: ctx.roleWarnings(content) });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/roles/rename') {
      const body = await readBody();
      let from; let to;
      try { from = ctx.validateRoleName(body.from); to = ctx.validateRoleName(body.to); }
      catch (error) { sendJson({ ok: false, error: error.message }, 400); return true; }
      if (from === to) { sendJson({ ok: true, role: to, renamed: false }); return true; }
      if (!fs.existsSync(ctx.roleFilePath(from))) { sendJson({ ok: false, error: `人格「${from}」不存在` }, 404); return true; }
      if (fs.existsSync(ctx.roleFilePath(to))) { sendJson({ ok: false, error: `人格「${to}」已存在` }, 400); return true; }
      fs.renameSync(ctx.roleFilePath(from), ctx.roleFilePath(to));
      const rs = ctx.readRoleState();
      const switched = rs.role === from;
      const nextOverrides = { ...(rs.overrides || {}) };
      let ovChanged = false;
      for (const [sk, rn] of Object.entries(nextOverrides)) {
        if (rn === from) {
          nextOverrides[sk] = to;
          ovChanged = true;
        }
      }
      if (switched || ovChanged) ctx.writeRoleState(switched ? to : rs.role, rs.mode, nextOverrides);
      log(`控制台：人格重命名「${from}」→「${to}」${switched ? '（当前启用中，已跟随切换）' : ''}`);
      sendJson({ ok: true, role: to, renamed: true, currentFollowed: switched });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/roles/delete') {
      const body = await readBody();
      let name;
      try { name = ctx.validateRoleName(body.name); } catch (error) { sendJson({ ok: false, error: error.message }, 400); return true; }
      if (!fs.existsSync(ctx.roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」不存在` }, 404); return true; }
      try {
        saveRoleSnapshot(ctx.ROLE_SNAPSHOTS_DIR, name, ctx.readRoleContent(name), { reason: 'before_delete' });
      } catch {}
      fs.rmSync(ctx.roleFilePath(name));
      const rs = ctx.readRoleState();
      const cleared = rs.role === name;
      const nextOverrides = { ...(rs.overrides || {}) };
      let ovChanged = false;
      for (const [sk, rn] of Object.entries(nextOverrides)) {
        if (rn === name) {
          delete nextOverrides[sk];
          ovChanged = true;
        }
      }
      if (cleared || ovChanged) ctx.writeRoleState(cleared ? null : rs.role, rs.mode, nextOverrides);
      log(`控制台：删除人格「${name}」${cleared ? '（该人格正在启用，已同时清除当前人格）' : ''}`);
      sendJson({ ok: true, deleted: name, clearedCurrent: cleared });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/roles/snapshots') {
      let name;
      try { name = ctx.validateRoleName(url.searchParams.get('name')); } catch (error) { sendJson({ ok: false, error: error.message }, 400); return true; }
      sendJson({ ok: true, name, snapshots: listRoleSnapshots(ctx.ROLE_SNAPSHOTS_DIR, name) });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/roles/snapshot-content') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      let name;
      try { name = ctx.validateRoleName(url.searchParams.get('name')); } catch (error) { sendJson({ ok: false, error: error.message }, 400); return true; }
      const snapshotId = String(url.searchParams.get('snapshotId') || url.searchParams.get('id') || '').trim();
      const snap = readRoleSnapshot(ctx.ROLE_SNAPSHOTS_DIR, name, snapshotId);
      if (!snap) { sendJson({ ok: false, error: '找不到指定的人设历史快照' }, 404); return true; }
      sendJson({
        ok: true,
        name,
        snapshot: snap,
        sha256: computeRoleContentSha256(snap.content),
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/roles/rollback') {
      const body = await readBody();
      let name;
      try { name = ctx.validateRoleName(body.name); } catch (error) { sendJson({ ok: false, error: error.message }, 400); return true; }
      const snapshotId = String(body.snapshotId ?? '').trim();
      const snap = readRoleSnapshot(ctx.ROLE_SNAPSHOTS_DIR, name, snapshotId);
      if (!snap) { sendJson({ ok: false, error: '找不到指定的人设历史快照' }, 404); return true; }
      let curr = '';
      if (fs.existsSync(ctx.roleFilePath(name))) {
        try {
          curr = ctx.readRoleContent(name);
          if (curr !== snap.content) {
            saveRoleSnapshot(ctx.ROLE_SNAPSHOTS_DIR, name, curr, { reason: 'before_rollback' });
          }
        } catch {}
      }
      const restoredDoc = (curr && body?.keepAvatar !== false)
        ? mergeSnapshotKeepingCurrentAvatar(snap.content, curr)
        : snap.content;
      ctx.writeRoleContent(name, restoredDoc);
      log(`控制台：人设「${name}」已回滚至快照 ${snapshotId}`);
      sendJson({
        ok: true,
        name,
        content: restoredDoc,
        sha256: computeRoleContentSha256(restoredDoc),
        chars: restoredDoc.length,
        warnings: ctx.roleWarnings(restoredDoc),
        snapshots: listRoleSnapshots(ctx.ROLE_SNAPSHOTS_DIR, name),
      });
      return true;
    }

    return false;
  };
}
