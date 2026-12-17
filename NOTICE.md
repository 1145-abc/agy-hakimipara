# NOTICE

本文件载明 `agy-hakimipara`（下称「本软件」）的著作权归属、许可范围、第三方组件与数据传输说明。

本文件不是许可条款，亦不构成对许可条款的补充、限制或解释。本软件的许可条款以 [`LICENSE`](LICENSE) 为准；
本文件与 `LICENSE` 不一致时，以 `LICENSE` 为准。

---

## 一、著作权与许可

### 1.1 著作权归属与上游致谢

- 上游基础代码（`qq-bridge`）著作权由 **Derpyu520 and qq-bridge contributors** 享有。
- 本项目的 Google Antigravity 客户端插件化改造、免 CLI 客户端内置 `Language Server` 引擎驱动、原生 OneBot v11 协议栈实现、全框架配置导入向导与双引擎安全沙箱适配由 `agy-hakimipara` 贡献者完成。
- 本软件整体依 **PolyForm Noncommercial License 1.0.0**（SPDX 标识符：`PolyForm-Noncommercial-1.0.0`）授权。许可全文见 [`LICENSE`](LICENSE)，官方文本见 <https://polyformproject.org/licenses/noncommercial/1.0.0>。

Required Notice:
> Copyright 2026 Derpyu520 and qq-bridge contributors

### 1.2 许可范围摘要

以下为条款索引，仅供查阅；权利义务以 `LICENSE` 正文为准。

| 事项 | 规定 |
| --- | --- |
| 使用目的 | 限于非商业目的（个人学习、研究、实验、业余项目及非商业组织使用） |
| 修改 | 允许 |
| 分发 | 允许，包括分发含修改的版本 |
| 商业使用 | **不允许**（严禁付费托管、代搭、售卖或并入商业产品） |
| 分发时的义务 | 须随附本许可条款或其 URL，以及 `LICENSE` 中 `Required Notice:` 行 |

---

## 二、第三方组件与架构合规说明

### 2.1 运行时 npm 依赖

本软件仅依赖以下公开开源 npm 包（各自依其包内开源许可授权）：

| 组件 | 许可 | 用途 |
| --- | --- | --- |
| `@modelcontextprotocol/sdk` | MIT | 本地安全 MCP Server 协议通信 |
| `@modelcontextprotocol/ext-apps` | MIT | 客户端左侧栏全局全屏与侧边栏 MCP App 原生界面通信 |
| `js-yaml` | MIT | 角色与提示词元数据解析 |
| `zod` | MIT | MCP 工具输入参数 Schema 强校验 |

### 2.1.1 内置开源组件与贴图资源致谢

| 组件 / 资源包 | 许可 | 著作权与来源 |
| --- | --- | --- |
| `desktop/`、`sidecars/pet/`、`scripts/setup-desktop.mjs`（哈基米桌面透明置顶悬浮桌宠引擎与 `rig.json` 骨骼配置） | MIT | Copyright (c) 2026 KCFindstr (`github.com/KCFindstr/hagemi-pet-agy` v0.2.5 · B站 `@Shimatsukaze`)，与本软件桥接及 **猫的记忆** 三端互通深度融合 |
| `sticker-packs` 分支 `packs/crosspet-hagemi-art.tar.gz`（哈基米猫娘 55 主姿态 / 238 张分层立绘与托盘图标，按需独立下载包） | CC BY-NC-SA 4.0 | 主分支 `main` 不打包二进制立绘以保持百 KB 级极速在线更新；用户在控制台桌宠区域按需下载至本地数据目录 `<STATE_DIR>/pet-assets/crosspet-art/`。角色立绘源自 **CrossPet**（© `lokicorvus` 及 CrossPet 贡献者，`github.com/lokicorvus/crosspet`，依 CC BY-NC-SA 4.0 非商用相同方式共享授权）；猫娘人设原作：**B站 `@ZipZipPipe`** |
| `sticker-packs` 分支 `packs/gemini-neko.tar.gz`（Gemini猫娘 v2.2 按需下载扩展包，54 张） | MIT | Copyright (c) 2026 jiangnanquan (<https://github.com/jiangnanquan/agy-meme>)，完整许可文本随附于归档包内 `LICENSE` |
| `src/vendor/qrcode.js`（零依赖 QR 矩阵编码器） | MIT | Copyright (c) 2009 Kazuhiko Arase，完整许可文本随附于 `src/vendor/qrcode.LICENSE` |
| 人格集市（Soul Market）角色卡生态与 YAML 角色卡规范兼容 | MIT | 致谢 `SparkBubble/agy-soul` 与 `SparkBubble/agy-soul-cards`（B站 `@怅星愁满月`）开源角色卡集市生态 |
| Bilibili 扫码连接与 WBI 接口协议参考 | MIT | 参考致谢 `dsh-bili-whale` (<https://github.com/Alterssss/dsh-bili-whale>) 社区公开接口实践 |
| 猫的记忆清晰度降级、初遇保留、TTS 短句直出与宿主专注联动理念参考 | MIT | 思路致谢 `SurfCore` (<https://github.com/Mieksido/surfcore>) 记忆保留档位、角色声线保护与桌宠握手理念（独立重写） |
| GEMINI 桌宠帧动画商店协议与物理交互灵感参考 | MIT / CC BY-NC-SA 4.0（仅在线按需拉取资源时适用） | 帧动画协议致谢 `aboutme-pets` (<https://github.com/hunmer/aboutme-pets>) 与 `dsh-pamper` (<https://github.com/Ai-nice/dsh-pamper/>) 双源降级思路；60fps 拖拽倾角解耦与四档情绪标签灵感致谢 `hagemi-pet-agy` (<https://github.com/KCFindstr/hagemi-pet-agy>) 与 `DesktopGeminiGirl` (<https://github.com/LYW199911/DesktopGeminiGirl>)；仓库默认仅内置自研 Q 版矢量骨骼，第三方 `pets/gemini` 序列帧仅在用户切换外观时按需从上游开源仓库获取（立绘美术原作者归属 `lokicorvus/crosspet`，遵循 CC BY-NC-SA 4.0 非商用署名规范） |
| Wallpaper Engine (`431960`) 动态壁纸库与 Prism 联动协议参考 | MIT | 动态壁纸 `PKGV` / `TEXB` 容器格式兼容与跨插件联动灵感致谢 `agy-wallpaper-prism` (© `azwosile`, <https://github.com/azwosile/agy-wallpaper-prism>)，由本软件基于零依赖纯 Node.js 独立实现并与控制台液态玻璃主题深度融合 |

### 2.2 已彻底移除的组件声明

为确保开源合规与协议通用性，本软件已**完全剥离并移除**上游曾使用的 `@snowluma/sdk`、`@snowluma/mcp`、`@deepseek-ai/*` 及任何 `postinstall` 补丁脚本：
- 仓库中不包含任何第三方 QQ 客户端专有二进制、注入模块或非公开协议代码。
- 机器人通信层由 [`src/onebot-client.js`](src/onebot-client.js) 基于 Node.js 原生 `node:http` / `node:crypto` 按照公开的 [OneBot v11 标准规范](https://github.com/botuniverse/onebot-11) 独立实现，支持用户自行选择并接入 NapCatQQ、Lagrange.OneBot、LLOneBot 等任意兼容 OneBot v11 的机器人端。

### 2.3 独立关系声明

本软件是社区独立维护的开源插件工具，与 Google、腾讯 / QQ、以及各 OneBot 机器人框架项目之间不存在隶属、官方合作或背书关系。

---

## 三、数据传输说明

本软件默认仅在本机回环地址（`127.0.0.1`）监听服务，不包含任何遥测、统计或暗网上传机制。运行时的网络出口如下：

| 目的地 | 传输的数据 | 默认状态 | 控制方式 |
| --- | --- | --- | --- |
| 本机 Google Antigravity 客户端内置引擎 / `agy` CLI | 白名单会话内的聊天上下文、图片与工具返回结果 | 启用 | 在控制台暂停会话或停止插件 |
| 用户配置的 OneBot v11 端点（默认本机 `127.0.0.1`） | 收发的 QQ 消息段、表情与只读群/好友查询动作 | 启用 | 在控制台「机器人接入」页修改或断开 |
| Bilibili Web 接口（`passport.bilibili.com` / `api.bilibili.com` / `api.vc.bilibili.com`） | 用户主动开启 B 站扫码登录、视频阅读或私信/评论互动时的接口请求（凭据仅存本机 `state/`，绝不外传） | 默认关闭 | 在控制台「B站接入」页扫码连接、控制开关或退出登录 |
| `web_search`（自定义搜索 API 或 Bing 回退） | 搜索关键词（含群黑话自动研究词条） | 启用 | 关闭黑话自动研究或不配置搜索 API |
| `web_fetch` / 媒体下载 | 模型查阅的公网网页 URL 或聊天图片 CDN 地址 | 启用 | 由 `src/safe-fetch.js` 强制拦截一切内网、回环及保留 IP |

---

## 四、使用风险与免责

1. 使用非官方协议框架接入即时通讯平台可能违反对应平台服务条款并引发账号风控，相关风险由部署者自行评估并承担。
2. 部署者应始终配置严格的群聊与私聊白名单（见 [`RULES.md`](RULES.md)），切勿在开启 `allowAllWhenEmpty` 的情况下向陌生群开放，亦切勿将本地控制台端口直接暴露至公网。
3. 本软件按「现状」提供，不附带任何明示或默示担保。在适用法律允许的最大范围内，著作权人与贡献者不对使用本软件产生的任何后果承担责任。
