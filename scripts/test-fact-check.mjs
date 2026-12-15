import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildFactCheckDirective,
  computeClaimFingerprint,
  createFactCheckStore,
  detectFactCheckTrigger,
  extractVerdictFromReply,
  isDebunkVerdict,
  isFactCheckSessionAllowed,
  normalizeFactCheckConfig,
} from '../src/fact-check.js';
import { createFactCheckRoutes } from '../src/routes/fact-check.js';

function runUnitTests() {
  // 1. 配置归一化与群组隔离
  const def = normalizeFactCheckConfig({});
  assert.equal(def.enabled, false);
  assert.equal(def.autoSniff, false);
  assert.equal(isFactCheckSessionAllowed('group:1001', def), false);

  const cfg = normalizeFactCheckConfig({
    enabled: true,
    autoSniff: true,
    allowGroups: '10001, group:10002',
    cooldownSeconds: 300,
    cacheHours: 24,
  });
  assert.equal(isFactCheckSessionAllowed('group:10001', cfg), true);
  assert.equal(isFactCheckSessionAllowed('group:10002', cfg), true);
  assert.equal(isFactCheckSessionAllowed('group:99999', cfg), false);

  // 2. 主动召唤触发
  const man = detectFactCheckTrigger({
    plainContent: '基米求真 这个消息是真的吗',
    textContent: '[引用: 小明: 明天全城停水] 基米求真 这个消息是真的吗',
    sessionKey: 'group:10001',
    config: cfg,
  });
  assert.equal(man.triggered, true);
  assert.equal(man.mode, 'manual');
  assert.ok(man.fingerprint);

  // 3. 自动嗅探打分与冷却防护
  const casual = detectFactCheckTrigger({
    plainContent: '晚上吃什么呀',
    textContent: '晚上吃什么呀',
    sessionKey: 'group:10001',
    config: cfg,
  });
  assert.equal(casual.triggered, false);

  const rumorAuto = detectFactCheckTrigger({
    plainContent: '紧急通知！内部消息刚刚证实微信明天起全面收费，快转给身边的家人！',
    textContent: '紧急通知！内部消息刚刚证实微信明天起全面收费，快转给身边的家人！',
    hasForward: true,
    sessionKey: 'group:10001',
    config: cfg,
    now: 1_000_000,
    lastAutoAt: 0,
  });
  assert.equal(rumorAuto.triggered, true);
  assert.equal(rumorAuto.mode, 'auto');
  assert.ok(rumorAuto.score >= 3);

  const blockedCooldown = detectFactCheckTrigger({
    plainContent: '紧急通知！内部消息刚刚证实微信明天起全面收费！',
    textContent: '紧急通知！内部消息刚刚证实微信明天起全面收费！',
    hasForward: true,
    sessionKey: 'group:10001',
    config: cfg,
    now: 1_050_000,
    lastAutoAt: 1_000_000,
  });
  assert.equal(blockedCooldown.triggered, false);
  assert.equal(blockedCooldown.reason, 'cooldown');

  // 3.5 仅 @ 唤醒 (at_only) 群聊防穿透：未显式 @ 机器人时拦截「真的假的」等日常口头禅与自动嗅探，仅放行显式 @ 或「基米求真」前缀
  for (const catchphrase of ['真的假的', '这是真的吗', '求真 谁说的', '帮查真假']) {
    const blockedAtOnly = detectFactCheckTrigger({
      plainContent: catchphrase,
      textContent: `[引用: 群友甲: 听说下周放假] ${catchphrase}`,
      sessionKey: 'group:10001',
      config: cfg,
      atOnly: true,
      explicitAtBot: false,
    });
    assert.equal(blockedAtOnly.triggered, false, `at_only 未 @ 应拦截口头禅: ${catchphrase}`);
    assert.equal(blockedAtOnly.reason, 'at_only_requires_at');
  }
  const allowedWithExplicitAt = detectFactCheckTrigger({
    plainContent: '真的假的',
    textContent: '[引用: 群友甲: 明天全城停水] [@猫猫] 真的假的',
    sessionKey: 'group:10001',
    config: cfg,
    atOnly: true,
    explicitAtBot: true,
  });
  assert.equal(allowedWithExplicitAt.triggered, true);
  assert.equal(allowedWithExplicitAt.mode, 'manual');

  const allowedWithExplicitPrefix = detectFactCheckTrigger({
    plainContent: '基米求真 明天起微信要全面收费是真的吗',
    textContent: '基米求真 明天起微信要全面收费是真的吗',
    sessionKey: 'group:10001',
    config: cfg,
    atOnly: true,
    explicitAtBot: false,
  });
  assert.equal(allowedWithExplicitPrefix.triggered, true);
  assert.equal(allowedWithExplicitPrefix.keyword, '基米求真');

  const blockedAtOnlyChatWithoutKw = detectFactCheckTrigger({
    plainContent: '紧急通知！内部消息刚刚证实微信明天起全面收费，快转给身边的家人！',
    textContent: '[@猫猫] 紧急通知！内部消息刚刚证实微信明天起全面收费，快转给身边的家人！',
    hasForward: true,
    sessionKey: 'group:10001',
    config: cfg,
    atOnly: true,
    explicitAtBot: true,
  });
  assert.equal(blockedAtOnlyChatWithoutKw.triggered, false);

  // 4. 指令与定级解析
  const dirAuto = buildFactCheckDirective({ mode: 'auto', sender: '张三', hasForward: true, forwardIds: ['fwd-1'], hasMedia: true });
  assert.ok(dirAuto.includes('qq_get_forward_msg'));
  assert.ok(dirAuto.includes('qq_get_message_images'));
  assert.ok(dirAuto.includes('web_search'));
  assert.ok(dirAuto.includes('qq_mark_read'));

  assert.equal(extractVerdictFromReply('🔍【基米求真】❌ 谣言\n这是假的'), 'rumor');
  assert.equal(extractVerdictFromReply('🔍【基米求真】🕒 旧闻翻炒'), 'outdated');
  assert.equal(extractVerdictFromReply('🔍【基米求真】✅ 属实'), 'true');
  assert.equal(isDebunkVerdict('rumor'), true);
  assert.equal(isDebunkVerdict('true'), false);

  const fp1 = computeClaimFingerprint('基米求真 明天起微信要全面收费啦！');
  const fp2 = computeClaimFingerprint('求真  明天起 微信要全面收费啦');
  assert.ok(fp1 && fp1 === fp2, 'claim fingerprint should ignore trigger words and punctuation');

  // 5. 引用纯图片 + QQ 自动带出 @被引用人QQ号：严禁把 @QQ号 算作指纹导致不同图片串缓存
  const fpQuotedImgNoKey = computeClaimFingerprint('[引用 荆棘：[图片]]@1115738123 基米求真 [画面:图片(998×1280, 269KB)]');
  assert.equal(fpQuotedImgNoKey, '', '引用纯图片且无稳定 mediaKey 时必须返回空指纹，不能把 @1115738123 当正文缓存');
  const fpTimeoutQuoteNoKey = computeClaimFingerprint('[引用消息]@1115738123 基米求真');
  assert.equal(fpTimeoutQuoteNoKey, '', '引用解析超时仅剩 @QQ号 时绝不能生成脏缓存指纹');

  const fpImgA = computeClaimFingerprint('[引用 荆棘：[图片]]@1115738123 基米求真', {
    mediaKeys: ['E9FC0579D695B6C4130F189936B19E07.jpg'],
  });
  const fpImgB = computeClaimFingerprint('[引用 荆棘：[图片]]@1115738123 基米求真', {
    mediaKeys: ['E65369E1C78709CE7761519A4A68F374.jpg'],
  });
  assert.ok(fpImgA && fpImgB && fpImgA !== fpImgB, '引用同一群友发送的两张不同图片求真必须生成不同指纹');

  // 6. 引用文字主张（后面不跟额外问句，仅发“基米求真”）：应保留引用内的真实主张文本生成指纹
  const fpQuotedClaim = computeClaimFingerprint('[引用 荆棘：明天起全市停水三天大家赶紧储水]@1115738123 基米求真');
  assert.ok(fpQuotedClaim, '引用长文本主张求真应正常提取引用正文指纹');

  // 7. 引用图片求真指令必须锁定被引用目标并排除无关合并转发与聊天记录
  const dirQuotedImg = buildFactCheckDirective({
    mode: 'manual',
    sender: '闲潭',
    hasForward: true,
    forwardIds: ['unrelated-fwd-999'],
    hasMedia: true,
    quotedTarget: {
      messageId: '1366201776',
      seq: 1331,
      imageMessageId: '798750295',
      sender: '荆棘',
      preview: '[图片]',
      hasMedia: true,
      forwardIds: [],
    },
  });
  assert.ok(dirQuotedImg.includes('【引用锁定铁律】'), '引用求真指令必须包含引用锁定铁律');
  assert.ok(dirQuotedImg.includes('1366201776'), '引用求真指令必须标明被引用 messageId');
  assert.ok(dirQuotedImg.includes('798750295'), '引用求真指令必须标明关联媒体 messageId');
  assert.ok(!dirQuotedImg.includes('unrelated-fwd-999'), '引用图片求真时严禁混入未读队列其他楼层的合并转发 ID');
}

async function runStoreAndRoutesTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fact-check-test-'));
  try {
    const store = createFactCheckStore(tmpDir);
    const fp = computeClaimFingerprint('内部消息微信明天全面收费');
    store.saveRecord({
      fingerprint: fp,
      sessionKey: 'group:10001',
      mode: 'manual',
      preview: '微信全面收费',
      reply: '🔍【基米求真】❌ 谣言\n📌 核验内容：微信全面收费\n🧾 查证结论：官方已辟谣多次。',
    });

    const hit = store.lookupCache(fp, 24);
    assert.ok(hit);
    assert.equal(hit.verdict, 'rumor');

    const reloaded = createFactCheckStore(tmpDir);
    assert.equal(reloaded.listRecords().length, 1);

    const cfgPath = path.join(tmpDir, 'config.json');
    fs.writeFileSync(cfgPath, '{}', 'utf8');
    const mockCtx = {
      ROOT: tmpDir,
      cfg: { socialV2: { factCheck: normalizeFactCheckConfig({ enabled: true }) } },
      factCheckStore: reloaded,
      readConfigObject: (p) => JSON.parse(fs.readFileSync(p, 'utf8')),
      atomicWriteJson: (p, obj) => fs.writeFileSync(p, JSON.stringify(obj, null, 2), 'utf8'),
    };
    const handler = createFactCheckRoutes(mockCtx);
    const callRoute = async (method, pathname, { headers = {}, body = {} } = {}) => {
      let resp = null;
      const handled = await handler(
        { method, headers },
        {},
        new URL(`http://127.0.0.1${pathname}`),
        {
          readBody: async () => body,
          sendJson: (data, status = 200) => { resp = { status, data }; },
        },
      );
      return { handled, ...resp };
    };

    const blocked = await callRoute('GET', '/api/fact-check/config', { headers: { 'x-agent-token': 'tok' } });
    assert.equal(blocked.status, 403);

    const testDetect = await callRoute('POST', '/api/fact-check/test-detect', {
      body: { text: '基米求真 内部消息：微信明天全面收费！' },
    });
    assert.equal(testDetect.status, 200);
    assert.equal(testDetect.data.triggered, true);
    assert.ok(testDetect.data.cached?.verdict === 'rumor');

    console.log('PASS: Fact-Check (Hakimi Qiuzhen) trigger, fingerprint cache, directive & admin routes tests');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runUnitTests();
await runStoreAndRoutesTests();
