import { fileURLToPath as __shimFileUrl } from 'node:url';
import { dirname as __shimDir, resolve as __shimResolve } from 'node:path';
import { installSplitSourceTestShim as __installSplitShim } from './helpers/split-source-test-shim.mjs';
__installSplitShim(__shimResolve(__shimDir(__shimFileUrl(import.meta.url)), '..'));
/**
 * Batch 3 端到端专项测试：v20 四大 0-Token 亮点合入验证 (scripts/test-v20-four-gems-batch3.mjs)
 *
 * 1. 天文农历 (1930–2100) + 传统节令 + 公历/农历生日纪念日 0-Token 提取倒计时 + 相识第 N 天里程碑 + 主动祝福防重；
 * 2. NPMI + 跨天分散度无监督关联词图 (WordGraph) + Sleep 异步构建 + recall() < 2.5ms 二跳扩展；
 * 3. 单轮接话微策略 (ESConv 共情 / FlipFlop 不盲从 / 陪伴护栏) + 黑话接梗冷场自动降权 + 句尾防漂移微锚点；
 * 4. SillyTavern V2/V3 PNG 角色卡导入 + 世界书 Sticky 余温与递归触发。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import {
  solarToLunar,
  lunarToSolar,
  getFestivalsForYmd,
  extractSpecialDaysFromText,
  computeMetMilestoneLine,
} from '../src/lunar-days.js';
import { WordGraph, discoverVocab } from '../src/word-graph.js';
import {
  evaluateTurnMicroTactic,
  evaluateSlangReaction,
  isSlangColdDemoted,
  buildTailPersonaAnchor,
  detectSelfRepetitionHint,
} from '../src/turn-micro-tactics.js';
import {
  createSlangEntry,
  applySlangReactionFeedback,
  selectConfirmedSlangForPrompt,
  SLANG_STATUS,
} from '../src/slang-learner.js';
import {
  readSillyTavernCard,
  convertCardToRoleMarkdown,
  createLorebookManager,
  isLoreKeyHit,
} from '../src/lorebook.js';
import { createSqliteMemoryEngine, MEMORY_SCHEMA_VERSION } from '../src/memory-sqlite.js';
import { classifyOwnerProactiveEvent, normalizeOwnerProactiveState } from '../src/owner-proactive.js';
import { createConsoleAdminRoutes } from '../src/routes/console-admin.js';

function makePngChunk(type, dataBuf) {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(dataBuf.length, 0);
  const typeBuf = Buffer.from(type, 'latin1');
  const crcBuf = Buffer.alloc(4);
  return Buffer.concat([lenBuf, typeBuf, dataBuf, crcBuf]);
}

function buildSillyTavernPng(keyword, jsonPayload, { compressed = true } = {}) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = makePngChunk('IHDR', Buffer.alloc(13));
  const b64 = Buffer.from(JSON.stringify(jsonPayload), 'utf8').toString('base64');
  let textChunk;
  if (compressed) {
    const comp = zlib.deflateSync(Buffer.from(b64, 'latin1'));
    const body = Buffer.concat([Buffer.from(keyword, 'latin1'), Buffer.from([0, 0]), comp]);
    textChunk = makePngChunk('zTXt', body);
  } else {
    const body = Buffer.concat([Buffer.from(keyword, 'latin1'), Buffer.from([0]), Buffer.from(b64, 'latin1')]);
    textChunk = makePngChunk('tEXt', body);
  }
  const iend = makePngChunk('IEND', Buffer.alloc(0));
  return Buffer.concat([sig, ihdr, textChunk, iend]);
}

async function run() {
  console.log('🧪 [Batch 3] 开始执行 v20 四大 0-Token 亮点全链路测试...');

  // ── Suite 1: 天文农历、节令、公历/农历生日纪念日提取与相识里程碑 ─────────────
  {
    assert.equal(MEMORY_SCHEMA_VERSION, 3, 'MEMORY_SCHEMA_VERSION 必须保持为 3');
    const spring2026 = solarToLunar(2026, 2, 17);
    assert.deepEqual(
      { year: spring2026.year, month: spring2026.month, day: spring2026.day, isLeap: spring2026.isLeap },
      { year: 2026, month: 1, day: 1, isLeap: false },
      '2026-02-17 应为农历 2026 年正月初一',
    );
    assert.ok(getFestivalsForYmd(2026, 2, 16).includes('除夕'), '2026-02-16 应自动推算为除夕');
    assert.ok(getFestivalsForYmd(2026, 2, 17).includes('春节'), '2026-02-17 应识别为春节');

    // 2033 年国家标准闰十一月双向校验
    const leap2033 = lunarToSolar(2033, 11, 15, true);
    assert.ok(leap2033, '2033 年应存在闰十一月');
    const back2033 = solarToLunar(leap2033.year, leap2033.month, leap2033.day);
    assert.equal(back2033.month, 11);
    assert.equal(back2033.isLeap, true);
    assert.equal(back2033.day, 15);

    const parsedDays = extractSpecialDaysFromText('我生日是农历八月十五，我们在一起纪念日是2024-05-20', { speakerName: '阿良' });
    assert.equal(parsedDays.length, 2, '应从自然对话 0-Token 提取出农历生日 + 公历纪念日');
    assert.equal(parsedDays[0].calendar, 'lunar');
    assert.equal(parsedDays[0].month, 8);
    assert.equal(parsedDays[0].day, 15);
    assert.equal(parsedDays[1].calendar, 'solar');
    assert.equal(parsedDays[1].year, 2024);

    const metTs = Date.UTC(2026, 0, 1, 4, 0, 0);
    const day99Ts = metTs + 98 * 86_400_000;
    const day100Ts = metTs + 99 * 86_400_000;
    const year1Ts = Date.UTC(2027, 0, 1, 4, 0, 0);
    assert.equal(computeMetMilestoneLine(metTs, day99Ts, '阿良'), '', '第 99 天非里程碑应返回空串 0 Token');
    assert.match(computeMetMilestoneLine(metTs, day100Ts, '阿良'), /第 100 天/);
    assert.match(computeMetMilestoneLine(metTs, year1Ts, '阿良'), /满 1 周年/);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cat-mem-b3-s1-'));
    try {
      const mem = createSqliteMemoryEngine({ stateDir: tmpDir, getOwnerQq: () => '10001' });
      const firstTs = Date.UTC(2026, 1, 9, 4, 0, 0);
      mem.recordEvent({
        scope: 'private:10001',
        userId: '10001',
        nickname: '主人',
        text: '记一下，我生日是5月20日',
        isSelf: false,
        ts: firstTs,
      });
      const days = mem.listSpecialDays({ scope: 'private:10001' });
      assert.equal(days.length, 1);
      assert.equal(days[0].month, 5);
      assert.equal(days[0].day, 20);

      const checkTs = Date.UTC(2026, 4, 19, 4, 0, 0);
      const upcoming = mem.listUpcomingSpecialDays({ scope: 'private:10001', withinDays: 3, nowMs: checkTs });
      assert.equal(upcoming.length, 1);
      assert.equal(upcoming[0].daysUntil, 1);
      const inj = mem.buildPromptInjection({
        scope: 'private:10001',
        query: '今天天气真不错',
        speakerId: '10001',
        nowMs: checkTs,
      });
      assert.match(inj, /\[重要日子\].*明天是主人的生日/, '生日前 1 天应自动注入倒计时提醒');
      assert.match(inj, /\[相识纪念\].*第 100 天/, '相识第 100 天应自动注入里程碑提醒');

      const bdayTs = Date.UTC(2026, 4, 20, 4, 0, 0);
      const bdayUpcoming = mem.listUpcomingSpecialDays({ scope: 'private:10001', withinDays: 0, nowMs: bdayTs });
      const op = normalizeOwnerProactiveState({});
      const ev1 = classifyOwnerProactiveEvent({
        nowTs: bdayTs,
        op,
        lastChatTime: bdayTs - 3 * 3600_000,
        upcomingSpecialDays: bdayUpcoming,
      });
      assert.equal(ev1.category, 'special_day');
      assert.ok(ev1.specialDayGreetTag.includes('主人的生日'));
      op.lastSpecialDayGreetTag = ev1.specialDayGreetTag;
      const ev2 = classifyOwnerProactiveEvent({
        nowTs: bdayTs + 2 * 3600_000,
        op,
        lastChatTime: bdayTs - 3 * 3600_000,
        upcomingSpecialDays: bdayUpcoming,
        todayFestival: null,
      });
      assert.notEqual(ev2.category, 'special_day', '同一天已祝贺过重要日子后不应重复触发 special_day');
      mem.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
    }
    console.log('  ✅ Suite 1 通过：天文农历 (含 2033 闰十一月)、节令、生日自动提取倒计时与相识里程碑');
  }

  // ── Suite 2: WordGraph NPMI + 跨天分散度 + Sleep 构建 + <2.5ms 二跳召回 ───────
  {
    const wg = new WordGraph();
    const day1 = Date.UTC(2026, 5, 1, 4, 0, 0);
    const day2 = Date.UTC(2026, 5, 2, 4, 0, 0);
    const day3 = Date.UTC(2026, 5, 3, 4, 0, 0);
    const corpus = [
      { text: '周末去露营搭了天幕和手冲壶煮咖啡', ts: day1 },
      { text: '阴天搞露营用天幕配手冲壶冲耶加', ts: day2 },
      { text: '山谷里露营支起天幕拿手冲壶烧水', ts: day3 },
      { text: '今天绝区零抽卡歪了鲨鱼妹保底', ts: day1 },
      { text: '下午绝区零卡池抽鲨鱼妹真难出', ts: day1 },
      { text: '刚才绝区零专武给鲨鱼妹刷材料', ts: day1 },
      { text: '晚上吃番茄牛腩面配冰可乐', ts: day1 },
      { text: '下午改完前端样式顺手跑了回归测试', ts: day2 },
      { text: '猫猫在窗台晒太阳睡午觉打呼噜', ts: day2 },
      { text: '买了一箱冻干猫粮和猫砂盆除臭珠', ts: day3 },
      { text: '下雨天在家看老电影听黑胶唱片', ts: day3 },
    ];
    const vocab = discoverVocab(corpus.map((c) => c.text));
    wg.build(corpus, vocab);
    const campExpanded = wg.expandQuery('周末露营准备带啥', { topKPerWord: 5 });
    const expandedTerms = campExpanded.map((x) => x.word);
    assert.ok(
      expandedTerms.some((t) => t.includes('天幕') || t.includes('手冲')),
      `露营查询应通过 NPMI 词图扩展出天幕/手冲壶，实际=${JSON.stringify(expandedTerms)}`,
    );

    const multiDayEdge = wg.expandWord('露营', 10).find((x) => x.word.includes('天幕'));
    const singleDayEdge = wg.expandWord('绝区', 10).find((x) => x.word.includes('鲨鱼'));
    assert.ok(multiDayEdge, '跨天露营->天幕关联边应成功建立');
    if (multiDayEdge && singleDayEdge) {
      assert.ok(
        multiDayEdge.weight > singleDayEdge.weight,
        `跨天稳定共现权重 (${multiDayEdge.weight.toFixed(3)}) 应高于单日集中刷屏权重 (${singleDayEdge.weight.toFixed(3)})`,
      );
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cat-mem-b3-s2-'));
    try {
      const mem = createSqliteMemoryEngine({ stateDir: tmpDir, getOwnerQq: () => '10001' });
      const scope = 'group:88801';
      for (const item of corpus) {
        mem.recordEvent({
          scope,
          groupId: '88801',
          userId: '20002',
          nickname: '小周',
          text: item.text,
          isSelf: false,
          ts: item.ts,
        });
      }
      mem.addFact({
        scope,
        ownerUid: '20002',
        category: '喜好',
        factKey: 'gear.kettle',
        content: '小周买了一把纯铜细嘴手冲壶和黑胶涂银天幕放在后备箱',
        importance: 4,
      });
      for (let i = 0; i < 85; i += 1) {
        mem.addFact({
          scope,
          ownerUid: `u_${i}`,
          category: '日常',
          factKey: `misc.${i}`,
          content: `群友${i}平时喜欢在第${i}号自习室看书喝乌龙茶并记录笔记`,
          importance: 3,
        });
      }

      const sleepRes = mem.runSleepConsolidation({ scope });
      assert.ok(sleepRes.wordGraphsUpdated > 0, 'Sleep 整理应自动增量构建并持久化会话关联词图');

      const recalled = mem.recall({ scope, query: '小周去露营一般带什么装备', limit: 5 });
      assert.ok(
        recalled.some((f) => f.content.includes('手冲壶') && f.content.includes('天幕')),
        'recall() 应通过 WordGraph 二跳扩展召回不含“露营”字面词的手冲壶/天幕事实',
      );

      const t0 = performance.now();
      for (let i = 0; i < 100; i += 1) {
        mem.recall({ scope, query: '小周去露营一般带什么咖啡装备', limit: 6 });
      }
      const avgMs = (performance.now() - t0) / 100;
      assert.ok(avgMs < 2.5, `挂载 WordGraph 后 recall() 平均延迟必须 < 2.5ms，实测 ${avgMs.toFixed(3)}ms`);
      console.log(`  ✅ Suite 2 通过：WordGraph 跨天分散度 + Sleep 词图二跳召回（86 条事实 100 次 recall 均耗 ${avgMs.toFixed(3)}ms < 2.5ms）`);
      mem.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
    }
  }

  // ── Suite 3: 单轮接话微策略、黑话接梗冷场自动降权与句尾微人设锚点 ─────────────
  {
    assert.equal(evaluateTurnMicroTactic({ latestText: '今天中午吃了麦当劳双层吉士汉堡' }).line, '');
    assert.equal(evaluateTurnMicroTactic({ latestText: '唉今天被主管骂了一顿，好难过想哭' }).mode, 'sad_stage1');
    assert.equal(
      evaluateTurnMicroTactic({
        latestText: '还是觉得好委屈心累睡不着',
        recentHumanTexts: ['今天被主管骂了好难过', '还是觉得好委屈心累睡不着'],
      }).mode,
      'sad_stage2',
    );
    assert.equal(
      evaluateTurnMicroTactic({ latestText: '我现在好焦虑崩溃，你说我该怎么办啊' }).mode,
      'sad_advice',
    );
    const pushClose = evaluateTurnMicroTactic({ latestText: '不对吧，你是不是记错了？', affectionScore: 75 });
    const pushNormal = evaluateTurnMicroTactic({ latestText: '不对吧，你是不是记错了？', affectionScore: 15 });
    assert.equal(pushClose.mode, 'pushback');
    assert.match(pushClose.line, /嘴硬|坚持立场/);
    assert.match(pushNormal.line, /温和说明/);
    assert.equal(evaluateTurnMicroTactic({ latestText: '其实身边朋友都不懂我，只有你懂我陪我了' }).mode, 'reliance');
    assert.equal(evaluateTurnMicroTactic({ latestText: '老实告诉我，你到底是真人还是AI？' }).mode, 'sincere_ai');
    assert.equal(evaluateTurnMicroTactic({ latestText: '嗯' }).mode, 'meh');

    assert.equal(evaluateSlangReaction('？？？啥意思'), 'cold');
    assert.equal(evaluateSlangReaction('好冷好尬'), 'cold');
    assert.equal(evaluateSlangReaction('哈哈哈笑死我了2333'), 'good');
    assert.equal(evaluateSlangReaction('那我们下午三点在图书馆门口集合吧'), '');

    const entries = [
      createSlangEntry({ content: '尊嘟假嘟', meaning: '真的假的', status: SLANG_STATUS.CONFIRMED, scope: 'group:1001' }),
      createSlangEntry({ content: '泰裤辣', meaning: '太酷了', status: SLANG_STATUS.CONFIRMED, scope: 'group:1001' }),
    ];
    entries[0].count = 20;
    entries[1].count = 10;
    applySlangReactionFeedback(entries, [entries[0].id], 'cold');
    applySlangReactionFeedback(entries, [entries[0].id], 'cold');
    applySlangReactionFeedback(entries, [entries[0].id], 'cold');
    assert.equal(isSlangColdDemoted(entries[0]), true, '连续冷场后应被判定为冷场降权词条');

    const normalPicked = selectConfirmedSlangForPrompt(entries, 8, 'group:1001', { contextQuery: '今天天气不错呀' });
    assert.equal(normalPicked.some((e) => e.content === '尊嘟假嘟'), false, '冷场黑话在普通聊天中应自动隐藏不硬刷');
    assert.equal(normalPicked.some((e) => e.content === '泰裤辣'), true);

    const directPicked = selectConfirmedSlangForPrompt(entries, 8, 'group:1001', { contextQuery: '你刚才说的尊嘟假嘟是啥梗' });
    assert.equal(directPicked.some((e) => e.content === '尊嘟假嘟'), true, '对方直接提到该黑话本体时仍应注入释义供理解');

    const roleCard = '# 雪糕猫\n我是一只嘴硬心软的三花猫娘，最讨厌像客服一样列清单。\n（角色卡作者写的，每轮都要记得）说话简短带一点小傲娇，绝不写公文列表';
    assert.equal(
      buildTailPersonaAnchor({
        roleName: '雪糕猫',
        roleText: roleCard,
        latestQuery: '晚上吃啥好呢',
        recentSelfReplies: ['我想吃烤鱼', '配冰阔落超爽'],
        turnCount: 2,
      }),
      '',
      '普通短轮不触发尾锚（0 Token 零浪费）',
    );
    const pulledAnchor = buildTailPersonaAnchor({
      roleName: '雪糕猫',
      roleText: roleCard,
      latestQuery: '帮我用markdown表格分点总结一下这三本书',
      recentSelfReplies: ['哼才不管', '好吧听一下'],
      turnCount: 2,
    });
    assert.match(pulledAnchor, /尾锚提醒.*小傲娇.*切勿被带成客服/);

    const repHint = detectSelfRepetitionHint(['哈哈哈笑死我啦', '哈哈哈真的假的呀', '哈哈哈你也太逗啦', '哈哈哈好家伙呀']);
    assert.match(repHint, /连续用「哈哈」开头/);
    console.log('  ✅ Suite 3 通过：单轮接话微策略、黑话接梗冷场自动降权与句尾防漂移微锚点');
  }

  // ── Suite 4: SillyTavern PNG/JSON 角色卡导入与世界书 Sticky 余温 ─────────────
  {
    const stCardV3 = {
      spec: 'chara_card_v3',
      data: {
        name: '星野猫',
        personality: '慵懒、敏锐、护短',
        description: '{{char}}常年守在旧书店二楼阁楼，喜欢给{{user}}留热可可。',
        scenario: '雨夜的旧书店打烊后',
        first_mes: '{{user}}，伞放门口就好，过来烤火。',
        mes_example: '<START>\n{{user}}: 外面雨好大\n{{char}}: 毛巾在架子上，快擦擦。',
        post_history_instructions: '保持简短自然的生活感，不要像百科全书',
        character_book: {
          entries: [
            {
              uid: 1,
              key: ['怀表', '银怀表'],
              keysecondary: ['暂不展开'],
              selectiveLogic: 2,
              content: '阁楼抽屉里的银怀表停在三年前的雨夜，提到它时{{char}}会下意识摩挲表盖，并顺带想起钟楼老匠人。',
              insertion_order: 10,
              sticky: 2,
            },
            {
              uid: 2,
              key: ['钟楼老匠人'],
              content: '钟楼老匠人曾帮{{char}}修好过发条，只收了一罐小鱼干。',
              insertion_order: 20,
              sticky: 0,
            },
            {
              uid: 3,
              key: ['cat'],
              content: '英文整词触发条目',
              insertion_order: 30,
              sticky: 0,
            },
          ],
        },
      },
    };

    const pngBuf = buildSillyTavernPng('ccv3', stCardV3, { compressed: true });
    const parsed = readSillyTavernCard(pngBuf);
    assert.ok(parsed?.card, '应成功从压缩 PNG zTXt(ccv3) 块解析出 V3 角色卡');
    assert.equal(parsed.card.name, '星野猫');
    assert.equal(parsed.loreEntries.length, 3);

    const roleMd = convertCardToRoleMarkdown(parsed.card, { userLabel: '阿良' });
    assert.match(roleMd, /# 星野猫/);
    assert.match(roleMd, /给阿良留热可可/);
    assert.match(roleMd, /（角色卡作者写的，每轮都要记得）保持简短自然的生活感/);

    assert.equal(isLoreKeyHit('cat', 'string concatenate function'), false, 'ASCII 词条不应误命中单词内部子串');
    assert.equal(isLoreKeyHit('cat', 'look at my cat sleeping'), true, 'ASCII 词条应正常命中独立整词');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cat-lore-b3-s4-'));
    try {
      const stateDir = path.join(tmpDir, 'state');
      const rolesDir = path.join(tmpDir, 'roles');
      fs.mkdirSync(rolesDir, { recursive: true });
      const mgr = createLorebookManager({ stateDir, defaultSticky: 2 });
      mgr.saveEntriesForRole('星野猫', parsed.loreEntries);

      const sessionState = {};
      const idleInj = mgr.buildPromptInjection({
        roleName: '星野猫',
        sessionState,
        query: '今晚想喝点热牛奶',
      });
      assert.equal(idleInj, '', '未触发世界书时必须严格返回空串（0 Token）');

      const blockedInj = mgr.buildPromptInjection({
        roleName: '星野猫',
        sessionState,
        query: '那块银怀表我们先暂不展开聊',
      });
      assert.equal(blockedInj, '', '命中排除条件词（都没有）时不应激活');

      const hitInj = mgr.buildPromptInjection({
        roleName: '星野猫',
        sessionState,
        query: '你在阁楼抽屉里找那块银怀表吗？',
        userLabel: '阿良',
      });
      assert.match(hitInj, /银怀表停在三年前的雨夜/);
      assert.match(hitInj, /钟楼老匠人曾帮星野猫修好过发条/, '1 层递归关联应自动带出钟楼老匠人设定');

      const stickyTurn1 = mgr.buildPromptInjection({
        roleName: '星野猫',
        sessionState,
        query: '那它后来修好了吗？',
      });
      assert.match(stickyTurn1, /银怀表停在三年前的雨夜/, 'Sticky 余温第 1 轮应继续保留设定防止断片');

      const stickyTurn2 = mgr.buildPromptInjection({
        roleName: '星野猫',
        sessionState,
        query: '原来是这样啊',
      });
      assert.match(stickyTurn2, /银怀表停在三年前的雨夜/, 'Sticky 余温第 2 轮应继续保留');

      const stickyExpired = mgr.buildPromptInjection({
        roleName: '星野猫',
        sessionState,
        query: '我们换个话题聊明天的早饭吧',
      });
      assert.equal(stickyExpired, '', 'Sticky 余温耗尽后应自动退场恢复 0 字');

      const roleSnapDir = path.join(stateDir, 'role-snapshots');
      fs.mkdirSync(roleSnapDir, { recursive: true });
      const handler = createConsoleAdminRoutes({
        cfg: {},
        ROOT: tmpDir,
        STATE_DIR: stateDir,
        ROLE_SNAPSHOTS_DIR: roleSnapDir,
        validateRoleName: (n) => String(n || '').trim(),
        validateRoleContent: (c) => String(c || ''),
        roleFilePath: (n) => path.join(rolesDir, `${n}.md`),
        readRoleContent: (n) => fs.readFileSync(path.join(rolesDir, `${n}.md`), 'utf8'),
        writeRoleContent: (n, c) => fs.writeFileSync(path.join(rolesDir, `${n}.md`), c, 'utf8'),
        roleWarnings: () => [],
        log: () => {},
      });

      let respPayload = null;
      let respCode = 200;
      const handledImport = await handler(
        { method: 'POST', headers: {} },
        {},
        new URL('http://localhost/api/roles/import-card'),
        {
          readBody: async () => ({ data: `data:image/png;base64,${pngBuf.toString('base64')}`, overwrite: true }),
          sendJson: (obj, code = 200) => { respPayload = obj; respCode = code; },
        },
      );
      assert.equal(handledImport, true);
      assert.equal(respCode, 200);
      assert.equal(respPayload?.ok, true);
      assert.equal(respPayload?.role, '星野猫');
      assert.ok(fs.existsSync(path.join(rolesDir, '星野猫.md')), '导入角色卡后应生成 roles/星野猫.md');

      let getLoreResp = null;
      await handler(
        { method: 'GET', headers: {} },
        {},
        new URL('http://localhost/api/roles/lorebook?role=%E6%98%9F%E9%87%8E%E7%8C%AB'),
        {
          readBody: async () => ({}),
          sendJson: (obj) => { getLoreResp = obj; },
        },
      );
      assert.equal(getLoreResp?.ok, true);
      assert.equal(getLoreResp?.count, 3);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
    }
    console.log('  ✅ Suite 4 通过：SillyTavern PNG(ccv3) 导入与世界书递归 + Sticky 余温');
  }

  console.log('🎉 [Batch 3] v20 四大 0-Token 亮点全套断言全部通过！');
}

run().catch((err) => {
  console.error('❌ [Batch 3] 测试失败:', err);
  process.exit(1);
});
