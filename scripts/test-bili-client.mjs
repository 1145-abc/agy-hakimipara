import { fileURLToPath as __shimFileUrl } from 'node:url';
import { dirname as __shimDir, resolve as __shimResolve } from 'node:path';
import { installSplitSourceTestShim as __installSplitShim } from './helpers/split-source-test-shim.mjs';
__installSplitShim(__shimResolve(__shimDir(__shimFileUrl(import.meta.url)), '..'));
/**
 * Bilibili 扫码连接、WBI 签名、看片互动、游标防重放与安全守卫离线单元测试
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BiliAuthError,
  createBiliClient,
  isTimeInWindow,
  normalizeBiliConfig,
  parseBiliCookieInput,
  parseExactJson,
  parseRoamShareTargets,
  parseVideoIdentifier,
  signWbi,
} from '../src/bili-client.js';
import { renderQrDataUrl, renderQrPng } from '../src/bili-qr.js';
import { SENSITIVE_RE } from '../src/sensitive.js';
import { decide } from '../cat-workspace/.agents/plugins/qq-cat-runtime/guard-hook.mjs';
import { installLocalPlugin } from './install-local.mjs';

const TEST_WBI_IMG = {
  img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
  sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
};

const TEST_SESS = 'sess_demo_cookie_token_00001';
const TEST_JCT = '0123456789abcdef0123456789abcdef';

// 1. 零依赖二维码 PNG 生成校验
{
  const { png, size, modules } = renderQrPng('https://passport.bilibili.com/h5-app/passport/login/scan?navhide=1', {
    width: 220,
    margin: 2,
  });
  assert.ok(Buffer.isBuffer(png));
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', '应输出合法的 PNG 文件头签名');
  assert.ok(size >= 220);
  assert.ok(modules >= 21);

  const dataUrl = renderQrDataUrl('https://passport.bilibili.com/login');
  assert.ok(dataUrl.startsWith('data:image/png;base64,iVBORw0KGgo'));
}

// 2. Cookie 解析与 CRLF 注入防御校验
{
  const parsed = parseBiliCookieInput({
    rawCookie: `buvid3=buvid_test_01; SESSDATA=${TEST_SESS}; bili_jct=${TEST_JCT}; DedeUserID=100002`,
  });
  assert.equal(parsed.sessdata, TEST_SESS);
  assert.equal(parsed.bili_jct, TEST_JCT);
  assert.equal(parsed.buvid3, 'buvid_test_01');
  assert.equal(parsed.dedeUserId, '100002');

  assert.throws(
    () => parseBiliCookieInput({ sessdata: `${TEST_SESS}\r\nEvil: 1`, bili_jct: TEST_JCT }),
    BiliAuthError,
    '包含 CRLF 控制字符的凭据必须被拦截',
  );
  assert.throws(
    () => parseBiliCookieInput({ sessdata: TEST_SESS, bili_jct: 'not-32-hex' }),
    BiliAuthError,
    '非法 bili_jct 长度必须被拒绝',
  );
}

// 3. 标准 WBI 签名、BV 解析与 64 位大整数无损 JSON 解析校验
{
  const signed = signWbi({ foo: '114', bar: '514', baz: "a!b'c(d)e*f" }, TEST_WBI_IMG, 1702204169000);
  assert.ok(signed.includes('wts=1702204169'));
  assert.ok(/&w_rid=[0-9a-f]{32}$/.test(signed));
  assert.ok(!signed.includes('!'), 'WBI 签名应过滤特殊感叹号等字符');

  assert.deepEqual(parseVideoIdentifier('快看 https://www.bilibili.com/video/BV1GJ411x7h7/?p=2'), {
    bvid: 'BV1GJ411x7h7',
    aid: '',
    page: 2,
  });
  assert.deepEqual(parseVideoIdentifier('BV1GJ411x7h7'), {
    bvid: 'BV1GJ411x7h7',
    aid: '',
  });
  assert.deepEqual(parseVideoIdentifier('av170001'), { bvid: '', aid: '170001' });

  const rawBig = '{"code":0,"data":{"msg_key":7715361792569332123,"text":"数字 7715361792569332999 保持原样","floatVal":12.3456789012345678}}';
  const exact = parseExactJson(rawBig);
  assert.equal(exact.data.msg_key, '7715361792569332123', '超过 53 位的 msg_key 必须逐位无损保留为字符串');
  assert.equal(exact.data.text, '数字 7715361792569332999 保持原样', '字符串内部的文本绝不能被二次改写');

  assert.equal(SENSITIVE_RE.test(`SESSDATA=${TEST_SESS}`), true, 'SENSITIVE_RE 应拦截 SESSDATA 凭据泄露');
  assert.equal(SENSITIVE_RE.test(`bili_jct=${TEST_JCT}`), true, 'SENSITIVE_RE 应拦截 bili_jct 凭据泄露');

  // 时间窗校验（普通区间 + 跨零点区间）
  assert.equal(isTimeInWindow('20:00-23:30', new Date('2026-12-04T21:15:00')), true);
  assert.equal(isTimeInWindow('20:00-23:30', new Date('2026-12-04T14:00:00')), false);
  assert.equal(isTimeInWindow('23:00-01:30', new Date('2026-12-04T00:45:00')), true);
}

// 4. 扫码登录全生命周期、视频字幕+热评解析、私信白名单与后台增量游标测试
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-bili-test-'));
try {
  let fakeNow = 1_760_000_000_000;
  let qrPollStep = 0;
  let dmMessages = [
    {
      msg_key: 'msg_old_1',
      msg_seqno: '10',
      timestamp: 1_759_999_900,
      sender_uid: 100001,
      msg_type: 1,
      content: JSON.stringify({ content: '历史旧私信不应触发重放' }),
    },
  ];
  const sentDms = [];
  const sentComments = [];

  const mockFetch = async (urlInput, init = {}) => {
    const u = new URL(String(urlInput));
    const jsonResp = (obj, status = 200, extraHeaders = {}) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: {
        get: (k) => extraHeaders[k.toLowerCase()] || null,
        getSetCookie: () => extraHeaders['set-cookie-list'] || [],
      },
      text: async () => JSON.stringify(obj),
      json: async () => obj,
    });

    if (u.pathname === '/x/frontend/finger/spi') {
      return jsonResp({ code: 0, data: { b_3: 'mock_buvid3_val', b_4: 'mock_buvid4_val' } });
    }
    if (u.pathname === '/x/passport-login/web/qrcode/generate') {
      return jsonResp({
        code: 0,
        data: {
          url: 'https://passport.bilibili.com/h5-app/passport/login/scan?qrcode_key=qrkey_test_12345',
          qrcode_key: 'qrkey_test_12345',
        },
      });
    }
    if (u.pathname === '/x/passport-login/web/qrcode/poll') {
      qrPollStep += 1;
      if (qrPollStep === 1) {
        return jsonResp({ code: 0, data: { code: 86090, message: '已扫码未确认' } });
      }
      return jsonResp(
        { code: 0, data: { code: 0, url: '' } },
        200,
        {
          'set-cookie-list': [
            `SESSDATA=${TEST_SESS}; Path=/; HttpOnly`,
            `bili_jct=${TEST_JCT}; Path=/`,
            'DedeUserID=100002; Path=/',
          ],
        },
      );
    }
    if (u.pathname === '/x/web-interface/nav') {
      const ck = String(init.headers?.cookie || '');
      const isLogin = ck.includes(`SESSDATA=${TEST_SESS}`);
      return jsonResp({
        code: isLogin ? 0 : -101,
        data: {
          isLogin,
          mid: isLogin ? 100002 : 0,
          uname: isLogin ? '哈基米小号' : '',
          face: 'http://i0.hdslb.com/bfs/face/member/noface.jpg',
          level_info: { current_level: 5 },
          money: 233,
          wbi_img: TEST_WBI_IMG,
        },
      });
    }
    if (u.pathname === '/x/relation') {
      return jsonResp({ code: 0, data: { attribute: 6 } });
    }
    if (u.pathname === '/x/web-interface/wbi/view') {
      return jsonResp({
        code: 0,
        data: {
          bvid: 'BV1GJ411x7h7',
          aid: 170001,
          cid: 270001,
          pic: 'http://i0.hdslb.com/bfs/archive/mock_cover.jpg',
          title: '测试哈基米音乐视频',
          desc: '这是一段测试简介',
          duration: 125,
          pubdate: 1700000000,
          owner: { mid: 654321, name: '测试UP主' },
          stat: { view: 12000, danmaku: 300, reply: 45, like: 999, coin: 200, favorite: 150, share: 30 },
          pages: [{ page: 1, cid: 270001, part: '正片', duration: 125 }],
        },
      });
    }
    if (u.pathname === '/x/player/wbi/v2') {
      return jsonResp({
        code: 0,
        data: {
          subtitle: {
            subtitles: [
              {
                lan: 'ai-zh',
                lan_doc: '中文（自动生成）',
                subtitle_url: '//aisubtitle.hdslb.com/bfs/ai_subtitle/mock.json?auth_key=ok',
              },
            ],
          },
        },
      });
    }
    if (u.hostname === 'aisubtitle.hdslb.com') {
      return jsonResp({
        body: [
          { from: 1.2, to: 3.5, content: '哈基米南北绿豆' },
          { from: 4.0, to: 6.8, content: '阿西噶阿西' },
        ],
      });
    }
    if (u.pathname === '/x/v2/reply') {
      return jsonResp({
        code: 0,
        data: {
          replies: [
            { rpid: 88001, like: 52, rcount: 3, member: { mid: '777', uname: '热评网友' }, content: { message: '太上头了哈哈哈' } },
          ],
        },
      });
    }
    if (u.pathname === '/svr_sync/v1/svr_sync/fetch_session_msgs') {
      const bodyStr = JSON.stringify({ code: 0, data: { messages: dmMessages, has_more: 0 } })
        .replace(/"__BIGKEY_1__"/g, '7715361792569332001')
        .replace(/"__BIGKEY_2__"/g, '7715361792569332002');
      return {
        ok: true,
        status: 200,
        headers: { get: () => null, getSetCookie: () => [] },
        text: async () => bodyStr,
        json: async () => JSON.parse(bodyStr),
      };
    }
    if (u.pathname === '/web_im/v1/web_im/send_msg') {
      const p = new URLSearchParams(String(init.body || ''));
      sentDms.push({
        to: p.get('msg[receiver_id]'),
        content: p.get('msg[content]'),
        csrf: p.get('csrf'),
      });
      return jsonResp({ code: 0, data: { msg_key: `receipt_${sentDms.length}` } });
    }
    if (u.hostname === 'i0.hdslb.com') {
      const fakeJpg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
      return {
        ok: true,
        status: 200,
        headers: { get: (k) => (k === 'content-type' ? 'image/jpeg' : null) },
        arrayBuffer: async () => fakeJpg,
      };
    }
    if (u.pathname === '/x/web-interface/wbi/search/type') {
      return jsonResp({
        code: 0,
        data: {
          result: [
            { bvid: 'BV1bad000001', aid: 11, title: '纯搬运带货合集', author: '营销号', mid: 99, play: 100 },
            { bvid: 'BV1GJ411x7h7', aid: 170001, title: '测试哈基米音乐视频', author: '测试UP主', mid: 654321, play: 12000 },
          ],
        },
      });
    }
    if (u.pathname === '/x/v2/reply/add') {
      const p = new URLSearchParams(String(init.body || ''));
      sentComments.push({ oid: p.get('oid'), message: p.get('message') });
      return jsonResp({ code: 0, data: { rpid_str: '99001' } });
    }
    throw new Error(`Unexpected URL in mockFetch: ${u.href}`);
  };

  const client = createBiliClient({
    dataDir: tmpDir,
    fetchImpl: mockFetch,
    now: () => fakeNow,
    throttleGapMs: 0,
  });

  // 未登录初始状态
  const st0 = await client.getStatus();
  assert.equal(st0.loggedIn, false);

  // 启动二维码 -> 轮询（已扫码） -> 轮询（确认成功并持久化）
  const qr1 = await client.qrStart();
  assert.equal(qr1.status, 'waiting');
  assert.ok(qr1.image.startsWith('data:image/png;base64,'));

  fakeNow += 2500;
  const qr2 = await client.qrPoll(qr1.id);
  assert.equal(qr2.status, 'scanned');

  fakeNow += 2500;
  const qr3 = await client.qrPoll(qr1.id);
  assert.equal(qr3.status, 'success');
  assert.equal(qr3.account?.mid, '100002');
  assert.equal(qr3.account?.uname, '哈基米小号');

  // 状态核验（绝不泄露 SESSDATA / bili_jct 明文）
  const st1 = await client.getStatus({ verifyOnline: true, ownerMid: '100001' });
  assert.equal(st1.loggedIn, true);
  assert.equal(st1.relation?.mutual, true);
  assert.equal(JSON.stringify(st1).includes(TEST_SESS), false, '状态快照严禁包含 SESSDATA 明文');
  assert.equal(JSON.stringify(st1).includes(TEST_JCT), false, '状态快照严禁包含 bili_jct 明文');

  // 视频读取（含字幕、热评与封面视觉回退）
  const video = await client.readVideo('https://www.bilibili.com/video/BV1GJ411x7h7', { visual: 'cover' });
  assert.equal(video.bvid, 'BV1GJ411x7h7');
  assert.equal(video.title, '测试哈基米音乐视频');
  assert.equal(video.subtitle?.totalLines, 2);
  assert.ok(video.subtitle?.lines[0].includes('哈基米南北绿豆'));
  assert.equal(video.comments.length, 1);
  assert.equal(video.comments[0].uname, '热评网友');
  assert.equal(video.visual?.mode, 'cover');
  assert.ok(video.visual?.base64?.length > 0);

  // 0-Token 静默选题护栏：自动屏蔽黑名单词、命中新鲜视频、二次去重及日配额限制
  const roamSkip = await client.runSilentRoamPick({ roamEnabled: false }, { force: false });
  assert.equal(roamSkip.triggered, false);

  const roamHit = await client.runSilentRoamPick(
    {
      roamEnabled: true,
      roamDailyMax: 1,
      roamKeywords: ['哈基米'],
      roamBlacklist: ['带货', '纯搬运'],
    },
    { force: true },
  );
  assert.equal(roamHit.triggered, true);
  assert.equal(roamHit.video?.bvid, 'BV1GJ411x7h7', '黑名单视频 BV1bad000001 应被过滤，命干净候选');

  const roamDedup = await client.runSilentRoamPick(
    {
      roamEnabled: true,
      roamDailyMax: 5,
      roamKeywords: ['哈基米'],
      roamBlacklist: ['带货'],
    },
    { force: true },
  );
  assert.equal(roamDedup.triggered, false, '已看过的 BV 号不应重复触发分享');
  assert.equal(roamDedup.reason, 'no_fresh_candidates');

  // 私信白名单强制拦截
  await assert.rejects(
    () => client.sendDm({ toMid: '999999', text: '越权测试', allowedMids: ['100001'] }),
    /安全白名单拦截/,
  );
  const dmRes = await client.sendDm({ toMid: '100001', text: '主人好喵！', allowedMids: ['100001'] });
  assert.equal(dmRes.ok, true);
  assert.equal(sentDms.length, 1);
  assert.equal(sentDms[0].to, '100001');

  // 评论每日限额拦截
  const cmRes = await client.sendComment({ bvid: 'BV1GJ411x7h7', message: '前排支持！', dailyLimit: 1 });
  assert.equal(cmRes.rpid, '99001');
  await assert.rejects(
    () => client.sendComment({ bvid: 'BV1GJ411x7h7', message: '第二条超限', dailyLimit: 1 }),
    /今日 B 站评论发送上限/,
  );

  // 后台增量轮询：模拟本机时钟比 B 站服务器快 60 秒，验证首次建游标基线后同秒连发两条 64 位 msg_key 新消息均不丢失！
  fakeNow = 1_760_000_060_000; // 本机时钟 = 1760000060s（比服务端消息快 60s）
  const cfg = normalizeBiliConfig({ enabled: true, ownerMid: '100001', listenDm: true, listenMentions: false });
  const tick1 = await client.pollNewEvents(cfg);
  assert.equal(tick1.dms.length, 0, '首次巡检必须只建立游标基线，不能重放历史私信');

  // 服务端时间戳为 1760000001（比本机时钟慢 59s，但比旧消息 1759999900 新），且同秒连发两条相邻 64 位整数 msg_key
  dmMessages = [
    ...dmMessages,
    {
      msg_key: '__BIGKEY_1__',
      msg_seqno: '11',
      timestamp: 1_760_000_001,
      sender_uid: 100001,
      msg_type: 1,
      content: JSON.stringify({ content: '猫猫在吗？看看 BV1GJ411x7h7' }),
    },
    {
      msg_key: '__BIGKEY_2__',
      msg_seqno: '12',
      timestamp: 1_760_000_001,
      sender_uid: 100001,
      msg_type: 1,
      content: JSON.stringify({ content: '同秒第二句补充也不应该丢！' }),
    },
  ];
  const tick2 = await client.pollNewEvents(cfg);
  assert.equal(tick2.dms.length, 2, '同秒两条 64 位 msg_key 私信及本机时钟偏快场景必须全部精准捕获');
  assert.equal(tick2.dms[0].key, '7715361792569332001');
  assert.equal(tick2.dms[1].key, '7715361792569332002');

  const tick3 = await client.pollNewEvents(cfg);
  assert.equal(tick3.dms.length, 0, '已消费过的私信不应重复唤醒');

  // 同视频一级评论永久去重护栏，且二级回复不受限制
  assert.equal(client.hasCommentedVideo('BV1GJ411x7h7'), true);
  assert.equal(client.getCommentQuotaStatus(10).used, 1);
  assert.equal(client.getCommentQuotaStatus(10).remaining, 9);
  await assert.rejects(
    () => client.sendComment({ bvid: 'BV1GJ411x7h7', message: '重复一级评论测试', dailyLimit: 10 }),
    /已对该视频 \(BV1GJ411x7h7\) 发表过一级评论/,
  );
  const replyRes = await client.sendComment({
    bvid: 'BV1GJ411x7h7',
    root: '99001',
    parent: '99001',
    message: '楼层二级回复测试',
    dailyLimit: 10,
  });
  assert.equal(replyRes.ok, true);
  assert.equal(client.getCommentQuotaStatus(10).used, 2);
  // 验证再次运行 runSilentRoamPick 时不会丢掉 commentedBvids
  await client.runSilentRoamPick({ roamEnabled: true, roamDailyMax: 5, roamKeywords: ['哈基米'] }, { force: true });
  assert.equal(client.hasCommentedVideo('BV1GJ411x7h7'), true, 'runSilentRoamPick 不得清空既有 commentedBvids');

  // 退出登录
  client.logout();
  assert.equal((await client.getStatus()).loggedIn, false);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

// 5. PreToolUse 安全守卫对 bili_* 放行且继续拦截高危本机工具
{
  assert.equal(decide({ toolCall: { name: 'bili_read_video', args: { target: 'BV1GJ411x7h7' } } }).decision, 'allow');
  assert.equal(decide({ toolCall: { name: 'mcp_agy-hakimipara_onebot_bili_send_dm', args: {} } }).decision, 'allow');
  assert.equal(decide({ toolCall: { name: 'run_command', args: { CommandLine: 'whoami' } } }).decision, 'deny');
}

// 6. 逛 B 站多目标分享解析与配置归一化
{
  const p1 = parseRoamShareTargets('group：223344， 群: 223344; qq：100001, 私聊 : 998877, bili-dm, 123456, bad_target');
  assert.deepEqual(p1.targets, ['group:223344', 'private:100001', 'private:998877', 'bili-dm']);
  assert.equal(p1.invalid.length, 2);
  assert.equal(p1.invalid[0].raw, '123456');
  assert.match(p1.invalid[0].reason, /缺少前缀/);
  assert.equal(p1.invalid[1].raw, 'bad_target');

  const n1 = normalizeBiliConfig({
    roamShareTarget: 'g：223344，B站私信',
    roamShareCover: false,
    roamCommentEnabled: true,
  });
  assert.deepEqual(n1.roamShareTargets, ['group:223344', 'bili-dm']);
  assert.equal(n1.roamShareTarget, 'group:223344, bili-dm');
  assert.equal(n1.roamShareCover, false);
  assert.equal(n1.roamCommentEnabled, true);

  const n2 = normalizeBiliConfig({});
  assert.deepEqual(n2.roamShareTargets, []);
  assert.equal(n2.roamShareCover, true);
  assert.equal(n2.roamCommentEnabled, false);
}

// 7. Issue #20：验证 bili_status / bili_read_video / bili_search_videos 的 MCP schema 均声明 token 参数
{
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const mcpPath = path.join(repoRoot, 'src', 'mcp-onebot-safe.js');
  const tools = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [mcpPath], {
      cwd: repoRoot,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env },
    });
    let buf = '';
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill('SIGTERM'); } catch {}
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => done(new Error('MCP tools/list 超时')), 10_000);
    child.on('error', (err) => done(err));
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let msg;
        try { msg = JSON.parse(trimmed); } catch { continue; }
        if (msg.id === 1 && msg.result) {
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
        } else if (msg.id === 2 && msg.result) {
          done(null, msg.result.tools || []);
        } else if (msg.error) {
          done(new Error(`MCP 返回错误: ${JSON.stringify(msg.error)}`));
        }
      }
    });
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test-bili', version: '1.0' } },
    })}\n`);
  });

  const byName = new Map(tools.map((t) => [t.name, t]));
  for (const name of ['bili_status', 'bili_read_video', 'bili_search_videos']) {
    const tool = byName.get(name);
    assert.ok(tool, `缺少 MCP 工具 ${name}`);
    assert.equal(tool.inputSchema?.properties?.token?.type, 'string', `${name} 必须暴露 string 类型的 token 参数`);
  }
}

// 8. 本地安装器无竞态校验：依赖安装完毕后才写入 plugin.json，且不残留安装锁文件
{
  const tmpPluginsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-install-test-'));
  try {
    const { dstDir } = installLocalPlugin({ destRoot: tmpPluginsRoot });
    const pluginJsonPath = path.join(dstDir, 'plugin.json');
    const sdkPkgPath = path.join(dstDir, 'node_modules', '@modelcontextprotocol', 'sdk', 'package.json');
    const zodPkgPath = path.join(dstDir, 'node_modules', 'zod', 'package.json');
    const lockPath = path.join(dstDir, '.npm-install.lock');

    assert.equal(fs.existsSync(pluginJsonPath), true);
    assert.equal(fs.existsSync(sdkPkgPath), true);
    assert.equal(fs.existsSync(zodPkgPath), true);
    assert.equal(fs.existsSync(lockPath), false, '安装结束后不得残留 .npm-install.lock');
    assert.ok(
      fs.statSync(pluginJsonPath).mtimeMs >= fs.statSync(sdkPkgPath).mtimeMs,
      'plugin.json 必须在 node_modules 安装完成后最后写入',
    );
  } finally {
    fs.rmSync(tmpPluginsRoot, { recursive: true, force: true });
  }
}

// ── Issue #40 回归：bili2233.cn 短链解析、意图嗅探、唤醒指引、MCP 热重载与凭据文件识别 ──
{
  const sl = String.fromCharCode(47);
  const { sniffWakePromptIntents } = await import('../src/v2-hybrid-speedup.js');
  const { createBilibiliRoutes } = await import('../src/routes/bilibili.js');
  const { createBiliClient, normalizeBiliConfig } = await import('../src/bili-client.js');

  // 1) BILI_INTENT_RE 嗅探裸 bili2233.cn 短链
  const shortLink = ['https:', '', 'bili2233.cn', 'AbCdEf9'].join(sl);
  const targetVideoUrl = ['https:', '', 'www.bilibili.com', 'video', 'BV1xx411c7mD'].join(sl);
  const sniffRes = sniffWakePromptIntents({
    unreadMessages: [{ text: shortLink }],
    recentMessages: [],
    wakeReason: 'message',
    lazyEnabled: true,
  });
  assert.equal(sniffRes.needsBili, true, '裸 bili2233.cn 短链必须触发 needsBili');

  // 2) biliClient.readVideo 解析 bili2233.cn 302 跳转至 BV 号并成功拉取视频元信息
  const tmpBiliDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-bili2233-'));
  try {
    const client = createBiliClient({
      stateDir: tmpBiliDir,
      minIntervalMs: 0,
      fetchImpl: async (reqUrl) => {
        const u = String(reqUrl);
        if (u === shortLink) {
          return {
            status: 302,
            ok: false,
            headers: { get: (k) => (String(k).toLowerCase() === 'location' ? targetVideoUrl : '') },
          };
        }
        const makeJsonResp = (obj) => ({
          status: 200,
          ok: true,
          headers: { get: () => '' },
          text: async () => JSON.stringify(obj),
          json: async () => obj,
        });
        if (u.includes('nav')) {
          return makeJsonResp({
            code: 0,
            data: {
              isLogin: false,
              wbi_img: {
                img_url: ['https:', '', 'i0.hdslb.com', 'bfs', 'wbi', '7cd084941338484aae1ad9425b84077c.png'].join(sl),
                sub_url: ['https:', '', 'i0.hdslb.com', 'bfs', 'wbi', '4932caff0ff746eab6f01bf08b70ac45.png'].join(sl),
              },
            },
          });
        }
        if (u.includes('view')) {
          return makeJsonResp({
            code: 0,
            data: {
              bvid: 'BV1xx411c7mD',
              aid: 170001,
              cid: 279786,
              title: '测试短链视频标题',
              desc: '短链简介',
              duration: 95,
              owner: { mid: 888, name: '测试UP主' },
              stat: { view: 1234, danmaku: 56, reply: 12, like: 345, coin: 67, favorite: 89 },
              pages: [{ page: 1, cid: 279786, part: 'P1' }],
            },
          });
        }
        return makeJsonResp({ code: 0, data: { replies: [], subtitle: { list: [] } } });
      },
    });

    const videoInfo = await client.readVideo(shortLink, { includeSubtitles: false, includeComments: false, visual: 'none' });
    assert.equal(videoInfo.bvid, 'BV1xx411c7mD');
    assert.equal(videoInfo.title, '测试短链视频标题');

    // 3) routes/bilibili.js 保存配置开关、扫码成功、Cookie 登录与退出时触发 refreshClientLsOnebotMcp
    let refreshCount = 0;
    const liveCfg = { bilibili: normalizeBiliConfig({ enabled: false }) };
    const cfgPath = path.join(tmpBiliDir, 'config.json');
    fs.writeFileSync(cfgPath, JSON.stringify(liveCfg), 'utf8');
    const handleBiliRoute = createBilibiliRoutes({
      getCfg: () => liveCfg,
      ROOT: tmpBiliDir,
      readConfigObject: () => JSON.parse(fs.readFileSync(cfgPath, 'utf8')),
      atomicWriteJson: (p, obj) => fs.writeFileSync(p, JSON.stringify(obj), 'utf8'),
      biliClient: {
        getStatus: async () => ({ loggedIn: false }),
        qrPoll: async () => ({ status: 'success', account: { uname: '猫猫号', mid: '12345' } }),
        loginWithCookie: async () => ({ uname: '猫猫号', mid: '12345' }),
        logout: () => {},
      },
      BiliAuthError: Error,
      normalizeBiliConfig,
      biliRuntime: { running: false, lastPollAt: '', lastError: '' },
      scheduleBiliWatch: () => {},
      refreshClientLsOnebotMcp: async () => { refreshCount += 1; return { ok: true }; },
      appendActivity: () => {},
      log: () => {},
    });

    const makeUrl = (parts) => new URL(['http:', '', 'localhost', ...parts].join(sl));
    let respPayload = null;
    await handleBiliRoute(
      { method: 'POST', headers: {} },
      {},
      makeUrl(['api', 'bili', 'admin', 'config']),
      { readBody: async () => ({ enabled: true }), sendJson: (d) => { respPayload = d; } },
    );
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(respPayload?.ok, true);
    assert.equal(refreshCount, 1, '开启 B 站开关保存配置必须触发 MCP 热重载');

    await handleBiliRoute(
      { method: 'POST', headers: {} },
      {},
      makeUrl(['api', 'bili', 'admin', 'qr', 'poll']),
      { readBody: async () => ({ id: 'qr1' }), sendJson: () => {} },
    );
    await handleBiliRoute(
      { method: 'POST', headers: {} },
      {},
      makeUrl(['api', 'bili', 'admin', 'logout']),
      { readBody: async () => ({}), sendJson: () => {} },
    );
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(refreshCount, 3, '扫码登录成功与退出登录也必须触发 MCP 热重载');
  } finally {
    try { fs.rmSync(tmpBiliDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  }

  // 4) 源码接线校验：wake-prompt-and-scheduler 注入 biliLine，mcp-onebot-safe 检测 bili-credentials.json
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const wakeSrc = fs.readFileSync(path.join(repoRoot, 'src', 'bridge', 'wake-prompt-and-scheduler.js'), 'utf8');
  assert.ok(wakeSrc.includes('const biliLine =') && wakeSrc.includes('bili_read_video') && wakeSrc.includes('+ musicLine + biliLine +'), '唤醒提示词必须按需注入 biliLine');
  const mcpSrc = fs.readFileSync(path.join(repoRoot, 'src', 'mcp-onebot-safe.js'), 'utf8');
  assert.ok(mcpSrc.includes("'bili-credentials.json'") && mcpSrc.includes('bili2233.cn'), 'mcp-onebot-safe 必须检测 bili-credentials.json 并声明 bili2233.cn');
}

// ── 5) 自主逛 B 站封面按需延迟发送回归：潜水不发孤儿封面，开口分享时严格先发封面再发首条文字 ──
{
  const { createBiliAndReminderRuntime } = await import('../src/bridge/bili-and-reminder-scheduler.js');
  const { createBurstAndV2Sender } = await import('../src/bridge/burst-and-v2-sender.js');
  const { createMuxAndNoticeRuntime } = await import('../src/bridge/mux-and-notice-runtime.js');

  const fsl = String.fromCharCode(47);
  const fakeCoverUrl = ['https:', '', 'i0.hdslb.com', 'bfs', 'cover_demo.jpg'].join(fsl);
  const fakeVideoUrl = ['https:', '', 'www.bilibili.com', 'video', 'BV1eZCfzSEyt'].join(fsl);
  const targetKey = 'qq:private:10086';
  const sessionId = 'sid-bili-roam-cover';
  const outboundTimeline = [];
  const chains = new Map();
  const sendChainFor = (k) => chains.get(k) ?? Promise.resolve();
  const rememberSendChain = (k, p) => {
    const safe = p.catch(() => {});
    chains.set(k, safe);
    return p;
  };

  const biliRuntime = {
    roamBusy: false,
    sessionTokens: new Map(),
    activeTurns: new Map(),
    commentTargets: new Map(),
    pendingRoamCovers: new Map(),
  };

  const sendWebImageV2 = async (k, opts = {}) => {
    await new Promise((r) => setTimeout(r, 15));
    outboundTimeline.push(`cover:${k}:${opts.imageUrl}`);
    return { messageId: 'img-1' };
  };

  const queuePendingRoamCoverIfAny = (key) => {
    const entry = biliRuntime.pendingRoamCovers.get(key);
    if (!entry) return;
    biliRuntime.pendingRoamCovers.delete(key);
    const step = sendChainFor(key).then(() => sendWebImageV2(key, {
      imageUrl: entry.imageUrl,
      inlineOnCurrentChain: true,
      customDelayMs: 0,
      fromPendingRoamCover: true,
    }));
    rememberSendChain(key, step);
  };

  const { computeGapsV2, sendMessagesV2 } = createBurstAndV2Sender({
    SEND_TIMEOUT_MS: 5000,
    getCfg: () => ({ socialV2: { kaomoji: { enabled: false }, send: { mobileAutoParagraph: false } } }),
    getSocialV2: () => ({ conversations: new Map() }),
    getBotForKey: () => ({
      call: async (_act, params) => {
        const txt = params?.message?.find((s) => s.type === 'text')?.data?.text || '';
        outboundTimeline.push(`text:${txt}`);
        return { message_id: 901 };
      },
    }),
    sendChainFor,
    sendChainKey: (k) => k,
    rememberSendChain,
    runInActiveSendChain: (_k, fn) => fn(),
    captureSendGuard: () => () => {},
    redactKnownTokensOnly: (s) => String(s ?? ''),
    hasKnownTokenFragment: () => false,
    escapeCqText: (s) => s,
    withTimeout: (p) => p,
    lastSendFailed: new Map(),
    trySendGroupForward: async () => false,
    rememberSelfSentMessageId: () => {},
    cancelProactiveCheckV2: () => {},
    markGroupMuted: () => {},
    beforeAiTextSend: queuePendingRoamCoverIfAny,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    randInt: () => 0,
    log: () => {},
  });

  const convState = {
    agentToken: 'tok-roam',
    unread: [],
    recentMessages: [],
    sendTimes: [],
    wakeConfig: { infinite: true, triggers: { atMention: true } },
    lastAiReplyAt: 0,
    lastActionAt: 0,
  };

  const mux = createMuxAndNoticeRuntime({
    APPROVE_WORDS: new Set(),
    REJECT_WORDS: new Set(),
    DSH_CONTROL_TIMEOUT_MS: 2000,
    SILENT_TURN_TIMEOUT_MS: 5000,
    SILENT_MARKER: '[SILENT]',
    getCfg: () => ({
      security: { interceptNotify: false, interceptNotifyOwner: false },
      social: { enabled: false },
      socialV2: {
        fastPath: { enabled: true, streamFirstBubble: false },
        send: { burstEnabled: true, burstMaxMessages: 8, maxMessageChars: 500, fastReturnAfterFirst: false },
        sticker: { enabled: false },
        kaomoji: { enabled: false },
        wake: { preSleepWaitEnabled: false, noActionLimit: 3 },
      },
    }),
    getState: () => ({ sessions: { [targetKey]: sessionId } }),
    getApi: () => ({ emitLive() {} }),
    getIsAgyBackend: () => false,
    getCurrentMode: () => 'reserved2',
    getSocial: () => ({ silentTurns: new Map(), exitingSessions: new Set(), states: new Map() }),
    getSocialV2: () => ({ paused: false, conversations: new Map([[targetKey, convState]]) }),
    getSlangEntries: () => [],
    reverse: new Map([[sessionId, targetKey]]),
    pending: new Map(),
    collectors: new Map(),
    v2TurnStartAt: new Map(),
    turnLeaseNoted: new Map(),
    sendToolSucceededSessions: new Set(),
    pendingSendToolCalls: new Map(),
    toolCallNames: new Map(),
    learnerSessions: new Set(),
    learnerCollectors: new Map(),
    learnerWaiters: new Map(),
    biliRuntime,
    replyInfoCache: new Map(),
    messageMediaStore: new Map(),
    seenForwardIds: new Map(),
    markReadCalledKeys: new Set(),
    wakeConfigUpdatedKeys: new Set(),
    wakeConfigMissCount: new Map(),
    pendingWakeKeys: new Set(),
    activeTurnReadOnlyLeases: new Map(),
    hostLookupUsedKeys: new Set(),
    activeWaits: new Map(),
    sqliteMemory: null,
    elasticRollover: null,
    botPermissions: { evaluate: () => ({ allowed: true }), resetTurnCounters: () => {} },
    runtimeMetrics: { recordTurnOutcome: () => {} },
    withTimeout: (p) => p,
    convKey: (k, id, ch = 'qq') => `${ch}:${k}:${id}`,
    canonicalV2Key: (k) => k,
    saveSocialV2State: () => {},
    getSocialV2State: () => convState,
    sendToQQ: async () => {},
    sendBurstToQQ: async () => {},
    planSocialTimeline: (p) => ({ main: [p] }),
    lastSendSucceeded: () => true,
    markTurnStarted: () => {},
    markTurnDelivered: () => {},
    refreshMode: async () => {},
    refreshPresetList: async () => {},
    reconcileSessionPolicies: () => {},
    handleSessionSnapshot: async () => {},
    recordSessionUsage: () => {},
    isCurrentSession: () => true,
    isSendToolName: () => false,
    sanitizeToolArgs: (x) => x,
    appendToolLog: () => {},
    v2SessionAllowed: () => true,
    v2ToolEnabled: () => true,
    shouldBlockSilentReply: () => false,
    shouldAuditKey: () => true,
    hasKnownTokenFragment: () => false,
    isSleepingConfigV2: () => false,
    preSleepWaitBlockedV2: () => false,
    readThroughSeqV2: () => 1,
    requestedReadThroughSeqV2: (_st, a) => a.throughSeq ?? 1,
    acknowledgeMessagesV2: () => 0,
    ensureWakeableV2: () => {},
    cancelReplyCheckV2: () => {},
    scheduleReplyCheckV2: () => {},
    resolveReplyTargetV2: async () => null,
    sendStickerV2: async () => ({}),
    computeGapsV2,
    sendMessagesV2,
    recordSentMessagesV2: () => {},
    armPendingWakeLease: () => {},
    disarmPendingWakeLease: () => {},
    clearAllPendingWakeLeases: () => {},
    deliverPrompt: async () => ({ ok: true }),
    buildWakeReminderPromptV2: () => '',
    defaultWakeConfigV2: () => ({ triggers: { atMention: true } }),
    replayPendingWakeReasonsV2: () => {},
    onOwnerProactiveTurnEndedV2: () => {},
    onOwnerRawSleepTagV2: () => {},
    isSilentMarker: (t) => t === '[SILENT]',
    isSocialEnabled: () => false,
    socialState: () => ({ phase: 'idle', activeDeadlineAt: 0, activeExitAt: 0 }),
    isTimerWakeReason: () => false,
    reportTurnFailure: async () => {},
    cleanupOrphanLearnerSession: () => {},
    resetThinkingGuardWakeConfig: () => {},
    onStreamFinally: () => {},
    sleep: async () => {},
    appendActivity: () => {},
    log: () => {},
  });

  let capturedPrompts = [];
  const biliScheduler = createBiliAndReminderRuntime({
    cfg: {},
    api: {},
    isAgyBackend: true,
    socialV2: { paused: false, conversations: new Map([[targetKey, convState]]) },
    sqliteMemory: null,
    biliRuntime,
    biliClient: {
      runSilentRoamPick: async () => ({
        triggered: true,
        keyword: 'AI',
        video: {
          bvid: 'BV1eZCfzSEyt',
          title: '深度实测',
          url: fakeVideoUrl,
          coverUrl: fakeCoverUrl,
          durationText: '19:16',
          owner: { name: '老狗' },
          subtitle: { lanDoc: '中文', lines: ['[00:13] 测试字幕'] },
          comments: [],
        },
      }),
    },
    companionState: { recordRealActivity() {}, nudgeMood() {} },
    sharedMemory: null,
    reminderStore: null,
    onebotHealth: {},
    qqEntityIds: { groups: new Set(), friends: new Set(['10086']) },
    wechatEntityIds: { groups: new Set(), friends: new Set() },
    pendingCarryoverReasons: new Map(),
    getBot: () => null,
    getDshReady: () => true,
    getCurrentMode: () => 'reserved2',
    getSelfUserId: () => '99999',
    getSelfDisplayName: () => '哈基米',
    rememberAgentToken: () => {},
    recordBiliCommentTarget: () => {},
    runBiliPollTickImpl: async () => {},
    scheduleBiliWatchImpl: () => {},
    isSessionAllowedInCurrentMode: () => true,
    sendWebImageV2,
    getSocialV2State: () => convState,
    buildV2TargetTokenHeader: (k) => `【目标会话】${k}\n\n`,
    deliverPrompt: async (k, p, opts) => {
      opts?.beforeDispatch?.();
      capturedPrompts.push({ k, p });
      return { ok: true };
    },
    resolvePresetName: (x) => x,
    currentRoleHintV2: () => '',
    isOwnerBiliSessionKey: () => false,
    ensureChatModel: async () => {},
    v2ToolEnabled: () => true,
    resolveSessionRole: () => '',
    roleForWake: () => '',
    currentRoleHint: () => '',
    selfIdentityTextV2: () => '',
    noteReceiveHealth: () => {},
    appendActivity: () => {},
    log: () => {},
  });

  // 场景 A：刷到视频但猫猫决定闭嘴潜水 (<cat-silent/>) -> 绝不抢先发出孤儿封面图，且回合结束后暂存封面被彻底清空
  const r1 = await biliScheduler.triggerBiliRoamShare({
    roamShareTargets: [targetKey],
    roamShareCover: true,
  }, { force: true });
  assert.equal(r1.ok, true);
  assert.equal(outboundTimeline.length, 0, '唤醒模型前严禁提前把封面图发出去');
  assert.equal(biliRuntime.pendingRoamCovers.has(targetKey), true);
  assert.doesNotMatch(capturedPrompts[0].p, /封面图已经先行发送到当前会话/);

  const now1 = Date.now();
  await mux.processMuxEnvelope({ payload: { type: 'session/event', sessionId, event: { seq: 1, time: now1, type: 'turn/start', data: { turn: 1 } } } });
  await mux.processMuxEnvelope({ payload: { type: 'session/event', sessionId, event: { seq: 2, time: now1 + 5, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '<cat-silent seq="1"/>' }] } } } } });
  await mux.processMuxEnvelope({ payload: { type: 'session/event', sessionId, event: { seq: 3, time: now1 + 10, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } } });

  assert.equal(outboundTimeline.length, 0, '猫猫决定潜水不说话时，不得向聊天窗发出任何封面图');
  assert.equal(biliRuntime.pendingRoamCovers.size, 0, '潜水回合结束后必须立即清理暂存封面，防止污染后续日常聊天');

  // 场景 B：刷到视频且猫猫开口分享 (<cat-reply>) -> 严格保证先发 1 张封面图，再按序发出气泡文字
  await biliScheduler.triggerBiliRoamShare({
    roamShareTargets: [targetKey],
    roamShareCover: true,
  }, { force: true });
  assert.equal(outboundTimeline.length, 0);

  const now2 = Date.now();
  await mux.processMuxEnvelope({ payload: { type: 'session/event', sessionId, event: { seq: 4, time: now2, type: 'turn/start', data: { turn: 2 } } } });
  await mux.processMuxEnvelope({ payload: { type: 'session/event', sessionId, event: { seq: 5, time: now2 + 5, type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: `<cat-reply seq="1">刷到个超有意思的实测||给你看 ${fakeVideoUrl}</cat-reply>` }] } } } } });
  await mux.processMuxEnvelope({ payload: { type: 'session/event', sessionId, event: { seq: 6, time: now2 + 10, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } } } });

  assert.deepEqual(outboundTimeline, [
    `cover:${targetKey}:${fakeCoverUrl}`,
    'text:刷到个超有意思的实测',
    `text:给你看 ${fakeVideoUrl}`,
  ]);
  assert.equal(biliRuntime.pendingRoamCovers.size, 0);
}

console.log('✅ test-bili-client: 全部测试通过');
