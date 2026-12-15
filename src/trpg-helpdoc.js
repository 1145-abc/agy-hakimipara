/**
 * 海豹核心（SealDice）兼容 0-Token 跑团规则速查词典引擎 (src/trpg-helpdoc.js)
 *
 * 支持：
 * 1. 开箱内置 55+ 条 CoC 7 版（技能/战斗/理智/疯狂/恐惧症/躁狂症）与 D&D 5e SRD（法术/状态/动作/休息）速查词条
 * 2. 兼容海豹自定义词典包热加载（<stateDir>/trpg-docs/*.json, *.yaml, *.yml），支持键值映射格式与结构化 entries 数组格式
 * 3. 零依赖本地 BM25 + CJK 双字切分（Bigram）+ 别名权重评分：高置信度榜首直出详情，多候选时列出编号速查列表并支持 `.find #序号`
 */

import fs from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';

const MAX_DOC_FILE_BYTES = 2 * 1024 * 1024;

export const BUILTIN_TRPG_HELPDOCS = Object.freeze([
  // ── CoC 7 核心规则与技能 ───────────────────────────────────────────────────
  {
    title: '侦查',
    group: 'coc7',
    aliases: ['Spot Hidden', '观察', '搜查'],
    tags: ['技能', '调查', '感知'],
    content: '【CoC7 技能 · 侦查 (基础 25%)】发现隐藏线索、密门、潜伏敌人、血迹或可疑突起物。孤注一掷失败常见后果：惊动暗处潜伏者或误触机关。指令：.ra 侦查',
  },
  {
    title: '聆听',
    group: 'coc7',
    aliases: ['Listen', '听觉', '偷听'],
    tags: ['技能', '调查', '感知'],
    content: '【CoC7 技能 · 聆听 (基础 20%)】隔门听取低语、察觉身后脚步声、分辨异响方位。在突袭判定中常用于决定调查员是否被奇袭。指令：.ra 聆听',
  },
  {
    title: '图书馆使用',
    group: 'coc7',
    aliases: ['图书馆', 'Library Use', '查资料', '查阅档案'],
    tags: ['技能', '调查'],
    content: '【CoC7 技能 · 图书馆使用 (基础 20%)】在浩如烟海的馆藏、报刊剪报、户籍卷宗或账本中检索关键线索，通常每次检定需耗费数小时调查时间。指令：.ra 图书馆',
  },
  {
    title: '心理学',
    group: 'coc7',
    aliases: ['Psychology', '察言观色', '读心'],
    tags: ['技能', '社交'],
    content: '【CoC7 技能 · 心理学 (基础 10%)】洞察交谈对象的真实动机、谎言破绽或精神异常；若对方刻意隐瞒，常由 KP 暗骰（.rah 心理学）或与对方话术/欺瞒进行 .rav 对抗检定。',
  },
  {
    title: '话术',
    group: 'coc7',
    aliases: ['Fast Talk', '忽悠', '巧言'],
    tags: ['技能', '社交'],
    content: '【CoC7 技能 · 话术 (基础 5%)】用快速绕口、编造借口或虚张声势在短时间内蒙混过关（如骗过门卫）；药效短暂，事后对方回过神可能起疑。',
  },
  {
    title: '说服',
    group: 'coc7',
    aliases: ['Persuade', '劝说', '辩论'],
    tags: ['技能', '社交'],
    content: '【CoC7 技能 · 说服 (基础 10%)】通过摆事实、讲逻辑或利益分析真正改变对方看法，需耗费一定交谈时间，但效果比话术持久稳固。',
  },
  {
    title: '魅惑',
    group: 'coc7',
    aliases: ['Charm', '诱惑', '讨好'],
    tags: ['技能', '社交'],
    content: '【CoC7 技能 · 魅惑 (基础 15%)】借助外貌吸引力、个人风度或恭维博取好感与协助；无法强迫对方做出违背核心利益或生死底线的行为。',
  },
  {
    title: '恐吓',
    group: 'coc7',
    aliases: ['Intimidate', '威逼', '胁迫'],
    tags: ['技能', '社交'],
    content: '【CoC7 技能 · 恐吓 (基础 15%)】以暴力威胁、气势压迫或把柄逼迫对方屈服；若持有凶器或人数占优可由 KP 授予奖励骰（.rab 恐吓），但事后极易结仇报警。',
  },
  {
    title: '信用评级',
    group: 'coc7',
    aliases: ['信用', '信誉', 'Credit Rating', '资产'],
    tags: ['技能', '社交', '经济'],
    content: '【CoC7 技能 · 信用评级 (基础 0%)】衡量调查员的社会阶层、现金流与银行授信：0=身无分文，1~9=贫穷，10~49=普通中产，50~89=富裕，90~98=豪门，99=巨富。',
  },
  {
    title: '神秘学',
    group: 'coc7',
    aliases: ['Occult', '民俗邪教'],
    tags: ['技能', '学识'],
    content: '【CoC7 技能 · 神秘学 (基础 5%)】辨识人类历史流传的炼金术、塔罗占卜、巫毒仪式与民间传说；不含真实神话真相（真实古神知识须检定「克苏鲁神话」）。',
  },
  {
    title: '克苏鲁神话',
    group: 'coc7',
    aliases: ['CM', 'Cthulhu Mythos', '神话知识'],
    tags: ['技能', '神话', '理智'],
    content: '【CoC7 技能 · 克苏鲁神话 (基础 0%，不可分配职业/兴趣点)】直面不可名状真相的禁忌学识。每习得 1 点 CM，理智上限 MaxSAN 永久变为 (99 - CM)，且无法通过常规成长检定提升。',
  },
  {
    title: '急救',
    group: 'coc7',
    aliases: ['First Aid', '包扎', '抢救'],
    tags: ['技能', '医疗'],
    content: '【CoC7 技能 · 急救 (基础 30%)】在受伤后 1 小时黄金窗口内施行止血包扎，成功恢复 1 点 HP；对濒死角色成功施救可使其稳定伤势并获得 1 点临时 HP。',
  },
  {
    title: '医学',
    group: 'coc7',
    aliases: ['Medicine', '外科治疗'],
    tags: ['技能', '医疗'],
    content: '【CoC7 技能 · 医学 (基础 1%)】诊断病因、尸检死因及正规医疗救治。耗费至少 1 小时与医疗器材治疗伤者可恢复 1d3 点 HP（重伤员每周可通过医学检定加速恢复）。',
  },
  {
    title: '精神分析',
    group: 'coc7',
    aliases: ['Psychoanalysis', '心理疏导', '安抚疯狂'],
    tags: ['技能', '医疗', '理智'],
    content: '【CoC7 技能 · 精神分析 (基础 1%)】短期疏导可使处于临时/不定性疯狂发作（.ti/.li）的同伴暂时恢复清醒；按月长期治疗成功后可恢复 1d3 点 SAN（大失败反而损失 1d6 SAN）。',
  },
  {
    title: '潜行',
    group: 'coc7',
    aliases: ['Stealth', '潜伏', '悄悄行动'],
    tags: ['技能', '行动'],
    content: '【CoC7 技能 · 潜行 (基础 20%)】悄无声息移动或藏匿身形，常与守卫的「侦查」或「聆听」进行对抗检定（.rav 潜行 侦查 @守卫）。',
  },
  {
    title: '锁匠',
    group: 'coc7',
    aliases: ['开锁', '撬锁', 'Locksmith'],
    tags: ['技能', '技术'],
    content: '【CoC7 技能 · 锁匠 (基础 1%)】借助铁丝或开锁工具开启机械门锁、保险柜或修复损坏锁芯；无工具时通常承受惩罚骰（.rap 锁匠）。',
  },
  {
    title: '斗殴',
    group: 'coc7',
    aliases: ['格斗', 'Fighting Brawl', '徒手搏击', '近战反击'],
    tags: ['技能', '战斗'],
    content: '【CoC7 技能 · 斗殴 (基础 25%)】徒手拳脚、匕首、棍棒等近战搏击。近战被攻击时可选择「反击」（成功等级须严格高于攻击者才可免伤并反打）或「闪避」（同成功等级即可躲开）。徒手基础伤害 1d3+DB。',
  },
  {
    title: '闪避',
    group: 'coc7',
    aliases: ['Dodge', '躲闪'],
    tags: ['技能', '战斗'],
    content: '【CoC7 技能 · 闪避 (基础 DEX/2)】面对近战攻击时，闪避成功等级 ≥ 攻击者即完全避开；面对枪械射击，只能「寻找掩体飞扑」（消耗下轮行动且令射手承受 1 颗惩罚骰）。同一轮面对多次近战防御将承受递增惩罚骰。',
  },
  {
    title: '射击',
    group: 'coc7',
    aliases: ['手枪', '步枪', '霰弹枪', 'Firearms'],
    tags: ['技能', '战斗'],
    content: '【CoC7 技能 · 射击 (手枪基础 20% / 步枪霰弹枪 25%)】远程枪械攻击（目标不可直接反击，抵近射击可获奖励骰；单轮连射多发承受惩罚骰）。可用 DEX+50 抢先开火；枪械伤害不加 DB。',
  },
  {
    title: '伤害加值',
    group: 'coc7',
    aliases: ['DB', '体格', 'Build', '伤害加值与体格'],
    tags: ['规则', '战斗'],
    content: '【CoC7 伤害加值 (DB) 与体格 (Build)】按 STR + SIZ 之和计算：\n• 2~64：DB -2 / 体格 -2\n• 65~84：DB -1 / 体格 -1\n• 85~124：DB 0 / 体格 0\n• 125~164：DB +1d4 / 体格 +1\n• 165~204：DB +1d6 / 体格 +2\n• 205~284：DB +2d6 / 体格 +3\n录卡后直接发 `.r 1d3+db` 即可自动代入计算！',
  },
  {
    title: '孤注一掷',
    group: 'coc7',
    aliases: ['Push Roll', '强推检定', '孤注'],
    tags: ['规则', '检定'],
    content: '【CoC7 规则 · 孤注一掷】非战斗、非理智、非幸运检定失败后，若调查员给出额外耗时或冒险尝试的合理行动描述，经 KP 许可可重投一次；若再次失败，KP 将兑现极其严重的负面代价！',
  },
  {
    title: '幸运花费',
    group: 'coc7',
    aliases: ['燃运', '燃烧幸运', 'Spend Luck'],
    tags: ['规则', '可选规则'],
    content: '【CoC7 可选规则 · 燃烧幸运】技能检定失败或想提升成功等级时，可永久消耗等额幸运值抵消点数差（不可用于理智检定、幸运检定、伤害骰，也不可消除大失败或人为买出大成功）。指令：.st luck-5',
  },
  {
    title: '理智与疯狂',
    group: 'coc7',
    aliases: ['SAN', '理智检定', '临时疯狂', '不定性疯狂', '永久疯狂', 'Sanity'],
    tags: ['规则', '理智'],
    content: '【CoC7 规则 · 理智检定与三级疯狂】\n• 单次损失 ≥ 5 点 SAN：须过智力(INT)检定，**成功**反而理解了恐怖真相，陷入 1d10 轮「临时疯狂」（发 `.ti` 抽症状）！\n• 单日累计损失 ≥ 当前起始 SAN 的 1/5：直接陷入「不定性疯狂」（发 `.li` 抽总结症状，受到 1 点伤害或新 SAN 损失即再次发作）。\n• SAN 归 0：永久疯狂，角色交由 KP 接管。',
  },
  {
    title: '重伤与濒死',
    group: 'coc7',
    aliases: ['Major Wound', '重伤', '濒死', '昏迷CoC'],
    tags: ['规则', '战斗', '医疗'],
    content: '【CoC7 规则 · 重伤与濒死】\n• 单次受到 ≥ MaxHP 一半的伤害即获「重伤」标记，须立刻过 CON 检定否则昏迷；\n• HP 归 0 且无重伤：仅暂时昏迷；\n• HP 归 0 且带重伤：进入「濒死」，每轮末须过 CON 检定失败即死亡，直至有人通过「急救」稳定伤势！',
  },
  {
    title: '奖惩骰',
    group: 'coc7',
    aliases: ['奖励骰', '惩罚骰', 'Bonus Die', 'Penalty Die'],
    tags: ['规则', '检定'],
    content: '【CoC7 规则 · 奖励骰与惩罚骰】多投 1~2 颗十位骰与同一颗个位骰组合：奖励骰取最小结果（如 `.rb` / `.rab 侦查`），惩罚骰取最大结果（如 `.rp` / `.rap 侦查`）；奖励与惩罚颗数一比一互相抵消。',
  },
  {
    title: '幽闭恐惧症',
    group: 'coc7',
    aliases: ['Claustrophobia', '恐惧症列表', '恐血症', '黑暗恐惧症'],
    tags: ['疯狂', '恐惧症'],
    content: '【CoC7 常见恐惧症速查】幽闭恐惧症(狭小空间)、黑暗恐惧症(无光环境)、恐血症(鲜血)、深海恐惧症(深水)、恐高症(高处)、尖端恐惧症(利器)、尸体恐惧症(遗体)。发作时面对恐惧源一切行动承受 1 颗惩罚骰！',
  },
  {
    title: '躁狂症列表',
    group: 'coc7',
    aliases: ['Mania', '强迫计数', '囤积癖', '洁癖躁狂'],
    tags: ['疯狂', '躁狂症'],
    content: '【CoC7 常见躁狂症速查】强迫计数癖(Arithmomania，见到散落物品必须数清)、洁癖洗手狂(Ablutomania)、纵火冲动(Pyromania)、窃盗癖(Kleptomania)、多疑妄想狂(Paranoia)。发作期间违背冲动将承受 1 颗惩罚骰。',
  },

  // ── D&D 5e SRD 经典法术、状态与核心战斗规则 ───────────────────────────────
  {
    title: '火球术',
    group: 'dnd5e',
    aliases: ['Fireball', '3环火球'],
    tags: ['法术', '3环', '塑能'],
    content: '【D&D 5e 法术 · 火球术 (3环 塑能)】施法时间：1 动作｜射程：150 尺｜范围：半径 20 尺球状｜持续：立即。范围内生物进行敏捷豁免，失败受 8d6 火焰伤害，成功减半。升环：每高 1 环伤害 +1d6。指令：.cast 3 火球术 / .r 8d6',
  },
  {
    title: '魔法飞弹',
    group: 'dnd5e',
    aliases: ['Magic Missile', '飞弹'],
    tags: ['法术', '1环', '塑能'],
    content: '【D&D 5e 法术 · 魔法飞弹 (1环 塑能)】施法时间：1 动作｜射程：120 尺。创造 3 枚必中力场飞弹（无需攻击检定，但会被「护盾术」完全免疫），每枚造成 1d4+1 力场伤害，可集火或分击。升环：每高 1 环 +1 枚飞弹。指令：.r 3d4+3',
  },
  {
    title: '护盾术',
    group: 'dnd5e',
    aliases: ['Shield', '魔法护盾'],
    tags: ['法术', '1环', '防护'],
    content: '【D&D 5e 法术 · 护盾术 (1环 防护)】施法时间：1 反应（被攻击命中或成为魔法飞弹目标时）｜持续：1 轮。直到你下回合开始前，你的 AC +5（含触发本次攻击），且完全免疫魔法飞弹伤害。指令：.cast 1 护盾术',
  },
  {
    title: '治愈真言',
    group: 'dnd5e',
    aliases: ['Healing Word', '真言回血'],
    tags: ['法术', '1环', '塑能', '治疗'],
    content: '【D&D 5e 法术 · 治愈真言 (1环 塑能)】施法时间：1 附赠动作｜射程：60 尺。指定视线内一生物恢复 1d4 + 施法关键属性调整值点 HP（最常用的远程拉倒地队友神技）。升环：每高 1 环 +1d4。',
  },
  {
    title: '疗伤术',
    group: 'dnd5e',
    aliases: ['Cure Wounds', '触碰治疗'],
    tags: ['法术', '1环', '塑能', '治疗'],
    content: '【D&D 5e 法术 · 疗伤术 (1环 塑能)】施法时间：1 动作｜射程：触碰。你触碰的一个生物恢复 1d8 + 施法属性调整值点 HP（对亡灵与构装体无效）。升环：每高 1 环 +1d8。',
  },
  {
    title: '魔能爆',
    group: 'dnd5e',
    aliases: ['Eldritch Blast', '邪术师射线'],
    tags: ['法术', '戏法', '塑能'],
    content: '【D&D 5e 戏法 · 魔能爆 (塑能)】施法时间：1 动作｜射程：120 尺。进行远程法术攻击，命中造成 1d10 力场伤害（苦痛魔爆祈唤可加魅力调整值）。5 级发射 2 道、11 级 3 道、17 级 4 道光束。',
  },
  {
    title: '神导术',
    group: 'dnd5e',
    aliases: ['Guidance', '+1d4'],
    tags: ['法术', '戏法', '预言'],
    content: '【D&D 5e 戏法 · 神导术 (预言 · 专注 1 分钟)】触碰一名自愿生物；法术结束前，目标可在一次属性/技能检定上额外加 1d4（用后法术结束）。',
  },
  {
    title: '祝福术',
    group: 'dnd5e',
    aliases: ['Bless', '祝福'],
    tags: ['法术', '1环', '惑控'],
    content: '【D&D 5e 法术 · 祝福术 (1环 惑控 · 专注 1 分钟)】射程 30 尺内至多 3 名生物：持续期间每当目标进行攻击检定或豁免检定时，可额外投 1d4 加到结果中。升环：每高 1 环可多指定 1 名目标。',
  },
  {
    title: '迷踪步',
    group: 'dnd5e',
    aliases: ['Misty Step', '雾步'],
    tags: ['法术', '2环', '咒法'],
    content: '【D&D 5e 法术 · 迷踪步 (2环 咒法)】施法时间：1 附赠动作｜射程：自身。银色雾气缭绕后瞬间传送至 30 尺内你可见且未被占据的空间（不会触发借机攻击）。',
  },
  {
    title: '法术反制',
    group: 'dnd5e',
    aliases: ['Counterspell', '反制'],
    tags: ['法术', '3环', '防护'],
    content: '【D&D 5e 法术 · 法术反制 (3环 防护)】施法时间：1 反应（看到 60 尺内生物施法时）。若目标法术 ≤ 3 环则直接反制失效；若 ≥ 4 环须进行施法属性检定（DC = 10 + 目标法术环阶），成功则失效。升环施展可直接反制不超过该环阶的法术。',
  },
  {
    title: '加速术',
    group: 'dnd5e',
    aliases: ['Haste', '加速'],
    tags: ['法术', '3环', '变化'],
    content: '【D&D 5e 法术 · 加速术 (3环 变化 · 专注 1 分钟)】射程 30 尺内自愿生物速度翻倍、AC +2、敏捷豁免具优势，且每回合获得 1 个额外动作（仅限单次武器攻击、疾走、撤离、躲藏或使用物件）。注意：法术结束瞬间目标陷入 1 轮倦怠无法移动或行动！',
  },
  {
    title: '睡眠术',
    group: 'dnd5e',
    aliases: ['Sleep', '催眠术'],
    tags: ['法术', '1环', '惑控'],
    content: '【D&D 5e 法术 · 睡眠术 (1环 惑控)】射程 90 尺、半径 20 尺：投 5d8 作为总影响 HP 额度，按区域内生物当前剩余 HP 从低到高依次令其陷入「昏迷」1 分钟（受伤或被他人用动作摇醒即解除；亡灵与免疫魅惑者不受影响）。升环：每高 1 环 +2d8。',
  },
  {
    title: '雷鸣波',
    group: 'dnd5e',
    aliases: ['Thunderwave', '震波'],
    tags: ['法术', '1环', '塑能'],
    content: '【D&D 5e 法术 · 雷鸣波 (1环 塑能)】范围：自施法者起 15 尺立方。区域内生物进行体质豁免：失败受 2d8 雷鸣伤害并被推离 10 尺；成功伤害减半且不推离。巨响 300 尺内可闻。',
  },
  {
    title: '妖火',
    group: 'dnd5e',
    aliases: ['Faerie Fire', '精灵之火'],
    tags: ['法术', '1环', '塑能'],
    content: '【D&D 5e 法术 · 妖火 (1环 塑能 · 专注 1 分钟)】射程 60 尺内 20 尺立方：区域内物体与敏捷豁免失败的生物泛起彩光，针对它们的攻击检定全部具有「优势」，且无法从隐形中获益！',
  },
  {
    title: '目盲',
    group: 'dnd5e',
    aliases: ['Blinded', '失明'],
    tags: ['状态', 'DND状态'],
    content: '【D&D 5e 状态 · 目盲 (Blinded)】依赖视觉的检定自动失败；你对别人的攻击检定具有「劣势」，别人对你的攻击检定具有「优势」。',
  },
  {
    title: '恐慌',
    group: 'dnd5e',
    aliases: ['Frightened', '恐惧状态'],
    tags: ['状态', 'DND状态'],
    content: '【D&D 5e 状态 · 恐慌 (Frightened)】只要恐惧源仍在视线内，你的属性检定与攻击检定均具「劣势」；且你无法自愿向更靠近恐惧源的方向移动。',
  },
  {
    title: '擒抱',
    group: 'dnd5e',
    aliases: ['Grappled', '被擒'],
    tags: ['状态', 'DND状态'],
    content: '【D&D 5e 状态 · 擒抱 (Grappled)】被擒抱生物移动速度变为 0（无法享受加速加值）；擒抱者失能或目标被强行移出触及范围时自动解除。目标可用 1 动作以运动或体操对抗擒抱者的运动尝试挣脱。',
  },
  {
    title: '麻痹',
    group: 'dnd5e',
    aliases: ['Paralyzed', '定身'],
    tags: ['状态', 'DND状态'],
    content: '【D&D 5e 状态 · 麻痹 (Paralyzed)】陷入失能无法移动或说话；力量与敏捷豁免自动失败；对其攻击具有「优势」；且攻击者若在 5 尺内命中，自动视为「重击（暴击）」伤害骰翻倍！',
  },
  {
    title: '中毒',
    group: 'dnd5e',
    aliases: ['Poisoned', '中毒状态'],
    tags: ['状态', 'DND状态'],
    content: '【D&D 5e 状态 · 中毒 (Poisoned)】中毒生物进行的所有「攻击检定」与「属性/技能检定」均具有劣势。',
  },
  {
    title: '倒地',
    group: 'dnd5e',
    aliases: ['Prone', '伏地'],
    tags: ['状态', 'DND状态'],
    content: '【D&D 5e 状态 · 倒地 (Prone)】仅能爬行（消耗一半总移动速度即可起身）；倒地者发动攻击具「劣势」；5 尺内近战攻击倒地者具「优势」，超过 5 尺远程攻击倒地者反而具「劣势」！',
  },
  {
    title: '束缚',
    group: 'dnd5e',
    aliases: ['Restrained', '缠绕'],
    tags: ['状态', 'DND状态'],
    content: '【D&D 5e 状态 · 束缚 (Restrained)】速度变为 0；对其攻击具「优势」，其发动攻击具「劣势」；且其进行敏捷豁免具有「劣势」。',
  },
  {
    title: '震慑',
    group: 'dnd5e',
    aliases: ['Stunned', '眩晕'],
    tags: ['状态', 'DND状态'],
    content: '【D&D 5e 状态 · 震慑 (Stunned)】陷入失能（无动作与反应）、无法移动、言语不清；力量与敏捷豁免自动失败；针对震慑目标的攻击检定具有「优势」。',
  },
  {
    title: '昏迷',
    group: 'dnd5e',
    aliases: ['Unconscious', '倒地昏迷'],
    tags: ['状态', 'DND状态'],
    content: '【D&D 5e 状态 · 昏迷 (Unconscious)】失能且倒地、松手掉落持物、毫无知觉；力量与敏捷豁免自动失败；对其攻击具「优势」，且 5 尺内命中自动造成「重击（暴击）」（倒地濒死时受重击直接记 2 次死亡豁免失败）！',
  },
  {
    title: '力竭',
    group: 'dnd5e',
    aliases: ['Exhaustion', '疲劳等级'],
    tags: ['状态', 'DND状态'],
    content: '【D&D 5e 状态 · 力竭 1~6 级累积效果】1级:属性检定劣势｜2级:速度减半｜3级:攻击与豁免劣势｜4级:生命上限减半｜5级:速度为 0｜6级:当场死亡。每次完成进食饮水的长休降低 1 级力竭。',
  },
  {
    title: '专注',
    group: 'dnd5e',
    aliases: ['Concentration', '专注豁免', '断专注'],
    tags: ['规则', '法术'],
    content: '【D&D 5e 规则 · 法术专注】同一时间只能维持 1 个专注法术。维持期间每次受到伤害，必须进行「体质豁免」，DC = max(10, 所受伤害的一半)，失败或陷入失能则专注立刻中断。',
  },
  {
    title: '死亡豁免',
    group: 'dnd5e',
    aliases: ['Death Saving Throws', '濒死豁免', '.ds'],
    tags: ['规则', '战斗'],
    content: '【D&D 5e 规则 · 死亡豁免】HP=0 的回合开始时发 `.ds` 投 1d20（不吃一般豁免调整）：≥10 记 1 次成功，<10 记 1 次失败；自然 1 记 2 次失败，自然 20 直接恢复 1 HP 苏醒！累计 3 次成功伤势稳定，3 次失败角色阵亡。',
  },
  {
    title: '长休与短休',
    group: 'dnd5e',
    aliases: ['Long Rest', 'Short Rest', '长休', '短休', '休整'],
    tags: ['规则', '休息'],
    content: '【D&D 5e 规则 · 长休与短休】\n• 短休（至少 1 小时）：可消耗生命骰恢复 HP（发 `.短休 1d8+2`）。\n• 长休（至少 8 小时）：回满全部 HP、恢复全部已耗法术位、清空临时生命与死亡豁免计数（发 `.长休` 或 `.longrest` 一键结算并同步群名片）。',
  },
  {
    title: '借机攻击',
    group: 'dnd5e',
    aliases: ['Opportunity Attack', '借机', '撤离'],
    tags: ['规则', '战斗'],
    content: '【D&D 5e 规则 · 借机攻击】当敌对生物未使用「撤离 (Disengage)」动作也非传送/被强推，自行移动离开你的近战触及范围时，你可消耗本轮「反应」对其发动 1 次近战攻击。',
  },
]);

function sanitizeDocFileName(rawName = '') {
  const base = path.basename(String(rawName || '').trim());
  if (!base || base.startsWith('.') || !/\.(?:json|ya?ml)$/i.test(base)) {
    throw new Error('词典包文件名须以 .json / .yaml / .yml 结尾');
  }
  const safe = base.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, '_');
  if (!safe || safe.length > 80) {
    throw new Error('词典包文件名长度不合法');
  }
  return safe;
}

function extractSearchTokens(str = '') {
  const clean = String(str || '').toLowerCase().trim();
  if (!clean) return [];
  const tokens = new Set();
  // ASCII words / numbers
  const asciiMatches = clean.match(/[a-z0-9_+#.-]{2,}/g) || [];
  for (const w of asciiMatches) tokens.add(w);
  // CJK characters & bigrams
  const cjkRuns = clean.match(/[\u4e00-\u9fff]+/g) || [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      tokens.add(run);
    } else {
      for (let i = 0; i < run.length - 1; i += 1) {
        tokens.add(run.slice(i, i + 2));
      }
      if (run.length <= 6) tokens.add(run);
    }
  }
  return [...tokens];
}

function normalizeEntry(raw, idx, fallbackGroup = 'custom', packTitle = '内置词典', packId = '__builtin__') {
  if (!raw || typeof raw !== 'object') return null;
  const title = String(raw.title ?? raw.name ?? raw.term ?? '').trim().slice(0, 80);
  const content = String(raw.content ?? raw.desc ?? raw.text ?? raw.body ?? '').trim().slice(0, 4000);
  if (!title || !content) return null;
  const group = String(raw.group ?? raw.system ?? raw.category ?? fallbackGroup).trim().toLowerCase() || 'custom';
  const aliases = Array.isArray(raw.aliases)
    ? raw.aliases.map((a) => String(a || '').trim()).filter(Boolean).slice(0, 20)
    : (typeof raw.alias === 'string' ? raw.alias.split(/[,，/|\s]+/).filter(Boolean) : []);
  const tags = Array.isArray(raw.tags)
    ? raw.tags.map((t) => String(t || '').trim()).filter(Boolean).slice(0, 16)
    : [];
  const titleLow = title.toLowerCase();
  const aliasesLow = aliases.map((a) => a.toLowerCase());
  const tagsLow = tags.map((t) => t.toLowerCase());
  const corpus = `${title} ${aliases.join(' ')} ${tags.join(' ')} ${content}`;
  const tokens = extractSearchTokens(corpus);
  return {
    id: `${packId}::${idx}::${title}`,
    packId,
    packTitle,
    title,
    titleLow,
    group,
    aliases,
    aliasesLow,
    tags,
    tagsLow,
    content,
    contentLow: content.toLowerCase(),
    tokenSet: new Set(tokens),
    docLen: Math.max(10, tokens.length),
  };
}

function parseDocPackObject(parsed, fileName) {
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`词典文件 ${fileName} 内容必须是对象或数组`);
  }
  const packId = fileName;
  if (Array.isArray(parsed)) {
    const entries = parsed
      .map((item, i) => normalizeEntry(item, i, 'custom', fileName, packId))
      .filter(Boolean);
    if (!entries.length) throw new Error('词典数组内未找到有效的 { title, content } 词条');
    return { title: fileName.replace(/\.(?:json|ya?ml)$/i, ''), group: 'custom', entries };
  }

  const title = String(parsed._title ?? parsed.title ?? parsed.name ?? fileName.replace(/\.(?:json|ya?ml)$/i, '')).trim().slice(0, 64);
  const group = String(parsed._group ?? parsed.group ?? parsed.system ?? 'custom').trim().toLowerCase() || 'custom';

  if (Array.isArray(parsed.entries) || Array.isArray(parsed.items) || Array.isArray(parsed.docs)) {
    const rawList = parsed.entries || parsed.items || parsed.docs;
    const entries = rawList
      .map((item, i) => normalizeEntry(item, i, group, title, packId))
      .filter(Boolean);
    if (!entries.length) throw new Error('词典 entries 列表内未找到有效词条');
    return { title, group, entries };
  }

  // 海豹 helpdoc 标准键值映射格式：{ "火球术": "3环塑能...", "护盾术": "..." }
  const entries = [];
  let idx = 0;
  for (const [k, v] of Object.entries(parsed)) {
    if (!k || k.startsWith('_')) continue;
    if (typeof v === 'string' && v.trim()) {
      const e = normalizeEntry({ title: k, content: v, group }, idx++, group, title, packId);
      if (e) entries.push(e);
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      const e = normalizeEntry({ title: k, ...v, group: v.group || group }, idx++, group, title, packId);
      if (e) entries.push(e);
    }
  }
  if (!entries.length) {
    throw new Error('未识别到任何有效规则词条（支持 { "词条名": "正文" } 或 { entries: [{ title, content }] } 格式）');
  }
  return { title, group, entries };
}

function parseGroupFilterFromQuery(rawQuery = '') {
  let q = String(rawQuery || '').trim();
  let group = '';
  const flagM = /^--?(?:group|g|sys)=([a-z0-9_-]+)\s+(.+)$/i.exec(q);
  if (flagM) {
    group = flagM[1].toLowerCase();
    q = flagM[2].trim();
  } else {
    const prefM = /^(coc7?|dnd5?e?)\s+(.+)$/i.exec(q);
    if (prefM) {
      group = prefM[1].toLowerCase().startsWith('coc') ? 'coc7' : 'dnd5e';
      q = prefM[2].trim();
    }
  }
  if (group === 'coc') group = 'coc7';
  if (group === 'dnd') group = 'dnd5e';
  return { group, query: q };
}

export function createTrpgHelpDocManager(stateDir) {
  const docsDir = path.join(stateDir, 'trpg-docs');
  const builtinEntries = BUILTIN_TRPG_HELPDOCS
    .map((item, i) => normalizeEntry(item, i, item.group, '内置 CoC7 & D&D5e 核心速查词典', '__builtin__'))
    .filter(Boolean);

  let customPacks = [];
  let allEntries = [...builtinEntries];
  let tokenDf = new Map();
  let avgDocLen = 20;
  let lastSearchBySession = new Map();

  function rebuildBm25Index() {
    allEntries = [
      ...customPacks.flatMap((p) => p.entries),
      ...builtinEntries,
    ];
    const df = new Map();
    let totalLen = 0;
    for (const entry of allEntries) {
      totalLen += entry.docLen;
      for (const tok of entry.tokenSet) {
        df.set(tok, (df.get(tok) || 0) + 1);
      }
    }
    tokenDf = df;
    avgDocLen = allEntries.length ? totalLen / allEntries.length : 20;
  }

  function reload() {
    const loaded = [];
    if (fs.existsSync(docsDir)) {
      const files = fs.readdirSync(docsDir)
        .filter((f) => /\.(?:json|ya?ml)$/i.test(f) && !f.startsWith('.'))
        .sort((a, b) => a.localeCompare(b));
      for (const fileName of files) {
        const fp = path.join(docsDir, fileName);
        try {
          const st = fs.statSync(fp);
          if (!st.isFile() || st.size <= 0 || st.size > MAX_DOC_FILE_BYTES) continue;
          const text = fs.readFileSync(fp, 'utf8');
          const parsed = /\.ya?ml$/i.test(fileName) ? yaml.load(text) : JSON.parse(text);
          const pack = parseDocPackObject(parsed, fileName);
          loaded.push({
            id: fileName,
            fileName,
            title: pack.title,
            group: pack.group,
            builtin: false,
            entryCount: pack.entries.length,
            entries: pack.entries,
          });
        } catch {}
      }
    }
    customPacks = loaded;
    rebuildBm25Index();
    return listPacks();
  }

  reload();

  function listPacks() {
    const builtinGroups = [...new Set(builtinEntries.map((e) => e.group))];
    return [
      {
        id: '__builtin__',
        fileName: 'builtin-coc7-dnd5e',
        title: '内置 CoC7 & D&D5e 核心速查词典',
        group: builtinGroups.join('/'),
        builtin: true,
        entryCount: builtinEntries.length,
      },
      ...customPacks.map((p) => ({
        id: p.id,
        fileName: p.fileName,
        title: p.title,
        group: p.group,
        builtin: false,
        entryCount: p.entryCount,
      })),
    ];
  }

  function savePackFile({ fileName, content }) {
    const safeName = sanitizeDocFileName(fileName);
    const rawStr = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
    if (Buffer.byteLength(rawStr, 'utf8') > MAX_DOC_FILE_BYTES) {
      throw new Error('词典包体积不能超过 2MB');
    }
    const parsed = /\.ya?ml$/i.test(safeName) ? yaml.load(rawStr) : JSON.parse(rawStr);
    const pack = parseDocPackObject(parsed, safeName);
    fs.mkdirSync(docsDir, { recursive: true });
    const target = path.join(docsDir, safeName);
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, rawStr, 'utf8');
    fs.renameSync(tmp, target);
    reload();
    return {
      id: safeName,
      fileName: safeName,
      title: pack.title,
      group: pack.group,
      builtin: false,
      entryCount: pack.entries.length,
    };
  }

  function deletePackFile(idOrName) {
    const raw = String(idOrName || '').trim();
    if (!raw || raw === '__builtin__' || raw === 'builtin-coc7-dnd5e') {
      throw new Error('内置核心速查词典不可删除');
    }
    const safeName = sanitizeDocFileName(raw);
    const target = path.join(docsDir, safeName);
    if (!fs.existsSync(target)) return false;
    fs.unlinkSync(target);
    reload();
    return true;
  }

  function search(rawInput = '', { defaultGroup = '', limit = 6 } = {}) {
    const { group: explicitGroup, query } = parseGroupFilterFromQuery(rawInput);
    const qLow = query.toLowerCase().trim();
    if (!qLow) {
      return { query: '', groupFilter: explicitGroup, totalDocs: allEntries.length, bestDirect: false, hits: [] };
    }
    const qTokens = extractSearchTokens(qLow);
    const N = Math.max(1, allEntries.length);
    const k1 = 1.4;
    const b = 0.75;
    const prefGroup = explicitGroup || (defaultGroup === 'dnd5e' ? 'dnd5e' : (defaultGroup.startsWith('coc') ? 'coc7' : ''));

    const scored = [];
    for (const entry of allEntries) {
      if (explicitGroup && entry.group !== explicitGroup) continue;
      let score = 0;

      if (entry.titleLow === qLow) {
        score += 150;
      } else if (entry.aliasesLow.includes(qLow)) {
        score += 135;
      } else if (entry.titleLow.startsWith(qLow)) {
        score += 88;
      } else if (entry.titleLow.includes(qLow) || qLow.includes(entry.titleLow)) {
        score += 66;
      } else if (entry.aliasesLow.some((a) => a.includes(qLow) || qLow.includes(a))) {
        score += 54;
      }

      if (entry.tagsLow.some((t) => t === qLow || t.includes(qLow))) {
        score += 26;
      }
      if (entry.contentLow.includes(qLow)) {
        score += 22;
      }

      for (const tok of qTokens) {
        if (!entry.tokenSet.has(tok)) continue;
        const df = tokenDf.get(tok) || 1;
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        const normDenom = 1 + k1 * (1 - b + b * (entry.docLen / avgDocLen));
        const bm = idf * ((k1 + 1) / normDenom);
        const fieldBoost = entry.titleLow.includes(tok) ? 2.6 : (entry.aliasesLow.some((a) => a.includes(tok)) ? 2.0 : 1.0);
        score += bm * 8 * fieldBoost;
      }

      if (score <= 0) continue;
      // 自定义词典包与当前群规则体系轻微优先加权（同名词条优先自定义包）
      if (entry.packId !== '__builtin__') score += 4;
      if (!explicitGroup && prefGroup && entry.group === prefGroup) score += 3;

      scored.push({
        id: entry.id,
        title: entry.title,
        group: entry.group,
        packTitle: entry.packTitle,
        aliases: entry.aliases,
        tags: entry.tags,
        content: entry.content,
        score: Math.round(score * 100) / 100,
      });
    }

    scored.sort((a, bItem) => bItem.score - a.score);
    const hits = scored.slice(0, Math.max(1, Math.min(15, Number(limit) || 6)));
    const bestDirect = hits.length === 1
      || (hits.length >= 2 && hits[0].score >= 95 && hits[0].score >= hits[1].score * 1.42);

    return {
      query,
      groupFilter: explicitGroup,
      totalDocs: allEntries.length,
      bestDirect,
      hits,
    };
  }

  function formatEntryDetail(hit) {
    const badge = hit.group ? `[${hit.group.toUpperCase()}] ` : '';
    const aliasNote = Array.isArray(hit.aliases) && hit.aliases.length
      ? `（别名：${hit.aliases.slice(0, 4).join(' / ')}）`
      : '';
    return `📖 ${badge}【${hit.title}】${aliasNote}\n${hit.content}`;
  }

  function handleFindCommand(rawArgs = '', { sessionKey = '', defaultGroup = '', isOwner = false } = {}) {
    const arg = String(rawArgs || '').trim();
    if (!arg || /^(?:help|list|info)$/i.test(arg)) {
      const packs = listPacks();
      const total = packs.reduce((acc, p) => acc + (p.entryCount || 0), 0);
      return {
        handled: true,
        publicReply: [
          `📖 海豹兼容跑团速查词典（共装载 ${packs.length} 个词库 · ${total} 条规则）：`,
          '• .find <关键词>（或 .help <词条>）：检索技能、法术、状态与疯狂规则（如 .find 火球术、.find 孤注一掷）',
          '• .find coc <关键词> / .find dnd <关键词>：限定规则体系检索',
          '• .find #<序号>：展开上一次多结果检索中的指定条目',
        ].join('\n'),
      };
    }

    if (/^reload$/i.test(arg)) {
      if (!isOwner) {
        return { handled: true, publicReply: '⚠️ 仅骰主/管理员可执行 .find reload 热重载词典库。' };
      }
      const packs = reload();
      const total = packs.reduce((acc, p) => acc + (p.entryCount || 0), 0);
      return { handled: true, publicReply: `📖 已热重载跑团词典库：共 ${packs.length} 个词库，${total} 条词条。` };
    }

    const pickMatch = /^#?(\d{1,2})$/.exec(arg);
    if (pickMatch && sessionKey && lastSearchBySession.has(sessionKey)) {
      const idx = Number(pickMatch[1]) - 1;
      const prevHits = lastSearchBySession.get(sessionKey) || [];
      if (prevHits[idx]) {
        return { handled: true, publicReply: formatEntryDetail(prevHits[idx]) };
      }
    }

    const res = search(arg, { defaultGroup, limit: 6 });
    if (!res.hits.length) {
      return {
        handled: true,
        publicReply: `📖 未检索到与「${arg}」匹配的规则词条（当前共 ${res.totalDocs} 条内置/扩展词条，可尝试缩短关键词如 .find 火球 或 .find 濒死）。`,
      };
    }

    if (sessionKey) {
      lastSearchBySession.set(sessionKey, res.hits);
      if (lastSearchBySession.size > 200) {
        const oldest = lastSearchBySession.keys().next().value;
        if (oldest) lastSearchBySession.delete(oldest);
      }
    }

    if (res.bestDirect) {
      const moreHint = res.hits.length > 1
        ? `\n💡 其他近似词条：${res.hits.slice(1, 4).map((h, i) => `#${i + 2} ${h.title}`).join(' · ')}（发 .find #序号 查看）`
        : '';
      return {
        handled: true,
        publicReply: `${formatEntryDetail(res.hits[0])}${moreHint}`,
      };
    }

    const rows = res.hits.map((h, i) => {
      const snippet = h.content.replace(/\s+/g, ' ').slice(0, 52);
      return `#${i + 1} [${h.group.toUpperCase()}] ${h.title} — ${snippet}${h.content.length > 52 ? '…' : ''}`;
    });
    return {
      handled: true,
      publicReply: [
        `📖 检索「${res.query}」命中 ${res.hits.length} 条规则（发送 .find #序号 或精确词条名查看全文）：`,
        ...rows,
      ].join('\n'),
    };
  }

  return {
    reload,
    listPacks,
    savePackFile,
    deletePackFile,
    search,
    handleFindCommand,
  };
}
