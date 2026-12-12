import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_QZONE_CONFIG,
  computeQzoneGtk,
  createQzoneClient,
  filterPublicSafeMemoriesForQzone,
  isAllowedQzoneImagePath,
  maskQzoneConfig,
  parseQzoneCookieString,
  parseQzoneJsonp,
} from '../src/qzone-client.js';
import { createQzoneRoutes } from '../src/routes/qzone.js';
import { createBotPermissionsManager, DEFAULT_BOT_PERMISSIONS, HIGH_RISK_PERMISSION_ACTIONS } from '../src/bot-permissions.js';
import { resolveMcpToolRegistrationPolicy } from '../src/mcp-onebot-safe.js';
import { evaluateScopedMcpAccess, resolveTurnReadOnlyPolicy, sniffWakePromptIntents } from '../src/v2-hybrid-speedup.js';
import {
  classifyDouyinConversationId,
  extractDouyinSecUid,
  parseMentionSegments,
} from '../src/douyin-cdp.js';
import { createDouyinWatchManager, normalizeDouyinConfig } from '../src/douyin-watch.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-qzone-dy-'));

try {
  assert.equal(DEFAULT_QZONE_CONFIG.enabled, false);
  assert.ok(HIGH_RISK_PERMISSION_ACTIONS.includes('postQzone'));
  assert.equal(DEFAULT_BOT_PERMISSIONS.global.postQzone, false);
  assert.equal(DEFAULT_BOT_PERMISSIONS.roles.member.postQzone, false);
  assert.equal(DEFAULT_BOT_PERMISSIONS.roles.autonomous.postQzone, false);
  assert.equal(DEFAULT_BOT_PERMISSIONS.roles.owner.postQzone, true);

  const offPolicy = resolveMcpToolRegistrationPolicy('qq_qzone', {
    mcpProfile: 'client_ls_slim',
    mcpHost: 'client-ls',
    qzoneActive: false,
  });
  assert.equal(offPolicy.allowed, false);
  assert.equal(offPolicy.reason, 'qzonePhysicalOff');

  const onPolicy = resolveMcpToolRegistrationPolicy('qq_qzone', {
    mcpProfile: 'client_ls_slim',
    mcpHost: 'client-ls',
    qzoneActive: true,
  });
  assert.equal(onPolicy.allowed, true);

  const sniff = sniffWakePromptIntents({ contextQuery: '哈基米去发一条qq空间说说吧' });
  assert.equal(sniff.needsQzone, true);
  const turnRo = resolveTurnReadOnlyPolicy({
    isGroup: true,
    scopedReadOnlyMcp: true,
    intentSniff: sniff,
  });
  assert.ok(turnRo.allowedCategories.includes('qzone'));
  const deniedScoped = evaluateScopedMcpAccess({
    boundKey: 'qq:group:123456789',
    requestedKey: 'qq:group:123456789',
    toolName: '/api/qzone/agent/action',
    scopedReadOnlyMcp: true,
    turnPolicy: { enforceActionGate: true, allowedCategories: ['voice'] },
  });
  assert.equal(deniedScoped.allowed, false);

  const samplePskey = 'pskey_sample_qzone_12';
  const expectedGtk = computeQzoneGtk(samplePskey);
  assert.ok(Number.isInteger(expectedGtk) && expectedGtk > 0);
  const parsedCk = parseQzoneCookieString(`uin=o0100001; p_skey=${samplePskey}; skey=skey_short_1`);
  assert.equal(parsedCk.ok, true);
  assert.equal(parsedCk.uin, '100001');
  assert.equal(parsedCk.gtk, expectedGtk);
  assert.equal(maskQzoneConfig({ enabled: true, manualCookie: 'p_skey=abc' }).manualCookie, '******');
  assert.deepEqual(parseQzoneJsonp('_Callback({"code":0,"tid":"tid_abc123"});'), { code: 0, tid: 'tid_abc123' });

  const refDir = path.join(tmpRoot, 'state', 'ref-images');
  fs.mkdirSync(refDir, { recursive: true });
  const studioImg = path.join(refDir, 'selfie.png');
  fs.writeFileSync(studioImg, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const outsideImg = path.join(os.tmpdir(), `outside_${process.pid}.png`);
  fs.writeFileSync(outsideImg, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  assert.equal(isAllowedQzoneImagePath(studioImg, { rootDir: tmpRoot }), true);
  assert.equal(isAllowedQzoneImagePath(outsideImg, { rootDir: tmpRoot }), false);
  fs.unlinkSync(outsideImg);

  const filteredMem = filterPublicSafeMemoriesForQzone([
    { content: '今天下午在窗台晒了太阳', visibility: 'public', scope: 'group:123456789', category: '日常' },
    { content: '主人专属行程备注', visibility: 'owner', scope: 'private:100001' },
    { content: '私聊对话记录', visibility: 'public', scope: 'qq:private:100002' },
    { content: 'B站私信记录', visibility: 'public', scope: 'bili-dm:9988' },
    { content: '禁止注入项', visibility: 'public', no_inject: true },
  ]);
  assert.equal(filteredMem.length, 1);
  assert.equal(filteredMem[0].content, '今天下午在窗台晒了太阳');

  const liveCfg = { qzone: { ...DEFAULT_QZONE_CONFIG, enabled: false, minPostIntervalMin: 10, dailyPostLimit: 2 } };
  const qzoneClient = createQzoneClient({
    rootDir: tmpRoot,
    stateDir: path.join(tmpRoot, 'state'),
    getConfig: () => liveCfg.qzone,
    getSelfUserId: () => '100001',
    getBot: () => ({
      call: async (method, params) => {
        assert.equal(method, 'get_cookies');
        assert.equal(params.domain, 'qzone.qq.com');
        return { cookies: `uin=o100001; p_skey=${samplePskey}` };
      },
    }),
    fetchImpl: async (url) => {
      if (String(url).includes('emotion_cgi_publish_v6')) {
        return { ok: true, status: 200, text: async () => '_Callback({"code":0,"tid":"tid_self_01"});' };
      }
      if (String(url).includes('emotion_cgi_msglist_v6')) {
        return { ok: true, status: 200, text: async () => '_preloadCallback({"code":0,"msglist":[{"tid":"tid_self_01","name":"哈基米","content":"晒太阳喵"}]});' };
      }
      return { ok: true, status: 200, text: async () => '{"code":0}' };
    },
  });

  const blockedWhenOff = await qzoneClient.publishEmotion({ content: '测试关闭态拦截' }, 1_700_000_000_000);
  assert.equal(blockedWhenOff.ok, false);
  assert.equal(blockedWhenOff.statusCode, 403);

  liveCfg.qzone.enabled = true;
  const pubOk = await qzoneClient.publishEmotion({ content: '今天天气真好喵～' }, 1_700_000_000_000);
  assert.equal(pubOk.ok, true);
  assert.equal(pubOk.tid, 'tid_self_01');

  const cooldownBlock = await qzoneClient.publishEmotion({ content: '连发第二条' }, 1_700_000_060_000);
  assert.equal(cooldownBlock.ok, false);
  assert.equal(cooldownBlock.reason, 'cooldown');

  const nonOwnerDelOther = await qzoneClient.deleteFeed({ tid: 'tid_other_user', actorRole: 'autonomous' }, 1_700_000_060_000);
  assert.equal(nonOwnerDelOther.ok, false);
  assert.equal(nonOwnerDelOther.reason, 'not_self_published');

  const botPermissions = createBotPermissionsManager({ stateDir: path.join(tmpRoot, 'state') });
  const handleQzone = createQzoneRoutes({
    ROOT: tmpRoot,
    getCfg: () => liveCfg,
    qzoneClient,
    botPermissions,
    readConfigObject: () => ({}),
    atomicWriteJson: () => {},
    resolveAgentTokenIdentity: (tok) => (
      tok === 'tok_group'
        ? { valid: true, kind: 'qq-other', key: 'qq:group:123456789' }
        : { valid: true, kind: 'qq-owner', key: 'qq:private:100001' }
    ),
  });
  let routeResp = null;
  await handleQzone(
    { method: 'POST', headers: { 'x-agent-token': 'tok_group' } },
    {},
    { pathname: '/api/qzone/agent/action', searchParams: new URLSearchParams() },
    {
      readBody: async () => ({ action: 'publish', content: '非主人会话请求发空间' }),
      sendJson: (obj, status = 200) => { routeResp = { obj, status }; },
    },
  );
  assert.equal(routeResp.status, 403);

  const uidOwner = 'MS4wLjABAAAA_owner_uid_01';
  const uidFriend = 'MS4wLjABAAAA_friend_uid_2';
  const dyUserLink = ['https://www.douyin.com/user', uidOwner].join('/');
  assert.equal(extractDouyinSecUid(`${dyUserLink}?from_tab_name=main`), uidOwner);
  assert.equal(classifyDouyinConversationId('0:1:100:200'), 'private');
  assert.equal(classifyDouyinConversationId('0:2:99887766'), 'group');

  const segs = parseMentionSegments('@阿良 看看 @{小猫} 和 @{小狗} 的视频 @{第四人}', [
    { name: '阿良', secUid: uidFriend },
  ]);
  const mentionSegs = segs.filter((s) => s.type === 'mention');
  assert.equal(mentionSegs.length, 3);
  assert.equal(mentionSegs[0].name, '阿良');
  assert.equal(mentionSegs[0].secUid, uidFriend);
  assert.ok(segs.some((s) => s.type === 'text' && s.text.includes('@第四人 ')));

  const dyCfg = normalizeDouyinConfig({
    enabled: true,
    allowAutoReply: true,
    allowPublicComment: true,
    allowedFriends: ['阿良', '测试抖音群'],
    ownerSecUid: dyUserLink,
    groupAtOnly: true,
    autoWatchSharedVideo: true,
  });
  assert.equal(dyCfg.ownerSecUid, uidOwner);

  const incomingHandled = [];
  let unreadBatch = [];
  const dyStateDir = path.join(tmpRoot, 'dy-state');
  fs.mkdirSync(dyStateDir, { recursive: true });
  const sampleVideoId = '7412345678901234567';
  const sampleVideoUrl = ['https://www.douyin.com/video', sampleVideoId].join('/');

  const watch = createDouyinWatchManager({
    stateDir: dyStateDir,
    getConfig: () => dyCfg,
    getRoleName: () => '哈基米',
    cdp: {
      readUnreadDirectMessages: async () => ({ ok: true, connected: true, items: unreadBatch }),
      openVideo: async ({ url }) => ({ ok: true, url }),
      observeVideo: async () => ({
        ok: true,
        state: {
          url: sampleVideoUrl,
          canonicalUrl: sampleVideoUrl,
          title: '小猫翻跟头合集',
          author: '喵星观察员',
          danmaku: ['太可爱了', '哈哈哈哈'],
        },
      }),
      sendDirectMessage: async (recipient, _text, opts) => ({
        ok: true,
        recipient,
        secUid: opts?.targetSecUid || uidFriend,
        conversationId: opts?.conversationId || '0:1:10:20',
        convType: opts?.convType || 'private',
        resolvedMentions: (opts?.mentions || []).map((m) => m.name),
      }),
      postVideoComment: async (_text, opts) => ({
        ok: true,
        resolvedMentions: (opts?.mentions || []).map((m) => m.name),
      }),
    },
    onIncomingChat: async (item) => { incomingHandled.push(item); },
  });

  watch.learnFromContactProfiles([{ name: '阿良', secUid: uidFriend, conversationId: '0:1:10:20', convType: 'private' }]);
  unreadBatch = [
    {
      recipientName: '芝士雪豹',
      secUid: uidFriend,
      conversationId: '0:1:10:20',
      convType: 'private',
      senderName: '芝士雪豹',
      senderSecUid: uidFriend,
      mentionsSelf: false,
      sharedVideoId: sampleVideoId,
      latestMessage: '[分享抖音视频]',
      fingerprint: 'fp_friend_renamed_1',
    },
    {
      recipientName: '测试抖音群',
      secUid: '',
      conversationId: '0:2:889900',
      convType: 'group',
      senderName: '路人群友',
      mentionsSelf: false,
      latestMessage: '大家晚上吃什么',
      fingerprint: 'fp_group_no_at_1',
    },
    {
      recipientName: '测试抖音群',
      secUid: '',
      conversationId: '0:2:889900',
      convType: 'group',
      senderName: '群友小王',
      senderSecUid: uidOwner,
      mentionsSelf: true,
      latestMessage: '@哈基米 出来玩呀',
      fingerprint: 'fp_group_with_at_2',
    },
  ];

  const pollOut = await watch.pollChatOnce({ force: true });
  assert.equal(pollOut.ok, true);
  assert.equal(pollOut.handled, 2);
  assert.equal(incomingHandled.length, 2);
  assert.equal(incomingHandled[0].recipientName, '芝士雪豹');
  assert.equal(incomingHandled[0].watchedSharedVideo?.title, '小猫翻跟头合集');
  assert.equal(incomingHandled[1].convType, 'group');

  const replyOut = await watch.replyDirectMessage({
    recipientName: '芝士雪豹',
    text: '看到啦超可爱',
    mentions: ['群友小王'],
    convType: 'group',
  });
  assert.equal(replyOut.ok, true);
  assert.deepEqual(replyOut.resolvedMentions, ['群友小王']);

  const cmtOut = await watch.commentCurrentVideo({
    videoId: sampleVideoId,
    text: '太萌啦',
    mentions: ['喵星观察员'],
  });
  assert.equal(cmtOut.ok, true);
  assert.deepEqual(cmtOut.resolvedMentions, ['喵星观察员']);

  watch.stopChatPoller();
  console.log('✅ test-qzone-and-douyin-at: 全部断言通过');
} finally {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
}
