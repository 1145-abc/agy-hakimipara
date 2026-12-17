/**
 * v4.1.7 回归单测：
 * 1. 小模型与唤醒预判统一中枢：judgeDriver 三档（hybrid / llm-all / rule-only）行为、硬触发 100% 零浪费直通、总览内嵌双栏面板与记忆页向量通道解耦
 * 2. 左侧功能栏全项自定义：全部 15 个内置功能项均可自由选择隐藏（含保底至少保留 1 项防空屏）、极简纯聊预设及 normalizeUiSidebar 持久化校验
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createSilenceJudge,
  normalizeSilenceJudgeConfig,
} from '../src/silence-judge.js';
import {
  DEFAULT_UI_SIDEBAR,
  normalizeUiSidebar,
} from '../src/routes/console-admin.js';
import {
  assembleConsoleTemplate,
} from '../src/console-template-assembler.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function loadSidebarLogic() {
  const code = fs.readFileSync(path.join(ROOT, 'public', 'views', 'sidebar-nav-logic.js'), 'utf8');
  const scope = {};
  const fn = new Function('globalThis', 'window', code);
  fn(scope, scope);
  return scope.SidebarNavLogic;
}

test('Small-Model Hub: silenceJudge supports hybrid, llm-all, and rule-only while bypassing all hard triggers', async () => {
  assert.deepEqual(normalizeSilenceJudgeConfig({ mode: 'active', threshold: 0.5, judgeDriver: 'llm-all' }), {
    mode: 'active',
    threshold: 0.5,
    judgeDriver: 'llm-all',
  });
  assert.equal(normalizeSilenceJudgeConfig({ judgeDriver: 'invalid' }).judgeDriver, 'hybrid');

  // 1) Hard triggers (@ / name / pat / private) NEVER call llmJudge even in llm-all mode
  let llmCalls = 0;
  const judgeLlmAll = createSilenceJudge({ mode: 'active', threshold: 0.45, judgeDriver: 'llm-all' });
  const mockLlm = async ({ text }) => {
    llmCalls += 1;
    return { speak: text.includes('接话'), confidence: 0.9, reason: 'mock_verdict' };
  };

  const hardAt = await judgeLlmAll.evaluateAsync({
    key: 'qq:group:10001',
    reason: 'atMention',
    text: '哈哈',
    isDirect: true,
    llmJudge: mockLlm,
  });
  assert.equal(hardAt.speak, true);
  assert.equal(hardAt.bypassed, true);
  assert.equal(llmCalls, 0, 'Hard @ trigger must bypass without spending small-model tokens');

  const hardPriv = await judgeLlmAll.evaluateAsync({
    key: 'qq:private:20002',
    reason: 'private_msg',
    text: '666',
    isDirect: false,
    llmJudge: mockLlm,
  });
  assert.equal(hardPriv.speak, true);
  assert.equal(hardPriv.bypassed, true);
  assert.equal(llmCalls, 0, 'Private chat must bypass without spending small-model tokens');

  // 2) In llm-all mode, soft triggers outside gray zone (e.g. pure short noise score < 0.20) ARE sent to llmJudge
  const softNoiseOverride = await judgeLlmAll.evaluateAsync({
    key: 'qq:group:10001',
    reason: 'random_prob',
    text: '哈哈',
    isDirect: false,
    llmJudge: async () => {
      llmCalls += 1;
      return { speak: true, confidence: 0.88, reason: '气氛正好接话' };
    },
  });
  assert.equal(llmCalls, 1, 'llm-all mode sends all soft triggers to small model');
  assert.equal(softNoiseOverride.speak, true);
  assert.equal(softNoiseOverride.llmUsed, true);

  // 3) In hybrid mode, pure noise (< 0.20) is blocked at 0 Token without calling llmJudge, while gray-zone [0.20, 0.68] calls llmJudge
  let hybridLlmCalls = 0;
  const judgeHybrid = createSilenceJudge({ mode: 'active', threshold: 0.45, judgeDriver: 'hybrid' });
  const pureWater = await judgeHybrid.evaluateAsync({
    key: 'qq:group:10001',
    reason: 'random_prob',
    text: '哈哈',
    isDirect: false,
    llmJudge: async () => {
      hybridLlmCalls += 1;
      return { speak: true, confidence: 0.9 };
    },
  });
  assert.equal(pureWater.blocked, true);
  assert.equal(hybridLlmCalls, 0, 'hybrid mode blocks pure water at 0 Token without calling small model');

  const grayZoneMsg = await judgeHybrid.evaluateAsync({
    key: 'qq:group:10001',
    reason: 'random_prob',
    text: '今天中午食堂新出的咖喱饭还行',
    isDirect: false,
    llmJudge: async () => {
      hybridLlmCalls += 1;
      return { speak: false, confidence: 0.85, reason: '普通陈述无需插嘴' };
    },
  });
  assert.equal(hybridLlmCalls, 1, 'hybrid mode invokes small model in gray zone');
  assert.equal(grayZoneMsg.blocked, true);

  // 4) In rule-only mode, gray-zone message never calls llmJudge
  let ruleOnlyCalls = 0;
  const judgeRuleOnly = createSilenceJudge({ mode: 'active', threshold: 0.45, judgeDriver: 'rule-only' });
  await judgeRuleOnly.evaluateAsync({
    key: 'qq:group:10001',
    reason: 'random_prob',
    text: '今天中午食堂新出的咖喱饭还行',
    isDirect: false,
    llmJudge: async () => {
      ruleOnlyCalls += 1;
      return { speak: true, confidence: 0.95 };
    },
  });
  assert.equal(ruleOnlyCalls, 0, 'rule-only mode must never call llmJudge');
});

test('Sidebar All-Item Customizer: all 15 built-in sidebar items match console.html and every single item can be hidden', () => {
  const logic = loadSidebarLogic();
  const consoleHtml = fs.readFileSync(path.join(ROOT, 'public', 'console.html'), 'utf8');

  // Extract visible built-in nav items from #mainNav (excluding style="display:none" reference item)
  const navMatch = /<nav id="mainNav">([\s\S]*?)<\/nav>/.exec(consoleHtml);
  assert.ok(navMatch, 'console.html must contain #mainNav');
  const htmlViews = [];
  const btnRe = /<button\s+data-view="([^"]+)"([^>]*)>/g;
  let m;
  while ((m = btnRe.exec(navMatch[1])) !== null) {
    if (/display\s*:\s*none/i.test(m[2])) continue;
    htmlViews.push(m[1]);
  }
  assert.equal(htmlViews.length, 15, 'Expected 15 built-in visible sidebar items in #mainNav');

  const metaIds = logic.BUILTIN_SIDEBAR_ITEMS.map((x) => x.id);
  assert.deepEqual(metaIds, htmlViews, 'BUILTIN_SIDEBAR_ITEMS must cover all 15 built-in sidebar items in exact order');

  // Every single one of the 15 items (including overview and operations) can be individually hidden!
  for (const vid of htmlViews) {
    const sanitized = logic.sanitizeHiddenViews([vid], htmlViews);
    assert.deepEqual(sanitized, [vid], `Sidebar item "${vid}" should be freely hideable`);
    const visibleAfter = logic.filterOutHiddenViews(htmlViews, sanitized);
    assert.equal(visibleAfter.includes(vid), false);
    assert.equal(visibleAfter.length, 14);
  }

  // Hiding ALL 15 items simultaneously keeps 1 fallback page visible so console never blanks out
  const hideAllAttempt = logic.sanitizeHiddenViews(htmlViews, htmlViews);
  assert.equal(hideAllAttempt.length, 14);
  const remaining = logic.filterOutHiddenViews(htmlViews, hideAllAttempt);
  assert.deepEqual(remaining, ['overview']);

  // Minimal preset keeps core 6 chat views and hides the other 9 views
  const minimalKeep = new Set(logic.MINIMAL_SIDEBAR_VISIBLE_VIEWS);
  assert.equal(minimalKeep.size, 6);
  const minimalHidden = htmlViews.filter((id) => !minimalKeep.has(id));
  assert.equal(minimalHidden.length, 9);

  // Backend normalizeUiSidebar persists hiddenViews and disabledFeatures cleanly
  const normalized = normalizeUiSidebar({
    mode: 'list',
    hiddenViews: ['bilibili', 'douyin', 'ncm', 'overview', 'bilibili', '../bad'],
    disabledFeatures: ['bilibili', 'ncm'],
  }, DEFAULT_UI_SIDEBAR);
  assert.deepEqual(normalized.hiddenViews, ['bilibili', 'douyin', 'ncm', 'overview']);
  assert.deepEqual(normalized.disabledFeatures, ['bilibili', 'ncm']);
});

test('Assembled console HTML includes Small-Model Hub in Overview, decoupled Vector Embedding in Memory, and customizer scripts', () => {
  const assembled = assembleConsoleTemplate(path.join(ROOT, 'public', 'console.html'));
  assert.ok(assembled.includes('id="smallModelHubPanel"'), 'Overview should embed #smallModelHubPanel');
  assert.ok(assembled.includes('id="smhModelSelect"'), 'Overview should include #smhModelSelect');
  assert.ok(assembled.includes('id="smhStrategySelect"'), 'Overview should include #smhStrategySelect');
  assert.ok(assembled.includes('向量 Embedding 检索通道（可选）'), 'Memory section should be refocused on Vector Embedding');
  assert.ok(assembled.includes('/views/small-model-hub.js'), 'console.html should load small-model-hub.js');
  assert.ok(assembled.includes('/views/sidebar-customizer.js'), 'console.html should load sidebar-customizer.js');
});
