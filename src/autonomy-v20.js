/**
 * 哈基咪零空转自驱引擎 · v20 核心机制模块 (src/autonomy-v20.js)
 *
 * 融合「我会永远陪着你」的 0-Token Checkpoint 节律与 astrbot_plugin_self_block (v20) 的自驱分寸控制：
 * 1. 0-Token 本地静默门卫（忙碌护栏 busy_guard、道别/晚安 BYE_QUIET 8h 静默、精力见底休息 —— 本地直接短路，0 LLM 空转）；
 * 2. receptivity 买账度自学习（最近 40 次主动尝试按 30 天指数半衰期加权 -> 0.55x~2.2x 间隔伸缩 + 动态未回上限 + 确定性日期哈希抖动）；
 * 3. 凌晨 4 点自然日界 + 2 小时双向瞬时状态镜像（UserState 2h TTL）+ 社交精力 social 对话只减不增与安静恢复 + 30 天慢半衰期情感余波 scar；
 * 4. 待发思绪信箱（Thought Outbox 五态流转：thought -> attempted -> platform_accepted -> delivered / failed）；
 * 5. cleanProactiveText 反道德绑架（guilt_hook）与去 AI 客服腔清洗 + 情绪联动打字停顿系数。
 */

import crypto from 'node:crypto';

export const TRANSIENT_USER_STATE_TTL_MS = 2 * 3600_000;
export const BYE_QUIET_DEFAULT_MS = 8 * 3600_000;
export const RECEPTIVITY_HALF_LIFE_DAYS = 30;
export const RECEPTIVITY_HISTORY_MAX = 40;
export const RECEPTIVITY_REPLY_WINDOW_MS = 4 * 3600_000;
export const SCAR_HALF_LIFE_DAYS = 30;

function clamp(v, min, max, fallback = min) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

/**
 * 凌晨 4 点自然日界（北京时间 UTC+8 减 4 小时）：
 * 让凌晨 01:30 的夜聊依然归属于「今晚」而非被零点硬切成「第二天」。
 */
export function get4amBeijingDayKey(nowMs = Date.now()) {
  const shifted = new Date(Number(nowMs) + (8 - 4) * 3600_000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * 基于 `sessionKey + 4amDayKey + slot` 的确定性节奏抖动系数 (`0.78 ~ 1.26`)，
 * 消除机械等距定时器感，且同一天同一时段重算幂等稳定。
 */
export function computeDeterministicGapJitter(sessionKey = 'owner', nowMs = Date.now(), slotIndex = 0) {
  const dayKey = get4amBeijingDayKey(nowMs);
  const hash = crypto.createHash('sha1').update(`${sessionKey}|${dayKey}|${slotIndex}`).digest();
  const unit = hash.readUInt16BE(0) / 65535; // 0..1
  return Math.round((0.78 + unit * 0.48) * 1000) / 1000;
}

// ─────────────────────────────── 1. 道别静默识别与 0-Token 本地门卫

const FAREWELL_QUIET_RE = /(?:晚安|睡了|睡觉了|去睡了|先睡了|我睡啦|困了睡|先下了|我先下了|下了拜拜|不聊了|先撤了|溜了拜拜|回聊|明天聊|明早聊|good\s*night|goodnight|\bgn\b)/i;
const WAKE_OR_RETURN_RE = /(?:早安|早上好|醒了|起床了|睡醒了|睡不着|失眠|我回来了|忙完了|下班了)/i;

export function detectFarewellSignal(text = '') {
  const s = String(text ?? '').trim();
  if (!s || s.length > 80) return { isFarewell: false, isNightSleep: false };
  if (/[?？]|(?:吗|呢)$/.test(s)) return { isFarewell: false, isNightSleep: false };
  if (WAKE_OR_RETURN_RE.test(s)) return { isFarewell: false, isNightSleep: false };
  if (!FAREWELL_QUIET_RE.test(s)) return { isFarewell: false, isNightSleep: false };
  const isNightSleep = /(?:晚安|睡了|睡觉|去睡|先睡|睡啦|good\s*night|goodnight|\bgn\b)/i.test(s);
  return { isFarewell: true, isNightSleep };
}

/**
 * 0-Token 本地门卫：在真正唤醒 Antigravity 主模型前执行纯本地硬过滤。
 * 若命中忙碌免打扰、道别 8h 静默期或社交精力耗尽，且无高优先级到期约定/强制标记，直接本地跳过（0 Token 消耗）。
 */
export function evaluateLocalZeroTokenProactiveGate({
  nowTs = Date.now(),
  op = null,
  candidateEvent = null,
  duePromises = [],
  socialEnergy = 0.85,
  force = false,
} = {}) {
  if (force) {
    return { allowWake: true, reason: 'forced_wake', highPriority: true };
  }

  const hasDuePromise = Array.isArray(duePromises) && duePromises.length > 0;
  const isUrgentCategory = candidateEvent?.category === 'due_promise';
  if (hasDuePromise || isUrgentCategory) {
    return { allowWake: true, reason: 'due_promise_override', highPriority: true };
  }

  // 1) 忙碌免打扰本地短路（不再唤醒主模型只为了调一次 qq_mark_read）
  if (candidateEvent?.category === 'busy_guard' && candidateEvent?.recommendSilence) {
    return {
      allowWake: false,
      gate: 'busy_guard',
      reason: candidateEvent.silenceReason || candidateEvent.summary || '主人正处于忙碌专注期，本地静默跳过唤醒',
    };
  }

  // 2) BYE_QUIET 道别/晚安 8 小时静默保护（若道别后主人未再主动发新消息）
  const byeAt = Math.max(Number(op?.lastFarewellAt) || 0, Number(op?.ownerGoodnightAt) || 0);
  const lastOwnerAt = Number(op?.lastOwnerIncomingAt) || 0;
  if (byeAt > 0 && lastOwnerAt <= byeAt + 1500) {
    const elapsedSinceBye = nowTs - byeAt;
    if (elapsedSinceBye >= 0 && elapsedSinceBye < BYE_QUIET_DEFAULT_MS) {
      // 若是前一天深夜道别，且此刻已到北京时间早上 08:00 之后并间隔满 6 小时，允许自然早安问候
      const bjNowH = new Date(nowTs + 8 * 3600_000).getUTCHours();
      const canMorningGreet = elapsedSinceBye >= 6 * 3600_000 && bjNowH >= 8 && bjNowH < 12;
      if (!canMorningGreet) {
        const remainMin = Math.max(1, Math.round((BYE_QUIET_DEFAULT_MS - elapsedSinceBye) / 60_000));
        return {
          allowWake: false,
          gate: 'bye_quiet',
          reason: `道别/晚安静默保护中（距上次道别未满 8h，剩余约 ${remainMin} 分钟，0 Token 静默陪伴）`,
        };
      }
    }
  }

  // 3) 猫猫社交精力见底时（刚经历高密度长聊），除非是身体情绪关怀回访，否则安静歇一会儿
  const soc = clamp(socialEnergy, 0.05, 1, 0.85);
  if (soc <= 0.14 && candidateEvent?.category !== 'follow_up') {
    return {
      allowWake: false,
      gate: 'low_social_energy',
      reason: `猫猫刚高频聊完社交精力偏低 (${Math.round(soc * 100)}%)，本地安静歇息回血`,
    };
  }

  return { allowWake: true, reason: 'pass', highPriority: false };
}

// ─────────────────────────────── 2. receptivity 买账度自学习 (30d 半衰期)

export function normalizeReceptivityHistory(list = []) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((x) => x && typeof x === 'object' && Number(x.ts) > 0)
    .slice(-RECEPTIVITY_HISTORY_MAX)
    .map((x) => ({
      ts: Number(x.ts) || 0,
      replied: Boolean(x.replied),
      replyLatencyMs: Math.max(0, Math.round(Number(x.replyLatencyMs) || 0)),
      category: String(x.category || '').slice(0, 32),
    }));
}

export function recordProactiveSentAttempt(history = [], { nowTs = Date.now(), category = '' } = {}) {
  const next = normalizeReceptivityHistory(history);
  next.push({
    ts: Number(nowTs) || Date.now(),
    replied: false,
    replyLatencyMs: 0,
    category: String(category || '').slice(0, 32),
  });
  return next.slice(-RECEPTIVITY_HISTORY_MAX);
}

export function markProactiveRepliedOnIncoming(history = [], nowTs = Date.now()) {
  const next = normalizeReceptivityHistory(history);
  for (let i = next.length - 1; i >= 0; i -= 1) {
    const item = next[i];
    if (item.replied) break;
    const delta = Number(nowTs) - item.ts;
    if (delta >= 0 && delta <= RECEPTIVITY_REPLY_WINDOW_MS) {
      item.replied = true;
      item.replyLatencyMs = Math.round(delta);
      break;
    }
  }
  return next;
}

/**
 * 计算 30 天指数半衰期加权的买账度画像：
 * - 秒回/20 分钟内互动记 1.0，4 小时内回应记 0.8，石沉大海记 0.0；
 * - 融合权重 2.4 的中性先验 (0.55)，样本少时温和过渡，样本多时精准贴合主人习惯；
 * - 输出主动间隔乘子 `intervalMultiplier (0.55 ~ 2.20)` 与动态未回熔断阈值 `effectiveMaxUnanswered`。
 */
export function computeReceptivityProfile(history = [], nowTs = Date.now(), baseMaxUnanswered = 2) {
  const list = normalizeReceptivityHistory(history);
  const priorScore = 0.55;
  const priorWeight = 2.4;
  let weightedSum = priorScore * priorWeight;
  let weightTotal = priorWeight;
  let repliedCount = 0;

  for (const item of list) {
    const ageDays = Math.max(0, (Number(nowTs) - item.ts) / 86_400_000);
    const w = Math.pow(0.5, ageDays / RECEPTIVITY_HALF_LIFE_DAYS);
    let val = 0;
    if (item.replied) {
      repliedCount += 1;
      val = item.replyLatencyMs <= 20 * 60_000 ? 1.0 : 0.8;
    }
    weightedSum += val * w;
    weightTotal += w;
  }

  const score = Math.round(clamp(weightedSum / weightTotal, 0.05, 0.98, 0.55) * 1000) / 1000;
  // score=0.55 -> ~1.0x; score=0.90 -> ~0.62x; score=0.15 -> ~1.95x
  let intervalMultiplier = 1.0;
  if (score >= 0.55) {
    intervalMultiplier = 1.0 - ((score - 0.55) / 0.43) * 0.42;
  } else {
    intervalMultiplier = 1.0 + ((0.55 - score) / 0.50) * 1.15;
  }
  intervalMultiplier = Math.round(clamp(intervalMultiplier, 0.55, 2.2, 1.0) * 100) / 100;

  const baseMax = Math.max(1, Math.round(Number(baseMaxUnanswered) || 2));
  let effectiveMaxUnanswered = baseMax;
  if (list.length >= 4 && score < 0.28) {
    effectiveMaxUnanswered = Math.max(1, baseMax - 1);
  } else if (list.length >= 4 && score >= 0.80) {
    effectiveMaxUnanswered = Math.min(4, baseMax + 1);
  }

  const label = score >= 0.72 ? '高买账·亲昵高频' : (score <= 0.32 ? '低打扰·克制留白' : '均衡自然');
  return {
    score,
    sampleCount: list.length,
    repliedCount,
    intervalMultiplier,
    effectiveMaxUnanswered,
    label,
  };
}

// ─────────────────────────────── 3. 2 小时瞬时状态镜像 (UserState) 与社交精力/余波

const USER_TRANSIENT_RULES = [
  { tag: '通勤路上', re: /(?:在地铁|坐地铁|在公交|在高铁|打车中|开车中|在路上|下班路上|回家路上)/ },
  { tag: '忙碌工作/学习', re: /(?:在加班|还在加班|在开会|在上课|赶ddl|赶工|写代码|改bug|在忙)/i },
  { tag: '用餐中', re: /(?:在吃饭|吃早饭|吃午饭|吃晚饭|吃宵夜|刚点外卖|在做饭)/ },
  { tag: '身体微恙/疲惫', re: /(?:头疼|头痛|胃疼|感冒|发烧|嗓子疼|不舒服|好累|累瘫|困死|没睡好)/ },
  { tag: '情绪低落/烦闷', re: /(?:好烦|心烦|郁闷|焦虑|难过|委屈|崩溃|压力好大)/ },
  { tag: '休闲放松', re: /(?:在打游戏|开黑|看电影|看番|躺着刷手机|刚洗完澡|在散步)/ },
  { tag: '刚醒/起夜', re: /(?:刚醒|刚起床|刚睡醒|才醒)/ },
];

/**
 * 0-Token 提取对方当下的 2 小时瞬时状态镜像（不写入永久 L1 记忆库，2h 后自动消散）。
 */
export function extractTransientUserState(text = '', nowTs = Date.now()) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!s || s.length < 2 || s.length > 140) return null;
  if (/[?？]$/.test(s) && /^你/.test(s)) return null;
  for (const rule of USER_TRANSIENT_RULES) {
    const m = rule.re.exec(s);
    if (m) {
      return {
        tag: rule.tag,
        cue: m[0],
        snippet: s.slice(0, 36),
        updatedAt: Number(nowTs) || Date.now(),
        expiresAt: (Number(nowTs) || Date.now()) + TRANSIENT_USER_STATE_TTL_MS,
      };
    }
  }
  return null;
}

export function getActiveTransientUserState(userState = null, nowTs = Date.now()) {
  if (!userState || typeof userState !== 'object' || !userState.tag) return null;
  if (Number(userState.expiresAt) > 0 && Number(nowTs) > Number(userState.expiresAt)) return null;
  return userState;
}

/**
 * 社交精力 (`social`: `0.05..1.0`) 连续时间恢复 + 对话只减不增：
 * - 安静休息时自动回血（清醒每小时 +0.18，休眠每小时 +0.35）；
 * - 每次对话交互只减不增（普通对话 -0.025，激烈冲突/负面情绪 -0.06）。
 */
export function evolveSocialEnergy({
  prevSocial = 0.88,
  lastUpdatedAt = 0,
  nowTs = Date.now(),
  isSleeping = false,
  onTurn = false,
  isConflict = false,
} = {}) {
  let soc = clamp(prevSocial, 0.05, 1.0, 0.88);
  const prevTs = Number(lastUpdatedAt) || Number(nowTs);
  const elapsedHours = Math.max(0, (Number(nowTs) - prevTs) / 3_600_000);
  // 安静超过 8 分钟才开始持续回血，高频连续对话期间只减不增
  if (!onTurn && elapsedHours >= 8 / 60) {
    const rate = isSleeping ? 0.35 : 0.18;
    soc = Math.min(1.0, soc + elapsedHours * rate);
  } else if (onTurn && elapsedHours >= 20 / 60) {
    const rate = isSleeping ? 0.35 : 0.18;
    soc = Math.min(1.0, soc + elapsedHours * rate);
  }
  if (onTurn) {
    soc = Math.max(0.05, soc - (isConflict ? 0.06 : 0.025));
  }
  return Math.round(soc * 1000) / 1000;
}

/**
 * 30 天慢半衰期情感余波 (`scar`: `0..1`)：
 * 争吵或重度冒犯留下缓慢消退的余波，温暖互动加速抚平。
 */
export function evolveEmotionalScar({
  prevScar = 0,
  lastUpdatedAt = 0,
  nowTs = Date.now(),
  dValence = 0,
} = {}) {
  let scar = clamp(prevScar, 0, 1, 0);
  const prevTs = Number(lastUpdatedAt) || Number(nowTs);
  const elapsedDays = Math.max(0, (Number(nowTs) - prevTs) / 86_400_000);
  if (elapsedDays > 0 && scar > 0) {
    scar *= Math.pow(0.5, elapsedDays / SCAR_HALF_LIFE_DAYS);
  }
  const dv = Number(dValence) || 0;
  if (dv <= -22) {
    scar = Math.min(1, scar + Math.min(0.38, Math.abs(dv) / 90));
  } else if (dv >= 15 && scar > 0) {
    scar = Math.max(0, scar - 0.08);
  }
  return scar < 0.005 ? 0 : Math.round(scar * 1000) / 1000;
}

// ─────────────────────────────── 4. 待发思绪信箱 (Thought Outbox 送达状态机)

export const VALID_OUTBOX_STATES = Object.freeze([
  'thought',
  'attempted',
  'platform_accepted',
  'delivered',
  'failed',
]);

export function normalizeThoughtOutbox(list = [], nowTs = Date.now()) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((item) => {
      if (!item || typeof item !== 'object' || !item.id) return false;
      if (item.expiresAt > 0 && nowTs > Number(item.expiresAt) && item.status === 'thought') return false;
      return true;
    })
    .slice(-24)
    .map((item) => ({
      id: String(item.id),
      category: String(item.category || 'life_share').slice(0, 32),
      title: String(item.title || '').slice(0, 120),
      angle: String(item.angle || '').slice(0, 200),
      promiseId: Number(item.promiseId) || 0,
      factId: Number(item.factId) || 0,
      priority: clamp(item.priority, 1, 100, 60),
      status: VALID_OUTBOX_STATES.includes(item.status) ? item.status : 'thought',
      attempts: Math.max(0, Math.round(Number(item.attempts) || 0)),
      createdAt: Number(item.createdAt) || nowTs,
      updatedAt: Number(item.updatedAt) || nowTs,
      expiresAt: Number(item.expiresAt) || (nowTs + 18 * 3600_000),
      lastError: String(item.lastError || '').slice(0, 100),
    }));
}

export function enqueueOutboxThought(outbox = [], {
  category = 'life_share',
  title = '',
  angle = '',
  promiseId = 0,
  factId = 0,
  priority = 70,
  ttlMs = 18 * 3600_000,
  nowTs = Date.now(),
} = {}) {
  const cleanTitle = String(title || '').trim().slice(0, 120);
  if (!cleanTitle) return normalizeThoughtOutbox(outbox, nowTs);
  const next = normalizeThoughtOutbox(outbox, nowTs);
  const dup = next.find((x) => (
    (x.status === 'thought' || x.status === 'attempted')
    && ((promiseId > 0 && x.promiseId === Number(promiseId)) || (factId > 0 && x.factId === Number(factId)) || x.title === cleanTitle)
  ));
  if (dup) {
    dup.updatedAt = nowTs;
    dup.priority = Math.max(dup.priority, clamp(priority, 1, 100, 70));
    return next;
  }
  next.push({
    id: `th_${nowTs.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    category: String(category || 'life_share').slice(0, 32),
    title: cleanTitle,
    angle: String(angle || '').trim().slice(0, 200),
    promiseId: Number(promiseId) || 0,
    factId: Number(factId) || 0,
    priority: clamp(priority, 1, 100, 70),
    status: 'thought',
    attempts: 0,
    createdAt: nowTs,
    updatedAt: nowTs,
    expiresAt: nowTs + Math.max(10 * 60_000, Number(ttlMs) || 18 * 3600_000),
    lastError: '',
  });
  return next.slice(-24);
}

export function claimNextOutboxThought(outbox = [], nowTs = Date.now()) {
  const next = normalizeThoughtOutbox(outbox, nowTs);
  const candidates = next
    .filter((x) => x.status === 'thought' && (!x.expiresAt || nowTs <= x.expiresAt))
    .sort((a, b) => (b.priority - a.priority) || (a.createdAt - b.createdAt));
  const picked = candidates[0] || null;
  if (picked) {
    picked.status = 'attempted';
    picked.attempts += 1;
    picked.updatedAt = nowTs;
  }
  return { outbox: next, claimed: picked };
}

export function transitionOutboxThought(outbox = [], id = '', nextStatus = 'delivered', { nowTs = Date.now(), error = '' } = {}) {
  const next = normalizeThoughtOutbox(outbox, nowTs);
  if (!id) return { outbox: next, updated: null };
  const target = next.find((x) => x.id === id);
  if (!target) return { outbox: next, updated: null };
  if (nextStatus === 'failed' && target.attempts < 2 && (!target.expiresAt || nowTs < target.expiresAt)) {
    // 首次因离线或沉默未发出且未过期时退回 thought 供下一轮自然重试，超过 2 次标记 failed
    target.status = 'thought';
  } else if (VALID_OUTBOX_STATES.includes(nextStatus)) {
    target.status = nextStatus;
  }
  target.updatedAt = nowTs;
  if (error) target.lastError = String(error).slice(0, 100);
  return { outbox: next, updated: target };
}

// ─────────────────────────────── 5. 反道德绑架 (guilt_hook) 与去 AI 腔清洗 + 情绪打字停顿

const GUILT_HOOK_CLAUSES_RE = /(?:你是不是(?:不要我|烦我|讨厌我|把我忘了|不想理我)了?[？?！!~～]*|怎么(?:一直|这么久|老是)?不理我[呀啊呢嘛？?！!~～]*|已读不回是吧[？?！!~～]*|我一直在(?:傻傻)?等(?:着)?你(?:回消息|找我)?[哦呀呢。！!…~～]*|再不理我我就(?:不理你|哭给你看|走)了[哦呀！!~～]*)/g;
const AI_CLICHE_PREFIX_RE = /^(?:温馨提示[：:]\s*|贴心提醒[：:]\s*|系统提醒[：:]\s*|作为(?:你的)?(?:AI|人工智能|虚拟)?(?:助手|伙伴|猫娘)[，,]\s*)/i;

/**
 * 清洗主动搭话文本中的道德绑架索取句（guilt_hook）与客服式 AI 前缀，
 * 确保每一次主动开口都轻盈自然、零回复压力。
 */
export function cleanProactiveText(rawText = '') {
  const raw = String(rawText ?? '').trim();
  if (!raw) return { text: '', strippedGuiltHook: false, strippedAiCliche: false };
  let s = raw;
  const hadAi = AI_CLICHE_PREFIX_RE.test(s);
  if (hadAi) s = s.replace(AI_CLICHE_PREFIX_RE, '');

  GUILT_HOOK_CLAUSES_RE.lastIndex = 0;
  const hadGuilt = GUILT_HOOK_CLAUSES_RE.test(s);
  if (hadGuilt) {
    GUILT_HOOK_CLAUSES_RE.lastIndex = 0;
    s = s.replace(GUILT_HOOK_CLAUSES_RE, '').replace(/^[，,。！？!?、\s]+|[，,、\s]+$/g, '').trim();
  }
  return {
    text: s,
    strippedGuiltHook: hadGuilt,
    strippedAiCliche: hadAi,
  };
}

/**
 * 根据当前二维心境、困意与社交精力计算多气泡打字间隔缩放系数 (`0.78 ~ 1.42`)：
 * 亢奋/雀跃时连发轻快 (`~0.82x`)；犯困/低精力时慢悠悠 (`~1.32x`)；默认平稳态保持 `1.0x`。
 */
export function computeMoodTypingScale({
  valence = 12,
  arousal = 48,
  drowsiness = 0,
  social = 0.85,
} = {}) {
  const v = clamp(valence, -100, 100, 12);
  const a = clamp(arousal, 0, 100, 48);
  const drow = clamp(drowsiness, 0, 1, 0);
  const soc = clamp(social, 0.05, 1, 0.85);

  let scale = 1.0;
  if (drow >= 0.45 || a < 30) {
    scale += 0.22 + 0.16 * drow;
  } else if (a >= 68 && v >= 10) {
    scale -= 0.18;
  } else if (v <= -25) {
    scale += 0.14;
  }
  if (soc < 0.3) {
    scale += 0.10;
  }
  return Math.round(clamp(scale, 0.78, 1.42, 1.0) * 100) / 100;
}
