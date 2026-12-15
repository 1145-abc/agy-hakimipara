/**
 * v4.0.6 第三批回归测试套件：
 * 1. 角色 × 对话伙伴 (`role_name × peer_key`) 组合隔离的第一人称羁绊印象与猫猫手账（10 轮提醒、隐藏标签自动剥离落库、切卡零串味、跨端主人互通、CLI `diary` 与 `/api/roles/bond-diary`）
 * 2. 旧版角色卡自动兜底 `anchor` 提炼、空闲/压缩自动重锚、桌宠 `resolveSelfAvatarPath('desktop:pet')` 试聊头像直通、`sidecars/pet` YAML 剥离 + `{{char}}`/`{{user}}` 展开 + `state/role.json` 继承及 `guard-hook.mjs` Go 宿主 `metadata` 防崩溃净化
 * 3. 零服务器 GitHub Discussions 点赞热度聚合与自动建帖规划引擎（同时覆盖 `cards` 角色集市与 `mods` 扩展市场 + CLI 子进程验证）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import { prepareOutboundV2Messages } from '../src/bridge/outbound-reply-pipeline.js';
import { selectRoleText, synthesizeFallbackRoleAnchor } from '../src/role-card.js';
import { createWakeAndRoleHelpers } from '../src/bridge/social-v2-wake-and-role-helpers.js';
import { createSendChainAndPromptQueue } from '../src/bridge/qq-send-chain-and-prompt-queue.js';
import { createMediaAndVoiceActions } from '../src/bridge/v2-media-and-voice-actions.js';
import { createRefImageStore } from '../src/ref-image-lib.js';
import { createRoleAndPresetFileManager } from '../src/bridge/role-preset-files.js';
import { createSoulMarketRoutes } from '../src/routes/soul-market-routes.js';
import { buildMcpConsoleHtml } from '../src/mcp-console-app.js';
import {
  cleanRoleCardForDesktopPet,
  formatBridgePersonaHeader,
} from '../sidecars/pet/lib/persona.mjs';
import { readLocalBridgePersona } from '../sidecars/pet/lib/bridge-interop.mjs';
import {
  decide as guardDecide,
  sanitizeHookOutputForHost,
} from '../cat-workspace/.agents/plugins/qq-cat-runtime/guard-hook.mjs';
import {
  aggregateDiscussionReactions,
  mergeStatsIntoCatalog,
  planMissingDiscussions,
} from '../src/discussions-stats-sync.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix = 'agy-soul-batch3-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmTempDir(dir) {
  if (!dir) return;
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
}

function atomicWriteJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2) + '\n', 'utf8');
}

function atomicWriteText(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, String(text), 'utf8');
}

function sanitizeRoleName(raw) {
  return String(raw ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')
    .replace(/\.+$/g, '')
    .trim()
    .slice(0, 40);
}

function makeTinyWebpBuffer(seed = 31) {
  const payload = Buffer.from([
    0x56, 0x50, 0x38, 0x20,
    0x10, 0x00, 0x00, 0x00,
    0x30, 0x01, 0x00, 0x9d, 0x01, 0x2a,
    0x01, 0x00, 0x01, 0x00,
    0x02, 0x00, 0x34, 0x25, 0xa4, 0x00, 0x03, (seed & 0xff),
  ]);
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(4 + payload.length, 4);
  header.write('WEBP', 8, 'ascii');
  return Buffer.concat([header, payload]);
}

async function invokeRoute(handler, { method = 'GET', urlStr = '/', headers = {}, bodyObj = undefined } = {}) {
  const url = new URL(urlStr, 'http://127.0.0.1:3100');
  let statusCode = 200;
  let jsonOut = null;
  const req = { method, headers };
  const res = { writeHead(c) { statusCode = c; }, end() {} };
  const handled = await handler(req, res, url, {
    readBody: async () => (bodyObj !== undefined ? bodyObj : {}),
    sendJson: (obj, code = 200) => {
      statusCode = code;
      jsonOut = obj;
    },
  });
  return { handled, statusCode, jsonOut };
}

test('1. 角色×对话伙伴隔离的第一人称羁绊印象与手账：跨端主人归一、10轮提醒、出站标签无感剥离落库与切卡零串味', async () => {
  const tmpRoot = makeTempDir();
  let mem = null;
  try {
    const stateDir = path.join(tmpRoot, 'state');
    fs.mkdirSync(path.join(tmpRoot, 'roles'), { recursive: true });
    let activeRole = 'Gemineko';
    const ownerQq = '10086001';
    const ownerWx = 'wxid_cookie_owner';

    mem = createSqliteMemoryEngine({
      stateDir,
      getOwnerQq: () => ownerQq,
      getOwnerWechatId: () => ownerWx,
      getRoleName: () => activeRole,
    });

    // 模拟主人跨 QQ、微信与桌宠与 Gemineko 连续对话 10 轮
    for (let i = 1; i <= 4; i += 1) {
      mem.recordEvent({ scope: `private:${ownerQq}`, userId: ownerQq, nickname: '主人', text: `第${i}轮讨论代码`, isSelf: false });
    }
    for (let i = 5; i <= 8; i += 1) {
      mem.recordEvent({ scope: `wechat:private:${ownerWx}`, userId: ownerWx, nickname: '主人', text: `第${i}轮微信闲聊`, isSelf: false });
    }
    for (let i = 9; i <= 10; i += 1) {
      mem.recordEvent({ scope: 'desktop:pet', userId: ownerQq, nickname: '主人', text: `第${i}轮桌宠互动`, isSelf: false });
    }

    const bondAt10 = mem.getRoleBond({ roleName: 'Gemineko', scope: 'desktop:pet' });
    assert.equal(bondAt10.peerKey, 'owner');
    assert.equal(bondAt10.turnCount, 10);

    // 满 10 轮后，buildPromptInjection 应自动附带手账小提醒
    const promptAt10 = mem.buildPromptInjection({
      scope: `private:${ownerQq}`,
      query: '帮我看眼这个 bug',
      speakerId: ownerQq,
    });
    assert.ok(promptAt10.includes('[手账小提醒]'), '满 10 轮未记手账时应自动注入轻量手账提醒');

    // 模型回复末尾顺手带上隐藏标签 -> prepareOutboundV2Messages 必须无感剥离标签并通过 onRoleDiaryTags 落库！
    const prep = prepareOutboundV2Messages({
      rawMessages: [
        '空指针已经帮你挡住啦喵！[专属称呼: 夜航船长][羁绊印象: 深夜改 bug 很专注但总忘喝水的搭档][手账: 今天陪夜航船长三分钟抓出空指针，看他松口气的样子挺开心]',
      ],
      st: { recentMessages: [] },
      socialV2Cfg: { kaomoji: { enabled: false } },
      hasKnownTokenFragment: () => false,
      onRoleDiaryTags: (tags) => mem.applyRoleBondTagsForSession(`private:${ownerQq}`, tags),
    });
    assert.equal(prep.ok, true);
    assert.deepEqual(prep.messages, ['空指针已经帮你挡住啦喵！'], '隐藏手账与印象标签严禁泄漏到出站聊天气泡');

    // 验证落库成功且手账轮次计数器已重置（下一轮不再重复弹提醒）
    const promptAt11 = mem.buildPromptInjection({
      scope: 'desktop:pet',
      query: '今晚吃啥好',
      speakerId: ownerQq,
    });
    assert.ok(promptAt11.includes('我(Gemineko)眼中的Ta'));
    assert.ok(promptAt11.includes('夜航船长'));
    assert.ok(promptAt11.includes('我(Gemineko)的专属手账'));
    assert.ok(promptAt11.includes('三分钟抓出空指针'));
    assert.ok(!promptAt11.includes('[手账小提醒]'), '刚记完手账后下一轮不应再弹手账提醒');

    // 切换全局角色到「双子星猫」：绝不能串入 Gemineko 的专属称呼、印象与手账！
    activeRole = '双子星猫';
    const twinPrompt = mem.buildPromptInjection({
      scope: `private:${ownerQq}`,
      query: '今晚吃啥好',
      speakerId: ownerQq,
    });
    assert.ok(!twinPrompt.includes('夜航船长'), '切换为双子星猫后严禁串入 Gemineko 的专属称呼');
    assert.ok(!twinPrompt.includes('三分钟抓出空指针'), '切换为双子星猫后严禁串入 Gemineko 的第一人称手账');

    // 非主人普通好友私聊 (private:888777) 即使在 Gemineko 下也绝不能看到主人的专属手账！
    activeRole = 'Gemineko';
    const strangerPrompt = mem.buildPromptInjection({
      scope: 'private:888777',
      query: '你好呀',
      speakerId: '888777',
    });
    assert.ok(!strangerPrompt.includes('夜航船长'), '非主人私聊严禁读取主人的角色羁绊手账');

    // 验证 /api/roles/bond-diary 路由 CRUD 与 Agent Token 403 拦截
    const roleFiles = createRoleAndPresetFileManager({
      rootDir: tmpRoot,
      codeRoot: REPO_ROOT,
      stateDir,
      atomicWriteText,
      sanitizeRoleName,
    });
    roleFiles.writeRoleContent('Gemineko', '# Gemineko\n你好');
    const soulHandler = createSoulMarketRoutes({
      ROOT: tmpRoot,
      STATE_DIR: stateDir,
      ROLE_SNAPSHOTS_DIR: path.join(stateDir, 'role-snapshots'),
      sqliteMemory: mem,
      atomicWriteJson,
      roleFilePath: roleFiles.roleFilePath,
      validateRoleName: roleFiles.validateRoleName,
      validateRoleContent: roleFiles.validateRoleContent,
      readRoleContent: roleFiles.readRoleContent,
      writeRoleContent: roleFiles.writeRoleContent,
      listRoles: roleFiles.listRoles,
    });

    const forbiddenRes = await invokeRoute(soulHandler, {
      method: 'GET',
      urlStr: '/api/roles/bond-diary?name=Gemineko',
      headers: { 'x-agent-token': 'tok_bad' },
    });
    assert.equal(forbiddenRes.statusCode, 403);

    const getDiaryRes = await invokeRoute(soulHandler, {
      method: 'GET',
      urlStr: '/api/roles/bond-diary?name=Gemineko&peerKey=owner',
    });
    assert.equal(getDiaryRes.statusCode, 200);
    assert.equal(getDiaryRes.jsonOut.bond.sharedNickname, '夜航船长');
    assert.equal(getDiaryRes.jsonOut.diaries.length, 1);

    const addDiaryRes = await invokeRoute(soulHandler, {
      method: 'POST',
      urlStr: '/api/roles/bond-diary',
      bodyObj: { action: 'add_diary', name: 'Gemineko', peerKey: 'owner', mood: '开心', entry: '控制台手动补记一笔小鱼干约定' },
    });
    assert.equal(addDiaryRes.statusCode, 200);
    assert.equal(addDiaryRes.jsonOut.diaries.length, 2);

    const delDiaryRes = await invokeRoute(soulHandler, {
      method: 'POST',
      urlStr: '/api/roles/bond-diary',
      bodyObj: { action: 'delete_diary', name: 'Gemineko', peerKey: 'owner', id: addDiaryRes.jsonOut.diary.id },
    });
    assert.equal(delDiaryRes.statusCode, 200);
    assert.equal(delDiaryRes.jsonOut.deleted, true);
    assert.equal(delDiaryRes.jsonOut.diaries.length, 1);

    // 关闭当前连接后用 CLI `diary` 子命令验证子进程读写同一 SQLite 库
    mem.close();
    mem = null;
    const cliOut = JSON.parse(execFileSync(
      process.execPath,
      [
        path.join(REPO_ROOT, 'scripts', 'soul-card-cli.mjs'),
        'diary',
        '--data-dir', tmpRoot,
        '--name', 'Gemineko',
        '--add', '通过 IDE CLI 写入的一条共创纪念手账',
      ],
      { encoding: 'utf8' },
    ));
    assert.equal(cliOut.ok, true);
    assert.equal(cliOut.bond.sharedNickname, '夜航船长');
    assert.equal(cliOut.diaries.length, 2);
  } finally {
    try { mem?.close(); } catch {}
    rmTempDir(tmpRoot);
  }
});

test('2. 旧卡自动提炼 anchor、45分钟空闲重锚、桌宠试聊头像直通、sidecars/pet YAML+宏兼容与 guard-hook 宿主防崩', () => {
  // 2a) 无 YAML anchor 的传统纯 Markdown 卡自动提炼 <= 96 字灵魂锚点
  const legacyMd = '# 冷面机修猫\n\n- 平时话少毒舌，但关键时刻手比谁都稳。\n- 严禁长篇大论说教。\n';
  const autoAnchor = synthesizeFallbackRoleAnchor(legacyMd, '冷面机修猫');
  assert.ok(autoAnchor.includes('平时话少毒舌'));
  assert.ok(autoAnchor.length <= 96);

  const tmpRoot = makeTempDir();
  try {
    const rolesDir = path.join(tmpRoot, 'roles');
    const stateDir = path.join(tmpRoot, 'state');
    const avatarsDir = path.join(stateDir, 'role-avatars');
    fs.mkdirSync(rolesDir, { recursive: true });
    fs.mkdirSync(avatarsDir, { recursive: true });

    fs.writeFileSync(path.join(rolesDir, '冷面机修猫.md'), '# 冷面机修猫\n- 对 {{user}} 嘴硬心软的 {{char}} 机修搭档。\n', 'utf8');
    const trialAvatarFile = 'role_av_trialpet12345678.webp';
    fs.writeFileSync(path.join(avatarsDir, trialAvatarFile), makeTinyWebpBuffer(55));
    fs.writeFileSync(
      path.join(rolesDir, '试聊桌宠猫.md'),
      `---\nschemaVersion: 1\nname: 试聊桌宠猫\navatar: ${trialAvatarFile}\n---\n# {{char}}\n\n陪伴 {{user}} 在桌面写代码。\n\n---\n\n正文分割线保留测试。`,
      'utf8',
    );
    atomicWriteJson(path.join(stateDir, 'role.json'), {
      role: '冷面机修猫',
      mode: 'active',
      overrides: { 'desktop:pet': '试聊桌宠猫' },
    });

    const helpers = createWakeAndRoleHelpers({
      ROLES_DIR: rolesDir,
      ROLE_STATE_FILE: path.join(stateDir, 'role.json'),
      ROLE_INJECT_FILE: path.join(stateDir, 'role-inject.json'),
      SESSION_WAKE_PRESETS: {},
      getCfg: () => ({ role: { reanchorIdleMs: 120_000 } }),
      getSocialV2: () => ({ conversations: new Map([['private:1001', { unread: [{ sender: '阿良', isSelf: false }] }]]) }),
      seenForwardIds: new Set(),
      forwardMediaRefs: new Map(),
      getRoleInjectMaxChars: () => 8000,
      sanitizeForwardId: (x) => x,
      canonicalV2Key: (k) => k,
      parsePlatformKey: () => null,
      resolveSessionPlatform: () => 'qq',
      normalizeOwnerProactiveState: (x) => x,
      rememberAgentToken: () => {},
      saveSocialV2State: () => {},
      cancelReplyCheckV2: () => {},
      cancelProactiveCheckV2: () => {},
      scheduleProactiveCheckV2: () => {},
      setupSleepTimerV2: () => {},
      selectHybridMemories: () => [],
      selectRoleText,
      readRoleState: () => ({ role: '冷面机修猫', mode: 'active', overrides: { 'desktop:pet': '试聊桌宠猫' } }),
      resolveSessionRole: (k) => (k === 'desktop:pet' ? '试聊桌宠猫' : '冷面机修猫'),
      sanitizeRoleName,
      atomicWriteJson,
      truncateText: (s, n) => String(s).slice(0, n),
      log: () => {},
    });

    // 验证旧卡无 YAML anchor 时续聊也能自动生成展开宏后的灵魂锚点！
    const resolvedAnchor = helpers.resolveRoleAnchorText('冷面机修猫', 'private:1001');
    assert.ok(resolvedAnchor.includes('阿良') && resolvedAnchor.includes('冷面机修猫'));

    // 验证空闲超时后 roleForWake 自动触发全量重锚
    const pq = createSendChainAndPromptQueue({
      cfg: { role: { injectEveryNWakes: 12, injectDedupeWindowMs: 0, reanchorIdleMs: 60_000 } },
      api: {},
      isAgyBackend: false,
      getState: () => ({ sessions: { 'private:1001': 'sid_1' } }),
      resolveSessionRole: () => '冷面机修猫',
      roleCardSignature: helpers.roleCardSignature,
      roleHintForMode: helpers.roleHintForMode,
      resolveRoleAnchorText: helpers.resolveRoleAnchorText,
      roleInjectStore: helpers.roleInjectStore,
      saveRoleInjectStore: () => {},
      promptQueues: new Map(),
      sendChains: new Map(),
    });
    const w1 = pq.roleForWake('private:1001');
    assert.equal(w1.full, true);
    const w2 = pq.roleForWake('private:1001');
    assert.equal(w2.full, false);
    assert.ok(w2.text.includes('灵魂锚点：'));
    // 模拟会话沉寂超过 60 秒（或宿主发生空闲压缩）-> 下一轮自动重锚 full: true！
    helpers.roleInjectStore()['private:1001'].lastAt -= 120_000;
    const w3 = pq.roleForWake('private:1001');
    assert.equal(w3.full, true, '长空闲后唤醒应自动触发全量角色重锚防漂移');

    // 2b) 验证 resolveSelfAvatarPath('desktop:pet') 优先返回桌宠试聊角色绑定的专属头像！
    const refImageStore = createRefImageStore({ rootDir: tmpRoot, atomicWriteJson });
    const globalSelfBuf = makeTinyWebpBuffer(12);
    refImageStore.add({
      dataBase64: globalSelfBuf.toString('base64'),
      name: '全局默认主设',
      category: 'character',
      tags: ['默认'],
      isSelf: true,
    });
    const mediaActions = createMediaAndVoiceActions({
      ROOT: tmpRoot,
      CODE_ROOT: REPO_ROOT,
      STATE_DIR: stateDir,
      cfg: {},
      refImageStore,
      canonicalV2Key: (k) => k,
      resolveSessionRole: (k) => (k === 'desktop:pet' ? '试聊桌宠猫' : '冷面机修猫'),
    });
    const petAvatarPath = mediaActions.resolveSelfAvatarPath('desktop:pet');
    assert.equal(petAvatarPath, path.join(avatarsDir, trialAvatarFile), '桌宠试聊绑定角色有专属位图头像时应优先直通桌宠头像');
    const globalAvatarPath = mediaActions.resolveSelfAvatarPath('private:1001');
    assert.equal(globalAvatarPath, refImageStore.getSelfEntry().filePath, '普通会话保持使用全局 ⭐本人 主设图');

    // 2c) 验证 sidecars/pet/lib/persona.mjs & bridge-interop.mjs 剥离 YAML 头、保留正文 --- 并读取 state/role.json
    const localPetPersona = readLocalBridgePersona([stateDir]);
    assert.ok(localPetPersona, 'readLocalBridgePersona 必须支持读取 state/role.json');
    assert.equal(localPetPersona.roleName, '试聊桌宠猫');
    assert.ok(!localPetPersona.roleCard.includes('schemaVersion'), '桌宠角色提示词严禁混入 YAML Frontmatter 元数据');
    assert.ok(localPetPersona.roleCard.includes('陪伴 主人 在桌面写代码'), '桌宠角色提示词必须展开 {{user}} 宏');
    assert.ok(localPetPersona.roleCard.includes('---'), '正文内的 Markdown --- 分隔线必须保留');
    const header = formatBridgePersonaHeader(localPetPersona, 'zhs');
    assert.ok(header.includes('【当前角色】试聊桌宠猫'));

    // 2d) 验证 guard-hook.mjs sanitizeHookOutputForHost 彻底剥离危险的字符串 metadata 字段
    const sanitized = sanitizeHookOutputForHost({
      decision: 'allow',
      metadata: 'raw-string-causes-agy-go-host-protobuf-panic',
      hookSpecificOutput: {
        permissionDecision: 'allow',
        metadata: 'nested-bad-string',
      },
    });
    assert.equal('metadata' in sanitized, false);
    assert.equal('metadata' in sanitized.hookSpecificOutput, false);
    assert.equal(guardDecide({ tool_name: 'search_web' }).decision, 'allow');
  } finally {
    rmTempDir(tmpRoot);
  }
});

test('3. 零服务器 GitHub Discussions 热度聚合器：同时赋能角色卡集市与扩展市场 + CLI 离线快照验证', () => {
  const mockDiscussions = [
    {
      number: 12,
      title: '[card:gemineko] Gemineko 官方猫娘',
      body: '<!-- soul-card-id: gemineko -->\n欢迎点赞讨论！',
      url: 'https://github.com/SparkBubble/agy-soul-cards/discussions/12',
      upvoteCount: 5,
      comments: { totalCount: 8 },
      reactionGroups: [
        { content: 'THUMBS_UP', users: { totalCount: 19 } },
        { content: 'HEART', users: { totalCount: 14 } },
        { content: 'ROCKET', users: { totalCount: 3 } },
      ],
    },
  ];

  const agg = aggregateDiscussionReactions(mockDiscussions[0]);
  assert.equal(agg.likes, 36);
  assert.equal(agg.comments, 8);
  assert.equal(agg.discussionNumber, 12);

  const cardsCatalog = {
    catalogId: 'sparkbubble/agy-soul-cards',
    cards: [
      { id: 'gemineko', version: '1.0.0', variants: { 'zh-CN': { name: 'Gemineko', tagline: '官方猫娘' } } },
      { id: 'rooftop-kuro', version: '1.0.0', variants: { 'zh-CN': { name: '天台黑猫', tagline: '夜行搭档' } } },
    ],
  };

  const missingPlan = planMissingDiscussions(cardsCatalog, mockDiscussions, { mode: 'cards', repo: 'SparkBubble/agy-soul-cards' });
  assert.equal(missingPlan.existing.length, 1);
  assert.equal(missingPlan.missing.length, 1);
  assert.equal(missingPlan.missing[0].id, 'rooftop-kuro');
  assert.match(missingPlan.missing[0].body, /<!-- soul-card-id: rooftop-kuro -->/);

  // 验证 CLI 子进程对 AGY 扩展市场 (mode: mods) 目录也能一键合并生成 stats.json
  const tmpDir = makeTempDir('agy-disc-sync-');
  try {
    const modsCatalogPath = path.join(tmpDir, 'index.json');
    const fixturesPath = path.join(tmpDir, 'discussions.json');
    const statsOutPath = path.join(tmpDir, 'stats.json');

    atomicWriteJson(modsCatalogPath, {
      schemaVersion: 2,
      plugins: [
        { id: 'fluidsynth-composer', name: '编曲工坊', version: '1.3.0', description: 'AI 编曲渲染' },
        { id: 'trpg-dice-box', name: '跑团骰娘', version: '1.0.0', description: 'CoC/DnD 骰子' },
      ],
    });
    atomicWriteJson(fixturesPath, [
      {
        number: 42,
        title: '[mod:fluidsynth-composer] 编曲工坊',
        body: '<!-- mod-id: fluidsynth-composer -->\n扩展主帖',
        url: 'https://github.com/LeisureLake/agy-hakimipara/discussions/42',
        comments: { totalCount: 6 },
        reactionGroups: [
          { content: 'THUMBS_UP', users: { totalCount: 21 } },
          { content: 'HOORAY', users: { totalCount: 7 } },
        ],
      },
    ]);

    const cliRes = JSON.parse(execFileSync(
      process.execPath,
      [
        path.join(REPO_ROOT, 'scripts', 'sync-discussions-stats.mjs'),
        '--catalog', modsCatalogPath,
        '--fixtures', fixturesPath,
        '--stats-out', statsOutPath,
        '--write-catalog',
      ],
      { encoding: 'utf8' },
    ));
    assert.equal(cliRes.ok, true);
    assert.equal(cliRes.mode, 'mods');
    assert.equal(cliRes.totals.likes, 28);
    assert.equal(cliRes.totals.comments, 6);
    assert.equal(cliRes.missingDiscussionsCount, 1);

    const updatedModCatalog = JSON.parse(fs.readFileSync(modsCatalogPath, 'utf8'));
    assert.equal(updatedModCatalog.plugins[0].stats.likes, 28);
    assert.equal(updatedModCatalog.plugins[0].stats.discussionUrl, 'https://github.com/LeisureLake/agy-hakimipara/discussions/42');

    const bundledHtml = buildMcpConsoleHtml();
    assert.ok(bundledHtml.includes('id="roleBondDiaryDetails"'), 'MCP 单文件控制台必须包含角色专属羁绊手账面板');
  } finally {
    rmTempDir(tmpDir);
  }
});
