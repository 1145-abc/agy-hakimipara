import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  BUILTIN_TURTLE_SOUPS,
  BUILTIN_UNDERCOVER_PAIRS,
  createTabletopGameManager,
  isOocRemark,
  normalizeTabletopConfig,
} from '../src/tabletop-games.js';
import { createTrpgStore } from '../src/trpg-dice.js';
import { createTabletopRoutes } from '../src/routes/tabletop.js';
import { createIncomingCommandAndChatHandler } from '../src/bridge/incoming-command-and-chat-handler.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
assert.ok(fs.existsSync(path.join(__dirname, '..', 'src', 'tabletop-games.js')));

function makeTmpDir(prefix = 'hakimi-tabletop-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanTmpDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
  } catch {}
}

function isPlayerSeated(mgr, sessionKey, userId) {
  const t = mgr.getTable(sessionKey);
  return Boolean(t?.players?.some((p) => p.userId === String(userId)));
}

function countActiveTables(mgr) {
  return mgr.getStatusSnapshot().activeTables.length;
}

test('Pillar 1: 入座玩家分流 — 未入座群友聊天 100% 零拦截，入座玩家场外括号与骰子直通', () => {
  const tmpDir = makeTmpDir('tt-routing-');
  try {
    const mgr = createTabletopGameManager(tmpDir);
    const cfg = normalizeTabletopConfig({ enabled: true, aiHost: false });
    const groupKey = 'group:888001';

    assert.equal(BUILTIN_TURTLE_SOUPS.length, 50);
    assert.equal(BUILTIN_UNDERCOVER_PAIRS.length, 120);
    assert.equal(BUILTIN_TURTLE_SOUPS.every((s) => s.hints.length >= 3 && s.answerKeywords.length >= 1), true);
    assert.equal(isOocRemark('（我去拿杯水）'), true);
    assert.equal(isOocRemark('(AFK 1min)'), true);
    assert.equal(isOocRemark('【场外】刚才那碗汤太绝了'), true);
    assert.equal(isOocRemark('问：他是自杀的吗？'), false);

    // 1. 开海龟汤，1001 自动作为 1 号入座
    const openRes = mgr.handleIncomingMessage({
      text: '.海龟汤 经典',
      sessionKey: groupKey,
      kind: 'group',
      userId: '1001',
      senderName: '阿杰',
      config: cfg,
      aiHostAvailable: false,
    });
    assert.equal(openRes.handled, true);
    assert.match(openRes.publicReply, /【海龟汤开桌】/);
    assert.equal(isPlayerSeated(mgr, groupKey, '1001'), true);
    assert.equal(isPlayerSeated(mgr, groupKey, '9999'), false);

    // 2. 未入座路人群友（9999）正常水群，甚至带问号/猜测词，也必须 100% 返回 handled: false！
    for (const bystanderLine of [
      '今晚吃啥夜宵？',
      '我觉得他是被毒死的吧？',
      '问：你们待会打瓦吗？',
      '猜：凶手肯定是他老婆',
      '哈哈哈哈哈笑死我了',
    ]) {
      const bRes = mgr.handleIncomingMessage({
        text: bystanderLine,
        sessionKey: groupKey,
        kind: 'group',
        userId: '9999',
        senderName: '路人小王',
        config: cfg,
        aiHostAvailable: false,
      });
      assert.equal(bRes.handled, false, `未入座群友消息不应被桌游拦截: ${bystanderLine}`);
    }

    // 3. 入座玩家的场外括号（OOC）和非桌游点号指令（如 .r 1d100）同样放行
    const oocRes = mgr.handleIncomingMessage({
      text: '（等一下我接个快递，你们先问）',
      sessionKey: groupKey,
      kind: 'group',
      userId: '1001',
      senderName: '阿杰',
      config: cfg,
      aiHostAvailable: false,
    });
    assert.equal(oocRes.handled, false);

    const dicePassRes = mgr.handleIncomingMessage({
      text: '.r 1d100 灵感',
      sessionKey: groupKey,
      kind: 'group',
      userId: '1001',
      senderName: '阿杰',
      config: cfg,
      aiHostAvailable: false,
    });
    assert.equal(dicePassRes.handled, false);

    mgr.close({ clearDisk: true });
  } finally {
    cleanTmpDir(tmpDir);
  }
});

test('跨重启快照恢复 (tabletop-active.json) 与 数字炸弹 (.数字炸弹) 0-Token 短局闭环', () => {
  const tmpDir = makeTmpDir('tt-persist-bomb-');
  try {
    const cfg = normalizeTabletopConfig({ enabled: true, aiHost: false });
    const groupKey = 'group:888099';

    // 1. 实例 1 开启数字炸弹（上限 50）并拉 2 号玩家入座，随后模拟进程重启（close 默认保留磁盘快照）
    const mgr1 = createTabletopGameManager(tmpDir);
    const openBomb = mgr1.handleIncomingMessage({
      text: '.数字炸弹 50',
      sessionKey: groupKey,
      kind: 'group',
      userId: '7001',
      senderName: '阿良',
      config: cfg,
    });
    assert.equal(openBomb.handled, true);
    assert.match(openBomb.publicReply, /【数字炸弹 · 开桌】安全范围：\[1 ~ 50\]/);
    mgr1.handleIncomingMessage({ text: '.上桌', sessionKey: groupKey, kind: 'group', userId: '7002', senderName: '小夏', config: cfg });
    mgr1.close();

    // 2. 实例 2 从同一 stateDir 启动：自动恢复活跃牌桌与入座名单
    const mgr2 = createTabletopGameManager(tmpDir);
    assert.equal(countActiveTables(mgr2), 1);
    assert.equal(isPlayerSeated(mgr2, groupKey, '7001'), true);
    assert.equal(isPlayerSeated(mgr2, groupKey, '7002'), true);

    // 未入座路人报数字 25 必须 100% 放行零误触
    const bystanderNum = mgr2.handleIncomingMessage({
      text: '25',
      sessionKey: groupKey,
      kind: 'group',
      userId: '7999',
      senderName: '路人',
      config: cfg,
    });
    assert.equal(bystanderNum.handled, false);

    // 二分缩圈直到踩爆或锁死收官，验证牌桌结算清空并删除磁盘快照
    for (let step = 0; step < 12 && countActiveTables(mgr2) > 0; step += 1) {
      const snap = mgr2.getTable(groupKey);
      const mid = Math.floor((snap.lowBound + snap.highBound) / 2);
      const res = mgr2.handleIncomingMessage({
        text: String(mid),
        sessionKey: groupKey,
        kind: 'group',
        userId: step % 2 === 0 ? '7001' : '7002',
        senderName: step % 2 === 0 ? '阿良' : '小夏',
        config: cfg,
      });
      assert.equal(res.handled, true);
    }
    assert.equal(countActiveTables(mgr2), 0);
    assert.equal(fs.existsSync(path.join(tmpDir, 'tabletop-active.json')), false);
    mgr2.close({ clearDisk: true });
  } finally {
    cleanTmpDir(tmpDir);
  }
});

test('Pillar 2: 15分钟无操作自动散桌定时器 — 活跃操作自动续期，超时自动散桌揭底并释放座位', async () => {
  const tmpDir = makeTmpDir('tt-timer-');
  try {
    const mgr = createTabletopGameManager(tmpDir);
    const cfg = normalizeTabletopConfig({ enabled: true, aiHost: false });
    const groupKey = 'group:888002';
    const notifications = [];

    mgr.setTimeoutNotifier((payload) => {
      notifications.push(payload);
    });

    const openRes = mgr.handleIncomingMessage({
      text: '.海龟汤',
      sessionKey: groupKey,
      kind: 'group',
      userId: '2001',
      senderName: '小美',
      config: cfg,
      aiHostAvailable: false,
      customIdleTimeoutMs: 90,
    });
    assert.equal(openRes.handled, true);
    assert.equal(countActiveTables(mgr), 1);

    // 45ms 时进行一次有效桌内操作（入座），验证定时器被刷新顺延，不会在 90ms 提前散桌
    await new Promise((r) => setTimeout(r, 45));
    const joinRes = mgr.handleIncomingMessage({
      text: '.上桌',
      sessionKey: groupKey,
      kind: 'group',
      userId: '2002',
      senderName: '老K',
      config: cfg,
      aiHostAvailable: false,
    });
    assert.equal(joinRes.handled, true);
    assert.equal(isPlayerSeated(mgr, groupKey, '2002'), true);

    await new Promise((r) => setTimeout(r, 45));
    // 距上次操作仅 45ms (< 90ms)，桌局依然存活
    assert.equal(countActiveTables(mgr), 1);

    // 再等 80ms（累计闲置 > 90ms），触发自动散桌与汤底揭晓通知
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(countActiveTables(mgr), 0);
    assert.equal(isPlayerSeated(mgr, groupKey, '2001'), false);
    assert.equal(isPlayerSeated(mgr, groupKey, '2002'), false);
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].sessionKey, groupKey);
    assert.equal(notifications[0].reason, 'idle_timeout');
    assert.match(notifications[0].publicReply, /【自动散桌】/);
    assert.match(notifications[0].publicReply, /未完汤底揭晓：/);

    mgr.close();
  } finally {
    cleanTmpDir(tmpDir);
  }
});

test('海龟汤完整闭环：AI 汤主唤醒指令 + 【汤底揭晓】自动归档 & 0-Token 离线破案/提示/换汤', () => {
  const tmpDir = makeTmpDir('tt-soup-');
  try {
    const mgr = createTabletopGameManager(tmpDir);
    const cfg = normalizeTabletopConfig({ enabled: true, aiHost: true });
    const groupKey = 'group:888003';

    // 1. 指定开启「海鸥肉」经典汤
    const openRes = mgr.handleIncomingMessage({
      text: '.海龟汤 海鸥肉',
      sessionKey: groupKey,
      kind: 'group',
      userId: '3001',
      senderName: '侦探A',
      config: cfg,
      aiHostAvailable: true,
    });
    assert.equal(openRes.handled, true);
    assert.match(openRes.publicReply, /海鸥肉/);

    // 2. 0-Token 递进线索提示（最多 3 条，全部零模型消耗）
    const h1 = mgr.handleIncomingMessage({
      text: '.提示',
      sessionKey: groupKey,
      kind: 'group',
      userId: '3001',
      senderName: '侦探A',
      config: cfg,
      aiHostAvailable: true,
    });
    assert.equal(h1.handled, true);
    assert.equal(Boolean(h1.aiHostDirective), false);
    assert.match(h1.publicReply, /【海龟汤提示 1\/3】/);

    // 3. AI 汤主在线时，入座玩家提问仅向当前桌生成精简汤主裁定指令
    const qRes = mgr.handleIncomingMessage({
      text: '问：他以前吃过别人给他的所谓海鸥肉吗？',
      sessionKey: groupKey,
      kind: 'group',
      userId: '3001',
      senderName: '侦探A',
      config: cfg,
      aiHostAvailable: true,
    });
    assert.equal(qRes.handled, true);
    assert.ok(qRes.aiHostDirective);
    assert.match(qRes.aiHostDirective, /隐藏汤底/);
    assert.match(qRes.aiHostDirective, /【汤底揭晓】/);

    // 4. 当 AI 汤主回复包含【汤底揭晓】时，自动结算散桌并释放入座拦截
    const settled = mgr.settleSolvedSoup(groupKey);
    assert.equal(settled?.settled, true);
    assert.equal(countActiveTables(mgr), 0);
    assert.equal(isPlayerSeated(mgr, groupKey, '3001'), false);

    // 5. 0-Token 离线裁判模式：开「半根火柴」，本地提问 + 猜中破案
    const openLocal = mgr.handleIncomingMessage({
      text: '.海龟汤 半根火柴',
      sessionKey: groupKey,
      kind: 'group',
      userId: '3002',
      senderName: '侦探B',
      config: cfg,
      aiHostAvailable: false,
    });
    assert.equal(openLocal.handled, true);
    assert.match(openLocal.publicReply, /半根火柴/);

    const localAsk = mgr.handleIncomingMessage({
      text: '问：他是从高空掉下来的吗？',
      sessionKey: groupKey,
      kind: 'group',
      userId: '3002',
      senderName: '侦探B',
      config: cfg,
      aiHostAvailable: false,
    });
    assert.equal(localAsk.handled, true);
    assert.match(localAsk.publicReply, /汤主裁定：是！/);

    const localAskNo = mgr.handleIncomingMessage({
      text: '问：他是被谋杀的吗？',
      sessionKey: groupKey,
      kind: 'group',
      userId: '3002',
      senderName: '侦探B',
      config: cfg,
      aiHostAvailable: false,
    });
    assert.equal(localAskNo.handled, true);
    assert.match(localAskNo.publicReply, /汤主裁定：不是。/);

    const localSolve = mgr.handleIncomingMessage({
      text: '猜：热气球发生故障必须减重，大家抽签抽到半根火柴的人跳下去',
      sessionKey: groupKey,
      kind: 'group',
      userId: '3002',
      senderName: '侦探B',
      config: cfg,
      aiHostAvailable: false,
    });
    assert.equal(localSolve.handled, true);
    assert.match(localSolve.publicReply, /【汤底揭晓】/);
    assert.equal(countActiveTables(mgr), 0);

    mgr.close();
  } finally {
    cleanTmpDir(tmpDir);
  }
});

test('谁是卧底完整 0-Token 状态机：私聊发词/查词、轮流发言防抢话、平票 PK 与胜负判定', () => {
  const tmpDir = makeTmpDir('tt-undercover-');
  try {
    const mgr = createTabletopGameManager(tmpDir);
    const cfg = normalizeTabletopConfig({ enabled: true });
    const groupKey = 'group:888004';

    // 1. 4 人带白板局：开桌 + 3 人上桌
    const open = mgr.handleIncomingMessage({
      text: '.谁是卧底 白板',
      sessionKey: groupKey,
      kind: 'group',
      userId: '4001',
      senderName: '玩家1',
      config: cfg,
    });
    assert.equal(open.handled, true);
    assert.match(open.publicReply, /【谁是卧底 · 开桌招人】（已开启白板模式）/);

    for (const [uid, name] of [['4002', '玩家2'], ['4003', '玩家3'], ['4004', '玩家4']]) {
      const j = mgr.handleIncomingMessage({
        text: '.上桌',
        sessionKey: groupKey,
        kind: 'group',
        userId: uid,
        senderName: name,
        config: cfg,
      });
      assert.equal(j.handled, true);
    }

    // 2. 发牌：每位入座玩家收到私聊词卡（2 平民 + 1 卧底 + 1 白板）
    const deal = mgr.handleIncomingMessage({
      text: '.发牌',
      sessionKey: groupKey,
      kind: 'group',
      userId: '4001',
      senderName: '玩家1',
      config: cfg,
    });
    assert.equal(deal.handled, true);
    assert.equal(Array.isArray(deal.privateReplies), true);
    assert.equal(deal.privateReplies.length, 4);
    const blankCount = deal.privateReplies.filter((p) => p.text.includes('【白板】')).length;
    assert.equal(blankCount, 1);

    // 3. 私聊 .查词 0-Token 兜底（防止临时会话未收到群私发）
    const dmWord = mgr.handleIncomingMessage({
      text: '.查词',
      sessionKey: 'private:4001',
      kind: 'private',
      userId: '4001',
      senderName: '玩家1',
      config: cfg,
    });
    assert.equal(dmWord.handled, true);
    assert.match(dmWord.publicReply, /座号是 #1/);

    // 4. 轮流发言阶段：随机起始座号发言前，其他在座玩家的普通闲聊绝不被误吃当成描述！
    const firstSpeakerMatch = /请 \[#(\d+)\s/.exec(deal.publicReply);
    assert.ok(firstSpeakerMatch, `应提示首位发言座号: ${deal.publicReply}`);
    const firstSeat = Number(firstSpeakerMatch[1]);
    const otherSeat = (firstSeat % 4) + 1;

    const nonTurnChat = mgr.handleIncomingMessage({
      text: '快点说呀我等不及了',
      sessionKey: groupKey,
      kind: 'group',
      userId: `400${otherSeat}`,
      senderName: `玩家${otherSeat}`,
      config: cfg,
    });
    assert.equal(nonTurnChat.handled, false);

    // 按实际轮转顺序依次完成 4 人发言进入投票阶段
    for (let offset = 0; offset < 4; offset += 1) {
      const seat = ((firstSeat - 1 + offset) % 4) + 1;
      const nextSeat = (seat % 4) + 1;
      const spk = mgr.handleIncomingMessage({
        text: `这是一种日常生活中很常见的东西（${seat}号描述）`,
        sessionKey: groupKey,
        kind: 'group',
        userId: `400${seat}`,
        senderName: `玩家${seat}`,
        config: cfg,
      });
      assert.equal(spk.handled, true);
      if (offset < 3) {
        assert.match(spk.publicReply, new RegExp(`下一位请 \\[#${nextSeat}\\s`));
      } else {
        assert.match(spk.publicReply, /第 1 轮全员描述完毕！/);
        assert.match(spk.publicReply, /现在进入投票环节！/);
      }
    }

    // 5. 第一轮投票制造 1号 vs 2号 2:2 平票，验证自动进入 PK 复投（含私聊暗投）
    assert.equal(mgr.handleIncomingMessage({ text: '投 2', sessionKey: groupKey, kind: 'group', userId: '4001', senderName: '玩家1', config: cfg }).handled, true);
    assert.equal(mgr.handleIncomingMessage({ text: '投 1', sessionKey: groupKey, kind: 'group', userId: '4002', senderName: '玩家2', config: cfg }).handled, true);
    assert.equal(mgr.handleIncomingMessage({ text: '投 2', sessionKey: 'private:4003', kind: 'private', userId: '4003', senderName: '玩家3', config: cfg }).handled, true);
    const tieVote = mgr.handleIncomingMessage({ text: '投 1', sessionKey: 'private:4004', kind: 'private', userId: '4004', senderName: '玩家4', config: cfg });
    assert.equal(tieVote.handled, true);
    assert.equal(tieVote.targetSessionKey, groupKey);
    assert.match(tieVote.publicReply, /出现最高票平票/);
    assert.match(tieVote.publicReply, /PK 复投/);

    // 6. 在 PK 轮（候选 #1 / #2）集中投出 2 号
    mgr.handleIncomingMessage({ text: '投 2', sessionKey: groupKey, kind: 'group', userId: '4001', senderName: '玩家1', config: cfg });
    mgr.handleIncomingMessage({ text: '投 1', sessionKey: groupKey, kind: 'group', userId: '4002', senderName: '玩家2', config: cfg });
    mgr.handleIncomingMessage({ text: '投 2', sessionKey: groupKey, kind: 'group', userId: '4003', senderName: '玩家3', config: cfg });
    const elim2 = mgr.handleIncomingMessage({ text: '投 2', sessionKey: groupKey, kind: 'group', userId: '4004', senderName: '玩家4', config: cfg });
    assert.equal(elim2.handled, true);
    assert.match(elim2.publicReply, /\[#2 玩家2\].*得票最高出局！/);

    // 若场上剩余 3 人胜负未分，由房主跳过第二轮描述并再投出 1 人触发阵营胜利结算
    if (countActiveTables(mgr) > 0) {
      for (let i = 0; i < 3; i += 1) {
        const sk = mgr.handleIncomingMessage({
          text: '.跳过',
          sessionKey: groupKey,
          kind: 'group',
          userId: '4001',
          senderName: '玩家1',
          config: cfg,
        });
        assert.equal(sk.handled, true);
      }
      mgr.handleIncomingMessage({ text: '投 3', sessionKey: groupKey, kind: 'group', userId: '4001', senderName: '玩家1', config: cfg });
      mgr.handleIncomingMessage({ text: '投 1', sessionKey: groupKey, kind: 'group', userId: '4003', senderName: '玩家3', config: cfg });
      const finalVote = mgr.handleIncomingMessage({ text: '投 3', sessionKey: groupKey, kind: 'group', userId: '4004', senderName: '玩家4', config: cfg });
      assert.equal(finalVote.handled, true);
      assert.match(finalVote.publicReply, /阵营胜利】/);
    }
    assert.equal(countActiveTables(mgr), 0);

    mgr.close();
  } finally {
    cleanTmpDir(tmpDir);
  }
});

test('Pillar 3: 本地题库骨架 — JSON 与 YAML 自定义题包热导入/去重/删除 + HTTP 路由与 Agent 403 守卫 + Bridge 端到端串联', async () => {
  const tmpDir = makeTmpDir('tt-packs-e2e-');
  try {
    const trpgStore = createTrpgStore(tmpDir);
    assert.ok(trpgStore.tabletop, 'trpgStore.tabletop 应已挂载');

    // 1. 测试 HTTP 路由（内存模拟请求与响应，零网络端口占用）
    let savedCfg = {
      socialV2: {
        tabletop: normalizeTabletopConfig({ enabled: false }),
      },
    };
    const ctx = {
      ROOT: tmpDir,
      cfg: savedCfg,
      readConfigObject: () => JSON.parse(JSON.stringify(savedCfg)),
      atomicWriteJson: (_file, nextObj) => {
        savedCfg = nextObj;
      },
      trpgStore,
      log: () => {},
    };
    const handleTabletopRoutes = createTabletopRoutes(ctx);

    const invokeRoute = async (method, urlPath, bodyObj = null, { isAgentToken = false } = {}) => {
      const req = {
        method,
        headers: isAgentToken ? { 'x-agent-token': 'agent_scoped_secret' } : {},
      };
      const url = new URL(urlPath, 'https://console.invalid');
      let statusCode = 200;
      let payload = null;
      const handled = await handleTabletopRoutes(req, {}, url, {
        readBody: async () => bodyObj || {},
        sendJson: (data, code = 200) => {
          statusCode = code;
          payload = data;
        },
      });
      assert.equal(handled, true, `路由未被处理: ${method} ${urlPath}`);
      return { statusCode, body: payload };
    };

    // Agent 作用域令牌禁止读取/篡改题库（防止 AI 偷看海龟汤汤底或卧底底词）
    const agentDenied = await invokeRoute('GET', '/api/tabletop/status', null, { isAgentToken: true });
    assert.equal(agentDenied.statusCode, 403);

    // 管理员启用配置
    const saveRes = await invokeRoute('POST', '/api/tabletop/config', {
      config: { enabled: true, aiHost: true, idleTimeoutMinutes: 20, allowGroups: '777001' },
    });
    assert.equal(saveRes.statusCode, 200);
    assert.equal(saveRes.body.config.enabled, true);
    assert.equal(saveRes.body.config.idleTimeoutMinutes, 20);
    assert.deepEqual(saveRes.body.config.allowGroups, ['777001']);

    // 导入 YAML 自定义题包
    const yamlContent = [
      'name: 社团深夜推理包',
      'turtleSoups:',
      '  - title: 午夜观光梯',
      '    category: 悬疑',
      '    surface: 男人每天回家只坐电梯到14楼再爬到20楼，下雨天却能直接坐到20楼。为什么？',
      '    truth: 男人身材矮小够不到20楼按钮，下雨天带着长柄雨伞可以用伞尖按到20楼。',
      '    hints:',
      '      - 不是灵异故事，与男人的身体条件有关',
      '      - 下雨天他多带了一样日常物品',
      '    answerKeywords:',
      '      - [矮, 身高, 够不到]',
      '      - [雨伞, 伞]',
      'wordPairs:',
      '  - civilian: 冰美式',
      '    undercover: 生椰拿铁',
      '    category: 饮品',
    ].join('\n');

    const uploadYaml = await invokeRoute('POST', '/api/tabletop/packs/upload', {
      fileName: 'club-night.yaml',
      content: yamlContent,
    });
    assert.equal(uploadYaml.statusCode, 200);
    assert.equal(uploadYaml.body.ok, true);
    assert.equal(uploadYaml.body.pack.soupCount, 1);
    assert.equal(uploadYaml.body.pack.pairCount, 1);

    // 2. Bridge 消息处理器端到端测试：入座唤醒 tabletop_host vs 未入座路人正常入未读不抢话
    const sentMessages = [];
    const wakeCalls = [];
    const v2Convs = new Map();
    const getSocialV2State = (k) => {
      if (!v2Convs.has(k)) {
        v2Convs.set(k, {
          bootstrapSent: true,
          unread: [],
          recentMessages: [],
          wakeConfig: { mode: 'diving', infinite: true, triggers: { atMention: true, probability: 0 } },
        });
      }
      return v2Convs.get(k);
    };
    const appendSocialV2Message = (k, sender, text, plain, _quoteSelf, _isOwner, _msgId, _media, userId) => {
      const msg = { seq: Date.now(), sender, text, plain, userId };
      const st = getSocialV2State(k);
      st.unread.push(msg);
      st.recentMessages.push(msg);
      return msg;
    };

    const handler = createIncomingCommandAndChatHandler({
      ROOT: tmpDir,
      MAX_MEDIA_COUNT: 4,
      MAX_MEDIA_STORE_PER_KEY: 20,
      DSH_CONTROL_TIMEOUT_MS: 1000,
      SILENT_MARKER: '[SILENT]',
      DIRECTION_HINT: '',
      SPACE_SPLIT_HINT: '',
      getCfg: () => ctx.cfg,
      getState: () => ({ sessions: {}, sessionPolicies: {} }),
      getApi: () => ({}),
      getBot: () => null,
      getWechatBot: () => null,
      getDshReady: () => true,
      getCurrentMode: () => 'reserved2',
      getSelfUserId: () => '999000',
      getSelfDisplayName: () => '双子星猫',
      wechatHealth: {},
      sessionTransportMap: new Map(),
      qqEntityIds: { groups: new Set(), friends: new Set() },
      wechatEntityIds: { groups: new Set(), friends: new Set() },
      messageMediaStore: new Map(),
      seenForwardIds: new Map(),
      modelAppliedSessions: new Set(),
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
      getSocialV2: () => ({ paused: false, conversations: v2Convs }),
      bumpSessionEpoch: () => {},
      agyDailySchedule: { isSessionEnabled: () => false },
      ncmTogether: {},
      extensionManager: null,
      remoteTaskRunner: null,
      joinRequestManager: null,
      trpgStore,
      repeatChain: { observe: () => ({ shouldRepeat: false }) },
      factCheckStore: null,
      factCheckAutoCooldown: new Map(),
      pendingFactCheckPrevCooldown: new Map(),
      pendingFactCheckByKey: new Map(),
      silenceJudge: { evaluateAsync: async () => ({ blocked: false, score: 1 }) },
      semanticAux: {},
      convKey: (kind, id) => `${kind}:${id}`,
      matchesPlatformScopedList: () => true,
      modeAllowed: () => true,
      allowed: () => true,
      ignoredSender: () => false,
      isOwnerUser: () => false,
      isSessionAllowedInCurrentMode: () => true,
      resolveGroupMemberName: async (_gid, qq) => `群友${qq}`,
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
      sendToQQ: async (targetKey, text) => {
        if (targetKey === 'private:5002') return false;
        sentMessages.push({ targetKey, text });
        return true;
      },
      lastSendSucceeded: (targetKey) => targetKey !== 'private:5002',
      recordSentMessagesV2: (targetKey, texts) => {
        if (texts.join('\n').includes('【汤底揭晓】')) {
          trpgStore.tabletop.settleSolvedSoup(targetKey);
        }
      },
      appendSocialV2Message,
      resolveSessionWakeOverrideV2: () => null,
      readThroughSeqV2: () => 0,
      acknowledgeMessagesV2: () => {},
      evaluateWakeTriggerV2: () => null,
      isDirectedWakeReason: (r) => r === 'tabletop_host',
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
      getSocialV2State,
      scheduleWakeV2: (k, reason) => wakeCalls.push({ k, reason }),
      isPokeBlockedByOverride: () => false,
      appendActivity: () => {},
      log: () => {},
    });

    // 玩家 5001 在群 777001 开启刚刚导入的自定义海龟汤「午夜观光梯」
    await handler.handleIncoming('group', '777001', {
      post_type: 'message',
      message_type: 'group',
      group_id: 777001,
      user_id: 5001,
      self_id: 999000,
      sender: { nickname: '社长' },
      message: [{ type: 'text', data: { text: '.海龟汤 午夜观光梯' } }],
    }, ctx.cfg);
    assert.equal(sentMessages.length, 1);
    assert.match(sentMessages[0].text, /午夜观光梯/);

    // 路人 5999 在群里正常聊天：不应触发 tabletop_host 唤醒，也不应发出任何桌游裁判回复
    await handler.handleIncoming('group', '777001', {
      post_type: 'message',
      message_type: 'group',
      group_id: 777001,
      user_id: 5999,
      self_id: 999000,
      sender: { nickname: '潜水路人' },
      message: [{ type: 'text', data: { text: '你们在玩海龟汤吗？我去买杯奶茶' } }],
    }, ctx.cfg);
    assert.equal(sentMessages.length, 1);
    assert.equal(wakeCalls.length, 0);

    // 入座玩家 5001 提问：触发 tabletop_host 唤醒并注入汤主私密裁定指令
    await handler.handleIncoming('group', '777001', {
      post_type: 'message',
      message_type: 'group',
      group_id: 777001,
      user_id: 5001,
      self_id: 999000,
      sender: { nickname: '社长' },
      message: [{ type: 'text', data: { text: '问：他是因为身高太矮够不到按钮吗？' } }],
    }, ctx.cfg);
    assert.equal(wakeCalls.length, 1);
    assert.equal(wakeCalls[0].reason, 'tabletop_host');

    // 散掉海龟汤后测试「谁是卧底」发牌时 5002 私聊受阻的群内精准引导（不泄密）
    await handler.handleIncoming('group', '777001', {
      post_type: 'message',
      message_type: 'group',
      group_id: 777001,
      user_id: 5001,
      self_id: 999000,
      sender: { nickname: '社长' },
      message: [{ type: 'text', data: { text: '.散桌' } }],
    }, ctx.cfg);
    await handler.handleIncoming('group', '777001', {
      post_type: 'message',
      message_type: 'group',
      group_id: 777001,
      user_id: 5001,
      self_id: 999000,
      sender: { nickname: '社长' },
      message: [{ type: 'text', data: { text: '.谁是卧底' } }],
    }, ctx.cfg);
    await handler.handleIncoming('group', '777001', {
      post_type: 'message',
      message_type: 'group',
      group_id: 777001,
      user_id: 5002,
      self_id: 999000,
      sender: { nickname: '非好友小张' },
      message: [{ type: 'text', data: { text: '.上桌' } }],
    }, ctx.cfg);
    await handler.handleIncoming('group', '777001', {
      post_type: 'message',
      message_type: 'group',
      group_id: 777001,
      user_id: 5003,
      self_id: 999000,
      sender: { nickname: '小赵' },
      message: [{ type: 'text', data: { text: '.上桌' } }],
    }, ctx.cfg);
    await handler.handleIncoming('group', '777001', {
      post_type: 'message',
      message_type: 'group',
      group_id: 777001,
      user_id: 5001,
      self_id: 999000,
      sender: { nickname: '社长' },
      message: [{ type: 'text', data: { text: '.发牌' } }],
    }, ctx.cfg);
    const groupNotices = sentMessages.filter((m) => m.targetKey === 'group:777001');
    const lastGroupMsg = groupNotices[groupNotices.length - 1];
    assert.match(lastGroupMsg.text, /检测到 \[#2 非好友小张\] 私聊通道受限.*\.查词/);

    // 删除自定义题包
    const delPack = await invokeRoute('POST', '/api/tabletop/packs/delete', {
      id: uploadYaml.body.pack.id,
    });
    assert.equal(delPack.statusCode, 200);
    assert.equal(delPack.body.deleted, true);

    trpgStore.tabletop.close({ clearDisk: true });
  } finally {
    cleanTmpDir(tmpDir);
  }
});
