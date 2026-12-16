# 🐾 AGY哈基米控制台 · HAKIMI☆PARA (`agy-hakimipara`) ![Version](https://img.shields.io/badge/version-v4.1.1--beta.7-blue)

<p align="left">
  <img src="assets/author-avatar.jpg" width="76" height="76" alt="Bilibili 陆嘉静" style="border-radius:16px;vertical-align:middle;margin-right:12px" />
  <b>作者：Bilibili 陆嘉静 · 当前版本：v4.1.1-beta.7</b>
</p>

> **在 Google Antigravity 客户端里开一座哈基米乐园（HAKIMI☆PARA）**  
> 原生全屏/侧边栏液态玻璃控制台 · 一键在线热更新 · 支持 **NapCat / OpenQQ / SnowLuma / LLOneBot / Lagrange** 等任意标准 **OneBot v11** 机器人

---

## ✨ 项目亮点

- **🎲 海豹兼容 0-Token 跑团骰娘底座 & 短局群聊桌游状态机（v4.1.1-beta.3）**：内置零模型消耗真随机骰点核心，完整兼容海豹 JSON/YAML `.draw` 权重牌堆、`.pc` 跨群多角色卡与 `.st export` 导卡串、`.sn` 自动群名片、`.rav` 双人对抗与 `@代骰`、`.init next` 先攻推进及 `.log` 跑团日志多格式导出（TXT / 海豹染色 JSON / HTML）；同时基于「入座玩家分流 + 15 分钟自动散桌 + 跨重启快照恢复」架构内置 **海龟汤（50 汤双模裁判）、谁是卧底（120 组词对 0-Token 状态机）与数字炸弹**，未入座群友水群 100% 零打扰。
- **🧩 原生 Antigravity 客户端插件（免装 CLI 开箱即用）**：安装后直接在 Antigravity 右侧辅助面板（Sidecar Aux Pane）打开完整可视化控制台，**直接调用客户端内置 Language Server 引擎推理，无需额外安装外部 `agy` CLI**；同时保留 `auto / client-ls / agy-cli` 双引擎自由切换，客户端关闭时也可挂后台 CLI 独立运行。
- **🔌 标准 OneBot v11 全协议适配**：纯 Node.js 原生实现 RFC 6455 正向 WebSocket、反向 WebSocket（推荐，零端口配置）与 HTTP API 混合通道，支持在线测试连通性与一键免重启热切换。
- **🧭 三步可视化接入向导**：内置 NapCatQQ、OpenQQ、SnowLuma、LLOneBot、Lagrange.OneBot 预设卡片、本机配置文件一键导入令牌、反向 WS 地址一键复制、连通性实时诊断，以及**一键拉取群列表/好友列表勾选白名单与主人 QQ**，告别手改 `config.json`。
- **🐾 二代群聊仿真状态机（`reserved2`）**：
  - 猫猫不会机械地有求必应，而是像真实群友一样自主阅读未读消息、看图识梗、斗表情包（**主包精简内置 64 张带完整情绪标签的「哈基米」核心贴图**，安装与更新体积直降 80%+，开箱即可直接斗图并自动同步 QQ 收藏表情；同时在控制台「猫猫形象 → 表情包管理」内置 **官方扩展表情包一键下载商店**，可按需一键安装/卸载 54 张「Gemini 猫娘」Q 版贴纸与 88 张「Gemini Flash」中文配字梗图至独立用户数据目录）、调节唤醒阈值与安静潜水。
  - 支持调用本机 OpenAI `Codex` CLI（只读沙箱 `qq_codex_generate_image`）或 Antigravity 内置生图（`image-generator`）生成/改图发群、联网查资料（防 SSRF 加固）、阅读合并转发聊天记录、按群隔离学习群黑话。
- **📺 原生 Bilibili（B 站）扫码连接与视觉看片互动**：
  - 控制台内置零外部依赖 **「📺 B站接入」** 页面，支持手机哔哩哔哩 App 扫一扫秒连或 Cookie 备用导入（凭据仅存本机 `state/` 并自动 `0o600` 保护，绝不回显或外传）。
  - 群友或主人在聊天中发送 `BV` 号或 `b23.tv` 视频链接时，哈基米可直接拉取视频简介、WBI 官方/AI 字幕、热门评论，并在无字幕或需要看画面时自动调用本机 **FFmpeg 抽取 `3×3` 九宫格雪碧图**（无 FFmpeg 自动降级高清封面，仅耗 1 张图 Token 即可看清分镜与硬字幕）；同时支持后台 0-Token 静默监听私信/通知与按作息窗口静默选题逛 B 站分享（全程不自动点赞防 `-403` 风控），并在群聊接入页内置**热闹大群周额度防吸干预警与一键省流档**。
- **🧹 AstrBot 式上下文定量换新、BM25 精准召回与并发熔断护栏**：
  - 针对持久化会话长期累积导致历史上下文膨胀问题，内置「上下文 Token 上限（默认 `65k`）+ 连续对话轮数上限（默认 `15` 轮）+ 冷场缓存防暴击（空闲 `55` 分钟防全价重算）」三道自动瘦身闸门、一步到位收尾（`qq_send_message` 内联 `throughSeq` + `stickerId`）与控制台一键无损瘦身按钮。
  - **BM25 按话题精准检索记忆 + `stream-json` 常驻热进程池 + `429` 熔断器**：内置零依赖中英文二元分词与 Okapi BM25 混合召回算法（按当前聊天话题精准捞出老记忆）；`agy-cli` 模式内置双向 `stream-json` 常驻热进程池省去冷启动开销，配合跨群全局并发信号量与 `429 / 403` 自动熔断器严防风控；同时支持 **QQ 小程序/网页 JSON & XML 分享卡片自动解析**、**群禁言自动闭嘴退避**与 **`@全体成员` 群公告防误触**。
  - **⚡ v3.4.12 Astra 全链路延迟与吞吐优化（Perf 1–14 · 详见 [`docs/PERF349.md`](docs/PERF349.md)）**：免 CLI `client-ls` 首字采样在慢状态 RPC 期间持续监听磁盘日志并低频补查内存轨迹；预建会话不占全局槽位、前台拥堵动态预留并发配额；`runtime.db` 支持 350ms 单会话增量落盘，`reserved2` 入站保序并行解析群昵称与语音并支持撤回释放；`sendToQQ` 发送回执返回与同会话冷却解耦，配合话题/印象摘要去重、`guidedWake` 160 字符短句快发以及控制台「全链路耗时 / 慢回复榜单 / 续聊缓存」观测面板。
- **🧠 跨端分级共享记忆账本 + ✨ 哈基米桌面透明悬浮桌宠（桌面客户端 ↔ 悬浮桌宠 ↔ 主人 QQ / 微信私聊 ↔ 公开群聊同一灵魂）**：
  - **v3.4.11 原版 Hagemi × CrossPet 桌面透明悬浮桌宠融合（按需独立下载立绘 · 主包保持极速轻量更新）**：内置完整 **哈基米桌面透明置顶悬浮桌宠**（主分支仅含轻量代码与骨骼映射，确保日常在线热更新秒级完成；在控制台「猫猫形象 → 🐾 GEMINI 桌宠」或执行 `npm run pet:setup && npm run pet` 即可按需一键下载校验 `~6.4MB` CrossPet 55 主姿态 / 238 张分层立绘包并飘到桌面所有应用之上：支持像素级点击穿透、可拖可甩碰撞回弹、贴边偷看、摇晃眩晕、`Ctrl+Alt+H` / `⌃⌥H` 一键隐藏、`📷` 看看你的屏幕、复用 Antigravity 内置模型多轮对话、设置分页、`XS~XL` 一键换大小、小鱼干配额/雨滴状态面板、**压缩上下文坐行李箱 (`compact.webp`)** 与 `focusMode` 专注免打扰；角色立绘源自 **CrossPet** `lokicorvus` 及贡献者 `CC BY-NC-SA 4.0`，猫娘人设原作 **B站 `@ZipZipPipe`**，悬浮引擎致谢 `KCFindstr/hagemi-pet-agy` `MIT`），并与 **主人 QQ 私聊 + 主人微信私聊** 三端双向实时互通 **猫的记忆** 及角色专属 TTS 声线绑定。
  - 打通平时在桌面 Antigravity 客户端对话的 AI 与手机 QQ 私聊、微信私聊、B 站私信及群聊里的哈基米：支持在桌面直接调用 `desktop_hakimi_memory_*` 读写共享记忆，出门用手机找猫猫无缝接着聊，猫猫在群里遇到的趣事（`group_fun`）也会记回来讲给你听。
  - **双层物理隔离防泄密**：分为 `🔒 owner`（仅桌面客户端 + 桌宠 + 控制台 + 主人 QQ/微信私聊 + 主人 B 站私信可见，且跨平台数字 ID 零撞号隔离）与 `🌐 public`（脱敏日常层，敏感路径/凭据自动降级或拦截），公开群聊在服务端物理剥离私密层且配额分区隔离，绝不泄露桌面工作隐私。
- **🛡️ 硬件级安全沙箱与一键在线热更新**：
  - 猫猫运行在独立隔离工作区，由 `PreToolUse` 钩子（`guard-hook.mjs`）物理拦截一切 Shell 命令执行、本机文件读写与跨工作区逃逸。
  - 代码与用户数据彻底分离：运行时配置、令牌与记忆保存在独立数据目录（支持 `npm run set-datadir` 任意迁盘，Windows 自动收紧 NTFS ACL），更新或分享插件绝不泄露个人隐私与 API 凭据。
  - **内置 Commit 差量极速在线热更新**：作者推送到 GitHub 后，所有用户在控制台顶栏点击 **「⬆ 在线更新」**（或运行 `npm run update`）即可通过 Commit-SHA 差量校验极速拉取变更文件并自动热重启（兜底内置纯 Node.js 原生 UTF-8 `.tar.gz` 解包器，免 Git、免系统 `tar.exe` 完美支持中文 Windows 下的 Emoji 与特殊字符文件名），白名单、角色卡、扩展表情包与猫的记忆 100% 保留。

---

## 🚀 快速开始

### 前置要求

1. **Node.js** `>= 22.13.0`
2. **Google Antigravity** 桌面客户端（登录账号即可直接复用客户端内置推理引擎调用 Gemini / Claude 等模型，**无需外部大模型 API Key，也无需安装 `agy` CLI**；如需在关闭客户端窗口后继续后台挂机，可额外安装 `agy` CLI）
3. 任一支持 **OneBot v11** 标准协议的 QQ 机器人框架（推荐 **NapCatQQ**、**OpenQQ**、**LLOneBot / LuckyLilliaBot** 或 **Lagrange.OneBot**）

---

### 方式一：安装为 Google Antigravity 客户端插件（推荐）

1. 克隆仓库并安装依赖：
   ```bash
   git clone https://github.com/LeisureLake/agy-hakimipara.git
   cd agy-hakimipara
   npm install
   ```
2. 一键安装到本机 Antigravity 插件目录（`~/.gemini/config/plugins/agy-hakimipara`）：
   ```bash
   npm run install:plugin
   # 若本机已安装 agy CLI，也可执行：agy plugin install .
   ```
3. 打开或刷新 **Google Antigravity** 客户端（提供三种永远打得开的入口，任选其一）：
   - **左侧主栏全屏打开（最推荐）**：直接点击客户端**最左侧主导航栏**常驻的 **「AGY哈基米控制台」** 图标，全屏铺开完整管理台；
   - **右侧辅助面板 / 对话唤起**：点击任意对话右侧面板的 `+` 菜单选择 **「AGY哈基米控制台」**，或对 AI 说 **「打开 AGY哈基米控制台」**；
   - **系统浏览器免密全屏**：点击控制台右上角的 `🌐` 按钮，或双击仓库内的 `打开猫猫控制台.bat`（`npm run console`）。
   - 用户配置与会话数据自动存放在 `~/.gemini/agy-hakimipara/`，重装更新插件不会丢失数据。

### 方式二：独立命令行 / 桌面脚本运行

如果不嵌入客户端侧边栏，也可以直接独立启动：

```bash
npm start
# Windows 用户可直接双击：一键启动猫猫.bat（会自动拉起桥接并免密打开浏览器；停止运行双击：一键停止猫猫.bat）
```

启动后也可手动在浏览器打开本地控制台（默认 `http://127.0.0.1:3120`），输入首次启动自动生成的访问令牌（默认位于数据目录 `state/console-token` 文件中，或在 `config.json` 自定义 `consoleToken`）即可管理。

---

## 🔌 三步接入你的 OneBot 机器人

打开控制台左侧置顶的 **「🔌 机器人接入」** 页面，按页面引导 1 分钟即可完成配置：

### 第 1 步：连接 OneBot 协议端（以 NapCatQQ 反向 WS 为例）

1. 在控制台第 1 步点击 **「NapCatQQ · 反向 WebSocket（最省心推荐）」** 卡片，复制页面生成的反向 WS 地址：
   ```text
   ws://127.0.0.1:3120/onebot/v11/ws
   ```
2. 打开 **NapCatQQ WebUI** → **网络配置** → **新建** → **Websocket客户端（反向WS）**：
   - **URL**：粘贴上面的 `ws://127.0.0.1:3120/onebot/v11/ws`
   - **Token**：如在猫猫控制台设置了 `Access Token`，两端填写相同的值（纯本机回环也可留空）
   - 勾选 **启用** 并保存。
3. 回到猫猫控制台点击 **「保存并立即重连」**，1~3 秒内顶部状态灯即变为绿色 **「已连接：猫猫昵称 (QQ号)」**。

> **其他框架同样开箱即用**：
> - **[OpenQQ (`feijx3/OpenQQ`)](https://github.com/feijx3/OpenQQ)**：原生支持「OpenQQ · 反向 WebSocket」（在 `127.0.0.1:17860` WebUI 或 `config/openqq.json` 的 `reverseWs` 添加 `ws://127.0.0.1:3120/onebot/v11/ws`）与「OpenQQ · 正向 WebSocket」（`3001` 端口，可选 HTTP `5700` 端口），支持一键从 `openqq.json` 导入 16+ 位令牌。
> - **SnowLuma**：本仓库不打包任何私有组件，但支持通过标准 OneBot v11 协议连接你本机自行运行的 SnowLuma（预设 `WS 3001 + HTTP 3000`），并支持从 `config/onebot_*.json` 一键导入令牌。
> - **LLOneBot / LuckyLilliaBot**：QQ 设置 → LLOneBot → 开启反向 WebSocket，填入 `ws://127.0.0.1:3120/onebot/v11/ws`。
> - **Lagrange.OneBot**：在 `appsettings.json` 的 `Implementations` 中添加 `ReverseWebSocket`（`Host: 127.0.0.1`, `Port: 3120`, `Suffix: /onebot/v11/ws`）。

### 第 2 步：一键勾选放行群聊与主人 QQ

1. 连上机器人后，在控制台第 2 步点击 **「🔄 从机器人读取群与好友列表」**。
2. 勾选允许猫猫说话的 **QQ 群**（白名单外的所有群默认静默丢弃，保障账号安全）。
3. 从好友下拉框选择（或直接输入）你的个人大号作为 **管理员 QQ（`ownerQQ`）**，点击 **「保存白名单与主人设置」**。

### 第 3 步：选择推理引擎、模型与人格卡

1. 在第 3 步确认 **AI 推理引擎**（默认 `自动优先客户端内置引擎 · 免装 CLI`，客户端开启时自动直连内置 Language Server、实时探测当前账号开放的可用模型并静默归档猫猫会话；也可手动切换为纯客户端或 `agy` CLI 模式），在顶部栏选择模型（日常水群推荐轻量省额度的 `Gemini 4 Hydrogen (Low/Medium)` 或 `Gemini 4 Neon`，插件也会自动适配仅开放单一模型的账号）。
2. 在左侧 **「人格与角色」** 页选择内置角色卡（默认 `星空猫娘`，另含 `小猫`、`傲娇助手` 等），或新建属于你的专属猫猫人设，立刻在群里 `@` 它开聊！

---

## 🎮 四种运行模式与群内管理指令

可在控制台顶部一键切换四种运行模式：

| 模式 | 说明 |
| --- | --- |
| **`reserved2`（二代仿真 · 默认推荐）** | 拟真度最高：文本不自动死板转发，猫猫通过 MCP 工具自主读消息、发表情包、发图、等待后续或转入潜水 |
| **`reserved`（一代仿真）** | 观望 / 活跃 / 试探 / 退场状态机，自动分句回复 |
| **`chat`（普通对话）** | 白名单群与私聊常规问答模式 |
| **`closed-agent`（仅主人私聊）** | 仅响应 `ownerQQ` 私聊，拒绝一切群聊触发 |

管理员（`ownerQQ`）可在白名单群或私聊中直接发送硬拦截指令（不消耗模型额度）：
- `/role <角色名>`：切换角色卡（如 `/role 星空猫娘`）
- `/role off`：关闭角色卡
- `/silent` / `/active`：开启静默模式 / 恢复活跃
- `/reset`：重置当前群会话上下文
- `/status`：查看当前会话、模型与白名单状态
- `/model` / `/model list` / `/model <编号或关键词> [0-5]` / `/model effort [0-5]`：查看当前模型与可用列表、按编号或关键词热切换模型，以及用 `0-5` 或英文调整思考强度

---

## 🔒 安全架构与隐私保护

本项目在架构上将 QQ 群友视作**完全不可信输入**，默认开启多层物理隔离：

1. **PreToolUse 零信任工具沙箱**：[`guard-hook.mjs`](cat-workspace/.agents/plugins/qq-cat-runtime/guard-hook.mjs) 拦截猫猫会话中的每一次工具调用，严禁 `run_command`、任意文件读写与子代理逃逸；仅放行 `onebot`、`onebot-host`、`web-search-safe` 三个安全 MCP 服务与 `generate_image` 画图能力。
2. **发送目标双重白名单**：所有发送动作在桥接服务端强制核对会话身份令牌（`SELF_KEY`）与 `allow.groups` / `allow.private` 白名单，杜绝跨群串话或诱导外发。
3. **SSRF 防护与出站脱敏**：内置网页抓取器 [`safe-fetch.js`](src/safe-fetch.js) 校验 DNS 解析后的真实 IP，阻断私网/回环/云元数据地址；出站消息自动执行敏感路径与凭据特征拦截。
4. **发布前隐私扫描**：内置 [`privacy-scan.mjs`](scripts/privacy-scan.mjs)，提交或开源发布前运行 `npm run privacy-scan` 即可离线扫描全仓库与 Git 历史中的潜在 QQ 号、本机路径与高熵密钥。

### 客户端 PreToolUse 钩子策略与 MCP 权限放行

插件根目录的 [hooks.json](hooks.json) 与 [hooks/client-guard.mjs](hooks/client-guard.mjs) 注册了插件级条件 `PreToolUse` 钩子，作用于 Antigravity 客户端的全部对话：

1. **QQ 猫猫会话**：自动识别注册会话、工作区与首轮沙箱标记，强制执行严格的零信任工具白名单（严禁 Shell 命令、任意文件读写与子代理逃逸）。
2. **用户普通日常对话**：由于 Antigravity `PreToolUse` 协议要求返回合法 `decision`（不能输出 `{}`），默认启用 **`conservative`（保守策略）**——仅自动 `allow` `read_file` / `view_file` / `list_dir` / `find_by_name` / `grep_search` / `ask_question` / `update_focus` / `update_steps` 等无副作用只读与进度工具；`write_file`、`edit_file`、`mcp_*`、`call_mcp_tool`、`invoke_subagent`、`run_command` 等操作一律返回 `ask` 沿用客户端自身的权限确认与 Always Allow 缓存（同时防止猫猫会话漏登记时发生 fail-open 误放行）。
3. **可选切换与更新持久化**：如需恢复旧版便捷体验，可在控制台「访问与安全 → 安全与权限策略」中将 `normalSessionPolicy` 切换为 `permissive`（保存在独立数据目录 `config.json`，在线更新不会覆盖）。

Antigravity 桌面客户端默认可能会对新插件的 MCP 工具询问是否 Allow；由于猫猫会话在后台静默归档运行，建议在 **Antigravity Settings → Permissions → MCP** 中添加以下 3 条 `Allow` 规则（同时控制台「机器人接入 → 第 4 步」支持逐条一键复制）：

```text
agy-hakimipara_onebot/*
agy-hakimipara_onebot-host/*
agy-hakimipara_web-search-safe/*
```

此外插件内置自动兜底机制：即使未提前设置而卡在权限等待，桥接检测到后也会自动将该会话临时取消归档并带 `[需授权]` 标题浮现到左侧栏供点击 Allow，授权完成运行结束后再自动重新归档。

详细安全设计见 [RULES.md](RULES.md) 与 [docs/guides/SECURITY_BASELINE.md](docs/guides/SECURITY_BASELINE.md)。

---

## 📁 目录结构

```text
agy-hakimipara/
├── plugin.json                # Google Antigravity 插件清单
├── mcp_config.json            # 插件内置安全 MCP 服务声明（供免 CLI 客户端引擎直接挂载）
├── hooks.json                 # 插件级条件 PreToolUse 钩子清单（猫猫会话强沙箱，普通会话默认保守策略）
├── hooks/client-guard.mjs     # 客户端会话级沙箱守卫路由
├── desktop/                   # 哈基米桌面透明置顶悬浮窗 Electron 宿主 (按需拉起)
├── sidecars/cat_studio/       # 客户端右侧辅助面板控制台 Sidecar 入口
├── sidecars/pet/              # 哈基米悬浮桌宠 Sidecar 守护进程与骨骼映射（立绘按需下载至独立数据目录）
├── skills/hakimipara/         # 客户端内唤醒面板的配套 Skill
├── public/console.html        # 可视化管理控制台（含三步 OneBot 接入向导与实时思考监视器）
├── src/
│   ├── bridge.js              # 桥接核心服务、状态机、安全审计与 HTTP/WS 路由
│   ├── onebot-client.js       # 原生零依赖 OneBot v11 适配器（反向WS / 正向WS / HTTP）
│   ├── agy-client.js          # 双引擎统一调度器（客户端内置引擎 / AGY CLI 热切换）
│   ├── client-ls-runner.js    # 免 CLI 客户端内置 Language Server 原生会话与流式日志驱动
│   ├── runtime-paths.js       # 代码目录与用户数据目录（~/.gemini/agy-hakimipara）隔离层
│   ├── mcp-onebot-safe.js     # 供猫猫调用的受限 QQ 动作 MCP Server
│   ├── mcp-host-server.js     # 只读网关探活 MCP Server
│   └── mcp-web-search-safe.js # 防 SSRF 安全联网搜索与网页读取 MCP Server
├── cat-workspace/             # 猫猫专属隔离工作区模板（AGENTS.md 仿真提示词 + PreToolUse 守卫）
├── roles/                     # 内置角色卡模板（默认星空猫娘、小猫、傲娇助手等）
├── assets/                    # 插件图标与内置表情包资源
└── scripts/                   # 本地安装器、自动化测试与发布前隐私扫描工具
```

---

## 🧪 开发与测试

```bash
# 运行完整离线自动化测试套件（OneBot 协议栈 + AGY 会话流 + 安全守卫 + 核心单测）
npm test

# 运行发布前敏感信息与隐私扫描
npm run privacy-scan
```

---

## 📄 开源许可与致谢

- 本项目基于 [Derpyu520/qq-bridge](https://github.com/Derpyu520/qq-bridge) 演进重构，移除了全部第三方专有/非标 SDK 依赖，重构为面向 **Google Antigravity** 与标准 **OneBot v11** 生态的原生客户端插件。
- 遵循 [**PolyForm Noncommercial License 1.0.0**](LICENSE)（仅限非商业用途使用、修改与分发，分发时须保留 [`LICENSE`](LICENSE) 与 [`NOTICE.md`](NOTICE.md) 中的署名声明）。
