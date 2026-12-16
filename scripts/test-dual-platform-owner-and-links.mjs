import { fileURLToPath as __shimFileUrl } from 'node:url';
import { dirname as __shimDir, resolve as __shimResolve } from 'node:path';
import { installSplitSourceTestShim as __installSplitShim } from './helpers/split-source-test-shim.mjs';
__installSplitShim(__shimResolve(__shimDir(__shimFileUrl(import.meta.url)), '..'));
/**
 * QQ + 微信双平台主人身份收敛、跨平台同人记忆/好感/图谱互通与主动关怀首选平台回归测试
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  cleanQqAccountRef,
  cleanWechatAccountRef,
  normalizeIdentityLinks,
  createIdentityResolver,
} from '../src/identity-links.js';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import { createSharedMemoryStore } from '../src/shared-memory.js';
import { createSharedMemoryAndGenericRoutes } from '../src/routes/shared-memory.js';
import { createMemoryV2Routes } from '../src/routes/memory-v2.js';
import { createConfigAndTokenGuard } from '../src/bridge/config-and-token-guard.js';
import { createOwnerProactiveScheduler } from '../src/bridge/owner-proactive-scheduler.js';
import { createWakePromptAndScheduler } from '../src/bridge/wake-prompt-and-scheduler.js';
import { normalizeOwnerProactiveSchedule, buildOwnerProactivePrompt } from '../src/owner-proactive.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

async function callJsonRoute(handler, { method = 'GET', urlPath = '/', headers = {}, body = null } = {}) {
  const url = new URL(`http://127.0.0.1:3120${urlPath}`);
  const req = { method, headers };
  let captured = null;
  let statusCode = 200;
  const handled = await handler(req, {}, url, {
    readBody: async () => (body && typeof body === 'object' ? body : {}),
    sendJson: (payload, status = 200) => {
      captured = payload;
      statusCode = status;
    },
  });
  return { handled, statusCode, body: captured };
}

async function run() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-dual-owner-'));
  try {
    // 1. win-uia.ps1 DirectUI $submitWxInput 文字与附件统一聚焦回读 + 回车兜底静态回归校验
    const winUiaSrc = fs.readFileSync(path.join(ROOT, 'sidecars', 'wechat-bridge', 'win-uia.ps1'), 'utf8');
    assert.match(winUiaSrc, /\$readEditValueFocused\s*=\s*\{/, 'win-uia.ps1 应定义聚焦回读辅助块 $readEditValueFocused');
    assert.match(
      winUiaSrc,
      /\$submitWxInput\s*=\s*\{[\s\S]*?& \$readEditValueFocused[\s\S]*?Invoke-WxSendKeys -keys '\{ENTER\}'[\s\S]*?Invoke-WxNativeEnter/,
      '$submitWxInput 必须在 InvokeOrSelect 后聚焦回读输入框，若仍有残留则统一回退 {ENTER} 与原生 VK_RETURN',
    );
    assert.match(winUiaSrc, /& \$submitWxInput \$false/, '文字发送分支必须走加固后的 $submitWxInput');

    // 2. 双平台主人身份收敛（含备注/wxid 反查虚拟会话 ID、白名单自动放行、shared-memory.js:181 微信私聊写 owner 私密层）
    const cfg = {
      ownerQQ: '359179515',
      allow: { owner: '359179515', users: [], groups: ['998877'] },
      wechat: {
        enabled: true,
        ownerWechatId: '闲潭微信备注',
        allow: { users: [], groups: ['700001'] },
      },
      socialV2: {
        enabled: true,
        proactive: {
          ownerPrivateEnabled: true,
          ownerSchedule: normalizeOwnerProactiveSchedule({ preferredPlatform: 'last_active' }),
        },
        identityLinks: [
          { id: 'friend_azhe', label: '阿哲', qq: '22334455', wechat: '阿哲微信', enabled: true },
          // 恶意越权尝试：把路人 QQ 绑到主人微信或把路人微信绑到主人 QQ，必须被拦截忽略
          { id: 'evil_1', label: '冒充1', qq: '99999999', wechat: '800000001', enabled: true },
          { id: 'evil_2', label: '冒充2', qq: '359179515', wechat: '800000888', enabled: true },
        ],
      },
    };
    const fakeWechatFriends = [
      { platform: 'wechat', wxid: 'wxid_owner_real', remark: '闲潭微信备注', nickname: '闲潭', user_id: '800000001' },
      { platform: 'wechat', wxid: 'wxid_azhe_real', remark: '阿哲微信', nickname: '阿哲Wx', user_id: '800000099' },
    ];

    const identity = createIdentityResolver({
      getCfg: () => cfg,
      getWechatFriends: () => fakeWechatFriends,
    });

    assert.equal(cleanQqAccountRef('qq:private:359179515'), '359179515');
    assert.equal(cleanWechatAccountRef('wechat:private:800000001'), '800000001');
    assert.equal(identity.resolveOwnerWechatUid(), '800000001', '应通过微信备注自动解析出主人微信会话 ID');
    assert.equal(identity.isOwnerUser('359179515', 'qq'), true);
    assert.equal(identity.isOwnerUser('800000001', 'wechat'), true);
    assert.equal(identity.isOwnerUser('wxid_owner_real', 'wechat'), true);
    assert.equal(identity.isOwnerUser('800000001', 'qq'), false, '微信虚拟 ID 在 QQ 通道绝不可误判为主人');
    assert.equal(identity.isOwnerUser('359179515', 'wechat'), false, 'QQ 号在微信通道绝不可误判为主人');
    assert.equal(identity.isOwnerUser('800000099', 'wechat'), false);

    assert.equal(identity.isOwnerChatSessionKey('private:359179515'), true);
    assert.equal(identity.isOwnerChatSessionKey('qq:private:359179515'), true);
    assert.equal(identity.isOwnerChatSessionKey('wechat:private:800000001'), true);
    assert.equal(identity.isOwnerChatSessionKey('desktop:pet'), false);
    assert.equal(identity.isOwnerPrivateSessionKey('wechat:private:800000001'), true);
    assert.equal(identity.isOwnerPrivateSessionKey('desktop:pet'), true);

    const resolvedLinks = identity.getResolvedIdentityLinks();
    assert.equal(resolvedLinks.length, 2, '越权绑定应被自动剔除，仅保留主人自动绑定与合法好友绑定');
    assert.deepEqual(
      resolvedLinks.map((x) => ({ qq: x.qq, wechat: x.wechat, isOwner: x.isOwner })),
      [
        { qq: '359179515', wechat: '800000001', isOwner: true },
        { qq: '22334455', wechat: '800000099', isOwner: false },
      ],
    );
    assert.equal(identity.resolveLinkedPeer('22334455', 'qq')?.peerKey, 'wechat:private:800000099');
    assert.equal(identity.resolveLinkedPeer('800000099', 'wechat')?.peerKey, 'qq:private:22334455');

    // 验证 allowed() 自动放行主人微信私聊（无需重复手填 wechat.allow.users）
    const guard = createConfigAndTokenGuard({
      ROOT: tmpDir,
      STATE_DIR: tmpDir,
      CONFIG_PATH: path.join(tmpDir, 'config.json'),
      TOKEN_FILE: path.join(tmpDir, 'token.txt'),
      getCfg: () => cfg,
      setCfg: () => {},
      getConsoleToken: () => 'console_tok',
      setConsoleToken: () => {},
      resolveOwnerWechatUid: identity.resolveOwnerWechatUid,
    });
    assert.equal(guard.allowed('private', '800000001', cfg, 'wechat'), true, '主人微信私聊应自动获白名单放行');
    assert.equal(guard.allowed('private', '800000555', cfg, 'wechat'), false, '未在白名单的陌生微信私聊仍默认拦截');

    // 验证 shared-memory.js:181 修复：微信主人私聊调用写入应落入 owner 私密层且 source=wechat-owner
    const sharedMemory = createSharedMemoryStore({ filePath: path.join(tmpDir, 'shared-memory.json') });
    const smSocialV2 = {
      conversations: new Map([
        ['wechat:private:800000001', { agentToken: 'tok_wx_owner' }],
        ['wechat:private:800000099', { agentToken: 'tok_wx_friend' }],
      ]),
    };
    const smHandler = createSharedMemoryAndGenericRoutes({
      getCfg: () => cfg,
      ROOT: tmpDir,
      readConfigObject: () => ({}),
      atomicWriteJson: () => {},
      sharedMemory,
      canonicalV2Key: (k) => String(k || ''),
      socialV2: smSocialV2,
      tokenEq: (a, b) => a === b,
      v2SessionAllowed: () => true,
      isOwnerQqSessionKey: identity.isOwnerQqSessionKey,
      isOwnerPrivateSessionKey: identity.isOwnerPrivateSessionKey,
      appendActivity: () => {},
      log: () => {},
    });

    const wxOwnerAdd = await callJsonRoute(smHandler, {
      method: 'POST',
      urlPath: '/api/socialV2/shared-memory-add',
      headers: { 'x-agent-token': 'tok_wx_owner' },
      body: { key: 'wechat:private:800000001', category: 'preference', visibility: 'owner', content: '主人在微信私聊交代今晚十一点提醒早睡' },
    });
    assert.equal(wxOwnerAdd.handled, true);
    assert.equal(wxOwnerAdd.statusCode, 200);
    assert.equal(wxOwnerAdd.body?.entry?.visibility, 'owner', '主人微信私聊写入 sharedMemory 必须进入 owner 私密层');
    assert.equal(wxOwnerAdd.body?.entry?.source, 'wechat-owner');

    const wxFriendAdd = await callJsonRoute(smHandler, {
      method: 'POST',
      urlPath: '/api/socialV2/shared-memory-add',
      headers: { 'x-agent-token': 'tok_wx_friend' },
      body: { key: 'wechat:private:800000099', category: 'note', visibility: 'owner', content: '普通好友尝试写 owner 层应降级为 public' },
    });
    assert.equal(wxFriendAdd.body?.entry?.visibility, 'public', '非主人微信私聊绝不可写入 owner 私密层');

    // 验证 MCP 门禁自包含主人微信识别
    const mcpSrc = fs.readFileSync(path.join(ROOT, 'src', 'mcp-onebot-safe.js'), 'utf8');
    assert.match(mcpSrc, /function isOwnerChatSelfKeyForMcp\(/, 'mcp-onebot-safe.js 应内聚支持双端主人 selfKey 识别');

    // 3. memory-v2.sqlite 跨平台同人合并（好感度双向同步 + 首条继承防哈气 + 档案互补 + 私聊互通 + 群聊严格隔离私聊隐私 + 喵星图谱合并）
    const memDir = path.join(tmpDir, 'mem-v2');
    const sqliteMemory = createSqliteMemoryEngine({
      stateDir: memDir,
      getOwnerQq: () => cfg.ownerQQ,
      getOwnerWechatId: () => identity.resolveOwnerWechatUid(),
      getIdentityLinks: () => identity.getResolvedIdentityLinks(),
    });

    // 3a. 主人在 QQ 已有 88 好感度（思慕），首次在微信开口时必须立即继承 88+ 好感（消除“微信各种哈我~”）
    sqliteMemory.setMemberAffection({
      groupId: 'private',
      userId: '359179515',
      nickname: '闲潭',
      affinity: 88,
      trust: 82,
      intimacy: 85,
      reason: 'QQ 长期陪伴沉淀',
    });
    sqliteMemory.recordEvent({
      scope: 'wechat:private:800000001',
      groupId: 'wechat:private',
      userId: '800000001',
      nickname: '闲潭微信',
      text: '猫猫今天在微信认得我吗？',
      isSelf: false,
      isDirectToBot: true,
    });
    const ownerWxDetail = sqliteMemory.getMemberDetail({ groupId: 'wechat:private', userId: '800000001' });
    assert.ok((ownerWxDetail.profile?.affinity ?? 0) >= 88, `微信首聊应直接继承 QQ 主人高好感，实际=${ownerWxDetail.profile?.affinity}`);
    assert.equal(ownerWxDetail.profile?.isOwnerMerged, true);
    assert.equal(ownerWxDetail.linkedIdentity?.isOwner, true);

    // 在微信端加好感，QQ 端档案必须实时双向同步
    sqliteMemory.applyAffectionDelta({
      groupId: 'wechat:private',
      userId: '800000001',
      nickname: '闲潭微信',
      delta: 4,
      reason: '微信投喂冻干',
      source: 'manual',
    });
    const ownerQqDetail = sqliteMemory.getMemberDetail({ groupId: 'private', userId: '359179515' });
    const ownerWxDetail2 = sqliteMemory.getMemberDetail({ groupId: 'wechat:private', userId: '800000001' });
    assert.equal(ownerQqDetail.profile?.affinity, ownerWxDetail2.profile?.affinity, '主人微信加好感后 QQ 端必须同步一致');

    const affOverview = sqliteMemory.getAffectionOverview({});
    const ownerCards = (affOverview.profiles || []).filter(
      (p) => p.userId === '359179515' || p.userId === '800000001',
    );
    assert.equal(ownerCards.length, 1, '全局好感度总览中双端主人应合并为单张卡片');

    // 3b. 绑定好友「阿哲」(QQ 22334455 <-> 微信 800000099) 私聊互通 + 群聊严格隔离私聊秘密
    sqliteMemory.upsertProfile({
      groupId: 'private',
      userId: '22334455',
      nickname: '阿哲QQ',
      summary: '资深 Rust 与图形学爱好者',
      tags: ['Rust', 'Vulkan'],
      dmNickname: '哲哥',
      dmSummary: '私聊里常聊跳槽准备进度',
      affinity: 66,
    });
    sqliteMemory.addFact({
      scope: 'private:22334455',
      ownerUid: '22334455',
      visibility: 'dm',
      category: '约定',
      factKey: 'secret.plan',
      content: '阿哲在QQ私聊透露下个月准备悄悄面试新工作室，千万别在群里提',
      importance: 5,
    });
    sqliteMemory.addFact({
      scope: 'group:998877',
      ownerUid: '22334455',
      visibility: 'public',
      category: '爱好',
      factKey: 'hobby.gpu',
      content: '阿哲正在用 Rust 写一套跨平台光线追踪渲染器',
      importance: 5,
    });

    // 阿哲切到微信私聊：应能同时召回 QQ 私聊秘密 + QQ 公开爱好 + 互补 QQ 画像与 66 好感度
    const azheWxDmPrompt = sqliteMemory.buildPromptInjection({
      scope: 'wechat:private:800000099',
      speakerId: '800000099',
      query: '我那个渲染器和下个月面试的事你还记得吗',
    });
    assert.ok(azheWxDmPrompt.includes('面试新工作室'), '绑定好友在微信私聊应能跨端召回其在 QQ 私聊说过的事');
    assert.ok(azheWxDmPrompt.includes('光线追踪渲染器'), '绑定好友在微信私聊应能跨端召回其公开事实');
    assert.ok(azheWxDmPrompt.includes('Rust') && azheWxDmPrompt.includes('私聊里常聊跳槽准备进度'), '绑定好友微信私聊应自动互补 QQ 画像与好感');

    // 阿哲在微信群发言：应认出是同一个阿哲（召回 QQ 公开爱好 + 公开画像），但绝不可泄露 QQ 私聊秘密与 dmSummary！
    const azheWxGroupPrompt = sqliteMemory.buildPromptInjection({
      scope: 'wechat:group:700001',
      speakerId: '800000099',
      query: '大家晚上好，继续写我的光线追踪渲染器，顺便聊聊面试',
    });
    assert.ok(azheWxGroupPrompt.includes('光线追踪渲染器'), '绑定好友在微信群发言应能跨平台识别其 QQ 公开爱好');
    assert.ok(!azheWxGroupPrompt.includes('面试新工作室'), '群聊隐私红线：QQ 私聊事实绝不可泄露到微信群！');
    assert.ok(!azheWxGroupPrompt.includes('跳槽准备进度'), '群聊隐私红线：dm_summary 绝不可泄露到微信群！');

    // 喵星图谱合并校验
    sqliteMemory.upsertProfile({
      groupId: '998877',
      userId: '22334455',
      nickname: '阿哲QQ',
      summary: 'QQ群图形学大佬',
      affinity: 66,
    });
    sqliteMemory.upsertProfile({
      groupId: 'wechat:700001',
      userId: '800000099',
      nickname: '阿哲微信',
      summary: '微信群常驻技术大佬',
      affinity: 66,
    });
    const globalGraph = sqliteMemory.getStarMapGraph({});
    assert.ok(
      globalGraph.edges.some((e) => e.kind === 'relation' && String(e.label || '').includes('双端同人')),
      '全局喵星图谱应为双端同人节点建立星座关联连线',
    );
    const azheWxPrivGraph = sqliteMemory.getStarMapGraph({ scope: 'wechat:private:800000099' });
    assert.ok(
      azheWxPrivGraph.nodes.some((n) => n.type === 'fact' && String(n.content || '').includes('面试新工作室')),
      '单好友微信私聊喵星图谱应合并展示其在 QQ 私聊的记忆毛球',
    );

    // 3c. /api/memory-v2/identity-links 路由增删与越权拦截测试
    const cfgFile = path.join(tmpDir, 'config.json');
    fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
    const memRoutes = createMemoryV2Routes({
      getCfg: () => cfg,
      ROOT: tmpDir,
      readConfigObject: (p) => JSON.parse(fs.readFileSync(p, 'utf8')),
      atomicWriteJson: (p, obj) => fs.writeFileSync(p, JSON.stringify(obj, null, 2)),
      sqliteMemory,
      resolveOwnerWechatUid: identity.resolveOwnerWechatUid,
      getResolvedIdentityLinks: identity.getResolvedIdentityLinks,
      getMemContactsCached: async () => ({ friends: [], friendMap: new Map(), groupMap: new Map(), dismissedFriendUids: new Set() }),
      sanitizeDisplayName: (s) => String(s || '').trim(),
    });
    const rejectOwnerAttempt = await callJsonRoute(memRoutes, {
      method: 'POST',
      urlPath: '/api/memory-v2/identity-links',
      body: { action: 'upsert', item: { qq: '359179515', wechat: '800000777', label: '试图绑主人QQ' } },
    });
    assert.equal(rejectOwnerAttempt.statusCode, 400, '路由层必须拒绝在普通绑定中占用主人账号');

    const addFriendLink = await callJsonRoute(memRoutes, {
      method: 'POST',
      urlPath: '/api/memory-v2/identity-links',
      body: { action: 'upsert', item: { qq: '66778899', wechat: '800000123', label: '小团' } },
    });
    assert.equal(addFriendLink.statusCode, 200);
    assert.ok(addFriendLink.body?.links?.some((x) => x.qq === '66778899' && x.wechat === '800000123'));
    assert.equal(normalizeIdentityLinks(cfg.socialV2.identityLinks).length, 2);

    // 4. buildWakePromptV2 绑定好友双端私聊近期对话实时续接 & 群聊严禁注入测试
    const socialV2 = { paused: false, conversations: new Map() };
    const getSocialV2State = (key) => {
      if (!socialV2.conversations.has(key)) {
        socialV2.conversations.set(key, {
          key,
          agentToken: `tok_${key}`,
          recentMessages: [],
          unread: [],
          pendingEvents: [],
          pendingPokes: [],
          wakeMode: 'recommended',
          wakeSeq: 1,
          lastReadSeq: 0,
          msgSeqCounter: 0,
        });
      }
      return socialV2.conversations.get(key);
    };
    const azheQqSt = getSocialV2State('qq:private:22334455');
    azheQqSt.recentMessages.push(
      { seq: 1, time: Date.now() - 30_000, sender: '阿哲QQ', userId: '22334455', plain: '我刚在编译 Rust 插件遇到了生命周期报错', text: '我刚在编译 Rust 插件遇到了生命周期报错', isSelf: false },
      { seq: 2, time: Date.now() - 25_000, sender: '哈基米', plain: '把报错贴出来给我看看喵~', text: '把报错贴出来给我看看喵~', isSelf: true },
    );
    const azheWxSt = getSocialV2State('wechat:private:800000099');
    azheWxSt.recentMessages.push(
      { seq: 1, time: Date.now() - 2_000, sender: '阿哲微信', userId: '800000099', plain: '你看我刚才在QQ说的那个生命周期报错怎么改', text: '你看我刚才在QQ说的那个生命周期报错怎么改', isSelf: false },
    );
    azheWxSt.msgSeqCounter = 1;

    // owner-proactive-scheduler 首选平台（last_active / qq / wechat）、离线自动回退与双端共享休眠/闹钟测试
    assert.equal(normalizeOwnerProactiveSchedule({ preferredPlatform: 'wechat' }).preferredPlatform, 'wechat');
    assert.equal(normalizeOwnerProactiveSchedule({ preferredPlatform: 'invalid' }).preferredPlatform, 'last_active');
    assert.ok(buildOwnerProactivePrompt({ sessionKey: 'wechat:private:800000001' }).includes('微信'));

    let qqOnline = true;
    let wxOnline = true;
    const wokenKeys = [];
    const ownerProactiveScheduler = createOwnerProactiveScheduler({
      rootDir: tmpDir,
      cfg,
      socialV2,
      convKey: (t, id, ch = 'qq') => `${ch}:${t}:${id}`,
      boundedTimerDelay: (v, def, min) => Math.max(min, Number(v) || def),
      readConfigObject: () => ({}),
      atomicWriteJson: () => {},
      getCurrentMode: () => 'reserved2',
      getDshReady: () => true,
      isOnebotOnline: () => qqOnline,
      isWechatOnline: () => wxOnline,
      isOwnerQqSessionKey: identity.isOwnerQqSessionKey,
      isOwnerChatSessionKey: identity.isOwnerChatSessionKey,
      resolveOwnerWechatUid: identity.resolveOwnerWechatUid,
      proactiveTargetEnabled: () => true,
      getSocialV2State,
      saveSocialV2State: () => {},
      ensureWakeableV2: () => {},
      isConversationBusyV2: () => false,
      sendWakePromptV2: async (targetKey, reason) => { wokenKeys.push({ targetKey, reason }); },
    });

    const wakeModule = createWakePromptAndScheduler({
      TURN_BUSY_LEASE_MS: 60_000,
      MAX_SEEN_MESSAGE_IDS: 500,
      cfg,
      socialV2,
      sqliteMemory,
      runtimeDb: null,
      sharedMemory,
      refImageStore: {
        getStudioConfig: () => ({ provider: 'agy-native', proactiveStrategy: 'manual', autoSelfRefInImages: false }),
        matchByText: () => [],
        getSelfEntry: () => null,
      },
      companionState: {
        buildPromptLine: () => '',
        recordUserActivity: () => {},
      },
      agyDailySchedule: {
        getActiveStudioLinkText: () => '',
        buildPromptInjection: () => '',
      },
      groupStyleManager: {
        buildPromptInjection: () => '',
        observeMessage: () => {},
      },
      ncmTogether: null,
      semanticAux: null,
      extensionManager: null,
      ownerProactiveScheduler,
      seenMessageIds: new Set(),
      selfRefShownSessions: new Set(),
      activeTurnReadOnlyLeases: new Map(),
      hostLookupUsedKeys: new Set(),
      pendingFactCheckByKey: new Map(),
      pendingNcmEventByKey: new Map(),
      pendingWakeKeys: new Map(),
      wakeConfigUpdatedKeys: new Set(),
      markReadCalledKeys: new Set(),
      wakeConfigMissCount: new Map(),
      messageMediaStore: null,
      promptQueues: new Map(),
      v2TurnStartAt: new Map(),
      collectors: new Map(),
      turnLeaseNoted: new Set(),
      getState: () => ({}),
      getCurrentMode: () => 'reserved2',
      getSelfUserId: () => '10001',
      getStickerEntries: () => [],
      canonicalV2Key: (k) => String(k || ''),
      allowed: guard.allowed,
      isOwnerQqSessionKey: identity.isOwnerQqSessionKey,
      isOwnerChatSessionKey: identity.isOwnerChatSessionKey,
      isOwnerPrivateSessionKey: identity.isOwnerPrivateSessionKey,
      isOwnerUser: identity.isOwnerUser,
      resolveLinkedPeer: identity.resolveLinkedPeer,
      getOwnerInteropContext: identity.getOwnerInteropContext,
      getSocialV2State,
      saveSocialV2State: () => {},
      rememberSeenForwardIds: () => [],
      onOwnerPrivateIncomingV2: ownerProactiveScheduler.onOwnerPrivateIncomingV2,
      appendSocialV2PokeImpl: () => {},
      isGroupMutedNow: () => false,
      hasAtAllWithoutExplicitSelf: () => false,
      resolveSessionWakeOverrideV2: () => null,
      getSelfNickCandidates: () => ['哈基米'],
      isDirectedAtAi: () => true,
      confirmedSlangListV2: () => [],
      isCliProcessIdentityBound: () => false,
      resolveSessionRole: () => '哈基米',
      roleForWake: () => ({ full: true, text: '可爱的猫娘伙伴' }),
      selfIdentityTextV2: () => '',
      extractContextQueryV2: (st) => st.recentMessages.at(-1)?.plain || '',
      formatMemoryV2: () => '',
      resolveSessionPromptHintsV2: () => ({ participationHintEnabled: true, proactiveHintEnabled: true }),
      formatParticipationV2: () => '',
      getVisibleStickerEntries: () => [],
      v2ToolEnabled: () => true,
      replyTimingV2: () => ({ remainingQuietMs: 0, quietMs: 0 }),
      formatInitialPromptV2: () => '【近期对话】',
      buildTimeSenseLine: () => '',
      ensureOwnerProactiveState: ownerProactiveScheduler.ensureOwnerProactiveState,
      wakeReasonSeq: () => 1,
      findV2MessageBySeq: () => null,
      rollbackFactCheckAutoCooldown: () => {},
      clearPendingFactCheckCooldown: () => {},
      isSessionAllowedInCurrentMode: () => true,
      armPendingWakeLease: () => {},
      log: () => {},
    });

    const builtFriendWxDmPrompt = wakeModule.buildWakePromptV2('wechat:private:800000099', 'direct');
    assert.ok(
      builtFriendWxDmPrompt.includes('同一好友在QQ私聊的近期对话') && builtFriendWxDmPrompt.includes('编译 Rust 插件遇到了生命周期报错'),
      '绑定好友切到微信私聊时，应自动透传其刚才在 QQ 私聊的近期对话摘要',
    );

    // 微信群中主人说话应标记 isOwner=true 且群聊绝不注入跨平台私聊摘要
    wakeModule.appendSocialV2Message(
      'wechat:group:700001',
      '闲潭微信',
      '@哈基米 报个到',
      '@哈基米 报个到',
      false,
      identity.isOwnerUser('800000001', 'wechat'),
      'wx_msg_owner_1',
      [],
      '800000001',
    );
    const wxGroupSt = getSocialV2State('wechat:group:700001');
    assert.equal(wxGroupSt.recentMessages.at(-1)?.isOwner, true, '主人在微信群发言必须标记 isOwner=true');
    assert.match(String(wxGroupSt.recentMessages.at(-1)?.ownerLabel || ''), /管理员（微信 800000001）/);
    const builtWxGroupPrompt = wakeModule.buildWakePromptV2('wechat:group:700001', 'at');
    assert.ok(!builtWxGroupPrompt.includes('同一好友在'), '群聊唤醒绝不可注入任何跨平台私聊近期摘要');

    // 5a. last_active：微信最近刚聊过 -> 自动投递到微信私聊
    const qqOwnerSt = getSocialV2State('qq:private:359179515');
    const wxOwnerSt = getSocialV2State('wechat:private:800000001');
    qqOwnerSt.lastIncomingAt = Date.now() - 120_000;
    wxOwnerSt.lastIncomingAt = Date.now() - 5_000;
    ownerProactiveScheduler.onOwnerPrivateIncomingV2('wechat:private:800000001', wxOwnerSt, '刚在微信聊了一句');
    assert.equal(ownerProactiveScheduler.getOwnerProactiveStatusV2().activeTargetKey, 'wechat:private:800000001');

    // 5b. 当微信端离线而 QQ 在线时，自动回退到 QQ 私聊
    wxOnline = false;
    qqOnline = true;
    assert.equal(ownerProactiveScheduler.getOwnerProactiveStatusV2().activeTargetKey, 'qq:private:359179515', '微信离线时应自动回退到在线的 QQ 私聊');

    // 5c. 显式设置 preferredPlatform='wechat' 且微信恢复在线 -> 锁定投递微信，且双端共享同一休眠/闹钟状态
    wxOnline = true;
    cfg.socialV2.proactive.ownerSchedule = normalizeOwnerProactiveSchedule({ preferredPlatform: 'wechat' });
    assert.equal(ownerProactiveScheduler.getOwnerProactiveStatusV2().activeTargetKey, 'wechat:private:800000001');

    ownerProactiveScheduler.createOwnerEventAlarmV2('qq:private:359179515', {
      title: '喝水提醒',
      delayMin: 15,
      tier: 'mid',
    });
    const snapAfterQqAlarm = ownerProactiveScheduler.getOwnerProactiveStatusV2();
    assert.equal(snapAfterQqAlarm.eventAlarms.length, 1, '在 QQ 私聊设定的闹钟应写入双端统一状态');
    assert.equal(
      qqOwnerSt.ownerProactive,
      wxOwnerSt.ownerProactive,
      'QQ 主人私聊与微信主人私聊必须共享同一个 canonical ownerProactive 状态引用',
    );
    ownerProactiveScheduler.runOwnerProactiveCheckNowV2('', { force: true });
    assert.equal(wokenKeys.at(-1)?.targetKey, 'wechat:private:800000001', '手动/定时主动关怀应精准唤醒首选的微信主人私聊会话');

    ownerProactiveScheduler.clearOwnerAlarmTimers(qqOwnerSt);
    ownerProactiveScheduler.clearOwnerProactiveTimerOnly(qqOwnerSt);

    // 6. 猫猫拍一拍（qq_send_poke + <cat-reply poke="..."/> / <cat-poke/> + group-members qq:group: 前缀）全链路回归测试
    const { executeOneBotPoke, resolveGroupPokeTargetUid } = await import('../src/onebot-client.js');
    const { createSocialV2CoreRoutes } = await import('../src/routes/social-v2-core.js');
    const { createSocialV2MediaRoutes } = await import('../src/routes/social-v2-media.js');
    const {
      parseV2FastEnvelope,
      sniffWakePromptIntents,
      resolveTurnReadOnlyPolicy,
      evaluateScopedMcpAccess,
    } = await import('../src/v2-hybrid-speedup.js');

    // 6a. 口语意图识别与群聊 auto 模式放行 send-poke
    for (const phrase of ['猫猫拍我一下', '拍拍我', '戳一下阿杰', '摸头', '拍他', '回拍回去']) {
      const sn = sniffWakePromptIntents({ unreadMessages: [{ text: phrase }], wakeReason: 'atMention' });
      assert.equal(sn.needsPoke, true, `POKE_INTENT_RE 应识别口语拍一拍意图: ${phrase}`);
    }
    const casualGroupPolicy = resolveTurnReadOnlyPolicy({
      isGroup: true,
      isOwnerSession: false,
      fastPathEnabled: true,
      scopedReadOnlyMcp: 'auto',
      intentSniff: sniffWakePromptIntents({ unreadMessages: [{ text: '今天吃什么好呢' }], wakeReason: 'mention' }),
    });
    assert.equal(
      evaluateScopedMcpAccess({
        boundKey: 'qq:group:998877',
        requestedKey: 'qq:group:998877',
        toolName: '/api/socialV2/send-poke',
        turnPolicy: casualGroupPolicy,
      }).allowed,
      true,
      '群聊 auto 模式应放行 qq_send_poke（由群成员校验与 60 秒群冷却兜底），不再误报 scoped_mcp_intent_locked',
    );

    // 6b. OneBot 多协议回退（group_poke -> send_poke -> CQ poke 段；私聊 send_poke -> friend_poke -> CQ poke 段）
    const groupLagrangeCalls = [];
    const lagrangeRes = await executeOneBotPoke({
      raw: async (action, params) => {
        groupLagrangeCalls.push({ action, params });
        if (action === 'group_poke') throw new Error('unknown action group_poke');
        return { ok: true };
      },
    }, { kind: 'group', groupId: '998877', userId: '22334455' });
    assert.equal(lagrangeRes.actionUsed, 'send_poke');
    assert.deepEqual(groupLagrangeCalls[1], { action: 'send_poke', params: { group_id: 998877, user_id: 22334455 } });

    const privLLOneBotCalls = [];
    const llRes = await executeOneBotPoke({
      raw: async (action, params) => {
        privLLOneBotCalls.push({ action, params });
        if (action === 'send_poke') throw new Error('send_poke unsupported');
        return { ok: true };
      },
    }, { kind: 'private', userId: '359179515' });
    assert.equal(llRes.actionUsed, 'friend_poke');
    assert.deepEqual(privLLOneBotCalls[1], { action: 'friend_poke', params: { user_id: 359179515 } });

    const cqFallbackCalls = [];
    const cqRes = await executeOneBotPoke({
      raw: async (action, params) => {
        cqFallbackCalls.push({ action, params });
        if (action !== 'send_group_msg') throw new Error('poke action unsupported');
        return { message_id: 101 };
      },
    }, { kind: 'group', groupId: '998877', userId: '22334455' });
    assert.equal(cqRes.actionUsed, 'cq_poke_segment');
    assert.deepEqual(cqFallbackCalls[2].params.message, [{ type: 'poke', data: { qq: '22334455' } }]);

    // 6c. resolveGroupPokeTargetUid + /api/socialV2/send-poke（支持 @昵称 解析、刚被拍省略自动回拍、throughSeq 一步标已读、微信通道友好 400）
    const pokeConvSt = {
      key: 'qq:group:998877',
      agentToken: 'tok_grp_poke',
      sendTimes: [],
      wakeConfig: { mode: 'diving', infinite: true, triggers: { atMention: true, poke: true } },
      unread: [
        { seq: 11, sender: '阿杰', userId: '22334455', text: '[拍一拍] 阿杰 拍了拍 我', kind: 'poke', poke: { targetIsSelf: true }, isSelf: false },
        { seq: 12, sender: '小雨', userId: '33445566', text: '猫猫也拍拍我呀', isSelf: false },
      ],
      recentMessages: [
        { seq: 11, sender: '阿杰', userId: '22334455', text: '[拍一拍] 阿杰 拍了拍 我', kind: 'poke', poke: { targetIsSelf: true }, isSelf: false },
        { seq: 12, sender: '小雨', userId: '33445566', text: '猫猫也拍拍我呀', isSelf: false },
      ],
    };
    const autoBackResolved = await resolveGroupPokeTargetUid(pokeConvSt, '');
    assert.equal(autoBackResolved.userId, '22334455', '刚被群友拍一拍时省略 targetUserId 应自动锁定刚拍猫猫的人回拍');
    const atNickResolved = await resolveGroupPokeTargetUid(pokeConvSt, '@小雨');
    assert.equal(atNickResolved.userId, '33445566', '传入 @群昵称 应自动解析出正整数 QQ 号');

    const sentPokes = [];
    const succeededSids = new Set();
    const markReadKeys = new Set();
    const pokeRouteCtx = {
      ROOT: tmpDir,
      cfg,
      currentMode: 'reserved2',
      state: { sessions: { 'qq:group:998877': 'sid_poke_1' } },
      socialV2: {
        paused: false,
        conversations: new Map([
          ['qq:group:998877', pokeConvSt],
          ['wechat:group:700001', { key: 'wechat:group:700001', agentToken: 'tok_wx_grp', sendTimes: [], wakeConfig: { triggers: { atMention: true } }, unread: [], recentMessages: [] }],
        ]),
      },
      sendToolSucceededSessions: succeededSids,
      markReadCalledKeys: markReadKeys,
      canonicalV2Key: (k) => String(k || ''),
      agentTokenOk: (k, tok) => (k === 'qq:group:998877' && tok === 'tok_grp_poke') || (k === 'wechat:group:700001' && tok === 'tok_wx_grp'),
      v2SessionAllowed: () => true,
      v2ToolEnabled: () => true,
      modeAllowed: () => true,
      allowed: () => true,
      shouldBlockSilentReply: () => false,
      captureSendGuard: () => () => {},
      assertGroupMember: async () => '',
      botPermissions: { evaluate: () => ({ allowed: true }) },
      getSocialV2State: (k) => pokeRouteCtx.socialV2.conversations.get(k),
      getBotForKey: () => ({
        raw: async (action, params) => {
          sentPokes.push({ action, params });
          if (action === 'group_poke') throw new Error('Lagrange uses send_poke');
          return {};
        },
        request: async () => ({
          data: [{ user_id: 33445566, nickname: '小雨', card: '小雨同学', role: 'member' }],
        }),
      }),
      bot: {
        request: async () => ({
          data: [{ user_id: 33445566, nickname: '小雨', card: '小雨同学', role: 'member' }],
        }),
      },
      requestedReadThroughSeqV2: (_st, b) => Number(b.throughSeq) || 0,
      acknowledgeMessagesV2: (st, seq) => {
        const before = st.unread.length;
        st.unread = st.unread.filter((m) => m.seq > seq);
        return before - st.unread.length;
      },
      isSleepingConfigV2: () => false,
      preSleepWaitBlockedV2: () => false,
      ensureWakeableV2: () => {},
      cancelReplyCheckV2: () => {},
      scheduleReplyCheckV2: () => {},
      saveSocialV2State: () => {},
      appendActivity: () => {},
      log: () => {},
    };

    const coreHandler = createSocialV2CoreRoutes(pokeRouteCtx);
    const mediaHandler = createSocialV2MediaRoutes(pokeRouteCtx);

    const pokeByNickRes = await callJsonRoute(coreHandler, {
      method: 'POST',
      urlPath: '/api/socialV2/send-poke',
      headers: { 'x-agent-token': 'tok_grp_poke' },
      body: { key: 'qq:group:998877', targetUserId: '@小雨', throughSeq: 12 },
    });
    assert.equal(pokeByNickRes.statusCode, 200);
    assert.equal(pokeByNickRes.body?.ok, true);
    assert.equal(pokeByNickRes.body?.targetUserId, '33445566');
    assert.equal(pokeByNickRes.body?.actionUsed, 'send_poke');
    assert.equal(pokeByNickRes.body?.markedRead, true);
    assert.equal(pokeByNickRes.body?.markedCount, 2);
    assert.equal(pokeByNickRes.body?.turnCompleted, true);
    assert.equal(succeededSids.has('sid_poke_1'), true);
    assert.equal(markReadKeys.has('qq:group:998877'), true);

    const wxPokeRes = await callJsonRoute(coreHandler, {
      method: 'POST',
      urlPath: '/api/socialV2/send-poke',
      headers: { 'x-agent-token': 'tok_wx_grp' },
      body: { key: 'wechat:group:700001', targetUserId: '800000099' },
    });
    assert.equal(wxPokeRes.statusCode, 400);
    assert.match(String(wxPokeRes.body?.error || ''), /(?:微信|微信 3\.9 )通道暂不支持发送拍一拍/);

    // 6d. /api/socialV2/group-members 支持 qq:group:998877 前缀 key
    const grpMembersRes = await callJsonRoute(mediaHandler, {
      method: 'GET',
      urlPath: '/api/socialV2/group-members?key=qq%3Agroup%3A998877&limit=20',
      headers: { 'x-agent-token': 'tok_grp_poke' },
    });
    assert.equal(grpMembersRes.statusCode, 200, 'qq:group: 前缀查询群成员不得再返回 400');
    assert.equal(grpMembersRes.body?.ok, true);
    assert.equal(grpMembersRes.body?.members?.[0]?.userId, '33445566');

    // 6e. <cat-reply poke="..."/>、<cat-silent poke="..."/> 与 <cat-poke .../> 单轮快路径解析
    const fastRepPoke = parseV2FastEnvelope('<cat-reply seq="12" poke="@小雨">干嘛拍本喵喵！</cat-reply>');
    assert.equal(fastRepPoke?.kind, 'reply');
    assert.equal(fastRepPoke?.pokeTarget, '@小雨');
    assert.equal(fastRepPoke?.throughSeq, 12);

    const fastSilPoke = parseV2FastEnvelope('<cat-silent seq="13" poke="22334455"/>');
    assert.equal(fastSilPoke?.kind, 'silent');
    assert.equal(fastSilPoke?.pokeTarget, '22334455');
    assert.equal(fastSilPoke?.throughSeq, 13);

    const fastStandalonePoke = parseV2FastEnvelope('<cat-poke seq="14" target="阿杰"/>');
    assert.equal(fastStandalonePoke?.kind, 'silent');
    assert.equal(fastStandalonePoke?.tagName, 'cat-poke');
    assert.equal(fastStandalonePoke?.pokeTarget, '阿杰');
    assert.equal(fastStandalonePoke?.throughSeq, 14);

    sqliteMemory.close();
    console.log('PASS: Dual-platform owner identity + cross-platform identity/memory/affection/starmap binding + preferred proactive platform + qq_send_poke 4-bug fix');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
