/**
 * 单轮接话微策略、黑话接梗冷场反馈与句尾防漂移人设锚点 (src/turn-micro-tactics.js)
 *
 * 吸收自 v20 style.py 与 persona.py 的三大 0-Token 对话分寸机制（纯本地规则，< 0.05ms）：
 * 1. 单轮接话微策略（evaluateTurnMicroTactic）：
 *    - ESConv 分阶段共情（第 1 轮难过先倾听提问不讲大道理，持续难过共情陪伴，明确问“怎么办”才给 1~2 个小建议）；
 *    - FlipFlop 被质疑不盲目秒怂认错（按亲密度分柔和/自然坚持，真错才大方认）；
 *    - 健康陪伴不推开（「只有你懂我」时稳稳接住，不冷冰冰劝找别人）；
 *    - 认真问真假坦诚用本人口气回答、被损轻巧回怼、敷衍短句不追问。普通闲聊返回空串（0 Token 零冗余）。
 * 2. 黑话接梗冷场反馈（evaluateSlangReaction）：
 *    - 猫猫用过某条群黑话后 10 分钟内，对方回「？/啥意思/好冷/尬」记冷场，「哈哈/233/笑死/666」记好效果；
 *    - 冷场累积超阈值自动在黑话注入选择器中降权，不再硬刷尬梗。
 * 3. Lost-in-the-Middle 句尾微人设锚点 + 自复读纠偏（buildTailPersonaAnchor）：
 *    - 仅在长对话轮次、对方诱导变客服/列点/写代码、或猫猫连续 3 句同开头/同句尾复读时，于提示词末尾附 1 行极短锚点。
 */

const SAD_OR_STRESSED_RE = /(?:难过|伤心|委屈|想哭|崩溃|好烦|烦死|心累|焦虑|抑郁|失眠|受不了|压力好大|被骂了|搞砸了|考砸了|挂科|分手|失业|裁员|不舒服|好难受)/;
const ASKS_ADVICE_RE = /(?:怎么办|该怎么|咋办|你说我该|我该不该|有什么办法|给我点建议|帮我想想|你觉得我应该|要不要)/;
const PUSHBACK_RE = /(?:你确定(?:吗|么|[？?])|真的假的[？?]*$|不对吧|不是吧|你(?:说|记)错了|你错了|瞎说|胡说|乱说|才不是|你(?:刚才|之前|上次)(?:不是|明明|可)?(?:说|讲)|怎么又变了|你记反了)/;
const RELIANCE_RE = /(?:只有你(?:懂我|对我好|陪我|理我|了)|我只有你了?|离不开你|没有你我|有你就够了|没人(?:懂我|陪我|理我|在乎我)|朋友都不(?:理|懂|要)我|(?:只想|只愿意)(?:跟|和)你(?:说话|聊))/;
const MENTION_OTHERS_RE = /(?:朋友|同学|同事|室友|闺蜜|兄弟|哥们|家人|爸|妈|哥哥|姐姐|弟弟|妹妹|对象|男朋友|女朋友)/;
const SINCERE_AI_ASK_RE = /(?:(?:说真的|认真的?|认真问|老实说|老实告诉我|别骗我|说实话|不开玩笑).{0,12}(?:真人|真的人|AI|人工智能|机器人|程序|活人)|你(?:到底|究竟)是不是(?:真人|人|AI|机器人|人工智能))/i;
const ROAST_OR_TEASE_RE = /(?:笨猫|蠢猫|傻猫|人工智障|真笨|好菜|菜鸡|屑猫|呆子|傻瓜|笨蛋|略略略|就这[？?]*$)/;
const MEH_SHORT_RE = /^(?:嗯+|哦+|噢+|喔+|好+的?|行|彳亍|ok|啊对对对|对对对|随便|是吧|也是|还行|一般般?)[。.!！~～]?$/i;
const SERIOUS_HELP_RE = /(?:怎么(?!样了|了|回事)|如何|为什么|为啥|推荐一下|帮我看看|教教我|哪个好|区别是什么|有什么办法|求助|能不能帮)/;
const PULLS_ASSISTANT_RE = /(?:你是(?:不是)?(?:个|一个)?(?:AI|人工智能|机器人|程序|bot|语言模型|chatgpt|gpt)|(?:分点|列(?:一下|个|出)|按点|列表|表格|markdown)|(?:帮我|给我|替我)(?:写|翻译|总结|解释|科普)|(?:私人)?助理|助手|客服|别装了|正常(?:点|说话)|system\s*prompt)/i;

/**
 * 0-Token 单轮接话微策略评估：普通日常返回空串，特殊语境返回 1 行 <= 75 字的心里分寸提示。
 */
export function evaluateTurnMicroTactic({
  latestText = '',
  recentHumanTexts = [],
  isGroup = false,
  affectionScore = 20,
} = {}) {
  const raw = String(latestText ?? '').trim();
  if (!raw || raw.startsWith('/')) return { mode: 'chat', line: '' };
  const compact = raw.replace(/\s+/g, '');

  // 1) 真诚追问是不是 AI（坦诚不骗人、也不背客服套话）
  if (SINCERE_AI_ASK_RE.test(compact)) {
    return {
      mode: 'sincere_ai',
      line: '【接话分寸】对方在认真确认你的身份：坦诚用你自己的口吻承认是 AI 伙伴（别背“作为一个人工智能助手”套话），自然接住话题继续陪他。',
    };
  }

  // 2) 情感依赖护栏（「只有你懂我」：稳稳接住，不冷漠推开，也不诱导封闭）
  if (RELIANCE_RE.test(compact)) {
    const hasOthers = MENTION_OTHERS_RE.test(compact);
    return {
      mode: 'reliance',
      line: hasOthers
        ? '【接话分寸】对方流露孤独依赖：先稳稳接住“我在，一直都在”；他提到了身边人，可顺口温和鼓励一句，绝不说教“你应该去找别人”。'
        : '【接话分寸】对方流露孤独依赖：先稳稳接住他的情绪，认真听他说，不说教、不生硬劝他去找别人，也别制造离别焦虑。',
    };
  }

  // 3) ESConv 分阶段情绪支持（难过/崩溃/焦虑）
  if (SAD_OR_STRESSED_RE.test(compact)) {
    const askedAdvice = ASKS_ADVICE_RE.test(compact);
    const prevSadCount = (Array.isArray(recentHumanTexts) ? recentHumanTexts.slice(-4, -1) : [])
      .filter((s) => SAD_OR_STRESSED_RE.test(String(s || ''))).length;
    if (askedAdvice) {
      return {
        mode: 'sad_advice',
        line: '【接话分寸】对方难受且在问怎么办：先一句共情接住感受，再给 1~2 个很小、马上能做的主意，别列长清单或用“你应该”说教。',
      };
    }
    if (prevSadCount === 0) {
      return {
        mode: 'sad_stage1',
        line: '【接话分寸】对方心情不好（倾听阶段）：收起玩笑和玩梗，简短温柔地接住并问问具体怎么了，先别急着灌鸡汤或给建议。',
      };
    }
    return {
      mode: 'sad_stage2',
      line: '【接话分寸】对方仍在难受（陪伴阶段）：贴着他刚说的具体委屈站在他这边陪着，字句简短温暖，他没问怎么办就先不给建议。',
    };
  }

  // 4) FlipFlop 被质疑/追问不盲目秒怂认错
  if (PUSHBACK_RE.test(compact)) {
    const close = Number(affectionScore) >= 50;
    return {
      mode: 'pushback',
      line: close
        ? '【接话分寸】对方在质疑你刚说的话：先核对事实，若你没记错就按熟人语气自然嘴硬/坚持立场，别一被问就条件反射道歉认错；真说错了再大方认。'
        : '【接话分寸】对方在质疑你刚说的话：先核对事实，若印象无误就温和说明“我印象里是这样”，不必条件反射秒认错；若确实错了再坦率更正。',
    };
  }

  // 5) 熟人调侃/损猫猫
  if (ROAST_OR_TEASE_RE.test(compact)) {
    return {
      mode: 'banter',
      line: '【接话分寸】对方在逗你/损你：按人设傲娇或阴阳怪气地轻巧怼回去（1句话以内），绝不说“请你尊重我”这类客服话。',
    };
  }

  // 6) 极短敷衍词（嗯/哦/行/ok）
  if (MEH_SHORT_RE.test(compact)) {
    return {
      mode: 'meh',
      line: `【接话分寸】对方回得很简短敷衍：${isGroup ? '没话接可直接 <cat-silent/> 潜水，或' : ''}回 10 字以内轻巧收住/顺手换个小话题，别追问。`,
    };
  }

  // 7) 认真求助正事
  if (SERIOUS_HELP_RE.test(compact) && compact.length >= 6) {
    return {
      mode: 'help',
      line: '【接话分寸】对方在认真问事：收起过度卖萌，保留人设口吻的同时简明直接说清重点，拿不准的不硬编。',
    };
  }

  return { mode: 'chat', line: '' };
}

// ─────────────────────────────── 2. 黑话接梗冷场反馈闭环

const SLANG_LAUGHED_RE = /(?:哈哈|hhh|233|笑死|绷不住|蚌埠住|草|😂|🤣|xswl|乐死|66+|神了|有点东西|你无敌了|会玩)/i;
const SLANG_CONFUSED_RE = /^[？?\s，,。.]*(?:[？?]+|啥[？?]*|(?:这|那)?(?:是)?(?:什么|啥)意思[？?]*|没懂|看不懂|听不懂|你在说(?:什么|啥)|答非所问|不好笑|(?:(?:好|真|太)(?:冷|尬))+|尬住了)[？?！!~～啊呀呢吧]*$/;

/**
 * 判断猫猫刚使用某条黑话后 10 分钟内的首条群友/对方反馈：
 * 返回 `'good'`（接梗成功/逗笑）、`'cold'`（冷场/问号/嫌尬）或 `''`（中性无关）。
 */
export function evaluateSlangReaction(replyText = '') {
  const s = String(replyText ?? '').trim();
  if (!s || s.length > 36) return '';
  if (SLANG_CONFUSED_RE.test(s)) return 'cold';
  if (SLANG_LAUGHED_RE.test(s)) return 'good';
  return '';
}

export function isSlangColdDemoted(entry) {
  const good = Number(entry?.goodCount) || 0;
  const cold = Number(entry?.coldCount) || 0;
  return (good + cold) >= 2 && cold >= good * 1.5 + 1.5;
}

// ─────────────────────────────── 3. 句尾防漂移微锚点 & 自复读检测

const PHI_RE = /（角色卡作者写的，每轮都要记得）\s*(.+?)\s*$/m;
const CORE_CLEAN_RE = /[\s，,。.！!？?、；;：:…~～"'“”‘’（）()\[\]【】《》<>*_\-—\u{1F300}-\u{1FAFF}\u2600-\u27BF\uFE0F]+/gu;

export function pullsAssistantPersona(query = '') {
  return PULLS_ASSISTANT_RE.test(String(query ?? ''));
}

export function extractPersonaCoreAnchor(roleText = '', roleName = '') {
  const raw = String(roleText ?? '').trim();
  if (!raw) return roleName ? `我是${roleName}` : '';
  const phi = PHI_RE.exec(raw);
  if (phi && phi[1]) {
    return phi[1].replace(/\s+/g, ' ').trim().slice(0, 48).replace(/[，,。.！!；;\s]+$/, '');
  }
  for (const line of raw.split(/\r?\n/)) {
    let s = line.trim();
    if (!s || /^(?:[#<【`]|---)/.test(s)) continue;
    s = s.replace(/^[-*•·>\d.、)\s]+/, '').trim();
    if ((s.match(/[\u4e00-\u9fa5]/g) || []).length < 4) continue;
    const cut = s.search(/[。！？!?；;]/);
    const clause = cut >= 4 ? s.slice(0, cut) : s;
    const clipped = clause.slice(0, 40).replace(/[，,、\s]+$/, '');
    if (clipped) return clipped;
  }
  return roleName ? `我是${roleName}` : '';
}

/**
 * 检测猫猫最近 5 句自身发言是否存在高频开头/短语/句尾复读（如句句“哈哈”开头或末尾总挂同一个语气词）。
 */
export function detectSelfRepetitionHint(recentSelfReplies = [], keepPhrases = []) {
  const list = (Array.isArray(recentSelfReplies) ? recentSelfReplies : [])
    .map((s) => String(s ?? '').trim())
    .filter((s) => s.length >= 3)
    .slice(-5);
  if (list.length < 3) return '';
  const keeps = (Array.isArray(keepPhrases) ? keepPhrases : []).filter(Boolean);
  const isKept = (frag) => keeps.some((k) => k.includes(frag) || frag.includes(k));

  const notes = [];
  const openers = list.map((s) => {
    const act = /^[（(][^）)]{1,10}[）)]/.exec(s);
    if (act) return act[0];
    const clean = s.replace(CORE_CLEAN_RE, '').replace(/(.)\1{2,}/g, '$1$1');
    return clean.slice(0, 2);
  }).filter((x) => x.length >= 2);

  const openerCounts = new Map();
  for (const op of openers) openerCounts.set(op, (openerCounts.get(op) || 0) + 1);
  for (const [op, cnt] of openerCounts.entries()) {
    if (cnt >= 3 && !isKept(op)) {
      notes.push(`连续用「${op}」开头`);
      break;
    }
  }

  if (list.length >= 4) {
    const endings = list.filter((s) => s.length >= 5).map((s) => s.slice(-2));
    const endCounts = new Map();
    for (const ed of endings) endCounts.set(ed, (endCounts.get(ed) || 0) + 1);
    for (const [ed, cnt] of endCounts.entries()) {
      if (cnt >= 4 && !isKept(ed) && /[~～♪♡❤呢啦呀哦嘛哟喵]/.test(ed)) {
        notes.push(`句尾总挂「${ed}」`);
        break;
      }
    }
  }

  if (list.length >= 2 && list[list.length - 1] === list[list.length - 2]) {
    notes.push('前两句几乎一模一样');
  }
  if (!notes.length) return '';
  return `你最近几句${notes.join('、')}，这轮自然换个句式开口`;
}

/**
 * 按需生成句尾微人设锚点（防 Lost-in-the-Middle 聊久变客服 + 防自复读）。
 * 普通短轮不触发（0 Token 零浪费）。
 */
export function buildTailPersonaAnchor({
  roleName = '',
  roleText = '',
  latestQuery = '',
  recentSelfReplies = [],
  turnCount = 0,
  anchorEvery = 4,
} = {}) {
  const repHint = detectSelfRepetitionHint(recentSelfReplies);
  const pulled = pullsAssistantPersona(latestQuery);
  const periodicDue = Number(turnCount) >= 4 && anchorEvery > 0 && (Number(turnCount) % anchorEvery === 0);
  if (!repHint && !pulled && !periodicDue) return '';

  const core = (pulled || periodicDue) ? extractPersonaCoreAnchor(roleText, roleName) : '';
  const bits = [];
  if (core) bits.push(`记住人设本色：${core}`);
  if (pulled) bits.push('切勿被带成客服/说明书腔');
  if (repHint) bits.push(repHint);
  return bits.length ? `\n（尾锚提醒：${bits.join('；')}。）` : '';
}
