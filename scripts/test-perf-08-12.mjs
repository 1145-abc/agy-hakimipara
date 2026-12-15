#!/usr/bin/env node
/**
 * Perf 08–12 TTFB 首条回复极速优化专项回归测试 (scripts/test-perf-08-12.mjs)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifySmartMergeWaitMs,
  createUserCadenceLearner,
  resolvePrivateFastMergeWaitMs,
  resolveSmartDirectMergeWaitMs,
} from '../src/message-merge.js';
import { classifyTurnComplexity } from '../src/bridge/simple-question-budget.js';
import { createPerformanceWindow } from '../src/turn-performance.js';

test('Perf 08: 智能消息合并分级等待与用户发言节奏在线学习器', () => {
  assert.equal(classifySmartMergeWaitMs('在吗？', { baseWaitMs: 600 }), 50);
  assert.equal(classifySmartMergeWaitMs('你叫什么名字？', { baseWaitMs: 600 }), 80);
  assert.equal(classifySmartMergeWaitMs('今天过得怎么样', { baseWaitMs: 600 }), 120);
  assert.equal(classifySmartMergeWaitMs('我跟你说个事', { baseWaitMs: 600 }), 400);
  assert.ok(classifySmartMergeWaitMs('就是那个……', { baseWaitMs: 600 }) >= 600);
  assert.ok(classifySmartMergeWaitMs('看看这张图', { hasMedia: true, baseWaitMs: 600 }) >= 650);

  // 私聊与群聊 @ 接入 smartMerge 后生效，关闭时保持原兼容行为
  assert.equal(resolvePrivateFastMergeWaitMs({ lastMessageText: '在吗？', smartMerge: true }), 50);
  assert.equal(resolveSmartDirectMergeWaitMs({
    isGroup: true,
    reason: 'atMention',
    lastMessageText: '@哈基米 你叫什么名字？',
    smartMerge: true,
  }), 80);

  // 用户节奏在线学习：连发党动态延长防抢话，单句党保持极速
  const learner = createUserCadenceLearner({ maxUsers: 64 });
  learner.observe('u_burst', 1000);
  learner.observe('u_burst', 1600);
  learner.observe('u_burst', 2200);
  learner.observe('u_burst', 2800);
  assert.equal(learner.getHint('u_burst').style, 'burst');
  assert.ok(classifySmartMergeWaitMs('在吗？', { cadenceStyle: 'burst', baseWaitMs: 600 }) >= 180);

  learner.observe('u_single', 1000);
  learner.observe('u_single', 4200);
  learner.observe('u_single', 7600);
  learner.observe('u_single', 11000);
  assert.equal(learner.getHint('u_single').style, 'single');
});

test('Perf 10: 动态 Prompt 复杂度分级预算分配', () => {
  assert.equal(classifyTurnComplexity('早安！').tier, 'greeting');
  assert.equal(classifyTurnComplexity('12 + 34 等于多少？').tier, 'simple_question');
  assert.equal(classifyTurnComplexity('今天好累好委屈，抱抱').tier, 'emotional');
  assert.equal(classifyTurnComplexity('你上次答应我的约定还记得吗').tier, 'history_lookup');
  assert.equal(classifyTurnComplexity('帮我画一张赛博猫娘').tier, 'tool_request');
  assert.equal(classifyTurnComplexity('今天中午吃拉面了').tier, 'chat');
  assert.equal(classifyTurnComplexity('看图', { hasMedia: true }).tier, 'tool_request');
});

test('Perf 12 & TTFB 仪表盘: createPerformanceWindow 输出五段标准化 ttfbBreakdown', () => {
  const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p / 100))];
  const win = createPerformanceWindow(32, pct);
  win.record({
    backend: 'client-ls',
    model: 'gemini-4-hydrogen',
    fresh: false,
    content: 'text',
    chat: 'private',
    receivedAt: 1000,
    scheduledAt: 1010,
    wakeAt: 1090,
    enqueuedAt: 1120,
    slotRequestedAt: 1125,
    slotAt: 1150,
    sentAt: 1160,
    textAt: 1660,
    qqTextReadyAt: 1680,
    sendAt: 1690,
    ackAt: 1740,
    recallMs: 18,
  }, 'acknowledged');

  const snap = win.snapshot();
  assert.ok(snap.ttfbBreakdown, 'snapshot 必须输出 ttfbBreakdown 五段分解');
  assert.equal(snap.ttfbBreakdown.mergeWaitMs.p50, 80);
  assert.equal(snap.ttfbBreakdown.memoryRecallMs.p50, 18);
  assert.equal(snap.ttfbBreakdown.queueWaitMs.p50, 25);
  assert.equal(snap.ttfbBreakdown.modelFirstTokenMs.p50, 500);
  assert.equal(snap.ttfbBreakdown.sendTransportMs.p50, 50);
  assert.equal(snap.ttfbBreakdown.totalTtfbMs.p50, 740);
});
