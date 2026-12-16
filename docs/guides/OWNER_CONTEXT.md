# 主人 QQ 私聊的外部上下文扩展

适用于想自行管理角色和长期记忆的用户。默认关闭。现有商店扩展无需修改。

## 本地启用

只安装你审查过的扩展。独立扩展管理器使用自己的子进程和注册表，不向普通商店的动作路由注册。它与主程序使用同一操作系统账号，不能用来隔离不可信代码。普通插件原有的消息观察能力不变。

在数据目录下创建以下文件，然后重启桥接。

- `owner-context/provider.json` 写入 `{"id":"demo"}`。可选的 `credentialFile` 指向独立的单行凭证文件，必须使用绝对路径。宿主将凭证登记到出站保护，仅把文件路径传给扩展。
- `owner-context/provider/demo.mjs` 放置下方示例。该专用目录只放一个受信任的扩展。也支持普通扩展的目录格式。

```js
export default {
  id: 'demo', name: '演示角色', version: '1.0.0',
  actions: {
    provideContext: {
      label: '提供上下文',
      run: async ({ payload: { input } }) => ({
        scopeId: 'demo-v1', name: '向导', persona: '你是一位简洁的旅行向导。',
        memory: '', revision: '1', capture: false,
      }),
    },
  },
};
```

修改扩展代码可热加载。更换或移除配置前先重置主人会话，避免沿用旧模型对话。移除 provider.json 后重启桥接可停用。

## 动作契约

1. 宿主按已验证的 QQ 主人私聊筛选。群聊、其他好友及其他平台不调用扩展。调用 `provideContext` 时，`payload.input` 含机器人账号 `account`、主人账号 `peer` 和本轮查询 `query`。这些都是私有数据。
2. 必填 `persona` 和 `scopeId`。角色身份变化时使用新的稳定作用域 ID，宿主据此轮换会话并过滤短期历史。可选 `memory` 按参考数据处理。此模式替代本地角色和长期记忆，保留消息队列、短期状态和原有工具权限。扩展调用失败或缺少必填字段时中止该轮。
3. 仅在明确返回 `capture: true` 时实现 `onTurnCompleted`。宿主等待已排队的尾消息完成，按成功送达的文本组装 `payload.input`，字段为 `account, peer, scopeId, revision, event_id, user_text, assistant_text`。静默和全部发送失败不回调。回调异步执行，失败只记日志，无持久重试，扩展应按事件标识去重。

运行 `node scripts/test-owner-context.mjs` 可用临时目录和虚构数据测试。
