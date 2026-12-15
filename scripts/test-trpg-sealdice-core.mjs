/**
 * 海豹核心（SealDice）兼容 0-Token 骰娘底座全量测试 (scripts/test-trpg-sealdice-core.mjs)
 *
 * 覆盖：
 * 1. .draw JSON / YAML 海豹牌堆（权重、单轮与跨嵌套不放回、{%放回}、_隐藏子牌堆、[1d6] 内联骰、{$t玩家}）
 * 2. .pc 跨群多角色卡实时同步 & .sn 自动群名片模板（coc / dnd / 自定义模板 / AI 改卡联动 setGroupCard）
 * 3. .rav / .rcv 四种双人对抗检定、@群友代骰、.set coc|dnd、D&D 5e 优劣势检定与 .ds 死亡豁免、.bot off|on
 * 4. .log 跑团日志录制、括号场外话（OOC）自动过滤、入站与 KP 回复全链路录制、TXT / 海豹染色 JSON / HTML 导出
 * 5. /api/trpg/* 管理路由与鉴权护栏
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  createTrpgStore,
  handleTrpgCommand,
  resolveOpposedOutcome,
} from '../src/trpg-dice.js';
import { createTrpgRoutes } from '../src/routes/trpg.js';
import { createIncomingCommandAndChatHandler } from '../src/bridge/incoming-command-and-chat-handler.js';
import { createSnapshotAndNoticesRuntime } from '../src/bridge/social-v2-snapshot-and-notices.js';

const __filename = fileURLToPath(import.meta.url);
assert.ok(__filename.endsWith('test-trpg-sealdice-core.mjs'));

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-sealdice-test-'));
}

function cleanTmpDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
}

const ENABLED_CFG = {
  enabled: true,
  allowGroups: [],
  ruleSet: 'coc7',
  personaRoastOnCrit: true,
  allowAiTools: true,
};

test('SealDice .draw deck engine: JSON & YAML parsing, weights, non-replacement, hidden subdecks, and inline dice', () => {
  const tmpDir = makeTmpDir();
  try {
    const store = createTrpgStore(tmpDir);

    // 1. 内置牌堆开箱即用，且 _隐藏牌组 不暴露在公开 keys 中
    const pub = store.decks.listPublicKeys();
    assert.ok(pub.keys.includes('今日运势'));
    assert.ok(pub.keys.includes('塔罗牌'));
    assert.ok(pub.keys.includes('今天吃什么'));
    assert.equal(pub.keys.some((k) => k.startsWith('_')), false, 'hidden _ decks must not leak into public keys');

    const drawMenu = handleTrpgCommand({
      text: '.draw 今天吃什么',
      sessionKey: 'qq:group:700001',
      userId: '10001',
      senderName: '阿良',
      store,
      config: ENABLED_CFG,
    });
    assert.equal(drawMenu.handled, true);
    assert.ok(drawMenu.publicReply.includes('阿良'));
    assert.equal(drawMenu.publicReply.includes('{_主食}'), false, 'hidden subdeck placeholder should be expanded');

    // 2. JSON 海豹牌堆：0 权重不抽出、不放回穷举无重复、内联骰点与变量替换
    const customJsonDeck = {
      _title: '测试克苏鲁奇遇牌堆',
      _author: 'Tester',
      _version: '1.2.0',
      _唯一线索: ['古神石板', '染血怀表', '黄衣残页'],
      三选三不放回: ['{_唯一线索}'],
      权重与内联骰: [
        '::0::绝不该抽出的零权重项',
        '[::5::]{$t玩家}拾获了 [1d1+6] 枚金币与 #{DRAW-_唯一线索}',
      ],
    };
    const savedJson = store.decks.saveDeckFile({
      fileName: 'coc-encounter.json',
      content: JSON.stringify(customJsonDeck, null, 2),
    });
    assert.equal(savedJson.fileName, 'coc-encounter.json');
    assert.deepEqual(savedJson.publicKeys, ['三选三不放回', '权重与内联骰']);
    assert.equal(savedJson.hiddenKeyCount, 1);

    const multiDraw = store.decks.draw('三选三不放回', { count: 3, playerName: '林默' });
    assert.equal(multiDraw.results.length, 3);
    assert.equal(new Set(multiDraw.results).size, 3, '3 draws from 3-item non-replacement subdeck must yield all 3 unique items');

    for (let i = 0; i < 8; i += 1) {
      const wDraw = store.decks.draw('权重与内联骰', { count: 1, playerName: '林默' });
      assert.equal(wDraw.results[0].includes('绝不该抽出'), false);
      assert.ok(wDraw.results[0].includes('林默拾获了 7 枚金币与 '));
    }

    // 3. YAML 海豹牌堆支持与 .draw 指令连抽
    const yamlContent = [
      '_title: YAML酒馆菜单',
      '_酒水:',
      '  - 矮人麦酒',
      '  - 精灵月光酿',
      '酒馆特供:',
      '  - "::3::老板端给{$t玩家}一杯{%_酒水}（花费 [1d1+2] 铜币）"',
    ].join('\n');
    store.decks.saveDeckFile({ fileName: 'tavern.yaml', content: yamlContent });

    const yamlCmd = handleTrpgCommand({
      text: '.draw 2#酒馆特供',
      sessionKey: 'qq:group:700001',
      userId: '10001',
      senderName: '林默',
      store,
      config: ENABLED_CFG,
    });
    assert.equal(yamlCmd.handled, true);
    assert.ok(yamlCmd.publicReply.includes('#1:'));
    assert.ok(yamlCmd.publicReply.includes('#2:'));
    assert.ok(yamlCmd.publicReply.includes('花费 3 铜币'));

    // 4. .draw reload 权限护栏与普通英文句点防误触
    const nonOwnerReload = handleTrpgCommand({
      text: '.draw reload',
      sessionKey: 'qq:group:700001',
      userId: '10001',
      store,
      config: ENABLED_CFG,
      isOwner: false,
    });
    assert.ok(nonOwnerReload.publicReply.includes('仅骰主/管理员'));

    const ownerReload = handleTrpgCommand({
      text: '.draw reload',
      sessionKey: 'qq:group:700001',
      userId: '10001',
      store,
      config: ENABLED_CFG,
      isOwner: true,
    });
    assert.ok(ownerReload.publicReply.includes('已热重载'));

    for (const safeWord of ['.drawing', '.login', '.botnet', '.settings', '.pchar', '.snap', '.dstore']) {
      const ignored = handleTrpgCommand({
        text: safeWord,
        sessionKey: 'qq:group:700001',
        userId: '10001',
        store,
        config: ENABLED_CFG,
      });
      assert.equal(ignored.handled, false, `${safeWord} must not falsely trigger TRPG commands`);
    }
  } finally {
    cleanTmpDir(tmpDir);
  }
});

test('SealDice .pc cross-group character cards & .sn automatic QQ group card templates', () => {
  const tmpDir = makeTmpDir();
  try {
    const store = createTrpgStore(tmpDir);
    const g1 = 'qq:group:810001';
    const g2 = 'qq:group:810002';
    const uid = '10086';

    // 群 1 新建跨群角色卡并开启 .sn coc
    const pcNew = handleTrpgCommand({
      text: '.pc new 调查员林默 侦查75 hp12 maxhp12 san65 dex70',
      sessionKey: g1,
      userId: uid,
      senderName: '群昵称A',
      store,
      config: ENABLED_CFG,
    });
    assert.equal(pcNew.handled, true);
    assert.ok(pcNew.publicReply.includes('调查员林默'));

    const snOn = handleTrpgCommand({
      text: '.sn coc',
      sessionKey: g1,
      userId: uid,
      senderName: '群昵称A',
      store,
      config: ENABLED_CFG,
    });
    assert.equal(snOn.handled, true);
    assert.deepEqual(snOn.groupCardUpdate, {
      groupId: '810001',
      userId: uid,
      card: '调查员林默 HP12/12 SAN65 DEX70',
    });

    // 群 2 绑定同一张跨群卡，在群 2 扣血后群 1 实时同步
    const pcTag = handleTrpgCommand({
      text: '.pc tag 调查员林默',
      sessionKey: g2,
      userId: uid,
      senderName: '群昵称A',
      store,
      config: ENABLED_CFG,
    });
    assert.equal(pcTag.handled, true);

    handleTrpgCommand({
      text: '.st hp-4',
      sessionKey: g2,
      userId: uid,
      senderName: '群昵称A',
      store,
      config: ENABLED_CFG,
    });
    assert.equal(store.getSheet(g1, uid).attrs.hp, 8, 'cross-group bound PC card must sync HP live');

    // 群 1 执行 .sc 固定扣 SAN，触发新的自动群名片返回
    const scRes = handleTrpgCommand({
      text: '.sc 2/2',
      sessionKey: g1,
      userId: uid,
      senderName: '群昵称A',
      store,
      config: ENABLED_CFG,
    });
    assert.equal(scRes.handled, true);
    assert.equal(scRes.groupCardUpdate?.card, '调查员林默 HP8/12 SAN63 DEX70');

    // 自定义 .sn 模板与关闭
    const snCustom = handleTrpgCommand({
      text: '.sn {name} [HP:{hp}|SAN:{san}]',
      sessionKey: g1,
      userId: uid,
      store,
      config: ENABLED_CFG,
    });
    assert.equal(snCustom.groupCardUpdate?.card, '调查员林默 [HP:8|SAN:63]');

    const snOff = handleTrpgCommand({
      text: '.sn off',
      sessionKey: g1,
      userId: uid,
      store,
      config: ENABLED_CFG,
    });
    assert.equal(snOff.groupCardUpdate, undefined);

    // 解绑后切回本群独立卡
    const unbindRes = handleTrpgCommand({
      text: '.pc unbind',
      sessionKey: g2,
      userId: uid,
      store,
      config: ENABLED_CFG,
    });
    assert.ok(unbindRes.publicReply.includes('已解除'));
    assert.equal(store.getSheet(g2, uid), null);
    assert.equal(store.getSheet(g1, uid).attrs.hp, 8);
  } finally {
    cleanTmpDir(tmpDir);
  }
});

test('SealDice .rav/.rcv opposed checks, @proxy rolling, .set dnd + .ds death saves, and .bot off/on', () => {
  const tmpDir = makeTmpDir();
  try {
    const store = createTrpgStore(tmpDir);
    const gKey = 'qq:group:820001';

    // 确定性比较裁决校验
    const winByTier = resolveOpposedOutcome(
      { displayName: '甲', rank: 3, rawTarget: 50, rolled: 24 },
      { displayName: '乙', rank: 2, rawTarget: 80, rolled: 30 },
    );
    assert.equal(winByTier.winner?.displayName, '甲');

    const winBySkill = resolveOpposedOutcome(
      { displayName: '甲', rank: 2, rawTarget: 60, rolled: 15 },
      { displayName: '乙', rank: 2, rawTarget: 75, rolled: 40 },
    );
    assert.equal(winBySkill.winner?.displayName, '乙');

    // 录入甲、乙两人人物卡
    handleTrpgCommand({ text: '.st 斗殴70 潜行65 侦查60 san60 hp10', sessionKey: gKey, userId: '1001', senderName: '调查员甲', store, config: ENABLED_CFG });
    handleTrpgCommand({ text: '.st 斗殴55 侦查80 san55 hp10', sessionKey: gKey, userId: '1002', senderName: '守卫乙', store, config: ENABLED_CFG });

    // 1. 同技能对抗 (.rav 斗殴 @守卫乙)
    const oppSame = handleTrpgCommand({
      text: '.rav 斗殴 @守卫乙',
      sessionKey: gKey,
      userId: '1001',
      senderName: '调查员甲',
      mentions: [{ userId: '1002', name: '守卫乙' }],
      store,
      config: ENABLED_CFG,
    });
    assert.equal(oppSame.handled, true);
    assert.ok(oppSame.publicReply.includes('对抗检定'));
    assert.ok(oppSame.publicReply.includes('调查员甲「斗殴」'));
    assert.ok(oppSame.publicReply.includes('守卫乙「斗殴」'));

    // 2. 异技能 + 奖惩骰对抗 (.rav 潜行,b2 困难侦查 @守卫乙)
    const oppDiff = handleTrpgCommand({
      text: '.rav 潜行,b2 困难侦查 @守卫乙',
      sessionKey: gKey,
      userId: '1001',
      senderName: '调查员甲',
      mentions: [{ userId: '1002', name: '守卫乙' }],
      store,
      config: ENABLED_CFG,
    });
    assert.equal(oppDiff.handled, true);
    assert.ok(oppDiff.publicReply.includes('奖励骰(2)'));
    assert.ok(oppDiff.publicReply.includes('40(困难,原80)'));

    // 3. KP 指定双人对抗 (.rcv 斗殴 @调查员甲 @守卫乙)
    const oppKp = handleTrpgCommand({
      text: '.rcv 斗殴 @调查员甲 @守卫乙',
      sessionKey: gKey,
      userId: '9999',
      senderName: 'KP',
      mentions: [
        { userId: '1001', name: '调查员甲' },
        { userId: '1002', name: '守卫乙' },
      ],
      store,
      config: ENABLED_CFG,
    });
    assert.equal(oppKp.handled, true);
    assert.ok(oppKp.publicReply.includes('规则书严格'));

    // 4. KP @群友 代骰检定与代扣血
    const proxyRa = handleTrpgCommand({
      text: '.ra 侦查 @守卫乙',
      sessionKey: gKey,
      userId: '9999',
      senderName: 'KP',
      mentions: [{ userId: '1002', name: '守卫乙' }],
      store,
      config: ENABLED_CFG,
    });
    assert.equal(proxyRa.handled, true);
    assert.ok(proxyRa.publicReply.includes('[由 KP 代骰] 守卫乙'));
    assert.ok(proxyRa.publicReply.includes('/ 80'));

    // 5. .set dnd 与优劣势 + .ds 死亡豁免
    handleTrpgCommand({ text: '.set dnd', sessionKey: gKey, userId: '1001', store, config: ENABLED_CFG });
    handleTrpgCommand({ text: '.st str18 hp0 ac16', sessionKey: gKey, userId: '1001', senderName: '战士甲', store, config: ENABLED_CFG });

    const dndRc = handleTrpgCommand({
      text: '.rc 优势 运动+2 DC12',
      sessionKey: gKey,
      userId: '1001',
      senderName: '战士甲',
      store,
      config: ENABLED_CFG,
    });
    assert.equal(dndRc.handled, true);
    assert.ok(dndRc.publicReply.includes('2d20优势'));
    assert.ok(dndRc.publicReply.includes('+ 6'));
    assert.ok(dndRc.publicReply.includes('DC12'));

    const dsRes = handleTrpgCommand({
      text: '.ds',
      sessionKey: gKey,
      userId: '1001',
      senderName: '战士甲',
      store,
      config: ENABLED_CFG,
    });
    assert.equal(dsRes.handled, true);
    assert.ok(dsRes.publicReply.includes('死亡豁免'));

    // 6. .bot off 分群静默与 .bot on 恢复
    const muteRes = handleTrpgCommand({ text: '.bot off', sessionKey: gKey, userId: '1001', store, config: ENABLED_CFG });
    assert.equal(muteRes.handled, true);
    const mutedRoll = handleTrpgCommand({ text: '.r 1d20', sessionKey: gKey, userId: '1001', store, config: ENABLED_CFG });
    assert.equal(mutedRoll.handled, false, 'muted group must ignore dice rolls');
    const otherGroupRoll = handleTrpgCommand({ text: '.r 1d20', sessionKey: 'qq:group:820099', userId: '1001', store, config: ENABLED_CFG });
    assert.equal(otherGroupRoll.handled, true, 'other groups must remain active');
    handleTrpgCommand({ text: '.bot on', sessionKey: gKey, userId: '1001', store, config: ENABLED_CFG });
    assert.equal(handleTrpgCommand({ text: '.r 1d20', sessionKey: gKey, userId: '1001', store, config: ENABLED_CFG }).handled, true);
  } finally {
    cleanTmpDir(tmpDir);
  }
});

test('SealDice .log recording, incoming + KP pipeline integration, OOC filtering, and TXT/JSON/HTML exports', async () => {
  const tmpDir = makeTmpDir();
  try {
    const store = createTrpgStore(tmpDir);
    const gId = '830001';
    const gKey = `qq:group:${gId}`;
    const cardCalls = [];
    const sentMessages = [];

    const socialV2 = { conversations: new Map(), paused: true };
    const getSocialV2State = (k) => {
      if (!socialV2.conversations.has(k)) {
        socialV2.conversations.set(k, {
          key: k,
          recentMessages: [],
          unread: [],
          lastUnreadSeq: 0,
          lastReadThroughSeq: 0,
        });
      }
      return socialV2.conversations.get(k);
    };

    const cfg = {
      ownerQQ: '90001',
      allow: { groups: [gId], private: [] },
      socialV2: { trpg: ENABLED_CFG, fastPath: { enabled: false }, smartChime: { autoAsrEnabled: false } },
    };

    const snapRt = createSnapshotAndNoticesRuntime({
      STATE_DIR: tmpDir,
      SEND_TIMEOUT_MS: 3000,
      getCfg: () => cfg,
      getCurrentMode: () => 'reserved2',
      getSocialV2: () => socialV2,
      getSelfUserId: () => '88888',
      getSelfDisplayName: () => '哈基米KP',
      getBot: () => null,
      getBotForKey: () => null,
      getJoinRequestManager: () => null,
      wechatHealth: {},
      sqliteMemory: { recordEvent: () => {} },
      semanticAux: null,
      companionState: null,
      extensionManager: null,
      factCheckStore: { saveRecord: () => {} },
      trpgStore: store,
      pendingFactCheckByKey: new Map(),
      groupWelcomeTracker: null,
      parsePlatformKey: () => ({ platform: 'qq', kind: 'group', id: gId }),
      isGroupSessionKey: () => true,
      convKey: (kind, id) => `qq:${kind}:${id}`,
      canonicalV2Key: (k) => k,
      allowed: () => true,
      modeAllowed: () => true,
      shouldBlockSilentReply: () => false,
      getSocialV2State,
      saveSocialV2State: () => {},
      isOwnerQqSessionKey: () => false,
      onOwnerPrivateIncomingV2: () => {},
      onOwnerPrivateSentV2: () => {},
      recordSmartChimeReply: () => {},
      redactKnownTokensOnly: (s) => s,
      resolveSessionRole: () => 'KP',
      clearSocialV2Timers: () => {},
      cancelSocialTimers: () => {},
      drainPromptQueue: () => {},
      resolveGroupMemberName: async () => '',
      sanitizeDisplayName: (s) => String(s || '').trim(),
      appendSocialV2Message: () => {},
      scheduleWakeV2: () => {},
      captureSendGuard: () => () => {},
      text: (t) => ({ type: 'text', data: { text: t } }),
      withTimeout: (p) => p,
      rememberSelfSentMessageId: () => {},
      describeAge: () => '刚刚',
      compactModelMessage: (m) => m,
      findMessageMedia: () => [],
      fetchMediaData: async () => [],
      v2ToolEnabled: () => true,
      suggestQuietMsV2: () => 1000,
      appendActivity: () => {},
      log: () => {},
    });

    const mockBot = {
      async setGroupCard(groupId, userId, card) {
        cardCalls.push({ groupId, userId, card });
      },
    };

    const handler = createIncomingCommandAndChatHandler({
      ROOT: tmpDir,
      MAX_MEDIA_COUNT: 4,
      MAX_MEDIA_STORE_PER_KEY: 20,
      DSH_CONTROL_TIMEOUT_MS: 3000,
      SILENT_MARKER: '[SILENT]',
      DIRECTION_HINT: '',
      SPACE_SPLIT_HINT: '',
      getCfg: () => cfg,
      getState: () => ({ sessions: {} }),
      getApi: () => ({}),
      getBot: () => mockBot,
      getWechatBot: () => null,
      getDshReady: () => true,
      getCurrentMode: () => 'reserved2',
      getSelfUserId: () => '88888',
      getSelfDisplayName: () => '哈基米KP',
      wechatHealth: {},
      sessionTransportMap: new Map(),
      qqEntityIds: { groups: new Set(), friends: new Set() },
      wechatEntityIds: { groups: new Set(), friends: new Set() },
      messageMediaStore: new Map(),
      seenForwardIds: new Map(),
      modelAppliedSessions: new Map(),
      reverse: new Map(),
      collectors: new Map(),
      sendToolSucceededSessions: new Set(),
      pendingSendToolCalls: new Map(),
      v2TurnStartAt: new Map(),
      turnLeaseNoted: new Set(),
      toolCallNames: new Map(),
      pending: new Map(),
      queued: new Map(),
      queuedHintAt: new Map(),
      sessionPromises: new Map(),
      selfRefShownSessions: new Set(),
      pendingWakeKeys: new Set(),
      wakeConfigUpdatedKeys: new Set(),
      markReadCalledKeys: new Set(),
      wakeConfigMissCount: new Map(),
      slangWindows: new Map(),
      slangExtractionCooldowns: new Map(),
      slangSubmitTimes: new Map(),
      getSocial: () => ({}),
      getSocialV2: () => socialV2,
      bumpSessionEpoch: () => {},
      agyDailySchedule: null,
      ncmTogether: null,
      extensionManager: null,
      remoteTaskRunner: null,
      joinRequestManager: null,
      trpgStore: store,
      repeatChain: { observe: () => ({ shouldRepeat: false }) },
      factCheckStore: null,
      factCheckAutoCooldown: new Map(),
      pendingFactCheckPrevCooldown: new Map(),
      pendingFactCheckByKey: new Map(),
      silenceJudge: { evaluateAsync: async () => ({ blocked: false }) },
      semanticAux: null,
      convKey: (kind, id) => `qq:${kind}:${id}`,
      matchesPlatformScopedList: () => true,
      modeAllowed: () => true,
      allowed: () => true,
      ignoredSender: () => false,
      isSessionAllowedInCurrentMode: () => true,
      resolveGroupMemberName: async (_gid, qq) => `群员${qq}`,
      resolveReplyInfo: async () => null,
      extractMediaFromSegments: () => [],
      isQuoteTargetSelf: async () => false,
      transcribeIncomingVoiceSegments: async () => null,
      fetchOneBotAvBuffer: async () => null,
      detectAudioFormat: () => '.mp3',
      readRoleState: () => ({ role: null, mode: 'active' }),
      writeRoleState: () => {},
      resolveSessionRole: () => null,
      sanitizeRoleName: (s) => s,
      currentRoleHint: () => '',
      handlePendingAnswer: async () => {},
      cancelPendingEntry: async () => {},
      forgetDeliveryCursor: () => {},
      drainPromptQueue: () => {},
      cancelSocialTimers: () => {},
      clearSocialV2Timers: () => {},
      disarmPendingWakeLease: () => {},
      forgetAgentToken: () => {},
      saveSocialV2State: () => {},
      saveState: () => {},
      withTimeout: (p) => p,
      sendToQQ: async (k, msg) => { sentMessages.push({ k, msg }); return true; },
      lastSendSucceeded: () => true,
      recordSentMessagesV2: snapRt.recordSentMessagesV2,
      appendSocialV2Message: (k, sender, text, plain, _q, _o, _mid, _med, uid) => {
        getSocialV2State(k).recentMessages.push({ sender, text, plain, userId: uid });
        return { sender, text, plain };
      },
      resolveSessionWakeOverrideV2: () => null,
      readThroughSeqV2: () => 0,
      acknowledgeMessagesV2: () => 0,
      evaluateWakeTriggerV2: () => null,
      isDirectedWakeReason: () => false,
      extendPendingMessageMergeV2: () => {},
      feedSlangWindow: () => {},
      sanitizeDisplayName: (s) => String(s || '').trim(),
      sanitizeUntrustedText: (s) => String(s || ''),
      mediaHintFor: () => '',
      isGroupMutedNow: () => false,
      hasAtAllWithoutExplicitSelf: () => false,
      isSocialEnabled: () => false,
      appendRecentMessage: () => {},
      socialState: () => ({ phase: 'idle' }),
      appendSummary: () => {},
      triggerActiveDurationExit: () => false,
      scheduleSocialReply: () => {},
      isDirectAddress: () => false,
      enterActive: () => {},
      buildContextBlock: () => '',
      deliverPrompt: async () => ({ ok: true }),
      sendQueueHintOnce: async () => {},
      appendSocialV2Poke: () => ({ text: '' }),
      getSocialV2State,
      scheduleWakeV2: () => {},
      appendActivity: () => {},
      log: () => {},
    });

    const fireText = (uid, nickname, text, segments = null) => handler.handleIncoming('group', gId, {
      post_type: 'message',
      message_type: 'group',
      group_id: Number(gId),
      user_id: Number(uid),
      self_id: 88888,
      message_id: Math.floor(Date.now() % 100000),
      sender: { nickname },
      message: segments || [{ type: 'text', data: { text } }],
    }, cfg);

    // 1. 建卡 + 开启 .sn coc + 开启 .log new
    await fireText('10001', '玩家小李', '.pc new 侦探夏洛克 侦查80 hp11 san70');
    await fireText('10001', '玩家小李', '.sn coc');
    assert.equal(cardCalls.length, 1);
    assert.equal(cardCalls[0].card, '侦探夏洛克 HP11 SAN70');

    await fireText('10001', '玩家小李', '.log new 莱顿老宅第一夜');
    assert.equal(store.logs.isRecording(gKey), true);

    // 2. 扮演发言、括号场外发言、检定指令、以及 AI KP 叙事
    await fireText('10001', '玩家小李', '我推开腐朽的橡木门，用手电筒照向走廊尽头。');
    await fireText('10001', '玩家小李', '（等我拿包薯片马上回来）');
    await fireText('10001', '玩家小李', '.ra 侦查');
    snapRt.recordSentMessagesV2(gKey, ['走廊尽头的画像眼睛忽然微微转动了一下，请过理智检定！']);

    // 3. 结束录制并校验导出
    await fireText('10001', '玩家小李', '.log end');
    assert.equal(store.logs.isRecording(gKey), false);

    const logs = store.logs.listLogs(gKey);
    assert.equal(logs.length, 1);
    const logMeta = logs[0];
    assert.equal(logMeta.status, 'ended');
    assert.equal(logMeta.oocCount, 1);
    assert.equal(logMeta.diceCount, 2, 'player .ra command + bot dice result should be recorded exactly once each');
    assert.equal(logMeta.lineCount, 5);

    const txtClean = store.logs.exportLog(logMeta.id, { format: 'txt', includeOoc: false });
    assert.ok(txtClean.content.includes('<侦探夏洛克> 我推开腐朽的橡木门'));
    assert.ok(txtClean.content.includes('<哈基米KP> 走廊尽头的画像眼睛忽然微微转动了一下'));
    assert.equal(txtClean.content.includes('拿包薯片'), false, 'OOC lines must be filtered by default');

    const txtWithOoc = store.logs.exportLog(logMeta.id, { format: 'txt', includeOoc: true });
    assert.ok(txtWithOoc.content.includes('拿包薯片'));

    const sealJson = JSON.parse(store.logs.exportLog(logMeta.id, { format: 'json', includeOoc: false }).content);
    assert.equal(sealJson.version, 100);
    assert.equal(sealJson.items.length, 4);
    assert.equal(sealJson.items[0].nickname, '侦探夏洛克');

    const htmlOut = store.logs.exportLog(logMeta.id, { format: 'html', includeOoc: false });
    assert.ok(htmlOut.content.includes('<!doctype html>'));
    assert.ok(htmlOut.content.includes('&lt;侦探夏洛克&gt;'));
  } finally {
    cleanTmpDir(tmpDir);
  }
});

test('TRPG routes: admin auth guards, deck upload/draw, .pc management, log export, and AI sheet setGroupCard sync', async () => {
  const tmpDir = makeTmpDir();
  try {
    const store = createTrpgStore(tmpDir);
    const gKey = 'qq:group:840001';
    const cardCalls = [];
    const cfg = { socialV2: { trpg: ENABLED_CFG } };

    store.createOrUpdatePcCard('10001', '调查员安娜', { hp: 12, maxhp: 12, san: 60 }, { bindSessionKey: gKey, replaceAttrs: true });
    store.setSnMode(gKey, '10001', 'coc');
    const createdLog = store.logs.createAndStartLog(gKey, '路由导出测试');
    store.logs.recordLine(gKey, { sender: '调查员安娜', userId: '10001', text: '进入地下室调查。' });
    store.logs.endLog(gKey);

    const handleRoute = createTrpgRoutes({
      ROOT: tmpDir,
      cfg,
      trpgStore: store,
      currentMode: 'reserved2',
      readConfigObject: () => ({}),
      atomicWriteJson: () => {},
      agentTokenOk: (_k, tok) => tok === 'valid-tok',
      v2ToolEnabled: () => true,
      v2SessionAllowed: () => true,
      getBot: () => ({
        async setGroupCard(groupId, userId, card) {
          cardCalls.push({ groupId, userId, card });
        },
      }),
    });

    const invoke = async (method, pathAndQuery, body = null, headers = {}) => {
      let status = 200;
      let payload = null;
      let rawHeaders = null;
      let rawBody = '';
      const qIdx = pathAndQuery.indexOf('?');
      const pathname = qIdx >= 0 ? pathAndQuery.slice(0, qIdx) : pathAndQuery;
      const searchParams = new URLSearchParams(qIdx >= 0 ? pathAndQuery.slice(qIdx + 1) : '');
      const mockUrl = { pathname, searchParams };
      const mockRes = {
        writeHead(code, hdrs) { status = code; rawHeaders = hdrs; },
        end(chunk) { rawBody = String(chunk ?? ''); },
      };
      const matched = await handleRoute(
        { method, headers },
        mockRes,
        mockUrl,
        {
          readBody: async () => body || {},
          sendJson: (obj, code = 200) => { status = code; payload = obj; },
        },
      );
      return { matched, status, payload, rawHeaders, rawBody };
    };

    // 1. Agent 令牌严禁访问管理接口
    const forbidden = await invoke('GET', '/api/trpg/decks', null, { 'x-agent-token': 'valid-tok' });
    assert.equal(forbidden.status, 403);

    // 2. 控制台上传牌堆 + 网页试抽 + 删除
    const up = await invoke('POST', '/api/trpg/decks/upload', {
      fileName: 'route-test.json',
      content: JSON.stringify({ 宝箱掉落: ['传奇长剑 +[1d1]'] }),
    });
    assert.equal(up.status, 200);
    assert.equal(up.payload.ok, true);

    const td = await invoke('POST', '/api/trpg/decks/test-draw', { key: '宝箱掉落', count: 1 });
    assert.equal(td.status, 200);
    assert.equal(td.payload.results[0], '传奇长剑 +1');

    const delDeck = await invoke('POST', '/api/trpg/decks/delete', { id: 'route-test.json' });
    assert.equal(delDeck.status, 200);
    assert.equal(delDeck.payload.deleted, true);

    // 3. 日志导出（JSON API 模式与 ?download=1 附件流模式）
    const expApi = await invoke('GET', `/api/trpg/logs/export?id=${createdLog.id}&format=json`);
    assert.equal(expApi.status, 200);
    assert.equal(expApi.payload.ok, true);
    assert.equal(createHash('sha256').update(expApi.payload.content, 'utf8').digest('hex').slice(0, 16), expApi.payload.etag);

    const expDl = await invoke('GET', `/api/trpg/logs/export?id=${createdLog.id}&format=txt&download=1`);
    assert.equal(expDl.status, 200);
    assert.ok(expDl.rawHeaders['Content-Disposition'].includes('attachment'));
    assert.ok(expDl.rawBody.includes('进入地下室调查'));

    // 4. AI KP 调用 /api/socialV2/trpg/sheet 扣血时自动联动更新 QQ 群名片并记入活跃跑团日志
    store.logs.createAndStartLog(gKey, 'KP联动日志');
    const aiAdj = await invoke(
      'POST',
      '/api/socialV2/trpg/sheet',
      { key: gKey, token: 'valid-tok', action: 'adjust', userId: '10001', playerName: '调查员安娜', attr: 'hp', delta: '-3' },
    );
    assert.equal(aiAdj.status, 200);
    assert.equal(aiAdj.payload.after, 9);
    assert.equal(cardCalls.length, 1);
    assert.deepEqual(cardCalls[0], {
      groupId: 840001,
      userId: 10001,
      card: '调查员安娜 HP9/12 SAN60',
    });

    // 5. AI KP 调用 draw_deck 抽海豹牌堆 + init_next 推进先攻回合 + .st export 导卡串往返
    const kpDraw = await invoke(
      'POST',
      '/api/socialV2/trpg/sheet',
      { key: gKey, token: 'valid-tok', action: 'draw_deck', deckName: '调查线索', count: 1, hidden: true },
    );
    assert.equal(kpDraw.status, 200);
    assert.equal(kpDraw.payload.hidden, true);
    assert.equal(kpDraw.payload.results.length, 1);

    store.setInitiative(gKey, '安娜', 18);
    store.setInitiative(gKey, '深潜者', 12);
    const step1 = handleTrpgCommand({ text: '.init next', sessionKey: gKey, userId: '10001', store, config: ENABLED_CFG });
    assert.match(step1.publicReply, /第 1 轮.*安娜/);
    const step2 = await invoke('POST', '/api/socialV2/trpg/sheet', { key: gKey, token: 'valid-tok', action: 'init_next' });
    assert.equal(step2.status, 200);
    assert.equal(step2.payload.current.name, '深潜者');
    const step3 = handleTrpgCommand({ text: '.init ed', sessionKey: gKey, userId: '10001', store, config: ENABLED_CFG });
    assert.match(step3.publicReply, /第 2 轮.*安娜/);

    const expSt = handleTrpgCommand({ text: '.st export', sessionKey: gKey, userId: '10001', store, config: ENABLED_CFG });
    assert.equal(expSt.handled, true);
    assert.match(expSt.publicReply, /\.st .*hp9.*san60/);
    const stCmdLine = expSt.publicReply.split('\n').find((l) => l.startsWith('.st '));
    const reImp = handleTrpgCommand({ text: stCmdLine, sessionKey: 'qq:group:840099', userId: '20002', senderName: '新卡', store, config: ENABLED_CFG });
    assert.equal(reImp.handled, true);
    assert.equal(store.getSheet('qq:group:840099', '20002').attrs.hp, 9);

    const activeKpLog = store.logs.endLog(gKey);
    const kpLogTxt = store.logs.exportLog(activeKpLog.id, { format: 'txt' }).content;
    assert.match(kpLogTxt, /\[KP 调整\] 调查员安娜 的 hp：12 → 9/);

    // 6. 动态只读 MCP 跑团意图按需放行校验
    const { sniffWakePromptIntents, resolveTurnReadOnlyPolicy, evaluateScopedMcpAccess } = await import('../src/v2-hybrid-speedup.js');
    const idleSniff = sniffWakePromptIntents({ unreadMessages: [{ text: '今晚吃什么夜宵' }], wakeReason: 'atMention' });
    const idlePolicy = resolveTurnReadOnlyPolicy({ isGroup: true, scopedReadOnlyMcp: 'auto', intentSniff: idleSniff });
    assert.equal(evaluateScopedMcpAccess({ boundKey: gKey, requestedKey: gKey, toolName: 'qq_roll_dice', turnPolicy: idlePolicy }).allowed, false);

    const trpgSniff = sniffWakePromptIntents({ unreadMessages: [{ text: 'KP 我要过一个侦查检定抽张牌堆' }], wakeReason: 'atMention' });
    assert.equal(trpgSniff.needsTrpg, true);
    const trpgPolicy = resolveTurnReadOnlyPolicy({ isGroup: true, scopedReadOnlyMcp: 'auto', intentSniff: trpgSniff });
    assert.equal(evaluateScopedMcpAccess({ boundKey: gKey, requestedKey: gKey, toolName: 'qq_roll_dice', turnPolicy: trpgPolicy }).allowed, true);
    assert.equal(evaluateScopedMcpAccess({ boundKey: gKey, requestedKey: gKey, toolName: 'qq_trpg_sheet', turnPolicy: trpgPolicy }).allowed, true);
  } finally {
    cleanTmpDir(tmpDir);
  }
});
