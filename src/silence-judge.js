/**
 * 沉默轮旁路判官 (src/silence-judge.js)
 *
 * 作用：
 *   当群聊里一条**非直接点名**消息命中随机概率或泛关键词时，不直接拉起主对话（动辄消耗 1.5w~3w tokens 上下文），
 *   先在网关层以极低延迟零成本判断「这条消息有没有搭话价值」：
 *   - off   ：关闭旁路判官（保持原唤醒流程）；
 *   - shadow：影子模式（仅统计命中率与可省流量，不实际拦截，安全观察期推荐）；
 *   - active：正式省流拦截模式（score < threshold 时直接 0 Token 静默跳过）。
 *
 * 铁律：凡私聊、`@`、引用猫猫、叫名字、拍一拍等直接点名唤醒，100% 旁路直放，永不误拦。
 */

export const DEFAULT_SILENCE_JUDGE_CONFIG = Object.freeze({
  mode: 'shadow', // 'off' | 'shadow' | 'active'
  threshold: 0.45,
  judgeDriver: 'hybrid', // 'hybrid' (0-Token 规则初筛 + 灰区小模型精判) | 'llm-all' (全量软触发直交小模型) | 'rule-only' (纯 0-Token 规则)
});

export function normalizeSilenceJudgeConfig(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const mode = ['off', 'shadow', 'active'].includes(src.mode) ? src.mode : DEFAULT_SILENCE_JUDGE_CONFIG.mode;
  const rawTh = Number(src.threshold);
  const threshold = Number.isFinite(rawTh) ? Math.min(0.95, Math.max(0.1, Number(rawTh.toFixed(2)))) : DEFAULT_SILENCE_JUDGE_CONFIG.threshold;
  const judgeDriver = ['hybrid', 'llm-all', 'rule-only'].includes(src.judgeDriver)
    ? src.judgeDriver
    : DEFAULT_SILENCE_JUDGE_CONFIG.judgeDriver;
  return { mode, threshold, judgeDriver };
}

const NOISE_ONLY_RE = /^(?:[哈啊哦嗯哼啧呃额呵嘿嘻呀哇草艹卧槽牛批nb6？?！!。.、,~～]+|\[(?:表情|动画表情|图片|语音|视频)[^\]]*\]|\d{1,6}|[a-zA-Z]{1,3}|[+＋]1|确实|好耶|收到|行吧|可以|懂了|乐|典|绷|急|寄|笑死|哈哈+|[123456]+)$/i;
const ENGAGING_TOPIC_RE = /[?？吗呢啥怎么为啥为什么谁哪推荐看看试试帮觉得意思好不好]/;

export function createSilenceJudge(initialConfig = DEFAULT_SILENCE_JUDGE_CONFIG) {
  let config = normalizeSilenceJudgeConfig(initialConfig);
  const stats = {
    totalEvaluated: 0,
    directBypassed: 0,
    wouldSkip: 0,
    actuallyBlocked: 0,
    passed: 0,
    estimatedSavedTokens: 0,
    llmEvaluated: 0,
    llmOverrides: 0,
    llmFallbacks: 0,
    recentDecisions: [], // 最近 20 条判定轨迹，供控制台抽检
  };

  function pushTrace(entry) {
    stats.recentDecisions.push(entry);
    if (stats.recentDecisions.length > 20) stats.recentDecisions.shift();
  }

  function getConfig() {
    return { ...config };
  }

  function updateConfig(next = {}) {
    config = normalizeSilenceJudgeConfig({ ...config, ...(next || {}) });
    return getConfig();
  }

  function evaluate({
    key = '',
    reason = '',
    text = '',
    recentMessages = [],
    isDirect = false,
    nowMs = Date.now(),
  } = {}) {
    const cleanText = String(text ?? '').trim();
    const isPrivate = /^(?:(?:qq|wechat):)?private:/i.test(String(key || ''));

    // 直接点名唤醒、私聊与判官关闭时永远直通
    if (isDirect || isPrivate || config.mode === 'off') {
      stats.directBypassed += 1;
      return {
        speak: true,
        blocked: false,
        bypassed: true,
        wouldSkip: false,
        score: 1,
        reason: config.mode === 'off' ? 'judge_off' : 'direct_wake',
      };
    }

    stats.totalEvaluated += 1;

    // 4 维度轻量打分（满分 1.0）
    let score = 0.28;
    const reasons = [];

    // 1. 纯水词 / 单数字 / 复读短叹词直接大幅扣分
    if (!cleanText || NOISE_ONLY_RE.test(cleanText)) {
      score -= 0.25;
      reasons.push('纯水短句/感叹词');
    } else if (cleanText.length >= 16) {
      score += 0.28;
      reasons.push('信息量充足');
    } else if (cleanText.length >= 8) {
      score += 0.14;
      reasons.push('中等长度');
    }

    // 2. 含问号/求助/讨论意图的句子加分
    if (ENGAGING_TOPIC_RE.test(cleanText)) {
      score += 0.22;
      reasons.push('包含讨论/提问信号');
    }

    // 3. 对话连贯流检测：猫猫最近 3 分钟内发过言，则更像接着跟猫聊
    const recentSelf = (Array.isArray(recentMessages) ? recentMessages : [])
      .some((m) => m && m.isSelf && (nowMs - Number(m.time || 0)) < 3 * 60 * 1000);
    if (recentSelf) {
      score += 0.25;
      reasons.push('处于猫猫近期对话流');
    }

    // 4. 关键词触发比纯随机概率权重更高
    if (String(reason).startsWith('keyword:')) {
      score += 0.12;
      reasons.push('命中关键词');
    }

    const boundedScore = Math.max(0, Math.min(1, Number(score.toFixed(2))));
    const shouldSkip = boundedScore < config.threshold;
    const blocked = config.mode === 'active' && shouldSkip;

    if (shouldSkip) stats.wouldSkip += 1;
    else stats.passed += 1;

    if (blocked) {
      stats.actuallyBlocked += 1;
      stats.estimatedSavedTokens += 18000;
    }

    const summaryReason = reasons.join(' + ') || '常规评估';
    pushTrace({
      ts: nowMs,
      key,
      trigger: reason,
      text: cleanText.slice(0, 36),
      score: boundedScore,
      verdict: blocked ? 'blocked' : (shouldSkip ? 'shadow_skip' : 'pass'),
      reason: summaryReason,
    });

    return {
      speak: !blocked,
      blocked,
      bypassed: false,
      wouldSkip: shouldSkip,
      score: boundedScore,
      reason: summaryReason,
    };
  }

  /**
   * 异步增强评估：先过纯规则初筛，仅当分数落入灰区 [0.20, 0.68] 且传入 llmJudge 时触发轻量模型二审，
   * 异常或低置信度（< 0.6）时无感回退纯规则结论。
   */
  async function evaluateAsync({
    key = '',
    reason = '',
    text = '',
    recentMessages = [],
    isDirect = false,
    nowMs = Date.now(),
    llmJudge = null,
    backgroundShadow = false,
  } = {}) {
    const base = evaluate({ key, reason, text, recentMessages, isDirect, nowMs });
    if (base.bypassed || config.judgeDriver === 'rule-only' || typeof llmJudge !== 'function') {
      return base;
    }
    if (config.judgeDriver !== 'llm-all' && (base.score < 0.20 || base.score > 0.68)) {
      return base;
    }

    const mode = config.mode;
    const traces = stats.recentDecisions;
    const trace = traces.at(-1);
    const review = reviewWithLlm({ base, key, text, recentMessages, llmJudge, mode, traces, trace });
    if (backgroundShadow && mode === 'shadow') return base;
    return review;
  }

  async function reviewWithLlm({ base, key, text, recentMessages, llmJudge, mode, traces, trace }) {
    stats.llmEvaluated += 1;
    try {
      const llmRes = await llmJudge({ key, text, recentMessages });
      if (stats.recentDecisions !== traces) return base; // 已清空统计，丢弃迟到结果
      const conf = Number(llmRes?.confidence);
      if (!llmRes || typeof llmRes.speak !== 'boolean' || (Number.isFinite(conf) && conf < 0.6)) {
        stats.llmFallbacks += 1;
        return { ...base, llmFallback: true };
      }

      const nextWouldSkip = !llmRes.speak;
      const nextBlocked = mode === 'active' && nextWouldSkip;
      const changedDirection = nextWouldSkip !== base.wouldSkip;
      if (changedDirection) {
        stats.llmOverrides += 1;
        if (base.wouldSkip) stats.wouldSkip = Math.max(0, stats.wouldSkip - 1);
        else stats.passed = Math.max(0, stats.passed - 1);
        if (nextWouldSkip) stats.wouldSkip += 1;
        else stats.passed += 1;

        if (base.blocked && !nextBlocked) {
          stats.actuallyBlocked = Math.max(0, stats.actuallyBlocked - 1);
          stats.estimatedSavedTokens = Math.max(0, stats.estimatedSavedTokens - 18000);
        } else if (!base.blocked && nextBlocked) {
          stats.actuallyBlocked += 1;
          stats.estimatedSavedTokens += 18000;
        }
      }

      const finalReason = `${base.reason} -> LLM:${llmRes.reason || (llmRes.speak ? '建议接话' : '建议略过')}`;
      if (trace) {
        trace.verdict = nextBlocked ? 'blocked' : (nextWouldSkip ? 'shadow_skip' : 'pass');
        trace.reason = finalReason;
      }

      return {
        speak: !nextBlocked,
        blocked: nextBlocked,
        bypassed: false,
        wouldSkip: nextWouldSkip,
        score: base.score,
        reason: finalReason,
        llmUsed: true,
        llmOverride: changedDirection,
      };
    } catch {
      if (stats.recentDecisions === traces) stats.llmFallbacks += 1;
      return { ...base, llmFallback: true };
    }
  }

  function getStats() {
    const evalCnt = stats.totalEvaluated || 0;
    return {
      mode: config.mode,
      threshold: config.threshold,
      judgeDriver: config.judgeDriver,
      totalEvaluated: evalCnt,
      directBypassed: stats.directBypassed,
      wouldSkip: stats.wouldSkip,
      actuallyBlocked: stats.actuallyBlocked,
      passed: stats.passed,
      skipRatePct: evalCnt > 0 ? Math.round((stats.wouldSkip / evalCnt) * 100) : 0,
      estimatedSavedTokens: stats.estimatedSavedTokens,
      llmEvaluated: stats.llmEvaluated,
      llmOverrides: stats.llmOverrides,
      llmFallbacks: stats.llmFallbacks,
      recentDecisions: [...stats.recentDecisions].reverse(),
    };
  }

  function resetStats() {
    stats.totalEvaluated = 0;
    stats.directBypassed = 0;
    stats.wouldSkip = 0;
    stats.actuallyBlocked = 0;
    stats.passed = 0;
    stats.estimatedSavedTokens = 0;
    stats.llmEvaluated = 0;
    stats.llmOverrides = 0;
    stats.llmFallbacks = 0;
    stats.recentDecisions = [];
  }

  return {
    getConfig,
    updateConfig,
    evaluate,
    evaluateAsync,
    getStats,
    resetStats,
  };
}
