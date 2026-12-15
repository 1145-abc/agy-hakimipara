const FORTUNES = [
  { level: '大吉', tip: '今天宜摸鱼喝奶茶，写代码一遍过！' },
  { level: '中吉', tip: '适合顺手清掉一个小待办，运气稳稳上升。' },
  { level: '小吉', tip: '午后可能会遇到让你会心一笑的好梗。' },
  { level: '末吉', tip: '先伸个懒腰再开工，别和自己较劲哦。' },
];

function drawFortune(seedText = '', tone = 'lively') {
  const day = new Date().toISOString().slice(0, 10);
  const src = `${day}:${seedText}`;
  let hash = 0;
  for (let i = 0; i < src.length; i += 1) {
    hash = (hash * 31 + src.charCodeAt(i)) >>> 0;
  }
  const picked = FORTUNES[hash % FORTUNES.length];
  if (tone === 'tsundere') {
    return `哼，才不是特意帮你抽的呢——今日签运：【${picked.level}】。${picked.tip}`;
  }
  return `🐾 猫猫帮你摇了一支今日签：【${picked.level}】！${picked.tip}`;
}

export default {
  id: 'persona-fortune',
  name: '猫猫形象 · 今日运势签',
  version: '1.0.0',
  description: '群友发送 /fortune 或 /今日运势 即可由猫猫抽一签，支持切换活泼/傲娇语气。',
  module: 'daily',
  capsuleId: 'persona',
  capsuleLabel: '今日运势签',
  settings: [
    {
      key: 'tone',
      label: '抽签语气',
      type: 'select',
      default: 'lively',
      options: [
        { label: '活泼猫猫', value: 'lively' },
        { label: '傲娇小猫', value: 'tsundere' },
      ],
    },
  ],
  commands: {
    '/fortune': async ({ sessionKey, userId, config }) => ({
      handled: true,
      reply: drawFortune(`${sessionKey}:${userId}`, config?.tone),
    }),
    '/今日运势': async ({ sessionKey, userId, config }) => ({
      handled: true,
      reply: drawFortune(`${sessionKey}:${userId}`, config?.tone),
    }),
  },
  actions: {
    sample: {
      label: '试抽一签',
      run: async ({ config }) => ({ preview: drawFortune(String(Date.now()), config?.tone) }),
    },
  },
};
