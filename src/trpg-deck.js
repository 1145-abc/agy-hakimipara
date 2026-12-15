/**
 * 海豹核心（SealDice）兼容牌堆引擎 (src/trpg-deck.js)
 *
 * - 零新增依赖兼容海豹 JSON / YAML (.json / .yaml / .yml) 牌堆格式（复用内置 js-yaml）
 * - 使用 node:crypto randomInt 保证真随机
 * - 支持权重前缀（`::3::条目`、`[::2::]条目`、`::[1d4]::动态权重`）
 * - 严格对齐海豹放回与不放回语义：单次 `.draw`（含 `N#` 连抽与 `{子牌组}` 嵌套）默认不放回，
 *   权重影响抽出顺序而不视为多个副本；`{%子牌组}` 为放回抽取；下划线前缀 `_辅助牌组` 自动隐藏但允许内部引用
 * - 支持模板内联骰点（`[1d100]`、`[2d6+3]`）、`#{DRAW-牌组}` 与玩家昵称占位符（`{$t玩家}` / `{nick}`）
 */

import { createHash, randomInt } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';

const MAX_DECK_FILE_BYTES = 2 * 1024 * 1024;
const MAX_GROUPS_PER_DECK = 500;
const MAX_ITEMS_PER_GROUP = 5000;
const MAX_TEMPLATE_DEPTH = 12;
const DECK_EXT_RE = /\.(json|ya?ml)$/i;

const BUILTIN_STARTER_DECK_RAW = Object.freeze({
  _title: '内置海豹兼容基础牌堆',
  _author: 'HAKIMI☆PARA',
  _version: '1.0.0',
  _brief: '开箱即用的今日运势、22 张大阿卡纳塔罗、三餐抽签与跑团随机线索牌组',
  _幸运物: [
    '冰美式咖啡', '猫薄荷香囊', '旧铜怀表', '四叶草书签', '热乎的鲷鱼烧',
    '二十面琥珀骰子', '银色钢笔', '半块黑巧克力', '雨后松果', '毛茸茸猫爪挂件',
  ],
  _主食: [
    '豚骨叉烧拉面', '黄焖鸡米饭', '黑椒牛柳意面', '鲜虾云吞面', '脆皮烤鸭饭',
    '潮汕牛肉粿条', '芝士焗饭', '麻辣香锅', '寿喜烧肥牛锅', '生煎包配小馄饨',
  ],
  _配菜小食: [
    '黄金炸鸡块', '溏心卤蛋', '凉拌海带丝', '焦糖布丁', '章鱼小丸子', '冰镇杨枝甘露', '柠檬气泡水',
  ],
  今日运势: [
    '::2::【大吉】诸事顺遂！{$t玩家}今日灵感爆棚，幸运指数 [1d20+80]/100，宜果断出击，幸运物是「{_幸运物}」。',
    '::4::【中吉】稳中有喜～{$t玩家}今天会有意料之外的小确幸，幸运指数 [1d20+65]/100，随身带点「{_幸运物}」更佳。',
    '::5::【小吉】清风徐来，平平安安的一天，幸运指数 [1d25+50]/100，适合摸鱼充电与享受美食。',
    '::3::【平】波澜不惊，幸运指数 [1d20+40]/100，遇事慢半拍反而能避开小麻烦，幸运物：「{_幸运物}」。',
    '::1::【末吉】先抑后扬，上午略显犯困，傍晚后运势回升（指数 [1d30+35]/100），吃顿好的就能转运！',
  ],
  今天吃什么: [
    '{$t玩家}今天的命定菜单是：【{_主食}】配【{_配菜小食}】！',
    '别纠结啦，本喵替{$t玩家}拍板：直接冲【{_主食}】，再加一份【{_配菜小食}】犒劳自己～',
  ],
  塔罗牌: [
    '【0 愚者（正位）】崭新的开始、自由无畏、直觉引领——迈出第一步的时机到了。',
    '【0 愚者（逆位）】鲁莽冲动、计划欠周——行动前不妨再确认一眼脚下。',
    '【I 魔术师（正位）】创造力充沛、资源齐备、沟通顺畅——你手里已经握有破局筹码。',
    '【I 魔术师（逆位）】精力分散、犹豫不决——先聚焦手头最核心的一件事。',
    '【II 女祭司（正位）】沉静洞察、直觉敏锐——答案藏在尚未说出口的细节里。',
    '【II 女祭司（逆位）】思虑过重、信息被遮蔽——别急着下结论，再多搜集一条线索。',
    '【III 女皇（正位）】丰饶温暖、灵感开花、收获善意与照顾。',
    '【IV 皇帝（正位）】秩序井然、掌控全局、稳固可靠的支撑。',
    '【V 教皇（正位）】传统智慧、良师益友指点、遵循默契规则。',
    '【VI 恋人（正位）】真诚契合、默契联结、遵从内心的关键抉择。',
    '【VII 战车（正位）】意志坚定、乘胜追击、克服阻碍全速前进。',
    '【VIII 力量（正位）】以柔克刚、内在勇气、耐心驯服棘手难题。',
    '【IX 隐士（正位）】独处沉淀、审视内心、在安静中点亮提灯。',
    '【X 命运之轮（正位）】转机降临、顺势而为、意想不到的好运齿轮开始转动。',
    '【X 命运之轮（逆位）】暂时卡顿、周期交替——稳住阵脚等待下一轮顺风。',
    '【XI 正义（正位）】公正裁决、因果明晰、理性权衡后的最优解。',
    '【XII 倒吊人（正位）】换位思考、以退为进——倒过来看看世界会有新发现。',
    '【XIII 死神（正位）】旧章落幕、彻底蜕变——放下包袱才能迎来新生。',
    '【XIV 节制（正位）】调和平衡、循序渐进、恰到好处的分寸感。',
    '【XV 恶魔（逆位）】挣脱束缚、看穿诱惑、重新夺回主动权。',
    '【XVI 高塔（正位）】打破虚假平静、突发变故后的真相显露。',
    '【XVII 星星（正位）】希望微光、心灵疗愈、漫长黑夜后的澄澈星空。',
    '【XVIII 月亮（正位）】梦境迷雾、潜意识波动——小心表象之下的暗流。',
    '【XIX 太阳（正位）】活力满格、坦荡明朗、毫无阴霾的成功与喜悦！',
    '【XX 审判（正位）】觉醒召唤、关键复盘、迎来看清全局的决断时刻。',
    '【XXI 世界（正位）】圆满收官、水到渠成、一段旅程的完美达成！',
  ],
  调查线索: [
    '书桌夹层里藏着半张被火燎过的旧船票，日期恰好是 [1d12] 月 [1d28] 日。',
    '墙上的挂钟停在凌晨 [1d4]:[1d5][1d9]，钟摆背面刻着一行潦草的拉丁文缩写。',
    '地板缝隙里残留着散发咸腥味的暗绿色黏液，一直延伸向地下室暗门。',
    '留声机没有插电却自己缓缓转动，沙沙声里夹杂着 [1d3+1] 个人的低语。',
    '泛黄的日记本最后一页被撕掉了，用铅笔轻涂能拓印出「不要相信穿风衣的人」。',
    '银质烛台底座松动，拧开后掉出一枚刻着陌生家徽的黄铜钥匙。',
  ],
  随机遭遇: [
    '前方浓雾中出现了 [1d4] 只手持锈剑的骷髅巡逻兵，似乎守着一座塌了一半的石碑。',
    '路边篝火旁坐着一位背着巨大药篓的旅行商人，愿意用稀有情报交换 [1d6+2] 枚银币。',
    '脚下石板突然下陷触发机关！需要立刻通过敏捷或侦查反应，否则受到 [1d4] 点擦伤。',
    '树洞里蜷缩着一只受伤的发光小灵猫，靠近时能感受到微弱的治愈魔力。',
  ],
});

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export function sanitizeDeckFileName(rawName = '') {
  const base = path.basename(String(rawName || '').trim());
  if (!base || base.includes('\0') || base === '.' || base === '..') {
    throw new Error('牌堆文件名不能为空');
  }
  const extMatch = DECK_EXT_RE.exec(base);
  const ext = extMatch ? extMatch[0].toLowerCase() : '.json';
  const stemRaw = extMatch ? base.slice(0, -extMatch[0].length) : base;
  const safeStem = stemRaw
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 64);
  if (!safeStem) {
    throw new Error('牌堆文件名不合法');
  }
  return `${safeStem}${ext}`;
}

/**
 * 解析海豹 JSON / YAML 牌堆文本并校验结构。
 */
export function parseSealDeckContent(rawText, fileName = 'deck.json') {
  const str = String(rawText ?? '').replace(/^\uFEFF/, '');
  if (!str.trim()) {
    throw new Error('牌堆文件内容为空');
  }
  if (Buffer.byteLength(str, 'utf8') > MAX_DECK_FILE_BYTES) {
    throw new Error('牌堆文件体积超过 2MB 安全上限');
  }
  const isYaml = /\.ya?ml$/i.test(String(fileName || ''));
  let parsed = null;
  if (!isYaml) {
    try {
      parsed = JSON.parse(str);
    } catch (jsonErr) {
      // 允许无后缀或误标后缀的合法 YAML 回退解析
      try {
        parsed = yaml.load(str, { schema: yaml.JSON_SCHEMA });
      } catch {
        throw new Error(`JSON 牌堆解析失败：${jsonErr?.message ?? String(jsonErr)}`);
      }
    }
  } else {
    try {
      parsed = yaml.load(str, { schema: yaml.DEFAULT_SCHEMA });
    } catch (yamlErr) {
      throw new Error(`YAML 牌堆解析失败：${yamlErr?.message ?? String(yamlErr)}`);
    }
  }

  if (!isPlainObject(parsed)) {
    throw new Error('牌堆顶层必须是键值对象（每个牌组对应字符串数组）');
  }

  const meta = {
    title: String(parsed._title || parsed.title || parsed._name || '').trim().slice(0, 80),
    author: String(parsed._author || parsed.author || '').trim().slice(0, 60),
    version: String(parsed._version || parsed.version || '1.0').trim().slice(0, 32),
    brief: String(parsed._brief || parsed.brief || parsed._desc || '').trim().slice(0, 240),
  };

  const groups = new Map();
  const publicKeys = [];
  const hiddenKeys = [];

  for (const [rawKey, rawVal] of Object.entries(parsed)) {
    const key = String(rawKey || '').trim();
    if (!key) continue;
    if (!Array.isArray(rawVal)) continue;
    if (groups.size >= MAX_GROUPS_PER_DECK) break;

    const items = [];
    for (const entry of rawVal.slice(0, MAX_ITEMS_PER_GROUP)) {
      if (typeof entry === 'string') {
        items.push(entry);
      } else if (typeof entry === 'number' || typeof entry === 'boolean') {
        items.push(String(entry));
      }
    }
    if (items.length === 0) continue;
    groups.set(key, items);
    if (key.startsWith('_')) hiddenKeys.push(key);
    else publicKeys.push(key);
  }

  if (groups.size === 0) {
    throw new Error('牌堆中未找到任何有效的字符串数组牌组');
  }

  return { meta, groups, publicKeys, hiddenKeys };
}

/**
 * 解析海豹权重前缀：
 * - `::3::内容` / `::[1d4]::内容`
 * - `[::2::]内容`
 */
export function parseWeightedDeckItem(rawItem, evalRollTotal) {
  const s = String(rawItem ?? '');
  let weightSpec = '';
  let body = s;

  const m1 = /^::([^:]+)::([\s\S]*)$/.exec(s);
  if (m1) {
    weightSpec = m1[1].trim();
    body = m1[2];
  } else {
    const m2 = /^\[\s*::([^:\]]+)::\s*\]([\s\S]*)$/.exec(s);
    if (m2) {
      weightSpec = m2[1].trim();
      body = m2[2];
    }
  }

  if (!weightSpec) {
    return { weight: 1, body };
  }
  if (/^\d+$/.test(weightSpec)) {
    return { weight: Math.max(0, Math.min(1_000_000, Number(weightSpec))), body };
  }
  const diceMatch = /^\[?([^\[\]]+)\]?$/.exec(weightSpec);
  if (diceMatch && typeof evalRollTotal === 'function') {
    try {
      const n = Number(evalRollTotal(diceMatch[1]));
      if (Number.isFinite(n)) {
        return { weight: Math.max(0, Math.min(1_000_000, Math.round(n))), body };
      }
    } catch {}
  }
  return { weight: 1, body };
}

function defaultEvalRoll(expr) {
  const m = /^(\d*)d(\d+)([+-]\d+)?$/i.exec(String(expr || '').trim());
  if (!m) return null;
  const cnt = Math.min(100, Math.max(1, Number(m[1] || 1)));
  const sides = Math.min(10000, Math.max(1, Number(m[2] || 6)));
  const mod = m[3] ? Number(m[3]) : 0;
  let sum = mod;
  for (let i = 0; i < cnt; i += 1) sum += randomInt(1, sides + 1);
  return sum;
}

/**
 * 创建海豹兼容牌堆管理器（持久化于 `<stateDir>/trpg-decks/`）。
 */
export function createTrpgDeckManager(stateDir, { rollDiceExpression = null } = {}) {
  const decksDir = path.join(stateDir, 'trpg-decks');
  let deckRecords = []; // [{ id, fileName, builtin, sha256, meta, groups, publicKeys, hiddenKeys }]
  let mergedGroups = new Map(); // groupKey -> { items, deckId, hidden }

  const evalRollTotal = (expr) => {
    const clean = String(expr || '').trim();
    if (!clean) return null;
    if (typeof rollDiceExpression === 'function') {
      const r = rollDiceExpression(clean);
      if (Array.isArray(r.total)) return r.total.reduce((a, b) => a + b, 0);
      return Number(r.total);
    }
    return defaultEvalRoll(clean);
  };

  function rebuildMergedIndex(records) {
    const nextMerged = new Map();
    for (const rec of records) {
      for (const [k, items] of rec.groups.entries()) {
        nextMerged.set(k, {
          items,
          deckId: rec.id,
          deckTitle: rec.meta.title || rec.fileName,
          hidden: k.startsWith('_'),
        });
      }
    }
    deckRecords = records;
    mergedGroups = nextMerged;
  }

  function reload() {
    const records = [];
    // 1. 内置基础牌堆垫底（用户同名牌组可无缝覆盖）
    const builtinParsed = parseSealDeckContent(JSON.stringify(BUILTIN_STARTER_DECK_RAW), 'builtin.json');
    records.push({
      id: '_builtin',
      fileName: 'builtin-starter.json',
      builtin: true,
      sha256: createHash('sha256').update(JSON.stringify(BUILTIN_STARTER_DECK_RAW)).digest('hex').slice(0, 12),
      ...builtinParsed,
    });

    // 2. 扫描自定义 JSON / YAML 牌堆目录
    if (fs.existsSync(decksDir)) {
      let entries = [];
      try {
        entries = fs.readdirSync(decksDir, { withFileTypes: true })
          .filter((e) => e.isFile() && DECK_EXT_RE.test(e.name) && !e.name.startsWith('.'))
          .sort((a, b) => a.name.localeCompare(b.name));
      } catch {}

      for (const ent of entries) {
        const full = path.join(decksDir, ent.name);
        try {
          const stat = fs.statSync(full);
          if (stat.size <= 0 || stat.size > MAX_DECK_FILE_BYTES) continue;
          const raw = fs.readFileSync(full, 'utf8');
          const parsed = parseSealDeckContent(raw, ent.name);
          const sha256 = createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 12);
          records.push({
            id: ent.name,
            fileName: ent.name,
            builtin: false,
            sha256,
            ...parsed,
          });
        } catch {}
      }
    }

    rebuildMergedIndex(records);
    return listDecks();
  }

  reload();

  function listDecks() {
    return deckRecords.map((r) => ({
      id: r.id,
      fileName: r.fileName,
      builtin: r.builtin,
      sha256: r.sha256,
      title: r.meta.title || r.fileName,
      author: r.meta.author || '',
      version: r.meta.version || '1.0',
      brief: r.meta.brief || '',
      publicKeys: [...r.publicKeys],
      hiddenKeyCount: r.hiddenKeys.length,
      groupCount: r.groups.size,
    }));
  }

  function listPublicKeys(deckQuery = '') {
    const q = String(deckQuery || '').trim().toLowerCase();
    if (q) {
      const target = deckRecords.find(
        (r) => r.id.toLowerCase() === q
          || r.fileName.toLowerCase() === q
          || (r.meta.title && r.meta.title.toLowerCase().includes(q)),
      );
      if (!target) return { foundDeck: false, keys: [] };
      return { foundDeck: true, deckTitle: target.meta.title || target.fileName, keys: [...target.publicKeys] };
    }
    const keys = [];
    for (const [k, info] of mergedGroups.entries()) {
      if (!info.hidden) keys.push(k);
    }
    return { foundDeck: true, deckTitle: '', keys };
  }

  function saveDeckFile({ fileName, content }) {
    const safeName = sanitizeDeckFileName(fileName);
    const rawStr = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
    const parsed = parseSealDeckContent(rawStr, safeName);
    fs.mkdirSync(decksDir, { recursive: true });
    const dst = path.join(decksDir, safeName);
    const tmp = `${dst}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, rawStr, 'utf8');
    fs.renameSync(tmp, dst);
    reload();
    return {
      id: safeName,
      fileName: safeName,
      title: parsed.meta.title || safeName,
      publicKeys: parsed.publicKeys,
      hiddenKeyCount: parsed.hiddenKeys.length,
    };
  }

  function deleteDeckFile(idOrFileName) {
    const clean = String(idOrFileName || '').trim();
    if (!clean || clean === '_builtin') {
      throw new Error('内置基础牌堆不可删除（上传同名牌组可直接覆盖对应词条）');
    }
    const safeName = sanitizeDeckFileName(clean);
    const target = path.join(decksDir, safeName);
    if (!fs.existsSync(target)) return false;
    fs.unlinkSync(target);
    reload();
    return true;
  }

  function pickOneFromGroup(groupKey, usedPools, withReplacement = false) {
    const group = mergedGroups.get(groupKey);
    if (!group || !group.items.length) return null;
    const totalCount = group.items.length;

    let usedSet = null;
    if (!withReplacement) {
      usedSet = usedPools.get(groupKey);
      if (!usedSet) {
        usedSet = new Set();
        usedPools.set(groupKey, usedSet);
      }
      if (usedSet.size >= totalCount) {
        usedSet.clear();
      }
    }

    const candidates = [];
    let weightSum = 0;
    for (let idx = 0; idx < totalCount; idx += 1) {
      if (usedSet && usedSet.has(idx)) continue;
      const parsed = parseWeightedDeckItem(group.items[idx], evalRollTotal);
      if (parsed.weight <= 0) continue;
      candidates.push({ idx, weight: parsed.weight, body: parsed.body });
      weightSum += parsed.weight;
    }

    if (candidates.length === 0) {
      if (usedSet && usedSet.size > 0) {
        usedSet.clear();
        return pickOneFromGroup(groupKey, usedPools, true);
      }
      const fallback = parseWeightedDeckItem(group.items[0], evalRollTotal);
      return fallback.body;
    }

    let roll = weightSum > 1 ? randomInt(0, weightSum) : 0;
    let chosen = candidates[candidates.length - 1];
    for (const cand of candidates) {
      if (roll < cand.weight) {
        chosen = cand;
        break;
      }
      roll -= cand.weight;
    }
    if (usedSet) usedSet.add(chosen.idx);
    return chosen.body;
  }

  function expandTemplate(rawTemplate, ctx, depth = 0) {
    if (depth > MAX_TEMPLATE_DEPTH) return String(rawTemplate ?? '');
    let out = String(rawTemplate ?? '').replace(/\\n/g, '\n');

    // 1. 玩家变量与海豹 #{DRAW-牌组} 语法
    out = out.replace(/#\{DRAW-([^{}\r\n]+)\}/gi, (_m, gName) => {
      const key = String(gName || '').trim();
      if (!mergedGroups.has(key)) return _m;
      const picked = pickOneFromGroup(key, ctx.usedPools, false);
      return picked === null ? _m : expandTemplate(picked, ctx, depth + 1);
    });

    // 2. 海豹 {牌组}（不放回）与 {%牌组}（放回）以及 {$t玩家} 变量
    out = out.replace(/\{([^{}\r\n]{1,64})\}/g, (full, innerRaw) => {
      const inner = String(innerRaw || '').trim();
      if (!inner) return full;
      if (/^(?:\$t玩家|\$t角色名|\$t昵称|nick|player)$/i.test(inner)) {
        return ctx.playerName;
      }
      const isReplace = inner.startsWith('%');
      const targetKey = isReplace ? inner.slice(1).trim() : inner;
      if (targetKey && mergedGroups.has(targetKey)) {
        const picked = pickOneFromGroup(targetKey, ctx.usedPools, isReplace);
        return picked === null ? full : expandTemplate(picked, ctx, depth + 1);
      }
      if (/^(?:\d*d\d+|[bp]\d*)/i.test(inner)) {
        try {
          const val = evalRollTotal(inner);
          if (Number.isFinite(val)) return String(val);
        } catch {}
      }
      return full;
    });

    // 3. 海豹方括号内联掷骰（如 [1d100]、[2d6+3]）
    out = out.replace(/\[(\d*d\d+(?:(?:kh|kl|k)\d+)?(?:[+-]\d+(?:d\d+)?)?|[bp]\d*)\]/gi, (full, expr) => {
      try {
        const val = evalRollTotal(expr);
        return Number.isFinite(val) ? String(val) : full;
      } catch {
        return full;
      }
    });

    return out;
  }

  /**
   * 抽取指定牌组（单次调用内多抽 `count` 默认不放回）。
   */
  function draw(groupKey, { count = 1, playerName = '调查员' } = {}) {
    const key = String(groupKey || '').trim();
    if (!key) throw new Error('请指定要抽取的牌组名称，发送 .draw keys 查看全部可用牌组');
    const n = Math.max(1, Math.min(10, Math.round(Number(count) || 1)));

    let targetKey = mergedGroups.has(key) ? key : '';
    if (!targetKey) {
      const low = key.toLowerCase();
      for (const k of mergedGroups.keys()) {
        if (!k.startsWith('_') && k.toLowerCase() === low) {
          targetKey = k;
          break;
        }
      }
    }
    if (!targetKey) {
      const suggestions = [...mergedGroups.keys()]
        .filter((k) => !k.startsWith('_') && (k.includes(key) || key.includes(k)))
        .slice(0, 5);
      const hint = suggestions.length
        ? `（猜你想抽：${suggestions.join('、')}）`
        : '（可发送 .draw keys 查看当前可用牌组）';
      throw new Error(`未找到牌组「${key}」${hint}`);
    }

    const usedPools = new Map();
    const ctx = { usedPools, playerName: String(playerName || '调查员').trim() || '调查员' };
    const results = [];
    for (let i = 0; i < n; i += 1) {
      const rawPicked = pickOneFromGroup(targetKey, usedPools, false);
      results.push(expandTemplate(rawPicked ?? '', ctx, 0));
    }
    return { key: targetKey, count: n, results };
  }

  /**
   * 处理群聊/私聊 `.draw` 指令。
   */
  function handleDrawCommand(restRaw = '', { playerName = '调查员', isOwner = false } = {}) {
    const rest = String(restRaw || '').trim();
    if (!rest || /^help$/i.test(rest)) {
      const pub = listPublicKeys().keys;
      return {
        handled: true,
        publicReply: [
          '🃏 海豹兼容牌堆指令速查（0-Token 真随机）：',
          '• .draw <牌组名> [次数] 或 .draw <N>#<牌组名>：不放回抽牌（如 .draw 塔罗牌、.draw 3#调查线索、.draw 今天吃什么）',
          '• .draw keys [牌堆名]：查看当前可抽取的公开牌组',
          '• .draw list：查看已装载的 JSON / YAML 牌堆文件',
          '• .draw reload：热重载牌堆目录',
          `当前可直接抽取：${pub.slice(0, 12).join('、')}${pub.length > 12 ? ` 等 ${pub.length} 组` : ''}`,
        ].join('\n'),
      };
    }

    if (/^list$/i.test(rest)) {
      const decks = listDecks();
      const rows = decks.map((d) => `• ${d.title} (${d.fileName}, v${d.version}${d.author ? ` by ${d.author}` : ''})：公开牌组 ${d.publicKeys.length} 个`);
      return {
        handled: true,
        publicReply: `🗂️ 当前已装载牌堆（共 ${decks.length} 个）：\n${rows.join('\n')}`,
      };
    }

    if (/^keys(?:\s+(.+))?$/i.test(rest)) {
      const m = /^keys(?:\s+(.+))?$/i.exec(rest);
      const q = m?.[1]?.trim() || '';
      const res = listPublicKeys(q);
      if (!res.foundDeck) {
        return { handled: true, publicReply: `⚠️ 未找到匹配的牌堆「${q}」，可发 .draw list 查看已加载牌堆。` };
      }
      return {
        handled: true,
        publicReply: `🃏 ${res.deckTitle ? `牌堆「${res.deckTitle}」的` : '全部'}可抽取牌组（共 ${res.keys.length} 个）：\n${res.keys.join('、') || '（空）'}`,
      };
    }

    if (/^reload$/i.test(rest)) {
      if (!isOwner) {
        return { handled: true, publicReply: '⚠️ 仅骰主/管理员可执行 .draw reload（也可在控制台一键上传牌堆自动热生效）。' };
      }
      const decks = reload();
      const pub = listPublicKeys().keys;
      return {
        handled: true,
        publicReply: `✅ 已热重载 ${decks.length} 个牌堆文件，共 ${pub.length} 个公开可抽牌组。`,
      };
    }

    // 解析次数：支持 `.draw 3#塔罗牌`、`.draw 塔罗牌 3`、`.draw 塔罗牌`
    let count = 1;
    let groupKey = rest;
    const hashM = /^(\d+)\s*#\s*(.+)$/.exec(rest);
    if (hashM) {
      count = Number(hashM[1]);
      groupKey = hashM[2].trim();
    } else {
      const tailM = /^(.+?)\s+(\d+)$/.exec(rest);
      if (tailM && !mergedGroups.has(rest)) {
        groupKey = tailM[1].trim();
        count = Number(tailM[2]);
      }
    }
    if (!Number.isInteger(count) || count < 1 || count > 10) {
      return { handled: true, publicReply: '⚠️ 单次抽牌数量需在 1~10 之间（如 .draw 3#塔罗牌）。' };
    }

    try {
      const drawn = draw(groupKey, { count, playerName });
      const body = drawn.count === 1
        ? drawn.results[0]
        : '\n' + drawn.results.map((line, i) => `#${i + 1}: ${line}`).join('\n');
      return {
        handled: true,
        publicReply: `🃏 ${playerName} 抽取「${drawn.key}」：${body}`,
      };
    } catch (err) {
      return { handled: true, publicReply: `⚠️ ${err?.message ?? String(err)}` };
    }
  }

  return {
    decksDir,
    reload,
    listDecks,
    listPublicKeys,
    saveDeckFile,
    deleteDeckFile,
    draw,
    handleDrawCommand,
  };
}
