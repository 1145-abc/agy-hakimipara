import { fileURLToPath as __shimFileUrl } from 'node:url';
import { dirname as __shimDir, resolve as __shimResolve } from 'node:path';
import { installSplitSourceTestShim as __installSplitShim } from './helpers/split-source-test-shim.mjs';
__installSplitShim(__shimResolve(__shimDir(__shimFileUrl(import.meta.url)), '..'));
import { assembleConsoleTemplate } from '../src/console-template-assembler.js';
/**
 * Batch 4 端到端专项测试：v20 全套能力前端页面与管理路由闭环验证
 * (scripts/test-v20-frontend-batch4.mjs)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import { createMemoryV2Routes } from '../src/routes/memory-v2.js';

const ROOT = path.resolve(import.meta.dirname, '..');

async function callRoute(handler, method, urlStr, bodyObj = null) {
  let code = 200;
  let payload = null;
  const handled = await handler(
    { method, headers: {} },
    {},
    new URL(urlStr, 'http://localhost'),
    {
      readBody: async () => (bodyObj || {}),
      sendJson: (obj, status = 200) => {
        payload = obj;
        code = status;
      },
    },
  );
  return { handled, code, payload };
}

async function run() {
  console.log('🧪 [Batch 4] 开始执行 v20 前端页面与管理接口全链路测试...');

  // 1. 前端 DOM、视图挂载与架构红线检查
  const consoleHtml = assembleConsoleTemplate(path.join(ROOT, 'public/console.html'));
  const personaJs = fs.readFileSync(path.join(ROOT, 'public/views/persona.js'), 'utf8');
  const memoryJs = (fs.readFileSync(path.join(ROOT, 'public/views/memory.js'), 'utf8') + '\n' + fs.readFileSync(path.join(ROOT, 'public/views/memory-starmap.js'), 'utf8'));
  const memoryAuditJs = fs.readFileSync(path.join(ROOT, 'public/views/memory-audit-wiki.js'), 'utf8');
  const socialV2Js = fs.readFileSync(path.join(ROOT, 'public/views/social-v2.js'), 'utf8');
  const slangJs = fs.readFileSync(path.join(ROOT, 'public/views/slang-security.js'), 'utf8');
  const compCss = fs.readFileSync(path.join(ROOT, 'public/styles/components.css'), 'utf8');
  const bridgeLines = fs.readFileSync(path.join(ROOT, 'src/bridge.js'), 'utf8').split('\n').length;
  const lgCssLines = fs.readFileSync(path.join(ROOT, 'public/styles/liquid-glass.css'), 'utf8').split('\n').length;

  assert.ok(bridgeLines <= 2000, `src/bridge.js 行数必须 < 2000，当前 ${bridgeLines}`);
  assert.ok(lgCssLines <= 9000, `liquid-glass.css 行数必须 <= 9000，当前 ${lgCssLines}`);

  for (const id of [
    'roleImportCardBtn',
    'roleImportCardInput',
    'roleLorebookDetails',
    'roleLorebookList',
    'loreAddEntryBtn',
    'memTabV20',
    'memPaneV20',
    'memV20DaysList',
    'memV20PromisesList',
    'memV20SelfFactsList',
    'memV20WgEdgesList',
    'v2OpAutonomyV20Strip',
    'v2OpGateBadge',
    'v2OpReceptivityBadge',
    'v2OpSocialEnergyBar',
  ]) {
    assert.ok(consoleHtml.includes(`id="${id}"`), `console.html 应包含前端挂载节点 #${id}`);
  }

  assert.ok(personaJs.includes('/api/roles/import-card') && personaJs.includes('/api/roles/lorebook'), 'persona.js 应接入角色卡导入与世界书接口');
  assert.ok(memoryJs.includes("v20: 'memPaneV20'"), 'memory.js 应注册约定与纪念子页签');
  assert.ok(memoryAuditJs.includes('/api/memory-v2/v20-hub') && memoryAuditJs.includes('/api/memory-v2/word-graph-rebuild'), 'memory-audit-wiki.js 应接入 v20-hub 四大面板接口');
  assert.ok(socialV2Js.includes('v2OpGateBadge') && socialV2Js.includes('v2OpReceptivityBadge'), 'social-v2.js 应渲染 0-Token 本地门卫与买账度指标');
  assert.ok(slangJs.includes('冷场降权'), 'slang-security.js 应展示黑话接梗反馈与冷场降权徽章');
  assert.ok(compCss.includes('.v20-hub-grid') && !/(?<![-\w])dashed(?![-\w])/.test(compCss.slice(-1500)), 'components.css 新增样式应满足零静态虚线规范');
  console.log('  ✅ Suite 1 通过：四大前端页面 DOM、脚本事件挂载与架构行数红线全部就绪');

  // 2. /api/memory-v2/v20-hub 与增删核销构建接口全链路验证
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cat-v20-fe-b4-'));
  try {
    const mem = createSqliteMemoryEngine({ stateDir: tmpDir, getOwnerQq: () => '10001' });
    const nowBase = Date.now();
    const d1 = nowBase - 2 * 86_400_000;
    const d2 = nowBase - 86_400_000;
    const d3 = nowBase;
    for (const [txt, ts] of [
      ['周末去露营搭了天幕和手冲壶煮咖啡', d1],
      ['阴天搞露营用天幕配手冲壶冲耶加', d2],
      ['山谷里露营支起天幕拿手冲壶烧水', d3],
      ['晚上吃番茄牛腩面配冰可乐', d1],
      ['下午改完前端样式顺手跑了回归测试', d2],
      ['买了一箱冻干猫粮和猫砂盆除臭珠', d3],
      ['下雨在家看老电影听黑胶唱片', d3],
      ['我超喜欢吃抹茶千层蛋糕喵', d3],
    ]) {
      mem.recordEvent({
        scope: 'group:77701',
        groupId: '77701',
        userId: txt.includes('抹茶') ? '99999' : '20002',
        nickname: txt.includes('抹茶') ? '哈基米' : '小周',
        text: txt,
        isSelf: txt.includes('抹茶'),
        ts,
      });
    }

    const handler = createMemoryV2Routes({
      getCfg: () => ({ allow: { groups: ['77701'] } }),
      ROOT: tmpDir,
      readConfigObject: () => ({}),
      atomicWriteJson: () => {},
      sqliteMemory: mem,
      getMemContactsCached: async () => ({ friends: [], friendMap: new Map(), groupMap: new Map(), dismissedFriendUids: new Set() }),
      sanitizeDisplayName: (s) => String(s || '').trim(),
    });

    const addDay = await callRoute(handler, 'POST', '/api/memory-v2/special-day', {
      action: 'add',
      scope: 'private:10001',
      title: '主人的生日',
      kind: '生日',
      calendar: 'lunar',
      month: 8,
      day: 15,
    });
    assert.equal(addDay.code, 200);
    assert.equal(addDay.payload?.ok, true);

    const addProm = await callRoute(handler, 'POST', '/api/memory-v2/promise', {
      action: 'add',
      scope: 'private:10001',
      actor: 'bot',
      content: '明早八点叫你起床背单词',
      dueMin: 30,
    });
    assert.equal(addProm.code, 200);
    assert.equal(addProm.payload?.ok, true);

    const rebuildWg = await callRoute(handler, 'POST', '/api/memory-v2/word-graph-rebuild', {
      scope: 'group:77701',
      wgQuery: '周末去露营带什么',
    });
    assert.equal(rebuildWg.code, 200);
    assert.ok(rebuildWg.payload?.wordGraph?.edgeCount > 0, '手动构建词图应返回跨天关联边');
    assert.ok(
      rebuildWg.payload?.wordGraph?.expanded?.some((x) => x.word.includes('天幕') || x.word.includes('手冲')),
      '前端实测二跳联想应返回天幕/手冲',
    );

    const hub = await callRoute(handler, 'GET', '/api/memory-v2/v20-hub?wgScope=group:77701&wgQuery=%E9%9C%B2%E8%90%A5');
    assert.equal(hub.code, 200);
    assert.ok(hub.payload?.todayLunar.includes('农历'), 'v20-hub 应返回今日东八区农历');
    assert.equal(hub.payload?.specialDays?.length, 1);
    assert.ok(hub.payload?.specialDays[0].dateLabel.includes('农历八月十五'));
    assert.equal(hub.payload?.promises?.length, 1);
    assert.ok(hub.payload?.selfFacts?.length >= 1);

    const compProm = await callRoute(handler, 'POST', '/api/memory-v2/promise', {
      action: 'complete',
      id: addProm.payload.id,
    });
    assert.equal(compProm.payload?.ok, true);

    const delDay = await callRoute(handler, 'POST', '/api/memory-v2/special-day', {
      action: 'delete',
      id: addDay.payload.item.id,
    });
    assert.equal(delDay.payload?.ok, true);

    const delSf = await callRoute(handler, 'POST', '/api/memory-v2/self-fact-delete', {
      id: hub.payload.selfFacts[0].id,
    });
    assert.equal(delSf.payload?.ok, true);

    const ov = mem.getOverview();
    assert.equal(ov.counts.v20Total, 0, '全部删除/核销后 v20Total 计数应归零');
    mem.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
  }
  console.log('  ✅ Suite 2 通过：v20-hub 农历重要日子、未了约定、猫猫自述与词图二跳实测接口全闭环');
  console.log('🎉 [Batch 4] v20 前端可视化与交互闭环测试全部通过！');
}

run().catch((err) => {
  console.error('❌ [Batch 4] 测试失败:', err);
  process.exit(1);
});
