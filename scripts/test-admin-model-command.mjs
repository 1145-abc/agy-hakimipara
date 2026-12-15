// 内置管理员 /model 斜杠指令（src/admin-model-command.js）离线回归测试（合入 PR #59 并补充裸会话 Key 覆写与关键词后缀消歧测试）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  createAdminModelCommandHandler,
  normalizeModelList,
  parseEffortInput,
  resolveTargetModel,
} from '../src/admin-model-command.js';
import { createIncomingCommandAndChatHandler } from '../src/bridge/incoming-command-and-chat-handler.js';

const SAMPLE_MODELS = [
  { id: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)', group: 'Gemini 4 Neon' },
  { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)', group: 'Gemini 4 Neon' },
  { id: 'claude-sonnet-5-5-medium', name: 'Claude Sonnet 5.5 (Medium)', group: 'Claude Sonnet' },
  { id: 'claude-sonnet-5-5-high', name: 'Claude Sonnet 5.5 (High)', group: 'Claude Sonnet' },
  { id: 'claude-opus-4', name: 'Claude Opus 4', group: 'Claude Opus' },
  { id: 'gpt-oss-120b', name: 'GPT OSS', group: 'Retired' },
];

test('parseEffortInput 支持 0-5 数字与英文强度，拒绝非法输入', () => {
  assert.equal(parseEffortInput('0'), 'none');
  assert.equal(parseEffortInput('1'), 'low');
  assert.equal(parseEffortInput('2'), 'medium');
  assert.equal(parseEffortInput('3'), 'high');
  assert.equal(parseEffortInput('4'), 'xhigh');
  assert.equal(parseEffortInput('5'), 'max');
  assert.equal(parseEffortInput('HIGH'), 'high');
  assert.equal(parseEffortInput('none'), 'none');
  assert.equal(parseEffortInput('6'), '');
  assert.equal(parseEffortInput('invalid'), '');
  assert.equal(parseEffortInput(''), '');
});

test('normalizeModelList 过滤退役 gpt-oss 模型并保留顺序', () => {
  const list = normalizeModelList(SAMPLE_MODELS);
  assert.equal(list.length, 5);
  assert.ok(list.every((m) => !m.id.includes('gpt-oss')));
});

test('resolveTargetModel 支持编号、精确匹配、唯一关键词与多候选消歧', () => {
  const list = normalizeModelList(SAMPLE_MODELS);
  assert.equal(resolveTargetModel(list, '2').model.id, 'gemini-4-neon-high');
  assert.match(resolveTargetModel(list, '99').error, /编号超出范围/);
  assert.equal(resolveTargetModel(list, 'claude-sonnet-5-5-medium').model.id, 'claude-sonnet-5-5-medium');
  assert.equal(resolveTargetModel(list, 'sonnet high').model.id, 'claude-sonnet-5-5-high');
  const multi = resolveTargetModel(list, 'sonnet');
  assert.match(multi.error, /匹配到 2 个模型/);
  assert.match(multi.error, /3\. Claude Sonnet 5\.5 \(Medium\)/);
  assert.match(resolveTargetModel(list, 'nonexistent').error, /未找到匹配/);
});

test('createAdminModelCommandHandler 完整覆盖查看、列表、编号切模型、关键词后缀消歧与裸 Key 单会话覆写保护', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-model-cmd-'));
  try {
    const cfgFile = path.join(tmpDir, 'config.json');
    const cfg = {
      backend: 'agy-cli',
      agy: {
        model: 'gemini-4-neon-medium',
        effort: 'medium',
        sessionModelOverrides: {
          'qq:group:10001': { model: 'claude-sonnet-5-5-high' },
          'wechat:group:room1': { model: 'gemini-4-neon-high' },
        },
      },
      dsh: { provider: 'antigravity', model: 'gemini-4-neon-medium', reasoningEffort: 'medium' },
    };
    fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2), 'utf8');

    // 注意：真实生产 state.sessions 中 QQ 群 key 为裸 'group:10001'，必须与 'qq:group:10001' 覆写对齐跳过
    const state = {
      sessions: {
        'group:10001': 'sess-override-qq-bare',
        'wechat:group:room1': 'sess-override-wx',
        'group:10002': 'sess-normal-2',
      },
    };
    const setDefaultCalls = [];
    let epoch = 0;

    const handler = createAdminModelCommandHandler({
      ROOT: tmpDir,
      getCfg: () => cfg,
      getState: () => state,
      getApi: () => ({
        fetchAvailableModels: async () => ({ models: SAMPLE_MODELS }),
        setDefaultModel: (opts) => {
          setDefaultCalls.push(opts);
          return { rotatedCount: 1 };
        },
      }),
      getIsAgyBackend: () => true,
      readConfigObject: (fp) => JSON.parse(fs.readFileSync(fp, 'utf8')),
      atomicWriteJson: (fp, obj) => fs.writeFileSync(fp, JSON.stringify(obj, null, 2), 'utf8'),
      agyEffortOptions: () => ['low', 'medium', 'high', 'xhigh', 'max'],
      normalizeReasoningEffort: (v) => String(v).trim().toLowerCase(),
      bumpModelSelectionEpoch: () => { epoch += 1; },
      log: () => {},
    });

    // 1. 查看当前模型
    const statusReply = await handler('/model');
    assert.match(statusReply, /Gemini 4 Neon \(Medium\)/);
    assert.match(statusReply, /思考强度：medium/);

    // 2. 列出模型
    const listReply = await handler('/model list');
    assert.match(listReply, /共 5 个/);
    assert.match(listReply, /1\. Gemini 4 Neon \(Medium\) \[gemini-4-neon-medium\] ✅/);

    // 3. 按编号切换模型（自动继承后缀 high 强度，且同时跳过裸 group:10001 与 wechat:group:room1 覆写会话）
    const switchReply = await handler('/model 4');
    assert.match(switchReply, /已切换模型：Claude Sonnet 5\.5 \(High\) \[claude-sonnet-5-5-high\]/);
    assert.match(switchReply, /思考强度：high/);
    assert.equal(cfg.agy.model, 'claude-sonnet-5-5-high');
    assert.equal(cfg.agy.effort, 'high');
    assert.equal(epoch, 1);
    assert.equal(setDefaultCalls.length, 1);
    assert.ok(setDefaultCalls[0].skipSessionIds.has('sess-override-qq-bare'));
    assert.ok(setDefaultCalls[0].skipSessionIds.has('sess-override-wx'));
    assert.ok(!setDefaultCalls[0].skipSessionIds.has('sess-normal-2'));

    // 4. 一步切换模型编号 + 数字强度
    const comboReply = await handler('/model 1 3');
    assert.match(comboReply, /gemini-4-neon-medium/);
    assert.match(comboReply, /思考强度：high/);
    assert.equal(cfg.agy.model, 'gemini-4-neon-medium');
    assert.equal(cfg.agy.effort, 'high');

    // 5. 关键词含 high 时（/model sonnet high）自动作为模型名消歧，而非误剥离后报“匹配到 2 个模型”
    const sonnetHighReply = await handler('/model sonnet high');
    assert.match(sonnetHighReply, /claude-sonnet-5-5-high/);
    assert.equal(cfg.agy.model, 'claude-sonnet-5-5-high');
    assert.equal(cfg.agy.effort, 'high');

    // 6. 模型版本号尾数（/model opus 4）不误把版本号 4 当作 xhigh 思考强度
    await handler('/model effort 2'); // 先设回 medium
    const opus4Reply = await handler('/model opus 4');
    assert.match(opus4Reply, /claude-opus-4/);
    assert.equal(cfg.agy.model, 'claude-opus-4');
    assert.equal(cfg.agy.effort, 'medium');

    // 7. 精确模型 ID + 数字强度（/model gemini-4-neon-medium 4）正确覆写为 xhigh
    const exactPlusDigit = await handler('/model gemini-4-neon-medium 4');
    assert.match(exactPlusDigit, /gemini-4-neon-medium/);
    assert.equal(cfg.agy.effort, 'xhigh');

    // 8. 查看与数字切换思考强度
    const effortList = await handler('/model effort');
    assert.match(effortList, /4\. 极高 \(xhigh\) ✅/);

    const effortSwitch = await handler('/model effort 3');
    assert.match(effortSwitch, /已切换思考强度：high/);
    assert.equal(cfg.agy.effort, 'high');

    const badEffort = await handler('/model effort 9');
    assert.match(badEffort, /思考强度无效/);
    assert.equal(cfg.agy.effort, 'high');

    // 持久化落盘校验
    const saved = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    assert.equal(saved.agy.model, 'gemini-4-neon-medium');
    assert.equal(saved.agy.effort, 'high');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('非管理员发送 /model 会被 handleAdminSlashCommand 硬拦截', async () => {
  let called = 0;
  const sent = [];
  const { handleAdminSlashCommand } = createIncomingCommandAndChatHandler({
    getState: () => ({ sessions: {}, sessionPolicies: {} }),
    getApi: () => ({}),
    getSocial: () => ({}),
    getSocialV2: () => ({}),
    sendToQQ: async (key, text) => { sent.push({ key, text }); },
    handleAdminModelCommand: async (text) => {
      called += 1;
      return `ok:${text}`;
    },
    log: () => {},
  });

  const blocked = await handleAdminSlashCommand({
    key: 'qq:group:10001',
    kind: 'group',
    id: '10001',
    incomingChannel: 'qq',
    plainContent: '/model list',
    isOwner: false,
    roleState: { role: null, mode: 'active' },
    cfg: {},
  });
  assert.equal(blocked, true);
  assert.equal(called, 0);
  assert.equal(sent.length, 0);

  const handled = await handleAdminSlashCommand({
    key: 'qq:group:10001',
    kind: 'group',
    id: '10001',
    incomingChannel: 'qq',
    plainContent: '/model list',
    isOwner: true,
    roleState: { role: null, mode: 'active' },
    cfg: {},
  });
  assert.equal(handled, true);
  assert.equal(called, 1);
  assert.deepEqual(sent, [{ key: 'qq:group:10001', text: 'ok:/model list' }]);
});
