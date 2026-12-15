const recentHits = [];

function parseKeywords(raw) {
  return String(raw || '')
    .split(/[,，\n]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .slice(0, 30);
}

export default {
  id: 'live-keyword-watch',
  name: '日常围观 · 关键词哨兵',
  version: '1.1.0',
  observeMessages: true,
  description: '围观群聊时自动统计关注关键词命中记录，不拦截正常聊天，支持控制台查看最近命中。',
  module: 'daily',
  capsuleId: 'live',
  capsuleLabel: '关键词哨兵',
  settings: [
    {
      key: 'keywords',
      label: '关注关键词（逗号分隔）',
      type: 'text',
      default: '上线,更新,抽奖,报错',
      description: '当消息包含任一关键词时记录一条围观摘要（仅内存统计，不转发外网）',
    },
    { key: 'maxRecords', label: '最多保留记录数', type: 'number', default: 20, min: 5, max: 100 },
  ],
  commands: {
    '/watchhits': async () => {
      if (!recentHits.length) {
        return { handled: true, reply: '👀 关键词哨兵：最近暂无命中记录。' };
      }
      const lines = recentHits.slice(-5).map((h) => `[${h.keyword}] ${h.sessionKey}: ${h.snippet}`);
      return { handled: true, reply: `👀 最近命中：\n${lines.join('\n')}` };
    },
  },
  hooks: {
    onMessage: async ({ sessionKey, text, config }) => {
      const content = String(text || '').trim();
      if (!content) return { block: false };
      const lower = content.toLowerCase();
      const hitWord = parseKeywords(config?.keywords).find((kw) => lower.includes(kw));
      if (hitWord) {
        const cap = Math.max(5, Math.min(100, Number(config?.maxRecords) || 20));
        recentHits.push({
          at: new Date().toISOString(),
          keyword: hitWord,
          sessionKey: String(sessionKey || ''),
          snippet: content.slice(0, 50),
        });
        if (recentHits.length > cap) {
          recentHits.splice(0, recentHits.length - cap);
        }
      }
      return { block: false };
    },
  },
  actions: {
    inspect: {
      label: '查看最近命中记录',
      run: async () => ({ totalBuffered: recentHits.length, recent: recentHits.slice(-10) }),
    },
  },
};
