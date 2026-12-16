/**
 * 海豹核心（SealDice）兼容：小队面板 (.team) + 随机姓名生成 (.name / .namednd) + 同群多骰避让 (.botlist)
 * (src/trpg-team-and-names.js)
 *
 * 全程使用 node:crypto randomInt 真随机，零外部依赖。
 */

import { randomInt } from 'node:crypto';

function pickOne(arr) {
  return arr[randomInt(0, arr.length)];
}

// ── 1. 中 / 英 / 日 & D&D 5e 多族裔真随机姓名库 ──────────────────────────────

const CN_SURNAMES = Object.freeze([
  '林', '沈', '顾', '陆', '苏', '周', '陈', '叶', '白', '江', '秦', '谢', '温', '许', '唐', '宋',
  '程', '孟', '裴', '萧', '韩', '楚', '梁', '闻', '夏', '方', '魏', '徐', '何', '钟', '贺', '姜',
]);
const CN_MALE_GIVEN = Object.freeze([
  '默', '怀瑾', '知行', '景行', '云深', '泽川', '书白', '砚秋', '承宇', '明远', '季安', '定山',
  '长风', '宴清', '时叙', '修远', '敬之', '嘉言', '牧野', '鹤轩', '闻洲', '彦博', '廷玉', '振声',
]);
const CN_FEMALE_GIVEN = Object.freeze([
  '清欢', '知微', '南星', '晚晴', '芷兰', '疏影', '云舒', '映雪', '青禾', '令仪', '静姝', '明月',
  '若水', '昭宁', '棠梨', '念慈', '书瑶', '清漪', '初夏', '星河', '沁雪', '绾音', '慕晴', '秋水',
]);

const EN_MALE_GIVEN = Object.freeze([
  'Arthur', 'Edward', 'Henry', 'Walter', 'Thomas', 'harold'.replace('h', 'H'), 'Howard', 'Randolph',
  'Victor', 'Julian', 'Nathaniel', 'Edmund', 'Charles', 'Albert', 'Lawrence', 'Raymond', 'Oliver', 'Samuel',
]);
const EN_FEMALE_GIVEN = Object.freeze([
  'Eleanor', 'Clara', 'Evelyn', 'Margaret', 'Beatrice', 'Dorothy', 'Florence', 'Abigail',
  'Charlotte', 'Lillian', 'Vivian', 'Adelaide', 'Miriam', 'Genevieve', 'Sylvia', 'Helena', 'Alice', 'Violet',
]);
const EN_SURNAMES = Object.freeze([
  'Carter', 'Armitage', 'Ward', 'Gilman', 'Derby', 'Peaslee', 'Marsh', 'Olmstead', 'Whateley', 'Pickman',
  'Blackwood', 'Hawthorne', 'Sterling', 'Vance', 'Holloway', 'lancaster'.replace('l', 'L'), 'Pendleton', 'Sinclair',
]);

const JP_SURNAMES = Object.freeze([
  '佐藤', '神崎', '白石', '九条', '星野', '早川', '桐生', '藤原', '黑泽', '高桥', '风间', '秋山',
  '橘', '浅野', '天海', '西园寺', '东云', '月岛', '如月', '一之濑',
]);
const JP_MALE_GIVEN = Object.freeze([
  '悠真', '朔夜', '苍真', '莲', '慎司', '透', '直哉', '翔太', '明彦', '晴人', '圭吾', '谅', '司', '奏多',
]);
const JP_FEMALE_GIVEN = Object.freeze([
  '葵', '诗织', '美咲', '千寻', '凛', '雪乃', '绫音', '纱雾', '澪', '琴叶', '日向', '真白', '萤', '明日香',
]);

const DND_RACES = Object.freeze({
  human: {
    label: '人类',
    aliases: ['人类', 'human', 'hum', '人族'],
    male: ['Alaric', 'Garrick', 'Roland', 'Marcus', 'Cedric', 'Bram', 'Kaelen', 'Darian', 'Theron', 'Lucian'],
    female: ['Lyra', 'Seraphina', 'Rowena', 'Elena', 'Valeria', 'Isolde', 'Talia', 'Freya', 'Cassandra', 'Mira'],
    surname: ['Stormwind', 'Ironwood', 'Brightwater', 'Ravencrest', 'Ashford', 'Highmore', 'Silverhand', 'Crowley'],
  },
  elf: {
    label: '精灵',
    aliases: ['精灵', 'elf', '半精灵', '高精灵', '木精灵'],
    male: ['Aelar', 'Theren', 'Erevan', 'Quarion', 'Soveliss', 'Ivellios', 'Thamior', 'Laucian', 'caladrel'.replace('c', 'C')],
    female: ['Adrie', 'Lia', 'Shava', 'Thia', 'Sariel', 'Naivara', 'Quelenna', 'Keyleth', 'Aerith'],
    surname: ['Amakiir (宝石之花)', 'Galanodel (月语)', 'Holimion (钻露)', 'Liadon (银叶)', 'Siannodel (月溪)', 'Ilphelkiir (花蕾)'],
  },
  dwarf: {
    label: '矮人',
    aliases: ['矮人', 'dwarf', '丘陵矮人', '山地矮人'],
    male: ['Thorin', 'Bruenor', 'Baern', 'Eberk', 'Rurik', 'Tordek', 'Ulfgar', 'Barendd', 'Harbek'],
    female: ['Amber', 'Artin', 'Diesa', 'Eldeth', 'Kathra', 'Mardred', 'Riswynn', 'Vistra', 'Helja'],
    surname: ['Battlehammer (战锤)', 'Ironfist (铁拳)', 'Fireforge (火炉)', 'Stonehelm (石盔)', 'Frostbeard (霜须)', 'Dankil'],
  },
  halfling: {
    label: '半身人',
    aliases: ['半身人', 'halfling', '霍比特'],
    male: ['Alton', 'Cade', 'Corrin', 'Eldon', 'Finnan', 'Lyle', 'Milo', 'Osborn', 'Perrin', 'Roscoe'],
    female: ['Andry', 'Bree', 'Callie', 'Cora', 'Euphemia', 'Jillian', 'Lavinia', 'Merla', 'Portia', 'Verna'],
    surname: ['Brushgather', 'Goodbarrel (好酒桶)', 'Greenbottle (绿瓶)', 'High-hill', 'Tealeaf (茶叶)', 'Thorngage'],
  },
  orc: {
    label: '半兽人',
    aliases: ['兽人', '半兽人', 'orc', 'halforc'],
    male: ['Dench', 'Feng', 'Gell', 'Henk', 'Holg', 'Imsh', 'Keth', 'Krusk', 'Mhurren', 'Ront', 'Shump', 'Thokk'],
    female: ['Baggi', 'Emen', 'Engong', 'Kansif', 'Myev', 'Neega', 'Ovak', 'Ownka', 'Shautha', 'Vola', 'Yevelda'],
    surname: ['血斧', '碎颅', '灰狼', '裂岩', '铁牙', '黑鬃'],
  },
  dragonborn: {
    label: '龙裔',
    aliases: ['龙裔', 'dragonborn', 'dragon', '龙人'],
    male: ['Arjhan', 'Balasar', 'Bharash', 'Donaar', 'Ghesh', 'Heskan', 'Kriv', 'Medrash', 'Nadarr', 'Rhogar'],
    female: ['Akra', 'Biri', 'Daar', 'Farideh', 'Harann', 'Havilar', 'Jheri', 'Kava', 'Korinn', 'Mishann'],
    surname: ['Clethtinthiallor', 'Daardendrian', 'Delmirev', 'Drachedandion', 'Kerrhylon', 'Myastan', 'Turnuroth'],
  },
  tiefling: {
    label: '提夫林',
    aliases: ['提夫林', 'tiefling', '魔裔'],
    male: ['Akmenos', 'Amnon', 'Barakas', 'Damakos', 'Ekemon', 'Iados', 'Kairon', 'Leucis', 'Melech', 'Mordai'],
    female: ['Akta', 'Anakis', 'Bryseis', 'Criella', 'Damaia', 'Ea', 'Kallista', 'Lerissa', 'Makaria', 'Nemeia'],
    surname: ['理念名·咏叹(Chant)', '理念名·绝望(Despair)', '理念名·荣耀(Glory)', '理念名·虔敬(Reverence)', '理念名·悲恸(Sorrow)', '理念名·苦旅(Quest)'],
  },
});

function genCultureName(lang = 'cn', gender = '') {
  const g = gender || (randomInt(0, 2) === 0 ? 'm' : 'f');
  if (lang === 'en') {
    const first = g === 'm' ? pickOne(EN_MALE_GIVEN) : pickOne(EN_FEMALE_GIVEN);
    return `${first} ${pickOne(EN_SURNAMES)}`;
  }
  if (lang === 'jp') {
    const first = g === 'm' ? pickOne(JP_MALE_GIVEN) : pickOne(JP_FEMALE_GIVEN);
    return `${pickOne(JP_SURNAMES)} ${first}`;
  }
  const first = g === 'm' ? pickOne(CN_MALE_GIVEN) : pickOne(CN_FEMALE_GIVEN);
  return `${pickOne(CN_SURNAMES)}${first}`;
}

function genDndName(raceKey = '', gender = '') {
  const keys = Object.keys(DND_RACES);
  const rk = raceKey && DND_RACES[raceKey] ? raceKey : pickOne(keys);
  const info = DND_RACES[rk];
  const g = gender || (randomInt(0, 2) === 0 ? 'm' : 'f');
  const first = g === 'm' ? pickOne(info.male) : pickOne(info.female);
  return `${first} · ${pickOne(info.surname)} [${info.label}${g === 'm' ? '♂' : '♀'}]`;
}

/**
 * 处理 `.name` 与 `.namednd` 指令。
 */
export function handleNameGeneratorCommand(cmd, rawArgs = '') {
  const tokens = String(rawArgs || '').trim().split(/\s+/).filter(Boolean);
  if (tokens[0]?.toLowerCase() === 'help') {
    return {
      handled: true,
      publicReply: [
        '🎭 随机调查员 / NPC 姓名生成：',
        '• .name [cn|en|jp] [男|女] [数量1~10]：生成中文 / 1920s 欧美 / 日式随机姓名（默认生成 5 个）',
        '• .namednd [人类|精灵|矮人|半身人|兽人|龙裔|提夫林] [男|女] [数量1~10]：生成 D&D 5e 奇幻族裔姓名',
      ].join('\n'),
    };
  }

  let count = 5;
  let gender = '';
  let lang = 'cn';
  let raceKey = '';

  for (const tok of tokens) {
    const low = tok.toLowerCase();
    if (/^\d{1,2}$/.test(low)) {
      count = Math.max(1, Math.min(10, Number(low)));
      continue;
    }
    if (['男', '男性', 'm', 'male'].includes(low)) {
      gender = 'm';
      continue;
    }
    if (['女', '女性', 'f', 'female'].includes(low)) {
      gender = 'f';
      continue;
    }
    if (cmd === 'namednd') {
      for (const [rk, info] of Object.entries(DND_RACES)) {
        if (info.aliases.some((a) => a.toLowerCase() === low || low.includes(a.toLowerCase()))) {
          raceKey = rk;
          break;
        }
      }
      continue;
    }
    if (['cn', 'zh', '中', '中文', '中国'].includes(low)) lang = 'cn';
    else if (['en', 'us', 'uk', '英', '英文', '欧美', '外国'].includes(low)) lang = 'en';
    else if (['jp', 'ja', '日', '日文', '日本', '日式'].includes(low)) lang = 'jp';
    else if (low === 'dnd') return handleNameGeneratorCommand('namednd', tokens.filter((x) => x !== tok).join(' '));
  }

  const names = [];
  const seen = new Set();
  for (let i = 0; i < count * 3 && names.length < count; i += 1) {
    const candidate = cmd === 'namednd' ? genDndName(raceKey, gender) : genCultureName(lang, gender);
    if (!seen.has(candidate)) {
      seen.add(candidate);
      names.push(candidate);
    }
  }

  if (cmd === 'namednd') {
    const label = raceKey ? DND_RACES[raceKey].label : '混合族裔';
    return {
      handled: true,
      publicReply: `🧝 D&D 随机姓名生成（${label}，共 ${names.length} 个）：\n${names.map((n, i) => `${i + 1}. ${n}`).join('\n')}`,
    };
  }

  const langLabel = lang === 'en' ? '1920s 欧美' : (lang === 'jp' ? '日式' : '中文');
  const genderLabel = gender === 'm' ? ' · 男' : (gender === 'f' ? ' · 女' : '');
  return {
    handled: true,
    publicReply: `🎭 随机姓名生成（${langLabel}${genderLabel}）：${names.join('、')}`,
  };
}

// ── 2. 海豹 `.team` 调查员/冒险者小队面板与全队批量检定 ──────────────────────

export function handleTeamCommand({
  cleanedRest = '',
  targets = [],
  sessionKey = '',
  userId = '',
  senderName = '',
  store,
  activeRuleSet = 'coc7',
  batchCheckFn = null,
}) {
  const parts = String(cleanedRest || '').trim().split(/\s+/).filter(Boolean);
  const sub = (parts[0] || 'list').toLowerCase();
  const tail = parts.slice(1).join(' ').trim();

  if (sub === 'help') {
    return {
      handled: true,
      publicReply: [
        '🛡️ 跑团小队管理（.team）：',
        '• .team（或 .team list）：一屏查看全队实时 HP / 护盾 / SAN / AC / 敏捷顺位',
        '• .team join / .team add @队友1 @队友2：将自己或被 @ 群友加入当前会话小队',
        '• .team rm [@队友] / .team clr：移出成员或清空本群小队',
        '• .team draw（或 .team rand）：真随机点名一位小队成员（KP 抽倒霉蛋专用）',
        '• .team call [召唤附言]：呼叫集结全队成员',
        '• .team ra <技能>（或 .team rc <技能>）：KP 一键为全队所有已录卡成员批量过检定（如 .team ra 聆听）',
      ].join('\n'),
    };
  }

  if (sub === 'add' || sub === 'join') {
    const toAdd = targets.length > 0
      ? targets
      : [{ userId: String(userId || '').trim(), name: String(senderName || userId || '调查员').trim() }];
    const addedNames = [];
    for (const t of toAdd) {
      if (!t.userId) continue;
      const sheet = store?.getSheet?.(sessionKey, t.userId);
      const display = String(sheet?.customName || sheet?.name || t.name || t.userId).trim();
      store?.addTeamMember?.(sessionKey, { userId: t.userId, name: display });
      addedNames.push(display);
    }
    const total = store?.listTeamMembers?.(sessionKey)?.length || 0;
    return {
      handled: true,
      publicReply: `🛡️ 已加入小队：${addedNames.join('、')}（当前小队共 ${total} 人，发 .team 查看状态面板）。`,
    };
  }

  if (sub === 'rm' || sub === 'del' || sub === 'remove' || sub === 'leave') {
    const toRm = targets.length > 0 ? targets.map((t) => t.userId) : [String(userId || '').trim()];
    const removed = [];
    for (const uid of toRm) {
      const hit = store?.removeTeamMember?.(sessionKey, uid);
      if (hit) removed.push(hit.name || uid);
    }
    return {
      handled: true,
      publicReply: removed.length
        ? `🛡️ 已从小队移出：${removed.join('、')}`
        : '⚠️ 指定成员不在当前小队中。',
    };
  }

  if (sub === 'clr' || sub === 'clear') {
    store?.clearTeam?.(sessionKey);
    return { handled: true, publicReply: '🛡️ 已清空当前会话的跑团小队名册。' };
  }

  const members = store?.listTeamMembers?.(sessionKey) || [];
  if (!members.length) {
    return {
      handled: true,
      publicReply: '🛡️ 当前会话尚未组建小队，发送 `.team join` 加入，或由 KP 发送 `.team add @队员1 @队员2` 组建！',
    };
  }

  if (sub === 'draw' || sub === 'rand' || sub === 'pick') {
    const chosen = pickOne(members);
    const sheet = store?.getSheet?.(sessionKey, chosen.userId);
    const name = sheet?.customName || sheet?.name || chosen.name || chosen.userId;
    return {
      handled: true,
      publicReply: `🎯 小队随机点名（共 ${members.length} 人）→ 抽中了：【${name}】！`,
    };
  }

  if (sub === 'call' || sub === 'at') {
    const tags = members.map((m) => `@${m.name || m.userId}`).join(' ');
    return {
      handled: true,
      publicReply: `📣 小队集结呼叫${tail ? `（${tail}）` : ''}：\n${tags}`,
    };
  }

  if ((sub === 'ra' || sub === 'rc') && tail && typeof batchCheckFn === 'function') {
    const lines = [`🎲 小队集体「${tail}」检定（${activeRuleSet}）：`];
    for (const m of members) {
      const sheet = store?.getSheet?.(sessionKey, m.userId);
      const disp = String(sheet?.customName || sheet?.name || m.name || m.userId).trim();
      lines.push(`• ${batchCheckFn({ member: m, displayName: disp, skillExpr: tail, activeRuleSet })}`);
    }
    return { handled: true, publicReply: lines.join('\n') };
  }

  // 默认 list / show / status：汇总全队实时人物卡血量、护盾、理智、AC 与敏捷
  const rows = members.map((m, idx) => {
    const sheet = store?.getSheet?.(sessionKey, m.userId);
    const attrs = sheet?.attrs || {};
    const disp = String(sheet?.customName || sheet?.name || m.name || m.userId).trim();
    const badges = [];
    if (attrs.hp !== undefined) {
      const hpPart = attrs.maxhp !== undefined ? `HP ${attrs.hp}/${attrs.maxhp}` : `HP ${attrs.hp}`;
      const thpPart = Number(attrs.thp) > 0 ? `(+${attrs.thp}盾)` : '';
      const warn = Number(attrs.hp) <= 0 ? ' [濒死]' : (attrs.maxhp && attrs.hp <= Math.floor(attrs.maxhp / 3) ? ' [重伤]' : '');
      badges.push(`${hpPart}${thpPart}${warn}`);
    }
    if (attrs.san !== undefined) {
      badges.push(attrs.maxsan !== undefined ? `SAN ${attrs.san}/${attrs.maxsan}` : `SAN ${attrs.san}`);
    }
    if (attrs.mp !== undefined) {
      badges.push(`MP ${attrs.mp}`);
    }
    if (attrs.ac !== undefined) {
      badges.push(`AC ${attrs.ac}`);
    }
    if (attrs.dex !== undefined) {
      badges.push(`DEX ${attrs.dex}`);
    }
    const statText = badges.length ? badges.join(' | ') : '尚未录卡 (.st)';
    return `${idx + 1}. ${disp} — ${statText}`;
  });

  return {
    handled: true,
    publicReply: `🛡️ 当前小队状态面板（共 ${members.length} 人 · 规则 ${activeRuleSet}）：\n${rows.join('\n')}`,
  };
}

// ── 3. 海豹 `.botlist` 同群多骰共存与 `@其他骰娘` 自动避让 ───────────────────

const NON_PROXY_COMMANDS = new Set([
  'bot', 'jrrp', 'log', 'set', 'setcoc', 'setcopy', 'sn', 'pc', 'draw',
  'find', 'help', 'name', 'namednd', 'coc', 'dnd', 'r', 'rh', 'rb', 'rp',
  'ww', 'dx', 'rsr',
]);

/**
 * 判断入站消息是否应因同群多骰规则静默避让：
 * 1. 发送者本身在当前群 `.botlist` 机器人名单内 → 100% 忽略（严防双骰死循环互刷）；
 * 2. 消息以 `@某人` 开头且未 `@本骰`（如 `@海豹2号 .bot on` 或 `@海豹2号 .r d100`）→ 100% 忽略；
 * 3. 非代骰类指令（如 `.bot on @其他骰`、`.jrrp @其他骰`、`.log new @其他骰`）携带了非自身的 `@目标` → 100% 忽略。
 */
export function shouldSilenceTrpgForBotCollision({
  rawText = '',
  cmd = '',
  senderUserId = '',
  sessionKey = '',
  mentions = [],
  explicitAtSelf = false,
  store = null,
}) {
  const uid = String(senderUserId || '').trim();
  if (uid && store?.isBotListed?.(sessionKey, uid)) {
    return true;
  }
  const trimmed = String(rawText || '').trim();
  // 消息开头显式 @ 了其他群成员/其他骰子，而没有 @ 本机器人
  if (!explicitAtSelf && /^(?:@[^\s]+|\[CQ:at,qq=\d+[^\]]*\])\s*[.。]/i.test(trimmed)) {
    return true;
  }
  if (!explicitAtSelf && cmd && NON_PROXY_COMMANDS.has(cmd) && Array.isArray(mentions) && mentions.length > 0) {
    return true;
  }
  return false;
}

/**
 * 当玩家发送 `@本骰娘 .bot on` 或 `@本骰娘 .r d100` 时，安全剥离前导 `@本骰娘` 前缀以进入点号指令解析。
 */
export function unwrapLeadingAtSelfCommand(plainText = '', explicitAtSelf = false) {
  const s = String(plainText || '').trim();
  if (!s) return '';
  if (s[0] === '.' || s[0] === '。') return s;
  if (!explicitAtSelf) return s;
  const m = /^(?:(?:@[^\s]+|\[CQ:at,[^\]]+\])\s*)+([.。][\s\S]+)$/.exec(s);
  return m ? m[1].trim() : s;
}

export function handleBotListCommand({
  cleanedRest = '',
  targets = [],
  sessionKey = '',
  isOwner = false,
  store,
}) {
  const parts = String(cleanedRest || '').trim().split(/\s+/).filter(Boolean);
  const sub = (parts[0] || 'list').toLowerCase();

  if (sub === 'list' || sub === 'show') {
    const list = store?.listBotList?.(sessionKey) || [];
    if (!list.length) {
      return {
        handled: true,
        publicReply: '🤖 当前群尚未登记同群其他骰娘（发送 `.botlist add @其他骰子` 可防撞车与互刷）。',
      };
    }
    return {
      handled: true,
      publicReply: `🤖 当前群已登记避让的其他骰娘/机器人（共 ${list.length} 个）：\n${list.map((b, i) => `${i + 1}. ${b.name ? `${b.name} (${b.userId})` : b.userId}`).join('\n')}`,
    };
  }

  if (sub === 'add') {
    const candidates = [...targets];
    for (const tok of parts.slice(1)) {
      if (/^\d{4,20}$/.test(tok) && !candidates.some((c) => c.userId === tok)) {
        candidates.push({ userId: tok, name: '' });
      }
    }
    if (!candidates.length) {
      return { handled: true, publicReply: '⚠️ 用法：.botlist add @其他骰子（或 .botlist add <QQ号>）' };
    }
    for (const c of candidates) {
      store?.addBotListEntry?.(sessionKey, c.userId, c.name);
    }
    return {
      handled: true,
      publicReply: `🤖 已将 ${candidates.map((c) => c.name || c.userId).join('、')} 加入本群机器人避让名单（将自动忽略其发送的一切指令）。`,
    };
  }

  if (sub === 'rm' || sub === 'del') {
    const ids = [...targets.map((t) => t.userId), ...parts.slice(1).filter((x) => /^\d{4,20}$/.test(x))];
    if (!ids.length) {
      return { handled: true, publicReply: '⚠️ 用法：.botlist rm @其他骰子（或 QQ 号）' };
    }
    let removedCount = 0;
    for (const id of ids) {
      if (store?.removeBotListEntry?.(sessionKey, id)) removedCount += 1;
    }
    return {
      handled: true,
      publicReply: removedCount > 0 ? `🤖 已从本群机器人名单移除 ${removedCount} 个账号。` : '⚠️ 指定账号不在本群机器人名单中。',
    };
  }

  if (sub === 'clr' || sub === 'clear') {
    if (!isOwner) {
      return { handled: true, publicReply: '⚠️ 仅管理员/骰主可执行 .botlist clr 清空机器人避让名单。' };
    }
    store?.clearBotList?.(sessionKey);
    return { handled: true, publicReply: '🤖 已清空本群机器人避让名单。' };
  }

  return {
    handled: true,
    publicReply: '🤖 同群多骰避让用法：.botlist list | .botlist add @其他骰娘 | .botlist rm @其他骰娘 | .botlist clr',
  };
}
