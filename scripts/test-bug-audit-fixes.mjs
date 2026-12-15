import { fileURLToPath as __shimFileUrl } from 'node:url';
import { dirname as __shimDir, resolve as __shimResolve } from 'node:path';
import { installSplitSourceTestShim as __installSplitShim } from './helpers/split-source-test-shim.mjs';
__installSplitShim(__shimResolve(__shimDir(__shimFileUrl(import.meta.url)), '..'));
import { assembleConsoleTemplate } from '../src/console-template-assembler.js';
/**
 * 全仓深度审计修复回归单测 (scripts/test-bug-audit-fixes.mjs)
 *
 * 覆盖 6 项真实生产级缺陷回归校验：
 * 1. [P0] POST /api/remote-task/config 与 POST /api/join-requests/config 接入真实 readConfigObject(file) 时正确传入 configFile，不再因 undefined 路径抛 500；
 * 2. [P0] remote-task-runner 读取聊天记录时对接真实 socialV2 会话结构 ({ recentMessages, unread }) 并按 seq/messageId 去重；
 * 3. [P1] remote-task-runner 对接真实 executeClientLsTurn 三参 onTextDelta(delta, stepIndex, fullText) 时正常触发 `||` 首泡流式抢发；
 * 4. [P1] join-requests 在配置 minQqLevel > 0 时，对 0 级新注册小号 (qqLevel=0) 与未知/隐藏等级 (qqLevel=null) 严格拦截转人工复核，禁止绕过门槛自动秒过；
 * 5. [P2] executeGroupAdminAction(action='mute') 支持 qq_group_admin MCP 传入 "10m"/"2h"/"1d" 等带单位时长字符串及纯秒数；
 * 6. [P2] createUsageAndSystemRoutes 解构透传 getConsoleAssetVer，使 GET /api/system/version 正常返回实时 uiAssetVer。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readConfigObject, atomicWriteJson } from '../src/bridge/bootstrap-fs-and-lock.js';
import { createRemoteTaskRunner } from '../src/remote-task-runner.js';
import { createRemoteTaskRoutes } from '../src/routes/remote-task.js';
import {
  evaluateJoinRequestPolicy,
  createJoinRequestManager,
} from '../src/join-requests.js';
import { createJoinRequestRoutes } from '../src/routes/join-requests.js';
import { createBotPermissionsManager } from '../src/bot-permissions.js';
import { createUsageAndSystemRoutes } from '../src/routes/usage-and-system.js';
import {
  DEFAULT_SMART_CHIME_CONFIG,
  normalizeSmartChimeConfig,
  shouldConvertReplyToAutoVoice,
} from '../src/group-enhancements.js';
import { createSocialV2MediaRoutes } from '../src/routes/social-v2-media.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-bug-audit-test-'));

async function invokeHandler(handler, method, pathname, body = {}) {
  let captured = null;
  const url = { pathname, searchParams: new URLSearchParams() };
  const handled = await handler(
    { method, headers: {} },
    {},
    url,
    {
      readBody: async () => body,
      sendJson: (payload, status = 200) => {
        captured = { status, body: payload };
      },
    },
  );
  return { handled, ...(captured || { status: 0, body: null }) };
}

try {
  // ── Bug #1: 真实 readConfigObject(file) + atomicWriteJson 持久化不抛 500 ─────
  const freshDir = path.join(tmpRoot, 'fresh-install');
  fs.mkdirSync(freshDir, { recursive: true });
  const liveCfg1 = { ownerQQ: 10001 };

  const rtRunner1 = createRemoteTaskRunner({
    ROOT: freshDir,
    stateDir: freshDir,
    getCfg: () => liveCfg1,
    createStandbyCascadeFn: async () => ({ ok: true, cascadeId: 'cas_warm_1', createdAt: Date.now() }),
  });
  const rtRoutes = createRemoteTaskRoutes({
    ROOT: freshDir,
    getCfg: () => liveCfg1,
    readConfigObject,
    atomicWriteJson,
    remoteTaskRunner: rtRunner1,
    fetchImpl: async () => { throw new Error('offline'); },
  });

  // 1a. 首次无 config.json 时也能平滑落盘
  const saveRtFresh = await invokeHandler(rtRoutes, 'POST', '/api/remote-task/config', {
    enabled: true,
    model: 'flash',
  });
  assert.equal(saveRtFresh.handled, true);
  assert.equal(saveRtFresh.status, 200);
  assert.equal(saveRtFresh.body?.ok, true);
  assert.equal(saveRtFresh.body?.config?.enabled, true);

  // 写入已有字段验证二次合并不会丢失 ownerQQ 且不会抛 readFileSync(undefined)
  const cfgPath = path.join(freshDir, 'config.json');
  const diskAfterRt = readConfigObject(cfgPath);
  diskAfterRt.ownerQQ = 10001;
  atomicWriteJson(cfgPath, diskAfterRt);

  const jrMgr1 = createJoinRequestManager({
    getCfg: () => liveCfg1,
  });
  const jrRoutes = createJoinRequestRoutes({
    ROOT: freshDir,
    getCfg: () => liveCfg1,
    readConfigObject,
    atomicWriteJson,
    joinRequestManager: jrMgr1,
  });

  const saveJrExisting = await invokeHandler(jrRoutes, 'POST', '/api/join-requests/config', {
    enabled: true,
    groupMode: 'keyword',
    approveKeywords: ['哈基米'],
    minQqLevel: 12,
    syncOnConnect: false,
  });
  assert.equal(saveJrExisting.handled, true);
  assert.equal(saveJrExisting.status, 200);
  assert.equal(saveJrExisting.body?.ok, true);

  const diskMerged = readConfigObject(cfgPath);
  assert.equal(diskMerged.ownerQQ, 10001, '保存子模块开关严禁丢失原有 ownerQQ 配置');
  assert.equal(diskMerged.remoteTask?.enabled, true);
  assert.equal(diskMerged.remoteTask?.model, 'flash');
  assert.equal(diskMerged.joinRequests?.enabled, true);
  assert.equal(diskMerged.joinRequests?.minQqLevel, 12);
  jrMgr1.close();

  // ── Bug #2 & #3: 真实 socialV2 { recentMessages, unread } 读取去重 + 3 参 onTextDelta 首泡抢发 ─
  const liveCfg2 = {
    ownerQQ: '10001',
    remoteTask: {
      enabled: true,
      model: 'pro',
      streamFirstBubble: true,
      bootPrewarm: false,
    },
  };
  const sharedMsg2 = {
    seq: 2,
    messageId: 'm_102',
    sender: '群友乙',
    userId: '20002',
    plain: '今晚部署 v3.2 提速补丁',
    text: '今晚部署 v3.2 提速补丁',
    isSelf: false,
    isOwner: false,
    time: Date.now() - 20_000,
  };
  const conversations = new Map([
    ['qq:group:777888', {
      groupName: '内核研发群',
      recentMessages: [
        {
          seq: 1,
          messageId: 'm_101',
          sender: '群主',
          userId: '10001',
          plain: '大家看看构建状态',
          text: '大家看看构建状态',
          isSelf: false,
          isOwner: true,
          time: Date.now() - 40_000,
        },
        sharedMsg2,
      ],
      unread: [
        // 真实 appendSocialV2Message 会把新消息同时推入 recentMessages 与 unread
        { ...sharedMsg2 },
        {
          seq: 3,
          messageId: 'm_103',
          sender: '群友丙',
          userId: '20003',
          plain: 'CI 全部绿了',
          text: 'CI 全部绿了',
          isSelf: false,
          isOwner: false,
          time: Date.now() - 5_000,
        },
      ],
    }],
  ]);

  const sentBubbles = [];
  let releaseTurnFinish;
  const turnFinishGate = new Promise((resolve) => { releaseTurnFinish = resolve; });
  let markMidStreamChecked;
  const midStreamCheckedGate = new Promise((resolve) => { markMidStreamChecked = resolve; });
  let readRecentResult = null;
  let searchResult = null;
  let midStreamBubbleCount = 0;

  const rtRunner2 = createRemoteTaskRunner({
    ROOT: tmpRoot,
    stateDir: tmpRoot,
    getCfg: () => liveCfg2,
    getSocialV2: () => ({ conversations }),
    createStandbyCascadeFn: async () => null,
    sendToQQ: async (key, text) => {
      sentBubbles.push({ key, text });
      return true;
    },
    executeClientLsTurnFn: async (opts) => {
      // 提取系统提示词中的真实 rtk_* taskToken，在任务执行中途测试 read_recent 与 search_history
      const tokMatch = /taskToken="(rtk_[0-9a-f]+)"/i.exec(opts.promptText);
      assert.ok(tokMatch, '任务提示词应注入专属 rtk_* 令牌');
      const taskToken = tokMatch[1];

      readRecentResult = await rtRunner2.handleMcpAction(taskToken, {
        action: 'read_recent',
        target: 'qq:group:777888',
        limit: 10,
      });
      searchResult = await rtRunner2.handleMcpAction(taskToken, {
        action: 'search_history',
        target: 'group:777888',
        query: '提速补丁',
      });

      // 模拟真实 executeClientLsTurn 的三参签名：onTextDelta(delta, stepIndex, fullText)
      const head = '正在核查研发群构建记录…||';
      opts.onTextDelta(head, 0, head);
      await new Promise((r) => setTimeout(r, 5));
      midStreamBubbleCount = sentBubbles.filter((b) => b.text === '正在核查研发群构建记录…').length;
      markMidStreamChecked();

      await turnFinishGate;
      const full = `${head}研发群最新反馈：CI 已全部通过，今晚部署提速补丁。`;
      opts.onTextDelta('研发群最新反馈：CI 已全部通过，今晚部署提速补丁。', 0, full);
      return {
        conversationId: 'cas_audit_2',
        response: full,
        timings: { totalMs: 42 },
      };
    },
  });

  const task = rtRunner2.dispatchTask({
    originKey: 'qq:private:10001',
    userId: '10001',
    taskText: '看看研发群最新消息',
  });
  await midStreamCheckedGate;
  assert.equal(midStreamBubbleCount, 1, `三参 onTextDelta(delta, 0, fullText) 必须在回合结束前实时抢发首泡 (error=${task.error})`);

  releaseTurnFinish();
  await task.promise;
  assert.equal(task.status, 'completed', `远程任务状态应为 completed，实际=${task.status}, error=${task.error}`);

  // 校验 Bug #2：recentMessages + unread 合并后共 3 条不重复消息（seq 1, 2, 3）
  assert.equal(readRecentResult?.ok, true);
  assert.equal(readRecentResult?.count, 3, 'recentMessages 与 unread 重叠消息必须按 seq 去重');
  assert.deepEqual(
    readRecentResult.messages.map((m) => m.seq),
    [1, 2, 3],
  );
  assert.equal(readRecentResult.tainted, true, '读取群聊记录后必须自动激活因果污染保护态');
  assert.equal(searchResult?.ok, true);
  assert.equal(searchResult?.count, 1);
  assert.equal(searchResult.messages[0].text, '今晚部署 v3.2 提速补丁');

  // 校验 Bug #3：首泡与尾泡各发一次，尾泡自动剥离已抢发的前缀
  const privTexts = sentBubbles.filter((b) => b.key === 'qq:private:10001').map((b) => b.text);
  assert.ok(privTexts.includes('正在核查研发群构建记录…'), '应发出 || 前的流式首泡');
  assert.ok(privTexts.includes('研发群最新反馈：CI 已全部通过，今晚部署提速补丁。'), '完结时应仅发 || 后的剩余正文');
  assert.equal(
    privTexts.filter((t) => t.includes('正在核查研发群构建记录…')).length,
    1,
    '已流式抢发的首泡严禁在完结回传中重复发送',
  );

  // ── Bug #4: minQqLevel > 0 时严防 qqLevel = 0 或 null 绕过门槛自动放行 ────────
  const levelPolicy = {
    enabled: true,
    groupMode: 'auto_all',
    minQqLevel: 16,
  };
  const zeroLevelEval = evaluateJoinRequestPolicy({
    reqKind: 'group_add',
    groupId: '888001',
    comment: '刚注册 0 级营销号',
    qqLevel: 0,
    policy: levelPolicy,
  });
  assert.equal(zeroLevelEval.decision, 'manual', '0 级新号在设置 minQqLevel > 0 时严禁绕过门槛自动通过');
  assert.equal(zeroLevelEval.matchedRule, 'below_min_level');

  const nullLevelEval = evaluateJoinRequestPolicy({
    reqKind: 'group_add',
    groupId: '888001',
    comment: '隐藏等级或陌生人接口超时',
    qqLevel: null,
    policy: levelPolicy,
  });
  assert.equal(nullLevelEval.decision, 'manual', '未探测到等级(null)在设置 minQqLevel > 0 时应转人工复核');
  assert.equal(nullLevelEval.matchedRule, 'below_min_level');

  const highLevelEval = evaluateJoinRequestPolicy({
    reqKind: 'group_add',
    groupId: '888001',
    comment: '正常老号',
    qqLevel: 32,
    policy: levelPolicy,
  });
  assert.equal(highLevelEval.decision, 'approve');

  // ── Bug #5: executeGroupAdminAction 支持 "2h"/"1d"/"30m" 与纯秒数 ────────────
  const permDir = path.join(tmpRoot, 'perms');
  fs.mkdirSync(permDir, { recursive: true });
  const botPermissions = createBotPermissionsManager({ stateDir: permDir });
  botPermissions.updateConfig({
    global: { muteMember: true },
    roles: { owner: { muteMember: true }, autonomous: { muteMember: true } },
  });
  const banDurations = [];
  const jrMgr2 = createJoinRequestManager({
    getCfg: () => ({
      ownerQQ: '10001',
      allow: { groups: ['888001'], private: [] },
      deny: { groups: [], private: [] },
    }),
    botPermissions,
    getBot: () => ({
      async setGroupBan(_gid, _uid, duration) {
        banDurations.push(duration);
        return {};
      },
    }),
  });

  const mute2h = await jrMgr2.executeGroupAdminAction({
    groupId: '888001',
    targetUserId: '30001',
    action: 'mute',
    durationSec: '2h',
    actorRole: 'autonomous',
  });
  assert.equal(mute2h.ok, true);
  assert.equal(mute2h.durationSec, 7200, '传入 "2h" 应解析为 7200 秒而非回退 600 秒');

  const mute1d = await jrMgr2.executeGroupAdminAction({
    groupId: '888001',
    targetUserId: '30002',
    action: 'mute',
    durationSec: '1d',
    actorRole: 'owner',
  });
  assert.equal(mute1d.ok, true);
  assert.equal(mute1d.durationSec, 86400, '传入 "1d" 应解析为 86400 秒');

  const muteNumericStr = await jrMgr2.executeGroupAdminAction({
    groupId: '888001',
    targetUserId: '30003',
    action: 'mute',
    durationSec: '300',
    actorRole: 'owner',
  });
  assert.equal(muteNumericStr.ok, true);
  assert.equal(muteNumericStr.durationSec, 300, '纯数字字符串 "300" 应保持 300 秒语义');

  const muteClampMin = await jrMgr2.executeGroupAdminAction({
    groupId: '888001',
    targetUserId: '30004',
    action: 'mute',
    durationSec: '15s',
    actorRole: 'owner',
  });
  assert.equal(muteClampMin.ok, true);
  assert.equal(muteClampMin.durationSec, 60, '低于 60 秒的禁言应安全钳制到 OneBot 最小 60 秒');
  assert.deepEqual(banDurations, [7200, 86400, 300, 60]);
  jrMgr2.close();

  // ── Bug #6: GET /api/system/version 正确透传 getConsoleAssetVer ──────────────
  const sysRoutes = createUsageAndSystemRoutes({
    getCfg: () => ({ agy: { mode: 'client-ls' }, updater: {} }),
    CODE_ROOT: tmpRoot,
    ROOT: tmpRoot,
    readConfigObject,
    atomicWriteJson,
    tokenLedger: {},
    promptAudit: {},
    runtimeMetrics: {},
    silenceJudge: {},
    getDefaultModel: () => 'flash',
    priceTable: { symbol: '¥' },
    getConsoleAssetVer: () => '3.2.0-f00dcafe',
    getLocalVersionInfo: () => ({ version: '3.2.0', shortSha: '3304765' }),
    getInstalledPluginDir: () => tmpRoot,
    checkPluginUpdate: async () => ({}),
    performOnlineUpdate: async () => ({}),
    discoverClientLanguageServer: async () => null,
    callClientLsRpc: async () => ({}),
    saveState: () => {},
    saveSocialV2State: () => {},
    releaseLock: () => {},
    spawnDetached: () => ({ unref() {} }),
    appendActivity: () => {},
    log: () => {},
  });

  const verRes = await invokeHandler(sysRoutes, 'GET', '/api/system/version');
  assert.equal(verRes.handled, true);
  assert.equal(verRes.status, 200);
  assert.equal(verRes.body?.ok, true);
  assert.equal(verRes.body?.uiAssetVer, '3.2.0-f00dcafe', 'GET /api/system/version 必须返回 getConsoleAssetVer() 生成的指纹');

  // ── Bug #7: 自动发语音默认概率归零 + 云端 TTS 系统代理接入 + 微信拦截与 sendVoice 权限矩阵生效 ─
  assert.equal(DEFAULT_SMART_CHIME_CONFIG.privateAutoVoiceProb, 0, '私聊自动转语音默认概率应为 0');
  assert.equal(DEFAULT_SMART_CHIME_CONFIG.groupAutoVoiceProb, 0, '群聊自动转语音默认概率应为 0');
  const normChime = normalizeSmartChimeConfig({});
  assert.equal(normChime.privateAutoVoiceProb, 0);
  assert.equal(normChime.groupAutoVoiceProb, 0);
  const autoVoiceDefault = shouldConvertReplyToAutoVoice({
    kind: 'group',
    messages: ['收到啦'],
    config: normChime,
    ttsEnabled: true,
    rng: () => 0.001,
  });
  assert.equal(autoVoiceDefault.convert, false);
  assert.equal(autoVoiceDefault.reason, 'zero_probability');

  const consoleHtmlSrc = assembleConsoleTemplate(new URL('../public/console.html', import.meta.url));
  assert.match(consoleHtmlSrc, /id="v2ScPrivVoiceProbVal"[^>]*>0%</);
  assert.match(consoleHtmlSrc, /id="v2ScPrivVoiceProb"[^>]*value="0"/);
  assert.match(consoleHtmlSrc, /id="v2ScGroupVoiceProbVal"[^>]*>0%</);
  assert.match(consoleHtmlSrc, /id="v2ScGroupVoiceProb"[^>]*value="0"/);

  const ttsSrc = fs.readFileSync(new URL('../src/tts-engine.js', import.meta.url), 'utf8');
  assert.match(ttsSrc, /import\s+\{\s*proxyAwareFetch\s*\}\s+from\s+'\.\/system-proxy\.js'/);
  assert.equal((ttsSrc.match(/fetchImpl\s*=\s*fetch\b/g) || []).length, 0, 'tts-engine 不应再残留直连 fetch 默认值');

  const voicePermDir = path.join(tmpRoot, 'voice-perms');
  fs.mkdirSync(voicePermDir, { recursive: true });
  const voicePerms = createBotPermissionsManager({ stateDir: voicePermDir });
  voicePerms.updateConfig({
    global: { sendVoice: false },
    roles: { autonomous: { sendVoice: false } },
  });
  let speakCalled = 0;
  const mediaRoutes = createSocialV2MediaRoutes({
    ROOT: tmpRoot,
    STATE_DIR: tmpRoot,
    cfg: { socialV2: { voice: { enabled: true, tts: { enabled: true } } } },
    currentMode: 'reserved2',
    botPermissions: voicePerms,
    voiceCfg: () => ({ enabled: true, maxBytes: 1024 * 1024, maxSeconds: 60 }),
    agentTokenOk: () => true,
    v2ToolEnabled: () => true,
    v2SessionAllowed: () => true,
    shouldBlockSilentReply: () => false,
    modeAllowed: () => true,
    speakVoiceV2: async () => {
      speakCalled += 1;
      return { ok: true, sentAsVoice: true };
    },
    VoiceRateLimitError: class VoiceRateLimitError extends Error {},
  });

  const invokeAgentMedia = async (pathname, payload) => {
    let captured = null;
    const handled = await mediaRoutes(
      { method: 'POST', headers: { 'x-agent-token': 'tok_valid' } },
      {},
      { pathname, searchParams: new URLSearchParams() },
      {
        readBody: async () => payload,
        sendJson: (body, status = 200) => { captured = { status, body }; },
      },
    );
    return { handled, ...(captured || { status: 0, body: null }) };
  };

  const wechatSpeak = await invokeAgentMedia('/api/socialV2/speak', {
    key: 'wechat:group:700000001',
    text: '你好呀',
  });
  assert.equal(wechatSpeak.status, 400, '微信通道调用 /api/socialV2/speak 应明确返回 400');
  assert.match(String(wechatSpeak.body?.error || ''), /微信通道暂不支持/);

  const deniedGroupSpeak = await invokeAgentMedia('/api/socialV2/speak', {
    key: 'qq:group:888001',
    text: '你好呀',
  });
  assert.equal(deniedGroupSpeak.status, 403, '权限矩阵关闭 sendVoice 时群聊 qq_speak 应被 403 拦截');
  assert.equal(speakCalled, 0);

  const deniedGroupVoiceFile = await invokeAgentMedia('/api/socialV2/send-voice', {
    key: 'qq:group:888001',
    voice: 'hello.mp3',
  });
  assert.equal(deniedGroupVoiceFile.status, 403, '权限矩阵关闭 sendVoice 时群聊 qq_send_voice 应被 403 拦截');

  voicePerms.updateConfig({
    global: { sendVoice: true },
    roles: { autonomous: { sendVoice: true } },
  });
  const allowedGroupSpeak = await invokeAgentMedia('/api/socialV2/speak', {
    key: 'qq:group:888001',
    text: '你好呀',
  });
  assert.equal(allowedGroupSpeak.status, 200, '权限矩阵开启 sendVoice 后群聊 qq_speak 应正常放行');
  assert.equal(speakCalled, 1);

  // ── 8–12. PR #58 / Issue #57 核心回归断言 ──
  const gDarkCss = fs.readFileSync(path.join(process.cwd(), 'public', 'styles', 'google-dark.css'), 'utf8');
  assert.ok(gDarkCss.includes('button.v2-speed-pill.is-active'), 'Bug #8: google-dark.css 需补齐回复速度胶囊 .is-active');
  assert.ok(gDarkCss.includes('button.mem-filter-pill.is-active'), 'Bug #8: google-dark.css 需补齐记忆筛选胶囊 .is-active');
  assert.ok(gDarkCss.includes('button.live-outcome-chip.is-active'), 'Bug #8: google-dark.css 需补齐实时围观胶囊 .is-active');
  assert.ok(gDarkCss.includes('button.wp-kind-tab.is-active'), 'Bug #8: google-dark.css 需补齐壁纸分类胶囊 .is-active');

  const routerJs = (fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'router.js'), 'utf8') + '\n' + fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'overview-dashboard.js'), 'utf8'));
  assert.ok(routerJs.includes("if (c.activePreset === '')") && routerJs.includes("return '手动微调'"), 'Bug #9: 总览页需识别 activePreset === "" 手动微调');

  const lockJs = fs.readFileSync(path.join(process.cwd(), 'src', 'bridge', 'bootstrap-fs-and-lock.js'), 'utf8');
  assert.ok(lockJs.includes("execFileSync('netstat'") && lockJs.includes('windowsHide: true'), 'Bug #10: netstat 需携带 windowsHide: true');

  const memRouteJs = fs.readFileSync(path.join(process.cwd(), 'src', 'routes', 'memory-v2.js'), 'utf8');
  assert.ok(memRouteJs.includes("summary: body?.summary !== undefined ? String(body.summary || '').trim() : undefined"), 'Bug #11: /api/memory-v2/profile 局部更新不得清空摘要');

  const memViewJs = (fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'memory.js'), 'utf8') + '\n' + fs.readFileSync(path.join(process.cwd(), 'public', 'views', 'memory-starmap.js'), 'utf8'));
  assert.ok(memViewJs.includes('const prevScrollTop = profList.scrollTop;') && memViewJs.includes('profList.scrollTop = prevScrollTop;'), 'Bug #12: 成员列表刷新需保留 scrollTop');

  console.log('✅ test-bug-audit-fixes: 12 项深度审计、语音默认归零与 PR #58 回归断言全部通过');
} finally {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
}
