import { fileURLToPath as __shimFileUrl } from 'node:url';
import { dirname as __shimDir, resolve as __shimResolve } from 'node:path';
import { installSplitSourceTestShim as __installSplitShim } from './helpers/split-source-test-shim.mjs';
__installSplitShim(__shimResolve(__shimDir(__shimFileUrl(import.meta.url)), '..'));
// 动态二维心情状态机与每日 Checkpoint 生活日程引擎单元测试
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import {
  DEFAULT_COMPANION_CONFIG,
  classifyMood,
  createCompanionStateManager,
  normalizeCompanionConfig,
  resolveCircadianPhase,
} from '../src/companion-state.js';
import {
  DEFAULT_OWNER_PROACTIVE_SCHEDULE,
  buildOwnerAlarmPrompt,
  buildOwnerProactivePrompt,
  classifyOwnerProactiveEvent,
  deriveOwnerSleepWindow,
  normalizeOwnerProactiveSchedule,
  normalizeOwnerProactiveState,
} from '../src/owner-proactive.js';
import { createOwnerProactiveScheduler } from '../src/bridge/owner-proactive-scheduler.js';

test('companion-state: 配置归一化与八象限情绪映射', () => {
  const def = normalizeCompanionConfig({});
  assert.deepEqual(def, DEFAULT_COMPANION_CONFIG);

  const clamped = normalizeCompanionConfig({
    moodEnabled: false,
    moodHalfLifeHours: 999,
    baselineValence: -999,
    baselineArousal: 2,
  });
  assert.equal(clamped.moodEnabled, false);
  assert.equal(clamped.moodHalfLifeHours, 24);
  assert.equal(clamped.baselineValence, -50);
  assert.equal(clamped.baselineArousal, 15);

  assert.equal(classifyMood(60, 70).key, 'ecstatic');
  assert.equal(classifyMood(25, 45).key, 'cozy');
  assert.equal(classifyMood(10, 20).key, 'sleepy');
  assert.equal(classifyMood(5, 75).key, 'hyper');
  assert.equal(classifyMood(-30, 62).key, 'annoyed');
  assert.equal(classifyMood(-40, 40).key, 'down');
  assert.equal(classifyMood(-18, 45).key, 'gloomy');
  assert.equal(classifyMood(5, 48).key, 'calm');
});

test('companion-state: 心情半衰期衰减、深夜犯困、日程幂等与真实动态覆盖', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'comp-state-'));
  try {
    // 2026-12-07 14:00:00 Beijing = 2026-12-07T06:00:00Z
    let fakeNow = Date.parse('2026-12-07T06:00:00Z');
    let cfg = normalizeCompanionConfig({ moodHalfLifeHours: 3, baselineValence: 10, baselineArousal: 50 });

    const mgr = createCompanionStateManager({
      stateDir: tmpDir,
      getConfig: () => cfg,
      getRoleName: () => '哈基米',
      now: () => fakeNow,
    });

    const snap1 = mgr.nudgeMood({ dValence: 30, dArousal: 20, reason: '看片笑麻了' });
    assert.equal(snap1.mood.valence, 40);
    assert.equal(snap1.mood.arousal, 70);
    assert.equal(snap1.schedule.slots.length, 6);
    assert.equal(snap1.schedule.dateStr, '2026-12-07');
    const origSlotsJson = JSON.stringify(snap1.schedule.slots);

    // 同日重复读取日程必须幂等一致
    fakeNow += 10_000;
    assert.equal(JSON.stringify(mgr.getSnapshot(fakeNow).schedule.slots), origSlotsJson);

    // 经过 1 个半衰期 (3 小时 -> 17:00 北京时间)：应向基线收敛一半左右
    fakeNow += 3 * 3600_000;
    const decayed = mgr.getSnapshot(fakeNow);
    assert.ok(decayed.mood.valence < 40 && decayed.mood.valence >= 22, `Expected decayed valence ~25, got ${decayed.mood.valence}`);
    assert.ok(decayed.mood.arousal < 70 && decayed.mood.arousal >= 57, `Expected decayed arousal ~60, got ${decayed.mood.arousal}`);

    // 北京时间凌晨 02:30 (2026-12-08T02:30+08:00 = 2026-12-07T18:30:00Z) 换日且自动压低精力
    fakeNow = Date.parse('2026-12-07T18:30:00Z');
    const lateSnap = mgr.getSnapshot(fakeNow);
    assert.equal(lateSnap.schedule.dateStr, '2026-12-08');
    assert.equal(lateSnap.mood.isLateNight, true);
    assert.ok(lateSnap.mood.arousal <= 32, `深夜精力应自然下滑，当前=${lateSnap.mood.arousal}`);

    // 真实媒体活动在 2 小时内优先注入，过期后回落到日程
    mgr.recordRealActivity({ activity: '刚逛B站看了《猫猫踩奶合集》', source: 'bilibili', nowMs: fakeNow });
    const promptWithReal = mgr.buildPromptLine(fakeNow);
    assert.ok(promptWithReal.includes('猫猫踩奶合集'));
    assert.ok(promptWithReal.length <= 130);

    fakeNow += 3 * 3600_000; // 3小时后过期
    const promptAfterExpire = mgr.buildPromptLine(fakeNow);
    assert.equal(promptAfterExpire.includes('猫猫踩奶合集'), false);

    // 重新生成今日日程应改变内容，关闭注入开关时返回空字符串
    const regenSnap = mgr.regenerateSchedule(fakeNow);
    assert.equal(regenSnap.schedule.slots.length, 6);

    cfg = normalizeCompanionConfig({ ...cfg, injectPrompt: false });
    assert.equal(mgr.buildPromptLine(fakeNow), '');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});

test('Batch B-1: 连续三态昼夜作息过渡 (刚醒迷糊 waking ↔ 白昼清醒 awake ↔ 睡前犯困 drowsy + 熟睡半梦半醒) 与提示词预算约束', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'comp-circadian-'));
  try {
    // 1) 默认生理节律平滑 S 曲线单调性（07:30 起床 45m 渐醒；23:30 睡前 60m 渐困；00:30-07:30 熟睡）
    const tsJustWoke = Date.parse('2026-12-07T07:38:00+08:00');
    const tsWarmingUp = Date.parse('2026-12-07T08:05:00+08:00');
    const tsClearDay = Date.parse('2026-12-07T14:20:00+08:00');
    const tsMildDrowsy = Date.parse('2026-12-07T23:45:00+08:00');
    const tsHeavyDrowsy = Date.parse('2026-12-08T00:18:00+08:00');
    const tsDeepSleep = Date.parse('2026-12-08T03:00:00+08:00');

    const cWoke1 = resolveCircadianPhase(tsJustWoke);
    const cWoke2 = resolveCircadianPhase(tsWarmingUp);
    const cDay = resolveCircadianPhase(tsClearDay);
    const cBed1 = resolveCircadianPhase(tsMildDrowsy);
    const cBed2 = resolveCircadianPhase(tsHeavyDrowsy);
    const cSleep = resolveCircadianPhase(tsDeepSleep);

    assert.equal(cWoke1.phase, 'waking');
    assert.equal(cWoke1.label, '刚醒迷糊');
    assert.equal(cWoke2.phase, 'waking');
    assert.equal(cWoke2.label, '醒神缓劲');
    assert.ok(cWoke1.wakeProgress > 0 && cWoke1.wakeProgress < 0.35);
    assert.ok(cWoke2.wakeProgress > 0.65 && cWoke2.wakeProgress < 1);
    assert.ok(cWoke2.wakeProgress > cWoke1.wakeProgress, '起床唤醒度必须随时间单调平滑递增');

    assert.equal(cDay.phase, 'awake');
    assert.equal(cDay.drowsiness, 0);
    assert.equal(cDay.wakeProgress, 1);

    assert.equal(cBed1.phase, 'drowsy');
    assert.equal(cBed1.label, '夜深微困');
    assert.equal(cBed2.phase, 'drowsy');
    assert.equal(cBed2.label, '眼皮打架');
    assert.ok(cBed1.drowsiness > 0 && cBed1.drowsiness < 0.5);
    assert.ok(cBed2.drowsiness >= 0.7 && cBed2.drowsiness < 1);
    assert.ok(cBed2.drowsiness > cBed1.drowsiness, '睡前困意系数必须随临睡时间单调平滑递增');

    assert.equal(cSleep.phase, 'sleeping');
    assert.equal(cSleep.label, '半梦半醒');
    assert.equal(cSleep.drowsiness, 1);

    // 2) 周末睡懒觉显式唤醒时间戳覆盖：上午 10:15 才解除休眠醒来，10:22 仍处于刚醒迷糊，11:10 恢复完全清醒
    const weekendWokeAt = Date.parse('2026-12-12T10:15:00+08:00');
    const cWeekend7m = resolveCircadianPhase(weekendWokeAt + 7 * 60_000, { lastWokeUpAt: weekendWokeAt });
    const cWeekend32m = resolveCircadianPhase(weekendWokeAt + 32 * 60_000, { lastWokeUpAt: weekendWokeAt });
    const cWeekend55m = resolveCircadianPhase(weekendWokeAt + 55 * 60_000, { lastWokeUpAt: weekendWokeAt });
    assert.equal(cWeekend7m.phase, 'waking');
    assert.equal(cWeekend7m.label, '刚醒迷糊');
    assert.equal(cWeekend32m.phase, 'waking');
    assert.equal(cWeekend32m.label, '醒神缓劲');
    assert.equal(cWeekend55m.phase, 'awake');

    // 3) 提示词融合与字符长度门禁：白昼 0 额外噪音；过渡态自动注入作息体感且严格满足 compact<=56 / full<=130
    const mgr = createCompanionStateManager({
      stateDir: tmpDir,
      getConfig: () => DEFAULT_COMPANION_CONFIG,
      getRoleName: () => '哈基米',
      now: () => tsJustWoke,
    });
    const dayFull = mgr.buildPromptLine(tsClearDay, { compact: false });
    assert.equal(dayFull.includes('作息:'), false, '白昼清醒态不应附加多余作息过渡字段');

    for (const [tsSample, expectLabel] of [
      [tsJustWoke, '刚醒迷糊'],
      [tsWarmingUp, '醒神缓劲'],
      [tsMildDrowsy, '夜深微困'],
      [tsHeavyDrowsy, '眼皮打架'],
      [tsDeepSleep, '半梦半醒'],
    ]) {
      const fullLine = mgr.buildPromptLine(tsSample, { compact: false });
      const compactLine = mgr.buildPromptLine(tsSample, { compact: true });
      assert.ok(fullLine.includes(`作息:${expectLabel}`), `full 提示词应包含 作息:${expectLabel}，实际: ${fullLine}`);
      assert.ok(fullLine.length <= 130, `full 提示词必须 <=130 字，实际 ${fullLine.length} 字`);
      assert.ok(compactLine.includes(expectLabel), `compact 提示词应包含 ${expectLabel}，实际: ${compactLine}`);
      assert.ok(compactLine.length <= 56 && !compactLine.includes('\n'), `compact 提示词必须单行 <=56 字，实际 ${compactLine.length} 字`);
    }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }
});

test('Batch B-2: 按事件分类驱动的主人主动关怀 (6 类情境识别 + 忙碌免打扰转回访 + 防复读轮换 + 休眠醒神全链路)', () => {
  const ownerKey = 'qq:private:10001';
  const sched = normalizeOwnerProactiveSchedule(DEFAULT_OWNER_PROACTIVE_SCHEDULE);
  const win = deriveOwnerSleepWindow(sched);
  assert.deepEqual(win, { sleepStartMin: 240, sleepEndMin: 480 }, '默认 04:00-08:00 休眠段应准确转换为分钟窗口');

  // 1) busy_guard -> follow_up 时间演进：主人 25 分钟前说去开会 -> 免打扰静默预警；140 分钟后 -> 自动转为开完会回访
  const tMeetingStart = Date.parse('2026-12-09T14:00:00+08:00');
  const msgsMeeting = [
    { isSelf: false, sender: '主人', plain: '我先去开会了，下午有个方案评审', time: tMeetingStart },
  ];
  const evDuringMeeting = classifyOwnerProactiveEvent({
    nowTs: tMeetingStart + 25 * 60_000,
    schedule: sched,
    lastChatTime: tMeetingStart,
    lastOwnerAt: tMeetingStart,
    recentMessages: msgsMeeting,
  });
  assert.equal(evDuringMeeting.category, 'busy_guard');
  assert.equal(evDuringMeeting.recommendSilence, true);
  const promptBusy = buildOwnerProactivePrompt({
    sessionKey: ownerKey,
    nowTs: tMeetingStart + 25 * 60_000,
    lastChatTime: tMeetingStart,
    lastOwnerAt: tMeetingStart,
    recentMessages: msgsMeeting,
    proactiveEvent: evDuringMeeting,
  });
  assert.match(promptBusy, /忙碌免打扰预警/);
  assert.match(promptBusy, /目标会话 key：qq:private:10001/);

  const evAfterMeeting = classifyOwnerProactiveEvent({
    nowTs: tMeetingStart + 140 * 60_000,
    schedule: sched,
    lastChatTime: tMeetingStart,
    lastOwnerAt: tMeetingStart,
    recentMessages: msgsMeeting,
  });
  assert.equal(evAfterMeeting.category, 'follow_up', '会议持续超 2 小时后应从免打扰平滑转为开完会回访');
  assert.equal(evAfterMeeting.recommendSilence, false);

  // 2) 身体/情绪回访 (follow_up)
  const tHeadache = Date.parse('2026-12-09T15:00:00+08:00');
  const evHealth = classifyOwnerProactiveEvent({
    nowTs: tHeadache + 65 * 60_000,
    schedule: sched,
    lastChatTime: tHeadache,
    lastOwnerAt: tHeadache,
    recentMessages: [{ isSelf: false, sender: '主人', plain: '下午吹风有点头疼，趴会儿', time: tHeadache }],
  });
  assert.equal(evHealth.category, 'follow_up');
  assert.match(evHealth.summary, /头疼/);

  // 3) 真实冲浪生活分享 (life_share)
  const tAfternoon = Date.parse('2026-12-09T15:30:00+08:00');
  const evLifeShare = classifyOwnerProactiveEvent({
    nowTs: tAfternoon,
    schedule: sched,
    lastChatTime: tAfternoon - 80 * 60_000,
    lastOwnerAt: tAfternoon - 80 * 60_000,
    recentMessages: [{ isSelf: false, sender: '主人', plain: '哈哈确实挺好玩的', time: tAfternoon - 80 * 60_000 }],
    companionSnapshot: {
      schedule: {
        realActivityActive: true,
        realActivity: { activity: '刚在B站刷到《小猫偷喝酸奶被抓包》', source: 'bilibili' },
      },
    },
  });
  assert.equal(evLifeShare.category, 'life_share');
  assert.match(evLifeShare.angleGuide, /小猫偷喝酸奶被抓包/);

  // 4) 作息过渡关怀 (circadian_care) + 早安闹钟迷糊质感
  const tJustWoke = Date.parse('2026-12-09T08:12:00+08:00');
  const evMorningWake = classifyOwnerProactiveEvent({
    nowTs: tJustWoke,
    schedule: sched,
    op: { lastWokeUpAt: tJustWoke - 10 * 60_000, recentProactiveEvents: [] },
    lastChatTime: tJustWoke - 7 * 3600_000,
    lastOwnerAt: tJustWoke - 7 * 3600_000,
    recentMessages: [],
  });
  assert.equal(evMorningWake.category, 'circadian_care');
  assert.equal(evMorningWake.circadian.phase, 'waking');
  const promptMorningCare = buildOwnerProactivePrompt({
    sessionKey: ownerKey,
    nowTs: tJustWoke,
    lastChatTime: tJustWoke - 7 * 3600_000,
    proactiveEvent: evMorningWake,
  });
  assert.match(promptMorningCare, /当前生理作息过渡态：【刚醒迷糊】/);

  const morningAlarmPrompt = buildOwnerAlarmPrompt({
    sessionKey: ownerKey,
    alarm: { id: 'oa_1', kind: 'morning', tier: 'low', title: '早安催醒', nagCount: 1, repeatMin: 20, maxNagCount: 3 },
    nowTs: tJustWoke,
    circadian: evMorningWake.circadian,
  });
  assert.match(morningAlarmPrompt, /刚醒迷糊/);

  // 5) 近期类别防复读自动轮换：刚发过 long_absence_miss 未回，下一轮有记忆线索或日常时自动切到新切口
  const tEvening = Date.parse('2026-12-09T21:10:00+08:00');
  const opAfterMiss = normalizeOwnerProactiveState({
    unansweredProactiveCount: 1,
    lastProactiveCategory: 'long_absence_miss',
    recentProactiveEvents: [{ category: 'long_absence_miss', label: '久别想念与粘人撒娇', ts: tEvening - 95 * 60_000 }],
  });
  const evRotated = classifyOwnerProactiveEvent({
    nowTs: tEvening,
    schedule: sched,
    op: opAfterMiss,
    lastChatTime: tEvening - 220 * 60_000,
    lastOwnerAt: tEvening - 250 * 60_000,
    recentMessages: [{ isSelf: false, sender: '主人', plain: '好滴', time: tEvening - 250 * 60_000 }],
    dailyScheduleSlot: { activity: '窝在沙发里喝热可可看番', scene: '客厅沙发' },
    memoryHint: '主人最近在练尤克里里指弹曲目',
  });
  assert.notEqual(evRotated.category, 'long_absence_miss', '上一轮刚用过想念撒娇且未获回复时，应自动降权轮换到低压力分享或记忆回响');
  assert.ok(['life_share', 'memory_echo'].includes(evRotated.category));

  // 6) 调度器端到端状态机：晚安休眠 -> 早安回复触发起床迷糊过渡 -> 仅真实发出时记入事件分类历史
  const st = { unread: [], recentMessages: [], ownerProactive: normalizeOwnerProactiveState() };
  const convs = new Map([[ownerKey, st]]);
  const engine = createOwnerProactiveScheduler({
    rootDir: os.tmpdir(),
    cfg: {
      ownerQQ: '10001',
      socialV2: { enabled: true, proactive: { ownerPrivateEnabled: true, ownerSchedule: sched } },
    },
    socialV2: { paused: false, conversations: convs },
    convKey: (_c, k, id) => `qq:${k}:${id}`,
    boundedTimerDelay: (v) => v,
    readConfigObject: () => ({}),
    atomicWriteJson: () => {},
    getCurrentMode: () => 'reserved2',
    getDshReady: () => true,
    isOnebotOnline: () => true,
    isOwnerQqSessionKey: (k) => k === ownerKey,
    proactiveTargetEnabled: () => true,
    getSocialV2State: () => st,
    saveSocialV2State: () => {},
    ensureWakeableV2: () => {},
    isConversationBusyV2: () => false,
    sendWakePromptV2: async () => {},
  });
  try {
    engine.enterOwnerSleepModeV2(ownerKey, '测试晚安休眠');
    const statusSleeping = engine.getOwnerProactiveStatusV2();
    assert.equal(statusSleeping.isSleeping, true);
    assert.ok(statusSleeping.sleepEnteredAt > 0);
    assert.equal(statusSleeping.circadian.phase, 'sleeping');

    // 模拟早安闹钟已发出，主人回复“早安醒啦” -> 自动解除休眠并进入 waking (刚醒迷糊) 过渡态
    st.ownerProactive.morningAlarmSent = true;
    engine.onOwnerPrivateIncomingV2(ownerKey, st, '早安醒啦');
    const statusWaking = engine.getOwnerProactiveStatusV2();
    assert.equal(statusWaking.isSleeping, false);
    assert.ok(statusWaking.lastWokeUpAt > 0);
    assert.equal(statusWaking.circadian.phase, 'waking');
    assert.equal(statusWaking.circadian.label, '刚醒迷糊');

    // 模拟一次主动唤醒但模型决定沉默：不应污染 recentProactiveEvents
    st.ownerProactive.pendingProactiveTurn = true;
    st.ownerProactive.pendingProactiveTierLabel = '高档时段';
    st.ownerProactive.pendingProactiveCategory = 'memory_echo';
    st.ownerProactive.pendingProactiveEventLabel = '记忆回响与旧事惦记';
    engine.onOwnerProactiveTurnEndedV2(ownerKey, false);
    assert.equal(st.ownerProactive.recentProactiveEvents.length, 0, '模型保持沉默时不应记入已消费事件分类');

    // 模拟一次主动唤醒且模型真实发出消息：应准确记录到 lastProactiveCategory 与 recentProactiveEvents
    st.ownerProactive.pendingProactiveTurn = true;
    st.ownerProactive.pendingProactiveTierLabel = '高档时段';
    st.ownerProactive.pendingProactiveCategory = 'life_share';
    st.ownerProactive.pendingProactiveEventLabel = '猫猫日常与冲浪分享';
    engine.onOwnerPrivateSentV2(ownerKey, st, ['刚刷到一个超好笑的猫片哈哈']);
    assert.equal(st.ownerProactive.lastProactiveCategory, 'life_share');
    assert.equal(st.ownerProactive.recentProactiveEvents.length, 1);
    assert.equal(st.ownerProactive.recentProactiveEvents[0].category, 'life_share');
  } finally {
    engine.clearOwnerAlarmTimers(st);
    if (st.proactiveTimer) clearTimeout(st.proactiveTimer);
  }
});

test('Batch C-1: 主动搭话前端面板实时渲染三态作息进度条与主动关怀事件分类轮换轨迹', () => {
  const socialJs = fs.readFileSync(new URL('../public/views/social-v2.js', import.meta.url), 'utf8');
  const startIdx = socialJs.indexOf('function formatOpRemain(ms)');
  const endIdx = socialJs.indexOf('function hydrateOwnerProactiveForm(sched)');
  assert.ok(startIdx > 0 && endIdx > startIdx, '应能在 social-v2.js 中定位 renderOwnerProactiveLiveCards');

  const makeEl = () => ({
    textContent: '',
    innerHTML: '',
    className: '',
    hidden: false,
    checked: false,
    style: { width: '' },
    setAttribute() {},
  });
  const ids = [
    'v2OpModeBadge', 'v2OpStatusHint', 'v2OpMasterSwitch', 'v2OpNextCountdown', 'v2OpNextClock',
    'v2OpNowPeriod', 'v2OpNowClock', 'v2OpAlarmCount', 'v2OpNextAlarmHint', 'v2OpUnanswered',
    'v2OpCooldownHint', 'v2OpCircadianBadge', 'v2OpCircadianBar', 'v2OpCircadianHint',
    'v2OpNextEventBadge', 'v2OpNextEventSummary', 'v2OpRecentEventTrail', 'v2OpCoverageWarn',
    'v2OpBotAdjustNote', 'v2OpAlarmList', 'v2OpLogs', 'v2OpTabAlarmBadge',
  ];
  const dom = new Map(ids.map((id) => [id, makeEl()]));
  const sandbox = {
    Date, Math, Number, String, Array, Boolean,
    esc: (s) => String(s ?? ''),
    document: {
      getElementById: (id) => dom.get(id) || null,
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(`${socialJs.slice(startIdx, endIdx)}\nthis.__renderOp = renderOwnerProactiveLiveCards;`, sandbox);

  // 场景 1：刚醒迷糊 (waking 35%) + 忙碌免打扰预警 (busy_guard recommendSilence=true)
  sandbox.__renderOp({
    configured: true,
    enabled: true,
    ownerQQ: '10001',
    statusMode: 'active',
    effectiveTierKey: 'mid',
    effectiveTierLabel: '中档',
    currentSlot: { name: '上午时段' },
    unansweredProactiveCount: 0,
    maxUnanswered: 2,
    circadian: {
      phase: 'waking',
      label: '刚醒迷糊',
      wakeProgress: 0.35,
      drowsiness: 0.65,
      promptHint: '刚睡醒脑子还有点懵，字句软糯慢半拍',
    },
    nextCandidateEvent: {
      category: 'busy_guard',
      label: '忙碌免打扰护栏',
      summary: '主人约 20 分钟前提到「去开会」，可能仍在专注中',
      recommendSilence: true,
    },
    recentProactiveEvents: [],
    eventAlarms: [],
    logs: [],
  });
  assert.match(dom.get('v2OpCircadianBadge').textContent, /刚醒迷糊 · 清醒 35%/);
  assert.equal(dom.get('v2OpCircadianBar').style.width, '35%');
  assert.match(dom.get('v2OpCircadianHint').textContent, /脑子还有点懵/);
  assert.match(dom.get('v2OpNextEventBadge').textContent, /🛡️ 忙碌免打扰护栏（建议静默）/);
  assert.match(dom.get('v2OpNextEventSummary').textContent, /去开会/);

  // 场景 2：睡前犯困 (drowsy 72%) + 冲浪生活分享 + 近期多轮切口轮换轨迹
  sandbox.__renderOp({
    configured: true,
    enabled: true,
    ownerQQ: '10001',
    statusMode: 'active',
    effectiveTierKey: 'high',
    effectiveTierLabel: '高档',
    currentSlot: { name: '深夜时段' },
    unansweredProactiveCount: 1,
    maxUnanswered: 2,
    circadian: {
      phase: 'drowsy',
      label: '眼皮打架',
      wakeProgress: 0.28,
      drowsiness: 0.72,
      promptHint: '临近入睡困得眼皮打架想钻被窝，回复短促软糯',
    },
    nextCandidateEvent: {
      category: 'life_share',
      label: '猫猫日常与冲浪分享',
      summary: '你刚刚有真实冲浪动态「刷B站猫片」，适合零压力分享',
      recommendSilence: false,
    },
    recentProactiveEvents: [
      { category: 'long_absence_miss', label: '久别想念与粘人撒娇' },
      { category: 'follow_up', label: '未完话头与状态回访' },
    ],
    eventAlarms: [],
    logs: [],
  });
  assert.match(dom.get('v2OpCircadianBadge').textContent, /眼皮打架 · 困意 72%/);
  assert.equal(dom.get('v2OpCircadianBar').style.width, '28%');
  assert.match(dom.get('v2OpNextEventBadge').textContent, /📱 猫猫日常与冲浪分享/);
  assert.doesNotMatch(dom.get('v2OpNextEventBadge').textContent, /建议静默/);
  assert.match(dom.get('v2OpRecentEventTrail').textContent, /💗久别想念与粘人撒娇 → 💬未完话头与状态回访/);
});
