/**
 * 主人私聊 6 时段作息主动关怀、闹钟追催与群聊主动搭话调度器
 * (src/bridge/owner-proactive-scheduler.js)
 *
 * 从 src/bridge.js 渐进剥离的高内聚时间状态机（约 820 行）：
 * - 北京时间 6 时段作息档位计算、读空气退避与晚安休眠模式
 * - 事件/早安催醒闹钟创建、持久化恢复、离线顺延与追催上限管理
 * - 启动连上 QQ 首检与群聊主动机会检查定时器
 */
import path from 'node:path';
import {
  VALID_OWNER_PROACTIVE_TIERS,
  VALID_ALARM_TIERS,
  normalizeOwnerProactiveSchedule,
  normalizeOwnerProactiveState,
  normalizeOwnerEventAlarm,
  deriveOwnerSleepWindow,
  classifyOwnerProactiveEvent,
  getBeijingTimeParts,
  resolveOwnerProactiveSlot,
  computeNextNonSleepStartAt,
  containsGoodnightKeyword,
  validateOwnerScheduleCoverage,
} from '../owner-proactive.js';
import { resolveCircadianPhase } from '../companion-state.js';
import { isGroupSessionKey } from '../platform-key.js';
import { isInNightQuietHours } from '../group-enhancements.js';

export function createOwnerProactiveScheduler({
  rootDir,
  cfg,
  socialV2,
  convKey,
  boundedTimerDelay,
  readConfigObject,
  atomicWriteJson,
  getCurrentMode,
  getDshReady,
  isOnebotOnline,
  isOwnerQqSessionKey,
  proactiveTargetEnabled,
  getSocialV2State,
  saveSocialV2State,
  ensureWakeableV2,
  isConversationBusyV2,
  sendWakePromptV2,
  getCompanionSnapshot = null,
  getDailyScheduleSlot = null,
  isDesktopPetFocusMode = null,
  log = () => {},
}) {
  let ownerStartupCheckDone = false;

  function getOwnerProactiveSchedule() {
    return normalizeOwnerProactiveSchedule(cfg.socialV2?.proactive?.ownerSchedule);
  }

  function ensureOwnerProactiveState(st) {
    if (!st.ownerProactive || typeof st.ownerProactive !== 'object') {
      st.ownerProactive = normalizeOwnerProactiveState();
    }
    if (!Array.isArray(st.ownerProactive.logs)) st.ownerProactive.logs = [];
    if (!Array.isArray(st.ownerProactive.eventAlarms)) st.ownerProactive.eventAlarms = [];
    if (!Array.isArray(st.ownerProactive.recentProactiveEvents)) st.ownerProactive.recentProactiveEvents = [];
    if (!(st.ownerAlarmTimers instanceof Map)) st.ownerAlarmTimers = new Map();
    return st.ownerProactive;
  }

  function pushOwnerProactiveLog(st, message) {
    const op = ensureOwnerProactiveState(st);
    const bj = getBeijingTimeParts(Date.now());
    const line = `[${bj.hhmm}] ${String(message || '').trim()}`;
    op.logs.push({ ts: Date.now(), time: bj.hhmm, text: line });
    if (op.logs.length > 60) op.logs.splice(0, op.logs.length - 60);
    log(`[ownerProactive] ${line}`);
    saveSocialV2State();
    return line;
  }

  function clearOwnerWakeUpTimer(st) {
    if (st && st.ownerWakeUpTimer) {
      clearTimeout(st.ownerWakeUpTimer);
      st.ownerWakeUpTimer = null;
    }
  }

  function clearOwnerAlarmTimers(st) {
    if (st?.ownerAlarmTimers instanceof Map) {
      for (const timer of st.ownerAlarmTimers.values()) clearTimeout(timer);
      st.ownerAlarmTimers.clear();
    }
  }

  function clearOwnerProactiveTimerOnly(st) {
    if (st && st.proactiveTimer) {
      clearTimeout(st.proactiveTimer);
      st.proactiveTimer = null;
    }
    if (st?.ownerProactive) st.ownerProactive.proactiveNextAt = 0;
  }

  function getOwnerPrivateSessionKey() {
    if (!cfg.ownerQQ) return '';
    return convKey('private', cfg.ownerQQ, 'qq');
  }

  /** 解析北京时间 HH:MM 或 YYYY-MM-DD HH:MM 为目标时间戳 */
  function parseBeijingTargetTime(rawStr, now = Date.now()) {
    const s = String(rawStr || '').trim();
    if (!s) return 0;
    const fullM = /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{1,2})$/.exec(s);
    if (fullM) {
      const ts = Date.UTC(Number(fullM[1]), Number(fullM[2]) - 1, Number(fullM[3]), Number(fullM[4]) - 8, Number(fullM[5]), 0);
      return Number.isFinite(ts) ? ts : 0;
    }
    const hm = /^(\d{1,2}):(\d{1,2})$/.exec(s);
    if (hm) {
      const h = Math.min(23, Math.max(0, Number(hm[1])));
      const m = Math.min(59, Math.max(0, Number(hm[2])));
      const bj = getBeijingTimeParts(now);
      let ts = Date.UTC(bj.year, bj.month - 1, bj.day, h - 8, m, 0);
      if (ts <= now + 30 * 1000) ts += 24 * 3600 * 1000;
      return ts;
    }
    return 0;
  }

  function scheduleSingleOwnerAlarmTimerV2(key, alarm) {
    const st = getSocialV2State(key);
    const op = ensureOwnerProactiveState(st);
    const prev = st.ownerAlarmTimers.get(alarm.id);
    if (prev) {
      clearTimeout(prev);
      st.ownerAlarmTimers.delete(alarm.id);
    }
    if (!alarm || alarm.status !== 'active') return;
    if (!proactiveTargetEnabled(key) || cfg.socialV2?.enabled === false) return;
    if (socialV2.paused || getCurrentMode() !== 'reserved2') return;

    const now = Date.now();
    if (alarm.nextFireAt > 0 && now - alarm.nextFireAt > 4 * 3600 * 1000) {
      alarm.status = 'cancelled';
      if (alarm.kind === 'morning' && op.isSleeping) {
        op.isSleeping = false;
        op.wakeUpAt = 0;
      }
      pushOwnerProactiveLog(st, `闹钟「${alarm.title}」已过期超过 4 小时，自动结束并恢复正常作息`);
      saveSocialV2State();
      return;
    }

    const delay = Math.max(2000, (alarm.nextFireAt || now) - now);
    const timer = setTimeout(() => {
      st.ownerAlarmTimers.delete(alarm.id);
      fireOwnerEventAlarmNowV2(key, alarm.id);
    }, Math.min(delay, 2147483647));
    timer.unref?.();
    st.ownerAlarmTimers.set(alarm.id, timer);
  }

  function syncOwnerEventAlarmsV2(key) {
    const targetKey = key || getOwnerPrivateSessionKey();
    if (!targetKey) return;
    const st = getSocialV2State(targetKey);
    const op = ensureOwnerProactiveState(st);
    clearOwnerAlarmTimers(st);
    clearOwnerWakeUpTimer(st);
    if (!proactiveTargetEnabled(targetKey) || cfg.socialV2?.enabled === false) return;
    const sched = getOwnerProactiveSchedule();
    const now = Date.now();

    const hasMorning = op.eventAlarms.some((a) => a.status === 'active' && a.kind === 'morning');
    if (op.isSleeping && !hasMorning) {
      if (op.wakeUpAt > 0 && now - op.wakeUpAt > 4 * 3600 * 1000) {
        op.isSleeping = false;
        op.wakeUpAt = 0;
        pushOwnerProactiveLog(st, '重启检测到休眠早安闹钟已过期超过 4 小时 -> 自动解除休眠，恢复正常作息');
      } else {
        const fireAt = op.wakeUpAt > 0 ? op.wakeUpAt : (now + Math.round(sched.sleepAlarmHours * 3600 * 1000));
        const migrated = normalizeOwnerEventAlarm({
          kind: 'morning',
          tier: 'low',
          title: '早安催醒',
          nextFireAt: fireAt,
          repeatMin: sched.alarms.lowRepeatMin,
          maxNagCount: sched.alarms.maxNagCount,
        }, sched);
        op.eventAlarms.push(migrated);
        op.wakeUpAt = fireAt;
      }
    }

    op.eventAlarms = op.eventAlarms.filter((a) => a && a.status === 'active').slice(-20);
    for (const alarm of op.eventAlarms) {
      scheduleSingleOwnerAlarmTimerV2(targetKey, alarm);
    }
    saveSocialV2State();
  }

  function fireOwnerEventAlarmNowV2(key, alarmId) {
    const targetKey = key || getOwnerPrivateSessionKey();
    if (!targetKey) return { ok: false, error: '未配置 ownerQQ' };
    const st = getSocialV2State(targetKey);
    const op = ensureOwnerProactiveState(st);
    const alarm = op.eventAlarms.find((a) => a.id === alarmId && a.status === 'active');
    if (!alarm) return { ok: false, error: '闹钟不存在或已结束' };
    if (!proactiveTargetEnabled(targetKey) || cfg.socialV2?.enabled === false) {
      return { ok: false, skipped: true, reason: '总开关未开启' };
    }
    const now = Date.now();
    if (!isOnebotOnline()) {
      alarm.nextFireAt = now + 60 * 1000;
      if (alarm.kind === 'morning') op.wakeUpAt = alarm.nextFireAt;
      scheduleSingleOwnerAlarmTimerV2(targetKey, alarm);
      pushOwnerProactiveLog(st, `闹钟「${alarm.title}」到点但 OneBot 当前离线 -> 不扣追催次数，顺延 1 分钟后重试`);
      saveSocialV2State();
      return { ok: true, deferred: true, alarm };
    }

    alarm.nagCount = (alarm.nagCount || 0) + 1;
    alarm.lastFiredAt = now;
    if (alarm.kind === 'morning') {
      op.morningAlarmSent = true;
    }

    const tierName = alarm.tier === 'high' ? '高档' : (alarm.tier === 'mid' ? '中档' : '低档');
    const reachedMax = alarm.nagCount >= alarm.maxNagCount;
    if (reachedMax) {
      alarm.status = 'done';
      alarm.nextFireAt = 0;
      if (alarm.kind === 'morning') op.wakeUpAt = 0;
      pushOwnerProactiveLog(st, `闹钟触发 [${tierName}]「${alarm.title}」（第 ${alarm.nagCount}/${alarm.maxNagCount} 次，已达追催上限，发完后结束）`);
    } else {
      alarm.nextFireAt = now + Math.max(1, alarm.repeatMin) * 60 * 1000;
      if (alarm.kind === 'morning') op.wakeUpAt = alarm.nextFireAt;
      const nextBj = getBeijingTimeParts(alarm.nextFireAt);
      pushOwnerProactiveLog(st, `闹钟触发 [${tierName}]「${alarm.title}」（第 ${alarm.nagCount}/${alarm.maxNagCount} 次）-> 若未回复，将于 ${nextBj.hhmm}（${alarm.repeatMin}分钟后）再次提醒`);
      scheduleSingleOwnerAlarmTimerV2(targetKey, alarm);
    }

    op.pendingAlarmId = alarm.id;
    ensureWakeableV2(st, { key: targetKey });
    void sendWakePromptV2(targetKey, 'ownerEventAlarm').catch((error) => {
      log(`[ownerProactive] 事件闹钟唤醒异常 ${targetKey}:`, error?.message ?? error);
    });
    saveSocialV2State();
    return { ok: true, alarm };
  }

  function createOwnerEventAlarmV2(key, { title = '', tier = 'low', delayMin = 0, targetTime = '', kind = 'event' } = {}) {
    const targetKey = key || getOwnerPrivateSessionKey();
    if (!targetKey) return { ok: false, error: '未配置 ownerQQ' };
    const st = getSocialV2State(targetKey);
    const op = ensureOwnerProactiveState(st);
    const sched = getOwnerProactiveSchedule();
    const now = Date.now();

    const cleanTier = VALID_ALARM_TIERS.includes(tier) ? tier : 'low';
    const cleanTitle = String(title || (cleanTier === 'high' ? '约定来陪你' : '提醒事项')).trim().slice(0, 120);
    let fireAt = parseBeijingTargetTime(targetTime, now);
    if (!fireAt) {
      const dMin = Number(delayMin);
      if (Number.isFinite(dMin) && dMin > 0) {
        fireAt = now + Math.round(dMin * 60 * 1000);
      } else if (cleanTier === 'high') {
        fireAt = now + Math.round(sched.alarms.highDelayMin * 60 * 1000);
      } else if (cleanTier === 'mid') {
        fireAt = now + Math.round(sched.alarms.midRepeatMin * 60 * 1000);
      } else {
        fireAt = now + Math.round(sched.alarms.lowRepeatMin * 60 * 1000);
      }
    }
    const repeatMin = cleanTier === 'high'
      ? sched.alarms.highRepeatMin
      : (cleanTier === 'mid' ? sched.alarms.midRepeatMin : sched.alarms.lowRepeatMin);

    const alarm = normalizeOwnerEventAlarm({
      kind: kind === 'morning' ? 'morning' : 'event',
      tier: cleanTier,
      title: cleanTitle,
      createdAt: now,
      nextFireAt: fireAt,
      repeatMin,
      nagCount: 0,
      maxNagCount: sched.alarms.maxNagCount,
      status: 'active',
    }, sched);

    op.eventAlarms = op.eventAlarms.filter((a) => a && a.status === 'active');
    op.eventAlarms.push(alarm);
    if (op.eventAlarms.length > 20) op.eventAlarms.splice(0, op.eventAlarms.length - 20);
    scheduleSingleOwnerAlarmTimerV2(targetKey, alarm);

    const fireBj = getBeijingTimeParts(fireAt);
    const tierName = cleanTier === 'high' ? '高档' : (cleanTier === 'mid' ? '中档' : '低档');
    pushOwnerProactiveLog(st, `已创建 [${tierName}] 闹钟「${cleanTitle}」-> 预计 ${fireBj.hhmm} 首次提醒，未回则每 ${repeatMin} 分钟追催（上限 ${alarm.maxNagCount} 次）`);
    saveSocialV2State();
    return { ok: true, alarm };
  }

  function cancelOwnerEventAlarmV2(key, alarmId, reason = '已取消/完成') {
    const targetKey = key || getOwnerPrivateSessionKey();
    if (!targetKey) return { ok: false, error: '未配置 ownerQQ' };
    const st = getSocialV2State(targetKey);
    const op = ensureOwnerProactiveState(st);
    const idx = op.eventAlarms.findIndex((a) => a.id === alarmId);
    if (idx < 0) return { ok: false, error: '未找到对应闹钟' };
    const [removed] = op.eventAlarms.splice(idx, 1);
    const t = st.ownerAlarmTimers.get(alarmId);
    if (t) {
      clearTimeout(t);
      st.ownerAlarmTimers.delete(alarmId);
    }
    if (removed.kind === 'morning') op.wakeUpAt = 0;
    pushOwnerProactiveLog(st, `闹钟「${removed.title}」已结束（${reason}）`);
    saveSocialV2State();
    return { ok: true, removed };
  }

  function enterOwnerSleepModeV2(key, reason = '开启休眠', { alarmDelayMin = 0, targetTime = '', tier = 'low', title = '早安催醒' } = {}) {
    const targetKey = key || getOwnerPrivateSessionKey();
    if (!targetKey) return { ok: false, error: '未配置 ownerQQ' };
    const st = getSocialV2State(targetKey);
    const op = ensureOwnerProactiveState(st);
    const sched = getOwnerProactiveSchedule();
    clearOwnerProactiveTimerOnly(st);
    clearOwnerWakeUpTimer(st);
    for (const a of op.eventAlarms.filter((x) => x.kind === 'morning')) {
      const t = st.ownerAlarmTimers.get(a.id);
      if (t) { clearTimeout(t); st.ownerAlarmTimers.delete(a.id); }
    }
    op.eventAlarms = op.eventAlarms.filter((x) => x.kind !== 'morning');

    const sleepNow = Date.now();
    op.isSleeping = true;
    op.sleepEnteredAt = sleepNow;
    op.morningAlarmSent = false;
    op.tempActiveUntil = 0;
    op.pendingProactiveTurn = false;
    op.pendingProactiveCategory = '';
    op.pendingProactiveEventLabel = '';

    const delayMin = Number(alarmDelayMin) > 0 ? Number(alarmDelayMin) : Math.round(sched.sleepAlarmHours * 60);
    const created = createOwnerEventAlarmV2(targetKey, {
      kind: 'morning',
      tier: VALID_ALARM_TIERS.includes(tier) ? tier : 'low',
      title: title || '早安催醒',
      delayMin: targetTime ? 0 : delayMin,
      targetTime,
    });
    op.wakeUpAt = created?.alarm?.nextFireAt || 0;
    const wakeBj = op.wakeUpAt ? getBeijingTimeParts(op.wakeUpAt).hhmm : '--';
    pushOwnerProactiveLog(st, `${reason} -> 进入休眠模式 -> 早安催醒闹钟已定在 ${wakeBj}`);
    saveSocialV2State();
    return { ok: true, wakeUpAt: op.wakeUpAt, alarm: created?.alarm };
  }

  function cancelOwnerSleepModeV2(key, reason = '模型判断取消休眠') {
    const targetKey = key || getOwnerPrivateSessionKey();
    if (!targetKey) return { ok: false, error: '未配置 ownerQQ' };
    const st = getSocialV2State(targetKey);
    const op = ensureOwnerProactiveState(st);
    const wasSleeping = op.isSleeping === true;
    clearOwnerWakeUpTimer(st);
    for (const a of op.eventAlarms.filter((x) => x.kind === 'morning')) {
      const t = st.ownerAlarmTimers.get(a.id);
      if (t) { clearTimeout(t); st.ownerAlarmTimers.delete(a.id); }
    }
    op.eventAlarms = op.eventAlarms.filter((x) => x.kind !== 'morning');
    op.isSleeping = false;
    if (wasSleeping) op.lastWokeUpAt = Date.now();
    op.wakeUpAt = 0;
    op.morningAlarmSent = false;
    pushOwnerProactiveLog(st, `${reason} -> 已关闭休眠，恢复 6 时段作息循环`);
    scheduleOwnerProactiveV2(targetKey, { reschedule: true });
    saveSocialV2State();
    return { ok: true };
  }

  function wakeResetOwnerProactiveV2(key, reason = '手动解除休眠/重置状态') {
    const targetKey = key || getOwnerPrivateSessionKey();
    if (!targetKey) return { ok: false, error: '未配置 ownerQQ' };
    const st = getSocialV2State(targetKey);
    const op = ensureOwnerProactiveState(st);
    const wasSleeping = op.isSleeping === true;
    clearOwnerWakeUpTimer(st);
    clearOwnerProactiveTimerOnly(st);
    for (const a of op.eventAlarms.filter((x) => x.kind === 'morning')) {
      const t = st.ownerAlarmTimers.get(a.id);
      if (t) { clearTimeout(t); st.ownerAlarmTimers.delete(a.id); }
    }
    op.eventAlarms = op.eventAlarms.filter((x) => x.kind !== 'morning');
    op.isSleeping = false;
    if (wasSleeping) op.lastWokeUpAt = Date.now();
    op.wakeUpAt = 0;
    op.morningAlarmSent = false;
    op.unansweredProactiveCount = 0;
    op.consecutiveSilentCount = 0;
    op.pendingProactiveTurn = false;
    op.pendingProactiveCategory = '';
    op.pendingProactiveEventLabel = '';
    pushOwnerProactiveLog(st, `${reason} -> 恢复正常 6 时段作息循环`);
    scheduleOwnerProactiveV2(targetKey, { reschedule: true });
    saveSocialV2State();
    return { ok: true };
  }

  function adjustOwnerSlotByBotV2(key, { slotIndex, tier, name, reason = '' } = {}) {
    const targetKey = key || getOwnerPrivateSessionKey();
    if (!targetKey) return { ok: false, error: '未配置 ownerQQ' };
    const sched = getOwnerProactiveSchedule();
    if (!sched.allowBotAdjustSlots) {
      return { ok: false, error: '控制台已关闭「允许 Bot 自动调整作息权重」' };
    }
    const idx = Math.round(Number(slotIndex));
    if (!Number.isFinite(idx) || idx < 0 || idx >= sched.slots.length) {
      return { ok: false, error: `slotIndex 必须为 0 ~ ${sched.slots.length - 1}` };
    }
    if (!VALID_OWNER_PROACTIVE_TIERS.includes(tier)) {
      return { ok: false, error: 'tier 必须为 sleep / low / mid / high' };
    }
    const nextSlots = sched.slots.map((s, i) => (i === idx
      ? { ...s, tier, ...(name ? { name: String(name).trim().slice(0, 20) } : {}) }
      : { ...s }));
    if (!nextSlots.some((s) => s.tier !== 'sleep')) {
      return { ok: false, error: '不能将全部 6 个时段均设为休眠，请至少保留 1 个非休眠活跃时段' };
    }
    const nextSched = normalizeOwnerProactiveSchedule({ ...sched, slots: nextSlots });
    try {
      const configFile = path.join(rootDir, 'config.json');
      const file = readConfigObject(configFile);
      const fileV2 = (file.socialV2 && typeof file.socialV2 === 'object' && !Array.isArray(file.socialV2)) ? file.socialV2 : {};
      file.socialV2 = {
        ...fileV2,
        proactive: {
          ...(fileV2.proactive ?? cfg.socialV2?.proactive ?? {}),
          ownerSchedule: nextSched,
        },
      };
      atomicWriteJson(configFile, file);
    } catch (err) {
      log(`[ownerProactive] 写入 Bot 作息调整失败: ${err?.message ?? err}`);
    }
    if (!cfg.socialV2 || typeof cfg.socialV2 !== 'object') cfg.socialV2 = {};
    if (!cfg.socialV2.proactive || typeof cfg.socialV2.proactive !== 'object') cfg.socialV2.proactive = {};
    cfg.socialV2.proactive.ownerSchedule = nextSched;

    const st = getSocialV2State(targetKey);
    const op = ensureOwnerProactiveState(st);
    const slot = nextSched.slots[idx];
    const tierLabel = nextSched.tiers[tier]?.label || tier;
    const note = `Bot 将「${slot.name} (${slot.startHour}:00-${slot.endHour}:00)」调整为 ${tierLabel}${reason ? `（原因：${String(reason).slice(0, 60)}）` : ''}`;
    op.lastBotSlotAdjustNote = `[${getBeijingTimeParts(Date.now()).full}] ${note}`;
    pushOwnerProactiveLog(st, note);
    scheduleOwnerProactiveV2(targetKey, { reschedule: true });
    return { ok: true, slot, schedule: nextSched };
  }

  function clearOwnerProactiveLogsV2(key) {
    const targetKey = key || getOwnerPrivateSessionKey();
    if (!targetKey) return { ok: false, error: '未配置 ownerQQ' };
    const st = getSocialV2State(targetKey);
    const op = ensureOwnerProactiveState(st);
    op.logs = [];
    saveSocialV2State();
    return { ok: true };
  }

  function onOwnerRawSleepTagV2(key) {
    if (!isOwnerQqSessionKey(key)) return;
    enterOwnerSleepModeV2(key, '模型触发隐藏休眠标记 [SLEEP]');
  }

  function onOwnerPrivateIncomingV2(key, st, msgText) {
    const op = ensureOwnerProactiveState(st);
    const sched = getOwnerProactiveSchedule();
    const now = Date.now();
    op.lastChatTime = now;
    op.pendingProactiveTurn = false;
    op.pendingProactiveCategory = '';
    op.pendingProactiveEventLabel = '';
    const wasPausedByUnanswered = op.unansweredProactiveCount >= sched.maxUnanswered;
    op.unansweredProactiveCount = 0;
    op.consecutiveSilentCount = 0;

    if (containsGoodnightKeyword(msgText, sched.goodnightKeywords)) {
      op.ownerGoodnightAt = now;
    }

    const respondedAlarms = op.eventAlarms.filter((a) => a.status === 'active' && (a.nagCount || 0) > 0);
    for (const a of respondedAlarms) {
      cancelOwnerEventAlarmV2(key, a.id, '主人已回复，自动结束追催');
    }

    let needReschedule = false;
    if (op.morningAlarmSent) {
      op.isSleeping = false;
      op.lastWokeUpAt = now;
      op.wakeUpAt = 0;
      op.morningAlarmSent = false;
      pushOwnerProactiveLog(st, '早安提醒后主人已回复 -> 确认醒来，进入起床醒神过渡并恢复 6 时段作息循环');
      needReschedule = true;
    } else if (wasPausedByUnanswered) {
      pushOwnerProactiveLog(st, '主人主动回复 -> 解除读空气暂停，恢复主动搭话');
      needReschedule = true;
    }

    const resolved = resolveOwnerProactiveSlot(sched, now);
    if (resolved.tierKey === 'sleep' && !op.isSleeping) {
      const unlockMs = Math.max(30 * 60 * 1000, Math.round(sched.daytimeUnlockHours * 3600 * 1000));
      const wasTemp = op.tempActiveUntil > now;
      op.tempActiveUntil = now + unlockMs;
      const tierLabel = sched.tiers[sched.daytimeUnlockTier]?.label || '中档';
      if (!wasTemp) {
        pushOwnerProactiveLog(st, `休眠时段检测到主人开口 -> 开启 ${sched.daytimeUnlockHours} 小时临时活跃模式（${tierLabel}）`);
        needReschedule = true;
      }
    }

    if (proactiveTargetEnabled(key) && (needReschedule || st.proactiveTimer)) {
      // 每次主人开口互动后顺延重置主动搭话计时器，避免旧定时器在刚聊完几分钟后立即到点触发
      scheduleOwnerProactiveV2(key, { reschedule: true, silent: !needReschedule });
    }
  }

  function onOwnerPrivateSentV2(key, st, sentList) {
    const op = ensureOwnerProactiveState(st);
    const sched = getOwnerProactiveSchedule();
    const now = Date.now();
    op.lastChatTime = now;
    const joined = (Array.isArray(sentList) ? sentList : []).map((x) => String(x ?? '')).join('\n');

    const hasSleepTag = /\[sleep\]/i.test(joined);
    const aiSaidGoodnight = containsGoodnightKeyword(joined, sched.goodnightKeywords);
    const ownerRecentlyGoodnight = op.ownerGoodnightAt > 0 && (now - op.ownerGoodnightAt) <= 20 * 60 * 1000;
    if (!op.isSleeping && (hasSleepTag || (aiSaidGoodnight && ownerRecentlyGoodnight))) {
      op.ownerGoodnightAt = 0;
      enterOwnerSleepModeV2(key, hasSleepTag ? '模型触发休眠标记' : '检测到互道晚安');
      return;
    }

    if (op.pendingProactiveTurn) {
      op.pendingProactiveTurn = false;
      op.consecutiveSilentCount = 0;
      op.unansweredProactiveCount += 1;
      const tierLabel = op.pendingProactiveTierLabel || '当前档位';
      const evtCat = String(op.pendingProactiveCategory || '').trim();
      const evtLabel = String(op.pendingProactiveEventLabel || '').trim();
      op.pendingProactiveTierLabel = '';
      op.pendingProactiveCategory = '';
      op.pendingProactiveEventLabel = '';
      if (evtCat) {
        op.lastProactiveCategory = evtCat;
        if (!Array.isArray(op.recentProactiveEvents)) op.recentProactiveEvents = [];
        op.recentProactiveEvents.push({
          category: evtCat,
          label: evtLabel || evtCat,
          summary: joined.replace(/\s+/g, ' ').trim().slice(0, 80),
          ts: now,
        });
        if (op.recentProactiveEvents.length > 8) {
          op.recentProactiveEvents.splice(0, op.recentProactiveEvents.length - 8);
        }
      }
      const evtTag = evtLabel ? ` [${evtLabel}]` : '';
      pushOwnerProactiveLog(st, `${tierLabel}${evtTag} -> 模型决定主动搭话并已发送（连续未回复 ${op.unansweredProactiveCount}/${sched.maxUnanswered}）`);
      if (op.unansweredProactiveCount >= sched.maxUnanswered) {
        clearOwnerProactiveTimerOnly(st);
        pushOwnerProactiveLog(st, `连续 ${op.unansweredProactiveCount} 条主动消息未获回复 -> 读空气自动暂停，等待主人主动开口`);
        return;
      }
    }
    if (proactiveTargetEnabled(key) && st.proactiveTimer) {
      scheduleOwnerProactiveV2(key, { reschedule: true, silent: true });
    }
  }

  function onOwnerProactiveTurnEndedV2(key, turnReplied) {
    if (!isOwnerQqSessionKey(key)) return;
    const st = socialV2.conversations.get(key);
    if (!st?.ownerProactive) return;
    const op = st.ownerProactive;
    op.forceTestWake = false;
    if (op.pendingProactiveTurn) {
      const tierLabel = op.pendingProactiveTierLabel || '当前档位';
      const evtLabel = String(op.pendingProactiveEventLabel || '').trim();
      op.pendingProactiveTurn = false;
      op.pendingProactiveTierLabel = '';
      op.pendingProactiveCategory = '';
      op.pendingProactiveEventLabel = '';
      if (!turnReplied) {
        op.consecutiveSilentCount = (op.consecutiveSilentCount || 0) + 1;
        const evtTag = evtLabel ? ` [${evtLabel}]` : '';
        pushOwnerProactiveLog(st, `${tierLabel}${evtTag} -> 模型思考后决定保持沉默（连续沉默 ${op.consecutiveSilentCount} 次，自动退避拉长下次检查间隔）`);
        scheduleOwnerProactiveV2(key, { reschedule: true, silent: true });
      }
    }
    if (op.pendingAlarmId) {
      op.pendingAlarmId = '';
    }
  }

  function computeOwnerProactiveEffectiveState(st, sched, now = Date.now()) {
    const op = ensureOwnerProactiveState(st);
    const resolved = resolveOwnerProactiveSlot(sched, now);
    const isTempActive = resolved.tierKey === 'sleep' && op.tempActiveUntil > now;
    const effectiveTierKey = isTempActive ? sched.daytimeUnlockTier : resolved.tierKey;
    const effectiveTierCfg = sched.tiers[effectiveTierKey] || sched.tiers.mid;
    const lastChat = Math.max(Number(op.lastChatTime) || 0, Number(st.lastIncomingAt) || 0, Number(st.lastAiReplyAt) || 0);
    const cooldownUntil = lastChat > 0 ? lastChat + sched.cooldownMs : 0;
    let statusMode = 'active';
    if (cfg.socialV2?.proactive?.ownerPrivateEnabled !== true) statusMode = 'disabled';
    else if (op.isSleeping) statusMode = 'sleeping';
    else if (op.unansweredProactiveCount >= sched.maxUnanswered) statusMode = 'paused_unanswered';
    else if (isTempActive) statusMode = 'temp_active';
    else if (resolved.tierKey === 'sleep') statusMode = 'slot_sleep';
    return {
      op,
      resolved,
      isTempActive,
      effectiveTierKey,
      effectiveTierCfg,
      lastChat,
      cooldownUntil,
      statusMode,
    };
  }

  function triggerOwnerStartupProactiveCheckV2(source = 'startup') {
    if (ownerStartupCheckDone) return;
    if (!getDshReady() || getCurrentMode() !== 'reserved2' || socialV2.paused || cfg.socialV2?.enabled === false) return;
    if (!isOnebotOnline()) return;
    const targetKey = getOwnerPrivateSessionKey();
    if (!targetKey || !proactiveTargetEnabled(targetKey)) return;

    ownerStartupCheckDone = true;
    const timer = setTimeout(() => {
      if (!proactiveTargetEnabled(targetKey) || socialV2.paused || getCurrentMode() !== 'reserved2') return;
      if (!isOnebotOnline()) return;
      const st = getSocialV2State(targetKey);
      const sched = getOwnerProactiveSchedule();
      const now = Date.now();
      const info = computeOwnerProactiveEffectiveState(st, sched, now);
      const { op, resolved, isTempActive, effectiveTierKey, effectiveTierCfg, lastChat, cooldownUntil } = info;
      const periodLabel = isTempActive
        ? `${resolved.slot.name}·临时活跃(${effectiveTierCfg.label})`
        : `${resolved.slot.name}·${effectiveTierCfg.label}`;

      if (typeof isDesktopPetFocusMode === 'function' && isDesktopPetFocusMode()) {
        pushOwnerProactiveLog(st, `启动连上 QQ（${periodLabel}）-> 桌宠专注免打扰 (focusMode) 开启中，暂不打扰`);
        return;
      }
      if (op.isSleeping || effectiveTierKey === 'sleep') {
        pushOwnerProactiveLog(st, `启动连上 QQ（${periodLabel}）-> 当前处于休眠时段/晚安休眠中，暂不打扰`);
        return;
      }
      if (op.unansweredProactiveCount >= sched.maxUnanswered) {
        pushOwnerProactiveLog(st, `启动连上 QQ（${periodLabel}）-> 读空气暂停中（连续 ${op.unansweredProactiveCount} 条未回），等待主人先开口`);
        return;
      }
      const minBootQuietMs = Math.max(Number(sched.cooldownMs) || 0, Number(effectiveTierCfg?.minMs) || (75 * 60 * 1000));
      const bootQuietUntil = Math.max(cooldownUntil, lastChat > 0 ? (lastChat + minBootQuietMs) : 0);
      if (bootQuietUntil > now) {
        const remainMin = Math.max(1, Math.ceil((bootQuietUntil - now) / 60000));
        pushOwnerProactiveLog(st, `启动连上 QQ（${periodLabel}）-> 距上次互动未满当前档位静默期（剩约 ${remainMin} 分钟），按正常排期等待不立即打扰`);
        return;
      }
      if (isConversationBusyV2(targetKey, st)) {
        pushOwnerProactiveLog(st, `启动连上 QQ（${periodLabel}）-> 当前对话繁忙，跳过本次启动检查`);
        return;
      }

      pushOwnerProactiveLog(st, `启动连上 QQ（${periodLabel}）-> 结合当前时段与上次聊天时间，唤醒模型思考一次是否主动联系`);
      ensureWakeableV2(st, { key: targetKey });
      op.pendingProactiveTurn = true;
      op.pendingProactiveTierLabel = `启动检查(${periodLabel})`;
      void sendWakePromptV2(targetKey, 'proactiveCheck').catch((error) => {
        op.pendingProactiveTurn = false;
        op.pendingProactiveTierLabel = '';
        log(`[ownerProactive] 启动主动思考唤醒异常 (${source}):`, error?.message ?? error);
      });
    }, 3000);
    timer.unref?.();
  }

  function runOwnerProactiveCheckNowV2(key, { force = false, ignoreCooldown = false } = {}) {
    const targetKey = key || getOwnerPrivateSessionKey();
    if (!targetKey) return { ok: false, error: '未配置 ownerQQ' };
    const st = getSocialV2State(targetKey);
    const sched = getOwnerProactiveSchedule();
    const now = Date.now();
    const info = computeOwnerProactiveEffectiveState(st, sched, now);
    const { op, resolved, isTempActive, effectiveTierKey, effectiveTierCfg, cooldownUntil } = info;
    const tierName = isTempActive ? `临时活跃(${effectiveTierCfg.label})` : `${effectiveTierCfg.label}时段`;

    if (!force) {
      if (!proactiveTargetEnabled(targetKey)) return { ok: false, skipped: true, reason: '管理员私聊主动搭话未开启' };
      if (typeof isDesktopPetFocusMode === 'function' && isDesktopPetFocusMode()) {
        pushOwnerProactiveLog(st, `${tierName} -> 桌宠专注免打扰 (focusMode) 开启中，跳过主动搭话`);
        scheduleOwnerProactiveV2(targetKey, { reschedule: true });
        return { ok: true, triggered: false, reason: '桌宠专注免打扰中' };
      }
      if (op.isSleeping) return { ok: true, triggered: false, reason: '晚安休眠中' };
      if (op.unansweredProactiveCount >= sched.maxUnanswered) {
        pushOwnerProactiveLog(st, `${tierName} -> 读空气暂停中（连续 ${op.unansweredProactiveCount} 条未回复）`);
        return { ok: true, triggered: false, reason: '读空气暂停中' };
      }
      if (effectiveTierKey === 'sleep') {
        pushOwnerProactiveLog(st, `${resolved.slot.name}（休眠）-> 跳过唤醒`);
        scheduleOwnerProactiveV2(targetKey, { reschedule: true });
        return { ok: true, triggered: false, reason: '当前为休眠时段' };
      }
      if (!ignoreCooldown && cooldownUntil > now) {
        const remainMin = Math.max(1, Math.ceil((cooldownUntil - now) / 60000));
        pushOwnerProactiveLog(st, `${tierName} -> 距上次聊天未满冷却期，${remainMin} 分钟后再检查`);
        scheduleOwnerProactiveV2(targetKey, { reschedule: true });
        return { ok: true, triggered: false, reason: `冷却期剩余约 ${remainMin} 分钟` };
      }
      if (isConversationBusyV2(targetKey, st)) {
        pushOwnerProactiveLog(st, `${tierName} -> 当前对话正在处理中，顺延至下一轮`);
        scheduleOwnerProactiveV2(targetKey, { reschedule: true });
        return { ok: true, triggered: false, reason: '对话繁忙' };
      }
      pushOwnerProactiveLog(st, `${tierName} -> 到达检查时间，唤醒模型自主思考是否搭话`);
    } else {
      op.forceTestWake = true;
      pushOwnerProactiveLog(st, `${tierName} -> 手动立即唤醒模型思考是否搭话`);
    }

    ensureWakeableV2(st, { key: targetKey });
    op.pendingProactiveTurn = true;
    op.pendingProactiveTierLabel = tierName;
    void sendWakePromptV2(targetKey, 'proactiveCheck').catch((error) => {
      op.forceTestWake = false;
      op.pendingProactiveTurn = false;
      op.pendingProactiveTierLabel = '';
      log(`[ownerProactive] proactive 唤醒异常 ${targetKey}:`, error?.message ?? error);
    });
    scheduleOwnerProactiveV2(targetKey, { reschedule: true, silent: true });
    return { ok: true, triggered: true };
  }

  function scheduleOwnerProactiveV2(key, { reschedule = false, silent = false } = {}) {
    const targetKey = key || getOwnerPrivateSessionKey();
    if (!targetKey) return 0;
    const st = getSocialV2State(targetKey);
    const op = ensureOwnerProactiveState(st);
    if (!proactiveTargetEnabled(targetKey) || cfg.socialV2?.enabled === false) {
      clearOwnerProactiveTimerOnly(st);
      clearOwnerWakeUpTimer(st);
      clearOwnerAlarmTimers(st);
      return 0;
    }
    if (socialV2.paused || getCurrentMode() !== 'reserved2') return 0;
    syncOwnerEventAlarmsV2(targetKey);

    if (st.proactiveTimer && !reschedule) return Math.max(0, (op.proactiveNextAt || 0) - Date.now());
    clearOwnerProactiveTimerOnly(st);

    const sched = getOwnerProactiveSchedule();
    const now = Date.now();
    if (op.isSleeping || op.unansweredProactiveCount >= sched.maxUnanswered) {
      return 0;
    }

    const info = computeOwnerProactiveEffectiveState(st, sched, now);
    let delay = 0;
    if (info.effectiveTierKey === 'sleep') {
      const wakeTs = computeNextNonSleepStartAt(sched, now);
      delay = Math.max(60 * 1000, wakeTs - now);
      op.proactiveNextAt = now + delay;
      st.proactiveTimer = setTimeout(() => {
        st.proactiveTimer = null;
        op.proactiveNextAt = 0;
        if (!proactiveTargetEnabled(targetKey)) return;
        scheduleOwnerProactiveV2(targetKey, { reschedule: true });
      }, Math.min(delay, 2147483647));
      st.proactiveTimer.unref?.();
      if (!silent) {
        const wakeBj = getBeijingTimeParts(op.proactiveNextAt);
        pushOwnerProactiveLog(st, `${info.resolved.slot.name}（休眠）-> 暂不唤醒，将于 ${wakeBj.hhmm} 恢复作息循环`);
      }
      saveSocialV2State();
      return delay;
    }

    const minMs = Math.max(60 * 1000, Number(info.effectiveTierCfg.minMs) || 75 * 60 * 1000);
    const maxMs = Math.max(minMs, Number(info.effectiveTierCfg.maxMs) || minMs);
    delay = Math.floor(minMs + Math.random() * (maxMs - minMs));
    if ((op.consecutiveSilentCount || 0) >= 1) {
      const mult = Math.min(3.5, 1 + 0.5 * op.consecutiveSilentCount);
      delay = Math.min(6 * 3600 * 1000, Math.round(delay * mult));
    }
    if (info.cooldownUntil > now + delay) {
      delay = (info.cooldownUntil - now) + 5000;
    }
    op.proactiveNextAt = now + delay;
    st.proactiveTimer = setTimeout(() => {
      st.proactiveTimer = null;
      op.proactiveNextAt = 0;
      if (!proactiveTargetEnabled(targetKey)) return;
      runOwnerProactiveCheckNowV2(targetKey);
    }, Math.min(delay, 2147483647));
    st.proactiveTimer.unref?.();
    if (!silent) {
      const nextMin = Math.max(1, Math.round(delay / 60000));
      const nextBj = getBeijingTimeParts(op.proactiveNextAt);
      const tierLabel = info.isTempActive ? `临时活跃(${info.effectiveTierCfg.label})` : `${info.effectiveTierCfg.label}时段`;
      pushOwnerProactiveLog(st, `${tierLabel} -> 已安排下次唤醒思考：约 ${nextMin} 分钟后（${nextBj.hhmm}）`);
    }
    saveSocialV2State();
    return delay;
  }

  function getOwnerProactiveStatusV2() {
    const key = getOwnerPrivateSessionKey();
    const sched = getOwnerProactiveSchedule();
    const now = Date.now();
    const bj = getBeijingTimeParts(now);
    if (!key) {
      return {
        ok: true,
        configured: false,
        enabled: cfg.socialV2?.proactive?.ownerPrivateEnabled === true,
        ownerQQ: '',
        sessionKey: '',
        nowTs: now,
        nowBj: bj.full,
        schedule: sched,
        eventAlarms: [],
        logs: [],
      };
    }
    const st = getSocialV2State(key);
    const info = computeOwnerProactiveEffectiveState(st, sched, now);
    const activeAlarms = (info.op.eventAlarms || []).filter((a) => a.status === 'active');
    const circCtx = {
      sleepWindow: deriveOwnerSleepWindow(sched),
      isSleeping: info.op.isSleeping === true,
      lastWokeUpAt: Number(info.op.lastWokeUpAt) || 0,
    };
    const circadian = resolveCircadianPhase(now, circCtx);
    const companionSnapshot = typeof getCompanionSnapshot === 'function'
      ? getCompanionSnapshot(now, circCtx)
      : null;
    const dailyScheduleSlot = typeof getDailyScheduleSlot === 'function'
      ? getDailyScheduleSlot(now)
      : null;
    const nextCandidateEvent = classifyOwnerProactiveEvent({
      nowTs: now,
      schedule: sched,
      op: info.op,
      lastChatTime: info.lastChat,
      lastOwnerAt: Number(st.lastIncomingAt) || 0,
      recentMessages: st.recentMessages,
      circadian,
      companionSnapshot,
      dailyScheduleSlot,
    });
    return {
      ok: true,
      configured: true,
      enabled: cfg.socialV2?.proactive?.ownerPrivateEnabled === true,
      ownerQQ: String(cfg.ownerQQ || ''),
      sessionKey: key,
      nowTs: now,
      nowBj: bj.full,
      statusMode: info.statusMode,
      currentSlotIndex: info.resolved.slotIndex,
      currentSlot: info.resolved.slot,
      currentTierKey: info.resolved.tierKey,
      effectiveTierKey: info.effectiveTierKey,
      effectiveTierLabel: info.effectiveTierCfg.label,
      isTempActive: info.isTempActive,
      nextCheckAt: info.op.proactiveNextAt || 0,
      lastChatTime: info.lastChat,
      lastOwnerAt: Number(st.lastIncomingAt) || 0,
      lastAiAt: Number(st.lastAiReplyAt) || 0,
      cooldownUntil: info.cooldownUntil,
      isSleeping: info.op.isSleeping === true,
      sleepEnteredAt: Number(info.op.sleepEnteredAt) || 0,
      lastWokeUpAt: Number(info.op.lastWokeUpAt) || 0,
      circadian,
      lastProactiveCategory: info.op.lastProactiveCategory || '',
      recentProactiveEvents: Array.isArray(info.op.recentProactiveEvents) ? info.op.recentProactiveEvents.slice(-8) : [],
      nextCandidateEvent: {
        category: nextCandidateEvent.category,
        label: nextCandidateEvent.label,
        summary: nextCandidateEvent.summary,
        recommendSilence: nextCandidateEvent.recommendSilence,
      },
      wakeUpAt: info.op.wakeUpAt || 0,
      morningAlarmSent: info.op.morningAlarmSent === true,
      tempActiveUntil: info.op.tempActiveUntil || 0,
      unansweredProactiveCount: info.op.unansweredProactiveCount || 0,
      consecutiveSilentCount: info.op.consecutiveSilentCount || 0,
      maxUnanswered: sched.maxUnanswered,
      lastBotSlotAdjustNote: info.op.lastBotSlotAdjustNote || '',
      coverage: validateOwnerScheduleCoverage(sched.slots),
      eventAlarms: activeAlarms,
      schedule: sched,
      logs: Array.isArray(info.op.logs) ? info.op.logs.slice(-60).reverse() : [],
    };
  }

  function scheduleProactiveCheckV2(key) {
    if (isOwnerQqSessionKey(key)) {
      scheduleOwnerProactiveV2(key);
      return;
    }
    if (!proactiveTargetEnabled(key) || cfg.socialV2?.enabled === false) return;
    if (socialV2.paused || getCurrentMode() !== 'reserved2') return;
    const st = getSocialV2State(key);
    if (st.notInGroup || st.proactiveTimer) return;
    const p = cfg.socialV2?.proactive ?? {};
    const min = boundedTimerDelay(Number(p.checkIntervalMinMs) || 1800000, 1800000, 60000);
    const max = boundedTimerDelay(Number(p.checkIntervalMaxMs) || 5400000, 5400000, min);
    const delay = boundedTimerDelay(Math.floor(min + Math.random() * (max - min)), min, 60000);
    st.proactiveTimer = setTimeout(() => {
      st.proactiveTimer = null;
      if (!proactiveTargetEnabled(key)) return;
      const isGrpKey = typeof isGroupSessionKey === 'function'
        ? isGroupSessionKey(key)
        : /^(?:(?:qq|wechat):)?group:/.test(String(key));
      if (isGrpKey && typeof isInNightQuietHours === 'function' && isInNightQuietHours(Date.now(), cfg.socialV2?.smartChime)) {
        scheduleProactiveCheckV2(key);
        return;
      }
      ensureWakeableV2(st, { key });
      const idleThreshold = Number(p.idleThresholdMs) || 15 * 60 * 1000;
      const idle = Date.now() - (st.lastIncomingAt || 0);
      const probBase = Number(p.probability);
      let prob = Math.min(1, Math.max(0, Number.isFinite(probBase) ? probBase : 0.4));
      const pendingThoughts = Array.isArray(st.pendingThoughts)
        ? st.pendingThoughts.filter((t) => t && (!t.expiresAt || Date.now() < Number(t.expiresAt))).length
        : 0;
      if (pendingThoughts > 0) prob = Math.min(1, prob * 1.4);
      if (st.lastAiReplyAt && Date.now() - Number(st.lastAiReplyAt) < 30 * 60 * 1000) prob *= 0.5;
      const hour = new Date().getHours();
      if (hour >= 23 || hour < 8) prob *= 0.3;
      const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
      const aiCount = recent.filter((m) => m && m.isSelf && Date.now() - Number(m.time || 0) < 60 * 60 * 1000).length;
      if (aiCount >= 5) prob *= 0.3;
      if (idle >= idleThreshold && Math.random() < prob && !isConversationBusyV2(key, st)) {
        void sendWakePromptV2(key, 'proactiveCheck').catch((error) => log(`[reserved2] proactive 唤醒异常 ${key}:`, error?.message ?? error));
      }
      scheduleProactiveCheckV2(key);
    }, delay);
    st.proactiveTimer.unref?.();
    log(`[reserved2] 已安排主动机会检查 ${key}，约 ${Math.round(delay / 60000)}min 后`);
  }

  return {
    getOwnerProactiveSchedule,
    ensureOwnerProactiveState,
    pushOwnerProactiveLog,
    clearOwnerWakeUpTimer,
    clearOwnerAlarmTimers,
    clearOwnerProactiveTimerOnly,
    getOwnerPrivateSessionKey,
    parseBeijingTargetTime,
    scheduleSingleOwnerAlarmTimerV2,
    syncOwnerEventAlarmsV2,
    fireOwnerEventAlarmNowV2,
    createOwnerEventAlarmV2,
    cancelOwnerEventAlarmV2,
    enterOwnerSleepModeV2,
    cancelOwnerSleepModeV2,
    wakeResetOwnerProactiveV2,
    adjustOwnerSlotByBotV2,
    clearOwnerProactiveLogsV2,
    onOwnerRawSleepTagV2,
    onOwnerPrivateIncomingV2,
    onOwnerPrivateSentV2,
    onOwnerProactiveTurnEndedV2,
    computeOwnerProactiveEffectiveState,
    triggerOwnerStartupProactiveCheckV2,
    runOwnerProactiveCheckNowV2,
    scheduleOwnerProactiveV2,
    getOwnerProactiveStatusV2,
    scheduleProactiveCheckV2,
  };
}
