import { fileURLToPath as __shimFileUrl } from 'node:url';
import { dirname as __shimDir, resolve as __shimResolve } from 'node:path';
import { installSplitSourceTestShim as __installSplitShim } from './helpers/split-source-test-shim.mjs';
__installSplitShim(__shimResolve(__shimDir(__shimFileUrl(import.meta.url)), '..'));
import { assembleConsoleTemplate } from '../src/console-template-assembler.js';
// MaiBot 风格六级好感度系统（-20 ~ 100）、高好感阻尼防崩、条目锁定与路由/MCP 接线离线单测。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { readBridgeSourceTree } from './helpers/read-bridge-source.mjs';
import {
  AFFECTION_STAGES,
  DEFAULT_AFFECTION_CONFIG,
  computeAffectionBarPercent,
  computeAntiSpamMultiplier,
  computeDampedAffectionDelta,
  computeInactivityDecay,
  computeMoodMultiplier,
  computeStreakBonus,
  formatMultiDimAffectionPrompt,
  normalizeAffectionConfig,
  resolveActiveEmotionImprint,
  resolveAffectionStage,
  resolveCompositeRelationshipProfile,
  roundAffectionScore,
  roundDimensionScore,
} from '../src/affection-system.js';
import { EventEmitter } from 'node:events';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import { createMemoryV2Routes } from '../src/routes/memory-v2.js';
import { executeAgyCliPrintTurn } from '../src/agy-client.js';

test('affection-system: 六级关系划分 (-20~100：不喜/正常/熟悉/亲近/亲密/思慕) 与边界夹紧', () => {
  assert.equal(AFFECTION_STAGES.length, 6);
  assert.deepEqual(AFFECTION_STAGES.map((s) => s.label), ['不喜', '正常', '熟悉', '亲近', '亲密', '思慕']);

  assert.equal(roundAffectionScore(-99), -20);
  assert.equal(roundAffectionScore(999), 100);
  assert.equal(computeAffectionBarPercent(-20), 0);
  assert.equal(computeAffectionBarPercent(40), 50);
  assert.equal(computeAffectionBarPercent(100), 100);

  assert.equal(resolveAffectionStage(-20).label, '不喜');
  assert.equal(resolveAffectionStage(-0.5).label, '不喜');
  assert.equal(resolveAffectionStage(0).label, '正常');
  assert.equal(resolveAffectionStage(19.9).label, '正常');
  assert.equal(resolveAffectionStage(20).label, '熟悉');
  assert.equal(resolveAffectionStage(39.9).label, '熟悉');
  assert.equal(resolveAffectionStage(40).label, '亲近');
  assert.equal(resolveAffectionStage(59.9).label, '亲近');
  assert.equal(resolveAffectionStage(60).label, '亲密');
  assert.equal(resolveAffectionStage(79.9).label, '亲密');
  assert.equal(resolveAffectionStage(80).label, '思慕');
  assert.equal(resolveAffectionStage(100).label, '思慕');
});

test('affection-system: 高好感阶梯负向阻尼、熟人善意斗嘴免伤与同日负面螺旋防崩', () => {
  const cfg = normalizeAffectionConfig({
    highDamperThreshold: 40,
    highDamperMultiplier: 0.5,
    negativeSpiralLimit: 2,
    negativeSpiralDecay: 0.5,
    dailyMaxDrop: 12,
  });

  // 1) 普通阶段 (15分「正常」) 受 -6 负面评价：无高好感阻尼，原样扣 6 分 -> 9 分
  const hitNormal = computeDampedAffectionDelta({ currentScore: 15, rawDelta: -6, config: cfg });
  assert.equal(hitNormal.appliedDelta, -6);
  assert.equal(hitNormal.afterScore, 9);
  assert.equal(hitNormal.damped, false);

  // 2) 亲近阶段 (48分) 受 -6 负面评价：乘以 0.5 阻尼 -> 仅扣 -3 分 -> 45 分
  const hitClose = computeDampedAffectionDelta({ currentScore: 48, rawDelta: -6, config: cfg });
  assert.equal(hitClose.appliedDelta, -3);
  assert.equal(hitClose.afterScore, 45);
  assert.equal(hitClose.damped, true);

  // 3) 亲密阶段 (68分) 与 思慕阶段 (88分) 承受更大缓冲
  const hitIntimate = computeDampedAffectionDelta({ currentScore: 68, rawDelta: -6, config: cfg });
  assert.ok(Math.abs(hitIntimate.appliedDelta) < 2.5);
  const hitYearning = computeDampedAffectionDelta({ currentScore: 88, rawDelta: -6, config: cfg });
  assert.equal(hitYearning.appliedDelta, -1.5);
  assert.equal(hitYearning.afterScore, 86.5);

  // 4) 熟人善意玩梗/日常斗嘴 (isFriendlyBanter=true)：熟悉阶段最多扣 0.5，亲密/思慕免伤 (0)
  const banterFamiliar = computeDampedAffectionDelta({
    currentScore: 28,
    rawDelta: -5,
    isFriendlyBanter: true,
    config: cfg,
  });
  assert.equal(banterFamiliar.appliedDelta, -0.5);

  const banterIntimate = computeDampedAffectionDelta({
    currentScore: 72,
    rawDelta: -5,
    isFriendlyBanter: true,
    config: cfg,
  });
  assert.equal(banterIntimate.appliedDelta, 0);

  // 5) 同日负面螺旋阻尼 + 单日最大扣分封顶 (dailyMaxDrop = 12)
  const spiralHit = computeDampedAffectionDelta({
    currentScore: 18,
    rawDelta: -6,
    dailyNegativeCount: 3, // 已超 negativeSpiralLimit=2 两步 -> ×0.25
    dailyNegativeDropUsed: 10,
    config: cfg,
  });
  assert.equal(spiralHit.appliedDelta, -1.5);

  const cappedHit = computeDampedAffectionDelta({
    currentScore: 18,
    rawDelta: -8,
    dailyNegativeCount: 0,
    dailyNegativeDropUsed: 11.2, // 当日仅剩 0.8 可扣空间
    config: cfg,
  });
  assert.equal(cappedHit.appliedDelta, -0.8);
});

test('memory-sqlite + routes: 好感度手动改分、条目锁定保护、被动升温封顶、态度注入与 AI 评估路由', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-affection-test-'));
  const mem = createSqliteMemoryEngine({ stateDir: tmpDir, affectionConfig: DEFAULT_AFFECTION_CONFIG });
  try {
    const now = Date.now();

    // 1) 被动日常互动升温最高停在 passiveWarmupCap (默认 24「熟悉」门槛)，绝不刷屏冲到 100
    for (let i = 0; i < 20; i += 1) {
      mem.recordEvent({
        scope: 'group:3001',
        groupId: '3001',
        userId: '66001',
        nickname: '话痨阿伟',
        text: `测试刷屏消息第 ${i} 条`,
        isSelf: false,
        isDirectToBot: true,
        ts: now + i * 100,
      });
    }
    const pWarm = mem.getMemberDetail({ groupId: '3001', userId: '66001' }).profile;
    assert.equal(pWarm.affinity, 24);
    assert.equal(pWarm.affinityStage.label, '熟悉');

    // 2) 通过 LLM 动态加分突破被动上限进入「亲密 / 思慕」，并验证高好感阻尼账本记录
    const up1 = mem.applyAffectionDelta({
      groupId: '3001',
      userId: '66001',
      delta: 6,
      reason: '深夜耐心帮忙排查代码 Bug',
      nowMs: now + 5000,
    });
    assert.equal(up1.ok, true);
    assert.equal(up1.afterScore, 30);

    // 管理员手动设置到 85（思慕）
    const setHigh = mem.setMemberAffection({
      groupId: '3001',
      userId: '66001',
      nickname: '话痨阿伟',
      affinity: 85,
      note: '老搭子',
      nowMs: now + 6000,
    });
    assert.equal(setHigh.ok, true);
    assert.equal(setHigh.afterScore, 85);
    assert.equal(setHigh.stage.label, '思慕');

    // 85 分「思慕」下偶发 -6 摩擦：阻尼保护仅扣 -1.5 -> 83.5
    const dampedDrop = mem.applyAffectionDelta({
      groupId: '3001',
      userId: '66001',
      delta: -6,
      reason: '打游戏抢人头拌嘴',
      nowMs: now + 7000,
    });
    assert.equal(dampedDrop.ok, true);
    assert.equal(dampedDrop.damped, true);
    assert.equal(dampedDrop.appliedDelta, -1.5);
    assert.equal(dampedDrop.afterScore, 83.5);

    // 3) 锁定条目后：LLM 自动加减与日常刷屏均不得改动分值
    mem.setMemberAffection({
      groupId: '3001',
      userId: '66001',
      locked: true,
      nowMs: now + 8000,
    });
    const blockedByLock = mem.applyAffectionDelta({
      groupId: '3001',
      userId: '66001',
      delta: -8,
      reason: '试图扣分',
      nowMs: now + 9000,
    });
    assert.equal(blockedByLock.ok, false);
    assert.equal(blockedByLock.locked, true);
    assert.equal(mem.getMemberDetail({ groupId: '3001', userId: '66001' }).profile.affinity, 83.5);

    // 4) 负好感「不喜」(-12) 不会被普通发消息洗白，且 Prompt 注入明确带「不喜」冷淡态度提示
    mem.setMemberAffection({
      groupId: '3001',
      userId: '66002',
      nickname: '杠精路人',
      affinity: -12,
      locked: false,
      nowMs: now + 10000,
    });
    mem.recordEvent({
      scope: 'group:3001',
      groupId: '3001',
      userId: '66002',
      nickname: '杠精路人',
      text: '喂喂喂理我一下',
      isSelf: false,
      isDirectToBot: true,
      ts: now + 11000,
    });
    assert.equal(mem.getMemberDetail({ groupId: '3001', userId: '66002' }).profile.affinity, -12);

    const dislikePrompt = mem.buildPromptInjection({
      scope: 'group:3001',
      query: '理我一下',
      speakerId: '66002',
    });
    assert.match(dislikePrompt, /不喜/);
    assert.match(dislikePrompt, /-12/);
    assert.match(dislikePrompt, /距离感/);

    // 5) 隐藏 QQ 号模式下按群友昵称反查真实数字 UID 调整好感
    const byNick = mem.applyAffectionDelta({
      groupId: '3001',
      nickname: '杠精路人',
      delta: 4,
      reason: '诚恳道歉缓和气氛',
      nowMs: now + 12000,
    });
    assert.equal(byNick.ok, true);
    assert.equal(byNick.userId, '66002');
    assert.equal(byNick.afterScore, -8);

    // 6) WebUI 路由测试 (/api/memory-v2/affection, /set, /eval, /config)
    const cfgObj = { allow: { groups: ['3001'] }, socialV2: { affection: { ...DEFAULT_AFFECTION_CONFIG } } };
    const handle = createMemoryV2Routes({
      getCfg: () => cfgObj,
      ROOT: tmpDir,
      readConfigObject: () => ({}),
      atomicWriteJson: (fp, d) => fs.writeFileSync(fp, JSON.stringify(d), 'utf8'),
      botPermissions: { getConfig: () => ({}), updateConfig: (x) => x },
      silenceJudge: { getStats: () => ({}), getConfig: () => ({}), updateConfig: (x) => x },
      sqliteMemory: mem,
      semanticAux: {
        evaluateAffectionWithLlm: async () => ({ delta: 3.5, isFriendlyBanter: false, reason: '真诚致谢并分享零食' }),
      },
      getMemContactsCached: async () => ({ friends: [], friendMap: new Map(), groupMap: new Map([['3001', '测试群']]) }),
      sanitizeDisplayName: (s) => String(s || '').trim(),
      getRoleName: () => '哈基米',
    });

    let ovResp = null;
    await handle({ method: 'GET', headers: {} }, {}, new URL('http://127.0.0.1:3120/api/memory-v2/affection'), {
      readBody: async () => ({}),
      sendJson: (o) => { ovResp = o; },
    });
    assert.equal(ovResp?.ok, true);
    assert.equal(ovResp?.stageCounts?.yearning, 1);
    assert.equal(ovResp?.stageCounts?.dislike, 1);
    assert.equal(ovResp?.stageCounts?.locked, 1);

    // 已锁定成员调用 /eval 应返回 409 locked
    let lockedEvalCode = 200;
    await handle({ method: 'POST', headers: {} }, {}, new URL('http://127.0.0.1:3120/api/memory-v2/affection/eval'), {
      readBody: async () => ({ groupId: '3001', userId: '66001' }),
      sendJson: (_o, code = 200) => { lockedEvalCode = code; },
    });
    assert.equal(lockedEvalCode, 409);

    // 未锁定成员调用 /eval 成功加 3.5 分 (-8 -> -4.5)
    let okEval = null;
    await handle({ method: 'POST', headers: {} }, {}, new URL('http://127.0.0.1:3120/api/memory-v2/affection/eval'), {
      readBody: async () => ({ groupId: '3001', userId: '66002' }),
      sendJson: (o) => { okEval = o; },
    });
    assert.equal(okEval?.ok, true);
    assert.equal(okEval?.result?.afterScore, -4.5);
  } finally {
    mem.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});

test('MCP, bridge & WebUI affection wiring completeness', () => {
  const mcpSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'mcp-onebot-safe.js'), 'utf8');
  const bridgeSrc = readBridgeSourceTree(process.cwd());
  const htmlSrc = assembleConsoleTemplate(path.join(process.cwd(), 'public', 'console.html'));
  const memViewSrc = (fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'memory.js'), 'utf8') + '\n' + fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'memory-starmap.js'), 'utf8'));
  assert.match(mcpSrc, /'qq_adjust_affection'/);
  assert.match(mcpSrc, /affectionDelta:/);
  assert.match(bridgeSrc, /六级好感度\(-20~100\)/);
  assert.match(bridgeSrc, /executeAgyCliPrintTurn/);
  assert.match(bridgeSrc, /cfg\.updater\?\.notifyOwnerQQ !== true/);
  assert.match(htmlSrc, /id="memPaneAffection"/);
  assert.match(memViewSrc, /loadMemAffectionTab/);
});

test('executeAgyCliPrintTurn: Linux/无桌面端 agy-cli --print 单轮语义调用兼容测试', async () => {
  const spawned = [];
  const mockSpawn = (bin, args, opts) => {
    spawned.push({ bin, args, opts });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.stderr = new EventEmitter();
    child.stderr.setEncoding = () => {};
    child.kill = () => {};
    queueMicrotask(() => {
      child.stdout.emit('data', JSON.stringify({ event: 'init', init: { conversation_id: 'conv_cli_1' } }) + '\n');
      child.stdout.emit('data', JSON.stringify({ event: 'step_update', step_update: { step_index: 0, text_delta: '{"delta":2,' } }) + '\n');
      child.stdout.emit('data', JSON.stringify({
        event: 'result',
        result: { status: 'SUCCESS', conversation_id: 'conv_cli_1', response: '{"delta":2,"reason":"ok"}' },
      }) + '\n');
      child.emit('close', 0);
    });
    return child;
  };

  const out = await executeAgyCliPrintTurn({
    binaryPath: '/usr/local/bin/agy',
    workspaceDir: os.tmpdir(),
    model: 'gemini-4-hydrogen-low',
    promptText: '测试单轮画像整理',
    timeoutMs: 20000,
    spawnImpl: mockSpawn,
  });

  assert.equal(out.conversationId, 'conv_cli_1');
  assert.equal(out.response, '{"delta":2,"reason":"ok"}');
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].bin, '/usr/local/bin/agy');
  assert.ok(spawned[0].args.includes('--print=测试单轮画像整理'));
});

test('affection-system 3D: 复合关系姿态、心境乘数、防刷递减、连续天数、半衰期烙印与时间衰减', () => {
  assert.equal(roundDimensionScore(120), 100);
  assert.equal(roundDimensionScore(-5), 0);
  assert.equal(resolveCompositeRelationshipProfile({ affinity: 82, trust: 72, intimacy: 68 }).label, '灵魂搭子');
  assert.equal(resolveCompositeRelationshipProfile({ affinity: 82, trust: 20, intimacy: 30 }).label, '专属偏爱');
  assert.equal(resolveCompositeRelationshipProfile({ affinity: 55, trust: 58, intimacy: 30 }).label, '信赖挚友');
  assert.equal(resolveCompositeRelationshipProfile({ affinity: 42, trust: 15, intimacy: 20 }).label, '热闹损友');
  assert.equal(resolveCompositeRelationshipProfile({ affinity: -10, trust: 45, intimacy: 10 }).label, '别扭疏离');
  assert.equal(resolveCompositeRelationshipProfile({ affinity: -10, trust: 10, intimacy: 10 }).label, '戒备不喜');

  // 心境乘数：低落时正向安慰 1.25x，好心情时负向缓冲 0.85x，常态 1x
  assert.equal(computeMoodMultiplier({ rawDelta: 4, moodValence: -30 }).multiplier, 1.25);
  assert.equal(computeMoodMultiplier({ rawDelta: -4, moodValence: 40 }).multiplier, 0.85);
  assert.equal(computeMoodMultiplier({ rawDelta: 4, moodValence: 0 }).multiplier, 1);

  // 同日刷屏递减：前4次全额，第5次 0.6x，第9次 0.3x
  assert.equal(computeAntiSpamMultiplier({ rawDelta: 2, dailyPositiveCount: 3 }).multiplier, 1);
  assert.equal(computeAntiSpamMultiplier({ rawDelta: 2, dailyPositiveCount: 4 }).multiplier, 0.6);
  assert.equal(computeAntiSpamMultiplier({ rawDelta: 2, dailyPositiveCount: 8 }).multiplier, 0.3);

  // 跨天连续陪伴奖励
  assert.equal(computeStreakBonus({ streakDays: 3, isNewDay: false }), 0);
  assert.equal(computeStreakBonus({ streakDays: 3, isNewDay: true }), 0.3);
  assert.equal(computeStreakBonus({ streakDays: 7, isNewDay: true }), 0.6);
  assert.equal(computeStreakBonus({ streakDays: 14, isNewDay: true }), 1.0);

  // 时间衰减（超宽限期后温和衰减，信任度由上层保留永不衰减，已锁定不衰减）
  const now = 1_760_000_000_000;
  const withinGrace = computeInactivityDecay({
    affinity: 50,
    intimacy: 40,
    lastInteractionAt: now - 5 * 24 * 3600_000,
    nowMs: now,
  });
  assert.equal(withinGrace.decayed, false);

  const after17d = computeInactivityDecay({
    affinity: 50,
    intimacy: 40,
    lastInteractionAt: now - 17 * 24 * 3600_000,
    nowMs: now,
  });
  assert.equal(after17d.decayed, true);
  assert.ok(after17d.afterAffinity < 50 && after17d.afterAffinity >= 20);
  assert.ok(after17d.afterIntimacy < 40);

  const lockedNoDecay = computeInactivityDecay({
    affinity: 50,
    intimacy: 40,
    lastInteractionAt: now - 30 * 24 * 3600_000,
    nowMs: now,
    locked: true,
  });
  assert.equal(lockedNoDecay.decayed, false);

  // 半衰期情绪印记与多维 Prompt 组装
  const impJson = JSON.stringify({ tag: 'warm', label: '深夜送来热奶茶很暖心', strength: 0.9, halfLifeHours: 24, createdAt: now });
  assert.equal(resolveActiveEmotionImprint(impJson, now + 12 * 3600_000)?.label, '深夜送来热奶茶很暖心');
  assert.equal(resolveActiveEmotionImprint(impJson, now + 96 * 3600_000), null);

  const line = formatMultiDimAffectionPrompt({
    affinity: 78,
    trust: 68,
    intimacy: 70,
    imprint: impJson,
    milestones: [{ text: '一起通宵修好线上故障', createdAt: now }],
    streakDays: 5,
    nowMs: now,
  });
  assert.match(line, /信任:68/);
  assert.match(line, /亲密:70/);
  assert.match(line, /连伴:5天/);
  assert.match(line, /深夜送来热奶茶很暖心/);
  assert.match(line, /一起通宵修好线上故障/);
});

test('memory-sqlite 3D & ownerQQ 合并：管理员私聊/群聊双向合并、非管理员严格隔离、情绪烙印与衰减', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-aff-3d-'));
  let ownerQq = '';
  let currentMood = { valence: -30, arousal: 10 };
  const mem = createSqliteMemoryEngine({
    stateDir: tmpDir,
    getOwnerQq: () => ownerQq,
    getMoodState: () => currentMood,
    affectionConfig: { ...DEFAULT_AFFECTION_CONFIG, mergeAllUserAffection: false },
  });
  try {
    const now = Date.now();
    // 1) 先以普通身份分别在私聊与两个群建立不同分数，然后设置 ownerQq 并手动/热同步触发合并
    mem.setMemberAffection({ groupId: 'private', userId: '999001', nickname: '管理员本尊', affinity: 62, trust: 70, intimacy: 55, note: '私聊备注', nowMs: now });
    mem.setMemberAffection({ groupId: '1001', userId: '999001', nickname: '管理员本尊', affinity: 28, trust: 30, intimacy: 20, nowMs: now + 100 });
    mem.setMemberAffection({ groupId: '1002', userId: '999001', nickname: '管理员本尊', affinity: 15, trust: 40, intimacy: 64, nowMs: now + 200 });

    // 同时存在一位非管理员在两个群互动，绝不能串通
    mem.setMemberAffection({ groupId: '1001', userId: '888002', nickname: '路人乙', affinity: 45, trust: 50, intimacy: 35, nowMs: now + 300 });
    mem.setMemberAffection({ groupId: '1002', userId: '888002', nickname: '路人乙', affinity: 5, trust: 5, intimacy: 5, nowMs: now + 400 });

    ownerQq = '999001';
    const mergeRes = mem.mergeOwnerAffectionNow();
    assert.equal(mergeRes.ok, true);
    assert.equal(mergeRes.affinity, 62);
    assert.equal(mergeRes.trust, 70);
    assert.equal(mergeRes.intimacy, 64);

    // 验证管理员私聊与所有群均已同步为 62 / 70 / 64，且带 isOwnerMerged
    const detPriv = mem.getMemberDetail({ groupId: 'private', userId: '999001' });
    const detG1 = mem.getMemberDetail({ groupId: '1001', userId: '999001' });
    const detG2 = mem.getMemberDetail({ groupId: '1002', userId: '999001' });
    assert.equal(detPriv.profile.affinity, 62);
    assert.equal(detG1.profile.affinity, 62);
    assert.equal(detG2.profile.affinity, 62);
    assert.equal(detG1.profile.trust, 70);
    assert.equal(detG2.profile.intimacy, 64);
    assert.equal(detG1.profile.isOwnerMerged, true);

    // 非管理员依然严格分群隔离
    assert.equal(mem.getMemberDetail({ groupId: '1001', userId: '888002' }).profile.affinity, 45);
    assert.equal(mem.getMemberDetail({ groupId: '1002', userId: '888002' }).profile.affinity, 5);
    assert.equal(mem.getMemberDetail({ groupId: '1001', userId: '888002' }).profile.isOwnerMerged, false);

    // 2) 在 1001 群触发一次带三维变化、情绪烙印和里程碑的评价（心情 valence=-30 -> 正向触发 1.25x），检查私聊与 1002 群同步
    const dRes = mem.applyAffectionDelta({
      groupId: '1001',
      userId: '999001',
      delta: 4,
      trustDelta: 3,
      intimacyDelta: 4,
      emotionTag: 'touched',
      emotionLabel: '低谷时一直耐心陪着',
      milestone: '一起撑过最难的夜晚',
      reason: '温柔陪伴',
      nowMs: now + 1000,
    });
    assert.equal(dRes.ok, true);
    assert.equal(dRes.appliedDelta, 4); // 4 * 1.25 (心境) * 0.8 (高位>=60升温平缓) = 4
    assert.match(dRes.damperNote, /心情低落被暖到/);
    assert.equal(dRes.afterScore, 66);
    assert.equal(mem.getMemberDetail({ groupId: 'private', userId: '999001' }).profile.affinity, 66);
    assert.equal(mem.getMemberDetail({ groupId: '1002', userId: '999001' }).profile.trust, 73);
    assert.equal(mem.getMemberDetail({ groupId: '1002', userId: '999001' }).profile.intimacy, 68);
    assert.equal(mem.getMemberDetail({ groupId: '1002', userId: '999001' }).profile.activeImprint?.label, '低谷时一直耐心陪着');
    assert.ok(mem.getMemberDetail({ groupId: 'private', userId: '999001' }).profile.milestones.some((m) => m.text === '一起撑过最难的夜晚'));

    // 3) 清除情绪烙印并同步到管理员全作用域
    mem.setMemberAffection({ groupId: 'private', userId: '999001', clearImprint: true, nowMs: now + 2000 });
    assert.equal(mem.getMemberDetail({ groupId: '1001', userId: '999001' }).profile.activeImprint, null);

    // 4) 同日高频刷屏第 5 次正反馈应触发 0.6x 递减
    currentMood = { valence: 0, arousal: 0 };
    for (let i = 0; i < 3; i += 1) {
      mem.applyAffectionDelta({ groupId: '1001', userId: '888002', delta: 2, reason: `正常夸夸#${i}`, nowMs: now + 3000 + i * 10 });
    }
    // 此前 888002 今日尚未正向加分，前面 3 次后 count=3；第 4 次仍 1.0x，第 5 次起触发 0.6x
    const fourth = mem.applyAffectionDelta({ groupId: '1001', userId: '888002', delta: 2, reason: '第4次正反馈', nowMs: now + 3100 });
    assert.equal(fourth.appliedDelta, 2);
    const fifth = mem.applyAffectionDelta({ groupId: '1001', userId: '888002', delta: 2, reason: '第5次刷屏正反馈', nowMs: now + 3200 });
    assert.equal(fifth.appliedDelta, 1.2);
    assert.match(fifth.damperNote, /递减|平缓/);

    // 5) 超过宽限期（20天后）普通人触发温柔衰减，信任度保留不掉
    const trustBeforeDecay = mem.getMemberDetail({ groupId: '1001', userId: '888002' }).profile.trust;
    const affBeforeDecay = mem.getMemberDetail({ groupId: '1001', userId: '888002' }).profile.affinity;
    mem.recordEvent({
      scope: 'group:1001',
      groupId: '1001',
      userId: '888002',
      nickname: '路人乙',
      text: '好久不见回来冒泡',
      isSelf: false,
      isDirectToBot: false,
      ts: now + 20 * 24 * 3600_000,
    });
    const afterReturn = mem.getMemberDetail({ groupId: '1001', userId: '888002' }).profile;
    assert.ok(afterReturn.affinity < affBeforeDecay);
    assert.equal(afterReturn.trust, trustBeforeDecay);

    // 6) Prompt 注入包含多维好感摘要
    const promptBlock = mem.buildPromptInjection({ scope: 'group:1002', query: '晚安', speakerId: '999001' });
    assert.match(promptBlock, /信任:73/);
    assert.match(promptBlock, /亲密:68/);
    assert.match(promptBlock, /一起撑过最难的夜晚/);

    // 7) 额外校验 3D UI/路由接线完整性
    const mcpSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'mcp-onebot-safe.js'), 'utf8');
    const htmlSrc = assembleConsoleTemplate(path.join(process.cwd(), 'public', 'console.html'));
    const memViewSrc = (fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'memory.js'), 'utf8') + '\n' + fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'memory-starmap.js'), 'utf8'));
    const adminSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'routes', 'console-admin.js'), 'utf8');
    assert.match(mcpSrc, /affectionTrustDelta/);
    assert.match(mcpSrc, /affectionIntimacyDelta/);
    assert.match(htmlSrc, /affCfgMergeOwner/);
    assert.match(htmlSrc, /affCfgMergeAllUsers/);
    assert.match(htmlSrc, /affCfgMoodLink/);
    assert.match(memViewSrc, /memEditTrustInput/);
    assert.match(memViewSrc, /memClearImprintBtn/);
    assert.match(adminSrc, /mergeOwnerAffectionNow/);
  } finally {
    mem.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});

test('memory-sqlite 默认全员跨私聊/群聊合并好感：普通群友按账号互通、新群发言无缝继承、名称兜底不串通', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-aff-allmerge-'));
  const mem = createSqliteMemoryEngine({
    stateDir: tmpDir,
    getOwnerQq: () => '999001',
    affectionConfig: { ...DEFAULT_AFFECTION_CONFIG },
  });
  try {
    const now = Date.now();
    // 1) 模拟升级前普通群友 777001 在私聊与两个群各有独立旧分，随后启用 mergeAllUserAffection 并执行 mergeAllUsersAffectionNow 对齐
    mem.setAffectionConfig({ mergeAllUserAffection: false });
    mem.setMemberAffection({ groupId: 'private', userId: '777001', nickname: '普通群友甲', affinity: 58, trust: 65, intimacy: 40, note: '私聊老熟人', nowMs: now });
    mem.setMemberAffection({ groupId: '1001', userId: '777001', nickname: '普通群友甲', affinity: 18, trust: 20, intimacy: 52, nowMs: now + 100 });
    mem.setMemberAffection({ groupId: '1002', userId: '777001', nickname: '普通群友甲', affinity: 10, trust: 15, intimacy: 12, nowMs: now + 200 });
    mem.setAffectionConfig({ mergeAllUserAffection: true });

    const mergeAllRes = mem.mergeAllUsersAffectionNow();
    assert.equal(mergeAllRes.ok, true);
    assert.ok(mergeAllRes.mergedUsers >= 1);

    const detPriv = mem.getMemberDetail({ groupId: 'private', userId: '777001' });
    const detG1 = mem.getMemberDetail({ groupId: '1001', userId: '777001' });
    const detG2 = mem.getMemberDetail({ groupId: '1002', userId: '777001' });
    assert.equal(detPriv.profile.affinity, 58);
    assert.equal(detG1.profile.affinity, 58);
    assert.equal(detG2.profile.affinity, 58);
    assert.equal(detG2.profile.trust, 65);
    assert.equal(detG1.profile.intimacy, 52);
    assert.equal(detG1.profile.isAffectionMerged, true);
    assert.equal(detG1.profile.isOwnerMerged, false);

    // 2) 在 1001 群动态加分/信任/亲密/情绪烙印/里程碑，私聊与 1002 群实时同步
    const dRes = mem.applyAffectionDelta({
      groupId: '1001',
      userId: '777001',
      delta: 4,
      trustDelta: 3,
      intimacyDelta: 2,
      emotionTag: 'happy',
      emotionLabel: '一起开黑超开心',
      milestone: '群内并肩五杀',
      reason: '开黑默契配合',
      nowMs: now + 1000,
    });
    assert.equal(dRes.ok, true);
    assert.equal(dRes.isAffectionMerged, true);
    assert.equal(mem.getMemberDetail({ groupId: 'private', userId: '777001' }).profile.affinity, dRes.afterScore);
    assert.equal(mem.getMemberDetail({ groupId: '1002', userId: '777001' }).profile.trust, 68);
    assert.equal(mem.getMemberDetail({ groupId: 'private', userId: '777001' }).profile.activeImprint?.label, '一起开黑超开心');
    assert.ok(mem.getMemberDetail({ groupId: 'private', userId: '777001' }).profile.milestones.some((m) => m.text === '群内并肩五杀'));

    // 3) 777001 首次在全新群 1003 发一条消息（recordEvent），必须完整继承好感/信任/烙印/里程碑，不能归零覆写
    mem.recordEvent({
      scope: 'group:1003',
      groupId: '1003',
      userId: '777001',
      nickname: '普通群友甲',
      text: '我也在这个新群里呀哈哈哈哈',
      isSelf: false,
      isDirectToBot: false,
      ts: now + 2000,
    });
    const detG3 = mem.getMemberDetail({ groupId: '1003', userId: '777001' });
    assert.equal(detG3.profile.affinity, dRes.afterScore);
    assert.equal(detG3.profile.trust, 68);
    assert.equal(detG3.profile.activeImprint?.label, '一起开黑超开心');
    assert.ok(detG3.profile.milestones.some((m) => m.text === '群内并肩五杀'));
    assert.equal(mem.getMemberDetail({ groupId: 'private', userId: '777001' }).profile.trust, 68);

    // 4) 无数字 UID 的纯昵称兜底（name:路人）在两个群绝不串通合并
    mem.recordEvent({ scope: 'group:1001', groupId: '1001', nickname: '同名路人', text: '测试发言', isSelf: false, isDirectToBot: true, ts: now + 3000 });
    mem.recordEvent({ scope: 'group:1002', groupId: '1002', nickname: '同名路人', text: '另一句消息', isSelf: false, isDirectToBot: false, ts: now + 4000 });
    assert.equal(mem.getMemberDetail({ groupId: '1001', userId: 'name:同名路人' }).profile.affinity, 3);
    assert.equal(mem.getMemberDetail({ groupId: '1002', userId: 'name:同名路人' }).profile.affinity, 1);
    assert.equal(mem.getMemberDetail({ groupId: '1001', userId: 'name:同名路人' }).profile.isAffectionMerged, false);

    // 5) 全部范围好感度总览下，已合并互通的同账号 QQ（777001）仅展示 1 行并保留 mergedGroupIds；未合并账号仍按群分别展示
    const ovAll = mem.getAffectionOverview({ groupId: '' });
    assert.equal(ovAll.ok, true);
    const mergedRows = ovAll.profiles.filter((p) => p.userId === '777001');
    assert.equal(mergedRows.length, 1, '已合并互通的同 QQ 在全部范围下只应显示一行');
    assert.equal(mergedRows[0].groupId, 'private');
    assert.ok(Array.isArray(mergedRows[0].mergedGroupIds) && mergedRows[0].mergedGroupIds.length >= 3);
    const unmergedRows = ovAll.profiles.filter((p) => p.userId === 'name:同名路人');
    assert.equal(unmergedRows.length, 2, '未合并的纯昵称账号仍按群分别展示');

    const ovG2 = mem.getAffectionOverview({ groupId: '1002' });
    assert.equal(ovG2.profiles.filter((p) => p.userId === '777001').length, 1);
    assert.equal(ovG2.profiles.find((p) => p.userId === '777001')?.groupId, '1002');
  } finally {
    mem.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});

test('跨群好感索引：新旧库按 UID 定位读写，同号跨平台隔离，平局保留旧画像顺序', (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-aff-index-'));
  const open = () => createSqliteMemoryEngine({
    stateDir,
    affectionConfig: { mergeAllUserAffection: false, mergeOwnerAffection: false },
    getIdentityLinks: () => [{ qq: '166604', wechat: '166603' }],
  });
  let mem = open();
  const db = new DatabaseSync(mem.dbPath);
  const index = 'idx_profiles_user_group';
  const columns = () => db.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno').all(index).map(c => c.name);
  const profiles = () => db.prepare('SELECT rowid, * FROM member_profiles ORDER BY rowid').all();
  try {
    const seed = () => {
      const insert = db.prepare(`INSERT OR REPLACE INTO member_profiles
        (group_id, user_id, affinity, affinity_locked, affinity_note, affinity_updated_at, updated_at)
        VALUES (?, ?, ?, 1, ?, 30, 30)`);
      // 插入顺序特意与群号顺序相反。相同时间下，索引不应改变默认目标或锁定分值。
      insert.run('wechat:9', '166601', 81, '微信');
      insert.run('1001', '166601', 11, '同号 QQ');
      insert.run('9001', '166602', 44, '先锁定');
      insert.run('1001', '166602', 22, '后锁定');
      insert.run('wechat:private', '166603', 33, '已绑定的微信');
      insert.run('4001', '166604', 30, '已绑定的 QQ');
      insert.run('4001', '166603', 12, '无关 QQ');
      insert.run('wechat:4001', '166604', 13, '无关微信');
    };
    const check = () => {
      const profile = (groupId, userId) => mem.getMemberDetail({ groupId, userId }).profile;
      assert.equal(mem.setMemberAffection({ userId: '166601', affinity: 69 }).groupId, 'wechat:9');
      mem.setAffectionConfig({ mergeAllUserAffection: true });
      mem.mergeAllUsersAffectionNow();
      assert.equal(profile('1001', '166601').affinity, 11);
      assert.equal(profile('wechat:9', '166601').affinity, 69);
      assert.equal(profile('1001', '166602').affinity, 44);
      assert.equal(profile('1001', '166602').affinityNote, '先锁定');
      assert.equal(mem.setMemberAffection({ groupId: '4001', userId: '166604', affinity: 58 }).ok, true);
      assert.equal(profile('wechat:private', '166603').affinity, 58);
      assert.equal(profile('4001', '166603').affinity, 12);
      assert.equal(profile('wechat:4001', '166604').affinity, 13);
    };
    assert.deepEqual(columns(), ['user_id', 'group_id']);
    const version = mem.getSchemaVersion();
    seed();
    // 只观察实际调用的 SQL，不替换查询结果，避免测试与业务过滤条件各写一份。
    const statements = new Set();
    const prepare = DatabaseSync.prototype.prepare;
    const spy = t.mock.method(DatabaseSync.prototype, 'prepare', function (sql, ...args) {
      if (sql.includes('member_profiles') && sql.includes('LOWER(group_id)')) statements.add(sql.trim());
      return prepare.call(this, sql, ...args);
    });
    check();
    spy.mock.restore();
    for (const prefix of ['SELECT group_id, user_id', 'SELECT *', 'UPDATE member_profiles']) {
      assert.ok([...statements].some(sql => sql.startsWith(prefix)), prefix);
    }
    const plan = sql => db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map(row => row.detail).join('; ');

    mem.close();
    db.exec(`DROP INDEX ${index}`);
    seed();
    const before = profiles();
    for (const sql of statements) assert.match(plan(sql), /SCAN member_profiles/);
    mem = open();
    assert.deepEqual(columns(), ['user_id', 'group_id']);
    assert.equal(mem.getSchemaVersion(), version);
    assert.deepEqual(profiles(), before, '旧库补建索引不改写已有画像');
    for (const sql of statements) assert.match(plan(sql), /SEARCH member_profiles USING (?:COVERING )?INDEX idx_profiles_user_group/);
    check();
  } finally {
    mem.close();
    db.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  }
});
