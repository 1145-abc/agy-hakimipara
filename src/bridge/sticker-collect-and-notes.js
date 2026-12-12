import crypto from 'node:crypto';

export function createStickerCollectAndNotesRuntime({
  USER_STICKERS_DIR,
  MAX_MEDIA_PIXELS,
  MEDIA_FETCH_ALLOW_PORTS,
  getCfg,
  getBot,
  getStickerEntries,
  setStickerEntries,
  findSticker,
  getVisibleStickerEntries,
  applyStickerNote,
  normalizeStickerEntry,
  normalizeNoteScope,
  getStickerPrivacyScope,
  noteScopeVisible,
  stickerForScope,
  importStickerBatch,
  importStickerBatchAsync,
  mergeLocalStickersIntoLibrary,
  syncStickerLibrary,
  saveStickerStoreSafe,
  canonicalV2Key,
  captureSendGuard,
  getSocialV2State,
  safeFetchBuffer,
  mimeFromBuffer,
  getImageDimensions,
  fetchOneBotImage,
  fetchFaceMedia,
  compressImageForSticker,
  computeImageDHash,
  computeImageDHashAsync,
  shouldForkScopedSticker,
  log,
}) {
  // 更新本地 AI 认知（含义/标签/用法）。
  function applyStickerNoteV2(stickerId, note, tags, usage, currentKey = '') {
    const stickerEntries = getStickerEntries();
    if (currentKey && !findSticker(getVisibleStickerEntries(stickerEntries, currentKey), stickerId)) {
      return null;
    }
    const patch = {};
    if (note !== undefined && note !== null) patch.note = String(note);
    if (tags !== undefined && tags !== null) patch.tags = Array.isArray(tags) ? tags.map(String) : String(tags).split(/[,，\s]+/);
    if (usage !== undefined && usage !== null) patch.usage = String(usage);
    // 备注归属到写它的那个会话：备注内容常带群号/人名/话题，不该出现在别的会话的提示词里。
    // 控制台（无会话上下文）写下的备注保持全局。
    if (currentKey) {
      const scope = canonicalV2Key(currentKey);
      // key 不合法时保持原归属；退回 'global' 等于把私有备注广播给所有会话（fail-open）。
      if (scope) patch.noteScope = scope;
    }
    const updated = applyStickerNote(stickerEntries, stickerId, patch);
    if (!updated.entry) return null;
    setStickerEntries(updated.entries);
    saveStickerStoreSafe();
    return updated.entry;
  }

  // 修改 QQ 账号里的收藏表情备注（modify_custom_face），并同步本地 desc。
  async function setStickerRemarkV2(stickerId, remark, currentKey = '') {
    const bot = getBot();
    const synced = await syncStickerLibrary(false);
    const currentEntries = getStickerEntries();
    const pool = currentKey
      ? getVisibleStickerEntries(synced?.entries ?? currentEntries, currentKey)
      : (synced?.entries ?? currentEntries);
    const entry = findSticker(pool, stickerId);
    if (!entry) throw new Error(`找不到表情 ${stickerId}，请先用 qq_list_stickers 获取有效 id`);
    const cleanRemark = String(remark ?? '').trim().slice(0, 50);
    const response = await bot.request('modify_custom_face', { emoji_id: entry.id, desc: cleanRemark });
    if (!response || response.status !== 'ok' || response.retcode !== 0) {
      throw new Error(`modify_custom_face 失败: ${response?.wording || response?.retcode || 'unknown'}`);
    }
    const updated = applyStickerNote(getStickerEntries(), entry.id, {});
    // 直接改 desc（保留本地认知）
    const idx = (updated.entries || []).findIndex((e) => e.id === entry.id);
    if (idx >= 0) {
      updated.entries[idx] = { ...updated.entries[idx], desc: cleanRemark, updatedAt: new Date().toISOString() };
    }
    setStickerEntries(updated.entries);
    saveStickerStoreSafe();
    return getStickerEntries().find((e) => e.id === entry.id) || null;
  }

  // 收藏聊天里的一张表情（add_custom_face），并按 AI 看到的含义写简短备注（modify_custom_face）。
  async function collectStickerV2(key, input, maybeRemark = '') {
    const cfg = getCfg();
    const bot = getBot();
    const opts = (input && typeof input === 'object' && !Array.isArray(input))
      ? input
      : { messageId: input, remark: maybeRemark };
    const messageRef = String(opts.messageId ?? opts.seq ?? '').trim();
    const primaryUrl = String(opts.imageUrl ?? '').trim();
    const altUrl = String(opts.fallbackUrl ?? '').trim();
    const imageIndex = Number.isFinite(Number(opts.imageIndex)) ? Math.max(0, Math.round(Number(opts.imageIndex))) : 0;
    const compress = opts.compress === true;
    const customEdge = Number(opts.maxEdge) > 0 ? Math.round(Number(opts.maxEdge)) : 0;
    const rawTags = Array.isArray(opts.tags) ? opts.tags : [];
    const cleanTags = rawTags.map((t) => String(t ?? '').trim().slice(0, 20)).filter(Boolean).slice(0, 12);
    const maxRemarkChars = Math.max(1, Number(cfg.socialV2?.sticker?.collect?.maxRemarkChars) || 20);
    const cleanRemark = String(opts.remark ?? '').trim().slice(0, maxRemarkChars);

    const assertSendAllowed = captureSendGuard(key, { ai: true, explicitAllow: Boolean(primaryUrl) });
    const st = getSocialV2State(key);
    const MAX_COLLECT_FETCH_BYTES = 25 * 1024 * 1024;
    let rawBuf = null;

    if (primaryUrl) {
      if (!/^https?:\/\//i.test(primaryUrl)) {
        throw new Error('imageUrl 必须为 http(s):// 公网图片链接');
      }
      if (altUrl && !/^https?:\/\//i.test(altUrl)) {
        throw new Error('fallbackUrl 必须为 http(s):// 公网图片链接');
      }
      let fetched = null;
      try {
        fetched = await safeFetchBuffer(primaryUrl, MAX_COLLECT_FETCH_BYTES, { allowPorts: MEDIA_FETCH_ALLOW_PORTS });
      } catch (primaryErr) {
        if (altUrl && altUrl !== primaryUrl) {
          try {
            fetched = await safeFetchBuffer(altUrl, MAX_COLLECT_FETCH_BYTES, { allowPorts: MEDIA_FETCH_ALLOW_PORTS });
          } catch (altErr) {
            throw new Error(`主图与兜底图均抓取失败（主图：${primaryErr?.message ?? primaryErr}；兜底：${altErr?.message ?? altErr}）`);
          }
        } else {
          throw primaryErr;
        }
      }
      rawBuf = fetched?.buffer || null;
      const mimeType = rawBuf ? mimeFromBuffer(rawBuf) : '';
      if (!rawBuf || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mimeType)) {
        throw new Error('抓取内容不是受支持的图片格式（PNG/JPEG/GIF/WebP）');
      }
      const dims = getImageDimensions(rawBuf);
      if (dims && dims.width * dims.height > MAX_MEDIA_PIXELS) {
        throw new Error(`图片像素超限（${dims.width}x${dims.height}），已拒绝收藏`);
      }
    } else {
      if (!messageRef) throw new Error('必须提供 messageId 或 imageUrl 之一');
      const found = (st.recentMessages || []).find((m) => m && (String(m.seq) === messageRef || (m.messageId && String(m.messageId) === messageRef)));
      if (!found) throw new Error('找不到这条消息，请确认 messageId/seq 有效且属于当前会话');
      if (found.isSelf) throw new Error('不能收藏自己发的表情，只能收藏群友发的');
      const mediaList = Array.isArray(found.media) ? found.media : [];
      if (!mediaList.length) throw new Error('这条消息没有可收藏的图片/表情');
      if (imageIndex >= mediaList.length) {
        throw new Error(`imageIndex=${imageIndex} 超出范围，这条消息共 ${mediaList.length} 张图片/表情`);
      }
      const media = mediaList[imageIndex];
      if (media?.kind === 'image' || media?.kind === 'sticker') {
        const img = await fetchOneBotImage(media, { maxBytes: MAX_COLLECT_FETCH_BYTES });
        if (img?.buffer) {
          rawBuf = img.buffer;
        } else {
          throw new Error('无法安全获取该图片字节，已拒绝收藏');
        }
      } else if (media?.kind === 'face') {
        const face = await fetchFaceMedia(media);
        if (face?.buffer) rawBuf = face.buffer;
      }
      if (!rawBuf) throw new Error('无法获取该表情的图片源');
    }

    const ffmpegPath = process.env.FFMPEG_PATH || cfg.socialV2?.voice?.ffmpegPath || null;
    const comp = await compressImageForSticker(rawBuf, {
      maxBytes: 900 * 1024,
      maxEdge: customEdge || 512,
      gifMaxEdge: customEdge ? Math.min(customEdge, 480) : 360,
      force: compress,
      ffmpegPath,
    });
    if (!comp.ok || !comp.buffer) {
      throw new Error(comp.error || '图片压缩失败，无法收藏');
    }

    assertSendAllowed();
    let emojiId = '';
    let storedVia = 'qq_official';
    let officialErrMsg = '';
    const canTryOfficial = Boolean(bot?.isConnected || cfg.onebot?.httpUrl);
    if (canTryOfficial) {
      try {
        const file = 'base64://' + comp.buffer.toString('base64');
        const addRes = await bot.request('add_custom_face', { file });
        if (addRes && addRes.status === 'ok' && addRes.retcode === 0 && addRes.data?.emoji_id) {
          emojiId = String(addRes.data.emoji_id);
        } else {
          officialErrMsg = String(addRes?.wording || addRes?.retcode || 'empty emoji_id');
        }
      } catch (err) {
        officialErrMsg = String(err?.message ?? err);
      }
    }

    const stampCollectedScope = (targetId) => {
      if (!key || !targetId) return;
      const scope = normalizeNoteScope(key);
      if (!scope || scope === 'global') return;
      const currentEntries = getStickerEntries();
      const hit = findSticker(currentEntries, targetId);
      if (hit && !hit.collectedScope) {
        setStickerEntries(currentEntries.map((e) => (e && e.id === hit.id ? { ...e, collectedScope: scope } : e)));
        saveStickerStoreSafe();
      }
    };

    const collectionScope = key ? normalizeNoteScope(key) : 'global';

    if (emojiId && collectionScope !== 'global') {
      const existingSameId = findSticker(getStickerEntries(), emojiId);
      if (existingSameId) {
        const existingScope = getStickerPrivacyScope(existingSameId);
        const forkNeeded = typeof shouldForkScopedSticker === 'function'
          ? shouldForkScopedSticker(existingScope, key)
          : (existingScope === 'global' || !noteScopeVisible(existingScope, key));
        if (forkNeeded) {
          officialErrMsg = existingScope === 'global'
            ? `emoji_id ${emojiId} 为既有全局收藏，本会话改为独立保存私有副本`
            : `emoji_id ${emojiId} 已属于其他会话`;
          emojiId = '';
        }
      }
    }

    if (emojiId) {
      assertSendAllowed();
      const imgMd5 = crypto.createHash('md5').update(comp.buffer).digest('hex').toUpperCase();
      let imgDhash = '';
      try {
        imgDhash = typeof computeImageDHashAsync === 'function'
          ? (await computeImageDHashAsync(comp.buffer, { ffmpegPath: ffmpegPath || '' })) || ''
          : computeImageDHash(comp.buffer, { ffmpegPath: ffmpegPath || '' }) || '';
      } catch {}
      const currentEntries = getStickerEntries();
      const existingEntry = findSticker(currentEntries, emojiId);
      if (!existingEntry) {
        const seeded = normalizeStickerEntry({
          id: emojiId,
          resId: emojiId,
          md5: imgMd5,
          ...(imgDhash ? { dhash: imgDhash } : {}),
          source: 'qq',
          pack: 'qq',
          pendingSync: true,
          noteScope: collectionScope !== 'global' ? collectionScope : 'global',
          ...(collectionScope !== 'global' ? { collectedScope: collectionScope } : {}),
        });
        if (seeded) {
          setStickerEntries([...currentEntries, seeded]);
          saveStickerStoreSafe();
        }
      } else {
        setStickerEntries(currentEntries.map((e) => (
          e && e.id === existingEntry.id
            ? {
                ...e,
                md5: e.md5 || imgMd5,
                ...(imgDhash && !e.dhash ? { dhash: imgDhash } : {}),
                pendingSync: true,
                ...(collectionScope !== 'global' && !e.collectedScope ? { collectedScope: collectionScope } : {}),
                ...(collectionScope !== 'global' && (!e.noteScope || e.noteScope === 'global') ? { noteScope: collectionScope } : {}),
              }
            : e
        )));
        saveStickerStoreSafe();
      }
      stampCollectedScope(emojiId);
      const synced = await syncStickerLibrary(true, { afterMutation: true });
      stampCollectedScope(emojiId);
      if (cleanRemark || cleanTags.length) {
        applyStickerNoteV2(emojiId, cleanRemark || undefined, cleanTags.length ? cleanTags : undefined, undefined, key);
      }
      const entry = findSticker(synced?.entries ?? getStickerEntries(), emojiId) || findSticker(getStickerEntries(), emojiId);
      return {
        emojiId,
        entry: stickerForScope(entry, key),
        remark: cleanRemark,
        compressed: Boolean(comp.compressed),
        compressNote: comp.note || '',
        via: storedVia,
      };
    }

    storedVia = 'local_pack';
    if (officialErrMsg) {
      log(`[sticker] add_custom_face 未入库（${officialErrMsg}），自动降级保存到本地 collected 表情包`);
    }
    const imgSha1 = crypto.createHash('sha1').update(comp.buffer).digest('hex').slice(0, 12);
    const scopeTag = collectionScope !== 'global'
      ? `${crypto.createHash('sha1').update(collectionScope).digest('hex').slice(0, 8)}_`
      : '';
    const neutralStem = `collected_${scopeTag}${imgSha1}`;
    const currentEntries = getStickerEntries();
    const dedupPool = collectionScope !== 'global'
      ? currentEntries.filter((e) => e && getStickerPrivacyScope(e) === collectionScope)
      : currentEntries.filter((e) => e && getStickerPrivacyScope(e) === 'global');
    const batchArgs = {
      files: [{ name: `${neutralStem}${comp.ext || '.png'}`, buffer: comp.buffer }],
      pack: 'collected',
      userStickersDir: USER_STICKERS_DIR,
      existingEntries: dedupPool,
      ffmpegPath: ffmpegPath || '',
    };
    const batchRes = typeof importStickerBatchAsync === 'function'
      ? await importStickerBatchAsync(batchArgs)
      : importStickerBatch(batchArgs);
    let localId = batchRes.imported?.[0]?.id || '';
    if (!localId && batchRes.skipped?.[0]?.reason === 'duplicate' && batchRes.skipped?.[0]?.duplicateOf) {
      const dupEntry = findSticker(dedupPool, String(batchRes.skipped[0].duplicateOf));
      if (dupEntry) localId = dupEntry.id;
    }
    if (!localId) {
      const reason = batchRes.skipped?.[0]?.reason || 'unknown';
      throw new Error(`收藏到本地表情库失败（reason=${reason}${officialErrMsg ? `；QQ端=${officialErrMsg}` : ''}）`);
    }
    setStickerEntries(mergeLocalStickersIntoLibrary(getStickerEntries()));
    stampCollectedScope(localId);
    saveStickerStoreSafe();
    if (cleanRemark || cleanTags.length) {
      applyStickerNoteV2(localId, cleanRemark || undefined, cleanTags.length ? cleanTags : undefined, undefined, key);
    }
    const localEntry = findSticker(getStickerEntries(), localId);
    return {
      emojiId: localId,
      entry: stickerForScope(localEntry, key),
      remark: cleanRemark,
      compressed: Boolean(comp.compressed),
      compressNote: comp.note || '',
      via: storedVia,
    };
  }

  return {
    applyStickerNoteV2,
    setStickerRemarkV2,
    collectStickerV2,
  };
}
