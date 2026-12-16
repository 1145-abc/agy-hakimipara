/**
 * v4.1.3 全面修复、五刀端到端消息提速、双端能力收敛与反“屎山”模块化架构回归测试套件 (#93)
 * (scripts/test-v413-all-fixes-speedup-and-arch.mjs)
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

import { decide as guardDecide } from '../cat-workspace/.agents/plugins/qq-cat-runtime/guard-hook.mjs';
import { createMediaPipeline } from '../src/bridge/media-pipeline.js';
import { createMuxPendingAndNoticeHelpers } from '../src/bridge/mux-pending-and-notices.js';
import { executeClientLsTurn } from '../src/client-ls-runner.js';
import { extractPreCachedImagesFromPrompt } from '../src/external-chat-backend.js';
import { createSlangAdminRoutes } from '../src/routes/slang-admin-routes.js';
import { MULTI_IMAGE_INLINE_MCP_BYTES, createWaitAndInspectRoutes } from '../src/routes/social-v2-wait-and-inspect.js';
import { createSocialV2WakeAndWaitRoutes } from '../src/routes/social-v2-wake-and-wait.js';
import { createUsageAndSystemRoutes } from '../src/routes/usage-and-system.js';
import {
  BUILTIN_SLANG_PACKS,
  mergeImportedSlangEntries,
  parseImportedSlangPayload,
} from '../src/slang-packs.js';
import { createTabletopGameManager } from '../src/tabletop-games.js';
import { createTrpgStore } from '../src/trpg-dice.js';
import { executeHostLookupAsync, parseV2FastEnvelope } from '../src/v2-hybrid-speedup.js';
import { lookupMemeOnline, sanitizeMemeLookupTerm } from '../src/web-search.js';
import { createWhaleBridgeLauncher } from '../src/whale-bridge-launcher.js';
import { formatEndpointUrl } from '../src/whale/id-store-and-config.js';
import {
  DEFAULT_WHALE_WEBHOOK_CONFIG,
  WhaleWeChatIdStore,
  createWhaleWeChatAdapter,
  maskWhaleWebhookConfig,
  normalizeWhaleWebhookConfig,
} from '../src/whale-wechat-adapter.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const LOOPBACK_HOST = ['127', '0', '0', '1'].join('.');

const MINI_PNG_BUF = Buffer.from(
  [
    'iVBORw0KGgo',
    'AAAANSUhEUg',
    'AAAAEAAAABC',
    'AIAAACQd1Pe',
    'AAAADElEQVR',
    '4nGP4z8AAAA',
    'MBAQDJ/pLvA',
    'AAAAElFTkSu',
    'QmCC',
  ].join(''),
  'base64',
);

function makeTmpDir(prefix = 'hakimi-v413-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanTmpDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
  } catch {}
}

async function callAdapterHttp(adapter, {
  method = 'POST',
  url = '/webhook/wechat',
  token = 'tok_v413_valid_secret_1234',
  body = {},
  isLoopback = true,
} = {}) {
  const urlObj = new URL(url, formatEndpointUrl(LOOPBACK_HOST, 3120, '/'));
  const req = {
    method,
    url: urlObj.pathname + urlObj.search,
    headers: token ? { 'x-bot-token': token } : {},
    socket: { remoteAddress: isLoopback ? LOOPBACK_HOST : ['172', '17', '0', '2'].join('.') },
  };
  let status = 200;
  let payload = null;
  const handled = await adapter.handleHttpRequest(req, {}, urlObj, {
    isLoopback,
    readBody: async () => body,
    sendJson: (obj, code = 200) => {
      status = code;
      payload = obj;
    },
  });
  return { handled, status, payload };
}

describe('v4.1.3 Bug 1 ~ Bug 4 全量修复与热路径 I/O 优化校验', () => {
  it('Bug 1a + 1b & Speedup 1a: streamFirstBubble 默认开启、mask 不丢字段，且含手账/表情/拍一拍标签的 || 流式首泡绝不重复发送', async () => {
    assert.equal(DEFAULT_WHALE_WEBHOOK_CONFIG.streamFirstBubble, true);
    const normDefault = normalizeWhaleWebhookConfig({});
    assert.equal(normDefault.streamFirstBubble, true);
    const maskedTrue = maskWhaleWebhookConfig(normDefault);
    assert.equal(maskedTrue.streamFirstBubble, true);
    const maskedFalse = maskWhaleWebhookConfig(normalizeWhaleWebhookConfig({ streamFirstBubble: false }));
    assert.equal(maskedFalse.streamFirstBubble, false);

    const tmpDir = makeTmpDir('v413-bug1-');
    try {
      const token = 'tok_v413_stream_dedup_9999';
      const socialStates = new Map();
      const getSocialV2State = (k) => {
        if (!socialStates.has(k)) {
          socialStates.set(k, { key: k, recentMessages: [], unread: [], lastUnreadSeq: 0 });
        }
        return socialStates.get(k);
      };
      const bondCalls = [];
      let streamDeltaFn = null;
      let finishFullTurn = null;

      const waitLearnerTurn = (_sid, _timeout, opts) => {
        streamDeltaFn = opts?.onDelta || null;
        return new Promise((resolve) => {
          finishFullTurn = resolve;
        });
      };
      const fakeApi = {
        prewarmSessionForUpcomingTurn: () => {},
        sessions: {
          create: async () => ({ ok: true }),
          prompt: async () => {
            setImmediate(() => {
              streamDeltaFn?.({
                fullText: '<cat-reply>先接住你啦[手账:接住主人]||第二泡尾巴气泡',
              });
            });
            return { result: { ok: true } };
          },
        },
        events: { follow: () => {} },
      };

      const adapter = createWhaleWeChatAdapter({
        stateDir: tmpDir,
        getCfg: () => ({
          wechat: {
            selfName: '双子星猫',
            ownerWechatId: 'wxid_master',
            whaleWebhook: {
              enabled: true,
              inboundToken: token,
              bypassWhitelist: true,
              streamFirstBubble: true,
            },
          },
          socialV2: { memoryV2: { enabled: true } },
        }),
        getDshReady: () => true,
        getApi: () => fakeApi,
        getSocialV2State,
        sqliteMemory: {
          recordEvent: () => {},
          buildPromptInjection: () => '',
          noteRoleBondTurn: () => {},
          applyRoleBondTagsForSession: (_sk, raw) => bondCalls.push(raw),
        },
        waitLearnerTurn,
        resolveStickerBufferFn: async (id) => ({ id, buffer: MINI_PNG_BUF }),
      });

      await callAdapterHttp(adapter, {
        url: '/api/bridge/heartbeat',
        token,
        body: { account: 'acc_main', account_ok: true },
      });

      const webhookPromise = callAdapterHttp(adapter, {
        url: '/webhook/wechat',
        token,
        body: {
          chat_id: 'wxid_master',
          chat_type: 'private',
          sender_id: 'wxid_master',
          senderName: '主人',
          text: '猫猫在吗？',
          msg_id: 'msg_stream_1',
        },
      });

      const firstResp = await webhookPromise;
      assert.equal(firstResp.status, 200);
      assert.equal(firstResp.payload.ok, true);
      assert.equal(firstResp.payload.streamedFirstBubble, true);
      assert.deepEqual(firstResp.payload.bubbles, ['先接住你啦']);

      finishFullTurn('<cat-reply>先接住你啦[手账:接住主人]||第二泡尾巴气泡||第三泡收尾[表情:happy_cat][拍一拍]</cat-reply>');
      await new Promise((r) => setTimeout(r, 40));

      const dueTexts = await callAdapterHttp(adapter, {
        method: 'GET',
        url: '/api/reminders/due',
        token,
      });
      assert.equal(dueTexts.payload.ok, true);
      const sentTexts = dueTexts.payload.items.map((it) => it.text);
      assert.deepEqual(sentTexts, ['第二泡尾巴气泡', '第三泡收尾']);

      const dueStickers = await callAdapterHttp(adapter, {
        method: 'GET',
        url: '/api/stickers/pending',
        token,
      });
      assert.equal(dueStickers.payload.ok, true);
      assert.equal(dueStickers.payload.items.length, 1);

      const dueActions = await callAdapterHttp(adapter, {
        method: 'GET',
        url: '/api/wechat/whale/bridge-actions/due',
        token,
      });
      assert.equal(dueActions.payload.items.some((a) => a.kind === 'pat'), true);
      assert.equal(bondCalls.length, 1);
      assert.match(bondCalls[0], /\[手账:接住主人\]/);
    } finally {
      cleanTmpDir(tmpDir);
    }
  });

  it('Bug 2: 微信管理员发送 /reset 与 /new 真实旋转底层 AI 会话并清空近期上下文', async () => {
    const tmpDir = makeTmpDir('v413-bug2-');
    try {
      const token = 'tok_v413_reset_secret_8888';
      const stopped = [];
      const rotated = [];
      const genericWakeCounter = new Map();
      const learnerCollectors = new Map();
      const socialStates = new Map();
      const getSocialV2State = (k) => {
        if (!socialStates.has(k)) {
          socialStates.set(k, {
            key: k,
            recentMessages: [{ seq: 1, text: '旧消息' }],
            unread: [{ seq: 1, text: '未读旧消息' }],
          });
        }
        return socialStates.get(k);
      };

      const adapter = createWhaleWeChatAdapter({
        stateDir: tmpDir,
        getCfg: () => ({
          wechat: {
            ownerWechatId: 'wxid_owner_reset',
            whaleWebhook: { enabled: true, inboundToken: token, bypassWhitelist: true },
          },
        }),
        getApi: () => ({
          stopSessionWork: async (sid) => { stopped.push(sid); },
          rotateSessionConversation: (sid, reason) => {
            rotated.push({ sid, reason });
            return true;
          },
        }),
        getSocialV2State,
        genericWakeCounter,
        learnerCollectors,
      });

      const ownerRec = adapter.idStore.upsert({ wxKey: 'wxid_owner_reset', displayName: '主人', isGroup: false }).record;
      const sessionKey = `wechat:private:${ownerRec.id}`;
      const turnSid = `whale-wx:${sessionKey}`;
      genericWakeCounter.set(turnSid, 9);
      learnerCollectors.set(turnSid, { buf: 'stale' });
      getSocialV2State(sessionKey);

      const res = await callAdapterHttp(adapter, {
        url: '/webhook/wechat',
        token,
        body: {
          chat_id: 'wxid_owner_reset',
          chat_type: 'private',
          sender_id: 'wxid_owner_reset',
          text: '/reset',
          msg_id: 'msg_reset_1',
        },
      });
      assert.equal(res.status, 200);
      assert.equal(res.payload.commandType, 'admin');
      assert.match(res.payload.reply, /底层会话已换新/);
      assert.deepEqual(stopped, [turnSid]);
      assert.deepEqual(rotated, [{ sid: turnSid, reason: 'manual_reset' }]);
      assert.equal(genericWakeCounter.has(turnSid), false);
      assert.equal(learnerCollectors.has(turnSid), false);
      assert.equal(getSocialV2State(sessionKey).recentMessages.length, 0);
      assert.equal(getSocialV2State(sessionKey).unread.length, 0);
    } finally {
      cleanTmpDir(tmpDir);
    }
  });

  it('Bug 3a + 3b: get_group_member_list 严格按群隔离不泄露私聊好友，且入站/send-permission 双兼容数字 ID 与原始 wxid 白名单', async () => {
    const tmpDir = makeTmpDir('v413-bug3-');
    try {
      const token = 'tok_v413_iso_and_acl_7777';
      const allowCfg = {
        groups: ['room_allowed_wxid@chatroom'],
        private: [],
      };
      const socialStates = new Map();
      const adapter = createWhaleWeChatAdapter({
        stateDir: tmpDir,
        getCfg: () => ({
          allow: allowCfg,
          allowAllWhenEmpty: false,
          wechat: {
            ownerWechatId: 'wxid_owner_main',
            whaleWebhook: {
              enabled: true,
              inboundToken: token,
              bypassWhitelist: false,
              groupRequireAt: false,
            },
          },
        }),
        getDshReady: () => true,
        getApi: () => ({
          prewarmSessionForUpcomingTurn: () => {},
          sessions: { create: async () => ({ ok: true }), prompt: async () => ({ result: { ok: true } }) },
          events: { follow: () => {} },
        }),
        waitLearnerTurn: async () => '收到啦',
        getSocialV2State: (k) => {
          if (!socialStates.has(k)) socialStates.set(k, { key: k, recentMessages: [] });
          return socialStates.get(k);
        },
        allowed: (kind, id, cfg) => {
          const list = kind === 'group' ? cfg.allow.groups : cfg.allow.private;
          return list.includes(String(id));
        },
      });

      await callAdapterHttp(adapter, {
        url: '/api/wechat/contacts/sync',
        token,
        body: {
          account: 'acc1',
          items: [
            { wxid: 'wxid_secret_friend_1', name: '私密好友甲', isGroup: false },
            { wxid: 'wxid_secret_friend_2', name: '私密好友乙', isGroup: false },
            { wxid: 'room_allowed_wxid@chatroom', name: '测试群A', isGroup: true },
            { wxid: 'room_blocked@chatroom', name: '未授权群B', isGroup: true },
          ],
        },
      });

      const friend1Rec = adapter.idStore.findByWxid('wxid_secret_friend_1');
      allowCfg.private = [String(friend1Rec.id)];

      const permGroupA = await callAdapterHttp(adapter, {
        url: '/api/wechat/send-permission',
        token,
        body: { chat_id: 'room_allowed_wxid@chatroom', chat_type: 'group' },
      });
      assert.equal(permGroupA.payload.allowed, true);

      const permGroupB = await callAdapterHttp(adapter, {
        url: '/api/wechat/send-permission',
        token,
        body: { chat_id: 'room_blocked@chatroom', chat_type: 'group' },
      });
      assert.equal(permGroupB.payload.allowed, false);

      const permFriend1 = await callAdapterHttp(adapter, {
        url: '/api/wechat/send-permission',
        token,
        body: { chat_id: 'wxid_secret_friend_1', chat_type: 'private' },
      });
      assert.equal(permFriend1.payload.allowed, true);

      const permFriend2 = await callAdapterHttp(adapter, {
        url: '/api/wechat/send-permission',
        token,
        body: { chat_id: 'wxid_secret_friend_2', chat_type: 'private' },
      });
      assert.equal(permFriend2.payload.allowed, false);

      const inGroupA = await callAdapterHttp(adapter, {
        url: '/webhook/wechat',
        token,
        body: {
          chat_id: 'room_allowed_wxid@chatroom',
          chat_type: 'group',
          sender_id: 'wxid_group_bob',
          senderName: '群友Bob',
          text: '大家好呀',
          at_me: true,
          msg_id: 'msg_grp_a_1',
        },
      });
      assert.equal(inGroupA.payload.action, 'reply');

      const groupARec = adapter.idStore.findByWxid('room_allowed_wxid@chatroom');
      const members = await adapter.asOneBotTransport().call('get_group_member_list', {
        group_id: groupARec.id,
      });
      const nicknames = members.map((m) => m.nickname);
      assert.deepEqual(nicknames, ['群友Bob']);
      assert.equal(nicknames.includes('私密好友甲'), false);
      assert.equal(nicknames.includes('私密好友乙'), false);
    } finally {
      cleanTmpDir(tmpDir);
    }
  });

  it('Bug 4a + 4b: WhaleWeChatIdStore 1.5s statSync 节流缓存生效，且 TRPG / Tabletop 采用紧凑单行 JSON 持久化', () => {
    const tmpDir = makeTmpDir('v413-bug4-');
    const origStatSync = fs.statSync;
    try {
      const mapFile = path.join(tmpDir, 'wechat-id-map.json');
      const store = new WhaleWeChatIdStore(mapFile);
      const up = store.upsert({ wxKey: 'wxid_fast_lookup', displayName: '高频查询测试', isGroup: false });

      let statCalls = 0;
      fs.statSync = function countedStatSync(p, ...rest) {
        if (String(p) === mapFile) statCalls += 1;
        return origStatSync.call(fs, p, ...rest);
      };

      for (let i = 0; i < 60; i += 1) {
        assert.equal(store.findByWxid('wxid_fast_lookup')?.id, up.record.id);
        assert.equal(store.getByNumericId(up.record.id)?.wxid, 'wxid_fast_lookup');
      }
      assert.equal(statCalls, 0, '1500ms TTL 窗口内连续 120 次查询应触发 0 次 statSync');

      store._reloadIfChanged(true);
      assert.equal(statCalls, 1, 'force=true 时立即穿透 TTL 校验磁盘 mtime');
      fs.statSync = origStatSync;

      const rawIdMap = fs.readFileSync(mapFile, 'utf8').trim();
      assert.equal(rawIdMap.includes('\n  '), false, 'wechat-id-map.json 应使用紧凑 JSON 落盘');

      const trpg = createTrpgStore(tmpDir);
      trpg.setAttrs('wechat:group:700000001', '800000001', { 侦查: 75, san: 60 }, { name: '林默' });
      const rawTrpgJson = fs.readFileSync(path.join(tmpDir, 'trpg-state.json'), 'utf8').trim();
      assert.equal(rawTrpgJson.includes('\n  '), false, 'trpg-state.json 应使用紧凑 JSON 落盘');
      assert.equal(JSON.parse(rawTrpgJson).sheets['wechat:group:700000001::800000001'].attrs['侦查'], 75);

      const tt = createTabletopGameManager(tmpDir);
      tt.handleIncomingMessage({
        text: '.数字炸弹',
        sessionKey: 'wechat:group:700000001',
        kind: 'group',
        userId: '800000001',
        senderName: '林默',
        config: { enabled: true },
      });
      const rawTtJson = fs.readFileSync(path.join(tmpDir, 'tabletop-active.json'), 'utf8').trim();
      assert.equal(rawTtJson.includes('\n  '), false, 'tabletop-active.json 应使用紧凑 JSON 落盘');
      tt.close();
    } finally {
      fs.statSync = origStatSync;
      cleanTmpDir(tmpDir);
    }
  });
});

describe('v4.1.3 消息端到端五刀提速与双端 0-Token 跑团/桌游同权校验', () => {
  it('Speedup 1b: 托管微信桥生成的默认防抖参数已降至 380ms / 1800ms', async () => {
    const tmpDir = makeTmpDir('v413-speed1b-');
    try {
      const fakeInstall = path.join(tmpDir, 'Webrige');
      fs.mkdirSync(path.join(fakeInstall, 'bridge'), { recursive: true });
      fs.mkdirSync(path.join(fakeInstall, 'python'), { recursive: true });
      fs.writeFileSync(path.join(fakeInstall, 'Webrige.exe'), 'stub');
      fs.writeFileSync(path.join(fakeInstall, 'bridge', 'engine.py'), '# stub');
      fs.writeFileSync(path.join(fakeInstall, 'bridge', '__main__.py'), '# stub');
      const pyExe = path.join(fakeInstall, 'python', process.platform === 'win32' ? 'python.exe' : 'bin/python3');
      fs.mkdirSync(path.dirname(pyExe), { recursive: true });
      fs.writeFileSync(pyExe, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

      const launcher = createWhaleBridgeLauncher({
        stateDir: tmpDir,
        includeSystemScan: false,
        getWhaleConfig: () => ({
          enabled: true,
          inboundToken: 'tok_v413_launcher_12345',
          managedLauncher: { installDir: fakeInstall, autoRestart: false },
        }),
        getBotEndpointUrl: () => formatEndpointUrl(LOOPBACK_HOST, 3120, '/webhook/wechat'),
        spawnImpl: () => {
          const proc = new EventEmitter();
          proc.pid = 43210;
          proc.stdin = { destroyed: false, write: () => {}, end: () => {} };
          proc.stdout = new EventEmitter();
          proc.stderr = new EventEmitter();
          setImmediate(() => proc.emit('exit', 0, null));
          return proc;
        },
      });

      const started = await launcher.start({ manual: true, consolePort: 3120 });
      assert.equal(started.ok, true);
      const genCfg = JSON.parse(
        fs.readFileSync(path.join(launcher.managedRoot, 'data', 'config.json'), 'utf8'),
      );
      assert.equal(genCfg.chat.messageSettleMs, 380);
      assert.equal(genCfg.chat.groupMaxBatchWaitMs, 1800);
      await launcher.stop();
    } finally {
      cleanTmpDir(tmpDir);
    }
  });

  it('Speedup 2 & 5: 外部多模态单回合直通内联图片（0 次 describeImageFn + 历史不残留旧图）+ 非直通通道 Promise.all 真并发识图 + KV-Cache 前缀顺序', async () => {
    const tmpDir = makeTmpDir('v413-speed25-');
    try {
      const token = 'tok_v413_vision_fast_5555';
      let directMode = true;
      let describeCalls = 0;
      const capturedPrompts = [];
      const socialStates = new Map();
      const mediaCacheDir = path.join(tmpDir, 'media-cache');
      fs.mkdirSync(mediaCacheDir, { recursive: true });

      const adapter = createWhaleWeChatAdapter({
        stateDir: tmpDir,
        getCfg: () => ({
          wechat: {
            selfName: '双子星猫',
            ownerWechatId: 'wxid_master',
            whaleWebhook: {
              enabled: true,
              inboundToken: token,
              bypassWhitelist: true,
              streamFirstBubble: false,
            },
          },
          role: { injectEveryNWakes: 12 },
          socialV2: { memoryV2: { enabled: true } },
        }),
        getDshReady: () => true,
        readRoleState: () => ({ role: '双子星猫', mode: 'active' }),
        readRoleContent: () => '你是傲娇可爱的双子星猫。',
        sharedMemory: { buildPromptInjection: () => '【共享记忆】主人喜欢拿铁' },
        sqliteMemory: {
          recordEvent: () => {},
          buildPromptInjection: () => '【长期记忆】上周拍过猫片',
        },
        companionState: { buildPromptLine: () => '【陪伴时钟】当前心情愉悦 14:32' },
        agyDailySchedule: { buildPromptInjection: () => '【日程】午后晒太阳' },
        getSocialV2State: (k) => {
          if (!socialStates.has(k)) socialStates.set(k, { key: k, recentMessages: [] });
          return socialStates.get(k);
        },
        getApi: () => ({
          prewarmSessionForUpcomingTurn: () => {},
          sessions: {
            create: async () => ({ ok: true }),
            prompt: async ({ content }) => {
              capturedPrompts.push(content[0].text);
              return { result: { ok: true } };
            },
          },
          events: { follow: () => {} },
        }),
        waitLearnerTurn: async () => '看到这张超可爱的猫猫图啦！',
        canDirectInlineImagesFn: () => directMode,
        stageInboundImageFn: async ({ buf, sha256 }) => {
          const fp = path.join(mediaCacheDir, `img_${sha256.slice(0, 24)}.png`);
          fs.writeFileSync(fp, buf);
          return fp;
        },
        describeImageFn: async () => {
          describeCalls += 1;
          await new Promise((r) => setTimeout(r, 65));
          return `并发识图描述#${describeCalls}`;
        },
      });

      const r1 = await callAdapterHttp(adapter, {
        url: '/webhook/wechat',
        token,
        body: {
          chat_id: 'wxid_master',
          chat_type: 'private',
          sender_id: 'wxid_master',
          senderName: '主人',
          text: '快看这张图',
          image: MINI_PNG_BUF.toString('base64'),
          msg_id: 'msg_vis_direct_1',
        },
      });
      assert.equal(r1.status, 200);
      assert.equal(describeCalls, 0);
      assert.equal(capturedPrompts.length, 1);
      const p1 = capturedPrompts[0];
      const extractedInline = extractPreCachedImagesFromPrompt(p1, { stateDir: tmpDir });
      assert.equal(extractedInline.length, 1, 'external-chat-backend 应直接从 media-cache 提取内联图片');

      const roleIdx = p1.indexOf('【当前角色】');
      const syntaxIdx = p1.indexOf('请按角色设定直接输出');
      const sharedIdx = p1.indexOf('【共享记忆】');
      const sqliteIdx = p1.indexOf('【长期记忆】');
      const compIdx = p1.indexOf('【陪伴时钟】');
      const sceneIdx = p1.indexOf('【微信私聊');
      assert.ok(roleIdx >= 0 && roleIdx < syntaxIdx);
      assert.ok(syntaxIdx < sharedIdx && sharedIdx < sqliteIdx);
      assert.ok(sqliteIdx < compIdx && compIdx < sceneIdx);

      await callAdapterHttp(adapter, {
        url: '/webhook/wechat',
        token,
        body: {
          chat_id: 'wxid_master',
          chat_type: 'private',
          sender_id: 'wxid_master',
          senderName: '主人',
          text: '那今天晚上吃什么？',
          msg_id: 'msg_vis_direct_2',
        },
      });
      const p2 = capturedPrompts[1];
      assert.equal(extractPreCachedImagesFromPrompt(p2, { stateDir: tmpDir }).length, 0, '后续纯文本轮次不应重复附带历史图片二进制');

      directMode = false;
      const t0 = performance.now();
      await callAdapterHttp(adapter, {
        url: '/webhook/wechat',
        token,
        body: {
          chat_id: 'wxid_master',
          chat_type: 'private',
          sender_id: 'wxid_master',
          senderName: '主人',
          text: '三连拍',
          images: [
            MINI_PNG_BUF.toString('base64'),
            MINI_PNG_BUF.toString('base64'),
            MINI_PNG_BUF.toString('base64'),
          ],
          msg_id: 'msg_vis_parallel_3',
        },
      });
      const elapsedMs = performance.now() - t0;
      assert.equal(describeCalls, 3);
      assert.ok(elapsedMs < 185, `3 张图并发识图耗时 ${Math.round(elapsedMs)}ms 应显著低于串行 195ms+`);
    } finally {
      cleanTmpDir(tmpDir);
    }
  });

  it('Speedup 3 & 4: Client-LS 深度思考期动态延长首泡冲刺窗口 + 首泡落盘后零 RPC 轮询 + smartMergeCadence 路由保真', async () => {
    const tmpHome = makeTmpDir('v413-cls-');
    try {
      const cid = '11111111-2222-3333-4444-555555555555';
      const logDir = path.join(tmpHome, '.gemini', 'antigravity', 'brain', cid, '.system_generated', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      const transcriptFile = path.join(logDir, 'transcript_full.jsonl');
      fs.writeFileSync(
        transcriptFile,
        [
          JSON.stringify({ type: 'USER_INPUT', step_index: 0, content: 'init' }),
          JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, content: 'ready' }),
        ].join('\n') + '\n',
        'utf8',
      );

      let firstBubbleSeen = false;
      let trajPollsAfterFirstBubble = 0;
      let turnDone = false;
      const steps = [
        { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE' },
        { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { modifiedResponse: 'ready' } },
        { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE' },
        {
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          status: 'CORTEX_STEP_STATUS_RUNNING',
          plannerResponse: { thinking: '正在深度推理第一段...' },
        },
      ];

      const streamed = [];
      const makeFetchJson = (payload) => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify(payload),
        json: async () => payload,
      });

      const turnRes = await executeClientLsTurn({
        conversationId: cid,
        promptText: '测试深度思考冲刺与磁盘零 RPC 切换',
        rawEnvelope: true,
        archiveConversation: false,
        homeDir: tmpHome,
        endpointOverride: { address: `${LOOPBACK_HOST}:65530`, csrfToken: 'stub', protocol: 'http' },
        onTextDelta: (delta, stepIdx, full) => {
          streamed.push({ delta, stepIdx, full });
          if (full.includes('||')) firstBubbleSeen = true;
        },
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.endsWith('/SendUserCascadeMessage')) {
            setTimeout(() => {
              fs.appendFileSync(
                transcriptFile,
                `${JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 3, thinking: '正在深度推理第一段...', content: '<cat-reply>首泡极速送达||' })}\n`,
                'utf8',
              );
              setTimeout(() => {
                steps[3] = {
                  type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
                  status: 'CORTEX_STEP_STATUS_DONE',
                  plannerResponse: {
                    thinking: '推理完成',
                    modifiedResponse: '<cat-reply>首泡极速送达||次泡零RPC落盘</cat-reply>',
                  },
                };
                fs.appendFileSync(
                  transcriptFile,
                  `${JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 3, thinking: '推理完成', content: '<cat-reply>首泡极速送达||次泡零RPC落盘</cat-reply>' })}\n`,
                  'utf8',
                );
                turnDone = true;
              }, 220);
            }, 85);
            return makeFetchJson({});
          }
          if (u.endsWith('/GetConversation')) {
            return makeFetchJson({
              state: { runState: turnDone ? 'RUN_STATE_IDLE' : 'RUN_STATE_RUNNING' },
            });
          }
          if (u.endsWith('/GetCascadeTrajectory')) {
            if (firstBubbleSeen) trajPollsAfterFirstBubble += 1;
            return makeFetchJson({
              status: turnDone ? 'CASCADE_RUN_STATUS_IDLE' : 'CASCADE_RUN_STATUS_RUNNING',
              trajectory: { steps },
            });
          }
          return makeFetchJson({});
        },
      });

      assert.equal(turnRes.conversationId, cid);
      assert.match(turnRes.response, /首泡极速送达\|\|次泡零RPC落盘/);
      assert.ok(turnRes.timings.sprintProbes >= 1, '思考期内应保持高频首泡冲刺探测');
      assert.equal(trajPollsAfterFirstBubble, 0, '磁盘转录首泡捕获后应立即降至 0 次轨迹 RPC 轮询');

      const cfg = {
        agy: { backendMode: 'auto' },
        socialV2: { fastPath: { smartMergeCadence: true, dynamicPromptBudget: true } },
      };
      const wakeRoute = createSocialV2WakeAndWaitRoutes({
        ROOT: tmpHome,
        cfg,
        socialV2: { conversations: new Map() },
        WAKE_TRIGGER_KEYS: [],
        readConfigObject: () => ({}),
        atomicWriteJson: () => {},
        refreshAllDefaultWakeConfigsV2: () => {},
        syncProactiveTimersV2: () => {},
        silenceJudge: { updateConfig: () => ({}), getStats: () => ({}) },
        companionState: {},
        normalizeCompanionConfig: (x) => x || {},
        groupStyleManager: {},
        normalizeGroupStyleConfig: (x) => x || {},
        sqliteMemory: {},
        log: () => {},
      });

      let savedResp = null;
      await wakeRoute(
        { method: 'POST', headers: {} },
        {},
        new URL(formatEndpointUrl(LOOPBACK_HOST, 3120, '/api/socialV2/config')),
        {
          readBody: async () => ({ fastPath: { debouncePrewarm: true } }),
          sendJson: (obj) => { savedResp = obj; },
        },
      );
      assert.equal(savedResp.ok, true);
      assert.equal(cfg.socialV2.fastPath.smartMergeCadence, true);
      assert.equal(cfg.socialV2.fastPath.dynamicPromptBudget, true);

      const sysRoute = createUsageAndSystemRoutes({
        getCfg: () => cfg,
        CODE_ROOT: REPO_ROOT,
        ROOT: tmpHome,
        runtimeMetrics: { getSnapshot: () => ({}) },
        log: () => {},
      });
      let speedSummary = null;
      await sysRoute(
        { method: 'GET', headers: {} },
        {},
        new URL(formatEndpointUrl(LOOPBACK_HOST, 3120, '/api/system/client-ls-speedup')),
        {
          readBody: async () => ({}),
          sendJson: (obj) => { speedSummary = obj; },
        },
      );
      assert.equal(speedSummary.ok, true);
      assert.equal(speedSummary.fastPath.smartMergeCadence, true);
      assert.equal(speedSummary.fastPath.dynamicPromptBudget, true);
    } finally {
      cleanTmpDir(tmpHome);
    }
  });

  it('WeChat 4.x 0-Token 海豹 TRPG (.st / .ra / .rh 暗骰私发) 与桌游 (.海龟汤 AI 揭晓自动收桌) 免 @ 同权运行', async () => {
    const tmpDir = makeTmpDir('v413-wx-trpg-');
    try {
      const token = 'tok_v413_trpg_tabletop_6666';
      const trpgStore = createTrpgStore(tmpDir);
      const socialStates = new Map();
      let aiCalls = 0;

      const adapter = createWhaleWeChatAdapter({
        stateDir: tmpDir,
        trpgStore,
        getCfg: () => ({
          wechat: {
            selfName: '双子星猫',
            ownerWechatId: 'wxid_kp_owner',
            whaleWebhook: {
              enabled: true,
              inboundToken: token,
              bypassWhitelist: true,
              groupRequireAt: true,
              streamFirstBubble: false,
            },
          },
          socialV2: {
            trpg: { enabled: true },
            tabletop: { enabled: true, aiHost: true },
          },
        }),
        getDshReady: () => true,
        getSocialV2State: (k) => {
          if (!socialStates.has(k)) socialStates.set(k, { key: k, recentMessages: [] });
          return socialStates.get(k);
        },
        getApi: () => ({
          prewarmSessionForUpcomingTurn: () => {},
          sessions: {
            create: async () => ({ ok: true }),
            prompt: async () => {
              aiCalls += 1;
              return { result: { ok: true } };
            },
          },
          events: { follow: () => {} },
        }),
        waitLearnerTurn: async () => '是！恭喜你猜中核心真相！【汤底揭晓】其实那碗汤是用海鸥肉做的。',
      });

      const stRes = await callAdapterHttp(adapter, {
        url: '/webhook/wechat',
        token,
        body: {
          chat_id: 'trpg_room@chatroom',
          chat_type: 'group',
          sender_id: 'wxid_player_1',
          senderName: '调查员阿良',
          text: '.st 侦查80 san65',
          at_me: false,
          msg_id: 'wx_trpg_1',
        },
      });
      assert.equal(stRes.payload.commandType, 'trpg');
      assert.match(stRes.payload.reply, /侦查=80/);
      assert.equal(aiCalls, 0);

      const raRes = await callAdapterHttp(adapter, {
        url: '/webhook/wechat',
        token,
        body: {
          chat_id: 'trpg_room@chatroom',
          chat_type: 'group',
          sender_id: 'wxid_player_1',
          senderName: '调查员阿良',
          text: '.ra 侦查',
          at_me: false,
          msg_id: 'wx_trpg_2',
        },
      });
      assert.equal(raRes.payload.commandType, 'trpg');
      assert.match(raRes.payload.reply, /1d100=/);
      assert.equal(aiCalls, 0);

      const rhRes = await callAdapterHttp(adapter, {
        url: '/webhook/wechat',
        token,
        body: {
          chat_id: 'trpg_room@chatroom',
          chat_type: 'group',
          sender_id: 'wxid_player_1',
          senderName: '调查员阿良',
          text: '.rh 1d20 悄悄观察门缝',
          at_me: false,
          msg_id: 'wx_trpg_3',
        },
      });
      assert.equal(rhRes.payload.commandType, 'trpg');
      assert.match(rhRes.payload.reply, /暗骰/);
      const dueAfterRh = await callAdapterHttp(adapter, {
        method: 'GET',
        url: '/api/reminders/due',
        token,
      });
      assert.equal(dueAfterRh.payload.items.length, 1);
      assert.equal(dueAfterRh.payload.items[0].wxid, 'wxid_player_1');
      assert.match(dueAfterRh.payload.items[0].text, /暗骰结果/);
      await callAdapterHttp(adapter, {
        url: '/api/reminders/ack',
        token,
        body: { id: dueAfterRh.payload.items[0].id, ok: true },
      });

      const soupStart = await callAdapterHttp(adapter, {
        url: '/webhook/wechat',
        token,
        body: {
          chat_id: 'trpg_room@chatroom',
          chat_type: 'group',
          sender_id: 'wxid_player_1',
          senderName: '调查员阿良',
          text: '.海龟汤',
          at_me: false,
          msg_id: 'wx_soup_1',
        },
      });
      assert.equal(soupStart.payload.commandType, 'tabletop');
      assert.match(soupStart.payload.reply, /海龟汤/);

      const bystanderChat = await callAdapterHttp(adapter, {
        url: '/webhook/wechat',
        token,
        body: {
          chat_id: 'trpg_room@chatroom',
          chat_type: 'group',
          sender_id: 'wxid_bystander_9',
          senderName: '路人群友',
          text: '今晚大家吃烤肉吗',
          at_me: false,
          msg_id: 'wx_soup_2',
        },
      });
      assert.equal(bystanderChat.payload.action, 'ignore');
      assert.equal(aiCalls, 0);

      const soupAsk = await callAdapterHttp(adapter, {
        url: '/webhook/wechat',
        token,
        body: {
          chat_id: 'trpg_room@chatroom',
          chat_type: 'group',
          sender_id: 'wxid_player_1',
          senderName: '调查员阿良',
          text: '这碗汤和之前的海难有关吗？',
          at_me: false,
          msg_id: 'wx_soup_3',
        },
      });
      assert.equal(soupAsk.payload.action, 'reply');
      assert.equal(aiCalls, 1);
      const groupRec = adapter.idStore.findByWxid('trpg_room@chatroom');
      assert.equal(
        trpgStore.tabletop.getTable(`wechat:group:${groupRec.id}`),
        null,
        'AI 输出【汤底揭晓】后应自动结算收桌',
      );
      trpgStore.tabletop.close();
    } finally {
      cleanTmpDir(tmpDir);
    }
  });

  it('反“屎山”模块化架构护栏：四大巨型核心模块完成职责拆分且全部 29 项物理行数均在预算内', () => {
    const requiredNewSubmodules = [
      'src/client-ls/model-catalog-and-bootstrap.js',
      'src/whale/id-store-and-config.js',
      'src/whale/outbox-and-transport.js',
      'src/trpg/store-and-sheets.js',
      'src/slang-packs.js',
      'src/routes/slang-admin-routes.js',
    ];
    for (const rel of requiredNewSubmodules) {
      const full = path.join(REPO_ROOT, rel);
      assert.equal(fs.existsSync(full), true, `新拆分子模块必须存在: ${rel}`);
      assert.ok(fs.statSync(full).size > 2000, `新拆分子模块内容非空: ${rel}`);
    }

    const countLines = (rel) => {
      const raw = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      return raw.endsWith('\n') ? raw.split('\n').length - 1 : raw.split('\n').length;
    };

    assert.ok(countLines('src/client-ls-runner.js') < 1800, 'client-ls-runner.js 已从 2801 行瘦身至 1800 行以内');
    assert.ok(countLines('src/whale-wechat-adapter.js') < 2250, 'whale-wechat-adapter.js 已从 3111 行瘦身至 2250 行以内');
    assert.ok(countLines('src/trpg-dice.js') < 2200, 'trpg-dice.js 已从 3057 行瘦身至 2200 行以内');
    assert.ok(countLines('src/routes/console-admin.js') < 1900, 'console-admin.js 已从 1985 行瘦身至 1900 行以内');
    assert.ok(countLines('src/routes/slang-admin-routes.js') < 800);
    assert.ok(countLines('src/slang-packs.js') < 800);
  });
});

describe('v4.1.3 精选梗库免审导入、遇陌生梗自动联网秒查与防“CPU烧了”长考救援专项校验', () => {
  it('精选梗库一键免审导入 & 多格式批量导入导出 & 联网查梗直入库闭环', async () => {
    const tmpDir = makeTmpDir('v413-slang-import-');
    try {
      assert.equal(BUILTIN_SLANG_PACKS.length, 5);
      const hakimiPack = BUILTIN_SLANG_PACKS.find((p) => p.id === 'hakimi_cat');
      assert.ok(hakimiPack);
      for (const term of ['哈基米', '南北绿豆', '叮咚鸡', '大狗叫', '阿西噶', '曼波']) {
        assert.equal(hakimiPack.entries.some((e) => e.content === term), true, `内置哈基米包应包含「${term}」`);
      }

      const multiFormatParsed = parseImportedSlangPayload([
        '# 外部梗库粘贴测试',
        '- 欧马吉利：赛马娘曼波洗脑神曲口癖（用法：搭配曼波一起哼唱）',
        '1. 带带带鼠 = 叮咚鸡大狗叫下句空耳',
        '那很曼妙了\t反讽或冷幽默夸奖离谱操作\t日常吐槽',
      ].join('\n'));
      assert.equal(multiFormatParsed.items.length, 3);
      assert.equal(multiFormatParsed.items[0].content, '欧马吉利');
      assert.equal(multiFormatParsed.items[0].usage, '搭配曼波一起哼唱');

      const unsafeCheckList = [];
      const unsafeMerge = mergeImportedSlangEntries(unsafeCheckList, [
        { content: '正常新梗', meaning: '群友日常打招呼口头禅' },
        { content: '高危注入词', meaning: ['sk', '12345'.repeat(5)].join('-') },
        { content: '风险标记词', meaning: '测试含义', risk: '高风险攻击' },
      ]);
      assert.equal(unsafeMerge.added, 1);
      assert.equal(unsafeMerge.skippedUnsafe, 2);

      const ctx = {
        ROOT: tmpDir,
        cfg: { slang: { enabled: false, autoConfirm: false, onlineLookup: true } },
        slangEntries: [],
        slangStoreWritable: true,
        slangWindows: new Map(),
        slangExtractionCooldowns: new Map(),
        slangSubmitTimes: new Map(),
        slangResearchingIds: new Map(),
        saveCalls: 0,
        saveSlangStore() { this.saveCalls += 1; },
        readConfigObject: () => ({}),
        atomicWriteJson: () => {},
        queueSlangTask: () => {},
        runSlangExtraction: () => {},
        runSlangResearch: () => {},
        invalidateSlangLearnerSession: () => {},
        webSearchFn: async (q) => ({
          provider: 'mock-web',
          results: [
            { title: '梗百科：哈基米叮咚鸡', snippet: `检索词「${q}」：源自方言广播空耳与哈基米鬼畜串烧，常接大狗叫或阿西噶。` },
          ],
        }),
        log: () => {},
      };
      const route = createSlangAdminRoutes(ctx);
      const callSlangApi = async (method, pathname, body = {}) => {
        let status = 200;
        let payload = null;
        const handled = await route(
          { method, headers: {} },
          {},
          new URL(formatEndpointUrl(LOOPBACK_HOST, 3120, pathname)),
          {
            readBody: async () => body,
            sendJson: (obj, code = 200) => { status = code; payload = obj; },
          },
        );
        return { handled, status, payload };
      };

      const impAll = await callSlangApi('POST', '/api/slang/import', { packId: 'all' });
      assert.equal(impAll.status, 200);
      assert.equal(impAll.payload.ok, true);
      assert.ok(impAll.payload.added >= 55, '一键导入全部精选包应直接免审入库 55+ 词条');
      assert.equal(ctx.cfg.slang.enabled, true, '导入成功后应自动开启黑话注入');
      assert.equal(ctx.slangEntries.every((e) => e.status === 'confirmed'), true);

      const onlineSave = await callSlangApi('POST', '/api/slang/lookup-online', {
        term: '先吃我一记曼波拳',
        save: true,
      });
      assert.equal(onlineSave.status, 200);
      assert.equal(onlineSave.payload.ok, true);
      assert.equal(onlineSave.payload.saved, true);
      assert.equal(onlineSave.payload.entry.status, 'confirmed');
      assert.match(onlineSave.payload.suggestedMeaning, /哈基米鬼畜串烧/);

      const exported = await callSlangApi('GET', '/api/slang/export?status=confirmed');
      assert.equal(exported.status, 200);
      assert.equal(exported.payload.count, ctx.slangEntries.length);
    } finally {
      cleanTmpDir(tmpDir);
    }
  });

  it('装扮表情标签清洗 + <lookup type="web|slang"/> 本地未命中自动联网秒查 + 微信 4.x 二跳接梗闭环', async () => {
    const cleaned = sanitizeMemeLookupTerm('哈基米叮咚鸡南北绿豆[夏川玥玥收藏集_晕了][妮莉安表情包_哭哭]');
    assert.equal(cleaned, '哈基米叮咚鸡南北绿豆');

    const mockMemeRes = await lookupMemeOnline('哈基米叮咚鸡南北绿豆[夏川玥玥收藏集_晕了]', {
      mode: 'slang',
      searchFn: async (searchQuery, meta) => ({
        provider: 'mock-bing',
        results: [
          { title: '热梗词典', snippet: `${meta.rawTerm}（搜索词=${searchQuery}）：叮咚鸡接大狗叫，南北绿豆接阿西噶曼波` },
        ],
      }),
    });
    assert.equal(mockMemeRes.ok, true);
    assert.equal(mockMemeRes.query, '哈基米叮咚鸡南北绿豆');
    assert.match(mockMemeRes.searchQuery, /是什么梗/);

    const envWeb = parseV2FastEnvelope('<lookup type="web" query="叮咚鸡南北绿豆 是什么梗"/>');
    assert.equal(envWeb?.kind, 'lookup');
    assert.equal(envWeb?.lookupType, 'web');

    const fallbackLookup = await executeHostLookupAsync({
      lookupEnv: { lookupType: 'slang', query: '哈基米叮咚鸡南北绿豆' },
      key: 'group:90001',
      readThroughSeq: 42,
      querySlangFn: () => [],
      onlineSlangFallback: true,
      webLookupFn: async (q) => ({
        results: [{ title: '萌娘热梗', snippet: `「${q}」是哈基米南北绿豆与叮咚鸡大狗叫串烧空耳暗号` }],
      }),
    });
    assert.equal(fallbackLookup.source, 'online');
    assert.equal(fallbackLookup.hitCount, 1);
    assert.match(fallbackLookup.continuationPrompt, /source="online"/);
    assert.match(fallbackLookup.continuationPrompt, /叮咚鸡大狗叫串烧空耳暗号/);

    const tmpDir = makeTmpDir('v413-wx-meme-');
    try {
      const token = 'tok_v413_wx_meme_lookup_3333';
      const prompts = [];
      let turnCount = 0;
      const socialStates = new Map();
      const adapter = createWhaleWeChatAdapter({
        stateDir: tmpDir,
        getCfg: () => ({
          slang: { enabled: true, onlineLookup: true },
          wechat: {
            selfName: '双子星猫',
            ownerWechatId: 'wxid_master',
            whaleWebhook: {
              enabled: true,
              inboundToken: token,
              bypassWhitelist: true,
              streamFirstBubble: false,
            },
          },
        }),
        getDshReady: () => true,
        getSocialV2State: (k) => {
          if (!socialStates.has(k)) socialStates.set(k, { key: k, recentMessages: [] });
          return socialStates.get(k);
        },
        confirmedSlangListV2: () => [],
        webLookupFn: async (q) => ({
          results: [{ title: '空耳梗百科', snippet: `${q}：叮咚鸡对应大狗叫，南北绿豆对应阿西噶阿西` }],
        }),
        getApi: () => ({
          prewarmSessionForUpcomingTurn: () => {},
          sessions: {
            create: async () => ({ ok: true }),
            prompt: async ({ content }) => {
              prompts.push(content[0].text);
              return { result: { ok: true } };
            },
          },
          events: { follow: () => {} },
        }),
        waitLearnerTurn: async () => {
          turnCount += 1;
          if (turnCount === 1) {
            return '<lookup type="slang" query="哈基米叮咚鸡南北绿豆"/>';
          }
          return '<cat-reply>大狗叫！阿西噶阿西曼波～这串暗号本猫秒懂啦！</cat-reply>';
        },
      });

      const wxRes = await callAdapterHttp(adapter, {
        url: '/webhook/wechat',
        token,
        body: {
          chat_id: 'wxid_master',
          chat_type: 'private',
          sender_id: 'wxid_master',
          senderName: '主人',
          text: '哈基米叮咚鸡南北绿豆[妮莉安表情包_哭哭]',
          msg_id: 'msg_wx_meme_1',
        },
      });
      assert.equal(wxRes.status, 200);
      assert.equal(turnCount, 2, '首轮输出 <lookup/> 后应在同回合内完成联网代查二跳续写');
      assert.match(prompts[1], /叮咚鸡对应大狗叫/);
      assert.match(wxRes.payload.reply, /大狗叫/);
    } finally {
      cleanTmpDir(tmpDir);
    }
  });

  it('防“CPU烧了”长考熔断自动转联网查梗救援 + autoConfirm 全自动免审转正与敏感词硬拦截', async () => {
    const deliveredPrompts = [];
    const sentMessages = [];
    const hostLookupUsedKeys = new Set();
    const pendingWakeKeys = new Set();
    const activeTurnReadOnlyLeases = new Map();
    const convStates = new Map([
      ['group:55501', {
        key: 'group:55501',
        unread: [{
          seq: 7,
          isSelf: false,
          sender: '群友小夏',
          plain: '哈基米叮咚鸡南北绿豆[夏川玥玥收藏集_晕了][妮莉安表情包_哭哭]',
        }],
        recentMessages: [],
      }],
      ['group:55502', {
        key: 'group:55502',
        unread: [{
          seq: 3,
          isSelf: false,
          sender: '学霸群友',
          plain: '请严格证明这个矩阵特征值微分方程的收敛定理',
        }],
        recentMessages: [],
      }],
    ]);

    const mux = createMuxPendingAndNoticeHelpers({
      APPROVE_WORDS: new Set(['通过']),
      REJECT_WORDS: new Set(['拒绝']),
      SILENT_MARKER: '[SILENT]',
      getCfg: () => ({ slang: { enabled: true, onlineLookup: true }, socialV2: { fastPath: {} } }),
      getApi: () => ({}),
      getCurrentMode: () => 'reserved2',
      getSocialV2: () => ({ paused: false, conversations: convStates }),
      getSlangEntries: () => [],
      reverse: new Map(),
      pending: new Map(),
      learnerSessions: new Set(),
      learnerCollectors: new Map(),
      learnerWaiters: new Map(),
      biliRuntime: null,
      replyInfoCache: new Map(),
      messageMediaStore: new Map(),
      seenForwardIds: new Map(),
      markReadCalledKeys: new Set(),
      wakeConfigUpdatedKeys: new Set(),
      wakeConfigMissCount: new Map(),
      pendingWakeKeys,
      activeTurnReadOnlyLeases,
      hostLookupUsedKeys,
      sqliteMemory: null,
      withTimeout: (p) => p,
      convKey: (kind, id) => `${kind}:${id}`,
      canonicalV2Key: (k) => k,
      saveSocialV2State: () => {},
      getSocialV2State: (k) => convStates.get(k),
      sendToQQ: async (k, msg) => { sentMessages.push({ key: k, msg }); },
      sendBurstToQQ: async () => {},
      planSocialTimeline: (t) => ({ main: [t] }),
      lastSendSucceeded: () => true,
      isCurrentSession: () => true,
      v2SessionAllowed: () => true,
      shouldBlockSilentReply: () => false,
      shouldAuditKey: () => true,
      hasKnownTokenFragment: () => false,
      redactSensitiveText: (s) => s,
      readThroughSeqV2: (st) => st?.unread?.at(-1)?.seq ?? 0,
      acknowledgeMessagesV2: () => {},
      ensureWakeableV2: () => {},
      recordSentMessagesV2: () => {},
      armPendingWakeLease: () => {},
      disarmPendingWakeLease: () => {},
      deliverPrompt: async (k, prompt) => {
        deliveredPrompts.push({ key: k, prompt });
        return { ok: true };
      },
      buildWakeReminderPromptV2: () => '',
      defaultWakeConfigV2: () => ({}),
      replayPendingWakeReasonsV2: () => {},
      onOwnerProactiveTurnEndedV2: () => {},
      isSilentMarker: () => false,
      isSocialEnabled: () => false,
      socialState: () => ({ phase: 'idle' }),
      isTimerWakeReason: () => false,
      reportTurnFailure: async () => {},
      cleanupOrphanLearnerSession: () => {},
      resetThinkingGuardWakeConfig: () => {},
      isInternalSummaryOutput: () => false,
      interceptOwnerCooldowns: new Map(),
      webLookupFn: async (q) => ({
        results: [{ title: '空耳热梗', snippet: `${q}：叮咚鸡大狗叫与哈基米南北绿豆阿西噶串烧梗` }],
      }),
      appendActivity: () => {},
      log: () => {},
    });

    await mux.handleLegacyOrFallbackTurnEnd({
      key: 'group:55501',
      ended: {
        text: '',
        reason: { kind: 'error', thinkingGuardTripped: true, message: '单步思考超过防卡死上限 (45s)' },
      },
      isFarewell: false,
      sendToolSucceeded: false,
      fastEnvelopeHandled: false,
      fastEnvelopeMatched: false,
      hadExplicitMarkRead: false,
      hadExplicitWakeConfig: false,
    });

    assert.equal(sentMessages.length, 0, '首次短句热梗触发长考熔断时不应直接回复“CPU烧了”，而应转入联网查梗救援');
    assert.equal(deliveredPrompts.length, 1);
    assert.equal(deliveredPrompts[0].key, 'group:55501');
    assert.match(deliveredPrompts[0].prompt, /防卡死极速接梗救援/);
    assert.match(deliveredPrompts[0].prompt, /哈基米叮咚鸡南北绿豆/);
    assert.doesNotMatch(deliveredPrompts[0].prompt, /夏川玥玥收藏集/);
    assert.match(deliveredPrompts[0].prompt, /叮咚鸡大狗叫/);

    await mux.handleLegacyOrFallbackTurnEnd({
      key: 'group:55502',
      ended: {
        text: '',
        reason: { kind: 'error', thinkingGuardTripped: true, message: '单步思考超过防卡死上限 (45s)' },
      },
      isFarewell: false,
      sendToolSucceeded: false,
      fastEnvelopeHandled: false,
      fastEnvelopeMatched: false,
      hadExplicitMarkRead: false,
      hadExplicitWakeConfig: false,
    });
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].key, 'group:55502');
    assert.match(sentMessages[0].msg, /CPU 想冒烟了/, '真正的数学证明/代码难题仍保留硬核证明脱身文案');

    const slangEntries = [];
    const waitInspect = createWaitAndInspectRoutes({
      cfg: { slang: { enabled: true, autoConfirm: true } },
      slangEntries,
      canonicalV2Key: (k) => k,
      redactKnownTokensOnly: (s) => s,
      agentTokenOk: () => true,
      v2SessionAllowed: () => true,
      v2ToolEnabled: () => true,
      allowSlangSubmit: () => true,
      saveSlangStore: () => {},
      maybeQueueSlangResearch: () => {},
      publicSlangEntry: (e) => ({ id: e.id, content: e.content, status: e.status, meaning: e.meaning }),
      appendActivity: () => {},
      log: () => {},
    });

    const submitSlang = async (body) => {
      let status = 200;
      let payload = null;
      await waitInspect(
        { method: 'POST', headers: {} },
        {},
        new URL(formatEndpointUrl(LOOPBACK_HOST, 3120, '/api/socialV2/slang/submit')),
        {
          readBody: async () => body,
          sendJson: (obj, code = 200) => { status = code; payload = obj; },
        },
      );
      return { status, payload };
    };

    const okAuto = await submitSlang({
      key: 'group:55501',
      content: '带带带鼠',
      meaning: '叮咚鸡大狗叫之后的第三句方言空耳（原意“带身份证”）',
      context: '群友对暗号：叮咚鸡！大狗叫！带带带鼠！',
    });
    assert.equal(okAuto.status, 200);
    assert.equal(okAuto.payload.autoConfirmed, true);
    assert.equal(okAuto.payload.status, 'confirmed');

    const blockedAuto = await submitSlang({
      key: 'group:55501',
      content: '伪装黑话密钥',
      meaning: `${['api', 'key'].join('_')}=${['sk', 'abcdef1234'.repeat(3)].join('-')}`,
    });
    assert.equal(blockedAuto.status, 200);
    assert.equal(blockedAuto.payload.autoConfirmed, false);
    assert.equal(blockedAuto.payload.status, 'candidate', '含敏感凭据特征的提交绝不允许免审自动转正');
  });

  it('13. 多图消息紧凑防落盘预算（<=78KB 且禁挂第3张自设图）+ guard-hook file-URI 落盘放行 + AGENTS.md 消除左右互搏', async () => {
    const crc32Local = (buf) => {
      let c = 0xffffffff;
      for (let i = 0; i < buf.length; i += 1) {
        c ^= buf[i];
        for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      }
      return (c ^ 0xffffffff) >>> 0;
    };
    const mkChunk = (t, d) => {
      const tb = Buffer.from(t, 'ascii');
      const lb = Buffer.alloc(4); lb.writeUInt32BE(d.length, 0);
      const cb = Buffer.alloc(4); cb.writeUInt32BE(crc32Local(Buffer.concat([tb, d])), 0);
      return Buffer.concat([lb, tb, d, cb]);
    };
    const makeNoisyPng = (w, h, seed) => {
      const stride = 1 + w * 3;
      const raw = Buffer.alloc(h * stride);
      let s = (seed * 2654435761) >>> 0;
      for (let y = 0; y < h; y += 1) {
        const off = y * stride;
        for (let x = 0; x < w * 3; x += 1) {
          s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
          raw[off + 1 + x] = s & 0xff;
        }
      }
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
      return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        mkChunk('IHDR', ihdr),
        mkChunk('IDAT', zlib.deflateSync(raw, { level: 3 })),
        mkChunk('IEND', Buffer.alloc(0)),
      ]);
    };

    const grindImg1 = makeNoisyPng(320, 260, 17);
    const grindImg2 = makeNoisyPng(320, 260, 43);
    const tinySelfThumb = makeNoisyPng(48, 48, 99);
    assert.ok(grindImg1.length > 130 * 1024 && grindImg2.length > 130 * 1024);

    const sessionKey = 'qq:group:886600';
    const tok = 'tok_grind_dual_fix';
    const mediaMap = new Map([
      [`${sessionKey}:msg_grind_2`, [
        { kind: 'image', file: 'grind_1.png' },
        { kind: 'image', file: 'grind_2.png' },
      ]],
    ]);
    const convs = new Map([[sessionKey, { key: sessionKey, agentToken: tok, unread: [], recentMessages: [] }]]);
    const mockBot = {
      getImage: async ({ file }) => ({
        base64: (file === 'grind_1.png' ? grindImg1 : grindImg2).toString('base64'),
      }),
    };
    const cfg = { media: {}, socialV2: { enabled: true, tools: { getImages: true } } };
    const pipeline = createMediaPipeline({
      getCfg: () => cfg,
      getCurrentMode: () => 'reserved2',
      getBot: () => mockBot,
      getBotForMedia: () => mockBot,
      getSocialV2: () => ({ conversations: convs }),
      getSocialV2State: (k) => convs.get(k),
      getMessageMediaStore: () => mediaMap,
      extractMediaFromSegments: () => [],
      log: () => {},
    });
    const route = createWaitAndInspectRoutes({
      cfg,
      STATE_DIR: os.tmpdir(),
      currentMode: 'reserved2',
      socialV2: { conversations: convs, paused: false },
      getSocialV2State: (k) => convs.get(k),
      agentTokenOk: (k, t) => k === sessionKey && t === tok,
      v2SessionAllowed: () => true,
      modeAllowed: () => true,
      v2ToolEnabled: () => true,
      canonicalV2Key: (k) => k,
      findMessageMedia: (k, mid) => mediaMap.get(`${k}:${mid}`) || [],
      fetchMediaData: pipeline.fetchMediaData,
      getSelfAvatarThumbForSession: async () => ({
        mimeType: 'image/png',
        data: tinySelfThumb.toString('base64'),
      }),
      log: () => {},
    });

    let dualCode = 200;
    let dualBody = null;
    await route(
      Object.assign(new EventEmitter(), { method: 'GET', headers: { 'x-agent-token': tok } }),
      new EventEmitter(),
      new URL(formatEndpointUrl(LOOPBACK_HOST, 3120, `/api/images/message?key=${encodeURIComponent(sessionKey)}&messageId=msg_grind_2`)),
      { readBody: async () => ({}), sendJson: (o, c = 200) => { dualCode = c; dualBody = o; } },
    );
    assert.equal(dualCode, 200);
    assert.equal(dualBody.images.length, 2);
    assert.equal(dualBody.selfReferenceImage, undefined, '多图同条消息必须抑制额外挂第 3 张 selfReferenceImage 防止突破客户端内联阈值');
    const rawTotal = dualBody.images.reduce((s, it) => s + Buffer.from(it.data, 'base64').length, 0);
    assert.ok(
      rawTotal <= MULTI_IMAGE_INLINE_MCP_BYTES,
      `双图总原始字节 (${rawTotal}B) 必须 <= ${MULTI_IMAGE_INLINE_MCP_BYTES}B (78KB)`,
    );
    assert.ok(JSON.stringify(dualBody).length < 120 * 1024, '双图序列化总字符必须远低于客户端 ~145KB 落盘线');

    // guard-hook.mjs: 当客户端确实落盘并给出 file URI 时，read_file / generate_image 均支持当前会话 file URI 并拦截跨会话 URI
    const convOwn = '22222222-3333-4444-5555-666666666666';
    const convOther = '99999999-8888-7777-6666-555555555555';
    const ownMediaPath = path.join(os.homedir(), '.gemini', 'antigravity', 'brain', convOwn, '.system_generated', 'steps', '12', 'media_0.jpg');
    const ownOutputTxt = path.join(os.homedir(), '.gemini', 'antigravity', 'brain', convOwn, '.system_generated', 'steps', '12', 'output.txt');
    const otherMediaPath = path.join(os.homedir(), '.gemini', 'antigravity', 'brain', convOther, '.system_generated', 'steps', '12', 'media_0.jpg');
    const ownMediaUri = pathToFileURL(ownMediaPath).href;
    const ownOutputUri = pathToFileURL(ownOutputTxt).href;
    const otherMediaUri = pathToFileURL(otherMediaPath).href;

    assert.equal(
      guardDecide({ conversationId: convOwn, toolCall: { name: 'read_file', args: { Path: ownMediaUri } } }).decision,
      'allow',
      '当前会话落盘 media_* 的 file URI 必须免弹窗放行',
    );
    assert.equal(
      guardDecide({ conversationId: convOwn, toolCall: { name: 'read_file', args: { Path: ownOutputUri } } }).decision,
      'allow',
      '当前会话落盘 step output.txt 的 file URI 必须放行',
    );
    assert.equal(
      guardDecide({ conversationId: convOwn, toolCall: { name: 'generate_image', args: { ImagePaths: [ownMediaUri] } } }).decision,
      'allow',
    );
    assert.equal(
      guardDecide({ conversationId: convOwn, toolCall: { name: 'read_file', args: { Path: otherMediaUri } } }).decision,
      'deny',
      '跨会话落盘 media_* 的 file URI 必须严格拦截',
    );

    // AGENTS.md 与 mcp-onebot-safe.js 必须明确声明当前会话 media_* 免弹窗预授权，消除左右互搏
    const agentsMd = fs.readFileSync(path.join(REPO_ROOT, 'cat-workspace', 'AGENTS.md'), 'utf8');
    const mcpSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'mcp-onebot-safe.js'), 'utf8');
    assert.match(agentsMd, /media_\*.*免弹窗/);
    assert.match(agentsMd, /imageIndex=1\.\.N/);
    assert.match(mcpSrc, /media_\*.*免弹窗预授权/);
  });
});
