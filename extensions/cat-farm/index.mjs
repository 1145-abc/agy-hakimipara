/**
 * AGY哈基米控制台扩展主入口 · 猫猫农场 (index.mjs)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CROPS, GRID_COLS, GRID_ROWS } from './src/constants.mjs';
import { nudgeSystemMood } from './src/companion-bridge.mjs';
import {
  addFarmNote,
  buyPot,
  buySeedPack,
  buyShopItem,
  canTriggerAiPatrol,
  compostLeavesOrPlant,
  drainTile,
  evaluateScheduledPatrolSlot,
  feedCatnip,
  fertilizeTile,
  formatShopText,
  getShopCatalogSnapshot,
  harvestCrops,
  manageFacility,
  placePot,
  plantCrop,
  recordAiPatrolWake,
  removeCrop,
  removePot,
  runScheduledPatrol,
  sellItems,
  transplantCrop,
  unlockTile,
  updatePatrolSchedule,
  upgradeFarm,
  waterTiles,
} from './src/engine/actions.mjs';
import { calculateBasketSummary, calculateFarmRating } from './src/engine/scoring.mjs';
import { getFarmTodoSummary, simulateFarmTo } from './src/engine/simulation.mjs';
import { coordKey, countUnlockedTiles, sanitizeFarmName } from './src/engine/state.mjs';
import {
  extractQqPrivateUserId,
  isAllowedLocalOneBotUrl,
  sendFarmPhotoToOwnerQq,
  sendFarmTextToOwnerQq,
  testOneBotHttp,
} from './src/delivery/onebot-photo.mjs';
import { appendFarmLog, countUnreadLogs, formatFarmLogsText, markLogsRead, queryFarmLogs, summarizeUnreadLogsForCat } from './src/engine/logs.mjs';
import { getResvgBackendMode, isResvgAvailable, renderFarmPosterPng } from './src/render/png-renderer.mjs';
import { createFarmStorage } from './src/storage.mjs';
import { createFarmCommandHandler, isOwnerQqPrivate, resolveEffectiveConfig } from './src/commands/router.mjs';
import { parseAiFarmDirectives } from './src/commands/natural-language.mjs';
import { buildCatCaption } from './src/commands/persona.mjs';
import { createFarmUiController } from './src/web/ui-controller.mjs';
import { createFarmUiServer } from './src/web/ui-server.mjs';
import { getFarmUiAssetsMap } from './src/web/ui-assets.mjs';
import { renderInteractiveFarmHtml } from './src/web/ui-html.mjs';

const FARM_TOPIC_RE = /(?:农场|菜园|花园|菜地|种菜|种花|浇水|施肥|播种|种植|收获|摘菜|开垦|开地|猫草|猫薄荷|木天蓼|草莓|番茄|西瓜|甜瓜|向日葵|薰衣草|雏菊|苔藓|罗勒|星空铃兰|果篮|花盆|堆肥|滴灌|巡园|作物|农田|猫币|货摊|买种|买盆|素陶盆|青瓷盆|缓时盆|蓄露盆|透雨盆|春醒盆|苔荫盆|养叶盆|留景盆|保湿覆盖|堆肥桶|遮阴棚|育苗灯|农场日志|菜园日志|花园日志|农场留言|菜园留言|共同日志|农场记录)/;
const LOG_INTENT_RE = /(?:日志|留言|日记|已读|未读)/;
const SHOP_INTENT_RE = /(?:商店|货摊|货架|购买|买|卖什么|种子|花盆|盆|设施|价格|多少钱|猫币|推荐|挑|选|库存|背包|素陶|青瓷|缓时|蓄露|透雨|春醒|苔荫|养叶|留景|保湿覆盖|堆肥桶|遮阴棚|育苗灯)/;
const FARM_FOLLOWUP_RE = /(?:商店|货摊|货架|购买|买|卖什么|种子|花盆|盆|设施|猫币|多少钱|包|只|个|那就|就这|帮我|来[一二两三四五六七八九十\d]|拍[张个]?照|看看图|种|浇|收|施|开垦|升级|日志|留言|日记|已读|未读)/;
const FARM_TOPIC_TTL_MS = 5 * 60_000;
const SHOP_DIRECTIVE_TAIL = '【严禁调生图冒充农场拍照】需执行请附:[农场操作:拍照]/[农场操作:种 作物 [坐标]]/[农场操作:买种 作物 数量]/[农场操作:买盆 花盆 数量]/[农场操作:设施 名称 坐标](可多行，勿只口头答应)。';
const LOG_DIRECTIVE_TAIL = '【严禁调生图】读完日志需标已读请附:[农场操作:已读]或[农场操作:已读 编号1,编号2];查看请附:[农场操作:日志];回留言请附:[农场操作:留言 内容](勿只口头答应)。';
const GENERAL_DIRECTIVE_TAIL = '【严禁调生图冒充农场拍照】执行请附:[农场操作:拍照]/[农场操作:种 作物 [坐标]]/[农场操作:浇水 [坐标]]/[农场操作:收获]/[农场操作:商店]/[农场操作:买 物品 [数量]]/[农场操作:卖 果篮]/[农场操作:喂薄荷]/[农场操作:已读](可多行，勿只口头答应)。';

function buildShopExtraPrompt(state, effConfig, nowMs, unread) {
  const snap = getShopCatalogSnapshot(state);
  const nextTileTxt = snap.nextTileCost ? `(下格${snap.nextTileCost}币)` : '(已全开)';
  const header = `猫猫农场(cat-farm)「${snap.farmName}」Lv.${snap.level}，开垦${snap.unlockedTiles}/20${nextTileTxt}，猫币${snap.coins}，果篮${snap.basket.totalCount}件。`;

  const unlockedCrops = snap.crops.filter((c) => c.unlocked).map((c) => `${c.name}${c.price}`);
  const unlockedPots = snap.pots.filter((p) => p.unlocked).map((p) => `${p.name}${p.price}`);
  const unbuiltUnlockedFacs = snap.facilities.filter((f) => f.unlocked && !f.built).map((f) => `${f.name}${f.cost}`);
  const nextFacs = snap.facilities.filter((f) => !f.unlocked && f.unlockLevel === snap.level + 1).map((f) => `${f.name}${f.cost}`);

  const cropsTxt = `可买种子(币):${unlockedCrops.join('/')}`;
  const potsTxt = `花盆(币):${unlockedPots.join('/')}`;
  const facTxt = unbuiltUnlockedFacs.length > 0
    ? `未建设施(币):${unbuiltUnlockedFacs.join('/')}`
    : (nextFacs.length > 0 ? `Lv.${snap.level + 1}解锁设施:${nextFacs.join('/')}` : '设施已全建');

  const invItems = [
    ...snap.crops.filter((c) => c.owned > 0).map((c) => `${c.name}包×${c.owned}`),
    ...snap.pots.filter((p) => p.owned > 0).map((p) => `${p.name}×${p.owned}`),
  ];
  const invPart = invItems.length > 0 ? `库存:${invItems.join('、').slice(0, 40)}。` : '';
  const unreadPart = unread.unreadCount > 0 && unread.summaryText
    ? `未读:${unread.summaryText.slice(0, 40)}。`
    : '';

  const maxTotal = 495;
  const maxBody = maxTotal - SHOP_DIRECTIVE_TAIL.length;
  let body = `${header}${cropsTxt}；${potsTxt}；${facTxt}。`;
  if (body.length > maxBody) {
    body = body.slice(0, maxBody);
  }
  if (invPart && body.length + invPart.length <= maxBody) {
    body += invPart;
  }
  if (unreadPart && body.length + unreadPart.length <= maxBody) {
    body += unreadPart;
  }
  return `${body}${SHOP_DIRECTIVE_TAIL}`;
}

function isShopTopicText(topicText = '') {
  const s = String(topicText || '');
  if (!SHOP_INTENT_RE.test(s)) return false;
  if (/(?:空地|种点|播种|种下|种一)/.test(s) && !/(?:商店|货摊|货架|买|购|价格|多少钱)/.test(s)) {
    return false;
  }
  return true;
}

function buildLogExtraPrompt(state, unread) {
  const ownerUnread = countUnreadLogs(state, 'owner');
  const header = `猫猫农场(cat-farm)「${state.farmName}」共同日志：猫未读${unread.unreadCount}条，主人未读${ownerUnread}条。`;
  let detailText = '';
  if (unread.unreadItems && unread.unreadItems.length > 0) {
    detailText = `猫未读:${unread.unreadItems.map((it) => `#${it.seq}(${it.summary.slice(0, 26)})`).join('/')}。`;
  } else {
    const recent = queryFarmLogs(state, { actor: 'all', limit: 3 });
    detailText = recent.length > 0
      ? `最近:${recent.map((it) => `#${it.seq}(${it.readByCat ? '猫已读' : '猫未读'}:${String(it.summary || '').slice(0, 22)})`).join('/')}。`
      : '当前暂无共同日志。';
  }
  const maxTotal = 495;
  const maxBody = maxTotal - LOG_DIRECTIVE_TAIL.length;
  let body = `${header}${detailText}`;
  if (body.length > maxBody) body = body.slice(0, maxBody);
  return `${body}${LOG_DIRECTIVE_TAIL}`;
}

function buildFarmExtraPrompt(state, effConfig, nowMs, { topicText = '', forceShop = false, forceLog = false } = {}) {
  const unread = summarizeUnreadLogsForCat(state);
  if (forceShop || isShopTopicText(topicText)) {
    return buildShopExtraPrompt(state, effConfig, nowMs, unread);
  }
  if (forceLog || LOG_INTENT_RE.test(topicText)) {
    return buildLogExtraPrompt(state, unread);
  }
  const { rating } = calculateFarmRating(state);
  const unlocked = countUnlockedTiles(state);
  const basket = calculateBasketSummary(state.basket);
  const todo = getFarmTodoSummary(state, effConfig.daylightMode, nowMs);
  const todoParts = [];
  if (todo.readyTiles.length > 0) todoParts.push(`待收${todo.readyTiles.length}`);
  if (todo.dryTiles.length > 0) todoParts.push(`偏干${todo.dryTiles.length}`);
  const careText = todoParts.length > 0 ? todoParts.join('、') : '状态健康';

  const emptyCoords = [];
  const plantedCounts = new Map();
  for (let y = 1; y <= GRID_ROWS; y += 1) {
    for (let x = 1; x <= GRID_COLS; x += 1) {
      const t = state.tiles?.[coordKey(x, y)];
      if (!t?.unlocked) continue;
      if (!t.plant) {
        if (emptyCoords.length < 4) emptyCoords.push(t.key);
      } else {
        const nm = CROPS[t.plant.cropId]?.name || t.plant.cropId;
        plantedCounts.set(nm, (plantedCounts.get(nm) || 0) + 1);
      }
    }
  }
  const seedList = Object.entries(state.seedPacks || {})
    .filter(([, cnt]) => cnt > 0)
    .map(([cid, cnt]) => `${CROPS[cid]?.name || cid}${cnt}`);

  const header = `猫猫农场(cat-farm)「${state.farmName}」Lv.${state.level}，${unlocked}/20格，评级${rating}，猫币${state.coins}，果篮${basket.totalCount}，${careText}。`;
  const unreadPart = unread.unreadCount > 0 && unread.summaryText ? `未读:${unread.summaryText}。` : '';
  const emptyPart = emptyCoords.length > 0 ? `空地:${emptyCoords.join('/')}${unlocked > emptyCoords.length ? '' : ''}。` : '空地:无。';
  const seedPart = seedList.length > 0 ? `种子包:${seedList.join('/')}。` : '';
  const plantedPart = plantedCounts.size > 0
    ? `在种:${[...plantedCounts.entries()].map(([k, v]) => (v > 1 ? `${k}×${v}` : k)).join('/')}。`
    : '';

  const maxTotal = 420;
  const maxBody = maxTotal - GENERAL_DIRECTIVE_TAIL.length;
  let body = header;
  if (unreadPart) {
    body += unreadPart;
  }
  if (body.length > maxBody) {
    body = body.slice(0, maxBody);
  }
  for (const part of [emptyPart, seedPart, plantedPart]) {
    if (part && body.length + part.length <= maxBody) {
      body += part;
    }
  }
  return `${body}${GENERAL_DIRECTIVE_TAIL}`;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function createCatFarmExtension({ storageDir = '', nowFn = () => Date.now(), fetchImpl = globalThis.fetch } = {}) {
  const storage = createFarmStorage({ dataDir: storageDir });
  const router = createFarmCommandHandler({ storage, nowFn });
  let latestConfig = {};
  const controller = createFarmUiController({
    storage,
    getConfig: () => latestConfig,
    nowFn,
  });
  const uiServer = createFarmUiServer({
    storage,
    getConfig: () => latestConfig,
    nowFn,
  });
  const lastFarmTopicAtBySession = new Map();

  function markFarmTopicActive(sessionKey, nowMs) {
    const k = String(sessionKey || '').trim();
    if (!k) return;
    lastFarmTopicAtBySession.set(k, nowMs);
    if (lastFarmTopicAtBySession.size > 32) {
      for (const [sk, ts] of lastFarmTopicAtBySession.entries()) {
        if (nowMs - ts > FARM_TOPIC_TTL_MS) lastFarmTopicAtBySession.delete(sk);
      }
    }
  }

  function hasRecentFarmTopic(sessionKey, nowMs) {
    const k = String(sessionKey || '').trim();
    if (!k) return false;
    const ts = lastFarmTopicAtBySession.get(k);
    if (!ts) return false;
    if (nowMs - ts > FARM_TOPIC_TTL_MS) {
      lastFarmTopicAtBySession.delete(k);
      return false;
    }
    return true;
  }

  async function handleTrackedCommand(ctx) {
    const res = await router.handleCommand(ctx);
    if (res?.handled && ctx?.sessionKey) {
      markFarmTopicActive(ctx.sessionKey, nowFn());
    }
    return res;
  }

  return {
    id: 'cat-farm',
    name: '猫猫农场（测试中）',
    version: '1.2.2',
    description: '仅限QQ主人私聊的户外猫猫花园：/农场 全程0-Token、自然语言交由猫猫精准操控、内置跨平台WASM高清实拍海报、2×2逐格开垦至4×5、品质驱动成长、定时巡园与共同日志。',
    module: 'daily',
    capsuleId: 'cat-farm',
    capsuleLabel: '猫猫农场（测试中）',
    author: 'LSK',
    homepage: 'https://github.com/userchang/hakimi-cat-farm',
    capabilities: ['filesystem', 'network', 'onebot'],
    settings: [
      {
        key: 'farmName',
        label: '自定义农场名称',
        type: 'text',
        default: '',
        placeholder: '哈基米的向阳小菜园（留空则保留当前自定义农场名）',
        description: '留空则保留在工作台或 /农场 改名 设置的名称，更新插件绝不覆盖；仅当显式填写新名称时才同步改名',
      },
      {
        key: 'autoCareMode',
        label: '宠物主动提醒模式',
        type: 'select',
        default: 'off',
        description: '控制菜园有待收/偏干等事项时是否允许猫猫在时段内限频主动提醒主人',
        options: [
          { label: '关闭 · 纯手动打理 (0 Token · 默认)', value: 'off' },
          { label: '开启 · 宠物主动提醒主人 (限频省额度)', value: 'ai-patrol' },
        ],
      },
      {
        key: 'aiPatrolMaxPerDay',
        label: '宠物主动提醒每日上限',
        type: 'number',
        default: 1,
        min: 1,
        max: 3,
        step: 1,
        description: '仅在「开启 · 宠物主动提醒主人」时生效：每日最多主动提醒次数（1–3 次）',
      },
      {
        key: 'aiPatrolHours',
        label: '宠物主动提醒允许时段',
        type: 'text',
        default: '09:00-22:00',
        description: '仅在「开启 · 宠物主动提醒主人」时生效：允许主动提醒的本地时间窗口',
      },
      {
        key: 'patrolTimes',
        label: '定时巡园时刻（24小时制）',
        type: 'text',
        default: '09:00,18:00',
        description: '开启主动提醒/巡园后生效，多个时间用英文逗号分隔，例如 09:00,18:00',
      },
      {
        key: 'patrolCondition',
        label: '定时巡园触发条件',
        type: 'select',
        default: 'on_need',
        description: '到达定时巡园时刻时如何决定是否动手照料与汇报',
        options: [
          { label: '仅在有熟果或偏干打蔫时巡园（推荐）', value: 'on_need' },
          { label: '到点必巡园并汇报状态', value: 'always' },
          { label: '仅地块偏干/打蔫时触发', value: 'dry_only' },
          { label: '仅成熟果蔬待收时触发', value: 'ready_only' },
        ],
      },
      {
        key: 'patrolActions',
        label: '巡园默认顺手照料动作',
        type: 'text',
        default: 'water',
        description: '逗号分隔可选 water(浇水)、harvest(收获)、compost(堆肥)，例如 water,harvest',
      },
      {
        key: 'patrolReportMode',
        label: '巡园结果汇报方式',
        type: 'select',
        default: 'photo_text',
        description: '决定巡园完成后的 QQ 私聊汇报方式',
        options: [
          { label: '直发实拍图 + 战报 (0 Token)', value: 'photo_text' },
          { label: '实拍图 + 唤醒角色卡亲口汇报', value: 'persona_wake' },
        ],
      },
      {
        key: 'onebotHttpUrl',
        label: '本机 OneBot 正向 HTTP 地址',
        type: 'text',
        default: 'http://127.0.0.1:3000',
        placeholder: 'http://127.0.0.1:3000',
        description: '仅限本机回环地址，用于向主人 QQ 私聊直接发送农场 PNG 拍照海报',
      },
      {
        key: 'onebotAccessToken',
        label: 'OneBot Access Token（可选）',
        type: 'password',
        secret: true,
        default: '',
        description: '如 OneBot HTTP 开启了鉴权 Token 请填写（留空则无鉴权）',
      },
      {
        key: 'webUiPort',
        label: '互动农场 UI 本机端口',
        type: 'number',
        default: 3188,
        min: 0,
        max: 65535,
        step: 1,
        description: '仅监听 127.0.0.1（0 表示系统自动分配，被占用时自动顺延）',
      },
      {
        key: 'ownerQqForWebPhoto',
        label: '互动 UI 发图目标 QQ（可选）',
        type: 'text',
        default: '',
        placeholder: '你的个人大号 QQ 号',
        description: '在可互动网页界面点击「拍照发到我 QQ」时使用（QQ 私聊发 /农场 无需填写）',
      },
    ],

    commands: {
      '/农场': (ctx) => handleTrackedCommand(ctx),
      '/farm': (ctx) => handleTrackedCommand(ctx),
      '/种菜': (ctx) => handleTrackedCommand(ctx),
    },

    hooks: {
      onConfigChange: async ({ config }) => {
        latestConfig = config && typeof config === 'object' ? { ...config } : {};
        if (!config) return;
        const nowMs = nowFn();
        const { state } = storage.loadOwnerFarm({
          farmNameFallback: config.farmName || '哈基米的向阳小菜园',
          nowMs,
        });
        const cfgName = typeof config.farmName === 'string' ? config.farmName.trim() : '';
        if (
          cfgName
          && cfgName !== state.lastConfigFarmName
          && !(cfgName === '哈基米的向阳小菜园' && state.farmName && state.farmName !== '哈基米的向阳小菜园')
        ) {
          state.farmName = sanitizeFarmName(cfgName, state.farmName);
          state.lastConfigFarmName = cfgName;
        }
        if (config.autoCareMode && state.autoCare) {
          state.autoCare.modeOverride = '';
        }
        updatePatrolSchedule(state, {
          patrolTimes: config.patrolTimes,
          patrolCondition: config.patrolCondition,
          patrolActions: config.patrolActions,
          patrolReportMode: config.patrolReportMode,
        });
        storage.saveOwnerFarm(state);
      },

      onMessage: async () => ({}),

      onBeforeWake: async ({ sessionKey, reason, config, isOwnerSession, recentUserText }) => {
        const reasonStr = String(reason || '');
        const sess = String(sessionKey || '');
        const isQqPrivate = !/^wechat:/i.test(sess) && /^(?:qq:)?private:\d+$/i.test(sess);

        if (!reasonStr.startsWith('cat-farm:')) {
          if (isOwnerSession !== true || !isQqPrivate) {
            return { skip: false };
          }
          const topicText = String(recentUserText || '').trim();
          if (!topicText) {
            return { skip: false };
          }
          const nowMs = nowFn();
          const { state } = storage.loadOwnerFarm({
            farmNameFallback: config?.farmName || '哈基米的向阳小菜园',
            nowMs,
          });
          const farmNameHit = typeof state.farmName === 'string' && state.farmName.length >= 2 && topicText.includes(state.farmName);
          const isDirectTopic = FARM_TOPIC_RE.test(topicText) || farmNameHit;
          const isFollowup = !isDirectTopic && hasRecentFarmTopic(sess, nowMs) && FARM_FOLLOWUP_RE.test(topicText);
          const hasLogIntent = LOG_INTENT_RE.test(topicText);
          const isLogTopic = hasLogIntent && (isDirectTopic || isFollowup || countUnreadLogs(state, 'cat') > 0);
          if (!isDirectTopic && !isFollowup && !isLogTopic) {
            return { skip: false };
          }
          markFarmTopicActive(sess, nowMs);
          const effConfig = resolveEffectiveConfig(config, state);
          const simRes = simulateFarmTo(state, nowMs, effConfig);
          const isShopFollowup = isFollowup && (
            SHOP_INTENT_RE.test(topicText) || /(?:包|只|多少钱|买)/.test(topicText)
          );
          const isExplicitShop = isShopFollowup || isShopTopicText(topicText);
          const extraPrompt = buildFarmExtraPrompt(state, effConfig, nowMs, {
            topicText,
            forceShop: isShopFollowup,
            forceLog: isLogTopic && !isExplicitShop,
          });
          // 当用户明确讨论日志/已读/留言时，保留猫未读状态交给猫猫通过 [农场操作:已读] 自主勾选落盘；日常泛聊农场顺便汇总后标已读
          const marked = isLogTopic && !isExplicitShop ? 0 : markLogsRead(state, 'cat');
          if (simRes.simulatedHours > 0 || marked > 0) {
            storage.saveOwnerFarm(state);
          }
          return { skip: false, extraPrompt };
        }

        // 仅允许 QQ 主人私聊且已开启限频 AI 巡园时放行
        if (!isQqPrivate) {
          return { skip: true };
        }
        const nowMs = nowFn();
        const { state } = storage.loadOwnerFarm({
          farmNameFallback: config?.farmName || '哈基米的向阳小菜园',
          nowMs,
        });
        const effConfig = resolveEffectiveConfig(config, state);
        if (reasonStr === 'cat-farm:patrol-report') {
          if (effConfig.autoCareMode !== 'ai-patrol') {
            return { skip: true };
          }
          const simRes = simulateFarmTo(state, nowMs, effConfig);
          const extraPrompt = buildFarmExtraPrompt(state, effConfig, nowMs);
          const marked = markLogsRead(state, 'cat');
          if (simRes.simulatedHours > 0 || marked > 0) {
            storage.saveOwnerFarm(state);
          }
          return { skip: false, extraPrompt };
        }
        simulateFarmTo(state, nowMs, effConfig);
        const gate = canTriggerAiPatrol(state, effConfig, nowMs);
        if (!gate.allowed) {
          storage.saveOwnerFarm(state);
          return { skip: true };
        }
        recordAiPatrolWake(state, nowMs);
        appendFarmLog(state, {
          actor: 'cat',
          source: 'ai-patrol',
          action: 'wake',
          summary: `猫猫主动提醒主人打理农场（${gate.todo?.readyTiles?.length ? `待收 ${gate.todo.readyTiles.length} 处` : `偏干 ${gate.todo?.dryTiles?.length || 0} 格`}）`,
          nowMs,
        });
        storage.saveOwnerFarm(state);
        return { skip: false };
      },

      onAfterReply: async (ctx = {}) => {
        const sess = String(ctx?.sessionKey || '').trim();
        const isQqPrivate = !/^wechat:/i.test(sess) && /^(?:qq:)?private:\d+$/i.test(sess);
        if (!isQqPrivate || ctx?.triggerIsOwner !== true) {
          return { executedCount: 0 };
        }
        const directives = parseAiFarmDirectives(ctx?.messages ?? ctx?.text ?? '');
        if (directives.length === 0) {
          return { executedCount: 0 };
        }

        const cfg = ctx?.config && typeof ctx.config === 'object' ? ctx.config : latestConfig;
        const nowMs = nowFn();
        const { state, photosDir } = storage.loadOwnerFarm({
          farmNameFallback: cfg?.farmName || '哈基米的向阳小菜园',
          nowMs,
        });
        const effConfig = resolveEffectiveConfig(cfg, state);
        const simRes = simulateFarmTo(state, nowMs, effConfig);

        const results = [];
        let changedCount = 0;
        let dirtyLogs = false;
        let wantsPhoto = false;
        let shopOnlyText = '';
        let logsOnlyText = '';

        for (const d of directives) {
          let res;
          let actionType = d.kind;
          let skipAppendLog = false;
          if (d.kind === 'photo') {
            wantsPhoto = true;
            res = { ok: true, changed: false, shouldPhoto: true, message: `「${state.farmName}」最新实拍` };
          } else if (d.kind === 'mark_read') {
            const seqs = Array.isArray(d.seqs) ? d.seqs : [];
            const marked = markLogsRead(state, 'cat', seqs.length > 0 ? { seqs } : Infinity);
            const remain = countUnreadLogs(state, 'cat');
            if (marked > 0) dirtyLogs = true;
            skipAppendLog = true;
            const msg = marked > 0
              ? (seqs.length > 0
                ? `已将日志 ${seqs.map((n) => `#${n}`).join('、')} 中 ${marked} 条标为猫猫已读（仍剩猫未读 ${remain} 条）`
                : `已将全部 ${marked} 条未读日志标为猫猫已读`)
              : (seqs.length > 0
                ? `指定日志 ${seqs.map((n) => `#${n}`).join('、')} 已为猫猫已读或不存在（仍剩猫未读 ${remain} 条）`
                : '当前没有猫猫未读日志');
            res = { ok: true, changed: marked > 0, shouldPhoto: false, message: msg };
          } else if (d.kind === 'logs') {
            const txt = formatFarmLogsText(state, {
              limit: d.limit || 10,
              unreadOnlyFor: d.unreadOnly ? 'cat' : '',
            });
            logsOnlyText = txt;
            skipAppendLog = true;
            res = { ok: true, changed: false, shouldPhoto: false, message: txt };
          } else if (d.kind === 'note') {
            const noteRes = addFarmNote(state, d.text, nowMs);
            skipAppendLog = true;
            if (noteRes.ok) {
              appendFarmLog(state, {
                actor: 'cat',
                source: 'ai-reply',
                action: 'note',
                summary: `猫猫留言：「${noteRes.noteText}」`,
                nowMs,
              });
              dirtyLogs = true;
              res = { ok: true, changed: true, shouldPhoto: false, message: `猫猫已在共同日志留言：「${noteRes.noteText}」` };
            } else {
              res = { ok: false, changed: false, shouldPhoto: false, message: noteRes.message };
            }
          } else if (d.kind === 'plant') {
            res = plantCrop(state, d.item, d.coord || '', nowMs);
            actionType = 'plant';
          } else if (d.kind === 'water') {
            res = waterTiles(state, d.target || '');
            actionType = 'water';
          } else if (d.kind === 'harvest') {
            res = harvestCrops(state, d.target || '', nowMs);
            actionType = 'harvest';
          } else if (d.kind === 'fertilize') {
            res = fertilizeTile(state, d.coord, d.count || 1);
            actionType = 'fertilize';
          } else if (d.kind === 'compost') {
            res = compostLeavesOrPlant(state, d.target || '落叶');
            actionType = 'compost';
          } else if (d.kind === 'drain') {
            res = drainTile(state, d.coord, d.count || 20);
            actionType = 'drain';
          } else if (d.kind === 'transplant') {
            res = transplantCrop(state, d.from, d.to);
            actionType = 'transplant';
          } else if (d.kind === 'remove') {
            res = removeCrop(state, d.coord);
            actionType = 'remove';
          } else if (d.kind === 'unlock') {
            res = unlockTile(state, d.coord);
            actionType = 'unlock';
          } else if (d.kind === 'upgrade') {
            res = upgradeFarm(state);
            actionType = 'upgrade';
          } else if (d.kind === 'place_pot') {
            res = placePot(state, d.item, d.coord);
            actionType = 'place_pot';
          } else if (d.kind === 'remove_pot') {
            res = removePot(state, d.coord);
            actionType = 'remove_pot';
          } else if (d.kind === 'sell') {
            res = sellItems(state, d.args || ['果篮']);
            actionType = 'sell';
          } else if (d.kind === 'feed') {
            res = feedCatnip(state, nowMs);
            actionType = 'feed';
          } else if (d.kind === 'shop') {
            const shopTxt = formatShopText(state);
            shopOnlyText = shopTxt;
            res = { ok: true, changed: false, shouldPhoto: false, message: shopTxt };
          } else if (d.kind === 'buy_seed') {
            res = buySeedPack(state, d.item, d.count || 1);
            actionType = 'buy_seed';
          } else if (d.kind === 'buy_pot') {
            res = buyPot(state, d.item, d.count || 1);
            actionType = 'buy_pot';
          } else if (d.kind === 'facility') {
            res = manageFacility(state, d.act || '建', d.item, d.coord || '');
            actionType = 'facility';
          } else {
            const argInput = (d.count || 1) > 1
              ? [d.item, String(d.count)]
              : (d.coord ? [d.item, d.coord] : d.item);
            res = buyShopItem(state, argInput);
            actionType = res.actionType || 'buy';
          }

          if (res.shouldPhoto) wantsPhoto = true;
          if (res.changed) {
            changedCount += 1;
            if (!skipAppendLog) {
              appendFarmLog(state, {
                actor: 'cat',
                source: 'ai-reply',
                action: actionType,
                summary: `猫猫操作：${res.message}`,
                nowMs,
              });
            }
            if (res.moodDelta) {
              try {
                nudgeSystemMood({ ...res.moodDelta, nowMs });
              } catch {}
            }
          }
          results.push({
            ok: Boolean(res.ok),
            changed: Boolean(res.changed),
            shouldPhoto: Boolean(res.shouldPhoto),
            kind: d.kind,
            item: d.item || '',
            count: d.count || 1,
            coord: d.coord || '',
            message: res.message,
          });
        }

        if (changedCount > 0 || dirtyLogs || simRes.simulatedHours > 0) {
          storage.saveOwnerFarm(state);
        }
        markFarmTopicActive(sess, nowMs);

        const isPureShopQuery = results.length === 1 && results[0].kind === 'shop' && shopOnlyText;
        const isPureLogsQuery = results.length === 1 && results[0].kind === 'logs' && logsOnlyText;
        const isLogOnlyOps = results.every((r) => ['mark_read', 'note', 'logs'].includes(r.kind));
        const lines = results.map((r) => `${r.ok ? '✅' : '⚠️'} ${r.message}`);
        if (!isLogOnlyOps) {
          lines.push(`💰 当前剩余猫币：${state.coins}`);
        }
        const receiptText = isPureShopQuery
          ? shopOnlyText
          : (isPureLogsQuery
            ? logsOnlyText
            : `🐾 猫猫农场操作回执：\n${lines.join('\n')}`);

        const targetQq = extractQqPrivateUserId(sess, ctx?.triggerUserId);
        let photoSent = false;
        let receiptSent = false;

        if (targetQq && isAllowedLocalOneBotUrl(cfg?.onebotHttpUrl)) {
          if (wantsPhoto) {
            try {
              const rendered = renderFarmPosterPng(state, effConfig, nowMs, { saveToDir: photosDir });
              if (rendered?.pngBuffer) {
                const captionSummary = results
                  .filter((r) => r.kind !== 'photo' || results.length === 1)
                  .map((r) => r.message)
                  .join('；');
                const caption = buildCatCaption(state, captionSummary, effConfig, nowMs);
                const sr = await sendFarmPhotoToOwnerQq({
                  onebotHttpUrl: cfg.onebotHttpUrl,
                  accessToken: cfg.onebotAccessToken || '',
                  userId: targetQq,
                  pngBuffer: rendered.pngBuffer,
                  caption,
                  timeoutMs: 1400,
                  fetchImpl,
                });
                photoSent = Boolean(sr?.sent);
              }
            } catch {}
          }
          if (!photoSent) {
            try {
              const sr = await sendFarmTextToOwnerQq({
                onebotHttpUrl: cfg.onebotHttpUrl,
                accessToken: cfg.onebotAccessToken || '',
                userId: targetQq,
                text: receiptText,
                timeoutMs: 1400,
                fetchImpl,
              });
              receiptSent = Boolean(sr?.sent);
            } catch {}
          }
        }

        return {
          executedCount: results.length,
          changedCount,
          results,
          receiptText,
          photoSent,
          receiptSent,
        };
      },
    },

    setupGuide: async ({ config }) => {
      latestConfig = config && typeof config === 'object' ? { ...config } : {};
      const nowMs = nowFn();
      const { state, savePath, photosDir } = storage.loadOwnerFarm({
        farmNameFallback: config?.farmName || '哈基米的向阳小菜园',
        nowMs,
      });
      const effConfig = resolveEffectiveConfig(config, state);
      const simRes = simulateFarmTo(state, nowMs, effConfig);
      if (simRes.simulatedHours > 0) storage.saveOwnerFarm(state);

      let uiInfo = { ok: false, url: '', port: 0, error: '' };
      try {
        uiInfo = await uiServer.ensureStarted({ preferredPort: config?.webUiPort ?? 3188 });
      } catch (err) {
        uiInfo = { ok: false, url: '', port: 0, error: String(err?.message || err) };
      }

      const { rating } = calculateFarmRating(state);
      const unlocked = countUnlockedTiles(state);
      const basket = calculateBasketSummary(state.basket);
      const todo = getFarmTodoSummary(state, effConfig.daylightMode, nowMs);
      const latestPhoto = path.join(photosDir, 'latest.png');
      const hasPhoto = fs.existsSync(latestPhoto);
      const httpValid = isAllowedLocalOneBotUrl(config?.onebotHttpUrl);
      const cleanExtDir = __dirname.replace(/[\\/]\.hakimi-cache[\\/][^\\/]+$/, '');
      const resvgBackend = getResvgBackendMode();
      const resvgOk = isResvgAvailable();

      let onebotProbeOk = false;
      let onebotProbeInfo = null;
      let onebotProbeErr = '';
      if (httpValid) {
        try {
          onebotProbeInfo = await testOneBotHttp({
            onebotHttpUrl: config?.onebotHttpUrl,
            accessToken: config?.onebotAccessToken || '',
            fetchImpl,
            timeoutMs: 800,
          });
          onebotProbeOk = Boolean(onebotProbeInfo?.ok);
        } catch (err) {
          onebotProbeErr = String(err?.message || err || '连接失败');
        }
      }

      const onebotCheck = !httpValid
        ? {
            id: 'onebot-http',
            label: '尚未配置本机 OneBot 正向 HTTP 地址',
            status: 'missing',
            detail: '请在「插件设置」填写本机 OneBot 正向 HTTP 地址（如 http://127.0.0.1:3000）并点击测试',
            actionId: 'testOneBotHttp',
            actionLabel: '测试发图连通性',
          }
        : (onebotProbeOk
            ? {
                id: 'onebot-http',
                label: 'OneBot 正向 HTTP 发图通道已连通',
                status: 'ok',
                detail: `当前地址：${config.onebotHttpUrl}（Bot：${onebotProbeInfo?.nickname || 'OK'}），发 /农场 时可直发高清 PNG 到主人 QQ 私聊`,
                actionId: 'testOneBotHttp',
                actionLabel: '测试发图连通性',
              }
            : {
                id: 'onebot-http',
                label: 'OneBot 正向 HTTP 暂未连通（请核对端口或 Token）',
                status: 'warn',
                detail: `当前地址：${config.onebotHttpUrl}（${onebotProbeErr}），请在「插件设置」核对本机 OneBot 端口与 Access Token 后点击右侧测试`,
                actionId: 'testOneBotHttp',
                actionLabel: '测试发图连通性',
              });

      const guideSteps = [
        {
          title: '打开可视化可互动「猫猫农场」工作台（推荐）',
          detail: '支持直接点击 4×5 户外花园田块开垦、播种、浇水、移栽、购买/出售货架、喂薄荷、查看共同日志以及预览/发送高清实拍海报（全流程 0 Token）。内嵌面板拦截外链时点复制粘贴到浏览器打开：',
          command: uiInfo.ok ? uiInfo.url : '',
          url: uiInfo.ok ? uiInfo.url : '',
          urlLabel: '🌿 打开猫猫农场可互动 UI 界面',
        },
        ...(!resvgOk
          ? [{
              title: '可选：安装本地 PNG 渲染依赖以启用 QQ 高清实拍发图',
              detail: '在扩展目录运行一次即可（不安装也可正常在 QQ 使用文字战报与在浏览器打开完整互动花园）：',
              command: `cd "${cleanExtDir}" && npm install`,
            }]
          : []),
        {
          title: '在 QQ 私聊发送指令或自然语言',
          detail: '/农场 系列指令全程 0-Token 秒回；日常自然语言（拍照、播种、买种子、看商店等）将交由猫猫精准判断并真实执行：',
          command: '/农场',
        },
        {
          title: '自定义农场招牌与逐格开垦',
          detail: '升级农场仅解锁格数上限，须正交相邻一格一格开垦至 4×5（20格）：',
          command: '/农场 改名 向阳草莓园',
        },
      ];

      return {
        title: `🐾 ${state.farmName} · 状态仪表盘`,
        summary: `Lv.${state.level} | 已开垦 ${unlocked}/20 格 | 菜园评级 ${rating} | 猫币 ${state.coins} | 果篮 ${basket.totalCount}件(约${basket.totalValue}币) | 自动打理：${effConfig.autoCareMode}`,
        notice: '本插件仅限 QQ 主人私聊生效，群聊与微信通道 100% 静默屏蔽。默认 0 Token，绝不主动唤醒大模型。',
        embedUrl: uiInfo.ok ? uiInfo.embedUrl : '',
        embedTitle: `🐾 ${state.farmName} · 互动农场工作台`,
        embedHeight: 780,
        panelAction: 'uiPanelHtml',
        panelTitle: `🐾 ${state.farmName} · 互动花园工作台`,
        panelHeight: 760,
        checks: [
          {
            id: 'interactive-ui',
            label: uiInfo.ok ? `可互动农场 UI 服务已就绪（127.0.0.1:${uiInfo.port}）` : '可互动农场 UI 启动失败',
            status: uiInfo.ok ? 'ok' : 'warn',
            detail: uiInfo.ok
              ? '点击下方步骤 ① 的「复制」按钮粘贴到浏览器打开，或点外链按钮进入 4×5 户外花园可视化工作台（0 Token）'
              : (uiInfo.error || '请检查端口设置'),
            actionId: 'openWebUi',
            actionLabel: '获取/刷新 UI 链接',
          },
          {
            id: 'farm-health',
            label: todo.hasPendingCare ? `待打理提醒：偏干 ${todo.dryTiles.length} 格 / 可收 ${todo.readyTiles.length} 处` : '农场状态健康，无需紧急照料',
            status: todo.hasPendingCare ? 'warn' : 'ok',
            detail: `当前光照 ${todo.daylight.light} (${todo.daylight.label}) · 落叶 ${todo.totalLeaves} 份 · 存档路径：${savePath}`,
            actionId: todo.readyTiles.length > 0 ? 'quickHarvest' : 'quickWater',
            actionLabel: todo.readyTiles.length > 0 ? '一键收获' : '智能补水',
          },
          onebotCheck,
          {
            id: 'resvg-renderer',
            label: resvgOk
              ? `本地 PNG 实拍海报渲染引擎已就绪（${resvgBackend === 'native' ? '原生 @resvg/resvg-js' : '内置跨平台 WASM'}）`
              : '本地 PNG 渲染组件暂不可用（文字战报与网页 SVG 预览仍可用）',
            status: resvgOk ? 'ok' : 'warn',
            detail: resvgOk
              ? '支持免额外安装直接生成 960×760 高清 PNG 实拍海报并直发 QQ 私聊'
              : '请检查扩展目录 src/vendor/resvg-wasm 是否完整，或执行 npm install 后重试',
          },
          {
            id: 'latest-poster',
            label: hasPhoto ? '已生成最新农场实拍 PNG 海报' : '尚未生成农场实拍图',
            status: hasPhoto ? 'ok' : 'info',
            detail: hasPhoto ? `图片路径：${latestPhoto}` : '点击右侧按钮立刻本地生成第一张高清 PNG 实拍海报',
            actionId: 'takePhotoPreview',
            actionLabel: '立即拍一张照',
          },
        ],
        steps: guideSteps,
        links: uiInfo.ok ? [{ label: '🌿 猫猫农场可互动 UI', url: uiInfo.url, license: 'MIT' }] : [],
      };
    },

    actions: {
      uiState: {
        label: '读取互动农场状态（控制台原生内嵌）',
        hidden: true,
        run: async ({ config }) => {
          latestConfig = config && typeof config === 'object' ? { ...config } : {};
          return controller.getStatePayload(latestConfig);
        },
      },
      uiAction: {
        label: '执行互动农场操作（控制台原生内嵌）',
        hidden: true,
        run: async ({ config, payload }) => {
          latestConfig = config && typeof config === 'object' ? { ...config } : {};
          return controller.runAction(payload || {}, latestConfig, { source: 'console' });
        },
      },
      catLogSummary: {
        label: '读取猫猫与主人共同农场日志摘要',
        hidden: true,
        run: async ({ config, payload }) => {
          latestConfig = config && typeof config === 'object' ? { ...config } : {};
          return controller.getCatLogSummary(latestConfig, {
            limit: payload?.limit || 8,
            markRead: payload?.markRead === true,
            ids: Array.isArray(payload?.ids) ? payload.ids : [],
            seqs: Array.isArray(payload?.seqs) ? payload.seqs : [],
          });
        },
      },
      markLogsRead: {
        label: '标记农场共同日志已读（猫猫/主人）',
        hidden: true,
        run: async ({ config, payload }) => {
          latestConfig = config && typeof config === 'object' ? { ...config } : {};
          const reader = payload?.reader === 'owner' ? 'owner' : (payload?.reader === 'both' ? 'both' : 'cat');
          const res = controller.runAction({
            type: 'mark_logs_read',
            reader,
            ids: Array.isArray(payload?.ids) ? payload.ids : (payload?.id ? [payload.id] : []),
            seqs: Array.isArray(payload?.seqs) ? payload.seqs : (payload?.seq !== undefined ? [payload.seq] : []),
            throughSeq: payload?.throughSeq,
          }, latestConfig, { source: reader === 'cat' ? 'ai-reply' : 'console' });
          return {
            ok: Boolean(res.ok),
            message: res.message,
            unreadLogsForOwner: res.statePayload?.unreadLogsForOwner ?? 0,
            unreadLogsForCat: res.statePayload?.unreadLogsForCat ?? 0,
          };
        },
      },
      runScheduledPatrol: {
        label: '检查并执行定时/条件巡园汇报',
        hidden: true,
        timeoutMs: 10_000,
        run: async ({ config, payload }) => {
          latestConfig = config && typeof config === 'object' ? { ...config } : {};
          const nowMs = nowFn();
          const { state, photosDir } = storage.loadOwnerFarm({ farmNameFallback: latestConfig?.farmName, nowMs });
          const effConfig = resolveEffectiveConfig(latestConfig, state);
          simulateFarmTo(state, nowMs, effConfig);
          const force = payload?.force === true;
          const slot = evaluateScheduledPatrolSlot(state, effConfig, nowMs);
          if (!force && !slot.due) {
            return { ok: true, ran: false, didReport: false, reason: slot.reason || 'not_due' };
          }
          const pRes = runScheduledPatrol(state, effConfig, nowMs, { force, slotKey: slot.slotKey || '' });
          if (pRes.changed) {
            storage.saveOwnerFarm(state);
          }
          if (!pRes.didReport) {
            return { ok: true, ran: false, didReport: false, reason: pRes.reason || 'skipped' };
          }
          const targetQq = String(payload?.ownerQq || latestConfig?.ownerQqForWebPhoto || '').trim();
          let photoSent = false;
          if (/^\d+$/.test(targetQq) && isAllowedLocalOneBotUrl(latestConfig?.onebotHttpUrl)) {
            try {
              const rendered = renderFarmPosterPng(state, effConfig, nowMs, { saveToDir: photosDir });
              if (rendered?.pngBuffer) {
                const caption = buildCatCaption(state, pRes.reportText, effConfig, nowMs);
                const sr = await sendFarmPhotoToOwnerQq({
                  onebotHttpUrl: latestConfig.onebotHttpUrl,
                  accessToken: latestConfig.onebotAccessToken || '',
                  userId: targetQq,
                  pngBuffer: rendered.pngBuffer,
                  caption,
                  timeoutMs: 1600,
                  fetchImpl,
                });
                photoSent = Boolean(sr?.sent);
              }
            } catch {}
          }
          return {
            ok: true,
            ran: true,
            didReport: true,
            photoSent,
            reportText: pRes.reportText,
            patrolReportMode: pRes.reportMode || 'photo_text',
          };
        },
      },
      uiPoster: {
        label: '生成互动农场实拍图（控制台原生内嵌）',
        hidden: true,
        timeoutMs: 10_000,
        run: async ({ config }) => {
          latestConfig = config && typeof config === 'object' ? { ...config } : {};
          const res = controller.getPosterPng(latestConfig);
          return {
            ok: true,
            dataUrl: res.dataUrl,
            width: res.width,
            height: res.height,
            sizeBytes: res.sizeBytes,
          };
        },
      },
      uiAssets: {
        label: '读取互动农场 2.5D 贴图资源（控制台原生内嵌）',
        hidden: true,
        timeoutMs: 10_000,
        run: async () => ({
          ok: true,
          assets: getFarmUiAssetsMap(),
        }),
      },
      uiPanelHtml: {
        label: '获取互动农场沙箱面板 HTML（通用扩展内嵌协议）',
        hidden: true,
        timeoutMs: 10_000,
        run: async ({ config }) => {
          latestConfig = config && typeof config === 'object' ? { ...config } : {};
          let uiInfo = { ok: false, url: '' };
          try {
            uiInfo = await uiServer.ensureStarted({ preferredPort: config?.webUiPort ?? 3188 });
          } catch {}
          const html = renderInteractiveFarmHtml({
            token: '',
            embedded: true,
            bridgeMode: 'postMessage',
            standaloneUrl: uiInfo.ok ? uiInfo.url : '',
          });
          return { ok: true, html };
        },
      },
      uiSendPhoto: {
        label: '互动农场发送实拍图到 QQ（控制台原生内嵌）',
        hidden: true,
        timeoutMs: 10_000,
        run: async ({ config, payload }) => {
          latestConfig = config && typeof config === 'object' ? { ...config } : {};
          return controller.sendPhotoToQq(payload?.ownerQq, latestConfig);
        },
      },
      openWebUi: {
        label: '打开/刷新互动农场 UI 地址',
        description: '启动本地 127.0.0.1 Token 鉴权交互网页，并返回专属访问 URL',
        run: async ({ config }) => {
          latestConfig = config && typeof config === 'object' ? { ...config } : {};
          const uiInfo = await uiServer.ensureStarted({ preferredPort: config?.webUiPort ?? 3188 });
          return {
            ok: true,
            message: `可互动农场 UI 已运行：${uiInfo.url}`,
            url: uiInfo.url,
            port: uiInfo.port,
          };
        },
      },
      takePhotoPreview: {
        label: '立即拍照生成 PNG 海报',
        description: '惰性推进进度并在本地生成最新 960×760 农场实拍图',
        run: async ({ config }) => {
          const nowMs = nowFn();
          const { state, photosDir } = storage.loadOwnerFarm({ farmNameFallback: config?.farmName, nowMs });
          const effConfig = resolveEffectiveConfig(config, state);
          simulateFarmTo(state, nowMs, effConfig);
          storage.saveOwnerFarm(state);
          try {
            const rendered = renderFarmPosterPng(state, effConfig, nowMs, { saveToDir: photosDir });
            return {
              ok: true,
              message: `拍照成功！已生成 ${rendered.width}×${rendered.height} PNG (${(rendered.pngBuffer.length / 1024).toFixed(1)} KB)`,
              savedPath: rendered.savedPath,
            };
          } catch (err) {
            if (err?.code === 'RESVG_MISSING') {
              return {
                ok: false,
                error: '尚未安装本地 PNG 渲染依赖 @resvg/resvg-js，请在扩展目录执行 npm install 后重试（互动工作台仍支持 SVG 矢量预览）',
              };
            }
            return { ok: false, error: `拍照失败：${err?.message || err}` };
          }
        },
      },
      quickWater: {
        label: '一键智能补水',
        description: '仅给偏干地块补水至黄金湿度（0 Token）',
        run: async ({ config }) => {
          const nowMs = nowFn();
          const { state } = storage.loadOwnerFarm({ farmNameFallback: config?.farmName, nowMs });
          simulateFarmTo(state, nowMs, resolveEffectiveConfig(config, state));
          const res = waterTiles(state, '');
          if (res.changed) storage.saveOwnerFarm(state);
          return { ok: true, message: res.message };
        },
      },
      quickHarvest: {
        label: '一键采收全部熟果',
        description: '采收所有已成熟多轮果实存入果篮（0 Token）',
        run: async ({ config }) => {
          const nowMs = nowFn();
          const { state } = storage.loadOwnerFarm({ farmNameFallback: config?.farmName, nowMs });
          simulateFarmTo(state, nowMs, resolveEffectiveConfig(config, state));
          const res = harvestCrops(state, '');
          if (res.changed) storage.saveOwnerFarm(state);
          return { ok: res.ok, message: res.message };
        },
      },
      testOneBotHttp: {
        label: '测试本机 OneBot 发图连通性',
        description: '校验 onebotHttpUrl 回环接口与 Access Token',
        timeoutMs: 6000,
        run: async ({ config }) => {
          const info = await testOneBotHttp({
            onebotHttpUrl: config?.onebotHttpUrl,
            accessToken: config?.onebotAccessToken || '',
            fetchImpl,
          });
          return {
            ok: true,
            message: `OneBot HTTP 连通正常：${info.nickname} (${info.userId || 'OK'})`,
            ...info,
          };
        },
      },
      exportSave: {
        label: '查看当前农场存档路径与摘要',
        run: async ({ config }) => {
          const nowMs = nowFn();
          const { state, savePath } = storage.loadOwnerFarm({ farmNameFallback: config?.farmName, nowMs });
          const { rating } = calculateFarmRating(state);
          return {
            ok: true,
            savePath,
            farmName: state.farmName,
            level: state.level,
            unlockedTiles: countUnlockedTiles(state),
            coins: state.coins,
            rating,
          };
        },
      },
      shopInfo: {
        label: '读取农场商店商品目录与价格',
        hidden: true,
        run: async ({ config }) => {
          latestConfig = config && typeof config === 'object' ? { ...config } : {};
          const nowMs = nowFn();
          const { state } = storage.loadOwnerFarm({ farmNameFallback: latestConfig?.farmName, nowMs });
          const effConfig = resolveEffectiveConfig(latestConfig, state);
          const simRes = simulateFarmTo(state, nowMs, effConfig);
          if (simRes.simulatedHours > 0) storage.saveOwnerFarm(state);
          return {
            ok: true,
            shopText: formatShopText(state),
            catalog: getShopCatalogSnapshot(state),
          };
        },
      },
      buyItem: {
        label: '购买农场商店商品（种子/花盆/设施）',
        hidden: true,
        run: async ({ config, payload }) => {
          latestConfig = config && typeof config === 'object' ? { ...config } : {};
          const nowMs = nowFn();
          const { state } = storage.loadOwnerFarm({ farmNameFallback: latestConfig?.farmName, nowMs });
          const effConfig = resolveEffectiveConfig(latestConfig, state);
          const simRes = simulateFarmTo(state, nowMs, effConfig);
          const res = buyShopItem(state, payload?.item, payload?.count ?? payload?.coord ?? '');
          if (res.changed) {
            appendFarmLog(state, {
              actor: payload?.actor === 'cat' ? 'cat' : 'owner',
              source: payload?.actor === 'cat' ? 'ai-reply' : 'console',
              action: res.actionType || 'buy',
              summary: payload?.actor === 'cat' ? `猫猫代购：${res.message}` : res.message,
              nowMs,
            });
            storage.saveOwnerFarm(state);
          } else if (simRes.simulatedHours > 0) {
            storage.saveOwnerFarm(state);
          }
          return {
            ok: Boolean(res.ok),
            changed: Boolean(res.changed),
            message: res.message,
            coins: state.coins,
            catalog: getShopCatalogSnapshot(state),
          };
        },
      },
    },
  };
}

export default createCatFarmExtension();
export { isOwnerQqPrivate, __dirname as EXTENSION_ROOT_HINT };
