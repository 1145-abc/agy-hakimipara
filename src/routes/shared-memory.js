/**
 * 跨端共享记忆账本与通用标准桥接管理路由模块 (src/routes/shared-memory.js)
 */
import crypto from 'node:crypto';
import path from 'node:path';

/**
 * 创建跨端共享记忆与通用接入通道管理路由处理器。
 * @param {object} ctx
 */
export function createSharedMemoryAndGenericRoutes(ctx) {
  const {
    getCfg,
    ROOT,
    readConfigObject,
    atomicWriteJson,
    sharedMemory,
    normalizeSharedMemoryConfig,
    normalizeGenericChannelConfig,
    genericAdapter,
    biliRuntime,
    getAllowedBiliMids,
    isOwnerBiliSessionKey,
    canonicalV2Key,
    socialV2,
    tokenEq,
    v2SessionAllowed,
    isOwnerQqSessionKey,
    isOwnerPrivateSessionKey,
    verifyDesktopOwnerCall,
    getBoundBridgePort,
    ownerContext = null,
    appendActivity,
    log,
  } = ctx;

  return async function handleSharedMemoryAndGenericRoutes(req, _res, url, { readBody, sendJson }) {
    const cfg = getCfg();

    if (url.pathname.startsWith('/api/shared-memory/admin/')) {
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该共享记忆管理接口仅控制台管理员可用' }, 403);
        return true;
      }
      if (req.method === 'GET' && url.pathname === '/api/shared-memory/admin/list') {
        const visibility = String(url.searchParams.get('visibility') || 'all');
        const category = String(url.searchParams.get('category') || 'all');
        const keyword = String(url.searchParams.get('keyword') || '');
        const limit = Number(url.searchParams.get('limit')) || 100;
        const resList = sharedMemory.query({ canReadOwner: true, visibility, category, keyword, limit });
        sendJson({ ok: true, config: normalizeSharedMemoryConfig(cfg.sharedMemory), ...resList });
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/shared-memory/admin/config') {
        const body = await readBody();
        const incoming = (body && typeof body.config === 'object' && body.config) ? body.config : body;
        const nextSm = normalizeSharedMemoryConfig({ ...(cfg.sharedMemory ?? {}), ...incoming });
        const configFile = path.join(ROOT, 'config.json');
        const file = readConfigObject(configFile);
        file.sharedMemory = nextSm;
        atomicWriteJson(configFile, file);
        cfg.sharedMemory = nextSm;
        log(`控制台：已更新跨端共享记忆设置 (enabled=${nextSm.enabled}, ownerPrivate=${nextSm.injectOwnerPrivate}, groupPublic=${nextSm.injectGroupPublic})`);
        sendJson({ ok: true, config: nextSm });
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/shared-memory/admin/upsert') {
        try {
          const body = await readBody();
          const r = sharedMemory.upsert({
            content: body?.content,
            visibility: body?.visibility || 'owner',
            category: body?.category || 'note',
            source: body?.source || 'console',
            pinned: Boolean(body?.pinned),
            canWriteOwner: true,
          });
          log(`控制台：写入跨端共享记忆 [${r.entry.visibility}] ${r.entry.content.slice(0, 50)}`);
          sendJson(r);
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
        }
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/shared-memory/admin/update') {
        try {
          const body = await readBody();
          const r = sharedMemory.updateById(body?.id, body || {}, { canWriteOwner: true });
          sendJson(r);
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
        }
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/shared-memory/admin/delete') {
        const body = await readBody();
        const r = sharedMemory.removeById(body?.id, { canWriteOwner: true });
        sendJson(r, r.ok ? 200 : 404, { safeError: true });
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/shared-memory/admin/clear') {
        const body = await readBody();
        const vis = body?.visibility || 'all';
        const cat = body?.category || 'all';
        const r = sharedMemory.clear({ visibility: vis, category: cat, canWriteOwner: true });
        log(`控制台：已清空跨端共享记忆 (visibility=${vis}, category=${cat}, 共 ${r.removedCount} 条)`);
        sendJson(r);
        return true;
      }
      sendJson({ ok: false, error: '未知的共享记忆管理接口' }, 404);
      return true;
    }

    // 桌面客户端日常会话专属通道
    if (url.pathname.startsWith('/api/shared-memory/desktop/')) {
      if (req.headers['x-agent-token']) {
        sendJson({ ok: false, error: '未授权：普通会话令牌不可访问桌面共享记忆' }, 403);
        return true;
      }
      if (req.headers['x-agent-call'] !== undefined) {
        if (typeof verifyDesktopOwnerCall !== 'function' || !verifyDesktopOwnerCall(req)) {
          sendJson({ ok: false, error: '未授权：桌面共享记忆仅限本机桌面主人通道调用' }, 403);
          return true;
        }
      }
      if (req.method === 'GET' && url.pathname === '/api/shared-memory/desktop/list') {
        const visibility = String(url.searchParams.get('visibility') || 'all');
        const category = String(url.searchParams.get('category') || 'all');
        const keyword = String(url.searchParams.get('keyword') || '');
        const limit = Number(url.searchParams.get('limit')) || 50;
        sendJson({ ok: true, ...sharedMemory.query({ canReadOwner: true, visibility, category, keyword, limit }) });
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/shared-memory/desktop/add') {
        try {
          const body = await readBody();
          const r = sharedMemory.upsert({
            content: body?.content,
            visibility: body?.visibility || 'owner',
            category: body?.category || 'note',
            source: 'desktop',
            pinned: Boolean(body?.pinned),
            canWriteOwner: true,
          });
          log(`[shared-memory] 桌面客户端写入共享记忆 [${r.entry.visibility}]: ${r.entry.content.slice(0, 60)}`);
          appendActivity(`共享记忆 [桌面写入·${r.entry.visibility}]：${r.entry.content.slice(0, 50)}`);
          sendJson(r);
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
        }
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/shared-memory/desktop/delete') {
        const body = await readBody();
        const r = sharedMemory.removeById(body?.id, { canWriteOwner: true });
        sendJson(r, r.ok ? 200 : 404, { safeError: true });
        return true;
      }
      sendJson({ ok: false, error: '未知的桌面共享记忆接口' }, 404);
      return true;
    }

    // 猫猫会话内共享记忆通道
    if (url.pathname.startsWith('/api/socialV2/shared-memory')) {
      const agentTok = String(req.headers['x-agent-token'] || '').trim();
      const verifySharedMemSession = (rawKey) => {
        const trimmed = String(rawKey || '').trim();
        const biliMatch = /^bili-dm:(\d{1,20})$/.exec(trimmed);
        if (biliMatch) {
          const mid = biliMatch[1];
          const expectedBiliTok = biliRuntime.sessionTokens.get(trimmed);
          if (!agentTok || !expectedBiliTok || !tokenEq(agentTok, expectedBiliTok) || !getAllowedBiliMids().includes(mid)) {
            return null;
          }
          const isOwner = isOwnerBiliSessionKey(trimmed);
          return { cKey: trimmed, isOwner, sourceTag: isOwner ? 'bili-owner' : trimmed };
        }
        const cKey = canonicalV2Key(trimmed);
        const stV2 = cKey ? socialV2.conversations.get(cKey) : null;
        if (!cKey || !stV2 || !agentTok || !stV2.agentToken || !tokenEq(agentTok, stV2.agentToken) || !v2SessionAllowed(cKey)) {
          return null;
        }
        const checkOwnerFn = typeof isOwnerPrivateSessionKey === 'function'
          ? isOwnerPrivateSessionKey
          : isOwnerQqSessionKey;
        const isOwner = Boolean(checkOwnerFn?.(cKey));
        const ownerSourceTag = String(cKey).startsWith('wechat:')
          ? 'wechat-owner'
          : (cKey === 'desktop:pet' ? 'desktop-pet' : 'qq-owner');
        return { cKey, isOwner, sourceTag: isOwner ? ownerSourceTag : cKey };
      };

      if (req.method === 'GET' && url.pathname === '/api/socialV2/shared-memory') {
        const auth = verifySharedMemSession(url.searchParams.get('key'));
        if (!auth) {
          sendJson({ ok: false, error: '会话令牌无效或会话不在允许范围内' }, 403);
          return true;
        }
        if (ownerContext?.isTargetKey?.(auth.cKey)) {
          sendJson({ ok: true, isOwnerSession: auth.isOwner, items: [], total: 0, isolatedByProvider: true });
          return true;
        }
        const category = String(url.searchParams.get('category') || 'all');
        const keyword = String(url.searchParams.get('keyword') || '');
        const resList = sharedMemory.query({
          canReadOwner: auth.isOwner,
          visibility: auth.isOwner ? 'all' : 'public',
          category,
          keyword,
          limit: 30,
        });
        sendJson({ ok: true, isOwnerSession: auth.isOwner, ...resList });
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/socialV2/shared-memory-add') {
        try {
          const body = await readBody();
          const auth = verifySharedMemSession(body?.key);
          if (!auth) {
            sendJson({ ok: false, error: '会话令牌无效或会话不在允许范围内' }, 403);
            return true;
          }
          if (ownerContext?.isTargetKey?.(auth.cKey)) {
            sendJson({ ok: false, error: '当前主人私聊已启用 外部角色记忆，已禁用跨端共享记忆写入以避免双写' }, 403);
            return true;
          }
          const r = sharedMemory.upsert({
            content: body?.content,
            visibility: auth.isOwner ? (body?.visibility || 'owner') : 'public',
            category: body?.category || (auth.isOwner ? 'note' : 'group_fun'),
            source: auth.sourceTag,
            pinned: auth.isOwner ? Boolean(body?.pinned) : false,
            canWriteOwner: auth.isOwner,
          });
          log(`[shared-memory] 猫猫会话 (${auth.cKey}) 写入共享记忆 [${r.entry.visibility}]: ${r.entry.content.slice(0, 60)}`);
          appendActivity(`共享记忆 [${auth.cKey}·${r.entry.visibility}]：${r.entry.content.slice(0, 50)}`);
          sendJson(r);
        } catch (err) {
          sendJson({ ok: false, error: err?.message ?? String(err) }, 400, { safeError: true });
        }
        return true;
      }
    }

    // 通用中立标准桥接接口管理路由
    if (url.pathname.startsWith('/api/generic/admin/')) {
      const boundBridgePort = typeof getBoundBridgePort === 'function' ? getBoundBridgePort() : 3120;
      if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
        sendJson({ ok: false, error: '该通用桥接管理接口仅控制台管理员可用' }, 403);
        return true;
      }
      if (req.method === 'GET' && url.pathname === '/api/generic/admin/config') {
        const gCfg = normalizeGenericChannelConfig(cfg.genericChannel);
        sendJson({
          ok: true,
          config: {
            enabled: gCfg.enabled,
            hasToken: Boolean(gCfg.token),
            tokenPreview: gCfg.token ? `${gCfg.token.slice(0, 6)}…${gCfg.token.slice(-4)}` : '',
            wsPath: gCfg.wsPath,
            allowChannels: gCfg.allowChannels,
            allowAllChannels: gCfg.allowAllChannels,
            maxRequestsPerMinute: gCfg.maxRequestsPerMinute,
            injectSharedMemoryPublic: gCfg.injectSharedMemoryPublic,
            replyTimeoutMs: gCfg.replyTimeoutMs,
          },
          onlineClients: genericAdapter.getClientCount(),
          httpEndpoint: `http://127.0.0.1:${boundBridgePort}/api/generic/v1/message`,
          wsEndpoint: `ws://127.0.0.1:${boundBridgePort}${gCfg.wsPath}`,
        });
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/generic/admin/config') {
        const body = await readBody();
        const prev = normalizeGenericChannelConfig(cfg.genericChannel);
        let nextToken = prev.token;
        let generatedToken = '';
        if (body?.regenerateToken === true) {
          nextToken = `hk_ext_${crypto.randomBytes(20).toString('hex')}`;
          generatedToken = nextToken;
        } else if (typeof body?.token === 'string' && body.token.trim()) {
          const cand = body.token.trim();
          if (cand.length < 16 || cand.length > 128 || !/^[A-Za-z0-9_.-]+$/.test(cand)) {
            sendJson({ ok: false, error: '通用桥接令牌需为 16~128 位字母、数字、下划线、点或短横线' }, 400);
            return true;
          }
          nextToken = cand;
        } else if (body?.enabled === true && !nextToken) {
          nextToken = `hk_ext_${crypto.randomBytes(20).toString('hex')}`;
          generatedToken = nextToken;
        }
        const nextCfg = normalizeGenericChannelConfig({
          ...prev,
          ...(body && typeof body === 'object' ? body : {}),
          token: nextToken,
        });
        const configFile = path.join(ROOT, 'config.json');
        const file = readConfigObject(configFile);
        file.genericChannel = nextCfg;
        atomicWriteJson(configFile, file);
        cfg.genericChannel = nextCfg;
        if (!nextCfg.enabled) genericAdapter.closeAllClients();
        log(`控制台：已更新通用标准桥接接口配置 (enabled=${nextCfg.enabled}, wsPath=${nextCfg.wsPath})`);
        sendJson({
          ok: true,
          generatedToken,
          config: {
            enabled: nextCfg.enabled,
            hasToken: Boolean(nextCfg.token),
            tokenPreview: nextCfg.token ? `${nextCfg.token.slice(0, 6)}…${nextCfg.token.slice(-4)}` : '',
            wsPath: nextCfg.wsPath,
            allowChannels: nextCfg.allowChannels,
            allowAllChannels: nextCfg.allowAllChannels,
            maxRequestsPerMinute: nextCfg.maxRequestsPerMinute,
            injectSharedMemoryPublic: nextCfg.injectSharedMemoryPublic,
            replyTimeoutMs: nextCfg.replyTimeoutMs,
          },
          onlineClients: genericAdapter.getClientCount(),
          httpEndpoint: `http://127.0.0.1:${boundBridgePort}/api/generic/v1/message`,
          wsEndpoint: `ws://127.0.0.1:${boundBridgePort}${nextCfg.wsPath}`,
        });
        return true;
      }
      sendJson({ ok: false, error: '未知的通用桥接管理接口' }, 404);
      return true;
    }

    return false;
  };
}
