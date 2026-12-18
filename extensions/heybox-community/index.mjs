import { HeyboxCommunityClient, getActivePendingQr, resolveSandboxStateFile } from './heybox-core.mjs';

const client = new HeyboxCommunityClient();
const publicCommandCooldown = new Map(); // sessionKey -> lastAt

function parseWords(raw) {
  return String(raw || '')
    .split(/[,，、\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export default {
  id: 'heybox-community',
  name: '小黑盒社区 · 逛贴、游戏库与记忆联动',
  version: '1.1.0',
  description: '自包含小黑盒（Heybox）社区热插拔扩展：按内容喜好与屏蔽词刷帖、解析正文热评、查游戏库、绑定主人 ID、0-Token 记忆沉淀与默认关闭的受控点赞/评论/发帖能力。',
  module: 'channels',
  capsuleId: 'heybox-community',
  capsuleLabel: '小黑盒社区',
  settings: [
    {
      key: 'heyboxCookie',
      label: '小黑盒 Cookie（可选）',
      type: 'password',
      secret: true,
      default: '',
      description: '日常使用直接点下方「① 生成扫码页」免抓包登录；仅需发评论/发帖时在此粘贴含 x_xhh_tokenid 的浏览器 Cookie（自动加密脱敏）。',
    },
    { key: 'ownerHeyboxId', label: '主人小黑盒 ID', type: 'text', default: '', description: '填你自己的小黑盒数字 ID，用于识别主人帖子' },
    { key: 'ownerName', label: '对主人的称呼', type: 'text', default: '主人', description: '汇报与互动时对主人的称呼' },
    { key: 'focusKeywords', label: '内容喜好关键词', type: 'text', default: 'Steam史低, 独立游戏', description: '逗号分隔，逛贴时优先挑这些内容' },
    { key: 'blockKeywords', label: '屏蔽黑名单', type: 'text', default: '引战, 节奏, 广告, 标题党', description: '逗号分隔，命中这些词的帖子自动跳过' },
    { key: 'syncMemory', label: '自动记录逛贴与互动记忆', type: 'boolean', default: true, description: '0 额外模型额度，记录到沙箱受控目录' },
    { key: 'allowLike', label: '允许点赞（默认关）', type: 'boolean', default: false, description: '开启后允许逛贴或主人指令点赞' },
    { key: 'dailyLikeLimit', label: '每日点赞上限', type: 'number', min: 1, max: 50, default: 15, description: '最少 1 次（填 0 视为禁止）' },
    { key: 'allowComment', label: '允许发评论（默认关）', type: 'boolean', default: false, description: '仅主人可触发，需填含 x_xhh_tokenid 的 Cookie' },
    { key: 'dailyCommentLimit', label: '每日评论上限', type: 'number', min: 1, max: 20, default: 5, description: '最少 1 条（填 0 视为禁止）' },
    { key: 'allowPost', label: '允许发文字帖（默认关）', type: 'boolean', default: false, description: '仅主人可触发，需填含 x_xhh_tokenid 的 Cookie' },
    { key: 'dailyPostLimit', label: '每日发帖上限', type: 'number', min: 1, max: 10, default: 2, description: '最少 1 篇（填 0 视为禁止）' },
  ],
  setupGuide({ config = {}, extensionDir = '' }) {
    const hasLogin = client.hasLogin(config, extensionDir);
    const hasBrowserToken = client.hasBrowserToken(config, extensionDir);
    const hasOwnerId = Boolean(String(config.ownerHeyboxId || '').trim());
    const activeQr = getActivePendingQr(extensionDir);
    return {
      title: '小黑盒社区接入与安全配置引导 (v1.1.0)',
      summary: activeQr
        ? `二维码已就绪（剩余约 ${activeQr.remainSec} 秒）！复制此路径到浏览器打开扫码：${activeQr.fileUrl}`
        : (hasLogin
          ? '小黑盒账号已就绪！可直接点击下方「查登录状态」或「按喜好逛贴」体验，或在聊天中发送 /heybox。'
          : '免抓包登录：直接点击下方「① 生成扫码页」→ 浏览器打开扫码页并用小黑盒 App 扫一扫 → 再点「② 确认扫码登录」即可。'),
      notice: '安全边界：点赞/评论/发帖默认全关；写操作与个人游戏库/记忆查询强制校验主人身份 (isOwner === true)，扫码凭据以 0600 原子写入沙箱受控目录且永不回显。',
      checks: [
        {
          id: 'login',
          label: '小黑盒账号登录（免抓包扫码）',
          status: hasLogin ? 'ok' : (activeQr ? 'warn' : 'missing'),
          detail: hasLogin
            ? `已登录（ID：${client.heyboxId(config, extensionDir) || '已就绪'}）`
            : (activeQr
              ? `扫码页已生成（剩 ${activeQr.remainSec} 秒），浏览器打开：${activeQr.fileUrl}`
              : '尚未登录：点击右侧生成高清白底二维码网页，用手机小黑盒 App 扫一扫'),
          actionId: hasLogin ? 'verifyStatus' : 'startQrLogin',
          actionLabel: hasLogin ? '查登录状态' : (activeQr ? '重新生成扫码页' : '① 生成扫码页'),
        },
        {
          id: 'qr-confirm',
          label: '扫码确认写入登录态',
          status: hasLogin ? 'ok' : (activeQr ? 'warn' : 'info'),
          detail: hasLogin
            ? '登录态已生效（如需切换账号可先点下方「退出登录」）'
            : (activeQr
              ? `打开 ${activeQr.htmlPath} 扫码确认后，点击右侧按钮完成登录`
              : '手机小黑盒点「确认登录」后，点击右侧按钮完成登录'),
          actionId: hasLogin ? '' : 'completeQrLogin',
          actionLabel: '② 确认扫码登录',
        },
        {
          id: 'browser-token',
          label: '浏览器 Cookie (x_xhh_tokenid，可选)',
          status: hasBrowserToken ? 'ok' : 'info',
          detail: hasBrowserToken
            ? '已包含 x_xhh_tokenid，按需开启评论/发帖开关即可使用'
            : '不影响逛贴/搜帖/查游戏库/点赞；仅发评论或发帖时需在下方密码框补填',
        },
        {
          id: 'owner-id',
          label: '主人小黑盒 ID（可选）',
          status: hasOwnerId ? 'ok' : 'info',
          detail: hasOwnerId ? `已绑定：${String(config.ownerHeyboxId).trim()}` : '未填写（可在下方设置填入自己的数字 ID 识别主人帖子）',
        },
      ],
      steps: [
        {
          title: '第 1 步：生成扫码页并用小黑盒 App 扫一扫',
          detail: activeQr
            ? `已生成（剩 ${activeQr.remainSec} 秒），复制路径到浏览器打开：${activeQr.fileUrl}`
            : '点击右侧按钮生成本地高清白底二维码网页，复制路径到浏览器打开并用手机小黑盒 App 扫码确认。',
          actionId: 'startQrLogin',
          actionLabel: activeQr ? '重新生成扫码页' : '① 生成扫码页',
        },
        {
          title: '第 2 步：完成扫码登录并验证状态',
          detail: '手机点击确认登录后，点击右侧按钮将登录态安全写入沙箱受控目录（0600 权限、绝不回显令牌）。',
          actionId: 'completeQrLogin',
          actionLabel: '② 确认扫码登录',
        },
      ],
    };
  },
  commands: {
    '/heybox': async ({ args = '', config = {}, isOwner = false, sessionKey = '', extensionDir = '' }) => {
      const parts = String(args || '').trim().split(/\s+/).filter(Boolean);
      const sub = (parts[0] || 'feed').toLowerCase();
      const rest = parts.slice(1).join(' ').trim();
      const ownerOnly = isOwner === true;

      // 强制主人鉴权：所有写操作及含个人/跨会话隐私数据的查询
      const isPrivateOrWrite = sub === 'comment'
        || sub === 'newpost'
        || sub === 'like'
        || sub === 'memory'
        || (sub === 'game' && !rest);

      if (isPrivateOrWrite && !ownerOnly) {
        return {
          handled: true,
          reply: '🔒 该小黑盒指令涉及写操作或个人/跨会话隐私数据，仅限主人本人触发。',
        };
      }

      // 非主人公共只读命令加 8 秒会话冷却，防普通群友刷指令耗尽限流/触发风控
      if (!ownerOnly) {
        const key = String(sessionKey || 'public');
        const now = Date.now();
        const last = publicCommandCooldown.get(key) || 0;
        if (now - last < 8000) {
          return { handled: true, reply: '⏳ 冷却中，请稍后再试 /heybox 查询。' };
        }
        if (publicCommandCooldown.size > 200) {
          for (const [k, t] of publicCommandCooldown.entries()) {
            if (now - t >= 60_000) publicCommandCooldown.delete(k);
          }
        }
        publicCommandCooldown.set(key, now);
      }

      // 命令通道默认 3s 超时，单次请求收紧至 2400ms
      const cmdTimeout = 2400;
      try {
        if (sub === 'feed') {
          const items = await client.getFeed({ limit: 5, blockWords: parseWords(config.blockKeywords), config, extensionDir, timeoutMs: cmdTimeout });
          if (ownerOnly && config.syncMemory !== false && items.length) {
            await client.recordMemory({
              extensionDir,
              kind: 'roam',
              summary: `刷到小黑盒热帖：${items.slice(0, 3).map((x) => `《${x.title.slice(0, 24)}》`).join('、')}`,
            });
          }
          const lines = items.map((it, i) => `${i + 1}. 【${it.title}】赞 ${it.likes} · 评 ${it.comments}\n   ${it.url}`);
          return { handled: true, reply: lines.length ? `🎮 小黑盒首页精选：\n${lines.join('\n')}` : '暂无符合内容喜好的帖子' };
        }
        if (sub === 'search' && rest) {
          const items = await client.searchPosts(rest, { limit: 5, config, extensionDir, timeoutMs: cmdTimeout });
          const lines = items.map((it, i) => `${i + 1}. 【${it.title}】赞 ${it.likes}\n   ${it.url}`);
          return { handled: true, reply: lines.length ? `🔎 小黑盒搜索「${rest}」：\n${lines.join('\n')}` : `未搜到与「${rest}」相关的帖子` };
        }
        if (sub === 'game') {
          const games = await client.getGames(rest, { config, extensionDir, timeoutMs: cmdTimeout });
          const lines = games.map((g, i) => `${i + 1}. ${g.name}${g.score ? ` · 评分 ${g.score}` : ''}`);
          return { handled: true, reply: lines.length ? `🕹️ ${rest ? `游戏搜索「${rest}」` : '我的小黑盒游戏库'}：\n${lines.join('\n')}` : '未查到游戏记录' };
        }
        if (sub === 'post' && rest) {
          const p = await client.getPostDetail(rest, {
            ownerHeyboxId: ownerOnly ? String(config.ownerHeyboxId || '').trim() : '',
            config,
            extensionDir,
            timeoutMs: cmdTimeout,
          });
          if (ownerOnly && config.syncMemory !== false) {
            await client.recordMemory({ extensionDir, kind: 'read', linkId: p.linkId, summary: `精读帖子《${p.title.slice(0, 36)}》（作者 ${p.author}）` });
          }
          const ownerTag = (ownerOnly && p.isOwnerAuthor) ? `（${config.ownerName || '主人'}的帖子！）` : '';
          const topC = p.comments[0] ? `\n💬 热评：${p.comments[0].author}：${p.comments[0].text}` : '';
          return { handled: true, reply: `📰 【${p.title}】${ownerTag}\n作者：${p.author} · 赞 ${p.likes} · 评 ${p.commentCount}\n${p.text.slice(0, 240)}${topC}\n${p.url}` };
        }
        if (sub === 'like' && rest) {
          const res = await client.likePost(rest, {
            allowLike: config.allowLike === true,
            dailyLimit: config.dailyLikeLimit ?? 15,
            config,
            extensionDir,
            timeoutMs: cmdTimeout,
          });
          return { handled: true, reply: `👍 已给帖子 ${res.linkId} 点赞` };
        }
        if (sub === 'comment' && parts.length >= 3) {
          const target = parts[1];
          const text = parts.slice(2).join(' ').trim();
          const res = await client.commentPost(target, text, {
            allowComment: config.allowComment === true,
            dailyLimit: config.dailyCommentLimit ?? 5,
            syncMemory: config.syncMemory !== false,
            config,
            extensionDir,
            timeoutMs: cmdTimeout,
          });
          return { handled: true, reply: `✅ 评论已发布（${res.commentId || res.linkId}）：${res.url}` };
        }
        if (sub === 'newpost' && rest.includes('|')) {
          const [title, ...bodyParts] = rest.split('|');
          const res = await client.createPost(title, bodyParts.join('|'), {
            allowPost: config.allowPost === true,
            dailyLimit: config.dailyPostLimit ?? 2,
            syncMemory: config.syncMemory !== false,
            config,
            extensionDir,
            timeoutMs: cmdTimeout,
          });
          return { handled: true, reply: `✅ 帖子已发布：${res.url || res.linkId}` };
        }
        if (sub === 'memory') {
          const st = client.readMemoryState(extensionDir);
          if (!st.entries.length) return { handled: true, reply: '🧠 小黑盒记忆库暂无记录' };
          const lines = st.entries.slice(0, 8).map((e, i) => `${i + 1}. [${e.date}/${e.kind}] ${e.summary}`);
          return { handled: true, reply: `🧠 小黑盒近期记忆（共 ${st.entries.length} 条 · 0-Token 本地沉淀）：\n${lines.join('\n')}` };
        }
        return {
          handled: true,
          reply: ownerOnly
            ? '用法：/heybox feed | /heybox search <词> | /heybox game [游戏] | /heybox post <链接/ID> | /heybox memory | /heybox like <ID> | /heybox comment <ID> <内容> | /heybox newpost <标题>|<正文>'
            : '用法：/heybox feed | /heybox search <词> | /heybox game <游戏名> | /heybox post <链接/ID>',
        };
      } catch (err) {
        return { handled: true, reply: `小黑盒操作失败：${err?.message ?? err}` };
      }
    },
  },
  actions: {
    startQrLogin: {
      label: '① 生成扫码页',
      timeoutMs: 12_000,
      run: async ({ extensionDir = '' }) => client.startQrLogin({ extensionDir, timeoutMs: 6000 }),
    },
    completeQrLogin: {
      label: '② 确认扫码登录',
      timeoutMs: 12_000,
      run: async ({ extensionDir = '' }) => {
        const r = await client.completeQrLogin({ extensionDir, timeoutMs: 6000 });
        if (r.ok) {
          return `✅ 扫码登录成功！\n• 当前账号：${r.username || '小黑盒用户'}（ID：${r.heyboxId || '未知'}）\n• 凭据已加密保存至沙箱受控目录，可直接开始逛贴。`;
        }
        return `⏳ ${r.message}`;
      },
    },
    verifyStatus: {
      label: '查登录状态',
      timeoutMs: 12_000,
      run: async ({ config = {}, extensionDir = '' }) => {
        const st = await client.verifyStatus({ config, extensionDir, timeoutMs: 6000 });
        const mem = client.readMemoryState(extensionDir);
        if (!st.loggedIn) {
          return '❌ 尚未登录小黑盒\n请点「① 生成扫码页」扫码登录，或在上方填写 Cookie。';
        }
        const perm = st.hasBrowserToken
          ? '完整浏览器态（支持浏览、点赞、评论与发帖）'
          : '扫码态（支持浏览、搜帖、查游戏库与点赞）';
        return [
          '✅ 小黑盒已登录',
          `• 账号：${st.username || '小黑盒用户'}（ID：${st.heyboxId || '未知'}）`,
          `• 权限：${perm}`,
          `• 主人：${config.ownerName || '主人'}（${config.ownerHeyboxId || '未填写 ID'}）`,
          `• 今日已用：点赞 ${mem.daily.likes} 次 · 评论 ${mem.daily.comments} 次 · 发帖 ${mem.daily.posts} 篇`,
          `• 本地记忆：已沉淀 ${mem.entries.length} 条`,
        ].join('\n');
      },
    },
    roamByPrefs: {
      label: '按喜好逛贴',
      timeoutMs: 25_000,
      run: async ({ config = {}, extensionDir = '' }) => {
        const blockWords = parseWords(config.blockKeywords);
        const focusWords = parseWords(config.focusKeywords).slice(0, 2);
        const candidates = [];
        const seen = new Set();
        for (const kw of focusWords) {
          try {
            for (const it of await client.searchPosts(kw, { limit: 4, config, extensionDir, timeoutMs: 5000 })) {
              if (!seen.has(it.linkId)) { seen.add(it.linkId); candidates.push(it); }
            }
          } catch {}
        }
        for (const it of await client.getFeed({ limit: 8, blockWords, config, extensionDir, timeoutMs: 5000 })) {
          if (!seen.has(it.linkId)) { seen.add(it.linkId); candidates.push(it); }
        }
        const picked = candidates.slice(0, 3);
        let liked = 0;
        if (config.allowLike === true) {
          for (const it of picked) {
            try {
              await client.likePost(it.linkId, {
                allowLike: true,
                dailyLimit: config.dailyLikeLimit ?? 15,
                config,
                extensionDir,
                timeoutMs: 5000,
              });
              liked += 1;
            } catch {}
          }
        }
        let memSaved = false;
        if (config.syncMemory !== false && picked.length) {
          await client.recordMemory({
            extensionDir,
            kind: 'roam',
            summary: `按喜好逛到热帖：${picked.map((x) => `《${x.title.slice(0, 24)}》`).join('、')}`,
          });
          memSaved = true;
        }
        if (!picked.length) return '暂未刷到符合当前内容喜好的帖子。';
        const lines = [
          `🎮 逛贴完成！挑出 ${picked.length} 篇热帖（点赞 ${liked} 篇${memSaved ? ' · 已写入记忆' : ''}）：`,
          '',
          ...picked.map((it, i) => `${i + 1}. 【${it.title}】赞 ${it.likes}\n   ${it.url}`),
        ];
        return lines.join('\n');
      },
    },
    viewMemory: {
      label: '看近期记忆',
      timeoutMs: 5_000,
      run: async ({ extensionDir = '' }) => {
        const st = client.readMemoryState(extensionDir);
        const kindMap = { roam: '逛贴', read: '精读', comment: '评论', post: '发帖' };
        if (!st.entries.length) {
          return `🧠 小黑盒近期记忆为空\n今日已用：点赞 ${st.daily.likes} · 评论 ${st.daily.comments} · 发帖 ${st.daily.posts}`;
        }
        const lines = [
          `🧠 小黑盒近期记忆（共 ${st.entries.length} 条 · 今日已用：赞 ${st.daily.likes} / 评 ${st.daily.comments} / 帖 ${st.daily.posts}）：`,
          '',
          ...st.entries.slice(0, 10).map((e, i) => `${i + 1}. [${e.date} · ${kindMap[e.kind] || e.kind}] ${e.summary}`),
        ];
        return lines.join('\n');
      },
    },
    myGames: {
      label: '看游戏库',
      timeoutMs: 12_000,
      run: async ({ config = {}, extensionDir = '' }) => {
        const games = await client.getGames('', { config, extensionDir, timeoutMs: 6000 });
        if (!games.length) return '🕹️ 暂未查到小黑盒游戏库记录。';
        const lines = [
          `🕹️ 我的小黑盒游戏库（最近 ${games.length} 款）：`,
          '',
          ...games.map((g, i) => `${i + 1}. ${g.name}${g.score ? ` · 评分 ${g.score}` : ''}`),
        ];
        return lines.join('\n');
      },
    },
    logoutQrSession: {
      label: '退出登录',
      timeoutMs: 5_000,
      run: async ({ extensionDir = '' }) => {
        client.clearSandboxSessionCookies(extensionDir);
        return '✅ 已退出并清除沙箱内保存的小黑盒扫码登录态。';
      },
    },
  },
};
