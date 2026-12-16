/**
 * 内置精选梗库包与多格式黑话词典批量导入/导出解析器 (src/slang-packs.js)
 *
 * 解决用户痛点：
 * 1. 新装即用免调教：提供 5 套精选高质量、零毒化网络热梗包（哈基米猫梗 / 二次元与B站收藏集 / 游戏电竞 / 当代抽象热梗 / 群聊高频缩写），一键免审批直接入库生效；
 * 2. 外部梗库自由导入：支持 JSON 数组、JSON 键值映射表 (`{"词条":"含义"}`)、TSV/CSV 表格、Markdown 列表及 `词条：含义` 纯文本一键批量粘贴或文件导入。
 */
import { SENSITIVE_RE } from './sensitive.js';
import {
  SLANG_STATUS,
  createSlangEntry,
  normalizeSlangEntry,
  normalizeSlangScope,
} from './slang-learner.js';

export const SLANG_IMPORT_MAX_BATCH = 1500;
export const HIGH_RISK_SLANG_RE = /(?:高风险|严重敏感|涉政|色情|暴力|攻击|辱骂|违法|诈骗)/i;

export const BUILTIN_SLANG_PACKS = Object.freeze([
  {
    id: 'hakimi_cat',
    name: '哈基米与猫猫热梗',
    description: 'B 站哈基米音乐区、耄耋猫片与养猫群日常高频梗',
    entries: [
      { content: '哈基米', meaning: '源自日语“蜂蜜”空耳，现广泛代指可爱小猫咪或魔性洗脑的猫猫鬼畜BGM', usage: '聊猫猫、可爱小动物或玩哈基米音乐梗时使用', example: '今天路边偶遇一只超粘人的哈基米' },
      { content: '南北绿豆', meaning: '哈基米鬼畜神曲经典空耳（常连唱“哈基米南北绿豆、阿西噶阿西”），无实际食材含义的快乐魔性对暗号节拍', usage: '群友发“哈基米南北绿豆/叮咚鸡”时顺着节奏接“阿西噶阿西/大狗叫/曼波”即可，切勿一本正经分析绿豆或当成难题深度推理', example: '哈基米南北绿豆，阿西噶阿西～' },
      { content: '叮咚鸡', meaning: '经典方言广播空耳梗（原话“听通知、戴口罩、带身份证”被空耳成“叮咚鸡、大狗叫、带带带鼠”），常与“哈基米南北绿豆”串烧成抽象对暗号', usage: '群友喊“叮咚鸡”或“哈基米叮咚鸡南北绿豆”是在玩空耳暗号，顺口接“大狗叫！”或“阿西噶曼波～”就能完美接梗', example: '叮咚鸡！大狗叫！本猫暗号对上啦' },
      { content: '大狗叫', meaning: '“叮咚鸡”空耳梗的固定下句（源自“戴口罩”方言空耳），常用于无厘头抽象接龙对暗号', usage: '看到“叮咚鸡”时秒接“大狗叫”或“带带带鼠”', example: '听到叮咚鸡DNA就动了：大狗叫！' },
      { content: '阿西噶', meaning: '哈基米鬼畜常用空耳词（阿西噶阿西、哈雅库），代表欢快魔性的BGM鬼畜节奏口癖', usage: '搭配哈基米、南北绿豆、曼波一起接梗哼唱', example: '阿西噶阿西，欧马吉利曼波～' },
      { content: '曼波', meaning: '源自赛马娘诗歌剧魔性口癖“曼波、欧马吉利”，常用于表达呆萌、欢快或无厘头接梗', usage: '气氛欢快、装傻卖萌或附和群友时随口来一句', example: '曼波，今天也是元气满满摸鱼的一天' },
      { content: '耄耋', meaning: '原指八九十岁老人，猫圈谐音梗指脾气暴躁、疯狂哈气炸毛的橘猫“猫爹”', usage: '调侃炸毛凶悍、不好惹的猫咪', example: '这只小橘眼神已经开始耄耋起来了' },
      { content: '哈气', meaning: '猫咪张嘴发出嘶嘶声警告对方别靠近，群聊借指人突然破防急眼或防御性炸毛', usage: '调侃某人被戳到痛处突然急了，或自嘲炸毛', example: '别骂了别骂了，再说本猫要哈气了' },
      { content: '踩奶', meaning: '猫咪用前爪交替按压柔软物体的安心撒娇动作，代表极度放松与信赖', usage: '猫系人设撒娇或表达舒服安心', example: '晒着太阳差点原地开始踩奶' },
      { content: '大橘为重', meaning: '谐音“大局为重”，调侃橘猫十只九胖、体重惊人', usage: '看到胖猫照片或顺带玩谐音梗时调侃', example: '看这圆润的肚皮，果然是以大橘为重' },
      { content: '猫车', meaning: '源自《怪物猎人》玩家阵亡后被艾露猫推小车送回营地，指游戏里阵亡翻车', usage: '聊共斗游戏、高难副本连续暴毙时吐槽', example: '刚进房三分钟就坐上猫车回营地了' },
      { content: '飞机耳', meaning: '猫咪把耳朵向两侧压平像飞机机翼，代表紧张、心虚、委屈或准备搞事', usage: '猫系角色表达心虚、挨训委屈或警惕', example: '偷偷打翻水杯后瞬间吓出飞机耳' },
      { content: '咕咕嘎嘎', meaning: '企鹅/小鸟叫声拟声或高松灯梗衍生出的无厘头装傻萌音，群聊常用来卖萌糊弄', usage: '不想回答难题或跟群友一起发癫装傻时接一句', example: '听不懂听不懂，咕咕嘎嘎' },
    ],
  },
  {
    id: 'acg_vtuber',
    name: '二次元 · B站 · V圈与收藏集梗',
    description: '番剧弹幕、B 站装扮收藏集表情、虚拟主播与二创社区高频词',
    entries: [
      { content: '收藏集表情标签', meaning: '形如 [夏川玥玥收藏集_晕了]、[XXX_吃瓜] 的方括号文本是 B 站/QQ 装扮表情包的文字转写，重点在横线后的情绪动作（如“晕了/流汗/比心”），并非在讨论前面的人名', usage: '看到群友消息带 [XXX收藏集_动作] 时，按后半段表情情绪自然接话即可，切勿追问前面角色是谁', example: '看你都发晕了表情了，先歇会儿喝口水吧' },
      { content: '下次一定', meaning: 'B 站经典白嫖党口头禅，礼貌又俏皮地婉拒三连、请客或flag承诺', usage: '开玩笑推脱要求或调侃白嫖时使用', example: '这次先记账上，下次一定' },
      { content: '完结撒花', meaning: '番剧最后一集弹幕传统礼仪，也借指某件长线苦差事终于做完收工', usage: '群友宣布大作业、项目、通关顺利结束时庆贺', example: '肝了一周终于上线，完结撒花！' },
      { content: '圣地巡礼', meaning: '去动画、游戏、电影的现实取景地实地打卡拍照', usage: '聊旅游、动漫取景地打卡时使用', example: '下个月去镰仓圣地巡礼拍同款机位' },
      { content: '前方高能', meaning: '预警接下来马上要出现极其精彩、搞笑、名场面或惊吓的桥段', usage: '分享视频、讲故事铺垫高潮时提醒', example: '注意1分20秒前方高能，千万别喝水' },
      { content: '单推', meaning: '指专一喜欢并支持某一位偶像、角色或虚拟主播（反义词为 DD）', usage: '聊推的角色或主播立场时使用', example: '嘴上说着纯洁单推，列表里关注了二十个' },
      { content: 'DD', meaning: '源自日语“谁都喜欢”（Daredemo Daisuki），指博爱粉、见一个爱一个', usage: '调侃群友到处喊老婆或同时粉好几个角色', example: '你这哪里是单推，分明是纯正老DD了' },
      { content: '切片', meaning: '把几小时的长直播剪辑提炼成几分钟的精华搞笑短视频（剪辑者称切片员）', usage: '聊直播名场面或B站短视频熟肉时使用', example: '昨晚没蹲直播，早上全靠刷切片补课' },
      { content: '中之人', meaning: '虚拟形象或皮套背后真实的扮演者、声优或配音员', usage: '聊虚拟主播幕后趣事（注意在纯RP语境下不主动破皮）', example: '这波高音唱功，中之人的声乐底子太硬了' },
      { content: '神回', meaning: '指动画某一集或某场直播节目效果炸裂、封神级别好看', usage: '安利极高质量的剧集或直播回放', example: '第七集演出分镜拉满，绝对的年度神回' },
      { content: '幻视', meaning: '看到某个日常物品或构图时，脑海里自动联想错看成某个动漫名场面或热梗角色', usage: '分享神似某角色的奇怪图片时吐槽', example: '这两个颜色摆在一起很难不幻视某对欢喜冤家' },
      { content: '铸币', meaning: '谐音轻度自嘲或熟人互损“呆子/笨笨的操作”，常见于游戏主播失误弹幕', usage: '仅用于自嘲下饭操作或极熟群友轻微调侃，不对陌生人攻击', example: '刚把闪现按成原地金身，我真是纯铸币操作' },
    ],
  },
  {
    id: 'gaming_esports',
    name: '游戏 · 二游抽卡 · 电竞黑话',
    description: 'MOBA/FPS 开黑、Steam 单机与二次元抽卡手游群必备术语',
    entries: [
      { content: '红温', meaning: '源自兰博过热机制，形容人打游戏连败或争论时血压飙升、脸红急眼破防的状态', usage: '调侃开黑连跪心态爆炸或自己快急了', example: '连跪五把晋级赛，现在整个人已经红温警告了' },
      { content: '坐牢', meaning: '形容一局游戏逆风又拖沓、副本折磨打不过又退不出，像在游戏里服刑受苦', usage: '吐槽高难开荒、逆风膀胱局或枯燥加班上课', example: '这把打了五十分钟纯纯在峡谷坐牢' },
      { content: '汗流浃背', meaning: '形容对线压力拉满、被拆穿心虚或遇到高手时手心出汗极度紧张', usage: '调侃场面惊险刺激或被问住时心虚', example: '看到对面这波细节拉扯，我已经替你汗流浃背了' },
      { content: '老六', meaning: '源自 CS/吃鸡，指不正面刚枪、专门躲在阴暗死角蹲人偷袭的“老阴比”玩家', usage: '吐槽游戏里被蹲草偷袭或群里潜水突然暴击的人', example: '草丛里居然蹲了三个老六，吓我一跳' },
      { content: '刮痧', meaning: '形容角色输出伤害极低，打在敌人身上不痛不痒像在做刮痧保健', usage: '吐槽装备没成型、数值太低打不动怪', example: '这套出装打对面肉盾纯属给人免费刮痧' },
      { content: '轮椅', meaning: '指游戏里操作门槛极低、机制极其无脑强力的配队或武器，“坐上轮椅有手就行”', usage: '推荐简单强力流派或自嘲手残靠机制通关', example: '手残党直接掏出这套轮椅阵容稳稳满星' },
      { content: '逃课', meaning: '不按设计师预期的正面硬刚机制打BOSS，利用地形、AI盲区或奇招取巧轻松过关', usage: '聊魂游/单机BOSS偷懒打法或巧解难题', example: '卡在门框外远程无伤逃课把这个精英怪磨死了' },
      { content: '白给', meaning: '没有任何收益地免费送人头、送资源，白白便宜了对手', usage: '吐槽失误送人头或冲动消费亏了', example: '开局冲太猛直接一波白给' },
      { content: '战犯', meaning: '开黑输掉比赛后对全场失误最多、坑了队友的那个人半开玩笑的戏称', usage: '熟人开黑复盘互损或主动认领锅位', example: '这波团灭本猫主动认领头号战犯' },
      { content: '歪了', meaning: '二游抽限定卡池时出金光却没抽中当期UP角色，而是抽到了常驻池角色', usage: '安慰抽卡沉船的群友或吐槽自己非酋', example: '攒了两个月石头结果小保底又歪了' },
      { content: '大保底', meaning: '抽卡歪了一次小保底后，靠系统硬保底抽满最高次数才强行拿下当期UP角色', usage: '聊抽卡耗尽家底终于出货的辛酸', example: '吃满160抽大保底才把老婆接回家' },
      { content: '未来可期', meaning: '表面夸赞以后会变强，实际常用来委婉反讽角色/队伍当前版本强度拉胯', usage: '聊游戏角色强度或画饼更新时幽默调侃', example: '策划说下版本有专属队友，属于是未来可期了' },
    ],
  },
  {
    id: 'net_abstract',
    name: '当代互联网热梗与职场生活梗',
    description: '小红书/抖音/贴吧/微博近两年高频社交口头禅与松弛感表达',
    entries: [
      { content: '草台班子', meaning: '感叹表面光鲜庞大的组织或系统，凑近看其实也是大家边摸索边凑合搭起来的，“世界是个巨大的草台班子”', usage: '安慰工作学习焦虑、看到大厂乌龙BUG时释怀吐槽', example: '别焦虑啦，世界本来就是个巨大的草台班子' },
      { content: '包的', meaning: '“包赢的/包没问题的”简写，拍胸脯表示十拿九稳、绝对肯定', usage: '爽快答应、打包票或自信接话', example: '今晚准时下班吃火锅？包的包的！' },
      { content: '那很有生活了', meaning: '对别人晒出的接地气、略显荒诞或悠闲的日常给出一种冷幽默、带点羡慕或吐槽的捧场', usage: '群友晒奇怪宵夜、躺平日常时幽默接话', example: '大中午泡枸杞配炸鸡，那很有生活了' },
      { content: '偷感很重', meaning: '形容做事明明光明正大，却总像做贼一样小心翼翼、鬼鬼祟祟不想被人注意的状态', usage: '聊社恐拍照、悄悄摸鱼吃零食等可爱心虚瞬间', example: '在工位偷偷拆薯片吃，整个人偷感很重' },
      { content: '已老实求放过', meaning: '被生活/作业/大佬毒打后彻底认怂服软、不再嘴硬的幽默求饶语', usage: '玩梗认怂、表示自己乖乖听话不再折腾', example: '看到这三千行报错日志，已老实求放过' },
      { content: '硬控', meaning: '源自游戏眩晕控制技，现指某样东西太吸引人让人移不开眼，把人定在原地看半天', usage: '形容被可爱猫片、美食视频或绝美画面吸引住', example: '路边小猫洗脸直接硬控我十分钟走不动道' },
      { content: '水灵灵', meaning: '原本形容水润鲜活，现常以“就这么水灵灵地XXX了”调侃某件离谱或社死的事居然毫无铺垫就发生了', usage: '讲日常搞笑糗事或戏剧性转折', example: '消息没看群名就这么水灵灵地发进工作群了' },
      { content: '班味', meaning: '指长期上班通勤后身上透出的疲惫、麻木、眼神失去高光的打工人气息（放假旅游称“去班味”）', usage: '周一吐槽上班疲惫或周末放假回血时共鸣', example: '周五晚上关掉电脑那一刻班味瞬间散了一半' },
      { content: '天塌了', meaning: '夸张搞笑地哀嚎一件生活小事翻车（如常吃的店关门、假期泡汤、游戏维护）', usage: '用喜剧化夸张语气吐槽日常小崩溃', example: '楼下最好吃的烧烤摊今晚没出摊，天塌了' },
      { content: '丸辣', meaning: '“完了”的谐音卖萌写法（源自主播口音），表达大事不妙但又带着点看热闹的喜感', usage: '发现小翻车、忘带东西或熬夜过头时惊呼', example: '定错成下午七点的闹钟了，丸辣！' },
      { content: '主包', meaning: '“主播”的谐音昵称，网友发帖或群聊自述经历时常自称“主包”像在开直播讲故事', usage: '听群友讲自己的奇葩经历时互动', example: '主包快展开讲讲后来怎么收场的' },
      { content: '赛博案底', meaning: '指早年在网上发过的中二说说、羞耻发言或搞笑黑历史截图被翻出来公开处刑', usage: '聊黑历史、旧朋友圈或群精华消息时调侃', example: '千万别翻十年前的QQ空间，全是赛博案底' },
    ],
  },
  {
    id: 'chat_abbr',
    name: '群聊高频缩写与气氛短词',
    description: '拼音首字母缩写、破防笑点词与社交搭子常用语，避免看不懂缩写冷场',
    entries: [
      { content: 'u1s1', meaning: '“有一说一”的谐音缩写，表示客观公正地讲一句实在话', usage: '发表真实看法或点评时开头', example: 'u1s1，这家店的抹茶千层确实挺顶的' },
      { content: 'xswl', meaning: '“笑死我了”的拼音首字母缩写', usage: '回应搞笑图或段子', example: 'xswl 这张表情包太传神了' },
      { content: 'bdjw', meaning: '“不懂就问”的拼音首字母缩写，礼貌请教某个问题或背景', usage: '群友提问求科普时识别语境', example: 'bdjw，这波更新到底加强了啥？' },
      { content: '蚌埠住了', meaning: '谐音“绷不住了”（安徽蚌埠读音梗），形容本来想忍住不笑或忍住情绪结果彻底破功笑出声', usage: '看到神转折吐槽或搞笑场面时反应', example: '看到最后一句神回复实在蚌埠住了' },
      { content: '搭子', meaning: '围绕某项具体轻度需求精准匹配的垂直陪伴伙伴（如饭搭子、游戏搭子、摸鱼搭子）', usage: '群里约饭、约游戏或聊日常陪伴', example: '呼叫今晚的夜宵搭子和上分搭子' },
      { content: '显眼包', meaning: '形容在人群里极其活泼外向、爱耍宝整活、存在感拉满的搞笑担当（多为褒义调侃）', usage: '夸群里整活气氛组或可爱搞怪宠物', example: '这只边牧在狗群里纯纯是个显眼包' },
      { content: '尊嘟假嘟', meaning: '“真的假的”的卖萌叠词谐音（常配惊讶猫猫表情 O.o）', usage: '听到八卦趣闻时用可爱语气表示惊讶怀疑', example: '明天居然不用早起开会？尊嘟假嘟 O.o' },
      { content: '脑子寄存处', meaning: '网文/搞笑视频评论区常见梗，表示接下来内容纯图一乐不用带严谨逻辑较真', usage: '聊沙雕爽文或无厘头搞笑视频时玩梗', example: '看这部沙雕番之前先把脑子存到寄存处' },
      { content: '省流', meaning: '“节省流量/时间”的简称，直接用一句话总结长视频或长文的最核心结论', usage: '帮群友提炼长消息重点或感谢课代表总结', example: '省流：下周四发福利，不用熬夜蹲直播' },
      { content: '课代表', meaning: '指评论区或群里主动帮大家把长视频、复杂公告整理成清晰要点的热心网友', usage: '夸赞群友总结到位', example: '感谢群里的课代表总结，一眼看懂了' },
    ],
  },
]);

export function listBuiltinSlangPacks(existingEntries = []) {
  const confirmedSet = new Set(
    (Array.isArray(existingEntries) ? existingEntries : [])
      .filter((e) => e && e.status === SLANG_STATUS.CONFIRMED && e.content)
      .map((e) => String(e.content).trim().toLowerCase()),
  );
  return BUILTIN_SLANG_PACKS.map((pack) => {
    const total = pack.entries.length;
    const importedCount = pack.entries.filter((it) => confirmedSet.has(String(it.content).trim().toLowerCase())).length;
    return {
      id: pack.id,
      name: pack.name,
      description: pack.description,
      count: total,
      importedCount,
      allImported: importedCount >= total,
      previewTerms: pack.entries.slice(0, 6).map((it) => it.content),
    };
  });
}

export function resolveBuiltinPackEntries(packId = 'all') {
  const cleanId = String(packId || '').trim().toLowerCase();
  if (!cleanId) return null;
  if (cleanId === 'all') {
    return {
      id: 'all',
      name: '全部内置精选梗库合集',
      entries: BUILTIN_SLANG_PACKS.flatMap((p) => p.entries),
    };
  }
  const found = BUILTIN_SLANG_PACKS.find((p) => p.id.toLowerCase() === cleanId);
  return found ? { id: found.id, name: found.name, entries: found.entries } : null;
}

function splitCsvOrTsvCells(line, sep) {
  if (sep === '\t') return line.split('\t').map((s) => s.trim());
  const cells = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (ch === sep && !inQuotes) {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function coerceRawObjectItem(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const content = String(
    obj.content ?? obj.term ?? obj.word ?? obj.slang ?? obj.name ?? obj.key ?? obj['词条'] ?? obj['黑话'] ?? '',
  ).trim();
  const meaning = String(
    obj.meaning ?? obj.definition ?? obj.desc ?? obj.description ?? obj.explain ?? obj.value ?? obj['含义'] ?? obj['释义'] ?? obj['解释'] ?? '',
  ).trim();
  const usage = String(obj.usage ?? obj.scene ?? obj.context ?? obj['用法'] ?? obj['语境'] ?? '').trim();
  const example = String(obj.example ?? obj.sample ?? obj['示例'] ?? obj['例句'] ?? '').trim();
  const risk = String(obj.risk ?? obj['风险'] ?? '').trim();
  const scope = obj.scope ? String(obj.scope).trim() : '';
  const sources = Array.isArray(obj.sources) ? obj.sources.map((s) => String(s || '').trim()).filter(Boolean) : [];
  if (!content || !meaning) return null;
  return { content, meaning, usage, example, risk, ...(scope ? { scope } : {}), ...(sources.length ? { sources } : {}) };
}

/**
 * 解析任意外部导入格式（JSON数组 / JSON键值字典 / 包装对象 / TSV / CSV / Markdown列表 / `词条：含义` 纯文本行）。
 */
export function parseImportedSlangPayload(input) {
  if (Array.isArray(input)) {
    const items = [];
    let skipped = 0;
    for (const raw of input.slice(0, SLANG_IMPORT_MAX_BATCH)) {
      const item = coerceRawObjectItem(raw);
      if (item) items.push(item);
      else skipped += 1;
    }
    return { items, skipped, format: 'json_array' };
  }

  if (input && typeof input === 'object') {
    const listField = input.entries ?? input.items ?? input.slang ?? input.list ?? input.data;
    if (Array.isArray(listField)) {
      return parseImportedSlangPayload(listField);
    }
    if (typeof listField === 'string' && listField.trim()) {
      return parseImportedSlangPayload(listField);
    }
    const single = coerceRawObjectItem(input);
    if (single) return { items: [single], skipped: 0, format: 'json_object' };
    const kvItems = [];
    let skipped = 0;
    for (const [k, v] of Object.entries(input).slice(0, SLANG_IMPORT_MAX_BATCH)) {
      const key = String(k || '').trim();
      if (!key || ['ok', 'packId', 'scope', 'overwrite', 'rawText', 'autoEnableSlang'].includes(key)) continue;
      if (typeof v === 'string' && v.trim()) {
        kvItems.push({ content: key, meaning: v.trim(), usage: '', example: '', risk: '' });
      } else if (v && typeof v === 'object') {
        const nested = coerceRawObjectItem({ content: key, ...v });
        if (nested) kvItems.push(nested);
        else skipped += 1;
      } else {
        skipped += 1;
      }
    }
    return { items: kvItems, skipped, format: 'json_kv' };
  }

  const rawText = String(input ?? '').replace(/^\uFEFF/, '').trim();
  if (!rawText) return { items: [], skipped: 0, format: 'empty' };

  if (rawText.startsWith('[') || rawText.startsWith('{')) {
    try {
      const parsedJson = JSON.parse(rawText);
      return parseImportedSlangPayload(parsedJson);
    } catch {
      // 非严格 JSON 时继续走逐行文本解析
    }
  }

  const lines = rawText.split(/\r?\n/);
  const items = [];
  let skipped = 0;
  const HEADER_WORDS = new Set(['content', 'term', 'word', 'slang', '词条', '黑话', '梗', '名称']);

  for (let idx = 0; idx < lines.length && items.length < SLANG_IMPORT_MAX_BATCH; idx += 1) {
    let line = lines[idx].trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    // 剥离无序/有序列表前缀（如 `- 词条：含义` / `1. 词条：含义` / `* **词条**：含义`）
    line = line
      .replace(/^(?:[-*•]+|\d+[.、)])\s+/, '')
      .replace(/^\*\*([^*]{1,50})\*\*\s*/, '$1 ')
      .trim();
    if (!line) continue;

    let content = '';
    let meaning = '';
    let usage = '';
    let example = '';

    if (line.includes('\t')) {
      const cols = splitCsvOrTsvCells(line, '\t');
      if (idx === 0 && HEADER_WORDS.has(String(cols[0] || '').toLowerCase())) continue;
      [content = '', meaning = '', usage = '', example = ''] = cols;
    } else {
      const kvMatch = /^([^:：=\-\t]{1,50}?)\s*(?:[:：=]|(?:\s+[—–-]+\s+))\s*(.+)$/.exec(line);
      if (kvMatch) {
        content = kvMatch[1].trim().replace(/^["'「『【]+|["'」』】]+$/g, '');
        let rest = kvMatch[2].trim();
        const usageMatch = /(?:[（(;|｜]\s*用法[:：]\s*([^）);|｜]+)[）)]?)/.exec(rest);
        if (usageMatch) {
          usage = usageMatch[1].trim();
          rest = rest.replace(usageMatch[0], '').trim();
        }
        const exMatch = /(?:[（(;|｜]\s*(?:例|示例|例句)[:：]\s*([^）);|｜]+)[）)]?)/.exec(rest);
        if (exMatch) {
          example = exMatch[1].trim();
          rest = rest.replace(exMatch[0], '').trim();
        }
        meaning = rest.trim();
      } else if (line.includes(',')) {
        const cols = splitCsvOrTsvCells(line, ',');
        if (idx === 0 && HEADER_WORDS.has(String(cols[0] || '').toLowerCase())) continue;
        if (cols.length >= 2) {
          [content = '', meaning = '', usage = '', example = ''] = cols;
        }
      }
    }

    content = content.trim();
    meaning = meaning.trim();
    if (!content || !meaning || HEADER_WORDS.has(content.toLowerCase())) {
      skipped += 1;
      continue;
    }
    items.push({ content, meaning, usage, example, risk: '' });
  }

  return { items, skipped, format: 'text_lines' };
}

/**
 * 将解析后的词条列表批量合并进内存 `slangEntries`，默认直接置为 `confirmed` 免人工逐条审批。
 */
export function mergeImportedSlangEntries(slangEntries, rawItems = [], {
  scope = 'global',
  overwrite = false,
  status = SLANG_STATUS.CONFIRMED,
  source = 'manual',
} = {}) {
  const list = Array.isArray(slangEntries) ? slangEntries : [];
  const targetScope = normalizeSlangScope(scope || 'global');
  const effStatus = status === SLANG_STATUS.CANDIDATE ? SLANG_STATUS.CANDIDATE : SLANG_STATUS.CONFIRMED;
  const byKey = new Map();
  for (let i = 0; i < list.length; i += 1) {
    const e = list[i];
    if (!e?.content) continue;
    const k = `${normalizeSlangScope(e.scope)}::${String(e.content).trim().toLowerCase()}`;
    byKey.set(k, i);
  }

  let added = 0;
  let updated = 0;
  let skippedDuplicate = 0;
  let skippedUnsafe = 0;
  const now = new Date().toISOString();

  for (const item of (Array.isArray(rawItems) ? rawItems : []).slice(0, SLANG_IMPORT_MAX_BATCH)) {
    const content = String(item?.content || '').trim();
    const meaning = String(item?.meaning || '').trim();
    const usage = String(item?.usage || '').trim();
    const example = String(item?.example || '').trim();
    const risk = String(item?.risk || '').trim();
    if (!content || !meaning) continue;
    const joinedCheck = `${content}\n${meaning}\n${usage}\n${example}`;
    if (SENSITIVE_RE.test(joinedCheck) || HIGH_RISK_SLANG_RE.test(risk)) {
      skippedUnsafe += 1;
      continue;
    }
    const itemScope = item?.scope ? normalizeSlangScope(item.scope) : targetScope;
    if (String(itemScope).startsWith('invalid:')) {
      skippedUnsafe += 1;
      continue;
    }
    const mapKey = `${itemScope}::${content.toLowerCase()}`;
    const existIdx = byKey.get(mapKey);

    if (existIdx !== undefined) {
      const prev = list[existIdx];
      const wasUnconfirmed = prev.status !== SLANG_STATUS.CONFIRMED || !String(prev.meaning || '').trim();
      if (!overwrite && !wasUnconfirmed) {
        skippedDuplicate += 1;
        continue;
      }
      list[existIdx] = normalizeSlangEntry({
        ...prev,
        content,
        meaning: overwrite || !prev.meaning ? meaning : prev.meaning,
        usage: overwrite || !prev.usage ? usage : prev.usage,
        example: overwrite || !prev.example ? example : prev.example,
        risk: overwrite ? risk : (prev.risk || risk),
        sources: Array.isArray(item?.sources) && item.sources.length ? item.sources : prev.sources,
        status: effStatus,
        source: source === 'manual' ? 'manual' : prev.source,
        scope: itemScope,
        count: Math.max(1, Number(prev.count) || 1),
        updatedAt: now,
      });
      updated += 1;
    } else {
      const created = createSlangEntry({
        content,
        meaning,
        usage,
        example,
        risk,
        sources: Array.isArray(item?.sources) ? item.sources : [],
        status: effStatus,
        source,
        scope: itemScope,
      });
      list.push(created);
      byKey.set(mapKey, list.length - 1);
      added += 1;
    }
  }

  return {
    added,
    updated,
    skippedDuplicate,
    skippedUnsafe,
    totalEntries: list.length,
    confirmedTotal: list.filter((e) => e && e.status === SLANG_STATUS.CONFIRMED).length,
  };
}
