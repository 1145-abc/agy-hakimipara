// OneBot 安全网关扩展工具子模块：网图/生图/合并转发、日程提醒/主动关怀、网易云一起听与群管/QQ空间 (src/onebot-mcp/extended-agent-tools.js)
import { z } from 'zod';

export function registerExtendedMediaTools({ server, cfg, agentApi, agentApiLongPoll, errorText, serializeModelData }) {
  if (cfg.socialV2?.tools?.sendWebImage !== false) {
  server.tool(
    'qq_send_web_image',
    '通过公网 http(s) 图片链接直接把图片发到当前 QQ 会话（先用 web_image_search 搜图，或发送聊天/网页里的公网图片 URL）。桥接内置 SSRF 防护、PNG/JPEG/GIF/WebP 魔数校验与防盗链 fallbackUrl 自动兜底；支持带 throughSeq 一步收尾。如果搜到特别好用的梗图，也可以顺便用 qq_collect_sticker 传 imageUrl 收藏入库。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      imageUrl: z.string().describe('目标公网 http(s) 图片 URL（可填 web_image_search 返回的 imageUrl）'),
      fallbackUrl: z.string().optional().describe('可选，备用/防盗链兜底图片 URL（推荐填 web_image_search 返回的 thumbUrl）'),
      caption: z.string().optional().describe('可选，随图附带的一句简短配文（不超过 300 字）'),
      replyToMessageId: z.union([z.string(), z.number()]).optional().describe('可选，引用/回复某条消息的 messageId 或 seq'),
      atUserId: z.union([z.string(), z.number()]).optional().describe('可选，顺便 @ 某位群友的 QQ 号'),
      throughSeq: z.number().optional().describe('可选，若发图即完成本轮回复，传入快照 readThroughSeq 一步标已读收尾')
    },
    async ({ key, token, imageUrl, fallbackUrl, caption, replyToMessageId, atUserId, throughSeq }) => {
      try {
        const body = { key, imageUrl };
        if (fallbackUrl) body.fallbackUrl = fallbackUrl;
        if (caption) body.caption = caption;
        if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
          body.replyToMessageId = String(replyToMessageId).trim();
        }
        if (atUserId !== undefined && atUserId !== null && String(atUserId).trim() !== '') {
          body.atUserId = String(atUserId).trim();
        }
        if (throughSeq !== undefined && throughSeq !== null) {
          body.throughSeq = throughSeq;
        }
        const data = await agentApi('/api/socialV2/send-web-image', {
          method: 'POST',
          body: JSON.stringify(body),
          headers: { 'x-agent-token': token },
          timeoutMs: 90000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `发送网络图片失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.tools?.sendGeneratedImage !== false) {

  function normalizeCodexShape(raw) {
    const s = String(raw || '').trim().toLowerCase();
    if (!s) return '1:1 square';
    if (s.includes('9:16') || s.includes('3:4') || s.includes('vertical') || s.includes('portrait') || s.includes('竖')) {
      return '9:16 vertical';
    }
    if (s.includes('16:9') || s.includes('4:3') || s.includes('landscape') || s.includes('horizontal') || s.includes('横')) {
      return '16:9 landscape';
    }
    return '1:1 square';
  }

  server.tool(
    'qq_codex_generate_image',
    '调用本机 OpenAI Codex 内置生图工具（image_gen，严格只读沙箱）生成高清图片或基于群聊/本地参考图库重绘改图，并在生成完成后直接发送到当前 QQ 会话（一步到位，无需再调 qq_send_generated_image）。若控制台「本地画图参考图库」中存在匹配标签，后端会自动按标签附带对应本地参考图；当群友/管理员明确要求「用 Codex / GPT 画图」或需要参考某条群消息里的图片做二创改图时优先使用本工具。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      prompt: z.string().min(2).max(3000).describe('详细的画面视觉描述（推荐用清晰的英文或中文描述构图、画风、人物特征与光影；若带了 referenceMessageIds，可用 image 1 / image 2 指代参考图）'),
      shape: z.string().optional().describe('画幅比例，支持 "1:1 square"（默认）、"16:9 landscape"（横屏）、"9:16 vertical"（竖屏/portrait）'),
      referenceMessageIds: z.array(z.union([z.string(), z.number()])).max(3).optional().describe('可选，参考图所在的群消息 messageId 列表（最多 3 条），用于按群友发的设计图/原图进行二创改图'),
      referenceTagIds: z.array(z.string()).max(3).optional().describe('可选，手动指定要附带的本地画图参考图库 ID 列表（最多 3 个）'),
      disableAutoRef: z.boolean().optional().describe('可选，设为 true 可在本次调用临时关闭按标签自动参考本地图库'),
      replyToMessageId: z.union([z.string(), z.number()]).optional().describe('可选，发图时引用/回复某条消息的 messageId'),
      atUserId: z.union([z.string(), z.number()]).optional().describe('可选，发图时顺便 @ 某位群友的 QQ 号'),
    },
    async ({ key, token, prompt, shape, referenceMessageIds, referenceTagIds, disableAutoRef, replyToMessageId, atUserId }) => {
      try {
        const body = {
          key,
          prompt,
          shape: normalizeCodexShape(shape),
          referenceMessageIds: Array.isArray(referenceMessageIds) ? referenceMessageIds.map(String) : [],
        };
        if (Array.isArray(referenceTagIds) && referenceTagIds.length > 0) {
          body.referenceTagIds = referenceTagIds.map((x) => String(x ?? '').trim()).filter(Boolean).slice(0, 3);
        }
        if (disableAutoRef === true) {
          body.disableAutoRef = true;
        }
        if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
          body.replyToMessageId = String(replyToMessageId).trim();
        }
        if (atUserId !== undefined && atUserId !== null && String(atUserId).trim() !== '') {
          body.atUserId = String(atUserId).trim();
        }
        const data = await agentApiLongPoll('/api/socialV2/codex-generate-image', {
          method: 'POST',
          body: JSON.stringify(body),
          headers: { 'x-agent-token': token },
          timeoutMs: 150000,
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `Codex 生图失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.stickerNote !== false) {
  server.tool(
    'qq_sticker_note',
    '给一个收藏表情记录你自己的理解/备注/标签/用法，供以后选择表情时参考。这是本地记忆，不会修改 QQ 账号的官方备注；适合对没有备注的表情看图后记住含义。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      stickerId: z.string().describe('表情标识：emoji_id / md5 / 图片 URL（来自 qq_list_stickers）'),
      note: z.string().optional().describe('你理解的表情含义/适合场景，最多 200 字'),
      tags: z.array(z.string()).optional().describe('可选标签，如 ["嘲讽","笑哭","怼人"]'),
      usage: z.string().optional().describe('可选用法说明，最多 200 字')
    },
    async ({ key, token, stickerId, note, tags, usage }) => {
      try {
        const payload = { key, stickerId: String(stickerId) };
        if (note !== undefined && note !== null) payload.note = String(note);
        if (tags !== undefined && tags !== null) payload.tags = Array.isArray(tags) ? tags.map(String) : [];
        if (usage !== undefined && usage !== null) payload.usage = String(usage);
        const data = await agentApi('/api/socialV2/sticker-note', {
          method: 'POST',
          body: JSON.stringify(payload),
          headers: { 'x-agent-token': token }
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `记录表情备注失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.setStickerRemark !== false) {
  server.tool(
    'qq_set_sticker_remark',
    '修改 QQ 账号里收藏表情的官方备注（desc）。这是写操作，会直接影响 QQ 账号的表情备注；仅在管理员明确允许（socialV2.tools.setStickerRemark=true）时可用。一般优先用 qq_sticker_note 记录自己的理解，不要随意改官方备注。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      stickerId: z.string().describe('表情标识：emoji_id / md5 / 图片 URL（来自 qq_list_stickers）'),
      remark: z.string().describe('新的表情备注，最多 50 字')
    },
    async ({ key, token, stickerId, remark }) => {
      try {
        const data = await agentApi('/api/socialV2/sticker-remark', {
          method: 'POST',
          body: JSON.stringify({ key, stickerId: String(stickerId), remark: String(remark || '') }),
          headers: { 'x-agent-token': token }
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `修改表情备注失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

// ── 合并转发消息查看工具（二代仿真模式） ────────────────────────────────────
if (cfg.socialV2?.tools?.getForwardMsg !== false) {
  server.tool(
    'qq_get_forward_msg',
    '查看当前会话中出现的合并转发消息/聊天记录内容（只读）。当消息文本里出现 `[转发消息 id=...]`，或 `qq_get_unread_messages` / `qq_get_recent_messages` / `qq_get_message_detail` 返回的某条消息带 `forwardIds` / `hasForward: true` 时调用。只能查看当前会话确实收到过的转发消息 id，不能任意读取。返回内容会包含每条消息的 text、media（图片/表情/视频/语音元数据）与 nestedForwardIds：如果合并转发里有图片，会直接把最多 5 张图片以图像内容返回给视觉模型；如果合并转发里有视频，会自动拉取压缩到受控缓存目录并返回 `filePath`（拿到后请立即调用内置 `read_file(Path=filePath)` 原生观看连续画面与声音，或按节点 `mediaMessageId` 调 `qq_get_message_video`）；如果有嵌套合并转发，会附带嵌套 id 与预览。',
    {
      key: z.string().describe('会话 key，格式 qq:group:群号、qq:private:QQ号 或 wechat:group:ID（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
      id: z.union([z.string(), z.number()]).describe('合并转发消息 id（来自消息里的 [转发消息 id=...] 或 forwardIds 数组；也兼容 forwardId/messageId 别名）')
    },
    async ({ key, token, id }) => {
      try {
        const q = new URLSearchParams({ key, id: String(id) });
        const data = await agentApi(`/api/socialV2/forward-message?${q.toString()}`, {
          headers: { 'x-agent-token': token },
          timeoutMs: 120000
        });
        const content = [{ type: 'text', text: serializeModelData(data) }];
        // 收集所有层级的图片/表情与短视频元数据（含嵌套预览），图片最多 5 张、视频最多 2 段。
        const images = [];
        const videos = [];
        const seen = new Set();
        const collectMedia = (msgs) => {
          if (!Array.isArray(msgs)) return;
          for (const m of msgs) {
            if (!m || typeof m !== 'object') continue;
            for (const media of Array.isArray(m.media) ? m.media : []) {
              if (!media || typeof media !== 'object') continue;
              if (media.kind === 'audio') continue;
              const rawRef = media.url || media.file || media.fileId || media.faceId || '';
              if (!rawRef) continue;
              const dedupKey = `${media.kind || 'image'}:${rawRef}`;
              if (seen.has(dedupKey)) continue;
              seen.add(dedupKey);
              if (media.kind === 'video') {
                videos.push(media);
              } else {
                images.push(media);
              }
            }
          }
        };
        collectMedia(data?.messages);
        if (Array.isArray(data?.nestedPreviews)) {
          for (const np of data.nestedPreviews) collectMedia(np?.messages);
        }
        const MAX_IMAGES = 5;
        const MAX_VIDEOS = 2;
        const pickedImages = images.slice(0, MAX_IMAGES);
        const pickedVideos = videos.slice(0, MAX_VIDEOS);
        const imageTexts = [];
        const videoTexts = [];
        const fetchForwardMediaBatch = (batch) => agentApi('/api/socialV2/forward-media', {
          method: 'POST',
          body: JSON.stringify({ key, media: batch }),
          headers: { 'x-agent-token': token },
          timeoutMs: 180000,
        });

        if (pickedImages.length || pickedVideos.length) {
          try {
            let mediaImages = [];
            let mediaVideos = [];
            if (pickedImages.length + pickedVideos.length <= 5) {
              const mediaRes = await fetchForwardMediaBatch([...pickedImages, ...pickedVideos]);
              mediaImages = Array.isArray(mediaRes?.images) ? mediaRes.images : [];
              mediaVideos = Array.isArray(mediaRes?.videos) ? mediaRes.videos : [];
            } else {
              const [imgRes, vidRes] = await Promise.all([
                pickedImages.length ? fetchForwardMediaBatch(pickedImages) : Promise.resolve(null),
                pickedVideos.length ? fetchForwardMediaBatch(pickedVideos) : Promise.resolve(null),
              ]);
              mediaImages = Array.isArray(imgRes?.images) ? imgRes.images : [];
              mediaVideos = Array.isArray(vidRes?.videos) ? vidRes.videos : [];
            }
            for (const img of mediaImages) {
              if (img?.data && img?.mimeType) {
                content.push({ type: 'image', mimeType: img.mimeType, data: img.data });
                imageTexts.push(`[转发内图片${img.index != null ? ' ' + img.index : ''}${img.text ? ' ' + img.text : ''}]`);
              } else {
                imageTexts.push(`[转发内图片${img.index != null ? ' ' + img.index : ''}（${img.text || '获取失败'}）]`);
              }
            }
            for (const v of mediaVideos) {
              const sumTag = v?.summary ? ` (${v.summary})` : '';
              if (v?.ok && v.mode === 'grid' && v.data && v.mimeType) {
                content.push({ type: 'image', mimeType: v.mimeType, data: v.data });
                videoTexts.push(`[转发内视频${v.index != null ? ' ' + v.index : ''}${sumTag} 九宫格画面 (${Math.round((v.bytes || 0) / 1024)}KB)]`);
              } else if (v?.ok && v.filePath) {
                videoTexts.push(`[转发内视频${v.index != null ? ' ' + v.index : ''}${sumTag} 已就绪 (${v.mimeType}, ${Math.round((v.bytes || 0) / 1024)}KB)] 请立即调用 read_file(Path=${JSON.stringify(v.filePath)}) 原生观看视频画面与声音！`);
              } else {
                videoTexts.push(`[转发内视频${v.index != null ? ' ' + v.index : ''}${sumTag}（获取失败：${v?.error || '未知原因'}）]`);
              }
            }
          } catch (error) {
            if (pickedImages.length) imageTexts.push(`[转发内图片（批量获取失败：${error?.message ?? error}）]`);
            if (pickedVideos.length) videoTexts.push(`[转发内视频（获取失败：${error?.message ?? error}）]`);
          }
        }
        const headerBlocks = [];
        if (videoTexts.length) {
          headerBlocks.push(`合并转发 ${id} 的视频内容（${videoTexts.length} 项）：\n${videoTexts.join('\n')}`);
        }
        if (imageTexts.length) {
          headerBlocks.push(`合并转发 ${id} 的图片内容（${imageTexts.length} 项）：\n${imageTexts.join('\n')}`);
        }
        if (headerBlocks.length) {
          content.unshift({ type: 'text', text: headerBlocks.join('\n\n') });
        }
        return { content };
      } catch (error) {
        return { content: [{ type: 'text', text: `查看合并转发失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
  }

  // ── 微信 4.x 原生拍一拍与工作区文件投递工具（净室实现） ─────────────────────
  if (cfg.socialV2?.tools?.sendPoke !== false) {
    server.tool(
      'wechat_pat',
      '在微信 4.x 会话中发送微信「拍一拍」（群聊或私聊）。群聊可传 targetUserId 指定要拍的群友昵称（省略则自动回拍最近发言人）；单拍不发文字时推荐顺带传 throughSeq 一步完成已读收尾。',
      {
        key: z.string().describe('微信会话 key，格式 wechat:group:ID 或 wechat:private:ID'),
        token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
        targetUserId: z.union([z.string(), z.number()]).optional().describe('可选：群聊要拍的群友微信昵称（兼容 targetName 别名；省略则自动回拍最近发言人）'),
        throughSeq: z.union([z.number(), z.string()]).optional().describe('可选：顺带确认已读的水位 readThroughSeq，单拍不说话时一步收尾'),
      },
      async ({ key, token, targetUserId, throughSeq }) => {
        try {
          const data = await agentApi('/api/socialV2/send-poke', {
            method: 'POST',
            body: JSON.stringify({
              key,
              targetUserId: targetUserId != null ? String(targetUserId) : '',
              ...(throughSeq !== undefined && throughSeq !== null && String(throughSeq).trim() !== ''
                ? { throughSeq: Number.isFinite(Number(throughSeq)) ? Number(throughSeq) : throughSeq }
                : {}),
            }),
            headers: { 'x-agent-token': token },
            timeoutMs: 60000,
          });
          return { content: [{ type: 'text', text: serializeModelData(data) }] };
        } catch (error) {
          return { content: [{ type: 'text', text: `微信拍一拍失败：${error?.message ?? error}` }], isError: true };
        }
      },
    );
  }

  if (cfg.socialV2?.tools?.sendGeneratedImage !== false) {
    server.tool(
      'wechat_send_file',
      '向当前微信 4.x 会话发送受控安全目录内的本地文件或高清原图（仅限 cat-workspace/、生图目录 brain/ 或 media-cache/ 下的非敏感文件，最大 25MB）。可选附带 caption 简短说明与 throughSeq 一步标已读收尾。',
      {
        key: z.string().describe('微信会话 key，格式 wechat:group:ID 或 wechat:private:ID'),
        token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
        filePath: z.string().min(1).max(600).describe('待发送文件本地路径（支持 cat-workspace/ 相对路径或受控目录绝对路径）'),
        fileName: z.string().max(96).optional().describe('可选：发到微信时展示的文件名'),
        caption: z.string().max(300).optional().describe('可选：随文件一起发出的简短说明文字'),
        throughSeq: z.union([z.number(), z.string()]).optional().describe('可选：传入快照 readThroughSeq 一步标已读收尾'),
      },
      async ({ key, token, filePath, fileName, caption, throughSeq }) => {
        try {
          const body = { key, filePath: String(filePath || '').trim() };
          if (fileName) body.fileName = String(fileName).trim();
          if (caption) body.caption = String(caption).trim();
          if (throughSeq !== undefined && throughSeq !== null && String(throughSeq).trim() !== '') {
            body.throughSeq = Number.isFinite(Number(throughSeq)) ? Number(throughSeq) : throughSeq;
          }
          const data = await agentApi('/api/socialV2/wechat-send-file', {
            method: 'POST',
            body: JSON.stringify(body),
            headers: { 'x-agent-token': token },
            timeoutMs: 120000,
          });
          return { content: [{ type: 'text', text: serializeModelData(data) }] };
        } catch (error) {
          return { content: [{ type: 'text', text: `发送微信文件失败：${error?.message ?? error}` }], isError: true };
        }
      },
    );
  }
}

export function registerScheduleNcmAndAdminTools({
  server,
  cfg,
  getConfig,
  agentApi,
  serializeModelData,
  RAW_SELF_KEY_ENV,
  SELF_KEY,
  SELF_KEY_DENIAL,
  canonicalKey,
  resolveBoundKey,
  isOwnerChatSelfKeyForMcp,
  detectDefaultGroupAdminActive,
}) {
if (cfg.socialV2?.tools?.reminders !== false) {
  server.tool(
    'qq_reminder_add',
    '设置跨会话持久化每日闹钟或定时提醒（写入独立文件 state/reminders.json，即使上下文瘦身、重置会话或重启插件都不会丢失）。每天/工作日/单次到点会自动唤醒当前会话发消息提醒对方。',
    {
      key: z.string().describe('当前会话 key，格式 qq:group:群号 或 qq:private:QQ号（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('当前会话令牌'),
      scheduleType: z.enum(['daily', 'weekdays', 'once']).describe('周期类型：daily=每天，weekdays=仅周一至周五，once=指定日期单次'),
      time: z.string().describe('北京时间触发时间，格式 HH:MM（24小时制，如 07:30 或 21:00）'),
      message: z.string().min(1).max(200).describe('到点提醒内容/待办事项（如：叫主人起床、提醒喝水吃药）'),
      date: z.string().optional().describe('仅 scheduleType="once" 可选：YYYY-MM-DD；留空自动顺延今日未过时间或明日'),
      speakVoice: z.boolean().optional().describe('是否期望到点时顺便发一条语音条（仅控制台启用了 TTS 时生效）'),
    },
    async ({ key, token, scheduleType, time, message, date, speakVoice = false }) => {
      try {
        const data = await agentApi('/api/socialV2/reminders/add', {
          method: 'POST',
          headers: { 'x-agent-token': token },
          body: JSON.stringify({ key: resolveBoundKey(key) || canonicalKey(key), scheduleType, time, message, date, speakVoice: Boolean(speakVoice) }),
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `设定持久化闹钟失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'qq_reminder_list',
    '查询当前 QQ 会话已保存的持久化闹钟与定时提醒列表（包含 id、时间、周期、内容与启用状态）。',
    {
      key: z.string().describe('当前会话 key，格式 qq:group:群号 或 qq:private:QQ号（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('当前会话令牌'),
    },
    async ({ key, token }) => {
      try {
        const q = new URLSearchParams({ key: resolveBoundKey(key) || canonicalKey(key) });
        const data = await agentApi(`/api/socialV2/reminders?${q.toString()}`, {
          headers: { 'x-agent-token': token },
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `查询持久化闹钟失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'qq_reminder_remove',
    '删除当前 QQ 会话的一条持久化闹钟或定时提醒（按 qq_reminder_list 返回的 id 删除）。',
    {
      key: z.string().describe('当前会话 key，格式 qq:group:群号 或 qq:private:QQ号（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('当前会话令牌'),
      id: z.string().min(1).describe('要删除的提醒 id（如 rem_a1b2c3d4）'),
    },
    async ({ key, token, id }) => {
      try {
        const data = await agentApi('/api/socialV2/reminders/remove', {
          method: 'POST',
          headers: { 'x-agent-token': token },
          body: JSON.stringify({ key: resolveBoundKey(key) || canonicalKey(key), id: String(id || '').trim() }),
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `删除持久化闹钟失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );
}

if (cfg.socialV2?.enabled !== false) {
  server.tool(
    'qq_schedule_view',
    '查看你自己（猫猫）的 AGY 每日日程完整安排（今天/明天/昨天几点在哪、做什么、穿什么、手边有什么）。当群友问你今天有什么安排、刚才在干嘛、穿什么出门时调用。',
    {
      key: z.string().describe('当前会话 key，格式 qq:group:群号 或 qq:private:QQ号（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('当前会话令牌'),
      day: z.enum(['today', 'tomorrow', 'yesterday']).optional().describe('查看哪一天的日程，默认 today'),
    },
    async ({ key, token, day = 'today' }) => {
      try {
        const q = new URLSearchParams({ key: resolveBoundKey(key) || canonicalKey(key), day });
        const data = await agentApi(`/api/socialV2/schedule-view?${q.toString()}`, {
          headers: { 'x-agent-token': token },
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `查看每日日程失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'qq_schedule_adjust',
    '临时调整你自己（猫猫）的今日/明日日程计划（例如被群友约出去玩、临时换了一套衣服、决定加班或摸鱼宅家），改动会持久化并在之后对话与自拍穿搭联动中生效。',
    {
      key: z.string().describe('当前会话 key，格式 qq:group:群号 或 qq:private:QQ号（原样透传唤醒消息里的会话 key）'),
      token: z.string().describe('当前会话令牌'),
      activity: z.string().min(1).max(140).describe('调整后在做什么'),
      start: z.string().optional().describe('可选开始时间 HH:MM（不填则自动修改当前时段）'),
      end: z.string().optional().describe('可选结束时间 HH:MM'),
      scene: z.string().optional().describe('可选所在场景/地点'),
      outfit: z.string().optional().describe('可选穿搭名（会尽量对齐 AGY 生图工作室衣柜）'),
      outfitNote: z.string().optional().describe('可选穿搭细节备注'),
      reason: z.string().optional().describe('可选变动原因（例如：临时答应群友去看电影）'),
    },
    async ({ key, token, activity, start, end, scene, outfit, outfitNote, reason }) => {
      try {
        const payload = { key: resolveBoundKey(key) || canonicalKey(key), activity };
        if (start !== undefined) payload.start = start;
        if (end !== undefined) payload.end = end;
        if (scene !== undefined) payload.scene = scene;
        if (outfit !== undefined) payload.outfit = outfit;
        if (outfitNote !== undefined) payload.outfitNote = outfitNote;
        if (reason !== undefined) payload.reason = reason;
        const data = await agentApi('/api/socialV2/schedule-adjust', {
          method: 'POST',
          headers: { 'x-agent-token': token },
          body: JSON.stringify(payload),
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `调整每日日程失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );

  server.tool(
    'qq_owner_proactive_control',
    '管理员私聊主动搭话、休眠开关、三档事件催促闹钟与 6 时段作息权重自主控制工具（仅管理员 QQ 私聊可用）。',
    {
      key: z.string().describe('当前管理员私聊会话 key，格式 qq:private:QQ号'),
      token: z.string().describe('当前会话令牌'),
      action: z.enum(['status', 'enter_sleep', 'cancel_sleep', 'create_alarm', 'cancel_alarm', 'adjust_slot']).describe('操作类型：status查看状态 / enter_sleep开启休眠并设早安催醒 / cancel_sleep取消休眠 / create_alarm创建低中高三档催促闹钟 / cancel_alarm结束闹钟 / adjust_slot根据主人作息调整6时段权重'),
      tier: z.enum(['sleep', 'low', 'mid', 'high']).optional().describe('档位：create_alarm 用 low/mid/high；adjust_slot 用 sleep/low/mid/high'),
      title: z.string().max(120).optional().describe('闹钟提醒事项内容（create_alarm / enter_sleep 时填）'),
      delayMin: z.number().min(1).max(1440).optional().describe('几分钟后触发（如十分钟后填 10；高档默认 30 分钟可不填）'),
      targetTime: z.string().max(32).optional().describe('明确北京时间点，如 "08:00" 或 "2026-12-11 08:00"'),
      alarmDelayMin: z.number().min(1).max(1440).optional().describe('enter_sleep 时自定义早安闹钟分钟数（不填默认按设置页小时数）'),
      alarmId: z.string().optional().describe('cancel_alarm 时传入要结束的闹钟 ID'),
      slotIndex: z.number().int().min(0).max(5).optional().describe('adjust_slot 时传入 0~5 对应 6 个时段'),
      name: z.string().max(20).optional().describe('adjust_slot 时可选更新时段名称'),
      reason: z.string().max(100).optional().describe('可选说明原因（写入运行日志）'),
    },
    async ({ key, token, action, tier, title, delayMin, targetTime, alarmDelayMin, alarmId, slotIndex, name, reason }) => {
      try {
        const payload = { key: resolveBoundKey(key) || canonicalKey(key), action };
        if (tier !== undefined) payload.tier = tier;
        if (title !== undefined) payload.title = title;
        if (delayMin !== undefined) payload.delayMin = delayMin;
        if (targetTime !== undefined) payload.targetTime = targetTime;
        if (alarmDelayMin !== undefined) payload.alarmDelayMin = alarmDelayMin;
        if (alarmId !== undefined) payload.alarmId = alarmId;
        if (slotIndex !== undefined) payload.slotIndex = slotIndex;
        if (name !== undefined) payload.name = name;
        if (reason !== undefined) payload.reason = reason;
        const data = await agentApi('/api/socialV2/owner-proactive/agent-control', {
          method: 'POST',
          headers: { 'x-agent-token': token },
          body: JSON.stringify(payload),
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `私聊作息/闹钟控制失败：${error?.message ?? error}` }], isError: true };
      }
    },
  );
}

// ── 网易云音乐「一起听」与歌曲链接高潮试听工具集 ──────────────────────────────
server.tool(
  'ncm_room_join',
  '创建网易云音乐「一起听」房间，或接受主人发来的邀请链接/短链/roomId 加入一起听房间（仅主人私聊或桌面端可用）。',
  {
    input: z.string().optional().describe('可选：一起听邀请链接、163cn.tv 短链、分享文案或 roomId；留空则主动创建新房间并返回邀请链接'),
    key: z.string().optional().describe('可选：当前会话 key'),
    token: z.string().optional().describe('可选：当前会话令牌'),
  },
  async ({ input = '', key = '', token = '' } = {}) => {
    try {
      const tok = String(token || '').trim();
      const data = await agentApi('/api/ncm/agent/room-join', {
        method: 'POST',
        body: JSON.stringify({ input: String(input || ''), key: key ? (resolveBoundKey(key) || key) : '' }),
        timeoutMs: 30000,
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `网易云一起听进房失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'ncm_room_status',
  '查询当前网易云小号登录态、「一起听」房间实时曲目、当前播放秒数、当前句前后同步歌词以及本机客户端状态（只读）。',
  {
    key: z.string().optional().describe('可选：当前会话 key'),
    token: z.string().optional().describe('可选：当前会话令牌'),
  },
  async ({ key = '', token = '' } = {}) => {
    try {
      const tok = String(token || '').trim();
      const data = await agentApi('/api/ncm/agent/room-status', {
        method: 'POST',
        body: JSON.stringify({ key: key ? (resolveBoundKey(key) || key) : '' }),
        timeoutMs: 15000,
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查询网易云房间状态失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'ncm_queue_control',
  '在网易云「一起听」房间内搜歌（search）、推歌入队（add）、切歌/切下一首（next）或切换播放模式（mode，仅主人私聊或桌面端可用）。',
  {
    action: z.enum(['add', 'next', 'mode', 'search']).describe('操作：search=只读搜歌核对候选版本；add=搜歌或按 songId/链接推歌进房间；next=切歌（不传 query/songId 直接切房间队列下一首，传入则立即插播切到该曲）；mode=切换播放模式'),
    query: z.string().optional().describe('action 为 search / add / next 时可选：搜歌关键词（如“夏夜晚风 伍佰”）或网易云歌曲链接'),
    songId: z.union([z.string(), z.number()]).optional().describe('action 为 add / next / search 时可选：指定网易云纯数字 songId'),
    playMode: z.string().optional().describe('action="mode" 时必填：ORDER_LOOP（兼容 LIST_LOOP）/ SINGLE_LOOP / RANDOM'),
    key: z.string().optional().describe('可选：当前会话 key'),
    token: z.string().optional().describe('可选：当前会话令牌'),
  },
  async ({ action, query = '', songId = '', playMode = '', key = '', token = '' }) => {
    try {
      const tok = String(token || '').trim();
      const data = await agentApi('/api/ncm/agent/queue', {
        method: 'POST',
        body: JSON.stringify({
          action,
          query: String(query || ''),
          songId: songId !== undefined && songId !== null ? String(songId) : '',
          playMode: String(playMode || ''),
          key: key ? (resolveBoundKey(key) || key) : '',
        }),
        timeoutMs: 25000,
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `控制网易云一起听歌单失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'ncm_get_lyrics',
  '读取网易云当前播放歌曲或指定 songId 在某个播放秒数附近的逐字/LRC 歌词窗口（只读）。',
  {
    songId: z.union([z.string(), z.number()]).optional().describe('可选：网易云 songId；留空默认取当前一起听房间正在播放的歌曲'),
    positionSec: z.number().min(0).optional().describe('可选：定位秒数；留空默认取当前房间实时播放进度'),
    key: z.string().optional().describe('可选：当前会话 key'),
    token: z.string().optional().describe('可选：当前会话令牌'),
  },
  async ({ songId, positionSec, key = '', token = '' } = {}) => {
    try {
      const tok = String(token || '').trim();
      const payload = { key: key ? (resolveBoundKey(key) || key) : '' };
      if (songId !== undefined && songId !== null && String(songId).trim() !== '') payload.songId = String(songId).trim();
      if (positionSec !== undefined) payload.positionSec = positionSec;
      const data = await agentApi('/api/ncm/agent/lyrics', {
        method: 'POST',
        body: JSON.stringify(payload),
        timeoutMs: 15000,
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取网易云歌词失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'ncm_analyze_track',
  '解析网易云歌曲（传 songId 或链接）获取完整整首/指定时长音频与歌词，或将收听后的结构化听感卡片按 Song ID 永久缓存（已缓存曲目直接返回卡片+歌词，0 音频消耗）。当返回 audioFilePath 时请调用 read_file(Path=audioFilePath) 原生收听，随后调用 action="save_card" 保存听感卡片。',
  {
    action: z.enum(['prepare', 'save_card']).optional().describe('prepare=解析歌曲/拉取缓存或整首/指定时长收听音频（默认）；save_card=保存收听后的结构化听感卡片'),
    songId: z.union([z.string(), z.number()]).optional().describe('网易云 songId（prepare 时可留空取当前房间歌曲；save_card 时必填）'),
    url: z.string().optional().describe('prepare 时可选：网易云歌曲链接或 163cn.tv 短链'),
    clipSec: z.number().int().min(0).max(1800).optional().describe('prepare 时可选：收听时长秒数（0 表示不设限收听整首，或填 15~1800 秒；不填按控制台设置）'),
    card: z.object({
      name: z.string().optional(),
      artist: z.string().optional(),
      album: z.string().optional(),
      style: z.string().optional().describe('曲风/流派，如 City Pop / 抒情摇滚'),
      mood: z.string().optional().describe('情绪氛围，如 温柔治愈 / 燃系热血'),
      vocals: z.string().optional().describe('人声与唱腔特点'),
      vocal: z.string().optional().describe('vocals 的兼容别名'),
      rhythm: z.string().optional().describe('节奏与编曲器乐特点'),
      highlight: z.string().optional().describe('副歌/记忆点亮点'),
      highlights: z.string().optional().describe('highlight 的兼容别名'),
      summary: z.string().optional().describe('一句话听感总结'),
    }).optional().describe('action="save_card" 时传入结构化听感卡片'),
    key: z.string().optional().describe('可选：当前会话 key'),
    token: z.string().optional().describe('可选：当前会话令牌'),
  },
  async ({ action = 'prepare', songId, url = '', clipSec, card, key = '', token = '' } = {}) => {
    try {
      const tok = String(token || '').trim();
      const payload = {
        action,
        key: key ? (resolveBoundKey(key) || key) : '',
      };
      if (songId !== undefined && songId !== null && String(songId).trim() !== '') payload.songId = String(songId).trim();
      if (url) payload.url = String(url);
      if (clipSec !== undefined) payload.clipSec = clipSec;
      if (card) payload.card = card;
      const data = await agentApi('/api/ncm/agent/analyze', {
        method: 'POST',
        body: JSON.stringify(payload),
        timeoutMs: 60000,
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
      });
      const lines = [];
      const audioPath = data?.audioFilePath || data?.audioFile || '';
      if (audioPath && !data?.cached) {
        const resolvedSongId = String(data?.songId || data?.detail?.songId || songId || '');
        lines.push(`[网易云收听音轨已就绪] 请调用 read_file(Path=${JSON.stringify(audioPath)}) 原生收听，听完后调用 ncm_analyze_track(action="save_card", songId=${JSON.stringify(resolvedSongId)}, card={...}) 永久缓存该 Song ID 听感卡片（下次再听 0 音频消耗）。`);
      }
      lines.push(serializeModelData(data));
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `网易云曲目分析失败：${error?.message ?? error}` }], isError: true };
    }
  },
);


server.tool(
  'qq_group_admin',
  '执行受限 QQ 群管动作（禁言 mute / 解除禁言 unmute / 踢出群聊 kick / 修改群名片 set_card）。仅在管理员于控制台「22 项细粒度动作权限表」中显式开启对应高危开关时物理注册，服务端强制校验当前会话令牌、单群作用域以及主人/机器人自身防误伤保护。',
  {
    token: z.string().describe('当前会话令牌（见唤醒提示中的【会话令牌】）'),
    action: z.enum(['mute', 'unmute', 'kick', 'set_card']).describe('群管动作：mute=禁言，unmute=解禁，kick=踢人，set_card=改群名片'),
    targetUserId: z.union([z.string(), z.number()]).describe('目标群成员 QQ 号'),
    targetGroupId: z.union([z.string(), z.number()]).optional().describe('目标群号（群聊会话自动锁定当前群可省略；主人私聊会话必填）'),
    durationSec: z.union([z.number(), z.string()]).optional().describe('action="mute" 时禁言时长（秒或 10m/2h/1d，默认 600 秒，最大 30 天）'),
    rejectAddRequest: z.boolean().optional().describe('action="kick" 时是否同时拉黑拒绝再次加群，默认 false'),
    card: z.string().max(60).optional().describe('action="set_card" 时的新群名片（传空串清除群名片）'),
  },
  async ({ token, action, targetUserId, targetGroupId, durationSec, rejectAddRequest, card }) => {
    if (SELF_KEY && SELF_KEY.startsWith('group:')) {
      const boundGid = SELF_KEY.slice(6);
      const reqGid = targetGroupId != null ? String(targetGroupId).replace(/\D/g, '') : '';
      if (reqGid && reqGid !== boundGid) {
        return { content: [{ type: 'text', text: SELF_KEY_DENIAL }], isError: true };
      }
    } else if (RAW_SELF_KEY_ENV) {
      if (!isOwnerChatSelfKeyForMcp()) {
        return { content: [{ type: 'text', text: SELF_KEY_DENIAL }], isError: true };
      }
    }
    if (!detectDefaultGroupAdminActive()) {
      return {
        content: [{ type: 'text', text: '物理关闭拦截：群管动作权限当前处于全部锁死状态，请在控制台「22 项动作权限」开启后再使用' }],
        isError: true,
      };
    }
    try {
      const tok = String(token || '').trim();
      const data = await agentApi('/api/group-admin/agent/execute', {
        method: 'POST',
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
        body: JSON.stringify({
          groupId: targetGroupId != null ? String(targetGroupId) : '',
          targetUserId: String(targetUserId ?? ''),
          action,
          ...(durationSec !== undefined ? { durationSec } : {}),
          ...(rejectAddRequest !== undefined ? { rejectAddRequest: Boolean(rejectAddRequest) } : {}),
          ...(card !== undefined ? { card: String(card) } : {}),
        }),
        timeoutMs: 20000,
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `群管动作执行失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

server.tool(
  'qq_qzone',
  'QQ 空间（Qzone）说说发布、动态读取与互动单聚合工具（仅当控制台开启 QQ 空间物理热插拔总开关且动作权限矩阵放行 postQzone 时可用；严禁在公开说说中写入任何私聊隐私内容）。',
  {
    action: z.enum(['status', 'list_feeds', 'publish', 'like', 'comment', 'delete']).describe('动作：status=查看空间状态与今日配额，list_feeds=读取空间说说列表，publish=发布图文说说，like=点赞说说，comment=评论说说，delete=删除说说'),
    content: z.string().max(800).optional().describe('publish 说说正文（<=800字）或 comment 评论内容（<=240字）'),
    imagePaths: z.array(z.string().min(1).max(500)).max(9).optional().describe('可选：publish 配图本地路径列表（最多 9 张，仅限 AGY 生图工作室/会话媒体缓存白名单目录）'),
    tid: z.string().max(80).optional().describe('like / comment / delete 目标说说的 tid'),
    targetUin: z.string().max(20).optional().describe('可选：目标空间主人 QQ 号（留空默认为机器人自身空间）'),
    count: z.number().int().min(1).max(20).optional().describe('list_feeds 读取条数（1~20，默认 10）'),
    token: z.string().optional().describe('可选：当前唤醒会话令牌'),
  },
  async ({ action, content, imagePaths, tid, targetUin, count, token = '' }) => {
    try {
      const tok = String(token || '').trim();
      const data = await agentApi('/api/qzone/agent/action', {
        method: 'POST',
        ...(tok ? { headers: { 'x-agent-token': tok } } : {}),
        body: JSON.stringify({
          action,
          ...(content !== undefined ? { content } : {}),
          ...(Array.isArray(imagePaths) ? { imagePaths } : {}),
          ...(tid !== undefined ? { tid } : {}),
          ...(targetUin !== undefined ? { targetUin } : {}),
          ...(count !== undefined ? { count } : {}),
        }),
        timeoutMs: 30000,
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `QQ 空间操作失败：${error?.message ?? error}` }], isError: true };
    }
  },
);

}
