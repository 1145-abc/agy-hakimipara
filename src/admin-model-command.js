/**
 * 管理员内置 /model 斜杠指令处理器 (src/admin-model-command.js)
 *
 * 仅管理员（ownerQQ）在 QQ/微信群或私聊中使用，0-Token 直接在桥接主进程执行：
 * - /model                      查看当前模型、思考强度与推理后端
 * - /model list                 列出当前账号可用模型及编号
 * - /model <编号>               按编号快速切换模型
 * - /model <ID或关键词> [强度]  按精确 ID 或唯一关键词切换模型（可选 0-5 或英文思考强度）
 * - /model effort [强度/0-5]    查看或切换当前思考强度（0=none, 1=low, 2=medium, 3=high, 4=xhigh, 5=max）
 */
import path from 'node:path';
import { DEFAULT_AGY_MODEL } from './agy-client.js';
import { isExternalChatBackendMode, normalizeExternalApiConfig } from './external-chat-backend.js';

export const EFFORT_ENTRIES = Object.freeze([
  { num: '0', id: 'none', label: '关闭 (none)' },
  { num: '1', id: 'low', label: '低 (low)' },
  { num: '2', id: 'medium', label: '中 (medium)' },
  { num: '3', id: 'high', label: '高 (high)' },
  { num: '4', id: 'xhigh', label: '极高 (xhigh)' },
  { num: '5', id: 'max', label: '最大 (max)' },
]);

const VALID_EFFORTS = new Set(EFFORT_ENTRIES.map((e) => e.id));
const EFFORT_BY_NUM = new Map(EFFORT_ENTRIES.map((e) => [e.num, e.id]));
const EFFORT_TAIL_RE = /-(low|medium|high|xhigh|max)$/i;
const RETIRED_GPT_MODEL_RE = /^gpt(?:-|_|$)|\bgpt-oss\b/i;

export function parseEffortInput(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return '';
  if (EFFORT_BY_NUM.has(s)) return EFFORT_BY_NUM.get(s);
  if (VALID_EFFORTS.has(s)) return s;
  return '';
}

export function normalizeModelList(rawModels) {
  if (!Array.isArray(rawModels)) return [];
  const out = [];
  for (const item of rawModels) {
    const id = typeof item === 'string' ? item.trim() : String(item?.id ?? '').trim();
    if (!id || RETIRED_GPT_MODEL_RE.test(id)) continue;
    const name = typeof item === 'string' ? id : String(item?.name || id).trim();
    const group = typeof item === 'string' ? '' : String(item?.group || '').trim();
    out.push({ id, name, group });
  }
  return out;
}

export function resolveTargetModel(models, query) {
  const q = String(query ?? '').trim();
  if (!q) return { error: '请提供模型编号或关键词。' };

  if (/^\d+$/.test(q)) {
    const idx = Number(q) - 1;
    if (idx >= 0 && idx < models.length) {
      return { model: models[idx] };
    }
    if (models.length === 0) {
      return { error: '当前未获取到可选模型列表，请直接输入模型 ID 或稍后再试。' };
    }
    return { error: `编号超出范围（1 ~ ${models.length}），请先发 /model list 查看。` };
  }

  const lower = q.toLowerCase();
  const exact = models.find((m) => m.id.toLowerCase() === lower || m.name.toLowerCase() === lower);
  if (exact) return { model: exact };

  const tokens = lower.split(/[\s_-]+/).filter(Boolean);
  const matches = models.filter((m) => {
    const hay = `${m.id} ${m.name}`.toLowerCase();
    return tokens.every((t) => hay.includes(t));
  });

  if (matches.length === 1) return { model: matches[0] };
  if (matches.length > 1) {
    const lines = [`匹配到 ${matches.length} 个模型，请指定更精确的名称或直接用编号切换：`];
    for (const m of matches.slice(0, 10)) {
      const idx = models.indexOf(m) + 1;
      lines.push(`${idx}. ${m.name} [${m.id}]`);
    }
    return { error: lines.join('\n') };
  }
  return { error: `未找到匹配「${q}」的模型，请发 /model list 查看可用列表。` };
}

export function formatModelStatus({ model, reasoningEffort, backend, models }) {
  const cur = models.find((m) => m.id === model);
  const label = cur && cur.name !== cur.id ? `${cur.name} (${cur.id})` : model;
  return [
    `当前模型：${label}`,
    `思考强度：${reasoningEffort || '未设置'}`,
    `推理后端：${backend || '未知'}`,
    '用法：/model list 查看列表｜/model <编号或关键词> [0-5] 切换｜/model effort [0-5]',
  ].join('\n');
}

export function formatModelList({ model, models }) {
  if (models.length === 0) {
    return `当前模型：${model}\n未获取到可选模型列表。`;
  }
  const lines = [`可用模型（共 ${models.length} 个，当前标 ✅）：`];
  models.forEach((m, idx) => {
    const mark = m.id === model ? ' ✅' : '';
    const display = m.name && m.name !== m.id ? `${m.name} [${m.id}]` : m.id;
    lines.push(`${idx + 1}. ${display}${mark}`);
  });
  lines.push('发送 /model <编号> [0-5] 或 /model <关键词> 即可切换。');
  return lines.join('\n');
}

export function formatEffortList(currentEffort, allowedEfforts = null) {
  const allowSet = Array.isArray(allowedEfforts) && allowedEfforts.length > 0
    ? new Set(allowedEfforts)
    : VALID_EFFORTS;
  const lines = [`当前思考强度：${currentEffort || '未设置'}`, '可选思考强度（数字或英文均可）：'];
  for (const e of EFFORT_ENTRIES) {
    if (!allowSet.has(e.id)) continue;
    const mark = e.id === currentEffort ? ' ✅' : '';
    lines.push(`${e.num}. ${e.label}${mark}`);
  }
  lines.push('用法：/model effort <0-5或英文>｜/model <模型编号> <0-5>');
  return lines.join('\n');
}

function expandSessionKeyCandidates(rawKey) {
  const s = String(rawKey || '').trim();
  if (!s) return [];
  const out = [s];
  if (s.startsWith('qq:')) {
    const bare = s.slice(3);
    if (bare) out.push(bare);
  } else if (/^(?:group|private):/i.test(s)) {
    out.push(`qq:${s}`);
  }
  return out;
}

export function createAdminModelCommandHandler({
  ROOT,
  getCfg,
  getState,
  getApi,
  getIsAgyBackend,
  readConfigObject,
  atomicWriteJson,
  agyEffortOptions,
  normalizeReasoningEffort,
  bumpModelSelectionEpoch,
  log = () => {},
}) {
  function collectOverriddenSessionIds() {
    const out = new Set();
    const cfg = getCfg?.();
    const state = getState?.();
    const overrides = cfg?.agy?.sessionModelOverrides;
    const sessions = state?.sessions;
    if (!overrides || typeof overrides !== 'object' || !sessions || typeof sessions !== 'object') {
      return out;
    }
    for (const [k, ov] of Object.entries(overrides)) {
      if (!ov || typeof ov !== 'object' || (!ov.model && !ov.effort)) continue;
      for (const candidateKey of expandSessionKeyCandidates(k)) {
        const sid = sessions[candidateKey];
        if (typeof sid === 'string' && sid) out.add(sid);
      }
    }
    return out;
  }

  async function getSnapshot() {
    const cfg = getCfg?.() || {};
    const api = getApi?.();
    const isAgyBackend = Boolean(getIsAgyBackend?.());
    const activeBackendMode = isAgyBackend
      ? String(api?.backendMode || cfg.agy?.backendMode || '').trim().toLowerCase()
      : '';
    const isExternal = isAgyBackend && isExternalChatBackendMode(activeBackendMode);

    let model;
    let reasoningEffort;
    let allowedEfforts;
    if (isExternal) {
      const ext = api?.getExternalApiConfig?.({ maskSecret: false })
        || normalizeExternalApiConfig(cfg.agy?.externalApi || {});
      model = activeBackendMode === 'gemini-api' ? ext.geminiModel : ext.openaiModel;
      reasoningEffort = 'none';
      allowedEfforts = ['none'];
    } else if (isAgyBackend) {
      model = String(cfg.agy?.model || cfg.dsh?.model || DEFAULT_AGY_MODEL);
      reasoningEffort = String(cfg.agy?.effort || cfg.dsh?.reasoningEffort || 'low');
      allowedEfforts = [...(typeof agyEffortOptions === 'function' ? agyEffortOptions() : ['low', 'medium', 'high', 'xhigh', 'max']), 'none'];
    } else {
      model = String(cfg.dsh?.model || 'deepseek-flash');
      reasoningEffort = String(cfg.dsh?.reasoningEffort || 'max');
      allowedEfforts = EFFORT_ENTRIES.map((e) => e.id);
    }

    let rawModels = [];
    try {
      if (typeof api?.fetchAvailableModels === 'function') {
        const fetched = await api.fetchAvailableModels({ force: false });
        if (Array.isArray(fetched?.models)) rawModels = fetched.models;
      }
    } catch {}

    return {
      backend: isExternal ? activeBackendMode : (cfg.backend || (isAgyBackend ? 'agy-cli' : 'dsh')),
      activeBackendMode,
      isAgyBackend,
      isExternal,
      model,
      reasoningEffort,
      allowedEfforts: [...new Set(allowedEfforts)],
      models: normalizeModelList(rawModels),
    };
  }

  function applyExternalModelUpdate(nextModelRaw, snapshot) {
    const cfg = getCfg?.() || {};
    const api = getApi?.();
    const clean = String(nextModelRaw ?? '').trim();
    if (!clean || clean.length > 160 || /\p{Cc}/u.test(clean)) {
      throw new Error('模型名称无效或包含非法字符');
    }
    const extModel = snapshot.activeBackendMode === 'gemini-api'
      ? clean.replace(/^models\//i, '')
      : clean;
    const prevExt = api?.getExternalApiConfig?.({ maskSecret: false })
      || normalizeExternalApiConfig(cfg.agy?.externalApi || {});
    const nextExt = normalizeExternalApiConfig(
      snapshot.activeBackendMode === 'gemini-api' ? { geminiModel: extModel } : { openaiModel: extModel },
      prevExt,
    );
    const configFile = path.join(ROOT, 'config.json');
    const file = typeof readConfigObject === 'function' ? readConfigObject(configFile) : {};
    file.agy = { ...(file.agy ?? {}), externalApi: nextExt };
    file.dsh = { ...(file.dsh ?? {}), provider: snapshot.activeBackendMode, model: extModel };
    if (typeof atomicWriteJson === 'function') {
      atomicWriteJson(configFile, file);
    }
    cfg.agy = { ...(cfg.agy ?? {}), externalApi: nextExt };
    cfg.dsh = { ...(cfg.dsh ?? {}), provider: snapshot.activeBackendMode, model: extModel };
    api?.setExternalApiConfig?.(nextExt, { replace: true });
    bumpModelSelectionEpoch?.();
    log(`管理员斜杠指令 /model：外部推理模型已更新（backend=${snapshot.backend}, model=${extModel}）`);
    return { model: extModel, reasoningEffort: 'none', rotatedSessions: 0 };
  }

  function applyUpdate({ model, effort, snapshot }) {
    const cfg = getCfg?.() || {};
    const api = getApi?.();
    const isAgyBackend = snapshot.isAgyBackend;

    const nextModel = model || snapshot.model;
    if (!nextModel || nextModel.length > 160 || /\p{Cc}/u.test(nextModel)) {
      throw new Error('模型名称无效或包含非法字符');
    }
    let nextEffort = effort !== undefined && effort !== '' ? effort : snapshot.reasoningEffort;
    if (typeof normalizeReasoningEffort === 'function') {
      nextEffort = normalizeReasoningEffort(nextEffort);
    }
    if (!snapshot.allowedEfforts.includes(nextEffort)) {
      throw new Error(`思考强度无效，可选：${snapshot.allowedEfforts.join(' / ')}`);
    }

    const configFile = path.join(ROOT, 'config.json');
    const file = typeof readConfigObject === 'function' ? readConfigObject(configFile) : {};
    const nextProvider = isAgyBackend
      ? 'antigravity'
      : String(cfg.dsh?.provider || file.dsh?.provider || 'deepseek-official');

    file.dsh = { ...(file.dsh ?? {}), provider: nextProvider, model: nextModel, reasoningEffort: nextEffort };
    if (isAgyBackend) {
      file.agy = { ...(file.agy ?? {}), model: nextModel, effort: nextEffort };
    }
    if (typeof atomicWriteJson === 'function') {
      atomicWriteJson(configFile, file);
    }

    cfg.dsh = { ...(cfg.dsh ?? {}), provider: nextProvider, model: nextModel, reasoningEffort: nextEffort };
    let rotatedSessions = 0;
    const skipSessionIds = collectOverriddenSessionIds();
    if (isAgyBackend) {
      cfg.agy = { ...(cfg.agy ?? {}), model: nextModel, effort: nextEffort };
      if (typeof api?.setDefaultModel === 'function') {
        const res = api.setDefaultModel({ model: nextModel, effort: nextEffort, skipSessionIds });
        rotatedSessions = Number(res?.rotatedCount) || 0;
      }
    }
    bumpModelSelectionEpoch?.();
    log(`管理员斜杠指令 /model：模型配置已更新（backend=${snapshot.backend}, model=${nextModel}, reasoningEffort=${nextEffort}${rotatedSessions > 0 ? `, 已解绑 ${rotatedSessions} 个旧模型会话` : ''}）`);
    return { model: nextModel, reasoningEffort: nextEffort, rotatedSessions };
  }

  return async function handleAdminModelCommand(plainContent) {
    const rawArgs = String(plainContent ?? '').replace(/^\/model\b/i, '').trim();
    const snapshot = await getSnapshot();

    if (!rawArgs) {
      return formatModelStatus(snapshot);
    }

    const parts = rawArgs.split(/\s+/).filter(Boolean);
    const firstLower = parts[0].toLowerCase();

    if (firstLower === 'list' || firstLower === 'ls' || firstLower === 'all') {
      return formatModelList(snapshot);
    }

    if (firstLower === 'effort' || firstLower === 'thinking') {
      if (snapshot.isExternal) {
        return `当前处于外部 API 后端（${snapshot.backend}，模型：${snapshot.model}），思考强度由外部模型自行控制（固定为 none）。`;
      }
      if (parts.length < 2) {
        return formatEffortList(snapshot.reasoningEffort, snapshot.allowedEfforts);
      }
      const nextEffort = parseEffortInput(parts[1]);
      if (!nextEffort || !snapshot.allowedEfforts.includes(nextEffort)) {
        return `思考强度无效，请输入 0-5 或英文。\n${formatEffortList(snapshot.reasoningEffort, snapshot.allowedEfforts)}`;
      }
      const updated = applyUpdate({ effort: nextEffort, snapshot });
      return `已切换思考强度：${updated.reasoningEffort}（当前模型：${updated.model}）`;
    }

    if (snapshot.isExternal) {
      if (snapshot.models.length > 0) {
        const resolvedExt = resolveTargetModel(snapshot.models, parts.join(' '));
        if (resolvedExt.model) {
          const updatedExt = applyExternalModelUpdate(resolvedExt.model.id, snapshot);
          return `已切换外部模型：${resolvedExt.model.name} [${updatedExt.model}]（后端：${snapshot.backend}，下一轮对话生效）`;
        }
        if (/^\d+$/.test(parts[0])) return resolvedExt.error;
      } else if (/^\d+$/.test(parts[0])) {
        return `当前处于外部 API 后端（${snapshot.backend}，模型：${snapshot.model}），未获取到编号列表；可直接发 /model <模型ID> 切换，或在控制台「引擎与模型」页面选择。`;
      }
      if (parts.length === 1 && /^[a-z0-9._:/-]+$/i.test(parts[0])) {
        const updatedExt = applyExternalModelUpdate(parts[0], snapshot);
        return `已切换外部模型：${updatedExt.model}（后端：${snapshot.backend}，下一轮对话生效）`;
      }
      return `当前处于外部 API 后端（${snapshot.backend}，模型：${snapshot.model}），请直接发送 /model <精确模型ID> 或在控制台「引擎与模型」页面切换。`;
    }

    let explicitEffort = '';
    let resolved = null;
    const tailToken = parts.length >= 2 ? parts[parts.length - 1] : '';
    const parsedTailEffort = tailToken ? parseEffortInput(tailToken) : '';

    if (parts.length >= 2 && parsedTailEffort) {
      const strippedQuery = parts.slice(0, -1).join(' ');
      const fullQuery = parts.join(' ');
      const strippedLower = strippedQuery.toLowerCase();
      const isIndexPlusEffort = parts.length === 2 && /^\d+$/.test(parts[0]);
      const isExactModelPlusEffort = snapshot.models.some(
        (m) => m.id.toLowerCase() === strippedLower || m.name.toLowerCase() === strippedLower,
      );
      if (isIndexPlusEffort || isExactModelPlusEffort) {
        explicitEffort = parsedTailEffort;
        resolved = resolveTargetModel(snapshot.models, strippedQuery);
      } else {
        const strippedRes = resolveTargetModel(snapshot.models, strippedQuery);
        const fullRes = resolveTargetModel(snapshot.models, fullQuery);
        if (strippedRes.model) {
          const digitPartOfVersion = /^\d$/.test(tailToken)
            && new RegExp(`(?:^|[\\s_-])${tailToken}(?:\\.\\d+)?(?:$|[\\s_-])`, 'i').test(`${strippedRes.model.id} ${strippedRes.model.name}`);
          if (digitPartOfVersion) {
            resolved = strippedRes;
          } else {
            explicitEffort = parsedTailEffort;
            resolved = strippedRes;
          }
        } else if (fullRes.model) {
          // 例如 /model sonnet high：前缀 sonnet 命中多个变体，而完整词组唯一定位 Claude Sonnet 5.5 (High)
          resolved = fullRes;
        } else {
          resolved = strippedRes;
        }
      }
    } else {
      resolved = resolveTargetModel(snapshot.models, parts.join(' '));
    }

    if (resolved.error) {
      return resolved.error;
    }

    const target = resolved.model;
    const tailMatch = target.id.match(EFFORT_TAIL_RE);
    const inferredEffort = tailMatch ? tailMatch[1].toLowerCase() : '';
    const nextEffort = explicitEffort
      || (inferredEffort && snapshot.allowedEfforts.includes(inferredEffort) ? inferredEffort : snapshot.reasoningEffort);

    const updated = applyUpdate({ model: target.id, effort: nextEffort, snapshot });
    const extra = updated.rotatedSessions > 0
      ? `（已解绑 ${updated.rotatedSessions} 个旧会话，下轮起用新模型）`
      : '（下一轮对话生效）';
    return `已切换模型：${target.name} [${updated.model}]\n思考强度：${updated.reasoningEffort} ${extra}`;
  };
}
