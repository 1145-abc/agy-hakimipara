/**
 * 猫的记忆 · 无监督跨天共现关联词图 (src/word-graph.js)
 *
 * 吸收自 v20 wordgraph.py 的统计关联二跳检索（纯标准库实现，后台 Sleep 异步构建，热路径查询 < 0.2ms）：
 * 1. 新词/概念发现（频次 + 二字凝固度 PMI >= 3.0 + 左右邻接信息熵 >= 1.0 + 通用量词黑名单兜底）；
 * 2. NPMI（标准化点间互信息）+ 熵归一化 + 双指数防枢纽（sCo 共现饱和 × pHub 枢纽度惩罚），彻底压制高频万能水词；
 * 3. 跨天分散度修正（仅在单日爆发的一次性讨论权重 ×0.4，跨多天稳定复现保留 1.0），搭配每周衰减与 30 天闲置清理。
 */

import { toBeijingYmd } from './lunar-days.js';

const HANZI_RUN_RE = /[\u4e00-\u9fff]+/g;

export const MIN_PMI = 3.0;
export const MIN_ENTROPY = 1.0;
export const MIN_FREQ = 3;
export const TOP_K_EXPAND = 4;
export const EDGE_MIN_CO = 2;
export const SINGLE_DAY_PENALTY = 0.4;
export const WEEKLY_DECAY = 0.89;
export const PRUNE_INACTIVE_DAYS = 30;

const CO_SATURATION_C = 4.0;
const HUB_FREE_DEG = 10;
const HUB_DECAY = 15.0;

const STOP_CHARS = new Set([...'的了是在有和与就都而及着或一个没有我们你们他们她们它们自己什么怎么这个那个吗呢吧啊呀哦嗯哈嘿']);
const DEFAULT_BLACKLIST = new Set([
  '一步', '一条', '一遍', '一段', '一批', '一份', '一边', '一半', '一阵',
  '一下', '一起', '一直', '一定', '一样', '一般', '已经', '以后', '以前',
  '今天', '明天', '昨天', '现在', '时候', '感觉', '觉得', '知道', '可以',
  '不是', '没有', '因为', '所以', '但是', '然后', '如果', '或者', '虽然',
]);

function coSaturation(co) {
  const c = Math.max(0, Number(co) || 0);
  return 1 - Math.exp(-c / CO_SATURATION_C);
}

function hubPenalty(deg) {
  const d = Math.max(0, Math.floor(Number(deg) || 0));
  return Math.exp(-Math.max(0, d - HUB_FREE_DEG) / HUB_DECAY);
}

function entropyNorm(pab, pa, pb) {
  const p = Number(pab) || 0;
  if (p <= 0) return 0;
  const minP = Math.min(Number(pa) || 0, Number(pb) || 0);
  const bound = minP > 0 ? Math.min(1, p / Math.max(1e-12, minP)) : 0;
  const ent = -Math.log(Math.max(p, 1e-12));
  const scale = ent > 0 ? ent / (ent + 1) : 0;
  return Math.max(0, Math.min(1, (0.5 + 0.5 * bound) * scale * 1.35));
}

function shannonEntropy(counterMap) {
  let total = 0;
  for (const v of counterMap.values()) total += v;
  if (total <= 0) return 0;
  let h = 0;
  for (const v of counterMap.values()) {
    if (v <= 0) continue;
    const p = v / total;
    h -= p * Math.log2(p);
  }
  return h;
}

export function extractBigramCandidates(line = '', extraBlacklist = null) {
  const out = [];
  const s = String(line ?? '');
  if (!s) return out;
  HANZI_RUN_RE.lastIndex = 0;
  let m;
  while ((m = HANZI_RUN_RE.exec(s)) !== null) {
    const run = m[0];
    for (let i = 0; i < run.length - 1; i += 1) {
      const w = run.slice(i, i + 2);
      if (STOP_CHARS.has(w[0]) || STOP_CHARS.has(w[1])) continue;
      if (DEFAULT_BLACKLIST.has(w) || (extraBlacklist && extraBlacklist.has(w))) continue;
      out.push(w);
    }
  }
  return out;
}

/**
 * 从语料行中无监督挖掘高凝聚度、高边界自由度的二字实词词表。
 */
export function discoverVocab(lines = [], {
  minPmi = MIN_PMI,
  minEntropy = MIN_ENTROPY,
  minFreq = MIN_FREQ,
  blacklist = null,
} = {}) {
  const charFreq = new Map();
  const bigramFreq = new Map();
  const leftNeighbors = new Map();
  const rightNeighbors = new Map();
  let totalChars = 0;
  let totalBigrams = 0;

  for (const rawLine of lines) {
    const s = String(rawLine ?? '');
    if (!s) continue;
    HANZI_RUN_RE.lastIndex = 0;
    let m;
    while ((m = HANZI_RUN_RE.exec(s)) !== null) {
      const run = m[0];
      totalChars += run.length;
      for (let i = 0; i < run.length; i += 1) {
        const ch = run[i];
        charFreq.set(ch, (charFreq.get(ch) || 0) + 1);
      }
      for (let i = 0; i < run.length - 1; i += 1) {
        const w = run.slice(i, i + 2);
        totalBigrams += 1;
        if (STOP_CHARS.has(w[0]) || STOP_CHARS.has(w[1])) continue;
        if (DEFAULT_BLACKLIST.has(w) || (blacklist && blacklist.has(w))) continue;
        bigramFreq.set(w, (bigramFreq.get(w) || 0) + 1);
        const leftCh = i > 0 ? run[i - 1] : `\u0002_${totalBigrams}`;
        const rightCh = i + 2 < run.length ? run[i + 2] : `\u0003_${totalBigrams}`;
        let lm = leftNeighbors.get(w);
        if (!lm) { lm = new Map(); leftNeighbors.set(w, lm); }
        lm.set(leftCh, (lm.get(leftCh) || 0) + 1);
        let rm = rightNeighbors.get(w);
        if (!rm) { rm = new Map(); rightNeighbors.set(w, rm); }
        rm.set(rightCh, (rm.get(rightCh) || 0) + 1);
      }
    }
  }

  const vocab = new Map();
  if (totalChars <= 0 || totalBigrams <= 0) return vocab;

  for (const [w, freq] of bigramFreq.entries()) {
    if (freq < minFreq) continue;
    const c1 = charFreq.get(w[0]) || 0;
    const c2 = charFreq.get(w[1]) || 0;
    if (c1 <= 0 || c2 <= 0) continue;
    const pw = freq / totalBigrams;
    const p1 = c1 / totalChars;
    const p2 = c2 / totalChars;
    const pmi = Math.log2(pw / (p1 * p2));
    if (pmi < minPmi) continue;
    const minEnt = Math.min(
      shannonEntropy(leftNeighbors.get(w) || new Map()),
      shannonEntropy(rightNeighbors.get(w) || new Map()),
    );
    if (minEnt < minEntropy) continue;
    vocab.set(w, { freq, pmi: Math.round(pmi * 1000) / 1000, minEntropy: Math.round(minEnt * 1000) / 1000 });
  }
  return vocab;
}

export class WordGraph {
  constructor() {
    this.edges = new Map(); // "a|b" -> { a, b, co, days: Set<string>, npmi, weight, firstSeen, lastSeen }
    this.adj = new Map();   // word -> Array<{ word, weight }>
    this.builtAt = 0;
  }

  static edgeKey(a, b) {
    return a <= b ? `${a}|${b}` : `${b}|${a}`;
  }

  /**
   * @param {Array<{id: string|number, text: string, ts?: number, day?: string}>} messages
   * @param {Map<string, any>|Set<string>|null} vocab
   */
  build(messages = [], vocab = null, { edgeMinCo = EDGE_MIN_CO, maxEdges = 600 } = {}) {
    const list = Array.isArray(messages) ? messages : [];
    const effectiveVocab = vocab instanceof Map || vocab instanceof Set
      ? vocab
      : discoverVocab(list.map((m) => m?.text || ''));
    if (!effectiveVocab.size || list.length < edgeMinCo) {
      this.edges.clear();
      this.adj.clear();
      this.builtAt = Date.now();
      return this;
    }

    const wordDf = new Map();
    const pairMsgs = new Map();
    const msgDay = new Map();
    const msgTs = new Map();

    for (let idx = 0; idx < list.length; idx += 1) {
      const m = list[idx];
      if (!m || !m.text) continue;
      const mid = m.id ?? idx;
      const ts = Number(m.ts ?? m.createdAt) || 0;
      const dayStr = m.day || (ts > 0 ? (() => {
        const ymd = toBeijingYmd(ts);
        return `${ymd.year}-${String(ymd.month).padStart(2, '0')}-${String(ymd.day).padStart(2, '0')}`;
      })() : '');
      msgDay.set(mid, dayStr);
      msgTs.set(mid, ts);

      const words = [...new Set(extractBigramCandidates(m.text).filter((w) => effectiveVocab.has(w)))].sort();
      if (words.length < 2) {
        for (const w of words) wordDf.set(w, (wordDf.get(w) || 0) + 1);
        continue;
      }
      for (const w of words) wordDf.set(w, (wordDf.get(w) || 0) + 1);
      for (let i = 0; i < words.length; i += 1) {
        for (let j = i + 1; j < words.length; j += 1) {
          const k = WordGraph.edgeKey(words[i], words[j]);
          let set = pairMsgs.get(k);
          if (!set) { set = new Set(); pairMsgs.set(k, set); }
          set.add(mid);
        }
      }
    }

    const nMsgs = Math.max(1, list.length);
    const deg = new Map();
    for (const [k, mids] of pairMsgs.entries()) {
      if (mids.size < edgeMinCo) continue;
      const [a, b] = k.split('|');
      deg.set(a, (deg.get(a) || 0) + 1);
      deg.set(b, (deg.get(b) || 0) + 1);
    }

    const rawEdges = [];
    for (const [k, mids] of pairMsgs.entries()) {
      const co = mids.size;
      if (co < edgeMinCo) continue;
      const [a, b] = k.split('|');
      const pa = (wordDf.get(a) || 0) / nMsgs;
      const pb = (wordDf.get(b) || 0) / nMsgs;
      const pab = co / nMsgs;
      if (pa <= 0 || pb <= 0 || pab <= 0) continue;
      const pmi = Math.log(pab / (pa * pb));
      const denom = -Math.log(pab);
      const npmi = denom > 0 ? pmi / denom : 0;
      if (npmi <= 0) continue;

      const days = new Set();
      let firstSeen = 0;
      let lastSeen = 0;
      for (const mid of mids) {
        const d = msgDay.get(mid);
        if (d) days.add(d);
        const t = msgTs.get(mid) || 0;
        if (t > 0) {
          if (!firstSeen || t < firstSeen) firstSeen = t;
          if (t > lastSeen) lastSeen = t;
        }
      }
      const disp = days.size >= 2 ? 1.0 : SINGLE_DAY_PENALTY;
      const base = npmi * entropyNorm(pab, pa, pb);
      const maxDeg = Math.max(deg.get(a) || 0, deg.get(b) || 0);
      const weight = base * coSaturation(co) * hubPenalty(maxDeg) * disp;
      if (weight <= 0.01) continue;
      rawEdges.push({
        key: k,
        a,
        b,
        co,
        days,
        npmi: Math.round(npmi * 10000) / 10000,
        weight: Math.round(weight * 10000) / 10000,
        firstSeen,
        lastSeen,
      });
    }

    rawEdges.sort((x, y) => y.weight - x.weight);
    this.edges.clear();
    for (const e of rawEdges.slice(0, maxEdges)) {
      this.edges.set(e.key, e);
    }
    this.builtAt = Date.now();
    this._rebuildAdj();
    return this;
  }

  _rebuildAdj() {
    const adj = new Map();
    for (const e of this.edges.values()) {
      if (e.weight <= 0) continue;
      let la = adj.get(e.a);
      if (!la) { la = []; adj.set(e.a, la); }
      la.push({ word: e.b, weight: e.weight });
      let lb = adj.get(e.b);
      if (!lb) { lb = []; adj.set(e.b, lb); }
      lb.push({ word: e.a, weight: e.weight });
    }
    for (const arr of adj.values()) {
      arr.sort((x, y) => y.weight - x.weight);
    }
    this.adj = adj;
  }

  expandWord(word, topK = TOP_K_EXPAND) {
    const list = this.adj.get(word);
    if (!list || !list.length) return [];
    return list.slice(0, Math.max(0, topK));
  }

  /**
   * 给定查询文本，0-Token 返回按权重排序的高置信二跳关联词数组 `[{ word, weight }]`（`< 0.2ms`）。
   */
  expandQuery(text = '', { topKPerWord = TOP_K_EXPAND, maxTotal = 6, minWeight = 0.04 } = {}) {
    if (!this.adj.size || !text) return [];
    const hitSeeds = new Set(extractBigramCandidates(text).filter((w) => this.adj.has(w)));
    if (!hitSeeds.size) return [];
    const merged = new Map();
    for (const seed of hitSeeds) {
      for (const nb of this.expandWord(seed, topKPerWord)) {
        if (hitSeeds.has(nb.word) || nb.weight < minWeight) continue;
        const prev = merged.get(nb.word) || 0;
        if (nb.weight > prev) merged.set(nb.word, nb.weight);
      }
    }
    return [...merged.entries()]
      .map(([word, weight]) => ({ word, weight }))
      .sort((a, b) => b.weight - a.weight)
      .slice(0, maxTotal);
  }

  decay({ factor = WEEKLY_DECAY, inactiveDays = PRUNE_INACTIVE_DAYS, nowMs = Date.now() } = {}) {
    let removed = 0;
    const cutoffMs = Number(nowMs) - inactiveDays * 86_400_000;
    for (const [k, e] of [...this.edges.entries()]) {
      if (e.lastSeen > 0 && e.lastSeen < cutoffMs) {
        this.edges.delete(k);
        removed += 1;
        continue;
      }
      e.weight = Math.round(e.weight * factor * 10000) / 10000;
      if (e.weight < 0.008) {
        this.edges.delete(k);
        removed += 1;
      }
    }
    if (removed > 0 || this.edges.size > 0) this._rebuildAdj();
    return removed;
  }

  toSnapshot() {
    return {
      builtAt: this.builtAt,
      edges: [...this.edges.values()].map((e) => ({
        a: e.a,
        b: e.b,
        co: e.co,
        days: [...e.days].sort(),
        npmi: e.npmi,
        weight: e.weight,
        firstSeen: e.firstSeen || 0,
        lastSeen: e.lastSeen || 0,
      })),
    };
  }

  static fromSnapshot(data) {
    const g = new WordGraph();
    if (!data || typeof data !== 'object') return g;
    g.builtAt = Number(data.builtAt) || 0;
    for (const e of Array.isArray(data.edges) ? data.edges : []) {
      if (!e || typeof e.a !== 'string' || typeof e.b !== 'string' || !e.a || !e.b) continue;
      const co = Number(e.co);
      const npmi = Number(e.npmi);
      const weight = Number(e.weight);
      if (!Number.isInteger(co) || co < 1 || !Number.isFinite(npmi) || !Number.isFinite(weight) || weight <= 0) continue;
      const days = new Set((Array.isArray(e.days) ? e.days : []).map((x) => String(x || '')).filter(Boolean));
      const key = WordGraph.edgeKey(e.a, e.b);
      const [a, b] = key.split('|');
      g.edges.set(key, {
        key,
        a,
        b,
        co,
        days,
        npmi,
        weight,
        firstSeen: Number(e.firstSeen) || 0,
        lastSeen: Number(e.lastSeen) || 0,
      });
    }
    g._rebuildAdj();
    return g;
  }
}
