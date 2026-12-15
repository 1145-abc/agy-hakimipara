/**
 * 人格集市（Soul Market · 兼容 SparkBubble/agy-soul-cards）、角色卡多模态共创、专属头像、
 * 生图「⭐本人」参考图同步及分享/投稿包隐私自检路由 (src/routes/soul-market-routes.js)
 */
import fs from 'node:fs';
import path from 'node:path';
import { createSoulMarketManager } from '../soul-market.js';
import { extractRoleMetadata, saveRoleSnapshot } from '../role-card.js';
import {
  VOICE_CRAFT_PARADIGMS,
  assembleCoCreatedCardMarkdown,
  buildCoCreatePrompts,
  buildSoulCardsSubmissionZip,
  computeRoleContentSha256,
  decodeOptionalAvatarDataUrl,
  inspectRoleCardForSharing,
} from '../role-cocreate-and-share.js';

const AVATAR_JSON_CHUNK_RAW_BYTES = 240 * 1024;

function sendBinaryOrJsonAvatar({ req, res, url, sendJson, id, buffer, mimeType }) {
  if (String(url.searchParams.get('format') || '').toLowerCase() === 'json') {
    const rawChunkParam = url.searchParams.get('chunk');
    const totalChunks = Math.max(1, Math.ceil(buffer.length / AVATAR_JSON_CHUNK_RAW_BYTES));
    if (rawChunkParam !== null && rawChunkParam !== '') {
      const idx = Number(rawChunkParam);
      if (!Number.isInteger(idx) || idx < 0 || idx >= totalChunks) {
        sendJson({ ok: false, error: `chunk 越界 (0..${totalChunks - 1})` }, 400);
        return;
      }
      const start = idx * AVATAR_JSON_CHUNK_RAW_BYTES;
      const slice = buffer.subarray(start, Math.min(buffer.length, start + AVATAR_JSON_CHUNK_RAW_BYTES));
      sendJson({
        ok: true,
        id,
        mimeType,
        chunkIndex: idx,
        totalChunks,
        data: slice.toString('base64'),
      });
      return;
    }
    if (totalChunks > 1) {
      sendJson({
        ok: true,
        id,
        mimeType,
        bytes: buffer.length,
        chunked: true,
        totalChunks,
      });
      return;
    }
    sendJson({
      ok: true,
      id,
      mimeType,
      bytes: buffer.length,
      chunked: false,
      dataUrl: `data:${mimeType};base64,${buffer.toString('base64')}`,
    });
    return;
  }

  if (res && typeof res.writeHead === 'function') {
    res.writeHead(200, {
      'content-type': mimeType,
      'content-length': buffer.length,
      'cache-control': 'private, max-age=120',
      'x-content-type-options': 'nosniff',
    });
    if (req.method === 'HEAD') res.end();
    else res.end(buffer);
    return;
  }
  sendJson({
    ok: true,
    id,
    mimeType,
    bytes: buffer.length,
    dataUrl: `data:${mimeType};base64,${buffer.toString('base64')}`,
  });
}

export function createSoulMarketRoutes(ctx) {
  let manager = null;

  function resolveStateDir() {
    return ctx.STATE_DIR || (ctx.ROLE_SNAPSHOTS_DIR ? path.dirname(ctx.ROLE_SNAPSHOTS_DIR) : path.join(ctx.ROOT, 'state'));
  }

  function getManager() {
    if (ctx.soulMarket) return ctx.soulMarket;
    if (!manager) {
      const stateDir = resolveStateDir();
      const sampleFile = typeof ctx.roleFilePath === 'function' ? ctx.roleFilePath('__probe__') : path.join(ctx.ROOT, 'roles', '__probe__.md');
      const rolesDir = path.dirname(sampleFile);
      manager = createSoulMarketManager({
        stateDir,
        rolesDir,
        snapshotsDir: ctx.ROLE_SNAPSHOTS_DIR || path.join(stateDir, 'role-snapshots'),
        refImageStore: ctx.refImageStore || null,
        validateRoleName: ctx.validateRoleName,
        validateRoleContent: ctx.validateRoleContent,
        readRoleContent: ctx.readRoleContent,
        writeRoleContent: ctx.writeRoleContent,
        listRoles: () => {
          if (typeof ctx.listRoles === 'function') return ctx.listRoles();
          if (typeof ctx.roleSummaries === 'function') return ctx.roleSummaries().map((r) => r.name);
          return [];
        },
        atomicWriteJson: ctx.atomicWriteJson,
        ...(ctx.soulMarketFetchImpl ? { fetchImpl: ctx.soulMarketFetchImpl } : {}),
        log: ctx.log,
      });
    }
    return manager;
  }

  function rejectIfAgentCaller(req, sendJson) {
    if (req.headers?.['x-agent-token'] || req.headers?.['x-agent-call'] !== undefined) {
      sendJson({ ok: false, error: '该角色管理接口仅控制台管理员可用' }, 403);
      return true;
    }
    return false;
  }

  function resolveAvatarForRoleOrContent(rawRoleName, rawContent) {
    const trimmedName = String(rawRoleName || '').trim();
    if (trimmedName) {
      try {
        const cleanName = ctx.validateRoleName(trimmedName);
        if (fs.existsSync(ctx.roleFilePath(cleanName))) {
          const loaded = getManager().readRoleAvatar(cleanName);
          if (loaded) return loaded;
        }
      } catch {}
    }
    const meta = extractRoleMetadata(String(rawContent || ''), trimmedName || 'role');
    if (meta.avatar) {
      const avPath = path.resolve(resolveStateDir(), 'role-avatars', meta.avatar);
      const baseDir = path.resolve(resolveStateDir(), 'role-avatars');
      if (avPath.startsWith(baseDir + path.sep) && fs.existsSync(avPath)) {
        try {
          const buffer = fs.readFileSync(avPath);
          return { fileName: meta.avatar, filePath: avPath, buffer };
        } catch {}
      }
    }
    return null;
  }

  return async function handleSoulMarketRoutes(req, res, url, { readBody, sendJson }) {
    const pathname = url.pathname;
    if (
      !pathname.startsWith('/api/roles/soul-market/')
      && pathname !== '/api/roles/avatar'
      && pathname !== '/api/roles/sync-self-ref'
      && pathname !== '/api/roles/co-create'
      && pathname !== '/api/roles/share-inspect'
      && pathname !== '/api/roles/export-submission-pack'
      && pathname !== '/api/roles/bond-diary'
    ) {
      return false;
    }

    if (rejectIfAgentCaller(req, sendJson)) return true;

    // 1) 人格集市目录列表
    if (req.method === 'GET' && pathname === '/api/roles/soul-market/catalog') {
      try {
        const data = await getManager().listCatalog({
          lang: url.searchParams.get('lang') || 'zh-CN',
          category: url.searchParams.get('category') || 'all',
          query: url.searchParams.get('q') || '',
          sort: url.searchParams.get('sort') || 'recommended',
          forceRefresh: url.searchParams.get('refresh') === '1',
        });
        sendJson(data);
      } catch (err) {
        sendJson(
          { ok: false, code: err?.code || 'ERR_CATALOG', error: err?.message || String(err) },
          err?.statusCode || 502,
        );
      }
      return true;
    }

    // 2) 集市单卡详情预览（含多语言切换与头像 DataURL）
    if (req.method === 'GET' && pathname === '/api/roles/soul-market/preview') {
      const id = String(url.searchParams.get('id') || url.searchParams.get('key') || '').trim();
      const lang = String(url.searchParams.get('lang') || 'zh-CN').trim();
      if (!id) {
        sendJson({ ok: false, error: '缺少角色卡 id 参数' }, 400);
        return true;
      }
      try {
        const data = await getManager().previewCatalogCard({ idOrKey: id, lang });
        sendJson(data);
      } catch (err) {
        sendJson(
          { ok: false, code: err?.code || 'ERR_PREVIEW', error: err?.message || String(err) },
          err?.statusCode || 400,
        );
      }
      return true;
    }

    // 3) 粘贴外部 GitHub (.md / 角色目录) 链接预览
    if (req.method === 'POST' && pathname === '/api/roles/soul-market/import-url') {
      const body = await readBody();
      const rawUrl = String(body?.url || '').trim();
      const lang = String(body?.lang || 'zh-CN').trim();
      if (!rawUrl) {
        sendJson({ ok: false, error: '请填写 GitHub 角色卡链接' }, 400);
        return true;
      }
      try {
        const data = await getManager().previewGitHubUrl({ url: rawUrl, lang });
        sendJson(data);
      } catch (err) {
        sendJson(
          { ok: false, code: err?.code || 'ERR_IMPORT_URL', error: err?.message || String(err) },
          err?.statusCode || 400,
        );
      }
      return true;
    }

    // 4) 一键领养集市卡片或 GitHub 链接卡片（可选立即启用 + 同步头像至生图 ⭐本人参考图）
    if (req.method === 'POST' && pathname === '/api/roles/soul-market/adopt') {
      const body = await readBody();
      try {
        const adopted = await getManager().adoptCard({
          idOrKey: String(body?.id || body?.key || '').trim(),
          url: String(body?.url || '').trim(),
          lang: String(body?.lang || 'zh-CN').trim(),
          roleName: String(body?.roleName || '').trim(),
          strategy: String(body?.strategy || '').trim(),
          syncSelfRef: body?.syncSelfRef === true,
        });
        if (!adopted.ok) {
          sendJson(adopted, adopted.conflict ? 409 : 400);
          return true;
        }

        if (adopted.selfRefSync?.synced) {
          ctx.clearSelfRefShownSessions?.();
        }

        let appliedGlobal = false;
        let appliedSession = '';
        const sessionKey = String(body?.sessionKey || '').trim();
        if (sessionKey && typeof ctx.setSessionRoleOverride === 'function') {
          const ovRes = ctx.setSessionRoleOverride(sessionKey, adopted.role);
          appliedSession = ovRes?.key || sessionKey;
        } else if (body?.applyNow === true && typeof ctx.readRoleState === 'function' && typeof ctx.writeRoleState === 'function') {
          const rs = ctx.readRoleState();
          ctx.writeRoleState(adopted.role, rs.mode, rs.overrides);
          appliedGlobal = true;
        }

        const rawDoc = ctx.readRoleContent(adopted.role);
        const warnings = typeof ctx.roleWarnings === 'function' ? ctx.roleWarnings(rawDoc) : [];
        ctx.log?.(
          `控制台：从人格集市领养角色「${adopted.role}」(${adopted.cardId}@${adopted.lang})`
          + `${appliedGlobal ? ' [已设为当前人格]' : ''}`
          + `${adopted.selfRefSync?.synced ? ' [已同步头像至 ⭐本人参考图]' : ''}`,
        );
        sendJson({
          ...adopted,
          sha256: computeRoleContentSha256(rawDoc),
          appliedGlobal,
          appliedSession,
          warnings,
        });
      } catch (err) {
        sendJson(
          { ok: false, code: err?.code || 'ERR_ADOPT', error: err?.message || String(err) },
          err?.statusCode || 400,
        );
      }
      return true;
    }

    // 5) 读取或上传绑定本地角色卡头像
    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/roles/avatar') {
      let roleName = '';
      try {
        roleName = ctx.validateRoleName(url.searchParams.get('name') || url.searchParams.get('role'));
      } catch (err) {
        sendJson({ ok: false, error: err?.message || '角色名无效' }, 400);
        return true;
      }
      try {
        const av = getManager().readRoleAvatar(roleName);
        if (!av) {
          sendJson({ ok: false, error: `角色「${roleName}」尚未绑定头像` }, 404);
          return true;
        }
        sendBinaryOrJsonAvatar({
          req,
          res,
          url,
          sendJson,
          id: roleName,
          buffer: av.buffer,
          mimeType: av.mimeType,
        });
      } catch (err) {
        sendJson({ ok: false, error: err?.message || String(err) }, err?.statusCode || 404);
      }
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/roles/avatar') {
      const body = await readBody({ maxBytes: 4_500_000 });
      try {
        const out = getManager().uploadRoleAvatar({
          roleName: body?.name || body?.role,
          dataBase64: body?.dataBase64 || body?.data,
          fileName: String(body?.fileName || ''),
          avatarCredit: body?.avatarCredit,
          syncSelfRef: body?.syncSelfRef === true,
        });
        if (out.selfRefSync?.synced) {
          ctx.clearSelfRefShownSessions?.();
        }
        const updatedRaw = fs.existsSync(ctx.roleFilePath(out.role)) ? ctx.readRoleContent(out.role) : '';
        ctx.log?.(`控制台：更新角色「${out.role}」专属头像 (${out.avatarFile})${out.selfRefSync?.synced ? ' 并同步至 ⭐本人参考图' : ''}`);
        sendJson({
          ...out,
          ...(updatedRaw ? { sha256: computeRoleContentSha256(updatedRaw) } : {}),
        });
      } catch (err) {
        sendJson({ ok: false, code: err?.code || 'ERR_UPLOAD_AVATAR', error: err?.message || String(err) }, err?.statusCode || 400);
      }
      return true;
    }

    // 6) 一键将已安装角色卡的绑定头像同步为生图工作室「⭐本人」参考图
    if (req.method === 'POST' && pathname === '/api/roles/sync-self-ref') {
      const body = await readBody();
      try {
        const roleName = ctx.validateRoleName(body?.name || body?.role);
        if (!fs.existsSync(ctx.roleFilePath(roleName))) {
          sendJson({ ok: false, error: `人格「${roleName}」不存在` }, 404);
          return true;
        }
        const resSync = getManager().syncRoleAvatarToSelfRef({ roleName });
        ctx.clearSelfRefShownSessions?.();
        ctx.log?.(`控制台：已将角色「${roleName}」头像同步至生图工作室 ⭐本人参考图 (${resSync.entry?.id})`);
        sendJson({
          ok: true,
          role: roleName,
          reused: resSync.reused,
          entry: resSync.entry,
        });
      } catch (err) {
        sendJson(
          { ok: false, code: err?.code || 'ERR_SYNC_SELF_REF', error: err?.message || String(err) },
          err?.statusCode || 400,
        );
      }
      return true;
    }

    // 7) AI 多模态共创写卡 / 改卡（发一张图 + 一句话设定 -> YAML Frontmatter + 头像落盘 + 可选同步 ⭐本人 / 会话试聊）
    if (req.method === 'POST' && pathname === '/api/roles/co-create') {
      const body = await readBody({ maxBytes: 8_000_000 });
      try {
        const rawPrompt = String(body?.prompt ?? '').trim();
        const rawImage = String(body?.imageDataUrl || body?.dataBase64 || '').trim();
        if (!rawPrompt && !rawImage) {
          sendJson({ ok: false, error: '请输入一句话角色设定/改卡要求，或上传一张角色参考图' }, 400);
          return true;
        }
        const paradigm = Object.hasOwn(VOICE_CRAFT_PARADIGMS, body?.paradigm)
          ? body.paradigm
          : 'gemineko_thin_mask';
        const requestedName = String(body?.roleName || body?.name || '').trim();
        const saveNow = body?.saveNow === true;

        let existingContent = typeof body?.existingContent === 'string' ? body.existingContent : '';
        let diskExists = false;
        let diskContent = '';
        if (requestedName) {
          const cleanReqName = ctx.validateRoleName(requestedName);
          diskExists = fs.existsSync(ctx.roleFilePath(cleanReqName));
          if (diskExists) {
            diskContent = ctx.readRoleContent(cleanReqName);
            if (!existingContent && body?.mode === 'revise') {
              existingContent = diskContent;
            }
          }
        }
        const mode = body?.mode === 'revise' || (body?.mode !== 'create' && Boolean(existingContent.trim()))
          ? 'revise'
          : 'create';

        // 若直接保存覆盖已有角色，提前校验 SHA-256 乐观锁，避免浪费一次模型调用后才发现冲突
        const expectedSha256 = String(body?.expectedSha256 || '').trim().toLowerCase();
        if (saveNow && diskExists && expectedSha256) {
          const currentSha256 = computeRoleContentSha256(diskContent);
          if (expectedSha256 !== currentSha256 && body?.forceOverwrite !== true) {
            sendJson({
              ok: false,
              conflict: true,
              code: 'ERR_ROLE_SHA256_MISMATCH',
              currentSha256,
              error: '该角色卡已在外部（CLI 或其他窗口）被修改，请先刷新载入最新版或选择备份并强制覆盖',
            }, 409);
            return true;
          }
        }

        const decodedImg = rawImage
          ? decodeOptionalAvatarDataUrl(rawImage, String(body?.fileName || 'cocreate-avatar.png'))
          : null;

        let storedAvatar = null;
        if (decodedImg && body?.storeAvatar !== false) {
          storedAvatar = getManager().storeAvatarBytes(
            decodedImg.buffer,
            String(body?.fileName || `cocreate${decodedImg.ext}`),
          );
        }

        const prompts = buildCoCreatePrompts({
          mode,
          prompt: rawPrompt,
          roleName: requestedName,
          paradigm,
          existingContent,
          hasImage: Boolean(decodedImg),
        });

        let rawModelText = '';
        let engine = 'local-template';
        if (body?.offlineTemplateOnly !== true) {
          if (typeof ctx.roleCoCreateLlmFn === 'function') {
            const llmRes = await ctx.roleCoCreateLlmFn({
              systemPrompt: prompts.systemPrompt,
              userPrompt: prompts.userPrompt,
              image: decodedImg,
              timeoutMs: Math.min(120_000, Math.max(8_000, Number(body?.timeoutMs) || 85_000)),
            });
            if (llmRes && typeof llmRes === 'object') {
              rawModelText = String(llmRes.rawText || '');
              engine = String(llmRes.engine || 'antigravity-dsh');
            } else if (typeof llmRes === 'string') {
              rawModelText = llmRes;
              engine = 'custom-llm';
            }
          } else if (typeof ctx.semanticAux?.chatJson === 'function') {
            const auxOut = await ctx.semanticAux.chatJson({
              systemPrompt: prompts.systemPrompt,
              userPrompt: prompts.userPrompt,
              timeoutMs: 60_000,
            });
            if (auxOut) {
              rawModelText = typeof auxOut === 'string' ? auxOut : JSON.stringify(auxOut);
              engine = 'semantic-aux';
            }
          }
        }

        const assembled = assembleCoCreatedCardMarkdown(rawModelText, {
          roleName: requestedName,
          existingContent,
          avatarFile: storedAvatar?.fileName || '',
          avatarCredit: String(body?.avatarCredit || '').trim(),
          author: String(body?.author || '').trim(),
          license: String(body?.license || '').trim(),
          fallbackOpts: {
            mode,
            prompt: rawPrompt,
            roleName: requestedName,
            paradigm,
            existingContent,
            hasImage: Boolean(decodedImg),
          },
        });
        if (assembled.usedFallback) engine = 'local-template';

        const validatedMarkdown = ctx.validateRoleContent(assembled.markdown);
        let finalRoleName = requestedName
          ? ctx.validateRoleName(requestedName)
          : '';
        if (!finalRoleName) {
          try {
            finalRoleName = ctx.validateRoleName(assembled.suggestedRoleName);
          } catch {
            finalRoleName = '共创角色';
          }
        }

        let saved = false;
        let snapshotSaved = null;
        let selfRefSync = null;
        let appliedGlobal = false;
        let appliedSession = '';

        if (saveNow) {
          const targetExists = fs.existsSync(ctx.roleFilePath(finalRoleName));
          if (targetExists) {
            const curText = ctx.readRoleContent(finalRoleName);
            if (expectedSha256 && computeRoleContentSha256(curText) !== expectedSha256 && body?.forceOverwrite !== true) {
              sendJson({
                ok: false,
                conflict: true,
                code: 'ERR_ROLE_SHA256_MISMATCH',
                currentSha256: computeRoleContentSha256(curText),
                error: '该角色卡已在外部被修改，请先刷新或选择备份并强制覆盖',
              }, 409);
              return true;
            }
            if (curText !== validatedMarkdown) {
              snapshotSaved = saveRoleSnapshot(ctx.ROLE_SNAPSHOTS_DIR, finalRoleName, curText, {
                reason: 'before_cocreate',
              });
            }
          }
          ctx.writeRoleContent(finalRoleName, validatedMarkdown);
          saved = true;

          if (body?.syncSelfRef === true && (decodedImg?.isRaster || getManager().readRoleAvatar(finalRoleName)?.isRaster)) {
            const syncOut = getManager().syncRoleAvatarToSelfRef({
              roleName: finalRoleName,
              ...(decodedImg ? { avatarBuffer: decodedImg.buffer, avatarFileName: storedAvatar?.fileName || '' } : {}),
              roleMeta: assembled.meta,
            });
            selfRefSync = { synced: true, reused: syncOut.reused, entryId: syncOut.entry?.id || '' };
            ctx.clearSelfRefShownSessions?.();
          }

          const sessionKey = String(body?.sessionKey || '').trim();
          if (sessionKey && typeof ctx.setSessionRoleOverride === 'function') {
            const ovRes = ctx.setSessionRoleOverride(sessionKey, finalRoleName);
            appliedSession = ovRes?.key || sessionKey;
          }
          if (body?.applyNow === true && typeof ctx.readRoleState === 'function' && typeof ctx.writeRoleState === 'function') {
            const rs = ctx.readRoleState();
            ctx.writeRoleState(finalRoleName, rs.mode, rs.overrides);
            appliedGlobal = true;
          }

          ctx.log?.(
            `控制台：AI 共创${mode === 'revise' ? '修订' : '新建'}角色卡「${finalRoleName}」(${engine})`
            + `${storedAvatar ? ` [头像: ${storedAvatar.fileName}]` : ''}`
            + `${selfRefSync?.synced ? ' [已同步 ⭐本人参考图]' : ''}`,
          );
        }

        const sha256 = computeRoleContentSha256(validatedMarkdown);
        sendJson({
          ok: true,
          mode,
          paradigm,
          engine,
          usedFallback: assembled.usedFallback,
          saved,
          role: finalRoleName,
          content: validatedMarkdown,
          meta: assembled.meta,
          sha256,
          avatarFile: storedAvatar?.fileName || assembled.meta?.avatar || '',
          hasAvatar: Boolean(storedAvatar?.fileName || assembled.meta?.avatar),
          snapshotSaved,
          selfRefSync,
          appliedGlobal,
          appliedSession,
          warnings: typeof ctx.roleWarnings === 'function' ? ctx.roleWarnings(validatedMarkdown) : [],
        });
      } catch (err) {
        sendJson(
          { ok: false, code: err?.code || 'ERR_CO_CREATE', error: err?.message || String(err) },
          err?.statusCode || 400,
        );
      }
      return true;
    }

    // 8) 分享 Markdown / agy-soul-cards 投稿前隐私与画师署名自检
    if (req.method === 'POST' && pathname === '/api/roles/share-inspect') {
      const body = await readBody();
      try {
        const roleName = String(body?.name || body?.role || '').trim();
        let rawContent = typeof body?.content === 'string' ? body.content : '';
        if (!rawContent) {
          const validName = ctx.validateRoleName(roleName);
          if (!fs.existsSync(ctx.roleFilePath(validName))) {
            sendJson({ ok: false, error: `人格「${validName}」不存在` }, 404);
            return true;
          }
          rawContent = ctx.readRoleContent(validName);
        }
        const av = resolveAvatarForRoleOrContent(roleName, rawContent);
        const selfUid = ctx.selfUserId || ctx.getSelfUserId?.() || ctx.bot?.selfInfo?.user_id || '';
        const audit = inspectRoleCardForSharing({
          roleName,
          rawContent,
          hasAvatar: Boolean(av),
          avatarFileName: av?.fileName || '',
          ownerQq: ctx.cfg?.ownerQQ || '',
          selfUserId: selfUid,
          hasKnownTokenFragment: ctx.hasKnownTokenFragment,
          patchMeta: (body?.patchMeta && typeof body.patchMeta === 'object') ? body.patchMeta : null,
          autoRedact: body?.autoRedact === true,
        });
        sendJson(audit);
      } catch (err) {
        sendJson(
          { ok: false, code: err?.code || 'ERR_SHARE_INSPECT', error: err?.message || String(err) },
          err?.statusCode || 400,
        );
      }
      return true;
    }

    // 9) 一键打包导出符合 agy-soul-cards PR 目录规范的投稿包 (.zip Base64)
    if (req.method === 'POST' && pathname === '/api/roles/export-submission-pack') {
      const body = await readBody();
      try {
        const roleName = String(body?.name || body?.role || '').trim();
        let rawContent = typeof body?.content === 'string' ? body.content : '';
        if (!rawContent) {
          const validName = ctx.validateRoleName(roleName);
          if (!fs.existsSync(ctx.roleFilePath(validName))) {
            sendJson({ ok: false, error: `人格「${validName}」不存在` }, 404);
            return true;
          }
          rawContent = ctx.readRoleContent(validName);
        }
        const av = resolveAvatarForRoleOrContent(roleName, rawContent);
        const selfUid = ctx.selfUserId || ctx.getSelfUserId?.() || ctx.bot?.selfInfo?.user_id || '';
        const pack = buildSoulCardsSubmissionZip({
          roleName,
          rawContent,
          lang: String(body?.lang || 'zh-CN').trim(),
          category: String(body?.category || 'companion').trim(),
          avatarBuffer: av?.buffer || null,
          avatarFileName: av?.fileName || '',
          githubHandle: String(body?.githubHandle || '').trim(),
          ownerQq: ctx.cfg?.ownerQQ || '',
          selfUserId: selfUid,
          hasKnownTokenFragment: ctx.hasKnownTokenFragment,
          patchMeta: (body?.patchMeta && typeof body.patchMeta === 'object') ? body.patchMeta : null,
          autoRedact: body?.autoRedact === true,
          confirmWarnings: body?.confirmWarnings === true,
        });
        ctx.log?.(`控制台：导出角色「${roleName || pack.slug}」agy-soul-cards 投稿包 (${pack.fileName}, ${pack.sizeBytes} B)`);
        sendJson({
          ok: true,
          slug: pack.slug,
          fileName: pack.fileName,
          zipBase64: pack.zipBase64,
          sha256: pack.sha256,
          sizeBytes: pack.sizeBytes,
          files: pack.files,
          metaJson: pack.metaJson,
          audit: pack.audit,
        });
      } catch (err) {
        sendJson(
          {
            ok: false,
            code: err?.code || 'ERR_EXPORT_SUBMISSION_PACK',
            error: err?.message || String(err),
            ...(err?.audit ? { audit: err.audit } : {}),
          },
          err?.statusCode || 400,
        );
      }
      return true;
    }

    // 10) 角色×用户组合隔离的第一人称羁绊印象与猫猫手账（猫的记忆 SQLite 驱动）
    if (req.method === 'GET' && pathname === '/api/roles/bond-diary') {
      if (!ctx.sqliteMemory || typeof ctx.sqliteMemory.getRoleBond !== 'function') {
        sendJson({ ok: false, error: '猫的记忆 SQLite 引擎尚未就绪' }, 503);
        return true;
      }
      try {
        const roleName = ctx.validateRoleName(url.searchParams.get('name') || url.searchParams.get('role'));
        const peerKey = String(url.searchParams.get('peerKey') || 'owner').trim() || 'owner';
        const bond = ctx.sqliteMemory.getRoleBond({ roleName, peerKey });
        const diaries = ctx.sqliteMemory.listRoleDiaries({ roleName, peerKey, limit: 30 });
        const bonds = ctx.sqliteMemory.listRoleBonds({ roleName, limit: 30 });
        sendJson({
          ok: true,
          role: roleName,
          peerKey,
          bond,
          diaries,
          bonds,
        });
      } catch (err) {
        sendJson({ ok: false, error: err?.message || String(err) }, 400);
      }
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/roles/bond-diary') {
      if (!ctx.sqliteMemory || typeof ctx.sqliteMemory.upsertRoleBond !== 'function') {
        sendJson({ ok: false, error: '猫的记忆 SQLite 引擎尚未就绪' }, 503);
        return true;
      }
      const body = await readBody();
      try {
        const roleName = ctx.validateRoleName(body?.name || body?.role);
        const peerKey = String(body?.peerKey || 'owner').trim() || 'owner';
        const action = String(body?.action || 'save_bond').trim();

        if (action === 'save_bond') {
          const bond = ctx.sqliteMemory.upsertRoleBond({
            roleName,
            peerKey,
            peerName: body?.peerName !== undefined ? String(body.peerName) : undefined,
            impression: body?.impression !== undefined ? String(body.impression) : undefined,
            sharedNickname: body?.sharedNickname !== undefined ? String(body.sharedNickname) : undefined,
          });
          sendJson({ ok: true, role: roleName, peerKey, bond });
          return true;
        }
        if (action === 'add_diary') {
          const entryText = String(body?.entry || '').trim();
          if (!entryText) {
            sendJson({ ok: false, error: '请先输入第一人称手账内容' }, 400);
            return true;
          }
          const diary = ctx.sqliteMemory.addRoleDiaryEntry({
            roleName,
            peerKey,
            peerName: String(body?.peerName || ''),
            mood: String(body?.mood || ''),
            entry: entryText,
            source: 'console',
          });
          const diaries = ctx.sqliteMemory.listRoleDiaries({ roleName, peerKey, limit: 30 });
          sendJson({ ok: true, role: roleName, peerKey, diary, diaries });
          return true;
        }
        if (action === 'delete_diary') {
          const del = ctx.sqliteMemory.deleteRoleDiaryEntry(body?.id, { roleName });
          const diaries = ctx.sqliteMemory.listRoleDiaries({ roleName, peerKey, limit: 30 });
          sendJson({ ok: true, role: roleName, peerKey, deleted: del.deleted, diaries });
          return true;
        }
        sendJson({ ok: false, error: `未知操作: ${action}` }, 400);
      } catch (err) {
        sendJson({ ok: false, error: err?.message || String(err) }, 400);
      }
      return true;
    }

    return false;
  };
}
