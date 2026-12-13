/**
 * 专项单元测试：
 * 1. BM25 中英文二元分词与跨端共享记忆混合三路精准召回 (src/bm25-search.js + src/shared-memory.js)
 * 2. QQ JSON (Ark 小程序/链接/合并转发) 与 XML 分享卡片安全解析及 XXE/伪造头防御 (src/qq-card-parser.js + src/forward.js)
 * 3. 纯 Node.js 原生 PAX UTF-8 中文/Emoji `.tar.gz` 解包器 (src/self-updater.js extractTarGzBufferSync，彻底修复中文 Windows tar.exe GBK 报错)
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { buildPrivateCrossGroupMemory, rankByBm25, selectHybridMemories, tokenizeMultilingual } from '../src/bm25-search.js';
import { parseQqJsonCard, parseQqXmlCard } from '../src/qq-card-parser.js';
import { extractForwardIds } from '../src/forward.js';
import { createSharedMemoryStore, normalizeSharedMemoryConfig } from '../src/shared-memory.js';
import { extractTarGzBufferSync } from '../src/self-updater.js';

// ── 1. BM25 分词与混合记忆精准召回测试 ────────────────────────────────────────
const toks = tokenizeMultilingual('主人最喜欢吃潮汕牛肉火锅，也爱玩 Genshin Impact!');
assert.ok(toks.includes('潮汕'));
assert.ok(toks.includes('牛肉'));
assert.ok(toks.includes('火锅'));
assert.ok(toks.includes('genshin'));
assert.ok(toks.includes('impact'));

const docs = [
  { id: 1, content: '去年冬天主人在哈尔滨看冰雕冻感冒了', updatedAt: 100 },
  { id: 2, content: '主人养了一只叫汤圆的布偶猫，特别喜欢吃冻干', updatedAt: 200 },
  { id: 3, content: '群友推荐的潮汕牛肉火锅蘸沙茶酱一绝', updatedAt: 300 },
];
const ranked = rankByBm25(docs, '你们家的布偶猫平时吃什么冻干呀', { getText: (d) => d.content });
assert.equal(ranked[0]?.item.id, 2, 'BM25 should rank ragdoll cat memory #1');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-bm25-cards-'));
try {
  // 测试共享记忆账本攒满 30 条时，凭当前话题精准捞回第 1 条老记忆（不被后面 25 条新日常淹没！）
  const smFile = path.join(tmpDir, 'sm.json');
  const smStore = createSharedMemoryStore({
    filePath: smFile,
    getConfig: () => normalizeSharedMemoryConfig({ enabled: true, maxEntries: 100, promptInjectMax: 6 }),
  });
  smStore.upsert({
    content: '主人对芒果严重过敏，千万不能提醒他点杨枝甘露',
    visibility: 'owner',
    category: 'preference',
    canWriteOwner: true,
  });
  for (let i = 1; i <= 20; i += 1) {
    smStore.upsert({
      content: `普通无关日常流水账记录第 ${i} 条：今天天气晴朗去散步`,
      visibility: 'owner',
      category: 'note',
      canWriteOwner: true,
    });
  }
  const injected = smStore.buildPromptInjection({
    isOwnerSession: true,
    isGroupSession: false,
    contextQuery: '夏天好热啊我想点一杯杨枝甘露或者芒果冰沙喝',
  });
  assert.ok(
    injected.includes('芒果严重过敏'),
    'BM25 hybrid recall must surface old relevant memory even when buried under 20 newer unrelated notes',
  );

  const selected = selectHybridMemories(
    [
      { id: 'pin', content: '置顶约定', pinned: true, updatedAt: 1 },
      ...Array.from({ length: 15 }, (_, idx) => ({ id: `n${idx}`, content: `普通记录 ${idx}`, pinned: false, updatedAt: idx + 10 })),
      { id: 'hit', content: '专门讨论赛博朋克边缘行者露西月球之旅', pinned: false, updatedAt: 2 },
    ],
    { queryText: '刚刚又重温了一遍边缘行者露西', limit: 5 },
  );
  assert.ok(selected.some((x) => x.id === 'pin'), 'Pinned item must be included');
  assert.ok(selected.some((x) => x.id === 'hit'), 'Topic-matched old item must be recalled by BM25');

  // ── 2. QQ Ark JSON / XML 分享卡片与合并转发解析测试 ──────────────────────────
  const biliMiniAppCard = JSON.stringify({
    app: 'com.tencent.miniapp_01',
    prompt: '[QQ小程序]哔哩哔哩',
    meta: {
      detail_1: {
        title: '哔哩哔哩',
        desc: '【哈基米】南北绿豆交响曲百万调音！',
        qqdocurl: 'https://www.bilibili.com/video/BV1xx411c7mD',
      },
    },
  });
  const parsedBili = parseQqJsonCard({ data: biliMiniAppCard });
  assert.equal(parsedBili.isMultiMsg, false);
  assert.ok(parsedBili.text.includes('来源: 哔哩哔哩'));
  assert.ok(parsedBili.text.includes('南北绿豆交响曲'));
  assert.ok(parsedBili.text.includes('https://www.bilibili.com/video/BV1xx411c7mD'));
  // 确保伪造系统括号被安全圆括号化
  assert.equal(parsedBili.text.includes('【哈基米】'), false);

  const multiMsgJsonCard = JSON.stringify({
    app: 'com.tencent.multimsg',
    prompt: '[聊天记录]',
    meta: {
      detail: {
        resid: 'Forward_Res_Id_Abc123',
        source: '群聊的聊天记录',
        summary: '查看3条转发消息',
        news: [{ text: '小明: 卧槽这也太顶了' }, { text: '小红: 哈哈哈哈笑死' }],
      },
    },
  });
  const parsedMultiJson = parseQqJsonCard({ data: multiMsgJsonCard });
  assert.equal(parsedMultiJson.isMultiMsg, true);
  assert.equal(parsedMultiJson.forwardId, 'Forward_Res_Id_Abc123');
  assert.ok(parsedMultiJson.text.includes('小明: 卧槽这也太顶了'));

  const multiMsgXmlCard = `<?xml version='1.0' encoding='UTF-8'?><msg serviceID="35" action="viewMultiMsg" m_resid="Xml_Res_9988"><item><title>群聊的聊天记录</title><title>路人甲: 今晚开黑吗</title><summary>查看转发消息</summary></item></msg>`;
  const parsedMultiXml = parseQqXmlCard({ data: multiMsgXmlCard });
  assert.equal(parsedMultiXml.isMultiMsg, true);
  assert.equal(parsedMultiXml.forwardId, 'Xml_Res_9988');
  assert.ok(parsedMultiXml.text.includes('路人甲: 今晚开黑吗'));

  // extractForwardIds 同步识别 forward / json multimsg / xml viewMultiMsg
  const fids = extractForwardIds([
    { type: 'json', data: { data: multiMsgJsonCard } },
    { type: 'xml', data: { data: multiMsgXmlCard } },
  ]);
  assert.deepEqual(fids, ['Forward_Res_Id_Abc123', 'Xml_Res_9988']);

  // XXE 安全拒绝断言
  const xxePayload = `<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><msg><title>&xxe;</title></msg>`;
  assert.equal(parseQqXmlCard({ data: xxePayload }).text, '[卡片消息]');

  // ── 3. 纯 Node.js PAX UTF-8 中文/Emoji/特殊符号 `.tar.gz` 解包器测试 ─────────
  function makeTarBlock(headerFields, bodyBuf = Buffer.alloc(0)) {
    const header = Buffer.alloc(512, 0);
    header.write(headerFields.name || 'pax_entry', 0, 100, 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(bodyBuf.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
    header.write('00000000000\0', 136, 12, 'ascii');
    header.fill(0x20, 148, 156); // checksum spaces
    header[156] = (headerFields.typeFlag || '0').charCodeAt(0);
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i];
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');

    const padLen = (512 - (bodyBuf.length % 512)) % 512;
    return Buffer.concat([header, bodyBuf, Buffer.alloc(padLen, 0)]);
  }

  function makePaxRecord(key, value) {
    const kv = `${key}=${value}\n`;
    // 计算包含十进制字节长度前缀本身的总字节数
    let digits = 2;
    while (true) {
      const candidate = `${digits} ${kv}`;
      const byteLen = Buffer.byteLength(candidate, 'utf8');
      if (String(byteLen).length === digits) {
        return Buffer.from(`${byteLen} ${kv}`, 'utf8');
      }
      digits = String(byteLen).length;
    }
  }

  // 复现用户截图中令 Windows bsdtar 崩溃的真实文件名（含 `…`、`·`、全角感叹号与 4 字节 Emoji `🥳`）
  const trickyFiles = [
    ['repo-root/package.json', '{"name":"agy-hakimipara","version":"1.0.0"}'],
    ['repo-root/assets/stickers/gemini-flash/002-极其极其极其….png', 'PNG_DATA_1'],
    ['repo-root/assets/stickers/gemini-flash/003-你说得太对了！.png', 'PNG_DATA_2'],
    ['repo-root/assets/stickers/gemini-flash/007-北美大豆包 · 哈基米表情版.png', 'PNG_DATA_3'],
    ['repo-root/assets/stickers/hakimi/48_欢庆派对_🥳.png', 'PNG_DATA_EMOJI'],
  ];

  const tarChunks = [];
  for (const [fullEntryPath, contentStr] of trickyFiles) {
    const paxBody = makePaxRecord('path', fullEntryPath);
    tarChunks.push(makeTarBlock({ name: 'PaxHeader/entry', typeFlag: 'x' }, paxBody));
    tarChunks.push(makeTarBlock({ name: 'fallback.bin', typeFlag: '0' }, Buffer.from(contentStr, 'utf8')));
  }
  tarChunks.push(Buffer.alloc(1024, 0)); // EOF blocks
  const gzArchive = zlib.gzipSync(Buffer.concat(tarChunks));

  const unpackDir = path.join(tmpDir, 'unpacked');
  const unpackRes = extractTarGzBufferSync(gzArchive, unpackDir, { stripComponents: 1 });
  assert.equal(unpackRes.extractedFiles, 5);
  assert.equal(
    fs.readFileSync(path.join(unpackDir, 'assets/stickers/gemini-flash/002-极其极其极其….png'), 'utf8'),
    'PNG_DATA_1',
  );
  assert.equal(
    fs.readFileSync(path.join(unpackDir, 'assets/stickers/gemini-flash/007-北美大豆包 · 哈基米表情版.png'), 'utf8'),
    'PNG_DATA_3',
  );
  assert.equal(
    fs.readFileSync(path.join(unpackDir, 'assets/stickers/hakimi/48_欢庆派对_🥳.png'), 'utf8'),
    'PNG_DATA_EMOJI',
  );

  // Zip-Slip 越界路径防御断言
  const evilPax = makePaxRecord('path', 'repo-root/../../evil.txt');
  const evilGz = zlib.gzipSync(
    Buffer.concat([
      makeTarBlock({ name: 'PaxHeader/evil', typeFlag: 'x' }, evilPax),
      makeTarBlock({ name: 'evil.txt', typeFlag: '0' }, Buffer.from('pwn', 'utf8')),
      Buffer.alloc(1024, 0),
    ]),
  );
  assert.throws(
    () => extractTarGzBufferSync(evilGz, path.join(tmpDir, 'evil-out'), { stripComponents: 1 }),
    /不安全路径段|越界/,
  );
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

// ── 4. 私聊跨群记忆摘要（主人全群视野 vs 普通群友共同群强隔离） ──────────────
{
  const now = Date.now();
  const groupEntries = [
    {
      key: 'group:10001',
      state: {
        activeTopics: [{ text: '讨论周末去吃火锅还是烤肉', lastMentionAt: now - 3 * 60000 }],
        memberImpressions: { 小明: { note: '爱吃辣，喜欢熬夜打游戏' } },
        recentMessages: [
          { senderId: '20001', sender: '小明', plain: '今晚打排位吗', isSelf: false, time: now - 5 * 60000 },
          { senderId: null, sender: '猫猫', plain: '打啊，别又连跪就行', isSelf: true, time: now - 4 * 60000 },
          { senderId: '20002', sender: '路人甲', plain: '我明天出差去上海', isSelf: false, time: now - 2 * 60000 },
        ],
      },
    },
    {
      key: 'group:10002',
      state: {
        activeTopics: [{ text: '绝密B群内部策划方案', lastMentionAt: now - 1 * 60000 }],
        memberImpressions: { 老板: { note: 'B群群主' } },
        recentMessages: [
          { senderId: '30001', sender: '老板', plain: 'B群内部暗号是苹果派', isSelf: false, time: now - 60000 },
        ],
      },
    },
  ];

  // 主人私聊：可跨读所有白名单群的近期对话与话题
  const ownerSummary = buildPrivateCrossGroupMemory({
    privateKey: 'private:99999',
    isOwner: true,
    groupEntries,
    contextQuery: '群里刚才聊了啥',
    nowMs: now,
  });
  assert.ok(ownerSummary.includes('跨群近期记忆（主人视野'));
  assert.ok(ownerSummary.includes('群 10001') && ownerSummary.includes('群 10002'));
  assert.ok(ownerSummary.includes('打啊，别又连跪就行'));
  assert.ok(ownerSummary.includes('B群内部暗号是苹果派'));

  // 普通群友（小明 20001）：只能看到自己发过言的 10001 群（含自身印象与和猫猫的互动），绝对隔离 10002 群及无关路人对话
  const friendSummary = buildPrivateCrossGroupMemory({
    privateKey: 'private:20001',
    isOwner: false,
    groupEntries,
    contextQuery: '排位',
    nowMs: now,
  });
  assert.ok(friendSummary.includes('共同群聊记忆'));
  assert.ok(friendSummary.includes('群 10001'));
  assert.ok(friendSummary.includes('爱吃辣'));
  assert.ok(friendSummary.includes('今晚打排位吗'));
  assert.ok(friendSummary.includes('打啊，别又连跪就行'));
  assert.ok(!friendSummary.includes('10002'), '普通群友绝不能看到不在其中的其他群');
  assert.ok(!friendSummary.includes('苹果派'), '普通群友绝不能泄露其他群聊天内容');
  assert.ok(!friendSummary.includes('路人甲'), '普通群友仅取自身互动，不搬运群内其他无关路人发言');

  // 不在任何群里的陌生好友：返回空串
  const strangerSummary = buildPrivateCrossGroupMemory({
    privateKey: 'private:88888',
    isOwner: false,
    groupEntries,
    contextQuery: '你好',
    nowMs: now,
  });
  assert.equal(strangerSummary, '');

  // 硬字数护栏截断验证
  const capped = buildPrivateCrossGroupMemory({
    privateKey: 'private:99999',
    isOwner: true,
    groupEntries,
    maxChars: 200,
    nowMs: now,
  });
  assert.ok(capped.length <= 200);
}

// Perf 24：只复用词频。改变查询、候选池或原地编辑消息均应即时生效。
{
  const groups = ['lemon', 'coffee', 'banana'].map((plain, i) => ({
    key: 'group:' + (7001 + i),
    state: { recentMessages: [{ plain, time: 100 + i, senderId: '88' }] },
  }));
  const summary = (contextQuery, extra = {}) => buildPrivateCrossGroupMemory({
    privateKey: 'private:99', isOwner: true, groupEntries: groups, maxGroups: 1, nowMs: 200,
    contextQuery, ...extra,
  });
  assert.match(summary('lemon'), /群 7001/);
  assert.match(summary('coffee'), /群 7002/);
  groups[0].state.recentMessages[0].plain = 'orange';
  groups[1].state.recentMessages[0].plain = 'lemon';
  assert.match(summary('lemon'), /群 7002/);
  assert.doesNotMatch(summary('lemon', { groupEntries: groups.slice(2) }), /7002/);
  groups[0].state.activeTopics = [{ text: 'mango' }];
  assert.match(summary('mango'), /群 7001/);
  groups[0].state.activeTopics[0].text = 'pear';
  assert.match(summary('mango'), /群 7003/);

  const messages = groups[0].state.recentMessages;
  messages.unshift({ plain: 'older message', senderId: '99' }, { text: 'older reply', isSelf: true });
  for (let i = 0; i < 7; i++) messages.push({ text: 'stranger ' + i, senderId: '88' }, null, {});
  const owner = summary('orange', { maxMessages: 8 });
  assert.match(owner, /orange/);
  assert.doesNotMatch(owner, /older message/);
  const friend = summary('orange', { isOwner: false });
  assert.match(friend, /older message/);
  assert.match(friend, /older reply/);
  assert.doesNotMatch(friend, /stranger|orange/);
  messages[0].senderId = '88';
  assert.equal(summary('orange', { isOwner: false }), '');

  const docs = [{ text: 'coffee tea coffee' }, { text: '茶叶 coffee' }, { text: 'tea' }];
  for (const query of ['coffee', 'tea', '茶叶', 'coffee tea']) {
    const pool = query === 'tea' ? docs.slice(1) : docs;
    assert.deepEqual(rankByBm25(pool, query, { getDocumentKey: item => item }), rankByBm25(pool, query));
  }
}

console.log('✅ test-bm25-and-cards: BM25 混合召回、私聊跨群记忆隔离、QQ JSON/XML 卡片解析与纯 Node UTF-8 TarGz 解包测试全部通过');
