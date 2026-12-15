// DeepSeek 官方价目表与峰谷分时判定（桥接侧自行维护）。
//
// 为什么放在桥接里：DSH 自身不做任何货币换算（`dsh-llm-pi-ai` 明写 "no consumer reports
// spend"），provider 只回 token 数。所以「花多少钱」必须由消费方用价目表算。
//
// 口径（与官方文档一致，单位：元 / 百万 token）：
//   扣减费用 = Σ(各桶 token 数 × 对应单价)
//   桶共三个：输入缓存命中 / 输入缓存未命中 / 输出。
//   空闲时段单价 = 高峰时段的一半。
//   高峰时段 = 北京时间周一至周五 9:00-12:00、14:00-18:00，且不含中国法定节假日；
//   其余时段（含周末与法定节假日全天）均为空闲时段。
//
// 注意 `dsh` 报的 token 桶是**互不重叠**的：
//   计费输入 = inputTokens(未命中) + cacheReadTokens + cacheWriteTokens
// 所以三个桶要分别计价再相加，不能把 cacheRead 当成 inputTokens 的一部分。
//
// 价目来源：https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
// 节假日来源：国办发明电〔2025〕7 号（2026 年部分节假日安排）。

/** 价目表版本标记，仅用于控制台展示与排障（改了价目表就改这里）。 */
export const PRICE_TABLE_VERSION = '2026-11-04';

/**
 * 2026 年中国法定节假日（放假日，含调休连休段）。
 * 高峰时段判定要排除这些日期；周末（周六/周日）本身已因「非周一至周五」被判为空闲。
 * 调休上班的周六/周日仍按「非周一至周五」算空闲 —— 官方口径只认周一至周五。
 */
export const CN_HOLIDAYS_2026 = [
  // 元旦：1/1(周四)-1/3(周六)
  '2026-01-01', '2026-01-02', '2026-01-03',
  // 春节：2/15(周日)-2/23(周一)
  '2026-02-15', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19',
  '2026-02-20', '2026-02-21', '2026-02-22', '2026-02-23',
  // 清明节：4/4(周六)-4/6(周一)
  '2026-04-04', '2026-04-05', '2026-04-06',
  // 劳动节：5/1(周五)-5/5(周二)
  '2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04', '2026-05-05',
  // 端午节：6/19(周五)-6/21(周日)
  '2026-06-19', '2026-06-20', '2026-06-21',
  // 中秋节：9/25(周五)-9/27(周日)
  '2026-09-25', '2026-09-26', '2026-09-27',
  // 国庆节：10/1(周四)-10/7(周三)
  '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04',
  '2026-10-05', '2026-10-06', '2026-10-07'
];

/**
 * 2027 年法定节假日（国务院办公厅通知，放假调休段）。
 *
 * 为什么要预置到 2027：价目表只认这些日期，缺失时的表现是**静默高估**——
 * 节假日里的调用会被当高峰计价（2 倍），金额看着偏高但不报错。
 * 春节/国庆这类长假横跨多天，很容易把一年的账单整体抬高几个百分点。
 * 官方通常在上一年 11 月公布次年安排；公布后按实际日期替换本表即可。
 */
export const CN_HOLIDAYS_2027 = [
  // 元旦：1/1(周五)-1/3(周日)
  '2027-01-01', '2027-01-02', '2027-01-03',
  // 春节：2/5(周五，除夕前一天)-2/13(周六)（按农历正月初一 2/6 前后连续放假日推定）
  '2027-02-05', '2027-02-06', '2027-02-07', '2027-02-08', '2027-02-09',
  '2027-02-10', '2027-02-11', '2027-02-12', '2027-02-13',
  // 清明节：4/4(周日)-4/6(周二)
  '2027-04-04', '2027-04-05', '2027-04-06',
  // 劳动节：5/1(周六)-5/5(周三)
  '2027-05-01', '2027-05-02', '2027-05-03', '2027-05-04', '2027-05-05',
  // 端午节：6/9(周三)-6/11(周五)（按农历五月初五）
  '2027-06-09', '2027-06-10', '2027-06-11',
  // 中秋节：9/15(周三)-9/17(周五)（按农历八月十五）
  '2027-09-15', '2027-09-16', '2027-09-17',
  // 国庆节：10/1(周五)-10/7(周四)
  '2027-10-01', '2027-10-02', '2027-10-03', '2027-10-04',
  '2027-10-05', '2027-10-06', '2027-10-07'
];

/** 内置的全部法定节假日（跨年份）。 */
export const CN_HOLIDAYS = [...CN_HOLIDAYS_2026, ...CN_HOLIDAYS_2027];

/** 北京时间相对 UTC 的分钟偏移。 */
const BEIJING_OFFSET_MINUTES = 8 * 60;

/**
 * 默认价目表（元 / 百万 token）。
 * `off` 为空闲时段单价；高峰时段单价 = 空闲单价 × `peakMultiplier`。
 * `cacheWrite` 缺省时按未命中价计费（DeepSeek 目前不单独报 cacheWrite，恒为 0）。
 */
export const DEFAULT_PRICE_TABLE = {
  version: PRICE_TABLE_VERSION,
  currency: 'CNY',
  symbol: '¥',
  unit: 1e6,
  peakMultiplier: 2,
  // 高峰时段窗口，按北京时间的小时数半开区间 [start, end)
  peakWindows: [[9, 12], [14, 18]],
  // 高峰时段只在周一至周五；1=周一 … 7=周日
  peakWeekdays: [1, 2, 3, 4, 5],
  holidays: CN_HOLIDAYS,
  models: {
    'deepseek-flash': {
      label: 'DeepSeek-V4.1-Flash',
      off: { cacheHit: 0.02, cacheMiss: 1, cacheWrite: 1, output: 4 }
    },
    'deepseek-v4-flash': {
      label: 'DeepSeek-V4.1-Flash（旧模型名）',
      off: { cacheHit: 0.02, cacheMiss: 1, cacheWrite: 1, output: 4 }
    },
    'deepseek-v4-flash-vision-exp': {
      label: 'DeepSeek-V4.1-Flash（视觉实验名）',
      off: { cacheHit: 0.02, cacheMiss: 1, cacheWrite: 1, output: 4 }
    },
    'deepseek-v4-pro': {
      label: 'DeepSeek-V4-Pro-0813',
      off: { cacheHit: 0.15, cacheMiss: 4.5, cacheWrite: 4.5, output: 13.5 }
    },
    'deepseek-pro': {
      label: 'DeepSeek-V4-Pro-0813（旧模型名）',
      off: { cacheHit: 0.15, cacheMiss: 4.5, cacheWrite: 4.5, output: 13.5 }
    },
    'deepseek-chat': {
      label: 'DeepSeek-V3 (deepseek-chat)',
      noPeak: true,
      off: { cacheHit: 0.5, cacheMiss: 2, cacheWrite: 2, output: 8 }
    },
    'deepseek-reasoner': {
      label: 'DeepSeek-R1 (deepseek-reasoner)',
      noPeak: true,
      off: { cacheHit: 1, cacheMiss: 4, cacheWrite: 4, output: 16 }
    },
    'gpt-4o': {
      label: 'GPT-4o (OpenAI API · 折算 CNY)',
      noPeak: true,
      off: { cacheHit: 9.06, cacheMiss: 18.13, cacheWrite: 18.13, output: 72.5 }
    },
    'gpt-4o-mini': {
      label: 'GPT-4o mini (OpenAI API · 折算 CNY)',
      noPeak: true,
      off: { cacheHit: 0.54, cacheMiss: 1.09, cacheWrite: 1.09, output: 4.35 }
    },
    'gpt-4.1': {
      label: 'GPT-4.1 (OpenAI API · 折算 CNY)',
      noPeak: true,
      off: { cacheHit: 3.63, cacheMiss: 14.5, cacheWrite: 14.5, output: 58 }
    },
    'gpt-4.1-mini': {
      label: 'GPT-4.1 mini (OpenAI API · 折算 CNY)',
      noPeak: true,
      off: { cacheHit: 0.73, cacheMiss: 2.9, cacheWrite: 2.9, output: 11.6 }
    },
    'gpt-4.1-nano': {
      label: 'GPT-4.1 nano (OpenAI API · 折算 CNY)',
      noPeak: true,
      off: { cacheHit: 0.18, cacheMiss: 0.73, cacheWrite: 0.73, output: 2.9 }
    },
    'gemini-2.5-pro': {
      label: 'Gemini 2.5 Pro (Google API · 折算 CNY)',
      noPeak: true,
      off: { cacheHit: 2.25, cacheMiss: 9.06, cacheWrite: 9.06, output: 72.5 }
    },
    'gemini-2.5-flash': {
      label: 'Gemini 2.5 Flash (Google API · 折算 CNY)',
      noPeak: true,
      off: { cacheHit: 0.54, cacheMiss: 2.18, cacheWrite: 2.18, output: 18.13 }
    },
    'gemini-2.5-flash-lite': {
      label: 'Gemini 2.5 Flash-Lite (Google API · 折算 CNY)',
      noPeak: true,
      off: { cacheHit: 0.18, cacheMiss: 0.73, cacheWrite: 0.73, output: 2.9 }
    },
    'gemini-2.0-flash': {
      label: 'Gemini 2.0 Flash (Google API · 折算 CNY)',
      noPeak: true,
      off: { cacheHit: 0.18, cacheMiss: 0.73, cacheWrite: 0.73, output: 2.9 }
    },
    'claude-3-7-sonnet': {
      label: 'Claude 3.7 Sonnet (兼容 API · 折算 CNY)',
      noPeak: true,
      off: { cacheHit: 2.18, cacheMiss: 21.75, cacheWrite: 27.19, output: 108.75 }
    },
    'claude-sonnet-4-5': {
      label: 'Claude Sonnet 4.5 (兼容 API · 折算 CNY)',
      noPeak: true,
      off: { cacheHit: 2.18, cacheMiss: 21.75, cacheWrite: 27.19, output: 108.75 }
    },
    'gemini-4-carbon': {
      label: 'Gemini 4 Carbon (折算 CNY)',
      noPeak: true,
      off: { cacheHit: 1.45, cacheMiss: 29, cacheWrite: 29, output: 145 }
    },
    'gemini-4-argon': {
      label: 'Gemini 4 Argon (折算 CNY)',
      noPeak: true,
      off: { cacheHit: 1.45, cacheMiss: 29, cacheWrite: 29, output: 145 }
    },
    'gemini-4-neon': {
      label: 'Gemini 4 Neon (折算 CNY)',
      noPeak: true,
      off: { cacheHit: 1.09, cacheMiss: 21.75, cacheWrite: 21.75, output: 108.75 }
    },
    'gemini-4-hydrogen': {
      label: 'Gemini 4 Hydrogen (折算 CNY)',
      noPeak: true,
      off: { cacheHit: 0.54, cacheMiss: 10.88, cacheWrite: 10.88, output: 54.38 }
    },
    'gemini-3.8-flash': {
      label: 'Gemini 3.8 Flash (折算 CNY)',
      noPeak: true,
      off: { cacheHit: 0.54, cacheMiss: 5.44, cacheWrite: 5.44, output: 27.19 }
    },
    'gemini-3.6-flash': {
      label: 'Gemini 3.6 Flash (折算 CNY)',
      noPeak: true,
      off: { cacheHit: 0.54, cacheMiss: 5.44, cacheWrite: 5.44, output: 27.19 }
    },
    'gemini-3.5-flash-lite': {
      label: 'Gemini 3.5 Flash-Lite (折算 CNY)',
      noPeak: true,
      off: { cacheHit: 0.22, cacheMiss: 2.18, cacheWrite: 2.18, output: 18.13 }
    },
    'claude-opus-5-5': {
      label: 'Claude Opus 5.5 (折算 CNY)',
      noPeak: true,
      off: { cacheHit: 1.45, cacheMiss: 29, cacheWrite: 36.25, output: 145 }
    },
    'claude-sonnet-5-5': {
      label: 'Claude Sonnet 5.5 (折算 CNY)',
      noPeak: true,
      off: { cacheHit: 0.73, cacheMiss: 14.5, cacheWrite: 18.13, output: 72.5 }
    },
    'claude-haiku-5-5': {
      label: 'Claude Haiku 5.5 (折算 CNY)',
      noPeak: true,
      off: { cacheHit: 0.07, cacheMiss: 0.73, cacheWrite: 0.91, output: 3.63 }
    },
    'gpt-oss-120b': {
      label: 'GPT-OSS 120B (折算 CNY)',
      noPeak: true,
      off: { cacheHit: 0.54, cacheMiss: 1.09, cacheWrite: 1.09, output: 4.35 }
    }
  },
  // 未知模型的兜底价：按 flash 计，并在返回值里标 estimated=true，控制台会提示。
  fallbackModel: 'deepseek-flash'
};

/**
 * Google / Antigravity 官方 API 价目表（USD / 百万 token，全天 24 小时统一单价，无峰谷倍乘）。
 * - 思考程度（low / medium / high / xhigh / max / minimal）不影响单价，只要同一基础模型即按同一单价计费；
 * - 输出单价已按官方口径含思考（thinking / reasoning）token；
 * - Gemini 4 Carbon / Argon 11 月首发优惠已于 2026-11-30 结束，2026-12-01 起按标准正价 $0.20 / $4.00 / $20.00 计费；
 * - Gemini 3.8 / 3.6 Flash 为 2026-12-31 前优惠价（$0.075 / $0.75 / $3.75）。
 */
export const GOOGLE_OFFICIAL_PRICE_TABLE = {
  version: '2026-12-06',
  currency: 'USD',
  symbol: '$',
  unit: 1e6,
  peakMultiplier: 1,
  peakWindows: [],
  peakWeekdays: [],
  holidays: [],
  models: {
    'gemini-4-carbon': {
      label: 'Gemini 4 Carbon（全思考档位统一）',
      off: { cacheHit: 0.2, cacheMiss: 4, cacheWrite: 4, output: 20 }
    },
    'gemini-4-argon': {
      label: 'Gemini 4 Argon（全思考档位统一）',
      off: { cacheHit: 0.2, cacheMiss: 4, cacheWrite: 4, output: 20 }
    },
    'gemini-4-neon': {
      label: 'Gemini 4 Neon（全思考档位统一）',
      off: { cacheHit: 0.15, cacheMiss: 3, cacheWrite: 3, output: 15 }
    },
    'gemini-4-hydrogen': {
      label: 'Gemini 4 Hydrogen（全思考档位统一）',
      off: { cacheHit: 0.075, cacheMiss: 1.5, cacheWrite: 1.5, output: 7.5 }
    },
    'gemini-3.8-flash': {
      label: 'Gemini 3.8 Flash（2026-12-31 前优惠价）',
      off: { cacheHit: 0.075, cacheMiss: 0.75, cacheWrite: 0.75, output: 3.75 }
    },
    'gemini-3.6-flash': {
      label: 'Gemini 3.6 Flash（2026-12-31 前优惠价）',
      off: { cacheHit: 0.075, cacheMiss: 0.75, cacheWrite: 0.75, output: 3.75 }
    },
    'gemini-3.5-flash-lite': {
      label: 'Gemini 3.5 Flash-Lite',
      off: { cacheHit: 0.03, cacheMiss: 0.3, cacheWrite: 0.3, output: 2.5 }
    },
    'claude-opus-5-5': {
      label: 'Claude Opus 5.5（全思考档位统一）',
      off: { cacheHit: 0.2, cacheMiss: 4, cacheWrite: 5, output: 20 }
    },
    'claude-sonnet-5-5': {
      label: 'Claude Sonnet 5.5（全思考档位统一）',
      off: { cacheHit: 0.1, cacheMiss: 2, cacheWrite: 2.5, output: 10 }
    },
    'claude-haiku-5-5': {
      label: 'Claude Haiku 5.5（≤100K 档）',
      off: { cacheHit: 0.01, cacheMiss: 0.1, cacheWrite: 0.125, output: 0.5 }
    },
    'gpt-oss-120b': {
      label: 'GPT-OSS 120B（全思考档位统一）',
      off: { cacheHit: 0.075, cacheMiss: 0.15, cacheWrite: 0.15, output: 0.6 }
    },
    'deepseek-chat': {
      label: 'DeepSeek V3 (OpenAI 兼容 API)',
      off: { cacheHit: 0.07, cacheMiss: 0.27, cacheWrite: 0.27, output: 1.1 }
    },
    'deepseek-reasoner': {
      label: 'DeepSeek R1 (OpenAI 兼容 API)',
      off: { cacheHit: 0.14, cacheMiss: 0.55, cacheWrite: 0.55, output: 2.19 }
    },
    'gpt-4o': {
      label: 'GPT-4o (OpenAI API)',
      off: { cacheHit: 1.25, cacheMiss: 2.5, cacheWrite: 2.5, output: 10 }
    },
    'gpt-4o-mini': {
      label: 'GPT-4o mini (OpenAI API)',
      off: { cacheHit: 0.075, cacheMiss: 0.15, cacheWrite: 0.15, output: 0.6 }
    },
    'gpt-4.1': {
      label: 'GPT-4.1 (OpenAI API)',
      off: { cacheHit: 0.5, cacheMiss: 2, cacheWrite: 2, output: 8 }
    },
    'gpt-4.1-mini': {
      label: 'GPT-4.1 mini (OpenAI API)',
      off: { cacheHit: 0.1, cacheMiss: 0.4, cacheWrite: 0.4, output: 1.6 }
    },
    'gpt-4.1-nano': {
      label: 'GPT-4.1 nano (OpenAI API)',
      off: { cacheHit: 0.025, cacheMiss: 0.1, cacheWrite: 0.1, output: 0.4 }
    },
    'gemini-2.5-pro': {
      label: 'Gemini 2.5 Pro (Google Gemini API)',
      off: { cacheHit: 0.31, cacheMiss: 1.25, cacheWrite: 1.25, output: 10 }
    },
    'gemini-2.5-flash': {
      label: 'Gemini 2.5 Flash (Google Gemini API)',
      off: { cacheHit: 0.075, cacheMiss: 0.3, cacheWrite: 0.3, output: 2.5 }
    },
    'gemini-2.5-flash-lite': {
      label: 'Gemini 2.5 Flash-Lite (Google Gemini API)',
      off: { cacheHit: 0.025, cacheMiss: 0.1, cacheWrite: 0.1, output: 0.4 }
    },
    'gemini-2.0-flash': {
      label: 'Gemini 2.0 Flash (Google Gemini API)',
      off: { cacheHit: 0.025, cacheMiss: 0.1, cacheWrite: 0.1, output: 0.4 }
    },
    'claude-3-7-sonnet': {
      label: 'Claude 3.7 Sonnet (兼容 API)',
      off: { cacheHit: 0.3, cacheMiss: 3, cacheWrite: 3.75, output: 15 }
    },
    'claude-sonnet-4-5': {
      label: 'Claude Sonnet 4.5 (兼容 API)',
      off: { cacheHit: 0.3, cacheMiss: 3, cacheWrite: 3.75, output: 15 }
    }
  },
  fallbackModel: 'gemini-4-neon'
};

/** 常见架构别名与 Orchestrator 路由名映射回基础计费模型。 */
const MODEL_BASE_ALIAS_MAP = Object.freeze({
  'gemini-pro-orchestrator-neon': 'gemini-4-neon',
  'orchestrator-neon': 'gemini-4-neon',
  'gemini-pro-orchestrator-argon': 'gemini-4-argon',
  'orchestrator-argon': 'gemini-4-argon',
  'gemini-pro-orchestrator-hydrogen': 'gemini-4-hydrogen',
  'orchestrator-hydrogen': 'gemini-4-hydrogen',
  'gemini-pro-orchestrator': 'gemini-4-carbon',
  'gemini-pro-orchestrator-carbon': 'gemini-4-carbon',
  'orchestrator-carbon': 'gemini-4-carbon',
  pro: 'gemini-4-carbon',
  flash: 'gemini-3.8-flash',
  flash_lite: 'gemini-3.5-flash-lite',
  'flash-lite': 'gemini-3.5-flash-lite',
});

/**
 * 剥离模型名中的思考程度 / 档位后缀并做别名归一化，使同模型不同思考程度共用同一价格。
 * 若原名已在价目表中精确登记（如自定义覆盖项），则外层会优先直接命中原名。
 */
export function normalizePriceModelKey(model) {
  let s = String(model ?? '').trim().toLowerCase();
  if (!s) return '';
  s = s.replace(/^models\//i, '').replace(/^(?:openai|google|anthropic|deepseek)\//i, '');
  s = s.replace(/\s*[\(\[（【]\s*(?:minimal|low|medium|high|xhigh|max|tiered|thinking)\s*[\)\]）】]\s*$/i, '').trim();
  s = s.replace(/(?:-(?:minimal|low|medium|high|xhigh|max|tiered|thinking))+(?=$|-preview\b)/gi, '');
  s = s.replace(/(?:-preview)?-(?:latest|20\d{2}-\d{2}-\d{2}|20\d{6}|[01]\d-[0-3]\d|00\d)$/i, '');
  s = s.replace(/-preview$/i, '');
  s = s.replace(/\s+/g, '-');
  return MODEL_BASE_ALIAS_MAP[s] || s;
}

function lookupPriceModelEntry(key, table) {
  const models = table?.models;
  if (!models || typeof models !== 'object') return null;
  if (!key) return null;

  if (Object.prototype.hasOwnProperty.call(models, key)) {
    return { matchedKey: key, entry: models[key] };
  }

  const lowerKey = key.toLowerCase();
  const findCaseInsensitive = (target) => {
    for (const [k, v] of Object.entries(models)) {
      if (k.toLowerCase() === target) return { matchedKey: k, entry: v };
    }
    return null;
  };

  const directCi = findCaseInsensitive(lowerKey);
  if (directCi) return directCi;

  const baseKey = normalizePriceModelKey(key);
  if (baseKey && baseKey !== lowerKey) {
    const baseHit = findCaseInsensitive(baseKey);
    if (baseHit) return baseHit;
  }

  // 若旧配置覆盖项写的是带思考后缀的键名，也允许基础名双向兜底命中（只针对同基础模型）
  if (baseKey) {
    for (const [k, v] of Object.entries(models)) {
      if (normalizePriceModelKey(k) === baseKey) {
        return { matchedKey: k, entry: v };
      }
    }
  }
  return null;
}

/** 合并用户配置的价目表覆盖项（config.json 的 `pricing` 字段），失败时回落到基准价目表。 */
export function resolvePriceTable(override, baseTable = DEFAULT_PRICE_TABLE) {
  const baseRoot = (baseTable && typeof baseTable === 'object' && baseTable.models)
    ? baseTable
    : DEFAULT_PRICE_TABLE;
  if (!override || typeof override !== 'object' || Array.isArray(override)) {
    return { ...baseRoot, models: { ...baseRoot.models } };
  }
  const merged = {
    ...baseRoot,
    ...override,
    models: { ...baseRoot.models },
    peakWindows: Array.isArray(override.peakWindows) ? override.peakWindows : baseRoot.peakWindows,
    peakWeekdays: Array.isArray(override.peakWeekdays) ? override.peakWeekdays : baseRoot.peakWeekdays,
    holidays: Array.isArray(override.holidays) ? override.holidays : baseRoot.holidays
  };
  if (override.models && typeof override.models === 'object' && !Array.isArray(override.models)) {
    for (const [name, entry] of Object.entries(override.models)) {
      const base = baseRoot.models[name];
      if (!entry || typeof entry !== 'object') continue;
      const given = entry.off ?? {};
      const off = { ...(base?.off ?? baseRoot.models[baseRoot.fallbackModel].off), ...given };
      // 只有用户/内置条目**自己**没写 cacheWrite 时才跟随 cacheMiss；
      // 否则会从兜底模型继承一个不相干的 cacheWrite 价（静默算错钱）。
      if (!Number.isFinite(Number(given.cacheWrite))) off.cacheWrite = off.cacheMiss;
      merged.models[name] = { label: entry.label ?? base?.label ?? name, ...((entry.noPeak ?? base?.noPeak) ? { noPeak: true } : {}), off };
    }
  }
  if (typeof merged.fallbackModel !== 'string' || !merged.models[merged.fallbackModel]) {
    merged.fallbackModel = baseRoot.fallbackModel;
  }
  if (!Number.isFinite(merged.peakMultiplier) || merged.peakMultiplier <= 0) {
    merged.peakMultiplier = baseRoot.peakMultiplier ?? 2;
  }
  if (!Number.isFinite(merged.unit) || merged.unit <= 0) merged.unit = baseRoot.unit || 1e6;
  if (typeof merged.version !== 'string' || !merged.version) merged.version = baseRoot.version || PRICE_TABLE_VERSION;
  return merged;
}

/** 把任意时间戳换算成北京时间的日历分量（不依赖运行机器的本地时区）。 */
export function beijingParts(atMs) {
  const d = new Date(Number(atMs) + BEIJING_OFFSET_MINUTES * 60000);
  const weekday = d.getUTCDay() === 0 ? 7 : d.getUTCDay(); // 1=周一 … 7=周日
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return {
    weekday,
    hour: d.getUTCHours(),
    date: `${d.getUTCFullYear()}-${month}-${day}`,
    clock: `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`
  };
}

/** 判断某一时刻是否落在高峰时段。 */
export function isPeakAt(atMs, table = DEFAULT_PRICE_TABLE) {
  const ms = Number(atMs);
  if (!Number.isFinite(ms)) return false;
  const { weekday, hour, date } = beijingParts(ms);
  if (!table.peakWeekdays.includes(weekday)) return false;
  const holidays = table.holidays instanceof Set ? table.holidays : new Set(table.holidays ?? []);
  if (holidays.has(date)) return false;
  return (table.peakWindows ?? []).some(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && hour >= start && hour < end);
}

/** 取某模型在某一时刻生效的单价（含峰谷判定与思考程度无关归一化）。 */
export function ratesAt(model, atMs, table = DEFAULT_PRICE_TABLE) {
  const key = String(model ?? '').trim();
  const matched = key ? lookupPriceModelEntry(key, table) : null;
  const fallbackHit = !key ? lookupPriceModelEntry(table.fallbackModel, table) : null;
  const chosen = matched?.entry ?? fallbackHit?.entry ?? table.models[table.fallbackModel];
  const off = chosen.off;
  const hasPeak = !chosen.noPeak && table.peakMultiplier !== 1 && Array.isArray(table.peakWindows) && table.peakWindows.length > 0;
  const peak = hasPeak ? isPeakAt(atMs, table) : false;
  const factor = peak ? table.peakMultiplier : 1;
  return {
    model: key || table.fallbackModel,
    label: chosen.label,
    tier: peak ? 'peak' : 'off',
    tierLabel: hasPeak ? (peak ? '高峰时段' : '空闲时段') : '统一价',
    currency: table.currency,
    symbol: table.symbol,
    unit: table.unit,
    estimated: Boolean(key && !matched),
    cacheHit: off.cacheHit * factor,
    cacheMiss: off.cacheMiss * factor,
    cacheWrite: (Number.isFinite(off.cacheWrite) ? off.cacheWrite : off.cacheMiss) * factor,
    output: off.output * factor
  };
}

/**
 * 把 usage 归一化成四个互不重叠的计费桶。
 *
 * 同时接受两种键名，这一点是**必须**的：
 *   - DSH 原始口径：`inputTokens` / `cacheReadTokens` / `cacheWriteTokens` / `outputTokens`；
 *   - 账本落盘口径：`cacheMiss` / `cacheHit` / `cacheWrite` / `output`。
 * 只认一种会在「写盘 → 重新载入」时把桶读成 0（花费凭空少一截），所以两种都读。
 */
export function normalizeUsage(usage) {
  const pick = (value, ...keys) => {
    for (const key of keys) {
      const v = Number(value?.[key]);
      if (Number.isFinite(v) && v > 0) return Math.round(v);
    }
    return 0;
  };
  if (!usage || typeof usage !== 'object') {
    return { cacheMiss: 0, cacheHit: 0, cacheWrite: 0, output: 0, reasoning: 0 };
  }
  return {
    // DSH 的 inputTokens 是「未命中」部分，不是总输入。
    cacheMiss: pick(usage, 'cacheMiss', 'uncachedInputTokens', 'inputTokens'),
    cacheHit: pick(usage, 'cacheHit', 'cacheReadTokens'),
    cacheWrite: pick(usage, 'cacheWrite', 'cacheWriteTokens'),
    output: pick(usage, 'output', 'outputTokens'),
    reasoning: pick(usage, 'reasoning', 'reasoningTokens')
  };
}

/** 四个桶求和（token 总量）。 */
export function totalTokensOf(buckets) {
  return (buckets?.cacheMiss ?? 0) + (buckets?.cacheHit ?? 0) + (buckets?.cacheWrite ?? 0) + (buckets?.output ?? 0);
}

/**
 * 按单价把 token 桶折算成金额。
 * @param buckets 归一化后的四个桶
 * @param rates   `ratesAt()` 的返回值
 * @returns 分项金额与合计（单位同 rates.currency）
 */
export function costOfBuckets(buckets, rates) {
  const b = buckets ?? {};
  const cacheHit = ((b.cacheHit ?? 0) / rates.unit) * rates.cacheHit;
  const cacheMiss = ((b.cacheMiss ?? 0) / rates.unit) * rates.cacheMiss;
  const cacheWrite = ((b.cacheWrite ?? 0) / rates.unit) * rates.cacheWrite;
  const output = ((b.output ?? 0) / rates.unit) * rates.output;
  return {
    cacheHit,
    cacheMiss,
    cacheWrite,
    output,
    total: cacheHit + cacheMiss + cacheWrite + output
  };
}

/** 一步到位：给桶 + 时间 + 模型，直接算钱。 */
export function priceUsage(buckets, { model, at, table = DEFAULT_PRICE_TABLE } = {}) {
  const rates = ratesAt(model, at, table);
  return { rates, cost: costOfBuckets(buckets, rates) };
}

/** 空桶常量（避免各处重复字面量）。 */
export const ZERO_BUCKETS = Object.freeze({ cacheMiss: 0, cacheHit: 0, cacheWrite: 0, output: 0, reasoning: 0 });

/** 桶相加。 */
export function addBuckets(a, b) {
  return {
    cacheMiss: (a?.cacheMiss ?? 0) + (b?.cacheMiss ?? 0),
    cacheHit: (a?.cacheHit ?? 0) + (b?.cacheHit ?? 0),
    cacheWrite: (a?.cacheWrite ?? 0) + (b?.cacheWrite ?? 0),
    output: (a?.output ?? 0) + (b?.output ?? 0),
    reasoning: (a?.reasoning ?? 0) + (b?.reasoning ?? 0)
  };
}

/** 桶相减（用于「基线之后」的增量），逐桶下限为 0。 */
export function subBuckets(a, b) {
  const s = (x, y) => Math.max(0, (x ?? 0) - (y ?? 0));
  return {
    cacheMiss: s(a?.cacheMiss, b?.cacheMiss),
    cacheHit: s(a?.cacheHit, b?.cacheHit),
    cacheWrite: s(a?.cacheWrite, b?.cacheWrite),
    output: s(a?.output, b?.output),
    reasoning: s(a?.reasoning, b?.reasoning)
  };
}
