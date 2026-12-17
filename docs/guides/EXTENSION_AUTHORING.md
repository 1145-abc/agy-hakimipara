# 插件开发与投稿规范（v4.1.6+）

> 适用版本：`agy-hakimipara >= 4.1.6`（Extension API `v1`）。  
> 本文档汇总热插拔沙箱扩展的目录结构、清单规范、生命周期接口、控制台内嵌沙箱面板（`setupGuide.panelAction`）、按话题唤醒注入（`onBeforeWake.extraPrompt`）、本地审计及商店投稿上架流程。

---

## 1. 架构与沙箱运行模型

- **热插拔目录**：扩展安装于独立数据目录 `<DATA_DIR>/extensions/<id>/`（支持单文件 `.mjs` 调试与目录型完整扩展，推荐使用目录型发布）。修改后由加载器监听热重载，不改动宿主源码。
- **默认无密钥子进程沙箱**：默认通过 `createPluginHosts` 在独立 Worker 子进程中加载并执行扩展代码，**剥离全部宿主密钥与敏感环境变量**，彻底阻断扩展读取控制台 Token 或阻塞 `bridge.js` 主事件循环。
- **超时熔断与独立隔离**：
  - `hooks` 单次执行默认超时 `3000ms`；
  - `actions` 单次执行默认超时 `10000ms`，可在 action 定义中配置 `timeoutMs`（夹紧范围 `3000–180000ms`）；
  - 重型或需调用外部二进制的扩展（如 `fluidsynth-composer`）按目录隔离为独立宿主子进程，避免阻塞普通轻量扩展。
- **零阻塞旁路观察**：仅做消息统计、不拦截回复的插件可在导出对象顶层设置 `observeMessages: true`，宿主将跳过 `onMessage` 阻塞等待。

---

## 2. 标准目录结构与静态审计红线

发布到插件商店或团队共享的扩展包必须遵循以下目录约束：

```text
<id>/
├── extension.json   # 必填：插件清单与权限声明
├── index.mjs        # 必填：主入口（或 index.js，ESM 默认导出扩展对象）
├── README.md        # 必填：插件说明文档
├── LICENSE          # 必填：开源协议文本
└── src/ / assets/   # 可选：子模块与静态资源
```

### 静态审计红线（`scripts/market-check.mjs` 与 `scripts/mods-registry-build.mjs` 强制校验）

- **禁止符号链接**：包内不允许包含任何 symlink。
- **自动忽略目录与文件**：打包与发布器会自动跳过 `node_modules/`、`.git/`、`.hakimi-cache/`、`.trash/`、`__MACOSX/`、`.DS_Store`、`Thumbs.db`、`*.tmp`、`*.bak`、`.env*`、`.hakimi-local.json`、`._*`。
  - 若扩展含可选原生依赖（如 `@resvg/resvg-js`），请做好缺失降级并在 `setupGuide` 引导用户本地安装，不要把 `node_modules` 打进投稿包。
- **体积与文件数上限**：`.zip` 安装包不超过 **20 MiB**，解压总大小不超过 **50 MiB**，文件总数不超过 **500**。
- **严禁代码混淆与密钥泄漏**：禁止隐蔽/混淆代码；禁止硬编码 GitHub Token（`ghp_` / `github_pat_`）、API Key（`sk-`）、B 站凭据（`SESSDATA` / `bili_jct`）或私钥区块（`PRIVATE KEY`）。
- **语法检查**：包内所有 `.js` / `.mjs` / `.cjs` 文件必须通过 `node --check`。

---

## 3. `extension.json` 清单字段规范

```json
{
  "id": "my-awesome-ext",
  "name": "我的示例扩展",
  "version": "1.0.0",
  "description": "一句话说明插件的核心能力与适用通道。",
  "module": "daily",
  "capsuleId": "my-awesome-ext",
  "capsuleLabel": "示例扩展",
  "tags": ["效率", "QQ私聊"],
  "author": "YourName",
  "license": "MIT",
  "homepage": "https://github.com/yourname/my-awesome-ext",
  "api": 1,
  "minPluginVersion": "4.1.6",
  "capabilities": ["network"]
}
```

### 必填与校验规则

| 字段 | 规则与说明 |
| --- | --- |
| `id` | 必填，匹配 `/^[a-z][a-z0-9-]{1,39}$/`，**必须与插件文件夹名完全一致**；不得以 `test-`、`_` 或 `.` 开头（保留给测试占位包） |
| `name` | 必填，控制台与商店展示名称 |
| `version` | 必填，标准 SemVer `x.y.z`（如 `1.0.0` 或 `1.0.0-beta.1`） |
| `description` | 必填，简明功能描述 |
| `author` | 必填，作者署名 |
| `license` | 必填，如 `MIT`、`Apache-2.0` |
| `api` | 必填，正整数，当前为 `1` |
| `module` | 必填，归属控制台侧边栏四大标准模块之一（见下表） |
| `capabilities` | 必填数组（无额外权限写 `[]`），必须与源码扫描用到的能力一致（见下表） |
| `capsuleId` / `capsuleLabel` | 可选，控制台内的导航胶囊 ID 与短标题 |
| `tags` / `homepage` / `minPluginVersion` | 可选，标签数组、仓库主页 URL、最低兼容宿主版本 |

### 标准侧边栏模块（`module`）

| `module` 值 | 中文名称 | 适用扩展场景 |
| --- | --- | --- |
| `daily` | 日常工作台 | 互动娱乐、备忘效率、音乐/画图创作、日常巡检与人设互动 |
| `behavior` | 聊天行为 | 群聊防刷屏、词库/接梗互动、聊天节奏调控 |
| `channels` | 接入与频道 | 外部平台订阅、频道桥接、白名单与会话路由扩展 |
| `ops` | 管理与运维 | 诊断工具、统计面板、备份审计及未归类插件（默认兜底模块） |

### 能力声明白名单（`capabilities`）

| 能力标识 | 风险级别 | 静态扫描触发条件 / 用途说明 |
| --- | --- | --- |
| `network` | 中 | 代码中调用 `fetch(` 或引入 `http` / `https` / `net` |
| `filesystem` | 高 | 代码中引入 `node:fs` 或 `node:fs/promises` 读写本地文件 |
| `process` | 高 | 代码中引入 `node:child_process` 启动外部进程 |
| `dynamic-code` | 高 | 代码中出现 `eval(`、`new Function` 或引入 `node:vm` |
| `plugin-config` | 中 | 读取或修改宿主配置状态 |
| `onebot` | 中 | 调用 OneBot 扩展接口发消息、发图或查询群成员 |
| `external-mcp` | 高 | 申请在受控白名单中放行指定本机外部 MCP 服务 |

> ⚠️ 若源码中检测到 `network` / `filesystem` / `process` / `dynamic-code` 相关 API 而 `capabilities` 未声明，静态审计将直接拒绝通过。

---

## 4. 入口 `index.mjs` 导出协议

入口文件通过 `export default` 导出扩展定义对象（需包含与 `extension.json` 一致的基础元数据及下列交互接口）：

### 4.1 `settings`（可视化配置表单）

支持 `boolean`、`text`、`password`、`number`、`textarea`、`select` 六种控件类型：

```js
settings: [
  { key: 'enabledFeature', label: '启用功能', type: 'boolean', default: true },
  { key: 'apiKey', label: '接口密钥', type: 'password', secret: true, default: '' },
  { key: 'maxCount', label: '每日上限', type: 'number', default: 3, min: 1, max: 10, step: 1 },
  {
    key: 'mode',
    label: '工作模式',
    type: 'select',
    default: 'manual',
    options: [
      { label: '纯手动 (0 Token)', value: 'manual' },
      { label: '自动巡检', value: 'auto' },
    ],
  },
]
```

- `type: 'password'` 或 `secret: true` 的字段在向前端回显和日志输出时会自动脱敏。

### 4.2 `commands`（0-Token 斜杠命令拦截）

在进入大模型前直接拦截并响应指定命令，适合高频低延迟、0-Token 场景：

```js
commands: {
  '/demo': async ({ sessionKey, args, isOwner, config }) => {
    return {
      handled: true,
      reply: `收到指令：${args || '无参数'}`,
    };
  },
}
```

### 4.3 `actions`（控制台动作与沙箱面板后端）

每个扩展最多声明 **20** 个 action（ID 需匹配 `/^[a-zA-Z0-9_-]{1,48}$/`）：

```js
actions: {
  ping: {
    label: '连通性自检',
    description: '测试本地状态读写',
    timeoutMs: 6000, // 可选，3000 ~ 180000 ms
    run: async ({ config, payload }) => ({ ok: true, message: '运行正常' }),
  },
  uiPanelHtml: {
    label: '渲染内嵌沙箱面板 HTML',
    hidden: true, // 不在普通动作按钮列表中重复展示
    run: async ({ config }) => ({ ok: true, html: '<!doctype html><html>...</html>' }),
  },
}
```

### 4.4 `hooks`（消息与唤醒生命周期）

- `onMessage({ sessionKey, text, config })`：返回 `{ block?: boolean, reply?: string }`。
- `onBeforeWake({ sessionKey, reason, unreadCount, isOwnerSession, recentUserText, config })`：
  - 返回 `{ skip?: boolean, extraPrompt?: string }`。
  - **按话题按需注入上下文（v4.1.6+ 通用原语）**：
    - `isOwnerSession`（`boolean`）：当前唤醒会话是否为主人会话；
    - `recentUserText`（`string`）：宿主汇总的最近 3 条非自身未读文本（截断 300 字）；
    - 建议**先用正则/关键词门控**判断当前是否命中插件话题：闲聊未命中直接返回 `{}`（**0 额外 Token**）；命中后才返回简短的 `extraPrompt`；
    - 宿主约束：单扩展 `extraPrompt` 上限 **500 字**、单轮多扩展合计上限 **1200 字**，自动剥离控制字符，且仅随本轮唤醒消费一次即清空。
- `onAfterReply({ sessionKey, text, config })`：模型回复后置通知。
- `onConfigChange({ config })`：用户在控制台保存设置后触发。

### 4.5 `setupGuide({ config })` 与通用沙箱交互面板（v4.1.6+）

扩展可在 `setupGuide({ config })` 返回初始化状态检查、操作步骤与**控制台内嵌可视化面板**：

| 字段 | 约束与说明 |
| --- | --- |
| `title` / `summary` / `notice` | 标题（≤120 字）、摘要（≤500 字）、提示条（≤600 字） |
| `checks` | 最多 30 项，每项 `{ id, label, status: 'ok'\|'warn'\|'missing'\|'info', detail, actionId?, actionLabel? }` |
| `steps` | 最多 20 项，每项 `{ title, detail, command?, actionId?, actionLabel?, url?, urlLabel? }` |
| `links` | 最多 20 项，每项 `{ label, url, license? }`（仅允许 `http:` / `https:`） |
| `panelAction` | 可选，匹配 `/^[a-zA-Z0-9_-]{1,48}$/`，指向 `actions` 中返回 `{ ok: true, html }` 的动作名 |
| `panelTitle` | 可选，面板标题（≤80 字） |
| `panelHeight` | 可选，初始高度 px，自动夹紧到 `320..1200`（默认 `740`） |

#### 沙箱面板安全隔离与 `postMessage` 桥协议

控制台向 `panelAction` 拉取自包含 HTML（上限 **512 KB**）后，挂载到 `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer">`（**不授予 `allow-same-origin`**，物理隔离控制台 Token 与宿主 DOM）。面板内部前端脚本通过 `window.parent.postMessage` 与控制台通信（宿主严格校验 `ev.source === iframe.contentWindow` 且仅允许调用所属扩展自身的 `actions`）：

| 方向 | `type` | 载荷字段 | 说明 |
| --- | --- | --- | --- |
| iframe → 宿主 | `hakimi-ext-action` | `{ type, reqId, action, payload }` | 代调所属扩展自身 action；宿主回传 `{ type: 'hakimi-ext-result', reqId, ok, result, error }` |
| iframe → 宿主 | `hakimi-ext-open-url` | `{ type, reqId, url }` | 通过 `/api/open-browser` 回环白名单（仅 `http:` 且 host 为 `127.0.0.1` / `localhost` / `::1` / `[::1]`）直开系统浏览器，失败自动降级复制剪贴板；宿主回传 `{ type: 'hakimi-ext-open-result', reqId, ok, error }` |
| iframe → 宿主 | `hakimi-ext-resize` | `{ type, height }` | 动态调整沙箱 iframe 高度（夹紧 `320..1200` px） |

---

## 5. 最小完整示例

`extension.json`：

```json
{
  "id": "hello-panel",
  "name": "示例互动面板",
  "version": "1.0.0",
  "description": "演示斜杠命令、onBeforeWake 按话题注入与 setupGuide.panelAction 沙箱面板。",
  "module": "daily",
  "capsuleId": "hello-panel",
  "capsuleLabel": "示例面板",
  "author": "Community",
  "license": "MIT",
  "api": 1,
  "minPluginVersion": "4.1.6",
  "capabilities": []
}
```

`index.mjs`：

```js
const TOPIC_RE = /(?:待办|备忘|hello-panel)/i;

export default {
  id: 'hello-panel',
  name: '示例互动面板',
  version: '1.0.0',
  description: '演示斜杠命令、onBeforeWake 按话题注入与 setupGuide.panelAction 沙箱面板。',
  module: 'daily',
  capabilities: [],

  settings: [
    { key: 'note', label: '当前备忘', type: 'text', default: '记得给猫猫加餐' },
  ],

  commands: {
    '/hello': async ({ config }) => ({
      handled: true,
      reply: `当前备忘：${config?.note || '暂无'}`,
    }),
  },

  hooks: {
    onBeforeWake: async ({ isOwnerSession, recentUserText, config }) => {
      if (!isOwnerSession || !TOPIC_RE.test(String(recentUserText || ''))) {
        return {}; // 未命中话题，0 额外 Token
      }
      return {
        extraPrompt: `[hello-panel] 主人当前备忘：${String(config?.note || '').slice(0, 120)}`,
      };
    },
  },

  setupGuide: async () => ({
    title: '示例互动面板引导',
    summary: '内嵌沙箱面板已就绪',
    panelAction: 'renderPanel',
    panelTitle: '示例沙箱面板',
    panelHeight: 420,
    checks: [{ id: 'ready', label: '插件运行正常', status: 'ok' }],
  }),

  actions: {
    getNote: {
      label: '读取备忘',
      hidden: true,
      run: async ({ config }) => ({ ok: true, note: config?.note || '' }),
    },
    renderPanel: {
      label: '渲染面板',
      hidden: true,
      run: async () => ({
        ok: true,
        html: `<!doctype html><html><body style="font-family:sans-serif;padding:16px">
          <h3>Hello Sandboxed Panel</h3>
          <pre id="out">加载中...</pre>
          <button id="btn">刷新状态</button>
          <script>
            let seq = 0;
            const pending = new Map();
            window.addEventListener('message', (ev) => {
              const d = ev.data || {};
              if (d.type === 'hakimi-ext-result' && pending.has(d.reqId)) {
                pending.get(d.reqId)(d);
                pending.delete(d.reqId);
              }
            });
            function callAction(action, payload) {
              return new Promise((resolve) => {
                const reqId = 'r_' + (++seq);
                pending.set(reqId, resolve);
                window.parent.postMessage({ type: 'hakimi-ext-action', reqId, action, payload }, '*');
              });
            }
            async function load() {
              const res = await callAction('getNote');
              document.getElementById('out').textContent = JSON.stringify(res);
            }
            document.getElementById('btn').onclick = load;
            load();
          <\/script>
        </body></html>`,
      }),
    },
  },
};
```

---

## 6. 本地调试与静态审计命令

1. **控制台快速生成与导入调试**：
   - 在控制台「插件商店」支持生成扩展脚手架，或直接导入 `.zip`、文件夹、单 `.mjs` 文件及本机目录路径，保存后即在沙箱子进程热加载生效。
2. **本地静态规范与安全审计**：
   ```bash
   # 检查单个插件或插件父目录
   node scripts/market-check.mjs --dir path/to/extensions-parent
   ```
3. **验证注册表构建与全量包审计**（针对 `mods-registry` 目录结构）：
   ```bash
   node scripts/mods-registry-build.mjs --audit --registry-dir path/to/mods-registry
   ```

---

## 7. 投稿上架与 PR 零门槛试装

### 方式一：控制台一键提交「零冲突纯源码 PR」（推荐）

在控制台 **「插件商店 → 发布 / 投稿到 GitHub」** 中（`v4.1.6+` 支持免先安装直接选择本地源码目录、`.zip` 或已安装扩展）：

1. 绑定具有 `public_repo`（或目标仓写入）权限的 GitHub Token；
2. 审核器在本地执行静态安全与凭据扫描后，通过 GitHub API 向 `LeisureLake/agy-hakimipara` 的 **`mods-registry`** 分支自动发起 **纯源码 PR**：
   - **仅提交 `extensions/<id>/*` 源码文件**，不修改 `packages/`、`index.json` 或 `README.md`，多个开发者并发投稿 **0 合并冲突**；
3. PR 合并进 `mods-registry` 后，GitHub Actions（`.github/workflows/mods-registry.yml`）会自动构建确定性 `packages/<id>-v<version>.zip` 并更新 `index.json` 与 `README.md`。

### 方式二：通过 `[MOD投稿]` Issue 上传 `.zip` 投稿

1. 在上游仓库新建标题以 `[MOD投稿]` 开头的 Issue，在正文中拖拽上传符合规范的 `.zip` 压缩包；
2. Actions 机器人自动解包审计并在评论区输出检查报告；
3. 维护者评论 `/publish` 或添加 `mod-approved` 标签后，机器人自动解包入库并更新 `index.json` 与 `README.md`。

### 未合并 PR / 社区仓库零门槛试装

在控制台 **「插件商店 → 远端链接 / PR 试装」** 中直接输入以下任意格式，无需等待合入商店即可安全试装（严格禁止明文 HTTP 与内网 SSRF，体积上限 `20 MiB`）：

- PR 编号简写：`pr:78`、`pr#78`、`#78`
- GitHub PR / 仓库 / 子目录 / 单文件链接：`https://github.com/<owner>/<repo>/pull/<num>`、`/tree/<branch>[/<subpath>]`、`/blob/<branch>/<file>.mjs`
- Gist 链接：`https://gist.github.com/[<user>/]<gistId>`
- HTTPS `.zip` / `.mjs` 直链
