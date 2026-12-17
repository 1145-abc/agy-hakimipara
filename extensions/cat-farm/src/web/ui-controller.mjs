/**
 * 猫猫农场共享 UI 业务控制器 (src/web/ui-controller.mjs)
 * 供「控制台同源原生内嵌组件」与「独立本地 Web UI HTTP 服务」共同复用
 */
import {
  CROPS,
  FACILITIES,
  FARM_LEVELS,
  GRID_COLS,
  GRID_ROWS,
  MAX_TILES,
  POTS,
  QUALITY_TIERS,
} from '../constants.mjs';
import { nudgeSystemMood, readSystemMood } from '../companion-bridge.mjs';
import { buildCatCaption } from '../commands/persona.mjs';
import { resolveEffectiveConfig } from '../commands/router.mjs';
import { isAllowedLocalOneBotUrl, sendFarmPhotoToOwnerQq } from '../delivery/onebot-photo.mjs';
import {
  addFarmNote,
  buyPot,
  buySeedPack,
  buyShopItem,
  compostLeavesOrPlant,
  drainTile,
  feedCatnip,
  fertilizeTile,
  getNextTileUnlockCost,
  harvestCrops,
  manageCollection,
  manageFacility,
  parsePatrolActions,
  parsePatrolTimes,
  placePot,
  plantCrop,
  removeCrop,
  removePot,
  renameFarm,
  runScheduledPatrol,
  sellItems,
  setIrrigation,
  transplantCrop,
  unlockTile,
  updatePatrolSchedule,
  upgradeFarm,
  waterTiles,
} from '../engine/actions.mjs';
import { appendFarmLog, countUnreadLogs, formatFarmLogsForCat, markLogsRead, queryFarmLogs } from '../engine/logs.mjs';
import { calculateBasketSummary, calculateFarmRating, getNextLevelInfo } from '../engine/scoring.mjs';
import { getFarmTodoSummary, simulateFarmTo } from '../engine/simulation.mjs';
import { countUnlockedTiles } from '../engine/state.mjs';
import { renderFarmPosterPng } from '../render/png-renderer.mjs';

export function createFarmUiController({
  storage,
  companionStatePath = '',
  getConfig = () => ({}),
  sendPhotoImpl = sendFarmPhotoToOwnerQq,
  nowFn = () => Date.now(),
} = {}) {
  function buildStatePayload(state, rawConfig, nowMs, systemMood) {
    const effConfig = resolveEffectiveConfig(rawConfig, state);
    const { rating } = calculateFarmRating(state);
    const nextLevel = getNextLevelInfo(state);
    const unlockedCount = countUnlockedTiles(state);
    const nextTileCost = getNextTileUnlockCost(state);
    const basket = calculateBasketSummary(state.basket);
    const todo = getFarmTodoSummary(state, effConfig.daylightMode, nowMs);

    return {
      ok: true,
      state,
      systemMood,
      logs: queryFarmLogs(state, { actor: 'all', limit: 50 }),
      unreadLogsForOwner: countUnreadLogs(state, 'owner'),
      unreadLogsForCat: countUnreadLogs(state, 'cat'),
      rating,
      nextLevel,
      unlockedCount,
      nextTileCost,
      grid: { cols: GRID_COLS, rows: GRID_ROWS, maxTiles: MAX_TILES },
      basket,
      todo,
      daylight: todo.daylight,
      effectiveConfig: {
        autoCareMode: effConfig.autoCareMode,
        daylightMode: 'realtime',
        onebotReady: isAllowedLocalOneBotUrl(rawConfig?.onebotHttpUrl),
        ownerQqForWebPhoto: String(rawConfig?.ownerQqForWebPhoto || '').trim(),
        patrolTimes: effConfig.patrolTimes || parsePatrolTimes(rawConfig?.patrolTimes),
        patrolCondition: effConfig.patrolCondition || 'on_need',
        patrolActions: effConfig.patrolActions || parsePatrolActions(rawConfig?.patrolActions),
        patrolReportMode: effConfig.patrolReportMode || 'photo_text',
      },
      catalog: {
        crops: CROPS,
        pots: POTS,
        facilities: FACILITIES,
        levels: FARM_LEVELS,
        qualityTiers: QUALITY_TIERS,
      },
    };
  }

  function loadAndSim(nowMs, configOverride = null) {
    const rawConfig = configOverride && typeof configOverride === 'object' ? configOverride : (getConfig() || {});
    const { state, photosDir, savePath } = storage.loadOwnerFarm({
      farmNameFallback: rawConfig.farmName || '哈基米的向阳小菜园',
      nowMs,
    });
    const effConfig = resolveEffectiveConfig(rawConfig, state);
    const systemMood = readSystemMood({ stateFilePath: companionStatePath, nowMs });
    const simRes = simulateFarmTo(state, nowMs, effConfig, { systemMood });
    if (simRes.simulatedHours > 0) {
      storage.saveOwnerFarm(state);
    }
    return { state, rawConfig, effConfig, photosDir, savePath, systemMood };
  }

  function executeUiAction(state, body, nowMs) {
    const type = String(body?.type || '').trim();
    switch (type) {
      case 'rename': return renameFarm(state, body.name);
      case 'unlock': return unlockTile(state, body.coord);
      case 'upgrade': return upgradeFarm(state);
      case 'plant': return plantCrop(state, body.crop, body.coord, nowMs);
      case 'water': return waterTiles(state, body.target || '');
      case 'drain': return drainTile(state, body.coord, body.amount);
      case 'irrigate': return setIrrigation(state, body.target, body.mode);
      case 'harvest': return harvestCrops(state, body.target || '', nowMs);
      case 'transplant': return transplantCrop(state, body.from, body.to);
      case 'remove': return removeCrop(state, body.coord);
      case 'compost': return compostLeavesOrPlant(state, body.target || '落叶');
      case 'fertilize': return fertilizeTile(state, body.coord, body.portions || 1);
      case 'facility': return manageFacility(state, body.act, body.facility, body.coord);
      case 'buy': return buyShopItem(state, body.item, body.count ?? body.coord ?? '');
      case 'buy_seed': return buySeedPack(state, body.crop, body.portions || 1);
      case 'buy_pot': return buyPot(state, body.pot, body.count || 1);
      case 'place_pot': return placePot(state, body.pot, body.coord);
      case 'remove_pot': return removePot(state, body.coord);
      case 'sell': return sellItems(state, Array.isArray(body.args) ? body.args : []);
      case 'collection': return manageCollection(state, body.sub, body.arg1, body.arg2);
      case 'feed': return feedCatnip(state, nowMs);
      case 'note': return addFarmNote(state, body.text, nowMs);
      case 'mark_logs_read': {
        const reader = body.reader === 'cat' ? 'cat' : (body.reader === 'both' ? 'both' : 'owner');
        const ids = Array.isArray(body.ids)
          ? body.ids.map((x) => String(x ?? '').trim()).filter(Boolean)
          : (body.id ? [String(body.id).trim()] : []);
        const seqs = Array.isArray(body.seqs)
          ? body.seqs
          : (body.seq !== undefined && body.seq !== '' ? [body.seq] : []);
        const hasSelective = ids.length > 0 || seqs.length > 0;
        const cnt = markLogsRead(state, reader, hasSelective ? { ids, seqs } : (body.throughSeq ?? Infinity));
        const whoLabel = reader === 'cat' ? '猫猫' : (reader === 'both' ? '双方' : '主人');
        const msg = cnt > 0
          ? (hasSelective
            ? `已将选中的 ${cnt} 条日志标为${whoLabel}已读`
            : `已将全部 ${cnt} 条未读日志标为${whoLabel}已读`)
          : (hasSelective ? `选中的日志均已为${whoLabel}已读` : `当前没有${whoLabel}未读日志`);
        return {
          ok: true,
          changed: cnt > 0,
          markedCount: cnt,
          skipActionLog: true,
          message: msg,
        };
      }
      case 'patrol_config': return updatePatrolSchedule(state, body);
      case 'patrol_now': {
        const res = runScheduledPatrol(state, resolveEffectiveConfig(body._config || {}, state), nowMs, { force: true });
        return {
          ok: true,
          changed: res.changed,
          skipActionLog: true,
          reportText: res.reportText,
          message: res.reportText.replace(/\n+/g, ' '),
        };
      }
      case 'autocare': {
        const rawMode = String(body.mode || '').trim();
        const mode = rawMode === 'ai-remind' ? 'ai-patrol' : rawMode;
        if (!['off', 'ai-patrol'].includes(mode)) {
          return { ok: false, changed: false, message: '提醒模式仅支持：off / ai-patrol' };
        }
        state.autoCare.modeOverride = mode;
        return {
          ok: true,
          changed: true,
          skipActionLog: true,
          message: mode === 'ai-patrol'
            ? '已开启宠物主动提醒（仅在允许时段且有待办时限频提醒）'
            : '已关闭宠物主动提醒（纯手动 · 0 Token）',
        };
      }
      default:
        return { ok: false, changed: false, message: `未知操作类型: ${type}` };
    }
  }

  function getStatePayload(configOverride = null) {
    const nowMs = nowFn();
    const { state, rawConfig, systemMood } = loadAndSim(nowMs, configOverride);
    return buildStatePayload(state, rawConfig, nowMs, systemMood);
  }

  function runAction(body = {}, configOverride = null, { source = 'console' } = {}) {
    const nowMs = nowFn();
    const loaded = loadAndSim(nowMs, configOverride);
    const { state, rawConfig } = loaded;
    let { systemMood } = loaded;
    const resAction = executeUiAction(state, { ...body, _config: rawConfig }, nowMs);
    if (resAction.changed) {
      if (!resAction.skipActionLog) {
        appendFarmLog(state, {
          actor: resAction.actor || (body?.actor === 'cat' ? 'cat' : 'owner'),
          source: resAction.source || source,
          action: String(body?.type || 'action'),
          summary: resAction.noteText
            ? `${body?.actor === 'cat' ? '猫猫留言' : '主人留言'}：「${resAction.noteText}」`
            : resAction.message,
          nowMs,
        });
      }
      if (resAction.moodDelta) {
        systemMood = nudgeSystemMood({
          ...resAction.moodDelta,
          stateFilePath: companionStatePath,
          nowMs,
        });
      }
      storage.saveOwnerFarm(state);
    }
    return {
      ok: resAction.ok,
      message: resAction.message,
      moodDelta: resAction.moodDelta || null,
      statePayload: buildStatePayload(state, rawConfig, nowMs, systemMood),
    };
  }

  function getPosterPng(configOverride = null) {
    const nowMs = nowFn();
    const { state, effConfig, photosDir, systemMood } = loadAndSim(nowMs, configOverride);
    const rendered = renderFarmPosterPng(state, effConfig, nowMs, {
      saveToDir: photosDir,
      systemMood,
      allowSvgFallback: true,
    });
    if (!rendered.pngBuffer) {
      const svgBuf = Buffer.from(rendered.svg, 'utf8');
      return {
        ok: true,
        pngBuffer: null,
        dataUrl: `data:image/svg+xml;base64,${svgBuf.toString('base64')}`,
        savedPath: '',
        width: rendered.width,
        height: rendered.height,
        sizeBytes: svgBuf.length,
        fallbackSvg: true,
      };
    }
    return {
      ok: true,
      pngBuffer: rendered.pngBuffer,
      dataUrl: `data:image/png;base64,${rendered.pngBuffer.toString('base64')}`,
      savedPath: rendered.savedPath,
      width: rendered.width,
      height: rendered.height,
      sizeBytes: rendered.pngBuffer.length,
      fallbackSvg: false,
    };
  }

  function getCatLogSummary(configOverride = null, { limit = 8, markRead = false, ids = [], seqs = [] } = {}) {
    const nowMs = nowFn();
    const { state, systemMood } = loadAndSim(nowMs, configOverride);
    const idList = Array.isArray(ids) ? ids.filter(Boolean) : [];
    const seqList = Array.isArray(seqs) ? seqs.filter((x) => x !== undefined && x !== '') : [];
    const hasSelective = idList.length > 0 || seqList.length > 0;
    let markedCount = 0;
    if (markRead || hasSelective) {
      markedCount = markLogsRead(state, 'cat', hasSelective ? { ids: idList, seqs: seqList } : Infinity);
    }
    if (markedCount > 0) {
      storage.saveOwnerFarm(state);
    }
    return {
      ok: true,
      markedCount,
      systemMood,
      ...formatFarmLogsForCat(state, { limit }),
    };
  }

  async function sendPhotoToQq(ownerQq = '', configOverride = null) {
    const nowMs = nowFn();
    const { state, rawConfig, effConfig, photosDir, systemMood } = loadAndSim(nowMs, configOverride);
    const targetQq = String(ownerQq || rawConfig.ownerQqForWebPhoto || '').trim();
    if (!/^\d+$/.test(targetQq)) {
      return { ok: false, status: 400, error: '请填写有效的主人纯数字 QQ 号' };
    }
    let rendered = null;
    try {
      rendered = renderFarmPosterPng(state, effConfig, nowMs, { saveToDir: photosDir, systemMood });
    } catch (err) {
      if (err?.code === 'RESVG_MISSING') {
        return { ok: false, error: '尚未安装本地 PNG 渲染依赖 @resvg/resvg-js，请在扩展目录执行 npm install 后再发图到 QQ' };
      }
      return { ok: false, error: `生成 PNG 海报失败：${err?.message || err}` };
    }
    const caption = buildCatCaption(state, `来自互动控制台的「${state.farmName}」实拍`, effConfig, nowMs);
    const sendRes = await sendPhotoImpl({
      onebotHttpUrl: rawConfig.onebotHttpUrl,
      accessToken: rawConfig.onebotAccessToken || '',
      userId: targetQq,
      pngBuffer: rendered.pngBuffer,
      caption,
      timeoutMs: 2500,
    });
    if (!sendRes.sent) {
      return { ok: false, error: `发送未成功：${sendRes.reason}（请检查插件设置中的 onebotHttpUrl）` };
    }
    return { ok: true, message: `已成功将高清农场实拍发送到 QQ (${targetQq})！` };
  }

  return {
    getStatePayload,
    runAction,
    getPosterPng,
    getCatLogSummary,
    sendPhotoToQq,
  };
}
