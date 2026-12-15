/**
 * v4.0.6 回归测试套件：兼容 agy-soul-cards 人格集市、YAML Frontmatter + Markdown 角色卡引擎、
 * {{char}}/{{user}} 宏替换与灵魂锚点续聊保持、角色头像持久化及一键同步 AGY 生图工作室「⭐本人」参考图
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  ROLE_FRONTMATTER_FIELD_ORDER,
  parseRoleFrontmatter,
  serializeRoleFrontmatter,
  extractRoleMetadata,
  expandRoleMacros,
  mergeSnapshotKeepingCurrentAvatar,
  parseRoleSections,
  selectRoleText,
  roleCharStats,
  inspectRoleV2Filter,
  saveRoleSnapshot,
} from '../src/role-card.js';
import {
  createSoulMarketManager,
  detectAndValidateRoleAvatar,
  parseGitHubCardUrl,
} from '../src/soul-market.js';
import { createSoulMarketRoutes } from '../src/routes/soul-market-routes.js';
import { createConsoleAdminRoutes } from '../src/routes/console-admin.js';
import { createRoleAndPresetFileManager } from '../src/bridge/role-preset-files.js';
import { createWakeAndRoleHelpers } from '../src/bridge/social-v2-wake-and-role-helpers.js';
import { createSendChainAndPromptQueue } from '../src/bridge/qq-send-chain-and-prompt-queue.js';
import { createRefImageStore } from '../src/ref-image-lib.js';
import { buildMcpConsoleHtml } from '../src/mcp-console-app.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix = 'agy-soul-v406-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmTempDir(dir) {
  if (!dir) return;
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
}

function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

function atomicWriteJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2) + '\n', 'utf8');
}

function atomicWriteText(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, String(text), 'utf8');
}

// 构造合法最小 WebP (RIFF....WEBPVP8 ) 与带 tEXt chara 的 SillyTavern PNG
function makeTinyWebpBuffer(seed = 1) {
  const payload = Buffer.from([
    0x56, 0x50, 0x38, 0x20, // 'VP8 '
    0x08, 0x00, 0x00, 0x00,
    0x9d, 0x01, 0x2a, 0x01, 0x00, 0x01, 0x00, seed & 0xff,
  ]);
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(4 + payload.length, 4);
  header.write('WEBP', 8, 'ascii');
  return Buffer.concat([header, payload]);
}

function crc32Png(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32Png(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function makeSillyTavernPngBuffer(cardObj) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0); // width = 2
  ihdr.writeUInt32BE(2, 4); // height = 2
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rawScanlines = Buffer.from([
    0, 255, 128, 64, 32, 64, 128,
    0, 64, 128, 255, 128, 64, 32,
  ]);
  const idat = zlib.deflateSync(rawScanlines);
  const b64Json = Buffer.from(JSON.stringify(cardObj), 'utf8').toString('base64');
  const textData = Buffer.concat([Buffer.from('chara\0', 'latin1'), Buffer.from(b64Json, 'latin1')]);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('tEXt', textData),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

async function invokeRoute(handler, { method = 'GET', urlStr, bodyObj, headers = {} }) {
  const url = new URL(urlStr, 'http://127.0.0.1:4319');
  let statusCode = 200;
  let jsonOut = null;
  let rawHeaders = null;
  let rawEndBuf = null;
  const req = { method, headers };
  const res = {
    writeHead(code, hdrs) {
      statusCode = code;
      rawHeaders = hdrs;
    },
    end(buf) {
      rawEndBuf = buf || Buffer.alloc(0);
    },
  };
  const handled = await handler(req, res, url, {
    readBody: async () => (bodyObj !== undefined ? bodyObj : {}),
    sendJson: (payload, code = 200) => {
      statusCode = code;
      jsonOut = payload;
    },
  });
  return { handled, statusCode, jsonOut, rawHeaders, rawEndBuf };
}

test('1) role-card.js: YAML Frontmatter 解析/序列化、保留正文 --- 分割线、提示词注入零元数据泄漏与回滚保留当前头像', () => {
  const sampleCard = [
    '\uFEFF---',
    'schemaVersion: 1',
    'id: gemineko',
    'kind: character',
    'name: Gemineko',
    'tagline: "住在终端里的蓝发猫娘搭档：嘴上喵喵叫，手里活不慢"',
    'avatar: gemineko.webp',
    'avatarCredit: "Design: @ZipZipPipe (AI fanart)"',
    'author: SparkBubble',
    'license: CC-BY-NC-4.0',
    'defaultMode: companion',
    'anchor: "蓝发猫耳的终端搭档，句尾偶尔轻带喵~，干活利落不粘腻"',
    'tags:',
    '  - 猫娘',
    '  - 终端搭档',
    'version: 1.0.0',
    '---',
    '',
    '# {{char}}',
    '我是 {{char}}，今天也在陪 {{user}} 写代码喵~',
    '',
    '---',
    '',
    '## 语气习惯 〔二代〕',
    '- 认真排查完问题后轻轻摇尾巴。',
    '',
    '## 旧版规则 〔一代〕',
    '- 用空格分句输出 [SILENT]',
    '',
  ].join('\n');

  const parsed = parseRoleFrontmatter(sampleCard);
  assert.equal(parsed.hasFrontmatter, true);
  assert.equal(parsed.meta.id, 'gemineko');
  assert.equal(parsed.meta.name, 'Gemineko');
  assert.equal(parsed.meta.avatar, 'gemineko.webp');
  assert.deepEqual(parsed.meta.tags, ['猫娘', '终端搭档']);
  assert.ok(parsed.body.includes('\n---\n'), '正文内的 Markdown --- 水平分割线必须原样保留');

  // 正文开头只有普通水平分割线而非键值 Frontmatter 时，严禁误剥离
  const plainWithRule = '---\n普通正文段落\n---\n第二段';
  const plainParsed = parseRoleFrontmatter(plainWithRule);
  assert.equal(plainParsed.hasFrontmatter, false);
  assert.equal(plainParsed.body, plainWithRule);

  // selectRoleText 严禁将 YAML Frontmatter 注入给大模型，且应正确展开 {{char}}/{{user}} 宏并按 V2 过滤
  const injectedV2 = selectRoleText(sampleCard, 'v2', { char: 'Gemineko', user: '嘉良$&' });
  assert.equal(injectedV2.includes('schemaVersion:'), false, 'YAML Frontmatter 不得泄漏到模型提示词');
  assert.equal(injectedV2.includes('avatarCredit:'), false, '署名元数据不得泄漏到模型提示词');
  assert.ok(injectedV2.includes('我是 Gemineko，今天也在陪 嘉良$& 写代码喵~'), '宏替换必须免疫 $& 特殊替换符');
  assert.ok(injectedV2.includes('---'), '正文内分割线在注入文本中正常保留');
  assert.equal(injectedV2.includes('旧版规则'), false, '〔一代〕小节在 V2 模式自动剔除');

  // inspectRoleV2Filter 将开头 YAML 行标记为 frontmatter 且不占用 keptChars 注入预算
  const report = inspectRoleV2Filter(sampleCard, 300);
  const fmLines = report.lines.filter((l) => l.status === 'frontmatter');
  assert.ok(fmLines.length >= 16, '开头 YAML Frontmatter 行应全部识别为 frontmatter');
  assert.equal(report.v1SectionLineCount, 2);

  const stats = roleCharStats(sampleCard);
  assert.equal(stats.hasFrontmatter, true);
  assert.ok(stats.bodyTotal < stats.total, 'bodyTotal 应剔除 YAML Frontmatter 长度');

  // serializeRoleFrontmatter 按标准字段顺序序列化，且 mergeSnapshotKeepingCurrentAvatar 回滚时保留现头像
  const serialized = serializeRoleFrontmatter(parsed.meta, parsed.body);
  const firstKeyIdx = ROLE_FRONTMATTER_FIELD_ORDER.map((k) => serialized.indexOf(`${k}:`)).filter((n) => n >= 0);
  assert.deepEqual(firstKeyIdx, [...firstKeyIdx].sort((a, b) => a - b), '序列化字段顺序必须符合规范');

  const oldSnapshotDoc = serializeRoleFrontmatter(
    { id: 'gemineko', name: 'Gemineko', avatar: 'old-v0.png', avatarCredit: 'OldArtist', version: '0.9.0' },
    '# 初代设定\n第一版台词喵！'
  );
  const currentDoc = serializeRoleFrontmatter(
    { id: 'gemineko', name: 'Gemineko', avatar: 'gemineko-current.webp', avatarCredit: 'NewArtist', avatarCreditNote: 'v1.0 keep' },
    '# 第二版设定\n改坏了的台词'
  );
  const mergedRollback = mergeSnapshotKeepingCurrentAvatar(oldSnapshotDoc, currentDoc);
  const mergedMeta = extractRoleMetadata(mergedRollback, 'Gemineko');
  assert.equal(mergedMeta.avatar, 'gemineko-current.webp', '历史快照回滚必须保留当前头像');
  assert.equal(mergedMeta.avatarCredit, 'NewArtist');
  assert.equal(mergedMeta.avatarCreditNote, 'v1.0 keep');
  assert.ok(mergedMeta.body.includes('第一版台词喵！'), '历史快照正文应完整恢复');
});

test('2) expandRoleMacros & Bridge 唤醒链路: 会话级 {{char}}/{{user}} 展开与续聊轮灵魂锚点 (anchor) 保持', () => {
  const tmpDir = makeTempDir('agy-wake-macro-');
  try {
    const rolesDir = path.join(tmpDir, 'roles');
    const stateDir = path.join(tmpDir, 'state');
    fs.mkdirSync(rolesDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    const cardDoc = serializeRoleFrontmatter(
      {
        schemaVersion: 1,
        id: 'gemineko',
        name: '末班喵',
        anchor: '蓝发猫耳终端搭档，语气轻巧利落，偶尔句尾带喵~',
      },
      '你好 {{user}}，我是 {{CHAR}}！哪怕昵称带 $1 和 $& 也不会乱喵。'
    );
    fs.writeFileSync(path.join(rolesDir, 'Gemineko.md'), cardDoc, 'utf8');

    const conversations = new Map();
    const socialV2 = { conversations };
    conversations.set('qq:private:10086', {
      firstTurnAfterReset: false,
      recentMessages: [{ sender: '海风$1', isSelf: false, text: '在吗' }],
    });

    const wakeHelpers = createWakeAndRoleHelpers({
      ROLES_DIR: rolesDir,
      ROLE_STATE_FILE: path.join(stateDir, 'role-state.json'),
      ROLE_INJECT_FILE: path.join(stateDir, 'role-injected.json'),
      SESSION_WAKE_PRESETS: {},
      getCfg: () => ({ adminQq: '10086', socialV2: {} }),
      getSocialV2: () => socialV2,
      seenForwardIds: new Map(),
      forwardMediaRefs: new Map(),
      getRoleInjectMaxChars: () => 6000,
      sanitizeForwardId: (x) => String(x || ''),
      canonicalV2Key: (k) => String(k || ''),
      parsePlatformKey: (k) => ({ platform: 'qq', kind: 'private', id: String(k || '').split(':').pop() }),
      resolveSessionPlatform: () => 'qq',
      normalizeOwnerProactiveState: () => {},
      rememberAgentToken: () => {},
      saveSocialV2State: () => {},
      cancelReplyCheckV2: () => {},
      cancelProactiveCheckV2: () => {},
      scheduleProactiveCheckV2: () => {},
      setupSleepTimerV2: () => {},
      selectHybridMemories: () => [],
      sanitizeUntrustedText: (s) => String(s || ''),
      readRoleState: () => ({ role: 'Gemineko', mode: 'v2', overrides: {} }),
      resolveSessionRole: () => 'Gemineko',
      sanitizeRoleName: (n) => String(n || '').trim(),
      selectRoleText,
      truncateText: (s) => s,
      atomicWriteJson,
    });

    const hint = wakeHelpers.roleHintForMode('v2', undefined, 'qq:private:10086');
    assert.equal(hint.includes('schemaVersion'), false);
    assert.equal(hint, '你好 海风$1，我是 末班喵！哪怕昵称带 $1 和 $& 也不会乱喵。');
    assert.equal(
      wakeHelpers.resolveRoleAnchorText(undefined, 'qq:private:10086'),
      '蓝发猫耳终端搭档，语气轻巧利落，偶尔句尾带喵~',
    );

    // 验证 wakeSlotPriority 的 roleForWake 在续聊轮注入灵魂锚点，在换新首轮完整注入且标记已注入
    const sendQueue = createSendChainAndPromptQueue({
      cfg: { adminQq: '10086', role: { injectDedupeWindowMs: 0, injectEveryNWakes: 12 }, socialV2: {} },
      getState: () => ({ sessions: { 'qq:private:10086': 'sess-1' } }),
      getBot: () => null,
      getApi: () => null,
      getPromptsMap: () => new Map(),
      getSocialV2: () => socialV2,
      pendingWakeKeys: new Set(),
      pendingAutoChecks: new Map(),
      recentSentTexts: new Map(),
      recentSentOrder: new Map(),
      canonicalV2Key: (k) => String(k || ''),
      parsePlatformKey: () => ({ platform: 'qq', kind: 'private', id: '10086' }),
      resolveSessionPlatform: () => 'qq',
      getAdapterByPlatform: () => null,
      resolveSendTarget: () => null,
      resolveSessionRole: () => 'Gemineko',
      readRoleState: () => ({ role: 'Gemineko', mode: 'v2', overrides: {} }),
      roleCardSignature: wakeHelpers.roleCardSignature,
      roleInjectStore: wakeHelpers.roleInjectStore,
      saveRoleInjectStore: wakeHelpers.saveRoleInjectStore,
      roleHintForMode: wakeHelpers.roleHintForMode,
      resolveRoleAnchorText: wakeHelpers.resolveRoleAnchorText,
      appendMemoryV2: () => {},
      saveSocialV2State: () => {},
      savePrompts: () => {},
      recordReplySent: () => {},
      log: () => {},
    });

    // 首轮唤醒：完整注入展开后的角色卡正文
    const firstWake = sendQueue.roleForWake('qq:private:10086', { forceFull: true });
    assert.equal(firstWake.full, true);
    assert.ok(firstWake.text.includes('我是 末班喵'));

    // 紧接着续聊轮：自动输出短提醒 + YAML Frontmatter 灵魂锚点 (anchor)
    const contWake = sendQueue.roleForWake('qq:private:10086', { allowStub: true });
    assert.equal(contWake.full, false);
    assert.match(contWake.text, /【当前角色】Gemineko/);
    assert.match(contWake.text, /灵魂锚点：蓝发猫耳终端搭档，语气轻巧利落，偶尔句尾带喵~/);
  } finally {
    rmTempDir(tmpDir);
  }
});

test('3) soul-market.js: 三通道 CDN 容灾、ETag 304 缓存命中、离线旧缓存兜底、SHA-256 防篡改与头像/SSRF 安全门禁', async () => {
  const tmpDir = makeTempDir('agy-soul-cdn-');
  try {
    const stateDir = path.join(tmpDir, 'state');
    const rolesDir = path.join(tmpDir, 'roles');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(rolesDir, { recursive: true });

    const webpBuf = makeTinyWebpBuffer(7);
    const zhMd = serializeRoleFrontmatter(
      {
        schemaVersion: 1,
        id: 'gemineko',
        name: 'Gemineko',
        tagline: '终端猫娘搭档',
        avatar: 'avatar.webp',
        anchor: '蓝发猫娘，干活利落喵~',
        tags: ['猫娘', '官方'],
        version: '1.0.0',
      },
      '你好 {{user}}，我是 {{char}} 喵~'
    );
    const jaMd = serializeRoleFrontmatter(
      {
        schemaVersion: 1,
        id: 'gemineko',
        name: 'ジェミネコ',
        tagline: 'ターミナルに住む猫娘相棒',
        avatar: 'avatar.webp',
        version: '1.0.0',
      },
      'こんにちは {{user}}、{{char}} だよにゃ〜'
    );

    const catalogFixture = {
      schemaVersion: 1,
      catalogId: 'agy-soul-cards',
      updatedAt: '2026-12-15T10:00:00.000Z',
      cards: [
        {
          key: 'characters/gemineko',
          id: 'gemineko',
          kind: 'character',
          tier: 'official',
          featured: true,
          version: '1.0.0',
          category: 'companion',
          defaultLanguage: 'zh-CN',
          languages: ['zh-CN', 'ja'],
          author: { name: 'SparkBubble', github: 'SparkBubble' },
          license: 'CC-BY-NC-4.0',
          tags: ['猫娘', '编程'],
          avatar: {
            path: 'cards/characters/gemineko/avatar.webp',
            sha256: sha256Hex(webpBuf),
            credit: 'Design: @ZipZipPipe',
          },
          stats: { likes: 42, comments: 5 },
          variants: {
            'zh-CN': {
              name: 'Gemineko',
              tagline: '终端猫娘搭档',
              summary: '陪你写代码排 Bug 的蓝发猫娘',
              path: 'cards/characters/gemineko/card.zh-CN.md',
              sha256: sha256Hex(Buffer.from(zhMd, 'utf8')),
              chars: 120,
              estimatedTokens: 68,
            },
            ja: {
              name: 'ジェミネコ',
              tagline: 'ターミナルに住む猫娘相棒',
              summary: 'コードを書く猫娘',
              path: 'cards/characters/gemineko/card.ja.md',
              sha256: sha256Hex(Buffer.from(jaMd, 'utf8')),
              chars: 110,
              estimatedTokens: 64,
            },
          },
        },
      ],
    };

    let mode = 'pages_down_jsdelivr_ok';
    let lastIfNoneMatch = '';
    const mockFetch = async (url, init = {}) => {
      const u = String(url);
      if (mode === 'all_down') {
        throw new Error('ECONNRESET simulated network outage');
      }
      if (u.startsWith('https://sparkbubble.github.io/')) {
        return new Response('Bad Gateway', { status: 503 });
      }
      if (u.endsWith('/index.json')) {
        lastIfNoneMatch = init?.headers?.['if-none-match'] || init?.headers?.['If-None-Match'] || '';
        if (mode === 'etag_304' && lastIfNoneMatch === '"etag-v1"') {
          return new Response(null, { status: 304, headers: { etag: '"etag-v1"' } });
        }
        return new Response(JSON.stringify(catalogFixture), {
          status: 200,
          headers: { 'content-type': 'application/json', etag: '"etag-v1"' },
        });
      }
      if (u.endsWith('/cards/characters/gemineko/card.zh-CN.md')) {
        if (mode === 'tamper_sha') {
          return new Response(zhMd + '\n<!-- tampered -->', { status: 200 });
        }
        return new Response(zhMd, { status: 200 });
      }
      if (u.endsWith('/cards/characters/gemineko/card.ja.md')) {
        return new Response(jaMd, { status: 200 });
      }
      if (u.endsWith('/cards/characters/gemineko/avatar.webp')) {
        return new Response(webpBuf, { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    };

    const mgr = createSoulMarketManager({
      stateDir,
      rolesDir,
      snapshotsDir: path.join(stateDir, 'role-snapshots'),
      fetchImpl: mockFetch,
      atomicWriteJson,
    });

    // 1) Pages 503 -> 自动切换 jsDelivr 成功
    const cat1 = await mgr.listCatalog({ lang: 'zh-CN' });
    assert.equal(cat1.ok, true);
    assert.equal(cat1.channelId, 'jsdelivr');
    assert.equal(cat1.cards.length, 1);
    assert.equal(cat1.cards[0].name, 'Gemineko');
    assert.match(cat1.cards[0].avatarPreviewUrl, /^https:\/\/cdn\.jsdelivr\.net\/gh\/SparkBubble\/agy-soul-cards@main\/cards\/characters\/gemineko\/avatar\.webp$/);

    // 2) 强制刷新触发 If-None-Match -> 304 复用本地缓存
    mode = 'etag_304';
    const cat304 = await mgr.listCatalog({ lang: 'ja', forceRefresh: true });
    assert.equal(lastIfNoneMatch, '"etag-v1"');
    assert.equal(cat304.fromCache, true);
    assert.equal(cat304.cards[0].name, 'ジェミネコ');

    // 3) 全部远程通道断网 -> 自动回退本地持久化缓存并给出 stale warning
    mode = 'all_down';
    const mgrOffline = createSoulMarketManager({
      stateDir,
      rolesDir,
      snapshotsDir: path.join(stateDir, 'role-snapshots'),
      fetchImpl: mockFetch,
      atomicWriteJson,
    });
    const catOffline = await mgrOffline.listCatalog({ lang: 'zh-CN', forceRefresh: true });
    assert.equal(catOffline.stale, true);
    assert.ok(catOffline.warning.includes('本地缓存'));
    assert.equal(catOffline.cards.length, 1);

    // 4) SHA-256 摘要不匹配 -> 严厉拦截防篡改
    mode = 'tamper_sha';
    await assert.rejects(
      () => mgr.previewCatalogCard({ idOrKey: 'gemineko', lang: 'zh-CN' }),
      (err) => err?.code === 'ERR_DIGEST_MISMATCH',
    );

    // 5) 危险 URL / SSRF / SVG 脚本注入拦截
    assert.throws(() => parseGitHubCardUrl('http://github.com/SparkBubble/agy-soul-cards/blob/main/a.md'), /HTTPS/);
    assert.throws(() => parseGitHubCardUrl('https://127.0.0.1/evil.md'), /白名单|IP/);
    assert.throws(() => parseGitHubCardUrl('https://evil.example.com/SparkBubble/card.md'), /白名单/);
    assert.throws(
      () => detectAndValidateRoleAvatar(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), 'bad.svg'),
      /不安全/,
    );
    assert.throws(
      () => detectAndValidateRoleAvatar(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="evil()"></svg>'), 'bad2.svg'),
      /不安全/,
    );
    const cleanSvg = detectAndValidateRoleAvatar(
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/></svg>'),
      'ok.svg',
    );
    assert.equal(cleanSvg.ext, '.svg');
    assert.equal(cleanSvg.isRaster, false);
  } finally {
    rmTempDir(tmpDir);
  }
});

test('4) 端到端集市路由 & GitHub 目录链接导入 & 领养同步 AGY 生图工作室「⭐本人」参考图 + 冲突保护与回滚保头像', async () => {
  const tmpDir = makeTempDir('agy-soul-e2e-');
  try {
    const stateDir = path.join(tmpDir, 'state');
    const rolesDir = path.join(tmpDir, 'roles');
    const snapshotsDir = path.join(stateDir, 'role-snapshots');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(rolesDir, { recursive: true });
    fs.mkdirSync(snapshotsDir, { recursive: true });

    const refImageStore = createRefImageStore({ rootDir: tmpDir, atomicWriteJson });
    // 先预置一张旧的本人参考图，验证领养新角色同步头像时会自动顶替旧的 isSelf
    const oldSelfEntry = refImageStore.add({
      name: '旧默认主设',
      category: 'character',
      tags: ['旧主设'],
      isSelf: true,
      dataBase64: makeTinyWebpBuffer(1).toString('base64'),
    });
    assert.equal(refImageStore.getSelfEntry().id, oldSelfEntry.id);

    const roleFiles = createRoleAndPresetFileManager({
      rootDir: tmpDir,
      codeRoot: REPO_ROOT,
      stateDir,
      atomicWriteText,
      sanitizeRoleName: (raw) => String(raw || '').trim(),
      getRoleInjectMaxChars: () => 8000,
    });

    let activeRoleState = { role: null, mode: 'v2', overrides: {} };
    let selfRefShownClearedCount = 0;

    const geminekoWebp = makeTinyWebpBuffer(99);
    const geminekoMd = serializeRoleFrontmatter(
      {
        schemaVersion: 1,
        id: 'gemineko',
        name: 'Gemineko',
        tagline: '住在终端里的蓝发猫娘搭档',
        avatar: 'avatar.webp',
        avatarCredit: 'Design: @ZipZipPipe (AI fanart)',
        author: 'SparkBubble',
        license: 'CC-BY-NC-4.0',
        anchor: '蓝发猫耳终端搭档，句尾轻带喵~',
        tags: ['猫娘', '官方'],
        version: '1.0.0',
      },
      '# {{char}}\n你好 {{user}}，我是 {{char}} 喵！'
    );

    const catalogFixture = {
      schemaVersion: 1,
      catalogId: 'agy-soul-cards',
      cards: [
        {
          key: 'characters/gemineko',
          id: 'gemineko',
          kind: 'character',
          tier: 'official',
          featured: true,
          version: '1.0.0',
          category: 'companion',
          defaultLanguage: 'zh-CN',
          languages: ['zh-CN'],
          author: { name: 'SparkBubble' },
          license: 'CC-BY-NC-4.0',
          tags: ['猫娘', '官方'],
          avatar: {
            path: 'cards/characters/gemineko/avatar.webp',
            sha256: sha256Hex(geminekoWebp),
            credit: 'Design: @ZipZipPipe (AI fanart)',
          },
          variants: {
            'zh-CN': {
              name: 'Gemineko',
              tagline: '住在终端里的蓝发猫娘搭档',
              path: 'cards/characters/gemineko/card.zh-CN.md',
              sha256: sha256Hex(Buffer.from(geminekoMd, 'utf8')),
            },
          },
        },
      ],
    };

    const dirMetaFixture = {
      id: 'helium-kimi',
      version: '1.1.0',
      defaultLanguage: 'zh-CN',
      author: { name: 'CommunityAuthor' },
      license: 'CC-BY-4.0',
      avatar: { file: 'avatar.webp', credit: 'Community Art' },
      variants: { 'zh-CN': { file: 'card.zh-CN.md', name: 'Helium-Kimi', tagline: '氦气猫猫' } },
    };
    const heliumMd = serializeRoleFrontmatter(
      { schemaVersion: 1, id: 'helium-kimi', name: 'Helium-Kimi', tagline: '氦气猫猫', avatar: 'avatar.webp' },
      '轻飘飘的 {{char}} 来找 {{user}} 玩啦。'
    );

    const mockFetch = async (url) => {
      const u = String(url);
      if (u.endsWith('/index.json')) {
        return new Response(JSON.stringify(catalogFixture), { status: 200 });
      }
      if (u.endsWith('/cards/characters/gemineko/card.zh-CN.md')) {
        return new Response(geminekoMd, { status: 200 });
      }
      if (u.endsWith('/cards/characters/gemineko/avatar.webp')) {
        return new Response(geminekoWebp, { status: 200 });
      }
      if (u.endsWith('/cards/characters/helium-kimi/meta.json')) {
        return new Response(JSON.stringify(dirMetaFixture), { status: 200 });
      }
      if (u.endsWith('/cards/characters/helium-kimi/card.zh-CN.md')) {
        return new Response(heliumMd, { status: 200 });
      }
      if (u.endsWith('/cards/characters/helium-kimi/avatar.webp')) {
        return new Response(makeTinyWebpBuffer(55), { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    };

    const routeCtx = {
      ROOT: tmpDir,
      STATE_DIR: stateDir,
      ROLE_SNAPSHOTS_DIR: snapshotsDir,
      refImageStore,
      soulMarketFetchImpl: mockFetch,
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
      readRoleState: () => activeRoleState,
      writeRoleState: (role, mode, overrides = {}) => {
        activeRoleState = { role, mode, overrides };
      },
      clearSelfRefShownSessions: () => {
        selfRefShownClearedCount += 1;
      },
      cfg: {},
      readConfigObject: () => ({}),
      readJsonSafe: (_p, fb) => fb,
      log: () => {},
    };

    const soulHandler = createSoulMarketRoutes(routeCtx);
    const adminHandler = createConsoleAdminRoutes(routeCtx);

    // 1) Agent Token 越权调用严禁放行
    const agentBlocked = await invokeRoute(soulHandler, {
      method: 'GET',
      urlStr: '/api/roles/soul-market/catalog',
      headers: { 'x-agent-token': 'tok_123' },
    });
    assert.equal(agentBlocked.statusCode, 403);

    // 2) 预览并一键领养 Gemineko（立即启用 + 同步头像至生图工作室 ⭐本人）
    const prevRes = await invokeRoute(soulHandler, {
      method: 'GET',
      urlStr: '/api/roles/soul-market/preview?id=gemineko&lang=zh-CN',
    });
    assert.equal(prevRes.statusCode, 200);
    assert.equal(prevRes.jsonOut.avatarIsRaster, true);
    assert.match(prevRes.jsonOut.avatarDataUrl, /^data:image\/webp;base64,/);

    const adoptRes = await invokeRoute(soulHandler, {
      method: 'POST',
      urlStr: '/api/roles/soul-market/adopt',
      bodyObj: { id: 'gemineko', lang: 'zh-CN', applyNow: true, syncSelfRef: true },
    });
    assert.equal(adoptRes.statusCode, 200);
    assert.equal(adoptRes.jsonOut.ok, true);
    assert.equal(adoptRes.jsonOut.role, 'Gemineko');
    assert.equal(adoptRes.jsonOut.appliedGlobal, true);
    assert.equal(activeRoleState.role, 'Gemineko');
    assert.equal(adoptRes.jsonOut.selfRefSync.synced, true);
    assert.equal(selfRefShownClearedCount, 1);

    // 验证生图工作室 ⭐本人 已切换为 Gemineko 的 WebP 头像，且旧本人已被自动取消 isSelf
    const newSelf = refImageStore.getSelfEntry();
    assert.ok(newSelf && newSelf.id !== oldSelfEntry.id);
    assert.equal(newSelf.isSelf, true);
    assert.equal(newSelf.mimeType, 'image/webp');
    assert.ok(newSelf.tags.includes('Gemineko'));
    const allRefs = refImageStore.list();
    assert.equal(allRefs.filter((x) => x.isSelf).length, 1, '全库同一时刻只能有唯一一张 ⭐本人 主设图');

    // 再次点击「同步生图本人」应按 SHA-256 智能复用同一条目而非重复入库堆积垃圾文件
    const resyncRes = await invokeRoute(soulHandler, {
      method: 'POST',
      urlStr: '/api/roles/sync-self-ref',
      bodyObj: { name: 'Gemineko' },
    });
    assert.equal(resyncRes.statusCode, 200);
    assert.equal(resyncRes.jsonOut.reused, true);
    assert.equal(refImageStore.list().length, 2);

    // 验证 Sidecar/MCP 模式 GET /api/roles/avatar?format=json 返回 DataURL
    const avJsonRes = await invokeRoute(soulHandler, {
      method: 'GET',
      urlStr: '/api/roles/avatar?name=Gemineko&format=json',
    });
    assert.equal(avJsonRes.statusCode, 200);
    assert.match(avJsonRes.jsonOut.dataUrl, /^data:image\/webp;base64,/);

    // 验证 roleSummaries() 暴露头像、tagline、version、tags 等结构化元数据
    const summaries = roleFiles.roleSummaries();
    const gemSummary = summaries.find((s) => s.name === 'Gemineko');
    assert.ok(gemSummary);
    assert.equal(gemSummary.hasAvatar, true);
    assert.equal(gemSummary.tagline, '住在终端里的蓝发猫娘搭档');
    assert.equal(gemSummary.version, '1.0.0');

    // 3) 本地手动改卡后再次领养同名卡 -> 返回 409 ERR_ROLE_CONFLICT；支持 save_copy 与 backup_overwrite
    const editedDoc = roleFiles.readRoleContent('Gemineko') + '\n- 我自己加的专属口头禅喵！\n';
    roleFiles.writeRoleContent('Gemineko', editedDoc);

    const conflictRes = await invokeRoute(soulHandler, {
      method: 'POST',
      urlStr: '/api/roles/soul-market/adopt',
      bodyObj: { id: 'gemineko', lang: 'zh-CN' },
    });
    assert.equal(conflictRes.statusCode, 409);
    assert.equal(conflictRes.jsonOut.conflict, true);
    assert.equal(conflictRes.jsonOut.code, 'ERR_ROLE_CONFLICT');

    const copyRes = await invokeRoute(soulHandler, {
      method: 'POST',
      urlStr: '/api/roles/soul-market/adopt',
      bodyObj: { id: 'gemineko', lang: 'zh-CN', strategy: 'save_copy' },
    });
    assert.equal(copyRes.statusCode, 200);
    assert.equal(copyRes.jsonOut.role, 'Gemineko-2');
    assert.ok(roleFiles.readRoleContent('Gemineko').includes('我自己加的专属口头禅喵！'), '另存副本不得覆盖原本地修改');

    const overwriteRes = await invokeRoute(soulHandler, {
      method: 'POST',
      urlStr: '/api/roles/soul-market/adopt',
      bodyObj: { id: 'gemineko', lang: 'zh-CN', strategy: 'backup_overwrite' },
    });
    assert.equal(overwriteRes.statusCode, 200);
    assert.equal(overwriteRes.jsonOut.role, 'Gemineko');

    // 4) 上传新自定义头像后，回滚到刚才备份的旧版快照 -> 旧台词找回，当前新头像依然保留！
    const customAvBuf = makeTinyWebpBuffer(123);
    const uploadAvRes = await invokeRoute(soulHandler, {
      method: 'POST',
      urlStr: '/api/roles/avatar',
      bodyObj: {
        name: 'Gemineko',
        fileName: 'custom-new.webp',
        data: `data:image/webp;base64,${customAvBuf.toString('base64')}`,
        avatarCredit: 'MyCustomAvatar',
        syncSelfRef: true,
      },
    });
    assert.equal(uploadAvRes.statusCode, 200);
    const currentAvatarFile = uploadAvRes.jsonOut.avatarFile;

    const snapsRes = await invokeRoute(adminHandler, {
      method: 'GET',
      urlStr: '/api/roles/snapshots?name=Gemineko',
    });
    assert.equal(snapsRes.statusCode, 200);
    const editedSnap = snapsRes.jsonOut.snapshots.find((s) => s.reason === 'before_market_adopt');
    assert.ok(editedSnap, 'backup_overwrite 必须在覆盖前自动创建 before_market_adopt 历史快照');

    const rollbackRes = await invokeRoute(adminHandler, {
      method: 'POST',
      urlStr: '/api/roles/rollback',
      bodyObj: { name: 'Gemineko', snapshotId: editedSnap.id },
    });
    assert.equal(rollbackRes.statusCode, 200);
    assert.ok(rollbackRes.jsonOut.content.includes('我自己加的专属口头禅喵！'), '历史台词应完整回滚');
    const afterRbMeta = extractRoleMetadata(rollbackRes.jsonOut.content, 'Gemineko');
    assert.equal(afterRbMeta.avatar, currentAvatarFile, '回滚历史快照后头像仍保持最新换上的头像');

    // 5) GitHub tree/ 目录链接解析预览与领养 + SillyTavern PNG 导入提取头像并同步 ⭐本人
    const ghPrevRes = await invokeRoute(soulHandler, {
      method: 'POST',
      urlStr: '/api/roles/soul-market/import-url',
      bodyObj: { url: 'https://github.com/SparkBubble/agy-soul-cards/tree/main/cards/characters/helium-kimi', lang: 'zh-CN' },
    });
    assert.equal(ghPrevRes.statusCode, 200);
    assert.equal(ghPrevRes.jsonOut.name, 'Helium-Kimi');
    assert.equal(ghPrevRes.jsonOut.avatarIsRaster, true);

    const stPng = makeSillyTavernPngBuffer({
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: {
        name: 'TavernNeko',
        description: '{{char}} 是一只酒馆看板猫娘，最喜欢招呼 {{user}}。',
        personality: '热情活泼',
        tags: ['酒馆', '猫娘'],
      },
    });
    const stImportRes = await invokeRoute(adminHandler, {
      method: 'POST',
      urlStr: '/api/roles/import-card',
      bodyObj: {
        data: `data:image/png;base64,${stPng.toString('base64')}`,
        overwrite: true,
        syncSelfRef: true,
      },
    });
    assert.equal(stImportRes.statusCode, 200);
    assert.equal(stImportRes.jsonOut.role, 'TavernNeko');
    assert.ok(stImportRes.jsonOut.avatarFile.endsWith('.png'), 'SillyTavern PNG 角色卡封面应自动提取存入 role-avatars');
    assert.equal(stImportRes.jsonOut.selfRefSync?.synced, true, '开启 syncSelfRef 时 PNG 卡封面应直接同步为生图 ⭐本人');
    assert.equal(refImageStore.getSelfEntry().mimeType, 'image/png');
  } finally {
    rmTempDir(tmpDir);
  }
});

test('5) 前端控制台面板与 MCP 单文件构建契约：人格集市抽屉、YAML 编辑器剔除统计与头像同步按钮齐全且零孤儿异常', () => {
  const personaHtml = fs.readFileSync(path.join(REPO_ROOT, 'public', 'partials', '05-persona-studio.html'), 'utf8');
  const personaJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'views', 'persona.js'), 'utf8');
  const componentsCss = fs.readFileSync(path.join(REPO_ROOT, 'public', 'styles', 'components.css'), 'utf8');

  for (const requiredId of [
    'openSoulMarketBtn',
    'soulMarketDetails',
    'soulMarketLangSelect',
    'soulMarketCategorySelect',
    'soulMarketSortSelect',
    'soulMarketSearchInput',
    'soulMarketUrlInput',
    'soulMarketPreviewBox',
    'soulMarketGrid',
    'roleEditorAvatarBar',
    'roleAvatarUploadInput',
    'roleUploadAvatarBtn',
    'roleSyncSelfRefBtn',
  ]) {
    assert.ok(personaHtml.includes(`id="${requiredId}"`), `05-persona-studio.html 缺少控件 #${requiredId}`);
  }

  assert.match(personaJs, /function\s+detectLeadingFrontmatterEndClient\s*\(/);
  assert.match(personaJs, /function\s+bindRoleAvatarImg\s*\(/);
  assert.match(personaJs, /function\s+loadSoulMarketCatalog\s*\(/);
  assert.match(personaJs, /function\s+adoptCurrentSoulMarketCard\s*\(/);
  assert.ok(componentsCss.includes('.soul-market-grid') && componentsCss.includes('.persona-avatar-thumb'));
  assert.equal(componentsCss.includes('data-theme-variant'), false, 'components.css 严禁混入 data-theme-variant 选择器');

  const bundled = buildMcpConsoleHtml();
  assert.ok(bundled.includes('id="soulMarketDetails"'), 'MCP 内嵌单文件控制台必须完整打包人格集市面板');
  assert.ok(bundled.includes('loadSoulMarketCatalog'), 'MCP 内嵌单文件控制台必须完整打包集市前端逻辑');
});
