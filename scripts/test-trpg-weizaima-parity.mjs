/**
 * 海豹官方（SealDice dice.weizaima.com）六维全量对标测试 (scripts/test-trpg-weizaima-parity.mjs)
 *
 * 覆盖：
 * 1. .find / .help <词条> 零依赖跑团规则词典引擎（内置 CoC7 & D&D5e + JSON/YAML 自定义词包 + BM25/#序号翻页）
 * 2. 角色卡变量与 `&武器宏`（.st &手枪=1d10+2、.r 1d3+db 自动推导 DB、.r {手枪}+2、4 层循环引用防爆栈）
 * 3. D&D 5e 战斗与休整资源（.buff hp+N 临时护盾优先抵伤 & --over 穿盾、.ss/.cast 法术位、.短休、.长休 一键恢复联动 .sn）
 * 4. 多体系 0-Token 骰池（FATE .r 4df、无限恐怖/WoD .ww 10a8、双重十字 .dx 8c8+2、暗影狂奔 .rsr 10）与英文点号防误触
 * 5. 小队面板 .team（含全队批量检定 .team ra）、随机起名 .name/.namednd、同群多骰避让 .botlist/@本骰解包、0-Token 口癖文案 .setcopy
 * 6. /api/trpg/docs* 与 /api/trpg/sheets/import 路由鉴权 + 控制台 DOM 零位图 Emoji 静态门禁
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createTrpgStore,
  handleTrpgCommand,
  rollDiceExpression,
} from '../src/trpg-dice.js';
import { createTrpgRoutes } from '../src/routes/trpg.js';
import { createIncomingCommandAndChatHandler } from '../src/bridge/incoming-command-and-chat-handler.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-weizaima-parity-'));
}

function cleanTmpDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
}

const ENABLED_CFG = {
  enabled: true,
  allowGroups: [],
  ruleSet: 'coc7',
  copyPreset: 'standard',
  personaRoastOnCrit: true,
  allowAiTools: true,
};

test('Dimension 1: .find & .help <term> zero-dependency TRPG rulebook BM25 search + custom JSON/YAML packs', () => {
  const tmpDir = makeTmpDir();
  try {
    const store = createTrpgStore(tmpDir);
    const gKey = 'qq:group:850001';

    // 1. 无参 .help 仍输出完整指令速查表；带词条 .help <词条> 与 .find <词条> 直达规则词典
    const plainHelp = handleTrpgCommand({ text: '.help', sessionKey: gKey, userId: '1001', store, config: ENABLED_CFG });
    assert.equal(plainHelp.handled, true);
    assert.ok(plainHelp.publicReply.includes('跑团骰娘指令速查'));

    const findFireball = handleTrpgCommand({ text: '.find 火球术', sessionKey: gKey, userId: '1001', store, config: ENABLED_CFG });
    assert.equal(findFireball.handled, true);
    assert.ok(findFireball.publicReply.includes('【火球术】'));
    assert.ok(findFireball.publicReply.includes('8d6'));

    const helpPush = handleTrpgCommand({ text: '.help 孤注一掷', sessionKey: gKey, userId: '1001', store, config: ENABLED_CFG });
    assert.equal(helpPush.handled, true);
    assert.ok(helpPush.publicReply.includes('【孤注一掷】'));

    // 2. 多候选词条返回编号列表，并支持 .find #2 展开对应词条
    const multiFind = handleTrpgCommand({ text: '.find 豁免', sessionKey: gKey, userId: '1001', store, config: ENABLED_CFG });
    assert.equal(multiFind.handled, true);
    if (multiFind.publicReply.includes('#2')) {
      const pick2 = handleTrpgCommand({ text: '.find #2', sessionKey: gKey, userId: '1001', store, config: ENABLED_CFG });
      assert.equal(pick2.handled, true);
      assert.ok(pick2.publicReply.includes('📖'));
    }

    // 3. 热导入海豹键值格式 JSON 与结构化 YAML 词包，同名词条优先自定义包
    store.docs.savePackFile({
      fileName: 'arkham-module.json',
      content: JSON.stringify({
        _title: '阿卡姆模组专有词条',
        _group: 'coc7',
        黄衣之印: '佩戴此印记的信徒在直面哈斯塔眷族时理智损失减半，但无法主动摘除。',
      }),
    });
    store.docs.savePackFile({
      fileName: 'homebrew-dnd.yaml',
      content: [
        'title: 自设法术集',
        'group: dnd5e',
        'entries:',
        '  - title: 星界猫爪',
        '    aliases: [Cat Claw]',
        '    content: "2环塑能：召唤巨型半透明猫爪拍击目标，造成 3d8 力场伤害并击退 10 尺。"',
      ].join('\n'),
    });

    const hitCustom1 = handleTrpgCommand({ text: '.find 黄衣之印', sessionKey: gKey, userId: '1001', store, config: ENABLED_CFG });
    assert.ok(hitCustom1.publicReply.includes('哈斯塔眷族'));

    const hitCustom2 = handleTrpgCommand({ text: '.查询 Cat Claw', sessionKey: gKey, userId: '1001', store, config: ENABLED_CFG });
    assert.ok(hitCustom2.publicReply.includes('【星界猫爪】'));

    assert.throws(() => store.docs.deletePackFile('__builtin__'), /内置/);
    assert.equal(store.docs.deletePackFile('arkham-module.json'), true);
  } finally {
    cleanTmpDir(tmpDir);
  }
});

test('Dimension 2: Card variable substitution, auto CoC7 DB, &weapon macros, and recursion cycle guard', () => {
  const tmpDir = makeTmpDir();
  try {
    const store = createTrpgStore(tmpDir);
    const gKey = 'qq:group:850002';

    // 1. 录入力量70 体型75（STR+SIZ=145 -> 自动推导 DB = +1d4）及武器宏 &左轮=1d10+2 &重拳=1d3+db
    const stRes = handleTrpgCommand({
      text: '.st 力量70 体型75 侦查80 &左轮=1d10+2 &重拳=1d3+db',
      sessionKey: gKey,
      userId: '1001',
      senderName: '林默',
      store,
      config: ENABLED_CFG,
    });
    assert.equal(stRes.handled, true);
    assert.ok(stRes.publicReply.includes('&左轮=1d10+2'));

    // 2. .r 1d3+db 自动代入 +1d4（出目范围 2~7），且保留尾随理由
    const punch = handleTrpgCommand({
      text: '.r 1d3+db 挥拳反击',
      sessionKey: gKey,
      userId: '1001',
      senderName: '林默',
      store,
      config: ENABLED_CFG,
    });
    assert.equal(punch.handled, true);
    assert.ok(punch.publicReply.includes('因为「挥拳反击」'));
    assert.ok(punch.publicReply.includes('1d3+db[→1d3+1d4]'));

    // 3. .r 左轮 与 .r {左轮}+3 展开武器宏
    const shoot1 = handleTrpgCommand({
      text: '.r 左轮 射击深潜者',
      sessionKey: gKey,
      userId: '1001',
      store,
      config: ENABLED_CFG,
    });
    assert.equal(shoot1.handled, true);
    assert.ok(shoot1.publicReply.includes('左轮[→1d10+2]'));
    assert.ok(shoot1.publicReply.includes('因为「射击深潜者」'));

    const shoot2 = handleTrpgCommand({
      text: '.r {重拳}+2 蓄力重击',
      sessionKey: gKey,
      userId: '1001',
      store,
      config: ENABLED_CFG,
    });
    assert.equal(shoot2.handled, true);
    assert.ok(shoot2.publicReply.includes('[→1d3+1d4+2]'));

    // 4. 经典 `.r 侦查` 绝不误把裸属性名当常数骰（仍应投 1d100，原因为「侦查」）
    const classicReason = handleTrpgCommand({
      text: '.r 侦查',
      sessionKey: gKey,
      userId: '1001',
      store,
      config: ENABLED_CFG,
    });
    assert.equal(classicReason.handled, true);
    assert.ok(classicReason.publicReply.includes('因为「侦查」'));
    assert.ok(classicReason.publicReply.includes('1d100'));

    // 5. .st export 完整导出 `&宏` 且循环引用宏安全报错不爆栈
    const exp = handleTrpgCommand({ text: '.st export', sessionKey: gKey, userId: '1001', store, config: ENABLED_CFG });
    assert.ok(exp.publicReply.includes('&左轮=1d10+2'));

    handleTrpgCommand({ text: '.st &死循环A={死循环B} &死循环B={死循环A}', sessionKey: gKey, userId: '1001', store, config: ENABLED_CFG });
    const cycleRoll = handleTrpgCommand({ text: '.r {死循环A}', sessionKey: gKey, userId: '1001', store, config: ENABLED_CFG });
    assert.equal(cycleRoll.handled, true);
    assert.ok(cycleRoll.publicReply.includes('循环引用'));
  } finally {
    cleanTmpDir(tmpDir);
  }
});

test('Dimension 3: D&D 5e combat resources (.buff temp HP shield & --over, .ss/.cast spell slots, .短休 & .长休)', () => {
  const tmpDir = makeTmpDir();
  try {
    const store = createTrpgStore(tmpDir);
    const gKey = 'qq:group:850003';
    const uid = '2001';

    handleTrpgCommand({ text: '.set dnd', sessionKey: gKey, userId: uid, store, config: ENABLED_CFG });
    // 支持 hp20/28 斜杠上限快捷录卡
    handleTrpgCommand({ text: '.st hp20/28 ac16 str16', sessionKey: gKey, userId: uid, senderName: '圣武士罗兰', store, config: ENABLED_CFG });
    handleTrpgCommand({ text: '.sn dnd', sessionKey: gKey, userId: uid, senderName: '圣武士罗兰', store, config: ENABLED_CFG });
    assert.equal(store.getSheet(gKey, uid).attrs.hp, 20);
    assert.equal(store.getSheet(gKey, uid).attrs.maxhp, 28);

    // 1. 添加 8 点临时生命护盾与 +2 运动检定 BUFF
    const buffOn = handleTrpgCommand({ text: '.buff hp+8 运动+2', sessionKey: gKey, userId: uid, senderName: '圣武士罗兰', store, config: ENABLED_CFG });
    assert.equal(buffOn.handled, true);
    assert.equal(buffOn.groupCardUpdate?.card, '圣武士罗兰 HP20+8/28 AC16');

    const rcBuffed = handleTrpgCommand({ text: '.rc 运动 DC10', sessionKey: gKey, userId: uid, senderName: '圣武士罗兰', store, config: ENABLED_CFG });
    assert.ok(rcBuffed.publicReply.includes('[BUFF+2]'));

    // 2. 扣血优先抵消临时生命护盾；--over 穿透护盾直扣真实 HP
    const hit1 = handleTrpgCommand({ text: '.st hp-5', sessionKey: gKey, userId: uid, store, config: ENABLED_CFG });
    assert.ok(hit1.publicReply.includes('护盾抵消 5 点'));
    assert.equal(store.getSheet(gKey, uid).attrs.hp, 20);
    assert.equal(store.getSheet(gKey, uid).attrs.thp, 3);

    const hit2 = handleTrpgCommand({ text: '.st hp-7', sessionKey: gKey, userId: uid, store, config: ENABLED_CFG });
    assert.ok(hit2.publicReply.includes('护盾抵消 3 点'));
    assert.equal(store.getSheet(gKey, uid).attrs.hp, 16);
    assert.equal(store.getSheet(gKey, uid).attrs.thp, undefined);

    handleTrpgCommand({ text: '.buff hp+6', sessionKey: gKey, userId: uid, store, config: ENABLED_CFG });
    const pierce = handleTrpgCommand({ text: '.st hp-4 --over', sessionKey: gKey, userId: uid, store, config: ENABLED_CFG });
    assert.ok(pierce.publicReply.includes('穿盾'));
    assert.equal(store.getSheet(gKey, uid).attrs.hp, 12);
    assert.equal(store.getSheet(gKey, uid).attrs.thp, 6);

    // 3. 法术位 .ss / .法术位 与 .cast / .施法
    const ssInit = handleTrpgCommand({ text: '.法术位 1=4 2=2', sessionKey: gKey, userId: uid, store, config: ENABLED_CFG });
    assert.ok(ssInit.publicReply.includes('1环:●●●● (4/4)'));
    assert.ok(ssInit.publicReply.includes('2环:●● (2/2)'));

    const cast1 = handleTrpgCommand({ text: '.施法 2 迷踪步', sessionKey: gKey, userId: uid, store, config: ENABLED_CFG });
    assert.ok(cast1.publicReply.includes('【迷踪步】'));
    assert.ok(cast1.publicReply.includes('●○ (1/2)'));
    handleTrpgCommand({ text: '.cast 2 粉碎音波', sessionKey: gKey, userId: uid, store, config: ENABLED_CFG });
    const castEmpty = handleTrpgCommand({ text: '.cast 2 迷踪步', sessionKey: gKey, userId: uid, store, config: ENABLED_CFG });
    assert.ok(castEmpty.publicReply.includes('已耗尽'));

    // 4. 短休投生命骰回血 & 长休回满 HP/法术位、清空护盾/BUFF/死亡豁免并刷新群名片
    const shortRest = handleTrpgCommand({ text: '.短休 1d1+4', sessionKey: gKey, userId: uid, senderName: '圣武士罗兰', store, config: ENABLED_CFG });
    assert.equal(shortRest.handled, true);
    assert.equal(store.getSheet(gKey, uid).attrs.hp, 17);

    store.setAttrs(gKey, uid, { ds_fail: 2 });
    const longRest = handleTrpgCommand({ text: '.长休', sessionKey: gKey, userId: uid, senderName: '圣武士罗兰', store, config: ENABLED_CFG });
    assert.equal(longRest.handled, true);
    const afterSheet = store.getSheet(gKey, uid);
    assert.equal(afterSheet.attrs.hp, 28);
    assert.equal(afterSheet.attrs.thp, undefined);
    assert.equal(afterSheet.attrs.ds_fail, undefined);
    assert.deepEqual(afterSheet.buffs, {});
    assert.equal(afterSheet.spellSlots['2'].cur, 2);
    assert.equal(longRest.groupCardUpdate?.card, '圣武士罗兰 HP28/28 AC16');
  } finally {
    cleanTmpDir(tmpDir);
  }
});

test('Dimension 4: Multi-system 0-Token dice pools (FATE 4df, WoD .ww, Double Cross .dx, Shadowrun .rsr) & prefix safety', () => {
  const tmpDir = makeTmpDir();
  try {
    const store = createTrpgStore(tmpDir);
    const gKey = 'qq:group:850004';

    const fateExpr = rollDiceExpression('4df+2');
    assert.ok(fateExpr.total >= -2 && fateExpr.total <= 6);

    const fateCmd = handleTrpgCommand({ text: '.r 4df+1 巧手开锁', sessionKey: gKey, userId: '1001', senderName: '艾琳', store, config: ENABLED_CFG });
    assert.equal(fateCmd.handled, true);
    assert.ok(fateCmd.publicReply.includes('[') && fateCmd.publicReply.includes('巧手开锁'));

    const wwCmd = handleTrpgCommand({ text: '.ww 10a8 无限火力', sessionKey: gKey, userId: '1001', senderName: '郑吒', store, config: ENABLED_CFG });
    assert.equal(wwCmd.handled, true);
    assert.ok(wwCmd.publicReply.includes('10a8>=8') && wwCmd.publicReply.includes('成功数：'));

    const dxCmd = handleTrpgCommand({ text: '.dx 8c8+2 侵蚀暴击', sessionKey: gKey, userId: '1001', senderName: '春日恭二', store, config: ENABLED_CFG });
    assert.equal(dxCmd.handled, true);
    assert.ok(dxCmd.publicReply.includes('双重十字 (8c8+2)'));

    const srCmd = handleTrpgCommand({ text: '.rsr 12 矩阵骇入', sessionKey: gKey, userId: '1001', senderName: '黑客V', store, config: ENABLED_CFG });
    assert.equal(srCmd.handled, true);
    assert.ok(srCmd.publicReply.includes('暗影狂奔 (12d6)') && srCmd.publicReply.includes('Hits'));

    // 严禁误触日常英文点号词汇与文件扩展名
    const nonCommands = [
      '.finding', '.helper', '.teamwork', '.buffalo', '.castle',
      '.ssl', '.ssh', '.www', '.ww2', '.dxf', '.dx11', '.rsbuild', '.names', '.setcopying',
    ];
    for (const word of nonCommands) {
      const res = handleTrpgCommand({ text: word, sessionKey: gKey, userId: '1001', store, config: ENABLED_CFG });
      assert.equal(res.handled, false, `${word} must NOT trigger TRPG dice engine`);
    }
  } finally {
    cleanTmpDir(tmpDir);
  }
});

test('Dimension 5: .team party board & batch check, .name/.namednd, .botlist multi-dice anti-collision, and .setcopy 0-Token flavor', async () => {
  const tmpDir = makeTmpDir();
  try {
    const store = createTrpgStore(tmpDir);
    const gId = '850005';
    const gKey = `qq:group:${gId}`;

    // 1. .name / .namednd 随机起名
    const cnNames = handleTrpgCommand({ text: '.name cn 女 4', sessionKey: gKey, userId: '1001', store, config: ENABLED_CFG });
    assert.equal(cnNames.handled, true);
    assert.equal(cnNames.publicReply.split('：')[1].split('、').length, 4);

    const enNames = handleTrpgCommand({ text: '.name en 3', sessionKey: gKey, userId: '1001', store, config: ENABLED_CFG });
    assert.ok(enNames.publicReply.includes('1920s 欧美'));

    const dndNames = handleTrpgCommand({ text: '.namednd 提夫林 女 2', sessionKey: gKey, userId: '1001', store, config: ENABLED_CFG });
    assert.ok(dndNames.publicReply.includes('提夫林♀'));

    // 2. .team 小队组装、状态汇总、随机点名与全队集体检定
    handleTrpgCommand({ text: '.st hp11/12 san64 侦查75', sessionKey: gKey, userId: '1001', senderName: '林默', store, config: ENABLED_CFG });
    handleTrpgCommand({ text: '.st hp9/11 san52 侦查60', sessionKey: gKey, userId: '1002', senderName: '苏晚晴', store, config: ENABLED_CFG });

    const teamAdd = handleTrpgCommand({
      text: '.team add @林默 @苏晚晴',
      sessionKey: gKey,
      userId: '9000',
      senderName: 'KP',
      mentions: [{ userId: '1001', name: '林默' }, { userId: '1002', name: '苏晚晴' }],
      store,
      config: ENABLED_CFG,
    });
    assert.ok(teamAdd.publicReply.includes('共 2 人'));

    const teamBoard = handleTrpgCommand({ text: '.team', sessionKey: gKey, userId: '9000', store, config: ENABLED_CFG });
    assert.ok(teamBoard.publicReply.includes('HP 11/12') && teamBoard.publicReply.includes('SAN 52'));

    const teamPick = handleTrpgCommand({ text: '.team draw', sessionKey: gKey, userId: '9000', store, config: ENABLED_CFG });
    assert.ok(teamPick.publicReply.includes('抽中了：'));

    const teamBatchRa = handleTrpgCommand({ text: '.team ra 侦查', sessionKey: gKey, userId: '9000', store, config: ENABLED_CFG });
    assert.ok(teamBatchRa.publicReply.includes('林默：1d100=') && teamBatchRa.publicReply.includes('苏晚晴：1d100='));

    // 3. .setcopy 0-Token 口癖文案
    handleTrpgCommand({ text: '.setcopy neko', sessionKey: gKey, userId: '1001', store, config: ENABLED_CFG });
    const nekoRa = handleTrpgCommand({ text: '.ra 侦查', sessionKey: gKey, userId: '1001', senderName: '林默', store, config: ENABLED_CFG });
    assert.ok(nekoRa.publicReply.includes('喵'), 'neko 0-Token copy preset should append catgirl flavor tail');

    // 4. .botlist 同群多骰防环 & @其他骰子静默 & @本骰子解包执行（含 Bridge 主链路验证）
    handleTrpgCommand({
      text: '.botlist add @海豹二号',
      sessionKey: gKey,
      userId: '9000',
      mentions: [{ userId: '77777', name: '海豹二号' }],
      store,
      config: ENABLED_CFG,
      isOwner: true,
    });
    assert.equal(store.isBotListed(gKey, '77777'), true);

    // 来自已登记骰娘 77777 的任何指令必须 100% 忽略
    const fromOtherBot = handleTrpgCommand({ text: '.r 1d100', sessionKey: gKey, userId: '77777', store, config: ENABLED_CFG });
    assert.equal(fromOtherBot.handled, false);

    // 玩家 @其他骰子 发 `.bot off` 或 `.jrrp @其他骰子` 时必须静默避让
    const atOtherLead = handleTrpgCommand({
      text: '@海豹二号 .bot off',
      sessionKey: gKey,
      userId: '1001',
      mentions: [{ userId: '77777', name: '海豹二号' }],
      explicitAtSelf: false,
      store,
      config: ENABLED_CFG,
    });
    assert.equal(atOtherLead.handled, false);
    assert.equal(store.isSessionBotMuted(gKey), false, '@other .bot off must NOT mute our bot');

    const atOtherTail = handleTrpgCommand({
      text: '.jrrp @海豹二号',
      sessionKey: gKey,
      userId: '1001',
      mentions: [{ userId: '77777', name: '海豹二号' }],
      explicitAtSelf: false,
      store,
      config: ENABLED_CFG,
    });
    assert.equal(atOtherTail.handled, false);

    // 经由 Bridge 入站主链路发送 `@双子星猫 .r 1d6`（explicitAtSelf=true）应精准解包并响应
    const sent = [];
    const socialV2 = { conversations: new Map(), paused: true };
    const cfg = {
      ownerQQ: '9000',
      allow: { groups: [gId], private: [] },
      socialV2: { trpg: ENABLED_CFG, fastPath: { enabled: false }, smartChime: { autoAsrEnabled: false } },
    };
    const bridgeHandler = createIncomingCommandAndChatHandler({
      ROOT: tmpDir,
      MAX_MEDIA_COUNT: 4,
      MAX_MEDIA_STORE_PER_KEY: 10,
      DSH_CONTROL_TIMEOUT_MS: 2000,
      SILENT_MARKER: '[SILENT]',
      DIRECTION_HINT: '',
      SPACE_SPLIT_HINT: '',
      getCfg: () => cfg,
      getState: () => ({ sessions: {} }),
      getApi: () => ({}),
      getBot: () => null,
      getWechatBot: () => null,
      getDshReady: () => true,
      getCurrentMode: () => 'reserved2',
      getSelfUserId: () => '88888',
      getSelfDisplayName: () => '双子星猫',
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
      trpgStore: store,
      repeatChain: { observe: () => ({ shouldRepeat: false }) },
      factCheckAutoCooldown: new Map(),
      pendingFactCheckPrevCooldown: new Map(),
      pendingFactCheckByKey: new Map(),
      silenceJudge: { evaluateAsync: async () => ({ blocked: false }) },
      convKey: (kind, id) => `qq:${kind}:${id}`,
      matchesPlatformScopedList: () => true,
      modeAllowed: () => true,
      allowed: () => true,
      ignoredSender: () => false,
      isSessionAllowedInCurrentMode: () => true,
      resolveGroupMemberName: async (_gid, qq) => (String(qq) === '77777' ? '海豹二号' : `群员${qq}`),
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
      sendToQQ: async (k, msg) => { sent.push({ k, msg }); return true; },
      lastSendSucceeded: () => true,
      recordSentMessagesV2: () => {},
      appendSocialV2Message: () => ({}),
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
      getSocialV2State: () => ({ recentMessages: [], unread: [] }),
      scheduleWakeV2: () => {},
      appendActivity: () => {},
      log: () => {},
    });

    // @其他骰子 -> 静默
    await bridgeHandler.handleIncoming('group', gId, {
      post_type: 'message',
      message_type: 'group',
      group_id: Number(gId),
      user_id: 1001,
      self_id: 88888,
      message_id: 9101,
      sender: { nickname: '林默' },
      message: [{ type: 'at', data: { qq: '77777' } }, { type: 'text', data: { text: ' .r 1d6' } }],
    }, cfg);
    assert.equal(sent.length, 0);

    // @双子星猫 -> 正常响应
    await bridgeHandler.handleIncoming('group', gId, {
      post_type: 'message',
      message_type: 'group',
      group_id: Number(gId),
      user_id: 1001,
      self_id: 88888,
      message_id: 9102,
      sender: { nickname: '林默' },
      message: [{ type: 'at', data: { qq: '88888' } }, { type: 'text', data: { text: ' .r 1d6' } }],
    }, cfg);
    assert.equal(sent.length, 1);
    assert.ok(sent[0].msg.includes('1d6'));
  } finally {
    cleanTmpDir(tmpDir);
  }
});

test('Dimension 6: Admin & Agent HTTP routes (/api/trpg/docs*, /api/trpg/sheets/import, find_rule/team_list) + UI static check', async () => {
  const tmpDir = makeTmpDir();
  try {
    const store = createTrpgStore(tmpDir);
    const gKey = 'qq:group:850006';
    const cardUpdates = [];
    store.setSnMode(gKey, '3001', 'coc');

    const handleRoute = createTrpgRoutes({
      ROOT: tmpDir,
      cfg: { socialV2: { trpg: ENABLED_CFG } },
      trpgStore: store,
      currentMode: 'reserved2',
      readConfigObject: () => ({}),
      atomicWriteJson: () => {},
      agentTokenOk: (k, tok) => k === gKey && tok === 'agent-ok',
      v2ToolEnabled: () => true,
      v2SessionAllowed: () => true,
      getBot: () => ({
        async setGroupCard(gid, uid, card) { cardUpdates.push({ gid, uid, card }); },
      }),
    });

    const invoke = async (method, pathAndQuery, body = null, headers = {}) => {
      let status = 200;
      let payload = null;
      const qIdx = pathAndQuery.indexOf('?');
      const pathname = qIdx >= 0 ? pathAndQuery.slice(0, qIdx) : pathAndQuery;
      const searchParams = new URLSearchParams(qIdx >= 0 ? pathAndQuery.slice(qIdx + 1) : '');
      const matched = await handleRoute(
        { method, headers },
        {},
        { pathname, searchParams },
        {
          readBody: async () => body || {},
          sendJson: (obj, code = 200) => { status = code; payload = obj; },
        },
      );
      return { matched, status, payload };
    };

    // 1. Agent token 访问控制台词典与导卡接口必须 403
    assert.equal((await invoke('GET', '/api/trpg/docs', null, { 'x-agent-token': 'agent-ok' })).status, 403);
    assert.equal((await invoke('POST', '/api/trpg/sheets/import', {}, { 'x-agent-token': 'agent-ok' })).status, 403);

    // 2. 词典上传、检索、删除闭环
    const upDoc = await invoke('POST', '/api/trpg/docs/upload', {
      fileName: 'test-pack.json',
      content: JSON.stringify({ 深潜者之鳞: '接触者需立即进行 0/1d4 理智检定。' }),
    });
    assert.equal(upDoc.status, 200);
    assert.equal(upDoc.payload.pack.entryCount, 1);

    const searchDoc = await invoke('GET', '/api/trpg/docs/search?q=' + encodeURIComponent('深潜者之鳞'));
    assert.equal(searchDoc.status, 200);
    assert.equal(searchDoc.payload.hits[0].title, '深潜者之鳞');

    const delDoc = await invoke('POST', '/api/trpg/docs/delete', { id: 'test-pack.json' });
    assert.equal(delDoc.status, 200);
    assert.equal(delDoc.payload.deleted, true);

    // 3. 控制台粘贴 .st 录卡串与 JSON 导入人物卡并自动触发 setGroupCard
    const impSt = await invoke('POST', '/api/trpg/sheets/import', {
      sessionKey: gKey,
      userId: '3001',
      playerName: '记者沈青',
      asPcCard: true,
      content: '.st 力量55 敏捷70 侦查80 hp11/11 san65 &相机闪光=1d4',
    });
    assert.equal(impSt.status, 200);
    assert.equal(impSt.payload.importedMacroCount, 1);
    assert.equal(cardUpdates.length, 1);
    assert.equal(cardUpdates[0].card, '记者沈青 HP11/11 SAN65 DEX70');

    const impJson = await invoke('POST', '/api/trpg/sheets/import', {
      sessionKey: gKey,
      userId: '3002',
      asPcCard: false,
      content: JSON.stringify({ name: '医生陆川', attrs: { hp: 10, san: 70, 医学: 75 }, macros: { 手术刀: '1d4+db' } }),
    });
    assert.equal(impJson.status, 200);
    assert.equal(store.getSheet(gKey, '3002').macros['手术刀'], '1d4+db');

    // 4. Agent KP 调用 find_rule 与 team_list
    store.addTeamMember(gKey, { userId: '3001', name: '记者沈青' });
    const agentRule = await invoke('POST', '/api/socialV2/trpg/sheet', {
      key: gKey,
      token: 'agent-ok',
      action: 'find_rule',
      query: '精神分析',
    });
    assert.equal(agentRule.status, 200);
    assert.ok(agentRule.payload.hits[0].title.includes('精神分析'));

    const agentTeam = await invoke('POST', '/api/socialV2/trpg/sheet', {
      key: gKey,
      token: 'agent-ok',
      action: 'team_list',
    });
    assert.equal(agentTeam.status, 200);
    assert.equal(agentTeam.payload.members.length, 1);
    assert.equal(agentTeam.payload.members[0].sheet.attrs.hp, 11);

    // 5. 控制台 HTML 零彩色位图 Emoji 静态门禁
    const htmlPartial = fs.readFileSync(path.join(REPO_ROOT, 'public', 'partials', '07-social-engine.html'), 'utf8');
    const trpgIdx = htmlPartial.indexOf('id="section-v2-trpg"');
    const ttIdx = htmlPartial.indexOf('id="section-v2-tabletop"');
    assert.ok(trpgIdx > 0 && ttIdx > trpgIdx);
    const trpgSectionHtml = htmlPartial.slice(trpgIdx, ttIdx);
    assert.equal(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(trpgSectionHtml), false, '#section-v2-trpg HTML must not contain colored bitmap emojis');
    assert.ok(trpgSectionHtml.includes('v2TrpgCopyPreset'));
    assert.ok(trpgSectionHtml.includes('v2TrpgDocsDetails'));
    assert.ok(trpgSectionHtml.includes('v2TrpgLogPreviewBox'));
    assert.ok(trpgSectionHtml.includes('v2TrpgImportBtn'));
  } finally {
    cleanTmpDir(tmpDir);
  }
});
