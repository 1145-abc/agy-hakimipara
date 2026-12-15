import { fileURLToPath as __shimFileUrl } from 'node:url';
import { dirname as __shimDir, resolve as __shimResolve } from 'node:path';
import { installSplitSourceTestShim as __installSplitShim } from './helpers/split-source-test-shim.mjs';
__installSplitShim(__shimResolve(__shimDir(__shimFileUrl(import.meta.url)), '..'));
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ONEBOT_PRESETS, OneBotClient, image, text } from '../src/onebot-client.js';
import { decodeWeChatDat, WinUiaDriver, WeChatOneBotBridge, WeChatIdMap } from '../sidecars/wechat-bridge/bridge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const BRIDGE_SCRIPT = path.join(ROOT, 'sidecars', 'wechat-bridge', 'bridge.mjs');

async function run() {
  const preset = ONEBOT_PRESETS.find((p) => p.id === 'wechat-4x-local');
  assert.ok(preset, 'ONEBOT_PRESETS should include wechat-4x-local');
  assert.equal(preset.mode, 'ws-reverse');
  assert.equal(preset.reversePath, '/onebot/v11/ws');

  // 0. 静态 BOM 与 PowerShell 5.1 附件栏契约校验（跨平台必跑，防止无 BOM 导致 Windows CP1252 中文乱码）
  const winUiaStaticPath = path.join(__dirname, '..', 'sidecars', 'wechat-bridge', 'win-uia.ps1');
  const winUiaRawBuf = fs.readFileSync(winUiaStaticPath);
  assert.equal(
    winUiaRawBuf[0] === 0xef && winUiaRawBuf[1] === 0xbb && winUiaRawBuf[2] === 0xbf,
    true,
    'win-uia.ps1 必须以 UTF-8 BOM (EF BB BF) 开头以兼容 Windows PowerShell 5.1',
  );
  const winUiaStaticHeadSrc = winUiaRawBuf.toString('utf8');
  assert.match(winUiaStaticHeadSrc, /\$readEditValueFocused\s*=\s*\{/, 'win-uia.ps1 应包含聚焦回读辅助逻辑');
  assert.match(winUiaStaticHeadSrc, /& \$submitWxInput \$false/, 'win-uia.ps1 文字发送应统一走 $submitWxInput 回读补回车兜底');
  assert.match(winUiaStaticHeadSrc, /\$isExcludedHistoryOrSessionNode\s*=\s*\{/, 'win-uia.ps1 Read-WxAttachPreview 必须递归跳过嵌套的消息与会话列表子树');
  assert.match(winUiaStaticHeadSrc, /\$nm\s*-eq\s*'消息'\s*-or\s*\$nm\s*-eq\s*'会话'/, 'win-uia.ps1 必须同时屏蔽消息历史与左侧会话列表的文件名误命中');
  assert.match(winUiaStaticHeadSrc, /hasPreviewControl\s*=\s*\[bool\]\(\$acc\.hasPreviewControl\s*-or\s*\$previewFiles\.Count\s*-gt\s*0\)/, 'win-uia.ps1 提取到有效输入区附件文件名或附件栏时必须置位 hasPreviewControl');
  assert.match(winUiaStaticHeadSrc, /previewFileNames\s*=\s*\[string\[\]\]\$previewFiles\.ToArray\(\)/, 'win-uia.ps1 附件文件名列表应强类型输出 string[] 以防 PowerShell 5.1 ConvertTo-Json 单元素塌缩');

  // 1. --check-env 应零 Python 依赖直接通过 Node 返回原生环境检测结果
  const envRaw = execFileSync(process.execPath, [BRIDGE_SCRIPT, '--check-env'], {
    encoding: 'utf8',
    timeout: 20000,
    windowsHide: true,
  });
  const envObj = JSON.parse(envRaw);
  assert.equal(envObj.ok, true);
  assert.ok(envObj.nodeVersion);
  if (process.platform === 'win32') {
    assert.equal(envObj.nativeEngine, 'dotnet-uia');
    assert.equal(typeof envObj.nativeReady, 'boolean');
    if (!process.env.CI && !process.env.GITHUB_ACTIONS) {
      assert.equal(envObj.nativeReady, true);
    }
  }

  // 2. 启动 mock 模式微信桥反向连入 OneBotClient 并双向收发消息
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-bridge-test-'));
  const stateDir = path.join(tmpDir, 'state');
  const sharedTok = ['mock', 'wechat', 'ws', 'tok'].join('-');
  const bot = new OneBotClient({
    mode: 'ws-reverse',
    reversePath: '/onebot/v11/ws',
    accessToken: sharedTok,
  });
  bot.on('error', () => {});

  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  server.on('upgrade', (req, socket, head) => {
    if (!bot.handleUpgrade(req, socket, head)) {
      socket.destroy();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const wsUrl = `ws://127.0.0.1:${port}/onebot/v11/ws`;

  const incomingMessages = [];
  const connectedPromise = new Promise((resolve) => {
    bot.once('open', resolve);
  });
  bot.on('event', (ev) => {
    if (ev?.post_type === 'message') {
      incomingMessages.push(ev);
    }
  });

  const cfgPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ onebot: { accessToken: sharedTok } }), 'utf8');

  const child = spawn(process.execPath, [
    BRIDGE_SCRIPT,
    '--mode', 'mock',
    '--ws-url', wsUrl,
    '--state-dir', stateDir,
    '--config-file', cfgPath,
    '--poll-ms', '200',
    '--self-name', '微信小猫',
  ], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const stdoutLines = [];
  let stderrText = '';
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk) => stdoutLines.push(chunk));
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk) => { stderrText += chunk; });

  try {
    await Promise.race([
      connectedPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error(`WeChat bridge connect timeout; stderr=${stderrText}`)), 8000)),
    ]);

    const deadline = Date.now() + 5000;
    while (incomingMessages.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.ok(incomingMessages.length >= 1, 'should receive mock WeChat incoming group message');
    const firstMsg = incomingMessages[0];
    assert.equal(firstMsg.message_type, 'group');
    assert.equal(firstMsg.group_name, '测试微信群');
    assert.equal(firstMsg.raw_message, '哈基米在微信吗');
    assert.equal(firstMsg.sender?.nickname, 'Alice');

    const login = await bot.getLoginInfo();
    assert.equal(login.nickname, '微信小猫');

    const groups = await bot.getGroupList();
    assert.ok(groups.some((g) => g.group_id === firstMsg.group_id && g.group_name === '测试微信群'));

    const friends = await bot.getFriendList();
    assert.ok(friends.some((f) => f.nickname === 'Alice'));

    const groupSend = await bot.sendGroupMessage(firstMsg.group_id, text('收到喵～这是微信测试回复'));
    assert.ok(groupSend?.message_id);

    const tinyPngRaw = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
      0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
      0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
      0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
      0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
      0x42, 0x60, 0x82,
    ]).toString('base64');
    const privSend = await bot.sendPrivateMessage(firstMsg.user_id, [...text('看图'), ...image(`base64://${tinyPngRaw}`)]);
    assert.ok(privSend?.message_id);

    const mapFile = path.join(stateDir, 'wechat-id-map.json');
    assert.ok(fs.existsSync(mapFile), 'wechat-id-map.json must exist');
    const mapData = JSON.parse(fs.readFileSync(mapFile, 'utf8'));
    assert.ok(mapData.entries?.['g:wx_group_demo']?.id === firstMsg.group_id);

    const joinedOut = stdoutLines.join('');
    assert.ok(joinedOut.includes('收到喵～这是微信测试回复'), 'mock stdout should record group text reply');
    assert.ok(joinedOut.includes('看图'), 'mock stdout should record private text reply');
    assert.ok(joinedOut.includes('wx_img_'), 'mock stdout should materialize base64 image file');

    // 3. 验证微信补丁核心逻辑：decodeWeChatDat XOR 解码、_isSelfSent 防回弹、msgSeq 跨重启单调性
    assert.ok(firstMsg.message_id >= 1_700_000_000, 'msgSeq 必须基于 Unix 秒时间戳单调递增，避免重启撞号');
    const samplePng = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    ]);
    const xorKey = 0x5a;
    const encodedDat = Buffer.from(samplePng.map((b) => b ^ xorKey));
    const decoded = decodeWeChatDat(encodedDat);
    assert.ok(decoded, 'decodeWeChatDat 应自动识别 XOR 编码 PNG');
    assert.equal(decoded.ext, 'png');
    assert.equal(Buffer.compare(decoded.buffer, samplePng), 0);

    const drv = new WinUiaDriver({ selfName: '小猫' });
    drv._recordSelfSent('测试群', '第一行很长的回复内容\n第二行补充说明', { isMedia: false });
    assert.equal(drv._isSelfSent('测试群', '第一行很长的回复…'), true, '截断省略号前缀应命中自发回弹过滤');
    assert.equal(drv._isSelfSent('测试群', '第二行补充说明'), true, '多行拆分句应命中自发回弹过滤');
    assert.equal(drv._isSelfSent('其他群', '第二行补充说明'), false, '跨会话不得误过滤');

    // 4. A1 回归：收图必须严格绑定账号/会话哈希，字面 "[图片]" 文本与同名多 stem 不得猜图
    const a1WxRoot = path.join(tmpDir, 'wx_files_a1');
    const dtNow = new Date();
    const ymNow = `${dtNow.getFullYear()}-${String(dtNow.getMonth() + 1).padStart(2, '0')}`;
    const a1HashChatA = crypto.createHash('md5').update('wxid_friend_a1').digest('hex');
    const a1HashChatOther = crypto.createHash('md5').update('wxid_friend_other').digest('hex');
    const a1ImgA1 = path.join(a1WxRoot, 'wxid_accA', 'FileStorage', 'MsgAttach', a1HashChatA, 'Image', ymNow);
    const a1ImgA2 = path.join(a1WxRoot, 'wxid_accA', 'FileStorage', 'MsgAttach', a1HashChatOther, 'Image', ymNow);
    const a1ImgB = path.join(a1WxRoot, 'wxid_accB', 'FileStorage', 'MsgAttach', a1HashChatA, 'Image', ymNow);
    fs.mkdirSync(a1ImgA1, { recursive: true });
    fs.mkdirSync(a1ImgA2, { recursive: true });
    fs.mkdirSync(a1ImgB, { recursive: true });
    const pngA = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03, 0x04]), Buffer.alloc(72, 0x11)]);
    const pngOther = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x09, 0x09, 0x09, 0x09]), Buffer.alloc(72, 0x22)]);
    const pngB = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x07, 0x07, 0x07, 0x07]), Buffer.alloc(72, 0x33)]);
    const datA = path.join(a1ImgA1, 'img_chatA.dat');
    const datOther = path.join(a1ImgA2, 'img_other.dat');
    const datB = path.join(a1ImgB, 'img_chatB.dat');
    fs.writeFileSync(datA, Buffer.from(pngA.map((b) => b ^ 0x42)));
    fs.writeFileSync(datOther, Buffer.from(pngOther.map((b) => b ^ 0x42)));
    fs.writeFileSync(datB, Buffer.from(pngB.map((b) => b ^ 0x42)));
    const nowSec = Date.now() / 1000;
    fs.utimesSync(datA, nowSec - 2, nowSec - 2);
    // 让另一个账号/聊天的文件更新（mtime 更晚），检验不会仅按 mtime 误选
    fs.utimesSync(datOther, nowSec, nowSec);
    fs.utimesSync(datB, nowSec, nowSec);

    const a1Drv = new WinUiaDriver({
      selfName: '小猫',
      accountName: 'accA',
      pollRunner: async () => [],
      sendRunner: async () => ({ ok: true }),
    });
    const a1Bridge = new WeChatOneBotBridge({
      wsUrl,
      authSecret: sharedTok,
      stateDir: path.join(tmpDir, 'a1-state'),
      driver: a1Drv,
      weChatFilesRoots: [a1WxRoot],
    });
    a1Bridge.ws?.close?.();
    const resolvedRef = await a1Bridge._resolveIncomingImageForMessage({
      isImageMessage: true,
      chatKey: 'chatA',
      attachmentAccountId: 'wxid_accA',
      attachmentChatHash: a1HashChatA,
      tsMs: Date.now(),
    });
    assert.ok(resolvedRef && resolvedRef.startsWith('wximg_'), '绑定账号+会话哈希应命中精准图片 ref');
    const cachedHit = a1Bridge.imageCache.get(resolvedRef);
    assert.ok(cachedHit, 'imageCache 应记录解密后的图片');
    assert.equal(cachedHit.accountId, 'wxid_accA');
    assert.equal(cachedHit.chatKey, 'chatA');
    assert.equal(Buffer.compare(cachedHit.buffer, pngA), 0, '不得拿到其他账号或会话的更新图片');
    const getImgRes = await a1Bridge.handleAction({ action: 'get_image', params: { file: resolvedRef } });
    assert.equal(getImgRes.base64, `base64://${pngA.toString('base64')}`);

    // 多图干（同名时间戳内两张不同图片同时未被见过）缺少 attachmentFileName 时宁可保留占位符，绝不猜图
    fs.writeFileSync(path.join(a1ImgA1, 'img_ambig_1.dat'), Buffer.from(pngOther.map((b) => b ^ 0x42)));
    fs.writeFileSync(path.join(a1ImgA1, 'img_ambig_2.dat'), Buffer.from(pngB.map((b) => b ^ 0x42)));
    const resolvedAmbiguous = await a1Bridge._resolveIncomingImageForMessage({
      isImageMessage: true,
      chatKey: 'chatA',
      attachmentAccountId: 'wxid_accA',
      attachmentChatHash: a1HashChatA,
      tsMs: Date.now(),
    });
    assert.equal(resolvedAmbiguous, null, '同一聊天窗口内存在多张无唯一文件名的图片时应拒绝猜图');

    // 字面文字 "[图片]"（非附件消息）绝不触发扫描缓存或返回图片
    const resolvedLiteral = await a1Bridge._resolveIncomingImageForMessage({
      isImageMessage: false,
      chatKey: 'chatA',
      text: '[图片]',
      attachmentAccountId: 'wxid_accA',
      attachmentChatHash: a1HashChatA,
      tsMs: Date.now(),
    });
    assert.equal(resolvedLiteral, null, '字面文字 "[图片]" 不得从磁盘缓存匹配图片');
    try { a1Bridge.stop?.(); a1Bridge.ws?.close?.(); } catch {}

    // 5. A2 回归：发送串行化、草稿/焦点/同名中止后不写入 selfSent、真实短句回复不被吞掉
    const order = [];
    let releaseFirstSend;
    const firstSendGate = new Promise((r) => { releaseFirstSend = r; });
    const a2Calls = [];
    const a2Drv = new WinUiaDriver({
      selfName: '小猫',
      sendRunner: async ({ chatName, text }) => {
        a2Calls.push({ chatName, text });
        order.push(`start:${chatName}:${text}`);
        if (text === 'first') {
          await firstSendGate;
          order.push(`end:${chatName}:${text}`);
          return { ok: true };
        }
        if (text === 'draft_fail' || text === 'focus_switched' || text === 'ambiguous_chat') {
          order.push(`fail:${chatName}:${text}`);
          return { ok: false, reason: 'PRE_SEND_ABORTED_OR_DRAFT_EXISTS' };
        }
        order.push(`end:${chatName}:${text}`);
        return { ok: true };
      },
    });
    const p1 = a2Drv.sendMessage('测试群A', 'first');
    const p2 = a2Drv.sendMessage('测试群A', 'second');
    // 第二个 sendMessage 必须在第一个结束前保持排队，不能并发抢焦点
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(order, ['start:测试群A:first'], '并发发送必须串行执行');
    releaseFirstSend();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.ok(Number(r1.message_id) > 0);
    assert.ok(Number(r2.message_id) > 0);
    assert.deepEqual(order, ['start:测试群A:first', 'end:测试群A:first', 'start:测试群A:second', 'end:测试群A:second']);

    // 发送失败（已有草稿/切窗/同名模糊）时必须抛错且不得登记 selfSent
    await assert.rejects(() => a2Drv.sendMessage('测试群A', 'draft_fail'), /微信发送失败/);
    assert.equal(a2Drv._isSelfSent('测试群A', 'draft_fail'), false, '发送失败不得写入 selfSent');

    // 机器人发过短句 "好"，对方随后回复 "好的，我收到文件了" 绝不能因前缀误杀
    a2Drv._recordSelfSent('好友甲', '好', { isMedia: false });
    assert.equal(a2Drv._isSelfSent('好友甲', '好的，我收到文件了'), false, '机器人发过短句“好”不能吞掉对方真实长回复');
    assert.equal(a2Drv._isSelfSent('好友甲', '好'), true, '完全相等才命中自发回弹过滤');

    // 6. Astra #3 回归：
    // 6a) 双账号同名聊天（accA|张三 vs accB|张三）自发记录互不干扰
    const drvAccA = new WinUiaDriver({ selfName: '小猫', accountName: 'accA', sendRunner: async () => ({ ok: true }) });
    const drvAccB = new WinUiaDriver({ selfName: '小猫', accountName: 'accB', sendRunner: async () => ({ ok: true }) });
    await drvAccA.sendMessage('张三', '这是账号A的消息', [], { chatKey: 'accA|张三' });
    assert.equal(drvAccA._isSelfSent('accA|张三', '这是账号A的消息', { chatName: '张三', accountName: 'accA', msgFp: 'fpA1' }), true);
    assert.equal(drvAccB._isSelfSent('accB|张三', '这是账号A的消息', { chatName: '张三', accountName: 'accB', msgFp: 'fpB1' }), false, '不同账号同名聊天不得串用自发回弹记录');

    // 6b) 机器人发“好”给好友后：首轮己方回弹消费一次并拦截，对方真回“好”（新 fp）或群友“张三”回“好”必须放行；
    //     且轮询正文中出现“[草稿]”的非前缀普通消息不得被误丢弃
    drvAccA._recordSelfSent('accA|好友甲', '好', { isMedia: false, accountName: 'accA', msgId: 'm_good' });
    assert.equal(drvAccA._isSelfSent('accA|好友甲', '好', { senderName: '好友甲', chatName: '好友甲', accountName: 'accA', msgFp: 'echo_1' }), true, '己方回弹应过滤一次');
    assert.equal(drvAccA._isSelfSent('accA|好友甲', '好', { senderName: '好友甲', chatName: '好友甲', accountName: 'accA', msgFp: 'echo_1' }), true, '同指纹静态重复轮询仍应拦截');
    assert.equal(drvAccA._isSelfSent('accA|好友甲', '好', { senderName: '好友甲', chatName: '好友甲', accountName: 'accA', msgFp: 'peer_reply_2' }), false, '对方随后确实回复相同短句“好”时必须保留');
    assert.equal(drvAccA._isSelfSent('accA|大群', '好', { senderName: '群友丙', chatName: '大群', accountName: 'accA', msgFp: 'grp_3' }), false, '群聊非己方发送者不得触发自发回弹过滤');

    // 6c) 图文分步发送：文字已发出、图片失败时，抛出的错误带 partial/textSent 且登记已发文字（不重发/不吞回弹）
    const partialDrv = new WinUiaDriver({
      selfName: '小猫',
      accountName: 'accA',
      sendRunner: async () => ({ ok: false, partial: true, textSent: true, imageSent: false, error: '图片焦点失效' }),
    });
    let caughtPartial = null;
    try {
      await partialDrv.sendMessage('测试群A', '文字先行成功', ['/tmp/bad.png'], { chatKey: 'accA|测试群A' });
    } catch (e) {
      caughtPartial = e;
    }
    assert.ok(caughtPartial && caughtPartial.partial === true && caughtPartial.textSent === true && caughtPartial.imageSent === false, '图文半成功必须明确标记 textSent=true, imageSent=false');
    assert.equal(partialDrv._isSelfSent('accA|测试群A', '文字先行成功', { chatName: '测试群A', accountName: 'accA', msgFp: 'p_echo' }), true, '半成功已发出的文字必须登记自发记录');

    // 6d) 验证 pollIncoming 中正文中含“[草稿]”不跳过，以及 win-uia.ps1 的实际键盘焦点、草稿不可读($null)、粘贴后不可读($null)校验
    let pollStep = 0;
    const bodyDraftDrv = new WinUiaDriver({
      selfName: '小猫',
      execFileFn: async (_cmd, args) => {
        pollStep += 1;
        assert.ok(args.includes('poll'));
        if (pollStep === 1) return JSON.stringify([{ source: 'session', chatKey: 'w1|群', chatName: '群', senderName: '群友', text: '旧消息', rawSummary: '群|旧消息|' }]);
        return JSON.stringify([{ source: 'session', chatKey: 'w1|群', chatName: '群', senderName: '群友', text: '我刚才在说[草稿]两个字', rawSummary: '群|我刚才在说[草稿]两个字|' }]);
      },
    });
    assert.deepEqual(await bodyDraftDrv.pollIncoming(), []);
    const gotBodyDraft = await bodyDraftDrv.pollIncoming();
    assert.equal(gotBodyDraft.length, 1);
    assert.equal(gotBodyDraft[0].text, '我刚才在说[草稿]两个字');

    // 校验 win-uia.ps1 包含跳过 [草稿] 前缀、精确 COM 虚表槽位、WindowId 锁定、Ctrl+F 焦点核对与图文半成功返回
    const psSrc = fs.readFileSync(path.join(__dirname, '..', 'sidecars', 'wechat-bridge', 'win-uia.ps1'), 'utf8');
    assert.match(psSrc, /IWxValuePattern/, 'win-uia.ps1 应通过 ValuePattern 读取草稿/输入框');
    assert.match(psSrc, /GetFocusedElement\(\)/, 'win-uia.ps1 必须检查实际持有键盘焦点的控件');
    assert.match(psSrc, /HasKeyboardFocus/, 'win-uia.ps1 必须核对目标输入框当前 HasKeyboardFocus');
    assert.match(psSrc, /if\s*\(\$null\s*-eq\s*\$existingDraft\)/, '无法读取草稿时必须中止发送');
    assert.match(psSrc, /if\s*\(\$null\s*-eq\s*\$afterPaste\)/, '粘贴后无法读取内容时必须中止回车');
    assert.match(psSrc, /cleanPreview\s*-match\s*'\^\\\[草稿\\\]'/, 'win-uia.ps1 仅应跳过 [草稿] 开头，不得因正文出现 [草稿] 整条丢弃');
    assert.match(psSrc, /openHits\.Count\s*-gt\s*1/, 'win-uia.ps1 应检查同名会话歧义');
    assert.match(psSrc, /partial\s*=\s*\$true/, 'win-uia.ps1 图文部分成功时应返回结构化 partial 状态');
    // P0-1 ABI 校验：GetFocusedElement 必须在第 5 槽（void _p4 之后），CreateTrueCondition 必须在第 18 槽（void _p6.._p17 之后）
    assert.match(
      psSrc,
      /void _p4\(\);\s*IWxUIAElement GetFocusedElement\(\);\s*void _p6\(\);[\s\S]*void _p17\(\);\s*IWxUIACondition CreateTrueCondition\(\);/,
      'IWxUIA COM 虚表槽位必须与官方 UIAutomationClient.h 一致（5=GetFocusedElement, 18=CreateTrueCondition）',
    );
    // P0-2 & P1-8 校验：支持 WindowId 绑定与 Ctrl+F 搜索框焦点/文本回读
    assert.match(psSrc, /\[string\]\$WindowId\s*=\s*''/);
    assert.match(psSrc, /searchFocus\.Name[\s\S]{0,80}-ne\s*'搜索'/);
    assert.match(psSrc, /searchVal\.Trim\(\)\s*-ne\s*\$ChatName\.Trim\(\)/);

    // P0-2 & P2-2 运行时回归：双账号/双窗口同名“张三”记录并精确回传 windowId/accountId，以及带窗口前缀轮询命中裸名发送登记
    const idMapP2 = new WeChatIdMap(path.join(tmpDir, 'p02-id-map.json'));
    const uidAccA = idMapP2.toNumeric('main:1001|张三', '张三', { isGroup: false, accountId: 'accA', windowId: 'main:1001' });
    const uidAccB = idMapP2.toNumeric('main:2002|张三', '张三', { isGroup: false, accountId: 'accB', windowId: 'main:2002' });
    assert.notEqual(uidAccA, uidAccB, '不同窗口/账号的同名好友必须分配独立数字 ID');
    const sentPayloadsP02 = [];
    const drvP02 = new WinUiaDriver({
      selfName: '小猫',
      sendRunner: async (payload) => { sentPayloadsP02.push(payload); return { ok: true, message_id: 77 }; },
    });
    const bridgeP02 = new WeChatOneBotBridge({
      wsUrl,
      authSecret: sharedTok,
      stateDir: path.join(tmpDir, 'p02-state'),
      driver: drvP02,
    });
    bridgeP02.ws?.close?.();
    bridgeP02.idMap = idMapP2;
    await bridgeP02.handleAction({ action: 'send_private_msg', params: { user_id: uidAccA, message: text('只发给账号A的张三') } });
    assert.equal(sentPayloadsP02.length, 1);
    assert.equal(sentPayloadsP02[0].accountName, 'accA');
    assert.equal(sentPayloadsP02[0].windowId, 'main:1001');
    // P2-2：若仅按裸名发送并登记 selfSent，随后轮询返回 main:<hwnd>|好友名 时仍应命中回弹过滤
    await drvP02.sendMessage('好友裸名', '刚才说的那句');
    assert.equal(
      drvP02._isSelfSent('main:555|好友裸名', '刚才说的那句', { senderName: '好友裸名', chatName: '好友裸名', windowId: 'main:555', msgFp: 'fp_bare_1' }),
      true,
      '裸名发送登记在带窗口前缀轮询回来时仍应命中回弹过滤',
    );

    // 7. 复审问题一回归：win-uia.ps1 按微信真实 MsgAttach = MD5(wxid/@chatroom) 规则产出 DTO（不纳入 WindowId），
    //    并在合成真实 MsgAttach 目录上跑通 WinUiaDriver.pollIncoming() → flushOnce() → imageCache/get_image 完整链路 + 反例
    if (process.platform === 'win32') {
      const winUiaPath = path.join(__dirname, '..', 'sidecars', 'wechat-bridge', 'win-uia.ps1');
      // 由测试端独立根据 PC 微信真实 MsgAttach 规则 (MD5(chatId)) 计算预期目录名，绝不拿生产返回值自证
      const chatRoomA = '99887766@chatroom';
      const friendAlice = 'wxid_peer_alice';
      const chatRoomB = '77665544@chatroom';
      const expectedHashRoomA = crypto.createHash('md5').update(chatRoomA, 'utf8').digest('hex');
      const expectedHashAlice = crypto.createHash('md5').update(friendAlice, 'utf8').digest('hex');
      const expectedHashRoomB = crypto.createHash('md5').update(chatRoomB, 'utf8').digest('hex');

      const psDtoScript = `
        $ErrorActionPreference = 'Stop'
        . '${winUiaPath.replace(/'/g, "''")}' -LoadLibOnly
        $mDetAccA = Build-IncomingImageMeta -IsImageLike $true -AccountId 'wxid_accA' -ChatId '${chatRoomA}' -RawFileName 'img_det_a.dat'
        $mMainAccA = Build-IncomingImageMeta -IsImageLike $true -AccountId 'wxid_accA' -ChatId '${friendAlice}' -RawFileName ''
        $mMainAccB = Build-IncomingImageMeta -IsImageLike $true -AccountId 'wxid_accB' -ChatId '${chatRoomA}' -RawFileName ''
        $mSameChatOtherWin = Build-IncomingImageMeta -IsImageLike $true -AccountId 'wxid_accA' -ChatId '${chatRoomB}' -RawFileName ''
        $mMissingChatId = Build-IncomingImageMeta -IsImageLike $true -AccountId 'wxid_accA' -ChatId '' -RawFileName 'evil.dat'
        $mWindowIdAsChat = Build-IncomingImageMeta -IsImageLike $true -AccountId 'wxid_accA' -ChatId 'detached:1001' -RawFileName 'evil.dat'
        $mDisplayNameAsChat = Build-IncomingImageMeta -IsImageLike $true -AccountId 'wxid_accA' -ChatId '同名群' -RawFileName 'evil.dat'
        $mNoAcc = Build-IncomingImageMeta -IsImageLike $true -AccountId '' -ChatId '${chatRoomA}' -RawFileName 'evil.dat'
        $mBadFile = Build-IncomingImageMeta -IsImageLike $true -AccountId 'wxid_accA' -ChatId '${chatRoomA}' -RawFileName '../secret.dat'
        $mPlainTxt = Build-IncomingImageMeta -IsImageLike $false -AccountId 'wxid_accA' -ChatId '${chatRoomA}' -RawFileName 'ignored.dat'
        Write-Output (@{
          detAccA = $mDetAccA
          mainAccA = $mMainAccA
          mainAccB = $mMainAccB
          otherChat = $mSameChatOtherWin
          missingChatId = $mMissingChatId
          windowIdAsChat = $mWindowIdAsChat
          displayNameAsChat = $mDisplayNameAsChat
          noAcc = $mNoAcc
          badFile = $mBadFile
          plainTxt = $mPlainTxt
        } | ConvertTo-Json -Compress -Depth 5)
      `;
      const psDtoRaw = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psDtoScript],
        { encoding: 'utf8', timeout: 15000, windowsHide: true },
      );
      const dtoCases = JSON.parse(psDtoRaw.trim());

      assert.equal(dtoCases.detAccA.isImageMessage, true);
      assert.equal(dtoCases.detAccA.attachmentAccountId, 'wxid_accA');
      assert.equal(dtoCases.detAccA.attachmentChatHash, expectedHashRoomA, 'production DTO chatHash 必须等于实际微信 MsgAttach 的 MD5(chatId)');
      assert.equal(dtoCases.detAccA.attachmentFileName, 'img_det_a.dat');

      assert.equal(dtoCases.mainAccA.isImageMessage, true);
      assert.equal(dtoCases.mainAccA.attachmentChatHash, expectedHashAlice);
      assert.equal(dtoCases.mainAccB.isImageMessage, true);
      assert.equal(dtoCases.mainAccB.attachmentAccountId, 'wxid_accB');
      assert.equal(dtoCases.mainAccB.attachmentChatHash, expectedHashRoomA, '相同 chatId 在不同账号下共用同一个 chatId 哈希，由 accountId 目录严格隔离');
      assert.notEqual(dtoCases.detAccA.attachmentChatHash, dtoCases.mainAccA.attachmentChatHash, '同账号不同会话必须生成不同 MsgAttach 目录哈希');
      assert.notEqual(dtoCases.detAccA.attachmentChatHash, dtoCases.otherChat.attachmentChatHash);

      // 缺少真实 chatId 或误传 WindowId / 显示名 / 缺少 accountId 时均必须安全降级
      for (const badCase of [dtoCases.missingChatId, dtoCases.windowIdAsChat, dtoCases.displayNameAsChat, dtoCases.noAcc, dtoCases.plainTxt]) {
        assert.equal(badCase.isImageMessage, false);
        assert.equal(badCase.attachmentAccountId, '');
        assert.equal(badCase.attachmentChatHash, '');
        assert.equal(badCase.attachmentFileName, '');
      }
      assert.equal(dtoCases.badFile.isImageMessage, true);
      assert.equal(dtoCases.badFile.attachmentFileName, '', '含 ../ 的非法附件文件名不得保留在 DTO 中');

      // 使用按真实微信 MsgAttach 规则 (MD5(chatId)) 命名的合成目录验证完整生产入站链路
      const prodWxRoot = path.join(tmpDir, 'wx_files_prod_dto');
      const prodImgAccA = path.join(prodWxRoot, 'wxid_accA', 'FileStorage', 'MsgAttach', expectedHashRoomA, 'Image', ymNow);
      const prodImgAccAMain = path.join(prodWxRoot, 'wxid_accA', 'FileStorage', 'MsgAttach', expectedHashAlice, 'Image', ymNow);
      const prodImgAccB = path.join(prodWxRoot, 'wxid_accB', 'FileStorage', 'MsgAttach', expectedHashRoomA, 'Image', ymNow);
      const prodImgAccAOtherChat = path.join(prodWxRoot, 'wxid_accA', 'FileStorage', 'MsgAttach', expectedHashRoomB, 'Image', ymNow);
      fs.mkdirSync(prodImgAccA, { recursive: true });
      fs.mkdirSync(prodImgAccAMain, { recursive: true });
      fs.mkdirSync(prodImgAccB, { recursive: true });
      fs.mkdirSync(prodImgAccAOtherChat, { recursive: true });

      const pngDetA = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x31, 0x32, 0x33, 0x34]), Buffer.alloc(72, 0x41)]);
      const pngWrongB = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x55, 0x55, 0x55, 0x55]), Buffer.alloc(72, 0x42)]);
      const pngOtherChat = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x66, 0x66, 0x66, 0x66]), Buffer.alloc(72, 0x43)]);
      fs.writeFileSync(path.join(prodImgAccA, 'img_det_a.dat'), Buffer.from(pngDetA.map((b) => b ^ 0x37)));
      fs.writeFileSync(path.join(prodImgAccB, 'img_acc_b.dat'), Buffer.from(pngWrongB.map((b) => b ^ 0x37)));
      fs.writeFileSync(path.join(prodImgAccAOtherChat, 'img_other_chat.dat'), Buffer.from(pngOtherChat.map((b) => b ^ 0x37)));
      // prodImgAccAMain 目录放入两张不同图片，且缺少唯一文件名，测试无法唯一识别时绝不猜图
      fs.writeFileSync(path.join(prodImgAccAMain, 'ambig_one.dat'), Buffer.from(pngWrongB.map((b) => b ^ 0x37)));
      fs.writeFileSync(path.join(prodImgAccAMain, 'ambig_two.dat'), Buffer.from(pngOtherChat.map((b) => b ^ 0x37)));

      let dtoPollStep = 0;
      const fakePollRowsStep1 = [
        {
          source: 'session',
          accountId: 'wxid_accA',
          windowId: 'main:1001',
          chatKey: 'wxid_accA|Alice',
          chatName: 'Alice',
          isGroup: false,
          senderName: 'Alice',
          text: '之前的话',
          rawSummary: 'Alice|之前的话|',
          ...dtoCases.plainTxt,
        },
        {
          source: 'session',
          accountId: 'wxid_accB',
          windowId: 'main:1001',
          chatKey: 'wxid_accB|同名群',
          chatName: '同名群',
          isGroup: true,
          senderName: '周九',
          text: 'B号之前的消息',
          rawSummary: '同名群|周九: B号之前的消息|',
          ...dtoCases.plainTxt,
        },
        {
          source: 'window',
          accountId: 'wxid_accA',
          windowId: 'detached:1001',
          chatKey: 'wxid_accA|同名群',
          chatName: '同名群',
          isGroup: true,
          senderName: '张三',
          text: '首轮已有消息',
          ...dtoCases.plainTxt,
        },
      ];
      const fakePollRowsStep2 = [
        // 正例：真实 detached DTO 命中按 MD5(99887766@chatroom) 命名的合成 MsgAttach 目录
        {
          source: 'window',
          accountId: 'wxid_accA',
          windowId: 'detached:1001',
          chatKey: 'wxid_accA|同名群',
          chatName: '同名群',
          isGroup: true,
          senderName: '张三',
          text: '[图片]',
          tsMs: Date.now(),
          ...dtoCases.detAccA,
        },
        // 反例 A：缺少会话标识（UIA 未拿到 chatId，Build-IncomingImageMeta 已降级为 isImageMessage=false）
        {
          source: 'window',
          accountId: 'wxid_accA',
          windowId: 'detached:1001',
          chatKey: 'wxid_accA|同名群',
          chatName: '同名群',
          isGroup: true,
          senderName: '李四',
          text: '[图片]',
          tsMs: Date.now(),
          ...dtoCases.missingChatId,
        },
        // 反例 B：chatHash 含路径分隔符或非 32 位十六进制（被 bridge.mjs 安全校验拦截）
        {
          source: 'window',
          accountId: 'wxid_accA',
          windowId: 'detached:1001',
          chatKey: 'wxid_accA|同名群',
          chatName: '同名群',
          isGroup: true,
          senderName: '王五',
          text: '[图片]',
          tsMs: Date.now(),
          isImageMessage: true,
          attachmentAccountId: 'wxid_accA',
          attachmentChatHash: `../${expectedHashRoomA}`,
          attachmentFileName: 'img_det_a.dat',
        },
        // 反例 C：attachmentFileName 含 ../（被安全校验拦截）
        {
          source: 'window',
          accountId: 'wxid_accA',
          windowId: 'detached:1001',
          chatKey: 'wxid_accA|同名群',
          chatName: '同名群',
          isGroup: true,
          senderName: '赵六',
          text: '[图片]',
          tsMs: Date.now(),
          isImageMessage: true,
          attachmentAccountId: 'wxid_accA',
          attachmentChatHash: expectedHashRoomA,
          attachmentFileName: '../img_det_a.dat',
        },
        // 反例 D：图片文件只存在于 wxid_accB 目录，不在当前账号 wxid_accA 对应目录时，绝不越界读取
        {
          source: 'window',
          accountId: 'wxid_accA',
          windowId: 'detached:1001',
          chatKey: 'wxid_accA|同名群',
          chatName: '同名群',
          isGroup: true,
          senderName: '钱七',
          text: '[图片]',
          tsMs: Date.now(),
          isImageMessage: true,
          attachmentAccountId: 'wxid_accA',
          attachmentChatHash: expectedHashRoomA,
          attachmentFileName: 'img_acc_b.dat',
        },
        // 反例 E：main session 同名聊天多图无唯一文件名时，不得猜图，必须降级为 [图片] 占位
        {
          source: 'session',
          accountId: 'wxid_accA',
          windowId: 'main:1001',
          chatKey: 'wxid_accA|Alice',
          chatName: 'Alice',
          isGroup: false,
          senderName: '孙八',
          text: '[图片]',
          rawSummary: 'Alice|孙八: [图片]|1',
          tsMs: Date.now(),
          ...dtoCases.mainAccA,
        },
        // 交叉隔离验证 F：同名聊天不同账号 (wxid_accB) 各自读到自己账号目录的图片
        {
          source: 'session',
          accountId: 'wxid_accB',
          windowId: 'main:1001',
          chatKey: 'wxid_accB|同名群',
          chatName: '同名群',
          isGroup: true,
          senderName: '周九',
          text: '[图片]',
          rawSummary: '同名群|周九: [图片]|1',
          tsMs: Date.now(),
          ...dtoCases.mainAccB,
        },
        // 交叉隔离验证 G：同账号不同会话 (77665544@chatroom) 读到自身真实 MD5 会话目录的图片
        {
          source: 'window',
          accountId: 'wxid_accA',
          windowId: 'detached:2002',
          chatKey: 'wxid_accA|另一群',
          chatName: '另一群',
          isGroup: true,
          senderName: '吴十',
          text: '[图片]',
          tsMs: Date.now(),
          ...dtoCases.otherChat,
        },
      ];

      const prodDtoDrv = new WinUiaDriver({
        selfName: '小猫',
        accountName: 'wxid_accA',
        execFileFn: async () => {
          dtoPollStep += 1;
          return JSON.stringify(dtoPollStep === 1 ? fakePollRowsStep1 : fakePollRowsStep2);
        },
      });
      const prodDtoBridge = new WeChatOneBotBridge({
        wsUrl,
        authSecret: sharedTok,
        stateDir: path.join(tmpDir, 'prod-dto-state'),
        driver: prodDtoDrv,
        weChatFilesRoots: [prodWxRoot],
      });
      prodDtoBridge.ws?.close?.();
      const wsDispatched = [];
      prodDtoBridge.ws = {
        connected: true,
        start() {},
        stop() {},
        sendJson(payload) { wsDispatched.push(payload); },
      };

      // 第 1 次 flush 建立 primed 基线；第 2 次 flush 跑完整生产入站解析链
      await prodDtoBridge.flushOnce();
      await prodDtoBridge.flushOnce();

      assert.equal(wsDispatched.length, 8, '8 条测试消息应走完 flushOnce 分发');
      const okImgMsg = wsDispatched.find((p) => p.sender?.nickname === '张三');
      assert.ok(okImgMsg, '正例图片消息必须到达 wsDispatched');
      const imgSeg = okImgMsg.message.find((s) => s.type === 'image');
      assert.ok(imgSeg && imgSeg.data?.file?.startsWith('wximg_'), '绑定正确的生产 DTO 应成功解析出 wximg_');
      const getProdImg = await prodDtoBridge.handleAction({ action: 'get_image', params: { file: imgSeg.data.file } });
      assert.equal(getProdImg.base64, `base64://${pngDetA.toString('base64')}`, 'get_image 返回内容必须严格匹配真实 MD5 目录原图');

      const accBImgMsg = wsDispatched.find((p) => p.sender?.nickname === '周九');
      const accBSeg = accBImgMsg?.message?.find((s) => s.type === 'image');
      assert.ok(accBSeg, '不同账号同名聊天应独立命中自己账号目录下的图片');
      const getAccBImg = await prodDtoBridge.handleAction({ action: 'get_image', params: { file: accBSeg.data.file } });
      assert.equal(getAccBImg.base64, `base64://${pngWrongB.toString('base64')}`);

      const otherChatImgMsg = wsDispatched.find((p) => p.sender?.nickname === '吴十');
      const otherChatSeg = otherChatImgMsg?.message?.find((s) => s.type === 'image');
      assert.ok(otherChatSeg, '同账号不同会话应独立命中各自 MD5 会话目录下的图片');
      const getOtherChatImg = await prodDtoBridge.handleAction({ action: 'get_image', params: { file: otherChatSeg.data.file } });
      assert.equal(getOtherChatImg.base64, `base64://${pngOtherChat.toString('base64')}`);

      for (const negSender of ['李四', '王五', '赵六', '钱七', '孙八']) {
        const negMsg = wsDispatched.find((p) => p.sender?.nickname === negSender);
        assert.ok(negMsg, `反例消息(${negSender})应降级放行文本占位`);
        assert.equal(negMsg.message.some((s) => s.type === 'image'), false, `反例(${negSender})绝不得解出或猜出图片`);
        assert.deepEqual(negMsg.message, [{ type: 'text', data: { text: '[图片]' } }]);
      }
      try { prodDtoBridge.stop?.(); } catch {}

      // 8. 复审问题二回归：fake UIA 状态机测试 win-uia.ps1 Send-ToFocusedInput 图片粘贴后附件校验与 Enter 阻断
      const fakeImg1 = path.join(tmpDir, 'send_ok_1.png');
      const fakeImg2 = path.join(tmpDir, 'send_wrong_2.png');
      fs.writeFileSync(fakeImg1, pngDetA);
      fs.writeFileSync(fakeImg2, pngWrongB);

      const psStateMachineScript = `
        $ErrorActionPreference = 'Stop'
        . '${winUiaPath.replace(/'/g, "''")}' -LoadLibOnly

        function New-FakeEdit([string]$name, [string]$initialDraft, [bool]$hasFocus) {
          $obj = [PSCustomObject]@{
            Name = $name
            ControlType = [WxWin32Native]::CtEdit
            HasKeyboardFocus = $hasFocus
            Draft = $initialDraft
            FocusCalls = 0
          }
          $obj | Add-Member -MemberType ScriptMethod -Name Focus -Value { $this.FocusCalls += 1; $this.HasKeyboardFocus = $true }
          $obj | Add-Member -MemberType ScriptMethod -Name TryGetValue -Value { return $this.Draft }
          return $obj
        }

        function Run-Scenario([hashtable]$cfg) {
          $targetHwnd = [IntPtr]1001
          $edit = New-FakeEdit -name '群A' -initialDraft $cfg.initialDraft -hasFocus $true
          $state = @{
            fgHwnd = $targetHwnd
            focusedEl = $edit
            enterCount = 0
            nativeEnterCount = 0
            pasteCount = 0
            pasteFileCount = 0
            previewCalls = 0
            hasPendingAttachment = $false
          }
          $ops = @{
            AttachmentPollLimit = if ($cfg.ContainsKey('pollLimit')) { $cfg.pollLimit } else { 3 }
            AttachmentPollIntervalMs = 0
            GetForegroundWindow = { return $state.fgHwnd }
            ForceForeground = { param($h) $state.fgHwnd = $h; return $true }
            GetWindowText = { param($h) return '群A' }
            GetFocusedElement = { return $state.focusedEl }
            SetClipboardText = { param($t) }
            SetClipboardFiles = { param($p) }
            SleepMs = { param($ms) }
            SendKeys = {
              param($k)
              if ($k -eq '^v') {
                $state.pasteCount++
                if ($edit.Draft -eq '' -and $cfg.text -and $state.pasteCount -eq 1) {
                  $edit.Draft = $cfg.text
                  return
                }
                $state.pasteFileCount++
                $state.hasPendingAttachment = ($cfg.scenario -ne 'no_attachment')
                if ($cfg.switchFocusOnImagePaste) {
                  $state.focusedEl = New-FakeEdit -name '搜索' -initialDraft '' -hasFocus $true
                  $edit.HasKeyboardFocus = $false
                }
                if ($cfg.ContainsKey('draftAfterImagePaste')) {
                  $edit.Draft = $cfg.draftAfterImagePaste
                } else {
                  $edit.Draft = ''
                }
                return
              }
              if ($k -eq '{ENTER}') {
                $state.enterCount++
                if ($cfg.swallowAllEnters -or ($cfg.swallowFirstEnter -and $state.enterCount -eq 1)) {
                  return
                }
                $edit.Draft = ''
                $state.hasPendingAttachment = $false
                return
              }
              if ($k -eq '{BACKSPACE}') {
                $edit.Draft = ''
                $state.hasPendingAttachment = $false
              }
            }
            NativeEnter = {
              $state.nativeEnterCount++
              $state.enterCount++
              if ($cfg.swallowAllEnters) {
                return
              }
              $edit.Draft = ''
              $state.hasPendingAttachment = $false
            }
            ReadAttachmentPreview = {
              param($w, $e)
              $state.previewCalls++
              if (-not $state.hasPendingAttachment) {
                return @{ hasPreviewControl = $false; previewFileNames = @(); attachmentCount = $null }
              }
              if ($cfg.scenario -eq 'ok') {
                return @{ hasPreviewControl = $true; previewFileNames = @('send_ok_1.png'); attachmentCount = 1 }
              }
              if ($cfg.scenario -eq 'wrong_file') {
                return @{ hasPreviewControl = $true; previewFileNames = @('send_wrong_2.png'); attachmentCount = 1 }
              }
              if ($cfg.scenario -eq 'wrong_count') {
                return @{ hasPreviewControl = $true; previewFileNames = @('send_ok_1.png', 'send_wrong_2.png'); attachmentCount = 2 }
              }
              return @{ hasPreviewControl = $true; previewFileNames = @('send_ok_1.png'); attachmentCount = 1 }
            }
          }
          try {
            $res = Send-ToFocusedInput -expectHwnd $targetHwnd -winEl $null -editEl $edit -expectChat '群A' -isDetached $false -txt $cfg.text -imgs $cfg.images -Ops $ops
            return @{
              threw = $false
              res = $res
              enterCount = $state.enterCount
              nativeEnterCount = $state.nativeEnterCount
              pasteCount = $state.pasteCount
              pasteFileCount = $state.pasteFileCount
              previewCalls = $state.previewCalls
              draftFinal = $edit.Draft
              pendingAttachFinal = $state.hasPendingAttachment
            }
          } catch {
            return @{
              threw = $true
              error = $_.Exception.Message
              enterCount = $state.enterCount
              nativeEnterCount = $state.nativeEnterCount
              pasteCount = $state.pasteCount
              pasteFileCount = $state.pasteFileCount
              previewCalls = $state.previewCalls
              draftFinal = $edit.Draft
              pendingAttachFinal = $state.hasPendingAttachment
            }
          }
        }

        function New-FakeTreeEl([string]$name, [int]$ct, [array]$children = @()) {
          $node = [PSCustomObject]@{
            Name = $name
            HelpText = ''
            AutomationId = ''
            ControlType = $ct
            Children = @($children)
          }
          $node | Add-Member -MemberType ScriptMethod -Name FindAllChildren -Value { return @($this.Children) }
          return $node
        }

        $fakeWinTree = New-FakeTreeEl -name '微信' -ct ([WxWin32Native]::CtPane) -children @(
          (New-FakeTreeEl -name '左侧容器' -ct ([WxWin32Native]::CtPane) -children @(
            (New-FakeTreeEl -name '会话' -ct ([WxWin32Native]::CtList) -children @(
              (New-FakeTreeEl -name 'session_leak.png' -ct ([WxWin32Native]::CtListItem))
            ))
          )),
          (New-FakeTreeEl -name '右侧聊天主面板' -ct ([WxWin32Native]::CtPane) -children @(
            (New-FakeTreeEl -name '消息' -ct ([WxWin32Native]::CtList) -children @(
              (New-FakeTreeEl -name 'history_leak.png' -ct ([WxWin32Native]::CtListItem)),
              (New-FakeTreeEl -name '发送(9)' -ct ([WxWin32Native]::CtButton))
            )),
            (New-FakeTreeEl -name '输入区附件栏' -ct ([WxWin32Native]::CtPane) -children @(
              (New-FakeTreeEl -name 'real_draft.png' -ct ([WxWin32Native]::CtListItem))
            ))
          ))
        )
        $emptyWinTree = New-FakeTreeEl -name '微信' -ct ([WxWin32Native]::CtPane) -children @(
          (New-FakeTreeEl -name '左侧容器' -ct ([WxWin32Native]::CtPane) -children @(
            (New-FakeTreeEl -name '会话' -ct ([WxWin32Native]::CtList) -children @(
              (New-FakeTreeEl -name 'session_leak.png' -ct ([WxWin32Native]::CtListItem))
            ))
          )),
          (New-FakeTreeEl -name '右侧聊天主面板' -ct ([WxWin32Native]::CtPane) -children @(
            (New-FakeTreeEl -name '消息' -ct ([WxWin32Native]::CtList) -children @(
              (New-FakeTreeEl -name 'history_leak.png' -ct ([WxWin32Native]::CtListItem)),
              (New-FakeTreeEl -name '发送(9)' -ct ([WxWin32Native]::CtButton))
            )),
            (New-FakeTreeEl -name '输入区' -ct ([WxWin32Native]::CtPane))
          ))
        )
        $fakeEditNode = New-FakeTreeEl -name '群A' -ct ([WxWin32Native]::CtEdit)
        $treePreview = Read-WxAttachPreview -winEl $fakeWinTree -editEl $fakeEditNode
        $emptyTreePreview = Read-WxAttachPreview -winEl $emptyWinTree -editEl $fakeEditNode

        $imgOk = @('${fakeImg1.replace(/'/g, "''")}')
        $out = @{
          ok = (Run-Scenario @{ scenario = 'ok'; initialDraft = ''; text = ''; images = $imgOk; draftAfterImagePaste = [string][char]0xFFFC })
          swallowFirstEnter = (Run-Scenario @{ scenario = 'ok'; initialDraft = ''; text = ''; images = $imgOk; draftAfterImagePaste = [string][char]0xFFFC; swallowFirstEnter = $true })
          stuckAttach = (Run-Scenario @{ scenario = 'ok'; initialDraft = ''; text = ''; images = $imgOk; draftAfterImagePaste = [string][char]0xFFFC; swallowAllEnters = $true })
          noAttach = (Run-Scenario @{ scenario = 'no_attachment'; initialDraft = ''; text = ''; images = $imgOk })
          wrongFile = (Run-Scenario @{ scenario = 'wrong_file'; initialDraft = ''; text = ''; images = $imgOk })
          wrongCount = (Run-Scenario @{ scenario = 'wrong_count'; initialDraft = ''; text = ''; images = $imgOk })
          focusLost = (Run-Scenario @{ scenario = 'ok'; initialDraft = ''; text = ''; images = $imgOk; switchFocusOnImagePaste = $true })
          partialTextOkImgFail = (Run-Scenario @{ scenario = 'no_attachment'; initialDraft = ''; text = '先发这条文字'; images = $imgOk })
          existingDraft = (Run-Scenario @{ scenario = 'ok'; initialDraft = '用户没发出去的草稿'; text = '想发文字'; images = $imgOk })
          treePreview = $treePreview
          emptyTreePreview = $emptyTreePreview
        }
        Write-Output ($out | ConvertTo-Json -Compress -Depth 6)
      `;
      const psStateRaw = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psStateMachineScript],
        { encoding: 'utf8', timeout: 15000, windowsHide: true },
      );
      const sm = JSON.parse(psStateRaw.trim());

      // 1) 粘贴成功且附件预览匹配 → 允许 Enter 并清空待发附件
      assert.equal(sm.ok.threw, false);
      assert.equal(sm.ok.res?.ok, true);
      assert.equal(sm.ok.res?.imageSent, true);
      assert.equal(sm.ok.enterCount, 1, '附件预览匹配时应发送一次 Enter');
      assert.equal(sm.ok.nativeEnterCount, 0);
      assert.equal(sm.ok.pendingAttachFinal, false);
      assert.ok(sm.ok.previewCalls >= 2, '发送前后均应校验附件预览状态');

      // 1b) 首次 SendKeys Enter 被吞键导致附件残留 → 自动触发 NativeEnter 兜底发成功
      assert.equal(sm.swallowFirstEnter.threw, false);
      assert.equal(sm.swallowFirstEnter.res?.ok, true);
      assert.equal(sm.swallowFirstEnter.res?.imageSent, true);
      assert.equal(sm.swallowFirstEnter.enterCount, 2, '首次回车被吞时应自动补一次 NativeEnter');
      assert.equal(sm.swallowFirstEnter.nativeEnterCount, 1);
      assert.equal(sm.swallowFirstEnter.pendingAttachFinal, false);

      // 1c) 连续两次回车均被吞导致附件仍残留 → 自动清理残留并报错防卡死
      assert.equal(sm.stuckAttach.threw, true);
      assert.match(String(sm.stuckAttach.error || ''), /提交发送后输入框仍未清空/);
      assert.equal(sm.stuckAttach.pendingAttachFinal, false, '抛错前应执行 ^a + BACKSPACE 清理残留附件');

      // 1d) 嵌套在 CtPane 内部的“消息”与“会话” CtList 绝不能污染附件预览文件名，同时真实输入区附件栏应标记 hasPreviewControl=true
      assert.equal(sm.treePreview.hasPreviewControl, true);
      assert.deepEqual(sm.treePreview.previewFileNames, ['real_draft.png'], 'Read-WxAttachPreview 必须排除嵌套的消息/会话列表历史文件名');
      assert.equal(sm.treePreview.attachmentCount, 1);
      assert.equal(sm.emptyTreePreview.hasPreviewControl, false, '无待发附件时历史消息与会话列表不得误置 hasPreviewControl');
      assert.deepEqual(sm.emptyTreePreview.previewFileNames, []);
      assert.equal(sm.emptyTreePreview.attachmentCount, null);

      // 2) 粘贴无附件 → 禁止 Enter
      assert.equal(sm.noAttach.threw, true);
      assert.equal(sm.noAttach.enterCount, 0, '粘贴无附件时绝对禁止发送 Enter');

      // 3) 粘贴错误文件或数量不匹配 → 禁止 Enter
      assert.equal(sm.wrongFile.threw, true);
      assert.equal(sm.wrongFile.enterCount, 0, '粘贴错误文件名时绝对禁止发送 Enter');
      assert.equal(sm.wrongCount.threw, true);
      assert.equal(sm.wrongCount.enterCount, 0, '附件数量不匹配时绝对禁止发送 Enter');

      // 4) 粘贴后焦点切换 → 禁止 Enter
      assert.equal(sm.focusLost.threw, true);
      assert.equal(sm.focusLost.enterCount, 0, '粘贴图片后焦点丢失时绝对禁止发送 Enter');

      // 5) 文字成功、图片校验失败 → 返回 partial=true, textSent=true, imageSent=false 且仅发送过文字 Enter
      assert.equal(sm.partialTextOkImgFail.threw, false);
      assert.equal(sm.partialTextOkImgFail.res?.ok, false);
      assert.equal(sm.partialTextOkImgFail.res?.partial, true);
      assert.equal(sm.partialTextOkImgFail.res?.textSent, true);
      assert.equal(sm.partialTextOkImgFail.res?.imageSent, false);
      assert.equal(sm.partialTextOkImgFail.enterCount, 1, '仅文字发送一次 Enter，失败的图片不得再发 Enter');

      // 6) 目标输入框已有草稿 → 保留草稿、不触发任何粘贴或 Enter
      assert.equal(sm.existingDraft.threw, true);
      assert.equal(sm.existingDraft.pasteCount, 0, '已有草稿不得触发粘贴');
      assert.equal(sm.existingDraft.enterCount, 0, '已有草稿不得触发 Enter');
      assert.equal(sm.existingDraft.draftFinal, '用户没发出去的草稿', '已有草稿必须完好保留');
    }

    if (process.platform === 'win32') {
      const uiaChkOut = execFileSync(
        'powershell.exe',
        ['-STA', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, '..', 'sidecars', 'wechat-bridge', 'win-uia.ps1'), '-Action', 'check'],
        { encoding: 'utf8', timeout: 15000, windowsHide: true },
      );
      const uiaChk = JSON.parse(uiaChkOut.trim());
      assert.equal(typeof uiaChk.wechatRunning, 'boolean');
      // 触发 EnsureUia()（验证 COM 第 18 槽 CreateTrueCondition 可正常实例化运行）
      const uiaPollOut = execFileSync(
        'powershell.exe',
        ['-STA', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, '..', 'sidecars', 'wechat-bridge', 'win-uia.ps1'), '-Action', 'poll'],
        { encoding: 'utf8', timeout: 15000, windowsHide: true },
      );
      assert.ok(Array.isArray(JSON.parse(uiaPollOut.trim() || '[]')));
    }

    // 9. QQ + 微信并发双通道 E2E：同一端口同时挂载 qqBot (/onebot/v11/ws) 与 wxBot (/onebot/v11/wechat, strictReversePath=true)
    const qqBot = new OneBotClient({
      mode: 'ws-reverse',
      reversePath: '/onebot/v11/ws',
      accessToken: sharedTok,
    });
    const wxBot = new OneBotClient({
      mode: 'ws-reverse',
      reversePath: '/onebot/v11/wechat',
      strictReversePath: true,
      accessToken: sharedTok,
    });
    qqBot.on('error', () => {});
    wxBot.on('error', () => {});

    const dualServer = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
    dualServer.on('upgrade', (req, socket, head) => {
      if (!wxBot.handleUpgrade(req, socket, head) && !qqBot.handleUpgrade(req, socket, head)) {
        socket.destroy();
      }
    });
    await new Promise((resolve) => dualServer.listen(0, '127.0.0.1', resolve));
    const dualPort = dualServer.address().port;

    const qqOpenPromise = new Promise((resolve) => qqBot.once('open', resolve));
    const wxOpenPromise = new Promise((resolve) => wxBot.once('open', resolve));
    const qqEvents = [];
    const wxEvents = [];
    const qqOutboundActions = [];
    qqBot.on('event', (ev) => { if (ev?.post_type === 'message') qqEvents.push(ev); });
    wxBot.on('event', (ev) => { if (ev?.post_type === 'message') wxEvents.push(ev); });

    const fakeQqWs = new WebSocket(`ws://127.0.0.1:${dualPort}/onebot/v11/ws?access_token=${encodeURIComponent(sharedTok)}`);
    fakeQqWs.addEventListener('message', (msgEv) => {
      try {
        const req = JSON.parse(String(msgEv.data || ''));
        if (req.action === 'get_login_info') {
          fakeQqWs.send(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: 10001, nickname: 'QQ小猫' }, echo: req.echo }));
        } else if (req.action === 'get_version_info') {
          fakeQqWs.send(JSON.stringify({ status: 'ok', retcode: 0, data: { app_name: 'MockNapCat' }, echo: req.echo }));
        } else if (req.action === 'send_group_msg') {
          qqOutboundActions.push(req.params);
          fakeQqWs.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 8801 }, echo: req.echo }));
        } else if (req.echo) {
          fakeQqWs.send(JSON.stringify({ status: 'ok', retcode: 0, data: {}, echo: req.echo }));
        }
      } catch {}
    });

    const wxChildDual = spawn(process.execPath, [
      BRIDGE_SCRIPT,
      '--mode', 'mock',
      '--ws-url', `ws://127.0.0.1:${dualPort}/onebot/v11/wechat`,
      '--state-dir', path.join(tmpDir, 'dual-wx-state'),
      '--config-file', cfgPath,
      '--poll-ms', '200',
      '--self-id', '990000001',
      '--self-name', '微信小猫双开',
    ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

    try {
      await Promise.race([
        Promise.all([qqOpenPromise, wxOpenPromise]),
        new Promise((_, reject) => setTimeout(() => reject(new Error('QQ+WeChat dual channel connect timeout')), 8000)),
      ]);
      assert.equal(qqBot.isConnected, true, 'QQ 通道应在线');
      assert.equal(wxBot.isConnected, true, '微信并发通道应同时在线');

      // 发送一条模拟 QQ 群消息，并等待微信 mock 推送一条微信群消息
      fakeQqWs.send(JSON.stringify({
        time: Math.floor(Date.now() / 1000),
        self_id: 10001,
        post_type: 'message',
        message_type: 'group',
        sub_type: 'normal',
        message_id: 7001,
        group_id: 556677,
        user_id: 223344,
        message: [{ type: 'text', data: { text: 'QQ群测试来信' } }],
        raw_message: 'QQ群测试来信',
        sender: { user_id: 223344, nickname: 'QQ群友' },
      }));

      const dualDeadline = Date.now() + 5000;
      while ((qqEvents.length === 0 || wxEvents.length === 0) && Date.now() < dualDeadline) {
        await new Promise((r) => setTimeout(r, 80));
      }
      assert.equal(qqEvents.length, 1, 'QQ 通道应收到 QQ 群消息');
      assert.equal(wxEvents.length >= 1, true, '微信通道应独立收到微信群消息');
      assert.equal(qqEvents[0].raw_message, 'QQ群测试来信');
      assert.equal(wxEvents[0].raw_message, '哈基米在微信吗');

      const [qqLogin, wxLogin] = await Promise.all([qqBot.getLoginInfo(), wxBot.getLoginInfo()]);
      assert.equal(String(qqLogin.user_id), '10001');
      assert.equal(qqLogin.nickname, 'QQ小猫');
      assert.equal(String(wxLogin.user_id), '990000001');
      assert.equal(wxLogin.nickname, '微信小猫双开');

      // 独立回复互不串通道
      const qqSendRes = await qqBot.sendGroupMessage(556677, text('回QQ群'));
      const wxSendRes = await wxBot.sendGroupMessage(wxEvents[0].group_id, text('回微信群'));
      assert.equal(qqSendRes?.message_id, 8801);
      assert.equal(qqOutboundActions.length, 1);
      assert.ok(wxSendRes?.message_id);

      // 断开 QQ 连接后，微信通道应依然保持在线不受影响
      fakeQqWs.close();
      const closeDeadline = Date.now() + 3000;
      while (qqBot.isConnected && Date.now() < closeDeadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(qqBot.isConnected, false);
      assert.equal(wxBot.isConnected, true, 'QQ 断线时微信并发通道必须保持在线');
    } finally {
      try { fakeQqWs.close(); } catch {}
      try { wxChildDual.kill(); } catch {}
      try { qqBot.close(); } catch {}
      try { wxBot.close(); } catch {}
      await new Promise((resolve) => dualServer.close(resolve));
    }

    console.log('PASS: Zero-dep Node WeChat native bridge reverse WS E2E + A1/A2/P0/P1/P2 + Dual QQ/WeChat regressions');

    const winUiaStaticSrc = fs.readFileSync(path.join(__dirname, '..', 'sidecars', 'wechat-bridge', 'win-uia.ps1'), 'utf8');
    assert.match(winUiaStaticSrc, /\$readEditValueFocused\s*=\s*\{/, 'win-uia.ps1 应包含聚焦回读辅助逻辑');
    assert.match(winUiaStaticSrc, /& \$submitWxInput \$false/, 'win-uia.ps1 文字发送应统一走 $submitWxInput 回读补回车兜底');
    assert.match(winUiaStaticSrc, /\$isExcludedHistoryOrSessionNode\s*=\s*\{/, 'win-uia.ps1 Read-WxAttachPreview 必须递归跳过嵌套的消息与会话列表子树');
    assert.match(winUiaStaticSrc, /\$nm\s*-eq\s*'消息'\s*-or\s*\$nm\s*-eq\s*'会话'/, 'win-uia.ps1 必须同时屏蔽消息历史与左侧会话列表的文件名误命中');
    assert.match(winUiaStaticSrc, /hasPreviewControl\s*=\s*\[bool\]\(\$acc\.hasPreviewControl\s*-or\s*\$previewFiles\.Count\s*-gt\s*0\)/, 'win-uia.ps1 提取到有效输入区附件文件名或附件栏时必须置位 hasPreviewControl');

    if (process.platform === 'win32') {
      const winUiaPath = path.join(__dirname, '..', 'sidecars', 'wechat-bridge', 'win-uia.ps1');
      const diagSampleChat = 'wxid_diag_secret_alpha99';
      const diagSampleAcc = 'wxid_self_owner_88';
      const expectedDiagHash = crypto.createHash('md5').update(diagSampleChat, 'utf8').digest('hex');

      const psDiagOut = execFileSync(
        'powershell.exe',
        [
          '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
          '-File', winUiaPath,
          '-Action', 'diagnose-chat',
          '-SampleChatId', diagSampleChat,
          '-AccountName', diagSampleAcc,
        ],
        { encoding: 'utf8', timeout: 15000, windowsHide: true },
      );
      const diagParsed = JSON.parse(psDiagOut.trim());
      assert.equal(diagParsed.ok, true);
      assert.equal(diagParsed.validChatId, true);
      assert.equal(diagParsed.expectedMsgAttachDir, expectedDiagHash);
      assert.equal(diagParsed.fallbackMode, 'msgattach-exact');
      assert.equal(psDiagOut.includes(diagSampleChat), false, '脱敏诊断输出绝不能暴露完整 chatId');
      assert.equal(psDiagOut.includes(diagSampleAcc), false, '脱敏诊断输出绝不能暴露完整 accountId');
      assert.match(String(diagParsed.wechatSupportedVersions || ''), /3\.7.*3\.9/);

      const psEmptyDiag = execFileSync(
        'powershell.exe',
        [
          '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
          '-File', winUiaPath,
          '-Action', 'diagnose-chat',
        ],
        { encoding: 'utf8', timeout: 15000, windowsHide: true },
      );
      const emptyParsed = JSON.parse(psEmptyDiag.trim());
      assert.equal(emptyParsed.ok, true);
      assert.equal(emptyParsed.validChatId, false);
      assert.equal(emptyParsed.expectedMsgAttachDir, '');
      assert.equal(emptyParsed.fallbackMode, 'text-placeholder');
      assert.ok(Array.isArray(emptyParsed.manualVerifySteps) && emptyParsed.manualVerifySteps.length >= 3);
      console.log('PASS: WeChat diagnose-chat sanitized hash verification');
    }
  } finally {
    try { child.kill(); } catch {}
    try { bot.close(); } catch {}
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
