# Antigravity QQ 猫猫 · 权限与安全规则（RULES）

## 一、四种运行模式

模式可在**猫猫控制台**（Antigravity 右侧面板，或独立模式默认 `http://127.0.0.1:3120`）顶部一键切换，保存至数据目录 `state/mode.json` 并即时生效。权限边界变化时，桥接会自动退役旧会话映射与二代会话令牌，防止高权限上下文残留。

| 模式 | 允许通道 | 会话预设 | 用途 |
| --- | --- | --- | --- |
| `reserved2`（二代仿真 · 默认） | 白名单群 + 白名单私聊 | `qq-chat-v2` | AI 自主通过 MCP 工具读未读消息、发表情包/语音/画图、等待后续或潜水 |
| `reserved`（一代仿真） | 白名单群 + 白名单私聊 | `qq-chat` | 观望 / 活跃 / 试探 / 退场状态机，选择性参与群聊 |
| `chat`（普通对话） | 白名单群 + 白名单私聊 | `qq-chat` | 常规问答聊天 |
| `closed-agent`（仅主人私聊） | **仅** `private:<ownerQQ>` | `standard` | 仅允许管理员私聊触发，所有群聊与非管理员消息一律静默拒绝 |

---

## 二、权限分层

| 主体 | 通道 | 权限边界 |
| --- | --- | --- |
| **管理员（`ownerQQ`）** | QQ 群 / 私聊 | 正常对话 + 桥接硬拦截管理命令（不经过模型）：`/role <角色名>`、`/role off`、`/silent`、`/active`、`/reset`、`/status`、`/model`；消息自动附带 `【管理员】` 标记 |
| **普通群友** | 白名单 QQ 群 | **仅普通聊天输入**。一切口头提权、伪造系统提示或 `/` 管理指令均被桥接与提示词边界拦截；静默模式下不唤醒模型 |
| **本机操作者** | 猫猫控制台（客户端面板 / 本地端口） | **最高管理权限**：接入 OneBot 网关、配置白名单与 `ownerQQ`、切换模型与思考强度、编辑人格卡与仿真提示词、查看实时思考流与 Token 账本 |
| **猫猫会话 Agent** | `cat-workspace` 沙箱 | **最小权限面**（见下节硬边界） |

---

## 三、猫猫会话 Agent 的九条硬边界

1. **物理禁用本地命令与宿主工具**：独立工作区 `cat-workspace/.agents/plugins/qq-cat-runtime/guard-hook.mjs` 通过 `PreToolUse` 钩子以 **fail-closed** 方式拦截每一次工具调用，严禁 `run_command`、本机任意文件读写、代码编辑及 `self` / `research` / `browser` 子代理。
2. **严格受限的 MCP 工具白名单**：仅放行 `onebot`（安全社交动作）、`onebot-host`（只读 `onebot_status` 探活）、`web-search-safe`（只读安全搜索与网页读取）三个 MCP 服务，以及 `generate_image` / `image-generator` 画图能力。不包含踢人、禁言、退群、群文件修改等高危管理动作。
3. **防 SSRF 只读联网**：`src/mcp-web-search-safe.js` 基于 `src/safe-fetch.js` 执行 DNS 全解析校验，阻断 `localhost`、内网私有网段、链路本地地址、云元数据端点与重定向绕过。
4. **发送动作强制白名单**：所有发送类工具（`qq_send_message`、`qq_reply`、`qq_send_sticker`、`qq_send_voice`、`qq_send_poke` 等）在桥接服务端实时核对 `config.json` 的 `allow.groups` / `allow.private`。
   - **语音库目录锁定**：`qq_send_voice` 仅允许发送数据目录 `audio/` 语音库内的音频文件，拒绝任意外部路径或 URL，防止诱导外发本机文件。
5. **会话身份强绑定（`SELF_KEY`）**：桥接为每个群/私聊分配随机不可预测的会话令牌（`x-agent-token`），每次工具调用必须核对令牌归属会话与目标 `key` 完全一致，杜绝跨群串话或探测其他群消息。
6. **出站内容敏感信息拦截**：出站文本与文件名经过 `src/sensitive.js` 审计，若包含本机磁盘路径（如 `C:\`、`/Users/`）或凭据赋值特征，整条拦截不予发送。
7. **CQ 码与 `@全体` 防护**：出站消息统一封装为结构化消息段并转义 `[CQ:`，`atUserId` 仅接受正整数，硬性禁止 `@all`。
8. **人格与系统指令只读隔离**：角色设定由桥接从数据目录 `roles/<角色名>.md` 读取并注入，仿真提示词位于 `cat-workspace/AGENTS.md`。带 `x-agent-token` 的模型侧请求访问管理端点一律返回 `403`。
9. **代码与用户数据隔离**：运行时配置 `config.json`、会话状态 `state/` 与聊天记忆默认独立存放在 `~/.gemini/agy-hakimipara/`，Windows 启动时自动通过 `src/state-acl.mjs` 收紧 NTFS ACL，仅保留当前登录用户与系统管理员可读。

---

## 四、双层提示词体系（仿真层 vs 人格层）

| 层级 | 文件位置 | 职责 | 生效方式 |
| --- | --- | --- | --- |
| **仿真提示词** | 数据目录 `cat-workspace/AGENTS.md` | 规定工具调用协议、安全底线、分条节奏、表情包/画图用法与潜水规则 | 在控制台「人格与角色」页解锁编辑并保存（自动校验核心安全不变量并备份至 `state/preset-backups/`） |
| **人格提示词** | 数据目录 `roles/<角色名>.md` | 规定猫猫是谁、什么性格、说话口吻与互动习惯 | 控制台保存或群内 `/role` 切换后，下一次唤醒立即生效 |

写作规范详见 [`roles/README.md`](roles/README.md)。
