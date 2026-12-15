const notesBySession = new Map();

function getSessionNotes(sessionKey, maxCount) {
  const key = String(sessionKey || 'default');
  const list = notesBySession.get(key) || [];
  return list.slice(-maxCount);
}

export default {
  id: 'overview-quick-notes',
  name: '运行总览 · 快捷备忘',
  version: '1.0.0',
  description: '在聊天中通过 /memo 快速记事、查看与清空备忘，也可在控制台动作中一键预览。',
  module: 'daily',
  capsuleId: 'overview',
  capsuleLabel: '快捷备忘',
  settings: [
    { key: 'maxNotes', label: '单会话保留条数', type: 'number', default: 10, min: 1, max: 30 },
    { key: 'prefix', label: '回复标签', type: 'text', default: '📝 快捷备忘' },
  ],
  commands: {
    '/memo': async ({ sessionKey, args, config }) => {
      const text = String(args || '').trim();
      const maxCount = Math.max(1, Math.min(30, Number(config?.maxNotes) || 10));
      const prefix = String(config?.prefix || '📝 快捷备忘');
      const key = String(sessionKey || 'default');

      if (!text || text === 'list' || text === '查看') {
        const list = getSessionNotes(key, maxCount);
        if (!list.length) {
          return { handled: true, reply: `${prefix}：当前还没有记录，发送 /memo 内容 即可记下一条。` };
        }
        return {
          handled: true,
          reply: `${prefix}（共 ${list.length} 条）：\n${list.map((item, idx) => `${idx + 1}. ${item}`).join('\n')}`,
        };
      }
      if (text === 'clear' || text === '清空') {
        notesBySession.delete(key);
        return { handled: true, reply: `${prefix}：已清空当前会话的备忘记录。` };
      }

      const prev = notesBySession.get(key) || [];
      const next = [...prev, text.slice(0, 120)].slice(-maxCount);
      notesBySession.set(key, next);
      return {
        handled: true,
        reply: `${prefix}：已记下「${text.slice(0, 60)}」（当前共 ${next.length} 条）。`,
      };
    },
  },
  actions: {
    summary: {
      label: '查看当前缓存条数',
      description: '统计内存中各会话暂存的备忘条数',
      run: async ({ config }) => ({
        sessions: notesBySession.size,
        maxNotes: Number(config?.maxNotes) || 10,
      }),
    },
  },
};
