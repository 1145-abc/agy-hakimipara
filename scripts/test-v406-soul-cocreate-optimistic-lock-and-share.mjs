/**
 * v4.0.6 第二批回归测试套件：
 * 1. AI 多模态共创写卡 / 改卡（发一张图 + 一句话设定 -> YAML Frontmatter + 头像落盘 + 同步生图本人参考图）
 * 2. SHA-256 乐观锁防并发误覆盖（HTTP 409 ERR_ROLE_SHA256_MISMATCH + 强制覆盖自动快照留档）与历史快照全文预览
 * 3. 零常驻 MCP Token 的 Antigravity IDE 共创技能 (`skills/soul-card-studio/SKILL.md`) 与 CLI (`scripts/soul-card-cli.mjs`)
 * 4. 指定会话试聊预选绑定、结构化 `anchor` 快捷栏、分享 Markdown 隐私/画师署名自检与 `agy-soul-cards` 标准 `.zip` 投稿包
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  VOICE_CRAFT_PARADIGMS,
  assembleCoCreatedCardMarkdown,
  buildCoCreatePrompts,
  buildSoulCardsSubmissionZip,
  computeRoleContentSha256,
  createRoleCoCreateLlmRunner,
  inspectRoleCardForSharing,
  readZipEntriesFromBuffer,
} from '../src/role-cocreate-and-share.js';
import { extractRoleMetadata, listRoleSnapshots } from '../src/role-card.js';
import { createSoulMarketRoutes } from '../src/routes/soul-market-routes.js';
import { createConsoleAdminRoutes } from '../src/routes/console-admin.js';
import { createRoleAndPresetFileManager } from '../src/bridge/role-preset-files.js';
import { createRefImageStore } from '../src/ref-image-lib.js';
import { buildMcpConsoleHtml } from '../src/mcp-console-app.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix = 'agy-soul-batch2-') {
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

function makeTinyWebpBuffer(seed = 7) {
  const payload = Buffer.from([
    0x56, 0x50, 0x38, 0x20,
    0x10, 0x00, 0x00, 0x00,
    0x30, 0x01, 0x00, 0x9d, 0x01, 0x2a,
    0x01, 0x00, 0x01, 0x00,
    0x02, 0x00, 0x34, 0x25, 0xa4, 0x00, 0x03, (seed & 0xff),
  ]);
  const riffSize = 4 + payload.length;
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(riffSize, 4);
  header.write('WEBP', 8, 'ascii');
  return Buffer.concat([header, payload]);
}

async function invokeRoute(handler, { method = 'GET', urlStr = '/', headers = {}, bodyObj = undefined } = {}) {
  const url = new URL(urlStr, 'http://127.0.0.1:3100');
  let statusCode = 200;
  let jsonOut = null;
  const req = { method, headers };
  const res = {
    writeHead(code) { statusCode = code; },
    end() {},
  };
  const handled = await handler(req, res, url, {
    readBody: async () => (bodyObj !== undefined ? bodyObj : {}),
    sendJson: (obj, code = 200) => {
      statusCode = code;
      jsonOut = obj;
    },
  });
  return { handled, statusCode, jsonOut };
}

test('1. 多模态共创推理器与路由：看图写卡、改卡快照留档、乐观锁冲突拦截与同步生图本人参考图', async () => {
  const tmpRoot = makeTempDir();
  try {
    const stateDir = path.join(tmpRoot, 'state');
    const snapshotsDir = path.join(stateDir, 'role-snapshots');
    fs.mkdirSync(path.join(tmpRoot, 'roles'), { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    const roleFiles = createRoleAndPresetFileManager({
      rootDir: tmpRoot,
      codeRoot: REPO_ROOT,
      stateDir,
      atomicWriteText,
      sanitizeRoleName,
    });
    const refImageStore = createRefImageStore({ rootDir: tmpRoot, atomicWriteJson });

    let capturedPrompts = [];
    const learnerSessions = new Set();
    const learnerCollectors = new Map();
    const genericChannelLocks = new Map();
    const mockApi = {
      sessions: {
        async create() { return { ok: true }; },
        async prompt(reqObj) {
          capturedPrompts.push(reqObj);
          return { result: { ok: true } };
        },
      },
      events: { follow() {} },
    };

    const llmRunner = createRoleCoCreateLlmRunner({
      getCfg: () => ({ slang: { learnerPreset: 'qq-chat' } }),
      getDshReady: () => true,
      getIsAgyBackend: () => true,
      getApi: () => mockApi,
      genericChannelLocks,
      learnerSessions,
      learnerCollectors,
      ensureChatModel: async () => {},
      waitLearnerTurn: () => Promise.resolve(JSON.stringify({
        name: '天台黑猫',
        id: 'rooftop-kuro',
        tagline: '蹲在天台吹晚风、嘴硬心软的金瞳黑猫搭档',
        anchor: '天台黑猫：金瞳黑毛夜行猫搭档，嘴上嫌麻烦行动靠谱；禁星号动作旁白，仅首尾轻露猫系尾音。',
        tags: ['猫系', '薄专业面具', '日常陪伴'],
        defaultMode: 'companion',
        body: '# {{char}}\n\n我是 **{{char}}**，平时常在天台看 {{user}} 忙活。\n\n## 声线校准示例\n- {{user}}：还在忙呢。\n- {{char}}：先把水喝一口喵。正事发我看看，三分钟帮你捋完。',
      })),
    });

    let activeRoleState = { role: null, mode: 'active', overrides: {} };
    let selfRefCleared = 0;
    const routeCtx = {
      ROOT: tmpRoot,
      CODE_ROOT: REPO_ROOT,
      STATE_DIR: stateDir,
      ROLE_SNAPSHOTS_DIR: snapshotsDir,
      ROLE_NAME_MAX: 40,
      ROLE_CONTENT_MAX_BYTES: 65536,
      roleInjectMaxChars: 8000,
      refImageStore,
      roleCoCreateLlmFn: llmRunner,
      atomicWriteJson,
      atomicWriteText,
      roleFilePath: roleFiles.roleFilePath,
      validateRoleName: roleFiles.validateRoleName,
      validateRoleContent: roleFiles.validateRoleContent,
      readRoleContent: roleFiles.readRoleContent,
      writeRoleContent: roleFiles.writeRoleContent,
      listRoles: roleFiles.listRoles,
      roleSummaries: roleFiles.roleSummaries,
      roleWarnings: roleFiles.roleWarnings,
      sanitizeRoleName,
      readRoleState: () => activeRoleState,
      writeRoleState: (role, mode, overrides = activeRoleState.overrides) => {
        activeRoleState = { role, mode, overrides: { ...overrides } };
      },
      setSessionRoleOverride: (key, rawRole) => {
        const next = { ...(activeRoleState.overrides || {}) };
        if (!rawRole) delete next[key];
        else next[key] = rawRole;
        activeRoleState.overrides = next;
        return { key, role: rawRole || null, overrides: next };
      },
      clearSelfRefShownSessions: () => { selfRefCleared += 1; },
      cfg: { ownerQQ: '1008612345' },
      selfUserId: '2008699999',
      hasKnownTokenFragment: (txt) => txt.includes('KNOWN_CONSOLE_SECRET_991'),
      readConfigObject: () => ({}),
      readJsonSafe: (_p, fb) => fb,
      log: () => {},
    };

    const soulHandler = createSoulMarketRoutes(routeCtx);
    const adminHandler = createConsoleAdminRoutes(routeCtx);

    // 越权 Agent Token 调用必须返回 403
    for (const ep of ['/api/roles/co-create', '/api/roles/share-inspect', '/api/roles/export-submission-pack']) {
      const blocked = await invokeRoute(soulHandler, {
        method: 'POST',
        urlStr: ep,
        headers: { 'x-agent-token': 'agent_tok_1' },
        bodyObj: {},
      });
      assert.equal(blocked.statusCode, 403, `${ep} 必须拦截 x-agent-token`);
    }

    // 发一张 WebP 图 + 一句话设定共创落盘，并同步生图本人参考图 + 绑定桌宠试聊
    const webpBuf = makeTinyWebpBuffer(11);
    const imgDataUrl = `data:image/webp;base64,${webpBuf.toString('base64')}`;
    const createRes = await invokeRoute(soulHandler, {
      method: 'POST',
      urlStr: '/api/roles/co-create',
      bodyObj: {
        mode: 'create',
        paradigm: 'gemineko_thin_mask',
        prompt: '蹲在天台吹晚风的金瞳黑猫搭档',
        imageDataUrl: imgDataUrl,
        fileName: 'kuro.webp',
        avatarCredit: '@ZipFanArt AI二创',
        author: 'CookieCreator',
        license: 'CC-BY-4.0',
        saveNow: true,
        syncSelfRef: true,
        sessionKey: 'desktop:pet',
      },
    });
    assert.equal(createRes.statusCode, 200);
    assert.equal(createRes.jsonOut.ok, true);
    assert.equal(createRes.jsonOut.engine, 'antigravity-multimodal');
    assert.equal(createRes.jsonOut.role, '天台黑猫');
    assert.equal(createRes.jsonOut.saved, true);
    assert.equal(createRes.jsonOut.selfRefSync?.synced, true);
    assert.equal(createRes.jsonOut.appliedSession, 'desktop:pet');
    assert.equal(activeRoleState.overrides['desktop:pet'], '天台黑猫');
    assert.equal(selfRefCleared, 1);

    // 验证多模态消息确实携带了 image 块 + 薄专业面具系统约束
    assert.equal(capturedPrompts.length, 1);
    assert.equal(capturedPrompts[0].content[0].type, 'image');
    assert.equal(capturedPrompts[0].content[0].mediaType, 'image/webp');
    assert.ok(capturedPrompts[0].content[1].text.includes('薄专业面具'));
    assert.ok(VOICE_CRAFT_PARADIGMS.gemineko_thin_mask);

    // 验证生图工作室 ⭐本人 参考图已就位
    const selfEntry = refImageStore.getSelfEntry();
    assert.ok(selfEntry && selfEntry.isSelf === true);
    assert.ok(selfEntry.tags.includes('天台黑猫'));

    // 验证离线回退模式 (offlineTemplateOnly: true) 改卡，自动生成 before_cocreate 历史快照
    const initialSha = createRes.jsonOut.sha256;
    const staleCoCreate = await invokeRoute(soulHandler, {
      method: 'POST',
      urlStr: '/api/roles/co-create',
      bodyObj: {
        mode: 'revise',
        roleName: '天台黑猫',
        prompt: '增加一点深夜吃烤鱼干的细节',
        expectedSha256: '0000000000000000000000000000000000000000000000000000000000000000',
        saveNow: true,
        offlineTemplateOnly: true,
      },
    });
    assert.equal(staleCoCreate.statusCode, 409);
    assert.equal(staleCoCreate.jsonOut.code, 'ERR_ROLE_SHA256_MISMATCH');
    assert.equal(staleCoCreate.jsonOut.currentSha256, initialSha);

    const reviseRes = await invokeRoute(soulHandler, {
      method: 'POST',
      urlStr: '/api/roles/co-create',
      bodyObj: {
        mode: 'revise',
        roleName: '天台黑猫',
        prompt: '增加一点深夜吃烤鱼干的细节',
        expectedSha256: initialSha,
        saveNow: true,
        offlineTemplateOnly: true,
      },
    });
    assert.equal(reviseRes.statusCode, 200);
    assert.equal(reviseRes.jsonOut.usedFallback, true);
    assert.ok(reviseRes.jsonOut.content.includes('深夜吃烤鱼干'));
    const snapsAfterRevise = listRoleSnapshots(snapshotsDir, '天台黑猫');
    assert.equal(snapsAfterRevise.length, 1);
    assert.equal(snapsAfterRevise[0].reason, 'before_cocreate');

    // 2. 验证 GET /api/roles/content sha256、POST /api/roles/update 乐观锁 409 与强制覆盖、以及 snapshot-content 预览
    const getRes = await invokeRoute(adminHandler, {
      method: 'GET',
      urlStr: '/api/roles/content?name=' + encodeURIComponent('天台黑猫'),
    });
    assert.equal(getRes.statusCode, 200);
    assert.equal(getRes.jsonOut.sha256, reviseRes.jsonOut.sha256);

    // 模拟外部修改磁盘文件
    const externalDoc = reviseRes.jsonOut.content + '\n\n- 外部 CLI 补充设定：怕打雷。\n';
    roleFiles.writeRoleContent('天台黑猫', externalDoc);
    const externalSha = computeRoleContentSha256(externalDoc);

    // 控制台持旧 sha256 保存 -> 必须触发 409 乐观锁保护
    const conflictUpdate = await invokeRoute(adminHandler, {
      method: 'POST',
      urlStr: '/api/roles/update',
      bodyObj: {
        name: '天台黑猫',
        content: reviseRes.jsonOut.content + '\n- 控制台未刷新保存',
        expectedSha256: getRes.jsonOut.sha256,
      },
    });
    assert.equal(conflictUpdate.statusCode, 409);
    assert.equal(conflictUpdate.jsonOut.code, 'ERR_ROLE_SHA256_MISMATCH');
    assert.equal(conflictUpdate.jsonOut.currentSha256, externalSha);
    assert.equal(roleFiles.readRoleContent('天台黑猫'), externalDoc, '409 拦截时严禁覆盖磁盘外部修改');

    // 用户确认 forceOverwrite: true -> 先把磁盘外部版本存为 before_force_overwrite 快照再保存
    const forcedDoc = externalDoc + '- 合并后最终版本。\n';
    const forcedUpdate = await invokeRoute(adminHandler, {
      method: 'POST',
      urlStr: '/api/roles/update',
      bodyObj: {
        name: '天台黑猫',
        content: forcedDoc,
        expectedSha256: getRes.jsonOut.sha256,
        forceOverwrite: true,
      },
    });
    assert.equal(forcedUpdate.statusCode, 200);
    assert.equal(forcedUpdate.jsonOut.sha256, computeRoleContentSha256(forcedDoc));

    const snapsAfterForce = listRoleSnapshots(snapshotsDir, '天台黑猫');
    assert.equal(snapsAfterForce.length, 2);
    assert.equal(snapsAfterForce[0].reason, 'before_force_overwrite');

    // 读取历史快照全文预览
    const snapPreview = await invokeRoute(adminHandler, {
      method: 'GET',
      urlStr: `/api/roles/snapshot-content?name=${encodeURIComponent('天台黑猫')}&snapshotId=${encodeURIComponent(snapsAfterForce[0].id)}`,
    });
    assert.equal(snapPreview.statusCode, 200);
    assert.equal(snapPreview.jsonOut.snapshot.content, externalDoc);

    // POST /api/roles 兼容本地 .md 文件一键导入新建
    const mdUpsert = await invokeRoute(adminHandler, {
      method: 'POST',
      urlStr: '/api/roles',
      bodyObj: {
        name: '导入测试卡',
        content: '---\nname: 导入测试卡\nanchor: 简短锚点\n---\n# {{char}}\n你好 {{user}}！',
      },
    });
    assert.equal(mdUpsert.statusCode, 200);
    assert.equal(mdUpsert.jsonOut.created, true);
  } finally {
    rmTempDir(tmpRoot);
  }
});

test('2. 分享隐私/画师署名自检器与零依赖 PKZIP 投稿包构建器：PII 自动脱敏、密钥硬阻断与解压还原校验', () => {
  const ownerQq = '123456789';
  const botQq = '987654321';
  const piiCard = [
    '---',
    'schemaVersion: 1',
    'name: 隐私测试猫',
    'tagline: 测试分享前自检',
    '---',
    `我是 {{char}}，主人 QQ ${ownerQq}，机器人账号 ${botQq}，联系手机 13812345678。`,
    '平时日志存放在 /Users/alice_dev/secret-notes 目录，备用群号：76543210。',
  ].join('\n');

  // 未开启 autoRedact 时必须全部作为 blockers 拦截
  const rawAudit = inspectRoleCardForSharing({
    roleName: '隐私测试猫',
    rawContent: piiCard,
    hasAvatar: true,
    avatarFileName: 'role_av_123.webp',
    ownerQq,
    selfUserId: botQq,
    autoRedact: false,
  });
  assert.equal(rawAudit.clean, false);
  const blockerCodes = new Set(rawAudit.blockers.map((b) => b.code));
  assert.ok(blockerCodes.has('PII_OWNER_QQ'));
  assert.ok(blockerCodes.has('PII_BOT_QQ'));
  assert.ok(blockerCodes.has('PII_PHONE'));
  assert.ok(blockerCodes.has('PII_LOCAL_PATH'));
  assert.ok(blockerCodes.has('PII_IM_ACCOUNT'));
  const warnCodes = new Set(rawAudit.warnings.map((w) => w.code));
  assert.ok(warnCodes.has('MISSING_AUTHOR'));
  assert.ok(warnCodes.has('MISSING_LICENSE'));
  assert.ok(warnCodes.has('MISSING_AVATAR_CREDIT'));

  // 未脱敏直接打包应抛 422 ERR_SHARE_PRIVACY_BLOCKED
  assert.throws(
    () => buildSoulCardsSubmissionZip({
      roleName: '隐私测试猫',
      rawContent: piiCard,
      avatarBuffer: makeTinyWebpBuffer(3),
      ownerQq,
      selfUserId: botQq,
      autoRedact: false,
    }),
    (err) => err?.code === 'ERR_SHARE_PRIVACY_BLOCKED' && err?.statusCode === 422,
  );

  // 开启 autoRedact 并补齐作者/协议/头像署名与 anchor 后，应完全脱敏并成功构建标准投稿包 ZIP
  const pack = buildSoulCardsSubmissionZip({
    roleName: '隐私测试猫',
    rawContent: piiCard,
    lang: 'zh-CN',
    category: 'companion',
    githubHandle: '@LeisureTester',
    avatarBuffer: makeTinyWebpBuffer(5),
    avatarFileName: 'avatar.webp',
    ownerQq,
    selfUserId: botQq,
    autoRedact: true,
    patchMeta: {
      id: 'privacy-test-neko',
      author: 'LeisureTester',
      license: 'CC-BY-4.0',
      avatarCredit: 'Original illustration by @ArtistX',
      anchor: '隐私测试猫：金瞳短毛猫搭档，说话利落克制。',
      tags: ['猫系', '测试'],
    },
  });
  assert.equal(pack.ok, true);
  assert.equal(pack.slug, 'privacy-test-neko');
  assert.equal(pack.audit.clean, true);
  assert.equal(pack.audit.readyForPr, true);
  assert.ok(!pack.audit.shareMarkdown.includes(ownerQq));
  assert.ok(!pack.audit.shareMarkdown.includes('13812345678'));
  assert.ok(!pack.audit.shareMarkdown.includes('/Users/alice_dev'));

  // 用内置 PKZIP 读取器解压并逐文件校验结构与 SHA-256
  const entries = readZipEntriesFromBuffer(pack.zipBuffer);
  assert.ok(entries.has('cards/characters/privacy-test-neko/meta.json'));
  assert.ok(entries.has('cards/characters/privacy-test-neko/card.zh-CN.md'));
  assert.ok(entries.has('cards/characters/privacy-test-neko/SUBMISSION_CHECKLIST.md'));
  assert.ok(entries.has('cards/characters/privacy-test-neko/avatar.webp'));

  const metaJson = JSON.parse(entries.get('cards/characters/privacy-test-neko/meta.json').toString('utf8'));
  const cardMdBuf = entries.get('cards/characters/privacy-test-neko/card.zh-CN.md');
  const avatarBuf = entries.get('cards/characters/privacy-test-neko/avatar.webp');
  assert.equal(metaJson.id, 'privacy-test-neko');
  assert.equal(metaJson.author.github, 'LeisureTester');
  assert.equal(metaJson.license, 'CC-BY-4.0');
  assert.equal(metaJson.variants['zh-CN'].sha256, createHash('sha256').update(cardMdBuf).digest('hex'));
  assert.equal(metaJson.avatar.sha256, createHash('sha256').update(avatarBuf).digest('hex'));

  // 即使开启 autoRedact，若卡片内含真实密钥凭据，依然必须硬阻断禁止导出！
  const fakeSecret = 'sk-' + 'a1'.repeat(14);
  const secretAudit = inspectRoleCardForSharing({
    roleName: '含密钥卡',
    rawContent: `---\nname: 含密钥卡\n---\n密钥是 ${fakeSecret}`,
    autoRedact: true,
  });
  assert.equal(secretAudit.clean, false);
  assert.ok(secretAudit.blockers.some((b) => b.code === 'SECRET_TOKEN_DETECTED'));
});

test('3. 零常驻 Token IDE 技能与 scripts/soul-card-cli.mjs 子进程全生命周期闭环验证', () => {
  const skillPath = path.join(REPO_ROOT, 'skills', 'soul-card-studio', 'SKILL.md');
  assert.ok(fs.existsSync(skillPath), 'skills/soul-card-studio/SKILL.md 必须存在');
  const skillText = fs.readFileSync(skillPath, 'utf8');
  assert.match(skillText, /^---\r?\nname:\s*soul-card-studio\r?\n/m);
  assert.ok(skillText.includes('soul-card-cli.mjs'));

  const tmpDataDir = makeTempDir('agy-soul-cli-');
  try {
    const cliScript = path.join(REPO_ROOT, 'scripts', 'soul-card-cli.mjs');
    const avatarTmp = path.join(tmpDataDir, 'cli-avatar.webp');
    const mdTmp = path.join(tmpDataDir, 'draft-card.md');
    const zipOut = path.join(tmpDataDir, 'exported-pack.zip');
    fs.writeFileSync(avatarTmp, makeTinyWebpBuffer(21));
    fs.writeFileSync(mdTmp, [
      '---',
      'schemaVersion: 1',
      'id: cli-neko',
      'name: 终端猫酱',
      'tagline: 由 IDE CLI 零常驻共创生成的猫搭档',
      'anchor: 终端猫酱：短句利落、首尾轻喵。',
      '---',
      '# {{char}}\n\n第一版台词：你好呀 {{user}}！',
    ].join('\n'), 'utf8');

    // 1) write 新建并绑定头像、同步生图本人参考图、预选试聊会话
    const writeOut1 = JSON.parse(execFileSync(
      process.execPath,
      [
        cliScript, 'write',
        '--data-dir', tmpDataDir,
        '--name', '终端猫酱',
        '--file', mdTmp,
        '--avatar', avatarTmp,
        '--avatar-credit', 'CLI Original',
        '--author', 'CliAuthor',
        '--license', 'CC-BY-4.0',
        '--sync-self-ref',
        '--session', 'private:556677',
      ],
      { encoding: 'utf8' },
    ));
    assert.equal(writeOut1.ok, true);
    assert.equal(writeOut1.created, true);
    assert.equal(writeOut1.selfRefSync?.synced, true);
    assert.equal(writeOut1.appliedSession, 'private:556677');
    const shaV1 = writeOut1.sha256;

    // 2) write 更新第二版台词（带正确 expected-sha256，自动生成 before_cli_edit 快照）
    const writeOut2 = JSON.parse(execFileSync(
      process.execPath,
      [
        cliScript, 'write',
        '--data-dir', tmpDataDir,
        '--name', '终端猫酱',
        '--content', '---\nschemaVersion: 1\nid: cli-neko\nname: 终端猫酱\nauthor: CliAuthor\nlicense: CC-BY-4.0\navatar: ' + writeOut1.avatarFile + '\navatarCredit: CLI Original\nanchor: 第二版锚点\n---\n# {{char}}\n\n第二版修改后台词。',
        '--expected-sha256', shaV1,
      ],
      { encoding: 'utf8' },
    ));
    assert.equal(writeOut2.ok, true);
    assert.equal(writeOut2.snapshotSaved?.saved, true);

    // 3) 用过期的 shaV1 再次写入 -> 必须以退出码 2 报错 ERR_ROLE_SHA256_MISMATCH
    let conflictExitCode = 0;
    let conflictStdout = '';
    try {
      execFileSync(
        process.execPath,
        [
          cliScript, 'write',
          '--data-dir', tmpDataDir,
          '--name', '终端猫酱',
          '--content', '# 过期覆盖尝试',
          '--expected-sha256', shaV1,
        ],
        { encoding: 'utf8' },
      );
    } catch (err) {
      conflictExitCode = err.status;
      conflictStdout = String(err.stdout || '');
    }
    assert.equal(conflictExitCode, 2);
    assert.equal(JSON.parse(conflictStdout).code, 'ERR_ROLE_SHA256_MISMATCH');

    // 4) 更换新头像后回滚到第一版快照 -> 台词回到第一版，但保留最新绑定头像！
    const avatarTmp2 = path.join(tmpDataDir, 'cli-avatar-v2.webp');
    fs.writeFileSync(avatarTmp2, makeTinyWebpBuffer(99));
    const avUpdateOut = JSON.parse(execFileSync(
      process.execPath,
      [cliScript, 'write', '--data-dir', tmpDataDir, '--name', '终端猫酱', '--avatar', avatarTmp2],
      { encoding: 'utf8' },
    ));
    assert.notEqual(avUpdateOut.avatarFile, writeOut1.avatarFile);

    const inspectOut = JSON.parse(execFileSync(
      process.execPath,
      [cliScript, 'inspect', '--data-dir', tmpDataDir, '--name', '终端猫酱'],
      { encoding: 'utf8' },
    ));
    assert.ok(inspectOut.snapshots.length >= 1);
    const v1Snap = inspectOut.snapshots.find((s) => s.preview.includes('第一版台词')) || inspectOut.snapshots[inspectOut.snapshots.length - 1];

    const rbOut = JSON.parse(execFileSync(
      process.execPath,
      [cliScript, 'rollback', '--data-dir', tmpDataDir, '--name', '终端猫酱', '--snapshot', v1Snap.id],
      { encoding: 'utf8' },
    ));
    assert.equal(rbOut.ok, true);
    assert.equal(rbOut.keptCurrentAvatar, true);

    const afterRbInspect = JSON.parse(execFileSync(
      process.execPath,
      [cliScript, 'inspect', '--data-dir', tmpDataDir, '--name', '终端猫酱'],
      { encoding: 'utf8' },
    ));
    assert.ok(afterRbInspect.content.includes('第一版台词'));
    assert.equal(afterRbInspect.avatarFile, avUpdateOut.avatarFile, '回滚旧版台词时必须保留当前最新头像');

    // 5) CLI 一键导出标准投稿包 .zip
    const packOut = JSON.parse(execFileSync(
      process.execPath,
      [cliScript, 'export-pack', '--data-dir', tmpDataDir, '--name', '终端猫酱', '--out', zipOut],
      { encoding: 'utf8' },
    ));
    assert.equal(packOut.ok, true);
    assert.equal(packOut.readyForPr, true);
    assert.ok(fs.existsSync(zipOut));
    const zipEntries = readZipEntriesFromBuffer(fs.readFileSync(zipOut));
    assert.ok(zipEntries.has('cards/characters/cli-neko/meta.json'));
  } finally {
    rmTempDir(tmpDataDir);
  }
});

test('4. 控制台单文件内联构建与 UI 规范校验（共创面板、试聊绑定栏、anchor 快捷栏、分享投稿抽屉）', () => {
  const bundledHtml = buildMcpConsoleHtml();
  for (const requiredId of [
    'openRoleCoCreateBtn',
    'roleCoCreateDetails',
    'roleTrialBindBar',
    'roleMetaQuickDetails',
    'roleQuickAnchorInput',
    'roleOpenShareBtn',
    'roleShareDrawerBox',
    'roleExportPackZipBtn',
  ]) {
    assert.ok(bundledHtml.includes(`id="${requiredId}"`), `MCP 单文件控制台必须包含 #${requiredId}`);
  }

  const componentsCss = fs.readFileSync(path.join(REPO_ROOT, 'public', 'styles', 'components.css'), 'utf8');
  assert.ok(!componentsCss.includes('data-theme-variant'), 'components.css 严禁引入 data-theme-variant 选择器');
  assert.ok(componentsCss.includes('.soul-cocreate-grid') && componentsCss.includes('.soul-share-box'));

  const prompts = buildCoCreatePrompts({ mode: 'create', prompt: '冷面热心的夜巡猫', hasImage: true });
  const fallbackAssembled = assembleCoCreatedCardMarkdown('', {
    roleName: '夜巡猫',
    fallbackOpts: { mode: 'create', prompt: '冷面热心的夜巡猫', hasImage: true },
  });
  assert.ok(prompts.userPrompt.includes('附带角色参考图'));
  assert.equal(fallbackAssembled.usedFallback, true);
  const parsedFallback = extractRoleMetadata(fallbackAssembled.markdown, '夜巡猫');
  assert.ok(parsedFallback.anchor.includes('夜巡猫'));
});
