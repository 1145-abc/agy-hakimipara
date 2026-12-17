/**
 * QQ 主人私聊硬隔离与 /农场 指令路由器 (src/commands/router.mjs)
 */
import { nudgeSystemMood, readSystemMood } from '../companion-bridge.mjs';
import { sendFarmPhotoToOwnerQq, extractQqPrivateUserId } from '../delivery/onebot-photo.mjs';
import {
  addFarmNote,
  buyPot,
  buySeedPack,
  buyShopItem,
  compostLeavesOrPlant,
  drainTile,
  feedCatnip,
  fertilizeTile,
  formatShopText,
  formatTileDetailText,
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
  sellItems,
  setIrrigation,
  transplantCrop,
  unlockTile,
  upgradeFarm,
  waterTiles,
} from '../engine/actions.mjs';
import { appendFarmLog, countUnreadLogs, formatFarmLogsText, markLogsRead, parseLogSeqList } from '../engine/logs.mjs';
import { calculateFarmRating } from '../engine/scoring.mjs';
import { simulateFarmTo } from '../engine/simulation.mjs';
import { renderFarmPosterPng } from '../render/png-renderer.mjs';
import { buildCatCaption, buildHelpText } from './persona.mjs';

export function isOwnerQqPrivate(ctx = {}) {
  const channel = String(ctx?.incomingChannel || '').trim().toLowerCase();
  if (channel === 'wechat') return false;

  const sk = String(ctx?.sessionKey || '').trim();
  if (/^wechat:/i.test(sk)) return false;

  if (ctx?.kind === undefined && (!sk || sk === 'console:test')) {
    // 控制台无会话参数或 console:test 试跑调试（testCommand）
    return { ok: true, isConsoleTest: true };
  }

  if (sk && !/^(?:qq:)?private:\d+$/i.test(sk)) return false;
  if (ctx?.kind !== 'private') return false;
  if (ctx?.isOwner !== true) return false;
  return { ok: true, isConsoleTest: false };
}

export function resolveEffectiveConfig(config = {}, state = null) {
  const rawOverride = String(state?.autoCare?.modeOverride || '');
  const rawCfg = String(config.autoCareMode || 'off');
  const norm = (v) => (v === 'ai-patrol' || v === 'ai-remind' ? 'ai-patrol' : 'off');
  const stateTimes = Array.isArray(state?.autoCare?.patrolTimes) && state.autoCare.patrolTimes.length > 0
    ? state.autoCare.patrolTimes
    : parsePatrolTimes(config.patrolTimes);
  return {
    ...config,
    autoCareMode: rawOverride ? norm(rawOverride) : norm(rawCfg),
    patrolTimes: stateTimes,
    patrolCondition: String(state?.autoCare?.patrolCondition || config.patrolCondition || 'on_need'),
    patrolActions: state?.autoCare?.patrolActions && typeof state.autoCare.patrolActions === 'object'
      ? state.autoCare.patrolActions
      : parsePatrolActions(config.patrolActions),
    patrolReportMode: String(state?.autoCare?.patrolReportMode || config.patrolReportMode || 'photo_text'),
  };
}

export function createFarmCommandHandler({
  storage,
  companionStatePath = '',
  renderPngImpl = renderFarmPosterPng,
  sendPhotoImpl = sendFarmPhotoToOwnerQq,
  nowFn = () => Date.now(),
  log = () => {},
} = {}) {
  async function handleCommand(ctx = {}) {
    const auth = isOwnerQqPrivate(ctx);
    if (!auth) {
      return { handled: false };
    }

    const nowMs = nowFn();
    const rawConfig = ctx.config && typeof ctx.config === 'object' ? ctx.config : {};
    const { state, savePath, photosDir } = storage.loadOwnerFarm({
      farmNameFallback: rawConfig.farmName || '哈基米的向阳小菜园',
      nowMs,
    });
    const effConfig = resolveEffectiveConfig(rawConfig, state);
    let systemMood = readSystemMood({ stateFilePath: companionStatePath, nowMs });

    // 惰性推进模拟（0 Token）
    const simRes = simulateFarmTo(state, nowMs, effConfig, { systemMood });
    let dirty = simRes.simulatedHours > 0;

    const argsText = String(ctx.args ?? '').trim();
    const tokens = argsText ? argsText.split(/\s+/) : [];
    const subRaw = tokens[0] || '';
    const sub = subRaw.toLowerCase();

    let result = {
      ok: true,
      changed: false,
      shouldPhoto: false,
      message: '',
      plainOnly: false,
    };

    if (!sub || sub === '状态' || sub === 'status' || sub === '拍照' || sub === 'photo' || sub === '看园') {
      const { rating } = calculateFarmRating(state);
      const returnHint = simRes.report && simRes.report.simulatedHours >= 1
        ? `离线已静默推进 ${simRes.report.simulatedHours}h（萌发+${simRes.report.newlyGerminated} · 熟果+${simRes.report.newReadyRounds}轮）`
        : `「${state.farmName}」Lv.${state.level} · 评级 ${rating} · 猫币 ${state.coins}`;
      result = { ok: true, changed: false, shouldPhoto: true, message: returnHint };
    } else if (sub === '帮助' || sub === 'help' || sub === '?') {
      result = { ok: true, changed: false, shouldPhoto: false, plainOnly: true, message: buildHelpText() };
    } else if (sub === '改名' || sub === 'rename') {
      result = renameFarm(state, tokens.slice(1).join(' '));
    } else if (sub === '开垦' || sub === '开地' || sub === 'unlock') {
      result = unlockTile(state, tokens[1]);
    } else if (sub === '升级' || sub === '扩建' || sub === 'upgrade') {
      result = upgradeFarm(state);
    } else if (sub === '详情' || sub === '看' || sub === 'inspect') {
      result = {
        ok: true,
        changed: false,
        shouldPhoto: false,
        plainOnly: true,
        message: formatTileDetailText(state, tokens[1], effConfig.daylightMode, nowMs),
      };
    } else if (sub === '浇水' || sub === '水' || sub === 'water') {
      const isPreview = tokens.includes('预览') || tokens.includes('preview');
      const targetArg = tokens.slice(1).find((t) => t !== '预览' && t !== 'preview') || '';
      result = waterTiles(state, targetArg, { preview: isPreview });
    } else if (sub === '排水' || sub === '排' || sub === 'drain') {
      result = drainTile(state, tokens[1], tokens[2]);
    } else if (sub === '灌溉' || sub === 'irrigate') {
      result = setIrrigation(state, tokens[1], tokens[2]);
    } else if (sub === '种' || sub === '播' || sub === 'plant') {
      result = plantCrop(state, tokens[1], tokens[2], nowMs);
    } else if (sub === '收获' || sub === '收' || sub === 'harvest') {
      result = harvestCrops(state, tokens[1], nowMs);
    } else if (sub === '移栽' || sub === 'transplant') {
      result = transplantCrop(state, tokens[1], tokens[2]);
    } else if (sub === '铲除' || sub === 'remove') {
      result = removeCrop(state, tokens[1]);
    } else if (sub === '堆肥' || sub === 'compost') {
      result = compostLeavesOrPlant(state, tokens[1] || '落叶');
    } else if (sub === '施肥' || sub === 'fertilize') {
      result = fertilizeTile(state, tokens[1], tokens[2]);
    } else if (sub === '设施' || sub === 'facility') {
      result = manageFacility(state, tokens[1], tokens[2], tokens[3]);
    } else if (sub === '商店' || sub === '货摊' || sub === '货架' || sub === 'shop') {
      result = { ok: true, changed: false, shouldPhoto: false, plainOnly: true, message: formatShopText(state) };
    } else if (sub === '买' || sub === '购买' || sub === 'buy') {
      result = tokens.length <= 1
        ? { ok: true, changed: false, shouldPhoto: false, plainOnly: true, message: formatShopText(state) }
        : buyShopItem(state, tokens.slice(1));
    } else if (sub === '买种' || sub === 'buy_seed') {
      result = buySeedPack(state, tokens[1], tokens[2]);
    } else if (sub === '买盆' || sub === 'buy_pot') {
      result = buyPot(state, tokens[1], tokens[2]);
    } else if (sub === '放盆' || sub === 'place_pot') {
      result = placePot(state, tokens[1], tokens[2]);
    } else if (sub === '收盆' || sub === 'remove_pot') {
      result = removePot(state, tokens[1]);
    } else if (sub === '卖' || sub === 'sell') {
      result = sellItems(state, tokens.slice(1));
    } else if (sub === '标本' || sub === 'collection') {
      result = manageCollection(state, tokens[1], tokens[2], tokens[3]);
    } else if (sub === '喂薄荷' || sub === 'feed') {
      result = feedCatnip(state, nowMs);
    } else if (sub === '日志' || sub === '记录' || sub === '日记' || sub === 'log') {
      const fArg = String(tokens[1] || '').trim().toLowerCase();
      if (['已读', '标已读', '标记已读', 'read'].includes(fArg)) {
        const readArgs = tokens.slice(2);
        const wantAll = readArgs.length === 0
          || readArgs.some((t) => ['全部', '全', 'all'].includes(String(t || '').trim().toLowerCase()));
        if (wantAll) {
          const marked = markLogsRead(state, 'owner', Infinity);
          if (marked > 0) dirty = true;
          result = {
            ok: true,
            changed: false,
            shouldPhoto: false,
            plainOnly: true,
            message: marked > 0
              ? `✅ 已将全部 ${marked} 条未读日志标为主人已读。`
              : '✓ 当前没有主人未读日志。',
          };
        } else {
          const seqs = parseLogSeqList(readArgs);
          if (seqs.length === 0) {
            result = {
              ok: false,
              changed: false,
              shouldPhoto: false,
              plainOnly: true,
              message: '请提供要标记已读的日志编号，例如：/农场 日志 已读 3 5（或 /农场 日志 已读 全部）',
            };
          } else {
            const marked = markLogsRead(state, 'owner', { seqs });
            if (marked > 0) dirty = true;
            const remain = countUnreadLogs(state, 'owner');
            result = {
              ok: true,
              changed: false,
              shouldPhoto: false,
              plainOnly: true,
              message: marked > 0
                ? `✅ 已将日志 ${seqs.map((n) => `#${n}`).join('、')} 中 ${marked} 条标为主人已读（仍剩未读 ${remain} 条）。`
                : `ℹ️ 日志 ${seqs.map((n) => `#${n}`).join('、')} 已读或不存在（当前未读 ${remain} 条）。`,
            };
          }
        }
      } else {
        let actorFilter = 'all';
        let unreadOnlyFor = '';
        let limitNum = 12;
        if (fArg === '未读' || fArg === 'unread') unreadOnlyFor = 'owner';
        else if (fArg === '猫未读' || fArg === 'cat_unread') unreadOnlyFor = 'cat';
        else if (fArg === '主人' || fArg === 'owner') actorFilter = 'owner';
        else if (fArg === '猫猫' || fArg === 'cat') actorFilter = 'cat';
        else if (fArg === '菜园' || fArg === 'farm') actorFilter = 'farm';
        else if (/^\d+$/.test(fArg)) limitNum = Number(fArg);
        const msg = formatFarmLogsText(state, { actor: actorFilter, limit: limitNum, unreadOnlyFor });
        result = {
          ok: true,
          changed: false,
          shouldPhoto: false,
          plainOnly: true,
          message: msg,
        };
      }
    } else if (sub === '留言' || sub === '记一笔' || sub === 'note') {
      result = addFarmNote(state, tokens.slice(1).join(' '), nowMs);
    } else if (sub === '自动打理' || sub === '提醒' || sub === 'autocare') {
      const mArg = String(tokens[1] || '').trim().toLowerCase();
      const mapMode = {
        '关': 'off',
        off: 'off',
        '手动': 'off',
        '停': 'off',
        '开': 'ai-patrol',
        '提醒': 'ai-patrol',
        '主动提醒': 'ai-patrol',
        '巡园': 'ai-patrol',
        ai: 'ai-patrol',
        'ai-patrol': 'ai-patrol',
        'ai-remind': 'ai-patrol',
      };
      if (!mArg) {
        result = {
          ok: true,
          changed: false,
          shouldPhoto: false,
          plainOnly: true,
          message: `当前宠物提醒模式：${effConfig.autoCareMode === 'ai-patrol' ? '开启 · 宠物主动提醒' : '关闭 · 纯手动 (0 Token)'}\n用法：/农场 提醒 <关|开>\n• 关：纯手动耕作，不唤醒猫猫 (0 Token 默认)\n• 开：仅在有待收/偏干等事项且处于允许时段内限频提醒主人（每日上限 ${rawConfig.aiPatrolMaxPerDay || 1} 次）`,
        };
      } else if (!mapMode[mArg]) {
        result = { ok: false, changed: false, shouldPhoto: false, plainOnly: true, message: '模式仅支持：关 / 开（或 提醒）' };
      } else {
        state.autoCare.modeOverride = mapMode[mArg];
        effConfig.autoCareMode = mapMode[mArg];
        result = {
          ok: true,
          changed: true,
          shouldPhoto: false,
          plainOnly: true,
          skipActionLog: true,
          message: mapMode[mArg] === 'ai-patrol'
            ? `已开启宠物主动提醒模式 (${mapMode[mArg]})：仅在有时段待办时限频提醒主人。`
            : `已关闭宠物主动提醒 (${mapMode[mArg]})：回归极省流纯手动耕作。`,
        };
      }
    } else {
      result = {
        ok: false,
        changed: false,
        shouldPhoto: false,
        plainOnly: true,
        message: `未识别子命令「${subRaw}」，发送 /农场 帮助 查看全部指令。`,
      };
    }

    if (result.changed) {
      dirty = true;
      if (!result.skipActionLog) {
        appendFarmLog(state, {
          actor: 'owner',
          source: auth.isConsoleTest ? 'console' : 'qq',
          action: result.actionType || sub || 'action',
          summary: result.noteText ? `主人留言：「${result.noteText}」` : result.message,
          nowMs,
        });
      }
    }
    if (result.moodDelta) {
      systemMood = nudgeSystemMood({
        ...result.moodDelta,
        stateFilePath: companionStatePath,
        nowMs,
      });
    }
    if (dirty) {
      storage.saveOwnerFarm(state);
    }

    if (!result.shouldPhoto || result.plainOnly) {
      return {
        handled: true,
        reply: result.message,
      };
    }

    // 直接生成高清 PNG 农场实拍海报并直发 QQ 私聊
    const caption = buildCatCaption(state, result.message, effConfig, nowMs);
    let rendered = null;
    try {
      rendered = renderPngImpl(state, effConfig, nowMs, { saveToDir: photosDir, systemMood });
    } catch (err) {
      if (err?.code === 'RESVG_MISSING') {
        return {
          handled: true,
          reply: `${caption}\n📸 尚未安装本地 PNG 渲染依赖（@resvg/resvg-js），已自动降级为文字战报；在扩展目录执行 npm install 即可开启 QQ 高清实拍图直发。`,
          photoSent: false,
          resvgMissing: true,
        };
      }
      log?.(`[cat-farm] 实拍图渲染异常 (${err?.message || err})，降级纯文字回执`);
      return {
        handled: true,
        reply: `${caption}\n📸 本地实拍图渲染暂未成功（${err?.message || err}），已降级返回文字摘要。`,
        photoSent: false,
      };
    }
    if (!rendered?.pngBuffer) {
      return {
        handled: true,
        reply: `${caption}\n📸 尚未安装本地 PNG 渲染依赖（@resvg/resvg-js），已自动降级为文字战报；在扩展目录执行 npm install 即可开启 QQ 高清实拍图直发。`,
        photoSent: false,
        resvgMissing: true,
      };
    }
    const targetQq = extractQqPrivateUserId(ctx.sessionKey, ctx.userId);

    if (auth.isConsoleTest || !targetQq) {
      return {
        handled: true,
        reply: `${caption}\n📸 [本地 PNG 已生成 ${rendered.width}×${rendered.height} (${(rendered.pngBuffer.length / 1024).toFixed(1)} KB)]\n💾 文件：${rendered.savedPath || savePath}`,
        photoPath: rendered.savedPath,
      };
    }

    const sendRes = await sendPhotoImpl({
      onebotHttpUrl: rawConfig.onebotHttpUrl,
      accessToken: rawConfig.onebotAccessToken || '',
      userId: targetQq,
      pngBuffer: rendered.pngBuffer,
      caption,
      timeoutMs: 1400,
    });

    if (sendRes.sent) {
      return { handled: true, reply: '', photoSent: true };
    }

    log?.(`[cat-farm] OneBot HTTP 发图未就绪 (${sendRes.reason})，降级纯文字回执`);
    const setupTip = sendRes.reason === 'invalid_or_empty_url'
      ? '尚未配置本机 OneBot 正向 HTTP 地址，请在控制台「日常工作台 → 猫猫农场」填写后即可 QQ 直发实拍图！'
      : `OneBot HTTP 发图暂未成功（${sendRes.reason}），照片已存至本机。`;
    return {
      handled: true,
      reply: `${caption}\n📸 ${setupTip}`,
      photoPath: rendered.savedPath,
    };
  }

  return { handleCommand };
}
