/**
 * 哈基咪零空转自驱引擎 v20 全链路回归测试 (scripts/test-autonomy-v20-batch2.mjs)
 *
 * 覆盖五大核心机制：
 * 1. 0-Token 本地静默门卫（忙碌护栏 busy_guard、道别 8h BYE_QUIET + 早安窗口豁免、低社交精力休息、到期约定穿透）；
 * 2. receptivity 30 天半衰期买账度自学习（0.55x~2.2x 间隔伸缩 + 动态未回上限 + 4am 自然日界哈希抖动）；
 * 3. companion-state 社交精力单调消耗与静默恢复、2h 瞬时状态镜像 TTL、30d 情感余波 scar 与 getState 兼容；
 * 4. Thought Outbox 五态投递账本（thought -> attempted -> platform_accepted -> delivered / failed 重试）与约定核销联动；
 * 5. cleanProactiveText 反道德绑架（guilt_hook）/ 去 AI 客服腔清洗与情绪联动打字停顿系数。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  cleanProactiveText,
  claimNextOutboxThought,
  computeDeterministicGapJitter,
  computeMoodTypingScale,
  computeReceptivityProfile,
  detectFarewellSignal,
  enqueueOutboxThought,
  evaluateLocalZeroTokenProactiveGate,
  extractTransientUserState,
  get4amBeijingDayKey,
  getActiveTransientUserState,
  markProactiveRepliedOnIncoming,
  recordProactiveSentAttempt,
  transitionOutboxThought,
} from '../src/autonomy-v20.js';
import { createCompanionStateManager } from '../src/companion-state.js';
import { classifyOwnerProactiveEvent, buildOwnerProactivePrompt } from '../src/owner-proactive.js';
import { createOwnerProactiveScheduler } from '../src/bridge/owner-proactive-scheduler.js';
import { createBurstAndV2Sender } from '../src/bridge/burst-and-v2-sender.js';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-autonomy-v20-'));

try {
  // ─────────────────────────────── Suite 1: 4am 自然日界与 0-Token 本地静默门卫
  {
    const lateNight0130 = Date.parse('2026-12-14T01:30:00+08:00');
    const dawn0430 = Date.parse('2026-12-14T04:30:00+08:00');
    assert.equal(get4amBeijingDayKey(lateNight0130), '2026-12-13', '凌晨 01:30 应归属前一自然夜聊日');
    assert.equal(get4amBeijingDayKey(dawn0430), '2026-12-14', '凌晨 04:30 应切入新自然日');

    const j1 = computeDeterministicGapJitter('qq:private:10001', dawn0430, 2);
    const j2 = computeDeterministicGapJitter('qq:private:10001', dawn0430 + 1800_000, 2);
    assert.equal(j1, j2, '同一自然日同一时段抖动系数应幂等稳定');
    assert.ok(j1 >= 0.78 && j1 <= 1.26, `抖动系数应落在 [0.78, 1.26]，实际=${j1}`);

    assert.equal(detectFarewellSignal('我先下了，回聊').isFarewell, true);
    assert.equal(detectFarewellSignal('晚安好梦').isNightSleep, true);
    assert.equal(detectFarewellSignal('你睡了吗？').isFarewell, false, '疑问句不应误判为道别');

    // busy_guard 短路
    const busyNow = Date.parse('2026-12-14T15:00:00+08:00');
    const busyEv = classifyOwnerProactiveEvent({
      nowTs: busyNow,
      lastChatTime: busyNow - 50 * 60_000,
      lastOwnerAt: busyNow - 50 * 60_000,
      recentMessages: [{ sender: '主人', plain: '我先去开会了，下午有个评审', time: busyNow - 50 * 60_000 }],
    });
    assert.equal(busyEv.category, 'busy_guard');
    const gateBusy = evaluateLocalZeroTokenProactiveGate({
      nowTs: busyNow,
      candidateEvent: busyEv,
    });
    assert.equal(gateBusy.allowWake, false);
    assert.equal(gateBusy.gate, 'busy_guard');

    // BYE_QUIET 8h 静默短路 + 次日早安豁免 + 到期约定穿透
    const byeAt = Date.parse('2026-12-14T01:30:00+08:00');
    const opBye = { lastFarewellAt: byeAt, ownerGoodnightAt: byeAt, lastOwnerIncomingAt: byeAt };
    const gateAt0430 = evaluateLocalZeroTokenProactiveGate({
      nowTs: byeAt + 3 * 3600_000,
      op: opBye,
      candidateEvent: { category: 'long_absence_miss' },
    });
    assert.equal(gateAt0430.allowWake, false);
    assert.equal(gateAt0430.gate, 'bye_quiet');

    const gateMorning0830 = evaluateLocalZeroTokenProactiveGate({
      nowTs: Date.parse('2026-12-14T08:30:00+08:00'), // 满 7h 且处于 08:00-12:00 早安窗
      op: opBye,
      candidateEvent: { category: 'circadian_care' },
    });
    assert.equal(gateMorning0830.allowWake, true, '深夜道别满 6h 且到次日早晨 8 点后应允许早安问候');

    const gatePromiseOverride = evaluateLocalZeroTokenProactiveGate({
      nowTs: byeAt + 2 * 3600_000,
      op: opBye,
      candidateEvent: busyEv,
      duePromises: [{ id: 1, content: '凌晨三点半提醒我抢票' }],
    });
    assert.equal(gatePromiseOverride.allowWake, true);
    assert.equal(gatePromiseOverride.reason, 'due_promise_override');

    // 低社交精力短路
    const gateLowSocial = evaluateLocalZeroTokenProactiveGate({
      nowTs: busyNow,
      candidateEvent: { category: 'life_share' },
      socialEnergy: 0.11,
    });
    assert.equal(gateLowSocial.allowWake, false);
    assert.equal(gateLowSocial.gate, 'low_social_energy');
    console.log('✅ Suite 1 passed: 4am 自然日界与 0-Token 本地静默门卫');
  }

  // ─────────────────────────────── Suite 2: receptivity 30 天半衰期买账度自学习
  {
    const baseTs = Date.parse('2026-12-14T16:00:00+08:00');
    let highHist = [];
    for (let i = 6; i >= 1; i -= 1) {
      const sentAt = baseTs - i * 86_400_000;
      highHist = recordProactiveSentAttempt(highHist, { nowTs: sentAt, category: 'life_share' });
      highHist = markProactiveRepliedOnIncoming(highHist, sentAt + 4 * 60_000);
    }
    const highProf = computeReceptivityProfile(highHist, baseTs, 2);
    assert.ok(highProf.score >= 0.80, `高频秒回买账度应 >= 0.80，实际=${highProf.score}`);
    assert.ok(highProf.intervalMultiplier <= 0.80, `高买账间隔乘子应缩短 <= 0.80，实际=${highProf.intervalMultiplier}`);
    assert.equal(highProf.effectiveMaxUnanswered, 3, '高买账应动态放宽未回上限至 3');

    let coldHist = [];
    for (let i = 6; i >= 1; i -= 1) {
      const sentAt = baseTs - i * 86_400_000;
      coldHist = recordProactiveSentAttempt(coldHist, { nowTs: sentAt, category: 'long_absence_miss' });
    }
    const coldProf = computeReceptivityProfile(coldHist, baseTs, 2);
    assert.ok(coldProf.score <= 0.25, `连续未回买账度应 <= 0.25，实际=${coldProf.score}`);
    assert.ok(coldProf.intervalMultiplier >= 1.65, `低买账间隔乘子应显著拉长 >= 1.65，实际=${coldProf.intervalMultiplier}`);
    assert.equal(coldProf.effectiveMaxUnanswered, 1, '低买账应动态收紧未回上限至 1');
    console.log('✅ Suite 2 passed: receptivity 30 天半衰期买账度自学习');
  }

  // ─────────────────────────────── Suite 3: companion-state 社交精力、瞬时状态镜像与 30d scar
  {
    let clockNow = Date.parse('2026-12-14T14:00:00+08:00');
    const comp = createCompanionStateManager({
      stateDir: path.join(tmpDir, 'comp'),
      now: () => clockNow,
    });
    const initMood = comp.getState();
    assert.ok(initMood.social > 0.8 && initMood.social <= 1.0);
    assert.equal(initMood.scar, 0);

    // 连续高频对话只耗精力不涨精力，并提取 2h 瞬时状态镜像
    let prevSoc = initMood.social;
    for (let i = 0; i < 6; i += 1) {
      clockNow += 60_000;
      const res = comp.recordChatInteraction({
        scope: 'qq:private:10001',
        userText: i === 2 ? '还在加班写代码改bug，头都大了' : '嗯嗯继续聊',
        isConflict: i === 5,
        nowMs: clockNow,
      });
      assert.ok(res.social < prevSoc, `连续对话社交精力应单调下降: ${res.social} < ${prevSoc}`);
      prevSoc = res.social;
    }
    const activeTr = comp.getTransientUserState('qq:private:10001', clockNow);
    assert.equal(activeTr?.tag, '忙碌工作/学习');
    assert.equal(comp.getTransientUserState('qq:private:10001', clockNow + 2 * 3600_000 + 5000), null, '超过 2 小时瞬时状态应自动消散');

    // 安静休息 2 小时后社交精力自动回血
    clockNow += 2 * 3600_000;
    const recovered = comp.getState(clockNow);
    assert.ok(recovered.social > prevSoc + 0.25, `安静 2 小时后社交精力应显著回血: ${recovered.social} > ${prevSoc}`);

    // 重度负面冲击留下 scar，30 天衰减一半，温暖互动加速抚平
    comp.nudgeMood({ dValence: -30, dArousal: 15, reason: '大吵一架', nowMs: clockNow });
    const afterHurt = comp.getState(clockNow);
    assert.ok(afterHurt.scar >= 0.30, `重度负面事件应留下 scar >= 0.30，实际=${afterHurt.scar}`);
    const after30d = comp.getState(clockNow + 30 * 86_400_000);
    assert.ok(Math.abs(after30d.scar - afterHurt.scar * 0.5) < 0.03, `30 天后 scar 应衰减约一半: ${after30d.scar}`);
    clockNow += 30 * 86_400_000;
    comp.nudgeMood({ dValence: 20, dArousal: 5, reason: '温柔哄好', nowMs: clockNow });
    assert.ok(comp.getState(clockNow).scar < after30d.scar, '正向温暖互动应加速抚平 scar');
    console.log('✅ Suite 3 passed: companion-state 社交精力、2h 瞬时状态镜像与 30d scar');
  }

  // ─────────────────────────────── Suite 4: ThoughtOutbox 五态流转 + 调度器 0-Token 短路与到期约定核销
  {
    const nowTs = Date.now();
    let box = enqueueOutboxThought([], {
      category: 'life_share',
      title: '刚刷到一个超好笑的猫片',
      priority: 82,
      nowTs,
    });
    assert.equal(box.length, 1);
    assert.equal(box[0].status, 'thought');

    // 首次认领 -> 模型保持沉默 -> 自动退回 thought 留待下次重试
    const c1 = claimNextOutboxThought(box, nowTs + 1000);
    assert.equal(c1.claimed.status, 'attempted');
    assert.equal(c1.claimed.attempts, 1);
    const f1 = transitionOutboxThought(c1.outbox, c1.claimed.id, 'failed', { nowTs: nowTs + 2000, error: 'silence' });
    assert.equal(f1.updated.status, 'thought', '首次未发出应退回 thought 等待下轮自然重试');

    // 第二次认领再失败 -> 终态 failed 不再死循环重试
    const c2 = claimNextOutboxThought(f1.outbox, nowTs + 3000);
    assert.equal(c2.claimed.attempts, 2);
    const f2 = transitionOutboxThought(c2.outbox, c2.claimed.id, 'failed', { nowTs: nowTs + 4000, error: 'silence_again' });
    assert.equal(f2.updated.status, 'failed', '连续 2 次失败应落地 failed');

    // 真实挂载 SQLite 猫的记忆 + OwnerProactiveScheduler 端到端验证
    const mem = createSqliteMemoryEngine({
      stateDir: path.join(tmpDir, 'mem-state'),
      log: () => {},
    });
    const convs = new Map();
    const getSt = (k) => {
      if (!convs.has(k)) {
        convs.set(k, {
          key: k,
          lastIncomingAt: nowTs - 90 * 60_000,
          lastAiReplyAt: nowTs - 90 * 60_000,
          recentMessages: [],
          unread: [],
        });
      }
      return convs.get(k);
    };
    const cfg = {
      ownerQQ: '10001',
      socialV2: {
        enabled: true,
        proactive: {
          ownerPrivateEnabled: true,
          ownerSchedule: {
            cooldownMs: 30 * 60_000,
            slots: [
              { startHour: 0, endHour: 4, tier: 'mid', name: '深夜' },
              { startHour: 4, endHour: 8, tier: 'mid', name: '清晨' },
              { startHour: 8, endHour: 12, tier: 'mid', name: '上午' },
              { startHour: 12, endHour: 16, tier: 'mid', name: '午后' },
              { startHour: 16, endHour: 20, tier: 'mid', name: '傍晚' },
              { startHour: 20, endHour: 24, tier: 'high', name: '晚间' },
            ],
          },
        },
      },
    };
    let wakeCalls = 0;
    const comp = createCompanionStateManager({ stateDir: path.join(tmpDir, 'comp2') });
    const scheduler = createOwnerProactiveScheduler({
      rootDir: tmpDir,
      cfg,
      socialV2: { paused: false, conversations: convs },
      convKey: (kind, id, plat = 'qq') => `${plat}:${kind}:${id}`,
      boundedTimerDelay: (v) => v,
      readConfigObject: () => ({}),
      atomicWriteJson: () => {},
      getCurrentMode: () => 'reserved2',
      getDshReady: () => true,
      isOnebotOnline: () => true,
      isOwnerQqSessionKey: (k) => k === 'qq:private:10001',
      isOwnerChatSessionKey: (k) => k === 'qq:private:10001',
      proactiveTargetEnabled: () => true,
      getSocialV2State: getSt,
      saveSocialV2State: () => {},
      ensureWakeableV2: () => {},
      isConversationBusyV2: () => false,
      sendWakePromptV2: async () => { wakeCalls += 1; },
      sqliteMemory: mem,
      companionState: comp,
    });

    const ownerKey = 'qq:private:10001';
    const ownerSt = getSt(ownerKey);

    // Case A: 主人刚说“先下了拜拜”，然后快进冷却期后触发巡检 -> 0-Token 本地门卫 bye_quiet 直接拦截，wakeCalls === 0
    scheduler.onOwnerPrivateIncomingV2(ownerKey, ownerSt, '我先下了，回聊');
    const op = scheduler.ensureOwnerProactiveState(ownerSt);
    op.lastChatTime = Date.now() - 60 * 60_000;
    op.lastOwnerIncomingAt = Date.now() - 60 * 60_000;
    op.lastFarewellAt = op.lastOwnerIncomingAt;
    ownerSt.lastIncomingAt = op.lastOwnerIncomingAt;
    ownerSt.lastAiReplyAt = op.lastOwnerIncomingAt;

    const blockedRes = scheduler.runOwnerProactiveCheckNowV2(ownerKey);
    assert.equal(blockedRes.triggered, false);
    assert.equal(blockedRes.localGateSkipped, true);
    assert.equal(blockedRes.gate, 'bye_quiet');
    assert.equal(wakeCalls, 0, 'bye_quiet 期间应 0 Token 本地短路，绝不唤醒 LLM');

    // Case B: 猫的记忆中有一条已到期的承诺 -> 自动穿透 bye_quiet 唤醒模型，并在发送成功后走完 Outbox delivered + 核销约定
    const pAdded = mem.addPromise({
      scope: ownerKey,
      actor: 'bot',
      content: '提醒主人把烤箱关掉',
      dueAt: Date.now() - 30_000,
    });
    assert.ok(pAdded?.id > 0);

    const dueRes = scheduler.runOwnerProactiveCheckNowV2(ownerKey);
    assert.equal(dueRes.triggered, true, '到期约定应穿透 bye_quiet 准时唤醒');
    assert.equal(wakeCalls, 1);

    // 模拟模型实际发出了主动提醒消息
    scheduler.onOwnerPrivateSentV2(ownerKey, ownerSt, ['喵～到点啦，快去把烤箱关掉别烤焦了！']);
    const dueAfterSend = mem.listDuePromises({ scope: ownerKey, nowMs: Date.now() });
    assert.equal(dueAfterSend.length, 0, '主动提醒实际送达后应自动标记约定已提醒，避免重复骚扰');

    const status = scheduler.getOwnerProactiveStatusV2();
    assert.equal(status.ok, true);
    assert.ok(status.receptivity && typeof status.receptivity.score === 'number');
    assert.ok(status.thoughtOutbox.some((t) => t.status === 'delivered'), 'Outbox 应完整记录 delivered 终态');

    // 沉睡记忆拾起兜底测试
    const daytimeNowTs = Date.parse('2026-06-15T07:00:00Z');
    const dormantEv = classifyOwnerProactiveEvent({
      nowTs: daytimeNowTs,
      lastChatTime: daytimeNowTs - 150 * 60_000,
      lastOwnerAt: daytimeNowTs - 150 * 60_000,
      dormantFact: { id: 9, content: '主人之前买了一台复古胶片相机一直没洗胶卷' },
    });
    assert.ok(dormantEv.category === 'memory_echo' || dormantEv.summary.includes('胶片相机') || dormantEv.category === 'long_absence_miss');
    const promptTxt = buildOwnerProactivePrompt({
      sessionKey: ownerKey,
      nowTs: Date.now(),
      lastChatTime: Date.now() - 150 * 60_000,
      proactiveEvent: dormantEv,
      transientUserState: extractTransientUserState('刚在地铁上准备回家', Date.now()),
    });
    assert.ok(promptTxt.includes('严禁出现任何道德绑架或索取式幽怨话术'));
    assert.ok(promptTxt.includes('通勤路上'));

    scheduler.clearOwnerProactiveTimerOnly(ownerSt);
    scheduler.clearOwnerAlarmTimers(ownerSt);
    mem.close();
    console.log('✅ Suite 4 passed: ThoughtOutbox 五态流转、0-Token 调度短路与到期约定自动核销');
  }

  // ─────────────────────────────── Suite 5: cleanProactiveText 反道德绑架清洗与情绪打字节律缩放
  {
    const dirty = cleanProactiveText('温馨提示：你是不是把我忘了？我一直在傻傻等你回消息哦！刚看到楼下小猫在晒太阳超可爱～');
    assert.equal(dirty.strippedAiCliche, true);
    assert.equal(dirty.strippedGuiltHook, true);
    assert.equal(dirty.text, '刚看到楼下小猫在晒太阳超可爱～');

    const fastScale = computeMoodTypingScale({ valence: 55, arousal: 78, drowsiness: 0, social: 0.9 });
    const sleepyScale = computeMoodTypingScale({ valence: 8, arousal: 24, drowsiness: 0.75, social: 0.22 });
    assert.ok(fastScale < 0.9, `兴高采烈时打字节奏应轻快 (<0.9x)，实际=${fastScale}`);
    assert.ok(sleepyScale > 1.25, `犯困低精力时打字节奏应放缓 (>1.25x)，实际=${sleepyScale}`);

    // 验证 burst-and-v2-sender 在主动搭话回合自动清洗 guilt_hook，普通回合保持原样
    const sentPayloads = [];
    let proactiveTurnActive = true;
    let curTypingScale = 1.35;
    const sender = createBurstAndV2Sender({
      SEND_TIMEOUT_MS: 5000,
      getCfg: () => ({ socialV2: { kaomoji: { enabled: false }, send: { mobileAutoParagraph: true, gapBaseMs: 600, gapPerCharMs: 20, burstIntervalMinMs: 200, maxGapMs: 8000 } } }),
      getSocialV2: () => ({ conversations: new Map() }),
      getBotForKey: () => ({
        call: async (_action, params) => {
          sentPayloads.push(params.message.map((s) => s.data?.text || '').join(''));
          return { message_id: 9981 };
        },
      }),
      sendChainFor: () => Promise.resolve(),
      sendChainKey: (k) => k,
      rememberSendChain: (_k, p) => p,
      runInActiveSendChain: (_k, fn) => fn(),
      captureSendGuard: () => () => {},
      redactKnownTokensOnly: (s) => s,
      hasKnownTokenFragment: () => false,
      escapeCqText: (s) => s,
      withTimeout: (p) => p,
      lastSendFailed: new Map(),
      trySendGroupForward: async () => false,
      rememberSelfSentMessageId: () => {},
      cancelProactiveCheckV2: () => {},
      markGroupMuted: () => {},
      getTypingScale: () => curTypingScale,
      isProactiveSessionTurn: () => proactiveTurnActive,
      sleep: async () => {},
      randInt: (min) => min,
      log: () => {},
    });

    await sender.onebotSend('private', '10001', '怎么一直不理我呀？今天降温啦记得多穿件外套～', null, null, 'qq:private:10001');
    assert.equal(sentPayloads[0], '今天降温啦记得多穿件外套～', '主动搭话回合应自动剥离索取式幽怨前置句');

    proactiveTurnActive = false;
    await sender.onebotSend('private', '10001', '怎么一直不理我呀？', null, null, 'qq:private:10001');
    assert.equal(sentPayloads[1], '怎么一直不理我呀？', '普通被动聊天回合不应误删角色台词');

    const gapsSlow = sender.computeGapsV2(['第一句测试文本', '第二句'], 'byLength', undefined, undefined, {
      gapBaseMs: 600,
      gapPerCharMs: 20,
      burstIntervalMinMs: 200,
      maxGapMs: 8000,
    });
    curTypingScale = 0.82;
    const gapsFast = sender.computeGapsV2(['第一句测试文本', '第二句'], 'byLength', undefined, undefined, {
      gapBaseMs: 600,
      gapPerCharMs: 20,
      burstIntervalMinMs: 200,
      maxGapMs: 8000,
    });
    assert.ok(gapsSlow[0] > gapsFast[0], `困倦态气泡间隔 (${gapsSlow[0]}ms) 应大于亢奋态 (${gapsFast[0]}ms)`);
    console.log('✅ Suite 5 passed: cleanProactiveText 反道德绑架清洗与情绪打字节律缩放');
  }

  console.log('\n🎉 All 5 Autonomy v20 suites passed!');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
}
