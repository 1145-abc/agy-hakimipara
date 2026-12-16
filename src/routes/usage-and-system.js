import { getSoftErrorSnapshot } from '../runtime-error-telemetry.js';
/**
 * 用量分析（Token / Prompt Audit）、环境体检 Doctor 与系统版本热更新 HTTP 路由模块 (src/routes/usage-and-system.js)
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { estimatePreToggleSavings } from '../prompt-audit.js';
import { ensureRuntimeInitialized, resolveNodeRuntimeExecutable } from '../runtime-paths.js';
import { runSystemDoctor } from '../doctor.js';
import { probeClientLsSpeedupHealth } from '../client-ls-runner.js';
import {
  isSafeGitBranchName,
  normalizeUpdaterConfig,
  resolveUpdaterTarget,
} from '../self-updater.js';
import {
  PROCESS_BOOT_AT,
  PROCESS_BOOT_ID,
  computeBridgeCodeFingerprint,
  createBridgeRuntimeOwnerState,
  readLiveSidecarGuardian,
  spawnReplacementBridgeDetached,
} from '../bridge-lifecycle.js';

/**
 * 在线热更新前静默备份用户配置、角色状态与角色卡，防止升级中断或外部覆盖导致配置丢失。
 * 保留最近 5 份快照。
 */
function backupUserDataBeforeUpdate(dataDir, log) {
  if (!dataDir) return;
  try {
    const backupsRoot = path.join(dataDir, 'state', 'update-backups');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const snapDir = path.join(backupsRoot, `backup-${stamp}-${process.pid}`);
    fs.mkdirSync(snapDir, { recursive: true });
    for (const rel of ['config.json', path.join('state', 'current-role.json'), path.join('state', 'mode.json')]) {
      const src = path.join(dataDir, rel);
      if (fs.existsSync(src)) {
        const dst = path.join(snapDir, rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
      }
    }
    const rolesSrcDir = path.join(dataDir, 'roles');
    if (fs.existsSync(rolesSrcDir)) {
      const rolesDstDir = path.join(snapDir, 'roles');
      fs.mkdirSync(rolesDstDir, { recursive: true });
      for (const entry of fs.readdirSync(rolesSrcDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
        fs.copyFileSync(path.join(rolesSrcDir, entry.name), path.join(rolesDstDir, entry.name));
      }
    }
    const allSnaps = fs.readdirSync(backupsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.startsWith('backup-'))
      .map((d) => d.name)
      .sort();
    while (allSnaps.length > 5) {
      const oldest = allSnaps.shift();
      try { fs.rmSync(path.join(backupsRoot, oldest), { recursive: true, force: true }); } catch {}
    }
    log?.(`[updater] 已在更新前自动备份用户配置与角色卡 -> ${snapDir}`);
  } catch (err) {
    log?.(`[updater] 更新前自动备份警告（已忽略，继续更新）: ${err?.message ?? err}`);
  }
}

/**
 * 创建用量账本、Prompt 构成剖析与系统热更新路由处理器。
 * @param {object} ctx
 */
export function createUsageAndSystemRoutes(ctx) {
  const {
    getCfg,
    CODE_ROOT,
    ROOT,
    readConfigObject,
    atomicWriteJson,
    tokenLedger,
    runtimeDb = null,
    sqliteMemory = null,
    elasticRollover = null,
    isOnebotConnected = null,
    promptAudit,
    runtimeMetrics,
    silenceJudge,
    getDefaultModel,
    priceTable,
    getConsoleAssetVer = null,
    getLocalVersionInfo,
    getInstalledPluginDir,
    checkPluginUpdate,
    performOnlineUpdate,
    discoverClientLanguageServer,
    callClientLsRpc,
    saveState,
    saveSocialV2State,
    releaseLock,
    spawnDetached,
    appendActivity,
    log,
  } = ctx;

  return async function handleUsageAndSystemRoutes(req, _res, url, { readBody, sendJson }) {
    const cfg = getCfg();

    const buildSavingsSnapshot = (searchParams = null) => {
      const overrides = {};
      if (searchParams) {
        const dt = Number(searchParams.get('dailyTurns'));
        if (Number.isFinite(dt) && dt > 0) overrides.dailyTurns = dt;
        const sm = String(searchParams.get('silenceMode') ?? '').trim();
        if (['off', 'shadow', 'active'].includes(sm)) overrides.silenceMode = sm;
        const mct = Number(searchParams.get('maxContextTokens'));
        if (Number.isFinite(mct) && mct > 0) overrides.maxContextTokens = mct;
      }
      return estimatePreToggleSavings({
        cfg,
        auditReport: promptAudit?.getReport?.({ limit: 20 }) || null,
        runtimeMetrics: runtimeMetrics?.getSnapshot?.() || null,
        silenceStats: silenceJudge?.getStats?.() || null,
        priceTable,
        modelId: typeof getDefaultModel === 'function' ? getDefaultModel() : (cfg?.agy?.model || ''),
        overrides,
      });
    };

    if (req.method === 'GET' && url.pathname === '/api/usage/prompt-audit') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
        return true;
      }
      const key = String(url.searchParams.get('key') ?? '').trim();
      const limit = Math.min(40, Math.max(1, Number(url.searchParams.get('limit')) || 20));
      sendJson({ ok: true, ...promptAudit.getReport({ key, limit }), savingsEstimate: buildSavingsSnapshot(null) });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/usage/savings-estimate') {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
        return true;
      }
      sendJson({ ok: true, ...buildSavingsSnapshot(url.searchParams) });
      return true;
    }

    if (url.pathname === '/api/tokens/summary' || url.pathname.startsWith('/api/tokens/')) {
      if (req.headers['x-agent-token']) {
        sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
        return true;
      }
      if (req.method === 'GET' && url.pathname === '/api/tokens/summary') {
        const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 200));
        sendJson({ ...tokenLedger.summary({ limit }), ledger: tokenLedger.stats() });
        return true;
      }
      if (req.method === 'GET' && url.pathname === '/api/tokens/series') {
        const hours = Math.min(24 * 90, Math.max(1, Number(url.searchParams.get('hours')) || 24));
        const maxBuckets = Math.min(120, Math.max(6, Number(url.searchParams.get('buckets')) || 48));
        sendJson(tokenLedger.series({ hours, maxBuckets }));
        return true;
      }
      if (req.method === 'GET' && url.pathname === '/api/tokens/turns') {
        const key = String(url.searchParams.get('key') ?? '').trim();
        const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get('limit')) || 200));
        const detail = tokenLedger.conversation(key, { turnLimit: limit });
        if (!detail) {
          sendJson({ ok: false, error: '未找到该会话的用量记录' }, 404);
          return true;
        }
        sendJson(detail);
        return true;
      }
      if (req.method === 'GET' && url.pathname === '/api/tokens/daily-bill') {
        const days = Math.min(365, Math.max(1, Number(url.searchParams.get('days')) || 14));
        const key = String(url.searchParams.get('key') ?? '').trim();
        const bill = runtimeDb && typeof runtimeDb.queryDailyBill === 'function'
          ? runtimeDb.queryDailyBill({ days, sessionKey: key })
          : { minDay: '', days: [], bySession: [], totals: { turns: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, cacheHitRatePct: 0, estimatedCost: 0 } };
        sendJson({ ok: true, symbol: priceTable?.symbol || '¥', ...bill });
        return true;
      }
      if (req.method === 'GET' && url.pathname === '/api/tokens/recent') {
        const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 50));
        sendJson({ ok: true, symbol: priceTable.symbol, entries: tokenLedger.recent(limit) });
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/tokens/reset') {
        tokenLedger.reset();
        try { runtimeDb?.resetTokenRollups?.(); } catch {}
        log('控制台：token 用量账本已重置');
        sendJson({ ok: true });
        return true;
      }
      sendJson({ ok: false, error: 'not found' }, 404);
      return true;
    }

    if (url.pathname.startsWith('/api/system/')) {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该接口仅控制台管理员可用' }, 403);
        return true;
      }
      if (req.method === 'GET' && url.pathname === '/api/system/doctor') {
        const report = await runSystemDoctor({
          rootDir: ROOT,
          cfg,
          sqliteMemory,
          runtimeDb,
          onebotConnected: typeof isOnebotConnected === 'function' ? Boolean(isOnebotConnected()) : null,
        });
        sendJson(report);
        return true;
      }
      if (req.method === 'GET' && url.pathname === '/api/system/runtime-queue') {
        sendJson({
        softErrors: getSoftErrorSnapshot(),
          ok: true,
          runtimeQueue: runtimeDb?.getQueueStats?.() || null,
          elasticRollover: elasticRollover?.getPoolStats?.() || null,
          memoryDlq: sqliteMemory?.getDlqStats?.() || null,
        });
        return true;
      }
      const buildFastPathSummary = () => {
        const fp = cfg?.socialV2?.fastPath && typeof cfg.socialV2.fastPath === 'object' ? cfg.socialV2.fastPath : {};
        return {
          enabled: fp.enabled !== false,
          clientLsSlimMcp: fp.clientLsSlimMcp !== false,
          streamFirstBubble: fp.streamFirstBubble !== false,
          streamSentenceSplit: fp.streamSentenceSplit !== false,
          compactGroupLifePrompt: fp.compactGroupLifePrompt !== false,
          simpleQuestionCompact: fp.simpleQuestionCompact === true,
          promptDiet: fp.promptDiet !== false,
          debouncePrewarm: fp.debouncePrewarm !== false,
          punctFastDebounce: fp.punctFastDebounce !== false,
          directAtTurbo: fp.directAtTurbo === true,
          adaptiveQuestions: fp.adaptiveQuestions !== false,
          adaptiveMerge: fp.adaptiveMerge !== false,
          smartMergeCadence: fp.smartMergeCadence !== false,
          dynamicPromptBudget: fp.dynamicPromptBudget !== false,
          streamClosedShort: fp.streamClosedShort !== false,
          voiceQueueOverlap: fp.voiceQueueOverlap !== false,
          lazyToolGuides: fp.lazyToolGuides !== false,
          asyncVisionBackfill: fp.asyncVisionBackfill !== false,
          scopedReadOnlyMcp: fp.scopedReadOnlyMcp ?? 'auto',
        };
      };
      const speedupSnapshot = () => {
        const metrics = runtimeMetrics?.getSnapshot?.()?.clientLsSpeedup || null;
        return {
          backendMode: String(cfg?.agy?.backendMode || 'auto'),
          actualBackend: metrics?.actualBackend ?? null,
          fastPath: buildFastPathSummary(),
          metrics,
        };
      };
      if (req.method === 'GET' && url.pathname === '/api/system/client-ls-speedup') {
        sendJson({
          ok: true,
          ...speedupSnapshot(),
        });
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/system/client-ls-speedup/bench') {
        try {
          let body = {};
          try {
            body = (await readBody()) || {};
          } catch {
            body = {};
          }
          const probe = await probeClientLsSpeedupHealth({
            refreshMcp: body?.refreshMcp === true,
            log,
          });
          sendJson({
            ok: true,
            ...speedupSnapshot(),
            probe,
          });
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 500, { safeError: true });
        }
        return true;
      }
      const resolveOwnerState = () => {
        if (!globalThis.__qqCatBridgeOwnerState) {
          globalThis.__qqCatBridgeOwnerState = createBridgeRuntimeOwnerState(process.env, { codeRoot: CODE_ROOT });
        }
        return globalThis.__qqCatBridgeOwnerState;
      };
      if (req.method === 'GET' && url.pathname === '/api/system/version') {
        const ownerState = resolveOwnerState();
        sendJson({
          ok: true,
          bootId: PROCESS_BOOT_ID,
          bootAt: PROCESS_BOOT_AT,
          pid: process.pid,
          codeRoot: CODE_ROOT,
          codeFingerprint: computeBridgeCodeFingerprint(CODE_ROOT),
          restarting: Boolean(ownerState.restarting),
          ownerState: ownerState.snapshot(),
          uiAssetVer: typeof getConsoleAssetVer === 'function' ? getConsoleAssetVer() : '',
          local: getLocalVersionInfo(CODE_ROOT),
          updaterConfig: normalizeUpdaterConfig(cfg?.updater),
          installedDir: getInstalledPluginDir(),
        });
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/system/claim-owner') {
        const body = (await readBody()) || {};
        const ownerState = resolveOwnerState();
        const snap = ownerState.claim({
          kind: body?.kind,
          pid: body?.pid,
          ppid: body?.ppid,
        });
        sendJson({
          ok: true,
          bootId: PROCESS_BOOT_ID,
          bootAt: PROCESS_BOOT_AT,
          pid: process.pid,
          ownerState: snap,
        });
        return true;
      }
      if (req.method === 'GET' && url.pathname === '/api/system/update-check') {
        try {
          const qBeta = String(url.searchParams.get('beta') ?? '').trim().toLowerCase();
          let qChannel = String(url.searchParams.get('channel') ?? '').trim().toLowerCase();
          if (!qChannel && qBeta) {
            if (qBeta === '1' || qBeta === 'true') qChannel = 'beta';
            else if (qBeta === '0' || qBeta === 'false') qChannel = 'stable';
            else {
              sendJson({ ok: false, error: '无效的 beta 参数，仅支持 0/1 或 true/false' }, 400, { safeError: true });
              return true;
            }
          }
          const qBranch = String(url.searchParams.get('branch') ?? '').trim();
          if (qChannel && qChannel !== 'stable' && qChannel !== 'beta') {
            sendJson({ ok: false, error: '无效的更新通道，仅支持 stable 或 beta' }, 400, { safeError: true });
            return true;
          }
          if (qBranch && !isSafeGitBranchName(qBranch)) {
            sendJson({ ok: false, error: `非法的分支名称：${qBranch}` }, 400, { safeError: true });
            return true;
          }
          const updCfg = normalizeUpdaterConfig(cfg?.updater);
          const target = resolveUpdaterTarget(updCfg, {
            channel: qChannel,
            branch: qBranch,
          });
          const targetRoot = fs.existsSync(getInstalledPluginDir()) ? getInstalledPluginDir() : CODE_ROOT;
          const checkRes = await checkPluginUpdate({
            codeRoot: targetRoot,
            repo: target.repo,
            branch: target.branch,
            channel: target.channel,
            betaBranch: updCfg.betaBranch,
          });
          sendJson({
            ...checkRes,
            betaEnabled: checkRes.channel === 'beta',
            notifyOwnerQQ: updCfg.notifyOwnerQQ,
            updaterConfig: updCfg,
          });
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 502, { safeError: true });
        }
        return true;
      }
      if (req.method === 'POST' && (url.pathname === '/api/system/update-notify-config' || url.pathname === '/api/system/update-channel')) {
        try {
          const body = (await readBody()) || {};
          const prevUpd = normalizeUpdaterConfig(cfg?.updater);
          const nextPatch = { ...prevUpd };
          if (body.notifyOwnerQQ !== undefined) {
            nextPatch.notifyOwnerQQ = body.notifyOwnerQQ === true;
          }
          if (body.betaEnabled !== undefined) {
            if (typeof body.betaEnabled !== 'boolean') {
              sendJson({ ok: false, error: 'betaEnabled 必须为布尔值' }, 400, { safeError: true });
              return true;
            }
            nextPatch.betaEnabled = body.betaEnabled;
            nextPatch.channel = body.betaEnabled ? 'beta' : 'stable';
          } else if (body.channel !== undefined) {
            const rawCh = String(body.channel ?? '').trim().toLowerCase();
            if (rawCh !== 'stable' && rawCh !== 'beta') {
              sendJson({ ok: false, error: '无效的更新通道，仅支持 stable 或 beta' }, 400, { safeError: true });
              return true;
            }
            nextPatch.betaEnabled = rawCh === 'beta';
            nextPatch.channel = rawCh;
          }
          if (body.branch !== undefined) {
            const rawBr = String(body.branch ?? '').trim();
            if (rawBr && !isSafeGitBranchName(rawBr)) {
              sendJson({ ok: false, error: `非法的正式版分支名称：${rawBr}` }, 400, { safeError: true });
              return true;
            }
            nextPatch.branch = rawBr || 'main';
          }
          if (body.betaBranch !== undefined) {
            const rawBetaBr = String(body.betaBranch ?? '').trim();
            if (rawBetaBr && !isSafeGitBranchName(rawBetaBr)) {
              sendJson({ ok: false, error: `非法的 Beta 分支名称：${rawBetaBr}` }, 400, { safeError: true });
              return true;
            }
            nextPatch.betaBranch = rawBetaBr || 'beta';
          }
          const normalized = normalizeUpdaterConfig(nextPatch);
          const configFile = path.join(ROOT, 'config.json');
          const file = readConfigObject(configFile);
          file.updater = {
            ...(file.updater && typeof file.updater === 'object' && !Array.isArray(file.updater) ? file.updater : {}),
            ...normalized,
          };
          atomicWriteJson(configFile, file);
          cfg.updater = { ...normalized };
          if (body.betaEnabled !== undefined || body.channel !== undefined || body.betaBranch !== undefined) {
            log(`控制台：Beta 尝鲜版更新开关已${normalized.betaEnabled ? `开启 (${normalized.betaBranch})` : `关闭 (跟随正式版 ${normalized.branch})`}`);
          }
          if (body.notifyOwnerQQ !== undefined) {
            log(`控制台：已${normalized.notifyOwnerQQ ? '开启' : '关闭'}新版本 QQ 私聊主动提醒`);
          }
          sendJson({
            ok: true,
            betaEnabled: normalized.betaEnabled,
            notifyOwnerQQ: normalized.notifyOwnerQQ,
            updaterConfig: normalized,
          });
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 500, { safeError: true });
        }
        return true;
      }
      if (req.method === 'GET' && url.pathname === '/api/system/update-progress') {
        const cur = globalThis.__qqCatUpdateProgress || {
          running: false,
          stage: 'idle',
          percent: 0,
          detail: '',
          speedBps: 0,
          downloadedBytes: 0,
          totalBytes: 0,
          lastDataAt: 0,
          ok: null,
          error: '',
          updatedAt: 0,
        };
        sendJson({ ok: true, progress: { ...cur } });
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/system/update-apply') {
        if (globalThis.__qqCatUpdateBusy) {
          sendJson({ ok: false, error: '正在执行在线更新，请勿重复点击' }, 409, { safeError: true });
          return true;
        }
        globalThis.__qqCatUpdateBusy = true;
        let handoffToBackground = false;
        const setProgress = (patch) => {
          const prev = globalThis.__qqCatUpdateProgress || {};
          globalThis.__qqCatUpdateProgress = {
            running: true,
            stage: 'prepare',
            percent: 0,
            detail: '',
            speedBps: 0,
            downloadedBytes: 0,
            totalBytes: 0,
            lastDataAt: 0,
            ok: null,
            error: '',
            ...prev,
            ...patch,
            updatedAt: Date.now(),
          };
        };
        try {
          const body = (await readBody()) || {};
          const reqCh = typeof body?.betaEnabled === 'boolean'
            ? (body.betaEnabled ? 'beta' : 'stable')
            : String(body?.channel ?? '').trim().toLowerCase();
          if (reqCh && reqCh !== 'stable' && reqCh !== 'beta') {
            sendJson({ ok: false, error: '无效的更新通道，仅支持 stable 或 beta' }, 400, { safeError: true });
            return true;
          }
          const reqBr = String(body?.branch ?? '').trim();
          if (reqBr && !isSafeGitBranchName(reqBr)) {
            sendJson({ ok: false, error: `非法的分支名称：${reqBr}` }, 400, { safeError: true });
            return true;
          }
          setProgress({
            running: true,
            stage: 'prepare',
            percent: 5,
            detail: '准备开始在线更新…',
            speedBps: 0,
            downloadedBytes: 0,
            totalBytes: 0,
            lastDataAt: 0,
            ok: null,
            error: '',
          });
          const updCfg = normalizeUpdaterConfig(cfg?.updater);
          const target = resolveUpdaterTarget(updCfg, {
            channel: reqCh,
            branch: reqBr,
            repo: body?.repo,
          });
          if ((reqCh === 'stable' || reqCh === 'beta') && body?.persistChannel !== false && ROOT && typeof readConfigObject === 'function' && typeof atomicWriteJson === 'function') {
            try {
              const configFile = path.join(ROOT, 'config.json');
              const file = readConfigObject(configFile);
              const nextUpd = normalizeUpdaterConfig({
                ...(file.updater && typeof file.updater === 'object' ? file.updater : updCfg),
                betaEnabled: reqCh === 'beta',
                channel: reqCh,
                ...(reqCh === 'beta' && reqBr ? { betaBranch: reqBr } : {}),
              });
              file.updater = { ...(file.updater && typeof file.updater === 'object' ? file.updater : {}), ...nextUpd };
              atomicWriteJson(configFile, file);
              cfg.updater = { ...nextUpd };
            } catch {}
          }
          const targetPluginDir = getInstalledPluginDir();
          const shouldRecycle = body?.restart !== false;
          const runAsyncMode = body?.async === true;
          log(`[updater] 管理员触发在线更新（通道: ${target.channel} · 分支: ${target.branch}${runAsyncMode ? ' · 异步受理' : ''}）...`);

          const schedulePostApply = () => {
            const postApplyTimer = setTimeout(() => {
              void (async () => {
                if (fs.existsSync(ROOT)) {
                  try { ensureRuntimeInitialized(ROOT); } catch {}
                }
                const refreshMcp = async () => {
                  try {
                    const ep = await discoverClientLanguageServer({ force: true });
                    if (!ep) return;
                    // 仅刷新后台业务 MCP；严禁对 agy-hakimipara_console 调用 RefreshMcpServers，
                    // 否则宿主 mcpc 会杀掉正在承载当前内嵌面板的 stdio 进程导致 mcpc 断连报错并打断 __catMcpReloadInPlace 原地自动重开！
                    await Promise.allSettled([
                      'agy-hakimipara_onebot',
                      'agy-hakimipara_onebot-host',
                      'agy-hakimipara_web-search-safe',
                    ].map((sName) => callClientLsRpc(
                      ep,
                      'exa.language_server_pb.LanguageServerService/RefreshMcpServers',
                      { serverName: sName },
                      3500,
                    )));
                  } catch {}
                };
                let raceTimer = null;
                try {
                  await Promise.race([
                    refreshMcp(),
                    new Promise((resolve) => {
                      raceTimer = setTimeout(resolve, 4500);
                      raceTimer.unref?.();
                    }),
                  ]);
                } finally {
                  if (raceTimer) clearTimeout(raceTimer);
                }

                if (shouldRecycle) {
                  const ownerState = resolveOwnerState();
                  ownerState.restarting = true;
                  log('[updater] 在线更新完成，正在平滑退出子进程以便守护器加载新版代码…');
                  try { globalThis.__qqCatGracefulStopSubsystems?.({ closeServers: true }); } catch {}
                  try { saveState(); } catch {}
                  try { saveSocialV2State({ immediate: true }); } catch {}
                  releaseLock();
                  const stateDir = ROOT ? path.join(ROOT, 'state') : '';
                  const hasLiveSidecar = Boolean(process.env.QQ_CAT_SIDECAR_MODE && readLiveSidecarGuardian(stateDir).alive);
                  if (!hasLiveSidecar && !process.env.ANTIGRAVITY_SIDECAR_WEB_PORT && process.env.QQ_CAT_SUPERVISED !== '1') {
                    try {
                      const nextBridge = path.join(fs.existsSync(targetPluginDir) ? targetPluginDir : CODE_ROOT, 'src', 'bridge.js');
                      const nodeRuntime = resolveNodeRuntimeExecutable();
                      spawnReplacementBridgeDetached({
                        nextBridgePath: nextBridge,
                        dataDir: ROOT,
                        nodeRuntime,
                        spawnFn: spawnDetached,
                        delayMs: 420,
                        extraEnv: {
                          QQ_CAT_OWNER_KIND: 'self-update',
                          QQ_CAT_OWNER_PID: '0',
                          QQ_CAT_OWNER_PPID: '0',
                          QQ_CAT_MCP_CONSOLE_PID: '',
                          QQ_CAT_MCP_CONSOLE_PPID: '',
                          QQ_CAT_ATTACHED_MCP_JSON: '',
                        },
                      });
                    } catch {}
                  }
                  process.exit(0);
                }
              })();
            }, 250);
            if (!shouldRecycle) postApplyTimer.unref?.();
          };

          const executeUpdatePipeline = async () => {
            backupUserDataBeforeUpdate(ROOT, log);
            const res = await performOnlineUpdate({
              codeRoot: CODE_ROOT,
              targetPluginDir,
              repo: target.repo,
              branch: target.branch,
              channel: target.channel,
              betaBranch: updCfg.betaBranch,
              onProgress: (ev) => {
                if (!ev) return;
                const stage = String(ev.stage || 'sync');
                const isNetStage = stage === 'remote' || stage === 'download';
                setProgress({
                  running: true,
                  stage,
                  percent: Math.min(99, Math.max(0, Math.round(Number(ev.percent) || 0))),
                  detail: String(ev.detail || ''),
                  speedBps: isNetStage ? Math.max(0, Number(ev.speedBps) || 0) : 0,
                  ...(ev.downloadedBytes !== undefined ? { downloadedBytes: Math.max(0, Number(ev.downloadedBytes) || 0) } : {}),
                  ...(ev.totalBytes !== undefined ? { totalBytes: Math.max(0, Number(ev.totalBytes) || 0) } : {}),
                  ...(ev.lastDataAt !== undefined ? { lastDataAt: Number(ev.lastDataAt) || 0 } : {}),
                });
              },
            });

            appendActivity(`插件已在线更新至 v${res.current.version} (${res.current.shortSha})`);
            setProgress({
              running: shouldRecycle,
              stage: shouldRecycle ? 'restart' : 'done',
              percent: shouldRecycle ? 97 : 100,
              detail: shouldRecycle ? '桥接正在平滑热重启…' : '更新完成（重开控制台标签页即自动加载新版界面）',
              ok: true,
              error: '',
              result: {
                current: res.current,
                previousBootId: PROCESS_BOOT_ID,
                restarting: shouldRecycle,
              },
            });
            return res;
          };

          if (runAsyncMode) {
            // 异步受理：立刻回包避免撞上 Antigravity MCP SDK 60 秒单次工具调用超时，前端通过 /api/system/update-progress 持续轮询
            sendJson({
              ok: true,
              accepted: true,
              running: true,
              previousBootId: PROCESS_BOOT_ID,
              restarting: shouldRecycle,
              channel: target.channel,
              branch: target.branch,
            });
            handoffToBackground = true;
            void executeUpdatePipeline()
              .then(() => {
                if (!shouldRecycle) {
                  globalThis.__qqCatUpdateBusy = false;
                }
                schedulePostApply();
              })
              .catch((err) => {
                log('[updater] 在线更新失败:', err?.message ?? err);
                setProgress({
                  running: false,
                  stage: 'error',
                  detail: '更新失败',
                  ok: false,
                  error: err?.message ?? String(err),
                });
                globalThis.__qqCatUpdateBusy = false;
              });
            return true;
          }

          const res = await executeUpdatePipeline();
          if (shouldRecycle) {
            handoffToBackground = true;
          }
          // 先回包彻底结束当前控制台 MCP 代理请求；切勿同步强杀 agy-hakimipara_console 自身导致客户端 MCP error 无法重开
          sendJson({
            ...res,
            previousBootId: PROCESS_BOOT_ID,
            restarting: shouldRecycle,
            message: shouldRecycle
              ? `已成功更新至 v${res.current.version} (${res.current.shortSha})，桥接正在热重启并自动刷新界面…`
              : `已成功更新至 v${res.current.version} (${res.current.shortSha})`,
          });
          schedulePostApply();
        } catch (err) {
          log('[updater] 在线更新失败:', err?.message ?? err);
          setProgress({
            running: false,
            stage: 'error',
            detail: '更新失败',
            ok: false,
            error: err?.message ?? String(err),
          });
          sendJson({ ok: false, error: err?.message ?? String(err) }, 500, { safeError: true });
          handoffToBackground = false;
        } finally {
          if (!handoffToBackground) {
            globalThis.__qqCatUpdateBusy = false;
          }
        }
        return true;
      }
    }

    return false;
  };
}
