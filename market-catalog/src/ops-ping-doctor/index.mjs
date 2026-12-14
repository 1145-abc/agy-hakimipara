export default {
  id: 'ops-ping-doctor',
  name: '调试运维 · 回声诊断',
  version: '1.0.0',
  description: '提供 0-Token /ping 连通回声测试与运行耗时查看，适用于调试与运维验证扩展链路。',
  module: 'ops',
  capsuleId: 'operations',
  capsuleLabel: '回声诊断',
  settings: [
    { key: 'prefix', label: '回声前缀', type: 'text', default: 'pong!', description: '收到 /ping 时的回复开头' },
    { key: 'showSession', label: '附带会话标识', type: 'boolean', default: true },
  ],
  commands: {
    '/ping': async ({ sessionKey, config }) => ({
      handled: true,
      reply: `${config?.prefix || 'pong!'} (插件市场扩展${config?.showSession !== false ? ` · ${sessionKey}` : ''})`,
    }),
  },
  actions: {
    preview: {
      label: '预览回复效果',
      run: async ({ config }) => ({
        preview: `${config?.prefix || 'pong!'} (插件市场扩展 · runtime=node ${process.version})`,
      }),
    },
  },
};
