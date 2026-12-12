/**
 * 异步视觉记忆占位与后台慢队列回填引擎 (src/async-vision-backfill.js)
 *
 * 设计目标（对标异步视觉记忆流水线）：
 * 1. 主轮零阻塞 (`shouldDeferVisionToBackground`)：当群聊因随机插话/关键词/回复检查等非直接问图原因唤醒时，
 *    主唤醒链路不卡住等待下载大图，直接秒出回复；
 * 2. 潜水期/非点名群图片自动入队 (`buildVisionBackfillPayload`)：群友甩出大图或截图时，先在消息流与 L0 落轻量占位，
 *    同时投递持久化 `runtime.db` `slow` 通道任务 (`vision_backfill`)；
 * 3. 后台提炼与记忆回填 (`processVisionBackfillTask`)：在慢队列异步拉取媒体字节（走防 SSRF 固定 IP 管道），
 *    优先调用多模态辅助描述器提炼一句话客观画面摘要，无外部视觉模型时自动回退零 Token 图像几何/格式特征摘要，
 *    随后无缝回填到会话 `recentMessages` / `unread` 与 `sqliteMemory` L0，供下一轮对话自然引用。
 */

const DIRECT_IMAGE_QUESTION_RE = /看(?:看|一下|下)?(?:这|那|上面)?(?:张|个|幅)?(?:图|照片|截图|表情|画面|视频)|图(?:里|上|中|片里)|这(?:张|个)?图|拍得怎么样|帮我看|识别一下|写的什么|报错|图片|照片|截图|看下这|看看这|表情|画的|上面写/i;

// Classify the rendered message once for both prewarming and dispatch. Media
// markers come from the segment parser and are not requests to inspect an image.
export function classifyWakeVision({ isGroup = false, wakeReason = '', unreadMessages = [] } = {}) {
  const direct = /^(?:atMention|nameMention|quote|bootstrap|fact_check(?:_auto)?|direct)\b/i.test(String(wakeReason).trim());
  const recent = (Array.isArray(unreadMessages) ? unreadMessages : []).slice(-6).filter(m => m && !m.isSelf);
  const last = recent.at(-1);
  const plain = m => String(m?.plain || m?.text || '').trim();
  const explicitText = recent.some(m => {
    const text = m.hasMedia ? plain(m).replace(/\[(?:图片\d*|表情(?:\d+|:[^\]]*)?)\]/gu, ' ') : plain(m);
    return DIRECT_IMAGE_QUESTION_RE.test(text);
  });
  // A bare image or an @ followed only by an image still needs visual context.
  const soleImage = last?.hasMedia && /^(?:@\S+\s*)?\[图片\d*\]$/u.test(plain(last))
    && (!last.media?.length || last.media.some(m => m?.kind === 'image'));
  const explicit = Boolean(explicitText || soleImage);
  return { explicit, defer: isGroup && !(direct && explicit) };
}

export function shouldDeferVisionToBackground(options) {
  return classifyWakeVision(options).defer;
}

/**
 * 判断入栈消息是否包含需要后台异步视觉回填的群图片（排除内置小黄脸 face 与已有文字释义的市场表情）。
 */
export function pickBackfillableImages(mediaList = []) {
  if (!Array.isArray(mediaList) || mediaList.length === 0) return [];
  return mediaList.filter((m) => {
    if (!m || typeof m !== 'object') return false;
    if (m.kind !== 'image') return false;
    // 已有明确语义摘要的表情（如 [动画表情:开心]）无需重复后台视觉提炼
    const sum = String(m.summary || '').trim();
    if (sum && !/^\[?(?:图片|动画表情|表情)\]?$/i.test(sum)) return false;
    return Boolean(m.url || m.file || m.fileId);
  }).slice(0, 2);
}

/**
 * 零 Token 纯本地图像几何与格式特征描述兜底器（耗时 <0.1ms）。
 */
export function classifyImageGeometry({ mimeType = '', byteLength = 0, width = 0, height = 0 } = {}) {
  const mime = String(mimeType || '').toLowerCase();
  const kb = Math.max(1, Math.round((Number(byteLength) || 0) / 1024));
  const w = Number(width) || 0;
  const h = Number(height) || 0;

  if (mime.includes('gif')) {
    return w && h ? `GIF动图(${w}×${h}, ${kb}KB)` : `GIF动图(${kb}KB)`;
  }
  if (w > 0 && h > 0) {
    const ratio = w / h;
    if (h >= 1600 && ratio <= 0.52) return `竖屏长截图(${w}×${h}, ${kb}KB)`;
    if (w >= 1200 && ratio >= 1.55) return `横屏宽图/电脑截图(${w}×${h}, ${kb}KB)`;
    if (w <= 360 && h <= 360 && Math.abs(ratio - 1) <= 0.25) return `方图表情包(${w}×${h})`;
    return `图片(${w}×${h}, ${kb}KB)`;
  }
  return `图片(${kb}KB)`;
}

/**
 * 执行单条后台视觉回填慢任务：拉取图片 → 多模态描述（或几何特征兜底） → 回填会话上下文与 SQLite 记忆。
 */
export async function processVisionBackfillTask({
  payload = {},
  fetchMediaFn = null,
  getImageDimensionsFn = null,
  describeImageFn = null,
  onBackfillComplete = null,
} = {}) {
  const key = String(payload?.key || '').trim();
  const messageId = payload?.messageId != null ? String(payload.messageId) : '';
  const seq = Number(payload?.seq) || 0;
  const sender = String(payload?.sender || '群友').trim().slice(0, 32);
  const userId = String(payload?.userId || '').trim();
  const contextText = String(payload?.contextText || '').trim().slice(0, 120);
  const items = Array.isArray(payload?.items) ? payload.items.slice(0, 2) : [];

  if (!key || items.length === 0 || typeof fetchMediaFn !== 'function') {
    return { ok: false, skipped: true, reason: 'missing_media_or_fetcher' };
  }

  const fetched = await fetchMediaFn(items, { sessionKey: key });
  const validList = (Array.isArray(fetched) ? fetched : []).filter((x) => x?.data && x?.mimeType);
  if (validList.length === 0) {
    return { ok: false, skipped: true, reason: 'media_fetch_empty' };
  }

  const descriptions = [];
  let usedLlmVision = false;

  for (const img of validList.slice(0, 2)) {
    const buf = Buffer.from(img.data, 'base64');
    let dims = { width: 0, height: 0 };
    if (typeof getImageDimensionsFn === 'function') {
      try {
        const d = getImageDimensionsFn(buf, img.mimeType);
        if (d?.width && d?.height) dims = d;
      } catch {}
    }

    let caption = '';
    if (typeof describeImageFn === 'function') {
      try {
        const llmDesc = await describeImageFn({
          base64Data: img.data,
          mimeType: img.mimeType,
          width: dims.width,
          height: dims.height,
          sender,
          contextText,
        });
        if (typeof llmDesc === 'string' && llmDesc.trim()) {
          caption = llmDesc.replace(/\s+/g, ' ').trim().slice(0, 110);
          usedLlmVision = true;
        }
      } catch {}
    }

    if (!caption) {
      caption = classifyImageGeometry({
        mimeType: img.mimeType,
        byteLength: buf.length,
        width: dims.width,
        height: dims.height,
      });
    }
    descriptions.push(caption);
  }

  const summary = descriptions.join('；');
  if (typeof onBackfillComplete === 'function' && summary) {
    await onBackfillComplete({
      key,
      messageId,
      seq,
      sender,
      userId,
      summary,
      usedLlmVision,
    });
  }

  return {
    ok: true,
    key,
    messageId,
    seq,
    summary,
    usedLlmVision,
  };
}
