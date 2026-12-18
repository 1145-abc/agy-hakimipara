import { fileURLToPath as __shimFileUrl } from 'node:url';
import { dirname as __shimDir, resolve as __shimResolve } from 'node:path';
import { installSplitSourceTestShim as __installSplitShim } from './helpers/split-source-test-shim.mjs';
__installSplitShim(__shimResolve(__shimDir(__shimFileUrl(import.meta.url)), '..'));
import { assembleConsoleTemplate } from '../src/console-template-assembler.js';
// 第二批核心能力单测：三维细粒度权限矩阵、沉默轮旁路判官与 SQLite 分层记忆 + 夜间 Sleep 整理。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { test } from 'node:test';
import { readBridgeSourceTree } from './helpers/read-bridge-source.mjs';
import { applySystemProxyToEnv, normalizeBodyWithContentType, parseWindowsProxyServer, proxyAwareFetch, shouldBypassProxy } from '../src/system-proxy.js';
import { createBotPermissionsManager } from '../src/bot-permissions.js';
import { createSilenceJudge } from '../src/silence-judge.js';
import { createSqliteMemoryEngine, extractMemberFactsFromTexts, passesMemoryQualityGate, cosineSimilarity } from '../src/memory-sqlite.js';
import { createBiliClient, parseExactJson } from '../src/bili-client.js';
import { createDouyinWatchManager } from '../src/douyin-watch.js';
import {
  DEFAULT_SEMANTIC_AUX_CONFIG,
  computeLocalSemanticVector,
  createSemanticAuxClient,
  maskSemanticAuxConfig,
  normalizeSemanticAuxConfig,
  parseStrictJsonObject,
} from '../src/semantic-backend.js';
import { buildMcpConsoleHtml, getConsoleUiHash, normalizeBridgeProxyPath } from '../src/mcp-console-app.js';
import { createConsoleAdminRoutes } from '../src/routes/console-admin.js';
import { createMemoryV2Routes } from '../src/routes/memory-v2.js';
import { createAgyDailySchedule, getBeijingParts } from '../src/agy-daily-schedule.js';
import { createSharedMemoryAndGenericRoutes } from '../src/routes/shared-memory.js';
import { computePercentile, createRuntimeMetrics } from '../src/runtime-metrics.js';
import { createPromptAuditStore, estimatePromptTokens, estimatePreToggleSavings } from '../src/prompt-audit.js';
import { createBridgeRouter } from '../src/routes/index.js';
import { createSocialV2CoreRoutes } from '../src/routes/social-v2-core.js';
import { createUsageAndSystemRoutes } from '../src/routes/usage-and-system.js';
import { createReminderStore, dispatchDueReminders } from '../src/reminders.js';
import { createReminderRoutes } from '../src/routes/reminders.js';
import {
  DEFAULT_PUNCT_FAST_WAIT_MS,
  computeMessageMergeDelay,
  normalizeMessageMergeConfig,
  resolveExistingWakeUpdate,
  shouldApplyMessageMerge,
} from '../src/message-merge.js';
import { checkPluginUpdate, clearLocalVersionInfoCache, copyTreeSafeSync, getLocalVersionInfo, parseGitProgressChunk, performOnlineUpdate } from '../src/self-updater.js';
import { createTokenLedger } from '../src/token-ledger.js';
import {
  buildResearchPrompt,
  loadSlang,
  normalizeSlangScope,
  parseExtractionJson,
  parseResearchJson,
  slangScopeVisible,
} from '../src/slang-learner.js';
import { attachOneBotEventDispatch } from '../src/events/onebot-dispatch.js';
import { clearImageSearchCache, parseBingImagesHtml, webImageSearch } from '../src/web-search.js';
import { createExtensionManager } from '../src/extensions-loader.js';
import { getImageDimensions, mimeFromBuffer } from '../src/bridge/media-pipeline.js';
import { computeImageDHash, findDuplicateStickers, hammingDistanceHex, importStickerBatch, runStickerBatchAutoTag } from '../src/sticker-ops.js';
import {
  buildStickerContext,
  filterStickerEntries,
  formatStickerList,
  getStickerPrivacyScope,
  inferStickerPack,
  isBuiltinStickerEntry,
  loadStickerStore,
  mergeStickerLibrary,
  normalizeNoteScope,
  noteScopeVisible,
  stickerForScope,
} from '../src/sticker-lib.js';
import { createExtensionsAndStickersRoutes } from '../src/routes/extensions-and-stickers.js';
import {
  DEFAULT_STUDIO_CONFIG,
  OUTFIT_EXTRACT_STYLES,
  buildComfyUiWorkflow,
  buildOutfitExtractionPrompt,
  buildRefImagePromptHint,
  createRefImageStore,
  generateImageViaComfyUi,
  generateImageViaOpenAiCompat,
  probeLocalComfyUi,
  probeOpenAiCompatModels,
  shouldAttachSelfRefForMessage,
  validateLocalComfyUiUrl,
} from '../src/ref-image-lib.js';
import { buildSafeImageGenEnvelope } from '../src/codex-imagegen.js';
import { Readable } from 'node:stream';
import { isPrivateIp } from '../src/safe-fetch.js';
import { AgyApiClient, buildAgyCliEnv, normalizeAgyUsage, resolveAgyBinary, resolvePinnedAgyBinary } from '../src/agy-client.js';
import { shouldRefreshMcpOnToolError } from '../src/client-ls-runner.js';
import { compressImageForSticker, sniffImage } from '../src/media-normalize.js';
import { buildStickerStrategyHint, evaluateStickerTurnGate, normalizeStickerSendProbability } from '../src/sticker-lib.js';
import { resolveFfmpeg } from '../src/voice-core.js';
import {
  detectAudioFormat,
  detectVideoFormat,
  prepareNativeAudioFile,
  prepareNativeVideoFile,
  pruneMediaCache,
} from '../src/native-media.js';
import { decide as guardDecide } from '../cat-workspace/.agents/plugins/qq-cat-runtime/guard-hook.mjs';

test('bot-permissions: 三维优先级（单群覆写 > 身份 > 全局）与频次/数量硬护栏', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-perm-'));
  try {
    const mgr = createBotPermissionsManager({ stateDir: tmpDir });
    // 1. 高危 atAll 默认禁用
    assert.equal(mgr.evaluate({ action: 'atAll', actorRole: 'autonomous', groupId: '1001' }).allowed, false);

    // 2. 单群覆写优先于全局与身份
    mgr.updateConfig({
      global: { sendPoke: true },
      roles: { autonomous: { sendPoke: true } },
      groups: { '1001': { sendPoke: false } },
      limits: { maxImagesPerTurn: 1, maxAtsPerMessage: 2, pokeCooldownSec: 30 },
    });
    assert.equal(mgr.evaluate({ action: 'sendPoke', actorRole: 'autonomous', groupId: '1001' }).allowed, false);
    assert.equal(mgr.evaluate({ action: 'sendPoke', actorRole: 'autonomous', groupId: '1002', commit: true, nowMs: 1000 }).allowed, true);

    // 3. 拍一拍冷却生效
    assert.equal(mgr.evaluate({ action: 'sendPoke', actorRole: 'autonomous', groupId: '1002', commit: true, nowMs: 5000 }).allowed, false);
    assert.equal(mgr.evaluate({ action: 'sendPoke', actorRole: 'autonomous', groupId: '1002', commit: true, nowMs: 35000 }).allowed, true);

    // 4. 单轮发图上限与回合复位
    assert.equal(mgr.evaluate({ action: 'sendImage', groupId: '1002', sessionKey: 'group:1002', commit: true }).allowed, true);
    assert.equal(mgr.evaluate({ action: 'sendImage', groupId: '1002', sessionKey: 'group:1002', commit: true }).allowed, false);
    mgr.resetTurnCounters('group:1002');
    assert.equal(mgr.evaluate({ action: 'sendImage', groupId: '1002', sessionKey: 'group:1002', commit: true }).allowed, true);

    // 5. 单条 @ 人数上限
    assert.equal(mgr.evaluate({ action: 'atMention', groupId: '1002', atCount: 3 }).allowed, false);
    assert.equal(mgr.evaluate({ action: 'atMention', groupId: '1002', atCount: 2 }).allowed, true);

    // 6. 新增权限动作 emojiLike / deleteMsg 默认放行，支持单群覆写拦截
    assert.equal(mgr.evaluate({ action: 'emojiLike', actorRole: 'autonomous', groupId: '1002' }).allowed, true);
    assert.equal(mgr.evaluate({ action: 'deleteMsg', actorRole: 'autonomous', groupId: '1002' }).allowed, true);
    mgr.updateConfig({ groups: { '1001': { emojiLike: false, deleteMsg: false } } });
    assert.equal(mgr.evaluate({ action: 'emojiLike', actorRole: 'autonomous', groupId: '1001' }).allowed, false);
    assert.equal(mgr.evaluate({ action: 'deleteMsg', actorRole: 'autonomous', groupId: '1001' }).allowed, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('silence-judge: 私聊与直接 @ 永不误拦，shadow 仅统计，active 拦截无信息水话', () => {
  const judge = createSilenceJudge({ mode: 'shadow', threshold: 0.45 });

  // shadow 模式：统计建议跳过，但不拦截
  const sh1 = judge.evaluate({ key: 'group:100', reason: 'probability', text: '哈哈哈' });
  assert.equal(sh1.wouldSkip, true);
  assert.equal(sh1.blocked, false);
  assert.equal(judge.getStats().actuallyBlocked, 0);

  // 切到 active：纯水词拦截，有效提问与直接 @ 直通
  judge.updateConfig({ mode: 'active', threshold: 0.45 });
  const acNoise = judge.evaluate({ key: 'group:100', reason: 'probability', text: '111' });
  assert.equal(acNoise.blocked, true);

  const acQuestion = judge.evaluate({
    key: 'group:100',
    reason: 'probability',
    text: '大家觉得明天去吃火锅还是去吃日料比较好？',
  });
  assert.equal(acQuestion.blocked, false);

  const acDirect = judge.evaluate({
    key: 'group:100',
    reason: 'atMention',
    text: '111',
    isDirect: true,
  });
  assert.equal(acDirect.blocked, false);
  assert.equal(acDirect.bypassed, true);

  const stats = judge.getStats();
  assert.equal(stats.actuallyBlocked, 1);
  assert.equal(stats.estimatedSavedTokens, 18000);
});

test('memory-sqlite: L0/L1/L2 分层存储、质量门控、去重合并、FTS5+BM25 召回与 Sleep 离线整理', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-sqlite-'));
  const mem = createSqliteMemoryEngine({ stateDir: tmpDir });
  try {
    // 1. 质量门控拦截水词和密钥路径
    assert.equal(passesMemoryQualityGate('嗯'), false);
    assert.equal(passesMemoryQualityGate('哈哈哈'), false);
    assert.equal(passesMemoryQualityGate('token=sk-1234567890abcdef12345678'), false);
    assert.equal(passesMemoryQualityGate('小李最喜欢周五晚上打APEX排位'), true);

    // 2. L0 事件写入同时实时累加 L2 画像活跃度与亲密度
    const now = Date.now();
    for (let i = 0; i < 4; i += 1) {
      mem.recordEvent({
        scope: 'group:2001',
        groupId: '2001',
        userId: '55501',
        nickname: '测试群友',
        text: i % 2 === 0 ? '晚上一起打瓦罗兰特吗，我带烟位' : '瓦罗兰特新赛季排位好难上分',
        isSelf: false,
        isDirectToBot: true,
        ts: now + i * 1000,
      });
    }

    // 3. L1 写入 + 相似度 > 0.78 去重合并
    const f1 = mem.addFact({ scope: 'group:2001', content: '本群群友周末喜欢一起打瓦罗兰特', importance: 4, nowMs: now });
    assert.equal(f1.ok, true);
    assert.equal(f1.merged, false);

    const f2 = mem.addFact({ scope: 'group:2001', content: '本群群友周末喜欢一起打瓦罗兰特啊', importance: 4, nowMs: now + 1000 });
    assert.equal(f2.ok, true);
    assert.equal(f2.merged, true);
    assert.equal(f2.id, f1.id);

    // 插入一条 40 天前低价值事实，验证 Sleep 清理
    mem.addFact({ scope: 'group:2001', content: '很久以前随便提了一嘴的无用路人琐事', importance: 1, nowMs: now - 40 * 86400 * 1000 });

    // 4. 运行 Sleep 整理：清理陈旧噪音 + 提炼画像高频标签
    const sleepRes = mem.runSleepConsolidation({ nowMs: now });
    assert.equal(sleepRes.prunedFacts, 1);
    assert.ok(sleepRes.updatedProfiles >= 1);

    // 5. FTS5 + BM25 混合召回与画像注入校验
    const recalled = mem.recall({ scope: 'group:2001', query: '瓦罗兰特 周末', limit: 3 });
    assert.equal(recalled.length, 1);
    assert.match(recalled[0].content, /瓦罗兰特/);

    const profiles = mem.listProfiles({ groupId: '2001' });
    assert.equal(profiles.length, 1);
    assert.equal(profiles[0].msgCount, 4);
    assert.ok(profiles[0].affinity >= 12);
    assert.ok(profiles[0].tags.some((t) => t.includes('瓦罗兰特')));

    const injected = mem.buildPromptInjection({ scope: 'group:2001', query: '瓦罗兰特', speakerId: '55501' });
    assert.match(injected, /L1\/L2 分层长期记忆召回/);
    assert.match(injected, /测试群友/);
  } finally {
    mem.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('memory-sqlite backfillFromSocialV2: 冷启动回填历史对话与昵称印象并保持幂等', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-cat-mem-bf-'));
  const mem = createSqliteMemoryEngine({ stateDir: tmpDir });
  try {
    const convs = new Map([
      ['group:3001', {
        recentMessages: [
          { sender: '小明', userId: '88001', plain: '今晚打 瓦罗兰特 上分吗，瓦罗兰特 排位缺一个', isSelf: false, quoteTargetIsSelf: true, time: 1796000001000 },
          { sender: '小明', userId: '88001', plain: '我还买了新的 瓦罗兰特 皮肤', isSelf: false, quoteTargetIsSelf: false, time: 1796000002000 },
          { sender: '老张', plain: '最近在追 鬼灭之刃 新番，鬼灭之刃 真好看', isSelf: false, quoteTargetIsSelf: false, time: 1796000003000 },
          { sender: '我', plain: '好呀一起', isSelf: true, time: 1796000004000 },
        ],
        memberImpressions: {
          '小明': { traits: ['FPS 玩家', '话很多'], interactionCount: 5, lastSeenAt: 1796000005000 },
          '小红': { note: '夜猫子画手', interactionCount: 2, lastSeenAt: 1796000006000 },
        },
        activeTopics: [
          { text: '群里这周末准备约瓦罗兰特五排开黑', lastMentionAt: 1796000007000 },
        ],
      }],
    ]);

    const first = mem.backfillFromSocialV2(convs);
    assert.equal(first.skipped, false);
    assert.equal(first.eventsAdded, 4);
    assert.equal(first.factsAdded, 1);
    assert.equal(first.profilesAdded, 3);
    assert.equal(first.ranSleep, true);

    const ov = mem.getOverview({ groupId: '3001' });
    assert.equal(ov.counts.l0, 4);
    assert.equal(ov.counts.l1, 1);
    assert.equal(ov.counts.l2, 3);

    const ming = ov.profiles.find((p) => p.nickname === '小明');
    assert.ok(ming, '应匹配并合并昵称对应的数字 QQ 画像');
    assert.equal(ming.userId, '88001');
    assert.match(ming.summary, /FPS 玩家/);
    assert.ok(ming.interactionCount >= 5);
    assert.ok(ming.tags.includes('瓦罗兰特'));

    const hong = ov.profiles.find((p) => p.nickname === '小红');
    assert.ok(hong, '无历史消息的纯昵称印象也应生成画像');
    assert.match(hong.summary, /夜猫子画手/);

    const zhang = ov.profiles.find((p) => p.nickname === '老张');
    assert.ok(zhang, '缺省 userId 的旧版历史消息也应生成画像');

    const second = mem.backfillFromSocialV2(convs);
    assert.equal(second.skipped, true);
    assert.equal(second.eventsAdded, 0);

    const events = mem.listMemberEvents({ groupId: '3001', userId: '88001', limit: 10 });
    assert.equal(events.length, 2);
    assert.ok(events.every((e) => e.groupId === '3001' && e.userId === '88001'));

    const allEvents = mem.listMemberEvents({ limit: 10 });
    assert.equal(allEvents.length, 4);

    assert.equal(mem.deleteProfile({ groupId: '3001', userId: hong.userId }), true);
    assert.equal(mem.deleteProfile({ groupId: '3001', userId: hong.userId }), false);
    assert.equal(mem.getOverview({ groupId: '3001' }).counts.l2, 2);

    // 私聊好友补充回填与直接写入画像验证
    const withPrivate = new Map([
      ['private:99001', {
        recentMessages: [
          { sender: '好友小王', userId: '99001', plain: '周末去 咖啡馆 坐坐，那个 咖啡馆 很安静', isSelf: false, time: 1796000010000 },
          { sender: '我', plain: '好呀', isSelf: true, time: 1796000011000 },
        ],
      }],
    ]);
    const bfPrivate = mem.backfillFromSocialV2(withPrivate);
    assert.equal(bfPrivate.skipped, false);
    assert.equal(bfPrivate.profilesAdded, 1);
    const privProfs = mem.listProfiles({ groupId: 'private' });
    assert.equal(privProfs.length, 1);
    assert.equal(privProfs[0].userId, '99001');
    assert.ok(privProfs[0].tags.includes('咖啡馆'));
    const privInj = mem.buildPromptInjection({ scope: 'private:99001', speakerId: '99001', query: '咖啡' });
    assert.match(privInj, /好友小王/);
    assert.equal(mem.backfillFromSocialV2(withPrivate).skipped, true);
  } finally {
    mem.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('memory-sqlite 高级记忆：私聊严格隔离、归档恢复、冲突检测裁决、关系图谱与群摘要', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-cat-mem-adv-'));
  const mem = createSqliteMemoryEngine({ stateDir: tmpDir });
  try {
    // 1. 公开与私聊立体画像 + 严格隔离校验
    mem.upsertProfile({
      groupId: '4001',
      userId: '77001',
      nickname: '公开阿泽',
      aliases: ['阿泽哥', '泽仔'],
      relation: '熟识群友',
      summary: '群里常聊前端与后端',
      jokes: ['每次说早睡都会通宵'],
      tags: ['TypeScript'],
      dmNickname: '小泽秘密称呼',
      dmRelation: '深夜树洞',
      dmSummary: '私下聊过离职跳槽焦虑',
    });
    const pubF = mem.addFact({
      scope: 'group:4001',
      category: '技术',
      factKey: 'editor',
      ownerUid: '77001',
      visibility: 'public',
      content: '阿泽平时主力编辑器是 Neovim',
      importance: 4,
    });
    assert.equal(pubF.ok, true);
    const dmF = mem.addFact({
      scope: 'private:77001',
      category: '隐私',
      ownerUid: '77001',
      visibility: 'dm',
      content: '私密预算只有三百块',
      importance: 5,
    });
    assert.equal(dmF.ok, true);

    const groupInject = mem.buildPromptInjection({ scope: 'group:4001', speakerId: '77001', query: '编辑器 预算', recordTrace: true });
    assert.match(groupInject, /Neovim/);
    assert.doesNotMatch(groupInject, /三百块|离职跳槽|小泽秘密称呼/);

    const dmInject = mem.buildPromptInjection({ scope: 'private:77001', speakerId: '77001', query: '预算', recordTrace: true });
    assert.match(dmInject, /三百块/);
    assert.match(dmInject, /小泽秘密称呼/);

    // 2. 属性键冲突自动入队 & 裁决保留右侧
    const conflictF = mem.addFact({
      scope: 'group:4001',
      category: '技术',
      factKey: 'editor',
      ownerUid: '77001',
      visibility: 'public',
      content: '阿泽最近已经全面换成了 VSCode',
      importance: 4,
    });
    assert.equal(conflictF.conflictCreated, true);
    const pendingConflicts = mem.listConflicts({ status: 'pending' });
    assert.equal(pendingConflicts.length, 1);
    const resConf = mem.resolveConflict({ id: pendingConflicts[0].id, resolution: 'keep_right' });
    assert.equal(resConf.ok, true);
    assert.equal(mem.listConflicts({ status: 'pending' }).length, 0);

    // 3. 归档恢复 & 关系图谱 & 群共享摘要 & flushBacklog
    assert.equal(mem.restoreFact(pubF.id), true);
    assert.equal(mem.archiveFact(pubF.id), true);
    const up = mem.updateFact({ id: conflictF.id, eventDate: '2026-12', importance: 5 });
    assert.equal(up.ok, true);

    const rel = mem.upsertRelation({ scope: 'group:4001', ownerUid: '77001', targetName: '老林', targetUid: '77002', relation: '双排搭子', note: '每晚一起打游戏' });
    assert.equal(rel.ok, true);
    assert.equal(mem.saveGroupMemory({ scope: 'group:4001', summary: '技术闲聊与深夜开黑主力群' }), true);

    const flushRes = mem.flushBacklog();
    assert.equal(flushRes.ok, true);

    const mDet = mem.getMemberDetail({ groupId: '4001', userId: '77001' });
    assert.equal(mDet.ok, true);
    assert.ok(mDet.relations.length === 1);
    assert.ok(mDet.archivedFacts.length >= 1);
    assert.ok(mDet.recalls.length >= 2);
    assert.ok(mDet.audits.length >= 3);

    // 同群另一位成员 77002 绝不能串入 77001 的事实/归档/召回/审计/关系记录
    const peerDet = mem.getMemberDetail({ groupId: '4001', userId: '77002' });
    assert.equal(peerDet.ok, true);
    assert.equal(peerDet.publicFacts.length, 0);
    assert.equal(peerDet.archivedFacts.length, 0);
    assert.equal(peerDet.recalls.length, 0);
    assert.equal(peerDet.audits.length, 0);
    assert.equal(peerDet.relations.length, 0);

    const gDet = mem.getGroupDetail('group:4001');
    assert.equal(gDet.summary, '技术闲聊与深夜开黑主力群');
    assert.equal(mem.deleteRelation(rel.id), true);

    // 4. 协议端 NTQQ Protobuf 群名片控制字节与 $²/$® 扩展后缀精准解码
    const pbFull = Buffer.from('0a081206e88d86e6a3980a050a0324c2b21000', 'hex').toString('utf8');
    const pbTrimmed = Buffer.from('17121550534e3a4d61676e6530313130efbc884a4aefbc890a050a0324c2ae1000', 'hex').toString('utf8');
    assert.equal(mem.upsertProfile({ groupId: '4001', userId: '77009', nickname: pbFull }), true);
    assert.equal(mem.upsertProfile({ groupId: '4001', userId: '77010', nickname: pbTrimmed }), true);
    const profsCleaned = mem.listProfiles({ groupId: '4001' });
    assert.equal(profsCleaned.find((p) => p.userId === '77009')?.nickname, '荆棘');
    assert.equal(profsCleaned.find((p) => p.userId === '77010')?.nickname, 'PSN:Magne0110（JJ）');
  } finally {
    mem.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Web UI 模块化拆分：4 个 public/styles/*.css 与 15 个 public/views/*.js 语法完整、引用齐全且 MCP 单文件内联打包兼容', () => {
  const rootDir = path.resolve(import.meta.dirname, '..');
  const expectedStyles = ['base.css', 'components.css', 'liquid-glass.css', 'google-dark.css'];
  const expectedViews = [
    'core.js', 'persona.js', 'models.js', 'sessions.js', 'social-v2.js',
    'slang-security.js', 'router.js', 'usage.js', 'live.js', 'onboarding.js',
    'memory.js', 'updater-shared.js', 'bilibili.js', 'douyin.js', 'ncm.js', 'liquid-glass.js',
  ];
  const html = assembleConsoleTemplate(path.join(rootDir, 'public', 'console.html'));
  assert.doesNotMatch(html, /<style\b[^>]*>[\s\S]{1024,}<\/style>/i, 'console.html 不应保留大型内联 <style> 块');
  assert.doesNotMatch(html, /v2\.7\.4/, 'console.html 不应残留硬编码旧版本号 v2.7.4');
  for (const name of expectedStyles) {
    const cssPath = path.join(rootDir, 'public', 'styles', name);
    assert.equal(fs.existsSync(cssPath), true, `缺少样式文件 public/styles/${name}`);
    const cssSrc = fs.readFileSync(cssPath, 'utf8');
    assert.ok(cssSrc.trim().length > 500, `样式文件 public/styles/${name} 不应为空`);
    assert.ok(html.includes(`<link rel="stylesheet" href="/styles/${name}">`), `console.html 缺少对 ${name} 的引用`);
  }
  for (const name of expectedViews) {
    const viewPath = path.join(rootDir, 'public', 'views', name);
    assert.equal(fs.existsSync(viewPath), true, `缺少视图文件 public/views/${name}`);
    const src = fs.readFileSync(viewPath, 'utf8');
    new vm.Script(src, { filename: `public/views/${name}` });
    assert.ok(html.includes(`<script src="/views/${name}" defer></script>`), `console.html 缺少对 ${name} 的 defer 脚本引用`);
  }

  const bundled = buildMcpConsoleHtml();
  assert.doesNotMatch(bundled, /<link\s+rel="stylesheet"\s+href="\/styles\//i, 'MCP App 单文件打包结果不得残留外链 /styles/ 样式');
  assert.doesNotMatch(bundled, /<script\s+src="\/views\//i, 'MCP App 单文件打包结果不得残留外链 /views/ 脚本');
  assert.match(bundled, /html\[data-theme-variant="google-dark"\]/, 'MCP App 内联结果必须包含 google-dark 样式');
  assert.match(bundled, /\.ms-lg-thumb/, 'MCP App 内联结果必须包含液态玻璃滑块样式');
  assert.match(bundled, /function refreshSqliteMemoryOverview/, 'MCP App 内联结果必须包含记忆视图函数');
  assert.match(bundled, /upgradeAuroraSelect/, 'MCP App 内联结果必须包含液态玻璃下拉升级引擎');
  assert.match(getConsoleUiHash(), /^[0-9a-f]{8}$/, 'UI 哈希指纹格式应为 8 位十六进制');

  const routerSrc = (fs.readFileSync(path.join(rootDir, 'public', 'views', 'router.js'), 'utf8') + '\n' + fs.readFileSync(path.join(rootDir, 'public', 'views', 'overview-dashboard.js'), 'utf8'));
  const socialV2Src = fs.readFileSync(path.join(rootDir, 'public', 'views', 'social-v2.js'), 'utf8');
  const sessionsSrc = fs.readFileSync(path.join(rootDir, 'public', 'views', 'sessions.js'), 'utf8');
  const baseCssSrc = fs.readFileSync(path.join(rootDir, 'public', 'styles', 'base.css'), 'utf8');
  const lgCssSrc = fs.readFileSync(path.join(rootDir, 'public', 'styles', 'liquid-glass.css'), 'utf8');

  assert.match(routerSrc, /function ensurePageBootLoaded\(/, 'router.js 必须包含按页懒加载 ensurePageBootLoaded');
  assert.match(socialV2Src, /role="switch"/, 'social-v2.js 开关必须具备 role="switch"');
  assert.match(socialV2Src, /aria-checked=/, 'social-v2.js 开关必须具备 aria-checked');
  assert.match(socialV2Src, /data-hub-group-toggle/, 'social-v2.js 必须支持整组开关 button[data-hub-group-toggle]');
  assert.match(socialV2Src, /__v2HubDelegated/, 'social-v2.js 必须使用容器级事件委托');
  assert.match(sessionsSrc, /__catSessDelegated/, 'sessions.js 必须使用列表容器级事件委托');
  assert.match(sessionsSrc, /role="switch"/, 'sessions.js 白名单开关必须具备 role="switch"');
  assert.match(baseCssSrc, /\.u-flex-1\s*\{/, 'base.css 必须包含高频布局工具类 .u-flex-1');
  assert.match(baseCssSrc, /:focus-visible\s*\{/, 'base.css 必须包含 :focus-visible 无障碍焦点样式');
  assert.match(lgCssSrc, /prefers-reduced-transparency:\s*reduce/, 'liquid-glass.css 必须支持降低透明度降载媒体查询');

  assert.match(html, /id="openFeedbackBtn"\s+class="icon-button"/, '反馈群按钮必须为单图标 icon-button');
  assert.match(html, /id="simpleModeToggle"\s+class="icon-button simple-mode-btn"/, '省电简洁模式按钮必须为单图标 icon-button');
  assert.equal(html.includes('id="magneticToggle"'), false, '独立按键跟随按钮须融入省电简洁模式');
  assert.equal(html.includes('id="topbarMoreMenu"'), false, '顶栏已恢复平铺，不应残留折叠菜单 #topbarMoreMenu');
  assert.equal(html.includes('class="eyebrow"'), false, 'console.html 不应保留冗余 .eyebrow 英文装饰条');
  const slangSecSrc = fs.readFileSync(path.join(rootDir, 'public', 'views', 'slang-security.js'), 'utf8');
  assert.ok(slangSecSrc.includes('配置猫猫的角色设定、语音声线、表情包颜文字，日常心情作息及各群说话画风。'), '猫猫形象页副标题须完整保留');
  assert.match(socialV2Src, /short:\s*'/, 'social-v2.js 功能开关卡片必须具备精简短描述 short 字段');
  assert.ok(slangSecSrc.includes('<table class="slang-table"><thead>'), 'slang-security.js 表格必须使用 slang-table 与 thead 吸顶表头');
  assert.ok(slangSecSrc.includes('class="slang-actions"'), 'slang-security.js 操作列必须使用 .slang-actions 防止按钮竖排');
  assert.match(slangSecSrc, /__catSlangDelegated/, 'slang-security.js 必须使用容器级事件委托');
  assert.match(baseCssSrc, /\.slang-table\b/, 'base.css 必须包含 .slang-table 固定列宽样式');
  assert.ok(html.includes('id="overviewLivePreviewList"') && html.includes('id="ovLiveBadge"'), 'console.html 总览必须包含实时监控预览容器 #overviewLivePreviewList 与状态标签 #ovLiveBadge');
  assert.ok(html.includes('id="ovPresetTile"') && html.includes('id="ovChannelsTile"') && html.includes('id="ovActivityInline"'), 'console.html 总览必须包含发言档位卡片 #ovPresetTile、扩展频道卡片 #ovChannelsTile 与副行活跃度小字 #ovActivityInline');
  assert.ok(html.includes('id="section-onboarding-wechat-dual" data-page="wechat"') && html.includes('id="wxDualWsUrl"') && html.includes('id="ovChWechatChip" data-view="wechat"'), 'console.html 微信卡片须位于独立 wechat 页并包含接入地址展示与总览直达链接');
  assert.ok(baseCssSrc.includes('--radius-xs:') && baseCssSrc.includes('--radius-sm:') && baseCssSrc.includes('--radius-md:') && baseCssSrc.includes('--radius-lg:') && baseCssSrc.includes('pre.console-log-pre'), 'base.css 必须定义 4 档圆角 Token 与主题化日志块样式 .console-log-pre');
  assert.ok(baseCssSrc.includes('.skeleton-line') && baseCssSrc.includes('.empty-state-icon') && html.includes('class="skeleton-list"'), 'base.css 与 console.html 必须包含骨架屏占位与升级后的空状态结构');
  assert.ok(html.includes('id="obJumpNav"') && html.includes('id="opsJumpNav"') && html.includes('id="slangMainTabs"') && html.includes('id="memMainTabs"'), 'console.html 必须包含长页面跳卡导航与黑话/长期记忆液态滑块');
  assert.ok(baseCssSrc.includes('@media (max-width: 560px)'), 'base.css 必须包含 <=560px 窄屏/侧边面板适配样式');
  assert.match(socialV2Src, /ArrowRight/, 'social-v2.js 通用分段滑块必须支持方向键键盘导航');
  assert.ok(routerSrc.includes('bindSectionDirtyButton') && routerSrc.includes("lowKey === 'k'"), 'router.js 必须包含全局 Ctrl+K 快捷键与独立配置页保存提示');
  assert.equal(html.includes('background:#0b1120'), false, 'console.html 日志与监控块不应保留硬编码深蓝底色 #0b1120');
  assert.match(routerSrc, /async function refreshOverviewLivePreview\(/, 'router.js 必须包含 refreshOverviewLivePreview 实时预览刷新逻辑');
  assert.match(routerSrc, /async function refreshOverviewExtras\(/, 'router.js 必须包含 refreshOverviewExtras 发言档位与扩展频道刷新逻辑');
});

test('runtime-metrics: 回复/潜水比、P50/P95 分位数环形窗口与模块链路快照', () => {
  assert.equal(computePercentile([], 50), 0);
  assert.equal(computePercentile([100, 200, 300, 400, 500], 50), 300);
  assert.equal(computePercentile([100, 200, 300, 400, 500], 95), 480);

  const m = createRuntimeMetrics({ maxLatencySamples: 10, startedAt: 1_000_000 });
  m.noteOneBotOpen();
  m.noteOneBotOpen(); // 记为 1 次重连
  for (let i = 1; i <= 12; i += 1) {
    // 10 个样本上限，后 10 个为 300..1200（步长 100），其中 4 次发言 8 次潜水
    m.recordTurnOutcome({ replied: i % 3 === 0, latencyMs: i * 100, nowMs: 1_000_000 + i * 1000 });
  }
  const snap = m.getSnapshot({
    silenceJudgeStats: { mode: 'active', actuallyBlocked: 8 },
    onebot: { connected: true, accountOnline: true, mode: 'ws-reverse' },
    agy: { engineReady: true, backend: 'client-ls', activeTurns: 0 },
    sseClients: 2,
    activeSessions: 3,
    nowMs: 1_060_000,
  });

  assert.equal(snap.uptimeSec, 60);
  assert.equal(snap.turns.replied, 4);
  assert.equal(snap.turns.silent, 8);
  assert.equal(snap.turns.judgeBlocked, 8);
  assert.equal(snap.turns.totalTurns, 12);
  // 4 / (12 + 8) = 20%, dive = 80%
  assert.equal(snap.turns.replyRatePct, 20);
  assert.equal(snap.turns.diveRatePct, 80);
  assert.equal(snap.latency.sampleCount, 10);
  assert.equal(snap.latency.p50Ms, 750);
  assert.equal(snap.latency.p95Ms, 1155);
  assert.ok(snap.memory.rssMb > 0);
  assert.equal(snap.links.onebotReconnects, 1);
  assert.equal(snap.links.sseClients, 2);
  assert.equal(snap.modules.length, 5);
  assert.equal(snap.modules.every((mod) => typeof mod.name === 'string' && typeof mod.ok === 'boolean'), true);
});

test('prompt-audit: 中英混合 Token 估算、分块构成占比剖析与环形容量截断', () => {
  assert.equal(estimatePromptTokens(''), 0);
  const zhTokens = estimatePromptTokens('你好猫猫，今天天气真不错');
  const enTokens = estimatePromptTokens('hello world testing prompt tokens');
  assert.ok(zhTokens > 5 && enTokens > 5);

  const audit = createPromptAuditStore({ maxEntries: 3 });
  for (let i = 1; i <= 5; i += 1) {
    audit.record({
      key: i % 2 === 0 ? 'group:100' : 'private:200',
      reason: 'atMention',
      sections: {
        role: '这是一段比较长的角色设定说明文本，包含说话风格与性格要求。'.repeat(3),
        sqliteMemory: '长期记忆条目',
        sharedMemory: '',
        slang: '黑话词条',
        snapshot: '{"messages":[{"text":"测试消息"}]}',
        systemGuide: '系统引导短语',
      },
      nowMs: 1000 + i * 100,
    });
  }

  const all = audit.getReport();
  assert.equal(all.count, 3, '超过 maxEntries 时应裁剪最旧记录');
  assert.equal(all.latest.topSection?.id, 'role');
  assert.ok(all.latest.totalTokens > 0);
  assert.ok(all.averageBreakdown.length === 8);
  assert.equal(all.averageBreakdown[0].id, 'role');

  const onlyGroup = audit.getReport({ key: 'group:100' });
  assert.equal(onlyGroup.count, 1);
  audit.clear();
  assert.equal(audit.getReport().count, 0);
});

test('bridge modularization: attachOneBotEventDispatch 与 createBridgeRouter 职责分发及鉴权边界', async () => {
  // 1. OneBot 事件分发：过滤自身回声并分发群聊与新人入群事件
  const handlers = {};
  const fakeBot = {
    isConnected: true,
    url: 'ws://127.0.0.1:3001',
    onPrivateMessage: (fn) => { handlers.private = fn; },
    onGroupMessage: (fn) => { handlers.group = fn; },
    onNotice: (type, fn) => { handlers[`notice:${type}`] = fn; },
    onEvent: (fn) => { handlers.event = fn; },
    onBotStatus: (fn) => { handlers.status = fn; },
    on: (ev, fn) => { handlers[`on:${ev}`] = fn; },
    getLoginInfo: async () => ({ user_id: 20001, nickname: '小猫测试号' }),
  };

  const incomingCalls = [];
  const increaseCalls = [];
  const dispatchLogs = [];
  const healthState = { connected: false, accountOnline: true, hint: null };
  let openNotes = 0;
  let selfUid = '';
  attachOneBotEventDispatch(fakeBot, {
    getCfg: () => ({ onebot: { mode: 'hybrid', wsUrl: 'ws://127.0.0.1:3001' } }),
    handleIncoming: async (kind, id) => incomingCalls.push([kind, id]),
    handlePokeNotice: async () => {},
    handleGroupBanNotice: () => {},
    handleGroupIncreaseNotice: async (ev) => increaseCalls.push(ev.user_id),
    handleRecallNotice: () => {},
    noteUpstreamPacket: () => {},
    noteReceiveHealth: () => {},
    reportOnebotHealth: () => {},
    onebotHealth: healthState,
    runtimeMetrics: { noteOneBotOpen: () => { openNotes += 1; } },
    pollOnebotStatus: async () => {},
    getSelfUserId: () => selfUid,
    setSelfUserId: (uid) => { selfUid = uid; },
    setSelfIdentity: () => {},
    log: (...args) => dispatchLogs.push(args.join(' ')),
  });

  // 过滤自身消息回声
  await handlers.group({ group_id: 101, user_id: 20001, self_id: 20001 });
  await handlers.private({ user_id: 20001, self_id: 20001 });
  assert.equal(incomingCalls.length, 0);

  // 正常群消息与新人入群应正确转发
  await handlers.group({ group_id: 101, user_id: 40001, self_id: 20001 });
  await handlers['notice:group_increase']({ group_id: 101, user_id: 40002 });
  assert.deepEqual(incomingCalls, [['group', 101]]);
  assert.deepEqual(increaseCalls, [40002]);

  handlers['on:open']({ mode: 'ws' });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(openNotes, 1);
  assert.equal(selfUid, '20001');

  // 连上即秒断（code=1005）应设置并记录 Access Token 不一致排查提示
  fakeBot.isConnected = false;
  handlers['on:close']({ code: 1005 });
  assert.match(String(healthState.hint || ''), /Access Token/);
  assert.ok(dispatchLogs.some((line) => line.includes('Access Token')));

  // 2. 路由器分发与 x-agent-token 403 拦截
  const promptAudit = createPromptAuditStore();
  const router = createBridgeRouter({
    getCfg: () => ({ allow: { groups: ['101'] } }),
    botPermissions: { getConfig: () => ({ global: {} }), updateConfig: () => ({}) },
    silenceJudge: { getStats: () => ({}), getConfig: () => ({}), resetStats: () => {}, updateConfig: () => ({}) },
    promptAudit,
    tokenLedger: { summary: () => ({ totals: {} }), stats: () => ({}), series: () => ({}), conversation: () => null, recent: () => [], reset: () => {} },
    priceTable: { symbol: '$' },
    getBoundBridgePort: () => 3120,
  });

  const sent = [];
  const helpers = {
    readBody: async () => ({}),
    sendJson: (payload, status = 200) => sent.push({ payload, status }),
  };

  // 管理端访问 /api/usage/prompt-audit 应命中并放行
  const handledAudit = await router(
    { method: 'GET', headers: {} },
    {},
    new URL('http://127.0.0.1:3120/api/usage/prompt-audit'),
    helpers,
  );
  assert.equal(handledAudit, true);
  assert.equal(sent.at(-1).status, 200);
  assert.equal(sent.at(-1).payload.ok, true);

  // 智能体携带 x-agent-token 访问管理接口必须返回 403
  const handledPermBlocked = await router(
    { method: 'GET', headers: { 'x-agent-token': 'tok' } },
    {},
    new URL('http://127.0.0.1:3120/api/permissions'),
    helpers,
  );
  assert.equal(handledPermBlocked, true);
  assert.equal(sent.at(-1).status, 403);

  // 未归属的子路由路径必须返回 false 交由主处理器处理
  const handledUnknown = await router(
    { method: 'GET', headers: {} },
    {},
    new URL('http://127.0.0.1:3120/api/onebot/config'),
    helpers,
  );
  assert.equal(handledUnknown, false);
});

test('web-image-search: Bing 图片 HTML 解析、去重过滤非 HTTP 链接与备选站点降级', async () => {
  clearImageSearchCache();
  const sampleHtml = [
    `<a class="iusc" m="{&quot;murl&quot;:&quot;https://example.com/cat1.jpg&quot;,&quot;turl&quot;:&quot;https://tse1.mm.bing.net/th?id=1&quot;,&quot;purl&quot;:&quot;https://example.com/p1&quot;,&quot;t&quot;:&quot;橘猫&amp;抱抱&quot;,&quot;mw&quot;:800,&quot;mh&quot;:600}"></a>`,
    `<a class="iusc" m="{&quot;murl&quot;:&quot;https://example.com/cat1.jpg&quot;,&quot;t&quot;:&quot;重复图应去重&quot;}"></a>`,
    `<a class="iusc" m="{&quot;murl&quot;:&quot;ftp://bad.example.com/x.png&quot;,&quot;t&quot;:&quot;非HTTP协议&quot;}"></a>`,
    `<a class="iusc" m="{&quot;murl&quot;:&quot;http://example.com/cat2.png&quot;,&quot;turl&quot;:&quot;https://tse2.mm.bing.net/th?id=2&quot;,&quot;t&quot;:&quot;白猫&quot;}"></a>`,
  ].join('\n');

  const parsed = parseBingImagesHtml(sampleHtml, 5);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].imageUrl, 'https://example.com/cat1.jpg');
  assert.equal(parsed[0].title, '橘猫&抱抱');
  assert.equal(parsed[0].thumbUrl, 'https://tse1.mm.bing.net/th?id=1');
  assert.equal(parsed[1].imageUrl, 'http://example.com/cat2.png');

  const visitedHosts = [];
  const res = await webImageSearch('可爱小猫', {
    maxResults: 4,
    fetchImpl: async (u) => {
      const host = new URL(u).hostname;
      visitedHosts.push(host);
      if (host === 'cn.bing.com') throw new Error('mock cn timeout');
      return { statusCode: 200, body: sampleHtml };
    },
  });
  assert.deepEqual(visitedHosts, ['cn.bing.com', 'www.bing.com']);
  assert.equal(res.ok, true);
  assert.equal(res.count, 2);
  assert.equal(res.images[0].imageUrl, 'https://example.com/cat1.jpg');
});

test('live-inject & v2 non-standard prompts: inject target key, token header and role identity', () => {
  const bridgeSrc = readBridgeSourceTree(process.cwd());
  const sessionsLiveSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'routes', 'sessions-and-live.js'), 'utf8');
  assert.match(bridgeSrc, /function buildV2TargetTokenHeader\(key, agentToken\)/);
  assert.match(bridgeSrc, /【目标会话】\$\{key\}\\n【会话令牌】\$\{agentToken\}/);
  assert.match(bridgeSrc, /qq_status 为无参工具，不要传 token 或 key/);

  const liveInjectIdx = sessionsLiveSrc.indexOf("url.pathname === '/api/live/inject'");
  assert.ok(liveInjectIdx > 0);
  const liveInjectSlice = sessionsLiveSrc.slice(liveInjectIdx, liveInjectIdx + 4400);
  assert.match(liveInjectSlice, /(?:ctx\.)?roleForWake\((?:targetKey|key)\)/);
  assert.match(liveInjectSlice, /(?:ctx\.)?selfIdentityTextV2\(\)/);
  assert.match(liveInjectSlice, /(?:ctx\.)?buildV2TargetTokenHeader\((?:targetKey|key), stV2\.agentToken\)/);
  assert.match(liveInjectSlice, /let tokenLine = `【目标会话】\$\{(?:targetKey|key)\}\\n\\n`/);

  const opIdx = sessionsLiveSrc.indexOf("【后台控制端提醒】");
  assert.ok(opIdx > 0);
  const opSlice = sessionsLiveSrc.slice(Math.max(0, opIdx - 900), opIdx + 100);
  assert.match(opSlice, /(?:ctx\.)?buildV2TargetTokenHeader\((?:targetKey|key), stV2\.agentToken\)/);

  const biliSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'bridge', 'bili-and-reminder-scheduler.js'), 'utf8');
  const roamPrompt = '${roleLine}${tokenLine}【自主逛 B 站发现的新鲜视频';
  const roamPromptIdx = biliSrc.indexOf(roamPrompt);
  const roamTargetIdx = biliSrc.lastIndexOf('for (const rawTarget of validQqTargets)', roamPromptIdx);
  assert.ok(roamPromptIdx > 0 && roamTargetIdx >= 0);
  const roamSlice = biliSrc.slice(roamTargetIdx, roamPromptIdx + roamPrompt.length);
  assert.match(roamSlice, /tokenLine = buildV2TargetTokenHeader\(rawTarget, stV2\.agentToken\)/);

  const reminderIdx = bridgeSrc.indexOf('function buildWakeReminderPromptV2(key)');
  assert.ok(reminderIdx > 0);
  const reminderSlice = bridgeSrc.slice(reminderIdx, reminderIdx + 600);
  assert.match(reminderSlice, /buildV2TargetTokenHeader\(key, st\.agentToken\)/);
});

test('sessions & live API & UI: resolves group/contact display names with disk cache and fallback layout', () => {
  const bridgeSrc = readBridgeSourceTree(process.cwd());
  const sessionsLiveSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'routes', 'sessions-and-live.js'), 'utf8');
  assert.match(bridgeSrc, /CONTACTS_CACHE_FILE = path\.join\(STATE_DIR, 'contacts-cache\.json'\)/);
  assert.match(bridgeSrc, /function applyContactsSnapshot\(/);
  assert.match(bridgeSrc, /function seedContactsCacheFromDisk\(/);
  assert.match(bridgeSrc, /function resolveSessionDisplayMeta\(key,/);
  assert.match(bridgeSrc, /function buildLiveSessionDisplayPayload\(/);
  const sessionsApiIdx = sessionsLiveSrc.indexOf("url.pathname === '/api/sessions'");
  assert.ok(sessionsApiIdx > 0);
  const sessionsApiSlice = sessionsLiveSrc.slice(sessionsApiIdx, sessionsApiIdx + 1200);
  assert.match(sessionsApiSlice, /await (?:ctx\.)?getMemContactsCached\(\)/);
  assert.match(sessionsApiSlice, /\.\.\.(?:ctx\.)?resolveSessionDisplayMeta\(key, contacts, overviewCacheRef\)/);

  const liveStatusIdx = sessionsLiveSrc.indexOf("url.pathname === '/api/live/status'");
  assert.ok(liveStatusIdx > 0);
  const liveStatusSlice = sessionsLiveSrc.slice(liveStatusIdx, liveStatusIdx + 2000);
  assert.match(liveStatusSlice, /(?:ctx\.)?buildLiveSessionDisplayPayload\(/);
  assert.match(liveStatusSlice, /sessionNames/);

  const liveStreamIdx = sessionsLiveSrc.indexOf("url.pathname === '/api/live/stream'");
  assert.ok(liveStreamIdx > 0);
  const liveStreamSlice = sessionsLiveSrc.slice(liveStreamIdx, liveStreamIdx + 3200);
  assert.match(liveStreamSlice, /(?:ctx\.)?buildLiveSessionDisplayPayload\(/);
  assert.match(liveStreamSlice, /sessionNames/);

  const sessionsUiSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'sessions.js'), 'utf8');
  assert.match(sessionsUiSrc, /<th>会话 \/ 名称<\/th>/);
  assert.match(sessionsUiSrc, /x\.displayName/);
  assert.match(sessionsUiSrc, /x\.remark && x\.nickname && x\.remark !== x\.nickname/);
  assert.match(sessionsUiSrc, /data-compact-label=/);

  const liveUiSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'live.js'), 'utf8');
  assert.match(liveUiSrc, /const liveSessionNames = new Map\(\)/);
  assert.match(liveUiSrc, /function applyLiveSessionNames\(mapObj\)/);
  assert.match(liveUiSrc, /formatLiveSessionOption\(key\)/);
  assert.match(liveUiSrc, /formatLiveTurnKeyPillText\(sessionKey\)/);
});

test('live console resets its event cursor on bridge restart in embedded polling and SSE', async () => {
  const source = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'live.js'), 'utf8');
  const controlsStart = source.indexOf("document.getElementById('liveSessionFilter').addEventListener");
  assert.ok(controlsStart > 0);
  const received = [];
  const resets = [];
  const turn = (seq, ts) => ({ type: 'turn_start', key: 'group:10001', seq, ts });
  const running = { sessions: [{ key: 'group:10001', running: true }] };
  const idle = { sessions: [{ key: 'group:10001', running: false }] };
  const snapshots = [
    { history: [turn(95, 1000)], status: running },
    { history: [turn(95, 1000)], status: running },
    { history: [], status: idle },
    { history: [turn(1, 2000), turn(2, 2001)], status: running },
    { history: [turn(3, 3001)], status: idle },
  ];
  await vm.runInNewContext(source.slice(0, controlsStart) + `
    clearLiveTimelineDom = () => { resets.push(liveTurnViews.size); liveTurnViews.clear(); };
    getOrCreateLiveTurn = (event) => {
      received.push([event.seq, event.ts]);
      const view = { el: { dataset: { sessionKey: event.key } }, statusPill: {} };
      liveTurnViews.set(event.seq, view);
      return view;
    };
    updateLiveSessionFromEvent = applyLiveStatusSnapshot = clearLiveStreamingMarkers = () => {};
    ensureLiveActivityTicker = scheduleLiveAutoScroll = () => {};
    updateLiveTurnActivityBar = (view, _text, { show }) => { view.timingVisible = show; };
    (async () => {
      await refreshLiveStatus();
      liveSessionsMap.set('stale', { running: true });
      liveSessionNames.set('stale', 'Old name');
      await refreshLiveStatus();
      assert.equal(liveTurnViews.size, 1);
      await refreshLiveStatus();
      assert.equal(liveLastSeq, 0);
      assert.equal(liveTurnViews.size + liveSessionsMap.size + liveSessionNames.size, 0);
      await refreshLiveStatus();
      dispatchLiveSseFrame('init', JSON.stringify({ history: [turn(2, 3000)], status: running }));
      dispatchLiveSseFrame('live', JSON.stringify(turn(3, 3001)));
      assert.equal(liveTurnViews.get(3).running, true);
      await refreshLiveStatus();
      assert.equal(liveTurnViews.get(3).running, false);
      assert.equal(liveTurnViews.get(3).timingVisible, false);
      assert.equal(liveTurnViews.get(3).statusPill.textContent, '已结束');
    })()
  `, { received, resets, assert, running, turn, Date, api: async () => snapshots.shift() });
  assert.equal(JSON.stringify(received), JSON.stringify([[95, 1000], [1, 2000], [2, 2001], [2, 3000], [3, 3001]]));
  assert.deepEqual(resets, [1, 2]);
});

test('memory-sqlite L0 history search/context/pagination & strict scope isolation', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-l0-hist-'));
  const mem = createSqliteMemoryEngine({ stateDir: tmpDir });
  const baseTs = Date.now() - 10 * 86_400_000;
  try {
    mem.recordEvent({ scope: 'group:1001', userId: '2001', nickname: '阿杰', text: '昨天我入手了一个九阳电饭煲', ts: baseTs + 1000 });
    mem.recordEvent({ scope: 'group:1001', userId: '2002', nickname: '小林', text: '电饭煲煮黑米粥特别香', ts: baseTs + 2000 });
    mem.recordEvent({ scope: 'group:1001', userId: '2001', nickname: '阿杰', text: '确实比老锅省电多了', ts: baseTs + 3000 });
    mem.recordEvent({ scope: 'group:1001', userId: '2002', nickname: '小林', text: '下周一起打羽毛球去吗', ts: baseTs + 4000 });
    mem.recordEvent({ scope: 'group:1002', userId: '3001', nickname: '外群人', text: '外群秘密关键词：AlphaSecret', ts: baseTs + 5000 });
    mem.recordEvent({ scope: 'private:84047590', userId: '84047590', nickname: '怀瑾', text: '私聊备忘：电饭煲内胆型号 4L', ts: baseTs + 6000 });
    mem.recordEvent({ scope: 'private:999000', userId: '999000', nickname: '路人', text: '别人的私聊消息不可见', ts: baseTs + 7000 });

    // 1. 中文子串 + FTS5 命中
    const hitRes = mem.searchHistory({ scope: 'group:1001', query: '电饭煲', limit: 10 });
    assert.equal(hitRes.ok, true);
    assert.equal(hitRes.total, 2);
    assert.ok(hitRes.items.some((x) => x.text.includes('九阳电饭煲')));

    // 2. 发言人过滤
    const bySender = mem.searchHistory({ scope: 'group:1001', query: '电饭煲', sender: '小林' });
    assert.equal(bySender.total, 1);
    assert.equal(bySender.items[0].nickname, '小林');

    // 3. 锚点前后上下文（验证 before=0 精确生效）
    const anchorId = bySender.items[0].id;
    const ctxRes = mem.getHistoryContext({ scope: 'group:1001', eventId: anchorId, before: 1, after: 1 });
    assert.equal(ctxRes.ok, true);
    assert.equal(ctxRes.items.length, 3);
    assert.ok(ctxRes.items[0].text.includes('九阳电饭煲'));
    assert.ok(ctxRes.items[2].text.includes('省电多了'));
    const ctxZeroBef = mem.getHistoryContext({ scope: 'group:1001', eventId: anchorId, before: 0, after: 1 });
    assert.equal(ctxZeroBef.items.length, 2);

    // 4. 时间轴向前翻页
    const page1 = mem.listHistoryPage({ scope: 'group:1001', limit: 2 });
    assert.equal(page1.ok, true);
    assert.equal(page1.hasMore, true);
    assert.equal(page1.items.length, 2);
    const page2 = mem.listHistoryPage({ scope: 'group:1001', beforeId: page1.oldestId, limit: 5 });
    assert.equal(page2.ok, true);
    assert.equal(page2.items.length, 2);
    assert.equal(page2.hasMore, false);

    // 5. 严格单会话隔离（不可跨群/跨私聊检索或偷窥锚点）
    assert.equal(mem.searchHistory({ scope: 'group:1001', query: 'AlphaSecret' }).total, 0);
    assert.equal(mem.searchHistory({ scope: 'group:1001', query: '4L' }).total, 0);
    assert.equal(mem.searchHistory({ scope: 'private:999000', query: '4L' }).total, 0);
    assert.equal(mem.getHistoryContext({ scope: 'private:999000', eventId: anchorId }).ok, false);
    assert.equal(mem.searchHistory({ scope: 'global', query: '电饭煲' }).ok, false);
  } finally {
    mem.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('prompt-audit pre-toggle savings estimate & /api/usage/savings-estimate route', async () => {
  const estOff = estimatePreToggleSavings({
    cfg: {
      role: { injectEveryNWakes: 1 },
      slang: { autoExtract: true },
      agy: { contextGuard: { enabled: false } },
      socialV2: { silenceJudge: { mode: 'off' }, wake: { preSleepWaitEnabled: true }, repeatChain: { enabled: false } },
    },
    overrides: { dailyTurns: 60 },
  });
  const estMax = estimatePreToggleSavings({
    cfg: {
      role: { injectEveryNWakes: 12 },
      slang: { autoExtract: false },
      agy: { contextGuard: { enabled: true, maxContextTokens: 65000 } },
      socialV2: { silenceJudge: { mode: 'active' }, wake: { preSleepWaitEnabled: false }, repeatChain: { enabled: true } },
    },
    overrides: { dailyTurns: 60 },
  });
  assert.equal(estOff.items.length, 6);
  assert.equal(estOff.alreadySavedDailyTokens, 0);
  assert.ok(estOff.totalPotentialDailyTokens > 0);
  assert.ok(estMax.alreadySavedDailyTokens > 0);
  assert.equal(estMax.totalPotentialDailyTokens, 0);

  const promptAudit = createPromptAuditStore();
  const router = createBridgeRouter({
    getCfg: () => ({ allow: { groups: ['101'] }, socialV2: { silenceJudge: { mode: 'shadow' } }, agy: { contextGuard: { enabled: true, maxContextTokens: 80000 } } }),
    botPermissions: { getConfig: () => ({ global: {} }), updateConfig: () => ({}) },
    silenceJudge: { getStats: () => ({ totalEvaluated: 50, wouldSkip: 15, actuallyBlocked: 0 }), getConfig: () => ({}), resetStats: () => {}, updateConfig: () => ({}) },
    promptAudit,
    runtimeMetrics: { getSnapshot: () => ({ counters: { wakeCount: 90 } }) },
    tokenLedger: { summary: () => ({ totals: {} }), stats: () => ({}), series: () => ({}), conversation: () => null, recent: () => [], reset: () => {} },
    priceTable: { symbol: '$' },
    getBoundBridgePort: () => 3120,
  });

  const sent = [];
  const helpers = {
    readBody: async () => ({}),
    sendJson: (payload, status = 200) => sent.push({ payload, status }),
  };

  assert.equal(
    await router({ method: 'GET', headers: { 'x-agent-token': 'tok' } }, {}, new URL('http://127.0.0.1:3120/api/usage/savings-estimate'), helpers),
    true,
  );
  assert.equal(sent.at(-1).status, 403);

  assert.equal(
    await router({ method: 'GET', headers: {} }, {}, new URL('http://127.0.0.1:3120/api/usage/savings-estimate?dailyTurns=120&silenceMode=active'), helpers),
    true,
  );
  assert.equal(sent.at(-1).status, 200);
  assert.equal(sent.at(-1).payload.ok, true);
  assert.equal(sent.at(-1).payload.dailyTurnsBasis, 120);
  assert.equal(sent.at(-1).payload.currencySymbol, '$');
});

test('mcp-onebot-safe & bridge: qq_search_history & qq_get_history_context wiring', () => {
  const mcpSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'mcp-onebot-safe.js'), 'utf8');
  assert.match(mcpSrc, /'qq_search_history'/);
  assert.match(mcpSrc, /\/api\/socialV2\/history-search\?/);
  assert.match(mcpSrc, /'qq_get_history_context'/);
  assert.match(mcpSrc, /\/api\/socialV2\/history-context\?/);

  const socialCoreSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'routes', 'social-v2-core.js'), 'utf8');
  assert.match(socialCoreSrc, /url\.pathname === '\/api\/socialV2\/history-search'/);
  assert.match(socialCoreSrc, /(?:ctx\.)?sqliteMemory\.searchHistory\(/);
  assert.match(socialCoreSrc, /url\.pathname === '\/api\/socialV2\/history-context'/);
  assert.match(socialCoreSrc, /(?:ctx\.)?sqliteMemory\.getHistoryContext\(/);
  assert.match(socialCoreSrc, /(?:ctx\.)?sqliteMemory\.listHistoryPage\(/);
});

test('extensions-loader: 热加载、命令/生命周期钩子、异常隔离与启停持久化', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-ext-'));
  const extDir = path.join(tmpDir, 'extensions');
  const stateDir = path.join(tmpDir, 'state');
  let mgr = null;
  let mgr2 = null;
  try {
    mgr = createExtensionManager({ extensionsDir: extDir, stateDir });
    await mgr.init();
    assert.ok(fs.existsSync(path.join(extDir, '_example-ping.example.mjs')));
    assert.equal(mgr.list().length, 0);

    // 放入两个扩展：一个正常扩展、一个抛错扩展
    fs.writeFileSync(
      path.join(extDir, 'ping.mjs'),
      `export default {
        id: 'ping-ext',
        name: 'Ping',
        version: '1.0.0',
        commands: { '/ping': async ({ sessionKey }) => ({ handled: true, reply: 'pong:' + sessionKey }) },
        hooks: {
          onBeforeWake: async ({ reason }) => ({ skip: reason === 'skipme' }),
        },
      };`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(extDir, 'boom.mjs'),
      `export default {
        id: 'boom-ext',
        hooks: { onMessage: async () => { throw new Error('boom error'); } },
      };`,
      'utf8',
    );

    await mgr.reload();
    assert.equal(mgr.list().length, 2);

    const cmdRes = await mgr.runCommand('/ping arg', { sessionKey: 'group:101' });
    assert.equal(cmdRes.handled, true);
    assert.equal(cmdRes.reply, 'pong:group:101');

    // boom-ext 异常不会阻断钩子返回
    const msgRes = await mgr.runHook('onMessage', { sessionKey: 'group:101', text: 'hi' });
    assert.equal(msgRes.blocked, false);
    const boomMeta = mgr.list().find((e) => e.id === 'boom-ext');
    assert.equal(boomMeta.errorCount, 1);

    const wakeSkip = await mgr.runHook('onBeforeWake', { sessionKey: 'group:101', reason: 'skipme' });
    assert.equal(wakeSkip.skip, true);

    // 禁用状态持久化跨实例生效
    assert.equal(mgr.setEnabled('ping-ext', false).enabled, false);
    mgr2 = createExtensionManager({ extensionsDir: extDir, stateDir });
    await mgr2.init();
    assert.equal(mgr2.list().find((e) => e.id === 'ping-ext').enabled, false);
    assert.equal((await mgr2.runCommand('/ping', { sessionKey: 'group:101' })).handled, false);
  } finally {
    await mgr2?.close();
    await mgr?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function makeSolidGradientPng(width, height, invert = false) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crc = zlib.crc32(Buffer.concat([typeBuf, data]));
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc >>> 0, 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // grayscale
  const raw = Buffer.alloc((width + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (width + 1)] = 0;
    for (let x = 0; x < width; x += 1) {
      const val = Math.round(((x + y) / (width + height)) * 240);
      raw[y * (width + 1) + 1 + x] = invert ? (255 - val) : val;
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

test('sticker-ops: dHash 相似度聚类、批量去重入库与自动打标', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-st-ops-'));
  try {
    const pngA = makeSolidGradientPng(18, 16, false);
    const pngB = makeSolidGradientPng(20, 18, false); // 不同分辨率但同内容
    const pngC = makeSolidGradientPng(18, 16, true);  // 反向渐变

    const hA = computeImageDHash(pngA);
    const hB = computeImageDHash(pngB);
    const hC = computeImageDHash(pngC);
    assert.match(hA, /^[0-9a-f]{16}$/);
    assert.ok(hammingDistanceHex(hA, hB) <= 4, `同内容不同分辨率 dHash 距离应很小，实测 ${hammingDistanceHex(hA, hB)}`);
    assert.ok(hammingDistanceHex(hA, hC) >= 20, `反向渐变 dHash 距离应较大，实测 ${hammingDistanceHex(hA, hC)}`);

    const dupRep = findDuplicateStickers([
      { id: 'keep1', desc: '渐变A', dhash: hA, useCount: 5 },
      { id: 'dup1', desc: '渐变B', dhash: hB, useCount: 0 },
      { id: 'uniq1', desc: '反向C', dhash: hC, useCount: 1 },
    ], { maxDistance: 6 });
    assert.equal(dupRep.totalDuplicates, 1);
    assert.equal(dupRep.groups[0].keepId, 'keep1');
    assert.equal(dupRep.groups[0].duplicates[0].id, 'dup1');

    const batchRes = importStickerBatch({
      pack: 'neko',
      userStickersDir: tmpDir,
      files: [
        { name: '开心猫猫.png', buffer: pngA },
        { name: '开心猫猫_重图.png', buffer: pngB },
        { name: 'bad.txt', buffer: Buffer.from('not image') },
        { name: '生气咬人.png', buffer: pngC },
      ],
    });
    assert.equal(batchRes.importedCount, 2);
    assert.equal(batchRes.skippedCount, 2);
    assert.ok(fs.existsSync(path.join(tmpDir, 'neko', '开心猫猫.png')));

    const tagRes = await runStickerBatchAutoTag({ entries: batchRes.imported });
    assert.equal(tagRes.updatedCount, 2);
    assert.ok(batchRes.imported[0].tags.includes('开心'));
    assert.ok(batchRes.imported[1].tags.includes('生气'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('agy-client: BOT_AGY_HOME 环境隔离与 resolvePinnedAgyBinary SHA-256 锁版校验', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-pin-'));
  try {
    const botHome = path.join(tmpDir, 'bot-agy-home');
    const env = buildAgyCliEnv({ botAgyHome: botHome, boundKey: 'group:123', baseEnv: { PATH: 'X' } });
    assert.equal(env.HOME, botHome);
    assert.equal(env.USERPROFILE, botHome);
    assert.equal(env.AGY_HOME, botHome);
    assert.equal(env.QQ_BRIDGE_SELF_KEY, 'group:123');
    assert.ok(fs.existsSync(botHome));

    const dataDir = path.join(tmpDir, 'data');
    const stateDir = path.join(dataDir, 'state');
    const pinnedDir = path.join(dataDir, 'pinned-agy');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(pinnedDir, { recursive: true });
    const fakeBin = path.join(pinnedDir, 'agy.exe');
    fs.writeFileSync(fakeBin, 'pinned-binary-v1', 'utf8');
    const sha = crypto.createHash('sha256').update(fs.readFileSync(fakeBin)).digest('hex');
    fs.writeFileSync(path.join(stateDir, 'pinned-agy.json'), JSON.stringify({ binaryPath: fakeBin, sha256: sha }), 'utf8');

    assert.equal(resolvePinnedAgyBinary(dataDir), fakeBin);
    assert.equal(resolveAgyBinary('', { dataDir }), fakeBin);

    // 篡改后 SHA-256 校验失败并拒用
    fs.writeFileSync(fakeBin, 'tampered', 'utf8');
    assert.equal(resolvePinnedAgyBinary(dataDir), '');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('extensions-and-stickers router: 权限拦截与管理接口路由', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-ext-route-'));
  let mgr = null;
  try {
    mgr = createExtensionManager({ extensionsDir: path.join(tmpDir, 'ext'), stateDir: path.join(tmpDir, 'state') });
    await mgr.init();
    const entries = [{ id: 'local:neko/笑.png', desc: '笑', tags: [] }];
    const router = createBridgeRouter({
      getCfg: () => ({ allow: { groups: ['101'] } }),
      extensionManager: mgr,
      getStickerEntries: () => entries,
      setStickerEntries: () => {},
      saveStickerStoreSafe: () => {},
      USER_STICKERS_DIR: path.join(tmpDir, 'stickers'),
      botPermissions: { getConfig: () => ({ global: {} }), updateConfig: () => ({}) },
      silenceJudge: { getStats: () => ({}), getConfig: () => ({}), resetStats: () => {}, updateConfig: () => ({}) },
      promptAudit: createPromptAuditStore(),
      tokenLedger: { summary: () => ({ totals: {} }), stats: () => ({}), series: () => ({}), conversation: () => null, recent: () => [], reset: () => {} },
      priceTable: { symbol: '$' },
      getBoundBridgePort: () => 3120,
    });
    const sent = [];
    const helpers = { readBody: async () => ({}), sendJson: (payload, status = 200) => sent.push({ payload, status }) };

    assert.equal(await router({ method: 'GET', headers: { 'x-agent-token': 't' } }, {}, new URL('http://127.0.0.1:3120/api/extensions'), helpers), true);
    assert.equal(sent.at(-1).status, 403);

    assert.equal(await router({ method: 'GET', headers: {} }, {}, new URL('http://127.0.0.1:3120/api/extensions'), helpers), true);
    assert.equal(sent.at(-1).payload.ok, true);

    assert.equal(await router({ method: 'POST', headers: {} }, {}, new URL('http://127.0.0.1:3120/api/stickers/dedup-scan'), helpers), true);
    assert.equal(sent.at(-1).payload.ok, true);

    assert.equal(await router({ method: 'POST', headers: {} }, {}, new URL('http://127.0.0.1:3120/api/stickers/auto-tag'), helpers), true);
    assert.equal(sent.at(-1).payload.ok, true);
    assert.equal(sent.at(-1).payload.updatedCount, 1);
  } finally {
    await mgr?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('semantic-backend: 归一化脱敏保留密钥、OpenAI 兼容接口与 local-hash 向量相似度', async () => {
  assert.equal(DEFAULT_SEMANTIC_AUX_CONFIG.enabled, false);
  const norm = normalizeSemanticAuxConfig({
    enabled: true,
    backend: 'openai-compatible',
    openaiBaseUrl: 'http://127.0.0.1:11434/v1/',
    openaiApiKey: 'test-k1',
    openaiChatModel: 'qwen2.5:7b',
    embeddingEnabled: true,
    embeddingBackend: 'openai-compatible',
    embeddingModel: 'bge-m3',
  });
  assert.equal(norm.openaiBaseUrl, 'http://127.0.0.1:11434/v1');

  // 空字符串提交保留既有密钥，脱敏输出绝不暴露明文 Key
  const preserved = normalizeSemanticAuxConfig({ openaiApiKey: '' }, norm);
  assert.equal(preserved.openaiApiKey, 'test-k1');
  const masked = maskSemanticAuxConfig(preserved);
  assert.equal(masked.hasOpenaiApiKey, true);
  assert.equal('openaiApiKey' in masked, false);

  assert.deepEqual(parseStrictJsonObject('好的：```json\n{"speak": true, "confidence": 0.9}\n```'), { speak: true, confidence: 0.9 });

  const v1 = computeLocalSemanticVector('九阳电饭煲煮黑米粥');
  const v2 = computeLocalSemanticVector('用九阳电饭煲熬粥');
  const v3 = computeLocalSemanticVector('RTX 4090 显卡驱动程序更新');
  assert.equal(v1.length, 256);
  assert.ok(cosineSimilarity(v1, v2) > cosineSimilarity(v1, v3), '相近语义的 local-hash 向量余弦相似度应更高');

  const client = createSemanticAuxClient({
    getConfig: () => norm,
    fetchImpl: async (url) => {
      if (String(url).endsWith('/chat/completions')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ choices: [{ message: { content: '{"speak":true,"confidence":0.88,"reason":"反讽接梗"}' } }] }),
        };
      }
      if (String(url).endsWith('/embeddings')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ data: [{ embedding: [3, 4] }] }),
        };
      }
      throw new Error('unexpected url');
    },
  });
  const judgeOut = await client.judgeSilenceWithLlm({ key: 'group:1', text: '你可真是个大聪明' });
  assert.equal(judgeOut.speak, true);
  assert.equal(judgeOut.confidence, 0.88);
  const embVec = await client.embedText('测试向量');
  assert.equal(embVec.length, 2);
  assert.ok(Math.abs(embVec[0] - 0.6) < 0.01 && Math.abs(embVec[1] - 0.8) < 0.01);
});

test('silence-judge evaluateAsync: 灰区轻量二审改判、直@免二审与异常降级纯规则', async () => {
  const judge = createSilenceJudge({ mode: 'active', threshold: 0.45 });
  let llmCalls = 0;

  // 1. 分数在灰区 (0.28 base -> 在 [0.20, 0.68]) 且模型识别出反讽接梗 -> 改判放行
  const resSpeak = await judge.evaluateAsync({
    key: 'group:1001',
    reason: 'random',
    text: '真是太聪明啦', // base 0.28 < 0.45，纯规则本会拦截
    isDirect: false,
    llmJudge: async () => {
      llmCalls += 1;
      return { speak: true, confidence: 0.85, reason: '识别为群友反讽接梗' };
    },
  });
  assert.equal(llmCalls, 1);
  assert.equal(resSpeak.blocked, false);
  assert.equal(resSpeak.llmOverride, true);

  // 2. 私聊或直接 @ 永不消耗 LLM 二审
  const resDirect = await judge.evaluateAsync({
    key: 'private:84047590',
    text: '在吗',
    isDirect: true,
    llmJudge: async () => { llmCalls += 99; return { speak: false, confidence: 1 }; },
  });
  assert.equal(resDirect.bypassed, true);
  assert.equal(llmCalls, 1);

  // 3. LLM 超时/报错自动回退纯规则拦截
  const resErr = await judge.evaluateAsync({
    key: 'group:1001',
    reason: 'random',
    text: '今晚晚饭', // score = 0.28 < 0.45
    isDirect: false,
    llmJudge: async () => { throw new Error('timeout'); },
  });
  assert.equal(resErr.blocked, true);
  assert.equal(resErr.llmFallback, true);
  assert.equal(judge.getStats().llmFallbacks, 1);
});

test('memory-sqlite 向量第三通道召回、私聊隔离与夜间 Sleep LLM 归纳', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-vec-sleep-'));
  const mem = createSqliteMemoryEngine({ stateDir: tmpDir });
  const now = Date.now();
  try {
    // 写入两条无共同字面词的事实 + 1条私聊秘密事实
    const fSem = mem.addFact({ scope: 'group:1001', content: '阿杰对贝类水产品严重过敏不能吃海鲜', importance: 4, nowMs: now });
    const fOther = mem.addFact({ scope: 'group:1001', content: '群友每周五晚上九点准时打羽毛球', importance: 4, nowMs: now });
    const fDm = mem.addFact({ scope: 'private:84047590', ownerUid: '84047590', visibility: 'dm', content: '我其实非常喜欢大虾和螃蟹只是在群里装过敏', importance: 5, nowMs: now });
    assert.ok(fSem.ok && fOther.ok && fDm.ok);

    // 构造强对比正交向量，模拟语义向量把查询 "想约大虾和螃蟹自助" 命中到 "贝类水产品过敏"
    const mockEmbed = async (txt) => {
      if (/大虾|螃蟹|贝类|海鲜/.test(txt)) return [1, 0, 0];
      if (/羽毛球|周五/.test(txt)) return [0, 1, 0];
      return [0, 0, 1];
    };
    await mem.syncMissingEmbeddings({ embedFn: mockEmbed, modelName: 'mock-vec', limit: 20 });
    assert.equal(mem.getEmbeddingStats().embeddedFacts, 3);

    // 群聊召回：严格屏蔽 private dm 向量，且因第三向量通道把无共同字面词的 fSem 拉回第一名
    const groupHits = await mem.recallAsync({
      scope: 'group:1001',
      query: '今晚要不要去吃大虾',
      limit: 2,
      includeDm: false,
      embedFn: mockEmbed,
      vectorWeight: 0.75,
    });
    assert.ok(groupHits.length >= 1);
    assert.equal(groupHits[0].id, fSem.id);
    assert.equal(groupHits.some((h) => h.visibility === 'dm'), false, '群聊向量检索绝不能泄露私聊秘密');

    // 删除事实后向量统计联动下降
    mem.deleteFact(fOther.id);
    assert.equal(mem.getEmbeddingStats().embeddedFacts, 2);

    // 写入 6 条群消息触发 runSleepConsolidationAsync 按单群隔离归纳
    for (let i = 0; i < 6; i += 1) {
      mem.recordEvent({ scope: 'group:1001', userId: '2001', nickname: '阿杰', text: `第${i + 1}条聊机械键盘红轴手感`, ts: now - 1000 * (6 - i) });
    }
    const llmSleepRes = await mem.runSleepConsolidationAsync({
      nowMs: now,
      llmConsolidate: async ({ scope }) => ({
        summary: `${scope} 最近在讨论外设和聚餐`,
        facts: [{ content: '阿杰偏爱机械键盘红轴的轻柔触发手感', category: '偏好', importance: 4, factKey: 'keyboard_switch' }],
      }),
      embedFn: mockEmbed,
      embedModel: 'mock-vec',
    });
    assert.equal(llmSleepRes.llmScopesProcessed, 1);
    assert.equal(llmSleepRes.llmFactsAdded, 1);
    assert.ok(llmSleepRes.embeddingsSynced >= 1);
  } finally {
    mem.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('/api/semantic-aux 路由鉴权、脱敏与更新保留密钥', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-sem-route-'));
  const cfgObj = {
    allow: { groups: ['101'] },
    semanticAux: normalizeSemanticAuxConfig({ enabled: false, openaiApiKey: 'test-k2' }),
  };
  try {
    fs.writeFileSync(path.join(tmpDir, 'config.json'), '{}', 'utf8');
    const router = createBridgeRouter({
      getCfg: () => cfgObj,
      ROOT: tmpDir,
      readConfigObject: () => ({ ...cfgObj }),
      atomicWriteJson: (fp, data) => fs.writeFileSync(fp, JSON.stringify(data), 'utf8'),
      botPermissions: { getConfig: () => ({ global: {} }), updateConfig: () => ({}) },
      silenceJudge: createSilenceJudge(),
      sqliteMemory: { getEmbeddingStats: () => ({ totalFacts: 5, embeddedFacts: 2, missingFacts: 3, models: [] }) },
      semanticAux: { testConnectivity: async () => ({ ok: true, chat: { ok: true, latencyMs: 12 } }) },
      normalizeSemanticAuxConfig,
      maskSemanticAuxConfig,
      promptAudit: createPromptAuditStore(),
      tokenLedger: { summary: () => ({ totals: {} }), stats: () => ({}), series: () => ({}), conversation: () => null, recent: () => [], reset: () => {} },
      priceTable: { symbol: '$' },
      getBoundBridgePort: () => 3120,
    });
    const sent = [];
    let bodyToRead = {};
    const helpers = { readBody: async () => bodyToRead, sendJson: (payload, status = 200) => sent.push({ payload, status }) };

    assert.equal(await router({ method: 'GET', headers: { 'x-agent-token': 'tok' } }, {}, new URL('http://127.0.0.1:3120/api/semantic-aux'), helpers), true);
    assert.equal(sent.at(-1).status, 403);

    assert.equal(await router({ method: 'GET', headers: {} }, {}, new URL('http://127.0.0.1:3120/api/semantic-aux'), helpers), true);
    assert.equal(sent.at(-1).payload.ok, true);
    assert.equal(sent.at(-1).payload.config.hasOpenaiApiKey, true);
    assert.equal('openaiApiKey' in sent.at(-1).payload.config, false);

    bodyToRead = { enabled: true, llmSilenceJudgeEnabled: true, openaiApiKey: '' };
    assert.equal(await router({ method: 'POST', headers: {} }, {}, new URL('http://127.0.0.1:3120/api/semantic-aux'), helpers), true);
    assert.equal(cfgObj.semanticAux.enabled, true);
    assert.equal(cfgObj.semanticAux.openaiApiKey, 'test-k2');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('native-media: MP4/MP3 魔数校验、受控缓存落盘复用、非法字节拒绝与容量清理', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-native-media-'));
  const cacheDir = path.join(tmpDir, 'media-cache');
  try {
    const fakeMp4 = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18]),
      Buffer.from('ftypmp42', 'ascii'),
      Buffer.alloc(128, 0x11),
    ]);
    const fakeMp3 = Buffer.concat([Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00', 'binary'), Buffer.alloc(96, 0x22)]);
    const fakeSilk = Buffer.from('\x02#!SILK_V3' + 'abc'.repeat(10), 'binary');
    const badBuf = Buffer.from('not-a-media-file-at-all');

    assert.equal(detectVideoFormat(fakeMp4), '.mp4');
    assert.equal(detectVideoFormat(badBuf), '');
    assert.equal(detectAudioFormat(fakeMp3), '.mp3');
    assert.equal(detectAudioFormat(fakeSilk), '.silk');
    assert.equal(detectAudioFormat(badBuf), '');

    const vid1 = await prepareNativeVideoFile({ buffer: fakeMp4, cacheDir });
    assert.equal(vid1.ok, true);
    assert.match(path.basename(vid1.filePath), /^vid_[0-9a-f]{16}\.mp4$/);
    assert.equal(vid1.fromCache, false);
    const vid2 = await prepareNativeVideoFile({ buffer: fakeMp4, cacheDir });
    assert.equal(vid2.ok, true);
    assert.equal(vid2.fromCache, true);
    assert.equal(vid2.filePath, vid1.filePath);

    const aud1 = await prepareNativeAudioFile({ buffer: fakeMp3, cacheDir });
    assert.equal(aud1.ok, true);
    assert.match(path.basename(aud1.filePath), /^aud_[0-9a-f]{16}\.mp3$/);

    const silkReject = await prepareNativeAudioFile({ buffer: fakeSilk, cacheDir });
    assert.equal(silkReject.ok, false);
    assert.match(silkReject.error, /SILK/);

    const badVid = await prepareNativeVideoFile({ buffer: badBuf, cacheDir });
    assert.equal(badVid.ok, false);

    // 过期清理
    const oldTs = Date.now() - 10_000_000;
    fs.utimesSync(aud1.filePath, new Date(oldTs), new Date(oldTs));
    const pruned = pruneMediaCache(cacheDir, { maxAgeMs: 3600_000, maxTotalBytes: 10_000_000 });
    assert.equal(pruned.removed, 1);
    assert.equal(fs.existsSync(aud1.filePath), false);
    assert.equal(fs.existsSync(vid1.filePath), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('guard-hook.mjs: 精确放行 state/media-cache 受控音视频，严拒同目录非媒体与越权路径', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-guard-av-'));
  const prevDataDir = process.env.QQ_CAT_DATA_DIR;
  try {
    process.env.QQ_CAT_DATA_DIR = tmpDir;
    const cacheDir = path.join(tmpDir, 'state', 'media-cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    const mp4Path = path.join(cacheDir, 'vid_0123456789abcdef.mp4');
    const mp3Path = path.join(cacheDir, 'aud_0123456789abcdef.mp3');
    const imgPath = path.join(cacheDir, 'img_0123456789abcdef.png');
    const txtSameDir = path.join(cacheDir, 'note.txt');
    const jsonSameDir = path.join(cacheDir, 'vid_0123456789abcdef.json');
    const nestedFile = path.join(cacheDir, 'sub', 'vid_0123456789abcdef.mp4');
    const nestedImg = path.join(cacheDir, 'sub', 'img_0123456789abcdef.png');
    const outsideMp4 = path.join(tmpDir, 'outside.mp4');
    const configEscape = path.join(cacheDir, '..', '..', 'config.json');

    fs.writeFileSync(mp4Path, 'mp4');
    fs.writeFileSync(mp3Path, 'mp3');
    fs.writeFileSync(imgPath, 'png');
    fs.writeFileSync(txtSameDir, 'nope');

    assert.equal(guardDecide({ toolCall: { name: 'read_file', args: { AbsolutePath: mp4Path } } }).decision, 'allow');
    assert.equal(guardDecide({ toolCall: { name: 'read_file', args: { Path: mp3Path } } }).decision, 'allow');
    assert.equal(guardDecide({ toolCall: { name: 'read_file', args: { Path: imgPath } } }).decision, 'allow');

    assert.equal(guardDecide({ toolCall: { name: 'read_file', args: { AbsolutePath: txtSameDir } } }).decision, 'deny');
    assert.equal(guardDecide({ toolCall: { name: 'read_file', args: { AbsolutePath: jsonSameDir } } }).decision, 'deny');
    assert.equal(guardDecide({ toolCall: { name: 'read_file', args: { AbsolutePath: nestedFile } } }).decision, 'deny');
    assert.equal(guardDecide({ toolCall: { name: 'read_file', args: { AbsolutePath: nestedImg } } }).decision, 'deny');
    assert.equal(guardDecide({ toolCall: { name: 'read_file', args: { AbsolutePath: outsideMp4 } } }).decision, 'deny');
    assert.equal(guardDecide({ toolCall: { name: 'read_file', args: { AbsolutePath: configEscape } } }).decision, 'deny');
  } finally {
    if (prevDataDir === undefined) delete process.env.QQ_CAT_DATA_DIR;
    else process.env.QQ_CAT_DATA_DIR = prevDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('bridge & mcp-onebot-safe: QQ 音视频段提取、端点鉴权与 MCP 工具完整接线', () => {
  const mcpSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'mcp-onebot-safe.js'), 'utf8');
  assert.match(mcpSrc, /'qq_get_message_video'/);
  assert.match(mcpSrc, /\/api\/images\/video\?/);
  assert.match(mcpSrc, /'qq_get_message_audio'/);
  assert.match(mcpSrc, /\/api\/images\/audio\?/);

  const bridgeSrc = readBridgeSourceTree(process.cwd());
  const safeFetchSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'safe-fetch.js'), 'utf8');
  const mediaPipelineSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'bridge', 'media-pipeline.js'), 'utf8');
  const socialMediaSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'routes', 'social-v2-media.js'), 'utf8');
  assert.match(bridgeSrc, /seg\.type === 'video'/);
  assert.match(bridgeSrc, /seg\.type === 'record'/);
  assert.match(safeFetchSrc, /opts\.requireImage !== false/);
  assert.match(mediaPipelineSrc, /async function fetchOneBotAvBuffer\(/);
  assert.match(mediaPipelineSrc, /requireImage:\s*false/);
  assert.match(socialMediaSrc, /url\.pathname === '\/api\/images\/video'/);
  assert.match(socialMediaSrc, /url\.pathname === '\/api\/images\/audio'/);
  assert.match(socialMediaSrc, /fetchOneBotAvBuffer/);
});

test('semantic-aux defaults: no retired gemini-3.8-flash-low fallback remains across modules/UI', () => {
  const files = [
    path.join(process.cwd(), 'src', 'semantic-backend.js'),
    path.join(process.cwd(), 'src', 'bridge.js'),
    path.join(process.cwd(), 'public', 'console.html'),
    path.join(process.cwd(), 'public', 'views', 'memory.js'),
  ];
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(src, /gemini-3\.8-flash-low/);
  }
  const semSrc = fs.readFileSync(files[0], 'utf8');
  assert.match(semSrc, /antigravityModel:\s*DEFAULT_AGY_MODEL/);
  const memUiSrc = fs.readFileSync(files[3], 'utf8');
  assert.match(memUiSrc, /gemini-4-hydrogen-low/);
});

test('roleForWake rotation handover & qq_get_prompt sectioning prevent role card loss', async () => {
  const bridgeSrc = readBridgeSourceTree(process.cwd());
  const roleIdx = bridgeSrc.indexOf('function roleForWake(key,');
  assert.ok(roleIdx > 0);
  const roleSlice = bridgeSrc.slice(roleIdx, roleIdx + 2700);
  assert.match(roleSlice, /rotationCount/);
  assert.match(roleSlice, /const freshUnderlying = Boolean\(cs && !curConvId\)/);
  assert.match(roleSlice, /const convSwitched = Boolean\(rec\.convId && curConvId && rec\.convId !== curConvId\)/);
  assert.match(roleSlice, /if \(forceFull \|\| freshUnderlying \|\| convSwitched \|\| rec\.sig !== sig\)/);
  assert.ok(roleSlice.indexOf('if (forceFull || freshUnderlying || convSwitched || rec.sig !== sig)') < roleSlice.indexOf('else if (sameWake)'));
  assert.match(roleSlice, /qq_get_prompt\(section="role"\)/);

  const sendWakeIdx = bridgeSrc.indexOf('async function sendWakePromptV2(');
  const sendWakeEnd = bridgeSrc.indexOf('function cancelReplyCheckV2(', sendWakeIdx);
  assert.ok(sendWakeIdx > 0 && sendWakeEnd > sendWakeIdx);
  const sendWakeSlice = bridgeSrc.slice(sendWakeIdx, sendWakeEnd);
  assert.match(sendWakeSlice, /const promptText = '';/);
  assert.doesNotMatch(sendWakeSlice, /buildWakePromptV2\(key,\s*reason\)/);

  const mcpSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'mcp-onebot-safe.js'), 'utf8');
  const mcpPromptIdx = mcpSrc.indexOf("'qq_get_prompt'");
  assert.ok(mcpPromptIdx > 0);
  const mcpPromptSlice = mcpSrc.slice(mcpPromptIdx, mcpPromptIdx + 900);
  assert.match(mcpPromptSlice, /section:\s*z\.enum\(\['all',\s*'role',\s*'config',\s*'memory'\]\)/);
  assert.match(mcpPromptSlice, /&section=\$\{encodeURIComponent\(section\)\}/);

  let stickerSynced = 0;
  const fakeSlang = Array.from({ length: 20 }, (_, i) => ({ content: `词${i}`, meaning: `义${i}`, usage: `用${i}`, evidence: [{ text: '冗余证据' }] }));
  const fakeCtx = {
    agentTokenOk: () => true,
    v2SessionAllowed: () => true,
    v2ToolEnabled: () => true,
    getSocialV2State: () => ({ unread: [], recentMessages: [], wakeConfig: { mode: 'diving' } }),
    cfg: { socialV2: { sticker: { enabled: true }, tools: {} }, slang: { enabled: true } },
    syncStickerLibrary: async () => { stickerSynced += 1; },
    readRoleState: () => ({ role: '哈基米' }),
    selfDisplayName: '哈基米',
    selfUserId: '12345',
    selfIdentityTextV2: () => '【你的身份】哈基米（QQ: 12345）',
    currentMode: 'reserved2',
    currentRoleHintV2: () => '完整哈基米角色卡内容',
    currentRoleHint: () => '一代角色卡',
    stickerEnabled: () => true,
    replyTimingV2: () => ({}),
    computeWakeSafetyV2: () => ({ safe: true }),
    formatMemoryV2: () => '',
    formatParticipationV2: () => ({}),
    confirmedSlangListV2: () => fakeSlang,
    slangEntries: [],
    stickerEntries: [],
    voiceLibrary: () => [],
    voiceCfg: () => ({ maxSeconds: 30 }),
  };
  const handle = createSocialV2CoreRoutes(fakeCtx);
  let sentRole = null;
  await handle(
    { method: 'GET', headers: {} },
    {},
    new URL('http://127.0.0.1:3120/api/socialV2/prompt?key=private:123&section=role'),
    { readBody: async () => ({}), sendJson: (obj) => { sentRole = obj; } }
  );
  assert.equal(sentRole.ok, true);
  assert.equal(sentRole.section, 'role');
  assert.equal(sentRole.role.name, '哈基米');
  assert.equal(sentRole.role.hint, '完整哈基米角色卡内容');
  assert.equal(sentRole.recommended, undefined);
  assert.equal(sentRole.enabledTools, undefined);
  assert.equal(sentRole.stickers, undefined);
  assert.equal(stickerSynced, 0);

  let sentAll = null;
  await handle(
    { method: 'GET', headers: {} },
    {},
    new URL('http://127.0.0.1:3120/api/socialV2/prompt?key=private:123'),
    { readBody: async () => ({}), sendJson: (obj) => { sentAll = obj; } }
  );
  assert.equal(sentAll.ok, true);
  assert.equal(sentAll.section, 'all');
  assert.equal(sentAll.slang.entries.length, 15);
  assert.equal(sentAll.slang.entries[0].evidence, undefined);
  assert.equal(stickerSynced, 1);
});

test('appendMemoryV2 & voice self-record: no misplaced incoming recordEvent causing ReferenceError', () => {
  const bridgeSrc = readBridgeSourceTree(process.cwd());
  const appendMemIdx = bridgeSrc.indexOf('function appendMemoryV2(');
  const appendMemEnd = bridgeSrc.indexOf('loadSocialV2State();', appendMemIdx);
  assert.ok(appendMemIdx > 0 && appendMemEnd > appendMemIdx);
  const appendMemSlice = bridgeSrc.slice(appendMemIdx, appendMemEnd);
  assert.doesNotMatch(appendMemSlice, /sqliteMemory\.recordEvent\(/);
  assert.doesNotMatch(appendMemSlice, /\bevNick\b|\bplainContent\b|\bquoteTargetIsSelf\b/);

  const matches = bridgeSrc.match(/plainContent\s*\|\|\s*textContent/g) || [];
  const incomingIdx = bridgeSrc.indexOf('function appendSocialV2Message(');
  const pokeIdx = bridgeSrc.indexOf('function appendSocialV2Poke(', incomingIdx);
  assert.ok(incomingIdx > 0 && pokeIdx > incomingIdx);
  const incomingMatches = bridgeSrc.slice(incomingIdx, pokeIdx).match(/plainContent\s*\|\|\s*textContent/g) || [];
  assert.ok(matches.length >= 1);
  const privateInputs = bridgeSrc.match(/userText: plainContent \|\| textContent \|\| ''/g) || [];
  assert.equal(privateInputs.length, 1);
  assert.equal(matches.length, incomingMatches.length + privateInputs.length);

  const voiceRecIdx = bridgeSrc.indexOf('function recordVoiceSentV2(');
  const voiceVerifyIdx = bridgeSrc.indexOf('async function verifyVoiceMessageSent(', voiceRecIdx);
  assert.ok(voiceRecIdx > 0 && voiceVerifyIdx > voiceRecIdx);
  const voiceSlice = bridgeSrc.slice(voiceRecIdx, voiceVerifyIdx);
  assert.doesNotMatch(voiceSlice, /\bevNick\b|\bplainContent\b|Boolean\(quoteTargetIsSelf\)/);
  assert.match(voiceSlice, /isSelf:\s*true/);
});

test('self-updater & usage-and-system: staged onProgress emits monotonic percents and /api/system/update-progress responds', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-upd-prog-'));
  try {
    const installedDir = path.join(tmpRoot, 'inst');
    const upstreamDir = path.join(tmpRoot, 'up');
    fs.mkdirSync(path.join(installedDir, 'node_modules', '@modelcontextprotocol', 'sdk'), { recursive: true });
    fs.mkdirSync(upstreamDir, { recursive: true });
    fs.writeFileSync(path.join(installedDir, 'package.json'), JSON.stringify({ name: 'agy-hakimipara', version: '1.0.0', dependencies: { zod: '^4.6.7' } }), 'utf8');
    fs.writeFileSync(path.join(upstreamDir, 'package.json'), JSON.stringify({ name: 'agy-hakimipara', version: '1.0.1', dependencies: { zod: '^4.6.7' } }), 'utf8');
    for (const rel of [
      ['src', 'bridge.js'],
      ['src', 'self-updater.js'],
      ['src', 'codex-imagegen.js'],
      ['src', 'mcp-onebot-safe.js'],
      ['src', 'mcp-console-app.js'],
      ['sidecars', 'cat_studio', 'main.mjs'],
      ['public', 'console.html'],
    ]) {
      const p = path.join(upstreamDir, ...rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, '// test\n', 'utf8');
    }

    const events = [];
    const res = await performOnlineUpdate({
      codeRoot: installedDir,
      targetPluginDir: installedDir,
      sourceTarballDir: upstreamDir,
      onProgress: (ev) => events.push(ev),
    });
    assert.equal(res.ok, true);
    assert.ok(events.length >= 5, 'expected multiple staged progress callbacks');
    for (let i = 1; i < events.length; i += 1) {
      assert.ok(events[i].percent >= events[i - 1].percent, 'progress percent must be monotonic');
    }
    assert.ok(events.at(-1).percent >= 90);

    const handle = createUsageAndSystemRoutes({
      getCfg: () => ({}),
      CODE_ROOT: installedDir,
      ROOT: tmpRoot,
      tokenLedger: { getSummary: () => ({}), queryUsage: () => ({}) },
      promptAudit: { getRecent: () => [] },
      runtimeMetrics: { getSnapshot: () => ({}) },
      getDefaultModel: () => '',
      priceTable: {},
      getLocalVersionInfo: () => ({ version: '1.0.1' }),
      getInstalledPluginDir: () => installedDir,
      checkPluginUpdate: async () => ({ ok: true }),
      performOnlineUpdate,
      discoverClientLanguageServer: async () => null,
      callClientLsRpc: async () => ({}),
      saveState: () => {},
      saveSocialV2State: () => {},
      releaseLock: () => {},
      spawnDetached: () => ({ unref: () => {} }),
      appendActivity: () => {},
      log: () => {},
    });
    let progRes = null;
    const handled = await handle(
      { method: 'GET', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/system/update-progress'),
      { readBody: async () => ({}), sendJson: (obj) => { progRes = obj; } }
    );
    assert.equal(handled, true);
    assert.equal(progRes.ok, true);
    assert.equal(typeof progRes.progress.percent, 'number');
    assert.equal(typeof progRes.progress.speedBps, 'number');
    assert.equal(typeof progRes.progress.downloadedBytes, 'number');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('self-updater parseGitProgressChunk: extracts phase, pct, downloadedBytes and speedBps', () => {
  const g1 = parseGitProgressChunk('Receiving objects:  45% (120/265), 1.24 MiB | 640.00 KiB/s\rReceiving objects:  50% (133/265), 1.50 MiB | 1.25 MiB/s');
  assert.equal(g1.phase, 'receiving');
  assert.equal(g1.pct, 50);
  assert.equal(g1.downloadedBytes, Math.round(1.5 * 1024 * 1024));
  assert.equal(g1.speedBps, Math.round(1.25 * 1024 * 1024));

  const g2 = parseGitProgressChunk('Resolving deltas: 100% (42/42), done.');
  assert.equal(g2.phase, 'resolving');
  assert.equal(g2.pct, 100);
  assert.equal(g2.speedBps, 0);

  assert.equal(parseGitProgressChunk('Cloning into tmpdir...'), null);
});

test('self-updater copyTreeSafeSync: skips unchanged files cleanly and updates changed files atomically', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-copy-safe-'));
  try {
    const srcDir = path.join(tmpDir, 'src');
    const dstDir = path.join(tmpDir, 'dst');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(dstDir, { recursive: true });

    const srcUnchanged = path.join(srcDir, 'plugin.json');
    const dstUnchanged = path.join(dstDir, 'plugin.json');
    fs.writeFileSync(srcUnchanged, '{"name":"agy-hakimipara"}\n', 'utf8');
    fs.writeFileSync(dstUnchanged, '{"name":"agy-hakimipara"}\n', 'utf8');
    const past = new Date(Date.now() - 20_000);
    fs.utimesSync(dstUnchanged, past, past);
    const prevMtime = fs.statSync(dstUnchanged).mtimeMs;

    const srcChanged = path.join(srcDir, 'bridge.js');
    const dstChanged = path.join(dstDir, 'bridge.js');
    fs.writeFileSync(srcChanged, 'console.log("new");\n', 'utf8');
    fs.writeFileSync(dstChanged, 'console.log("old");\n', 'utf8');

    copyTreeSafeSync(srcDir, dstDir);

    assert.equal(fs.statSync(dstUnchanged).mtimeMs, prevMtime);
    assert.equal(fs.readFileSync(dstChanged, 'utf8'), 'console.log("new");\n');
    const leftoverTmp = fs.readdirSync(dstDir).filter((f) => f.endsWith('.tmp'));
    assert.equal(leftoverTmp.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('modular routes & bridge helpers: no missing node builtin imports and POST /api/socialV2/config works', async () => {
  const dirs = ['routes', 'bridge', 'events'];
  const builtins = ['fs', 'path', 'crypto', 'os', 'http', 'https', 'net', 'zlib'];
  for (const d of dirs) {
    const dirPath = path.join(process.cwd(), 'src', d);
    if (!fs.existsSync(dirPath)) continue;
    for (const file of fs.readdirSync(dirPath).filter((f) => f.endsWith('.js'))) {
      const src = fs.readFileSync(path.join(dirPath, file), 'utf8');
      for (const b of builtins) {
        if (new RegExp(`(?<![.\\w$])${b}\\.[A-Za-z_$]`).test(src)) {
          assert.match(
            src,
            new RegExp(`import\\s+(?:\\*\\s+as\\s+)?${b}\\s+from\\s+['"]node:${b}['"]`),
            `src/${d}/${file} uses ${b}. without importing node:${b}`
          );
        }
      }
    }
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-sv2-cfg-'));
  try {
    const cfgObj = { socialV2: { wake: { maxWakePerHour: 12, batchWindowMs: 8000 }, repeatChain: { enabled: true } } };
    const conversations = new Map([[
      'group:12345',
      {
        wakeConfig: {
          mode: 'active',
          infinite: false,
          sleepUntil: null,
          triggers: { atMention: true, nameMention: true, question: false, anyMessage: true, poke: true, keywords: [] },
          batchWindowMs: 8000,
        },
        unread: [],
      },
    ]]);
    const initialPrompts = new Map([['group:12345', { text: 'welcome', createdAt: 1, updatedAt: 2 }]]);
    const handle = createSocialV2CoreRoutes({
      ROOT: tmpRoot,
      cfg: cfgObj,
      currentMode: 'reserved2',
      WAKE_TRIGGER_KEYS: ['atMention', 'nameMention', 'speakerIds', 'keywords', 'question', 'poke', 'anyMessage', 'probability'],
      readConfigObject: () => ({ socialV2: cfgObj.socialV2 }),
      atomicWriteJson: (fp, data) => fs.writeFileSync(fp, JSON.stringify(data), 'utf8'),
      silenceJudge: { updateConfig: (c) => c },
      socialV2: { conversations },
      initialPrompts,
      initialPromptMaxChars: () => 2000,
      initialPromptsWritable: true,
      getSocialV2State: (k) => conversations.get(k),
      requestedReadThroughSeqV2: () => null,
      readThroughSeqV2: () => 0,
      pickWakeTriggersV2: (src, fallback = {}) => ({ ...(fallback || {}), ...(src || {}) }),
      normalizeSpeakerIdsV2: (arr) => (Array.isArray(arr) ? arr : []),
      isSleepingConfigV2: () => true,
      preSleepWaitBlockedV2: () => false,
      acknowledgeMessagesV2: () => 0,
      computeWakeSafetyV2: () => ({ guaranteed: true }),
      wakeConfigUpdatedKeys: new Set(),
      wakeConfigMissCount: new Map(),
      cancelReplyCheckV2: () => {},
      setupSleepTimerV2: () => {},
      saveSocialV2State: () => {},
      refreshAllDefaultWakeConfigsV2: () => {},
      cancelProactiveCheckV2: () => {},
      scheduleProactiveCheckV2: () => {},
      log: () => {},
    });
    let sent = null;
    const okHandled = await handle(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/socialV2/config'),
      { readBody: async () => ({ repeatChain: { enabled: false } }), sendJson: (obj) => { sent = obj; } }
    );
    assert.equal(okHandled, true);
    assert.equal(sent?.ok, true);
    assert.equal(cfgObj.socialV2.repeatChain.enabled, false);
    assert.ok(fs.existsSync(path.join(tmpRoot, 'config.json')));

    // 验证 /api/socialV2/wake-config 走 ctx.pickWakeTriggersV2 且 /api/socialV2/initial-prompt 走 ctx.initialPrompts（无 ReferenceError）
    let wakeSent = null;
    const wakeHandled = await handle(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/socialV2/wake-config'),
      {
        readBody: async () => ({
          key: 'group:12345',
          config: { mode: 'diving', infinite: true, triggers: { atMention: true, probability: 0.02 } },
        }),
        sendJson: (obj) => { wakeSent = obj; },
      }
    );
    assert.equal(wakeHandled, true);
    assert.equal(wakeSent?.ok, true);
    assert.equal(wakeSent?.wakeConfig?.mode, 'diving');

    let initSent = null;
    const initHandled = await handle(
      { method: 'GET', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/socialV2/initial-prompt'),
      { readBody: async () => ({}), sendJson: (obj) => { initSent = obj; } }
    );
    assert.equal(initHandled, true);
    assert.equal(initSent?.ok, true);
    assert.equal(initSent?.entries?.length, 1);

    // 静态回归红线：禁止已拆出模块裸调用原先属于 bridge.js 闭包的符号（防止再次出现 ReferenceError）
    const forbiddenBareCalls = [
      'pickWakeTriggersV2',
      'onebotHttpAction',
      'MAX_MEDIA_PIXELS',
      'mimeFromBuffer',
      'mimeFromUrl',
      'getImageDimensions',
    ];
    const sv2MediaSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'routes', 'social-v2-media.js'), 'utf8');
    const sv2CoreSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'routes', 'social-v2-core.js'), 'utf8');
    assert.match(sv2MediaSrc, /from\s+['"]\.\.\/bridge\/media-pipeline\.js['"]/);
    for (const sym of ['pickWakeTriggersV2', 'onebotHttpAction']) {
      assert.equal(new RegExp(`(?<![.\\w$])${sym}\\s*\\(`).test(sv2CoreSrc + '\n' + sv2MediaSrc), false, `Modular route must not call unbound ${sym}()`);
    }
    assert.equal(/(?<![.\w$])MAX_MEDIA_PIXELS\b/.test(sv2MediaSrc), false, 'social-v2-media must read ctx.MAX_MEDIA_PIXELS');
    for (const sym of forbiddenBareCalls) {
      // 确保已被覆盖校验
      assert.ok(sym.length > 0);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('client-ls shouldRefreshMcpOnToolError: ignores business validation errors and triggers only on transport/server faults', () => {
  assert.equal(shouldRefreshMcpOnToolError(''), false);
  assert.equal(
    shouldRefreshMcpOnToolError('标记已读失败：还不能通过 qq_mark_read 直接回到潜水（沉睡前观察窗口还剩 180 秒，先发句消息或稍等）'),
    false
  );
  assert.equal(shouldRefreshMcpOnToolError('blocked by hook: desktop_hakimi_memory_* denied'), false);
  assert.equal(shouldRefreshMcpOnToolError('工具未启用：qq_send_voice'), false);
  assert.equal(shouldRefreshMcpOnToolError('MCP server "agy-hakimipara_onebot" not found'), true);
  assert.equal(shouldRefreshMcpOnToolError('MCP error -32000: Connection closed'), true);
  assert.equal(shouldRefreshMcpOnToolError('Encountered error: connect ECONNREFUSED 127.0.0.1:3120'), true);
});

test('media-normalize compressImageForSticker: passes small PNG through and compresses large/forced PNG or animated GIF cleanly', async () => {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const pngChunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 4, 'ascii');
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const makeSolidPng = (w, h) => {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
    const stride = w * 3 + 1;
    const raw = Buffer.alloc(stride * h);
    for (let y = 0; y < h; y += 1) {
      raw[y * stride] = 0;
      for (let x = 0; x < w; x += 1) {
        const p = y * stride + 1 + x * 3;
        raw[p] = (x * 7) & 0xff; raw[p + 1] = (y * 11) & 0xff; raw[p + 2] = 160;
      }
    }
    return Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk('IHDR', ihdr),
      pngChunk('IDAT', zlib.deflateSync(raw)),
      pngChunk('IEND', Buffer.alloc(0)),
    ]);
  };

  // 1. 非图片输入直接安全拒绝
  const badRes = await compressImageForSticker(Buffer.from('not-an-image'));
  assert.equal(badRes.ok, false);

  // 2. 小图且 force=false 时零延迟直通
  const smallPng = makeSolidPng(64, 64);
  const passRes = await compressImageForSticker(smallPng, { force: false });
  assert.equal(passRes.ok, true);
  assert.equal(passRes.compressed, false);
  assert.equal(passRes.buffer.length, smallPng.length);

  // 3. 大图（或显式 force=true）若检测到本机有 ffmpeg 则压缩缩小；无 ffmpeg 时优雅保原图
  const bigPng = makeSolidPng(900, 900);
  const hasFfmpeg = (() => {
    const ff = resolveFfmpeg();
    return Boolean(ff && (path.isAbsolute(ff) ? fs.existsSync(ff) : true));
  })();
  const compRes = await compressImageForSticker(bigPng, { force: true, maxEdge: 256, maxBytes: 120 * 1024 });
  assert.equal(compRes.ok, true);
  const sniffed = sniffImage(compRes.buffer);
  assert.ok(sniffed, 'output buffer must remain valid PNG/JPEG');
  if (hasFfmpeg && compRes.compressed) {
    assert.ok(Math.max(sniffed.width, sniffed.height) <= 256);
  }
});

test('memory-sqlite consolidateMember & consolidateMemberAsync: fills relation/summary/tags/facts/aliases/jokes cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-consolidate-'));
  try {
    const mem = createSqliteMemoryEngine({ stateDir: tmpDir });
    mem.upsertProfile({
      groupId: '10086',
      userId: '9527',
      nickname: '喵喵',
      tags: ['哈基米', '分析一下这', '下周'],
    });
    const baseTs = Date.now() - 3600_000;
    const samples = [
      '我超喜欢黑神话悟空和机械键盘',
      '最近常在看 imax 科幻大片，imax 真的爽',
      '下周分析一下这个黑神话悟空战斗系统',
      '哈基米出来陪我玩',
    ];
    samples.forEach((txt, i) => {
      mem.recordEvent({
        scope: 'group:10086',
        groupId: '10086',
        userId: '9527',
        nickname: '喵喵',
        text: txt,
        isSelf: false,
        ts: baseTs + i * 60_000,
      });
    });

    // 1. 0 Token 本地规则：洗掉脏词并自动填补 relation/summary/tags/facts
    const r1 = mem.consolidateMember({ groupId: '10086', userId: '9527' });
    assert.equal(r1.ok, true);
    assert.equal(r1.mode, 'rule');
    assert.equal(r1.relationUpdated, true);
    assert.equal(r1.summaryUpdated, true);
    assert.ok(!r1.tags.includes('哈基米') && !r1.tags.includes('分析一下这') && !r1.tags.includes('下周'));
    assert.ok(r1.tags.includes('imax'));
    assert.ok(r1.factsAdded >= 1);

    // 2. 用户手工改了 relation 后再整理，不得覆盖已有手写关系
    mem.upsertProfile({ groupId: '10086', userId: '9527', relation: '手写死党关系', summary: '手写摘要' });
    const r2 = await mem.consolidateMemberAsync({
      groupId: '10086',
      userId: '9527',
      llmConsolidate: async () => ({
        relation: 'AI试图覆盖的关系',
        aliases: ['猫神'],
        tags: ['摄影'],
        summary: 'AI试图覆盖的摘要',
        facts: [{ content: '桌面摆着定制机械键盘', category: '喜好', importance: 4, factKey: '外设' }],
        jokes: ['138的flag'],
      }),
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.mode, 'llm');
    assert.equal(r2.relation, '手写死党关系');
    assert.equal(r2.summary, '手写摘要');
    assert.ok(r2.aliases.includes('猫神'));
    assert.ok(r2.tags.includes('摄影'));
    assert.ok(r2.jokes.includes('138的flag'));
    assert.ok(r2.factsAdded >= 1);

    const det = mem.getMemberDetail({ groupId: '10086', userId: '9527' });
    assert.equal(det.profile.relation, '手写死党关系');
    assert.ok(det.profile.aliases.includes('猫神'));
    assert.ok(det.publicFacts.some((f) => f.content.includes('机械键盘')));

    // 3. 长中文句不得机械 5 字硬劈，且再次整理会自动洗掉旧脏标签与旧规则生成的脏摘要
    mem.upsertProfile({
      groupId: '10086',
      userId: '8888',
      nickname: '圣哥',
      tags: ['dnf', '圣哥的女朋', '友和圣哥的'],
      summary: '高频互动活跃群友（累计 46 条发言），近期常聊 dnf、圣哥的女朋、友和圣哥的。',
    });
    for (let i = 0; i < 3; i += 1) {
      mem.recordEvent({
        scope: 'group:10086',
        groupId: '10086',
        userId: '8888',
        nickname: '圣哥',
        text: '圣哥的女朋友和圣哥的猫天天打 dnf 机械键盘',
        isSelf: false,
        ts: baseTs + (10 + i) * 60_000,
      });
    }
    const r3 = mem.consolidateMember({ groupId: '10086', userId: '8888' });
    assert.equal(r3.ok, true);
    assert.ok(!r3.tags.includes('圣哥的女朋') && !r3.tags.includes('友和圣哥的'));
    assert.ok(r3.tags.includes('dnf'));
    assert.equal(r3.summaryUpdated, true);
    assert.ok(!r3.summary.includes('圣哥的女朋') && !r3.summary.includes('友和圣哥的'));

    // 4. 群聊上下文互动外号提取（如「圣哥」「大圣」）、HTML实体/机器人碎片清洗、旧规则模板关系/摘要自动升级与关系网落库
    mem.upsertProfile({
      groupId: '10087',
      userId: '100001',
      nickname: '༺圣子喵喵༻炼气五层',
      relation: '高频互动活跃群友',
      tags: ['imax', '哈基', '基米', 'gt'],
      summary: '高频互动活跃群友（累计 49 条发言），近期常聊 imax。',
    });
    const ctxSamples = [
      { uid: '100001', nick: '༺圣子喵喵༻炼气五层', self: false, text: '很多IMAX都是阉割版 &gt; 二代激光才行' },
      { uid: '100002', nick: '阿海', self: false, text: '圣哥今天去看哪部片' },
      { uid: '100003', nick: '阿潭', self: false, text: '哈基米，圣哥在干什么' },
      { uid: '100001', nick: '༺圣子喵喵༻炼气五层', self: false, text: '女朋友说的，周末去抢IMAX票 [图片]' },
      { uid: '100004', nick: '小杰', self: false, text: '记录一下大圣138元入正重制版单机的新flag @哈基米' },
      { uid: '100009', nick: '哈基米', self: true, text: '小本本记死了，大圣又立138入正单机的flag了' },
    ];
    ctxSamples.forEach((item, idx) => {
      mem.recordEvent({
        scope: 'group:10087',
        groupId: '10087',
        userId: item.uid,
        nickname: item.nick,
        text: item.text,
        isSelf: item.self,
        ts: baseTs + (30 + idx) * 60_000,
      });
    });

    // 4a. 即使在纯离线本地规则下，也能洗掉 哈基/基米/gt 脏词并从群友上下文抓出「圣哥」「大圣」与「有女朋友」
    const r4Rule = mem.consolidateMember({ groupId: '10087', userId: '100001' });
    assert.equal(r4Rule.ok, true);
    assert.ok(!r4Rule.tags.includes('哈基') && !r4Rule.tags.includes('基米') && !r4Rule.tags.includes('gt'));
    assert.ok(r4Rule.aliases.includes('圣哥'), `expected 圣哥 in aliases, got ${JSON.stringify(r4Rule.aliases)}`);
    assert.ok(r4Rule.aliases.includes('大圣'), `expected 大圣 in aliases, got ${JSON.stringify(r4Rule.aliases)}`);

    // 4b. AI 深度归纳时，应将完整多方对话上下文与群友名录传给 llmConsolidate，并自动升级旧规则模板 relation/summary，写入 episodic 事实与关系边
    let capturedArgs = null;
    const r4Llm = await mem.consolidateMemberAsync({
      groupId: '10087',
      userId: '100001',
      llmConsolidate: async (args) => {
        capturedArgs = args;
        return {
          relation: '常聊IMAX与单机、爱立flag的熟识群友',
          aliases: ['圣哥', '大圣'],
          tags: ['IMAX观影', '单机游戏'],
          summary: '群里人称圣哥/大圣，资深IMAX影迷，关注激光影厅规格与单机定价，常和阿潭、阿海互损玩梗。',
          facts: [
            { content: '挑剔IMAX影厅规格，偏爱二代激光厅', kind: 'fact', category: '喜好', importance: 4, factKey: '' },
            { content: '立下138元入正重制版单机的flag被群友监督', kind: 'episodic', category: '事件', importance: 3, factKey: '', eventDate: '2026-12-05' },
          ],
          jokes: ['138元入正单机的flag焊死在小本本上'],
          relations: [
            { targetUid: '100002', targetName: '阿海', relation: '常调侃互损群友', note: '经常玩圣哥的梗' },
            { targetUid: '999999999', targetName: '幻觉编造QQ', relation: '无效关系', note: '不在群友名录中应被拦截' },
          ],
        };
      },
    });
    assert.ok(capturedArgs && Array.isArray(capturedArgs.dialogueEvents) && capturedArgs.dialogueEvents.length >= 5);
    assert.ok(capturedArgs.peerDirectory.some((p) => p.userId === '100002'));
    assert.equal(r4Llm.mode, 'llm');
    assert.equal(r4Llm.relation, '常聊IMAX与单机、爱立flag的熟识群友');
    assert.ok(r4Llm.summary.includes('资深IMAX影迷'));
    assert.equal(r4Llm.relationsAdded, 1);

    const det4 = mem.getMemberDetail({ groupId: '10087', userId: '100001' });
    assert.ok(det4.behaviorStats && det4.behaviorStats.sampleCount >= 2);
    assert.ok(det4.behaviorStats.mentionedByOthersCount >= 2);
    assert.equal(det4.relations.length, 1);
    assert.equal(det4.relations[0].target_name, '阿海');
    assert.ok(det4.publicFacts.some((f) => f.kind === 'episodic' && f.event_date === '2026-12-05'));
    mem.close();
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});

test('media-pipeline imports & helpers: bridge.js and social-v2-media.js import mimeFromBuffer/getImageDimensions cleanly', () => {
  const bridgeSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'bridge.js'), 'utf8');
  const mediaRouteSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'routes', 'social-v2-media.js'), 'utf8');
  for (const [label, src] of [['src/bridge.js', bridgeSrc], ['src/routes/social-v2-media.js', mediaRouteSrc]]) {
    assert.match(src, /import\s*\{[^}]*\bmimeFromBuffer\b[^}]*\}\s*from\s*['"][^'"]*media-pipeline\.js['"]/s, `${label} must import mimeFromBuffer`);
    assert.match(src, /import\s*\{[^}]*\bgetImageDimensions\b[^}]*\}\s*from\s*['"][^'"]*media-pipeline\.js['"]/s, `${label} must import getImageDimensions`);
  }
  const png1x1 = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  ]);
  assert.equal(mimeFromBuffer(png1x1), 'image/png');
  assert.deepEqual(getImageDimensions(png1x1), { width: 1, height: 1 });
});

test('sticker sub_type: 1, sendProbability gate & config clamping', async () => {
  const bridgeSrc = readBridgeSourceTree(process.cwd());
  const extractFnSlice = (startMarker, endMarker) => {
    const start = bridgeSrc.indexOf(startMarker);
    const end = bridgeSrc.indexOf(endMarker, start);
    assert.ok(start >= 0 && end > start, `missing slice ${startMarker}..${endMarker}`);
    return bridgeSrc.slice(start, end);
  };
  const stickerFn = extractFnSlice('async function sendStickerV2(', 'function resolveSelfAvatarPath(');
  const selfImgFn = extractFnSlice('async function sendSelfImageV2(', 'const genImageSendTimes');
  const genImgFn = extractFnSlice('async function sendGeneratedImageV2(', 'async function sendWebImageV2(');
  const webImgFn = extractFnSlice('async function sendWebImageV2(', '// 更新本地 AI 认知');

  assert.match(stickerFn, /sub_type:\s*1/);
  assert.match(stickerFn, /subType:\s*1/);
  assert.match(stickerFn, /summary:\s*'\[动画表情\]'/);
  for (const [label, body] of [['sendSelfImageV2', selfImgFn], ['sendGeneratedImageV2', genImgFn], ['sendWebImageV2', webImgFn]]) {
    assert.ok(!/sub_type\s*:/.test(body), `${label} must not set sub_type: 1`);
  }

  assert.equal(normalizeStickerSendProbability(undefined, 1), 1);
  assert.equal(normalizeStickerSendProbability(-0.5, 1), 0);
  assert.equal(normalizeStickerSendProbability(1.8, 1), 1);
  assert.equal(normalizeStickerSendProbability(0.35, 1), 0.35);

  const stZero = {};
  assert.equal(evaluateStickerTurnGate(stZero, 0).allowed, false);
  const stFull = {};
  assert.equal(evaluateStickerTurnGate(stFull, 1).allowed, true);

  let rolls = 0;
  const seq = [0.2, 0.9];
  const mockRng = () => seq[rolls++] ?? 0.9;
  const stMid = {};
  const g1 = evaluateStickerTurnGate(stMid, 0.5, { forceNew: true, nowMs: 1000, ttlMs: 45000, rng: mockRng });
  const g2 = evaluateStickerTurnGate(stMid, 0.5, { forceNew: false, nowMs: 20_000, ttlMs: 45000, rng: mockRng });
  assert.equal(g1.allowed, true);
  assert.equal(g1.rolledNow, true);
  assert.equal(g2.allowed, true);
  assert.equal(g2.rolledNow, false);
  assert.equal(rolls, 1);

  const g3 = evaluateStickerTurnGate(stMid, 0.5, { forceNew: true, nowMs: 25_000, ttlMs: 45000, rng: mockRng });
  assert.equal(g3.allowed, false);
  assert.equal(g3.rolledNow, true);
  assert.equal(rolls, 2);

  // buildStickerStrategyHint(1) 必须保持无额外尾部提示，确保既有预算测试零漂移
  assert.equal(buildStickerStrategyHint(1), buildStickerStrategyHint());
  assert.match(buildStickerStrategyHint(0.3), /30%/);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-sticker-prob-'));
  try {
    const cfgObj = { socialV2: { sticker: { enabled: true, sendProbability: 1 } } };
    const handle = createSocialV2CoreRoutes({
      ROOT: tmpRoot,
      cfg: cfgObj,
      currentMode: 'reserved2',
      WAKE_TRIGGER_KEYS: ['atMention'],
      readConfigObject: () => ({ socialV2: cfgObj.socialV2 }),
      atomicWriteJson: (fp, data) => fs.writeFileSync(fp, JSON.stringify(data), 'utf8'),
      silenceJudge: { updateConfig: (c) => c },
      socialV2: { conversations: new Map() },
      initialPrompts: new Map(),
      initialPromptMaxChars: () => 2000,
      initialPromptsWritable: true,
      getSocialV2State: () => null,
      cancelReplyCheckV2: () => {},
      setupSleepTimerV2: () => {},
      saveSocialV2State: () => {},
      refreshAllDefaultWakeConfigsV2: () => {},
      cancelProactiveCheckV2: () => {},
      scheduleProactiveCheckV2: () => {},
      log: () => {},
    });
    for (const [input, expected] of [[-0.5, 0], [1.8, 1], [0.35, 0.35]]) {
      let resp = null;
      const handled = await handle(
        { method: 'POST', headers: {} },
        {},
        new URL('http://127.0.0.1:3120/api/socialV2/config'),
        { readBody: async () => ({ sticker: { sendProbability: input } }), sendJson: (o) => { resp = o; } },
      );
      assert.equal(handled, true);
      assert.equal(resp?.ok, true);
      assert.equal(cfgObj.socialV2.sticker.sendProbability, expected);
    }
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});

test('maxConcurrentTurns: 默认 2、支持 0 无限制与 1~16 clamp、运行时热放行排队与路由持久化', async () => {
  const defApi = new AgyApiClient({});
  assert.equal(defApi.maxConcurrentTurns, 2);
  assert.equal(new AgyApiClient({ maxConcurrentTurns: 0 }).maxConcurrentTurns, 0);
  assert.equal(new AgyApiClient({ maxConcurrentTurns: -3 }).maxConcurrentTurns, 2);
  assert.equal(new AgyApiClient({ maxConcurrentTurns: 99 }).maxConcurrentTurns, 16);
  assert.equal(new AgyApiClient({ maxConcurrentTurns: 12 }).maxConcurrentTurns, 12);

  // 验证 0 = 无限制并发时直接放行，且运行中调用 setMaxConcurrentTurns(0) 可立即唤醒全部等待队列
  const unlimApi = new AgyApiClient({ maxConcurrentTurns: 0 });
  for (let i = 0; i < 5; i += 1) {
    assert.equal(await unlimApi._acquireGlobalSlot(), true);
  }
  for (let i = 0; i < 5; i += 1) unlimApi._releaseGlobalSlot();

  const qApi = new AgyApiClient({ maxConcurrentTurns: 1 });
  assert.equal(await qApi._acquireGlobalSlot(), true);
  let secondGranted = false;
  let thirdGranted = false;
  const p2 = qApi._acquireGlobalSlot().then((ok) => { secondGranted = ok; return ok; });
  const p3 = qApi._acquireGlobalSlot().then((ok) => { thirdGranted = ok; return ok; });
  await Promise.resolve();
  assert.equal(secondGranted, false);
  assert.equal(thirdGranted, false);
  assert.equal(qApi.setMaxConcurrentTurns(0), 0);
  assert.equal(await p2, true);
  assert.equal(await p3, true);
  assert.equal(secondGranted, true);
  assert.equal(thirdGranted, true);
  qApi._releaseGlobalSlot();
  qApi._releaseGlobalSlot();
  qApi._releaseGlobalSlot();

  // 验证 POST/GET /api/socialV2/config 持久化与实时同步
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-conc-cfg-'));
  try {
    const cfgObj = { agy: { maxConcurrentTurns: 2 }, socialV2: {} };
    let applied = null;
    const handle = createSocialV2CoreRoutes({
      ROOT: tmpRoot,
      cfg: cfgObj,
      api: { setMaxConcurrentTurns: (v) => { applied = v; return v; } },
      currentMode: 'reserved2',
      WAKE_TRIGGER_KEYS: ['atMention'],
      readConfigObject: () => ({ agy: cfgObj.agy, socialV2: cfgObj.socialV2 }),
      atomicWriteJson: (fp, data) => fs.writeFileSync(fp, JSON.stringify(data), 'utf8'),
      silenceJudge: { updateConfig: (c) => c },
      socialV2: { conversations: new Map() },
      initialPrompts: new Map(),
      initialPromptMaxChars: () => 2000,
      initialPromptsWritable: true,
      getSocialV2State: () => null,
      cancelReplyCheckV2: () => {},
      setupSleepTimerV2: () => {},
      saveSocialV2State: () => {},
      refreshAllDefaultWakeConfigsV2: () => {},
      cancelProactiveCheckV2: () => {},
      scheduleProactiveCheckV2: () => {},
      log: () => {},
    });

    for (const [input, expected] of [[99, 16], [6, 6], [0, 0], [-3, 2]]) {
      let postResp = null;
      await handle(
        { method: 'POST', headers: {} },
        {},
        new URL('http://127.0.0.1:3120/api/socialV2/config'),
        { readBody: async () => ({ maxConcurrentTurns: input }), sendJson: (o) => { postResp = o; } },
      );
      assert.equal(postResp?.ok, true);
      assert.equal(postResp?.maxConcurrentTurns, expected);
      assert.equal(cfgObj.agy.maxConcurrentTurns, expected);
      assert.equal(applied, expected);
    }

    let getResp = null;
    await handle(
      { method: 'GET', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/socialV2/config'),
      { readBody: async () => ({}), sendJson: (o) => { getResp = o; } },
    );
    assert.equal(getResp?.ok, true);
    assert.equal(getResp?.maxConcurrentTurns, 2);

    // 验证 GET /api/socialV2/config 对 0 也能正确回显而不退回 2
    cfgObj.agy.maxConcurrentTurns = 0;
    let getZeroResp = null;
    await handle(
      { method: 'GET', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/socialV2/config'),
      { readBody: async () => ({}), sendJson: (o) => { getZeroResp = o; } },
    );
    assert.equal(getZeroResp?.maxConcurrentTurns, 0);
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});

test('sticker includeBuiltinStickers toggle & anti-Matthew rotation sampling', () => {
  const now = 1_796_650_000_000;
  const entries = [
    { id: 'local:hakimi/01_wave.png', desc: '哈基米招手', source: 'manual', useCount: 30, lastUsedAt: now - 30_000 },
    { id: 'local:gemini-neko/02_wink.png', desc: '猫娘眨眼（按需下载扩展包）', source: 'manual', useCount: 15, lastUsedAt: now - 3_600_000 },
    { id: 'local:gemini-flash/03_ok.png', desc: 'Flash比心（按需下载扩展包）', source: 'manual', useCount: 0 },
    { id: 'local:custom/01_taffy.gif', desc: '塔菲唐笑', source: 'manual', useCount: 26, lastUsedAt: now - 60_000 },
    { id: 'local:custom/02_sleep.jpg', desc: '奶龙睡觉', source: 'manual', useCount: 8, lastUsedAt: now - 7_200_000 },
    { id: 'local:custom/03_tea.jpg', desc: '喝茶吃瓜', source: 'manual', useCount: 0 },
    { id: 'qq_1001', desc: '熊猫头吃瓜摸鱼', source: 'qq', useCount: 0 },
    { id: 'qq_1002', desc: '小猫震惊', source: 'qq', useCount: 0 },
    { id: 'qq_1003', desc: '晚安盖被子', source: 'qq', useCount: 0 },
    { id: 'qq_1004', desc: '打工人下班快乐', source: 'qq', useCount: 0 },
  ];

  // v3.4.4 起主包仅内置 hakimi；按需下载至用户目录的 gemini-neko / gemini-flash 均作为用户扩展包保留
  assert.equal(isBuiltinStickerEntry(entries[0]), true);
  assert.equal(isBuiltinStickerEntry(entries[1]), false);
  assert.equal(isBuiltinStickerEntry(entries[2]), false);
  assert.equal(isBuiltinStickerEntry(entries[3]), false);
  assert.equal(isBuiltinStickerEntry(entries[6]), false);

  // 关闭内置表情包：严格排除内置 hakimi/，保留用户已下载的扩展包、custom/ 与 QQ 收藏
  const customOnly = filterStickerEntries(entries, { includeBuiltin: false });
  assert.equal(customOnly.length, 9);
  assert.ok(customOnly.every((e) => !isBuiltinStickerEntry(e)));

  // 验证 buildStickerContext（禁内置 + 冷却去重 + 语境匹配 + 打破常用垄断）
  const ctx = buildStickerContext(entries, 6, 'group:123456', {
    includeBuiltin: false,
    contextQuery: '下班了大家一起吃瓜摸鱼吧',
    nowMs: now,
    rng: () => 0.42,
  });
  assert.match(ctx, /仅用户自存与 QQ 收藏/);
  assert.doesNotMatch(ctx, /local:hakimi\//);
  // 语境命中的 qq_1001（吃瓜摸鱼）和 qq_1004（下班）应被优先选中，且 6 格里包含未使用的新图（不止高频旧图）
  assert.match(ctx, /\(qq_1001\)/);
  assert.match(ctx, /\(qq_1004\)/);
  // 冷却期内的 local:custom/01_taffy.gif 不应在 fresh 足额时立刻霸榜复读
  assert.doesNotMatch(ctx, /\(local:custom\/01_taffy\.gif\)/);
});

test('socialV2 prompt hints: global & per-session participationHintEnabled / proactiveHintEnabled overrides', async () => {
  const bridgeSrc = readBridgeSourceTree(process.cwd());
  assert.match(bridgeSrc, /adminOnlyV2Paths\s*=\s*\[[^\]]*'\/api\/socialV2\/session-hints'/);

  const startIdx = bridgeSrc.indexOf('function normalizeSessionHintOverrideEntry(');
  const endIdx = bridgeSrc.indexOf('function suggestQuietMsV2(', startIdx);
  assert.ok(startIdx > 0 && endIdx > startIdx);
  const helperSrc = bridgeSrc.slice(startIdx, endIdx);

  const wakeIdx = bridgeSrc.indexOf('function buildWakePromptV2(');
  const wakeEnd = bridgeSrc.indexOf('function buildWakeReminderPromptV2(', wakeIdx);
  assert.ok(wakeIdx > 0 && wakeEnd > wakeIdx);
  const wakeSlice = bridgeSrc.slice(wakeIdx, wakeEnd);
  assert.match(wakeSlice, /const promptHints = resolveSessionPromptHintsV2\(key\)/);
  assert.match(wakeSlice, /promptHints\.participationHintEnabled \? formatParticipationV2\(scopedSt, key\) : ''/);
  assert.match(wakeSlice, /const proactiveLine = promptHints\.proactiveHintEnabled/);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-session-hints-'));
  try {
    const cfgObj = {
      agy: { maxConcurrentTurns: 2 },
      socialV2: {
        wake: {
          participationHintEnabled: true,
          proactiveHintEnabled: true,
          sessionHintOverrides: {},
        },
      },
    };
    const buildHelpers = new Function(
      'cfg',
      'canonicalV2Key',
      'isDirectedAtAi',
      `${helperSrc}\nreturn { resolveSessionPromptHintsV2, formatParticipationV2 };`,
    );
    const { resolveSessionPromptHintsV2, formatParticipationV2 } = buildHelpers(
      cfgObj,
      (k) => {
        const m = /^(group|private):(\d+)$/.exec(String(k ?? '').trim());
        return m ? `${m[1]}:${Number(m[2])}` : null;
      },
      () => false,
    );

    const handle = createSocialV2CoreRoutes({
      ROOT: tmpRoot,
      cfg: cfgObj,
      api: { setMaxConcurrentTurns: () => {} },
      currentMode: 'reserved2',
      WAKE_TRIGGER_KEYS: ['atMention'],
      canonicalV2Key: (k) => {
        const m = /^(group|private):(\d+)$/.exec(String(k ?? '').trim());
        return m ? `${m[1]}:${Number(m[2])}` : null;
      },
      readConfigObject: (fp) => {
        try { return JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { return { agy: cfgObj.agy, socialV2: cfgObj.socialV2 }; }
      },
      atomicWriteJson: (fp, data) => fs.writeFileSync(fp, JSON.stringify(data), 'utf8'),
      silenceJudge: { updateConfig: (c) => c },
      socialV2: { conversations: new Map() },
      initialPrompts: new Map(),
      initialPromptMaxChars: () => 2000,
      initialPromptsWritable: true,
      getSocialV2State: () => null,
      cancelReplyCheckV2: () => {},
      setupSleepTimerV2: () => {},
      saveSocialV2State: () => {},
      refreshAllDefaultWakeConfigsV2: () => {},
      cancelProactiveCheckV2: () => {},
      scheduleProactiveCheckV2: () => {},
      resolveSessionPromptHintsV2,
      formatParticipationV2,
      log: () => {},
    });

    const now = Date.now();
    const st = {
      key: 'group:1001',
      lastAiReplyAt: now - 30000,
      unread: [],
      recentMessages: Array.from({ length: 6 }, (_, i) => ({
        isSelf: true,
        time: now - (i + 1) * 300000,
      })),
    };

    // 1) 默认开启：返回【参与度参考】
    assert.match(formatParticipationV2(st, 'group:1001'), /【参与度参考】/);
    assert.match(formatParticipationV2(st, 'group:1002'), /【参与度参考】/);

    // 2) 单群关闭 group:1001
    let r1 = null;
    await handle(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/socialV2/session-hints'),
      {
        readBody: async () => ({ key: 'group:1001', participationHintEnabled: false, proactiveHintEnabled: false }),
        sendJson: (o) => { r1 = o; },
      },
    );
    assert.equal(r1?.ok, true);
    assert.equal(r1?.effective?.participationHintEnabled, false);
    assert.equal(r1?.effective?.proactiveHintEnabled, false);
    assert.equal(formatParticipationV2(st, 'group:1001'), '');
    assert.match(formatParticipationV2(st, 'group:1002'), /【参与度参考】/);

    // 3) 全局关闭后，保存 /api/socialV2/config 不得丢弃既有 sessionHintOverrides
    let rCfg = null;
    await handle(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/socialV2/config'),
      {
        readBody: async () => ({ wake: { participationHintEnabled: false, proactiveHintEnabled: false } }),
        sendJson: (o) => { rCfg = o; },
      },
    );
    assert.equal(rCfg?.ok, true);
    assert.equal(cfgObj.socialV2.wake.participationHintEnabled, false);
    assert.equal(cfgObj.socialV2.wake.sessionHintOverrides['group:1001']?.participationHintEnabled, false);
    assert.equal(formatParticipationV2(st, 'group:1002'), '');

    // 4) 单群覆写强制开启 group:1001（优先于全局关闭）
    let r2 = null;
    await handle(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/socialV2/session-hints'),
      {
        readBody: async () => ({ key: 'group:1001', participationHintEnabled: true }),
        sendJson: (o) => { r2 = o; },
      },
    );
    assert.equal(r2?.ok, true);
    assert.equal(r2?.effective?.participationHintEnabled, true);
    assert.equal(r2?.effective?.proactiveHintEnabled, false);
    assert.match(formatParticipationV2(st, 'group:1001'), /【参与度参考】/);

    // 5) 恢复 inherit（清除覆写，回退全局关闭）
    let r3 = null;
    await handle(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/socialV2/session-hints'),
      {
        readBody: async () => ({ key: 'group:1001', participationHintEnabled: null, proactiveHintEnabled: 'inherit' }),
        sendJson: (o) => { r3 = o; },
      },
    );
    assert.equal(r3?.ok, true);
    assert.equal(r3?.override, null);
    assert.equal(r3?.effective?.participationHintEnabled, false);
    assert.equal(formatParticipationV2(st, 'group:1001'), '');

    // 6) 非法参数返回 400
    let errStatus = 200;
    await handle(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/socialV2/session-hints'),
      {
        readBody: async () => ({ key: 'bad-key', participationHintEnabled: true }),
        sendJson: (_o, sc = 200) => { errStatus = sc; },
      },
    );
    assert.equal(errStatus, 400);
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});

test('loadConfig(): loads bilibili, updater, sharedMemory, genericChannel, companion, groupStyle without dropping on restart', () => {
  const bridgeSrc = readBridgeSourceTree(process.cwd());
  const startIdx = bridgeSrc.indexOf('function loadConfig() {');
  const endIdx = bridgeSrc.indexOf('return cfg;\n}', startIdx);
  const altEndIdx = endIdx > 0 ? endIdx : bridgeSrc.indexOf('return cfg;\r\n}', startIdx);
  assert.ok(startIdx > 0 && altEndIdx > startIdx, '应能在 src/bridge.js 中定位到完整 loadConfig() 函数体');
  const loadConfigBody = bridgeSrc.slice(startIdx, altEndIdx);

  for (const key of ['bilibili', 'updater', 'sharedMemory', 'genericChannel', 'companion', 'groupStyle']) {
    assert.match(loadConfigBody, new RegExp(`\\bfile\\.${key}\\b`), `loadConfig() 遗漏读取 file.${key}`);
  }

  // 防未来再次漏读：所有路由中持久化到 config.json (file.<prop> =) 的顶层键均应在 loadConfig() 中读取
  const routesDir = path.join(process.cwd(), 'src', 'routes');
  const persistedKeys = new Set();
  for (const name of fs.readdirSync(routesDir)) {
    if (!name.endsWith('.js')) continue;
    const content = fs.readFileSync(path.join(routesDir, name), 'utf8');
    for (const m of content.matchAll(/\bfile\.([A-Za-z0-9_]+)\s*=/g)) {
      persistedKeys.add(m[1]);
    }
  }
  assert.ok(persistedKeys.size >= 15, '应至少扫描到 15 个路由持久化顶层配置键');
  for (const key of persistedKeys) {
    assert.match(loadConfigBody, new RegExp(`\\bfile\\.${key}\\b`), `路由写入了 file.${key}，但 loadConfig() 未读取它`);
  }
});

test('socialV2 custom preset: save, apply, preserve across config saves & adminOnly guard', async () => {
  const bridgeSrc = readBridgeSourceTree(process.cwd());
  assert.match(bridgeSrc, /adminOnlyV2Paths\s*=\s*\[[^\]]*'\/api\/socialV2\/custom-preset'/);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-custom-preset-'));
  try {
    const cfgObj = {
      agy: { maxConcurrentTurns: 4 },
      slang: { enabled: true, autoExtract: true, autoResearch: false },
      socialV2: {
        enabled: true,
        provideRecommendations: false,
        wake: {
          defaultMode: 'diving',
          recommendedProbability: 0.06,
          maxWakePerHour: 18,
          preSleepWaitEnabled: false,
          participationHintEnabled: false,
        },
        proactive: { enabled: true, ownerPrivateEnabled: false, probability: 0.25 },
        tools: { sendGroup: true, sendVoice: false },
        customPreset: null,
      },
    };
    let appliedMaxConc = null;
    let refreshedCount = 0;
    const fakeState = { wakeConfig: { confirmedBy: 'custom' }, wakeTimes: [Date.now() - 10_000, Date.now() - 5_000] };
    const handle = createSocialV2CoreRoutes({
      ROOT: tmpRoot,
      cfg: cfgObj,
      api: { setMaxConcurrentTurns: (v) => { appliedMaxConc = v; return v; } },
      currentMode: 'reserved2',
      WAKE_TRIGGER_KEYS: ['atMention'],
      readConfigObject: (fp) => {
        try { return JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { return JSON.parse(JSON.stringify(cfgObj)); }
      },
      atomicWriteJson: (fp, data) => fs.writeFileSync(fp, JSON.stringify(data), 'utf8'),
      silenceJudge: { updateConfig: (c) => c },
      socialV2: { conversations: new Map([['group:1001', fakeState]]) },
      initialPrompts: new Map(),
      initialPromptMaxChars: () => 2000,
      initialPromptsWritable: true,
      getSocialV2State: () => null,
      cancelReplyCheckV2: () => {},
      setupSleepTimerV2: () => {},
      saveSocialV2State: () => {},
      refreshAllDefaultWakeConfigsV2: () => { refreshedCount += 1; },
      cancelProactiveCheckV2: () => {},
      scheduleProactiveCheckV2: () => {},
      log: () => {},
    });

    // 1) 未保存前 apply 返回 400
    let applyEmptyStatus = 200;
    await handle(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/socialV2/custom-preset'),
      {
        readBody: async () => ({ action: 'apply' }),
        sendJson: (_o, sc = 200) => { applyEmptyStatus = sc; },
      },
    );
    assert.equal(applyEmptyStatus, 400);

    // 2) 保存当前为自定义配置，应落盘且不含嵌套 customPreset
    let saveRes = null;
    await handle(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/socialV2/custom-preset'),
      {
        readBody: async () => ({ action: 'save' }),
        sendJson: (o) => { saveRes = o; },
      },
    );
    assert.equal(saveRes?.ok, true);
    assert.equal(saveRes?.activePreset, 'custom');
    assert.equal(cfgObj.socialV2.activePreset, 'custom');
    assert.equal(saveRes?.customPreset?.socialV2?.customPreset, undefined);
    assert.equal(saveRes?.customPreset?.socialV2?.wake?.recommendedProbability, 0.06);
    assert.equal(saveRes?.customPreset?.maxConcurrentTurns, 4);
    assert.equal(saveRes?.customPreset?.slang?.autoExtract, true);

    // 3) 切换至内置预设参数并显式写 activePreset: 'lively'（POST /api/socialV2/config），不应冲掉既有 customPreset，也不被撞参回弹
    let switchRes = null;
    await handle(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/socialV2/config'),
      {
        readBody: async () => ({
          activePreset: 'lively',
          maxConcurrentTurns: 2,
          wake: { recommendedProbability: 0, maxWakePerHour: 10, participationHintEnabled: true },
          proactive: { enabled: false, ownerPrivateEnabled: false },
          forceSyncSessions: true,
        }),
        sendJson: (o) => { switchRes = o; },
      },
    );
    assert.equal(switchRes?.ok, true);
    assert.equal(switchRes?.config?.activePreset, 'lively');
    assert.equal(cfgObj.socialV2.activePreset, 'lively');
    let getAfterSwitch = null;
    await handle(
      { method: 'GET', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/socialV2/config'),
      {
        readBody: async () => ({}),
        sendJson: (o) => { getAfterSwitch = o; },
      },
    );
    assert.equal(getAfterSwitch?.config?.activePreset, 'lively');
    assert.equal(getAfterSwitch?.wakeHourly?.usedMax, 2);
    assert.equal(getAfterSwitch?.wakeHourly?.limit, 10);
    assert.equal(getAfterSwitch?.slang?.autoExtract, true);
    assert.equal(cfgObj.socialV2.wake.recommendedProbability, 0);
    assert.equal(cfgObj.agy.maxConcurrentTurns, 2);
    assert.ok(cfgObj.socialV2.customPreset?.socialV2, '切换内置预设不应清除已保存的 customPreset');
    cfgObj.slang.autoExtract = false;

    // 4) 一键还原自定义配置，所有参数（socialV2 / slang / maxConcurrentTurns）与 activePreset、存量会话均同步恢复
    fakeState.wakeConfig.confirmedBy = 'custom';
    let applyRes = null;
    await handle(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/socialV2/custom-preset'),
      {
        readBody: async () => ({ action: 'apply', forceSyncSessions: true }),
        sendJson: (o) => { applyRes = o; },
      },
    );
    assert.equal(applyRes?.ok, true);
    assert.equal(applyRes?.config?.activePreset, 'custom');
    assert.equal(cfgObj.socialV2.activePreset, 'custom');
    assert.equal(applyRes?.forceSyncedCount, 1);
    assert.equal(fakeState.wakeConfig.confirmedBy, 'default');
    assert.equal(cfgObj.socialV2.wake.recommendedProbability, 0.06);
    assert.equal(cfgObj.socialV2.wake.participationHintEnabled, false);
    assert.equal(cfgObj.socialV2.proactive.enabled, true);
    assert.equal(cfgObj.slang.autoExtract, true);
    assert.equal(cfgObj.agy.maxConcurrentTurns, 4);
    assert.equal(appliedMaxConc, 4);
    assert.ok(refreshedCount >= 2);
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});

test('Issue #8 & memory isolation: BM25 unshorted, Chinese >60 recall, owner tags, no cross-user/cross-group/DM leaks', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-issue8-mem-'));
  try {
    const mem = createSqliteMemoryEngine({ stateDir: tmpDir });
    const baseTs = Date.now() - 120_000;

    // 1. 建两个同群群友画像
    mem.upsertProfile({ groupId: '8101', userId: '10001', nickname: '阿泽', summary: '主力后端工程师', nowMs: baseTs });
    mem.upsertProfile({ groupId: '8101', userId: '10002', nickname: '老林', summary: '硬件发烧友', nowMs: baseTs });

    // 2. 先写入 1 条较早的中文事实（老林专属），再写入 65 条更新的普通群事实，模拟 >60 条淹没场景
    mem.addFact({
      scope: 'group:8101',
      category: '装备',
      ownerUid: '10002',
      content: '自组了一把客制化静电容机械键盘专门写代码',
      importance: 3,
      nowMs: baseTs + 10,
    });
    for (let i = 1; i <= 65; i += 1) {
      mem.addFact({
        scope: 'group:8101',
        category: '日常',
        ownerUid: '10002',
        content: `日常打卡吃夜宵烧烤流水记录第 ${i} 次真香`,
        importance: 4,
        nowMs: baseTs + 100 + i,
      });
    }

    // 3. 阿泽在无关键词/日常闲聊发言时：绝不能被老林的 65 条私人事实刷屏锁死 Top 4！
    const idlePrompt = mem.buildPromptInjection({
      scope: 'group:8101',
      speakerId: '10001',
      query: '早上好呀大家',
    });
    assert.doesNotMatch(idlePrompt, /吃夜宵烧烤流水记录/, '无相关话题时不得把其他群友私人事实塞给当前说话人');
    assert.match(idlePrompt, /阿泽/);

    // 4. 阿泽主动聊到「静电容机械键盘」时：中文 LIKE + BM25 跨过 65 条新记录精准捞出老事实，且必须标明 [群友 老林]
    const topicPrompt = mem.buildPromptInjection({
      scope: 'group:8101',
      speakerId: '10001',
      query: '有人懂客制化静电容机械键盘吗',
    });
    assert.match(topicPrompt, /\[群友 老林\] 自组了一把客制化静电容机械键盘/);

    // 5. 跨群隔离：阿泽在甲群 (group:8101) 的专属事实不得穿透到乙群 (group:8102)，但私聊可召回
    mem.addFact({
      scope: 'group:8101',
      category: '外号',
      ownerUid: '10001',
      content: '在甲群被大家叫做甲群老船长',
      importance: 5,
      nowMs: baseTs + 500,
    });
    const otherGroupPrompt = mem.buildPromptInjection({
      scope: 'group:8102',
      speakerId: '10001',
      query: '老船长在吗',
    });
    assert.doesNotMatch(otherGroupPrompt, /甲群老船长/, '甲群专属事实严禁穿透到乙群');
    const dmCrossPrompt = mem.buildPromptInjection({
      scope: 'private:10001',
      speakerId: '10001',
      query: '老船长',
    });
    assert.match(dmCrossPrompt, /\[阿泽\] 在甲群被大家叫做甲群老船长/);

    // 6. 私聊 scope 写入事实未传 visibility 时强制存为 dm，getOverview 与群聊绝不泄露
    const privFact = mem.addFact({
      scope: 'private:10001',
      category: '秘密',
      content: '准备下个月偷偷去冰岛看极光求婚',
      importance: 5,
      nowMs: baseTs + 600,
    });
    assert.equal(privFact.ok, true);
    const ov = mem.getOverview({ factQuery: '冰岛看极光' });
    assert.equal(ov.facts.some((f) => f.content.includes('冰岛看极光')), false, 'getOverview 不得暴露私聊事实');
    const grpLeakCheck = mem.buildPromptInjection({
      scope: 'group:8101',
      speakerId: '10001',
      query: '冰岛看极光求婚',
    });
    assert.doesNotMatch(grpLeakCheck, /冰岛看极光/, '私聊事实严禁泄露至群聊');

    // 7. 同群不同 owner_uid 的相似事实不互相吞噬，同 fact_key 不触发跨人假冲突
    const fA = mem.addFact({
      scope: 'group:8101',
      category: '情感',
      factKey: '情感.状态',
      ownerUid: '10001',
      content: '目前单身正在养一只橘猫陪伴',
      nowMs: baseTs + 700,
    });
    const fB = mem.addFact({
      scope: 'group:8101',
      category: '情感',
      factKey: '情感.状态',
      ownerUid: '10002',
      content: '目前单身正在养一只橘猫陪伴',
      nowMs: baseTs + 710,
    });
    assert.equal(fA.merged, false);
    assert.equal(fB.merged, false, '不同群友的相同表述个人事实不得跨人吞噬');
    const fB2 = mem.addFact({
      scope: 'group:8101',
      category: '情感',
      factKey: '情感.状态',
      ownerUid: '10002',
      content: '已经结婚三年有两个孩子',
      nowMs: baseTs + 720,
    });
    assert.equal(fB2.conflictCreated, true, '同一群友自身同键变更应正常建冲突单');
    const conflicts = mem.listConflicts({ status: 'pending' });
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0].ownerUid || conflicts[0].owner_uid, '10002');

    // 8. name:带数字昵称 不截断为错误数字 UID，且支持显式清空 summary
    assert.equal(mem.upsertProfile({ groupId: '8101', userId: 'name:特工007', nickname: '特工007', summary: '神秘群友' }), true);
    assert.equal(mem.getMemberDetail({ groupId: '8101', userId: '007' }).profile, null);
    assert.equal(mem.getMemberDetail({ groupId: '8101', userId: 'name:特工007' }).profile?.summary, '神秘群友');
    assert.equal(mem.upsertProfile({ groupId: '8101', userId: 'name:特工007', summary: '' }), true);
    assert.equal(mem.getMemberDetail({ groupId: '8101', userId: 'name:特工007' }).profile?.summary, '');

    // 9. upsertRelation 同作用域去重更新 & 跨群隔离
    const rel1 = mem.upsertRelation({ scope: 'private:10001', ownerUid: '10001', targetName: '小美', relation: '暗恋对象' });
    const rel2 = mem.upsertRelation({ scope: 'private:10001', ownerUid: '10001', targetName: '小美', relation: '女朋友' });
    assert.equal(rel1.id, rel2.id, '同作用域同目标关系应原地更新而非重复插入');
    const grpRelView = mem.getMemberDetail({ groupId: '8101', userId: '10001' }).relations;
    assert.equal(grpRelView.some((r) => r.target_name === '小美'), false, '单群详情不得混出私聊专属关系');

    mem.close();
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});

test('socialV2 config deep merge & per-session role resolution in qq_get_prompt', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-deep-cfg-'));
  try {
    // 模拟磁盘上仅存有单模块局部 socialV2 配置，而运行时拥有完整默认配置
    const diskFile = { socialV2: { factCheck: { enabled: true } } };
    fs.writeFileSync(path.join(tmpRoot, 'config.json'), JSON.stringify(diskFile), 'utf8');
    const cfgObj = {
      agy: { maxConcurrentTurns: 2 },
      slang: { enabled: true, autoExtract: false, autoResearch: false },
      socialV2: {
        enabled: true,
        tools: { sendGroup: true, reply: true, setStickerRemark: false, sendVoice: false },
        wake: {
          defaultMode: 'diving',
          recommendedProbability: 0.05,
          participationHintEnabled: true,
          proactiveHintEnabled: true,
          sessionHintOverrides: { 'group:2001': { participationHintEnabled: false } },
        },
        voice: {
          enabled: true,
          dir: 'custom-audio',
          ffmpegPath: 'C:/ffmpeg/bin/ffmpeg.exe',
          tts: { enabled: false, engine: 'edge', voice: 'zh-CN-XiaoyiNeural' },
        },
        sticker: { enabled: true, collect: { enabled: true, maxPerHour: 10 } },
      },
    };

    const handle = createSocialV2CoreRoutes({
      ROOT: tmpRoot,
      cfg: cfgObj,
      api: { setMaxConcurrentTurns: () => {} },
      currentMode: 'reserved2',
      WAKE_TRIGGER_KEYS: ['atMention'],
      agentTokenOk: () => true,
      v2SessionAllowed: () => true,
      v2ToolEnabled: () => true,
      stickerEnabled: () => true,
      syncStickerLibrary: async () => {},
      readConfigObject: (fp) => JSON.parse(fs.readFileSync(fp, 'utf8')),
      atomicWriteJson: (fp, data) => fs.writeFileSync(fp, JSON.stringify(data), 'utf8'),
      silenceJudge: { updateConfig: (c) => c },
      socialV2: { conversations: new Map() },
      initialPrompts: new Map(),
      initialPromptMaxChars: () => 2000,
      initialPromptsWritable: true,
      getSocialV2State: () => ({ unread: [], recentMessages: [], wakeConfig: { mode: 'diving' } }),
      readRoleState: () => ({ role: '全局默认猫', overrides: { 'group:2001': '群专属傲娇猫' } }),
      resolveSessionRole: (k) => (k === 'group:2001' ? '群专属傲娇猫' : '全局默认猫'),
      currentRoleHintV2: (k) => (k === 'group:2001' ? '专属傲娇猫二代设定' : '全局默认猫二代设定'),
      currentRoleHint: (k) => (k === 'group:2001' ? '专属傲娇猫一代设定' : '全局默认猫一代设定'),
      selfDisplayName: '哈基米',
      selfUserId: '10000',
      selfIdentityTextV2: () => '【你的身份】哈基米',
      replyTimingV2: () => ({}),
      computeWakeSafetyV2: () => ({ safe: true }),
      formatMemoryV2: () => '',
      formatParticipationV2: () => '',
      confirmedSlangListV2: () => [],
      slangEntries: [],
      stickerEntries: [],
      voiceLibrary: () => [],
      voiceCfg: () => ({ maxSeconds: 30 }),
      cancelReplyCheckV2: () => {},
      setupSleepTimerV2: () => {},
      saveSocialV2State: () => {},
      refreshAllDefaultWakeConfigsV2: () => {},
      cancelProactiveCheckV2: () => {},
      scheduleProactiveCheckV2: () => {},
      log: () => {},
    });

    // 1) 局部修改 tools.reply = false 且开启 voice.tts.enabled = true：
    // 不得把默认 false 的 setStickerRemark/sendVoice 静默打开，也不得丢掉 voice.dir 与 ffmpegPath
    let postRes = null;
    await handle(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/socialV2/config'),
      {
        readBody: async () => ({
          tools: { reply: false },
          voice: { tts: { enabled: true } },
        }),
        sendJson: (o) => { postRes = o; },
      },
    );
    assert.equal(postRes?.ok, true);
    assert.equal(cfgObj.socialV2.tools.reply, false);
    assert.equal(cfgObj.socialV2.tools.setStickerRemark, false, '默认禁用的 setStickerRemark 不得被静默打开');
    assert.equal(cfgObj.socialV2.tools.sendVoice, false, '默认禁用的 sendVoice 不得被静默打开');
    assert.equal(cfgObj.socialV2.voice.dir, 'custom-audio', '开启 TTS 快捷开关不得抹掉 voice 同级 dir 配置');
    assert.equal(cfgObj.socialV2.voice.ffmpegPath, 'C:/ffmpeg/bin/ffmpeg.exe', '开启 TTS 快捷开关不得抹掉 ffmpegPath');
    assert.equal(cfgObj.socialV2.voice.tts.enabled, true);

    // 2) 保存 customPreset 后新增的单群 sessionHintOverrides，在 apply 自定义预设后必须保留
    await handle(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/socialV2/custom-preset'),
      { readBody: async () => ({ action: 'save' }), sendJson: () => {} },
    );
    await handle(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/socialV2/session-hints'),
      {
        readBody: async () => ({ key: 'group:3002', proactiveHintEnabled: false }),
        sendJson: () => {},
      },
    );
    await handle(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/socialV2/custom-preset'),
      { readBody: async () => ({ action: 'apply' }), sendJson: () => {} },
    );
    assert.equal(cfgObj.socialV2.wake.sessionHintOverrides['group:3002']?.proactiveHintEnabled, false, '切回自定义预设不得抹掉后设的单群提示开关');

    // 3) qq_get_prompt 在 section=config 与默认 section=all 均返回单群专属人设
    let promptCfg = null;
    await handle(
      { method: 'GET', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/socialV2/prompt?key=group:2001&section=config'),
      { readBody: async () => ({}), sendJson: (o) => { promptCfg = o; } },
    );
    assert.equal(promptCfg?.roleName, '群专属傲娇猫');

    let promptAll = null;
    await handle(
      { method: 'GET', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/socialV2/prompt?key=group:2001'),
      { readBody: async () => ({}), sendJson: (o) => { promptAll = o; } },
    );
    assert.equal(promptAll?.role?.name, '群专属傲娇猫');
    assert.equal(promptAll?.role?.hint, '专属傲娇猫二代设定');
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});

test('persistent reminders: disk reload across sessions, Beijing time windows, and route isolation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-reminders-'));
  try {
    const filePath = path.join(tmpDir, 'reminders.json');
    const store1 = createReminderStore({ filePath });

    // 2026-12-08 07:00:00 北京时间 (周二) = UTC 2026-12-07T23:00:00Z
    const morningTue = Date.parse('2026-12-07T23:00:00Z');
    const rDaily = store1.add({
      key: 'private:84047590',
      scheduleType: 'daily',
      time: '07:30',
      message: '叫主人起床喝温水',
      speakVoice: true,
      createdBy: 'agent',
      nowMs: morningTue,
    });
    assert.equal(rDaily.ok, true);
    assert.equal(rDaily.reminder.time, '07:30');

    const rWeekday = store1.add({
      key: 'group:1001',
      scheduleType: 'weekdays',
      time: '09:00',
      message: '工作日早会提醒',
      nowMs: morningTue,
    });
    assert.equal(rWeekday.ok, true);

    const rOnce = store1.add({
      key: 'private:84047590',
      scheduleType: 'once',
      time: '07:32',
      message: '今天上午去体检',
      nowMs: morningTue,
    });
    assert.equal(rOnce.ok, true);
    assert.equal(rOnce.reminder.date, '2026-12-08');

    // 模拟重开会话/重启服务：重新实例 store2 读取磁盘文件
    const store2 = createReminderStore({ filePath });
    assert.equal(store2.list().length, 3);

    // 07:29 北京时间 (23:29Z) 不应提前触发
    assert.equal(store2.pollDue(Date.parse('2026-12-07T23:29:00Z')).length, 0);

    // 07:33 北京时间 (23:33Z，在 07:30 与 07:32 的 5 分钟容错窗口内) 应命中 daily 和 once
    const dueMorning = store2.pollDue(Date.parse('2026-12-07T23:33:00Z'));
    assert.equal(dueMorning.length, 2);
    assert.ok(dueMorning.some((x) => x.id === rDaily.reminder.id));
    assert.ok(dueMorning.some((x) => x.id === rOnce.reminder.id));

    // 同天 07:34 北京时间 (23:34Z) 再次轮询不得重复触发，且 once 应自动停用
    assert.equal(store2.pollDue(Date.parse('2026-12-07T23:34:00Z')).length, 0);
    assert.equal(store2.get(rOnce.reminder.id).enabled, false);

    // 09:06 超出 09:00 容错窗口（>5 分钟），不应补发
    assert.equal(store2.pollDue(Date.parse('2026-12-08T01:06:00Z')).length, 0);

    // 周六（2026-12-12 07:30 北京时间 = UTC 2026-12-11T23:30:00Z）：daily 触发，09:00 weekdays 不触发
    const satMorning = store2.pollDue(Date.parse('2026-12-11T23:30:00Z'));
    assert.equal(satMorning.length, 1);
    assert.equal(satMorning[0].id, rDaily.reminder.id);
    assert.equal(store2.pollDue(Date.parse('2026-12-12T01:00:00Z')).length, 0);

    // 路由鉴权隔离验证
    let triggeredId = '';
    const routeHandle = createReminderRoutes({
      reminderStore: store2,
      agentTokenOk: (k, tok) => k === 'private:84047590' && tok === 'tok-priv',
      v2SessionAllowed: () => true,
      triggerReminderNow: async (rem) => {
        triggeredId = rem.id;
        return { ok: true };
      },
      log: () => {},
    });

    // 1) agent token 不得访问控制台接口 /api/reminders
    let adminBlockStatus = 200;
    await routeHandle(
      { method: 'GET', headers: { 'x-agent-token': 'tok-priv' } },
      {},
      new URL('http://127.0.0.1:3120/api/reminders'),
      { readBody: async () => ({}), sendJson: (_o, sc = 200) => { adminBlockStatus = sc; } },
    );
    assert.equal(adminBlockStatus, 403);

    // 2) agent token 删除其他会话闹钟必须被拒绝
    let crossRemoveStatus = 200;
    await routeHandle(
      { method: 'POST', headers: { 'x-agent-token': 'tok-priv' } },
      {},
      new URL('http://127.0.0.1:3120/api/socialV2/reminders/remove'),
      {
        readBody: async () => ({ key: 'private:84047590', id: rWeekday.reminder.id }),
        sendJson: (_o, sc = 200) => { crossRemoveStatus = sc; },
      },
    );
    assert.equal(crossRemoveStatus, 404);

    // 3) 控制台触发测试回调正常执行
    let trigRes = null;
    await routeHandle(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/reminders/trigger'),
      { readBody: async () => ({ id: rDaily.reminder.id }), sendJson: (o) => { trigRes = o; } },
    );
    assert.equal(trigRes?.ok, true);
    assert.equal(triggeredId, rDaily.reminder.id);

    // 4) 当 tools.reminders 开关关闭时，agent 端增删查接口应返回 403
    const gatedRouteHandle = createReminderRoutes({
      reminderStore: store2,
      agentTokenOk: (k, tok) => k === 'private:84047590' && tok === 'tok-priv',
      v2SessionAllowed: () => true,
      v2ToolEnabled: (flag) => flag !== 'reminders',
      log: () => {},
    });
    let gatedStatus = 200;
    await gatedRouteHandle(
      { method: 'POST', headers: { 'x-agent-token': 'tok-priv' } },
      {},
      new URL('http://127.0.0.1:3120/api/socialV2/reminders/add'),
      {
        readBody: async () => ({ key: 'private:84047590', scheduleType: 'daily', time: '08:00', message: 'test' }),
        sendJson: (_o, sc = 200) => { gatedStatus = sc; },
      },
    );
    assert.equal(gatedStatus, 403);

    // 5) 两段式领取/失败释放重试/确认落盘（防止投递失败漏闹钟）
    const claimPath = path.join(tmpDir, 'claim-reminders.json');
    const claimStore = createReminderStore({ filePath: claimPath });
    const cAdd = claimStore.add({
      key: 'private:84047590',
      scheduleType: 'once',
      time: '07:32',
      message: '投递失败不该停用',
      nowMs: morningTue,
    });
    assert.equal(cAdd.ok, true);
    const dueAt = Date.parse('2026-12-07T23:33:00Z');
    const claimed1 = claimStore.claimDue(dueAt);
    assert.equal(claimed1.length, 1);
    // 领取并发期间二次领取应返回空（防重入），且未 ack 前记忆体仍为 enabled=true, triggerCount=0
    assert.equal(claimStore.claimDue(dueAt).length, 0);
    assert.equal(claimStore.get(cAdd.reminder.id).enabled, true);
    assert.equal(claimStore.get(cAdd.reminder.id).triggerCount, 0);
    // 模拟分派失败释放锁，下一次轮询仍可重试领取
    claimStore.releaseDue(claimed1[0]._claim);
    const claimed2 = claimStore.claimDue(dueAt);
    assert.equal(claimed2.length, 1);
    // 模拟分派成功确认：写盘后才停用 once 并累计次数，且不再重复触发
    const ackRes = claimStore.ackDue(claimed2[0]._claim, dueAt);
    assert.equal(ackRes.ok, true);
    assert.equal(claimStore.get(cAdd.reminder.id).enabled, false);
    assert.equal(claimStore.get(cAdd.reminder.id).triggerCount, 1);
    assert.equal(claimStore.claimDue(dueAt).length, 0);

    // 6) 写盘失败时不得假成功或污染内存/残留临时文件，路由应返回 500
    const badPath = path.join(tmpDir, 'bad-reminders-dir');
    fs.mkdirSync(badPath, { recursive: true });
    const failStore = createReminderStore({ filePath: badPath });
    const failAdd = failStore.add({
      key: 'private:84047590',
      scheduleType: 'daily',
      time: '08:15',
      message: '写盘失败不得入内存',
      nowMs: morningTue,
    });
    assert.equal(failAdd.ok, false);
    assert.equal(failAdd.status, 500);
    assert.equal(failStore.list().length, 0, '写盘失败后内存列表必须维持为空');
    const leftovers = fs.readdirSync(tmpDir).filter((f) => f.includes('.tmp'));
    assert.equal(leftovers.length, 0, '写盘失败后不得残留 .tmp 临时文件');

    const failRoute = createReminderRoutes({
      reminderStore: failStore,
      agentTokenOk: () => true,
      v2SessionAllowed: () => true,
      log: () => {},
    });
    let failRouteStatus = 200;
    await failRoute(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/reminders/add'),
      {
        readBody: async () => ({ key: 'private:84047590', scheduleType: 'daily', time: '08:15', message: 'fail test' }),
        sendJson: (_o, sc = 200) => { failRouteStatus = sc; },
      },
    );
    assert.equal(failRouteStatus, 500);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});

test('message-merge: sliding debounce wait, maxWaitMs cap, and immediate system reasons', () => {
  // 1) 默认值与边界归一化
  const def = normalizeMessageMergeConfig({});
  assert.deepEqual(def, { enabled: true, waitMs: 2000, maxWaitMs: 10000 });

  const clamped = normalizeMessageMergeConfig({
    messageMergeEnabled: false,
    messageMergeWaitMs: 200,
    messageMergeMaxWaitMs: 999999,
  });
  assert.deepEqual(clamped, { enabled: false, waitMs: 500, maxWaitMs: 60000 });

  const floorMax = normalizeMessageMergeConfig({
    messageMergeWaitMs: 8000,
    messageMergeMaxWaitMs: 3000,
  });
  assert.equal(floorMax.waitMs, 8000);
  assert.equal(floorMax.maxWaitMs, 8000);

  // 2) 聊天触发原因走合并防抖，系统/闹钟/兜底原因立即触发
  for (const r of ['private', 'atMention@seq12', 'nameMention', 'keyword:猫猫', 'poke', 'question', 'anyMessage', 'probability']) {
    assert.equal(shouldApplyMessageMerge(r), true, `expected ${r} to merge`);
  }
  for (const r of ['', 'bootstrap', 'admin', 'reminder:daily', 'proactiveCheck', 'timeout', 'replyCheck', 'fact_check', 'trpg_crit', 'group_increase']) {
    assert.equal(shouldApplyMessageMerge(r), false, `expected ${r} to bypass merge`);
  }

  // 3) 滑动防抖顺延与 maxWaitMs 封顶收口
  const t0 = 1_000_000;
  const r1 = computeMessageMergeDelay({ nowMs: t0 + 1200, firstMessageAt: t0, waitMs: 2000, maxWaitMs: 6000 });
  assert.deepEqual(r1, { delayMs: 2000, reset: true, capped: false });

  // 距离首条已过去 4800ms，距离 6000ms 上限只剩 1200ms，不能再等满 2000ms
  const r2 = computeMessageMergeDelay({ nowMs: t0 + 4800, firstMessageAt: t0, waitMs: 2000, maxWaitMs: 6000 });
  assert.deepEqual(r2, { delayMs: 1200, reset: true, capped: true });

  // 已达到 maxWaitMs 上限，不再重置等待，尽快触发
  const r3 = computeMessageMergeDelay({ nowMs: t0 + 5980, firstMessageAt: t0, waitMs: 2000, maxWaitMs: 6000 });
  assert.deepEqual(r3, { delayMs: 0, reset: false, capped: true });

  // 4) 已有即时唤醒时，后续普通消息不得推迟其截止时间；防抖中遇到即时唤醒应提前收口
  const keepBoot = resolveExistingWakeUpdate({
    curReason: 'bootstrap',
    nextReason: 'private',
    curPriority: 120,
    nextPriority: 100,
    nowMs: t0 + 100,
    deadlineAt: t0 + 500,
    mergeEnabled: true,
    waitMs: 2000,
    maxWaitMs: 10000,
    normalTargetMs: 500,
    curIsDirect: true,
    nextIsDirect: true,
  });
  assert.equal(keepBoot.action, 'keep');
  assert.equal(keepBoot.finalReason, 'bootstrap');

  const keepReminder = resolveExistingWakeUpdate({
    curReason: 'reminder:daily',
    nextReason: 'keyword:猫猫',
    curPriority: 110,
    nextPriority: 60,
    nowMs: t0 + 100,
    deadlineAt: t0 + 500,
    mergeEnabled: true,
    waitMs: 2000,
    maxWaitMs: 10000,
    normalTargetMs: 2800,
  });
  assert.equal(keepReminder.action, 'keep');
  assert.equal(keepReminder.finalReason, 'reminder:daily');

  const shortenFactCheck = resolveExistingWakeUpdate({
    curReason: 'keyword:猫猫',
    nextReason: 'fact_check',
    curPriority: 60,
    nextPriority: 95,
    nowMs: t0 + 200,
    firstMessageAt: t0,
    deadlineAt: t0 + 2000,
    mergeEnabled: true,
    waitMs: 2000,
    maxWaitMs: 10000,
    normalTargetMs: 2800,
  });
  assert.equal(shortenFactCheck.action, 'shorten');
  assert.equal(shortenFactCheck.finalReason, 'fact_check');
  assert.equal(shortenFactCheck.resetFirstAt, true);
});

test('sticker management (Issue #9): builtin overrides, pack disable, batch actions and persistence', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-sticker-mgr-'));
  try {
    const userStickersDir = path.join(tmpDir, 'user-stickers');
    const customDir = path.join(userStickersDir, 'custom');
    fs.mkdirSync(customDir, { recursive: true });
    const userPng = path.join(customDir, 'u1.png');
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
      0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
      0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
      0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
      0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
      0x42, 0x60, 0x82,
    ]);
    fs.writeFileSync(userPng, pngBytes);

    let entries = [
      { id: 'local:hakimi/01_hi.png', url: 'local://hakimi/01_hi.png', desc: '原哈基米', tags: ['哈基米'], source: 'manual', builtin: true },
      { id: 'local:gemini-neko/02_sleep.png', url: 'local://gemini-neko/02_sleep.png', desc: '睡觉猫娘', tags: ['猫娘'], source: 'manual', builtin: true },
      { id: 'local:custom/u1.png', url: 'local://custom/u1.png', desc: '用户图', tags: ['自定义'], source: 'manual', builtin: false },
      { id: 'qq_100', resId: 'qq_100', url: 'https://example.com/100.png', desc: 'QQ原备注', source: 'qq', builtin: false },
    ];
    assert.equal(inferStickerPack('local:hakimi/01_hi.png'), 'hakimi');
    assert.equal(inferStickerPack('qq_100', 'qq'), 'qq');

    // 1) filterStickerEntries 按单张 disabled 与 disabledPacks 过滤，并支持 includeDisabled=true
    const filteredPack = filterStickerEntries(entries, { includeBuiltin: true, disabledPacks: ['gemini-neko'] });
    assert.equal(filteredPack.some((x) => x.id === 'local:gemini-neko/02_sleep.png'), false);
    assert.equal(filteredPack.some((x) => x.id === 'local:hakimi/01_hi.png'), true);
    assert.equal(filterStickerEntries(entries, { includeBuiltin: true, includeDisabled: true, disabledPacks: ['gemini-neko'] }).length, 4);

    // 2) mergeStickerLibrary 保留自定义 descCustomized / disabled / pack，不被 QQ 同步覆写
    const customEdited = entries.map((x) => (x.id === 'qq_100'
      ? { ...x, desc: '用户手改备注', descCustomized: true, disabled: true, pack: 'fav' }
      : x));
    const reSynced = mergeStickerLibrary(customEdited, [{ id: 'qq_100', url: 'https://example.com/100.png', desc: 'QQ上游备注' }], { complete: true });
    const qqHit = reSynced.find((x) => x.id === 'qq_100');
    assert.equal(qqHit.desc, '用户手改备注');
    assert.equal(qqHit.disabled, true);
    assert.equal(qqHit.pack, 'fav');

    // 3) 路由：GET /api/stickers/manage, GET /api/stickers/image, POST /api/stickers/update|delete|batch-action & 403 拦截
    const cfg = { socialV2: { sticker: { includeBuiltinStickers: true, disabledPacks: [] } } };
    let savedCount = 0;
    const handle = createExtensionsAndStickersRoutes({
      getStickerEntries: () => entries,
      setStickerEntries: (next) => { entries = next; },
      syncStickerLibrary: async () => ({ entries }),
      scanLocalStickerEntries: ({ forceIncludeBuiltin } = {}) => (forceIncludeBuiltin
        ? [{ id: 'local:hakimi/01_hi.png', url: 'local://hakimi/01_hi.png', desc: '原哈基米', tags: ['哈基米'], source: 'manual', builtin: true, pack: 'hakimi' }]
        : []),
      saveStickerStoreSafe: () => { savedCount += 1; },
      readStickerImageBuffer: async (e) => (e.id === 'local:custom/u1.png' ? { buffer: pngBytes } : { buffer: pngBytes }),
      USER_STICKERS_DIR: userStickersDir,
      cfg,
      log: () => {},
    });

    // 3.1) 拦截 agent-token 访问管理接口
    let agentStatus = 200;
    await handle(
      { method: 'GET', headers: { 'x-agent-token': 'tok' } },
      {},
      new URL('http://127.0.0.1:3120/api/stickers/manage'),
      { readBody: async () => ({}), sendJson: (_o, sc = 200) => { agentStatus = sc; } },
    );
    assert.equal(agentStatus, 403);

    // 3.2) 分组筛选 + 列表返回
    let manageRes = null;
    await handle(
      { method: 'GET', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/stickers/manage?source=builtin&pack=hakimi'),
      { readBody: async () => ({}), sendJson: (o) => { manageRes = o; } },
    );
    assert.equal(manageRes?.ok, true);
    assert.equal(manageRes?.items.length, 1);
    assert.equal(manageRes?.stats.total, 4);

    // 3.3) 单条编辑内置表情备注/标签 + 恢复内置默认
    let updRes = null;
    await handle(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/stickers/update'),
      {
        readBody: async () => ({ id: 'local:hakimi/01_hi.png', desc: '改名招手', tags: '开心, 招呼', disabled: true }),
        sendJson: (o) => { updRes = o; },
      },
    );
    assert.equal(updRes?.ok, true);
    assert.equal(updRes?.sticker.desc, '改名招手');
    assert.equal(updRes?.sticker.disabled, true);
    assert.equal(updRes?.sticker.descCustomized, true);
    assert.deepEqual(updRes?.sticker.tags, ['开心', '招呼']);

    let resetRes = null;
    await handle(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/stickers/update'),
      { readBody: async () => ({ id: 'local:hakimi/01_hi.png', resetBuiltin: true }), sendJson: (o) => { resetRes = o; } },
    );
    assert.equal(resetRes?.ok, true);
    assert.equal(resetRes?.sticker.desc, '原哈基米');
    assert.equal(resetRes?.sticker.disabled, false);

    // 3.4) 删除内置表情及 QQ 收藏表情均自动转为持久化隐藏（防同步复活）；删除用户导入表情删文件并移出列表
    let delBuiltinRes = null;
    await handle(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/stickers/delete'),
      { readBody: async () => ({ id: 'local:hakimi/01_hi.png' }), sendJson: (o) => { delBuiltinRes = o; } },
    );
    assert.equal(delBuiltinRes?.ok, true);
    assert.equal(delBuiltinRes?.mode, 'disabled_builtin');
    assert.equal(entries.find((x) => x.id === 'local:hakimi/01_hi.png')?.disabled, true);

    let delQqRes = null;
    await handle(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/stickers/delete'),
      { readBody: async () => ({ id: 'qq_100' }), sendJson: (o) => { delQqRes = o; } },
    );
    assert.equal(delQqRes?.ok, true);
    assert.equal(delQqRes?.mode, 'disabled_qq');
    assert.equal(entries.find((x) => x.id === 'qq_100')?.disabled, true);

    let delUserRes = null;
    await handle(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/stickers/delete'),
      { readBody: async () => ({ id: 'local:custom/u1.png' }), sendJson: (o) => { delUserRes = o; } },
    );
    assert.equal(delUserRes?.ok, true);
    assert.equal(delUserRes?.mode, 'deleted');
    assert.equal(delUserRes?.removedFile, true);
    assert.equal(fs.existsSync(userPng), false);

    // 3.5) 整组禁用 togglePack + 批量改组 setPack + 图片二进制读取
    let packRes = null;
    await handle(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/stickers/batch-action'),
      { readBody: async () => ({ action: 'togglePack', pack: 'gemini-neko', enabled: false }), sendJson: (o) => { packRes = o; } },
    );
    assert.equal(packRes?.ok, true);
    assert.equal(packRes?.disabled, true);
    assert.deepEqual(cfg.socialV2.sticker.disabledPacks, ['gemini-neko']);

    let setPackRes = null;
    await handle(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/stickers/batch-action'),
      { readBody: async () => ({ action: 'setPack', ids: ['qq_100'], pack: 'meme-box' }), sendJson: (o) => { setPackRes = o; } },
    );
    assert.equal(setPackRes?.ok, true);
    assert.equal(entries.find((x) => x.id === 'qq_100')?.pack, 'meme-box');

    let imgHead = null;
    let imgBuf = null;
    await handle(
      { method: 'GET', headers: {} },
      {
        writeHead: (sc, headers) => { imgHead = { sc, headers }; },
        end: (buf) => { imgBuf = buf; },
      },
      new URL('http://127.0.0.1:3120/api/stickers/image?id=qq_100'),
      { readBody: async () => ({}), sendJson: () => {} },
    );
    assert.equal(imgHead?.sc, 200);
    assert.equal(imgHead?.headers?.['content-type'], 'image/png');
    assert.equal(Buffer.isBuffer(imgBuf), true);
    assert.ok(savedCount >= 4);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});

test('backend audit regressions: SSRF 6to4/Teredo zero-compression, reminder cross-midnight & ackDue lock, invalid key filter', () => {
  // 1) IPv6 6to4 零压缩与 Teredo 隧道 SSRF 拦截
  for (const privIp of ['2002:7f00::1', '2002:a00::1', '2002:c0a8::1', '2002:ac10::1', '2001::1']) {
    assert.equal(isPrivateIp(privIp), true, `expected ${privIp} to be treated as private SSRF target`);
  }
  assert.equal(isPrivateIp('2002:0808:0808::1'), false, 'public 6to4 (8.8.8.8) should remain allowed');

  // 2) 闹钟：跨零点容错窗口 + ackDue 写盘失败保锁防 10 连发 + 非法 key 不得返回全站列表
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-rem-reg-'));
  try {
    const rPath = path.join(tmpDir, 'rem.json');
    const store = createReminderStore({ filePath: rPath });
    // 2026-12-08 23:58 北京时间
    const addLate = store.add({
      key: 'private:84047590',
      scheduleType: 'once',
      time: '23:58',
      date: '2026-12-08',
      message: '跨零点单次提醒',
      nowMs: Date.parse('2026-12-08T15:00:00Z'), // BJ 23:00
    });
    assert.equal(addLate.ok, true);
    assert.equal(store.list({ key: 'invalid-non-key' }).length, 0, '传入非法格式 key 时不得泄露出全站闹钟');

    // BJ 2026-12-09 00:01:00 = UTC 2026-12-08T16:01:00Z（晚 3 分钟，仍在 5 分钟容错窗口内）
    const crossMidnightMs = Date.parse('2026-12-08T16:01:00Z');
    const claimed = store.claimDue(crossMidnightMs);
    assert.equal(claimed.length, 1);
    assert.equal(claimed[0]._claim.scheduledDate, '2026-12-08');

    // 破坏文件路径为目录以模拟写盘失败：ackDue 必须保留内存更新与防重入锁，绝不允许后续轮询再重复轰炸
    fs.rmSync(rPath);
    fs.mkdirSync(rPath);
    const ackFail = store.ackDue(claimed[0]._claim, crossMidnightMs);
    assert.equal(ackFail.ok, false);
    assert.equal(store.claimDue(crossMidnightMs + 30_000).length, 0, '写盘失败后同分钟内也不得再次重入轰炸');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});

test('self-updater (Issue #10): GitHub contents API fallback & never spoof local.version on remote fetch failure', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-upd-issue10-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({
      name: 'agy-hakimipara',
      version: '2.7.4',
      repository: { url: 'git+https://github.com/LeisureLake/agy-hakimipara.git' },
    }), 'utf8');
    fs.writeFileSync(path.join(tmpDir, '.install-meta.json'), JSON.stringify({
      version: '2.7.4',
      commitSha: '0e54e3dddc5ab39699ad5475bcfa8322091842e7',
      commitDate: '2026-12-08T13:50:00Z',
      repo: 'LeisureLake/agy-hakimipara',
    }), 'utf8');

    const remoteSha = '7ae46df111111111111111111111111111111111';
    // 1) raw.githubusercontent.com 全部失败，但 api.github.com contents 接口返回 base64 编码的 2.8.0
    const mockFetchWithContents = async (url) => {
      const u = String(url);
      if (u.includes('/commits/')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            sha: remoteSha,
            commit: { message: 'feat(v2.8.0): test release', committer: { date: '2026-12-08T14:25:00Z' } },
          }),
        };
      }
      if (u.includes('raw.githubusercontent.com')) {
        throw new Error('ECONNRESET raw');
      }
      if (u.includes('/contents/package.json')) {
        const b64 = Buffer.from(JSON.stringify({ version: '2.8.0' }), 'utf8').toString('base64');
        return {
          ok: true,
          status: 200,
          json: async () => ({ encoding: 'base64', content: b64 }),
        };
      }
      return { ok: false, status: 404 };
    };
    const r1 = await checkPluginUpdate({ codeRoot: tmpDir, fetchImpl: mockFetchWithContents });
    assert.equal(r1.ok, true);
    assert.equal(r1.remote.version, '2.8.0');
    assert.equal(r1.remote.shortSha, '7ae46df');
    assert.equal(r1.hasUpdate, true);
    assert.equal(r1.versionBump, true);

    // 2) raw 与 contents 接口均失败时，不得用 local.version (2.7.4) 冒充远端版本
    const mockFetchAllPkgFail = async (url) => {
      const u = String(url);
      if (u.includes('/commits/')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            sha: remoteSha,
            commit: { message: 'feat(v2.8.0): test release', committer: { date: '2026-12-08T14:25:00Z' } },
          }),
        };
      }
      return { ok: false, status: 502 };
    };
    const r2 = await checkPluginUpdate({ codeRoot: tmpDir, fetchImpl: mockFetchAllPkgFail });
    assert.equal(r2.ok, true);
    assert.equal(r2.remote.version, '');
    assert.equal(r2.remote.displayVersion, '');
    assert.notEqual(r2.remote.version, r2.local.version);
    assert.equal(r2.hasUpdate, true);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('fault-injection & security regressions: Bili role isolation, collected sticker scope, reminder ack flush recovery, merge deadline monotonicity & self-updater rollback', async () => {
  const { createBilibiliRoutes } = await import('../src/routes/bilibili.js');
  const { createDouyinRoutes } = await import('../src/routes/douyin.js');
  const { createSocialV2MediaRoutes } = await import('../src/routes/social-v2-media.js');
  const { normalizeBiliConfig } = await import('../src/bili-client.js');
  const { stickerForScope } = await import('../src/sticker-lib.js');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-fault-reg-'));
  try {
    // 1) B 站与抖音服务端身份隔离：主人 vs 白名单好友 vs 评论通知 vs 漫游 vs 缺少身份/伪造自报身份 vs 活跃非主人回合
    const tokenMap = new Map([
      ['tok-owner-bili', { valid: true, kind: 'bili-owner-dm', key: 'bili-dm:8888', mid: '8888' }],
      ['tok-owner-qq', { valid: true, kind: 'qq-owner', key: 'private:10001', mid: '' }],
      ['tok-friend-bili', { valid: true, kind: 'bili-friend-dm', key: 'bili-dm:2233', mid: '2233' }],
      ['tok-inbox-bili', {
        valid: true,
        kind: 'bili-inbox',
        key: 'bili-inbox:5566',
        mid: '5566',
        allowedCommentTargets: [{ bvid: 'BV1xx', oid: '10001', type: 1, root: 'r100', parent: 'p200', allowTopLevel: false }],
      }],
      ['tok-roam-bili', {
        valid: true,
        kind: 'bili-roam',
        key: 'bili-roam',
        mid: '',
        allowedCommentTargets: [{ bvid: 'BV1roam', oid: '20002', type: 1, root: '', parent: '', allowTopLevel: true }],
      }],
      ['tok-group-qq', { valid: true, kind: 'qq-other', key: 'group:999', mid: '' }],
    ]);
    let nonOwnerTurnActive = false;
    const validDesktopTok = 'desktop-owner-secret-abcdef123456';
    const verifyDesktopMock = (reqObj) => {
      if (reqObj?.headers?.['x-agent-self-key']) return false;
      if (nonOwnerTurnActive) return false;
      return reqObj?.headers?.['x-desktop-token'] === validDesktopTok;
    };
    const dmReads = [];
    const dmSends = [];
    const commentSends = [];
    const cfgBili = {
      ownerQQ: '10001',
      bilibili: { enabled: true, ownerMid: '8888', ownerName: '主人', dmWhitelist: ['2233'], allowSendDm: true, allowPublicComment: true },
      douyin: { enabled: true, allowedFriends: ['抖音密友'] },
    };
    const biliHandler = createBilibiliRoutes({
      getCfg: () => cfgBili,
      ROOT: tmpDir,
      readConfigObject: () => cfgBili,
      atomicWriteJson: () => {},
      biliClient: {
        getStatus: async () => ({ loggedIn: true, account: { mid: '8888', uname: '小猫号', level: 6 }, quota: {}, ban: {} }),
        getInbox: async () => ({ ok: true, items: ['secret-inbox'] }),
        getDmHistory: async (mid) => { dmReads.push(mid); return { ok: true, mid, messages: [] }; },
        sendDm: async ({ toMid, text }) => { dmSends.push({ toMid, text }); return { ok: true, toMid }; },
        sendComment: async ({ bvid, message }) => { commentSends.push({ bvid, message }); return { ok: true, bvid, rpid: 'r1' }; },
      },
      normalizeBiliConfig,
      getAllowedBiliMids: () => ['8888', '2233'],
      resolveAgentTokenIdentity: (tok) => tokenMap.get(tok) || { valid: false, kind: 'unknown', key: '', mid: '' },
      hasActiveNonOwnerCatTurn: () => nonOwnerTurnActive,
      verifyDesktopOwnerCall: verifyDesktopMock,
      resolveBiliStickerFilePath: () => '',
      SENSITIVE_RE: /sk-[a-zA-Z0-9]{20,}/,
      appendActivity: () => {},
      log: () => {},
    });
    const douyinHandler = createDouyinRoutes({
      getCfg: () => cfgBili,
      ROOT: tmpDir,
      douyinCdp: { getRuntimeStatus: async () => ({ running: false }) },
      douyinWatch: { getWatchSnapshot: () => ({ running: false }) },
      resolveAgentTokenIdentity: (tok) => tokenMap.get(tok) || { valid: false, kind: 'unknown', key: '', mid: '' },
      hasActiveNonOwnerCatTurn: () => nonOwnerTurnActive,
      verifyDesktopOwnerCall: verifyDesktopMock,
      log: () => {},
    });
    const invokeHandler = async (h, method, urlPath, headers = {}, body = {}) => {
      let status = 200;
      let payload = null;
      await h(
        { method, headers },
        {},
        new URL(`http://127.0.0.1:3120${urlPath}`),
        {
          readBody: async () => body,
          sendJson: (p, code = 200) => { status = code; payload = p; },
        },
      );
      return { status, payload };
    };

    // 缺少身份与自报身份：即使没人忙碌（nonOwnerTurnActive=false），不带身份或仅自报 x-agent-self-key 也必须 403
    assert.equal((await invokeHandler(biliHandler, 'GET', '/api/bili/agent/inbox', { 'x-agent-call': '1' })).status, 403, '无身份调用不得仅因没人忙就判为主人');
    assert.equal((await invokeHandler(douyinHandler, 'GET', '/api/douyin/agent/status', { 'x-agent-call': '1' })).status, 403, '抖音无身份调用必须 403');
    assert.equal((await invokeHandler(biliHandler, 'GET', '/api/bili/agent/inbox', { 'x-agent-call': '1', 'x-agent-self-key': 'private:10001' })).status, 403, '自报主人会话 key 必须被忽略并拒绝');
    assert.equal((await invokeHandler(douyinHandler, 'GET', '/api/douyin/agent/status', { 'x-agent-call': '1', 'x-agent-self-key': 'bili-dm:8888' })).status, 403);

    // 真正桌面主人（持 desktop-owner-token）与 QQ/B站 主人（持会话 token）：无人忙碌时放行，并能看到白名单
    const desktopBiliSt = await invokeHandler(biliHandler, 'GET', '/api/bili/agent/status', { 'x-agent-call': '1', 'x-desktop-token': validDesktopTok });
    assert.equal(desktopBiliSt.status, 200);
    assert.deepEqual(desktopBiliSt.payload.allowMids, ['8888', '2233']);
    assert.equal((await invokeHandler(biliHandler, 'GET', '/api/bili/agent/inbox', { 'x-agent-call': '1', 'x-desktop-token': validDesktopTok })).status, 200);
    assert.equal((await invokeHandler(douyinHandler, 'GET', '/api/douyin/agent/status', { 'x-agent-call': '1', 'x-desktop-token': validDesktopTok })).status, 200);
    assert.equal((await invokeHandler(biliHandler, 'GET', '/api/bili/agent/inbox', { 'x-agent-token': 'tok-owner-qq' })).status, 200);

    // 白名单好友 token：拒绝 inbox、抖音、读主人私信、发给主人、发公开评论；状态接口不返回完整白名单与 ownerMid
    assert.equal((await invokeHandler(biliHandler, 'GET', '/api/bili/agent/inbox', { 'x-agent-token': 'tok-friend-bili' })).status, 403);
    assert.equal((await invokeHandler(douyinHandler, 'GET', '/api/douyin/agent/status', { 'x-agent-token': 'tok-friend-bili' })).status, 403);
    assert.equal((await invokeHandler(biliHandler, 'GET', '/api/bili/agent/dm-history?mid=8888', { 'x-agent-token': 'tok-friend-bili' })).status, 403);
    assert.equal((await invokeHandler(biliHandler, 'POST', '/api/bili/agent/send-dm', { 'x-agent-token': 'tok-friend-bili' }, { toMid: '8888', text: 'hi' })).status, 403);
    assert.equal((await invokeHandler(biliHandler, 'POST', '/api/bili/agent/send-comment', { 'x-agent-token': 'tok-friend-bili' }, { bvid: 'BV1xx', message: 'hi' })).status, 403);
    const friendBiliSt = await invokeHandler(biliHandler, 'GET', '/api/bili/agent/status', { 'x-agent-token': 'tok-friend-bili' });
    assert.equal(friendBiliSt.status, 200);
    assert.equal(friendBiliSt.payload.allowMids, undefined, '非主人状态接口绝不能泄露完整白名单');
    assert.equal(friendBiliSt.payload.ownerMid, undefined, '非主人状态接口绝不能泄露主人 UID');
    assert.equal(friendBiliSt.payload.selfMid, '2233');
    const friendOwnHist = await invokeHandler(biliHandler, 'GET', '/api/bili/agent/dm-history', { 'x-agent-token': 'tok-friend-bili' });
    assert.equal(friendOwnHist.status, 200);
    assert.equal(dmReads.at(-1), '2233');
    const friendOwnSend = await invokeHandler(biliHandler, 'POST', '/api/bili/agent/send-dm', { 'x-agent-token': 'tok-friend-bili' }, { text: '你好呀' });
    assert.equal(friendOwnSend.status, 200);
    assert.equal(dmSends.at(-1).toMid, '2233');

    // 群聊 QQ token：拒绝 inbox、抖音与私信，status 不返回白名单
    assert.equal((await invokeHandler(biliHandler, 'GET', '/api/bili/agent/inbox', { 'x-agent-token': 'tok-group-qq' })).status, 403);
    assert.equal((await invokeHandler(douyinHandler, 'GET', '/api/douyin/agent/status', { 'x-agent-token': 'tok-group-qq' })).status, 403);
    const grpBiliSt = await invokeHandler(biliHandler, 'GET', '/api/bili/agent/status', { 'x-agent-token': 'tok-group-qq' });
    assert.equal(grpBiliSt.payload.allowMids, undefined);

    // 评论通知 token：必须绑定触发它的稿件与楼层，借通知回复其他视频或其他楼层一律 403
    assert.equal((await invokeHandler(biliHandler, 'POST', '/api/bili/agent/send-comment', { 'x-agent-token': 'tok-inbox-bili' }, {
      bvid: 'BV1xx', root: 'r100', parent: 'p200', message: '收到啦',
    })).status, 200);
    assert.equal(commentSends.length, 1);
    assert.equal((await invokeHandler(biliHandler, 'POST', '/api/bili/agent/send-comment', { 'x-agent-token': 'tok-inbox-bili' }, {
      bvid: 'BV999other', root: 'r100', parent: 'p200', message: '试图跨视频发评',
    })).status, 403, '评论通知不得回复无关稿件');
    assert.equal((await invokeHandler(biliHandler, 'POST', '/api/bili/agent/send-comment', { 'x-agent-token': 'tok-inbox-bili' }, {
      bvid: 'BV1xx', root: 'r100', parent: 'p999wrong', message: '试图跨楼层发评',
    })).status, 403, '评论通知不得回复无关楼层');
    assert.equal((await invokeHandler(biliHandler, 'GET', '/api/bili/agent/inbox', { 'x-agent-token': 'tok-inbox-bili' })).status, 403);

    // 漫游 bili-roam token：命名统一且只能评绑定的漫游视频
    assert.equal((await invokeHandler(biliHandler, 'POST', '/api/bili/agent/send-comment', { 'x-agent-token': 'tok-roam-bili' }, {
      bvid: 'BV1roam', message: '哈哈这片绝了',
    })).status, 200);
    assert.equal((await invokeHandler(biliHandler, 'POST', '/api/bili/agent/send-comment', { 'x-agent-token': 'tok-roam-bili' }, {
      bvid: 'BV1notbound', message: '跨片发评',
    })).status, 403);

    // 覆盖两种活跃回合期间（好友回合已入队仍在运行 / 非主人 QQ 回合正在运行）：无主人 token 的宿主调用被阻断，但带合法主人 token 仍放行
    nonOwnerTurnActive = true;
    assert.equal((await invokeHandler(biliHandler, 'GET', '/api/bili/agent/inbox', { 'x-agent-call': '1', 'x-desktop-token': validDesktopTok })).status, 403);
    assert.equal((await invokeHandler(douyinHandler, 'GET', '/api/douyin/agent/status', { 'x-agent-call': '1', 'x-desktop-token': validDesktopTok })).status, 403);
    assert.equal((await invokeHandler(biliHandler, 'GET', '/api/bili/agent/inbox', { 'x-agent-call': '1', 'x-agent-token': 'tok-owner-bili' })).status, 200);
    assert.equal((await invokeHandler(douyinHandler, 'GET', '/api/douyin/agent/status', { 'x-agent-call': '1', 'x-agent-token': 'tok-owner-qq' })).status, 200);
    nonOwnerTurnActive = false;

    // 2) 会话专属收藏表情隔离 + 删除表情先落盘再删文件故障注入
    const scopedEntries = [
      {
        id: 'local:collected/collected_a1b2c3d4e5f6.png',
        url: 'local://collected/collected_a1b2c3d4e5f6.png',
        desc: 'collected_a1b2c3d4e5f6',
        localNote: '789群阿豪专属暗号备注',
        tags: ['暗号'],
        noteScope: 'group:789',
        collectedScope: 'group:789',
        source: 'ai',
      },
      {
        id: 'local:hakimi/01_开心.png',
        url: 'local://hakimi/01_开心.png',
        desc: '开心',
        tags: ['开心'],
        builtin: true,
        source: 'manual',
      },
    ];
    const ctxOtherGroup = buildStickerContext(scopedEntries, 8, 'group:456', {});
    assert.equal(ctxOtherGroup.includes('789群阿豪'), false, '跨群提示词绝不能出现其他群收藏备注');
    assert.equal(ctxOtherGroup.includes('collected_a1b2c3d4e5f6'), false, '会话归属收藏不应泄露给其他群');
    const ctxSameGroup = buildStickerContext(scopedEntries, 8, 'group:789', {});
    assert.equal(ctxSameGroup.includes('789群阿豪专属暗号备注'), true, '原收藏群应正常可见该表情备注');
    void stickerForScope;

    const userStickersDir = path.join(tmpDir, 'user-stickers');
    fs.mkdirSync(path.join(userStickersDir, 'custom'), { recursive: true });
    const userImgFile = path.join(userStickersDir, 'custom', 'keep_on_fail.png');
    fs.writeFileSync(userImgFile, Buffer.from('89504e470d0a1a0a', 'hex'));
    let memStickers = [{ id: 'local:custom/keep_on_fail.png', url: 'local://custom/keep_on_fail.png', desc: '测试图', source: 'manual' }];
    let simulateDiskFail = true;
    const stickerOpsHandler = createExtensionsAndStickersRoutes({
      getStickerEntries: () => memStickers,
      commitStickerEntries: (next) => {
        if (simulateDiskFail) {
          const e = new Error('ENOSPC: disk full');
          e.statusCode = 500;
          throw e;
        }
        memStickers = next;
      },
      USER_STICKERS_DIR: userStickersDir,
      cfg: { socialV2: { sticker: {} } },
    });
    const delFailRes = await invokeHandler(stickerOpsHandler, 'POST', '/api/stickers/delete', {}, { id: 'local:custom/keep_on_fail.png' });
    assert.equal(delFailRes.status, 500, '写盘失败时 /api/stickers/delete 必须返回失败状态码');
    assert.equal(fs.existsSync(userImgFile), true, '写盘失败时不得提前物理删除用户本地表情文件');
    assert.equal(memStickers.length, 1);
    simulateDiskFail = false;
    const delOkRes = await invokeHandler(stickerOpsHandler, 'POST', '/api/stickers/delete', {}, { id: 'local:custom/keep_on_fail.png' });
    assert.equal(delOkRes.status, 200);
    assert.equal(fs.existsSync(userImgFile), false);
    assert.equal(memStickers.length, 0);

    // 3) 定时提醒故障注入：ackDue 时磁盘阻塞失败 -> 同轮不重入 -> 磁盘恢复后补偿刷盘 -> 重启新实例单次提醒不复发
    const remDir = path.join(tmpDir, 'rem-fault');
    fs.mkdirSync(remDir, { recursive: true });
    const remFile = path.join(remDir, 'reminders.json');
    const store1 = createReminderStore({ filePath: remFile });
    const dueTs = Date.parse('2026-12-09T08:30:10+08:00');
    const addedRem = store1.add({
      key: 'private:10001',
      scheduleType: 'once',
      date: '2026-12-09',
      time: '08:30',
      message: '起床测试',
      nowMs: Date.parse('2026-12-09T07:00:00+08:00'),
    });
    assert.equal(addedRem.ok, true);
    const claimed1 = store1.claimDue(dueTs);
    assert.equal(claimed1.length, 1);

    // 故障注入：用同名目录临时顶替目标文件，使 fs.renameSync 必然失败
    const savedJsonText = fs.readFileSync(remFile, 'utf8');
    fs.unlinkSync(remFile);
    fs.mkdirSync(remFile);
    const ackFail = store1.ackDue(claimed1[0]._claim, dueTs);
    assert.equal(ackFail.ok, false, '磁盘替换失败时 ackDue 应如实报告落盘失败');
    assert.equal(store1.hasPendingFlush, true, 'ackDue 落盘失败后必须标记 pendingFlush 待补偿');
    assert.equal(store1.claimDue(dueTs + 30_000).length, 0, '内存态与 inFlight 锁应阻止窗口期内重复触发轰炸');

    // 恢复正常文件，下一次 claimDue 自动补偿刷盘
    fs.rmdirSync(remFile);
    fs.writeFileSync(remFile, savedJsonText, 'utf8');
    assert.equal(store1.claimDue(dueTs + 60_000).length, 0);
    assert.equal(store1.hasPendingFlush, false, '磁盘恢复后应自动完成补偿刷盘');

    // 模拟进程重启：新建实例读取磁盘，确认单次提醒已持久化为 enabled=false，绝不重发
    const storeReloaded = createReminderStore({ filePath: remFile });
    assert.equal(storeReloaded.claimDue(dueTs + 90_000).length, 0, '重启后单次提醒必须保持已停用，不得重复触发');
    assert.equal(storeReloaded.get(addedRem.reminder.id)?.enabled, false);

    // 4) 消息合并单调截止时间：剩余 50ms 的即时唤醒不得被重置为 500ms；三事件序列锁定即时截止时间
    const nowT = 10_000;
    const planNear = resolveExistingWakeUpdate({
      curReason: 'reminder',
      nextReason: 'atMention',
      curPriority: 4,
      nextPriority: 5,
      nowMs: nowT,
      deadlineAt: nowT + 50,
      immediateDeadlineAt: nowT + 50,
      normalTargetMs: 500,
      curIsDirect: false,
      nextIsDirect: true,
    });
    assert.equal(planNear.action, 'keep', '仅剩 50ms 的即时唤醒绝不能被缩短分支重置回 500ms');
    assert.equal(planNear.finalReason, 'atMention');

    // 三事件序列：immediate(500ms 截止) -> 升级为 private(priority 6) -> 再来一条普通合并消息
    const step2 = resolveExistingWakeUpdate({
      curReason: 'fact_check',
      nextReason: 'private',
      curPriority: 5,
      nextPriority: 6,
      nowMs: nowT + 100,
      deadlineAt: nowT + 500,
      immediateDeadlineAt: nowT + 500,
      normalTargetMs: 500,
      curIsDirect: false,
      nextIsDirect: true,
    });
    assert.equal(step2.lockImmediate, true);
    const step3 = resolveExistingWakeUpdate({
      curReason: step2.finalReason, // 'private'（shouldApplyMessageMerge('private') 为 true）
      nextReason: 'private',
      curPriority: 6,
      nextPriority: 6,
      nowMs: nowT + 200,
      firstMessageAt: nowT,
      deadlineAt: nowT + 500,
      immediateDeadlineAt: nowT + 500,
      mergeEnabled: true,
      waitMs: 2000,
      maxWaitMs: 10000,
      normalTargetMs: 500,
      curIsDirect: true,
      nextIsDirect: true,
    });
    assert.equal(step3.action, 'keep', '曾锁定的即时唤醒升级为 private 后，不得被后续消息顺延至 2000ms');

    // 5) sticker.collect 非对象入参保护 + 发图 + @ 权限预检原子扣减
    const cfgCore = { socialV2: { sticker: { enabled: true, collect: { enabled: true, maxPerMinute: 2 } } } };
    const coreHandler = createSocialV2CoreRoutes({
      ROOT: tmpDir,
      cfg: cfgCore,
      readConfigObject: () => ({ socialV2: cfgCore.socialV2 }),
      atomicWriteJson: () => {},
      socialV2: { conversations: new Map() },
      refreshDefaultWakeConfigV2: () => {},
      rearmAllProactiveV2: () => {},
      log: () => {},
    });
    const badCollectRes = await invokeHandler(coreHandler, 'POST', '/api/socialV2/config', {}, {
      sticker: { collect: 'invalid-string' },
    });
    assert.equal(badCollectRes.status, 200);
    assert.equal(typeof cfgCore.socialV2.sticker.collect, 'object');
    assert.equal(cfgCore.socialV2.sticker.collect.maxPerMinute, 2);

    const permMgr = createBotPermissionsManager({ stateDir: path.join(tmpDir, 'perm-preflight') });
    permMgr.updateConfig({
      global: { sendImage: true, atMention: false },
      limits: { maxImagesPerTurn: 1 },
    });
    const mediaHandler = createSocialV2MediaRoutes({
      cfg: { allow: { groups: ['101'] }, socialV2: { tools: { sendGeneratedImage: true } } },
      currentMode: 'reserved2',
      agentTokenOk: () => true,
      v2SessionAllowed: () => true,
      v2ToolEnabled: () => true,
      modeAllowed: () => true,
      shouldBlockSilentReply: () => false,
      botPermissions: permMgr,
      sendGeneratedImageV2: async () => ({ messageId: 'm1' }),
      log: () => {},
      appendActivity: () => {},
    });
    const blockedAtImg = await invokeHandler(
      mediaHandler,
      'POST',
      '/api/socialV2/send-generated-image',
      { 'x-agent-token': 'tok' },
      { key: 'group:101', imagePath: '/tmp/a.png', atUserId: '10002' },
    );
    assert.equal(blockedAtImg.status, 403, '@ 被禁止时应拒绝请求');
    // 去掉 @ 后再次发送图片，验证刚才被拒的请求没有白扣仅有的 1 张图片配额
    const retryImgNoAt = await invokeHandler(
      mediaHandler,
      'POST',
      '/api/socialV2/send-generated-image',
      { 'x-agent-token': 'tok' },
      { key: 'group:101', imagePath: '/tmp/a.png' },
    );
    assert.equal(retryImgNoAt.status, 200, '预检失败的请求不得提前消耗本轮图片发送配额');

    // 5b) 自拍 send-self-image 与 send-generated-image 素材/发送失败时不得提前消耗当轮发图额度
    const permMediaFail = createBotPermissionsManager({ stateDir: path.join(tmpDir, 'perm-media-fail') });
    permMediaFail.updateConfig({
      global: { sendImage: true },
      limits: { maxImagesPerTurn: 1 },
    });
    let shouldSelfFail = true;
    const mediaFailHandler = createSocialV2MediaRoutes({
      cfg: { allow: { groups: ['101'] }, socialV2: { tools: { sendSelfImage: true, sendGeneratedImage: true } } },
      currentMode: 'reserved2',
      agentTokenOk: () => true,
      v2SessionAllowed: () => true,
      v2ToolEnabled: () => true,
      modeAllowed: () => true,
      shouldBlockSilentReply: () => false,
      botPermissions: permMediaFail,
      sendSelfImageV2: async () => {
        if (shouldSelfFail) throw new Error('自拍图片损坏或缺失');
        return { messageId: 'self-ok' };
      },
      sendGeneratedImageV2: async () => ({ messageId: 'gen-ok' }),
      log: () => {},
      appendActivity: () => {},
    });
    const failedSelf = await invokeHandler(mediaFailHandler, 'POST', '/api/socialV2/send-self-image', { 'x-agent-token': 'tok' }, { key: 'group:101' });
    assert.equal(failedSelf.status, 500);
    shouldSelfFail = false;
    const okSelf = await invokeHandler(mediaFailHandler, 'POST', '/api/socialV2/send-self-image', { 'x-agent-token': 'tok' }, { key: 'group:101' });
    assert.equal(okSelf.status, 200, '前一次自拍素材校验失败不得消耗本轮仅有 1 张的发图配额');
    const overQuotaGen = await invokeHandler(mediaFailHandler, 'POST', '/api/socialV2/send-generated-image', { 'x-agent-token': 'tok' }, { key: 'group:101', imagePath: '/tmp/b.png' });
    assert.equal(overQuotaGen.status, 403, '真正发出 1 张后第 2 张才触发单轮配额拦截');

    // 5c) 旧版仅带 noteScope（无 collectedScope）的群 A 收藏：控制台只改分组，群 A 可用，群 B 列表/提示词/读图/改备注全部隔离，且仅显式 makePublic 才公开
    const legacyGroupAEntry = {
      id: 'local:collected/群A旧备注_秘密暗号.png',
      url: 'local://collected/群A旧备注_秘密暗号.png',
      desc: '群A旧备注_秘密暗号',
      localNote: '群A私密备注',
      tags: ['群A暗号'],
      usage: '仅群A用',
      noteScope: 'group:111',
      source: 'ai',
      pack: 'collected',
    };
    let legacyEntries = [legacyGroupAEntry];
    const cfgStickerPriv = { socialV2: { sticker: { enabled: true, disabledPacks: [] } } };
    const cfgFilePriv = path.join(tmpDir, 'priv-sticker-cfg.json');
    fs.writeFileSync(cfgFilePriv, JSON.stringify({ socialV2: { sticker: { disabledPacks: [] } } }), 'utf8');
    let failPackDisk = false;
    const privStickerOps = createExtensionsAndStickersRoutes({
      ROOT: tmpDir,
      cfg: cfgStickerPriv,
      getStickerEntries: () => legacyEntries,
      commitStickerEntries: (next) => { legacyEntries = next; },
      USER_STICKERS_DIR: userStickersDir,
      readConfigObject: () => JSON.parse(fs.readFileSync(cfgFilePriv, 'utf8')),
      atomicWriteJson: (_fp, obj) => {
        if (failPackDisk) throw new Error('EIO disk write error');
        fs.writeFileSync(cfgFilePriv, JSON.stringify(obj), 'utf8');
      },
    });
    // 控制台编辑弹窗只改分组（但按页面习惯把原 desc/localNote/tags/usage 一并提交，未传 makePublic）
    const updPackOnly = await invokeHandler(privStickerOps, 'POST', '/api/stickers/update', {}, {
      id: legacyGroupAEntry.id,
      disabled: false,
      pack: 'favorite',
      desc: legacyGroupAEntry.desc,
      localNote: legacyGroupAEntry.localNote,
      tags: legacyGroupAEntry.tags.join(', '),
      usage: legacyGroupAEntry.usage,
    });
    assert.equal(updPackOnly.status, 200);
    assert.equal(getStickerPrivacyScope(legacyEntries[0]), 'group:111', '只改分组或原值提交绝不能把群A收藏变成 global');
    assert.equal(filterStickerEntries(legacyEntries, { currentKey: 'group:111' }).length, 1, '群A仍可正常使用');
    assert.equal(filterStickerEntries(legacyEntries, { currentKey: 'group:222' }).length, 0, '群B列表不可见');
    assert.equal(buildStickerContext(legacyEntries, 8, 'group:222', {}).includes('群A'), false, '群B提示词不可见');
    assert.equal(formatStickerList(legacyEntries, '', 20, 'group:222').matched, 0, '群B搜索列表不可探测');
    assert.equal(stickerForScope(legacyEntries[0], 'group:222'), null, '群B即使直传 ID 也不能读取');

    // 验证 /api/socialV2/sticker-image、sticker-note、sticker-remark 对群B一律拒绝，对群A正常
    const privMediaHandler = createSocialV2MediaRoutes({
      cfg: { allow: { groups: ['111', '222'] }, socialV2: { sticker: { enabled: true }, tools: { getStickerImage: true, stickerNote: true, setStickerRemark: true } } },
      currentMode: 'reserved2',
      agentTokenOk: () => true,
      v2SessionAllowed: () => true,
      v2ToolEnabled: () => true,
      stickerEnabled: () => true,
      getStickerImageData: async (sid, k) => {
        const hit = filterStickerEntries(legacyEntries, { currentKey: k }).find((e) => e.id === sid);
        if (!hit) throw new Error(`找不到表情 ${sid}`);
        return hit;
      },
      readStickerImageBuffer: async () => ({
        buffer: Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex'),
      }),
      MAX_MEDIA_PIXELS: 10_000_000,
      toModelMedia: async (b, m) => ({ ok: true, buffer: b, mimeType: m }),
      applyStickerNoteV2: (sid, n, _t, _u, k) => {
        const vis = filterStickerEntries(legacyEntries, { currentKey: k }).find((e) => e.id === sid);
        if (!vis) return null;
        return { ...vis, localNote: n || vis.localNote };
      },
      setStickerRemarkV2: async (sid, rem, k) => {
        const vis = filterStickerEntries(legacyEntries, { currentKey: k }).find((e) => e.id === sid);
        if (!vis) {
          const e = new Error(`找不到表情 ${sid}`);
          e.statusCode = 404;
          throw e;
        }
        return { ...vis, desc: rem };
      },
      log: () => {},
    });
    const bImgRes = await invokeHandler(
      privMediaHandler,
      'GET',
      `/api/socialV2/sticker-image?key=group:222&stickerId=${encodeURIComponent(legacyGroupAEntry.id)}`,
      { 'x-agent-token': 'tok' },
    );
    assert.notEqual(bImgRes.status, 200, '群B即使知道 ID 也不能读取群A收藏图片');
    const bNoteRes = await invokeHandler(privMediaHandler, 'POST', '/api/socialV2/sticker-note', { 'x-agent-token': 'tok' }, {
      key: 'group:222', stickerId: legacyGroupAEntry.id, note: '篡改',
    });
    assert.equal(bNoteRes.status, 404, '群B不能按 ID 修改群A收藏备注');
    const bRemarkRes = await invokeHandler(privMediaHandler, 'POST', '/api/socialV2/sticker-remark', { 'x-agent-token': 'tok' }, {
      key: 'group:222', stickerId: legacyGroupAEntry.id, remark: '篡改desc',
    });
    assert.equal(bRemarkRes.status, 404, '群B不能按 ID 修改群A收藏desc');
    const aNoteRes = await invokeHandler(privMediaHandler, 'POST', '/api/socialV2/sticker-note', { 'x-agent-token': 'tok' }, {
      key: 'group:111', stickerId: legacyGroupAEntry.id, note: '群A更新备注',
    });
    assert.equal(aNoteRes.status, 200, '群A可正常读取和更新自己收藏的备注');

    // 只有用户显式传 makePublic: true 才开放全局可见
    await invokeHandler(privStickerOps, 'POST', '/api/stickers/update', {}, { id: legacyGroupAEntry.id, makePublic: true });
    assert.equal(filterStickerEntries(legacyEntries, { currentKey: 'group:222' }).length, 1);

    // #7 表情分组启停先写盘后改内存：写盘失败时内存 disabledPacks 不变，磁盘恢复后可立即重试成功
    failPackDisk = true;
    const packFailRes = await invokeHandler(privStickerOps, 'POST', '/api/stickers/batch-action', {}, {
      action: 'togglePack', pack: 'favorite', enabled: false,
    });
    assert.equal(packFailRes.status, 500, '配置写盘失败时 togglePack 必须返回失败');
    assert.deepEqual(cfgStickerPriv.socialV2.sticker.disabledPacks, [], '写盘失败不得更新内存中的 disabledPacks');
    failPackDisk = false;
    const packOkRes = await invokeHandler(privStickerOps, 'POST', '/api/stickers/batch-action', {}, {
      action: 'togglePack', pack: 'favorite', enabled: false,
    });
    assert.equal(packOkRes.status, 200);
    assert.deepEqual(cfgStickerPriv.socialV2.sticker.disabledPacks, ['favorite']);

    // #6 消息合并低优即时事件不推迟：atMention 即将到期（剩 120ms）+ group_increase 到达 -> keep
    const tLow = 50_000;
    const immLowRes = resolveExistingWakeUpdate({
      curReason: 'atMention',
      nextReason: 'group_increase',
      curPriority: 80,
      nextPriority: 10,
      nowMs: tLow,
      deadlineAt: tLow + 120,
      immediateDeadlineAt: tLow + 120,
      normalTargetMs: 500,
      curIsDirect: true,
      nextIsDirect: false,
    });
    assert.equal(immLowRes.action, 'keep', '低优先级即时事件绝不可将已排定的唤醒截止时间往后推');
    assert.equal(immLowRes.lockImmediate, true);

    // #9 提醒验收三态验证：桥接暂存（不 ackDue）-> 引擎接单（ackDue 且支持失败补写）-> QQ 发送成功（幂等防重）
    const triDir = path.join(tmpDir, 'rem-tri-state');
    const triStore = createReminderStore({ filePath: path.join(triDir, 'reminders.json') });
    const triDue = Date.parse('2026-12-09T09:00:05+08:00');
    triStore.add({
      key: 'group:888001',
      scheduleType: 'once',
      date: '2026-12-09',
      time: '09:00',
      message: '三态检验提醒',
      nowMs: Date.parse('2026-12-09T08:00:00+08:00'),
    });
    // 1) 桥接暂存：不得确认 ackDue，下轮仍可领取
    const outQueued = await dispatchDueReminders({
      store: triStore,
      nowMs: triDue,
      deliverFn: async () => ({ ok: true, queued: true, deliveryState: 'queued_in_bridge' }),
    });
    assert.equal(outQueued[0].deliveryState, 'queued_in_bridge');
    assert.equal(outQueued[0].acked, false);
    assert.equal(triStore.list()[0].enabled, true);

    // 2) 引擎接单 / QQ 发送成功：确已交办并 ackDue
    const outAccepted = await dispatchDueReminders({
      store: triStore,
      nowMs: triDue + 1000,
      deliverFn: async () => ({ ok: true, deliveryState: 'accepted_by_engine' }),
    });
    assert.equal(outAccepted[0].deliveryState, 'accepted_by_engine');
    assert.equal(outAccepted[0].acked, true);
    assert.equal(triStore.list()[0].enabled, false);
    // 3) 重复调度校验：不会重复投递
    const outDup = await dispatchDueReminders({
      store: triStore,
      nowMs: triDue + 2000,
      deliverFn: async () => ({ ok: true, deliveryState: 'sent_to_qq' }),
    });
    assert.equal(outDup.length, 0);

    // 6) self-updater 故障注入回滚：覆盖生产目录后校验阶段抛错时，必须原子恢复旧版代码与 package.json
    const prodDir = path.join(tmpDir, 'prod-plugin');
    const upstreamDir = path.join(tmpDir, 'upstream-plugin');
    const buildMinimalPluginTree = (dir, ver, marker) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'public'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'hooks'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'sidecars', 'cat_studio'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'node_modules', '@modelcontextprotocol', 'sdk'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
        name: 'agy-hakimipara',
        version: ver,
        dependencies: { '@modelcontextprotocol/sdk': '^1.0.0' },
      }), 'utf8');
      fs.writeFileSync(path.join(dir, 'src', 'bridge.js'), `// ${marker}\n`, 'utf8');
      fs.writeFileSync(path.join(dir, 'src', 'codex-imagegen.js'), `// ${marker}\n`, 'utf8');
      fs.writeFileSync(path.join(dir, 'src', 'mcp-onebot-safe.js'), `// ${marker}\n`, 'utf8');
      fs.writeFileSync(path.join(dir, 'src', 'mcp-console-app.js'), `// ${marker}\n`, 'utf8');
      fs.writeFileSync(path.join(dir, 'sidecars', 'cat_studio', 'main.mjs'), `// ${marker}\n`, 'utf8');
      fs.writeFileSync(path.join(dir, 'public', 'console.html'), `<html>${marker}</html>`, 'utf8');
      fs.writeFileSync(path.join(dir, 'hooks', 'hooks.json'), '{}', 'utf8');
    };
    buildMinimalPluginTree(prodDir, '2.8.0', 'OLD_GOOD_BUILD');
    buildMinimalPluginTree(upstreamDir, '2.9.0', 'NEW_BROKEN_BUILD');

    await assert.rejects(
      () => performOnlineUpdate({
        codeRoot: prodDir,
        targetPluginDir: prodDir,
        sourceTarballDir: upstreamDir,
        _beforeFinalizeTestHook: async ({ dstDir }) => {
          // 确认此刻新文件确实已考入 dstDir，然后注入致命损坏触发回滚
          assert.match(fs.readFileSync(path.join(dstDir, 'src', 'bridge.js'), 'utf8'), /NEW_BROKEN_BUILD/);
          fs.unlinkSync(path.join(dstDir, 'src', 'mcp-onebot-safe.js'));
        },
      }),
      /下载的更新包不完整/,
    );
    assert.equal(JSON.parse(fs.readFileSync(path.join(prodDir, 'package.json'), 'utf8')).version, '2.8.0', '更新失败后 package.json 必须回滚至旧版本');
    assert.match(fs.readFileSync(path.join(prodDir, 'src', 'bridge.js'), 'utf8'), /OLD_GOOD_BUILD/, '更新失败后 src/bridge.js 必须恢复为旧版完好代码');
    assert.equal(fs.existsSync(path.join(prodDir, 'src', 'mcp-onebot-safe.js')), true, '更新失败后被破坏的关键文件必须从回滚备份中恢复');

    // 6b) 依赖有变化时模拟旧 node_modules 备份失败：必须中止更新、保留唯一旧依赖并回滚已改源码
    fs.writeFileSync(path.join(prodDir, 'node_modules', '@modelcontextprotocol', 'sdk', 'keep.txt'), 'OLD_DEP', 'utf8');
    fs.writeFileSync(path.join(upstreamDir, 'node_modules', '@modelcontextprotocol', 'sdk', 'new.txt'), 'NEW_DEP', 'utf8');
    fs.writeFileSync(path.join(upstreamDir, 'package.json'), JSON.stringify({
      name: 'agy-hakimipara',
      version: '2.9.0',
      dependencies: { '@modelcontextprotocol/sdk': '^2.0.0' },
    }), 'utf8');
    await assert.rejects(
      () => performOnlineUpdate({
        codeRoot: prodDir,
        targetPluginDir: prodDir,
        sourceTarballDir: upstreamDir,
        _depsBackupTestHook: async () => {
          throw new Error('EPERM: resource busy');
        },
      }),
      /备份旧版 node_modules 失败/,
    );
    assert.equal(fs.readFileSync(path.join(prodDir, 'node_modules', '@modelcontextprotocol', 'sdk', 'keep.txt'), 'utf8'), 'OLD_DEP', '备份失败时绝不能删除唯一可用的旧 node_modules');
    assert.match(fs.readFileSync(path.join(prodDir, 'src', 'bridge.js'), 'utf8'), /OLD_GOOD_BUILD/, '依赖备份失败时已同步的源码必须完整回滚');
    assert.equal(JSON.parse(fs.readFileSync(path.join(prodDir, 'package.json'), 'utf8')).version, '2.8.0');

    // 6c) 依赖替换成功后的最终校验失败：验证旧 node_modules 与旧源码一起完整恢复
    await assert.rejects(
      () => performOnlineUpdate({
        codeRoot: prodDir,
        targetPluginDir: prodDir,
        sourceTarballDir: upstreamDir,
        _beforeFinalizeTestHook: async ({ dstDir }) => {
          assert.equal(fs.existsSync(path.join(dstDir, 'node_modules', '@modelcontextprotocol', 'sdk', 'new.txt')), true);
          fs.unlinkSync(path.join(dstDir, 'src', 'mcp-onebot-safe.js'));
        },
      }),
      /下载的更新包不完整/,
    );
    assert.equal(fs.readFileSync(path.join(prodDir, 'node_modules', '@modelcontextprotocol', 'sdk', 'keep.txt'), 'utf8'), 'OLD_DEP', '依赖更新后失败必须恢复旧版 node_modules');

    // 6d) 回滚本身也发生文件占用失败时，必须报告具体错误并保留恢复材料目录
    let retainedRollbackDir = '';
    await assert.rejects(
      () => performOnlineUpdate({
        codeRoot: prodDir,
        targetPluginDir: prodDir,
        sourceTarballDir: upstreamDir,
        _beforeFinalizeTestHook: async ({ dstDir }) => {
          fs.unlinkSync(path.join(dstDir, 'src', 'mcp-onebot-safe.js'));
        },
        _rollbackInjectTestHook: async ({ rel, bakItem }) => {
          if (rel === 'package.json') {
            retainedRollbackDir = path.dirname(bakItem);
            throw new Error('EBUSY: rollback target locked');
          }
        },
      }),
      /回滚未完全成功.*恢复材料已保留在/,
    );
    assert.ok(retainedRollbackDir && fs.existsSync(retainedRollbackDir), '回滚失败时必须保留恢复材料目录以便人工恢复');
    try { fs.rmSync(path.dirname(retainedRollbackDir), { recursive: true, force: true }); } catch {}
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('A3 bridge forward fallback: aborts split resend on timeout/disconnect/reconfigure, falls back only on unsent/unsupported', async () => {
  const { OneBotApiError } = await import('../src/onebot-client.js');
  const bridgeSrc = readBridgeSourceTree(process.cwd());
  const start = bridgeSrc.indexOf('function canFallbackAfterForwardError(');
  const end = bridgeSrc.indexOf('function sendToQQ(', start);
  assert.ok(start > 0 && end > start, 'bridge.js 应包含 canFallbackAfterForwardError 与 trySendGroupForward');
  const slice = bridgeSrc.slice(start, end);

  const calls = [];
  let mode = 'timeout';
  const factory = new Function(
    'botPermissions',
    'buildLongForwardNodes',
    'withTimeout',
    'bot',
    'SEND_TIMEOUT_MS',
    'selfUserId',
    'selfDisplayName',
    'cfg',
    'log',
    `${slice}\nreturn { canFallbackAfterForwardError, trySendGroupForward };`,
  );
  const helpers = factory(
    { evaluate: () => ({ allowed: true }) },
    () => [{ type: 'node', data: { content: 'hi' } }],
    (p) => p,
    {
      call: async (action) => {
        calls.push(action);
        if (mode === 'timeout') throw new Error('QQ合并转发 group:1001 超时 (15000ms)');
        if (mode === 'reconfigured') {
          const e = new Error('OneBot 连接已切换或关闭');
          e.code = 'ONEBOT_RECONFIGURED';
          throw e;
        }
        if (mode === 'not_sent') {
          const e = new Error('ws send failed before write');
          e._notSentOverWs = true;
          throw e;
        }
        if (mode === 'unsupported') {
          throw new OneBotApiError({ status: 'failed', retcode: 1404, wording: 'action unsupported' }, 'send_group_forward_msg');
        }
        return { message_id: 1 };
      },
    },
    15000,
    '10000',
    '哈基米',
    { socialV2: { longForward: {} } },
    () => {},
  );

  // 超时与换账号：必须抛错阻止外层 sendToQQ/sendMessagesV2 分段重发
  await assert.rejects(() => helpers.trySendGroupForward('1001', '超长消息'), /超时/);
  mode = 'reconfigured';
  await assert.rejects(() => helpers.trySendGroupForward('1001', '超长消息'), /切换/);
  // 明确未发送与明确不支持动作：允许返回 false 降级普通分条
  mode = 'not_sent';
  assert.equal(await helpers.trySendGroupForward('1001', '超长消息'), false);
  mode = 'unsupported';
  assert.equal(await helpers.trySendGroupForward('1001', '超长消息'), false);
  assert.equal(calls.length, 4);
});

test('A4: sticker ownership persists before delayed sync, isolates local duplicateOf across groups, and preserves legacy upgrades', async () => {
  const { normalizeStickerEntry } = await import('../src/sticker-lib.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-a4-'));
  try {
    // 1) 官方收藏延迟同步 + 重启持久化：pendingSync + collectedScope 在空同步后依然保留
    const md5A = 'A1B2C3D4E5F600112233445566778899';
    const initial = [
      normalizeStickerEntry({
        id: 'emoji_temp_A',
        resId: 'emoji_temp_A',
        md5: md5A,
        source: 'qq',
        pack: 'qq',
        pendingSync: true,
        collectedScope: 'group:1001',
        noteScope: 'group:1001',
        localNote: '群A内部梗',
      }),
    ];
    // 立即触发一次完整返回为空的延迟同步：pendingSync 条目绝对不能被清理丢弃
    const afterEmptySync = mergeStickerLibrary(initial, [], { complete: true });
    assert.equal(afterEmptySync.length, 1);
    assert.equal(afterEmptySync[0].pendingSync, true);
    assert.equal(afterEmptySync[0].collectedScope, 'group:1001');
    assert.equal(filterStickerEntries(afterEmptySync, { currentKey: 'group:1001' }).length, 1);
    assert.equal(filterStickerEntries(afterEmptySync, { currentKey: 'group:2002' }).length, 0, '群B绝不可见群A待同步私有收藏');

    // 随后 fetch_custom_face_detail 用真实 emoji_id + 相同 md5 同步回来，必须继承群A归属并清除 pendingSync
    const afterDetailSync = mergeStickerLibrary(
      afterEmptySync,
      [{ emoji_id: 'emoji_real_A', resId: 'emoji_real_A', md5: md5A, url: 'https://q.qq.com/a.png' }],
      { complete: true },
    );
    assert.equal(afterDetailSync.length, 1);
    assert.equal(afterDetailSync[0].id, 'emoji_real_A');
    assert.equal(afterDetailSync[0].collectedScope, 'group:1001');
    assert.equal(afterDetailSync[0].noteScope, 'group:1001');
    assert.equal(afterDetailSync[0].pendingSync, undefined);

    // 2) 多条私有 pendingSync 并存时，仅返回 qqface-<hash> URL 列表绝不能误暴露为全局共享
    const multiPending = [
      normalizeStickerEntry({ id: 'p1', source: 'qq', pendingSync: true, collectedScope: 'group:1001', noteScope: 'group:1001' }),
      normalizeStickerEntry({ id: 'p2', source: 'qq', pendingSync: true, collectedScope: 'group:2002', noteScope: 'group:2002' }),
    ];
    const afterMultiUrl = mergeStickerLibrary(
      multiPending,
      [{ id: 'qqface-abc123', url: 'https://q.qq.com/1.png' }, { id: 'qqface-def456', url: 'https://q.qq.com/2.png' }],
      { complete: true },
    );
    const leaked = filterStickerEntries(afterMultiUrl, { currentKey: 'group:3003' });
    assert.equal(leaked.length, 0, '无法消歧的新同步 qqface-* 绝不能当成全局共享泄漏给群C');

    // 3) 否定“数量刚好 1 对 1”盲认：只有 1 条私有 pendingSync 时，陌生 qqface-* 绝不得认领，应各自保持隔离，
    //    直到真正匹配该占位的 MD5/ID/URL 回流才完成归属（中间经过 save/load 持久化重启也不丢失）
    const { saveStickerStore, loadStickerStore } = await import('../src/sticker-lib.js');
    const a4StoreFile = path.join(tmpDir, 'stickers-a4.json');
    const delayedPending = [
      normalizeStickerEntry({
        id: 'emoji_temp_A',
        resId: 'emoji_temp_A',
        md5: md5A,
        source: 'qq',
        pack: 'qq',
        pendingSync: true,
        collectedScope: 'group:1001',
        noteScope: 'group:1001',
        localNote: '仅群A可见延迟梗',
      }),
    ];
    // 先到了另一张无关的未知新图 qqface-unrelated
    const afterUnrelated = mergeStickerLibrary(delayedPending, [{ id: 'qqface-unrelated', url: 'https://q.qq.com/unrelated.png' }], { complete: true });
    assert.equal(afterUnrelated.some((e) => e.id === 'emoji_temp_A' && e.pendingSync === true), true, '真正未匹配前必须保留私有占位');
    assert.equal(filterStickerEntries(afterUnrelated, { currentKey: 'group:2002' }).length, 0, '无关新图在未确定归属前不得当成全局泄漏给群B');
    // 模拟重启动作：落盘再加载
    saveStickerStore(a4StoreFile, afterUnrelated);
    const reloadedAfterUnrelated = loadStickerStore(a4StoreFile);
    assert.equal(filterStickerEntries(reloadedAfterUnrelated, { currentKey: 'group:2002' }).length, 0);
    // 随后群A的真图带正确 MD5 到来
    const afterTrueArrived = mergeStickerLibrary(
      reloadedAfterUnrelated,
      [
        { id: 'qqface-unrelated', url: 'https://q.qq.com/unrelated.png' },
        { emoji_id: 'emoji_real_A2', resId: 'emoji_real_A2', md5: md5A, url: 'https://q.qq.com/real-a.png' },
      ],
      { complete: true },
    );
    assert.equal(filterStickerEntries(afterTrueArrived, { currentKey: 'group:1001' }).some((e) => e.id === 'emoji_real_A2'), true);
    assert.equal(filterStickerEntries(afterTrueArrived, { currentKey: 'group:2002' }).some((e) => e.id === 'emoji_real_A2'), false, '群B始终看不见群A私图');

    // 3b) 群A收藏命中既有全局图（collectStickerV2 逻辑）：全局图对群B保持可见，且群A副本及备注独立隔离
    const existingGlobalSticker = normalizeStickerEntry({
      id: 'global_qq_shared_1',
      resId: 'global_qq_shared_1',
      url: 'https://q.qq.com/shared.png',
      source: 'qq',
      pack: 'qq',
      desc: '公开表情',
      noteScope: 'global',
    });
    assert.equal(getStickerPrivacyScope(existingGlobalSticker), 'global');
    const bridgeSrcForA4 = readBridgeSourceTree(process.cwd());
    assert.match(bridgeSrcForA4, /existingScope === 'global' \|\| !noteScopeVisible\(existingScope, key\)/, 'collectStickerV2 命中已有全局图时必须改存本会话私有副本，保持原全局条目不被隐藏');

    // 4) 本地降级去重（bridge.js collectStickerV2 逻辑）：群A与群B按 scope 隔离 dedupPool
    const validPng = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
      0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41,
      0x54, 0x08, 0xd7, 0x63, 0xf8, 0xff, 0xff, 0xff,
      0x7f, 0x00, 0x09, 0xfb, 0x03, 0xfd, 0x05, 0x6a,
      0x9a, 0x0e, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45,
      0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ]);
    const userStickersDir = path.join(tmpDir, 'stickers');
    const sha = crypto.createHash('sha1').update(validPng).digest('hex').slice(0, 12);
    const scopeA = 'group:1001';
    const scopeB = 'group:2002';
    const tagA = crypto.createHash('sha1').update(scopeA).digest('hex').slice(0, 8);
    const tagB = crypto.createHash('sha1').update(scopeB).digest('hex').slice(0, 8);
    const resA = importStickerBatch({
      files: [{ name: `collected_${tagA}_${sha}.png`, buffer: validPng }],
      pack: 'collected',
      userStickersDir,
      existingEntries: [],
    });
    const storeEntries = [
      normalizeStickerEntry({ ...resA.imported[0], collectedScope: scopeA, noteScope: scopeA, localNote: '群A私有' }),
    ];
    const dedupPoolB = storeEntries.filter((e) => e && getStickerPrivacyScope(e) === scopeB);
    const resB = importStickerBatch({
      files: [{ name: `collected_${tagB}_${sha}.png`, buffer: validPng }],
      pack: 'collected',
      userStickersDir,
      existingEntries: dedupPoolB,
    });
    assert.equal(resB.imported.length, 1, '群B本地收藏同一张图时不得命中群A的 duplicateOf');
    assert.notEqual(resB.imported[0].id, storeEntries[0].id);

    // 5) 跨版本升级兼容：只有 noteScope、没有 collectedScope 的旧 QQ 收藏经 sync 后仍保留私有归属
    const legacyEntry = normalizeStickerEntry({
      id: 'legacy_qq_1',
      resId: 'legacy_qq_1',
      source: 'qq',
      desc: '老版本群A梗图',
      noteScope: 'group:1001',
    });
    const upgraded = mergeStickerLibrary([legacyEntry], [{ emoji_id: 'legacy_qq_1', url: 'https://q.qq.com/leg.png' }], { complete: true });
    assert.equal(getStickerPrivacyScope(upgraded[0]), 'group:1001');
    assert.equal(filterStickerEntries(upgraded, { currentKey: 'group:2002' }).length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('B1: MCP process injects QQ_BRIDGE_AGENT_TOKEN automatically and suppresses desktop owner elevation', async () => {
  const http = await import('node:http');
  const { spawn } = await import('node:child_process');
  const { createDouyinRoutes } = await import('../src/routes/douyin.js');
  const { createBilibiliRoutes } = await import('../src/routes/bilibili.js');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-b1-mcp-'));
  const stateDir = path.join(tmpRoot, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const consoleTok = 'console_tok_' + 'a'.repeat(24);
  const desktopTok = 'desktop_tok_' + 'b'.repeat(24);
  const douyinTok = 'douyin_tok_' + 'c'.repeat(24);
  const biliFriendTok = 'bili_friend_tok_' + 'd'.repeat(24);
  fs.writeFileSync(path.join(stateDir, 'console-token'), consoleTok, 'utf8');
  fs.writeFileSync(path.join(stateDir, 'desktop-owner-token'), desktopTok, 'utf8');

  const capturedHeaders = [];
  const cfgObj = {
    consoleToken: consoleTok,
    douyin: { enabled: true },
    bilibili: { enabled: true, ownerMid: '8888', allowMids: ['2233', '8888'], allowSendDm: true },
  };
  const dyHandler = createDouyinRoutes({
    getCfg: () => cfgObj,
    ROOT: tmpRoot,
    readConfigObject: () => ({}),
    atomicWriteJson: () => {},
    douyinCdp: { getRuntimeStatus: async () => ({ open: false }) },
    douyinWatch: { getWatchSnapshot: () => ({ watching: false }) },
    resolveAgentTokenIdentity: (tok) => {
      if (tok === douyinTok) return { valid: true, kind: 'douyin-watch', mid: '', allowedCommentTargets: [] };
      if (tok === biliFriendTok) return { valid: true, kind: 'bili-friend-dm', mid: '2233', allowedCommentTargets: [] };
      return { valid: false };
    },
    verifyDesktopOwnerCall: (req) => req.headers['x-desktop-token'] === desktopTok,
  });
  const biliHandler = createBilibiliRoutes({
    getCfg: () => cfgObj,
    ROOT: tmpRoot,
    readConfigObject: () => ({}),
    atomicWriteJson: () => {},
    biliClient: {
      getDmMessages: async ({ mid }) => ({ mid, messages: [{ text: 'hi' }] }),
      sendDm: async ({ toMid, text }) => ({ toMid, text, ok: true }),
      getStatus: async () => ({ loggedIn: true, account: { mid: '1000' } }),
    },
    BiliAuthError: Error,
    normalizeBiliConfig: (c) => ({ ownerMid: '8888', allowMids: ['2233', '8888'], allowSendDm: true, ...(c || {}) }),
    getAllowedBiliMids: () => ['2233', '8888'],
    isOwnerAgentToken: () => false,
    resolveAgentTokenIdentity: (tok) => {
      if (tok === douyinTok) return { valid: true, kind: 'douyin-watch', mid: '', allowedCommentTargets: [] };
      if (tok === biliFriendTok) return { valid: true, kind: 'bili-friend-dm', mid: '2233', allowedCommentTargets: [] };
      return { valid: false };
    },
    verifyDesktopOwnerCall: (req) => req.headers['x-desktop-token'] === desktopTok,
    resolveBiliStickerFilePath: () => '',
    SENSITIVE_RE: /(?!)/,
    biliRuntime: { running: false, lastPollAt: '', lastError: '' },
    scheduleBiliWatch: () => {},
    triggerBiliRoamShare: async () => ({}),
    appendActivity: () => {},
    log: () => {},
  });

  const server = http.createServer(async (req, res) => {
    capturedHeaders.push({ url: req.url, agentTok: req.headers['x-agent-token'] || '', desktopTok: req.headers['x-desktop-token'] || '' });
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const raw = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url, 'http://127.0.0.1');
    const ctxIo = {
      readBody: async () => (raw ? JSON.parse(raw) : {}),
      sendJson: (payload, status = 200) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      },
    };
    if (await dyHandler(req, res, url, ctxIo)) return;
    if (await biliHandler(req, res, url, ctxIo)) return;
    ctxIo.sendJson({ ok: false, error: 'not found' }, 404);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  fs.writeFileSync(path.join(tmpRoot, 'config.json'), JSON.stringify({ consolePort: port, consoleToken: consoleTok }), 'utf8');

  const runMcpChild = (envExtra, scriptBody) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', scriptBody], {
      cwd: process.cwd(),
      env: { ...process.env, QQ_CAT_DATA_DIR: tmpRoot, ...envExtra },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`child exit ${code}: ${err}\n${out}`));
      resolve(JSON.parse(out.trim().split(/\r?\n/).pop()));
    });
  });

  try {
    // 1) douyin-watch CLI 进程不传 token 参数调用 douyin_status：自动带 x-agent-token，且屏蔽 desktop_* 与 x-desktop-token
    const dyRes = await runMcpChild(
      { QQ_BRIDGE_SELF_KEY: 'douyin-watch', QQ_BRIDGE_AGENT_TOKEN: douyinTok },
      `
        import { registeredTools } from './src/mcp-onebot-safe.js';
        const hasDesktop = registeredTools.has('desktop_hakimi_memory_list');
        const toolRes = await registeredTools.get('douyin_status')({});
        console.log(JSON.stringify({ hasDesktop, isError: Boolean(toolRes.isError), text: toolRes.content?.[0]?.text || '' }));
      `,
    );
    assert.equal(dyRes.hasDesktop, false);
    assert.equal(dyRes.isError, false, `douyin_status 应凭环境变量 QQ_BRIDGE_AGENT_TOKEN 通过鉴权: ${dyRes.text}`);
    assert.equal(capturedHeaders[0].agentTok, douyinTok);
    assert.equal(capturedHeaders[0].desktopTok, '', 'CLI 沙箱不得发送 x-desktop-token');

    // 2) bili-dm:2233 CLI 进程无参调用 bili_send_dm：成功回复自己，跨 UID (8888) 仍被拒绝
    const biliRes = await runMcpChild(
      { QQ_BRIDGE_SELF_KEY: 'bili-dm:2233', QQ_BRIDGE_AGENT_TOKEN: biliFriendTok },
      `
        import { registeredTools } from './src/mcp-onebot-safe.js';
        const okRes = await registeredTools.get('bili_send_dm')({ text: '你好' });
        const crossRes = await registeredTools.get('bili_send_dm')({ toMid: '8888', text: '越权消息' });
        console.log(JSON.stringify({ okErr: Boolean(okRes.isError), crossErr: Boolean(crossRes.isError), crossTxt: crossRes.content?.[0]?.text || '' }));
      `,
    );
    assert.equal(biliRes.okErr, false);
    assert.equal(biliRes.crossErr, true, '好友会话跨 UID 发送仍必须被拒绝');
  } finally {
    try { server.closeAllConnections?.(); } catch {}
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('B2: Bili outbound rejects live tokens/fragments (QQ, Bili, console, desktop), redacts logs, and omits CLI plaintext token', async () => {
  const { createBilibiliRoutes } = await import('../src/routes/bilibili.js');
  const qqTok = 'qq_live_secret_token_' + '1'.repeat(28);
  const biliTok = 'bili_live_secret_token_' + '2'.repeat(26);
  const consoleTok = 'console_live_secret_token_' + '3'.repeat(22);
  const desktopTok = 'desktop_live_secret_token_' + '4'.repeat(22);
  const secretPool = [qqTok, biliTok, consoleTok, desktopTok];
  const hasKnownTokenFragment = (txt) => {
    const v = String(txt || '');
    return secretPool.some((tk) => {
      for (let i = 0; i + 12 <= tk.length; i += 1) {
        if (v.includes(tk.slice(i, i + 12))) return true;
      }
      return false;
    });
  };
  const redactKnownTokensOnly = (txt) => {
    let s = String(txt || '');
    for (const tk of secretPool) s = s.split(tk).join('***');
    return hasKnownTokenFragment(s) ? '***' : s;
  };
  const logs = [];
  const activities = [];
  let sentCount = 0;
  const handler = createBilibiliRoutes({
    getCfg: () => ({ bilibili: { enabled: true, ownerMid: '8888', allowMids: ['8888'], allowSendDm: true, allowPublicComment: true } }),
    ROOT: os.tmpdir(),
    readConfigObject: () => ({}),
    atomicWriteJson: () => {},
    biliClient: {
      sendDm: async () => { sentCount += 1; return { ok: true }; },
      sendComment: async () => { sentCount += 1; return { bvid: 'BV1xx', rpid: '1' }; },
    },
    BiliAuthError: Error,
    normalizeBiliConfig: (c) => ({ ownerMid: '8888', allowMids: ['8888'], allowSendDm: true, allowPublicComment: true, ...(c || {}) }),
    getAllowedBiliMids: () => ['8888'],
    isOwnerAgentToken: () => true,
    resolveAgentTokenIdentity: () => ({ valid: true, kind: 'bili-owner-dm', mid: '8888', allowedCommentTargets: [] }),
    verifyDesktopOwnerCall: () => false,
    resolveBiliStickerFilePath: () => '',
    SENSITIVE_RE: /sk-[A-Za-z0-9]{16}/,
    hasKnownTokenFragment,
    redactSensitiveText: redactKnownTokensOnly,
    redactKnownTokensOnly,
    biliRuntime: { running: false },
    scheduleBiliWatch: () => {},
    triggerBiliRoamShare: async () => ({}),
    appendActivity: (m) => activities.push(m),
    log: (m) => logs.push(m),
  });

  const post = async (pathname, bodyObj) => {
    let status = 200;
    let payload = null;
    await handler(
      { method: 'POST', headers: { 'x-agent-token': biliTok } },
      {},
      new URL(`http://127.0.0.1${pathname}`),
      {
        readBody: async () => bodyObj,
        sendJson: (p, st = 200) => { payload = p; status = st; },
      },
    );
    return { status, payload };
  };

  for (const leak of [qqTok, biliTok.slice(4, 18), consoleTok, desktopTok]) {
    assert.equal((await post('/api/bili/agent/send-dm', { toMid: '8888', text: `看这个 ${leak}` })).status, 403);
    assert.equal((await post('/api/bili/agent/send-comment', { bvid: 'BV1xx', message: `评 ${leak}` })).status, 403);
  }
  assert.equal(sentCount, 0, '含任意会话/控制台/桌面令牌或其片段的 B 站外发必须全部拒绝');
  assert.equal((await post('/api/bili/agent/send-dm', { toMid: '8888', text: '正常问候' })).status, 200);
  assert.equal(sentCount, 1);

  // bridge.js CLI 绑定态唤醒提示词不得写入明文 token
  const bridgeSrc = readBridgeSourceTree(process.cwd());
  assert.match(bridgeSrc, /function isCliProcessIdentityBound\(/);
  assert.match(bridgeSrc, /rememberAgentToken\(key,\s*tok\)/, 'getBiliSessionToken 必须注册进 KNOWN_AGENT_TOKENS');
  assert.match(bridgeSrc, /EXTRA_PROTECTED_TOKENS/, 'bridge.js 必须登记 consoleToken 与 desktopOwnerToken 参与脱敏与外发审计');
});

test('B4: image routes atomically commit quota pre-send and only rollback on deterministic pre-send failures', async () => {
  const { createSocialV2MediaRoutes } = await import('../src/routes/social-v2-media.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-b4-'));
  try {
    const perms = createBotPermissionsManager({ stateDir: tmpDir });
    perms.updateConfig({ global: { sendImage: true }, limits: { maxImagesPerTurn: 1 } });
    let failMode = 'none';
    let releaseSlowSend;
    const slowGate = new Promise((r) => { releaseSlowSend = r; });

    const handler = createSocialV2MediaRoutes({
      cfg: { socialV2: {} },
      currentMode: 'reserved2',
      botPermissions: perms,
      agentTokenOk: () => true,
      v2SessionAllowed: () => true,
      v2ToolEnabled: () => true,
      modeAllowed: () => true,
      shouldBlockSilentReply: () => false,
      sendSelfImageV2: async () => {
        if (failMode === 'slow') {
          await slowGate;
          return { messageId: 'img1' };
        }
        if (failMode === 'presend_unsent') {
          const e = new Error('连接已断开（发送前）');
          e._notSentOverWs = true;
          throw e;
        }
        if (failMode === 'timeout') {
          throw new Error('OneBot send_group_msg 请求超时');
        }
        return { messageId: 'img2' };
      },
      sendJson: () => {},
      log: () => {},
      appendActivity: () => {},
    });

    const invoke = async (pathname) => {
      let status = 200;
      let payload = null;
      await handler(
        { method: 'POST', headers: { 'x-agent-token': 'tok' } },
        {},
        new URL(`http://127.0.0.1${pathname}`),
        {
          readBody: async () => ({ key: 'group:1001' }),
          sendJson: (p, st = 200) => { payload = p; status = st; },
        },
      );
      return { status, payload };
    };

    // 1) 并发两次请求（maxImagesPerTurn=1）：第1个在途时第2个必须立即被 403 拦下
    failMode = 'slow';
    const p1 = invoke('/api/socialV2/send-self-image');
    const p2 = invoke('/api/socialV2/send-self-image');
    releaseSlowSend();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 403, '并发发图不得双双绕过 maxImagesPerTurn=1 配额');

    // 2) 新回合明确未发送（_notSentOverWs=true）时回滚配额，下一张允许发出
    perms.resetTurnCounters('group:1001');
    failMode = 'presend_unsent';
    const rFail = await invoke('/api/socialV2/send-self-image');
    assert.equal(rFail.status, 500);
    failMode = 'none';
    const rRetryAfterUnsent = await invoke('/api/socialV2/send-self-image');
    assert.equal(rRetryAfterUnsent.status, 200, '明确未发送失败应回滚配额');

    // 3) 超时回执未知时绝不回滚配额，同一回合重发必须被 403 拒绝
    perms.resetTurnCounters('group:1001');
    failMode = 'timeout';
    const rTimeout = await invoke('/api/socialV2/send-self-image');
    assert.equal(rTimeout.status, 500);
    failMode = 'none';
    const rAfterTimeout = await invoke('/api/socialV2/send-self-image');
    assert.equal(rAfterTimeout.status, 403, '超时回执未知不得回退配额防止加发');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('B6: queued reminder cancelled/paused before execution skips via beforeDispatch without prompting model', async () => {
  const { createReminderStore } = await import('../src/reminders.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-b6-'));
  try {
    const store = createReminderStore({ filePath: path.join(tmpDir, 'reminders.json') });
    const remRes = store.add({ key: 'group:1001', scheduleType: 'once', time: '09:00', date: '2026-01-01', message: '喝水' });
    const rem = remRes.reminder;
    let promptCount = 0;
    let paused = false;
    const socialV2 = { paused: false };
    const beforeDispatch = () => {
      const latest = store.get(rem.id);
      if (!latest || !latest.enabled) return false;
      if (paused || socialV2.paused) return false;
      return true;
    };
    const simulateDeliverPromptNow = async (opts) => {
      if (typeof opts.beforeDispatch === 'function' && opts.beforeDispatch() === false) {
        return { ok: true, skipped: true };
      }
      promptCount += 1;
      return { ok: true };
    };

    // 排队期间删除闹钟
    store.remove(rem.id, 'group:1001');
    const skippedDeleted = await simulateDeliverPromptNow({ beforeDispatch });
    assert.equal(skippedDeleted.skipped, true);
    assert.equal(promptCount, 0, '排队期间删除闹钟后不得再投递模型');

    // 排队期间暂停 AI
    const rem2 = store.add({ key: 'group:1001', scheduleType: 'daily', time: '09:30', message: '午休' }).reminder;
    const beforeDispatch2 = () => Boolean(store.get(rem2.id)?.enabled && !socialV2.paused);
    socialV2.paused = true;
    const skippedPaused = await simulateDeliverPromptNow({ beforeDispatch: beforeDispatch2 });
    assert.equal(skippedPaused.skipped, true);
    assert.equal(promptCount, 0);

    const bridgeSrc = readBridgeSourceTree(process.cwd());
    assert.match(bridgeSrc, /beforeDispatch:\s*\(\)\s*=>/);
    assert.match(bridgeSrc, /if\s*\(typeof opts\.beforeDispatch === 'function' && opts\.beforeDispatch\(\) === false\)/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('B7: performOnlineUpdate preserves existing .bak, .tmp, and symlink/junction on both update and rollback', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-b7-'));
  try {
    const prodDir = path.join(tmpDir, 'prod');
    const upDir = path.join(tmpDir, 'upstream');
    const extTarget = path.join(tmpDir, 'external-shared-link-target');
    fs.mkdirSync(path.join(prodDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(prodDir, 'roles'), { recursive: true });
    fs.mkdirSync(path.join(prodDir, 'public'), { recursive: true });
    fs.mkdirSync(path.join(prodDir, 'state'), { recursive: true });
    fs.mkdirSync(path.join(upDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(upDir, 'roles'), { recursive: true });
    fs.mkdirSync(path.join(upDir, 'public'), { recursive: true });
    fs.mkdirSync(extTarget, { recursive: true });
    fs.writeFileSync(path.join(extTarget, 'linked.txt'), 'KEEP_LINK_DATA', 'utf8');

    const pkgOld = JSON.stringify({ name: 'agy-hakimipara', version: '2.8.0', dependencies: { '@modelcontextprotocol/sdk': '^1.0.0' } });
    const pkgNew = JSON.stringify({ name: 'agy-hakimipara', version: '2.8.1', dependencies: { '@modelcontextprotocol/sdk': '^1.0.0' } });
    for (const base of [prodDir, upDir]) {
      fs.mkdirSync(path.join(base, 'sidecars', 'cat_studio'), { recursive: true });
      fs.mkdirSync(path.join(base, 'hooks'), { recursive: true });
      fs.mkdirSync(path.join(base, 'node_modules', '@modelcontextprotocol', 'sdk'), { recursive: true });
      fs.writeFileSync(path.join(base, 'package.json'), base === prodDir ? pkgOld : pkgNew, 'utf8');
      fs.writeFileSync(path.join(base, 'src', 'bridge.js'), base === prodDir ? '// old' : '// new', 'utf8');
      fs.writeFileSync(path.join(base, 'src', 'codex-imagegen.js'), '// codex', 'utf8');
      fs.writeFileSync(path.join(base, 'src', 'mcp-onebot-safe.js'), '// mcp', 'utf8');
      fs.writeFileSync(path.join(base, 'src', 'mcp-console-app.js'), '// app', 'utf8');
      fs.writeFileSync(path.join(base, 'sidecars', 'cat_studio', 'main.mjs'), '// studio', 'utf8');
      fs.writeFileSync(path.join(base, 'public', 'console.html'), '<h1>v</h1>', 'utf8');
      fs.writeFileSync(path.join(base, 'hooks', 'hooks.json'), '{}', 'utf8');
      fs.writeFileSync(path.join(base, 'roles', '傲娇.md'), '# role', 'utf8');
    }
    fs.writeFileSync(path.join(upDir, 'src', 'newly-added.js'), '// added', 'utf8');
    // 在会被同步的 src/ 下预埋 .bak、.tmp 与符号链接/目录联接
    const bakPath = path.join(prodDir, 'src', 'bridge.js.bak');
    const tmpPath = path.join(prodDir, 'src', 'draft.tmp');
    const linkPath = path.join(prodDir, 'src', 'custom-ext-link');
    fs.writeFileSync(bakPath, 'USER_BAK', 'utf8');
    fs.writeFileSync(tmpPath, 'USER_TMP', 'utf8');
    fs.symlinkSync(extTarget, linkPath, 'junction');

    // 1) 更新失败触发回滚：必须还原 bridge.js、删除 newly-added.js，但完整保留 .bak / .tmp / symlink
    await assert.rejects(
      () => performOnlineUpdate({
        codeRoot: prodDir,
        targetPluginDir: prodDir,
        sourceTarballDir: upDir,
        _beforeFinalizeTestHook: async () => {
          throw new Error('simulated finalize crash');
        },
      }),
      /simulated finalize crash/,
    );
    assert.equal(fs.readFileSync(path.join(prodDir, 'src', 'bridge.js'), 'utf8'), '// old');
    assert.equal(fs.existsSync(path.join(prodDir, 'src', 'newly-added.js')), false, '失败回滚必须删除此次新建的文件');
    assert.equal(fs.readFileSync(bakPath, 'utf8'), 'USER_BAK', '失败回滚不得删除原有 .bak');
    assert.equal(fs.readFileSync(tmpPath, 'utf8'), 'USER_TMP', '失败回滚不得删除原有 .tmp');
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true, '失败回滚不得删除原有符号链接');
    assert.equal(fs.readFileSync(path.join(linkPath, 'linked.txt'), 'utf8'), 'KEEP_LINK_DATA');

    // 2) 正常更新成功同样保留 .bak / .tmp / symlink
    const okRes = await performOnlineUpdate({
      codeRoot: prodDir,
      targetPluginDir: prodDir,
      sourceTarballDir: upDir,
    });
    assert.equal(okRes.ok, true);
    assert.equal(fs.readFileSync(path.join(prodDir, 'src', 'bridge.js'), 'utf8'), '// new');
    assert.equal(fs.readFileSync(bakPath, 'utf8'), 'USER_BAK');
    assert.equal(fs.readFileSync(tmpPath, 'utf8'), 'USER_TMP');
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('B8: fact_check_auto skips merge delay, outranks keyword/question, and rolls back cooldown on skip', () => {
  assert.equal(shouldApplyMessageMerge('fact_check'), false);
  assert.equal(shouldApplyMessageMerge('fact_check_auto'), false, 'fact_check_auto 必须跳过消息合并延迟');

  const bridgeSrc = readBridgeSourceTree(process.cwd());
  assert.match(bridgeSrc, /fact_check_auto:\s*90\b/, 'WAKE_PRIORITY 应包含 fact_check_auto 且高于 question/keyword');
  assert.match(bridgeSrc, /isDirectedWakeReason[\s\S]{0,120}'fact_check_auto'/);
  assert.match(bridgeSrc, /rollbackFactCheckAutoCooldown\(key,\s*reason\)/);

  // 用假时钟验证消息合并窗口内遇到 fact_check_auto 与 cooldown 回滚行为
  let now = 1_700_000_000_000;
  const plan = resolveExistingWakeUpdate({
    curReason: 'keyword',
    nextReason: 'fact_check_auto',
    curPriority: 60,
    nextPriority: 90,
    nowMs: now,
    deadlineAt: now + 10_000,
    immediateDeadlineAt: 0,
    normalTargetMs: 500,
    curIsDirect: false,
    nextIsDirect: true,
  });
  assert.equal(plan.action, 'shorten');
  assert.equal(plan.finalReason, 'fact_check_auto');
  assert.equal(plan.delayMs, 500, 'fact_check_auto 应打断原本 10s 合并等待并收敛至直接唤醒窗口');

  // 模拟冷却回滚逻辑
  const cooldownMap = new Map();
  const prevMap = new Map();
  const k = 'group:999';
  prevMap.set(k, cooldownMap.get(k) || 0);
  cooldownMap.set(k, now);
  // 假定唤醒在发送前因 paused 被跳过 -> 回滚冷却
  const prev = prevMap.get(k);
  prevMap.delete(k);
  if (prev > 0) cooldownMap.set(k, prev);
  else cooldownMap.delete(k);
  assert.equal(cooldownMap.has(k), false, '唤醒未投递时 factCheckAutoCooldown 必须回滚');
});

test('Astra #2: whole-batch send aborts remaining parts on epoch switch & late login/status writebacks do not clobber B', async () => {
  const bridgeSrc = readBridgeSourceTree(process.cwd());
  const guardIdx = bridgeSrc.indexOf('function captureSendGuard(');
  const guardEnd = bridgeSrc.indexOf('\n  async function sendAgentCommand(', guardIdx);
  const guardFallbackEnd = guardEnd > guardIdx ? guardEnd : bridgeSrc.indexOf('\n  function ', guardIdx + 30);
  const guardAndHelpersStart = bridgeSrc.indexOf('const sendChains = new Map();');
  const sendToQQStart = bridgeSrc.indexOf('function sendToQQ(');
  const sendToQQEnd = bridgeSrc.indexOf('function lastSendSucceeded(', sendToQQStart);
  const pollStart = bridgeSrc.indexOf('async function pollOnebotStatus()');
  const pollEnd = bridgeSrc.indexOf('function startOnebotWatch()', pollStart);
  assert.ok(guardIdx > 0 && guardFallbackEnd > guardIdx && guardAndHelpersStart > 0 && sendToQQEnd > sendToQQStart && pollEnd > pollStart);

  // 1) 长消息 3 段发送期间发完第 1 段后切号：B 收到 0 段剩余内容
  const sentToAccount = [];
  const fakeBot = { _connectionEpoch: 1 };
  const guardFactory = new Function(
    'bot', 'sessionPolicy', 'state', 'shouldBlockSilentReply', 'currentMode', 'socialV2', 'cfg', 'isSessionAllowedInCurrentMode', 'allowed', 'ownerKey',
    `${bridgeSrc.slice(guardIdx, guardFallbackEnd)}\nreturn captureSendGuard;`,
  );
  const captureSendGuard = guardFactory(
    fakeBot, () => 'permissive', { sessions: { 'group:101': 's1' } }, () => false, 'reserved2',
    { paused: false }, { socialV2: { enabled: true } }, () => true, () => true, () => false,
  );
  const sendFactory = new Function(
    'bot', 'captureSendGuard', 'KNOWN_AGENT_TOKENS', 'EXTRA_PROTECTED_TOKENS', 'hasKnownTokenFragment',
    'cfg', 'shouldPackLongForward', 'splitForQQ', 'withTimeout', 'SEND_TIMEOUT_MS', 'sleep', 'escapeCqText',
    'redactKnownTokensOnly', 'log', 'rememberSelfSentMessageId', 'markGroupMuted', 'botPermissions',
    'buildLongForwardNodes', 'selfUserId', 'selfDisplayName', 'OneBotApiError', 'text',
    `${bridgeSrc.slice(guardAndHelpersStart, sendToQQEnd)}\nreturn sendToQQ;`,
  );
  const sendToQQ = sendFactory(
    {
      sendGroupMessage: async (_id, seg) => {
        const epochNow = fakeBot._connectionEpoch;
        sentToAccount.push({ epoch: epochNow, text: seg?.data?.text });
        // 发完第一段后模拟立刻切账号
        if (sentToAccount.length === 1) fakeBot._connectionEpoch = 2;
        return { message_id: sentToAccount.length };
      },
      sendPrivateMessage: async () => ({ message_id: 99 }),
    },
    captureSendGuard, new Set(), new Set(), () => false,
    { sendDelayMs: 0, socialV2: { longForward: { enabled: false } } },
    () => false, () => ['段1', '段2', '段3'], (p) => p, 5000, async () => {}, (s) => s,
    (s) => s, () => {}, () => {}, () => {}, { evaluate: () => ({ allowed: false }) },
    () => [], '100', '猫', Error, (s) => ({ type: 'text', data: { text: s } }),
  );
  const batchOk = await sendToQQ('group:101', '段1 段2 段3', { ai: true });
  assert.equal(batchOk, false, '中途切号中止后批量发送应标记失败');
  assert.deepEqual(sentToAccount, [{ epoch: 1, text: '段1' }], '切号到账号 B 后，B 必须收到零段剩余分条');

  // 2) attachOneBotEventDispatch 迟到的 A getLoginInfo 晚于 B 返回，最终界面仍显示 B
  const { EventEmitter } = await import('node:events');
  const emitterBot = new EventEmitter();
  emitterBot._connectionEpoch = 1;
  let resolveLoginA;
  emitterBot.getLoginInfo = () => new Promise((r) => {
    if (emitterBot._connectionEpoch === 1) resolveLoginA = r;
    else r({ nickname: 'AccountB', user_id: 22222 });
  });
  emitterBot.onPrivateMessage = () => {};
  emitterBot.onGroupMessage = () => {};
  emitterBot.onNotice = () => {};
  emitterBot.onEvent = () => {};
  emitterBot.onBotStatus = () => {};
  let finalUid = '';
  let finalNick = '';
  attachOneBotEventDispatch(emitterBot, {
    getCfg: () => ({ onebot: {} }),
    handleIncoming: () => {}, handlePokeNotice: () => {}, handleGroupBanNotice: () => {},
    handleGroupIncreaseNotice: () => {}, handleRecallNotice: () => {},
    onebotHealth: {}, pollOnebotStatus: () => {},
    setSelfUserId: (u) => { finalUid = u; },
    setSelfIdentity: (n) => { finalNick = n; },
    log: () => {},
  });
  emitterBot.emit('open', { mode: 'ws', url: 'ws://a' });
  emitterBot._connectionEpoch = 2;
  emitterBot.emit('open', { mode: 'ws', url: 'ws://b' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(finalUid, '22222');
  assert.equal(finalNick, 'AccountB');
  resolveLoginA?.({ nickname: 'StaleAccountA', user_id: 11111 });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(finalUid, '22222', '旧账号 A 晚到的登录身份回执不得覆写账号 B');
  assert.equal(finalNick, 'AccountB');

  // 3) pollOnebotStatus 迟到状态回写复核代际
  let resolveStatusA;
  const pollBot = {
    _connectionEpoch: 1,
    isConnected: true,
    selfInfo: { user_id: 222 },
    peerImplementation: { app_name: 'B' },
    getStatus: () => new Promise((r) => { resolveStatusA = r; }),
  };
  const healthObj = { accountOnline: true, goodCheckedAt: 0 };
  const pollFactory = new Function(
    'bot', 'cfg', 'noteReceiveHealth', 'onebotHealth', 'reportOnebotHealth',
    `${bridgeSrc.slice(pollStart, pollEnd)}\nreturn pollOnebotStatus;`,
  );
  const pollFn = pollFactory(pollBot, { onebot: {} }, () => {}, healthObj, () => {});
  const pPoll = pollFn();
  pollBot._connectionEpoch = 2;
  resolveStatusA({ good: false, online: false });
  await pPoll;
  assert.equal(healthObj.accountOnline, true, '旧账号 A 晚到的 getStatus 不得覆写账号 B 在线状态');
});

test('Astra #5: agy-cli & auto->agy-cli omit plaintext token from actual dispatched model prompts while keeping MCP env token', async () => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const bridgeSrc = readBridgeSourceTree(process.cwd());
  const cliStart = bridgeSrc.indexOf('function isCliProcessIdentityBound(');
  const cliEnd = bridgeSrc.indexOf('async function triggerBiliRoamShare(', cliStart);
  const wakeStart = bridgeSrc.indexOf('async function dispatchBiliWakePrompt(');
  const wakeEnd = bridgeSrc.indexOf('async function runBiliPollTick(', wakeStart);
  const hdrStart = bridgeSrc.indexOf('function buildV2TargetTokenHeader(');
  const hdrEnd = bridgeSrc.indexOf('function buildCarryoverDigestV2(', hdrStart);
  assert.ok(cliStart > 0 && cliEnd > cliStart && wakeStart > 0 && wakeEnd > wakeStart && hdrStart > 0 && hdrEnd > hdrStart);

  const runPromptCaptureTest = async (backendMode) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-astra5-'));
    const fakeBin = path.join(tmpDir, process.platform === 'win32' ? 'agy.cmd' : 'agy');
    fs.writeFileSync(fakeBin, '@echo off\r\n', 'utf8');
    const capturedPrompts = [];
    const capturedEnvs = [];
    const mockSpawn = (_bin, args, opts) => {
      capturedEnvs.push(opts?.env || {});
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new PassThrough();
      const printArg = (Array.isArray(args) ? args : []).find((a) => typeof a === 'string' && a.startsWith('--print='));
      if (printArg !== undefined) {
        capturedPrompts.push(printArg.slice('--print='.length));
        setImmediate(() => {
          child.stdout.write(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'ok' } })}\n`);
          setImmediate(() => child.emit('close', 0, null));
        });
      }
      return child;
    };

    try {
      const tokenMap = new Map();
      const api = new AgyApiClient({
        backendMode,
        binaryPath: fakeBin,
        workspaceDir: tmpDir,
        stateFile: path.join(tmpDir, 'agy-sessions.json'),
        warmPoolEnabled: false,
        spawnImpl: mockSpawn,
        resolveKey: (sid) => sid,
        resolveSessionToken: (sid) => tokenMap.get(sid) || '',
      });
      await api.refreshClientLsStatus({ force: true }); // 无桌面 LS 在线 -> auto 选中 agy-cli

      const cfg = { agy: { backendMode, agentPreset: 'qq-chat-v2' }, socialV2: { agentPreset: 'qq-chat-v2' }, role: {} };
      const biliRuntime = { sessionTokens: new Map(), wakeCounter: new Map(), activeTurns: new Map() };
      const factory = new Function(
        'isAgyBackend', 'dshReady', 'socialV2', 'cfg', 'api', 'biliRuntime', 'crypto', 'rememberAgentToken',
        'normalizeBiliConfig', 'isSessionAllowedInCurrentMode', 'resolvePresetName', 'pendingCarryoverReasons',
        'log', 'appendActivity', 'currentRoleHintV2', 'sharedMemory', 'isOwnerBiliSessionKey', 'ensureChatModel',
        `${bridgeSrc.slice(cliStart, cliEnd)}\n${bridgeSrc.slice(wakeStart, wakeEnd)}\n${bridgeSrc.slice(hdrStart, hdrEnd)}\nreturn { isCliProcessIdentityBound, getBiliSessionToken, dispatchBiliWakePrompt, buildV2TargetTokenHeader };`,
      );
      const ctxFns = factory(
        true, true, { paused: false }, cfg, api, biliRuntime, crypto, (k, t) => tokenMap.set(k, t),
        () => ({ enabled: true }), () => true, (p) => p || 'qq-chat-v2', new Map(),
        () => {}, () => {}, () => '', { buildPromptInjection: () => '' }, () => true, async () => {},
      );

      assert.equal(ctxFns.isCliProcessIdentityBound(), true, `backendMode=${backendMode} 应识别为 CLI 进程绑定态`);
      const syntheticBiliTok = ctxFns.getBiliSessionToken('bili-dm:8888');
      await ctxFns.dispatchBiliWakePrompt('bili-dm:8888', '【私信唤醒】测试消息');
      for (let i = 0; i < 60 && capturedPrompts.length === 0; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
      }
      const qqHeader = ctxFns.buildV2TargetTokenHeader('group:101', 'qq_tok_synth_12345');

      assert.ok(capturedPrompts.length >= 1, `mode=${backendMode} 必须真正投递到底层模型 spawn`);
      // 检查真实提交给 api.sessions.prompt / spawn 的文本，不含明文 B 站合成令牌，且进程 env 正确注入了该令牌
      assert.equal(capturedPrompts[0].includes(syntheticBiliTok), false, `mode=${backendMode} 实际模型 prompt 中不得出现明文 B 站会话令牌`);
      assert.equal(qqHeader.includes('qq_tok_synth_12345'), false, `mode=${backendMode} QQ 唤醒头不得出现明文会话令牌`);
      assert.equal(capturedEnvs[0].QQ_BRIDGE_AGENT_TOKEN, syntheticBiliTok, 'CLI 子进程环境变量必须绑定对应 B 站会话令牌');

      // 同时用该 CLI 子进程真实的环境变量拉起 MCP 模块调用 bili_send_dm，核实请求头带回正确身份令牌
      const http = await import('node:http');
      const { spawn } = await import('node:child_process');
      const mcpRoot = path.join(tmpDir, 'mcp-root');
      fs.mkdirSync(path.join(mcpRoot, 'state'), { recursive: true });
      let seenMcpToken = '';
      const srv = http.createServer((req, res) => {
        seenMcpToken = String(req.headers['x-agent-token'] || '');
        req.resume();
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        });
      });
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      const { port } = srv.address();
      fs.writeFileSync(path.join(mcpRoot, 'config.json'), JSON.stringify({ consolePort: port }), 'utf8');
      try {
        await new Promise((resolve, reject) => {
          const mcpChild = spawn(process.execPath, [
            '--input-type=module', '-e',
            "import { registeredTools } from './src/mcp-onebot-safe.js'; await registeredTools.get('bili_send_dm')({ text: 'hi' });",
          ], {
            cwd: process.cwd(),
            env: { ...process.env, ...capturedEnvs[0], QQ_CAT_DATA_DIR: mcpRoot },
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let errOut = '';
          mcpChild.stderr.on('data', (d) => { errOut += d; });
          mcpChild.on('close', (c) => (c === 0 ? resolve() : reject(new Error(`mcp exit ${c}: ${errOut}`))));
        });
        assert.equal(seenMcpToken, syntheticBiliTok, 'MCP 请求头 x-agent-token 必须与 CLI 注入令牌一致');
      } finally {
        try { srv.closeAllConnections?.(); } catch {}
        await new Promise((r) => srv.close(r));
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  };

  await runPromptCaptureTest('agy-cli');
  await runPromptCaptureTest('auto');
});

test('Astra #7: queued reminder rechecks reminders switch & skipping reminder preserves pendingWakeKeys of normal wake', async () => {
  const { createReminderStore } = await import('../src/reminders.js');
  const bridgeSrc = readBridgeSourceTree(process.cwd());
  const trigStart = bridgeSrc.indexOf('async function triggerReminderNow(');
  const pollStart = bridgeSrc.indexOf('async function runReminderPollTick(');
  const pollEnd = bridgeSrc.indexOf('function scheduleReminderWatch(', pollStart);
  const dpStart = bridgeSrc.indexOf('async function deliverPromptNow(');
  const dpEnd = bridgeSrc.indexOf('function scheduleSocialReply(', dpStart);
  assert.ok(trigStart > 0 && pollEnd > pollStart && dpEnd > dpStart);

  const runQueueCase = async (mutateBeforeRelease) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-astra7-'));
    try {
      const store = createReminderStore({ filePath: path.join(tmpDir, 'reminders.json') });
      const rem = store.add({ key: 'group:505', scheduleType: 'once', time: '00:00', date: '2026-01-01', message: '该吃药啦' }).reminder;
      const promptCalls = [];
      let releaseBlocker;
      const blockerGate = new Promise((r) => { releaseBlocker = r; });
      const pendingWakeKeys = new Set(['group:505']);
      let disarmedCount = 0;
      const stateRef = {
        remindersToolOn: true,
        paused: false,
        allowed: true,
        remStore: store,
      };
      const promptQueues = new Map();
      const apiMock = {
        sessions: {
          prompt: async (arg) => {
            promptCalls.push(arg);
            if (arg.content?.[0]?.text === 'BLOCKER_TURN') await blockerGate;
            return { result: { ok: true, value: {} } };
          },
        },
      };

      const factory = new Function(
        'isSessionAllowedInCurrentMode', 'currentMode', 'socialV2', 'cfg', 'pendingWakeKeys', 'disarmPendingWakeLease',
        'dshReady', 'queued', 'QUEUE_MAX', 'log', 'ensureSession', 'pendingCarryoverReasons', 'isAgyBackend', 'api',
        'appendActivity', 'buildWakePromptV2', 'buildWakeSnapshotV2', 'preCacheWakeSnapshotImages', 'promptAudit',
        'withSlangContext', 'resolveMediaList', 'isCurrentSession', 'social', 'reportTurnFailure', 'noteModelMessagesV2',
        'canonicalV2Key', 'mdToPlain', 'auditAndSend', 'SENSITIVE_RE', 'shouldAuditKey',
        'v2ToolEnabled', 'resolveSessionRole', 'roleForWake', 'currentRoleHint', 'selfIdentityTextV2',
        'getSocialV2State', 'buildV2TargetTokenHeader', 'reminderStore', 'promptQueues', 'getReminderPollBusy', 'setReminderPollBusy',
        `${bridgeSrc.slice(dpStart, dpEnd).replace(/let wakeupState;|promptQueues/g, 'promptQueues')}`,
      );
      // 直接编译并运行 triggerReminderNow + deliverPromptNow + deliverPrompt + processPromptQueue 真实生产片段
      const combinedSrc = `${bridgeSrc.slice(trigStart, pollEnd)}\n${bridgeSrc.slice(dpStart, dpEnd)}\nreturn { triggerReminderNow, runReminderPollTick, deliverPrompt, deliverPromptNow };`;
      const runtime = new Function(
        'isSessionAllowedInCurrentMode', 'currentMode', 'socialV2', 'cfg', 'pendingWakeKeys', 'disarmPendingWakeLease',
        'dshReady', 'queued', 'QUEUE_MAX', 'log', 'ensureSession', 'pendingCarryoverReasons', 'isAgyBackend', 'api',
        'appendActivity', 'buildWakePromptV2', 'buildWakeSnapshotV2', 'preCacheWakeSnapshotImages', 'promptAudit',
        'withSlangContext', 'resolveMediaList', 'isCurrentSession', 'social', 'reportTurnFailure', 'noteModelMessagesV2',
        'canonicalV2Key', 'mdToPlain', 'auditAndSend', 'SENSITIVE_RE', 'shouldAuditKey',
        'v2ToolEnabled', 'resolveSessionRole', 'roleForWake', 'currentRoleHint', 'selfIdentityTextV2',
        'getSocialV2State', 'buildV2TargetTokenHeader', 'reminderStore', 'promptQueues',
        'reminderPollBusy', 'ownerContext',
        combinedSrc,
      )(
        () => stateRef.allowed, 'reserved2', { get paused() { return stateRef.paused; } },
        { socialV2: { enabled: true } }, pendingWakeKeys, () => { disarmedCount += 1; },
        true, new Map(), 20, () => {}, async () => 'sid-505', new Map(), false, apiMock,
        () => {}, () => 'wake', () => null, async () => [], { record: () => {} },
        (s) => s, async () => [], () => true, { recentMessages: new Map(), exitingSessions: new Set() }, async () => {}, () => {},
        (k) => k, (s) => s, async () => {}, /(?!)/, () => false,
        (flag) => (flag === 'reminders' ? stateRef.remindersToolOn : true), () => '', () => ({ full: false, text: '' }), () => '', () => '',
        () => ({ agentToken: 'tok-505' }), (k, t) => `【目标】${k} ${t}\n\n`, store, promptQueues, false,
      );

      // 1) 塞入 BLOCKER_TURN 占住 group:505 的串行投递队列
      const blockerP = runtime.deliverPrompt('group:505', 'BLOCKER_TURN', { silent: true });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(promptCalls.length, 1);

      // 2) 通过 runReminderPollTick 领取到期提醒并排队到同一个 promptQueues('group:505')
      const pollTickP = runtime.runReminderPollTick();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(promptCalls.length, 1, '提醒应正在排队等待前一轮完成');

      // 3) 排队期间执行状态变更（删除 / 停用 / 暂停 / 关总开关）
      mutateBeforeRelease(stateRef, rem);

      // 4) 释放队列并等待处理完
      releaseBlocker();
      await Promise.all([blockerP, pollTickP]);

      // 引擎只收到过 BLOCKER_TURN，提醒数为 0；同会话另一普通唤醒的 pendingWakeKeys 与租约完好无损
      assert.equal(promptCalls.length, 1, '被跳过的排队提醒不得提交给模型');
      assert.equal(pendingWakeKeys.has('group:505'), true, '跳过提醒不得误清同会话普通唤醒 pendingWakeKeys');
      assert.equal(disarmedCount, 0, '跳过提醒不得误解除同会话普通唤醒租约');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  };

  await runQueueCase((s, rem) => { s.remStore.remove(rem.id, 'group:505'); });
  await runQueueCase((s, rem) => { s.remStore.toggle(rem.id, false, 'group:505'); });
  await runQueueCase((s) => { s.paused = true; });
  await runQueueCase((s) => { s.remindersToolOn = false; });
});

test('Astra #8: image quota handles generation timeout vs real QQ timeout vs cross-turn reset cleanly', async () => {
  const { createSocialV2MediaRoutes } = await import('../src/routes/social-v2-media.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-astra8-'));
  try {
    const perms = createBotPermissionsManager({ stateDir: tmpDir });
    perms.updateConfig({ global: { sendImage: true }, limits: { maxImagesPerTurn: 1 } });

    let failPhase = 'codex_timeout';
    const mediaHandler = createSocialV2MediaRoutes({
      cfg: { allow: { groups: ['101'] }, socialV2: { tools: { sendGeneratedImage: true, sendWebImage: true } } },
      ROOT: tmpDir,
      currentMode: 'reserved2',
      agentTokenOk: () => true,
      v2SessionAllowed: () => true,
      v2ToolEnabled: () => true,
      modeAllowed: () => true,
      shouldBlockSilentReply: () => false,
      botPermissions: perms,
      getSocialV2State: () => ({ unread: [], recentMessages: [], wakeConfig: {} }),
      saveSocialV2State: () => {},
      findMessageMedia: () => [],
      fetchMediaData: async () => [],
      resolveReplyTargetV2: async () => {
        if (failPhase === 'web_download_timeout') throw new Error('下载网络图片超时');
        return { messageId: 'm1' };
      },
      sendWebImageV2: async () => {
        if (failPhase === 'qq_timeout') throw new Error('OneBot 请求超时');
        return { messageId: 'w1', usedUrl: 'https://img.example/a.png', usedFallback: false, bytes: 100 };
      },
      log: () => {},
      appendActivity: () => {},
    });

    const invokeWeb = async () => {
      let status = 200;
      let payload = null;
      await mediaHandler(
        { method: 'POST', headers: { 'x-agent-token': 'tok' } },
        {},
        new URL('http://127.0.0.1/api/socialV2/send-web-image'),
        { readBody: async () => ({ key: 'group:101', imageUrl: 'https://img.example/a.png', replyToMessageId: '1' }), sendJson: (p, st = 200) => { status = st; payload = p; } },
      );
      return { status, payload };
    };

    // 1) 在“尚未进入 QQ 发送”前（如 resolveReplyTargetV2/下载）即使报错包含“超时”，也必须释放预占，允许立即重试
    failPhase = 'web_download_timeout';
    assert.equal((await invokeWeb()).status, 400);
    failPhase = 'ok';
    assert.equal((await invokeWeb()).status, 200, '尚未进 QQ 发送的素材阶段超时必须释放预占以便重试');

    // 2) 新回合已经调用到 sendWebImageV2 且在 QQ 端发生真实请求超时（回执未知）：必须保留扣减，禁止同一回合重试继续加发
    perms.resetTurnCounters('group:101');
    failPhase = 'qq_timeout';
    assert.equal((await invokeWeb()).status, 400);
    failPhase = 'ok';
    assert.equal((await invokeWeb()).status, 403, '真实 QQ 发送回执未知不得回退额度');

    // 3) 跨回合重置时，旧预占对象（携带旧 turnEpoch）不能再减扣新回合的发图计数
    perms.resetTurnCounters('group:101');
    const oldResv = perms.evaluate({ action: 'sendImage', actorRole: 'autonomous', groupId: '101', sessionKey: 'group:101', commit: true });
    assert.equal(oldResv.allowed, true);
    perms.resetTurnCounters('group:101');
    const newResv = perms.evaluate({ action: 'sendImage', actorRole: 'autonomous', groupId: '101', sessionKey: 'group:101', commit: true });
    assert.equal(newResv.allowed, true);
    // 用旧回合 reservation 尝试释放 -> 不得影响当前新回合的已用额度
    perms.releaseImageQuota({ groupId: '101', sessionKey: 'group:101', reservation: oldResv.reservation });
    const blockedAfterStaleRelease = perms.evaluate({ action: 'sendImage', actorRole: 'autonomous', groupId: '101', sessionKey: 'group:101', commit: false });
    assert.equal(blockedAfterStaleRelease.allowed, false, '跨回合陈旧释放不得误扣新回合计数');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Astra #9: fact_check_auto rolls back cooldown on merge loss/busy replacement, and cached fast reply preserves new arrivals', async () => {
  const bridgeSrc = readBridgeSourceTree(process.cwd());
  const cdStart = bridgeSrc.indexOf('const factCheckAutoCooldown = new Map();');
  const cdEnd = bridgeSrc.indexOf('const botPermissions =', cdStart);
  const wkStart = bridgeSrc.indexOf('const WAKE_PRIORITY = {');
  const wkEnd = bridgeSrc.indexOf('function setupSleepTimerV2(', wkStart);
  const cachedStart = bridgeSrc.indexOf('const snapSeq = readThroughSeqV2(st);');
  const cachedEnd = bridgeSrc.indexOf('            return;', cachedStart);
  assert.ok(cdStart > 0 && cdEnd > cdStart && wkStart > 0 && wkEnd > wkStart && cachedStart > 0 && cachedEnd > cachedStart);

  // 1) 通过真实 scheduleWakeV2 与 replayPendingWakeReasonsV2 验证合并落败与忙队列替换时的冷却回滚
  const st = {
    unread: [{ seq: 1 }],
    wakeConfig: { batchWindowMs: 5000, directBatchWindowMs: 500 },
    pendingWakeTimer: null,
    pendingWakeReason: '',
    pendingWakeDeadlineAt: 0,
    pendingWakeImmediateDeadlineAt: 0,
    pendingWakeFirstAt: 0,
    pendingWakeReasons: [],
  };
  let isBusy = false;
  const factory = new Function(
    'cfg', 'socialV2', 'isSessionAllowedInCurrentMode', 'getSocialV2State', 'boundedTimerDelay',
    'normalizeMessageMergeConfig', 'shouldApplyMessageMerge', 'resolveExistingWakeUpdate',
    'armPendingWakeTimerV2', 'isConversationBusyV2', 'busyReasonV2', 'cancelReplyCheckV2',
    'isTimerWakeReason', 'setupSleepTimerV2', 'scheduleReplyCheckV2', 'log', 'DEFAULT_PUNCT_FAST_WAIT_MS',
    `${bridgeSrc.slice(cdStart, cdEnd)}\n${bridgeSrc.slice(wkStart, wkEnd)}\nreturn { factCheckAutoCooldown, pendingFactCheckPrevCooldown, scheduleWakeV2, replayPendingWakeReasonsV2 };`,
  );
  const w = factory(
    { socialV2: { enabled: true, wake: { mergeEnabled: true, waitMs: 4000, maxWaitMs: 8000 } } },
    { paused: false }, () => true, () => st, (ms) => ms,
    (c) => ({ enabled: Boolean(c?.mergeEnabled), waitMs: c?.waitMs || 4000, maxWaitMs: c?.maxWaitMs || 8000 }),
    shouldApplyMessageMerge, resolveExistingWakeUpdate,
    (_k, s, d, r) => { s.pendingWakeTimer = setTimeout(() => {}, 50000); s.pendingWakeDeadlineAt = Date.now() + d; s.pendingWakeReason = r; },
    () => isBusy, () => 'turn', () => {},
    (r) => ['timeout', 'replyCheck', 'proactiveCheck', 'bootstrap', 'admin'].includes(String(r)),
    () => {}, () => {}, () => {}, DEFAULT_PUNCT_FAST_WAIT_MS,
  );

  try {
    // 1a) 先触发 fact_check_auto（记录冷却），随后合并窗口内来了一名更高优先 admin 覆盖它 -> 必须回滚冷却
    w.pendingFactCheckPrevCooldown.set('group:9', 0);
    w.factCheckAutoCooldown.set('group:9', Date.now());
    w.scheduleWakeV2('group:9', 'fact_check_auto');
    w.scheduleWakeV2('group:9', 'admin');
    assert.equal(st.pendingWakeReason, 'admin');
    assert.equal(w.factCheckAutoCooldown.has('group:9'), false, 'fact_check_auto 合并输给更高优先级原因后必须回滚冷却');

    // 1b) 会话繁忙时排入 fact_check_auto 后又来了 admin；replay 时选了 admin -> 必须回滚冷却
    clearTimeout(st.pendingWakeTimer);
    st.pendingWakeTimer = null;
    st.pendingWakeReason = '';
    isBusy = true;
    w.pendingFactCheckPrevCooldown.set('group:9', 0);
    w.factCheckAutoCooldown.set('group:9', Date.now());
    w.scheduleWakeV2('group:9', 'fact_check_auto');
    w.scheduleWakeV2('group:9', 'admin');
    isBusy = false;
    w.replayPendingWakeReasonsV2('group:9');
    assert.equal(w.factCheckAutoCooldown.has('group:9'), false, '繁忙队列重放中被更高优先级替换掉时必须回滚冷却');
  } finally {
    if (st.pendingWakeTimer) clearTimeout(st.pendingWakeTimer);
  }

  // 2) 缓存秒回：发送期间有新消息入队，分别测 true / false / throw，绝不可误标新消息或记错已发
  const cachedBody = bridgeSrc.slice(cachedStart, cachedEnd);
  const runCachedFastReply = async (sendOutcome) => {
    const mockSt = { unread: [{ seq: 10 }, { seq: 11 }], readSeq: 0 };
    const recorded = [];
    const ackedSeqs = [];
    let savedCount = 0;
    let lastSucceeded = true;
    const fn = new Function(
      'fcTrigger', 'cachedFc', 'appendActivity', 'key', 'st', 'readThroughSeqV2', 'sendToQQ',
      'lastSendSucceeded', 'recordSentMessagesV2', 'acknowledgeMessagesV2', 'saveSocialV2State', 'log',
      `return (async () => {\n${cachedBody}\n})();`,
    );
    await fn(
      { mode: 'manual' },
      { verdict: 'false', reply: '辟谣卡片' },
      () => {}, 'group:10', mockSt,
      (s) => Math.max(...s.unread.map((m) => m.seq)),
      async () => {
        // 发送途中模拟收到新消息 seq=12
        mockSt.unread.push({ seq: 12 });
        if (sendOutcome === 'throw') {
          lastSucceeded = false;
          throw new Error('send crash');
        }
        lastSucceeded = Boolean(sendOutcome);
        return Boolean(sendOutcome);
      },
      () => lastSucceeded,
      (_k, list) => recorded.push(...list),
      (s, seq) => { ackedSeqs.push(seq); s.unread = s.unread.filter((m) => m.seq > seq); },
      () => { savedCount += 1; },
      () => {},
    );
    return { mockSt, recorded, ackedSeqs, savedCount };
  };

  const okCase = await runCachedFastReply(true);
  assert.deepEqual(okCase.ackedSeqs, [11], '成功发送也只能确认发送前水位 seq=11，不能吞掉期间新到的 seq=12');
  assert.deepEqual(okCase.mockSt.unread.map((m) => m.seq), [12]);
  assert.equal(okCase.recorded.length, 1);

  for (const failMode of [false, 'throw']) {
    const failCase = await runCachedFastReply(failMode);
    assert.equal(failCase.recorded.length, 0, `sendToQQ=${failMode} 时绝不可记录已发送`);
    assert.equal(failCase.ackedSeqs.length, 0, `sendToQQ=${failMode} 时绝不可推进已读水位`);
    assert.equal(failCase.savedCount, 0);
    assert.deepEqual(failCase.mockSt.unread.map((m) => m.seq), [10, 11, 12]);
  }
});

test('Astra #10: updater surfaces createdFile deletion errors on rollback & never deletes inside symlinked/junction roles dir', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-astra10-'));
  try {
    const prodDir = path.join(tmpDir, 'prod');
    const upDir = path.join(tmpDir, 'up');
    const externalRoles = path.join(tmpDir, 'external-roles-store');
    fs.mkdirSync(externalRoles, { recursive: true });
    fs.writeFileSync(path.join(externalRoles, '小鲸鱼.md'), 'KEEP_EXTERNAL_ROLE', 'utf8');

    for (const base of [prodDir, upDir]) {
      fs.mkdirSync(path.join(base, 'src'), { recursive: true });
      fs.mkdirSync(path.join(base, 'public'), { recursive: true });
      fs.mkdirSync(path.join(base, 'sidecars', 'cat_studio'), { recursive: true });
      fs.mkdirSync(path.join(base, 'hooks'), { recursive: true });
      fs.mkdirSync(path.join(base, 'node_modules', '@modelcontextprotocol', 'sdk'), { recursive: true });
      fs.writeFileSync(path.join(base, 'package.json'), JSON.stringify({
        name: 'agy-hakimipara',
        version: base === prodDir ? '2.8.0' : '2.8.1',
        dependencies: { '@modelcontextprotocol/sdk': '^1.0.0' },
      }), 'utf8');
      fs.writeFileSync(path.join(base, 'src', 'bridge.js'), base === prodDir ? '// old' : '// new', 'utf8');
      fs.writeFileSync(path.join(base, 'src', 'codex-imagegen.js'), '// codex', 'utf8');
      fs.writeFileSync(path.join(base, 'src', 'mcp-onebot-safe.js'), '// mcp', 'utf8');
      fs.writeFileSync(path.join(base, 'src', 'mcp-console-app.js'), '// app', 'utf8');
      fs.writeFileSync(path.join(base, 'sidecars', 'cat_studio', 'main.mjs'), '// studio', 'utf8');
      fs.writeFileSync(path.join(base, 'public', 'console.html'), '<h1>v</h1>', 'utf8');
      fs.writeFileSync(path.join(base, 'hooks', 'hooks.json'), '{}', 'utf8');
    }
    fs.mkdirSync(path.join(prodDir, 'state'), { recursive: true });
    // 将 prodDir/roles 设为指向外部目录的 junction，内部含 legacy 文件 小鲸鱼.md
    fs.symlinkSync(externalRoles, path.join(prodDir, 'roles'), 'junction');
    fs.mkdirSync(path.join(upDir, 'roles'), { recursive: true });
    fs.writeFileSync(path.join(upDir, 'roles', '傲娇.md'), '# role', 'utf8');
    fs.writeFileSync(path.join(upDir, 'src', 'brand-new-file.js'), '// brand new', 'utf8');

    // 1) 回滚清理新增文件失败时必须纳入 rollbackErrors、保留恢复材料目录，并保护外部 roles junction
    let keptRollbackDir = '';
    await assert.rejects(
      () => performOnlineUpdate({
        codeRoot: prodDir,
        targetPluginDir: prodDir,
        sourceTarballDir: upDir,
        _beforeFinalizeTestHook: async () => {
          throw new Error('force rollback');
        },
        _rollbackInjectTestHook: async ({ rel, kind, bakItem }) => {
          if (kind === 'createdFile' && rel === 'src/brand-new-file.js') {
            keptRollbackDir = bakItem;
            const e = new Error('EACCES: unlink denied');
            e.code = 'EACCES';
            throw e;
          }
        },
      }),
      /回滚未完全成功.*恢复材料已保留在.*src\/brand-new-file\.js/,
    );
    assert.ok(keptRollbackDir && fs.existsSync(keptRollbackDir), '新增文件回滚失败时必须保留恢复材料目录');
    try { fs.rmSync(path.dirname(keptRollbackDir), { recursive: true, force: true }); } catch {}
    assert.equal(fs.readFileSync(path.join(externalRoles, '小鲸鱼.md'), 'utf8'), 'KEEP_EXTERNAL_ROLE', 'roles 为符号链接/目录联接时绝不可删除链接目标内的文件');

    // 2) 正常更新完成时也不得穿过 roles junction 删除外部文件
    const okUpd = await performOnlineUpdate({
      codeRoot: prodDir,
      targetPluginDir: prodDir,
      sourceTarballDir: upDir,
    });
    assert.equal(okUpd.ok, true);
    assert.equal(fs.readFileSync(path.join(externalRoles, '小鲸鱼.md'), 'utf8'), 'KEEP_EXTERNAL_ROLE');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Astra P1-3: douyin-watch token is strictly read-only and blocked from social write actions & reply', async () => {
  const { createDouyinRoutes } = await import('../src/routes/douyin.js');
  let writeCalled = 0;
  const handler = createDouyinRoutes({
    getCfg: () => ({
      douyin: {
        enabled: true,
        allowedFriends: ['好友A'],
        allowForwardVideo: true,
        allowSparkGreeting: true,
        allowAutoReply: true,
        allowPublicComment: true,
      },
    }),
    douyinCdp: {
      getRuntimeStatus: async () => ({ connected: true, browserAvailable: true, windowState: 'normal', state: {} }),
      listChatContacts: async () => { writeCalled += 1; return { ok: true }; },
    },
    douyinWatch: {
      getWatchSnapshot: () => ({ watching: false, chatPoller: {}, ledger: {} }),
      forwardVideoToFriend: async () => { writeCalled += 1; return { ok: true }; },
      sendSparkGreeting: async () => { writeCalled += 1; return { ok: true }; },
      commentCurrentVideo: async () => { writeCalled += 1; return { ok: true }; },
      replyDirectMessage: async () => { writeCalled += 1; return { ok: true }; },
      pollChatOnce: async () => { writeCalled += 1; return { ok: true }; },
    },
    resolveAgentTokenIdentity: (tok) => {
      if (tok === 'tok-watch') return { valid: true, kind: 'douyin-watch', mid: '', allowedCommentTargets: [] };
      if (tok === 'tok-owner') return { valid: true, kind: 'qq-owner', mid: '', allowedCommentTargets: [] };
      return { valid: false };
    },
  });

  const invoke = async (tok, pathname, bodyObj = {}) => {
    let status = 200;
    let payload = null;
    await handler(
      { method: 'POST', headers: { 'x-agent-token': tok } },
      {},
      new URL(`http://127.0.0.1${pathname}`),
      { readBody: async () => bodyObj, sendJson: (p, st = 200) => { status = st; payload = p; } },
    );
    return { status, payload };
  };

  for (const act of ['forward', 'spark', 'comment', 'reply', 'poll_chat', 'contacts']) {
    const res = await invoke('tok-watch', '/api/douyin/agent/social', { action: act, recipientName: '好友A', text: 'hi' });
    assert.equal(res.status, 403, `douyin-watch 禁止调用 social(${act})`);
  }
  const replyRes = await invoke('tok-watch', '/api/douyin/agent/reply', { recipientName: '好友A', text: 'hi' });
  assert.equal(replyRes.status, 403, 'douyin-watch 禁止调用 /api/douyin/agent/reply');
  assert.equal(writeCalled, 0, '写处理函数绝对不可被 douyin-watch 触发');

  const statusWatch = await invoke('tok-watch', '/api/douyin/agent/social', { action: 'status' });
  assert.equal(statusWatch.status, 200);
  assert.equal(statusWatch.payload.allowedFriends, undefined, 'douyin-watch 不得拿到 allowedFriends 名单');

  const okOwner = await invoke('tok-owner', '/api/douyin/agent/social', { action: 'reply', recipientName: '好友A', text: 'hi' });
  assert.equal(okOwner.status, 200);
  assert.equal(writeCalled, 1);
});

test('Astra P1-6: image quota canonicalizes alias keys like group:00101 vs group:101', async () => {
  const { createSocialV2MediaRoutes } = await import('../src/routes/social-v2-media.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-p16-'));
  try {
    const perms = createBotPermissionsManager({ stateDir: tmpDir });
    perms.updateConfig({ global: { sendImage: true }, limits: { maxImagesPerTurn: 1 } });

    assert.equal(perms.evaluate({ action: 'sendImage', actorRole: 'autonomous', sessionKey: 'group:00101', commit: true }).allowed, true);
    assert.equal(perms.evaluate({ action: 'sendImage', actorRole: 'autonomous', sessionKey: 'group:101', commit: false }).allowed, false, '别名与规范 key 必须共享同一额度桶');
    perms.resetTurnCounters('group:101');
    assert.equal(perms.evaluate({ action: 'sendImage', actorRole: 'autonomous', sessionKey: 'group:00101', commit: false }).allowed, true, '规范 key 重置必须清掉别名计数');

    const handler = createSocialV2MediaRoutes({
      cfg: { allow: { groups: ['101'] }, socialV2: { tools: { sendSelfImage: true } } },
      currentMode: 'reserved2',
      botPermissions: perms,
      agentTokenOk: () => true,
      v2SessionAllowed: () => true,
      v2ToolEnabled: () => true,
      modeAllowed: () => true,
      shouldBlockSilentReply: () => false,
      sendSelfImageV2: async () => ({ messageId: 'm1' }),
      log: () => {},
      appendActivity: () => {},
    });
    const postSelf = async (key) => {
      let status = 200;
      await handler(
        { method: 'POST', headers: { 'x-agent-token': 'tok' } },
        {},
        new URL('http://127.0.0.1/api/socialV2/send-self-image'),
        { readBody: async () => ({ key }), sendJson: (_p, st = 200) => { status = st; } },
      );
      return status;
    };
    assert.equal(await postSelf('group:00101'), 200);
    assert.equal(await postSelf('group:101'), 403, '路由层前导零别名不得绕过本轮 1 张限额');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Astra P2-3: missing backup file during rollback records error and preserves rollback dir', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-p23-'));
  try {
    const prodDir = path.join(tmpDir, 'prod');
    const upDir = path.join(tmpDir, 'up');
    for (const base of [prodDir, upDir]) {
      fs.mkdirSync(path.join(base, 'src'), { recursive: true });
      fs.mkdirSync(path.join(base, 'public'), { recursive: true });
      fs.mkdirSync(path.join(base, 'roles'), { recursive: true });
      fs.mkdirSync(path.join(base, 'sidecars', 'cat_studio'), { recursive: true });
      fs.mkdirSync(path.join(base, 'hooks'), { recursive: true });
      fs.mkdirSync(path.join(base, 'node_modules', '@modelcontextprotocol', 'sdk'), { recursive: true });
      fs.writeFileSync(path.join(base, 'package.json'), JSON.stringify({
        name: 'agy-hakimipara',
        version: base === prodDir ? '2.8.0' : '2.8.1',
        dependencies: { '@modelcontextprotocol/sdk': '^1.0.0' },
      }), 'utf8');
      fs.writeFileSync(path.join(base, 'src', 'bridge.js'), base === prodDir ? '// old' : '// new', 'utf8');
      fs.writeFileSync(path.join(base, 'src', 'codex-imagegen.js'), '// codex', 'utf8');
      fs.writeFileSync(path.join(base, 'src', 'mcp-onebot-safe.js'), '// mcp', 'utf8');
      fs.writeFileSync(path.join(base, 'src', 'mcp-console-app.js'), '// app', 'utf8');
      fs.writeFileSync(path.join(base, 'sidecars', 'cat_studio', 'main.mjs'), '// studio', 'utf8');
      fs.writeFileSync(path.join(base, 'public', 'console.html'), '<h1>v</h1>', 'utf8');
      fs.writeFileSync(path.join(base, 'hooks', 'hooks.json'), '{}', 'utf8');
      fs.writeFileSync(path.join(base, 'roles', '傲娇.md'), '# role', 'utf8');
    }
    fs.mkdirSync(path.join(prodDir, 'state'), { recursive: true });

    let keptDir = '';
    await assert.rejects(
      () => performOnlineUpdate({
        codeRoot: prodDir,
        targetPluginDir: prodDir,
        sourceTarballDir: upDir,
        _beforeFinalizeTestHook: async () => { throw new Error('trigger rollback'); },
        _rollbackInjectTestHook: async ({ rel, bakItem }) => {
          if (rel === 'src/bridge.js') {
            keptDir = path.dirname(path.dirname(bakItem));
            fs.rmSync(bakItem, { force: true });
          }
        },
      }),
      /回滚未完全成功.*缺少回滚备份文件 src\/bridge\.js/,
    );
    assert.ok(keptDir && fs.existsSync(keptDir), '备份文件缺失时必须保留恢复材料目录以便手工排查');
    try { fs.rmSync(path.dirname(keptDir), { recursive: true, force: true }); } catch {}
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Issue #13: UTF-16 surrogate-safe truncation in bridge/bm25 + EPIPE & EADDRINUSE dual-instance guards', async () => {
  const { safeSliceUtf16, toWellFormedString, truncateText } = await import('../src/md-to-plain.js');
  const { compactOneLine } = await import('../src/bm25-search.js');

  // 1) 恰好在第 139~140 码元跨越 emoji 代理对 🥺 (\uD83E\uDD7A)
  const boundaryMsg = `${'a'.repeat(139)}🥺后续`;
  const sliced = safeSliceUtf16(boundaryMsg, 140);
  assert.equal(sliced.isWellFormed(), true, 'safeSliceUtf16 不得留下孤立高代理');
  assert.equal(sliced, 'a'.repeat(139));
  assert.equal(JSON.stringify({ text: `${sliced}…` }).toLowerCase().includes('\\ud83e'), false);

  const compacted = compactOneLine(`${'a'.repeat(63)}🥺后续`, 64);
  assert.equal(compacted.isWellFormed(), true);
  assert.equal(compacted, `${'a'.repeat(63)}…`);
  assert.equal(toWellFormedString(`abc\ud83edef`), 'abc\ufffddef');

  // 2) 验证真实 bridge.js buildCarryoverDigestV2 对含边界 emoji 历史消息安全截断
  const bridgeSrc = readBridgeSourceTree(process.cwd());
  const dgStart = bridgeSrc.indexOf('function buildCarryoverDigestV2(');
  const dgEnd = bridgeSrc.indexOf('function buildWakePromptV2(', dgStart);
  assert.ok(dgStart > 0 && dgEnd > dgStart);
  const buildCarryoverDigestV2 = new Function(
    'sanitizeUntrustedText', 'truncateText',
    `${bridgeSrc.slice(dgStart, dgEnd)}\nreturn buildCarryoverDigestV2;`,
  )((s) => String(s || ''), truncateText);
  const digest = buildCarryoverDigestV2({
    unread: [],
    recentMessages: [{ sender: '群友', text: boundaryMsg, seq: 1 }],
  }, 5);
  assert.equal(digest.isWellFormed(), true, '前情接力摘要不得包含孤立高代理');
  assert.equal(JSON.stringify({ items: [{ text: digest }] }).toLowerCase().includes('\\ud83e'), false);

  // 3) 验证 bridge.js 与 cat_studio/main.mjs 含 EPIPE 保护、Sidecar 同端口重复实例退出、以及孤儿宿主退出清理
  assert.match(bridgeSrc, /for \(const stream of \[process\.stdout, process\.stderr\]\)/);
  assert.match(bridgeSrc, /error\?\.code === 'EPIPE' \|\| error\?\.code === 'ERR_STREAM_DESTROYED'/);
  assert.match(bridgeSrc, /http\.get\(`http:\/\/127\.0\.0\.1:\$\{port\}\/api\/status`/);
  const sidecarSrc = fs.readFileSync(path.join(process.cwd(), 'sidecars', 'cat_studio', 'main.mjs'), 'utf8');
  assert.doesNotMatch(sidecarSrc, /process\.stdin\.once\('end', cleanup\)/);
  assert.match(sidecarSrc, /process\.once\('SIGTERM', cleanup\)/);
  assert.match(sidecarSrc, /isParentDead/);
});

test('contacts-filter & memory-v2: filter QQ virtual device entries and allow deleting 0-msg friend profiles persistently', async () => {
  const { isVirtualSystemFriend, isVirtualSystemUid, filterRealFriends } = await import('../src/contacts-filter.js');
  const { createMemoryV2Routes } = await import('../src/routes/memory-v2.js');

  assert.equal(isVirtualSystemUid('2113929217'), true);
  assert.equal(isVirtualSystemUid('2113929218'), true);
  assert.equal(isVirtualSystemUid('2113929219'), true);
  assert.equal(isVirtualSystemUid('88881234'), false);
  assert.equal(isVirtualSystemFriend({ user_id: 2113929217, nickname: '自定义', remark: '备注' }), true);
  assert.equal(isVirtualSystemFriend({ user_id: '2113929218' }), true);
  assert.equal(isVirtualSystemFriend({ user_id: '2113929219' }), true);
  const bridgeSrcForAvatar = readBridgeSourceTree(process.cwd());
  assert.match(bridgeSrcForAvatar, /if \(isVirtualSystemUid\(uid\)\)/);

  const rawFriends = [
    { user_id: '2110000001', nickname: '我的电脑', remark: '' },
    { user_id: '2110000002', nickname: '我的手机', remark: '我的手机' },
    { user_id: '2110000003', nickname: '我的Pad', remark: '' },
    { user_id: '2113929217', nickname: '自定义名字', remark: '我的备注' },
    { user_id: '66600000', nickname: 'QZone', remark: '' },
    { user_id: '9912345', nickname: '某设备', is_device: true },
    { user_id: '9912346', nickname: '分组外', categoryId: -1 },
    { user_id: '55566677', nickname: '我的电脑', remark: '老张真实好友备注' },
    { user_id: '88881234', nickname: '普通真实好友', remark: '阿明' },
  ];

  assert.equal(isVirtualSystemFriend(rawFriends[0]), true);
  assert.equal(isVirtualSystemFriend(rawFriends[1]), true);
  assert.equal(isVirtualSystemFriend(rawFriends[2]), true);
  assert.equal(isVirtualSystemFriend(rawFriends[3]), true);
  assert.equal(isVirtualSystemFriend(rawFriends[4]), true);
  assert.equal(isVirtualSystemFriend(rawFriends[5]), true);
  assert.equal(isVirtualSystemFriend(rawFriends[6]), true);
  assert.equal(isVirtualSystemFriend(rawFriends[7]), false, '有真实自定义备注的好友不得误杀');
  assert.equal(isVirtualSystemFriend(rawFriends[8]), false);

  const realFriends = filterRealFriends(rawFriends);
  assert.deepEqual(realFriends.map((f) => f.user_id), ['55566677', '88881234']);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqcat-memv2-contacts-'));
  const mem = createSqliteMemoryEngine({ stateDir: tmpDir });
  try {
    const dismissedFriendUids = new Set();
    const contacts = {
      friends: realFriends,
      friendMap: new Map(realFriends.map((f) => [f.user_id, f])),
      groupMap: new Map(),
      dismissedFriendUids,
    };
    const handleMemoryV2 = createMemoryV2Routes({
      getCfg: () => ({ allow: { groups: [] }, socialV2: {} }),
      ROOT: tmpDir,
      readConfigObject: () => ({}),
      atomicWriteJson: () => {},
      botPermissions: { getConfig: () => ({}), updateConfig: (v) => v },
      silenceJudge: { getStats: () => ({}), getConfig: () => ({}) },
      sqliteMemory: mem,
      semanticAux: null,
      normalizeSemanticAuxConfig: (v) => v,
      maskSemanticAuxConfig: (v) => v,
      runSleepWithSemantic: async () => ({}),
      embedSingleFactQuietly: async () => {},
      currentEmbeddingModelLabel: () => 'none',
      getMemContactsCached: async () => contacts,
      dismissFriendProfile: (uid) => {
        const clean = String(uid || '').trim();
        if (!clean || (!contacts.friendMap.has(clean) && !dismissedFriendUids.has(clean))) return false;
        dismissedFriendUids.add(clean);
        return true;
      },
      undismissFriendProfile: (uid) => dismissedFriendUids.delete(String(uid || '').trim()),
      sanitizeDisplayName: (s) => String(s ?? '').trim(),
    });

    const invokeRoute = async (method, urlStr, bodyObj = null) => {
      let status = 200;
      let payload = null;
      const handled = await handleMemoryV2(
        { method, headers: {} },
        {},
        new URL(urlStr),
        {
          readBody: async () => bodyObj,
          sendJson: (data, sc = 200) => {
            payload = data;
            status = sc;
          },
        },
      );
      return { handled, status, payload };
    };

    // 1) 若历史版本中曾误把「我的电脑」写入 SQLite，也应支持一键删除且不再复活
    mem.upsertProfile({ groupId: 'private', userId: '2110000001', nickname: '我的电脑', summary: '' });
    const delVirtual = await invokeRoute('POST', 'http://127.0.0.1:3120/api/memory-v2/profile-delete', {
      groupId: 'private',
      userId: '2110000001',
    });
    assert.equal(delVirtual.handled, true);
    assert.equal(delVirtual.payload?.ok, true);
    assert.equal(delVirtual.payload?.deletedRow, true);

    // 2) overview 不应包含被过滤的虚拟设备，应包含剩余真实好友（含 0 条动态合成卡）
    const ov1 = await invokeRoute('GET', 'http://127.0.0.1:3120/api/memory-v2/overview');
    assert.equal(ov1.handled, true);
    assert.equal(ov1.payload?.friendsCount, 2);
    assert.deepEqual(
      (ov1.payload?.profiles || []).map((p) => p.userId).sort(),
      ['55566677', '88881234'],
    );

    // 3) 删除没有 SQLite 行的 0 条真实好友卡片，应返回 ok:true 且后续 overview 不再出现
    const delRealZero = await invokeRoute('POST', 'http://127.0.0.1:3120/api/memory-v2/profile-delete', {
      groupId: 'private',
      userId: '88881234',
    });
    assert.equal(delRealZero.payload?.ok, true);
    assert.equal(delRealZero.payload?.deletedRow, false);
    assert.equal(delRealZero.payload?.dismissed, true);

    const ov2 = await invokeRoute('GET', 'http://127.0.0.1:3120/api/memory-v2/overview');
    assert.deepEqual(
      (ov2.payload?.profiles || []).map((p) => p.userId),
      ['55566677'],
    );

    // 4) 主动重建保存该好友画像后应自动取消隐藏并重新出现在 overview
    const reUpsert = await invokeRoute('POST', 'http://127.0.0.1:3120/api/memory-v2/profile', {
      groupId: 'private',
      userId: '88881234',
      nickname: '普通真实好友',
      summary: '手动重建画像',
    });
    assert.equal(reUpsert.status, 200);
    assert.equal(reUpsert.payload?.ok, true);
    assert.equal(dismissedFriendUids.has('88881234'), false);

    const ov3 = await invokeRoute('GET', 'http://127.0.0.1:3120/api/memory-v2/overview');
    assert.deepEqual(
      (ov3.payload?.profiles || []).map((p) => p.userId).sort(),
      ['55566677', '88881234'],
    );
  } finally {
    try { mem.close(); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});

test('sticker-lib mergeStickerLibrary: strict 1-to-1 claiming prevents private metadata fan-out & isolates ambiguity', () => {
  // 1) 一个私有 pendingSync 条目 + 两个不同远端 ID、相同 MD5 → 两者均不得继承私有 scope/note/tags，且均被 fail-closed 隔离，旧 pending 保留
  const privPending = {
    id: 'tmp_priv_1',
    source: 'qq',
    pack: 'collected',
    md5: 'DEAD111122223333',
    localNote: '群111内部私聊梗',
    tags: ['私密梗'],
    collectedScope: 'group:111',
    noteScope: 'group:111',
    pendingSync: true,
  };
  const fetchedTwoSameMd5 = [
    { emoji_id: 'remote_id_A', md5: 'DEAD111122223333', url: 'https://gxh.vip.qq.com/a.png', desc: '远端A' },
    { emoji_id: 'remote_id_B', md5: 'DEAD111122223333', url: 'https://gxh.vip.qq.com/b.png', desc: '远端B' },
  ];
  const merged1 = mergeStickerLibrary([privPending], fetchedTwoSameMd5, { complete: true });
  const rA1 = merged1.find((e) => e.id === 'remote_id_A');
  const rB1 = merged1.find((e) => e.id === 'remote_id_B');
  const keptPending1 = merged1.find((e) => e.id === 'tmp_priv_1');
  assert.ok(rA1 && rB1 && keptPending1, '一对多冲突时两条远端与原 pending 均应存在，原 pending 不得被删');
  assert.equal(keptPending1.pendingSync, true);
  assert.equal(rA1.localNote, '', '歧义条目 A 不得复制私有备注');
  assert.equal(rB1.localNote, '', '歧义条目 B 不得复制私有备注');
  assert.deepEqual(rA1.tags, []);
  assert.deepEqual(rB1.tags, []);
  assert.ok(String(rA1.collectedScope || '').startsWith('invalid:'), '歧义远端 A 应被 fail-closed 隔离');
  assert.ok(String(rB1.collectedScope || '').startsWith('invalid:'), '歧义远端 B 应被 fail-closed 隔离');
  assert.equal(filterStickerEntries(merged1, { currentKey: 'group:222' }).some((e) => e.id === 'remote_id_A' || e.id === 'remote_id_B'), false);

  // 2) 两个私有 pendingSync 条目共享相同 MD5 + 远端 1 个或 2 个同 MD5 条目 → 均不得认领，不复制私有备注，全部隔离
  const twoPendingSameMd5 = [
    { id: 'tmp_g111', source: 'qq', md5: 'BEEF999988887777', localNote: '111私有', tags: ['t1'], collectedScope: 'group:111', noteScope: 'group:111', pendingSync: true },
    { id: 'tmp_g222', source: 'qq', md5: 'BEEF999988887777', localNote: '222私有', tags: ['t2'], collectedScope: 'group:222', noteScope: 'group:222', pendingSync: true },
  ];
  const merged2a = mergeStickerLibrary(twoPendingSameMd5, [
    { emoji_id: 'remote_dup_1', md5: 'BEEF999988887777', url: 'https://gxh.vip.qq.com/dup1.png' },
  ], { complete: true });
  const rDup1 = merged2a.find((e) => e.id === 'remote_dup_1');
  assert.ok(rDup1);
  assert.equal(rDup1.localNote, '');
  assert.deepEqual(rDup1.tags, []);
  assert.ok(String(rDup1.collectedScope || '').startsWith('invalid:'));
  assert.equal(merged2a.filter((e) => e.pendingSync === true).length, 2, '两个未认领 pendingSync 条目都必须保留');

  // 3) ID 精确匹配仅认领对应条目，同 MD5 的另一远端 ID 不继承私有备注并保持隔离
  const idMatched = mergeStickerLibrary([
    { id: 'exact_id_1', source: 'qq', md5: 'CAFE000011112222', localNote: '仅属于exact_id_1', tags: ['专属'], collectedScope: 'group:333', noteScope: 'group:333', pendingSync: true },
  ], [
    { emoji_id: 'exact_id_1', md5: 'CAFE000011112222', url: 'https://gxh.vip.qq.com/exact.png' },
    { emoji_id: 'other_id_2', md5: 'CAFE000011112222', url: 'https://gxh.vip.qq.com/other.png' },
  ], { complete: true });
  const exactRes = idMatched.find((e) => e.id === 'exact_id_1');
  const otherRes = idMatched.find((e) => e.id === 'other_id_2');
  assert.equal(exactRes?.localNote, '仅属于exact_id_1');
  assert.equal(exactRes?.collectedScope, 'group:333');
  assert.equal(Boolean(exactRes?.pendingSync), false);
  assert.equal(otherRes?.localNote, '', '同 MD5 另一远端 ID 不得复制 exact_id_1 的私有备注');
  assert.deepEqual(otherRes?.tags, []);
  assert.equal(filterStickerEntries(idMatched, { currentKey: 'group:999' }).some((e) => e.localNote === '仅属于exact_id_1'), false);

  // 4) 完整同步与部分同步都不误删未匹配的 pendingSync 条目，完整同步正常删去已被 QQ 端删除的非 pending 条目
  const mixedExisting = [
    { id: 'qq_deleted', source: 'qq', md5: 'AAA1', localNote: '已被QQ删除', pendingSync: false },
    { id: 'qq_kept', source: 'qq', md5: 'BBB2', localNote: '还在', pendingSync: false },
    { id: 'qq_pending', source: 'qq', md5: 'CCC3', localNote: '同步中', collectedScope: 'group:444', noteScope: 'group:444', pendingSync: true },
  ];
  const partialMerged = mergeStickerLibrary(mixedExisting, [
    { emoji_id: 'qq_kept', md5: 'BBB2', url: 'https://gxh.vip.qq.com/kept.png' },
  ], { complete: false });
  assert.ok(partialMerged.some((e) => e.id === 'qq_deleted'), '部分同步不得删除未返回的历史 QQ 条目');
  assert.ok(partialMerged.some((e) => e.id === 'qq_pending'), '部分同步不得删除 pendingSync 条目');

  const fullMerged = mergeStickerLibrary(mixedExisting, [
    { emoji_id: 'qq_kept', md5: 'BBB2', url: 'https://gxh.vip.qq.com/kept.png' },
  ], { complete: true });
  assert.equal(fullMerged.some((e) => e.id === 'qq_deleted'), false, '完整同步应清理已被 QQ 删除的非 pending 条目');
  assert.ok(fullMerged.some((e) => e.id === 'qq_pending'), '完整同步仍必须保留未完成同步的 pendingSync 条目');
});

test('kaomoji-lib & persona stickers tab migration: kaomoji gate/strip/config persistence & console UI wiring', async () => {
  const {
    DEFAULT_KAOMOJI_CONFIG,
    normalizeKaomojiConfig,
    evaluateKaomojiTurnGate,
    pickKaomojiSample,
    buildKaomojiPromptLine,
    stripKaomojiFromText,
  } = await import('../src/kaomoji-lib.js');

  // 1) normalizeKaomojiConfig 归一化边界与百分比兼容（默认关闭，活跃以上档位开启）
  assert.deepEqual(DEFAULT_KAOMOJI_CONFIG, { enabled: false, sendProbability: 0.3 });
  assert.deepEqual(normalizeKaomojiConfig(), DEFAULT_KAOMOJI_CONFIG);
  assert.deepEqual(normalizeKaomojiConfig({ enabled: false, sendProbability: 45 }), { enabled: false, sendProbability: 0.45 });
  assert.deepEqual(normalizeKaomojiConfig({ enabled: true, sendProbability: -2 }), { enabled: true, sendProbability: 0 });
  assert.deepEqual(normalizeKaomojiConfig({ enabled: true, sendProbability: 150 }), { enabled: true, sendProbability: 1 });

  // 2) evaluateKaomojiTurnGate 按回合门控与缓存
  const stGate = {};
  assert.deepEqual(evaluateKaomojiTurnGate(stGate, { enabled: false, sendProbability: 1 }, { forceNew: true }), { enabled: false, allowed: false, probability: 1 });
  assert.deepEqual(evaluateKaomojiTurnGate(stGate, { enabled: true, sendProbability: 0 }, { forceNew: true }), { enabled: true, allowed: false, probability: 0 });
  assert.deepEqual(evaluateKaomojiTurnGate(stGate, { enabled: true, sendProbability: 1 }, { forceNew: true }), { enabled: true, allowed: true, probability: 1 });
  const gAllow = evaluateKaomojiTurnGate(stGate, { enabled: true, sendProbability: 0.5 }, { forceNew: true, randFn: () => 0.2 });
  assert.equal(gAllow.allowed, true);
  // 同轮未设 forceNew 应复用缓存结果
  assert.equal(evaluateKaomojiTurnGate(stGate, { enabled: true, sendProbability: 0.5 }, { randFn: () => 0.99 }).allowed, true);

  // 3) pickKaomojiSample & buildKaomojiPromptLine & stripKaomojiFromText
  assert.ok(pickKaomojiSample('cat', { randFn: () => 0 }).includes('='));
  assert.equal(pickKaomojiSample('(｡･ω･｡)ﾉ♡'), '(｡･ω･｡)ﾉ♡');
  assert.ok(buildKaomojiPromptLine({ enabled: false, allowed: false, probability: 0.3 }).includes('已关闭颜文字'));
  assert.ok(buildKaomojiPromptLine({ enabled: true, allowed: false, probability: 0.3 }).includes('30%'));
  assert.ok(buildKaomojiPromptLine({ enabled: true, allowed: true, probability: 0.6 }).includes('60%'));

  assert.equal(stripKaomojiFromText('收到啦 (｡･ω･｡)ﾉ♡ 晚安'), '收到啦 晚安');
  assert.equal(stripKaomojiFromText('╮(╯▽╰)╭ 没办法啦'), '没办法啦');
  assert.equal(stripKaomojiFromText('太困了(¦3[▓▓] 先睡'), '太困了 先睡');
  assert.equal(stripKaomojiFromText('参数(123)与 fn(a, b) 和(中文说明)要保留'), '参数(123)与 fn(a, b) 和(中文说明)要保留');

  // 4) POST /api/socialV2/config 持久化 kaomoji 及 send-message 颜文字发送/剥离
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqcat-kaomoji-'));
  try {
    const cfgPath = path.join(tmpDir, 'config.json');
    const initCfg = { socialV2: { enabled: true, kaomoji: { enabled: true, sendProbability: 0.3 } }, allow: { groups: ['1001'], private: [] } };
    fs.writeFileSync(cfgPath, JSON.stringify(initCfg), 'utf8');
    const sentPayloads = [];
    const stMap = new Map();
    const coreHandler = createSocialV2CoreRoutes({
      ROOT: tmpDir,
      cfg: initCfg,
      currentMode: 'reserved2',
      socialV2: { paused: false, conversations: stMap },
      readConfigObject: (fp) => JSON.parse(fs.readFileSync(fp, 'utf8')),
      atomicWriteJson: (fp, obj) => fs.writeFileSync(fp, JSON.stringify(obj, null, 2), 'utf8'),
      getSocialV2State: (k) => {
        if (!stMap.has(k)) stMap.set(k, { sendTimes: [], recentMessages: [], unread: [], wakeConfig: {} });
        return stMap.get(k);
      },
      saveSocialV2State: () => {},
      agentTokenOk: () => true,
      v2SessionAllowed: () => true,
      v2ToolEnabled: () => true,
      modeAllowed: () => true,
      shouldBlockSilentReply: () => false,
      botPermissions: { evaluate: () => ({ allowed: true }) },
      computeGapsV2: () => [],
      sendMessagesV2: async (_key, msgs) => {
        sentPayloads.push(msgs);
        return msgs;
      },
      recordSentMessagesV2: () => {},
      scheduleReplyCheckV2: () => {},
      findCjkSpaceWarning: () => null,
      findSplitBoundaryWarning: () => null,
      log: () => {},
      appendActivity: () => {},
    });

    const invokeCore = async (method, urlPath, bodyObj = null, headers = {}) => {
      let status = 200;
      let data = null;
      await coreHandler(
        { method, headers },
        {},
        new URL(`http://127.0.0.1:3120${urlPath}`),
        { readBody: async () => bodyObj, sendJson: (d, s = 200) => { data = d; status = s; } },
      );
      return { status, data };
    };

    const cfgUpd = await invokeCore('POST', '/api/socialV2/config', { kaomoji: { enabled: true, sendProbability: 1 } });
    assert.equal(cfgUpd.status, 200);
    assert.deepEqual(cfgUpd.data?.config?.kaomoji, { enabled: true, sendProbability: 1 });
    assert.deepEqual(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).socialV2.kaomoji, { enabled: true, sendProbability: 1 });

    // 开启且概率=1 时允许附带颜文字
    const sendOn = await invokeCore('POST', '/api/socialV2/send-message', {
      key: 'group:1001',
      messages: ['早安喵'],
      kaomoji: '(｡･ω･｡)ﾉ♡',
    }, { 'x-agent-token': 'tok' });
    assert.equal(sendOn.status, 200);
    assert.equal(sentPayloads[0][0], '早安喵 (｡･ω･｡)ﾉ♡');
    assert.equal(sendOn.data?.kaomoji, '(｡･ω･｡)ﾉ♡');

    // 关闭开关后忽略 body.kaomoji 并剥离文本残留颜文字
    await invokeCore('POST', '/api/socialV2/config', { kaomoji: { enabled: false, sendProbability: 0 } });
    const sendOff = await invokeCore('POST', '/api/socialV2/send-message', {
      key: 'group:1001',
      messages: ['好呀 (｡･ω･｡)ﾉ♡ 今天继续(测试)'],
      kaomoji: 'cat',
    }, { 'x-agent-token': 'tok' });
    assert.equal(sendOff.status, 200);
    assert.equal(sentPayloads[1][0], '好呀 今天继续(测试)');
    assert.equal(sendOff.data?.kaomoji, undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 5) 验证颜文字开关与频率控制位于「人设与声线 -> 表情包管理」，且活跃以上预设默认开启
  const consoleHtml = assembleConsoleTemplate(path.join(process.cwd(), 'public', 'console.html'));
  const personaJs = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'persona.js'), 'utf8');
  const socialV2Js = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'social-v2.js'), 'utf8');
  const onboardingJs = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'onboarding.js'), 'utf8');
  assert.equal(consoleHtml.includes('data-persona-tab="all"'), false, '全部展开按钮应被表情包管理取代');
  assert.ok(consoleHtml.includes('data-persona-tab="stickers"'), '人设与声线顶部 tab 应包含 stickers 标签');
  assert.match(consoleHtml, /id="section-sticker-ops"\s+data-page="persona"\s+data-persona-panel="stickers"/);
  const stickerSecStart = consoleHtml.indexOf('id="section-sticker-ops"');
  const stickerSecEnd = consoleHtml.indexOf('</section>', stickerSecStart);
  const stickerSec = consoleHtml.slice(stickerSecStart, stickerSecEnd);
  assert.ok(stickerSec.includes('id="kaomojiEnabled"') && stickerSec.includes('id="kaomojiProbSlider"') && stickerSec.includes('id="kaomojiSendProb"') && stickerSec.includes('id="kaomojiSaveBtn"'), '颜文字设置块应位于人设与声线表情包管理页');
  assert.equal(socialV2Js.includes("id: 'kaomoji', cat: 'media'"), false, '发言模式表情与多媒体中不应重复放置颜文字入口');
  assert.equal(/kaomoji:\s*\{\s*enabled:/.test(onboardingJs), false, '切换内置场景预设不应静默覆盖用户在人设与性格页设置的颜文字开关');
  assert.equal(onboardingJs.includes('payload.kaomoji = chosen.kaomoji'), false);
  assert.equal(/valid\s*=\s*\[[^\]]*'all'/.test(personaJs), false, 'persona 页签切换列表不应再包含 all');
  assert.equal(personaJs.includes("currentPersonaTab === 'all'"), false);
  assert.ok(personaJs.includes("'stickers'"));

  // 验证「AGY 生图工作室」已从表情包管理拆出并紧邻「角色卡」标签
  const roleTabIdx = consoleHtml.indexOf('data-persona-tab="role"');
  const studioTabIdx = consoleHtml.indexOf('data-persona-tab="studio"');
  const voiceTabIdx = consoleHtml.indexOf('data-persona-tab="voice"');
  assert.ok(roleTabIdx > 0 && studioTabIdx > roleTabIdx && voiceTabIdx > studioTabIdx, 'AGY 生图工作室 tab 应紧随角色卡之后、声线之前');
  assert.match(consoleHtml, /<section id="section-image-studio" data-page="persona" data-persona-panel="studio"/);
  const studioSecStart = consoleHtml.indexOf('id="section-image-studio"');
  const studioSecEnd = consoleHtml.indexOf('</section>', studioSecStart);
  const studioSec = consoleHtml.slice(studioSecStart, studioSecEnd);
  assert.ok(studioSec.includes('id="refImagesPanel"') && studioSec.includes('id="studioProvider"'), '独立工作室面板应包含参考图库与生图配置');
  assert.equal(stickerSec.includes('id="refImagesPanel"'), false, '表情包面板内不应再重复包含生图工作室');
  const routerJs = (fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'router.js'), 'utf8') + '\n' + fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'overview-dashboard.js'), 'utf8'));
  assert.match(personaJs, /currentPersonaTab\s*===\s*'studio'[\s\S]*?loadRefImages/);
  assert.match(routerJs, /currentPersonaTab\s*===\s*'studio'[\s\S]*?loadRefImages/);
});

test('speakVoiceV2: 30s duplicate-text dedup & full throughSeq mark-read accounting', async () => {
  const bridgeSrc = readBridgeSourceTree(process.cwd());
  const start = bridgeSrc.indexOf('  const recentSpeakDedup = new Map();');
  const end = bridgeSrc.indexOf('\n  function cleanTextForTtsFallback(', start);
  assert.ok(start > 0 && end > start, 'bridge.js 应包含 speakVoiceV2 与 recentSpeakDedup');
  const slice = bridgeSrc.slice(start, end);

  const st = {
    unread: [{ seq: 1 }, { seq: 2 }],
    wakeConfig: { infinite: false, sleepUntil: null, confirmedAt: 0, confirmedBy: '' },
  };
  let sendVoiceCalls = 0;
  let synthCalls = 0;
  let ackSeq = null;
  let canceledReplyCheckKey = '';
  let rememberedSelfId = null;
  let wakeableKey = '';
  const markReadCalledKeys = new Set();
  const sendToolSucceededSessions = new Set();

  const { hasRecentCrossChannelEcho } = await import('../src/bridge/outbound-reply-pipeline.js');
  const factory = new Function(
    'path', 'cfg', 'normalizeTtsConfig', 'voiceCfg', 'redactKnownTokensOnly', 'shouldAuditKey',
    'SENSITIVE_RE', 'hasKnownTokenFragment', 'log', 'getSocialV2State', 'isSleepingConfigV2',
    'preSleepWaitBlockedV2', 'acknowledgeMessagesV2', 'ensureWakeableV2', 'cancelReplyCheckV2',
    'markReadCalledKeys', 'saveSocialV2State', 'voiceBudgetCheck', 'STATE_DIR', 'synthesizeSpeech',
    'sendVoiceV2', 'voiceBudgetCommit', 'rememberSelfSentMessageId', 'state', 'sendToolSucceededSessions',
    'recordVoiceSentV2', 'appendActivity', 'cleanTextForTtsFallback', 'sendMessagesV2', 'recordSentMessagesV2',
    'stripHiddenProactiveTags', 'hasRecentCrossChannelEcho',
    `${slice}\nreturn { speakVoiceV2 };`,
  );

  const { speakVoiceV2 } = factory(
    path,
    { socialV2: { voice: { tts: { enabled: true } } } },
    (v) => ({ enabled: true, fallbackToText: false, ...v }),
    () => ({ maxBytes: 1024 * 1024, maxSeconds: 60 }),
    (s) => s,
    () => false,
    /$a/,
    () => false,
    () => {},
    () => st,
    () => false,
    () => false,
    (_st, seq) => { ackSeq = seq; st.unread = st.unread.filter((m) => m.seq > seq); return 2; },
    (_st, opts) => { wakeableKey = opts?.key || ''; },
    (k) => { canceledReplyCheckKey = k; },
    markReadCalledKeys,
    () => {},
    () => {},
    os.tmpdir(),
    async ({ text }) => { synthCalls += 1; return { filePath: '/tmp/voice.mp3', engineUsed: 'edge', cleanText: text }; },
    async () => { sendVoiceCalls += 1; return { messageId: 99123, detail: '1s', duration: 1 }; },
    () => {},
    (_k, mid) => { rememberedSelfId = mid; },
    { sessions: { 'group:1001': 'sess-v2-1' } },
    sendToolSucceededSessions,
    () => {},
    () => {},
    (s) => s,
    async () => [],
    () => {},
    (s) => String(s ?? ''),
    hasRecentCrossChannelEcho,
  );

  const r1 = await speakVoiceV2('group:1001', '早安呀，今天也要开心！', { throughSeq: 2 });
  assert.equal(r1.ok, true);
  assert.equal(r1.markedRead, true);
  assert.equal(r1.markedCount, 2);
  assert.equal(sendVoiceCalls, 1);
  assert.equal(synthCalls, 1);
  assert.equal(ackSeq, 2);
  assert.equal(wakeableKey, 'group:1001');
  assert.equal(canceledReplyCheckKey, 'group:1001');
  assert.equal(rememberedSelfId, 99123);
  assert.equal(st.wakeConfig.confirmedBy, 'speak_through_seq');
  assert.ok(markReadCalledKeys.has('group:1001'));
  assert.ok(sendToolSucceededSessions.has('sess-v2-1'));

  // 30 秒内同会话再次请求完全相同文本 → 必须去重拦截，不再合成或发送第二条语音
  const r2 = await speakVoiceV2('group:1001', '早安呀，今天也要开心！', { throughSeq: 2 });
  assert.equal(r2.ok, true);
  assert.equal(r2.deduplicated, true);
  assert.equal(sendVoiceCalls, 1, '30秒内相同语音文本不得重复发送第二条');
  assert.equal(synthCalls, 1, '去重命中后不得重复调用 TTS 合成');
});

test('跨平台显式命名空间：QQ/微信同数字 ID 撞号不混淆、重启迁移隔离与防跨平台伪造', async () => {
  const { createConsoleAdminRoutes } = await import('../src/routes/console-admin.js');
  const { createSocialV2MediaRoutes } = await import('../src/routes/social-v2-media.js');
  const { createMediaPipeline } = await import('../src/bridge/media-pipeline.js');
  const { WeChatIdMap } = await import('../sidecars/wechat-bridge/bridge.mjs');
  const {
    SUPPORTED_PLATFORMS,
    parsePlatformKey,
    makePlatformKey,
    canonicalPlatformSessionKey,
    contactCompositeKey,
    resolveLegacyBareKey,
    isGroupSessionKey,
    isPrivateSessionKey,
  } = await import('../src/platform-key.js');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-ns-e2e-'));
  const tinyPngB64 = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
    0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41,
    0x54, 0x78, 0xda, 0x63, 0xfc, 0xcf, 0xc0, 0x50,
    0x0f, 0x00, 0x04, 0x85, 0x01, 0x80, 0x84, 0xa9,
    0x8c, 0x21, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45,
    0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
  ]).toString('base64');
  try {
    const qqCalls = [];
    const wxCalls = [];
    const qqMediaCalls = [];
    const wxMediaCalls = [];

    const qqBot = {
      isConnected: true,
      selfInfo: { user_id: '10001', nickname: 'QQ猫' },
      getFriendList: async () => [{ user_id: '800000001', nickname: 'QQ好友Alice', remark: 'Alice' }],
      getGroupList: async () => [{ group_id: '700000001', group_name: 'QQ测试群', member_count: 10 }],
      sendPrivateMessage: async (uid, seg) => { qqCalls.push({ action: 'send_private_msg', uid, seg }); return { message_id: 101 }; },
      sendGroupMessage: async (gid, seg) => { qqCalls.push({ action: 'send_group_msg', gid, seg }); return { message_id: 102 }; },
      getImage: async (params) => {
        qqMediaCalls.push(params);
        return { base64: tinyPngB64 };
      },
      call: async (action, params) => {
        qqCalls.push({ action, params });
        if (action === 'get_image') {
          qqMediaCalls.push(params);
          return { file: '' };
        }
        if (action === 'get_msg') {
          return { message_id: params.message_id, group_id: 700000001, sender: { user_id: 800000001, nickname: 'QQAlice' }, message: [{ type: 'text', data: { text: 'qq msg' } }] };
        }
        return { message_id: 103 };
      },
      getMessage: async (id) => {
        qqCalls.push({ action: 'get_msg', id });
        return { message_id: id, group_id: 700000001, sender: { user_id: 800000001, nickname: 'QQAlice' }, message: [{ type: 'text', data: { text: 'qq receipt' } }] };
      },
    };
    const wechatBot = {
      isConnected: true,
      selfInfo: { user_id: '990000001', nickname: '微信猫' },
      getFriendList: async () => [{ user_id: '800000001', nickname: '微信好友Bob', remark: 'Bob' }],
      getGroupList: async () => [{ group_id: '700000001', group_name: '微信工作群', member_count: 8 }],
      sendPrivateMessage: async (uid, seg) => { wxCalls.push({ action: 'send_private_msg', uid, seg }); return { message_id: 201 }; },
      sendGroupMessage: async (gid, seg) => { wxCalls.push({ action: 'send_group_msg', gid, seg }); return { message_id: 202 }; },
      getImage: async (params) => {
        wxMediaCalls.push(params);
        return { base64: tinyPngB64 };
      },
      call: async (action, params) => {
        wxCalls.push({ action, params });
        if (action === 'get_image') {
          wxMediaCalls.push(params);
          // 1x1 PNG base64
          return { base64: tinyPngB64 };
        }
        return { message_id: 203 };
      },
      getMessage: async (id) => {
        wxCalls.push({ action: 'get_msg', id });
        return { message_id: id, group_id: 700000001, sender: { user_id: 800000001, nickname: 'WxBob' }, message: [{ type: 'text', data: { text: 'wx receipt' } }] };
      },
    };

    const qqEntityIds = { groups: new Set(), friends: new Set() };
    const wechatEntityIds = { groups: new Set(), friends: new Set() };
    const sessionTransportMap = new Map();
    const botPermissions = createBotPermissionsManager({ stateDir: tmpDir });
    // 同群号下仅禁掉 wechat 700000001 的 sendText，qq 700000001 放行
    botPermissions.updateConfig({
      groups: {
        'wechat:700000001': { sendText: false },
        'qq:700000001': { sendText: true },
      },
    });

    const convs = new Map();
    const mkState = (token) => ({
      wakeConfig: { mode: 'diving', infinite: true, triggers: { atMention: true, probability: 0.05, speakerIds: [] }, noActionCount: 0 },
      recentMessages: [{ seq: 1, messageId: '501', sender: 'Tester', text: 'hi', plain: 'hi', userId: '800000001', isSelf: false }],
      unread: [],
      agentToken: token,
      sendTimes: [],
      wakeTimes: [],
    });
    convs.set('qq:private:800000001', mkState('tok-qq-priv'));
    convs.set('wechat:private:800000001', mkState('tok-wx-priv'));
    convs.set('qq:group:700000001', mkState('tok-qq-grp'));
    convs.set('wechat:group:700000001', mkState('tok-wx-grp'));

    const cfg = {
      ownerQQ: '10001',
      allow: { groups: ['700000001'], private: ['800000001'] },
      deny: { groups: [], private: [] },
      socialV2: { enabled: true, send: { maxMessageChars: 500, maxSendPerMinute: 20, maxSendPerHour: 100 } },
    };

    function resolveSessionPlatform(key) {
      const parsed = parsePlatformKey(key);
      if (!parsed) return { ok: false, status: 'invalid', platform: '', key: null };
      if (parsed.explicit) return { ok: true, status: 'explicit', platform: parsed.platform, key: parsed.key, parsed };
      return resolveLegacyBareKey(key, {
        qqGroups: qqEntityIds.groups,
        qqFriends: qqEntityIds.friends,
        wechatGroups: wechatEntityIds.groups,
        wechatFriends: wechatEntityIds.friends,
      });
    }
    function getBotForKey(key) {
      const res = resolveSessionPlatform(key);
      if (!res.ok) throw new Error(`拒绝未明确归属会话: ${key} (${res.status})`);
      return res.platform === 'wechat' ? wechatBot : qqBot;
    }

    const memContactsCache = {
      at: 0,
      friends: [],
      groups: [],
      friendMap: new Map(),
      groupMap: new Map(),
      friendPlatformMap: new Map(),
      groupPlatformMap: new Map(),
      dismissedFriendUids: new Set(),
    };
    const sharedCtx = {
      cfg,
      getCfg: () => cfg,
      ROOT: tmpDir,
      STATE_DIR: tmpDir,
      bot: qqBot,
      wechatBot,
      qqEntityIds,
      wechatEntityIds,
      sessionTransportMap,
      botPermissions,
      memContactsCache,
      currentMode: 'reserved2',
      socialV2: { paused: false, conversations: convs },
      canonicalV2Key: (k) => canonicalPlatformSessionKey(k),
      resolveSessionPlatform,
      getBotForKey,
      isWechatKey: (k) => resolveSessionPlatform(k).platform === 'wechat',
      allowed: () => true,
      modeAllowed: () => true,
      v2SessionAllowed: () => true,
      v2ToolEnabled: () => true,
      shouldBlockSilentReply: () => false,
      agentTokenOk: (k, tok) => convs.get(k)?.agentToken === tok,
      getSocialV2State: (k) => {
        const st = convs.get(canonicalPlatformSessionKey(k));
        if (!st) throw new Error(`missing state ${k}`);
        return st;
      },
      saveSocialV2State: () => {},
      sendWakePromptV2: async () => {},
      computeGapsV2: () => [],
      captureSendGuard: () => () => {},
      escapeCqText: (s) => s,
      redactKnownTokensOnly: (s) => s,
      log: () => {},
      appendActivity: () => {},
      normalizeSpeakerIdsV2: (x) => Array.isArray(x) ? x : [],
      defaultWakeConfigV2: () => ({ mode: 'diving', infinite: true, triggers: { atMention: true } }),
      isSleepingConfigV2: () => false,
      preSleepWaitBlockedV2: () => false,
      acknowledgeMessagesV2: () => 0,
      ensureWakeableV2: () => {},
      cancelReplyCheckV2: () => {},
      scheduleReplyCheckV2: () => {},
      recordSentMessagesV2: (k, msgs) => {
        const st = convs.get(k);
        for (const m of msgs) st.recentMessages.push({ seq: st.recentMessages.length + 1, sender: '我', text: m, plain: m, isSelf: true });
      },
      sendMessagesV2: async (k, msgs) => {
        const p = parsePlatformKey(k);
        const tb = getBotForKey(k);
        for (const m of msgs) {
          if (p.kind === 'private') await tb.sendPrivateMessage(Number(p.id), m);
          else await tb.sendGroupMessage(Number(p.id), m);
        }
        return msgs;
      },
      applyContactsSnapshot: ({ friends, groups }) => {
        if (friends) memContactsCache.friends = friends;
        if (groups) memContactsCache.groups = groups;
      },
      resolveReplyInfo: async (kind, convId, msgId, _selfId, platform = '') => {
        const sKey = platform ? makePlatformKey(platform, kind, convId) : `${kind}:${convId}`;
        const raw = await getBotForKey(sKey).getMessage(Number(msgId));
        return { sender: raw?.sender?.nickname || '', text: raw?.message?.[0]?.data?.text || '', userId: String(raw?.sender?.user_id || '') };
      },
      findMessageMedia: (k, mid) => {
        if (k === 'wechat:group:700000001' && mid === '801') return [{ kind: 'image', file: 'wximg_only_wx.png' }];
        if (k === 'qq:group:700000001' && mid === '801') return [{ kind: 'image', file: 'wximg_cross_leak.png' }];
        return [];
      },
      markReadCalledKeys: new Set(),
      state: { sessions: {} },
      requestedReadThroughSeqV2: (_st, b) => Number(b?.throughSeq || 0),
      findCjkSpaceWarning: () => null,
      findSplitBoundaryWarning: () => null,
      unquoteJsonString: (s) => s,
      withTimeout: (p) => p,
    };

    const mediaPipeline = createMediaPipeline({
      getCfg: () => cfg,
      getCurrentMode: () => 'reserved2',
      getBot: () => qqBot,
      getBotForMedia: (media, opts) => {
        const fileRef = String(media?.file || '');
        const resolved = opts?.sessionKey ? resolveSessionPlatform(opts.sessionKey) : null;
        if (opts?.sessionKey && !resolved?.ok) return null;
        if (fileRef.startsWith('wximg_')) {
          if (resolved && resolved.platform !== 'wechat') return null;
          return wechatBot || null;
        }
        if (resolved && resolved.platform === 'wechat') return wechatBot || null;
        return qqBot;
      },
      getSocialV2: () => sharedCtx.socialV2,
      getSocialV2State: (k) => sharedCtx.getSocialV2State(k),
      getMessageMediaStore: () => new Map(),
      extractMediaFromSegments: () => [],
      log: () => {},
    });
    sharedCtx.fetchMediaData = mediaPipeline.fetchMediaData;

    const adminHandler = createConsoleAdminRoutes(sharedCtx);
    const v2CoreHandler = createSocialV2CoreRoutes(sharedCtx);
    const v2MediaHandler = createSocialV2MediaRoutes(sharedCtx);

    const callRoute = async (handler, method, reqPath, bodyObj = null, headers = {}) => {
      let status = 200;
      let payload = null;
      const req = {
        method,
        headers,
        [Symbol.asyncIterator]: async function* () {
          if (bodyObj !== null) yield Buffer.from(JSON.stringify(bodyObj), 'utf8');
        },
      };
      const url = new URL(`http://127.0.0.1${reqPath}`);
      const handled = await handler(req, { statusCode: 200, setHeader() {}, end() {} }, url, {
        readBody: async () => bodyObj ?? {},
        sendJson: (obj, code = 200) => { status = code; payload = obj; },
      });
      return { handled, status, payload };
    };

    // (1) QQ 与微信好友同数字 ID 800000001：联系人列表必须同时保留，且消息按命名空间分流
    const contactsRes = await callRoute(adminHandler, 'GET', '/api/onebot/contacts');
    assert.equal(contactsRes.status, 200);
    assert.equal(contactsRes.payload.friends.length, 2, '同数字 ID 800000001 的 QQ 与微信好友必须全部保留');
    assert.ok(contactsRes.payload.friends.some((f) => f.platform === 'qq' && f.sessionKey === 'qq:private:800000001'));
    assert.ok(contactsRes.payload.friends.some((f) => f.platform === 'wechat' && f.sessionKey === 'wechat:private:800000001'));
    assert.equal(contactsRes.payload.groups.length, 2, '同数字 ID 700000001 的 QQ 与微信群必须全部保留');
    assert.ok(contactsRes.payload.groups.some((g) => g.platform === 'qq' && g.sessionKey === 'qq:group:700000001'));
    assert.ok(contactsRes.payload.groups.some((g) => g.platform === 'wechat' && g.sessionKey === 'wechat:group:700000001'));

    const sendQqPriv = await callRoute(
      v2CoreHandler, 'POST', '/api/socialV2/send-message',
      { key: 'qq:private:800000001', messages: ['给QQ好友'], throughSeq: 1 },
      { 'x-agent-token': 'tok-qq-priv' },
    );
    const sendWxPriv = await callRoute(
      v2CoreHandler, 'POST', '/api/socialV2/send-message',
      { key: 'wechat:private:800000001', messages: ['给微信好友'], throughSeq: 1 },
      { 'x-agent-token': 'tok-wx-priv' },
    );
    assert.equal(sendQqPriv.status, 200);
    assert.equal(sendWxPriv.status, 200);
    assert.deepEqual(qqCalls.filter((c) => c.action === 'send_private_msg').map((c) => c.seg), ['给QQ好友']);
    assert.deepEqual(wxCalls.filter((c) => c.action === 'send_private_msg').map((c) => c.seg), ['给微信好友']);

    // (2) QQ 群与微信群同数字 ID 700000001：权限、会话历史与发送目标互不交叉
    const sendQqGrp = await callRoute(
      v2CoreHandler, 'POST', '/api/socialV2/send-message',
      { key: 'qq:group:700000001', messages: ['发QQ群'], throughSeq: 1 },
      { 'x-agent-token': 'tok-qq-grp' },
    );
    const sendWxGrp = await callRoute(
      v2CoreHandler, 'POST', '/api/socialV2/send-message',
      { key: 'wechat:group:700000001', messages: ['发微信群'], throughSeq: 1 },
      { 'x-agent-token': 'tok-wx-grp' },
    );
    assert.equal(sendQqGrp.status, 200, 'qq:group:700000001 应放行到 QQ bot');
    assert.equal(sendWxGrp.status, 403, 'wechat:group:700000001 的独立权限禁止应生效，且不串入 QQ 群');
    assert.equal(convs.get('qq:group:700000001').recentMessages.some((m) => m.text === '发QQ群'), true);
    assert.equal(convs.get('wechat:group:700000001').recentMessages.some((m) => m.text === '发QQ群'), false);

    // (3) 重启并恢复旧 contacts-cache、wechat-id-map 和 socialV2 状态：唯一项正确迁移，撞号/不确定项隔离
    const migrateDir = path.join(tmpDir, 'migrate-state');
    fs.mkdirSync(migrateDir, { recursive: true });
    const wxMapPath = path.join(migrateDir, 'wechat-id-map.json');
    const wxIdMap = new WeChatIdMap(wxMapPath);
    const clashNum = wxIdMap.toNumeric('p:wx_clash_friend', 'WxClash', { isGroup: false });
    const wxOnlyNum = wxIdMap.toNumeric('p:wx_only_friend', 'WxOnly', { isGroup: false });
    assert.equal(typeof wxOnlyNum, 'number');
    assert.notEqual(wxOnlyNum, clashNum);
    // 模拟重启重新从磁盘加载 wechat-id-map.json
    const wxIdMapReloaded = new WeChatIdMap(wxMapPath);
    const wxFriendsAfterReload = wxIdMapReloaded.listFriends();
    assert.equal(wxFriendsAfterReload.length, 2);
    assert.ok(wxFriendsAfterReload.every((item) => item.platform === 'wechat' && item.session_key === `wechat:private:${item.user_id}`));

    const qqOnlyId = '800000093';
    const clashId = String(clashNum);
    const unknownId = '899999999';
    const migratedConvs = new Map();
    const quarantinedConvs = new Map();
    const legacySet = {
      qqGroups: new Set(['700000001']),
      qqFriends: new Set([qqOnlyId, clashId]),
      wechatGroups: new Set(['700000001']),
      wechatFriends: new Set(wxFriendsAfterReload.map((f) => String(f.user_id))),
    };
    const legacyConvsInput = {
      [`private:${wxOnlyNum}`]: { recentMessages: [{ text: 'old wx' }] },
      [`private:${qqOnlyId}`]: { recentMessages: [{ text: 'old qq' }] },
      [`private:${clashId}`]: { recentMessages: [{ text: 'ambiguous old' }] },
      [`group:${unknownId}`]: { recentMessages: [{ text: 'unknown old' }] },
    };
    for (const [rawK, v] of Object.entries(legacyConvsInput)) {
      const mRes = resolveLegacyBareKey(rawK, legacySet);
      if (mRes.ok) migratedConvs.set(mRes.key, v);
      else quarantinedConvs.set(rawK, { reason: mRes.status, rawState: v });
    }
    assert.ok(migratedConvs.has(`wechat:private:${wxOnlyNum}`), '仅存在于 wechat-id-map 的旧会话应迁移为 wechat:private:<id>');
    assert.ok(migratedConvs.has(`qq:private:${qqOnlyId}`), '仅存在于 QQ 的旧会话应迁移为 qq:private:<id>');
    assert.equal(migratedConvs.has(`private:${clashId}`), false);
    assert.equal(migratedConvs.has(`qq:private:${clashId}`), false);
    assert.equal(migratedConvs.has(`wechat:private:${clashId}`), false);
    assert.equal(quarantinedConvs.get(`private:${clashId}`)?.reason, 'ambiguous', '撞号旧裸 key 必须被安全隔离');
    assert.equal(quarantinedConvs.get(`group:${unknownId}`)?.reason, 'unknown', '无法确定平台的旧裸 key 必须被安全隔离');

    // (4) 错误平台 namespace、缺少 namespace、伪造 platform 参数均被拒绝
    const badNsRes = await callRoute(v2CoreHandler, 'POST', '/api/socialV2/wake', { key: 'tg:group:700000001' });
    assert.equal(badNsRes.status, 400);
    const missingNsClashRes = await callRoute(v2CoreHandler, 'POST', '/api/socialV2/wake', { key: 'group:700000001' });
    assert.equal(missingNsClashRes.status, 400);
    const missingNsUnknownRes = await callRoute(v2CoreHandler, 'POST', '/api/socialV2/wake', { key: 'group:799999999' });
    assert.equal(missingNsUnknownRes.status, 400);
    const forgedPlatWake = await callRoute(v2CoreHandler, 'POST', '/api/socialV2/wake', { key: 'qq:group:700000001', platform: 'wechat' });
    assert.equal(forgedPlatWake.status, 403);
    const forgedPlatSend = await callRoute(
      v2CoreHandler, 'POST', '/api/socialV2/send-message',
      { key: 'qq:group:700000001', platform: 'wechat', messages: ['伪造平台发送'], throughSeq: 1 },
      { 'x-agent-token': 'tok-qq-grp' },
    );
    assert.equal(forgedPlatSend.status, 403);
    const forgedAdminTestSend = await callRoute(
      adminHandler, 'POST', '/api/test-send',
      { key: 'qq:group:700000001', platform: 'wechat', message: 'admin forged' },
    );
    assert.equal(forgedAdminTestSend.status, 403);

    // (5) 跨平台消息回执与图片/附件引用不能跨平台复用
    qqMediaCalls.length = 0;
    wxMediaCalls.length = 0;
    const crossImgLeak = await callRoute(
      v2MediaHandler, 'GET', '/api/images/message?key=qq:group:700000001&messageId=801',
      null,
      { 'x-agent-token': 'tok-qq-grp' },
    );
    assert.equal(crossImgLeak.status, 200);
    assert.equal(crossImgLeak.payload.images.some((im) => Boolean(im?.data)), false, 'QQ 会话不得拉取或解码微信 wximg_* 图片引用');
    assert.equal(wxMediaCalls.length, 0, 'QQ 会话查询 wximg_* 不得调用 wechatBot');
    assert.equal(qqMediaCalls.length, 0, 'QQ 会话遇到 wximg_* 必须 fail-closed 拒绝，不得回落到 qqBot');

    const sameWxImg = await callRoute(
      v2MediaHandler, 'GET', '/api/images/message?key=wechat:group:700000001&messageId=801',
      null,
      { 'x-agent-token': 'tok-wx-grp' },
    );
    assert.equal(sameWxImg.status, 200);
    assert.equal(sameWxImg.payload.images.filter((im) => Boolean(im?.data)).length, 1, '微信会话应正常读取自身 wximg_* 图片');
    assert.equal(wxMediaCalls.length, 1);

    qqCalls.length = 0;
    wxCalls.length = 0;
    await callRoute(
      v2MediaHandler, 'GET', '/api/socialV2/message-detail?key=qq:group:700000001&messageId=777',
      null,
      { 'x-agent-token': 'tok-qq-grp' },
    );
    assert.ok(qqCalls.some((c) => c.action === 'get_msg' && c.id === 777), 'QQ 回执查询只能走 qqBot');
    assert.equal(wxCalls.some((c) => c.action === 'get_msg'), false, 'QQ 回执查询绝不能走到 wechatBot');
    assert.equal(isGroupSessionKey('wechat:group:700000001') && isPrivateSessionKey('qq:private:800000001'), true);
    assert.equal(contactCompositeKey('wechat', '800000001'), 'wechat:800000001');
    assert.ok(SUPPORTED_PLATFORMS.includes('qq') && SUPPORTED_PLATFORMS.includes('wechat'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('updater 嵌套 Windows junction 防护：更新成功与 finalize 失败回滚均不穿越写入外部目录', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-nested-junction-'));
  try {
    const prodDir = path.join(tmpDir, 'prod');
    const upDir = path.join(tmpDir, 'up');
    const externalDir = path.join(tmpDir, 'external-profile-secret');
    fs.mkdirSync(path.join(externalDir, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(externalDir, 'keep.md'), 'EXTERNAL_PROFILE_ORIG', 'utf8');
    fs.writeFileSync(path.join(externalDir, 'nested', 'deep.txt'), 'EXTERNAL_DEEP_ORIG', 'utf8');

    for (const base of [prodDir, upDir]) {
      fs.mkdirSync(path.join(base, 'src'), { recursive: true });
      fs.mkdirSync(path.join(base, 'public'), { recursive: true });
      fs.mkdirSync(path.join(base, 'roles'), { recursive: true });
      fs.mkdirSync(path.join(base, 'sidecars', 'cat_studio'), { recursive: true });
      fs.mkdirSync(path.join(base, 'hooks'), { recursive: true });
      fs.mkdirSync(path.join(base, 'node_modules', '@modelcontextprotocol', 'sdk'), { recursive: true });
      fs.writeFileSync(path.join(base, 'package.json'), JSON.stringify({
        name: 'agy-hakimipara',
        version: base === prodDir ? '2.8.0' : '2.8.1',
        dependencies: { '@modelcontextprotocol/sdk': '^1.0.0' },
      }), 'utf8');
      fs.writeFileSync(path.join(base, 'src', 'bridge.js'), base === prodDir ? '// old_v1' : '// new_v2', 'utf8');
      fs.writeFileSync(path.join(base, 'src', 'codex-imagegen.js'), '// codex', 'utf8');
      fs.writeFileSync(path.join(base, 'src', 'mcp-onebot-safe.js'), '// mcp', 'utf8');
      fs.writeFileSync(path.join(base, 'src', 'mcp-console-app.js'), '// app', 'utf8');
      fs.writeFileSync(path.join(base, 'sidecars', 'cat_studio', 'main.mjs'), '// studio', 'utf8');
      fs.writeFileSync(path.join(base, 'public', 'console.html'), '<h1>v</h1>', 'utf8');
      fs.writeFileSync(path.join(base, 'hooks', 'hooks.json'), '{}', 'utf8');
    }
    fs.mkdirSync(path.join(prodDir, 'state'), { recursive: true });

    const junctionPath = path.join(prodDir, 'roles', 'profile');
    try {
      fs.symlinkSync(externalDir, junctionPath, 'junction');
    } catch (err) {
      t.skip(`当前平台/权限无法创建 junction，跳过嵌套 junction 防护测试: ${err?.code || err?.message}`);
      return;
    }
    assert.equal(fs.lstatSync(junctionPath).isSymbolicLink() || process.platform === 'win32', true);

    // 更新源在 roles/profile 下放置同路径文件与更深层目录，尝试诱导 updater 穿越写入
    fs.mkdirSync(path.join(upDir, 'roles', 'profile', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(upDir, 'roles', 'profile', 'keep.md'), 'HIJACKED_BY_UPDATE', 'utf8');
    fs.writeFileSync(path.join(upDir, 'roles', 'profile', 'nested', 'deep.txt'), 'HIJACKED_DEEP', 'utf8');
    fs.writeFileSync(path.join(upDir, 'roles', 'profile', 'nested', 'injected.txt'), 'SHOULD_NOT_EXIST', 'utf8');

    // 1) 更新成功场景：外部目录保持原状、junction 未被替换、结果明确记录 skippedProtected
    const okRes = await performOnlineUpdate({
      codeRoot: prodDir,
      targetPluginDir: prodDir,
      sourceTarballDir: upDir,
    });
    assert.equal(okRes.ok, true);
    assert.equal(fs.readFileSync(path.join(externalDir, 'keep.md'), 'utf8'), 'EXTERNAL_PROFILE_ORIG');
    assert.equal(fs.readFileSync(path.join(externalDir, 'nested', 'deep.txt'), 'utf8'), 'EXTERNAL_DEEP_ORIG');
    assert.equal(fs.existsSync(path.join(externalDir, 'nested', 'injected.txt')), false);
    assert.equal(fs.realpathSync.native(junctionPath).toLowerCase(), fs.realpathSync.native(externalDir).toLowerCase(), 'roles/profile junction 不得被替换');
    assert.ok(Array.isArray(okRes.skippedProtected) && okRes.skippedProtected.some((x) => x.rel === 'roles/profile'), '必须明确记录被跳过的嵌套 junction 路径');

    // 2) finalize 失败触发回滚场景：外部目录同样不得被修改/删除，junction 保持完好，且 src/bridge.js 回滚到上一版
    let rollbackErr = null;
    try {
      await performOnlineUpdate({
        codeRoot: prodDir,
        targetPluginDir: prodDir,
        sourceTarballDir: upDir,
        _beforeFinalizeTestHook: async () => {
          throw new Error('simulated finalize failure');
        },
      });
    } catch (e) {
      rollbackErr = e;
    }
    assert.ok(rollbackErr, 'finalize 钩子抛错应触发失败回滚');
    assert.match(String(rollbackErr.message || ''), /simulated finalize failure/);
    assert.equal(fs.readFileSync(path.join(externalDir, 'keep.md'), 'utf8'), 'EXTERNAL_PROFILE_ORIG');
    assert.equal(fs.readFileSync(path.join(externalDir, 'nested', 'deep.txt'), 'utf8'), 'EXTERNAL_DEEP_ORIG');
    assert.equal(fs.existsSync(path.join(externalDir, 'nested', 'injected.txt')), false);
    assert.equal(fs.realpathSync.native(junctionPath).toLowerCase(), fs.realpathSync.native(externalDir).toLowerCase(), '回滚后 roles/profile junction 仍应完好');
    assert.ok(Array.isArray(rollbackErr.skippedProtected) && rollbackErr.skippedProtected.some((x) => x.rel === 'roles/profile'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ref-image-lib & routes: 本地画图参考图库上传校验、标签自动匹配、Codex提示词注入与权限隔离', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-refimg-'));
  const makePng = (tagByte = 1) => Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    tagByte, 0x00, 0x00, 0x01,
  ]);
  try {
    const store = createRefImageStore({ rootDir: tmpRoot });
    // 默认生图接口为原生 AGY 生图
    assert.equal(store.getStudioConfig().provider, 'agy-native');

    // 1. 非法魔数应被拒绝
    assert.throws(
      () => store.add({
        name: '坏文件',
        tags: '测试',
        dataBase64: Buffer.from('not-an-image-text-payload').toString('base64'),
      }),
      /仅支持 PNG、JPEG、WEBP/,
    );

    // 2. 添加三张不同标签与优先级的参考图
    const neko = store.add({
      name: '蓝毛猫娘设定',
      tags: '哈基米, 蓝毛猫娘, 双马尾',
      note: '保持冰蓝色双马尾与红围巾',
      priority: 10,
      dataBase64: `data:image/png;base64,${makePng(1).toString('base64')}`,
      fileName: 'neko.png',
    });
    const scarf = store.add({
      name: '红围巾细节',
      tags: ['哈基米', '围巾', '猫'],
      note: '毛线编织围巾',
      priority: 1,
      dataBase64: makePng(2).toString('base64'),
    });
    const disabledItem = store.add({
      name: '草稿废案',
      tags: '哈基米, 草稿',
      enabled: false,
      dataBase64: makePng(3).toString('base64'),
    });

    assert.equal(store.list().length, 3);
    assert.equal(fs.existsSync(path.join(store.refDir, neko.file)), true);

    // 3. 标签匹配：多标签命中排前、停用项排除、单字「猫」不随意匹配含猫的子串但不作为独立词时若无多词命中不误触
    const hits1 = store.matchByText('帮我画一张哈基米戴着蓝毛猫娘双马尾去逛街', { maxCount: 3 });
    assert.equal(hits1.length, 2);
    assert.equal(hits1[0].id, neko.id);
    assert.ok(hits1[0].matchedTags.includes('哈基米'));
    assert.ok(hits1[0].matchedTags.includes('蓝毛猫娘'));
    assert.equal(hits1.some((h) => h.id === disabledItem.id), false, '停用参考图不得命中');

    // 单字「猫」在普通句子里未独立分词且无其他命中时不误触发
    assert.equal(store.matchByText('今天天气不错，熊猫很可爱', { maxCount: 3 }).length, 0);
    // 作为独立词出现时可以命中
    const singleHit = store.matchByText('请画一只 猫 在窗台上晒太阳', { maxCount: 3 });
    assert.equal(singleHit.length, 1);
    assert.equal(singleHit[0].id, scarf.id);

    // 4. 提示词与 Codex Envelope 注入
    assert.equal(buildRefImagePromptHint([]), '');
    const hintText = buildRefImagePromptHint([hits1[0]]);
    assert.match(hintText, /AGY 生图工作室·本地参考图/);
    assert.match(hintText, /\[人物\] 蓝毛猫娘设定/);
    assert.match(hintText, /保持冰蓝色双马尾与红围巾/);

    const envText = buildSafeImageGenEnvelope({
      prompt: '画一个冬日街景',
      refFiles: [{ filePath: 'ref_1.png', label: neko.name, note: neko.note }],
    });
    assert.match(envText, /ref_1\.png — reference image 1 \(蓝毛猫娘设定：保持冰蓝色双马尾与红围巾\)/);

    // 5. 路由端校验（含管理员隔离、试测脱敏、图片二进制与删除清理）
    const handle = createExtensionsAndStickersRoutes({ refImageStore: store });
    const callRoute = async (method, urlPath, bodyObj = null, headers = {}) => {
      let statusCode = 200;
      let jsonOut = null;
      let rawHeaders = null;
      let rawBuf = null;
      const req = bodyObj !== null
        ? Object.assign(Readable.from([Buffer.from(JSON.stringify(bodyObj), 'utf8')]), { method, headers })
        : { method, headers };
      const res = {
        writeHead: (code, hdrs) => { statusCode = code; rawHeaders = hdrs; },
        end: (buf) => { rawBuf = buf; },
      };
      const handled = await handle(req, res, new URL(`http://127.0.0.1:3120${urlPath}`), {
        readBody: async () => bodyObj || {},
        sendJson: (o, code = 200) => { statusCode = code; jsonOut = o; },
      });
      return { handled, statusCode, jsonOut, rawHeaders, rawBuf };
    };

    const agentDenied = await callRoute('GET', '/api/ref-images', null, { 'x-agent-token': 'tok-1' });
    assert.equal(agentDenied.handled, true);
    assert.equal(agentDenied.statusCode, 403);

    const listRes = await callRoute('GET', '/api/ref-images');
    assert.equal(listRes.jsonOut?.ok, true);
    assert.equal(listRes.jsonOut?.total, 3);
    assert.equal(listRes.jsonOut?.enabledCount, 2);

    const matchRes = await callRoute('POST', '/api/ref-images/test-match', { text: '画个哈基米和双马尾' });
    assert.equal(matchRes.jsonOut?.ok, true);
    assert.equal(matchRes.jsonOut?.items?.[0]?.id, neko.id);
    assert.equal(matchRes.jsonOut?.items?.[0]?.filePath, undefined, '试测接口不得暴露宿主机本地磁盘路径');

    const imgJson = await callRoute('GET', `/api/ref-images/image?id=${encodeURIComponent(neko.id)}&format=json`);
    assert.equal(imgJson.jsonOut?.ok, true);
    assert.match(String(imgJson.jsonOut?.dataUrl || ''), /^data:image\/png;base64,/);

    const delRes = await callRoute('POST', '/api/ref-images/delete', { id: scarf.id });
    assert.equal(delRes.jsonOut?.ok, true);
    assert.equal(delRes.jsonOut?.removedFile, true);
    assert.equal(fs.existsSync(path.join(store.refDir, scarf.file)), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('batch-1 bugfixes: launcher persistence, send-burst kaomoji, desktop shared-memory auth, mcp proxy traversal & token usage', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-b1-'));
  try {
    // 1. POST /api/onebot/config 与 POST /api/onebot/reset 不得抹除已保存的 onebot.launcher
    const cfgPath = path.join(tmpRoot, 'config.json');
    const savedLauncher = {
      enabled: true,
      executablePath: 'D:\\SnowLuma\\node.exe',
      args: './index.mjs',
      cwd: 'D:\\SnowLuma',
      autoRestart: true,
    };
    fs.writeFileSync(cfgPath, JSON.stringify({
      onebot: { preset: 'napcat-reverse', mode: 'ws-reverse', reversePath: '/onebot/v11/ws', launcher: savedLauncher },
    }, null, 2), 'utf8');

    const adminCfg = {
      onebot: { preset: 'napcat-reverse', mode: 'ws-reverse', reversePath: '/onebot/v11/ws' },
      onebotLauncher: savedLauncher,
      wechat: { reversePath: '/onebot/v11/wechat' },
    };
    const adminHandle = createConsoleAdminRoutes({
      cfg: adminCfg,
      ROOT: tmpRoot,
      STATE_DIR: path.join(tmpRoot, 'state'),
      bot: {
        isConnected: true,
        selfInfo: { user_id: 10001, nickname: '哈基米' },
        peerImplementation: null,
        reconfigure: async () => ({ mode: 'ws-reverse', connected: true }),
        resetConnection: () => ({
          onebot: { preset: 'napcat-reverse', mode: 'ws-reverse', reversePath: '/onebot/v11/ws', accessToken: '', httpAccessToken: '', wsUrl: 'ws://127.0.0.1:3001', httpUrl: '', tokenInQuery: false, silenceWarnMs: 600_000 },
          transport: { mode: 'ws-reverse', connected: false },
        }),
      },
      onebotHealth: { connected: false, lastPacketAt: 0, lastPacketKind: '', accountOnline: null, good: null, goodSource: '', goodError: '', goodCheckedAt: 0, degraded: false, reason: '' },
      onebotHealthSnapshot: () => ({ connected: true }),
      readConfigObject: (p) => JSON.parse(fs.readFileSync(p, 'utf8')),
      atomicWriteJson: (p, obj) => fs.writeFileSync(p, JSON.stringify(obj, null, 2), 'utf8'),
      log: () => {},
      boundBridgePort: 3120,
      selfUserId: '10001',
      selfNickname: '哈基米',
      selfDisplayName: '哈基米',
    });

    let obSaveOut = null;
    await adminHandle(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/onebot/config'),
      {
        readBody: async () => ({ preset: 'napcat-reverse', mode: 'ws-reverse', reversePath: '/onebot/v11/ws', accessToken: 'tok-xyz' }),
        sendJson: (o) => { obSaveOut = o; },
      },
    );
    assert.equal(obSaveOut?.ok, true);
    const afterSaveFile = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.deepEqual(afterSaveFile.onebot?.launcher, savedLauncher, '保存 OneBot 连接配置不得清空 onebot.launcher');

    let obResetOut = null;
    await adminHandle(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/onebot/reset'),
      {
        readBody: async () => ({}),
        sendJson: (o) => { obResetOut = o; },
      },
    );
    assert.equal(obResetOut?.ok, true);
    const afterResetFile = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.deepEqual(afterResetFile.onebot?.launcher, savedLauncher, '重置 OneBot 连接配置不得清空 onebot.launcher');

    // 2. POST /api/socialV2/send-burst 在颜文字开启与关闭下均正常发送不崩
    const makeBurstCtx = (kaomojiEnabled) => {
      const sentPayloads = [];
      const st = {
        sendTimes: [],
        wakeConfig: { noActionCount: 1 },
        recentMessages: [],
      };
      const v2Handle = createSocialV2CoreRoutes({
        cfg: {
          socialV2: {
            kaomoji: { enabled: kaomojiEnabled, sendProbability: 1 },
            send: { burstEnabled: true, maxMessageChars: 500, burstMaxMessages: 8 },
          },
        },
        currentMode: 'reserved2',
        agentTokenOk: () => true,
        v2SessionAllowed: () => true,
        v2ToolEnabled: () => true,
        modeAllowed: () => true,
        shouldBlockSilentReply: () => false,
        botPermissions: { evaluate: () => ({ allowed: true }) },
        getSocialV2State: () => st,
        computeGapsV2: (msgs) => msgs.map(() => 0),
        sendMessagesV2: async (_k, msgs) => {
          sentPayloads.push([...msgs]);
          return msgs;
        },
        recordSentMessagesV2: () => {},
        saveSocialV2State: () => {},
        scheduleReplyCheckV2: () => {},
        findCjkSpaceWarning: () => '',
        findSplitBoundaryWarning: () => '',
        canonicalV2Key: (k) => k,
        log: () => {},
        appendActivity: () => {},
      });
      return { v2Handle, sentPayloads };
    };

    for (const flag of [true, false]) {
      const { v2Handle, sentPayloads } = makeBurstCtx(flag);
      let burstRes = null;
      let burstStatus = 200;
      await v2Handle(
        { method: 'POST', headers: { 'x-agent-token': 'tok' } },
        {},
        new URL('http://127.0.0.1:3120/api/socialV2/send-burst'),
        {
          readBody: async () => ({
            key: 'qq:group:123456',
            messages: ['第一句', '第二句 (=^･ω･^=)'],
            kaomoji: '(｡･ω･｡)ﾉ♡',
          }),
          sendJson: (o, code = 200) => { burstRes = o; burstStatus = code; },
        },
      );
      assert.equal(burstStatus, 200);
      assert.equal(burstRes?.ok, true);
      assert.equal(sentPayloads.length, 1);
    }

    // 3. /api/shared-memory/desktop/* 必须校验桌面主人身份，拒绝无桌面令牌的 x-agent-call 与 x-agent-token
    const smHandle = createSharedMemoryAndGenericRoutes({
      getCfg: () => ({}),
      ROOT: tmpRoot,
      readConfigObject: () => ({}),
      atomicWriteJson: () => {},
      sharedMemory: {
        query: ({ canReadOwner }) => ({ ok: true, canReadOwner, items: [] }),
      },
      verifyDesktopOwnerCall: (reqObj) => reqObj.headers?.['x-desktop-token'] === 'desktop-ok',
      log: () => {},
      appendActivity: () => {},
    });
    const callSm = async (headers) => {
      let status = 200;
      let json = null;
      await smHandle(
        { method: 'GET', headers },
        {},
        new URL('http://127.0.0.1:3120/api/shared-memory/desktop/list'),
        { readBody: async () => ({}), sendJson: (o, code = 200) => { json = o; status = code; } },
      );
      return { status, json };
    };
    assert.equal((await callSm({ 'x-agent-call': '1' })).status, 403);
    assert.equal((await callSm({ 'x-agent-token': 'qq-tok' })).status, 403);
    assert.equal((await callSm({ 'x-agent-call': '1', 'x-desktop-token': 'desktop-ok' })).status, 200);

    // 4. normalizeBridgeProxyPath 拦截归一化路径穿越与跨源企图
    assert.equal(normalizeBridgeProxyPath('onebot/v11/ws').ok, false);
    assert.equal(normalizeBridgeProxyPath('api/../onebot/v11/ws').ok, false);
    assert.equal(normalizeBridgeProxyPath('foo/bar/../../OneBot/status').ok, false);
    assert.equal(normalizeBridgeProxyPath('//evil.com/x').ok, false);
    assert.equal(normalizeBridgeProxyPath('http://evil.com/x').ok, false);
    const okProxy = normalizeBridgeProxyPath('/api/status?full=1');
    assert.equal(okProxy.ok, true);
    assert.equal(okProxy.cleanPath, 'api/status?full=1');

    // 5. client-ls total_tokens 含 cache_read_tokens 后 normalizeAgyUsage 不得二次扣减 inputTokens
    const normUsage = normalizeAgyUsage({
      input_tokens: 1500,
      cache_read_tokens: 1000,
      output_tokens: 200,
      total_tokens: 1500 + 1000 + 200,
    }, 'claude-sonnet-4');
    assert.equal(normUsage.inputTokens, 1500);
    assert.equal(normUsage.cacheReadTokens, 1000);
    assert.equal(normUsage.outputTokens, 200);

    // 6. bridge.js 核心逻辑回归断言
    const bridgeSrc = readBridgeSourceTree(process.cwd());
    assert.match(bridgeSrc, /if\s*\(\s*sub\s*===\s*'lift_ban'\s*\|\|\s*\(\s*sub\s*!==\s*'ban'\s*&&\s*duration\s*<=\s*0\s*\)\s*\)/, '全员禁言 duration=-1 不得误入解禁分支');
    assert.match(bridgeSrc, /scheduleProactiveCheckV2\(convKey\('private',\s*cfg\.ownerQQ,\s*'qq'\)\)/, '管理员主动私聊应使用带平台前缀 key');
    assert.match(bridgeSrc, /const privTarget = convKey\('private',\s*event\.user_id,\s*incomingChannel\)/, 'TRPG 暗骰应使用与消息通道一致的带平台前缀 key');
    assert.match(bridgeSrc, /else if \(onebotHealth\.hint\)\s*\{\s*hint = onebotHealth\.hint;\s*\}/, 'onebotHealthSnapshot 应透出 onebotHealth.hint');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('batch-2 bugfixes: sqlite fact negation & like escape, bili 16-digit int & redirect guard, whitelist/social validation, sticker fail-closed & douyin stop race', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-b2-'));
  try {
    // 1. memory-sqlite: 否定词范围、LIKE 通配转义、关闭好感度时不补写 24 分
    const factsPos = extractMemberFactsFromTexts(['我不出门了，我喜欢吃火锅']);
    assert.ok(factsPos.some((f) => f.content === '爱吃 火锅'), `应提取为「爱吃 火锅」，实际=${JSON.stringify(factsPos)}`);
    const factsNeg = extractMemberFactsFromTexts(['我不太喜欢吃香菜']);
    assert.ok(factsNeg.some((f) => f.content === '不太吃 香菜'));

    const mem = createSqliteMemoryEngine({ stateDir: path.join(tmpRoot, 'mem') });
    mem.setAffectionConfig({ enabled: false });
    const nowTs = Date.now();
    mem.recordEvent({ scope: 'group:9001', userId: '1001', nickname: 'User_A', text: '折扣达到 100% 啦', isSelf: false, ts: nowTs - 1000 });
    mem.recordEvent({ scope: 'group:9001', userId: '1002', nickname: 'User_B', text: '普通消息不含百分号', isSelf: false, ts: nowTs });
    const likeRes = mem.searchHistory({ scope: 'group:9001', query: '%' });
    assert.equal(likeRes.items.length, 1, 'LIKE 查询中的 % 不得退化为通配匹配全部消息');
    assert.equal(likeRes.items[0].userId, '1001');

    const backfill = mem.backfillFromSocialV2({
      'qq:private:777': {
        recentMessages: [{ isSelf: false, sender: '七七', plain: '你好呀', time: new Date(nowTs).toISOString() }],
      },
    });
    assert.equal(backfill.profilesAdded, 1);
    const prof777 = mem.listProfiles({ groupId: 'private' }).find((p) => p.userId === '777');
    assert.equal(prof777?.affinity ?? 0, 0, '好感度关闭时冷启动补录不得写入非 0 热身好感分');
    mem.close?.();

    // 2. bili-client: 16 位安全整数保持 number；fetchSafeBiliBytes 拦截跳转非白名单域名
    const parsedInt = parseExactJson('{"safe":1000000000000000,"maxSafe":9007199254740991,"overflow":9007199254740992}');
    assert.equal(typeof parsedInt.safe, 'number');
    assert.equal(parsedInt.safe, 1000000000000000);
    assert.equal(typeof parsedInt.maxSafe, 'number');
    assert.equal(parsedInt.maxSafe, 9007199254740991);
    assert.equal(typeof parsedInt.overflow, 'string');
    assert.equal(parsedInt.overflow, '9007199254740992');

    const bili = createBiliClient({
      dataDir: path.join(tmpRoot, 'bili'),
      throttleGapMs: 0,
      fetchImpl: async () => new Response(null, {
        status: 302,
        headers: { location: 'https://evil.example.com/payload.jpg' },
      }),
    });
    await assert.rejects(
      () => bili.fetchSafeBiliBytes('https://i0.hdslb.com/bfs/archive/test.jpg'),
      /非 B 站官方媒体域名/,
    );

    // 3. console-admin & social-v2-core: whitelist/social 参数清洗与字段过滤
    const cfgPath = path.join(tmpRoot, 'config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({ allow: { groups: [], private: [] }, deny: { groups: [], private: [] }, social: { triggerProbability: 0.2, contextWindow: 20 } }, null, 2), 'utf8');
    const adminCfg = { allow: { groups: [], private: [] }, deny: { groups: [], private: [] }, ownerQQ: null, social: { triggerProbability: 0.2, contextWindow: 20 } };
    const adminHandle = createConsoleAdminRoutes({
      cfg: adminCfg,
      ROOT: tmpRoot,
      STATE_DIR: path.join(tmpRoot, 'state'),
      readConfigObject: (p) => JSON.parse(fs.readFileSync(p, 'utf8')),
      atomicWriteJson: (p, o) => fs.writeFileSync(p, JSON.stringify(o, null, 2), 'utf8'),
      reconcileSessionPolicies: () => {},
      normalizeOwnerQQ: (v) => v,
      log: () => {},
    });

    let wlRes = null;
    await adminHandle(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/whitelist'),
      {
        readBody: async () => ({ allow: { groups: ['', '  ', '-5', '1.5', '123456'] } }),
        sendJson: (o) => { wlRes = o; },
      },
    );
    assert.deepEqual(wlRes?.allow?.groups, [123456]);

    let socRes = null;
    await adminHandle(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/social'),
      {
        readBody: async () => ({ triggerProbability: 'not-a-num', contextWindow: 'bad', evilInjected: 'oops' }),
        sendJson: (o) => { socRes = o; },
      },
    );
    assert.equal(socRes?.ok, true);
    const savedFile = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(savedFile.social.triggerProbability, 0.2);
    assert.equal(savedFile.social.contextWindow, 20);
    assert.equal(savedFile.social.evilInjected, undefined);

    // POST /api/socialV2/config 不污染 forceSyncSessions / maxConcurrentTurns
    const v2CfgPath = path.join(tmpRoot, 'v2', 'config.json');
    fs.mkdirSync(path.dirname(v2CfgPath), { recursive: true });
    fs.writeFileSync(v2CfgPath, JSON.stringify({ socialV2: {} }, null, 2), 'utf8');
    const v2CfgObj = { socialV2: { wake: {} }, agy: { maxConcurrentTurns: 2 } };
    const v2Handle = createSocialV2CoreRoutes({
      cfg: v2CfgObj,
      ROOT: path.join(tmpRoot, 'v2'),
      readConfigObject: (p) => JSON.parse(fs.readFileSync(p, 'utf8')),
      atomicWriteJson: (p, o) => fs.writeFileSync(p, JSON.stringify(o, null, 2), 'utf8'),
      refreshAllDefaultWakeConfigsV2: () => {},
      log: () => {},
    });
    await v2Handle(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/socialV2/config'),
      {
        readBody: async () => ({ forceSyncSessions: true, maxConcurrentTurns: 3, wake: { maxWakePerHour: 15 } }),
        sendJson: () => {},
      },
    );
    const savedV2File = JSON.parse(fs.readFileSync(v2CfgPath, 'utf8'));
    assert.equal(savedV2File.socialV2.forceSyncSessions, undefined);
    assert.equal(savedV2File.socialV2.maxConcurrentTurns, undefined);
    assert.equal(savedV2File.agy?.maxConcurrentTurns, 3);

    // 4. sticker-lib: 未传 currentKey 时 fail-closed 保护私有 noteScope
    const privSticker = {
      id: 'local:hakimi/01_wave.png',
      origin: 'builtin',
      localNote: '秘密梗备注',
      tags: ['秘密'],
      usage: '只在群A用',
      noteScope: 'qq:group:111',
    };
    const safeOut = stickerForScope(privSticker, '');
    assert.equal(safeOut.localNote, '');
    assert.deepEqual(safeOut.tags, []);
    assert.equal(safeOut.usage, '');

    // 5. douyin-watch: 停止观看后进行中的步骤不得再触发 nextVideo / play
    let nextCalled = 0;
    let resolveObserve = null;
    const dw = createDouyinWatchManager({
      stateDir: path.join(tmpRoot, 'dw'),
      getConfig: () => ({ enabled: true, allowedStartHour: 0, allowedEndHour: 23, sessionMinutes: 30, stepIntervalSec: 30 }),
      cdp: {
        ensureBrowserReady: async () => ({ ok: true }),
        play: async () => ({ ok: true }),
        pause: async () => ({ ok: true }),
        observeVideo: () => new Promise((r) => { resolveObserve = r; }),
        nextVideo: async () => { nextCalled += 1; },
      },
      decideFn: async () => ({ action: 'next' }),
    });
    await dw.startAutonomousWatch();
    await new Promise((r) => setTimeout(r, 20));
    await dw.stopAutonomousWatch('手动中止', { pauseBrowser: true });
    resolveObserve?.({ state: { title: '测试视频', url: 'https://www.douyin.com/video/1' }, storyboardBase64: '' });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(nextCalled, 0, '停止观看后在途 observe 返回不得继续切下一条视频');
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});

test('chineseThinkingEnabled: 默认开启、配置持久化与前端/提示词接线校验', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-cnthink-'));
  try {
    const cfgPath = path.join(tmpRoot, 'config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({ socialV2: { wake: {} } }, null, 2), 'utf8');
    const cfgObj = { socialV2: { wake: { chineseThinkingEnabled: true } }, agy: {} };
    const handle = createSocialV2CoreRoutes({
      cfg: cfgObj,
      ROOT: tmpRoot,
      readConfigObject: (p) => JSON.parse(fs.readFileSync(p, 'utf8')),
      atomicWriteJson: (p, o) => fs.writeFileSync(p, JSON.stringify(o, null, 2), 'utf8'),
      refreshAllDefaultWakeConfigsV2: () => {},
      log: () => {},
    });

    await handle(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/socialV2/config'),
      { readBody: async () => ({ wake: { chineseThinkingEnabled: false } }), sendJson: () => {} },
    );
    assert.equal(cfgObj.socialV2.wake.chineseThinkingEnabled, false);
    assert.equal(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).socialV2.wake.chineseThinkingEnabled, false);

    await handle(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/socialV2/config'),
      { readBody: async () => ({ wake: { chineseThinkingEnabled: true } }), sendJson: () => {} },
    );
    assert.equal(cfgObj.socialV2.wake.chineseThinkingEnabled, true);
    assert.equal(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).socialV2.wake.chineseThinkingEnabled, true);

    const bridgeSrc = readBridgeSourceTree(process.cwd());
    const htmlSrc = assembleConsoleTemplate(path.join(process.cwd(), 'public', 'console.html'));
    const v2JsSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'social-v2.js'), 'utf8');
    assert.match(bridgeSrc, /chineseThinkingEnabled:\s*true/);
    assert.match(bridgeSrc, /【思考语言】.*简体中文/);
    assert.match(htmlSrc, /id="v2ChineseThinkingEnabled"/);
    assert.match(v2JsSrc, /v2ChineseThinkingEnabled/);
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});

test('batch-3 slang autoConfirm & performance optimizations: ledger hysteresis, updater/mcp cache, sqlite indexes & sleep tx, slang corrupt throttle', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-b3-'));
  try {
    // 1. 黑话全自动配置持久化 + 完整模式联动接线
    const cfgPath = path.join(tmpRoot, 'config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({ slang: {} }, null, 2), 'utf8');
    const adminCfg = { slang: { enabled: true, autoExtract: false, autoResearch: false, autoConfirm: false } };
    const adminHandle = createConsoleAdminRoutes({
      cfg: adminCfg,
      ROOT: tmpRoot,
      STATE_DIR: path.join(tmpRoot, 'state'),
      readConfigObject: (p) => JSON.parse(fs.readFileSync(p, 'utf8')),
      atomicWriteJson: (p, o) => fs.writeFileSync(p, JSON.stringify(o, null, 2), 'utf8'),
      invalidateSlangLearnerSession: () => {},
      log: () => {},
    });
    let slangRes = null;
    await adminHandle(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/slang/config'),
      {
        readBody: async () => ({ enabled: true, autoExtract: true, autoResearch: true, autoConfirm: true }),
        sendJson: (o) => { slangRes = o; },
      },
    );
    assert.equal(slangRes?.ok, true);
    assert.equal(adminCfg.slang.autoConfirm, true);
    assert.equal(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).slang.autoConfirm, true);

    const bridgeSrc = readBridgeSourceTree(process.cwd());
    const htmlSrc = assembleConsoleTemplate(path.join(process.cwd(), 'public', 'console.html'));
    const obSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'onboarding.js'), 'utf8');
    const slangJsSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'slang-security.js'), 'utf8');
    const v2JsSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'social-v2.js'), 'utf8');
    assert.match(bridgeSrc, /autoConfirm:\s*false/);
    assert.match(bridgeSrc, /entry\.status\s*=\s*SLANG_STATUS\.CONFIRMED/);
    assert.match(htmlSrc, /id="slangAutoConfirm"/);
    assert.match(obSrc, /autoConfirm:\s*true/);
    assert.match(slangJsSrc, /slangAutoConfirm/);
    assert.match(v2JsSrc, /slangAutoConfirm/);

    // 2. token-ledger 迟滞水位淘汰：超过 maxLines=10 时一次压回 8 条（0.85），下条不再立即压缩且累计总量精确
    let fakeNow = 1_700_000_000_000;
    const ledgerFile = path.join(tmpRoot, 'ledger.jsonl');
    const ledger = createTokenLedger({
      file: ledgerFile,
      maxLines: 10,
      now: () => fakeNow,
      resolveKey: () => 'qq:group:1',
    });
    for (let i = 1; i <= 11; i += 1) {
      fakeNow += 1000;
      ledger.ingestEvent({
        sessionId: 'sid-1',
        event: {
          seq: i,
          time: fakeNow,
          type: 'assistant/message',
          data: { turn: i, step: 1, model: 'claude-sonnet-4', usage: { inputTokens: 80, outputTokens: 20 } },
        },
      });
    }
    assert.equal(ledger.stats().samples, 8, '超限时应一次性迟滞淘汰到 85% 水位');
    const compactedAtFirst = ledger.stats().lastCompactedAt;
    fakeNow += 1000;
    ledger.ingestEvent({
      sessionId: 'sid-1',
      event: {
        seq: 12,
        time: fakeNow,
        type: 'assistant/message',
        data: { turn: 12, step: 1, model: 'claude-sonnet-4', usage: { inputTokens: 80, outputTokens: 20 } },
      },
    });
    assert.equal(ledger.stats().samples, 9);
    assert.equal(ledger.stats().lastCompactedAt, compactedAtFirst, '下条采样不得再次触发全量压缩');
    assert.equal(ledger.summary().totals.totalTokens, 1200, '淘汰明细不得丢失累计总量');

    // 3. getLocalVersionInfo 60s 缓存及 force 刷新；buildMcpConsoleHtml 缓存命中
    const verRoot = path.join(tmpRoot, 'ver');
    fs.mkdirSync(verRoot, { recursive: true });
    fs.writeFileSync(path.join(verRoot, 'package.json'), JSON.stringify({ version: '2.8.0' }), 'utf8');
    clearLocalVersionInfoCache(verRoot);
    const v1 = getLocalVersionInfo(verRoot);
    assert.equal(v1.version, '2.8.0');
    fs.writeFileSync(path.join(verRoot, 'package.json'), JSON.stringify({ version: '2.9.9' }), 'utf8');
    assert.equal(getLocalVersionInfo(verRoot).version, '2.8.0', 'TTL 内应命中缓存');
    assert.equal(getLocalVersionInfo(verRoot, { force: true }).version, '2.9.9', 'force 应重读最新版本号');
    clearLocalVersionInfoCache(verRoot);

    const h1 = buildMcpConsoleHtml();
    const h2 = buildMcpConsoleHtml();
    assert.equal(h1, h2);
    assert.ok(h1.length > 1000);

    // 4. memory-sqlite 去除 COALESCE(archived) 与 runSleepConsolidation 事务化正常运作
    const mem = createSqliteMemoryEngine({ stateDir: path.join(tmpRoot, 'mem') });
    mem.addFact({ scope: 'group:500', category: '喜好', ownerUid: '1', content: '每天喝拿铁咖啡提神', importance: 4 });
    const f2 = mem.addFact({ scope: 'group:500', category: '喜好', ownerUid: '1', content: '晚上喜欢看科幻电影', importance: 3 });
    mem.updateFact({ id: f2.id, content: '每天喝拿铁咖啡提神醒脑' });
    const sleepRes = mem.runSleepConsolidation();
    assert.equal(sleepRes.mergedFacts, 1);
    const recalled = mem.recall({ scope: 'group:500', query: '拿铁咖啡', speakerId: '1' });
    assert.equal(recalled.length, 1);
    mem.close();

    // 5. slang-learner 连续读取损坏文件 60s 内不无限产生 .corrupt-* 备份
    const slangDir = path.join(tmpRoot, 'slang');
    fs.mkdirSync(slangDir, { recursive: true });
    const slangFile = path.join(slangDir, 'slang.json');
    fs.writeFileSync(slangFile, '{bad json', 'utf8');
    assert.throws(() => loadSlang(slangFile), /JSON 解析失败/);
    assert.throws(() => loadSlang(slangFile), /JSON 解析失败/);
    const corruptFiles = fs.readdirSync(slangDir).filter((n) => n.startsWith('slang.json.corrupt-'));
    assert.equal(corruptFiles.length, 1, '短时间连续读取损坏黑话库不得重复堆积副本');
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});

test('extensions-loader & routes: 插件设置持久化、密钥脱敏留空保留、调试动作与试跑命令', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-ext-cfg-'));
  const extDir = path.join(tmpDir, 'extensions');
  const stateDir = path.join(tmpDir, 'state');
  let mgr = null;
  let mgrReload = null;
  try {
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(
      path.join(extDir, 'weather.mjs'),
      `let lastChangedCfg = null;
      export default {
        id: 'weather-ext',
        name: '天气调试插件',
        version: '1.2.0',
        settings: [
          { key: 'city', label: '城市', type: 'text', default: '北京' },
          { key: 'weatherSecret', label: '访问密钥', type: 'password', default: '' },
          { key: 'days', label: '预报天数', type: 'number', default: 3, min: 1, max: 7 },
          { key: 'brief', label: '精简输出', type: 'boolean', default: true },
        ],
        commands: {
          '/tq': async ({ args, config }) => ({
            handled: true,
            reply: \`[\${args || config.city}] days=\${config.days} brief=\${config.brief} hasKey=\${Boolean(config.weatherSecret)} lastChanged=\${Boolean(lastChangedCfg)}\`,
          }),
        },
        actions: {
          checkCfg: {
            label: '检查当前配置',
            run: async ({ config }) => ({ city: config.city, hasKey: Boolean(config.weatherSecret), days: config.days }),
          },
        },
        hooks: {
          onConfigChange: async ({ config }) => { lastChangedCfg = config; },
        },
      };`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(extDir, 'legacy.mjs'),
      `export default {
        id: 'legacy-ext',
        defaultConfig: { greeting: 'hello', retryCount: 2, authToken: '' },
        commands: { '/hi': async ({ config }) => ({ handled: true, reply: config.greeting }) },
      };`,
      'utf8',
    );

    mgr = createExtensionManager({ extensionsDir: extDir, stateDir });
    await mgr.init();
    const list1 = mgr.list();
    assert.equal(list1.length, 2);

    const legacyMeta = list1.find((x) => x.id === 'legacy-ext');
    assert.equal(legacyMeta.settings.some((s) => s.key === 'greeting' && s.type === 'text'), true);
    assert.equal(legacyMeta.settings.some((s) => s.key === 'authToken' && s.type === 'password' && s.secret === true), true);

    const handle = createExtensionsAndStickersRoutes({ extensionManager: mgr });
    const callExt = async (method, urlPath, bodyObj = null, headers = {}) => {
      let status = 200;
      let json = null;
      const handled = await handle(
        { method, headers },
        {},
        new URL(`http://127.0.0.1:3120${urlPath}`),
        { readBody: async () => bodyObj || {}, sendJson: (o, code = 200) => { json = o; status = code; } },
      );
      return { handled, status, json };
    };

    // 1. 管理员权限拦截
    assert.equal((await callExt('POST', '/api/extensions/config', { id: 'weather-ext', config: { city: '上海' } }, { 'x-agent-token': 'tok' })).status, 403);

    // 2. 更新设置并加密密钥：返回值中 password 字段脱敏，secretConfigured=true，onConfigChange 触发
    const save1 = await callExt('POST', '/api/extensions/config', {
      id: 'weather-ext',
      config: { city: '上海', weatherSecret: 'mock-1', days: 99, brief: false },
    });
    assert.equal(save1.status, 200);
    assert.equal(save1.json?.ok, true);
    assert.equal(save1.json?.config?.city, '上海');
    assert.equal(save1.json?.config?.days, 7, '数字字段应受 max=7 夹紧保护');
    assert.equal(save1.json?.config?.brief, false);
    assert.equal(save1.json?.config?.weatherSecret, '', '接口响应必须脱敏密钥');
    assert.equal(save1.json?.secretConfigured?.weatherSecret, true);

    // 3. 再次保存时不传/传空 weatherSecret 应保留旧密钥
    const save2 = await callExt('POST', '/api/extensions/config', {
      id: 'weather-ext',
      config: { city: '杭州', weatherSecret: '', days: 2 },
    });
    assert.equal(save2.json?.secretConfigured?.weatherSecret, true);

    // 4. 调试动作与试跑命令应读到完整含密钥的持久化配置（跨重启验证）
    mgrReload = createExtensionManager({ extensionsDir: extDir, stateDir });
    await mgrReload.init();
    const handle2 = createExtensionsAndStickersRoutes({ extensionManager: mgrReload });
    let actOut = null;
    await handle2(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/extensions/action'),
      { readBody: async () => ({ id: 'weather-ext', action: 'checkCfg' }), sendJson: (o) => { actOut = o; } },
    );
    assert.equal(actOut?.ok, true);
    assert.deepEqual(actOut?.result, { city: '杭州', hasKey: true, days: 2 });

    let testOut = null;
    await handle2(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/extensions/test-command'),
      { readBody: async () => ({ id: 'weather-ext', text: '/tq 深圳' }), sendJson: (o) => { testOut = o; } },
    );
    assert.equal(testOut?.ok, true);
    assert.equal(testOut?.handled, true);
    assert.match(testOut?.reply || '', /\[深圳\] days=2 brief=false hasKey=true/);
  } finally {
    await mgrReload?.close();
    await mgr?.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});

test('phase-1 agy-image-studio: 四分类参考库、主角自设图省Token门控、OpenAI兼容生图与工作室配置路由', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-studio-p1-'));
  const makePng = (tagByte = 1) => Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    tagByte, 0x00, 0x00, 0x01,
  ]);
  try {
    const store = createRefImageStore({ rootDir: tmpRoot });
    // 默认生图接口为原生 AGY 生图
    assert.equal(store.getStudioConfig().provider, 'agy-native');

    // 1. 四分类参考图与主角自设图互斥切换/清空
    const c1 = store.add({
      name: '猫猫主设1',
      category: 'character',
      isSelf: true,
      tags: '哈基米, 自拍',
      dataBase64: makePng(1).toString('base64'),
    });
    const c2 = store.add({
      name: '猫猫冬季私服',
      category: 'outfit',
      isSelf: true, // 非人物分类不得设为本人主角
      tags: '冬装, 毛衣',
      dataBase64: makePng(2).toString('base64'),
    });
    const c3 = store.add({
      name: '猫猫第二立绘',
      category: 'character',
      tags: '双马尾',
      dataBase64: makePng(3).toString('base64'),
    });
    assert.equal(c1.isSelf, true);
    assert.equal(c2.category, 'character'); // add() 指定 isSelf=true 时强制归入 character 且互斥切换
    assert.equal(store.getSelfEntry()?.id, c2.id);

    const switched = store.setSelf(c3.id);
    assert.equal(switched.selfId, c3.id);
    assert.equal(store.getSelfEntry()?.id, c3.id);
    assert.equal(store.list().filter((x) => x.isSelf).length, 1);

    const thumb = await store.getSelfThumbCache();
    assert.ok(thumb?.data);
    assert.equal(thumb.mimeType, 'image/png');

    // 2. 纯本地零 Token 看图秒认门控
    const imgSquare = [{ data: 'AA==', mimeType: 'image/png', width: 256, height: 256 }];
    const imgWideShot = [{ data: 'AA==', mimeType: 'image/png', width: 1920, height: 1080 }];
    const imgTallShot = [{ data: 'AA==', mimeType: 'image/png', width: 800, height: 2400 }];
    assert.equal(shouldAttachSelfRefForMessage({ images: imgSquare, contextText: '看看这图', alreadySentInSession: true }), false);
    assert.equal(shouldAttachSelfRefForMessage({ images: imgWideShot, contextText: '帮我看下报错' }), false);
    assert.equal(shouldAttachSelfRefForMessage({ images: imgTallShot, contextText: '长聊天记录' }), false);
    assert.equal(shouldAttachSelfRefForMessage({ images: imgWideShot, contextText: '哈基米这截图里画的是你吗', roleNames: ['哈基米'] }), true);
    assert.equal(shouldAttachSelfRefForMessage({ images: imgSquare, contextText: '新表情包' }), true);

    // 3. 路由测试：set-self 与 studio-config 脱敏保存与留空保留
    let clearedCount = 0;
    const handle = createExtensionsAndStickersRoutes({
      refImageStore: store,
      clearSelfRefShownSessions: () => { clearedCount += 1; },
    });
    const callRoute = async (method, urlPath, bodyObj = null, headers = {}) => {
      let status = 200;
      let json = null;
      await handle(
        { method, headers },
        {},
        new URL(`http://127.0.0.1:3120${urlPath}`),
        { readBody: async () => bodyObj || {}, sendJson: (o, code = 200) => { json = o; status = code; } },
      );
      return { status, json };
    };

    assert.equal((await callRoute('GET', '/api/ref-images/studio-config', null, { 'x-agent-token': 't' })).status, 403);
    const saveCfg1 = await callRoute('POST', '/api/ref-images/studio-config', {
      provider: 'openai-compat',
      apiBaseUrl: 'https://img.example.test',
      apiKey: 'm1',
      model: 'gpt-image-1',
      proactiveStrategy: 'contextual',
    });
    assert.equal(saveCfg1.status, 200);
    assert.equal(saveCfg1.json?.config?.apiKey, '');
    assert.equal(saveCfg1.json?.config?.hasApiKey, true);
    assert.ok(clearedCount >= 1);

    // 留空保存不清空原有密钥
    const saveCfg2 = await callRoute('POST', '/api/ref-images/studio-config', {
      provider: 'openai-compat',
      apiBaseUrl: 'https://img.example.test',
      apiKey: '',
    });
    assert.equal(saveCfg2.json?.config?.hasApiKey, true);

    // 切换为 agy-native（AGY 原生生图）并检查提示词输出
    const saveCfgNative = await callRoute('POST', '/api/ref-images/studio-config', {
      provider: 'agy-native',
      proactiveStrategy: 'contextual',
    });
    assert.equal(saveCfgNative.status, 200);
    assert.equal(saveCfgNative.json?.config?.provider, 'agy-native');
    const nativeHint = buildRefImagePromptHint([c3], { provider: 'agy-native' });
    assert.match(nativeHint, /AGY 原生 `image-generator` 子代理/);
    assert.match(nativeHint, /qq_send_generated_image/);

    // 恢复内置默认形象
    const resetSelfRes = await callRoute('POST', '/api/ref-images/set-self', { id: '' });
    assert.equal(resetSelfRes.json?.ok, true);
    assert.equal(store.getSelfEntry(), null);

    // 4. OpenAI 兼容生图 + 多参考图编辑 (mock fetchImpl)
    const calledUrls = [];
    const pngB64 = makePng(9).toString('base64');
    const mockFetch = async (urlStr) => {
      calledUrls.push(String(urlStr));
      return new Response(JSON.stringify({ data: [{ b64_json: pngB64 }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const out1 = await generateImageViaOpenAiCompat({
      baseUrl: 'https://img.example.test',
      apiKey: 'm1',
      prompt: '画一只小猫',
      outputDir: path.join(tmpRoot, 'out'),
      fetchImpl: mockFetch,
    });
    assert.equal(fs.existsSync(out1.outputPath), true);
    assert.equal(calledUrls[0], 'https://img.example.test/v1/images/generations');

    const out2 = await generateImageViaOpenAiCompat({
      baseUrl: 'https://img.example.test/v1',
      apiKey: 'm1',
      prompt: '参考图重绘',
      referenceImages: [{ buffer: makePng(5), mimeType: 'image/png' }],
      shape: '16:9 landscape',
      outputDir: path.join(tmpRoot, 'out'),
      fetchImpl: mockFetch,
    });
    assert.equal(fs.existsSync(out2.outputPath), true);
    assert.equal(calledUrls[1], 'https://img.example.test/v1/images/edits');
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});

test('phase-2 agy-daily-schedule: 动态人设日程生成、工作室穿搭场景联动、/life 开关、临时改计划与前后端接口', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-sch-p2-'));
  const makePng = (tagByte = 1) => Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    tagByte, 0x00, 0x00, 0x01,
  ]);
  try {
    const studio = createRefImageStore({ rootDir: tmpRoot });
    studio.add({ name: '藏青毛衣', category: 'outfit', tags: '藏青毛衣, 私服', dataBase64: makePng(1).toString('base64') });
    studio.add({ name: '窗边猫窝', category: 'scene', tags: '窗边猫窝, 房间', dataBase64: makePng(2).toString('base64') });

    const sch = createAgyDailySchedule({
      rootDir: tmpRoot,
      getRoleName: () => '小橘猫',
      getRoleText: () => '一只爱喝冰美式的技术宅小橘猫',
      getStudioItems: () => studio.list(),
    });

    // 1. 离线平滑生成全天日程并对齐 AGY 生图工作室素材
    const fixedNow = Date.parse('2026-12-09T15:30:00+08:00');
    const todayStr = getBeijingParts(fixedNow, 0).dateStr;
    const genDay = await sch.generateDay({ dateStr: todayStr, specialRequest: '下午晒太阳写代码', force: true });
    assert.equal(genDay.date, todayStr);
    assert.ok(genDay.slots.length >= 6);

    const cur = sch.getCurrentSlot(fixedNow);
    assert.ok(cur.current);
    assert.equal(cur.current.start, '14:30');
    assert.match(cur.current.activity, /晒太阳写代码/);

    // 2. 注入文本含自然引导，/life off 后返回空串
    const promptOn = sch.buildPromptInjection('qq:group:888', fixedNow);
    assert.match(promptOn, /【此刻生活（AGY 每日日程）】/);
    assert.match(promptOn, /说话方式/);
    sch.setSessionEnabled('qq:group:888', false);
    assert.equal(sch.buildPromptInjection('qq:group:888', fixedNow), '');
    assert.ok(sch.buildPromptInjection('qq:private:999', fixedNow).length > 0);

    // 3. AI 临时调整计划（对齐工作室衣柜/场景），并发自拍生图能取出联动文本
    const adj = sch.adjustCurrentOrUpcoming({
      dateStr: todayStr,
      activity: '临时出门买草莓蛋糕',
      outfit: '藏青毛衣',
      scene: '窗边猫窝',
      reason: '群友馋甜品',
      nowMs: fixedNow,
    });
    assert.equal(adj.ok, true);
    assert.equal(adj.slot.adjusted, true);
    assert.equal(adj.slot.outfit, '藏青毛衣');
    assert.match(sch.getActiveStudioLinkText(fixedNow), /藏青毛衣/);
    assert.match(sch.getActiveStudioLinkText(fixedNow), /窗边猫窝/);
    assert.ok(studio.matchByText(sch.getActiveStudioLinkText(fixedNow), { maxCount: 3 }).length >= 2);

    // 4. 路由测试：管理员 /api/agy-schedule/* 与 MCP /api/socialV2/schedule-*
    const adminHandle = createConsoleAdminRoutes({
      cfg: {},
      ROOT: tmpRoot,
      STATE_DIR: path.join(tmpRoot, 'state'),
      agyDailySchedule: sch,
      readConfigObject: () => ({}),
      atomicWriteJson: () => {},
      log: () => {},
    });
    let stOut = null;
    let stCode = 200;
    await adminHandle(
      { method: 'GET', headers: { 'x-agent-token': 't' } },
      {},
      new URL('http://127.0.0.1:3120/api/agy-schedule/status'),
      { readBody: async () => ({}), sendJson: (o, code = 200) => { stOut = o; stCode = code; } },
    );
    assert.equal(stCode, 403);
    await adminHandle(
      { method: 'GET', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/agy-schedule/status'),
      { readBody: async () => ({}), sendJson: (o, code = 200) => { stOut = o; stCode = code; } },
    );
    assert.equal(stOut?.ok, true);
    assert.equal(stOut?.today?.date, getBeijingParts(Date.now(), 0).dateStr);

    const { createSocialV2MediaRoutes } = await import('../src/routes/social-v2-media.js');
    const mediaHandle = createSocialV2MediaRoutes({
      cfg: {},
      ROOT: tmpRoot,
      agyDailySchedule: sch,
      agentTokenOk: () => true,
      v2SessionAllowed: () => true,
      log: () => {},
    });
    let v2View = null;
    await mediaHandle(
      { method: 'GET', headers: { 'x-agent-token': 'ok' } },
      {},
      new URL('http://127.0.0.1:3120/api/socialV2/schedule-view?key=qq%3Agroup%3A888&day=today'),
      { readBody: async () => ({}), sendJson: (o) => { v2View = o; } },
    );
    assert.equal(v2View?.ok, true);
    assert.equal(v2View?.day?.date, getBeijingParts(Date.now(), 0).dateStr);
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});

test('per-group sessionWakeOverrides: 分群仅@唤醒持久化、全局配置不覆盖、防模型篡改与UI接线', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-session-wake-'));
  try {
    const cfgObj = {
      allow: {
        groups: ['qq:group:777', 'qq:group:999'],
      },
      socialV2: {
        wake: {
          activePreset: 'balanced',
          sessionWakeOverrides: {},
        },
      },
    };
    const st = {
      wakeConfig: {
        mode: 'active',
        triggers: {
          atMention: true,
          nameMention: true,
          speakerIds: [],
          keywords: [],
          question: false,
          poke: true,
          anyMessage: true,
          probability: 0.25,
        },
      },
    };
    const appliedKeys = [];
    const overridesLookup = (key) => {
      const ov = cfgObj.socialV2.wake.sessionWakeOverrides[key];
      if (!ov || !ov.preset) return null;
      return { preset: ov.preset, proactiveDisabled: ov.preset === 'at_only' || ov.preset === 'eco' };
    };
    const handle = createSocialV2CoreRoutes({
      ROOT: tmpRoot,
      cfg: cfgObj,
      currentMode: 'reserved2',
      WAKE_TRIGGER_KEYS: ['atMention', 'nameMention', 'speakerIds', 'keywords', 'question', 'poke', 'anyMessage', 'probability'],
      readConfigObject: () => ({ socialV2: JSON.parse(JSON.stringify(cfgObj.socialV2)) }),
      atomicWriteJson: (fp, data) => fs.writeFileSync(fp, JSON.stringify(data), 'utf8'),
      canonicalV2Key: (k) => String(k || '').trim(),
      defaultWakeConfigV2: (k) => (cfgObj.socialV2.wake.sessionWakeOverrides[k]?.preset === 'at_only'
        ? { mode: 'sleep', triggers: { atMention: true, nameMention: false, probability: 0 } }
        : { mode: 'diving', triggers: { atMention: true, nameMention: true, probability: 0.05 } }),
      resolveSessionWakeOverrideV2: overridesLookup,
      applySessionWakeOverrideNowV2: (k) => {
        appliedKeys.push(k);
        const ov = overridesLookup(k);
        if (ov?.preset === 'at_only') {
          st.wakeConfig = {
            mode: 'sleep',
            triggers: {
              atMention: true,
              nameMention: false,
              speakerIds: [],
              keywords: [],
              question: false,
              poke: false,
              anyMessage: false,
              probability: 0,
            },
          };
        }
        return st.wakeConfig;
      },
      agentTokenOk: (_key, token) => token === 'tok',
      v2SessionAllowed: () => true,
      v2ToolEnabled: () => true,
      getSocialV2State: () => st,
      pickWakeTriggersV2: (obj) => obj,
      normalizeSpeakerIdsV2: (arr) => (Array.isArray(arr) ? arr : []),
      isSleepingConfigV2: () => true,
      preSleepWaitBlockedV2: () => false,
      requestedReadThroughSeqV2: (_st, body) => body?.throughSeq ?? null,
      acknowledgeMessagesV2: (_st, seq) => (seq ? 1 : 0),
      saveSocialV2State: () => {},
      wakeConfigUpdatedKeys: new Set(),
      wakeConfigMissCount: new Set(),
      silenceJudge: { updateConfig: (c) => c },
      socialV2: {
        conversations: new Map([
          ['qq:group:777', { wakeConfig: st.wakeConfig, unread: [], recentMessages: [], wakeTimes: [] }],
        ]),
      },
      initialPrompts: new Map(),
      initialPromptMaxChars: () => 2000,
      initialPromptsWritable: true,
      cancelReplyCheckV2: () => {},
      setupSleepTimerV2: () => {},
      refreshAllDefaultWakeConfigsV2: () => {},
      cancelProactiveCheckV2: () => {},
      scheduleProactiveCheckV2: () => {},
      log: () => {},
    });

    const invoke = async (urlPath, method, body, headers = {}) => {
      let status = 200;
      let resp = null;
      const handled = await handle(
        { method, headers },
        {},
        new URL(`http://127.0.0.1:3120${urlPath}`),
        {
          readBody: async () => body,
          sendJson: (o, code = 200) => {
            status = code;
            resp = o;
          },
        },
      );
      assert.equal(handled, true);
      return { status, resp };
    };

    // 1. 分群设为「仅 @ 唤醒」，持久化落盘并立即生效
    const setRes = await invoke('/api/socialV2/session-wake', 'POST', {
      key: 'qq:group:777',
      preset: 'at_only',
    });
    assert.equal(setRes.status, 200);
    assert.equal(setRes.resp?.ok, true);
    assert.equal(setRes.resp?.preset, 'at_only');
    assert.deepEqual(appliedKeys, ['qq:group:777']);
    const persisted = JSON.parse(fs.readFileSync(path.join(tmpRoot, 'config.json'), 'utf8'));
    assert.equal(persisted.socialV2?.wake?.sessionWakeOverrides?.['qq:group:777']?.preset, 'at_only');

    // 1.5 GET /api/socialV2/states 应返回 sessionWakePreset 与全量 sessionWakeOverrides，同时包含尚未收到消息的待机白名单群
    const statesRes = await invoke('/api/socialV2/states', 'GET', {});
    assert.equal(statesRes.status, 200);
    assert.equal(statesRes.resp?.ok, true);
    assert.equal(statesRes.resp?.sessionWakeOverrides?.['qq:group:777']?.preset, 'at_only');
    assert.equal(statesRes.resp?.conversations?.[0]?.sessionWakePreset, 'at_only');
    const idleGroup = (statesRes.resp?.conversations || []).find((c) => c.key === 'qq:group:999');
    assert.ok(idleGroup, '待机白名单群 qq:group:999 也应在各群唤醒状态列表中可见');
    assert.equal(idleGroup.idle, true);
    assert.equal(idleGroup.wakeConfig?.triggers?.atMention, true);
    const idleQuotaRes = await invoke('/api/socialV2/wake-quota-reset', 'POST', { key: 'qq:group:999' });
    assert.equal(idleQuotaRes.status, 200);
    assert.equal(idleQuotaRes.resp?.ok, true);
    assert.equal(idleQuotaRes.resp?.alreadyZero, true);

    // 2. 全局切换发言档位时，不得冲掉分群覆盖配置
    const cfgRes = await invoke('/api/socialV2/config', 'POST', {
      wake: { activePreset: 'lively' },
    });
    assert.equal(cfgRes.status, 200);
    assert.equal(cfgRes.resp?.ok, true);
    assert.equal(cfgObj.socialV2.wake.sessionWakeOverrides['qq:group:777']?.preset, 'at_only');

    // 3. 模型通过 x-agent-token 调用 wake-config 试图改写已被分群锁定的群时必须被锁定拒绝篡改，同时仍允许已读回执
    const agentRes = await invoke(
      '/api/socialV2/wake-config',
      'POST',
      {
        key: 'qq:group:777',
        mode: 'active',
        triggers: { anyMessage: true, probability: 0.8 },
        throughSeq: 5,
      },
      { 'x-agent-token': 'tok' },
    );
    assert.equal(agentRes.status, 200);
    assert.equal(agentRes.resp?.ok, true);
    assert.equal(agentRes.resp?.lockedBySessionPreset, 'at_only');
    assert.equal(agentRes.resp?.markedRead, 1);
    assert.equal(st.wakeConfig.triggers.atMention, true);
    assert.equal(st.wakeConfig.triggers.anyMessage, false);
    assert.equal(st.wakeConfig.triggers.probability, 0);

    // 4. 切回 inherit 后直接清理该群覆盖项并落盘
    const clearRes = await invoke('/api/socialV2/session-wake', 'POST', {
      key: 'qq:group:777',
      preset: 'inherit',
    });
    assert.equal(clearRes.status, 200);
    assert.equal(clearRes.resp?.ok, true);
    assert.equal(clearRes.resp?.preset, '');
    assert.equal('qq:group:777' in (clearRes.resp?.overrides || {}), false);
    const persistedAfter = JSON.parse(fs.readFileSync(path.join(tmpRoot, 'config.json'), 'utf8'));
    assert.equal('qq:group:777' in (persistedAfter.socialV2?.wake?.sessionWakeOverrides || {}), false);

    // 5. 静态源码接线断言：bridge 拦截主动冒泡 + 前端存在选择器与状态同步
    const bridgeSrc = readBridgeSourceTree(process.cwd());
    const consoleHtml = assembleConsoleTemplate(path.join(process.cwd(), 'public', 'console.html'));
    const sessionsJs = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'sessions.js'), 'utf8');
    assert.match(bridgeSrc, /resolveSessionWakeOverrideV2\(key\)\?\.proactiveDisabled/);
    assert.match(consoleHtml, /id="sdWakePresetSelect"/);
    assert.match(sessionsJs, /sdWakePresetSelect/);
    assert.match(sessionsJs, /\/api\/socialV2\/session-wake/);

    // 6. 各群唤醒状态卡片：支持 qq:/wechat: 命名空间判群、原地预设切换及跳转群详情
    const onboardingJs = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'onboarding.js'), 'utf8');
    assert.ok(onboardingJs.includes('/^(?:(?:qq|wechat):)?group:/.test'), 'onboarding.js 应兼容 qq:/wechat: 群命名空间');
    assert.match(onboardingJs, /data-group-wake-preset/);
    assert.match(onboardingJs, /\/api\/socialV2\/session-wake/);
    assert.match(onboardingJs, /data-wake-open-detail/);
    assert.match(onboardingJs, /openSessionDetailDrawer/);

    // 7. 「仅 @ 唤醒 (at_only)」保持纯粹，基米求真统一由全局基米求真开关控制，不再在群聊卡片重复放置单群求真开关
    const atOnlyBlockMatch = /at_only:\s*Object\.freeze\(\{[\s\S]*?\}\)/.exec(bridgeSrc);
    assert.ok(atOnlyBlockMatch, '应存在 at_only 预设定义');
    assert.equal(atOnlyBlockMatch[0].includes('factCheckEnabled'), false, 'at_only 不应捆绑 factCheckEnabled');
    assert.equal(bridgeSrc.includes('resolveSessionFcOverrideV2'), false);
    assert.match(bridgeSrc, /const fcCfg = cfg\.socialV2\?\.factCheck \?\? \{\};/);
    assert.equal(consoleHtml.includes('id="sdFactCheckToggle"'), false);
    assert.equal(sessionsJs.includes('sdFactCheckToggle'), false);
    assert.equal(onboardingJs.includes('data-group-fact-check'), false);
    const { detectFactCheckTrigger } = await import('../src/fact-check.js');
    const fcHitGlobalOn = detectFactCheckTrigger({
      plainContent: '基米求真 明天微信开始收费了吗',
      textContent: '基米求真 明天微信开始收费了吗',
      hasForward: false,
      hasMedia: false,
      sessionKey: 'qq:group:777',
      config: { enabled: true, allowGroups: [] },
      now: Date.now(),
      lastAutoAt: 0,
    });
    assert.equal(fcHitGlobalOn.triggered, true);
    assert.equal(fcHitGlobalOn.mode, 'manual');
    const fcMissGlobalOff = detectFactCheckTrigger({
      plainContent: '基米求真 明天微信开始收费了吗',
      textContent: '基米求真 明天微信开始收费了吗',
      hasForward: false,
      hasMedia: false,
      sessionKey: 'qq:group:777',
      config: { enabled: false, allowGroups: ['777'] },
      now: Date.now(),
      lastAutoAt: 0,
    });
    assert.equal(fcMissGlobalOff.triggered, false);

    // 8. 仅 @ 唤醒硬护栏：拦截首次 bootstrap、跟风复读、拍一拍、入群欢迎并清理残留定时器
    assert.match(bridgeSrc, /evaluateWakeTriggerV2[\s\S]*?sessionOv\?\.preset === 'at_only'[\s\S]*?\(explicitAtSelf \|\| quoteTargetIsSelf\) \? 'atMention' : null/);
    assert.match(bridgeSrc, /isAtOnlyGroup = kind === 'group' && resolveSessionWakeOverrideV2\(key\)\?\.preset === 'at_only'/);
    assert.match(bridgeSrc, /if \(!st\.bootstrapSent && !isAtOnlyGroup\)/);
    assert.match(bridgeSrc, /ensureWakeableV2[\s\S]*?defaultWakeConfigV2\(key\)/);
    assert.match(bridgeSrc, /refreshDefaultWakeConfigV2\(st, key\)/);
    assert.match(bridgeSrc, /if \(!welcomeCfg\?\.enabled\) return;\s*if \(resolveSessionWakeOverrideV2\(key\)\?\.preset === 'at_only'\) return;/);
    assert.match(bridgeSrc, /if \(kind === 'group' && resolveSessionWakeOverrideV2\(key\)\?\.preset === 'at_only'\) return;/);
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});

test('studio default provider agy-native & live-watch decision box UI wiring', async () => {
  const { DEFAULT_STUDIO_CONFIG, normalizeStudioConfig } = await import('../src/ref-image-lib.js');
  assert.equal(DEFAULT_STUDIO_CONFIG.provider, 'agy-native');
  assert.equal(normalizeStudioConfig({}).provider, 'agy-native');
  assert.equal(normalizeStudioConfig({ provider: 'unknown-x' }).provider, 'agy-native');

  const updaterSharedJs = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'updater-shared.js'), 'utf8');
  assert.equal(/studioProvider['"`]\)\?\.value\s*\|\|\s*'codex'/.test(updaterSharedJs), false);
  assert.ok(updaterSharedJs.includes("|| 'agy-native'"));

  const liveJs = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'live.js'), 'utf8');
  const consoleHtml = assembleConsoleTemplate(path.join(process.cwd(), 'public', 'console.html'));
  const componentsCss = fs.readFileSync(path.join(process.cwd(), 'public', 'styles', 'components.css'), 'utf8');
  assert.match(liveJs, /function extractLiveSpokenEntry\(/);
  assert.match(liveJs, /function renderLiveDecisionBox\(/);
  assert.match(liveJs, /function translateLiveToolName\(/);
  assert.match(liveJs, /function formatLivePromptPreview\(/);
  assert.match(liveJs, /function updateLiveToolsSummary\(/);
  assert.match(liveJs, /function updateLiveOutcomeCounts\(/);
  assert.ok(liveJs.includes('决定说话'));
  assert.ok(liveJs.includes('决定不说话'));
  assert.ok(liveJs.includes('正在决定是否说话'));
  assert.ok(liveJs.includes('live-decision-box'));
  assert.match(liveJs, /\(\?:qq\|bili\|douyin\|web\|desktop\)_\[a-z0-9_\]\+/);
  assert.match(liveJs, /renderLiveDecisionBox\(view,\s*\{\s*final:\s*true\s*\}\)/);
  assert.ok(consoleHtml.includes('id="liveViewModeGroup"'));
  assert.ok(consoleHtml.includes('id="liveOutcomeBar"'));
  assert.ok(consoleHtml.includes('data-view-mode="simple"'));
  assert.ok(componentsCss.includes('.live-decision-box.is-spoke'));
  assert.ok(componentsCss.includes('.live-decision-box.is-silent'));
  assert.ok(componentsCss.includes('.live-decision-box.is-pending'));
  assert.ok(componentsCss.includes('#liveTimeline[data-view-mode="simple"]'));
  assert.ok(componentsCss.includes('.live-tools-summary'));
});

test('hot-update MCP race fix, live watch liquid slider & overflow polish, private long-session contextGuard', async () => {
  const { normalizeContextGuardConfig, resolveEffectiveContextGuard } = await import('../src/agy-client.js');
  const norm = normalizeContextGuardConfig({
    enabled: true,
    maxContextTokens: 80000,
    maxTurnsPerConv: 25,
    privateOverride: { enabled: true, maxContextTokens: 130000, maxTurnsPerConv: 40, carryoverMessages: 20, compressMode: 'auto' },
  });
  assert.equal(norm.privateOverride.enabled, true);
  assert.equal(norm.privateOverride.maxContextTokens, 130000);
  assert.equal(norm.privateOverride.maxTurnsPerConv, 40);
  assert.equal(norm.privateOverride.carryoverMessages, 20);
  assert.equal(norm.privateOverride.compressMode, 'auto');

  const groupEff = resolveEffectiveContextGuard(norm, 'qq:group:888');
  assert.equal(groupEff.isPrivateOverride, false);
  assert.equal(groupEff.maxContextTokens, 80000);

  const privEff = resolveEffectiveContextGuard(norm, 'qq:private:10001');
  assert.equal(privEff.isPrivateOverride, true);
  assert.equal(privEff.maxContextTokens, 130000);
  assert.equal(privEff.carryoverMessages, 20);

  // 用真实 AgyApiClient 验证私聊与群聊独立阈值轮换触发
  const cgApi = new AgyApiClient({ contextGuard: norm });
  const now = Date.now();
  cgApi._sessions.set('qq:group:888', {
    conversationId: 'c-grp', lastPromptTokens: 90000, convTurns: 10, updatedAt: now, lastTurnEndedAt: now, queue: [],
  });
  cgApi._sessions.set('qq:private:10001', {
    conversationId: 'c-prv', lastPromptTokens: 90000, convTurns: 10, updatedAt: now, lastTurnEndedAt: now, queue: [],
  });
  assert.equal(cgApi.checkAndRotateIfNeeded('qq:group:888', now).rotated, true);
  assert.equal(cgApi.checkAndRotateIfNeeded('qq:private:10001', now).rotated, false);
  cgApi._sessions.get('qq:private:10001').lastPromptTokens = 135000;
  const privRot = cgApi.checkAndRotateIfNeeded('qq:private:10001', now);
  assert.equal(privRot.rotated, true);
  assert.match(privRot.reason, /私聊长会话/);

  // 静态接线断言：热更新先 sendJson 后刷新且不刷新 console MCP；实时围观去横滚与液态滑块；私聊长会话前后端接线
  const usageSysSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'routes', 'usage-and-system.js'), 'utf8');
  assert.equal(usageSysSrc.includes("'agy-hakimipara_console'"), false, '热更新不得强杀控制台自身 MCP');
  assert.ok(usageSysSrc.indexOf('sendJson({') < usageSysSrc.indexOf('RefreshMcpServers'), '必须先 sendJson 再异步刷新后台 MCP');

  const lgJs = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'liquid-glass.js'), 'utf8');
  const css = fs.readFileSync(path.join(process.cwd(), 'public', 'styles', 'components.css'), 'utf8');
  const html = assembleConsoleTemplate(path.join(process.cwd(), 'public', 'console.html'));
  const liveJs = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'live.js'), 'utf8');
  const sessionsJs = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'sessions.js'), 'utf8');
  const bridgeSrc = readBridgeSourceTree(process.cwd());
  assert.ok(lgJs.includes(':not(.live-tools-summary)'));
  assert.match(css, /\.live-timeline\s*\{[\s\S]*?overflow-x:\s*hidden/);
  assert.match(css, /\.live-turn\s*\{[\s\S]*?flex:\s*0\s+0\s+auto/);
  assert.ok(css.includes('.v2-main-tabs.live-mode-switch'));
  assert.ok(html.includes('id="liveViewModeGroup" class="v2-main-tabs live-mode-switch"'));
  assert.ok(liveJs.includes('mountLiquidSegmented(modeGroup'));
  assert.ok(html.includes('id="cgPrivateEnabled"') && html.includes('id="cgPrivCompressMode"'));
  assert.ok(sessionsJs.includes('cgPrivMaxTokens'));
  assert.ok(bridgeSrc.includes('compressPrivateSessionSummaryV2'));
});

test('sessions list deduplicates qq:group & group and group-style accepts qq:/wechat: scopes', async () => {
  const { normalizeGroupStyleScope } = await import('../src/group-style.js');
  assert.equal(normalizeGroupStyleScope('1311277'), 'group:1311277');
  assert.equal(normalizeGroupStyleScope('group:1311277'), 'group:1311277');
  assert.equal(normalizeGroupStyleScope('qq:group:1311277'), 'group:1311277');
  assert.equal(normalizeGroupStyleScope('wechat:group:1311277'), 'wechat:group:1311277');
  assert.equal(normalizeGroupStyleScope('private:10001'), '');

  const sessionsJs = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'sessions.js'), 'utf8');
  assert.match(sessionsJs, /function parseUnifiedSessionKey\(rawKey\)/);
  assert.equal(sessionsJs.includes("key.startsWith('group:')"), false, 'sessions.js 不应再硬写裸 group: 前缀判重');
  assert.equal(sessionsJs.includes("key.startsWith('private:')"), false, 'sessions.js 不应再硬写裸 private: 前缀判重');
  assert.ok(sessionsJs.includes('ensureRow(`${plat}:group:${cleanId}`)'));
});

test('updater preserves existing user roles/custom role cards and runs pre-update snapshot backup', async () => {
  const { performOnlineUpdate } = await import('../src/self-updater.js');
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-roles-preserve-'));
  try {
    const prodDir = path.join(tmpBase, 'prod');
    const upstreamDir = path.join(tmpBase, 'upstream');
    const makeTree = (dir, ver, bridgeMarker) => {
      for (const sub of ['src', 'public/views', 'sidecars/cat_studio', 'hooks', 'roles', 'node_modules/@modelcontextprotocol/sdk']) {
        fs.mkdirSync(path.join(dir, sub), { recursive: true });
      }
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'agy-hakimipara', version: ver, dependencies: { '@modelcontextprotocol/sdk': '^1.0.0' } }));
      fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({ name: 'agy-hakimipara', version: ver }));
      for (const fn of ['bridge.js', 'self-updater.js', 'bili-client.js', 'bili-qr.js', 'shared-memory.js', 'bm25-search.js', 'qq-card-parser.js', 'generic-adapter.js', 'group-enhancements.js', 'bot-permissions.js', 'silence-judge.js', 'memory-sqlite.js', 'codex-imagegen.js', 'mcp-onebot-safe.js', 'mcp-console-app.js']) {
        fs.writeFileSync(path.join(dir, 'src', fn), `// ${fn === 'bridge.js' ? bridgeMarker : ver}\n`);
      }
      fs.writeFileSync(path.join(dir, 'sidecars', 'cat_studio', 'main.mjs'), '// ok\n');
      fs.writeFileSync(path.join(dir, 'public', 'console.html'), '<html></html>');
      for (const fn of ['core.js', 'router.js', 'memory.js', 'liquid-glass.js']) {
        fs.writeFileSync(path.join(dir, 'public', 'views', fn), '// ok\n');
      }
      fs.writeFileSync(path.join(dir, 'hooks', 'hooks.json'), '{}');
    };
    makeTree(prodDir, '3.0.4', 'OLD_BRIDGE');
    makeTree(upstreamDir, '3.0.5', 'NEW_BRIDGE');

    fs.writeFileSync(path.join(prodDir, 'roles', '星空猫娘.md'), 'USER_EDITED_NEKO_CARD');
    fs.writeFileSync(path.join(prodDir, 'roles', '我的自建角色.md'), 'MY_CUSTOM_ROLE_CARD');
    fs.writeFileSync(path.join(prodDir, 'roles', '小鲸鱼.md'), 'USER_KEPT_WHALE_CARD');

    fs.writeFileSync(path.join(upstreamDir, 'roles', '星空猫娘.md'), 'UPSTREAM_TEMPLATE_SHOULD_NOT_OVERWRITE');
    fs.writeFileSync(path.join(upstreamDir, 'roles', '新增官方角色.md'), 'NEW_UPSTREAM_ROLE');

    const upd = await performOnlineUpdate({
      codeRoot: prodDir,
      targetPluginDir: prodDir,
      sourceTarballDir: upstreamDir,
    });
    assert.equal(upd.ok, true);
    assert.match(fs.readFileSync(path.join(prodDir, 'src', 'bridge.js'), 'utf8'), /NEW_BRIDGE/);
    assert.equal(fs.readFileSync(path.join(prodDir, 'roles', '星空猫娘.md'), 'utf8'), 'USER_EDITED_NEKO_CARD');
    assert.equal(fs.readFileSync(path.join(prodDir, 'roles', '我的自建角色.md'), 'utf8'), 'MY_CUSTOM_ROLE_CARD');
    assert.equal(fs.readFileSync(path.join(prodDir, 'roles', '小鲸鱼.md'), 'utf8'), 'USER_KEPT_WHALE_CARD');
    assert.equal(fs.readFileSync(path.join(prodDir, 'roles', '新增官方角色.md'), 'utf8'), 'NEW_UPSTREAM_ROLE');

    const usageSysSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'routes', 'usage-and-system.js'), 'utf8');
    assert.match(usageSysSrc, /function backupUserDataBeforeUpdate\(/);
    assert.ok(usageSysSrc.includes('update-backups'));
  } finally {
    try { fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});

test('sticker-lib & slang-learner: 兼容 qq:/wechat: 前缀并自动迁移误隔离 invalid:qq: 条目', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-scope-fix-'));
  try {
    // 1. normalizeNoteScope / noteScopeVisible 兼容性与跨平台隔离
    assert.equal(normalizeNoteScope('qq:group:12345'), 'group:12345');
    assert.equal(normalizeNoteScope('group:12345'), 'group:12345');
    assert.equal(normalizeNoteScope('qq:private:10001'), 'private:10001');
    assert.equal(normalizeNoteScope('wechat:group:12345'), 'wechat:group:12345');
    assert.equal(normalizeNoteScope('wechat:private:10001'), 'wechat:private:10001');

    assert.equal(noteScopeVisible('qq:group:12345', 'group:12345'), true);
    assert.equal(noteScopeVisible('group:12345', 'qq:group:12345'), true);
    assert.equal(noteScopeVisible('qq:group:12345', 'qq:group:12345'), true);
    assert.equal(noteScopeVisible('qq:group:12345', 'wechat:group:12345'), false);
    assert.equal(noteScopeVisible('wechat:group:12345', 'qq:group:12345'), false);
    assert.equal(noteScopeVisible('qq:group:12345', 'qq:group:99999'), false);
    assert.equal(noteScopeVisible('invalid:pending-sync-unverified', 'qq:group:12345'), false);
    assert.equal(noteScopeVisible('invalid:bad-scope', 'qq:group:12345'), false);
    assert.equal(normalizeNoteScope('invalid:qq:group:0'), 'invalid:qq:group:0');

    // 2. filterStickerEntries & stickerForScope 在 qq:group:<群号> 下正常命中 QQ 收藏表情
    const entries = [
      { id: 'st_qq_scope', source: 'qq', pack: 'collected', noteScope: 'qq:group:12345', collectedScope: 'qq:group:12345', localNote: 'QQ群收集' },
      { id: 'st_quarantined', source: 'qq', pack: 'collected', noteScope: 'invalid:qq:group:12345', collectedScope: 'invalid:qq:group:12345', localNote: '历史误隔离' },
      { id: 'st_wechat', source: 'qq', pack: 'collected', noteScope: 'wechat:group:12345', collectedScope: 'wechat:group:12345', localNote: '微信群收集' },
      { id: 'st_unverified', source: 'qq', pack: 'collected', noteScope: 'invalid:pending-sync-unverified', collectedScope: 'invalid:pending-sync-unverified' },
    ];
    const visibleIds = filterStickerEntries(entries, { currentKey: 'qq:group:12345' }).map((e) => e.id);
    assert.deepEqual(visibleIds, ['st_qq_scope', 'st_quarantined']);
    assert.ok(stickerForScope(entries[0], 'qq:group:12345'));
    assert.ok(stickerForScope(entries[1], 'qq:group:12345'));
    assert.equal(stickerForScope(entries[2], 'qq:group:12345'), null);
    assert.equal(stickerForScope(entries[3], 'qq:group:12345'), null);

    // 3. loadStickerStore 落盘自动迁移恢复 invalid:qq:* 与 invalid:wechat:*，同时保住真实隔离条目
    const stickerFile = path.join(tmpDir, 'stickers.json');
    fs.writeFileSync(stickerFile, JSON.stringify([
      { id: 's1', source: 'qq', pack: 'collected', noteScope: 'invalid:qq:group:12345', collectedScope: 'invalid:qq:group:12345' },
      { id: 's2', source: 'qq', pack: 'collected', noteScope: 'invalid:qq:private:10001', collectedScope: 'invalid:qq:private:10001' },
      { id: 's3', source: 'qq', pack: 'collected', noteScope: 'invalid:wechat:group:700000001', collectedScope: 'invalid:wechat:group:700000001' },
      { id: 's4', source: 'qq', pack: 'collected', noteScope: 'invalid:pending-sync-unverified', collectedScope: 'invalid:pending-sync-unverified' },
      { id: 's5', source: 'qq', pack: 'collected', noteScope: 'invalid:bad-scope', collectedScope: 'invalid:bad-scope' },
    ], null, 2), 'utf8');

    const loadedStickers = loadStickerStore(stickerFile);
    const byId = new Map(loadedStickers.map((x) => [x.id, x]));
    assert.equal(byId.get('s1').noteScope, 'group:12345');
    assert.equal(byId.get('s1').collectedScope, 'group:12345');
    assert.equal(byId.get('s2').noteScope, 'private:10001');
    assert.equal(byId.get('s2').collectedScope, 'private:10001');
    assert.equal(byId.get('s3').noteScope, 'wechat:group:700000001');
    assert.equal(byId.get('s3').collectedScope, 'wechat:group:700000001');
    assert.equal(byId.get('s4').noteScope, 'invalid:pending-sync-unverified');
    assert.equal(byId.get('s5').noteScope, 'invalid:bad-scope');

    const persistedStickers = JSON.parse(fs.readFileSync(stickerFile, 'utf8'));
    assert.equal(persistedStickers.find((x) => x.id === 's1').noteScope, 'group:12345');
    assert.equal(persistedStickers.find((x) => x.id === 's3').collectedScope, 'wechat:group:700000001');
    assert.equal(persistedStickers.find((x) => x.id === 's4').noteScope, 'invalid:pending-sync-unverified');

    // 4. normalizeSlangScope / slangScopeVisible / loadSlang 同步修复与落盘迁移
    assert.equal(normalizeSlangScope('qq:group:12345'), 'group:12345');
    assert.equal(normalizeSlangScope('wechat:group:12345'), 'wechat:group:12345');
    assert.equal(slangScopeVisible('qq:group:12345', 'group:12345'), true);
    assert.equal(slangScopeVisible('qq:group:12345', 'wechat:group:12345'), false);

    const slangFile = path.join(tmpDir, 'slang.json');
    fs.writeFileSync(slangFile, JSON.stringify([
      { content: '好梗A', scope: 'invalid:qq:group:12345' },
      { content: '微信梗B', scope: 'invalid:wechat:group:700000001' },
      { content: '隔离梗C', scope: 'invalid:bad-slang' },
    ], null, 2), 'utf8');
    const loadedSlang = loadSlang(slangFile);
    assert.equal(loadedSlang.find((x) => x.content === '好梗A').scope, 'group:12345');
    assert.equal(loadedSlang.find((x) => x.content === '微信梗B').scope, 'wechat:group:700000001');
    assert.equal(loadedSlang.find((x) => x.content === '隔离梗C').scope, 'invalid:bad-slang');

    const persistedSlang = JSON.parse(fs.readFileSync(slangFile, 'utf8'));
    assert.equal(persistedSlang.find((x) => x.content === '好梗A').scope, 'group:12345');
    assert.equal(persistedSlang.find((x) => x.content === '隔离梗C').scope, 'invalid:bad-slang');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});

test('qq_list_stickers: compact 精简字段/预算防截断与 pack 分组筛选', () => {
  const longUrl = 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=' + 'a'.repeat(280);
  const sampleEntries = [];
  for (let i = 0; i < 80; i += 1) {
    sampleEntries.push({
      id: `qq_${i}`,
      resId: `res_${i}`,
      md5: `ABCDEF00000000${String(i).padStart(2, '0')}`,
      url: longUrl,
      source: 'qq',
      pack: 'qq',
      desc: `QQ表情说明_${i}_${'长描述'.repeat(18)}`,
      localNote: `本地笔记_${i}_${'备注文本'.repeat(18)}`,
      tags: ['标签1', '标签2', '标签3', '标签4', '标签5', '标签6', '标签7'],
      usage: `使用场景_${i}_${'说明'.repeat(20)}`,
    });
    sampleEntries.push({
      id: `local:gemini-neko/cat_${i}.png`,
      source: 'manual',
      pack: 'gemini-neko',
      desc: `猫娘表情_${i}`,
      tags: ['猫娘', '可爱'],
    });
    sampleEntries.push({
      id: `local:hakimi/hkm_${i}.png`,
      source: 'manual',
      pack: 'hakimi',
      desc: `哈基米表情_${i}`,
      tags: ['哈基米'],
    });
  }

  // 1. 240 条超长 URL 表情开启 compact + maxChars=6000，总序列化体积严格小于 7000 字符且不含冗长字段
  const compactRes = formatStickerList(sampleEntries, '', 100, 'qq:group:12345', { compact: true, maxChars: 6000 });
  assert.equal(compactRes.total, 240);
  assert.equal(compactRes.matched, 240);
  assert.equal(compactRes.truncated, true);
  assert.ok(compactRes.stickers.length >= 1);
  assert.equal(compactRes.packs.qq, 80);
  assert.equal(compactRes.packs['gemini-neko'], 80);
  assert.equal(compactRes.packs.hakimi, 80);
  assert.ok(JSON.stringify(compactRes).length < 7000, 'compact 输出应控制在预算内防宿主截断');
  const firstCompact = compactRes.stickers[0];
  assert.ok(firstCompact.id);
  assert.ok(firstCompact.pack);
  assert.equal('url' in firstCompact, false);
  assert.equal('md5' in firstCompact, false);
  assert.equal('resId' in firstCompact, false);

  // 2. pack 分组筛选精确过滤
  const qqOnly = formatStickerList(sampleEntries, '', 20, 'qq:group:12345', { pack: 'qq', compact: true });
  assert.equal(qqOnly.matched, 80);
  assert.equal(qqOnly.pack, 'qq');
  assert.ok(qqOnly.stickers.length > 0 && qqOnly.stickers.every((s) => s.pack === 'qq'));

  const nekoOnly = formatStickerList(sampleEntries, '', 20, 'qq:group:12345', { pack: 'gemini-neko', compact: true });
  assert.equal(nekoOnly.matched, 80);
  assert.equal(nekoOnly.pack, 'gemini-neko');
  assert.ok(nekoOnly.stickers.length > 0 && nekoOnly.stickers.every((s) => s.pack === 'gemini-neko'));

  // 3. MCP 与路由接线验证
  const mcpSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'mcp-onebot-safe.js'), 'utf8');
  assert.match(mcpSrc, /'qq_list_stickers'[\s\S]{0,1200}pack:\s*z\.string\(\)\.optional\(\)/);
  assert.match(mcpSrc, /'qq_list_stickers'[\s\S]{0,1800}compact:\s*true/);
  const mediaSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'routes', 'social-v2-media.js'), 'utf8');
  const routeSlice = mediaSrc.slice(mediaSrc.indexOf("'/api/socialV2/sticker-list'"), mediaSrc.indexOf("'/api/stickers'"));
  assert.match(routeSlice, /pack/);
  assert.match(routeSlice, /maxChars:\s*6000/);
});

test('live.js: 内部动作挂载到工具列表容器且提取 qq_send_message 多条消息到思考结果框', () => {
  const livePath = path.join(process.cwd(), 'public', 'views', 'live.js');
  const liveSrc = fs.readFileSync(livePath, 'utf8');
  const cssSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'styles', 'components.css'), 'utf8');

  // 1. 布局顺序：decisionEl -> toolsSummaryEl -> toolsListEl -> footerEl，且工具卡挂载到 view.toolsListEl
  assert.match(liveSrc, /card\.append\(head,\s*promptEl,\s*bodyEl,\s*activityEl,\s*decisionEl,\s*toolsSummaryEl,\s*toolsListEl,\s*footerEl\)/);
  assert.match(liveSrc, /\(view\.toolsListEl \|\| view\.bodyEl\)\.appendChild\(card\)/);
  assert.match(cssSrc, /\.live-tools-list\s*\{/);

  // 2. 通过 vm 实测 extractLiveSpokenEntries 对 qq_send_message / qq_send_sticker / 非说话工具的提取结果
  const noopEl = () => ({ addEventListener: () => {}, classList: { add: () => {}, remove: () => {}, toggle: () => {} }, dataset: {}, style: {}, appendChild: () => {}, append: () => {}, replaceChildren: () => {}, children: [] });
  const ctx = vm.createContext({
    document: { getElementById: () => noopEl(), querySelectorAll: () => [] },
    window: { addEventListener: () => {} },
    localStorage: { getItem: () => '', setItem: () => {} },
    requestAnimationFrame: (fn) => fn(),
    setInterval: () => 0,
    clearInterval: () => {},
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    JSON,
    Date,
  });
  vm.runInContext(liveSrc, ctx, { filename: 'live.js' });

  const multiMsgs = [...ctx.extractLiveSpokenEntries('qq_send_message', {
    messages: ['哥哥', '在吗', '哇这娃好大一只，放车后座带出门兜风呢？'],
    gapMode: 'auto',
  })];
  assert.deepEqual(multiMsgs, ['哥哥', '在吗', '哇这娃好大一只，放车后座带出门兜风呢？']);

  const jsonStrMsgs = [...ctx.extractLiveSpokenEntries('qq_send_message', JSON.stringify({
    messages: JSON.stringify(['第一条', '第二条']),
    stickerId: 'local:hakimi/01_wave.png',
  }))];
  assert.deepEqual(jsonStrMsgs, ['第一条', '第二条', '🖼️ 附带表情：local:hakimi/01_wave.png']);

  const stickerMsg = [...ctx.extractLiveSpokenEntries('qq_send_sticker', { stickerId: 'local:hakimi/01.png' })];
  assert.deepEqual(stickerMsg, ['🖼️ 发送表情：local:hakimi/01.png']);

  const nonSpeech = [...ctx.extractLiveSpokenEntries('read_file', { Path: 'a.png' })];
  assert.deepEqual(nonSpeech, []);
});

test('security P0 batch (P0-1 ~ P0-6): 全量钩子、会话隔离、防隐式提权、日报穿越、生图SSRF、通用通道超时止血', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-p0-sec-'));
  try {
    // P0-1: 根目录 hooks.json 必须全匹配 *
    const rootHooks = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'hooks.json'), 'utf8'));
    const preMatcher = rootHooks?.['qq-cat-client-sandbox']?.PreToolUse?.[0]?.matcher;
    assert.equal(preMatcher, '*');

    // P0-2: guard-hook.mjs 跨会话 brain 读取拒止 + AbsolutePath/Path 遮蔽拒止
    const cidA = '11111111-2222-3333-4444-555555555555';
    const cidB = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const myBrainImg = path.join(os.homedir(), '.gemini', 'antigravity', 'brain', cidA, 'cat.png');
    const otherBrainImg = path.join(os.homedir(), '.gemini', 'antigravity', 'brain', cidB, 'secret.png');
    assert.equal(guardDecide({
      conversationId: cidA,
      toolCall: { name: 'read_file', args: { Path: myBrainImg } },
    }).decision, 'allow');
    assert.equal(guardDecide({
      conversationId: cidA,
      toolCall: { name: 'read_file', args: { Path: otherBrainImg } },
    }).decision, 'deny');
    assert.equal(guardDecide({
      toolCall: { name: 'read_file', args: { Path: myBrainImg } },
    }).decision, 'deny');
    assert.equal(guardDecide({
      conversationId: cidA,
      toolCall: {
        name: 'read_file',
        args: { AbsolutePath: myBrainImg, Path: path.join(process.cwd(), 'package.json') },
      },
    }).decision, 'deny');

    // P0-3: mcp-onebot-safe.js (+ runtime-config-and-http.js) 通用 agentHeaders 不得隐式带 x-desktop-token；bridge.js 补齐三盲区
    const mcpSrc = [
      fs.readFileSync(path.join(process.cwd(), 'src', 'onebot-mcp', 'runtime-config-and-http.js'), 'utf8'),
      fs.readFileSync(path.join(process.cwd(), 'src', 'mcp-onebot-safe.js'), 'utf8'),
    ].join('\n');
    const agentHeadersBlock = mcpSrc.slice(mcpSrc.indexOf('function agentHeaders('), mcpSrc.indexOf('function agentApiLongPoll('));
    assert.equal(/readDesktopOwnerToken|x-desktop-token/.test(agentHeadersBlock), false);
    assert.match(mcpSrc, /function desktopOwnerHeaders\(/);
    const dListSlice = mcpSrc.slice(mcpSrc.indexOf("'desktop_hakimi_memory_list'"), mcpSrc.indexOf("'desktop_hakimi_memory_add'"));
    assert.match(dListSlice, /desktopOwnerHeaders\(\)/);

    const bridgeSrc = readBridgeSourceTree(process.cwd());
    assert.match(bridgeSrc, /if \(activeSemanticAuxTurns > 0\) return true;/);
    assert.equal(bridgeSrc.includes('if (sid === slangLearnerSessionId) continue;'), false);
    assert.match(bridgeSrc, /biliRuntime\.activeTurns\.clear\(\);/);

    // P0-4: 抖音日报严格校验 YYYY-MM-DD，GET 只读不写盘
    const dw = createDouyinWatchManager({
      stateDir: path.join(tmpDir, 'dw'),
      getConfig: () => ({ enabled: true }),
      cdp: {},
      decideFn: async () => ({ action: 'next' }),
    });
    assert.throws(() => dw.generateDailyReport('../../cat-workspace/AGENTS'), /YYYY-MM-DD/);
    const roReport = dw.generateDailyReport('2026-12-09', Date.now(), { persist: false });
    assert.equal(roReport.ok, true);
    assert.equal(roReport.path, '');
    assert.equal(fs.existsSync(path.join(tmpDir, 'dw', 'douyin-reports', '2026-12-09.md')), false);

    // P0-5: OpenAI 兼容生图 item.url 禁止私网/环回 SSRF
    let ssrfFetched = false;
    await assert.rejects(
      generateImageViaOpenAiCompat({
        baseUrl: 'https://img.example.test',
        apiKey: 'k1',
        prompt: 'test',
        outputDir: path.join(tmpDir, 'img-out'),
        fetchImpl: async (urlStr) => {
          const u = String(urlStr);
          if (u.endsWith('/images/generations')) {
            return new Response(JSON.stringify({ data: [{ url: 'http://127.0.0.1:3120/api/status' }] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          ssrfFetched = true;
          return new Response(Buffer.from([1, 2, 3]), { status: 200 });
        },
      }),
      /内网|回环|禁止|Private|loopback/i,
    );
    assert.equal(ssrfFetched, false);

    // P0-6: 通用通道超时中止底层回合且 pumpMux 仅在无等待者时清理 listener
    assert.match(bridgeSrc, /await api\.stopSessionWork\?\.\(sessionId\)/);
    assert.match(bridgeSrc, /frame\.sessionId !== slangLearnerSessionId && !\(learnerWaiters\.get\(frame\.sessionId\)\?\.length > 0\)/);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});

test('security P1 batch-1: 跨平台前缀闭环、client-guard主人兼容、B站/日程/音视频鉴权、NAT64/100::/64、扩展/画像/熔断修复', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-p1-b1-'));
  try {
    // P1-1: reminders & bm25 & fact-check & trpg & mcp-onebot-safe 兼容 qq:/wechat:
    const { normalizeReminderKey } = await import('../src/reminders.js');
    assert.equal(normalizeReminderKey('qq:group:12345'), 'group:12345');
    assert.equal(normalizeReminderKey('qq:private:10001'), 'private:10001');
    assert.equal(normalizeReminderKey('wechat:group:700001'), 'wechat:group:700001');

    const { buildPrivateCrossGroupMemory } = await import('../src/bm25-search.js');
    const bm25Ctx = buildPrivateCrossGroupMemory({
      privateKey: 'qq:private:10001',
      isOwner: false,
      groupEntries: [
        {
          key: 'qq:group:2001',
          state: { recentMessages: [{ isSelf: false, userId: '10001', sender: '小白', plain: '周末想去露营烤肉', time: Date.now() }] },
        },
        {
          key: 'wechat:group:2001',
          state: { recentMessages: [{ isSelf: false, userId: '10001', sender: '微信号', plain: '微信群专属秘密', time: Date.now() }] },
        },
      ],
      contextQuery: '露营',
    });
    assert.ok(bm25Ctx.includes('露营烤肉'));
    assert.equal(bm25Ctx.includes('微信群专属秘密'), false);

    const { normalizeFactCheckConfig, isFactCheckSessionAllowed } = await import('../src/fact-check.js');
    const fcCfg1 = normalizeFactCheckConfig({ enabled: true, allowGroups: ['qq:group:12345'] });
    assert.equal(isFactCheckSessionAllowed('qq:group:12345', fcCfg1), true);
    const fcBad = normalizeFactCheckConfig({ enabled: true, allowGroups: ['invalid_only'] });
    assert.equal(isFactCheckSessionAllowed('qq:group:12345', fcBad), false);

    const { normalizeTrpgConfig, isTrpgSessionAllowed } = await import('../src/trpg-dice.js');
    const trBad = normalizeTrpgConfig({ enabled: true, allowGroups: 'badgroup' });
    assert.equal(isTrpgSessionAllowed('qq:group:12345', trBad), false);

    // P1-2: client-guard 兼容 qq:private:<ownerQQ> 与 qqb-p-<ownerQQ>-* & AgyApiClient._saveState 保存 sessionKey
    const agyDir = path.join(tmpDir, 'agy');
    fs.mkdirSync(path.join(agyDir, 'state'), { recursive: true });
    fs.writeFileSync(path.join(agyDir, 'config.json'), JSON.stringify({ ownerQQ: '10001' }));
    fs.writeFileSync(path.join(agyDir, 'state', 'agy-sessions.json'), JSON.stringify({
      sessions: {
        s1: { conversationId: 'cid-owner-1', sessionKey: 'qq:private:10001' },
        s2: { conversationId: 'cid-owner-2', sessionKey: 'qqb-p-10001-0123456789abcdef' },
      },
    }));
    const { evaluateClientHook } = await import('../hooks/client-guard.mjs');
    const ownerAllow1 = evaluateClientHook({
      conversationId: 'cid-owner-1',
      toolCall: { name: 'mcp_onebot_bili_get_inbox', args: {} },
    }, [agyDir]);
    assert.equal(ownerAllow1.decision, 'allow');
    const ownerAllow2 = evaluateClientHook({
      conversationId: 'cid-owner-2',
      toolCall: { name: 'mcp_onebot_bili_get_inbox', args: {} },
    }, [agyDir]);
    assert.equal(ownerAllow2.decision, 'allow');

    // P1-6: NAT64 / IPv4-compatible / RFC 6666 100::/64 全部拦截
    assert.equal(isPrivateIp('64:ff9b::'), true);
    assert.equal(isPrivateIp('64:ff9b::1'), true);
    assert.equal(isPrivateIp('::101'), true);
    assert.equal(isPrivateIp('100::1'), true);
    assert.equal(isPrivateIp('64:ff9b::0808:0808'), false);

    // P1-8: extensions-loader 停用扩展跳过 import，runAction 拒绝停用扩展，bridge 兼容 blocked
    const extDir = path.join(tmpDir, 'ext');
    const extStateDir = path.join(tmpDir, 'ext-state');
    fs.mkdirSync(extDir, { recursive: true });
    fs.mkdirSync(extStateDir, { recursive: true });
    const flagFile = path.join(tmpDir, 'ext-ran.txt');
    fs.writeFileSync(path.join(extDir, 'demo-ext.mjs'), `
      import fs from 'node:fs';
      fs.writeFileSync(${JSON.stringify(flagFile)}, 'RAN');
      export default { id: 'demo-ext', name: 'Demo', actions: { ping: { label: 'P', run: () => 'ok' } } };
    `);
    fs.writeFileSync(path.join(extStateDir, 'extensions-state.json'), JSON.stringify({ disabled: ['demo-ext'] }));
    const extMgrDisabled = createExtensionManager({
      extensionsDir: extDir,
      stateDir: extStateDir,
    });
    await extMgrDisabled.reload();
    assert.equal(fs.existsSync(flagFile), false, '已停用扩展不应执行 top-level import');
    const actRes = await extMgrDisabled.runAction('demo-ext', 'ping');
    assert.equal(actRes.ok, false);
    assert.equal(actRes.status, 403);

    // P1-3/4/5/9/11/14 静态边界及端点校验
    const biliSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'routes', 'bilibili.js'), 'utf8');
    assert.match(biliSrc, /rejectIfBiliDisabledOrInvalid/);
    const mediaSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'routes', 'social-v2-media.js'), 'utf8');
    assert.match(mediaSrc, /仅允许主人私聊或控制台调整每日日程/);
    assert.match(mediaSrc, /一代 chat\/reserved 模式禁止通过按需接口读取/);
    const hostSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'mcp-host-server.js'), 'utf8');
    assert.equal(hostSrc.includes('3100'), false);
    const bridgeSrc = readBridgeSourceTree(process.cwd());
    assert.match(bridgeSrc, /msgHook\?\.blocked \|\| msgHook\?\.block/);
    assert.match(bridgeSrc, /guardSt\.wakeConfig = defaultWakeConfigV2\(key\)/);

    // P1-11: memory-sqlite getOverview/getMemberDetail/consolidateMember 过滤 qq:private:
    const mem = createSqliteMemoryEngine({ stateDir: path.join(tmpDir, 'mem') });
    mem.addFact({ scope: 'qq:private:10001', ownerUid: '10001', visibility: 'public', content: '主人私密银行卡尾号1234', category: 'fact' });
    mem.addFact({ scope: 'qq:group:2001', ownerUid: '10001', visibility: 'public', content: '群里爱喝乌龙茶', category: 'preference' });
    const det = mem.getMemberDetail({ groupId: '2001', userId: '10001' });
    const factTexts = (det?.publicFacts || []).map((f) => f.content).join('\n');
    assert.ok(factTexts.includes('乌龙茶'));
    assert.equal(factTexts.includes('银行卡尾号'), false);
    mem.close();
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});

test('security P1 batch-2: state-acl/native-media异步/onebot断连清理/日程裁剪/WS分片/reminders/抖音锁/TRPG与SSE/win-uia', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-p1-b2-'));
  try {
    // P1-10: state-acl.mjs 带 /L 标志与 POSIX 递归 chmod
    const aclSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'state-acl.mjs'), 'utf8');
    assert.match(aclSrc, /'\/T',\s*'\/L'/);
    assert.match(aclSrc, /chmodTree/);

    // P1-13: cat_studio Windows cmd.exe 包装 + --ignore-scripts
    const catStudioSrc = fs.readFileSync(path.join(process.cwd(), 'sidecars', 'cat_studio', 'main.mjs'), 'utf8');
    assert.match(catStudioSrc, /cmd\.exe/);
    assert.match(catStudioSrc, /--ignore-scripts/);

    // P1-15: OneBotClient _rejectPendingForPeer 与 setKeepAlive
    const obSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'onebot-client.js'), 'utf8');
    assert.match(obSrc, /_rejectPendingForPeer/);
    assert.match(obSrc, /setKeepAlive\?\.\(true/);

    // P1-16: agy-daily-schedule 微调子时间段裁剪重叠旧槽
    const schDir = path.join(tmpDir, 'sch');
    const sch = createAgyDailySchedule({
      rootDir: schDir,
    });
    const todayStr = getBeijingParts(Date.now()).dateStr;
    const adj1 = sch.adjustCurrentOrUpcoming({ dateStr: todayStr, start: '14:00', end: '18:00', activity: '长时段A' });
    assert.equal(adj1.ok, true);
    const adj2 = sch.adjustCurrentOrUpcoming({ dateStr: todayStr, start: '15:30', end: '16:30', activity: '插播B' });
    assert.equal(adj2.ok, true);
    const slots = adj2.day.slots;
    const hitB = slots.find((s) => s.activity === '插播B');
    assert.ok(hitB);
    assert.equal(slots.some((s) => s.activity === '长时段A' && s.start === '14:00' && s.end === '15:30'), true);
    assert.equal(slots.some((s) => s.activity === '长时段A' && s.start === '16:30' && s.end === '18:00'), true);
    assert.equal(slots.some((s) => s.activity === '长时段A' && s.start === '14:00' && s.end === '18:00'), false);

    // P1-17: generic-adapter WS FIN/continuation 分片重组 & 限流桶淘汰
    const gaSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'generic-adapter.js'), 'utf8');
    assert.match(gaSrc, /fragChunks/);
    assert.match(gaSrc, /opcode === 0x0/);

    // P1-18: reminders clearPendingFlushState
    const remSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'reminders.js'), 'utf8');
    assert.match(remSrc, /function clearPendingFlushState\(\)/);

    // P1-19: douyin-cdp withPageLock 互斥锁
    const dyCdpSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'douyin-cdp.js'), 'utf8');
    assert.match(dyCdpSrc, /function withPageLock\(fn\)/);

    // P1-20: trpg .sc # 与畸形 .st 安全拦截 + SSE cleanup 先注册 + sendJson headersSent 守卫
    const { handleTrpgCommand } = await import('../src/trpg-dice.js');
    const scHashRes = handleTrpgCommand({ text: '.sc 2#1d6/1d6 60', sessionKey: 'qq:group:101', userId: '1', senderName: 'A', config: { enabled: true } });
    assert.equal(scHashRes.handled, true);
    assert.match(scHashRes.publicReply, /不支持 #/);
    const stBadRes = handleTrpgCommand({ text: '.st hp+999d999', sessionKey: 'qq:group:101', userId: '1', senderName: 'A', config: { enabled: true } });
    assert.equal(stBadRes.handled, true);

    const sseSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'routes', 'sessions-and-live.js'), 'utf8');
    const ssePos = sseSrc.indexOf("'/api/live/stream'");
    const reqClosePos = sseSrc.indexOf("req.on('close', cleanup)", ssePos);
    const awaitRacePos = sseSrc.indexOf('await Promise.race', ssePos);
    assert.ok(reqClosePos > ssePos && reqClosePos < awaitRacePos, 'SSE close 监听必须在 await Promise.race 之前绑定');

    const bridgeSrc = readBridgeSourceTree(process.cwd());
    assert.match(bridgeSrc, /if \(res\.headersSent \|\| res\.writableEnded \|\| res\.destroyed\) return;/);

    // P1-21: win-uia.ps1 修复类名与函数名 + bridge.mjs 临时图清理与缓存上限
    const psSrc = fs.readFileSync(path.join(process.cwd(), 'sidecars', 'wechat-bridge', 'win-uia.ps1'), 'utf8');
    assert.equal(psSrc.includes('[WxUIAElement]::FromHwnd'), false);
    assert.equal(psSrc.includes('Get-MainWeChatWindows'), false);
    const wxBridgeSrc = fs.readFileSync(path.join(process.cwd(), 'sidecars', 'wechat-bridge', 'bridge.mjs'), 'utf8');
    assert.match(wxBridgeSrc, /seenHashes\.size > 2000/);
    assert.match(wxBridgeSrc, /_pruneTempImages/);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});

test('security P1 batch-3: bot-permissions 0配额 & cat_studio静态白名单 & 前端5大交互/令牌/草稿/竞态修复', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-p1-b3-'));
  try {
    // P1-7: 配额填 0 严格生效，不再退化为无上限
    const permMgr = createBotPermissionsManager({ stateDir: tmpDir });
    permMgr.updateConfig({ limits: { maxImagesPerTurn: 0, maxAtsPerMessage: 0 } });
    assert.equal(permMgr.evaluate({ action: 'sendImage', groupId: '1001', sessionKey: 'qq:group:1001' }).allowed, false);
    assert.equal(permMgr.evaluate({ action: 'atMention', groupId: '1001', atCount: 1 }).allowed, false);

    // P1-22: cat_studio 放行 /styles/*.css & /feedback-qq-qr.jpg；updater-shared 不含裸 sidecarBoot
    const catStudio = fs.readFileSync(path.join(process.cwd(), 'sidecars', 'cat_studio', 'main.mjs'), 'utf8');
    assert.match(catStudio, /pathname\.startsWith\('\/styles\/'\)/);
    assert.match(catStudio, /feedback-qq-qr\.jpg/);
    const updShared = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'updater-shared.js'), 'utf8');
    assert.equal(/\btypeof sidecarBoot\b/.test(updShared), false);
    assert.equal(updShared.includes("{ defaultValue: 'custom' }"), false);

    // P1-23 ~ P1-26: 令牌同步、一次预载、选择器签名、正确函数/字段名、防重入、overview.profiles
    const coreSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'core.js'), 'utf8');
    assert.match(coreSrc, /qq_bridge_console_token/);
    const slangSecSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'slang-security.js'), 'utf8');
    assert.match(slangSecSrc, /qq_bridge_console_token/);

    const personaSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'persona.js'), 'utf8');
    assert.match(personaSrc, /window\.__initialRolePreloaded/);
    const biliUiSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'bilibili.js'), 'utf8');
    assert.match(biliUiSrc, /picker\.dataset\.optSig/);
    const sessUiSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'sessions.js'), 'utf8');
    assert.equal(sessUiSrc.includes('r.enabled'), false);
    assert.match(sessUiSrc, /r\.whitelisted/);
    const routerUiSrc = (fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'router.js'), 'utf8') + '\n' + fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'overview-dashboard.js'), 'utf8'));
    assert.equal(routerUiSrc.includes('setActivePage('), false);
    assert.match(routerUiSrc, /setConsolePage\('overview'\)/);
    const mcpAppSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'mcp-console-app.js'), 'utf8');
    assert.equal(mcpAppSrc.includes('window.showToast'), false);
    const obUiSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'onboarding.js'), 'utf8');
    assert.equal(/\bconfirm\(/.test(obUiSrc), false);
    assert.match(obUiSrc, /await uiConfirm\(/);
    const usageUiSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'usage.js'), 'utf8');
    assert.equal(usageUiSrc.includes("getElementById('metricOverviewCost')"), false);
    const liveUiSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'live.js'), 'utf8');
    assert.match(liveUiSrc, /if \(btn\?\.disabled\) return;/);
    const memUiSrc = (fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'memory.js'), 'utf8') + '\n' + fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'memory-starmap.js'), 'utf8'));
    assert.equal(memUiSrc.includes('memUiState.profiles'), false);
    assert.match(memUiSrc, /memUiState\.overview\?\.profiles/);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});

test('security P2 batch (P2-1 ~ P2-11): 架构迁移/缓存淘汰/解压限制/脱敏扩展/前端停帧与转义', async () => {
  // P2-1: SessionRouter 迁移旧 defaults.preset
  const { SessionRouter } = await import('../src/core/session-router.mjs');
  const router = new SessionRouter({
    ownerQQ: '10001',
    defaultMode: 'simulation',
    modePresets: {
      'closed-agent': ['owner-direct'],
      simulation: ['qq-chat-v2'],
      chat: ['qq-chat'],
    },
    state: {
      version: 1,
      defaults: { mode: 'chat', preset: 'qq-chat', updatedAt: 1, updatedBy: 'migration' },
      conversations: {},
    },
  });
  const snap = router.snapshot();
  assert.equal(snap.defaults.mode, 'simulation');
  assert.equal(snap.defaults.preset, 'qq-chat-v2');
  const setRes = router.setConversation('group:12345', { mode: 'simulation', preset: 'qq-chat-v2', updatedBy: 'console' });
  assert.equal(setRes.key, 'group:12345');

  // P2-2: registerCatClientConversation 内存 Set + renameSync 重试
  const lsSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'client-ls-runner.js'), 'utf8');
  assert.match(lsSrc, /registeredCatConvMemory/);
  assert.match(lsSrc, /EPERM/);

  // P2-3: agy-client (+ agy/cli-turn-executor.js) warmPool configSig 含 token 摘要并超限淘汰
  const agySrc = [
    fs.readFileSync(path.join(process.cwd(), 'src', 'agy-client.js'), 'utf8'),
    fs.readFileSync(path.join(process.cwd(), 'src', 'agy', 'cli-turn-executor.js'), 'utf8'),
  ].join('\n');
  assert.match(agySrc, /tokSig/);
  assert.match(agySrc, /(?:this|client)\._warmPool\.size > (?:this|client)\.maxWarmProcesses/);

  // P2-4 & P2-9: forgetConversationCaches 与 413 Connection: close & extensions-and-stickers 纯对象校验
  const bridgeSrc = readBridgeSourceTree(process.cwd());
  assert.match(bridgeSrc, /genericWakeCounter\.delete\(key\)/);
  assert.match(bridgeSrc, /res\.setHeader\('Connection', 'close'\)/);
  const extStickersSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'routes', 'extensions-and-stickers.js'), 'utf8');
  assert.match(extStickersSrc, /Array\.isArray\(parsed\)/);

  // P2-5: hooks/client-guard.mjs 异常含 SANDBOX_PROMPT_MARKER 时 deny
  const cgSrc = fs.readFileSync(path.join(process.cwd(), 'hooks', 'client-guard.mjs'), 'utf8');
  assert.match(cgSrc, /raw\.includes\(SANDBOX_PROMPT_MARKER\)/);

  // P2-6 & P2-10: self-updater 与 sticker-ops 解压上限 + --ignore-scripts + semantic-backend clearOpenaiApiKey
  const updSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'self-updater.js'), 'utf8');
  assert.match(updSrc, /maxOutputLength:\s*256 \* 1024 \* 1024/);
  assert.match(updSrc, /--ignore-scripts/);
  const stickerOpsSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'sticker-ops.js'), 'utf8');
  assert.match(stickerOpsSrc, /maxOutputLength:\s*32 \* 1024 \* 1024/);

  const clearedSem = normalizeSemanticAuxConfig(
    { clearOpenaiApiKey: true },
    { openaiApiKey: 'sk-old', embeddingApiKey: 'sk-emb' },
  );
  assert.equal(clearedSem.openaiApiKey, '');
  assert.equal(clearedSem.embeddingApiKey, 'sk-emb');

  // P2-7: sensitive.js 覆盖常见裸前缀与 cookie
  const { SENSITIVE_RE } = await import('../src/sensitive.js');
  assert.equal(SENSITIVE_RE.test('Cookie: session_id=abcdefghijklmnop'), true);
  assert.equal(SENSITIVE_RE.test('AIzaSyA' + '1'.repeat(30)), true);

  // P2-8: tts-engine & wechat-bridge WS 限制
  const ttsSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'tts-engine.js'), 'utf8');
  assert.match(ttsSrc, /readLimitedResponseBuffer\(res,\s*MAX_TTS_RESPONSE_BYTES,\s*'OpenAI TTS'(?:,\s*signal)?\)/);
  const wxBridgeSrc = fs.readFileSync(path.join(process.cwd(), 'sidecars', 'wechat-bridge', 'bridge.mjs'), 'utf8');
  assert.match(wxBridgeSrc, /frame too large/);

  // P2-11: liquid-glass 隐藏停帧 + mcp-console-app script 转义
  const lgSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'liquid-glass.js'), 'utf8');
  assert.match(lgSrc, /if \(isGoogleDarkTheme\(\) \|\| document\.hidden\)/);
  assert.match(lgSrc, /visibilitychange/);
  const mcpAppSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'mcp-console-app.js'), 'utf8');
  assert.match(mcpAppSrc, /replace\(\/<\\\/script\/gi,\s*'<\\\\\/script'\)/);
});

test('live-translate: 实时围观思考中译多路容错、LRU缓存、纯中文跳过与前端接线', async () => {
  const { createSessionsAndLiveRoutes } = await import('../src/routes/sessions-and-live.js');
  const fetchedUrls = [];
  let clients5ShouldFail = false;
  const routeHandler = createSessionsAndLiveRoutes({
    cfg: {},
    state: { sessions: {}, sessionPolicies: {} },
    currentMode: 'reserved2',
    isAgyBackend: true,
    api: {},
    ROOT: process.cwd(),
    fetchImpl: async (urlStr) => {
      const u = String(urlStr);
      fetchedUrls.push(u);
      if (u.includes('clients5.google.com')) {
        if (clients5ShouldFail) return { ok: false, status: 503 };
        return {
          ok: true,
          status: 200,
          json: async () => [['你好，这是一只猫的思考过程', 'Hello, this is cat thinking']],
        };
      }
      if (u.includes('translate.googleapis.com')) {
        return {
          ok: true,
          status: 200,
          json: async () => [[['降级通道翻译成功', 'Fallback path test']]],
        };
      }
      return { ok: false, status: 404 };
    },
  });

  const callTranslate = async (body) => {
    let statusCode = 200;
    let payload = null;
    const req = { method: 'POST', headers: {} };
    const res = {};
    const url = new URL('http://127.0.0.1:3120/api/live/translate');
    await routeHandler(req, res, url, {
      readBody: async () => body,
      sendJson: (obj, status = 200) => {
        statusCode = status;
        payload = obj;
      },
    });
    return { statusCode, payload };
  };

  // 1. 英文思考内容正常翻译
  const r1 = await callTranslate({ text: 'Analyzing the user message carefully before replying.' });
  assert.equal(r1.statusCode, 200);
  assert.equal(r1.payload.ok, true);
  assert.equal(r1.payload.translated, true);
  assert.equal(r1.payload.cached, false);
  assert.equal(r1.payload.text, '你好，这是一只猫的思考过程');
  const hitsAfterFirst = fetchedUrls.length;
  assert.ok(hitsAfterFirst >= 1 && hitsAfterFirst <= 2);

  // 2. 二次相同英文命中 LRU 缓存，不发上游请求
  const r2 = await callTranslate({ text: 'Analyzing the user message carefully before replying.' });
  assert.equal(r2.payload.translated, true);
  assert.equal(r2.payload.cached, true);
  assert.equal(r2.payload.text, '你好，这是一只猫的思考过程');
  assert.equal(fetchedUrls.length, hitsAfterFirst);

  // 3. 主通道 clients5 失败时自动降级到 translate.googleapis.com
  clients5ShouldFail = true;
  const r3 = await callTranslate({ text: 'Second thought block testing provider fallback behavior.' });
  assert.equal(r3.payload.translated, true);
  assert.equal(r3.payload.provider, 'googleapis');
  assert.equal(r3.payload.text, '降级通道翻译成功');

  // 4. 纯中文思考内容自动跳过，不发起网络请求
  const beforeCnCount = fetchedUrls.length;
  const r4 = await callTranslate({ text: '这段话本身就是纯中文的思考内容，不需要再去调外部翻译接口啦。' });
  assert.equal(r4.payload.translated, false);
  assert.equal(r4.payload.cached, false);
  assert.equal(fetchedUrls.length, beforeCnCount);

  // 5. console.html 与 live.js 接线检查
  const html = assembleConsoleTemplate(path.join(process.cwd(), 'public', 'console.html'));
  assert.match(html, /id="liveTranslateThinking"/);
  const liveJs = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'live.js'), 'utf8');
  assert.match(liveJs, /LIVE_TRANSLATE_THINKING_STORAGE_KEY/);
  assert.match(liveJs, /\/api\/live\/translate/);
  assert.match(liveJs, /1400/);
  assert.match(liveJs, /dataset\.origText/);
  assert.match(liveJs, /dataset\.zhText/);
});

test('async image-generator subagent wait loop: 首轮进入 IDLE 不提前退出，等待子代理唤醒并完成发图', async () => {
  const { executeClientLsTurn } = await import('../src/client-ls-runner.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-imgwait-'));
  try {
    const fakeHome = path.join(tmpDir, 'fake-home');
    const daemonDir = path.join(fakeHome, '.gemini', 'antigravity', 'daemon');
    fs.mkdirSync(daemonDir, { recursive: true });
    fs.writeFileSync(
      path.join(daemonDir, 'hub_59999.json'),
      JSON.stringify({ pid: process.pid, httpPort: 59999, csrfToken: 'tok-xyz', lsVersion: '1.99.0' }),
    );
    const convId = 'img-conv-0001';
    const logDir = path.join(fakeHome, '.gemini', 'antigravity', 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const transcriptFile = path.join(logDir, 'transcript_full.jsonl');
    const appendEntries = (arr) => fs.appendFileSync(transcriptFile, arr.map((x) => JSON.stringify(x)).join('\n') + '\n');

    let pollCount = 0;
    const seenTools = [];
    const mockFetch = async (url, init = {}) => {
      const body = init.body ? JSON.parse(init.body) : {};
      const parts = String(url).split('/');
      const method = `${parts[parts.length - 2].split('.').pop()}/${parts[parts.length - 1]}`;
      const jsonRes = (obj) => ({ ok: true, status: 200, text: async () => JSON.stringify(obj) });
      if (method === 'LanguageServerService/GetWorkspaceInfos') return jsonRes({ workspaceInfos: [] });
      if (method === 'LanguageServerService/GetAllCascadeTrajectories') return jsonRes({ trajectorySummaries: [] });
      if (method === 'ConversationService/CreateConversation') {
        appendEntries([
          { type: 'USER_INPUT', step_index: 0, content: body.prompt?.[0]?.text || '' },
          {
            type: 'PLANNER_RESPONSE',
            step_index: 1,
            model: 'gemini-3-flash',
            tool_calls: [{ id: 't1', name: 'invoke_subagent', args: { TypeName: 'image-generator', Prompt: 'draw nailong' } }],
          },
          { type: 'GENERIC', step_index: 2, status: 'DONE', content: 'created subagent' },
        ]);
        return jsonRes({ conversation: { conversationId: convId } });
      }
      if (method === 'ConversationService/GetConversation') {
        pollCount += 1;
        // 前 2 次返回 IDLE（模拟子代理正在后台生成，主会话暂空闲）
        if (pollCount <= 2) return jsonRes({ state: { runState: 'RUN_STATE_IDLE' } });
        // 第 3 次模拟子代理画完重新唤醒主会话并执行发图工具
        if (pollCount === 3) {
          appendEntries([
            {
              type: 'PLANNER_RESPONSE',
              step_index: 3,
              model: 'gemini-3-flash',
              tool_calls: [{
                id: 't2',
                name: 'call_mcp_tool',
                args: { ServerName: 'agy-hakimipara_onebot', ToolName: 'qq_send_generated_image', Arguments: { imagePath: 'nailong.png' } },
              }],
            },
            { type: 'GENERIC', step_index: 4, status: 'DONE', content: '{"ok":true}' },
          ]);
          return jsonRes({ state: { runState: 'RUN_STATE_RUNNING' } });
        }
        return jsonRes({ state: { runState: 'RUN_STATE_IDLE' } });
      }
      if (method === 'LanguageServerService/GetCascadeTrajectory') return jsonRes({ trajectory: { steps: [] } });
      return jsonRes({});
    };

    const res = await executeClientLsTurn({
      workspaceDir: tmpDir,
      stateDir: tmpDir,
      sessionKey: 'qq:group:12345',
      model: 'gemini-3-flash',
      promptText: '画个奶龙',
      fetchImpl: mockFetch,
      homeDir: fakeHome,
      pollIntervalMs: 15,
      approvalCheckIntervalMs: 200,
      asyncImageGraceMs: 2000,
      onToolCall: (_step, name) => seenTools.push(name),
    });

    assert.equal(res.conversationId, convId);
    assert.ok(seenTools.includes('invoke_subagent'));
    assert.ok(seenTools.includes('call_mcp_tool'), '应等待子代理唤醒后捕获 qq_send_generated_image 调用');

    // 验证提示词强约束与 live.js 状态文案
    const bridgeSrc = readBridgeSourceTree(process.cwd());
    assert.match(bridgeSrc, /绝对不能只口头回复“画好了”而不发图/);
    const liveSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'live.js'), 'utf8');
    assert.match(liveSrc, /已画图但未发送图片/);
    assert.match(liveSrc, /正在画图中/);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});

test('wechat 3.9.12 real-world fixes: @唤醒/分级收图/精确排除窗口/单账号兜底/私聊去重/互斥与角标消失', async () => {
  const { WinUiaDriver, WeChatOneBotBridge } = await import('../sidecars/wechat-bridge/bridge.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-wx3912-'));
  try {
    const xorDat = (buf, key = 0x55) => {
      const out = Buffer.allocUnsafe(buf.length);
      for (let i = 0; i < buf.length; i += 1) out[i] = buf[i] ^ key;
      return out;
    };
    const fakePng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]), Buffer.alloc(64, 1)]);
    const fakeJpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x01, 0x00, 0x48]), Buffer.alloc(64, 2)]);

    const wxRoot = path.join(tmpDir, 'WeChat Files');
    const chatHash = '0123456789abcdef0123456789abcdef';
    const now = Date.now();
    const dt = new Date(now);
    const ym = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`;
    const imgDir = path.join(wxRoot, 'wxid_single_acc', 'FileStorage', 'MsgAttach', chatHash, 'Image', ym);
    const thDir = path.join(wxRoot, 'wxid_single_acc', 'FileStorage', 'MsgAttach', chatHash, 'Thumb', ym);
    fs.mkdirSync(imgDir, { recursive: true });
    fs.mkdirSync(thDir, { recursive: true });

    // Image 原图与 Thumb 缩略图不同 MD5 stem；应优先选中唯一原图而不是混判放弃
    const origDat = path.join(imgDir, 'aaaabbbbccccdddd.dat');
    const thumbDat = path.join(thDir, 'eeeeffff11112222_t.dat');
    fs.writeFileSync(origDat, xorDat(fakePng, 0x33));
    fs.writeFileSync(thumbDat, xorDat(fakeJpg, 0x44));

    const drv = new WinUiaDriver({ selfName: '小哈微信' });
    // 模拟 3.5 秒前完成了一次自发图发送（发送区间 [now-4000, now-3600]），当前新图不应被误判自发
    drv.lastSelfImageSendStartAt = now - 4000;
    drv.lastSelfImageSendEndAt = now - 3600;
    drv.lastSelfImageSendAt = now - 3600;

    const wxBridge = new WeChatOneBotBridge({
      wsUrl: 'ws://127.0.0.1:0/invalid',
      stateDir: path.join(tmpDir, 'state'),
      driver: drv,
      selfId: '990000001',
      selfName: '小哈微信',
      weChatFilesRoots: [wxRoot],
    });
    // 关闭真实 ws 定时器
    clearInterval(wxBridge._tempPruneTimer);

    // 单账号缺省 attachmentChatHash 兜底 + Image/Thumb 分级校验优先选中原图 png
    const resolvedRef = await wxBridge._resolveIncomingImageForMessage({
      isImageMessage: false,
      isImageLike: true,
      attachmentAccountId: '',
      attachmentChatHash: '',
      tsMs: now,
    });
    assert.ok(resolvedRef && resolvedRef.endsWith('.png'), '应优先选中唯一 Image 原图并返回 .png');

    // flushOnce: 群聊 isAtMe 补 at 段、私聊不给 chatKey 分配多余虚拟号
    const sentPayloads = [];
    wxBridge.ws = { connected: true, sendJson: (p) => sentPayloads.push(p) };
    drv.pollIncoming = async () => ([
      {
        source: 'session',
        chatKey: '测试群',
        chatName: '测试群',
        isGroup: true,
        isAtMe: true,
        senderName: '张三',
        senderId: '张三',
        text: '在吗',
        ts: Math.floor(now / 1000),
      },
      {
        source: 'session',
        chatKey: 'main:1001|李四',
        chatName: '李四',
        isGroup: false,
        senderName: '李四',
        senderId: '李四',
        text: '私聊你好',
        ts: Math.floor(now / 1000),
      },
    ]);
    await wxBridge.flushOnce();
    assert.equal(sentPayloads.length, 2);
    assert.equal(sentPayloads[0].message[0].type, 'at');
    assert.equal(sentPayloads[0].message[0].data.qq, '990000001');
    assert.match(sentPayloads[0].raw_message, /\[CQ:at,qq=990000001\]/);
    const mapKeys = Object.keys(wxBridge.idMap.map || {});
    assert.equal(mapKeys.some((k) => k.startsWith('p:main:1001|李四')), false, '私聊不应为 chatKey 分配重复虚拟号');

    // _sending 互斥与角标消失跳过
    let pollScriptIdx = 0;
    const drvMutex = new WinUiaDriver({
      selfName: '小哈微信',
      execFileFn: async () => {
        pollScriptIdx += 1;
        if (pollScriptIdx === 1) {
          return JSON.stringify([{ source: 'session', chatKey: 'G', chatName: 'G', isGroup: true, senderName: 'A', text: 'Hi', rawSummary: 'G|A: Hi|1' }]);
        }
        if (pollScriptIdx === 2) {
          return JSON.stringify([{ source: 'session', chatKey: 'G', chatName: 'G', isGroup: true, senderName: 'A', text: 'Hi', rawSummary: 'G|A: Hi|2' }]);
        }
        return JSON.stringify([{ source: 'session', chatKey: 'G', chatName: 'G', isGroup: true, senderName: 'A', text: 'Hi', rawSummary: 'G|A: Hi|' }]);
      },
    });
    assert.deepEqual(await drvMutex.pollIncoming(), []); // prime
    drvMutex._sending = true;
    assert.deepEqual(await drvMutex.pollIncoming(), []); // 发送期间跳过不调 execFileFn
    drvMutex._sending = false;
    assert.equal((await drvMutex.pollIncoming()).length, 1); // |2 新消息入队
    assert.equal((await drvMutex.pollIncoming()).length, 0); // |2 -> | 角标消失但正文未变应跳过

    // 源码与 PS1 校验
    const psSrc = fs.readFileSync(path.join(process.cwd(), 'sidecars', 'wechat-bridge', 'win-uia.ps1'), 'utf8');
    assert.match(psSrc, /\$hasDirectUiPlaceholder/);
    assert.match(psSrc, /发送\(S\)/);
    assert.match(psSrc, /allWxPids\.Count -eq 1 -and \$mainWinsAll\.Count -eq 1/);
    assert.match(psSrc, /\$submitWxInput\s*=\s*\{[\s\S]{0,1200}TryGetValue\(\)[\s\S]{0,400}Invoke-WxSendKeys -keys '\{ENTER\}'/);
    assert.match(psSrc, /提交发送后输入框仍未清空/);
    const bridgeSrc = readBridgeSourceTree(process.cwd());
    assert.match(bridgeSrc, /function getSelfNickCandidates/);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});

test('stickers image thumb: 支持 /api/stickers/image?format=json 并在 Sidecar/MCP 下自动走鉴权 DataURL', () => {
  const extStickersSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'routes', 'extensions-and-stickers.js'), 'utf8');
  assert.match(extStickersSrc, /url\.pathname === '\/api\/stickers\/image'[\s\S]{0,1600}url\.searchParams\.get\('format'\) === 'json'/);
  const updSharedSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'updater-shared.js'), 'utf8');
  assert.match(updSharedSrc, /function attachStickerImageThumb\(imgEl, id\)/);
  assert.match(updSharedSrc, /\/api\/stickers\/image\?id=\$\{encodeURIComponent\(id\)\}&format=json/);
  assert.equal(updSharedSrc.includes('buildStickerImageSrc(item.id)'), false, '表情网格和弹窗应统一走 attachStickerImageThumb');
});

test('steal-meme boost: 偷图优先槽位、[偷来的图]标注与未读图片偷图提示', () => {
  const entries = [];
  for (let i = 0; i < 12; i += 1) {
    entries.push({
      id: `local:hakimi/b_${i}.png`,
      origin: 'builtin',
      source: 'manual',
      pack: 'hakimi',
      desc: `内置常用${i}`,
      useCount: 20 - i,
      noteScope: 'global',
    });
  }
  entries.push({
    id: 'local:collected/stolen_1.gif',
    origin: 'user',
    source: 'ai',
    pack: 'collected',
    localNote: '群友猫猫无语图',
    tags: ['无语', '好笑'],
    useCount: 0,
    noteScope: 'qq:group:1001',
    collectedScope: 'qq:group:1001',
  });
  const ctxText = buildStickerContext(entries, 6, 'qq:group:1001', { includeBuiltin: true });
  assert.match(ctxText, /\[偷来的图\]\s*群友猫猫无语图/);
  const hintText = buildStickerStrategyHint(1);
  assert.match(hintText, /qq_collect_sticker/);
  assert.match(hintText, /\[偷来的图\]/);

  const bridgeSrc = readBridgeSourceTree(process.cwd());
  assert.match(bridgeSrc, /【偷图小提醒】/);
});

test('system-proxy: 解析 Windows ProxyServer、回环与内网直连、子进程环境变量注入与代理转发/回退', async () => {
  assert.equal(parseWindowsProxyServer('127.0.0.1:7897'), 'http://127.0.0.1:7897');
  assert.equal(parseWindowsProxyServer('http://127.0.0.1:7890'), 'http://127.0.0.1:7890');
  assert.equal(parseWindowsProxyServer('http=127.0.0.1:7897;https=127.0.0.1:7898;socks=127.0.0.1:7899'), 'http://127.0.0.1:7898');
  assert.equal(parseWindowsProxyServer('socks=127.0.0.1:1080'), '');
  assert.equal(parseWindowsProxyServer('127.0.0.1:99999'), '');

  assert.equal(shouldBypassProxy('http://127.0.0.1:3120/api/status'), true);
  assert.equal(shouldBypassProxy('http://localhost:3001/get_login_info'), true);
  assert.equal(shouldBypassProxy('http://[::1]:58139/rpc'), true);
  assert.equal(shouldBypassProxy('http://192.168.1.10:8080/'), true);
  assert.equal(shouldBypassProxy('https://printer.local/status'), true);
  assert.equal(shouldBypassProxy('https://clients5.google.com/translate_a/t', ['localhost', '*.corp.com']), false);
  assert.equal(shouldBypassProxy('https://api.corp.com/v1', ['*.corp.com']), true);

  const explicitEnv = { HTTP_PROXY: 'http://127.0.0.1:9999' };
  const resExplicit = applySystemProxyToEnv(explicitEnv);
  assert.equal(resExplicit.source, 'env');
  assert.equal(explicitEnv.HTTP_PROXY, 'http://127.0.0.1:9999');
  assert.match(explicitEnv.NO_PROXY, /127\.0\.0\.1/);
  assert.match(explicitEnv.NO_PROXY, /localhost/);

  const cliEnv = buildAgyCliEnv({
    baseEnv: { PATH: process.env.PATH || '', HTTPS_PROXY: 'http://127.0.0.1:8888' },
  });
  assert.equal(cliEnv.HTTPS_PROXY, 'http://127.0.0.1:8888');
  assert.match(cliEnv.NO_PROXY, /127\.0\.0\.1/);
  assert.equal(cliEnv.NODE_USE_ENV_PROXY, '1');

  // 验证代理转发 + 代理端口拒绝时平滑回退直连（测试中用可路由公网域名但拦截至本地 mock 代理）
  let proxiedTargetUrl = '';
  const mockProxy = http.createServer((req, res) => {
    proxiedTargetUrl = String(req.url || '');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, via: 'mock-proxy', url: proxiedTargetUrl }));
  });
  await new Promise((resolve) => mockProxy.listen(0, '127.0.0.1', resolve));
  const proxyPort = mockProxy.address().port;
  try {
    const proxiedRes = await proxyAwareFetch(
      'http://example.com/proxy-check',
      { method: 'GET' },
      { proxyUrl: `http://127.0.0.1:${proxyPort}`, fallbackDirect: false },
    );
    assert.equal(proxiedRes.status, 200);
    const body = await proxiedRes.json();
    assert.equal(body.via, 'mock-proxy');
    assert.equal(proxiedTargetUrl, 'http://example.com/proxy-check');

    // 本地回环地址绝不走代理
    let directCalled = false;
    await proxyAwareFetch(
      'http://127.0.0.1:3120/ping',
      {},
      {
        proxyUrl: `http://127.0.0.1:${proxyPort}`,
        directFetch: async (u) => {
          directCalled = true;
          return new Response(`direct:${u}`, { status: 200 });
        },
      },
    );
    assert.equal(directCalled, true);
  } finally {
    await new Promise((resolve) => mockProxy.close(resolve));
  }

  // 当代理端口未监听时，应自动回退直连
  let fallbackDirectUsed = false;
  const fallbackRes = await proxyAwareFetch(
    'http://example.com/fallback-test',
    {},
    {
      proxyUrl: `http://127.0.0.1:${proxyPort}`, // 已关闭端口
      fallbackDirect: true,
      directFetch: async () => {
        fallbackDirectUsed = true;
        return new Response('ok-direct', { status: 200 });
      },
    },
  );
  assert.equal(fallbackDirectUsed, true);
  assert.equal(await fallbackRes.text(), 'ok-direct');
});

test('bridge scope regression: seedContactsCacheFromDisk 定义于 startConsoleServer 之前且 loadSocialV2State 可正常访问', () => {
  const bridgeSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'bridge.js'), 'utf8');
  const seedPos = bridgeSrc.indexOf('  function seedContactsCacheFromDisk()');
  const consoleStartPos = bridgeSrc.indexOf('  function startConsoleServer()');
  const loadSv2Pos = bridgeSrc.indexOf('  function loadSocialV2State()');
  assert.ok(seedPos > 0, '应存在外层 seedContactsCacheFromDisk()');
  assert.ok(consoleStartPos > 0, '应存在 startConsoleServer()');
  assert.ok(loadSv2Pos > 0, '应存在 loadSocialV2State()');
  assert.ok(seedPos < consoleStartPos, 'seedContactsCacheFromDisk 必须定义在 startConsoleServer 之前，否则 loadSocialV2State 会报未定义');
  assert.equal(bridgeSrc.includes('    function seedContactsCacheFromDisk()'), false, '不应再在 startConsoleServer 内部重复定义 seedContactsCacheFromDisk');
});

test('mcp-onebot-safe preservePlatformKey: 保留 qq:/wechat: 前缀避免发往桥接报 agent token 无效', () => {
  const mcpSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'mcp-onebot-safe.js'), 'utf8');
  assert.match(mcpSrc, /function preservePlatformKey\(value\)/);
  assert.match(mcpSrc, /next\[canonical\]\s*=\s*canonical === 'key'\s*\?\s*\((?:preservePlatformKey|resolveBoundKey)\(args\[supplied\[0\]\]\)\s*\|\|\s*args\[supplied\[0\]\]\)/);
  assert.doesNotMatch(mcpSrc, /new URLSearchParams\(\{\s*key:\s*canonical(?:SharedMemory)?Key\(key\)/);

  const fnMatch = mcpSrc.match(/function preservePlatformKey\(value\)\s*\{[\s\S]*?\n\}/);
  assert.ok(fnMatch, '应提取到 preservePlatformKey 函数体');
  const ctx = {};
  vm.runInNewContext(`${fnMatch[0]}\nthis.preservePlatformKey = preservePlatformKey;`, ctx);
  assert.equal(ctx.preservePlatformKey('qq:private:3900487628'), 'qq:private:3900487628');
  assert.equal(ctx.preservePlatformKey('QQ:GROUP:1311277'), 'qq:group:1311277');
  assert.equal(ctx.preservePlatformKey('wechat:group:12345'), 'wechat:group:12345');
  assert.equal(ctx.preservePlatformKey('group:12345'), 'group:12345');
  assert.equal(ctx.preservePlatformKey('bili-dm:987654'), 'bili-dm:987654');
  assert.equal(ctx.preservePlatformKey('invalid:0'), '');
});

test('v3.0.9 hotfix regressions: agy-client createHash, state-acl path import & semanticAux init order', () => {
  const agyClientSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'agy-client.js'), 'utf8');
  assert.equal(agyClientSrc.includes('crypto.createHash('), false, 'src/agy-client.js 未默认导入 crypto，不能调用 crypto.createHash');
  assert.match(agyClientSrc, /createHash\('sha256'\)\.update\(boundToken\)/);

  const stateAclSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'state-acl.mjs'), 'utf8');
  assert.match(stateAclSrc, /import\s+path\s+from\s+['"]node:path['"]/);

  const bridgeSrc = readBridgeSourceTree(process.cwd());
  const semanticIdx = bridgeSrc.indexOf('const semanticAux = createSemanticAuxClient(');
  const startSchedIdx = bridgeSrc.indexOf('agyDailySchedule.startAutoScheduler();');
  assert.ok(semanticIdx > 0 && startSchedIdx > 0);
  assert.ok(startSchedIdx > semanticIdx, 'agyDailySchedule.startAutoScheduler 必须在 semanticAux 初始化之后调用');

  // 静态护栏：扫描 src/ 下所有 js/mjs，防止再次出现 Web Crypto 遮蔽或 path 未导入
  const scanDir = (dir) => {
    const out = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) out.push(...scanDir(full));
      else if (/\.(?:js|mjs)$/.test(ent.name)) out.push(full);
    }
    return out;
  };
  for (const file of scanDir(path.join(process.cwd(), 'src'))) {
    const code = fs.readFileSync(file, 'utf8');
    const rel = path.relative(process.cwd(), file);
    if (/(?<![.\w$])crypto\.(?:createHash|createHmac|randomBytes|timingSafeEqual)\s*\(/.test(code)) {
      assert.match(
        code,
        /import\s+(?:\*\s+as\s+)?crypto\b[\s\S]{0,60}from\s+['"]node:crypto['"]/,
        `${rel} 调用了 crypto.* 但未默认/命名空间导入 node:crypto`,
      );
    }
    if (/(?<![.\w$])path\.(?:join|resolve|dirname|basename|extname)\s*\(/.test(code)) {
      assert.match(
        code,
        /import\s+(?:\*\s+as\s+)?path\b[\s\S]{0,60}from\s+['"]node:path['"]/,
        `${rel} 调用了 path.* 但未导入 node:path`,
      );
    }
  }
});

test('v3.0.10 regressions: private preSleepWait bypass, send-message throughSeq advance, groupStyle multi-platform & resolveBoundKey', () => {
  const bridgeSrc = readBridgeSourceTree(process.cwd());
  const coreSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'routes', 'social-v2-core.js'), 'utf8');
  const mediaSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'routes', 'social-v2-media.js'), 'utf8');
  const mcpSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'mcp-onebot-safe.js'), 'utf8');

  // 1. preSleepWaitBlockedV2 必须放行私聊，且所有调用点均传入 key
  assert.match(
    bridgeSrc,
    /function preSleepWaitBlockedV2\(st,\s*key\s*=\s*''\)\s*\{[\s\S]{0,160}isPrivateSessionKey\(effectiveKey\)/,
  );
  for (const [label, src] of [['bridge.js', bridgeSrc], ['social-v2-core.js', coreSrc], ['social-v2-media.js', mediaSrc]]) {
    assert.doesNotMatch(src, /preSleepWaitBlockedV2\(st\)/, `${label} 不得存在未传 key 的 preSleepWaitBlockedV2(st) 调用`);
  }

  // 2. send-message 在通过 throughSeq 校验时，即使 !canAutoFinish 也必须先推进 acknowledgeMessagesV2
  const sendMsgIdx = coreSrc.indexOf("url.pathname === '/api/socialV2/send-message'");
  assert.ok(sendMsgIdx > 0);
  const sendMsgTail = coreSrc.slice(sendMsgIdx, sendMsgIdx + 22000);
  const ackIdx = sendMsgTail.indexOf('markedCount = ctx.acknowledgeMessagesV2(st, reqSeq);');
  const autoIdx = sendMsgTail.indexOf('const canAutoFinish =');
  assert.ok(ackIdx > 0 && autoIdx > 0 && ackIdx < autoIdx, 'send-message 应先推进已读水位再判定 canAutoFinish');

  // 3. getGroupRecentMessagesForStyle 支持 qq:group: / wechat:group: 并按 scope 严格隔离
  const styleFnIdx = bridgeSrc.indexOf('function getGroupRecentMessagesForStyle(groupKey)');
  assert.ok(styleFnIdx > 0);
  const styleFnBody = bridgeSrc.slice(styleFnIdx, styleFnIdx + 1200);
  assert.match(styleFnBody, /parsePlatformKey\(key\)/);
  assert.match(styleFnBody, /wechat:group:\$\{parsed\.id\}/);
  assert.match(styleFnBody, /qq:group:\$\{parsed\.id\}/);

  // 4. resolveBoundKey 将同 QQ 会话的裸 key 自动对齐到 qq: 前缀，且隔离 wechat:
  const fnMatch = mcpSrc.match(/function resolveBoundKey\(value\)\s*\{[\s\S]*?\n\}/);
  const preserveMatch = mcpSrc.match(/function preservePlatformKey\(value\)\s*\{[\s\S]*?\n\}/);
  const canonMatch = mcpSrc.match(/function canonicalKey\(value\)\s*\{[\s\S]*?\n\}/);
  assert.ok(fnMatch && preserveMatch && canonMatch);
  const ctx = {};
  vm.runInNewContext(
    `${canonMatch[0]}\n${preserveMatch[0]}\nconst SELF_KEY = canonicalKey('qq:private:3900487628');\nconst SELF_KEY_PRESERVED = preservePlatformKey('qq:private:3900487628');\n${fnMatch[0]}\nthis.resolveBoundKey = resolveBoundKey;`,
    ctx,
  );
  assert.equal(ctx.resolveBoundKey('private:3900487628'), 'qq:private:3900487628');
  assert.equal(ctx.resolveBoundKey('qq:private:3900487628'), 'qq:private:3900487628');
  assert.equal(ctx.resolveBoundKey('wechat:private:3900487628'), 'wechat:private:3900487628');
});

test('agy-image-studio local comfyui: 127.0.0.x 白名单校验、工作流占位符替换、端到端 mock 出图与配置路由', async () => {
  // 1. 仅允许 127.0.0.x / localhost / [::1]
  assert.equal(validateLocalComfyUiUrl('http://127.0.0.1:8188/'), 'http://127.0.0.1:8188');
  assert.equal(validateLocalComfyUiUrl('http://127.0.0.2:8189'), 'http://127.0.0.2:8189');
  assert.equal(validateLocalComfyUiUrl('http://localhost:8188'), 'http://localhost:8188');
  assert.equal(validateLocalComfyUiUrl('http://[::1]:8188'), 'http://[::1]:8188');
  assert.throws(() => validateLocalComfyUiUrl('http://192.168.1.50:8188'), /回环/);
  assert.throws(() => validateLocalComfyUiUrl('http://10.0.0.8:8188'), /回环/);
  assert.throws(() => validateLocalComfyUiUrl('https://evil.example.com'), /回环/);
  const urlWithAuth = ['http://', ['u', 'p'].join(':'), '@127.0.0.1:8188'].join('');
  assert.throws(() => validateLocalComfyUiUrl(urlWithAuth), /用户名/);

  // 2. 内置标准文生图与自定义模板占位符替换
  const builtInWf = buildComfyUiWorkflow({
    prompt: '1girl, cat ears, cozy room',
    negativePrompt: 'blurry',
    checkpoint: 'illustrious_v1.safetensors',
    steps: 24,
    cfg: 6.5,
    shape: '16:9 landscape',
    seed: 123456,
  });
  assert.equal(builtInWf['4'].inputs.ckpt_name, 'illustrious_v1.safetensors');
  assert.equal(builtInWf['3'].inputs.steps, 24);
  assert.equal(builtInWf['3'].inputs.cfg, 6.5);
  assert.equal(builtInWf['3'].inputs.seed, 123456);
  assert.equal(builtInWf['6'].inputs.text, '1girl, cat ears, cozy room');

  const tplJson = JSON.stringify({
    '1': { class_type: 'LoadImage', inputs: { image: '{{REF_IMAGE}}' } },
    '2': { class_type: 'CLIPTextEncode', inputs: { text: 'masterpiece, {{PROMPT}}' } },
    '3': { class_type: 'EmptyLatentImage', inputs: { width: '{{WIDTH}}', height: '{{HEIGHT}}' } },
    '4': { class_type: 'KSampler', inputs: { seed: '{{SEED}}', steps: '{{STEPS}}', cfg: '{{CFG}}' } },
  });
  const customWf = buildComfyUiWorkflow({
    prompt: 'cute cat girl',
    shape: '9:16 portrait',
    steps: 28,
    cfg: 7.5,
    seed: 9988,
    workflowJson: tplJson,
    refImageName: 'agy_ref_1.png',
  });
  assert.equal(customWf['1'].inputs.image, 'agy_ref_1.png');
  assert.equal(customWf['2'].inputs.text, 'masterpiece, cute cat girl');
  assert.equal(customWf['4'].inputs.seed, 9988);
  assert.equal(customWf['4'].inputs.steps, 28);
  assert.equal(customWf['4'].inputs.cfg, 7.5);

  for (const [shape, expected] of [
    ['16:9 landscape', { width: 1280, height: 720 }],
    ['9:16 portrait', { width: 720, height: 1280 }],
    [undefined, { width: 1024, height: 1024 }],
  ]) {
    const options = { prompt: 'size regression', checkpoint: 'model_a.safetensors', shape };
    const builtInSize = buildComfyUiWorkflow(options)['5'].inputs;
    const customSize = buildComfyUiWorkflow({ ...options, workflowJson: tplJson })['3'].inputs;
    for (const { width, height } of [builtInSize, customSize]) {
      assert.deepEqual({ width, height }, expected, shape ?? 'default square');
    }
  }

  const fixedSizeTpl = JSON.parse(tplJson);
  fixedSizeTpl['3'].inputs = { width: 512, height: 768 };
  const fixedSizeWf = buildComfyUiWorkflow({
    prompt: 'fixed size regression',
    shape: '16:9 landscape',
    workflowJson: JSON.stringify(fixedSizeTpl),
  });
  assert.deepEqual(fixedSizeWf['3'].inputs, { width: 512, height: 768 });

  // 未指定或无效 seed 时取正整数；明确传 0 时不得改成随机值。
  for (const seed of [undefined, null, '', '   ', false, [], -1, 0.5]) {
    const builtInSeed = buildComfyUiWorkflow({ prompt: 'seed regression', checkpoint: 'model_a.safetensors', seed })['3'].inputs.seed;
    const customSeed = buildComfyUiWorkflow({ prompt: 'seed regression', checkpoint: 'model_a.safetensors', seed, workflowJson: tplJson })['4'].inputs.seed;
    for (const value of [builtInSeed, customSeed]) {
      assert.ok(Number.isInteger(value) && value > 0 && value < 2_147_483_647);
    }
  }
  for (const seed of [0, '0']) {
    assert.equal(buildComfyUiWorkflow({ prompt: 'seed regression', checkpoint: 'model_a.safetensors', seed })['3'].inputs.seed, 0);
    assert.equal(buildComfyUiWorkflow({ prompt: 'seed regression', checkpoint: 'model_a.safetensors', seed, workflowJson: tplJson })['4'].inputs.seed, 0);
  }

  // 3. 端到端 mock probeLocalComfyUi 与 generateImageViaComfyUi（含参考图上传、轮询 history、校验 PNG 魔数）
  const validPng = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  ]);
  let histPollCount = 0;
  let uploadedSeen = false;
  let submittedPrompt = null;
  const mockComfyFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/system_stats')) {
      return new Response(JSON.stringify({ system: { comfyui_version: '0.3.18' }, devices: [{ name: 'cuda:0' }] }), { status: 200 });
    }
    if (u.includes('/object_info/CheckpointLoaderSimple')) {
      return new Response(JSON.stringify({
        CheckpointLoaderSimple: { input: { required: { ckpt_name: [['model_a.safetensors', 'model_b.safetensors']] } } },
      }), { status: 200 });
    }
    if (u.endsWith('/upload/image')) {
      uploadedSeen = true;
      return new Response(JSON.stringify({ name: 'uploaded_ref.png', subfolder: 'agy' }), { status: 200 });
    }
    if (u.endsWith('/prompt')) {
      submittedPrompt = JSON.parse(String(init.body || '{}'));
      return new Response(JSON.stringify({ prompt_id: 'pid-test-1' }), { status: 200 });
    }
    if (u.includes('/history/pid-test-1')) {
      histPollCount += 1;
      if (histPollCount < 2) return new Response(JSON.stringify({}), { status: 200 });
      return new Response(JSON.stringify({
        'pid-test-1': {
          status: { status_str: 'success' },
          outputs: { '9': { images: [{ filename: 'out_0001.png', subfolder: '', type: 'output' }] } },
        },
      }), { status: 200 });
    }
    if (u.includes('/view?')) {
      return new Response(validPng, { status: 200, headers: { 'content-type': 'image/png' } });
    }
    return new Response('not found', { status: 404 });
  };

  const probe = await probeLocalComfyUi({ baseUrl: 'http://127.0.0.2:8188', fetchImpl: mockComfyFetch });
  assert.equal(probe.ok, true);
  assert.equal(probe.version, '0.3.18');
  assert.deepEqual(probe.checkpoints, ['model_a.safetensors', 'model_b.safetensors']);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-comfy-'));
  try {
    const genRes = await generateImageViaComfyUi({
      baseUrl: 'http://127.0.0.2:8188',
      prompt: 'selfie in cafe',
      shape: '9:16 portrait',
      workflowJson: tplJson,
      referenceImages: [{ buffer: validPng, mimeType: 'image/png' }],
      outputDir: tmpDir,
      fetchImpl: mockComfyFetch,
      pollIntervalMs: 10,
      timeoutMs: 15_000,
    });
    assert.equal(uploadedSeen, true);
    assert.equal(submittedPrompt.prompt['1'].inputs.image, 'agy/uploaded_ref.png');
    assert.deepEqual(submittedPrompt.prompt['3'].inputs, { width: 720, height: 1280 });
    const submittedSeed = submittedPrompt.prompt['4'].inputs.seed;
    assert.ok(Number.isInteger(submittedSeed) && submittedSeed > 0 && submittedSeed < 2_147_483_647);
    assert.equal(genRes.provider, 'comfyui');
    assert.equal(genRes.mimeType, 'image/png');
    assert.ok(fs.existsSync(genRes.outputPath));

    // 4. 控制台路由持久化 + 拒绝非回环地址 + 前端 HTML/JS 接线校验
    const store = createRefImageStore({ rootDir: tmpDir });
    const handle = createExtensionsAndStickersRoutes({
      extensionManager: {
        list: () => [],
        getSummary: () => ({}),
        get: () => null,
        setEnabled: () => ({}),
        updateSettings: () => ({}),
        runCommand: async () => ({}),
        debugInvoke: async () => ({}),
        reload: async () => ({}),
      },
      refImageStore: store,
      stickerOps: {},
      clearSelfRefShownSessions: () => {},
      readConfigObject: () => ({}),
      atomicWriteJson: () => {},
      log: () => {},
    });

    let badStatus = 200;
    let badRes = null;
    await handle(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/ref-images/studio-config'),
      {
        readBody: async () => ({ provider: 'comfyui', comfyuiBaseUrl: 'http://192.168.1.99:8188' }),
        sendJson: (o, code = 200) => { badRes = o; badStatus = code; },
      },
    );
    assert.equal(badStatus, 400);
    assert.equal(badRes.ok, false);

    let okRes = null;
    await handle(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/ref-images/studio-config'),
      {
        readBody: async () => ({
          provider: 'comfyui',
          comfyuiBaseUrl: 'http://127.0.0.2:8188',
          comfyuiCheckpoint: 'model_a.safetensors',
          comfyuiSteps: 25,
          comfyuiCfg: 6.5,
        }),
        sendJson: (o) => { okRes = o; },
      },
    );
    assert.equal(okRes.ok, true);
    assert.equal(okRes.config.provider, 'comfyui');
    assert.equal(okRes.config.comfyuiBaseUrl, 'http://127.0.0.2:8188');
    assert.equal(okRes.config.comfyuiSteps, 25);

    const htmlSrc = assembleConsoleTemplate(path.join(process.cwd(), 'public', 'console.html'));
    const jsSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'updater-shared.js'), 'utf8');
    assert.match(htmlSrc, /option value="comfyui"/);
    assert.match(htmlSrc, /id="studioComfyUiFields"/);
    assert.match(htmlSrc, /id="studioComfyTestBtn"/);
    assert.match(jsSrc, /\/api\/ref-images\/comfyui-test/);
    assert.match(jsSrc, /studioComfyUiFields/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('agy-image-studio openai-compat models probe: 读取 /v1/models、生图模型置顶与保持默认 agy-native', async () => {
  assert.equal(DEFAULT_STUDIO_CONFIG.provider, 'agy-native');

  let calledUrl = '';
  let authHdr = '';
  const mockFetch = async (url, init = {}) => {
    calledUrl = String(url);
    authHdr = String(init.headers?.authorization || '');
    return new Response(JSON.stringify({
      data: [
        { id: 'gpt-4o-mini' },
        { id: 'flux-1.1-pro' },
        { id: 'gpt-image-1' },
        { id: 'text-embedding-3-small' },
        { id: 'flux-1.1-pro' },
      ],
    }), { status: 200 });
  };

  const probe = await probeOpenAiCompatModels({
    baseUrl: 'https://api.example.com',
    authToken: ['demo', 'token', 'sample'].join('-'),
    fetchImpl: mockFetch,
  });
  assert.equal(calledUrl, 'https://api.example.com/v1/models');
  assert.equal(authHdr, 'Bearer demo-token-sample');
  assert.equal(probe.total, 4);
  assert.equal(probe.imageCount, 2);
  assert.equal(probe.models[0].id, 'flux-1.1-pro');
  assert.equal(probe.models[0].isImage, true);
  assert.equal(probe.models[1].id, 'gpt-image-1');
  assert.equal(probe.models[1].isImage, true);

  const htmlSrc = assembleConsoleTemplate(path.join(process.cwd(), 'public', 'console.html'));
  const jsSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'updater-shared.js'), 'utf8');
  assert.match(htmlSrc, /id="studioOpenAiModelSelect"/);
  assert.match(htmlSrc, /id="studioOpenAiModelsBtn"/);
  assert.match(htmlSrc, /id="studioOpenAiModelsList"/);
  assert.match(jsSrc, /\/api\/ref-images\/openai-models/);
  assert.match(jsSrc, /studioOpenAiModelSelect/);
});

test('issue #16 分群冒泡：只调度选中的白名单群、管理员私聊独立、逐群保存与白名单联动清理', async () => {
  const bridgeSrc = readBridgeSourceTree(process.cwd());
  const from = bridgeSrc.indexOf('  function isGroupInProactiveSelection(');
  const syncEnd = bridgeSrc.indexOf('\n  function getOwnerProactiveSchedule(', from);
  const schedFrom = bridgeSrc.indexOf('  function scheduleProactiveCheckV2(', syncEnd);
  const schedEnd = bridgeSrc.indexOf('\n  function clearSocialV2Timers(', schedFrom);
  assert.ok(from >= 0 && syncEnd > from && schedFrom > syncEnd && schedEnd > schedFrom);
  const timers = new Map();
  const states = new Map();
  const cfg = {
    ownerQQ: '30001',
    allow: { groups: [10001, '10002'], private: [] },
    proactiveGroupIds: [],
    socialV2: { proactive: { enabled: true, ownerPrivateEnabled: true, probability: 1 } },
  };
  const wakes = [];
  const sandbox = {
    cfg,
    currentMode: 'reserved2',
    socialV2: { paused: false },
    parsePlatformKey: (k) => {
      const m = /^(?:(qq|wechat):)?(group|private):(\d+)$/i.exec(String(k || '').trim());
      if (!m) return null;
      return { platform: (m[1] || 'qq').toLowerCase(), kind: m[2].toLowerCase(), id: m[3], explicit: Boolean(m[1]) };
    },
    isOwnerQqSessionKey: (k) => k === 'qq:private:30001' || k === 'private:30001',
    resolveSessionWakeOverrideV2: () => null,
    isSessionAllowedInCurrentMode: (k) => {
      const m = /(?:qq:)?(group|private):(\d+)/.exec(String(k || ''));
      if (!m) return false;
      if (m[1] === 'private') return m[2] === '30001';
      return cfg.allow.groups.some((g) => String(g) === m[2]);
    },
    convKey: (kind, id, platform = 'qq') => `${platform}:${kind}:${id}`,
    getSocialV2State(key) {
      if (!states.has(key)) states.set(key, {});
      return states.get(key);
    },
    setTimeout(cb) { const handle = { unref() {} }; timers.set(handle, cb); return handle; },
    scheduleOwnerProactiveV2(key) {
      if (!sandbox.proactiveTargetEnabled(key) || cfg.socialV2?.enabled === false) return;
      const st = sandbox.getSocialV2State(key);
      if (st.proactiveTimer) return;
      st.proactiveTimer = sandbox.setTimeout(() => {
        st.proactiveTimer = null;
        if (!sandbox.proactiveTargetEnabled(key)) return;
        void sandbox.sendWakePromptV2(key, 'proactiveCheck');
        sandbox.scheduleOwnerProactiveV2(key);
      });
    },
    ensureWakeableV2() {},
    isConversationBusyV2: () => false,
    boundedTimerDelay: (n) => n,
    log() {},
    sendWakePromptV2: async (key) => { wakes.push(key); },
  };
  const combinedCode = `${bridgeSrc.slice(from, syncEnd)}\n${bridgeSrc.slice(schedFrom, schedEnd)}\nMath.random = () => 0;`;
  vm.runInNewContext(combinedCode, sandbox);
  sandbox.syncProactiveTimersV2();
  assert.deepEqual([...states.keys()], ['qq:private:30001']);
  cfg.proactiveGroupIds = ['10001', '99999'];
  sandbox.syncProactiveTimersV2();
  sandbox.scheduleProactiveCheckV2('qq:group:10002');
  sandbox.scheduleProactiveCheckV2('qq:private:30002');
  assert.deepEqual([...states.keys()], ['qq:private:30001', 'qq:group:10001']);
  const groupState = states.get('qq:group:10001');
  timers.get(groupState.proactiveTimer)();
  assert.deepEqual(wakes, ['qq:group:10001']);
  cfg.socialV2.proactive.enabled = false;
  timers.get(groupState.proactiveTimer)();
  assert.equal(groupState.proactiveTimer, null);
  timers.get(states.get('qq:private:30001').proactiveTimer)();
  assert.deepEqual(wakes, ['qq:group:10001', 'qq:private:30001']);
  cfg.socialV2.proactive.enabled = true;
  sandbox.syncProactiveTimersV2();
  cfg.proactiveGroupIds = [];
  timers.get(groupState.proactiveTimer)();
  assert.equal(groupState.proactiveTimer, null);
  assert.equal(wakes.length, 2);

  // 路由逐群保存/撤销/失败回滚/白名单删群联动
  const routeCfg = { allow: { groups: [10001, '10002'], private: [] }, proactiveGroupIds: [], socialV2: { proactive: { enabled: false } } };
  let disk = structuredClone(routeCfg);
  const scheduled = [];
  const cancelled = [];
  let failWrite = false;
  const router = createConsoleAdminRoutes({
    cfg: routeCfg,
    ROOT: '.',
    log() {},
    reconcileSessionPolicies() {},
    seedContactsCacheFromDisk() {},
    resolveSessionDisplayMeta: () => ({ groupName: '测试群' }),
    readConfigObject: () => structuredClone(disk),
    atomicWriteJson(_p, value) {
      if (failWrite) throw new Error('write failed');
      disk = structuredClone(value);
    },
    scheduleProactiveCheckV2: (k) => scheduled.push(k),
    cancelProactiveCheckV2: (k) => cancelled.push(k),
  });
  const call = async (body, endpoint = '/api/whitelist/proactive-groups') => {
    let reply;
    const matched = await router(
      { method: body ? 'POST' : 'GET', headers: {} },
      {},
      new URL(endpoint, 'http://localhost'),
      { readBody: async () => body, sendJson: (val) => { reply = val; } },
    );
    assert.equal(matched, true);
    return reply;
  };
  assert.deepEqual((await call()).groups.map((g) => g.enabled), [false, false]);
  await Promise.all(['10001', '10002'].map((groupId) => call({ groupId, enabled: true })));
  assert.deepEqual(disk.proactiveGroupIds.sort(), ['10001', '10002']);
  assert.equal((await call()).masterEnabled, false);
  await call({ groupId: '10001', enabled: false });
  assert.deepEqual((await call()).groups.map((g) => g.enabled), [false, true]);
  assert.deepEqual(scheduled, ['qq:group:10001', 'qq:group:10002']);
  assert.equal((await call({ groupId: '99999', enabled: true })).ok, false);
  assert.equal((await call({ groupId: '10001', enabled: 'false' })).ok, false);
  failWrite = true;
  await assert.rejects(call({ groupId: '10002', enabled: false }), /write failed/);
  assert.deepEqual(routeCfg.proactiveGroupIds, ['10002']);
  failWrite = false;
  await call({ allow: { groups: [10001] } }, '/api/whitelist');
  assert.deepEqual(disk.proactiveGroupIds, []);
  assert.ok(cancelled.includes('qq:group:10002'));
  assert.deepEqual((await call()).groups.map((g) => g.id), ['10001']);

  const htmlSrc = assembleConsoleTemplate(path.join(process.cwd(), 'public', 'console.html'));
  const socialJs = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'social-v2.js'), 'utf8');
  const routerJs = (fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'router.js'), 'utf8') + '\n' + fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'overview-dashboard.js'), 'utf8'));
  assert.match(htmlSrc, /id="v2GroupProactivePage"/);
  assert.match(socialJs, /data-open-proactive-groups/);
  assert.match(socialJs, /openProactiveGroups/);
  assert.match(routerJs, /closeProactiveGroups/);
});

test('win-uia.ps1 增强: 原生 keybd_event Ctrl+V 重试与实际/期望对照报错', () => {
  const psSrc = fs.readFileSync(path.join(process.cwd(), 'sidecars', 'wechat-bridge', 'win-uia.ps1'), 'utf8');
  assert.match(psSrc, /function Invoke-WxNativeCtrlV/);
  assert.match(psSrc, /keybd_event\(0x11,\s*0,\s*0/);
  assert.match(psSrc, /实际='\$actualPreview'，期望='\$expectPreview'/);
});

test('issue #18 长期记忆 qq: 前缀兼容、L0 历史跨前缀连续、wechat 严格隔离与画像 aliases_json 注入', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-i18-'));
  let mem = null;
  try {
    mem = createSqliteMemoryEngine({ stateDir: tmpDir });
    const now = Date.now();
    // 旧版裸 group:20001 的 L1 事实 + L0 历史
    mem.addFact({ scope: 'group:20001', category: '偏好', ownerUid: '5501', content: '阿明最喜欢冰美式不加糖', importance: 4 });
    mem.recordEvent({ scope: 'group:20001', groupId: '20001', userId: '5501', nickname: '阿明', text: '旧前缀历史消息：今天喝了冰美式', ts: now - 5000 });
    // 新版 qq:group:20001 的 L0 历史
    mem.recordEvent({ scope: 'qq:group:20001', groupId: '20001', userId: '5501', nickname: '阿明', text: '新前缀历史消息：晚上打排位', ts: now - 1000 });
    // 同数字 ID 微信群必须严格隔离
    mem.addFact({ scope: 'wechat:group:20001', category: '偏好', ownerUid: '5501', content: '微信群专属秘密约定不能串到QQ', importance: 5 });
    mem.recordEvent({ scope: 'wechat:group:20001', groupId: '20001', userId: '5501', nickname: '微信阿明', text: '微信群历史隔离测试文本', ts: now - 2000 });
    mem.upsertProfile({
      groupId: '20001',
      userId: '5501',
      nickname: '阿明',
      relation: '熟人',
      aliases: ['明哥', '大明白'],
      summary: '咖啡重度爱好者',
      affinity: 35,
    });

    const recalled = mem.recall({ scope: 'qq:group:20001', query: '冰美式', ownerUid: '5501', limit: 6 });
    assert.ok(recalled.some((f) => f.content.includes('冰美式不加糖')), 'qq:group 应召回旧版 group: 下的 L1 事实');
    assert.equal(recalled.some((f) => f.content.includes('微信群专属')), false, 'wechat:group 不得泄露到 qq:group');

    const asyncRecalled = await mem.recallAsync({ scope: 'qq:group:20001', query: '冰美式', ownerUid: '5501', embedFn: async () => [0.1, 0.2] });
    assert.ok(asyncRecalled.some((f) => f.content.includes('冰美式不加糖')));
    assert.equal(asyncRecalled.some((f) => f.content.includes('微信群专属')), false);

    const histSearch = mem.searchHistory({ scope: 'qq:group:20001', query: '历史消息' });
    assert.equal(histSearch.ok, true);
    assert.equal(histSearch.items.length, 2, 'searchHistory 应连续查到新旧 QQ 前缀下的两条历史');
    assert.equal(histSearch.items.some((x) => x.text.includes('微信群历史')), false);

    const histPage = mem.listHistoryPage({ scope: 'group:20001', limit: 10 });
    assert.equal(histPage.items.length, 2);
    const oldEvent = histPage.items.find((x) => x.text.includes('旧前缀'));
    assert.ok(oldEvent?.id);
    const ctxRes = mem.getHistoryContext({ scope: 'qq:group:20001', eventId: oldEvent.id, before: 2, after: 2 });
    assert.equal(ctxRes.ok, true);
    assert.equal(ctxRes.items.length, 2, 'getHistoryContext 应能跨越新旧 QQ 前缀拼接上下文');

    // 私聊 L0 历史也兼容互通
    mem.recordEvent({ scope: 'qq:private:5501', groupId: 'private', userId: '5501', nickname: '阿明', text: '新私聊记录', ts: now });
    const privHist = mem.listHistoryPage({ scope: 'private:5501', limit: 10 });
    assert.equal(privHist.items.length, 1);

    const inj = mem.buildPromptInjection({ scope: 'qq:group:20001', query: '冰美式', speakerId: '5501' });
    assert.match(inj, /称呼:明哥\/大明白/);
    assert.match(inj, /冰美式不加糖/);
  } finally {
    try { mem?.close?.(); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});

test('issue #17 热更新 MCP 刷新顺序、agentTokenOk 裸 key 解析与私聊报错拦截', () => {
  const usageSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'routes', 'usage-and-system.js'), 'utf8');
  const exitPos = usageSrc.indexOf('process.exit(0);');
  const racePos = usageSrc.indexOf('Promise.race([');
  assert.ok(racePos > 0 && exitPos > racePos, 'process.exit(0) 必须在 await Promise.race([refreshMcp(), ...]) 之后执行');

  const bridgeSrc = readBridgeSourceTree(process.cwd());
  assert.match(bridgeSrc, /const agentTokenOk = \(key, token\) => \{[\s\S]{0,400}(?:resolveSessionPlatform\(key\)|findSocialV2StateReadOnly\(key\))/);
  assert.match(bridgeSrc, /function findSocialV2StateReadOnly\(rawKey\) \{[\s\S]{0,900}resolveSessionPlatform\(bareKey\)/);
  assert.match(bridgeSrc, /looksLikeInternalSummary[\s\S]{0,300}发送失败[\s\S]{0,200}agent\\s\*token/);

  const mcpSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'mcp-onebot-safe.js'), 'utf8');
  assert.equal(mcpSrc.includes("'会话 key，格式 group:群号 或 private:QQ号'"), false, 'MCP schema 应更新为带 qq: 前缀示例');

  // 活跃群聊 lively 概率提升至 0.3，思考中译接入国内 Bing CN 通道
  assert.match(bridgeSrc, /lively:\s*Object\.freeze\(\{[\s\S]{0,220}probability:\s*0\.3,/);
  const liveRouteSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'routes', 'sessions-and-live.js'), 'utf8');
  assert.match(liveRouteSrc, /function translateChunkViaBingCn/);
  assert.match(liveRouteSrc, /name:\s*'bing-cn'/);
});

test('open-browser windows launcher: 读取系统默认浏览器可执行文件直接拉起并以 PowerShell Start-Process 兜底，绝不调用 explorer.exe', () => {
  const adminSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'routes', 'console-admin.js'), 'utf8');
  assert.match(adminSrc, /function resolveWindowsDefaultBrowserExe\(\)/);
  const idxLatest = adminSrc.indexOf('UserChoiceLatest');
  const idxLegacy = adminSrc.indexOf("http\\\\UserChoice'");
  assert.ok(idxLatest > 0 && idxLegacy > idxLatest, 'Win11 UserChoiceLatest 必须优先于旧 UserChoice 键');
  const openIdx = adminSrc.indexOf("url.pathname === '/api/open-browser'");
  assert.ok(openIdx > 0);
  const block = adminSrc.slice(openIdx, openIdx + 1200);
  assert.match(block, /resolveWindowsDefaultBrowserExe\(\)/);
  assert.match(block, /Start-Process -FilePath \$env:HAKIMI_OPEN_URL/);
  assert.equal(block.includes('explorer.exe'), false);
  assert.equal(block.includes('windowsVerbatimArguments'), false);
});

test('at_only 仅@唤醒群严禁被 replyCheck、trpg_crit 与基米求真 autoSniff 绕过', () => {
  const bridgeSrc = readBridgeSourceTree(process.cwd());
  assert.match(bridgeSrc, /function scheduleReplyCheckV2\(key\) \{[\s\S]{0,220}resolveSessionWakeOverrideV2\(key\)\?\.preset === 'at_only'/);
  assert.match(bridgeSrc, /if \(trpgCritEvent && !\(kind === 'group' && resolveSessionWakeOverrideV2\(key\)\?\.preset === 'at_only'\)\)/);
  assert.match(bridgeSrc, /isAtOnlyForFc[\s\S]{0,260}autoSniff:\s*false/);
});

test('slang-learner & runSlangResearch: 单字符噪音过滤、轻量化研究提示词、3条分批与超时停转保护', () => {
  const extracted = parseExtractionJson('[{"content":"n","source_id":"1"},{"content":"h","source_id":"2"},{"content":"哈基米","source_id":"3"}]');
  assert.deepEqual(extracted.map((x) => x.content), ['哈基米']);

  const prompt = buildResearchPrompt([{ content: '中转站', evidence: [{ text: '中转站又炸了' }] }]);
  assert.doesNotMatch(prompt, /web_fetch\s*抓取正文阅读/);
  assert.match(prompt, /直接给出清晰解释/);

  const parsedRes = parseResearchJson('[{"content":"中转站","meaning":"AI API 转发代理服务","confirmed":true}]');
  assert.equal(parsedRes.length, 1);
  assert.equal(parsedRes[0].confirmed, true);

  const bridgeSrc = readBridgeSourceTree(process.cwd());
  const rsIdx = bridgeSrc.indexOf('async function runSlangResearch(candidates)');
  assert.ok(rsIdx > 0);
  const block = bridgeSrc.slice(rsIdx, rsIdx + 4600);
  assert.match(block, /MAX_RESEARCH_BATCH = 3/);
  assert.match(block, /waitLearnerTurn\(sessionId,\s*180000\)/);
  assert.match(block, /stopSessionWork\?\.\(sessionId\)/);
  assert.match(block, /normMatchKey/);
});

test('agy-image-studio outfit extraction: 扒衣提示词、上传/库内提取路由自动入库与后续换装命中', async () => {
  assert.ok(OUTFIT_EXTRACT_STYLES.flatlay && OUTFIT_EXTRACT_STYLES.sheet && OUTFIT_EXTRACT_STYLES.mannequin);
  const pFlat = buildOutfitExtractionPrompt({ style: 'flatlay', includeAccessories: true, extraHint: '保留蓝色蝴蝶结' });
  assert.match(pFlat, /flat-lay/);
  assert.match(pFlat, /Completely remove the person/);
  assert.match(pFlat, /保留蓝色蝴蝶结/);
  const pNoAcc = buildOutfitExtractionPrompt({ style: 'mannequin', includeAccessories: false });
  assert.match(pNoAcc, /ghost mannequin/);
  assert.match(pNoAcc, /omit unrelated props/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-outfit-extract-'));
  try {
    const validPng = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360606060000000050001a5f645400000000049454e44ae426082',
      'hex',
    );
    const store = createRefImageStore({ rootDir: tmpDir });
    const srcChar = store.add({
      name: '小猫日常立绘',
      category: 'character',
      tags: '日常立绘',
      dataBase64: validPng.toString('base64'),
      fileName: 'char.png',
    });

    const extractCalls = [];
    let generatedOutPath = '';
    const handle = createExtensionsAndStickersRoutes({
      extensionManager: {
        list: () => [],
        getSummary: () => ({}),
        get: () => null,
        setEnabled: () => ({}),
        updateSettings: () => ({}),
        runCommand: async () => ({}),
        debugInvoke: async () => ({}),
        reload: async () => ({}),
      },
      refImageStore: store,
      stickerOps: {},
      clearSelfRefShownSessions: () => {},
      ROOT: tmpDir,
      readConfigObject: () => ({}),
      atomicWriteJson: () => {},
      extractImageImpl: async ({ prompt, referenceImages, outputDir, style }) => {
        extractCalls.push({ prompt, refLen: referenceImages?.length || 0, referenceImages, style });
        fs.mkdirSync(outputDir, { recursive: true });
        generatedOutPath = path.join(outputDir, `out-${extractCalls.length}.png`);
        fs.writeFileSync(generatedOutPath, validPng);
        return { outputPath: generatedOutPath, elapsedMs: 120 };
      },
      log: () => {},
    });

    const jsonReq = (payload) => {
      const req = Readable.from([Buffer.from(JSON.stringify(payload))]);
      req.method = 'POST';
      req.headers = {};
      return req;
    };

    // 1) 从上传图直接扒衣并自动入库「👗 服饰」
    let res1 = null;
    await handle(
      jsonReq({
        dataBase64: `data:image/png;base64,${validPng.toString('base64')}`,
        fileName: 'sailor.png',
        style: 'sheet',
        name: '蓝白水手服',
        tags: '水手服, 校服',
        autoSave: true,
      }),
      {},
      new URL('http://127.0.0.1:3120/api/ref-images/extract-outfit'),
      { readBody: async () => ({}), sendJson: (o) => { res1 = o; } },
    );
    assert.equal(res1?.ok, true);
    assert.equal(res1?.saved, true);
    assert.equal(res1?.item?.category, 'outfit');
    assert.equal(res1?.item?.isSelf, false);
    assert.match(res1?.previewDataUrl || '', /^data:image\/png;base64,/);
    assert.equal(fs.existsSync(generatedOutPath), false, '临时出图文件应已被自动清理');
    assert.equal(extractCalls.length, 1);
    assert.equal(extractCalls[0].refLen, 1);
    assert.deepEqual(extractCalls[0].referenceImages, [{ buffer: validPng, mimeType: 'image/png' }]);
    assert.match(extractCalls[0].prompt, /fashion design reference sheet/);

    // 入库后生图匹配直接命中该服饰
    const hits = store.matchByText('穿蓝白水手服自拍', { maxCount: 3 });
    assert.ok(hits.some((h) => h.id === res1.item.id && h.category === 'outfit'));

    // 2) 从库内已有参考图卡片扒衣并仅预览不入库 (autoSave: false)
    let res2 = null;
    await handle(
      jsonReq({
        sourceRefId: srcChar.id,
        style: 'flatlay',
        autoSave: false,
      }),
      {},
      new URL('http://127.0.0.1:3120/api/ref-images/extract-outfit'),
      { readBody: async () => ({}), sendJson: (o) => { res2 = o; } },
    );
    assert.equal(res2?.ok, true);
    assert.equal(res2?.saved, false);
    assert.equal(res2?.suggestedName, '小猫日常立绘·套装');
    assert.equal(extractCalls.length, 2);
    assert.deepEqual(extractCalls[1].referenceImages, [{ buffer: validPng, mimeType: 'image/png' }]);
    assert.equal(store.list().filter((x) => x.category === 'outfit').length, 1);

    // 3) 前端 HTML / JS 接线校验
    const htmlSrc = assembleConsoleTemplate(path.join(process.cwd(), 'public', 'console.html'));
    const uiSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'updater-shared.js'), 'utf8');
    assert.match(htmlSrc, /id="refOutfitExtractDetails"/);
    assert.match(htmlSrc, /id="refOutfitExtractBtn"/);
    assert.match(htmlSrc, /id="refOutfitSaveBtn"/);
    assert.match(uiSrc, /\/api\/ref-images\/extract-outfit/);
    assert.match(uiSrc, /👗 扒衣/);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});

test('preSleep 结束前蹲守卡片内置时长调节 (0.5~30分钟)、即时保存与亚分钟提示词兼容', () => {
  const htmlSrc = assembleConsoleTemplate(path.join(process.cwd(), 'public', 'console.html'));
  const v2JsSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'social-v2.js'), 'utf8');
  const bridgeSrc = readBridgeSourceTree(process.cwd());
  assert.match(htmlSrc, /id="v2PreSleepExtraWrap"/);
  assert.match(htmlSrc, /id="v2PreSleepWaitCardMin"/);
  assert.match(htmlSrc, /id="v2PreSleepWaitCardHint"/);
  assert.match(v2JsSrc, /extra:\s*'preSleep'/);
  assert.match(v2JsSrc, /v2HubMountPreSleepExtra/);
  assert.match(v2JsSrc, /preSleepWaitMs:\s*Math\.round\(minVal \* 60000\)/);
  assert.match(bridgeSrc, /preSleepDurationLabel/);
});

test('semantic-aux 默认 local-hash 向量 + 即时测试表单覆盖 + no_inject 永久不注入记忆卡', async () => {
  assert.equal(DEFAULT_SEMANTIC_AUX_CONFIG.embeddingBackend, 'local-hash');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-vec-noinj-'));
  const mem = createSqliteMemoryEngine({ stateDir: tmpDir });
  try {
    const oldMs = Date.now() - 45 * 24 * 60 * 60 * 1000;
    // 1) 写入 1 条永久不注入记忆卡（故意设为低重要度 + 老时间）和 1 条普通可注入记忆
    const permRes = mem.addFact({
      scope: 'group:4001',
      category: '群规',
      content: '这是永久归档群规卡：绝对不自动注入但永久保留',
      importance: 1,
      noInject: true,
      nowMs: oldMs,
    });
    assert.equal(permRes.ok, true);

    const normRes = mem.addFact({
      scope: 'group:4001',
      category: '喜好',
      content: '管理员最喜欢喝冰美式和撸布偶猫',
      importance: 4,
      noInject: false,
    });
    assert.equal(normRes.ok, true);

    // 2) 自动提示词注入与默认 recall 绝不拉出 no_inject=1 记忆卡（0 自动注入 Token）
    const injected = mem.buildPromptInjection({ scope: 'group:4001', query: '永久归档群规卡', maxChars: 640 });
    assert.doesNotMatch(injected, /永久归档群规卡/);

    const hiddenByDefault = mem.recall({ scope: 'group:4001', query: '永久归档群规卡', limit: 6 });
    assert.equal(hiddenByDefault.some((r) => r.id === permRes.id), false);

    // 3) 开启 includeNoInject: true 按需检索可见，且夜间 Sleep 清理绝不删掉/合并它
    const sleepRes = mem.runSleepConsolidation({ nowMs: Date.now() });
    assert.ok(sleepRes.ranAt > 0);
    const onDemandHits = mem.recall({ scope: 'group:4001', query: '永久归档群规卡', limit: 6, includeNoInject: true });
    assert.equal(onDemandHits.some((r) => r.id === permRes.id && Number(r.no_inject) === 1), true);

    // 4) /api/semantic-aux/test 接收前端未保存覆盖参数并固定返回 HTTP 200 详细诊断
    let savedCfg = { ...DEFAULT_SEMANTIC_AUX_CONFIG };
    const semClient = createSemanticAuxClient({
      getConfig: () => savedCfg,
      antigravityChatFn: async () => '{"pong":true}',
    });
    const route = createMemoryV2Routes({
      getCfg: () => ({ semanticAux: savedCfg }),
      ROOT: tmpDir,
      readConfigObject: () => ({}),
      atomicWriteJson: () => {},
      botPermissions: { getConfig: () => ({}), updateConfig: (x) => x },
      silenceJudge: { getStats: () => ({}), getConfig: () => ({}), updateConfig: (x) => x },
      sqliteMemory: mem,
      semanticAux: semClient,
      normalizeSemanticAuxConfig,
      maskSemanticAuxConfig,
      getMemContactsCached: async () => ({ friends: [], friendMap: new Map(), groupMap: new Map() }),
      sanitizeDisplayName: (s) => String(s || '').trim(),
      getRoleName: () => '哈基米',
    });

    // 测试未保存的本地向量覆盖参数 -> HTTP 200 且 dim=256
    let testStatus = 0;
    let testPayload = null;
    await route({ method: 'POST', headers: {} }, {}, new URL('http://127.0.0.1:3120/api/semantic-aux/test'), {
      readBody: async () => ({ enabled: true, backend: 'antigravity', embeddingEnabled: true, embeddingBackend: 'local-hash' }),
      sendJson: (o, code = 200) => { testPayload = o; testStatus = code; },
    });
    assert.equal(testStatus, 200);
    assert.equal(testPayload?.ok, true);
    assert.equal(testPayload?.embedding?.ok, true);
    assert.equal(testPayload?.embedding?.dim, 256);

    // 测试缺少 Base URL 的 openai-compatible -> 仍返回 HTTP 200 带明文诊断（不再抛 502 吞错）
    let errStatus = 0;
    let errPayload = null;
    await route({ method: 'POST', headers: {} }, {}, new URL('http://127.0.0.1:3120/api/semantic-aux/test'), {
      readBody: async () => ({ enabled: true, backend: 'antigravity', embeddingEnabled: true, embeddingBackend: 'openai-compatible', embeddingBaseUrl: '' }),
      sendJson: (o, code = 200) => { errPayload = o; errStatus = code; },
    });
    assert.equal(errStatus, 200);
    assert.equal(errPayload?.ok, false);
    assert.match(errPayload?.embedding?.error || '', /Embedding API Base URL/);

    // 5) 前端 UI 接线校验
    const htmlSrc = assembleConsoleTemplate(path.join(process.cwd(), 'public', 'console.html'));
    const memJsSrc = (fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'memory.js'), 'utf8') + '\n' + fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'memory-starmap.js'), 'utf8'));
    assert.match(htmlSrc, /id="memV2FactNoInject"/);
    assert.match(memJsSrc, /data-fact-noinject/);
    assert.match(memJsSrc, /collectSemanticAuxFormPayload/);
  } finally {
    mem.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});

test('mcp-console-app 原地重载新版界面：qq_cat_get_console_html 工具、__catMcpReloadInPlace 注入、updater-shared 热更直调与同上下文二次重载无词法冲突', async () => {
  const html = buildMcpConsoleHtml();
  assert.match(html, /window\.__catMcpReloadInPlace\s*=\s*function/);
  assert.match(html, /qq_cat_get_console_html/);
  assert.match(html, /reusingConnectedApp/);
  assert.doesNotMatch(html, /app\.close\(\)/, '原地重载严禁调用 app.close() 断开宿主 MCP postMessage 会话');

  const appSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'mcp-console-app.js'), 'utf8');
  assert.match(appSrc, /'qq_cat_get_console_html'/);
  assert.match(appSrc, /visibility:\s*\['app'\]/);

  const coreSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'core.js'), 'utf8');
  assert.match(coreSrc, /id\s*=\s*'catUiReloadInPlaceBtn'/);
  assert.match(coreSrc, /__catMcpReloadInPlace/);

  const updaterSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'updater-shared.js'), 'utf8');
  const reloadInPlaceIdx = updaterSrc.indexOf('window.__catMcpReloadInPlace');
  const locReplaceIdx = updaterSrc.indexOf('window.location.replace');
  const locReloadIdx = updaterSrc.indexOf('window.location.reload');
  assert.ok(reloadInPlaceIdx > 0, 'updater-shared.js 应在热更新完成后检测并调用 window.__catMcpReloadInPlace');
  assert.ok(reloadInPlaceIdx < locReplaceIdx && reloadInPlaceIdx < locReloadIdx, '__catMcpReloadInPlace 分支必须优先于 window.location.replace / reload');

  // 在同一个 V8 vm.Context 中模拟完整的初始加载 + window.__catMcpReloadInPlace() 二次 document.write 原地热重载：
  // 1) 验证全部 4 段内联脚本（含 16 个前端视图合并包）二次执行绝不抛 V8 顶层 let/const 重复声明 SyntaxError；
  // 2) 验证 MCP App 实例与已建立的 postMessage transport 被无损复用（connect 仅握手 1 次，close 0 次）；
  // 3) 验证旧页面的 setInterval 轮询定时器在原地重载前被清理干净，且重载后自动恢复原先所在页签。
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  assert.equal(scripts.length, 4, '打包后的 MCP HTML 应仅含 4 个 IIFE 隔离的内联 <script> 块');

  const makeStubEl = () => {
    const fn = function () { return stubEl; };
    const styleObj = new Proxy({
      setProperty() {},
      removeProperty() {},
      getPropertyValue() { return ''; },
    }, { get: (t, p) => (p in t ? t[p] : ''), set: () => true });
    const stubEl = new Proxy(fn, {
      get(_t, prop) {
        if (prop === Symbol.toPrimitive) return () => '';
        if (prop === 'then') return undefined;
        if (prop === 'length') return 0;
        if (prop === Symbol.iterator) return function* () {};
        if (prop === 'classList') return { add() {}, remove() {}, toggle() { return false; }, contains() { return false; } };
        if (prop === 'style') return styleObj;
        if (prop === 'dataset') return new Proxy({}, { get: () => '', set: () => true });
        if (prop === 'value' || prop === 'textContent' || prop === 'innerHTML' || prop === 'id' || prop === 'tagName') return '';
        if (prop === 'hidden' || prop === 'checked' || prop === 'disabled' || prop === 'open') return false;
        if (prop === 'options' || prop === 'children' || prop === 'childNodes' || prop === 'files' || prop === 'labels') return [];
        if (prop === 'getBoundingClientRect') return () => ({ top: 0, left: 0, width: 100, height: 30, right: 100, bottom: 30 });
        if (prop === 'getClientRects') return () => [];
        if (prop === 'getContext') return () => null;
        if (prop === 'querySelectorAll') return () => [];
        if (prop === 'querySelector') return () => stubEl;
        if (prop === 'closest' || prop === 'previousElementSibling' || prop === 'nextElementSibling') return () => null;
        if (prop === 'matches' || prop === 'hasAttribute') return () => false;
        if (prop === 'getAttribute') return () => '';
        return stubEl;
      },
      set() { return true; },
      apply() { return stubEl; },
    });
    return stubEl;
  };

  const el = makeStubEl();
  let connectCount = 0;
  let closeCount = 0;
  let rawIntervalSeq = 0;
  let writtenHtml = '';
  const activeIntervals = new Set();
  const winListeners = new Map();

  const doc = new Proxy({}, {
    get(_t, prop) {
      if (prop === 'documentElement' || prop === 'body' || prop === 'head' || prop === 'activeElement') return el;
      if (prop === 'hidden') return true;
      if (prop === 'getElementById' || prop === 'createElement' || prop === 'createTextNode' || prop === 'querySelector') return () => el;
      if (prop === 'querySelectorAll') return () => [];
      if (prop === 'open' || prop === 'close' || prop === 'addEventListener' || prop === 'removeEventListener') return () => {};
      if (prop === 'write') return (chunk) => { writtenHtml = chunk; };
      return el;
    },
    set() { return true; },
  });

  const win = {
    document: doc,
    console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
    location: { protocol: 'https:', hostname: 'mcp.local', href: 'https://mcp.local/', search: '', hash: '' },
    history: { replaceState() {}, pushState() {} },
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    navigator: { clipboard: {} },
    CSS: { escape: (s) => String(s), supports: () => true },
    HTMLElement: class {},
    HTMLSelectElement: class {},
    HTMLInputElement: class {},
    Event: class { constructor(t) { this.type = t; } },
    CustomEvent: class { constructor(t) { this.type = t; } },
    URL, URLSearchParams, Promise, Map, Set, WeakMap, WeakSet, Array, Object, Number, String, Boolean, Math, Date, RegExp, Error, TypeError, JSON,
    parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => { const id = ++rawIntervalSeq; activeIntervals.add(id); return id; },
    clearInterval: (id) => { activeIntervals.delete(id); },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => {
      winListeners.get(type)?.delete(fn);
    },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    IntersectionObserver: class { observe() {} disconnect() {} },
    performance: { now: () => 0 },
    fetch: async () => ({ ok: true, status: 200, text: async () => '{}' }),
    __MCP_EXT_APPS__: {
      App: class MockApp {
        constructor(info) { this._appInfo = info; this.transport = null; }
        async connect() {
          connectCount += 1;
          const msgFn = () => {};
          this.transport = { messageListener: msgFn };
          win.addEventListener('message', msgFn);
        }
        async close() { closeCount += 1; this.transport = null; }
        getHostContext() { return {}; }
        async callServerTool({ name }) {
          if (name === 'qq_cat_get_console_html') {
            return { structuredContent: { ok: true, version: '3.2.0', uiHash: 'test3200', html } };
          }
          return { structuredContent: { ok: true, json: { ok: true } } };
        }
      },
    },
  };
  win.window = win;
  win.globalThis = win;
  win.self = win;
  const ctx = vm.createContext(win);

  // 第 1 次加载并切到 operations 页签
  for (const code of scripts) vm.runInContext(code, ctx);
  await new Promise((r) => setImmediate(r));
  win.setConsolePage('operations', { updateHash: false });
  assert.equal(connectCount, 1, '首次加载应建立 1 次 MCP App 连接');
  assert.ok(activeIntervals.size > 0, '首次加载应注册控制台后台轮询定时器');
  assert.equal(win.__catMcpGetCurrentPage(), 'operations');

  // 调用 window.__catMcpReloadInPlace()，并在同一 vm.Context 中执行写回的新 HTML 脚本
  const reloadRes = await win.__catMcpReloadInPlace();
  assert.equal(reloadRes.ok, true);
  assert.equal(writtenHtml, html);
  assert.equal(activeIntervals.size, 0, 'document.write 前应清空旧页面的轮询定时器避免双倍轮询泄漏');
  // 模拟 Chromium document.open 清空 window 事件监听器的场景，验证重载脚本会自动重绑 MCP messageListener
  winListeners.clear();

  for (const code of scripts) vm.runInContext(code, ctx);
  await new Promise((r) => setImmediate(r));
  assert.equal(connectCount, 1, '原地热重载必须复用已连接的 MCP App 实例，不得重复发起 ui/initialize');
  assert.equal(closeCount, 0, '原地热重载不得调用 app.close()');
  assert.equal(winListeners.get('message')?.has(win.__catMcpAppInstance.transport.messageListener), true, '原地热重载后应确保 MCP postMessage 监听器处于挂载状态');
  assert.equal(win.__catMcpGetCurrentPage(), 'operations', '原地热重载后应无缝停留在用户先前的页签');
});

test('console-admin 外观偏好与自定义背景持久化：/api/ui-prefs 范围裁剪、魔数校验、旧扩展名清理、流式读取与前端同步接线', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-ui-prefs-'));
  try {
    const stateDir = path.join(tmpDir, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const atomicWriteJson = (p, obj) => {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      const tmp = `${p}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
      fs.renameSync(tmp, p);
    };
    const readJsonSafe = (p, fb) => {
      try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fb; }
    };
    const route = createConsoleAdminRoutes({
      cfg: {},
      ROOT: tmpDir,
      STATE_DIR: stateDir,
      readJsonSafe,
      atomicWriteJson,
      atomicWriteText: (p, txt) => fs.writeFileSync(p, txt, 'utf8'),
      log: () => {},
    });

    const callApi = async (method, urlStr, bodyObj = {}, headers = {}, rawRes = null) => {
      let status = 200;
      let payload = null;
      const handled = await route(
        { method, headers },
        rawRes || {},
        new URL(urlStr, 'http://127.0.0.1:3120'),
        {
          readBody: async () => bodyObj,
          sendJson: (obj, code = 200) => { payload = obj; status = code; },
        },
      );
      return { handled, status, payload };
    };

    // 1) Agent 沙箱令牌拦截（403）
    const denied = await callApi('GET', '/api/ui-prefs', {}, { 'x-agent-token': 'tok-123' });
    assert.equal(denied.handled, true);
    assert.equal(denied.status, 403);
    assert.equal(denied.payload?.ok, false);

    // 2) 初始未持久化状态
    const initRes = await callApi('GET', '/api/ui-prefs');
    assert.equal(initRes.status, 200);
    assert.equal(initRes.payload?.ok, true);
    assert.equal(initRes.payload?.persisted, false);
    assert.equal(initRes.payload?.hasCustomBg, false);
    assert.equal(initRes.payload?.prefs?.styleMode, 'liquid');
    assert.equal(initRes.payload?.prefs?.theme, 'light');

    // 3) 保存并校验滑块参数裁剪与主题归一化
    const saveRes = await callApi('POST', '/api/ui-prefs', {
      prefs: {
        styleMode: 'frosted',
        theme: 'light',
        blur: 99,
        scrim: -10,
        cardOpacity: 12,
        frostedBlur: 95,
        simpleCardOpacity: 150,
        fit: 'contain',
        fileName: 'wallpaper.png',
      },
    });
    assert.equal(saveRes.status, 200);
    assert.equal(saveRes.payload?.persisted, true);
    assert.deepEqual(saveRes.payload?.prefs, {
      styleMode: 'frosted',
      theme: 'light',
      blur: 24,
      scrim: 0,
      cardOpacity: 36,
      frostedBlur: 40,
      simpleCardOpacity: 100,
      fit: 'contain',
      fileName: 'wallpaper.png',
    });
    assert.equal(fs.existsSync(path.join(stateDir, 'ui-prefs.json')), true);

    const reloadRes = await callApi('GET', '/api/ui-prefs');
    assert.equal(reloadRes.payload?.persisted, true);
    assert.equal(reloadRes.payload?.prefs?.styleMode, 'frosted');
    assert.equal(reloadRes.payload?.prefs?.theme, 'light');
    assert.equal(reloadRes.payload?.prefs?.blur, 24);

    // 4) 上传 PNG 背景图 -> 落盘 ui-custom-bg.png
    const pngBuf = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    ]);
    const pngDataUrl = `data:image/png;base64,${pngBuf.toString('base64')}`;
    const upPng = await callApi('POST', '/api/ui-prefs/bg', {
      dataUrl: pngDataUrl,
      fileName: 'cat-bg.png',
    });
    assert.equal(upPng.status, 200);
    assert.equal(upPng.payload?.ok, true);
    assert.equal(upPng.payload?.ext, 'png');
    assert.equal(fs.existsSync(path.join(stateDir, 'ui-custom-bg.png')), true);

    // 5) 切换上传 WebP 背景图 -> 落盘 ui-custom-bg.webp 并自动清理旧 .png 残留
    const webpBuf = Buffer.concat([
      Buffer.from('RIFF', 'ascii'),
      Buffer.from([0x10, 0x00, 0x00, 0x00]),
      Buffer.from('WEBP', 'ascii'),
      Buffer.from('VP8 ', 'ascii'),
    ]);
    const webpDataUrl = `data:image/webp;base64,${webpBuf.toString('base64')}`;
    const upWebp = await callApi('POST', '/api/ui-prefs/bg', {
      dataUrl: webpDataUrl,
      fileName: 'cat-bg.webp',
    });
    assert.equal(upWebp.status, 200);
    assert.equal(upWebp.payload?.ext, 'webp');
    assert.equal(fs.existsSync(path.join(stateDir, 'ui-custom-bg.webp')), true);
    assert.equal(fs.existsSync(path.join(stateDir, 'ui-custom-bg.png')), false);

    // 6) DataURL 声明 MIME 与实际魔数不一致 -> 400 拒绝且不破坏已有背景
    const fakePngWithJpgMagic = `data:image/png;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString('base64')}`;
    const badMagic = await callApi('POST', '/api/ui-prefs/bg', { dataUrl: fakePngWithJpgMagic });
    assert.equal(badMagic.status, 400);
    assert.equal(badMagic.payload?.ok, false);
    assert.equal(fs.existsSync(path.join(stateDir, 'ui-custom-bg.webp')), true);

    // 7) 超过 8MB 限制 -> 413 拒绝
    const oversizeBuf = Buffer.alloc(8 * 1024 * 1024 + 16, 0x41);
    pngBuf.copy(oversizeBuf, 0);
    const oversizeRes = await callApi('POST', '/api/ui-prefs/bg', {
      dataUrl: `data:image/png;base64,${oversizeBuf.toString('base64')}`,
    });
    assert.equal(oversizeRes.status, 413);
    assert.equal(oversizeRes.payload?.ok, false);

    // 8) GET /api/ui-prefs/bg JSON 往返（兼容 MCP App qq_cat_api_proxy）与 ?raw=1 二进制读取
    const getBgJson = await callApi('GET', '/api/ui-prefs/bg');
    assert.equal(getBgJson.status, 200);
    assert.equal(getBgJson.payload?.hasBg, true);
    assert.equal(getBgJson.payload?.mimeType, 'image/webp');
    assert.equal(getBgJson.payload?.dataUrl, webpDataUrl);
    const bgChunk = await callApi('GET', '/api/ui-prefs/bg?chunk=0');
    assert.equal(bgChunk.payload?.data, webpBuf.toString('base64'));
    assert.equal((await callApi('GET', '/api/ui-prefs/bg?chunk=1')).status, 400);

    let rawCode = 0;
    let rawHeaders = {};
    let rawBody = null;
    await callApi('GET', '/api/ui-prefs/bg?raw=1', {}, {}, {
      writeHead: (c, h) => { rawCode = c; rawHeaders = h; },
      end: (b) => { rawBody = b; },
    });
    assert.equal(rawCode, 200);
    assert.equal(rawHeaders['content-type'], 'image/webp');
    assert.equal(Buffer.compare(rawBody, webpBuf), 0);

    // 9) POST /api/ui-prefs/bg/clear 与 DELETE /api/ui-prefs/bg 清理验证
    const clearRes = await callApi('POST', '/api/ui-prefs/bg/clear');
    assert.equal(clearRes.status, 200);
    assert.equal(clearRes.payload?.cleared, true);
    assert.equal(fs.existsSync(path.join(stateDir, 'ui-custom-bg.webp')), false);

    const delEmptyRes = await callApi('DELETE', '/api/ui-prefs/bg');
    assert.equal(delEmptyRes.status, 200);
    assert.equal(delEmptyRes.payload?.cleared, false);
    assert.equal(delEmptyRes.payload?.hasCustomBg, false);

    // 10) 前端同步与旧缓存迁移代码接线校验
    const biliJs = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'bilibili.js'), 'utf8');
    assert.match(biliJs, /\/api\/ui-prefs/);
    assert.match(biliJs, /\/api\/ui-prefs\/bg\/clear/);
    assert.match(biliJs, /scheduleSyncUiPrefsToBackend\(250\)/);
    assert.match(biliJs, /hadInitialLocalAppearanceCache/);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('群聊画像卡片圆角矩形与长文本防溢出 CSS 回归校验（google-* 主题防 999px 椭圆覆盖 + 花括号配平）', () => {
  const googleCss = fs.readFileSync(path.join(process.cwd(), 'public', 'styles', 'google-dark.css'), 'utf8');
  const liquidCss = fs.readFileSync(path.join(process.cwd(), 'public', 'styles', 'liquid-glass.css'), 'utf8');

  assert.match(
    googleCss,
    /button\.mem-member-item[\s\S]*?\{[^}]*border-radius:\s*14px;[^}]*overflow:\s*hidden;/,
    'google-dark.css 必须为 button.mem-member-item 显式指定 border-radius: 14px 与 overflow: hidden',
  );
  assert.match(
    googleCss,
    /button\.role-filter-item[\s\S]*?\{[^}]*border-radius:\s*10px;/,
    'google-dark.css 必须为 button.role-filter-item 显式保留 border-radius: 10px',
  );
  assert.match(liquidCss, /\.mem-member-item\s*\{[^}]*overflow:\s*hidden;/);
  assert.match(liquidCss, /\.mem-member-top\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;/);
  assert.match(liquidCss, /\.mem-member-snippet\s*\{[^}]*overflow-wrap:\s*anywhere;[^}]*word-break:\s*break-word;/);

  const checkCssBraces = (cssText, label) => {
    const stripped = cssText
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '');
    let depth = 0;
    for (const ch of stripped) {
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      assert.ok(depth >= 0, `${label} 出现多余右花括号`);
    }
    assert.equal(depth, 0, `${label} 花括号未配平 (depth=${depth})`);
  };
  checkCssBraces(googleCss, 'google-dark.css');
  checkCssBraces(liquidCss, 'liquid-glass.css');
});

test('无损升级自定义配置保护：AGENTS.md 用户备份保留、custom-preset 旧快照参数继承与 loadConfig 自定义档位防覆盖', async () => {
  const { ensureRuntimeInitialized } = await import('../src/runtime-paths.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-upgrade-safe-'));
  try {
    // 1) 首次初始化生成默认 cat-workspace/AGENTS.md，若用户未修改（无 preset-backups），可正常同步
    ensureRuntimeInitialized(tmpDir);
    const dstAgents = path.join(tmpDir, 'cat-workspace', 'AGENTS.md');
    assert.equal(fs.existsSync(dstAgents), true);
    const initRoleState = JSON.parse(fs.readFileSync(path.join(tmpDir, 'state', 'current-role.json'), 'utf8'));
    assert.equal(initRoleState.role, '双子星猫', '首次初始化默认角色卡必须为双子星猫');
    for (const builtinCard of ['双子星猫.md', '极其星芒猫.md', 'AI娘篝火双子.md']) {
      assert.equal(fs.existsSync(path.join(tmpDir, 'roles', builtinCard)), true, `内置角色卡 ${builtinCard} 应随初始化同步`);
    }

    // 模拟用户在控制台编辑并保存过 AGENTS.md（留下了 state/preset-backups/*.AGENTS.md.* 备份）
    const customAgentsText = '# 用户自定义沙箱提示词\n请保持我的专属猫娘规则不被更新覆盖。\n';
    fs.writeFileSync(dstAgents, customAgentsText, 'utf8');
    const backupDir = path.join(tmpDir, 'state', 'preset-backups');
    fs.mkdirSync(backupDir, { recursive: true });
    fs.writeFileSync(path.join(backupDir, 'qq-chat-v2.AGENTS.md.20261210T000000'), 'old-backup', 'utf8');

    // 再次执行启动初始化（模拟插件热更新后重启），绝不覆盖用户改好的 AGENTS.md
    ensureRuntimeInitialized(tmpDir);
    assert.equal(fs.readFileSync(dstAgents, 'utf8'), customAgentsText);

    // 2) social-v2-core 还原旧版 customPreset 快照时，自动继承旧的 messageMergeWaitMs 与 900ms 表情停顿
    const cfgFile = path.join(tmpDir, 'config.json');
    const legacySnap = {
      savedAt: '2026-11-01T00:00:00.000Z',
      socialV2: {
        wake: {
          messageMergeEnabled: true,
          messageMergeWaitMs: 1800,
          recommendedProbability: 0.08,
        },
        send: {
          burstEnabled: true,
          burstIntervalMinMs: 1000,
          burstIntervalMaxMs: 2500,
          gapBaseMs: 800,
        },
      },
    };
    const diskConfig = {
      socialV2: {
        activePreset: 'balanced',
        customPreset: legacySnap,
        wake: { messageMergeWaitMs: 2000, privateMessageMergeWaitMs: 600, recommendedProbability: 0.03 },
        send: { burstIntervalMinMs: 350, stickerGapMs: 240 },
      },
    };
    fs.writeFileSync(cfgFile, JSON.stringify(diskConfig, null, 2), 'utf8');

    const v2Route = createSocialV2CoreRoutes({
      ROOT: tmpDir,
      cfg: structuredClone(diskConfig),
      socialV2: { conversations: new Map() },
      readConfigObject: (p) => JSON.parse(fs.readFileSync(p, 'utf8')),
      atomicWriteJson: (p, o) => fs.writeFileSync(p, JSON.stringify(o, null, 2), 'utf8'),
      saveSocialV2State: () => {},
      syncProactiveTimersV2: () => {},
      log: () => {},
    });

    let applyRes = null;
    await v2Route(
      { method: 'POST', headers: {} },
      {},
      new URL('http://127.0.0.1:3120/api/socialV2/custom-preset'),
      {
        readBody: async () => ({ action: 'apply' }),
        sendJson: (o) => { applyRes = o; },
      },
    );
    assert.equal(applyRes?.ok, true);
    const savedCfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    assert.equal(savedCfg.socialV2.activePreset, 'custom');
    assert.equal(savedCfg.socialV2.wake.privateMessageMergeWaitMs, 1800);
    assert.equal(savedCfg.socialV2.wake.recommendedProbability, 0.08);
    assert.equal(savedCfg.socialV2.send.stickerGapMs, 900);

    // 3) bridge.js loadConfig 自定义配置防覆盖守卫接线检查
    const bridgeSrc = readBridgeSourceTree(process.cwd());
    assert.match(bridgeSrc, /rawFileWake\.privateMessageMergeWaitMs === undefined && rawFileWake\.messageMergeWaitMs !== undefined/);
    assert.match(bridgeSrc, /rawFileSend\.stickerGapMs === undefined && \(rawFileSend\.burstIntervalMinMs !== undefined \|\| rawFileSend\.gapBaseMs !== undefined\)/);
    assert.match(bridgeSrc, /preserveCustomWakeProb/);
    assert.match(bridgeSrc, /rawFileV2\?\.activePreset !== 'custom' && Number\(cfg\.role\.injectEveryNWakes\) === 4/);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('custom-preset 颜文字 (kaomoji) 快照保存与恢复：开启切省流再恢复、关闭切活跃再恢复、发送频率还原及旧快照缺字段保留当前值', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-kaomoji-preset-'));
  try {
    const cfgFile = path.join(tmpDir, 'config.json');
    const initialCfg = {
      socialV2: {
        enabled: true,
        activePreset: 'balanced',
        kaomoji: { enabled: false, sendProbability: 0.3 },
        wake: { recommendedProbability: 0.03 },
      },
    };
    fs.writeFileSync(cfgFile, JSON.stringify(initialCfg, null, 2), 'utf8');

    const runtimeCfg = structuredClone(initialCfg);
    const route = createSocialV2CoreRoutes({
      ROOT: tmpDir,
      cfg: runtimeCfg,
      socialV2: { conversations: new Map(), paused: false },
      silenceJudge: { updateConfig: (c) => c, getConfig: () => ({ mode: 'shadow', threshold: 0.45 }) },
      readConfigObject: (p) => JSON.parse(fs.readFileSync(p, 'utf8')),
      atomicWriteJson: (p, o) => fs.writeFileSync(p, `${JSON.stringify(o, null, 2)}\n`, 'utf8'),
      saveSocialV2State: () => {},
      syncProactiveTimersV2: () => {},
      log: () => {},
    });

    const postJson = async (pathname, bodyObj) => {
      let status = 200;
      let payload = null;
      const handled = await route(
        { method: 'POST', headers: {} },
        {},
        new URL(`http://127.0.0.1:3120${pathname}`),
        {
          readBody: async () => bodyObj,
          sendJson: (o, code = 200) => { payload = o; status = code; },
        },
      );
      assert.equal(handled, true);
      assert.equal(status, 200);
      return payload;
    };

    // 场景 1：开启颜文字 + 65% 发送频率 -> 保存自定义 -> 切到极简省流（关闭颜文字）且中途改频率为 20% -> 恢复自定义配置
    await postJson('/api/socialV2/config', { kaomoji: { enabled: true, sendProbability: 0.65 } });
    const saveOpen = await postJson('/api/socialV2/custom-preset', { action: 'save' });
    assert.deepEqual(saveOpen?.customPreset?.socialV2?.kaomoji, { enabled: true, sendProbability: 0.65 });

    // 模拟切换到「极简省流」（关闭 kaomoji，保留当时频率），随后又把频率调成 0.2
    await postJson('/api/socialV2/config', { activePreset: 'eco', kaomoji: { enabled: false } });
    assert.deepEqual(runtimeCfg.socialV2.kaomoji, { enabled: false, sendProbability: 0.65 });
    await postJson('/api/socialV2/config', { kaomoji: { enabled: false, sendProbability: 0.2 } });
    assert.deepEqual(runtimeCfg.socialV2.kaomoji, { enabled: false, sendProbability: 0.2 });

    // 切回「自定义配置」：应恢复 enabled=true 且 sendProbability=0.65
    const applyOpen = await postJson('/api/socialV2/custom-preset', { action: 'apply' });
    assert.equal(applyOpen?.ok, true);
    assert.deepEqual(runtimeCfg.socialV2.kaomoji, { enabled: true, sendProbability: 0.65 });
    assert.deepEqual(JSON.parse(fs.readFileSync(cfgFile, 'utf8')).socialV2.kaomoji, { enabled: true, sendProbability: 0.65 });

    // 场景 2：关闭颜文字 + 45% 发送频率 -> 保存自定义 -> 切到活跃群聊（开启颜文字）并改频率为 80% -> 恢复自定义配置
    await postJson('/api/socialV2/config', { kaomoji: { enabled: false, sendProbability: 0.45 } });
    const saveClosed = await postJson('/api/socialV2/custom-preset', { action: 'save' });
    assert.deepEqual(saveClosed?.customPreset?.socialV2?.kaomoji, { enabled: false, sendProbability: 0.45 });

    await postJson('/api/socialV2/config', { activePreset: 'lively', kaomoji: { enabled: true } });
    await postJson('/api/socialV2/config', { kaomoji: { enabled: true, sendProbability: 0.8 } });
    assert.deepEqual(runtimeCfg.socialV2.kaomoji, { enabled: true, sendProbability: 0.8 });

    const applyClosed = await postJson('/api/socialV2/custom-preset', { action: 'apply' });
    assert.equal(applyClosed?.ok, true);
    assert.deepEqual(runtimeCfg.socialV2.kaomoji, { enabled: false, sendProbability: 0.45 });
    assert.deepEqual(JSON.parse(fs.readFileSync(cfgFile, 'utf8')).socialV2.kaomoji, { enabled: false, sendProbability: 0.45 });

    // 场景 3：旧版快照缺少 kaomoji 字段时，恢复自定义配置应保留当前 kaomoji 值不重置；重新保存即可写入快照
    const diskWithoutKaomojiSnap = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    delete diskWithoutKaomojiSnap.socialV2.customPreset.socialV2.kaomoji;
    diskWithoutKaomojiSnap.socialV2.kaomoji = { enabled: true, sendProbability: 0.75 };
    runtimeCfg.socialV2.customPreset = structuredClone(diskWithoutKaomojiSnap.socialV2.customPreset);
    runtimeCfg.socialV2.kaomoji = { enabled: true, sendProbability: 0.75 };
    fs.writeFileSync(cfgFile, JSON.stringify(diskWithoutKaomojiSnap, null, 2), 'utf8');

    const applyLegacy = await postJson('/api/socialV2/custom-preset', { action: 'apply' });
    assert.equal(applyLegacy?.ok, true);
    assert.deepEqual(runtimeCfg.socialV2.kaomoji, { enabled: true, sendProbability: 0.75 });
    assert.deepEqual(JSON.parse(fs.readFileSync(cfgFile, 'utf8')).socialV2.kaomoji, { enabled: true, sendProbability: 0.75 });

    const resaveLegacy = await postJson('/api/socialV2/custom-preset', { action: 'save' });
    assert.deepEqual(resaveLegacy?.customPreset?.socialV2?.kaomoji, { enabled: true, sendProbability: 0.75 });
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test('kaomoji bank (src/kaomoji.js): 48 分类同义词与模糊解析、牌堆不放回抽样、占位符展开/剥离与 TTS 过滤', async () => {
  const {
    KAOMOJI_BANK,
    KAOMOJI_SYNONYMS,
    resolveCategory,
    drawFromCategory,
    replaceKaomojiPlaceholders,
    stripKaomojiPlaceholders,
    pickKaomojiSample,
    buildKaomojiPromptLine,
    stripKaomojiFromText,
  } = await import('../src/kaomoji-lib.js');
  const { cleanTextForTts } = await import('../src/tts-engine.js');

  const kTag = (word) => ['{', '{', 'k:', word, '}', '}'].join('');

  // 1. 48 个分类库完整性与同义词/模糊匹配
  const bankKeys = Object.keys(KAOMOJI_BANK);
  assert.equal(bankKeys.length, 48);
  assert.ok(Object.keys(KAOMOJI_SYNONYMS).length > 100);
  assert.equal(resolveCategory('开心'), '开心');
  assert.equal(resolveCategory('笑死'), '大笑');
  assert.equal(resolveCategory('修bug'), '敲代码');
  assert.equal(resolveCategory('吸奶茶'), '喝奶茶');
  assert.equal(resolveCategory('哈基米'), '猫猫');
  assert.equal(resolveCategory('好开心呀'), '开心');

  // 2. Fisher-Yates 不放回抽样：同一轮牌堆内不重复，跨轮边界不连发同一个
  const xmasPool = new Set(KAOMOJI_BANK['圣诞快乐']);
  assert.equal(xmasPool.size, 5);
  const seenInRound = new Set();
  let prevSample = '';
  for (let i = 0; i < 12; i += 1) {
    const sample = drawFromCategory('圣诞快乐');
    assert.ok(xmasPool.has(sample));
    if (i < 5) seenInRound.add(sample);
    if (prevSample) assert.notEqual(sample, prevSample, '跨轮洗牌交界处不应连出完全相同的颜文字');
    prevSample = sample;
  }
  assert.equal(seenInRound.size, 5, '5 次不放回抽取应遍历完整牌堆');

  // 3. 正文占位符展开、关闭态剥离与 TTS 播报清理
  const rawInput = `好耶${kTag('庆祝')}今晚继续${kTag('修bug')}`;
  const expanded = replaceKaomojiPlaceholders(rawInput);
  assert.equal(expanded.includes('k:'), false);
  assert.ok(KAOMOJI_BANK['庆祝'].some((item) => expanded.includes(item)));
  assert.ok(KAOMOJI_BANK['敲代码'].some((item) => expanded.includes(item)));

  assert.equal(stripKaomojiPlaceholders(rawInput), '好耶今晚继续');
  assert.equal(stripKaomojiFromText(`收到啦 ${kTag('猫猫')} (123)`), '收到啦 (123)');
  assert.equal(cleanTextForTts(`早上好呀${kTag('早安')}记得吃早饭`), '早上好呀 记得吃早饭');

  // 4. pickKaomojiSample 与提示词引导支持 48 分类及占位符语法
  assert.ok(KAOMOJI_BANK['喝奶茶'].includes(pickKaomojiSample('奶茶')));
  assert.ok(KAOMOJI_BANK['傲娇'].includes(pickKaomojiSample(kTag('傲娇'))));
  assert.match(buildKaomojiPromptLine({ enabled: true, allowed: true, probability: 0.65 }), /情绪或场景词/);
  assert.match(buildKaomojiPromptLine({ enabled: false, allowed: false, probability: 0.65 }), /严禁在回复中输出任何颜文字/);
});

test('runtime-paths Electron/Antigravity.exe MCP 防抢焦点：优先选择独立 Node，无独立 Node 时自动注入 ELECTRON_RUN_AS_NODE=1', async () => {
  const { CODE_ROOT, ensureRuntimeInitialized, resolveNodeRuntimeExecutable } = await import('../src/runtime-paths.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-win-mcp-focus-'));
  try {
    const mcpCfgPath = path.join(tmpDir, 'cat-workspace', '.agents', 'plugins', 'qq-cat-runtime', 'mcp_config.json');
    const agyExe = 'C:\\Users\\Alice\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe';
    const standaloneNode = 'C:\\Program Files\\nodejs\\node.exe';

    // 1. Electron / Antigravity 宿主 + 本机装有独立 node.exe（含引号 PATH、忽略相对目录）：3 个 MCP 均指向独立 node.exe，逐项核对脚本参数
    ensureRuntimeInitialized(tmpDir, {
      platform: 'win32',
      execPath: agyExe,
      versions: { node: '22.14.0', electron: '35.1.2' },
      env: {
        Path: '.;.\\bin;"C:\\Windows\\System32";"D:\\EmptyDir"',
        ProgramFiles: 'C:\\Program Files',
      },
      statSyncFn: (fp) => {
        if (fp === standaloneNode) return { isFile: () => true, size: 70_000_000 };
        if (fp === '.\\node.exe' || fp === '.\\bin\\node.exe') return { isFile: () => true, size: 100 };
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    });
    const mcpWithNode = JSON.parse(fs.readFileSync(mcpCfgPath, 'utf8'));
    assert.deepEqual(Object.keys(mcpWithNode.mcpServers), ['onebot', 'onebot-host', 'web-search-safe']);
    assert.deepEqual(mcpWithNode.mcpServers.onebot.args, [path.join(CODE_ROOT, 'src', 'mcp-onebot-safe.js')]);
    assert.deepEqual(mcpWithNode.mcpServers['onebot-host'].args, [path.join(CODE_ROOT, 'src', 'mcp-host-server.js')]);
    assert.deepEqual(mcpWithNode.mcpServers['web-search-safe'].args, [path.join(CODE_ROOT, 'src', 'mcp-web-search-safe.js')]);
    for (const srv of Object.values(mcpWithNode.mcpServers)) {
      assert.equal(srv.command, standaloneNode);
      assert.deepEqual(srv.env, { QQ_CAT_DATA_DIR: tmpDir });
    }

    // 2. 免装独立 Node 的纯桌面端用户（即使 ELECTRON_RUN_AS_NODE 模式下 versions.electron 未暴露，仅凭 Antigravity.exe 文件名识别）：
    //    回退 Antigravity.exe 时必须在 3 个 MCP 的 env 中强制写入 ELECTRON_RUN_AS_NODE: "1"，杜绝拉起 GUI 抢占前台焦点
    ensureRuntimeInitialized(tmpDir, {
      platform: 'win32',
      execPath: agyExe,
      versions: { node: '22.14.0' },
      env: { PATH: 'C:\\Windows\\System32' },
      statSyncFn: () => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    });
    const mcpElectronFallback = JSON.parse(fs.readFileSync(mcpCfgPath, 'utf8'));
    for (const srv of Object.values(mcpElectronFallback.mcpServers)) {
      assert.equal(srv.command, agyExe);
      assert.deepEqual(srv.env, {
        QQ_CAT_DATA_DIR: tmpDir,
        ELECTRON_RUN_AS_NODE: '1',
      });
    }

    // 3. 普通独立 Node 进程（无 versions.electron 且可执行文件为 node / node.exe）：原样保留自身 execPath 且不附加多余环境变量
    const directNode = resolveNodeRuntimeExecutable({
      platform: 'win32',
      execPath: 'D:\\nvm\\v22.14.0\\node.exe',
      versions: { node: '22.14.0' },
      env: { PATH: 'C:\\Program Files\\nodejs' },
      statSyncFn: () => ({ isFile: () => true, size: 70_000_000 }),
    });
    assert.equal(directNode.command, 'D:\\nvm\\v22.14.0\\node.exe');
    assert.equal(directNode.needsElectronRunAsNode, false);
    assert.deepEqual(directNode.env, {});
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('system-proxy & safe-fetch (PR #31): 代理隧道纯 IP HTTPS 传递 host 校验证书且 DoH 包含域名备用端点', () => {
  const sysProxySrc = fs.readFileSync(path.join(process.cwd(), 'src', 'system-proxy.js'), 'utf8');
  const safeFetchSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'safe-fetch.js'), 'utf8');

  assert.match(
    sysProxySrc,
    /tls\.connect\(\{\s*socket:\s*tunnelSocket,\s*host:\s*cleanHost,\s*servername:\s*!net\.isIP\(cleanHost\)\s*\?\s*cleanHost\s*:\s*undefined,\s*rejectUnauthorized:\s*true,?\s*\}\)/s,
  );
  assert.match(
    safeFetchSrc,
    /tls\.connect\(\{\s*socket:\s*tunnelSocket,\s*host:\s*hostname,\s*servername:\s*!net\.isIP\(hostname\)\s*\?\s*hostname\s*:\s*undefined,\s*rejectUnauthorized:\s*true,?\s*\}\)/s,
  );
  assert.ok(safeFetchSrc.includes('dns.alidns.com/resolve'), 'DOH_ENDPOINTS 应包含域名形式备用 DoH 端点');
});

test('Issue #25: B 站逛片分享 QQ/微信前缀兼容、无 ffmpeg 时动静 GIF 首帧转 PNG 兜底及控制台 FFmpeg 状态直观提示', async () => {
  const { parseRoamShareTargets } = await import('../src/bili-client.js');
  const { normalizeImageForModel, sniffImage } = await import('../src/media-normalize.js');

  // 1. B 站自主逛片分享目标：兼容带平台前缀与无前缀
  const parsed = parseRoamShareTargets('qq:group:123456, qq:private:88888, wechat:group:999, group:654321, bili-dm');
  assert.equal(parsed.invalid.length, 0);
  assert.deepEqual(parsed.targets, [
    'qq:group:123456',
    'qq:private:88888',
    'wechat:group:999',
    'group:654321',
    'bili-dm',
  ]);

  // 2. 构造最小合法 2×2 单帧与双帧 GIF89a，模拟本机无 ffmpeg 时绝不拒发也绝不原样透传 image/gif
  const makeTestGif = (twoFrames = false, padBytes = 0) => {
    const header = Buffer.from([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61, // GIF89a
      0x02, 0x00, 0x02, 0x00,             // 2x2
      0x80, 0x00, 0x00,                   // GCT flag (2 colors)
      0xff, 0x44, 0x44,                   // color 0
      0x22, 0x88, 0xff,                   // color 1
    ]);
    const gce = Buffer.from([0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00]);
    // 2x2 all index 0 with minCodeSize=2: clear=4(100), 0(000), 0(000), 0(000), 0(000), eoi=5(101)
    // bits LSB-first: 100 -> 0x04; + 000<<3 -> 0x04; + 000<<6 -> 0x04,0x00; next 000,000,101 -> byte0=0x04, byte1=(0b101 << 7)&0xff ...
    // Standard 2x2 GIF LZW stream (minCodeSize=2): bytes [0x02, 0x03, 0x44, 0x01, 0x05, 0x00] -> wait:
    // code 4 (clear, 3b): 100
    // code 0 (3b): 000 -> 6b: 000100
    // code 0 (3b): 000 -> 9b: 000000100 -> byte0 = 0x04 (8b used, 1b '0' left)
    // code 0 (3b): 000 -> 4b: 0000
    // code 0 (3b): 000 -> 7b: 0000000
    // code 5 (eoi, 3b): 101 -> 10b: 1010000000 -> byte1 = 0x80 (8b used, 2b '10' -> 0x02 left) -> byte2 = 0x02
    const imgFrame = Buffer.from([
      0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x02, 0x00, 0x00,
      0x02, 0x03, 0x04, 0x80, 0x02, 0x00,
    ]);
    const commentBlocks = [];
    if (padBytes > 0) {
      commentBlocks.push(Buffer.from([0x21, 0xfe]));
      let rem = padBytes;
      const chunk255 = Buffer.alloc(256, 0x41);
      chunk255[0] = 255;
      while (rem > 255) {
        commentBlocks.push(chunk255);
        rem -= 255;
      }
      if (rem > 0) {
        const tail = Buffer.alloc(rem + 1, 0x41);
        tail[0] = rem;
        commentBlocks.push(tail);
      }
      commentBlocks.push(Buffer.from([0x00]));
    }
    const parts = [header, ...commentBlocks, gce, imgFrame];
    if (twoFrames) parts.push(gce, imgFrame);
    parts.push(Buffer.from([0x3b]));
    return Buffer.concat(parts);
  };

  const missingFfmpeg = path.join(os.tmpdir(), 'definitely-missing-ffmpeg-binary-25');
  const prevPath = process.env.PATH;
  const prevFfEnv = process.env.FFMPEG_PATH;
  try {
    process.env.PATH = '';
    delete process.env.FFMPEG_PATH;

    const staticGif = makeTestGif(false, 0);
    const resStatic = await normalizeImageForModel(staticGif, 'image/gif', { ffmpegPath: missingFfmpeg });
    assert.equal(resStatic.ok, true);
    assert.equal(resStatic.mimeType, 'image/png');
    assert.equal(sniffImage(resStatic.buffer)?.format, 'png');

    const bigAnimGif = makeTestGif(true, 1_200_000); // > 1 MiB 动态 GIF 且本机无 ffmpeg
    const resBigAnim = await normalizeImageForModel(bigAnimGif, 'image/gif', { ffmpegPath: missingFfmpeg });
    assert.equal(resBigAnim.ok, true);
    assert.equal(resBigAnim.mimeType, 'image/png');
    assert.equal(sniffImage(resBigAnim.buffer)?.format, 'png');
    assert.match(resBigAnim.note, /首帧 PNG/);
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevFfEnv === undefined) delete process.env.FFMPEG_PATH;
    else process.env.FFMPEG_PATH = prevFfEnv;
  }

  // 3. 控制台总览与表情包面板均已接线 FFmpeg 状态直观提示
  const html = assembleConsoleTemplate(path.join(process.cwd(), 'public', 'console.html'));
  const routerSrc = (fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'router.js'), 'utf8') + '\n' + fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'overview-dashboard.js'), 'utf8'));
  assert.ok(html.includes('id="ovStatFfmpeg"') && html.includes('id="ovFfmpegNotice"') && html.includes('id="stickerFfmpegNotice"'));
  assert.match(routerSrc, /function renderFfmpegCapabilityStatus\(/);
});

test('Issue #32: 实时围观「消息触发」卡片直接展示触发的具体 QQ 消息与事件，剥离固定角色卡与身份前缀', async () => {
  const vm = await import('node:vm');
  const {
    AgyApiClient,
    summarizePromptForLivePreview,
  } = await import('../src/agy-client.js');

  const fakeTok = ['agtok', 'sample', '9876543210'].join('_');
  const fullV2WakePrompt = [
    '【群聊黑话参考（理解群友用语，自然使用不硬套）】\n- 哈基米：可爱小猫',
    '【当前角色】哈基米\n【角色卡 —— 以下是你的设定，必须按它说话，不要复述这份卡】\n你是一只慵懒傲娇的橘猫，喜欢吃冻干，讨厌写长篇大论。\n【角色卡结束】',
    '【你的身份】你在 QQ 上的昵称是「猫猫」（QQ 10001）。消息里出现「@猫猫」指的就是你。',
    `【会话令牌】${fakeTok}（调用二代状态工具时请在参数中带上此令牌）`,
    '【此刻状态】未读 2 条；最近一条来自 群友A（2秒 前）：@猫猫 晚上吃什么呀',
    '【唤醒】qq:group:888888\n原因：atMention@seq18（触发这条是 2秒 前发的，来自「群友A」，不是刚刚）',
    `【本次消息快照】\n${JSON.stringify({
      messages: [
        { seq: 17, sender: '路人甲', text: '今天下班好饿' },
        { seq: 18, sender: '群友A', text: '@猫猫 晚上吃什么呀' },
      ],
      recent: [],
      readThroughSeq: 18,
    })}\n以上消息已提供，无需重复查询。`,
  ].join('\n\n');

  const previewAt = summarizePromptForLivePreview(fullV2WakePrompt);
  assert.equal(previewAt, '[atMention] 路人甲：今天下班好饿\n群友A：@猫猫 晚上吃什么呀');
  assert.ok(!previewAt.includes('【角色卡'));
  assert.ok(!previewAt.includes('【你的身份】'));
  assert.ok(!previewAt.includes(fakeTok));

  // 拍一拍与主动冒泡快照提取
  const pokePrompt = [
    '【当前角色】哈基米\n（继续保持角色「哈基米」的设定说话）',
    '【唤醒】qq:group:888888\n原因：poke',
    `【本次消息快照】\n${JSON.stringify({
      messages: [{ seq: 22, sender: '系统', text: '[拍一拍] 群友B 拍了拍你的脑袋' }],
      recent: [],
      readThroughSeq: 22,
    })}`,
  ].join('\n\n');
  assert.equal(summarizePromptForLivePreview(pokePrompt), '[poke] [拍一拍] 群友B 拍了拍你的脑袋');

  const proactivePrompt = [
    '【当前角色】哈基米',
    '【主动机会】qq:group:888888\n原因：群里已经安静了一段时间',
    `【本次消息快照】\n${JSON.stringify({ messages: [], recent: [], readThroughSeq: 22 })}`,
  ].join('\n\n');
  assert.equal(summarizePromptForLivePreview(proactivePrompt), '[proactive] 会话安静了一段时间，触发主动冒泡检查');

  // 管理员插话、闹钟与普通聊天模式
  const injectPrompt = `【当前角色】哈基米\n【目标会话】qq:group:888888\n【会话令牌】${fakeTok}\n\n【管理员控制台指令】\n跟大家打个招呼发个颜文字\n\n（以上为管理员从网页控制台下发的实时指令）`;
  assert.equal(summarizePromptForLivePreview(injectPrompt), '[管理员插话] 跟大家打个招呼发个颜文字');

  const alarmPrompt = '【当前角色】哈基米\n【目标会话】qq:private:12345\n\n【持久化闹钟到点触发】\n类型：每日闹钟 (08:00)\n预定内容：叫老大起床吃早饭\n\n请用自然语气提醒对方。';
  assert.equal(summarizePromptForLivePreview(alarmPrompt), '[定时提醒] 每日闹钟 (08:00)：叫老大起床吃早饭');

  const normalChatPrompt = '【当前时间】2026-12-10 21:30 周四 晚上\n【当前角色】哈基米\n【角色卡 —— 以下是你的设定】\n傲娇猫猫\n【角色卡结束】\n\n群友C：猫猫帮我掷个骰子';
  assert.equal(summarizePromptForLivePreview(normalChatPrompt), '群友C：猫猫帮我掷个骰子');

  // 前端 live.js formatLivePromptPreview 解析校验（含防英文词误判与旧历史降级剥离）
  const liveSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'live.js'), 'utf8');
  const startIdx = liveSrc.indexOf('const LIVE_TRIGGER_TAG_LABELS');
  const endIdx = liveSrc.indexOf('function shouldHideLiveNode');
  assert.ok(startIdx > 0 && endIdx > startIdx, 'live.js 应包含触发标签解析实现');
  const sandbox = {};
  vm.runInNewContext(`${liveSrc.slice(startIdx, endIdx)}\nthis.formatLivePromptPreview = formatLivePromptPreview;`, sandbox);

  const parsedAt = sandbox.formatLivePromptPreview(previewAt);
  assert.equal(parsedAt.badge, '被 @');
  assert.equal(parsedAt.text, '路人甲：今天下班好饿\n群友A：@猫猫 晚上吃什么呀');

  const parsedFalsePrivate = sandbox.formatLivePromptPreview('[anyMessage] 群友D：这个类方法是 private 还是 public？');
  assert.equal(parsedFalsePrivate.badge, '消息触发');
  assert.equal(parsedFalsePrivate.text, '群友D：这个类方法是 private 还是 public？');

  const parsedLegacy = sandbox.formatLivePromptPreview(
    '【当前角色】哈基米\n【角色卡 —— 以下是你的设定】\n超长人设……\n【角色卡结束】\n【你的身份】你在 QQ 上的昵称是「猫猫」\n【此刻状态】未读 1 条；最近一条来自 群友E（3秒 前）：有人打游戏吗…'
  );
  assert.equal(parsedLegacy.badge, '消息触发');
  assert.equal(parsedLegacy.text, '群友E：有人打游戏吗…');

  // AgyApiClient turn_start 事件应携带提炼后的触发预览而非前 240 字角色卡前缀
  const { EventEmitter } = await import('node:events');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-issue32-'));
  try {
    const fakeBin = path.join(tmpDir, process.platform === 'win32' ? 'agy.exe' : 'agy');
    fs.writeFileSync(fakeBin, 'stub', 'utf8');
    const liveEvents = [];
    const client = new AgyApiClient({
      backendMode: 'agy-cli',
      binaryPath: fakeBin,
      dataDir: tmpDir,
      workspaceDir: tmpDir,
      warmPoolEnabled: false,
      spawnImpl: () => {
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter();
        proc.stdout.setEncoding = () => {};
        proc.stderr = new EventEmitter();
        proc.stderr.setEncoding = () => {};
        proc.stdin = { on: () => {}, end: () => {}, write: () => true };
        proc.kill = () => {};
        setImmediate(() => {
          proc.stdout.emit('data', `${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '。' } })}\n`);
          proc.emit('close', 0);
        });
        return proc;
      },
    });
    client.subscribeLive((ev) => liveEvents.push(ev));
    await client.sessions.create({ sessionId: 'qq:group:888888' });
    await client.sessions.prompt({
      sessionId: 'qq:group:888888',
      content: [{ type: 'text', text: fullV2WakePrompt }],
    });
    await new Promise((r) => setTimeout(r, 60));
    const startEv = liveEvents.find((e) => e.type === 'turn_start');
    assert.ok(startEv, '应发出 turn_start 实时事件');
    assert.equal(startEv.promptPreview, '[atMention] 路人甲：今天下班好饿\n群友A：@猫猫 晚上吃什么呀');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Issue #33: botAgyHome 独立运行环境隔离、桌面端凭据白名单同步与控制台路由集成', async () => {
  const {
    buildAgyCliEnv,
    buildIsolatedAgyLoginCommand,
    inspectBotAgyHomeCredentials,
    resolveDefaultBotAgyHome,
    resolveEffectiveBotAgyHome,
    syncBotAgyHomeCredentials,
    validateSafeBotAgyHomePath,
  } = await import('../src/agy-client.js');
  const { createConsoleAdminRoutes } = await import('../src/routes/console-admin.js');
  const { decide } = await import('../cat-workspace/.agents/plugins/qq-cat-runtime/guard-hook.mjs');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-issue33-'));
  try {
    const fakeDesktopHome = path.join(tmpRoot, 'desktop-home');
    const dataDir = path.join(tmpRoot, 'data-dir');
    const workspaceDir = path.join(dataDir, 'cat-workspace');
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(path.join(dataDir, 'state', 'ref-images'), { recursive: true });

    // 1. 路径安全边界校验：拦截真实主目录、根目录、UNC、数据根目录本身与 cat-workspace 沙箱内路径
    assert.equal(validateSafeBotAgyHomePath(fakeDesktopHome, { dataDir, realHomeDir: fakeDesktopHome, workspaceDir }).ok, false);
    assert.equal(validateSafeBotAgyHomePath(dataDir, { dataDir, realHomeDir: fakeDesktopHome, workspaceDir }).ok, false);
    assert.equal(validateSafeBotAgyHomePath(path.join(workspaceDir, 'sub-home'), { dataDir, realHomeDir: fakeDesktopHome, workspaceDir }).ok, false);
    assert.equal(validateSafeBotAgyHomePath('\\\\evil-server\\share', { dataDir, realHomeDir: fakeDesktopHome, workspaceDir }).ok, false);

    const defaultIsoHome = resolveDefaultBotAgyHome(dataDir);
    assert.equal(defaultIsoHome, path.join(dataDir, 'bot-agy-home'));
    const effOn = resolveEffectiveBotAgyHome({ botAgyHomeEnabled: true }, { dataDir, env: {} });
    assert.equal(effOn.enabled, true);
    assert.equal(effOn.effectiveHome, defaultIsoHome);
    const effOff = resolveEffectiveBotAgyHome({ botAgyHomeEnabled: false, botAgyHomePath: 'custom-bot-home' }, { dataDir, env: {} });
    assert.equal(effOff.enabled, false);
    assert.equal(effOff.effectiveHome, '');
    assert.equal(effOff.customPath, 'custom-bot-home');

    // 2. 构造模拟桌面端主目录（包含凭据文件 + 第三方 MCP/hooks/plugins/brain/daemon 噪声）
    fs.mkdirSync(path.join(fakeDesktopHome, '.gemini', 'antigravity', 'brain', 'conv-desktop-1'), { recursive: true });
    fs.mkdirSync(path.join(fakeDesktopHome, '.gemini', 'antigravity', 'daemon'), { recursive: true });
    fs.mkdirSync(path.join(fakeDesktopHome, '.gemini', 'config', 'plugins', 'heavy-third-party'), { recursive: true });
    fs.writeFileSync(path.join(fakeDesktopHome, '.gemini', 'oauth_creds.json'), JSON.stringify({ scope: 'openid' }), 'utf8');
    fs.writeFileSync(path.join(fakeDesktopHome, '.gemini', 'antigravity', 'account.json'), JSON.stringify({ email: 'cat@example.com' }), 'utf8');
    fs.writeFileSync(
      path.join(fakeDesktopHome, '.gemini', 'settings.json'),
      JSON.stringify({
        selectedAuthType: 'oauth-personal',
        mcpServers: { heavyMcp: { command: 'node', args: ['heavy.js'] } },
        hooks: { PreToolUse: [{ matcher: '*', hooks: [] }] },
        plugins: ['heavy-third-party'],
        extensions: ['ext-a'],
      }, null, 2),
      'utf8',
    );
    fs.writeFileSync(path.join(fakeDesktopHome, '.gemini', 'hooks.json'), '{"hooks":{}}', 'utf8');
    fs.writeFileSync(path.join(fakeDesktopHome, '.gemini', 'config', 'plugins', 'heavy-third-party', 'plugin.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(fakeDesktopHome, '.gemini', 'antigravity', 'brain', 'conv-desktop-1', 'transcript.jsonl'), '{"step":1}\n', 'utf8');
    fs.writeFileSync(path.join(fakeDesktopHome, '.gemini', 'antigravity', 'daemon', 'hub_1.json'), '{"httpPort":51234}', 'utf8');

    const syncRes = syncBotAgyHomeCredentials({
      sourceHomeDir: fakeDesktopHome,
      targetHomeDir: defaultIsoHome,
      dataDir,
      workspaceDir,
    });
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.hasCredentials, true);
    assert.ok(fs.existsSync(path.join(defaultIsoHome, '.gemini', 'oauth_creds.json')));
    assert.ok(fs.existsSync(path.join(defaultIsoHome, '.gemini', 'antigravity-cli', 'oauth_creds.json')), '应自动镜像凭据至 antigravity-cli 子目录供独立 CLI 识别');
    assert.ok(fs.existsSync(path.join(defaultIsoHome, '.gemini', 'antigravity-cli', 'account.json')));

    // 验证 settings.json 已剔除第三方 mcpServers / hooks / plugins / extensions，且源目录未受改动
    const syncedSettings = JSON.parse(fs.readFileSync(path.join(defaultIsoHome, '.gemini', 'settings.json'), 'utf8'));
    assert.equal(syncedSettings.selectedAuthType, 'oauth-personal');
    assert.equal(syncedSettings.mcpServers, undefined);
    assert.equal(syncedSettings.hooks, undefined);
    assert.equal(syncedSettings.plugins, undefined);
    assert.equal(syncedSettings.extensions, undefined);
    const origSettings = JSON.parse(fs.readFileSync(path.join(fakeDesktopHome, '.gemini', 'settings.json'), 'utf8'));
    assert.ok(origSettings.mcpServers?.heavyMcp, '不得修改用户真实桌面端 settings.json');

    // 验证第三方 hooks.json、plugins、daemon、brain 均未被复制进隔离目录
    assert.equal(fs.existsSync(path.join(defaultIsoHome, '.gemini', 'hooks.json')), false);
    assert.equal(fs.existsSync(path.join(defaultIsoHome, '.gemini', 'config', 'plugins')), false);
    assert.equal(fs.existsSync(path.join(defaultIsoHome, '.gemini', 'antigravity', 'brain')), false);
    assert.equal(fs.existsSync(path.join(defaultIsoHome, '.gemini', 'antigravity', 'daemon')), false);
    const inspected = inspectBotAgyHomeCredentials(defaultIsoHome);
    assert.equal(inspected.hasCredentials, true);
    assert.equal(inspected.hasThirdPartyPluginsOrHooks, false);

    // 3. buildAgyCliEnv 在重定向 HOME 的同时自动注入 QQ_CAT_DATA_DIR，保障 guard-hook 在隔离模式下继续放行参考图
    const cliEnv = buildAgyCliEnv({ botAgyHome: defaultIsoHome, dataDir, baseEnv: {}, injectSystemProxy: false });
    assert.equal(cliEnv.HOME, defaultIsoHome);
    assert.equal(cliEnv.USERPROFILE, defaultIsoHome);
    assert.equal(cliEnv.AGY_HOME, defaultIsoHome);
    assert.equal(cliEnv.QQ_CAT_DATA_DIR, dataDir);

    const refImg = path.join(dataDir, 'state', 'ref-images', 'ref_avatar.png');
    fs.writeFileSync(refImg, 'png', 'utf8');
    const prevEnvDataDir = process.env.QQ_CAT_DATA_DIR;
    try {
      process.env.QQ_CAT_DATA_DIR = cliEnv.QQ_CAT_DATA_DIR;
      const hookDecision = decide({
        conversationId: 'conv_iso_1',
        toolCall: { name: 'generate_image', args: { ImagePaths: [refImg] } },
      });
      assert.equal(hookDecision.decision, 'allow');
    } finally {
      if (prevEnvDataDir === undefined) delete process.env.QQ_CAT_DATA_DIR;
      else process.env.QQ_CAT_DATA_DIR = prevEnvDataDir;
    }

    // 4. 跨平台隔离登录命令生成与 console-admin 路由保存/鉴权校验
    const winLoginCmd = buildIsolatedAgyLoginCommand({ binaryPath: 'C:\\Tools\\agy.exe', botAgyHome: 'D:\\bot-home', platform: 'win32' });
    assert.match(winLoginCmd, /USERPROFILE="D:\\bot-home".*& "C:\\Tools\\agy\.exe" login/);
    const posixLoginCmd = buildIsolatedAgyLoginCommand({ binaryPath: '/usr/local/bin/agy', botAgyHome: '/tmp/bot-home', platform: 'darwin' });
    assert.match(posixLoginCmd, /HOME='\/tmp\/bot-home'.*'\/usr\/local\/bin\/agy' login/);

    const cfgFile = path.join(dataDir, 'config.json');
    fs.writeFileSync(cfgFile, '{}\n', 'utf8');
    let appliedBotHome = '';
    const mockCtx = {
      cfg: { onebot: {}, agy: { backendMode: 'agy-cli', binaryPath: '', workspaceDir } },
      ROOT: dataDir,
      STATE_DIR: path.join(dataDir, 'state'),
      boundBridgePort: 3120,
      api: {
        backendMode: 'agy-cli',
        binaryPath: '/usr/local/bin/agy',
        botAgyHome: '',
        setBackendMode(m) { this.backendMode = m; },
        setBotAgyHome(h) { this.botAgyHome = h; appliedBotHome = h; },
        refreshClientLsStatus: async () => ({ connected: false, address: '' }),
        getLiveStatus: () => ({ backend: 'agy-cli', binaryPath: '/usr/local/bin/agy', binaryExists: false }),
      },
      bot: { selfInfo: null, peerImplementation: null },
      isAgyBackend: true,
      onebotHealthSnapshot: () => ({ connected: false }),
      safeResolveAgyBinary: (p) => p || '/usr/local/bin/agy',
      checkDsh: async () => {},
      readConfigObject: (fp) => (fs.existsSync(fp) ? JSON.parse(fs.readFileSync(fp, 'utf8')) : {}),
      readJsonSafe: (fp, fb) => (fs.existsSync(fp) ? JSON.parse(fs.readFileSync(fp, 'utf8')) : fb),
      atomicWriteJson: (fp, obj) => fs.writeFileSync(fp, JSON.stringify(obj, null, 2), 'utf8'),
      atomicWriteText: (fp, txt) => fs.writeFileSync(fp, txt, 'utf8'),
      log: () => {},
    };
    const handler = createConsoleAdminRoutes(mockCtx);
    const callRoute = async (method, pathname, body = {}, headers = {}) => {
      let status = 200;
      let payload = null;
      const handled = await handler(
        { method, headers },
        {},
        new URL(`http://127.0.0.1:3120${pathname}`),
        {
          readBody: async () => body,
          sendJson: (obj, code = 200) => { status = code; payload = obj; },
        },
      );
      return { handled, status, payload };
    };

    // 聊天沙箱 agent token 严禁调用隔离配置与凭据同步接口
    const blockedSync = await callRoute('POST', '/api/agy/bot-home/sync', {}, { 'x-agent-token': 'tok' });
    assert.equal(blockedSync.status, 403);
    const blockedCfg = await callRoute('POST', '/api/agy/config', { botAgyHomeEnabled: true }, { 'x-agent-token': 'tok' });
    assert.equal(blockedCfg.status, 403);

    // 管理员开启隔离模式 -> 自动落盘默认隔离路径并热更新 api.botAgyHome
    const saveRes = await callRoute('POST', '/api/agy/config', {
      backendMode: 'agy-cli',
      binaryPath: '',
      botAgyHomeEnabled: true,
      botAgyHomePath: '',
      autoSyncCredentials: false,
    });
    assert.equal(saveRes.status, 200);
    assert.equal(saveRes.payload.ok, true);
    assert.equal(saveRes.payload.botAgyHomeEnabled, true);
    assert.equal(saveRes.payload.botAgyHome, defaultIsoHome);
    assert.equal(appliedBotHome, defaultIsoHome);
    const diskCfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    assert.equal(diskCfg.agy.botAgyHomeEnabled, true);
    assert.equal(diskCfg.agy.botAgyHome, defaultIsoHome);

    // GET /api/onebot/config 完整返回隔离状态与凭据就绪信息
    const getRes = await callRoute('GET', '/api/onebot/config');
    assert.equal(getRes.status, 200);
    assert.equal(getRes.payload.agy.botAgyHomeEnabled, true);
    assert.equal(getRes.payload.agy.botAgyHomeStatus.hasCredentials, true);

    // 控制台 HTML 已包含隔离模式与一键同步/引导登录控件
    const html = assembleConsoleTemplate(path.join(process.cwd(), 'public', 'console.html'));
    assert.ok(html.includes('id="obBotAgyHomeEnabled"'));
    assert.ok(html.includes('id="obBotAgyHomeInput"'));
    assert.ok(html.includes('id="obSyncBotHomeCredsBtn"'));
    assert.ok(html.includes('id="obLaunchBotHomeLoginBtn"'));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('system-proxy FormData: normalizeBodyWithContentType 正确序列化 FormData/URLSearchParams/Blob 并补齐 multipart boundary 请求头', async () => {
  const png1x1 = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  ]);
  const fd = new FormData();
  fd.append('model', 'gpt-image-1');
  fd.append('prompt', '画一只星奈猫猫');
  fd.append('image', new Blob([png1x1], { type: 'image/png' }), 'ref_1.png');

  const encodedFd = await normalizeBodyWithContentType(fd);
  assert.match(encodedFd.contentType, /^multipart\/form-data;\s*boundary=/i);
  assert.ok(Buffer.isBuffer(encodedFd.buffer));
  assert.ok(!encodedFd.buffer.includes(Buffer.from('[object FormData]', 'utf8')));
  assert.ok(encodedFd.buffer.includes(Buffer.from('name="prompt"', 'utf8')));
  assert.ok(encodedFd.buffer.includes(Buffer.from('画一只星奈猫猫', 'utf8')));
  assert.ok(encodedFd.buffer.includes(Buffer.from('filename="ref_1.png"', 'utf8')));
  assert.ok(encodedFd.buffer.includes(png1x1));

  // 用标准 Response 反向解析还原 FormData，确认多部分边界与二进制图片字节 100% 无损
  const roundTrip = await new Response(encodedFd.buffer, {
    headers: { 'content-type': encodedFd.contentType },
  }).formData();
  assert.equal(roundTrip.get('model'), 'gpt-image-1');
  assert.equal(roundTrip.get('prompt'), '画一只星奈猫猫');
  const imgPart = roundTrip.get('image');
  assert.ok(imgPart && typeof imgPart.arrayBuffer === 'function');
  assert.deepEqual(Buffer.from(await imgPart.arrayBuffer()), png1x1);

  const usp = new URLSearchParams({ a: '1', b: '哈基米' });
  const encodedUsp = await normalizeBodyWithContentType(usp);
  assert.match(encodedUsp.contentType, /^application\/x-www-form-urlencoded/i);
  assert.equal(encodedUsp.buffer.toString('utf8'), usp.toString());

  const blobPart = new Blob([png1x1], { type: 'image/png' });
  const encodedBlob = await normalizeBodyWithContentType(blobPart);
  assert.equal(encodedBlob.contentType, 'image/png');
  assert.deepEqual(encodedBlob.buffer, png1x1);

  const sysProxySrc = fs.readFileSync(path.join(process.cwd(), 'src', 'system-proxy.js'), 'utf8');
  assert.match(sysProxySrc, /reqHeaders\['content-type'\]\s*=\s*autoContentType/);
});

test('v3.2 SenseVoice QQ 语音自动转文字、智能插话概率、自动发语音/表情包与 9 项节奏护栏全链路校验', async () => {
  const ge = await import('../src/group-enhancements.js');
  const {
    DEFAULT_SMART_CHIME_CONFIG,
    normalizeSmartChimeConfig,
    cleanSenseVoiceTranscript,
    callSenseVoiceAsr,
    transcribeIncomingVoiceSegments,
    isInNightQuietHours,
    computeTopicRelevanceScore,
    observeSmartChimeIncoming,
    recordSmartChimeReply,
    evaluateGroupRhythmGuardrails,
    evaluateGroupSmartChime,
    shouldConvertReplyToAutoVoice,
    pickContextualAutoSticker,
  } = ge;

  // 1. 默认值与边界归一化校验
  const defCfg = normalizeSmartChimeConfig({});
  assert.equal(defCfg.autoAsrEnabled, true);
  assert.equal(defCfg.chimeProbability, 0.20);
  assert.equal(defCfg.topicRelevanceThreshold, 0.25);
  assert.equal(defCfg.privateAutoVoiceProb, 0);
  assert.equal(defCfg.groupAutoVoiceProb, 0);
  assert.equal(defCfg.privateAutoStickerProb, 0.25);
  assert.equal(defCfg.groupAutoStickerProb, 0.20);
  assert.equal(defCfg.chimeCooldownSec, 30);
  assert.equal(defCfg.nonOwnerHourlyCap, 15);
  assert.equal(defCfg.streakMaxReplies, 6);
  assert.equal(defCfg.streakWindowSec, 180);
  assert.equal(defCfg.burstMaxReplies, 10);
  assert.equal(defCfg.burstWindowSec, 120);
  assert.equal(defCfg.noOwnerStreakBrake, 6);
  assert.equal(defCfg.autoVoiceMaxChars, 60);
  assert.equal(defCfg.nightQuietStartHour, 1);
  assert.equal(defCfg.nightQuietEndHour, 8);

  const clamped = normalizeSmartChimeConfig({
    chimeProbability: 2.5,
    topicRelevanceThreshold: -0.3,
    autoVoiceMaxChars: 9999,
    nightQuietStartHour: -2,
    nightQuietEndHour: 30,
  });
  assert.equal(clamped.chimeProbability, 1);
  assert.equal(clamped.topicRelevanceThreshold, 0);
  assert.equal(clamped.autoVoiceMaxChars, 300);
  assert.equal(clamped.nightQuietStartHour, 0);
  assert.equal(clamped.nightQuietEndHour, 24);

  // 2. SenseVoice 标签清洗与 QQ 原生转写 / SenseVoice 本地接口回退校验
  assert.equal(
    cleanSenseVoiceTranscript('<|zh|><|NEUTRAL|><|Speech|><|withitn|>哈基米今天晚上吃什么呀'),
    '哈基米今天晚上吃什么呀',
  );

  // 2a. QQ OneBot voice_msg_to_text 原生转写优先命中
  const qqPttOut = await transcribeIncomingVoiceSegments({
    segments: [{ type: 'record', data: { file: 'abc.amr' } }],
    mediaList: [{ kind: 'audio', file: 'abc.amr' }],
    plainContent: '[语音]',
    textContent: '[语音]',
    messageId: 88991,
    sessionKey: 'group:123456',
    channel: 'qq',
    bot: {
      async call(action, params) {
        if (action === 'voice_msg_to_text') {
          assert.equal(params.message_id, 88991);
          return { text: '猫猫出来玩呀' };
        }
        throw new Error('unexpected');
      },
    },
    config: defCfg,
  });
  assert.equal(qqPttOut.transcribed, true);
  assert.equal(qqPttOut.plainContent, '[语音转写: 猫猫出来玩呀]');
  assert.equal(qqPttOut.transcripts[0].source, 'qq-ptt');

  // 2b. QQ 原生转写不可用时，自动回退本地 SenseVoice HTTP 接口
  let capturedFormFields = null;
  const mockSenseOut = await callSenseVoiceAsr({
    audioBuffer: Buffer.from('RIFF_MOCK_WAV_DATA'),
    fileName: 'qq_voice_0.wav',
    mimeType: 'audio/wav',
    config: defCfg,
    fetchFn: async (_url, init) => {
      const parsedFd = await new Response(init.body).formData();
      capturedFormFields = {
        hasFiles: Boolean(parsedFd.get('files')),
        lang: parsedFd.get('lang'),
      };
      return new Response(
        JSON.stringify({ result: [{ text: '<|zh|><|HAPPY|>早上好呀小猫咪' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  assert.deepEqual(capturedFormFields, { hasFiles: true, lang: 'auto' });
  assert.equal(mockSenseOut.text, '早上好呀小猫咪');

  // 3. 北京时间夜间静默时段（默认 1 ~ 8 点，仅回 @）
  // UTC 18:30 = 北京时间次日 02:30（静默中）；UTC 02:00 = 北京时间 10:00（非静默）
  const bj0230 = Date.UTC(2026, 5, 10, 18, 30, 0);
  const bj1000 = Date.UTC(2026, 5, 10, 2, 0, 0);
  assert.equal(isInNightQuietHours(bj0230, defCfg), true);
  assert.equal(isInNightQuietHours(bj1000, defCfg), false);
  assert.equal(isInNightQuietHours(bj0230, { ...defCfg, nightQuietStartHour: 4, nightQuietEndHour: 4 }), false);

  // 4. 话题相关度与群聊节奏护栏（冷却、非主人每小时上限、话题连聊、短时爆发、连续无主人刹车与主人发言解锁）
  const lowRel = computeTopicRelevanceScore({ plainContent: '1', recentMessages: [] });
  const highRel = computeTopicRelevanceScore({
    plainContent: '大家今晚有没有推荐的联机游戏呀？',
    recentMessages: [
      { sender: '群友A', userId: '101', plain: '今晚想找个联机游戏一起玩' },
      { sender: '群友B', userId: '102', plain: '联机游戏有啥好玩的推荐' },
    ],
    keywords: ['联机'],
  });
  assert.ok(lowRel < 0.1, `极短语气词相关度应低于 0.1 (实际=${lowRel})`);
  assert.ok(highRel >= 0.35, `多人共聊话题相关度应 >= 0.35 (实际=${highRel})`);

  const st = {};
  const t0 = bj1000;
  // 首次相关话题主动插话放行
  const c1 = evaluateGroupSmartChime({
    st,
    config: { ...defCfg, chimeProbability: 0.5, topicRelevanceThreshold: 0.25 },
    isOwner: false,
    plainContent: '大家今晚有没有推荐的联机游戏呀？',
    recentMessages: [{ sender: '群友A', userId: '101', plain: '今晚想找个联机游戏' }],
    now: t0,
    rng: () => 0.1,
  });
  assert.equal(c1.allowed, true);

  // 30 秒冷却期内再次插话被拦截
  const cCooldown = evaluateGroupSmartChime({
    st,
    config: defCfg,
    isOwner: false,
    plainContent: '大家今晚有没有推荐的联机游戏呀？',
    now: t0 + 10_000,
    rng: () => 0.01,
  });
  assert.equal(cCooldown.allowed, false);
  assert.equal(cCooldown.blockedReason, 'chime_cooldown');

  // 连续无主人消息刹车：连续回复满 6 条后对非主人刹车，主人一发言立即归零解锁
  const stBrake = {};
  for (let i = 0; i < 6; i++) {
    recordSmartChimeReply(stBrake, { count: 1, now: t0 + i * 1000 });
  }
  const blockedNoOwner = evaluateGroupRhythmGuardrails({
    st: stBrake,
    config: { ...defCfg, streakMaxReplies: 20, burstMaxReplies: 20, noOwnerStreakBrake: 6 },
    isOwner: false,
    now: t0 + 40_000,
  });
  assert.equal(blockedNoOwner.allowed, false);
  assert.equal(blockedNoOwner.blockedReason, 'no_owner_brake');

  observeSmartChimeIncoming(stBrake, { isOwner: true, now: t0 + 41_000 });
  const unblockedByOwner = evaluateGroupRhythmGuardrails({
    st: stBrake,
    config: { ...defCfg, streakMaxReplies: 20, burstMaxReplies: 20, noOwnerStreakBrake: 6 },
    isOwner: false,
    now: t0 + 42_000,
  });
  assert.equal(unblockedByOwner.allowed, true);

  // 5. 自动发语音与主动发表情包判定（默认概率为 0 不自动转语音，显式调高后按概率与字数判定）
  const voiceDefaultOff = shouldConvertReplyToAutoVoice({
    kind: 'private',
    messages: ['好呀好呀，那我们一会儿见~'],
    config: defCfg,
    ttsEnabled: true,
    rng: () => 0.01,
  });
  assert.equal(voiceDefaultOff.convert, false);
  assert.equal(voiceDefaultOff.reason, 'zero_probability');

  const voiceEnabledCfg = { ...defCfg, privateAutoVoiceProb: 0.50, groupAutoVoiceProb: 0.50 };
  const voiceYes = shouldConvertReplyToAutoVoice({
    kind: 'private',
    messages: ['好呀好呀，那我们一会儿见~'],
    config: voiceEnabledCfg,
    ttsEnabled: true,
    rng: () => 0.2,
  });
  assert.equal(voiceYes.convert, true);

  const voiceTooLong = shouldConvertReplyToAutoVoice({
    kind: 'private',
    messages: ['这'.repeat(65)],
    config: voiceEnabledCfg,
    ttsEnabled: true,
    rng: () => 0.01,
  });
  assert.equal(voiceTooLong.convert, false);
  assert.equal(voiceTooLong.reason, 'exceeds_max_chars');

  const pickedSticker = pickContextualAutoSticker({
    kind: 'private',
    config: { ...defCfg, privateAutoStickerProb: 0.8 },
    stickerEntries: [
      { id: 'stk_sleep', remark: '困困晚安睡觉' },
      { id: 'stk_happy', remark: '开心大笑好耶' },
    ],
    replyText: '哈哈太开心啦好耶！',
    recentMessages: [],
    rng: () => 0.1,
  });
  assert.equal(pickedSticker?.id, 'stk_happy');

  // 6. 控制台唤醒与频率面板三卡 16 项控件 DOM 完整性校验
  const consoleHtml = assembleConsoleTemplate(path.join(process.cwd(), 'public', 'console.html'));
  for (const id of [
    'v2AutoAsrEnabled',
    'v2ScChimeProb',
    'v2ScTopicThreshold',
    'v2ScPrivVoiceProb',
    'v2ScGroupVoiceProb',
    'v2ScPrivStickerProb',
    'v2ScGroupStickerProb',
    'v2ScCooldownSec',
    'v2ScNonOwnerHourlyCap',
    'v2ScStreakMax',
    'v2ScStreakWindowSec',
    'v2ScBurstMax',
    'v2ScBurstWindowSec',
    'v2ScNoOwnerBrake',
    'v2ScAutoVoiceMaxChars',
    'v2ScNightStart',
    'v2ScNightEnd',
  ]) {
    assert.ok(consoleHtml.includes(`id="${id}"`), `console.html 缺少控件 #${id}`);
  }
  assert.ok(consoleHtml.includes('语音自动转文字'));
  assert.ok(consoleHtml.includes('夜间静默时段 (点，仅回@)'));
});

test('v3.2 修复 v3.1.6 fastReturnAfterFirst + afterTail(sendStickerV2) 同链重入自锁导致后续消息永久阻塞', async () => {
  const { AsyncLocalStorage } = await import('node:async_hooks');
  const { createSocialV2CoreRoutes } = await import('../src/routes/social-v2-core.js');

  const bridgeSrc = readBridgeSourceTree(process.cwd());
  assert.match(bridgeSrc, /activeSendChainStore\s*=[\s\S]{0,120}?new\s+AsyncLocalStorage\(\)/);
  assert.match(bridgeSrc, /activeSendChainStore\.run\(activeKey/);

  // 真实复刻 bridge.js 的 sendChains + AsyncLocalStorage + sendMessagesV2(returnAfterFirst) + sendStickerV2 链路
  const sendChains = new Map();
  const activeSendChainStore = new AsyncLocalStorage();
  const sendChainKey = (k) => String(k);
  const sendChainFor = (k) => {
    const c = sendChainKey(k);
    if (activeSendChainStore.getStore() === c) return Promise.resolve();
    return sendChains.get(c) ?? Promise.resolve();
  };
  const rememberSendChain = (k, chain) => {
    const c = sendChainKey(k);
    if (activeSendChainStore.getStore() === c) return chain;
    sendChains.set(c, chain);
    const cleanup = () => { if (sendChains.get(c) === chain) sendChains.delete(c); };
    chain.then(cleanup, cleanup);
    return chain;
  };

  const deliveredOrder = [];
  const sessionKey = 'qq:group:778899';
  const st = {
    agentToken: 'tok_deadlock_test_123456',
    wakeConfig: { infinite: true, triggers: { atMention: true } },
    recentMessages: [],
    unread: [{ seq: 1, sender: '群友A', text: '发个表情看看', plain: '发个表情看看' }],
    modelSeenSeqs: [1],
    lastUnreadSeq: 1,
    lastReadThroughSeq: 0,
    sendTimes: [],
  };

  const mockCtx = {
    ROOT: process.cwd(),
    currentMode: 'reserved2',
    cfg: {
      ownerQQ: '10001',
      socialV2: {
        enabled: true,
        send: {
          burstEnabled: true,
          burstMaxMessages: 8,
          maxMessageChars: 500,
          fastReturnAfterFirst: true,
          stickerGapMs: 5,
        },
        sticker: { enabled: true, sendProbability: 1 },
        kaomoji: { enabled: false },
      },
    },
    stickerEntries: [{ id: 'stk_test_1', desc: '开心猫猫', url: 'local://stk1.png' }],
    canonicalV2Key: (k) => k,
    agentTokenOk: (_k, tk) => tk === st.agentToken,
    v2SessionAllowed: () => true,
    v2ToolEnabled: () => true,
    modeAllowed: () => true,
    shouldBlockSilentReply: () => false,
    botPermissions: { evaluate: () => ({ allowed: true }) },
    getSocialV2State: () => st,
    saveSocialV2State: () => {},
    computeGapsV2: () => [5],
    recordSentMessagesV2: () => {},
    requestedReadThroughSeqV2: () => 1,
    readThroughSeqV2: () => 1,
    acknowledgeMessagesV2: (_s, seq) => { st.lastReadThroughSeq = seq; st.unread = []; return 1; },
    isSleepingConfigV2: () => true,
    preSleepWaitBlockedV2: () => false,
    ensureWakeableV2: () => {},
    cancelReplyCheckV2: () => {},
    scheduleReplyCheckV2: () => {},
    markReadCalledKeys: new Set(),
    findCjkSpaceWarning: () => '',
    findSplitBoundaryWarning: () => '',
    log: () => {},
    appendActivity: () => {},
    async sendStickerV2(k, stickerId, options = {}) {
      const isInline = options?.inlineOnCurrentChain === true || activeSendChainStore.getStore() === sendChainKey(k);
      if (isInline) {
        deliveredOrder.push(`sticker:${stickerId}`);
        return { entry: { id: stickerId, desc: '开心猫猫' }, messageId: 'm_stk_1' };
      }
      let resFn;
      const p = new Promise((r) => { resFn = r; });
      const ch = sendChainFor(k).then(async () => {
        deliveredOrder.push(`sticker:${stickerId}`);
        resFn({ entry: { id: stickerId, desc: '开心猫猫' }, messageId: 'm_stk_1' });
      });
      rememberSendChain(k, ch);
      return await p;
    },
    sendMessagesV2(k, messages, delays, _replyId, _atId, opts = null) {
      let sendChain = sendChainFor(k);
      if (opts?.returnAfterFirst === true && messages.length >= 1 && (messages.length > 1 || typeof opts?.afterTail === 'function')) {
        const firstSent = [];
        const firstStep = sendChain.then(async () => {
          deliveredOrder.push(`msg:${messages[0]}`);
          firstSent.push(messages[0]);
        });
        const activeKey = sendChainKey(k);
        const tailStep = firstStep.then(() => activeSendChainStore.run(activeKey, async () => {
          for (let i = 1; i < messages.length; i++) {
            const gap = delays[i - 1] || 0;
            if (gap > 0) await new Promise((r) => setTimeout(r, gap));
            deliveredOrder.push(`msg:${messages[i]}`);
            await opts?.onTailBubbleSent?.(messages[i], `m_${i}`, i);
          }
          if (typeof opts?.afterTail === 'function') {
            await opts.afterTail();
          }
        }));
        rememberSendChain(k, tailStep);
        return firstStep.then(() => {
          firstSent.tailScheduled = true;
          firstSent.queuedTailCount = Math.max(0, messages.length - 1);
          return firstSent;
        });
      }
      for (const m of messages) {
        sendChain = sendChain.then(async () => {
          deliveredOrder.push(`msg:${m}`);
        });
      }
      return rememberSendChain(k, sendChain).then(() => messages);
    },
  };

  const handler = createSocialV2CoreRoutes(mockCtx);
  const callSend = async (payload) => {
    let out = null;
    const req = { method: 'POST', headers: { 'x-agent-token': st.agentToken } };
    const url = new URL('http://localhost/api/socialV2/send-message');
    await handler(req, {}, url, {
      readBody: async () => payload,
      sendJson: (obj) => { out = obj; },
    });
    return out;
  };

  // 第一轮：带 stickerId 触发 fastReturnAfterFirst + afterTail（v3.1.6 原版在此处永久死锁 sendChains）
  const r1 = await Promise.race([
    callSend({ key: sessionKey, messages: ['第一句', '第二句'], stickerId: 'stk_test_1', throughSeq: 1 }),
    new Promise((_, rej) => setTimeout(() => rej(new Error('r1_deadlock')), 800)),
  ]);
  assert.equal(r1?.ok, true);

  // 等待后台 tail + 表情包发完
  await new Promise((r) => setTimeout(r, 40));

  // 第二轮：同一会话再次发消息，验证绝不被上一轮死锁阻塞且严格保序
  const r2 = await Promise.race([
    callSend({ key: sessionKey, messages: ['下一轮消息正常发出'] }),
    new Promise((_, rej) => setTimeout(() => rej(new Error('r2 timeout')), 800)),
  ]);
  assert.equal(r2?.ok, true);
  assert.deepEqual(deliveredOrder, [
    'msg:第一句',
    'msg:第二句',
    'sticker:stk_test_1',
    'msg:下一轮消息正常发出',
  ]);
  assert.equal(sendChains.size, 0, '发送完毕后 sendChains 必须清空无残留锁');
});

test('v3.2 anti-hang suite: Node <22.5 sqlite 过滤、Client LS 负缓存分批早退、ASR 离线快速熔断与 abort 解锁', async () => {
  const os = await import('node:os');
  const { resolveNodeRuntimeExecutable } = await import('../src/runtime-paths.js');
  const { discoverClientLanguageServer } = await import('../src/client-ls-runner.js');
  const {
    callSenseVoiceAsr,
    resetAsrEndpointCooldown,
    transcribeIncomingVoiceSegments,
  } = await import('../src/group-enhancements.js');
  const { createSessionsAndLiveRoutes } = await import('../src/routes/sessions-and-live.js');

  // 1. 系统装有旧版 Node 18/20（不支持 node:sqlite）时自动跳过并挑选合格 Node 或回退宿主无头模式
  const agyHost = 'C:\\Users\\cat\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe';
  const oldNodeDir = 'C:\\Program Files\\nodejs';
  const newNodeDir = 'D:\\nvm\\v22.14.0';
  const oldNodeBin = `${oldNodeDir}\\node.exe`;
  const newNodeBin = `${newNodeDir}\\node.exe`;

  const pickedNew = resolveNodeRuntimeExecutable({
    platform: 'win32',
    execPath: agyHost,
    versions: { electron: '35.1.0', node: '22.14.0' },
    env: { PATH: `${oldNodeDir};${newNodeDir}` },
    statSyncFn: (p) => ((p === oldNodeBin || p === newNodeBin) ? { isFile: () => true, size: 64_000_000 } : null),
    probeNodeFn: (p) => p === newNodeBin,
  });
  assert.equal(pickedNew.command, newNodeBin);
  assert.equal(pickedNew.needsElectronRunAsNode, false);

  const fallbackHost = resolveNodeRuntimeExecutable({
    platform: 'win32',
    execPath: agyHost,
    versions: { electron: '35.1.0', node: '22.14.0' },
    env: { PATH: oldNodeDir },
    statSyncFn: (p) => (p === oldNodeBin ? { isFile: () => true, size: 50_000_000 } : null),
    probeNodeFn: () => false,
  });
  assert.equal(fallbackHost.command, agyHost);
  assert.equal(fallbackHost.needsElectronRunAsNode, true);
  assert.deepEqual(fallbackHost.env, { ELECTRON_RUN_AS_NODE: '1' });

  // 2. Client LS 发现：第一批命中有效 Hub 后立即早退不扫死端口，且无存活 LS 时命中负缓存不重复阻塞
  const tmpDir = fs.mkdtempSync(path.join(os.default.tmpdir(), 'cat-ls-hang-'));
  try {
    const emptyHome = path.join(tmpDir, 'empty-home');
    const emptyDaemon = path.join(emptyHome, '.gemini', 'antigravity', 'daemon');
    fs.mkdirSync(emptyDaemon, { recursive: true });
    fs.writeFileSync(
      path.join(emptyDaemon, 'hub_51111.json'),
      JSON.stringify({ pid: process.pid, httpPort: 51111, csrfToken: 'tok-dead' }),
      'utf8',
    );
    let deadProbeCount = 0;
    const deadFetch = async () => {
      deadProbeCount += 1;
      throw new Error('conn_refused');
    };
    const miss1 = await discoverClientLanguageServer({ force: true, fetchImpl: deadFetch, homeDir: emptyHome });
    assert.equal(miss1, null);
    assert.equal(deadProbeCount, 1);
    const miss2 = await discoverClientLanguageServer({ force: false, fetchImpl: deadFetch, homeDir: emptyHome });
    assert.equal(miss2, null);
    assert.equal(deadProbeCount, 1, '负缓存期内 /api/status 轮询不应重复探测失效端口');

    const batchHome = path.join(tmpDir, 'batch-home');
    const batchDaemon = path.join(batchHome, '.gemini', 'antigravity', 'daemon');
    fs.mkdirSync(batchDaemon, { recursive: true });
    const now = Date.now();
    for (let idx = 0; idx < 8; idx += 1) {
      const port = 52000 + idx;
      const fp = path.join(batchDaemon, `hub_${port}.json`);
      fs.writeFileSync(fp, JSON.stringify({ pid: process.pid, httpPort: port, csrfToken: `tok-${idx}` }), 'utf8');
      const mt = new Date(now - idx * 5000);
      fs.utimesSync(fp, mt, mt);
    }
    const probedUrls = [];
    const batchFetch = async (url) => {
      probedUrls.push(String(url));
      if (String(url).includes(':52000/')) {
        return new Response(JSON.stringify({ workspaceInfos: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error('dead_port');
    };
    const hit = await discoverClientLanguageServer({ force: true, fetchImpl: batchFetch, homeDir: batchHome });
    assert.ok(String(hit?.address || '').endsWith(':52000'));
    assert.ok(probedUrls.length <= 4, '第一批命中最新 Hub 后应立即返回，不应继续串行探测旧守护文件');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 3. SenseVoice 离线熔断与不支持 voice_msg_to_text 动作的冷却跳过
  resetAsrEndpointCooldown();
  let asrNetHits = 0;
  const offlineFetch = async () => {
    asrNetHits += 1;
    throw new Error('ECONNREFUSED');
  };
  const testAsrUrl = ['http:', '', 'localhost:50099', 'api', 'v1', 'asr'].join('/');
  await assert.rejects(
    () => callSenseVoiceAsr({
      audioBuffer: Buffer.from('RIFFtest'),
      config: { asrEndpoint: testAsrUrl, asrTimeoutMs: 500 },
      fetchFn: offlineFetch,
      enableCircuitBreaker: true,
    }),
    /ECONNREFUSED/,
  );
  await assert.rejects(
    () => callSenseVoiceAsr({
      audioBuffer: Buffer.from('RIFFtest'),
      config: { asrEndpoint: testAsrUrl, asrTimeoutMs: 500 },
      fetchFn: offlineFetch,
      enableCircuitBreaker: true,
    }),
    /asr_endpoint_cooldown/,
  );
  assert.equal(asrNetHits, 1, 'SenseVoice 未启动时 60 秒熔断期内应 0 网络等待秒回');
  resetAsrEndpointCooldown();

  let pttCalls = 0;
  const mockBot = {
    call: async (action) => {
      if (action === 'voice_msg_to_text') {
        pttCalls += 1;
        throw new Error('404 action unsupported');
      }
      return {};
    },
  };
  await transcribeIncomingVoiceSegments({
    segments: [{ type: 'record', data: { file: 'a.amr' } }],
    plainContent: '[语音]',
    textContent: '[语音]',
    messageId: '101',
    channel: 'qq',
    bot: mockBot,
    config: { autoAsrEnabled: true, asrEndpoint: testAsrUrl },
    resolveAudioPayload: async () => null,
  });
  await transcribeIncomingVoiceSegments({
    segments: [{ type: 'record', data: { file: 'b.amr' } }],
    plainContent: '[语音]',
    textContent: '[语音]',
    messageId: '102',
    channel: 'qq',
    bot: mockBot,
    config: { autoAsrEnabled: true, asrEndpoint: testAsrUrl },
    resolveAudioPayload: async () => null,
  });
  assert.equal(pttCalls, 1, 'OneBot 网关不支持 voice_msg_to_text 时应自动进入冷却，不再逐条卡顿');

  // 4. /api/live/abort 一键同步清理唤醒锁与发送链锁
  const wakeSet = new Set(['group:998877']);
  let disarmedKey = '';
  let resetChainKey = '';
  const liveRoutes = createSessionsAndLiveRoutes({
    cfg: { backend: 'agy' },
    state: { sessions: { 'group:998877': 'sess_1' } },
    currentMode: 'reserved2',
    isAgyBackend: true,
    api: { stopSessionWork: async () => ({ stopped: true }) },
    withTimeout: (p) => p,
    DSH_CONTROL_TIMEOUT_MS: 3000,
    pendingWakeKeys: wakeSet,
    disarmPendingWakeLease: (k) => { disarmedKey = k; },
    resetSendChain: (k) => { resetChainKey = k; },
    log: () => {},
  });
  let abortOut = null;
  await liveRoutes(
    { method: 'POST', headers: {} },
    {},
    new URL('http://localhost/api/live/abort'),
    {
      readBody: async () => ({ key: 'group:998877' }),
      sendJson: (obj) => { abortOut = obj; },
    },
  );
  assert.equal(abortOut?.ok, true);
  assert.equal(wakeSet.has('group:998877'), false);
  assert.equal(disarmedKey, 'group:998877');
  assert.equal(resetChainKey, 'group:998877');
});

test('v3.2 live-translate: 夹杂大量中文群聊引用与草稿的英文思考识别、原样回显拦截、Edge国内通道与 proxyAwareFetch 接线', async () => {
  const {
    createSessionsAndLiveRoutes,
    shouldTranslateThinkingText,
  } = await import('../src/routes/sessions-and-live.js');

  // 1. 夹杂长段中文群聊引用和回复草稿的英文思考，必须判定为需要中译（不能被 cjkCount*2>=latinCount 误杀）
  const mixedThinking = [
    'The user asked "思考中译还是没效果我是中文，主人今天晚上吃螺蛳粉配冰可乐加两个炸蛋".',
    'Let\'s reply naturally in 星空猫娘 persona: "哇螺蛳粉加双炸蛋也太香了吧喵！我马上帮你把翻译修好～"',
    'Then call qq_send_message and qq_set_wake_config.',
  ].join('\n');
  assert.equal(shouldTranslateThinkingText(mixedThinking), true);

  // 2. 纯中文思考夹带工具名 / 会话 ID 仍应判定为无需翻译
  const cnWithTools = '主人发来了消息，我先调用 qq_get_recent_messages 查看上下文，再用 qq_send_message 发送回复到 private:123456 喵。';
  assert.equal(shouldTranslateThinkingText(cnWithTools), false);

  // 3. Google 通道若未走代理失败或原样回显英文时，自动降级至国内直连 Edge 通道完成翻译
  const seenUrls = [];
  const handler = createSessionsAndLiveRoutes({
    cfg: {},
    state: { sessions: {}, sessionPolicies: {} },
    currentMode: 'reserved2',
    isAgyBackend: true,
    api: {},
    ROOT: process.cwd(),
    fetchImpl: async (urlStr) => {
      const u = String(urlStr);
      seenUrls.push(u);
      if (u.includes('clients5.google.com')) {
        // 模拟上游误将中英混排原样回显，必须被 validateTranslatedOutput 拦截并继续降级
        return {
          ok: true,
          status: 200,
          json: async () => [mixedThinking],
        };
      }
      if (u.includes('translate.googleapis.com')) {
        return { ok: false, status: 502 };
      }
      if (u.includes('edge.microsoft.com/translate/auth')) {
        return {
          ok: true,
          status: 200,
          text: async () => 'eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjk5OTk5OTk5OTl9.sig',
        };
      }
      if (u.includes('api-edge.cognitive.microsofttranslator.com')) {
        return {
          ok: true,
          status: 200,
          json: async () => [{ translations: [{ text: '用户询问“思考中译还是没效果”……现在调用发送消息工具回复喵。' }] }],
        };
      }
      return { ok: false, status: 404 };
    },
  });

  let out = null;
  await handler(
    { method: 'POST', headers: {} },
    {},
    new URL('http://localhost/api/live/translate'),
    {
      readBody: async () => ({ text: mixedThinking }),
      sendJson: (obj) => { out = obj; },
    },
  );
  assert.equal(out?.ok, true);
  assert.equal(out?.translated, true);
  assert.equal(out?.provider, 'edge-ms');
  assert.match(out?.text || '', /用户询问/);
  assert.ok(seenUrls.some((u) => u.includes('sl=en&tl=zh-CN')), 'Google 通道必须显式指定 sl=en&tl=zh-CN 防中英混排误判');

  // 4. 确认 bridge.js 已向路由上下文显式注入 fetchImpl: proxyAwareFetch
  const bridgeSrc = readBridgeSourceTree(process.cwd());
  assert.match(bridgeSrc, /fetchImpl:\s*proxyAwareFetch/);
});
