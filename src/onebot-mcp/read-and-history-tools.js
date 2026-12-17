/**
 * 安全版 OneBot MCP 只读状态、历史上下文、等待观察、记忆黑话与 B站/抖音联动工具集
 * (src/onebot-mcp/read-and-history-tools.js)
 *
 * 从 src/mcp-onebot-safe.js 无环拆出，共享 server.tool 会话绑定门卫、SELF_KEY 校验与精简 schema 策略。
 */
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

export function registerOneBotReadAndHistoryTools({
  server,
  ROOT,
  getAccess,
  agentApi,
  agentApiLongPoll,
  onebot,
  isAllowed,
  unquoteJsonString,
  legacyReadToolAllowed,
  serializeModelData,
  errorText,
  TOOL_CONFIG_FLAGS,
}) {
  server.tool(
    'qq_status',
    '查询 QQ 机器人登录状态与账号信息（只读）。',
    {},
    async () => {
      try {
        const login = await onebot('get_login_info');
        let status = {};
        try { status = await onebot('get_status'); } catch {}
        return { content: [{ type: 'text', text: serializeModelData({ ...login, online: status.online, good: status.good }) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `查询失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );

  // ── 旧只读工具：**按启动时的桥接模式决定是否注册** ─────────────────────────
  //
  // 为什么必须在注册期就砍掉（而不是只在调用期 403）：
  //   每个工具的描述 + 参数 schema 都随 system prompt 在**每一次**请求里重发。
  //   实测一份 reserved2 会话的请求头是「58 个工具 / 45.5 KB schema（≈14k token/次）」，
  //   其中 3 个旧只读工具在 reserved2 下**必然**返回 403，却照样占着 2500+ 字节；
  //   更要命的是它们会诱导模型误调（实测 turn10 有一次 qq_get_group_members → 403，白烧一步）。
  //   本文件开头（TOOL_CONFIG_FLAGS 那段）已经为「关掉的工具」立过同样的规矩，这里补齐模式维度。
  //
  // 语义：旧只读工具没有会话令牌，`legacyReadToolAllowed()` 只放行 closed-agent。
  //   所以只有在 closed-agent 下注册它们才有意义。探测失败（读不到状态文件）时按「注册」处理：
  //   那种情况下所有 QQ 工具都不可用，少注册只会让模型看到更少的失败路径，不必激进。
  //
  // ⚠️ 为什么读 `state/mode.json` 而**不**去问 `/api/status`：
  //   注册发生在模块加载期，走网络就得用 top-level await；而本文件会被若干离线回归
  //   （test-audit-security-mcp.mjs）用 `vm`/`new Function` 求值，那里没有 TLA —— 会直接
  //   `ReferenceError: await is not defined`，把整批断言打红。模式文件是桥接每次切换模式时
  //   原子写出的（bridge.js 的 writeMode），与 `/api/status` 同源，读盘既准确又是同步的。
  const bootBridgeMode = (() => {
    try {
      const raw = fs.readFileSync(path.join(ROOT, 'state', 'mode.json'), 'utf8');
      const parsed = JSON.parse(raw);
      return String(parsed?.mode ?? '').trim();
    } catch { return ''; }
  })();
  const registerLegacyReadTools = bootBridgeMode === '' || bootBridgeMode === 'closed-agent';
  if (!registerLegacyReadTools) {
    console.error(`[onebot-safe] 当前桥接模式 ${bootBridgeMode}：不注册旧只读工具（qq_list_groups / qq_get_group_history），改用带令牌的 v2 读工具`);
  }

  if (registerLegacyReadTools) {
  server.tool(
    'qq_list_groups',
    '列出机器人所在的全部 QQ 群（只读）：群号、群名。',
    {},
    async () => {
      // 旧只读工具没有 agent token：只允许在封闭 agent（管理员私聊）里使用。
      // 判定失败一律拒绝（fail-closed），不依赖「看到某个模式才拒绝」的黑名单写法。
      try {
        if (!(await legacyReadToolAllowed())) {
          return { content: [{ type: 'text', text: '旧只读工具仅在封闭 agent（管理员私聊）模式可用；其它模式请使用带会话令牌的 v2 读工具' }], isError: true };
        }
      } catch (error) {
        return { content: [{ type: 'text', text: `无法确认当前模式，拒绝执行：${error?.message ?? error}` }], isError: true };
      }
      try {
        const a = getAccess();
        const data = await onebot('get_group_list');
        const list = (Array.isArray(data) ? data : (data?.data ?? []))
            .filter((g) => isAllowed(a.allowGroups, a.denyGroups, g.group_id, a.allowAllWhenEmpty))
            .map((g) => ({ group_id: g.group_id, group_name: g.group_name }));
        return { content: [{ type: 'text', text: serializeModelData(list) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `查询失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
  }

  // 群成员列表：**换成 v2 形态**（key + token）。
  //
  // 为什么不再沿用旧的无令牌版本：它是 qq-chat-v2 预设里唯一被点名的"拿 QQ 号"的途径
  // （见 dsh/agent-presets/qq-chat-v2/agent.cordis.yml 第 6 条），但旧版在 reserved2 下必然 403
  // —— 预设教模型用一个永远失败的工具，等于每次都白烧一步。改成 v2 后同一个名字在两种模式下都成立。
  server.tool(
    'qq_get_group_members',
    '列出指定群的成员（只读）：QQ 号、昵称、群名片。等特定的人、要 @ 某个人、或需要确认谁在群里时用；QQ 号取返回里的 userId。只返回白名单群，且只读取桥接允许的会话。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号（仅支持群聊）'),
      token: z.string().optional().describe('会话令牌（见唤醒提示中的【会话令牌】；closed-agent 模式不需要）'),
      limit: z.number().optional().describe('最多返回多少成员，默认 50，最大 100')
    },
    async ({ key, token, limit }) => {
      try {
        const q = new URLSearchParams({ key });
        if (limit != null) q.set('limit', String(limit));
        // token 可选：closed-agent（管理员私聊）里代理没有会话令牌，走的是操作者路径；
        // 桥接那边的白名单/模式判定对**这条**请求同样生效（不依赖 header 是否存在）。
        const data = await agentApi(`/api/socialV2/group-members?${q.toString()}`, token ? { headers: { 'x-agent-token': token } } : {});
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取群成员失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );

  if (registerLegacyReadTools) {
  server.tool(
    'qq_get_group_history',
    '获取指定群的最近消息历史（只读）。messageSeq 可选：从该消息序号往前取。注意：是否可用取决于 OneBot 网关 是否实现 get_group_msg_history。',
    { groupId: z.union([z.number(), z.string()]).describe('群号'), messageSeq: z.number().optional().describe('起始消息序号（可选）') },
    async ({ groupId, messageSeq }) => {
      const g = String(groupId);
      try {
        if (!(await legacyReadToolAllowed())) {
          return { content: [{ type: 'text', text: '旧只读工具仅在封闭 agent（管理员私聊）模式可用；其它模式请使用带会话令牌的 v2 读工具' }], isError: true };
        }
      } catch (error) {
        return { content: [{ type: 'text', text: `无法确认当前模式，拒绝读取：${error?.message ?? error}` }], isError: true };
      }
      const a = getAccess();
      if (!isAllowed(a.allowGroups, a.denyGroups, g, a.allowAllWhenEmpty)) {
        return { content: [{ type: 'text', text: `拒绝：群 ${g} 不在只读白名单中` }], isError: true };
      }
      try {
        const params = { group_id: Number(g) };
        if (messageSeq !== undefined) params.message_seq = messageSeq;
        const data = await onebot('get_group_msg_history', params);
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `查询失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
  }

  server.tool(
    'qq_send_group_message',
    '向指定 QQ 群发送一条纯文本消息；如需引用某条消息，可传 replyToMessageId（非零整数，可为负数），可先用 qq_get_recent_messages / qq_get_message_detail 查询。二代模式（reserved2）下这是可用的发送工具之一，但优先使用 qq_send_message；reserved2 下调用时必须携带会话令牌 token，否则会被拒绝。不要在发送后输出“已发送”类汇报。目标群必须命中系统白名单（config.json 的 allow.groups），否则拒绝。',
    {
      groupId: z.union([z.number(), z.string()]).describe('群号（必须在白名单内）'),
      message: z.string().describe('消息文本，纯文本，不要用 Markdown 或 CQ 码'),
      replyToMessageId: z.union([z.number(), z.string()]).optional().describe('要引用/回复的消息 id（非零整数，可为负数，可选）'),
      token: z.string().optional().describe('二代会话令牌（reserved2 模式下必填；closed-agent 模式不需要）')
    },
    async ({ groupId, message, replyToMessageId, token }) => {
      try {
        const cleanMessage = unquoteJsonString(message);
        const data = await agentApi('/api/send/group', {
          method: 'POST',
          // token 既放 body（兼容旧调用）又放 header：桥接的「agent 流量」判定基于 header，
          // 只带 body 会让这条请求在桥接眼里像控制台请求，绕过 agent 专用的闸门与审计。
          ...(token ? { headers: { 'x-agent-token': token } } : {}),
          body: JSON.stringify({ groupId: String(groupId), message: cleanMessage, replyToMessageId, token: token || undefined })
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `发送失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );

  server.tool(
    'qq_reply',
    '在指定 QQ 群里引用/回复某条消息，并发送一条文本。适合群消息很多、需要明确“我回的是哪条”时使用；replyToMessageId 是被引用消息的 id（非零整数，QQ 消息 id 可能为负数），可先用 qq_get_recent_messages / qq_get_unread_messages / qq_get_message_detail 查到具体消息内容和 id。发送前桥接会校验该 id 存在且属于当前会话。二代模式下这是你正常可用的引用工具，但不要每条都引用。只有以下情况才需要引用：① 你这条消息指向的人或消息并非最新一条别人的消息（也就是你在回更早的某条）；② 你连续几句话里不同消息指代的是不同的消息或不同的人。其他情况（上下文唯一、刚在接同一条最新消息）不要引用，别让对方猜，也别为了用工具而用。reserved2 下调用时必须携带会话令牌 token。目标群必须命中系统白名单（config.json 的 allow.groups），否则拒绝。',
    {
      groupId: z.union([z.number(), z.string()]).describe('群号（必须在白名单内）'),
      replyToMessageId: z.union([z.number(), z.string()]).describe('被引用/回复的消息 id（非零整数，可为负数）'),
      message: z.string().describe('要发送的文本，纯文本，不要用 Markdown 或 CQ 码'),
      token: z.string().optional().describe('二代会话令牌（reserved2 模式下必填；closed-agent 模式不需要）')
    },
    async ({ groupId, replyToMessageId, message, token }) => {
      try {
        const cleanMessage = unquoteJsonString(message);
        const data = await agentApi('/api/send/reply', {
          method: 'POST',
          ...(token ? { headers: { 'x-agent-token': token } } : {}),
          body: JSON.stringify({ groupId: String(groupId), replyToMessageId, message: cleanMessage, token: token || undefined })
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `发送失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );

  server.tool(
    'qq_send_private_message',
    '向指定 QQ 好友发送一条私聊消息。若提供 replyToMessageId，会以 QQ 引用/回复形式发出（引用条 + 文本）。replyToMessageId 必须是非零整数消息 id（QQ 消息 id 可能为负数），可先用 qq_get_message_detail 查询。二代模式（reserved2）下这是可用的发送工具之一，但优先使用 qq_send_message；调用时必须携带会话令牌 token，否则会被拒绝。不要在发送后输出“已发送”类汇报。目标 QQ 必须命中系统白名单（config.json 的 allow.private），否则拒绝。',
    {
      userId: z.union([z.number(), z.string()]).describe('好友 QQ 号（必须在白名单内）'),
      message: z.string().describe('消息文本，纯文本，不要用 Markdown 或 CQ 码'),
      replyToMessageId: z.union([z.number(), z.string()]).optional().describe('要引用/回复的消息 id（非零整数，可为负数，可选）'),
      token: z.string().optional().describe('二代会话令牌（reserved2 模式下必填；closed-agent 模式不需要）')
    },
    async ({ userId, message, replyToMessageId, token }) => {
      try {
        const cleanMessage = unquoteJsonString(message);
        const data = await agentApi('/api/send/private', {
          method: 'POST',
          ...(token ? { headers: { 'x-agent-token': token } } : {}),
          body: JSON.stringify({ userId: String(userId), message: cleanMessage, replyToMessageId, token: token || undefined })
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `发送失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );

  // ── 二代仿真模式（reserved2）工具 ─────────────────────────────────────────
  server.tool(
    'qq_get_prompt',
    '查看当前二代仿真模式的提示词/角色/推荐值/可用工具/当前唤醒配置（只读）。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      section: z.enum(['all', 'role', 'config', 'memory']).optional().describe('按需只读取指定分块，避免单次返回过长被截断：回顾角色卡/人设请传 "role"；查唤醒与工具配置传 "config"；查会话记忆传 "memory"；默认 "all"')
    },
    async ({ key, token, section }) => {
      try {
        const secQuery = section ? `&section=${encodeURIComponent(section)}` : '';
        const data = await agentApi(`/api/socialV2/prompt?key=${encodeURIComponent(key)}${secQuery}`, { headers: { 'x-agent-token': token } });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取提示词失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );

  server.tool(
    'qq_get_unread_messages',
    '查看未读消息，不自动标记已读。大量积压或快照 partial=true 时，用 afterSeq=readThroughSeq 从水位后按时间顺序补读；从最早未读开始传 0。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      limit: z.number().optional().describe('最多返回条数，默认 30，最大 100'),
      afterSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('读取本地 seq 大于此水位的最早一页；省略则沿用返回最新一页的旧行为')
    },
    async ({ key, token, limit, afterSeq }) => {
      try {
        const data = await agentApi(`/api/socialV2/unread?key=${encodeURIComponent(key)}&limit=${limit ?? 30}${afterSeq === undefined ? '' : `&afterSeq=${afterSeq}`}`, { headers: { 'x-agent-token': token } });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取未读消息失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );

  server.tool(
    'qq_get_recent_messages',
    '查看指定会话的最近消息（只读），支持 offset 扩大范围；若需按关键词/发言人/时间翻查更早历史聊天，请使用 qq_search_history / qq_get_history_context。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      limit: z.number().optional().describe('最多返回条数，默认 20，最大 100'),
      offset: z.number().optional().describe('跳过最近 N 条，用于向前翻看更早消息，默认 0')
    },
    async ({ key, token, limit, offset }) => {
      try {
        const data = await agentApi(`/api/socialV2/recent?key=${encodeURIComponent(key)}&limit=${limit ?? 20}&offset=${offset ?? 0}`, { headers: { 'x-agent-token': token } });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取最近消息失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );

  function parseFlexibleTimeMs(val) {
    if (val === undefined || val === null || val === '') return 0;
    if (typeof val === 'number' && Number.isFinite(val)) return val > 0 && val < 1e12 ? val * 1000 : val;
    const s = String(val).trim();
    if (/^\d+$/.test(s)) {
      const n = Number(s);
      return n > 0 && n < 1e12 ? n * 1000 : n;
    }
    const parsed = Date.parse(s);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }

  server.tool(
    'qq_search_history',
    '在当前会话的更早历史聊天记录中按关键词、发言人或时间范围分页检索（只读，严格单会话隔离）。命中后可拿条目的 id 传给 qq_get_history_context 查看前后完整上下文。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      query: z.string().optional().describe('检索关键词（可选；省略时按时间倒序浏览历史记录）'),
      sender: z.string().optional().describe('按发言人昵称模糊过滤（可选）'),
      userId: z.string().optional().describe('按发言人 QQ 号精确过滤（可选）'),
      daysAgo: z.number().optional().describe('仅查最近 N 天内（例如 7 表示最近 7 天，可选）'),
      startTime: z.union([z.number(), z.string()]).optional().describe('起始时间（毫秒时间戳或 ISO 日期字符串，可选）'),
      endTime: z.union([z.number(), z.string()]).optional().describe('结束时间（毫秒时间戳或 ISO 日期字符串，可选）'),
      limit: z.number().optional().describe('单页条数，默认 15，最大 50'),
      offset: z.number().optional().describe('翻页偏移量，默认 0')
    },
    async ({ key, token, query, sender, userId, daysAgo, startTime, endTime, limit, offset }) => {
      try {
        const qs = new URLSearchParams({ key });
        if (query) qs.set('q', query);
        if (sender) qs.set('sender', sender);
        if (userId) qs.set('userId', userId);
        if (Number(daysAgo) > 0) qs.set('daysAgo', String(daysAgo));
        const afterMs = parseFlexibleTimeMs(startTime);
        const beforeMs = parseFlexibleTimeMs(endTime);
        if (afterMs > 0) qs.set('afterTs', String(afterMs));
        if (beforeMs > 0) qs.set('beforeTs', String(beforeMs));
        if (limit !== undefined) qs.set('limit', String(limit));
        if (offset !== undefined) qs.set('offset', String(offset));
        const data = await agentApi(`/api/socialV2/history-search?${qs.toString()}`, { headers: { 'x-agent-token': token } });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `历史聊天检索失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );

  server.tool(
    'qq_get_history_context',
    '按 QQ 快照 messageId 或历史 eventId 查看前后对话，或用 beforeId/limit 向前翻页（只读，严格单会话隔离）。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      eventId: z.number().optional().describe('来自 qq_search_history 的历史消息 id；传入时返回该条前后的对话上下文'),
      messageId: z.union([z.number().int(), z.string().regex(/^-?\d+$/)
        .refine((value) => Number.isSafeInteger(Number(value)))]).optional().describe('当前 QQ 会话快照的消息 ID，可为负数或数字字符串'),
      before: z.number().optional().describe('锚点前取几条，默认 6，最大 20'),
      after: z.number().optional().describe('锚点后取几条，默认 6，最大 20'),
      beforeId: z.number().optional().describe('不传锚点时按时间轴向前翻页：取 id 小于此值的更早消息'),
      limit: z.number().optional().describe('向前翻页条数，默认 20，最大 50')
    },
    async ({ key, token, eventId, messageId, before, after, beforeId, limit }) => {
      try {
        const qs = new URLSearchParams({ key });
        if (Number(eventId) > 0) qs.set('eventId', String(eventId));
        if (messageId !== undefined) qs.set('messageId', String(messageId));
        if (before !== undefined) qs.set('before', String(before));
        if (after !== undefined) qs.set('after', String(after));
        if (Number(beforeId) > 0) qs.set('beforeId', String(beforeId));
        if (limit !== undefined) qs.set('limit', String(limit));
        const data = await agentApi(`/api/socialV2/history-context?${qs.toString()}`, { headers: { 'x-agent-token': token } });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取历史上下文失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );

  server.tool(
    'qq_social_state',
    '查看指定会话的二代仿真状态：WakeConfig、未读数、上次唤醒原因、上次发言时间等（只读）。',
    { key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'), token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）') },
    async ({ key, token }) => {
      try {
        const data = await agentApi(`/api/socialV2/state?key=${encodeURIComponent(key)}`, { headers: { 'x-agent-token': token } });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取状态失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );


  server.tool(
    'qq_wait_for_messages',
    '等待分两种用途。首答前已读消息、只想确认有没有补充：用 purpose="reply"，按最后来信时间补足 quietMs 静默，已安静足够就立即返回；读取/思考时新到的消息也会返回，新消息重算静默。timeoutMs 是最长预算，不要求等满；预算到但 quiet=false 不代表对方已说完。此用途绝不代替沉睡前观察。等对方继续说、等回复或睡前观察：用默认 purpose="messages"；先等新消息，收到后才按 quietMs 等静默，没有新消息会等到 timeoutMs，单传 quietMs 不会缩短总等待。静默下限由后台配置，默认 10000ms。**返回里的 canSleepNow / countsAsObservation / hint 直接告诉你现在能不能收尾、该用多大的 timeoutMs——照它做，不要反复试**：canSleepNow=true 就可以直接 mark_read / set_wake_config；false 时按 hint 给的 timeoutMs 一次等满（更短的等待不算沉睡前观察，满足不了闸门）。直接看 newMessages、unreadCount 和 readThroughSeq，返回消息无需重复查询；仍有未展示未读才补读。决定潜水/收尾时才用默认用途加 timeoutMs=300000 完成沉睡前观察，不能把 5 分钟观察放在首答之前；短等待不能代替。全程无人说话返回 preSleepWaitSatisfied=true；观察期间来了新消息返回 preSleepWaitObserved=true，读后不需参与可收尾，参与回复则下次收尾重新观察。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      purpose: z.enum(['messages', 'reply']).optional().describe('默认 messages：等新消息/回复/睡前观察；reply：回复前短静默，计入最后来信后已过去的时间，绝不授予睡前观察资格'),
      timeoutMs: z.number().optional().describe('等待预算毫秒数，默认 30000、最大 600000；reply 达到静默即返回，不必等满；沉睡前观察用 messages 并传 300000'),
      minNewMessages: z.number().optional().describe('仅 messages 用途：至少等到多少条新消息才进入静默窗口，默认 1；reply 用途会忽略它'),
      quietMs: z.number().optional().describe('静默窗口毫秒数，建议 10000~12000；reply 从最后来信开始计时，messages 只在等到新消息后计时；后台默认至少 10000')
    },
    async ({ key, token, purpose, timeoutMs, minNewMessages, quietMs }) => {
      try {
        // 必须走长轮询通道：全局 fetch（undici）有 300s headersTimeout，
        // 而沉睡前观察的预算就是 300s（见 agentApiLongPoll 的说明）。
        const data = await agentApiLongPoll('/api/socialV2/wait', {
          method: 'POST',
          body: JSON.stringify({ key, purpose, timeoutMs, minNewMessages, quietMs }),
          headers: { 'x-agent-token': token },
          timeoutMs: Math.min(725000, (Number(timeoutMs) || 30000) + Math.max(Number(quietMs) || 0, 10000) + 20000)
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `等待失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );

  server.tool(
    'qq_report_feedback',
    '向控制台/管理端反馈 AI 遇到的问题、困惑或需要管理员介入的情况。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      level: z.enum(['info', 'warning', 'error']).optional().describe('反馈级别，默认 info'),
      message: z.string().describe('反馈内容')
    },
    async ({ key, token, level, message }) => {
      try {
        const data = await agentApi('/api/socialV2/feedback', {
          method: 'POST',
          body: JSON.stringify({ key, level, message }),
          headers: { 'x-agent-token': token }
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `反馈失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );

  server.tool(
    'qq_get_my_recent_messages',
    '查看自己最近发过的消息（只读），避免重复/保持人设。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      limit: z.number().optional().describe('最多返回条数，默认 10，最大 50')
    },
    async ({ key, token, limit }) => {
      try {
        const data = await agentApi(`/api/socialV2/my-recent?key=${encodeURIComponent(key)}&limit=${limit ?? 10}`, { headers: { 'x-agent-token': token } });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取自己消息失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );

  server.tool(
    'qq_get_message_detail',
    '按 message_id / 本地 seq 查看单条消息的发送者、引用信息与正文（只读）。注意：正文最多返回 200 字符，textTruncated=true 表示被截断，这里不是读取长消息全文的入口。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      messageId: z.union([z.number(), z.string()]).describe('要查看的消息 id（QQ 消息 id 可能为负数）')
    },
    async ({ key, token, messageId }) => {
      try {
        const data = await agentApi(`/api/socialV2/message-detail?key=${encodeURIComponent(key)}&messageId=${encodeURIComponent(String(messageId))}`, { headers: { 'x-agent-token': token } });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取消息详情失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );

  server.tool(
    'qq_get_active_members',
    '查看最近活跃成员列表（只读），帮助判断话题参与者。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      limit: z.number().optional().describe('最多返回人数，默认 10，最大 20')
    },
    async ({ key, token, limit }) => {
      try {
        const data = await agentApi(`/api/socialV2/active-members?key=${encodeURIComponent(key)}&limit=${limit ?? 10}`, { headers: { 'x-agent-token': token } });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取活跃成员失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );

  server.tool(
    'qq_memory_append',
    '记录一条轻量记忆：activeTopic=进行中的话题；pendingThought=你想说但还没说的话；memberImpression=对某位群友的印象。记忆会持久化，并在后续唤醒/qq_get_prompt 中自动出现。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      category: z.enum(['activeTopic', 'pendingThought', 'memberImpression']).describe('记忆类别'),
      content: z.string().describe('记忆内容，例如话题、想说的话、对某人的印象标签'),
      extra: z.object({
        target: z.string().optional().describe('memberImpression 时的群友名字/昵称'),
        participants: z.array(z.string()).optional().describe('activeTopic 的参与者列表'),
        pendingQuestion: z.string().optional().describe('activeTopic 里还没问出口的问题'),
        motivation: z.string().optional().describe('pendingThought 的动机，如 curiosity/sociability'),
        expiresAtMs: z.number().optional().describe('pendingThought 过期毫秒数，默认 2 小时')
      }).optional().describe('附加信息')
    },
    async ({ key, token, category, content, extra }) => {
      try {
        const data = await agentApi('/api/socialV2/memory-append', {
          method: 'POST',
          body: JSON.stringify({ key, category, content, extra: extra || {} }),
          headers: { 'x-agent-token': token }
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `记忆写入失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );

  server.tool(
    'qq_memory_query',
    '查看当前会话的轻量记忆：进行中的话题、你想说但还没说的话、对群友的印象（只读）。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      category: z.enum(['activeTopic', 'pendingThought', 'memberImpression']).optional().describe('可选：只看某一类记忆')
    },
    async ({ key, token, category }) => {
      try {
        const q = new URLSearchParams({ key });
        if (category) q.set('category', category);
        const data = await agentApi(`/api/socialV2/memory?${q.toString()}`, { headers: { 'x-agent-token': token } });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `记忆读取失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );

  server.tool(
    'qq_memory_remove',
    '删除一条轻量记忆：activeTopic/pendingThought 用 content 匹配原文删除；memberImpression 用 target 参数指定群友名字删除。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      category: z.enum(['activeTopic', 'pendingThought', 'memberImpression']).describe('记忆类别'),
      content: z.string().optional().describe('要删除的话题/想法原文（memberImpression 不需要）'),
      target: z.string().optional().describe('memberImpression 时要删除的群友名字')
    },
    async ({ key, token, category, content, target }) => {
      try {
        const data = await agentApi('/api/socialV2/memory-remove', {
          method: 'POST',
          body: JSON.stringify({ key, category, content: content || '', target: target || '' }),
          headers: { 'x-agent-token': token }
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `记忆删除失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );

  server.tool(
    'qq_memory_clear',
    '清空轻量记忆：不传 category 清空全部；传 activeTopic/pendingThought/memberImpression 只清空对应类别。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      category: z.enum(['activeTopic', 'pendingThought', 'memberImpression']).optional().describe('要清空的类别，缺省清空全部')
    },
    async ({ key, token, category }) => {
      try {
        const data = await agentApi('/api/socialV2/memory-clear', {
          method: 'POST',
          body: JSON.stringify({ key, category: category || '' }),
          headers: { 'x-agent-token': token }
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `记忆清空失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );

  server.tool(
    'qq_slang_query',
    '查看当前已确认的群聊黑话/梗/网络表达（只读）。返回已确认词条列表和格式化黑话表；遇到不熟悉的词可先查这里，再决定是否搜索/使用。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      q: z.string().optional().describe('可选搜索词，按词条/含义/用法/示例过滤')
    },
    async ({ key, token, q }) => {
      try {
        const query = q ? `&q=${encodeURIComponent(String(q))}` : '';
        const data = await agentApi(`/api/socialV2/slang/query?key=${encodeURIComponent(key)}${query}`, { headers: { 'x-agent-token': token } });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `查询黑话失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );

  server.tool(
    'qq_slang_submit',
    '把你在群里经常看到但不确定含义/用法的陌生词、黑话、梗或网络表达提交给管理员筛选。提交后进入候选库，管理员确认后会被写入黑话提示词，成为你后续可查询和使用的记忆。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      content: z.string().describe('要提交的陌生词/黑话/梗（最多 50 字）'),
      context: z.string().optional().describe('可选：你是在什么语境/哪条消息里看到的，帮助管理员判断')
    },
    async ({ key, token, content, context }) => {
      try {
        const data = await agentApi('/api/socialV2/slang/submit', {
          method: 'POST',
          body: JSON.stringify({ key, content, context: context || '' }),
          headers: { 'x-agent-token': token }
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `提交黑话失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );

}

export function registerBiliAndDouyinMcpTools({
  server,
  agentApi,
  agentApiLongPoll,
  serializeModelData,
  errorText,
  unquoteJsonString = (v) => v,
}) {
  // ── Bilibili 联动与看片安全工具集 ────────────────────────────────────────────
  server.tool(
    'bili_status',
    '查看当前 B 站（Bilibili）连接状态、已登录账号（昵称）、私信/评论发送开关与今日配额（只读）。主人会话可额外查看绑定 UID 与白名单。',
    {
      token: z.string().optional().describe('当前唤醒会话令牌（客户端免 CLI 模式下必填，见提示词【会话身份与令牌】）'),
    },
    async ({ token = '' } = {}) => {
      try {
        const tok = String(token || '').trim();
        const data = await agentApi('/api/bili/agent/status', {
          timeoutMs: 15000,
          ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `查询 B 站状态失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'qq_compose_music',
    '调用已安装的「AI 编曲工坊 (fluidsynth-composer)」受控通道：直接提交结构化多轨 MIDI 乐谱 JSON（不发进聊天框、不受单条消息字数截断限制），由宿主绑定当前会话并校验主人授权，在沙箱内编译 MIDI、调用 FluidSynth 渲染音频并按插件授权发回当前聊天。可选附带简短 replyText 与 throughSeq 一步收尾。',
    {
      key: z.string().describe('目标会话 key，例如 group:123456 或 private:123456'),
      token: z.string().describe('当前唤醒会话令牌（见提示词【会话身份与令牌】）'),
      score: z.union([
        z.record(z.any()),
        z.string(),
      ]).describe('结构化乐谱对象或 JSON 字符串：{ title, tempo: 30..240, timeSignature?: [4,4], tracks: [{ instrument, volume?: 0..127, notes: [[pitch, beat, duration, velocity?], ...] }] }'),
      replyText: z.string().max(400).optional().describe('可选：先向聊天发送的简短自然语言回复（切勿包含乐谱 JSON）'),
      throughSeq: z.number().int().nonnegative().optional().describe('可选：顺带标记已读的最大消息 seq，实现一步编曲发话收尾'),
    },
    async ({ key, token, score, replyText, throughSeq }) => {
      try {
        const tok = String(token || '').trim();
        const data = await agentApi('/api/socialV2/compose-music', {
          method: 'POST',
          timeoutMs: 125_000,
          ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
          body: {
            key: String(key || '').trim(),
            token: tok,
            score,
            ...(replyText ? { replyText: String(replyText) } : {}),
            ...(throughSeq !== undefined ? { throughSeq } : {}),
          },
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `编曲渲染或提交失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'bili_read_video',
    '读取 B 站视频的标题、UP主、统计、简介、官方/AI 中文字幕时间轴、热门评论，以及 FFmpeg 3×3 九宫格画面雪碧图或高清封面（只读）。当群友或主人在聊天/私信中发来 BV 号、av 号或 bilibili.com / b23.tv / bili2233.cn 链接（含 QQ 哔哩哔哩小程序卡片）时调用。默认 visual="auto" 会在视频无字幕时自动抽取 3×3 九宫格画面雪碧图（仅耗 1 张图 Token 即可看清分镜与硬字幕），有字幕时附带封面；也可显式传 visual="grid" 强制看九宫格画面。',
    {
      target: z.string().optional().describe('视频 BV 号（如 BV1xx411c7mD）、av 号或完整的 bilibili.com / b23.tv / bili2233.cn 视频链接（也可使用别名 bvid 或 url）'),
      bvid: z.string().optional().describe('target 的别名：视频 BV 号（如 BV1xx411c7mD）'),
      url: z.string().optional().describe('target 的别名：完整 bilibili.com / b23.tv / bili2233.cn 视频链接'),
      page: z.number().int().min(1).max(200).optional().describe('可选：多 P 视频的分集页码（默认取链接中的 ?p= 或第 1 集）'),
      visual: z.enum(['auto', 'grid', 'cover', 'none']).optional().describe('画面视觉模式：auto（默认，无字幕自动抽 3×3 九宫格雪碧图，有字幕附封面）、grid（强制抽取 3×3 九宫格画面）、cover（仅封面）、none（纯文本最省流）'),
      includeSubtitles: z.boolean().optional().describe('是否拉取视频字幕，默认 true'),
      includeComments: z.boolean().optional().describe('是否拉取热门评论，默认 true'),
      maxSubLines: z.number().int().min(10).max(400).optional().describe('最多返回多少行字幕，默认 120'),
      maxComments: z.number().int().min(1).max(30).optional().describe('最多返回多少条热评，默认 10'),
      token: z.string().optional().describe('当前唤醒会话令牌（客户端免 CLI 模式下必填，见提示词【会话身份与令牌】）'),
    },
    async ({ target, bvid, url, page, visual = 'auto', includeSubtitles = true, includeComments = true, maxSubLines = 120, maxComments = 10, token = '' }) => {
      try {
        const suppliedTargets = [target, bvid, url]
          .filter((v) => v !== undefined && String(v).trim() !== '')
          .map((v) => String(v).trim());
        if (suppliedTargets.length === 0) {
          return { content: [{ type: 'text', text: '读取 B 站视频失败：请提供 target、bvid 或 url 参数' }], isError: true };
        }
        if (new Set(suppliedTargets).size > 1) {
          return { content: [{ type: 'text', text: '读取 B 站视频失败：参数 target / bvid / url 传入了不一致的值，请只传一种写法' }], isError: true };
        }
        const resolvedTarget = suppliedTargets[0];
        const q = new URLSearchParams({
          target: resolvedTarget,
          ...(page ? { page: String(page) } : {}),
          visual: String(visual || 'auto'),
          subtitles: includeSubtitles === false ? '0' : '1',
          comments: includeComments === false ? '0' : '1',
          maxSubLines: String(maxSubLines),
          maxComments: String(maxComments),
        });
        const tok = String(token || '').trim();
        const data = await agentApi(`/api/bili/agent/video?${q.toString()}`, {
          timeoutMs: 55000,
          ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
        });
        const visualObj = data?.visual && typeof data.visual === 'object' ? data.visual : null;
        const textPayload = { ...data };
        if (visualObj) {
          // 剥离 base64 字段，改用原生多模态 image 块承载，节省百倍文本 Token！
          textPayload.visual = {
            mode: visualObj.mode,
            mimeType: visualObj.mimeType,
            bytes: visualObj.bytes,
            note: visualObj.note,
          };
        }
        const content = [{ type: 'text', text: serializeModelData(textPayload) }];
        if (visualObj?.base64 && visualObj?.mimeType) {
          content.push({
            type: 'image',
            mimeType: visualObj.mimeType,
            data: visualObj.base64,
          });
        }
        return { content };
      } catch (error) {
        return { content: [{ type: 'text', text: `读取 B 站视频失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'bili_search_videos',
    '按关键词在 B 站搜索相关视频列表（返回标题、BV号、UP主、播放量、时长与简介，只读）。',
    {
      keyword: z.string().optional().describe('搜索关键词（也可传 query）'),
      query: z.string().optional().describe('keyword 的别名：搜索关键词'),
      page: z.number().int().min(1).max(20).optional().describe('页码，默认 1'),
      limit: z.number().int().min(1).max(25).optional().describe('返回条数，默认 10'),
      token: z.string().optional().describe('当前唤醒会话令牌（客户端免 CLI 模式下必填，见提示词【会话身份与令牌】）'),
    },
    async ({ keyword, query, page = 1, limit = 10, token = '' }) => {
      try {
        const resolvedKeyword = String(keyword ?? query ?? '').trim();
        if (!resolvedKeyword) {
          return { content: [{ type: 'text', text: '搜索 B 站视频失败：请提供 keyword（或 query）搜索关键词' }], isError: true };
        }
        const q = new URLSearchParams({
          keyword: resolvedKeyword,
          page: String(page),
          limit: String(limit),
        });
        const tok = String(token || '').trim();
        const data = await agentApi(`/api/bili/agent/search?${q.toString()}`, {
          timeoutMs: 25000,
          ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `搜索 B 站视频失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'bili_get_inbox',
    '查看当前已登录 B 站账号收到的最新「回复我的」与「@ 我的」通知列表（只读）。',
    {
      kind: z.enum(['all', 'reply', 'at']).optional().describe('通知类型：all（全部）、reply（回复我的）、at（@我的），默认 all'),
      limit: z.number().int().min(1).max(40).optional().describe('返回条数，默认 15'),
      token: z.string().optional().describe('可选：当前唤醒会话令牌（见提示词【会话身份与令牌】）'),
    },
    async ({ kind = 'all', limit = 15, token = '' }) => {
      try {
        const q = new URLSearchParams({ kind, limit: String(limit) });
        const tok = String(token || '').trim();
        const data = await agentApi(`/api/bili/agent/inbox?${q.toString()}`, {
          timeoutMs: 25000,
          ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `读取 B 站收件箱失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'bili_get_dm_messages',
    '读取与主人（或白名单 B 站 UID）的最近 B 站私信聊天记录（只读，目标 UID 必须在控制台配置的白名单内）。',
    {
      mid: z.string().optional().describe('对方 B 站 UID；留空默认读取当前会话绑定好友或主人 UID'),
      limit: z.number().int().min(5).max(50).optional().describe('返回条数，默认 20'),
      token: z.string().optional().describe('可选：当前唤醒会话令牌（见提示词【会话身份与令牌】）'),
    },
    async ({ mid = '', limit = 20, token = '' }) => {
      try {
        const q = new URLSearchParams({ mid: String(mid || ''), limit: String(limit) });
        const tok = String(token || '').trim();
        const data = await agentApi(`/api/bili/agent/dm-history?${q.toString()}`, {
          timeoutMs: 25000,
          ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `读取 B 站私信记录失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'bili_send_dm',
    '向主人或白名单内的 B 站 UID 发送一条 B 站私信（支持纯文字、或附带表情包库中的 stickerId）。受控制台白名单与「允许发送 B 站私信」开关强制保护。',
    {
      toMid: z.string().optional().describe('收信人 B 站 UID；留空默认发送给当前会话绑定好友或主人 UID'),
      text: z.string().max(500).optional().describe('私信正文（单条不超过 500 字）'),
      stickerId: z.string().optional().describe('可选：附带一张表情包（来自 qq_list_stickers 的 id）'),
      token: z.string().optional().describe('可选：当前唤醒会话令牌（见提示词【会话身份与令牌】）'),
    },
    async ({ toMid = '', text = '', stickerId = '', token = '' }) => {
      try {
        const tok = String(token || '').trim();
        const data = await agentApi('/api/bili/agent/send-dm', {
          method: 'POST',
          ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
          body: JSON.stringify({
            toMid: String(toMid || ''),
            text: unquoteJsonString(String(text || '')),
            stickerId: String(stickerId || ''),
          }),
          timeoutMs: 35000,
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `发送 B 站私信失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'bili_reply_comment',
    '在 B 站视频或评论楼层下发表一条评论或二级回复（仅在控制台显式开启「允许发表公开 B 站评论/回复」且未超每日上限时可用）。',
    {
      bvid: z.string().optional().describe('视频 BV 号（如 BV1xx411c7mD）'),
      oid: z.string().optional().describe('评论区目标 oid（视频 aid 或动态 id；若给了 bvid 可省略）'),
      type: z.number().int().optional().describe('评论区类型：1 视频（默认），11 图文动态，17 文字动态'),
      root: z.string().optional().describe('二级回复必填：根评论 rpid'),
      parent: z.string().optional().describe('二级回复必填：被回复的目标评论 rpid'),
      message: z.string().min(1).max(1000).describe('评论或回复正文（纯文本，不要刷屏）'),
      stickerId: z.string().optional().describe('可选：附带一张表情包 id'),
      token: z.string().optional().describe('可选：当前唤醒会话令牌（见提示词【会话身份与令牌】）'),
    },
    async ({ bvid = '', oid = '', type = 1, root = '', parent = '', message, stickerId = '', token = '' }) => {
      try {
        const tok = String(token || '').trim();
        const data = await agentApi('/api/bili/agent/send-comment', {
          method: 'POST',
          ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
          body: JSON.stringify({
            bvid: String(bvid || ''),
            oid: String(oid || ''),
            type: Number(type) || 1,
            root: String(root || ''),
            parent: String(parent || ''),
            message: unquoteJsonString(String(message || '')),
            stickerId: String(stickerId || ''),
          }),
          timeoutMs: 35000,
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `发表 B 站评论失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  // ── 抖音自主观看与专用浏览器工具集（本地专用 Edge/Chrome CDP + 严格安全护栏） ──
  server.tool(
    'douyin_status',
    '读取抖音专用浏览器状态、当前正在播放的视频信息、北京时间时段预算、自主观看状态以及兴趣画像与观看记录摘要。',
    {
      token: z.string().optional().describe('可选：当前唤醒会话令牌（CLI 环境已自动注入，也可显式传入）'),
    },
    async ({ token = '' } = {}) => {
      try {
        const tok = String(token || '').trim();
        const data = await agentApi('/api/douyin/agent/status', {
          ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `读取抖音状态失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'douyin_open',
    '打开专用浏览器访问抖音推荐流（与日常浏览器资料隔离，入口视频默认暂停）；如需扫码登录或滑块验证，提醒用户直接在专用浏览器窗口手动完成。',
    {
      token: z.string().optional().describe('可选：当前唤醒会话令牌'),
    },
    async ({ token = '' } = {}) => {
      try {
        const tok = String(token || '').trim();
        const data = await agentApi('/api/douyin/agent/open', {
          method: 'POST',
          body: JSON.stringify({}),
          timeoutMs: 30000,
          ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `打开抖音专用浏览器失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'douyin_search',
    '在抖音网页版搜索关键词，并返回当前可见视频列表及索引 index。',
    {
      query: z.string().min(1).max(120).describe('要搜索的关键词'),
      token: z.string().optional().describe('可选：当前唤醒会话令牌'),
    },
    async ({ query, token = '' }) => {
      try {
        const tok = String(token || '').trim();
        const data = await agentApi('/api/douyin/agent/search', {
          method: 'POST',
          body: JSON.stringify({ query }),
          timeoutMs: 30000,
          ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `搜索抖音视频失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'douyin_open_video',
    '打开搜索结果（传 index）或公开抖音作品链接（https://www.douyin.com/video/<ID>）。',
    {
      index: z.number().int().min(0).optional().describe('douyin_search 返回列表中的 index'),
      url: z.string().optional().describe('抖音公开视频链接 https://www.douyin.com/video/...'),
      token: z.string().optional().describe('可选：当前唤醒会话令牌'),
    },
    async ({ index, url, token = '' }) => {
      try {
        const tok = String(token || '').trim();
        const data = await agentApi('/api/douyin/agent/open-video', {
          method: 'POST',
          body: JSON.stringify({ index, url }),
          timeoutMs: 30000,
          ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `打开抖音视频失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'douyin_open_live',
    '只读打开抖音直播间（https://live.douyin.com/<房间号>）或 B 站直播间（https://live.bilibili.com/<房间号>）。进入后仅支持用 douyin_observe 看画面与公屏弹幕、用 douyin_listen 听主播原声，禁止自动发直播弹幕或送礼。',
    {
      url: z.string().describe('抖音或 B 站直播间链接（https://live.douyin.com/<房间号> 或 https://live.bilibili.com/<房间号>）'),
      token: z.string().optional().describe('可选：当前唤醒会话令牌'),
    },
    async ({ url, token = '' }) => {
      try {
        const tok = String(token || '').trim();
        const data = await agentApi('/api/douyin/agent/open-live', {
          method: 'POST',
          body: JSON.stringify({ url }),
          timeoutMs: 30000,
          ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `打开直播间失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'douyin_next',
    '切换到下一条抖音视频，并返回新视频的标题、作者与播放状态。',
    {
      token: z.string().optional().describe('可选：当前唤醒会话令牌'),
    },
    async ({ token = '' } = {}) => {
      try {
        const tok = String(token || '').trim();
        const data = await agentApi('/api/douyin/agent/control', {
          method: 'POST',
          body: JSON.stringify({ action: 'next' }),
          timeoutMs: 20000,
          ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `切换下一条失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'douyin_previous',
    '切换到上一条抖音视频，并返回视频状态。',
    {
      token: z.string().optional().describe('可选：当前唤醒会话令牌'),
    },
    async ({ token = '' } = {}) => {
      try {
        const tok = String(token || '').trim();
        const data = await agentApi('/api/douyin/agent/control', {
          method: 'POST',
          body: JSON.stringify({ action: 'previous' }),
          timeoutMs: 20000,
          ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `切换上一条失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'douyin_pause_play',
    '暂停或播放当前正在看的抖音视频。',
    {
      action: z.enum(['pause', 'play']).describe('pause 暂停 / play 播放'),
      token: z.string().optional().describe('可选：当前唤醒会话令牌'),
    },
    async ({ action, token = '' }) => {
      try {
        const tok = String(token || '').trim();
        const data = await agentApi('/api/douyin/agent/control', {
          method: 'POST',
          body: JSON.stringify({ action }),
          timeoutMs: 15000,
          ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `控制播放状态失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'douyin_observe',
    '抓取当前抖音视频或正在观看的直播间多帧画面拼成故事板截图（若页面跨域限制则自动截取页面画面），并连同作者/主播/标题/可见公屏弹幕一起返回给视觉模型看懂真实画面。同样适用于正在观看的直播间（按需采样画面/公屏弹幕/主播原声）。',
    {
      seconds: z.number().min(1).max(12).optional().describe('采样观察秒数，默认 3 秒'),
      frames: z.number().int().min(1).max(8).optional().describe('抽帧格数，默认 6 格'),
      token: z.string().optional().describe('可选：当前唤醒会话令牌'),
    },
    async ({ seconds = 3, frames = 6, token = '' }) => {
      try {
        const tok = String(token || '').trim();
        const data = await agentApi('/api/douyin/agent/observe', {
          method: 'POST',
          body: JSON.stringify({ seconds, frames }),
          timeoutMs: 35000,
          ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
        });
        const content = [];
        const meta = {
          ok: true,
          frameCount: data?.frameCount || 0,
          fallbackScreenshot: Boolean(data?.fallbackScreenshot),
          state: data?.state || null,
        };
        content.push({ type: 'text', text: serializeModelData(meta) });
        if (data?.storyboardBase64) {
          content.push({
            type: 'image',
            mimeType: data?.mimeType || 'image/jpeg',
            data: data.storyboardBase64,
          });
        }
        return { content };
      } catch (error) {
        return { content: [{ type: 'text', text: `抓取抖音画面失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'douyin_watch_control',
    '启动/停止有限时长自主刷抖音（严格受控制台北京时间时段与单轮分钟上限限制，遇验证立即停机），或生成今日 Markdown 观看日报。',
    {
      action: z.enum(['start', 'stop', 'report']).describe('start 开始自主观看 / stop 停止并暂停 / report 生成今日观看日报'),
      date: z.string().optional().describe('仅 report 可选：指定日期 YYYY-MM-DD'),
      token: z.string().optional().describe('可选：当前唤醒会话令牌'),
    },
    async ({ action, date = '', token = '' }) => {
      try {
        const tok = String(token || '').trim();
        const data = await agentApi('/api/douyin/agent/watch', {
          method: 'POST',
          body: JSON.stringify({ action, date }),
          timeoutMs: 30000,
          ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `执行抖音观看控制失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'douyin_listen',
    '录制当前抖音视频或直播间 1~10 秒原声音轨（不读取麦克风）落盘为受控音频 filePath；直接调用 read_file(Path=filePath) 即可用 Gemini 原生收听视频对白、主播声音、语调和 BGM。同样适用于正在观看的直播间（按需采样画面/公屏弹幕/主播原声）。',
    {
      seconds: z.number().min(1).max(10).optional().describe('录制音轨秒数，范围 1~10，默认 8 秒'),
      token: z.string().optional().describe('可选：当前唤醒会话令牌'),
    },
    async ({ seconds = 8, token = '' }) => {
      try {
        const tok = String(token || '').trim();
        const data = await agentApi('/api/douyin/agent/listen', {
          method: 'POST',
          body: JSON.stringify({ seconds }),
          timeoutMs: 35000,
          ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
        });
        const lines = [];
        if (data?.filePath) {
          lines.push(`[抖音原声音轨已就绪 (${data.mimeType || 'audio/webm'}, ${Math.round((data.bytes || 0) / 1024)}KB, ${data.durationSec || seconds}s)] 如需直接听人物对白、语调或 BGM，请调用 read_file(Path=${JSON.stringify(data.filePath)})。`);
        }
        lines.push(serializeModelData({
          ok: Boolean(data?.ok),
          filePath: data?.filePath || '',
          durationSec: data?.durationSec || seconds,
          state: data?.state || null,
        }));
        return { content: [{ type: 'text', text: lines.join('\n') }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `录制抖音视频原声失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'douyin_window_mode',
    '仅针对抖音专用浏览器窗口切换静默最小化 (minimized) 或还原显示 (normal)，不会影响用户其他应用窗口。',
    {
      mode: z.enum(['minimized', 'normal']).describe('minimized 静默最小化 / normal 还原显示'),
      token: z.string().optional().describe('可选：当前唤醒会话令牌'),
    },
    async ({ mode, token = '' }) => {
      try {
        const tok = String(token || '').trim();
        const data = await agentApi('/api/douyin/agent/window', {
          method: 'POST',
          body: JSON.stringify({ mode }),
          timeoutMs: 15000,
          ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `切换抖音专用浏览器窗口状态失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'douyin_social_status',
    '查看抖音站内社交外发白名单（allowedFriends）、各项开关（默认全关闭）、今日已执行账本及熔断暂停状态。',
    {
      token: z.string().optional().describe('可选：当前唤醒会话令牌'),
    },
    async ({ token = '' } = {}) => {
      try {
        const tok = String(token || '').trim();
        const data = await agentApi('/api/douyin/agent/social', {
          method: 'POST',
          body: JSON.stringify({ action: 'status' }),
          timeoutMs: 15000,
          ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `读取抖音社交外发状态失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'douyin_forward_video',
    '在开启对应开关且目标好友精确命中许可白名单（allowedFriends）且未超今日限额与熔断时，将当前抖音视频转发给该好友。',
    {
      recipientName: z.string().min(1).max(40).describe('精确匹配许可白名单中的抖音好友昵称'),
      token: z.string().optional().describe('可选：当前唤醒会话令牌'),
    },
    async ({ recipientName, token = '' }) => {
      try {
        const tok = String(token || '').trim();
        const data = await agentApi('/api/douyin/agent/social', {
          method: 'POST',
          body: JSON.stringify({ action: 'forward', recipientName }),
          timeoutMs: 25000,
          ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `转发抖音视频失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'douyin_comment_video',
    '在开启对应开关且未超每日限额与熔断时，在当前抖音视频下发表单条公开评论（每条视频 videoId 永久仅允许评论一次；支持通过 mentions 或正文 @{昵称} 触发真实 @ 提及）。',
    {
      text: z.string().min(1).max(120).describe('公开评论内容（<=120 字，可用 @{昵称} 标记 @ 位置）'),
      mentions: z.array(z.string().min(1).max(60)).max(3).optional().describe('可选：需要真实触发抖音 @ 弹窗选中的用户昵称列表（最多 3 个）'),
      token: z.string().optional().describe('可选：当前唤醒会话令牌'),
    },
    async ({ text, mentions, token = '' }) => {
      try {
        const tok = String(token || '').trim();
        const data = await agentApi('/api/douyin/agent/social', {
          method: 'POST',
          body: JSON.stringify({ action: 'comment', text, ...(Array.isArray(mentions) && mentions.length ? { mentions } : {}) }),
          timeoutMs: 25000,
          ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `发表抖音公开评论失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'douyin_reply_dm',
    '在开启抖音自动回复/聊天开关（allowAutoReply）、目标好友精确命中许可白名单（allowedFriends）且未超今日限额与熔断时，在抖音网页版私信/群聊内发送一条聊天消息（群聊支持通过 mentions 或正文 @{昵称} 触发真实 @ 提及）。',
    {
      recipientName: z.string().min(1).max(40).describe('精确匹配许可白名单中的抖音好友或群聊名称'),
      text: z.string().min(1).max(180).describe('回复聊天文本（<=180 字，可用 @{昵称} 标记 @ 位置）'),
      mentions: z.array(z.string().min(1).max(60)).max(3).optional().describe('可选：需要真实触发抖音 @ 弹窗选中的群友昵称列表（最多 3 个）'),
      token: z.string().optional().describe('可选：当前唤醒会话令牌'),
    },
    async ({ recipientName, text, mentions, token = '' }) => {
      try {
        const tok = String(token || '').trim();
        const data = await agentApi('/api/douyin/agent/reply', {
          method: 'POST',
          body: JSON.stringify({ recipientName, text, ...(Array.isArray(mentions) && mentions.length ? { mentions } : {}) }),
          timeoutMs: 25000,
          ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `发送抖音私信聊天失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

}
