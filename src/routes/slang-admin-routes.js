/**
 * 黑话词库管理、内置精选梗库一键导入、多格式词典批量导入/导出与实时联网查梗入库子路由
 * (src/routes/slang-admin-routes.js)
 *
 * 从 src/routes/console-admin.js 拆出，保持中间件鉴权与写保护语义 100% 一致。
 */
import path from 'node:path';
import { SENSITIVE_RE } from '../sensitive.js';
import {
  SLANG_STATUS,
  createSlangEntry,
  normalizeSlangScope,
  normalizeSlangExtractMinMessages,
} from '../slang-learner.js';
import {
  HIGH_RISK_SLANG_RE,
  listBuiltinSlangPacks,
  mergeImportedSlangEntries,
  parseImportedSlangPayload,
  resolveBuiltinPackEntries,
} from '../slang-packs.js';
import { lookupMemeOnline } from '../web-search.js';

export function createSlangAdminRoutes(ctx) {
  return async function handleSlangAdminRoutes(req, _res, url, { readBody, sendJson }) {
    const cfg = ctx.cfg;
    const ROOT = ctx.ROOT;
    const readConfigObject = ctx.readConfigObject;
    const atomicWriteJson = ctx.atomicWriteJson;
    const log = ctx.log;

    const autoEnableSlangIfNeeded = (wantEnable = true) => {
      if (!wantEnable || cfg.slang?.enabled === true) return false;
      try {
        const configFile = path.join(ROOT, 'config.json');
        const file = typeof readConfigObject === 'function' ? readConfigObject(configFile) : {};
        file.slang = { ...(file.slang ?? {}), enabled: true };
        atomicWriteJson?.(configFile, file);
      } catch {}
      cfg.slang = { ...(cfg.slang ?? {}), enabled: true };
      return true;
    };

    if (req.method === 'GET' && url.pathname === '/api/slang') {
      const status = url.searchParams.get('status') || '';
      const list = status ? ctx.slangEntries.filter((e) => e.status === status) : ctx.slangEntries;
      sendJson({
        entries: list,
        config: cfg.slang,
        writable: ctx.slangStoreWritable,
        packs: listBuiltinSlangPacks(ctx.slangEntries),
      });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/slang/packs') {
      sendJson({
        ok: true,
        packs: listBuiltinSlangPacks(ctx.slangEntries),
      });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/slang/export') {
      const status = String(url.searchParams.get('status') || 'confirmed').trim();
      const scopeFilter = String(url.searchParams.get('scope') || '').trim();
      const entries = (ctx.slangEntries || [])
        .filter((e) => e && e.content && (!status || status === 'all' || e.status === status))
        .filter((e) => !scopeFilter || normalizeSlangScope(e.scope) === normalizeSlangScope(scopeFilter))
        .map((e) => ({
          content: e.content,
          meaning: e.meaning || '',
          ...(e.usage ? { usage: e.usage } : {}),
          ...(e.example ? { example: e.example } : {}),
          ...(e.scope && e.scope !== 'global' ? { scope: e.scope } : {}),
        }));
      sendJson({
        ok: true,
        exportedAt: new Date().toISOString(),
        count: entries.length,
        entries,
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/slang/import') {
      const body = await readBody({ maxBytes: 4_000_000 });
      const packId = String(body?.packId ?? '').trim();
      const scope = String(body?.scope ?? 'global').trim() || 'global';
      const overwrite = body?.overwrite === true;
      const autoEnable = body?.autoEnableSlang !== false;

      let rawItems = [];
      let parseSkipped = 0;
      let importSourceLabel = '自定义词典';

      if (packId) {
        const pack = resolveBuiltinPackEntries(packId);
        if (!pack) {
          sendJson({ ok: false, error: `未知的内置梗库包 ID：${packId}` }, 400);
          return true;
        }
        rawItems = pack.entries;
        importSourceLabel = `内置梗库「${pack.name}」`;
      } else {
        const payloadSource = body?.entries ?? body?.items ?? body?.rawText ?? body?.text ?? body?.data ?? body;
        const parsed = parseImportedSlangPayload(payloadSource);
        rawItems = parsed.items;
        parseSkipped = parsed.skipped;
      }

      if (!rawItems.length) {
        sendJson({
          ok: false,
          error: '未解析出有效梗词条（请提供 JSON 数组或每行一条「词条：含义」文本）',
          parseSkipped,
        }, 400);
        return true;
      }

      const merged = mergeImportedSlangEntries(ctx.slangEntries, rawItems, {
        scope,
        overwrite,
        status: body?.asCandidate === true ? SLANG_STATUS.CANDIDATE : SLANG_STATUS.CONFIRMED,
        source: 'manual',
      });
      ctx.saveSlangStore();
      const autoEnabled = (merged.added > 0 || merged.updated > 0) ? autoEnableSlangIfNeeded(autoEnable) : false;
      log(`控制台：导入${importSourceLabel}完成（新增 ${merged.added} 条，更新 ${merged.updated} 条，跳过重复 ${merged.skippedDuplicate} 条${autoEnabled ? '，已自动开启黑话注入' : ''}）`);
      sendJson({
        ok: true,
        source: importSourceLabel,
        ...merged,
        parseSkipped,
        autoEnabled,
        config: cfg.slang,
        packs: listBuiltinSlangPacks(ctx.slangEntries),
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/slang/lookup-online') {
      const body = await readBody();
      const term = String(body?.term ?? body?.query ?? body?.content ?? '').trim().slice(0, 50);
      if (!term) {
        sendJson({ ok: false, error: '请输入要联网查询的梗或黑话词条' }, 400);
        return true;
      }
      const autoSave = body?.save === true;
      const lookup = await lookupMemeOnline(term, {
        mode: 'slang',
        root: ROOT,
        maxResults: 5,
        searchFn: ctx.webSearchFn || undefined,
      });
      if (!lookup.ok || !lookup.results.length) {
        sendJson({
          ok: false,
          term,
          error: lookup.error || '暂未在公开网页与百科检索到该词条的明确释义，可换个关键词或手动填写',
          results: [],
        }, 200);
        return true;
      }
      const topSnippet = lookup.results
        .map((r) => String(r.snippet || r.title || '').trim())
        .filter(Boolean)
        .slice(0, 2)
        .join('；')
        .slice(0, 260);
      const sources = lookup.results.map((r) => r.url).filter(Boolean).slice(0, 4);

      let savedEntry = null;
      let autoEnabled = false;
      if (autoSave && topSnippet && !SENSITIVE_RE.test(`${term}\n${topSnippet}`) && !HIGH_RISK_SLANG_RE.test(topSnippet)) {
        const merged = mergeImportedSlangEntries(ctx.slangEntries, [{
          content: term,
          meaning: topSnippet,
          sources,
        }], {
          scope: String(body?.scope || 'global'),
          overwrite: body?.overwrite !== false,
          status: SLANG_STATUS.CONFIRMED,
          source: 'manual',
        });
        if (merged.added > 0 || merged.updated > 0) {
          ctx.saveSlangStore();
          autoEnabled = autoEnableSlangIfNeeded(true);
          savedEntry = ctx.slangEntries.find(
            (e) => String(e.content).toLowerCase() === term.toLowerCase() && normalizeSlangScope(e.scope) === normalizeSlangScope(body?.scope || 'global'),
          ) || null;
          log(`控制台：联网查梗「${term}」并直接免审入库`);
        }
      }

      sendJson({
        ok: true,
        term,
        suggestedMeaning: topSnippet,
        sources,
        results: lookup.results,
        saved: Boolean(savedEntry),
        autoEnabled,
        entry: savedEntry,
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/slang') {
      const body = await readBody();
      const content = String(body.content ?? '').trim();
      if (!content) { sendJson({ ok: false, error: '黑话内容不能为空' }, 400); return true; }
      if (ctx.slangEntries.some((e) => e.content === content && normalizeSlangScope(e.scope) === 'global')) {
        sendJson({ ok: false, error: `黑话「${content}」已存在` }, 400);
        return true;
      }
      const entry = createSlangEntry({
        content,
        meaning: String(body.meaning ?? '').trim(),
        usage: String(body.usage ?? '').trim(),
        example: String(body.example ?? '').trim(),
        risk: String(body.risk ?? '').trim(),
        sources: Array.isArray(body.sources) ? body.sources.map(String).filter(Boolean) : [],
        status: body.status === SLANG_STATUS.CANDIDATE ? SLANG_STATUS.CANDIDATE : SLANG_STATUS.CONFIRMED,
        source: 'manual',
        evidence: Array.isArray(body.evidence) ? body.evidence : [],
      });
      ctx.slangEntries.push(entry);
      ctx.saveSlangStore();
      log(`控制台：新增黑话「${content}」`);
      sendJson({ ok: true, entry });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/slang/clear') {
      const body = await readBody();
      const status = String(body.status ?? '').trim();
      if (status && ![SLANG_STATUS.CANDIDATE, SLANG_STATUS.CONFIRMED, SLANG_STATUS.REJECTED].includes(status)) {
        sendJson({ ok: false, error: `无效的 status：${status}，仅支持 candidate/confirmed/rejected 或留空全部删除` }, 400);
        return true;
      }
      let removedCount = 0;
      if (status) {
        removedCount = ctx.slangEntries.filter((e) => e.status === status).length;
        ctx.slangEntries = ctx.slangEntries.filter((e) => e.status !== status);
      } else {
        removedCount = ctx.slangEntries.length;
        ctx.slangEntries = [];
        ctx.slangWindows.clear();
        ctx.slangExtractionCooldowns.clear();
        ctx.slangSubmitTimes.clear();
        ctx.slangResearchingIds.clear();
      }
      ctx.saveSlangStore();
      log(`控制台：清空黑话 ${removedCount} 条${status ? `（${status}）` : ''}`);
      sendJson({ ok: true, removedCount });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/slang/batch-delete') {
      const body = await readBody();
      const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : [];
      const status = String(body.status ?? '').trim();
      if (ids.length) {
        const idSet = new Set(ids);
        const before = ctx.slangEntries.length;
        ctx.slangEntries = ctx.slangEntries.filter((e) => !idSet.has(e.id));
        const removedCount = before - ctx.slangEntries.length;
        if (!removedCount) { sendJson({ ok: false, error: '没有匹配到要删除的黑话' }, 404); return true; }
        ctx.saveSlangStore();
        log(`控制台：批量删除黑话 ${removedCount} 条`);
        sendJson({ ok: true, removedCount });
        return true;
      }
      if (status && ![SLANG_STATUS.CANDIDATE, SLANG_STATUS.CONFIRMED, SLANG_STATUS.REJECTED].includes(status)) {
        sendJson({ ok: false, error: `无效的 status：${status}` }, 400);
        return true;
      }
      if (!status) { sendJson({ ok: false, error: '请提供 ids 或 status' }, 400); return true; }
      const removedCount = ctx.slangEntries.filter((e) => e.status === status).length;
      ctx.slangEntries = ctx.slangEntries.filter((e) => e.status !== status);
      ctx.saveSlangStore();
      log(`控制台：批量删除黑话 ${removedCount} 条（${status}）`);
      sendJson({ ok: true, removedCount });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/slang/batch-confirm') {
      const body = await readBody();
      const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : [];
      if (!ids.length) { sendJson({ ok: false, error: '请选择要确认的黑话' }, 400); return true; }
      let confirmedCount = 0;
      let skippedCount = 0;
      const skipped = [];
      for (const id of ids) {
        const idx = ctx.slangEntries.findIndex((e) => e.id === id);
        if (idx < 0) { skippedCount++; skipped.push({ id, reason: '不存在' }); continue; }
        const entry = ctx.slangEntries[idx];
        if (entry.status !== SLANG_STATUS.CANDIDATE) { skippedCount++; skipped.push({ id, content: entry.content, reason: '不是候选' }); continue; }
        if (!entry.meaning || !String(entry.meaning).trim()) { skippedCount++; skipped.push({ id, content: entry.content, reason: '缺少含义' }); continue; }
        entry.status = SLANG_STATUS.CONFIRMED;
        entry.updatedAt = new Date().toISOString();
        confirmedCount++;
      }
      if (confirmedCount) ctx.saveSlangStore();
      log(`控制台：批量确认黑话 ${confirmedCount} 条，跳过 ${skippedCount} 条`);
      sendJson({ ok: true, confirmedCount, skippedCount, skipped: skipped.slice(0, 20) });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/slang/batch-reject') {
      const body = await readBody();
      const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : [];
      if (!ids.length) { sendJson({ ok: false, error: '请选择要拒绝的黑话' }, 400); return true; }
      let rejectedCount = 0;
      for (const id of ids) {
        const idx = ctx.slangEntries.findIndex((e) => e.id === id);
        if (idx < 0) continue;
        const entry = ctx.slangEntries[idx];
        if (entry.status === SLANG_STATUS.REJECTED) continue;
        entry.status = SLANG_STATUS.REJECTED;
        entry.updatedAt = new Date().toISOString();
        rejectedCount++;
      }
      if (rejectedCount) ctx.saveSlangStore();
      log(`控制台：批量拒绝黑话 ${rejectedCount} 条`);
      sendJson({ ok: true, rejectedCount });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/slang/extract') {
      if (cfg.slang?.enabled === false) { sendJson({ ok: false, error: '黑话学习已关闭（slang.enabled=false）' }, 400); return true; }
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      if (key && ctx.slangWindows.has(key)) {
        ctx.queueSlangTask(() => ctx.runSlangExtraction(key));
        sendJson({ ok: true, key });
      } else {
        const firstKey = ctx.slangWindows.keys().next().value;
        if (!firstKey) { sendJson({ ok: false, error: '当前没有可学习消息窗口' }, 400); return true; }
        ctx.queueSlangTask(() => ctx.runSlangExtraction(firstKey));
        sendJson({ ok: true, key: firstKey });
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/slang/research') {
      if (cfg.slang?.enabled === false) { sendJson({ ok: false, error: '黑话学习已关闭（slang.enabled=false）' }, 400); return true; }
      const body = await readBody();
      const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
      const candidates = ids.length
        ? ctx.slangEntries.filter((e) => ids.includes(e.id) && e.status === SLANG_STATUS.CANDIDATE)
        : ctx.slangEntries.filter((e) => e.status === SLANG_STATUS.CANDIDATE);
      if (!candidates.length) { sendJson({ ok: false, error: '没有可研究的候选黑话' }, 400); return true; }
      ctx.queueSlangTask(() => ctx.runSlangResearch(candidates));
      sendJson({ ok: true, count: candidates.length });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/slang/config') {
      const body = await readBody();
      const oldPreset = cfg.slang?.learnerPreset;
      const oldWorkspaceTitle = cfg.slang?.workspaceTitle;
      const configFile = path.join(ROOT, 'config.json');
      const file = readConfigObject(configFile);
      const merged = { ...(file.slang ?? {}), ...body };
      if (typeof merged.enabled === 'boolean') merged.enabled = merged.enabled;
      else if (merged.enabled !== undefined) merged.enabled = merged.enabled === true;
      if (merged.autoExtract !== undefined) merged.autoExtract = merged.autoExtract === true;
      if (merged.extractMinMessages !== undefined) merged.extractMinMessages = normalizeSlangExtractMinMessages(merged.extractMinMessages);
      if (merged.extractCooldownMs !== undefined) merged.extractCooldownMs = Math.max(0, Math.round(Number(merged.extractCooldownMs) || 0));
      if (merged.injectMax !== undefined) merged.injectMax = Math.min(30, Math.max(1, Math.round(Number(merged.injectMax) || 1)));
      if (merged.autoResearch !== undefined) merged.autoResearch = merged.autoResearch === true;
      if (merged.autoConfirm !== undefined) merged.autoConfirm = merged.autoConfirm === true;
      if (merged.onlineLookup !== undefined) merged.onlineLookup = merged.onlineLookup !== false;
      if (merged.learnerPreset !== undefined) merged.learnerPreset = String(merged.learnerPreset ?? '').trim();
      if (merged.workspaceTitle !== undefined) merged.workspaceTitle = String(merged.workspaceTitle ?? '').trim() || 'QQ 黑话学习';
      if (body.inferenceThresholds !== undefined) {
        const raw = Array.isArray(body.inferenceThresholds)
          ? body.inferenceThresholds
          : String(body.inferenceThresholds).split(/[,，\s]+/);
        merged.inferenceThresholds = [...new Set(raw.map((n) => Math.max(1, Math.round(Number(n) || 1))))].sort((a, b) => a - b);
        if (!merged.inferenceThresholds.length) merged.inferenceThresholds = [2, 4, 8];
      }
      file.slang = merged;
      atomicWriteJson(configFile, file);
      cfg.slang = { ...cfg.slang, ...merged };
      if (body.learnerPreset !== undefined && String(body.learnerPreset ?? '').trim() !== String(oldPreset ?? '')) {
        ctx.invalidateSlangLearnerSession();
        log('黑话学习 preset 已变更，已重置学习会话');
      } else if (body.workspaceTitle !== undefined && String(body.workspaceTitle ?? '').trim() !== String(oldWorkspaceTitle ?? '')) {
        ctx.invalidateSlangLearnerSession();
        log('黑话学习工作区名已变更，已重置学习会话');
      }
      log('控制台：黑话系统配置已更新');
      sendJson({ ok: true, config: cfg.slang });
      return true;
    }

    const slangMatch = url.pathname.match(/^\/api\/slang\/([^/]+)(?:\/(confirm|reject))?$/);
    if (req.method === 'PATCH' && slangMatch && !slangMatch[2]) {
      const id = slangMatch[1];
      const idx = ctx.slangEntries.findIndex((e) => e.id === id);
      if (idx < 0) { sendJson({ ok: false, error: '黑话不存在' }, 404); return true; }
      const body = await readBody();
      const entry = { ...ctx.slangEntries[idx] };
      if (body.content !== undefined) entry.content = String(body.content ?? '').trim();
      if (body.content !== undefined && ctx.slangEntries.some((e) => e.id !== id && e.content === entry.content
          && normalizeSlangScope(e.scope) === normalizeSlangScope(entry.scope))) {
        sendJson({ ok: false, error: `黑话「${entry.content}」已存在` }, 400);
        return true;
      }
      if (body.meaning !== undefined) entry.meaning = String(body.meaning ?? '').trim();
      if (body.usage !== undefined) entry.usage = String(body.usage ?? '').trim();
      if (body.example !== undefined) entry.example = String(body.example ?? '').trim();
      if (body.risk !== undefined) entry.risk = String(body.risk ?? '').trim();
      if (body.sources !== undefined) entry.sources = Array.isArray(body.sources) ? body.sources.map(String).filter(Boolean).slice(0, 10) : [];
      if (body.status !== undefined && [SLANG_STATUS.CANDIDATE, SLANG_STATUS.CONFIRMED, SLANG_STATUS.REJECTED].includes(body.status)) entry.status = body.status;
      if (!entry.content) { sendJson({ ok: false, error: '黑话内容不能为空' }, 400); return true; }
      entry.updatedAt = new Date().toISOString();
      ctx.slangEntries[idx] = entry;
      ctx.saveSlangStore();
      log(`控制台：更新黑话「${entry.content}」`);
      sendJson({ ok: true, entry });
      return true;
    }
    if (req.method === 'POST' && slangMatch && slangMatch[2] === 'confirm') {
      const id = slangMatch[1];
      const idx = ctx.slangEntries.findIndex((e) => e.id === id);
      if (idx < 0) { sendJson({ ok: false, error: '黑话不存在' }, 404); return true; }
      const body = await readBody();
      const entry = ctx.slangEntries[idx];
      if (body.meaning !== undefined) entry.meaning = String(body.meaning ?? '').trim();
      if (body.usage !== undefined) entry.usage = String(body.usage ?? '').trim();
      if (body.example !== undefined) entry.example = String(body.example ?? '').trim();
      if (body.risk !== undefined) entry.risk = String(body.risk ?? '').trim();
      if (body.sources !== undefined) entry.sources = Array.isArray(body.sources) ? body.sources.map(String).filter(Boolean).slice(0, 10) : [];
      if (!entry.meaning) {
        sendJson({ ok: false, error: '请先填写含义再确认，否则不会注入 AI 上下文' }, 400);
        return true;
      }
      entry.status = SLANG_STATUS.CONFIRMED;
      entry.updatedAt = new Date().toISOString();
      ctx.saveSlangStore();
      log(`控制台：确认黑话「${entry.content}」`);
      sendJson({ ok: true, entry });
      return true;
    }
    if (req.method === 'POST' && slangMatch && slangMatch[2] === 'reject') {
      const id = slangMatch[1];
      const idx = ctx.slangEntries.findIndex((e) => e.id === id);
      if (idx < 0) { sendJson({ ok: false, error: '黑话不存在' }, 404); return true; }
      const entry = ctx.slangEntries[idx];
      entry.status = SLANG_STATUS.REJECTED;
      entry.updatedAt = new Date().toISOString();
      ctx.saveSlangStore();
      log(`控制台：拒绝黑话「${entry.content}」`);
      sendJson({ ok: true, entry });
      return true;
    }
    if (req.method === 'DELETE' && slangMatch && !slangMatch[2]) {
      const id = slangMatch[1];
      const idx = ctx.slangEntries.findIndex((e) => e.id === id);
      if (idx < 0) { sendJson({ ok: false, error: '黑话不存在' }, 404); return true; }
      const [removed] = ctx.slangEntries.splice(idx, 1);
      ctx.saveSlangStore();
      log(`控制台：删除黑话「${removed.content}」`);
      sendJson({ ok: true, removed });
      return true;
    }

    return false;
  };
}
