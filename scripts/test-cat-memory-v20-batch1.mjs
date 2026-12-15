/**
 * 猫的记忆 · v20 六大零热路径升级机制专项测试 (scripts/test-cat-memory-v20-batch1.mjs)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createSqliteMemoryEngine, MEMORY_SCHEMA_VERSION } from '../src/memory-sqlite.js';
import {
  matchCompletedPromises,
  buildFactHooks,
  computeMoodCongruentBoost,
  extractPromisesFromText,
  extractSelfFactsFromReply,
  groundSleepFact,
  parseRelativeDueAt,
} from '../src/cat-memory-v20.js';

function makeTempDir(prefix = 'hakimi-cat-v20-b1-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('1. SelfFacts 猫猫自述一致性记忆：0-Token 自动捕获、排除疑问/假设/角色卡重复、自动识别改口并按需注入', () => {
  const tmpDir = makeTempDir();
  const mem = createSqliteMemoryEngine({
    stateDir: tmpDir,
    getRoleText: () => '双子星猫喜欢喝冰牛奶，住在星空猫窝。',
  });
  try {
    assert.equal(mem.getSchemaVersion(), MEMORY_SCHEMA_VERSION);

    // 疑问句、假设句、瞬时句、角色卡已包含的「冰牛奶」均不应占槽位
    const ignored = extractSelfFactsFromReply(
      '你喜欢吃榴莲吗？如果我喜欢吃苦瓜就好了。我现在正在睡觉。我超爱喝冰牛奶！',
      { roleText: '双子星猫喜欢喝冰牛奶' },
    );
    assert.equal(ignored.length, 0);

    // 通过 recordEvent(isSelf=true) 自动捕获长期偏好、害怕与身世
    mem.recordEvent({
      scope: 'private:10001',
      userId: '10001',
      text: '哼，我平时最爱吃三文鱼刺身啦！不过我从小超级怕打雷。我老家在喵星北极哦。',
      isSelf: true,
    });
    // 初期曾说喜欢香菜，随后改口讨厌香菜
    mem.recordEvent({
      scope: 'private:10001',
      userId: '10001',
      text: '我其实挺喜欢香菜的。',
      isSelf: true,
    });
    mem.recordEvent({
      scope: 'group:20001',
      groupId: '20001',
      text: '呕，我最讨厌吃香菜了！另外我老家在赛博星环。',
      isSelf: true,
    });

    const allSelf = mem.listSelfFacts({ scope: 'global' });
    const cilantro = allSelf.find((r) => r.subject_key === '香菜');
    assert.ok(cilantro, '应捕获香菜自述');
    assert.equal(cilantro.category, 'dislike', '相反改口后应翻转为 dislike');
    assert.match(cilantro.was_value, /喜欢香菜/, '应保留改口前记录供自圆其说');

    const origin = allSelf.find((r) => r.category === 'origin');
    assert.equal(origin?.value, '赛博星环');
    assert.match(origin?.was_value || '', /喵星北极/);

    // 1) 无关话题绝不注入猫猫自述
    const unrelatedInj = mem.buildPromptInjection({
      scope: 'group:20001',
      speakerId: '3001',
      query: '今天部署 Docker 容器遇到端口冲突怎么办',
    });
    assert.doesNotMatch(unrelatedInj, /我自己说过的/);

    // 2) 对方主动问猫猫喜好时自动带出
    const askSelfInj = mem.buildPromptInjection({
      scope: 'group:20001',
      speakerId: '3001',
      query: '猫猫你平时喜欢吃什么呀？',
    });
    assert.match(askSelfInj, /\[我自己说过的·喜欢\].*三文鱼刺身/);
    assert.match(askSelfInj, /\[我自己说过的·讨厌\/不吃\].*香菜.*之前曾说过.*后来改口/);

    // 3) 聊天提及猫猫曾立过 flag 的具体事物（如「打雷」）时精准唤起防吃书
    const thunderInj = mem.buildPromptInjection({
      scope: 'private:10001',
      speakerId: '10001',
      query: '外面突然下暴雨一直在打雷诶',
    });
    assert.match(thunderInj, /\[我自己说过的·害怕\].*打雷/);
  } finally {
    mem.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
  }
});

test('2. Promises 未了约定账本：中文口语相对时间解析、到期检索与对话完成信号自动核销', () => {
  const tmpDir = makeTempDir();
  const mem = createSqliteMemoryEngine({ stateDir: tmpDir });
  try {
    // 固定基准时间：北京时间 2026-12-14 14:00:00 (UTC 06:00:00)
    const baseNow = Date.UTC(2026, 11, 14, 6, 0, 0);
    const in30m = parseRelativeDueAt('提醒我半小时后关火盛汤', baseNow);
    assert.equal(in30m, baseNow + 30 * 60_000);

    const tomorrowNight = parseRelativeDueAt('明天晚上8点半跟你说面试结果', baseNow);
    assert.equal(tomorrowNight, Date.UTC(2026, 11, 15, 20 - 8, 30, 0));

    // 主人立下两个约定 + 猫猫答应一个约定
    mem.recordEvent({
      scope: 'qq:private:10001',
      userId: '10001',
      nickname: '主人',
      text: '记得提醒我两小时后把周报发给导师。另外我打算明天晚上八点半考完六级跟你说结果！',
      isSelf: false,
      ts: baseNow,
    });
    mem.recordEvent({
      scope: 'qq:private:10001',
      userId: '10001',
      text: '好嘞，我答应你明早7点准时叫你起床背单词！',
      isSelf: true,
      ts: baseNow + 1000,
    });

    const openList = mem.listPromises({ scope: 'private:10001', status: 'open' });
    assert.equal(openList.length, 3, '跨 qq:private / private 前缀应能读出 3 条开放约定');

    // 1 小时后：尚未到期，但周报约定距到期 <12h，应在私聊提示词中呈现「即将到期」
    const inj1h = mem.buildPromptInjection({
      scope: 'qq:private:10001',
      speakerId: '10001',
      query: '下午好困呀想喝杯茶',
      nowMs: baseNow + 3600_000,
    });
    assert.match(inj1h, /\[未了约定·即将到期\].*周报/);

    // 2.5 小时后：周报约定已到期！listDuePromises 精准命中
    const due2h = mem.listDuePromises({ scope: 'private:10001', nowMs: baseNow + 2.5 * 3600_000 });
    assert.equal(due2h.length, 1);
    assert.match(due2h[0].content, /周报/);

    // 主人随口说「周报我已经发了，搞定了！」 -> 自动核销该约定为 done
    mem.recordEvent({
      scope: 'qq:private:10001',
      userId: '10001',
      nickname: '主人',
      text: '跟你说一声，周报我已经发了，终于搞定了！',
      isSelf: false,
      ts: baseNow + 2.6 * 3600_000,
    });

    const dueAfterDone = mem.listDuePromises({ scope: 'private:10001', nowMs: baseNow + 3 * 3600_000 });
    assert.equal(dueAfterDone.length, 0, '主人表达完成后应自动核销到期约定');
    const doneList = mem.listPromises({ scope: 'private:10001', status: 'done' });
    assert.equal(doneList.length, 1);
    assert.match(doneList[0].content, /周报/);
  } finally {
    mem.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
  }
});

test('3. 前瞻检索钩子 Hooks + 6 跳循环安全 superseded_by 追新 + 短句指代上下文补全 + 20m 防重复注入', () => {
  const tmpDir = makeTempDir();
  const mem = createSqliteMemoryEngine({ stateDir: tmpDir });
  const now = Date.now();
  try {
    // (A) 前瞻钩子：正文只写「严格减脂控糖」，不出现「体重/瘦了」，问「体重轻了没」依然精准召回
    const dietFact = mem.addFact({
      scope: 'group:30001',
      category: '生活',
      ownerUid: '5001',
      content: '阿杰最近两个月在严格减脂控糖',
      importance: 4,
      nowMs: now - 10_000,
    });
    assert.match(dietFact.hooks, /体重/);
    const hookRecalled = mem.recall({
      scope: 'group:30001',
      query: '阿杰最近体重轻了没',
      limit: 4,
      nowMs: now,
    });
    assert.equal(hookRecalled[0]?.id, dietFact.id, '前瞻钩子应命中正文未直接出现的关联问法');

    // (B) 4 跳 superseded_by 旧说法链式追新 + 环路安全防护
    const c1 = mem.addFact({ scope: 'group:30001', factKey: '居住.城市', ownerUid: '5002', content: '小周目前在杭州滨江租房住', importance: 4, source: 'agent', nowMs: now - 40_000 });
    const c2 = mem.addFact({ scope: 'group:30001', factKey: '居住.城市', ownerUid: '5002', content: '小周搬去了上海徐汇工作', importance: 4, source: 'agent', nowMs: now - 30_000 });
    const c3 = mem.addFact({ scope: 'group:30001', factKey: '居住.城市', ownerUid: '5002', content: '小周调岗到了广州天河分部', importance: 4, source: 'agent', nowMs: now - 20_000 });
    const c4 = mem.addFact({ scope: 'group:30001', factKey: '居住.城市', ownerUid: '5002', content: '小周最终定居在深圳南山粤海街道', importance: 4, source: 'agent', nowMs: now - 5_000 });
    assert.deepEqual(c2.supersededIds, [c1.id]);
    assert.deepEqual(c3.supersededIds, [c2.id]);
    assert.deepEqual(c4.supersededIds, [c3.id]);

    // 按最早已被归档的「杭州滨江」提问，必须顺着 c1->c2->c3->c4 追出「深圳南山」！
    const chased = mem.recall({
      scope: 'group:30001',
      query: '小周不是住在杭州滨江吗',
      limit: 4,
      nowMs: now,
    });
    assert.ok(chased.some((f) => f.id === c4.id), '按旧记忆关键词提问时应沿 superseded_by 链式追出最新事实');
    assert.equal(chased.some((f) => f.id === c1.id), false, '已归档旧记忆本身绝不应复活混入召回');

    // 构造极端人工脏环路 (archived A <-> archived B) 验证绝不死循环
    const cycA = mem.addFact({ scope: 'group:30001', content: '环路测试旧节点紫晶矿脉坐标', nowMs: now - 9000 });
    const cycB = mem.addFact({ scope: 'group:30001', content: '环路测试次节点黑曜石矿脉坐标', nowMs: now - 8000 });
    const rawDb = new DatabaseSync(mem.dbPath);
    rawDb.prepare('UPDATE memory_facts SET archived = 1, superseded_by = ? WHERE id = ?').run(cycB.id, cycA.id);
    rawDb.prepare('UPDATE memory_facts SET archived = 1, superseded_by = ? WHERE id = ?').run(cycA.id, cycB.id);
    rawDb.close();
    const cycOut = mem.recall({ scope: 'group:30001', query: '紫晶矿脉坐标在哪', nowMs: now });
    assert.equal(cycOut.some((f) => f.id === cycA.id || f.id === cycB.id), false, '环路归档节点应安全终止不死循环');

    // (C) 短句代词指代扩展：上一句聊到「布偶猫发烧」，下一句只问「它现在好点没？」
    const catFact = mem.addFact({
      scope: 'private:6001',
      ownerUid: '6001',
      visibility: 'dm',
      content: '小夏养了一只名叫雪球的长毛布偶猫，上周肠胃炎生病去看兽医',
      importance: 4,
      nowMs: now - 3600_000,
    });
    mem.recordEvent({
      scope: 'private:6001',
      userId: '6001',
      nickname: '小夏',
      text: '昨天带我家布偶猫去复查了',
      isSelf: false,
      ts: now - 60_000,
    });
    const corefInj = mem.buildPromptInjection({
      scope: 'private:6001',
      speakerId: '6001',
      query: '它现在好点没？',
      nowMs: now,
    });
    assert.match(corefInj, /雪球.*布偶猫/, '短句代词提问应自动结合最近 L0 上下文召回对应实体记忆');

    // (D) 20 分钟同会话重复注入抑制（★5 永不抑制；touchRecalledFacts 升温立即解除抑制；>20m 自动恢复）
    const pin5 = mem.addFact({
      scope: 'group:30002',
      content: '置顶群规：每周日晚上八点复盘周赛录像',
      importance: 5,
      nowMs: now - 10_000,
    });
    const normal4 = mem.addFact({
      scope: 'group:30002',
      ownerUid: '7001',
      content: '老白组装了一台分体水冷 ITX 主机跑本地大模型',
      importance: 4,
      nowMs: now - 9_000,
    });
    assert.ok(pin5.id && normal4.id);

    const turn1 = mem.buildPromptInjection({
      scope: 'group:30002',
      speakerId: '7001',
      query: '分体水冷 ITX 主机跑本地大模型散热怎么样',
      suppressRecentRepeats: true,
      nowMs: now,
    });
    assert.match(turn1, /分体水冷 ITX 主机/);
    assert.match(turn1, /每周日晚上八点/);

    const turn2 = mem.buildPromptInjection({
      scope: 'group:30002',
      speakerId: '7001',
      query: '分体水冷 ITX 主机需要换风扇吗',
      suppressRecentRepeats: true,
      nowMs: now + 5 * 60_000,
    });
    assert.doesNotMatch(turn2, /分体水冷 ITX 主机/, '20 分钟窗口内同一非置顶事实不应重复塞入续聊提示词');
    assert.match(turn2, /每周日晚上八点/, '★5 置顶核心记忆不受 20m 抑制');

    // 主动 <lookup/> 回想升温后 updated_at 刷新，立即解除抑制
    mem.touchRecalledFacts([normal4.id], { nowMs: now + 6 * 60_000 });
    const turnAfterLookup = mem.buildPromptInjection({
      scope: 'group:30002',
      speakerId: '7001',
      query: '分体水冷 ITX 主机冷排多厚',
      suppressRecentRepeats: true,
      nowMs: now + 7 * 60_000,
    });
    assert.match(turnAfterLookup, /分体水冷 ITX 主机/, '被主动回想升温后的记忆应立即解除重复注入抑制');

    // 再次过去 21 分钟自然过期后正常注入
    const turnAfter21m = mem.buildPromptInjection({
      scope: 'group:30002',
      speakerId: '7001',
      query: '分体水冷 ITX 主机机箱型号',
      suppressRecentRepeats: true,
      nowMs: now + 29 * 60_000,
    });
    assert.match(turnAfter21m, /分体水冷 ITX 主机/);
  } finally {
    mem.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
  }
});

test('4. groundSleepFact 后台提炼确定性防幻觉核验：拦截编造数字、放行中文数字与真实日期、自动挂载原话 quote', async () => {
  const baseTs = Date.UTC(2026, 11, 14, 4, 0, 0); // 北京时间 2026-12-14 12:00
  const sampleEvents = [
    { userId: '8001', nickname: '阿凛', text: '我家养了两只银渐层小猫，平时超爱吃冻干鹌鹑', isSelf: false, createdAt: baseTs },
    { userId: '8001', nickname: '阿凛', text: '准备周末带它们去打疫苗', isSelf: false, createdAt: baseTs + 2000 },
  ];

  // 中文「两」等价于「2」应通过，且自动提取原话 quote
  const validCheck = groundSleepFact('阿凛家里养了2只银渐层小猫，爱吃冻干鹌鹑', sampleEvents);
  assert.equal(validCheck.ok, true);
  assert.match(validCheck.quote, /养了两只银渐层小猫/);

  // 编造原文未出现的年龄「26岁」或金额「3500元」必须当场拦截！
  const botOnly = groundSleepFact('阿凛花了138元买猫粮', [
    {text:'今天买了猫粮', isSelf:false}, {text:'你买猫粮花了138元', isSelf:true},
  ]);
  assert.equal(botOnly.ok, false);
  const fakeAge = groundSleepFact('阿凛今年26岁，家里养了银渐层小猫', sampleEvents);
  assert.equal(fakeAge.ok, false);
  assert.equal(fakeAge.reason, 'ungrounded_number:26');

  // 集成到 runSleepConsolidationAsync 验证拦截计数与入库 quote
  const tmpDir = makeTempDir();
  const mem = createSqliteMemoryEngine({ stateDir: tmpDir });
  try {
    for (let i = 0; i < 5; i += 1) {
      mem.recordEvent({
        scope: 'group:40088',
        groupId: '40088',
        userId: '8001',
        nickname: '阿凛',
        text: i === 0
          ? '我家养了两只银渐层小猫，超爱吃冻干鹌鹑'
          : `日常讨论猫咪喂养心得第 ${i} 句`,
        isSelf: false,
        ts: baseTs + i * 1000,
      });
    }

    const sleepRes = await mem.runSleepConsolidationAsync({
      nowMs: baseTs + 10_000,
      llmConsolidate: async () => ({
        summary: '阿凛分享了家里两只银渐层的喂养日常',
        facts: [
          { category: '生活', ownerUid: '8001', content: '阿凛家里养了2只银渐层小猫，爱吃冻干鹌鹑', importance: 4, hooks: ['主子', '猫粮'] },
          { category: '身份', ownerUid: '8001', content: '阿凛今年29岁住在18楼月薪35000', importance: 4 },
        ],
      }),
    });

    assert.equal(sleepRes.groundingDropped, 1, '编造年龄/楼层/月薪的幻觉事实必须被确定性拦截');
    assert.equal(sleepRes.llmFactsAdded, 1, '真实有依据的事实正常入库');

    const saved = mem.recall({ scope: 'group:40088', query: '主子吃什么猫粮', nowMs: baseTs + 20_000 });
    assert.equal(saved.length, 1);
    assert.match(saved[0].content, /2只银渐层/);
    assert.match(saved[0].quote, /养了两只银渐层小猫/);
  } finally {
    mem.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
  }
});

test('5. 双权重解耦 (intrinsic_weight) + FSRS <lookup/> 解冻回弹 + episodic -> habit 自动归纳', () => {
  const tmpDir = makeTempDir();
  const mem = createSqliteMemoryEngine({ stateDir: tmpDir });
  const DAY = 86_400_000;
  const t0 = 1_750_000_000_000;
  try {
    // 1) 一条 ★4 重要记忆经历两次 21d 衰减 (4 -> 3 -> 2)，再过 35d 也不被当成 ★2 垃圾误删；一旦 touchRecalledFacts 立即回弹至 ★4！
    const gem = mem.addFact({
      scope: 'group:50001',
      category: '纪念',
      ownerUid: '9001',
      content: '阿杰在黑客松决赛通宵三天拿下了全场最佳架构奖',
      importance: 4,
      nowMs: t0,
    });
    // 同时放三条 >7d 的同主题零散 episodic 近期动态（都聊到「夜跑」）
    const ep1 = mem.addFact({ scope: 'group:50001', kind: 'episodic', ownerUid: '9001', content: '周一晚上十点去江边夜跑打卡了五公里', importance: 3, nowMs: t0 + 1 * DAY });
    const ep2 = mem.addFact({ scope: 'group:50001', kind: 'episodic', ownerUid: '9001', content: '周三晚饭后又去江边夜跑吹风很舒服', importance: 3, nowMs: t0 + 3 * DAY });
    const ep3 = mem.addFact({ scope: 'group:50001', kind: 'episodic', ownerUid: '9001', content: '周五换了新跑鞋继续坚持江边夜跑锻炼', importance: 3, nowMs: t0 + 5 * DAY });

    // 第 25 天第 1 次 Sleep：★4 -> ★3，3 条夜跑 episodic 自动归纳为 1 条 habit！
    const s1 = mem.runSleepConsolidation({ nowMs: t0 + 25 * DAY });
    assert.equal(s1.habitsRolledUp, 1, '3 条同主题陈旧 episodic 应自动归纳为 1 条长期 habit');
    assert.ok(s1.decayedFacts >= 1);

    const habitHits = mem.recall({ scope: 'group:50001', query: '阿杰平时有什么夜跑习惯', nowMs: t0 + 25 * DAY });
    const habitRow = habitHits.find((f) => f.kind === 'habit');
    assert.ok(habitRow, '应召回新归纳出的长期习惯事实');
    assert.match(habitRow.content, /长期习惯/);

    // 确认 3 条源 episodic 已软归档并记录 rolled_into = habitRow.id（保留溯源不丢失）
    const det = mem.getGroupDetail('group:50001');
    for (const eid of [ep1.id, ep2.id, ep3.id]) {
      const archEp = det.archivedFacts.find((f) => f.id === eid);
      assert.ok(archEp, `源 episodic #${eid} 应软归档保留`);
    }

    // 第 50 天第 2 次 Sleep (importance 3 -> 2)，第 85 天第 3 次 Sleep（已超 30d 且当前 importance=2，但 intrinsic_weight=4 免于删除！）
    mem.runSleepConsolidation({ nowMs: t0 + 50 * DAY });
    mem.runSleepConsolidation({ nowMs: t0 + 85 * DAY });

    const beforeThaw = mem.recall({ scope: 'group:50001', query: '黑客松决赛架构奖', includeNoInject: true, nowMs: t0 + 85 * DAY });
    assert.equal(beforeThaw[0]?.id, gem.id, 'intrinsic_weight=4 的高价值记忆衰减到 ★2 后跨越 85 天绝不能被误删');
    assert.equal(beforeThaw[0]?.importance, 2);

    // 主动回想命中解冻：单次 UPDATE 将 importance 从 2 直接恢复回 intrinsic_weight (4)！
    const touchRes = mem.touchRecalledFacts([gem.id], { nowMs: t0 + 85 * DAY });
    assert.equal(touchRes.ok, true);
    assert.equal(touchRes.touched, 1, '解冻回弹应精确命中 1 条记录');

    const afterThaw = mem.recall({ scope: 'group:50001', query: '黑客松决赛架构奖', includeNoInject: true, nowMs: t0 + 85 * DAY });
    assert.equal(afterThaw[0]?.importance, 4, '主动回想命中后应回弹至初始固有权重 ★4');
  } finally {
    mem.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
  }
});

test('6. 情绪同频召回加成 (1.15x Mood-Congruent Recall) 与沉睡记忆拾起 (pickDormantFact)', () => {
  assert.equal(computeMoodCongruentBoost(0.65, 45), 1.15);
  assert.equal(computeMoodCongruentBoost(-0.65, -45), 1.15);
  assert.equal(computeMoodCongruentBoost(0.65, -45), 1.0);
  assert.equal(computeMoodCongruentBoost(0.65, 10), 1.0, '微弱情绪不触发偏置');

  let currentMood = { valence: 50, arousal: 60 };
  const tmpDir = makeTempDir();
  const mem = createSqliteMemoryEngine({
    stateDir: tmpDir,
    getMoodState: () => currentMood,
  });
  const DAY = 86_400_000;
  const now = Date.now();
  try {
    const posFact = mem.addFact({
      scope: 'private:8801',
      ownerUid: '8801',
      content: '周末去海边音乐节超开心拿到了乐队签名拨片',
      importance: 3,
      nowMs: now - 12 * DAY,
    });
    const negFact = mem.addFact({
      scope: 'private:8801',
      ownerUid: '8801',
      content: '周末去海边音乐节淋雨感冒发烧难过了一整晚',
      importance: 3,
      nowMs: now - 12 * DAY,
    });
    assert.ok(posFact.valence > 0);
    assert.ok(negFact.valence < 0);

    // 猫猫开心 (+50) 时同证据查询：正面记忆排第 1
    currentMood = { valence: 50, arousal: 60 };
    const happyRecall = mem.recall({ scope: 'private:8801', query: '海边音乐节', includeDm: true, nowMs: now });
    assert.equal(happyRecall[0]?.id, posFact.id);

    // 猫猫低落 (-50) 时同证据查询：负面共情记忆排第 1
    currentMood = { valence: -50, arousal: 30 };
    const lowRecall = mem.recall({ scope: 'private:8801', query: '海边音乐节', includeDm: true, nowMs: now });
    assert.equal(lowRecall[0]?.id, negFact.id);

    // pickDormantFact：挑选 >=7d 未触达的高价值非瞬时记忆，且群聊严守私聊隐私墙
    const groupDormant = mem.pickDormantFact({ scope: 'group:9999', minIdleDays: 7, includeDm: false, nowMs: now });
    assert.equal(groupDormant, null, '群聊 pickDormantFact 严禁跨出私聊专属沉睡记忆');

    const privDormant = mem.pickDormantFact({ scope: 'private:8801', ownerUid: '8801', minIdleDays: 7, nowMs: now });
    assert.ok(privDormant && (privDormant.id === posFact.id || privDormant.id === negFact.id));
  } finally {
    mem.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
  }
});

test('预召回补全指代、发送确认、按会话清理和过期结果复核', async t => {
  const stateDir = makeTempDir();
  const mem = createSqliteMemoryEngine({stateDir});
  t.after(() => { mem.close(); fs.rmSync(stateDir,{ recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); });
  for (const id of ['11','22']) {
    const scope = 'private:'+id;
    mem.addFact({scope, ownerUid:id, importance:4, content:'小夏的布偶猫雪球正在家里养病',quote:'布偶猫雪球生病了'});
    const precomputedFacts = await mem.recallAsync({scope,query:'它现在好点没？',recentContext:['昨天带我家布偶猫去复查了']});
    assert.ok(precomputedFacts.length);
    const delivery = {};
    const args = {scope, speakerId:id, suppressRecentRepeats:true, precomputedFacts, delivery,recordTrace:true};
    assert.doesNotMatch(mem.buildPromptInjection({...args, scope:'group:777'}),/雪球/);
    const first = mem.buildPromptInjection(args);
    assert.match(first,/雪球/);
    delivery.confirmMemory('已裁剪');
    assert.equal(mem.listRecentRecalls({scope}).length,0);
    assert.equal(mem.buildPromptInjection(args),first);
    delivery.confirmMemory(first);
    delivery.confirmMemory(first);
    assert.equal(mem.listRecentRecalls({scope}).length,1);
    assert.doesNotMatch(mem.buildPromptInjection(args),/雪球/);
    if (id==='22') {
      mem.clearRecentInjections('qq:private:11');
      assert.doesNotMatch(mem.buildPromptInjection(args),/雪球/);
      mem.clearRecentInjections('qq:private:22');
      assert.match(mem.buildPromptInjection(args),/雪球/);
      mem.archiveFact(precomputedFacts[0].id);
      assert.doesNotMatch(mem.buildPromptInjection(args),/雪球/);
    }
  }
  assert.equal(mem.getOverview().recallPerformance.delivered,2);
});

test('约定核销避开否定、疑问、多个候选和猫猫自己的约定', () => {
  const task = {id:1,actor:'owner',content:'周报要交给主管'};
  for (const text of ['周报还没有完成','周报搞定了吗？','如果周报完成了']) {
    assert.deepEqual(matchCompletedPromises(text,[task]),[]);
  }
  assert.deepEqual(matchCompletedPromises('周报搞定了',[task]),[1]);
  assert.deepEqual(matchCompletedPromises('周报搞定了',[task,{...task,id:2}]),[]);
  assert.deepEqual(matchCompletedPromises('周报搞定了',[{...task,actor:'bot'}]),[]);
});

test('冲突裁决写入失败时回滚归档，重复裁决不能翻转取代链', t => {
  const stateDir = makeTempDir();
  const mem = createSqliteMemoryEngine({ stateDir });
  const db = new DatabaseSync(mem.dbPath);
  t.after(()=>{db.close(); mem.close(); fs.rmSync(stateDir,{ recursive: true, force: true, maxRetries: 5, retryDelay: 60 });});
  db.exec(`INSERT INTO memory_facts (id,scope,content,created_at,updated_at)
    VALUES (1,'group:12','爱喝牛奶',1,1),(2,'group:12','不喝牛奶',2,2);
    INSERT INTO memory_conflicts (scope,left_fact_id,right_fact_id,created_at) VALUES ('group:12',1,2,3);
    CREATE TRIGGER reject_update BEFORE UPDATE ON memory_conflicts BEGIN SELECT RAISE(ABORT,'fixture'); END;`);
  assert.equal(mem.resolveConflict({id:1}).ok,false);
  assert.equal(db.prepare('SELECT sum(archived) AS n FROM memory_facts').get().n,0);
  db.exec('DROP TRIGGER reject_update');
  assert.ok(mem.resolveConflict({id:1}).ok);
  assert.equal(mem.resolveConflict({id:1,resolution:'keep_right'}).ok,false);
  assert.equal(db.prepare('SELECT superseded_by AS n FROM memory_facts WHERE id=2').get().n,1);
});

test('预算截断不能抑制没有显示的事实，编辑正文后原话失效', t => {
  const stateDir = makeTempDir();
  const mem = createSqliteMemoryEngine({stateDir});
  t.after(()=>{mem.close();fs.rmSync(stateDir,{ recursive: true, force: true, maxRetries: 5, retryDelay: 60 });});
  const scope='group:593';
  const rows = ['业余时间喜欢参加城市定向越野活动','家里的白色猫咪叫小满','经常去西湖拍摄晚霞','周末喜欢去图书馆看书','喜欢听古典音乐交响曲','刚开始学钢琴练习曲','计划月底去青海湖旅行','养了一只叫小橘的猫'].map((content,i)=>
    mem.addFact({scope,content:content+'，这是第'+i+'条独立的测试记忆',quote:content,importance:4}));
  assert.ok(rows.every(r=>r.id));
  const args={scope,suppressRecentRepeats:true,maxChars:150,precomputedFacts:rows};
  const first=mem.buildPromptInjection(args);
  assert.doesNotMatch(first,/小橘/);
  const last=rows.at(-1);
  assert.match(mem.buildPromptInjection({...args,precomputedFacts:[last]}),/小橘/);
  assert.ok(mem.updateFact({id:last.id,content:'家里现在养的是一只蓝猫'}).ok);
  assert.equal(mem.getOverview({scope}).facts.find(f=>f.id===last.id).quote,'');
});

test('显式日期能找到正文不含日期的记忆，群内按说话人和注入权限筛选', t => {
  const stateDir = makeTempDir();
  const mem = createSqliteMemoryEngine({stateDir});
  t.after(()=>{mem.close();fs.rmSync(stateDir,{ recursive: true, force: true, maxRetries: 5, retryDelay: 60 });});
  const scope='qq:group:521';
  const common={scope,ownerUid:'83',eventDate:'2026-03-05',kind:'episodic'};
  const wanted=mem.addFact({...common,content:'去西湖边拍了一组白鹭照片'});
  mem.addFact({...common,ownerUid:'84',content:'在花园里种了一排向日葵'});
  mem.addFact({...common,noInject:true,content:'参加了社区组织的读书分享会'});
  const rows=mem.recall({scope,ownerUid:'83',query:'我在2026年3月5日做了什么'});
  assert.deepEqual(rows.map(r=>r.id),[wanted.id]);
});
