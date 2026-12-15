/**
 * 热插拔扩展插件脚手架模板生成器 (src/extension-scaffold-templates.js)
 */

export const EXAMPLE_EXTENSION_SOURCE = `// 示例热插拔扩展模板：将本文件重命名为 ping.mjs 即可自动在无密钥沙箱子进程中热加载生效！
export default {
  id: 'example-ping',
  name: '示例 Ping 扩展',
  version: '1.0.0',
  description: '收到 /ping 时直接 0-Token 秒回 pong，支持控制台动态修改回复文案与试跑调试。',
  settings: [
    { key: 'prefix', label: '回复前缀', type: 'text', default: 'pong!', description: '收到 /ping 时返回的开头文本' },
    { key: 'showSession', label: '附带会话标识', type: 'boolean', default: true },
  ],
  commands: {
    '/ping': async ({ sessionKey, config }) => ({
      handled: true,
      reply: \`\${config?.prefix || 'pong!'} (来自沙箱扩展\${config?.showSession !== false ? \` · \${sessionKey}\` : ''})\`,
    }),
  },
  actions: {
    preview: {
      label: '预览回复效果',
      run: async ({ config }) => ({ preview: \`\${config?.prefix || 'pong!'} (来自沙箱扩展)\` }),
    },
  },
  hooks: {
    // 仅统计的插件可在顶层设 observeMessages: true，忽略 onMessage 返回值。
    // onMessage: async ({ sessionKey, text, config }) => ({ block: false }),
    // onBeforeWake: async ({ sessionKey, reason, config }) => ({ skip: false }),
    // onAfterReply: async ({ sessionKey, text, config }) => {},
    // onConfigChange: async ({ config }) => {},
  },
};
`;

export function buildExtensionScaffoldFiles({ cleanId, cleanName, cleanDesc, cleanAuthor, modNorm }) {
  const cmdName = `/${cleanId}`;
  const manifest = {
    id: cleanId,
    name: cleanName,
    version: '1.0.0',
    description: cleanDesc,
    module: modNorm.module,
    capsuleId: cleanId,
    capsuleLabel: cleanName,
    tags: [modNorm.moduleLabel],
    author: cleanAuthor,
    license: 'MIT',
    api: 1,
    minPluginVersion: '3.2.0',
    capabilities: [],
  };

  const indexSource = `/**
 * ${cleanName} (${cleanId})
 * 所属模块：${modNorm.moduleLabel} (${modNorm.module})
 */
export default {
  id: ${JSON.stringify(cleanId)},
  name: ${JSON.stringify(cleanName)},
  version: '1.0.0',
  description: ${JSON.stringify(cleanDesc)},
  module: ${JSON.stringify(modNorm.module)},
  capsuleId: ${JSON.stringify(cleanId)},
  capsuleLabel: ${JSON.stringify(cleanName)},
  settings: [
    { key: 'prefix', label: '回复前缀', type: 'text', default: '[${cleanName}]', description: '命令回复前缀文本' },
  ],
  commands: {
    ${JSON.stringify(cmdName)}: async ({ args, config }) => ({
      handled: true,
      reply: \`\${config?.prefix || '[${cleanName}]'} 已收到指令\${args ? \`：\${args}\` : ''}\`,
    }),
  },
  actions: {
    preview: {
      label: '预览命令输出',
      run: async ({ config }) => ({ preview: \`\${config?.prefix || '[${cleanName}]'} 运行正常\` }),
    },
  },
};
`;

  const readmeSource = `# ${cleanName}

- 插件 ID：\`${cleanId}\`
- 所属模块：\`${modNorm.module}\`（${modNorm.moduleLabel}）
- 声明能力：无特殊外部能力

## 功能说明

${cleanDesc}

## 使用方式

在聊天中发送 \`${cmdName}\` 测试 0-Token 秒回，或在「调试与运维 → 扩展插件」中调试配置。
`;

  const mitLicense = `MIT License

Copyright (c) ${new Date().getFullYear()} ${cleanAuthor}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
`;

  return { manifest, indexSource, readmeSource, mitLicense };
}
